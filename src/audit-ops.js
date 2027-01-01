// Walks a pdf.js operator list and rebuilds what was drawn, in PDF user space:
// every glyph (with its box, colour, render mode and draw order), every filled
// rectangle, and every image. The checks in audit.js work on this model.
//
// pdf.js 6 notes:
// - constructPath args are [paintOp, [pathData], minMax]. pathData is a flat
//   Float32Array of DrawOPS: 0 moveTo x y, 1 lineTo x y, 2 curveTo (6 nums),
//   3 quadraticCurveTo (4 nums), 4 closePath. Coordinates are in the current
//   user space (before the CTM).
// - Colours arrive as setFillRGBColor ["#rrggbb"]; gray and CMYK are
//   converted by the worker before they reach us (numbers are handled too).
// - setTextMatrix gets a single 6-element array; transform gets 6 numbers.
// - showText glyphs carry unicode, width (glyph units) and isSpace; numbers
//   in the glyph array are TJ adjustments.
// - W n arrives as clip (eoClip for W*) with no args, then the path as
//   constructPath with paintOp endPath; minMax is the path's box before the CTM.

export const IDENTITY = [1, 0, 0, 1, 0, 0];

// Apply m1, then m2.
export function mul(m1, m2) {
  return [
    m1[0] * m2[0] + m1[1] * m2[2],
    m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2],
    m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
    m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}

const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

// Bounding box of a user-space rectangle after the matrix m. Written out by
// hand: it runs once per glyph, so it is the hottest function in the walk.
function bboxOf(m, x0, y0, x1, y1) {
  const ax = m[0] * x0, bx = m[0] * x1, cx = m[2] * y0, dx = m[2] * y1;
  const ay = m[1] * x0, by = m[1] * x1, cy = m[3] * y0, dy = m[3] * y1;
  const xa = Math.min(ax, bx) + Math.min(cx, dx) + m[4];
  const xb = Math.max(ax, bx) + Math.max(cx, dx) + m[4];
  const ya = Math.min(ay, by) + Math.min(cy, dy) + m[5];
  const yb = Math.max(ay, by) + Math.max(cy, dy) + m[5];
  return [xa, ya, xb, yb];
}

export const luminance = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

// Text this light or lighter (luminance) cannot be seen on white paper.
export const LIGHT = 0.95;

// The luminance of the lightest colour a shading (sh) paints, from the IR
// pdf.js keeps for it in page.objs: an axial or radial shading's colour
// stops, sampled from its function across the domain (a blend between two
// stops is never lighter than both), or a mesh's vertex colours. null when
// the colours cannot be read.
function shadingLightest(page, id) {
  return shadingRange(page, id)?.[1] ?? null;
}

// [darkest, lightest] luminance of a shading's colours, read as for
// shadingLightest. null when the colours cannot be read.
function shadingRange(page, id) {
  let ir;
  try {
    ir = typeof id === 'string' && page?.objs?.has(id) ? page.objs.get(id) : null;
  } catch {
    return null;
  }
  if (!Array.isArray(ir)) return null;
  const hex = (h) => (typeof h === 'string' && /^#[0-9a-f]{6}$/i.test(h) ? [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16) / 255) : null);
  let max = -1, min = 2;
  if (ir[0] === 'RadialAxial' && Array.isArray(ir[3]) && ir[3].length) {
    for (const stop of ir[3]) {
      const rgb = hex(stop?.[1]);
      if (!rgb) return null;
      max = Math.max(max, luminance(rgb));
      min = Math.min(min, luminance(rgb));
    }
  } else if (ir[0] === 'Mesh' && ir[3]?.length >= 3) {
    const c = ir[3];
    for (let k = 0; k + 2 < c.length; k += 3) {
      const l = luminance([c[k] / 255, c[k + 1] / 255, c[k + 2] / 255]);
      max = Math.max(max, l);
      min = Math.min(min, l);
    }
  } else return null;
  return max >= 0 ? [min, max] : null;
}

// The luminance of the lightest colour of an axial gradient that paints the
// whole plane (both ends extended, no /BBox of its own), so whatever it
// fills is painted everywhere: a gradient fill of a box, or sh through a
// rectangular clip. null for any other shading, or when its colours cannot
// be read: a radial or mesh gradient, or one not extended, can leave parts
// of the box unpainted.
function gradientLightest(page, id) {
  let ir;
  try {
    ir = typeof id === 'string' && page?.objs?.has(id) ? page.objs.get(id) : null;
  } catch {
    return null;
  }
  if (!Array.isArray(ir) || ir[0] !== 'RadialAxial' || ir[1] !== 'axial' || ir[2] != null) return null;
  // pdf.js adds a "transparent" stop at an end that is not extended.
  return ir[3]?.every((stop) => stop?.[1] !== 'transparent') ? shadingLightest(page, id) : null;
}

// The luminance of the lightest colour a tiling pattern paints, when every
// tile paints all of its cell, so whatever the pattern fills is painted
// everywhere: setFillColorN's args as pdf.js passes them, ['TilingPattern',
// colour, cell operator list, matrix, bbox, xStep, yStep, paintType, ...].
// The cell may only set fill colours and fill paths, and one of its fills
// must be a rectangle over the whole bbox, with steps no larger than the
// bbox, so the tiles leave no gaps. An uncoloured pattern (PaintType 2)
// paints in the colour given with scn. null for anything else: a cell with
// text, images, strokes, transforms or transparency, or with gaps.
function tilingLightest(args, name) {
  if (args?.[0] !== 'TilingPattern') return null;
  const [, colour, list, , bbox, xStep, yStep, paintType] = args;
  const fns = list?.fnArray, all = list?.argsArray;
  if (!fns?.length || !Array.isArray(all) || !bbox || bbox.length !== 4 || ![...bbox, xStep, yStep].every(Number.isFinite)) return null;
  const [bx0, by0, bx1, by1] = [Math.min(bbox[0], bbox[2]), Math.min(bbox[1], bbox[3]), Math.max(bbox[0], bbox[2]), Math.max(bbox[1], bbox[3])];
  if (!(Math.abs(xStep) > 0 && Math.abs(yStep) > 0 && Math.abs(xStep) <= bx1 - bx0 + 0.01 && Math.abs(yStep) <= by1 - by0 + 0.01)) return null;
  const fixed = paintType === 2 ? parseColor([colour]) : null;
  if (paintType === 2 && !fixed) return null;
  let rgb = fixed; // a coloured cell must set its colour before it fills
  let max = -1;
  let whole = false;
  for (let k = 0; k < fns.length; k++) {
    const op = name[fns[k]];
    const a = all[k];
    if (op === 'save' || op === 'restore') continue;
    if (/^setFill(RGB|Gray|CMYK)?Color(N)?$/.test(op)) {
      const c = parseColor(a);
      if (!c) return null;
      if (!fixed) rgb = c;
      continue;
    }
    if (op !== 'constructPath') return null;
    const paintOp = name[a?.[0]];
    if (paintOp === 'endPath') continue;
    if ((paintOp !== 'fill' && paintOp !== 'eoFill') || !rgb) return null;
    max = Math.max(max, luminance(rgb));
    const found = rectsFromPath(Array.isArray(a[1]) ? a[1][0] : a[1], IDENTITY, paintOp === 'eoFill');
    if (!found.mixed && !found.framed && found.some((b) => b[0] <= bx0 + 0.01 && b[1] <= by0 + 0.01 && b[2] >= bx1 - 0.01 && b[3] >= by1 - 0.01)) whole = true;
  }
  return whole && max >= 0 ? max : null;
}

// The luminance of the darkest colour a pattern paints, for text filled or
// outlined with it: setFillColorN's (or setStrokeColorN's) args as pdf.js
// passes them. A gradient's darkest colour stop; an uncoloured tiling
// pattern's own colour; a coloured tile that only sets colours and fills
// paths, its darkest fill. null when that can't be told (a tile that draws
// text, images or strokes, a gradient pdf.js keeps no colours for).
function patternDarkest(args, name, page) {
  if (args?.[0] === 'Shading' && typeof args[1] === 'string') return shadingRange(page, args[1])?.[0] ?? null;
  if (args?.[0] !== 'TilingPattern') return null;
  const [, colour, list, , , , , paintType] = args;
  if (paintType === 2) {
    const c = parseColor([colour]);
    return c ? luminance(c) : null;
  }
  const fns = list?.fnArray, all = list?.argsArray;
  if (!fns?.length || !Array.isArray(all)) return null;
  let rgb = null, min = 2;
  for (let k = 0; k < fns.length; k++) {
    const op = name[fns[k]];
    if (op === 'save' || op === 'restore') continue;
    if (/^setFill(RGB|Gray|CMYK)?Color(N)?$/.test(op)) {
      rgb = parseColor(all[k]);
      if (!rgb) return null;
      continue;
    }
    if (op !== 'constructPath') return null;
    const paintOp = name[all[k]?.[0]];
    if (paintOp === 'endPath') continue;
    if ((paintOp !== 'fill' && paintOp !== 'eoFill') || !rgb) return null;
    min = Math.min(min, luminance(rgb));
  }
  return min <= 1 ? min : null;
}

function parseColor(args) {
  const a = args?.[0];
  if (typeof a === 'string' && /^#[0-9a-f]{6}$/i.test(a)) {
    return [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16) / 255);
  }
  if (args?.length === 1 && typeof a === 'number') return [a, a, a].map((v) => (v > 1 ? v / 255 : v));
  if (args?.length === 3 && args.every((v) => typeof v === 'number')) {
    return args.map((v) => (v > 1 ? v / 255 : v));
  }
  if (args?.length === 4 && args.every((v) => typeof v === 'number')) {
    const [c, m, y, k] = args;
    return [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)];
  }
  return null;
}

const FILL_OPS = new Set(['fill', 'eoFill', 'fillStroke', 'eoFillStroke', 'closeFillStroke', 'closeEOFillStroke']);
const STROKE_OPS = new Set(['stroke', 'closeStroke', 'fillStroke', 'eoFillStroke', 'closeFillStroke', 'closeEOFillStroke']);
const IMAGE_OPS = new Set([
  'paintImageXObject', 'paintInlineImageXObject', 'paintInlineImageXObjectGroup',
  'paintImageXObjectRepeat', 'paintImageMaskXObject', 'paintImageMaskXObjectGroup',
  'paintImageMaskXObjectRepeat', 'paintSolidColorImageMask',
]);

