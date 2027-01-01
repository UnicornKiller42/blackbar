// Text under boxes: form field values and comment text under a box.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { MAX_PAGE_BANDS, MAX_ANNOT_BANDS, walkOperatorList } from '../src/audit-ops.js';
import { Pdf, text, box, textWidth } from '../scripts/make-samples.mjs';
import { markRects } from '../src/viewer.js';
import { recoveredLabel } from '../src/app.js';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

// One page with the given content stream and annotation dicts.
function page(content, annots = [], fields = false) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const ids = annots.map((a) => pdf.add(typeof a === 'function' ? a(pdf) : a));
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesN = pdf.reserve();
  const annotsKey = ids.length ? ` /Annots [${ids.map((n) => `${n} 0 R`).join(' ')}]` : '';
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R${annotsKey} >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const form = fields ? ` /AcroForm << /Fields [${ids.map((n) => `${n} 0 R`).join(' ')}] >>` : '';
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R${form} >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const field = (rect, value, flags = 4) =>
  `<< /Type /Annot /Subtype /Widget /FT /Tx /T (f) /V (${value}) /Rect [${rect.join(' ')}] /F ${flags} >>`;
const BLACK = text(72, 400, 12, 'Body text on the page.') + box(70, 688, 140, 26);

test('a text field value under a black box is a leak', async () => {
  const r = await run(page(BLACK, [field([72, 690, 200, 712], 'Dana Whitlock')], true));
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Form field text under a box on page 1');
  assert.equal(f[0].recovered, 'Dana Whitlock');
  assert.equal(statuses(r)['under-box'], 'leak');
});

test('a hidden field with a value under a box still counts', async () => {
  const r = await run(page(BLACK, [field([72, 690, 200, 712], 'SSN 078-05-1120', 2)], true));
  assert.deepEqual(of(r, 'under-box').map((x) => x.recovered), ['SSN 078-05-1120']);
});

test('a sticky note and a FreeText comment under a box are leaks', async () => {
  const r = await run(
    page(BLACK, [
      '<< /Type /Annot /Subtype /Text /Contents (Real name is Ola Brandt) /Rect [80 692 100 712] >>',
      '<< /Type /Annot /Subtype /FreeText /Contents (Account 5521) /DA (/Helv 12 Tf 0 g) /Rect [72 690 200 712] >>',
    ]),
  );
  const f = of(r, 'under-box');
  assert.equal(f.length, 2);
  for (const x of f) assert.equal(x.title, 'Comment text under a box on page 1');
  assert.deepEqual(f.map((x) => x.recovered).sort(), ['Account 5521', 'Real name is Ola Brandt']);
});

test('a field under an unapplied redaction mark is a leak', async () => {
  const r = await run(
    page(text(72, 400, 12, 'Body.'), [
      field([72, 690, 200, 712], 'Case 7731'),
      '<< /Type /Annot /Subtype /Redact /Rect [70 688 210 714] >>',
    ], false),
  );
  assert.deepEqual(of(r, 'under-box').map((x) => x.recovered), ['Case 7731']);
});

test('a field beside the box is not reported', async () => {
  const r = await run(page(BLACK, [field([300, 690, 450, 712], 'Dana Whitlock')], true));
  assert.equal(of(r, 'under-box').length, 0);
  assert.equal(statuses(r)['under-box'], 'pass');
});

test('an empty field under a box is not reported', async () => {
  const r = await run(page(BLACK, [field([72, 690, 200, 712], '')], true));
  assert.equal(of(r, 'under-box').length, 0);
  assert.equal(statuses(r)['under-box'], 'pass');
});

test('a field on a light form background is not reported', async () => {
  const r = await run(page(text(72, 400, 12, 'Body.') + box(70, 688, 140, 26, 0.9), [field([72, 690, 200, 712], 'Dana Whitlock')], true));
  assert.equal(of(r, 'under-box').length, 0);
});

// ---- real-producer patterns (PDFKit on macOS): appearance streams drawn on
// top of the page, annotation order, marks PDFKit applies when it saves

