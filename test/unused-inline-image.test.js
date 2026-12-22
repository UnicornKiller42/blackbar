// Page content left in the file that draws a small inline image (BI ... ID
// ... EI) before its text: the image's bytes are not strings, and the text
// after them is still read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const NAME = 'Dana Whitlock';
const BODY = text(72, 600, 12, 'The witness arrived at noon.');
const AFTER = text(72, 700, 12, 'Witness:') + box(72 + textWidth('Witness: ', 12), 696, textWidth(NAME, 12), 16) + BODY;
// A 4 x 4 grey logo whose bytes hold "(", "[", "%" and control bytes.
const LOGO = 'q 16 0 0 16 500 740 cm\nBI /W 4 /H 4 /BPC 8 /CS /G ID \x28\x01\x02\x03\x5b\x04\x05\x25\x06\x07\x08\x0b\x0e\x0f\x10\x11\nEI\nQ\n';

function build(content) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const res = `<< /Font << /F1 ${font} 0 R >> >>`;
  pdf.add(stream('', content));
  const pageN = pdf.reserve();
  const c = pdf.add(stream('', LOGO + AFTER));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources ${res} /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('text after an inline image in leftover page content is read', async () => {
  const r = await audit(build(LOGO + text(72, 700, 12, `Witness: ${NAME}`) + BODY), { pdfjs });
  const f = r.findings.filter((x) => x.title === 'Unused page content still has removed text');
  assert.deepEqual(f.map((x) => x.recovered), [NAME]);
});

test('leftover content that only repeats the page, inline image and all, raises nothing', async () => {
  const r = await audit(build(LOGO + text(72, 700, 12, 'Witness:') + BODY), { pdfjs });
  assert.equal(r.checks.find((c) => c.id === 'revisions').status, 'pass');
});