// Split DrawOPS path data into axis-aligned rectangles (in user space after
// the CTM). Subpaths with curves or non-rectangular shapes are skipped.
// A rectangle inside another one of the same path is a hole when the fill is
// even-odd or the two wind in opposite directions: that is a frame (a
// bordered label or box outline), so only its border strips are returned.
// The result's mixed flag is set when other subpaths (curves, polygons) were
// left out: a curved hole may then cut into the rectangles.
function rectsFromPath(data, ctm, evenOdd = false) {
  const out = [];
  const winds = [];
  const slim = []; // rectangles too thin to count as boxes, see stackThin
  out.slim = slim;
  if (!data) return out;
  let pts = [];
  let curved = false;
  let skipped = false; // a subpath that is not a rectangle was left out
  const flush = () => {
    const before = out.length;
    if (!curved && pts.length >= 4 && pts.length <= 6) {
      const tp = pts.map(([x, y]) => apply(ctm, x, y));
      const xs = tp.map((p) => p[0]);
      const ys = tp.map((p) => p[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      const eps = Math.max(0.5, (x1 - x0 + y1 - y0) * 0.002);
      const onCorner = tp.every(
        ([x, y]) => (Math.abs(x - x0) < eps || Math.abs(x - x1) < eps) && (Math.abs(y - y0) < eps || Math.abs(y - y1) < eps),
      );
      if (onCorner && x1 - x0 > 0.5 && y1 - y0 > 0.5) {
        let area = 0;
        for (let k = 0; k < tp.length; k++) {
          const [ax, ay] = tp[k], [bx, by] = tp[(k + 1) % tp.length];
          area += ax * by - bx * ay;
        }
        out.push([x0, y0, x1, y1]);
        winds.push(Math.sign(area));
      } else if (onCorner && (x1 - x0 > 0.5 || y1 - y0 > 0.5) && x1 > x0 && y1 > y0) {
        slim.push([x0, y0, x1, y1]);
      }
    }
    if (out.length === before && (pts.length >= 3 || curved)) skipped = true;
    pts = [];
    curved = false;
  };
  for (let i = 0; i < data.length; ) {
    const op = data[i++];
    if (op === 0) {
      flush();
      pts.push([data[i++], data[i++]]);
    } else if (op === 1) {
      pts.push([data[i++], data[i++]]);
    } else if (op === 2) {
      curved = true;
      i += 6;
    } else if (op === 3) {
      curved = true;
      i += 4;
    } else if (op === 4) {
      // closePath: drop a repeated closing point
      const a = pts[0], b = pts[pts.length - 1];
      if (pts.length > 1 && a && b && Math.abs(a[0] - b[0]) < 1e-3 && Math.abs(a[1] - b[1]) < 1e-3) pts.pop();
    } else {
      break;
    }
  }
  flush();
  out.mixed = skipped && out.length > 0;
  out.winds = winds;
  if (out.length < 2) return out;
  const inside = (b, a) => b !== a && b[0] >= a[0] && b[1] >= a[1] && b[2] <= a[2] && b[3] <= a[3];
  const holes = new Set();
  const frames = new Map(); // outer index -> hole box
  // By left edge, so a path of many cells (a grid, a barcode) stays fast.
  const order = out.map((_, k) => k).sort((p, q) => out[p][0] - out[q][0]);
  order.forEach((i, at) => {
    if (holes.has(i)) return;
    const a = out[i];
    let lo = at;
    while (lo > 0 && out[order[lo - 1]][0] >= a[0]) lo--;
    for (let n = lo; n < order.length && out[order[n]][0] <= a[2]; n++) {
      const k = order[n];
      if (!holes.has(k) && !frames.has(k) && inside(out[k], a) && (evenOdd || winds[k] === -winds[i])) {
        holes.add(k);
        frames.set(i, out[k]);
        break;
      }
    }
  });
  if (!holes.size) return out;
  const result = [];
  out.forEach((a, i) => {
    if (holes.has(i)) return;
    const h = frames.get(i);
    if (!h) return result.push(a);
    const strips = [
      [a[0], a[1], a[2], h[1]],
      [a[0], h[3], a[2], a[3]],
      [a[0], h[1], h[0], h[3]],
      [h[2], h[1], a[2], h[3]],
    ];
    for (const b of strips) if (b[2] - b[0] > 0.5 && b[3] - b[1] > 0.5) result.push(b);
  });
  result.framed = true; // a hairline frame may leave no strips: still not a filled shape
  result.mixed = out.mixed;
  result.raw = out;
  return result;
}

// The area a clip made only of rectangles lets through, as boxes, from the
// rectangles rectsFromPath found (before holes were cut) and their winding:
// even-odd shows a point inside an odd number of them, nonzero one where
// their windings do not cancel. So a page-sized clip with the box of a name
// cut out of it (W* with two rectangles, or W with the inner one drawn the
// other way round) shows everything but that box, and any number of holes
// is handled. null when a subpath is not a rectangle or there are too many.
function clipRegion(raw, evenOdd) {
  if (!raw || raw.length < 2 || raw.length > 16 || raw.mixed || !raw.winds) return null;
  const uniq = (v) => [...new Set(v)].sort((a, b) => a - b);
  const xs = uniq(raw.flatMap((r) => [r[0], r[2]]));
  const ys = uniq(raw.flatMap((r) => [r[1], r[3]]));
  const region = [];
  for (let j = 0; j + 1 < ys.length; j++) {
    const cy = (ys[j] + ys[j + 1]) / 2;
    let start = -1;
    for (let i = 0; i < xs.length; i++) {
      let shown = false;
      if (i + 1 < xs.length) {
        const cx = (xs[i] + xs[i + 1]) / 2;
        let wind = 0, count = 0;
        raw.forEach((r, k) => {
          if (cx > r[0] && cx < r[2] && cy > r[1] && cy < r[3]) { wind += raw.winds[k]; count++; }
        });
        shown = evenOdd ? count % 2 === 1 : wind !== 0;
      }
      if (shown && start < 0) start = i;
      if (!shown && start >= 0) {
        region.push([xs[start], ys[j], xs[i], ys[j + 1]]);
        start = -1;
      }
    }
  }
  return region;
}

// The bands a stroke of the straight segments of DrawOPS path data paints,
// as axis-aligned boxes in user space after the CTM, each with its
// thickness (the band's width across the line) and direction. A segment of
// width w paints a band w wide centred on it; a square cap (2) adds w/2 at an
// open end, a butt (0) or round (1) cap nothing (a round cap is left out, so
// the end of the band is never overstated). A mitre join (0) between two
// perpendicular segments fills the corner square, so each of them gets w/2
// more there: the corners of a stroked rectangle. Curves of a stroke at
// least minBand wide on the page are cut into short lines with flattenPath,
// each with its own band; thinner curves are skipped. A
// segment that runs slanted on the page gives an oriented band instead:
// { box (its bounding box), thick (its true width on the page), quad (its
// four corners as a flat [x0, y0, ... x3, y3] polygon) }, so a thin slanted
// line (a diagram arrow) is as thin as it is drawn and a thick one (a marker
// over rotated or scanned text) is tested against its own outline. Bands
// thinner than minBand are not returned. At most maxBands: when a band past
// that is dropped the result has cut set, and the caller reports it.
// A dash pattern with a gap in it: its band does not hide what is under it.
const isDashed = (arr) => (Array.isArray(arr) || ArrayBuffer.isView(arr)) ? Array.from(arr).some((v) => v > 0) : false;
// Stroke bands thinner than this (in points) cannot hide 80% of any
// readable glyph: rules, underlines and borders are not kept.
const MIN_BAND = 2.5;
// Bands kept per page for the page's own content, about 15 MB at most;
// annotation appearances have a budget of their own (they come after the
// page content and are few), and the whole file one shared by its pages.
export const MAX_PAGE_BANDS = 50000;
export const MAX_ANNOT_BANDS = 5000;
export const MAX_DOC_BANDS = 400000;
// Bands of thin lines kept (see lines in walkOperatorList), for the page's
// own content and its annotations each, and for the whole file.
const MAX_LINES = 20000;
const MAX_DOC_LINES = 200000;

// True when DrawOPS path data has a curve in it (or data it can't walk).
function hasCurve(data) {
  for (let i = 0; i < data.length; ) {
    const op = data[i++];
    if (op === 0 || op === 1) i += 2;
    else if (op === 4) continue;
    else return true;
  }
  return false;
}

function strokeBands(data, ctm, { width, cap, join, closeLast, minBand = 0, maxBands = 50000, miterLimit = 10 }) {
  const out = [];
  if (!data || !(width > 0)) return out;
  // Add band b; true (with cut set, b dropped) when maxBands are kept already.
  const push = (b) => {
    if (out.length >= maxBands) return (out.cut = true);
    out.push(b);
    return false;
  };
  const half = width / 2;
  const k = Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])) || 1;
  const thickOnPage = minBand > 0 && width * k >= minBand;
  // The disc's width on the page: the line width at the CTM's least stretch.
  const T = ctm[0] ** 2 + ctm[1] ** 2 + ctm[2] ** 2 + ctm[3] ** 2;
  const shortest = Math.sqrt(Math.max(0, (T - Math.sqrt(Math.max(0, T * T - 4 * k ** 4))) / 2));
  const discThick = width * shortest;
  // Push a disc of radius half (a 12-gon inside it) at (cx, cy); true when
  // it was dropped because maxBands are kept already.
  const disc = (cx, cy) => {
    if (!(discThick >= minBand)) return false;
    const r = half * Math.cos(Math.PI / 12);
    const quad = [];
    for (let a = 0; a < 12; a++) quad.push(...apply(ctm, cx + r * Math.cos((a * Math.PI) / 6), cy + r * Math.sin((a * Math.PI) / 6)));
    const xs = quad.filter((_, q) => q % 2 === 0), ys = quad.filter((_, q) => q % 2 === 1);
    return push({ box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], thick: discThick * Math.cos(Math.PI / 12), quad });
  };
  const subs = []; // { pts: [[x,y]...] with null for a curve break, closed }
  let cur = null;
  for (let i = 0; i < data.length; ) {
    const op = data[i++];
    if (op === 0) {
      cur = { pts: [[data[i++], data[i++]]], closed: false };
      subs.push(cur);
    } else if (op === 1) {
      const p = [data[i++], data[i++]];
      if (cur) cur.pts.push(p);
      else subs.push((cur = { pts: [p], closed: false }));
    } else if (op === 2 || op === 3) {
      const n = op === 2 ? 6 : 4;
      const end = [data[i + n - 2], data[i + n - 1]];
      const from = cur ? cur.pts[cur.pts.length - 1] : null;
      if (thickOnPage && from) {
        // A thick curve (a marker drawn freehand): cut into short lines
        // that each get a band, as flattenPath cuts it for a fill. Flattened
        // at the page's scale (k), so the pieces are as fine as drawn.
        const piece = flattenPath([0, from[0], from[1], op, ...data.slice(i, i + n)], [k, 0, 0, k, 0, 0]);
        const poly = piece?.[0];
        if (poly) for (let q = 2; q < poly.length; q += 2) cur.pts.push([poly[q] / k, poly[q + 1] / k]);
        else cur.pts.push(end);
        i += n;
        continue;
      }
      i += n;
      // A thin curve: no band, and no join across it.
      if (cur) cur.pts.push(null, end);
      else subs.push((cur = { pts: [end], closed: false }));
    } else if (op === 4) {
      if (cur) {
        cur.closed = true;
        cur = { pts: [cur.pts[0]], closed: false };
        subs.push(cur);
      }
    } else break;
  }
  for (const sub of subs) {
    // s, b and b* close only the last subpath (they are h S, h B, h B*).
    const closed = sub.closed || (closeLast && sub === subs[subs.length - 1]);
    const pts = sub.pts.slice();
    if (closed && pts.length > 1) pts.push(pts[0]);
    const segs = []; // [ax, ay, bx, by] or null at a curve
    for (let k = 0; k + 1 < pts.length; k++) {
      const a = pts[k], b = pts[k + 1];
      if (!a || !b) {
        segs.push(null);
        continue;
      }
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-6) continue; // zero length: no direction
      segs.push([a[0], a[1], b[0], b[1]]);
    }
    const dir = (s) => {
      const l = Math.hypot(s[2] - s[0], s[3] - s[1]);
      return [(s[2] - s[0]) / l, (s[3] - s[1]) / l];
    };
    const square = (s, t) => {
      if (!s || !t) return false;
      const [ux, uy] = dir(s), [vx, vy] = dir(t);
      return Math.abs(ux * vx + uy * vy) < 0.01;
    };
    const n = segs.length;
    for (let k = 0; k < n; k++) {
      const s = segs[k];
      if (!s) continue;
      const prev = k > 0 ? segs[k - 1] : closed ? segs[n - 1] : undefined;
      const next = k < n - 1 ? segs[k + 1] : closed ? segs[0] : undefined;
      // Round caps at open ends, and the join where the line turns: a disc
      // of radius half, which a round join paints and a mitre join (within
      // the mitre limit, M or /ML) paints and more. Fills the wedges between
      // the bands of a freehand line. Bevel joins get none.
      if (prev === undefined && cap === 1 && disc(s[0], s[1])) return out;
      if (next === undefined && cap === 1 && disc(s[2], s[3])) return out;
      if (next && (join === 1 || join === 0)) {
        const [ux, uy] = dir(s), [vx, vy] = dir(next);
        const cos = ux * vx + uy * vy;
        // Turn of more than about a degree; a mitre within its limit:
        // 1 / sin(half the angle between the segments) <= the limit, where
        // that sine is cos(half the turn). Past it the join is a bevel.
        const mitreOk = join === 1 || Math.sqrt((1 + cos) / 2) * Math.max(1, miterLimit) >= 1;
        if (cos < 0.9998 && mitreOk && disc(s[2], s[3])) return out;
      }
      // prev / next undefined: an open end, gets the cap; null: a curve.
      const ext = (adj) => (adj === undefined ? (cap === 2 ? half : 0) : join === 0 && square(s, adj) ? half : 0);
      const e0 = ext(prev), e1 = ext(next);
      const [ux, uy] = dir(s);
      const nx = -uy * half, ny = ux * half;
      const ax = s[0] - ux * e0, ay = s[1] - uy * e0, bx = s[2] + ux * e1, by = s[3] + uy * e1;
      const tp = [
        [ax + nx, ay + ny],
        [bx + nx, by + ny],
        [bx - nx, by - ny],
        [ax - nx, ay - ny],
      ].map(([x, y]) => apply(ctm, x, y));
      const xs = tp.map((p) => p[0]), ys = tp.map((p) => p[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      const eps = Math.max(0.25, (x1 - x0 + y1 - y0) * 0.002);
      const onCorner = tp.every(
        ([x, y]) => (Math.abs(x - x0) < eps || Math.abs(x - x1) < eps) && (Math.abs(y - y0) < eps || Math.abs(y - y1) < eps),
      );
      // The segment itself must run level or upright on the page. A thin
      // slanted line has its band's corners next to its bounding box's
      // corners too, and would pass for a band as thick as that box (the
      // arrows of a diagram). Slanted: an oriented band, measured across.
      const [d0x, d0y] = apply(ctm, s[0], s[1]);
      const [d1x, d1y] = apply(ctm, s[2], s[3]);
      const horizontal = Math.abs(d1x - d0x) >= Math.abs(d1y - d0y);
      const run = horizontal ? Math.abs(d1x - d0x) : Math.abs(d1y - d0y);
      const drift = horizontal ? Math.abs(d1y - d0y) : Math.abs(d1x - d0x);
      // The band's true width on the page, measured across the line.
      const ex = tp[1][0] - tp[0][0], ey = tp[1][1] - tp[0][1];
      const len = Math.hypot(ex, ey);
      if (!(len > 0)) continue;
      const across = Math.abs(ex * (tp[3][1] - tp[0][1]) - ey * (tp[3][0] - tp[0][0])) / len;
      // A level band's box is as thick as the width plus the drift: only a
      // drift small next to the width keeps it level, so a thin line that
      // climbs a few points is not taken for a thick band.
      if (!onCorner || drift > Math.max(0.05, Math.min(0.005 * run, 0.1 * across))) {
        const thick = across;
        if (!(thick >= minBand)) continue;
        if (push({ box: [x0, y0, x1, y1], thick, quad: tp.flat() })) return out;
        continue;
      }
      const thick = horizontal ? y1 - y0 : x1 - x0;
      if (thick < minBand) continue;
      if (push({ box: [x0, y0, x1, y1], thick, horizontal })) return out;
    }
  }
  return out;
}