// An appearance stream (Form XObject) of w x h with its own Helvetica.
function ap(pdf, w, h, content) {
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  return pdf.add(`<< /Type /XObject /Subtype /Form /BBox [0 0 ${w} ${h}] /Resources << /Font << /F1 ${font} 0 R >> >> /Length ${content.length} >>\nstream\n${content}\nendstream`);
}
// A filled text field at [x y x+w y+h] whose appearance draws a background
// of grey g and, unless shown is false, its value in black, or in white on a
// dark background.
const apField = (x, y, w, h, value, { g = 1, shown = true } = {}) => (pdf) => {
  const n = ap(pdf, w, h, `${g} g 0 0 ${w} ${h} re f${shown ? ` BT /F1 10 Tf ${g < 0.5 ? 1 : 0} g 3 6 Td (${value}) Tj ET` : ''}`);
  return `<< /Type /Annot /Subtype /Widget /FT /Tx /T (f${x}) /V (${value}) /Rect [${x} ${y} ${x + w} ${y + h}] /F 4 /AP << /N ${n} 0 R >> >>`;
};
// A black Square annotation whose appearance fills its rect.
const apSquare = (x, y, w, h) => (pdf) => {
  const n = ap(pdf, w, h, `0 g 0 0 ${w} ${h} re f`);
  return `<< /Type /Annot /Subtype /Square /C [0 0 0] /IC [0 0 0] /Rect [${x} ${y} ${x + w} ${y + h}] /F 4 /AP << /N ${n} 0 R >> >>`;
};
const BAND = text(72, 400, 12, 'Body text on the page.') + box(36, 700, 540, 56, 0.1);

test('a filled field drawn on a dark header band is not under a box', async () => {
  const r = await run(page(BAND, [apField(46, 708, 260, 20, 'Kim Doe'), apField(330, 708, 200, 20, 'Ref 12', { g: 0.15 })], true));
  assert.deepEqual(of(r, 'under-box'), []);
});

test('a field on a dark band whose appearance shows no value is still reported', async () => {
  const r = await run(page(BAND, [apField(46, 708, 260, 20, 'Kim Doe', { shown: false })], true));
  assert.deepEqual(of(r, 'under-box').map((x) => x.recovered), ['Kim Doe']);
});

test('a field under a black Square annotation drawn after it is reported', async () => {
  const r = await run(page(text(72, 400, 12, 'Body.'), [apField(330, 708, 200, 20, 'Ref 12'), apSquare(325, 704, 210, 28)], true));
  assert.deepEqual(of(r, 'under-box').map((x) => x.recovered), ['Ref 12']);
});

test('a field under a black Square annotation is reported whatever the order', async () => {
  // pdf.js draws fields last, PDFKit (Preview) in /Annots order: either may hide it.
  const r = await run(page(text(72, 400, 12, 'Body.'), [apSquare(325, 704, 210, 28), apField(330, 708, 200, 20, 'Ref 12')], true));
  assert.deepEqual(of(r, 'under-box').map((x) => x.recovered), ['Ref 12']);
});

test('a dark field beside another field does not hide it', async () => {
  const r = await run(page(text(72, 400, 12, 'Body.'), [apField(330, 708, 200, 20, 'Ref 12'), apField(320, 700, 220, 36, 'Big', { g: 0.1 })], true));
  assert.deepEqual(of(r, 'under-box'), []);
});

const apFreeText = (x, y, w, h, value) => (pdf) => {
  const n = ap(pdf, w, h, `BT /F1 10 Tf 0 g 3 10 Td (${value}) Tj ET`);
  return `<< /Type /Annot /Subtype /FreeText /Contents (${value}) /DA (/Helv 10 Tf 0 g) /Rect [${x} ${y} ${x + w} ${y + h}] /F 4 /AP << /N ${n} 0 R >> >>`;
};

test('a comment under a black Square drawn after it is reported, not one drawn on top', async () => {
  const body = text(72, 400, 12, 'Body.');
  const under = await run(page(body, [apFreeText(330, 600, 180, 30, 'Seen by Ola'), apSquare(325, 596, 190, 38)]));
  assert.deepEqual(of(under, 'under-box').map((x) => x.recovered), ['Seen by Ola']);
  const over = await run(page(body, [apSquare(325, 596, 190, 38), apFreeText(330, 600, 180, 30, 'Seen by Ola')]));
  assert.deepEqual(of(over, 'under-box'), []);
});

