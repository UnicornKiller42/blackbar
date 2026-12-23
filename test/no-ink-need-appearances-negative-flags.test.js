// pdf.js reads an /Ff that is negative or not a whole number as no flags,
// so under /NeedAppearances a text field or check box with /Ff -1 is drawn
// from its value, /DA and /MK. It was read as every flag set, a password
// field or push button drawn from its stored appearance, so a black /MK
// background over text, its stored appearance filled in /None, passed as
// "No leaks found".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, pdfString } from '../scripts/make-samples.mjs';

const covers = async (bytes) => (await audit(bytes, { pdfjs })).findings.filter((f) => f.check === 'unapplied').map((f) => [f.title, f.recovered]);

// One page printing "Secret Name" under a widget with field entries field,
// a black /MK background and a stored appearance filled in a /None colour,
// in a form with /NeedAppearances true.
function fieldPage(field) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const fn = pdf.add('<< /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>');
  const res = `/Font << /Helv ${font} 0 R >> /ColorSpace << /None [/Separation /None /DeviceGray ${fn} 0 R] >>`;
  const pg = pdf.reserve();
  const ap = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 300 36] /Resources << ${res} >>`, '/None cs 1 sc 0 0 300 36 re f'));
  const w = pdf.add(`<< /Type /Annot /Subtype /Widget ${field} /T (witness) /V ${pdfString('Dana Whitlock')} /DA (/Helv 11 Tf 0 g) /MK << /BG [0] >> /Rect [150 650 450 686] /F 4 /P ${pg} 0 R /AP << /N ${ap} 0 R >> >>`);
  const c = pdf.add(stream('', text(72, 700, 11, 'Witness') + text(160, 662, 11, 'Secret Name')));
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R /AcroForm << /Fields [${w} 0 R] /NeedAppearances true /DR << /Font << /Helv ${font} 0 R >> >> >> >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${w} 0 R] >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const BLACK = [['Black form field over text on page 1', 'Secret Name']];

for (const [name, field] of [
  ['a text field with /Ff -1', '/FT /Tx /Ff -1'],
  ['a check box with /Ff -1', '/FT /Btn /Ff -1'],
  ['a text field with /Ff 8192.5', '/FT /Tx /Ff 8192.5'],
]) {
  test(`${name} is drawn from its /MK background when the form needs appearances`, async () => {
    assert.deepEqual(await covers(fieldPage(field)), BLACK);
  });
}

test('control: a password field with /Ff 8192 is still read from its stored appearance', async () => {
  assert.deepEqual(await covers(fieldPage('/FT /Tx /Ff 8192')), []);
});

test('the cache version is bumped for a negative /Ff read as no flags', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 217, 'cache version bumped for a negative /Ff read as no flags');
});
