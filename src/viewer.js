// Page viewer: renders every page of the PDF lazily with pdf.js and draws
// the audit findings on top as outline boxes. Nothing here touches storage;
// the document lives in memory (and in the pdf.js worker) until destroy().

import { showBidi } from './bidi.js';

const MAX_PIXEL_RATIO = 1.5;          // cap canvas resolution for memory
const MAX_CANVAS_PIXELS = 4096 * 4096; // hard cap per page canvas
const MAX_CSS_SCALE = 1.6;            // don't blow small pages up too far
const MIN_CSS_SCALE = 0.3;
const PAGE_GUTTER = 48;               // horizontal padding inside the desk
const PULSE_MS = 600;

/**
 * Convert a rect in PDF user space ([x0, y0, x1, y1], origin bottom-left)
 * into CSS pixels relative to the top-left of the rendered page.
 * Works with pdf.js viewports that have convertToViewportRectangle (older
 * releases) or only convertToViewportPoint (6.x).
 */
export function toViewportRect(viewport, rect) {
  let x0, y0, x1, y1;
  if (typeof viewport.convertToViewportRectangle === 'function') {
    [x0, y0, x1, y1] = viewport.convertToViewportRectangle(rect);
  } else {
    [x0, y0] = viewport.convertToViewportPoint(rect[0], rect[1]);
    [x1, y1] = viewport.convertToViewportPoint(rect[2], rect[3]);
  }
  const left = Math.min(x0, x1);
  const top = Math.min(y0, y1);
  return { left, top, width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) };
}

/** Pick a canvas pixel ratio: device ratio, capped, and shrunk for huge pages. */
export function pixelRatioFor(cssWidth, cssHeight, deviceRatio = 1) {
  let ratio = Math.min(Math.max(deviceRatio || 1, 1), MAX_PIXEL_RATIO);
  const pixels = cssWidth * cssHeight * ratio * ratio;
  if (pixels > MAX_CANVAS_PIXELS) ratio *= Math.sqrt(MAX_CANVAS_PIXELS / pixels);
  return ratio;
}

/** One CSS scale for the whole document so pages line up: fit the widest page. */
export function fitScale(availableWidth, pages) {
  const widest = Math.max(1, ...pages.map((p) => p.width || 612));
  const s = (availableWidth - PAGE_GUTTER) / widest;
  return Math.min(MAX_CSS_SCALE, Math.max(MIN_CSS_SCALE, s));
}

/**
 * Width and height of a page as it is shown: /Rotate 90 or 270 swaps them.
 * width/height are the unrotated view box from the audit report.
 */
export function rotatedSize(width, height, rotate = 0) {
  const quarter = ((Math.round((Number(rotate) || 0) / 90) % 4) + 4) % 4;
  return quarter % 2 ? { width: height, height: width } : { width, height };
}

/**
 * Display size of one page at scale 1. Prefers the page proxy's own viewport
 * (rotation, UserUnit and view box all applied); falls back to the report's
 * unrotated size with width and height swapped for 90/270 rotations.
 */
export function pageDisplaySize(reportPage, pageProxy) {
  const width = reportPage?.width || 612;
  const height = reportPage?.height || 792;
  try {
    const vp = pageProxy?.getViewport?.({ scale: 1 });
    if (vp && vp.width > 0 && vp.height > 0) return { width: vp.width, height: vp.height };
  } catch { /* fall through */ }
  return rotatedSize(width, height, pageProxy?.rotate);
}

/**
 * Indices of the findings drawn as outlines on page n, bottom to top.
 * Findings without a usable rect (null, wrong length, non-finite numbers)
 * are left out rather than drawn at 0,0. Warnings go below leaks, so a leak
 * box that also has a warning on the same rect (a comment under a box plus
 * its width, say) stays red and opens the leak when clicked. Within a
 * severity, bigger boxes go below, so a page-sized image warning never
 * covers the smaller boxes on it.
 */
export function markOrder(findings, n) {
  const area = (r) => Math.abs((r[2] - r[0]) * (r[3] - r[1]));
  return (findings || [])
    .map((f, index) => ({ f, index }))
    .filter(({ f }) => f && f.page === n && Array.isArray(f.rect) && f.rect.length === 4 && f.rect.every(Number.isFinite))
    .sort((a, b) => ((a.f.severity === 'leak') - (b.f.severity === 'leak'))
      || (area(b.f.rect) - area(a.f.rect))
      || (a.index - b.index))
    .map((x) => x.index);
}

