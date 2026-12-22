// Page content left in the file after a tool rewrote the page without the
// redacted text: no page draws the old stream any more, but its words are
// still in the bytes (pdf-lib and other writers that keep unused objects).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { recoveredLabel } from '../src/app.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const status = (r) => r.checks.find((c) => c.id === 'revisions').status;
const unused = (r) => r.findings.filter((f) => f.title.startsWith('Unused page content'));
const bin = (u8) => String.fromCharCode(...u8);
const enc = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

const NAME = 'Dana Whitlock';
const BODY = text(72, 600, 12, 'The witness arrived at noon.');
const BEFORE = text(72, 700, 12, `Witness: ${NAME}`) + BODY;
const AFTER = text(72, 700, 12, 'Witness:') + box(72 + textWidth('Witness: ', 12), 696, textWidth(NAME, 12), 16) + BODY;

// One page drawing `now`; `extra(pdf, ctx)` adds objects before the page.
function build({ now = AFTER, extra = () => {} } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const res = `<< /Font << /F1 ${font} 0 R >> >>`;
  extra(pdf, { pagesN, res });
  const pageN = pdf.reserve();
  const c = pdf.add(stream('', now));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources ${res} /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('the old content stream left behind with the removed name is a leak', async () => {
  const r = await run(build({ extra: (pdf) => pdf.add(stream('', BEFORE)) }));
  const f = unused(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].check, 'revisions');
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Unused page content still has removed text');
  assert.equal(f[0].recovered, NAME);
  assert.equal(f[0].page, null);
  assert.equal(status(r), 'leak');
  assert.equal(recoveredLabel(f[0]), 'Text found in the unused content:');
});

test('removed text of 300 characters is kept whole and longer text is cut', async () => {
  // Six-letter words of capitals only, so no two are the same: n words
  // joined by spaces are 7n - 1 characters.
  const words = (n) => Array.from({ length: n }, (_, i) => `QX${String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26))}ZW`);
  const leftover = (ws) => build({ extra: (pdf) => pdf.add(stream('', BODY + ws.map((w, i) => text(72, 500 - 10 * i, 8, w)).join(''))) });
  const recovered = async (ws) => unused(await run(leftover(ws))).map((x) => x.recovered);
  const exact = words(43);
  assert.deepEqual(await recovered(exact), [exact.join(' ')]);
  const over = [...exact.slice(0, 42), `${exact[42]}Q`];
  assert.deepEqual(await recovered(over), [`${over.join(' ').slice(0, 299)}…`]);
});

