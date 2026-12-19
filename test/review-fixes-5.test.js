// Fixes from a fifth review: label words before a colon in covered text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);
const lit = (s) => `(${s.replace(/[()\\]/g, '\\$&')})`;
const latin1 = (b) => new TextDecoder('latin1').decode(b);
const bytesOf = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

const NAME = 'Quinn Arbor';

// One page with the visible lines shown, then the boxed lines shown and
// covered by a black box each. widgets: text fields on the page ({ T, TU,
// V, JS }), listed in /AcroForm /Fields unless fields gives that array's
// text; more(pdf) may add objects and return that text.
function build({ visible = ['Applicant form'], boxed = [], widgets = [], fields = null, more = () => {} } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  let y = 720;
  let content = '';
  for (const v of visible) {
    content += text(72, y, 12, v);
    y -= 20;
  }
  for (const b of boxed) {
    content += text(72, y, 12, b) + `0 g 70 ${y - 4} ${textWidth(b, 12) + 4} 15 re f\n`;
    y -= 20;
  }
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pages = pdf.reserve();
  const annots = widgets.map((w, i) => {
    const extra = (w.TU ? ` /TU ${lit(w.TU)}` : '') + (w.V ? ` /V ${lit(w.V)}` : '') + (w.JS ? ` /AA << /K << /S /JavaScript /JS ${lit(w.JS)} >> >>` : '');
    return pdf.add(`<< /Type /Annot /Subtype /Widget /FT /Tx /T ${lit(w.T)} /Rect [300 ${600 - (i % 20) * 30} 450 ${620 - (i % 20) * 30}] /F 4${extra} >>`);
  });
  const extra = more(pdf);
  const pg = pdf.add(
    `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R${annots.length ? ` /Annots [${annots.map((n) => `${n} 0 R`).join(' ')}]` : ''} >>`,
  );
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const list = fields ?? extra ?? (annots.length ? `[${annots.map((n) => `${n} 0 R`).join(' ')}]` : null);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R${list ? ` /AcroForm << /Fields ${list} >>` : ''} >>`);
  return { pdf, cat, pages, pg };
}
const bytes = (opts) => {
  const { pdf, cat } = build(opts);
  return pdf.bytes(`/Root ${cat} 0 R`);
};
const outside = async (opts) => {
  const r = await run(bytes(opts));
  assert.equal(statuses(r)['under-box'], 'leak');
  return r;
};
const repeats = (r, title) => of(r, 'outside').some((f) => f.severity === 'leak' && title.test(f.title));
const timed = async (b) => {
  const t = performance.now();
  const r = await run(b);
  return { r, ms: performance.now() - t };
};

const V = ['Applicant form, keep the total and date in mind'];
const labelCase = (boxed, widget) => outside({ visible: V, boxed: [boxed], widgets: [{ T: 'f1', ...widget }] });
const clean = async (boxed, T) => {
  const r = await labelCase(boxed, { T });
  assert.equal(statuses(r).outside, 'pass', JSON.stringify(of(r, 'outside').map((f) => f.title)));
};
const fieldLeaks = async (boxed, T) => {
  const r = await labelCase(boxed, { T });
  assert.ok(repeats(r, /Form field name repeats hidden text/));
};
const scriptNames = async (boxed, name) => {
  const r = await labelCase(boxed, { JS: `app.alert(${JSON.stringify(name)});` });
  assert.ok(repeats(r, /Action script repeats hidden text/), `${boxed} / ${name}`);
};

// 1. In a label of two or three words, a name in capitals or with an
// apostrophe after a form label word is not a label.

test('a name in capitals after a form label word is not a label ("PATIENT QUINN ARBOR:")', async () => {
  await scriptNames('PATIENT QUINN ARBOR: admitted', 'Quinn Arbor');
  await scriptNames('Patient QUINN ARBOR: admitted', 'Quinn Arbor');
  await fieldLeaks('PATIENT QUINN: admitted', 'Quinn');
});

test("a name with an apostrophe after a form label word is not a label (\"Patient O'Brien:\")", () =>
  scriptNames("Patient O'Brien: admitted", "O'Brien"));

// 2. Every speaker in a transcript is a speaker, not only one at the start
// of a run with no other colon.

test('speakers in capitals after a sentence are not labels ("ARBOR: I was there. VEXLEY: You were not.")', async () => {
  await scriptNames('ARBOR: I was there. VEXLEY: You were not.', 'Vexley');
  await scriptNames('ARBOR: I was there. VEXLEY: You were not.', 'Arbor');
  await fieldLeaks('ARBOR: I was there. VEXLEY: You were not.', 'Vexley');
});

test('guard: labels in capitals before a value or another label still pass', async () => {
  for (const [boxed, T] of [
    ['DATE OF BIRTH: 01/02/1990', 'DateOfBirth'],
    ['NAME OF THE INSURED: Quinn Arbor', 'Insured'],
    ['NAME: Quinn Arbor DIAGNOSIS: flu', 'Diagnosis'],
    ['DIAGNOSIS: flu WITNESS: Quinn Arbor', 'Diagnosis'],
    ['DIAGNOSIS: flu WITNESS: Quinn Arbor', 'Witness'],
    ['Patient name: Quinn Arbor', 'Patient'],
    ['Address line 2: Elm Street', 'Address'],
  ])
    await clean(boxed, T);
});

test('many speakers in one covered run are read in under three seconds', async () => {
  const b = bytes({ visible: ['Form'], boxed: ['ARBOR: I was there. VEXLEY: you were not. '.repeat(400) + 'a'.repeat(40000) + ': x'], widgets: [{ T: 'f1' }] });
  const t = performance.now();
  await run(b);
  assert.ok(performance.now() - t < 3000);
});
