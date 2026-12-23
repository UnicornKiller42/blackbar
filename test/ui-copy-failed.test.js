// Copy as text, when the clipboard refused the report, put "Couldn't copy to
// the clipboard. Use Download report instead." in the status bar and the
// live region. Two slips:
// - A second failure in a row set the live region to the same words, and a
//   screen reader may stay quiet when a live region's text does not change,
//   as patch 12 found for a second copy that worked.
// - A copy that worked after a failed one changed the button to "Copied"
//   but left the failure in the bar, in its error colour, so the page said
//   both. The bar now goes back to what it said before the failure.
// Runs app.js against a small stand-in for the DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const example = (name) => readFileSync(new URL(`../examples/${name}`, import.meta.url));

/** Matches simple selectors such as `.a.b[data-x="y"]`. */
function matches(e, sel) {
  const m = /^((?:\.[\w-]+)*)((?:\[[\w-]+="[^"]*"\])*)$/.exec(sel);
  if (!m) return false;
  for (const c of m[1].split('.').filter(Boolean)) if (!e.classList.contains(c)) return false;
  for (const [, k, v] of m[2].matchAll(/\[([\w-]+)="([^"]*)"\]/g)) {
    const val = k.startsWith('data-') ? e.dataset[k.slice(5).replace(/-(\w)/g, (_, x) => x.toUpperCase())] : e.attrs[k];
    if (val !== v) return false;
  }
  return true;
}

class El {
  constructor(id = '', attrs = {}) {
    this.id = id;
    this.tag = attrs.tag || '';
    this.hidden = false;
    this.dataset = {};
    this.style = {};
    this.attrs = { ...attrs };
    this.children = [];
    this.parent = null;
    this.said = [];
    this._text = '';
    this.className = /class="([^"]*)"/.exec(attrs.raw || '')?.[1] || '';
    this.listeners = {};
    this.scrolled = [];
    const cls = new Set();
    this.classList = {
      add: (c) => cls.add(c),
      remove: (c) => cls.delete(c),
      toggle: (c, on) => (on ?? !cls.has(c)) ? cls.add(c) : cls.delete(c),
      contains: (c) => cls.has(c) || this.className.split(' ').includes(c),
    };
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); this.said.push(this._text); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  fire(type, e = {}) { for (const fn of this.listeners[type] || []) fn({ type, stopPropagation() {}, preventDefault() {}, ...e }); }
  click() { this.fire('click'); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  append(...cs) { for (const c of cs) this.adopt(c, false); }
  prepend(c) { this.adopt(c, true); }
  adopt(c, front) {
    if (!(c instanceof El)) return;
    const list = c.tag === '#fragment' ? c.children.splice(0) : [c];
    for (const x of list) { x.parent = this; if (front) this.children.unshift(x); else this.children.push(x); }
  }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this); this.parent = null; }
  replaceChildren(...cs) { for (const c of this.children) c.parent = null; this.children = []; this.append(...cs); }
  contains(x) { for (let n = x; n; n = n.parent) if (n === this) return true; return false; }
  all() { return this.children.flatMap((c) => [c, ...c.all()]); }
  querySelectorAll(sel) { return this.all().filter((e) => matches(e, sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  closest(sel) { for (let n = this; n; n = n.parent) if (matches(n, sel)) return n; return null; }
  // As in a browser: focusing the element that already has focus fires nothing.
  focus() {
    const doc = globalThis.document;
    if (doc.focused === this) return;
    doc.focused = this;
    this.fire('focus');
  }
  scrollIntoView(opts) { this.scrolled.push(opts); }
  getContext() { return null; }
  get clientWidth() { return 800; }
}

function fakeDocument() {
  const byId = {};
  for (const m of html.matchAll(/<(\w+)([^>]*?)\sid="([^"]+)"([^>]*)>/g)) byId[m[3]] = new El(m[3], { tag: m[1], raw: m[2] + m[4] });
  const body = new El('body');
  for (const e of Object.values(byId)) body.append(e);
  return {
    readyState: 'complete', body, title: '', focused: body, byId,
    get activeElement() { return this.focused; },
    getElementById: (id) => byId[id] ?? null,
    querySelectorAll: () => [],
    createElement: (tag) => new El('', { tag }),
    createDocumentFragment: () => new El('', { tag: '#fragment' }),
    createTextNode: (t) => Object.assign(new El('', { tag: '#text' }), { _text: String(t) }),
    addEventListener() {},
  };
}

const wait = async (cond, what) => {
  for (let i = 0; i < 3000 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), `stuck waiting for ${what}`);
};

/** Load app.js on a stand-in page whose clipboard fails while `clip.fail` is set. */
async function withApp(tag, run) {
  const doc = fakeDocument();
  const clip = { fail: false, copied: [] };
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.assign(globalThis, {
    document: doc,
    window: { addEventListener() {}, devicePixelRatio: 1 },
    CSS: { escape: (s) => s },
    getComputedStyle: () => ({ overflowY: 'auto' }),
    IntersectionObserver: class { observe() {} disconnect() {} },
    fetch: async (url) => {
      const bytes = example(String(url).split('/').pop());
      return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
    },
  });
  const writeText = async (t) => {
    if (clip.fail) throw Object.assign(new Error('Document is not focused.'), { name: 'NotAllowedError' });
    clip.copied.push(t);
  };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: { language: 'en-US', platform: '', userAgent: '', clipboard: { writeText } } });
  try {
    await import(`../src/app.js?${tag}`);
    await run(doc, clip);
  } finally {
    for (const k of ['document', 'window', 'CSS', 'getComputedStyle', 'IntersectionObserver', 'fetch']) delete globalThis[k];
    if (saved) Object.defineProperty(globalThis, 'navigator', saved);
    else delete globalThis.navigator;
  }
}

