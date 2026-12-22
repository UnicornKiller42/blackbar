// Embedded files the attachment list leaves out: associated files (/AF) on
// the catalog or a page, and embedded file streams nothing points at.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text } from '../scripts/make-samples.mjs';

const VISIBLE = text(72, 720, 12, 'Quarterly summary for the board.');
const DATA = 'names of witnesses';
const embedded = (pdf) => pdf.add(`<< /Type /EmbeddedFile /Length ${DATA.length} >>\nstream\n${DATA}\nendstream`);
const filespec = (pdf, name, ef) => pdf.add(`<< /Type /Filespec /F (${name}) /UF (${name}) /AFRelationship /Data /EF << /F ${ef} 0 R >> >>`);

// One Helvetica page. page(pdf) / catalog(pdf) return extra keys.
function onePage({ page = () => '', catalog = () => '', pdf = new Pdf() } = {}) {
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${VISIBLE.length} >>\nstream\n${VISIBLE}\nendstream`);
  const extraPage = page(pdf);
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R ${extraPage}>>`);
  const extraCat = catalog(pdf);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R ${extraCat}>>`);
  return { pdf, pages, cat, bytes: () => pdf.bytes(`/Root ${cat} 0 R`) };
}

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

test('a file named only in the catalog /AF array is reported with its name', async () => {
  const r = await run(onePage({ catalog: (pdf) => `/AF [${filespec(pdf, 'SECRET-source.xlsx', embedded(pdf))} 0 R] ` }).bytes());
  assert.equal(statuses(r).attachments, 'warn');
  const found = of(r, 'attachments');
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, 'warn');
  assert.match(found[0].title, /SECRET-source\.xlsx/);
  assert.equal(found[0].recovered, 'SECRET-source.xlsx');
  assert.doesNotMatch(JSON.stringify(found), /\bsafe\b/i);
});

test('an inline filespec in a page /AF array is reported with its name', async () => {
  const r = await run(
    onePage({ page: (pdf) => `/AF [<< /Type /Filespec /UF (SECRET-page-notes.txt) /EF << /F ${embedded(pdf)} 0 R >> >>] ` }).bytes(),
  );
  assert.equal(statuses(r).attachments, 'warn');
  const found = of(r, 'attachments');
  assert.equal(found.length, 1);
  assert.match(found[0].title, /SECRET-page-notes\.txt/);
});

test('an embedded file stream nothing points at is reported as unnamed', async () => {
  const r = await run(onePage({ catalog: (pdf) => (embedded(pdf), '') }).bytes());
  assert.equal(statuses(r).attachments, 'warn');
  const found = of(r, 'attachments');
  assert.equal(found.length, 1);
  assert.match(found[0].title, /an unnamed embedded file/);
});

test('an attachment removed in a later revision is still reported', async () => {
  const doc = onePage({
    catalog: (pdf) => `/Names << /EmbeddedFiles << /Names [(SECRET-old.pdf) ${filespec(pdf, 'SECRET-old.pdf', embedded(pdf))} 0 R] >> >> `,
  });
  doc.pdf.newRevision();
  doc.pdf.set(doc.cat, `<< /Type /Catalog /Pages ${doc.pages} 0 R >>`);
  const r = await run(doc.bytes());
  assert.equal(statuses(r).attachments, 'warn');
  const found = of(r, 'attachments');
  assert.equal(found.length, 1);
  assert.match(found[0].title, /SECRET-old\.pdf/);
});

test('a listed attachment that is also an associated file is reported once', async () => {
  const r = await run(
    onePage({
      catalog: (pdf) => {
        const fs = filespec(pdf, 'invoice.xml', embedded(pdf));
        return `/Names << /EmbeddedFiles << /Names [(invoice.xml) ${fs} 0 R] >> >> /AF [${fs} 0 R] `;
      },
    }).bytes(),
  );
  const found = of(r, 'attachments');
  assert.equal(found.length, 1);
  assert.equal(found[0].title, 'Attached file: invoice.xml');
});

test('a listed attachment next to an unlisted one: only the unlisted one is added', async () => {
  const r = await run(
    onePage({
      catalog: (pdf) => {
        const a = filespec(pdf, 'listed.txt', embedded(pdf));
        const b = filespec(pdf, 'SECRET-hidden.txt', embedded(pdf));
        return `/Names << /EmbeddedFiles << /Names [(listed.txt) ${a} 0 R] >> >> /AF [${b} 0 R] `;
      },
    }).bytes(),
  );
  const titles = of(r, 'attachments').map((f) => f.title);
  assert.equal(titles.length, 2);
  assert.ok(titles.includes('Attached file: listed.txt'));
  assert.ok(titles.some((t) => /not in the attachment list: SECRET-hidden\.txt/.test(t)));
});

test('a FileAttachment annotation is not reported twice', async () => {
  const r = await run(
    onePage({
      page: (pdf) => {
        const annot = pdf.add(`<< /Type /Annot /Subtype /FileAttachment /Rect [72 600 92 620] /FS ${filespec(pdf, 'pinned.txt', embedded(pdf))} 0 R >>`);
        return `/Annots [${annot} 0 R] `;
      },
    }).bytes(),
  );
  assert.equal(of(r, 'attachments').length, 1);
});

test('a file without embedded files still passes', async () => {
  const r = await run(onePage().bytes());
  assert.equal(statuses(r).attachments, 'pass');
});

test('twenty unlisted files are named one by one, and a twenty-first is counted', async () => {
  const orphans = (n) => onePage({ catalog: (pdf) => { for (let i = 0; i < n; i++) embedded(pdf); return ''; } }).bytes();
  const twenty = of(await run(orphans(20)), 'attachments').map((f) => f.title);
  assert.equal(twenty.length, 20);
  assert.ok(twenty.every((t) => t === 'Embedded file not in the attachment list: an unnamed embedded file'));
  const more = of(await run(orphans(21)), 'attachments').map((f) => f.title);
  assert.equal(more.length, 21);
  assert.equal(more.filter((t) => /an unnamed embedded file$/.test(t)).length, 20);
  assert.equal(more[20], '1 more embedded file not in the attachment list');
});
