// A few kB of compressed data must not fill memory, whatever filter packed it
// and wherever it lies: the limit once read only Flate page content whose
// /Length was right. The files here unpack to about 80 MB, which took the
// check most of a GB, and larger ones would take all there is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box } from '../scripts/make-samples.mjs';

const MB = 1 << 20;
const bin = (u8) => Buffer.from(u8).toString('latin1');
const spaces = (n) => bin(deflateSync(Buffer.alloc(n, 0x20), { level: 9 }));
const stream = (dict, data, length = data.length) => `<< ${dict} /Length ${length} >>\nstream\n${data}\nendstream`;
const PLAIN = stream('', text(72, 700, 12, 'Account holder Quinn Arbor') + box(160, 695, 90, 18));

// `later` holds objects of a second save, as [number, text].
function file(contents = PLAIN, extra = [], later = []) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pages = pdf.reserve();
  const c = pdf.add(contents);
  for (const e of extra) pdf.add(e);
  const page = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  if (later.length) pdf.newRevision();
  for (const [num, body] of later) pdf.set(num, body);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// LZW data of `codes` codes for one repeated byte: each code stands for one
// byte more than the one before, up to 3,839 bytes a code.
function lzw(codes, byte = 0x20) {
  const out = [];
  let acc = 0, bits = 0, width = 9, next = 258;
  const put = (code) => {
    acc = (acc << width) | code;
    bits += width;
    while (bits >= 8) {
      out.push((acc >> (bits - 8)) & 255);
      bits -= 8;
      acc &= (1 << bits) - 1;
    }
  };
  put(256);
  put(byte);
  for (let i = 0; i < codes; i++) {
    put(Math.min(next, 4095));
    if (next < 4096) next++;
    if (next + 1 >= 1 << width && width < 12) width++;
  }
  put(257);
  if (bits) out.push((acc << (8 - bits)) & 255);
  return bin(Uint8Array.from(out));
}

const refused = (bytes, pattern = /unpacks to more than 100 times the size of the file/) => assert.rejects(audit(bytes, { pdfjs }), pattern);
const runs = (n) => bin(deflateSync(Buffer.alloc(n, Buffer.from([129, 0x20])), { level: 9 }));

test('page content packed with LZW', () => refused(file(stream('/Filter /LZWDecode', lzw(24000)))));
test('page content packed with RunLength inside Flate', () => refused(file(stream('/Filter [/FlateDecode /RunLengthDecode]', runs(1.3 * MB)))));
test('page content whose /Length is wrong', () => refused(file(stream('/Filter /FlateDecode', spaces(80 * MB), 9))));
test('page content that says it is an image', () => refused(file(stream('/Subtype /Image /Filter /FlateDecode', spaces(80 * MB)))));
test('an object stream', () => refused(file(PLAIN, [stream('/Type /ObjStm /N 0 /First 0 /Filter /FlateDecode', spaces(80 * MB))])));
test('streams that are each under the limit', () => refused(file(PLAIN, Array(13).fill(stream('/Filter /FlateDecode', spaces(20 * MB))))));
test('a cross-reference stream', () => refused(file(PLAIN, [stream('/Type /XRef /Size 0 /W [1 4 2] /Filter /FlateDecode', bin(deflateSync(Buffer.alloc(9 * MB))))])));
test('one stream over 256 MB is named', () => refused(file(stream('/Filter [/FlateDecode /RunLengthDecode]', runs(5 * MB))), /unpacks to more than 256 MB \(object 3\)/));

