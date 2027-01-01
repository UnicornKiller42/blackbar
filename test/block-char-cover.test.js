// A row of full block characters (U+2588) laid over a name hides it like a
// black box: a text box with ████ dropped on the words in an editor. Block
// characters typed in place of a name hide nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth, stream } from '../scripts/make-samples.mjs';

const NAME = 'Quinn Arbor';
const LEAD = 'The witness is ';
const X = 72 + textWidth(LEAD, 12);
const LINE = text(72, 600, 12, `${LEAD}${NAME} of Leeds.`);
// n blocks from x, each 7.2 pt wide at 12 pt.
const blocks = (x, y, n, extra = '0 g ') => `BT /F2 12 Tf ${extra}${x} ${y} Td <${'01'.repeat(n)}> Tj ET\n`;

async function run(content) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const map = pdf.add(stream('', '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def 1 begincodespacerange <00> <FF> endcodespacerange 2 beginbfchar <01> <2588> <02> <2591> endbfchar endcmap end end'));
  const block = pdf.add(`<< /Type /Font /Subtype /TrueType /BaseFont /CourierNew /FirstChar 1 /LastChar 2 /Widths [600 600] /ToUnicode ${map} 0 R >>`);
  const c = pdf.add(stream('', content));
  const pages = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R /F2 ${block} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const r = await audit(pdf.bytes(`/Root ${pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`)} 0 R`), { pdfjs });
  return r.findings.map((f) => `${f.severity}: ${f.title}: ${f.recovered}`);
}

test('block characters laid over a name are a leak', async () => {
  assert.deepEqual(await run(LINE + blocks(X - 1, 600, 10)), [`leak: Text under a black box on page 1: ${NAME}`]);
});

test('controls: blocks in place of a name, beside it, shaded or printed twice', async () => {
  const at = (n) => 72 + textWidth(LEAD, 12) + n;
  for (const [name, content] of Object.entries({
    'in place of the name': text(72, 600, 12, LEAD) + blocks(X, 600, 9) + text(at(66), 600, 12, 'of Leeds.'),
    'on the next line': LINE + blocks(X, 586, 10),
    'light shade characters': LINE + blocks(X, 600, 10).replaceAll('01', '02'),
    'printed twice for bold': text(72, 600, 12, LEAD) + blocks(X, 600, 9) + blocks(X + 0.3, 600, 9),
    'a progress bar': text(72, 600, 12, 'Done ') + blocks(110, 600, 12) + text(210, 600, 12, '80%', '0 g '),
  })) assert.deepEqual(await run(content), [], name);
});
