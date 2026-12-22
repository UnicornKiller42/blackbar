// A listed attachment whose filespec gives no usable name (no /F or /UF, or
// only the old /Unix, /Mac or /DOS keys) is reported once, as a listed
// attachment, not a second time as an embedded file the list leaves out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text } from '../scripts/make-samples.mjs';

const VISIBLE = text(72, 720, 12, 'Quarterly summary for the board.');
const DATA = 'names of witnesses';

function withAttachment(specKeys) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${VISIBLE.length} >>\nstream\n${VISIBLE}\nendstream`);
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  const ef = pdf.add(`<< /Type /EmbeddedFile /Length ${DATA.length} >>\nstream\n${DATA}\nendstream`);
  const fs = pdf.add(`<< /Type /Filespec ${specKeys} /EF << /F ${ef} 0 R >> >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R /Names << /EmbeddedFiles << /Names [(a) ${fs} 0 R] >> >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const attachments = async (bytes) => (await audit(bytes, { pdfjs })).findings.filter((f) => f.check === 'attachments');

test('a listed attachment with no file name is reported once', async () => {
  const found = await attachments(withAttachment(''));
  assert.equal(found.length, 1, found.map((f) => f.title).join(' | '));
  assert.match(found[0].title, /^Attached file: /);
});

test('a listed attachment named only by /DOS is reported once', async () => {
  const found = await attachments(withAttachment('/DOS (SECRET.TXT)'));
  assert.equal(found.length, 1, found.map((f) => f.title).join(' | '));
  assert.equal(found[0].title, 'Attached file: SECRET.TXT');
});

test('an unlisted file stream is still reported next to a nameless listed one', async () => {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${VISIBLE.length} >>\nstream\n${VISIBLE}\nendstream`);
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  const ef = pdf.add(`<< /Type /EmbeddedFile /Length ${DATA.length} >>\nstream\n${DATA}\nendstream`);
  pdf.add(`<< /Type /EmbeddedFile /Length ${DATA.length} >>\nstream\n${DATA}\nendstream`);
  const fs = pdf.add(`<< /Type /Filespec /EF << /F ${ef} 0 R >> >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R /Names << /EmbeddedFiles << /Names [(a) ${fs} 0 R] >> >> >>`);
  const found = await attachments(pdf.bytes(`/Root ${cat} 0 R`));
  assert.equal(found.length, 2, found.map((f) => f.title).join(' | '));
  assert.equal(found.filter((f) => /not in the attachment list/.test(f.title)).length, 1);
});
