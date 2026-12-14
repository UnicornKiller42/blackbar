// blackbar analysis engine. Runs entirely on this device with pdf.js.
//
//   import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
//   const report = await audit(bytes, { pdfjs, onProgress });
//
// See the contract in the README for the Report shape.

import './audit-polyfills.js';
import { walkOperatorList, luminance } from './audit-ops.js';

export const CHECKS = [
  ['under-box', 'Text under boxes'],
  ['unapplied', 'Unapplied redactions'],
  ['revisions', 'Earlier versions'],
  ['hidden', 'Hidden text'],
  ['metadata', 'Metadata'],
  ['attachments', 'Attachments'],
  ['widths', 'Box widths'],
];

const DARK = 0.2;
const LIGHT = 0.95;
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
const round2 = (b) => b && b.map((v) => Math.round(v * 100) / 100);

const median = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const clean = (s) => s.replace(/\s+/g, ' ').trim();
const plural = (n, word, many = word + 's') => `${n} ${n === 1 ? word : many}`;
const colourWord = (lum) => (lum < DARK ? 'black' : lum > 0.9 ? 'white' : 'filled');

// Join glyphs in reading order into text.
function textOf(glyphList) {
  return clean(glyphList.map((g) => g.ch).join(''));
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

function plainError(err) {
  const name = err?.name || '';
  if (name === 'PasswordException') return new Error('This PDF is password-protected. Remove the password and try again.');
  if (name === 'InvalidPDFException') return new Error('This file is not a PDF, or it is too damaged to read.');
  return new Error(`This PDF could not be read${err?.message ? `: ${err.message}` : '.'}`);
}

// ---------------------------------------------------------------- per-page model

async function loadPage(pdfjs, doc, n, ocConfig) {
  const page = await doc.getPage(n);
  const [x0, y0, x1, y1] = page.view;
  const opList = await page.getOperatorList({
    annotationMode: pdfjs.AnnotationMode?.ENABLE ?? 1,
  });
  const model = walkOperatorList(opList, { OPS: pdfjs.OPS, page, ocConfig });
  const annotations = await page.getAnnotations().catch(() => []);
  return { n, page, view: [x0, y0, x1, y1], width: x1 - x0, height: y1 - y0, ...model, annotations };
}

// ---------------------------------------------------------------- check: text under boxes

function checkUnderBox(p, out) {
  const rects = p.rects.filter((r) => r.opaque && !r.ocHidden && !r.annot);
  if (!rects.length) return new Set();
  const covered = new Map(); // rect -> glyphs
  const coveredGlyphs = new Set();
  const textOnTop = new Map(); // rect -> glyphs drawn on top in the same colour

  for (const run of p.runs) {
    if (run.ocHidden || run.annot) continue;
    const candidates = rects.filter((r) => overlaps(r.box, run.box));
    if (!candidates.length) continue;
    for (const gi of run.glyphs) {
      const g = p.glyphs[gi];
      for (const r of candidates) {
        if (coverage(g.box, r.box) <= 0.5) continue;
        if (r.idx > g.idx) {
          if (!covered.has(r)) covered.set(r, []);
          covered.get(r).push(g);
          coveredGlyphs.add(gi);
          break;
        }
        // Drawn on top of a dark box in (nearly) the same dark colour.
        const fills = run.mode % 4 === 0 || run.mode % 4 === 2;
        if (r.lum < DARK && fills && run.alpha > 0 && Math.abs(run.lum - r.lum) < 0.1) {
          if (!textOnTop.has(r)) textOnTop.set(r, []);
          textOnTop.get(r).push(g);
          coveredGlyphs.add(gi);
          break;
        }
      }
    }
  }

  for (const [r, list] of covered) {
    if (list.every((g) => g.space)) continue;
    const recovered = textOf(list);
    const chars = list.filter((g) => !g.space).length;
    out.push({
      check: 'under-box',
      severity: 'leak',
      page: p.n,
      rect: round2(r.box),
      title: `Text under a ${colourWord(r.lum)} box on page ${p.n}`,
      detail: `The box hides ${plural(chars, 'character')}, but the text is still in the file underneath it. Anyone can select it, copy it or search for it.`,
      fix: FIX_REMOVE,
      recovered,
    });
  }
  for (const [r, list] of textOnTop) {
    if (list.every((g) => g.space)) continue;
    out.push({
      check: 'under-box',
      severity: 'leak',
      page: p.n,
      rect: round2(r.box),
      title: `Black text on a black box on page ${p.n}`,
      detail: `The text is printed in the same colour as the box, so it cannot be seen, but it is still in the file. Anyone can select it, copy it or search for it.`,
      fix: FIX_REMOVE,
      recovered: textOf(list),
    });
  }
  return coveredGlyphs;
}

// ---------------------------------------------------------------- check: unapplied redactions

const COVER_TYPES = new Set(['Square', 'Circle', 'Polygon', 'Ink', 'Highlight', 'FreeText', 'Stamp']);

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

function checkUnapplied(p, out) {
  for (const a of p.annotations) {
    if (!a.rect || (a.annotationFlags & 2) !== 0) continue; // hidden annotations cover nothing
    const rect = [Math.min(a.rect[0], a.rect[2]), Math.min(a.rect[1], a.rect[3]), Math.max(a.rect[0], a.rect[2]), Math.max(a.rect[1], a.rect[3])];
    if (a.subtype === 'Redact') {
      const list = glyphsUnder(p, quadBoxes(a));
      const hasText = list.some((g) => !g.space);
      out.push(
        hasText
          ? {
              check: 'unapplied',
              severity: 'leak',
              page: p.n,
              rect: round2(rect),
              title: `Redaction marked but not applied on page ${p.n}`,
              detail: `This area is marked for redaction, but the mark was never applied. The ${plural(list.filter((g) => !g.space).length, 'character')} underneath are still in the file, and many viewers show them.`,
              fix: "Apply the redactions (in Acrobat: Redact > Apply), then save as a new file and check again.",
              recovered: textOf(list),
            }
          : {
              check: 'unapplied',
              severity: 'warn',
              page: p.n,
              rect: round2(rect),
              title: `Redaction mark not applied on page ${p.n}`,
              detail: 'This area is marked for redaction, but the mark was never applied. No text was found under it, but images or drawings there are untouched.',
              fix: "Apply the redactions (in Acrobat: Redact > Apply), then save as a new file and check again.",
            },
      );
      continue;
    }
    if (!COVER_TYPES.has(a.subtype)) continue;
    const col = annotationColour(a);
    const drawnDark = p.rects.some((r) => r.annot === a.id && r.opaque && r.lum < DARK && coverage(rect, r.box) > 0.5);
    const dark = drawnDark || (col && luminance(col) < DARK);
    if (!dark) continue;
    const list = glyphsUnder(p, [rect]);
    if (!list.some((g) => !g.space)) continue;
    const kind = a.subtype === 'Square' ? 'square' : a.subtype === 'Highlight' ? 'highlight' : a.subtype === 'Ink' ? 'ink drawing' : a.subtype.toLowerCase();
    out.push({
      check: 'unapplied',
      severity: 'leak',
      page: p.n,
      rect: round2(rect),
      title: `Black ${kind} annotation over text on page ${p.n}`,
      detail: `An annotation sits on top of the page, but the ${plural(list.filter((g) => !g.space).length, 'character')} underneath are untouched. Anyone can hide or delete the annotation, or copy the text through it.`,
      fix: "Delete the annotation and redact the text with a tool that removes it, such as Acrobat's Redact > Apply, then save as a new file.",
      recovered: textOf(list),
    });
  }
}

// ---------------------------------------------------------------- check: hidden text

function checkHidden(p, out, underGlyphs) {
  const groups = new Map(); // category -> { runs, box }
  const add = (cat, run, glyphList = null) => {
    if (!groups.has(cat)) groups.set(cat, { lines: [], box: null });
    const gr = groups.get(cat);
    const text = glyphList ? textOf(glyphList) : clean(run.str);
    if (!text) return;
    gr.lines.push(text);
    if (overlaps(run.box, p.view)) gr.box = union(gr.box, intersect(run.box, p.view));
  };

  for (const run of p.runs) {
    if (run.annot || !clean(run.str)) continue;
    const visibleGlyphs = run.glyphs.map((i) => p.glyphs[i]).filter((g) => !g.space);
    if (!visibleGlyphs.length) continue;
    if (run.ocHidden) {
      add('layer', run);
      continue;
    }
    const mode = run.mode % 8;
    if (mode === 3 || mode === 7) {
      const [cx, cy] = center(run.box);
      const overImage = p.images.some((im) => contains(im.box, cx, cy));
      add(overImage ? 'ocr' : 'invisible', run);
      continue;
    }
    // Already reported as covered by a box: don't double count here.
    if (run.glyphs.every((i) => underGlyphs.has(i) || p.glyphs[i].space)) continue;
    const fills = mode === 0 || mode === 2 || mode === 4 || mode === 6;
    if (fills && (run.lum > LIGHT || run.alpha === 0)) {
      const [cx, cy] = center(run.box);
      const onColour =
        p.rects.some((r) => r.idx < run.idx && !r.annot && r.lum <= LIGHT && r.opaque && contains(r.box, cx, cy)) ||
        p.images.some((im) => im.idx < run.idx && !im.annot && contains(im.box, cx, cy));
      if (!onColour) {
        add(run.alpha === 0 ? 'invisible' : 'white', run);
        continue;
      }
    }
    if (run.size < 2) {
      add('tiny', run);
      continue;
    }
    const outside = visibleGlyphs.filter((g) => !overlaps(g.box, p.view));
    if (outside.length > visibleGlyphs.length / 2) {
      add('outside', run, run.glyphs.map((i) => p.glyphs[i]).filter((g) => !overlaps(g.box, p.view)));
    }
  }

  const COPY = {
    layer: {
      title: `Text in a hidden layer on page ${p.n}`,
      detail: (n) => `${plural(n, 'line')} of text sit in a layer that is switched off, so it is not shown, but it is still in the file. Anyone can switch the layer on or copy the text.`,
      fix: "Delete the hidden layer, or flatten the file so only visible content is kept (in Acrobat: Remove hidden information), then save as a new file.",
    },
    invisible: {
      title: `Invisible text on page ${p.n}`,
      detail: (n) => `${plural(n, 'line')} of text are set to draw nothing, and there is no scanned image under them. The text is still in the file and can be selected, copied or searched.`,
      fix: "Delete the invisible text, or use Acrobat's Remove hidden information, then save as a new file.",
    },
    white: {
      title: `White text on page ${p.n}`,
      detail: (n) => `${plural(n, 'line')} of text are printed white on a white page, so they cannot be seen, but they are still in the file. Anyone can select, copy or search them.`,
      fix: "Delete the white text, or use Acrobat's Remove hidden information, then save as a new file.",
    },
    tiny: {
      title: `Text too small to read on page ${p.n}`,
      detail: (n) => `${plural(n, 'line')} of text are set smaller than 2 points, which looks like a dot or nothing on the page. The text is still in the file and can be copied or searched.`,
      fix: "Delete the tiny text, or use Acrobat's Remove hidden information, then save as a new file.",
    },
    outside: {
      title: `Text outside the visible page on page ${p.n}`,
      detail: (n) => `${plural(n, 'line')} of text are placed outside the visible area, often after cropping. They are not shown, but they are still in the file and can be copied or searched.`,
      fix: "Remove the cropped-away content, not just the crop (in Acrobat: Remove hidden information, or print to a new PDF), then check again.",
    },
  };

  for (const [cat, gr] of groups) {
    if (!gr.lines.length) continue;
    if (cat === 'ocr') {
      out.push({
        check: 'hidden',
        severity: 'warn',
        page: p.n,
        rect: round2(gr.box),
        title: `Invisible OCR text over a scanned image on page ${p.n}`,
        detail: `This page is a scanned image with ${plural(gr.lines.length, 'line')} of invisible text on top, which scanners add so the page can be searched. That is normal, but the text layer holds every word that was readable when it was scanned, including anything blacked out afterwards.`,
        fix: 'Check the recovered text for anything you redacted. If it is there, redact with a tool that also removes the text layer, or scan the redacted paper again.',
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
      detail: c.detail(gr.lines.length),
      fix: c.fix,
      recovered: gr.lines.join('\n'),
    });
  }
}

// ---------------------------------------------------------------- check: box widths

function checkWidths(p, out, pageMedian) {
  const dark = p.rects.filter((r) => r.opaque && !r.ocHidden && !r.annot && r.lum < DARK);
  // Drop exact duplicates (fill + stroke, or repeated paths).
  const boxes = [];
  for (const r of dark) {
    if (!boxes.some((b) => b.box.every((v, i) => Math.abs(v - r.box[i]) < 0.5))) boxes.push(r);
  }
  let reported = 0;
  let empty = 0;
  for (const r of boxes) {
    const [x0, y0, x1, y1] = r.box;
    const h = y1 - y0;
    const w = x1 - x0;
    // Proper redaction: nothing readable underneath.
    const under = p.glyphs.some((g) => !g.space && coverage(g.box, r.box) > 0.5 && !p.runs[g.run].ocHidden);
    if (under) continue;
    empty++;
    // Text on the same line, of a similar height.
    const lineRuns = p.runs.filter((run) => {
      if (run.ocHidden || run.annot || run.size < 2 || !clean(run.str)) return false;
      const ov = Math.min(run.box[3], y1) - Math.max(run.box[1], y0);
      const rh = run.box[3] - run.box[1];
      return ov > 0.5 * Math.min(rh, h) && h >= 0.5 * rh && h <= 2.5 * rh;
    });
    if (!lineRuns.length) continue;
    const widths = lineRuns.flatMap((run) => run.glyphs.map((i) => p.glyphs[i]).filter((g) => !g.space).map((g) => g.adv));
    const m = widths.length >= 3 ? median(widths) : pageMedian;
    if (!(m > 0) || w < m * 0.5) continue;
    const chars = Math.max(1, Math.round(w / m));
    reported++;
    out.push({
      check: 'widths',
      severity: 'warn',
      page: p.n,
      rect: round2(r.box),
      title: `Box on page ${p.n} fits about ${plural(chars, 'character')}`,
      detail: `The box is ${Math.round(w)} pt wide. In the text around it, that is room for about ${plural(chars, 'character')}, spaces included. Someone who knows the context can use the length to narrow down what was removed.`,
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

async function pageWords(doc, n) {
  const page = await doc.getPage(n);
  const tc = await page.getTextContent();
  const words = [];
  for (const it of tc.items) {
    if (typeof it.str !== 'string') continue;
    for (const w of it.str.split(/\s+/)) if (w) words.push({ w, box: itemBox(it) });
  }
  return words;
}

async function checkRevisions(pdfjs, bytes, doc, info, out, finalWords) {
  let eofs = findEOFs(bytes);
  // Text after the last marker is ignored; the last marker is the current file.
  const last = eofs.length ? eofs[eofs.length - 1] : bytes.length;
  let earlier = eofs.filter((e) => e < last);
  if (info?.IsLinearized && earlier.length) earlier = earlier.slice(1); // the first marker belongs to the linear header
  earlier = earlier.slice(-MAX_REVISIONS);

  let loaded = 0;
  const seen = new Set(); // recovered text already reported (page|text)
  for (let r = 0; r < earlier.length; r++) {
    let old;
    try {
      old = await openDocument(pdfjs, bytes.slice(0, earlier[r]));
    } catch {
      continue;
    }
    loaded++;
    try {
      for (let n = 1; n <= old.numPages; n++) {
        const oldWords = await pageWords(old, n);
        if (!oldWords.length) continue;
        const now = new Map();
        for (const { w } of finalWords[n - 1] || []) now.set(w, (now.get(w) || 0) + 1);
        const removed = [];
        for (const ow of oldWords) {
          const c = now.get(ow.w) || 0;
          if (c > 0) now.set(ow.w, c - 1);
          else removed.push(ow);
        }
        if (!removed.length) continue;
        const recovered = removed.map((x) => x.w).join(' ');
        const key = `${n}|${recovered}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const exists = n <= doc.numPages;
        let box = null;
        for (const x of removed) box = union(box, x.box);
        out.push({
          check: 'revisions',
          severity: 'leak',
          page: exists ? n : null,
          rect: exists ? round2(box) : null,
          title: exists
            ? `Earlier version of page ${n} still has removed text`
            : `Page ${n} was deleted but is still in an earlier version`,
          detail: `The file still contains an earlier saved version, and ${plural(removed.length, 'word')} on ${exists ? 'this page' : 'that page'} are not in the current version. PDF editors often add changes to the end of the file instead of rewriting it, so anyone can cut the file back to the earlier version and read them.`,
          fix: "Save a clean copy: use Save As to a new file (not Save), or Acrobat's Remove hidden information, then check the new file.",
          recovered,
        });
      }
    } finally {
      await closeDocument(old);
    }
  }
  return 1 + loaded;
}

// ---------------------------------------------------------------- check: metadata

const PERSONAL_INFO = ['Author', 'Title', 'Subject', 'Keywords'];
const APP_INFO = ['Creator', 'Producer'];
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
const looksPersonal = (v) => /[\\/](users|home|documents and settings)[\\/]/i.test(v) || /\S+@\S+\.\w+/.test(v) || /\bby\s+[A-Z][a-z]+/.test(v);

function textValue(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(textValue).filter(Boolean).join(', ');
  if (typeof v === 'object') return v.name ?? '';
  return String(v).trim();
}

async function checkMetadata(doc, out) {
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
    if (v) fields.push([k, v]);
  }
  for (const k of APP_INFO) {
    const v = textValue(info[k]);
    if (v && looksPersonal(v)) fields.push([k, v]);
  }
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
    for (const [key, value] of xmp) {
      const label = XMP_FIELDS[String(key).toLowerCase()];
      if (!label) continue;
      const v = textValue(value);
      if (!v) continue;
      const appField = /creatortool|producer/.test(String(key).toLowerCase());
      if (appField && !looksPersonal(v)) continue;
      xf.push([label, v]);
    }
    if (xf.length) {
      out.push({
        check: 'metadata',
        severity: 'warn',
        page: null,
        rect: null,
        title: `XMP metadata names ${xf.map(([k]) => k.replace(/^XMP /, '')).join(', ')}`,
        detail: 'The file carries an XMP metadata block, a second copy of the document properties that many tools forget to clear. It names the people or places below.',
        fix: "Use Acrobat's Remove hidden information (or a tool that strips XMP metadata), then save as a new file.",
        recovered: xf.map(([k, v]) => `${k}: ${v}`).join('\n'),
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
    for (const a of p.annotations) {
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

// ---------------------------------------------------------------- main

export async function audit(bytes, { pdfjs, onProgress } = {}) {
  if (!pdfjs) throw new Error('audit() needs the pdf.js module as options.pdfjs.');
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  setupWorker(pdfjs);

  let doc;
  try {
    doc = await openDocument(pdfjs, input.slice());
  } catch (err) {
    throw plainError(err);
  }

  try {
    const findings = [];
    const total = doc.numPages + 1;
    let done = 0;
    const tick = () => onProgress?.(++done, total);

    let ocConfig = null;
    try {
      ocConfig = await doc.getOptionalContentConfig();
    } catch {
      ocConfig = null;
    }

    const pages = [];
    const finalWords = [];
    for (let n = 1; n <= doc.numPages; n++) {
      let p;
      try {
        p = await loadPage(pdfjs, doc, n, ocConfig);
      } catch (err) {
        throw new Error(`Page ${n} of this PDF could not be read${err?.message ? `: ${err.message}` : '.'}`);
      }
      pages.push(p);
      finalWords.push(await pageWords(doc, n));
      tick();
    }

    const allAdv = pages.flatMap((p) => p.glyphs.filter((g) => !g.space && !p.runs[g.run].ocHidden && p.runs[g.run].size >= 2).map((g) => g.adv));
    const docMedian = median(allAdv);
    const anyText = pages.some((p) => p.runs.some((r) => clean(r.str)));

    const by = Object.fromEntries(CHECKS.map(([id]) => [id, []]));
    let widthBoxes = 0;
    for (const p of pages) {
      const under = checkUnderBox(p, by['under-box']);
      checkUnapplied(p, by.unapplied);
      checkHidden(p, by.hidden, under);
      const pageAdv = p.glyphs.filter((g) => !g.space && p.runs[g.run].size >= 2).map((g) => g.adv);
      const w = checkWidths(p, by.widths, pageAdv.length >= 3 ? median(pageAdv) : docMedian);
      widthBoxes += w.boxes;
    }
    const info = await checkMetadata(doc, by.metadata);
    await checkAttachments(doc, pages, by.attachments);
    const revisions = await checkRevisions(pdfjs, input, doc, info, by.revisions, finalWords);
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
      pages: pages.map((p) => ({ n: p.n, width: p.width, height: p.height })),
      checks,
      findings,
      stats: { ms: Math.round(t1 - t0), revisions, bytes: input.length },
    };
  } finally {
    await closeDocument(doc);
  }
}
