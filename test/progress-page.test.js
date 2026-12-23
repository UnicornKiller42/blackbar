// The page's progress text names the page being read, not the one before it:
// "checking page 2 of 3" while page 2 is read, and a file of one page shows
// "checking page 1 of 1" before the checks of the whole file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { progressText } from '../src/app.js';
import { Pdf, text } from '../scripts/make-samples.mjs';

function pages(n) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesN = pdf.reserve();
  const kids = [];
  for (let i = 1; i <= n; i++) {
    const s = text(72, 700, 12, `Page ${i}`);
    const c = pdf.add(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
    kids.push(pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`));
  }
  pdf.set(pagesN, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${n} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// pdf.js with getPage() wrapped, so the probe sees which page the check
// first reads and what the status said at that moment.
function probe(bytes) {
  let shown = '';
  const atRead = new Map();
  const shim = {
    ...pdfjs,
    getDocument(opts) {
      const task = pdfjs.getDocument(opts);
      const promise = task.promise.then((doc) => new Proxy(doc, {
        get(t, key) {
          const v = Reflect.get(t, key, t);
          if (key === 'getPage') return (n) => { if (!atRead.has(n)) atRead.set(n, shown); return v.call(t, n); };
          return typeof v === 'function' ? v.bind(t) : v;
        },
      }));
      return { promise, destroy: () => task.destroy() };
    },
  };
  return audit(bytes, { pdfjs: shim, onProgress: (done, total) => { shown = progressText(done, total); } }).then(() => ({ atRead, shown }));
}

test('the progress text names the page being read', async () => {
  const { atRead, shown } = await probe(pages(3));
  assert.equal(atRead.get(1), 'Checking page 1 of 3…');
  assert.equal(atRead.get(2), 'Checking page 2 of 3…');
  assert.equal(atRead.get(3), 'Checking page 3 of 3…');
  assert.equal(shown, 'Checking the rest of the file…');
});

test('a file of one page shows its page number', async () => {
  const { atRead } = await probe(pages(1));
  assert.equal(atRead.get(1), 'Checking page 1 of 1…');
});
