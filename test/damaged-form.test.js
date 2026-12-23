// A damaged form XObject: pdf.js reads a form a page draws only as far as
// its data goes, as it does a page's own content, and says nothing. With
// the name in a form whose Flate data breaks off, the page passed as "No
// leaks found" while a reader that recovers more of the data shows it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { verdictFor } from '../src/app.js';
import { Pdf, text, box } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const bin = (u8) => Buffer.from(u8).toString('latin1');
const damaged = (r) => r.findings.filter((f) => /is damaged and could only be read in part/.test(f.title));
const cut = (d) => d.subarray(0, Math.floor(d.length / 2));
const corrupt = (d) => d.map((b, i) => (i > 2 && i < d.length - 4 ? b ^ 0x5a : b));

const NAME = text(72, 700, 12, 'Account holder Quinn Arbor');
const flate = (s, edit = (d) => d) => bin(edit(new Uint8Array(deflateSync(Buffer.from(s, 'latin1')))));

// One page drawing form /Fm0 under a black box. The form holds the name,
// or (with `nested`) draws form /Fm1 that does. `edit` changes the Flate
// data of the form holding the name; `draw` is how the page draws /Fm0.
function formPage({ edit = (d) => d, nested = false, draw = '/Fm0 Do\n', inherit = false } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const fonts = `/Font << /F1 ${font} 0 R >>`;
  const data = flate(NAME, edit);
  const inner = pdf.add(`<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << ${fonts} >> /Filter /FlateDecode /Length ${data.length} >>\nstream\n${data}\nendstream`);
  let fm = inner;
  if (nested) {
    const outer = flate('q /Fm1 Do Q\n');
    fm = pdf.add(`<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << /XObject << /Fm1 ${inner} 0 R >> >> /Filter /FlateDecode /Length ${outer.length} >>\nstream\n${outer}\nendstream`);
  }
  const pc = draw + box(160, 695, 90, 18);
  const c = pdf.add(`<< /Length ${pc.length} >>\nstream\n${pc}\nendstream`);
  const res = `/Resources << /XObject << /Fm0 ${fm} 0 R >> >>`;
  const pageN = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] ${inherit ? '' : res} /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 ${inherit ? res : ''} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('an intact form with the name under a box is a leak and no damage', async () => {
  for (const nested of [false, true]) {
    const r = await run(formPage({ nested }));
    assert.equal(damaged(r).length, 0);
    assert.equal(r.findings.filter((f) => f.severity === 'leak').length, 1);
  }
});

for (const [name, edit] of [['cut short', cut], ['corrupt', corrupt]]) {
  test(`a form drawn by the page with data ${name} is reported, not passed`, async () => {
    const r = await run(formPage({ edit }));
    const f = damaged(r);
    assert.equal(f.length, 1);
    assert.equal(f[0].page, 1);
    assert.equal(f[0].severity, 'warn');
    assert.match(f[0].detail, /^Content this page draws inside it \(a form XObject\) is damaged/);
    assert.equal(verdictFor(r).line, 'Check incomplete, 1 warning to review');
  });
}

test('a damaged form drawn by a form, or listed in inherited resources, is reported', async () => {
  for (const opts of [{ nested: true }, { inherit: true }]) {
    const r = await run(formPage({ edit: cut, ...opts }));
    assert.equal(damaged(r).length, 1, JSON.stringify(opts));
    assert.notEqual(verdictFor(r).tone, 'pass');
  }
});

test('a damaged form the page lists but never draws is not damage', async () => {
  const r = await run(formPage({ edit: cut, draw: '' }));
  assert.equal(damaged(r).length, 0);
});

test('the service worker cache is renewed for damaged forms', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 191, 'cache version bumped for damaged forms');
});

// Forms are read at most FORM_MAX (5000) per file. Once that many are read,
// later pages still have their own content decoded, as before forms were:
// a page whose first content stream draws a form not yet read, and whose
// second is cut short, is still damaged.
function pastFormBudget() {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const stream = (dict, d) => pdf.add(`<< ${dict} /Length ${d.length} >>\nstream\n${d}\nendstream`);
  const form = (d, res = '') => stream(`/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << ${res} >>`, d);
  const draws = (names) => names.map((_, i) => `/X${i} Do`).join('\n');
  const xobjs = (names) => `/XObject << ${names.map((n, i) => `/X${i} ${n} 0 R`).join(' ')} >>`;
  // 200 groups of 30 forms: 6200 forms, past the 5000 read.
  const groups = [];
  for (let g = 0; g < 200; g++) {
    const leaves = Array.from({ length: 30 }, () => form('q Q'));
    groups.push(form(draws(leaves), xobjs(leaves)));
  }
  const p1 = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << ${xobjs(groups)} >> /Contents ${stream('', draws(groups))} 0 R >>`);
  const fresh = form('q Q');
  const name = bin(cut(new Uint8Array(deflateSync(Buffer.from(NAME, 'latin1')))));
  const own = [stream('', '/X0 Do\n'), stream('/Filter /FlateDecode', name)];
  const b = box(160, 695, 90, 18);
  const p2 = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> ${xobjs([fresh])} >> /Contents [${own[0]} 0 R ${own[1]} 0 R ${stream('', b)} 0 R] >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${p1} 0 R ${p2} 0 R] /Count 2 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('past the forms read per file, a page with damaged content of its own is still reported', async () => {
  const r = await run(pastFormBudget());
  // Page 1 draws more forms than are read, so it is named too.
  assert.deepEqual(damaged(r).map((f) => f.page), [1, 2]);
  assert.match(damaged(r)[0].detail, /first 5,000 forms/);
  assert.match(damaged(r)[1].detail, /^The data that draws this page is damaged/);
  assert.equal(verdictFor(r).tone, verdictFor(await run(formPage({ edit: cut }))).tone);
});

test('the service worker cache is renewed for the form budget fix', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 192, 'cache version bumped for the form budget fix');
});
