// An annotation in an optional-content layer that is switched off (/OC) is
// not drawn, so a black stamp or box there hides nothing: the text under it
// shows on the page, and it is not reported as a cover.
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
const RECT = `[70 696 ${74 + w} 711]`;

// One page with NAME on it and one annotation built by annot(ids), where
// ids holds the layer (off unless on), an OCMD over it, and a black form.
function onePage(annot, { on = false } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const layer = pdf.add('<< /Type /OCG /Name (Review) >>');
  const ocmd = pdf.add(`<< /Type /OCMD /OCGs [${layer} 0 R] /P /AllOn >>`);
  const body = `0 g 0 0 ${w + 4} 15 re f`;
  const form = pdf.add(`<< /Type /XObject /Subtype /Form /BBox [0 0 ${w + 4} 15] /Length ${body.length} >>\nstream\n${body}\nendstream`);
  const content = text(72, 700, 12, NAME);
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${annot({ layer, ocmd, form })}] >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R /OCProperties << /OCGs [${layer} 0 R] /D << ${on ? '/ON' : '/OFF'} [${layer} 0 R] >> >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const stamp = ({ layer, form }) => `<< /Type /Annot /Subtype /Stamp /Rect ${RECT} /F 4 /OC ${layer} 0 R /AP << /N ${form} 0 R >> >>`;

test('a black stamp in a switched-off layer is not a cover', async () => {
  const r = await run(onePage(stamp));
  assert.equal(statuses(r).unapplied, 'pass');
  assert.equal(of(r, 'unapplied').length, 0);
  assert.equal(statuses(r)['under-box'], 'pass');
  assert.equal(statuses(r).hidden, 'pass');
});

test('the same stamp in a layer that is on is still a black stamp over text', async () => {
  const f = of(await run(onePage(stamp, { on: true })), 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Black stamp annotation over text on page 1');
  assert.equal(f[0].recovered, NAME);
});

test('a stamp switched off through an OCMD is not a cover', async () => {
  const r = await run(onePage(({ ocmd, form }) => `<< /Type /Annot /Subtype /Stamp /Rect ${RECT} /F 4 /OC ${ocmd} 0 R /AP << /N ${form} 0 R >> >>`));
  assert.equal(statuses(r).unapplied, 'pass');
});

test('a black square with no stored appearance in a switched-off layer is not a cover', async () => {
  const r = await run(onePage(({ layer }) => `<< /Type /Annot /Subtype /Square /Rect ${RECT} /F 4 /C [0 0 0] /IC [0 0 0] /OC ${layer} 0 R >>`));
  assert.equal(statuses(r).unapplied, 'pass');
  const on = of(await run(onePage(({ layer }) => `<< /Type /Annot /Subtype /Square /Rect ${RECT} /F 4 /C [0 0 0] /IC [0 0 0] /OC ${layer} 0 R >>`, { on: true })), 'unapplied');
  assert.equal(on.length, 1);
  assert.equal(on[0].title, 'Black square annotation over text on page 1');
});

test('a redaction mark in a switched-off layer is still a mark that was never applied', async () => {
  const f = of(await run(onePage(({ layer }) => `<< /Type /Annot /Subtype /Redact /Rect ${RECT} /F 4 /OC ${layer} 0 R >>`)), 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Redaction marked but not applied on page 1');
});

test('a black highlight and a thick black ink line in a switched-off layer are not covers', async () => {
  const quad = `[70 711 ${74 + w} 711 70 696 ${74 + w} 696]`;
  const hl = await run(onePage(({ layer }) => `<< /Type /Annot /Subtype /Highlight /Rect ${RECT} /QuadPoints ${quad} /F 4 /C [0 0 0] /OC ${layer} 0 R >>`));
  assert.equal(statuses(hl).unapplied, 'pass');
  const ink = (on) => onePage(({ layer }) => `<< /Type /Annot /Subtype /Ink /Rect ${RECT} /InkList [[70 703 ${74 + w} 703]] /BS << /W 16 >> /F 4 /C [0 0 0] /OC ${layer} 0 R >>`, { on });
  assert.equal(statuses(await run(ink(false))).unapplied, 'pass');
  assert.equal(statuses(await run(ink(true))).unapplied, 'leak');
});
