// Image encodings real files use: JPEG (RGB, grey, CMYK), indexed colour,
// 8-bit grey, Flate, stencil masks and a JPEG with an SMask. pdf.js decodes
// every non-stencil image to kind 2 (RGB) or, with an SMask, kind 3 (RGBA),
// so pixelStats must read each one as the colour it shows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { walkOperatorList, luminance } from '../src/audit-ops.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);
const latin1 = (b) => Buffer.from(b).toString('latin1');

// 8x8 baseline JPEGs made with Pillow: solid black RGB, black grey, CMYK
// black (C=M=Y=0, K=100%, Adobe-inverted as Photoshop and Pillow write it),
// and light grey RGB (200).
const JPEG = {
  rgbBlack:
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQ' +
    'ERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU' +
    'FBQUFBQUFBQUFBQUFBT/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAA' +
    'AgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6' +
    'Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXG' +
    'x8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREA' +
    'AgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5' +
    'OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPE' +
    'xcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==',
  grayBlack:
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQ' +
    'ERMUFRUVDA8XGBYUGBIUFRT/wAALCAAIAAgBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgED' +
    'AwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RF' +
    'RkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJ' +
    'ytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APyqr//Z',
  cmykBlack:
    '/9j/7gAOQWRvYmUAZAAAAAAA/9sAQwADAgIDAgIDAwMDBAMDBAUIBQUEBAUKBwcGCAwKDAwLCgsLDQ4SEA0OEQ4LCxAWEBET' +
    'FBUVFQwPFxgWFBgSFBUU/8AAFAgACAAIBEMRAE0RAFkRAEsRAP/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//E' +
    'ALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2' +
    'Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrC' +
    'w8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/aAA4EQwBNAFkASwAAPwD9U6/VOv1Tr8qq/9k=',
  rgbLight:
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQ' +
    'ERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU' +
    'FBQUFBQUFBQUFBQUFBT/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAA' +
    'AgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6' +
    'Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXG' +
    'x8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREA' +
    'AgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5' +
    'OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPE' +
    'xcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD7AooooA//2Q==',
};
const jpeg = (k) => latin1(Buffer.from(JPEG[k], 'base64'));

// One page: a name, then image /Im1 drawn over it in black fill colour.
// extra: [[key, dict, data]] streams referenced from the image dictionary.
function onePage(dict, data, extra = []) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  let d = dict;
  for (const [key, sd, sb] of extra) {
    const s = pdf.add(`<< ${sd} /Length ${sb.length} >>\nstream\n${sb}\nendstream`);
    d += ` /${key} ${s} 0 R`;
  }
  const im = pdf.add(`<< /Type /XObject /Subtype /Image ${d} /Length ${data.length} >>\nstream\n${data}\nendstream`);
  const content = text(72, 700, 12, NAME) + `0 g\nq ${textWidth(NAME, 12) + 4} 0 0 15 70 696 cm /Im1 Do Q\n`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${im} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const NAME = 'Quinn Arbor';
const J8 = '/Width 8 /Height 8 /BitsPerComponent 8 /Filter /DCTDecode';
const G2 = '/Width 2 /Height 2 /BitsPerComponent 8';

async function blackBox(bytes) {
  const r = await run(bytes);
  assert.equal(statuses(r)['under-box'], 'leak');
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under a black box on page 1');
  assert.equal(f[0].recovered, NAME);
}

test('a black DCTDecode JPEG (DeviceRGB) is a black box', async () => {
  await blackBox(onePage(`${J8} /ColorSpace /DeviceRGB`, jpeg('rgbBlack')));
});

test('a black DCTDecode JPEG (DeviceGray) is a black box', async () => {
  await blackBox(onePage(`${J8} /ColorSpace /DeviceGray`, jpeg('grayBlack')));
});

test('a black CMYK JPEG is a black box', async () => {
  await blackBox(onePage(`${J8} /ColorSpace /DeviceCMYK`, jpeg('cmykBlack')));
});

