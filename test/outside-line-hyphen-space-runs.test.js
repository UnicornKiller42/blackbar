// A name hyphenated across two lines under boxes, with the space after the
// hyphen or before the next line's first word drawn by a show operator of
// its own. That run of spaces broke the line in two, so the halves stayed
// two words, "whit" and "lock", and a bookmark naming "Whitlock" passed.
// Also read across pages whose runs were already slimmed, each page with
// its own number of runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, textWidth } from '../scripts/make-samples.mjs';

const utf16 = (s) => '<FEFF' + [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '>';

// One page drawing content, and a bookmark titled title.
function onePage(content, title) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesN = pdf.reserve();
  const pg = pdf.reserve();
  const root = pdf.reserve();
  const item = pdf.add(`<< /Title ${utf16(title)} /Parent ${root} 0 R /Dest [${pg} 0 R /XYZ 0 792 0] >>`);
  pdf.set(root, `<< /Type /Outlines /First ${item} 0 R /Last ${item} 0 R /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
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

test('a space drawn on its own after the hyphen', async () => {
  const content = 'BT /F1 12 Tf 72 700 Td (Witness: Dana Whit-) Tj ( ) Tj ET\n' + text(72, 686, 12, 'lock arrived.') + boxes();
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), LEAK);
});

test('a space drawn on its own before the next line starts', async () => {
  const content = text(72, 700, 12, 'Witness: Dana Whit-') + 'BT /F1 12 Tf 72 686 Td ( ) Tj (lock arrived.) Tj ET\n' + boxes(72 + W(' '));
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), LEAK);
});

test('control: a space drawn on its own after a hyphen inside a line is not joined', async () => {
  const content =
    'BT /F1 12 Tf 72 700 Td (Witness: Dana Whit-) Tj ( ) Tj (lock arrived.) Tj ET\n' +
    box(72 + W('Witness: Dana ') - 1, 696, W('Whit- lock') + 2, 16) +
    text(72, 686, 12, 'The clerk took notes.');
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), []);
});

test('the break is read on a later page, after pages with more runs', async () => {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const kids = [];
  for (const content of [
    Array.from({ length: 40 }, (_, k) => text(72, 760 - 14 * k, 12, `Line ${k} of the notes.`)).join(''),
    Array.from({ length: 7 }, (_, k) => text(72, 760 - 14 * k, 12, `Entry ${k}.`) + 'BT /F1 12 Tf 300 0 Td (   ) Tj ET\n').join(''),
    text(72, 700, 12, 'Witness: Dana Whit-') + text(72, 686, 12, 'lock arrived.') + boxes(),
  ]) {
    const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    kids.push(pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`));
  }
  pdf.set(pagesN, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  const root = pdf.reserve();
  const item = pdf.add(`<< /Title ${utf16('Interview with Whitlock')} /Parent ${root} 0 R /Dest [${kids[2]} 0 R /XYZ 0 792 0] >>`);
  pdf.set(root, `<< /Type /Outlines /First ${item} 0 R /Last ${item} 0 R /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Outlines ${root} 0 R >>`);
  assert.deepEqual(await leaks(pdf.bytes(`/Root ${cat} 0 R`)), [['Bookmark title repeats hidden text on page 3', 'Interview with Whitlock']]);
});