test('a FreeText comment showing its text on a dark band is not reported', async () => {
  const freeText = (pdf) => {
    const n = ap(pdf, 180, 30, 'BT /F1 10 Tf 1 g 3 10 Td (Seen by the lead) Tj ET');
    return `<< /Type /Annot /Subtype /FreeText /Contents (Seen by the lead) /DA (/Helv 10 Tf 1 g) /Rect [380 710 560 740] /F 4 /AP << /N ${n} 0 R >> >>`;
  };
  const r = await run(page(BAND, [freeText]));
  assert.deepEqual(of(r, 'under-box'), []);
});

// PDFKit applies Redact marks when it saves (text, drawings and image pixels
// under them go), but keeps the annotation with a half-black appearance.
const redactAp = (x, y, w, h) => (pdf) => {
  const gs = pdf.add('<< /Type /ExtGState /ca 0.5 >>');
  const n = pdf.add(`<< /Type /XObject /Subtype /Form /BBox [0 0 ${w} ${h}] /Resources << /ExtGState << /G ${gs} 0 R >> >> /Length 26 >>\nstream\n/G gs 0 g 0 0 ${w} ${h} re f\nendstream`);
  return `<< /Type /Annot /Subtype /Redact /Rect [${x} ${y} ${x + w} ${y + h}] /F 4 /AP << /N ${n} 0 R >> >>`;
};

test('a Redact mark over a line PDFKit already cut is not reported', async () => {
  // One text run with the cut-out word replaced by a gap, as PDFKit writes it.
  const left = 'Project codename:';
  const content = `BT /F1 12 Tf 72 500 Td [(${left}) -6667 (stays internal)] TJ ET\n`;
  const r = await run(page(content, [redactAp(72 + textWidth(left, 12) + 4, 497, 72, 16)]));
  assert.deepEqual(of(r, 'unapplied'), []);
});

test('the same Redact mark over the whole line is still a leak', async () => {
  const left = 'Project codename:';
  const content = text(72, 500, 12, `${left} HERON-77 stays internal`);
  const r = await run(page(content, [redactAp(72 + textWidth(left, 12) + 4, 497, 60, 16)]));
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.match(f[0].recovered, /HERON-77/);
});

test('a Redact mark over an image beside a cut line still warns', async () => {
  const left = 'Project codename:';
  const content = `BT /F1 12 Tf 72 500 Td [(${left}) -6667 (stays internal)] TJ ET\n` +
    `q 70 0 0 14 ${72 + textWidth(left, 12) + 5} 497 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \x00 EI Q\n`;
  const r = await run(page(content, [redactAp(72 + textWidth(left, 12) + 4, 497, 72, 16)]));
  assert.deepEqual(of(r, 'unapplied').map((x) => x.severity), ['warn']);
});

test('a blue marker stroke over text is not a black annotation; a black one is', async () => {
  const ink = (c) => `<< /Type /Annot /Subtype /Ink /C [${c}] /BS << /W 10 >> /InkList [[72 404 260 404]] /Rect [67 394 265 414] /F 4 >>`;
  const body = text(72, 400, 12, 'Quarterly budget review line.');
  assert.deepEqual(of(await run(page(body, [ink('0 0 1')])), 'unapplied'), []);
  assert.equal(of(await run(page(body, [ink('0 0 0')])), 'unapplied').length, 1);
});

// ---- Ink geometry: a pen line through a word leaves it readable

const BODY = text(72, 400, 12, 'Quarterly budget review line.');
// The /Rect is padded well past the stroke so that the glyphs count as under
// it and only the stroke geometry decides. w null: no /BS (pdf.js: 1 pt).
const inkAnnot = (w, lists) => {
  const pad = 10;
  const xs = lists.flat().filter((_, i) => i % 2 === 0);
  const ys = lists.flat().filter((_, i) => i % 2 === 1);
  const rect = [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad];
  const bs = w === null ? '' : ` /BS << /W ${w} >>`;
  return `<< /Type /Annot /Subtype /Ink /C [0 0 0]${bs} /InkList [${lists.map((l) => `[${l.join(' ')}]`).join(' ')}] /Rect [${rect.join(' ')}] /F 4 >>`;
};

