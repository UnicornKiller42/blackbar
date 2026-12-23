// With /NeedAppearances true in the form, pdf.js and Acrobat draw a form
// field from its value, /DA and /MK, and the appearance stored for it is not
// shown. Its colours were still read for a colour that paints nothing, so a
// field drawn with a black /MK background over text, its stored appearance
// filled in a /None colour, passed as "No leaks found", and a value stored
// in a /None colour but drawn in black was reported as hidden.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, pdfString } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id).map((f) => [f.title, f.recovered]);

const NAME = 'Dana Whitlock';

// One page with a text field whose value is NAME, its stored appearance
// drawing `content`. need: /NeedAppearances true; mk: the field's /MK;
// under: text the page prints under the field.
function fieldPage(content, { need = false, mk = '', under } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  for (let n = pdf.next; n < 9; n++) pdf.add('null');
  pdf.add('<< /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>'); // 9: tint 1 is black
  const res = `/Font << /Helv ${font} 0 R >> /ColorSpace << /None [/Separation /None /DeviceGray 9 0 R] >>`;
  const pg = pdf.reserve();
  const ap = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 300 36] /Resources << ${res} >>`, `/Tx BMC ${content} EMC`));
  const w = pdf.add(`<< /Type /Annot /Subtype /Widget /FT /Tx /T (witness) /V ${pdfString(NAME)} /DA (/Helv 11 Tf 0 g) ${mk} /Rect [150 650 450 686] /F 4 /P ${pg} 0 R /AP << /N ${ap} 0 R >> >>`);
  const c = pdf.add(stream('', text(72, 700, 11, 'Witness') + (under ? text(160, 662, 11, under) : '')));
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R /AcroForm << /Fields [${w} 0 R] ${need ? '/NeedAppearances true ' : ''}/DR << /Font << /Helv ${font} 0 R >> >> >> >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${w} 0 R] >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const FILL = '/None cs 1 sc 0 0 300 36 re f';
const VALUE = `BT /None cs 1 sc /Helv 11 Tf 4 12 Td ${pdfString(NAME)} Tj ET`;

test('a field drawn with a black /MK background over text is a cover when the form needs appearances', async () => {
  const r = await run(fieldPage(FILL, { need: true, mk: '/MK << /BG [0] >>', under: 'Secret Name' }));
  assert.deepEqual(of(r, 'unapplied'), [['Black form field over text on page 1', 'Secret Name']]);
});

test('a value stored in a /None colour is not hidden when the form needs appearances', async () => {
  const r = await run(fieldPage(VALUE, { need: true }));
  assert.deepEqual(of(r, 'hidden'), []);
});

test('control: without /NeedAppearances the stored appearance is read as before', async () => {
  assert.deepEqual(of(await run(fieldPage(FILL, { mk: '/MK << /BG [0] >>', under: 'Secret Name' })), 'unapplied'), []);
  assert.deepEqual(of(await run(fieldPage(VALUE)), 'hidden'), [['Hidden text in a form field on page 1', NAME]]);
});

test('the cache version is bumped for fields drawn from their value', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 215, 'cache version bumped for fields drawn from their value');
});
