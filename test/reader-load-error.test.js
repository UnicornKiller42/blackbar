// When pdf.js's worker script can't be fetched, such as a page that went
// offline before it was stored for offline use, every file was refused with
// "This PDF could not be read. It may be damaged…", sending people looking
// for an undamaged copy of a file that was never read. The app now says the
// reader didn't load and to reconnect and reload.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audit } from '../src/audit.js';
import { plainError } from '../src/app.js';
import { Pdf, text, stream } from '../scripts/make-samples.mjs';

function onePage() {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesN = pdf.reserve();
  const c = pdf.add(stream('', text(72, 700, 12, 'Hello')));
  const page = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

/** A pdf.js whose worker can't be fetched, failing as the vendored build does. */
function pdfjsWithoutWorker(browserMessage) {
  return {
    GlobalWorkerOptions: { workerSrc: 'https://example.test/vendor/pdfjs/pdf.worker.min.mjs' },
    getDocument: () => ({
      promise: Promise.reject(new Error(`Setting up fake worker failed: "${browserMessage}".`)),
      destroy() {},
    }),
  };
}

const BROWSERS = {
  Chrome: 'Failed to fetch dynamically imported module: https://example.test/vendor/pdfjs/pdf.worker.min.mjs',
  Firefox: 'error loading dynamically imported module: https://example.test/vendor/pdfjs/pdf.worker.min.mjs',
  Safari: 'Importing a module script failed.',
};

for (const [browser, message] of Object.entries(BROWSERS)) {
  test(`a worker that doesn't load in ${browser} is named, not called damage`, async () => {
    await assert.rejects(audit(onePage(), { pdfjs: pdfjsWithoutWorker(message) }), (err) => {
      const shown = plainError(err);
      assert.match(shown, /PDF reader didn't load/);
      assert.match(shown, /reload the page/);
      assert.doesNotMatch(shown, /damaged|fake worker|imported module|module script|https?:/);
      return true;
    });
  });
}

test('the page viewer, given pdf.js\'s own error, says the same', () => {
  const err = new Error(`Setting up fake worker failed: "${BROWSERS.Chrome}".`);
  assert.match(plainError(err), /^blackbar's PDF reader didn't load/);
});

test('other errors keep their sentences', () => {
  assert.equal(plainError(new Error('This file is empty.')), 'This file is empty.');
  assert.match(plainError(Object.assign(new Error('x'), { name: 'InvalidPDFException' })), /couldn't be read as a PDF/);
});
