// An annotation that shows (a stamp, a text box) draws only what falls in
// its appearance's /BBox: the viewer clips the rest. Words drawn in the
// appearance outside that box never show on the page, but they are still in
// the file. The annotation's own words inside the box are what it shows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden');
const titles = (r) => r.findings.map((f) => f.title).join('; ');

const SECRET = 'Settlement paid to Marta Kovac 85k';
const SHOWN = 'APPROVED';
const W = textWidth(SECRET, 12);

// One page of ordinary text with one visible annotation, its appearance
// box [bx by bx+W+8 by+20] mapped onto /Rect [68 694 76+W 714]. ap is the
// appearance's content, drawn in that box's coordinates.
function onePage({ subtype = 'Stamp', flags = 4, extra = '', ap, bx = 0, by = 0 }) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const apRef = pdf.add(
    stream(`/Type /XObject /Subtype /Form /BBox [${bx} ${by} ${bx + W + 8} ${by + 20}] /Resources << /Font << /F1 ${font} 0 R >> >>`, ap),
  );
  const a = pdf.add(`<< /Type /Annot /Subtype /${subtype} /Rect [68 694 ${76 + W} 714] /F ${flags} /AP << /N ${apRef} 0 R >> ${extra} >>`);
  const c = pdf.add(stream('', text(72, 600, 12, 'The parties settled the claim.')));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  pdf.set(
    pg,
    `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${a} 0 R] >>`,
  );
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const tj = (x, y, s) => `BT /F1 12 Tf 0 g ${x} ${y} Td (${s}) Tj ET`;

test('a visible stamp with words drawn above its appearance box reports them as clipped', async () => {
  const r = await run(onePage({ ap: `${tj(4, 6, SHOWN)} ${tj(4, 40, SECRET)}` }));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'Text clipped out of view on page 1');
  assert.equal(f[0].severity, 'leak');
  assert.match(f[0].recovered, /Marta Kovac/);
  assert.doesNotMatch(f[0].recovered, /APPROVED/);
});

test('words drawn below the box, in a box that does not start at 0 0, are clipped too', async () => {
  const r = await run(onePage({ bx: 100, by: 300, ap: `${tj(104, 306, SHOWN)} ${tj(104, 270, SECRET)}` }));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'Text clipped out of view on page 1');
  assert.match(f[0].recovered, /Marta Kovac/);
});

test('a visible stamp whose words sit in its box raises nothing', async () => {
  const r = await run(onePage({ ap: tj(4, 6, SECRET) }));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('a box that does not start at 0 0, with its words in it, raises nothing', async () => {
  const r = await run(onePage({ bx: 100, by: 300, ap: tj(104, 306, SECRET) }));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('a text box whose clipped lines repeat its own comment raises nothing', async () => {
  const r = await run(
    onePage({ subtype: 'FreeText', extra: `/Contents (${SHOWN} ${SECRET}) /DA (/Helv 12 Tf 0 g)`, ap: `${tj(4, 6, SHOWN)} ${tj(4, -20, SECRET)}` }),
  );
  assert.deepEqual(hidden(r), [], titles(r));
});
