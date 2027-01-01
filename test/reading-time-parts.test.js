// More small files that must not hang the audit: lists that open and never
// close, thousands of copies, streams and resource lists, and long words in
// comments, links, page text and private app data. The bound is generous:
// each took from 10 seconds to many minutes when every part was searched to
// the end of the file, or every word compared with the whole text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box } from '../scripts/make-samples.mjs';

const LIMIT = 20000; // ms
const fill = (s, size) => s.repeat(Math.ceil(size / s.length));
const LONG = 400000;
const BIG = 2400000;
const stream = (dict, data) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
const PLAIN = text(72, 700, 12, 'Plain words here');

// A one-page file. extra is object 4. resave: a second save of the page.
function file({ content = PLAIN, contents = '/Contents 3 0 R', extra = 'null', page = '', box: mediaBox = '/MediaBox [0 0 612 792]', pagesDict = '', cat = '', resave = null }) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pages = pdf.reserve();
  pdf.add(content.startsWith('<<') ? content : stream('', content));
  pdf.add(extra);
  const dict = `<< /Type /Page /Parent ${pages} 0 R ${mediaBox} /Resources << /Font << /F1 ${font} 0 R >> >> ${contents} ${page}`;
  const p = pdf.add(`${dict} >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${p} 0 R] /Count 1 ${pagesDict} >>`);
  const k = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R ${cat} >>`);
  if (resave) {
    pdf.newRevision();
    pdf.set(p, `${dict} /Annots [] >>`);
    pdf.add(resave);
  }
  return pdf.bytes(`/Root ${k} 0 R`);
}
async function quick(parts) {
  const bytes = parts instanceof Uint8Array ? parts : file(parts);
  const t0 = performance.now();
  const r = await audit(bytes, { pdfjs });
  const ms = performance.now() - t0;
  assert.equal(r.pageCount, 1);
  assert.ok(ms < LIMIT, `audit took ${Math.round(ms)} ms`);
  return r;
}
const texts = (r) => r.findings.map((f) => `${f.title}\n${f.recovered}`).join('\n');
const note = (s) => ({ page: `/Annots [<< /Type /Annot /Subtype /Text /Rect [10 10 30 30] /Contents (${s}) >>]` });
// `size` characters of eight-letter words, no two alike.
const words = (size, join, turn = 0) =>
  Array.from({ length: size / 9 }, (_, i) => {
    let s = '';
    for (let k = 0; k < 4; k++, i >>= 6) s += 'bcdfghklmnprstvz'[i & 15] + 'aeio'[(i >> 4) & 3];
    return s.slice(turn) + s.slice(0, turn);
  }).join(join);

test('filter lists that never close', () => quick({ content: stream(`/X (${fill('/Filter [', BIG)})`, PLAIN) }));
test('content lists that never close', () => quick({ contents: '', page: `/X (${fill('/Contents [', BIG)})` }));
test('page boxes that never close', () =>
  quick({ content: text(560, 700, 12, 'Plain words here'), box: '', pagesDict: `/Media#42ox [0 0 612 792] /X (${fill('/MediaBox [', BIG)})` }));
test('tag children that never close', () =>
  quick({ content: `/P << /MCID 0 >> BDC ${text(72, 700, 12, 'secret words')}${box(60, 690, 200, 30)}EMC\n`, extra: `<< /Type /StructElem /S /P /Alt (Hi there) /Pg 5 0 R /X (${fill('/K [', BIG)}) >`, cat: '/StructTreeRoot 4 0 R' }));
test('many small resource lists', () => quick({ extra: `<< /Q [${fill('<</XObject <</A 9 0 R>>>>', BIG)}] >>`, cat: '/ZZ 4 0 R' }));
test('many copies of one object', () => quick({ extra: `(${fill('99 0 obj 1 endobj ', BIG)})` }));
test('many images whose data never ends', () => {
  const a = file({ resave: 'null' });
  return quick(new Uint8Array(Buffer.concat([a, Buffer.from(fill('90 0 obj<</Subtype/Image>>stream\n ', BIG))])));
});
test('inline images with no end in private app data', () =>
  quick({ extra: stream('/Subtype /Form', `BT ET Tj ${fill('BI  ID ', LONG)}`), page: '/PieceInfo << /Ai << /Private 4 0 R >> >>' }));
