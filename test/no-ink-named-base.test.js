// An /Indexed or /Pattern colour space may give its base by name, a colour
// space the /ColorSpace resources list (`[/Indexed /CS0 1 <00FF>]` with
// /CS0 a Separation /None). pdf.js looks such a name up in the resources
// the stream draws with, and so does Acrobat, but only a base written out
// in the array was read for a colour that paints nothing. A box filled in
// an indexed /None colour named so over a name was reported as text under
// a black box, and a name shown in one passed as "No leaks found".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id).map((f) => [f.title, f.recovered]);

const NAME = 'Dana Whitlock';
const SEP = '[/Separation /None /DeviceGray 9 0 R]';
const SPOT = '[/Separation /Blue /DeviceGray 9 0 R]';
// Spaces named by the indexed and pattern spaces below. /Alias names /CS0
// in turn; /Loop and /LoopB name each other.
const BASES = `/CS0 ${SEP} /Spot ${SPOT} /Grey [/CalGray << /WhitePoint [1 1 1] >>] /Alias /CS0 /Loop [/Indexed /LoopB 1 <00FF>] /LoopB [/Indexed /Loop 1 <00FF>]`;
const USES = '/Ix [/Indexed /CS0 1 <00FF>] /Pn [/Pattern /CS0] /IxAlias [/Indexed /Alias 1 <00FF>] /IxSpot [/Indexed /Spot 1 <00FF>] /IxGrey [/Indexed /Grey 1 <FF00>]';

