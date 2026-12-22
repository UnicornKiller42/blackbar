// ASCII85 data with one character out of range (past "u", or a "z" inside
// a group). pdf.js reads such a character into its group like any other,
// so only those 4 bytes come out wrong and the rest of the stream reads,
// but the raw reader gave up on the whole stream, so leftover content
// stored that way was never read and a removed name in it passed. The page
// that draws such data is still called damaged: 4 of its bytes are wrong.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const NAME = 'Dana Whitlock';
const BODY = text(72, 600, 12, 'The witness arrived at noon.');
const PAD = `\n%${'x'.repeat(40)}\n`;
const BEFORE = text(72, 700, 12, `Witness: ${NAME}`) + BODY + PAD;
const AFTER = text(72, 700, 12, 'Witness:') + box(72 + textWidth('Witness: ', 12), 696, textWidth(NAME, 12), 16) + BODY + PAD;

function a85(s) {
  const b = Buffer.from(s, 'latin1');
  let out = '';
  for (let i = 0; i < b.length; i += 4) {
    const n = Math.min(4, b.length - i);
    let v = 0;
    for (let k = 0; k < 4; k++) v = v * 256 + (k < n ? b[i + k] : 0);
    let g = '';
    for (let k = 0; k < 5; k++, v = Math.floor(v / 85)) g = String.fromCharCode(33 + (v % 85)) + g;
    out += g.slice(0, n + 1);
  }
  return out;
}
// The content with one character of a group inside the comment at its end
// replaced by `bad`.
function broken(s, bad) {
  const at = Math.floor((s.length - 24) / 4) * 5 + 2;
  const enc = a85(s);
  return `${enc.slice(0, at)}${bad}${enc.slice(at + 1)}~>`;
}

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

for (const [name, bad] of [['a character past "u"', '{'], ['a "z" inside a group', 'z']]) {
  test(`leftover content in ASCII85 with ${name} is read`, async () => {
    const r = await run(build({ extra: (pdf) => pdf.add(stream('/Filter /ASCII85Decode', broken(BEFORE, bad))) }));
    const unused = r.findings.filter((f) => f.title.startsWith('Unused page content'));
    assert.deepEqual(unused.map((f) => [f.severity, f.recovered]), [['leak', NAME]]);
  });

  test(`a page drawn from ASCII85 with ${name} is still called damaged`, async () => {
    const r = await run(build({ content: ['/Filter /ASCII85Decode', broken(AFTER, bad)] }));
    assert.deepEqual(r.findings.filter((f) => /damaged/.test(f.title)).map((f) => f.page), [1]);
  });
}

test('a page drawn from whole ASCII85 is not called damaged', async () => {
  const r = await run(build({ content: ['/Filter /ASCII85Decode', `${a85(AFTER)}~>`] }));
  assert.ok(!r.findings.some((f) => /damaged/.test(f.title)));
});
