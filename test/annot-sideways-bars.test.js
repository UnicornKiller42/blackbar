// One stamp with several black bars over names that run up the page, as on a
// landscape page stored sideways: each bar is taller than it is wide.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, box } from '../scripts/make-samples.mjs';

const RECT = '150 250 400 480';
const up = (x, s) => `BT 0 g /F1 12 Tf 0 1 -1 0 ${x} 300 Tm (${s}) Tj ET\n`;
const NAMES = up(200, 'Quinn Arbor') + up(240, 'Bertha Holm');
const BARS = box(188, 298, 16, 90) + box(228, 298, 16, 90);

async function run(content, ap, rotate = 0) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const form = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [${RECT}] /Resources << >>`, ap));
  const stamp = pdf.add(`<< /Type /Annot /Subtype /Stamp /Rect [${RECT}] /F 4 /AP << /N ${form} 0 R >> >>`);
  const c = pdf.add(stream('', content));
  const pages = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Rotate ${rotate} /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${stamp} 0 R] >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return (await audit(pdf.bytes(`/Root ${cat} 0 R`), { pdfjs })).findings.map((f) => `${f.severity}: ${f.title}: ${f.recovered}`);
}

test('one stamp with bars over two names that run up the page is a leak with both', async () => {
  for (const rotate of [0, 90, 270]) {
    const r = await run(NAMES, BARS, rotate);
    assert.equal(r.length, 1, String(rotate));
    assert.match(r[0], /^leak: Black stamp annotation over text on page 1: /);
    for (const name of ['Quinn Arbor', 'Bertha Holm']) assert.ok(r[0].includes(name), r[0]);
  }
});

test('narrow bars over text across the page, and rules beside sideways text, raise nothing', async () => {
  const across = text(180, 340, 12, 'Quinn Arbor of Leeds', '0 g ');
  assert.deepEqual(await run(across, BARS), []);
  assert.deepEqual(await run(NAMES + across, box(258, 298, 16, 90)), []);
  assert.deepEqual(await run(NAMES, box(203, 298, 1, 90) + box(243, 298, 1, 90)), []);
});
