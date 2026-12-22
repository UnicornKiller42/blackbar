// Text set as a fill and a clip (4 Tr) shows in its own colour, and what is
// painted through the clip afterwards lands on its letters too. White
// letters with a black fill painted over all of them show black, so they are
// no white text; white letters nothing paints over, or that a white fill
// paints over, stay white text, and black letters a white fill paints over
// become white text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth, stream } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden');

const LINE = 'Witness Dana Whitlock';
const BODY = text(72, 600, 12, 'The witness arrived at noon.');

function build(content) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const im = pdf.add(stream('/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode', '00>'));
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const c = pdf.add(stream('', BODY + content));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${im} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const whiteClip = text(72, 700, 12, LINE, '1 g 4 Tr ');

test('white fill-and-clip text with a black fill or image painted through all of it is not white text', async () => {
  for (const paint of ['0 g 0 0 612 792 re f', `0 g 70 695 ${textWidth(LINE, 12) + 4} 16 re f`, '612 0 0 792 0 0 cm /Im1 Do']) {
    const r = await run(build(`q ${whiteClip}${paint} Q\n`));
    assert.deepEqual(hidden(r), [], paint);
  }
});

test('control: white fill-and-clip text nothing paints through, or painted white, is still white text', async () => {
  for (const content of [`q ${whiteClip}Q\n`, `q ${whiteClip}1 g 0 0 612 792 re f Q\n`]) {
    const r = await run(build(content));
    assert.deepEqual(hidden(r).map((f) => [f.severity, f.title]), [['leak', 'White text on page 1']], content);
  }
});

test('black fill-and-clip text with a white fill painted through all of it is white text', async () => {
  const r = await run(build(`q ${text(72, 700, 12, LINE, '0 g 4 Tr ')}1 g 0 0 612 792 re f Q\n`));
  assert.deepEqual(hidden(r).map((f) => [f.severity, f.title, f.recovered]), [['leak', 'White text on page 1', LINE]]);
});
