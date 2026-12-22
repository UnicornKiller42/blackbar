// Text in a hidden layer: the sentence agrees with the number of lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const layer = (r) => r.findings.filter((f) => f.check === 'hidden' && /^Text in a hidden layer/.test(f.title));
const titles = (r) => r.findings.map((f) => f.title).join('; ');

// One page with lines of text in a layer that is switched off.
function layerPage(lines) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const ocg = pdf.add('<< /Type /OCG /Name (Notes) >>');
  const body = text(72, 740, 12, 'Case summary');
  const hidden = lines.map((l, i) => text(72, 700 - i * 20, 12, l)).join('');
  const c = pdf.add(stream('', `${body}/OC /oc1 BDC\n${hidden}EMC\n`));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(
    `<< /Type /Catalog /Pages ${pages} 0 R /OCProperties << /OCGs [${ocg} 0 R] /D << /Order [${ocg} 0 R] /OFF [${ocg} 0 R] >> >> >>`,
  );
  pdf.set(
    pg,
    `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 ${font} 0 R >> /Properties << /oc1 ${ocg} 0 R >> >> /Contents ${c} 0 R >>`,
  );
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('one line in a hidden layer: it is not shown', async () => {
  const r = await run(layerPage(['Witness: Quinn Arbor']));
  const f = layer(r);
  assert.equal(f.length, 1, titles(r));
  assert.match(f[0].detail, /^1 line of text sits in a layer that is switched off, so it is not shown, but it is still in the file\./);
});

test('two lines in a hidden layer: they are not shown', async () => {
  const r = await run(layerPage(['Witness: Quinn Arbor', 'Paid out of court: 85k']));
  const f = layer(r);
  assert.equal(f.length, 1, titles(r));
  assert.match(f[0].detail, /^2 lines of text sit in a layer that is switched off, so they are not shown, but they are still in the file\./);
});