const FAILED = "Couldn't copy to the clipboard. Use Download report instead.";
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

test('a failed copy is announced each time it fails', async () => {
  await withApp('copy-failed-twice', async (doc, clip) => {
    doc.byId['try-sample'].click();
    await wait(() => /^Checked/.test(doc.byId.status.textContent), 'the sample check');
    const live = doc.byId['status-live'];
    const before = live.said.length;
    clip.fail = true;
    for (let i = 0; i < 3; i++) {
      doc.byId['copy-report'].click();
      await wait(() => live.said.length > before + i, `failure ${i + 1}`);
      await settle();
    }
    const said = live.said.slice(before);
    assert.equal(said.length, 3, said.join(' | '));
    for (const t of said) assert.equal(t.trim(), FAILED);
    assert.notEqual(said[1], said[0], 'the second failure sets the same text, which may not be read out');
    assert.notEqual(said[2], said[1]);
    assert.equal(doc.byId.status.textContent, FAILED);
    assert.equal(doc.byId.status.dataset.tone, 'error');
  });
});

test('a copy that works after a failed one takes the failure off the bar', async () => {
  await withApp('copy-failed-then-worked', async (doc, clip) => {
    doc.byId['try-sample'].click();
    await wait(() => /^Checked/.test(doc.byId.status.textContent), 'the sample check');
    const bar = doc.byId.status;
    const checked = bar.textContent;
    assert.equal(bar.dataset.tone, undefined);

    clip.fail = true;
    doc.byId['copy-report'].click();
    await wait(() => bar.textContent === FAILED, 'the failed copy');
    doc.byId['copy-report'].click();
    await settle();
    assert.equal(bar.textContent, FAILED);

    clip.fail = false;
    doc.byId['copy-report'].click();
    await wait(() => clip.copied.length === 1, 'the copy');
    await settle();
    assert.equal(doc.byId['copy-report'].textContent, 'Copied');
    assert.equal(bar.textContent, checked, 'the bar still says the copy failed');
    assert.equal(bar.dataset.tone, undefined);
    assert.equal(doc.byId['status-live'].textContent.trim(), 'Report copied to the clipboard.');
  });
});

test('a copy that works leaves any other message in the bar alone', async () => {
  await withApp('copy-worked-other-status', async (doc, clip) => {
    doc.byId['try-sample'].click();
    await wait(() => /^Checked/.test(doc.byId.status.textContent), 'the sample check');
    const bar = doc.byId.status;
    const checked = bar.textContent;
    doc.byId['copy-report'].click();
    await wait(() => clip.copied.length === 1, 'the copy');
    await settle();
    assert.equal(bar.textContent, checked);
  });
});
