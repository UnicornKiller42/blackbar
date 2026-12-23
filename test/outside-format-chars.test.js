// Invisible format characters inside a word: a soft hyphen (U+00AD), a
// zero-width space or joiner, a word joiner or a direction mark.
// Text copied from a web page or a layout tool's heading can carry them,
// and no reader shows them. Before, they split the word in two when it
// was compared with hidden words, so a name blacked out on the page and
// written with one of them in a tooltip passed as "No leaks found", and a
// bookmark repeating it was only a warning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r) => r.findings.filter((f) => f.check === 'outside');
const utf16 = (s) => '<FEFF' + [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '>';

const NAME = 'Dana Whitlock';

// One page with NAME under a black box, a text field whose tooltip is
// tip, and a bookmark titled title.
function onePage(tip, title) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const x = 72 + textWidth('Witness: ', 12);
  const content = text(72, 700, 12, `Witness: ${NAME}`) + box(x - 1, 696, textWidth(NAME, 12) + 2, 16) + text(72, 600, 12, 'The witness arrived at noon.');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesN = pdf.reserve();
  const pg = pdf.reserve();
  const field = pdf.add(`<< /Type /Annot /Subtype /Widget /FT /Tx /T (field1) /TU ${utf16(tip)} /Rect [72 500 272 520] /P ${pg} 0 R /F 4 >>`);
  const root = pdf.reserve();
  const item = pdf.add(`<< /Title ${utf16(title)} /Parent ${root} 0 R /Dest [${pg} 0 R /XYZ 0 792 0] >>`);
  pdf.set(root, `<< /Type /Outlines /First ${item} 0 R /Last ${item} 0 R /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${field} 0 R] >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Outlines ${root} 0 R /AcroForm << /Fields [${field} 0 R] >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

for (const [label, ch] of [
  ['a soft hyphen', '\u00ad'],
  ['a zero-width space', '\u200b'],
  ['a zero-width joiner', '\u200d'],
  ['a word joiner', '\u2060'],
  ['a left-to-right mark', '\u200e'],
]) {
  test(`a hidden name written with ${label} inside it outside the page is a leak`, async () => {
    const word = `Whit${ch}lock`;
    const r = await run(onePage(`Statement by ${word}`, `Interview with ${word}`));
    assert.equal(statuses(r)['under-box'], 'leak');
    const f = of(r);
    assert.deepEqual(f.map((x) => [x.severity, x.title]).sort(), [
      ['leak', 'Bookmark title repeats hidden text on page 1'],
      ['leak', 'Form field tooltip repeats hidden text on page 1'],
    ]);
    assert.ok(f.every((x) => !/whitlock/i.test(x.detail)));
  });
}

test('the same name written plainly is a leak in both, as before', async () => {
  const r = await run(onePage('Statement by Whitlock', 'Interview with Whitlock'));
  assert.equal(of(r).length, 2);
  assert.ok(of(r).every((x) => x.severity === 'leak'));
});

test('a soft hyphen in a word printed in the open does not make a bookmark a warning', async () => {
  const r = await run(onePage('Enter the date', 'The wit\u00adness arrived'));
  assert.deepEqual(of(r), []);
});
