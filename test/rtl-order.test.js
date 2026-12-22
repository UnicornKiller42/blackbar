// Right-to-left text is mostly drawn in visual order: the letter furthest
// left on the page first. pdf.js, and the copy and search of PDF readers,
// turn it back into reading order, and so do document properties, which
// hold it in reading order already. Text recovered from under a box reads
// in reading order too, and is matched with the properties that way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, box, text } from '../scripts/make-samples.mjs';

const S = (d) => `<< /Length ${d.length} >>\nstream\n${d}\nendstream`;
const hex = (n) => n.toString(16).padStart(4, '0').toUpperCase();

// Hebrew and Latin letters, digits and a space in a Type0 font (codes 1
// up, 600 units wide); visual: the line as drawn, left to right, under a
// black box; title: the document's /Title.
const LETTERS = [...'שרהכןטל 0123456789AB'];
function build(visual, title = '') {
  const pdf = new Pdf();
  const map = LETTERS.map((c, i) => `<${hex(i + 1)}> <${hex(c.charCodeAt(0))}>`).join(' ');
  const tu = pdf.add(S(`/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def 1 begincodespacerange <0000> <FFFF> endcodespacerange ${LETTERS.length} beginbfchar ${map} endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`));
  const fd = pdf.add('<< /Type /FontDescriptor /FontName /Arial /Flags 32 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>');
  const cid = pdf.add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Arial /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 600 /FontDescriptor ${fd} 0 R >>`);
  const f = pdf.add(`<< /Type /Font /Subtype /Type0 /BaseFont /Arial /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${tu} 0 R >>`);
  const helv = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const codes = [...visual].map((c) => hex(LETTERS.indexOf(c) + 1)).join('');
  const content = `BT /H1 12 Tf 300 700 Td <${codes}> Tj ET\n` + box(299, 696, 7.2 * [...visual].length + 2, 16) + text(72, 600, 12, 'The witness arrived at noon.');
  const c = pdf.add(S(content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /H1 ${f} 0 R /F1 ${helv} 0 R >> >> /Contents ${c} 0 R >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  const info = title ? ` /Info ${pdf.add(`<< /Title <FEFF${[...title].map((ch) => hex(ch.charCodeAt(0))).join('')}> >>`)} 0 R` : '';
  return pdf.bytes(`/Root ${cat} 0 R${info}`);
}

const reversed = (s) => [...s].reverse().join('');
const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id);

const NAME = 'שרה כהן';

test('a Hebrew name drawn in visual order is recovered in reading order', async () => {
  const f = of(await run(build(reversed(NAME))), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, NAME);
});

test('a document title that repeats a Hebrew name hidden under a box is a leak', async () => {
  const f = of(await run(build(reversed(NAME), `Interview ${NAME}`)), 'outside').filter((x) => x.recovered?.startsWith('Title'));
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Document property repeats hidden text');
});

test('digits and Latin letters in a Hebrew line keep their own order', async () => {
  // Reading order: the name, then AB 0541234; drawn, AB 0541234 stands
  // left of the name, still left to right.
  const f = of(await run(build(`AB 0541234 ${reversed(NAME)}`)), 'under-box');
  assert.equal(f.length, 1);
  assert.deepEqual(f[0].recovered.split(' ').sort(), ['0541234', 'AB', ...NAME.split(' ')].sort());
  assert.equal(f[0].recovered, `${NAME} AB 0541234`);
});

test('control: Latin text under a box reads as drawn', async () => {
  const f = of(await run(build('AB 0541234')), 'under-box');
  assert.equal(f[0].recovered, 'AB 0541234');
});
