// Text set as a clip (7 Tr) shows only where something is painted through
// it. A stroke paints only along its path, so a rectangle stroked round the
// page (re S) paints no letter away from its outline, and the line stays
// invisible text.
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
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const c = pdf.add(stream('', BODY + content));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const clipLine = text(72, 700, 12, LINE, '7 Tr ');

test('a clip line with only a page-sized rectangle stroked through it is invisible text', async () => {
  for (const paint of ['0 G 2 w 0 0 612 792 re S', '0 G 2 w 10 10 592 772 re s']) {
    const r = await run(build(`q ${clipLine}${paint} Q\n`));
    assert.deepEqual(hidden(r).map((f) => [f.severity, f.title, f.recovered]), [['leak', 'Invisible text on page 1', LINE]], paint);
  }
});

test('a clip line a stroked outline runs through shows only the letters on the outline', async () => {
  // A rectangle whose left edge runs down through the middle of the "W".
  const x = 72 + textWidth('W', 12) / 2;
  const r = await run(build(`q ${clipLine}0 G 2 w ${x} 600 300 200 re S Q\n`));
  assert.deepEqual(hidden(r).map((f) => [f.title, f.recovered]), [['Invisible text on page 1', 'itness Dana Whitlock']]);
});

test('control: a clip line under a thick stroke along it is not hidden', async () => {
  const w = textWidth(LINE, 12);
  const r = await run(build(`q ${clipLine}0 G 20 w 70 704 m ${74 + w} 704 l S Q\n`));
  assert.deepEqual(hidden(r), []);
});
