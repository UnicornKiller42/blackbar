// Document-level JavaScript (the /JavaScript name tree and the script a
// file runs when it opens, /OpenAction) is kept outside the page content.
// A form tool can write field values or messages into it, so a script can
// still name a person blacked out on the page. A script that repeats a word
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

// One page reading "Applicant" above NAME, NAME under a black box when
// boxed. named: a script in the /JavaScript name tree, stored as a stream;
// open: a script run when the file opens, as a string.
function onePage({ boxed = false, named = null, open = null } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const content = `${text(72, 720, 12, 'Applicant')}\n${text(72, 700, 12, NAME)}${boxed ? `\n0 g 70 696 ${w + 4} 15 re f` : ''}`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  let extra = '';
  if (named != null) {
    const js = pdf.add(`<< /Length ${named.length} >>\nstream\n${named}\nendstream`);
    extra += ` /Names << /JavaScript << /Names [(init) << /S /JavaScript /JS ${js} 0 R >>] >> >>`;
  }
  if (open != null) extra += ` /OpenAction << /S /JavaScript /JS (${open.replace(/[()\\]/g, '\\$&')}) >>`;
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R${extra} >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('a named document script that names the person under the box is a leak', async () => {
  const r = await run(onePage({ boxed: true, named: `this.getField("applicant").value = "${NAME}";` }));
  assert.equal(statuses(r)['under-box'], 'leak');
  const f = of(r, 'outside');
  assert.equal(statuses(r).outside, 'leak');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Document script repeats hidden text');
  assert.doesNotMatch(f[0].detail, /quinn/i);
  assert.match(f[0].recovered, /^init: .*Quinn Arbor/);
});

test('a script run when the file opens that names the person is a leak', async () => {
  const r = await run(onePage({ boxed: true, open: `app.alert("File of ${NAME}");` }));
  const f = of(r, 'outside');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Document script repeats hidden text');
  assert.match(f[0].recovered, /^OpenAction: /);
});

test('a script with no hidden word raises nothing', async () => {
  const r = await run(onePage({ boxed: true, named: 'var total = this.getField("amount").value * 1.19;', open: 'this.zoom = 100;' }));
  assert.equal(statuses(r).outside, 'pass');
});

test('a script that names a person when nothing is hidden raises nothing', async () => {
  const r = await run(onePage({ named: 'app.alert("Rowan Pell");' }));
  assert.equal(statuses(r).outside, 'pass');
});
