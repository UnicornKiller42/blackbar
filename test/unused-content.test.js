// Page content left in the file after a tool rewrote the page without the
// redacted text: no page draws the old stream any more, but its words are
// still in the bytes (pdf-lib and other writers that keep unused objects).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { recoveredLabel } from '../src/app.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const status = (r) => r.checks.find((c) => c.id === 'revisions').status;
const unused = (r) => r.findings.filter((f) => f.title.startsWith('Unused page content'));
const bin = (u8) => String.fromCharCode(...u8);
const enc = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

const NAME = 'Dana Whitlock';
const BODY = text(72, 600, 12, 'The witness arrived at noon.');
const BEFORE = text(72, 700, 12, `Witness: ${NAME}`) + BODY;
const AFTER = text(72, 700, 12, 'Witness:') + box(72 + textWidth('Witness: ', 12), 696, textWidth(NAME, 12), 16) + BODY;

// One page drawing `now`; `extra(pdf, ctx)` adds objects before the page.
function build({ now = AFTER, extra = () => {} } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const res = `<< /Font << /F1 ${font} 0 R >> >>`;
  extra(pdf, { pagesN, res });
  const pageN = pdf.reserve();
  const c = pdf.add(stream('', now));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources ${res} /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('the old content stream left behind with the removed name is a leak', async () => {
  const r = await run(build({ extra: (pdf) => pdf.add(stream('', BEFORE)) }));
  const f = unused(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].check, 'revisions');
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Unused page content still has removed text');
  assert.equal(f[0].recovered, NAME);
  assert.equal(f[0].page, null);
  assert.equal(status(r), 'leak');
  assert.equal(recoveredLabel(f[0]), 'Text found in the unused content:');
});

test('a compressed leftover stream and an unused old page that draws it are found', async () => {
  const data = bin(deflateSync(Buffer.from(BEFORE, 'latin1')));
  const r = await run(
    build({
      extra: (pdf, { pagesN, res }) => {
        const old = pdf.add(stream('/Filter /FlateDecode', data));
        pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources ${res} /Contents ${old} 0 R >>`);
      },
    }),
  );
  assert.deepEqual(unused(r).map((f) => f.recovered), [NAME]);
});

test('a leftover form XObject with the name is a leak', async () => {
  const r = await run(build({ extra: (pdf) => pdf.add(stream('/Type /XObject /Subtype /Form /BBox [0 0 612 792]', BEFORE)) }));
  assert.deepEqual(unused(r).map((f) => f.recovered), [NAME]);
});

test('a leftover stream whose words all show on the page raises nothing', async () => {
  const r = await run(build({ extra: (pdf) => pdf.add(stream('', text(72, 700, 12, 'Witness:') + BODY)) }));
  assert.equal(unused(r).length, 0);
  assert.equal(status(r), 'pass');
});

test('unused fonts, images and streams in a two-byte encoding raise nothing', async () => {
  const r = await run(
    build({
      extra: (pdf) => {
        pdf.add(stream('/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8', '\x00'));
        pdf.add(stream('/Length1 20', 'BT (Whitlock) Tj ET ' + 'x'.repeat(8)));
        pdf.add(stream('', 'BT /F2 12 Tf 72 700 Td <0001002B00440051> Tj ET\n'));
      },
    }),
  );
  assert.equal(unused(r).length, 0);
  assert.equal(status(r), 'pass');
});

test('content an earlier version still draws is left to the earlier version check', async () => {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const res = `<< /Font << /F1 ${font} 0 R >> >>`;
  const c1 = pdf.add(stream('', BEFORE));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources ${res} /Contents ${c1} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  pdf.newRevision();
  const c2 = pdf.add(stream('', AFTER));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources ${res} /Contents ${c2} 0 R >>`);
  const r = await run(pdf.bytes(`/Root ${cat} 0 R`));
  assert.equal(unused(r).length, 0);
  const f = r.findings.filter((x) => x.check === 'revisions');
  assert.deepEqual(f.map((x) => x.title), ['Earlier version of page 1 still has removed text']);
});

// A file the way pdf-lib saves by default: objects packed into an object
// stream, a cross-reference stream and no trailer keyword.
function packed(orphan) {
  const objs = [
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'],
    [4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
  ];
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const loc = new Map();
  const put = (n, body) => {
    loc.set(n, [1, out.length, 0]);
    out += `${n} 0 obj\n${body}\nendobj\n`;
  };
  put(5, stream('', AFTER));
  put(6, stream('', orphan));
  let head = '';
  let body = '';
  objs.forEach(([n, b], i) => {
    head += `${n} ${body.length} `;
    body += b + '\n';
    loc.set(n, [2, 7, i]);
  });
  put(7, stream(`/Type /ObjStm /N ${objs.length} /First ${head.length} /Filter /FlateDecode`, bin(deflateSync(Buffer.from(head + body, 'latin1')))));
  const xrefAt = out.length;
  loc.set(8, [1, xrefAt, 0]);
  const rows = [[0, 0, 65535]];
  for (let n = 1; n <= 8; n++) rows.push(loc.get(n));
  const raw = Uint8Array.from(rows.flatMap(([t, a, b]) => [t, (a >>> 24) & 255, (a >>> 16) & 255, (a >>> 8) & 255, a & 255, (b >>> 8) & 255, b & 255]));
  const data = bin(deflateSync(raw));
  out += `8 0 obj\n${stream('/Type /XRef /Size 9 /W [1 4 2] /Root 1 0 R /Filter /FlateDecode', data)}\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`;
  return enc(out);
}

test('a leftover stream in a file with an object stream and a cross-reference stream is found', async () => {
  const leak = await run(packed(BEFORE));
  assert.deepEqual(unused(leak).map((f) => f.recovered), [NAME]);
  const clean = await run(packed(BODY));
  assert.equal(unused(clean).length, 0);
  assert.equal(status(clean), 'pass');
});
