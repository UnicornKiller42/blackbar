// A font with no ToUnicode map whose glyph names say nothing (a Type3 font
// that numbers its glyphs /g1, /g2 ..., as Ghostscript writes bitmap fonts)
// gives each glyph its raw code, so text recovered from under a box can be
// all control characters. Shown as they are, they draw nothing: the finding
// said the box hides 5 characters over a recovered text that looked empty.
// The app and the Markdown report show them by name, as [U+0001].
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import * as app from '../src/app.js';
import { Pdf, box } from '../scripts/make-samples.mjs';

const S = (d) => `<< /Length ${d.length} >>\nstream\n${d}\nendstream`;

// Five glyphs of a Type3 font named /g1 to /g5, codes 1 to 5, no ToUnicode.
function numberedType3() {
  const pdf = new Pdf();
  const proc = pdf.add(S('700 0 0 0 600 700 d1 0 0 600 700 re f'));
  const names = ['/g1', '/g2', '/g3', '/g4', '/g5'];
  const font = pdf.add(`<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << ${names.map((n) => `${n} ${proc} 0 R`).join(' ')} >> /Encoding << /Type /Encoding /Differences [1 ${names.join(' ')}] >> /FirstChar 1 /LastChar 5 /Widths [700 700 700 700 700] >>`);
  const c = pdf.add(S(`BT /F1 12 Tf 72 700 Td <0102030405> Tj ET\n${box(70, 696, 100, 16)}`));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('glyphs of a Type3 font with numbered names under a box come out as control codes', async () => {
  const f = (await audit(numberedType3(), { pdfjs })).findings.filter((x) => x.check === 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, '\u0001\u0002\u0003\u0004\u0005');
});

test('control characters in recovered text are shown by name', () => {
  assert.equal(app.showRecovered('a\u0001b\u007f\u0085'), 'a[U+0001]b[U+007F][U+0085]');
  // Bidi controls as before; tabs and line breaks are left alone.
  assert.equal(app.showRecovered('x‮y'), 'x[U+202E]y');
  assert.equal(app.showRecovered('a\tb\nc'), 'a\tb\nc');
});

test('the Markdown report names control characters in recovered text', () => {
  const report = { pageCount: 1, findings: [{ check: 'under-box', severity: 'leak', page: 1, title: 'Text under a black box on page 1', detail: 'd', recovered: '\u0001\u0002\u0003' }] };
  const text = app.buildReportText({ name: 'a.pdf', sha256: '', date: new Date(0), report, includeRecovered: true });
  assert.ok(!/[\u0001-\u0003]/.test(text), 'no raw control characters');
  assert.match(text, /^\[U\+0001\]\[U\+0002\]\[U\+0003\]$/m);
});

test('the app shows recovered text through showRecovered', () => {
  const js = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
  assert.match(js, /pre\.textContent = showRecovered\(f\.recovered\)/);
});
