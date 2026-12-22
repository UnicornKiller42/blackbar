// An image drawn with fill opacity 0 (/ca 0) paints nothing, as a box drawn
// that way does: the text under it is in plain view.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth, stream } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id);

const NAME = 'Quinn Arbor';
const W = textWidth(NAME, 12);

function build(ca) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const im = pdf.add(stream('/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode', '00000000>'));
  const content = text(72, 600, 12, 'The witness arrived at noon.') + text(72, 700, 12, NAME) + `q /G0 gs ${W + 4} 0 0 15 70 696 cm /Im1 Do Q\n`;
  const c = pdf.add(stream('', content));
  const pagesN = pdf.reserve();
  const pageN = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${im} 0 R >> /ExtGState << /G0 << /ca ${ca} >> >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('text under a black image drawn at opacity 0 raises nothing', async () => {
  const r = await run(build(0));
  assert.deepEqual(of(r, 'under-box'), []);
  assert.equal(r.checks.find((c) => c.id === 'under-box').status, 'pass');
});

test('control: the same image half transparent, or opaque, is still reported', async () => {
  const half = await run(build(0.5));
  assert.deepEqual(of(half, 'under-box').map((f) => [f.severity, f.title, f.recovered]), [['warn', 'Text under an image on page 1', NAME]]);
  const full = await run(build(1));
  assert.deepEqual(of(full, 'under-box').map((f) => [f.severity, f.title, f.recovered]), [['leak', 'Text under a black box on page 1', NAME]]);
});
