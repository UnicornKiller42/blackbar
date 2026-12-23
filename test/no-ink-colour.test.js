// Text shown in a colour space that never paints: a Separation whose
// colorant is /None, or a DeviceN whose colorants are all /None. Viewers
// such as Acrobat draw nothing for it, but pdf.js reads its colour through
// the alternate space, black here, so the line looked printed and a name
// left in it passed as "No leaks found".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, box, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden').map((f) => [f.title, f.recovered]);

const NAME = 'Dana Whitlock';
const SPACES = '/None [/Separation /None /DeviceGray 9 0 R] /AllNone [/DeviceN [/None /None] /DeviceGray 9 0 R] /Spot [/Separation /Blue /DeviceGray 9 0 R]';

// One page: the name blacked out (only the box drawn) on the first line,
// then content. form: content of a form the page can draw as /Fm0.
function onePage(content, form = '') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  for (let n = pdf.next; n < 9; n++) pdf.add('null');
  pdf.add('<< /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>'); // 9: tint 1 is black
  const res = `/Font << /F1 ${font} 0 R >> /ColorSpace << ${SPACES} >>`;
  const fm = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << ${res} >>`, form));
  const page = text(72, 700, 12, 'Witness:') + box(72 + textWidth('Witness: ', 12), 696, textWidth(NAME, 12), 16) + content;
  const c = pdf.add(stream('', page));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << ${res} /XObject << /Fm0 ${fm} 0 R >> >> /Contents ${c} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const line = (s, before = '') => `BT ${before}/F1 12 Tf 72 600 Td (${s}) Tj ET\n`;

test('text in a Separation /None colour is invisible text', async () => {
  const r = await run(onePage(line(`Statement by ${NAME}`, '/None cs 1 sc ')));
  assert.equal(statuses(r).hidden, 'leak');
  assert.deepEqual(hidden(r), [['Invisible text on page 1', `Statement by ${NAME}`]]);
});

test('text in a DeviceN colour whose colorants are all /None is invisible text', async () => {
  const r = await run(onePage(line(NAME, '/AllNone cs 1 1 sc ')));
  assert.deepEqual(hidden(r), [['Invisible text on page 1', NAME]]);
});

test('text in a form drawn while the fill colour is /None is invisible text', async () => {
  const r = await run(onePage('q /None cs 1 sc /Fm0 Do Q\n', line(NAME)));
  assert.deepEqual(hidden(r), [['Invisible text on page 1', NAME]]);
});

test('outlined text (1 Tr) in a /None stroke colour is invisible, filled and outlined (2 Tr) in black is not', async () => {
  const r = await run(onePage(line(NAME, '/None CS 1 SC 1 Tr ') + `BT /None cs 1 sc 0 G 2 Tr /F1 12 Tf 72 500 Td (${NAME} again) Tj ET\n`));
  assert.deepEqual(hidden(r), [['Invisible text on page 1', NAME]]);
});

test('text after the colour is set back, or a spot colour, still passes', async () => {
  const r = await run(onePage(`q /None cs 1 sc Q ${line('The witness arrived at noon.')}` + `BT /None cs 1 sc 0 g /F1 12 Tf 72 550 Td (She left by car.) Tj ET\n` + `BT /Spot cs 1 sc /F1 12 Tf 72 500 Td (Signed in blue.) Tj ET\n`));
  assert.equal(statuses(r).hidden, 'pass');
  assert.deepEqual(hidden(r), []);
});
