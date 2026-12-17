// A stamp or text box flagged hidden or no-view, or put in a layer that is
// switched off, shows nothing, but the words drawn in its stored appearance
// are still in the file. pdf.js leaves flagged ones out of the page, so the
// appearance is read from the raw file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const outside = (r) => r.findings.filter((f) => f.check === 'outside');
const titles = (r) => r.findings.map((f) => f.title).join('; ');

const SECRET = 'Settlement paid to Marta Kovac 85k';
const W = textWidth(SECRET, 12);

// One page of ordinary text with one annotation. annot(flags, extra) is
// written with the appearance stream ap and, in extra, OCG for the layer.
function onePage({ subtype = 'Stamp', flags = 4, extra = '', apText = SECRET } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const ocg = pdf.add('<< /Type /OCG /Name (Notes) >>');
  const ap = pdf.add(
    stream(`/Type /XObject /Subtype /Form /BBox [0 0 ${W + 8} 20] /Resources << /Font << /F1 ${font} 0 R >> >>`, `BT /F1 12 Tf 0 g 4 6 Td (${apText}) Tj ET`),
  );
  const a = pdf.add(
    `<< /Type /Annot /Subtype /${subtype} /Rect [68 694 ${76 + W} 714] /F ${flags} /AP << /N ${ap} 0 R >> ${extra.replace('OCG', `${ocg} 0 R`)} >>`,
  );
  const c = pdf.add(stream('', text(72, 600, 12, 'The parties settled the claim.')));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R /OCProperties << /OCGs [${ocg} 0 R] /D << /OFF [${ocg} 0 R] >> >> >>`);
  pdf.set(
    pg,
    `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${a} 0 R] >>`,
  );
  return pdf.bytes(`/Root ${cat} 0 R`);
}

function assertFound(r) {
  const f = outside(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'Hidden annotation appearance on page 1 with words not printed on any page');
  assert.match(f[0].recovered, /Marta Kovac/);
}

test('a stamp flagged hidden keeps its words in its appearance', async () => {
  assertFound(await run(onePage({ flags: 2 })));
});

test('a stamp flagged no-view keeps its words in its appearance', async () => {
  assertFound(await run(onePage({ flags: 32 })));
});

test('a stamp in a layer that is switched off keeps its words in its appearance', async () => {
  assertFound(await run(onePage({ flags: 4, extra: '/OC OCG' })));
});

test('a text box flagged hidden keeps its words in its appearance', async () => {
  assertFound(await run(onePage({ subtype: 'FreeText', flags: 2, extra: '/DA (/Helv 12 Tf 0 g)' })));
});

test('a visible stamp shows its words: nothing to report', async () => {
  const r = await run(onePage({ flags: 4 }));
  assert.deepEqual(outside(r), [], titles(r));
});

test('a hidden text box whose appearance repeats its comment is reported once, as a comment', async () => {
  const r = await run(onePage({ subtype: 'FreeText', flags: 2, extra: `/Contents (${SECRET})` }));
  const f = outside(r);
  assert.equal(f.length, 1, titles(r));
  assert.match(f[0].title, /^Comment/);
});

test('a hidden stamp that only repeats words on the page raises nothing', async () => {
  const r = await run(onePage({ flags: 2, apText: 'The parties settled' }));
  assert.deepEqual(outside(r), [], titles(r));
});
