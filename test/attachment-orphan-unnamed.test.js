// An embedded file stream that no filespec points at is never in the
// attachments panel, so it is reported even when the panel lists more
// "unnamed" attachments than blackbar finds nameless filespecs: one filespec
// pinned to a page and named in the list, two list entries sharing one
// stream, or a list entry with no stream.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text } from '../scripts/make-samples.mjs';

const VISIBLE = text(72, 720, 12, 'Quarterly summary for the board.');
const DATA = 'names of witnesses';

function withOrphan(variant) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${VISIBLE.length} >>\nstream\n${VISIBLE}\nendstream`);
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const ef = pdf.add(`<< /Type /EmbeddedFile /Length ${DATA.length} >>\nstream\n${DATA}\nendstream`);
  pdf.add(`<< /Type /EmbeddedFile /Length ${DATA.length} >>\nstream\n${DATA}\nendstream`);
  const fs = pdf.add(`<< /Type /Filespec /EF << /F ${ef} 0 R >> >>`);
  let annots = '';
  let names = `(a) ${fs} 0 R`;
  if (variant === 'pinned') {
    const an = pdf.add(`<< /Type /Annot /Subtype /FileAttachment /Rect [500 700 520 720] /FS ${fs} 0 R >>`);
    annots = ` /Annots [${an} 0 R]`;
  } else if (variant === 'shared') {
    names += ` (b) ${pdf.add(`<< /Type /Filespec /EF << /F ${ef} 0 R >> >>`)} 0 R`;
  } else {
    names += ` (b) ${pdf.add('<< /Type /Filespec >>')} 0 R`;
  }
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R${annots} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R /Names << /EmbeddedFiles << /Names [${names}] >> >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

for (const variant of ['pinned', 'shared', 'no stream']) {
  test(`a loose file stream is reported next to a nameless attachment listed twice (${variant})`, async () => {
    const found = (await audit(withOrphan(variant), { pdfjs })).findings.filter((f) => f.check === 'attachments');
    const unlisted = found.filter((f) => /not in the attachment list/.test(f.title));
    assert.equal(unlisted.length, 1, found.map((f) => f.title).join(' | '));
  });
}
