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
  return result;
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

function fontInfo(page, id, cache) {
  if (cache.has(id)) return cache.get(id);
  let info = { fm: 0.001, ascent: 0.8, descent: -0.2, vertical: false };
  try {
    if (page.commonObjs.has(id)) {
      const f = page.commonObjs.get(id);
      const fm = f?.fontMatrix?.[0];
      info = {
        fm: typeof fm === 'number' && fm !== 0 ? fm : 0.001,
        ascent: f?.ascent > 0 && f.ascent < 1.5 ? f.ascent : 0.8,
        descent: f?.descent < 0 && f.descent > -1 ? f.descent : -0.2,
        vertical: !!f?.vertical,
      };
    }
  } catch {
    // keep defaults
  }
  cache.set(id, info);
  return info;
}

/**
 * @returns {{ glyphs, runs, rects, images, shapes }}
 *   glyph: { ch, box:[x0,y0,x1,y1], idx, run, space, adv }
 *   run:   { idx, str, box, mode, rgb, lum, alpha, size, ocHidden, annot, clip, glyphs:[i...] }
 *          (clip: bounding box of the active clipping path, or null)
 *   rect:  { box, idx, rgb, lum, opaque, alpha, masked, blend, ocHidden, annot, shaped, shapeBox, path }
 *          (alpha: fill opacity, 0 for patterns / soft masks;
 *           shaped: filled through a non-rectangular clip that it spans;
 *           shapeBox: then the clip's bounding box, else null;
 *           masked: solid and fully opaque, but drawn under a soft mask;
 *           pattern: filled with a pattern or gradient;
 *           blend: blend mode name when not Normal, else null;
 *           path: the whole outline, as for shapes, when the same path also
 *           had subpaths that are not rectangles, else null)
 *   image: { box, idx, annot, ocHidden, cover, objId, inline, alpha, smask, ctm }
 *          (cover: a single image placement; objId / inline: where its pixels are;
 *           ctm: maps the image's unit square onto the page)
 *   shape: { box, idx, rgb, lum, alpha, pattern, opaque, masked, blend, ocHidden, annot, path }
 *          (bounding box of a fill that is not a rectangle: rounded boxes,
 *           circles, polygons, and gradient fills (sh) of the clip.
 *           opaque / masked / blend: as for rects.
 *           path: for a solid fill, { data, ctm, evenOdd, clip }: the
 *           outline (see flattenPath), its fill rule and the clip's box, so
 *           checkUnderBox can test whether it covers a glyph; else null.)
 */
