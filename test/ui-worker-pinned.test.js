// The web page reads pdf.js's worker file once, as it loads, and starts
// every worker from that copy. pdf.js starts a new worker for every file, so
// the file used to be fetched again later; after a deploy the service worker
// answered that fetch from its new cache, and a tab still running the old
// pdf.js got a worker of another version and failed every file.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const app = await import('../src/app.js');
const WORKER = 'http://localhost:3000/vendor/pdfjs/pdf.worker.min.mjs';

function env({ fetchOk = true, moduleWorkers = true, fetch } = {}) {
  const made = [];
  const fetched = [];
  return {
    made,
    fetched,
    Blob,
    URL: {
      createObjectURL: (b) => { made.push(b); return `blob:http://localhost:3000/${made.length}`; },
      revokeObjectURL: () => {},
    },
    Worker: class {
      constructor(src, o) { if (o?.type === 'module' && !moduleWorkers) throw new TypeError('Module scripts are not supported'); }
      terminate() {}
    },
    fetch: fetch || (async (url) => {
      fetched.push(url);
      return fetchOk ? new Response('/* pdf.js worker 1 */') : new Response('', { status: 503 });
    }),
  };
}

test('every worker starts from the copy read as the page loaded', async () => {
  const e = env();
  const opts = { workerSrc: WORKER };
  assert.equal(await app.pinWorker(opts, e), true);
  assert.deepEqual(e.fetched, [WORKER]);
  assert.match(opts.workerSrc, /^blob:/);
  const copy = e.made.at(-1);
  assert.equal(await copy.text(), '/* pdf.js worker 1 */');
  assert.equal(copy.type, 'text/javascript');
});

test('the worker file keeps its own address when it cannot be read', async () => {
  const opts = { workerSrc: WORKER };
  assert.equal(await app.pinWorker(opts, env({ fetchOk: false })), false);
  assert.equal(opts.workerSrc, WORKER);
  const offline = { workerSrc: WORKER };
  assert.equal(await app.pinWorker(offline, env({ fetch: async () => { throw new TypeError('offline'); } })), false);
  assert.equal(offline.workerSrc, WORKER);
});

test('a browser without module workers keeps the address pdf.js can load on the page', async () => {
  const e = env({ moduleWorkers: false });
  const opts = { workerSrc: WORKER };
  assert.equal(await app.pinWorker(opts, e), false);
  assert.equal(opts.workerSrc, WORKER);
  assert.deepEqual(e.fetched, []);
});

test('a worker address set while the copy loads is left alone', async () => {
  const opts = { workerSrc: WORKER };
  const e = env({ fetch: async () => { opts.workerSrc = 'other.mjs'; return new Response('x'); } });
  assert.equal(await app.pinWorker(opts, e), false);
  assert.equal(opts.workerSrc, 'other.mjs');
});

test('the page sets the pinned worker up as it loads, and the page allows blob: workers', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
  assert.match(src, /workerSrc = new URL\('\.\.\/vendor\/pdfjs\/pdf\.worker\.min\.mjs', import\.meta\.url\)\.href;\n\s*pinWorker\(pdfjs\.GlobalWorkerOptions\);/);
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /worker-src 'self' blob:/);
});