// Flatten DrawOPS path data into closed polygons in user space after the
// matrix m: one flat [x0, y0, x1, y1, ...] array per subpath, Bézier curves
// cut into short lines. A fill closes every subpath, so these are the areas a
// fill paints. Returns null for a path too large to be worth testing.
export function flattenPath(data, m, maxPoints = 20000) {
  const polys = [];
  if (!data) return polys;
  let cur = null;
  let px = 0, py = 0, sx = 0, sy = 0, count = 0;
  const put = (x, y) => {
    cur.push(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]);
    count++;
  };
  const start = (x, y) => {
    if (cur && cur.length >= 6) polys.push(cur);
    cur = [];
    sx = px = x;
    sy = py = y;
    put(x, y);
  };
  // Pieces per curve: enough that a corner of a box stays within about a
  // tenth of a point of the true curve at the size it is drawn.
  const scale = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
  const pieces = (len) => Math.max(4, Math.min(24, Math.ceil(Math.sqrt(len * scale) * 1.5)));
  for (let i = 0; i < data.length; ) {
    const op = data[i++];
    if (op === 0) {
      start(data[i++], data[i++]);
    } else if (op === 1) {
      if (!cur) start(px, py);
      px = data[i++];
      py = data[i++];
      put(px, py);
    } else if (op === 2 || op === 3) {
      if (!cur) start(px, py);
      let x1, y1, x2, y2, x3, y3;
      if (op === 2) {
        [x1, y1, x2, y2, x3, y3] = [data[i], data[i + 1], data[i + 2], data[i + 3], data[i + 4], data[i + 5]];
        i += 6;
      } else {
        // Raise the quadratic to a cubic.
        const qx = data[i], qy = data[i + 1];
        x3 = data[i + 2];
        y3 = data[i + 3];
        i += 4;
        x1 = px + (2 / 3) * (qx - px);
        y1 = py + (2 / 3) * (qy - py);
        x2 = x3 + (2 / 3) * (qx - x3);
        y2 = y3 + (2 / 3) * (qy - y3);
      }
      const n = pieces(Math.hypot(x1 - px, y1 - py) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2));
      for (let k = 1; k <= n; k++) {
        const t = k / n, u = 1 - t;
        const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
        put(a * px + b * x1 + c * x2 + d * x3, a * py + b * y1 + c * y2 + d * y3);
      }
      px = x3;
      py = y3;
    } else if (op === 4) {
      if (cur && cur.length >= 6) polys.push(cur);
      cur = null;
      px = sx;
      py = sy;
    } else {
      break;
    }
    if (count > maxPoints) return null;
  }
  if (cur && cur.length >= 6) polys.push(cur);
  return polys;
}

// Whether point (x, y) is inside polygons polys (from flattenPath) under the
// fill rule: nonzero winding, or even-odd.
export function insidePolys(polys, evenOdd, x, y) {
  let wind = 0, cross = 0;
  for (const p of polys) {
    const n = p.length;
    for (let k = 0; k < n; k += 2) {
      const ax = p[k], ay = p[k + 1];
      const bx = p[(k + 2) % n], by = p[(k + 3) % n];
      if (ay <= y) {
        if (by > y && (bx - ax) * (y - ay) - (x - ax) * (by - ay) > 0) wind++, cross++;
      } else if (by <= y && (bx - ax) * (y - ay) - (x - ax) * (by - ay) < 0) wind--, cross++;
    }
  }
  return evenOdd ? cross % 2 === 1 : wind !== 0;
}

// Operators by which a Type3 glyph procedure puts ink on the page.
const PAINTS = /^(constructPath|shadingFill|showText|showSpacedText|nextLineShowText|nextLineSetSpacingShowText|paintFormXObjectBegin|paint\w*Image\w*)$/;

// The Type3 glyph procedures (by name) that paint nothing: a path that is
// only ended (n) paints nothing either. null when none is blank.
function blankProcs(procs, opName) {
  if (!procs || typeof procs !== 'object') return null;
  let out = null;
  for (const [key, list] of procs instanceof Map ? procs.entries() : Object.entries(procs)) {
    const fns = list?.fnArray;
    if (!fns) continue;
    let ink = false;
    for (let k = 0; k < fns.length && !ink; k++) {
      const op = opName[fns[k]];
      if (!op) ink = true; // an operator not known here: assume it paints
      else if (op === 'constructPath') ink = opName[list.argsArray?.[k]?.[0]] !== 'endPath';
      else ink = PAINTS.test(op);
    }
    if (!ink) (out ||= new Set()).add(key);
  }
  return out;
}

// The names of a Type3 font's glyph procedures.
function procNames(procs) {
  if (!procs || typeof procs !== 'object') return null;
  return new Set(procs instanceof Map ? procs.keys() : Object.keys(procs));
}

// The Type3 glyph procedures (by name) that start with d0 and set their own
// fill or stroke colour before they paint: their letters show in that colour, not in
// the text colour (a d1 procedure's colour operators are ignored). Each
// maps to the luminance of the darkest colour it paints in: a path in its
// fill colour, its stroke colour or both, as it is painted. null when none.
function ownColourProcs(procs, opName) {
  if (!procs || typeof procs !== 'object') return null;
  let out = null;
  for (const [key, list] of procs instanceof Map ? procs.entries() : Object.entries(procs)) {
    const fns = list?.fnArray;
    if (!fns?.length || opName[fns[0]] !== 'setCharWidth') continue;
    let rgb = null, strokeRgb = null, lum = Infinity;
    for (let k = 1; k < fns.length; k++) {
      const op = opName[fns[k]];
      const paint = op === 'constructPath' ? opName[list.argsArray?.[k]?.[0]] : null;
      // The colours this operator paints in: a stroked path in the stroke
      // colour, a filled one in the fill colour, anything else in the fill.
      let used = null;
      if (paint === 'endPath') used = [];
      else if (paint) {
        used = STROKE_OPS.has(paint) ? [strokeRgb] : [];
        if (FILL_OPS.has(paint) || !STROKE_OPS.has(paint)) used.push(rgb);
      }
      if (/^setFill(RGB|Gray|CMYK)?Color(N)?$/.test(op)) rgb = parseColor(list.argsArray?.[k]);
      else if (/^setStroke(RGB|Gray|CMYK)?Color(N)?$/.test(op)) strokeRgb = parseColor(list.argsArray?.[k]);
      else if (used ? used.length : PAINTS.test(op ?? '')) {
        // Something painted in the text colour, or in a pattern: not proven.
        const colours = used ?? [rgb];
        if (colours.includes(null)) { lum = Infinity; break; }
        lum = Math.min(lum, ...colours.map(luminance));
      }
    }
    if (lum !== Infinity) (out ||= new Map()).set(key, lum);
  }
  return out;
}

