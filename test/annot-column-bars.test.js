// Stamps and text boxes with a black bar down a column of names, taller than
// it is wide, and a picture that can't be read next to a box that hides
// nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, box } from '../scripts/make-samples.mjs';

const RECT = '70 400 500 700';
const FIRST = ['Quinn Arbor', 'Bertha Holm', 'Carla Dietz', 'Doris Evans', 'Egon Fuchs', 'Frida Gross', 'Hanna Iller', 'Jonas Kranz'];
const LAST = ['Milo Fenwick', 'Nora Lind', 'Otto Maier', 'Paula Nord', 'Rosa Pohl', 'Simon Quast', 'Tessa Roth', 'Ulla Stein'];
const column = (x, names) => names.map((n, i) => text(x, 660 - 16 * i, 12, n, '0 g ')).join('');
const PAGE = column(80, FIRST) + column(200, FIRST.map(() => 'present')) + column(300, LAST);

async function run(ap, subtype = 'Stamp') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const im = pdf.add(stream('/Type /XObject /Subtype /Image /ColorSpace /DeviceGray /BitsPerComponent 8 /Width 4 /Height 1 /Filter /DCTDecode', 'no picture'));
  const form = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [${RECT}] /Resources << /XObject << /Im1 ${im} 0 R >> >>`, ap));
  const a = pdf.add(`<< /Type /Annot /Subtype /${subtype} /Rect [${RECT}] /F 4 /AP << /N ${form} 0 R >> >>`);
  const c = pdf.add(stream('', PAGE));
  const pages = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${a} 0 R] >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return (await audit(pdf.bytes(`/Root ${cat} 0 R`), { pdfjs })).findings.map((f) => `${f.severity}: ${f.title}: ${f.recovered}`);
}

test('black bars down two columns of names are a leak with every name', async () => {
  for (const [subtype, kind] of [['Stamp', 'stamp'], ['FreeText', 'text box']]) {
    const r = await run(box(78, 540, 75, 135) + box(298, 540, 75, 135), subtype);
    assert.equal(r.length, 1, kind);
    assert.ok(r[0].startsWith(`leak: Black ${kind} annotation over text on page 1: `), r[0]);
    for (const name of [...FIRST, ...LAST]) assert.ok(r[0].includes(name), name);
    assert.ok(!r[0].includes('present'));
  }
});

test('an upright stroke of a drawn letter over words raises nothing', async () => {
  assert.deepEqual(await run(box(90, 500, 12, 175) + box(140, 500, 12, 175)), []);
});

test('a picture that cannot be read is a warning next to a box over blank paper too', async () => {
  const picture = 'q 72 0 0 14 78 657 cm /Im1 Do Q\n';
  const warn = ['warn: Unread picture in an annotation over text on page 1: Quinn Arbor'];
  assert.deepEqual(await run(picture), warn);
  assert.deepEqual(await run(picture + box(400, 420, 60, 20, 1)), warn);
  assert.deepEqual(await run(picture + box(400, 420, 60, 20)), warn);
});
