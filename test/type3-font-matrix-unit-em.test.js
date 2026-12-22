// A Type3 font need not draw its glyphs 1000 units to the em. Cairo and
// other tools write /FontMatrix [1 0 0 1 0 0] with glyphs about one unit
// tall, so at 12 Tf they are as large as a 0.001 font's 700-unit glyphs.
// Their height follows the glyph space they are drawn in (the font's
// FontBBox), not the font matrix alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, stream } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id);
const NAME = 'Dana Whitlock';
const LETTERS = [...new Set(NAME)];

// NAME in a Type3 font with font matrix fm, set at 12 Tf from (72, 700).
// Each letter paints a w x h block of glyph space and is w wide; with
// k = 1 (fm 1) or 1000 (fm 0.001) it is 7.2 pt wide and 8.4 pt tall.
function page(fm, k, bbox, after = '') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const w = 0.6 * k, h = 0.7 * k;
  const procs = LETTERS.map((ch) => `/g${ch.charCodeAt(0)} ${pdf.add(stream('', ch === ' ' ? `${w} 0 d0` : `${w} 0 0 0 ${w} ${h} d1 0 0 ${w} ${h} re f`))} 0 R`);
  const diffs = LETTERS.map((ch) => `${ch.charCodeAt(0)} /g${ch.charCodeAt(0)}`).join(' ');
  const widths = Array.from({ length: 256 }, () => w).join(' ');
  const t3 = pdf.add(`<< /Type /Font /Subtype /Type3 /FontBBox [${bbox}] /FontMatrix [${fm}] /CharProcs << ${procs.join(' ')} >> /Encoding << /Type /Encoding /Differences [${diffs}] >> /FirstChar 0 /LastChar 255 /Widths [${widths}] >>`);
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const content = text(72, 600, 12, 'The witness arrived at noon.') + `BT /F3 12 Tf 0 g 72 700 Td (${NAME}) Tj ET\n` + after;
  const c = pdf.add(stream('', content));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R /F3 ${t3} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const UNIT = ['1 0 0 1 0 0', 1];
const covered = async ([fm, k], bbox, after) => of(await run(page(fm, k, bbox, after)), 'under-box').map((f) => f.recovered);

test('Type3 text with a unit font matrix and one-unit glyphs is not squeezed or tiny', async () => {
  for (const bbox of ['0 -0.2 0.6 0.8', '0 0 1 1', '0 0 0 0']) {
    assert.deepEqual(of(await run(page(...UNIT, bbox)), 'hidden').map((f) => f.title), [], bbox);
  }
});

test('a black box over the upper half of one-unit Type3 glyphs is a leak, one above them hides nothing', async () => {
  for (const bbox of ['0 -0.2 0.6 0.8', '0 0 1 1', '0 0 0 0']) {
    assert.deepEqual(await covered(UNIT, bbox, box(70, 703, 98, 9)), [NAME], bbox);
    assert.deepEqual(await covered(UNIT, bbox, box(70, 740, 98, 30)), [], bbox);
  }
});

test('control: the same glyphs at a 0.001 font matrix', async () => {
  const usual = ['0.001 0 0 0.001 0 0', 1000];
  assert.deepEqual(of(await run(page(...usual, '0 0 600 700')), 'hidden'), []);
  assert.deepEqual(await covered(usual, '0 0 600 700', box(70, 703, 98, 9)), [NAME]);
});
