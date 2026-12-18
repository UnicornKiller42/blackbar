// A redaction mark's note (its /Contents): some tools copy
// the marked text into it, and a tool that applies a mark and keeps it
// keeps the note too. The comments list of any reader shows the note, so
// the name the mark removed from the page is still in the file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

const NAME = 'Dana Whitlock';
const X = 72 + textWidth('Witness: ', 12);
const W = textWidth(NAME, 12);
const BODY = text(72, 600, 12, 'The witness arrived at noon.');
// The name taken out of the page, a black box in its place.
const REMOVED = text(72, 700, 12, 'Witness: ') + box(X - 1, 696, W + 2, 16) + BODY;
// The name still on the page, under the unapplied mark.
const KEPT = text(72, 700, 12, `Witness: ${NAME}`) + BODY;
const R = [X - 1, 696, X + W + 1, 712];
const mark = (extra) =>
  `<< /Type /Annot /Subtype /Redact /Rect [${R.join(' ')}] /QuadPoints [${R[0]} ${R[3]} ${R[2]} ${R[3]} ${R[0]} ${R[1]} ${R[2]} ${R[1]}] ${extra} >>`;

function build(content, annot) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const c = pdf.add(stream('', content));
  const a = annot ? ` /Annots [${pdf.add(annot)} 0 R]` : '';
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R${a} >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('a redaction mark whose note names the removed text is a leak', async () => {
  const r = await run(build(REMOVED, mark(`/Contents (${NAME}) /T (Reviewer)`)));
  const f = of(r, 'outside');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Redaction mark note spells out what it covers on page 1');
  assert.equal(f[0].recovered, NAME);
  assert.equal(f[0].page, 1);
  assert.deepEqual(f[0].rect, R.map((v) => Math.round(v * 100) / 100));
  assert.match(f[0].detail, /"dana", "whitlock"/);
  assert.equal(statuses(r).outside, 'leak');
  // The mark itself is still reported as over no text.
  assert.deepEqual(of(r, 'unapplied').map((x) => [x.severity, x.title]), [['warn', 'Redaction mark over no text on page 1']]);
});

test('a note that only gives the reason raises nothing', async () => {
  for (const note of ['Redacted', 'Redacted per FOIA (b)(6)', 'Privacy: personal information', 'Withheld under section 40']) {
    const r = await run(build(REMOVED, mark(`/Contents (${note})`)));
    assert.deepEqual(of(r, 'outside'), [], note);
  }
});

test('a note whose words all show on the page raises nothing', async () => {
  const r = await run(build(REMOVED, mark('/Contents (The witness)')));
  assert.deepEqual(of(r, 'outside'), []);
});

test('a note repeating the text still under an unapplied mark is not reported twice', async () => {
  const r = await run(build(KEPT, mark(`/Contents (${NAME})`)));
  assert.deepEqual(of(r, 'unapplied').map((x) => [x.severity, x.recovered]), [['leak', NAME]]);
  assert.deepEqual(of(r, 'outside'), []);
});

test('a note naming more than the text under an unapplied mark is a leak', async () => {
  const r = await run(build(KEPT, mark(`/Contents (${NAME}, Hartfield clinic)`)));
  const f = of(r, 'outside');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.match(f[0].detail, /"hartfield", "clinic"/);
});