test('a thin black ink line across a word is not reported', async () => {
  const x0 = 72 + textWidth('Quarterly ', 12);
  const x1 = x0 + textWidth('budget', 12);
  for (const w of [null, 1, 2]) {
    const r = await run(page(BODY, [inkAnnot(w, [[x0, 404, x1, 404]])]));
    assert.deepEqual(of(r, 'unapplied'), [], `width ${w}`);
  }
});

test('a thick black marker stroke over a word is a leak', async () => {
  const x0 = 72 + textWidth('Quarterly ', 12);
  const x1 = x0 + textWidth('budget', 12);
  const r = await run(page(BODY, [inkAnnot(10, [[x0 + 2, 404, x1 - 2, 404]])]));
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Black ink drawing annotation over text on page 1');
  assert.equal(f[0].recovered, 'budget');
});

test('a dense black scribble of thin strokes over a word is a leak', async () => {
  const x0 = 72 + textWidth('Quarterly ', 12);
  const x1 = x0 + textWidth('budget', 12);
  const zig = [];
  for (let x = x0 + 0.5, up = false; x <= x1 - 0.5; x += 1.2, up = !up) zig.push(+x.toFixed(2), up ? 411 : 397);
  const r = await run(page(BODY, [inkAnnot(1.5, [zig])]));
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, 'budget');
});

test('a Redact mark over no text warns without claiming it was never applied', async () => {
  const r = await run(page(BODY, ['<< /Type /Annot /Subtype /Redact /Rect [300 600 420 630] /F 4 >>']));
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.equal(f[0].title, 'Redaction mark over no text on page 1');
  assert.match(f[0].detail, /still in the file/);
  assert.doesNotMatch(f[0].detail, /never applied/);
  assert.match(f[0].detail, /image or drawing/);
});

// ---- annotations drawn over a name: covers and controls

const NAME_LINE = text(72, 400, 12, 'Witness: Dana Whitlock, 12 Elm Road.');
const NAME_X0 = 72 + textWidth('Witness: ', 12);
const NAME_X1 = NAME_X0 + textWidth('Dana Whitlock', 12);
const NAME_RECT = [NAME_X0 - 1, 396, NAME_X1 + 1, 412];
const RECT = `/Rect [${NAME_RECT.join(' ')}]`;
const QUADS = `/QuadPoints [${NAME_RECT[0]} 412 ${NAME_RECT[2]} 412 ${NAME_RECT[0]} 396 ${NAME_RECT[2]} 396]`;

test('a black Square, FreeText or Ink annotation over a name is a leak', async () => {
  const covers = {
    // Square with a red outline and a black fill (/IC), no appearance stream.
    square: `<< /Type /Annot /Subtype /Square /C [1 0 0] /IC [0 0 0] /BS << /W 1 >> ${RECT} /F 4 >>`,
    // Square whose own appearance fills it black, as Preview and Acrobat save it.
    'square appearance': apSquare(NAME_RECT[0], NAME_RECT[1], NAME_RECT[2] - NAME_RECT[0], NAME_RECT[3] - NAME_RECT[1]),
    // FreeText with a black background (/C) and no text of its own.
    freetext: `<< /Type /Annot /Subtype /FreeText /C [0 0 0] /Contents () /DA (/Helv 12 Tf 0 g) ${RECT} /F 4 >>`,
    // A 16 pt marker stroke whose /Rect is just the stroke (pdf.js caps its width).
    ink: `<< /Type /Annot /Subtype /Ink /C [0 0 0] /BS << /W 16 >> /InkList [[${NAME_X0 + 2} 404 ${NAME_X1 - 2} 404]] /Rect [${NAME_X0 - 6} 396 ${NAME_X1 + 6} 412] /F 4 >>`,
  };
  for (const [name, a] of Object.entries(covers)) {
    const r = await run(page(NAME_LINE, [a]));
    const f = of(r, 'unapplied');
    assert.equal(f.length, 1, name);
    assert.equal(f[0].severity, 'leak', name);
    assert.match(f[0].title, /^Black .* annotation over text on page 1$/, name);
    assert.match(f[0].recovered, /Dana Whitlock/, name);
    assert.equal(statuses(r).unapplied, 'leak', name);
  }
});

