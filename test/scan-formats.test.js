// Scans as scanners store them: 1-bit bilevel pages (what CCITT and JBIG2
// decode to; pdf.js hands them over as kind 1, GRAYSCALE_1BPP), baseline
// JPEG pages, and long multi-page scans, whose decoded pixels must be freed
// page by page. Files are built in code (scripts/scan-fixtures.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { scannedPdf, longScan, BAR_A, BAR_B } from '../scripts/scan-fixtures.mjs';

const near = (a, b, d = 3) => a.every((v, i) => Math.abs(v - b[i]) <= d);

// Page 1: a name under BAR_B, OCR noise under BAR_A. Page 2: no bars.
const twoPages = (format) =>
  scannedPdf([{ bars: [BAR_A, BAR_B], under: ['..1=1=', 'John Smith'] }, {}], { format });

// d: how far (pt) an outline may be off; the JPEG encoder keeps 8x8 block
// means only, so its bar edges can move by up to a block (5.8 pt).
async function barsFound(format, d = 3) {
  const r = await audit(twoPages(format), { pdfjs });
  const under = r.findings.filter((f) => f.check === 'under-box');
  const leaks = under.filter((f) => f.severity === 'leak');
  assert.equal(leaks.length, 1, JSON.stringify(r.findings, null, 1));
  assert.equal(leaks[0].page, 1);
  assert.equal(leaks[0].recovered, 'John Smith');
  assert.ok(near(leaks[0].rect, BAR_B, d), JSON.stringify(leaks[0].rect));
  const noise = under.find((f) => f.severity === 'warn' && f.page === 1);
  assert.match(noise.title, /nothing readable under 1 black bar on page 1/);
  assert.ok(near(noise.rect, BAR_A, d), JSON.stringify(noise.rect));
  // Page 2 is read as a scan too (no bars, so its OCR layer is only noted).
  assert.ok(r.findings.some((f) => f.page === 2 && /scanned image/.test(f.title)), JSON.stringify(r.findings, null, 1));
  for (const f of r.findings) assert.doesNotMatch(`${f.title} ${f.detail} ${f.fix || ''}`, /\bsafe/i);
}

test('a 1-bit bilevel scan (Flate, BitsPerComponent 1): bars are found and the name under one leaks', async () => {
  await barsFound('bilevel');
});

test('a 1-bit scan stored inverted with /Decode [1 0] reads the same', async () => {
  await barsFound('bilevel-decode');
});

test('a baseline JPEG scan (DCTDecode): bars are found and the name under one leaks', async () => {
  await barsFound('jpeg', 6);
});

test('a long scan frees each page\'s decoded pixels once the page is read', async () => {
  const n = 12;
  const cleaned = new Set();
  // pdf.js with getPage wrapped to see which pages are cleaned up.
  const spy = {
    ...pdfjs,
    getDocument(opts) {
      const task = pdfjs.getDocument(opts);
      const promise = task.promise.then((doc) => {
        const getPage = doc.getPage.bind(doc);
        doc.getPage = async (k) => {
          const page = await getPage(k);
          const cleanup = page.cleanup.bind(page);
          page.cleanup = (...a) => {
            cleaned.add(k);
            return cleanup(...a);
          };
          return page;
        };
        return doc;
      });
      return { promise, destroy: () => task.destroy() };
    },
  };
  const t0 = performance.now();
  const r = await audit(longScan(n), { pdfjs: spy });
  const ms = performance.now() - t0;
  assert.deepEqual([...cleaned].sort((a, b) => a - b), Array.from({ length: n }, (_, i) => i + 1));
  const leaks = r.findings.filter((f) => f.severity === 'leak');
  assert.deepEqual(leaks.map((f) => f.page), [1, 4, 7, 10]);
  assert.ok(leaks.every((f) => f.recovered === 'Jane Doe'));
  // Nothing in the result holds pixel data.
  const big = JSON.stringify(r, (k, v) => (ArrayBuffer.isView(v) && v.length > 1000 ? '<pixels>' : v));
  assert.doesNotMatch(big, /<pixels>/);
  assert.ok(ms < 10000, `audit took ${Math.round(ms)} ms`);
});
