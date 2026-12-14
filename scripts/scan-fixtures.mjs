// Scanned-PDF builders for tests and scripts/scan-bench.mjs: multi-page
// files where each page is one page-sized image with an invisible OCR layer,
// like the long scanned court filings blackbar sees in practice. No
// dependencies: images are 8-bit grey (Flate), 1-bit bilevel (Flate, plain or
// with /Decode [1 0]) or baseline JPEG (DCTDecode, written by the tiny
// encoder below).

import { deflateSync } from 'node:zlib';
import { Pdf, text } from './make-samples.mjs';

const latin1 = (b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1');

// Grey pixels (0 black .. 255 white) of a w x h page scan at iw x ih pixels.
// bars: page boxes [x0, y0, x1, y1] painted near-black, or in grey level
// tones[i] if given. A thin rule and a row of printed letter-sized blobs are
// drawn too.
export function scanPixels({ iw, ih, w = 612, h = 792, bars = [], tones = [], paper = 232 }) {
  const px = new Uint8Array(iw * ih).fill(paper);
  const sx = iw / w, sy = ih / h;
  const paint = ([x0, y0, x1, y1], v) => {
    for (let y = Math.round((h - y1) * sy); y < Math.round((h - y0) * sy); y++) {
      for (let x = Math.round(x0 * sx); x < Math.round(x1 * sx); x++) px[y * iw + x] = v;
    }
  };
  paint([72, 500, 540, 502], 20);
  for (let i = 0; i < 12; i++) paint([72 + i * 9, 696, 78 + i * 9, 706], 25);
  bars.forEach((b, i) => paint(b, tones[i] ?? 10));
  return px;
}

// 1 bit per pixel, rows padded to whole bytes, 1 is white (DeviceGray with
// the default Decode [0 1]), as CCITT and JBIG2 scans decode to.
export function bilevel(px, iw, ih) {
  const row = Math.ceil(iw / 8);
  const out = new Uint8Array(row * ih);
  for (let y = 0; y < ih; y++) {
    for (let x = 0; x < iw; x++) if (px[y * iw + x] >= 128) out[y * row + (x >> 3)] |= 0x80 >> (x & 7);
  }
  return out;
}

// ---------------------------------------------------------------- JPEG

// A baseline greyscale JPEG that keeps only each 8x8 block's mean (the DC
// coefficient, quantiser 1): blocky, but a real DCTDecode stream that any
// JPEG decoder, pdf.js's included, reads. Bar edges inside a block come out
// as in-between greys, much like JPEG ringing.
const DC_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0]; // standard luminance DC table
const DC_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

function huffCodes(bits, vals) {
  const codes = new Map();
  let code = 0, k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < bits[len - 1]; i++) codes.set(vals[k++], [code++, len]);
    code <<= 1;
  }
  return codes;
}

export function jpegGrey(px, iw, ih) {
  const dc = huffCodes(DC_BITS, DC_VALS);
  const bytes = [];
  let acc = 0, nbits = 0;
  const put = (v, len) => {
    for (let i = len - 1; i >= 0; i--) {
      acc = (acc << 1) | ((v >> i) & 1);
      if (++nbits === 8) {
        bytes.push(acc);
        if (acc === 0xff) bytes.push(0);
        acc = 0;
        nbits = 0;
      }
    }
  };
  let prev = 0;
  const bw = Math.ceil(iw / 8), bh = Math.ceil(ih / 8);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      let sum = 0;
      for (let y = 0; y < 8; y++) {
        const yy = Math.min(ih - 1, by * 8 + y);
        for (let x = 0; x < 8; x++) sum += px[yy * iw + Math.min(iw - 1, bx * 8 + x)];
      }
      const value = Math.round(sum / 8 - 1024); // DC of the level-shifted block
      const diff = value - prev;
      prev = value;
      const cat = diff === 0 ? 0 : 32 - Math.clz32(Math.abs(diff));
      put(...dc.get(cat));
      if (cat) put(diff < 0 ? diff + (1 << cat) - 1 : diff, cat);
      put(0, 1); // AC: end of block (the only AC code, '0')
    }
  }
  if (nbits) put(0x7f, 8 - nbits); // pad with 1 bits
  const seg = (marker, body) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body];
  const head = [
    0xff, 0xd8,
    ...seg(0xdb, [0, ...new Array(64).fill(1)]),
    ...seg(0xc0, [8, ih >> 8, ih & 0xff, iw >> 8, iw & 0xff, 1, 1, 0x11, 0]),
    ...seg(0xc4, [0x00, ...DC_BITS, ...DC_VALS]),
    ...seg(0xc4, [0x10, 1, ...new Array(15).fill(0), 0x00]),
    ...seg(0xda, [1, 1, 0x00, 0, 63, 0]),
  ];
  return Uint8Array.from([...head, ...bytes, 0xff, 0xd9]);
}

// ---------------------------------------------------------------- PDF