test('a long string in private app data', () => quick({ page: `/PieceInfo << /Ai << /Private (${fill('a', LONG)}\\001) >> >>` }));
test('a long row of digits in a file saved twice', () => quick({ extra: `(${fill('1', LONG)})`, resave: 'null' }));
test('a link address with a long row of slashes', () => {
  const at = `http://x${fill('/', LONG)}a`;
  return quick({ page: `/Annots [<< /Type /Annot /Subtype /Link /Rect [10 10 300 30] /Contents (${at}b) /A << /S /URI /URI (${at}) >> >>]` });
});
test('a comment of many words joined by zero-width spaces', () => quick(note(`\xef\xbb\xbf${words(LONG, '\xe2\x80\x8b')}`)));
test('a long comment over a page of other words', () =>
  quick({ content: Array.from({ length: 8 }, (_, i) => text(72, 700 - i, 0.01, words(36000, ' '))).join(''), ...note(words(BIG, ' ', 4)) }));
test('a very long word drawn above another line', () => quick({ content: text(72, 700, 1, fill('a', 250000)) + text(72, 698, 1, 'b') }));
test('a long word with a gap after every letter pair', () => quick({ content: `BT /F1 0.01 Tf 72 700 Td [${fill('(ab) -300 ', 1000000)}] TJ ET\n` }));

// Objects 90 and up after the end of a one-page file.
const withTail = (tail) => new Uint8Array(Buffer.concat([file({}), Buffer.from(tail, 'latin1')]));
const many = (n, fn) => Array.from({ length: n }, (_, i) => fn(90 + i)).join('');
// "x^" starts Flate data that reads as no more than a few bytes.
const packed = (dict) => stream(`${dict} /Filter /FlateDecode`, `x^${fill('z', 300000)}`);
test('many copies of the list of an attached file', () => quick(withTail(`80 0 obj\n${packed('')}\nendobj\n${fill('90 0 obj<</F 80 0 R>>endobj\n', BIG)}`)));
test('many pages that share one long content list, next to an image', () =>
  quick(withTail(`80 0 obj\n${packed('/Subtype /Image')}\nendobj\n81 0 obj [${fill('3 0 R ', 600000)}] endobj\n${many(40000, (n) => `${n} 0 obj<</Contents 81 0 R>>endobj\n`)}`)));
test('streams with a wrong length that all run to one far end', async () => {
  for (const [name, n, end] of [['RunLengthDecode', 1000, 4.3 * 1024 * 1024], ['FlateDecode', 40000, 10]]) {
    const run = many(n, (k) => `${k} 0 obj<</Length 1/Filter/${name}>>stream\nx^\0endobj\n`);
    const t0 = performance.now();
    await assert.rejects(audit(withTail(`${run}${'\0'.repeat(end)}endstream endobj\n`), { pdfjs }), /holds many streams that run on into each other/);
    const ms = performance.now() - t0;
    assert.ok(ms < LIMIT, `audit took ${Math.round(ms)} ms`);
  }
  // Wrong lengths alone, as a transfer that changed line ends leaves them.
  await quick(withTail(many(2000, (k) => `${k} 0 obj<</Length 1/Filter/FlateDecode>>stream\nx^${'z'.repeat(600)}\nendstream endobj\n`)));
});

test('what those long parts hold is still read', async () => {
  const bar = text(72, 700, 12, 'Account holder Quillon') + box(150, 695, 60, 18);
  assert.match(texts(await quick({ content: bar, ...note(`${words(LONG, ' ')} Quillon`) })), /Comment repeats hidden text/);
  assert.match(texts(await quick({ page: `/X (${'/Contents ['.repeat(50)}) /PieceInfo << /Ai << /Private (Quillon Marsh) >> >>` })), /Quillon Marsh/);
  const piece = stream('/Subtype /Form', `BI /W 1 ID ${'\x01\x02'.repeat(300)} EI BI  ID \x01 EI BT (Quillon Marsh) Tj ET`);
  assert.match(texts(await quick({ extra: piece, page: '/PieceInfo << /Ai << /Private 4 0 R >> >>' })), /Quillon Marsh/);
});
