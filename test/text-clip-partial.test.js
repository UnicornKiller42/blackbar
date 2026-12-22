// Text set as a clip (7 Tr) shows only where something is painted through
// it. A fill or an image over its first word paints that word; the rest of
// the line stays invisible text, and is reported as such.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth, stream } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden');

const LINE = 'Witness Dana Whitlock';
const W1 = textWidth('Witness', 12);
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

const clipLine = text(72, 700, 12, LINE, '7 Tr ');

test('a clip line painted only over its first word leaves the rest invisible', async () => {
  for (const paint of [`0 g 70 695 ${W1 + 3} 16 re f`, `${W1 + 3} 0 0 16 70 695 cm /Im1 Do`]) {
    const r = await run(build(`q ${clipLine}${paint} Q\n`));
    assert.deepEqual(hidden(r).map((f) => [f.severity, f.title, f.recovered]), [['leak', 'Invisible text on page 1', 'Dana Whitlock']], paint);
  }
});

test('control: a clip line painted over all of it, in one paint or two, is not hidden', async () => {
  const half = textWidth('Witness Dana', 12);
  for (const paint of ['0 g 0 0 612 792 re f', `0 g 70 695 ${half + 3} 16 re f 0 g ${70 + half} 695 200 16 re f`]) {
    const r = await run(build(`q ${clipLine}${paint} Q\n`));
    assert.deepEqual(hidden(r), [], paint);
  }
});

test('control: a clip line nothing paints through is still invisible as a whole', async () => {
  const r = await run(build(`q ${clipLine}Q\n`));
  assert.deepEqual(hidden(r).map((f) => [f.title, f.recovered]), [['Invisible text on page 1', LINE]]);
});