test('a black CMYK JPEG with an inverting /Decode is a black box', async () => {
  await blackBox(onePage(`${J8} /ColorSpace /DeviceCMYK /Decode [1 0 1 0 1 0 1 0]`, jpeg('cmykBlack')));
});

test('a light JPEG is text under an image, not a black box', async () => {
  const f = of(await run(onePage(`${J8} /ColorSpace /DeviceRGB`, jpeg('rgbLight'))), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under an image on page 1');
});

test('an Indexed image with a 2-entry palette (8 bpc) is a black box', async () => {
  await blackBox(onePage(`${G2} /ColorSpace [/Indexed /DeviceRGB 1 <000000FFFFFF>]`, '\x00\x00\x00\x00'));
});

test('an Indexed image with a 2-entry palette (1 bpc) is a black box', async () => {
  const dict = '/Width 2 /Height 2 /BitsPerComponent 1 /ColorSpace [/Indexed /DeviceRGB 1 <000000FFFFFF>]';
  await blackBox(onePage(dict, '\x00\x00'));
});

test('an Indexed image pointing at the white palette entry is not a black box', async () => {
  const f = of(await run(onePage(`${G2} /ColorSpace [/Indexed /DeviceRGB 1 <000000FFFFFF>]`, '\x01\x01\x01\x01')), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Text under an image on page 1');
});

test('an uncompressed 8-bit DeviceGray image is a black box', async () => {
  await blackBox(onePage(`${G2} /ColorSpace /DeviceGray`, '\x00\x00\x00\x00'));
});

test('an 8-bit DeviceGray image inverted by /Decode [1 0] is not a black box', async () => {
  const f = of(await run(onePage(`${G2} /ColorSpace /DeviceGray /Decode [1 0]`, '\x00\x00\x00\x00')), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Text under an image on page 1');
});

test('a FlateDecode RGB image is a black box', async () => {
  await blackBox(onePage(`${G2} /ColorSpace /DeviceRGB /Filter /FlateDecode`, latin1(deflateSync(Buffer.alloc(12)))));
});

test('a stencil ImageMask painted black is skipped (documented in README)', async () => {
  // pdf.js keeps stencils as masks (paintImageMaskXObject) with no colour
  // pixels to read; README "What it can't catch" lists stencil images.
  const r = await run(onePage('/Width 2 /Height 2 /ImageMask true /BitsPerComponent 1', '\x00\x00'));
  assert.equal(statuses(r)['under-box'], 'pass');
});

test('a 1x1 stencil ImageMask is painted as a solid box in the fill colour', async () => {
  // pdf.js turns it into paintSolidColorImageMask, a plain filled rectangle.
  await blackBox(onePage('/Width 1 /Height 1 /ImageMask true /BitsPerComponent 1', '\x00'));
});

test('a black JPEG with a half-transparent SMask is a warning', async () => {
  const smask = ['SMask', '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8', '\x80\x80\x80\x80'];
  const f = of(await run(onePage(`${J8} /ColorSpace /DeviceRGB`, jpeg('rgbBlack'), [smask])), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.equal(f[0].title, 'Text under an image on page 1');
  assert.match(f[0].detail, /could not be proven/);
  assert.equal(f[0].recovered, NAME);
});

test('a black JPEG with a fully opaque SMask is a black box', async () => {
  const smask = ['SMask', '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8', '\xff\xff\xff\xff'];
  await blackBox(onePage(`${J8} /ColorSpace /DeviceRGB`, jpeg('rgbBlack'), [smask]));
});

// How dark pdf.js makes "black" in each colour space. CMYK goes through
// pdf.js's own CMYK-to-RGB conversion, not to pure black: K=100% comes out
// as #2c2e35, luminance 0.181, so it is a black box by a margin of about
// 0.02 under DARK (0.2 in src/audit.js). These pin the measured values so a
// pdf.js upgrade that drifts them over the line fails here first.

// The luminance pdf.js gives the first filled rect, else the first pixel of
// the first image, on page 1. Call after run(), which sets the worker.
async function drawnLum(bytes) {
  const task = pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false });
  try {
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const model = walkOperatorList(await page.getOperatorList(), { OPS: pdfjs.OPS, page });
    if (model.rects.length) return model.rects[0].lum;
    const im = model.images[0];
    const objs = im.objId.startsWith('g_') ? page.commonObjs : page.objs;
    const img = await new Promise((resolve) => objs.get(im.objId, resolve));
    return luminance([img.data[0] / 255, img.data[1] / 255, img.data[2] / 255]);
  } finally {
    await task.destroy();
  }
}

// One page: the name, then a vector box over it in the given fill.
// cs: an optional /CS0 colour space, built with the Pdf (for indirect streams).
function vectorPage(fill, cs) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const res = cs ? ` /ColorSpace << /CS0 ${cs(pdf)} >>` : '';
  const content = text(72, 700, 12, NAME) + `q ${cs ? '/CS0 cs ' : ''}${fill} 70 697 ${textWidth(NAME, 12) + 4} 14 re f Q\n`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >>${res} >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// A tint transform taking one Black tint to CMYK (0 0 0 t).
const toK = (pdf) => {
  const fn = '{0 0 0 4 -1 roll}';
  return pdf.add(`<< /FunctionType 4 /Domain [0 1] /Range [0 1 0 1 0 1 0 1] /Length ${fn.length} >>\nstream\n${fn}\nendstream`);
};
// An ICCBased space whose profile pdf.js cannot parse: it uses /Alternate.
const iccK = (pdf) => {
  const s = 'not a real profile';
  return `[/ICCBased ${pdf.add(`<< /N 4 /Alternate /DeviceCMYK /Length ${s.length} >>\nstream\n${s}\nendstream`)} 0 R]`;
};

const BLACKS = [
  // [label, bytes, luminance measured with pdf.js 6]
  ['vector 0 0 0 1 k (K=100%)', () => vectorPage('0 0 0 1 k'), 0.181],
  ['vector rich black 0.6 0.4 0.4 1 k', () => vectorPage('0.6 0.4 0.4 1 k'), 0.028],
  ['vector /Separation /Black at tint 1', () => vectorPage('1 scn', (pdf) => `[/Separation /Black /DeviceCMYK ${toK(pdf)} 0 R]`), 0.181],
  ['vector /DeviceN [/Black] at tint 1', () => vectorPage('1 scn', (pdf) => `[/DeviceN [/Black] /DeviceCMYK ${toK(pdf)} 0 R]`), 0.181],
  ['vector ICCBased N=4 0 0 0 1 (Alternate DeviceCMYK)', () => vectorPage('0 0 0 1 sc', iccK), 0.181],
  ['vector Lab 0 0 0', () => vectorPage('0 0 0 sc', () => '[/Lab << /WhitePoint [0.9505 1 1.089] /Range [-100 100 -100 100] >>]'), 0],
  ['CMYK JPEG K=100%', () => onePage(`${J8} /ColorSpace /DeviceCMYK`, jpeg('cmykBlack')), 0.168],
  ['raw DeviceCMYK image 0 0 0 255', () => onePage(`${G2} /ColorSpace /DeviceCMYK`, '\x00\x00\x00\xff'.repeat(4)), 0.181],
];

for (const [label, make, lum] of BLACKS) {
  test(`black in another colour space is a black box: ${label}`, async () => {
    const bytes = make();
    await blackBox(bytes);
    const got = await drawnLum(bytes);
    assert.ok(Math.abs(got - lum) < 0.005, `luminance ${got.toFixed(4)}, measured ${lum}`);
    assert.ok(got < 0.2 - 0.015, `luminance ${got.toFixed(4)} is too close to DARK (0.2)`);
  });
}

test('a 0.25 g dark grey box is a filled box, not a black box', async () => {
  const bytes = vectorPage('0.25 g');
  const f = of(await run(bytes), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under a filled box on page 1');
  assert.ok(Math.abs((await drawnLum(bytes)) - 0.251) < 0.005);
});

test('a 0.2 g box sits exactly on DARK and is a filled box', async () => {
  const f = of(await run(vectorPage('0.2 g')), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Text under a filled box on page 1');
});
