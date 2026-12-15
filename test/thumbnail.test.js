// Page thumbnails (/Thumb): a small picture of the page saved with it. One
// drawn before the boxes went on still shows what they cover. Files are
// built here, with thumbnails painted pixel by pixel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth, box } from '../scripts/make-samples.mjs';
import { jpegGrey } from '../scripts/scan-fixtures.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const status = (r) => r.checks.find((c) => c.id === 'revisions').status;
const thumbs = (r) => r.findings.filter((f) => f.check === 'revisions' && /thumbnail/i.test(f.title));
const bin = (u8) => String.fromCharCode(...u8);

const W = 612, H = 792;
const NAME = 'Quinn Arbor';
const NW = textWidth(NAME, 12);
const COVER = [70, 696, 70 + NW + 4, 711]; // over the name at (72, 700), 12 pt
const coverOp = box(COVER[0], COVER[1], COVER[2] - COVER[0], COVER[3] - COVER[1]);
const HEADING = text(72, 740, 14, 'Witness statement');

// A grey thumbnail of a page (w x h pixels for the page as shown), white
// paper with a heading, and `under` painted where the cover is: 'text'
// (vertical strokes, like letters), 'black' (the box) or 'paper'.
function thumbPixels(under, { w = 153, h = 198, rotate = 0 } = {}) {
  const px = new Uint8Array(w * h).fill(255);
  // Page point -> thumbnail pixel, for the page as shown.
  const [pw, ph] = rotate % 180 ? [H, W] : [W, H];
  const at = (x, y) => {
    const [X, Y] = rotate === 90 ? [y, x] : rotate === 180 ? [W - x, y] : rotate === 270 ? [H - y, W - x] : [x, H - y];
    return [(X * w) / pw, (Y * h) / ph];
  };
  const paint = (b, fn) => {
    const [ax, ay] = at(b[0], b[1]);
    const [bx, by] = at(b[2], b[3]);
    for (let j = Math.floor(Math.min(ay, by)); j < Math.ceil(Math.max(ay, by)); j++) {
      for (let i = Math.floor(Math.min(ax, bx)); i < Math.ceil(Math.max(ax, bx)); i++) {
        if (i >= 0 && j >= 0 && i < w && j < h) px[j * w + i] = fn(i, j);
      }
    }
  };
  paint([72, 738, 220, 752], (i) => (i % 2 ? 60 : 200));
  if (under === 'text') paint(COVER, (i, j) => ((i + j) % 3 ? 235 : 40));
  if (under === 'black') paint(COVER, () => 0);
  return px;
}

// A thumbnail stream body in one of several encodings.
function thumbObj(px, w, h, format = 'gray') {
  if (format === 'gray') {
    return `<< /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${px.length} >>\nstream\n${bin(px)}\nendstream`;
  }
  if (format === 'rgb-png') {
    // RGB, deflated, PNG Paeth... here the "up" filter, with 3 bytes per pixel.
    const row = w * 3;
    const out = [];
    for (let j = 0; j < h; j++) {
      out.push(2);
      for (let i = 0; i < row; i++) {
        const v = px[j * w + Math.floor(i / 3)];
        const up = j ? px[(j - 1) * w + Math.floor(i / 3)] : 0;
        out.push((v - up) & 0xff);
      }
    }
    const data = bin(deflateSync(Uint8Array.from(out)));
    return `<< /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors 3 /Columns ${w} >> /Length ${data.length} >>\nstream\n${data}\nendstream`;
  }
  if (format === 'indexed-1bit') {
    // Two colours, one bit per pixel: index 0 black, 1 white.
    const row = Math.ceil(w / 8);
    const raw = new Uint8Array(row * h);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (px[j * w + i] >= 128) raw[j * row + (i >> 3)] |= 0x80 >> (i & 7);
    const data = bin(deflateSync(raw));
    return `<< /Width ${w} /Height ${h} /ColorSpace [/Indexed /DeviceRGB 1 <000000 FFFFFF>] /BitsPerComponent 1 /Filter /FlateDecode /Length ${data.length} >>\nstream\n${data}\nendstream`;
  }
  if (format === 'a85-indexed') {
    // As Illustrator writes it: ASCII85 over Flate, indexed colours with
    // the palette in a stream of its own (object 1000, added by onePage).
    const data = a85(deflateSync(px)) + '~>';
    return `<< /Width ${w} /Height ${h} /ColorSpace [/Indexed /DeviceRGB 255 1000 0 R] /BitsPerComponent 8 /Filter [/ASCII85Decode /FlateDecode] /Length ${data.length} >>\nstream\n${data}\nendstream`;
  }
  if (format === 'jpeg') {
    const data = bin(jpegGrey(px, w, h));
    return `<< /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode /Length ${data.length} >>\nstream\n${data}\nendstream`;
  }
  if (format === 'jpx') {
    const data = '\x00\x00\x00\x0cjP  \r\n\x87\n' + 'x'.repeat(40);
    return `<< /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /JPXDecode /Length ${data.length} >>\nstream\n${data}\nendstream`;
  }
  throw new Error(format);
}

