// blackbar service worker: keeps the app shell and pdf.js available offline.
// It only caches the app's own files. PDFs you open from disk never pass
// through here. The sample PDFs behind "Try a sample" and the sample buttons
// are small (about 13 KB together), so they are precached too and work
// offline after the first load, not only after being opened once.
// Bump CACHE_VERSION whenever a precached file changes.

const CACHE_VERSION = 'v247';
const CACHE_NAME = `blackbar-${CACHE_VERSION}`;

const PRECACHE = [
  './',
  'index.html',
  'style.css',
  'how-it-works.html',
  'doc.css',
  'favicon.svg',
  'manifest.webmanifest',
  'src/app.js',
  'src/viewer.js',
  'src/bidi.js',
  'src/audit.js',
  'src/audit-ops.js',
  'src/audit-polyfills.js',
  'vendor/pdfjs/pdf.min.mjs',
  'vendor/pdfjs/pdf.worker.min.mjs',
  'examples/case-file.pdf',
  'examples/good.pdf',
  'examples/box-over-text.pdf',
  'examples/old-revision.pdf',
  'examples/scanned.pdf',
  'examples/outside-text.pdf',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Add one by one so a single missing file can't block the rest.
    await Promise.allSettled(PRECACHE.map((path) => cache.add(new Request(path, { cache: 'reload' }))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith('blackbar-') && n !== CACHE_NAME).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

// A host that redirects how-it-works.html to how-it-works and index.html to
// ./ (npx serve, Cloudflare Pages) gives redirected responses to cache.add.
// A browser refuses a redirected response as the answer to a page load, so
// the How it works link and its link back to index.html showed an
// error page instead. A copy without the redirect works.
function unredirected(res) {
  if (!res?.redirected) return res;
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

// Stale-while-revalidate for same-origin GETs: answer from the cache at once
// and refresh it in the background. A file that is not cached comes from the
// network. Only when that fails (offline) does a page load get index.html, so
// a link to a PDF or image elsewhere on the site opens that file, not the app.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = unredirected(await cache.match(req, { ignoreSearch: true }));
    const network = fetch(req).then((res) => {
      if (res && res.ok && res.type === 'basic') cache.put(req, res.clone());
      return res;
    }).catch(() => undefined);
    if (cached) {
      event.waitUntil(network);
      return cached;
    }
    const res = await network;
    if (res) return res;
    const shell = req.mode === 'navigate' ? unredirected(await cache.match('index.html')) : undefined;
    return shell || new Response('Offline, and this file is not cached yet.', { status: 503, headers: { 'Content-Type': 'text/plain' } });
  })());
});
