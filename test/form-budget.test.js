// The forms a page draws are decoded to find damage, at most 5,000 per
// file. Images drawn by name used up that budget as well, a form first
// read through a loop or past 100 levels was kept as undamaged for every
// later page that drew it, and a form past the budget was passed over
// without a word.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { rawChecks } from '../src/audit.js';
import { Pdf, text } from '../scripts/make-samples.mjs';

const bin = (u8) => Buffer.from(u8).toString('latin1');
const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
const IMG = '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Length 1 >>\nstream\n\x80\nendstream';
const NAME = text(72, 700, 12, 'Account holder Quinn Arbor');
const formBody = (s, res = '') => `<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] ${res} /Length ${s.length} >>\nstream\n${s}\nendstream`;
const cutForm = (font) => {
  const z = bin(new Uint8Array(deflateSync(Buffer.from(NAME, 'latin1'))).subarray(0, 20));
  return `<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Filter /FlateDecode /Length ${z.length} >>\nstream\n${z}\nendstream`;
};
const xo = (named) => `/Resources << /XObject << ${Object.entries(named).map(([k, v]) => `/${k} ${v} 0 R`).join(' ')} >> >>`;
const draws = (named) => Object.keys(named).map((k) => `/${k} Do\n`).join('');

// Pages, each drawing its `named` XObjects (name -> object number) in
// order. `build(pdf, font)` gives the list of those maps.
async function check(build) {
  const pdf = new Pdf();
  const font = pdf.add(FONT);
  const pagesN = pdf.reserve();
  const kids = build(pdf, font).map((named) => {
    const d = draws(named);
    const c = pdf.add(`<< /Length ${d.length} >>\nstream\n${d}\nendstream`);
    return pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] ${xo(named)} /Contents ${c} 0 R >>`);
  });
  pdf.set(pagesN, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  const raw = rawChecks.rawView(pdf.bytes(`/Root ${cat} 0 R`));
  const out = [];
  await rawChecks.checkUnreadableContent(kids.map((num, i) => ({ n: i + 1, ref: { num } })), raw, out);
  return out;
}
const pagesOf = (out) => out.map((f) => f.page);
const many = (n, add) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`X${i}`, add()]));

test('images a page draws do not use up the form budget', async () => {
  const out = await check((pdf, font) => [{ ...many(5000, () => pdf.add(IMG)), Fm: pdf.add(cutForm(font)) }]);
  assert.deepEqual(pagesOf(out), [1]);
  assert.match(out[0].detail, /a form XObject/);
});

test('a form past the budget makes the page incomplete, not a pass', async () => {
  const out = await check((pdf, font) => [{ ...many(5000, () => pdf.add(formBody(''))) }, { Fm: pdf.add(cutForm(font)) }]);
  assert.deepEqual(pagesOf(out), [2]);
  assert.equal(out[0].title, 'Page 2 is damaged and could only be read in part');
  assert.match(out[0].detail, /first 5,000 forms/);
});

test('5,000 forms and nothing past them pass', async () => {
  const out = await check((pdf) => [{ ...many(5000, () => pdf.add(formBody(''))) }, { I: pdf.add(IMG) }]);
  assert.deepEqual(out, []);
});

test('a form first read inside a loop is checked again when a page draws it', async () => {
  // A draws B and then a damaged form; B draws A. Page 1 reads B with A
  // already open above it, so B alone looks whole; page 2 draws B, which
  // reaches the damage through A.
  const out = await check((pdf, font) => {
    const a = pdf.reserve();
    const cut = pdf.add(cutForm(font));
    const b = pdf.add(formBody('/A Do\n', xo({ A: a })));
    pdf.set(a, formBody('/B Do\n/D Do\n', xo({ B: b, D: cut })));
    return [{ A: a }, { B: b }];
  });
  assert.deepEqual(pagesOf(out), [1, 2]);
});

test('a form first read past 100 levels is checked again when a page draws it nearer the top', async () => {
  // Page 1 draws a chain of 120 forms whose last draws a damaged form, too
  // deep to follow; page 2 draws the 60th, 60 levels above the damage.
  const out = await check((pdf, font) => {
    let ref = pdf.add(formBody('/D Do\n', xo({ D: pdf.add(cutForm(font)) })));
    let mid;
    for (let i = 1; i < 120; i++) {
      ref = pdf.add(formBody('/X Do\n', xo({ X: ref })));
      if (i === 60) mid = ref;
    }
    return [{ X: ref }, { X: mid }];
  });
  assert.deepEqual(pagesOf(out), [2]);
});

test('a loop of forms drawn on many pages stays within the budget', async () => {
  const out = await check((pdf) => {
    const a = pdf.reserve();
    const b = pdf.add(formBody('/A Do\n', xo({ A: a })));
    pdf.set(a, formBody('/B Do\n', xo({ B: b })));
    return Array.from({ length: 6000 }, (_, i) => (i % 2 ? { B: b } : { A: a }));
  });
  assert.deepEqual(out, []);
});

test('the service worker cache is renewed for the form budget', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 197, 'cache version bumped for the form budget');
});
