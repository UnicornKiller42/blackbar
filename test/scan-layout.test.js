// Scans placed in odd ways: flipped, mirrored or turned images, pages with a
// moved MediaBox, a CropBox or /Rotate, other pixel formats, scans stored as
// several images (halves, strips), text drawn on top of a bar, and pages
// whose pixels cannot be read. Files are built in code
// (scripts/scan-fixtures.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { text } from '../scripts/make-samples.mjs';
import { scanPixels, scannedPdf, scanLayout, flipRows, mirror, quarterTurn, BAR_A, BAR_B } from '../scripts/scan-fixtures.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const leaksOf = (r) => r.findings.filter((f) => f.severity === 'leak');
const dump = (r) => JSON.stringify(r.findings.map((f) => [f.severity, f.title, f.recovered, f.rect]), null, 1);
const near = (a, b, d = 3) => a.every((v, i) => Math.abs(v - b[i]) <= d);
const noSafe = (r) => {
  for (const f of r.findings) assert.doesNotMatch(`${f.title} ${f.detail} ${f.fix || ''}`, /\bsafe/i);
};

const iw = 850, ih = 1100;
const PAGE = [612, 0, 0, 792, 0, 0];
const px = scanPixels({ iw, ih, bars: [BAR_A, BAR_B] });
const ocrLine = (x, y, s) => text(x, y, 10, s, '3 Tr ');
// The OCR layer, moved by (dx, dy): noise under BAR_A, a name under BAR_B.
const ocr = (dx = 0, dy = 0) =>
  ocrLine(72 + dx, 740 + dy, 'The court finds as follows.') +
  ocrLine(104 + dx, 604 + dy, '..1=1=') +
  ocrLine(104 + dx, 404 + dy, 'John Smith') +
  ocrLine(72 + dx, 300 + dy, 'Signed by the clerk of the court.');

// The name under BAR_B leaks and the noise under BAR_A is a warning, both
// outlined where the bars are (moved by (dx, dy)).
function barsFound(r, dx = 0, dy = 0, what = '') {
  const leaks = leaksOf(r);
  assert.equal(leaks.length, 1, `${what}: ${dump(r)}`);
  assert.equal(leaks[0].recovered, 'John Smith', what);
  assert.match(leaks[0].title, /^Words under a black bar in a scanned page on page 1$/, what);
  const at = (b) => [b[0] + dx, b[1] + dy, b[2] + dx, b[3] + dy];
  assert.ok(near(leaks[0].rect, at(BAR_B)), `${what}: ${JSON.stringify(leaks[0].rect)}`);
  const warn = r.findings.find((f) => f.severity === 'warn' && /nothing readable under 1 black bar/.test(f.title));
  assert.ok(warn && near(warn.rect, at(BAR_A)), `${what}: ${dump(r)}`);
  noSafe(r);
}

test('flipped, mirrored and turned placements, and other pixel formats, map bars to the right place', async () => {
  const cases = {
    'upside down, drawn with a negative y scale': { images: [{ px: flipRows(px, iw, ih), iw, ih, place: [612, 0, 0, -792, 0, 792] }] },
    'mirrored, drawn with a negative x scale': { images: [{ px: mirror(px, iw, ih), iw, ih, place: [-612, 0, 0, 792, 612, 0] }] },
    'stored on its side and turned a quarter': { images: [{ px: quarterTurn(px, iw, ih), iw: ih, ih: iw, place: [0, 792, -612, 0, 612, 0] }] },
    '1-bit, turned a quarter': { images: [{ px: quarterTurn(px, iw, ih), iw: ih, ih: iw, format: 'bilevel', place: [0, 792, -612, 0, 612, 0] }] },
    '1-bit, upside down': { images: [{ px: flipRows(px, iw, ih), iw, ih, format: 'bilevel', place: [612, 0, 0, -792, 0, 792] }] },
    'on a page with /Rotate 90': { images: [{ px, iw, ih, place: PAGE }], rotate: 90 },
    'on a page with a CropBox': { images: [{ px, iw, ih, place: PAGE }], crop: [20, 20, 592, 772] },
    'DeviceRGB': { images: [{ px, iw, ih, format: 'rgb8', place: PAGE }] },
    '8-bit grey with /Decode [1 0]': { images: [{ px, iw, ih, format: 'gray8-decode', place: PAGE }] },
    'with a fully opaque /SMask (RGBA pixels)': { images: [{ px, iw, ih, smask: true, place: PAGE }] },
  };
  for (const [what, c] of Object.entries(cases)) barsFound(await run(scanLayout({ ...c, ocr: ocr() })), 0, 0, what);
  // A MediaBox that does not start at 0 0.
  const moved = scanLayout({ images: [{ px, iw, ih, place: [612, 0, 0, 792, 100, 100] }], ocr: ocr(100, 100), media: [100, 100, 712, 892] });
  barsFound(await run(moved), 100, 100, 'MediaBox from 100 100');
});

