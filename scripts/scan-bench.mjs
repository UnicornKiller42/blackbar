// Audit time and peak memory on a long scanned PDF built in code: N pages,
// each a page-sized 850x1100 grey image with an invisible OCR layer, black
// bars on every third page. Not part of the test suite (it takes seconds).
//
//   node --expose-gc scripts/scan-bench.mjs [pages] [gray8|bilevel|jpeg]

import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { longScan } from './scan-fixtures.mjs';

const pages = Number(process.argv[2]) || 120;
const format = process.argv[3] || 'gray8';
const mb = (b) => (b / 1048576).toFixed(0);

const bytes = longScan(pages, { format });
globalThis.gc?.();
const base = process.memoryUsage();
let peakRss = base.rss, peakHeap = base.heapUsed + base.arrayBuffers;
let live = null; // heap + buffers still referenced once every page is read
const sample = (done, total) => {
  if (done === total - 1 && globalThis.gc) {
    globalThis.gc();
    const m = process.memoryUsage();
    live = m.heapUsed + m.arrayBuffers;
  }
  const m = process.memoryUsage();
  peakRss = Math.max(peakRss, m.rss);
  peakHeap = Math.max(peakHeap, m.heapUsed + m.arrayBuffers);
};
const t0 = performance.now();
const r = await audit(bytes, { pdfjs, onProgress: sample });
const ms = performance.now() - t0;
sample();
const leaks = r.findings.filter((f) => f.severity === 'leak').length;
console.log(`${pages} pages (${format}, ${mb(bytes.length)} MB file): ${Math.round(ms)} ms, ${Math.round(ms / pages)} ms/page`);
console.log(`rss ${mb(base.rss)} -> peak ${mb(peakRss)} MB; heap+buffers ${mb(base.heapUsed + base.arrayBuffers)} -> peak ${mb(peakHeap)} MB`);
if (live != null) console.log(`live after reading all pages (after gc): ${mb(live)} MB`);
console.log(`findings ${r.findings.length}, leaks ${leaks}`);
