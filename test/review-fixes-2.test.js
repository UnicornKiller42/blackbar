// Fixes from a second review of the checks that read scripts, form field
// names and tooltips, and fields with no widget. Each case was reported
// wrongly before, or took too long to read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
// JS }), listed in /AcroForm /Fields unless fields gives that array's
// text; more(pdf) may add objects. Returns the PDF and the object numbers.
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
    const extra = (w.TU ? ` /TU ${lit(w.TU)}` : '') + (w.JS ? ` /AA << /K << /S /JavaScript /JS ${lit(w.JS)} >> >>` : '');
    return pdf.add(`<< /Type /Annot /Subtype /Widget /FT /Tx /T ${lit(w.T)} /Rect [300 ${600 - i * 30} 450 ${620 - i * 30}] /F 4${extra} >>`);
  });
  const extra = more(pdf);
  const pg = pdf.add(
    `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R${annots.length ? ` /Annots [${annots.map((n) => `${n} 0 R`).join(' ')}]` : ''} >>`,
  );
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const list = fields ?? extra ?? (annots.length ? `[${annots.map((n) => `${n} 0 R`).join(' ')}]` : null);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R${list ? ` /AcroForm << /Fields ${list} >>` : ''} >>`);
  return { pdf, cat, pages };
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

// 1. A string left open with many backslashes does not take exponential
// time. Run in a child process, so a hang fails the test instead of
// blocking it.

test('a script with an unclosed string of 2000 backslashes is read quickly', () => {
  const code = `
    import * as pdfjs from ${JSON.stringify(new URL('../vendor/pdfjs/pdf.min.mjs', import.meta.url).href)};
    import { audit } from ${JSON.stringify(new URL('../src/audit.js', import.meta.url).href)};
    import { Pdf, text, textWidth } from ${JSON.stringify(new URL('../scripts/make-samples.mjs', import.meta.url).href)};
    const lit = (s) => '(' + s.replace(/[()\\\\]/g, '\\\\$&') + ')';
    const pdf = new Pdf();
    const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const s = 'Quinn Arbor';
    const content = text(72, 700, 12, 'Applicant form') + text(72, 680, 12, s) + '0 g 70 676 ' + (textWidth(s, 12) + 4) + ' 15 re f';
    const c = pdf.add('<< /Length ' + content.length + ' >>\\nstream\\n' + content + '\\nendstream');
    const js = 'app.alert("Quinn' + '\\\\'.repeat(2000);
    const w = pdf.add('<< /Type /Annot /Subtype /Widget /FT /Tx /T (f1) /Rect [300 600 450 620] /F 4 /AA << /K << /S /JavaScript /JS ' + lit(js) + ' >> >> >>');
    const pg = pdf.add('<< /Type /Page /Parent 5 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ' + font + ' 0 R >> >> /Contents ' + c + ' 0 R /Annots [' + w + ' 0 R] >>');
    pdf.add('<< /Type /Pages /Kids [' + pg + ' 0 R] /Count 1 >>');
    const cat = pdf.add('<< /Type /Catalog /Pages 5 0 R /AcroForm << /Fields [' + w + ' 0 R] >> >>');
    const t = performance.now();
    const r = await audit(pdf.bytes('/Root ' + cat + ' 0 R'), { pdfjs });
    console.log(JSON.stringify({ ms: performance.now() - t, outside: r.checks.find((c) => c.id === 'outside').status }));
  `;
  const p = spawnSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 30000, encoding: 'utf8' });
  assert.equal(p.signal, null, 'the audit did not finish within 30 s');
  const out = JSON.parse(p.stdout.trim().split('\n').pop());
  assert.ok(out.ms < 5000, `took ${Math.round(out.ms)} ms`);
  assert.equal(out.outside, 'leak');
});

// 2. Scripts are read for their string literals with comments left out,
// and template literals are read too.

const scriptCase = (js) => outside({ visible: ['Applicant form, keep the total and date in mind'], boxed: [NAME], widgets: [{ T: 'f1', JS: js }] });

test('an apostrophe in a line comment does not hide a name in a later string', async () => {
  const r = await scriptCase("// don't change this\nvar a = 'x';\napp.alert('Welcome Quinn Arbor');");
  assert.equal(statuses(r).outside, 'leak');
  assert.match(of(r, 'outside')[0].title, /Action script repeats hidden text/);
});

test('an apostrophe in a line comment does not make a variable name a string', async () => {
  const r = await scriptCase("// it's the applicant\nvar quinn = 1; app.alert('ok');");
  assert.equal(statuses(r).outside, 'pass');
});

test('a block comment is left out too', async () => {
  const r = await scriptCase("/* it's the applicant */ var quinn = 1; app.alert('ok');");
  assert.equal(statuses(r).outside, 'pass');
});

test('a name in a template literal is read', async () => {
  const r = await scriptCase('app.alert(`Welcome Quinn Arbor`);');
  assert.equal(statuses(r).outside, 'leak');
});

test('an apostrophe in a regular expression does not hide a name in a later string', async () => {
  const r = await scriptCase("var re = /'/; app.alert('Quinn Arbor');");
  assert.equal(statuses(r).outside, 'leak');
});

test('a name in a string with // inside it is read', async () => {
  const r = await scriptCase('app.launchURL("https://example.org/"); app.alert("Quinn Arbor");');
  assert.equal(statuses(r).outside, 'leak');
});

// 3. Ordinary forms whose labels are covered with their values.

test('a boxed "Social Security: ..." line with a field named SocialSecurity raises nothing outside the page', async () => {
  const r = await outside({ boxed: ['Social Security: 123-45-6789'], widgets: [{ T: 'SocialSecurity' }] });
  assert.equal(statuses(r).outside, 'pass');
});

test('a boxed "Passport 99887766" with a field named Passport raises nothing outside the page', async () => {
  const r = await outside({ boxed: ['Passport 99887766'], widgets: [{ T: 'Passport' }] });
  assert.equal(statuses(r).outside, 'pass');
});

test('a boxed "Spouse: Quinn Arbor" with a field spouseName, tooltip Spouse raises nothing outside the page', async () => {
  const r = await outside({ boxed: ['Spouse: Quinn Arbor'], widgets: [{ T: 'spouseName', TU: 'Spouse' }] });
  assert.equal(statuses(r).outside, 'pass');
});

test('a calculate script that looks up getField("Insurance") does not repeat a boxed "Insurance: 4400"', async () => {
  const r = await outside({ boxed: ['Insurance: 4400'], widgets: [{ T: 'x1', JS: 'event.value = this.getField("Insurance").value * 2;' }] });
  assert.equal(statuses(r).outside, 'pass');
});

test('a word before a colon in the covered text is a label even when it is not a known one', async () => {
  const r = await outside({ boxed: ['Beneficiary: Quinn Arbor'], widgets: [{ T: 'Beneficiary' }] });
  assert.equal(statuses(r).outside, 'pass');
});

// 4. Surnames that are label words too still count.

test('a boxed surname Price that a script repeats is a leak', async () => {
  const r = await outside({ visible: ['Applicant: Mr.'], boxed: ['Price'], widgets: [{ T: 'applicant', JS: 'app.alert("Price");' }] });
  assert.equal(statuses(r).outside, 'leak');
  assert.match(of(r, 'outside')[0].title, /Action script repeats hidden text/);
});

test('a boxed surname Day that a field is named after is a leak', async () => {
  const r = await outside({ visible: ['Witness statement by Doris'], boxed: ['Day'], widgets: [{ T: 'Day' }] });
  assert.equal(statuses(r).outside, 'leak');
  assert.match(of(r, 'outside')[0].title, /Form field name repeats hidden text/);
});

test('a boxed "Day: 12" with a field named Day raises nothing outside the page', async () => {
  const r = await outside({ boxed: ['Day: 12'], widgets: [{ T: 'Day' }] });
  assert.equal(statuses(r).outside, 'pass');
});

test('a boxed Day with a field named dayOfBirth raises nothing outside the page', async () => {
  const r = await outside({ boxed: ['Day 12'], widgets: [{ T: 'dayOfBirth' }] });
  assert.equal(statuses(r).outside, 'pass');
});

test('a name after a label in the covered text still counts', async () => {
  const r = await outside({ boxed: ['Spouse: Quinn Arbor'], widgets: [{ T: 'f1', JS: 'app.alert("Quinn Arbor");' }] });
  assert.equal(statuses(r).outside, 'leak');
});

// 5-7. Fields with no widget, read from the raw file.

const bareField = `<< /FT /Tx /T (notes) /V ${lit(NAME)} >>`;

test('after an incremental save with a new catalog, the form of the catalog the file opens with is read', async () => {
  const { pdf, cat, pages } = build({ boxed: [NAME], fields: '[]' });
  pdf.newRevision();
  const f = pdf.add(bareField);
  const cat2 = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R /AcroForm << /Fields [${f} 0 R] >> >>`);
  assert.equal(String(cat).length, String(cat2).length);
  // The first revision's trailer names its own catalog, the second's the new one.
  const s = latin1(pdf.bytes(`/Root ${cat2} 0 R`)).replace(`/Root ${cat2} 0 R`, `/Root ${cat} 0 R`);
  const r = await run(bytesOf(s));
  assert.equal(statuses(r).outside, 'leak');
  assert.ok(of(r, 'outside').some((x) => /Form field value repeats hidden text/.test(x.title)));
});

