// Fixes from an eleventh review: a shared script read again for every
// action once the script cache is full.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

const NAME = 'Quinn Arbor';
const actionLeaks = (r) => r.findings.filter((f) => f.check === 'outside' && /^Action script repeats hidden text/.test(f.title));

// One page with NAME under a black box. A first field runs a blank script of
// `fillChars` characters (filling the script cache); then `fields` fields
// with no widget, each with `actions` /AA actions on one shared FlateDecode
// script of about `kb` KB that alerts NAME.
function cacheFilled(fillChars, fields, actions, kb) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const content = `${text(72, 720, 12, 'Applicant')}\n${text(72, 700, 12, NAME)}\n0 g 70 696 ${textWidth(NAME, 12) + 4} 15 re f`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const flate = (code) => {
    const z = deflateSync(Buffer.from(code, 'latin1')).toString('latin1');
    return pdf.add(`<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n${z}\nendstream`);
  };
  const fill = flate(' '.repeat(fillChars));
  let code = `app.alert("${NAME}");\n`;
  for (let i = 0; code.length < kb * 1024; i++) code += `var v${i} = "item ${i}" + x; // filler\n`;
  const js = flate(code);
  const nums = [pdf.add(`<< /FT /Tx /T (fill) /A << /S /JavaScript /JS ${fill} 0 R >> >>`)];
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

test('a shared script is read once per page even when the script cache is full', async () => {
  // A blank script of nearly 16M characters fills the cache, so the shared
  // one no longer fits; it was then inflated and decoded again for each of
  // the 1000 actions that name it. With a 600 KB script that took about 10 s
  // more than for one action; now it takes about 0.3 s more. Decoding the
  // blank script makes each audit take over 2 s, so the limit also grows
  // with the reference run when a busy machine slows both.
  const timed = async (fields, actions) => {
    const bytes = cacheFilled((1 << 24) - 50_000, fields, actions, 600);
    const t0 = performance.now();
    const r = await audit(bytes, { pdfjs });
    assert.equal(actionLeaks(r).length, 1, `${fields} x ${actions}`);
    return performance.now() - t0;
  };
  const one = await timed(1, 1);
  const many = await timed(40, 25);
  assert.ok(many - one < Math.max(1500, 0.6 * one), `1 action: ${one.toFixed(0)} ms, 1000 actions: ${many.toFixed(0)} ms`);
});
