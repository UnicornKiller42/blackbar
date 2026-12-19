// Fixes from a ninth review: escapes and + in script strings, the tooltip of
// a parent field, the name, tooltip and scripts of a field with no widget
// on a page, rich-text values (/RV), actions after /Next, and a field walk
// that a shared /Kids or /Fields array made quadratic.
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
// may add objects and return { annots, cat }: the page's /Annots entries
// and more catalog entries.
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
const openScript = (js) => onePage(() => ({ cat: ` /OpenAction << /S /JavaScript /JS ${lit(js)} >>` }));

const leaks = async (bytes, title) => {
  const r = await run(bytes);
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.equal(statuses(r).outside, 'leak');
  const f = of(r, 'outside').filter((x) => x.severity === 'leak' && title.test(x.title));
  assert.equal(f.length, 1);
  return f[0];
};
const passes = async (bytes) => {
  const r = await run(bytes);
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.equal(statuses(r).outside, 'pass');
};

// 1. Script strings are read with their escapes, joined where + joins them.

test('a script string that spells the name with escapes is a leak', async () => {
  for (const js of [
    'app.alert("\\x51uinn \\x41rbor");',
    'app.alert("\\u0051uinn \\u0041rbor");',
    "app.alert('\\u{51}uinn \\u{41}rbor');",
    'app.alert("\\121uinn \\101rbor");',
  ]) await leaks(openScript(js), /^Document script repeats hidden text/);
});

test('a name split into strings joined with + is a leak', () => leaks(openScript('app.alert("Qu" + "inn " +\n "Ar"+"bor");'), /^Document script repeats hidden text/));

test('a string continued over a line break does not hide a later string', async () => {
  await leaks(openScript('var a = "first\\\nsecond"; app.alert("Quinn Arbor");'), /^Document script repeats hidden text/);
  await leaks(openScript('var a = "first\\\r\nsecond"; app.alert("Quinn Arbor");'), /^Document script repeats hidden text/);
});

test('guard: escapes and joins that spell no hidden word raise nothing', async () => {
  await passes(openScript('app.alert("\\x52owan" + " Pell"); this.getField("Quinn Arbor").value = 1;'));
});

// 2. Form fields read from the raw file.

test('a tooltip on the parent field of a widget on the page is a leak', () =>
  leaks(
    onePage((pdf, pg) => {
      const parent = pdf.reserve();
      const kid = pdf.add(`<< ${WIDGET} /P ${pg} 0 R /Parent ${parent} 0 R >>`);
      pdf.set(parent, `<< /FT /Tx /T (applicant) /TU ${lit(NAME)} /Kids [${kid} 0 R] >>`);
      return { annots: `${kid} 0 R`, cat: form(parent) };
    }),
    /^Form field tooltip repeats hidden text/,
  ));

test('the name, tooltip and script of a field with no widget on a page are leaks', async () => {
  const bare = (extra, name = 'notes') => onePage((pdf) => ({ cat: form(pdf.add(`<< /FT /Tx /T (${name}) ${extra} >>`)) }));
  await leaks(bare('', 'QuinnArbor'), /^Form field name repeats hidden text/);
  await leaks(bare(`/TU ${lit(NAME)}`), /^Form field tooltip repeats hidden text/);
  await leaks(bare(`/AA << /K << /S /JavaScript /JS ${lit(`event.value = "${NAME}";`)} >> >>`), /^Action script repeats hidden text/);
  // A widget left out of the page's /Annots: pdf.js gives only its value.
  await leaks(onePage((pdf) => ({ cat: form(pdf.add(`<< ${WIDGET} /FT /Tx /T (x) /TU ${lit(NAME)} >>`)) })), /^Form field tooltip repeats hidden text/);
});

test("a field's rich-text value (/RV) is a leak", async () => {
  const rv = lit(`<?xml version="1.0"?><body xmlns="http://www.w3.org/1999/xhtml"><p style="font-size:9pt">${NAME}</p></body>`);
  await leaks(onePage((pdf) => ({ cat: form(pdf.add(`<< /FT /Tx /T (x) /RV ${rv} >>`)) })), /^Form field value repeats hidden text/);
  const f = await leaks(
    onePage((pdf) => {
      const w = pdf.add(`<< ${WIDGET} /FT /Tx /T (x) /V (n/a) /RV ${rv} >>`);
      return { annots: `${w} 0 R`, cat: form(w) };
    }),
    /^Form field value repeats hidden text/,
  );
  assert.doesNotMatch(f.recovered, /xmlns|font-size|<p/);
});

test('guard: a rich-text value that says what /V says is not read twice', async () => {
  const r = await run(
    onePage((pdf) => {
      const w = pdf.add(`<< ${WIDGET} /FT /Tx /T (x) /V ${lit(NAME)} /RV ${lit(`<p>${NAME}</p>`)} >>`);
      return { annots: `${w} 0 R`, cat: form(w) };
    }),
  );
  const f = of(r, 'outside').filter((x) => /^Form field value/.test(x.title));
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, NAME);
});

// 3. Actions after /Next.

test("a script after /Next in a link's action or the open action is a leak", async () => {
  const js = `<< /S /JavaScript /JS ${lit(`app.alert("${NAME}");`)} >>`;
  await leaks(
    onePage((pdf) => ({ annots: `${pdf.add(`<< /Type /Annot /Subtype /Link /Rect [72 600 200 620] /A << /S /URI /URI (https://example.org/) /Next [${js}] >> >>`)} 0 R` })),
    /^Action script repeats hidden text/,
  );
  await leaks(onePage(() => ({ cat: ` /OpenAction << /S /GoTo /D [0 /Fit] /Next ${js} >>` })), /^Document script repeats hidden text/);
});

// 4. Arrays shared by reference are read once.

test('guard: fields and catalogs that share one array are read quickly', async () => {
  // An earlier catalog (not the one the file opens with, so pdf.js does
  // not read its form) whose 5000 fields share one /Kids array of 5000
  // entries, and 6000 catalogs sharing one form of 4000 fields.
  const kids = onePage((pdf) => {
    const arr = pdf.reserve();
    const fs = [];
    for (let i = 0; i < 5000; i++) fs.push(pdf.add(`<< /FT /Tx /Kids ${arr} 0 R >>`));
    pdf.set(arr, `[${Array(5000).fill(`${fs[0]} 0 R`).join(' ')}]`);
    pdf.add(`<< /Type /Catalog${form(...fs)} >>`);
    return {};
  });
  const cats = onePage((pdf) => {
    const fs = [];
    for (let i = 0; i < 4000; i++) fs.push(pdf.add(`<< /FT /Tx /T (f${i}) >>`));
    const shared = pdf.add(`<< /Fields [${fs.map((f) => `${f} 0 R`).join(' ')}] >>`);
    for (let i = 0; i < 6000; i++) pdf.add(`<< /Type /Catalog /AcroForm ${shared} 0 R >>`);
    return {};
  });
  for (const b of [kids, cats]) {
    const t = performance.now();
    await run(b);
    assert.ok(performance.now() - t < 2500, `${Math.round(performance.now() - t)} ms`);
  }
});