test('the form of a catalog no longer in use is still read: its values are in the file', async () => {
  const { pdf, cat, pages } = build({ boxed: [NAME], more: (p) => `[${p.add(bareField)} 0 R]` });
  pdf.newRevision();
  const cat2 = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  const s = latin1(pdf.bytes(`/Root ${cat2} 0 R`)).replace(`/Root ${cat2} 0 R`, `/Root ${cat} 0 R`);
  const r = await run(bytesOf(s));
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.equal(statuses(r).outside, 'leak');
  assert.ok(of(r, 'outside').some((x) => /Form field value repeats hidden text/.test(x.title)));
});

test('a field after 300 others in /AcroForm /Fields is read', async () => {
  const r = await outside({
    boxed: [NAME],
    more: (pdf) => {
      const nums = [];
      for (let i = 0; i < 300; i++) nums.push(pdf.add(`<< /FT /Btn /T (cb${i}) >>`));
      nums.push(pdf.add(bareField));
      return `[${nums.map((n) => `${n} 0 R`).join(' ')}]`;
    },
  });
  assert.equal(statuses(r).outside, 'leak');
});

test('a field after 300 others in a parent field\'s /Kids is read', async () => {
  const r = await outside({
    boxed: [NAME],
    more: (pdf) => {
      const parent = pdf.reserve();
      const kids = [];
      for (let i = 0; i < 300; i++) kids.push(pdf.add(`<< /Parent ${parent} 0 R /T (k${i}) >>`));
      kids.push(pdf.add(`<< /Parent ${parent} 0 R /T (notes) /V ${lit(NAME)} >>`));
      pdf.set(parent, `<< /FT /Tx /T (group) /Kids [${kids.map((n) => `${n} 0 R`).join(' ')}] >>`);
      return `[${parent} 0 R]`;
    },
  });
  assert.equal(statuses(r).outside, 'leak');
});

test('a field in a /Kids cycle does not count as shown', async () => {
  const r = await outside({
    boxed: [NAME],
    more: (pdf) => {
      const a = pdf.reserve();
      const b = pdf.reserve();
      pdf.set(a, `<< /FT /Tx /T (a) /Kids [${b} 0 R] >>`);
      pdf.set(b, `<< /T (b) /Parent ${a} 0 R /Kids [${a} 0 R] /V ${lit(NAME)} >>`);
      return `[${a} 0 R]`;
    },
  });
  assert.equal(statuses(r).outside, 'leak');
});
