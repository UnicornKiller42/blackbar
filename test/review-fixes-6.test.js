// Fixes from a sixth review: label words and speakers before a colon in covered text.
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

// 1. A label with no word of its own ("A:" in a Q/A transcript) does not
// make the word before it a label.

test('a name before "A:" in a Q/A transcript is not a label ("Q: Did you see Arbor? A: Yes.")', async () => {
  await scriptNames('Q: Did you see Arbor? A: Yes.', 'Arbor');
  await fieldLeaks('Q: Did you see Arbor? A: Yes.', 'Arbor');
});

// 2. A speaker after a quote or an ellipsis that ends a sentence is a speaker.

test('a speaker after a closing quote or an ellipsis is not a label', async () => {
  await scriptNames('VEXLEY: "I was there." ARBOR: You were not.', 'Arbor');
  // \x85 is the ellipsis in WinAnsiEncoding.
  await scriptNames('VEXLEY: I was there\x85 ARBOR: You were not.', 'Arbor');
});

// 3. An address after a label in capitals is a value, not a sentence, so the
// label is not taken for a speaker.

test('a label in capitals before an e-mail or web address is a label ("E-MAIL: quinn@arbor.com")', async () => {
  await clean('E-MAIL: quinn@arbor.com', 'E-Mail');
  await clean('WEBSITE: www.arbor-law.com', 'Website');
});

// 4. An abbreviated label with a dot before the colon is a label.

test('an abbreviated label with a dot is a label ("Geb.: 01.02.1990", "Name: Quinn Arbor Geb.: 1990")', async () => {
  await clean('Geb.: 01.02.1990', 'Geb');
  await clean('Name: Quinn Arbor Geb.: 1990', 'Geb');
});

test('guard: speakers and labels from earlier rounds still read the same', async () => {
  await scriptNames('ARBOR: I was there. VEXLEY: You were not.', 'Vexley');
  await clean('DIAGNOSIS: flu WITNESS: Quinn Arbor', 'Witness');
  await clean('NAME: Quinn Arbor DIAGNOSIS: flu', 'Diagnosis');
});
