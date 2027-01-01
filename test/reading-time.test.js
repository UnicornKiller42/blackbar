// A small file must not hang the audit: tags, dictionaries and strings that
// are opened again and again and never closed, and long words with nothing
// to split them. The bounds are generous: each of these took from 20 seconds
// to many minutes when every opening was read to the end of the file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { verdictFor } from '../src/app.js';
import { Pdf } from '../scripts/make-samples.mjs';

const LIMIT = 20000; // ms
const SIZE = 400000;
const fill = (s) => s.repeat(Math.ceil(SIZE / s.length));

// A one-page file. extra is object 4.
function file({ content = 'BT /F1 12 Tf 72 700 Td (Plain words here) Tj ET\n', extra = 'null', page = '', cat = '', info = '' }) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pages = pdf.reserve();
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  pdf.add(extra);
  const p = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R ${page} >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${p} 0 R] /Count 1 >>`);
  const k = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R ${cat} >>`);
  const i = pdf.add(`<< /Title (Report) ${info} >>`);
  return pdf.bytes(`/Root ${k} 0 R /Info ${i} 0 R`);
}
async function quick(parts) {
  const bytes = file(parts);
  const t0 = performance.now();
  const r = await audit(bytes, { pdfjs });
  const ms = performance.now() - t0;
  assert.equal(r.pageCount, 1);
  assert.ok(ms < LIMIT, `audit took ${Math.round(ms)} ms`);
  return r;
}
const stream = (dict, data) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
const xmp = (attr) =>
  stream('/Type /Metadata /Subtype /XML', `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description ${attr}><dc:title>x</dc:title></rdf:Description></rdf:RDF></x:xmpmeta>`);
const texts = (r) => r.findings.map((f) => `${f.title}\n${f.recovered}`).join('\n');

test('tag texts that never close, in an object', () => quick({ extra: `<< /X [${fill('/E (')}] >>` }));
test('tag texts that never close, in page content', () => quick({ content: fill('/E (') }));
test('trailers with a string that never closes', () => quick({ extra: `(${fill('trailer <<(')})` }));
test('trailers that never close', () => quick({ extra: `(${fill('trailer << ')})` }));
test('resource lists that never close', () => quick({ extra: `(${fill('/XObject <<')})`, cat: '/ZZ 4 0 R' }));
test('a resource name of many digits', () => quick({ extra: `<< /A${fill('1')} 1 >>`, page: '/PZ << /XObject 4 0 R >>' }));
test('a producer that is one long word', () => quick({ info: `/Producer (${fill('a')})` }));
test('a producer of many at signs', () => quick({ info: `/Producer (${fill('a@')})` }));
test('an XMP attribute with a long name', () => quick({ extra: xmp(`${fill('b')}="1"`), cat: '/Metadata 4 0 R' }));
test('a comment with a long row of hyphens', () =>
  quick({ page: `/Annots [<< /Type /Annot /Subtype /Text /Rect [10 10 30 30] /Contents (a${fill('-')}a) >>]` }));

test('tag texts after many that never close are still read', async () => {
  const r = await audit(file({ extra: `<< /X [${'/E ('.repeat(200)}] /Y ${')'.repeat(200)} /Alt (Quillon Marsh) >>` }), { pdfjs });
  assert.match(texts(r), /Quillon Marsh/);
});

// Reading stops at a limit there, so what follows was not checked.
const isTangled = (f) => f.title === 'Parts of the file were too tangled to read in full';
for (const [name, parts] of [
  ['tag texts', { extra: `<< /X [${fill('/E (')}] /Y ${')'.repeat(SIZE / 4)} /Alt (Quillon Marsh) >>` }],
  ['resource lists', { extra: `(${fill('/XObject <<')})`, cat: '/ZZ 4 0 R' }],
  ['trailers', { extra: `(${fill('trailer << ')})` }],
]) {
  test(`${name} past the limit make the check incomplete`, async () => {
    const r = await audit(file(parts), { pdfjs });
    assert.equal(r.findings.filter(isTangled).length, 1);
    if (!r.findings.some((f) => f.severity === 'leak')) assert.match(verdictFor(r).line, /^Check incomplete/);
  });
}

test('an ordinary file, and one with a few unclosed tag texts, is read in full', async () => {
  for (const parts of [{}, { extra: `<< /X [${'/E ('.repeat(20)}] >>` }]) {
    assert.ok(!(await audit(file(parts), { pdfjs })).findings.some(isTangled));
  }
});

test('an e-mail address in the producer is found as before', async () => {
  for (const v of ['Tool for ann@example.org', 'x@y.z', '@ann@example.org', 'ann@@.org']) {
    assert.match(texts(await audit(file({ info: `/Producer (${v})` }), { pdfjs })), /Producer/, v);
  }
  for (const v of ['Tool @example.org', 'ann@ example.org', 'ann@.org', 'ann@example', 'Tool 1.2']) {
    assert.doesNotMatch(texts(await audit(file({ info: `/Producer (${v})` }), { pdfjs })), /Producer/, v);
  }
});
