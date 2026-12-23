// Text kept with a comment or field that blackbar did not read: a redaction
// mark's overlay text (/OverlayText), an annotation's author (/T), and the
// options of a choice field (/Opt) other than the chosen one, or all of
// them for a field with no widget, whose /V holds only the export value.
// Each is read only for a word it repeats from under a box, as a field's
// name or tooltip is: authors and option lists hold words no page shows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth, box } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const outside = (r) => r.findings.filter((f) => f.check === 'outside');
const leaks = (r) => outside(r).filter((f) => f.severity === 'leak').map((f) => [f.title, f.recovered]);

const NAME = 'Quinn Arbor';

// One page reading "Witness statement", with NAME under a black box when
// boxed, or shown in the open when shown. annots: dicts listed in /Annots;
// fields: dicts listed in /AcroForm /Fields only.
function build({ annots = [], fields = [], boxed = true, shown = false }) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  let content = text(72, 720, 12, 'Witness statement');
  if (boxed) content += text(72, 700, 12, NAME) + box(70, 696, textWidth(NAME, 12) + 4, 15);
  if (shown) content += text(72, 650, 12, `Signed by ${NAME}`);
  const a = annots.map((d) => pdf.add(d));
  const f = fields.map((d) => pdf.add(d));
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesN = pdf.reserve();
  const list = a.length ? ` /Annots [${a.map((n) => `${n} 0 R`).join(' ')}]` : '';
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R${list} >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const form = f.length ? ` /AcroForm << /Fields [${f.map((n) => `${n} 0 R`).join(' ')}] >>` : '';
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R${form} >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const redact = (extra) => `<< /Type /Annot /Subtype /Redact /Rect [300 300 400 320] /QuadPoints [300 320 400 320 300 300 400 300]${extra} >>`;
const note = (author) => `<< /Type /Annot /Subtype /Text /T (${author}) /Contents (Witness statement) /Rect [300 500 320 520] >>`;
const combo = `/FT /Ch /Ff 131072 /T (witness) /Opt [(Dana Birch) (${NAME}) (Lee Moss)] /V (Dana Birch)`;

test("a redaction mark's overlay text that names the boxed person is a leak", async () => {
  const r = await run(build({ annots: [redact(` /OverlayText (${NAME})`)] }));
  assert.deepEqual(leaks(r), [['Redaction mark note repeats hidden text on page 1', NAME]]);
  assert.equal(statuses(r).outside, 'leak');
});

test('overlay text that only says the area is redacted raises nothing', async () => {
  const r = await run(build({ annots: [redact(' /OverlayText (Redacted) /Contents (Redacted per FOIA)')] }));
  assert.deepEqual(outside(r), []);
});

test('a comment whose author is the boxed person is a leak', async () => {
  const r = await run(build({ annots: [note(NAME)] }));
  assert.deepEqual(leaks(r), [['Comment repeats hidden text on page 1', `Author: ${NAME}`]]);
});

test("a redaction mark's author is read too", async () => {
  const r = await run(build({ annots: [redact(` /T (${NAME})`)] }));
  assert.deepEqual(leaks(r), [['Comment repeats hidden text on page 1', `Author: ${NAME}`]]);
});

test('an author no page shows, with nothing boxed, raises nothing', async () => {
  for (const boxed of [false, true]) {
    const r = await run(build({ annots: [note('Erik Reviewer'), redact(' /T (Erik Reviewer) /OverlayText (Withheld)')], boxed }));
    assert.deepEqual(outside(r), [], `boxed: ${boxed}`);
  }
});

test('an author whose name the page also shows in the open raises nothing', async () => {
  const r = await run(build({ annots: [note(NAME)], shown: true }));
  assert.deepEqual(outside(r), []);
});

test("a combo box listing the boxed person among the options not chosen is a leak", async () => {
  const r = await run(build({ annots: [`<< /Type /Annot /Subtype /Widget /Rect [300 600 450 620] /F 4 ${combo} >>`] }));
  const f = leaks(r);
  assert.equal(f.length, 1);
  assert.equal(f[0][0], 'Form field value repeats hidden text on page 1');
  assert.match(f[0][1], /^witness: .*Quinn Arbor/);
  assert.doesNotMatch(f[0][1], /Dana Birch/);
});

test('a combo box with nothing boxed adds no finding for its options', async () => {
  const r = await run(build({ annots: [`<< /Type /Annot /Subtype /Widget /Rect [300 600 450 620] /F 4 ${combo} >>`], boxed: false }));
  assert.ok(outside(r).every((f) => !/Lee Moss|Quinn Arbor/.test(f.recovered)));
  assert.notEqual(statuses(r).outside, 'leak');
});

test('a choice field with no widget gives the display text its export value stands for', async () => {
  const field = `<< /FT /Ch /Ff 131072 /T (witness) /Opt [[(w17) (${NAME})] [(w18) (Lee Moss)]] /V (w17) >>`;
  const r = await run(build({ fields: [field] }));
  const f = leaks(r);
  assert.equal(f.length, 1);
  assert.equal(f[0][0], 'Form field value repeats hidden text');
  assert.match(f[0][1], /Quinn Arbor/);
});

test('a choice field with its widget off the page gives its options too', async () => {
  const field = `<< /Type /Annot /Subtype /Widget /Rect [300 600 450 620] /F 4 /FT /Ch /Ff 131072 /T (witness) /Opt [[(w17) (${NAME})] [(w18) (Lee Moss)]] /V (w17) >>`;
  const f = leaks(await run(build({ fields: [field] })));
  assert.equal(f.length, 1);
  assert.match(f[0][1], /Quinn Arbor/);
});

test('the service worker cache is renewed for author and option text', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 202, 'cache version bumped for author and option text');
});