// One page drawing `content`, with an uncoloured tiling pattern /P0. The
// page lists `pageSpaces`; with `form`, the content draws form /Fm, which
// lists `formSpaces` as its own resources (none if null) and draws `form`.
function onePage(content, { pageSpaces = BASES + ' ' + USES, form = null, formSpaces = null } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  for (let n = pdf.next; n < 9; n++) pdf.add('null');
  pdf.add('<< /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>'); // 9: tint 1 is black
  const pat = pdf.add(stream('/Type /Pattern /PatternType 1 /PaintType 2 /TilingType 1 /BBox [0 0 8 8] /XStep 8 /YStep 8 /Resources << >>', '0 0 8 8 re f'));
  const own = `/Font << /F1 ${font} 0 R >> /Pattern << /P0 ${pat} 0 R >>`;
  const fm = form == null ? null : pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 612 792]${formSpaces == null ? '' : ` /Resources << ${own} /ColorSpace << ${formSpaces} >> >>`}`, form));
  const c = pdf.add(stream('', content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  const xo = fm == null ? '' : ` /XObject << /Fm ${fm} 0 R >>`;
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << ${own} /ColorSpace << ${pageSpaces} >>${xo} >> /Contents ${c} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const W = textWidth(NAME, 12);
const named = (before = '') => `BT ${before}/F1 12 Tf 72 700 Td (${NAME}) Tj ET\n`;
const fill = (set) => `q ${set} 70 696 ${W + 4} 16 re f Q\n`;

test('a box filled in an indexed or pattern colour over a named /None base is not a box over text', async () => {
  for (const set of ['/Ix cs 1 sc', '/IxAlias cs 1 sc', '/Pn cs 1 /P0 scn']) {
    const r = await run(onePage(named() + fill(set)));
    assert.equal(statuses(r)['under-box'], 'pass', set);
    assert.deepEqual(of(r, 'under-box'), [], set);
  }
});

test('text in an indexed or pattern colour over a named /None base is invisible text', async () => {
  for (const set of ['/Ix cs 1 sc ', '/IxAlias cs 1 sc ', '/Pn cs 1 /P0 scn ', '/Ix CS 1 SC 1 Tr ']) {
    const r = await run(onePage(named(set)));
    assert.equal(statuses(r).hidden, 'leak', set);
    assert.deepEqual(of(r, 'hidden'), [['Invisible text on page 1', NAME]], set);
  }
});

test('a box filled in an indexed colour over a named spot or grey base is still a box over text', async () => {
  for (const set of ['/IxSpot cs 1 sc', '/IxGrey cs 1 sc']) {
    const r = await run(onePage(named() + fill(set)));
    assert.equal(statuses(r)['under-box'], 'leak', set);
    assert.deepEqual(of(r, 'under-box').map(([, s]) => s), [NAME], set);
  }
});

// A form with no resources of its own draws with those of the page; one
// with its own looks the base up in those, as pdf.js does.
test('a named base is looked up in the resources a form draws with', async () => {
  const inherits = await run(onePage('/Fm Do\n', { form: named() + fill('/Ix cs 1 sc') }));
  assert.equal(statuses(inherits)['under-box'], 'pass');
  const own = await run(onePage('/Fm Do\n', { pageSpaces: `/CS0 ${SPOT}`, form: named('/Ix cs 1 sc '), formSpaces: `/CS0 ${SEP} /Ix [/Indexed /CS0 1 <00FF>]` }));
  assert.equal(statuses(own).hidden, 'leak');
  assert.deepEqual(of(own, 'hidden'), [['Invisible text on page 1', NAME]]);
  // The page's /CS0 is a spot colour: the form's own /CS0 is the one read.
  const spot = await run(onePage('/Fm Do\n', { pageSpaces: `/CS0 ${SEP}`, form: named() + fill('/Ix cs 1 sc'), formSpaces: `/CS0 ${SPOT} /Ix [/Indexed /CS0 1 <00FF>]` }));
  assert.equal(statuses(spot)['under-box'], 'leak');
});

// pdf.js reads such text as it can; it is just not read as painting nothing.
test('names that refer to each other in a loop end and are not read as painting nothing', async () => {
  const r = await run(onePage(named('/Loop cs 1 sc ')));
  assert.ok(!of(r, 'hidden').some(([t]) => t.startsWith('Invisible text')));
});

test('the cache version is bumped for named bases of indexed and pattern spaces', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 230, 'cache version bumped for named bases of indexed and pattern spaces');
});

// A device space's name set by cs or CS is that device space, whatever the
// /ColorSpace resources list under it: pdf.js reads /DeviceGray, /G,
// /DeviceRGB and the rest before looking there. A black box drawn so, with
// /DeviceGray listed as a Separation /None (as a name for one or written
// out), was read as painting nothing.
const ALIASED = `/CS0 ${SEP} /DeviceGray /CS0 /G /CS0 /DeviceRGB /CS0 /CMYK /CS0`;
const LISTED = `/DeviceGray ${SEP} /G ${SEP} /DeviceRGB ${SEP} /CMYK ${SEP}`;

test('a box filled in a device space whose name the resources list is still a box over text', async () => {
  for (const pageSpaces of [ALIASED, LISTED]) {
    for (const set of ['/DeviceGray cs 0 sc', '/G cs 0 sc', '/DeviceRGB cs 0 0 0 sc', '/CMYK cs 0 0 0 1 sc']) {
      const r = await run(onePage(named() + fill(set), { pageSpaces }));
      assert.equal(statuses(r)['under-box'], 'leak', `${set} with ${pageSpaces}`);
      assert.deepEqual(of(r, 'under-box').map(([, s]) => s), [NAME], `${set} with ${pageSpaces}`);
    }
  }
});

test('text in a device space whose name the resources list is no invisible text', async () => {
  for (const pageSpaces of [ALIASED, LISTED]) {
    for (const set of ['/DeviceGray cs 0 sc ', '/G cs 0 sc ', '/DeviceGray CS 0 SC 1 Tr ']) {
      const r = await run(onePage(named(set), { pageSpaces }));
      assert.ok(!of(r, 'hidden').some(([t]) => t.startsWith('Invisible text')), `${set} with ${pageSpaces}`);
    }
  }
});

test('the cache version is bumped for device space names listed in the resources', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 231, 'cache version bumped for device space names listed in the resources');
});