test('a compressed leftover stream and an unused old page that draws it are found', async () => {
  const data = bin(deflateSync(Buffer.from(BEFORE, 'latin1')));
  const r = await run(
    build({
      extra: (pdf, { pagesN, res }) => {
        const old = pdf.add(stream('/Filter /FlateDecode', data));
        pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources ${res} /Contents ${old} 0 R >>`);
      },
    }),
  );
  assert.deepEqual(unused(r).map((f) => f.recovered), [NAME]);
});

test('a leftover form XObject with the name is a leak', async () => {
  const r = await run(build({ extra: (pdf) => pdf.add(stream('/Type /XObject /Subtype /Form /BBox [0 0 612 792]', BEFORE)) }));
  assert.deepEqual(unused(r).map((f) => f.recovered), [NAME]);
});

test('a leftover stream whose words all show on the page raises nothing', async () => {
  const r = await run(build({ extra: (pdf) => pdf.add(stream('', text(72, 700, 12, 'Witness:') + BODY)) }));
  assert.equal(unused(r).length, 0);
  assert.equal(status(r), 'pass');
});

test('unused fonts, images and streams in a two-byte encoding raise nothing', async () => {
  const r = await run(
    build({
      extra: (pdf) => {
        pdf.add(stream('/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8', '\x00'));
        pdf.add(stream('/Length1 20', 'BT (Whitlock) Tj ET ' + 'x'.repeat(8)));
        pdf.add(stream('', 'BT /F2 12 Tf 72 700 Td <0001002B00440051> Tj ET\n'));
      },
    }),
  );
  assert.equal(unused(r).length, 0);
  assert.equal(status(r), 'pass');
});

test('content an earlier version still draws is left to the earlier version check', async () => {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const res = `<< /Font << /F1 ${font} 0 R >> >>`;
  const c1 = pdf.add(stream('', BEFORE));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources ${res} /Contents ${c1} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  pdf.newRevision();
  const c2 = pdf.add(stream('', AFTER));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources ${res} /Contents ${c2} 0 R >>`);
  const r = await run(pdf.bytes(`/Root ${cat} 0 R`));
  assert.equal(unused(r).length, 0);
  const f = r.findings.filter((x) => x.check === 'revisions');
  assert.deepEqual(f.map((x) => x.title), ['Earlier version of page 1 still has removed text']);
});

// A file the way pdf-lib saves by default: objects packed into an object
// stream, a cross-reference stream and no trailer keyword.
function packed(orphan) {
  const objs = [
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'],
    [4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
  ];
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const loc = new Map();
  const put = (n, body) => {
    loc.set(n, [1, out.length, 0]);
    out += `${n} 0 obj\n${body}\nendobj\n`;
  };
  put(5, stream('', AFTER));
  put(6, stream('', orphan));
  let head = '';
  let body = '';
  objs.forEach(([n, b], i) => {
    head += `${n} ${body.length} `;
    body += b + '\n';
    loc.set(n, [2, 7, i]);
  });
  put(7, stream(`/Type /ObjStm /N ${objs.length} /First ${head.length} /Filter /FlateDecode`, bin(deflateSync(Buffer.from(head + body, 'latin1')))));
  const xrefAt = out.length;
  loc.set(8, [1, xrefAt, 0]);
  const rows = [[0, 0, 65535]];
  for (let n = 1; n <= 8; n++) rows.push(loc.get(n));
  const raw = Uint8Array.from(rows.flatMap(([t, a, b]) => [t, (a >>> 24) & 255, (a >>> 16) & 255, (a >>> 8) & 255, a & 255, (b >>> 8) & 255, b & 255]));
  const data = bin(deflateSync(raw));
  out += `8 0 obj\n${stream('/Type /XRef /Size 9 /W [1 4 2] /Root 1 0 R /Filter /FlateDecode', data)}\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`;
  return enc(out);
}

test('a leftover stream in a file with an object stream and a cross-reference stream is found', async () => {
  const leak = await run(packed(BEFORE));
  assert.deepEqual(unused(leak).map((f) => f.recovered), [NAME]);
  const clean = await run(packed(BODY));
  assert.equal(unused(clean).length, 0);
  assert.equal(status(clean), 'pass');
});

// A form XObject that held the name, left in the page's /Resources after
// the tool took out the "/Fx0 Do" that drew it.
const nameForm = (pdf, font) => pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 200 20] /Resources << /Font << /F1 ${font} 0 R >> >>`, text(0, 5, 12, NAME)));
function withForm({ now = AFTER, annot = null } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const form = nameForm(pdf, font);
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const c = pdf.add(stream('', now));
  const a = annot ? ` /Annots [${pdf.add(annot(form, pdf))} 0 R]` : '';
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Fx0 ${form} 0 R >> >> /Contents ${c} 0 R${a} >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('a form left in the page resources that nothing draws is a leak', async () => {
  const r = await run(withForm());
  assert.deepEqual(unused(r).map((f) => [f.severity, f.recovered]), [['leak', NAME]]);
});

test('a listed form that the page or a comment draws is not unused', async () => {
  const drawn = await run(withForm({ now: `${AFTER}q 1 0 0 1 72 500 cm /Fx0 Do Q\n` }));
  assert.equal(unused(drawn).length, 0);
  const byAp = await run(withForm({ annot: (form) => `<< /Type /Annot /Subtype /Stamp /Rect [300 300 500 320] /AP << /N ${form} 0 R >> >>` }));
  assert.equal(unused(byAp).length, 0);
  const apStream = (form, pdf) => pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 200 20] /Resources << /XObject << /Stamp1 ${form} 0 R >> >>`, '/Stamp1 Do\n'));
  const byApDo = await run(withForm({ annot: (form, pdf) => `<< /Type /Annot /Subtype /Stamp /Rect [300 300 500 320] /AP << /N ${apStream(form, pdf)} 0 R >> >>` }));
  assert.equal(unused(byApDo).length, 0);
});

