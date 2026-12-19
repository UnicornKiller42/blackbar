// Fixes from an eighth review: titles, dashes and French quotes before a speaker or label in covered text.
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


// 1. An abbreviation that is not a title before a label: Friday after
// another weekday, francs or hours after a number, a revision, Drive in a
// street address. In WinAnsiEncoding \x96 is the en dash.

test('a weekday, a unit or a street before a label is not a title ("Mo – Fr Ansprechpartner:")', async () => {
  await clean('Sprechzeiten: Mo \x96 Fr Ansprechpartner: Quinn Arbor', 'Ansprechpartner');
  await clean('Sprechzeiten: Mo bis Fr Ansprechpartner: Quinn Arbor', 'Ansprechpartner');
  await clean('Betrag: 40 Fr. Zeuge: Quinn Arbor', 'Zeuge');
  await clean('Address: 12 Oak Dr. Witness: Quinn Arbor', 'Witness');
});

// 2. A dash that stands for an empty value does not end a sentence, so the
// label after it is not a speaker. \x97 is the em dash.

test('a dash for an empty value does not make the next label a speaker ("ALLERGIES: — REMARKS:")', async () => {
  await clean('ALLERGIES: \x97 REMARKS: patient was seen', 'Remarks');
  await clean('ALLERGIES: -- REMARKS: patient was seen', 'Remarks');
});

// 3. French closing quotes with a space inside (« … ») end a sentence.
// \xAB is « and \xBB is ».

test('a speaker after a French closing quote with a space is a speaker (« J\'étais là. » ARBOR:)', async () => {
  await scriptNames('VEXLEY: \xAB J\'\xE9tais l\xE0. \xBB ARBOR: Tu n\'\xE9tais pas l\xE0.', 'Arbor');
});

test('guard: titles and broken-off speech still count', async () => {
  await scriptNames('Q: Who answered? Mr. ARBOR: Yes.', 'Arbor');
  await fieldLeaks('Name: Quinn Dr. Vexley: present', 'Vexley');
  await scriptNames('VEXLEY: I was -- ARBOR: You were not.', 'Arbor');
  await scriptNames('VEXLEY: I was\x97 ARBOR: You were not.', 'Arbor');
});

test('a long run of digits before a title takes linear time', async () => {
  const { ms } = await timed(bytes({ visible: V, boxed: ['Name: ' + '1'.repeat(60000) + '- x Mr. ARBOR: Yes.'], widgets: [{ T: 'f1' }] }));
  assert.ok(ms < 3000, `${ms} ms`);
});