test('a black FreeText annotation over a name is called a text box, as elsewhere', async () => {
  const r = await run(page(NAME_LINE, [`<< /Type /Annot /Subtype /FreeText /C [0 0 0] /Contents () /DA (/Helv 12 Tf 0 g) ${RECT} /F 4 >>`]));
  assert.deepEqual(of(r, 'unapplied').map((f) => f.title), ['Black text box annotation over text on page 1']);
});

test('an unapplied Redact annotation over a name is reported as never applied', async () => {
  const r = await run(page(NAME_LINE, [`<< /Type /Annot /Subtype /Redact /IC [0 0 0] ${QUADS} ${RECT} /F 4 >>`]));
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Redaction marked but not applied on page 1');
  assert.match(f[0].detail, /marked for redaction, but the mark was never applied/);
  assert.equal(f[0].recovered, 'Dana Whitlock');
});

test('outlines, highlights and links over a name are not covers', async () => {
  const controls = {
    'red outline square': `<< /Type /Annot /Subtype /Square /C [1 0 0] /BS << /W 1 >> ${RECT} /F 4 >>`,
    'black outline square': `<< /Type /Annot /Subtype /Square /C [0 0 0] /BS << /W 1 >> ${RECT} /F 4 >>`,
    'black outline circle': `<< /Type /Annot /Subtype /Circle /C [0 0 0] /BS << /W 1.5 >> ${RECT} /F 4 >>`,
    'yellow highlight': `<< /Type /Annot /Subtype /Highlight /C [1 1 0] ${QUADS} ${RECT} /F 4 >>`,
    link: `<< /Type /Annot /Subtype /Link ${RECT} /Border [0 0 0] /A << /S /URI /URI (https://example.com) >> >>`,
    'link with black border': `<< /Type /Annot /Subtype /Link ${RECT} /C [0 0 0] /Border [0 0 1] /A << /S /URI /URI (https://example.com) >> >>`,
  };
  for (const [name, a] of Object.entries(controls)) {
    const r = await run(page(NAME_LINE, [a]));
    assert.deepEqual(r.findings, [], name);
    assert.equal(statuses(r).unapplied, 'pass', name);
  }
});

// ---- outlines with no fill: a border thick enough hides what is under it

test('a Square with no fill and a thick black border over a name is a leak', async () => {
  // The bottom 18 pt band of the border lies over the line with the name.
  const a = `<< /Type /Annot /Subtype /Square /C [0 0 0] /BS << /W 18 >> /Rect [${NAME_X0 - 2} 395 ${NAME_X1 + 2} 445] /F 4 >>`;
  const r = await run(page(NAME_LINE, [a]));
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Black square annotation over text on page 1');
  assert.match(f[0].recovered, /Dana Whitlock/);
  assert.equal(statuses(r).unapplied, 'leak');
});

test('a thick annotation border is outlined at the hidden text, not the whole frame', async () => {
  const a = `<< /Type /Annot /Subtype /Square /C [0 0 0] /BS << /W 18 >> /Rect [${NAME_X0 - 2} 395 ${NAME_X1 + 2} 445] /F 4 >>`;
  const r = await run(page(NAME_LINE, [a]));
  const [f] = of(r, 'unapplied');
  const marks = markRects(f);
  assert.equal(marks.length, 1);
  const [x0, y0, x1, y1] = marks[0];
  assert.ok(y1 < 415, `outline ${marks[0]} stays on the line of text, not the frame up to 445`);
  assert.ok(x0 >= NAME_X0 - 3 && x1 <= NAME_X1 + 3, `outline ${marks[0]} covers the name`);
  assert.ok(y0 >= 394);
  assert.equal(recoveredLabel(f), 'Text found under the annotation:');
});

test('a name inside a thick black frame, clear of its border, is not reported', async () => {
  const body = text(72, 400, 12, 'Dana Whitlock');
  const x1 = 72 + textWidth('Dana Whitlock', 12);
  const a = `<< /Type /Annot /Subtype /Square /C [0 0 0] /BS << /W 18 >> /Rect [50 375 ${x1 + 22} 432] /F 4 >>`;
  const r = await run(page(body, [a]));
  assert.deepEqual(of(r, 'unapplied'), []);
  assert.equal(statuses(r).unapplied, 'pass');
});

