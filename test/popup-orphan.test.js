// A pop-up left on the page when the comment it opens was taken out of
// /Annots: pdf.js gives the pop-up the comment's text, and a pop-up with no
// parent keeps its own /Contents. Either is text outside the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, stream } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r) => r.findings.filter((f) => f.check === 'outside');

// One page whose /Annots lists only the annotations listed in onPage; the
// others are in the file but on no page.
function build(annots, onPage, content = text(72, 700, 12, 'Witness statement')) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const ids = annots.map(() => pdf.reserve());
  annots.forEach((a, i) => pdf.set(ids[i], typeof a === 'function' ? a(ids) : a));
  const pagesN = pdf.reserve();
  const c = pdf.add(stream('', content));
  const list = onPage.map((i) => `${ids[i]} 0 R`).join(' ');
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${list}] >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test("a pop-up whose comment was taken off the page still gives the comment's text", async () => {
  const r = await run(
    build(
      [
        (ids) => `<< /Type /Annot /Subtype /Text /Contents (Informant is Dana Whitlock) /Rect [300 300 320 320] /Popup ${ids[1]} 0 R >>`,
        (ids) => `<< /Type /Annot /Subtype /Popup /Parent ${ids[0]} 0 R /Rect [320 300 420 360] >>`,
      ],
      [1],
    ),
  );
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Comment on page 1 with words not printed on any page');
  assert.equal(f[0].recovered, 'Informant is Dana Whitlock');
  assert.equal(statuses(r).outside, 'warn');
});

test('a pop-up with no parent gives its own text, and repeats a hidden word', async () => {
  const r = await run(
    build(
      ['<< /Type /Annot /Subtype /Popup /Contents (Ask Kestrel about the deal) /Rect [320 300 420 360] >>'],
      [0],
      text(72, 700, 12, 'Witness statement') + text(72, 650, 12, 'Kestrel') + box(70, 645, 60, 18),
    ),
  );
  const f = of(r).filter((x) => x.severity === 'leak');
  assert.deepEqual(f.map((x) => [x.title, x.recovered]), [['Comment repeats hidden text on page 1', 'Ask Kestrel about the deal']]);
});

test('a pop-up beside its comment is not listed twice', async () => {
  const r = await run(
    build(
      [
        (ids) => `<< /Type /Annot /Subtype /Text /Contents (Informant is Dana Whitlock) /Rect [300 300 320 320] /Popup ${ids[1]} 0 R >>`,
        (ids) => `<< /Type /Annot /Subtype /Popup /Parent ${ids[0]} 0 R /Rect [320 300 420 360] >>`,
      ],
      [0, 1],
    ),
  );
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, 'Informant is Dana Whitlock');
});

test('the service worker cache is renewed for pop-up text', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 201, 'cache version bumped for pop-up text');
});
