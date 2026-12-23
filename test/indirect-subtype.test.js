// A form XObject whose /Subtype /Form is written as a reference to the name
// (`/Subtype 12 0 R`, object 12 being /Form) is a form all the same: pdf.js
// follows the reference and draws it. blackbar compared the raw value with
// /Form, so it passed over such a form when it looked for damaged forms,
// counted a busy page's instructions and measured nesting, and a damaged
// form, or one drawn many times, passed as "No leaks found". A /Filter
// written as a reference is followed too. An image (/Subtype /Image, direct
// or by reference) is still never read as a form.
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
const busy = (r) => r.findings.filter((f) => /has too many drawing instructions to read/.test(f.title));
const deep = (r) => r.findings.filter((f) => /nests content too deep to read in full/.test(f.title));
const leaks = (r) => r.findings.filter((f) => f.severity === 'leak');
const cut = (d) => d.subarray(0, Math.floor(d.length / 2));
const flate = (s, edit = (d) => d) => bin(edit(new Uint8Array(deflateSync(Buffer.from(s, 'latin1')))));
const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
const NAME = text(72, 700, 12, 'Account holder Quinn Arbor');

// One page drawing XObject /Fm0 (`times` times) under a black box. The
// XObject's data is `data` Flate-encoded and changed by `edit`. `subtype`
// is the name it is given: 'Form' or 'Image', written as a reference to the
// name when `indirect`; `filter` is 'direct', 'ref' (a reference to the
// name) or 'array' (an array holding a reference to it).
function page({ data = NAME, edit = (d) => d, subtype = 'Form', indirect = true, filter = 'direct', times = 1 } = {}) {
  const pdf = new Pdf();
  const font = pdf.add(FONT);
  const pagesN = pdf.reserve();
  const name = pdf.add(`/${subtype}`);
  const fl = pdf.add('/FlateDecode');
  const f = { direct: '/FlateDecode', ref: `${fl} 0 R`, array: `[${fl} 0 R]` }[filter];
  const st = indirect ? `${name} 0 R` : `/${subtype}`;
  const extra = subtype === 'Image' ? '/Width 8 /Height 8 /BitsPerComponent 8 /ColorSpace /DeviceGray' : `/BBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >>`;
  const z = flate(data, edit);
  const fm = pdf.add(`<< /Type /XObject /Subtype ${st} ${extra} /Filter ${f} /Length ${z.length} >>\nstream\n${z}\nendstream`);
  const pc = 'q /Fm0 Do Q\n'.repeat(times) + box(160, 695, 90, 18);
  const c = pdf.add(`<< /Length ${pc.length} >>\nstream\n${pc}\nendstream`);
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Fm0 ${fm} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('a damaged form with its /Subtype written as a reference is reported, not passed', async () => {
  const r = await run(page({ edit: cut }));
  const f = damaged(r);
  assert.equal(f.length, 1, JSON.stringify(r.findings.map((x) => x.title)));
  assert.equal(f[0].page, 1);
  assert.match(f[0].detail, /^Content this page draws inside it \(a form XObject\) is damaged/);
  assert.equal(verdictFor(r).line, 'Check incomplete, 1 warning to review');
});

test('a damaged form with its /Filter written as a reference is reported', async () => {
  for (const filter of ['ref', 'array']) {
    for (const indirect of [false, true]) {
      const r = await run(page({ edit: cut, filter, indirect }));
      assert.equal(damaged(r).length, 1, JSON.stringify({ filter, indirect }));
      assert.notEqual(verdictFor(r).tone, 'pass');
    }
  }
});

test('an intact form with references for /Subtype and /Filter is no damage, and its text under the box leaks', async () => {
  for (const filter of ['direct', 'ref', 'array']) {
    const r = await run(page({ filter }));
    assert.equal(damaged(r).length, 0, filter);
    assert.equal(leaks(r).length, 1, filter);
    assert.match(leaks(r)[0].recovered, /Quinn Arbor/);
  }
});

test('a form with its /Subtype written as a reference counts each time it is drawn toward a busy page', async () => {
  const squares = '0 0 1 1 re f\n'.repeat(10000);
  const r = await run(page({ data: squares, times: 101 }));
  assert.equal(busy(r).length, 1, JSON.stringify(r.findings.map((x) => x.title)));
  assert.notEqual(verdictFor(r).tone, 'pass');
  const few = await run(page({ data: squares, times: 5 }));
  assert.equal(busy(few).length, 0);
});

test('an image, its /Subtype direct or a reference, is still not read as a form', async () => {
  for (const indirect of [false, true]) {
    // Data that would count as millions of instructions if read as content.
    const r = await run(page({ subtype: 'Image', indirect, data: '0 0 1 1 re f\n'.repeat(10000), times: 101 }));
    assert.equal(busy(r).length, 0, `busy, indirect ${indirect}`);
    const d = await run(page({ subtype: 'Image', indirect, edit: cut }));
    assert.equal(damaged(d).length, 0, `damaged, indirect ${indirect}`);
  }
});

test('forms nested too deep are found through /Subtype references', async () => {
  const pdf = new Pdf();
  const form = pdf.add('/Form');
  const draw = '/X Do\n';
  let ref = pdf.add(`<< /Type /XObject /Subtype ${form} 0 R /BBox [0 0 612 792] /Length 0 >>\nstream\n\nendstream`);
  for (let i = 1; i < 150; i++) {
    ref = pdf.add(`<< /Type /XObject /Subtype ${form} 0 R /BBox [0 0 612 792] /Resources << /XObject << /X ${ref} 0 R >> >> /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
  }
  const c = pdf.add(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
  const pagesN = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /X ${ref} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  const r = await run(pdf.bytes(`/Root ${cat} 0 R`));
  assert.equal(deep(r).length, 1);
});

test('the service worker cache is renewed for forms with references', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 193, 'cache version bumped for forms with references');
});
