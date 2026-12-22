// Many form fields with no widget whose actions all run one shared
// compressed script: the script stream is inflated, decoded and read once
// per audit, not once for every action that names it. 200 fields with 50
// actions each on a 200 KB script took about 55 seconds before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const NAME = 'Quinn Arbor';

// One page with NAME under a black box, and a form of `fields` fields with
// no widget, each with `actions` /AA actions naming one FlateDecode script
// of about `kb` KB that alerts NAME.
function sharedScript(fields, actions, kb) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const content = `${text(72, 720, 12, 'Applicant')}\n${text(72, 700, 12, NAME)}\n0 g 70 696 ${textWidth(NAME, 12) + 4} 15 re f`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  let code = `app.alert("${NAME}");\n`;
  for (let i = 0; code.length < kb * 1024; i++) code += `var v${i} = "item ${i}" + x; // filler\n`;
  const z = deflateSync(Buffer.from(code, 'latin1')).toString('latin1');
  const js = pdf.add(`<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n${z}\nendstream`);
  const nums = [];
  for (let f = 0; f < fields; f++) {
    const aa = Array.from({ length: actions }, (_, k) => `/X${k} << /S /JavaScript /JS ${js} 0 R >>`).join(' ');
    nums.push(pdf.add(`<< /FT /Tx /T (f${f}) /AA << ${aa} >> >>`));
  }
  const pages = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R /AcroForm << /Fields [${nums.map((n) => `${n} 0 R`).join(' ')}] >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const actionLeaks = (r) => r.findings.filter((f) => f.check === 'outside' && /^Action script repeats hidden text/.test(f.title));

test('a 200 KB script shared by 40 fields x 25 actions is read once, quickly', async () => {
  const bytes = sharedScript(40, 25, 200);
  const t0 = performance.now();
  const r = await audit(bytes, { pdfjs });
  const ms = performance.now() - t0;
  // About 6.5 s before, about 0.2 s now.
  assert.ok(ms < 1000, `audit took ${ms.toFixed(0)} ms`);
  assert.equal(actionLeaks(r).length, 1);
});

test("the shared script's leak is reported once, as with a single field", async () => {
  for (const [fields, actions] of [
    [1, 1],
    [3, 4],
  ]) {
    const r = await audit(sharedScript(fields, actions, 4), { pdfjs });
    assert.equal(statuses(r)['under-box'], 'leak');
    assert.equal(statuses(r).outside, 'leak');
    const f = actionLeaks(r);
    assert.equal(f.length, 1, `${fields} x ${actions}`);
    assert.doesNotMatch(f[0].detail, /quinn|arbor/i);
  }
});