// ASCII85 text for bytes.
function a85(u8) {
  let out = '';
  for (let i = 0; i < u8.length; i += 4) {
    const n = Math.min(4, u8.length - i);
    let v = 0;
    for (let k = 0; k < 4; k++) v = v * 256 + (k < n ? u8[i + k] : 0);
    if (n === 4 && v === 0) {
      out += 'z';
      continue;
    }
    const c = [];
    for (let k = 0; k < 5; k++) {
      c.unshift(String.fromCharCode(33 + (v % 85)));
      v = Math.floor(v / 85);
    }
    out += c.join('').slice(0, n + 1);
  }
  return out;
}

// A grey palette (index i is grey level i) in an ASCII85 + Flate stream.
function paletteObj() {
  const pal = new Uint8Array(256 * 3).map((_, k) => Math.floor(k / 3));
  const data = a85(deflateSync(pal)) + '~>';
  return `<< /Filter [/ASCII85Decode /FlateDecode] /Length ${data.length} >>\nstream\n${data}\nendstream`;
}

// One page with the heading and `content`, and a thumbnail when `under` is
// given. opts: format, rotate, thumb size.
function onePage(content, under, { format = 'gray', rotate = 0, w, h, after = null } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const [tw, th] = rotate % 180 ? [w ?? 198, h ?? 153] : [w ?? 153, h ?? 198];
  const thumb = under ? pdf.add(thumbObj(thumbPixels(under, { w: tw, h: th, rotate }), tw, th, format)) : null;
  if (format === 'a85-indexed') pdf.set(1000, paletteObj());
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 ${W} ${H}]${rotate ? ` /Rotate ${rotate}` : ''} /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R${thumb ? ` /Thumb ${thumb} 0 R` : ''} >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  if (after) after(pdf, pg);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// An uncompressed embedded file holding a small PDF whose page has the
// same object number as the real page, and no thumbnail.
const embedFakePage = (pdf, pg) => {
  const inner = `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n${pg} 0 obj\n<< /Type /Page /MediaBox [0 0 612 792] >>\nendobj\n`;
  pdf.add(`<< /Type /EmbeddedFile /Subtype /application#2Fpdf /Length ${inner.length} >>\nstream\n${inner}\nendstream`);
};

// The name removed and a box in its place: a proper redaction on the page.
const redacted = HEADING + coverOp;

test('a thumbnail showing text under a box is a leak', async () => {
  const r = await run(onePage(redacted, 'text'));
  assert.equal(status(r), 'leak');
  const f = thumbs(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].page, 1);
  assert.equal(f[0].title, 'Page thumbnail on page 1 shows the page before redaction');
  assert.match(f[0].detail, /153 x 198 pixels/);
  assert.deepEqual(f[0].rect.map(Math.round), COVER.map(Math.round));
  // Nothing on the page itself leaks.
  assert.equal(r.checks.find((c) => c.id === 'under-box').status, 'pass');
});

