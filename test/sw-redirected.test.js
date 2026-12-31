// The service worker never answers a page load with a redirected response.
// A host that redirects how-it-works.html to how-it-works (npx serve, as the
// README suggests, or Cloudflare Pages) gave cache.add redirected responses,
// and a browser refuses one as the answer to a navigation, so the How it
// works link showed an error page once the worker was installed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const root = join(import.meta.dirname, '..');
const ORIGIN = 'http://localhost:3000';

// A response as fetch gives it after following a redirect.
function redirectedResponse(body) {
  const res = new Response(body, { status: 200, headers: { 'Content-Type': 'text/html' } });
  Object.defineProperty(res, 'redirected', { value: true });
  return res;
}

// Loads sw.js with a fake cache holding the given entries, and returns its
// fetch handler and the fetch it uses.
function loadWorker(entries, network) {
  const handlers = {};
  const store = new Map(Object.entries(entries).map(([k, v]) => [new URL(k, `${ORIGIN}/`).href, v]));
  const cache = {
    match: async (req) => {
      const url = new URL(typeof req === 'string' ? req : req.url, `${ORIGIN}/`);
      url.search = '';
      return store.get(url.href);
    },
    put: async () => {},
    add: async () => {},
  };
  const context = vm.createContext({
    self: { location: new URL(`${ORIGIN}/sw.js`), addEventListener: (type, fn) => { handlers[type] = fn; } },
    caches: { open: async () => cache, keys: async () => [] },
    fetch: network,
    Response,
    Request,
    URL,
    Promise,
  });
  vm.runInContext(readFileSync(join(root, 'sw.js'), 'utf8'), context);
  return handlers.fetch;
}

async function answer(fetchHandler, url, mode = 'navigate') {
  let replied;
  fetchHandler({
    request: { method: 'GET', url: `${ORIGIN}/${url}`, mode },
    respondWith: (p) => { replied = p; },
    waitUntil: () => {},
  });
  return replied;
}

test('a page precached through a redirect is served without it', async () => {
  const onFetch = loadWorker(
    { 'how-it-works.html': redirectedResponse('<title>How redactions leak</title>') },
    async () => new Response('fresh'),
  );
  const res = await answer(onFetch, 'how-it-works.html');
  assert.equal(res.redirected, false);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'text/html');
  assert.equal(await res.text(), '<title>How redactions leak</title>');
});

test('the offline start page precached through a redirect is served without it', async () => {
  const onFetch = loadWorker(
    { 'index.html': redirectedResponse('<title>blackbar</title>') },
    async () => { throw new TypeError('offline'); },
  );
  const res = await answer(onFetch, 'some/page');
  assert.equal(res.redirected, false);
  assert.equal(await res.text(), '<title>blackbar</title>');
});

test('a cached response that was not redirected is served as it is', async () => {
  const stored = new Response('body{}');
  const onFetch = loadWorker({ 'style.css': stored }, async () => new Response('fresh'));
  assert.equal(await answer(onFetch, 'style.css', 'no-cors'), stored);
});

// A page load the worker has no copy of goes to the network, and gets the
// cached index.html only when the network fails. Before this a returning
// visitor who opened examples/attachment.pdf or any other file on the site
// that is not precached got the blackbar app instead of the file.

test('an uncached page load online gets the file from the network', async () => {
  const fromNetwork = new Response('%PDF-1.7', { headers: { 'Content-Type': 'application/pdf' } });
  const onFetch = loadWorker({ 'index.html': new Response('<title>blackbar</title>') }, async () => fromNetwork);
  assert.equal(await answer(onFetch, 'examples/attachment.pdf'), fromNetwork);
});

test('an uncached page load online keeps a not found answer from the network', async () => {
  const onFetch = loadWorker(
    { 'index.html': new Response('<title>blackbar</title>') },
    async () => new Response('Not found', { status: 404 }),
  );
  const res = await answer(onFetch, 'docs/screenshot.jpg');
  assert.equal(res.status, 404);
  assert.equal(await res.text(), 'Not found');
});

test('an uncached page load offline gets the cached index.html', async () => {
  const onFetch = loadWorker(
    { 'index.html': new Response('<title>blackbar</title>') },
    async () => { throw new TypeError('offline'); },
  );
  const res = await answer(onFetch, 'docs/screenshot.jpg');
  assert.equal(await res.text(), '<title>blackbar</title>');
});

test('an uncached file that is not a page load offline gets the offline message', async () => {
  const onFetch = loadWorker(
    { 'index.html': new Response('<title>blackbar</title>') },
    async () => { throw new TypeError('offline'); },
  );
  const res = await answer(onFetch, 'docs/screenshot.jpg', 'no-cors');
  assert.equal(res.status, 503);
});

test('a cached page is still served from the cache, online or offline', async () => {
  for (const network of [async () => new Response('fresh'), async () => { throw new TypeError('offline'); }]) {
    const stored = new Response('<title>How redactions leak</title>');
    const onFetch = loadWorker({ 'how-it-works.html': stored, 'index.html': new Response('<title>blackbar</title>') }, network);
    assert.equal(await answer(onFetch, 'how-it-works.html'), stored);
  }
});
