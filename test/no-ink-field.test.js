// A form field's value drawn in a colour that paints nothing: a Separation
// whose colorant is /None. Viewers such as Acrobat show an empty field, but
// pdf.js reads the colour through the alternate space, black here, so the
// value looked printed and the file passed as "No leaks found", where the
// same value drawn white is Hidden text in a form field.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, pdfString } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden').map((f) => [f.title, f.recovered]);

const NAME = 'Dana Whitlock';
const SPACES = '/None [/Separation /None /DeviceGray 9 0 R] /Spot [/Separation /Blue /DeviceGray 9 0 R]';

// One page with a text field whose value is NAME, its appearance drawing
// `content`. form: content of a form the appearance can draw as /Fm0.
// subtype: Square for a square annotation instead; under: text the page
// prints under it; field: the field's type, /Tx unless given.
function fieldPage(content, form = '', { subtype = 'Widget', under, field = '/FT /Tx' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  for (let n = pdf.next; n < 9; n++) pdf.add('null');
  pdf.add('<< /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>'); // 9: tint 1 is black
  const res = `/Font << /Helv ${font} 0 R >> /ColorSpace << ${SPACES} >>`;
  const fm = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 300 36] /Resources << ${res} >>`, form));
  const pg = pdf.reserve();
  const ap = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 300 36] /Resources << ${res} /XObject << /Fm0 ${fm} 0 R >> >>`, `/Tx BMC ${content} EMC`));
  const kind = subtype === 'Widget' ? `${field} /T (witness) /V ${pdfString(NAME)} /DA (/Helv 11 Tf 0 g)` : '/C [0 0 0] /IC [0 0 0]';
  const w = pdf.add(`<< /Type /Annot /Subtype /${subtype} ${kind} /Rect [150 650 450 686] /F 4 /P ${pg} 0 R /AP << /N ${ap} 0 R >> >>`);
  const c = pdf.add(stream('', text(72, 700, 11, 'Witness') + (under ? text(160, 662, 11, under) : '')));
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R /AcroForm << /Fields [${w} 0 R] /DR << /Font << /Helv ${font} 0 R >> >> >> >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${w} 0 R] >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const value = (before = '') => `BT ${before}/Helv 11 Tf 4 12 Td ${pdfString(NAME)} Tj ET`;

test("a field's value drawn in a Separation /None colour is hidden text in a form field", async () => {
  const r = await run(fieldPage(value('/None cs 1 sc ')));
  assert.equal(statuses(r).hidden, 'leak');
  assert.deepEqual(hidden(r), [['Hidden text in a form field on page 1', NAME]]);
});

test("a field's value in a form its appearance draws in a /None colour is hidden text in a form field", async () => {
  const r = await run(fieldPage('q /None cs 1 sc /Fm0 Do Q', value()));
  assert.deepEqual(hidden(r), [['Hidden text in a form field on page 1', NAME]]);
});

test("a field's value drawn after the colour is set back, or in a spot colour, still passes", async () => {
  for (const content of [`q /None cs 1 sc Q ${value()}`, value('/None cs 1 sc 0 g '), value('/Spot cs 1 sc '), value('/None cs 1 sc 0 G 2 Tr ')]) {
    const r = await run(fieldPage(content));
    assert.equal(statuses(r).hidden, 'pass', content);
    assert.deepEqual(hidden(r), [], content);
  }
});

// A fill the field's appearance paints in a /None colour shows nothing, so
// it is no coloured background under a white value and covers no text,
// while a black one still does. The README and How redactions leak say so.
test("a white value on a field background filled in a /None colour is hidden text in a form field", async () => {
  const r = await run(fieldPage(`/None cs 1 sc 0 0 300 36 re f BT 1 g /Helv 11 Tf 4 12 Td ${pdfString(NAME)} Tj ET`));
  assert.equal(statuses(r).hidden, 'leak');
  assert.deepEqual(hidden(r), [['Hidden text in a form field on page 1', NAME]]);
});

test('a field or square annotation filled in a /None colour over text covers nothing, a black one does', async () => {
  const titles = async (fill, subtype) => {
    const r = await run(fieldPage(`${fill} 0 0 300 36 re f`, '', { subtype, under: 'Secret Name' }));
    return r.findings.filter((f) => f.check === 'unapplied').map((f) => f.title);
  };
  assert.deepEqual(await titles('/None cs 1 sc', 'Widget'), []);
  assert.deepEqual(await titles('0 g', 'Widget'), ['Black form field over text on page 1']);
  assert.deepEqual(await titles('/None cs 1 sc', 'Square'), []);
  assert.deepEqual(await titles('0 g', 'Square'), ['Black square annotation over text on page 1']);
});

// The value a list or combo box shows is drawn in its appearance like a
// text field's, and viewers show the field empty when it paints nothing,
// so it is hidden text in a form field too. A check box is left out.
const CHOICES = [`/FT /Ch /Ff 131072 /Opt [${pdfString(NAME)}]`, `/FT /Ch /Opt [${pdfString(NAME)} (Other)]`];

test("a list or combo box value drawn in a /None colour or white is hidden text in a form field", async () => {
  for (const field of CHOICES) {
    for (const content of [value('/None cs 1 sc '), value('1 g ')]) {
      const r = await run(fieldPage(content, '', { field }));
      assert.equal(statuses(r).hidden, 'leak', `${field} ${content}`);
      assert.deepEqual(hidden(r), [['Hidden text in a form field on page 1', NAME]], `${field} ${content}`);
    }
    const r = await run(fieldPage(value('0 g '), '', { field }));
    assert.equal(statuses(r).hidden, 'pass', field);
  }
});

test('a check box drawn in a /None colour still passes', async () => {
  const r = await run(fieldPage(value('/None cs 1 sc '), '', { field: '/FT /Btn' }));
  assert.deepEqual(hidden(r), []);
});
