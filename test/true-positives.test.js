// Fake redactions as real macOS producers write them (WebKit's PDF export,
// AppKit text printing, the CUPS print pipeline), rebuilt here by hand: the
// hidden text must be reported, with the secret in the recovered text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth, pdfString } from '../scripts/make-samples.mjs';

function doc(content) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const page = pdf.add(`<< /Type /Page /Parent ${pdf.next + 1} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  const pages = pdf.add(`<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const run = (content) => audit(doc(content), { pdfjs });
const titles = (r) => r.findings.map((f) => f.title);
const leaks = (r) => r.findings.filter((f) => f.severity === 'leak');
const SECRET = 'Quinn Arbor 4471';
const before = 'The witness is ';
const lead = text(72, 700, 14, 'Case file 2026-114. The statement was taken on 3 March.');
const x2 = 72 + textWidth(before, 14);

function caught(r) {
  const l = leaks(r);
  assert.equal(l.length, 1, titles(r).join('; ') || 'no findings');
  assert.match(l[0].recovered, /Quinn Arbor 4471/);
  assert.doesNotMatch(l[0].recovered, /witness|Ward/);
  return l[0];
}

// ---- letter-spacing squeezed text (CSS letter-spacing: -0.6em)

test('WebKit: letters squeezed on top of each other by negative character spacing are a leak', async () => {
  // WebKit writes the span as its own run with Tc of -0.6 em (font size 1, Tm scale 14).
  const r = await run(
    lead +
      text(72, 670, 14, before) +
      `BT -0.6002 Tc 14 0 0 14 ${x2} 670 Tm /F1 1 Tf ${pdfString(SECRET)} Tj ET\n` +
      text(x2 + 4, 670, 14, ' of Ward 7.'),
  );
  const f = caught(r);
  assert.match(f.title, /squeezed/);
});

test('AppKit: squeezed letters written as negative spacing plus kerning in one TJ are a leak', async () => {
  // RTF \expndtw-160 printed by AppKit: Tc plus large negative TJ adjustments.
  const r = await run(
    lead +
      text(72, 670, 14, before) +
      `BT -0.5716 Tc 14 0 0 14 ${x2} 670 Tm /F1 1 Tf [ (Qu) -16 (i) -350 (n) -16 (n) -16 ( ) -294 (Ar) -239 (b) -16 (o) -16 (r) -239 ( ) -294 (4) -16 (4) -16 (7) -16 (1) ] TJ ET\n` +
      text(x2 + 4, 670, 14, ' of Ward 7.'),
  );
  caught(r);
});

test('WebKit: text squashed sideways to a sliver (transform: scaleX) is a leak', async () => {
  const r = await run(
    lead +
      text(72, 670, 14, before) +
      `q 0.04 0 0 1 ${x2} 670 cm BT 14 0 0 14 0 0 Tm /F1 1 Tf ${pdfString(SECRET)} Tj ET Q\n` +
      text(x2 + 120, 670, 14, ' of Ward 7.'),
  );
  caught(r);
});

test('squeezed letters inside a longer run: only the squeezed part is recovered', async () => {
  // Kerning in one TJ pulls each letter of the name back over the one before it.
  const back = (c) => Math.round(textWidth(c, 1000) * 0.95);
  const parts = [...SECRET].map((c) => `${pdfString(c)} ${back(c)}`).join(' ');
  const r = await run(lead + `BT /F1 14 Tf 72 670 Td [ ${pdfString(before)} ${parts} 0 ${pdfString(' of Ward 7.')} ] TJ ET\n`);
  caught(r);
});

// ---- the same producers' ordinary output must stay quiet

test('tight tracking, kerning, condensed and narrow letters are not squeezed text', async () => {
  const lines = [
    `BT -0.04 Tc 14 0 0 14 72 670 Tm /F1 1 Tf ${pdfString('Tracked a little tighter than usual.')} Tj ET\n`,
    `BT /F1 14 Tf 72 640 Td [ (A) 120 (V) 80 (AT) 110 (A) 90 (W) 70 (AY) 100 ( WAVE) ] TJ ET\n`,
    `BT /F1 14 Tf 50 Tz 72 610 Td (Condensed to half width for a table header) Tj ET\n`,
    text(72, 580, 14, 'iiii llll 1111 i.l.1 ||||'),
    // Overprinted (fake bold) and a combining accent drawn back over its letter.
    text(72, 550, 14, 'Bold') + text(72.3, 550, 14, 'Bold'),
    `BT /F1 14 Tf 72 520 Td [ (Cafe) 333 (\\264) ] TJ ET\n`,
    // Zero-width glyphs (no widths known) say nothing about squeezing.
    `BT /F1 14 Tf 72 490 Td 0 Tc [ (abcd) ] TJ ET\n`,
  ];
  const r = await run(lead + lines.join(''));
  assert.deepEqual(leaks(r), [], titles(r).join('; '));
});

test('a properly removed name (block characters, or deleted) comes back clean', async () => {
  const blocks = await run(lead + text(72, 670, 14, 'The witness is ██████ of Ward 7.'));
  assert.deepEqual(leaks(blocks), [], titles(blocks).join('; '));
  const gone = await run(lead + text(72, 670, 14, 'The witness is [redacted] of Ward 7.'));
  assert.deepEqual(gone.findings, [], titles(gone).join('; '));
});
