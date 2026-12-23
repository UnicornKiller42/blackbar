// pdf.js reads a PDF whose "%PDF-" header comes after its first 1024 bytes,
// or is missing, and so does the command line, but the app looked only at
// those bytes first and called such a file "not a PDF", so the leaks the
// command line reports in it were never shown. The header now only picks
// the message for a file the check can't read.
// Runs app.js against a small stand-in for the DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { audit } from '../src/audit.js';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const boxed = readFileSync(new URL('../examples/box-over-text.pdf', import.meta.url));

const late = () => new Uint8Array(Buffer.concat([Buffer.alloc(2000, 'x'), Buffer.from('\n'), boxed]));
const headless = () => new Uint8Array(Buffer.from(boxed.toString('latin1').replace('%PDF-', '%XXX-'), 'latin1'));

class El {
  constructor(id = '', attrs = {}) {
    this.id = id;
    this.hidden = false;
    this.dataset = {};
    this.style = {};
    this.attrs = { ...attrs };
    this.children = [];
    this.parent = null;
    this._text = '';
    this.listeners = {};
    const cls = new Set();
    this.classList = { add: (c) => cls.add(c), remove: (c) => cls.delete(c), toggle: (c, on) => (on ?? !cls.has(c)) ? cls.add(c) : cls.delete(c), contains: (c) => cls.has(c) };
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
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
  for (const m of html.matchAll(/<(\w+)([^>]*?)\sid="([^"]+)"([^>]*)>/g)) byId[m[3]] = new El(m[3], { tag: m[1], raw: m[2] + m[4] });
  const chips = [...html.matchAll(/data-sample="([^"]+)"/g)].map((m) => {
    const c = new El('', { tag: 'button' });
    c.dataset.sample = m[1];
    return c;
  });
  return {
    readyState: 'complete', body: new El('body'), title: '', activeElement: null, chips, byId,
    getElementById: (id) => byId[id] ?? null,
    querySelectorAll: (sel) => (sel === '[data-sample]' ? chips : []),
    createElement: (tag) => new El('', { tag }),
    createTextNode: (text) => ({ text }),
    addEventListener() {},
  };
}

/** Open `bytes` as a sample through app.js; the verdict line and sentence once done. */
async function openInApp(bytes, tag) {
  const doc = fakeDocument();
  globalThis.document = doc;
  globalThis.window = { addEventListener() {} };
  globalThis.CSS = { escape: (s) => s };
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => bytes.slice().buffer });
  try {
    await import(`../src/app.js?${tag}`);
    const line = doc.byId['verdict-line'];
    doc.chips[0].click();
    for (let i = 0; i < 3000 && /^(|Checking…)$/.test(line.textContent); i++) await new Promise((r) => setTimeout(r, 10));
    return { line: line.textContent, sub: doc.byId['verdict-sub'].textContent };
  } finally {
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.fetch;
    delete globalThis.CSS;
  }
}

test('the engine finds the leaks in a PDF whose header comes late or is missing', async () => {
  for (const bytes of [late(), headless()]) {
    const report = await audit(bytes, { pdfjs });
    assert.equal(report.findings.filter((f) => f.severity === 'leak').length, 2);
  }
});

test('the app checks a PDF whose header comes after its first 1024 bytes', async () => {
  const { line, sub } = await openInApp(late(), 'header-late');
  assert.equal(line, '2 leaks on 1 page', sub);
});

test('the app checks a PDF with no header that pdf.js still reads', async () => {
  const { line, sub } = await openInApp(headless(), 'header-missing');
  assert.equal(line, '2 leaks on 1 page', sub);
});

test('a file that is not a PDF is still called one', async () => {
  const { line, sub } = await openInApp(new TextEncoder().encode('not a pdf at all'), 'header-none');
  assert.equal(line, "This file couldn't be checked");
  assert.equal(sub, "This file isn't a PDF.");
});
