// A layer's /Usage /View /ViewState only takes effect through an /AS entry
// of the default configuration for the View event. pdf.js applies the
// ViewState with or without one, and never lets /AS switch a layer on, so
// a black box in such a layer was taken for hidden although viewers such
// as Acrobat draw it over the text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id);

const NAME = 'Quinn Arbor';
const w = textWidth(NAME, 12);

// One page with NAME on it, then a black box over it in a layer with the
// given /Usage, and the given /D config.
function onePage(usage, config, { textInLayer = false } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const layer = pdf.add(`<< /Type /OCG /Name (Bars) /Usage << ${usage} >> >>`);
  const content = textInLayer ? `/OC /L1 BDC ${text(72, 700, 12, NAME)}EMC\n` : `${text(72, 700, 12, NAME)}/OC /L1 BDC ${box(70, 696, w + 4, 15)}EMC\n`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /Properties << /L1 ${layer} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R /OCProperties << /OCGs [${layer} 0 R] /D << ${config(layer)} >> >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const asView = (l) => `/AS [<< /Event /View /OCGs [${l} 0 R] /Category [/View] >>]`;

test('a box in a layer with ViewState OFF but no /AS entry is drawn, so the text under it is found', async () => {
  const f = of(await run(onePage('/View << /ViewState /OFF >>', (l) => `/ON [${l} 0 R]`)), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, NAME);
});

test('a box in a layer that /D switches off but /AS switches on for viewing is drawn', async () => {
  const f = of(await run(onePage('/View << /ViewState /ON >>', (l) => `/OFF [${l} 0 R] ${asView(l)}`)), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, NAME);
});

test('ViewState OFF applied through /AS still hides the box', async () => {
  const r = await run(onePage('/View << /ViewState /OFF >>', (l) => `/ON [${l} 0 R] ${asView(l)}`));
  assert.equal(of(r, 'under-box').length, 0);
});

test('an /AS entry for printing does not change what is shown', async () => {
  const r = await run(onePage('/View << /ViewState /OFF >>', (l) => `/ON [${l} 0 R] /AS [<< /Event /Print /OCGs [${l} 0 R] /Category [/View] >>]`));
  assert.equal(of(r, 'under-box').length, 1);
});

test('text in a layer that /AS switches off for viewing is in a hidden layer', async () => {
  const f = of(await run(onePage('/View << /ViewState /OFF >>', (l) => `/ON [${l} 0 R] ${asView(l)}`, { textInLayer: true })), 'hidden');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Text in a hidden layer on page 1');
});

test('text in a layer with ViewState OFF but no /AS entry is shown, not hidden', async () => {
  const r = await run(onePage('/View << /ViewState /OFF >>', (l) => `/ON [${l} 0 R]`, { textInLayer: true }));
  assert.equal(of(r, 'hidden').length, 0);
});
