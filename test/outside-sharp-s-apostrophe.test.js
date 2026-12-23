// German sharp s and apostrophe variants in words compared with hidden
// words under Text outside the page. "Strauß" and "Strauss" (or
// "STRAUSS", the way a heading in capitals spells it) are one name, and
// so are "O'Brien" with a straight apostrophe (U+0027), a right single
// quote (U+2019), a left single quote (U+2018) or a modifier letter
// apostrophe (U+02BC). Before, they were different words, so a name
// blacked out on the page and repeated the other way in a tooltip passed
// as "No leaks found", and a bookmark repeating it was only a warning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r) => r.findings.filter((f) => f.check === 'outside');
const utf16 = (s) => '<FEFF' + [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '>';

// One page with name under a black box (written in WinAnsi, so U+2019 is
// byte 0x92), the lines in shown printed in the open, a text field whose
// tooltip is tip, and a bookmark titled title.
function onePage(name, tip, title, shown = []) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const x = 72 + textWidth('Witness: ', 12);
  const drawn = name.replace(/\u2019/g, '\x92');
  let content = text(72, 700, 12, `Witness: ${drawn}`) + box(x - 1, 696, textWidth(drawn, 12) + 2, 16) + text(72, 600, 12, 'The witness arrived at noon.');
  shown.forEach((s, i) => (content += text(72, 560 - 20 * i, 12, s.replace(/\u2019/g, '\x92'))));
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

const BOTH = [
  ['leak', 'Bookmark title repeats hidden text on page 1'],
  ['leak', 'Form field tooltip repeats hidden text on page 1'],
];

for (const [hidden, written] of [
  ['Strau\u00df', 'Strauss'],
  ['Strau\u00df', 'STRAUSS'],
  ['Strauss', 'Strau\u00df'],
  ['STRAUSS', 'Strau\u00df'],
  ['Strauss', 'STRAU\u1e9e'],
  ['O\u2019Brien', 'O\u02bcBrien'],
  ["O'Brien", 'O\u02bcBrien'],
  ['O\u2019Brien', 'O\u2018Brien'],
]) {
  test(`a hidden "${hidden}" written as "${written}" outside the page is a leak`, async () => {
    const r = await run(onePage(`Dana ${hidden}`, `Statement by ${written}`, `Interview with ${written}`));
    assert.equal(statuses(r)['under-box'], 'leak');
    const f = of(r);
    assert.deepEqual(f.map((x) => [x.severity, x.title]).sort(), BOTH);
    // What is reported is the text as the file has it.
    assert.deepEqual(f.map((x) => x.recovered).sort(), [`Statement by ${written}`, `Interview with ${written}`].sort());
  });
}

test('a hidden "Strau\u00df" printed twice in the open as "STRAUSS" gives nothing away', async () => {
  const r = await run(onePage('Dana Strau\u00df', 'Statement by Strau\u00df', 'Dana Strau\u00df', ['STRAUSS AND PARTNERS', 'Dana Strauss signed.']));
  assert.deepEqual(of(r), []);
});

test('a bookmark with "Stra\u00dfe" for a word printed as "STRASSE" is not a warning', async () => {
  const r = await run(onePage('Dana Whitlock', 'Enter the date', 'Hauptstra\u00dfe', ['HAUPTSTRASSE 4']));
  assert.deepEqual(of(r), []);
});

// A text longer than the 300 characters kept is cut to the part around
// the hidden word it repeats. The word is found in the folded text, whose
// length differs ("ß" is "ss" there, a soft hyphen is nothing), and its
// place is mapped back to the text as written.
for (const [hidden, written] of [
  ['Strauss', 'Strau\u00df'],
  ['Whitlock', 'Whit\u00adlock'],
  ['O\u2019Brien', 'O\u02bcBrien'],
]) {
  test(`a long tooltip is cut around "${written}" for a hidden "${hidden}"`, async () => {
    const filler = 'Please fill in this field with care and check every entry twice. '.repeat(8);
    const tip = `${filler}Statement by ${written} on the day.`;
    const r = await run(onePage(`Dana ${hidden}`, tip, 'Statement'));
    const f = of(r).filter((x) => x.severity === 'leak');
    assert.equal(f.length, 1);
    assert.match(f[0].recovered, /^…/);
    assert.ok(f[0].recovered.includes(`Statement by ${written} on the day.`), f[0].recovered);
  });
}

test('the cache version is bumped for the folded words', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 212, 'cache version bumped for sharp s and apostrophes');
});

test('the cache version is bumped for words hyphenated across lines', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 213, 'cache version bumped for words hyphenated across lines');
});
