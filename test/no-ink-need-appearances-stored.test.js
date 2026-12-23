// With /NeedAppearances true, pdf.js draws text fields, list and combo
// boxes, check boxes and radio buttons from their value, but a push button,
// a password or signature field and a widget that is no field from the
// appearance stored for them. That stored appearance was no longer read
// for colours that paint nothing, so a push button filled in a /None
// colour over page text, which shows nothing, was a black form field over
// text again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, pdfString } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const covers = (r) => r.findings.filter((f) => f.check === 'unapplied').map((f) => [f.title, f.recovered]);

// One page printing "Secret Name" under a widget whose stored appearance
// fills it in a /None colour. field: the widget's own field entries;
// parent: entries of a parent field it is a kid of; need: the form's
// /NeedAppearances.
function fieldPage({ field = '', parent = null, need = 'true', mk = '' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  for (let n = pdf.next; n < 9; n++) pdf.add('null');
  pdf.add('<< /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>'); // 9: tint 1 is black
  const res = `/Font << /Helv ${font} 0 R >> /ColorSpace << /None [/Separation /None /DeviceGray 9 0 R] >>`;
  const pg = pdf.reserve();
  const ap = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 300 36] /Resources << ${res} >>`, '/None cs 1 sc 0 0 300 36 re f'));
  const par = parent == null ? null : pdf.reserve();
  const w = pdf.add(`<< /Type /Annot /Subtype /Widget ${field} ${par ? `/Parent ${par} 0 R` : `/T (witness) /V ${pdfString('Dana Whitlock')}`} /DA (/Helv 11 Tf 0 g) ${mk} /Rect [150 650 450 686] /F 4 /P ${pg} 0 R /AP << /N ${ap} 0 R >> >>`);
  if (par) pdf.set(par, `<< ${parent} /T (witness) /V ${pdfString('Dana Whitlock')} /Kids [${w} 0 R] >>`);
  const c = pdf.add(stream('', text(72, 700, 11, 'Witness') + text(160, 662, 11, 'Secret Name')));
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R /AcroForm << /Fields [${par ?? w} 0 R] /NeedAppearances ${need} /DR << /Font << /Helv ${font} 0 R >> >> >> >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${w} 0 R] >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

for (const [name, opts] of [
  ['a push button', { field: '/FT /Btn /Ff 65536' }],
  ['a push button whose parent field says so', { parent: '/FT /Btn /Ff 65536' }],
  ['a signature field', { field: '/FT /Sig' }],
  ['a password field', { field: '/FT /Tx /Ff 8192' }],
  ['a widget that is no field', {}],
]) {
  test(`${name} filled in a /None colour over text covers nothing when the form needs appearances`, async () => {
    assert.deepEqual(covers(await run(fieldPage(opts))), []);
  });
}

test('control: those drawn from their value still are, a parent field\'s /FT counting', async () => {
  const BLACK = [['Black form field over text on page 1', 'Secret Name']];
  assert.deepEqual(covers(await run(fieldPage({ field: '/FT /Tx', mk: '/MK << /BG [0] >>' }))), BLACK);
  assert.deepEqual(covers(await run(fieldPage({ parent: '/FT /Tx', mk: '/MK << /BG [0] >>' }))), BLACK);
  assert.deepEqual(covers(await run(fieldPage({ field: '/FT /Tx', mk: '/MK << /BG [0] >>', need: 'false' }))), []);
});

test('the cache version is bumped for stored appearances read under /NeedAppearances', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 216, 'cache version bumped for stored appearances read under /NeedAppearances');
});
