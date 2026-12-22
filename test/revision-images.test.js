// Earlier versions: a scan with no text layer, redacted by painting black
// bars into its image and saved incrementally, keeps the unredacted image in
// the earlier version. Files are built here with the image replaced in an
// incremental update.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream } from '../scripts/make-samples.mjs';
import { jpegGrey } from '../scripts/scan-fixtures.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const status = (r) => r.checks.find((c) => c.id === 'revisions').status;
const imageFindings = (r) => r.findings.filter((f) => f.check === 'revisions' && /image|Changed images/.test(f.title));
const bin = (u8) => Buffer.from(u8).toString('latin1');

const W = 612, H = 792;
const PT = 2; // page points per image pixel
const IW = W / PT, IH = H / PT;
const BAR = [72, 596, 250, 614]; // page box of the bar over the second line

// A grey scan of a typed page: paper, letter blobs on three lines, and
// what `bar` says over the second line's middle: 'none', 'black'.
function scanPixels({ bar = 'none', seed = 0 } = {}) {
  const px = new Uint8Array(IW * IH).fill(230);
  const paint = ([x0, y0, x1, y1], fn) => {
    for (let y = Math.round((H - y1) / PT); y < Math.round((H - y0) / PT); y++) {
      for (let x = Math.round(x0 / PT); x < Math.round(x1 / PT); x++) px[y * IW + x] = fn(x, y);
    }
  };
  for (const y of [640, 600, 560]) {
    for (let x = 72; x < 520; x += 9) paint([x, y, x + 6, y + 10], (i, j) => ((i + j + seed) % 3 ? 60 : 200));
  }
  if (bar === 'black') paint(BAR, () => 8);
  return px;
}

// An image stream for pixels px: raw, Flate or JPEG.
function imageObj(px, format = 'raw', w = IW, h = IH) {
  const dict = `/Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 8`;
  if (format === 'raw') return stream(dict, bin(px));
  if (format === 'flate') return stream(`${dict} /Filter /FlateDecode`, bin(deflateSync(px)));
  if (format === 'jpeg') return stream(`${dict} /Filter /DCTDecode`, bin(jpegGrey(px, w, h)));
  throw new Error(format);
}

