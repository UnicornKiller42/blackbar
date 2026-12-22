// Second hunt: faint and outline-only text, multi-rectangle clips, custom
// Info keys and hidden file-attachment annotations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text } from '../scripts/make-samples.mjs';

// One Helvetica page. res: extra resources; page: extra page keys;
// objs(pdf): adds more objects and returns a trailer extra.
function onePage(content, { res = '', page = '', objs = () => '' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const extraPage = typeof page === 'function' ? page(pdf) : page;
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> ${res}>> /Contents ${c} 0 R ${extraPage}>>`);
  const trailer = objs(pdf);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R ${trailer}`);
}

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

const SECRET = 'Account SECRET-1234 for R. Okafor.';
const VISIBLE = text(72, 720, 12, 'Quarterly summary for the board.');

// ---------------------------------------------------------------- hidden

test('black text at fill opacity 0.01 is hidden text', async () => {
  const r = await run(onePage(`${VISIBLE}/GS1 gs ${text(72, 650, 12, SECRET)}`, { res: '/ExtGState << /GS1 << /ca 0.01 >> >> ' }));
  assert.equal(statuses(r).hidden, 'leak');
  const found = of(r, 'hidden');
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, 'leak');
  assert.match(found[0].recovered, /SECRET-1234/);
});

test('white outline-only text (1 Tr, white stroke) is hidden text', async () => {
  const r = await run(onePage(`${VISIBLE}${text(72, 650, 12, SECRET, '1 Tr 1 1 1 RG ')}`));
  assert.equal(statuses(r).hidden, 'leak');
  const found = of(r, 'hidden');
  assert.equal(found.length, 1);
  assert.match(found[0].recovered, /SECRET-1234/);
});

test('hollow lettering (2 Tr, white fill, black outline) is not white text', async () => {
  const r = await run(onePage(`${VISIBLE}${text(72, 600, 36, 'HEADLINE OUTLINE', '2 Tr 1 1 1 rg 0 0 0 RG 1 w ')}`));
  assert.equal(r.findings.filter((f) => /White text/.test(f.title)).length, 0);
  assert.equal(statuses(r).hidden, 'pass');
});

// ---------------------------------------------------------------- clips

const clipped = (r) => r.findings.filter((f) => f.check === 'hidden' && /clipped/.test(f.title));

test('text in the gap between two rectangles of one W n clip is clipped out', async () => {
  const r = await run(onePage(`${VISIBLE}q 0 700 612 92 re 0 0 612 50 re W n\n${text(72, 400, 12, SECRET)}Q\n`));
  const found = clipped(r);
  assert.equal(found.length, 1);
  assert.equal(found[0].title, 'Text clipped out of view on page 1');
  assert.equal(found[0].recovered, SECRET);
});

test('text inside the second rectangle of a W n clip is not reported', async () => {
  const r = await run(onePage(`${VISIBLE}q 0 700 612 92 re 0 380 612 50 re W n\n${text(72, 400, 12, SECRET)}Q\n`));
  assert.equal(clipped(r).length, 0);
  assert.equal(statuses(r).hidden, 'pass');
});

test('the same rectangles with W* (even-odd) clip the gap out too, since they do not overlap', async () => {
  const r = await run(onePage(`${VISIBLE}q 0 700 612 92 re 0 0 612 50 re W* n\n${text(72, 400, 12, SECRET)}Q\n`));
  const found = clipped(r);
  assert.equal(found.length, 1);
  assert.equal(found[0].recovered, SECRET);
});

// ---------------------------------------------------------------- metadata

const withInfo = (dict) => onePage(VISIBLE, { objs: (pdf) => `/Info ${pdf.add(dict)} 0 R` });

test('a custom Info key (Company) is a metadata warning', async () => {
  const r = await run(withInfo('<< /Producer (Acrobat PDFMaker 23 for Word) /Company (SECRET Client GmbH) /SourceModified (D:20260101) >>'));
  assert.equal(statuses(r).metadata, 'warn');
  const found = of(r, 'metadata');
  assert.ok(found.some((f) => /Company: SECRET Client GmbH/.test(f.recovered)), JSON.stringify(found));
});

test('custom Info keys holding only dates and versions pass', async () => {
  const r = await run(withInfo('<< /SourceModified (D:20260101120000) /CreatorVersion (21.0.0) >>'));
  assert.equal(statuses(r).metadata, 'pass');
  assert.equal(of(r, 'metadata').length, 0);
});

test('PDF/X identifier keys from a print export pass', async () => {
  // InDesign's PDF/X-1a and X-3 presets write both keys into the Info dictionary.
  const r = await run(withInfo('<< /Producer (Adobe PDF Library 17.0) /Trapped /False /GTS_PDFXVersion (PDF/X-1:2001) /GTS_PDFXConformance (PDF/X-1a:2001) >>'));
  assert.equal(of(r, 'metadata').length, 0, JSON.stringify(of(r, 'metadata')));
  assert.equal(statuses(r).metadata, 'pass');
});

// ---------------------------------------------------------------- attachments

test('a FileAttachment annotation flagged no-view (/F 32) is still reported', async () => {
  const bytes = onePage(VISIBLE, {
    page: (pdf) => {
      const data = 'names of witnesses';
      const ef = pdf.add(`<< /Type /EmbeddedFile /Length ${data.length} >>\nstream\n${data}\nendstream`);
      const fs = pdf.add(`<< /Type /Filespec /F (SECRET-witness-list.txt) /UF (SECRET-witness-list.txt) /EF << /F ${ef} 0 R >> >>`);
      const annot = pdf.add(`<< /Type /Annot /Subtype /FileAttachment /Rect [72 600 92 620] /F 32 /FS ${fs} 0 R >>`);
      return `/Annots [${annot} 0 R] `;
    },
  });
  const r = await run(bytes);
  assert.equal(statuses(r).attachments, 'warn');
  const found = of(r, 'attachments');
  assert.equal(found.length, 1);
  assert.match(found[0].title, /SECRET-witness-list\.txt/);
});
