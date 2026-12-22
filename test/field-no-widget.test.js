// A form field's value (/V) is kept in /AcroForm /Fields, outside the page
// content. A field can have no widget on any page: written with none, or
// with its widget taken off the page (out of /Annots) but still listed as a
// field. Its value shows nowhere, yet any PDF tool and the form's exported
// data still give it. pdf.js returns form fields as a Map (which
// Object.values reads as empty) and leaves out a field with no /Subtype, so
// such values were never read; now both kinds are. A value that repeats a
// word hidden under a box is a leak under Text outside the page.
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
// boxed. kind picks the form:
//   bare     a text field with no /Subtype and no /Kids, on no page
//   unlisted a merged field and widget, left out of the page's /Annots
//   kid      a parent field holding the value, its one widget left out of /Annots
//   onPage   a merged field and widget on the page
//   choice   a combo box with no /Subtype, on no page
function onePage({ boxed = false, kind = 'bare', value = NAME } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const content = `${text(72, 720, 12, 'Applicant')}\n${text(72, 700, 12, NAME)}${boxed ? `\n0 g 70 696 ${w + 4} 15 re f` : ''}`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.reserve();
  const widget = '/Type /Annot /Subtype /Widget /Rect [300 600 450 620] /F 4';
  let field;
  let annots = '';
  if (kind === 'bare') field = pdf.add(`<< /FT /Tx /T (notes) /V (${value}) >>`);
  else if (kind === 'choice') field = pdf.add(`<< /FT /Ch /Ff 131072 /T (pick) /Opt [(${value}) (Other)] /V (${value}) >>`);
  else if (kind === 'unlisted' || kind === 'onPage') {
    field = pdf.add(`<< ${widget} /FT /Tx /T (notes) /V (${value}) >>`);
    if (kind === 'onPage') annots = ` /Annots [${field} 0 R]`;
  } else if (kind === 'kid') {
    field = pdf.reserve();
    const kid = pdf.add(`<< ${widget} /Parent ${field} 0 R >>`);
    pdf.set(field, `<< /FT /Tx /T (notes) /V (${value}) /Kids [${kid} 0 R] >>`);
  }
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R${annots} >>`);
  pdf.set(pagesNum, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R /AcroForm << /Fields [${field} 0 R] >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const fieldFindings = (r) => of(r, 'outside').filter((f) => /^Form field value/.test(f.title));

const leakOf = (r) => {
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.equal(statuses(r).outside, 'leak');
  const f = fieldFindings(r);
  assert.equal(f.length, 1);
  assert.match(f[0].title, /^Form field value repeats hidden text/);
  assert.doesNotMatch(f[0].detail, /quinn|arbor/i);
  return f[0];
};

test('a text field with no widget at all, holding the boxed name, is a leak', async () => {
  const f = leakOf(await run(onePage({ boxed: true, kind: 'bare' })));
  assert.equal(f.recovered, NAME);
});

test('a field whose widget was taken out of /Annots is a leak', async () => {
  leakOf(await run(onePage({ boxed: true, kind: 'unlisted' })));
});

test('a parent field whose only widget is off the page is a leak, read once', async () => {
  leakOf(await run(onePage({ boxed: true, kind: 'kid' })));
});

test('a combo box with no widget is read too', async () => {
  leakOf(await run(onePage({ boxed: true, kind: 'choice' })));
});

test('a field on the page is still read once, not again as a field with no widget', async () => {
  leakOf(await run(onePage({ boxed: true, kind: 'onPage' })));
});

test('a field with no widget whose value shows on the page raises nothing', async () => {
  for (const kind of ['bare', 'unlisted', 'kid']) {
    const r = await run(onePage({ kind }));
    assert.equal(statuses(r).outside, 'pass', kind);
  }
});

test('a field with no widget holding words no page shows is a warning', async () => {
  for (const kind of ['bare', 'unlisted']) {
    const r = await run(onePage({ kind, value: 'Zanzibar retainer' }));
    assert.equal(statuses(r).outside, 'warn', kind);
    const f = fieldFindings(r);
    assert.equal(f.length, 1, kind);
    assert.equal(f[0].title, 'Form field value with words not printed on any page');
    assert.equal(f[0].recovered, 'Zanzibar retainer');
  }
});
