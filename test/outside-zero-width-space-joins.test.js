// Review of 34, which reads a zero-width space (U+200B) as a word break and
// counts the words on either side joined as well. Three things it missed:
// - A word hyphenated across two lines (28) took everything before the
//   hyphen up to a space, so "Dana<ZWSP>Whit-" joined with "lock" gave
//   "Dana<ZWSP>Whitlock", and the page counted "dana" a second time. With
//   "Dana<ZWSP>Whit-" under a box and "lock" missed by it, "dana" was shown
//   more often than hidden, and a bookmark naming Dana was only a warning
//   (with a space instead it was a leak).
// - Only the whole run was joined, so "Dana<ZWSP>Whit<ZWSP>lock" gave
//   "danawhitlock" but not "whitlock", and passed.
// - The joined form had to be printed itself: "noon<ZWSP>witness" was a
//   warning on a page that prints "noon" and "witness" apart, though
//   "noon witness" was not. Each part was added to a copied list for every
//   joined word it is in, so a long text of words joined by zero-width
//   spaces took time growing with its square (40,000 words: seconds).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, box } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r) => r.findings.filter((f) => f.check === 'outside');
const kinds = (r) => of(r).map((x) => [x.severity, x.title]).sort();
const utf16 = (s) => '<FEFF' + [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '>';
const stream = (dict, data) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
const ZWSP = '\u200b';

// A Type0 font with no glyphs but a ToUnicode map, so a zero-width space
// can be put on a page: chars[i] is CID i + 1, each 1000 units wide.
function unicodeFont(pdf, chars) {
  const hex = (n) => n.toString(16).padStart(4, '0');
  const map = chars.map((c, i) => `<${hex(i + 1)}> <${hex(c.charCodeAt(0))}>`).join('\n');
  const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /U def 1 begincodespacerange <0000> <FFFF> endcodespacerange ${chars.length} beginbfchar\n${map}\nendbfchar endcmap CMapName currentdict /CMap defineresource pop end end`;
  const tu = pdf.add(stream('', cmap));
  const desc = pdf.add('<< /Type /FontDescriptor /FontName /Uni /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 >>');
  const cid = pdf.add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Uni /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${desc} 0 R /DW 1000 >>`);
  return pdf.add(`<< /Type /Font /Subtype /Type0 /BaseFont /Uni /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${tu} 0 R >>`);
}

// One page with the lines in lines (each [text, boxed part or null]),
// drawn at 10 points a character, a text field whose tooltip is tip, and a
// bookmark titled title. A boxed part is covered where it stands in its
// line.
function onePage(lines, tip, title) {
  const pdf = new Pdf();
  const chars = [...new Set(lines.map(([s]) => s).join(''))];
  const font = unicodeFont(pdf, chars);
  let content = '';
  lines.forEach(([s, part], i) => {
    const y = 700 - 14 * i;
    content += `BT /F1 10 Tf 72 ${y} Td <${[...s].map((c) => (chars.indexOf(c) + 1).toString(16).padStart(4, '0')).join('')}> Tj ET\n`;
    if (part != null) content += box(72 + 10 * [...s.slice(0, s.indexOf(part))].length - 1, y - 3, 10 * [...part].length + 2, 13);
  });
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesN = pdf.reserve();
  const pg = pdf.reserve();
  const field = pdf.add(`<< /Type /Annot /Subtype /Widget /FT /Tx /T (field1) /TU ${utf16(tip)} /Rect [72 400 272 420] /P ${pg} 0 R /F 4 >>`);
  const root = pdf.reserve();
  const item = pdf.add(`<< /Title ${utf16(title)} /Parent ${root} 0 R /Dest [${pg} 0 R /XYZ 0 792 0] >>`);
  pdf.set(root, `<< /Type /Outlines /First ${item} 0 R /Last ${item} 0 R /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${field} 0 R] >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Outlines ${root} 0 R /AcroForm << /Fields [${field} 0 R] >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const BOOKMARK_LEAK = [['leak', 'Bookmark title repeats hidden text on page 1']];
const NAME = [['Witness: Whitlock', 'Whitlock'], ['The witness arrived at noon.', null]];

test('a word before a zero-width space is not counted twice by a line-end hyphen join', async () => {
  // "Dana Whit-" under a box, "lock" on the next line left in the open.
  // Control: with a space the bookmark naming Dana is a leak.
  const space = await run(onePage([['Witness: Dana Whit-', 'Dana Whit-'], ['lock arrived at noon.', null]], 'Enter the date', 'Interview with Dana'));
  assert.deepEqual(kinds(space), BOOKMARK_LEAK);
  const zwsp = await run(onePage([[`Witness: Dana${ZWSP}Whit-`, `Dana${ZWSP}Whit-`], ['lock arrived at noon.', null]], 'Enter the date', 'Interview with Dana'));
  assert.deepEqual(kinds(zwsp), BOOKMARK_LEAK);
  // The hyphen join still joins the word itself.
  const joined = await run(onePage([[`Witness: Dana${ZWSP}Whit-`, `Whit-`], ['lock', 'lock'], ['arrived at noon.', null]], 'Enter the date', 'Interview with Whitlock'));
  assert.deepEqual(kinds(joined), BOOKMARK_LEAK);
});

test('two words side by side among several zero-width spaces count joined', async () => {
  assert.deepEqual(kinds(await run(onePage(NAME, 'Enter the date', `Interview Dana${ZWSP}Whit${ZWSP}lock`))), BOOKMARK_LEAK);
  assert.deepEqual(kinds(await run(onePage(NAME, 'Enter the date', `Whit${ZWSP}lock${ZWSP}interview`))), BOOKMARK_LEAK);
});

test('words joined by a zero-width space that the pages print apart give nothing away', async () => {
  assert.deepEqual(of(await run(onePage(NAME, 'Enter the date', 'noon witness'))), []);
  assert.deepEqual(of(await run(onePage(NAME, 'Enter the date', `noon${ZWSP}witness`))), []);
  assert.deepEqual(of(await run(onePage(NAME, 'Enter the date', `noon${ZWSP}witness${ZWSP}arrived`))), []);
  // A word on no page still makes it a warning.
  assert.deepEqual(kinds(await run(onePage(NAME, 'Enter the date', `noon${ZWSP}parade`))), [['warn', 'Bookmark title on page 1 with words not printed on any page']]);
});

test('a long text of words joined by zero-width spaces is read in linear time', async () => {
  const t = Date.now();
  const r = await run(onePage(NAME, 'Enter the date', `noon${ZWSP}`.repeat(60000)));
  assert.deepEqual(of(r), []);
  assert.ok(Date.now() - t < 5000, `took ${Date.now() - t} ms`);
});

test('the changelog says how several zero-width spaces and line-end hyphens are read', () => {
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.match(changelog, /With more than one zero-width space between words, each two words side by side are read joined too/);
  assert.match(changelog, /a word hyphenated across two lines starts after the last zero-width space before the hyphen/);
});

test('the cache version is bumped for zero-width space joins', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 220, 'cache version bumped for zero-width space joins');
});
