// Three screen-reader and keyboard slips in the page:
// - Copy as text pressed twice set the live region to the same words, and a
//   screen reader may stay quiet when a live region's text does not change.
//   The second copy now varies the text by a no-break space nobody sees.
// - A finding focused from its outline on the page skips scrolling, as the
//   page already shows it. When the finding already had focus no focus event
//   fired, the flag stayed set, and the next time the finding was focused
//   (tabbing back to it) its outline was not brought into view.
// - A file row in the list of several files was read as "case-file.pdf2
//   leaks", with nothing between the name and its summary. A visually hidden
//   comma now parts them, as in the check rows.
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

/** What a screen reader reads as the name of a button: its text, less aria-hidden parts. */
function spoken(e) {
  if (e.attrs['aria-hidden'] === 'true') return '';
  return e._text + e.children.map(spoken).join('');
}

/** What the eye sees: the same, less visually hidden text too. */
function seen(e) {
  if (e.classList.contains('visually-hidden')) return '';
  return e._text + e.children.map(seen).join('');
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

const liveRegion = (doc) => Object.values(doc.byId).find((e) => /aria-live="polite"|role="status"/.test(e.attrs.raw) && /status/.test(e.id));
const wait = async (cond, what) => {
  for (let i = 0; i < 3000 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), `stuck waiting for ${what}`);
};

/** Load app.js on a stand-in page; `run(doc, observers)` drives it. */
async function withApp(tag, run) {
  const doc = fakeDocument();
  const observers = [];
  const copied = [];
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.assign(globalThis, {
    document: doc,
    window: { addEventListener() {}, devicePixelRatio: 1 },
    CSS: { escape: (s) => s },
    getComputedStyle: () => ({ overflowY: 'auto' }),
    IntersectionObserver: class { constructor(fn) { this.fn = fn; this.els = []; observers.push(this); } observe(e) { this.els.push(e); } disconnect() {} },
    fetch: async (url) => {
      const bytes = example(String(url).split('/').pop());
      return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
    },
  });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: { language: 'en-US', platform: '', userAgent: '', clipboard: { writeText: async (t) => { copied.push(t); } } } });
  try {
    await import(`../src/app.js?${tag}`);
    await run(doc, observers, copied);
  } finally {
    for (const k of ['document', 'window', 'CSS', 'getComputedStyle', 'IntersectionObserver', 'fetch']) delete globalThis[k];
    if (saved) Object.defineProperty(globalThis, 'navigator', saved);
    else delete globalThis.navigator;
  }
}

test('copying the report twice is announced twice', async () => {
  await withApp('a11y-copy-twice', async (doc, _obs, copied) => {
    doc.byId['try-sample'].click();
    await wait(() => /^Checked/.test(doc.byId.status.textContent), 'the sample check');
    const live = liveRegion(doc);
    const before = live.said.length;
    doc.byId['copy-report'].click();
    await wait(() => copied.length === 1 && live.said.length > before, 'the first copy');
    doc.byId['copy-report'].click();
    await wait(() => copied.length === 2 && live.said.length > before + 1, 'the second copy');
    const said = live.said.slice(before);
    assert.equal(said.length, 2, said.join(' | '));
    for (const t of said) assert.equal(t.trim(), 'Report copied to the clipboard.');
    assert.notEqual(said[1], said[0], 'the second copy sets the same text, which may not be read out');
    doc.byId['copy-report'].click();
    await wait(() => copied.length === 3 && live.said.length > before + 2, 'the third copy');
    assert.notEqual(live.said.at(-1), said[1]);
  });
});

test('a finding focused from its outline while it had focus still scrolls when focused again', async () => {
  await withApp('a11y-quiet-focus', async (doc, observers) => {
    doc.byId['try-sample'].click();
    await wait(() => /^Checked/.test(doc.byId.status.textContent), 'the sample check');
    await wait(() => observers.at(-1)?.els.length, 'the pages');
    const obs = observers.at(-1);
    obs.fn(obs.els.map((target) => ({ target, isIntersecting: true })));
    const pages = doc.byId.pages;
    await wait(() => pages.querySelector('.mark'), 'an outline');
    const mark = pages.querySelector('.mark');
    const index = mark.dataset.index;
    const head = doc.byId.checks.querySelector(`.finding-head[data-index="${index}"]`);
    assert.ok(head, 'the finding is listed');

    // Clicking the outline focuses the finding without scrolling the page.
    mark.click();
    assert.equal(doc.activeElement, head);
    // Clicked again (Safari leaves focus where it was on a click): no focus event.
    mark.click();
    assert.equal(doc.activeElement, head);

    // Tab away and back: the finding's outline comes into view.
    doc.byId['copy-report'].focus();
    await new Promise((r) => setTimeout(r, 450));   // past the double-show guard
    for (const m of pages.querySelectorAll(`.mark[data-index="${index}"]`)) m.scrolled = [];
    head.focus();
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    const scrolled = pages.querySelectorAll(`.mark[data-index="${index}"]`).some((m) => m.scrolled.length);
    assert.ok(scrolled, 'focusing the finding again did not bring its outline into view');
  });
});

test('a file row reads its name and its summary apart, and looks as before', async () => {
  await withApp('a11y-file-row', async (doc) => {
    const file = (name) => {
      const bytes = example(name);
      const blob = (b) => ({ arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) });
      return { name, type: 'application/pdf', size: bytes.length, ...blob(bytes), slice: (a, b) => blob(bytes.subarray(a, b)) };
    };
    doc.byId['file-input'].files = [file('case-file.pdf'), file('good.pdf')];
    doc.byId['file-input'].fire('change');
    const rows = () => doc.byId['file-list'].querySelectorAll('.file-row');
    await wait(() => rows().length === 2 && rows().every((r) => !r.disabled), 'both files checked');
    const row = rows().find((r) => /case-file/.test(spoken(r)));
    assert.match(spoken(row), /^case-file\.pdf, \d+ leaks?$/, spoken(row));
    assert.match(seen(row), /case-file\.pdf\d+ leaks?$/, 'the row looks as before');
    const good = rows().find((r) => /good/.test(spoken(r)));
    assert.match(spoken(good), /^good\.pdf, \S/, spoken(good));
  });
});
