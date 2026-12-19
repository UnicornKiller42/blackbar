// Fixes from a fourth review: the label words of covered text and the
// reading of + and - before a slash in scripts. Each case was a leak the
// checks missed, a false leak they raised on an ordinary form, or a run
// that took seconds; the guards next to them hold what the third review got
// right.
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

// 1. The word before a colon is found in linear time.

test('a long run of letters before a colon is read in under a second', async () => {
  for (const n of [5000, 20000, 40000, 80000]) {
    const { r, ms } = await timed(bytes({ visible: ['Form'], boxed: ['Q' + 'a'.repeat(n) + '.: x'], widgets: [{ T: 'f1' }] }));
    assert.equal(statuses(r)['under-box'], 'leak');
    assert.ok(ms < 1000, `${n} letters took ${Math.round(ms)} ms`);
  }
});

test('a long run of letters with a word before a colon is read in under a second', async () => {
  for (const tail of ['.', ' x.', ' x']) {
    const { ms } = await timed(bytes({ visible: ['Form'], boxed: ['a'.repeat(80000) + tail + ': x'], widgets: [{ T: 'f1' }] }));
    assert.ok(ms < 1000, `${JSON.stringify(tail)} took ${Math.round(ms)} ms`);
  }
});

// 2. A slash after a + or - that is a sign, not part of ++ or --, starts a
// regular expression.

const scriptLeaks = async (js) => {
  const r = await outside({ visible: V, boxed: [NAME], widgets: [{ T: 'f1', JS: js }] });
  assert.equal(statuses(r).outside, 'leak');
  assert.ok(repeats(r, /Action script repeats hidden text/));
};

test('n++ + /re/ does not hide the string after it', () => scriptLeaks(`ok = n++ + /'/.test(s) ? 'Quinn Arbor' : 0;`));
test('a + +/re/ does not hide the string after it', () => scriptLeaks(`x = a + +/'/.lastIndex + 'Quinn Arbor';`));
test('a - -/re/ does not hide the string after it', () => scriptLeaks(`x = a - -/'/.lastIndex + 'Quinn Arbor';`));
test('a+++/re/ does not hide the string after it', () => scriptLeaks(`ok = n+++/'/.test(s) ? 'Quinn Arbor' : 0;`));

// Guards: the script cases the third review fixed.
for (const [k, js] of Object.entries({
  'a function before a slash': `function f(){} /'/.test(s) ? 'Quinn Arbor' : 0;`,
  'a++/b': `y = a++/b; app.alert("Quinn Arbor"); z = q / 3;`,
  "a++/'/": `y = a++/'/ ; app.alert("Quinn Arbor");`,
  'a + +/re/;': `y = a + +/'/.lastIndex; app.alert("Quinn Arbor");`,
  'a - -/re/;': `y = a - -/'/.lastIndex; app.alert("Quinn Arbor");`,
  'two divisions': `x = y / z /"q"/; app.alert("Quinn Arbor");`,
  'a template with a slash': 'app.alert(`${"a/b"} Quinn Arbor`);',
  'a template with a backtick string': 'app.alert(`${x ? "`" : ""} Quinn Arbor`);',
  'a template with a regular expression': 'app.alert(`${s.replace(/"/g, "")} Quinn Arbor`);',
  'a template with }/': 'v = `a ${ "}/" } b`; app.alert("Quinn Arbor");',
  'a template with }/${': 'v = `${a}/${b}`; x = /\'/; app.alert("Quinn Arbor");',
  'an escaped quote': `var s = 'it\\'s'; app.alert("Quinn Arbor");`,
  'an escaped backslash': `var s = "a\\\\"; app.alert("Quinn Arbor");`,
  'an escaped backslash before a quote': `var s = "a\\\\"; var t = 'Quinn Arbor';`,
  'a slash in a class': `var r = /[/]/; app.alert("Quinn Arbor");`,
  'quotes in a class': `var r = /[/'"]/; app.alert("Quinn Arbor");`,
  'a quote after a class': `var r = /[/]'/; app.alert("Quinn Arbor");`,
  'a division over lines': `x = a\n/ b / c; app.alert("Quinn Arbor");`,
  'a division before a line break': `x = a /\n b; app.alert("Quinn Arbor");`,
  'a regular expression over lines': `x = /'\n/; app.alert("Quinn Arbor");`,
  'an HTML comment': `<!-- don't\napp.alert("Quinn Arbor");`,
  'an HTML comment with a quote': `<!-- "x\napp.alert("Quinn Arbor"); -->`,
  'a regular expression after a block': `if (x) { y() } /'/.test(s); app.alert("Quinn Arbor");`,
  'a division after an object': `v = {a:1} /'/ 2; app.alert("Quinn Arbor");`,
  'a regular expression after a bracket': `if (x) /'/.test(s), app.alert("Quinn Arbor");`,
  'a division after obj.in': `v = o.in / 2; app.alert("Quinn Arbor"); k = 4 / 2;`,
  "obj.in /'/": `v = o.in /'/; app.alert("Quinn Arbor");`,
  'a regular expression after return': `return /'/.test(s) && app.alert("Quinn Arbor");`,
  'an open comment after': `app.alert("Quinn Arbor"); /* never closed`,
  'an open comment before': `/* never closed\napp.alert("Quinn Arbor");`,
  'a regular expression after one': `x = /a/ / /'/; app.alert("Quinn Arbor");`,
  'a regular expression after a comment': `x = a /* c */ /'/.test(s); app.alert("Quinn Arbor");`,
  'a regular expression after i++ and a line break': `i++\n/'/.test(s); app.alert("Quinn Arbor");`,
  'a regular expression after case': `switch(x){case 1: /'/.test(s); app.alert("Quinn Arbor");}`,
  'a division after a[0]': `x = a[0] /'/ 2; app.alert("Quinn Arbor");`,
  'an escaped slash': `x = /\\//; app.alert("Quinn Arbor");`,
  'a regular expression ending in a backslash': `x = /a\\/; app.alert("Quinn Arbor");`,
})) test(`guard: ${k} does not hide the string after it`, () => scriptLeaks(js));

