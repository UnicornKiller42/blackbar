// Links and the open action's /Next chain that all run one shared
// compressed script: the script stream is inflated, decoded and read once
// per page (or once for the open action), from the cache form fields use,
// not once for every action that names it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

const NAME = 'Quinn Arbor';
const leaks = (r, re) => r.findings.filter((f) => f.check === 'outside' && f.severity === 'leak' && re.test(f.title));
const ACTION = /^Action script repeats hidden text/;
const DOCUMENT = /^Document script repeats hidden text/;

// One page with NAME under a black box, `links` links whose /A runs one
// FlateDecode script of about `kb` KB that alerts NAME, and, when `nexts`,
// an open action with a short script of its own and `nexts` actions after
// it in /Next that all run the same shared script.
function shared(links, nexts, kb) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const content = `${text(72, 720, 12, 'Applicant')}\n${text(72, 700, 12, NAME)}\n0 g 70 696 ${textWidth(NAME, 12) + 4} 15 re f`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  let code = `app.alert("${NAME}");\n`;
  for (let i = 0; code.length < kb * 1024; i++) code += `var v${i} = "item ${i}" + x; // filler\n`;
  const z = deflateSync(Buffer.from(code, 'latin1')).toString('latin1');
  const js = pdf.add(`<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n${z}\nendstream`);
  const annots = Array.from({ length: links }, (_, i) => {
    const [x, y] = [10 + (i % 50) * 10, 100 + Math.floor(i / 50) * 10];
    return `${pdf.add(`<< /Type /Annot /Subtype /Link /Rect [${x} ${y} ${x + 8} ${y + 8}] /Border [0 0 0] /A << /S /JavaScript /JS ${js} 0 R >> >>`)} 0 R`;
  });
  const next = Array.from({ length: nexts }, () => `<< /S /JavaScript /JS ${js} 0 R >>`).join(' ');
  const open = nexts ? ` /OpenAction << /S /JavaScript /JS (var a = 1;) /Next [${next}] >>` : '';
  const pages = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${annots.join(' ')}] >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R${open} >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test("a 300 KB script named by 63 actions in the open action's /Next is read once, quickly", async () => {
  const timed = async (nexts) => {
    const bytes = shared(0, nexts, 300);
    const t0 = performance.now();
    const r = await audit(bytes, { pdfjs });
    assert.equal(leaks(r, DOCUMENT).length, 1, `${nexts} actions`);
    return performance.now() - t0;
  };
  // The first audit in a process also loads and compiles pdf.js and the
  // checker, so it is left out of the reference run.
  await timed(1);
  const one = await timed(1);
  const many = await timed(63);
  // Before, 63 actions took about 3.3 s against about 0.1 s for one (some
  // 40 times as long); now they take about as long as one. The limit grows
  // with the reference run, so a busy machine slows both alike.
  assert.ok(many < 3 * one + 100, `1 action: ${one.toFixed(0)} ms, 63 actions: ${many.toFixed(0)} ms`);
});

test("a shared script's leak is reported once for its links and once for the open action", async () => {
  for (const [links, nexts] of [
    [1, 0],
    [60, 0],
    [0, 1],
    [0, 20],
    [60, 20],
  ]) {
    const r = await audit(shared(links, nexts, 20), { pdfjs });
    const action = leaks(r, ACTION);
    assert.equal(action.length, links ? 1 : 0, `${links} links, ${nexts} actions`);
    if (links) assert.equal(action[0].page, 1);
    assert.equal(leaks(r, DOCUMENT).length, nexts ? 1 : 0, `${links} links, ${nexts} actions`);
  }
});
