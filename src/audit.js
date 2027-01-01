// blackbar analysis engine. Runs entirely on this device with pdf.js.
//
//   import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
//   const report = await audit(bytes, { pdfjs, onProgress, signal });
//
// See the contract in the README for the Report shape.

import './audit-polyfills.js';
import { walkOperatorList, luminance, flattenPath, insidePolys, MAX_DOC_BANDS, LIGHT, stackCell } from './audit-ops.js';

export const CHECKS = [
  ['under-box', 'Text under boxes'],
  ['unapplied', 'Unapplied redactions'],
  ['revisions', 'Earlier versions'],
  ['hidden', 'Hidden text'],
  ['outside', 'Text outside the page'],
  ['metadata', 'Metadata'],
  ['attachments', 'Attachments'],
  ['widths', 'Box widths'],
];

const DARK = 0.2;
const MAX_REVISIONS = 12;

const FIX_REMOVE =
  "Remove the text itself, not just what covers it. Use a tool that removes the text, such as Acrobat's Redact > Apply, then save as a new file.";

// ---------------------------------------------------------------- geometry

const area = (b) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
const intersect = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const overlaps = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
const union = (a, b) => (a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : [...b]);
// Share of box a that b covers.
const coverage = (a, b) => {
  const ar = area(a);
  return ar > 0 ? area(intersect(a, b)) / ar : 0;
};
const contains = (b, x, y) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3];
const center = (b) => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
const normRect = (r) => [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
const round2 = (b) => b && b.map((v) => Math.round(v * 100) / 100);

// Items bucketed into horizontal bands by their box, so a query only looks at
// items near it instead of every item on the page. near(box) returns the
// items whose box overlaps it, in their original order (same result as
// items.filter((it) => overlaps(it.box, box))).
const BAND = 24;
const bandsOf = (b) => {
  const lo = Math.floor(b?.[1] / BAND), hi = Math.floor(b?.[3] / BAND);
  return Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi ? [lo, hi] : null;
};
function bandIndex(items) {
  const bands = new Map();
  const wide = []; // items spanning many bands (page backgrounds) or with an odd box
  items.forEach((it, i) => {
    const r = bandsOf(it.box);
    if (!r || r[1] - r[0] > 8) return void wide.push(i);
    for (let k = r[0]; k <= r[1]; k++) {
      if (!bands.has(k)) bands.set(k, []);
      bands.get(k).push(i);
    }
  });
  // keep(item) must be false for items whose box shares no band with box.
  return (box, keep = (it) => overlaps(it.box, box)) => {
    const r = bandsOf(box);
    if (!r || r[1] - r[0] > 64) return items.filter(keep);
    const seen = new Set(wide);
    const ids = [...wide];
    for (let k = r[0]; k <= r[1]; k++) for (const i of bands.get(k) || []) if (!seen.has(i)) seen.add(i), ids.push(i);
    ids.sort((a, b) => a - b);
    const out = [];
    for (const i of ids) if (keep(items[i])) out.push(items[i]);
    return out;
  };
}

const median = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const clean = (s) => s.replace(/\s+/g, ' ').trim();
// English plural of a noun or noun phrase: addresses, entries, words.
const pluralOf = (w) => (/(?:s|x|z|ch|sh)$/i.test(w) ? `${w}es` : /[^aeiou]y$/i.test(w) ? `${w.slice(0, -1)}ies` : `${w}s`);
const plural = (n, word, many = pluralOf(word)) => `${n} ${n === 1 ? word : many}`;
const colourWord = (lum) => (lum < DARK ? 'black' : lum > 0.9 ? 'white' : 'filled');

// Right-to-left text (Hebrew, Arabic) is mostly drawn in visual order, the
// letter furthest left first, so read as drawn a name comes out backwards.
// pdf.js turns each piece of text back into reading order with the Unicode
// bidi algorithm, taking it as right to left when at least 30% of it is
// right-to-left letters or Arabic digits, or it is 4 characters or less;
// this does the same, without embeddings and mirrored brackets. Text with
// no right-to-left letter is returned as it is.
const RTL_CHAR = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
const bidiType = (c) => {
  if (/\p{M}/u.test(c)) return 'NSM';
  if (/[\u0660-\u0669\u066b\u066c]/.test(c)) return 'AN';
  if (/[0-9\u06f0-\u06f9]/.test(c)) return 'EN';
  if (RTL_CHAR.test(c)) return 'R';
  if (/[+-]/.test(c)) return 'ES';
  if (/[,.\/:\u00a0]/.test(c)) return 'CS';
  if (/[#$%\u00a2-\u00a5\u00b0\u00b1\u2030-\u2034\u20a0-\u20cf]/.test(c)) return 'ET';
  if (/\s/.test(c)) return 'WS';
  return /\p{L}/u.test(c) ? 'L' : 'ON';
};
function logicalOrder(s) {
  if (!RTL_CHAR.test(s)) return s;
  const chars = [...s];
  const n = chars.length;
  const t = chars.map(bidiType);
  const rtl = t.filter((x) => x === 'R' || x === 'AN').length;
  const e = rtl / n < 0.3 && n > 4 ? 0 : 1;
  const sos = e ? 'R' : 'L';
  // W1: a mark takes the type of what it is on.
  for (let i = 0; i < n; i++) if (t[i] === 'NSM') t[i] = i ? t[i - 1] : sos;
  // W4: one separator between two numbers of a kind joins them.
  for (let i = 1; i < n - 1; i++) {
    if (t[i] === 'ES' && t[i - 1] === 'EN' && t[i + 1] === 'EN') t[i] = 'EN';
    else if (t[i] === 'CS' && (t[i - 1] === 'EN' || t[i - 1] === 'AN') && t[i + 1] === t[i - 1]) t[i] = t[i - 1];
  }
  // W5: currency and percent signs next to a number go with it.
  for (let i = 0; i < n; i++) {
    if (t[i] !== 'ET') continue;
    let j = i;
    while (j < n && t[j] === 'ET') j++;
    if ((i > 0 && t[i - 1] === 'EN') || (j < n && t[j] === 'EN')) for (let k = i; k < j; k++) t[k] = 'EN';
    i = j - 1;
  }
  // W6, W7: other separators are neutral; a number after Latin is Latin.
  let strong = sos;
  for (let i = 0; i < n; i++) {
    if (t[i] === 'ES' || t[i] === 'CS' || t[i] === 'ET') t[i] = 'ON';
    if (t[i] === 'L' || t[i] === 'R') strong = t[i];
    else if (t[i] === 'EN' && strong === 'L') t[i] = 'L';
  }
  // N1, N2: spaces and punctuation between two of one direction take it
  // (numbers count as right to left), others the paragraph's.
  const dir = (x) => (x === 'L' ? 'L' : 'R');
  for (let i = 0; i < n; i++) {
    if (t[i] !== 'WS' && t[i] !== 'ON') continue;
    let j = i;
    while (j < n && (t[j] === 'WS' || t[j] === 'ON')) j++;
    const before = i ? dir(t[i - 1]) : sos;
    const after = j < n ? dir(t[j]) : sos;
    const d = before === after ? before : sos;
    for (let k = i; k < j; k++) t[k] = d;
    i = j - 1;
  }
  // I1, I2: levels; L2: reverse every run at each level from the highest down.
  const level = t.map((x) => (e ? (x === 'R' ? 1 : 2) : x === 'L' ? 0 : x === 'R' ? 1 : 2));
  const swap = (a, i, j) => {
    const x = a[i];
    a[i] = a[j];
    a[j] = x;
  };
  for (let lv = level.reduce((a, b) => Math.max(a, b), 0); lv >= 1; lv--) {
    for (let i = 0; i < n; i++) {
      if (level[i] < lv) continue;
      let j = i;
      while (j < n && level[j] >= lv) j++;
      for (let a = i, b = j - 1; a < b; a++, b--) swap(chars, a, b), swap(level, a, b);
      i = j;
    }
  }
  return chars.join('');
}

// Whether a word break or a new line falls between glyph a and glyph b, the
// next one drawn, of another text run: a writer that places each word or
// line with its own Td or BT draws no space glyph between them. The glyphs
// are measured along b's line (its run's matrix, so sideways text works
// too): b more than half a line off a's line, or more than 0.15 of the line
// height past it (as pdf.js getTextContent spaces words), starts a new word.
function breakBetween(a, b, runs) {
  if (!runs || a.run === b.run || a.space || b.space) return false;
  const m = runs[b.run]?.m;
  if (!m) return false;
  const lu = Math.hypot(m[0], m[1]), lv = Math.hypot(m[2], m[3]);
  if (!(lu > 0 && lv > 0)) return false;
  const ux = m[0] / lu, uy = m[1] / lu, vx = m[2] / lv, vy = m[3] / lv;
  const w = (g) => g.box[2] - g.box[0], h = (g) => g.box[3] - g.box[1];
  const along = (g) => Math.abs(ux) * w(g) + Math.abs(uy) * h(g);
  const across = (g) => Math.abs(vx) * w(g) + Math.abs(vy) * h(g);
  const line = Math.max(across(a), across(b));
  if (!(line > 0)) return false;
  const dx = (b.box[0] + b.box[2] - a.box[0] - a.box[2]) / 2, dy = (b.box[1] + b.box[3] - a.box[1] - a.box[3]) / 2;
  if (Math.abs(dx * vx + dy * vy) > 0.5 * line) return true;
  return Math.abs(dx * ux + dy * uy) - (along(a) + along(b)) / 2 > 0.15 * line;
}

// Join glyphs in reading order into text: line by line, right-to-left text
// turned from the order it is drawn in into the order it is read in. With
// runs (the page's text runs), words and lines drawn as runs of their own
// are kept apart by a space.
function textOf(glyphList, runs = null) {
  const drawn = glyphList.map((g, i) => ((g.gap && i) || (i && breakBetween(glyphList[i - 1], g, runs)) ? ` ${g.ch}` : g.ch));
  const plain = drawn.join('');
  if (!RTL_CHAR.test(plain)) return clean(plain);
  // A new line starts at a glyph that shares less than half its height
  // with the glyph before it.
  const lines = [];
  let line = '';
  for (const [i, g] of glyphList.entries()) {
    const prev = glyphList[i - 1];
    if (prev) {
      const shared = Math.min(prev.box[3], g.box[3]) - Math.max(prev.box[1], g.box[1]);
      if (!(shared >= 0.5 * Math.min(prev.box[3] - prev.box[1], g.box[3] - g.box[1]))) lines.push(line), (line = '');
    }
    line += drawn[i];
  }
  lines.push(line);
  return clean(lines.map(logicalOrder).join(''));
}

// ---------------------------------------------------------------- pdf.js setup

function setupWorker(pdfjs) {
  const opts = pdfjs.GlobalWorkerOptions;
  // In Node, pdf.js defaults to './pdf.worker.mjs', which is not the vendored name.
  if (opts && (!opts.workerSrc || opts.workerSrc === './pdf.worker.mjs')) {
    opts.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
  }
}

async function openDocument(pdfjs, data) {
  const task = pdfjs.getDocument({
    data,
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    // Raw pixels instead of ImageBitmaps, so images over text can be read.
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    verbosity: pdfjs.VerbosityLevel?.ERRORS ?? 0,
  });
  try {
    return await task.promise;
  } catch (err) {
    task.destroy?.();
    throw err;
  }
}

async function closeDocument(doc) {
  try {
    if (typeof doc.destroy === 'function') await doc.destroy();
    else await doc.loadingTask?.destroy();
  } catch {
    // already gone
  }
}

// A plain sentence for the person checking the file; what pdf.js said is
// kept as the cause, as its wording is meant for developers.
function plainError(err, fallback = 'This PDF could not be read. It may be damaged or use a feature blackbar can\'t read.') {
  if (err?.plain) return err;
  const name = err?.name || '';
  let message = fallback;
  if (name === 'PasswordException') message = 'This PDF is password-protected. Remove the password and try again.';
  // pdf.js opens only the standard password security. Certificate security
  // (for named recipients) or a vendor's own handler is not damage.
  else if (/^(?:unknown encryption method|unsupported encryption algorithm)$/.test(err?.message || '')) {
    message = "This PDF is encrypted in a way blackbar can't open, such as certificate security for named recipients. Save an unencrypted copy and check that.";
  } else if (name === 'InvalidPDFException') message = 'This file is not a PDF, or it is too damaged to read.';
  return Object.assign(new Error(message, { cause: err }), { plain: true });
}

// ---------------------------------------------------------------- image pixels

const IMAGE_WAIT_MS = 3000;
const MAX_SAMPLES = 4096;
// A picture that looks white is read at more points: a thin pen line on white
// paper (a scanned signature) can lie between the few above.
const WHITE_SAMPLES = 1 << 18;

// An image's decoded pixels, or null if pdf.js did not hand them over in time.
async function imagePixels(page, im) {
  if (im.inline) return im.inline;
  if (!im.objId) return null;
  const objs = im.objId.startsWith('g_') ? page.commonObjs : page.objs;
  try {
    if (objs.has(im.objId)) return objs.get(im.objId);
  } catch {
    return null;
  }
  let timer;
  const ready = new Promise((resolve) => {
    try {
      objs.get(im.objId, resolve, () => resolve(null));
    } catch {
      resolve(null);
    }
  });
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), IMAGE_WAIT_MS);
  });
  try {
    return await Promise.race([ready, late]);
  } finally {
    clearTimeout(timer);
  }
}

// { transparent, dark, white } for pdf.js image data (kind 1: 1-bit grey, 2: RGB,
// 3: RGBA); null if unreadable. Colour is sampled, alpha is read in full.
function pixelStats(img) {
  const { width: w, height: h, kind, data } = img || {};
  if (!data || !(w > 0) || !(h > 0)) return null;
  const n = w * h;
  const row = Math.ceil(w / 8);
  const need = kind === 1 ? row * h : kind === 2 ? n * 3 : kind === 3 ? n * 4 : Infinity;
  if (data.length < need) return null;
  let transparent = false;
  if (kind === 3) {
    for (let i = 3; i < need; i += 4) {
      if (data[i] < 255) {
        transparent = true;
        break;
      }
    }
  }
  const tone = (k) => {
    if (kind === 1) {
      const x = k % w, y = (k / w) | 0;
      return (data[y * row + (x >> 3)] >> (7 - (x & 7))) & 1; // 0 is black
    }
    const o = k * (kind === 2 ? 3 : 4);
    return luminance([data[o] / 255, data[o + 1] / 255, data[o + 2] / 255]);
  };
  let hi = 0, lo = 1;
  const step = Math.max(1, Math.floor(n / MAX_SAMPLES));
  for (let k = 0; k < n && (hi < DARK || lo > LIGHT); k += step) {
    const lum = tone(k);
    hi = Math.max(hi, lum);
    lo = Math.min(lo, lum);
  }
  // Every few pixels of every row, starting further along in each, so the
  // points do not line up in a few columns when the width is a round number.
  const gap = Math.max(1, Math.floor(n / WHITE_SAMPLES));
  for (let y = 0; y < h && lo > LIGHT; y++) {
    for (let x = (y * 7) % gap; x < w && lo > LIGHT; x += gap) lo = Math.min(lo, tone(y * w + x));
  }
  return { transparent, dark: hi < DARK, white: lo > LIGHT };
}

// Text painted in a light colour (or fully transparent): it can only be read
// on something coloured beneath it.
const lightText = (run) => [0, 2, 4, 6].includes(run.mode % 8) && (run.lum > LIGHT || run.alpha === 0);

// Indices of the light runs drawn on top of image im where the image itself
// is near white: every glyph centre that falls on the image lands on a pixel
// that, at its own and the image's opacity over a white page, is lighter than
// LIGHT. Such an image is no background for white text. Only the pixel under
// each glyph centre is read, so the white part of a picture that is dark
// elsewhere counts as white. Fully transparent text is left out: nothing of it
// shows on any backdrop, and over a picture it is the picture's own text
// (macOS lays each colour emoji's character over its bitmap at /ca 0, and the
// centre of a family emoji falls between the figures). { runs, glyphs }:
// those runs, and every glyph of a light run whose centre lands on a light
// pixel (for lines only partly on white, see checkHidden). Null if the
// pixels are in a shape not handled.
function whiteUnderText(model, im, img) {
  const { width: w, height: h, kind, data } = img || {};
  const m = im.ctm;
  if (!data || !m || !(w > 0) || !(h > 0)) return null;
  const row = Math.ceil(w / 8);
  const need = kind === 1 ? row * h : kind === 2 ? w * h * 3 : kind === 3 ? w * h * 4 : Infinity;
  if (data.length < need) return null;
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det) return null;
  const fade = im.alpha >= 0 && im.alpha <= 1 ? im.alpha : 1;
  // Luminance seen at (x, y) on the page, or null off the image.
  const seen = (x, y) => {
    const dx = x - m[4], dy = y - m[5];
    const u = (m[3] * dx - m[2] * dy) / det;
    const v = (m[0] * dy - m[1] * dx) / det;
    if (u < 0 || u >= 1 || v <= 0 || v > 1) return null;
    const px = Math.min(w - 1, Math.floor(u * w));
    const py = Math.min(h - 1, Math.floor((1 - v) * h));
    let lum, a = 1;
    if (kind === 1) lum = (data[py * row + (px >> 3)] >> (7 - (px & 7))) & 1;
    else {
      const o = (py * w + px) * (kind === 2 ? 3 : 4);
      lum = luminance([data[o] / 255, data[o + 1] / 255, data[o + 2] / 255]);
      if (kind === 3) a = data[o + 3] / 255;
    }
    a *= fade;
    return a * lum + (1 - a);
  };
  const runs = new Set(), glyphs = new Set();
  for (const run of model.runs) {
    if (run.idx < im.idx || !lightText(run) || run.alpha === 0 || !overlaps(run.box, im.box)) continue;
    let on = 0, light = true;
    for (const gi of run.glyphs) {
      const g = model.glyphs[gi];
      if (g.space) continue;
      const lum = seen(...center(g.box));
      if (lum === null) continue;
      on++;
      if (lum <= LIGHT) light = false;
      else glyphs.add(gi);
    }
    if (on && light) runs.add(run.idx);
  }
  return { runs, glyphs };
}

// Glyphs (drawn before the image) that show through transparent pixels of an
// RGBA image: a signature or stamp on top of a line hides nothing. Five points
// inside each glyph are looked up; a glyph is clear if two or more fall on
// pixels that let it show: (nearly) fully transparent, or half-transparent
// and not dark (coloured stamp ink). A pen stroke across a letter leaves it
// readable, a solid bar covers all five. Half-transparent dark pixels count
// as covering, like a see-through box.
function clearGlyphs(model, im, img) {
  const clear = new Set();
  const { width: w, height: h, kind, data } = img || {};
  const m = im.ctm;
  if (kind !== 3 || !data || !m || data.length < w * h * 4) return clear;
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det) return clear;
  const shows = (x, y) => {
    const dx = x - m[4], dy = y - m[5];
    const u = (m[3] * dx - m[2] * dy) / det;
    const v = (m[0] * dy - m[1] * dx) / det;
    if (u < 0 || u >= 1 || v <= 0 || v > 1) return true; // off the image
    const px = Math.min(w - 1, Math.floor(u * w));
    const py = Math.min(h - 1, Math.floor((1 - v) * h));
    const o = (py * w + px) * 4;
    const a = data[o + 3];
    if (a < 64) return true;
    return a < 250 && luminance([data[o] / 255, data[o + 1] / 255, data[o + 2] / 255]) >= DARK;
  };
  for (const run of model.runs) {
    if (run.idx > im.idx || !overlaps(run.box, im.box)) continue;
    for (const gi of run.glyphs) {
      const [x0, y0, x1, y1] = model.glyphs[gi].box;
      const xs = [0.5, 0.25, 0.75, 0.25, 0.75].map((f) => x0 + f * (x1 - x0));
      const ys = [0.5, 0.25, 0.25, 0.75, 0.75].map((f) => y0 + f * (y1 - y0));
      let n = 0;
      for (let k = 0; k < 5; k++) if (shows(xs[k], ys[k])) n++;
      if (n >= 2) clear.add(gi);
    }
  }
  return clear;
}

// ---------------------------------------------------------------- scanned pages
//
// A scan is stored as one image the size of the page, often with an invisible
// OCR text layer on top. The image is not a box: it is the page. Black bars
// painted into its pixels are the boxes, and the OCR words under them are
// what may have leaked.

const SCAN_PAGE = 0.75; // share of the page an image must cover to be a scan
const SCAN_DARK = 0.5; // ...and at most this share of it may be dark
const SCAN_GRID = 1000; // longest side of the cell grid bars are found on
const BAR_SHORT = 5; // pt, shortest side of a bar
const BAR_LONG = 12; // pt, longest side of a bar
const BAR_SOLID = 0.85; // share of dark cells in a bar's (possibly tilted) box
const BAR_MAX = 0.4; // a dark region over this share of the image is no bar
const BAR_TILT = 3; // degrees: most a bar may lean off the page axes (scanner skew)
const BAR_LIGHT = 0.6; // a cell this light or lighter is paper, not toner
const BAR_HOLES = 0.03; // most share of a bar that may be light cells it encloses
const BAR_HOLE_PT = 5; // pt: an enclosed light patch this long is a letter, not a speck
const BAR_TRIM = 0.05; // share of cells a box may leave out at each end (ragged edges)
// Grey bars (flat fills between black and the paper's tone):
const GREY_PAPER = 0.9; // the paper's tone is this percentile of cell tones
const GREY_GAP = 0.2; // a grey cell is at least this much darker than the paper
const GREY_JOIN = 0.06; // neighbouring cells this close in tone belong to one fill
const GREY_FLAT = 0.05; // most standard deviation of the pixels in a fill
const GREY_HOLE = 0.15; // an enclosed cell this far off the fill's tone is a hole
const GREY_RING = 0.6; // least share of paper in a ring around a fill...
const GREY_RING_PT = [2, 5]; // ...this far (pt) out from its box
const GREY_SHORT = 8; // pt, shortest side of a grey bar (a thin rule blurred by JPEG is grey too)
const GREY_LONG = 24; // pt, longest side of a grey bar (a letter or two printed as flat grey is not one)
// White-out (words in the OCR layer over blank paper):
const WHITE_INK = 0.1; // a pixel this much darker than the paper is ink
const WHITE_PAD = 0.3; // blank margin needed around a word, as a share of its height
const WHITE_WORDS = 2; // fewest real words over blank paper to report
const WHITE_SHARE = 0.25; // most share of a page's OCR words that may be over blank paper

// Luminance at pixel (x, y) of pdf.js image data, or null if unreadable.
function lumReader(img) {
  const { width: w, height: h, kind, data } = img || {};
  if (!data || !(w > 0) || !(h > 0)) return null;
  const row = Math.ceil(w / 8);
  const need = kind === 1 ? row * h : kind === 2 ? w * h * 3 : kind === 3 ? w * h * 4 : Infinity;
  if (data.length < need) return null;
  if (kind === 1) return (x, y) => (data[y * row + (x >> 3)] >> (7 - (x & 7))) & 1; // 0 is black
  const n = kind === 2 ? 3 : 4;
  return (x, y) => {
    const o = (y * w + x) * n;
    return (0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]) / 255;
  };
}

// The cell grid of a scan (see scanOf): cells s x s pixels, step apart
// samples in each. Returns { dark, light, tone, hist, darkCells }: which
// cells are dark (below DARK) or light (BAR_LIGHT or lighter), each cell's
// mean tone (0..255), a histogram of the tones, and how many cells are dark.
// Kept apart from scanOf so this loop, which reads every sampled pixel, is
// compiled on its own.
function sampleCells(img, lum, s, step, gw, gh) {
  const { width: w, height: h, kind, data } = img;
  const ch = kind === 2 ? 3 : 4; // bytes a pixel for kinds 2 and 3
  const scale = kind === 1 ? 1 : 1 / 255;
  const n = gw * gh;
  const dark = new Uint8Array(n);
  const light = new Uint8Array(n);
  const tone = new Uint8Array(n);
  const hist = new Uint32Array(256);
  let darkCells = 0;
  for (let cy = 0; cy < gh; cy++) {
    for (let cx = 0; cx < gw; cx++) {
      let sum = 0, cnt = 0;
      const xa = cx * s, xb = Math.min(w, (cx + 1) * s);
      for (let y = cy * s; y < Math.min(h, (cy + 1) * s); y += step) {
        if (kind === 1) {
          for (let x = xa; x < xb; x += step) sum += lum(x, y), cnt++;
        } else {
          // lumReader inlined: this loop reads every scan pixel sampled.
          for (let x = xa, o = (y * w + xa) * ch; x < xb; x += step, o += step * ch) {
            sum += 0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2];
            cnt++;
          }
        }
      }
      if (!cnt) continue;
      const i = cy * gw + cx;
      const mean = (sum / cnt) * scale;
      hist[(tone[i] = (mean * 255 + 0.5) | 0)]++;
      if (mean < DARK) dark[i] = 1, darkCells++;
      else if (mean >= BAR_LIGHT) light[i] = 1;
    }
  }
  return { dark, light, tone, hist, darkCells };
}

// Black and grey bars painted into a scan, as page boxes, and OCR words over
// blank paper in it (model: the page model, for its OCR layer). null if the
// image is not a scan (under SCAN_PAGE of the page, unless tile says it is
// a piece of one (see scanTiles), mostly dark, or unreadable).
// The image is cut into a grid of cells (one per pixel for small images, at
// most SCAN_GRID on the long side); a cell is dark when the mean luminance
// of the pixels sampled in it is below DARK, so JPEG noise and stray light
// specks inside a bar average out. Connected dark cells (4-neighbours) form
// a region, and a region is a bar when:
// - it is at least BAR_SHORT x BAR_LONG pt on the page and not most of the
//   image (BAR_MAX): letters, rules and table lines are too small or thin;
// - it is solid: BAR_SOLID of its box is dark (see barBox). The box runs
//   along the page axes or, when the region leans at most BAR_TILT degrees
//   off them (scanner skew), along its own main axis: a long thin bar tilted
//   1.5 degrees fills far less than BAR_SOLID of its bounding box. Its sides
//   leave out the outermost BAR_TRIM of cells at each end, so a ragged or
//   noisy edge does not count against a bar. Letter clusters, rules with a
//   blob on them and round shapes stay too hollow;
// - it is uniformly dark inside: light cells (BAR_LIGHT or lighter) that it
//   encloses, cut off from the edge of its bounding box by dark cells and at
//   least 2 cells in from that edge, are at most BAR_HOLES of it, and none
//   of the patches they form is BAR_HOLE_PT long or longer. A heading
//   banner with white letters in it is full of such holes, and even one
//   short word in a wide banner makes letter-sized patches; a bar has none,
//   or a few specks of dust (JPEG noise is darker than BAR_LIGHT). Light
//   paper in the corners of a tilted bar's bounding box touches the edge,
//   so it is not a hole.
// Grey bars are found the same way on regions of grey cells: cells at least
// GREY_GAP darker than the paper (the GREY_PAPER percentile of cell tones)
// but not dark, whose own samples are flat, joined to neighbours within
// GREY_JOIN in tone, so a fill of one tone stays one region. On top of the
// solidity and tilt rules, a grey bar must be:
// - at least GREY_SHORT x GREY_LONG pt: a thin rule smeared by JPEG, or a
//   letter or two printed as a flat grey blob, is smaller;
// - a flat fill: all its sampled pixels within GREY_FLAT standard
//   deviation. Photos, halftone dots and text are far rougher;
// - on paper: on GREY_RING of a ring GREY_RING_PT out from its box, cells
//   are smooth and lighter than the fill. A smooth patch of a photo, or the
//   in-between grey edge of a black bar, has darker or rough surroundings;
// - free of letters: cells off its tone by GREY_HOLE or more that it
//   encloses are holes on the BAR_HOLES and BAR_HOLE_PT rules, so a shaded
//   table header with text in it is no bar.
// Returns { bars, grey, blank }: grey[k] says whether bars[k] is grey, and
// blank lists the OCR words over blank paper (see blankWords). big lists the
// black and grey areas too large for a bar (BAR_MAX) but as solid as one,
// { box, bar }: they are not checked, which the OCR warning says. bar: a
// black one with no more light in it than a bar may hold. A mostly dark scan
// gives null and sets im.scanDark, for the same warning.
function scanOf(img, im, view, model, tile = false) {
  if (!tile && coverage(view, im.box) < SCAN_PAGE) return null;
  const lum = lumReader(img);
  if (!lum) return null;
  const { width: w, height: h } = img;
  const s = Math.max(1, Math.ceil(Math.max(w, h) / SCAN_GRID));
  const gw = Math.ceil(w / s), gh = Math.ceil(h / s);
  const step = Math.max(1, Math.floor(s / 2)); // up to 4 samples a cell
  const n = gw * gh;
  const { dark, light, tone, hist, darkCells } = sampleCells(img, lum, s, step, gw, gh);
  if (darkCells > SCAN_DARK * n) {
    im.scanDark = true;
    return null;
  }
  // The paper's tone: a high percentile of the cells' tones.
  let paper = 255;
  for (let t = 0, acc = 0; t < 256; t++) {
    acc += hist[t];
    if (acc >= GREY_PAPER * n) {
      paper = t;
      break;
    }
  }
  const m = im.ctm;
  // Page box of cells [x0, x1) x [y0, y1); rows count from the top.
  const pageBox = (x0, y0, x1, y1) => {
    const us = [(x0 * s) / w, Math.min(w, x1 * s) / w];
    const vs = [1 - (y0 * s) / h, 1 - Math.min(h, y1 * s) / h];
    const xs = [], ys = [];
    for (const u of us) for (const v of vs) xs.push(m[0] * u + m[2] * v + m[4]), ys.push(m[1] * u + m[3] * v + m[5]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  };
  // One cell's sides on the page, and its area there.
  const ax = (m[0] * s) / w, ay = (m[1] * s) / w;
  const bx = (-m[2] * s) / h, by = (-m[3] * s) / h;
  const cellArea = Math.abs(ax * by - ay * bx);
  const bars = [], big = [];
  const label = new Int32Array(n); // region number + 1 of each dark cell
  const outside = new Int32Array(n); // region number + 1 of the light it does not enclose
  const stack = new Int32Array(n);
  const cells = new Int32Array(n);
  const us = new Float32Array(n), vs = new Float32Array(n), sorted = new Float32Array(n);
  let region = 0;
  for (let start = 0; start < n; start++) {
    if (!dark[start] || label[start]) continue;
    const id = ++region;
    let top = 0, count = 0;
    let x0 = gw, y0 = gh, x1 = -1, y1 = -1;
    stack[top++] = start;
    label[start] = id;
    while (top) {
      const i = stack[--top];
      const x = i % gw, y = (i / gw) | 0;
      cells[count++] = i;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x > 0 && dark[i - 1] && !label[i - 1]) label[i - 1] = id, stack[top++] = i - 1;
      if (x < gw - 1 && dark[i + 1] && !label[i + 1]) label[i + 1] = id, stack[top++] = i + 1;
      if (y > 0 && dark[i - gw] && !label[i - gw]) label[i - gw] = id, stack[top++] = i - gw;
      if (y < gh - 1 && dark[i + gw] && !label[i + gw]) label[i + gw] = id, stack[top++] = i + gw;
    }
    const boxCells = (x1 - x0 + 1) * (y1 - y0 + 1);
    const tooBig = boxCells > BAR_MAX * n;
    const box = pageBox(x0, y0, x1 + 1, y1 + 1);
    const bw = box[2] - box[0], bh = box[3] - box[1];
    // barBox's box is never much bigger than the bounding box: rule out early.
    if (Math.min(bw, bh) < BAR_SHORT || Math.max(bw, bh) < BAR_LONG) continue;
    if (!barBox(cells, count, gw, [ax, ay, bx, by], cellArea, us, vs, sorted)) continue;
    const [holes, patch] = enclosedLight(id, x0, y0, x1, y1, gw, label, (i) => light[i], outside, stack);
    const holed = holes > BAR_HOLES * count || Math.max(patch[0] * Math.hypot(ax, ay), patch[1] * Math.hypot(bx, by)) >= BAR_HOLE_PT;
    if (tooBig) big.push({ box, bar: !holed });
    else if (!holed) bars.push({ box, grey: false });
  }
  if (paper >= 0.5 * 255) {
    const grid = { w, h, s, step, gw, gh, n, lum, tone, dark, paper, pageBox, cell: [ax, ay, bx, by], cellArea };
    const scratch = { big, grey: light, label, outside, stack, cells, us, vs, sorted };
    for (const box of greyBars(grid, scratch, region)) bars.push({ box, grey: true });
  }
  // Top to bottom, then left to right, as the page reads.
  bars.sort((a, b) => b.box[3] - a.box[3] || a.box[0] - b.box[0]);
  const blank = blankWords(img, im, model, paper / 255, { tone, s, gw });
  return { bars: bars.map((b) => b.box), grey: bars.map((b) => b.grey), blank, big };
}

// Grey bars in a scan, as page boxes (see scanOf). grid: the cell grid
// scanOf built and what it knows about it; scratch: its scratch arrays
// (grey takes the place of light, which black bars no longer need); region:
// the last region number used for black bars.
function greyBars({ w, h, s, step, gw, gh, n, lum, tone, dark, paper, pageBox, cell, cellArea }, { big, grey, label, outside, stack, cells, us, vs, sorted }, region) {
  const [ax, ay, bx, by] = cell;
  const found = [];
  // Variance of cell i's samples, in levels squared: only grey cells and the
  // cells around them need it, so it is read again from the pixels then.
  let spread = null; // variance of each cell's samples + 1 (0: not read yet)
  const spreadOf = (i) => {
    spread ??= new Float32Array(n);
    if (spread[i]) return spread[i] - 1;
    const cx = i % gw, cy = (i / gw) | 0;
    const xa = cx * s, xb = Math.min(w, (cx + 1) * s);
    let sum = 0, sq = 0, cnt = 0;
    for (let y = cy * s; y < Math.min(h, (cy + 1) * s); y += step) {
      for (let x = xa; x < xb; x += step) {
        const v = lum(x, y) * 255;
        sum += v, sq += v * v, cnt++;
      }
    }
    const mean = cnt ? sum / cnt : 0;
    const v = cnt ? Math.max(0, sq / cnt - mean * mean) : 0;
    spread[i] = v + 1;
    return v;
  };
  // The same rules as black bars, on regions of flat grey cells of one tone.
  const greyHi = paper - GREY_GAP * 255, greyLo = DARK * 255;
  const join = GREY_JOIN * 255, flat = GREY_FLAT * 255;
  const smooth = (2 * flat) ** 2; // most variance of a flat cell's samples
  // The ring is GREY_RING_PT[0] to [1] pt out from a fill's box (in cells):
  // past the mixed cells along its edge, before the next line of text.
  const cellPt = Math.min(Math.hypot(ax, ay), Math.hypot(bx, by));
  const r0 = Math.max(1, Math.round(GREY_RING_PT[0] / cellPt));
  const r1 = Math.max(r0 + 1, Math.round(GREY_RING_PT[1] / cellPt));
  let greyCells = 0;
  for (let i = 0; i < n; i++) {
    const t = tone[i];
    grey[i] = !dark[i] && t >= greyLo && t <= greyHi && spreadOf(i) <= smooth ? 1 : 0;
    greyCells += grey[i];
  }
  for (let start = 0; greyCells && start < n; start++) {
    if (!grey[start] || label[start]) continue;
    const id = ++region;
    let top = 0, count = 0;
    let x0 = gw, y0 = gh, x1 = -1, y1 = -1;
    stack[top++] = start;
    label[start] = id;
    while (top) {
      const i = stack[--top];
      const x = i % gw, y = (i / gw) | 0;
      cells[count++] = i;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      // Neighbours join when grey, unlabelled and within join in tone.
      const lo = tone[i] - join, hi = tone[i] + join;
      let j = i - 1;
      if (x > 0 && grey[j] && !label[j] && tone[j] >= lo && tone[j] <= hi) label[j] = id, (stack[top++] = j);
      j = i + 1;
      if (x < gw - 1 && grey[j] && !label[j] && tone[j] >= lo && tone[j] <= hi) label[j] = id, (stack[top++] = j);
      j = i - gw;
      if (y > 0 && grey[j] && !label[j] && tone[j] >= lo && tone[j] <= hi) label[j] = id, (stack[top++] = j);
      j = i + gw;
      if (y < gh - 1 && grey[j] && !label[j] && tone[j] >= lo && tone[j] <= hi) label[j] = id, (stack[top++] = j);
    }
    if (count < 4) continue;
    const boxCells = (x1 - x0 + 1) * (y1 - y0 + 1);
    const box = pageBox(x0, y0, x1 + 1, y1 + 1);
    if (boxCells > BAR_MAX * n) {
      if (barBox(cells, count, gw, [ax, ay, bx, by], cellArea, us, vs, sorted)) big.push({ box, bar: false });
      continue;
    }
    const bw = box[2] - box[0], bh = box[3] - box[1];
    if (Math.min(bw, bh) < GREY_SHORT || Math.max(bw, bh) < GREY_LONG) continue;
    // Flat: the spread of all its samples, between cells and inside them.
    let st = 0, stt = 0, rr = 0;
    for (let k = 0; k < count; k++) {
      const i = cells[k];
      st += tone[i], stt += tone[i] * tone[i], rr += spreadOf(i);
    }
    const mt = st / count;
    if (Math.sqrt(Math.max(0, stt / count - mt * mt) + rr / count) > flat) continue;
    if (!barBox(cells, count, gw, [ax, ay, bx, by], cellArea, us, vs, sorted)) continue;
    // Paper all round it: not a patch of a photo or the grey edge of a black shape.
    let ring = 0, paperish = 0;
    const pale = mt + join;
    for (let y = Math.max(0, y0 - r1); y <= Math.min(gh - 1, y1 + r1); y++) {
      for (let x = Math.max(0, x0 - r1); x <= Math.min(gw - 1, x1 + r1); x++) {
        if (x >= x0 - r0 && x <= x1 + r0 && y >= y0 - r0 && y <= y1 + r0) continue;
        ring++;
        const i = y * gw + x;
        if (tone[i] >= pale && spreadOf(i) <= smooth) paperish++;
      }
    }
    if (!ring || paperish < GREY_RING * ring) continue;
    const off = GREY_HOLE * 255;
    const [holes, patch] = enclosedLight(id, x0, y0, x1, y1, gw, label, (i) => Math.abs(tone[i] - mt) > off, outside, stack);
    if (holes > BAR_HOLES * count || Math.max(patch[0] * Math.hypot(ax, ay), patch[1] * Math.hypot(bx, by)) >= BAR_HOLE_PT) continue;
    found.push(box);
  }
  return found;
}

// Whether a region is bar-shaped. cells: its first count cell indices in a
// grid gw wide; [ax, ay] and [bx, by]: a cell's sides on the page. The box
// runs along the page axes, or along the region's main axis (from the second
// moments of the cell centres on the page) when that leans at most BAR_TILT
// degrees off them. Along each of the box's axes its sides are where the
// outermost BAR_TRIM of cell centres begin, so a row or column that only a
// few cells of a ragged edge reach is left out. The region is a bar when the
// box is at least BAR_SHORT x BAR_LONG pt and the cells inside it fill at
// least BAR_SOLID of it. us, vs and sorted are scratch space.
function barBox(cells, count, gw, [ax, ay, bx, by], cellArea, us, vs, sorted) {
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let k = 0; k < count; k++) {
    const i = cells[k];
    const cx = i % gw, cy = (i / gw) | 0;
    const px = cx * ax + cy * bx, py = cx * ay + cy * by;
    us[k] = px, vs[k] = py;
    sx += px, sy += py, sxx += px * px, syy += py * py, sxy += px * py;
  }
  const mx = sx / count, my = sy / count;
  const vxx = sxx / count - mx * mx, vyy = syy / count - my * my, vxy = sxy / count - mx * my;
  let angle = 0.5 * Math.atan2(2 * vxy, vxx - vyy);
  // The nearest page axis, and how far off it the main axis leans.
  const quarter = Math.PI / 2;
  const lean = angle - Math.round(angle / quarter) * quarter;
  angle = Math.abs(lean) <= (BAR_TILT * Math.PI) / 180 ? lean : 0;
  const c = Math.cos(angle), sn = Math.sin(angle);
  for (let k = 0; k < count; k++) {
    const px = us[k], py = vs[k];
    us[k] = px * c + py * sn, vs[k] = py * c - px * sn;
  }
  const cut = Math.floor(count * BAR_TRIM);
  const range = (a) => {
    const s = sorted.subarray(0, count);
    s.set(a.subarray(0, count));
    s.sort();
    return [s[cut], s[count - 1 - cut]];
  };
  const [u0, u1] = range(us), [v0, v1] = range(vs);
  // The box reaches half a cell past the outermost centres it keeps; a cell
  // is inside when its centre is.
  const hu = (Math.abs(ax * c + ay * sn) + Math.abs(bx * c + by * sn)) / 2;
  const hv = (Math.abs(ay * c - ax * sn) + Math.abs(by * c - bx * sn)) / 2;
  const len = u1 - u0 + 2 * hu, wid = v1 - v0 + 2 * hv;
  if (Math.min(len, wid) < BAR_SHORT || Math.max(len, wid) < BAR_LONG) return false;
  let inside = 0;
  for (let k = 0; k < count; k++) {
    if (us[k] >= u0 - hu && us[k] <= u1 + hu && vs[k] >= v0 - hv && vs[k] <= v1 + hv) inside++;
  }
  return inside * cellArea >= BAR_SOLID * len * wid;
}

// Hole cells (isHole(i): light ones for a black bar, ones off the fill's
// tone for a grey bar) inside region id's bounding box [x0, x1] x [y0, y1]
// (grid gw wide) that the region encloses: holes that cannot reach the edge
// of the box without crossing one of its cells. Returns [holes, [w, h]]: how many
// of them are at least 2 cells in from the box's edge, and the most cells
// any patch of connected ones spans across and down. outside and stack are scratch
// space; outside marks cells id (reached from the edge) and -id (a patch).
function enclosedLight(id, x0, y0, x1, y1, gw, label, isHole, outside, stack) {
  let top = 0;
  const push = (i) => {
    if (label[i] !== id && outside[i] !== id) outside[i] = id, (stack[top++] = i);
  };
  for (let x = x0; x <= x1; x++) push(y0 * gw + x), push(y1 * gw + x);
  for (let y = y0; y <= y1; y++) push(y * gw + x0), push(y * gw + x1);
  while (top) {
    const i = stack[--top];
    const x = i % gw, y = (i / gw) | 0;
    if (x > x0) push(i - 1);
    if (x < x1) push(i + 1);
    if (y > y0) push(i - gw);
    if (y < y1) push(i + gw);
  }
  let holes = 0, pw = 0, ph = 0;
  const hole = (i) => isHole(i) && label[i] !== id && outside[i] !== id && outside[i] !== -id;
  for (let y = y0 + 1; y < y1; y++) {
    for (let x = x0 + 1; x < x1; x++) {
      const start = y * gw + x;
      if (!hole(start)) continue;
      let px0 = x, px1 = x, py0 = y, py1 = y;
      outside[start] = -id;
      stack[top++] = start;
      while (top) {
        const i = stack[--top];
        const cx = i % gw, cy = (i / gw) | 0;
        if (cx >= x0 + 2 && cx <= x1 - 2 && cy >= y0 + 2 && cy <= y1 - 2) holes++;
        if (cx < px0) px0 = cx;
        if (cx > px1) px1 = cx;
        if (cy < py0) py0 = cy;
        if (cy > py1) py1 = cy;
        // Enclosed light never touches the box's edge, so these stay inside it.
        if (hole(i - 1)) outside[i - 1] = -id, (stack[top++] = i - 1);
        if (hole(i + 1)) outside[i + 1] = -id, (stack[top++] = i + 1);
        if (hole(i - gw)) outside[i - gw] = -id, (stack[top++] = i - gw);
        if (hole(i + gw)) outside[i + gw] = -id, (stack[top++] = i + gw);
      }
      pw = Math.max(pw, px1 - px0 + 1), ph = Math.max(ph, py1 - py0 + 1);
    }
  }
  return [holes, [pw, ph]];
}

// OCR words over blank paper in a scan: a sign the image was edited after
// text recognition ran (white-out, an eraser tool, a pasted white patch).
// The OCR layer is the text drawn before the scan or invisible on top of it,
// as in checkScan. It is split into words at spaces; a word counts when it
// holds a real word (wordsIn) and every pixel in its box, grown on every
// side by WHITE_PAD of its height, is within WHITE_INK of the paper's tone
// or lighter: no ink at all, so OCR misaligned by a few points over printed
// text never counts. Reported only with WHITE_WORDS or more such words, and
// only when at most WHITE_SHARE of the page's OCR words look blank on the
// cell grid (grid: scanOf's cell tones; checked before the pixels, so it is quick): a
// layer mostly over blank paper does not line up with the image at all.
// Returns [{ box, text }] (consecutive words of a line joined), or null.
function blankWords(img, im, model, paper, grid) {
  const lum = lumReader(img);
  const m = im.ctm;
  const det = m ? m[0] * m[3] - m[1] * m[2] : 0;
  if (!lum || !det) return null;
  const { width: w, height: h } = img;
  const words = [];
  let total = 0;
  for (const run of model.runs) {
    if (run.ocHidden || run.annot || !overlaps(run.box, im.box)) continue;
    if (!(run.idx < im.idx || run.mode % 4 === 3 || !(run.alpha > 0))) continue;
    let cur = [];
    const flush = () => {
      const text = cur.length ? textOf(cur) : '';
      const n = text ? wordsIn(text).length : 0;
      if (n) words.push({ glyphs: cur, text, n, run: run.idx }), (total += n);
      cur = [];
    };
    for (const gi of run.glyphs) {
      const g = model.glyphs[gi];
      if (g.space) flush();
      else cur.push(g);
    }
    flush();
  }
  if (total < WHITE_WORDS) return null;
  const ink = paper - WHITE_INK;
  // Pixel box [xa, ya, xb, yb] (inclusive) of page box b, or null if b
  // reaches off the image.
  const pixelBox = ([x0, y0, x1, y1]) => {
    let pa = Infinity, pb = -Infinity, qa = Infinity, qb = -Infinity;
    for (const [x, y] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) {
      const dx = x - m[4], dy = y - m[5];
      const u = (m[3] * dx - m[2] * dy) / det, v = (m[0] * dy - m[1] * dx) / det;
      if (u < 0 || u > 1 || v < 0 || v > 1) return null;
      const px = u * w, py = (1 - v) * h;
      pa = Math.min(pa, px), pb = Math.max(pb, px), qa = Math.min(qa, py), qb = Math.max(qb, py);
    }
    return [Math.floor(pa), Math.floor(qa), Math.min(w - 1, Math.ceil(pb)), Math.min(h - 1, Math.ceil(qb))];
  };
  // First on the cell grid (a cell's mean is darker than ink only if some
  // pixel in it is): words that may be over blank paper.
  const { tone, s, gw } = grid;
  const inkLevel = ink * 255;
  const maybe = [];
  let count = 0;
  for (const [k, wd] of words.entries()) {
    const box = wd.glyphs.reduce((b, g) => union(b, g.box), null);
    const pad = WHITE_PAD * Math.min(box[2] - box[0], box[3] - box[1]);
    const px = pixelBox([box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad]);
    if (!px) continue;
    let clear = true;
    for (let cy = (px[1] / s) | 0; clear && cy <= (px[3] / s) | 0; cy++) {
      for (let cx = (px[0] / s) | 0; cx <= (px[2] / s) | 0; cx++) {
        if (tone[cy * gw + cx] < inkLevel) {
          clear = false;
          break;
        }
      }
    }
    if (!clear) continue;
    maybe.push({ k, wd, box, px });
    // A layer mostly over blank paper does not line up with the image.
    if ((count += wd.n) > WHITE_SHARE * total) return null;
  }
  if (count < WHITE_WORDS) return null;
  // Then pixel by pixel.
  const found = [];
  count = 0;
  for (const { k, wd, box, px } of maybe) {
    let clear = true;
    for (let y = px[1]; clear && y <= px[3]; y++) {
      for (let x = px[0]; x <= px[2]; x++) {
        if (lum(x, y) < ink) {
          clear = false;
          break;
        }
      }
    }
    if (!clear) continue;
    count += wd.n;
    const last = found[found.length - 1];
    if (last && last.k === k - 1 && last.run === wd.run) last.box = union(last.box, box), (last.text += ` ${wd.text}`), (last.k = k);
    else found.push({ box, text: wd.text, run: wd.run, k });
  }
  if (count < WHITE_WORDS) return null;
  return found.map(({ box, text }) => ({ box, text }));
}

// Words in OCR text under a bar. OCR run over a black bar, or over the edges
// of letters sticking out of one, gives noise like "..1=1=" or "mailt9:Ma".
// The text is split into tokens at anything but letters, digits, apostrophes
// and hyphens. A token is a word if it is 3 or more letters (an apostrophe
// or hyphen inside is fine) with a vowel and not one letter repeated ("John"
// and "Smith", not "lll" or "mailt9"), or holds 4 or more digits in a row (a
// phone, account or case number). Text with no word in it is noise.
const VOWEL = /[aeiouyàáâãäåæèéêëìíîïòóôõöøœùúûüý]/i;
function wordsIn(s) {
  const out = [];
  for (const raw of s.split(/[^\p{L}\p{N}'’-]+/u)) {
    const t = raw.replace(/^['’-]+|(?<!['’-])['’-]+$/g, '');
    const letters = /^\p{L}+(?:['’-]\p{L}+)*$/u.test(t) && t.replace(/['’-]/g, '').length >= 3;
    if ((letters && VOWEL.test(t) && !/^(\p{L})\1+$/iu.test(t)) || /\d{4}/.test(t)) out.push(t);
  }
  return out;
}

// ---------------------------------------------------------------- per-page model

// The page model keeps no pdf.js objects: the page's decoded images (a few MB
// each on a scan) are dropped with page.cleanup() as soon as it is read, so
// a 500-page scan never holds more than one page's pixels.
async function loadPage(pdfjs, doc, n, ocConfig, docBands, raw = null) {
  const page = await doc.getPage(n);
  try {
    // A page with too many drawing instructions is not handed to pdf.js:
    // it is read as if it drew nothing, its annotations aside.
    const busy = raw ? await tooBusy(raw, page.ref?.num) : false;
    return Object.assign(await readPage(pdfjs, page, n, ocConfig, docBands, busy), busy && { tooBusy: true });
  } finally {
    try {
      page.cleanup();
    } catch {
      // nothing to free
    }
  }
}

// Once a page's own checks have run, the checks on the whole file (Text
// outside the page, Attachments, Earlier versions, page thumbnails) only
// need its runs' text, boxes and colours, its covers and its annotations:
// the glyphs, which take most of the memory, are dropped. What lineJoins
// needs of each run is kept in one array for the page, not an array per
// run: a typed array per run took about 400 bytes, as much again as the
// rest of the run.
function slimPage(p) {
  if (p.slim) return;
  p.slim = true;
  const ends = new Float32Array(p.runs.length * END_SIZE);
  p.runs.forEach((r, k) => {
    // Whether its line runs up or down the page, which barLine still needs.
    r.side = runsSideways(r);
    if (!lineEnds(r, p.glyphs, ends, k * END_SIZE)) ends[k * END_SIZE] = NaN;
    r.ends = k;
    r.glyphs = null;
    r.m = null;
  });
  p.ends = ends;
  p.pieced = null;
  p.glyphs = [];
}

const ANNOT_WIDGET = 20; // pdf.js AnnotationType.WIDGET

// A placement that keeps the image upright or turned a quarter turn, so its
// bounding box is the area it paints.
const level = (m) => Array.isArray(m) && ((Math.abs(m[1]) < 1e-6 && Math.abs(m[2]) < 1e-6) || (Math.abs(m[0]) < 1e-6 && Math.abs(m[3]) < 1e-6));

// Whether a stencil mask's bits (pdf.js hands them over with 0 for a pixel
// that paints, /Decode already applied, rows padded to whole bytes) paint
// every pixel.
function solidMask(bits, width, height) {
  if (!bits || !(width > 0) || !(height > 0)) return false;
  const row = (width + 7) >> 3;
  if (bits.length < row * height) return false;
  const tail = width & 7 ? 0xff << (8 - (width & 7)) & 0xff : 0xff;
  for (let y = 0; y < height; y++) {
    const o = y * row;
    for (let x = 0; x < row - 1; x++) if (bits[o + x] !== 0) return false;
    if (bits[o + row - 1] & tail) return false;
  }
  return true;
}

async function readPage(pdfjs, page, n, ocConfig, docBands, skip = false) {
  const [x0, y0, x1, y1] = page.view;
  const opList = skip
    ? { fnArray: [], argsArray: [] }
    : await page.getOperatorList({
        annotationMode: pdfjs.AnnotationMode?.ENABLE ?? 1,
      });
  // Each character shown is kept with its box until the page is checked.
  let shown = 0;
  for (let i = 0; i < opList.fnArray.length; i++) {
    if (opList.fnArray[i] === pdfjs.OPS.showText) shown += opList.argsArray[i]?.[0]?.length || 0;
  }
  if (shown > MAX_PAGE_GLYPHS) {
    throw tooLarge(`Page ${n} of this PDF shows more than ${MAX_PAGE_GLYPHS.toLocaleString('en-US')} characters, too many for blackbar to check.`);
  }
  const model = walkOperatorList(opList, { OPS: pdfjs.OPS, page, ocConfig, ...(docBands && { docBands }) });
  // All annotations, hidden ones included (Text outside the page reads
  // those too). pdf.js leaves out of its display list only those it does
  // not view: no valid quad points, or flagged invisible or no-view (form
  // fields excepted). When none of them may be such, the full list is the
  // display list, and the page's text is not read a second time for the
  // links on it.
  const all = await page.getAnnotations({ intent: 'any' }).catch(() => null);
  const mayHide = (a) => a.quadPoints === null || (a.annotationType !== ANNOT_WIDGET && (a.annotationFlags || 0) & (0x1 | 0x20));
  let annotations, unseenAnnots = null;
  if (all && !all.some(mayHide)) {
    annotations = all;
    unseenAnnots = [];
  } else {
    annotations = await page.getAnnotations().catch(() => []);
    if (all) {
      const ids = new Set(annotations.map((a) => a.id));
      unseenAnnots = all.filter((a) => !ids.has(a.id));
    }
  }
  const textAnnots = annotations.filter((a) => a.rect && annotText(a)?.text).map((a) => normRect(a.rect));
  // Read pixels only for images drawn after some text they overlap, over a
  // form field or comment that holds text, or the size of a page with text
  // on it (a scan with an OCR layer, which is drawn after the image).
  const view = [x0, y0, x1, y1];
  const tiled = scanTiles(model.images, view);
  for (const im of model.images) {
    if (!im.cover || im.annot || im.ocHidden) {
      // A stencil mask with light text on it: its bits say where it paints
      // (0) and where the page beneath shows (1), which is how
      // whiteUnderText reads a 1-bit image.
      const own = im.mask && !im.annot && !im.ocHidden;
      const lightOn = own && model.runs.some((r) => r.idx > im.idx && lightText(r) && overlaps(r.box, im.box));
      // A stencil mask drawn over text that paints every one of its pixels
      // is a box filled with the current colour (a black bar written as an
      // image mask). pdf.js turns only a 1 x 1 mask into a filled box itself.
      const textBefore = own && im.paint && !im.paint.pattern && level(im.ctm) && model.runs.some((r) => r.idx < im.idx && overlaps(r.box, im.box));
      if (lightOn || textBefore) {
        const { data, width, height } = im.mask;
        const bits = typeof data === 'string' ? (await imagePixels(page, { objId: data }))?.data : data;
        if (lightOn) {
          try {
            im.whiteUnder = whiteUnderText(model, im, { kind: 1, width, height, data: bits });
          } catch {
            im.whiteUnder = undefined;
          }
        }
        if (textBefore && solidMask(bits, width, height)) {
          const { rgb, lum, opaque, alpha, masked, blend, clip } = im.paint;
          const rect = { box: im.box, idx: im.idx, rgb, lum, opaque, alpha, masked, blend, ocHidden: false, annot: null, clip, stencil: true };
          const at = model.rects.findIndex((r) => r.idx > im.idx);
          model.rects.splice(at < 0 ? model.rects.length : at, 0, rect);
        }
      }
      // A picture an annotation draws over the page's text (see pastedOver).
      if (im.cover && im.annot && !im.ocHidden && model.runs.some((r) => !r.annot && overlaps(r.box, im.box))) {
        try {
          im.pixels = pixelStats(await imagePixels(page, im));
        } catch {
          im.pixels = null;
        }
      }
      im.mask = null;
      im.inline = null;
      continue;
    }
    const pageSized = coverage(view, im.box) >= SCAN_PAGE || tiled.has(im);
    im.pageSized = pageSized;
    // Light text drawn on the image: checkHidden needs to know whether the
    // image is white where that text sits.
    const lightOnTop = model.runs.some((r) => r.idx > im.idx && lightText(r) && overlaps(r.box, im.box));
    if (
      model.runs.some((r) => (r.idx < im.idx || pageSized) && overlaps(r.box, im.box)) ||
      textAnnots.some((b) => overlaps(b, im.box)) ||
      lightOnTop
    ) {
      const img = await imagePixels(page, im);
      // Pixels pdf.js hands over in a shape nothing here expected must not
      // fail the whole audit: the image is then one whose pixels could not
      // be read, which is a warning.
      try {
        if (lightOnTop) im.whiteUnder = whiteUnderText(model, im, img);
        im.pixels = pixelStats(img);
        if (im.pixels?.transparent) im.clear = clearGlyphs(model, im, img);
        else if (pageSized && im.alpha >= 0.99 && !im.smask) im.scan = scanOf(img, im, view, model, tiled.has(im));
      } catch {
        im.pixels = null;
        im.whiteUnder = undefined;
        im.clear = undefined;
        im.scan = undefined;
      }
    }
    im.inline = null;
  }
  return { n, ref: page.ref, rotate: (((page.rotate || 0) % 360) + 360) % 360, view: [x0, y0, x1, y1], width: x1 - x0, height: y1 - y0, ...model, annotations, unseenAnnots };
}

// Images that make up a scan stored in pieces (two halves, or strips): two
// or more single, opaque placements that each span SCAN_PAGE of the page's
// width or height, do not overlap one another, and together cover SCAN_PAGE
// of the page. One image already that size is a scan on its own.
function scanTiles(images, view) {
  const [vx0, vy0, vx1, vy1] = view;
  const parts = images.filter((im) => {
    if (!im.cover || im.annot || im.ocHidden || !(im.alpha >= 0.99) || im.smask) return false;
    const [a, b, c, d] = intersect(view, im.box);
    return coverage(view, im.box) < SCAN_PAGE && (c - a >= SCAN_PAGE * (vx1 - vx0) || d - b >= SCAN_PAGE * (vy1 - vy0));
  });
  const tiles = new Set();
  if (parts.length < 2) return tiles;
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      // More than a sliver (rounding at a seam) in common: not tiles.
      if (area(intersect(parts[i].box, parts[j].box)) > 0.02 * Math.min(area(parts[i].box), area(parts[j].box))) return tiles;
    }
  }
  if (parts.reduce((sum, im) => sum + coverage(view, im.box), 0) < SCAN_PAGE) return tiles;
  for (const im of parts) tiles.add(im);
  return tiles;
}

// ---------------------------------------------------------------- check: text under boxes

// Largest difference in any RGB channel.
const colourDiff = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
const isGrey = (c) => colourDiff(c, [c[0], c[0], c[0]]) < 0.06;

// Text drawn on top of a filled box in (nearly) the box's own colour: black
// on black, white on white, or a coloured box. A light box filling most of
// the page is the page background: white text there is left to checkHidden.
function sameColourOnTop(run, r, view) {
  if (!(run.alpha > 0)) return false;
  const fills = run.mode % 4 === 0 || run.mode % 4 === 2;
  if (!fills) return false;
  // Letters outlined in a colour that stands out from the box (a white halo
  // round black map labels) can be read on it.
  // Only an outline that shows: at least half opaque, and not blended away
  // (a white Multiply outline paints nothing).
  if (
    run.mode % 4 === 2 && run.strokeRgb && run.strokeAlpha >= 0.5 && colourDiff(run.strokeRgb, r.rgb) >= 0.2 &&
    !blendShows({ blend: run.blend, lum: luminance(run.strokeRgb) })
  ) return false;
  // Two blacks: CMYK K=100% text (luminance about 0.18) on an RGB black box.
  if (r.lum < DARK && (run.lum < DARK || Math.abs(run.lum - r.lum) < 0.1) && isGrey(r.rgb) && isGrey(run.rgb)) return true;
  if (colourDiff(run.rgb, r.rgb) >= 0.06) return false;
  return r.lum <= LIGHT || coverage(view, r.box) < 0.9;
}

// A dark box that lets what is under it show through (fill opacity below 1).
const seeThrough = (r) => !r.opaque && r.alpha > 0 && r.lum < DARK;
// A solid dark box drawn under a soft mask: it may or may not hide the text.
const softMasked = (r) => !r.opaque && r.masked && r.lum < DARK;

// An image drawn over text, as a box. Only a fully opaque image whose pixels
// were read is a sure cover; dark pixels make it a black box.
function imageBox(im, view) {
  const px = im.pixels;
  // A scan (an image covering most of the page, mostly not dark) is the page itself.
  const page = coverage(view, im.box) >= 0.9 || !!im.scan;
  const opaque = !page && !!px && !px.transparent && im.alpha >= 0.99 && !im.smask;
  return { image: true, box: im.box, path: im.path, idx: im.idx, page, unread: !px, opaque, dark: opaque && px.dark, clear: im.clear };
}

// Blend modes under which a black box still paints black over the text.
const BLACK_STAYS = new Set(['multiply', 'darken', 'color-burn', 'hard-light', 'luminosity']);
// The tone a colour of luminance lum leaves on white paper when painted
// with a blend mode (pdf.js's canvas name, null for Normal). Screen, Lighten,
// Color dodge, Color burn, Overlay and Soft light keep white paper white
// whatever the colour, as Hue, Saturation and Color do (they keep the
// paper's lightness); Hard light shows only the dark half of the range, and
// Difference and Exclusion turn the colour into its opposite.
function onPaper(lum, blend) {
  switch (blend) {
    case 'screen': case 'lighten': case 'color-dodge': case 'color-burn': case 'overlay': case 'soft-light':
    case 'hue': case 'saturation': case 'color':
      return 1;
    case 'hard-light':
      return Math.min(1, 2 * lum);
    case 'difference': case 'exclusion':
      return 1 - lum;
    default:
      return lum;
  }
}

// A box with a blend mode is a highlight: the text shows through it (a
// yellow Multiply box), unless the box is black and the mode keeps it black.
const blendShows = (r) => !!r.blend && !(r.lum < DARK && BLACK_STAYS.has(r.blend));

// Form field rectangles on page p. A light box painted where a field is is the
// field's background (forms filled in and flattened paint one over the old
// value, then the new value on top), not white-out.
const fieldBoxes = (p) => p.annotations.filter((a) => a.subtype === 'Widget' && a.rect).map((a) => normRect(a.rect));

// The colour around box r on page p: the last opaque fill drawn before r that
// holds all of it, or white paper if there is none. null if an image or a
// shape (a gradient, a rounded box) was drawn over that fill under r, since
// then the colour is not known.
function backdrop(p, r) {
  let best = null;
  for (const b of p.rects) {
    if (b.idx >= r.idx || !b.opaque || b.blend || b.ocHidden || b.annot || (best && b.idx <= best.idx)) continue;
    if (coverage(r.box, b.shapeBox || b.box) >= 0.99) best = b;
  }
  const after = best ? best.idx : -1;
  const lies = (x) => x.idx > after && x.idx < r.idx && !x.ocHidden && !x.annot && overlaps(x.box, r.box);
  if (p.images.some(lies) || p.shapes.some(lies)) return null;
  return best ? best.rgb : [1, 1, 1];
}

// Whether stroked path r (see walkOperatorList) hides glyph g of run: one of
// its bands covers at least STROKE_SHARE of the glyph across the line and
// more than half of it along the line, and is at least STROKE_FONT of the
// font size thick. So an underline, a table rule, a 1 to 2 pt
// strikethrough or a 3 pt line through 12 pt text leaves it readable, and
// a thin vertical rule does not hide a narrow letter it runs through.
// A slanted band (one with a quad) counts when it is as thick and holds at
// least STROKE_SHARE of a SAMPLES x SAMPLES grid of points over the glyph's
// own box, laid out in the glyph's own direction (run.m), inside the clip:
// a thick marker drawn at a slant over text tilted with it, or over level
// text, while a thick line that only clips the corners of letters does not.
// Bands of a freehand line (a polyline with a point every point or so, or
// a curve cut into short lines) each hide only a sliver of a glyph, so the
// grid is also tested against all of the stroke's thick bands at once: a
// point counts when any band holds it (unionCovers).
// bands are the stroke's bands near the glyph's run (see checkUnderBox).
// Returns the bands that hide the glyph, or null.
const STROKE_SHARE = 0.8;
const STROKE_FONT = 0.6;
function bandCovers(g, run, bands) {
  const [gx0, gy0, gx1, gy1] = g.box;
  const gw = gx1 - gx0, gh = gy1 - gy0;
  if (!(gw > 0 && gh > 0)) return null;
  const near = [];
  for (const b of bands) {
    if (b.thick < STROKE_FONT * run.size) continue;
    const ox = Math.min(gx1, b.box[2]) - Math.max(gx0, b.box[0]);
    const oy = Math.min(gy1, b.box[3]) - Math.max(gy0, b.box[1]);
    if (ox <= 0 || oy <= 0) continue;
    near.push(b);
    // A block of thin lines (see stackThin): only where its lines lie.
    if (b.parts) {
      const hit = unionCovers(g, run, [b]);
      if (hit) return hit;
      continue;
    }
    if (b.quad) {
      if (slantCovers(g, run, [b])) return [b];
      continue;
    }
    const across = b.horizontal ? oy / gh : ox / gw;
    const along = b.horizontal ? ox / gw : oy / gh;
    if (across >= STROKE_SHARE && along > 0.5) return [b];
  }
  if (near.length < 2) return null;
  return unionCovers(g, run, near);
}

const inBand = (b, x, y) =>
  b.parts ? !!b.cells.get(stackCell(x, y))?.some((q) => contains(q, x, y)) : b.quad ? (!b.clip || contains(b.clip, x, y)) && insidePolys([b.quad], false, x, y) : contains(b.box, x, y);

// The n x n grid over glyph g: in the glyph's own direction
// (run.m) when known, else over its box.
function glyphGrid(g, run, n = SAMPLES) {
  const pts = [];
  const m = run.m;
  const own = m && g.tw > 0 && run.yHi > run.yLo;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (own) {
        const u = g.tx + (g.tw * (i + 0.5)) / n;
        const v = run.yLo + ((run.yHi - run.yLo) * (j + 0.5)) / n;
        pts.push([m[0] * u + m[2] * v + m[4], m[1] * u + m[3] * v + m[5]]);
      } else {
        pts.push([g.box[0] + ((g.box[2] - g.box[0]) * (i + 0.5)) / n, g.box[1] + ((g.box[3] - g.box[1]) * (j + 0.5)) / n]);
      }
    }
  }
  return pts;
}

// Whether the union of bands holds at least STROKE_SHARE of glyph g's grid.
// Returns the bands that hold a point, or null.
function unionCovers(g, run, bands) {
  const used = new Set();
  let n = 0;
  for (const [x, y] of glyphGrid(g, run)) {
    const b = bands.find((b) => inBand(b, x, y));
    if (b) n++, used.add(b);
  }
  return n >= STROKE_SHARE * SAMPLES * SAMPLES ? [...used] : null;
}

function slantCovers(g, run, bands) {
  if (!run.m || !(g.tw > 0) || !(run.yHi > run.yLo)) return false;
  return !!unionCovers(g, run, bands);
}

// Whether glyph g, hidden under box r, is printed again after r at the same
// spot, visibly: the same character filled in a colour that stands out from
// the box. Then the text can be read on the page anyway.
function redrawn(p, g, r, nearRuns) {
  for (const run of nearRuns(g.box)) {
    if (run.idx <= r.idx || run.ocHidden || run.annot || !(run.alpha > 0)) continue;
    if (!(run.mode % 4 === 0 || run.mode % 4 === 2) || colourDiff(run.rgb, r.rgb) < 0.2) continue;
    for (const hi of run.glyphs) {
      const h = p.glyphs[hi];
      if (h.ch === g.ch && coverage(g.box, h.box) > 0.5 && coverage(h.box, g.box) > 0.5) return true;
    }
  }
  return false;
}

// The number of the last strip over glyph g, one of those joinStrips joined:
// of the strips that hide it together, or of those that each hide it.
function lastOver(g, pieces, near) {
  pieces.last ??= new Map(pieces.map((x) => [x.g, Math.max(...x.over.map((r) => r.idx))]));
  return pieces.last.get(g) ?? Math.max(g.idx, ...near(g.box).filter((r) => isStrip(r) && coverage(g.box, r.box) > 0.5).map((r) => r.idx));
}

// Whether something opaque in a tone that stands out from cover r was
// painted after r and before glyph g, under at least half of the glyph's
// grid: a map draws a road as a dark casing, then a light inner line, then
// a dark label on it, which is readable. list holds the candidate paints
// near g's run (see checkUnderBox), with rect boxes cut to their clip.
// Only paints at least BETWEEN_THICK of the glyph's height thick count, as
// for covers: light hairlines or hatching between a box and the text leave
// most of each letter on the box, even when together they hit half the grid.
const BETWEEN_THICK = 0.4;
function paintedBetween(g, run, r, list) {
  const h = run.m && run.yHi > run.yLo ? (run.yHi - run.yLo) * Math.hypot(run.m[2], run.m[3]) : g.box[3] - g.box[1];
  const thick = (x) => (x.bands ? Math.max(0, ...x.bands.map((b) => b.thick)) : Math.min(x.box[2] - x.box[0], x.box[3] - x.box[1]));
  const mine = list.filter((x) => x.idx > r.idx && x.idx < g.idx && overlaps(x.box, g.box) && thick(x) >= BETWEEN_THICK * h);
  if (!mine.length) return false;
  const pts = glyphGrid(g, run);
  let n = 0;
  for (const [x, y] of pts) if (mine.some((o) => paints(o, x, y))) n++;
  return n >= 0.5 * pts.length;
}

// Whether paint o (a rect, shape, stroke or image of the page model) covers (x, y).
function paints(o, x, y) {
  if (o.bands) return o.bands.some((b) => inBand(b, x, y));
  if (!contains(o.shapeBox || o.box, x, y)) return false;
  const path = o.path;
  if (!path) return true;
  if (path.polys === undefined) path.polys = flattenPath(path.data, path.ctm);
  if (!path.polys) return true;
  return (!path.clip || contains(path.clip, x, y)) && insidePolys(path.polys, path.evenOdd, x, y);
}

const FIX_WHITE =
  "Remove the text itself, not just the white box over it. Use a tool that removes the text, such as Acrobat's Redact > Apply, then save as a new file.";
const FIX_PAGE_COLOUR =
  "Remove the text itself, not just the box painted over it. Use a tool that removes the text, such as Acrobat's Redact > Apply, then save as a new file.";

// Share of box b that a filled outline (a shape's or rect's path, see
// walkOperatorList) paints, from a grid of points over b tested against the
// true outline under its fill rule, so the round corners of a box, the
// outside of an ellipse and the hole of a ring do not count. Points outside
// the clip are not painted. null if the outline is too large to test.
const SAMPLES = 5;
function pathCoverage(b, path) {
  if (path.polys === undefined) path.polys = flattenPath(path.data, path.ctm);
  if (!path.polys) return null;
  const c = path.clip;
  let n = 0;
  for (let i = 0; i < SAMPLES; i++) {
    const x = b[0] + ((b[2] - b[0]) * (i + 0.5)) / SAMPLES;
    for (let j = 0; j < SAMPLES; j++) {
      const y = b[1] + ((b[3] - b[1]) * (j + 0.5)) / SAMPLES;
      if (c && !contains(c, x, y)) continue;
      if (insidePolys(path.polys, path.evenOdd, x, y)) n++;
    }
  }
  return n / (SAMPLES * SAMPLES);
}

// A shape much taller than wide: a stroke of a drawn letter, as far as text
// across the page goes. Over a line that runs up or down the page it is as
// long as that line, the way a wide box is over a level one, so there it
// covers what lies inside its outline.
const narrowShape = ([x0, y0, x1, y1]) => x1 - x0 < 0.35 * (y1 - y0);
// Whether a run's letters follow each other up or down the page: a line
// turned a quarter, or a column of vertical writing (whose m is null).
const runsUp = (run) => runsSideways(run) || run.m === null;

// A filled shape that is part of a drawing rather than laid over words: a
// narrow stroke of a letter drawn as outlines (see narrowShape), or a badge,
// key cap or logo with a symbol or picture drawn on it in another colour.
function shapeInDrawing(p, s) {
  const on = (o) => o !== s && o.idx > s.idx && !o.annot && !o.ocHidden && contains(s.box, ...center(o.box));
  return p.images.some(on) || [...p.rects, ...p.shapes].some((o) => on(o) && (o.pattern || (o.lum != null && Math.abs(o.lum - s.lum) > 0.3)));
}

// Which thick line segments on page p went unchecked: the page's own, its
// annotations' borders and pen lines, or both.
function strokesDetail(p) {
  const limit = '(or the file as a whole has more than it checks)';
  const what = p.strokesCut && p.annotsCut
    ? `Page ${p.n} and its annotations draw more thick line segments than blackbar checks ${limit}`
    : p.strokesCut
      ? `Page ${p.n} draws more thick line segments than blackbar checks on one page ${limit}`
      : `The annotations on page ${p.n} draw more thick line segments (borders, pen lines) than blackbar checks ${limit}`;
  return `${what}, so text under the last of them was not checked for being hidden by a line.`;
}

// A black bar stored in pieces: thin filled boxes or image strips laid edge
// to edge, none of which hides more than half of a letter. Solid black boxes
// only, as for thin lines laid side by side (see stackThin). The bands of
// black lines too thin to hide a letter each count with them ({ box, band,
// idx }): a name scribbled out with a pen, or under two lines of a marker.
const isStrip = (r) => r.opaque && !r.path && !r.stroke && !r.shape && !r.gradient && (r.image ? r.dark : r.lum < DARK && !r.blend);
// Of strips over box b, topmost first, two for each set of points of the fine
// grid (see stripsOver) that their boxes cover, and FOOTPRINTS at most. A bar
// cut into pieces, however small, has a few hundred such sets over a letter.
const FOOTPRINTS = 2000;
function footprints(b, over) {
  const n = 4 * SAMPLES + 1;
  const at = (v, lo, hi) => Math.min(n, Math.max(0, Math.round((n * (v - lo)) / (hi - lo)))); // points before v
  const seen = new Map();
  const out = [];
  for (const r of over) {
    const [x0, y0, x1, y1] = r.box;
    const key = [at(x0, b[0], b[2]), at(x1, b[0], b[2]), at(y0, b[1], b[3]), at(y1, b[1], b[3])].reduce((k, v) => k * (n + 1) + v, 0);
    const had = seen.get(key) ?? 0;
    if (had > 1) continue;
    seen.set(key, had + 1);
    if (out.push(r) === FOOTPRINTS) break;
  }
  return out;
}
// The strips drawn after glyph g that together hide it, by the share of its
// grid that thin bands of a line must hold (see unionCovers), or null. strips
// come topmost first; of thousands laid over each other only those on top at
// some point of the grid are returned. In a crafted file thousands of strips
// lie over each of thousands of letters: once pieces.work is past STRIPS_WORK
// for the page, only the topmost with a footprint of their own are tried.
const STRIPS_WORK = 2e8;
function stripsOver(g, run, strips, pieces) {
  let over = strips.filter((r) => r.idx > g.idx && overlaps(r.box, g.box));
  if (over.length < 2) return null;
  pieces.work = (pieces.work ?? 0) + over.length * (4 * SAMPLES + 1) ** 2;
  if (pieces.work > STRIPS_WORK) over = footprints(g.box, over);
  const used = new Set();
  const hidden = (n) => {
    let open = (1 - STROKE_SHARE) * n * n + 1e-6; // points that may show
    for (const [x, y] of glyphGrid(g, run, n)) {
      const r = over.find((r) => (r.band ? inBand(r.band, x, y) : contains(r.box, x, y)));
      if (r) used.add(r);
      else if (--open < 0) return false;
    }
    return true;
  };
  // The rows of the coarse grid can all fall on the lines of a hatching and
  // miss the gaps between them: a finer one decides.
  return hidden(SAMPLES) && hidden(4 * SAMPLES + 1) ? [...used] : null;
}
// Adds the glyphs of pieces ({ g, over }) to covered as if the strips that
// hide them, joined where they touch, were one box. Glyphs a strip next to
// them hides on its own move there too, so one bar is one finding.
const STRIP_GAP = 0.1; // pt
// Hands out the items whose box touches a box, each item once, so joining
// thousands of strips that all touch does not compare each pair.
function takeTouching(items) {
  const bands = new Map();
  const taken = new Set();
  for (const it of items) {
    const put = (k) => (bands.has(k) ? bands.get(k).push(it) : bands.set(k, [it]));
    const r = bandsOf(it.box);
    // One that spans many bands is kept under a key of its own.
    if (!r || r[1] - r[0] > 8) put('wide');
    else for (let k = r[0]; k <= r[1]; k++) put(k);
  }
  return ([x0, y0, x1, y1]) => {
    const near = [x0 - STRIP_GAP, y0 - STRIP_GAP, x1 + STRIP_GAP, y1 + STRIP_GAP];
    const out = [];
    const look = (k) => {
      const list = bands.get(k);
      if (!list) return;
      bands.set(k, list.filter((it) => {
        if (taken.has(it)) return false;
        if (!overlaps(it.box, near)) return true;
        taken.add(it);
        out.push(it);
        return false;
      }));
    };
    look('wide');
    const r = bandsOf(near);
    if (r && r[1] - r[0] <= bands.size) for (let k = r[0]; k <= r[1]; k++) look(k);
    else for (const k of [...bands.keys()]) look(k);
    return out;
  };
}
// Pieces that are not one bar still hide a letter here and there: a thick pen
// signature written over a typed name, or a table rule drawn twice with a
// narrow letter on it. So pen lines must hide a stretch of letters at least
// STRETCH_PEN of the font size long (about four letters), or a whole word of
// two letters or more; boxes one of STRETCH_BOX, more than an "l" is wide.
const STRETCH_PEN = 2, STRETCH_BOX = 0.4;
const letterish = /[\p{L}\p{N}]/u;
// Whether glyphs a and b, one after the other, belong to one word.
function sameWord(p, a, b) {
  if (!a || !b || !letterish.test(a.ch) || !letterish.test(b.ch)) return false;
  const gap = Math.max(a.box[0] - b.box[2], b.box[0] - a.box[2], a.box[1] - b.box[3], b.box[1] - a.box[3]);
  return gap < 0.15 * (p.runs[a.run]?.size || 0);
}
// Whether glyphs a and b stand in one line of text, not one below the other.
function sameLine(p, a, b) {
  if (a.run === b.run) return true;
  const k = runsUp(p.runs[a.run]) ? 0 : 1;
  const shared = Math.min(a.box[k + 2], b.box[k + 2]) - Math.max(a.box[k], b.box[k]);
  return shared > 0.5 * Math.min(a.box[k + 2] - a.box[k], b.box[k + 2] - b.box[k]);
}
// The glyph numbers of list (sorted) that lie on a run with a stretch long
// enough; a letter the pen missed inside such a line does not lose the rest.
function longStretches(p, list, stroke) {
  const kept = new Set(); // runs
  for (let i = 0, j; i < list.length; i = j) {
    let len = 0;
    for (j = i; j < list.length && list[j] === list[i] + j - i && (j === i || sameLine(p, p.glyphs[list[j - 1]], p.glyphs[list[j]])); j++) {
      const g = p.glyphs[list[j]], run = p.runs[g.run];
      if (!g.space) len += (run.m && g.tw > 0 ? g.tw * Math.hypot(run.m[0], run.m[1]) : run.size) / (run.size || 1);
    }
    let word = false;
    for (let a = i, b; stroke && a < j && !word; a = b) {
      for (b = a + 1; b < j && sameWord(p, p.glyphs[list[b - 1]], p.glyphs[list[b]]); b++);
      word = b - a > 1 && !sameWord(p, p.glyphs[list[a] - 1], p.glyphs[list[a]]) && !sameWord(p, p.glyphs[list[b - 1]], p.glyphs[list[b - 1] + 1]);
    }
    if (word || len >= (stroke ? STRETCH_PEN : STRETCH_BOX)) for (let k = i; k < j; k++) kept.add(p.glyphs[list[k]].run);
  }
  return list.filter((k) => kept.has(p.glyphs[k].run));
}
function joinStrips(p, pieces, covered, coveredGlyphs) {
  if (!pieces.length) return;
  const strips = [...new Set([...pieces.flatMap((x) => x.over), ...[...covered.keys()].filter(isStrip)])];
  const touching = takeTouching(strips);
  const groupOf = new Map(); // strip -> { box, idx, glyphs, joined }
  for (const first of strips) {
    if (groupOf.has(first)) continue;
    const group = { box: first.box, idx: -1, glyphs: [], joined: false, stroke: false };
    const todo = [first];
    groupOf.set(first, group);
    while (todo.length) {
      const r = todo.pop();
      group.box = union(group.box, r.box);
      group.idx = Math.max(group.idx, r.idx);
      if (r.band) group.stroke = true;
      for (const o of touching(r.box)) {
        if (!groupOf.has(o)) groupOf.set(o, group), todo.push(o);
      }
    }
  }
  for (const { g, over } of pieces) {
    const group = groupOf.get(over[0]);
    group.joined = true;
    group.glyphs.push(g);
  }
  const order = new Map(p.glyphs.map((g, i) => [g, i]));
  const alone = new Map(); // group -> glyphs one of its strips hides by itself
  for (const [r, group] of groupOf) {
    if (!group.joined || !covered.has(r)) continue;
    if (!alone.has(group)) alone.set(group, []);
    for (const g of covered.get(r)) alone.get(group).push(g);
  }
  for (const group of new Set(groupOf.values())) {
    if (!group.joined) continue;
    const own = alone.get(group) || [];
    const all = [...group.glyphs, ...own].map((g) => order.get(g)).sort((a, b) => a - b);
    const long = new Set(longStretches(p, all, group.stroke));
    const kept = group.glyphs.filter((g) => long.has(order.get(g)));
    for (const g of group.glyphs) if (!long.has(order.get(g))) coveredGlyphs.delete(order.get(g));
    group.joined = kept.length > 0;
    group.glyphs = kept.concat(own);
  }
  for (const [r, group] of groupOf) if (group.joined) covered.delete(r);
  for (const { box, idx, glyphs, joined, stroke } of new Set(groupOf.values())) {
    if (!joined) continue;
    glyphs.sort((a, b) => order.get(a) - order.get(b));
    for (const g of glyphs) (p.pieced ??= new Set()).add(g); // for checkWidths
    covered.set({ box, idx, rgb: [0, 0, 0], lum: 0, opaque: true, alpha: 1, stroke }, glyphs);
  }
}

// Rows of full block characters (U+2588) on page p, each as the box it paints:
// a text box with a few of them laid over a name hides it like a black box.
// Those of the page's own content, or of the annotation with id annot.
const FULL_BLOCK = '\u2588';
function blockBars(p, annot = null) {
  const bars = [];
  for (const run of p.runs) {
    if ((run.annot || null) !== annot || run.ocHidden || !run.str.includes(FULL_BLOCK) || !(run.alpha >= 0.99) || run.blend || run.fillPattern || !(run.mode % 4 === 0 || run.mode % 4 === 2)) continue;
    let box = null;
    const flush = () => {
      if (box) bars.push({ box, idx: run.idx, rgb: run.rgb, lum: run.lum, opaque: true, alpha: 1, blocks: true });
      box = null;
    };
    for (const gi of run.glyphs) {
      const g = p.glyphs[gi];
      if (g.ch === FULL_BLOCK) box = union(box, g.box);
      else flush();
    }
    flush();
  }
  return bars;
}

function checkUnderBox(p, out) {
  // More stroke segments than the walker bands on one page: the rest were
  // not checked, which is said rather than left out quietly.
  if (p.strokesCut || p.annotsCut) {
    out.push({
      check: 'under-box',
      severity: 'warn',
      page: p.n,
      title: `Too many stroked lines to check on page ${p.n}`,
      detail: strokesDetail(p),
      fix: 'Check that page by eye, or flatten the drawing and run the check again.',
    });
  }
  // A rectangle filled through a shaped clip (a music note, a rounded box)
  // paints at most the clip's box: an icon's glyph beside it is not on it.
  // Light boxes over a form field are field backgrounds, and boxes with a
  // blend mode that lets the text show are highlights: neither covers.
  const fields = fieldBoxes(p);
  const covers = (r) => (r.opaque || seeThrough(r) || softMasked(r)) && !r.ocHidden && !r.annot && !blendShows(r);
  const rects = p.rects
    .filter(covers)
    .map((r) => (r.shapeBox ? { ...r, box: r.shapeBox } : r))
    // A box paints only inside its clip: cut it to the clip's box, and drop
    // one the clip hides altogether.
    .map((r) => {
      if (!r.clip) return r;
      const box = intersect(r.box, r.clip);
      return box[2] > box[0] && box[3] > box[1] ? { ...r, box } : null;
    })
    .filter(Boolean)
    .filter((r) => r.lum < DARK || !fields.some((f) => coverage(r.box, f) > 0.5));
  // Filled shapes that are not rectangles (rounded boxes, ellipses,
  // polygons) cover what lies inside their outline, on the same rules. Not
  // on an icon-sized page, where every shape is part of the picture.
  if (!iconPage(p.view)) {
    let upNear = null; // the lines that run up or down the page
    for (const s of p.shapes) {
      if (!s.path || !covers(s)) continue;
      const narrow = narrowShape(s.box);
      if (narrow) {
        upNear ??= bandIndex(p.runs.filter((run) => !run.annot && !run.ocHidden && runsUp(run)));
        if (!upNear(s.box).length) continue;
      }
      if (shapeInDrawing(p, s)) continue;
      if (s.lum >= DARK && fields.some((f) => coverage(s.box, f) > 0.5)) continue;
      rects.push({ ...s, shape: true, narrow });
    }
    // Thick opaque stroked lines and box outlines (a marker line drawn over
    // a name): a glyph counts only when a band hides most of its height (see
    // bandCovers), so underlines, rules and strikethroughs do not. Any tone
    // counts, as for filled boxes: a grey marker drawn over text hides it as
    // a grey box does, and text drawn on top of either afterwards is in view.
    // A light one over a form field is the field's background, as for boxes.
    for (const s of p.strokes || []) {
      if (!s.opaque || s.ocHidden || s.annot || blendShows(s)) continue;
      if (s.lum >= DARK && fields.some((f) => coverage(s.box, f) > 0.5)) continue;
      rects.push({ ...s, stroke: true });
    }
  }
  // A box filled with a dark gradient (Office and Skia write gradient
  // shape fills as shading patterns, cairo as sh through a clip) hides what
  // is under it like a box of its lightest colour. Only an axial gradient
  // that paints the whole box (see gradientLightest), fully opaque, with
  // every colour dark: a light or mid-tone gradient is a banner or a
  // button, left out as before. A box filled with a tiling pattern whose
  // tiles paint every point of it (see tilingLightest) in dark colours is
  // the same: a black pattern fill hides a name like a black fill.
  for (const r of [...p.rects, ...p.shapes]) {
    if (typeof r.shadeLum !== 'number' || !(r.shadeLum < DARK) || !(r.fillAlpha >= 0.99) || r.ocHidden || r.annot || blendShows(r)) continue;
    const box = r.clip ? intersect(r.box, r.clip) : r.box;
    if (!(box[2] > box[0] && box[3] > box[1])) continue;
    const L = r.shadeLum;
    rects.push({ ...r, box, rgb: [L, L, L], lum: L, opaque: true, alpha: 1, gradient: true, path: null });
  }
  // A scan with black bars in it is checked bar by bar (checkScan). An image
  // drawn at fill opacity 0 paints nothing, as a box drawn so does not.
  for (const im of p.images) if (im.cover && !im.annot && !im.ocHidden && !(im.alpha <= 0) && !im.scan?.bars.length) rects.push(imageBox(im, p.view));
  rects.push(...blockBars(p));
  if (!rects.length) return new Set();
  const covered = new Map(); // rect -> glyphs
  const coveredGlyphs = new Set();
  const textOnTop = new Map(); // rect -> glyphs drawn on top in the same colour
  const near = bandIndex(rects);
  const hitBand = new Map(); // glyph -> the stroke bands that hide it
  const pieces = []; // glyphs hidden by several boxes together, see stripsOver
  // Each stroke's bands are indexed on their own, and looked up once per
  // run: a long scribble whose box spans the page costs a run only the
  // bands near it.
  const bandNear = new Map(); // stroke -> near(box) over its bands
  let lastRun = null, runBands = new Map();
  const strokeNear = (r, run) => {
    if (run !== lastRun) (lastRun = run), (runBands = new Map());
    let list = runBands.get(r);
    if (!list) {
      if (!bandNear.has(r)) bandNear.set(r, bandIndex(r.bands));
      list = bandNear.get(r)(run.box);
      runBands.set(r, list);
    }
    return list;
  };

  // Opaque paint that may lie between a cover and text drawn on top of it
  // (see paintedBetween), indexed once and looked up per run.
  let paintNear = null;
  let paintRun = null, paintList = null;
  // A rect or shape paints at most its clip's box: a white page fill through
  // a clip round a logo paints only the logo's area. Pattern and gradient
  // fills have no known colour and are left out.
  const clipped = (x) => {
    if (x.bands || !x.clip) return x;
    const box = intersect(x.box, x.clip);
    return box[2] > box[0] && box[3] > box[1] ? { ...x, box, shapeBox: null } : null;
  };
  const between = (g, run, r) => {
    if (!paintNear) {
      const all = [...p.rects, ...p.shapes, ...(p.strokes || [])]
        .filter((x) => x.opaque && x.rgb && !x.pattern && !x.ocHidden && !x.annot && !blendShows(x))
        .map(clipped)
        .filter(Boolean);
      paintNear = bandIndex(all);
    }
    if (paintRun !== run) (paintRun = run), (paintList = paintNear(run.box));
    return paintedBetween(g, run, r, paintList.filter((x) => colourDiff(x.rgb, r.rgb) >= 0.2));
  };

  for (const run of p.runs) {
    if (run.ocHidden || run.annot) continue;
    // Opaque boxes first, so a glyph is credited to the box that surely hides it.
    const candidates = near(run.box).sort((a, b) => b.opaque - a.opaque);
    if (!candidates.length) continue;
    // Invisible text over an image is OCR, left to checkHidden.
    const invisible = run.mode % 4 === 3;
    // Dark boxes, and the bands of dark lines, that may hide a letter together.
    const strips = candidates.flatMap((r) =>
      isStrip(r) ? (r.image && invisible ? [] : [r])
        : r.stroke && !r.stacked && !r.blend && r.lum < DARK ? strokeNear(r, run).map((b) => ({ box: b.box, band: b, idx: r.idx }))
          : []).sort((a, b) => b.idx - a.idx);
    for (const gi of run.glyphs) {
      const g = p.glyphs[gi];
      if (g.ch === FULL_BLOCK) continue;
      let hit = false;
      for (const r of candidates) {
        if (r.narrow && !runsUp(run)) continue;
        let band = null;
        if (r.stroke) {
          band = bandCovers(g, run, strokeNear(r, run));
          if (!band) continue;
        } else if (coverage(g.box, r.box) <= 0.5 || (r.image && (invisible || r.clear?.has(gi)))) continue;
        const after = r.idx > g.idx;
        if (r.blocks && !after) continue;
        // Text on a light shape is a label on a button or badge: only black on
        // black counts. On a stroke only glyphs a band hides (bandCovers above).
        // Not when a lighter paint lies between the cover and the text.
        const onTop =
          !after && r.opaque && !r.image && !r.gradient && (!r.shape || r.lum < DARK) && sameColourOnTop(run, r, p.view) && !between(g, run, r);
        if (!after && !onTop) continue;
        // More than half of the glyph inside the outline itself.
        if (r.path) {
          const share = pathCoverage(g.box, r.path);
          if (share === null ? r.shape : share <= 0.5) continue;
        }
        if (after) {
          if (!covered.has(r)) covered.set(r, []);
          covered.get(r).push(g);
          coveredGlyphs.add(gi);
          if (band) hitBand.set(g, band);
          hit = true;
          break;
        }
        if (onTop) {
          if (!textOnTop.has(r)) textOnTop.set(r, []);
          textOnTop.get(r).push(g);
          coveredGlyphs.add(gi);
          if (band) hitBand.set(g, band);
          hit = true;
          break;
        }
      }
      const over = !hit && strips.length > 1 && stripsOver(g, run, strips, pieces);
      if (over) {
        pieces.push({ g, over });
        coveredGlyphs.add(gi);
      }
    }
  }

  joinStrips(p, pieces, covered, coveredGlyphs);
  let nearRuns = null;
  for (let [r, list] of covered) {
    // Text printed again on top of the box can be read anyway. Word by word,
    // so a letter of other text that happens to land on one is not a match.
    if (!r.image) {
      nearRuns ??= bandIndex(p.runs);
      const kept = [];
      let word = [];
      const flush = () => {
        // Pieces of one bar may be drawn at different times: a word printed
        // again counts from the last piece that lies over it.
        if (word.length && !word.every((g) => redrawn(p, g, p.pieced?.has(g) ? { ...r, idx: lastOver(g, pieces, near) } : r, nearRuns))) kept.push(...word);
        word = [];
      };
      for (const g of list) {
        if (g.space || (word.length && word[word.length - 1].run !== g.run)) flush();
        if (g.space) kept.push(g);
        else word.push(g);
      }
      flush();
      list = kept;
    }
    if (list.every((g) => g.space)) continue;
    const recovered = textOf(list, p.runs);
    const chars = list.filter((g) => !g.space).length;
    if (r.image) {
      out.push(imageFinding(p, r, chars, recovered));
      continue;
    }
    const what = r.stacked ? 'block of lines' : r.stroke ? 'line' : r.shape ? 'shape' : 'box';
    // A stroked path's box spans the whole path (all of a thick frame), so
    // the viewer outlines only the bands that hide the text.
    const bands = r.stroke ? [...new Set(list.flatMap((g) => hitBand.get(g) || []))] : [];
    const marks = bands.length ? { rects: bands.map((b) => round2(b.box)) } : {};
    if (softMasked(r)) {
      out.push({
        check: 'under-box',
        severity: 'warn',
        page: p.n,
        rect: round2(r.box),
        ...marks,
        title: `Text under a soft-masked ${what} on page ${p.n}`,
        detail: `The ${what} is drawn under a soft mask, so coverage could not be proven: the ${plural(chars, 'character')} under it may show through. Either way, the text is still in the file. Anyone can select it, copy it or search for it.`,
        fix: FIX_REMOVE,
        recovered,
      });
      continue;
    }
    const thin = !r.opaque;
    // White-out: an opaque box in the colour of the page around it.
    const bg = !thin && r.lum >= DARK ? backdrop(p, r) : null;
    if (bg && colourDiff(r.rgb, bg) < 0.06) {
      const white = r.lum > 0.9 && isGrey(r.rgb);
      out.push({
        check: 'under-box',
        severity: 'leak',
        page: p.n,
        rect: round2(r.box),
        ...marks,
        title: white ? `Text under a white ${what} on page ${p.n}` : `Text under a ${what} in the page colour on page ${p.n}`,
        detail: `The ${what} is the same colour as the page around it, so neither the ${what} nor the ${plural(chars, 'character')} under it can be seen: the page looks blank there. The text is still in the file. ${IN_FILE}`,
        fix: white ? FIX_WHITE : FIX_PAGE_COLOUR,
        recovered,
      });
      continue;
    }
    out.push({
      check: 'under-box',
      severity: 'leak',
      page: p.n,
      rect: round2(r.box),
        ...marks,
      title: thin
        ? `Text under a see-through ${what} on page ${p.n}`
        : r.gradient
          ? `Text under a dark ${r.tiled ? 'pattern' : 'gradient'} ${what} on page ${p.n}`
          : `Text under a ${colourWord(r.lum)} ${what} on page ${p.n}`,
      detail: thin
        ? `The ${what} is see-through (${Math.round(r.alpha * 100)}% opaque), so the ${plural(chars, 'character')} under it can be read on the page, and the text is still in the file. Anyone can select it, copy it or search for it.`
        : r.gradient
          ? `The ${what} is filled with a dark ${r.tiled ? 'repeating pattern' : 'gradient'} instead of a flat colour. It hides ${plural(chars, 'character')}, but the text is still in the file underneath it. Anyone can select it, copy it or search for it.`
          : `The ${what} hides ${plural(chars, 'character')}, but the text is still in the file underneath it. Anyone can select it, copy it or search for it.`,
      fix: thin ? `Make the ${what} fully opaque, and ${FIX_REMOVE.charAt(0).toLowerCase()}${FIX_REMOVE.slice(1)}` : FIX_REMOVE,
      recovered,
    });
  }
  for (const [r, list] of textOnTop) {
    if (list.every((g) => g.space)) continue;
    const what = r.stacked ? 'block of lines' : r.stroke ? 'line' : r.shape ? 'shape' : 'box';
    const bands = r.stroke ? [...new Set(list.flatMap((g) => hitBand.get(g) || []))] : [];
    const black = r.lum < DARK && isGrey(r.rgb);
    const white = r.lum > LIGHT && isGrey(r.rgb);
    out.push({
      check: 'under-box',
      severity: 'leak',
      page: p.n,
      rect: round2(r.box),
      ...(bands.length ? { rects: bands.map((b) => round2(b.box)) } : {}),
      title: black
        ? `Black text on a black ${what} on page ${p.n}`
        : white
          ? `White text on a white ${what} on page ${p.n}`
          : `Text in the same colour as its ${what} on page ${p.n}`,
      detail: `The text is printed in the same colour as the ${what}, so it cannot be seen, but it is still in the file. Anyone can select it, copy it or search for it.`,
      fix: FIX_REMOVE,
      recovered: textOf(list, p.runs),
    });
  }
  return coveredGlyphs;
}

// ---- black and grey bars painted into a scan, and white-out

const SCAN_FIX =
  'Run text recognition again on the redacted scan, or remove the text layer, so it only holds what is visible. Then save as a new file.';

// "black bar", "grey bar" or "bar" for bars whose grey flags are greys.
const barWord = (greys) => (greys.every((g) => !g) ? 'black bar' : greys.every(Boolean) ? 'grey bar' : 'bar');

// OCR words under the black and grey bars of each scan on page p (see
// scanOf). The OCR layer is the text drawn before the scan (under it) or
// invisible on top of it; visible text on top of a bar can be seen anyway,
// except dark text filled on a black bar, which is reported on its own. A
// glyph counts as under a bar on the same rule as under a box: more than
// half of it inside. A bar with real words under it is a leak: the text was
// recognised before the bar was painted in. Bars with only OCR noise under
// them are listed together as a warning. Bars with no text under them are
// not reported. Glyphs found under a bar are added to coveredGlyphs. OCR
// words over blank paper (see blankWords) are a leak too.
function checkScan(p, out, coveredGlyphs) {
  for (const im of p.images) {
    if (!im.scan || im.annot || im.ocHidden) continue;
    const blank = im.scan.blank;
    if (blank?.length) {
      const n = blank.reduce((k, x) => k + wordsIn(x.text).length, 0);
      out.push({
        check: 'under-box',
        severity: 'leak',
        page: p.n,
        rect: round2(blank.reduce((b, x) => union(b, x.box), null)),
        rects: blank.map((x) => round2(x.box)),
        title: `Words in the text layer over a blank area of the scan on page ${p.n}`,
        detail: `This page is a scanned image with an OCR layer, the invisible text added so the page can be searched. The layer holds ${plural(n, 'readable word')} where the scan shows blank paper, with no ink at all. Text recognition read them before they were removed from the image, most likely with white-out or an eraser tool, so the words are still in the file. ${IN_FILE}`,
        fix: SCAN_FIX,
        recovered: blank.map((x) => x.text).join('\n'),
      });
    }
    const bars = im.scan.bars;
    if (!bars.length) continue;
    const greys = im.scan.grey || bars.map(() => false);
    const under = bars.map(() => []); // per bar: per run, its glyphs
    const layer = bars.map(() => false); // per bar: whether any of them is OCR layer
    for (const run of p.runs) {
      if (run.ocHidden || run.annot || !overlaps(run.box, im.box)) continue;
      const hidden = run.idx < im.idx || run.mode % 4 === 3 || !(run.alpha > 0);
      // Dark text filled on top of a black bar cannot be seen either.
      const onBlack = !hidden && (run.mode % 4 === 0 || run.mode % 4 === 2) && run.lum < DARK;
      if (!hidden && !onBlack) continue;
      const near = bars.map((b, k) => k).filter((k) => overlaps(bars[k], run.box) && (hidden || !greys[k]));
      if (!near.length) continue;
      const got = new Map();
      for (const gi of run.glyphs) {
        const g = p.glyphs[gi];
        const k = near.find((k) => coverage(g.box, bars[k]) > 0.5);
        if (k === undefined) continue;
        if (!got.has(k)) got.set(k, []);
        got.get(k).push(g);
        coveredGlyphs.add(gi);
      }
      for (const [k, list] of got) under[k].push(list), (layer[k] ||= hidden);
    }
    im.scan.hit = under.map((u) => u.length > 0);
    const noise = [];
    bars.forEach((bar, k) => {
      const text = under[k].map(textOf).filter(Boolean).join(' ');
      if (!text) return;
      const words = wordsIn(text);
      if (!words.length) return void noise.push({ bar, text, grey: greys[k] });
      const kind = barWord([greys[k]]);
      if (!layer[k]) {
        out.push({
          check: 'under-box',
          severity: 'leak',
          page: p.n,
          rect: round2(bar),
          title: `Black text on a black bar in a scanned page on page ${p.n}`,
          detail: `This page is a scanned image, and the black bar is painted into it. Text holding ${plural(words.length, 'readable word')} is printed in black on top of the bar, so it cannot be seen, but it is still in the file. ${IN_FILE}`,
          fix: FIX_REMOVE,
          recovered: text,
        });
        return;
      }
      out.push({
        check: 'under-box',
        severity: 'leak',
        page: p.n,
        rect: round2(bar),
        title: `Words under a ${kind} in a scanned page on page ${p.n}`,
        detail: `This page is a scanned image, and the ${kind} is painted into it. The text under the bar comes from the page's OCR layer, the invisible text added so the page can be searched, and it holds ${plural(words.length, 'readable word')}. Text recognition ran before the bar was painted in, so the words are still in the file. ${IN_FILE}`,
        fix: SCAN_FIX,
        recovered: text,
      });
    });
    if (!noise.length) continue;
    const n = noise.length;
    const kind = barWord(noise.map((x) => x.grey));
    out.push({
      check: 'under-box',
      severity: 'warn',
      page: p.n,
      rect: round2(noise[0].bar),
      rects: noise.map((x) => round2(x.bar)),
      title: `Scanned page: nothing readable under ${plural(n, kind)} on page ${p.n}`,
      detail: `This page is a scanned image with ${kind}s painted into it. The text under ${n === 1 ? 'the bar' : 'these bars'} comes from the page's OCR layer, and it is only stray characters, no words: text recognition most likely read the ${n === 1 ? 'bar' : 'bars'} themselves. Nothing readable is left, but the OCR layer is still in the file.`,
      fix: `Check the recovered characters. If any of them give something away, ${SCAN_FIX.charAt(0).toLowerCase()}${SCAN_FIX.slice(1)}`,
      recovered: noise.map((x) => x.text).join('\n'),
    });
  }
}

// ---- text kept in annotations under a box

// Dark page boxes the under-box check treats as covers, unapplied redaction
// marks, and dark fills drawn by other annotations. Light fills are skipped:
// forms often draw field backgrounds.
//   { box, annot: null } page content, always drawn before every annotation
//   { box, redact: true } a Redact mark
//   { box, annot, idx } an opaque dark fill in another annotation's appearance
function darkCovers(p) {
  const covers = p.rects
    .filter((r) => (r.opaque || seeThrough(r) || softMasked(r)) && !r.ocHidden && !r.annot && r.lum < DARK)
    .map((r) => ({ box: r.box, annot: null }));
  for (const im of p.images) {
    if (!im.cover || im.annot || im.ocHidden) continue;
    const b = imageBox(im, p.view);
    if (b.dark) covers.push({ box: b.box, annot: null });
    for (const box of im.scan?.bars || []) covers.push({ box, annot: null });
  }
  for (const a of p.annotations) {
    if (a.subtype === 'Redact' && a.rect && (a.annotationFlags & 2) === 0) {
      for (const box of quadBoxes(a)) covers.push({ box, redact: true });
    }
  }
  for (const r of p.rects) {
    if (r.annot && r.opaque && !r.ocHidden && r.lum < DARK) covers.push({ box: r.box, annot: r.annot, idx: r.idx });
  }
  return covers.filter((c) => coverage(p.view, c.box) < 0.9); // not a dark page background
}

// The covers that can hide annotation a. Page content is drawn before every
// annotation, so a box in it cannot hide a field or comment that shows its
// own text on top (PDFKit and Acrobat forms on a dark band). Another
// annotation's fill hides a comment when drawn after it. pdf.js draws form
// fields after all other annotations, but PDFKit and others draw in /Annots
// order, which pdf.js does not report: any other dark non-field annotation
// over a field counts.
function coversOf(p, a, covers) {
  const own = (x) => x.annot === a.id;
  const shows = p.runs.some((r) => own(r) && !r.ocHidden && r.mode % 4 !== 3 && r.alpha > 0 && clean(r.str));
  let last = -1;
  for (const list of [p.runs, p.rects, p.shapes, p.images]) for (const x of list) if (own(x) && x.idx > last) last = x.idx;
  const field = a.subtype === 'Widget';
  const isField = (id) => p.annotations.some((b) => b.id === id && b.subtype === 'Widget');
  return covers
    .filter((c) => {
      if (c.redact) return true;
      if (c.annot === null) return !shows;
      if (c.annot === a.id) return false;
      return field ? !isField(c.annot) : c.idx > last;
    })
    .map((c) => c.box);
}

// A form field value as the reader shows it. A choice field's /V holds the
// export value of each chosen option; an option given as [export display]
// in /Opt shows its display text ("Texas" for "state_tx_01").
function shownValue(a, v) {
  if (a.fieldType !== 'Ch' || !Array.isArray(a.options)) return v;
  const show = (x) => {
    const d = a.options.find((o) => o && o.exportValue === x)?.displayValue;
    return typeof d === 'string' ? d : x;
  };
  return Array.isArray(v) ? v.map(show) : typeof v === 'string' ? show(v) : v;
}

// A choice field's options, each by its export value and its display text,
// but for those already read as its value (read: strings or lists of them).
function otherOptions(options, read) {
  const said = new Set(read.flat().filter((v) => typeof v === 'string'));
  const words = new Set();
  for (const o of Array.isArray(options) ? options : []) {
    for (const v of [o?.exportValue, o?.displayValue]) if (typeof v === 'string' && !said.has(v)) words.add(v);
  }
  return [...words].join(', ');
}

// Markup annotations whose comment (/Contents) a viewer opens in a pop-up,
// by the name a finding gives them. Not redaction marks, whose note is read
// under Text outside the page.
const MARKUP_NOTES = new Map([
  ['Text', 'sticky note'], ['FreeText', 'text box'], ['Highlight', 'highlight'], ['Underline', 'underline'],
  ['Squiggly', 'squiggly underline'], ['StrikeOut', 'strikethrough'], ['Square', 'square'], ['Circle', 'circle'],
  ['Polygon', 'polygon'], ['PolyLine', 'line'], ['Line', 'line'], ['Ink', 'ink drawing'], ['Stamp', 'stamp'],
  ['Caret', 'caret'], ['FileAttachment', 'file attachment'], ['Sound', 'sound'],
]);

// Text an annotation carries: a form field's value or a comment's contents.
function annotText(a) {
  if (a.subtype === 'Widget') {
    if (a.fieldType !== 'Tx' && a.fieldType !== 'Ch') return null; // checkbox states are not text
    const shown = shownValue(a, a.fieldValue);
    const v = Array.isArray(shown) ? shown.join(' ') : shown;
    return typeof v === 'string' ? { kind: 'field', text: clean(v) } : null;
  }
  if (!MARKUP_NOTES.has(a.subtype)) return null;
  const t = a.contentsObj?.str || a.richText?.str || (Array.isArray(a.textContent) ? a.textContent.join(' ') : '');
  return { kind: 'comment', text: clean(t || '') };
}

function checkAnnotText(p, out) {
  if (!p.annotations.length) return;
  let covers = null;
  for (const a of p.annotations) {
    if (!a.rect) continue;
    const t = annotText(a);
    if (!t || !t.text) continue;
    covers ??= darkCovers(p);
    if (!covers.length) return;
    const rect = normRect(a.rect);
    // Real overlap: a quarter of the smaller of the two.
    const box = coversOf(p, a, covers).find((b) => overlaps(b, rect) && area(intersect(b, rect)) >= 0.25 * Math.min(area(b), area(rect)));
    if (!box) continue;
    const field = t.kind === 'field';
    out.push({
      check: 'under-box',
      severity: 'leak',
      page: p.n,
      rect: round2(box),
      title: `${field ? 'Form field' : 'Comment'} text under a box on page ${p.n}`,
      detail: field
        ? `A form field under the box still holds a value. It is kept in the file, whatever the box hides, and any viewer can show or copy it.`
        : `A ${MARKUP_NOTES.get(a.subtype)} comment sits where the box is, and its text is still in the file. Anyone can open the comment or copy its text.`,
      fix: field
        ? 'Clear or delete the form field (or flatten the form), redact the area with a tool that removes content, then save as a new file.'
        : 'Delete the comment, redact the area with a tool that removes content, then save as a new file.',
      recovered: t.text,
    });
  }
}

// Words a stamp, text box or other annotation draws that a dark fill drawn
// after them hides: its own, or that of another annotation laid on top. The
// page's rules for a cover hold: an opaque near-black rectangle or filled
// shape over more than half of a letter, cut to its clip. The page's own
// boxes are drawn before every annotation and hide none of its words. Another
// annotation counts only when it is of a type that can cover the page's text
// (see checkUnapplied) or a redaction mark: not a link, a pop-up or the icon
// of a sticky note or attached file. Left out: words printed again on top in another colour, words of a comment
// reported above, and form fields under another annotation, since their place
// in the order viewers draw in is not known. An annotation's black words on
// its own black box, drawn first, are hidden as well, unless something in
// another tone lies between. Glyphs found are added to coveredGlyphs.
function checkAnnotCovers(p, out, coveredGlyphs) {
  const runs = p.runs.filter((r) => r.annot && !r.ocHidden && clean(r.str));
  if (!runs.length) return;
  const annots = new Map(p.annotations.map((a) => [a.id, a]));
  // The mark in a check box, a radio button's dot and a button's caption are
  // no filled-in words.
  const drawn = (id) => annots.has(id) && annots.get(id).fieldType !== 'Btn';
  const isField = (id) => annots.get(id).subtype === 'Widget';
  const onTop = (a) => COVER_TYPES.has(a.subtype) || LINE_MARKS.has(a.subtype) || a.subtype === 'Redact';
  const covers = [];
  for (const list of [p.rects, p.shapes]) {
    for (const r of list) {
      if (!r.annot || !r.opaque || r.ocHidden || !(r.lum < DARK) || blendShows(r) || !drawn(r.annot)) continue;
      const a = annots.get(r.annot);
      if ((a.rawCa ?? a.rawCA ?? 1) < 0.99) continue;
      if (list === p.shapes && (!r.path || shapeInDrawing(p, r))) continue;
      const box = r.clip ? intersect(r.shapeBox || r.box, r.clip) : r.shapeBox || r.box;
      if (box[2] > box[0] && box[3] > box[1]) covers.push({ box, idx: r.idx, own: onTop(a) ? null : r.annot, by: r.annot, rgb: r.rgb, path: r.path, shape: list === p.shapes, narrow: list === p.shapes && narrowShape(r.box) });
    }
  }
  // Full block characters count as a box here too (see blockBars).
  for (const id of new Set(p.runs.filter((r) => r.annot && r.str.includes(FULL_BLOCK)).map((r) => r.annot))) {
    const a = annots.get(id);
    if (!drawn(id) || (a.rawCa ?? a.rawCA ?? 1) < 0.99) continue;
    for (const b of blockBars(p, id)) if (b.lum < DARK) covers.push({ box: b.box, idx: b.idx, own: onTop(a) ? null : id, by: id, rgb: b.rgb });
  }
  if (!covers.length) return;
  const near = bandIndex(covers);
  const under = new Map(); // cover -> glyph numbers
  // Whether run's letters, drawn on box c of the same annotation, are lost in
  // it: filled in its colour, or both near black, with no light outline.
  const lost = (run, c) =>
    c.by === run.annot && (run.mode % 4 === 0 || run.mode % 4 === 2) && run.alpha > 0 && !run.blend && !run.fillPattern &&
    !(run.mode % 4 === 2 && run.strokeAlpha > 0 && (run.strokePattern || (run.strokeRgb && colourDiff(run.strokeRgb, c.rgb) >= 0.2))) &&
    (colourDiff(run.rgb, c.rgb) < 0.06 || (run.lum < DARK && isGrey(run.rgb) && isGrey(c.rgb)));
  // Something the annotation painted between the box and the letter.
  let paintNear = null;
  const between = (run, c, b) => {
    const [x, y] = center(b);
    paintNear ??= bandIndex([p.rects, p.shapes, p.images, p.strokes || []].flatMap((l) => l.filter((o) => o.annot && !o.ocHidden)));
    const on = (o) => o.annot === run.annot && o.idx > c.idx && o.idx < run.idx && (!o.rgb || o.pattern || colourDiff(o.rgb, c.rgb) >= 0.2) && paints(o, x, y);
    return paintNear([x, y, x, y], on).length > 0 || onLines(p, run, x, y, (l) => l.annot === run.annot && !l.ocHidden && l.idx > c.idx && l.idx < run.idx && l.lum >= DARK);
  };
  for (const run of runs) {
    if (!drawn(run.annot)) continue;
    const field = isField(run.annot);
    // The one on top first.
    const over = near(run.box, (c) => (c.idx > run.idx ? (field ? c.by === run.annot : !c.own || c.own === run.annot) : lost(run, c)) && !(c.narrow && !runsUp(run)) && overlaps(c.box, run.box)).sort((a, b) => b.idx - a.idx);
    if (!over.length) continue;
    for (const gi of run.glyphs) {
      if (p.glyphs[gi].ch === FULL_BLOCK) continue;
      const b = p.glyphs[gi].box;
      const c = over.find((c) => coverage(b, c.box) > 0.5 && (!c.path || (pathCoverage(b, c.path) ?? (c.shape ? 0 : 1)) > 0.5) && (c.idx > run.idx || (p.glyphs[gi].ownLum == null && !between(run, c, b))));
      if (!c) continue;
      if (!under.has(c)) under.set(c, []);
      under.get(c).push(gi);
    }
  }
  if (!under.size) return;
  const nearRuns = bandIndex(runs);
  const shows = (r) => r.mode % 4 !== 3 && (r.alpha > 0 || r.strokeAlpha > 0 || r.fillPattern);
  for (const [c, ids] of under) {
    const onTop = squash(nearRuns(c.box, (r) => r.idx > c.idx && overlaps(r.box, c.box) && shows(r) && colourDiff(r.rgb, c.rgb) >= 0.2).map((r) => r.str).join(''));
    const byAnnot = new Map();
    for (const gi of ids) {
      const id = p.runs[p.glyphs[gi].run].annot;
      if (!byAnnot.has(id)) byAnnot.set(id, []);
      byAnnot.get(id).push(gi);
    }
    const kept = [];
    for (const [id, list] of byAnnot) {
      const a = annots.get(id);
      const words = squash(textOf(list.map((i) => p.glyphs[i]), p.runs));
      if (!words || onTop.includes(words)) continue;
      for (const i of list) coveredGlyphs.add(i);
      const note = annotText(a)?.text;
      if (note && squash(note).includes(words) && out.some((f) => f.page === p.n && f.recovered === note && f.title.startsWith('Comment text under'))) continue;
      if (note && (a.subtype === 'FreeText' || a.subtype === 'Widget') && squash(note) === words) (p.unseenNotes ??= []).push(note);
      kept.push(...list);
    }
    if (!kept.length) continue;
    const list = kept.map((i) => p.glyphs[i]);
    const n = list.filter((g) => !g.space).length;
    const own = p.runs[list[0].run];
    const field = isField(own.annot);
    if (own.idx > c.idx || field) {
      const what = `black ${c.shape ? 'shape' : 'box'}`;
      out.push({
        check: 'under-box',
        severity: 'leak',
        page: p.n,
        rect: round2(c.box),
        title: own.idx > c.idx ? `Black ${field ? 'form field' : 'annotation'} text on a ${what} on page ${p.n}` : `Form field text under a ${what} on page ${p.n}`,
        detail: `${field ? 'A form field' : 'A stamp, text box or other annotation'} draws ${plural(n, 'character')} ${own.idx > c.idx ? `in black on a ${what} of its own` : `and then a ${what} over ${n === 1 ? 'it' : 'them'}`}, so ${n === 1 ? 'it cannot be seen, but it is' : 'they cannot be seen, but they are'} still in the file. Anyone can ${field ? 'click into the field and copy its text, or read it from the form data' : 'open or delete the annotation, or read the text from the file'}.`,
        fix: field
          ? 'Clear or delete the form field (or flatten the form), redact the area with a tool that removes content, then save as a new file.'
          : 'Delete the annotation, redact the area with a tool that removes content, then save as a new file.',
        recovered: textOf(list, p.runs),
      });
      continue;
    }
    out.push({
      check: 'under-box',
      severity: 'leak',
      page: p.n,
      rect: round2(c.box),
      title: `Annotation text under a black ${c.shape ? 'shape' : 'box'} on page ${p.n}`,
      detail: `A stamp, text box or other annotation draws ${plural(n, 'character')} that a black ${c.shape ? 'shape' : 'box'} on top of ${n === 1 ? 'it' : 'them'} hides. The ${c.shape ? 'shape' : 'box'} is part of an annotation too, and the text is still in the file underneath it. Anyone can move or delete an annotation, or read the text from the file.`,
      fix: 'Delete the annotations, redact the area with a tool that removes content, then save as a new file.',
      recovered: textOf(list, p.runs),
    });
  }
}

const IN_FILE = 'Anyone can select it, copy it or search for it.';

function imageFinding(p, r, chars, recovered) {
  const n = plural(chars, 'character');
  const base = { check: 'under-box', page: p.n, rect: round2(r.box), recovered };
  if (r.page) {
    return {
      ...base,
      severity: 'warn',
      title: `Text under a page-sized image on page ${p.n}`,
      detail: `An image the size of the page is drawn over ${n}. Some scanners store their text this way. The text is still in the file, including anything blacked out in the image. ${IN_FILE}`,
      fix: 'If the scan has blacked-out parts, remove the text layer, or redact before running text recognition, then save as a new file.',
    };
  }
  if (r.opaque) {
    return {
      ...base,
      severity: 'leak',
      title: r.dark ? `Text under a black box on page ${p.n}` : `Text under an image on page ${p.n}`,
      detail: `${r.dark ? 'The box is an image pasted over the text. It hides' : 'An image is drawn over the text and hides'} ${n}, but the text is still in the file underneath it. ${IN_FILE}`,
      fix: FIX_REMOVE,
    };
  }
  return {
    ...base,
    severity: 'warn',
    title: `Text under an image on page ${p.n}`,
    detail: `${r.unread ? "The image's pixels could not be read" : 'The image is partly transparent or soft-masked'}, so coverage could not be proven: the ${n} under it may show through. Either way, the text is still in the file. ${IN_FILE}`,
    fix: FIX_REMOVE,
  };
}

// ---------------------------------------------------------------- check: unapplied redactions

// A Watermark annotation is drawn like a stamp, from its own appearance, and
// a black one hides the text under it just as well.
const COVER_TYPES = new Set(['Square', 'Circle', 'Polygon', 'Ink', 'Highlight', 'FreeText', 'Stamp', 'Watermark', 'Line', 'PolyLine']);
// Types whose /C is the outline colour; their fill colour is /IC.
const OUTLINED = new Set(['Square', 'Circle', 'Polygon']);
// Straight lines drawn as annotations (Acrobat's line and connected-lines
// tools, Preview's line shape). They paint only their stroke, so like an
// outline they hide just the glyphs under a band thick enough (bandHides),
// never the whole /Rect by colour alone: a thin arrow pointing at a word
// is not a cover, a 14 pt black line drawn through a name is.
const LINES = new Set(['Line', 'PolyLine']);

// Marks drawn on words. Their usual appearance is a thin line, a squiggle or
// a colour the words show through, so /C and the size of the /Rect say
// nothing: only solid dark paint that hides the letters counts (paintHides).
const LINE_MARKS = new Set(['StrikeOut', 'Underline', 'Squiggly']);

function annotationColour(a) {
  const c = a.color;
  if (!c) return null;
  const arr = Array.from({ length: 3 }, (_, i) => c[i]);
  if (arr.some((v) => typeof v !== 'number')) return null;
  return arr.map((v) => v / 255);
}

function quadBoxes(a) {
  const q = a.quadPoints;
  if (!q || !q.length) return [a.rect];
  const boxes = [];
  for (let i = 0; i + 7 < q.length; i += 8) {
    const xs = [q[i], q[i + 2], q[i + 4], q[i + 6]];
    const ys = [q[i + 1], q[i + 3], q[i + 5], q[i + 7]];
    boxes.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
  }
  return boxes.length ? boxes : [a.rect];
}

function glyphsUnder(p, boxes) {
  const list = [];
  for (const run of p.runs) {
    if (run.ocHidden || run.annot) continue;
    if (!boxes.some((b) => overlaps(b, run.box))) continue;
    for (const gi of run.glyphs) {
      const g = p.glyphs[gi];
      if (boxes.some((b) => coverage(g.box, b) > 0.5)) list.push(g);
    }
  }
  return list;
}

// The mark was applied but kept: a line of text runs into the mark from the
// left and on past it on the right, with nothing left under it, and no image
// lies under it. PDFKit (macOS) saves Redact marks this way: it removes the
// text, drawings and image pixels under the mark, and keeps the annotation.
function cutOut(p, boxes) {
  if (p.images.some((im) => !im.annot && !im.ocHidden && boxes.some((b) => overlaps(b, im.box)))) return false;
  return boxes.every((b) =>
    p.runs.some((run) => {
      if (run.ocHidden || run.annot || !overlaps(b, run.box)) return false;
      const midY = (b[1] + b[3]) / 2;
      if (run.box[1] > midY || run.box[3] < midY) return false; // the same line
      let left = false;
      let right = false;
      for (const gi of run.glyphs) {
        const g = p.glyphs[gi];
        if (g.space) continue;
        if (g.box[2] <= b[0] + 1) left = true;
        else if (g.box[0] >= b[2] - 1) right = true;
      }
      return left && right;
    }),
  );
}

// Length of segment (x0,y0)-(x1,y1) inside box b (Liang-Barsky clipping).
function clippedLength(x0, y0, x1, y1, b) {
  const dx = x1 - x0, dy = y1 - y0;
  let t0 = 0, t1 = 1;
  for (const [q, r] of [[-dx, x0 - b[0]], [dx, b[2] - x0], [-dy, y0 - b[1]], [dy, b[3] - y0]]) {
    if (q === 0) {
      if (r < 0) return 0;
      continue;
    }
    const t = r / q;
    if (q < 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t0 > t1) return 0;
  }
  return (t1 - t0) * Math.hypot(dx, dy);
}

// Stroke width of an Ink annotation as pdf.js reports it. Without /BS or
// /Border pdf.js gives width 0 and rawWidth 1; the spec default is 1, and a
// width of 0 draws nothing visible, so both count as a 1 pt pen. pdf.js also
// resets a width over half the /Rect's height to 1, but a marker stroke's
// /Rect is often only as tall as the stroke; rawWidth keeps the real width.
function inkWidth(a) {
  const w = a.borderStyle?.width;
  if (!(typeof w === 'number' && w > 0)) return 1;
  const raw = a.borderStyle?.rawWidth;
  return typeof raw === 'number' && raw > 0 ? raw : w;
}

// The glyphs under an Ink annotation that its strokes can hide, or null when
// it has no ink paths to measure (then colour decides, as before). A glyph is
// hidden by a stroke that crosses it and is at least 40% of its height wide
// (a marker), or by strokes whose area, length x width clipped to the glyph
// box, adds up to half the glyph box (a scribble). A thin pen line through a
// word leaves it readable and is not a cover.
function inkHides(a, glyphs) {
  const lists = Array.isArray(a.inkLists) ? a.inkLists : [];
  const paths = lists.map((l) => Array.from(l || [])).filter((l) => l.length >= 2);
  if (!paths.length) return null;
  const w = inkWidth(a);
  const hidden = new Set();
  for (const g of glyphs) {
    if (g.space) continue;
    const [x0, y0, x1, y1] = g.box;
    const gArea = (x1 - x0) * (y1 - y0);
    if (!(gArea > 0)) continue;
    const grown = [x0 - w / 2, y0 - w / 2, x1 + w / 2, y1 + w / 2];
    const thick = w >= 0.4 * (y1 - y0);
    let crossed = false;
    let inked = 0;
    for (const l of paths) {
      if (l.length < 4) {
        // A single point: a dot of the pen's width.
        if (l[0] >= grown[0] && l[0] <= grown[2] && l[1] >= grown[1] && l[1] <= grown[3]) {
          crossed = true;
          inked += w * w;
        }
        continue;
      }
      for (let i = 0; i + 3 < l.length; i += 2) {
        const len = clippedLength(l[i], l[i + 1], l[i + 2], l[i + 3], grown);
        if (len > 0) {
          crossed = true;
          inked += len * w;
        }
      }
    }
    if ((thick && crossed) || inked >= 0.5 * gArea) hidden.add(g);
  }
  return hidden;
}

// Dashed borders leave gaps: their band does not hide what is under it.
const DASHED = 2;
const BAND_SHARE = 0.8; // least share of a glyph box inside the stroke band

// Distance from point (x,y) to segment (x0,y0)-(x1,y1).
function segDist(x, y, x0, y0, x1, y1) {
  const dx = x1 - x0, dy = y1 - y0;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / len2)) : 0;
  return Math.hypot(x - (x0 + t * dx), y - (y0 + t * dy));
}

// The glyphs under the outline of a Square, Circle or Polygon with no dark
// fill, or under a Line or PolyLine, that its stroke band hides, or null
// when the border is not near black, is dashed, or is too thin to hide a
// glyph. The band of a Square or Circle lies inside its /Rect, as wide as
// the border (inkWidth: pdf.js resets a width over half the /Rect to 1,
// rawWidth keeps the real one); a Polygon's is centred on its edges, and so
// is a line's (/L for a Line, /Vertices for a PolyLine), which stops square
// at its two open ends (butt caps, the PDF default). A glyph counts when at least BAND_SHARE of a
// 5 x 5 grid of points over its box falls in the band, so a thin frame
// around a word and a word inside a thick frame stay readable.
// When the annotation has an appearance stream of its own that strokes,
// what it draws decides instead of /BS: the bands of its opaque strokes in
// any tone, as for strokes on the page (drawn, from the page walk, with the
// annotation's own /CA applied), each tested at its own width. The result
// has lum set to the luminance of the lightest of those strokes.
const nearBlack = (c) => luminance(c) < DARK && Math.max(...c) < 0.35;
function bandHides(a, rect, glyphs, drawn = []) {
  if (drawn.length) {
    const opaque = drawn.filter((s) => s.opaque && !s.ocHidden && !blendShows(s) && s.bands.length);
    const bands = opaque.flatMap((s) => s.bands);
    if (!bands.length) return null;
    const hidden = new Set();
    hidden.lum = Math.max(...opaque.map((s) => s.lum));
    for (const g of glyphs) {
      if (g.space) continue;
      const [gx0, gy0, gx1, gy1] = g.box;
      if (!((gx1 - gx0) * (gy1 - gy0) > 0)) continue;
      // A band thinner than 40% of the glyph's height cannot hide 80% of it.
      const thick = bands.filter((b) => b.thick >= 0.4 * (gy1 - gy0));
      if (!thick.length) continue;
      const inBand = (x, y) =>
        thick.some((b) =>
          b.quad ? (!b.clip || contains(b.clip, x, y)) && insidePolys([b.quad], false, x, y) : contains(b.box, x, y),
        );
      let n = 0;
      for (let i = 0; i < 5; i++)
        for (let j = 0; j < 5; j++)
          if (inBand(gx0 + ((i + 0.5) / 5) * (gx1 - gx0), gy0 + ((j + 0.5) / 5) * (gy1 - gy0))) n++;
      if (n >= BAND_SHARE * 25) hidden.add(g);
    }
    return hidden;
  }
  const col = annotationColour(a);
  if (!col || !nearBlack(col)) return null;
  if (a.borderStyle?.style === DASHED) return null;
  const w = inkWidth(a);
  let inBand;
  if (a.subtype === 'Polygon' || LINES.has(a.subtype)) {
    const closed = a.subtype === 'Polygon';
    const v = Array.from((a.subtype === 'Line' ? a.lineCoordinates : a.vertices) || []);
    if (v.length < (closed ? 6 : 4) || v.some((n) => !Number.isFinite(n))) return null;
    const last = closed ? v.length : v.length - 2;
    inBand = (x, y) => {
      for (let i = 0; i < last; i += 2) {
        const j = (i + 2) % v.length;
        if (!closed) {
          // Butt caps: past either open end of the line nothing is painted.
          const dx = v[j] - v[i], dy = v[j + 1] - v[i + 1];
          const t = (x - v[i]) * dx + (y - v[i + 1]) * dy;
          if ((i === 0 && t < 0) || (j === v.length - 2 && t > dx * dx + dy * dy)) continue;
        }
        if (segDist(x, y, v[i], v[i + 1], v[j], v[j + 1]) <= w / 2) return true;
      }
      return false;
    };
  } else {
    const [x0, y0, x1, y1] = rect;
    if (2 * w >= Math.min(x1 - x0, y1 - y0)) inBand = (x, y) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
    else if (a.subtype === 'Circle') {
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      const rx = (x1 - x0) / 2, ry = (y1 - y0) / 2;
      const inside = (x, y, ax, ay) => ((x - cx) / ax) ** 2 + ((y - cy) / ay) ** 2 <= 1;
      inBand = (x, y) => inside(x, y, rx, ry) && !inside(x, y, rx - w, ry - w);
    } else {
      inBand = (x, y) =>
        x >= x0 && x <= x1 && y >= y0 && y <= y1 && !(x > x0 + w && x < x1 - w && y > y0 + w && y < y1 - w);
    }
  }
  const hidden = new Set();
  for (const g of glyphs) {
    if (g.space) continue;
    const [gx0, gy0, gx1, gy1] = g.box;
    if (!((gx1 - gx0) * (gy1 - gy0) > 0)) continue;
    // A band thinner than 40% of the glyph's height cannot hide 80% of it.
    if (w < 0.4 * (gy1 - gy0)) continue;
    let n = 0;
    for (let i = 0; i < 5; i++)
      for (let j = 0; j < 5; j++)
        if (inBand(gx0 + ((i + 0.5) / 5) * (gx1 - gx0), gy0 + ((j + 0.5) / 5) * (gy1 - gy0))) n++;
    if (n >= BAND_SHARE * 25) hidden.add(g);
  }
  return hidden;
}

// The glyphs of list that the dark fills and strokes annotation a draws hide,
// with the spaces between two of them. Each fill, cut to its clip, and each
// stroke is a band on a page stroke's rules (see bandCovers): thick for the
// font and over most of a letter's height, so a strikethrough, an underline
// or a squiggle hides nothing, however tight its /Rect is. Opaque paint
// only, and black alone where a blend mode mixes it with the page.
function paintHides(p, a, list, fillSeen, strokeSeen) {
  const solid = (r) => r.annot === a.id && r.opaque && !r.ocHidden && r.lum < DARK && !blendShows(r) && (!r.blend || nearBlack(r.rgb));
  const bands = strokeSeen ? (p.strokes || []).filter(solid).flatMap((s) => s.bands) : [];
  if (fillSeen) {
    for (const r of [...p.rects, ...p.shapes].filter(solid)) {
      const box = r.clip ? intersect(r.shapeBox || r.box, r.clip) : r.shapeBox || r.box;
      const w = box[2] - box[0], h = box[3] - box[1];
      if (w > 0 && h > 0) bands.push({ box, thick: Math.min(w, h), horizontal: w >= h, path: r.path });
    }
  }
  if (!bands.length) return [];
  const near = bandIndex(bands);
  const hidden = new Set();
  for (const g of list) {
    if (g.space) continue;
    const over = near(g.box, (b) => overlaps(b.box, g.box) && (!b.path || (pathCoverage(g.box, b.path) ?? 0) > 0.5));
    if (over.length && bandCovers(g, p.runs[g.run], over)) hidden.add(g);
  }
  return list.filter((g, i) => hidden.has(g) || (g.space && hidden.has(list[i - 1]) && hidden.has(list[i + 1])));
}

// The glyphs of list that a stamp or text box hides by what it draws, when
// that is not one dark fill over most of it: a white box or picture used to
// blank out a name, a black picture, or several black bars. { list, lum }, or
// null. An opaque box or picture counts over more than half of a letter, as on
// the page, and must be thick for the font, so rules and underlines do not. A
// black box must be at least as wide as it is tall (the stroke of a drawn
// letter often is not) or COLUMN times the font size, as a bar down a column
// of names is, and a white shape that is no rectangle must span most of the
// annotation. Over text that runs up or down the page a tall black box counts
// too. Words the annotation prints again are in view.
const COLUMN = 2;
function pastedOver(p, a, rect, list, fillSeen) {
  const covers = [], unread = [];
  const white = (r) => r.lum > LIGHT && isGrey(r.rgb);
  if (!fillSeen) return null;
  const sideways = (g) => !!p.runs[g.run] && runsUp(p.runs[g.run]);
  const hides = (c, g) => {
    const size = p.runs[g.run]?.size || 0;
    return (!c.tall || sideways(g) || c.box[2] - c.box[0] >= COLUMN * size) && c.thick >= STROKE_FONT * size && coverage(g.box, c.box) > 0.5 && (!c.path || (pathCoverage(g.box, c.path) ?? 0) > 0.5);
  };
  // Only what lies over the text, so that a box elsewhere in the annotation
  // does not stand in for a picture that could not be read.
  const letters = bandIndex(list);
  const add = (box, lum, path = null, tall = false) => {
    const c = { box, lum, path, tall, thick: Math.min(box[2] - box[0], box[3] - box[1]) };
    if (letters(box, (g) => hides(c, g)).length) covers.push(c);
  };
  for (const from of [p.rects, p.shapes]) {
    for (const r of from) {
      if (r.annot !== a.id || !r.opaque || r.ocHidden || r.blend || (r.lum >= DARK && !white(r))) continue;
      const box = r.clip ? intersect(r.shapeBox || r.box, r.clip) : r.shapeBox || r.box;
      const w = box[2] - box[0], h = box[3] - box[1];
      if (!(w > 0 && h > 0) || (from === p.shapes && (!r.path || r.lum < DARK || coverage(rect, box) <= 0.5))) continue;
      add(box, r.lum, r.path, r.lum < DARK && w < h);
    }
  }
  for (const im of p.images) {
    if (im.annot !== a.id || !im.cover || im.ocHidden || im.smask || !(im.alpha >= 0.99) || im.pixels?.transparent) continue;
    if (!im.pixels) unread.push({ box: im.box, path: im.path, thick: Math.min(im.box[2] - im.box[0], im.box[3] - im.box[1]) });
    else if (im.pixels.dark || im.pixels.white) add(im.box, im.pixels.dark ? 0 : 1, im.path);
  }
  for (const b of blockBars(p, a.id)) if (b.lum < DARK) add(b.box, b.lum);
  // With nothing else over the text, a picture that could not be read.
  const unsure = !covers.length && unread.length > 0;
  if (unsure) covers.push(...unread.map((c) => ({ ...c, lum: 1 })));
  if (!covers.length) return null;
  const near = bandIndex(covers);
  let lum = 1;
  const under = list.filter((g) => {
    const c = near(g.box).find((c) => hides(c, g));
    if (c) lum = Math.min(lum, c.lum);
    return !!c;
  });
  const words = squash(textOf(under, p.runs));
  if (!words) return null;
  const shown = p.runs.filter((r) => r.annot === a.id && !r.ocHidden && r.mode % 4 !== 3 && r.alpha > 0 && (lum < DARK ? r.lum >= DARK : r.lum <= LIGHT));
  return squash(shown.map((r) => r.str).join('')).includes(words) ? null : { list: under, lum, unread: unsure };
}

// One box for each run of text the glyphs of list belong to.
function runBoxes(list) {
  const byRun = new Map();
  for (const g of list) byRun.set(g.run, union(byRun.get(g.run), g.box));
  return [...byRun.values()].map(round2);
}

function checkUnapplied(p, out) {
  for (const a of p.annotations) {
    if (!a.rect || (a.annotationFlags & 2) !== 0) continue; // hidden annotations cover nothing
    const rect = [Math.min(a.rect[0], a.rect[2]), Math.min(a.rect[1], a.rect[3]), Math.max(a.rect[0], a.rect[2]), Math.max(a.rect[1], a.rect[3])];
    if (a.subtype === 'Redact') {
      const boxes = quadBoxes(a);
      const list = glyphsUnder(p, boxes);
      const chars = list.filter((g) => !g.space).length;
      const hasText = chars > 0;
      if (!hasText && cutOut(p, boxes)) continue;
      out.push(
        hasText
          ? {
              check: 'unapplied',
              severity: 'leak',
              page: p.n,
              rect: round2(rect),
              title: `Redaction marked but not applied on page ${p.n}`,
              detail: `This area is marked for redaction, but the mark was never applied. The ${plural(chars, 'character')} underneath ${chars === 1 ? 'is' : 'are'} still in the file, and many viewers show ${chars === 1 ? 'it' : 'them'}.`,
              fix: "Apply the redactions (in Acrobat: Redact > Apply), then save as a new file and check again.",
              recovered: textOf(list, p.runs),
            }
          : {
              check: 'unapplied',
              severity: 'warn',
              page: p.n,
              rect: round2(rect),
              title: `Redaction mark over no text on page ${p.n}`,
              detail: "A redaction mark is still in the file here, but no text was found under it. Some tools apply marks and keep them (macOS PDFKit did in our tests), others leave them unapplied. blackbar does not read drawings or image pixels under a mark, so if it was meant to remove an image or drawing, check that part.",
              fix: "Look at this area with the mark hidden or deleted. If anything you meant to remove is still there, apply the redactions (in Acrobat: Redact > Apply), then save as a new file and check again.",
            },
      );
      continue;
    }
    // A form field (a button or text box) whose own appearance paints a
    // dark fill over most of its /Rect is a cover too, as a black Square is.
    // Only by its drawn fill, never by colour alone: a field's /MK colours
    // are not always what a reader draws.
    const field = a.subtype === 'Widget';
    const lineMark = LINE_MARKS.has(a.subtype);
    if (!COVER_TYPES.has(a.subtype) && !field && !lineMark) continue;
    // An annotation in a layer that is switched off (/OC) is not drawn, so it
    // hides nothing: the text under it shows. pdf.js wraps its appearance in
    // the layer, so everything it draws is marked hidden.
    const own = (x) => x.annot === a.id;
    const drawnParts = [p.rects, p.shapes, p.strokes || [], p.images, p.runs].flatMap((l) => l.filter(own));
    if (drawnParts.length && drawnParts.every((x) => x.ocHidden)) continue;
    // One that draws nothing is told by its raw /OC (see annotLayer).
    if (!drawnParts.length && a.rawOcHidden) continue;
    const col = annotationColour(a);
    // The annotation's own /CA (and /ca for fills) applies to everything its
    // appearance paints: a 30% yellow Square is a see-through highlight box.
    // pdf.js leaves it out when it draws the file's own appearance.
    const fillSeen = (a.rawCa ?? a.rawCA ?? 1) >= 0.99;
    const strokeSeen = (a.rawCA ?? 1) >= 0.99;
    // A fill with a dark pattern or gradient counts on the page's rules for
    // one (see checkUnderBox): opaque, painting every point, every colour dark.
    const patternDark = (r) => typeof r.shadeLum === 'number' && r.shadeLum < DARK && r.fillAlpha >= 0.99 && !blendShows(r);
    // A fill counts by the box it is drawn over, but paints only the part
    // of that box its clip's box shows, as on the page: it covers the text
    // that part hides. A dark band clipped to the top of the box leaves the
    // name under the rest in view, and one clipped to the name's line hides
    // it however tall the box is. That part is read as a band on a stroke's
    // rules (see bandCovers): it must be thick for the font and lie over
    // most of a glyph's height, alone or with the other clipped parts, so a
    // clip over a strip through the middle of the line, as thin as a
    // strike-through, hides nothing. The clip is widened by half a point for
    // rounding (see clipShown); a clip with no area shows nothing.
    let underList = null;
    const under = () => (underList ??= glyphsUnder(p, [rect]));
    const shownPart = (r) => {
      const c = clipShown(r.clip);
      const v = c && intersect(r.box, c);
      if (!v || !(v[2] > v[0] && v[3] > v[1])) return null;
      const w = v[2] - v[0], h = v[3] - v[1];
      return { box: v, thick: Math.min(w, h), horizontal: w >= h, fill: r };
    };
    // The clipped fills of rs that hide glyph g, or null.
    const hides = (g, rs) => {
      const parts = rs.map(shownPart).filter(Boolean);
      const hit = parts.length && p.runs[g.run] ? bandCovers(g, p.runs[g.run], parts) : null;
      return hit ? hit.map((b) => b.fill) : null;
    };
    // The fill that covers text: one drawn without a clip, else the first
    // clipped one whose shown part, alone or with the others, hides a glyph.
    const coverOf = (rs) => {
      const whole = rs.find((r) => !r.clip);
      if (whole || !rs.length) return whole || null;
      for (const g of under()) {
        const hit = !g.space && hides(g, rs);
        if (hit) return hit[0];
      }
      return null;
    };
    const fillsDark = (r) => fillSeen && r.annot === a.id && ((r.opaque && r.lum < DARK) || patternDark(r)) && coverage(rect, r.box) > 0.5;
    const darkFills = lineMark ? [] : [...p.rects.filter(fillsDark), ...p.shapes.filter(fillsDark)];
    const darkFill = coverOf(darkFills);
    const drawnDark = !!darkFill;
    // A watermark counts only by the dark fill it draws too: its /C, when it
    // has one, says nothing about the grey "DRAFT" its appearance prints.
    if ((field || a.subtype === 'Watermark') && !drawnDark) continue;
    // A Square, Circle or Polygon whose appearance paints an opaque fill of
    // any tone over the text hides it, as a filled box of that tone on the
    // page does (a white box with a black frame).
    const fills = (r) => fillSeen && r.annot === a.id && r.opaque && !blendShows(r) && coverage(rect, r.box) > 0.5;
    const drawnFills = !drawnDark && OUTLINED.has(a.subtype) ? [...p.rects.filter(fills), ...p.shapes.filter(fills)] : [];
    const drawnFill = coverOf(drawnFills);
    // The fill's own outline when it has one (an ellipse, a cloud): only
    // glyphs more than half inside it are under the fill, not those in the
    // empty corners of the /Rect.
    const fillPath = (darkFill || drawnFill)?.path;
    // By colour alone, only near black: pure blue is dark by luminance, but a
    // blue pen line is not a black box. For a Square, Circle or Polygon the
    // colour is the outline's (the fill is /IC): only a dark fill in its
    // appearance counts here, so a thin black frame around a word is not a
    // cover (a border thick enough to hide glyphs is handled by bandHides).
    // Its own /CA applies here too: a black Ink pen at 30% is see-through.
    const colourSeen = a.subtype === 'Ink' ? strokeSeen : fillSeen;
    const dark =
      drawnDark ||
      !!drawnFill ||
      (!OUTLINED.has(a.subtype) && !LINES.has(a.subtype) && !lineMark && colourSeen && col && luminance(col) < DARK && Math.max(...col) < 0.35);
    // An outline with no dark fill, or a line, still hides what lies under a
    // stroke band thick enough: only the glyphs under the band count.
    const band = !dark && (OUTLINED.has(a.subtype) || LINES.has(a.subtype));
    // A line mark, or a highlight that is not black by its colour or by one
    // fill over most of its /Rect, still hides the words it paints over in
    // solid black, line by line.
    const painted = lineMark || (!dark && a.subtype === 'Highlight');
    const pasted = !dark && (a.subtype === 'FreeText' || a.subtype === 'Stamp') ? pastedOver(p, a, rect, under(), fillSeen) : null;
    if (!dark && !band && !painted && !pasted) continue;
    let marks = {};
    let list = under();
    if (pasted?.unread) {
      const n = plural(pasted.list.filter((g) => !g.space).length, 'character');
      out.push({
        check: 'unapplied',
        severity: 'warn',
        page: p.n,
        rect: round2(rect),
        rects: runBoxes(pasted.list),
        title: `Unread picture in an annotation over text on page ${p.n}`,
        detail: `A stamp or text box draws a picture over ${n} of the page. The picture's pixels could not be read, so blackbar cannot tell whether it hides them. Either way, the text is still in the file. ${IN_FILE}`,
        fix: "Look at that spot on the page. If the picture hides something, delete the annotation and redact the text with a tool that removes it, such as Acrobat's Redact > Apply, then save as a new file.",
        recovered: textOf(pasted.list, p.runs),
      });
      continue;
    }
    if (pasted) {
      list = pasted.list;
      marks = { rects: runBoxes(list) };
    }
    if (painted) {
      list = paintHides(p, a, list, fillSeen, strokeSeen);
      marks = { rects: runBoxes(list) };
    }
    // Fills that are all clipped cover only the text their shown parts hide.
    const covering = drawnDark ? darkFills : drawnFill ? drawnFills : [];
    if (covering.length && covering.every((r) => r.clip)) list = list.filter((g) => hides(g, covering));
    if (fillPath) list = list.filter((g) => (pathCoverage(g.box, fillPath) ?? 1) > 0.5);
    if (!list.some((g) => !g.space)) continue;
    let bandLum = null;
    if (band) {
      const drawn = a.hasAppearance
        ? (p.strokes || []).filter((s) => s.annot === a.id).map((s) => (strokeSeen ? s : { ...s, opaque: false }))
        : [];
      const hidden = bandHides(a, rect, list, drawn);
      if (!hidden?.size) continue;
      bandLum = hidden.lum ?? null;
      // Keep the hidden glyphs and the spaces between two of them.
      list = list.filter((g, i) => hidden.has(g) || (g.space && hidden.has(list[i - 1]) && hidden.has(list[i + 1])));
      // The /Rect spans the whole frame: outline the hidden text instead, one
      // box for each run of text.
      marks = { rects: runBoxes(list) };
    }
    if (a.subtype === 'Ink' && !drawnDark) {
      // Black by colour alone: only strokes thick or dense enough to hide
      // the glyphs count. Report the stretch from the first to the last
      // hidden glyph, spaces between them included.
      const hidden = inkHides(a, list);
      if (hidden) {
        const first = list.findIndex((g) => hidden.has(g));
        if (first < 0) continue;
        const last = list.findLastIndex((g) => hidden.has(g));
        list = list.slice(first, last + 1);
      }
    }
    const chars = list.filter((g) => !g.space).length;
    const kind = field ? 'form field' : a.subtype === 'Square' ? 'square' : a.subtype === 'Highlight' ? 'highlight' : a.subtype === 'Ink' ? 'ink drawing' : a.subtype === 'FreeText' ? 'text box' : lineMark ? MARKUP_NOTES.get(a.subtype) : a.subtype.toLowerCase();
    out.push({
      check: 'unapplied',
      severity: 'leak',
      page: p.n,
      rect: round2(rect),
      ...marks,
      title: `${drawnFill || pasted || bandLum != null ? colourWord(drawnFill ? drawnFill.lum : pasted ? pasted.lum : bandLum).replace(/^./, (c) => c.toUpperCase()) : 'Black'} ${kind}${field ? '' : ' annotation'} over text on page ${p.n}`,
      detail: field
        ? `A form field with a dark background sits on top of the page, but the ${plural(chars, 'character')} underneath ${chars === 1 ? 'is' : 'are'} untouched. Anyone can delete the field, open the file in a viewer that does not draw form fields, or copy the text through it.`
        : `An annotation sits on top of the page, but the ${plural(chars, 'character')} underneath ${chars === 1 ? 'is' : 'are'} untouched. Anyone can hide or delete the annotation, or copy the text through it.`,
      fix: field
        ? "Delete the form field and redact the text with a tool that removes it, such as Acrobat's Redact > Apply, then save as a new file."
        : "Delete the annotation and redact the text with a tool that removes it, such as Acrobat's Redact > Apply, then save as a new file.",
      recovered: textOf(list, p.runs),
    });
  }
}

// ---------------------------------------------------------------- check: hidden text

// A fill that leaves the page visibly coloured where it is drawn: a gradient,
// or a solid colour that, blended over white at its opacity, is not near white
// (a 50% black box is mid grey, so white text on it can be read).
function paintsColour(r) {
  if (r.pattern) return true;
  if (r.opaque) return r.lum <= LIGHT;
  if (!(r.alpha > 0)) return false;
  return r.alpha * r.lum + (1 - r.alpha) <= LIGHT;
}

// Whether run lies, around (x, y), on thin coloured lines laid side by side
// (a gradient that a design tool flattened into lines of one colour each):
// two or more of them that together paint at least half of a square one type
// size wide. A rule through or under the letters, ruled paper and a grid
// paint far less. keep(line): whether a line counts. The last LINES_NEAR of
// them are looked at, and up to LINES_WORK lines per page in all.
const LINES_NEAR = 200;
const LINES_WORK = 1e7;
function onLines(p, run, x, y, keep) {
  if (!p.lines?.length || p.linesDone > LINES_WORK) return false;
  p.nearLines ??= bandIndex(p.lines);
  p.linesDone ??= 0;
  const h = run.size / 2;
  const box = [x - h, y - h, x + h, y + h];
  const near = p.nearLines(box, (l) => (p.linesDone++, overlaps(l.box, box) && paintsColour(l) && keep(l))).slice(-LINES_NEAR);
  p.linesDone += near.length * SAMPLES;
  if (near.length < 2) return false;
  const hit = new Set();
  let n = 0;
  for (let i = 0; i < SAMPLES; i++) {
    for (let j = 0; j < SAMPLES; j++) {
      const at = [x - h + (2 * h * (i + 0.5)) / SAMPLES, y - h + (2 * h * (j + 0.5)) / SAMPLES];
      const l = near.find((b) => (!b.clip || contains(b.clip, ...at)) && inBand(b, ...at));
      if (l) n++, hit.add(l);
    }
  }
  return hit.size >= 2 && n >= 0.5 * SAMPLES * SAMPLES;
}

// Lines of text a reader sees on page p: shown, readable, on the page and
// inside their clip. Used to tell pagination overflow from hidden text.
function shownLines(p) {
  if (p.shown) return p.shown;
  p.shown = new Set();
  for (const run of p.runs) {
    const text = clean(run.str);
    const mode = run.mode % 8;
    if (!text || run.ocHidden || run.annot || mode === 3 || mode === 7 || !(run.alpha > 0) || run.size < 2) continue;
    const gl = run.glyphs.map((i) => p.glyphs[i]).filter((g) => !g.space);
    const clip = run.clip && [run.clip[0] - 0.5, run.clip[1] - 0.5, run.clip[2] + 0.5, run.clip[3] + 0.5];
    if (gl.every((g) => overlaps(g.box, p.view) && (!clip || overlaps(g.box, clip)))) p.shown.add(text);
  }
  return p.shown;
}

// Text under 2 pt is too small to read. An icon-sized page (shorter side
// under an inch, such as a 130 x 32 pt device picture) is shown enlarged,
// so the limit shrinks with it.
const iconPage = (view) => Math.min(view[2] - view[0], view[3] - view[1]) < 72;
const tinySize = (view) => 2 * Math.min(1, Math.min(view[2] - view[0], view[3] - view[1]) / 72);
// A trademark sign set in tiny type on a logo holds nothing to recover.
const TRADEMARK = /^(?:TM|SM|MR|MD|MC|®|™|℠|©)$/;

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

// The area a clip's box shows, widened by half a point for rounding at its
// edges, or null for a clip with no area (a rectangle 0 points high or
// wide, or two clips that do not meet), which shows nothing at all: half a
// point either side of a line through the text would show every letter.
const clipShown = ([x0, y0, x1, y1]) => (x1 > x0 && y1 > y0 ? [x0 - 0.5, y0 - 0.5, x1 + 0.5, y1 + 0.5] : null);

// The text runs a visible stamp, text box or other annotation draws in its
// appearance so that they do not show, each with how: 'white' (or near
// white), 'invisible' (render mode 3, or at opacity 0) or 'tiny'. Judged with
// more care than the page's own text, since a stamp or text box is laid over
// whatever is there:
// - white text counts only when its middle and both ends lie on nothing
//   coloured, drawn by the page, by this annotation or by one before it. A
//   form field counts as drawn first wherever it comes, an annotation with
//   no appearance of its own as coloured (viewers make one up), and so does
//   a text box's own background colour (/C). A coloured fill under a soft
//   mask counts too, since how much of it shows is not read;
// - tiny text counts only when it is set that small, not when the whole
//   appearance (a seal with small print), or a form drawn in it, is scaled
//   down;
// - invisible text over an image is left out, as it may be its OCR text, and
//   so is invisible text under letters the annotation draws as shapes;
// - words the annotation also draws so that they show are left out: a white
//   halo or shadow behind them, or a second copy.
// Left out too: form fields and redaction marks, which have checks of their
// own, and letters drawn in a pattern, a blend mode or a Type3 font's own
// colour, which are taken to show.
function unseenInAnnots(p, underGlyphs) {
  const how = new Map();
  if (p.tooBusy) return how; // what lies under the annotations was not read
  const byAnnot = new Map();
  for (const run of p.runs) {
    if (!run.annot || run.ocHidden || !clean(run.str)) continue;
    if (!byAnnot.has(run.annot)) byAnnot.set(run.annot, []);
    byAnnot.get(run.annot).push(run);
  }
  if (!byAnnot.size) return how;
  const annots = new Map((p.annotations || []).map((a) => [a.id, a]));
  const isField = (id) => annots.get(id)?.subtype === 'Widget';
  let near = null;
  const index = () =>
    (near ??= [
      p.rects, p.shapes, p.strokes || [],
      p.annotations.filter((b) => b.rect && b.subtype !== 'Link' && b.subtype !== 'Popup' && !b.hasAppearance).map((b) => ({ box: normRect(b.rect), id: b.id })),
    ].map((list) => bandIndex(list)));
  const outlined = (run) => {
    const on = (o) => o.annot === run.annot && !o.ocHidden && contains(run.box, ...center(o.box));
    return index()[0](run.box, on).length + index()[1](run.box, on).length >= Math.min(3, squash(run.str).length);
  };
  const onColour = (run, x, y) => {
    index();
    const first = (o) => (o.idx < run.idx || isField(o.annot)) && !o.ocHidden;
    const at = [x, y, x, y];
    const fill = (o) => first(o) && (paintsColour(o) || (o.masked && o.lum <= LIGHT)) && contains(o.box, x, y);
    return (
      near[0](at, fill).length > 0 || near[1](at, fill).length > 0 || near[2](at, (o) => fill(o) && paints(o, x, y)).length > 0 ||
      p.images.some((im) => first(im) && !im.whiteUnder?.runs.has(run.idx) && (!im.paint || paintsColour(im.paint)) && paints(im, x, y)) ||
      near[3](at, (b) => b.id !== run.annot && contains(b.box, x, y)).length > 0 ||
      onLines(p, run, x, y, first)
    );
  };
  for (const [id, runs] of byAnnot) {
    const a = annots.get(id);
    if (!a || a.subtype === 'Widget' || a.subtype === 'Redact') continue;
    const bg = a.subtype === 'FreeText' && annotationColour(a);
    const onBg = !!bg && luminance(bg) <= LIGHT;
    const found = [];
    let shown = '';
    for (const run of runs) {
      const gl = run.glyphs.map((i) => p.glyphs[i]).filter((g) => !g.space);
      const mode = run.mode % 8;
      const fills = mode === 0 || mode === 2 || mode === 4 || mode === 6;
      const strokes = mode === 1 || mode === 2 || mode === 5 || mode === 6;
      const own = run.blend || run.fillPattern || (strokes && run.strokePattern) || gl.some((g) => g.ownLum != null);
      const fillShows = fills && run.alpha > 0 && run.lum <= LIGHT;
      const strokeShows = strokes && run.strokeAlpha > 0 && !!run.strokeRgb && luminance(run.strokeRgb) <= LIGHT;
      let cat = null;
      if (gl.length && !own && !run.glyphs.every((i) => underGlyphs.has(i) || p.glyphs[i].space)) {
        const points = [run, gl[0], gl[gl.length - 1]].map((x) => center(x.box));
        if (!fillShows && !strokeShows) {
          const white = (fills && run.alpha > 0) || (strokes && run.strokeAlpha > 0);
          if (white) cat = !onBg && !points.some(([x, y]) => onColour(run, x, y)) ? 'white' : null;
          else cat = p.images.some((im) => contains(im.box, ...points[0])) || outlined(run) ? null : 'invisible';
        }
        const size = Math.min(run.size, run.tall ?? Infinity);
        if (!cat && size < tinySize(p.view) && size < 2 * run.annotScale) cat = 'tiny';
      }
      if (cat && LETTER_OR_DIGIT.test(run.str) && !TRADEMARK.test(clean(run.str))) found.push([run, cat]);
      else shown += squash(run.str);
    }
    const all = found.map(([run]) => squash(run.str)).join('');
    if (!all || shown.includes(all)) continue;
    for (const [run, cat] of found) {
      const s = squash(run.str);
      if (s.length < 3 || !shown.includes(s)) how.set(run, cat);
    }
    // A text box's comment is the words it draws: reported here, it is not
    // reported again under Text outside the page.
    const note = a.subtype === 'FreeText' ? annotText(a)?.text : null;
    if (note && squash(note) === all) (p.unseenNotes ??= []).push(note);
  }
  return how;
}

function checkHidden(p, out, underGlyphs, neighbours = []) {
  // Paginating printers (AppKit's text system, for one) draw a whole block on
  // every page it touches and clip it to the page: the lines past the edge
  // are the ones shown on the page before or after. Not hidden.
  const overflow = (run) => {
    const text = clean(run.str);
    return neighbours.some((q) => shownLines(q).has(text));
  };
  // A line too long for its page (TeX's overfull line: an unbreakable link
  // or name) runs off the right edge of a page that was never cropped. The
  // part past the edge belongs to a line that starts on the page, through
  // the runs set flush against each other on that line. Not hidden.
  const [vx0, vy0, vx1, vy1] = p.view;
  const overfull = (run, offPage) => {
    if (p.shownWhole !== true || !offPage.every((g) => g.box[0] >= vx1 && g.box[1] < vy1 && g.box[3] > vy0)) return false;
    // Its letters stay together. A jump of more than two type sizes between
    // one letter and the next (a big TJ step, wide character spacing) moves
    // the words after it off the page on purpose.
    const gl = run.glyphs.map((i) => p.glyphs[i]);
    for (let k = 1; k < gl.length; k++) if (gl[k].box[0] - gl[k - 1].box[2] > 2 * run.size) return false;
    let cur = run;
    for (let steps = 0; steps < 32; steps++) {
      if (cur.box[0] >= vx0 && cur.box[0] < vx1) return true;
      const [y0, y1] = [cur.box[1], cur.box[3]];
      const gap = 0.5 * cur.size;
      cur = p.runs.find((r) => r !== cur && !r.annot && r.box[0] < cur.box[0] && r.box[2] >= cur.box[0] - gap &&
        Math.min(r.box[3], y1) - Math.max(r.box[1], y0) > 0.5 * Math.min(r.box[3] - r.box[1], y1 - y0));
      if (!cur) return false;
    }
    return false;
  };
  // Letters drawn on top of each other (CSS letter-spacing or RTF condensed
  // spacing far below zero, or kerning that pulls each letter back over the
  // last) or squashed sideways to a sliver (transform: scaleX): in the file,
  // a smudge on the page. Looks at 4 letters in a row (spaces left out): they
  // span less than half their own widths, or under a quarter of the type size
  // all together. Glyphs with no known width are skipped.
  const squeezed = (run) => {
    const ids = run.glyphs.filter((i) => !p.glyphs[i].space && !underGlyphs.has(i));
    // Horizontal scaling of 0 (0 Tz) gives every glyph no width at all, so
    // the widths below can't be compared: a line of 3 or more letters drawn
    // that way is squeezed whole.
    // A matrix with no width along the line (0 0 0 12 Tm, or a cm that
    // scales x to 0) does the same.
    if ((run.hs === 0 || run.xs === 0) && run.m && ids.filter((i) => LETTER_OR_DIGIT.test(p.glyphs[i].ch)).length >= 3) {
      return run.glyphs.filter((i) => !underGlyphs.has(i)).map((i) => p.glyphs[i]);
    }
    if (!run.xs) return [];
    const K = 4;
    let first = -1, last = -1;
    const gs = ids.map((i) => p.glyphs[i]);
    const letter = gs.map((g) => LETTER_OR_DIGIT.test(g.ch));
    for (let s = 0; s + K <= ids.length; s++) {
      let ok = true, letters = 0, ink = 0, hi = -Infinity, lo = Infinity;
      for (let k = s; k < s + K; k++) {
        const g = gs[k];
        if (!(g.tw > 0)) {
          ok = false;
          break;
        }
        if (letter[k]) letters++;
        ink += g.tw;
        hi = Math.max(hi, g.tx + g.tw);
        lo = Math.min(lo, g.tx);
      }
      if (!ok || letters < 3) continue;
      const span = hi - lo;
      if (span < 0.5 * ink || span * run.xs < 0.25 * run.size) {
        if (first < 0) first = ids[s];
        last = ids[s + K - 1];
      }
    }
    return first < 0 ? [] : run.glyphs.filter((i) => i >= first && i <= last).map((i) => p.glyphs[i]);
  };
  const groups = new Map(); // category -> { runs, box }
  let scanned = false; // OCR over a scan whose pixels were read, with no black or grey bars found
  let bigArea = false; // ...one of them with a black or grey area too large for a bar, which was not checked
  let someBars = false; // ...and one with such an area and bars, whose other lines were checked
  let darkScan = false; // OCR over a scan too dark to look for bars in
  let overPage = false; // some OCR text sits over a page-sized image (a scan), not only over a logo or photo
  let nearRects = null, nearShapes = null, nearStrokes = null; // built on first use
  // A thick stroked line painted before run under (x, y): a title bar drawn
  // as one wide line, a road or arrow in a diagram, the band of a thick
  // frame, or a block of thin lines laid edge to edge. Only where its bands
  // lie, so text beside the line or past its end is not on it.
  const onStroke = (run, x, y) => {
    nearStrokes ??= bandIndex(p.strokes || []);
    return nearStrokes([x, y, x, y], (s) => s.idx < run.idx && !s.annot && !s.ocHidden && paintsColour(s) && contains(s.box, x, y) && paints(s, x, y)).length > 0 ||
      onLines(p, run, x, y, (l) => l.idx < run.idx && !l.annot && !l.ocHidden);
  };
  const add = (cat, run, glyphList = null) => {
    if (!groups.has(cat)) groups.set(cat, { lines: [], box: null, fields: new Set() });
    const gr = groups.get(cat);
    const text = glyphList ? textOf(glyphList, p.runs) : clean(logicalOrder(run.words ?? run.str));
    if (!text) return;
    gr.lines.push(text);
    // A field's value can be drawn in several lines: count the fields.
    if (cat === 'field') gr.fields.add(run.annot);
    const box = glyphList ? glyphList.reduce((b, g) => union(b, g.box), null) : run.box;
    if (overlaps(box, p.view)) gr.box = union(gr.box, intersect(box, p.view));
  };

  // Text fields and list and combo boxes by annotation id, for the value
  // drawn in their appearance.
  const fields = new Map((p.annotations || []).filter((a) => (a.fieldType === 'Tx' || a.fieldType === 'Ch') && a.id).map((a) => [a.id, a]));
  const unseen = unseenInAnnots(p, underGlyphs);
  for (const run of p.runs) {
    if (run.annot && fields.has(run.annot) && clean(run.str) && !run.ocHidden) {
      // A field's value drawn white (or near white) with nothing coloured
      // under it, in its own appearance or on the page beneath, and no dark
      // /MK /BG for a viewer to redraw it on: the value can't be seen.
      const bg = fields.get(run.annot).backgroundColor;
      const darkBg = bg?.length === 3 && luminance([bg[0] / 255, bg[1] / 255, bg[2] / 255]) <= LIGHT;
      const [cx, cy] = center(run.box);
      const own = (r) => r.idx < run.idx && (!r.annot || r.annot === run.annot) && !r.ocHidden && contains(r.box, cx, cy);
      const coloured =
        darkBg ||
        p.rects.some((r) => own(r) && paintsColour(r)) ||
        p.shapes.some((r) => own(r) && paintsColour(r)) ||
        p.images.some((im) => own(im) && !im.whiteUnder?.runs.has(run.idx) && (!im.paint || paintsColour(im.paint)));
      if (run.noInk || ([0, 2, 4, 6].includes(run.mode % 8) && run.lum > LIGHT && run.alpha > 0 && !coloured)) add('field', run);
      continue;
    }
    if (run.annot) {
      // A visible annotation's appearance is clipped to its /Rect (its /BBox
      // mapped onto the page): words drawn wholly outside it never show. Not
      // form fields, whose value can scroll, and not words the annotation
      // keeps as its own comment, which a viewer shows in its pop-up.
      const mode = run.mode % 8;
      const cat = unseen.get(run);
      if (cat) {
        add(cat, run);
        continue;
      }
      if (!run.annotRect || run.ocHidden || !clean(run.str) || mode === 3 || mode === 7 || !(run.alpha > 0 || run.strokeAlpha > 0)) continue;
      const a = (p.annotations || []).find((x) => x.id === run.annot);
      if (!a || a.subtype === 'Widget') continue;
      const [x0, y0, x1, y1] = run.clip ? intersect(run.clip, run.annotRect) : run.annotRect;
      const clip = clipShown([x0, y0, x1, y1]);
      const inRects = (b) => !run.clipRects || run.clipRects.some((r) => overlaps(b, [r[0] - 0.5, r[1] - 0.5, r[2] + 0.5, r[3] + 0.5]));
      const cut = run.glyphs.filter((i) => !underGlyphs.has(i) && overlaps(p.glyphs[i].box, p.view) && !(clip && overlaps(p.glyphs[i].box, clip) && inRects(p.glyphs[i].box)));
      if (!cut.some((i) => !p.glyphs[i].space)) continue;
      const own = annotText(a)?.text;
      const words = textOf(cut.map((i) => p.glyphs[i]));
      if (own && own.toLowerCase().includes(words.toLowerCase())) continue;
      add('clipped', run, cut.map((i) => p.glyphs[i]));
      continue;
    }
    if (!clean(run.str)) continue;
    const visibleGlyphs = run.glyphs.map((i) => p.glyphs[i]).filter((g) => !g.space);
    if (!visibleGlyphs.length) continue;
    if (run.ocHidden) {
      add('layer', run);
      continue;
    }
    const mode = run.mode % 8;
    if (mode === 3 || mode === 7) {
      const [cx, cy] = center(run.box);
      const under = p.images.filter((im) => contains(im.box, cx, cy));
      // OCR over a scan with black bars, or grey bars with text under them:
      // the bars were checked (checkScan). A grey fill with no text under
      // it may well be an empty shaded table cell, so the warning stays.
      // A line whose middle, or two letters of it, lie over a black area too
      // large for a bar was not.
      const barred = under.some((im) => im.scan?.bars.some((b, k) => !im.scan.grey[k] || im.scan.hit?.[k]));
      const inArea = (b) => b.bar && (contains(b.box, cx, cy) || run.glyphs.filter((gi) => !p.glyphs[gi].space && contains(b.box, ...center(p.glyphs[gi].box))).length > 1);
      if (barred && !under.some((im) => im.scan?.big.some(inArea))) continue;
      if (barred) someBars = true;
      if (under.some((im) => im.scan?.big.length)) bigArea = true;
      if (under.some((im) => im.scanDark)) darkScan = true;
      if (under.some((im) => im.scan)) scanned = true;
      if (under.some((im) => im.scan || im.pageSized)) overPage = true;
      add(under.length ? 'ocr' : 'invisible', run);
      continue;
    }
    // Already reported as covered by a box: don't double count here.
    if (run.glyphs.every((i) => underGlyphs.has(i) || p.glyphs[i].space)) continue;
    // A Type3 font whose glyph procedures paint nothing: the letters are in
    // the text, but nothing is drawn for them.
    if (visibleGlyphs.every((g) => g.blank)) {
      add('blank', run);
      continue;
    }
    // Text set as a clip (7 Tr) shows only where something is painted
    // through it: a fill over the first word leaves the rest of the line
    // invisible.
    if (run.paintBoxes && !run.paintBoxes.includes(null)) {
      const bare = (gi) => {
        const [x, y] = center(p.glyphs[gi].box);
        return !p.glyphs[gi].space && !underGlyphs.has(gi) && !run.paintBoxes.some((b) => contains(b, x, y));
      };
      const hid = new Set(run.glyphs.filter(bare));
      if (hid.size) {
        // The unpainted letters, with the spaces between neighbouring ones.
        const list = [];
        let last = false;
        run.glyphs.forEach((gi, k) => {
          if (hid.has(gi)) list.push(p.glyphs[gi]), (last = true);
          else if (!p.glyphs[gi].space) last = false;
          else if (last && hid.has(run.glyphs.slice(k + 1).find((j) => !p.glyphs[j].space))) list.push(p.glyphs[gi]);
        });
        add('invisible', run, list);
        if (hid.size === visibleGlyphs.length) continue;
      }
    }
    const fills = mode === 0 || mode === 2 || mode === 4 || mode === 6;
    // Drawn over a fill, shape or image painted before it. Not one in a
    // layer that is switched off (it is not shown), and not an image that is
    // near white where this text sits (whiteUnderText), and not a stencil
    // mask painted in a near-white fill. An image whose pixels could not be
    // read still counts.
    const onColour = () => {
      const [cx, cy] = center(run.box);
      const beneath = (r) => r.idx < run.idx && !r.annot && !r.ocHidden && paintsColour(r) && contains(r.box, cx, cy);
      const at = [cx, cy, cx, cy];
      nearRects ??= bandIndex(p.rects);
      nearShapes ??= bandIndex(p.shapes);
      return (
        nearRects(at, beneath).length > 0 ||
        nearShapes(at, beneath).length > 0 ||
        onStroke(run, cx, cy) ||
        p.images.some(
          (im) =>
            im.idx < run.idx && !im.annot && !im.ocHidden && !im.whiteUnder?.runs.has(run.idx) &&
            (!im.paint || paintsColour(im.paint)) && paints(im, cx, cy),
        )
      );
    };
    // The words of a light line whose every glyph centre is on nothing
    // coloured: whole words of 3 or more letters, so a headline that
    // overhangs its banner by a letter or two, or by a short word, has none.
    // { glyphs, coloured }: coloured if any glyph is on colour.
    const bareWords = () => {
      nearRects ??= bandIndex(p.rects);
      nearShapes ??= bandIndex(p.shapes);
      const bare = (gi) => {
        const [cx, cy] = center(p.glyphs[gi].box);
        const at = [cx, cy, cx, cy];
        const beneath = (r) => r.idx < run.idx && !r.annot && !r.ocHidden && paintsColour(r) && contains(r.box, cx, cy);
        return !(
          nearRects(at, beneath).length ||
          nearShapes(at, beneath).length ||
          onStroke(run, cx, cy) ||
          p.images.some(
            (im) =>
              im.idx < run.idx && !im.annot && !im.ocHidden && !im.whiteUnder?.glyphs.has(gi) &&
              (!im.paint || paintsColour(im.paint)) && paints(im, cx, cy),
          )
        );
      };
      const glyphs = [];
      let word = [], coloured = false;
      const flush = () => {
        const isBare = word.map(bare);
        if (isBare.some((b) => !b)) coloured = true;
        const letters = word.filter((gi) => LETTER_OR_DIGIT.test(p.glyphs[gi].ch)).length;
        if (letters >= 3 && isBare.every(Boolean) && word.some((gi) => !underGlyphs.has(gi))) word.forEach((gi) => hid.add(gi));
        word = [];
      };
      const hid = new Set();
      for (const gi of run.glyphs) {
        if (p.glyphs[gi].space) flush();
        else word.push(gi);
      }
      flush();
      // The hidden words, with the spaces between neighbouring ones.
      let last = false;
      run.glyphs.forEach((gi, k) => {
        if (hid.has(gi)) glyphs.push(p.glyphs[gi]), (last = true);
        else if (!p.glyphs[gi].space) last = false;
        else if (last && hid.has(run.glyphs.slice(k + 1).find((j) => !p.glyphs[j].space))) glyphs.push(p.glyphs[gi]);
      });
      return { glyphs, coloured };
    };
    // What shows of the letters on white paper: their fill (modes 0, 2, 4,
    // 6) and their outline (modes 1, 2, 5, 6), each blended at its opacity.
    // A blend mode changes what shows: black in Screen leaves white paper
    // white, white in Difference prints black (onPaper).
    const strokes = mode === 1 || mode === 2 || mode === 5 || mode === 6;
    const blend = run.isolated ? null : run.blend;
    const shows = (lum, alpha) => alpha > 0 && alpha * onPaper(lum, blend) + (1 - alpha) <= LIGHT;
    // Letters filled or outlined with a gradient or pattern show in its
    // darkest colour; when its colours can't be read, they are taken to show.
    const patternShows = (pat) => pat.alpha > 0 && (pat.lum == null || shows(pat.lum, pat.alpha));
    const fillPat = fills ? run.fillPattern : null;
    const strokePat = strokes && !run.strokeRgb ? run.strokePattern : null;
    // Type3 glyphs that paint themselves in their own colour: the text
    // colour does not reach them, but its opacity and blend mode do. They
    // can still be tiny, squeezed, clipped or off the page.
    const own = fills && visibleGlyphs.every((g) => g.ownLum != null);
    const ownLum = own ? Math.max(...visibleGlyphs.map((g) => g.ownLum)) : null;
    const fillShows = fills && (own ? shows(ownLum, run.alpha) : fillPat ? patternShows(fillPat) : shows(run.lum, run.alpha));
    const strokeShows = strokes && (strokePat ? patternShows(strokePat) : !!run.strokeRgb && shows(luminance(run.strokeRgb), run.strokeAlpha));
    const tone = fills ? (own ? ownLum : fillPat ? fillPat.lum ?? 0 : run.lum) : strokePat ? strokePat.lum ?? 0 : run.strokeRgb ? luminance(run.strokeRgb) : 1;
    const alpha = fills ? (fillPat && !own ? fillPat.alpha : run.alpha) : strokePat ? strokePat.alpha : run.strokeAlpha;
    const light = !fillShows && !strokeShows;
    // Light letters that would show on a dark backdrop (not faint ones).
    const white = tone > LIGHT && alpha > 0;
    if (light && !onColour()) {
      // A white symbol on an icon-sized page (a check mark or a star drawn
      // white to be laid on a coloured badge) holds nothing to recover.
      if (alpha > 0 && iconPage(p.view) && !/[\p{L}\p{N}]/u.test(run.str)) continue;
      // Part of the line on colour (the dark part of a photo, a dark box):
      // only the words off it are hidden.
      const part = white ? bareWords() : null;
      if (part?.coloured) {
        if (part.glyphs.length) add('white', run, part.glyphs);
      } else add(white ? 'white' : 'invisible', run);
      continue;
    }
    // On colour where the line's centre is, but words further along run off
    // it, onto white pixels or bare page.
    if (light && white && !iconPage(p.view)) {
      const part = bareWords();
      if (part.glyphs.length) {
        add('white', run, part.glyphs);
        continue;
      }
    }
    // On an icon-sized page, tiny text over a painted area is part of the
    // picture, such as the display of a device drawn on it.
    // Measured across the baseline, so text slanted flat counts too.
    if (Math.min(run.size, run.tall ?? Infinity) < tinySize(p.view) && !TRADEMARK.test(clean(run.str)) && !(iconPage(p.view) && onColour())) {
      add('tiny', run);
      continue;
    }
    const sq = squeezed(run);
    if (sq.length) {
      add('squeezed', run, sq);
      continue;
    }
    // Clipped out: on the page, not under a box, fully outside the clip's box.
    if (run.clip) {
      const clip = clipShown(run.clip);
      // A clip made of several rectangles shows only what falls in one of them.
      const inRects = (b) => !run.clipRects || run.clipRects.some((r) => overlaps(b, [r[0] - 0.5, r[1] - 0.5, r[2] + 0.5, r[3] + 0.5]));
      const cut = run.glyphs.filter((i) => !underGlyphs.has(i) && overlaps(p.glyphs[i].box, p.view) && !(clip && overlaps(p.glyphs[i].box, clip) && inRects(p.glyphs[i].box)));
      if (cut.some((i) => !p.glyphs[i].space) && !overflow(run)) add('clipped', run, cut.map((i) => p.glyphs[i]));
    }
    const outside = visibleGlyphs.filter((g) => !overlaps(g.box, p.view));
    if (outside.length > visibleGlyphs.length / 2 && !overflow(run) && !overfull(run, outside)) {
      add('outside', run, run.glyphs.map((i) => p.glyphs[i]).filter((g) => !overlaps(g.box, p.view)));
    }
  }

  const COPY = {
    field: {
      title: `Hidden text in a form field on page ${p.n}`,
      detail: (n) => `${plural(n, 'form field value')} ${n === 1 ? 'is' : 'are'} drawn white or near white with no coloured field background under ${n === 1 ? 'it' : 'them'}, or in a colour that paints nothing, so nothing shows on the page, but ${n === 1 ? 'the value is' : 'the values are'} still in the file. Anyone can click into ${n === 1 ? 'the field, copy it or read it' : 'the fields, copy them or read them'} from the form data.`,
      fix: 'Clear the field, or flatten the form and remove hidden information (in Acrobat: Remove hidden information), then save as a new file.',
    },
    layer: {
      title: `Text in a hidden layer on page ${p.n}`,
      detail: (n) => `${plural(n, 'line')} of text ${n === 1 ? 'sits' : 'sit'} in a layer that is switched off, so ${n === 1 ? 'it is not shown, but it is' : 'they are not shown, but they are'} still in the file. Anyone can switch the layer on or copy the text.`,
      fix: "Delete the hidden layer, or flatten the file so only visible content is kept (in Acrobat: Remove hidden information), then save as a new file.",
    },
    invisible: {
      title: `Invisible text on page ${p.n}`,
      detail: (n) => `${plural(n, 'line')} of text ${n === 1 ? 'is' : 'are'} set to draw nothing, shown in a colour that paints nothing, or drawn so faint or in such a blend mode that nothing shows on the page, and there is no scanned image under ${n === 1 ? 'it' : 'them'}. The text is still in the file and can be selected, copied or searched.`,
      fix: "Delete the invisible text, or use Acrobat's Remove hidden information, then save as a new file.",
    },
    white: {
      title: `White text on page ${p.n}`,
      detail: (n) => `${plural(n, 'line')} of text ${n === 1 ? 'is' : 'are'} printed white or near white on something white, such as the bare page, a white part of a picture, or a box in a layer that is switched off, so ${n === 1 ? 'it cannot be seen, but it is' : 'they cannot be seen, but they are'} still in the file. Anyone can select, copy or search ${n === 1 ? 'it' : 'them'}.`,
      fix: "Delete the white text, or use Acrobat's Remove hidden information, then save as a new file.",
    },
    blank: {
      title: `Text drawn with empty glyphs on page ${p.n}`,
      detail: (n) => `${plural(n, 'line')} of text ${n === 1 ? 'uses' : 'use'} a font whose letters draw nothing, so the page shows a blank where the text sits. The text is still in the file. Anyone can select, copy or search it.`,
      fix: "Delete the text drawn with empty glyphs, or use Acrobat's Remove hidden information, then save as a new file.",
    },
    tiny: {
      title: `Text too small to read on page ${p.n}`,
      detail: (n) => `${plural(n, 'line')} of text ${n === 1 ? 'is' : 'are'} drawn smaller than 2 points, which looks like a dot or nothing on the page. The text is still in the file and can be copied or searched.`,
      fix: "Delete the tiny text, or use Acrobat's Remove hidden information, then save as a new file.",
    },
    squeezed: {
      title: `Text squeezed too narrow to read on page ${p.n}`,
      detail: (n) => `${plural(n, 'line')} of text ${n === 1 ? 'is' : 'are'} drawn with the letters squeezed on top of each other or squashed sideways, so they show as a smudge or a thin line, but the text is still in the file. Anyone can select, copy or search it.`,
      fix: "Delete the squeezed text, or redact it with a tool that removes it (in Acrobat: Redact > Apply), then save as a new file.",
    },
    clipped: {
      title: `Text clipped out of view on page ${p.n}`,
      detail: (n) => `${plural(n, 'line')} of text ${n === 1 ? 'is' : 'are'} drawn outside a clipping path, so nothing shows on the page, but the text is still in the file. Anyone can select, copy or search it.`,
      fix: "Delete the clipped text, or redact it with a tool that removes it (in Acrobat: Redact > Apply, or Remove hidden information), then save as a new file.",
    },
    outside: {
      title: `Text outside the visible page on page ${p.n}`,
      detail: (n) => `${plural(n, 'line')} of text ${n === 1 ? 'is placed outside the visible area, often after cropping. It is not shown, but it is' : 'are placed outside the visible area, often after cropping. They are not shown, but they are'} still in the file and can be copied or searched.`,
      fix: "Remove the cropped-away content, not just the crop (in Acrobat: Remove hidden information, or print to a new PDF), then check again.",
    },
  };

  // What the OCR warning says about bars in the scan: only what was looked for.
  const noBars = 'no black bars painted into the scan and no grey bars over its text';
  const marks = ' It cannot spot other marks, such as blurring, and finds white-out only where the text layer still holds words over blank paper.';
  const barNote = bigArea
    ? ` A black or grey area spans more than 40% of the scan, too much for blackbar to take for a bar, so it did not check whether these words lie under it.${someBars ? '' : ` Apart from that area, it found ${noBars}.`}${marks}`
    : scanned
      ? ` blackbar found ${noBars}.${marks}`
      : darkScan
        ? ' More than half of the scan is dark, so blackbar did not look for black or grey bars in it.'
        : '';
  for (const [cat, gr] of groups) {
    if (!gr.lines.length) continue;
    if (cat === 'ocr') {
      out.push({
        check: 'hidden',
        severity: 'warn',
        page: p.n,
        rect: round2(gr.box),
        title: `Invisible OCR text over a scanned image on page ${p.n}`,
        // The title stays as it is (code-scanning alerts match on it); the
        // detail says whether the picture under the text is the page.
        detail: (overPage
          ? `This page is a scanned image with ${plural(gr.lines.length, 'line')} of invisible text on top${someBars ? ', besides the lines checked against its bars' : ''}, which scanners add so the page can be searched. That is normal, but the text layer holds every word that was readable when it was scanned, including anything blacked out afterwards.`
          : `${plural(gr.lines.length, 'line')} of invisible text ${gr.lines.length === 1 ? 'sits' : 'sit'} over a picture that covers only part of the page, such as a logo or a photo. OCR software adds text like this so the words in a picture can be searched. That may be normal, but the text holds every word that was readable when it was added, including anything blacked out afterwards, and anyone can select, copy or search it.`) + barNote,
        fix: overPage
          ? 'Check the recovered text for anything you redacted. If it is there, redact with a tool that also removes the text layer, or scan the redacted paper again.'
          : "Check the recovered text for anything you redacted. If it is there, delete the invisible text or use Acrobat's Remove hidden information, then save as a new file.",
        recovered: gr.lines.join('\n'),
      });
      continue;
    }
    const c = COPY[cat];
    out.push({
      check: 'hidden',
      severity: 'leak',
      page: p.n,
      rect: cat === 'outside' ? null : round2(gr.box),
      title: c.title,
      detail: c.detail(cat === 'field' ? gr.fields.size : gr.lines.length),
      fix: c.fix,
      recovered: gr.lines.join('\n'),
    });
  }
}

// ---------------------------------------------------------------- check: box widths

// A box with x and y swapped, for text drawn up or down the page.
const swapAxes = ([x0, y0, x1, y1]) => [y0, x0, y1, x1];

// A dark rectangle that is part of a drawing, not a box laid over words:
// the stem of a letter drawn as outlines (narrow, or beside curved letters
// in the same ink), or a key cap or logo tile with a symbol drawn on it.
// sideways: the box sits in a line of text drawn up or down the page, so
// the tests run with x and y swapped.
function partOfDrawing(p, r, sideways = false) {
  const turn = sideways ? swapAxes : (b) => b;
  const [x0, y0, x1, y1] = turn(r.box);
  const w = x1 - x0, h = y1 - y0;
  if (w < 0.35 * h) return true;
  const gap = 0.6 * h;
  const letter = (s) => {
    if (s.annot || s.pattern || !(s.lum < DARK) || colourDiff(s.rgb, r.rgb) > 0.06) return false;
    const sb = turn(s.box);
    const sh = sb[3] - sb[1];
    const ov = Math.min(sb[3], y1) - Math.max(sb[1], y0);
    return ov > 0.5 * Math.min(sh, h) && sh >= 0.5 * h && sh <= 2 * h && sb[0] < x1 + gap && sb[2] > x0 - gap;
  };
  if (p.shapes.some(letter)) return true;
  // The stem of an exclamation mark or an i: a dot in the same colour (a
  // small piece about as tall as wide, not a rule) sits just below or above
  // it, centred on it.
  const dot = (s) => {
    if (s === r || s.annot || s.pattern || !(s.lum < DARK) || colourDiff(s.rgb, r.rgb) > 0.06) return false;
    const [sx0, sy0, sx1, sy1] = turn(s.box);
    const below = y0 - sy1, above = sy0 - y1;
    return sy1 - sy0 < 0.6 * h && sx1 - sx0 < 1.5 * w && sy1 - sy0 >= 0.5 * (sx1 - sx0) && Math.abs((sx0 + sx1) / 2 - (x0 + x1) / 2) < 0.25 * w &&
      ((below >= 0 && below < 0.5 * h) || (above >= 0 && above < 0.5 * h));
  };
  if (p.rects.some(dot) || p.shapes.some(dot)) return true;
  const on =(o) => o.idx > r.idx && !o.annot && !o.ocHidden && contains(r.box, ...center(o.box));
  return (
    p.images.some(on) ||
    [...p.rects, ...p.shapes].some((o) => on(o) && o !== r && (o.pattern || (o.lum != null && Math.abs(o.lum - r.lum) > 0.3)))
  );
}

// The text runs on the same line as a box and of a similar height: the
// text a redaction bar sits in.
function lineRunsOf(textRuns, [, y0, , y1]) {
  const h = y1 - y0;
  return textRuns.filter((run) => {
    const ov = Math.min(run.box[3], y1) - Math.max(run.box[1], y0);
    const rh = run.box[3] - run.box[1];
    return ov > 0.5 * Math.min(rh, h) && h >= 0.5 * rh && h <= 2.5 * rh;
  });
}

// Whether a text run's line runs up or down the page (kept as run.side once
// the page is slimmed and run.m dropped).
function runsSideways(run) {
  return run.side ?? (!!run.m && Math.abs(run.m[1]) > Math.abs(run.m[0]));
}

// Text runs split by the way their lines run: across the page (upright,
// upside down, or vertical writing, as measured before) or up or down it
// (text turned a quarter, as on a landscape table drawn sideways), whose
// boxes are kept with x and y swapped.
function splitRuns(textRuns) {
  const across = [], side = [];
  for (const run of textRuns) {
    if (runsSideways(run)) side.push({ ...run, box: swapAxes(run.box) });
    else across.push(run);
  }
  return { across, side };
}

// The line of text a box sits in: its runs, and whether it runs up or down
// the page. A box on a sideways line is not matched with an upright line
// it happens to share a stretch of height with.
function barLine(split, box) {
  const runs = lineRunsOf(split.across, box);
  if (runs.length) return { runs, sideways: false };
  const side = lineRunsOf(split.side, swapAxes(box));
  return { runs: side, sideways: side.length > 0 };
}

// The bar a thick stroke paints, or null: a straight line level or upright
// on the page (20 w ... m ... l S), or a rectangle stroked with a line wide
// enough to leave no hole inside it. Its bands (see strokeBands in
// audit-ops.js), the discs of round caps and joins counted by their boxes,
// must cover their union but for slivers at its edges (the corners a bevel
// join leaves out, the round of a cap). Curves, slanted lines, frames with
// a hole, open shapes such as an L, and blocks of thin lines are no bar.
function strokeBar(s) {
  if (s.curved || s.stacked || !s.bands?.length || s.bands.length > 12) return null;
  // A slanted band has a quad of 4 corners, a disc one of 12.
  if (s.bands.some((b) => b.quad && b.quad.length !== 24) || s.bands.every((b) => b.quad)) return null;
  const boxes = s.bands.map((b) => b.box);
  const u = boxes.reduce((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);
  if (!(area(u) > 0)) return null;
  // The union cut at every band edge: a cell no band covers is a gap, and
  // one away from the union's edges a hole.
  const cuts = (i, j) => [...new Set(boxes.flatMap((b) => [b[i], b[j]]))].sort((a, b) => a - b);
  const xs = cuts(0, 2), ys = cuts(1, 3);
  let gaps = 0;
  for (let i = 0; i + 1 < xs.length; i++) {
    for (let j = 0; j + 1 < ys.length; j++) {
      const cell = (xs[i + 1] - xs[i]) * (ys[j + 1] - ys[j]);
      if (!(cell > 1e-6)) continue;
      const cx = (xs[i] + xs[i + 1]) / 2, cy = (ys[j] + ys[j + 1]) / 2;
      if (boxes.some((b) => contains(b, cx, cy))) continue;
      if (i > 0 && i + 2 < xs.length && j > 0 && j + 2 < ys.length) return null;
      gaps += cell;
    }
  }
  return gaps <= 0.05 * area(u) ? u : null;
}

function checkWidths(p, out, pageMedianOf) {
  let pageMedian = null;
  const dark = p.rects.filter((r) => r.opaque && !r.ocHidden && !r.annot && !r.shaped && r.lum < DARK);
  // Drop exact duplicates (fill + stroke, or repeated paths).
  const boxes = [];
  for (const r of dark) {
    if (!boxes.some((b) => b.box.every((v, i) => Math.abs(v - r.box[i]) < 0.5))) boxes.push(r);
  }
  let textRuns = null;
  let split = null;
  const lineText = () => (textRuns ??= p.runs.filter((run) => !(run.ocHidden || run.annot || run.size < 2 || !clean(run.str))));
  // Bars drawn as thick dark strokes, unless a filled box already stands
  // for them (a box filled and outlined in one, re B), or they overlap
  // each other that much. A stroke bar on no line of text is passed over
  // below, so on a page with no text there is nothing to look for.
  if (p.strokes?.length && lineText().length) {
    // The boxes so far in a grid of BAND-sized cells: only those that
    // overlap a bar can cover half of it or be half covered by it.
    const cells = new Map();
    const wide = []; // boxes over many cells, or with an odd box
    const span = (b) => {
      const ys = bandsOf(b), xs = bandsOf(b && [0, b[0], 0, b[2]]);
      return ys && xs ? [xs[0], ys[0], xs[1], ys[1]] : null;
    };
    const add = (b) => {
      const r = span(b.box);
      if (!r || r[2] - r[0] > 8 || r[3] - r[1] > 8) return void wide.push(b);
      for (let i = r[0]; i <= r[2]; i++) {
        for (let k = r[1]; k <= r[3]; k++) {
          const key = `${i},${k}`;
          if (!cells.has(key)) cells.set(key, []);
          cells.get(key).push(b);
        }
      }
    };
    boxes.forEach(add);
    const covered = (box) => {
      const hit = (b) => overlaps(b.box, box) && (coverage(b.box, box) > 0.5 || coverage(box, b.box) > 0.5);
      const r = span(box);
      if (!r || r[2] - r[0] > 64 || r[3] - r[1] > 64) return boxes.some(hit);
      if (wide.some(hit)) return true;
      for (let i = r[0]; i <= r[2]; i++) for (let k = r[1]; k <= r[3]; k++) if (cells.get(`${i},${k}`)?.some(hit)) return true;
      return false;
    };
    for (const s of p.strokes) {
      if (!s.opaque || s.ocHidden || s.annot || !(s.lum < DARK)) continue;
      const box = strokeBar(s);
      if (!box || covered(box)) continue;
      const bar = { ...s, box, stroke: true };
      boxes.push(bar);
      add(bar);
    }
  }
  let reported = 0;
  let empty = 0;
  // Computed once per page, not once per box.
  const inkGlyphs = boxes.length ? p.glyphs.filter((g) => !g.space && !p.runs[g.run].ocHidden) : [];
  for (const r of boxes) {
    const [x0, y0, x1, y1] = r.box;
    const h = y1 - y0;
    const w = x1 - x0;
    // Proper redaction: nothing readable underneath, nor under a bar this
    // box is a piece of.
    const under = inkGlyphs.some((g) => overlaps(g.box, r.box) && (p.pieced?.has(g) || coverage(g.box, r.box) > 0.5));
    if (under) continue;
    // Text on the same line, of a similar height.
    split ??= splitRuns(lineText());
    const { runs: lineRuns, sideways } = barLine(split, r.box);
    // A thick line in no line of text is a rule, not a bar.
    if (r.stroke && !lineRuns.length) continue;
    if (partOfDrawing(p, r, sideways)) continue;
    empty++;
    const len = sideways ? h : w;
    const along = sideways ? (g) => Math.abs(g.box[3] - g.box[1]) : (g) => g.adv;
    if (!lineRuns.length) continue;
    const widths = lineRuns.flatMap((run) => run.glyphs.map((i) => p.glyphs[i]).filter((g) => !g.space).map(along));
    const m = widths.length >= 3 ? median(widths) : (pageMedian ??= pageMedianOf());
    if (!(m > 0) || len < m * 0.5) continue;
    const chars = Math.max(1, Math.round(len / m));
    reported++;
    out.push({
      check: 'widths',
      severity: 'warn',
      page: p.n,
      rect: round2(r.box),
      title: `Box on page ${p.n} fits about ${plural(chars, 'character')}`,
      detail: `The box is ${Math.round(len)} pt ${sideways ? 'long' : 'wide'}. In the text around it, that is room for about ${plural(chars, 'character')}, spaces included. Someone who knows the context can use the length to narrow down what was removed.`,
      fix: 'If the length itself gives something away, make the boxes a fixed width or cover the whole line.',
      chars,
    });
  }
  return { boxes: empty, reported };
}

// ---------------------------------------------------------------- check: earlier versions

function findEOFs(bytes) {
  const out = [];
  const pat = [0x25, 0x25, 0x45, 0x4f, 0x46]; // %%EOF
  outer: for (let i = 0; i <= bytes.length - 5; i++) {
    for (let k = 0; k < 5; k++) if (bytes[i + k] !== pat[k]) continue outer;
    let end = i + 5;
    while (end < bytes.length && (bytes[end] === 0x0d || bytes[end] === 0x0a)) end++;
    out.push(end);
  }
  return out;
}

const itemBox = (it) => {
  const [a, b, c, d, e, f] = it.transform;
  const h = it.height || Math.hypot(c, d);
  return [e, f - h * 0.2, e + (it.width || 0), f + h * 0.8];
};

// Words of page n. A text item that starts flush against the end of the one
// before it on the same line (the font changed mid-word, as in "Go to l" +
// "ine") continues that item's last word.
async function pageWords(doc, n) {
  const page = await doc.getPage(n);
  let tc;
  try {
    tc = await page.getTextContent();
  } finally {
    try {
      page.cleanup();
    } catch {
      // nothing to free
    }
  }
  const words = [];
  let prev = null; // previous item, if it ended in a letter, digit or mark
  for (const it of tc.items) {
    if (typeof it.str !== 'string') continue;
    const box = itemBox(it);
    const h = box[3] - box[1];
    const flush = prev && it.transform && !/^\s/.test(it.str) && Math.abs(box[1] - prev[1]) < 0.2 * h && Math.abs(box[0] - prev[2]) < 0.15 * h;
    const parts = it.str.split(/\s+/);
    for (const [k, w] of parts.entries()) {
      if (!w) continue;
      if (k === 0 && flush && words.length) {
        const last = words[words.length - 1];
        last.w += w;
        last.box = union(last.box, box);
      } else words.push({ w, box });
    }
    prev = it.str && !/\s$/.test(it.str) && !it.hasEOL && it.transform ? box : null;
  }
  return words;
}

// Words in page n's comments and form field values (any annotation's
// /Contents, hidden ones included): text extraction leaves them out.
async function annotWords(doc, n) {
  const page = await doc.getPage(n);
  const all = await page.getAnnotations({ intent: 'any' }).catch(() => []);
  const words = [];
  for (const [id, a] of all.entries()) {
    if (a.subtype === 'Popup') continue; // shows its parent's text, counted there
    const at = annotText(a);
    const t = at?.text || clean(a.contentsObj?.str || '');
    // kind: 'field' for a text or choice field's value, else 'comment'.
    const kind = at?.text && at.kind === 'field' ? 'field' : 'comment';
    for (const w of t.split(/\s+/)) if (w) words.push({ w, box: a.rect ? normRect(a.rect) : null, id, kind });
  }
  return words;
}

// Title and detail for words gone from an earlier version's comments and
// form field values, named by what was removed: counted by annotation.
function removedNotesCopy(n, removed, exists) {
  const ids = { comment: new Set(), field: new Set() };
  for (const x of removed) ids[x.kind === 'field' ? 'field' : 'comment'].add(x.id);
  const c = ids.comment.size, f = ids.field.size;
  const some = (k, word) => (k === 1 ? `a removed ${word}` : `${k} removed ${pluralOf(word)}`);
  const what = [c && some(c, 'comment'), f && some(f, 'form field value')].filter(Boolean).join(' and ');
  const holders = [c && (c === 1 ? 'a comment' : `${c} comments`), f && (f === 1 ? 'a form field' : `${f} form fields`)].filter(Boolean).join(' and ');
  const hold = c + f === 1 ? 'holds' : 'hold';
  const cm = c === 1 ? 'the comment' : 'the comments', fd = f === 1 ? 'the field' : 'the fields', val = f === 1 ? 'the old value' : 'the old values';
  const undo = c && f ? `Deleting ${cm} or clearing ${fd}` : f ? `Clearing or changing ${fd}` : `Deleting ${cm}`;
  const again = c && f ? `open ${cm} and read ${val} again` : f ? `read ${val} again` : `open ${cm} again`;
  return {
    title: `Earlier version of page ${n} still has ${what}`,
    detail: `The file still contains an earlier saved version, and in it ${holders} on ${exists ? 'this page' : 'that page'} ${hold} ${plural(removed.length, 'word')} that the current version no longer has. ${undo} and saving only added a change to the end of the file, so anyone can cut the file back to the earlier version and ${again}.`,
  };
}

// Words of `old` not in `now` (arrays of { w }), compared by wordKey.
function removedWords(old, now) {
  const left = new Map();
  for (const w of now) for (const k of wordKey(w.w)) left.set(k, (left.get(k) || 0) + 1);
  const removed = [];
  for (const ow of old) {
    const keys = wordKey(ow.w);
    if (keys.every((k) => (left.get(k) || 0) > 0)) for (const k of keys) left.set(k, left.get(k) - 1);
    else removed.push(ow);
  }
  return removed;
}

// What a word says, for telling whether an earlier version's word is still
// on the page: its letters and digits, case folded ("Column…" and "column").
// Punctuation and symbols alone (a lone "/") say nothing: no keys. Any other
// word without letters or digits is compared as it is.
const wordKey = (w) => (w.match(/[\p{L}\p{N}]+/gu) || (/^[\p{P}\p{S}]+$/u.test(w) ? [] : [w])).map((k) => k.toLowerCase());

// ---- incremental sections that only add annotations
//
// Re-reading every page of every earlier version is the slow part of the
// audit. Most incremental saves in the wild only add a comment, a stamp or a
// signature. When the cross-reference data is readable (plain tables, xref
// streams or both) we can prove that from the bytes: every object rewritten after the cut is identical apart from
// its /Annots entry, nothing was freed, and the new objects were not
// referenced before (so they are only reachable through /Annots). Text
// extraction ignores annotations, so the earlier version has the same text
// and needs no second look. Anything unexpected returns null: read it fully.

// Bytes as text, one character per byte with the byte's own code. Browsers
// decode 'latin1' as windows-1252, which turns 0x80-0x9F into other
// characters (0x80 into the euro sign), so those are put back.
const CP1252_BACK = new Map(
  Array.from({ length: 32 }, (_, i) => [new TextDecoder('latin1').decode(Uint8Array.of(0x80 + i)), String.fromCharCode(0x80 + i)]),
);
const CP1252_CHAR = new RegExp(`[${[...CP1252_BACK.keys()].join('')}]`, 'g');
const latin1 = (bytes) => new TextDecoder('latin1').decode(bytes).replace(CP1252_CHAR, (c) => CP1252_BACK.get(c));

// Flate data unpacked with the platform's DecompressionStream into `out`, a
// byteSink: true if all of it reads, false if it breaks off. Throws past
// the sink's limit.
async function unpackFlate(data, out, format = 'deflate') {
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream(format)).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      out.put(value);
    }
  } catch (err) {
    if (err?.plain) throw err;
    return false;
  } finally {
    reader.cancel().catch(() => {});
  }
}

// The data unpacked; null if it does not read.
async function inflate(data, format) {
  if (typeof DecompressionStream !== 'function') return null;
  const out = byteSink();
  return (await unpackFlate(data, out, format)) ? out.done() : null;
}

// Undo a PNG predictor (10..15). row is the bytes in one row of pixels,
// bpp the bytes per pixel (at least 1). null if malformed.
function unpredict(data, row, bpp = 1) {
  const line = row + 1;
  if (!(row > 0) || data.length % line) return null;
  const out = new Uint8Array((data.length / line) * row);
  for (let r = 0, o = 0; r < data.length; r += line, o += row) {
    const type = data[r];
    for (let i = 0; i < row; i++) {
      const x = data[r + 1 + i];
      const a = i >= bpp ? out[o + i - bpp] : 0;
      const b = o ? out[o - row + i] : 0;
      const c = i >= bpp && o ? out[o - row + i - bpp] : 0;
      let v;
      if (type === 0) v = x;
      else if (type === 1) v = x + a;
      else if (type === 2) v = x + b;
      else if (type === 3) v = x + ((a + b) >> 1);
      else if (type === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      } else return null;
      out[o + i] = v & 0xff;
    }
  }
  return out;
}

// Where the next `endstream` from `from` on is, or -1. The last answer is
// kept, so thousands of streams before one far `endstream`, or with none, are
// not each searched to the end of the file.
const endstreams = new WeakMap(); // file bytes -> { from, at }
function endstreamAt(src, bytes, from) {
  const last = endstreams.get(bytes);
  if (last && last.from <= from && (last.at < 0 || last.at >= from)) return last.at;
  const at = src.indexOf('endstream', from);
  endstreams.set(bytes, { from, at });
  return at;
}

// Dictionary text and raw (still encoded) data of the stream object at `at`.
// null if its /Length does not end at `endstream`, or with `loose` its data
// up to the next `endstream`, which pdf.js reads then.
function streamBytes(src, bytes, at, num, loose = false) {
  const head = /^(\d+)\s+(\d+)\s+obj\b/.exec(src.slice(at, at + 32));
  if (!head || (num != null && +head[1] !== num)) return null;
  const kw = src.indexOf('stream', at + head[0].length);
  if (kw < 0) return null;
  const dict = src.slice(at + head[0].length, kw);
  if (dict.includes('endobj')) return null;
  let start = kw + 6;
  if (src[start] === '\r') start++;
  if (src[start] === '\n') start++;
  const len = /\/Length\s+(\d+)(\s+\d+\s+R)?/.exec(dict);
  let end = len && !len[2] ? start + +len[1] : null;
  if (end != null && !/^\s*endstream/.test(src.slice(end, end + 32))) {
    if (!loose) return null;
    end = null;
  }
  if (end == null) {
    end = endstreamAt(src, bytes, start);
    if (end < 0) return null;
    if (src[end - 1] === '\n') end--;
    if (src[end - 1] === '\r') end--;
  }
  return { dict, data: bytes.subarray(start, end) };
}

// LZW data decoded the way PDF writes it: codes of 9 to 12 bits, most
// significant bit first, 256 clears the table and 257 ends the data. With
// EarlyChange 1 (the default) the code grows one entry early. null if a
// code is out of range. out: the byteSink the data goes to.
function lzwDecode(d, early = 1, out = byteSink()) {
  let table, width, prev;
  const reset = () => {
    table = [];
    for (let i = 0; i < 256; i++) table.push(Uint8Array.of(i));
    table.push(null, null);
    width = 9;
    prev = null;
  };
  reset();
  let acc = 0, bits = 0;
  for (let i = 0; ; ) {
    while (bits < width) {
      if (i >= d.length) return out.done();
      acc = ((acc << 8) | d[i++]) & 0xffffff;
      bits += 8;
    }
    const code = (acc >>> (bits - width)) & ((1 << width) - 1);
    bits -= width;
    if (code === 256) {
      reset();
      continue;
    }
    if (code === 257) return out.done();
    let item;
    if (code < table.length && table[code]) item = table[code];
    else if (code === table.length && prev) {
      item = new Uint8Array(prev.length + 1);
      item.set(prev);
      item[prev.length] = prev[0];
    } else return null;
    out.put(item);
    if (prev && table.length < 4096) {
      const next = new Uint8Array(prev.length + 1);
      next.set(prev);
      next[prev.length] = item[0];
      table.push(next);
    }
    prev = item;
    if (table.length + early >= 1 << width && width < 12) width++;
  }
}

// RunLength data decoded: a length byte n, then n + 1 bytes to copy (n <
// 128) or one byte to repeat 257 - n times (n > 128); 128 ends the data.
function runLengthDecode(d, out = byteSink()) {
  for (let i = 0; i < d.length; ) {
    const n = d[i++];
    if (n === 128) break;
    if (n < 128) {
      if (i + n + 1 > d.length) return null;
      out.put(d.subarray(i, i + n + 1));
      i += n + 1;
    } else {
      if (i >= d.length) return null;
      out.put(new Uint8Array(257 - n).fill(d[i++]));
    }
  }
  return out.done();
}

// A growing byte buffer that throws past MAX_UNPACKED. With keep false the
// bytes are only counted.
function byteSink(keep = true) {
  let buf = new Uint8Array(keep ? 1024 : 0);
  let len = 0;
  return {
    put(b) {
      if (len + b.length > MAX_UNPACKED) throw unpacksTooFar();
      if (keep) {
        if (len + b.length > buf.length) {
          const more = new Uint8Array(Math.max(Math.min(buf.length * 2, MAX_UNPACKED), len + b.length));
          more.set(buf.subarray(0, len));
          buf = more;
        }
        buf.set(b, len);
      }
      len += b.length;
    },
    size: () => len,
    done: () => buf.slice(0, len),
  };
}

// The first value `re` finds in dict text `text` whose brackets close: group
// 1 of `re` is the whole value, or the [ or << that opens it. Once one never
// closes, no later one does, and the rest of the text is not searched again.
function closedValue(text, re) {
  const open = new Set();
  for (const m of text.matchAll(re)) {
    const close = m[1] === '[' ? ']' : m[1] === '<<' ? '>>' : null;
    if (!close) return m[1];
    if (open.has(close)) continue;
    const from = m.index + m[0].length;
    const end = text.indexOf(close, from);
    if (end >= 0) return text.slice(from - m[1].length, end + close.length);
    open.add(close);
  }
  return null;
}

const FILTER_VALUE = /\/Filter\s*(\/[^\s/[\]<>()]+|\[)/g;
const STREAM_FILTERS = { Fl: 'FlateDecode', LZW: 'LZWDecode', RL: 'RunLengthDecode', A85: 'ASCII85Decode', AHx: 'ASCIIHexDecode' };
// Dictionary and decoded data of the stream object at `at`: no filter, or
// any chain of FlateDecode, LZWDecode, RunLengthDecode, ASCII85Decode and
// ASCIIHexDecode (ReportLab writes ASCII85 over Flate, older tools LZW),
// with an optional PNG predictor after the last Flate or LZW. null for
// image codecs (DCT, CCITT, JBIG2, JPX), Crypt and anything unknown.
// With `objs`, a /Filter written as a reference is followed (see
// filterNames).
async function readStream(src, bytes, at, num, objs) {
  const s = streamBytes(src, bytes, at, num);
  if (!s) return null;
  const { dict } = s;
  let { data } = s;
  let names;
  if (objs) names = filterNames(objs, num, dict);
  else {
    const filter = closedValue(dict, FILTER_VALUE);
    names = filter ? [...filter.matchAll(/\/([^\s/[\]<>()]+)/g)].map((m) => STREAM_FILTERS[unescName(m[1])] || unescName(m[1])) : [];
    if (filter && !names.length) return null;
  }
  if (!names) return null;
  const early = /\/EarlyChange\s+0(?![\d.])/.test(dict) ? 0 : 1;
  for (const f of names) {
    if (f === 'FlateDecode') data = await inflate(data);
    else if (f === 'LZWDecode') data = lzwDecode(data, early);
    else if (f === 'RunLengthDecode') data = runLengthDecode(data);
    else if (f === 'ASCII85Decode') data = ascii85(data);
    else if (f === 'ASCIIHexDecode') data = asciiHex(data);
    else return null;
    if (!data) return null;
  }
  const pred = /\/Predictor\s+(\d+)/.exec(dict);
  if (pred && +pred[1] > 1) {
    if (!/^(?:Flate|LZW)Decode$/.test(names.at(-1) ?? '') || +pred[1] < 10) return null;
    const colors = /\/Colors\s+(\d+)/.exec(dict);
    const bpc = /\/BitsPerComponent\s+(\d+)/.exec(dict);
    if ((colors && +colors[1] !== 1) || (bpc && +bpc[1] !== 8)) return null;
    const cols = /\/Columns\s+(\d+)/.exec(dict);
    data = unpredict(data, cols ? +cols[1] : 1);
    if (!data) return null;
  }
  return { dict, data, packed: s.data.length };
}

// ---- the strict raw reader
//
// The shortcuts below trust what this reader says changed between two
// saved versions, so it must read the file the way pdf.js does: where they
// could differ (a comment inside an object, a stream whose /Length does not
// end at `endstream`, an oddly written number, a key that is not a name, a
// repeated entry) it gives up with null, unknown, and callers then treat
// the object as changed and read the page.

const PDF_WS = new Set([0, 9, 10, 12, 13, 32]); // NUL counts, as in pdf.js
const PDF_DELIM = new Set([...'()<>[]{}/%'].map((c) => c.charCodeAt(0)));
const regularChar = (c) => !Number.isNaN(c) && !PDF_WS.has(c) && !PDF_DELIM.has(c);

// A number token the way pdf.js's lexer reads it (a doubled leading minus
// and minus signs in the middle are skipped).
function pdfNumber(s) {
  let i = 0;
  let sign = 1;
  if (s[i] === '-') {
    sign = -1;
    if (s[++i] === '-') i++;
  } else if (s[i] === '+') i++;
  let div = 0;
  if (s[i] === '.') div = 10, i++;
  if (!(s[i] >= '0' && s[i] <= '9')) return null;
  let v = 0;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c >= '0' && c <= '9') {
      if (div) div *= 10;
      v = v * 10 + (c.charCodeAt(0) - 48);
    } else if (c === '.') {
      if (div) break;
      div = 1;
    } else if (c !== '-') break;
  }
  return sign * (div ? v / div : v);
}

// The token of src at pos (white space skipped): { t, v, s, e } with t
// 'num', 'name' (v #-decoded), 'str', 'kw', '<<', '>>', '[', ']' or 'eof'.
// null on a comment, an unclosed string, an odd number or a stray
// delimiter: the caller can't be sure how pdf.js reads it.
function tok(src, pos) {
  const n = src.length;
  while (pos < n && PDF_WS.has(src.charCodeAt(pos))) pos++;
  if (pos >= n) return { t: 'eof', s: pos, e: pos };
  const s = pos;
  const c = src.charCodeAt(pos);
  if (c === 0x28) {
    // ( literal string, with escapes and balanced parentheses
    for (let depth = 1, i = pos + 1; i < n; i++) {
      const d = src.charCodeAt(i);
      if (d === 0x5c) i++;
      else if (d === 0x28) depth++;
      else if (d === 0x29 && --depth === 0) return { t: 'str', s, e: i + 1 };
    }
    return null;
  }
  if (c === 0x3c) {
    if (src.charCodeAt(pos + 1) === 0x3c) return { t: '<<', s, e: pos + 2 };
    const end = src.indexOf('>', pos);
    if (end < 0 || !/^[0-9A-Fa-f\s\0]*$/.test(src.slice(pos + 1, end))) return null;
    return { t: 'str', s, e: end + 1 };
  }
  if (c === 0x3e) return src.charCodeAt(pos + 1) === 0x3e ? { t: '>>', s, e: pos + 2 } : null;
  if (c === 0x5b || c === 0x5d) return { t: src[pos], s, e: pos + 1 };
  if (c === 0x2f) {
    let i = pos + 1;
    while (regularChar(src.charCodeAt(i))) i++;
    const raw = src.slice(pos + 1, i);
    const v = raw.includes('#') ? raw.replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) : raw;
    return { t: 'name', v, s, e: i };
  }
  if ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e) {
    let i = pos;
    while (i < n && /[0-9.+-]/.test(src[i])) i++;
    const raw = src.slice(pos, i);
    if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(raw)) return null;
    return { t: 'num', v: +raw, s, e: i };
  }
  if (!regularChar(c)) return null; // % comment, ), {, }
  let i = pos;
  while (regularChar(src.charCodeAt(i))) i++;
  return { t: 'kw', v: src.slice(pos, i), s, e: i };
}

const isIndex = (x) => x?.t === 'num' && Number.isInteger(x.v) && x.v >= 0;

// One object of src at pos: a token, { t: 'ref', v: num, gen }, { t:
// 'array', items } or { t: 'dict', map } (name -> value, each value with
// .key, where its key starts), all with s and e. null when unsure.
function value(src, pos, depth = 0) {
  const a = tok(src, pos);
  if (!a || depth > 64) return null;
  if (a.t === 'num') {
    const b = tok(src, a.e);
    if (!b) return null;
    if (b.t !== 'num' || !Number.isInteger(a.v) || !Number.isInteger(b.v)) return a;
    const r = tok(src, b.e);
    if (!r) return null;
    if (r.t !== 'kw' || r.v !== 'R') return a;
    return isIndex(a) && isIndex(b) ? { t: 'ref', v: a.v, gen: b.v, s: a.s, e: r.e } : null;
  }
  if (a.t === '[') {
    const items = [];
    for (let p = a.e; ; ) {
      const k = tok(src, p);
      if (!k || k.t === 'eof') return null;
      if (k.t === ']') return { t: 'array', items, s: a.s, e: k.e };
      const v = value(src, p, depth + 1);
      if (!v) return null;
      items.push(v);
      p = v.e;
    }
  }
  if (a.t === '<<') {
    const map = new Map();
    for (let p = a.e; ; ) {
      const k = tok(src, p);
      if (!k || k.t === 'eof') return null;
      if (k.t === '>>') return { t: 'dict', map, s: a.s, e: k.e };
      if (k.t !== 'name' || map.has(k.v)) return null;
      const v = value(src, k.e, depth + 1);
      if (!v) return null;
      v.key = k.s;
      map.set(k.v, v);
      p = v.e;
    }
  }
  if (a.t === 'str' || a.t === 'name') return a;
  if (a.t === 'kw' && (a.v === 'true' || a.v === 'false' || a.v === 'null')) return a;
  return null;
}

// The value of key in dict as a whole number: null when absent, undefined
// when it is something else.
const intKey = (dict, key) => {
  const v = dict.map.get(key);
  return v == null ? null : isIndex(v) ? v.v : undefined;
};

// The object at `at` the way pdf.js reads it: `num gen obj`, one value, and
// for a dictionary followed by `stream`, the data, ended by its /Length
// (direct, or lengthOf(num, gen) for an indirect one) right before
// `endstream`. { num, gen, val, from, end, data } where from..end is the
// text after the header through the end of the object (`endstream`
// included) and data is [start, end) of the stream data or null.
function rawObject(src, at, lengthOf = null) {
  const a = tok(src, at);
  const b = a && tok(src, a.e);
  const c = b && tok(src, b.e);
  if (!c || a.s !== at || !isIndex(a) || !isIndex(b) || c.t !== 'kw' || c.v !== 'obj') return null;
  const val = value(src, c.e);
  if (!val) return null;
  const obj = { num: a.v, gen: b.v, val, from: c.e, end: val.e, data: null };
  if (val.t !== 'dict') return obj;
  const k = tok(src, val.e);
  if (!k) return null;
  if (k.t !== 'kw' || k.v !== 'stream') return obj;
  const len = val.map.get('Length');
  const n = isIndex(len) ? len.v : len?.t === 'ref' && lengthOf ? lengthOf(len.v, len.gen) : null;
  if (n == null) return null;
  // pdf.js starts the data after the end of the line `stream` is on.
  let start = k.e;
  while (start < src.length && src[start] !== '\n' && src[start] !== '\r') start++;
  if (start >= src.length) return null;
  start += src.startsWith('\r\n', start) ? 2 : 1;
  const end = start + n <= src.length ? tok(src, start + n) : null;
  if (!end || end.t !== 'kw' || end.v !== 'endstream') return null;
  obj.data = [start, start + n];
  obj.end = end.e;
  return obj;
}

// The data of a stream object read by rawObject, decoded: no filter, or
// FlateDecode with an optional PNG predictor (8 bits, one colour). null
// for anything else.
async function decodeRaw(obj, bytes) {
  const d = obj.val.map;
  if (!obj.data || d.has('F') || d.has('DP') || d.has('FFilter')) return null;
  let data = bytes.subarray(obj.data[0], obj.data[1]);
  let filter = d.get('Filter');
  let parms = d.get('DecodeParms');
  if (filter?.t === 'array') {
    if (filter.items.length !== 1) return null;
    filter = filter.items[0];
    if (parms?.t === 'array') {
      if (parms.items.length !== 1) return null;
      parms = parms.items[0];
    }
  }
  if (parms?.t === 'kw' && parms.v === 'null') parms = null;
  if (parms && parms.t !== 'dict') return null;
  if (filter) {
    if (filter.t !== 'name' || filter.v !== 'FlateDecode') return null;
    data = await inflate(data);
    if (!data) return null;
  }
  if (parms) {
    const get = (key, dflt) => (parms.map.has(key) ? intKey(parms, key) ?? NaN : dflt);
    const [pred, colors, bpc, cols] = [get('Predictor', 1), get('Colors', 1), get('BitsPerComponent', 8), get('Columns', 1)];
    if ([pred, colors, bpc, cols].some((x) => !Number.isInteger(x))) return null;
    if (pred > 1) {
      if (!filter || pred < 10 || colors !== 1 || bpc !== 8) return null;
      data = unpredict(data, cols);
      if (!data) return null;
    }
  }
  return data;
}

// Entries of a cross-reference stream. Type 2 entries point into an
// object stream: { stm, idx }. Its /Length must be direct.
async function readXRefStream(src, bytes, at) {
  const obj = rawObject(src, at);
  if (!obj?.data) return null;
  const dict = obj.val;
  const type = dict.map.get('Type');
  if (type?.t !== 'name' || type.v !== 'XRef') return null;
  const data = await decodeRaw(obj, bytes);
  const w = dict.map.get('W');
  const size = intKey(dict, 'Size');
  const prev = intKey(dict, 'Prev');
  if (!data || w?.t !== 'array' || w.items.length !== 3 || !w.items.every(isIndex) || size == null || prev === undefined) return null;
  const [w0, w1, w2] = w.items.map((x) => x.v);
  const rowLen = w0 + w1 + w2;
  if (!rowLen || w0 > 4 || w1 > 6 || w2 > 4) return null;
  let index = [0, size];
  const im = dict.map.get('Index');
  if (im) {
    if (im.t !== 'array' || im.items.length % 2 || !im.items.every(isIndex)) return null;
    index = im.items.map((x) => x.v);
  }
  const field = (p, n, dflt) => {
    if (!n) return dflt;
    let v = 0;
    for (let k = 0; k < n; k++) v = v * 256 + data[p + k];
    return v;
  };
  const entries = new Map();
  let p = 0;
  for (let i = 0; i < index.length; i += 2) {
    for (let k = 0; k < index[i + 1]; k++, p += rowLen) {
      if (p + rowLen > data.length) return null;
      const type = field(p, w0, 1);
      const a = field(p + w0, w1, 0);
      const b = field(p + w0 + w1, w2, 0);
      const num = index[i] + k;
      if (entries.has(num)) return null;
      if (type === 0) entries.set(num, { free: true });
      else if (type === 1) entries.set(num, { offset: a, gen: b, free: false });
      else if (type === 2) entries.set(num, { stm: a, idx: b, gen: 0, free: false });
      else return null;
    }
  }
  return { entries, prev, encrypt: dict.map.has('Encrypt') };
}

function readTable(src, at) {
  const tEnd = src.indexOf('trailer', at);
  if (tEnd < 0) return null;
  const entries = new Map();
  const lines = src.slice(at + 4, tEnd).trim().split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; ) {
    const head = /^\s*(\d+)\s+(\d+)\s*$/.exec(lines[i++]);
    if (!head) return null;
    for (let k = 0; k < +head[2]; k++) {
      const e = /^\s*(\d{10})\s+(\d{5})\s+([nf])(?=[\s\0]|$)/.exec(lines[i++] || '');
      // pdf.js keeps the first of two entries for one number; give up instead.
      if (!e || entries.has(+head[1] + k)) return null;
      entries.set(+head[1] + k, { offset: +e[1], gen: +e[2], free: e[3] === 'f' });
    }
  }
  // Keys of the trailer dictionary itself, not inside its strings or
  // nested dictionaries.
  const dict = value(src, tEnd + 7);
  if (dict?.t !== 'dict') return null;
  const prev = intKey(dict, 'Prev');
  const xrefStm = intKey(dict, 'XRefStm');
  if (prev === undefined || xrefStm === undefined) return null;
  return { entries, prev, xrefStm, encrypt: dict.map.has('Encrypt') };
}

// The cross-reference sections of the file, newest first: { at, entries,
// encrypt, streams } (streams: how many cross-reference streams it holds).
async function readSections(src, bytes) {
  const m = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(src.slice(-1024));
  if (!m) return null;
  const sections = [];
  const visited = new Set();
  let at = +m[1];
  while (at != null) {
    if (visited.has(at) || sections.length > 64 || at >= src.length) return null;
    visited.add(at);
    let sec;
    let streams = 0;
    if (src.startsWith('xref', at)) {
      sec = readTable(src, at);
      if (sec && sec.xrefStm != null) {
        // Hybrid file: the table comes first, the stream fills the gaps. A
        // number free in the table but used in the stream is read
        // differently by different readers; mark it so it is never trusted.
        const extra = sec.xrefStm < at ? await readXRefStream(src, bytes, sec.xrefStm) : null;
        if (!extra || extra.prev != null) return null;
        streams = 1;
        sec.encrypt ||= extra.encrypt;
        for (const [num, e] of extra.entries) {
          const t = sec.entries.get(num);
          if (!t) sec.entries.set(num, e);
          else if (t.free && !e.free) sec.entries.set(num, { ...e, ambiguous: true });
          else if (!t.free && !e.free) return null;
        }
      }
    } else {
      sec = await readXRefStream(src, bytes, at);
      streams = 1;
    }
    if (!sec) return null;
    sections.push({ at, entries: sec.entries, encrypt: sec.encrypt, streams });
    at = sec.prev;
  }
  return sections; // newest first
}

const latestEntry = (list, num) => list.find((x) => x.entries.has(num))?.entries.get(num);

// Objects of an object stream, decoded once per offset. Its /Length must
// be direct, unless ctx.lenient (no shortcut relies on what it reads).
async function objectStream(ctx, num, entry) {
  const key = entry.offset;
  if (!ctx.stms.has(key)) {
    ctx.stms.set(key, (async () => {
      if (ctx.lenient) return lenientObjectStream(ctx, num, entry);
      const obj = rawObject(ctx.src, entry.offset);
      if (!obj?.data || obj.num !== num || (entry.gen != null && obj.gen !== entry.gen)) return null;
      const type = obj.val.map.get('Type');
      if (type?.t !== 'name' || type.v !== 'ObjStm') return null;
      const data = await decodeRaw(obj, ctx.bytes);
      const n = intKey(obj.val, 'N');
      const first = intKey(obj.val, 'First');
      if (!data || n == null || first == null || first > data.length) return null;
      const text = latin1(data);
      const words = text.slice(0, first).trim().split(/[\s\0]+/);
      if (words.length < 2 * n || words.some((x) => !/^\d+$/.test(x))) return null;
      const nums = words.map(Number);
      const objs = [];
      for (let i = 0; i < n; i++) {
        const from = first + nums[2 * i + 1];
        const to = i + 1 < n ? first + nums[2 * i + 3] : text.length;
        if (from > to || to > text.length) return null;
        objs.push({ num: nums[2 * i], body: text.slice(from, to) });
      }
      objs.end = obj.end;
      return objs;
    })());
  }
  return ctx.stms.get(key);
}

// The same read by regular expressions, as before the strict reader: for
// checks that only look for things, where reading more is the safe side.
async function lenientObjectStream(ctx, num, entry) {
  const s = await readStream(ctx.src, ctx.bytes, entry.offset, num);
  if (!s || (!ctx.untyped && !/\/Type\s*\/ObjStm\b/.test(s.dict))) return null;
  // What its objects say stays in memory (see checkUnpackedSizes).
  if (s.data.length > PADDED_RATIO * s.packed && (ctx.padded = (ctx.padded ?? 0) + s.data.length) > paddedLimit(ctx.src, MAX_PADDED)) throw padsTooFar();
  const get = (key) => +(new RegExp(`/${key}\\s+(\\d+)(?!\\d)(?!\\s+\\d+\\s+R)`).exec(s.dict)?.[1] ?? NaN);
  const n = get('N');
  const first = get('First');
  if (!Number.isInteger(n) || !Number.isInteger(first) || first > s.data.length) return null;
  const text = latin1(s.data);
  const nums = text.slice(0, first).trim().split(/\s+/).map(Number);
  if (nums.length < 2 * n || nums.some((x) => !Number.isInteger(x) || x < 0)) return null;
  const objs = [];
  for (let i = 0; i < n; i++) {
    const from = first + nums[2 * i + 1];
    const to = i + 1 < n ? first + nums[2 * i + 3] : text.length;
    if (from > to || to > text.length) return null;
    objs.push({ num: nums[2 * i], body: text.slice(from, to) });
  }
  return objs;
}

// The number an indirect /Length points to, as seen through `list`.
function lengthIn(ctx, list, num, gen) {
  const e = latestEntry(list, num);
  if (!e || e.free || e.ambiguous || e.stm != null || e.gen !== gen) return null;
  const obj = rawObject(ctx.src, e.offset);
  return obj && obj.num === num && obj.gen === gen && obj.end <= (list.end ?? ctx.src.length) && isIndex(obj.val) ? obj.val.v : null;
}

// Object `num` as seen through `list` (sections, newest first): { body,
// val, text, data } with body its raw text (stream data included) and val
// its parsed value, positions in text. null when unsure, or when it runs
// past list.end (where an earlier version ends).
async function objectOf(ctx, num, entry, list) {
  if (entry.ambiguous) return null;
  const limit = list.end ?? ctx.src.length;
  if (entry.stm != null) {
    const holder = latestEntry(list, entry.stm);
    if (!holder || holder.free || holder.ambiguous || holder.stm != null || holder.gen !== 0) return null;
    const objs = await objectStream(ctx, entry.stm, holder);
    const obj = objs?.[entry.idx];
    if (!obj || obj.num !== num || objs.end > limit) return null;
    const val = value(obj.body, 0);
    return val ? { body: obj.body, val, text: obj.body, data: null } : null;
  }
  const obj = rawObject(ctx.src, entry.offset, (n, g) => lengthIn(ctx, list, n, g));
  if (!obj || obj.num !== num || obj.gen !== entry.gen || obj.end > limit) return null;
  return { body: ctx.src.slice(obj.from, obj.end), val: obj.val, text: ctx.src, data: obj.data };
}

// Body of object `num` as seen through `list`, or null. With ctx.lenient
// it is read by regular expressions, as before the strict reader: the
// checks that use it only look for things (an opacity, a media box), and
// the strict reader gives up on objects pdf.js reads well, such as one with
// a comment or a repeated key.
async function objectBody(ctx, num, entry, list) {
  if (!ctx.lenient) return (await objectOf(ctx, num, entry, list))?.body ?? null;
  if (entry.ambiguous) return null;
  if (entry.stm != null) {
    const holder = latestEntry(list, entry.stm);
    if (!holder || holder.free || holder.ambiguous || holder.stm != null || holder.gen !== 0) return null;
    const obj = (await objectStream(ctx, entry.stm, holder))?.[entry.idx];
    return obj && obj.num === num ? obj.body : null;
  }
  const { src } = ctx;
  const head = new RegExp(`^${num}\\s+${entry.gen}\\s+obj\\b`).exec(src.slice(entry.offset, entry.offset + 32));
  if (!head) return null;
  const end = src.indexOf('endobj', entry.offset);
  return end < 0 ? null : src.slice(entry.offset + head[0].length, end);
}

// The /CA and /ca of page p's cover annotations that draw an appearance of
// their own, read from the raw annotation dicts (pdf.js applies them only to
// appearances it builds itself), as a.rawCA and a.rawCa. Left unset when the
// file cannot be read this way.
async function annotOpacity(p, rawIndex) {
  const list = p.annotations.filter((a) => a.hasAppearance && (COVER_TYPES.has(a.subtype) || LINE_MARKS.has(a.subtype)) && /^\d+R\d*$/.test(a.id || ''));
  if (!list.length) return;
  const raw = await rawIndex();
  if (!raw?.sections) return;
  for (const a of list) {
    const [, num, gen] = /^(\d+)R(\d*)$/.exec(a.id);
    const entry = latestEntry(raw.sections, +num);
    if (!entry || entry.free || (entry.stm == null && entry.gen !== (+gen || 0))) continue;
    const body = await objectBody(raw.ctx, +num, entry, raw.sections);
    if (body == null) continue;
    const top = topLevel(body);
    for (const [key, prop] of [['CA', 'rawCA'], ['ca', 'rawCa']]) {
      const m = new RegExp(`/${key}\\s+(?:(\\d+)\\s+(\\d+)\\s+R\\b|([+-]?(?:\\d+\\.?\\d*|\\.\\d+))(?![\\d.]))`).exec(top);
      if (!m) continue;
      let v = m[3];
      if (m[1] != null) {
        // An indirect number: read the object it points to.
        const e = latestEntry(raw.sections, +m[1]);
        const ref = e && !e.free && (e.stm != null || e.gen === +m[2]) ? await objectBody(raw.ctx, +m[1], e, raw.sections) : null;
        v = ref != null && /^\s*[+-]?(?:\d+\.?\d*|\.\d+)\s*$/.test(ref) ? ref.trim() : null;
      }
      if (v != null) a[prop] = Math.min(1, Math.max(0, +v));
    }
  }
}

// A layer's /Usage /View /ViewState takes effect only through an /AS entry
// of the default configuration (/D) for the View event with View among its
// categories: then it sets the layer on or off whatever /ON and /OFF say,
// and viewers such as Acrobat do so when they open the file. pdf.js applies
// the ViewState with or without such an entry, and never lets it switch a
// layer on, so a black box in a layer with ViewState /OFF that no /AS
// entry names was taken for hidden. Each layer with a ViewState is set
// here the way those viewers show it. Left to pdf.js if the raw catalog
// can't be read.
async function viewUsage(ocConfig, rawFile) {
  if (!ocConfig?.[Symbol.iterator]) return;
  const groups = [...ocConfig].filter(([, g]) => g?.usage?.view?.viewState);
  if (!groups.length) return;
  const objs = await rawFile.objs();
  const props = entry(objs, rootCatalog(rawFile.src(), objs), 'OCProperties');
  const as = entry(objs, entry(objs, props, 'D'), 'AS');
  const applied = new Set();
  for (const x of Array.isArray(as) ? as : []) {
    const u = deref(objs, x);
    if (!(u instanceof Map) || nameOf(entry(objs, u, 'Event')) !== 'View') continue;
    const cats = entry(objs, u, 'Category');
    if (!(Array.isArray(cats) ? cats : [cats]).some((c) => nameOf(deref(objs, c)) === 'View')) continue;
    const list = entry(objs, u, 'OCGs');
    for (const r of Array.isArray(list) ? list : [u.get('OCGs')]) if (r?.ref != null) applied.add(r.ref);
  }
  for (const [id, g] of groups) {
    const num = /^(\d+)R/.exec(id);
    const on = num && applied.has(+num[1]) ? g.usage.view.viewState === 'ON' : g.serializable?.visible;
    if (typeof on === 'boolean' && on !== g.visible) ocConfig.setVisibility(id, on, false);
  }
}

// A shape, stamp or text box that draws nothing (a stamp or text box with
// no stored appearance, which pdf.js does not make one for) leaves no
// marked content to tell its layer by, so its /OC is read from the raw
// objects and tested against the layer settings: a layer group, or an OCMD
// over groups with its /P policy (one with a /VE expression is left as
// shown). An annotation written inline in /Annots is found there by its
// subtype and /Rect. Sets a.rawOcHidden for one in a layer switched off.
async function annotLayer(p, rawFile, ocConfig) {
  if (!ocConfig || !p.ref) return;
  const drew = new Set([p.rects, p.shapes, p.strokes || [], p.images, p.runs].flatMap((l) => l.map((x) => x.annot)));
  const list = p.annotations.filter((a) => COVER_TYPES.has(a.subtype) && a.rect && !drew.has(a.id));
  if (!list.length) return;
  const objs = await rawFile.objs();
  const annots = entry(objs, objDict(objs, p.ref.num), 'Annots');
  const inline = Array.isArray(annots) ? annots.filter((x) => x instanceof Map) : [];
  const same = (r, s) => Array.isArray(r) && r.length === 4 && normRect(r).every((v, i) => Math.abs(v - s[i]) < 0.01);
  const ids = (v) => (Array.isArray(v) ? v : [v]).filter((x) => x?.ref != null).map((x) => `${x.ref}R`);
  for (const a of list) {
    const num = /^(\d+)R\d*$/.exec(a.id || '');
    const rect = normRect(a.rect);
    const d = num ? objDict(objs, +num[1]) : inline.find((x) => nameOf(x.get('Subtype')) === a.subtype && same(entry(objs, x, 'Rect'), rect));
    if (!(d instanceof Map) || d.get('OC')?.ref == null) continue;
    const oc = entry(objs, d, 'OC');
    if (!(oc instanceof Map)) continue;
    let info = { type: 'OCG', id: `${d.get('OC').ref}R` };
    if (nameOf(oc.get('Type')) === 'OCMD') {
      if (oc.has('VE')) continue;
      // /OCGs is one group or an array of them, the array maybe by reference.
      const g = oc.get('OCGs');
      const arr = entry(objs, oc, 'OCGs');
      const groups = ids(Array.isArray(arr) ? arr : g);
      if (!groups.length) continue;
      info = { type: 'OCMD', ids: groups, policy: nameOf(oc.get('P')), expression: null };
    }
    try {
      if (!ocConfig.isVisible(info)) a.rawOcHidden = true;
    } catch {
      // shown
    }
  }
}

// The top level of the first dictionary in body, with nested dicts left out
// (/MK, /BS and the like) and strings blanked, so a << or >> inside a
// literal string (with its escapes and balanced parentheses) or a hex string
// does not throw the depth off, and a /CA inside one is not read.
function topLevel(body) {
  let top = '';
  for (let i = 0, depth = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '(') {
      let j = i + 1;
      for (let n = 1; j < body.length; j++) {
        if (body[j] === '\\') j++;
        else if (body[j] === '(') n++;
        else if (body[j] === ')' && --n === 0) break;
      }
      i = j; // past the end when the string is never closed
      if (depth === 1) top += ' () ';
    } else if (body.startsWith('<<', i)) depth++, i++;
    else if (body.startsWith('>>', i)) {
      depth--, i++;
      if (depth <= 0) break;
    } else if (c === '<') {
      const j = body.indexOf('>', i);
      i = j < 0 ? body.length : j;
      if (depth === 1) top += ' <> ';
    } else if (depth === 1) top += c;
  }
  return top;
}

// Whether page p shows its whole MediaBox (no crop box cuts it down), read
// from the raw page object and the page tree above it. null when unknown.
async function shownWhole(raw, p) {
  if (!raw?.sections || !p.ref) return null;
  let num = p.ref.num;
  for (let depth = 0; depth < 32 && num != null; depth++) {
    const entry = latestEntry(raw.sections, num);
    const body = entry && !entry.free ? await objectBody(raw.ctx, num, entry, raw.sections) : null;
    if (body == null) return null;
    const m = closedValue(body, /\/MediaBox\s*(\[|\d+\s+\d+\s+R)/g);
    if (m) {
      const box = m.slice(1, -1).trim().split(/\s+/).map(Number);
      if (m[0] !== '[' || box.length !== 4 || box.some((v) => !Number.isFinite(v))) return null;
      return normRect(box).every((v, i) => Math.abs(v - p.view[i]) < 0.5);
    }
    const parent = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(body);
    num = parent ? +parent[1] : null;
  }
  return null;
}

// Object numbers referenced anywhere in some raw text (strings and stream
// data too, which only adds numbers): fn(num, name, at) for each, with the
// name written right before it, if any, and where the match starts. Loose
// on purpose: white space with NUL, comments between the parts and numbers
// written the way pdf.js still reads them (6 0R, 6.0 0 R, +6 0 R) count.
function looseRefs(text, fn) {
  // A comment runs to the end of its line, never shorter: otherwise a run
  // of % could be split into comments in exponentially many ways. A number
  // is read from its first digit or sign only.
  const re = /(?:\/([^\s\0()<>[\]{}/%]*)(?:[\s\0]|%[^\r\n]*(?![^\r\n]))*)?(?<![+\-.\d])([+\-.\d]+)(?:[\s\0]|%[^\r\n]*(?![^\r\n]))+[+\-.\d]+(?:[\s\0]|%[^\r\n]*(?![^\r\n]))*R/g;
  for (const m of text.matchAll(re)) {
    const num = pdfNumber(m[2]);
    if (Number.isInteger(num) && num >= 0) fn(num, m[1], m.index);
  }
}

// The refs inside a parsed value.
function refsIn(v, out = []) {
  if (v.t === 'ref') out.push(v);
  else if (v.t === 'array') for (const x of v.items) refsIn(x, out);
  else if (v.t === 'dict') for (const x of v.map.values()) refsIn(x, out);
  return out;
}

// A parsed value written out the same way whatever its spacing, key order
// or name escapes; a page dictionary without its top-level /Annots.
function canon(v, text) {
  if (v.t === 'dict') {
    const keys = [...v.map.keys()].sort();
    return `<<${keys.map((k) => `${JSON.stringify(k)} ${canon(v.map.get(k), text)}`).join(' ')}>>`;
  }
  if (v.t === 'array') return `[${v.items.map((x) => canon(x, text)).join(' ')}]`;
  if (v.t === 'ref') return `${v.v} ${v.gen} R`;
  if (v.t === 'name') return `/${JSON.stringify(v.v)}`;
  return text.slice(v.s, v.e);
}
const pageWithoutAnnots = (obj) => {
  if (obj.val.t !== 'dict' || obj.data) return null;
  const map = new Map(obj.val.map);
  map.delete('Annots');
  return canon({ ...obj.val, map }, obj.text);
};
const isPageDict = (obj) => obj.val.t === 'dict' && !obj.data && obj.val.map.get('Type')?.t === 'name' && obj.val.map.get('Type').v === 'Page';

// Whether pdf.js may start reading the file cut at `end` (and `length`
// bytes long, as pdf.js gets it) from another cross-reference section than
// `start`, the one its last startxref names. It does for a linearized
// file: from the section right after the first object. Unsure is yes.
function otherStart(src, end, length, start) {
  const text = src.slice(0, Math.min(end, 65536));
  let p = 0;
  for (;;) {
    while (p < text.length && PDF_WS.has(text.charCodeAt(p))) p++;
    if (text[p] !== '%') break;
    while (p < text.length && text[p] !== '\n' && text[p] !== '\r') p++;
  }
  const a = tok(text, p);
  const b = a && tok(text, a.e);
  const c = b && tok(text, b.e);
  if (!c) return true;
  if (a.t !== 'num' || b.t !== 'num' || !Number.isInteger(a.v) || !Number.isInteger(b.v) || c.t !== 'kw' || c.v !== 'obj') return false;
  const v = value(text, c.e);
  if (!v) return /Linearized|#/.test(text.slice(c.e, c.e + 4096));
  const lin = v.t === 'dict' ? v.map.get('Linearized') : null;
  if (lin?.t !== 'num' || !(lin.v > 0)) return false;
  const len = v.map.get('L');
  if (isIndex(len) && len.v !== length) return false; // not used as linearized
  // pdf.js looks for `endobj` in the first 1024 bytes and starts after it.
  const at = text.slice(0, 1024).indexOf('endobj');
  if (at < 0) return true;
  let q = at + 6;
  while (/[ \t\r\n]/.test(text[q] || '')) q++;
  return q !== start;
}

// Object headers (`num gen obj`) and cross-reference stream markers in the
// raw text, as a reader that rebuilds a broken table by scanning the file
// finds them (pdf.js does on a bad entry, or when the last page can't be
// loaded): ctx.heads, num -> [[offset, gen], ...] in file order, and
// ctx.marks, offsets of `/XRef` followed by a non-letter.
function scanHeaders(ctx) {
  if (ctx.heads) return;
  ctx.heads = new Map();
  for (const m of ctx.src.matchAll(/\b(\d+)\s+(\d+)\s+obj\b/g)) {
    const num = +m[1];
    if (!ctx.heads.has(num)) ctx.heads.set(num, []);
    ctx.heads.get(num).push([m.index, +m[2]]);
  }
  ctx.marks = [];
  for (const m of ctx.src.matchAll(/\/XRef/g)) if (ctx.src.charCodeAt(m.index + 5) < 64) ctx.marks.push(m.index);
}

// Whether pdf.js still reads object num as `entry` (the newest in `list`)
// gives it, up to same(a, b), if it rebuilds the table by scanning the
// file cut at `end` (it does when the table is broken, or the first or
// last page can't be loaded). A scan takes the last `num gen obj` header,
// so that must be the entry, all headers with the same generation; an
// object in an object stream is then the oldest listing, so all listings
// must read the same. A free or missing object must have neither.
async function stableEntry(ctx, list, end, num, entry, same) {
  const heads = (ctx.heads.get(num) || []).filter(([at]) => at < end);
  const listed = list.map((s) => s.entries.get(num)).filter(Boolean);
  if (!entry || entry.free) return !heads.length && !listed.some((e) => e.stm != null);
  if (entry.stm == null) return heads.length > 0 && heads[heads.length - 1][0] === entry.offset && heads.every(([, gen]) => gen === entry.gen);
  if (heads.length || listed.some((e) => e.free || e.stm == null || e.ambiguous)) return false;
  const holders = new Set(listed.map((e) => e.stm));
  for (const stm of holders) {
    const h = latestEntry(list, stm);
    if (!h || h.stm != null || !(await stableEntry(ctx, list, end, stm, h, null))) return false;
  }
  if (listed.length === 1) return true;
  const newest = await objectOf(ctx, num, entry, list);
  if (!newest) return false;
  for (const e of listed.slice(1)) {
    const o = await objectOf(ctx, num, e, list);
    if (!o || !(await same(newest, o))) return false;
  }
  return true;
}

// Whether the version of the file that ends at `end` (its sections `list`,
// `length` bytes as pdf.js gets it) is read by pdf.js from the same
// cross-reference entries as here: starting from the same section, not encrypted, every
// entry in use pointing below `end` at a matching `num gen obj` (or into
// an object stream that does), no stray cross-reference streams.
function trustedView(ctx, list, end, length) {
  if (list.some((s) => s.encrypt) || otherStart(ctx.src, end, length, list[0].at)) return false;
  scanHeaders(ctx);
  if (ctx.marks.filter((at) => at < end).length !== list.reduce((n, s) => n + s.streams, 0)) return false;
  const seen = new Set();
  for (const s of list) {
    for (const [num, e] of s.entries) {
      if (seen.has(num)) continue;
      seen.add(num);
      if (e.free) continue;
      if (num === 0) return false;
      if (e.stm != null) {
        const h = latestEntry(list, e.stm);
        if (!h || h.free || h.stm != null || h.gen !== 0 || h.offset >= end) return false;
        continue;
      }
      if (e.offset >= end) return false;
      const a = tok(ctx.src, e.offset);
      const b = a && tok(ctx.src, a.e);
      const c = b && tok(ctx.src, b.e);
      if (!c || a.s !== e.offset || a.v !== num || b.t !== 'num' || b.v !== e.gen || c.t !== 'kw' || c.v !== 'obj') return false;
    }
  }
  return true;
}

// The sections before and after `cut`, when both the current file and the
// earlier version it ends are read by pdf.js from the very entries read
// here (see trustedView), and the earlier version's own chain, read from
// its own end, is the one found here. null otherwise.
function splitAt(ctx, sections, cut, own) {
  const before = sections.filter((x) => x.at < cut);
  const after = sections.filter((x) => x.at >= cut);
  before.end = cut; // objects of the earlier version must end inside it
  if (!before.length || !after.length || ctx.untrusted) return null;
  if (!own || own.length !== before.length || own.some((s, i) => s.at !== before[i].at)) return null;
  ctx.trustNow ??= trustedView(ctx, sections, ctx.src.length, ctx.fileLength ?? ctx.src.length);
  if (!ctx.trustNow || !trustedView(ctx, before, cut, cut)) return null;
  return { before, after };
}

async function ownSections(ctx, cut) {
  try {
    return await readSections(ctx.src.slice(0, cut), ctx.bytes.subarray(0, cut));
  } catch {
    return null;
  }
}

// Resource categories whose entries are looked up by name: a page
// dictionary used as one of these maps draws what its /Annots names.
const NAME_MAPS = new Set(['XObject', 'Font', 'ExtGState', 'ColorSpace', 'Pattern', 'Shading', 'Properties', 'CharProcs']);

async function onlyAddsAnnotations(ctx, sections, cut) {
  if (!sections) return false;
  const split = splitAt(ctx, sections, cut, await ownSections(ctx, cut));
  if (!split) return false;
  const { before, after } = split;
  // Object numbers referenced in the earlier version (refs), and the names
  // written right before references anywhere (names: num -> Set).
  let scanned;
  const scan = async () => {
    if (scanned !== undefined) return scanned;
    const refs = new Set();
    const names = new Map();
    const add = (earlier) => (num, name, at) => {
      if (earlier(at)) refs.add(num);
      if (name == null) return;
      if (!names.has(num)) names.set(num, new Set());
      names.get(num).add(name.replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))));
    };
    looseRefs(ctx.src, add((at) => at < cut));
    // References inside object streams, of the earlier version and later.
    scanned = null;
    for (const [list, earlier] of [[before, true], [after, false]]) {
      const stms = new Set();
      for (const s of list) for (const e of s.entries.values()) if (e.stm != null) stms.add(e.stm);
      for (const stm of stms) {
        const holder = latestEntry(earlier ? before : sections, stm);
        if (!holder || holder.free || holder.stm != null) return null;
        const objs = await objectStream(ctx, stm, holder);
        if (!objs) return null;
        for (const o of objs) looseRefs(o.body, add(() => earlier));
      }
    }
    return (scanned = { refs, names });
  };
  // Same bytes, or a page dictionary that differs in its own /Annots entry
  // only, as long as it is never used as a map of named resources (it
  // would then draw what its /Annots names).
  const same = async (a, b, num) => {
    if (a.body === b.body) return true;
    if (!isPageDict(a) || !isPageDict(b) || pageWithoutAnnots(a) !== pageWithoutAnnots(b)) return false;
    const s = await scan();
    return !!s && ![...(s.names.get(num) || [])].some((name) => NAME_MAPS.has(name));
  };
  // The earlier version is not opened at all, so every object in it, and
  // in the current file, must be read the same if pdf.js scans the file.
  for (const [list, end] of [[before, cut], [sections, ctx.src.length]]) {
    const nums = new Set(ctx.heads.keys());
    for (const s of list) for (const num of s.entries.keys()) nums.add(num);
    for (const num of nums) if (!(await stableEntry(ctx, list, end, num, latestEntry(list, num), (a, b) => same(a, b, num)))) return false;
  }
  const changed = new Set(after.flatMap((x) => [...x.entries.keys()]));
  for (const num of changed) {
    if (num === 0) continue;
    const now = latestEntry(after, num);
    const was = latestEntry(before, num);
    if (now.free) {
      if (!now.ambiguous && (!was || (was.free && !was.ambiguous))) continue; // free before and after
      return false;
    }
    const newObj = await objectOf(ctx, num, now, sections);
    if (!newObj) return false;
    if (!was || was.free) {
      // New: fine if the earlier version never referred to it.
      if (was?.ambiguous) return false;
      const s = await scan();
      if (!s || s.refs.has(num)) return false;
      continue;
    }
    const oldObj = await objectOf(ctx, num, was, before);
    if (!oldObj || !(await same(oldObj, newObj, num))) return false;
    // A page that lost an annotation (and the text it holds) did not only add.
    if (oldObj.body !== newObj.body && isPageDict(oldObj)) {
      const annots = (o) => refsIn(o.val.map.get('Annots') || { t: 'null' }).map((r) => `${r.v} ${r.gen}`);
      const kept = new Set(annots(newObj));
      if (annots(oldObj).some((k) => !kept.has(k))) return false;
    }
  }
  return true;
}

// Pages of an earlier version (the file cut at `cut`) that are drawn from
// exactly the same objects as now: a function (async, n -> bool) telling
// whether page n's text needs no second read, as it can only come out the
// same. Page n of both versions must be the same object, and every object
// it reaches (contents, resources, fonts, the page tree nodes above it, but
// not its annotations or the other pages) must have the same bytes in both.
// null when either version may be read differently by pdf.js (see splitAt).
async function unchangedPages(ctx, sections, cut, old, doc) {
  if (!ctx || !sections) return null;
  const split = splitAt(ctx, sections, cut, await ownSections(ctx, cut));
  if (!split) return null;
  const { before, after } = split;
  const end = ctx.src.length;
  const changed = new Set(after.flatMap((x) => [...x.entries.keys()]));
  const objects = new Map(); // num -> Promise of the current object (or null)
  const current = (num) => {
    if (!objects.has(num)) {
      const e = latestEntry(sections, num);
      objects.set(num, e && !e.free && !e.ambiguous ? objectOf(ctx, num, e, sections) : Promise.resolve(null));
    }
    return objects.get(num);
  };
  // Whether object num differs from before. The page object itself is
  // compared without its own /Annots; any other use compares every byte.
  const dirty = new Map();
  const isDirty = (num, asPage) => {
    const key = `${asPage ? 'p' : 'o'}${num}`;
    if (!dirty.has(key)) {
      dirty.set(key, (async () => {
        const now = latestEntry(sections, num);
        const was = latestEntry(before, num);
        const same = (x, y) => x.body === y.body || (asPage && pageWithoutAnnots(x) != null && pageWithoutAnnots(x) === pageWithoutAnnots(y));
        if (!(await stableEntry(ctx, sections, end, num, now, same)) || !(await stableEntry(ctx, before, cut, num, was, same))) return true;
        if (!changed.has(num) && !(now?.stm != null && changed.has(now.stm))) return false;
        if (now?.ambiguous || was?.ambiguous) return true;
        const gone = (e) => !e || e.free;
        if (gone(now) || gone(was)) return !(gone(now) && gone(was));
        const a = await current(num);
        const b = await objectOf(ctx, num, was, before);
        if (!a || !b) return true;
        if (a.body === b.body) return false;
        if (!asPage) return true;
        const x = pageWithoutAnnots(a);
        return x == null || x !== pageWithoutAnnots(b);
      })());
    }
    return dirty.get(key);
  };
  // Objects a value leads to, by role: the page's own /Annots and a tree
  // node's /Kids (reached through /Parent) are not followed; anything
  // reached any other way is followed in full.
  const next = (val, role) => {
    if (role === 'other' || val.t !== 'dict') return refsIn(val).map((x) => [x, 'other']);
    const out = [];
    for (const [k, v] of val.map) {
      if ((role === 'page' && k === 'Annots') || (role === 'node' && k === 'Kids')) continue;
      if (k === 'Parent' && v.t === 'ref') out.push([v, 'node']);
      else for (const x of refsIn(v)) out.push([x, 'other']);
    }
    return out;
  };
  // A ref whose generation is not the entry's fails to load in pdf.js.
  const genOk = (list, num, gen) => {
    const e = latestEntry(list, num);
    return !e || e.free || (e.stm != null ? gen === 0 : e.gen === gen);
  };
  return async (n, m = n) => {
    if (m == null || m > doc.numPages) return false;
    const [a, b] = await Promise.all([old.getPage(n), doc.getPage(m)]);
    if (!a.ref || !b.ref || a.ref.num !== b.ref.num || a.ref.gen !== b.ref.gen) return false;
    const seen = new Set([`page ${a.ref.num}`]);
    const queue = [[a.ref.num, a.ref.gen, 'page']];
    while (queue.length) {
      const [num, gen, role] = queue.pop();
      if (!genOk(sections, num, gen) || !genOk(before, num, gen)) return false;
      if (await isDirty(num, role === 'page')) return false;
      const obj = await current(num);
      if (!obj) {
        // Not an object now: fine only if there is no entry for it at all.
        const e = latestEntry(sections, num);
        if (e && !e.free) return false;
        continue;
      }
      for (const [ref, r] of next(obj.val, role)) {
        const key = `${r} ${ref.v} ${ref.gen}`;
        if (!seen.has(key)) seen.add(key), queue.push([ref.v, ref.gen, r]);
      }
    }
    return true;
  };
}

// Which current page an earlier version's page n became, or null if it was
// deleted. A save that inserts, deletes or moves pages keeps the page
// objects, so a page is followed by its object; a page whose object is not
// in the current version is compared with the page at the same number,
// unless that page is another earlier page moved there.
function pageCounterpart(old, doc) {
  const sameRef = (a, b) => a && b && a.num === b.num && a.gen === b.gen;
  const indexOf = async (d, ref) => {
    if (!ref) return null;
    const i = await d.getPageIndex(ref).catch(() => -1);
    if (!(i >= 0) || i >= d.numPages) return null;
    const page = await d.getPage(i + 1).catch(() => null);
    return page && sameRef(page.ref, ref) ? i + 1 : null;
  };
  return async (n) => {
    const ref = (await old.getPage(n)).ref;
    const m = await indexOf(doc, ref);
    if (m != null) return m;
    if (n > doc.numPages) return null;
    const now = (await doc.getPage(n)).ref;
    if (now && !sameRef(now, ref) && (await indexOf(old, now)) != null) return null;
    return n;
  };
}

async function checkRevisions(pdfjs, bytes, doc, info, out, getFinalText, images = null, busyNow = new Set()) {
  let eofs = findEOFs(bytes);
  // Text after the last marker is ignored; the last marker is the current file.
  const last = eofs.length ? eofs[eofs.length - 1] : bytes.length;
  let earlier = eofs.filter((e) => e < last);
  if (info?.IsLinearized && earlier.length) earlier = earlier.slice(1); // the first marker belongs to the linear header
  earlier = earlier.slice(-MAX_REVISIONS);
  if (!earlier.length) return 1;

  // The raw objects, read once: to settle a save that only added
  // annotations, and to tell which pages an earlier version shares with the
  // current one. The first is not tried on a linearized file.
  const head = bytes.subarray(0, last);
  // pdf.js gets the whole file: an object or startxref after the last
  // marker could make it read objects other than the ones read here.
  const tail = latin1(bytes.subarray(last));
  const ctx = { src: latin1(head), bytes: head, stms: new Map(), fileLength: bytes.length, untrusted: /obj|xref/.test(tail) };
  let sections = null;
  try {
    sections = await readSections(ctx.src, head);
  } catch {
    sections = null;
  }
  const annotSections = info?.IsLinearized ? null : sections;
  // Per-page text of the current version, to skip pages that did not change.
  // Read on the first page that needs it: not at all when every earlier page
  // is drawn from the same objects as now.
  let finalText = null;
  let finalRead = null;
  let finalError = null; // a current page whose text can't be read fails the check, as before
  const needFinalText = async () => {
    try {
      finalText ??= await (finalRead ??= getFinalText());
    } catch (err) {
      finalError = err;
      throw err;
    }
  };
  // The words, split back out of the text (a word holds no white space).
  const finalWords = (n) => (finalText[n - 1] ? finalText[n - 1].split(' ') : []);

  let loaded = 0;
  const seen = new Set(); // recovered text already reported (page|text)
  for (let r = 0; r < earlier.length; r++) {
    let same = false;
    try {
      same = await onlyAddsAnnotations(ctx, annotSections, earlier[r]);
    } catch {
      same = false;
    }
    if (same) {
      loaded++;
      continue;
    }
    let old;
    try {
      old = await openDocument(pdfjs, bytes.slice(0, earlier[r]));
    } catch {
      continue;
    }
    // An earlier version can open and still be broken further in (a cut
    // inside an object, a page tree pointing at objects written later).
    // Collect its findings first and drop them all if any page fails.
    const found = [];
    // Its pages with too many drawing instructions to read (see tooBusy).
    const busyOld = [];
    let oldRaw = null;
    const oldBusy = async (num) => tooBusy((oldRaw ??= rawView(bytes.subarray(0, earlier[r]))), num);
    let imageFound = [];
    try {
      let shared = null;
      try {
        shared = await unchangedPages(ctx, sections, earlier[r], old, doc);
      } catch {
        shared = null;
      }
      const counterpart = pageCounterpart(old, doc);
      const oldOf = new Map(); // current page -> the earlier page it was
      for (let n = 1; n <= old.numPages; n++) {
        const m = await counterpart(n);
        if (m != null) oldOf.set(m, n);
        // Comments and field values: not in the text, and not covered by
        // `shared` (which ignores /Annots), so compared on every page.
        const oldNotes = await annotWords(old, n);
        if (oldNotes.length) {
          const gone = removedWords(oldNotes, m != null ? await annotWords(doc, m) : []);
          if (gone.length) found.push({ n, m, removed: gone, notes: true });
        }
        // Same objects as now: the text is the current page's, skipped below.
        if (shared && (await shared(n, m).catch(() => false))) continue;
        // The current page was not read, so there is nothing to compare with.
        if (m != null && busyNow.has(m)) continue;
        if (await oldBusy((await old.getPage(n)).ref?.num)) {
          busyOld.push({ n, m });
          continue;
        }
        const oldWords = await pageWords(old, n);
        if (!oldWords.length) continue;
        await needFinalText();
        if (m != null && oldWords.map((x) => x.w).join(' ') === finalText[m - 1]) continue;
        const now = new Map();
        if (m != null) for (const w of finalWords(m)) for (const k of wordKey(w)) now.set(k, (now.get(k) || 0) + 1);
        const removed = [];
        for (const ow of oldWords) {
          const keys = wordKey(ow.w);
          if (keys.every((k) => (now.get(k) || 0) > 0)) for (const k of keys) now.set(k, now.get(k) - 1);
          else removed.push(ow);
        }
        if (!removed.length) continue;
        found.push({ n, m, removed });
      }
      if (images) imageFound = await compareVersionImages(pdfjs, images, old, earlier[r], oldOf, oldBusy).catch(() => []);
    } catch {
      if (finalError) throw finalError;
      continue;
    } finally {
      await closeDocument(old);
    }
    loaded++;
    for (const { n: was, m } of busyOld) {
      const n = m ?? was;
      const key = `busy|${m == null ? 'gone|' : ''}${n}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        check: 'revisions',
        severity: 'warn',
        page: m,
        rect: null,
        title: busyTitle(n),
        detail: `An earlier version of ${m == null ? 'this page, since deleted,' : 'this page'} saved in the file holds more than ${MAX_PAGE_OPS.toLocaleString('en-US')} drawing instructions (lines, curves, fills and the like), too many for pdf.js to read without risk of freezing or crashing the tab, so it was not compared with the current version. Words removed from it since were not checked.`,
        fix: BUSY_FIX,
      });
    }
    for (const f of imageFound) {
      const key = `img|${f.severity}|${f.page}|${JSON.stringify(f.rects || null)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(f);
    }
    for (const { n: was, m, removed, notes } of found) {
      const recovered = removed.map((x) => x.w).join(' ');
      const exists = m != null;
      // The current page number, or the earlier one for a deleted page.
      const n = exists ? m : was;
      const key = `${notes ? 'note|' : ''}${exists ? '' : 'gone|'}${n}|${recovered}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let box = null;
      for (const x of removed) if (x.box) box = union(box, x.box);
      if (notes) {
        out.push({
          check: 'revisions',
          severity: 'leak',
          page: exists ? n : null,
          rect: exists && box ? round2(box) : null,
          ...removedNotesCopy(n, removed, exists),
          fix: REVISION_FIX,
          recovered,
        });
        continue;
      }
      out.push({
        check: 'revisions',
        severity: 'leak',
        page: exists ? n : null,
        rect: exists ? round2(box) : null,
        title: exists
          ? `Earlier version of page ${n} still has removed text`
          : `Page ${n} was deleted but is still in an earlier version`,
        detail: `The file still contains an earlier saved version, and ${plural(removed.length, 'word')} on ${exists ? 'this page' : 'that page'} ${removed.length === 1 ? 'is' : 'are'} not in the current version. PDF editors often add changes to the end of the file instead of rewriting it, so anyone can cut the file back to the earlier version and read ${removed.length === 1 ? 'it' : 'them'}.`,
        fix: REVISION_FIX,
        recovered,
      });
    }
  }
  if (images?.skipped.size) {
    out.push({
      check: 'revisions',
      severity: 'warn',
      page: null,
      rect: null,
      title: `Some changed images on ${plural(images.skipped.size, 'page')} not compared with earlier versions`,
      detail: `Only the first ${REVIMG_PAIRS} images that changed between saved versions are compared, within a fixed amount of decoding work and time, so a long file stays quick to check. On the rest, an earlier version of an image may still show what black bars in the current version cover.`,
      fix: REVISION_FIX,
    });
  }
  return 1 + loaded;
}

// ---- page content no version draws
//
// A tool that rewrites a page without the redacted text can leave the old
// content stream in the file: it writes a new stream for the page and never
// drops the old one (pdf-lib and other writers that do not collect unused
// objects). No page, and no earlier version, draws it any more, so no viewer
// shows it, but its text is there for anyone who reads the file with a PDF
// tool or a text editor. Objects are followed from every trailer and every
// cross-reference stream, through every saved copy of each object, so
// content an earlier version still draws is left to the comparison above.
// A stream nothing reaches that reads as page content (text operators, no
// image, font or other stream type) is compared by its words with the pages
// as they show now and with the text of the content they draw, in its raw
// bytes; words in neither are a leak.

const UNUSED_SCAN = 200000; // objects followed per document
const UNUSED_STREAMS = 200; // unused streams read per document
const UNUSED_DRAWN = 5000; // drawn content streams read to compare against
const UNUSED_REPORT = 20; // unused streams reported one by one
const UNUSED_FIX =
  'Save as a new file with a tool that drops unused objects (in Acrobat: Save as Other > Optimized PDF with "Discard unused objects" ticked, or Remove hidden information), then check the new file.';

const refNums = (text, add) => {
  for (const m of text.matchAll(/(?<![\d.])(\d+)\s+\d+\s+R(?![\w#])/g)) add(+m[1]);
};

// A stream dict that can be page content: no type, or a form XObject.
// /Type and /Subtype may be references to the name (followed in `objs`).
const contentLike = (dict, objs) =>
  !/\/(?:Length[123]|Width|Height|N|FunctionType|ShadingType|PatternType)(?![\w#.+-])/.test(dict) &&
  (!/\/Subtype(?![\w#.+-])/.test(dict) || isForm(objs, dict)) &&
  (!/\/Type(?![\w#.+-])/.test(dict) || nameIs(objs, dict, 'Type', 'XObject'));

// Strings a content stream shows, or null when it shows none.
const shownText = (data) => (/\bBT\b/.test(data) && /\bET\b/.test(data) && /(?:Tj|TJ|'|")/.test(data) ? shownStrings(data) : null);

// Form XObjects that a resource dict lists but nothing draws: a tool that
// rewrote the page without the "/Fx0 Do" that drew the redacted text, and
// left /Fx0 in the page's /Resources. Such a form is reached from the
// trailer, so the walk above counts it as used. A form counts here only
// when every reference to it, in every saved copy of every object, is an
// entry of an /XObject dict, and no stream the file still uses draws any
// of the names it is listed under. When there are too many streams to
// read, none counts.
async function undrawnForms(objs, reached, stream) {
  const none = new Set();
  const listed = new Map(); // form object number -> names it is listed under
  const elsewhere = new Set();
  const dictObjs = new Set(); // objects that are an /XObject dict by reference
  const bodies = (o) => [o.body, ...(o.older || [])];
  // "/Fx#30" and "/Fx0" are one name.
  const name = (s) => s.replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  for (const num of reached) {
    const o = objs.get(num);
    if (o) for (const b of bodies(o)) for (const m of b.matchAll(/\/XObject\s+(\d+)\s+\d+\s+R\b/g)) dictObjs.add(+m[1]);
  }
  const list = (d) => {
    for (const r of d.matchAll(/\/([^\s/<>[\]()]+)(?:\s+|(?=\d\s))(\d+)\s+\d+\s+R\b/g)) (listed.get(+r[2]) ?? listed.set(+r[2], new Set()).get(+r[2])).add(name(r[1]));
  };
  for (const num of reached) {
    const o = objs.get(num);
    if (!o) continue;
    for (let b of bodies(o)) {
      if (dictObjs.has(num)) {
        const open = b.indexOf('<<');
        const d = open >= 0 && balancedDict(b, open);
        if (d) {
          list(d);
          b = b.replace(d, ' ');
        }
      }
      // Take every dict out of b in one pass: one inside another goes with it.
      let rest = '', at = 0;
      for (const [d, , from] of dictsAfter(b, /\/XObject\s*<</g, objs)) {
        list(d);
        if (from < at) continue;
        rest += b.slice(at, from) + ' ';
        at = from + d.length;
      }
      b = rest + b.slice(at);
      refNums(b.replace(/\/XObject\s+\d+\s+\d+\s+R\b/g, ' '), (n) => elsewhere.add(n));
    }
  }
  const forms = [...listed].filter(([n]) => !elsewhere.has(n) && isForm(objs, objs.get(n)?.body) && objs.get(n).stream != null);
  if (!forms.length) return none;
  const drawn = new Set();
  let n = 0;
  for (const num of reached) {
    const o = objs.get(num);
    // A form with an inline shading or function in its resources is not
    // contentLike, but it still draws.
    if (o?.stream == null || !(contentLike(o.body, objs) || /\/PatternType(?![\w#.+-])/.test(o.body) || isForm(objs, o.body)) || attachedFiles(objs)(num, o.body)) continue;
    if (++n > UNUSED_DRAWN) return none;
    const data = await stream(num);
    if (data == null) return none;
    for (const m of data.matchAll(/\/([^\s/<>[\]()]+)\s*Do\b/g)) drawn.add(name(m[1]));
  }
  return new Set(forms.filter(([, names]) => ![...names].some((x) => drawn.has(x))).map(([num]) => num));
}

// Text in the private app data of pages and forms: the /PieceInfo dict in
// which Illustrator, Acrobat and other apps keep their own copy of what
// they edit (Illustrator's /Private streams, for one). No viewer draws it.
// Its strings are read as text strings, its streams as page content when
// they show text; a stream that does not decode is skipped. Up to `limit`
// streams are read. The words of each string or stream, and the numbers
// of the streams read. Illustrator's /AIPDFPrivateData blocks are its own
// native file, compressed with no /Filter: binary that holds "BT", "Tj" and
// "(" by chance, so a stream with many control bytes is not read as content.
// The data of inline images (BI, a dict of printable text, ID ... EI) is
// left out of the count: their bytes are binary, the text around them not.
const INLINE_DICT = 2048; // most characters of the dict between BI and ID
const withoutInlineImages = (data) => {
  const next = (re, from) => {
    re.lastIndex = from;
    return re.exec(data);
  };
  const start = /(?:^|\s)BI\s/g, dataStart = /\sID\s/g, end = /\sEI(?=[\s%/[<(]|$)/g, binary = /[^\t\n\f\r\x20-\x7e]/g;
  let out = '', at = 0;
  // The next ID and the next binary character, kept until passed.
  let id = null, bin = null;
  for (let bi, from = 0; (bi = next(start, from)); ) {
    const dict = start.lastIndex;
    if (!id || id.index < dict) id = next(dataStart, dict);
    if (!id) break;
    if (!bin || bin.index < dict) bin = next(binary, dict) ?? { index: Infinity };
    from = bi.index + 1;
    if (id.index - dict > INLINE_DICT || bin.index < id.index) continue;
    const ei = next(end, id.index + id[0].length);
    if (!ei) break;
    out += data.slice(at, bi.index) + ' ';
    at = from = end.lastIndex;
  }
  return out + data.slice(at);
};
const binaryData = (data) => {
  const d = withoutInlineImages(data);
  return (d.match(/[\x01-\x08\x0b\x0e-\x1f\x7f]/g)?.length ?? 0) > 0.05 * d.length;
};
const PIECE_DEPTH = 8; // dicts and arrays followed inside one /PieceInfo
const PIECE_SKIP = /\/(?:LastModified|CreationDate|ModDate)(?![\w#.+-])\s*$/;
async function pieceInfoText(objs, reached, stream, limit) {
  const texts = [];
  const streams = new Set();
  const seen = new Set();
  const words = (strs) => {
    const all = strs.join('');
    const printable = all.replace(/[^\x20-\x7e\xa0-\xffĀ-￿]/g, '').length;
    if (!all.trim() || printable < 0.9 * all.length) return;
    const ws = strs.flatMap((t) => t.split(/\s+/)).filter(Boolean).map((w) => ({ w }));
    if (ws.length) texts.push(ws);
  };
  const walk = async (text, depth) => {
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === '(' || (c === '<' && text[i + 1] !== '<')) {
        const s = readPdfString(text, i);
        if (!s) return;
        // Dates and ids say nothing: only strings of words with letters
        // and no digits are compared.
        if (!PIECE_SKIP.test(text.slice(Math.max(0, i - 24), i))) {
          const t = decodeTextString(s.raw);
          if (/\p{L}/u.test(t) && /^[\s\p{L}\p{M}\p{P}]*$/u.test(t)) words([t]);
        }
        i = s.end - 1;
        continue;
      }
      if (c === '<') {
        i++;
        continue;
      }
      const ref = /^(\d+)\s+\d+\s+R(?![\w#])/.exec(text.slice(i, i + 24));
      if (!ref || (i > 0 && /[\w#.+-]/.test(text[i - 1]))) continue;
      i += ref[0].length - 1;
      const num = +ref[1];
      const o = objs.get(num);
      if (!o || seen.has(num)) continue;
      seen.add(num);
      if (o.stream != null) {
        if (streams.size >= limit) continue;
        streams.add(num);
        const data = await stream(num);
        const shown = data && !binaryData(data) && shownText(data);
        if (shown?.length) words(shown);
      } else if (depth < PIECE_DEPTH) await walk(o.body, depth + 1);
    }
  };
  for (const num of reached) {
    const body = objs.get(num)?.body;
    if (!body || !/\/PieceInfo(?![\w#.+-])/.test(body)) continue;
    if (!/\/Type\s*\/Page(?![\w#.+-])/.test(body) && !isForm(objs, body)) continue;
    const d = dictEntry(objs, body, 'PieceInfo');
    if (d) await walk(d, 0);
  }
  return { texts, streams };
}

async function checkUnusedContent(raw, getFinalText, out) {
  const src = raw.src();
  if (encrypted(src)) return;
  const objs = await raw.objs();
  if (objs.size > UNUSED_SCAN) return;
  // Roots: every trailer dict and every cross-reference stream.
  const reached = new Set();
  const todo = [];
  const add = (n) => {
    if (!reached.has(n)) {
      reached.add(n);
      todo.push(n);
    }
  };
  let roots = 0;
  for (const [d] of dictsAfter(src, /\btrailer\s*<</g, objs)) {
    if (/\/Root(?![\w#.+-])/.test(d)) {
      roots++;
      refNums(d, add);
    }
  }
  for (const [num, o] of objs) {
    if (o.stream != null && /\/Type\s*\/XRef(?![\w#.+-])/.test(o.body)) {
      roots++;
      add(num);
    }
  }
  // A file pdf.js had to rebuild has nothing to follow from: unknown.
  if (!roots) return;
  while (todo.length) {
    const o = objs.get(todo.pop());
    if (!o) continue;
    refNums(o.body, add);
    for (const b of o.older || []) refNums(b, add);
  }

  const stream = async (num) => {
    const o = objs.get(num);
    const s = o?.stream != null ? await readStream(src, raw.bytes, o.stream, num, objs).catch(() => null) : null;
    return s ? latin1(s.data) : null;
  };
  const words = (strs) => strs.flatMap((t) => t.split(/\s+/)).filter(Boolean).map((w) => ({ w }));
  const listedOnly = await undrawnForms(objs, reached, stream);
  let read = 0;
  const found = [];
  let finalWords = null;
  for (const [num, o] of objs) {
    if (o.stream == null || (reached.has(num) && !listedOnly.has(num)) || !contentLike(o.body, objs) || attachedFiles(objs)(num, o.body)) continue;
    if (++read > UNUSED_STREAMS) break;
    const data = await stream(num);
    const shown = data && shownText(data);
    if (!shown?.length) continue;
    // Text in a font with its own encoding (two-byte glyph ids, subsets
    // numbered from 1) reads as control characters: not words to compare.
    const all = shown.join('');
    const printable = all.replace(/[^\x20-\x7e\xa0-\xffĀ-￿]/g, '').length;
    if (!all.trim() || printable < 0.9 * all.length) continue;
    const ws = words(shown);
    if (!ws.length) continue;
    finalWords ??= (await getFinalText()).flatMap((t) => (t ? t.split(' ') : [])).map((w) => ({ w }));
    const removed = removedWords(ws, finalWords).filter((x) => wordKey(x.w).length);
    if (removed.length) found.push({ num, removed });
  }
  const pieces = await pieceInfoText(objs, reached, stream, Math.max(0, UNUSED_STREAMS - read));
  for (const ws of pieces.texts) {
    finalWords ??= (await getFinalText()).flatMap((t) => (t ? t.split(' ') : [])).map((w) => ({ w }));
    const removed = removedWords(ws, finalWords).filter((x) => wordKey(x.w).length);
    if (removed.length) found.push({ removed, piece: true });
  }
  if (!found.length) return;

  // The same words in the raw strings of the content that is drawn (same
  // fonts, same bytes) are not new: a page text extraction spells
  // differently, or one that only reorders the old stream.
  const drawn = [];
  let n = 0;
  for (const num of reached) {
    const o = objs.get(num);
    if (o?.stream == null || listedOnly.has(num) || pieces.streams.has(num) || !contentLike(o.body, objs) || attachedFiles(objs)(num, o.body)) continue;
    if (++n > UNUSED_DRAWN) break;
    const data = await stream(num);
    const shown = data && shownText(data);
    if (shown) drawn.push(...words(shown));
  }
  let reported = 0;
  for (const { removed, piece } of found) {
    const left = drawn.length ? removedWords(removed, drawn) : removed;
    if (!left.length) continue;
    if (++reported > UNUSED_REPORT) continue;
    const text = left.map((x) => x.w).join(' ');
    out.push({
      check: 'revisions',
      severity: 'leak',
      page: null,
      rect: null,
      title: 'Unused page content still has removed text',
      detail: piece
        ? `The private editing data that Illustrator, Acrobat or another app keeps with a page or form (its /PieceInfo) holds ${plural(left.length, 'word')} that no page shows. The page was changed but the app's own copy of its content was not, so no viewer shows it, but anyone can read it with a PDF tool or a text editor.`
        : `The file keeps a piece of page content that no page draws, not even in an earlier saved version, and it holds ${plural(left.length, 'word')} that no page shows. The tool that removed them wrote the page anew but left the old content in the file, so no viewer shows it, but anyone can read it with a PDF tool or a text editor.`,
      fix: UNUSED_FIX,
      recovered: text.length > OUTSIDE_LEN ? `${text.slice(0, OUTSIDE_LEN - 1)}…` : text,
    });
  }
  const more = reported - UNUSED_REPORT;
  if (more > 0) {
    out.push({
      check: 'revisions',
      severity: 'leak',
      page: null,
      rect: null,
      title: `${more} more unused ${more === 1 ? 'piece' : 'pieces'} of page content with removed text`,
      detail: `Only the first ${UNUSED_REPORT} are listed one by one. Each is page content no page draws, holding words no page shows.`,
      fix: UNUSED_FIX,
    });
  }
}

// ---- images changed between versions
//
// A scan redacted by painting black bars into its image and saved
// incrementally keeps the unredacted image in the earlier version, and with
// no text layer the word comparison above sees nothing. For each earlier
// version, image streams written after its end are hashed and looked up
// among the images it already had: a save that rewrote an image with the
// same bytes (or wrote nothing new) costs no decoding. Pages of the current
// version that draw a changed image are then compared with the same page of
// the earlier version: images are paired by placement (same page, boxes in
// common over REVIMG_OVERLAP of the larger), black and grey bars are found
// in the current image with the scan bar detector, and a bar where the
// earlier image is clearly lighter and holds marks is a leak. A changed
// image with no such bar raises nothing, since images are recompressed or
// edited for many other reasons.

const REVIMG_PAIRS = 40; // image pairs decoded and compared per file
const REVIMG_PIXELS = 250e6; // pixels decoded per file for this comparison
const REVIMG_MS = 20000; // time spent on it per file
const REVIMG_OVERLAP = 0.8; // least share of the larger box two paired images share
const REVIMG_SIDE = 512; // longest side both images are compared at
const REVIMG_INSET = 0.15; // share of a bar left out on each side (edges blur)
const REVIMG_FORMS = 4; // form XObjects followed inside each other
const REVISION_FIX = "Save a clean copy: use Save As to a new file (not Save), or Acrobat's Remove hidden information, then check the new file.";

// FNV-1a of some bytes, with their length.
function hashBytes(u8) {
  let h = 0x811c9dc5;
  for (let i = 0; i < u8.length; i++) h = Math.imul(h ^ u8[i], 0x01000193);
  return `${u8.length}:${h >>> 0}`;
}

// Every image stream in the file, all copies: { num, at, data } (data still
// encoded). Images cannot sit in object streams, so the bytes are enough.
function imageStreams(src, bytes) {
  const list = [];
  const heads = /(?<![\d.])(\d+)\s+(\d+)\s+obj\b/g;
  for (let m; (m = heads.exec(src)); ) {
    const start = m.index + m[0].length;
    const kw = /\bstream\r?\n|endobj/.exec(src.slice(start, start + 4096));
    if (!kw || kw[0] === 'endobj' || !/\/Subtype\s*\/Image\b/.test(src.slice(start, start + kw.index))) continue;
    const s = streamBytes(src, bytes, m.index, +m[1]);
    if (!s) continue;
    list.push({ num: +m[1], at: m.index, data: s.data });
    heads.lastIndex = s.data.byteOffset - bytes.byteOffset + s.data.length;
  }
  return list;
}

// Whether a page of the current version draws one of the image objects in
// `changed`, through its resources (inherited from the page tree) and the
// form XObjects they hold. null when its resources can't be read.
function drawsChanged(objs, ref, changed) {
  let node = objDict(objs, ref.num);
  let res;
  for (let depth = 0; node instanceof Map && depth < 32; depth++) {
    res = entry(objs, node, 'Resources');
    if (res !== undefined) break;
    node = entry(objs, node, 'Parent');
  }
  if (!(res instanceof Map)) return null;
  const seenForms = new Set();
  const walk = (r, depth) => {
    const xo = entry(objs, r, 'XObject');
    if (!(xo instanceof Map)) return false;
    for (const v of xo.values()) {
      if (v?.ref != null && changed.has(v.ref)) return true;
      if (depth >= REVIMG_FORMS || v?.ref == null || seenForms.has(v.ref)) continue;
      seenForms.add(v.ref);
      const d = deref(objs, v);
      if (isForm(objs, d)) {
        const fr = entry(objs, d, 'Resources');
        if (fr instanceof Map && walk(fr, depth + 1)) return true;
      }
    }
    return false;
  };
  return walk(res, 0);
}

// Luminance of an image at most `side` cells on its longest side, each the
// mean of the pixels sampled in it: { w, h, lum }. null if unreadable.
function shrinkImage(img, side) {
  const lum = lumReader(img);
  if (!lum) return null;
  const { width: w, height: h } = img;
  const s = Math.max(1, Math.ceil(Math.max(w, h) / side));
  const gw = Math.ceil(w / s), gh = Math.ceil(h / s);
  const step = Math.max(1, Math.floor(s / 3));
  const out = new Float32Array(gw * gh);
  for (let cy = 0; cy < gh; cy++) {
    for (let cx = 0; cx < gw; cx++) {
      let sum = 0, cnt = 0;
      for (let y = cy * s; y < Math.min(h, (cy + 1) * s); y += step) {
        for (let x = cx * s; x < Math.min(w, (cx + 1) * s); x += step) sum += lum(x, y), cnt++;
      }
      out[cy * gw + cx] = cnt ? sum / cnt : 1;
    }
  }
  return { w: gw, h: gh, lum: out };
}

// Cells of a shrunk image g (placed by m, its unit square on the page) that
// lie inside page box b, less REVIMG_INSET on each side.
function cellsIn(g, m, b) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det) return [];
  const us = [], vs = [];
  for (const [x, y] of [[b[0], b[1]], [b[2], b[1]], [b[0], b[3]], [b[2], b[3]]]) {
    const dx = x - m[4], dy = y - m[5];
    us.push((m[3] * dx - m[2] * dy) / det);
    vs.push((m[0] * dy - m[1] * dx) / det);
  }
  let i0 = Math.min(...us) * g.w, i1 = Math.max(...us) * g.w;
  let j0 = (1 - Math.max(...vs)) * g.h, j1 = (1 - Math.min(...vs)) * g.h;
  const ix = (i1 - i0) * REVIMG_INSET, iy = (j1 - j0) * REVIMG_INSET;
  i0 = Math.max(0, Math.floor(i0 + ix)), i1 = Math.min(g.w, Math.ceil(i1 - ix));
  j0 = Math.max(0, Math.floor(j0 + iy)), j1 = Math.min(g.h, Math.ceil(j1 - iy));
  const out = [];
  for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) out.push(g.lum[j * g.w + i]);
  return out;
}

// Whether the earlier image shows something where the current one has a
// bar: most of the area clearly lighter than the bar (THUMB_LIGHT,
// THUMB_SHOWS), with a spread of tones that makes it marks, not paper
// (THUMB_RANGE between the 5th and 95th percentile).
function barShowsBefore(fi, oi, bar) {
  const now = cellsIn(fi.grid, fi.ctm, bar);
  const was = cellsIn(oi.grid, oi.ctm, bar);
  if (now.length < THUMB_MIN_PX || was.length < THUMB_MIN_PX) return false;
  const tone = now.reduce((a, b) => a + b, 0) / now.length;
  const lighter = was.filter((v) => v > tone + THUMB_LIGHT).length;
  if (lighter < THUMB_SHOWS * was.length) return false;
  was.sort((a, b) => a - b);
  return was[Math.floor(0.95 * (was.length - 1))] - was[Math.floor(0.05 * (was.length - 1))] >= THUMB_RANGE;
}

// The single image placements a page draws, outside annotations and hidden
// layers.
const placedImages = (model) => model.images.filter((im) => im.cover && !im.annot && !im.ocHidden && im.ctm);
const placementShared = (a, b) => area(intersect(a, b)) / Math.max(area(a), area(b), 1e-9);

// Read an image's pixels for the comparison, within the budget: its shrunk
// luminance, or null if it can't be decoded.
async function shrunkPixels(page, im, ctx) {
  let img;
  try {
    img = await imagePixels(page, im);
  } catch {
    img = null;
  }
  if (!img?.width || !img?.height) return null;
  ctx.pixels += img.width * img.height;
  try {
    return { grid: shrinkImage(img, REVIMG_SIDE), img };
  } catch {
    return null;
  }
}

// Whether the decoding budget for images changed between versions is spent
// (pairs compared, pixels decoded, time).
const revImgSpent = (ctx, pairs = true) => (pairs && ctx.pairs >= REVIMG_PAIRS) || ctx.pixels >= REVIMG_PIXELS || Date.now() - ctx.t0 >= REVIMG_MS;

// The current version's images on page n, each with its shrunk pixels and
// the bars found in it; read once and kept for all earlier versions.
async function currentImages(pdfjs, ctx, n) {
  if (ctx.current.has(n)) return ctx.current.get(n);
  const list = [];
  const page = await ctx.doc.getPage(n);
  try {
    const ops = await page.getOperatorList({ annotationMode: pdfjs.AnnotationMode?.ENABLE ?? 1 });
    const model = walkOperatorList(ops, { OPS: pdfjs.OPS, page, ocConfig: ctx.ocConfig });
    for (const im of placedImages(model)) {
      // Checked before each image: a page may hold many large ones. The
      // list is then partial, and the page counts as not compared.
      if (revImgSpent(ctx, false)) {
        list.partial = true;
        break;
      }
      const px = await shrunkPixels(page, im, ctx);
      let bars = [];
      if (px?.grid) {
        try {
          bars = scanOf(px.img, im, page.view, { runs: [], glyphs: [] }, true)?.bars || [];
        } catch {
          bars = [];
        }
      }
      list.push({ box: im.placed, ctm: im.ctm, grid: px?.grid || null, bars });
    }
  } finally {
    try {
      page.cleanup();
    } catch {
      // nothing to free
    }
  }
  ctx.current.set(n, list);
  return list;
}

// Compare the images of earlier version `old` (the file cut at `cut`) with
// the current version. `oldOf` maps each current page to the earlier page it
// was (see pageCounterpart); a page with none is new and has nothing to
// compare. Returns findings for the revisions check.
async function compareVersionImages(pdfjs, ctx, old, cut, oldOf, oldBusy = async () => false) {
  ctx.streams ??= imageStreams(ctx.raw.src(), ctx.raw.bytes);
  const after = ctx.streams.filter((x) => x.at >= cut);
  if (!after.length) return [];
  const lengths = new Set(after.map((x) => x.data.length));
  const had = new Set();
  for (const x of ctx.streams) if (x.at < cut && lengths.has(x.data.length)) had.add((x.hash ??= hashBytes(x.data)));
  const changed = new Set(after.filter((x) => !had.has((x.hash ??= hashBytes(x.data)))).map((x) => x.num));
  if (!changed.size) return [];
  const objs = await ctx.raw.objs();
  const out = [];
  for (const p of ctx.pages) {
    const before = oldOf.get(p.n);
    if (before == null || !p.images.some((im) => im.cover && !im.annot)) continue;
    const draws = p.ref ? drawsChanged(objs, p.ref, changed) : null;
    if (draws === false) continue;
    if (revImgSpent(ctx)) {
      ctx.skipped.add(p.n);
      continue;
    }
    const now = await currentImages(pdfjs, ctx, p.n);
    if (now.partial) ctx.skipped.add(p.n);
    if (!now.length) continue;
    const page = await old.getPage(before);
    if (await oldBusy(page.ref?.num)) {
      ctx.skipped.add(p.n);
      continue;
    }
    try {
      const ops = await page.getOperatorList({ annotationMode: pdfjs.AnnotationMode?.ENABLE ?? 1 });
      const was = placedImages(walkOperatorList(ops, { OPS: pdfjs.OPS, page, ocConfig: null }));
      const leaks = [];
      let unread = false;
      for (const fi of now) {
        const oi = was.find((im) => placementShared(im.box, fi.box) >= REVIMG_OVERLAP);
        if (!oi) continue;
        // Nothing to compare when the current image has no bars: the
        // earlier one is not decoded.
        const hasBars = fi.bars.length || (!fi.grid && p.images.some((im) => im.scan?.bars?.length));
        if (!hasBars) continue;
        if (!fi.grid) {
          unread = true;
          continue;
        }
        // The budget is checked before each pair, so one page with many
        // changed images stops part-way, and counts as not compared.
        if (revImgSpent(ctx)) {
          ctx.skipped.add(p.n);
          break;
        }
        ctx.pairs++;
        const px = await shrunkPixels(page, oi, ctx);
        if (!px?.grid) {
          unread = true;
          continue;
        }
        const o = { grid: px.grid, ctm: oi.ctm };
        for (const bar of fi.bars) if (barShowsBefore(fi, o, bar)) leaks.push(round2(bar));
      }
      if (leaks.length) {
        out.push({
          check: 'revisions',
          severity: 'leak',
          page: p.n,
          rect: round2(leaks.reduce((b, x) => union(b, x), null)),
          rects: leaks,
          title: `Earlier version of page ${p.n} has the image before the black bars`,
          detail: `The file still contains an earlier saved version of this page. In it, an image on the page has lighter pixels with marks in them where the current version shows ${leaks.length === 1 ? 'a bar' : `${leaks.length} bars`}, like the words that were there before the bars went on. PDF editors often add changes to the end of the file instead of rewriting it, so anyone can cut the file back to the earlier version and take the image out.`,
          fix: REVISION_FIX,
        });
      } else if (unread) {
        out.push({
          check: 'revisions',
          severity: 'warn',
          page: p.n,
          rect: null,
          title: `Earlier version of page ${p.n} has an image blackbar could not compare`,
          detail: 'An image on this page changed after an earlier save, and the current page has black bars in it. blackbar could not decode the image in one of the two versions, so it could not tell whether the earlier one still shows what the bars cover.',
          fix: REVISION_FIX,
        });
      }
    } finally {
      try {
        page.cleanup();
      } catch {
        // nothing to free
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- check: metadata

const PERSONAL_INFO = ['Author', 'Title', 'Subject', 'Keywords'];
const APP_INFO = ['Creator', 'Producer'];
// Default names apps give a document nobody named (macOS printing writes
// Title (Untitled)). They say nothing about who made the file.
const PLACEHOLDER = /^untitled(?:[\s-]*\d+)?$/i;
const XMP_FIELDS = {
  'dc:creator': 'XMP creator',
  'dc:title': 'XMP title',
  'dc:description': 'XMP description',
  'dc:subject': 'XMP subject',
  'pdf:author': 'XMP author',
  'pdf:keywords': 'XMP keywords',
  'xmp:creatortool': 'XMP creator tool',
  'pdf:producer': 'XMP producer',
  'photoshop:authorsposition': 'XMP author position',
  'xmprights:owner': 'XMP rights owner',
  'xmpmm:author': 'XMP author',
};
// App fields only matter when they name a person: a user folder, an e-mail
// address or a "by Name" credit.
// An e-mail address: in one word, an @ after its first character, and a dot
// with a letter after it further on.
const hasAddress = (v) =>
  v.split(/\s+/).some((w) => {
    const at = w.indexOf('@', 1);
    return at > 0 && /\.\w/.test(w.slice(at + 2));
  });
const looksPersonal = (v) => /[\\/](users|home|documents and settings)[\\/]/i.test(v) || hasAddress(v) || /\bby\s+[A-Z][a-z]+/.test(v);

// XMP may write a simple property as an attribute of rdf:Description
// (pdf:Keywords="..."), as Adobe's XMP toolkit does, and pdf.js reads only
// the elements. [key, value] for each such attribute, key lowercased.
function xmpAttributes(raw) {
  const out = [];
  if (typeof raw !== 'string') return out;
  for (const tag of raw.matchAll(/<rdf:description\b([^<>]*)>/gi)) {
    for (const a of tag[1].matchAll(/(?<![\w.-])([\w.-]+:[\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const value = (a[2] ?? a[3]).replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/gi, (m, d, h, n) =>
        n ? ENTITIES[n.toLowerCase()] : String.fromCodePoint(Math.min(parseInt(d ?? h, d ? 10 : 16), 0x10ffff)),
      );
      out.push([a[1].toLowerCase(), value.trim()]);
    }
  }
  return out;
}

// Custom document properties that name no one: tool keys, tool versions
// ("21.0.0") and dates. GTS_PDFXConformance ("PDF/X-1a:2001") is the PDF/X
// standard a print export meets, written by InDesign and Acrobat.
const TOOL_KEY = /^(?:SourceModified|PTEX\.Fullbanner|AAPL:\w+|GTS_PDFXConformance)$|Version$/i;
const toolValue = (v) => /^v?\d+(?:[.\-_]\d+)*$/i.test(v.trim()) || /^D:\d{4}/.test(v);

// Acrobat keeps custom document properties in the XMP block too, in the
// pdfx namespace, with _x0020_ for a space in the name. XMP may bind that
// namespace to a prefix other than pdfx (xmlns:cp="http://ns.adobe.com/pdfx/1.3/"),
// so every prefix bound to it counts. pdf.js gives the key in lower case,
// so the names are taken as written from the raw XMP, in one pass:
// lower-case key -> name as written.
const XMP_CUSTOM_MAX = 40; // custom properties listed from XMP per file
const XMP_NAME_LEN = 64; // characters kept of a custom property's name
// A date in XMP's own form (2024-03-11T10:15:00+01:00) names no one either.
const XMP_DATE = /^\d{4}-\d{2}(?:-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?)?$/;
function xmpCustomPrefixes(raw) {
  const prefixes = new Set(['pdfx']);
  if (typeof raw !== 'string') return prefixes;
  for (const m of raw.matchAll(/xmlns:([\w.-]+)\s*=\s*["']\s*http:\/\/ns\.adobe\.com\/pdfx\/1\.3\/?\s*["']/gi)) prefixes.add(m[1].toLowerCase());
  return prefixes;
}
function xmpCustomNames(raw, prefixes) {
  const names = new Map();
  if (typeof raw !== 'string') return names;
  for (const m of raw.matchAll(/(?<![\w.-])([\w.-]+):([\w.-]+)/g)) {
    if (!prefixes.has(m[1].toLowerCase())) continue;
    const lower = `${m[1]}:${m[2]}`.toLowerCase();
    if (!names.has(lower)) names.set(lower, m[2]);
  }
  return names;
}
// An escape is decoded only to a printable character: one that would give a
// control character or half a surrogate pair stays as written.
function xmpCustomName(key, names) {
  return (names.get(key) ?? key.slice(key.indexOf(':') + 1)).replace(/_x([0-9a-f]{4})_/gi, (m, h) => {
    const c = parseInt(h, 16);
    return c < 0x20 || (c >= 0x7f && c < 0xa0) || (c >= 0xd800 && c < 0xe000) ? m : String.fromCharCode(c);
  });
}

// One XMP property as Metadata lists it: { custom, label, v }, with custom
// the name of a custom property or null. null for a property that names no
// one: an unknown key, a placeholder, or a custom one a tool wrote.
function xmpProperty(lower, value, prefixes, names) {
  const custom = lower.includes(':') && prefixes.has(lower.slice(0, lower.indexOf(':'))) ? xmpCustomName(lower, names) : null;
  const shown = custom && custom.length > XMP_NAME_LEN ? `${custom.slice(0, XMP_NAME_LEN - 1)}…` : custom;
  const label = custom ? `XMP ${shown}` : XMP_FIELDS[lower];
  if (!label) return null;
  const v = textValue(value);
  if (!v || PLACEHOLDER.test(v)) return null;
  if (custom && (TOOL_KEY.test(custom) || toolValue(v) || XMP_DATE.test(v))) return null;
  return { custom, label, v };
}
// An app field (the creator tool, the producer) that names no person.
const xmpToolField = (lower, v) => /creatortool|producer/.test(lower) && !looksPersonal(v);

// The properties of an XMP block pdf.js does not read (one attached to a
// page or an image), by the rules for the document's own: [label, value]
// for each, written as an element or an attribute. At most XMP_PART_MAX
// elements are read, and twice the block's length in all: elements nested in
// each other would have the same words read again for each.
const XMP_PART_MAX = 200;
function xmpOf(raw) {
  const prefixes = xmpCustomPrefixes(raw);
  const names = xmpCustomNames(raw, prefixes);
  const entries = xmpAttributes(raw);
  let left = XMP_PART_MAX;
  let room = 2 * raw.length;
  for (const m of raw.matchAll(/<([\w.-]+:[\w.-]+)(?:\s[^<>]*)?>/g)) {
    const lower = m[1].toLowerCase();
    if (m[0].endsWith('/>') || !(XMP_FIELDS[lower] || prefixes.has(lower.slice(0, lower.indexOf(':'))))) continue;
    if (left-- <= 0) break;
    const from = m.index + m[0].length;
    const end = raw.indexOf(`</${m[1]}`, from);
    if (end < 0) continue;
    room -= end - from;
    if (room < 0) break;
    entries.push([lower, clean(xmlWords(raw.slice(from, end)))]);
  }
  const out = [];
  for (const [lower, value] of entries) {
    const x = xmpProperty(lower, value, prefixes, names);
    if (x && !xmpToolField(lower, x.v)) out.push([x.label, x.v]);
  }
  return out;
}

// Values of the same property in the Info dictionary and XMP are compared
// with runs of white space as one space: XMP may wrap a long value.
const sameValue = (v) => v.replace(/\s+/g, ' ').trim();

function textValue(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(textValue).filter(Boolean).join(', ');
  if (typeof v === 'object') return v.name ?? '';
  return String(v).trim();
}

// props, when given, receives every [label, value] reported, for Text
// outside the page to compare with hidden words.
async function checkMetadata(doc, out, props = null) {
  let meta;
  try {
    meta = await doc.getMetadata();
  } catch {
    return null;
  }
  const info = meta?.info || {};
  const fields = [];
  for (const k of PERSONAL_INFO) {
    const v = textValue(info[k]);
    if (v && !PLACEHOLDER.test(v)) fields.push([k, v]);
  }
  for (const k of APP_INFO) {
    const v = textValue(info[k]);
    if (v && looksPersonal(v)) fields.push([k, v]);
  }
  // Keys of the Info dictionary outside the standard ones (Acrobat's Office
  // add-in writes Company and SourceModified; other tools write Client,
  // Manager, Department...). pdf.js hands them over as a Map (older
  // versions: a plain object).
  const custom = info.Custom instanceof Map ? [...info.Custom] : Object.entries(info.Custom || {});
  // Acrobat writes each custom property to XMP as well: name (lower case)
  // -> its values here, and whether it is listed, so a copy in XMP with the
  // same value is not listed twice.
  const infoCustom = new Map();
  for (const [k, raw] of custom) {
    const v = textValue(raw);
    const at = String(k).toLowerCase();
    if (!infoCustom.has(at)) infoCustom.set(at, { values: new Set(), listed: false });
    const known = infoCustom.get(at);
    known.values.add(sameValue(v));
    if (TOOL_KEY.test(k)) continue;
    if (toolValue(v || '')) continue;
    if (v && typeof raw !== 'number' && typeof raw !== 'boolean' && !PLACEHOLDER.test(v)) fields.push([k, v]), (known.listed = true);
  }
  props?.push(...fields);
  if (fields.length) {
    out.push({
      check: 'metadata',
      severity: 'warn',
      page: null,
      rect: null,
      title: `Document properties name ${fields.map(([k]) => k).join(', ')}`,
      detail: 'These document properties travel with the file and show in any PDF reader under File > Properties. They often name the person or office that made the original.',
      fix: "Clear the fields in File > Properties, or use Acrobat's Remove hidden information, then save as a new file.",
      recovered: fields.map(([k, v]) => `${k}: ${v}`).join('\n'),
    });
  }
  const xmp = meta?.metadata;
  if (xmp && typeof xmp[Symbol.iterator] === 'function') {
    const xf = [];
    const entries = [...xmp];
    const named = new Set(entries.map(([key]) => String(key).toLowerCase()));
    let raw = null;
    try { raw = xmp.getRaw?.(); } catch {}
    for (const [key, value] of xmpAttributes(raw)) {
      if (!named.has(key)) named.add(key), entries.push([key, value]);
    }
    const prefixes = xmpCustomPrefixes(raw);
    const names = xmpCustomNames(raw, prefixes);
    let customs = 0;
    let moreCustoms = 0;
    for (const [key, value] of entries) {
      const lower = String(key).toLowerCase();
      const x = xmpProperty(lower, value, prefixes, names);
      if (!x) continue;
      const { custom, label, v } = x;
      const inInfo = custom ? infoCustom.get(custom.toLowerCase()) : null;
      if (inInfo?.values.has(sameValue(v))) continue;
      if (custom && ++customs > XMP_CUSTOM_MAX) {
        // Only counted under Metadata, but still compared with hidden words,
        // so a Client property past the first 40 that names a hidden person
        // is a leak all the same.
        moreCustoms++;
        props?.push([label, v]);
        continue;
      }
      if (xmpToolField(lower, v)) continue;
      xf.push([label, v, inInfo?.listed ? ' (differs from the document properties)' : '']);
    }
    props?.push(...xf.map(([k, v]) => [k, v]));
    if (xf.length) {
      out.push({
        check: 'metadata',
        severity: 'warn',
        page: null,
        rect: null,
        title: `XMP metadata names ${xf.map(([k]) => k.replace(/^XMP /, '')).join(', ')}${moreCustoms ? ` and ${moreCustoms} more` : ''}`,
        detail: 'The file carries an XMP metadata block, a second copy of the document properties that many tools forget to clear. It names the people or places below.',
        fix: "Use Acrobat's Remove hidden information (or a tool that strips XMP metadata), then save as a new file.",
        recovered: xf.map(([k, v, note]) => `${k}: ${v}${note}`).join('\n'),
      });
    }
  }
  return meta?.info || null;
}

// ---------------------------------------------------------------- check: attachments

async function checkAttachments(doc, pages, out) {
  let att = null;
  try {
    att = await doc.getAttachments();
  } catch {
    att = null;
  }
  const entries = att instanceof Map ? [...att.values()] : att ? Object.values(att) : [];
  for (const a of entries) {
    const name = a?.filename || a?.rawFilename || 'unnamed file';
    out.push({
      check: 'attachments',
      severity: 'warn',
      page: null,
      rect: null,
      title: `Attached file: ${name}`,
      detail: 'A file is embedded inside this PDF. It is published with it, and nothing in it has been redacted or checked.',
      fix: 'If the attachment is not meant to go out, remove it (in Acrobat: the Attachments panel, or Remove hidden information), then save as a new file.',
      recovered: name,
    });
  }
  for (const p of pages) {
    // Hidden ones too (flagged invisible or no-view): pdf.js leaves those
    // out of p.annotations, but the file is still embedded.
    for (const a of [...p.annotations, ...(p.unseenAnnots || [])]) {
      if (a.subtype !== 'FileAttachment') continue;
      const name = a.file?.filename || a.file?.rawFilename || 'unnamed file';
      const r = a.rect;
      out.push({
        check: 'attachments',
        severity: 'warn',
        page: p.n,
        rect: r ? round2([Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])]) : null,
        title: `File attached to page ${p.n}: ${name}`,
        detail: 'A file is pinned to this page as an annotation. It is published with the PDF, and nothing in it has been redacted or checked.',
        fix: 'If the attachment is not meant to go out, delete the annotation, then save as a new file.',
        recovered: name,
      });
    }
  }
}

// Embedded files the attachment list leaves out: a file named only in an
// /AF array (associated files, PDF 2.0 and PDF/A-3), or an embedded file
// stream left in the file after its attachment was removed. Read from the
// raw objects; a file already reported by name above is not reported again.
const EMBED_SCAN_MAX = 200000; // objects looked at per document
const EMBED_REPORT_MAX = 20; // files named one by one; the rest are counted
const baseName = (s) => String(s).replace(/\\/g, '/').split('/').pop();

// Filespecs: dicts with an /EF dict, at any depth of any object (inline in
// an /AF array or an annotation as well as on their own).
function fileSpecs(objs) {
  const specs = [];
  const walk = (v, depth) => {
    if (depth > 12 || specs.length > EMBED_SCAN_MAX) return;
    if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
    else if (v instanceof Map) {
      const ef = deref(objs, v.get('EF'));
      if (ef instanceof Map) specs.push({ spec: v, ef });
      for (const [k, x] of v) if (k !== 'EF') walk(x, depth + 1);
    }
  };
  let seen = 0;
  for (const o of objs.values()) {
    if (++seen > EMBED_SCAN_MAX) break;
    if (o.body.includes('/EF')) walk(parseValue(o.body, 0)?.v, 0);
  }
  return specs;
}

// A function telling whether stream object `num` with dict text `dict` is an
// attached file, which nothing here opens: a filespec names it, or its /Type
// says so, and nothing else in the file refers to it. pdf.js unpacks what a
// font names as its character map, or an object stream, whatever else names
// it and whatever its /Type. When an object stream lacks its /Type, what it
// holds is not known, so no stream counts as an attached file; when one can't
// be read, only a stream whose /Type says so does.
const EF_ENTRY = String.raw`\s*\/(?:UF|F|DOS|Mac|Unix)\s+\d+\s+\d+\s+R(?![\w#])`;
const EF_DICT = new RegExp(`/EF\\s*<<(?:${EF_ENTRY})*\\s*>>`, 'g');
const EF_OBJECT = new RegExp(`^\\s*<<(?:${EF_ENTRY})+\\s*>>\\s*$`);
const LIST_KEYS = /\/(?:First|W)(?![\w#.+-])/; // of an object stream or a cross-reference stream
// A dict text as written, and without the comments a reference may hold.
const withoutComments = (body) =>
  /[\0%]/.test(body) ? [body, body.replace(/\([^\\()]*(?:\\[^][^\\()]*)*\)?|\0|%[^\r\n]*/g, ' ')] : [body];
const attachedIn = new WeakMap(); // objects of a file -> the function
function attachedFiles(objs) {
  if (attachedIn.has(objs)) return attachedIn.get(objs);
  const named = new Set(fileSpecs(objs).flatMap(({ ef }) => [...ef.values()].map((r) => r?.ref)));
  const used = new Set();
  const add = (n) => used.add(n);
  const refs = (body) => {
    for (const t of withoutComments(body)) refNums(t, add);
  };
  const efDicts = new Map(); // object number -> texts that are an /EF dict, if /EF alone refers to it
  let unknown = false;
  for (const [num, o] of objs) {
    if (o.stream != null && !/\/Type\s*\/ObjStm\b/.test(o.body) && /\/First(?![\w#.+-])/.test(unescName(o.body))) unknown = true;
    for (const b of [o.body, ...(o.older || [])]) {
      if (EF_OBJECT.test(b)) {
        const had = efDicts.get(num);
        if (had) had.push(b);
        else efDicts.set(num, [b]);
      } else refs(b.replace(EF_DICT, ' ').replace(/\/EF\s+\d+\s+\d+\s+R(?![\w#])/g, ' '));
    }
  }
  // `used` grows on the way, and what is added is visited too.
  for (const num of used) for (const b of efDicts.get(num) ?? []) refs(b);
  const isFile = (num, dict) => {
    if (unknown || used.has(num) || LIST_KEYS.test(unescName(dict))) return false;
    return nameIs(objs, dict, 'Type', 'EmbeddedFile') || (named.has(num) && !objs.unread && !/\/Type(?![\w#.+-])/.test(unescName(dict)));
  };
  attachedIn.set(objs, isFile);
  return isFile;
}

async function checkUnlistedFiles(raw, out) {
  const src = raw.src();
  if (!/\/EF\b|\/EmbeddedFile(?![\w#.+-])|\/ObjStm\b/.test(src)) return;
  const objs = await raw.objs();
  const isStream = (n) => objs.get(n)?.stream != null;
  const specs = fileSpecs(objs);
  const loose = [];
  let seen = 0;
  for (const [num, o] of objs) {
    if (++seen > EMBED_SCAN_MAX) break;
    if (o.stream != null && /\/Type\s*\/EmbeddedFile(?![\w#.+-])/.test(o.body)) loose.push(num);
  }
  // One file per filespec, made of the streams its /EF points at; a stream
  // no filespec names is a file of its own, without a name.
  const claimed = new Set();
  const files = [];
  const named = (v) => (v?.str != null ? clean(decodeTextString(v.str)) : '');
  for (const { spec, ef } of specs) {
    const nums = [...ef.values()].map((r) => r?.ref).filter((n) => n != null && isStream(n) && !claimed.has(n));
    if (!nums.length) continue;
    for (const n of nums) claimed.add(n);
    // The keys pdf.js reads a name from, in its order.
    files.push(['UF', 'F', 'Unix', 'Mac', 'DOS'].map((k) => named(deref(objs, spec.get(k)))).find(Boolean) || null);
  }
  // No list entry points at a loose stream, so it is never matched below.
  const orphans = loose.filter((n) => !claimed.has(n)).map(() => null);
  if (!files.length && !orphans.length) return;

  const reported = out.filter((f) => f.check === 'attachments');
  let unlisted;
  if (encrypted(src)) {
    // Names are stored encrypted: compare counts only.
    const extra = files.length + orphans.length - reported.length;
    unlisted = extra > 0 ? Array(extra).fill(null) : [];
  } else {
    const have = new Map();
    for (const f of reported) {
      const k = baseName(f.recovered);
      have.set(k, (have.get(k) || 0) + 1);
    }
    // pdf.js lists a file with no name as "unnamed".
    unlisted = files.filter((name) => {
      const k = (name && baseName(name)) || 'unnamed';
      if (have.get(k) > 0) {
        have.set(k, have.get(k) - 1);
        return false;
      }
      return true;
    });
    unlisted.push(...orphans);
  }
  const detail =
    'This PDF holds an embedded file that the attachments panel of most viewers does not list. It is either linked as an associated file of the document or a page, or it was left behind when an attachment was removed. Its bytes are still in the PDF, and anyone can take them out with a PDF tool; nothing in it has been redacted or checked.';
  const fix =
    'If the file is not meant to go out, remove it and save as a new file with a tool that drops unused objects (in Acrobat: Remove hidden information, or Save as Other > Optimized PDF). Then check the new file.';
  for (const name of unlisted.slice(0, EMBED_REPORT_MAX)) {
    out.push({
      check: 'attachments',
      severity: 'warn',
      page: null,
      rect: null,
      title: name ? `Embedded file not in the attachment list: ${name}` : 'Embedded file not in the attachment list: an unnamed embedded file',
      detail,
      fix,
      recovered: name || 'an unnamed embedded file',
    });
  }
  const more = unlisted.length - EMBED_REPORT_MAX;
  if (more > 0) {
    out.push({
      check: 'attachments',
      severity: 'warn',
      page: null,
      rect: null,
      title: `${more} more embedded ${more === 1 ? 'file' : 'files'} not in the attachment list`,
      detail,
      fix,
    });
  }
}

// ---------------------------------------------------------------- check: text outside the page
//
// Strings a PDF keeps outside its page content: bookmark titles, comments,
// form field values, tag text (/Alt, /ActualText, /E), link addresses and
// descriptions, page labels and named destinations. Each one is compared
// with the words the pages show. A string whose words all appear on the
// pages adds nothing and is skipped. One that shares a word with text found hidden under a box or
// redaction mark (and shown nowhere else) is a leak; the rest are warnings,
// grouped into one finding per kind of source.

const OUTSIDE_MAX = 200; // strings reported per document
const OUTSIDE_SCAN = 5000; // strings looked at per document
const OUTSIDE_LEN = 300; // characters kept per string
// Sources reported only when they repeat a hidden word: a form field's
// tooltip and name, the scripts a document, page, field or link runs, an
// annotation's author and the options of a choice field.
// They are looked at within a budget of their own, so a form with
// thousands of fields does not use up the OUTSIDE_SCAN strings that
// bookmarks, links and the rest are read within.
const LEAK_ONLY = new Set(['tooltip', 'fieldName', 'script', 'action', 'author', 'option']);
// Details stored outside the pages (see storedDetails), reported only when
// they repeat a hidden word too. Each source has a budget of OUTSIDE_SCAN
// strings to itself.
const STORED = new Set(['signature', 'layer', 'caption', 'exportValue', 'fileDesc', 'subject', 'thread', 'tagTitle', 'xfa', 'partMeta']);
// Small words ("the", "and", "und") and the values of a switch ("true",
// "false") say nothing about whom a detail names,
// so they do not count as a repeated hidden word in one.
const SMALL_WORD =
  /^(?:the|and|for|are|was|were|with|from|this|that|these|those|them|they|have|has|had|not|our|your|his|her|its|all|any|who|which|into|onto|about|der|die|das|dem|den|des|ein|eine|einem|einen|einer|und|oder|für|von|vom|mit|bei|ist|sind|war|aus|auf|als|auch|nicht|zum|zur|über|unter|les|des|une|dans|pour|avec|true|false)$/u;
// What tools write there on their own: the reasons Acrobat and DocuSign
// offer for a signature, the subject a comment gets from its type, the
// layers Acrobat and drawing programs make, what the usual buttons of a form
// say, the states of a check box, and names that only say what kind of thing
// a layer, tag, article, attachment or picture is ("Images", "Table 3").
const TOOL_TEXT = {
  signature:
    /^(?:I am the author of this document|I am approving this document(?: with my legally binding signature)?|Certified by Adobe (?:Acrobat )?Sign|I have reviewed this document|I attest to the accuracy and integrity of this document|I agree to the terms defined by the placement of my signature on this document|I agree to '?specified'? portions of this document|Digitally verifiable PDF exported from \S+)\.?$/i,
  subject:
    /^(?:sticky note|note|comment(?: on text)?|highlight|underline|cross-out|strikethrough|strikeout|squiggly|replacement text|replace|inserted text|insert text|text ?box|typewrit(?:e[rd]|ten)(?: text)?|(?:area|length|perimeter) measurement|image|free ?text|callout|stamp|pencil|ink|line|arrow|rectangle|square|oval|circle|ellipse|polygon|polygonal line|polyline|cloud|caret|file attachment|attachment|sound|redact|redaction|notiz|hervorheben|textfeld|durchstreichen|unterstreichen|stempel|rechteck|linie|pfeil)$/i,
  layer: /^(?:(?:layer|ebene|calque)[ _-]?\d*|background|hintergrund|watermark|wasserzeichen|headers?\/?footers?|headers?|footers?|page[ _-]?\d+|text|images?|pictures?|graphics|artwork|dimensions|grid|legend|bleed|printer'?s? marks|guides|draft|entwurf|notes|comments)$/i,
  caption: /^(?:(?:submit|print|reset|clear|save|open|close|add|remove|delete)(?: form)?|next|previous|back|help)$/i,
  exportValue: /^(?:true|false|checked|unchecked|selected|nein|oui|non)$/i,
  tagTitle: /^(?:heading|table|figure|list|section|article|page|slide|sheet|paragraph|document)[ _-]?\d*$/i,
  thread: /^(?:untitled|article)[ _-]?\d*$/i,
  fileDesc: /^(?:(?:attachment|attached file|embedded file)|(?:ZUGFeRD|Factur-X|XRechnung)[ -](?:Rechnung|Invoice))$/i,
  partMeta: /^(?:web|print|mobile|basic (?:rgb|cmyk)|untitled|image)[ _-]?\d*$/i,
};
// Words a form uses for its labels ("Name", "Date of birth", "Total
// amount", "Social Security"): a tooltip, field name or script holds them
// because the form asks for that, not because it repeats what the box
// hides, so they do not count as a repeated hidden word for the sources
// above. Words that are also surnames are in FORM_LABEL_NAME instead.
const FORM_LABEL =
  /^(?:name|names|first|last|middle|full|given|family|surname|maiden|initial|initials|title|date|dob|birth|month|year|age|sex|gender|address|city|state|county|province|region|zip|zipcode|postcode|postal|code|country|nationality|phone|telephone|tel|mobile|cell|fax|email|mail|number|num|total|subtotal|amount|sum|cost|tax|fee|balance|signature|signed|company|employer|occupation|job|position|department|account|accounts|reference|ref|text|value|enter|type|please|here|your|yes|social|security|ssn|insurance|insured|spouse|partner|passport|patient|employee|iban|bic|bank|policy|member|membership|license|licence|customer|client|contract|invoice|vorname|nachname|geburtsdatum|geburtsort|datum|adresse|anschrift|strasse|straße|ort|plz|telefon|unterschrift|betrag|summe|nummer|versicherung|versichertennummer|steuernummer|ausweis|reisepass)$/u;
// Label words that are surnames too ("Mr. Price", "Doris Day"): they count
// as labels only where the covered text uses them as one (before a colon,
// see labelWords) or where a field name or tooltip writes them in lower
// case ("dayOfBirth", "street address").
const FORM_LABEL_NAME = /^(?:price|day|street|field|fields|sign|place|town|young|born|post|hall|house)$/u;
// The words a covered text run uses as labels: the words before a colon
// ("Spouse: Quinn Arbor", "Ehefrau: ...", "Name of beneficiary: ...").
// Back to the start of the run, or to a comma, semicolon or line break, a
// single word before a colon is a label, and so are two or three when one
// of them is a form label word and none after the first is a capitalised
// name ("Mother maiden name:", "DATE OF BIRTH:"). So a name before a colon
// ("Quinn Arbor: witness", "Dear Quinn Arbor:", "Zeuge Quinn Arbor:
// anwesend", "Signed Quinn Arbor:") is not taken for a label. After an
// earlier label's value, the word before the colon counts ("Name: Quinn
// Arbor Date: 2020" gives "name" and "date"). A colon between digits
// ("10:30") or before "//" is not a label's. A single word in capitals at
// the start of the run or of a line, or after the end of a sentence, and
// followed by a sentence ("ARBOR: I was there. VEXLEY: You were not."), is
// a speaker in a transcript, not a label; before a name, a value or a
// single word ("WITNESS: Quinn Arbor", "PRICE: 40", "DIAGNOSIS: flu") it is
// a label. In a label of two or three words, a word after the first in
// capitals ("PATIENT QUINN ARBOR:") or starting with one ("Patient
// O'Brien:") may be a name, so it counts only if it is a form label word or
// a short word such as "of" ("DATE OF BIRTH:").
const WORD_RUN = /[^\p{L}\p{M}\p{N}'’-]+/u;
const wordsOf = (s) => s.split(WORD_RUN).filter(Boolean);
const isWordChar = (c) => /[\p{L}\p{M}\p{N}'’-]/u.test(c);
const allCaps = (w) => /\p{Lu}.*\p{Lu}/u.test(w) && w === w.toUpperCase();
const LABEL_JOIN = /^(?:of|the|and|or|for|to|in|on|at|by|de|du|des|del|la|le|der|die|das|den|von|vom|zu|zum|zur|im|am)$/u;
const isFormLabel = (w) => keysOf(w).some((k) => FORM_LABEL.test(k));
// The text before a colon with its spaces trimmed off the end, if it ends
// in a word or in an abbreviation's dot ("Tel.:", "Nr.:"); otherwise null.
const labelEnd = (seg) => {
  const end = seg.trimEnd();
  const word = end.endsWith('.') ? end.slice(0, -1) : end;
  return word && isWordChar(word[word.length - 1]) ? word : null;
};
// The end of a sentence before a speaker: a full stop, question or
// exclamation mark or ellipsis, or a dash where speech breaks off after a
// word ("I was--", "I was—", but not a dash that stands for an empty value,
// "ALLERGIES: — REMARKS:"), with any closing quotes or brackets after it, in
// English, German („…“, »…«) or French (« … », with spaces inside) style.
const SENTENCE_END = /(?:[.!?…]|(?<=[\p{L}\p{M}\p{N}]\s*)(?:—|--))(?:\s*["'”’“‘»«›‹)\]])*$/u;
// A title before a name ("Mr. ARBOR:", "Dr. Vexley:", "Frau Arbor:"): the
// word after it is a name, not a label.
const HONORIFIC = /(?:^|[^\p{L}\p{M}\p{N}'’-])(?:mr|mrs|ms|miss|mx|dr|prof|sir|dame|rev|herr|frau|hr|fr|mme|mlle)\.?$/iu;
// The same abbreviations where they are not a title: after a number ("40
// Fr." francs, "2 Hr", "Form 12 Rev."), Friday after another weekday ("Mo –
// Fr", "Mo bis Fr") and Drive in a street address ("12 Oak Dr.").
const NOT_TITLE = /(?:\d\S*\s*\p{L}+|(?:^|[^\p{L}\p{M}\p{N}])(?:mo|di|mi|do|sa|so)\.?\s*(?:[-–—,&]|bis|und|u\.)?\s*fr|\d\S*(?:\s+[\p{L}\p{M}'’-]+\.?){1,3}\s+dr)\.?$/iu;
// Only the end of the text is looked at, so a long run of digits takes
// linear time.
const isTitle = (s) => HONORIFIC.test(s) && !NOT_TITLE.test(s.slice(-80));
function labelWords(s) {
  const out = [];
  const segs = s.split(/(?<!\d):(?!\/\/)|(?<=\d):(?!\/\/|\d)/);
  // Whether the text after colon i reads as a sentence, leaving out the
  // word before the next colon (the next label or speaker).
  // A sentence someone said is two or more words, one of them in lower case
  // ("I was there"), rather than a name ("Quinn Arbor"), a number or a
  // single word. Words are taken between spaces here, so an address
  // ("quinn@arbor.com", "www.arbor.com") is one word, not a sentence.
  const said = (i) => {
    const ws = segs[i + 1].split(/\s+/u).filter((t) => wordsOf(t).length);
    if (i + 1 < segs.length - 1 && labelEnd(segs[i + 1])) ws.pop();
    return ws.length >= 2 && ws.some((t) => /^\p{Ll}/u.test(wordsOf(t)[0]));
  };
  for (let i = 0; i < segs.length - 1; i++) {
    const cut = Math.max(segs[i].lastIndexOf(','), segs[i].lastIndexOf(';'), segs[i].search(/[\n\r][^\n\r]*$/));
    const end = labelEnd(segs[i].slice(cut + 1));
    if (!end) continue;
    const seg = end;
    const keys = keysOf(seg);
    const ws = wordsOf(seg);
    const last = ws[ws.length - 1];
    if (!(i === 0 || cut >= 0)) {
      // After an earlier label's value: a speaker after the end of a sentence.
      const before = end.slice(0, end.length - last.length).trimEnd();
      if (allCaps(last) && SENTENCE_END.test(before) && said(i)) continue;
      if (isTitle(before)) continue;
      // Only the label word itself: a label with no word of its own ("A:"
      // in "Q: Did you see Arbor? A: Yes") does not take the word before it.
      for (const k of keysOf(last)) out.push(k, ...partsOf(k));
      continue;
    }
    const lineStart = cut < 0 || segs[i][cut] === '\n' || segs[i][cut] === '\r';
    if (ws.length === 1 && lineStart && allCaps(ws[0]) && said(i)) continue;
    const label =
      ws.length === 1 ||
      (ws.length <= 3 &&
        ws.some(isFormLabel) &&
        ws.slice(1).every((w) => isFormLabel(w) || !/^\p{Lu}/u.test(w) || LABEL_JOIN.test(w.toLowerCase())));
    if (label) for (const k of keys) out.push(k, ...partsOf(k));
  }
  return out;
}
// A label word written in lower case in a text, as a word or the start of
// one split from camel case ("day Of Birth").
const lowerIn = (text, k) => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{Ll}\\p{M}\\p{N}])`, 'u').test(text);
// Script code with its comments and regular-expression literals blanked
// out and its string literals kept as written, so an apostrophe in
// "// don't" or in /'/ does not start a string. A string left open at a
// line break (or the end) is closed there, and so is a /* comment. A slash
// starts a regular expression where a value cannot end: after an operator
// (but not after i++ or i--: an even run of + or - side by side, while
// "a + +/x/" and "n++ + /x/" start one), a bracket that opens, a comma, nothing, or a
// keyword such as return (but not obj.in, a property), and only when the
// expression closes on the same line; otherwise it divides. After } it can
// be either: braceRegex says which is taken (see scriptStrings).
const REGEX_AFTER = /^(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/;
// For the slash at i, the index of the slash that closes the regular
// expression it would start, or -1 when the line ends first. Each line is
// read once, backwards, for both states of the scan (in a [class] or not),
// so a line full of slashes that never close takes linear time.
function regexEnds(code) {
  let from = 0, to = -1, inNormal = null;
  return (i) => {
    if (i < from || i >= to) {
      let e = i;
      while (e < code.length && code[e] !== '\n' && code[e] !== '\r') e++;
      const len = e - i + 2;
      const gn = new Int32Array(len).fill(-1); // from here, outside a class
      const gc = new Int32Array(len).fill(-1); // from here, inside one
      for (let j = e - 1; j > i; j--) {
        const c = code[j], x = j - i;
        if (c === '\\') [gn[x], gc[x]] = [gn[x + 2], gc[x + 2]];
        else if (c === '/') [gn[x], gc[x]] = [j, gc[x + 1]];
        else if (c === '[') [gn[x], gc[x]] = [gc[x + 1], gc[x + 1]];
        else if (c === ']') [gn[x], gc[x]] = [gn[x + 1], gn[x + 1]];
        else [gn[x], gc[x]] = [gn[x + 1], gc[x + 1]];
      }
      [from, to, inNormal] = [i, e, gn];
    }
    return inNormal[i + 1 - from];
  };
}
function scriptCode(code, braceRegex = true) {
  let out = '';
  let last = ''; // the last character of code outside strings and comments
  let word = ''; // the word that ends there, if any
  let dotWord = false; // whether that word follows a dot (obj.in)
  let signRun = 0; // how many of the same + or - end the code, side by side
  let open = false; // whether no */ is left in the code
  const n = code.length;
  const regexEnd = regexEnds(code);
  for (let i = 0; i < n; ) {
    const c = code[i];
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      // A backslash skips the character after it, both of a \r\n line break.
      while (j < n && code[j] !== c && (c === '`' || (code[j] !== '\n' && code[j] !== '\r'))) j += code[j] !== '\\' ? 1 : code[j + 1] === '\r' && code[j + 2] === '\n' ? 3 : 2;
      if (j < n && code[j] === c) out += code.slice(i, j + 1);
      else {
        const body = code.slice(i, Math.min(j, n));
        out += body + (/(?:^|[^\\])(?:\\\\)*\\$/.test(body) ? '\\' : '') + c;
      }
      i = Math.min(j + 1, n);
      [last, word] = [c, ''];
    } else if (c === '/' && code[i + 1] === '/') {
      while (i < n && code[i] !== '\n' && code[i] !== '\r') i++;
    } else if (c === '/' && code[i + 1] === '*') {
      let e = open ? -1 : code.indexOf('*/', i + 2);
      if (e >= 0) e += 2;
      else {
        open = true;
        for (e = i + 2; e < n && code[e] !== '\n' && code[e] !== '\r'; e++);
      }
      i = e;
      out += ' ';
    } else if (
      c === '/' &&
      (last === '' ||
        (/[(,=:[!&|?{;+\-*%<>~^]/.test(last) && !((last === '+' || last === '-') && signRun % 2 === 0)) ||
        (last === '}' && braceRegex) ||
        (REGEX_AFTER.test(word) && !dotWord)) &&
      regexEnd(i) >= 0
    ) {
      out += ' ';
      i = regexEnd(i) + 1;
      [last, word] = [')', ''];
    } else {
      out += c;
      if (!/\s/.test(c)) {
        if (/[\w$]/.test(c) && !/[\w$]/.test(last)) dotWord = last === '.';
        word = /[\w$]/.test(c) ? (/[\w$]/.test(last) ? word : '') + c : '';
        signRun = c === '+' || c === '-' ? (code[i - 1] === c && last === c ? signRun + 1 : 1) : 0;
        last = c;
      }
      i++;
    }
  }
  return out;
}
// The name a script looks a field up by (getField("Insurance")) names the
// field, not what anyone wrote into it.
const FIELD_LOOKUP = /\b(getField(?:Object)?)\s*\(\s*(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)\s*\)/g;
// The string literals of a script ("...", '...' or `...`): what a form tool
// writes into one (a field value, a message). The code around them is
// full of words a page may use for other things ("new Date()", "total").
// A slash after } may start a regular expression (a statement after a
// block) or divide (an object or function before it): where the code has
// one, the strings read both ways are kept, so neither reading hides one.
// A literal is read as written and with its escapes read ("\x41rbor",
// "\u0041rbor", "\101rbor"), and literals joined with + ("Qu" + "inn") are
// read joined too. A backslash at the end of a line continues the string.
const LITERAL = /"((?:\\[^]|[^"\\])*)"|'((?:\\[^]|[^'\\])*)'|`((?:\\[^]|[^`\\])*)`/g;
const LITERAL_RUN = new RegExp(`(?:${LITERAL.source})(?:\\s*\\+\\s*(?:${LITERAL.source}))*`, 'g');
const JS_ESCAPES = { n: '\n', r: '\n', t: '\t', b: ' ', f: ' ', v: ' ' };
const unescapeJs = (s) =>
  s.replace(/\\(?:x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|([0-3][0-7]{0,2}|[4-7][0-7]?)|(\r\n|[\n\r\u2028\u2029])|([^]))/g, (m, x, ub, u, oct, nl, c) => {
    if (x != null || ub != null || u != null) return String.fromCodePoint(Math.min(parseInt(x ?? ub ?? u, 16), 0x10ffff));
    if (oct != null) return String.fromCharCode(parseInt(oct, 8));
    return nl != null ? '' : JS_ESCAPES[c] ?? c;
  });
const literals = (code) => {
  const out = [];
  for (const [run] of code.replace(FIELD_LOOKUP, '$1()').matchAll(LITERAL_RUN)) {
    const parts = [...run.matchAll(LITERAL)].map((m) => m[1] ?? m[2] ?? m[3]);
    const read = parts.map(unescapeJs);
    parts.forEach((p, i) => out.push(p === read[i] ? p : `${p} ${read[i]}`));
    if (parts.length > 1) out.push(read.join(''));
  }
  return out;
};
const scriptStrings = (code) => {
  const out = literals(scriptCode(code));
  if (/\}\s*\//.test(code)) {
    const have = new Set(out);
    for (const s of literals(scriptCode(code, false))) if (!have.has(s)) out.push(s);
  }
  return out.join(' ');
};
// The description of a link that only spells out the address it opens
// ("https://www.example.org/" or "www.example.org" on a link to it).
const sameAddress = (a, b) => {
  const plain = (u) => clean(u).toLowerCase().replace(/^[a-z][\w+.-]*:\/\//, '').replace(/(?<!\/)\/+$/, '');
  return typeof a === 'string' && typeof b === 'string' && plain(a) !== '' && plain(a) === plain(b);
};
// A description that is an address itself: one word with a scheme
// ("https://", "mailto:") or starting "www.".
const LOOKS_LIKE_ADDRESS = /^(?:[a-z][\w+.-]*:\/\/|mailto:|www\.)\S*$/i;
const OUTSIDE_SOURCES = {
  outline: {
    noun: 'bookmark title',
    where: 'the bookmarks panel of any PDF reader',
    fix: 'Edit or delete the bookmark (in Acrobat: the Bookmarks panel), then save as a new file.',
  },
  comment: {
    noun: 'comment',
    where: 'the comments list of any PDF reader',
    fix: "Delete the comment, or use Acrobat's Remove hidden information to remove all comments, then save as a new file.",
  },
  field: {
    noun: 'form field value',
    where: "the form's data, which any PDF reader can show or export",
    fix: 'Clear the form field, or flatten the form after checking what it shows, then save as a new file.',
  },
  fieldName: {
    noun: 'form field name',
    where: "a form field's name (its /T), which any PDF tool shows and the form's exported data carries",
    fix: 'Rename the form field (in Acrobat: Prepare Form, then the field\'s Properties > General), or flatten the form, then save as a new file.',
  },
  tooltip: {
    noun: 'form field tooltip',
    where: "a form field's tooltip (its /TU), which readers show when you point at the field and screen readers read aloud as its name",
    fix: "Edit or clear the field's tooltip (in Acrobat: the field's Properties > General), or flatten the form, then save as a new file.",
  },
  appearance: {
    noun: 'form field appearance',
    where: "a form field's stored appearance, which a reader may show or print",
    fix: 'Clear the form field and delete any hidden fields, or flatten the form after checking what it shows, then save as a new file.',
  },
  hiddenAnnot: {
    noun: 'hidden annotation appearance',
    where: "the stored appearance of an annotation (such as a stamp or text box) flagged hidden or in a layer that is switched off, which any PDF tool can show again",
    fix: "Delete the hidden annotation, or use Acrobat's Remove hidden information, then save as a new file.",
  },
  alt: {
    noun: 'tag text entry',
    many: 'tag text entries',
    where: 'the tags (alternate text, actual text or expansion text) that screen readers read aloud and copying uses',
    fix: 'Edit or remove the text in the tags (in Acrobat: the Tags panel, or Reading order), then save as a new file.',
  },
  uri: {
    noun: 'link address',
    where: 'a link or bookmark, which any PDF reader shows when you point at it',
    fix: 'Edit or remove the link, then save as a new file.',
  },
  linkText: {
    noun: 'link description',
    where: "a link's description (its /Contents), which screen readers read aloud and some readers show when you point at the link",
    fix: "Edit or clear the link's description, or remove the link, then save as a new file.",
  },
  action: {
    noun: 'action script',
    where: 'a script that a page, form field or link runs (its /AA or /A action), which any PDF tool can list',
    fix: "Remove the script from the page, field or link (in Acrobat: the Actions tab of its Properties, or Remove hidden information), then save as a new file.",
  },
  script: {
    noun: 'document script',
    where: 'the JavaScript the file keeps for the whole document (its /JavaScript name tree or the action it runs when it opens), which any PDF tool can list',
    fix: "Remove the document JavaScript (in Acrobat: Tools > JavaScript > Document JavaScripts, or Remove hidden information), then save as a new file.",
  },
  label: {
    noun: 'page label',
    where: 'the page number box of any PDF reader',
    fix: 'Change the page labels back to plain numbers (in Acrobat: Page thumbnails > Page labels), then save as a new file.',
  },
  meta: {
    noun: 'document property',
    where: 'the document properties or the XMP metadata, which any PDF reader shows under File > Properties',
    fix: "Clear the property in File > Properties, or use Acrobat's Remove hidden information, then save as a new file.",
  },
  redact: {
    noun: 'redaction mark note',
    where: "the note of a redaction mark, which the comments list of any PDF reader shows whether or not the mark was applied",
    fix: 'Delete the redaction mark, or clear its note, after applying it (in Acrobat: Redact > Apply), then save as a new file.',
    coverTitle: 'Redaction mark note spells out what it covers',
    coverDetail: (n) =>
      `This redaction mark carries a note with ${n === 1 ? 'a word' : 'words'} that no page shows, so it most likely names what the mark covers or removed. A tool can copy the marked text into the mark's note. The note stays in the file, in the comments list of any PDF reader, whether or not the mark was applied.`,
  },
  dest: {
    noun: 'named destination',
    where: 'the list of named destinations, which some readers show and any PDF tool can read',
    fix: 'Rename or remove the named destination (in Acrobat: the Destinations panel), then save as a new file.',
  },
  signature: {
    noun: 'digital signature detail',
    where: "a digital signature's name, reason, location or contact details, which any PDF reader shows in the signature's properties",
    fix: "Remove the signature, then save as a new file and sign that one without the detail. Changing a signed file breaks its signature.",
  },
  layer: {
    noun: 'layer name',
    where: 'the names of the layers, which the Layers panel of a PDF reader lists',
    fix: 'Rename the layer (in Acrobat: the Layers panel), or flatten the layers, then save as a new file.',
  },
  caption: {
    noun: 'button caption',
    where: "a button's captions (its /MK), some of which show only when you point at or press the button",
    fix: "Change the button's caption (in Acrobat: the button's Properties > Options), or flatten the form, then save as a new file.",
  },
  exportValue: {
    noun: 'check box or radio button value',
    where: "the value a check box or radio button stands for, which the form's exported data carries",
    fix: "Change the export value (in Acrobat: the field's Properties > Options), or flatten the form, then save as a new file.",
  },
  fileDesc: {
    noun: 'attachment description',
    where: "an attached file's description (its /Desc), which the attachments panel of a PDF reader shows",
    fix: "Edit the description in the attachments panel, or remove the attachment, then save as a new file.",
  },
  thread: {
    noun: 'article thread title',
    where: "the document's article threads, which some readers list in an Articles panel",
    fix: 'Rename or delete the article (in Acrobat: the Articles panel), then save as a new file.',
  },
  tagTitle: {
    noun: 'tag title',
    where: "the title of a structure element (its /T), which the Tags panel of an editor shows",
    fix: "Edit or clear the title (in Acrobat: the Tags panel, the tag's Properties), then save as a new file.",
  },
  partMeta: {
    noun: 'metadata of a page or image',
    where: 'an XMP metadata block attached to a page, an image or a placed drawing, which came with it from the file it was made in',
    fix: "Use Acrobat's Remove hidden information (or a tool that strips the metadata of images and pages), then save as a new file.",
  },
  xfa: {
    noun: 'XFA form data',
    where: "the data of an XFA form (its /XFA), a second copy of the form's values that Acrobat reads and other tools can export",
    fix: "Print the form to a new PDF, or remove its XFA data with a PDF tool, then check the new file.",
  },
};
// An annotation's author (/T) and subject (/Subj) are reported as its
// comment, and a choice field's options (/Opt) as its value.
OUTSIDE_SOURCES.author = OUTSIDE_SOURCES.comment;
OUTSIDE_SOURCES.subject = OUTSIDE_SOURCES.comment;
OUTSIDE_SOURCES.option = OUTSIDE_SOURCES.field;

// PDFDocEncoding where it differs from Latin-1: 0x18..0x1f and 0x80..0xa0.
const PDFDOC = {
  0x18: 0x2d8, 0x19: 0x2c7, 0x1a: 0x2c6, 0x1b: 0x2d9, 0x1c: 0x2dd, 0x1d: 0x2db, 0x1e: 0x2da, 0x1f: 0x2dc,
  0x80: 0x2022, 0x81: 0x2020, 0x82: 0x2021, 0x83: 0x2026, 0x84: 0x2014, 0x85: 0x2013, 0x86: 0x192, 0x87: 0x2044,
  0x88: 0x2039, 0x89: 0x203a, 0x8a: 0x2212, 0x8b: 0x2030, 0x8c: 0x201e, 0x8d: 0x201c, 0x8e: 0x201d, 0x8f: 0x2018,
  0x90: 0x2019, 0x91: 0x201a, 0x92: 0x2122, 0x93: 0xfb01, 0x94: 0xfb02, 0x95: 0x141, 0x96: 0x152, 0x97: 0x160,
  0x98: 0x178, 0x99: 0x17d, 0x9a: 0x131, 0x9b: 0x142, 0x9c: 0x153, 0x9d: 0x161, 0x9e: 0x17e, 0xa0: 0x20ac,
};

// A lone UTF-16 surrogate: what a strict UTF-16 decoder rejects.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

// A PDF text string (its raw bytes as a Latin-1 string) as Unicode: UTF-16BE
// after a FE FF mark, UTF-8 after EF BB BF, and PDFDocEncoding otherwise.
// Language escapes (ESC ... ESC) are dropped on every path, as pdf.js does.
export function decodeTextString(raw) {
  // UTF-16 with its byte order mark: big-endian as the spec says, or
  // little-endian, which some tools write and pdf.js reads too. Like pdf.js,
  // a string that is not valid UTF-16 (a lone surrogate) is read as
  // PDFDocEncoding instead, mark and all; so is invalid UTF-8.
  const be = raw.startsWith('\xfe\xff');
  if (be || raw.startsWith('\xff\xfe')) {
    const [hi, lo] = be ? [0, 1] : [1, 0];
    let s = '';
    for (let i = 2; i + 1 < raw.length; i += 2) s += String.fromCharCode((raw.charCodeAt(i + hi) << 8) | raw.charCodeAt(i + lo));
    if (!LONE_SURROGATE.test(s)) return s.replace(/\x1b[^\x1b]*(?:\x1b|$)/g, '');
  } else if (raw.startsWith('\xef\xbb\xbf')) {
    try {
      const s = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(raw, (c) => c.charCodeAt(0) & 0xff));
      return s.replace(/\x1b[^\x1b]*(?:\x1b|$)/g, '');
    } catch {}
  }
  // Bytes PDFDOC leaves out map to themselves, 0x9F included, as in pdf.js.
  let s = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i) & 0xff;
    if (c === 0x1b) {
      while (++i < raw.length && (raw.charCodeAt(i) & 0xff) !== 0x1b);
      continue;
    }
    s += String.fromCharCode(PDFDOC[c] ?? c);
  }
  return s;
}

const ESC = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
// The string object starting at src[at], '(' or '<': its raw bytes as a
// Latin-1 string and the offset just past it. null when there is no string
// there or it never closes.
export function readPdfString(src, at) {
  if (src[at] === '<') {
    if (src[at + 1] === '<') return null;
    const end = src.indexOf('>', at);
    if (end < 0) return null;
    let hex = src.slice(at + 1, end).replace(/\s+/g, '');
    if (/[^0-9a-f]/i.test(hex)) return null;
    if (hex.length % 2) hex += '0';
    let s = '';
    for (let i = 0; i < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
    return { raw: s, end: end + 1 };
  }
  if (src[at] !== '(') return null;
  let s = '';
  for (let i = at + 1, depth = 1; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') {
      const d = src[++i];
      if (d in ESC) s += ESC[d];
      else if (d >= '0' && d <= '7') {
        let oct = d;
        while (oct.length < 3 && src[i + 1] >= '0' && src[i + 1] <= '7') oct += src[++i];
        s += String.fromCharCode(parseInt(oct, 8) & 0xff);
      } else if (d === '\r') {
        if (src[i + 1] === '\n') i++;
      } else if (d !== '\n' && d !== undefined) s += d;
    } else if (c === '(') {
      depth++;
      s += c;
    } else if (c === ')') {
      if (--depth === 0) return { raw: s, end: i + 1 };
      s += c;
    } else s += c;
  }
  return null;
}

// How many characters may be read in all for strings or dictionaries that
// each start at a match in `text`. They lie one after the other in a real
// file, so once through is enough; in a crafted one each may hold all that
// follow, or never close, and reading every one to its end would take hours.
// Where that stops the reading, objs.tangled is set (see checkTangled).
const readAllowance = (text) => 4 * text.length + 1e6;

// Tag text in a stretch of PDF syntax: every /Alt, /ActualText or /E whose
// value is a string.
const TAG_KEY = /\/(?:Alt|ActualText|E)(?![\w#.+-])\s*(?=[(<])/g;
function tagStrings(text, objs = {}) {
  const out = [];
  if (!/\/(?:Alt|ActualText|E)\b/.test(text)) return out;
  let left = readAllowance(text);
  for (const m of text.matchAll(TAG_KEY)) {
    if (left < 0) {
      objs.tangled = true;
      break;
    }
    const at = m.index + m[0].length;
    const s = readPdfString(text, at);
    if (s) out.push(decodeTextString(s.raw));
    let end = s ? s.end : text.length;
    if (!s && text[at] === '<') end = (text.indexOf('>', at) + 1) || end;
    left -= end - at;
  }
  return out;
}

// The marked-content sequences of a content stream, in the order of their
// BMC or BDC, as pdf.js numbers them (see walkOperatorList): how many there
// are, and the tag text in the dict written inline before each BDC, by
// sequence number. Strings, comments and inline image data are skipped.
export function markedTags(data) {
  const tags = new Map();
  let count = 0;
  let dict = null; // the last dict operand, if nothing came after it
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (c === '%') {
      while (i < data.length && data[i] !== '\n' && data[i] !== '\r') i++;
    } else if (c === '(') {
      const s = readPdfString(data, i);
      if (!s) break;
      i = s.end - 1;
      dict = null;
    } else if (c === '<' && data[i + 1] === '<') {
      dict = balancedDict(data, i);
      if (!dict) break;
      i += dict.length - 1;
    } else if (c === '<') {
      const end = data.indexOf('>', i);
      if (end < 0) break;
      i = end;
      dict = null;
    } else if (c === '/') {
      while (i + 1 < data.length && !/[\s/<>[\]()%{}]/.test(data[i + 1])) i++;
    } else if (/[A-Za-z'"]/.test(c)) {
      let j = i;
      while (j + 1 < data.length && /[A-Za-z0-9*'"]/.test(data[j + 1])) j++;
      const op = data.slice(i, j + 1);
      i = j;
      if (op === 'BMC') count++;
      else if (op === 'BDC') {
        const found = dict ? tagStrings(dict) : [];
        if (found.length) tags.set(count, found);
        count++;
      } else if (op === 'ID') {
        // Inline image data runs to an EI on its own.
        const m = /\sEI(?=[\s%/[<(]|$)/g;
        m.lastIndex = i + 2;
        const e = m.exec(data);
        if (!e) break;
        i = e.index + 2;
      }
      dict = null;
    } else if (!/\s/.test(c) && !/[\d.+-]/.test(c)) dict = null;
  }
  return { count, tags };
}

// Every object in the file, read straight from the bytes: number -> its
// dict text (stream data left out) and, for a stream, its offset. The last
// copy of a number wins, as in the newest revision. Objects inside object
// streams are read too. This needs no cross-reference data, so a damaged
// file is read as far as it goes. objs.streams lists every copy of every
// stream object, for checkUnpackedSizes; objs.unread says that an object
// stream could not be read, as in an encrypted file.
async function rawObjects(src, bytes) {
  const objs = new Map();
  objs.streams = [];
  // The copies before `had` and `had` itself, in the list `had` kept: a new
  // list for each of many thousand copies would fill memory.
  const olderOf = (had) => {
    if (!had) return null;
    const list = had.older ?? [];
    list.push(had.body);
    return list;
  };
  const heads = /(?<![\d.])(\d+)\s+(\d+)\s+obj\b/g;
  const stms = [];
  for (let m; (m = heads.exec(src)); ) {
    const start = m.index + m[0].length;
    let end = src.indexOf('endobj', start);
    if (end < 0) break;
    let body = src.slice(start, end);
    const kw = /\bstream\r?\n/.exec(body);
    if (kw) {
      body = body.slice(0, kw.index);
      // Skip the stream's data by its length, as imageStreams does: an
      // embedded file or any other stream may hold "endobj" and whole
      // objects, which must not replace the file's own.
      const s = streamBytes(src, bytes, m.index, +m[1]);
      if (s) {
        const e = src.indexOf('endobj', s.data.byteOffset - bytes.byteOffset + s.data.length);
        if (e >= 0) end = e;
      }
    }
    // An object written again later (an incremental save) keeps the dict
    // texts of its earlier copies, for what earlier versions referenced.
    const had = objs.get(+m[1]);
    objs.set(+m[1], { body, stream: kw ? m.index : null, at: m.index, older: olderOf(had) });
    if (kw) objs.streams.push({ num: +m[1], at: m.index });
    if (kw && /\/Type\s*\/ObjStm\b/.test(body)) stms.push({ num: +m[1], at: m.index });
    heads.lastIndex = end + 6;
  }
  const ctx = { src, bytes, stms: new Map(), lenient: true };
  for (const { num, at } of stms) {
    const list = await objectStream(ctx, num, { offset: at }).catch((err) => {
      if (err?.plain) throw err; // unpacks too far: the file is turned away
      return null;
    });
    if (!list) objs.unread = true;
    for (const o of list || []) {
      const had = objs.get(o.num);
      if (!had || had.at < at) objs.set(o.num, { body: o.body, stream: null, at, older: olderOf(had) });
      else (had.older ??= []).push(o.body);
    }
  }
  return objs;
}

// Text a content stream shows (Tj, TJ, ' and "), with its bytes read as
// single-byte text. The pieces of one TJ array are joined without a space,
// and inline image data is skipped.
function shownStrings(data) {
  const out = [];
  let arr = null;
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (c === '%') {
      while (i < data.length && data[i] !== '\n' && data[i] !== '\r') i++;
    } else if (c === '(' || (c === '<' && data[i + 1] !== '<')) {
      const s = readPdfString(data, i);
      if (!s) break;
      const t = decodeTextString(s.raw);
      if (arr) arr.push(t);
      else out.push(t);
      i = s.end - 1;
    } else if (c === '<') i++;
    else if (c === 'I' && data[i + 1] === 'D' && /\s/.test(data[i - 1] ?? ' ') && /\s/.test(data[i + 2] ?? '')) {
      // Inline image data runs to an EI on its own, as in markedTags: its
      // bytes are no strings, and a "(" in them must not swallow the text.
      const m = /\sEI(?=[\s%/[<(]|$)/g;
      m.lastIndex = i + 2;
      const e = m.exec(data);
      if (!e) break;
      i = e.index + 2;
    } else if (c === '[') arr = [];
    else if (c === ']' && arr) {
      out.push(arr.join(''));
      arr = null;
    }
  }
  return out;
}

// The marked-content sequences of a page that draw a black box over a line
// of text: every fill in them is a solid dark box, and one of those sits on
// a line of text and about as tall as it, as a redaction bar does (not a
// letter, a rule or a page background). Tag text on such a sequence most
// likely spells out what the box covers. Their numbers and MCIDs.
function coverSequences(p) {
  const out = { seqs: new Set(), mcids: new Set() };
  if (!p.marked?.length) return out;
  const textRuns = p.runs.filter((run) => !(run.ocHidden || run.annot || run.size < 2 || !run.box || !clean(run.str)));
  let split = null;
  const covers = [];
  const others = [];
  for (const r of p.rects) {
    if (r.annot || r.ocHidden) continue;
    if (!(r.opaque && !r.shaped && r.lum < DARK)) others.push(r.idx);
    else if (coverage(p.view, r.box) < 0.9) {
      split ??= splitRuns(textRuns);
      const line = barLine(split, r.box);
      if (line.runs.length && !partOfDrawing(p, r, line.sideways)) covers.push(r.idx);
    }
  }
  if (!covers.length) return out;
  for (const x of [...p.shapes, ...p.images]) if (!x.annot && !x.ocHidden) others.push(x.idx);
  others.sort((a, b) => a - b);
  // Whether any other fill falls between operators from and to.
  const otherIn = (from, to) => {
    let lo = 0, hi = others.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (others[mid] <= from) lo = mid + 1;
      else hi = mid;
    }
    return lo < others.length && others[lo] < to;
  };
  for (const m of p.marked) {
    if (!covers.some((i) => i > m.from && i < m.to) || otherIn(m.from, m.to)) continue;
    out.seqs.add(m.n);
    if (m.mcid != null) out.mcids.add(m.mcid);
  }
  return out;
}

// Words a tool writes as the tag text of a box in place of what it covers.
// Words a redaction mark's note uses to give the reason, not the content:
// "Redacted per FOIA (b)(6)", "Privacy: personal data".
const REDACT_REASON = /^(?:per|under|see|and|or|of|the|by|for|to|foia|privacy|private|personal|data|information|info|pii|phi|gdpr|dsgvo|art|article|section|sec|exemption|exemptions|reason|code|law|act|rule|note|mark|marked|area|content|contents|overlay|redactions|sensitive|internal)$/u;
const COVER_LABEL = /^(?:redacted|redaction|redact|withheld|removed|deleted|exempt|exemption|confidential|privileged|classified|censored|sealed|blank|black|box|bar|rectangle|text|name|names|b\d|x+|_+|[-–—]+)$/u;

// Tag text from the raw objects (structure elements, marked-content
// property lists) and from the marked-content dicts written inline in each
// page's content streams, plus the stored appearance text of hidden form
// fields (pdf.js does not draw those). The page is known from a structure
// element's /Pg, from the content stream the dict sits in, or from the
// field's page.
const FIELD_MAX = 5000; // form field objects read per document
const FIELD_DEPTH = 32; // levels of /Kids followed

// The catalog the file opens with: the one /Root names in the trailer or
// cross-reference stream written last (after an incremental save, an
// earlier catalog may still be in the file under another number), or,
// where no /Root is found or it names no catalog (a dict with no /Type
// /Catalog and no /Pages), the catalog written last. Null if none.
function rootCatalog(src, objs) {
  const ROOT = /\/Root\s*(\d+)\s+\d+\s+R(?![\w#])/;
  let at = -1;
  let root = null;
  for (const [d, index] of dictsAfter(src, /\btrailer\s*<</g, objs)) {
    const r = ROOT.exec(d);
    if (r && index > at) [at, root] = [index, +r[1]];
  }
  for (const o of objs.values()) {
    if (o.stream == null || o.at <= at || !/\/Type\s*\/XRef(?![\w#.+-])/.test(o.body)) continue;
    const r = ROOT.exec(o.body);
    if (r) [at, root] = [o.at, +r[1]];
  }
  const d = root != null ? objDict(objs, root, FIELD_MAX) : null;
  if (d instanceof Map && (nameOf(entry(objs, d, 'Type')) === 'Catalog' || d.has('Pages'))) return d;
  let last = null;
  for (const [num, o] of objs) {
    if (/\/Type\s*\/Catalog(?![\w#.+-])/.test(o.body) && (!last || o.at > last.at)) last = { num, at: o.at };
  }
  return last ? objDict(objs, last.num, FIELD_MAX) : null;
}

// Form fields read from the raw file, for what pdf.js leaves out. The
// field tree under /AcroForm /Fields is walked from the catalog the file
// opens with (see rootCatalog), then from every other catalog in the file:
// an earlier revision's form is still in the file after a save that
// dropped it.
// - Text and choice fields with no widget on any page: a field written
//   with no /Subtype and no /Kids (a value with nowhere to show) pdf.js
//   leaves out of getFieldObjects. Such a field is skipped when it or a
//   widget under it was read already (fieldsRead: object numbers). Its
//   value (/V) and default value (/DV) go to add() as field values.
// - A field's rich-text value (/RV), which pdf.js does not read, with its
//   XHTML tags left out, unless it says what /V says.
// - The name (/T) and scripts (/A, /AA, and the actions their /Next names)
//   of a field with no widget on a page (onPage: widget object number ->
//   page), which pdf.js gives only for widgets on a page.
// - The tooltip (/TU) of a field that is not itself a widget on a page:
//   pdf.js reads it from the widget only, not from the parent field that
//   holds it when a field has widgets of its own.
// /Fields and /Kids are read up to FIELD_MAX entries, and an array several
// fields or catalogs share by reference (or a form several catalogs share)
// is read once, so a hostile file cannot make the walk quadratic.
const READ_VALUE = 1; // the field's value was read (pdf.js or here)
const READ_PAGE = 2; // a widget of the field is on a page
const FIELD_ACTIONS = { K: 'Keystroke', F: 'Format', V: 'Validate', C: 'Calculate', E: 'MouseEnter', X: 'MouseExit', D: 'MouseDown', U: 'MouseUp', Fo: 'Focus', Bl: 'Blur', PO: 'PageOpen', PC: 'PageClose', PV: 'PageVisible', PI: 'PageInvisible' };
// The words of a rich-text value (XHTML), its tags dropped and its
// character references read. A tag that breaks a line (<p>, <br>, <li>...)
// or a declaration stands for a space; any other (<span>, <b>) for
// nothing, since it can start or end inside a word (<b>Q</b>uinn). A tag
// is matched up to the next < or >, so a value full of unclosed < takes
// linear time.
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const charRefs = (s) =>
  s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi, (m, d, h, n) =>
    n ? ENTITIES[n.toLowerCase()] : String.fromCodePoint(Math.min(parseInt(d ?? h, d ? 10 : 16), 0x10ffff)),
  );
const richWords = (s) =>
  charRefs(
    s
      .replace(/<(?:[?!]|\/?(?:p|br|div|body|html|li|ul|ol|table|tr|td|th|h[1-6]|hr|blockquote|pre)(?![\w:.-]))[^<>]*>/gi, ' ')
      .replace(/<[^<>]*>/g, ''),
  );
async function rawFields(src, bytes, objs, pages, fieldsRead, onPage, add, fieldWords, scripts = scriptCache()) {
  const cat = rootCatalog(src, objs);
  const pageOf = new Map(pages.filter((p) => p.ref).map((p) => [p.ref.num, p.n]));
  const stream = async (num) => {
    const o = objs.get(num);
    if (o?.stream == null) return null;
    const s = await readStream(src, bytes, o.stream, num, objs).catch(() => null);
    return s ? latin1(s.data) : null;
  };
  // A text string, or a text stream (a /V or /RV may be one), as Unicode.
  const textOf = async (v) => {
    if (v?.str != null) return decodeTextString(v.str);
    if (v instanceof Map && v.num != null) {
      const s = await stream(v.num);
      return s != null ? decodeTextString(s) : null;
    }
    return null;
  };
  const strings = (v) => (v?.str != null ? [v.str] : Array.isArray(v) ? v.filter((x) => x?.str != null).map((x) => x.str) : []);
  // Object number -> what was read of it (READ_VALUE | READ_PAGE);
  // undefined while it is being walked, so a field that is its own
  // ancestor (a /Kids cycle) does not count as read.
  const seen = new Map();
  // An array by reference -> what was read of its fields; undefined while
  // it is being walked.
  const lists = new Map();
  let left = FIELD_MAX;
  // The code of each script stream, decoded once (see actionCode), and the
  // codes already given to add() by page: many fields can run one shared
  // script, which was inflated, decoded and cleaned again for each.
  const scriptsAdded = new Map();
  const scriptStreams = new Map(); // page -> object numbers of script streams read
  const walk = async (ref, ft, depth) => {
    const num = ref?.ref;
    if (num != null && seen.has(num)) return seen.get(num) ?? 0;
    if (num == null || depth > FIELD_DEPTH || left-- <= 0) return READ_VALUE | READ_PAGE;
    seen.set(num, undefined);
    const got = await walkField(num, ft, depth);
    seen.set(num, got);
    return got;
  };
  // The fields of a /Fields or /Kids array, written inline or by reference.
  const walkList = async (v, ft, depth) => {
    if (v?.ref != null) {
      if (lists.has(v.ref)) return lists.get(v.ref) ?? 0;
      lists.set(v.ref, undefined);
    }
    const arr = deref(objs, v, 0, FIELD_MAX);
    let got = 0;
    if (Array.isArray(arr)) for (const k of arr) got |= await walk(k, ft, depth);
    if (v?.ref != null) lists.set(v.ref, got);
    return got;
  };
  const walkField = async (num, ft, depth) => {
    const d = objDict(objs, num, FIELD_MAX);
    if (!(d instanceof Map)) return READ_VALUE | READ_PAGE;
    const type = nameOf(entry(objs, d, 'FT')) ?? ft;
    let got = (fieldsRead.has(num) ? READ_VALUE : 0) | (onPage.has(num) ? READ_VALUE | READ_PAGE : 0);
    got |= await walkList(d.get('Kids'), type, depth + 1);
    const page = pageOf.get(d.get('P')?.ref) ?? onPage.get(num) ?? null;
    const own = async (key) => {
      const t = await textOf(entry(objs, d, key));
      return t != null && clean(t) ? t : null;
    };
    if (!onPage.has(num)) add('tooltip', page, await own('TU'));
    if (!(got & READ_PAGE)) {
      add('fieldName', page, fieldWords(await own('T')));
      const aa = entry(objs, d, 'AA');
      const acts = [['Action', d.get('A')], ...(aa instanceof Map ? [...aa].map(([k, v]) => [FIELD_ACTIONS[k] ?? k, v]) : [])];
      // A script stream already read on this page is skipped by its
      // object number, before it is decoded: once the cache is full, it
      // would otherwise be inflated again for every action naming it.
      const nums = scriptStreams.get(page) ?? scriptStreams.set(page, new Set()).get(page);
      const skip = (n) => nums.has(n) || (nums.add(n), false);
      for (const [label, act] of acts) {
        for (const code of await actionCode(objs, act, stream, false, scripts, skip)) {
          // The same code on the same page was looked at already (add()
          // would skip it, but only after cleaning all of it again).
          const done = scriptsAdded.get(page) ?? scriptsAdded.set(page, new Set()).get(page);
          if (done.has(code)) continue;
          done.add(code);
          add('action', page, code, null, label);
        }
      }
    }
    const rich = type === 'Tx' ? await own('RV') : null;
    if (rich) {
      const words = richWords(rich);
      const value = await textOf(entry(objs, d, 'V'));
      if (clean(words) !== clean(value ?? '')) add('field', page, words);
    }
    if (got & READ_VALUE || (type !== 'Tx' && type !== 'Ch')) return got;
    // A choice field's /V holds export values: the display text they stand
    // for is in /Opt, read with the other options.
    if (type === 'Ch') {
      const opt = entry(objs, d, 'Opt');
      const said = new Set(['V', 'DV'].flatMap((k) => strings(entry(objs, d, k))).map(decodeTextString));
      const words = new Set((Array.isArray(opt) ? opt : []).flatMap((o) => strings(deref(objs, o))).map(decodeTextString).filter((v) => !said.has(v)));
      add('option', page, [...words].join(', '), null, await own('T'));
    }
    for (const key of ['V', 'DV']) {
      const v = entry(objs, d, key);
      const vals = v instanceof Map ? [await textOf(v)].filter((x) => x != null) : strings(v).map(decodeTextString);
      if (vals.length && !add('field', page, vals.join(' '))) return READ_VALUE | READ_PAGE;
    }
    return got;
  };
  // Each form, and each /Fields array, by reference is walked once.
  const forms = new Set();
  const walkForm = async (c) => {
    if (!(c instanceof Map)) return;
    const ref = c.get('AcroForm')?.ref;
    if (ref != null) {
      if (forms.has(ref)) return;
      forms.add(ref);
    }
    const form = entry(objs, c, 'AcroForm', FIELD_MAX);
    if (form instanceof Map) await walkList(form.get('Fields'), null, 0);
  };
  await walkForm(cat);
  for (const [num, o] of objs) {
    if (/\/Type\s*\/Catalog(?![\w#.+-])/.test(o.body)) await walkForm(objDict(objs, num, FIELD_MAX));
  }
}

const ACTION_MAX = 64; // actions read in one /Next chain
const SCRIPT_CACHE_CHARS = 1 << 24; // decoded script code kept per audit

// Script stream object number -> its decoded code, for one audit. Holds at
// most SCRIPT_CACHE_CHARS characters; streams past that are decoded each
// time they are read, as before.
function scriptCache() {
  const codes = new Map();
  let size = 0;
  return {
    get: (num) => codes.get(num),
    set: (num, code) => {
      if (size + code.length > SCRIPT_CACHE_CHARS) return;
      size += code.length;
      codes.set(num, code);
    },
  };
}

// The JavaScript an action runs, and the actions its /Next names after it
// (one, or an array, written inline or by reference), read from the raw
// objects: code written as a string or a stream (read with stream()). Up
// to ACTION_MAX actions, each once. afterFirst: leave out the code of the
// first action, which pdf.js gives already (the /OpenAction's). cache: a
// scriptCache() that keeps the code of each stream once decoded. skip:
// called with a script stream's object number; true leaves it out unread.
async function actionCode(objs, act, stream, afterFirst = false, cache = null, skip = null) {
  const out = [];
  const todo = [act];
  const seen = new Set();
  for (let i = 0; i < todo.length && i < ACTION_MAX; i++) {
    let a = todo[i];
    if (a?.ref != null) {
      if (seen.has(a.ref)) continue;
      seen.add(a.ref);
      a = deref(objs, a);
    }
    if (!(a instanceof Map)) continue;
    if (nameOf(a.get('S')) === 'JavaScript' && !(afterFirst && i === 0)) {
      const js = deref(objs, a.get('JS'));
      if (js?.str == null && js?.num != null && skip?.(js.num)) {
        // left out
      } else if (js?.str == null && js?.num != null && cache?.get(js.num) != null) {
        out.push(cache.get(js.num));
      } else {
        const raw = js?.str ?? (js?.num != null ? await stream(js.num) : null);
        if (raw != null) out.push(decodeTextString(raw));
        if (raw != null && js?.str == null) cache?.set(js.num, out[out.length - 1]);
      }
    }
    let next = a.get('Next');
    if (next?.ref != null) {
      const arr = deref(objs, next);
      if (Array.isArray(arr)) next = arr;
    }
    for (const x of Array.isArray(next) ? next : next ? [next] : []) if (todo.length < ACTION_MAX) todo.push(x);
  }
  return out;
}

async function rawText(src, bytes, pages, widgets, add, objs, links = [], scripts = scriptCache()) {
  const stream = async (num) => {
    const o = objs.get(num);
    if (o?.stream == null) return null;
    const s = await readStream(src, bytes, o.stream, num, objs).catch(() => null);
    return s ? latin1(s.data) : null;
  };
  const contentsOf = (p) => {
    const body = p.ref && objs.get(p.ref.num)?.body;
    const c = body && closedValue(body, /\/Contents\s*(\[|\d+\s+\d+\s+R)/g);
    return c ? [...c.matchAll(/(\d+)\s+\d+\s+R/g)].map((r) => +r[1]) : [];
  };
  // Tag text on a marked-content sequence that draws a black box, by page:
  // written in the BDC dict, or in a structure element that names the
  // sequence by its MCID. The sequences pdf.js saw and those read here are
  // matched by number only when both count the same.
  const covered = new Set();
  const coverMcids = new Map();
  for (const p of pages) {
    const { seqs, mcids } = coverSequences(p);
    if (!seqs.size) continue;
    if (mcids.size && p.ref) coverMcids.set(p.ref.num, mcids);
    let all = '';
    for (const num of contentsOf(p)) all += ((await stream(num)) ?? '') + '\n';
    const { count, tags } = markedTags(all);
    if (count !== p.marked.length) continue;
    for (const n of seqs) for (const t of tags.get(n) || []) covered.add(`${p.n}\0${clean(t)}`);
  }
  const onCover = (page, t) => covered.has(`${page}\0${clean(t)}`);
  // The MCIDs a structure element names directly in /K: a number, numbers
  // in an array, or marked-content references.
  const mcidsOf = (body) => {
    const out = [];
    const k = closedValue(body, /\/K(?![\w#.+-])\s*(\[|<<|\d+(?![\d.])(?!\s+\d+\s+R))/g);
    if (!k) return out;
    const v = k.replace(/\d+\s+\d+\s+R\b/g, ' ');
    if (v.startsWith('<<') || v.includes('/MCID')) for (const m of v.matchAll(/\/MCID\s+(\d+)/g)) out.push(+m[1]);
    else for (const m of v.matchAll(/\d+/g)) out.push(+m[0]);
    return out;
  };
  for (const w of widgets) {
    // /AP direct or by reference, with /D or /R before /N, and /N a stream
    // or a dict of states (the one /AS names, else the first).
    let num = null;
    try {
      const wd = objDict(objs, w.num);
      const ap = entry(objs, wd, 'AP');
      const n = ap instanceof Map ? ap.get('N') : null;
      const v = n?.ref != null ? deref(objs, n) : n;
      if (v?.num != null) num = v.num;
      else if (v instanceof Map) {
        const st = v.get(nameOf(wd.get('AS')) ?? '') ?? [...v.values()][0];
        if (st?.ref != null) num = st.ref;
      }
    } catch {
      num = null;
    }
    const data = num != null && (await stream(num));
    if (!data) continue;
    const drawn = clean(shownStrings(data).join(' '));
    if (drawn && !w.vals.includes(drawn) && !(w.source && repeats(drawn, w.vals))) add(w.source ?? 'appearance', w.page, drawn, w.rect);
  }
  // A link's JavaScript actions (/A with /S /JavaScript, and the actions
  // its /Next names after it), which pdf.js does not give: the code is a
  // string or a stream. A script stream already read on the link's page is
  // skipped by its object number (its code was given to add() for that
  // page already), and each stream is decoded once (see rawFields).
  const linkStreams = new Map(); // page -> object numbers of script streams read
  links: for (const l of links) {
    let codes = [];
    const nums = linkStreams.get(l.page) ?? linkStreams.set(l.page, new Set()).get(l.page);
    const skip = (n) => nums.has(n) || (nums.add(n), false);
    try {
      codes = await actionCode(objs, objDict(objs, l.num)?.get?.('A'), stream, false, scripts, skip);
    } catch {
      codes = [];
    }
    for (const code of codes) if (code && !add('action', l.page, code, l.rect, 'Link')) break links;
  }
  // The actions the file's /OpenAction names after its own with /Next:
  // pdf.js gives only the first (with its NUL characters taken out, so the
  // raw code would not match it and would be reported twice).
  try {
    const nums = new Set();
    const skip = (n) => nums.has(n) || (nums.add(n), false);
    for (const code of await actionCode(objs, rootCatalog(src, objs)?.get('OpenAction'), stream, true, scripts, skip)) add('script', null, code, null, 'OpenAction');
  } catch {
    // no open action
  }
  const pageOf = new Map(pages.filter((p) => p.ref).map((p) => [p.ref.num, p.n]));
  for (const { body } of objs.values()) {
    const found = tagStrings(body, objs);
    if (!found.length) continue;
    const pg = /\/Pg\s+(\d+)\s+\d+\s+R/.exec(body);
    const mcids = pg && coverMcids.get(+pg[1]);
    const onBox = !!mcids && mcidsOf(body).some((m) => mcids.has(m));
    for (const t of found) if (!add('alt', pg ? pageOf.get(+pg[1]) ?? null : null, t, null, null, onBox)) return;
  }
  // Each form XObject is read once, for the first page that draws it.
  const formsSeen = new Set();
  let formsLeft = FORM_MAX;
  // Tag text in the form XObjects a content stream draws (Do), and in the
  // forms those draw in turn, up to FORM_DEPTH deep. A form with no
  // /Resources of its own uses the resources of whatever drew it.
  const forms = async (data, resources, page, depth) => {
    if (depth >= FORM_DEPTH || !/\bDo\b/.test(data)) return true;
    const xobjs = dictEntry(objs, resources, 'XObject');
    if (!xobjs) return true;
    const refs = new Map();
    for (const m of xobjs.matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R\b/g)) refs.set(unescName(m[1]), +m[2]);
    for (const m of data.matchAll(/\/([^\s/<>[\]()]+)\s*Do\b/g)) {
      const num = refs.get(unescName(m[1]));
      if (num == null || formsSeen.has(num) || formsLeft <= 0) continue;
      formsSeen.add(num);
      const body = objs.get(num)?.body;
      if (!body || !isForm(objs, body)) continue;
      formsLeft--;
      const inner = await stream(num);
      if (!inner) continue;
      for (const t of tagStrings(inner, objs)) if (!add('alt', page, t)) return false;
      const own = dictEntry(objs, body, 'Resources');
      if (!(await forms(inner, own ?? resources, page, depth + 1))) return false;
    }
    return true;
  };
  for (const p of pages) {
    const body = p.ref && objs.get(p.ref.num)?.body;
    const nums = new Set(contentsOf(p)); // one named again holds the same tags
    if (!nums.size) continue;
    let all = '';
    for (const num of nums) {
      const data = await stream(num);
      if (!data) continue;
      for (const t of tagStrings(data, objs)) if (!add('alt', p.n, t, null, null, onCover(p.n, t))) return;
      all += data + '\n';
    }
    if (!(await forms(all, pageResources(objs, body), p.n, 0))) return;
  }
}

// A name used as text, such as the on state of a check box: most tools
// write it in UTF-8, others in PDFDocEncoding.
const nameText = (s) => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(strBytes(s));
  } catch {
    return decodeTextString(s);
  }
};

// Details kept in the file's objects that no page shows, read from the raw
// file: the name, reason, location and contact details of signatures, layer
// names, button captions, the export values of check boxes and radio buttons
// (the names of their states, and /Opt), attachment descriptions, comment
// subjects, and the titles of article threads and structure elements. Every
// object is looked at, as for tag text, at any depth, since a signature or
// an attachment may be written inside another object. at: object number ->
// { page, rect } of what lies on a page. sigAt: the same for signatures.
const STORED_KEY = /\/(?:ByteRange|Sig|DocTimeStamp|OCG|MK|AP|Opt|Desc|Subj|I|T)(?![\w#.+-])|\/[^\s/<>[\]()]*#[0-9a-f]{2}/i;
// A structure element: most of a tagged file's objects.
const TAG_TITLE = /^\s*<<\s*\/Type\s*\/StructElem(?![\w#.+-])/;
const STORED_SCAN = 200000; // objects looked at per document
function storedDetails(objs, pages, at, sigAt, add, fieldWords) {
  const pageOf = new Map(pages.filter((p) => p.ref).map((p) => [p.ref.num, p.n]));
  const str = (d, key) => {
    const v = entry(objs, d, key);
    return v?.str != null ? decodeTextString(v.str) : null;
  };
  // Not a person's signature: the one that switches on features in Acrobat
  // Reader (/Perms /UR3), whose name is that of an Adobe product.
  const usageRights = (d) => {
    const refs = entry(objs, d, 'Reference');
    return Array.isArray(refs) && refs.some((r) => /^UR3?$/.test(nameOf(entry(objs, deref(objs, r), 'TransformMethod')) || ''));
  };
  const read = (d, where, sig) => {
    const { page = null, rect = null } = where || {};
    const type = nameOf(d.get('Type'));
    const sub = nameOf(d.get('Subtype'));
    const ft = nameOf(d.get('FT'));
    if ((d.has('ByteRange') || type === 'Sig' || type === 'DocTimeStamp') && !usageRights(d)) {
      const s = sig || where || {};
      for (const [key, label] of [['Name', 'Name'], ['Reason', 'Reason'], ['Location', 'Location'], ['ContactInfo', 'Contact']]) {
        add('signature', s.page ?? null, str(d, key), s.rect ?? null, label);
      }
    }
    if (type === 'OCG') add('layer', null, str(d, 'Name'));
    const mk = d.has('MK') ? entry(objs, d, 'MK') : null;
    if (mk instanceof Map) for (const key of ['CA', 'RC', 'AC']) add('caption', page, str(mk, key), rect);
    if (ft === 'Btn' || (sub === 'Widget' && !ft)) {
      const ap = entry(objs, d, 'AP');
      for (const key of ['N', 'D']) {
        const states = entry(objs, ap, key);
        if (!(states instanceof Map) || states.num != null) continue;
        for (const name of states.keys()) if (name !== 'Off') add('exportValue', page, fieldWords(nameText(name)), rect);
      }
    }
    if (ft === 'Btn') {
      const opt = entry(objs, d, 'Opt');
      for (const v of Array.isArray(opt) ? opt : []) {
        const o = deref(objs, v);
        if (o?.str != null) add('exportValue', page, fieldWords(decodeTextString(o.str)), rect);
      }
    }
    if (d.has('EF') || type === 'Filespec' || type === 'F') add('fileDesc', page, str(d, 'Desc'), rect);
    if (d.has('Subj') && sub) add('subject', page, str(d, 'Subj'), rect, 'Subject');
    if (d.has('F') && d.has('I')) {
      const info = entry(objs, d, 'I');
      if (info instanceof Map && info.num == null) add('thread', null, str(info, 'Title'));
    }
    if (d.get('T')?.str != null || d.get('T')?.ref != null) {
      if (type === 'StructElem' || (nameOf(d.get('S')) && d.has('P') && !sub && !ft)) titles = add('tagTitle', pageOf.get(d.get('Pg')?.ref) ?? null, str(d, 'T'));
    }
  };
  const walk = (v, where, sig, depth) => {
    if (depth > 12) return;
    if (Array.isArray(v)) for (const x of v) walk(x, where, sig, depth + 1);
    else if (v instanceof Map) {
      read(v, where, sig);
      for (const x of v.values()) if (x instanceof Map || Array.isArray(x)) walk(x, where, sig, depth + 1);
    }
  };
  let left = STORED_SCAN;
  let titles = true; // whether tag titles are still read
  for (const [num, o] of objs) {
    if (left-- <= 0) break;
    if (!titles && TAG_TITLE.test(o.body)) continue;
    if (STORED_KEY.test(o.body)) walk(parseObject(o, FIELD_MAX)?.v, at.get(num), sigAt.get(num), 0);
  }
}

const XML_CHARS = 1 << 20; // characters read of one XML text
// The bytes of an XML text as Unicode: UTF-16 after its byte order mark,
// UTF-8 otherwise.
const xmlText = (data) =>
  new TextDecoder(data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : 'utf-8').decode(data);
// The words of XML data. A tag ends a word, as each value has an element
// of its own, except those rich text puts inside one (<b>Q</b>uinn). What a
// CDATA section holds is read as text.
const xmlWords = (xml) => {
  let s = '';
  let at = 0;
  for (;;) {
    const open = xml.indexOf('<![CDATA[', at);
    const end = open < 0 ? -1 : xml.indexOf(']]>', open);
    if (end < 0) break;
    s += xml.slice(at, open) + xml.slice(open + 9, end).replace(/&/g, '&amp;').replace(/[<>]/g, ' ');
    at = end + 3;
  }
  s += xml.slice(at);
  return charRefs(s.replace(/<\/?(?:b|i|span|sup|sub)(?![\w:.-])[^<>]*>/gi, '').replace(/<[^<>]*>/g, ' '));
};
// The data of a stream, decrypted in an encrypted file that opens without a
// password; null when it can't be read.
async function plainStream(raw, num) {
  const src = raw.src();
  const objs = await raw.objs();
  const o = objs.get(num);
  const s = o?.stream != null ? streamBytes(src, raw.bytes, o.stream, num) : null;
  if (!s) return null;
  let { data } = s;
  if (encrypted(src)) {
    const decrypt = await raw.decrypter();
    if (!decrypt) return null;
    data = await decrypt(num, genAt(src, o.stream), data, s.dict);
  }
  return (await streamDecoded(objs, objDict(objs, num), data)).data ?? null;
}

// The data of XFA forms: the datasets part of /XFA, which is one stream
// with the whole form, or an array of part names and streams. The template
// and the other parts hold the form itself, not what was filled in. The
// part names are encrypted in an encrypted file, so every part is looked at
// there. Up to XML_CHARS characters of the data are read.
const XFA_PARTS = 40; // streams read per document
async function xfaData(raw, add) {
  const src = raw.src();
  if (!/\/XFA(?![\w#.+-])|\/ObjStm\b/.test(src)) return;
  const sealed = encrypted(src);
  const objs = await raw.objs();
  const nums = new Set();
  for (const [num, o] of objs) {
    if (!/\/XFA(?![\w#.+-])/.test(o.body)) continue;
    const d = parseObject(o, FIELD_MAX)?.v;
    for (const form of [d, d instanceof Map ? d.get('AcroForm') : null]) {
      const v = form instanceof Map ? form.get('XFA') : null;
      const x = deref(objs, v);
      if (x instanceof Map && x.num != null) nums.add(x.num);
      else if (Array.isArray(x)) {
        for (let i = 0; i + 1 < x.length; i += 2) {
          const name = deref(objs, x[i]);
          if (x[i + 1]?.ref != null && (sealed || (name?.str != null && decodeTextString(name.str) === 'datasets'))) nums.add(x[i + 1].ref);
        }
      }
    }
  }
  for (const num of [...nums].slice(0, XFA_PARTS)) {
    const data = await plainStream(raw, num).catch(() => null);
    if (!data) continue;
    const xml = xmlText(data);
    const open = /<((?:[\w.-]+:)?datasets)(?=[\s>])/.exec(xml);
    if (!open) continue;
    const end = xml.lastIndexOf(`</${open[1]}`);
    add('xfa', null, xmlWords(xml.slice(open.index, end > open.index ? end : undefined).slice(0, XML_CHARS)));
  }
}

// XMP metadata attached to a page, an image or a form XObject (a placed
// drawing), up to PART_META_MAX blocks, XML_CHARS characters of each and
// PART_META_CHARS in all. A block the document has for its own is left to
// Metadata.
const PART_META_MAX = 1000;
const PART_META_CHARS = 1 << 25;
async function partMetadata(raw, pages, add) {
  if (!/\/Metadata(?![\w#.+-])|\/ObjStm\b/.test(raw.src())) return;
  const objs = await raw.objs();
  const pageOf = new Map(pages.filter((p) => p.ref).map((p) => [p.ref.num, p.n]));
  const own = new Set();
  const parts = new Map(); // metadata stream -> what it is attached to
  for (const [num, o] of objs) {
    if (!/\/Metadata\s+\d/.test(o.body)) continue;
    const d = parseObject(o, FIELD_MAX)?.v;
    const ref = d instanceof Map ? d.get('Metadata')?.ref : null;
    if (ref == null) continue;
    const type = nameOf(d.get('Type'));
    const sub = nameOf(d.get('Subtype'));
    if (type === 'Catalog') own.add(ref);
    else if (parts.has(ref)) continue;
    else if (pageOf.has(num) || type === 'Page') parts.set(ref, { page: pageOf.get(num) ?? null, what: 'Page' });
    else if (o.stream != null && (sub === 'Image' || sub === 'Form')) parts.set(ref, { page: null, what: sub === 'Image' ? 'Image' : 'Drawing' });
  }
  let left = PART_META_MAX;
  let chars = PART_META_CHARS;
  for (const [ref, { page, what }] of parts) {
    if (own.has(ref)) continue;
    if (left-- <= 0 || chars <= 0) break;
    const data = await plainStream(raw, ref).catch(() => null);
    if (!data) continue;
    chars -= data.length;
    for (const [label, v] of xmpOf(xmlText(data).slice(0, XML_CHARS))) add('partMeta', page, v, null, `${what} ${label}`);
  }
}

const FORM_DEPTH = 12; // form XObjects nested inside each other
const FORM_MAX = 5000; // form XObjects read per document

// The dict text of /Key in a dict's text, written inline or as a reference
// to another object. null when there is none.
function dictEntry(objs, text, key) {
  if (!text) return null;
  const m = new RegExp(`/${key}(?![\\w#.+-])\\s*`).exec(text);
  if (!m) return null;
  const at = m.index + m[0].length;
  const ref = /^(\d+)\s+\d+\s+R\b/.exec(text.slice(at, at + 24));
  if (ref) {
    const body = objs.get(+ref[1])?.body;
    const open = body?.indexOf('<<') ?? -1;
    return open >= 0 ? balancedDict(body, open) : null;
  }
  return text.startsWith('<<', at) ? balancedDict(text, at) : null;
}

// The << ... >> starting at text[at], nested dicts and strings included.
function balancedDict(text, at) {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (c === '(') {
      const s = readPdfString(text, i);
      if (!s) return null;
      i = s.end - 1;
    } else if (c === '<' && text[i + 1] === '<') {
      depth++;
      i++;
    } else if (c === '<') {
      const end = text.indexOf('>', i);
      if (end < 0) return null;
      i = end;
    } else if (c === '>' && text[i + 1] === '>') {
      i++;
      if (--depth === 0) return text.slice(at, i + 1);
    }
  }
  return null;
}

// The dictionaries whose << ends a match of `re` in text: [dict text, index
// of the match, index of the dict] for each that closes, up to readAllowance.
function* dictsAfter(text, re, objs) {
  let left = readAllowance(text);
  for (const m of text.matchAll(re)) {
    if (left < 0) {
      objs.tangled = true;
      return;
    }
    const at = m.index + m[0].length - 2;
    const d = balancedDict(text, at);
    if (d) yield [d, m.index, at];
    left -= d ? d.length : text.length - at;
  }
}

// A page's resources, inherited from the page tree when the page has none.
function pageResources(objs, body) {
  for (let i = 0; body && i < 32; i++) {
    const own = dictEntry(objs, body, 'Resources');
    if (own) return own;
    const parent = /\/Parent\s+(\d+)\s+\d+\s+R\b/.exec(body);
    body = parent && objs.get(+parent[1])?.body;
  }
  return null;
}

// Named destinations made up by the writing tool (Word's _Toc and _Ref
// bookmarks, LaTeX's page.3 and section.2.1) say nothing.
const MADE_NAME = /^(?:_(?:Toc|Ref|Hlk|GoBack|bookmark)\w*|(?:page|section|subsection|subsubsection|chapter|part|paragraph|subparagraph|table|figure|equation|item|lstlisting|lstnumber|hfootnote|footnote|appendix|theorem|lemma|definition|ams|enumi+|doc-start|g|m|p|r|link|dest|toc|anchor|bm)?[.\d_-]*)$/i;

// The part of a link address that can name someone: all of a mailto
// address, and the path, query and fragment of a web address. Scheme and
// host name ("https://example.com", or "www.example.com" written without a
// scheme) are left out, since most links point at a public site.
const linkWords = (u) => {
  const m = /^(?:[a-z][\w+.-]*:\/\/|www\.)[^/?#]*(.*)$/i.exec(u);
  return m ? m[1] : u.replace(/^mailto:/i, '');
};
// Text folded for comparing: NFKC (ligatures, Kangxi radicals, Arabic
// presentation forms and full-width letters become their plain letters),
// Persian letter forms folded to the Arabic ones, and case folded.
// Invisible format characters (soft hyphens, zero-width joiners, word
// joiners, direction marks) are dropped first, so they do not split a word
// in two. A zero-width space is kept: it marks where one word ends in
// Thai and other scripts written without spaces, so keysOf reads it as a
// break and joins the words on either side as well. The German sharp s
// (ß, and ẞ in capitals) is folded to "ss", so "Strauß" matches
// "STRAUSS", and a curly or modifier
// letter apostrophe (U+2018, U+2019, U+02BC) to a straight one, so
// "OʼBrien" matches "O'Brien". Only the form compared changes: what is
// reported is the text as the file has it (see foldAt for finding a word
// in it again).
const PERSIAN = { '\u06cc': '\u064a', '\u06a9': '\u0643', '\u06be': '\u0647', '\u0649': '\u064a' };
const fold = (s) =>
  s
    .replace(/(?!\u200b)\p{Cf}/gu, '')
    .normalize('NFKC')
    .replace(/[\u06cc\u06a9\u06be\u0649]/g, (c) => PERSIAN[c])
    .toLowerCase()
    .normalize('NFKC')
    .replace(/\u00df/g, 'ss')
    .replace(/[\u2018\u2019\u02bc]/g, "'");
// A text folded as above, with the index in s that each character of the
// folded text comes from. Folding can change the length ("ß" gives "ss", a
// soft hyphen gives nothing), so an index in the folded text is not one in
// s. Each letter is folded with the marks after it, so the marks of a
// decomposed letter compose with it as in fold(s). A zero-width space is
// dropped too, so a word joined across one is found.
const foldAt = (s) => {
  let out = '';
  const at = [];
  for (const m of s.matchAll(/\P{M}\p{M}*|\p{M}+/gu)) {
    const f = fold(m[0]).replace(/\u200b/g, '');
    for (let j = 0; j < f.length; j++) at.push(m.index);
    out += f;
  }
  at.push(s.length);
  return [out, at];
};
// The same with everything but letters, marks and digits removed, so words
// split across text runs, hyphenated across lines or written without
// spaces (Chinese, Japanese, Thai) can be found inside it.
const squash = (s) => fold(s).replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
// A function telling whether text holds a string, for very many strings: a
// table of the pairs and runs of six characters in the text (by a hash, so
// it may say yes to one it lacks) answers most no's without a search. Built
// at the first question.
const holds = (text) => {
  const BITS = 23;
  let table = null;
  const hash = (s, at, n) => {
    let h = n;
    for (let i = at; i < at + n; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x9e3779b1) ^ (h >>> 15);
    return (h ^ (h >>> 9)) & ((1 << BITS) - 1);
  };
  return (s) => {
    if (!table) {
      table = new Uint8Array(1 << (BITS - 3));
      for (const n of [2, 6]) {
        for (let i = 0; i + n <= text.length; i++) {
          const h = hash(text, i, n);
          table[h >> 3] |= 1 << (h & 7);
        }
      }
    }
    for (const n of [2, 6]) {
      for (let i = 0; i + n <= s.length; i++) {
        const h = hash(s, i, n);
        if (!(table[h >> 3] & (1 << (h & 7)))) return false;
      }
    }
    return text.includes(s);
  };
};
// Words of a text that can say something, folded. Latin words follow
// wordsIn (three letters with a vowel, or four digits). A word in another
// script counts from two letters on, since a name in Chinese is often two.
const LATIN_ONLY = /^[\p{Script=Latin}\p{M}\p{N}'’-]+$/u;
// What each token gives (its word, or null), kept across calls: page text
// repeats most of its words.
const tokenKeys = new Map();
const tokenKey = (w) => {
  let k = tokenKeys.get(w);
  if (k === undefined) {
    const t = w.replace(/^['’-]+|(?<!['’-])['’-]+$/g, '');
    k = t && (LATIN_ONLY.test(t) ? wordsIn(t).length : [...t.replace(/[\p{N}\p{M}'’-]/gu, '')].length >= 2) ? t : null;
    if (tokenKeys.size >= 100000) tokenKeys.clear();
    tokenKeys.set(w, k);
  }
  return k;
};
// A zero-width space breaks words, and the words on either side count
// joined as well: "Whit<ZWSP>lock" gives "whit", "lock" and "whitlock".
// With more than one, the whole run counts joined, and so does each two
// words side by side: "Dana<ZWSP>Whit<ZWSP>lock" gives "whitlock" too.
// links, when given, gets in links.halves each such part with the joined
// words it is in, and in links.parts each joined word with its parts.
const keysOf = (s, links = null) => {
  const out = [];
  for (const w of fold(s).split(/[^\p{L}\p{M}\p{N}'’\u200b-]+/u)) {
    const pieces = w.split('\u200b').filter(Boolean);
    for (const p of pieces) {
      const t = tokenKey(p);
      if (t) out.push(t);
    }
    if (pieces.length < 2) continue;
    const runs = [[0, pieces.length]];
    if (pieces.length > 2) for (let i = 1; i < pieces.length; i++) runs.push([i - 1, i + 1]);
    for (const [from, to] of runs) {
      const t = tokenKey(pieces.slice(from, to).join(''));
      if (!t) continue;
      out.push(t);
      if (!links) continue;
      const parts = [];
      for (let i = from; i < to; i++) {
        const h = tokenKey(pieces[i]);
        if (!h) continue;
        parts.push(h);
        if (!links.halves.has(h)) links.halves.set(h, new Set());
        links.halves.get(h).add(t);
      }
      if (!links.parts.has(t)) links.parts.set(t, parts);
    }
  }
  return out;
};
// The parts of a word joined by apostrophes or hyphens ("vexley's" gives
// "vexley", "vexley-smith" gives "vexley" and "smith"), as words of their
// own, with a possessive 's dropped.
const partsOf = (k) => {
  if (!/['’-]/.test(k)) return [];
  const out = [];
  for (const w of k.replace(/['’]s$/u, '').split(/['’-]+/u)) {
    const t = w && w !== k ? tokenKey(w) : null;
    if (t) out.push(t);
  }
  return out;
};
// A word hyphenated across two lines ("Whit-" ending one line, "lock"
// starting the next) is two words in the text: the runs give it joined
// ("Whitlock"), so it can be compared with the word written whole. Only a
// hyphen (ASCII, soft or U+2010) after a letter at the end of a run, with
// a letter starting the next run one line further on and further back,
// counts as a line break; "well-known" inside a line is not joined.
// Lines are measured along the text and across it (the run's matrix), so
// text turned by a matrix (a landscape page drawn turned) is joined too,
// and from the letters themselves, not the run's box, which takes in a
// space before or after them. Runs drawn flush one after the other on a
// line are read as one piece: a word drawn a letter or a few at a time,
// or with its hyphen on its own.
// Returns the boxes of the last letter before the break and the first
// after it, and the joined word.
// A zero-width space ends the word as a space does (see keysOf), so the
// joined word takes only the letters after the last one on the first
// line and before the first one on the next.
const LINE_HYPHEN = /(?<![^\s\u200b])([^\s\u200b]*\p{L}\p{M}*)[-\u00ad\u2010]\s*$/u;
const LINE_START = /^\s*(\p{L}[^\s\u200b]*)/u;
// The word that ends right before index `end` of s, or ''.
const wordBefore = (s, end = s.length) => {
  let i = end;
  while (i > 0 && !/\s/.test(s[i - 1])) i--;
  return s.slice(i, end);
};
// What lineJoins needs of a run, kept when its glyphs are dropped (see
// slimPage): the unit vectors along its line and up across it, the way
// its letters go along the line (-1 under a negative font size, 0 when
// one glyph does not tell), and the boxes of its first and last glyph
// drawn and of its first and last letter (NaN when it has none: a hyphen
// drawn on its own). Written into out from slot at; null for a run with
// nothing drawn or a matrix that flattens its glyphs.
const lineEnds = (r, glyphs, out = new Float32Array(END_SIZE), at = 0) => {
  const m = r.m;
  const lu = m ? Math.hypot(m[0], m[1]) : 0, ln = m ? Math.hypot(m[2], m[3]) : 0;
  if (!(lu > 0 && ln > 0)) return null;
  let first = null, last = null, firstLetter = null, lastLetter = null;
  for (const i of r.glyphs || []) {
    const g = glyphs[i];
    if (!g?.box || g.space) continue;
    first ??= g;
    last = g;
    if (/\p{L}/u.test(g.ch)) {
      firstLetter ??= g;
      lastLetter = g;
    }
  }
  if (!first) return null;
  const ux = m[0] / lu, uy = m[1] / lu;
  const [fx, fy] = center(first.box), [lx, ly] = center(last.box);
  out.set([ux, uy, m[2] / ln, m[3] / ln, Math.sign((lx - fx) * ux + (ly - fy) * uy)], at);
  for (const [slot, g] of [[END_FIRST, first], [END_LAST, last], [END_FIRST_LETTER, firstLetter], [END_LAST_LETTER, lastLetter]]) {
    if (g) out.set(g.box, at + slot);
    else out.fill(NaN, at + slot, at + slot + 4);
  }
  return out;
};
// Slots of lineEnds, and how many it takes.
const END_FIRST = 5, END_LAST = 9, END_FIRST_LETTER = 13, END_LAST_LETTER = 17, END_SIZE = 21;
// Run r's lineEnds: kept in its page's p.ends once the page is slimmed.
const endsOf = (r, p) => {
  if (!p.ends) return lineEnds(r, p.glyphs || []);
  const at = r.ends * END_SIZE;
  return Number.isInteger(at) && !Number.isNaN(p.ends[at]) ? p.ends.subarray(at, at + END_SIZE) : null;
};
const lineJoins = (runs, p) => {
  const dot = (x0, y0, x1, y1) => x0 * x1 + y0 * y1;
  const mid = (e, i) => [(e[i] + e[i + 2]) / 2, (e[i + 1] + e[i + 3]) / 2];
  // How far a box reaches along the unit vector (ux, uy).
  const reach = (e, i, ux, uy) => Math.abs(ux) * (e[i + 2] - e[i]) + Math.abs(uy) * (e[i + 3] - e[i + 1]);
  const pieces = [];
  let cur = null;
  for (const r of runs) {
    const e = endsOf(r, p);
    const h = r.size;
    const str = r.words ?? r.str;
    // A run of spaces alone, drawn after the hyphen or before the next
    // line's first word, parts the piece before from what follows on its
    // line, but breaks no line.
    if (!e && /^\s*$/.test(str)) {
      if (cur) cur.str += str;
      continue;
    }
    // A run with nothing drawn, or one with no size, breaks the chain.
    if (!e || !(h > 0)) {
      if (cur) pieces.push(cur, null);
      cur = null;
      continue;
    }
    const [ux, uy, nx, ny] = e;
    // Flush against the piece before on its line, as checkOutside reads
    // runs: no space between and at most 0.15 of the font size apart.
    if (cur && !/\s$/.test(cur.str) && !/^\s/.test(str) && dot(ux, uy, cur.e[0], cur.e[1]) > 0.99) {
      const [ax, ay] = mid(cur.e, END_LAST), [bx, by] = mid(e, END_FIRST);
      const gap = dot(bx - ax, by - ay, ux, uy) * cur.dir - (reach(cur.e, END_LAST, ux, uy) + reach(e, END_FIRST, ux, uy)) / 2;
      if (Math.abs(dot(bx - ax, by - ay, nx, ny)) < 0.2 * h && gap < 0.15 * h && gap > -h) {
        cur.str += str;
        const next = cur.e.slice();
        next.set(e.subarray(END_LAST, END_LAST + 4), END_LAST);
        if (Number.isNaN(next[END_FIRST_LETTER])) next.set(e.subarray(END_FIRST_LETTER, END_FIRST_LETTER + 4), END_FIRST_LETTER);
        if (!Number.isNaN(e[END_LAST_LETTER])) next.set(e.subarray(END_LAST_LETTER, END_LAST_LETTER + 4), END_LAST_LETTER);
        cur.e = next;
        // A piece begun with one glyph takes the way from its first glyph
        // to the last.
        if (!cur.told) {
          const [fx, fy] = mid(next, END_FIRST);
          cur.dir = Math.sign(dot(bx - fx, by - fy, ux, uy)) || cur.dir;
        }
        continue;
      }
    }
    if (cur) pieces.push(cur);
    // One glyph does not tell the way the letters go: forward.
    cur = { str, e, h, dir: e[4] || 1, told: e[4] !== 0 };
  }
  if (cur) pieces.push(cur);
  const out = [];
  for (let i = 1; i < pieces.length; i++) {
    const a = pieces[i - 1], b = pieces[i];
    if (!a || !b || Number.isNaN(a.e[END_LAST_LETTER]) || Number.isNaN(b.e[END_FIRST_LETTER]) || dot(a.e[0], a.e[1], b.e[0], b.e[1]) < 0.99) continue;
    const end = LINE_HYPHEN.exec(a.str);
    const start = LINE_START.exec(b.str);
    if (!end || !start) continue;
    const h = b.h;
    const [ax, ay] = mid(a.e, END_LAST), [bx, by] = mid(b.e, END_FIRST);
    const down = -dot(bx - ax, by - ay, a.e[2], a.e[3]);
    if (!(down > 0.5 * h && down < 2.5 * h && dot(bx - ax, by - ay, a.e[0], a.e[1]) * a.dir < -h)) continue;
    out.push({ a: Array.from(a.e.subarray(END_LAST_LETTER, END_LAST_LETTER + 4)), b: Array.from(b.e.subarray(END_FIRST_LETTER, END_FIRST_LETTER + 4)), word: end[1] + start[1] });
  }
  return out;
};
// Words with their parts.
const keysWithParts = (s) => {
  const out = [];
  for (const k of keysOf(s)) out.push(k, ...partsOf(k));
  return out;
};
const countInto = (map, s) => {
  for (const k of keysWithParts(s)) map.set(k, (map.get(k) || 0) + 1);
};
// A word may be looked up inside page text with its spaces removed only in
// scripts written without spaces (Chinese, Japanese, Thai), or when it is
// long enough not to turn up inside other words: "ann" is in "planning".
const LONG_KEY = 6;
const squashMatch = (k) => !LATIN_ONLY.test(k) || [...squash(k)].length >= LONG_KEY;
// A text found inside the squashed page text: each of its words must be
// one that may be looked up that way, so "Ann Lee" is not found in
// "planning and sleep".
const squashText = (keys) => keys.length > 0 && keys.every(squashMatch);
// Tag text that only spells out one glyph: a Latin ligature ("ffi", "st"),
// a single character, or a cluster of at most three letters joined by marks,
// such as a Devanagari conjunct ("र्तों") whose letters the page draws in
// visual order.
const GLYPH_TEXT = /^(?:ff|fi|fl|ffi|ffl|ft|st|ct|ij|ae|oe|.)$/iu;
const glyphText = (t) => GLYPH_TEXT.test(t) || (/\p{M}/u.test(t) && t.replace(/[^\p{L}]/gu, '').length <= 3 && !/\s/.test(t));
const HIDDEN_ANNOT = 0x2 | 0x20; // Hidden, NoView
// Appearance text whose every word is in the annotation's own comment text,
// already read as a comment.
const repeats = (drawn, said) => {
  const words = new Set(said.join(' ').toLowerCase().split(/\s+/));
  return drawn.toLowerCase().split(/\s+/).every((w) => words.has(w));
};

// Invisible text (mode 3) that checkOutside does not read as shown: all of
// it but OCR text over a scanned image.
const unreadInvisible = (r, p) => {
  if (r.mode % 4 !== 3) return false;
  if (r.annot != null || !r.box) return true;
  const [cx, cy] = center(r.box);
  return !p.images.some((im) => contains(im.box, cx, cy));
};

async function checkOutside(doc, pages, input, byChecks, out, raw, props = []) {
  // Words a reader sees: the page content and the appearances of
  // annotations that are not hidden. Text under boxes is in here too; it is
  // told apart below by how often it occurs.
  // Invisible text (mode 3) is left out, except OCR text over a scanned
  // image: it stands for the words the scan shows. Runs are read with the
  // word breaks their glyph spacing gives, and a run that starts flush
  // against the end of the one before it on the same line continues its
  // last word.
  // A word break read from spacing can be wrong (a wide kern inside a
  // word, a run that only looks continued), so the page is read twice:
  // with those breaks, and as the runs' plain text, each run apart. A word
  // counts as often as the reading that shows it most.
  const visible = new Map();
  const shownParts = [];
  const pageJoins = new Map(); // page -> words hyphenated across lines, read from all its runs
  for (const p of pages) {
    const shown = new Set(p.annotations.filter((a) => !((a.annotationFlags || 0) & HIDDEN_ANNOT)).map((a) => a.id));
    const parts = [];
    const plain = [];
    const joins = []; // the two pieces on either side of each spacing break, joined
    const read = []; // the runs read, for words hyphenated across lines
    let prev = null;
    for (const r of p.runs) {
      if (r.ocHidden) continue;
      if (unreadInvisible(r, p)) continue;
      if (r.annot != null && !shown.has(r.annot)) continue;
      const str = r.words ?? r.str;
      const h = r.size || 0;
      const flush =
        prev && r.box && prev.box && !/\s$/.test(prev.str) && !/^\s/.test(str) && Math.abs(r.box[1] - prev.box[1]) < 0.2 * h && r.box[0] - prev.box[2] < 0.15 * h && r.box[0] - prev.box[2] > -h;
      if (flush && parts.length) {
        const last = wordBefore(parts[parts.length - 1]);
        joins.push(last + /^\S*/.exec(str)[0]);
      }
      for (const i of r.gapAt || []) joins.push(wordBefore(str, i) + /^\S*/.exec(str.slice(i + 1))[0]);
      parts.push(flush ? str : ` ${str}`);
      plain.push(r.str);
      read.push(r);
      prev = r;
    }
    // An invisible run the reading skips draws nothing between the lines:
    // the other runs are read for joins without it, as with a run of spaces,
    // and the invisible runs on their own, so their text joins only with
    // each other.
    pageJoins.set(p, [...lineJoins(p.runs.filter((r) => !unreadInvisible(r, p)), p), ...lineJoins(p.runs.filter((r) => unreadInvisible(r, p)), p)]);
    const all = parts.join('');
    const page = new Map();
    // Read in reading order, as recovered text and properties are.
    for (const text of [all, plain.join(' '), joins.join(' ')].map(logicalOrder)) {
      const m = new Map();
      countInto(m, text);
      for (const [k, n] of m) if (n > (page.get(k) || 0)) page.set(k, n);
    }
    // A word hyphenated across lines counts joined as well. No reading
    // above has it joined, so it adds to the count of the word written
    // whole elsewhere on the page.
    for (const j of lineJoins(read, p)) for (const k of keysOf(j.word)) page.set(k, (page.get(k) || 0) + 1);
    for (const [k, n] of page) visible.set(k, (visible.get(k) || 0) + n);
    shownParts.push(squash(logicalOrder(all)));
  }
  const inShownText = holds(shownParts.join('\n'));
  // loose: any word may be found inside the squashed page text. Used for
  // link addresses, whose paths abbreviate words ("tut", "eng").
  const onPages = (k, loose) => {
    if (visible.has(k) || ((loose || squashMatch(k)) && inShownText(squash(k)))) return true;
    const parts = partsOf(k);
    return parts.length > 0 && parts.every((x) => visible.has(x));
  };
  // Each word is looked up once: all the parts of a word joined across
  // zero-width spaces ask for that whole word.
  const lookups = [new Map(), new Map()];
  const isShown = (k, loose = false) => {
    const known = lookups[loose ? 1 : 0];
    if (!known.has(k)) known.set(k, onPages(k, loose));
    return known.get(k);
  };
  // Words found hidden under a box or redaction mark, or drawn so they do
  // not show (white, tiny, clipped or cropped text; leaks only), counted as
  // often as they were recovered. A word shown more often than it was
  // recovered also appears in the open, so it gives nothing away.
  const hidden = new Map();
  for (const f of [...byChecks['under-box'], ...byChecks.unapplied, ...byChecks.hidden]) {
    if (f.severity === 'leak' && typeof f.recovered === 'string') countInto(hidden, f.recovered);
  }
  // A word hyphenated across two lines whose end of the one line and
  // start of the next are both hidden also counts joined, besides its two
  // halves: "Whit-" and "lock" under boxes hide "Whitlock". The page
  // reading above counts the joined word too, so one shown in the open
  // still gives nothing away.
  const hiddenAt = new Map(); // page number -> boxes of hidden text
  for (const f of [...byChecks['under-box'], ...byChecks.unapplied, ...byChecks.hidden]) {
    if (f.severity !== 'leak' || typeof f.recovered !== 'string' || !f.rect) continue;
    if (!hiddenAt.has(f.page)) hiddenAt.set(f.page, []);
    hiddenAt.get(f.page).push(...(f.rects || [f.rect]));
  }
  for (const [p, list] of pageJoins) {
    const boxes = hiddenAt.get(p.n);
    if (!boxes) continue;
    const inside = (x, y) => boxes.some((b) => contains(b, x, y));
    for (const { a, b, word } of list) {
      if (!inside(...center(a)) || !inside(...center(b))) continue;
      for (const k of keysOf(word)) hidden.set(k, (hidden.get(k) || 0) + 1);
    }
  }
  const secret = new Set([...hidden].filter(([k, n]) => (visible.get(k) || 0) <= n).map(([k]) => k));
  // Hidden words that are only ever a label in the covered text ("Spouse"
  // in "Spouse: Quinn Arbor"): a form's field names, tooltips and scripts
  // use them for the field, not for what the box hides.
  const labelCount = new Map();
  for (const f of [...byChecks['under-box'], ...byChecks.unapplied, ...byChecks.hidden]) {
    if (f.severity === 'leak' && typeof f.recovered === 'string') for (const k of labelWords(f.recovered)) labelCount.set(k, (labelCount.get(k) || 0) + 1);
  }
  const labelOnly = new Set([...labelCount].filter(([k, n]) => n >= (hidden.get(k) || 0)).map(([k]) => k));
  // Hidden words found only in layers that are switched off: a layer is
  // named after what it holds ("Draft notes" for "Draft: ..."), so its name
  // repeats them without telling what a box hides.
  const layerCount = new Map();
  for (const f of byChecks.hidden) if (/^Text in a hidden layer/.test(f.title) && typeof f.recovered === 'string') countInto(layerCount, f.recovered);
  const layerOnly = new Set([...layerCount].filter(([k, n]) => n >= (hidden.get(k) || 0)).map(([k]) => k));
  // Comment and field text already reported as under a box, or as a field
  // value or a text box's words drawn so they do not show.
  const reported = new Set(
    [
      ...byChecks['under-box'].filter((f) => /^(?:Form field|Comment) text under/.test(f.title)),
      ...byChecks.hidden.filter((f) => /^Hidden text in a form field/.test(f.title)),
    ].map((f) => `${f.page}\0${f.recovered}`),
  );
  for (const p of pages) for (const t of p.unseenNotes || []) reported.add(`${p.n}\0${t}`);

  let items = [];
  const seen = new Set();
  let looked = 0;
  let lookedLeakOnly = 0; // strings of the LEAK_ONLY sources looked at
  const lookedStored = {}; // STORED source -> its strings looked at
  // page is a number, null, or a function that finds it (only called for
  // the strings that are reported). Returns false once enough strings have
  // been looked at.
  // onBox: tag text on marked content that draws a black box (see
  // coverSequences); its words that no page shows are taken for the
  // covered ones.
  const add = (source, page, value, rect = null, label = null, onBox = false, under = null) => {
    const stored = STORED.has(source);
    const leakOnly = stored || LEAK_ONLY.has(source);
    if ((stored ? (lookedStored[source] ??= 0) : leakOnly ? lookedLeakOnly : looked) >= OUTSIDE_SCAN) return false;
    const text = typeof value === 'string' ? clean(value) : '';
    if (!text) return true;
    const lazy = typeof page === 'function';
    const key = `${source}\0${lazy ? '' : page}\0${text}`;
    if (seen.has(key) || (!lazy && reported.has(`${page}\0${text}`))) return true;
    seen.add(key);
    if (stored) lookedStored[source]++;
    else if (leakOnly) lookedLeakOnly++;
    else looked++;
    if (TOOL_TEXT[source]?.test(text)) return true;
    if (source === 'alt' && glyphText(fold(text))) return true;
    // A redaction mark's note is read without the words found under the
    // mark, which Unapplied redactions reports already. A script is read by
    // its string literals only.
    const words = source === 'uri' ? linkWords(text) : source === 'script' || source === 'action' ? scriptStrings(value) : text;
    const links = { halves: new Map(), parts: new Map() };
    const keys = keysOf(words, links).filter((k) => !under?.has(k));
    if (!keys.length) return true;
    // Part of a word joined across a zero-width space counts as shown when
    // the joined word is ("wit<ZWSP>ness" for "witness"), and the joined
    // word when its parts are, as words with a space between would
    // ("noon<ZWSP>witness" for "noon" and "witness").
    const shownOrJoined = (k, loose = false) => {
      if (isShown(k, loose)) return true;
      for (const j of links.halves.get(k) || []) if (isShown(j, loose)) return true;
      const parts = links.parts.get(k);
      return !!parts?.length && parts.every((x) => isShown(x, loose));
    };
    let leak = [...new Set(keys.flatMap((k) => (secret.has(k) ? [k] : partsOf(k).filter((x) => secret.has(x)))))];
    if (leakOnly) {
      const named = stored || source === 'fieldName' || source === 'tooltip';
      leak = leak.filter((k) => !FORM_LABEL.test(k) && !labelOnly.has(k) && !(named && FORM_LABEL_NAME.test(k) && lowerIn(value, k)));
      if (stored) leak = leak.filter((k) => !SMALL_WORD.test(k) && !(source === 'layer' && layerOnly.has(k)));
    }
    let covers = false;
    if (onBox && !leak.length) {
      const words = [...new Set(keys.filter((k) => !COVER_LABEL.test(k) && !(source === 'redact' && REDACT_REASON.test(k)) && !shownOrJoined(k)))];
      if (words.length) {
        leak.push(...words);
        covers = true;
      }
    }
    // Named destinations are anchors, mostly named by the tool after a
    // heading or a hash (Doxygen's a00171_ga8f4d...), and no reader shows
    // them as text: only a name that repeats a hidden word is reported.
    // Document properties are listed under Metadata already: here only
    // one that repeats a hidden word is reported.
    // A redaction mark's note with no other words than the reason
    // ("Redacted per FOIA") is reported only when it repeats a hidden word.
    // A form field's tooltip mostly tells how to fill the field in ("Enter
    // the date of birth"), in words no page shows: only one that repeats a
    // hidden word is reported, and so is a field's name ("txtDOB"). So is a document script, or one a page,
    // field or link runs, whose code is full of names no page shows; only
    // its string literals are read. For these, a word a form uses as a
    // label ("Name", "Date") does not count as repeating a hidden one.
    if (!leak.length && (leakOnly || source === 'dest' || source === 'meta' || source === 'redact')) return true;
    const loose = source === 'uri';
    const shownKey = (k) => shownOrJoined(k, loose);
    if (!leak.length && (keys.every(shownKey) || (squashText(keys) && inShownText(squash(text))))) return true;
    items.push({ source, page: lazy ? null : page, find: lazy ? page : null, text, label, rect, leak, covers, miss: keys.filter((k) => !shownKey(k)) });
    return true;
  };
  const pageIndex = async (dest) => {
    try {
      const d = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
      const ref = Array.isArray(d) ? d[0] : null;
      if (Number.isInteger(ref)) return ref + 1;
      if (ref && typeof ref === 'object') return (await doc.getPageIndex(ref)) + 1;
    } catch {
      // page unknown
    }
    return null;
  };

  // Annotations: comments, form fields (value, default value, appearance
  // text) and link addresses. A popup shows its parent's text (pdf.js
  // gives it that text), so it is read after the rest of the page and
  // add() skips it as read; one whose parent was taken off the page, or
  // that has no parent, is all that is left of the comment.
  // A redaction mark's note is read here; what lies under the mark is left
  // to Unapplied redactions. An annotation's author (/T), a redaction
  // mark's overlay text and the options of a choice field are read only for
  // a hidden word they repeat.
  const widgetIds = new Set();
  const widgetPages = new Map(); // object number of each widget on a page -> its page
  const widgets = []; // hidden fields and comments, whose appearance is read from the raw file
  const links = []; // links, whose script (/A with /S /JavaScript) is read from the raw file
  const redacts = []; // redaction marks, whose author and overlay text are read from the raw file
  const annotAt = new Map(); // object number of each annotation on a page -> { page, rect }
  const signed = []; // object numbers of signature fields' widgets
  // A script's name and code from what pdf.js gives: a Map or an object of
  // lists of code.
  const scripts = (js) => [...(js instanceof Map ? js : Object.entries(js || {}))].flatMap(([name, list]) => [list].flat().map((code) => [name, code]));
  // A field's name with its words apart: "applicant.QuinnArbor" gives
  // "applicant QuinnArbor" to keysOf, which splits at the dot, and the
  // camel case is split here.
  const fieldWords = (name) => (typeof name === 'string' ? name.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2') : null);
  for (const p of pages) {
    // Scripts the page runs when it opens or closes (its /AA). Code is
    // full of words no page shows, so only one that repeats a hidden word
    // is reported, as a document script is.
    try {
      for (const [name, code] of scripts(await (await doc.getPage(p.n)).getJSActions())) add('action', p.n, code, null, name);
    } catch {
      // no page scripts
    }
    // pdf.js leaves out comments and links flagged hidden (other than form
    // fields), but their text is still in the file, so ask for those too.
    // readPage asked for them; ask again only if that failed.
    let unseen = p.unseenAnnots || [];
    if (!p.unseenAnnots) {
      try {
        const ids = new Set(p.annotations.map((a) => a.id));
        unseen = (await (await doc.getPage(p.n)).getAnnotations({ intent: 'any' })).filter((a) => !ids.has(a.id));
      } catch {
        // keep the annotations pdf.js gave
      }
    }
    for (const a of [...p.annotations, ...unseen].sort((x, y) => (x.subtype === 'Popup') - (y.subtype === 'Popup'))) {
      const rect = a.rect ? round2(normRect(a.rect)) : null;
      const an = /^(\d+)R/.exec(a.id || '');
      if (an && !annotAt.has(+an[1])) annotAt.set(+an[1], { page: p.n, rect });
      if (an && a.fieldType === 'Sig') signed.push(+an[1]);
      if (a.subtype !== 'Widget') add('author', p.n, a.titleObj?.str, rect, 'Author');
      if (a.subtype === 'Widget') {
        widgetIds.add(a.id);
        const wn = /^(\d+)R/.exec(a.id || '');
        if (wn && !widgetPages.has(+wn[1])) widgetPages.set(+wn[1], p.n);
        // The field's tooltip (/TU), which readers show when you point at
        // the field and screen readers read as its name: a tool that turns
        // a page into a form can fill it from the label or value next to it.
        add('tooltip', p.n, a.alternativeText, rect);
        // The field's full name (its /T, and its parents'), which a tool
        // that turns a page into a form can make from the value next to it.
        add('fieldName', p.n, fieldWords(a.fieldName), rect);
        // Scripts the field runs (its /A and /AA): a form tool can write the
        // field's value into a keystroke, format or calculate script.
        for (const [name, code] of scripts(a.actions)) add('action', p.n, code, rect, name);
        // The value a check box or radio button stands for, the name of its
        // state, which can be made from the words printed next to it.
        if (a.fieldType === 'Btn') for (const v of [a.exportValue, a.buttonValue]) if (typeof v === 'string' && v !== 'Off') add('exportValue', p.n, fieldWords(nameText(v)), rect);
        if (a.fieldType !== 'Tx' && a.fieldType !== 'Ch') continue;
        const vals = [a.fieldValue, a.defaultFieldValue].map((v) => shownValue(a, v)).map((v) => (Array.isArray(v) ? v.join(' ') : v));
        if (a.fieldType === 'Ch') add('option', p.n, otherOptions(a.options, [a.fieldValue, a.defaultFieldValue].map((v) => shownValue(a, v))), rect, a.fieldName || null);
        const drawn = clean(p.runs.filter((r) => r.annot === a.id).map((r) => logicalOrder(r.str)).join(' '));
        // A comb field draws its value one character per cell, so the page
        // reads "1 0 1 1 5" for 10115: a value it draws, spaces aside, shows.
        const cells = a.comb && !((a.annotationFlags || 0) & HIDDEN_ANNOT) && squash(clean(p.runs.filter((r) => r.annot === a.id && !r.ocHidden).map((r) => r.str).join('')));
        for (const v of vals) if (!(cells && typeof v === 'string' && squash(clean(v)) === cells)) add('field', p.n, v, rect);
        const said = vals.filter((v) => typeof v === 'string').map(clean);
        if (drawn && !said.includes(drawn)) add('appearance', p.n, drawn, rect);
        const num = /^(\d+)R/.exec(a.id || '');
        if (!drawn && num && (a.annotationFlags || 0) & HIDDEN_ANNOT) widgets.push({ num: +num[1], page: p.n, vals: said, rect });
      } else if (a.subtype === 'Link') {
        const url = a.unsafeUrl || a.url;
        add('uri', p.n, url, rect);
        // A link's description (/Contents), which PDF/UA asks for and
        // screen readers read out: a tool can fill it from the link's text
        // before that text was redacted. One that only repeats the address
        // the link opens is skipped, and one that is an address itself is
        // read as a link address (only the part after the site name).
        const desc = a.contentsObj?.str;
        if (typeof desc === 'string' && !sameAddress(desc, url)) add(LOOKS_LIKE_ADDRESS.test(clean(desc)) ? 'uri' : 'linkText', p.n, desc, rect);
        const num = /^(\d+)R/.exec(a.id || '');
        if (num) links.push({ num: +num[1], page: p.n, rect });
      } else if (a.subtype === 'Redact') {
        // Some tools copy the marked text into the mark's note (/Contents),
        // and a tool that applies a mark and keeps it (PDFKit) keeps the
        // note: words in it that no page shows are taken for the covered
        // ones, as tag text on a black box is.
        const f = byChecks.unapplied.find((x) => x.page === p.n && x.severity === 'leak' && /^Redaction marked/.test(x.title) && String(x.rect) === String(rect));
        const under = f && typeof f.recovered === 'string' ? new Set(keysOf(f.recovered)) : null;
        add('redact', p.n, a.contentsObj?.str, rect, null, true, under);
        add('redact', p.n, a.richText?.str, rect, null, true, under);
        const num = /^(\d+)R/.exec(a.id || '');
        if (num) redacts.push({ num: +num[1], page: p.n, rect, under });
      } else if (a.subtype === 'Popup') {
        add('comment', p.n, a.contentsObj?.str, rect);
        add('comment', p.n, a.richText?.str, rect);
      } else if (a.subtype !== 'Redact') {
        add('comment', p.n, a.contentsObj?.str, rect);
        add('comment', p.n, a.richText?.str, rect);
        // A stamp or text box that does not show (flagged hidden or no-view,
        // or in a layer switched off) can hold words only in its stored
        // appearance. One in a switched-off layer is drawn hidden; a flagged
        // one is not drawn at all, so its appearance is read from the raw file.
        const said = [a.contentsObj?.str, a.richText?.str].filter((v) => typeof v === 'string').map(clean);
        const own = p.runs.filter((r) => r.annot === a.id);
        const off = clean(own.filter((r) => r.ocHidden).map((r) => logicalOrder(r.str)).join(' '));
        if (off && !own.some((r) => !r.ocHidden && clean(r.str)) && !repeats(off, said)) add('hiddenAnnot', p.n, off, rect);
        const num = /^(\d+)R/.exec(a.id || '');
        if (!own.length && num && (a.annotationFlags || 0) & HIDDEN_ANNOT) {
          widgets.push({ num: +num[1], page: p.n, vals: said, rect, source: 'hiddenAnnot' });
        }
      }
    }
  }
  // Form fields with no widget on any page: a field whose widget was taken
  // off the page (out of /Annots) but is still listed in /AcroForm /Fields.
  // pdf.js gives fields as a Map of name -> list. A field with no widget
  // at all (no /Subtype) pdf.js leaves out; those are read from the raw
  // file below. fieldsRead: object numbers of the fields read either way.
  const fieldsRead = new Set([...widgetIds].map((id) => /^(\d+)R/.exec(id || '')?.[1]).filter(Boolean).map(Number));
  try {
    const fields = await doc.getFieldObjects();
    for (const list of fields instanceof Map ? fields.values() : Object.values(fields || {})) {
      for (const f of list || []) {
        if (widgetIds.has(f.id) || !['text', 'combobox', 'listbox'].includes(f.type)) continue;
        const num = /^(\d+)R/.exec(f.id || '');
        if (num) fieldsRead.add(+num[1]);
        const page = Number.isInteger(f.page) && f.page >= 0 ? f.page + 1 : null;
        for (const v of [f.value, f.defaultValue]) add('field', page, Array.isArray(v) ? v.join(' ') : v);
        // Its value is the export value: the display text it stands for is
        // in the options, read with the rest.
        if (f.type !== 'text') add('option', page, otherOptions(f.items, [f.value, f.defaultValue]), null, f.name || null);
      }
    }
  } catch {
    // no form
  }
  // Bookmarks: titles and web addresses.
  try {
    // Depth first, in reading order: the stack holds items reversed, so
    // a parent with very many children neither overflows a spread nor
    // makes the walk quadratic.
    const stack = [...((await doc.getOutline()) || [])].reverse();
    while (stack.length && looked < OUTSIDE_SCAN) {
      const o = stack.pop();
      const at = o.dest ? () => pageIndex(o.dest) : null;
      add('outline', at, o.title);
      add('uri', at, o.unsafeUrl || o.url);
      if (Array.isArray(o.items)) for (let i = o.items.length - 1; i >= 0; i--) stack.push(o.items[i]);
    }
  } catch {
    // no outline
  }
  // Page labels. Plain numbers and roman numerals hold no words and are
  // skipped by add().
  try {
    const labels = (await doc.getPageLabels()) || [];
    labels.forEach((l, i) => add('label', i + 1, l));
  } catch {
    // no labels
  }
  // Named destinations, apart from names the writing tool made up.
  try {
    const dests = (await doc.getDestinations()) || {};
    for (const [name, d] of dests instanceof Map ? dests : Object.entries(dests)) {
      if (MADE_NAME.test(name)) continue;
      if (!add('dest', () => pageIndex(d), name.replace(/[_.]+/g, ' '))) break;
    }
  } catch {
    // no destinations
  }
  // Document properties and XMP fields (Title, Author, a Client property...).
  for (const [k, v] of props) if (!add('meta', null, v, null, k)) break;
  // Document-level JavaScript: the scripts named in the /JavaScript name
  // tree and the one the file runs when it opens (/OpenAction). A form
  // tool can write field values or messages into them, so a name blacked
  // out on the page can still be in a script. Code is full of words no
  // page shows, so only a script that repeats a hidden word is reported.
  try {
    const js = (await doc.getJSActions()) || {};
    for (const [name, list] of js instanceof Map ? js : Object.entries(js)) {
      for (const code of Array.isArray(list) ? list : [list]) add('script', null, code, null, name);
    }
  } catch {
    // no scripts
  }
  // Hidden fields' appearances and tag text, read from the raw file. Not
  // in an encrypted file, whose strings are stored encrypted.
  const src = raw.src();
  if (!encrypted(src)) {
    const scripts = scriptCache(); // decoded script streams, shared by links, the open action and fields
    await (async () => rawText(src, input, pages, widgets, add, await raw.objs(), links, scripts))().catch(() => null);
    await (async () => rawFields(src, input, await raw.objs(), pages, fieldsRead, widgetPages, add, fieldWords, scripts))().catch(() => null);
    // Redaction marks' authors and overlay text, which pdf.js does not give.
    await (async () => {
      const objs = await raw.objs();
      for (const m of redacts) {
        const d = objDict(objs, m.num);
        const str = (key) => {
          const v = entry(objs, d, key);
          return v?.str != null ? decodeTextString(v.str) : null;
        };
        add('redact', m.page, str('OverlayText'), m.rect, null, false, m.under);
        add('author', m.page, str('T'), m.rect, 'Author');
      }
    })().catch(() => null);
  }
  // Details of signatures, layers, buttons, attachments, comments, article
  // threads and tags. They count only when they repeat a hidden word, so a
  // file with none is not searched for them.
  if (secret.size && !encrypted(src)) {
    await (async () => {
      const objs = await raw.objs();
      const sigAt = new Map(); // signature object number -> where its field is
      for (const num of signed) {
        const d = objDict(objs, num);
        const v = d?.get('V') ?? entry(objs, d, 'Parent')?.get('V');
        if (v?.ref != null && !sigAt.has(v.ref)) sigAt.set(v.ref, annotAt.get(num));
      }
      storedDetails(objs, pages, annotAt, sigAt, add, fieldWords);
    })().catch(() => null);
  } else if (secret.size) {
    // Strings in the raw file are encrypted: what pdf.js gives of these.
    await (async () => {
      for (const s of (await doc.getSignatures()) || []) {
        for (const [v, label] of [[s.signerName, 'Name'], [s.reason, 'Reason'], [s.location, 'Location'], [s.contactInfo, 'Contact']]) add('signature', null, v, null, label);
      }
    })().catch(() => null);
    await (async () => {
      for (const [, g] of (await doc.getOptionalContentConfig()) || []) add('layer', null, g?.name);
    })().catch(() => null);
    await (async () => {
      const files = (await doc.getAttachments()) || {};
      for (const f of files instanceof Map ? files.values() : Object.values(files)) add('fileDesc', null, f?.description);
      for (const p of pages) for (const a of [...p.annotations, ...(p.unseenAnnots || [])]) if (a.file) add('fileDesc', p.n, a.file.description);
    })().catch(() => null);
  }

  if (secret.size) {
    await xfaData(raw, add).catch(() => null);
    await partMetadata(raw, pages, add).catch(() => null);
  }

  // A heading drawn as a picture or as outlines has no text on the page,
  // but a tagged file gives it alternate text, and the bookmark to it has
  // the same words. A bookmark title and tag text on the same page that
  // agree on every word the pages miss are taken for such a heading.
  if (items.some((x) => x.source === 'alt' && !x.leak.length)) {
    for (const it of items) {
      if (it.source === 'outline' && it.find) {
        it.page = await it.find();
        it.find = null;
      }
    }
    const wordsBy = (source) => {
      const m = new Map();
      for (const it of items) {
        if (it.source !== source || it.page == null) continue;
        if (!m.has(it.page)) m.set(it.page, new Set());
        for (const k of it.miss) m.get(it.page).add(k);
      }
      return m;
    };
    const marks = wordsBy('outline'), tags = wordsBy('alt');
    const heading = (it) => it.miss.every((k) => marks.get(it.page)?.has(k) && tags.get(it.page)?.has(k));
    items = items.filter((it) => it.leak.length || (it.source !== 'outline' && it.source !== 'alt') || it.page == null || !heading(it));
  }
  if (!items.length) return;
  // Leaks first, then in the order found; at most OUTSIDE_MAX.
  items.sort((a, b) => (b.leak.length > 0) - (a.leak.length > 0));
  const kept = items.slice(0, OUTSIDE_MAX);
  const left = items.length - kept.length;
  for (const it of kept) if (it.find) it.page = await it.find();
  const cut = (s) => (s.length > OUTSIDE_LEN ? `${s.slice(0, OUTSIDE_LEN - 1)}…` : s);
  // A long text cut to the part around the first hidden word it repeats,
  // so the excerpt shows the word (a script often names it far in).
  const around = (s, all) => {
    if (s.length <= OUTSIDE_LEN) return s;
    // The words come in the order of the text: the first is among these.
    const words = all.slice(0, 1000);
    // The words are folded (see fold): one that lower case alone does not
    // find, such as "strauss" in "Strauß", is looked for in the folded text
    // and its place mapped back to s.
    const low = s.toLowerCase();
    let at = low.length === s.length ? Math.min(...words.map((w) => low.indexOf(w)).filter((i) => i >= 0)) : Infinity;
    if (!Number.isFinite(at)) {
      const [folded, from] = foldAt(s);
      at = Math.min(...words.map((w) => folded.indexOf(w)).filter((i) => i >= 0).map((i) => from[i]));
    }
    if (!Number.isFinite(at) || at < OUTSIDE_LEN - 60) return cut(s);
    const from = Math.max(0, Math.min(at - 100, s.length - (OUTSIDE_LEN - 2)));
    const part = s.slice(from, from + OUTSIDE_LEN - 2);
    return `…${part}${from + part.length < s.length ? '…' : ''}`;
  };
  const cap = (s) => s[0].toUpperCase() + s.slice(1);
  const onPage = (n) => (n != null ? ` on page ${n}` : '');

  for (const it of kept.filter((x) => x.leak.length)) {
    const src = OUTSIDE_SOURCES[it.source];
    // The words themselves go only in recovered: the detail shows in the
    // report, JSON, SARIF and CI logs even with recovered text off.
    out.push({
      check: 'outside',
      severity: 'leak',
      page: it.page ?? null,
      rect: it.rect,
      title: it.covers ? `${src.coverTitle || 'Tag text on a black box spells out covered words'}${onPage(it.page)}` : `${cap(src.noun)} repeats hidden text${onPage(it.page)}`,
      detail: it.covers && src.coverDetail
        ? src.coverDetail(it.leak.length)
        : it.covers
        ? `This ${src.noun} belongs to the marked content that draws a black box over a line of text, and holds ${it.leak.length === 1 ? 'a word' : 'words'} that no page shows, so it most likely spells out what the box covers. It is kept in ${src.where}, so the box does not hide it.`
        : `This ${src.noun} holds ${it.leak.length === 1 ? 'a word' : 'words'} that blackbar found hidden under a box or redaction mark. It is kept outside the page content, in ${src.where}, so the box does not hide it.`,
      fix: src.fix,
      recovered: it.label ? `${it.label}: ${around(it.text, it.leak)}` : around(it.text, it.leak),
    });
  }
  const warns = kept.filter((x) => !x.leak.length);
  for (const source of Object.keys(OUTSIDE_SOURCES)) {
    const list = warns.filter((x) => x.source === source);
    if (!list.length) continue;
    const src = OUTSIDE_SOURCES[source];
    const pageSet = new Set(list.map((x) => x.page));
    const one = pageSet.size === 1 ? list[0].page : null;
    const single = list.length === 1;
    const rect = list[0].rect && list.every((x) => String(x.rect) === String(list[0].rect)) ? list[0].rect : null;
    out.push({
      check: 'outside',
      severity: 'warn',
      page: one,
      rect: one != null ? rect : null,
      title: `${cap(single ? src.noun : plural(list.length, src.noun, src.many))}${onPage(one)} with words not printed on any page`,
      detail: `The file keeps ${single ? 'this text' : 'these texts'} outside the page content, in ${src.where}. ${single ? 'It holds' : 'They hold'} words that no page shows, so read ${single ? 'it' : 'them'} and make sure nothing names what you redacted.`,
      fix: src.fix,
      recovered: list.map((x) => (x.page != null && one == null ? `p. ${x.page}: ${cut(x.text)}` : cut(x.text))).join('\n'),
    });
  }
  if (left > 0) {
    out.push({
      check: 'outside',
      severity: 'warn',
      page: null,
      rect: null,
      title: `${plural(left, 'more text')} outside the page not listed`,
      detail: `Only the first ${OUTSIDE_MAX} texts kept outside the page content are listed, so a huge form or bookmark tree does not flood the report. The rest hold words no page shows too.`,
      fix: "Use Acrobat's Remove hidden information, or remove the bookmarks, comments and form data, then save as a new file and check it again.",
      recovered: '',
    });
  }
}

// ---------------------------------------------------------------- check: page thumbnails
//
// A page dictionary can carry /Thumb: a small picture of the page that the
// tool that saved the file drew at the time. Drawn before the boxes went on,
// it still shows what they cover. pdf.js does not read it, so it is found in
// the raw bytes and compared with what blackbar knows of the final page:
// where the page now shows a solid dark box, a thumbnail drawn afterwards is
// dark too. Reported under Earlier versions, since a thumbnail like that is
// an earlier copy of the page kept inside the file.

const THUMB_MAX = 40; // thumbnails decoded per file
const THUMB_SIDE = 1200; // px: longest side of a thumbnail that is read
const THUMB_BYTES = 8 << 20; // stored size of one thumbnail
const THUMB_MIN_PX = 4; // fewest thumbnail pixels inside a box to judge it
const THUMB_ASPECT = 0.12; // most a thumbnail's shape may differ from the page's
const THUMB_LIGHT = 0.3; // a pixel this much lighter than the box is not the box
const THUMB_SHOWS = 0.3; // share of a box's pixels that must be lighter than it
const THUMB_RANGE = 0.2; // spread of tones in the area that makes it marks, not paper
const THUMB_INK = 0.15; // an area this much darker than the paper on average holds marks
const THUMB_ERASE = 0.15; // something drawn on a box in a tone this far off breaks it up

const encrypted = (src) => /\/Encrypt\s*(?:\d+\s+\d+\s+R|<<)/.test(src);

// One PDF object written at text[at]: a name ('/Name'), number, string
// ({ str }), array, dict (a Map), reference ({ ref }) or keyword. Returns
// { v, end }, or null where the syntax is not understood. An array or dict
// of more than max entries is not understood either.
function parseValue(t, i, depth = 0, max = 256) {
  if (depth > 16) return null;
  for (;;) {
    while (i < t.length && /\s/.test(t[i])) i++;
    if (t[i] !== '%') break;
    while (i < t.length && t[i] !== '\n' && t[i] !== '\r') i++;
  }
  const c = t[i];
  if (c === '/') {
    const m = /^\/[^\s/<>[\]()%{}]*/.exec(t.slice(i, i + 128));
    return { v: unescName(m[0]), end: i + m[0].length };
  }
  if (c === '[') {
    const arr = [];
    for (i++; ; ) {
      while (i < t.length && /\s/.test(t[i])) i++;
      if (i >= t.length || arr.length > max) return null;
      if (t[i] === ']') return { v: arr, end: i + 1 };
      const x = parseValue(t, i, depth + 1, max);
      if (!x) return null;
      arr.push(x.v);
      i = x.end;
    }
  }
  if (c === '<' && t[i + 1] === '<') {
    const map = new Map();
    for (i += 2; ; ) {
      while (i < t.length && /\s/.test(t[i])) i++;
      if (i >= t.length || map.size > max) return null;
      if (t[i] === '>' && t[i + 1] === '>') return { v: map, end: i + 2 };
      const k = parseValue(t, i, depth + 1, max);
      if (!k || typeof k.v !== 'string' || k.v[0] !== '/') return null;
      const x = parseValue(t, k.end, depth + 1, max);
      if (!x) return null;
      map.set(k.v.slice(1), x.v);
      i = x.end;
    }
  }
  if (c === '(' || c === '<') {
    const s = readPdfString(t, i);
    return s ? { v: { str: s.raw }, end: s.end } : null;
  }
  const head = t.slice(i, i + 40);
  const ref = /^(\d+)\s+(\d+)\s+R(?![\w#])/.exec(head);
  if (ref) return { v: { ref: +ref[1] }, end: i + ref[0].length };
  const num = /^[-+]?(?:\d+\.?\d*|\.\d+)/.exec(head);
  if (num) return { v: +num[0], end: i + num[0].length };
  const kw = /^[a-z]+/.exec(head);
  return kw ? { v: kw[0], end: i + kw[0].length } : null;
}

// A value with references followed. A stream object comes back as its dict
// with { stream: offset, num } added. max: as for parseValue.
function deref(objs, v, depth = 0, max = 256) {
  if (!v || v.ref == null) return v;
  const o = depth < 8 ? objs.get(v.ref) : null;
  if (!o) return null;
  const x = parseObject(o, max);
  if (!x) return null;
  if (o.stream != null && x.v instanceof Map) return Object.assign(x.v, { stream: o.stream, num: v.ref });
  return deref(objs, x.v, depth + 1, max);
}

// Resources a page or form lists (its /XObject dict, say) are read up to
// RES_MAX entries. A long dict is read once per object and kept, so
// thousands of pages sharing one stay fast.
const RES_MAX = 100000;
const PARSE_KEEP = 1024; // shorter object texts are read again each time
const parsed = new WeakMap(); // object -> Map(max -> parseValue result)
function parseObject(o, max) {
  if (o.body.length < PARSE_KEEP) return parseValue(o.body, 0, 0, max);
  let byMax = parsed.get(o);
  if (!byMax) parsed.set(o, (byMax = new Map()));
  if (!byMax.has(max)) byMax.set(max, parseValue(o.body, 0, 0, max));
  return byMax.get(max);
}

const objDict = (objs, num, max) => deref(objs, { ref: num }, 0, max);
const entry = (objs, dict, key, max) => (dict instanceof Map ? deref(objs, dict.get(key), 0, max) : undefined);
const nameOf = (v) => (typeof v === 'string' && v[0] === '/' ? v.slice(1) : null);

// Page `num`'s dict and its resources, inherited from the page tree when
// the page has none: { page, resources }. resources is null when the page
// or the resources it names can't be read, undefined when there are none.
function pageAndResources(objs, num) {
  const page = objDict(objs, num, RES_MAX);
  let resources = page === null && objs.has(num) ? null : undefined;
  let node = page;
  for (let up = 0; node instanceof Map && up < 32; up++) {
    resources = entry(objs, node, 'Resources', RES_MAX);
    if (resources instanceof Map || resources === null) break;
    node = entry(objs, node, 'Parent', RES_MAX);
    if (node === null) resources = null;
  }
  return { page, resources };
}

// A name as pdf.js reads it: `#` and two hex digits stand for that byte
// (`/Fl#61teDecode` is /FlateDecode).
function unescName(s) {
  return s.includes('#') ? s.replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) : s;
}

// Whether some `key` in dict text `text` is the name `name`, written as it
// is, with `#` escapes, or as a reference to it (`/Subtype 12 0 R`, object
// 12 being /Form), which pdf.js follows. References are followed in `objs`.
function nameIs(objs, text, key, name) {
  const re = new RegExp(`/${key}(?![\\w#.+-])\\s*(?:/([^\\s/[\\]<>(){}%]+)|(\\d+)\\s+\\d+\\s+R(?![\\w#]))`, 'g');
  for (const m of text.matchAll(re)) {
    if (m[1] != null ? unescName(m[1]) === name : objs != null && nameOf(deref(objs, { ref: +m[2] })) === name) return true;
  }
  return false;
}

// Whether `d`, a parsed dict or the text of one, is a form XObject, with a
// /Subtype written as a reference followed in `objs`. An image or
// PostScript XObject is not a form.
const isForm = (objs, d) =>
  d instanceof Map ? nameOf(entry(objs, d, 'Subtype')) === 'Form' : typeof d === 'string' && nameIs(objs, d, 'Subtype', 'Form');

// The filters of stream object `num` with dict text `dict`, by full name, as
// pdf.js reads them: /Filter may be a name, an array of names, or a
// reference to either, and an array may hold references. Names may be
// written with `#` escapes, the key /Filter too. null if a filter can't be
// read.
function filterNames(objs, num, dict) {
  const direct = closedValue(dict, FILTER_VALUE);
  let names;
  if (direct && !/\d\s+\d+\s+R(?![\w#])/.test(direct)) names = [...direct.matchAll(/\/([^\s/[\]<>()]+)/g)].map((m) => unescName(m[1]));
  else if (!/\/Filter(?![\w#.+-])/.test(dict) && !dict.includes('#')) return [];
  else {
    const d = objDict(objs, num);
    if (!(d instanceof Map)) return /\/Filter(?![\w#.+-])/.test(dict) ? null : [];
    if (!d.has('Filter')) return [];
    const f = entry(objs, d, 'Filter');
    if (f == null) return null;
    names = (Array.isArray(f) ? f : [f]).map((x) => nameOf(deref(objs, x)));
    if (names.some((n) => !n)) return null;
  }
  return names.map((n) => STREAM_FILTERS[n] || n);
}

const CS_NAMES = { DeviceGray: 1, G: 1, CalGray: 1, DeviceRGB: 3, RGB: 3, CalRGB: 3, Lab: null, DeviceCMYK: 4, CMYK: 4 };

// Luminance of one colour, its components between 0 and 1.
const lumOfComps = (c, n) =>
  n === 1 ? c[0] : n === 3 ? luminance(c) : luminance([(1 - c[0]) * (1 - c[3]), (1 - c[1]) * (1 - c[3]), (1 - c[2]) * (1 - c[3])]);

// { n, lut } for a thumbnail's colour space: n components per pixel, and
// for an indexed space the luminance of each index. null if not supported.
async function thumbColours(objs, src, bytes, cs, depth = 0) {
  const name = nameOf(cs);
  if (name) return CS_NAMES[name] ? { n: CS_NAMES[name] } : null;
  if (!Array.isArray(cs) || !cs.length || depth > 2) return null;
  const kind = nameOf(cs[0]);
  if (kind === 'CalGray' || kind === 'CalRGB') return { n: CS_NAMES[kind] };
  if (kind === 'ICCBased') {
    const n = entry(objs, deref(objs, cs[1]), 'N');
    return [1, 3, 4].includes(n) ? { n } : null;
  }
  if ((kind === 'Indexed' || kind === 'I') && cs.length >= 4) {
    const base = await thumbColours(objs, src, bytes, deref(objs, cs[1]), depth + 1);
    const hival = deref(objs, cs[2]);
    if (!base || base.lut || !Number.isInteger(hival) || hival < 0 || hival > 255) return null;
    let table = deref(objs, cs[3]);
    if (table?.str != null) table = Uint8Array.from(table.str, (ch) => ch.charCodeAt(0) & 0xff);
    else if (table?.stream != null) {
      const raw = streamBytes(src, bytes, table.stream, table.num);
      const d = raw && (await streamDecoded(objs, table, raw.data));
      table = d && !d.why && !d.dct ? d.data : null;
    }
    else table = null;
    if (!table || table.length < (hival + 1) * base.n) return null;
    const lut = new Float32Array(hival + 1);
    for (let i = 0; i <= hival; i++) {
      const c = [];
      for (let k = 0; k < base.n; k++) c.push(table[i * base.n + k] / 255);
      lut[i] = lumOfComps(c, base.n);
    }
    return { n: 1, lut };
  }
  return null;
}

// Luminance (0 to 1) of each pixel of raw image samples, top row first.
function samplesToLum(data, w, h, bpc, { n, lut }) {
  if (![1, 2, 4, 8, 16].includes(bpc)) return null;
  const row = Math.ceil((w * n * bpc) / 8);
  if (data.length < row * h) return null;
  const max = (1 << Math.min(bpc, 8)) - 1;
  const at = (r, k) => {
    if (bpc === 8) return data[r + k];
    if (bpc === 16) return data[r + 2 * k];
    const bit = k * bpc;
    return (data[r + (bit >> 3)] >> (8 - bpc - (bit & 7))) & max;
  };
  const out = new Float32Array(w * h);
  const c = new Array(n);
  for (let y = 0; y < h; y++) {
    const r = y * row;
    for (let x = 0; x < w; x++) {
      if (lut) {
        out[y * w + x] = lut[Math.min(at(r, x), lut.length - 1)];
        continue;
      }
      for (let k = 0; k < n; k++) c[k] = at(r, x * n + k) / max;
      out[y * w + x] = lumOfComps(c, n);
    }
  }
  return out;
}

// Width, height and components of a baseline or progressive JPEG, from its
// frame header. null if there is none.
function jpegFrame(d) {
  if (d[0] !== 0xff || d[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < d.length; ) {
    if (d[i] !== 0xff) return null;
    const m = d[i + 1];
    if (m === 0xff) {
      i++;
      continue;
    }
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { h: (d[i + 5] << 8) | d[i + 6], w: (d[i + 7] << 8) | d[i + 8], n: d[i + 9] };
    }
    if (m === 0xd9 || m === 0xda) return null;
    i += 2 + ((d[i + 2] << 8) | d[i + 3]);
  }
  return null;
}

// JPEG thumbnails decoded by pdf.js, the same way the page images are: each
// is placed on a page of a small PDF made for the purpose. Returns
// { w, h, lum } or null for each, in order.
async function decodeJpegs(pdfjs, list) {
  if (!list.length) return [];
  const parts = [];
  const offsets = [];
  let size = 0;
  const put = (x) => {
    const b = typeof x === 'string' ? Uint8Array.from(x, (ch) => ch.charCodeAt(0) & 0xff) : x;
    parts.push(b);
    size += b.length;
  };
  const obj = (num, body, data) => {
    offsets[num] = size;
    put(`${num} 0 obj\n${body}\n`);
    if (data) {
      put('stream\n');
      put(data);
      put('\nendstream\n');
    }
    put('endobj\n');
  };
  put('%PDF-1.7\n');
  const kids = list.map((_, k) => `${3 + 3 * k} 0 R`).join(' ');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Kids [${kids}] /Count ${list.length} >>`);
  list.forEach((j, k) => {
    const pg = 3 + 3 * k;
    const cs = j.n === 1 ? '/DeviceGray' : j.n === 4 ? '/DeviceCMYK' : '/DeviceRGB';
    const content = `q ${j.w} 0 0 ${j.h} 0 0 cm /Im0 Do Q`;
    obj(pg, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${j.w} ${j.h}] /Resources << /XObject << /Im0 ${pg + 2} 0 R >> >> /Contents ${pg + 1} 0 R >>`);
    obj(pg + 1, `<< /Length ${content.length} >>`, content);
    obj(pg + 2, `<< /Type /XObject /Subtype /Image /Width ${j.w} /Height ${j.h} /BitsPerComponent 8 /ColorSpace ${cs} /Filter /DCTDecode /Length ${j.data.length} >>`, j.data);
  });
  const xref = size;
  const count = 3 + 3 * list.length;
  let table = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let num = 1; num < count; num++) table += `${String(offsets[num]).padStart(10, '0')} 00000 n \n`;
  put(`${table}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const bytes = new Uint8Array(size);
  for (let i = 0, o = 0; i < parts.length; o += parts[i].length, i++) bytes.set(parts[i], o);

  const out = list.map(() => null);
  let doc;
  try {
    doc = await openDocument(pdfjs, bytes);
    for (let k = 0; k < list.length; k++) {
      let page;
      try {
        page = await doc.getPage(k + 1);
        const ops = await page.getOperatorList();
        const at = ops.fnArray.indexOf(pdfjs.OPS.paintImageXObject);
        const img = at < 0 ? null : await imagePixels(page, { objId: ops.argsArray[at]?.[0] ?? null });
        out[k] = img && pixelsToLum(img);
      } catch {
        out[k] = null;
      } finally {
        try {
          page?.cleanup();
        } catch {
          // nothing to free
        }
      }
    }
  } catch {
    // not decoded
  } finally {
    if (doc) await closeDocument(doc);
  }
  return out;
}

// { w, h, lum } from pdf.js image data (kind 1: 1-bit grey, 2: RGB, 3: RGBA).
function pixelsToLum(img) {
  const { width: w, height: h, kind, data } = img || {};
  if (!data || !(w > 0) || !(h > 0)) return null;
  const n = w * h;
  const row = Math.ceil(w / 8);
  if (data.length < (kind === 1 ? row * h : kind === 2 ? n * 3 : kind === 3 ? n * 4 : Infinity)) return null;
  const lum = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    if (kind === 1) {
      const x = k % w, y = (k / w) | 0;
      lum[k] = (data[y * row + (x >> 3)] >> (7 - (x & 7))) & 1;
    } else {
      const o = k * (kind === 2 ? 3 : 4);
      lum[k] = luminance([data[o] / 255, data[o + 1] / 255, data[o + 2] / 255]);
    }
  }
  return { w, h, lum };
}

// ASCII85 and ASCIIHex data decoded. A character out of range (past "u",
// or a "z" inside a group) is read into its group as pdf.js reads it, so
// only those 4 bytes come out wrong; with `strict` it gives null instead,
// for the check that names damaged pages.
function ascii85(d, strict = false) {
  let most = 0; // bytes it can give: 4 for a z, and for 5 other characters
  for (let i = 0; i < d.length && d[i] !== 0x7e; i++) most += d[i] === 0x7a ? 4 : 0.8;
  if (most > MAX_UNPACKED) throw unpacksTooFar();
  const out = new Uint8Array(Math.ceil(most) + 4);
  let len = 0;
  const put = (v, k = 4) => {
    for (let j = 0; j < k; j++) out[len++] = (v >>> (24 - 8 * j)) & 255;
  };
  let group = 0, n = 0;
  for (let i = 0; i < d.length; i++) {
    const c = d[i];
    if (c === 0x7e) break; // ~> ends it
    if (c <= 0x20) continue;
    if (c === 0x7a && n === 0) {
      put(0);
      continue;
    }
    if (c > 0x75 && strict) return null;
    group = group * 85 + (c - 0x21);
    if (++n === 5) {
      put(group);
      group = 0;
      n = 0;
    }
  }
  if (n === 1 && strict) return null;
  if (n > 1) {
    for (let k = n; k < 5; k++) group = group * 85 + 84;
    put(group, n - 1);
  }
  return out.slice(0, len);
}

// Bytes that are not hex digits (NUL padding, a stray letter) are skipped,
// as pdf.js skips them when it draws the page.
function asciiHex(d) {
  const hex = latin1(d).split('>')[0].replace(/[^0-9a-f]+/gi, '');
  const out = new Uint8Array(Math.ceil(hex.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt((hex.slice(2 * i, 2 * i + 2) + '0').slice(0, 2), 16);
  return out;
}

// A stream's data with its filters undone: the chain readStream reads
// (Flate, LZW, RunLength, ASCII85, ASCIIHex, in any order), with a PNG
// predictor after a Flate or LZW. DCT may come last and is left encoded,
// with { dct: true }. { why, filter } for anything else.
async function streamDecoded(objs, dict, data) {
  let filters = entry(objs, dict, 'Filter') ?? [];
  let parms = entry(objs, dict, 'DecodeParms') ?? entry(objs, dict, 'DP') ?? null;
  if (!Array.isArray(filters)) filters = [filters];
  const ABBR = { ...STREAM_FILTERS, DCT: 'DCTDecode' };
  filters = filters.map((f) => nameOf(deref(objs, f))).map((f) => ABBR[f] || f);
  // One parameter dictionary per filter; a lone one goes with the last.
  const parmsOf = (i) => deref(objs, Array.isArray(parms) ? parms[i] : i === filters.length - 1 ? parms : null);
  const known = new Set(Object.values(STREAM_FILTERS));
  if (filters.some((f, i) => !known.has(f) && !(f === 'DCTDecode' && i === filters.length - 1))) {
    return { why: 'filter', filter: filters.filter(Boolean).join(', ') || 'an unknown filter' };
  }
  for (const [i, f] of filters.entries()) {
    if (f === 'DCTDecode') return { data, dct: true };
    const p = parmsOf(i);
    if (f === 'FlateDecode') data = await inflate(data);
    else if (f === 'LZWDecode') data = lzwDecode(data, entry(objs, p, 'EarlyChange') === 0 ? 0 : 1);
    else if (f === 'RunLengthDecode') data = runLengthDecode(data);
    else if (f === 'ASCII85Decode') data = ascii85(data);
    else data = asciiHex(data);
    if (!data) return { why: 'unreadable' };
    if (f !== 'FlateDecode' && f !== 'LZWDecode') continue;
    const pred = entry(objs, p, 'Predictor') ?? 1;
    if (pred >= 10) {
      const colors = entry(objs, p, 'Colors') ?? 1;
      const pbpc = entry(objs, p, 'BitsPerComponent') ?? 8;
      const cols = entry(objs, p, 'Columns') ?? 1;
      data = unpredict(data, Math.ceil((colors * pbpc * cols) / 8), Math.max(1, Math.ceil((colors * pbpc) / 8)));
      if (!data) return { why: 'unreadable' };
    } else if (pred !== 1) return { why: 'filter', filter: `${f} with predictor ${pred}` };
  }
  return { data };
}

// Read one thumbnail: { w, h, lum } for raw and decoded pixels, { jpeg }
// for DCT data that pdf.js decodes later, or { why } saying why it can't be
// read.
async function readThumb(objs, src, bytes, num) {
  const dict = objDict(objs, num);
  if (!(dict instanceof Map) || dict.stream == null) return { why: 'unreadable' };
  const s = streamBytes(src, bytes, dict.stream, num);
  if (!s) return { why: 'unreadable' };
  if (s.data.length > THUMB_BYTES) return { why: 'big' };
  const w = entry(objs, dict, 'Width');
  const h = entry(objs, dict, 'Height');
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) return { why: 'unreadable' };
  if (Math.max(w, h) > THUMB_SIDE) return { why: 'big', w, h };
  const d = await streamDecoded(objs, dict, s.data);
  if (d.why) return d;
  if (d.dct) {
    const f = jpegFrame(d.data);
    if (!f || f.w !== w || f.h !== h || ![1, 3, 4].includes(f.n)) return { why: 'unreadable' };
    return { jpeg: { data: d.data, w, h, n: f.n } };
  }
  const cs = await thumbColours(objs, src, bytes, entry(objs, dict, 'ColorSpace') ?? entry(objs, dict, 'CS'));
  const bpc = entry(objs, dict, 'BitsPerComponent') ?? entry(objs, dict, 'BPC');
  if (!cs || !Number.isInteger(bpc)) return { why: 'colours' };
  const lum = samplesToLum(d.data, w, h, bpc, cs);
  return lum ? { w, h, lum } : { why: 'unreadable' };
}

// What page p draws, in drawing order, as far as a thumbnail can tell:
// covers (solid dark boxes in the page content: filled rectangles, dark
// pasted images and black bars in a scan) and everything else that paints,
// which breaks up a cover where it is drawn on top of it in another tone.
function thumbItems(p) {
  const items = [];
  const clipped = (x) => (x.clip ? intersect(x.box, x.clip) : x.box);
  for (const r of p.rects) {
    if (r.ocHidden || !(r.alpha > 0)) continue;
    const box = clipped(r);
    if (!(area(box) > 0)) continue;
    const solid = r.opaque && !r.pattern;
    const cover = solid && !r.annot && !r.shaped && r.lum < DARK && coverage(p.view, box) < 0.9;
    items.push({ idx: r.idx, box, lum: solid ? r.lum : NaN, cover });
  }
  for (const s of p.shapes) {
    if (!s.ocHidden && s.alpha > 0) items.push({ idx: s.idx, box: clipped(s), lum: s.pattern || !s.opaque ? NaN : s.lum });
  }
  for (const s of p.strokes) {
    if (s.ocHidden || !(s.alpha > 0)) continue;
    // A block of thin lines (s.stacked) paints only its lines.
    for (const b of s.bands.length ? s.bands.flatMap((b) => b.parts?.map((box) => ({ box })) || [b]) : [s]) items.push({ idx: s.idx, box: b.box, lum: s.opaque ? s.lum : NaN });
  }
  for (const im of p.images) {
    if (im.ocHidden) continue;
    const ib = im.cover && !im.annot ? imageBox(im, p.view) : null;
    items.push({ idx: im.idx, box: im.box, lum: ib?.dark ? 0 : NaN, cover: !!ib?.dark && !ib.page && coverage(p.view, im.box) < 0.9 });
    if (!im.annot) for (const box of im.scan?.bars || []) items.push({ idx: im.idx + 0.5, box, lum: 0.1, cover: true });
  }
  for (const r of p.runs) {
    if (r.ocHidden || r.mode % 4 === 3 || !(r.alpha > 0) || !r.box) continue;
    items.push({ idx: r.idx, box: r.box, lum: r.lum });
  }
  return items.sort((a, b) => a.idx - b.idx);
}

// Compare a decoded thumbnail with page p. Each cover is judged on the
// thumbnail pixels that lie fully inside it and that nothing drawn later
// breaks up: 'shown' (the thumbnail has the box, also allowing it to sit a
// pixel off), 'before' (the area is lighter than the box and holds marks,
// like the words it now hides), 'blank' (lighter, but plain paper) or
// 'small' (too few pixels to judge). A cover broken up by what is drawn on
// it (white letters on a black banner) is not judged.
function judgeThumb(p, t, items) {
  const { w, h, lum } = t;
  const [x0, y0, x1, y1] = p.view;
  const rot = p.rotate || 0;
  const [pw, ph] = rot % 180 ? [y1 - y0, x1 - x0] : [x1 - x0, y1 - y0];
  if (!(pw > 0 && ph > 0) || Math.abs(Math.log((w / h) / (pw / ph))) > Math.log(1 + THUMB_ASPECT)) return { why: 'shape' };
  const sx = w / pw, sy = h / ph;
  const at = (x, y) =>
    rot === 90 ? [y - y0, x - x0] : rot === 180 ? [x1 - x, y - y0] : rot === 270 ? [y1 - y, x1 - x] : [x - x0, y1 - y];
  const toThumb = (b) => {
    const [ax, ay] = at(b[0], b[1]);
    const [bx, by] = at(b[2], b[3]);
    return [Math.min(ax, bx) * sx, Math.min(ay, by) * sy, Math.max(ax, bx) * sx, Math.max(ay, by) * sy];
  };
  const owner = new Int32Array(w * h).fill(-1);
  const tone = new Float32Array(w * h);
  const covers = [];
  const eps = 1e-6;
  for (const it of items) {
    const [u0, v0, u1, v1] = toThumb(it.box);
    if (it.cover) {
      // Pixels fully inside.
      const i0 = Math.max(0, Math.ceil(u0 - eps)), i1 = Math.min(w, Math.floor(u1 + eps));
      const j0 = Math.max(0, Math.ceil(v0 - eps)), j1 = Math.min(h, Math.floor(v1 + eps));
      const id = covers.length;
      covers.push({ box: it.box, lum: it.lum, inside: Math.max(0, i1 - i0) * Math.max(0, j1 - j0) });
      for (let j = j0; j < j1; j++) {
        for (let i = i0; i < i1; i++) {
          owner[j * w + i] = id;
          tone[j * w + i] = it.lum;
        }
      }
    } else {
      // Pixels it touches.
      const i0 = Math.max(0, Math.floor(u0)), i1 = Math.min(w, Math.ceil(u1));
      const j0 = Math.max(0, Math.floor(v0)), j1 = Math.min(h, Math.ceil(v1));
      for (let j = j0; j < j1; j++) {
        for (let i = i0; i < i1; i++) {
          const k = j * w + i;
          if (owner[k] >= 0 && !(Math.abs(it.lum - tone[k]) <= THUMB_ERASE)) owner[k] = -1;
        }
      }
    }
  }
  if (!covers.length) return { none: true };
  const kept = covers.map(() => []);
  for (let k = 0; k < owner.length; k++) if (owner[k] >= 0) kept[owner[k]].push(k);
  // The paper: a light percentile of the whole thumbnail.
  const sample = [];
  const step = Math.max(1, Math.floor(lum.length / 4096));
  for (let k = 0; k < lum.length; k += step) sample.push(lum[k]);
  sample.sort((a, b) => a - b);
  const paper = sample[Math.floor(0.9 * (sample.length - 1))];
  for (const [id, c] of covers.entries()) {
    const px = kept[id];
    if (px.length < THUMB_MIN_PX) {
      c.state = c.inside < THUMB_MIN_PX ? 'small' : 'broken';
      continue;
    }
    // Shown if, at some shift of up to one pixel, most of the area is as
    // dark as the box.
    let shown = false;
    for (let dy = -1; dy <= 1 && !shown; dy++) {
      for (let dx = -1; dx <= 1 && !shown; dx++) {
        let lighter = 0;
        for (const k of px) {
          const x = Math.min(w - 1, Math.max(0, (k % w) + dx));
          const y = Math.min(h - 1, Math.max(0, ((k / w) | 0) + dy));
          if (lum[y * w + x] > c.lum + THUMB_LIGHT) lighter++;
        }
        shown = lighter < THUMB_SHOWS * px.length;
      }
    }
    if (shown) {
      c.state = 'shown';
      continue;
    }
    let lo = 1, hi = 0, sum = 0;
    for (const k of px) {
      lo = Math.min(lo, lum[k]);
      hi = Math.max(hi, lum[k]);
      sum += lum[k];
    }
    c.state = hi - lo >= THUMB_RANGE || sum / px.length < paper - THUMB_INK ? 'before' : 'blank';
  }
  return { covers: covers.filter((c) => c.state !== 'broken') };
}

const THUMB_FIX =
  'Save a copy without page thumbnails: in Acrobat, use File > Save as Other > Optimized PDF and discard embedded page thumbnails, or print to a new PDF. Then check the new file.';

async function checkThumbnails(pdfjs, pages, raw, out) {
  if (!pages.some((p) => p.ref && p.runs.some((r) => clean(r.str)))) return;
  const src = raw.src();
  // Strings and streams of an encrypted file are stored encrypted.
  if (encrypted(src) || !/\/Thumb\b|\/ObjStm\b/.test(src)) return;
  // No object names a thumbnail (object streams read too): nothing to compare.
  const objs = await raw.objs();
  if (!/\/Thumb\b/.test(src) && ![...objs.values()].some((o) => o.body.includes('/Thumb'))) return;
  const withCovers = [];
  for (const p of pages) {
    // Redaction boxes sit on pages with text (a scan's OCR layer counts);
    // dark shapes in artwork or an icon with no text are not covers.
    if (!p.ref || !p.runs.some((r) => clean(r.str))) continue;
    const items = thumbItems(p);
    if (items.some((it) => it.cover)) withCovers.push({ p, items });
  }
  if (!withCovers.length) return;
  const found = [];
  let skipped = 0;
  for (const { p, items } of withCovers) {
    const page = objDict(objs, p.ref.num);
    const ref = page instanceof Map ? page.get('Thumb') : null;
    if (ref?.ref == null) continue;
    if (found.length >= THUMB_MAX) {
      skipped++;
      continue;
    }
    found.push({ p, items, t: await readThumb(objs, src, raw.bytes, ref.ref).catch(() => ({ why: 'unreadable' })) });
  }
  const jpegs = found.filter((x) => x.t.jpeg);
  const decoded = await decodeJpegs(pdfjs, jpegs.map((x) => x.t.jpeg)).catch(() => []);
  jpegs.forEach((x, k) => {
    x.t = decoded[k] || { why: 'unreadable' };
  });

  for (const { p, items, t } of found) {
    const r = t.why ? t : judgeThumb(p, t, items);
    if (r.none) continue;
    const size = t.w ? `${t.w} x ${t.h} pixels` : null;
    const has = `Page ${p.n} keeps a small picture of itself (a page thumbnail${size ? `, ${size}` : ''}), drawn by the tool that saved the file.`;
    const before = (r.covers || []).filter((c) => c.state === 'before');
    const blank = (r.covers || []).filter((c) => c.state === 'blank');
    const shown = (r.covers || []).filter((c) => c.state === 'shown');
    const small = (r.covers || []).filter((c) => c.state === 'small');
    const marks = (list) => ({ rect: round2(list.reduce((b, c) => union(b, c.box), null)), rects: list.map((c) => round2(c.box)) });
    const boxes = (list) => (list.length === 1 ? 'a solid box' : `${list.length} solid boxes`);
    if (before.length) {
      out.push({
        check: 'revisions',
        severity: 'leak',
        page: p.n,
        ...marks(before),
        title: `Page thumbnail on page ${p.n} shows the page before redaction`,
        detail: `${has} Where the page now shows ${boxes(before)}, the thumbnail shows lighter pixels with marks in them, like the words that were there before the ${before.length === 1 ? 'box went' : 'boxes went'} on. Viewers show thumbnails in their side panel, and anyone can take the picture out of the file and enlarge it.`,
        fix: THUMB_FIX,
      });
      continue;
    }
    let why = null;
    let rects = {};
    if (blank.length) {
      why = `Where the page now shows ${boxes(blank)}, the thumbnail shows plain paper, so it was drawn before the ${blank.length === 1 ? 'box went' : 'boxes went'} on. At its size no marks show there, but a larger view of it may still give something away.`;
      rects = marks(blank);
    } else if (small.length && !shown.length) {
      why = `The boxes on the page are too small at the thumbnail's size to compare it with the page, so blackbar can't tell whether it was drawn before they went on.`;
      rects = marks(small);
    } else if (t.why || r.why) {
      const reason = {
        filter: `It is stored with ${t.filter}, which blackbar does not decode`,
        big: `It is larger than blackbar reads (${THUMB_SIDE} pixels on its longest side)`,
        colours: 'Its colours are stored in a way blackbar does not read',
        unreadable: 'It could not be decoded',
        shape: 'Its shape does not match the page',
      }[t.why || r.why];
      why = `${reason}, so blackbar could not compare it with the boxes on the page. If it was drawn before they went on, it still shows what they cover.`;
    }
    if (!why) continue;
    out.push({
      check: 'revisions',
      severity: 'warn',
      page: p.n,
      ...rects,
      title: `Page thumbnail on page ${p.n} stored in the file`,
      detail: `${has} ${why}`,
      fix: THUMB_FIX,
    });
  }
  if (skipped) {
    out.push({
      check: 'revisions',
      severity: 'warn',
      page: null,
      rect: null,
      title: `${plural(skipped, 'more page thumbnail')} not compared`,
      detail: `Only the first ${THUMB_MAX} page thumbnails on pages with boxes are compared, so a long file stays quick to check. The rest are still stored in the file, and any of them drawn before the boxes went on shows what they cover.`,
      fix: THUMB_FIX,
    });
  }
}

// ---------------------------------------------------------------- damaged files

const DAMAGE_FIX = 'Get an undamaged copy of the file, or open it in a PDF editor and save it as a new file, then check that file.';

// Flate data read the way pdf.js reads it: the checksum at the end is not
// needed, and bytes after the end of the data are ignored. The data, false
// if it doesn't read, true if it can't be told.
async function inflates(data) {
  const whole = await inflate(data);
  if (whole) return whole;
  if (typeof DecompressionStream !== 'function') return true; // can't tell
  let ws = 0;
  while (ws < data.length && PDF_WS.has(data[data.length - 1 - ws])) ws++;
  if (ws === data.length) return true; // empty: nothing in it to miss
  // pdf.js checks the two header bytes as zlib does.
  if (data.length < 2 || (data[0] & 0x0f) !== 8 || ((data[0] << 8) | data[1]) % 31 || data[1] & 0x20) return false;
  // The data ends before the line ends and a checksum of up to 4 bytes,
  // which can themselves look like line ends. Browsers refuse bytes after
  // the end, so try each end it could have.
  if (ws > 60) return true; // can't tell
  for (let k = 0; k <= ws + 4 && data.length - k > 2; k++) {
    const out = await inflate(data.subarray(2, data.length - k), 'deflate-raw');
    if (out) return out;
  }
  return false;
}

// Whether a chain of the filters readStream reads decodes, each Flate step
// read as pdf.js reads it (see inflates): the data, false if it doesn't,
// true if it can't be told.
async function chainReads(names, data) {
  for (const f of names) {
    if (f === 'FlateDecode') data = await inflates(data);
    else if (f === 'LZWDecode') data = lzwDecode(data, 1);
    else if (f === 'RunLengthDecode') data = runLengthDecode(data);
    else if (f === 'ASCII85Decode') data = ascii85(data, true);
    else if (f === 'ASCIIHexDecode') data = asciiHex(data);
    if (data === true) return true; // can't tell
    if (!data) return false;
  }
  return data;
}

// pdf.js draws and reads a page whose drawing instructions don't decode
// only as far as they go, and says nothing, so the page's text checks would
// pass on what little was read. The same goes for a form XObject the page
// draws, at any level. Name each such page.
async function checkUnreadableContent(pages, raw, out) {
  const src = raw.src();
  if (encrypted(src)) return; // its streams are stored encrypted
  const objs = await raw.objs();
  const known = Object.values(STREAM_FILTERS);
  // Stream `num` as pdf.js reads it: its data, false if it doesn't decode,
  // true if it can't be told.
  const decoded = async (num) => {
    const o = objs.get(num);
    if (o?.stream == null) return true;
    const s = streamBytes(src, raw.bytes, o.stream, num);
    if (!s) return true;
    const names = filterNames(objs, num, s.dict);
    if (!names) return true;
    if (!names.length) return s.data;
    if (/\/(?:DecodeParms|DP)\b/.test(s.dict) || !names.every((n) => known.includes(n))) return true;
    return chainReads(names, s.data);
  };
  // Forms by object number: 'form' if its own data or a form it draws
  // doesn't decode, 'res' or 'budget' if what it draws can't be looked up
  // or wasn't read, null if all of it reads. Forms are read once per file,
  // at most FORM_MAX of them (images and other XObjects don't count), and
  // only those drawn by name (`Do`). Past FORM_MAX, a form not yet read is
  // not decoded and the page is named as not checked in full, but the
  // page's own content streams are still all decoded.
  // A form whose reading stopped at a form already open above it (a loop)
  // or at FORM_NEST levels is not kept, unless found damaged: another page
  // may draw it where all of it is read.
  const forms = new Map();
  const onPath = new Map(); // form -> level it is read at
  let left = FORM_MAX;
  let low = Infinity; // the highest level a reading stopped at
  // What doesn't decode in streams `nums` read at `level` with `resources`,
  // or the forms they draw: 'page', 'form', 'res' if what they draw by
  // name can't be looked up (resources null or unreadable), 'budget' if a
  // form they draw is past FORM_MAX, or null.
  const damage = async (nums, resources, level) => {
    let unread = null;
    for (const num of nums) {
      const d = await decoded(num);
      if (d === false) return 'page';
      if (!(d instanceof Uint8Array)) continue;
      const xobjs = resources === null ? null : entry(objs, resources, 'XObject', RES_MAX);
      if (xobjs !== null && !(xobjs instanceof Map)) continue;
      const c = opCounter();
      c.feed(d);
      c.end();
      if (!c.dos.size) continue;
      if (level > FORM_NEST) {
        low = 0;
        continue;
      }
      if (xobjs === null) {
        unread ||= 'res';
        continue;
      }
      for (const name of c.dos.keys()) {
        const f = xobjs.get(name)?.ref;
        if (f == null) continue;
        if (onPath.has(f)) {
          low = Math.min(low, onPath.get(f));
          continue;
        }
        let bad = forms.get(f);
        if (bad === undefined) {
          const dict = objDict(objs, f, RES_MAX);
          if (dict === null && objs.has(f)) forms.set(f, (bad = 'res'));
          else if (!isForm(objs, dict)) forms.set(f, (bad = null));
          else if (left <= 0) bad = 'budget';
          else {
            left--;
            const own = entry(objs, dict, 'Resources', RES_MAX);
            const above = low;
            low = Infinity;
            onPath.set(f, level + 1);
            bad = await damage([f], own instanceof Map || own === null ? own : resources, level + 1);
            onPath.delete(f);
            if (bad === 'page') bad = 'form';
            if (bad || low >= level + 1) forms.set(f, bad);
            low = Math.min(above, low);
          }
        }
        if (bad === 'form') return 'form';
        unread ||= bad;
      }
    }
    return unread;
  };
  for (const p of pages) {
    if (!p.ref || p.tooBusy) continue;
    const { page, resources } = pageAndResources(objs, p.ref.num);
    const contents = entry(objs, page, 'Contents');
    const nums = (Array.isArray(contents) ? contents : [contents]).map((c) => c?.ref ?? c?.num).filter((n) => n != null);
    const bad = page === null && objs.has(p.ref.num) ? 'res' : await damage(nums, resources, 1);
    if (!bad) continue;
    const what = bad === 'form' ? 'Content this page draws inside it (a form XObject) is damaged' : 'The data that draws this page is damaged';
    out.push({
      check: 'under-box',
      severity: 'warn',
      page: p.n,
      rect: null,
      title: `Page ${p.n} is damaged and could only be read in part`,
      detail:
        bad === 'res'
          ? 'blackbar could not read the list of content this page draws by name (its resources), which is longer than the 100,000 entries it reads or not written as PDF requires, so it could not tell whether that content is damaged. If it is, text past the damage was not checked, on this page or in any other check, and a PDF reader may show more of it.'
          : bad === 'budget'
            ? `blackbar decodes the first ${FORM_MAX.toLocaleString('en-US')} forms (form XObjects) a file draws, and this page draws more, so it could not tell whether those are damaged. If one is, text past the damage was not checked, on this page or in any other check, and a PDF reader may show more of it.`
            : `${what}, so blackbar read it only as far as it goes. Text past the damage was not checked, on this page or in any other check, and a PDF reader may show more of it.`,
      fix: DAMAGE_FIX,
    });
  }
}

// pdf.js reads a form XObject drawn inside another by calling itself once
// per level. Some hundreds of levels deep (fewer in some browsers) it runs
// out of stack and quietly reads nothing more of the page, so the page's
// text checks would pass on nothing. Real files nest a few levels. Name
// each page whose resources nest forms more than FORM_NEST deep. A form
// that lists itself, or one above it, is a loop, not depth.
const FORM_NEST = 100;
async function checkDeepForms(pages, raw, out) {
  const objs = await raw.objs();
  // Levels of forms from each XObject down, by object number: 0 for one
  // that is not a form. Forms are followed at most FORM_MAX per file
  // (images and other XObjects don't count). A form whose walk stopped at
  // the limit, at FORM_MAX, or at a form already open above it (a loop) is
  // not kept: another page may list it where all of it is followed.
  const below = new Map();
  const onPath = new Map(); // form -> level it is listed at
  let left = FORM_MAX;
  let low = Infinity; // the highest level a walk stopped at in a loop
  let cut = 0; // forms left unfollowed past FORM_MAX
  // Levels of forms listed in resources (the form itself not counted),
  // stopping once past FORM_NEST.
  const levels = (resources, level) => {
    const xobjs = entry(objs, resources, 'XObject', RES_MAX);
    if (!(xobjs instanceof Map)) return 0;
    let most = 0;
    for (const v of xobjs.values()) {
      const num = v?.ref;
      if (num == null) continue;
      if (onPath.has(num)) {
        low = Math.min(low, onPath.get(num));
        continue;
      }
      let d = below.get(num);
      if (d == null) {
        if (level > FORM_NEST + 1) return most;
        const form = objDict(objs, num, RES_MAX);
        if (!isForm(objs, form)) {
          below.set(num, 0);
          continue;
        }
        if (left <= 0) {
          cut++;
          continue;
        }
        left--;
        const above = low;
        const cutAbove = cut;
        low = Infinity;
        onPath.set(num, level);
        d = 1 + levels(entry(objs, form, 'Resources', RES_MAX), level + 1);
        onPath.delete(num);
        // Kept only when nothing below was cut off at the limit, at
        // FORM_MAX, or by a loop through a form above it.
        if (level + d <= FORM_NEST + 1 && low >= level && cut === cutAbove) below.set(num, d);
        low = Math.min(above, low);
      }
      most = Math.max(most, d);
      if (most > FORM_NEST) break;
    }
    return most;
  };
  // Levels below each page's XObject dict, by the dict: pages sharing one
  // walk it once.
  const ofPage = new Map();
  for (const p of pages) {
    if (!p.ref) continue;
    const { resources } = pageAndResources(objs, p.ref.num);
    if (!(resources instanceof Map)) continue;
    const xobjs = entry(objs, resources, 'XObject', RES_MAX);
    if (!(xobjs instanceof Map)) continue;
    if (!ofPage.has(xobjs)) {
      const cutAbove = cut;
      low = Infinity;
      ofPage.set(xobjs, { most: levels(resources, 1), cut: cut > cutAbove });
    }
    const { most, cut: unread } = ofPage.get(xobjs);
    if (most <= FORM_NEST) {
      // Past FORM_MAX, the forms not followed may nest too deep: named as
      // not checked in full, unless the damage check named the page so.
      const title = `Page ${p.n} is damaged and could only be read in part`;
      if (!unread || out.some((f) => f.page === p.n && f.title === title)) continue;
      out.push({
        check: 'under-box',
        severity: 'warn',
        page: p.n,
        rect: null,
        title,
        detail: `blackbar follows the first ${FORM_MAX.toLocaleString('en-US')} forms (form XObjects) a file lists, to count how deep they nest, and this page lists more, so it could not tell whether those nest too deep to read. If they do, text past that point may not have been checked, on this page or in any other check, and another PDF reader may show it.`,
        fix: DAMAGE_FIX,
      });
      continue;
    }
    out.push({
      check: 'under-box',
      severity: 'warn',
      page: p.n,
      rect: null,
      title: `Page ${p.n} nests content too deep to read in full`,
      detail: `This page draws content inside content (form XObjects) more than ${FORM_NEST} levels deep, where real files go a few. pdf.js, which blackbar and many browsers use to read PDFs, can stop at a depth like this and read nothing more of the page, without saying so. Text and boxes past that point may not have been checked, on this page or in any other check, and another PDF reader may show them.`,
      fix: 'Ask for a copy of the file saved without the deep nesting, or flatten the page in a PDF editor and save it as a new file, then check that file.',
    });
  }
}

// ---------------------------------------------------------------- busy pages
//
// pdf.js turns a page's drawing instructions into one list before anything
// is read from it, and keeps it whole. A page with millions of them (a
// hostile file, or one filled shape after another) takes it many seconds
// and gigabytes, until the tab freezes or crashes. So the instructions are
// counted here first, from the page's raw content and the forms and
// annotation appearances it draws (a form drawn ten times counts ten
// times), and a page with more than MAX_PAGE_OPS is not handed to pdf.js.
// A full page of text holds a few thousand, a detailed map or technical
// drawing some hundreds of thousands; at two million pdf.js already needs
// seconds and over a gigabyte when they are filled shapes.

const MAX_PAGE_OPS = 2000000;
// Reading this many bytes of content counts as one instruction at least: a
// page can name one long comment or string thousands of times over.
const BYTES_PER_OP = 128;

// 0 white space, 1 delimiter, 2 regular character (as in PDF_WS, PDF_DELIM).
const BYTE_CLASS = new Uint8Array(256).fill(2);
for (const c of PDF_WS) BYTE_CLASS[c] = 0;
for (const c of PDF_DELIM) BYTE_CLASS[c] = 1;

// Counts the operators in content stream data fed to it in pieces, and the
// XObjects drawn by name (`/Fm0 Do`). Strings, comments and the data of
// inline images are skipped. onOp, if given, is called with each operator
// (its first 3 characters) and the name just before it, if any.
function opCounter(onOp) {
  // 0 between tokens, 1 comment, 2 string, 3 hex string, 4 keyword or
  // number, 5 name, 6 inline image data, 7 after '<'.
  let state = 0, depth = 0, esc = false;
  let tok = '', isOp = false;
  let name = '', lastName = null;
  let ei = 0; // in image data: 1 after white space, 2 after "E", 3 after "EI"
  const c = { ops: 0, bytes: 0, dos: new Map() };
  const endToken = () => {
    if (state === 5) {
      lastName = unescName(name);
      state = 0;
      return;
    }
    state = 0;
    if (!isOp) return;
    c.ops++;
    onOp?.(tok, lastName);
    if (tok === 'Do' && lastName != null) c.dos.set(lastName, (c.dos.get(lastName) || 0) + 1);
    else if (tok === 'ID') (state = 6), (ei = 0);
    lastName = null;
  };
  c.feed = (d) => {
    c.bytes += d.length;
    for (let i = 0; i < d.length; i++) {
      const b = d[i];
      switch (state) {
        case 1:
          if (b === 10 || b === 13) state = 0;
          continue;
        case 2:
          if (esc) esc = false;
          else if (b === 0x5c) esc = true;
          else if (b === 0x28) depth++;
          else if (b === 0x29 && --depth === 0) state = 0;
          continue;
        case 3:
          if (b === 0x3e) state = 0;
          continue;
        case 6:
          // Image data ends at "EI" between white space (or a delimiter after).
          if (ei === 3 && BYTE_CLASS[b] !== 2) {
            c.ops++;
            state = 0;
            break;
          }
          if (ei === 1 && b === 0x45) ei = 2;
          else if (ei === 2 && b === 0x49) ei = 3;
          else ei = BYTE_CLASS[b] === 0 ? 1 : 0;
          continue;
        case 7:
          state = b === 0x3c ? 0 : 3;
          if (state === 3 && b === 0x3e) state = 0;
          continue;
        case 4:
          if (BYTE_CLASS[b] === 2) {
            if (tok.length < 3) tok += String.fromCharCode(b);
            continue;
          }
          endToken();
          if (state === 6) {
            // The one white space byte after ID.
            ei = BYTE_CLASS[b] === 0 ? 1 : 0;
            continue;
          }
          break;
        case 5:
          if (BYTE_CLASS[b] === 2) {
            if (name.length < 128) name += String.fromCharCode(b);
            continue;
          }
          endToken();
          break;
      }
      // Between tokens.
      const k = BYTE_CLASS[b];
      if (k === 0) continue;
      if (k === 2) {
        state = 4;
        tok = String.fromCharCode(b);
        // Operators start with a letter, or are ' or ".
        isOp = (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x27 || b === 0x22;
      } else if (b === 0x25) state = 1;
      else if (b === 0x28) (state = 2), (depth = 1), (esc = false);
      else if (b === 0x3c) state = 7;
      else if (b === 0x2f) (state = 5), (name = '');
    }
  };
  c.end = () => {
    if (state === 4 || state === 5) endToken();
    if (state === 6 && ei === 3) c.ops++;
    state = 0;
  };
  return c;
}

// The operators in stream object `num` (decrypted and decoded, as pdf.js
// reads it), counted until more than `budget`. Flate data is unpacked as it
// is read; data that breaks off is counted as far as it goes. null if the
// stream can't be read. onOp: as for opCounter.
async function streamOps(raw, num, budget, onOp) {
  const src = raw.src();
  const objs = await raw.objs();
  const o = objs.get(num);
  if (o?.stream == null) return null;
  const s = streamBytes(src, raw.bytes, o.stream, num);
  if (!s) return null;
  let data = s.data;
  if (encrypted(src)) {
    const decrypt = await raw.decrypter();
    if (!decrypt) return null;
    data = await decrypt(num, genAt(src, o.stream), data, s.dict);
  }
  const counter = opCounter(onOp);
  const names = filterNames(objs, num, s.dict) ?? ['unknown'];
  let k = 0;
  while (k < names.length && /^ASCII(?:85|Hex)Decode$/.test(names[k])) k++;
  const flates = names.slice(k);
  if (flates.every((f) => f === 'FlateDecode') && !/\/(?:DecodeParms|DP)\b/.test(s.dict) && typeof DecompressionStream === 'function') {
    for (const f of names.slice(0, k)) data = data && (f === 'ASCII85Decode' ? ascii85(data) : asciiHex(data));
    if (!data) return null;
    if (!flates.length) counter.feed(data);
    else {
      let stream = new Blob([data]).stream();
      for (let i = 0; i < flates.length; i++) stream = stream.pipeThrough(new DecompressionStream('deflate'));
      const reader = stream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          counter.feed(value);
          if (counter.ops > budget) break;
        }
      } catch {
        // counted as far as it reads
      } finally {
        reader.cancel().catch(() => {});
      }
    }
  } else {
    const dict = objDict(objs, num);
    const out = dict instanceof Map ? await streamDecoded(objs, dict, data) : null;
    if (!out?.data || out.dct) return null;
    counter.feed(out.data);
  }
  counter.end();
  return counter;
}

// A function giving the operators a page (by object number) has pdf.js
// read (or its bytes by BYTES_PER_OP, where that is more), more than
// MAX_PAGE_OPS meaning too many: its content streams, each form drawn by
// them (as often as it is drawn, down to FORM_NEST levels), and the normal
// appearance of each annotation on it.
function pageOpsCounter(raw) {
  const memo = new Map(); // form object number -> operators it draws
  const onPath = new Set();
  const cap = MAX_PAGE_OPS;
  // Operators drawn by streams `nums` read with `resources`.
  const drawn = async (objs, nums, resources, level) => {
    let total = 0;
    const dos = new Map();
    for (const num of nums) {
      const c = await streamOps(raw, num, cap - total);
      if (!c) continue;
      total += Math.max(c.ops, Math.floor(c.bytes / BYTES_PER_OP));
      if (total > cap) return total;
      for (const [k, v] of c.dos) dos.set(k, (dos.get(k) || 0) + v);
    }
    if (!dos.size || level > FORM_NEST) return total;
    const xobjs = entry(objs, resources, 'XObject', RES_MAX);
    if (!(xobjs instanceof Map)) return total;
    for (const [name, times] of dos) {
      const t = await form(objs, xobjs.get(name)?.ref, resources, level + 1);
      total += times * t;
      if (total > cap) return total;
    }
    return total;
  };
  // An annotation appearance (`ap`) need not say it is a form.
  const form = async (objs, num, resources, level, ap = false) => {
    if (num == null || onPath.has(num)) return 0;
    if (memo.has(num)) return memo.get(num);
    const dict = objDict(objs, num, RES_MAX);
    if (!(dict instanceof Map) || dict.stream == null || (!ap && !isForm(objs, dict))) return 0;
    onPath.add(num);
    const own = entry(objs, dict, 'Resources', RES_MAX);
    const t = await drawn(objs, [num], own instanceof Map ? own : resources, level);
    onPath.delete(num);
    memo.set(num, t);
    return t;
  };
  // The content streams of a page, in order. A list of more than RES_MAX, in
  // the page or an object of its own, is read from the text.
  const contentsOf = (objs, page, pageNum) => {
    const v = page instanceof Map ? page.get('Contents') : null;
    const list = deref(objs, v, 0, RES_MAX);
    if (Array.isArray(list)) return list.map((x) => x?.ref).filter((x) => x != null);
    if (list instanceof Map) return v.ref != null ? [v.ref] : [];
    const text = v?.ref != null ? objs.get(v.ref)?.body : page === null && closedValue(objs.get(pageNum)?.body ?? '', /\/Contents\s*(\[)/g);
    return text ? [...text.matchAll(/(\d+)\s+\d+\s+R/g)].map((m) => +m[1]) : [];
  };
  return async (pageNum) => {
    const objs = await raw.objs();
    const { page, resources } = pageAndResources(objs, pageNum);
    const nums = contentsOf(objs, page, pageNum);
    if (!(page instanceof Map)) return drawn(objs, nums, resources, 0);
    let total = await drawn(objs, nums, resources, 0);
    const annots = entry(objs, page, 'Annots');
    for (const a of Array.isArray(annots) ? annots : []) {
      if (total > cap) break;
      const n = entry(objs, entry(objs, deref(objs, a), 'AP'), 'N');
      if (!(n instanceof Map)) continue;
      const forms = n.stream != null ? [n.num] : [...n.values()].map((v) => v?.ref);
      for (const f of forms) total += await form(objs, f, resources, 1, true);
    }
    return total;
  };
}

// A Separation colour space whose colorant is /None, or a DeviceN one whose
// colorants are all /None, never paints: viewers such as Acrobat draw
// nothing in it. pdf.js reads such a colour through the alternate space,
// so text shown in it looked printed. An /Indexed space on such a base, and
// an uncoloured /Pattern space over one, paint nothing either; a pattern
// space paints nothing only while an uncoloured tiling pattern is set in
// it (see noInkText), as a coloured pattern or a shading paints its own
// colours whatever the space's base. The base may be given by name, a
// space listed in `spaces`, the /ColorSpace resources the stream draws
// with (see namedSpace).
function paintsNothing(objs, cs, depth = 0, spaces = null) {
  cs = namedSpace(objs, cs, spaces);
  if (!Array.isArray(cs)) return false;
  const name = (v) => {
    const n = nameOf(deref(objs, v));
    return n == null ? null : unescName(n);
  };
  const kind = name(cs[0]);
  if (kind === 'Separation') return name(cs[1]) === 'None';
  if ((kind === 'Indexed' || kind === 'I' || kind === 'Pattern') && depth < 2) return paintsNothing(objs, cs[1], depth + 1, spaces);
  const list = deref(objs, cs[1]);
  return kind === 'DeviceN' && Array.isArray(list) && list.length > 0 && list.every((v) => name(v) === 'None');
}

// Colour space cs with a name that is no device space looked up in
// `spaces`, a /ColorSpace resources dict, as pdf.js does for the base of an
// /Indexed or /Pattern space and for a resource that names another. A few
// steps at most, so names that refer to each other end. null when the name
// is not listed or the steps run out.
const DEVICE_SPACES = new Set(['G', 'DeviceGray', 'RGB', 'DeviceRGB', 'DeviceRGBA', 'CMYK', 'DeviceCMYK', 'Pattern']);
function namedSpace(objs, cs, spaces) {
  for (let step = 0; step < 8; step++) {
    cs = deref(objs, cs, 0, RES_MAX);
    const n = nameOf(cs);
    if (n == null || DEVICE_SPACES.has(n)) return cs;
    if (!(spaces instanceof Map)) return null;
    cs = spaces.get(n);
  }
  return null;
}

// Whether a viewer draws widget a from its value when the form has
// /NeedAppearances true (see noInkText): a text field that is not a
// password field, a list or combo box, a check box or a radio button.
// /FT and /Ff are inherited from the field's parents. An /Ff that is not
// a whole number 0 or more counts as no flags, as pdf.js reads it.
function redrawnField(objs, a) {
  const inherited = (key) => {
    let node = a;
    for (let up = 0; node instanceof Map && up < 32; up++) {
      const v = entry(objs, node, key, RES_MAX);
      if (v !== undefined) return v;
      node = entry(objs, node, 'Parent', RES_MAX);
    }
    return undefined;
  };
  const ft = nameOf(inherited('FT'));
  const ff = inherited('Ff');
  const flags = Number.isInteger(ff) && ff >= 0 ? ff : 0;
  if (ft === 'Tx') return !(flags & 0x2000); // Password
  if (ft === 'Btn') return !(flags & 0x10000); // Pushbutton
  return ft === 'Ch';
}

// Per text-showing operator of page `pageNum` (Tj, TJ, ' and ", in its
// content and the forms it draws, in the order pdf.js reads them): [fill,
// outline], each true when that colour paints nothing (paintsNothing), as
// `shows`; and per fill (f, F, f*, B, B*, b and b*), whether its colour
// does, as `fills`. With `annotNum`, those of that annotation's normal appearance instead
// (the one its /AS names, if it has several), with its own resources.
// null when nothing on the page is shown or filled in such a colour, the file names
// no such colour space, or the page can't be read.
async function noInkText(raw, pageNum, annotNum = null) {
  const objs = await raw.objs();
  raw.noInk ??= [...objs.values()].some((o) => /Separation|DeviceN|#/.test(o.body) && /None|#/.test(o.body));
  if (!raw.noInk) return null;
  const { page, resources } = pageAndResources(objs, pageNum);
  if (!(page instanceof Map)) return null;
  const marks = [];
  const fills = [];
  const onPath = new Set();
  let ops = 0;
  const KEEP = /^(?:Tj|TJ|'|"|q|Q|Do|cs|CS|scn|SCN|g|G|rg|RG|k|K|[fFbB]\*?)$/;
  // Streams `nums` read with resources `res`, from colours [fill, stroke,
  // fillPat, strokePat]: fillPat and strokePat are true while the colour
  // space is a pattern space over one that paints nothing, whose colour
  // then paints nothing only with an uncoloured tiling pattern set (scn).
  // false when one can't be read.
  const read = async (nums, res, [fill, stroke, fillPat, strokePat], level) => {
    const seen = [];
    for (const num of nums) {
      const c = await streamOps(raw, num, MAX_PAGE_OPS - ops, (op, name) => KEEP.test(op) && seen.push([op, name]));
      if (!c || (ops += c.ops) > MAX_PAGE_OPS) return false;
    }
    const spaces = entry(objs, res, 'ColorSpace', RES_MAX);
    const xobjs = entry(objs, res, 'XObject', RES_MAX);
    const patterns = entry(objs, res, 'Pattern', RES_MAX);
    // A device space's name (/DeviceGray, /G, /Pattern, ...) set by cs or
    // CS is that space, whatever /ColorSpace lists under it: the resources
    // can't redefine it, and pdf.js reads such a name before looking there.
    const listed = (n) => n != null && !DEVICE_SPACES.has(n) && spaces instanceof Map;
    const none = (n) => listed(n) && paintsNothing(objs, spaces.get(n), 0, spaces);
    const patternSpace = (n) => {
      const cs = listed(n) ? namedSpace(objs, spaces.get(n), spaces) : null;
      return Array.isArray(cs) && nameOf(deref(objs, cs[0])) === 'Pattern';
    };
    const uncoloured = (n) => {
      const d = n != null && patterns instanceof Map ? entry(objs, patterns, n, RES_MAX) : null;
      return d instanceof Map && entry(objs, d, 'PatternType', RES_MAX) === 1 && entry(objs, d, 'PaintType', RES_MAX) === 2;
    };
    const stack = [];
    for (const [op, name] of seen) {
      if (op === 'q') stack.push([fill, stroke, fillPat, strokePat]);
      else if (op === 'Q') [fill, stroke, fillPat, strokePat] = stack.pop() ?? [fill, stroke, fillPat, strokePat];
      else if (op === 'cs') (fill = none(name)), (fillPat = fill && patternSpace(name)), (fill &&= !fillPat);
      else if (op === 'CS') (stroke = none(name)), (strokePat = stroke && patternSpace(name)), (stroke &&= !strokePat);
      else if (op === 'scn') fillPat && (fill = uncoloured(name));
      else if (op === 'SCN') strokePat && (stroke = uncoloured(name));
      else if (op === 'g' || op === 'rg' || op === 'k') (fill = false), (fillPat = false);
      else if (op === 'G' || op === 'RG' || op === 'K') (stroke = false), (strokePat = false);
      else if (/^[fFbB]/.test(op)) fills.push(fill);
      else if (op !== 'Do') marks.push([fill, stroke]);
      else {
        const num = xobjs instanceof Map ? xobjs.get(name)?.ref : null;
        const d = num == null || onPath.has(num) || level >= FORM_NEST ? null : objDict(objs, num, RES_MAX);
        if (!(d instanceof Map) || d.stream == null || !isForm(objs, d)) continue;
        onPath.add(num);
        const own = entry(objs, d, 'Resources', RES_MAX);
        const ok = await read([num], own instanceof Map ? own : res, [fill, stroke, fillPat, strokePat], level + 1);
        onPath.delete(num);
        if (!ok) return false;
      }
    }
    return true;
  };
  if (annotNum != null) {
    const a = objDict(objs, annotNum, RES_MAX);
    // With /NeedAppearances true, pdf.js (and Acrobat) draw a form field
    // from its value, /DA and /MK, not from the appearance stored for it:
    // the colours of that appearance say nothing about what is drawn.
    // pdf.js does so only for text fields (not password fields), list and
    // combo boxes, check boxes and radio buttons; a push button, a
    // signature field or a widget that is no field is drawn from its
    // stored appearance all the same.
    if (nameOf(entry(objs, a, 'Subtype', RES_MAX)) === 'Widget') {
      raw.needAppearances ??= entry(objs, entry(objs, rootCatalog(raw.src(), objs), 'AcroForm', RES_MAX), 'NeedAppearances', RES_MAX) === 'true';
      if (raw.needAppearances && redrawnField(objs, a)) return null;
    }
    const ap = entry(objs, a, 'AP', RES_MAX);
    let n = ap instanceof Map ? ap.get('N') : null;
    const states = deref(objs, n, 0, RES_MAX);
    if (states instanceof Map && states.stream == null) n = states.get(nameOf(entry(objs, a, 'AS', RES_MAX)));
    const num = n?.ref;
    const d = num == null ? null : objDict(objs, num, RES_MAX);
    if (!(d instanceof Map) || d.stream == null) return null;
    const own = entry(objs, d, 'Resources', RES_MAX);
    onPath.add(num);
    if (!(await read([num], own instanceof Map ? own : null, [false, false], 0))) return null;
  } else {
    const contents = page.get('Contents');
    const list = Array.isArray(contents) ? contents : Array.isArray(deref(objs, contents)) ? deref(objs, contents) : [contents];
    const nums = list.map((v) => v?.ref).filter((v) => v != null);
    if (!(await read(nums, resources, [false, false], 0))) return null;
  }
  return marks.some(([f, s]) => f || s) || fills.some(Boolean) ? { shows: marks, fills } : null;
}

// Text page p shows in a colour that paints nothing (or in an uncoloured
// pattern over one) is drawn with no opacity, so Hidden text finds it as
// invisible. Text an annotation's appearance draws so is marked noInk when it paints nothing at all, so a
// form field's value drawn so is hidden text in a form field. Only when the
// operators read from the file line up one for one with those pdf.js gave,
// the page's and each annotation's apart. A box or shape filled so, by the
// page's content or an annotation's appearance, paints nothing either, so
// it covers nothing and is no coloured field background.
async function noInk(p, raw) {
  if (!p.ref) return;
  const at = new Map();
  const blank = new Set();
  const match = (shows = [], fills = [], marks) => {
    if (marks?.shows.length === shows.length) shows.forEach((idx, k) => at.set(idx, marks.shows[k]));
    if (marks?.fills.length === fills.length) fills.forEach((idx, k) => marks.fills[k] && blank.add(idx));
  };
  if (p.shows?.length || p.fills?.length) match(p.shows, p.fills, await noInkText(raw, p.ref.num));
  for (const id of new Set([...(p.annotShows?.keys() || []), ...(p.annotFills?.keys() || [])])) {
    const num = /^(\d+)R/.exec(id);
    if (num) match(p.annotShows.get(id), p.annotFills.get(id), await noInkText(raw, p.ref.num, +num[1]));
  }
  for (const r of [...p.rects, ...p.shapes]) {
    if (blank.has(r.idx)) Object.assign(r, { opaque: false, alpha: 0, masked: false, fillAlpha: 0 });
  }
  for (const run of p.runs) {
    const [fill, stroke] = at.get(run.idx) || [];
    if (!run.annot) {
      // Text in a pattern is judged by the pattern's opacity.
      if (fill) {
        run.alpha = 0;
        if (run.fillPattern) run.fillPattern.alpha = 0;
      }
      if (stroke) {
        run.strokeAlpha = 0;
        if (run.strokePattern) run.strokePattern.alpha = 0;
      }
      continue;
    }
    const mode = run.mode % 8;
    const fills = mode % 2 === 0, strokes = [1, 2, 5, 6].includes(mode);
    if ((fills || strokes) && (fill || !fills) && (stroke || !strokes)) run.noInk = true;
  }
}

// Whether page `pageNum` of `raw` has too many operators for pdf.js to read.
const tooBusy = async (raw, pageNum) => pageNum != null && (await raw.pageOps(pageNum).catch(() => 0)) > MAX_PAGE_OPS;

const BUSY_FIX = 'Open the page in a desktop PDF reader and check it by hand, or ask for a copy of the file with less drawn on this page and check that file.';
const busyTitle = (n) => `Page ${n} has too many drawing instructions to read`;

// ---------------------------------------------------------------- decryption
//
// A file encrypted with the standard security handler opens without a
// password when its user password is empty, and pdf.js then decrypts every
// stream as it reads it. To measure such streams before pdf.js unpacks them
// (see checkUnpackedSizes), they are decrypted here the same way: RC4 or
// AES-128 with a key from MD5 (revisions 2 to 4), or AES-256 (revisions 5
// and 6). AES needs the browser's Web Crypto; where it is missing, such a
// file is not measured.

const PASSWORD_PAD = Uint8Array.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

const concatBytes = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, (o += p.length) - p.length);
  return out;
};
const strBytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

const MD5_S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0);
function md5(data) {
  const n = ((data.length + 8) >> 6) + 1;
  const m = new Uint8Array(n * 64);
  m.set(data);
  m[data.length] = 0x80;
  const bits = data.length * 8;
  const dv = new DataView(m.buffer);
  dv.setUint32(n * 64 - 8, bits >>> 0, true);
  dv.setUint32(n * 64 - 4, Math.floor(bits / 2 ** 32), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const w = new Uint32Array(16);
  for (let off = 0; off < m.length; off += 64) {
    for (let j = 0; j < 16; j++) w[j] = dv.getUint32(off + 4 * j, true);
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) (f = (b & c) | (~b & d)), (g = i);
      else if (i < 32) (f = (d & b) | (~d & c)), (g = (5 * i + 1) & 15);
      else if (i < 48) (f = b ^ c ^ d), (g = (3 * i + 5) & 15);
      else (f = c ^ (b | ~d)), (g = (7 * i) & 15);
      const t = d;
      d = c;
      c = b;
      const x = (a + f + MD5_K[i] + w[g]) | 0;
      const s = MD5_S[(i >> 4) * 4 + (i & 3)];
      b = (b + ((x << s) | (x >>> (32 - s)))) | 0;
      a = t;
    }
    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }
  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  [a0, b0, c0, d0].forEach((v, i) => ov.setUint32(4 * i, v >>> 0, true));
  return out;
}

function rc4(key, data) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = new Uint8Array(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    const t = s[i];
    s[i] = s[j];
    s[j] = t;
    out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

const subtleCrypto = () => globalThis.crypto?.subtle ?? null;

// AES-CBC decrypted with no padding taken off (Web Crypto insists on valid
// padding, so one block that decrypts to a full block of padding is added
// at the end). Whole blocks only, as pdf.js reads them.
async function aesCbcDecrypt(keyBytes, iv, data) {
  const subtle = subtleCrypto();
  const n = data.length - (data.length % 16);
  if (!n) return new Uint8Array(0);
  const key = await subtle.importKey('raw', keyBytes, 'AES-CBC', false, ['encrypt', 'decrypt']);
  const last = data.subarray(n - 16, n);
  const extra = new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv: last }, key, new Uint8Array(16).fill(16))).subarray(0, 16);
  return new Uint8Array(await subtle.decrypt({ name: 'AES-CBC', iv }, key, concatBytes(data.subarray(0, n), extra)));
}

// AES-128-CBC encrypted with no padding (data a whole number of blocks).
async function aesCbcEncrypt(keyBytes, iv, data) {
  const subtle = subtleCrypto();
  const key = await subtle.importKey('raw', keyBytes, 'AES-CBC', false, ['encrypt']);
  return new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv }, key, data)).subarray(0, data.length);
}

const sha = async (name, data) => new Uint8Array(await subtleCrypto().digest(name, data));

// The revision 6 password hash (ISO 32000-2, algorithm 2.B), as pdf.js
// computes it.
async function hashR6(password, salt, udata) {
  let k = await sha('SHA-256', concatBytes(password, salt, udata));
  let e = new Uint8Array([0]);
  for (let i = 0; i < 64 || e[e.length - 1] > i - 32; i++) {
    const one = concatBytes(password, k, udata);
    const k1 = new Uint8Array(one.length * 64);
    for (let j = 0; j < 64; j++) k1.set(one, j * one.length);
    e = await aesCbcEncrypt(k.subarray(0, 16), k.subarray(16, 32), k1);
    let sum = 0;
    for (let j = 0; j < 16; j++) sum += e[j];
    k = await sha(['SHA-256', 'SHA-384', 'SHA-512'][sum % 3], e);
  }
  return k.subarray(0, 32);
}

// A function that decrypts the data of stream object (num, gen) the way
// pdf.js does with an empty user password; null for a file that is not
// encrypted, or whose encryption is not read here. With a password set, the
// data comes out as noise, and pdf.js refuses the file for its password.
async function streamDecrypter(raw) {
  const src = raw.src();
  if (!encrypted(src)) return null;
  const objs = await raw.objs();
  // The last /Encrypt and /ID written: the trailer of the last save.
  const lastValue = (re) => {
    let at = -1;
    for (const m of src.matchAll(re)) at = m.index + m[0].length;
    return at < 0 ? null : deref(objs, parseValue(src, at)?.v);
  };
  const dict = lastValue(/\/Encrypt(?![\w#])/g);
  if (!(dict instanceof Map) || dict.get('Filter') !== '/Standard') return null;
  const str = (v) => (v && typeof v.str === 'string' ? strBytes(v.str) : null);
  const V = entry(objs, dict, 'V'), R = entry(objs, dict, 'R');
  const O = str(entry(objs, dict, 'O')), U = str(entry(objs, dict, 'U'));
  if (!O || !U || ![1, 2, 4, 5].includes(V)) return null;
  // The crypt filter streams use: RC4, AESV2 or AESV3, or none.
  let method = V === 5 ? 'AESV3' : 'V2';
  let cfLength = null;
  if (V >= 4) {
    const stmF = nameOf(entry(objs, dict, 'StmF')) ?? 'Identity';
    if (stmF === 'Identity') return null;
    const cf = entry(objs, entry(objs, dict, 'CF'), stmF);
    method = nameOf(entry(objs, cf, 'CFM')) ?? 'None';
    cfLength = entry(objs, cf, 'Length');
    if (method === 'None') return null;
  }
  if (!['V2', 'AESV2', 'AESV3'].includes(method)) return null;
  if (method !== 'V2' && !subtleCrypto()) return null;
  // Streams that are never encrypted.
  const encryptMetadata = entry(objs, dict, 'EncryptMetadata') !== false;
  const plain = (d) => /\/Type\s*\/XRef\b/.test(d) || (!encryptMetadata && /\/Type\s*\/Metadata\b/.test(d));
  const unpad = (d) => {
    const p = d[d.length - 1];
    return p >= 1 && p <= 16 && d.length >= p ? d.subarray(0, d.length - p) : d;
  };
  const aes = async (key, d) => (d.length < 32 ? new Uint8Array(0) : unpad(await aesCbcDecrypt(key, d.subarray(0, 16), d.subarray(16))));
  if (method === 'AESV3') {
    if (U.length < 48) return null;
    const ue = str(entry(objs, dict, 'UE'));
    if (!ue || ue.length < 32) return null;
    const salt = U.subarray(40, 48);
    const none = new Uint8Array(0);
    const inter = R >= 6 ? await hashR6(none, salt, none) : await sha('SHA-256', concatBytes(none, salt));
    const key = await aesCbcDecrypt(inter, new Uint8Array(16), ue.subarray(0, 32));
    return async (num, gen, d, streamDict) => (plain(streamDict) ? d : aes(key, d));
  }
  // Revisions 2 to 4: the file key from MD5 (algorithm 2).
  let bits = entry(objs, dict, 'Length');
  if (V === 1) bits = 40;
  else if (!Number.isInteger(bits)) bits = V === 4 ? (cfLength < 40 ? cfLength * 8 : cfLength) || 128 : 40;
  if (!(bits >= 40 && bits <= 128 && bits % 8 === 0)) return null;
  const len = R === 2 ? 5 : bits / 8;
  const P = entry(objs, dict, 'P');
  const ids = lastValue(/\/ID(?=\s*\[)/g);
  const id = (Array.isArray(ids) && str(deref(objs, ids[0]))) || new Uint8Array(0);
  const p = new Uint8Array(4);
  new DataView(p.buffer).setInt32(0, Number.isInteger(P) ? P : 0, true);
  let key = md5(concatBytes(PASSWORD_PAD, O.subarray(0, 32), p, id, R >= 4 && !encryptMetadata ? Uint8Array.of(255, 255, 255, 255) : new Uint8Array(0)));
  if (R >= 3) for (let i = 0; i < 50; i++) key = md5(key.subarray(0, len));
  key = key.subarray(0, len);
  const salt = method === 'AESV2' ? strBytes('sAlT') : new Uint8Array(0);
  return async (num, gen, d, streamDict) => {
    if (plain(streamDict)) return d;
    const objKey = md5(concatBytes(key, Uint8Array.of(num & 255, (num >> 8) & 255, (num >> 16) & 255, gen & 255, (gen >> 8) & 255), salt)).subarray(0, Math.min(len + 5, 16));
    return method === 'AESV2' ? aes(objKey, d) : rc4(objKey, d);
  };
}

// The generation number written in front of the object at `at`.
const genAt = (src, at) => +(/^\d+\s+(\d+)\s+obj\b/.exec(src.slice(at, at + 32))?.[1] ?? 0);

// ---------------------------------------------------------------- size limits
//
// The tab reading the file has a few GB of memory at most, and pdf.js
// unpacks a stream whole before reading it. A file built to exhaust that (a
// few kB of Flate data that unpacks to gigabytes, tens of thousands of
// pages in one flat list, millions of characters on one page) is turned
// away with one plain sentence instead of freezing or crashing the tab.

const MAX_PAGES = 10000;
const MAX_PAGE_GLYPHS = 300000;
const MAX_UNPACKED = 256 * 1024 * 1024;
// Data that grows more than PADDED_RATIO times is mostly padding. One stream
// may hold MAX_PADDED of it, and so may all object streams together, which
// stay in memory; the other streams are read one after the other and may hold
// MAX_PADDED_ALL together. A file that is larger may hold PADDED_RATIO times
// its own size: nearly blank scans, the character maps of many hundred fonts
// and the index of a million objects all grow that far.
const PADDED_RATIO = 100;
const MAX_PADDED = 64 * 1024 * 1024;
const MAX_PADDED_ALL = 256 * 1024 * 1024;
const paddedLimit = (src, least) => Math.max(least, PADDED_RATIO * src.length);
const XREF_WEIGHT = 8; // memory a byte of a cross-reference stream takes, next to one of content
// The most each filter can grow its data; ASCIIHex shrinks it.
const GROWTH = { FlateDecode: 1032, LZWDecode: 2560, RunLengthDecode: 64, ASCII85Decode: 4, ASCIIHexDecode: 1 };

const tooLarge = (message) => Object.assign(new Error(message), { plain: true });
const TOO_MUCH = 'too much for blackbar to check. A PDF reader may freeze on it too.';
const unpacksTooFar = (num = null) =>
  tooLarge(`This PDF holds compressed data that unpacks to more than ${MAX_UNPACKED >> 20} MB${num != null ? ` (object ${num})` : ''}, ${TOO_MUCH}`);
const padsTooFar = () =>
  tooLarge(`This PDF holds compressed data that unpacks to more than ${PADDED_RATIO} times the size of the file, ${TOO_MUCH}`);

// How many bytes `data` comes to behind the filters `names`, counted as it
// is unpacked. Data that breaks off counts as far as it goes. Throws past
// MAX_UNPACKED, at any step.
async function unpackedSize(data, names, early) {
  for (const [i, f] of names.entries()) {
    if (f === 'ASCII85Decode' || f === 'ASCIIHexDecode') {
      data = f === 'ASCII85Decode' ? ascii85(data) : asciiHex(data);
      continue;
    }
    const last = i === names.length - 1;
    const out = byteSink(!last);
    if (f === 'LZWDecode') lzwDecode(data, early, out);
    else if (f === 'RunLengthDecode') runLengthDecode(data, out);
    else if (typeof DecompressionStream === 'function') await unpackFlate(data, out);
    if (last) return out.size();
    data = out.done();
  }
  return data.length;
}

// A function telling whether a stream object marked as an image is unpacked
// whole by pdf.js all the same: its own keys make it an object stream, a
// cross-reference stream, a pattern, a shading or a function, or a font names
// it as its character map, encoding, font file or glyph, or a script as its
// text. No picture is named so. Where that can't be told, as when an object
// stream can't be read, the stream is taken for the image it says it is, and
// so is one named as an appearance or the group of a soft mask, where a
// careless writer may put a picture.
const REF = String.raw`\s+(\d+)\s+(\d+)\s+R(?![\w#])`;
const WHOLE_KEYS = new RegExp(`/(?:ToUnicode|Encoding|CIDToGIDMap|FontFile[23]?|JS)${REF}`, 'g');
const GLYPH_KEYS = new RegExp(`/CharProcs(?:\\s*<<([^<>]*)>>|${REF})`, 'g');
// Functions of type 2 and 3 are no streams: the colour space of an ordinary
// image may hold one.
const NO_IMAGE = /\/(?:PatternType|ShadingType)(?![\w#.+-])|\/FunctionType\s+[04](?!\d)|\/W\s*\[/;
const isObjectList = (t) => /\/First\s+\d/.test(t) && /\/N\s+\d/.test(t);
async function imagesInUse(raw, objs) {
  const src = raw.src();
  const texts = (body) => withoutComments(unescName(body));
  const now = new Set(); // "number generation" of the streams named so
  const before = new Set(); // the same, in replaced copies of an object
  const glyphMaps = [];
  const addAll = (t, to) => {
    for (const m of t.matchAll(/(?<![\d.])(\d+)\s+(\d+)\s+R(?![\w#])/g)) to.add(`${+m[1]} ${+m[2]}`);
  };
  const scan = (body, to) => {
    if (!/\/(?:ToUnicode|Encoding|CIDToGIDMap|FontFile|JS|CharProcs)|#/.test(body)) return;
    for (const t of texts(body)) {
      for (const m of t.matchAll(WHOLE_KEYS)) to.add(`${+m[1]} ${+m[2]}`);
      for (const m of t.matchAll(GLYPH_KEYS)) {
        if (m[1] != null) addAll(m[1], to);
        else glyphMaps.push([+m[2], to]);
      }
    }
  };
  for (const o of objs.values()) {
    scan(o.body, now);
    for (const b of o.older || []) scan(b, before);
  }
  // pdf.js reads an object stream without asking for its /Type.
  const ctx = { src, bytes: raw.bytes, untyped: true };
  const inside = new Map(); // object number -> text, in such object streams
  for (const [num, o] of objs) {
    if (o.stream == null || /\/Type\s*\/ObjStm\b/.test(o.body) || !texts(o.body).some(isObjectList)) continue;
    const list = await lenientObjectStream(ctx, num, { offset: o.stream }).catch((err) => {
      if (err?.plain) throw err;
      return null;
    });
    for (const x of list || []) {
      scan(x.body, now);
      inside.set(x.num, x.body);
    }
  }
  const mapsRead = new Set();
  for (const [num, to] of glyphMaps) {
    const key = `${num} ${to === now}`;
    if (mapsRead.has(key)) continue;
    mapsRead.add(key);
    const o = objs.get(num);
    for (const b of [o?.body, inside.get(num)]) for (const t of b ? texts(b) : []) addAll(t, to);
    for (const b of o?.older || []) for (const t of texts(b)) addAll(t, before);
  }
  return (num, at, dict) => {
    if (texts(dict).some((t) => NO_IMAGE.test(t) || isObjectList(t))) return true;
    const key = `${num} ${genAt(src, at)}`;
    // An earlier save may have used the number for something else.
    return now.has(key) || (before.has(key) && !objs.get(num)?.older);
  };
}

// Throws for a stream pdf.js would unpack whole that comes to more than
// MAX_UNPACKED, and for streams that each grow more than PADDED_RATIO times
// and come to more than one stream or all may hold (see MAX_PADDED). Images
// are left out, as pdf.js reads only as many bytes as their size needs, unless
// something else uses them (see imagesInUse), and so are attached files (see
// attachedFiles), unless a page or form is drawn from them. The smallest
// streams are left out too: a file has thousands, and one can grow to half a
// MB at most.
// Streams lie one after the other in a real file. Where thousands with a
// wrong /Length all run to one far `endstream`, each holds all that follow,
// so the file is turned away past readAllowance.
// In an encrypted file each stream is decrypted first, as pdf.js does. A
// /Filter or /Subtype written as a reference or with `#` escapes is read
// as pdf.js reads it.
async function checkUnpackedSizes(raw) {
  const src = raw.src();
  if (!/\/(?:FlateDecode|Fl|LZWDecode|LZW|RunLengthDecode|RL)\b|#[0-9A-Fa-f]{2}/.test(src)) return;
  const objs = await raw.objs();
  const decrypt = await raw.decrypter();
  if (encrypted(src) && !decrypt) return;
  let contents = null; // object numbers of page content
  const isContent = (num) => {
    if (!contents) {
      contents = new Set();
      const read = new Set(); // lists that many pages share are read once
      for (const o of objs.values()) {
        const v = /\/Contents|#/.test(o.body) ? parseObject(o, RES_MAX)?.v : null;
        const c = v instanceof Map ? v.get('Contents') : null;
        if (read.has(c?.ref)) continue;
        if (c?.ref != null) read.add(c.ref);
        const list = deref(objs, c, 0, RES_MAX);
        for (const x of Array.isArray(list) ? list : [c]) if (x?.ref != null) contents.add(x.ref);
      }
    }
    return contents.has(num);
  };
  let inUse = null; // tells whether an image is used as something else
  const small = Math.max(512, src.length / 10000);
  let padded = 0;
  let allowed = readAllowance(src);
  for (const { num, at } of objs.streams) {
    const s = streamBytes(src, raw.bytes, at, num, true);
    if (!s) continue;
    const all = filterNames(objs, num, s.dict) ?? [];
    const k = all.findIndex((n) => !(n in GROWTH));
    const names = k < 0 ? all : all.slice(0, k);
    const growth = names.reduce((g, n) => g * GROWTH[n], 1);
    if (s.data.length * growth <= MAX_UNPACKED && (growth <= PADDED_RATIO || s.data.length < small)) continue;
    const left = nameIs(objs, s.dict, 'Subtype', 'Image')
      ? !(inUse ??= await imagesInUse(raw, objs))(num, at, s.dict)
      : !isForm(objs, s.dict) && attachedFiles(objs)(num, s.dict);
    if (left && !isContent(num)) continue;
    allowed -= s.data.length;
    if (allowed < 0) throw tooLarge(`This PDF holds many streams that run on into each other, ${TOO_MUCH}`);
    const data = decrypt ? await decrypt(num, genAt(src, at), s.data, s.dict).catch(() => null) : s.data;
    if (!data) continue;
    let size;
    try {
      size = await unpackedSize(data, names, /\/EarlyChange\s+0(?![\d.])/.test(s.dict) ? 0 : 1);
    } catch (err) {
      throw err?.plain ? unpacksTooFar(num) : err;
    }
    if (size <= PADDED_RATIO * s.data.length) continue;
    if (nameIs(objs, s.dict, 'Type', 'XRef')) size *= XREF_WEIGHT;
    padded += size;
    if (size > paddedLimit(src, MAX_PADDED) || padded > paddedLimit(src, MAX_PADDED_ALL)) throw padsTooFar();
  }
}

// A file cut off or damaged at its end: objects come after the last
// pointer to the file's index, so pdf.js read it by searching for its
// objects. Earlier saves can't be told apart from the current one then, and
// whatever came after the cut is gone.
function checkCutOff(raw, out) {
  const src = raw.src();
  const sx = src.lastIndexOf('startxref');
  if (!/(?<![\d.])\d+\s+\d+\s+obj\b/.test(sx < 0 ? src : src.slice(sx))) return;
  out.push({
    check: 'revisions',
    severity: 'warn',
    page: null,
    rect: null,
    title: 'File is cut off or damaged at the end',
    detail: "The end of this file, which lists its parts and closes each save, is missing or damaged, so blackbar found the parts by searching for them. Earlier versions saved in the file couldn't be compared with the current one, and anything after the damage was not checked.",
    fix: DAMAGE_FIX,
  });
}

// pdf.js takes the page count from /Count at the top of the page tree and
// opens only that many pages, while other readers, Chrome's among them,
// walk the tree when /Count is 0. A damaged file whose /Count is too low
// shows pages blackbar never read. The pages the tree of the catalog the
// file opens with holds, read straight from the bytes, are counted, and a
// tree that holds more than pdf.js opened is named. A page object no tree
// lists (left over from an earlier save) is not counted.
async function checkPageCount(raw, numPages, out) {
  const objs = await raw.objs();
  const max = MAX_PAGES + 1;
  const top = entry(objs, rootCatalog(raw.src(), objs), 'Pages', max);
  if (!(top instanceof Map)) return;
  const seen = new Set();
  let held = 0;
  const walk = (node, depth) => {
    const kids = entry(objs, node, 'Kids', max);
    if (!Array.isArray(kids) || depth > 64) return;
    for (const k of kids) {
      if (held > max || k?.ref == null || seen.has(k.ref)) continue;
      seen.add(k.ref);
      const d = deref(objs, k, 0, max);
      if (!(d instanceof Map)) continue;
      const type = nameOf(entry(objs, d, 'Type'));
      if (type === 'Pages' || (type !== 'Page' && d.has('Kids'))) walk(d, depth + 1);
      else held++;
    }
  };
  walk(top, 0);
  if (held <= numPages) return;
  out.push({
    check: 'under-box',
    severity: 'warn',
    page: null,
    rect: null,
    title: 'Pages left out of the page count',
    detail: `This file's page list holds ${plural(held, 'page')}, but it says it has ${numPages}. pdf.js, which blackbar and many browsers use to read PDFs, opens only ${numPages ? `the first ${plural(numPages, 'page')}` : 'none of them'}, so the rest were not checked, in this or any other check. Other PDF readers may show them.`,
    fix: DAMAGE_FIX,
  });
}

// A file made of strings or dictionaries that open again and again inside
// each other is read only up to readAllowance.
async function checkTangled(raw, out) {
  if (!(await raw.objs()).tangled) return;
  out.push({
    check: 'outside',
    severity: 'warn',
    page: null,
    rect: null,
    title: 'Parts of the file were too tangled to read in full',
    detail: 'Thousands of strings or lists in this file never end or lie inside each other, which no ordinary program writes. blackbar stopped reading them after a set amount, so descriptions of pictures and other text, or old page content, may be left that it did not check.',
    fix: DAMAGE_FIX,
  });
}

// ---------------------------------------------------------------- main

// The file's text and its objects read straight from `bytes`, shared by the
// checks that need them and read at most once.
function rawView(bytes) {
  let srcText, objsRead, decrypterRead, opsOf;
  const raw = {
    src: () => (srcText ??= latin1(bytes)),
    objs: () => (objsRead ??= rawObjects(raw.src(), bytes)),
    decrypter: () => (decrypterRead ??= streamDecrypter(raw).catch(() => null)),
    pageOps: (num) => (opsOf ??= pageOpsCounter(raw))(num),
    bytes,
  };
  return raw;
}

// The checks that read the file's objects, for tests.
export const rawChecks = { rawView, checkUnreadableContent, checkDeepForms };

export async function audit(bytes, { pdfjs, onProgress, signal } = {}) {
  if (!pdfjs) throw new Error('audit() needs the pdf.js module as options.pdfjs.');
  // A stopped check (a newer file was opened) ends before its next page.
  const stopIfAsked = () => {
    if (signal?.aborted) throw Object.assign(new Error('The check was stopped.'), { name: 'AbortError', plain: true });
  };
  stopIfAsked();
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!input.length) throw Object.assign(new Error('This file is empty.'), { plain: true });
  setupWorker(pdfjs);

  // The file's text and its objects read straight from the bytes, shared
  // by the checks that need them and read at most once.
  const rawFile = rawView(input);

  let doc;
  try {
    // Before pdf.js unpacks anything.
    await checkUnpackedSizes(rawFile).catch((err) => {
      if (err?.plain) throw err;
    });
    doc = await openDocument(pdfjs, input.slice());
  } catch (err) {
    throw plainError(err);
  }

  try {
    if (doc.numPages > MAX_PAGES) {
      throw tooLarge(`This PDF has ${doc.numPages.toLocaleString('en-US')} pages, more than the ${MAX_PAGES.toLocaleString('en-US')} blackbar checks in one file. Split it into smaller files and check each.`);
    }
    const findings = [];
    const total = doc.numPages + 1;
    let done = 0;
    const tick = () => onProgress?.(++done, total);

    let ocConfig = null;
    try {
      ocConfig = await doc.getOptionalContentConfig();
      await viewUsage(ocConfig, rawFile).catch(() => null);
    } catch {
      ocConfig = null;
    }

    const pages = [];
    // Text per page of the current version (its words joined by spaces),
    // only needed (and only read) when the file has earlier versions to
    // compare against.
    const finalText = async () => {
      const text = [];
      for (let n = 1; n <= doc.numPages; n++) text.push(pages[n - 1]?.tooBusy ? '' : (await pageWords(doc, n)).map((x) => x.w).join(' '));
      return text;
    };
    // Stroke bands kept across all pages, which stay in memory until the
    // checks run.
    const docBands = { left: MAX_DOC_BANDS };

    // Glyph widths over the whole document, for the median used on pages
    // with too little text of their own. Kept per page as plain numbers, as
    // a page's glyphs are dropped once its checks have run.
    const docAdvs = [];
    let docMedianValue = null;
    const docMedian = () => {
      if (docMedianValue == null) {
        const all = [];
        for (const a of docAdvs) for (const v of a) all.push(v);
        docMedianValue = median(all);
      }
      return docMedianValue;
    };
    let anyText = false;

    const by = Object.fromEntries(CHECKS.map(([id]) => [id, []]));
    let widthBoxes = 0;
    // Raw cross-reference sections, read only for a page with text past its
    // right edge (to tell a line too long for the page from a crop).
    let raw;
    const rawIndex = async () => {
      if (raw === undefined) {
        try {
          const ctx = { src: latin1(input), bytes: input, stms: new Map(), lenient: true };
          raw = { ctx, sections: await readSections(ctx.src, input) };
        } catch {
          raw = null;
        }
      }
      return raw;
    };
    // Pages are read and checked one after another, so only a few pages'
    // glyphs are in memory at once: a page is checked once the page after
    // it is read (Hidden text looks at both neighbours), and slimmed down to
    // what the checks on the whole file need once the page after it is
    // checked. A page that needs the median over the whole document for Box
    // widths is kept whole and has that check run once every page is read.
    const widthsOut = [];
    const deferred = [];
    const NEED_DOC = {};
    const checkPage = async (k) => {
      const p = pages[k];
      if (p.glyphs.some((g) => !g.space && g.box[0] >= p.view[2])) p.shownWhole = await shownWhole(await rawIndex(), p).catch(() => null);
      await annotOpacity(p, rawIndex).catch(() => null);
      await annotLayer(p, rawFile, ocConfig).catch(() => null);
      await noInk(p, rawFile).catch(() => null);
      const under = checkUnderBox(p, by['under-box']);
      checkScan(p, by['under-box'], under);
      checkAnnotText(p, by['under-box']);
      checkAnnotCovers(p, by['under-box'], under);
      checkUnapplied(p, by.unapplied);
      checkHidden(p, by.hidden, under, [pages[k - 1], pages[k + 1]].filter(Boolean));
      widthsOut[k] = [];
      try {
        widthBoxes += checkWidths(p, widthsOut[k], pageMedianOf(p, false)).boxes;
      } catch (err) {
        if (err !== NEED_DOC) throw err;
        widthsOut[k] = [];
        deferred.push(k);
      }
    };
    const pageMedianOf = (p, all) => () => {
      const pageAdv = p.glyphs.filter((g) => !g.space && p.runs[g.run].size >= 2).map((g) => g.adv);
      if (pageAdv.length >= 3) return median(pageAdv);
      if (!all) throw NEED_DOC;
      return docMedian();
    };
    const slim = (k) => {
      if (k >= 0 && !deferred.includes(k)) slimPage(pages[k]);
    };
    // A first call with nothing done yet, so the page can say which page is
    // being read from page 1 on, a file of one page included. Not for a file
    // of no pages, and not once a stop was asked for.
    if (doc.numPages > 0) {
      stopIfAsked();
      onProgress?.(0, total);
    }
    for (let n = 1; n <= doc.numPages; n++) {
      stopIfAsked();
      let p;
      try {
        p = await loadPage(pdfjs, doc, n, ocConfig, docBands, rawFile);
      } catch (err) {
        throw plainError(err, `Page ${n} of this PDF could not be read. It may be damaged.`);
      }
      pages.push(p);
      if (p.tooBusy) {
        by['under-box'].push({
          check: 'under-box',
          severity: 'warn',
          page: n,
          rect: null,
          title: busyTitle(n),
          detail: `This page holds more than ${MAX_PAGE_OPS.toLocaleString('en-US')} drawing instructions (lines, curves, fills and the like), where a detailed map or technical drawing holds some hundreds of thousands, or it draws the same long content again and again. pdf.js, which blackbar and many browsers use to read PDFs, can freeze or crash the tab on a page like this, so blackbar skipped what it draws. Its text and boxes were not checked, in this or any other check; its comments and form fields were.`,
          fix: BUSY_FIX,
        });
      }
      docAdvs.push(Float64Array.from(p.glyphs.filter((g) => !g.space && !p.runs[g.run].ocHidden && p.runs[g.run].size >= 2), (g) => g.adv));
      anyText ||= p.runs.some((r) => clean(r.str));
      tick();
      if (n >= 2) {
        await checkPage(n - 2);
        slim(n - 3);
      }
    }
    stopIfAsked();
    if (pages.length) {
      await checkPage(pages.length - 1);
      slim(pages.length - 2);
      slim(pages.length - 1);
    }
    for (const k of deferred) {
      widthBoxes += checkWidths(pages[k], widthsOut[k], pageMedianOf(pages[k], true)).boxes;
      slimPage(pages[k]);
    }
    for (const list of widthsOut) by.widths.push(...list);
    const props = [];
    const info = await checkMetadata(doc, by.metadata, props);
    await checkAttachments(doc, pages, by.attachments);
    await checkOutside(doc, pages, input, by, by.outside, rawFile, props);
    await checkUnlistedFiles(rawFile, by.attachments).catch(() => null);
    const imageCtx = { doc, pages, raw: rawFile, ocConfig, current: new Map(), skipped: new Set(), pairs: 0, pixels: 0, t0: Date.now() };
    let finalTextRead = null;
    const finalTextOnce = () => (finalTextRead ??= finalText());
    const busyNow = new Set(pages.filter((p) => p.tooBusy).map((p) => p.n));
    const revisions = await checkRevisions(pdfjs, input, doc, info, by.revisions, finalTextOnce, imageCtx, busyNow);
    await checkUnusedContent(rawFile, finalTextOnce, by.revisions).catch(() => null);
    await checkThumbnails(pdfjs, pages, rawFile, by.revisions).catch(() => null);
    await checkUnreadableContent(pages, rawFile, by['under-box']).catch(() => null);
    await checkDeepForms(pages, rawFile, by['under-box']).catch(() => null);
    await checkPageCount(rawFile, doc.numPages, by['under-box']).catch(() => null);
    checkCutOff(rawFile, by.revisions);
    await checkTangled(rawFile, by.outside).catch(() => null);
    tick();

    const status = (id) => {
      const list = by[id];
      if (list.some((f) => f.severity === 'leak')) return 'leak';
      if (list.length) return 'warn';
      if (id === 'widths' && widthBoxes === 0) return 'na';
      if ((id === 'under-box' || id === 'hidden') && !anyText) return 'na';
      return 'pass';
    };
    const checks = CHECKS.map(([id, name]) => ({ id, name, status: status(id), count: by[id].length }));
    for (const [id] of CHECKS) findings.push(...by[id]);

    const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return {
      pageCount: doc.numPages,
      pages: pages.map((p) => ({ n: p.n, width: p.width, height: p.height, ...(p.tooBusy && { skipped: true }) })),
      checks,
      findings,
      stats: { ms: Math.round(t1 - t0), revisions, bytes: input.length, revisionImages: imageCtx.pairs },
    };
  } catch (err) {
    throw plainError(err);
  } finally {
    await closeDocument(doc);
  }
}