// pages: [{ before, after, newObject }]: each page draws one page-sized
// image. `before` is written in the first version; `after`, when given,
// replaces it in an incremental update, under the same object number or
// (newObject) as a new object the page is rewritten to point to. `text`
// adds a line of text to the update's content, so something changes.
function build(pages, { touchText = false } = {}) {
  const pdf = new Pdf();
  const pagesNum = pdf.reserve();
  const catalog = pdf.reserve();
  const made = pages.map((pg) => {
    const img = pdf.add(pg.before);
    const content = `q ${W} 0 0 ${H} 0 0 cm /Im1 Do Q\n`;
    const c = pdf.add(stream('', content));
    const dict = (im) => `<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im1 ${im} 0 R >> >> /Contents ${c} 0 R >>`;
    const num = pdf.add(dict(img));
    return { ...pg, img, c, num, dict };
  });
  pdf.set(pagesNum, `<< /Type /Pages /Kids [${made.map((m) => `${m.num} 0 R`).join(' ')}] /Count ${made.length} >>`);
  pdf.set(catalog, `<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  pdf.newRevision();
  for (const m of made) {
    if (!m.after) continue;
    if (m.newObject) {
      const img = pdf.add(m.after);
      pdf.set(m.num, m.dict(img));
    } else pdf.set(m.img, m.after);
  }
  if (touchText) pdf.set(made[0].c, stream('', `q ${W} 0 0 ${H} 0 0 cm /Im1 Do Q\n0 g 10 10 4 4 re f\n`));
  return pdf.bytes(`/Root ${catalog} 0 R`);
}

const marked = imageObj(scanPixels());
const barred = imageObj(scanPixels({ bar: 'black' }));

test('an image with marks replaced by one with a black bar is a leak', async () => {
  const r = await run(build([{ before: marked, after: barred }]));
  assert.equal(status(r), 'leak');
  const f = imageFindings(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].page, 1);
  assert.equal(f[0].title, 'Earlier version of page 1 has the image before the black bars');
  assert.equal(f[0].rects.length, 1);
  f[0].rect.forEach((v, k) => assert.ok(Math.abs(v - BAR[k]) <= 4, `rect ${f[0].rect} vs ${BAR}`));
  assert.doesNotMatch(`${f[0].title} ${f[0].detail}`, /\bsafe\b/i);
  assert.equal(r.stats.revisionImages, 1);
});

test('the same leak is found when the new image is a new object and the page is rewritten', async () => {
  const r = await run(build([{ before: marked, after: imageObj(scanPixels({ bar: 'black' }), 'flate'), newObject: true }]));
  const f = imageFindings(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
});

test('an image recompressed but showing the same is not reported', async () => {
  // Raw to Flate (the same pixels), and raw to JPEG (nearly the same), with
  // the bar already in the earlier version.
  for (const format of ['flate', 'jpeg']) {
    const r = await run(build([{ before: barred, after: imageObj(scanPixels({ bar: 'black' }), format) }]));
    assert.equal(imageFindings(r).length, 0, format);
    assert.equal(status(r), 'pass', format);
    assert.equal(r.stats.revisionImages, 1, format);
  }
});

test('an image replaced by an unrelated one without bars is not reported', async () => {
  const other = new Uint8Array(IW * IH).map((_, k) => 120 + ((k * 7) % 100));
  const r = await run(build([{ before: marked, after: imageObj(other) }]));
  assert.equal(imageFindings(r).length, 0);
  assert.equal(status(r), 'pass');
});

test('an image rewritten with identical bytes is skipped without decoding', async () => {
  const r = await run(build([{ before: barred, after: barred }], { touchText: true }));
  assert.equal(r.stats.revisions, 2);
  assert.equal(r.stats.revisionImages, 0);
  assert.equal(imageFindings(r).length, 0);
  // An update that leaves the image alone costs nothing either.
  const r2 = await run(build([{ before: marked }], { touchText: true }));
  assert.equal(r2.stats.revisionImages, 0);
});

test('an earlier image that cannot be decoded is a warning when the page has bars', async () => {
  const broken = stream(`/Type /XObject /Subtype /Image /Width ${IW} /Height ${IH} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode`, 'not a jpeg at all');
  const r = await run(build([{ before: broken, after: barred }]));
  const f = imageFindings(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.equal(f[0].title, 'Earlier version of page 1 has an image blackbar could not compare');
  // Without bars on the current page it raises nothing.
  const r2 = await run(build([{ before: broken, after: marked }]));
  assert.equal(imageFindings(r2).length, 0);
});

test('past the cap the rest are one warning', async () => {
  const pages = Array.from({ length: 42 }, () => ({ before: marked, after: barred }));
  const r = await run(build(pages));
  const f = imageFindings(r);
  assert.equal(f.filter((x) => x.severity === 'leak').length, 40);
  const cap = f.filter((x) => x.severity === 'warn');
  assert.equal(cap.length, 1);
  assert.equal(cap[0].title, 'Some changed images on 2 pages not compared with earlier versions');
  assert.equal(r.stats.revisionImages, 40);
});

// One page with n small images, all rewritten in an incremental update;
// with bars painted in when `bars` is true.
function manyImages(n, bars) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesN = pdf.reserve();
  const pg = pdf.reserve();
  const side = 16;
  const pix = (bar) => {
    let s = '';
    for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) s += String.fromCharCode(bar && y >= 6 && y < 10 && x >= 2 && x < 14 ? 0 : (x + y) % 3 ? 240 : 60);
    return s;
  };
  const dict = `/Type /XObject /Subtype /Image /Width ${side} /Height ${side} /ColorSpace /DeviceGray /BitsPerComponent 8`;
  const ims = Array.from({ length: n }, () => pdf.add(stream(dict, pix(false))));
  let c = 'BT /F1 10 Tf 72 760 Td (Gallery page) Tj ET\n';
  ims.forEach((_, k) => (c += `q 50 0 0 50 ${20 + (k % 10) * 58} ${40 + Math.floor(k / 10) * 110} cm /I${k} Do Q\n`));
  const cN = pdf.add(stream('', c));
  pdf.set(pg, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << ${ims.map((x, k) => `/I${k} ${x} 0 R`).join(' ')} >> >> /Contents ${cN} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  pdf.newRevision();
  ims.forEach((x, k) => pdf.set(x, stream(dict, pix(bars || k === 0))));
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('the cap holds inside one page with many changed images', async () => {
  const r = await run(manyImages(60, true));
  assert.equal(r.stats.revisionImages, 40);
  const cap = imageFindings(r).filter((x) => x.title.startsWith('Some changed images'));
  assert.equal(cap.length, 1);
});

test('an earlier image is not decoded when the current one has no bars', async () => {
  // Only the first image gets a bar; the others change without one.
  const r = await run(manyImages(60, false));
  assert.equal(r.stats.revisionImages, 1);
  assert.equal(imageFindings(r).filter((x) => x.title.startsWith('Some changed images')).length, 0);
});

// Scans as pages, then one incremental save that sets the page order to
// `order` (indexes into the first pages, or 'cover' for a new text page)
// and replaces the images in `after` (page index -> image stream).
function reordered(befores, order, after) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesN = pdf.reserve();
  const imgs = befores.map((b) => pdf.add(b));
  const c = pdf.add(stream('', `q ${W} 0 0 ${H} 0 0 cm /Im1 Do Q\n`));
  const pages = imgs.map((im) => pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im1 ${im} 0 R >> >> /Contents ${c} 0 R >>`));
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pages.map((p) => `${p} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  pdf.newRevision();
  const cover = () => pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${pdf.add(stream('', 'BT /F1 12 Tf 72 700 Td (Cover sheet) Tj ET\n'))} 0 R >>`);
  const kids = order.map((i) => (i === 'cover' ? cover() : pages[i]));
  for (const [i, im] of Object.entries(after)) pdf.set(imgs[i], im);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${kids.map((p) => `${p} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('a cover inserted in the save that barred a scan: the leak is still found, on the page it moved to', async () => {
  const r = await run(reordered([marked], ['cover', 0], { 0: barred }));
  const f = imageFindings(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].page, 2);
  assert.equal(f[0].title, 'Earlier version of page 2 has the image before the black bars');
});

test('two scans swapped: each is compared with its own earlier image, not the one that had its number', async () => {
  // Page 1 keeps its marks; page 2 already had the bar and is only
  // recompressed. Neither earlier image shows anything a bar now covers.
  const r = await run(reordered([marked, barred], [1, 0], { 1: imageObj(scanPixels({ bar: 'black' }), 'flate') }));
  assert.equal(imageFindings(r).length, 0);
  assert.equal(status(r), 'pass');
});
