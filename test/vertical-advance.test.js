// Vertical writing: the pen moves down the column by the glyph's vertical
// advance (its /W2 entry, else /DW2, one em by default), not by its width
// across. Half-width digits and Latin letters in a Japanese column are 500
// wide but still take a whole em each, and character spacing (Tc) shortens
// each step down the column, as in pdf.js and Acrobat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, box } from '../scripts/make-samples.mjs';

const stream = (data) => `<< /Length ${data.length} >>\nstream\n${data}\nendstream`;

// A Type0 font with Identity-V encoding; codes 1 to 8 read A to H. widths:
// extra entries for the CIDFont (/W, /W2).
function verticalPage(content, widths = '') {
  const pdf = new Pdf();
  const tu = pdf.add(stream('/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfrange <0001> <0010> <0041> endbfrange endcmap CMapName currentdict /CMap defineresource pop end end'));
  const fd = pdf.add('<< /Type /FontDescriptor /FontName /MSGothic /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>');
  const cid = pdf.add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /MSGothic /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 ${widths} /FontDescriptor ${fd} 0 R >>`);
  const v = pdf.add(`<< /Type /Font /Subtype /Type0 /BaseFont /MSGothic /Encoding /Identity-V /DescendantFonts [${cid} 0 R] /ToUnicode ${tu} 0 R >>`);
  const c = pdf.add(stream(content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /V1 ${v} 0 R >> >> /Contents ${c} 0 R >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const underBox = async (bytes) => (await audit(bytes, { pdfjs })).findings.filter((f) => f.check === 'under-box');
const recovered = (found) => found.map((f) => f.recovered.replace(/\s/g, '')).join('|');

const HALF = '/W [1 [500 500 500 500 500 500 500 500]]';
// At 20 Tf from y 700 each glyph takes 20 pt: E to H run from y 620 to 540.
const column = (tc = 0) => `BT /V1 20 Tf ${tc} Tc 300 700 Td <00010002000300040005000600070008> Tj ET\n`;

test('half-width glyphs in a vertical column still step down a whole em', async () => {
  assert.equal(recovered(await underBox(verticalPage(column() + box(285, 540, 30, 80), HALF))), 'EFGH');
});

test('a /W2 vertical advance sets the step down the column', async () => {
  // 500 units (10 pt) down per glyph, each glyph 20 pt tall: E to H hang
  // from pens at y 660 to 630, so run from 660 down to 610.
  const w2 = '/W2 [1 [-500 500 880 -500 500 880 -500 500 880 -500 500 880 -500 500 880 -500 500 880 -500 500 880 -500 500 880]]';
  assert.equal(recovered(await underBox(verticalPage(column() + box(285, 610, 30, 50), w2))), 'EFGH');
});

test('character spacing shortens each step down a vertical column', async () => {
  // 5 Tc: 15 pt a glyph, so E to H from y 640 to 580.
  assert.equal(recovered(await underBox(verticalPage(column(5) + box(285, 575, 30, 65)))), 'EFGH');
});

test('control: full-width glyphs in a vertical column step down one em', async () => {
  assert.equal(recovered(await underBox(verticalPage(column() + box(285, 540, 30, 80)))), 'EFGH');
});
