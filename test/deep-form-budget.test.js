// The nesting check follows the forms a page lists, at most 5,000 per
// file. Images listed by name used up that budget as well, a page past
// the budget was passed over without a word, and a form first followed
// inside a loop was kept with too few levels below it for every later page
// that listed it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { rawChecks } from '../src/audit.js';
import { Pdf } from '../scripts/make-samples.mjs';

const IMG = '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Length 1 >>\nstream\n\x80\nendstream';
const formBody = (s, res = '') => `<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] ${res} /Length ${s.length} >>\nstream\n${s}\nendstream`;
const xo = (named) => `/Resources << /XObject << ${Object.entries(named).map(([k, v]) => `/${k} ${v} 0 R`).join(' ')} >> >>`;
const draws = (named) => Object.keys(named).map((k) => `/${k} Do\n`).join('');
const lists = (named) => formBody(draws(named), xo(named));

// Pages, each listing and drawing its `named` XObjects (name -> object
// number). `build(pdf)` gives the list of those maps.
async function check(build) {
  const pdf = new Pdf();
  const pagesN = pdf.reserve();
  const kids = build(pdf).map((named) => {
    const d = draws(named);
    const c = pdf.add(`<< /Length ${d.length} >>\nstream\n${d}\nendstream`);
    return pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] ${xo(named)} /Contents ${c} 0 R >>`);
  });
  pdf.set(pagesN, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  const raw = rawChecks.rawView(pdf.bytes(`/Root ${cat} 0 R`));
  const out = [];
  await rawChecks.checkDeepForms(kids.map((num, i) => ({ n: i + 1, ref: { num } })), raw, out);
  return out;
}
const pagesOf = (out) => out.map((f) => f.page);
const many = (n, add) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`X${i}`, add()]));
// A chain of `n` forms, each listing the next; the object number of the top.
const chain = (pdf, n) => {
  let ref = pdf.add(formBody(''));
  for (let i = 1; i < n; i++) ref = pdf.add(lists({ X: ref }));
  return ref;
};

test('images a page lists do not use up the nesting budget', async () => {
  const out = await check((pdf) => [{ ...many(5000, () => pdf.add(IMG)), Fm: chain(pdf, 101) }]);
  assert.deepEqual(pagesOf(out), [1]);
  assert.equal(out[0].title, 'Page 1 nests content too deep to read in full');
});

test('a form past the nesting budget makes the page incomplete, not a pass', async () => {
  const out = await check((pdf) => [{ ...many(5000, () => pdf.add(formBody(''))) }, { Fm: chain(pdf, 101) }]);
  assert.deepEqual(pagesOf(out), [2]);
  assert.equal(out[0].title, 'Page 2 is damaged and could only be read in part');
  assert.match(out[0].detail, /first 5,000 forms/);
});

test('a page past both budgets is named once', async () => {
  const pdf = new Pdf();
  const pagesN = pdf.reserve();
  const named = { ...many(5001, () => pdf.add(formBody(''))) };
  const d = draws(named);
  const c = pdf.add(`<< /Length ${d.length} >>\nstream\n${d}\nendstream`);
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] ${xo(named)} /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  const raw = rawChecks.rawView(pdf.bytes(`/Root ${cat} 0 R`));
  const out = [];
  const pages = [{ n: 1, ref: { num: pg } }];
  await rawChecks.checkUnreadableContent(pages, raw, out);
  await rawChecks.checkDeepForms(pages, raw, out);
  assert.deepEqual(out.map((f) => f.title), ['Page 1 is damaged and could only be read in part']);
});

test('5,000 forms and nothing past them pass the nesting check', async () => {
  const out = await check((pdf) => [{ ...many(5000, () => pdf.add(formBody(''))) }, { I: pdf.add(IMG) }]);
  assert.deepEqual(out, []);
});

test('a form first followed inside a loop is followed again when a page lists it', async () => {
  // A lists B and then a chain of 100 forms; B lists A. Page 1 follows B
  // with A already open above it, so B alone looks one level deep; page 2
  // lists B, which reaches 102 levels through A.
  const out = await check((pdf) => {
    const a = pdf.reserve();
    const b = pdf.add(lists({ A: a }));
    pdf.set(a, lists({ B: b, C: chain(pdf, 100) }));
    return [{ A: a }, { B: b }];
  });
  assert.deepEqual(pagesOf(out), [1, 2]);
  assert.ok(out.every((f) => /nests content too deep/.test(f.title)));
});

test('a loop of forms listed on many pages stays within the nesting budget', async () => {
  const t0 = Date.now();
  const out = await check((pdf) => {
    const a = pdf.reserve();
    const b = pdf.add(lists({ A: a }));
    pdf.set(a, lists({ B: b }));
    return Array.from({ length: 6000 }, (_, i) => (i % 2 ? { B: b } : { A: a }));
  });
  assert.deepEqual(out, []);
  assert.ok(Date.now() - t0 < 5000);
});

test('the service worker cache is renewed for the nesting budget', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 198, 'cache version bumped for the nesting budget');
});
