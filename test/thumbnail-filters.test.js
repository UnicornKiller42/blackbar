// Page thumbnails stored behind the filters the raw reader learnt for page
// streams: LZW (older Acrobat and scanner software), RunLength, and ASCII85
// or ASCIIHex in front of them, with a PNG predictor after LZW. Before this
// such a thumbnail only raised "stored in the file"; now it is compared
// with the page like a Flate one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth, box } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const thumbs = (r) => r.findings.filter((f) => f.check === 'revisions' && /thumbnail/i.test(f.title));
const bin = (u8) => Buffer.from(u8).toString('latin1');

const W = 612, H = 792;
const NAME = 'Quinn Arbor';
const COVER = [70, 696, 70 + textWidth(NAME, 12) + 4, 711];
const HEADING = text(72, 740, 14, 'Witness statement');
const REDACTED = HEADING + box(COVER[0], COVER[1], COVER[2] - COVER[0], COVER[3] - COVER[1]);

// A 153 x 198 grey thumbnail: white paper, the heading, and under the
// cover either 'text' (strokes like letters) or 'black' (the box).
function thumbPixels(under) {
  const w = 153, h = 198;
  const px = new Uint8Array(w * h).fill(255);
  const paint = (b, fn) => {
    for (let j = Math.floor(((H - b[3]) * h) / H); j < Math.ceil(((H - b[1]) * h) / H); j++) {
      for (let i = Math.floor((b[0] * w) / W); i < Math.ceil((b[2] * w) / W); i++) px[j * w + i] = fn(i, j);
    }
  };
  paint([72, 738, 220, 752], (i) => (i % 2 ? 60 : 200));
  paint(COVER, under === 'text' ? (i, j) => ((i + j) % 3 ? 235 : 40) : () => 0);
  return { px, w, h };
}

// ---- encoders, as the PDF spec describes the filters

function lzw(bytes, early = 1) {
  const out = [];
  let acc = 0, nb = 0;
  const put = (code, w) => {
    acc = (acc << w) | code;
    nb += w;
    while (nb >= 8) {
      out.push((acc >>> (nb - 8)) & 255);
      nb -= 8;
    }
    acc &= (1 << nb) - 1;
  };
  let dict, next, width;
  const reset = () => {
    dict = new Map();
    for (let i = 0; i < 256; i++) dict.set(String.fromCharCode(i), i);
    next = 258;
    width = 9;
  };
  reset();
  put(256, 9);
  let w = '';
  for (const b of bytes) {
    const wc = w + String.fromCharCode(b);
    if (dict.has(wc)) {
      w = wc;
      continue;
    }
    put(dict.get(w), width);
    dict.set(wc, next++);
    if (next + early > 1 << width && width < 12) width++;
    if (next >= 4094) {
      put(256, width);
      reset();
    }
    w = String.fromCharCode(b);
  }
  if (w) put(dict.get(w), width);
  put(257, width);
  if (nb) put(0, 8 - nb);
  return Uint8Array.from(out);
}

function runLength(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; ) {
    let j = i;
    while (j < bytes.length && j - i < 128 && bytes[j] === bytes[i]) j++;
    if (j - i >= 2) {
      out.push(257 - (j - i), bytes[i]);
      i = j;
      continue;
    }
    let k = i + 1;
    while (k < bytes.length && k - i < 128 && !(k + 1 < bytes.length && bytes[k] === bytes[k + 1])) k++;
    out.push(k - i - 1, ...bytes.slice(i, k));
    i = k;
  }
  out.push(128);
  return Uint8Array.from(out);
}

function a85(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 4) {
    const n = Math.min(4, bytes.length - i);
    let v = 0;
    for (let k = 0; k < 4; k++) v = v * 256 + (k < n ? bytes[i + k] : 0);
    if (n === 4 && v === 0) {
      out += 'z';
      continue;
    }
    let g = '';
    for (let k = 0; k < 5; k++) {
      g = String.fromCharCode(33 + (v % 85)) + g;
      v = Math.floor(v / 85);
    }
    out += g.slice(0, n + 1);
  }
  return out.replace(/(.{72})/g, '$1\n') + '~>';
}

const hex = (bytes) => Buffer.from(bytes).toString('hex').replace(/(.{64})/g, '$1\n') + '>';

// PNG "up" rows (type 2) for one grey byte per pixel.
function pngUp(px, w) {
  const out = [];
  for (let j = 0; j < px.length / w; j++) {
    out.push(2);
    for (let i = 0; i < w; i++) out.push((px[j * w + i] - (j ? px[(j - 1) * w + i] : 0)) & 0xff);
  }
  return Uint8Array.from(out);
}

// Each encoding: [/Filter and /DecodeParms entries, stream data].
const ENCODED = {
  LZW: ({ px }) => ['/Filter /LZWDecode', bin(lzw(px))],
  'LZW with EarlyChange 0': ({ px }) => ['/Filter /LZWDecode /DecodeParms << /EarlyChange 0 >>', bin(lzw(px, 0))],
  'LZW with a PNG predictor': ({ px, w }) => [`/Filter /LZWDecode /DecodeParms << /Predictor 12 /Columns ${w} >>`, bin(lzw(pngUp(px, w)))],
  RunLength: ({ px }) => ['/Filter /RunLengthDecode', bin(runLength(px))],
  'ASCII85 over LZW': ({ px }) => ['/Filter [/A85 /LZW] /DecodeParms [null << /EarlyChange 1 >>]', a85(lzw(px))],
  'ASCIIHex over RunLength': ({ px }) => ['/Filter [/AHx /RL]', hex(runLength(px))],
  'LZW over Flate with a predictor on the Flate': ({ px, w }) => [
    `/Filter [/LZWDecode /FlateDecode] /DecodeParms [null << /Predictor 12 /Columns ${w} >>]`,
    bin(lzw(new Uint8Array(deflateSync(pngUp(px, w))))),
  ],
};

function onePage(content, under, encoding) {
  const t = thumbPixels(under);
  const [filter, data] = ENCODED[encoding](t);
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const thumb = pdf.add(`<< /Width ${t.w} /Height ${t.h} /ColorSpace /DeviceGray /BitsPerComponent 8 ${filter} /Length ${data.length} >>\nstream\n${data}\nendstream`);
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Thumb ${thumb} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

for (const encoding of Object.keys(ENCODED)) {
  test(`a thumbnail stored with ${encoding} is compared with the page`, async () => {
    const leak = thumbs(await run(onePage(REDACTED, 'text', encoding)));
    assert.equal(leak.length, 1);
    assert.equal(leak[0].severity, 'leak');
    assert.equal(leak[0].title, 'Page thumbnail on page 1 shows the page before redaction');
    assert.equal(thumbs(await run(onePage(REDACTED, 'black', encoding))).length, 0);
  });
}

test('a broken LZW thumbnail is a warning, not a crash', async () => {
  const pdf = new Pdf();
  const c = pdf.add(`<< /Length ${REDACTED.length} >>\nstream\n${REDACTED}\nendstream`);
  const data = '\xff\xff\xff\xff\xff\xff';
  const thumb = pdf.add(`<< /Width 153 /Height 198 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /LZWDecode /Length ${data.length} >>\nstream\n${data}\nendstream`);
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 ${W} ${H}] /Contents ${c} 0 R /Thumb ${thumb} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  const f = thumbs(await run(pdf.bytes(`/Root ${cat} 0 R`)));
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.match(f[0].detail, /could not be decoded/);
});