const validRect = (r) => Array.isArray(r) && r.length === 4 && r.every(Number.isFinite);

/**
 * The boxes outlined for a finding: each of f.rects when it lists any valid
 * ones (a scan's black bars), otherwise f.rect.
 */
export function markRects(f) {
  const many = Array.isArray(f?.rects) ? f.rects.filter(validRect) : [];
  return many.length ? many : validRect(f?.rect) ? [f.rect] : [];
}

function prefersReducedMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export class Viewer {
  /**
   * @param {HTMLElement} pagesEl  container the page boxes go into
   * @param {HTMLElement} scrollEl the scrolling desk (or a non-scrolling box on mobile)
   * @param {{ onMarkClick?: (index: number) => void }} options
   */
  constructor(pagesEl, scrollEl, { onMarkClick } = {}) {
    this.pagesEl = pagesEl;
    this.scrollEl = scrollEl;
    this.onMarkClick = onMarkClick || (() => {});
    this.doc = null;
    this.pdfjs = null;
    this.findings = [];
    this.pageInfo = [];
    this.slots = [];        // per page: { el, canvas, page, viewport, task, rendered, marked, visible }
    this.scale = 1;
    this.observer = null;
    this.resizeObserver = null;
    this.generation = 0;
    this.lastWidth = 0;
    this.current = -1;
  }

  async load(bytes, pdfjs, report) {
    this.destroy();
    const gen = ++this.generation;
    this.pdfjs = pdfjs;
    this.findings = report.findings || [];
    // Pages the check skipped as too busy for pdf.js: drawing them would
    // freeze the tab just the same.
    this.skipped = new Set((report.pages || []).filter((q) => q.skipped).map((q) => q.n));
    // pdf.js transfers the buffer to its worker, so give it its own copy.
    const task = pdfjs.getDocument({
      data: bytes.slice(),
      isEvalSupported: false,
      enableXfa: false,
      stopAtErrors: false,
    });
    this.loadingTask = task;
    const doc = await task.promise;
    if (gen !== this.generation) { doc.destroy(); return; }
    this.doc = doc;

    // Size every placeholder from its rotation-aware viewport up front, so
    // /Rotate 90 pages don't change shape when they are drawn.
    const count = doc.numPages;
    const byN = new Map((report.pages || []).map((q) => [q.n, q]));
    const sizes = await Promise.all(Array.from({ length: count }, (_, i) => doc.getPage(i + 1)
      .then((page) => pageDisplaySize(byN.get(i + 1), page))
      .catch(() => pageDisplaySize(byN.get(i + 1), null))));
    if (gen !== this.generation) return;
    this.pageInfo = sizes.map((size, i) => ({ n: i + 1, ...size }));
    this.layout();
    this.watchResize();
  }

  /** Build (or rebuild) the page boxes at the current fit scale. */
  layout() {
    const gen = this.generation;
    this.teardownPages();
    this.lastWidth = this.scrollEl.clientWidth;
    this.scale = fitScale(this.lastWidth || 800, this.pageInfo);

    const frag = document.createDocumentFragment();
    this.slots = this.pageInfo.map((info) => {
      const el = document.createElement('div');
      el.className = 'page';
      el.dataset.page = String(info.n);
      el.setAttribute('role', 'group');
      el.setAttribute('aria-label', `Page ${info.n}`);
      el.style.width = `${Math.round(info.width * this.scale)}px`;
      el.style.height = `${Math.round(info.height * this.scale)}px`;
      const num = document.createElement('span');
      num.className = 'page-num';
      num.textContent = String(info.n);
      num.setAttribute('aria-hidden', 'true');
      el.append(num);
      frag.append(el);
      return { n: info.n, el, canvas: null, page: null, viewport: null, task: null, rendered: false, marked: false, visible: false, gen };
    });
    this.pagesEl.append(frag);

    // On desktop the desk scrolls; on mobile the window does.
    const scrolls = getComputedStyle(this.scrollEl).overflowY;
    const root = scrolls === 'auto' || scrolls === 'scroll' ? this.scrollEl : null;
    this.observer = new IntersectionObserver((entries) => this.onIntersect(entries), {
      root,
      rootMargin: '600px 0px',
      threshold: 0,
    });
    for (const slot of this.slots) {
      slot.el.__slot = slot;
      this.observer.observe(slot.el);
    }
  }

  watchResize() {
    if (typeof ResizeObserver !== 'function') return;
    let timer = 0;
    this.resizeObserver = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!this.doc) return;
        const w = this.scrollEl.clientWidth;
        if (Math.abs(w - this.lastWidth) < 24) return;
        this.relayout().catch(() => {});
      }, 150);
    });
    this.resizeObserver.observe(this.scrollEl);
  }

  /**
   * Lay the pages out again at the new width, keeping the reader's place.
   * This removes every outline, so one that had keyboard focus would drop
   * it to the top of the page: focus that finding's outline again instead.
   */
  async relayout() {
    const keep = this.firstVisiblePage();
    const active = document.activeElement;
    const focused = active && this.pagesEl.contains(active) && active.classList.contains('mark') ? Number(active.dataset.index) : -1;
    this.layout();
    const slot = focused >= 0 ? this.slots[this.findings[focused]?.page - 1] : null;
    if (!slot) {
      if (keep) this.slots[keep - 1]?.el.scrollIntoView({ block: 'start' });
      return;
    }
    await this.preparePage(slot);
    // Not if the pages were laid out again since, or focus went elsewhere.
    if (this.slots[slot.n - 1] !== slot || (document.activeElement && document.activeElement !== document.body)) return;
    const mark = slot.el.querySelector(`.mark[data-index="${focused}"]`);
    if (!mark) return;
    mark.focus({ preventScroll: true });
    mark.scrollIntoView({ block: 'center', inline: 'nearest' });
  }

  firstVisiblePage() {
    const s = this.slots.find((x) => x.visible);
    return s ? s.n : 0;
  }

  onIntersect(entries) {
    for (const entry of entries) {
      const slot = entry.target.__slot;
      if (!slot) continue;
      slot.visible = entry.isIntersecting;
      if (entry.isIntersecting) this.renderPage(slot).catch(() => {});
      else this.releasePage(slot);
    }
  }

  /** Fetch the page, size its box from the real viewport and draw its marks. */
  async preparePage(slot) {
    if (slot.viewport) return slot;
    if (!slot.preparing) {
      slot.preparing = (async () => {
        const page = await this.doc.getPage(slot.n);
        if (slot.gen !== this.generation) return slot;
        slot.page = page;
        slot.viewport = page.getViewport({ scale: this.scale });
        slot.el.style.width = `${Math.round(slot.viewport.width)}px`;
        slot.el.style.height = `${Math.round(slot.viewport.height)}px`;
        this.drawMarks(slot);
        return slot;
      })();
    }
    return slot.preparing;
  }

  async renderPage(slot) {
    if (slot.rendered || slot.task) return;
    try {
      await this.preparePage(slot);
    } catch {
      this.showPageError(slot, 'This page could not be drawn.');
      return;
    }
    if (!slot.visible || slot.rendered || slot.task || slot.gen !== this.generation) return;
    if (this.skipped?.has(slot.n)) {
      this.showPageError(slot, 'This page has too many drawing instructions to show.');
      slot.rendered = true;
      return;
    }

    const vp = slot.viewport;
    const ratio = pixelRatioFor(vp.width, vp.height, window.devicePixelRatio || 1);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(vp.width * ratio));
    canvas.height = Math.max(1, Math.floor(vp.height * ratio));
    canvas.setAttribute('aria-hidden', 'true');
    const ctx = canvas.getContext('2d', { alpha: false });
    const params = { canvasContext: ctx, viewport: vp };
    if (ratio !== 1) params.transform = [ratio, 0, 0, ratio, 0, 0];

    slot.task = slot.page.render(params);
    try {
      await slot.task.promise;
      if (slot.gen !== this.generation || !slot.visible) { canvas.width = 0; canvas.height = 0; return; }
      slot.canvas?.remove();
      slot.canvas = canvas;
      slot.el.prepend(canvas);
      slot.rendered = true;
    } catch (err) {
      canvas.width = 0; canvas.height = 0;
      if (err?.name !== 'RenderingCancelledException') this.showPageError(slot, 'This page could not be drawn.');
    } finally {
      slot.task = null;
    }
  }

  /** Free the canvas of a page that has scrolled well out of view. */
  releasePage(slot) {
    if (slot.task) { slot.task.cancel(); slot.task = null; }
    if (slot.canvas) {
      slot.canvas.width = 0;
      slot.canvas.height = 0;
      slot.canvas.remove();
      slot.canvas = null;
    }
    slot.rendered = false;
    slot.page?.cleanup?.();
  }

  showPageError(slot, text) {
    if (slot.el.querySelector('.page-error')) return;
    const p = document.createElement('p');
    p.className = 'page-error';
    p.textContent = text;
    slot.el.append(p);
  }

  drawMarks(slot) {
    if (slot.marked) return;
    slot.marked = true;
    // DOM (and tab) order stays the engine's; z-index puts leaks and small
    // boxes on top (see markOrder).
    const order = markOrder(this.findings, slot.n);
    const layer = new Map(order.map((index, k) => [index, k + 1]));
    this.findings.forEach((f, index) => {
      if (!layer.has(index)) return;
      // A finding about several boxes (the black bars of a scan) outlines each.
      for (const [k, rect] of markRects(f).entries()) {
        const r = toViewportRect(slot.viewport, rect);
        const mark = document.createElement('button');
        mark.type = 'button';
        mark.className = 'mark';
        mark.dataset.index = String(index);
        mark.dataset.severity = f.severity === 'leak' ? 'leak' : 'warn';
        mark.style.left = `${r.left}px`;
        mark.style.top = `${r.top}px`;
        mark.style.width = `${r.width}px`;
        mark.style.height = `${r.height}px`;
        mark.style.zIndex = String(layer.get(index));
        mark.setAttribute('aria-label', `${f.severity === 'leak' ? 'Leak' : 'Warning'} on page ${slot.n}: ${showBidi(f.title)}`);
        // One tab stop per finding: the extra outlines are for the eye and the mouse.
        if (k > 0) mark.tabIndex = -1;
        if (index === this.current) mark.classList.add('is-current');
        mark.addEventListener('click', (e) => {
          e.stopPropagation();
          this.setCurrent(index);
          this.onMarkClick(index);
        });
        slot.el.append(mark);
      }
    });
  }

  setCurrent(index) {
    this.current = index;
    for (const m of this.pagesEl.querySelectorAll('.mark.is-current')) m.classList.remove('is-current');
    for (const m of this.pagesEl.querySelectorAll(`.mark[data-index="${index}"]`)) m.classList.add('is-current');
  }

  /** Scroll to a finding's page (and box, if it has one) and pulse its outlines once. */
  async showFinding(index) {
    const f = this.findings[index];
    if (!f || f.page == null) return;
    const slot = this.slots[f.page - 1];
    if (!slot) return;
    this.setCurrent(index);
    try { await this.preparePage(slot); } catch { /* still scroll to the page */ }
    // A finding can have several outlines (the bars of a scan): bring the
    // first into view and pulse them all, so the eye finds every one.
    const marks = [...slot.el.querySelectorAll(`.mark[data-index="${index}"]`)];
    if (marks.length) {
      marks[0].scrollIntoView({ block: 'center', inline: 'nearest' });
      for (const mark of marks) this.pulse(mark);
    } else {
      slot.el.scrollIntoView({ block: 'start' });
    }
  }

  pulse(mark) {
    if (prefersReducedMotion() || typeof mark.animate !== 'function') return;
    mark.animate(
      [
        { outlineOffset: '0px', outlineWidth: '3px' },
        { outlineOffset: '5px', outlineWidth: '3px' },
        { outlineOffset: '0px', outlineWidth: '3px' },
      ],
      { duration: PULSE_MS, easing: 'ease-out' },
    );
  }

  teardownPages() {
    this.observer?.disconnect();
    this.observer = null;
    for (const slot of this.slots) {
      slot.gen = -1;
      if (slot.task) slot.task.cancel();
      if (slot.canvas) { slot.canvas.width = 0; slot.canvas.height = 0; }
    }
    this.slots = [];
    this.pagesEl.replaceChildren();
  }

  destroy() {
    this.generation++;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.teardownPages();
    this.loadingTask?.destroy?.();
    this.loadingTask = null;
    this.doc = null;
    this.findings = [];
    this.pageInfo = [];
    this.current = -1;
  }
}
