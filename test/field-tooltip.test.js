// A form field's tooltip (/TU) is kept outside the page content. Readers
// show it when you point at the field and screen readers read it as the
// field's name, and a tool that turns a page into a form can fill it from
// the label or value next to the field. A tooltip that repeats a word
// hidden under a box is reported under Text outside the page; any other
// tooltip mostly tells how to fill the field in, so it raises nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

const NAME = 'Quinn Arbor';
const w = textWidth(NAME, 12);

// One page reading "Applicant" above NAME, NAME under a black box when
// boxed, and one form field of type ft below them whose dict holds extra.
function onePage(extra, { boxed = false, ft = 'Tx' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const content = `${text(72, 720, 12, 'Applicant')}\n${text(72, 700, 12, NAME)}${boxed ? `\n0 g 70 696 ${w + 4} 15 re f` : ''}`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.next + 1;
  const fieldNum = pagesNum + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${fieldNum} 0 R] >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  pdf.add(`<< /Type /Annot /Subtype /Widget /FT /${ft} /T (field1) /Rect [72 600 272 620] /P ${pg} 0 R /F 4 ${extra} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R /AcroForm << /Fields [${fieldNum} 0 R] >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('a text field tooltip that names the person under the box is a leak', async () => {
  const r = await run(onePage(`/TU (Signature of ${NAME})`, { boxed: true }));
  assert.equal(statuses(r)['under-box'], 'leak');
  const f = of(r, 'outside');
  assert.equal(statuses(r).outside, 'leak');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Form field tooltip repeats hidden text on page 1');
  assert.equal(f[0].page, 1);
  assert.doesNotMatch(f[0].detail, /quinn/i);
  assert.match(f[0].recovered, /Quinn Arbor/);
});

test('a check box tooltip that names the person under the box is a leak', async () => {
  const r = await run(onePage(`/TU (${NAME} agrees)`, { boxed: true, ft: 'Btn' }));
  const f = of(r, 'outside');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Form field tooltip repeats hidden text on page 1');
});

test('a tooltip with instructions no page shows raises nothing', async () => {
  const r = await run(onePage('/TU (Enter your date of birth)', { boxed: true }));
  assert.equal(statuses(r).outside, 'pass');
});

test('a tooltip that names a person when nothing is hidden raises nothing', async () => {
  const r = await run(onePage('/TU (Signature of Rowan Pell)'));
  assert.equal(statuses(r).outside, 'pass');
});

test('a tooltip that repeats a word also shown in the open raises nothing', async () => {
  const r = await run(onePage('/TU (Applicant)', { boxed: true }));
  assert.equal(statuses(r).outside, 'pass');
});
