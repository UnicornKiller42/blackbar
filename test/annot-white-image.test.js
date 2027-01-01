// Text boxes and stamps used to blank out a name: with a white fill, with a
// black or white picture, or with several black bars in one appearance.
// Signatures on a clear background, logos, notes over blank paper and a text
// box that prints the same words again hide nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, textWidth, stream } from '../scripts/make-samples.mjs';

const NAME = 'Quinn Arbor', OTHER = 'Milo Fenwick';
const X = 72 + textWidth('The witness is ', 12) - 1, W = textWidth(NAME, 12) + 2;
const Y = 72 + textWidth('Her brother ', 12) - 1, YW = textWidth(OTHER, 12) + 2;
const PAGE = text(72, 600, 12, `The witness is ${NAME} of Leeds.`) + text(72, 560, 12, `Her brother ${OTHER} was there.`);
const R = [X, 597, X + W, 611];
const PUT = `q ${W} 0 0 14 ${X} 597 cm /Im1 Do Q\n`;
const GREY = '/Type /XObject /Subtype /Image /ColorSpace /DeviceGray /BitsPerComponent 8 /Width 4 /Height 1';

async function run({ subtype = 'Stamp', rect = R, ap, extra = '', px = '\0\0\0\0', size = [4, 1], alpha = null, flags = 4, filter = '' }) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const mask = alpha && pdf.add(stream(GREY, alpha));
  const im = pdf.add(stream(`${GREY.replace('/Width 4 /Height 1', `/Width ${size[0]} /Height ${size[1]}`)}${mask ? ` /SMask ${mask} 0 R` : ''}${filter}`, px));
  const form = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [${rect.join(' ')}] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${im} 0 R >> >>`, ap));
  const a = pdf.add(`<< /Type /Annot /Subtype /${subtype} /Rect [${rect.join(' ')}] /F ${flags} ${extra} /AP << /N ${form} 0 R >> >>`);
  const c = pdf.add(stream('', PAGE));
  const pages = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${a} 0 R] >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const r = await audit(pdf.bytes(`/Root ${pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`)} 0 R`), { pdfjs });
  return r.findings.filter((f) => f.check === 'unapplied').map((f) => `${f.severity}: ${f.title}: ${f.recovered}`);
}
const WHITE = box(X, 597, W, 14, 1);
const leak = (what, name = NAME) => [`leak: ${what} annotation over text on page 1: ${name}`];

test('a white text box or stamp over a name is a leak', async () => {
  assert.deepEqual(await run({ subtype: 'FreeText', ap: WHITE, extra: '/C [1 1 1] /DA (/Helv 12 Tf 0 g)' }), leak('White text box'));
  assert.deepEqual(await run({ ap: WHITE }), leak('White stamp'));
  assert.deepEqual(await run({ subtype: 'FreeText', ap: WHITE + text(X + 1, 600, 12, 'a witness') }), leak('White text box'), 'new words on top');
});

test('a stamp made of a black or white picture is a leak', async () => {
  assert.deepEqual(await run({ ap: PUT }), leak('Black stamp'));
  assert.deepEqual(await run({ ap: PUT, px: '\xff\xff\xff\xff' }), leak('White stamp'));
});

test('one stamp with bars over two names is a leak with both', async () => {
  const ap = box(X, 597, W, 14) + box(Y, 557, YW, 14);
  assert.deepEqual(await run({ rect: [0, 0, 612, 792], ap }), leak('Black stamp', `${NAME} ${OTHER}`));
});

test('controls: pictures and boxes that hide nothing, or nothing in white or black', async () => {
  for (const [name, o] of Object.entries({
    'a signature on a clear background': { ap: PUT, alpha: '\0\0\xff\0' },
    'a grey picture': { ap: PUT, px: '\x40\xa0\xe0\x80' },
    'a yellow note': { subtype: 'FreeText', ap: `q 1 1 0.6 rg ${X} 597 ${W} 14 re f Q\n` },
    'a white box at 30%': { ap: WHITE, extra: '/CA 0.3' },
    'a white box over blank paper': { rect: [300, 400, 400, 420], ap: box(300, 400, 100, 20, 1) },
    'the same words printed again': { subtype: 'FreeText', ap: WHITE + text(X + 1, 600, 12, NAME) },
    'thin rules': { rect: [0, 0, 612, 792], ap: box(72, 603, 300, 1.2) + box(72, 557, 300, 1) },
    'a white box in a corner of the stamp': { rect: [0, 0, 612, 792], ap: box(X, 500, W, 14, 1) },
    'text in a stamp with no fill': { ap: text(X, 600, 12, 'APPROVED', '0.8 0 0 rg ') },
    'a hidden stamp': { ap: PUT, flags: 2 },
  })) assert.deepEqual(await run(o), [], name);
});

test('a large scan of a signature on white paper is not a white picture', async () => {
  // A pen line 9 pixels thick, in a picture whose width is a round number.
  const w = 3072, h = 4096, px = Buffer.alloc(w * h, 255);
  for (let x = 1200; x < 1900; x++) for (let k = 0; k < 9; k++) px[(2000 + (x % 300) + k) * w + x] = 0;
  assert.deepEqual(await run({ ap: PUT, px: px.toString('latin1'), size: [w, h] }), []);
});

test('a stamp picture that cannot be read is a warning, not a clean pass', async () => {
  const broken = { px: 'no picture', filter: ' /Filter /DCTDecode' };
  assert.deepEqual(await run({ ap: PUT, ...broken }), [`warn: Unread picture in an annotation over text on page 1: ${NAME}`]);
  assert.deepEqual(await run({ ap: `q ${W} 0 0 14 ${X} 500 cm /Im1 Do Q\n`, rect: [0, 0, 612, 792], ...broken }), [], 'beside the text');
});

test('a form field with a white background is the form\'s own', async () => {
  assert.deepEqual(await run({ subtype: 'Widget', ap: WHITE, extra: '/FT /Tx /T (name)' }), []);
});
