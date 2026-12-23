// Hidden text in a form field counts form fields, not the lines their
// values are drawn in: one white value on two lines is one field value.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, pdfString } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden');
const titles = (r) => r.findings.map((f) => f.title).join('; ');

// Text fields whose values are drawn in white with no background, one field
// per entry of `values`, each value an array of the lines it is drawn in.
function fieldsPage(values) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pg = pdf.reserve();
  const widgets = values.map((lines, i) => {
    const ap = pdf.add(stream(
      `/Type /XObject /Subtype /Form /BBox [0 0 300 36] /Resources << /Font << /Helv ${font} 0 R >> >>`,
      `/Tx BMC BT /Helv 11 Tf 1 g 14 TL 4 23 Td ${lines.map((l) => `${pdfString(l)} Tj T*`).join(' ')} ET EMC`,
    ));
    const y = 650 - i * 60;
    return pdf.add(
      `<< /Type /Annot /Subtype /Widget /FT /Tx /Ff 4096 /T (f${i}) /V ${pdfString(lines.join('\n'))} /Rect [150 ${y} 450 ${y + 36}] /F 4 /P ${pg} 0 R ` +
        `/DA (/Helv 11 Tf 1 g) /AP << /N ${ap} 0 R >> >>`,
    );
  });
  const c = pdf.add(stream('', text(72, 700, 11, 'Reference')));
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const refs = widgets.map((w) => `${w} 0 R`).join(' ');
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R /AcroForm << /Fields [${refs}] /DR << /Font << /Helv ${font} 0 R >> >> >> >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${refs}] >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('one white field value drawn on two lines is counted as one value', async () => {
  const r = await run(fieldsPage([['Paid out of court', 'to Quinn Arbor']]));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'Hidden text in a form field on page 1');
  assert.match(f[0].detail, /^1 form field value is drawn white or near white with no coloured field background under it, or in a colour that paints nothing, so nothing shows on the page, but the value is still in the file\. Anyone can click into the field, copy it or read it from the form data\.$/);
});

test('two white field values say the values and the fields', async () => {
  const r = await run(fieldsPage([['Paid out of court'], ['Quinn Arbor']]));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.match(f[0].detail, /^2 form field values are drawn white or near white with no coloured field background under them, or in a colour that paints nothing, so nothing shows on the page, but the values are still in the file\. Anyone can click into the fields, copy them or read them from the form data\.$/);
});
