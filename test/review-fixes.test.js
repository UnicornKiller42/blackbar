// Fixes from a review of the checks that read scripts, form field
// tooltips and names, link descriptions and annotations in switched-off
// layers. Each case was reported wrongly before.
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

// One page with the visible lines, and the hidden line (if any) under a
// black box. annots: annotation dicts, written as objects of their own,
// where PG stands for the page; fields lists them in /AcroForm. catalog
// and page: more entries for those dicts.
function doc({ visible = ['Applicant form'], hidden = null, annots = [], fields = false, catalog = '', page = '', outline = null }) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  let content = visible.map((s, i) => text(72, 740 - i * 16, 12, s)).join('\n');
  if (hidden) content += `\n${text(72, 400, 12, hidden)}\n0 g 70 396 ${textWidth(hidden, 12) + 4} 15 re f`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.next + 1;
  const first = pagesNum + 1;
  const ids = annots.map((_, i) => first + i);
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${ids.map((n) => `${n} 0 R`).join(' ')}]${page} >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  for (const a of annots) pdf.add(a.replace(/\bPG\b/g, `${pg} 0 R`));
  let outlines = '';
  if (outline) {
    const o = pdf.next;
    pdf.add(`<< /Type /Outlines /First ${o + 1} 0 R /Last ${o + 1} 0 R /Count 1 >>`);
    pdf.add(`<< /Title ${lit(outline)} /Parent ${o} 0 R /Dest [${pg} 0 R /XYZ 0 0 0] >>`);
    outlines = ` /Outlines ${o} 0 R`;
  }
  const form = fields ? ` /AcroForm << /Fields [${ids.map((n) => `${n} 0 R`).join(' ')}] >>` : '';
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R${form}${outlines} ${catalog} >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}
const docScript = (code) => `/Names << /JavaScript << /Names [(init) << /S /JavaScript /JS ${lit(code)} >>] >> >>`;
const pageScript = (code) => ` /AA << /O << /S /JavaScript /JS ${lit(code)} >> >>`;
const widget = (extra) => `<< /Type /Annot /Subtype /Widget /FT /Tx /Rect [300 600 450 620] /P PG /F 4 ${extra} >>`;

// (a) Scripts are read by their string literals only, not their code.

test('a document script using new Date() does not repeat a hidden date of birth', async () => {
  const r = await run(doc({ hidden: 'Date of birth 12 March 1980', catalog: docScript('var d = new Date(); this.getField("today").value = util.printd("dd.mm.yyyy", d);') }));
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.equal(statuses(r).outside, 'pass');
});

test('a script with a variable named total does not repeat a hidden total', async () => {
  const code = 'function sum() { var total = 0; return total; }';
  const docs = await run(doc({ visible: ['Invoice'], hidden: 'Total amount 4500', catalog: docScript(code) }));
  assert.equal(statuses(docs).outside, 'pass');
  const page = await run(doc({ visible: ['Invoice'], hidden: 'Total amount 4500', page: pageScript(code) }));
  assert.equal(statuses(page).outside, 'pass');
});

test('a long script shows the part that names the hidden person', async () => {
  const filler = Array.from({ length: 40 }, (_, i) => `var step${i} = compute(${i});`).join(' ');
  const r = await run(doc({ hidden: NAME, catalog: docScript(`${filler} app.alert("Welcome back, ${NAME}");`) }));
  const f = of(r, 'outside');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.match(f[0].recovered, /^init: …/);
  assert.match(f[0].recovered, /Welcome back, Quinn Arbor/);
  assert.ok(f[0].recovered.length <= 'init: '.length + 300);
});

// (b) Tooltips, field names and scripts do not use up the strings the
// other sources are read within.

test('thousands of field tooltips do not hide a bookmark that names the boxed person', async () => {
  const n = 5200;
  const annots = Array.from({ length: n }, (_, i) => `<< /Type /Annot /Subtype /Widget /FT /Tx /T (f${i}) /TU (Enter line ${i} of section ${i % 7}) /Rect [10 10 20 20] /P PG /F 4 >>`);
  const r = await run(doc({ visible: ['Applicant'], hidden: NAME, annots, fields: true, outline: `File of ${NAME}` }));
  const f = of(r, 'outside');
  assert.ok(f.some((x) => x.severity === 'leak' && x.title === 'Bookmark title repeats hidden text on page 1'), f.map((x) => x.title).join(' | '));
});

// (c) A label word in a tooltip, field name or script is not a hidden word.

