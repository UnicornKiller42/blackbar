// Box widths for a redaction bar drawn as a thick stroked line (20 w ... m
// ... l S) or as a rectangle stroked with a line wide enough to fill it,
// upright and on a page drawn sideways: the bar gets its "fits about"
// warning as a filled box does. Thin lines, underlines, table rules, frames
// with a hole, slanted and curved strokes get none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf } from '../scripts/make-samples.mjs';

function onePage(content, keys) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pg = pdf.add(`<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] ${keys} /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add('<< /Type /Catalog /Pages 4 0 R >>');
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// "The report was filed by Morgan Teller on 3 May." with the name removed:
// the gap runs from x 195.72 to 271.74, the line from y 297 to about 311.
const TEXT = 'BT /F1 12 Tf 72 300 Td (The report was filed by ) Tj ET\nBT /F1 12 Tf 270.73 300 Td ( on 3 May.) Tj ET\n';

const pages = [
  ['upright', '', ''],
  ['turned a quarter left', '0 1 -1 0 612 0 cm', '/Rotate 270'],
  ['turned a quarter right', '0 -1 1 0 0 792 cm', '/Rotate 90'],
];

async function widths(mark, cm = '', rotate = '') {
  const r = await audit(onePage(`q ${cm}\n${TEXT}${mark}Q\n`, rotate), { pdfjs });
  return { all: r.findings, f: r.findings.filter((x) => x.check === 'widths') };
}

const bars = [
  ['a thick black line', 'q 0 G 14 w 195.72 304 m 271.74 304 l S Q\n', 76],
  ['a thick line with round caps', 'q 0 G 1 J 14 w 202.72 304 m 264.74 304 l S Q\n', 76],
  ['a rectangle stroked wide enough to fill it', 'q 0 G 12 w 201.72 303 64.02 1.8 re S Q\n', 76],
  ['a thick grey-black line in DeviceRGB', 'q 0.1 0.1 0.1 RG 14 w 195.72 304 m 271.74 304 l S Q\n', 76],
];

for (const [name, cm, rotate] of pages) {
  for (const [what, mark, len] of bars) {
    test(`box widths: ${what}, text ${name}`, async () => {
      const { all, f } = await widths(mark, cm, rotate);
      assert.deepEqual(f.map((x) => x.title), ['Box on page 1 fits about 11 characters']);
      assert.match(f[0].detail, new RegExp(`^The box is ${len} pt ${cm ? 'long' : 'wide'}\\.`));
      assert.equal(all.length, 1, all.map((x) => x.title).join('; '));
    });
  }
}

// The example from the report: a 20 pt black line where a name was.
test('box widths: 20 w 100 700 m 300 700 l S over a gap in a line', async () => {
  const content =
    'BT /F1 12 Tf 30 696 Td (Name:) Tj ET\nBT /F1 12 Tf 310 696 Td (signed the lease on 3 May.) Tj ET\n0 G 20 w 100 700 m 300 700 l S\n';
  const r = await audit(onePage(content, ''), { pdfjs });
  const f = r.findings.filter((x) => x.check === 'widths');
  assert.equal(f.length, 1, r.findings.map((x) => x.title).join('; '));
  assert.match(f[0].title, /^Box on page 1 fits about \d+ characters$/);
  assert.match(f[0].detail, /^The box is 200 pt wide\./);
});

// A filled box with a thick outline in the same colour is one bar.
test('box widths: a filled box with a thick outline is one bar', async () => {
  const { f } = await widths('q 0 g 0 G 4 w 197.72 299 72.02 9.8 re B Q\n');
  assert.equal(f.length, 1, f.map((x) => x.title).join('; '));
});

const notBars = [
  ['a thin line', 'q 0 G 1 w 195.72 304 m 271.74 304 l S Q\n'],
  ['an underline', 'q 0 G 1.5 w 72 297.5 m 320 297.5 l S Q\n'],
  ['a thick underline', 'q 0 G 3 w 72 296 m 320 296 l S Q\n'],
  ['a double underline', 'q 0 G 1 w 72 297 m 320 297 l S 72 295 m 320 295 l S Q\n'],
  ['table rules', 'q 0 G 2.5 w 60 318 m 560 318 l S 60 292 m 560 292 l S 0.5 w 60 292 m 60 318 l S 560 292 m 560 318 l S Q\n'],
  ['a frame round the gap', 'q 0 G 3 w 195.72 297 76.02 13.8 re S Q\n'],
  ['a thick curved stroke', 'q 0 G 14 w 195.72 304 m 220 330 245 278 271.74 304 c S Q\n'],
  ['a thick slanted line', 'q 0 G 6 w 195.72 297 m 271.74 311 l S Q\n'],
  ['a thick dashed line', 'q 0 G [6 4] 0 d 14 w 195.72 304 m 271.74 304 l S Q\n'],
  ['a thick light grey line', 'q 0.8 G 14 w 195.72 304 m 271.74 304 l S Q\n'],
  ['a thick L', 'q 0 G 14 w 195.72 304 m 271.74 304 l 271.74 400 l S Q\n'],
];

for (const [name, cm, rotate] of pages) {
  for (const [what, mark] of notBars) {
    test(`box widths: no warning for ${what}, text ${name}`, async () => {
      const { f } = await widths(mark, cm, rotate);
      assert.deepEqual(f.map((x) => x.title), []);
    });
  }
}