test('a thin black frame tight around a name is not reported', async () => {
  for (const w of [1, 2]) {
    const a = `<< /Type /Annot /Subtype /Square /C [0 0 0] /BS << /W ${w} >> ${RECT} /F 4 >>`;
    const r = await run(page(NAME_LINE, [a]));
    assert.deepEqual(r.findings, [], `width ${w}`);
    assert.equal(statuses(r).unapplied, 'pass', `width ${w}`);
  }
});

// ---- review fixes

test('a Square with a black frame and an opaque white fill over a name is a leak', async () => {
  const a = `<< /Type /Annot /Subtype /Square /C [0 0 0] /IC [1 1 1] /BS << /W 1 >> ${RECT} /F 4 >>`;
  const r = await run(page(NAME_LINE, [a]));
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'White square annotation over text on page 1');
  assert.match(f[0].recovered, /Dana Whitlock/);
});

// A Square over the name's line whose own appearance strokes its border.
const FRAME = [NAME_X0 - 2, 395, NAME_X1 + 2, 445];
const apFrame = (bs, content) => (pdf) => {
  const w = FRAME[2] - FRAME[0], h = FRAME[3] - FRAME[1];
  const n = ap(pdf, w, h, content(w, h));
  return `<< /Type /Annot /Subtype /Square /C [0 0 0]${bs} /Rect [${FRAME.join(' ')}] /F 4 /AP << /N ${n} 0 R >> >>`;
};

test('a thin border stroked by the appearance is not widened by /BS', async () => {
  // /BS says 15 pt, but the appearance strokes a 1 pt frame: nothing hidden.
  const thin = apFrame(' /BS << /W 15 >>', (w, h) => `0 G 1 w 0.5 0.5 ${w - 1} ${h - 1} re S`);
  const r = await run(page(NAME_LINE, [thin]));
  assert.deepEqual(of(r, 'unapplied'), []);
});

test('a thick border stroked by the appearance is caught without /BS', async () => {
  // No /BS (1 pt by default), but the appearance strokes a 14 pt frame whose
  // bottom band runs over the name.
  const thick = apFrame('', (w, h) => `0 G 14 w 7 7 ${w - 14} ${h - 14} re S`);
  const r = await run(page(NAME_LINE, [thick]));
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Black square annotation over text on page 1');
  assert.match(f[0].recovered, /Dana Whitlock/);
});

// ---- review 2: annotation opacity, fill outlines, band budget, border tones

// A cover annotation over the name with its own appearance.
const apOver = (subtype, rect, content, extra = '') => (pdf) => {
  const w = rect[2] - rect[0], h = rect[3] - rect[1];
  const n = ap(pdf, w, h, content(w, h));
  return `<< /Type /Annot /Subtype /${subtype} /C [1 0.8 0] /IC [1 0.8 0]${extra} /Rect [${rect.join(' ')}] /F 4 /AP << /N ${n} 0 R >> >>`;
};
const yellowFill = (w, h) => `1 0.8 0 rg 0 0 ${w} ${h} re f`;

test('a 30% yellow Square with its own appearance is a see-through highlight, not a filled cover', async () => {
  for (const extra of [' /CA 0.3', ' /ca 0.3', ' /CA 0.3 /ca 0.3']) {
    const r = await run(page(NAME_LINE, [apOver('Square', NAME_RECT, yellowFill, extra)]));
    assert.deepEqual(of(r, 'unapplied'), [], extra);
  }
  // The same Square drawn opaque hides the name.
  const r = await run(page(NAME_LINE, [apOver('Square', NAME_RECT, yellowFill)]));
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Filled square annotation over text on page 1');
});

