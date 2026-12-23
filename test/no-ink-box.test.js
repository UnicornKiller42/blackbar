// A box filled in a colour that paints nothing: a Separation whose colorant
// is /None, or a DeviceN whose colorants are all /None. Viewers such as
// Acrobat draw nothing for it, but pdf.js reads its colour through the
// alternate space, black here, so text printed in the open under it was
// reported as text under a black box, and white text on it looked readable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, box, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id).map((f) => [f.title, f.recovered]);

const NAME = 'Dana Whitlock';
const SPACES = '/None [/Separation /None /DeviceGray 9 0 R] /AllNone [/DeviceN [/None /None] /DeviceGray 9 0 R]';

// One page drawing `content`. form: content of a form the page can draw as /Fm0.
function onePage(content, form = '') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  for (let n = pdf.next; n < 9; n++) pdf.add('null');
  pdf.add('<< /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>'); // 9: tint 1 is black
  const res = `/Font << /F1 ${font} 0 R >> /ColorSpace << ${SPACES} >>`;
  const fm = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << ${res} >>`, form));
  const c = pdf.add(stream('', content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << ${res} /XObject << /Fm0 ${fm} 0 R >> >> /Contents ${c} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const W = textWidth(NAME, 12);
const named = (before = '') => `BT ${before}/F1 12 Tf 72 700 Td (${NAME}) Tj ET\n`;
const fill = (cs, tint = '1') => `q /${cs} cs ${tint} sc 70 696 ${W + 4} 16 re f Q\n`;

test('text under a box filled in a Separation /None colour is not under a box', async () => {
  const r = await run(onePage(named() + fill('None')));
  assert.equal(statuses(r)['under-box'], 'pass');
  assert.deepEqual(of(r, 'under-box'), []);
});

test('text under a box filled in an all /None DeviceN colour, or in a form drawn while /None is set, is not under a box', async () => {
  for (const bytes of [onePage(named() + fill('AllNone', '1 1')), onePage(named() + 'q /None cs 1 sc /Fm0 Do Q\n', `70 696 ${W + 4} 16 re f\n`)]) {
    const r = await run(bytes);
    assert.deepEqual(of(r, 'under-box'), []);
  }
});

test('white text on a box filled in a /None colour is invisible text', async () => {
  const r = await run(onePage(fill('None') + named('1 g ')));
  assert.equal(statuses(r).hidden, 'leak');
  assert.deepEqual(of(r, 'hidden').map(([, s]) => s), [NAME]);
});

test('a black box over text, or a box filled after the colour is set back, is still a box over text', async () => {
  for (const content of [named() + box(70, 696, W + 4, 16), named() + `q /None cs 1 sc Q 0 g 70 696 ${W + 4} 16 re f\n`, named() + `/None cs 1 sc 0 g 70 696 ${W + 4} 16 re f\n`]) {
    const r = await run(onePage(content));
    assert.equal(statuses(r)['under-box'], 'leak', content);
    assert.deepEqual(of(r, 'under-box').map(([, s]) => s), [NAME], content);
  }
});
