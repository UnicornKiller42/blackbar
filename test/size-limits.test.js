// Files built to exhaust the tab: Flate data that unpacks to hundreds of MB
// (a deflate bomb), more pages than are checked, and a page showing more
// characters than are checked. Each is turned away quickly with one plain
// sentence instead of freezing or crashing the tab.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, constants } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { plainError } from '../src/app.js';
import { Pdf, text, box } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const bin = (u8) => Buffer.from(u8).toString('latin1');
const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';

// zlib data for `mb` MB of spaces, built from one compressed MB repeated,
// so the fixture is a few hundred kB and quick to make.
function spacesBomb(mb) {
  const chunk = deflateRawSync(Buffer.alloc(1 << 20, 0x20), { level: 9, finishFlush: constants.Z_SYNC_FLUSH });
  const n = BigInt(mb) << 20n;
  const a = (1n + 32n * n) % 65521n;
  const b = (n + (32n * n * (n + 1n)) / 2n) % 65521n;
  const adler = Buffer.alloc(4);
  adler.writeUInt32BE(Number((b << 16n) | a));
  return Buffer.concat([Buffer.from([0x78, 0xda]), ...Array(mb).fill(chunk), Buffer.from([0x03, 0x00]), adler]);
}

function onePage(contents, extra = '') {
  const pdf = new Pdf();
  const font = pdf.add(FONT);
  const pagesN = pdf.reserve();
  const c = pdf.add(contents);
  const page = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R ${extra} >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const CONTENT = text(72, 700, 12, 'Account holder Quinn Arbor') + box(160, 695, 90, 18);
const plainStream = `<< /Length ${CONTENT.length} >>\nstream\n${CONTENT}\nendstream`;

async function refused(bytes, pattern, ms = 10000) {
  const t = performance.now();
  await assert.rejects(run(bytes), (err) => {
    assert.match(err.message, pattern);
    assert.equal(plainError(err), err.message, 'shown as is in the app');
    return true;
  });
  assert.ok(performance.now() - t < ms, `took ${Math.round(performance.now() - t)} ms`);
}

test('page content that unpacks to over 256 MB is turned away before pdf.js unpacks it', async () => {
  const data = bin(spacesBomb(300));
  const bytes = onePage(`<< /Filter /FlateDecode /Length ${data.length} >>\nstream\n${data}\nendstream`);
  await refused(bytes, /compressed data that unpacks to more than 256 MB \(object 3\)/);
});

test('an XMP metadata stream that unpacks to over 256 MB is turned away', async () => {
  const data = bin(spacesBomb(300));
  // A plain page, with the bomb as the document's XMP metadata.
  const meta = `<< /Type /Metadata /Subtype /XML /Filter /FlateDecode /Length ${data.length} >>\nstream\n${data}\nendstream`;
  const p2 = new Pdf();
  const font = p2.add(FONT);
  const pagesN = p2.reserve();
  const c = p2.add(plainStream);
  const page = p2.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  p2.set(pagesN, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const m = p2.add(meta);
  const cat = p2.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Metadata ${m} 0 R >>`);
  await refused(p2.bytes(`/Root ${cat} 0 R`), /unpacks to more than 256 MB \(object 5\)/);
});

test('an attached file that unpacks to over 256 MB is not opened, so the file is still checked', async () => {
  const data = bin(spacesBomb(300));
  const p = new Pdf();
  const font = p.add(FONT);
  const pagesN = p.reserve();
  const c = p.add(plainStream);
  const page = p.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  p.set(pagesN, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const ef = p.add(`<< /Type /EmbeddedFile /Filter /FlateDecode /Length ${data.length} >>\nstream\n${data}\nendstream`);
  const fs = p.add(`<< /Type /Filespec /F (big.txt) /UF (big.txt) /EF << /F ${ef} 0 R >> >>`);
  const cat = p.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Names << /EmbeddedFiles << /Names [(big.txt) ${fs} 0 R] >> >> >>`);
  const r = await run(p.bytes(`/Root ${cat} 0 R`));
  assert.ok(r.findings.some((f) => f.severity === 'leak' && f.page === 1));
  assert.ok(r.findings.some((f) => /Attached file: big\.txt/.test(f.title)));
});

test('a Flate stream under 256 MB unpacked is read as before', async () => {
  const data = bin(spacesBomb(2));
  const pdf = onePage(`<< /Filter /FlateDecode /Length ${data.length} >>\nstream\n${data}\nendstream`);
  const r = await run(pdf);
  assert.equal(r.pageCount, 1);
});

test('more than 10,000 pages are turned away at once', async () => {
  const pdf = new Pdf();
  const font = pdf.add(FONT);
  const pagesN = pdf.reserve();
  const c = pdf.add(plainStream);
  const kids = [];
  for (let i = 0; i < 10001; i++) kids.push(pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`));
  pdf.set(pagesN, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  await refused(pdf.bytes(`/Root ${cat} 0 R`), /has 10,001 pages, more than the 10,000 blackbar checks in one file/);
});

test('a page showing more than 300,000 characters is turned away', async () => {
  const s = `BT /F1 1 Tf 10 10 Td (${'a'.repeat(300001)}) Tj ET`;
  await refused(onePage(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`), /Page 1 of this PDF shows more than 300,000 characters/);
});