// An image XObject body for grey pixels px in one of the formats.
export function scanImageObject(px, iw, ih, format = 'gray8') {
  let dict, data;
  if (format === 'gray8') {
    dict = '/BitsPerComponent 8 /Filter /FlateDecode';
    data = deflateSync(px);
  } else if (format === 'bilevel') {
    dict = '/BitsPerComponent 1 /Filter /FlateDecode';
    data = deflateSync(bilevel(px, iw, ih));
  } else if (format === 'bilevel-decode') {
    // Bits stored inverted (1 is black) with /Decode [1 0], as some scanners write.
    dict = '/BitsPerComponent 1 /Decode [1 0] /Filter /FlateDecode';
    data = deflateSync(bilevel(px, iw, ih).map((b) => b ^ 0xff));
  } else if (format === 'jpeg') {
    dict = '/BitsPerComponent 8 /Filter /DCTDecode';
    data = jpegGrey(px, iw, ih);
  } else if (format === 'rgb8') {
    const rgb = new Uint8Array(px.length * 3);
    for (let i = 0; i < px.length; i++) rgb[3 * i] = rgb[3 * i + 1] = rgb[3 * i + 2] = px[i];
    dict = '/BitsPerComponent 8 /Filter /FlateDecode';
    data = deflateSync(rgb);
  } else if (format === 'gray8-decode') {
    // Levels stored inverted (0 is white) with /Decode [1 0].
    dict = '/BitsPerComponent 8 /Decode [1 0] /Filter /FlateDecode';
    data = deflateSync(px.map((v) => 255 - v));
  } else {
    throw new Error(`unknown scan format ${format}`);
  }
  const s = latin1(data);
  return `<< /Type /XObject /Subtype /Image /Width ${iw} /Height ${ih} /ColorSpace /Device${format === 'rgb8' ? 'RGB' : 'Gray'} ${dict} /Length ${s.length} >>\nstream\n${s}\nendstream`;
}

// Invisible (3 Tr) OCR lines.
const ocrLine = (x, y, s) => text(x, y, 10, s, '3 Tr ');

/**
 * A scanned PDF of US Letter pages. pages: [{ bars, tones, under }] where
 * bars are page boxes painted black (or in grey level tones[i]) and under[i]
 * is the OCR text drawn under bars[i] (default: none). Every page also gets body OCR lines away from the bars.
 */
export function scannedPdf(pages, { iw = 850, ih = 1100, format = 'gray8' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesNum = pdf.reserve();
  const kids = [];
  for (const [k, { bars = [], tones = [], under = [] }] of pages.entries()) {
    const im = pdf.add(scanImageObject(scanPixels({ iw, ih, bars, tones }), iw, ih, format));
    let ocr = ocrLine(72, 740, `Page ${k + 1}. The court finds as follows.`);
    for (let y = 300; y > 80; y -= 14) ocr += ocrLine(72, y, 'The parties agree that the motion was filed on time and served.');
    bars.forEach((b, i) => {
      if (under[i]) ocr += ocrLine(b[0] + 4, b[1] + 4, under[i]);
    });
    const content = `q 612 0 0 792 0 0 cm /Im1 Do Q\n${ocr}`;
    const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    kids.push(pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${im} 0 R >> >> /Contents ${c} 0 R >>`));
  }
  pdf.set(pagesNum, `<< /Type /Pages /Kids [${kids.map((n) => `${n} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

export const BAR_A = [100, 600, 250, 616];
export const BAR_B = [100, 400, 230, 416];

// n pages; every third page has two bars, one over a real name (a leak).
export function longScan(n = 120, opts) {
  const pages = [];
  for (let k = 0; k < n; k++) pages.push(k % 3 === 0 ? { bars: [BAR_A, BAR_B], under: ['Jane Doe', ''] } : {});
  return scannedPdf(pages, opts);
}

// ---------------------------------------------------------------- odd layouts

// Grey pixels px (w x h) turned upside down, mirrored, or a quarter turn
// (the result is h x w: pixel (x, y) is px at column y, row h - 1 - x), to
// be placed with a matching flipped, mirrored or turned matrix.
export const flipRows = (px, w, h) => {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) out.set(px.subarray((h - 1 - y) * w, (h - y) * w), y * w);
  return out;
};
export const mirror = (px, w, h) => {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = px[y * w + w - 1 - x];
  return out;
};
export const quarterTurn = (px, w, h) => {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < w; y++) for (let x = 0; x < h; x++) out[y * h + x] = px[(h - 1 - x) * w + y];
  return out;
};

/**
 * One page with any number of images and any content around them.
 * images: [{ px, iw, ih, format, place, smask }] (place: the cm matrix;
 * smask: give the image a fully opaque /SMask, so pdf.js hands it over as
 * RGBA). ocr: content drawn after the images (before them if textFirst).
 * media, crop, rotate: the page's MediaBox, CropBox and /Rotate.
 */
export function scanLayout({ images, ocr = '', textFirst = false, media = [0, 0, 612, 792], crop, rotate }) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const refs = images.map(({ px, iw, ih, format = 'gray8', smask }) => {
    let body = scanImageObject(px, iw, ih, format);
    if (smask) {
      const a = latin1(deflateSync(new Uint8Array(iw * ih).fill(255)));
      const m = pdf.add(`<< /Type /XObject /Subtype /Image /Width ${iw} /Height ${ih} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${a.length} >>\nstream\n${a}\nendstream`);
      body = body.replace('/Subtype /Image', `/Subtype /Image /SMask ${m} 0 R`);
    }
    return pdf.add(body);
  });
  const draw = images.map(({ place }, k) => `q ${place.join(' ')} cm /Im${k} Do Q\n`).join('');
  const content = textFirst ? ocr + draw : draw + ocr;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.next + 1;
  const boxes = `/MediaBox [${media.join(' ')}]${crop ? ` /CropBox [${crop.join(' ')}]` : ''}${rotate ? ` /Rotate ${rotate}` : ''}`;
  const xobjects = refs.map((n, k) => `/Im${k} ${n} 0 R`).join(' ');
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R ${boxes} /Resources << /Font << /F1 ${font} 0 R >> /XObject << ${xobjects} >> >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}