test('a tooltip or field name that is only a label does not repeat the hidden line', async () => {
  const tip = await run(doc({ visible: ['Form'], hidden: 'Name Jonah Pell', fields: true, annots: [widget('/T (f1) /TU (Name)')] }));
  assert.equal(statuses(tip)['under-box'], 'leak');
  assert.equal(statuses(tip).outside, 'pass');
  const name = await run(doc({ visible: ['Form'], hidden: 'Date of birth 12 March 1980', fields: true, annots: [widget('/T (date)')] }));
  assert.equal(statuses(name).outside, 'pass');
  const script = await run(doc({ visible: ['Form'], hidden: 'Name Jonah Pell', page: pageScript('this.getField("Name").setFocus();') }));
  assert.equal(statuses(script).outside, 'pass');
  // A tooltip with the person's name in it is still a leak.
  const leak = of(await run(doc({ visible: ['Form'], hidden: 'Name Jonah Pell', fields: true, annots: [widget('/T (f1) /TU (Name: Jonah Pell)')] })), 'outside');
  assert.equal(leak.length, 1);
  assert.equal(leak[0].title, 'Form field tooltip repeats hidden text on page 1');
  assert.match(leak[0].detail, /"jonah", "pell"/);
});

// (d) A link description that is the link's own address.

const link = (contents, uri) => `<< /Type /Annot /Subtype /Link /Rect [72 736 200 752] /Border [0 0 0] /Contents ${lit(contents)} /A << /S /URI /URI ${lit(uri)} >> >>`;

test('a link described by its own address raises nothing new', async () => {
  const site = await run(doc({ visible: ['Visit our website'], annots: [link('https://www.example.org/', 'https://www.example.org/')] }));
  assert.equal(statuses(site).outside, 'pass');
  const bare = await run(doc({ visible: ['Visit our website'], annots: [link('www.example.org', 'https://www.example.org/')] }));
  assert.equal(statuses(bare).outside, 'pass');
  // An address with a path is read once, as the link's address.
  const path = of(await run(doc({ visible: ['See the annual report'], annots: [link('https://example.org/annual-report-2023', 'https://example.org/annual-report-2023')] })), 'outside');
  assert.equal(path.length, 1);
  assert.equal(path[0].title, 'Link address on page 1 with words not printed on any page');
  assert.equal(path[0].recovered, 'https://example.org/annual-report-2023');
  // A description in words of its own is still a warning.
  const words = of(await run(doc({ visible: ['See the annual report'], annots: [`<< /Type /Annot /Subtype /Link /Rect [72 736 200 752] /Contents (Link to page 3) /Dest [0 /XYZ 0 0 0] >>`] })), 'outside');
  assert.equal(words.length, 1);
  assert.equal(words[0].severity, 'warn');
  assert.equal(words[0].title, 'Link description on page 1 with words not printed on any page');
});

// (e) A stamp or text box that draws nothing, in a switched-off layer.

function layered(annot, { on = false } = {}) {
  const pdf = new Pdf();
  const w = textWidth(NAME, 12);
  const rect = `[70 696 ${74 + w} 711]`;
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const layer = pdf.add('<< /Type /OCG /Name (Review) >>');
  const ocmd = pdf.add(`<< /Type /OCMD /OCGs ${layer} 0 R /P /AllOn >>`);
  const content = text(72, 700, 12, NAME);
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const annots = annot({ rect, layer, ocmd, pdf });
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${annots}] >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R /OCProperties << /OCGs [${layer} 0 R] /D << ${on ? '/ON' : '/OFF'} [${layer} 0 R] >> >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('a black stamp or text box with no appearance in a switched-off layer is not a cover', async () => {
  const stamp = ({ rect, layer }) => `<< /Type /Annot /Subtype /Stamp /Rect ${rect} /F 4 /C [0 0 0] /OC ${layer} 0 R >>`;
  assert.equal(statuses(await run(layered(stamp))).unapplied, 'pass');
  const own = (o) => `${o.pdf.add(stamp(o))} 0 R`; // as an object of its own
  assert.equal(statuses(await run(layered(own))).unapplied, 'pass');
  const freeText = ({ rect, layer }) => `<< /Type /Annot /Subtype /FreeText /Rect ${rect} /F 4 /C [0 0 0] /DA (0 g /Helv 12 Tf) /Contents (x) /OC ${layer} 0 R >>`;
  assert.equal(statuses(await run(layered(freeText))).unapplied, 'pass');
  const viaOcmd = ({ rect, ocmd }) => `<< /Type /Annot /Subtype /Stamp /Rect ${rect} /F 4 /C [0 0 0] /OC ${ocmd} 0 R >>`;
  assert.equal(statuses(await run(layered(viaOcmd))).unapplied, 'pass');
  // In a layer that is on, it is reported by its colour as before.
  for (const a of [stamp, own]) {
    const on = of(await run(layered(a, { on: true })), 'unapplied');
    assert.equal(on.length, 1);
    assert.equal(on[0].title, 'Black stamp annotation over text on page 1');
  }
});
