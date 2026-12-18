// Tag text on the marked content that draws a black box: a tool that paints
// the box in place of a name can keep the name as the box's actual text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit, markedTags } from '../src/audit.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r) => r.findings.filter((f) => f.check === 'outside');
const TITLE = 'Tag text on a black box spells out covered words on page 1';

const NAME = 'Dana Whitlock';
const BODY = text(72, 740, 12, 'Witness statement') + text(72, 680, 12, 'The witness arrived at noon.');
const LINE = text(72, 700, 12, 'Witness:');
const BAR = box(72 + textWidth('Witness: ', 12), 696, textWidth(NAME, 12), 16);

// One tagged page; struct: the entries of one structure element on it.
function build(content, { struct = null, xobjects = '' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const xo = typeof xobjects === 'function' ? xobjects(pdf) : xobjects;
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> ${xo} >> /Contents ${pdf.add(stream('', content))} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  let tree = '';
  if (struct) {
    const root = pdf.reserve();
    const el = pdf.add(`<< /Type /StructElem /S /Span /P ${root} 0 R /Pg ${pageN} 0 R ${struct} >>`);
    pdf.set(root, `<< /Type /StructTreeRoot /K [${el} 0 R] >>`);
    tree = `/StructTreeRoot ${root} 0 R`;
  }
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /MarkInfo << /Marked true >> ${tree} >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const leakOf = async (bytes) => {
  const f = of(await run(bytes));
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, TITLE);
  assert.equal(f[0].recovered, NAME);
  assert.match(f[0].detail, /"dana", "whitlock"/);
  return f[0];
};
const warnOf = async (bytes) => {
  const f = of(await run(bytes));
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  return f[0];
};

test('actual text on the span that draws the box is a leak', async () => {
  await leakOf(build(BODY + LINE + `/Span << /ActualText (${NAME}) >> BDC\n` + BAR + 'EMC\n'));
});

test('expansion text on an outer span, with the box in a nested sequence, is a leak', async () => {
  await leakOf(build(BODY + LINE + `/P << /MCID 0 >> BDC EMC /Span << /E (${NAME}) >> BDC /Artifact BMC\n` + BAR + 'EMC EMC\n'));
});

test('a box drawn by a form inside the span counts', async () => {
  const bytes = build(BODY + LINE + `/Span << /ActualText (${NAME}) >> BDC /Fm1 Do EMC\n`, {
    xobjects: (pdf) => `/XObject << /Fm1 ${pdf.add(stream('/Type /XObject /Subtype /Form /BBox [0 0 612 792]', BAR))} 0 R >>`,
  });
  await leakOf(bytes);
});

test('a structure element that names the box by MCID is a leak', async () => {
  await leakOf(build(BODY + LINE + '/Span << /MCID 0 >> BDC\n' + BAR + 'EMC\n', { struct: `/K 0 /ActualText (${NAME})` }));
  const content = BODY + LINE + '/P << /MCID 0 >> BDC EMC /Span << /MCID 1 >> BDC\n' + BAR + 'EMC\n';
  await leakOf(build(content, { struct: `/K [<< /Type /MCR /MCID 1 >>] /Alt (${NAME})` }));
});

test('inline image data before the span does not throw off the count', async () => {
  const img = 'q 10 0 0 10 400 400 cm BI /W 2 /H 1 /CS /G /BPC 8 ID \xffB\x44C EI Q\n';
  await leakOf(build(BODY + LINE + img + `/Span << /ActualText (${NAME}) >> BDC\n` + BAR + 'EMC\n'));
});

test('a label such as Redacted on the box stays a warning', async () => {
  const f = await warnOf(build(BODY + LINE + '/Span << /ActualText ([REDACTED]) >> BDC\n' + BAR + 'EMC\n'));
  assert.equal(f.recovered, '[REDACTED]');
});

test('tag text whose words all show raises nothing', async () => {
  const r = await run(build(BODY + LINE + '/Span << /ActualText (Witness) >> BDC\n' + BAR + 'EMC\n'));
  assert.equal(of(r).length, 0);
});

test('tag text elsewhere on a page with a box stays a warning', async () => {
  await warnOf(build(BODY + LINE + BAR + `/Span << /ActualText (${NAME}) >> BDC\n` + text(72, 600, 12, 'x') + 'EMC\n'));
  await warnOf(build(BODY + LINE + '/Span << /MCID 0 >> BDC\n' + BAR + 'EMC /Span << /MCID 1 >> BDC EMC\n', { struct: `/K 1 /ActualText (${NAME})` }));
});

test('alternate text on a chart and a box off any text line stay warnings', async () => {
  const chart = '/Figure << /Alt (Bar chart of quarterly revenue) >> BDC\n0 g 300 300 20 80 re f 0.8 0 0 rg 330 300 20 60 re f\nEMC\n';
  await warnOf(build(BODY + chart));
  await warnOf(build(BODY + `/Figure << /Alt (${NAME}) >> BDC\n` + box(300, 300, 100, 100) + 'EMC\n'));
});

test('marked sequences are counted as pdf.js counts them', () => {
  const { count, tags } = markedTags(
    '% /Span << /ActualText (no) >> BDC\n/A BMC (BDC) Tj EMC /Span << /ActualText (one) /Nested << /X 1 >> >> BDC EMC\n' +
      'BI /W 1 /H 1 ID BDC EI\n/OC /L1 BDC EMC <</E<4869>>>BDC EMC',
  );
  assert.equal(count, 4);
  assert.deepEqual([...tags], [[1, ['one']], [3, ['Hi']]]);
});