export function walkOperatorList(opList, { OPS, page, ocConfig }) {
  const name = Object.fromEntries(Object.entries(OPS).map(([k, v]) => [v, k]));
  const fonts = new Map();
  const glyphs = [];
  const runs = [];
  const rects = [];
  const images = [];
  const shapes = [];

  const fresh = () => ({
    ctm: IDENTITY,
    rgb: [0, 0, 0],
    fillOk: true, // solid colour (not a pattern / transparent)
    pattern: false, // pattern or gradient fill
    alpha: 1,
    smask: false,
    blend: null, // blend mode other than Normal ('multiply', 'screen'...)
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
  });
  let g = fresh();
  const stack = [];
  const oc = []; // marked-content stack: true if hidden
  const groups = []; // group stack: true for a soft mask's own content
  let inMask = 0; // > 0 while walking a mask definition (never painted)
  let annot = null;
  let pendingClip = false; // clip / eoClip seen, waiting for its path
  const annotStack = [];
  let tm = IDENTITY;
  let tx = 0, ty = 0, lx = 0, ly = 0;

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

  const showGlyphs = (arr, idx) => {
    if (!Array.isArray(arr) || !g.font || g.size === 0) return;
    const fi = fontInfo(page, g.font, fonts);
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
      size: Math.abs(size) * Math.hypot(m[2], m[3]),
      xs: fi.vertical ? null : Math.hypot(m[0], m[1]), // device length of one text-space unit along the line
      ocHidden: ocHidden(),
      annot,
      clip: g.clip,
      glyphs: [],
    };
    const runIndex = runs.length;
    let M = 0;
    const yLo = ty + g.rise + fi.descent * Math.abs(size);
    const yHi = ty + g.rise + fi.ascent * Math.abs(size);
    for (const gl of arr) {
      if (typeof gl === 'number') {
        M -= (gl * size) / 1000;
        continue;
      }
      if (!gl) continue;
      const spacing = g.cs + (gl.isSpace ? g.ws : 0);
      const adv = (gl.width || 0) * size * fi.fm + spacing;
      const x0 = tx + M * g.hs;
      const x1 = x0 + ((gl.width || 0) * size * fi.fm) * g.hs;
      const box = bboxOf(m, Math.min(x0, x1), yLo, Math.max(x0, x1), yHi);
      const ch = gl.unicode ?? '';
      glyphs.push({ ch, box, idx, run: runIndex, space: !!gl.isSpace || /^\s*$/.test(ch), adv: Math.abs(box[2] - box[0]), tx: Math.min(x0, x1), tw: Math.abs(x1 - x0) });
      run.glyphs.push(glyphs.length - 1);
      run.str += ch;
      run.box = run.box
        ? [Math.min(run.box[0], box[0]), Math.min(run.box[1], box[1]), Math.max(run.box[2], box[2]), Math.max(run.box[3], box[3])]
        : box;
      M += adv;
    }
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
      case 'paintFormXObjectBegin':
        save();
        if (args?.[0]) g.ctm = mul(args[0], g.ctm);
        break;
      case 'paintFormXObjectEnd':
        restore();
        break;
      case 'beginGroup': {
        // pdf.js inlines an SMask's form before the setGState that uses it,
        // in a group with an smask option. That content defines the mask.
        const isMask = !!args?.[0]?.smask;
        groups.push(isMask);
        if (isMask) inMask++;
        save();
        break;
      }
      case 'endGroup':
        if (groups.pop()) inMask--;
        restore();
        break;
      case 'beginAnnotation': {
        annotStack.push({ g, stack: stack.splice(0), annot });
        g = fresh();
        annot = args?.[0] ?? 'annot';
        const t = args?.[2] || IDENTITY;
        const mtx = args?.[3] || IDENTITY;
        g.ctm = mul(mtx, mul(t, IDENTITY));
        break;
      }
      case 'endAnnotation': {
        const s = annotStack.pop();
        if (s) {
          g = s.g;
          stack.splice(0, stack.length, ...s.stack);
          annot = s.annot;
        }
        break;
      }
      case 'setGState':
        for (const [k, v] of args?.[0] || []) {
          if (k === 'ca') g.alpha = v;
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
        }
        break;
      }
      case 'setFillColorN': {
        const c = parseColor(args);
        if (c) {
          g.rgb = c;
          g.fillOk = true;
          g.pattern = false;
        } else {
          g.fillOk = false; // pattern or shading fill
          g.pattern = true;
        }
        break;
      }
      case 'setFillTransparent':
        g.fillOk = false;
        g.pattern = false;
        break;
      case 'shadingFill':
        // sh paints a gradient over the whole clip.
        if (!inMask && g.clip) {
          shapes.push({ box: g.clip, idx: i, rgb: null, lum: null, alpha: 0, pattern: true, ocHidden: ocHidden(), annot });
        }
        break;
      case 'beginMarkedContent':
        oc.push(false);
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
        break;
      }
      case 'endMarkedContent':
        oc.pop();
        break;
      case 'beginText':
        tm = IDENTITY;
        tx = ty = lx = ly = 0;
        break;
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
        pendingClip = true;
        break;
      case 'constructPath': {
        const paintOp = name[args?.[0]];
        if (pendingClip) {
          pendingClip = false;
          const mm = args?.[2];
          if (mm && mm.length === 4 && [...mm].every(Number.isFinite) && mm[0] <= mm[2] && mm[1] <= mm[3]) {
            // Bounding box only: a complex clip is treated as its box.
            const b = bboxOf(g.ctm, mm[0], mm[1], mm[2], mm[3]);
            const c = g.clip;
            g.clip = c ? [Math.max(c[0], b[0]), Math.max(c[1], b[1]), Math.min(c[2], b[2]), Math.min(c[3], b[3])] : b;
            const cr = rectsFromPath(Array.isArray(args[1]) ? args[1][0] : args[1], g.ctm);
            if (cr.length !== 1 || cr[0].some((v, k) => Math.abs(v - b[k]) > 0.5)) g.clipShaped = true;
          }
        }
        if (!FILL_OPS.has(paintOp) || inMask) break;
        const data = Array.isArray(args[1]) ? args[1][0] : args[1];
        const found = rectsFromPath(data, g.ctm, paintOp.startsWith('eo') || paintOp.includes('EO'));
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
            path: null,
          };
          // The outline itself, kept only for a solid fill that could hide
          // text (see checkUnderBox), so it can be tested point by point.
          // Through a shaped clip the painted area is not known: no outline.
          if (solid && g.alpha > 0 && !s.ocHidden && !annot && !g.clipShaped && data) {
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
            blend: g.blend,
            ocHidden: ocHidden(),
            annot,
          });
        }
        break;
      }
      default:
        if (IMAGE_OPS.has(op) && !inMask) {
          const box = bboxOf(g.ctm, 0, 0, 1, 1);
          if (op === 'paintSolidColorImageMask') {
            rects.push({ box, idx: i, rgb: g.rgb, lum: luminance(g.rgb), opaque: g.fillOk && g.alpha >= 0.99 && !g.smask, alpha: g.fillOk && !g.smask ? g.alpha : 0, masked: g.smask && g.fillOk && g.alpha >= 0.99, blend: g.blend, ocHidden: ocHidden(), annot });
          } else {
            // Only single placements of ordinary images can act as a cover;
            // stencil masks and repeats are kept for the OCR check only.
            const one = op === 'paintImageXObject' || op === 'paintInlineImageXObject';
            images.push({
              box,
              idx: i,
              annot,
              ocHidden: ocHidden(),
              cover: one,
              objId: op === 'paintImageXObject' && typeof args?.[0] === 'string' ? args[0] : null,
              inline: op === 'paintInlineImageXObject' ? args?.[0] ?? null : null,
              alpha: g.alpha,
              smask: g.smask,
              ctm: g.ctm,
            });
          }
        }
    }
  }
  return { glyphs, runs, rects, images, shapes };
}
