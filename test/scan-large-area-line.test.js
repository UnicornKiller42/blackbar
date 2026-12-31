// A line of OCR text that starts on the paper and runs on into a black area
// too large for a bar, on a scan that has a bar of ordinary size as well.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text } from '../scripts/make-samples.mjs';

const AREA = [300, 10, 602, 780]; // 48% of the page
const BAR = [72, 196, 170, 212];
const ocr = (x, y, s) => text(x, y, 10, s, '3 Tr ');

async function run(content) {
  const w = 306, h = 396, px = Buffer.alloc(w * h, 232); // 2 pt a pixel
  for (const [x0, y0, x1, y1] of [AREA, BAR]) {
    for (let y = (792 - y1) / 2; y < (792 - y0) / 2; y++) for (let x = x0 / 2; x < x1 / 2; x++) px[y * w + x] = 10;
  }
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const im = pdf.add(stream(`/Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 8`, px.toString('latin1')));
  const c = pdf.add(stream('', `q 612 0 0 792 0 0 cm /Im1 Do Q\n${ocr(76, 200, 'John Smith')}${content}`));
  const pages = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${im} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  const r = await audit(pdf.bytes(`/Root ${cat} 0 R`), { pdfjs });
  return r.findings.filter((f) => f.check === 'hidden' && f.severity === 'warn').map((f) => f.recovered);
}

test('a line that only ends under the large area gets the warning', async () => {
  const line = 'The witness whose name the court will not print is Quinn Arbor';
  assert.deepEqual(await run(ocr(72, 350, line)), [line]);
  assert.deepEqual(await run([...'Quinn'].map((c, i) => ocr(320 + 12 * i, 350, c)).join('')), ['Q\nu\ni\nn\nn'], 'letters placed one by one');
});

test('a line that ends before the area, or just touches it, does not', async () => {
  assert.deepEqual(await run(ocr(72, 350, 'The witness was heard in May.')), []);
  assert.deepEqual(await run(ocr(272, 350, 'in May')), []);
});