// A Type3 font's glyphs are drawn in their own glyph space, which the font
// matrix maps onto text space, so their height is the FontBBox height times
// the matrix's d: 700 units at 0.012 are 8.4 Tf units, where the usual 0.001
// gives 0.7. The matrix alone does not tell it: Cairo and others write
// [1 0 0 1 0 0] with glyphs about one unit tall. Taken only when the matrix
// is not near the usual 0.001 scale and the bbox gives a height (pdf.js
// reads it from the glyphs when FontBBox is all zeros) far from one em:
// { em, ascent, descent } with ascent and descent as parts of em. Else null,
// and the glyphs are taken as one em tall.
function type3Height(f) {
  const fy = f?.fontMatrix?.[3];
  const bb = f?.bbox;
  if (!f?.isType3Font || !Number.isFinite(fy) || fy === 0) return null;
  if (Math.abs(fy) * 1000 >= 0.5 && Math.abs(fy) * 1000 <= 2) return null;
  if (!Array.isArray(bb) || bb.length !== 4 || !bb.every(Number.isFinite)) return null;
  const lo = Math.min(bb[1], bb[3]), hi = Math.max(bb[1], bb[3]);
  const em = (hi - lo) * Math.abs(fy);
  if (!(em > 0) || (em >= 0.5 && em <= 2)) return null;
  return { em, ascent: hi / (hi - lo), descent: lo / (hi - lo) };
}

// A fontChar that is a letter, digit, mark, punctuation or symbol.
const DRAWN = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]/u;

function fontInfo(page, id, cache, opName) {
  if (cache.has(id)) return cache.get(id);
  let info = { fm: 0.001, em: 1, ascent: 0.8, descent: -0.2, vertical: false };
  try {
    if (page.commonObjs.has(id)) {
      const f = page.commonObjs.get(id);
      const fm = f?.fontMatrix?.[0];
      const t3 = type3Height(f);
      info = {
        fm: typeof fm === 'number' && fm !== 0 ? fm : 0.001,
        em: t3?.em ?? 1,
        ascent: t3?.ascent ?? (f?.ascent > 0 && f.ascent < 1.5 ? f.ascent : 0.8),
        descent: t3?.descent ?? (f?.descent < 0 && f.descent > -1 ? f.descent : -0.2),
        vertical: !!f?.vertical,
        // A font matrix that turns glyphs upside down (a Type3 font with a
        // negative d) hangs them below the baseline.
        flipped: Array.isArray(f?.fontMatrix) && f.fontMatrix[3] < 0,
        type3: !!f?.isType3Font,
        blank: f?.isType3Font ? blankProcs(f.charProcOperatorList, opName) : null,
        // The glyph names that have a procedure: a code whose glyph has
        // none draws nothing.
        procs: f?.isType3Font ? procNames(f.charProcOperatorList) : null,
        ownColour: f?.isType3Font ? ownColourProcs(f.charProcOperatorList, opName) : null,
      };
    }
  } catch {
    // keep defaults
  }
  cache.set(id, info);
  return info;
}

/**
 * @returns {{ glyphs, runs, rects, images, shapes, strokes, lines, strokesCut, annotsCut, marked }}
 *   strokesCut / annotsCut: the page's own strokes / its annotation
 *   appearances had more bands than their budget (or the file's), so the rest
 *   were not banded.
 *   glyph: { ch, box:[x0,y0,x1,y1], idx, run, space, adv, gap? }
 *   run:   { idx, str, box, mode, rgb, lum, alpha, strokeRgb, strokeAlpha, fillPattern, strokePattern, blend, isolated, size, ocHidden, annot, annotRect, annotScale, clip, glyphs:[i...] }
 *          (isolated: drawn inside an isolated transparency group, so its
 *           blend mode does not mix it with the page;
 *           clip: bounding box of the active clipping path, or null;
 *           annotRect: in an annotation's appearance, the /Rect it is clipped to;
 *           annotScale: how much that appearance, or the form in it the text is
 *           drawn from, is scaled down on the page, at most 1;
 *           clipPaint: set as a clip (7 Tr) and painted through, { lum, alpha, rgb }:
 *           mode is then 4 and rgb, alpha or fillPattern what was painted;
 *           ownFill: set as fill and clip (4 Tr) and painted through all over)
 *   rect:  { box, idx, rgb, lum, opaque, alpha, masked, blend, ocHidden, annot, shaped, shapeBox, path, clip }
 *          (alpha: fill opacity, 0 for patterns / soft masks;
 *           shaped: filled through a non-rectangular clip that it spans;
 *           shapeBox: then the clip's bounding box, else null;
 *           masked: solid and fully opaque, but drawn under a soft mask;
 *           pattern: filled with a pattern or gradient;
 *           shadeLum: filled with an axial gradient or a tiling pattern
 *           that paints all of the box, the luminance of its lightest
 *           colour, else null; tiled: it is a tiling pattern;
 *           fillAlpha: the fill opacity, 0 under a soft mask;
 *           blend: blend mode name when not Normal, else null;
 *           path: the whole outline, as for shapes, when the same path also
 *           had subpaths that are not rectangles, else null;
 *           clip: bounding box of the active clipping path, or null: box
 *           itself is not cut to it)
 *   image: { box, idx, annot, ocHidden, cover, objId, inline, alpha, smask, ctm, paint, mask }
 *          (cover: a single image placement; objId / inline: where its pixels are;
 *           mask: a single stencil mask's { data, width, height }, data its bits or their objId;
 *           ctm: maps the image's unit square onto the page)
 *   shape: { box, idx, rgb, lum, alpha, pattern, opaque, masked, blend, ocHidden, annot, path, clip }
 *          (bounding box of a fill that is not a rectangle: rounded boxes,
 *           circles, polygons, and gradient fills (sh) of the clip.
 *           shadeLum / fillAlpha: as for rects, for sh through a
 *           rectangular clip.
 *           opaque / masked / blend: as for rects.
 *           path: for a solid fill, { data, ctm, evenOdd, clip }: the
 *           outline (see flattenPath), its fill rule and the clip's box, so
 *           checkUnderBox can test whether it covers a glyph; else null.)
 *   marked: { n, mcid, from, to } per marked-content sequence (BMC or BDC)
 *          of the page's own content, in order: mcid from a BDC dict, or
 *          null; from / to: the operator indexes of its BMC/BDC and EMC.
 *   stroke: { box, bands, idx, rgb, lum, opaque, alpha, blend, ocHidden, annot, curved }
 *          (a stroked path with a solid, undashed colour: bands are the
 *           axis-aligned boxes its straight segments paint, each
 *           { box, thick, horizontal }, or { box, thick, quad, clip } for a
 *           slanted one, at least MIN_BAND thick; box is
 *           their union. opaque: stroke opacity 1, no soft mask, no shaped
 *           clip. See strokeBands. curved: its path has a curve in
 *           it (or data that cannot be walked). stacked: a block of thin lines laid
 *           edge to edge, with one band { box, thick, horizontal, parts,
 *           cells } whose parts are its lines' boxes; idx is its first
 *           line's. See stackThin.)
 *   line: { box, quad, clip, idx, lum, opaque, alpha, ocHidden, annot }
 *          (one straight segment of a solid, undashed line thinner than
 *           MIN_BAND, in any colour; quad and clip as for a slanted band)
 */
// Scripts whose glyphs a TJ shift only moves apart between words. Indic,
// Arabic and other shaped scripts are positioned with shifts inside words.
const GAP_SCRIPT = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}\p{P}]+$/u;

