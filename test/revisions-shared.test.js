// Earlier versions whose pages are drawn from the same objects as now are
// not read again: their text can only be the current text. Pages that do
// differ (their own objects, or the page tree above them) still are.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';

// Counts page text reads: on the current document (the first opened) and
// on the earlier versions (all opened after it).
function counted() {
  const api = { ...pdfjs, reads: { current: 0, earlier: 0 } };
  let opened = 0;
  api.getDocument = (...a) => {
    const which = opened++ ? 'earlier' : 'current';
    const task = pdfjs.getDocument(...a);
    const ready = task.promise.then((doc) => {
      const getPage = doc.getPage.bind(doc);
      doc.getPage = async (n) => {
        const page = await getPage(n);
        if (!page.counted) {
          page.counted = true;
          const read = page.getTextContent.bind(page);
          page.getTextContent = (...x) => {
            api.reads[which]++;
            return read(...x);
          };
        }
        return page;
      };
      return doc;
    });
    return { ...task, promise: ready, destroy: () => task.destroy() };
  };
  return api;
}

const stream = (data) => `<< /Length ${data.length} >>\nstream\n${data}\nendstream`;
const text = (words) => stream(`BT /F1 12 Tf 72 700 Td (${words}) Tj ET`);
const page = (contents) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contents} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`;

// A file written in revisions (arrays of [num, body]), each saved after the
// one before with its own cross-reference table.
function build(revs) {
  let src = '%PDF-1.4\n';
  let prev = null;
  let size = 0;
  for (const objs of revs) {
    const at = [];
    for (const [num, body] of objs) {
      at.push([num, src.length]);
      src += `${num} 0 obj\n${body}\nendobj\n`;
      size = Math.max(size, num + 1);
    }
    const xref = src.length;
    src += 'xref\n';
    if (prev == null) src += '0 1\n0000000000 65535 f \n';
    for (const [num, off] of at.sort((a, b) => a[0] - b[0])) src += `${num} 1\n${String(off).padStart(10, '0')} 00000 n \n`;
    src += `trailer\n<< /Size ${size} /Root 1 0 R${prev == null ? '' : ` /Prev ${prev}`} >>\nstartxref\n${xref}\n%%EOF\n`;
    prev = xref;
  }
  return Uint8Array.from(src, (c) => c.charCodeAt(0));
}

const first = [
  [1, '<< /Type /Catalog /Pages 2 0 R >>'],
  [2, '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>'],
  [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
  [4, page(6)],
  [5, page(7)],
  [6, text('Alpha Bravo Charlie')],
  [7, text('Delta Echo Foxtrot')],
];

const run = async (bytes) => {
  const api = counted();
  const r = await audit(bytes, { pdfjs: api });
  return { r, reads: api.reads, found: r.findings.filter((f) => f.check === 'revisions').map((f) => [f.page, f.recovered]) };
};

test('a save that only changes the catalog reads no page text again', async () => {
  const { r, reads, found } = await run(build([first, [[1, '<< /Type /Catalog /Pages 2 0 R /PageMode /UseOutlines >>']]]));
  assert.equal(r.stats.revisions, 2);
  assert.deepEqual(found, []);
  assert.deepEqual(reads, { current: 0, earlier: 0 });
});

test('a page whose content changed is still read and its removed words found', async () => {
  const { r, reads, found } = await run(build([first, [[7, text('Delta Foxtrot')]]]));
  assert.equal(r.stats.revisions, 2);
  assert.deepEqual(found, [[2, 'Echo']]);
  assert.deepEqual(reads, { current: 2, earlier: 1 });
});

test('a changed font shared by every page sends both pages to be read', async () => {
  const { found, reads } = await run(build([first, [[3, '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>']]]));
  assert.deepEqual(found, []);
  assert.deepEqual(reads, { current: 2, earlier: 2 });
});

test('pages swapped in the page tree are read again and followed to where they moved', async () => {
  const { found, reads } = await run(build([first, [[2, '<< /Type /Pages /Kids [5 0 R 4 0 R] /Count 2 >>']]]));
  assert.deepEqual(found, []);
  assert.equal(reads.earlier, 2);
});

test('pages swapped and a word removed: found on the page it moved to', async () => {
  const { found } = await run(build([first, [[2, '<< /Type /Pages /Kids [5 0 R 4 0 R] /Count 2 >>'], [7, text('Delta Foxtrot')]]]));
  assert.deepEqual(found, [[1, 'Echo']]);
});

// Only the last 12 earlier versions are read: a word removed in the first
// of 13 saves is found, in the first of 14 it is not.
test('only the last 12 earlier versions are compared', async () => {
  const saves = (n) => [first, [[7, text('Delta Foxtrot')]], ...Array.from({ length: n - 2 }, () => [[1, '<< /Type /Catalog /Pages 2 0 R /PageMode /UseOutlines >>']])];
  const twelve = await run(build(saves(13)));
  assert.equal(twelve.r.stats.revisions, 13);
  assert.deepEqual(twelve.found, [[2, 'Echo']]);
  const thirteen = await run(build(saves(14)));
  assert.equal(thirteen.r.stats.revisions, 13);
  assert.deepEqual(thirteen.found, []);
});