// Illustrator and Acrobat keep their own copy of what they edit in a page's
// or form's /PieceInfo (Illustrator: /Illustrator /Private), which no viewer
// draws. `piece(pdf)` is the /PieceInfo dict of the page, or of a form the
// page draws when `inForm` is set.
function withPieceInfo(piece, { inForm = false } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const p = piece(pdf);
  const form = inForm && pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /PieceInfo ${p}`, BODY));
  const c = pdf.add(stream('', inForm ? `${AFTER.replace(BODY, '')}/Fx0 Do\n` : AFTER));
  const xo = form ? ` /XObject << /Fx0 ${form} 0 R >>` : '';
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >>${xo} >> /Contents ${c} 0 R${form ? '' : ` /PieceInfo ${p}`} >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('removed text kept in the private app data of a page or form is a leak', async () => {
  const illustrator = (pdf) => `<< /Illustrator << /LastModified (D:20201201120000Z) /Private ${pdf.add(stream('', BEFORE))} 0 R >> >>`;
  const r = await run(withPieceInfo(illustrator));
  const f = unused(r);
  assert.deepEqual(f.map((x) => [x.severity, x.recovered]), [['leak', NAME]]);
  assert.match(f[0].detail, /PieceInfo/);
  assert.equal(status(r), 'leak');
  const compressed = (pdf) => `<< /Illustrator << /Private ${pdf.add(stream('/Filter /FlateDecode', bin(deflateSync(Buffer.from(BEFORE, 'latin1')))))} 0 R >> >>`;
  assert.deepEqual(unused(await run(withPieceInfo(compressed))).map((x) => x.recovered), [NAME]);
  const acrobat = (pdf) => `${pdf.add(`<< /ADBE_App << /LastModified (D:20201201) /Private << /Note (${NAME}) >> >> >>`)} 0 R`;
  assert.deepEqual(unused(await run(withPieceInfo(acrobat))).map((x) => x.recovered), [NAME]);
  assert.deepEqual(unused(await run(withPieceInfo(acrobat, { inForm: true }))).map((x) => x.recovered), [NAME]);
});

test('private app data with only the text the page shows raises nothing', async () => {
  const visible = (pdf) =>
    `<< /Illustrator << /LastModified (D:20201201120000Z) /Private ${pdf.add(stream('', AFTER))} 0 R /Title (The witness arrived) /Id (a1b2c3d4-0001) >> >>`;
  const r = await run(withPieceInfo(visible));
  assert.equal(unused(r).length, 0);
  assert.equal(status(r), 'pass');
  const undecodable = (pdf) => `<< /Illustrator << /Private ${pdf.add(stream('/Filter /FlateDecode', 'not deflate data'))} 0 R >> >>`;
  assert.equal(unused(await run(withPieceInfo(undecodable))).length, 0);
});

// Dicts the private data refers to are followed 8 deep: a name in the
// 8th object of a chain is found, in the 9th it is not.
test('private app data is followed through 8 objects and no further', async () => {
  const chain = (n) => (pdf) => {
    let top = pdf.add(`<< /Note (${NAME}) >>`);
    for (let i = 1; i < n; i++) top = pdf.add(`<< /Next ${top} 0 R >>`);
    return `<< /ADBE_App << /Private ${top} 0 R >> >>`;
  };
  assert.deepEqual(unused(await run(withPieceInfo(chain(8)))).map((x) => x.recovered), [NAME]);
  assert.equal(unused(await run(withPieceInfo(chain(9)))).length, 0);
});

// Illustrator's /AIPDFPrivateData blocks are its native file, compressed
// with no /Filter (Apple's Pride22 watch face artwork). By chance the bytes
// hold "BT", "Tj", "ET" and strings of letters: not page content.
test('binary Illustrator private data that happens to look like text raises nothing', async () => {
  let seed = 7;
  const noise = (n) => {
    let s = '';
    while (s.length < n) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      const c = (seed >>> 16) & 0xff;
      if (!'()<>[]%\\'.includes(String.fromCharCode(c))) s += String.fromCharCode(c);
    }
    return s;
  };
  let data = '%AI24_ZStandard_Data';
  for (const w of ['Kzqo Wvth', 'Plonf', 'Rauk Mezd']) data += `${noise(400)} BT (${w}) Tj ET `;
  data += noise(400);
  const binary = (pdf) => {
    const priv = pdf.add(`<< /AIPDFPrivateData1 ${pdf.add(stream('', data))} 0 R /ContainerVersion 12 /NumBlock 1 >>`);
    return `<< /Illustrator << /LastModified (D:20220316144838-07'00') /Private ${priv} 0 R >> >>`;
  };
  const r = await run(withPieceInfo(binary));
  assert.equal(unused(r).length, 0);
  assert.equal(status(r), 'pass');
  // The same words in a text stream next to it are still read.
  const text = (pdf) => `<< /Illustrator << /Private ${pdf.add(`<< /AIPDFPrivateData1 ${pdf.add(stream('', data))} 0 R /AIMetaData ${pdf.add(stream('', BEFORE))} 0 R >>`)} 0 R >> >>`;
  assert.deepEqual(unused(await run(withPieceInfo(text))).map((x) => x.recovered), [NAME]);
});

// Illustrator can keep a page with an inline image (BI ... ID ... EI) in its
// private data: the image bytes are binary, the text around them is not.
test('private page content with a binary inline image is still read for text', async () => {
  const pixels = Array.from({ length: 400 }, (_, i) => String.fromCharCode(1 + (i % 8))).join('');
  const image = `q 20 0 0 20 300 300 cm BI /W 20 /H 20 /BPC 8 /CS /G ID ${pixels} EI Q\n`;
  const withImage = (pdf) => `<< /Illustrator << /Private ${pdf.add(stream('', image + BEFORE))} 0 R >> >>`;
  assert.deepEqual(unused(await run(withPieceInfo(withImage))).map((x) => x.recovered), [NAME]);
});

// A form drawn only by a pattern, whose text pdf.js does not read as page
// text: under a name spelt with a #-escape, or from a form that is not
// contentLike because its resources hold an inline shading.
test('a form a pattern draws under a #-escaped name or from a shaded form is not unused', async () => {
  const viaPattern = (draw) => {
    const pdf = new Pdf();
    const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const form = nameForm(pdf, font);
    const p = pdf.add(stream(`/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 612 792] /XStep 612 /YStep 792 /Resources << /XObject << ${draw(pdf, form)} >> >>`, '/Fo Do\n'));
    const pagesN = pdf.reserve();
    const pageN = pdf.reserve();
    const c = pdf.add(stream('', `${AFTER}/Pattern cs /P0 scn 0 0 612 792 re f\n`));
    pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /Pattern << /P0 ${p} 0 R >> >> /Contents ${c} 0 R >>`);
    pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
    const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
    return pdf.bytes(`/Root ${cat} 0 R`);
  };
  const escaped = (pdf, form) => `/F#6f ${form} 0 R`;
  assert.equal(unused(await run(viaPattern(escaped))).length, 0);
  const shaded = (pdf, form) => {
    const sh = '/Shading << /Sh0 << /ShadingType 2 /ColorSpace /DeviceGray /Coords [0 0 1 0] /Function << /FunctionType 2 /Domain [0 1] /C0 [0] /C1 [1] /N 1 >> >> >>';
    return `/Fo ${pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << ${sh} /XObject << /Fx1 ${form} 0 R >> >>`, '/Fx1 Do\n'))} 0 R`;
  };
  assert.equal(unused(await run(viaPattern(shaded))).length, 0);
  // Not drawn by the pattern at all: still found.
  const unusedForm = (pdf, form) => `/Fo ${pdf.add(stream('/Type /XObject /Subtype /Form /BBox [0 0 612 792]', '0 0 1 1 re f\n'))} 0 R /Fx1 ${form} 0 R`;
  assert.deepEqual(unused(await run(viaPattern(unusedForm))).map((f) => f.recovered), [NAME]);
});

test('twenty leftover streams are listed one by one, and a twenty-first is counted', async () => {
  const leftovers = (n) => build({ extra: (pdf) => { for (let i = 0; i < n; i++) pdf.add(stream('', BEFORE)); } });
  const twenty = await run(leftovers(20));
  assert.equal(unused(twenty).length, 20);
  assert.ok(!twenty.findings.some((f) => /more unused/.test(f.title)));
  const r = await run(leftovers(21));
  assert.equal(unused(r).length, 20);
  assert.ok(unused(r).every((f) => f.recovered === NAME));
  const more = r.findings.filter((f) => /more unused/.test(f.title));
  assert.deepEqual(more.map((f) => [f.title, f.severity, f.check]), [['1 more unused piece of page content with removed text', 'leak', 'revisions']]);
  // Every one past the twentieth is counted, not just the first.
  const two = (await run(leftovers(22))).findings.filter((f) => /more unused/.test(f.title));
  assert.deepEqual(two.map((f) => f.title), ['2 more unused pieces of page content with removed text']);
});
