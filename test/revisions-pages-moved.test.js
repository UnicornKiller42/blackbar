// Earlier versions where a later save inserted, deleted or moved pages: each
// earlier page is compared with the page it became, not the page that now
// has its number.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, stream } from '../scripts/make-samples.mjs';

const LINES = ['Alpha minutes of the board meeting', 'Bravo budget table for spring', 'Charlie closing remarks and thanks'];

// Three pages, then one incremental save that sets the page order to
// `order` (indexes into the first pages, or 'cover' for a new page) and
// optionally rewrites one first page's content.
function build(order, rewrite = null) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const page = (c) => pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  const contents = LINES.map((s) => pdf.add(stream('', text(72, 700, 12, s))));
  const pages = contents.map(page);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pages.map((p) => `${p} 0 R`).join(' ')}] /Count 3 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  pdf.newRevision();
  const kids = order.map((i) => (i === 'cover' ? page(pdf.add(stream('', text(72, 700, 12, 'Cover sheet exhibit')))) : pages[i]));
  if (rewrite) pdf.set(contents[rewrite.page], stream('', text(72, 700, 12, rewrite.text) + box(...rewrite.box)));
  pdf.set(pagesN, `<< /Type /Pages /Kids [${kids.map((p) => `${p} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const revisions = async (bytes) => (await audit(bytes, { pdfjs })).findings.filter((f) => f.check === 'revisions');

test('a cover page inserted in front: no page reported as changed', async () => {
  assert.deepEqual(await revisions(build(['cover', 0, 1, 2])), []);
});

test('two pages swapped: no page reported as changed', async () => {
  assert.deepEqual(await revisions(build([1, 0, 2])), []);
});

test('first page deleted: only that page is reported, as deleted', async () => {
  const f = await revisions(build([1, 2]));
  assert.equal(f.length, 1);
  assert.equal(f[0].page, null);
  assert.equal(f[0].title, 'Page 1 was deleted but is still in an earlier version');
  assert.equal(f[0].recovered, LINES[0]);
});

test('middle page deleted: the last page is not reported as deleted', async () => {
  const f = await revisions(build([0, 2]));
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Page 2 was deleted but is still in an earlier version');
  assert.equal(f[0].recovered, LINES[1]);
});

test('cover inserted and text removed from a page: reported on the page it moved to', async () => {
  const f = await revisions(build(['cover', 0, 1, 2], { page: 1, text: 'Bravo budget table for', box: [180, 697, 50, 14] }));
  assert.equal(f.length, 1);
  assert.equal(f[0].page, 3);
  assert.equal(f[0].title, 'Earlier version of page 3 still has removed text');
  assert.equal(f[0].recovered, 'spring');
});

test('the last page deleted is still reported as deleted', async () => {
  const f = await revisions(build([0, 1]));
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Page 3 was deleted but is still in an earlier version');
  assert.equal(f[0].recovered, LINES[2]);
});
