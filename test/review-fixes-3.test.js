// Fixes from a third review of the checks that read scripts, the label
// words of covered text, and fields with no widget. Each case was a leak
// the checks missed after the second review; the guards next to them hold
// what that review got right.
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

// 1. A slash is taken for the start of a regular expression only where one
// can start, and only when it closes on the same line.

const scriptCase = (js) => outside({ visible: ['Applicant form, keep the total and date in mind'], boxed: [NAME], widgets: [{ T: 'f1', JS: js }] });
const scriptLeaks = async (js) => {
  const r = await scriptCase(js);
  assert.equal(statuses(r).outside, 'leak');
  assert.ok(repeats(r, /Action script repeats hidden text/));
};

test('a division after i++ does not hide a name in a later string', () => scriptLeaks('var y = i++ / 2; app.alert("Quinn Arbor"); var z = q / 3;'));

test('a division after i-- does not hide a name in a later string', () => scriptLeaks('var y = i-- / 2; app.alert("Quinn Arbor"); var z = q / 3;'));

test('a division after a property named like a keyword (obj.in) does not hide a name', () => scriptLeaks('v = obj.in / 2; app.alert("Quinn Arbor"); k = 4 / 2;'));

test('a division after } does not hide a name in a later string', () => scriptLeaks('var o = {a:1}; if (o) { r = 1 } /2; app.alert("Quinn Arbor"); w = 1/2;'));

test('a slash that never closes on its line divides', () => scriptLeaks('x = (/ 2); app.alert("Quinn Arbor");'));

test('a /* comment that is never closed ends at the line break', () => scriptLeaks("/* never closed\napp.alert('Quinn Arbor');"));

// Guards: what was read right before.

test('guard: a name after plain divisions is read', async () => {
  await scriptLeaks('x = a / 2; app.alert("Quinn Arbor") / 3;');
  await scriptLeaks('x = a / b / c; app.alert("Quinn Arbor");');
});

test('guard: a regular expression with a quote in it is still left out', async () => {
  await scriptLeaks("var re = /\"/g; app.alert('Quinn Arbor');");
  await scriptLeaks('if (x) /a/.test(y); app.alert("Quinn Arbor");');
});

test('guard: a regular expression after } with a quote in it does not hide a name', () => scriptLeaks('if (x) { y = 1 } /"/.test(s); app.alert("Quinn Arbor");'));

test('guard: return /re/ is still a regular expression', async () => {
  const r = await scriptCase("function f(s) { return /'/.test(s); } var quinn = 1; app.alert('ok');");
  assert.equal(statuses(r).outside, 'pass');
});

test('guard: an apostrophe in an unclosed /* comment does not start a string', async () => {
  const r = await scriptCase("/* it's the applicant\nvar quinn = 1; app.alert('ok');");
  assert.equal(statuses(r).outside, 'pass');
});

test('guard: the other script cases of the review are read as before', async () => {
  for (const js of [
    'app.alert("say \\"hi\\" Quinn Arbor");',
    "var u = '//'; app.alert('Quinn Arbor');",
    "var u = '*/'; /* c */ app.alert('Quinn Arbor');",
    "app.alert('Quinn Arbor'); /* never closed",
    'var s = "a\\\r\nb"; app.alert("Quinn Arbor");',
    'app.alert(`x ${"y"} Quinn Arbor`);',
    'this.getField("name").value = "Quinn Arbor";',
  ]) await scriptLeaks(js);
  const r = await scriptCase('this.getField("Quinn Arbor").value = 1;');
  assert.equal(statuses(r).outside, 'pass');
});

test('scripts full of slashes, braces and open comments are read, and quickly', async () => {
  for (const js of [
    'x = (' + '(/[/'.repeat(50000) + '\napp.alert("Quinn Arbor");',
    '} /'.repeat(60000) + '\napp.alert("Quinn Arbor");',
    '/*\n'.repeat(60000) + 'app.alert("Quinn Arbor");',
    ('x = a / b / c; y = i++ / 2; // c\n/* z */ s = "q\\"r"; re = /a\\/b/g;\n').repeat(20000) + 'app.alert("Quinn Arbor");',
  ]) {
    const { r, ms } = await timed(bytes({ boxed: [NAME], widgets: [{ T: 'f', JS: js }] }));
    assert.ok(ms < 10000, `took ${Math.round(ms)} ms`);
    assert.equal(statuses(r).outside, 'leak');
  }
  // `(//` starts a line comment, as in JavaScript.
  const { ms } = await timed(bytes({ boxed: [NAME], widgets: [{ T: 'f', JS: 'x = (' + '/'.repeat(200000) + 'app.alert("Quinn Arbor");' }] }));
  assert.ok(ms < 10000, `took ${Math.round(ms)} ms`);
});

