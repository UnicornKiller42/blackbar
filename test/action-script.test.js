// Scripts a page, form field or link runs (/AA, or /A with /S
// /JavaScript) are kept outside the page content. A form tool can write a
// field's value into a keystroke or format script, so a script can still
// name a person blacked out on the page. A script that repeats a word
// hidden under a box is reported under Text outside the page; code is full
// of words no page shows, so any other script raises nothing.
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
const lit = (s) => `(${s.replace(/[()\\]/g, '\\$&')})`;

// One page reading "Applicant" above NAME, NAME under a black box when
// boxed. page: a script the page runs when it opens; field: a keystroke
// script on a text field; link: a link's script, as a string or a stream.
function onePage({ boxed = false, page = null, field = null, link = null, linkStream = false } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const content = `${text(72, 720, 12, 'Applicant')}\n${text(72, 700, 12, NAME)}${boxed ? `\n0 g 70 696 ${w + 4} 15 re f` : ''}`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const annots = [];
  let form = '';
  if (field != null) {
    const f = pdf.add(`<< /Type /Annot /Subtype /Widget /FT /Tx /T (applicant) /Rect [300 600 450 620] /F 4 /AA << /K << /S /JavaScript /JS ${lit(field)} >> >> >>`);
    annots.push(f);
    form = ` /AcroForm << /Fields [${f} 0 R] >>`;
  }
  if (link != null) {
    let js = lit(link);
    if (linkStream) js = `${pdf.add(`<< /Length ${link.length} >>\nstream\n${link}\nendstream`)} 0 R`;
    annots.push(pdf.add(`<< /Type /Annot /Subtype /Link /Rect [72 560 200 580] /Border [0 0 0] /A << /S /JavaScript /JS ${js} >> >>`));
  }
  const aa = page != null ? ` /AA << /O << /S /JavaScript /JS ${lit(page)} >> >>` : '';
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R${annots.length ? ` /Annots [${annots.map((n) => `${n} 0 R`).join(' ')}]` : ''}${aa} >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R${form} >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const leakOf = (r) => {
  const f = of(r, 'outside');
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.equal(statuses(r).outside, 'leak');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Action script repeats hidden text on page 1');
  assert.doesNotMatch(f[0].detail, /quinn/i);
  return f[0];
};

test('a script the page runs when it opens that names the person under the box is a leak', async () => {
  const f = leakOf(await run(onePage({ boxed: true, page: `app.alert("Welcome back, ${NAME}");` })));
  assert.match(f.recovered, /^PageOpen: .*Quinn Arbor/);
});

test("a form field's keystroke script that names the person is a leak", async () => {
  const f = leakOf(await run(onePage({ boxed: true, field: `if (!event.value) event.value = "${NAME}";` })));
  assert.match(f.recovered, /^Keystroke: .*Quinn Arbor/);
  assert.deepEqual(f.rect, [300, 600, 450, 620]);
});

test("a link's script that names the person is a leak, as a string or a stream", async () => {
  for (const linkStream of [false, true]) {
    const f = leakOf(await run(onePage({ boxed: true, link: `app.launchURL("https://example.org/files?who=" + escape("${NAME}"));`, linkStream })));
    assert.match(f.recovered, /^Link: .*Quinn Arbor/);
  }
});

test('scripts with no hidden word raise nothing', async () => {
  const r = await run(onePage({ boxed: true, page: 'this.zoom = 100;', field: 'AFNumber_Keystroke(2, 0, 0, 0, "", true);', link: 'this.print({bUI: true});' }));
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.equal(statuses(r).outside, 'pass');
});

test('a script that names a person when nothing is hidden raises nothing', async () => {
  const r = await run(onePage({ page: 'app.alert("Rowan Pell");', link: 'app.alert("Rowan Pell");' }));
  assert.equal(statuses(r).outside, 'pass');
});
