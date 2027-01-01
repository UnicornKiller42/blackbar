// Words that a text box or stamp draws, hidden by a row of full block
// characters that the same annotation or a second one draws over them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, box } from '../scripts/make-samples.mjs';

const RECT = '70 590 220 620';
const words = (s = 'Quinn Arbor', state = '0 g ') => text(80, 600, 12, s, state);
const blocks = (n = 10, state = '0 g ', x = 78) => `BT ${state}/F2 12 Tf ${x} 600 Td <${'01'.repeat(n)}> Tj ET\n`;

async function run(aps, { sub = 'FreeText', extra = '' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const map = pdf.add(stream('', '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <01> <2588> endbfchar endcmap end end'));
  const block = pdf.add(`<< /Type /Font /Subtype /TrueType /BaseFont /CourierNew /FirstChar 1 /LastChar 1 /Widths [600] /ToUnicode ${map} 0 R >>`);
  const res = `/Resources << /Font << /F1 ${font} 0 R /F2 ${block} 0 R >> >>`;
  const ids = aps.map((ap) => {
    const form = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [${RECT}] ${res}`, ap));
    return pdf.add(`<< /Type /Annot /Subtype /${sub} /Rect [${RECT}] /F 4 ${extra} /AP << /N ${form} 0 R >> >>`);
  });
  const c = pdf.add(stream('', text(72, 700, 12, 'Statement of the witness follows here.')));
  const pages = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] ${res} /Contents ${c} 0 R /Annots [${ids.map((i) => `${i} 0 R`).join(' ')}] >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return (await audit(pdf.bytes(`/Root ${cat} 0 R`), { pdfjs })).findings.map((f) => `${f.severity}: ${f.title}: ${f.recovered}`);
}

test('words of a text box or stamp under full block characters are a leak', async () => {
  const leak = ['leak: Annotation text under a black box on page 1: Quinn Arbor'];
  for (const sub of ['FreeText', 'Stamp']) {
    assert.deepEqual(await run([words() + blocks()], { sub }), leak, `${sub}, drawn by the same one`);
    assert.deepEqual(await run([words(), blocks()], { sub }), leak, `${sub}, drawn by a second one`);
  }
});

test('blocks that hide no words raise nothing', async () => {
  for (const [name, aps, opts] of [
    ['a progress bar next to its label', [words('Done') + blocks(5, '0 g ', 120)]],
    ['blocks in grey', [words() + blocks(10, '0.6 g ')]],
    ['words printed again on top', [words() + blocks() + words('Quinn Arbor', '0.7 g ')]],
    ['light words on the blocks', [blocks() + words('Quinn Arbor', '0.7 g ')]],
    ['blocks alone', [blocks()]],
    ['blocks on a black box', [box(72, 594, 100, 20) + blocks()]],
    ['a see-through text box', [words(), blocks()], { extra: '/CA 0.3 /ca 0.3' }],
  ]) assert.deepEqual(await run(aps, opts), [], name);
});
