// While the web page read and checked a single file, the "Checks" heading
// and its "Show recovered text" switch showed above an empty list, though no
// checks had run yet; a running batch hid them. They now stay out of view
// until the report is shown. Runs app.js against a small stand-in for the DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Pdf, text } from '../scripts/make-samples.mjs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

function onePage() {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesN = pdf.reserve();
  const s = text(72, 700, 12, 'Page 1');
  const c = pdf.add(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
  const page = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

class El {
  constructor(id = '', attrs = {}) {
    this.id = id;
    this.hidden = false;
    this.dataset = {};
    this.style = {};
    this.attrs = { ...attrs };
    this.children = [];
    this.parent = null;
    this.said = [];
    this._text = '';
    this.listeners = {};
    const cls = new Set();
    this.classList = { add: (c) => cls.add(c), remove: (c) => cls.delete(c), toggle: (c, on) => (on ?? !cls.has(c)) ? cls.add(c) : cls.delete(c), contains: (c) => cls.has(c) };
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); this.said.push(this._text); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  click() { for (const fn of this.listeners.click || []) fn({ type: 'click' }); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  append(...cs) { for (const c of cs) if (c instanceof El) { c.parent = this; this.children.push(c); } }
  replaceChildren(...cs) { this.children = []; this.append(...cs); }
  contains(x) { for (let n = x; n; n = n.parent) if (n === this) return true; return false; }
  closest() { return null; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  focus() {}
}

function fakeDocument() {
  const byId = {};
  for (const m of html.matchAll(/<(\w+)([^>]*?)\sid="([^"]+)"([^>]*)>/g)) {
    byId[m[3]] = new El(m[3], { tag: m[1], raw: m[2] + m[4] });
    byId[m[3]].hidden = /\shidden(\s|$)/.test(m[2] + m[4]);
  }
  return {
    readyState: 'complete', body: new El('body'), title: '', activeElement: null, byId,
    getElementById: (id) => byId[id] ?? null,
    querySelectorAll: () => [],
    createElement: (tag) => new El('', { tag }),
    addEventListener() {},
  };
}

const blob = (bytes) => ({ arrayBuffer: async () => bytes.slice().buffer });
const file = (name, type, bytes) => ({ name, type, size: bytes.length, ...blob(bytes), slice: (a, b) => blob(bytes.slice(a, b)) });
const item = () => ({ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }) });

/**
 * Drop `files` on a page of app.js and wait until the report is shown,
 * noting the Checks heading's state each time the status bar changes.
 */
async function watch(files, tag) {
  const doc = fakeDocument();
  const listeners = {};
  globalThis.document = doc;
  globalThis.window = { addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); } };
  globalThis.CSS = { escape: (s) => s };
  const seen = [];
  const note = () => {
    const status = doc.byId.status.textContent;
    const hidden = doc.byId['checks-head'].hidden;
    const last = seen.at(-1);
    if (!last || last.status !== status || last.hidden !== hidden) seen.push({ status, hidden });
  };
  try {
    await import(`../src/app.js?${tag}`);
    const e = {
      preventDefault() {},
      dataTransfer: { types: ['Files'], files, items: files.map(item) },
    };
    for (const fn of listeners.drop) fn(e);
    const done = () => /^Checked /.test(doc.byId.status.textContent);
    note();
    for (let i = 0; i < 1000 && !done(); i++) {
      await new Promise((r) => setTimeout(r, 0));
      note();
    }
    assert.ok(done(), `stuck at: ${doc.byId.status.textContent}`);
    return { doc, seen };
  } finally {
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.CSS;
  }
}

const pdf = onePage();

test('a single file being checked hides the Checks heading until its report shows', async () => {
  const { doc, seen } = await watch([file('a.pdf', 'application/pdf', pdf)], 'busy-one');
  const busy = seen.filter((s) => !/^Checked /.test(s.status));
  assert.ok(busy.some((s) => s.status === 'Reading file…'), `busy states: ${JSON.stringify(seen)}`);
  for (const s of busy) assert.equal(s.hidden, true, `heading shown during "${s.status}"`);
  assert.equal(doc.byId['checks-head'].hidden, false);
  assert.ok(doc.byId.checks.children.length > 0, 'checks listed');
});

test('a batch keeps the Checks heading hidden while it runs and shows it with the first report', async () => {
  const { doc, seen } = await watch([
    file('a.pdf', 'application/pdf', pdf),
    file('b.pdf', 'application/pdf', pdf),
  ], 'busy-many');
  for (const s of seen.filter((x) => /^File \d/.test(x.status))) assert.equal(s.hidden, true, `heading shown during "${s.status}"`);
  assert.equal(doc.byId['checks-head'].hidden, false);
  assert.ok(doc.byId.checks.children.length > 0, 'checks listed');
});
