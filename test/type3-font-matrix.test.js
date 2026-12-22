// A Type3 font's /FontMatrix maps its glyph space onto text space, and it
// need not be the usual 0.001 scale: a font drawn in small units writes
// [0.012 0 0 0.012 0 0] and is set at 1 Tf, and its glyphs are as large as
// those of a 0.001 font at 12 Tf. Their height, width and position on the
// page all follow the font matrix, also when it scales x and y apart or
// turns the glyphs over.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, stream } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id);
const NAME = 'Dana Whitlock';
const LETTERS = [...new Set(NAME)];

// One page: a line in Helvetica and NAME in a Type3 font F3 with font
// matrix fm, set at size tf from (x, y). Every letter paints a 600 x 700
// block of glyph space and is 600 wide; the space paints nothing. With
// 0.001 at 12 Tf (or 0.012 at 1 Tf) a letter is 7.2 pt wide and 8.4 pt
// tall, and NAME runs 93.6 pt.
function page(fm, tf, { x = 72, y = 700, after = '' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const procs = LETTERS.map((ch) => `/g${ch.charCodeAt(0)} ${pdf.add(stream('', ch === ' ' ? '600 0 d0' : '600 0 0 0 600 700 d1 0 0 600 700 re f'))} 0 R`);
  const diffs = LETTERS.map((ch) => `${ch.charCodeAt(0)} /g${ch.charCodeAt(0)}`).join(' ');
  const widths = Array.from({ length: 256 }, () => 600).join(' ');
  const t3 = pdf.add(`<< /Type /Font /Subtype /Type3 /FontBBox [0 0 600 700] /FontMatrix [${fm}] /CharProcs << ${procs.join(' ')} >> /Encoding << /Type /Encoding /Differences [${diffs}] >> /FirstChar 0 /LastChar 255 /Widths [${widths}] >>`);
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const content = text(72, 600, 12, 'The witness arrived at noon.') + `BT /F3 ${tf} Tf 0 g ${x} ${y} Td (${NAME}) Tj ET\n` + after;
  const c = pdf.add(stream('', content));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R /F3 ${t3} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const covered = async (fm, tf, opts) => of(await run(page(fm, tf, opts)), 'under-box').map((f) => f.recovered);

test('Type3 text at 1 Tf with a 0.012 font matrix is not too small to read', async () => {
  for (const fm of ['0.012 0 0 0.012 0 0', '0.012 0 0 0.024 0 0', '0.012 0 0 -0.012 0 0']) {
    assert.deepEqual(of(await run(page(fm, 1)), 'hidden').map((f) => f.title), [], fm);
  }
});

test('control: Type3 text at 1 Tf with a 0.001 font matrix is too small to read', async () => {
  assert.deepEqual(of(await run(page('0.001 0 0 0.001 0 0', 1)), 'hidden').map((f) => f.title), ['Text too small to read on page 1']);
});

test('a black box over the upper half of Type3 glyphs scaled by their font matrix is a leak', async () => {
  // Ink from y 700 to 708.4; the box covers 703 to 712.
  assert.deepEqual(await covered('0.012 0 0 0.012 0 0', 1, { after: box(70, 703, 98, 9) }), [NAME]);
  // Twice as tall: ink to 716.8; the box covers 702 to 718.
  assert.deepEqual(await covered('0.012 0 0 0.024 0 0', 1, { after: box(70, 702, 98, 16) }), [NAME]);
  // The same box over glyphs of the usual height would hide nothing.
  assert.deepEqual(await covered('0.012 0 0 0.012 0 0', 1, { after: box(70, 712, 98, 16) }), []);
});

test('a black box under the baseline of a Type3 font matrix that turns its glyphs over is a leak, one above hides nothing', async () => {
  // d < 0: ink hangs from y 700 down to 691.6.
  assert.deepEqual(await covered('0.012 0 0 -0.012 0 0', 1, { after: box(70, 690, 98, 8) }), [NAME]);
  assert.deepEqual(await covered('0.012 0 0 -0.012 0 0', 1, { after: box(70, 702, 98, 9) }), []);
});

test('a black box left of the start of a Type3 font matrix that mirrors x is a leak', async () => {
  // a < 0: the letters run leftwards from x 300 to 206.4.
  assert.deepEqual(await covered('-0.012 0 0 0.012 0 0', 1, { x: 300, after: box(204, 703, 98, 9) }), [NAME]);
  assert.deepEqual(await covered('-0.012 0 0 0.012 0 0', 1, { x: 300, after: box(302, 703, 98, 9) }), []);
});

test('a black box above Type3 glyphs scaled by their font matrix hides nothing', async () => {
  assert.deepEqual(await covered('0.012 0 0 0.012 0 0', 1, { after: box(70, 712, 98, 9) }), []);
});

test('Type3 text whose font matrix lifts it onto the page is not outside it', async () => {
  // Baseline 3 pt under the page, ink up to 5.4 pt above its edge.
  assert.deepEqual(of(await run(page('0.012 0 0 0.012 0 0', 1, { y: -3 })), 'hidden').map((f) => f.title), []);
});

test('control: Type3 text with a 0.001 font matrix at 12 Tf', async () => {
  const fm = '0.001 0 0 0.001 0 0';
  assert.deepEqual(of(await run(page(fm, 12)), 'hidden'), []);
  assert.deepEqual(await covered(fm, 12, { after: box(70, 703, 98, 9) }), [NAME]);
  assert.deepEqual(await covered(fm, 12, { after: box(70, 712, 98, 9) }), []);
  assert.deepEqual(of(await run(page(fm, 12, { y: -3 })), 'hidden').map((f) => f.title), []);
});
