// A glyph read as a space can still draw a letter. pdf.js marks any
// one-byte code 32 as a space, whatever glyph the font draws for it, and a
// ToUnicode map can name a space for any glyph. blackbar skipped such glyphs
// under a box, so a name drawn in them and blacked out passed with no leak,
// though it shows as soon as the box is moved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, box } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const underBox = (r) => r.findings.filter((f) => f.check === 'under-box').map((f) => [f.severity, f.recovered]);

const cmap = (pairs) => stream('', `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def 1 begincodespacerange <00> <FF> endcodespacerange ${pairs.length} beginbfchar ${pairs.map(([a, b]) => `<${a}> <${b}>`).join(' ')} endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`);

// One page: a line in plain view, then string s in font /F1 under a box.
// font(pdf) adds the font and returns its object number.
function onePage(font, s) {
  const pdf = new Pdf();
  const helv = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const f1 = font(pdf);
  const c = pdf.add(stream('', `${text(72, 740, 12, 'Statement of the witness')}BT /F1 12 Tf 72 700 Td (${s}) Tj ET\n${box(70, 696, 100, 16)}`));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F0 ${helv} 0 R /F1 ${f1} 0 R >> >> /Contents ${c} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// A Type3 font: /sq a filled square, /nil paints nothing; codes from 32.
const type3 = (names, tu = '') => (pdf) => {
  const sq = pdf.add(stream('', '700 0 0 0 600 700 d1 0 0 600 700 re f'));
  const nil = pdf.add(stream('', '700 0 0 0 0 0 d1'));
  return pdf.add(`<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /sq ${sq} 0 R /nil ${nil} 0 R >> /Encoding << /Type /Encoding /Differences [32 ${names}] >> /FirstChar 32 /LastChar 33 /Widths [700 700] ${tu && `/ToUnicode ${pdf.add(cmap(tu))} 0 R`} >>`);
};

test('Helvetica drawing a letter for code 32 under a box is text under a box', async () => {
  const font = (pdf) => pdf.add(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /Differences [32 /x] >> /ToUnicode ${pdf.add(cmap([['20', '0078']]))} 0 R >>`);
  assert.deepEqual(underBox(await run(onePage(font, '     '))), [['leak', 'xxxxx']]);
});

test('letters a ToUnicode map reads as spaces under a box are text under a box', async () => {
  const font = (pdf) => pdf.add(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode ${pdf.add(cmap([['44', '0020'], ['61', '00A0'], ['6E', '0020']]))} 0 R >>`);
  assert.deepEqual(underBox(await run(onePage(font, 'Dana'))), [['leak', 'Dana']]);
});

test('Type3 glyphs that paint and are read as spaces under a box are text under a box', async () => {
  // Code 32 with no ToUnicode map, and code 33 mapped to a space.
  const [a] = underBox(await run(onePage(type3('/sq /sq'), '    ')));
  assert.deepEqual(a, ['leak', '�'.repeat(4)]);
  const [b] = underBox(await run(onePage(type3('/sq /sq', [['21', '0020']]), '!!!!')));
  assert.deepEqual(b, ['leak', '�'.repeat(4)]);
});

test('control: spaces and Type3 glyphs that paint nothing under a box are not text', async () => {
  const helv = (pdf) => pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  assert.deepEqual(underBox(await run(onePage(helv, '        '))), []);
  assert.deepEqual(underBox(await run(onePage(type3('/nil /sq'), '    '))), []);
});

test('control: a Type3 code with no glyph procedure draws nothing, so it stays a space', async () => {
  // Code 32 is /space, which the font has no procedure for.
  const font = (pdf) => {
    const sq = pdf.add(stream('', '700 0 0 0 600 700 d1 0 0 600 700 re f'));
    return pdf.add(`<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /sq ${sq} 0 R >> /Encoding << /Type /Encoding /Differences [32 /space /sq] >> /FirstChar 32 /LastChar 33 /Widths [250 700] >>`);
  };
  assert.deepEqual(underBox(await run(onePage(font, '    '))), []);
  // Between two glyphs that paint, it still parts the words.
  const [[, s]] = underBox(await run(onePage(font, '! !')));
  assert.equal(s.replace(/\s+/g, ' '), '! !');
});