test('a filled Circle hides only the text inside its ellipse, not in the corners of its /Rect', async () => {
  const rect = [60, 360, 260, 440];
  const ellipse = (w, h) =>
    `0.5 g ${w} ${h / 2} m ${w} ${h / 2 + 22.09} ${w / 2 + 55.23} ${h} ${w / 2} ${h} c ${w / 2 - 55.23} ${h} 0 ${h / 2 + 22.09} 0 ${h / 2} c ` +
    `0 ${h / 2 - 22.09} ${w / 2 - 55.23} 0 ${w / 2} 0 c ${w / 2 + 55.23} 0 ${w} ${h / 2 - 22.09} ${w} ${h / 2} c f`;
  const body = text(62, 363, 8, 'Corner') + text(130, 397, 10, 'Inside');
  const r = await run(page(body, [apOver('Circle', rect, ellipse)]));
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1);
  assert.match(f[0].recovered, /Inside/);
  assert.doesNotMatch(f[0].recovered, /Corner/);
  // Only the corner text: nothing.
  const corner = await run(page(text(62, 363, 8, 'Corner'), [apOver('Circle', rect, ellipse)]));
  assert.deepEqual(of(corner, 'unapplied'), []);
});

test('a thick annotation border is checked in full after the page used up its band budget', async () => {
  // A level line of more bands than the page keeps, well clear of the text.
  const pts = ['50 100 m'];
  for (let k = 1; k <= MAX_PAGE_BANDS + 10; k++) pts.push(`${(50 + k * 0.01).toFixed(2)} 100 l`);
  const content = NAME_LINE + `q 4 w 0 G ${pts.join(' ')} S Q\n`;
  // The frame starts with its left side; the bottom side over the name is
  // its second segment.
  const frame = apFrame('', (w, h) => `0 G 14 w 7 ${h - 7} m 7 7 l ${w - 7} 7 l ${w - 7} ${h - 7} l h S`);
  const r = await run(page(content, [frame]));
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1);
  assert.match(f[0].recovered, /Dana Whitlock/);
});

test('a thick navy or dark grey border stroked by the appearance hides the name, as on the page', async () => {
  for (const col of ['0 0 0.5 RG', '0.3 G']) {
    const r = await run(page(NAME_LINE, [apFrame('', (w, h) => `${col} 14 w 7 7 ${w - 14} ${h - 14} re S`)]));
    const f = of(r, 'unapplied');
    assert.equal(f.length, 1, col);
    assert.match(f[0].recovered, /Dana Whitlock/, col);
  }
});

// ---- review 3: opacity of colour-only covers, the raw /CA scan, annotation budgets

// A black Ink annotation over "budget" whose own appearance strokes a 16 pt pen line.
const INK_X0 = 72 + textWidth('Quarterly ', 12);
const INK_X1 = INK_X0 + textWidth('budget', 12);
const apInk = (extra = '') => (pdf) => {
  const rect = [INK_X0 - 2, 394, INK_X1 + 2, 414];
  const w = rect[2] - rect[0];
  const n = ap(pdf, w, 20, `0 G 16 w 2 10 m ${w - 2} 10 l S`);
  return `<< /Type /Annot /Subtype /Ink /C [0 0 0]${extra} /BS << /W 16 >> /InkList [[${INK_X0} 404 ${INK_X1} 404]] /Rect [${rect.join(' ')}] /F 4 /AP << /N ${n} 0 R >> >>`;
};

test('a black Ink annotation drawn at 30% opacity is a see-through pen, not a cover', async () => {
  assert.deepEqual(of(await run(page(BODY, [apInk(' /CA 0.3')])), 'unapplied'), []);
  // The same pen drawn opaque hides the word.
  const f = of(await run(page(BODY, [apInk()])), 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, 'budget');
});

test('the raw /CA is found past strings holding << or >>, and through a reference', async () => {
  const cases = {
    'Contents with >>': ' /Contents (see >> note \\) and \\( here) /CA 0.3',
    'Contents with <<': ' /Contents (open << only) /CA 0.3',
    'hex string': ' /NM <3e3e3e3e> /CA 0.3',
  };
  for (const [what, extra] of Object.entries(cases)) {
    const r = await run(page(NAME_LINE, [apOver('Square', NAME_RECT, yellowFill, extra)]));
    assert.deepEqual(of(r, 'unapplied'), [], what);
  }
  const indirect = (pdf) => apOver('Square', NAME_RECT, yellowFill, ` /CA ${pdf.add('0.3')} 0 R`)(pdf);
  assert.deepEqual(of(await run(page(NAME_LINE, [indirect])), 'unapplied'), [], 'indirect /CA');
});