test('guard: 5000 fields with scripts are read quickly', async () => {
  const w = [];
  for (let i = 0; i < 5000; i++) w.push({ T: 'f' + i, V: 'v' + i, JS: 'var a = b / 2; event.value = c++ / 3;' });
  w.push({ T: 'last', JS: 'app.alert("Quinn Arbor");' });
  const { ms } = await timed(bytes({ boxed: [NAME], widgets: w }));
  assert.ok(ms < 20000, `took ${Math.round(ms)} ms`);
});

// 2. Only a single word directly before a colon is a label.

const labelCase = async (boxed, widget) => {
  const r = await outside({ visible: ['Applicant form, keep the total and date in mind'], boxed: [boxed], widgets: [{ T: 'f1', ...widget }] });
  return r;
};

test('a name before a colon is not a label ("Quinn Arbor: witness")', async () => {
  let r = await labelCase('Quinn Arbor: witness', { JS: 'app.alert("Quinn Arbor");' });
  assert.ok(repeats(r, /Action script repeats hidden text/));
  r = await labelCase('Quinn Arbor: witness', { T: 'QuinnArbor' });
  assert.ok(repeats(r, /Form field name repeats hidden text/));
});

test('a name after a greeting before a colon is not a label ("Dear Quinn Arbor:")', async () => {
  const r = await labelCase('Dear Quinn Arbor:', { JS: 'app.alert("Dear Quinn Arbor");' });
  assert.ok(repeats(r, /Action script repeats hidden text/));
});

test('a colon in a time is not a label\'s ("Met Quinn Arbor at 10:30")', async () => {
  const r = await labelCase('Met Quinn Arbor at 10:30', { JS: 'app.alert("Quinn Arbor");' });
  assert.ok(repeats(r, /Action script repeats hidden text/));
});

test('a name after a label word before a colon is not a label ("Zeuge Quinn Arbor: anwesend")', async () => {
  const r = await labelCase('Zeuge Quinn Arbor: anwesend', { JS: 'app.alert("Quinn Arbor");' });
  assert.ok(repeats(r, /Action script repeats hidden text/));
});

test('a speaker in capitals before a colon is not a label ("ARBOR: I was there")', async () => {
  const r = await labelCase('ARBOR: I was there', { JS: 'app.alert("Arbor");' });
  assert.ok(repeats(r, /Action script repeats hidden text/));
});

test('guard: the name after a single-word label still counts ("Ehefrau: Quinn Arbor")', async () => {
  const r = await labelCase('Ehefrau: Quinn Arbor', { JS: 'app.alert("Quinn Arbor");' });
  assert.ok(repeats(r, /Action script repeats hidden text/));
  const n = await labelCase('Name: Quinn Arbor', { JS: 'app.alert("Quinn Arbor");' });
  assert.ok(repeats(n, /Action script repeats hidden text/));
});

test('guard: a single-word label before a colon is still a label', async () => {
  let r = await labelCase('Ehefrau: Quinn Arbor', { JS: 'app.alert("Ehefrau");' });
  assert.equal(statuses(r).outside, 'pass');
  r = await labelCase('Price: 40', { JS: 'app.alert("Price");' });
  assert.equal(statuses(r).outside, 'pass');
});

test('guard: a surname that is a label word still counts where it is not a label', async () => {
  let r = await labelCase('Witness Price', { JS: 'app.alert("Price");' });
  assert.ok(repeats(r, /Action script repeats hidden text/));
  r = await labelCase('Witness Price', { T: 'Price' });
  assert.ok(repeats(r, /Form field name repeats hidden text/));
  r = await labelCase('Witness Price', { T: 'priceTotal' });
  assert.equal(statuses(r).outside, 'pass');
  r = await labelCase('Doris Day', { T: 'dayOfBirth' });
  assert.equal(statuses(r).outside, 'pass');
});

// 3. Fields with no widget are read from every catalog in the file, and a
// /Root that names no catalog is passed over.

const bareField = `<< /FT /Tx /T (notes) /V ${lit(NAME)} >>`;
const fieldValueLeaks = (r) => {
  assert.equal(statuses(r).outside, 'leak');
  assert.ok(of(r, 'outside').some((f) => /Form field value repeats hidden text/.test(f.title)));
};