// 3. Words in capitals before a colon are a label, unless they are a
// speaker before a sentence.

test('a label in capitals is a label ("WITNESS: Quinn Arbor")', () => clean('WITNESS: Quinn Arbor', 'Witness'));
test('a label in capitals is a label ("BENEFICIARY: Quinn Arbor")', () => clean('BENEFICIARY: Quinn Arbor', 'Beneficiary'));
test('a label in capitals is a label ("GUARDIAN: Quinn Arbor")', async () => {
  await clean('GUARDIAN: Quinn Arbor', 'guardian');
  await clean('GUARDIAN: Quinn Arbor', 'Guardian Name');
});
test('a label in capitals is a label ("PRICE: 40")', () => clean('PRICE: 40', 'Price'));
test('a label in capitals is a label ("DIAGNOSIS: flu")', () => clean('DIAGNOSIS: flu', 'Diagnosis'));
test('a label in capitals is a label ("EIN: 12-3456789")', () => clean('EIN: 12-3456789', 'EIN'));
test('a label in capitals is a label ("VIN: 1HGCM82633A004352")', () => clean('VIN: 1HGCM82633A004352', 'VIN'));

test('guard: a speaker in capitals before a sentence is not a label ("ARBOR: I was there")', async () => {
  await fieldLeaks('ARBOR: I was there', 'Arbor');
  const r = await labelCase('ARBOR: I was there', { JS: 'app.alert("Arbor");' });
  assert.ok(repeats(r, /Action script repeats hidden text/));
});

test('guard: labels that already passed still pass', async () => {
  for (const [boxed, T] of [
    ['NAME: Quinn Arbor', 'Name'],
    ['DATE OF BIRTH: 01/02/1990', 'DateOfBirth'],
    ['SSN: 123-45-6789', 'SSN'],
    ['EMPLOYER: Acme Corp', 'Employer'],
    ['Witness: Quinn Arbor', 'Witness'],
    ['Beneficiary: Quinn Arbor', 'Beneficiary'],
    ['Price: 40', 'Price'],
    ['Place of birth: Leipzig', 'placeOfBirth'],
    ['Diagnosis: flu', 'Diagnosis'],
    ['MRN: 4471923', 'MRN'],
    ['ID: 4471923', 'ID'],
    ['NHS: 485 777 3456', 'NHS'],
  ])
    await clean(boxed, T);
});

// 4. Two or three words before a colon are a label when one is a form label
// word.

test('a label of three words is a label ("Name of beneficiary: Quinn Arbor")', () => clean('Name of beneficiary: Quinn Arbor', 'beneficiary'));
test('a label of three words is a label ("Mother maiden name: Quinn")', () => clean('Mother maiden name: Quinn', 'mother'));

test('guard: a name before a colon is still not a label', async () => {
  let r = await labelCase('Dear Quinn Arbor:', { JS: 'app.alert("Dear Quinn Arbor");' });
  assert.ok(repeats(r, /Action script repeats hidden text/));
  r = await labelCase('Zeuge Quinn Arbor: anwesend', { JS: 'app.alert("Quinn Arbor");' });
  assert.ok(repeats(r, /Action script repeats hidden text/));
  r = await labelCase('Quinn Arbor: witness', { JS: 'app.alert("Quinn Arbor");' });
  assert.ok(repeats(r, /Action script repeats hidden text/));
  await fieldLeaks('Quinn Arbor: witness', 'QuinnArbor');
});

test('guard: a name after a form label word before a colon is not a label ("Signed Quinn Arbor:")', async () => {
  const r = await labelCase('Signed Quinn Arbor:', { JS: 'app.alert("Quinn Arbor");' });
  assert.ok(repeats(r, /Action script repeats hidden text/));
});

// 5. A colon is passed over only between digits.

test('a colon before digits is a label\'s ("Time:10:30 Quinn")', () => clean('Time:10:30 Quinn', 'time'));

test('guard: a colon in a time is still not a label\'s ("Met Quinn Arbor at 10:30")', async () => {
  const r = await labelCase('Met Quinn Arbor at 10:30', { JS: 'app.alert("Quinn Arbor");' });
  assert.ok(repeats(r, /Action script repeats hidden text/));
});
