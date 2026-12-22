// Findings about one character or one word say "is", not "are".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id);

// One Helvetica page with `content`; edit(pdf, ids) may add a revision.
function onePage(content, { annots = '', edit = null } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R ${annots}>>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  edit?.(pdf, { c });
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// The box of the one-character word "7" in "Room 7 on Friday." at 72, 700.
const before = textWidth('Room ', 12);
const digit = [72 + before - 1, 697, 72 + before + textWidth('7', 12) + 1, 711];

test('an unapplied redaction over one character says it "is" still in the file', async () => {
  const r = await run(
    onePage(text(72, 700, 12, 'Room 7 on Friday.'), {
      annots: `/Annots [<< /Type /Annot /Subtype /Redact /Rect [${digit.join(' ')}] /IC [0 0 0] >>] `,
    }),
  );
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, '7');
  assert.match(f[0].detail, /The 1 character underneath is still in the file, and many viewers show it\./);
});

test('a black annotation over one character says it "is" untouched', async () => {
  const r = await run(
    onePage(text(72, 700, 12, 'Room 7 on Friday.'), {
      annots: `/Annots [<< /Type /Annot /Subtype /Square /Rect [${digit.join(' ')}] /C [0 0 0] /IC [0 0 0] /BS << /W 0 >> >>] `,
    }),
  );
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, '7');
  assert.match(f[0].detail, /the 1 character underneath is untouched/);
});

test('one word removed in a later save says it "is" not in the current version', async () => {
  const r = await run(
    onePage(text(72, 700, 12, 'Witness Okafor signed the statement.'), {
      edit: (pdf, { c }) => {
        pdf.newRevision();
        const now = text(72, 700, 12, 'Witness signed the statement.');
        pdf.set(c, `<< /Length ${now.length} >>\nstream\n${now}\nendstream`);
      },
    }),
  );
  const f = of(r, 'revisions');
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, 'Okafor');
  assert.match(f[0].detail, /1 word on this page is not in the current version/);
  assert.match(f[0].detail, /and read it\.$/);
});

test('several words removed still say "are" and "them"', async () => {
  const r = await run(
    onePage(text(72, 700, 12, 'Witness Elm Okafor signed the statement.'), {
      edit: (pdf, { c }) => {
        pdf.newRevision();
        const now = text(72, 700, 12, 'Witness signed the statement.');
        pdf.set(c, `<< /Length ${now.length} >>\nstream\n${now}\nendstream`);
      },
    }),
  );
  const f = of(r, 'revisions');
  assert.equal(f.length, 1);
  assert.match(f[0].detail, /2 words on this page are not in the current version/);
  assert.match(f[0].detail, /and read them\.$/);
});
