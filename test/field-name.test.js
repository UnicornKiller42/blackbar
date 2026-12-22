// A form field's name (its /T, and its parents' names before it) is kept
// outside the page content: any PDF tool shows it, and the form's exported
// data carries it. A tool that turns a page into a form can name a field
// after the value next to it, so a field name can still spell out a person
// blacked out on the page. A name that repeats a word hidden under a box is
// reported under Text outside the page; field names are mostly made up
// ("Text1", "txtDOB"), so any other name raises nothing.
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
// boxed, with a text field named `name` under a parent field named
// `parent` when given.
function onePage({ boxed = false, name = 'Text1', parent = null, type = 'Tx' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const content = `${text(72, 720, 12, 'Applicant')}\n${text(72, 700, 12, NAME)}${boxed ? `\n0 g 70 696 ${w + 4} 15 re f` : ''}`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const parentNum = parent != null ? pdf.reserve() : null;
  const kid = pdf.add(`<< /Type /Annot /Subtype /Widget /FT /${type} /T (${name}) /Rect [300 600 450 620] /F 4${parentNum ? ` /Parent ${parentNum} 0 R` : ''} >>`);
  if (parentNum) pdf.set(parentNum, `<< /T (${parent}) /Kids [${kid} 0 R] >>`);
  const top = parentNum ?? kid;
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${kid} 0 R] >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R /AcroForm << /Fields [${top} 0 R] >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const leakOf = (r) => {
  const f = of(r, 'outside');
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.equal(statuses(r).outside, 'leak');
  assert.equal(f.length, 1);
  assert.match(f[0].title, /^Form field name repeats hidden text/);
  assert.doesNotMatch(f[0].detail, /quinn|arbor/i);
  return f[0];
};

test('a text field named after the person under the box is a leak', async () => {
  const f = leakOf(await run(onePage({ boxed: true, name: 'Quinn_Arbor' })));
  assert.equal(f.title, 'Form field name repeats hidden text on page 1');
  assert.deepEqual(f.rect, [300, 600, 450, 620]);
});

test('a camel-case name, a parent name and a check box are read too', async () => {
  leakOf(await run(onePage({ boxed: true, name: 'signatureQuinnArbor' })));
  leakOf(await run(onePage({ boxed: true, name: 'dob', parent: 'Arbor' })));
  leakOf(await run(onePage({ boxed: true, name: 'consentArbor', type: 'Btn' })));
});

test('made-up field names raise nothing', async () => {
  for (const name of ['Text1', 'txtDOB', 'applicant_name']) {
    const r = await run(onePage({ boxed: true, name }));
    assert.equal(statuses(r)['under-box'], 'leak');
    assert.equal(statuses(r).outside, 'pass', name);
  }
});

test('a field named after a person when nothing is hidden raises nothing', async () => {
  const r = await run(onePage({ name: 'Rowan_Pell' }));
  assert.equal(statuses(r).outside, 'pass');
});
