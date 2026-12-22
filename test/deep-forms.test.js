// Form XObjects nested inside each other: pdf.js reads one level per call,
// and some hundreds of levels deep it runs out of stack and quietly reads
// nothing more of the page. That must be a warning, not a clean pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { verdictFor } from '../src/app.js';
import { Pdf, text, box } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const deep = (r) => r.findings.filter((f) => /nests content too deep to read in full/.test(f.title));

// One page drawing a chain of `levels` forms, each drawing the next; the
// innermost draws a name with a black box over it. With `loop`, the
// innermost form also lists itself in its own resources.
function nested(levels, { loop = false, inherit = false } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const inner = text(72, 700, 12, 'Quinn Arbor') + box(70, 696, 80, 15);
  const first = pdf.reserve();
  const self = loop ? ` /XObject << /Me ${first} 0 R >>` : '';
  pdf.set(first, `<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >>${self} >> /Length ${inner.length} >>\nstream\n${inner}\nendstream`);
  let ref = first;
  const draw = '/X Do\n';
  for (let i = 1; i < levels; i++) {
    ref = pdf.add(`<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << /XObject << /X ${ref} 0 R >> >> /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
  }
  const c = pdf.add(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
  const pagesN = pdf.reserve();
  const res = `/Resources << /XObject << /X ${ref} 0 R >> >>`;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] ${inherit ? '' : res} /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 ${inherit ? res : ''} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('forms nested a few levels deep are read and raise no nesting warning', async () => {
  const r = await run(nested(8));
  assert.equal(deep(r).length, 0);
  assert.ok(r.findings.some((f) => f.severity === 'leak' && f.recovered === 'Quinn Arbor'));
});

test('forms nested too deep for pdf.js give a warning, not a clean pass', async () => {
  const r = await run(nested(800));
  const [f] = deep(r);
  assert.ok(f, JSON.stringify(r.findings.map((x) => x.title)));
  assert.equal(deep(r).length, 1);
  assert.equal(f.title, 'Page 1 nests content too deep to read in full');
  assert.equal(f.check, 'under-box');
  assert.equal(f.severity, 'warn');
  assert.equal(f.page, 1);
  assert.match(f.detail, /more than 100 levels deep/);
  const v = verdictFor(r);
  assert.equal(v.tone, 'warn');
  assert.match(v.line, /^Check incomplete/);
});

test('nesting past the limit is reported even when pdf.js still reads it', async () => {
  const r = await run(nested(150));
  assert.equal(deep(r).length, 1);
});

test('the limit is 100 levels', async () => {
  assert.equal(deep(await run(nested(100))).length, 0);
  assert.equal(deep(await run(nested(101))).length, 1);
});

test('resources inherited from the page tree are followed', async () => {
  assert.equal(deep(await run(nested(150, { inherit: true }))).length, 1);
});

test('a form that lists itself in its own resources is not deep nesting', async () => {
  const r = await run(nested(3, { loop: true }));
  assert.equal(deep(r).length, 0);
});