export function walkOperatorList(opList, { OPS, page, ocConfig, docBands = { left: MAX_DOC_BANDS } }) {
  const name = Object.fromEntries(Object.entries(OPS).map(([k, v]) => [v, k]));
  const fonts = new Map();
  const glyphs = [];
  const runs = [];
  // The op index of each text-showing operator outside annotations, as the
  // page's content and forms give them (see noInkText), and those of each
  // annotation's appearance, by annotation id. fills, annotFills: the same
  // for each filled path.
  const shows = [];
  const fills = [];
  const annotShows = new Map();
  const annotFills = new Map();
  const byAnnot = (list, own, idx) => (!annot ? list.push(idx) : own.has(annot) ? own.get(annot).push(idx) : own.set(annot, [idx]));
  const rects = [];
  const images = [];
  const shapes = [];
  const strokes = [];
  const thin = []; // thin dark stroke bands, for stackThin
  const lines = []; // thin stroke bands of any colour, for white text on them
  const linesLeft = { page: MAX_LINES, annot: MAX_LINES };
  docBands.lines ??= MAX_DOC_LINES;
  // Bands of thick strokes kept per page. Each is indexed on its own, so a
  // long scribble costs only the glyphs near it; past this the rest of the
  // page's strokes are not banded and strokesCut says so. docBands is shared
  // by the pages of one file, so a plan set of many dense sheets stays
  // within MAX_DOC_BANDS in all.
  let bandBudget = Math.min(MAX_PAGE_BANDS, Math.max(0, docBands.left));
  let annotBudget = MAX_ANNOT_BANDS;
  let strokesCut = false;
  let annotsCut = false; // an annotation appearance ran out of bands

  const fresh = () => ({
    ctm: IDENTITY,
    formScale: 1, // in an annotation, how much the form being drawn is scaled down (scaleOf)
    rgb: [0, 0, 0],
    fillOk: true, // solid colour (not a pattern / transparent)
    pattern: false, // pattern or gradient fill
    shade: null, // with a gradient fill, its shading's id in page.objs
    tile: null, // with a tiling pattern fill that paints everywhere, its lightest luminance
    patternDark: null, // with a pattern fill, the luminance of its darkest colour, or null if unknown
    alpha: 1,
    smask: false,
    blend: null, // blend mode other than Normal ('multiply', 'screen'...)
    isolated: false, // inside an isolated transparency group: blends with nothing under it
    font: null,
    size: 0,
    cs: 0,
    ws: 0,
    hs: 1,
    leading: 0,
    rise: 0,
    mode: 0,
    clip: null, // bounding box of the clip, user space after the CTM
    clipShaped: false, // the clip is not a plain rectangle (a plus sign, a rounded box...)
    clipPath: null, // the outline of the last path that shaped it, which holds all the clip shows; null if none did
    // Runs of text set as a clip (render modes 4 to 7) by the last text
    // object, while that clip is in force: what is painted next only paints
    // their letters (see paintLetters).
    textClip: null,
    strokeRgb: [0, 0, 0],
    strokeOk: true, // solid stroke colour (not a pattern / transparent)
    strokePattern: false, // pattern or gradient stroke
    strokePatternDark: null, // its darkest colour's luminance, or null if unknown
    strokeAlpha: 1,
    lineWidth: 1,
    lineCap: 0,
    lineJoin: 0,
    miterLimit: 10,
    dashed: false,
  });
  let g = fresh();
  const stack = [];
  const oc = []; // marked-content stack: true if hidden
  // Marked-content sequences of the page's own content streams (not inside
  // a form, an annotation or a mask), numbered in the order their BMC or
  // BDC comes, with the operator span each covers. Text outside the page
  // matches them with the BDC dicts it reads from the raw content streams.
  const marked = [];
  const markOpen = []; // per open sequence: its entry in marked, or null
  let formDepth = 0;
  const markBegin = (i, mcid) => {
    const top = !annot && !formDepth && !inMask;
    const m = top ? { n: marked.length, mcid: Number.isInteger(mcid) ? mcid : null, from: i, to: Infinity } : null;
    if (m) marked.push(m);
    markOpen.push(m);
  };
  const groups = []; // group stack: true for a soft mask's own content
  let inMask = 0; // > 0 while walking a mask definition (never painted)
  let annot = null;
  // The annotation's /Rect, which viewers clip its appearance to (its /BBox
  // mapped onto the page), or null on the page itself.
  let annotRect = null;
  // How much a form is scaled down on the page (at most 1); 1 for one squashed
  // flat, which shows nothing at any size.
  const scaleOf = ([a, b, c, d]) => Math.min(1, Math.hypot(a, b), Math.hypot(c, d)) || 1;
  let pendingClip = false; // clip / eoClip seen, waiting for its path
  const annotStack = [];
  let tm = IDENTITY;
  let tx = 0, ty = 0, lx = 0, ly = 0;
  let textStart = 0; // runs.length at the last BT

  // A paint while text set as a clip is in force (7 Tr, then sh, a fill or
  // an image: gradient or photo lettering) lands only on the letters, so
  // they show in what is painted. The run is then filled text (mode 4, fill
  // and clip): in a solid colour (rgb), or as for a pattern fill, by the
  // darkest colour of a gradient (lum, null when it can't be read, as for
  // an image). An opaque paint replaces what showed before;
  // a see-through one keeps the darker of the two. Text that fills itself
  // and clips (4 Tr) starts out in its own fill colour, and only a paint
  // over all of the line changes it (one over part of it changes only
  // those letters, which is not kept). Returns true when the paint went
  // through text, so it is not kept as a box or a backdrop. parts, when
  // given, are the boxes the paint really lands in inside box (the bands of
  // a stroke, which paints only along its path): letters outside all of
  // them are not painted.
  const paintLetters = (box, lum, alpha, rgb = null, parts = null) => {
    if (!g.textClip || inMask) return false;
    const meets = (b, rb) => b[0] < rb[2] && rb[0] < b[2] && b[1] < rb[3] && rb[1] < b[3];
    const holds = (b, rb) => b[0] <= rb[0] + 0.5 && b[1] <= rb[1] + 0.5 && b[2] >= rb[2] - 0.5 && b[3] >= rb[3] - 0.5;
    for (const r of g.textClip) {
      // Letters that outline themselves (modes 5 and 6) show already.
      const own = r.ownFill || (r.mode % 8 === 4 && !r.clipPaint);
      if (!(r.mode % 8 === 7 || own || r.clipPaint)) continue;
      if (!r.box || (box && !meets(box, r.box))) continue;
      const hit = box && parts ? parts.filter((b) => meets(b, r.box)) : null;
      if (hit && !hit.length) continue;
      if (own && box && !(hit ? hit.some((b) => holds(b, r.box)) : holds(box, r.box))) continue;
      if (own && !r.ownFill) {
        r.ownFill = true;
        r.clipPaint = r.fillPattern ? { lum: r.fillPattern.lum, alpha: r.fillPattern.alpha, rgb: null } : { lum: r.lum, alpha: r.alpha, rgb: r.rgb };
      }
      // Where it painted: letters outside every paint stay invisible. null
      // for a paint with no known box (it is taken to cover them all).
      // Letters that fill themselves show wherever nothing is painted.
      if (!r.ownFill) (r.paintBoxes ||= []).push(...(hit ? hit.map((b) => [...b]) : [box ? [...box] : null]));
      const was = r.clipPaint;
      const replace = !was || (alpha >= 0.99 && lum != null) || (alpha > 0 && (was.lum ?? 0) > (lum ?? 0));
      if (replace) r.clipPaint = { lum, alpha, rgb };
      const p = r.clipPaint;
      r.mode = 4;
      r.rgb = p.rgb || [0, 0, 0];
      r.lum = p.rgb ? p.lum : (p.lum ?? 0);
      r.alpha = p.rgb ? p.alpha : 0;
      r.fillPattern = p.rgb ? null : { lum: p.lum, alpha: p.alpha };
    }
    return true;
  };

  const ocHidden = () => oc.some(Boolean);
  const save = () => stack.push({ ...g });
  const restore = () => {
    if (stack.length) g = stack.pop();
  };

  const moveText = (x, y) => {
    lx += x;
    ly += y;
    tx = lx;
    ty = ly;
  };

  // The clip text is drawn through: text set as a clip (modes 4 to 7) by an
  // earlier text object clips it to those letters until Q, so it shows
  // only inside their boxes, and none of it when it lies outside them all.
  const textClipBox = () => {
    if (!g.textClip || inMask) return g.clip;
    let u = null;
    for (const { box: b } of g.textClip) {
      if (b) u = u ? [Math.min(u[0], b[0]), Math.min(u[1], b[1]), Math.max(u[2], b[2]), Math.max(u[3], b[3])] : b;
    }
    const c = g.clip;
    return !u ? c : c ? [Math.max(c[0], u[0]), Math.max(c[1], u[1]), Math.min(c[2], u[2]), Math.min(c[3], u[3])] : [...u];
  };

  const showGlyphs = (arr, idx) => {
    // A font size of 0 draws nothing, but the text is still in the file:
    // it is kept as a run of size 0, which Hidden text reports as too small.
    byAnnot(shows, annotShows, idx);
    if (!Array.isArray(arr) || !g.font) return;
    const fi = fontInfo(page, g.font, fonts, name);
    const size = g.size;
    const m = mul(tm, g.ctm);
    const run = {
      idx,
      str: '',
      box: null,
      mode: g.mode,
      rgb: g.rgb,
      lum: luminance(g.rgb),
      alpha: g.fillOk ? g.alpha : 0,
      // The outline's colour, for text drawn with a stroke (modes 1, 2, 5, 6):
      // a white halo round black letters. null for a pattern stroke.
      strokeRgb: g.strokeOk ? g.strokeRgb : null,
      strokeAlpha: g.strokeOk && !g.smask ? g.strokeAlpha : 0,
      // Filled or outlined with a pattern or gradient instead (alpha or
      // strokeAlpha is then 0): { lum, alpha }, lum the luminance of its
      // darkest colour, or null when that can't be read.
      fillPattern: g.pattern ? { lum: g.patternDark, alpha: g.alpha } : null,
      strokePattern: g.strokePattern ? { lum: g.strokePatternDark, alpha: g.smask ? 0 : g.strokeAlpha } : null,
      blend: g.blend,
      isolated: g.isolated,
      size: Math.abs(size) * fi.em * Math.hypot(m[2], m[3]),
      xs: fi.vertical ? null : Math.hypot(m[0], m[1]), // device length of one text-space unit along the line
      // The line's height across the baseline on the page. A matrix that
      // slants the letters flat onto their baseline (12 0 12 0 Tm) keeps
      // size at 12 but draws them 0 tall.
      tall: fi.vertical || !Math.hypot(m[0], m[1]) ? null : (Math.abs(size) * fi.em * Math.abs(m[0] * m[3] - m[1] * m[2])) / Math.hypot(m[0], m[1]),
      hs: g.hs, // horizontal scaling (Tz / 100): 0 squashes every glyph to no width
      // text space to the page: a glyph's own box is m over [tx, yLo, tx + tw, yHi].
      // Not in vertical writing, where glyphs stack down the column.
      m: fi.vertical ? null : m,
      ocHidden: ocHidden(),
      annot,
      annotRect,
      annotScale: annot ? g.formScale : undefined,
      clip: textClipBox(),
      clipRects: g.clipRects ?? null,
      glyphs: [],
    };
    const runIndex = runs.length;
    let M = 0;
    // A negative font size, like a flipped font matrix, turns the glyphs a
    // half turn: they hang below the baseline, descenders on top.
    const down = (size < 0) !== !!fi.flipped;
    const yLo = ty + g.rise + (down ? -fi.ascent : fi.descent) * Math.abs(size) * fi.em;
    const yHi = ty + g.rise + (down ? -fi.descent : fi.ascent) * Math.abs(size) * fi.em;
    run.yLo = yLo;
    run.yHi = yHi;
    // Characters joined once at the end: a string grown one character at a
    // time is kept as a chain of pieces, several times its size.
    const chars = [];
    // The same with a space where a TJ shift opens a gap between two
    // glyphs (more than 0.15 em, as pdf.js getTextContent does): pdfTeX and
    // other typesetters space words that way, without space glyphs.
    const words = [];
    // kern: the TJ shift since the last glyph, in em, less any negative
    // character spacing after it (AppKit squeezes letters with negative Tc
    // and adds the room back as TJ shifts).
    let kern = 0;
    let lastSpace = true;
    let lastCh = '';
    for (const gl of arr) {
      if (typeof gl === 'number') {
        // A TJ shift moves the pen back along the line, and in vertical
        // writing down the column (pdf.js: +1 there, -1 across).
        M += ((fi.vertical ? gl : -gl) * size) / 1000;
        kern -= gl / 1000;
        continue;
      }
      if (!gl) continue;
      const spacing = g.cs + (gl.isSpace ? g.ws : 0);
      // In vertical writing the pen steps down by the glyph's vertical
      // advance (pdf.js: -vmetric[0], from /W2 or /DW2, one em by default),
      // not by its width across, and spacing shortens the step (pdf.js and
      // the spec's ty = w1y * Tfs + Tc + Tw).
      const vm = fi.vertical && Array.isArray(gl.vmetric) && gl.vmetric.every(Number.isFinite) ? gl.vmetric : null;
      const adv = fi.vertical
        ? (vm ? -vm[0] : 1000) * size * fi.fm - spacing * Math.sign(size)
        : (gl.width || 0) * size * fi.fm + spacing;
      const x0 = tx + M * g.hs;
      const x1 = x0 + ((gl.width || 0) * size * fi.fm) * g.hs;
      // Vertical writing (Identity-V and other -V encodings): each glyph
      // hangs below the pen, one em tall: the default DW2 position vector
      // [880 -1000], with the glyph's width across, its origin vmetric[1]
      // (half its width by default) left of the pen.
      // Turned a half turn (down), it stands above the pen instead.
      const w = Math.abs((gl.width || 0) * size * fi.fm);
      const vx = vm ? Math.abs(vm[1] * size * fi.fm) : w / 2;
      const vLo = ty - M - (down ? 0 : Math.abs(size));
      const box = fi.vertical
        ? bboxOf(m, tx - vx, vLo, tx - vx + w, vLo + Math.abs(size))
        : bboxOf(m, Math.min(x0, x1), yLo, Math.max(x0, x1), yHi);
      let ch = gl.unicode ?? '';
      // pdf.js marks any one-byte code 32 as a space, and a ToUnicode map
      // can read any glyph as a space, but the glyph may still draw a
      // letter: a Type3 glyph whose procedure paints, or a glyph of a font
      // that is not embedded, whose fontChar is the letter it draws (an
      // embedded font's fontChar is a private-use code, which says
      // nothing). Such a glyph is not a space; read as one, it is shown by
      // the letter drawn, or U+FFFD.
      const ink = fi.type3 ? (fi.blank?.has(gl.operatorListId) || !fi.procs?.has(gl.operatorListId) ? '' : '\uFFFD') : DRAWN.test(gl.fontChar ?? '') ? gl.fontChar : '';
      const space = (!!gl.isSpace || /^\s*$/.test(ch)) && !ink;
      if (ink && /^\s*$/.test(ch)) ch = ink;
      const glyph = { ch, box, idx, run: runIndex, space, adv: Math.abs(box[2] - box[0]), tx: Math.min(x0, x1), tw: Math.abs(x1 - x0) };
      // A Type3 glyph whose procedure paints nothing.
      if (fi.blank?.has(gl.operatorListId)) glyph.blank = true;
      // A Type3 glyph that paints in its own colour: the luminance of it.
      if (fi.ownColour?.has(gl.operatorListId)) glyph.ownLum = fi.ownColour.get(gl.operatorListId);
      // gap: a word break before this glyph that no space glyph shows.
      if (!fi.vertical && kern > 0.15 && !space && !lastSpace && GAP_SCRIPT.test(lastCh) && GAP_SCRIPT.test(ch)) {
        glyph.gap = true;
        (run.gapAt ||= []).push(words.length);
        words.push(' ');
      }
      kern = Math.min(0, spacing) / (Math.abs(size) || 1);
      lastSpace = space;
      lastCh = ch;
      glyphs.push(glyph);
      run.glyphs.push(glyphs.length - 1);
      chars.push(ch);
      words.push(ch);
      run.box = run.box
        ? [Math.min(run.box[0], box[0]), Math.min(run.box[1], box[1]), Math.max(run.box[2], box[2]), Math.max(run.box[3], box[3])]
        : box;
      M += adv;
    }
    run.str = chars.join('');
    run.words = words.length > chars.length ? words.join('') : run.str;
    if (fi.vertical) ty -= M;
    else tx += M * g.hs;
    if (run.glyphs.length) runs.push(run);
  };

  const { fnArray, argsArray } = opList;
  for (let i = 0; i < fnArray.length; i++) {
    const op = name[fnArray[i]];
    const args = argsArray[i];
    switch (op) {
      case 'save':
        save();
        break;
      case 'restore':
        restore();
        break;
      case 'transform':
        g.ctm = mul(args, g.ctm);
        break;
      case 'paintFormXObjectBegin': {
        formDepth++;
        save();
        if (args?.[0]) g.ctm = mul(args[0], g.ctm);
        if (annot) g.formScale &&= scaleOf(g.ctm);
        // The form's /BBox clips everything it draws.
        const bb = args?.[1];
        if (bb && bb.length === 4 && [...bb].every(Number.isFinite)) {
          const b = bboxOf(g.ctm, Math.min(bb[0], bb[2]), Math.min(bb[1], bb[3]), Math.max(bb[0], bb[2]), Math.max(bb[1], bb[3]));
          const c = g.clip;
          g.clip = c ? [Math.max(c[0], b[0]), Math.max(c[1], b[1]), Math.min(c[2], b[2]), Math.min(c[3], b[3])] : b;
          if (g.clipRects) {
            g.clipRects = g.clipRects
              .map((r) => [Math.max(r[0], g.clip[0]), Math.max(r[1], g.clip[1]), Math.min(r[2], g.clip[2]), Math.min(r[3], g.clip[3])])
              .filter((r) => r[0] < r[2] && r[1] < r[3]);
          }
          // A BBox turned by other than a right angle is not its bounding box.
          const [a, bm, cm, d] = g.ctm;
          const eps = 1e-6 * (Math.abs(a) + Math.abs(bm) + Math.abs(cm) + Math.abs(d));
          if (!((Math.abs(bm) <= eps && Math.abs(cm) <= eps) || (Math.abs(a) <= eps && Math.abs(d) <= eps))) g.clipShaped = true;
        }
        break;
      }
      case 'paintFormXObjectEnd':
        if (formDepth > 0) formDepth--;
        restore();
        break;
      case 'beginGroup': {
        // pdf.js inlines an SMask's form before the setGState that uses it,
        // in a group with an smask option. That content defines the mask.
        const isMask = !!args?.[0]?.smask;
        groups.push(isMask);
        if (isMask) inMask++;
        save();
        if (args?.[0]?.isolated) g.isolated = true;
        break;
      }
      case 'endGroup':
        if (groups.pop()) inMask--;
        restore();
        break;
      case 'beginAnnotation': {
        annotStack.push({ g, stack: stack.splice(0), annot, annotRect });
        g = fresh();
        annot = args?.[0] ?? 'annot';
        const ar = args?.[1];
        annotRect = Array.isArray(ar) && ar.length === 4 && ar.every(Number.isFinite)
          ? [Math.min(ar[0], ar[2]), Math.min(ar[1], ar[3]), Math.max(ar[0], ar[2]), Math.max(ar[1], ar[3])]
          : null;
        const t = args?.[2] || IDENTITY;
        const mtx = args?.[3] || IDENTITY;
        g.ctm = mul(mtx, mul(t, IDENTITY));
        // 0 for a /Rect of no size, whose words are clipped away, not tiny.
        g.formScale = Math.hypot(t[0], t[1]) * Math.hypot(t[2], t[3]) && scaleOf(g.ctm);
        break;
      }
      case 'endAnnotation': {
        const s = annotStack.pop();
        if (s) {
          g = s.g;
          stack.splice(0, stack.length, ...s.stack);
          annot = s.annot;
          annotRect = s.annotRect;
        }
        break;
      }
      case 'setGState':
        for (const [k, v] of args?.[0] || []) {
          if (k === 'ca') g.alpha = v;
          else if (k === 'CA') g.strokeAlpha = v;
          else if (k === 'LW') g.lineWidth = v;
          else if (k === 'LC') g.lineCap = v;
          else if (k === 'LJ') g.lineJoin = v;
          else if (k === 'ML') g.miterLimit = v;
          else if (k === 'D') g.dashed = isDashed(v?.[0]);
          // pdf.js passes the canvas name: 'source-over' for /Normal.
          else if (k === 'BM') g.blend = typeof v === 'string' && v !== 'source-over' && v !== 'normal' ? v : null;
          // pdf.js passes false for /SMask /None, true for a real mask.
          else if (k === 'SMask') g.smask = !!v && v !== 'None' && v?.name !== 'None';
          else if (k === 'Font' && Array.isArray(v)) {
            g.font = v[0]?.loadedName ?? g.font;
            g.size = v[1] ?? g.size;
          }
        }
        break;
      case 'setFillRGBColor':
      case 'setFillGray':
      case 'setFillCMYKColor':
      case 'setFillColor': {
        const c = parseColor(args);
        if (c) {
          g.rgb = c;
          g.fillOk = true;
          g.pattern = false;
          g.shade = null;
          g.tile = null;
        }
        break;
      }
      case 'setFillColorN': {
        const c = parseColor(args);
        if (c) {
          g.rgb = c;
          g.fillOk = true;
          g.pattern = false;
          g.shade = null;
          g.tile = null;
        } else {
          g.fillOk = false; // pattern or shading fill
          g.pattern = true;
          g.shade = args?.[0] === 'Shading' && typeof args[1] === 'string' ? args[1] : null;
          g.tile = tilingLightest(args, name);
          g.patternDark = patternDarkest(args, name, page);
        }
        break;
      }
      case 'setStrokeRGBColor':
      case 'setStrokeGray':
      case 'setStrokeCMYKColor':
      case 'setStrokeColor':
      case 'setStrokeColorN': {
        const c = parseColor(args);
        if (c) {
          g.strokeRgb = c;
          g.strokeOk = true;
          g.strokePattern = false;
        } else if (op === 'setStrokeColorN') {
          g.strokeOk = false; // pattern stroke
          g.strokePattern = true;
          g.strokePatternDark = patternDarkest(args, name, page);
        }
        break;
      }
      case 'setStrokeTransparent':
        g.strokeOk = false;
        g.strokePattern = false;
        break;
      case 'setLineWidth':
        g.lineWidth = args?.[0] ?? g.lineWidth;
        break;
      case 'setLineCap':
        g.lineCap = args?.[0] ?? g.lineCap;
        break;
      case 'setLineJoin':
        g.lineJoin = args?.[0] ?? g.lineJoin;
        break;
      case 'setMiterLimit':
        g.miterLimit = args?.[0] ?? g.miterLimit;
        break;
      case 'setDash':
        g.dashed = isDashed(args?.[0]);
        break;
      case 'setFillTransparent':
        g.fillOk = false;
        g.pattern = false;
        g.shade = null;
        g.tile = null;
        break;
      case 'shadingFill':
        if (paintLetters(g.clip || page?.view, shadingRange(page, args?.[0])?.[0] ?? null, g.smask ? 0 : g.alpha)) break;
        // sh paints a gradient over the whole clip, and with no clip over
        // the whole page. Unclipped, it is kept only when all its colours
        // are dark enough for white text on it to show: white text on a
        // near-white gradient is still white text. In an annotation it
        // paints the /Rect, which its appearance is clipped to, and counts
        // unless all its colours are near white.
        const inAnnot = !g.clip && annotRect && !((shadingRange(page, args?.[0])?.[0] ?? 0) > LIGHT) ? annotRect : null;
        if (!inMask && (g.clip || inAnnot || (!annot && page?.view && (shadingLightest(page, args?.[0]) ?? 1) < LIGHT))) {
          shapes.push({
            box: g.clip || inAnnot || [...page.view],
            idx: i,
            rgb: null,
            lum: null,
            alpha: 0,
            pattern: true,
            // Through a rectangular clip, an axial gradient paints the whole
            // clip: the luminance of its lightest colour, see gradientLightest.
            shadeLum: g.clip && !g.clipShaped ? gradientLightest(page, args?.[0]) : null,
            fillAlpha: g.smask ? 0 : g.alpha,
            blend: g.blend,
            ocHidden: ocHidden(),
            annot,
          });
        }
        break;
      case 'beginMarkedContent':
        oc.push(false);
        markBegin(i, null);
        break;
      case 'beginMarkedContentProps': {
        let hidden = false;
        if (args?.[0] === 'OC' && ocConfig && args[1]) {
          try {
            hidden = !ocConfig.isVisible(args[1]);
          } catch {
            hidden = false;
          }
        }
        oc.push(hidden);
        markBegin(i, args?.[0] === 'OC' ? null : args?.[1]);
        break;
      }
      case 'endMarkedContent': {
        oc.pop();
        const m = markOpen.pop();
        if (m) m.to = i;
        break;
      }
      case 'beginText':
        textStart = runs.length;
        tm = IDENTITY;
        tx = ty = lx = ly = 0;
        break;
      case 'endText': {
        // Letters drawn in modes 4 to 7 become the clip at ET, until Q.
        const clipRuns = inMask ? [] : runs.slice(textStart).filter((r) => r.mode % 8 >= 4);
        if (clipRuns.length) g.textClip = clipRuns;
        break;
      }
      case 'setFont':
        g.font = args?.[0];
        g.size = args?.[1] ?? 0;
        break;
      case 'setCharSpacing':
        g.cs = args[0];
        break;
      case 'setWordSpacing':
        g.ws = args[0];
        break;
      case 'setHScale':
        g.hs = args[0] / 100;
        break;
      case 'setLeading':
        g.leading = args[0];
        break;
      case 'setTextRise':
        g.rise = args[0];
        break;
      case 'setTextRenderingMode':
        g.mode = args[0];
        break;
      case 'setTextMatrix': {
        const mt = args?.length === 1 ? args[0] : args;
        tm = Array.from(mt);
        tx = ty = lx = ly = 0;
        break;
      }
      case 'moveText':
        moveText(args[0], args[1]);
        break;
      case 'setLeadingMoveText':
        g.leading = -args[1];
        moveText(args[0], args[1]);
        break;
      case 'nextLine':
        moveText(0, -g.leading);
        break;
      case 'showText':
      case 'showSpacedText':
        if (inMask) break;
        showGlyphs(args?.[0], i);
        break;
      case 'nextLineShowText':
        moveText(0, -g.leading);
        if (!inMask) showGlyphs(args?.[0], i);
        break;
      case 'nextLineSetSpacingShowText':
        g.ws = args[0];
        g.cs = args[1];
        moveText(0, -g.leading);
        if (!inMask) showGlyphs(args?.[2], i);
        break;
      case 'clip':
      case 'eoClip':
        pendingClip = op;
        break;
      case 'constructPath': {
        const paintOp = name[args?.[0]];
        if (!inMask && FILL_OPS.has(paintOp)) byAnnot(fills, annotFills, i);
        // W takes effect after the path is painted: the stroke of a "W S"
        // is not clipped by its own path.
        const clipBefore = g.clip, shapedBefore = g.clipShaped;
        if (pendingClip) {
          const clipOp = pendingClip;
          pendingClip = false;
          const mm = args?.[2];
          if (mm && mm.length === 4 && [...mm].every(Number.isFinite) && mm[0] <= mm[2] && mm[1] <= mm[3]) {
            // Bounding box only: a complex clip is treated as its box.
            const b = bboxOf(g.ctm, mm[0], mm[1], mm[2], mm[3]);
            const c = g.clip;
            g.clip = c ? [Math.max(c[0], b[0]), Math.max(c[1], b[1]), Math.min(c[2], b[2]), Math.min(c[3], b[3])] : b;
            const cd = Array.isArray(args[1]) ? args[1][0] : args[1];
            const cr = rectsFromPath(cd, g.ctm);
            const shaped = cr.length !== 1 || cr[0].some((v, k) => Math.abs(v - b[k]) > 0.5);
            // A rectangle with a round or slanted hole in it is mixed.
            if ((shaped || cr.mixed) && cd) g.clipPath = { data: cd, ctm: g.ctm, evenOdd: clipOp === 'eoClip' };
            if (shaped) g.clipShaped = true;
            // A clip that is only rectangles (no curves or slants): keep the
            // area it shows, so text in the gaps between them, or in a hole
            // cut out of them (W* over nested rectangles, or W with the
            // inner one wound the other way), can be told from text inside.
            const holed = cr.framed || clipOp === 'eoClip';
            const own = cr.length > 1 && !cr.mixed && !holed ? cr : holed ? clipRegion(cr.raw || cr, clipOp === 'eoClip') : null;
            const prev = c ? g.clipRects : null;
            const cut = (list, box) => list.map((r) => [Math.max(r[0], box[0]), Math.max(r[1], box[1]), Math.min(r[2], box[2]), Math.min(r[3], box[3])]).filter((r) => r[0] < r[2] && r[1] < r[3]);
            g.clipRects = own ? cut(own, g.clip) : prev ? cut(prev, g.clip) : null;
          }
        }
        // Through text set as a clip, a fill or stroke paints only the
        // letters: it is no box or line over anything.
        if (g.textClip && !inMask && (FILL_OPS.has(paintOp) || STROKE_OPS.has(paintOp))) {
          const mb = args?.[2];
          const pb = mb && mb.length === 4 && [...mb].every(Number.isFinite) ? bboxOf(g.ctm, mb[0], mb[1], mb[2], mb[3]) : null;
          if (FILL_OPS.has(paintOp)) paintLetters(pb, g.pattern ? g.patternDark : g.fillOk ? luminance(g.rgb) : 1, g.smask || !(g.fillOk || g.pattern) ? 0 : g.alpha, g.fillOk && !g.pattern ? g.rgb : null);
          if (STROKE_OPS.has(paintOp)) {
            const w = (g.lineWidth || 1) * Math.hypot(g.ctm[0], g.ctm[1]);
            const sb = pb && [pb[0] - w, pb[1] - w, pb[2] + w, pb[3] + w];
            // A stroke paints only along its path: the bands of its straight
            // segments (a slanted one by its bounding box). A path with
            // curves, or more segments than are worth it, counts as its box.
            const sd = Array.isArray(args[1]) ? args[1][0] : args[1];
            const curved = !sd || hasCurve(sd);
            let parts = null;
            if (sb && !curved) {
              const bands = strokeBands(sd, g.ctm, {
                width: g.lineWidth || 1,
                cap: 2, // the most a cap can paint
                join: 0,
                closeLast: paintOp.startsWith('close'),
                maxBands: 200,
                miterLimit: g.miterLimit,
              });
              if (bands.length && !bands.cut) parts = bands.map((b) => b.box);
            }
            paintLetters(sb, g.strokePattern ? g.strokePatternDark : g.strokeOk ? luminance(g.strokeRgb) : 1, g.smask || !(g.strokeOk || g.strokePattern) ? 0 : g.strokeAlpha, g.strokeOk && !g.strokePattern ? g.strokeRgb : null, parts);
          }
          break;
        }
        // Inside an annotation's appearance every stroke is kept, with no
        // bands when it cannot hide anything, so the annotation check can
        // tell an appearance that strokes thin from one that strokes nothing.
        if (STROKE_OPS.has(paintOp) && !inMask && (annot || (g.strokeOk && !g.dashed))) {
          const sd = Array.isArray(args[1]) ? args[1][0] : args[1];
          let bands = !g.strokeOk || g.dashed ? [] : strokeBands(sd, g.ctm, {
            width: g.lineWidth,
            cap: g.lineCap,
            join: g.lineJoin,
            closeLast: paintOp.startsWith('close'),
            minBand: MIN_BAND,
            maxBands: annot ? Math.min(annotBudget, Math.max(0, docBands.left)) : bandBudget,
            miterLimit: g.miterLimit,
          });
          // Annotation bands count against the file's budget too.
          if (annot) annotBudget -= bands.length;
          else bandBudget -= bands.length;
          docBands.left -= bands.length;
          if (bands.cut) annot ? (annotsCut = true) : (strokesCut = true);
          // Only what the clip lets through.
          const cl = clipBefore;
          if (cl && bands.length) {
            bands = bands
              .map((b) => {
                const box = [Math.max(b.box[0], cl[0]), Math.max(b.box[1], cl[1]), Math.min(b.box[2], cl[2]), Math.min(b.box[3], cl[3])];
                // An oriented band keeps its width and is tested against the clip.
                if (b.quad) return { ...b, box, clip: cl };
                return { ...b, box, thick: b.horizontal ? box[3] - box[1] : box[2] - box[0] };
              })
              .filter((b) => b.box[2] > b.box[0] && b.box[3] > b.box[1] && b.thick >= MIN_BAND);
          }
          if (bands.length || annot) {
            const box = bands.reduce(
              (u, b) => [Math.min(u[0], b.box[0]), Math.min(u[1], b.box[1]), Math.max(u[2], b.box[2]), Math.max(u[3], b.box[3])],
              bands[0]?.box.slice() ?? [0, 0, 0, 0],
            );
            strokes.push({
              box,
              bands,
              idx: i,
              rgb: g.strokeRgb,
              lum: luminance(g.strokeRgb),
              opaque: g.strokeAlpha >= 0.99 && !g.smask && !shapedBefore,
              alpha: g.smask ? 0 : g.strokeAlpha,
              blend: g.blend,
              ocHidden: ocHidden(),
              annot,
              // A path with a curve in it: not a bar, however thick (Box widths).
              curved: !sd || hasCurve(sd),
            });
          }
          const from = annot ? 'annot' : 'page';
          const room = Math.min(linesLeft[from], docBands.lines);
          if (!bands.length && g.strokeOk && !g.dashed && g.strokeAlpha > 0 && !g.smask && room > 0) {
            const segs = strokeBands(sd, g.ctm, { width: g.lineWidth, cap: g.lineCap, join: g.lineJoin, closeLast: paintOp.startsWith('close'), maxBands: room, miterLimit: g.miterLimit });
            linesLeft[from] -= segs.length;
            docBands.lines -= segs.length;
            for (const { box, quad } of segs) {
              lines.push({ box, quad, clip: cl, idx: i, lum: luminance(g.strokeRgb), opaque: g.strokeAlpha >= 0.99, alpha: g.strokeAlpha, ocHidden: ocHidden(), annot });
            }
          }
          // A thin stroke of the page's own content in a dark, solid,
          // opaque colour: its level and upright bands are kept aside, so
          // many thin lines laid edge to edge (stackThin) count as one block.
          const thinOk = !annot && !bands.length && g.strokeOk && !g.dashed && g.strokeAlpha >= 0.99 && !g.smask && !shapedBefore;
          if (thinOk && thin.length < MAX_THIN_BANDS && luminance(g.strokeRgb) < STACK_DARK && !ocHidden()) {
            for (let b of strokeBands(sd, g.ctm, {
              width: g.lineWidth,
              cap: g.lineCap,
              join: g.lineJoin,
              closeLast: paintOp.startsWith('close'),
              maxBands: MAX_THIN_BANDS - thin.length,
              miterLimit: g.miterLimit,
            })) {
              if (b.quad || !(b.thick > 0) || b.thick >= MIN_BAND) continue;
              if (clipBefore) {
                const box = [Math.max(b.box[0], clipBefore[0]), Math.max(b.box[1], clipBefore[1]), Math.min(b.box[2], clipBefore[2]), Math.min(b.box[3], clipBefore[3])];
                if (!(box[2] > box[0] && box[3] > box[1])) continue;
                b = { ...b, box };
              }
              thin.push({ box: b.box, horizontal: b.horizontal, idx: i, rgb: g.strokeRgb, blend: g.blend });
            }
          }
        }
        if (!FILL_OPS.has(paintOp) || inMask) break;
        const data = Array.isArray(args[1]) ? args[1][0] : args[1];
        const found = rectsFromPath(data, g.ctm, paintOp.startsWith('eo') || paintOp.includes('EO'));
        // A dark, solid, opaque filled rectangle at most half a point thin is
        // kept beside the thin strokes, so a bar stored as many of them laid
        // edge to edge (stackThin) counts as one block.
        if (found.slim?.length && !annot && g.fillOk && !g.pattern && g.alpha >= 0.99 && !g.smask && !shapedBefore && luminance(g.rgb) < STACK_DARK && !ocHidden()) {
          for (let box of found.slim) {
            if (thin.length >= MAX_THIN_BANDS) break;
            const horizontal = box[2] - box[0] >= box[3] - box[1];
            if (clipBefore) box = [Math.max(box[0], clipBefore[0]), Math.max(box[1], clipBefore[1]), Math.min(box[2], clipBefore[2]), Math.min(box[3], clipBefore[3])];
            if (box[2] > box[0] && box[3] > box[1]) thin.push({ box, horizontal, idx: i, rgb: g.rgb, blend: g.blend });
          }
        }
        const mm = args?.[2];
        if (!found.length && !found.framed && mm && mm.length === 4 && [...mm].every(Number.isFinite) && mm[0] < mm[2] && mm[1] < mm[3]) {
          const solid = g.fillOk && !g.pattern;
          const s = {
            box: bboxOf(g.ctm, mm[0], mm[1], mm[2], mm[3]),
            idx: i,
            rgb: g.rgb,
            lum: luminance(g.rgb),
            alpha: g.fillOk && !g.smask ? g.alpha : 0,
            pattern: g.pattern && !g.smask,
            opaque: solid && g.alpha >= 0.99 && !g.smask,
            masked: g.smask && solid && g.alpha >= 0.99,
            blend: g.blend,
            ocHidden: ocHidden(),
            annot,
            clip: g.clip,
            path: null,
          };
          // The outline itself, kept only for a solid fill that could hide
          // text (see checkUnderBox), so it can be tested point by point.
          // Through a shaped clip the painted area is not known: no outline.
          // Kept in annotation appearances too, for checkUnapplied.
          if (solid && g.alpha > 0 && !s.ocHidden && !g.clipShaped && data) {
            s.path = { data, ctm: g.ctm, evenOdd: paintOp.startsWith('eo') || paintOp.includes('EO'), clip: g.clip };
          }
          shapes.push(s);
        }
        // A rectangle filled through a shaped clip it spans paints the clip's
        // shape (Quartz draws icons this way), not a box.
        const cl = g.clipShaped ? g.clip : null;
        const spans = (b) => !!cl && b[0] <= cl[0] + 0.5 && b[1] <= cl[1] + 0.5 && b[2] >= cl[2] - 0.5 && b[3] >= cl[3] - 0.5;
        // Rectangles from a path that also has curved or slanted subpaths
        // (a box with a round hole) keep the whole outline too.
        const mixedPath = found.mixed && g.fillOk && !g.pattern && !g.clipShaped && !annot
          ? { data, ctm: g.ctm, evenOdd: paintOp.startsWith('eo') || paintOp.includes('EO'), clip: g.clip }
          : null;
        for (const box of found) {
          const shaped = spans(box);
          rects.push({
            path: mixedPath,
            box,
            shaped,
            shapeBox: shaped ? cl : null,
            idx: i,
            rgb: g.rgb,
            lum: luminance(g.rgb),
            opaque: g.fillOk && g.alpha >= 0.99 && !g.smask,
            alpha: g.fillOk && !g.smask ? g.alpha : 0,
            masked: g.smask && g.fillOk && g.alpha >= 0.99,
            pattern: g.pattern && !g.smask,
            // A box filled with an axial gradient that paints all of it: the
            // luminance of its lightest colour, see gradientLightest.
            // A tiling pattern whose tiles paint all of the box: the same,
            // see tilingLightest.
            shadeLum: shaped ? null : g.shade ? gradientLightest(page, g.shade) : g.tile,
            tiled: g.tile != null && !g.shade,
            fillAlpha: g.smask ? 0 : g.alpha,
            blend: g.blend,
            ocHidden: ocHidden(),
            annot,
            clip: g.clip,
          });
        }
        break;
      }
      default:
        if (IMAGE_OPS.has(op) && !inMask) {
          const box = bboxOf(g.ctm, 0, 0, 1, 1);
          // A stencil mask paints the fill colour; an image's pixels are not read.
          const stencil = op.startsWith('paintImageMask') || op === 'paintSolidColorImageMask';
          if (paintLetters(box, stencil ? (g.fillOk ? luminance(g.rgb) : g.pattern ? g.patternDark : 1) : null, g.smask || (stencil && !(g.fillOk || g.pattern)) ? 0 : g.alpha, stencil && g.fillOk ? g.rgb : null)) break;
          if (op === 'paintSolidColorImageMask') {
            rects.push({ box, idx: i, rgb: g.rgb, lum: luminance(g.rgb), opaque: g.fillOk && g.alpha >= 0.99 && !g.smask, alpha: g.fillOk && !g.smask ? g.alpha : 0, masked: g.smask && g.fillOk && g.alpha >= 0.99, blend: g.blend, ocHidden: ocHidden(), annot, clip: g.clip });
          } else {
            // Only single placements of ordinary images can act as a cover;
            // stencil masks and repeats are kept for the OCR check only.
            const one = op === 'paintImageXObject' || op === 'paintInlineImageXObject';
            // A cropped picture is stored whole and drawn through a clip:
            // it lies only over what the clip lets show.
            const c = g.clip;
            const seen = c ? [Math.max(c[0], box[0]), Math.max(c[1], box[1]), Math.min(c[2], box[2]), Math.min(c[3], box[3])] : box;
            const shown = seen[0] < seen[2] && seen[1] < seen[3];
            if (!shown && !annot) break;
            images.push({
              box: shown ? seen : box,
              placed: box, // all of the picture, cropped or not
              // A crop that is no rectangle: its outline, tested like a shape's.
              path: g.clipPath && { ...g.clipPath, clip: g.clip },
              idx: i,
              annot,
              ocHidden: ocHidden(),
              cover: one,
              objId: op === 'paintImageXObject' && typeof args?.[0] === 'string' ? args[0] : null,
              inline: op === 'paintInlineImageXObject' ? args?.[0] ?? null : null,
              // A single stencil mask: its bits (in page.objs, or inline),
              // so checkHidden can tell where it paints and where it leaves
              // the page beneath showing.
              mask: op === 'paintImageMaskXObject' && args?.[0] ? args[0] : null,
              alpha: g.alpha,
              smask: g.smask,
              ctm: g.ctm,
              // A stencil mask paints the current fill colour: kept in the
              // same shape as a rect, so paintsColour can judge it, and so a
              // mask that paints every pixel can stand in for a filled box.
              paint: op.startsWith('paintImageMask')
                ? { rgb: g.rgb, lum: luminance(g.rgb), opaque: g.fillOk && g.alpha >= 0.99 && !g.smask, alpha: g.fillOk && !g.smask ? g.alpha : 0, masked: g.smask && g.fillOk && g.alpha >= 0.99, pattern: g.pattern && !g.smask, blend: g.blend, clip: g.clip }
                : null,
            });
          }
        }
    }
  }
  for (const s of stackThin(thin)) strokes.push(s);
  return { glyphs, runs, shows, annotShows, fills, annotFills, rects, images, shapes, strokes, lines, strokesCut, annotsCut, marked };
}