const leaks = async (bytes) => (await audit(bytes, { pdfjs })).findings.filter((f) => f.severity === 'leak').map((f) => f.recovered);
test('an image or attached file that unpacks far is still left alone', async () => {
  const data = spaces(80 * MB);
  for (const dict of ['/Type /XObject /Subtype /Image /Width 9000 /Height 9000', '/Type /EmbeddedFile']) {
    assert.deepEqual(await leaks(file(PLAIN, [stream(`${dict} /Filter /FlateDecode`, data)])), ['Quinn Arbor']);
  }
});
test('an attached file without a /Type is left alone when a filespec names it', async () => {
  const data = stream('/Filter /FlateDecode', spaces(80 * MB));
  const named = (num) => `<< /Type /Filespec /F (big.txt) /EF << /F ${num} 0 R >> >>`;
  // Objects 1 to 3 are the font, the page tree and the page content.
  assert.deepEqual(await leaks(file(PLAIN, [data, named(4)])), ['Quinn Arbor']);
  await refused(file(PLAIN, [data]));
  // Named so, but read by pdf.js all the same.
  await refused(file(stream('/Filter /FlateDecode', spaces(80 * MB)), [named(3)]));
  await refused(file(PLAIN, [stream('/Type /ObjStm /N 0 /First 0 /Filter /FlateDecode', spaces(80 * MB)), named(4)]));
});
// pdf.js unpacks these whole, whatever a filespec or the stream itself says.
const FAR = spaces(65 * MB);
test('a stream that a font or another part of the file uses is no attached file', async () => {
  const ef = '<< /Type /Filespec /F (big.txt) /EF << /F 4 0 R >> >>';
  const used = [
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 4 0 R >>',
    '<< /Type /FontDescriptor /FontName /Abc /FontFile2 4 0 R >>',
    '<< /Type /Font /Subtype /Type3 /CharProcs << /F 4 0 R >> >>',
    '<< /Font << /EF << /Type /Font /Subtype /Type1 /ToUnicode 4 0 R >> >> >>',
    '<< /ToUnicode 4 % a comment\n0 R >>',
  ];
  for (const type of ['', '/Type /EmbeddedFile ']) {
    const data = stream(`${type}/Filter /FlateDecode`, FAR);
    for (const u of used) await refused(file(PLAIN, [data, ef, u]));
    // An /EF dict of its own that is a list of glyphs as well.
    await refused(file(PLAIN, [data, '<< /Type /Filespec /F (big.txt) /EF 6 0 R >>', '<< /F 4 0 R >>', '<< /Type /Font /Subtype /Type3 /CharProcs 6 0 R >>']));
    // pdf.js reads an object stream or an index without asking for its /Type.
    for (const keys of ['/N 0 /First 0', '/W [1 4 2] /Size 0', '/N 0 /F#69rst 0']) await refused(file(PLAIN, [stream(`${type}${keys} /Filter /FlateDecode`, FAR), ef]));
    // Whatever else uses it may lie in such an object stream.
    await refused(file(PLAIN, [data, ef, stream('/N 0 /First 0', '')]));
  }
  // Or in one that can't be read, as in an encrypted file.
  const locked = stream('/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', 'not deflate data');
  await refused(file(PLAIN, [stream('/Filter /FlateDecode', FAR), ef, locked]));
  assert.deepEqual(await leaks(file(PLAIN, [stream('/Type /EmbeddedFile /Filter /FlateDecode', FAR), ef, locked])), ['Quinn Arbor']);
});
test('an attached file is left alone however its filespec names it', async () => {
  for (const type of ['', '/Type /EmbeddedFile ']) {
    const data = stream(`${type}/Filter /FlateDecode`, FAR);
    for (const specs of [
      ['<< /Type /Filespec /F (big.txt) /UF (big.txt) /EF << /F 4 0 R /UF 4 0 R >> >>'],
      ['<< /Type /Filespec /F (big.txt) /EF<</F 4 0 R/UF 4 0 R>>>>', '<< /Type /Filespec /F (copy.txt) /EF << /F 4 0 R >> >>'],
      ['<< /Type /Filespec /F (big.txt) /EF 6 0 R >>', '<< /F 4 0 R /UF 4 0 R >>'],
    ]) assert.deepEqual(await leaks(file(PLAIN, [data, ...specs])), ['Quinn Arbor']);
  }
});
test('an attached file without a /Type is not read as page content', async () => {
  const lost = stream('', text(72, 700, 12, 'Invoice for Robin Vale'));
  assert.deepEqual(await leaks(file(PLAIN, [lost])), ['Quinn Arbor', 'Invoice for Robin Vale']);
  assert.deepEqual(await leaks(file(PLAIN, [lost, '<< /Type /Filespec /F (a.txt) /EF << /F 4 0 R >> >>'])), ['Quinn Arbor']);
});
// Marked as an image, object 4 is unpacked whole all the same.
const IMAGE = '/Type /XObject /Subtype /Image /Width 9000 /Height 9000';
const objStm = (dict, body) => stream(`${dict} /N 1 /First 4`, `5 0 ${body}`);
test('a stream marked as an image that a font or script uses', async () => {
  const data = stream(`${IMAGE} /Filter /FlateDecode`, FAR);
  const font = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 4 0 R >>';
  for (const uses of [
    [font],
    ['<< /Type /Font /Subtype /Type0 /To#55nicode 4 % a (comment\n0 R >>'],
    ['<< /Type /Font /Subtype /Type0 /Encoding 4 0 R >>'],
    ['<< /Type /Font /Subtype /CIDFontType2 /CIDToGIDMap 4 0 R >>'],
    ['<< /Type /FontDescriptor /FontName /Abc /FontFile2 4 0 R >>'],
    ['<< /Font << /F9 << /Type /Font /Subtype /Type3 /CharProcs << /A 4 0 R >> >> >> >>'],
    ['<< /Type /Font /Subtype /Type3 /CharProcs 6 0 R >>', '<< /A 4 0 R >>'],
    ['<< /S /JavaScript /JS 4 0 R >>'],
    [objStm('/Type /ObjStm', font)],
    [objStm('', font)], // pdf.js does not ask for the /Type
  ]) await refused(file(PLAIN, [data, ...uses]));
});
test('a stream marked as an image whose own keys say otherwise', async () => {
  for (const keys of ['/N 0 /First 0', '/N 0 /F#69rst 0', '/W [1 4 2] /Size 0', '/PatternType 1', '/FunctionType 4']) {
    await refused(file(PLAIN, [stream(`${IMAGE} ${keys} /Filter /FlateDecode`, FAR)]));
  }
});
test('an image is left alone wherever a picture may be used', async () => {
  const data = stream(`${IMAGE} /Filter /FlateDecode`, FAR);
  const glyph = stream('', '9 0 0 0 9 9 d1 /I Do');
  for (const uses of [
    ['<< /XObject << /I 4 0 R /J 4 0 R >> >>', '<< /XObject << /I 4 0 R >> /Font << /F 1 0 R >> >>'],
    [stream('/Type /XObject /Subtype /Image /Width 9 /Height 9 /SMask 4 0 R /Mask 4 0 R', 'x')],
    ['<< /Thumb 4 0 R >>'],
    [stream('/Type /Pattern /PatternType 1 /Resources << /XObject << /I 4 0 R >> >>', '/I Do')],
    ['<< /Type /Font /Subtype /Type3 /CharProcs << /A 6 0 R >> /Resources << /XObject << /I 4 0 R >> >> >>', glyph],
    ['<< /Type /Font /Subtype /Type3 /CharProcs 7 0 R /Resources << /XObject << /I 4 0 R >> >> >>', glyph, '<< /A 6 0 R >>'],
    ['<< /Type /Font /ToUnicode 4 1 R >>'], // an earlier object of that number
    [stream('/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', 'not deflate data')], // as in an encrypted file
  ]) assert.deepEqual(await leaks(file(PLAIN, [data, ...uses])), ['Quinn Arbor']);
  // A spot colour with its function in the image's own dict.
  const spot = '/ColorSpace [/Separation /Gold /DeviceCMYK << /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [0 0 1 0] /N 1 >>]';
  assert.deepEqual(await leaks(file(PLAIN, [stream(`${IMAGE} ${spot} /Filter /FlateDecode`, FAR)])), ['Quinn Arbor']);
  // Sizes under the short names of inline images.
  assert.deepEqual(await leaks(file(PLAIN, [stream('/Subtype /Image /W 9000 /H 9000 /Filter /FlateDecode', FAR)])), ['Quinn Arbor']);
});
test('an image whose number an earlier save used for a character map is left alone', async () => {
  const image = stream(`${IMAGE} /Filter /FlateDecode`, FAR);
  const plain = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  const font = plain.replace('>>', '/ToUnicode 4 0 R >>');
  assert.deepEqual(await leaks(file(PLAIN, [stream('', ''), font], [[4, image], [5, plain]])), ['Quinn Arbor']);
  // With one copy of the image, the earlier font can only have meant it.
  await refused(file(PLAIN, [image, font], [[5, plain]]));
});
test('padding under the limit is read', async () => {
  const padded = Buffer.concat([Buffer.alloc(4 * MB, 0x20), Buffer.from(text(72, 700, 12, 'Account holder Quinn Arbor') + box(160, 695, 90, 18))]);
  assert.deepEqual(await leaks(file(stream('/Filter /FlateDecode', bin(deflateSync(padded))))), ['Quinn Arbor']);
});
// Nearly blank pages stored in the page content, or a character map for each
// of many hundred fonts: each is read on its own and fills no memory.
test('many streams that grow far, but none very large, are read', async () => {
  assert.deepEqual(await leaks(file(PLAIN, Array(80).fill(stream('/Filter /FlateDecode', spaces(MB))))), ['Quinn Arbor']);
});
// The index of a file with a million objects packs 250 times or more.
test('data that grows far next to the rest of a larger file is read', async () => {
  const rest = stream('/Type /EmbeddedFile', 'x'.repeat(MB));
  const index = stream('/Type /XRef /Size 0 /W [1 4 2] /Filter /FlateDecode', bin(deflateSync(Buffer.alloc(9 * MB))));
  const objects = stream('/Type /ObjStm /N 0 /First 0 /Filter /FlateDecode', spaces(65 * MB));
  assert.deepEqual(await leaks(file(PLAIN, [rest, index, objects])), ['Quinn Arbor']);
});
