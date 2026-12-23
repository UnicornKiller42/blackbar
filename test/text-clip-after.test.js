// Text set as a clip (7 Tr) clips everything drawn after it to its letters
// until Q, text included. A line drawn after the clip and before Q, away from
// those letters, shows nothing on the page. Before this the Hidden text check
// read only the clip's rectangles, so with the clip letters painted through
// (a logo) or set as a single space, the hidden line passed as clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, stream } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden');
const titles = (r) => r.findings.map((f) => `${f.check}: ${f.title}`).join('; ');

const NAME = 'Dana Whitlock';
const HEAD = text(72, 720, 14, 'Witness statement');
const LINE = text(72, 700, 12, `Signed by ${NAME} today.`);

function build(content) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const c = pdf.add(stream('', HEAD + content));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('a line drawn after a painted clip logo and before Q is text clipped out of view', async () => {
  const r = await run(build(`q BT /F1 24 Tf 7 Tr 300 300 Td (Logo) Tj ET 0 0 612 792 re f 0 Tr ${LINE}Q\n`));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'Text clipped out of view on page 1');
  assert.match(f[0].recovered, /Dana Whitlock/);
});

test('a line drawn after a space set as a clip is text clipped out of view', async () => {
  const r = await run(build(`q BT /F1 12 Tf 7 Tr 300 300 Td ( ) Tj ET 0 Tr ${LINE}Q\n`));
  assert.deepEqual(hidden(r).map((f) => f.title), ['Text clipped out of view on page 1'], titles(r));
  assert.match(hidden(r)[0].recovered, /Dana Whitlock/);
});

test('control: the same line after Q, or inside the clip letters, is not hidden', async () => {
  const after = await run(build(`q BT /F1 24 Tf 7 Tr 300 300 Td (Logo) Tj ET 0 0 612 792 re f Q ${LINE}`));
  assert.deepEqual(hidden(after), [], titles(after));
  const inside = await run(build(`q BT /F1 40 Tf 7 Tr 60 690 Td (MMMMMMMMMM) Tj ET 0 0 612 792 re f 0 Tr ${LINE}Q\n`));
  assert.deepEqual(hidden(inside), [], titles(inside));
});

test('the service worker cache is renewed for text after a clip', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 200, 'cache version bumped for text after a clip');
});
