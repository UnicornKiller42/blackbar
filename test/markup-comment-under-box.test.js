// The comment (/Contents) of a highlight, square, stamp or other markup
// annotation opens in a pop-up like a sticky note's, so under a black box it
// gives away just as much.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id);

// One page with the given content stream and annotation dicts; a function
// gets the Pdf and the object number of the first annotation.
function page(content, annots) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const first = pdf.reserve();
  const ids = [first, ...annots.slice(1).map(() => pdf.reserve())];
  annots.forEach((a, i) => pdf.set(ids[i], typeof a === 'function' ? a(pdf, first) : a));
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesN = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${ids.map((n) => `${n} 0 R`).join(' ')}] >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const BODY = text(72, 400, 12, 'Body text on the page.');
const BLACK = BODY + box(70, 688, 140, 26);
const highlight = (contents) =>
  `<< /Type /Annot /Subtype /Highlight /Contents (${contents}) /C [1 1 0] /QuadPoints [72 712 200 712 72 690 200 690] /Rect [72 690 200 712] >>`;

test('a highlight comment under a black box is a leak', async () => {
  const r = await run(page(BLACK, [highlight('Real name is Ola Brandt')]));
  const f = of(r, 'under-box');
  assert.deepEqual(f.map((x) => x.recovered), ['Real name is Ola Brandt']);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Comment text under a box on page 1');
  assert.match(f[0].detail, /highlight/);
});

test('square, strikethrough and stamp comments under a black box are leaks', async () => {
  const r = await run(
    page(BLACK, [
      '<< /Type /Annot /Subtype /Square /Contents (Account 5521) /C [1 0 0] /Rect [72 690 200 712] >>',
      '<< /Type /Annot /Subtype /StrikeOut /Contents (Was Kim Doe) /C [1 0 0] /QuadPoints [72 712 200 712 72 690 200 690] /Rect [72 690 200 712] >>',
      '<< /Type /Annot /Subtype /Stamp /Name /Approved /Contents (Signed by Ola Brandt) /Rect [72 690 200 712] >>',
    ]),
  );
  assert.deepEqual(of(r, 'under-box').map((x) => x.recovered).sort(), ['Account 5521', 'Signed by Ola Brandt', 'Was Kim Doe']);
});

test('a highlight comment with a pop-up under a box is reported once', async () => {
  const r = await run(
    page(BLACK, [
      (pdf, self) => highlight('Real name is Ola Brandt').replace('>>', `/Popup ${self + 1} 0 R >>`),
      (pdf, self) => `<< /Type /Annot /Subtype /Popup /Parent ${self} 0 R /Rect [300 600 500 700] /Open true >>`,
    ]),
  );
  assert.deepEqual(of(r, 'under-box').map((x) => x.recovered), ['Real name is Ola Brandt']);
});

test('a highlight comment beside the box, or with no box, raises no under-box finding', async () => {
  const beside = await run(page(BLACK, [highlight('Check this figure').replace(/72 690 200 712\]/g, '300 690 450 712]').replace('72 712 200 712 72 690 200 690', '300 712 450 712 300 690 450 690')]));
  assert.deepEqual(of(beside, 'under-box'), []);
  const plain = await run(page(BODY, [highlight('Check this figure')]));
  assert.deepEqual(of(plain, 'under-box'), []);
});

test('a black square whose own comment says redacted is not text under a box', async () => {
  const r = await run(page(BODY + text(72, 700, 12, 'Ola Brandt'), ['<< /Type /Annot /Subtype /Square /Contents (Redacted) /C [0 0 0] /IC [0 0 0] /Rect [70 688 210 714] >>']));
  assert.deepEqual(of(r, 'under-box').filter((x) => x.recovered === 'Redacted'), []);
});
