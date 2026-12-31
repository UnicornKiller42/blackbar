// A PDF whose "%PDF-" header comes after its first 1024 bytes, or is
// missing, is read by pdf.js and checked as one (patch 10), but when such a
// file couldn't be checked for another reason, the web page still put
// "This file isn't a PDF." over the engine's own message: a late-header PDF
// with a password, or with more pages than blackbar checks, was called not
// a PDF. A file that holds a PDF's header or catalog anywhere now keeps the
// engine's message. Runs app.js against a small stand-in for the DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as S from '../scripts/make-samples.mjs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const lateBy = (bytes, n = 2000) => new Uint8Array(Buffer.concat([Buffer.alloc(n, 'x'), Buffer.from('\n'), Buffer.from(bytes)]));
const headless = (bytes) => new Uint8Array(Buffer.from(Buffer.from(bytes).toString('latin1').replace('%PDF-', '%XXX-'), 'latin1'));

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

test('a password-protected PDF whose header comes late is called password-protected', async () => {
  const { line, sub } = await openInApp(lateBy(S.encrypted()), 'late-password');
  assert.equal(line, "This file couldn't be checked");
  assert.match(sub, /password-protected/);
});

test('a password-protected PDF with no header is called password-protected', async () => {
  const { line, sub } = await openInApp(headless(S.encrypted()), 'headless-password');
  assert.equal(line, "This file couldn't be checked");
  assert.match(sub, /password-protected/);
});

test('a password-protected PDF with its header in place is called password-protected, as before', async () => {
  const { sub } = await openInApp(new Uint8Array(S.encrypted()), 'plain-password');
  assert.match(sub, /password-protected/);
});

test('a file with no PDF header or catalog is still called not a PDF', async () => {
  for (const [i, text] of ['not a pdf at all', 'x'.repeat(3000)].entries()) {
    const { line, sub } = await openInApp(new TextEncoder().encode(text), `no-mark-${i}`);
    assert.equal(line, "This file couldn't be checked");
    assert.equal(sub, "This file isn't a PDF.");
  }
});
