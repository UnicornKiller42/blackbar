// Two covers in annotations: a black box over letters of a Type3 font that
// set their own colour, and a text box with full block characters over a name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, box } from '../scripts/make-samples.mjs';

const RECT = '70 596 170 612';
const SHOWN = text(72, 700, 12, 'Statement of the witness follows here.');
const NAME = text(72, 600, 12, 'Quinn Arbor', '0 g ');
const BAR = box(70, 596, 100, 16);
const cmap = (chars) => `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def 1 begincodespacerange <00> <FF> endcodespacerange ${chars} endcmap end end`;

async function run(annots, content = SHOWN) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const blockMap = pdf.add(stream('', cmap('1 beginbfchar <01> <2588> endbfchar')));
  const block = pdf.add(`<< /Type /Font /Subtype /TrueType /BaseFont /CourierNew /FirstChar 1 /LastChar 1 /Widths [600] /ToUnicode ${blockMap} 0 R >>`);
  // Every capital is a red block that sets its colour itself (d0).
  const glyph = pdf.add(stream('', '600 0 d0 1 0 0 rg 0 0 500 700 re f'));
  const capsMap = pdf.add(stream('', cmap('1 beginbfrange <41> <5A> <0041> endbfrange')));
  const type3 = pdf.add(`<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a ${glyph} 0 R >> /Encoding << /Type /Encoding /Differences [65 ${'/a '.repeat(26)}] >> /FirstChar 65 /LastChar 90 /Widths [${'600 '.repeat(26)}] /Resources << >> /ToUnicode ${capsMap} 0 R >>`);
  const res = `/Resources << /Font << /F1 ${font} 0 R /F2 ${block} 0 R /F3 ${type3} 0 R >> >>`;
  const ids = annots.map(({ sub = 'Stamp', ap }) => {
    const form = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [${RECT}] ${res}`, ap));
    return pdf.add(`<< /Type /Annot /Subtype /${sub} /Rect [${RECT}] /F 4 /AP << /N ${form} 0 R >> >>`);
  });
  const c = pdf.add(stream('', content));
  const pages = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] ${res} /Contents ${c} 0 R /Annots [${ids.map((i) => `${i} 0 R`).join(' ')}] >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return (await audit(pdf.bytes(`/Root ${cat} 0 R`), { pdfjs })).findings.map((f) => `${f.severity}: ${f.title}: ${f.recovered}`);
}

const RED = 'BT /F3 12 Tf 72 600 Td (QUINN) Tj ET\n';
const LEAK = ['leak: Annotation text under a black box on page 1: QUINN'];
test('letters that set their own colour are a leak under a black box, not on one', async () => {
  assert.deepEqual(await run([{ ap: RED + BAR }]), LEAK);
  assert.deepEqual(await run([{ ap: RED }, { ap: BAR }]), LEAK);
  assert.deepEqual(await run([{ ap: BAR + RED }]), []);
});

const blocks = (n, state = '0 g ', x = 71) => `BT ${state}/F2 12 Tf ${x} 600 Td <${'01'.repeat(n)}> Tj ET\n`;
test('a text box or stamp of full block characters over a name is a leak', async () => {
  for (const [sub, kind] of [['FreeText', 'text box'], ['Stamp', 'stamp']]) {
    assert.deepEqual(await run([{ sub, ap: blocks(10) }], SHOWN + NAME), [`leak: Black ${kind} annotation over text on page 1: Quinn Arbor`]);
  }
});

test('blocks over blank paper, beside the words, in grey or with the words printed again raise nothing', async () => {
  const FreeText = (ap) => [{ sub: 'FreeText', ap }];
  assert.deepEqual(await run(FreeText(blocks(10))), []);
  assert.deepEqual(await run(FreeText(blocks(3, '0 g ', 142)), SHOWN + NAME), []);
  assert.deepEqual(await run(FreeText(blocks(10, '0.6 g ')), SHOWN + NAME), []);
  assert.deepEqual(await run(FreeText(blocks(10) + text(72, 600, 12, 'Quinn Arbor', '0.7 g ')), SHOWN + NAME), []);
});
