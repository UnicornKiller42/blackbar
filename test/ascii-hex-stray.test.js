// ASCIIHex data with bytes that are not hex digits in it: NUL padding or a
// stray letter between the pairs. pdf.js skips them and draws the page
// whole, but the raw reader gave up on the stream, so the page was called
// damaged and leftover content behind the filter was never read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const NAME = 'Dana Whitlock';
const BODY = text(72, 600, 12, 'The witness arrived at noon.');
const BEFORE = text(72, 700, 12, `Witness: ${NAME}`) + BODY;
const AFTER = text(72, 700, 12, 'Witness:') + box(72 + textWidth('Witness: ', 12), 696, textWidth(NAME, 12), 16) + BODY;
const hex = (s, junk) => Buffer.from(s, 'latin1').toString('hex').replace(/(.{40})/g, `$1${junk}`) + '>';

function build({ content = ['', AFTER], extra = () => {} } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  extra(pdf);
  const pageN = pdf.reserve();
  const c = pdf.add(stream(...content));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

for (const [name, junk] of [['NUL bytes', '\x00'], ['a stray letter', 'x']]) {
  test(`a page in ASCIIHex with ${name} between the pairs is not called damaged`, async () => {
    const titles = async (junk) => (await run(build({ content: ['/Filter /ASCIIHexDecode', hex(AFTER, junk)] }))).findings.map((f) => f.title);
    const got = await titles(junk);
    assert.ok(!got.some((t) => /damaged/.test(t)), got.join('; '));
    assert.deepEqual(got, await titles('\n'));
  });

  test(`leftover content in ASCIIHex with ${name} between the pairs is read`, async () => {
    const r = await run(build({ extra: (pdf) => pdf.add(stream('/Filter /ASCIIHexDecode', hex(BEFORE, junk))) }));
    const unused = r.findings.filter((f) => f.title.startsWith('Unused page content'));
    assert.deepEqual(unused.map((f) => [f.severity, f.recovered]), [['leak', NAME]]);
  });
}