test("an earlier revision's form is read after a new catalog drops it", async () => {
  let f;
  const { pdf, pages } = build({ boxed: [NAME], fields: 'PH', more: (p) => void (f = p.add(bareField)) });
  pdf.newRevision();
  const cat2 = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  let s = latin1(pdf.bytes(`/Root ${cat2} 0 R`)).replace('PH', `[${f} 0 R]`);
  const firstCat = /(\d+) 0 obj\n<< \/Type \/Catalog/.exec(s)[1];
  s = s.replace(`/Root ${cat2} 0 R`, `/Root ${firstCat} 0 R`);
  fieldValueLeaks(await run(bytesOf(s)));
});

// A file with a field with no widget, and an incremental update with a
// trailer written after it.
const withUpdate = () => {
  let f;
  const { pdf, cat } = build({ boxed: [NAME], fields: 'PH', more: (p) => void (f = p.add(bareField)) });
  const s = latin1(pdf.bytes(`/Root ${cat} 0 R`)).replace('PH', `[${f} 0 R]`);
  const prev = /startxref\s*(\d+)/.exec(s.slice(s.lastIndexOf('startxref')))[1];
  return { s, update: (dict) => bytesOf(s + `xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 3 ${dict}/Prev ${prev} >>\nstartxref\n${s.length}\n%%EOF\n`), prev };
};

test('a /Root that names a page, not a catalog, does not hide the form', async () => {
  const { s, update } = withUpdate();
  const pg = /(\d+) 0 obj\n<< \/Type \/Page /.exec(s)[1];
  fieldValueLeaks(await run(update(`/Root ${pg} 0 R `)));
});

test('guard: a last trailer with no /Root, or a /Root that is missing, does not hide the form', async () => {
  const { s, update, prev } = withUpdate();
  fieldValueLeaks(await run(bytesOf(s)));
  fieldValueLeaks(await run(update('')));
  fieldValueLeaks(await run(update('/Root 999 0 R ')));
  fieldValueLeaks(await run(bytesOf(s + `xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 3 /Root 999 0 R /Prev ${prev}`)));
  const fake = 'BT (trailer << /Root 999 0 R >>) Tj ET';
  fieldValueLeaks(await run(bytesOf(s + `90 0 obj\n<< /Length ${fake.length} >>\nstream\n${fake}\nendstream\nendobj\n`)));
});

test('guard: a field with no widget deep in a shared /Kids tree or a /Kids cycle is read quickly', async () => {
  // 30 levels of two parents that share both children: 2^30 paths.
  let { ms, r } = await timed(
    bytes({
      boxed: [NAME],
      more: (pdf) => {
        let next = [pdf.add(bareField.replace('(notes)', '(leaf)')), pdf.add('<< /FT /Tx /T (leaf2) /V (x) >>')];
        for (let l = 0; l < 30; l++) {
          const kids = `/Kids [${next[0]} 0 R ${next[1]} 0 R]`;
          next = [pdf.add(`<< /T (a${l}) ${kids} >>`), pdf.add(`<< /T (b${l}) ${kids} >>`)];
        }
        return `[${next[0]} 0 R ${next[1]} 0 R]`;
      },
    }),
  );
  assert.ok(ms < 10000, `took ${Math.round(ms)} ms`);
  fieldValueLeaks(r);
  ({ ms, r } = await timed(
    bytes({
      boxed: [NAME],
      more: (pdf) => {
        const a = pdf.reserve();
        const leaf = pdf.add(bareField);
        const b = pdf.add(`<< /T (b) /Kids [${a} 0 R ${leaf} 0 R] >>`);
        pdf.set(a, `<< /T (a) /Kids [${b} 0 R] >>`);
        return `[${a} 0 R]`;
      },
    }),
  ));
  fieldValueLeaks(r);
});

test('guard: a field with no widget after 4999 others is read', async () => {
  const { ms, r } = await timed(
    bytes({
      boxed: [NAME],
      more: (pdf) => {
        const n = [];
        for (let i = 0; i < 4999; i++) n.push(pdf.add(`<< /FT /Tx /T (f${i}) /V (value ${i}) >>`));
        n.push(pdf.add(bareField));
        return `[${n.map((v) => `${v} 0 R`).join(' ')}]`;
      },
    }),
  );
  assert.ok(ms < 20000, `took ${Math.round(ms)} ms`);
  fieldValueLeaks(r);
});
