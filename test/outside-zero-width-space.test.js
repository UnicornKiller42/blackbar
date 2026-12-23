// A zero-width space (U+200B) between words. Thai, Lao, Khmer and Burmese
// are written without spaces, and a zero-width space is how a text marks
// where one word ends and the next starts; web pages and layout tools put
// one between Latin words too, as a place to break a line. Format
// characters are dropped before comparing words (see 18), and the
// zero-width space went with them, so the words on either side became one:
// a Thai name blacked out on the page and written after a zero-width space
// in a form field's tooltip passed as "No leaks found". A zero-width space
// now breaks words, and the words on either side count joined as well, so
// "Whit<ZWSP>lock" still matches "Whitlock".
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
const stream = (dict, data) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
const ZWSP = '​';
const LEAKS = [
  ['leak', 'Bookmark title repeats hidden text on page 1'],
  ['leak', 'Form field tooltip repeats hidden text on page 1'],
];
const kinds = (r) => of(r).map((x) => [x.severity, x.title]).sort();

// A Type0 font with no glyphs but a ToUnicode map, so any Unicode text can
// be put on a page: chars[i] is CID i + 1, each 1000 units wide.
function unicodeFont(pdf, chars) {
  const hex = (n) => n.toString(16).padStart(4, '0');
  const map = chars.map((c, i) => `<${hex(i + 1)}> <${hex(c.charCodeAt(0))}>`).join('\n');
  const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /U def 1 begincodespacerange <0000> <FFFF> endcodespacerange ${chars.length} beginbfchar\n${map}\nendbfchar endcmap CMapName currentdict /CMap defineresource pop end end`;
  const tu = pdf.add(stream('', cmap));
  const desc = pdf.add('<< /Type /FontDescriptor /FontName /Uni /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 >>');
  const cid = pdf.add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Uni /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${desc} 0 R /DW 1000 >>`);
  return pdf.add(`<< /Type /Font /Subtype /Type0 /BaseFont /Uni /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${tu} 0 R >>`);
}

// One page with name under a black box after label, a text field whose
// tooltip is tip, and a bookmark titled title. thai: the page is drawn in
// the Unicode font, 12 points a character.
function onePage(tip, title, { label = 'Witness: ', name = 'Dana Whitlock', thai = false } = {}) {
  const pdf = new Pdf();
  let font, content;
  if (thai) {
    const chars = [...new Set(label + name)];
    font = unicodeFont(pdf, chars);
    const draw = (y, s) => `BT /F1 12 Tf 72 ${y} Td <${[...s].map((c) => (chars.indexOf(c) + 1).toString(16).padStart(4, '0')).join('')}> Tj ET\n`;
    const x = 72 + 12 * [...label].length;
    content = draw(700, label + name) + box(x - 1, 696, 12 * [...name].length + 2, 16);
  } else {
    font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const x = 72 + textWidth(label, 12);
    content = text(72, 700, 12, `${label}${name}`) + box(x - 1, 696, textWidth(name, 12) + 2, 16) + text(72, 600, 12, 'The witness arrived at noon.');
  }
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

test('a hidden Thai name after a zero-width space outside the page is a leak', async () => {
  // Control: with a plain space the same name is a leak.
  assert.deepEqual(kinds(await run(onePage('คำให้การของ สมชาย', 'สัมภาษณ์ สมชาย', { label: 'พยาน ', name: 'สมชาย', thai: true }))), LEAKS);
  // "Witness: Somchai" with the name under a box; "statement of<ZWSP>Somchai"
  // in the tooltip and "interview<ZWSP>Somchai" in the bookmark.
  const r = await run(onePage(`คำให้การของ${ZWSP}สมชาย`, `สัมภาษณ์${ZWSP}สมชาย`, { label: 'พยาน ', name: 'สมชาย', thai: true }));
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.deepEqual(kinds(r), LEAKS);
});

test('a hidden Latin name after a zero-width space outside the page is a leak', async () => {
  const r = await run(onePage(`Statement by Dana${ZWSP}Whitlock`, `Interview with Dana${ZWSP}Whitlock`));
  assert.deepEqual(kinds(r), LEAKS);
});

test('a zero-width space inside a word still joins it', async () => {
  const r = await run(onePage(`Statement by Whit${ZWSP}lock`, `Interview with Whit${ZWSP}lock`));
  assert.deepEqual(kinds(r), LEAKS);
  // Words drawn in the open and joined by one give nothing away.
  assert.deepEqual(of(await run(onePage('Enter the date', `The${ZWSP}witness arrived`))), []);
  // Nor does a word printed in the open with one inside it: its halves
  // ("wit", "ness") are on no page, but the word they make is.
  assert.deepEqual(of(await run(onePage('Enter the date', `The wit${ZWSP}ness arrived`))), []);
});

test('a long text is cut around a hidden word with a zero-width space in it', async () => {
  const long = `${'The meeting was held at the regional office and lasted all morning. '.repeat(6)}Afterwards Whit${ZWSP}lock signed.`;
  const r = await run(onePage('Enter the date', long));
  const f = of(r).find((x) => x.title.startsWith('Bookmark title repeats'));
  assert.ok(f, 'bookmark is a leak');
  assert.match(f.recovered, /^….*Whit​lock signed\.$/u);
});

test('docs say a zero-width space breaks words and joins them too', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../how-it-works.html', import.meta.url), 'utf8').replace(/<[^>]*>/g, '');
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  const sentence = /A zero-width space, which marks where one word ends in Thai and other scripts written without spaces, is read as a break between words, and the words on either side are also read joined\./;
  assert.match(readme, sentence, 'README.md');
  assert.match(html, sentence, 'how-it-works.html');
  assert.match(changelog, /Text outside the page now drops invisible format characters \(a soft hyphen, a zero-width joiner, a word joiner, a direction mark\) before comparing words, and reads a zero-width space as a break between words with the words on either side also read joined\./);
});

test('the cache version is bumped for zero-width spaces read as word breaks', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 219, 'cache version bumped for zero-width spaces read as word breaks');
});
