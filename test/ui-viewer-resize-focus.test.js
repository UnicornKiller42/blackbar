// Keyboard focus on a finding's outline when the window is resized (or
// zoomed). The viewer lays the pages out again at the new width, which
// removes every outline, so a keyboard or screen-reader user on one was
// dropped back to the top of the page. Focus now returns to the same
// finding's outline once its page is drawn again.
// Runs the viewer against a small stand-in for the DOM.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Viewer } from '../src/viewer.js';

class El {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.parent = null;
    this.dataset = {};
    this.style = {};
    this.attrs = {};
    this.className = '';
    const cls = new Set();
    this.classList = { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) || this.className.split(' ').includes(c) };
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener() {}
  append(...cs) { for (const c of cs) this.adopt(c, false); }
  prepend(c) { this.adopt(c, true); }
  adopt(c, front) {
    const list = c.tag === '#fragment' ? c.children.splice(0) : [c];
    for (const x of list) { x.parent = this; if (front) this.children.unshift(x); else this.children.push(x); }
  }
  replaceChildren() { for (const c of this.children) c.parent = null; this.children = []; }
  contains(x) { for (let n = x; n; n = n.parent) if (n === this) return true; return false; }
  all() { return this.children.flatMap((c) => [c, ...c.all()]); }
  querySelectorAll(sel) {
    const m = /^\.(\w[\w-]*)(?:\[data-index="(\d+)"\])?$/.exec(sel);
    return this.all().filter((e) => e.classList.contains(m[1]) && (m[2] == null || e.dataset.index === m[2]));
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  scrollIntoView() {}
  focus() { globalThis.document.focused = this; }
  get clientWidth() { return this.width ?? 0; }
}

function fakeDom() {
  const root = new El('html');
  const body = new El('body');
  root.append(body);
  const doc = {
    body,
    focused: body,
    // A browser drops focus to the body when the focused element leaves the page.
    get activeElement() { return root.contains(this.focused) ? this.focused : body; },
    createElement: (tag) => new El(tag),
    createDocumentFragment: () => new El('#fragment'),
  };
  return { doc, body };
}

test('focus stays on a finding outline when the window is resized', async () => {
  const { doc, body } = fakeDom();
  let onResize;
  Object.assign(globalThis, {
    document: doc,
    getComputedStyle: () => ({ overflowY: 'auto' }),
    IntersectionObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { constructor(fn) { onResize = fn; } observe() {} disconnect() {} },
  });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const desk = new El('section');
    desk.width = 700;
    const pages = new El('div');
    body.append(desk);
    desk.append(pages);
    const page = {
      getViewport: ({ scale }) => ({ width: 612 * scale, height: 792 * scale, convertToViewportPoint: (x, y) => [x * scale, (792 - y) * scale] }),
      cleanup() {},
    };
    const pdfjs = { getDocument: () => ({ promise: Promise.resolve({ numPages: 1, getPage: async () => page, destroy() {} }) }) };
    const report = { pages: [{ n: 1, width: 612, height: 792 }], findings: [
      { check: 'under-box', severity: 'leak', page: 1, rect: [72, 696, 160, 712], title: 'Text under a black box' },
    ] };
    const viewer = new Viewer(pages, desk);
    await viewer.load(new Uint8Array(1), pdfjs, report);
    await viewer.preparePage(viewer.slots[0]);
    const mark = pages.querySelector('.mark[data-index="0"]');
    mark.focus();
    assert.equal(doc.activeElement, mark);

    desk.width = 400;
    onResize();
    mock.timers.tick(200);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));

    const now = pages.querySelector('.mark[data-index="0"]');
    assert.ok(now && now !== mark, 'the outline is drawn again');
    assert.equal(doc.activeElement, now, `focus left on ${doc.activeElement.tag}`);
  } finally {
    mock.timers.reset();
    for (const k of ['document', 'getComputedStyle', 'IntersectionObserver', 'ResizeObserver']) delete globalThis[k];
  }
});