// The boxes of a block's lines by grid cell (STACK_CELL points square, keyed
// by stackCell), so a point is tested only against the lines near it.
export const STACK_CELL = 8;
export const stackCell = (x, y) => `${Math.floor(x / STACK_CELL)},${Math.floor(y / STACK_CELL)}`;
function partCells(parts) {
  const cells = new Map();
  for (const { box } of parts) {
    for (let i = Math.floor(box[0] / STACK_CELL); i <= Math.floor(box[2] / STACK_CELL); i++) {
      for (let j = Math.floor(box[1] / STACK_CELL); j <= Math.floor(box[3] / STACK_CELL); j++) {
        const key = `${i},${j}`;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(box);
      }
    }
  }
  return cells;
}

// Thin lines laid edge to edge: a box drawn as 16 black 1 pt lines one under
// the other, each too thin to hide a letter on its own (MIN_BAND), paints a
// solid block as a thick stroke does. stackThin joins the thin bands kept by
// walkOperatorList (same colour, same blend, same direction) that touch or
// overlap across the line, with a gap of at most STACK_GAP, and run side by
// side along it, into one band per block. Only blocks of at least two lines
// that together reach MIN_BAND are returned, as strokes the under-box check
// tests like a thick line: each with one band whose parts are its lines, so a
// glyph counts only where the lines themselves lie. Table rules, underlines,
// double underlines and hatching with gaps between the lines stay apart and
// stay thin.
const MAX_THIN_BANDS = 20000;
const STACK_GAP = 0.1;
const STACK_DARK = 0.2;
function stackThin(list) {
  const out = [];
  const groups = new Map();
  for (const b of list) {
    const key = `${b.rgb.join(',')}|${b.blend || ''}|${b.horizontal ? 'h' : 'v'}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(b);
  }
  for (let bands of groups.values()) {
    if (bands.length < 2) continue;
    const h = bands[0].horizontal;
    // Across the line (a, a1) and along it (s, s1).
    const a = (b) => (h ? b.box[1] : b.box[0]), a1 = (b) => (h ? b.box[3] : b.box[2]);
    const s = (b) => (h ? b.box[0] : b.box[1]), s1 = (b) => (h ? b.box[2] : b.box[3]);
    // Lines that touch are joined (union-find), found through a grid of
    // cells CELL points square, so a page of many short dashes stays quick.
    // Longer than a sheet of paper, or far off the page: not a cover, and
    // not worth a row of cells.
    bands = bands.filter((b) => b.box.every((v) => Math.abs(v) < 1e5) && s1(b) - s(b) <= 5000);
    const up = bands.map((_, k) => k);
    const root = (k) => (up[k] === k ? k : (up[k] = root(up[k])));
    // Two lines that share half of the shorter one share its middle, so a
    // line is compared with those that cross the cell of its middle and with
    // those whose middle lies in one of its cells, not once per cell.
    const cells = new Map(), mids = new Map();
    const CELL = STACK_CELL;
    const put = (map, key, k) => (map.has(key) ? map.get(key).push(k) : map.set(key, [k]));
    bands.forEach((b, k) => {
      const keys = [], midKeys = [];
      const mid = Math.floor((s(b) + s1(b)) / 2 / CELL);
      for (let i = Math.floor((a(b) - STACK_GAP) / CELL); i <= Math.floor((a1(b) + STACK_GAP) / CELL); i++) {
        for (let j = Math.floor(s(b) / CELL); j <= Math.floor(s1(b) / CELL); j++) keys.push(`${i},${j}`);
        midKeys.push(`${i},${mid}`);
      }
      const near = [...midKeys.map((key) => cells.get(key)), ...keys.map((key) => mids.get(key))];
      for (const list of near) {
        for (const o of list || []) {
          const c = bands[o];
          // Touching across the line, side by side along it: they share
          // at least half of the shorter.
          if (a(b) > a1(c) + STACK_GAP || a(c) > a1(b) + STACK_GAP) continue;
          if (Math.min(s1(c), s1(b)) - Math.max(s(c), s(b)) < 0.5 * Math.min(s1(c) - s(c), s1(b) - s(b))) continue;
          up[root(o)] = root(k);
        }
      }
      for (const key of keys) put(cells, key, k);
      for (const key of midKeys) put(mids, key, k);
    });
    const comps = new Map();
    bands.forEach((b, k) => {
      const r = root(k);
      if (!comps.has(r)) comps.set(r, []);
      comps.get(r).push(b);
    });
    const done = [];
    for (const parts of comps.values()) {
      if (parts.length < 2) continue;
      done.push({
        a: Math.min(...parts.map(a)),
        a1: Math.max(...parts.map(a1)),
        s: Math.min(...parts.map(s)),
        s1: Math.max(...parts.map(s1)),
        parts,
      });
    }
    for (const st of done) {
      if (st.parts.length < 2 || st.a1 - st.a < MIN_BAND) continue;
      const box = h ? [st.s, st.a, st.s1, st.a1] : [st.a, st.s, st.a1, st.s1];
      const first = st.parts[0];
      const idx = Math.min(...st.parts.map((p) => p.idx));
      out.push({
        box,
        bands: [{ box, thick: st.a1 - st.a, horizontal: h, parts: st.parts.map((p) => p.box), cells: partCells(st.parts) }],
        idx,
        rgb: first.rgb,
        lum: luminance(first.rgb),
        opaque: true,
        alpha: 1,
        blend: first.blend,
        ocHidden: false,
        annot: null,
        stacked: true,
      });
    }
  }
  return out;
}
