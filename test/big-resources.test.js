// A page whose resources list more than 256 entries: blackbar's object
// reader gave up on any dict that long, so a page listing 300 images next
// to a damaged form under a black box passed as "No leaks found", and the
// busy-page counter and the nesting check never saw the forms it draws.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit, rawChecks } from '../src/audit.js';
import { verdictFor } from '../src/app.js';
import { Pdf, text, box } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const bin = (u8) => Buffer.from(u8).toString('latin1');
const titles = (r) => JSON.stringify(r.findings.map((f) => f.title));
const damaged = (r) => r.findings.filter((f) => /is damaged and could only be read in part/.test(f.title));
const busy = (r) => r.findings.filter((f) => /has too many drawing instructions to read/.test(f.title));
const deep = (r) => r.findings.filter((f) => /nests content too deep to read in full/.test(f.title));

const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
const IMG = '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Length 1 >>\nstream\n\x80\nendstream';
const NAME = text(72, 700, 12, 'Account holder Quinn Arbor');
const formBody = (s, res = '') => `<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] ${res} /Length ${s.length} >>\nstream\n${s}\nendstream`;
// A form holding the name whose Flate data breaks off after 20 bytes.
const cutForm = (font) => {
  const z = bin(new Uint8Array(deflateSync(Buffer.from(NAME, 'latin1'))).subarray(0, 20));
  return `<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Filter /FlateDecode /Length ${z.length} >>\nstream\n${z}\nendstream`;
};
// `n` references to image `img`, named /I0 to /I(n-1).
const images = (n, img) => Array.from({ length: n }, (_, i) => `/I${i} ${img} 0 R`).join(' ');

// One page drawing `draw` with a black box over the name, its /XObject
// dict listing `extra` images and then `forms` (name -> object number),
// written in the page dict or (`indirect`) as an object of its own.
function page({ extra, forms, draw, indirect = false, pdf = new Pdf(), font = pdf.add(FONT) }) {
  const pagesN = pdf.reserve();
  const img = pdf.add(IMG);
  const named = Object.entries(forms(pdf, font)).map(([k, v]) => `/${k} ${v} 0 R`).join(' ');
  let xo = `<< ${images(extra, img)} ${named} >>`;
  if (indirect) xo = `${pdf.add(xo)} 0 R`;
  const d = draw + box(160, 695, 90, 18);
  const c = pdf.add(`<< /Length ${d.length} >>\nstream\n${d}\nendstream`);
  const p = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject ${xo} >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${p} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}
const damagedPage = (extra, indirect = false) => page({ extra, indirect, draw: '/Fm0 Do\n', forms: (pdf, font) => ({ Fm0: pdf.add(cutForm(font)) }) });

for (const indirect of [false, true]) {
  test(`a damaged form next to 300 other XObjects is reported (${indirect ? 'own object' : 'in the page dict'})`, async () => {
    const r = await run(damagedPage(300, indirect));
    const [f] = damaged(r);
    assert.ok(f, titles(r));
    assert.equal(damaged(r).length, 1);
    assert.equal(f.page, 1);
    assert.match(f.detail, /a form XObject/);
    assert.equal(verdictFor(r).line, 'Check incomplete, 1 warning to review');
  });
}

test('a damaged form drawn by a form whose resources list 300 XObjects is reported', async () => {
  const r = await run(
    page({
      extra: 0,
      draw: '/Outer Do\n',
      forms: (pdf, font) => {
        const img = pdf.add(IMG);
        const inner = pdf.add(cutForm(font));
        return { Outer: pdf.add(formBody('/Fm1 Do\n', `/Resources << /XObject << ${images(300, img)} /Fm1 ${inner} 0 R >> >>`)) };
      },
    }),
  );
  assert.equal(damaged(r).length, 1, titles(r));
});

test('a form drawn 101 times next to 300 other XObjects makes the page busy', async () => {
  const squares = '0 0 1 1 re f\n'.repeat(10000);
  const r = await run(page({ extra: 300, draw: '/Fm Do\n'.repeat(101), forms: (pdf) => ({ Fm: pdf.add(formBody(squares)) }) }));
  assert.deepEqual(busy(r).map((f) => f.page), [1], titles(r));
});

test('forms nested 150 deep next to 300 other XObjects give the nesting warning', async () => {
  const draw = '/X Do\n';
  const r = await run(
    page({
      extra: 300,
      draw,
      forms: (pdf) => {
        let ref = pdf.add(formBody(''));
        for (let i = 1; i < 150; i++) ref = pdf.add(formBody(draw, `/Resources << /XObject << /X ${ref} 0 R >> >>`));
        return { X: ref };
      },
    }),
  );
  assert.deepEqual(deep(r).map((f) => f.page), [1], titles(r));
});

test('a page with 300 XObjects and nothing wrong passes', async () => {
  const r = await run(page({ extra: 300, draw: '/I7 Do\n', forms: () => ({}) }));
  assert.equal(damaged(r).length + busy(r).length + deep(r).length, 0, titles(r));
});

test('an XObject list too long to read makes the check incomplete, not a pass', async () => {
  // Past the 100,000 entries blackbar reads in one resources dict.
  const r = await run(page({ extra: 100_001, indirect: true, draw: '/I7 Do\n', forms: () => ({}) }));
  const [f] = damaged(r);
  assert.ok(f, titles(r));
  assert.match(f.detail, /resources/);
  assert.match(verdictFor(r).line, /^Check incomplete/);
});

test('10,000 pages sharing one 5,000-entry resources dict are read quickly', async () => {
  // Each big dict is read once, not once per page. The bound is generous:
  // it catches reading the dict again for each page (tens of seconds).
  const pdf = new Pdf();
  const font = pdf.add(FONT);
  const pagesN = pdf.reserve();
  const img = pdf.add(IMG);
  const xo = pdf.add(`<< ${images(5000, img)} /Fm0 ${pdf.add(cutForm(font))} 0 R >>`);
  const res = pdf.add(`<< /Font << /F1 ${font} 0 R >> /XObject ${xo} 0 R >>`);
  const d = '/Fm0 Do\n/I4999 Do\n';
  const c = pdf.add(`<< /Length ${d.length} >>\nstream\n${d}\nendstream`);
  const kids = [];
  for (let i = 0; i < 10000; i++) kids.push(pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources ${res} 0 R /Contents ${c} 0 R >>`));
  pdf.set(pagesN, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  const raw = rawChecks.rawView(pdf.bytes(`/Root ${cat} 0 R`));
  const pages = kids.map((num, i) => ({ n: i + 1, ref: { num } }));
  const t0 = performance.now();
  await raw.objs();
  const t1 = performance.now();
  let ops = 0;
  for (const p of pages) ops = Math.max(ops, await raw.pageOps(p.ref.num));
  const out = [];
  await rawChecks.checkUnreadableContent(pages, raw, out);
  await rawChecks.checkDeepForms(pages, raw, out);
  const t2 = performance.now();
  console.log(`# objects ${Math.round(t1 - t0)} ms, page checks ${Math.round(t2 - t1)} ms`);
  assert.ok(ops >= 2, `ops ${ops}`);
  assert.equal(out.length, 10000);
  assert.ok(out.every((f) => /is damaged/.test(f.title)));
  assert.ok(t2 - t1 < 3000, `took ${Math.round(t2 - t1)} ms`);
});

test('the service worker cache is renewed for long resource lists', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 196, 'cache version bumped for long resource lists');
});
