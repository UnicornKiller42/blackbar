// Glyphs turned upside down hang below the baseline: a negative font size
// (-12 Tf) or a Type3 font whose /FontMatrix flips y. A box over where they
// are drawn hides them; a box over the empty space above the baseline hides
// nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box } from '../scripts/make-samples.mjs';

const stream = (data) => `<< /Length ${data.length} >>\nstream\n${data}\nendstream`;

// One page. type3: the font matrix of a Type3 F1 whose glyphs are filled
// 1000 x 1000 squares (one em) reading A to H; otherwise F1 is Helvetica.
function onePage(content, type3 = null) {
  const pdf = new Pdf();
  let font;
  if (type3) {
    const proc = pdf.add(stream('1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f'));
    const cmap = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfrange <41> <48> <0041> endbfrange endcmap CMapName currentdict /CMap defineresource pop end end';
    const uni = pdf.add(stream(cmap));
    font = pdf.add(`<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [${type3}] /CharProcs << /a ${proc} 0 R >> /Encoding << /Type /Encoding /Differences [65 /a /a /a /a /a /a /a /a] >> /FirstChar 65 /LastChar 72 /Widths [${Array(8).fill(1000).join(' ')}] /ToUnicode ${uni} 0 R >>`);
  } else {
    font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  }
  const c = pdf.add(stream(content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const underBox = async (bytes) => (await audit(bytes, { pdfjs })).findings.filter((f) => f.check === 'under-box');

const SECRET = 'Filed by Quinn Arbor today.';
// At -12 Tf the line runs leftwards from x 250 to about x 98.
const negative = `BT /F1 -12 Tf 250 300 Td ${'(' + SECRET + ')'} Tj ET\n`;
// Eight one-em glyphs at 12 pt: x 72 to 168.
const type3Line = 'BT /F1 12 Tf 72 300 Td (ABCDEFGH) Tj ET\n';
const FLIPPED = '0.001 0 0 -0.001 0 0';

test('a box over text set at a negative font size, below its baseline, is a leak', async () => {
  const found = await underBox(onePage(negative + box(96, 288, 156, 12)));
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, 'leak');
  assert.match(found[0].recovered, /Quinn Arbor/);
});

test('a box above the baseline of text set at a negative font size hides nothing', async () => {
  assert.deepEqual(await underBox(onePage(negative + box(96, 300, 156, 12))), []);
});

test('upright text: a box above the baseline is still a leak, one below it is not', async () => {
  const line = text(72, 300, 12, SECRET);
  assert.equal((await underBox(onePage(line + box(70, 300, 156, 12)))).length, 1);
  assert.deepEqual(await underBox(onePage(line + box(70, 288, 156, 12))), []);
});

test('a box over Type3 glyphs that a flipped font matrix hangs below the baseline is a leak', async () => {
  const found = await underBox(onePage(type3Line + box(70, 286, 100, 14), FLIPPED));
  assert.equal(found.length, 1);
  assert.equal(found[0].recovered, 'ABCDEFGH');
});

test('a box above the baseline of a flipped Type3 font hides nothing', async () => {
  assert.deepEqual(await underBox(onePage(type3Line + box(70, 300, 100, 14), FLIPPED)), []);
});

test('an upright Type3 font: a box over its glyphs is a leak, one below the baseline is not', async () => {
  const upright = '0.001 0 0 0.001 0 0';
  assert.equal((await underBox(onePage(type3Line + box(70, 300, 100, 14), upright))).length, 1);
  assert.deepEqual(await underBox(onePage(type3Line + box(70, 286, 100, 14), upright)), []);
});

// Vertical writing (Identity-V): an upright glyph hangs below the pen; at a
// negative size it is turned a half turn and stands above it, and the pen
// climbs the column. Codes 1 to 6 are A to F, one em tall.
function verticalPage(content) {
  const pdf = new Pdf();
  const tu = pdf.add(stream('/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfrange <0001> <0010> <0041> endbfrange endcmap CMapName currentdict /CMap defineresource pop end end'));
  const fd = pdf.add('<< /Type /FontDescriptor /FontName /MSGothic /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>');
  const cid = pdf.add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /MSGothic /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 /FontDescriptor ${fd} 0 R >>`);
  const v = pdf.add(`<< /Type /Font /Subtype /Type0 /BaseFont /MSGothic /Encoding /Identity-V /DescendantFonts [${cid} 0 R] /ToUnicode ${tu} 0 R >>`);
  const c = pdf.add(stream(content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /V1 ${v} 0 R >> >> /Contents ${c} 0 R >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// At -20 Tf the column climbs from y 700 to 820.
const negativeColumn = 'BT /V1 -20 Tf 300 700 Td <000100020003000400050006> Tj ET\n';

test('a box over a vertical column set at a negative font size, above the pen, is a leak', async () => {
  const found = await underBox(verticalPage(negativeColumn + box(285, 700, 30, 125)));
  assert.equal(found.length, 1);
  assert.equal(found[0].recovered.replace(/\s/g, ''), 'ABCDEF');
});

test('a box below the pen of a vertical column set at a negative font size hides nothing', async () => {
  assert.deepEqual(await underBox(verticalPage(negativeColumn + box(285, 670, 30, 30))), []);
});
