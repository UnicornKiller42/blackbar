// Fifth hunt: how the page interpreter reads form /BBox clips, vertical
// writing, sh with no clip, boxes cut by their clip and Type3 glyphs that
// paint nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text } from '../scripts/make-samples.mjs';

const stream = (data, dict = '') => `<< /Length ${data.length} ${dict}>>\nstream\n${data}\nendstream`;

// One page with Helvetica as F1. fonts: more font entries; res: more
// resources; objs(pdf) adds objects and returns { fonts, res } to add.
function onePage(content, { fonts = '', res = '', objs = null } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const more = objs ? objs(pdf) : {};
  const c = pdf.add(stream(content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R ${fonts}${more.fonts ?? ''}>> ${res}${more.res ?? ''}>> /Contents ${c} 0 R >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

const SECRET = 'Account SECRET-1234 for R. Okafor.';
const VISIBLE = text(72, 600, 12, 'Quarterly summary for the board.');
const LINE = text(100, 700, 14, SECRET);

// A form XObject with the given content and /BBox (and /Matrix).
const form = (content, bbox, extra = '') => (pdf) => {
  const f = pdf.add(stream(content, `/Type /XObject /Subtype /Form /BBox [${bbox}] ${extra}`));
  return { res: `/XObject << /X1 ${f} 0 R >> ` };
};
const helvRes = (pdf) => `/Resources << /Font << /F1 ${pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')} 0 R >> >> `;

// ---------------------------------------------------------------- form /BBox

test('text drawn in a form outside the form /BBox is clipped out of view', async () => {
  const r = await run(onePage(`/X1 Do ${VISIBLE}`, {
    objs: (pdf) => form(LINE, '300 100 350 150', helvRes(pdf))(pdf),
  }));
  const found = of(r, 'hidden').filter((f) => /clipped out of view/.test(f.title));
  assert.equal(found.length, 1);
  assert.match(found[0].recovered, /SECRET-1234/);
});

test('a black box drawn in a form but outside its /BBox does not cover text', async () => {
  const r = await run(onePage(`${LINE}/X1 Do`, { objs: form('0 g 90 690 300 30 re f', '0 0 50 50') }));
  assert.equal(of(r, 'under-box').length, 0);
  assert.equal(statuses(r)['under-box'], 'pass');
});

test('control: a black box inside its form /BBox still covers text', async () => {
  const r = await run(onePage(`${LINE}/X1 Do`, { objs: form('0 g 90 690 300 30 re f', '0 0 612 792') }));
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.match(of(r, 'under-box')[0].recovered, /SECRET-1234/);
});

test('control: text inside its form /BBox is not clipped, also under a form /Matrix', async () => {
  const r = await run(onePage(`/X1 Do ${VISIBLE}`, {
    objs: (pdf) => form(text(0, 10, 14, SECRET), '-10 0 400 40', `/Matrix [1 0 0 1 100 690] ${helvRes(pdf)}`)(pdf),
  }));
  assert.equal(of(r, 'hidden').length, 0);
});

// ---------------------------------------------------------------- vertical writing

// A Type0 font with Identity-V (vertical) encoding; codes 1..16 map to A..P.
function vertical(content) {
  return onePage(content, {
    objs: (pdf) => {
      const tu = pdf.add(stream('/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfrange <0001> <0010> <0041> endbfrange endcmap CMapName currentdict /CMap defineresource pop end end'));
      const fd = pdf.add('<< /Type /FontDescriptor /FontName /MSGothic /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>');
      const cid = pdf.add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /MSGothic /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 /FontDescriptor ${fd} 0 R >>`);
      const v = pdf.add(`<< /Type /Font /Subtype /Type0 /BaseFont /MSGothic /Encoding /Identity-V /DescendantFonts [${cid} 0 R] /ToUnicode ${tu} 0 R >>`);
      return { fonts: `/V1 ${v} 0 R ` };
    },
  });
}
// A column of six letters from (300, 700) down to y 580, 20 pt wide.
const COLUMN = 'BT /V1 20 Tf 300 700 Td <000100020003000400050006> Tj ET ';

test('a vertical column of text under a black box is recovered whole', async () => {
  const r = await run(vertical(`${COLUMN}0 g 285 560 30 150 re f ${VISIBLE}`));
  const found = of(r, 'under-box');
  assert.equal(found.length, 1);
  assert.match(found[0].recovered, /ABCDEF/);
});

test('control: a black box beside a vertical column does not cover it', async () => {
  // Laid out across, the letters B to F would run under this box.
  const r = await run(vertical(`${COLUMN}0 g 330 560 40 150 re f ${VISIBLE}`));
  assert.equal(of(r, 'under-box').length, 0);
});

test('a TJ shift in vertical writing moves the next glyph down the column', async () => {
  // A, then 60 pt further down, B (600..620): the box covers only B.
  const r = await run(vertical(`BT /V1 20 Tf 300 700 Td [<0001> 3000 <0002>] TJ ET 0 g 285 595 30 30 re f ${VISIBLE}`));
  const found = of(r, 'under-box');
  assert.equal(found.length, 1);
  assert.equal(found[0].recovered.replace(/\s/g, ''), 'B');
});

// ---------------------------------------------------------------- sh with no clip

const SHADING = '<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 0 612 0] /Function << /FunctionType 2 /Domain [0 1] /C0 [0 0 0.3] /C1 [0 0 0.1] /N 1 >> /Extend [true true] >>';
const WHITE = text(100, 700, 14, SECRET, '1 1 1 rg ');

test('white text on a gradient that sh paints over the whole page is not white text', async () => {
  const r = await run(onePage(`/Sh0 sh ${WHITE}`, { res: `/Shading << /Sh0 ${SHADING} >> ` }));
  assert.equal(of(r, 'hidden').length, 0);
});

test('white text on a gradient painted by sh in a page-sized form is not white text', async () => {
  const r = await run(onePage(`/X1 Do ${WHITE}`, { objs: form('/Sh0 sh', '0 0 612 792', `/Resources << /Shading << /Sh0 ${SHADING} >> >> `) }));
  assert.equal(of(r, 'hidden').length, 0);
});

test('white text on a near-white gradient that sh paints over the whole page is still white text', async () => {
  const light = SHADING.replace('/C0 [0 0 0.3] /C1 [0 0 0.1]', '/C0 [1 1 1] /C1 [0.97 0.97 0.97]');
  const r = await run(onePage(`/Sh0 sh ${WHITE}`, { res: `/Shading << /Sh0 ${light} >> ` }));
  const found = of(r, 'hidden');
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, 'leak');
  assert.match(found[0].title, /White text/);
});

test('white text on a gradient that is dark at one end and white at the other is still white text', async () => {
  const half = SHADING.replace('/C0 [0 0 0.3] /C1 [0 0 0.1]', '/C0 [0 0 0] /C1 [1 1 1]');
  const r = await run(onePage(`/Sh0 sh ${WHITE}`, { res: `/Shading << /Sh0 ${half} >> ` }));
  assert.match(of(r, 'hidden')[0]?.title ?? '', /White text/);
});

test('white text on a dark radial gradient over the whole page is not white text', async () => {
  const radial = '<< /ShadingType 3 /ColorSpace /DeviceRGB /Coords [300 400 0 300 400 500] /Function << /FunctionType 2 /Domain [0 1] /C0 [0.2 0 0] /C1 [0 0 0.2] /N 1 >> /Extend [true true] >>';
  const r = await run(onePage(`/Sh0 sh ${WHITE}`, { res: `/Shading << /Sh0 ${radial} >> ` }));
  assert.equal(of(r, 'hidden').length, 0);
});

test('control: white text away from a gradient clipped to a small box is still white text', async () => {
  const r = await run(onePage(`q 300 100 50 50 re W n /Sh0 sh Q ${WHITE}`, { res: `/Shading << /Sh0 ${SHADING} >> ` }));
  const found = of(r, 'hidden');
  assert.equal(found.length, 1);
  assert.match(found[0].title, /White text/);
});

test('control: white text before a gradient sh paints over the page is still white text', async () => {
  const r = await run(onePage(`${WHITE}/Sh0 sh`, { res: `/Shading << /Sh0 ${SHADING} >> ` }));
  assert.match(of(r, 'hidden')[0]?.title ?? '', /White text/);
});

// ---------------------------------------------------------------- boxes cut to their clip

test('a black box clipped away from the text does not cover it', async () => {
  const r = await run(onePage(`${LINE}q 0 0 50 50 re W n 0 g 90 690 300 30 re f Q`));
  assert.equal(of(r, 'under-box').length, 0);
});

test('a black box covers only the text inside its clip', async () => {
  const other = text(100, 650, 14, 'Other words in plain view.');
  const r = await run(onePage(`${LINE}${other}q 0 690 612 40 re W n 0 g 90 640 300 80 re f Q`));
  const found = of(r, 'under-box');
  assert.equal(found.length, 1);
  assert.match(found[0].recovered, /SECRET-1234/);
  assert.doesNotMatch(found[0].recovered, /Other/);
});

// ---------------------------------------------------------------- Type3 empty glyphs

// A Type3 font T3: a is a filled square, b paints nothing, c paints nothing
// and is a space. ToUnicode: a -> A, b -> S, c -> space.
const type3 = (pdf) => {
  const sq = pdf.add(stream('1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f'));
  const nil = pdf.add(stream('1000 0 0 0 0 0 d1'));
  const sp = pdf.add(stream('1000 0 0 0 0 0 d1'));
  const tu = pdf.add(stream('/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def 1 begincodespacerange <00> <FF> endcodespacerange 3 beginbfchar <61> <0041> <62> <0053> <63> <0020> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end'));
  const t3 = pdf.add(`<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /sq ${sq} 0 R /nil ${nil} 0 R /sp ${sp} 0 R >> /Encoding << /Type /Encoding /Differences [97 /sq /nil /sp] >> /FirstChar 97 /LastChar 99 /Widths [1000 1000 1000] /ToUnicode ${tu} 0 R /Resources << >> >>`);
  return { fonts: `/T3 ${t3} 0 R ` };
};

test('text in Type3 glyphs that paint nothing is hidden text', async () => {
  const r = await run(onePage(`BT /T3 14 Tf 0 g 100 700 Td (bbbcbbb) Tj ET ${VISIBLE}`, { objs: type3 }));
  const found = of(r, 'hidden');
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, 'leak');
  assert.match(found[0].title, /Text drawn with empty glyphs on page 1/);
  assert.match(found[0].recovered, /SSS SSS/);
  assert.doesNotMatch(found[0].detail, /\bsafe/i);
});

test('control: Type3 glyphs that paint, alone or mixed with empty ones, are not hidden text', async () => {
  const r = await run(onePage(`BT /T3 14 Tf 0 g 100 700 Td (aaaa) Tj ET BT /T3 14 Tf 0 g 100 650 Td (abba) Tj ET ${VISIBLE}`, { objs: type3 }));
  assert.equal(of(r, 'hidden').length, 0);
});

test('control: an empty Type3 glyph used as a space is not hidden text', async () => {
  const r = await run(onePage(`BT /T3 14 Tf 0 g 100 700 Td (acaca) Tj ET ${VISIBLE}`, { objs: type3 }));
  assert.equal(of(r, 'hidden').length, 0);
});
