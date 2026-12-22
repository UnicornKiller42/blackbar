// A line that starts on the page but has its words pushed far past the right
// edge, by a large kerning step in TJ or by wide character spacing, is text
// moved off the page, not TeX's overfull line, whose letters stay together.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

function doc(content) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pages = pdf.reserve(), cat = pdf.reserve();
  const p = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${p} 0 R] /Count 1 >>`);
  pdf.set(cat, `<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const run = (content) => audit(doc(text(72, 720, 12, 'Incident report 14-B') + content), { pdfjs });
const outside = (r) => r.findings.filter((f) => /outside the visible page/.test(f.title));
const titles = (r) => r.findings.map((f) => f.title).join('; ');

test('words kerned thousands of points past the right edge are outside the page', async () => {
  const r = await run('BT /F1 12 Tf 72 600 Td [(Filed by ) -200000 (Morgan Teller on 3 May.)] TJ ET\n');
  const f = outside(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].severity, 'leak');
  assert.match(f[0].recovered, /Morgan Teller on 3 May\./);
});

test('a name spread past the edge by character spacing is outside the page', async () => {
  const r = await run('BT /F1 12 Tf 300 Tc 72 600 Td (Morgan Teller) Tj ET\n');
  const f = outside(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].recovered, 'rgan Teller');
});

test('an overfull line set at normal spacing still runs off the edge quietly', async () => {
  const link = 'How to avoid memory waste when manipulating multiple similar topologies?';
  const r = await run(`${text(72, 400, 9, 'See also')}${text(440, 400, 9, link)}${text(440 + textWidth(link, 9), 400, 9, ',')}`);
  assert.deepEqual(outside(r), [], titles(r));
  // Justified with a little extra word spacing, and kerned a little, it is still one line.
  const kerned = await run(`BT /F1 9 Tf 2 Tw 440 400 Td [(How to avoid) -40 ( memory waste when manipulating multiple similar topologies?)] TJ ET\n`);
  assert.deepEqual(outside(kerned), [], titles(kerned));
});
