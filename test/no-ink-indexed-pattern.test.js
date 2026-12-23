// A colour space built on one that paints nothing paints nothing too: an
// /Indexed space whose base is a Separation with colorant /None, and an
// uncoloured /Pattern space whose underlying space is one. Only the
// Separation or DeviceN itself was read as painting nothing, so a box
// filled through an indexed /None colour over a name counted as a black
// box, and text shown in one looked printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, textWidth, pdfString } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id).map((f) => [f.title, f.recovered]);

const NAME = 'Dana Whitlock';
const SEP = '[/Separation /None /DeviceGray 9 0 R]';
const SPACES = `/Ix [/Indexed ${SEP} 1 <00FF>] /Pn [/Pattern ${SEP}] /IxSpot [/Indexed [/Separation /Blue /DeviceGray 9 0 R] 1 <00FF>]`;

// One page drawing `content`, with an uncoloured tiling pattern /P0 and a
// coloured one /P1 that paints black.
function onePage(content) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  for (let n = pdf.next; n < 9; n++) pdf.add('null');
  pdf.add('<< /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>'); // 9: tint 1 is black
  const pat = pdf.add(stream('/Type /Pattern /PatternType 1 /PaintType 2 /TilingType 1 /BBox [0 0 8 8] /XStep 8 /YStep 8 /Resources << >>', '0 0 8 8 re f'));
  const own = pdf.add(stream('/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 8 8] /XStep 8 /YStep 8 /Resources << >>', '0 g 0 0 8 8 re f'));
  const c = pdf.add(stream('', content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /ColorSpace << ${SPACES} >> /Pattern << /P0 ${pat} 0 R /P1 ${own} 0 R >> >> /Contents ${c} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const W = textWidth(NAME, 12);
const named = (before = '') => `BT ${before}/F1 12 Tf 72 700 Td (${NAME}) Tj ET\n`;
const fill = (set) => `q ${set} 70 696 ${W + 4} 16 re f Q\n`;

test('text under a box filled in an indexed /None colour, or an uncoloured pattern over /None, is not under a box', async () => {
  for (const set of ['/Ix cs 1 sc', '/Pn cs 1 /P0 scn']) {
    const r = await run(onePage(named() + fill(set)));
    assert.equal(statuses(r)['under-box'], 'pass', set);
    assert.deepEqual(of(r, 'under-box'), [], set);
  }
});

test('text in an indexed /None colour is invisible text', async () => {
  const r = await run(onePage(named('/Ix cs 1 sc ')));
  assert.equal(statuses(r).hidden, 'leak');
  assert.deepEqual(of(r, 'hidden'), [['Invisible text on page 1', NAME]]);
});

// Text shown in an uncoloured pattern over /None paints nothing either, but
// its pattern's colour was what Hidden text read, so it passed. A coloured
// pattern is still judged by what it paints.
test('text filled or outlined in an uncoloured pattern over /None is invisible text', async () => {
  for (const set of ['/Pn cs 1 /P0 scn ', '/Pn CS 1 /P0 SCN 1 Tr ']) {
    const r = await run(onePage(named(set)));
    assert.equal(statuses(r).hidden, 'leak', set);
    assert.deepEqual(of(r, 'hidden'), [['Invisible text on page 1', NAME]], set);
  }
});

test('text in a coloured pattern that paints black still passes', async () => {
  const r = await run(onePage(named('/Pattern cs /P1 scn ')));
  assert.equal(statuses(r).hidden, 'pass');
  assert.deepEqual(of(r, 'hidden'), []);
});

// A pattern space's base colour reaches only an uncoloured tiling pattern:
// a coloured pattern set in a pattern space over /None paints its own
// black all the same, so a box filled with it covers what is under it and
// text shown in it is printed.
test('a box filled with a coloured pattern in a pattern space over /None is still a box over text', async () => {
  const r = await run(onePage(named() + fill('/Pn cs /P1 scn')));
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.deepEqual(of(r, 'under-box').map(([, s]) => s), [NAME]);
});

test('text in a coloured pattern set in a pattern space over /None still passes', async () => {
  for (const set of ['/Pn cs /P1 scn ', '/Pn cs 1 /P0 scn /P1 scn ', '/Pn CS /P1 SCN 1 Tr ']) {
    const r = await run(onePage(named(set)));
    assert.equal(statuses(r).hidden, 'pass', set);
    assert.deepEqual(of(r, 'hidden'), [], set);
  }
});

// A text field whose value its appearance draws in an uncoloured pattern
// over /None, with the pattern in the appearance's own resources.
function patternField() {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  for (let n = pdf.next; n < 9; n++) pdf.add('null');
  pdf.add('<< /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>'); // 9: tint 1 is black
  const pat = pdf.add(stream('/Type /Pattern /PatternType 1 /PaintType 2 /TilingType 1 /BBox [0 0 8 8] /XStep 8 /YStep 8 /Resources << >>', '0 0 8 8 re f'));
  const pg = pdf.reserve();
  const res = `/Font << /Helv ${font} 0 R >> /ColorSpace << ${SPACES} >> /Pattern << /P0 ${pat} 0 R >>`;
  const ap = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 300 36] /Resources << ${res} >>`, `/Tx BMC BT /Pn cs 1 /P0 scn /Helv 11 Tf 4 12 Td ${pdfString(NAME)} Tj ET EMC`));
  const w = pdf.add(`<< /Type /Annot /Subtype /Widget /FT /Tx /T (witness) /V ${pdfString(NAME)} /DA (/Helv 11 Tf 0 g) /Rect [150 650 450 686] /F 4 /P ${pg} 0 R /AP << /N ${ap} 0 R >> >>`);
  const c = pdf.add(stream('', `BT /F1 11 Tf 72 700 Td (Witness) Tj ET`));
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R /AcroForm << /Fields [${w} 0 R] /DR << /Font << /Helv ${font} 0 R >> >> >> >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${w} 0 R] >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test("a field's value drawn in an uncoloured pattern over /None is hidden text in a form field", async () => {
  const r = await run(patternField());
  assert.equal(statuses(r).hidden, 'leak');
  assert.deepEqual(of(r, 'hidden'), [['Hidden text in a form field on page 1', NAME]]);
});

test('a box filled in an indexed spot colour is still a box over text', async () => {
  const r = await run(onePage(named() + fill('/IxSpot cs 1 sc')));
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.deepEqual(of(r, 'under-box').map(([, s]) => s), [NAME]);
});

test('the cache version is bumped for indexed and pattern spaces over /None', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 221, 'cache version bumped for indexed and pattern spaces over /None');
  assert.ok(v >= 223, 'cache version bumped for text in an uncoloured pattern over /None');
  assert.ok(v >= 224, 'cache version bumped for coloured patterns in a pattern space over /None');
});
