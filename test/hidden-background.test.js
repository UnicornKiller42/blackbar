// White text is excused when it sits on something coloured (a dark box or a
// photo), because there it can be read. A box in a layer that is switched
// off, or a white image, is not such a background: white text over it is
// still hidden text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, box, textWidth, pdfString } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden');
const titles = (r) => r.findings.map((f) => f.title).join('; ');

// One page with an optional-content group switched off in the default
// configuration. extra(pdf, ocg) adds objects and returns resource entries.
function onePage(content, extra = () => '') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const ocg = pdf.add('<< /Type /OCG /Name (Background) >>');
  const resources = extra(pdf, ocg);
  const c = pdf.add(stream('', content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(
    `<< /Type /Catalog /Pages ${pages} 0 R /OCProperties << /OCGs [${ocg} 0 R] /D << /Order [${ocg} 0 R] /OFF [${ocg} 0 R] >> >> >>`,
  );
  pdf.set(
    pg,
    `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 ${font} 0 R >> /Properties << /oc1 ${ocg} 0 R >> ${resources} >> /Contents ${c} 0 R >>`,
  );
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const SECRET = 'Settlement paid to Marta Kovac: 85k.';
const W = textWidth(SECRET, 12);
const white = text(72, 700, 12, SECRET, '1 1 1 rg ');
const under = box(68, 694, W + 8, 20, 0.1); // a dark box under the line
const placeImage = `q ${W + 8} 0 0 20 68 694 cm /Im1 Do Q\n`;
const image = (pdf, w, h, rgb) =>
  pdf.add(stream(`/Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8`, rgb));
const px = (...bytes) => String.fromCharCode(...bytes);

function assertWhite(r) {
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'White text on page 1');
  assert.equal(f[0].recovered, SECRET);
}

test('white text on a visible dark box can be read: not hidden', async () => {
  const r = await run(onePage(under + white));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('white text over a dark box in a switched-off layer (BDC /OC) is hidden', async () => {
  const r = await run(onePage(`/OC /oc1 BDC ${under.trim()} EMC\n` + white));
  assertWhite(r);
});

test('white text over a dark box in a form XObject with /OC switched off is hidden', async () => {
  const bytes = onePage(`/Fm1 Do\n${white}`, (pdf, ocg) => {
    const fm = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 612 792] /OC ${ocg} 0 R`, under));
    return `/XObject << /Fm1 ${fm} 0 R >>`;
  });
  assertWhite(await run(bytes));
});

test('white text over a white image is hidden', async () => {
  const bytes = onePage(placeImage + white, (pdf) => `/XObject << /Im1 ${image(pdf, 2, 2, '\xff'.repeat(12))} 0 R >>`);
  assertWhite(await run(bytes));
});

test('white text over a 1x1 near-white image is hidden', async () => {
  const bytes = onePage(placeImage + white, (pdf) => `/XObject << /Im1 ${image(pdf, 1, 1, px(250, 250, 248))} 0 R >>`);
  assertWhite(await run(bytes));
});

test('white text over a dark photo can be read: not hidden', async () => {
  // A 4x2 "photo" in dark, varied colours.
  const photo = px(20, 30, 60, 40, 60, 90, 90, 40, 20, 10, 10, 10, 60, 80, 30, 30, 30, 50, 120, 60, 40, 15, 25, 35);
  const bytes = onePage(placeImage + white, (pdf) => `/XObject << /Im1 ${image(pdf, 4, 2, photo)} 0 R >>`);
  const r = await run(bytes);
  assert.deepEqual(hidden(r), [], titles(r));
});

test('white text over the white half of an image that is dark elsewhere is hidden', async () => {
  // A 2x1 image: dark on the left, white on the right. The text sits in the right half.
  const bytes = onePage(
    `q 400 0 0 20 ${72 + W / 2 - 200} 694 cm /Im1 Do Q\n` + text(72 + W / 2 + 10, 700, 12, SECRET, '1 1 1 rg '),
    (pdf) => `/XObject << /Im1 ${image(pdf, 2, 1, px(10, 10, 10, 255, 255, 255))} 0 R >>`,
  );
  assertWhite(await run(bytes));
});

test('white text over a dark image in a switched-off layer is hidden', async () => {
  const bytes = onePage(
    `/OC /oc1 BDC ${placeImage.trim()} EMC\n` + white,
    (pdf) => `/XObject << /Im1 ${image(pdf, 1, 1, px(10, 10, 10))} 0 R >>`,
  );
  assertWhite(await run(bytes));
});

// A stencil mask paints the current fill colour where its bits say so
// (sample 0 paints, by default). 2x2, so pdf.js keeps it a mask image
// rather than turning it into a solid rectangle.
const stencil = (pdf) =>
  pdf.add(stream('/Type /XObject /Subtype /Image /Width 2 /Height 2 /ImageMask true /BitsPerComponent 1', '\x00\x00'));

test('white text over a stencil mask painted white is hidden', async () => {
  const bytes = onePage(`q 1 1 1 rg ${placeImage.trim()} Q\n` + white, (pdf) => `/XObject << /Im1 ${stencil(pdf)} 0 R >>`);
  assertWhite(await run(bytes));
});

test('white text over a stencil mask painted dark can be read: not hidden', async () => {
  const bytes = onePage(`q 0.1 0.1 0.3 rg ${placeImage.trim()} Q\n` + white, (pdf) => `/XObject << /Im1 ${stencil(pdf)} 0 R >>`);
  const r = await run(bytes);
  assert.deepEqual(hidden(r), [], titles(r));
});

test('white text over a dark stencil mask in a switched-off layer is hidden', async () => {
  const bytes = onePage(
    `/OC /oc1 BDC q 0 g ${placeImage.trim()} Q EMC\n` + white,
    (pdf) => `/XObject << /Im1 ${stencil(pdf)} 0 R >>`,
  );
  assertWhite(await run(bytes));
});

// A dark ring logo (4x4 stencil: painted border, empty 2x2 middle) placed
// so the white line sits in the empty middle: only white page shows there.
const ring = (pdf) =>
  pdf.add(stream('/Type /XObject /Subtype /Image /Width 4 /Height 4 /ImageMask true /BitsPerComponent 1', '\x00\x60\x60\x00'));
const onRing = (y) => onePage(
  `q 0.1 0.1 0.3 rg ${2 * (W + 8)} 0 0 80 ${68 - (W + 8) / 2} ${y} cm /Im1 Do Q\n` + white,
  (pdf) => `/XObject << /Im1 ${ring(pdf)} 0 R >>`,
);

test('white text in the empty middle of a dark stencil ring is hidden', async () => {
  assertWhite(await run(onRing(664)));
});

test('white text on the painted band of a dark stencil ring can be read: not hidden', async () => {
  const r = await run(onRing(690));
  assert.deepEqual(hidden(r), [], titles(r));
});

// A dark image with its own soft mask (/SMask in the image dictionary).
const masked = (pdf, maskByte) => {
  const sm = pdf.add(stream('/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8', maskByte.repeat(4)));
  return pdf.add(
    stream(`/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask ${sm} 0 R`, '\x0a'.repeat(12)),
  );
};

test('white text over a dark image its soft mask makes fully transparent is hidden', async () => {
  const bytes = onePage(placeImage + white, (pdf) => `/XObject << /Im1 ${masked(pdf, '\x00')} 0 R >>`);
  assertWhite(await run(bytes));
});

test('white text over a dark image its soft mask leaves opaque can be read: not hidden', async () => {
  const bytes = onePage(placeImage + white, (pdf) => `/XObject << /Im1 ${masked(pdf, '\xff')} 0 R >>`);
  const r = await run(bytes);
  assert.deepEqual(hidden(r), [], titles(r));
});

test('white text over a dark image under a graphics-state soft mask still counts as a background', async () => {
  // The mask (a luminosity group) is not read, so the image is taken as it
  // is: dark, and a background. No new false alarm.
  const bytes = onePage(`q /GS1 gs ${placeImage.trim()} Q\n` + white, (pdf) => {
    const g = pdf.add(stream('/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Group << /S /Transparency /CS /DeviceGray >>', box(0, 0, 612, 792, 0.5)));
    return `/XObject << /Im1 ${image(pdf, 1, 1, px(10, 10, 10))} 0 R >> /ExtGState << /GS1 << /SMask << /S /Luminosity /G ${g} 0 R >> >> >>`;
  });
  const r = await run(bytes);
  assert.deepEqual(hidden(r), [], titles(r));
});

// Part of a white line on a photo: the words that run off its dark part,
// onto white pixels or bare page, are hidden; the words on the dark part
// are not. A headline that only overhangs its banner by a letter or two is
// not reported.
const LINE = 'Summit notes: Weber payout 85k agreed';
const lead = textWidth('Summit', 12) + 3; // the dark half ends in the space after "Summit"
const twoTone = (pdf) => `/XObject << /Im1 ${image(pdf, 2, 1, px(10, 10, 10, 255, 255, 255))} 0 R >>`;

test('the words of a white line past the dark part of a photo are hidden, the ones on it are not', async () => {
  const bytes = onePage(`q ${2 * lead} 0 0 20 72 694 cm /Im1 Do Q\n` + text(72, 700, 12, LINE, '1 1 1 rg '), twoTone);
  const r = await run(bytes);
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'White text on page 1');
  assert.match(f[0].recovered, /Weber payout 85k agreed/);
  assert.doesNotMatch(f[0].recovered, /Summit/);
});

test('a white headline that overhangs its dark banner by two letters can be read: not hidden', async () => {
  const head = 'Spring Newsletter';
  const bytes = onePage(
    `q ${textWidth(head, 12) - textWidth('er', 12) + 4} 0 0 20 68 694 cm /Im1 Do Q\n` + text(72, 700, 12, head, '1 1 1 rg '),
    (pdf) => `/XObject << /Im1 ${image(pdf, 1, 1, px(10, 10, 10))} 0 R >>`,
  );
  const r = await run(bytes);
  assert.deepEqual(hidden(r), [], titles(r));
});

test('a white line whose overhang past a dark box is a short word can be read: not hidden', async () => {
  const s = 'Results of';
  const r = await run(onePage(box(68, 694, textWidth('Results', 12) + 6, 20, 0.1) + text(72, 700, 12, s, '1 1 1 rg ')));
  assert.deepEqual(hidden(r), [], titles(r));
});

// A text field: appearance stream with an optional background fill, the
// value in fg; /MK /BG as given.
function fieldPage(value, { fill = null, fg = '0 g', mkbg = null } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const ap = pdf.add(stream(
    `/Type /XObject /Subtype /Form /BBox [0 0 300 18] /Resources << /Font << /Helv ${font} 0 R >> >>`,
    `${fill ? `q ${fill} 0 0 300 18 re f Q ` : ''}/Tx BMC BT /Helv 11 Tf ${fg} 4 5 Td ${pdfString(value)} Tj ET EMC`,
  ));
  const pg = pdf.reserve();
  const w = pdf.add(
    `<< /Type /Annot /Subtype /Widget /FT /Tx /T (ref) /V ${pdfString(value)} /Rect [150 684 450 702] /F 4 /P ${pg} 0 R ` +
      `/DA (/Helv 11 Tf ${fg}) ${mkbg ? `/MK << /BG [${mkbg}] >> ` : ''}/AP << /N ${ap} 0 R >> >>`,
  );
  const c = pdf.add(stream('', text(72, 690, 11, 'Reference')));
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R /AcroForm << /Fields [${w} 0 R] /DR << /Font << /Helv ${font} 0 R >> >> >> >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${w} 0 R] >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}
const VALUE = 'Paid out of court: 85k';

function assertField(r) {
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'Hidden text in a form field on page 1');
  assert.equal(f[0].recovered, VALUE);
  // Reported once: not again as a field value that repeats hidden text.
  assert.equal(r.findings.length, 1, titles(r));
}

test('a form field with a white value on a white background is hidden form text', async () => {
  assertField(await run(fieldPage(VALUE, { fill: '1 g', fg: '1 g', mkbg: '1' })));
});

test('a form field with a white value and no background is hidden form text', async () => {
  assertField(await run(fieldPage(VALUE, { fg: '0.98 g' })));
});

test('a form field with a black value on a white background is not hidden', async () => {
  const r = await run(fieldPage(VALUE, { fill: '1 g', fg: '0 g', mkbg: '1' }));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('a form field with a white value on a dark background is not hidden', async () => {
  const r = await run(fieldPage(VALUE, { fill: '0.1 0.3 0.2 rg', fg: '1 g', mkbg: '0.1 0.3 0.2' }));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('the detail for one hidden line reads in the singular, two lines in the plural', async () => {
  const one = hidden(await run(onePage(white)));
  assert.equal(one.length, 1, 'one white-text finding');
  assert.match(one[0].detail, /^1 line of text is printed white .* so it cannot be seen, but it is still in the file\. Anyone can select, copy or search it\.$/);
  const two = hidden(await run(onePage(white + text(72, 600, 12, 'Second hidden line, also white.', '1 1 1 rg '))));
  assert.equal(two.length, 1, 'one finding for both lines');
  assert.match(two[0].detail, /^2 lines of text are printed white .* so they cannot be seen, but they are still in the file\. Anyone can select, copy or search them\.$/);
});