test('the raw /CA is still read from a dictionary with a comment or a repeated key', async () => {
  // The strict reader behind the revision shortcuts gives up on these; the
  // opacity read must not, or a see-through box counts as a cover.
  const cases = {
    comment: ' /CA 0.3 % set by the editor\n',
    'repeated key': ' /F 4 /CA 0.3',
  };
  for (const [what, extra] of Object.entries(cases)) {
    const r = await run(page(NAME_LINE, [apOver('Square', NAME_RECT, yellowFill, extra)]));
    assert.deepEqual(of(r, 'unapplied'), [], what);
  }
});

test('an annotation drawing more bands than its budget warns about the annotations, under one title', async () => {
  const pts = ['10 100 m'];
  for (let k = 1; k <= MAX_ANNOT_BANDS + 10; k++) pts.push(`${(10 + k * 0.01).toFixed(2)} 100 l`);
  const many = (pdf) => {
    const n = ap(pdf, 200, 200, `0 G 4 w ${pts.join(' ')} S`);
    return `<< /Type /Annot /Subtype /Square /C [0 0 0] /Rect [300 300 500 500] /F 4 /AP << /N ${n} 0 R >> >>`;
  };
  const r = await run(page(NAME_LINE, [many]));
  const f = r.findings.filter((x) => x.title === 'Too many stroked lines to check on page 1');
  assert.equal(f.length, 1, r.findings.map((x) => x.title).join('; '));
  assert.match(f[0].detail, /annotation/);
  assert.doesNotMatch(f[0].detail, /^Page 1 draws more thick line segments/);
});

test('annotation bands count against the whole file budget', async () => {
  const bytes = page(NAME_LINE, [apFrame('', (w, h) => `0 G 14 w 7 7 ${w - 14} ${h - 14} re S`)]);
  await run(bytes); // sets the worker
  const task = pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false });
  try {
    const pg = await (await task.promise).getPage(1);
    const opList = await pg.getOperatorList({ annotationMode: pdfjs.AnnotationMode?.ENABLE ?? 1 });
    const docBands = { left: 1000 };
    const model = walkOperatorList(opList, { OPS: pdfjs.OPS, page: pg, docBands });
    const annotBands = model.strokes.filter((s) => s.annot).reduce((n, s) => n + s.bands.length, 0);
    assert.ok(annotBands > 0);
    assert.equal(docBands.left, 1000 - annotBands);
    // With the file budget spent, the annotation is not banded and the page says so.
    const spent = walkOperatorList(opList, { OPS: pdfjs.OPS, page: pg, docBands: { left: 0 } });
    assert.ok(spent.annotsCut);
  } finally {
    await task.destroy();
  }
});

// ---- boundaries: share of a glyph under a border band, and the opacity of a fill

test('a border band over four of the five rows of the glyph grid hides the name, over three it does not', async () => {
  // The glyph boxes run from 397.6 to 409.6, so the rows of the 5 x 5 grid lie
  // at 398.8, 401.2, 403.6, 406 and 408.4. An 18 pt bottom border from 399.4
  // holds the upper four (80%), one from 402 the upper three (60%).
  const square = (y) => `<< /Type /Annot /Subtype /Square /C [0 0 0] /BS << /W 18 >> /Rect [${NAME_X0 - 2} ${y} ${NAME_X1 + 2} ${y + 50}] /F 4 >>`;
  const f = of(await run(page(NAME_LINE, [square(399.4)])), 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].recovered, 'Dana Whitlock');
  assert.deepEqual((await run(page(NAME_LINE, [square(402)]))).findings, []);
});

test('a Square filled at 90% opacity is not a filled cover, at 99.5% it is', async () => {
  assert.deepEqual(of(await run(page(NAME_LINE, [apOver('Square', NAME_RECT, yellowFill, ' /CA 0.9')])), 'unapplied'), []);
  const f = of(await run(page(NAME_LINE, [apOver('Square', NAME_RECT, yellowFill, ' /CA 0.995')])), 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Filled square annotation over text on page 1');
});