// A scan stored as several images that tile the page between them.
const rows = (k, n) => px.slice(Math.round((k * ih) / n) * iw, Math.round(((k + 1) * ih) / n) * iw);
function tiles(n) {
  const images = [];
  for (let k = 0; k < n; k++) {
    const y0 = Math.round((k * ih) / n), y1 = Math.round(((k + 1) * ih) / n);
    const top = 792 - (y0 * 792) / ih, bottom = 792 - (y1 * 792) / ih;
    images.push({ px: rows(k, n), iw, ih: y1 - y0, place: [612, 0, 0, top - bottom, 0, bottom] });
  }
  return images;
}

test('a scan stored as two half-page images is read as a scan: the name under a bar leaks', async () => {
  barsFound(await run(scanLayout({ images: tiles(2), ocr: ocr() })), 0, 0, 'top and bottom halves');
  barsFound(await run(scanLayout({ images: tiles(2), ocr: ocr(), textFirst: true })), 0, 0, 'halves, OCR drawn first');
});

test('a scan stored as eight strips is read as a scan', async () => {
  barsFound(await run(scanLayout({ images: tiles(8), ocr: ocr() })), 0, 0, 'eight strips');
});

test('a scan stored as left and right halves is read as a scan', async () => {
  const half = (x0) => {
    const out = new Uint8Array(425 * ih);
    for (let y = 0; y < ih; y++) out.set(px.subarray(y * iw + x0, y * iw + x0 + 425), y * 425);
    return out;
  };
  const images = [
    { px: half(0), iw: 425, ih, place: [306, 0, 0, 792, 0, 0] },
    { px: half(425), iw: 425, ih, place: [306, 0, 0, 792, 306, 0] },
  ];
  // BAR_A and BAR_B (x 100 to 250) lie in the left half.
  barsFound(await run(scanLayout({ images, ocr: ocr() })), 0, 0, 'left and right halves');
});

test('one half-page image drawn twice does not add up to a page', async () => {
  const [top] = tiles(2);
  const r = await run(scanLayout({ images: [top, top], ocr: ocr() }));
  assert.ok(!r.findings.some((f) => /black bar/.test(f.title)), dump(r));
});

test('black text drawn on top of a black bar in a scan is a leak', async () => {
  const visible = (x, y, s, g = 0) => text(x, y, 10, s, `0 Tr ${g} g `);
  const r = await run(scanLayout({ images: [{ px, iw, ih, place: PAGE }], ocr: ocrLine(72, 740, 'The court finds as follows.') + visible(104, 404, 'John Smith') }));
  const leaks = leaksOf(r);
  assert.equal(leaks.length, 1, dump(r));
  assert.equal(leaks[0].recovered, 'John Smith');
  assert.match(leaks[0].title, /^Black text on a black bar in a scanned page on page 1$/);
  assert.ok(near(leaks[0].rect, BAR_B), JSON.stringify(leaks[0].rect));
  noSafe(r);
  // Black text on the paper, or white text on the bar, can be read: not a leak.
  for (const ocr of [visible(300, 200, 'John Smith'), visible(104, 404, 'John Smith', 1)]) {
    const r2 = await run(scanLayout({ images: [{ px, iw, ih, place: PAGE }], ocr }));
    assert.equal(leaksOf(r2).length, 0, dump(r2));
  }
});

test('black text on top of a grey bar can be read: not a leak', async () => {
  const grey = scanPixels({ iw, ih, bars: [BAR_B], tones: [115] });
  const r = await run(scanLayout({ images: [{ px: grey, iw, ih, place: PAGE }], ocr: text(104, 404, 10, 'John Smith', '0 Tr 0 g ') }));
  assert.equal(leaksOf(r).length, 0, dump(r));
});

test('pixels that cannot be read on one page give a warning, not a failed audit', async () => {
  // pdf.js wrapped so page 1's decoded images throw when read.
  const poison = (img) =>
    img &&
    new Proxy(img, {
      get(t, k) {
        if (k === 'data') throw new Error('pixels gone');
        return Reflect.get(t, k);
      },
    });
  const spy = {
    ...pdfjs,
    getDocument(opts) {
      const task = pdfjs.getDocument(opts);
      const promise = task.promise.then((doc) => {
        const getPage = doc.getPage.bind(doc);
        doc.getPage = async (n) => {
          const page = await getPage(n);
          if (n !== 1) return page;
          for (const objs of [page.objs, page.commonObjs]) {
            const get = objs.get.bind(objs);
            objs.get = (id, cb, ...rest) => (cb ? get(id, (v) => cb(poison(v)), ...rest) : poison(get(id)));
          }
          return page;
        };
        return doc;
      });
      return { promise, destroy: () => task.destroy() };
    },
  };
  const bytes = scannedPdf([{ bars: [BAR_A, BAR_B], under: ['', 'John Smith'] }, { bars: [BAR_A, BAR_B], under: ['', 'Jane Doe'] }]);
  const r = await audit(bytes, { pdfjs: spy });
  const leaks = leaksOf(r);
  assert.deepEqual(leaks.map((f) => [f.page, f.recovered]), [[2, 'Jane Doe']], dump(r));
  assert.ok(r.findings.some((f) => f.page === 1 && f.severity === 'warn'), dump(r));
});
