// Words a form field, text box or stamp draws in black on its own black box,
// or under a black box of its own: the page shows a black bar, the words are
// still in the file. Light letters on a dark background, a light inset or
// halo behind the words and the usual black text on white are in view.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, box } from '../scripts/make-samples.mjs';

const NAME = 'Quinn Arbor';
const FIELD = { subtype: 'Widget', extra: `/FT /Tx /T (f1) /V (${NAME})` };
const NOTE = { subtype: 'FreeText', extra: `/Contents (${NAME}) /DA (/Helv 12 Tf 0 g)` };
const STAMP = { subtype: 'Stamp', extra: '' };
const BAR = box(0, 0, 200, 20);
const words = (colour = '0 g ') => text(2, 5, 12, NAME, colour);

async function run({ subtype, extra }, ap) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const form = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 200 20] /Resources << /Font << /F1 ${font} 0 R >> >>`, ap));
  const a = pdf.add(`<< /Type /Annot /Subtype /${subtype} /Rect [100 400 300 420] /F 4 ${extra} /AP << /N ${form} 0 R >> >>`);
  const c = pdf.add(stream('', text(72, 700, 12, 'Statement of the witness follows here.')));
  const pages = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${a} 0 R] >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R ${subtype === 'Widget' ? `/AcroForm << /Fields [${a} 0 R] >>` : ''} >>`);
  return (await audit(pdf.bytes(`/Root ${cat} 0 R`), { pdfjs })).findings.map((f) => `${f.severity}: ${f.title}: ${f.recovered}`);
}

test('black words on the black background of a field, text box or stamp are a leak, once', async () => {
  assert.deepEqual(await run(FIELD, BAR + words()), [`leak: Black form field text on a black box on page 1: ${NAME}`]);
  assert.deepEqual(await run(NOTE, BAR + words()), [`leak: Black annotation text on a black box on page 1: ${NAME}`]);
  assert.deepEqual(await run(STAMP, BAR + words('0.1 g ')), [`leak: Black annotation text on a black box on page 1: ${NAME}`]);
});

test('a border drawn between the background and the words changes nothing', async () => {
  const border = 'q 0.6 G 1 w 0.5 0.5 199 19 re S Q\n';
  assert.deepEqual(await run(FIELD, BAR + border + words()), [`leak: Black form field text on a black box on page 1: ${NAME}`]);
});

test('a form field value under a black box of its own appearance is a leak, once', async () => {
  assert.deepEqual(await run(FIELD, words() + BAR), [`leak: Form field text under a black box on page 1: ${NAME}`]);
});

test('a black mark or caption on a black button is no filled-in value', async () => {
  for (const extra of ['/FT /Btn /T (c1) /AS /Yes', '/FT /Btn /Ff 32768 /T (c1)', '/FT /Btn /Ff 65536 /T (c1)']) {
    assert.deepEqual(await run({ subtype: 'Widget', extra }, BAR + text(2, 5, 12, '4')), [], extra);
  }
});

test('controls: words that show raise nothing', async () => {
  for (const a of [FIELD, NOTE, STAMP]) {
    for (const [name, ap] of Object.entries({
      'white on black': BAR + words('1 g '),
      'grey on black': BAR + words('0.5 g '),
      'black on white': box(0, 0, 200, 20, 1) + words(),
      'black on a white inset in a black frame': BAR + box(1, 1, 198, 18, 1) + words(),
      'black letters with a white outline': BAR + words('2 Tr 1 G 0 g '),
      'a black box beside the words': box(100, 0, 100, 20) + words(),
      'a black line under the words': box(0, 0, 200, 2) + words(),
      'printed again in white': BAR + words() + words('1 g '),
    })) assert.deepEqual(await run(a, ap), [], `${a.subtype}: ${name}`);
  }
});

test('black words on a light gradient drawn as thin lines over a black box show', async () => {
  const lines = (tone) => Array.from({ length: 20 }, (_, i) => `q ${tone(i)} RG 1.2 w 0 ${i + 0.5} m 200 ${i + 0.5} l S Q\n`).join('');
  for (const a of [FIELD, NOTE, STAMP]) {
    assert.deepEqual(await run(a, BAR + lines((i) => `0.6 0.8 ${(0.8 + i / 100).toFixed(2)}`) + words()), [], a.subtype);
    assert.equal((await run(a, BAR + lines((i) => `0 0 ${(i / 200).toFixed(3)}`) + words())).length, 1, `${a.subtype}: near black lines`);
  }
});
