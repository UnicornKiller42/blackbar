// PDFs shaped the way real tools write them: boxes in form XObjects, nested
// transforms, rotated and cropped pages, path-built and translucent boxes,
// flattened redactions, annotation-only incremental saves, broken earlier
// revisions and long files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import * as S from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);
const leaks = (r) => r.findings.filter((f) => f.severity === 'leak');
const near = (a, b, tol = 1) => a.every((v, i) => Math.abs(v - b[i]) <= tol);

// ---- 1. form XObjects, nested transforms, rotation, odd boxes

test('box drawn inside a form XObject covers text in the page and in another XObject', async () => {
  const r = await run(S.xobjectBox());
  const f = of(r, 'under-box');
  assert.deepEqual(f.map((x) => x.recovered), ['Morgan Teller', '4417 2209 1183']);
  // Positions come out in page space after the q/cm/Q nesting and /Matrix.
  assert.ok(near(f[0].rect, [112.57, 677, 182.42, 691]), JSON.stringify(f[0].rect));
  assert.ok(near(f[1].rect, [71, 659, 152.72, 673]), JSON.stringify(f[1].rect));
  assert.equal(leaks(r).length, 2);
});

test('a page with /Rotate 90 and a MediaBox that does not start at 0 0', async () => {
  const r = await run(S.rotatedOffset());
  assert.deepEqual(r.pages, [{ n: 1, width: 612, height: 792 }]);
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, 'Morgan Teller');
  // The rect stays in PDF user space (the viewer applies rotation and origin).
  assert.ok(f[0].rect[0] > 200 && f[0].rect[1] > 870, JSON.stringify(f[0].rect));
  assert.equal(statuses(r).hidden, 'pass', 'text inside an offset MediaBox is not "outside the page"');
});

test('a CropBox smaller than the MediaBox', async () => {
  const r = await run(S.cropped());
  assert.deepEqual(r.pages, [{ n: 1, width: 512, height: 300 }]);
  assert.deepEqual(of(r, 'under-box').map((x) => x.recovered), ['Morgan Teller']);
  assert.equal(statuses(r).hidden, 'pass');
  const w = of(r, 'widths');
  assert.equal(w.length, 1);
  assert.equal(w[0].chars, 13);
});

// ---- 2. how the box is drawn

test('a box built as a path (m l l l h f) counts like re', async () => {
  const r = await run(S.boxStyle('path'));
  assert.deepEqual(of(r, 'under-box').map((x) => x.recovered), ['Morgan Teller']);
});

test('a stroked outline is not a filled box', async () => {
  const r = await run(S.boxStyle('stroke'));
  assert.equal(statuses(r)['under-box'], 'pass');
  assert.equal(leaks(r).length, 0);
});

test('near-black CMYK (0 0 0 1 k) and DeviceGray 0.1 boxes are black boxes', async () => {
  for (const kind of ['cmyk', 'gray']) {
    const r = await run(S.boxStyle(kind));
    const f = of(r, 'under-box');
    assert.equal(f.length, 1, kind);
    assert.match(f[0].title, /^Text under a black box on page 1$/, kind);
  }
});

test('a semi-transparent black box (/ca 0.5) is a see-through leak', async () => {
  const r = await run(S.boxStyle('alpha'));
  assert.equal(statuses(r)['under-box'], 'leak');
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.match(f[0].title, /see-through box/);
  assert.match(f[0].detail, /the box is see-through/i);
  assert.match(f[0].detail, /50% opaque/);
  assert.equal(f[0].recovered, 'Morgan Teller');
  assert.equal(statuses(r).widths, 'na', 'a see-through box is not a redaction box');
});

// ---- 3. highlight-style redactions

test('text in the same colour as a dark coloured box is a leak', async () => {
  const r = await run(S.sameColour('0.1 0.1 0.35'));
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.match(f[0].title, /^Text in the same colour as its box on page 1$/);
  assert.equal(f[0].recovered, 'Morgan Teller');
  assert.equal(statuses(r).hidden, 'pass', 'not counted twice');
});

