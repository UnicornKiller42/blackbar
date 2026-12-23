// A name hyphenated across two lines under boxes, drawn in ways the run
// boxes alone misread: a space after the hyphen or before the next word
// (the run's box takes it in, so its end falls outside the box over the
// letters), the hyphen or each letter drawn on its own (the run that ends
// the line is "-" alone, with no letter before it), and text turned
// by a matrix or set at a negative font size (the next line is not lower
// on the page, or the line runs leftwards). Each was two words, "whit" and
// "lock", so a bookmark naming "Whitlock" passed. Words drawn one at a
// time with no space glyph between them stay apart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, textWidth } from '../scripts/make-samples.mjs';

const utf16 = (s) => '<FEFF' + [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '>';

// One page drawing content, and a bookmark titled title.
function onePage(content, title, pageExtra = '') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesN = pdf.reserve();
  const pg = pdf.reserve();
  const root = pdf.reserve();
  const item = pdf.add(`<< /Title ${utf16(title)} /Parent ${root} 0 R /Dest [${pg} 0 R /XYZ 0 792 0] >>`);
  pdf.set(root, `<< /Type /Outlines /First ${item} 0 R /Last ${item} 0 R /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] ${pageExtra} /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Outlines ${root} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const leaks = async (bytes) =>
  (await audit(bytes, { pdfjs })).findings.filter((f) => f.check === 'outside' && f.severity === 'leak').map((f) => [f.title, f.recovered]);
const LEAK = [['Bookmark title repeats hidden text on page 1', 'Interview with Whitlock']];
const W = (s) => textWidth(s, 12);
// Boxes over "Whit-" after "Witness: Dana " on the line at 700, and over
// "lock" at x on the line at 686.
const boxes = (x = 72) => box(72 + W('Witness: Dana ') - 1, 696, W('Whit-') + 2, 16) + box(x - 1, 682, W('lock') + 2, 16);
// Each character its own show operator.
const perLetter = (x, y, s) => {
  let out = '';
  for (const ch of s) {
    out += text(x, y, 12, ch);
    x += W(ch);
  }
  return out;
};

test('the same two lines drawn plainly', async () => {
  const content = text(72, 700, 12, 'Witness: Dana Whit-') + text(72, 686, 12, 'lock arrived.') + boxes();
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), LEAK);
});

test('a space after the hyphen', async () => {
  const content = text(72, 700, 12, 'Witness: Dana Whit- ') + text(72, 686, 12, 'lock arrived.') + boxes();
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), LEAK);
});

test('a space before the next line starts', async () => {
  const content = text(72, 700, 12, 'Witness: Dana Whit-') + text(72, 686, 12, ' lock arrived.') + boxes(72 + W(' '));
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), LEAK);
});

test('the hyphen drawn on its own', async () => {
  const content = 'BT /F1 12 Tf 72 700 Td (Witness: Dana Whit) Tj (-) Tj ET\n' + text(72, 686, 12, 'lock arrived.') + boxes();
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), LEAK);
});

test('each letter drawn on its own', async () => {
  const content = perLetter(72, 700, 'Witness: Dana Whit-') + perLetter(72, 686, 'lock arrived.') + boxes();
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), LEAK);
});

test('each letter drawn on its own, with the hyphen inside a line, is not joined', async () => {
  const content = perLetter(72, 700, 'Witness: Dana Whit-lock arrived.') + box(72 + W('Witness: Dana ') - 1, 696, W('Whit-lock') + 2, 16) + text(72, 686, 12, 'The clerk took notes.');
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), []);
});

test('each word drawn on its own with no space glyph between stays apart', async () => {
  const sp = W(' ');
  const content =
    text(72, 700, 12, 'Witness:') +
    text(72 + W('Witness:') + sp, 700, 12, 'Dana') +
    text(72 + W('Witness: Dana') + sp, 700, 12, 'Whit-') +
    text(72, 686, 12, 'lock') +
    text(72 + W('lock') + sp, 686, 12, 'arrived.') +
    boxes();
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), LEAK);
});

for (const [name, cm, rotate] of [
  ['a quarter', '0 1 -1 0 612 0', 270],
  ['a half', '-1 0 0 -1 612 792', 180],
]) {
  test(`a page drawn turned ${name} turn by a matrix`, async () => {
    const content = `q ${cm} cm\n${text(72, 700, 12, 'Witness: Dana Whit-')}${text(72, 686, 12, 'lock arrived.')}${boxes()}Q\n`;
    assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock', `/Rotate ${rotate}`)), LEAK);
  });
}

test('a negative font size, the lines running leftwards', async () => {
  let content = 'BT /F1 -12 Tf 400 700 Td (Witness: Dana Whit-) Tj ET\nBT /F1 -12 Tf 400 686 Td (lock arrived.) Tj ET\n';
  content += box(400 - W('Witness: Dana Whit-') - 1, 688, W('Whit-') + 2, 16) + box(400 - W('lock') - 1, 674, W('lock') + 2, 16);
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), LEAK);
});

test('the cache version is bumped for words hyphenated across lines as drawn', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 214, 'cache version bumped for words hyphenated across lines as drawn');
});
