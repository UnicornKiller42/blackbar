// Fixes from a tenth review: inline tags in a rich-text value, /Next by
// reference to an array, and an open action script read twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);
const lit = (s) => `(${s.replace(/[()\\]/g, '\\$&')})`;

const NAME = 'Quinn Arbor';
const WIDGET = '/Type /Annot /Subtype /Widget /Rect [300 600 450 620] /F 4';

// One page reading "Applicant" above NAME under a black box. build(pdf, pg)
// may add objects and return { annots, cat }.
function onePage(build = () => ({})) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const content = `${text(72, 720, 12, 'Applicant')}\n${text(72, 700, 12, NAME)}\n0 g 70 696 ${textWidth(NAME, 12) + 4} 15 re f`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pages = pdf.reserve();
  const pg = pdf.reserve();
  const x = build(pdf, pg) || {};
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R${x.annots ? ` /Annots [${x.annots}]` : ''} >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R${x.cat ?? ''} >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}
const form = (...fields) => ` /AcroForm << /Fields [${fields.map((f) => `${f} 0 R`).join(' ')}] >>`;
const outsideLeaks = async (bytes, title) => {
  const r = await run(bytes);
  assert.equal(statuses(r)['under-box'], 'leak');
  return of(r, 'outside').filter((x) => x.severity === 'leak' && title.test(x.title));
};

test('an inline tag inside a word of a rich-text value does not split the word', async () => {
  const field = (v) =>
    onePage((pdf) => {
      const w = pdf.add(`<< ${WIDGET} /FT /Tx /T (x) /V ${lit(v)} /RV ${lit(`<body><p><b>Q</b>uinn <span style="x">Ar</span>bor</p></body>`)} >>`);
      return { annots: `${w} 0 R`, cat: form(w) };
    });
  // A value of its own: the rich text is read with its words whole.
  const f = await outsideLeaks(field('n/a'), /^Form field value repeats hidden text/);
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, NAME);
  // The same words as /V: reported once, not again as "Q uinn Ar bor".
  const g = await outsideLeaks(field(NAME), /^Form field value repeats hidden text/);
  assert.deepEqual(g.map((x) => x.recovered), [NAME]);
});

test('a /Next that names an array by reference is followed', async () => {
  const f = await outsideLeaks(
    onePage((pdf) => {
      const next = pdf.add(`[<< /S /JavaScript /JS ${lit(`app.alert("${NAME}");`)} >>]`);
      return { annots: `${pdf.add(`<< /Type /Annot /Subtype /Link /Rect [72 600 200 620] /A << /S /URI /URI (https://example.org/) /Next ${next} 0 R >> >>`)} 0 R` };
    }),
    /^Action script repeats hidden text/,
  );
  assert.equal(f.length, 1);
});

test("the open action's own script is not read a second time from the raw file", async () => {
  // pdf.js gives the first script with its NUL taken out; the raw reading
  // gave it again with the NUL, and the script after /Next once.
  const f = await outsideLeaks(
    onePage(() => ({ cat: ` /OpenAction << /S /JavaScript /JS (app.alert\\("${NAME}"\\);\\000) /Next << /S /JavaScript /JS ${lit(`var w = "${NAME}";`)} >> >>` })),
    /^Document script repeats hidden text/,
  );
  assert.equal(f.length, 2);
});