test('objects inside an embedded file do not replace the page and hide its thumbnail', async () => {
  const r = await run(onePage(redacted, 'text', { after: embedFakePage }));
  const f = thumbs(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
});

test('a thumbnail that is black under the box is clean', async () => {
  const r = await run(onePage(redacted, 'black'));
  assert.equal(thumbs(r).length, 0);
  assert.equal(status(r), 'pass');
});

test('a thumbnail on a page without boxes raises nothing', async () => {
  const r = await run(onePage(HEADING + text(72, 700, 12, NAME), 'text'));
  assert.equal(thumbs(r).length, 0);
  assert.equal(status(r), 'pass');
});

test('a page with dark shapes but no text (artwork, an icon) raises nothing', async () => {
  const r = await run(onePage(coverOp, 'text'));
  assert.equal(thumbs(r).length, 0);
});

test('a thumbnail with plain paper under the box is a warning', async () => {
  const f = thumbs(await run(onePage(redacted, 'paper')));
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.equal(f[0].title, 'Page thumbnail on page 1 stored in the file');
  assert.match(f[0].detail, /plain paper/);
});

test('a thumbnail in a filter blackbar does not decode is a warning', async () => {
  const f = thumbs(await run(onePage(redacted, 'text', { format: 'jpx' })));
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.equal(f[0].title, 'Page thumbnail on page 1 stored in the file');
  assert.match(f[0].detail, /JPXDecode/);
});

test('a thumbnail too small to see the box is a warning', async () => {
  // 20 x 26 pixels: the box is under one pixel tall.
  const f = thumbs(await run(onePage(redacted, 'text', { w: 20, h: 26 })));
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.match(f[0].detail, /too small/);
});

test('a thumbnail of the wrong shape is a warning', async () => {
  const f = thumbs(await run(onePage(redacted, 'text', { w: 198, h: 153 })));
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.match(f[0].detail, /shape does not match/);
});

for (const format of ['rgb-png', 'indexed-1bit', 'a85-indexed', 'jpeg']) {
  test(`a ${format} thumbnail is decoded: text under the box leaks, black does not`, async () => {
    // The test JPEG writer keeps only each 8 x 8 block's average, so its
    // thumbnail is drawn at half the page's size to keep the box visible.
    const opts = format === 'jpeg' ? { format, w: 306, h: 396 } : { format };
    const leak = thumbs(await run(onePage(redacted, 'text', opts)));
    assert.equal(leak.length, 1);
    assert.equal(leak[0].severity, 'leak');
    assert.equal(thumbs(await run(onePage(redacted, 'black', opts))).length, 0);
  });
}

test('a rotated page is compared as it is shown', async () => {
  const leak = thumbs(await run(onePage(redacted, 'text', { rotate: 90 })));
  assert.equal(leak.length, 1);
  assert.equal(leak[0].severity, 'leak');
  assert.equal(thumbs(await run(onePage(redacted, 'black', { rotate: 90 }))).length, 0);
});

test('white letters printed on the box do not count as text under it', async () => {
  // A black banner with a white label, in the thumbnail as on the page.
  const label = text(74, 700, 10, 'REDACTED', '1 g ');
  const r = await run(onePage(redacted + label, 'black'));
  assert.equal(thumbs(r).length, 0);
});

test('a page dict inside an object stream is read', async () => {
  // The same leak, with every plain object packed into an object stream
  // and a cross-reference stream pointing into it.
  const objs = [];
  const content = redacted;
  objs.push([1, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>']);
  objs.push([2, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`]);
  objs.push([3, thumbObj(thumbPixels('text'), 153, 198)]);
  objs.push([4, `<< /Type /Page /Parent 5 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 1 0 R >> >> /Contents 2 0 R /Thumb 3 0 R >>`]);
  objs.push([5, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>']);
  objs.push([6, '<< /Type /Catalog /Pages 5 0 R >>']);
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const loc = new Map();
  for (const [n, b] of objs.filter(([, b]) => b.includes('stream\n'))) {
    loc.set(n, [1, out.length]);
    out += `${n} 0 obj\n${b}\nendobj\n`;
  }
  const packed = objs.filter(([, b]) => !b.includes('stream\n'));
  let head = '', body = '';
  packed.forEach(([n, b], i) => {
    head += `${n} ${body.length} `;
    body += `${b}\n`;
    loc.set(n, [2, 7, i]);
  });
  const stm = bin(deflateSync(Buffer.from(head + body, 'latin1')));
  loc.set(7, [1, out.length]);
  out += `7 0 obj\n<< /Type /ObjStm /N ${packed.length} /First ${head.length} /Filter /FlateDecode /Length ${stm.length} >>\nstream\n${stm}\nendstream\nendobj\n`;
  loc.set(8, [1, out.length]);
  const rows = [];
  for (let n = 0; n <= 8; n++) {
    const [t, a, b = 0] = loc.get(n) || [0, 0, 255];
    rows.push(t, (a >> 24) & 255, (a >> 16) & 255, (a >> 8) & 255, a & 255, b);
  }
  const xs = bin(deflateSync(Uint8Array.from(rows)));
  const xrefAt = out.length;
  out += `8 0 obj\n<< /Type /XRef /Size 9 /W [1 4 1] /Root 6 0 R /Filter /FlateDecode /Length ${xs.length} >>\nstream\n${xs}\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`;
  const r = await run(Uint8Array.from(out, (ch) => ch.charCodeAt(0) & 0xff));
  const f = thumbs(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
});

// ---------------------------------------------------------------- encrypted

// RC4, for the standard security handler (revision 2, 40-bit key).
function rc4(key, data) {
  const s = [...Array(256).keys()];
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = new Uint8Array(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

test('an encrypted file that opens without a password is skipped', async () => {
  const PAD = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');
  const O = Buffer.alloc(32, 0x41);
  const ID = Buffer.alloc(16, 7);
  const P = Buffer.alloc(4);
  P.writeInt32LE(-4);
  const key = createHash('md5').update(Buffer.concat([PAD, O, P, ID])).digest().subarray(0, 5);
  const U = Buffer.from(rc4(key, PAD));
  const objKey = (num) => createHash('md5').update(Buffer.concat([key, Buffer.from([num & 255, (num >> 8) & 255, (num >> 16) & 255, 0, 0])])).digest().subarray(0, 10);
  const sealed = (num, s) => bin(rc4(objKey(num), Uint8Array.from(s, (ch) => ch.charCodeAt(0) & 0xff)));

  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const cNum = pdf.next;
  const c = sealed(cNum, redacted);
  pdf.add(`<< /Length ${c.length} >>\nstream\n${c}\nendstream`);
  const tNum = pdf.next;
  const raw = bin(thumbPixels('text'));
  const t = sealed(tNum, raw);
  pdf.add(`<< /Width 153 /Height 198 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${t.length} >>\nstream\n${t}\nendstream`);
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${cNum} 0 R /Thumb ${tNum} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  const enc = pdf.add(`<< /Filter /Standard /V 1 /R 2 /O <${O.toString('hex')}> /U <${U.toString('hex')}> /P -4 >>`);
  const r = await run(pdf.bytes(`/Root ${cat} 0 R /Encrypt ${enc} 0 R /ID [<${ID.toString('hex')}> <${ID.toString('hex')}>]`));
  // It opened and the page was read: the box shows as a box.
  assert.ok(r.findings.some((f) => f.check === 'widths') || r.checks.find((x) => x.id === 'widths').status !== 'na');
  assert.equal(thumbs(r).length, 0);
});