test('black text on a black box keeps its own title', async () => {
  const r = await run(S.sameColour('0 0 0'));
  assert.match(of(r, 'under-box')[0].title, /^Black text on a black box/);
});

test('light text on a dark coloured box is fine', async () => {
  const bytes = S.sameColour('0.1 0.1 0.35');
  // Same file with the text colour switched to white.
  const s = String.fromCharCode(...bytes).replace(/q 0\.1 0\.1 0\.35 rg BT/, 'q 1 1 1 rg BT');
  assert.notEqual(s, String.fromCharCode(...bytes));
  const r = await run(Uint8Array.from(s, (c) => c.charCodeAt(0)));
  assert.equal(statuses(r)['under-box'], 'pass');
  assert.equal(statuses(r).hidden, 'pass');
});

// ---- 4. flattened redaction

test('a flattened redaction (text gone, TJ gap kept) is not a leak; widths still warns', async () => {
  const r = await run(S.flattened());
  assert.equal(leaks(r).length, 0);
  assert.deepEqual(r.checks.filter((c) => c.status === 'leak'), []);
  const w = of(r, 'widths');
  assert.equal(w.length, 1);
  // Same estimate as the same name box in good.pdf (median glyph width).
  const good = of(await run(S.good()), 'widths')[0];
  assert.equal(w[0].chars, good.chars);
});

// ---- 5. incremental saves

test('an incremental save that only adds an annotation passes', async () => {
  const r = await run(S.annotationOnlyUpdate());
  assert.equal(statuses(r).revisions, 'pass');
  assert.equal(r.stats.revisions, 2);
  assert.equal(leaks(r).length, 0);
});

test('an update that adds an annotation and swaps the content stream is still read', async () => {
  // Revision 2 writes a new content object without the secret and points
  // the page at it, alongside a new annotation.
  const { Pdf, stream, text } = S;
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c1 = pdf.add(stream('', text(72, 700, 12, 'Filed by Quinn Arbor today.')));
  const pagesN = pdf.reserve();
  const pageN = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c1} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  pdf.newRevision();
  const c2 = pdf.add(stream('', text(72, 700, 12, 'Filed by today.')));
  const note = pdf.add('<< /Type /Annot /Subtype /Text /Rect [500 700 520 720] /Contents (ok) >>');
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c2} 0 R /Annots [${note} 0 R] >>`);
  const r = await run(pdf.bytes(`/Root ${cat} 0 R`));
  assert.deepEqual(of(r, 'revisions').map((x) => x.recovered), ['Quinn Arbor']);
});

test('an earlier revision whose xref table is garbage is rebuilt and still checked', async () => {
  const r = await run(S.brokenEarlierXref('xref'));
  assert.deepEqual(of(r, 'revisions').map((x) => x.recovered), ['Morgan Teller 4417 2209 1183']);
});

test('an earlier revision that is a truncated prefix is skipped quietly', async () => {
  const r = await run(S.brokenEarlierXref('prefix'));
  assert.equal(statuses(r).revisions, 'pass');
  assert.equal(r.stats.revisions, 1);
});

test('old-revision.pdf still reports the removed text', async () => {
  const r = await run(S.oldRevision());
  assert.deepEqual(of(r, 'revisions').map((x) => x.recovered), ['Morgan Teller 4417 2209 1183']);
});

// ---- 6. performance

test('a 200-page file is checked in under 4 s', async () => {
  await run(S.good()); // warm up pdf.js
  const bytes = S.longReport(200);
  const r = await run(bytes);
  assert.equal(r.pageCount, 200);
  assert.equal(of(r, 'widths').length, 400);
  assert.ok(r.stats.ms < 4000, `took ${r.stats.ms} ms`);
});

test('a 200-page file with an annotation-only incremental save is checked in under 4 s', async () => {
  await run(S.good());
  const r = await run(S.longReportUpdated(200));
  assert.equal(r.pageCount, 200);
  assert.equal(r.stats.revisions, 2);
  assert.equal(statuses(r).revisions, 'pass');
  assert.ok(r.stats.ms < 4000, `took ${r.stats.ms} ms`);
});
