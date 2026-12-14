// A guard against slow audits: dense table pages (many filled cells, white
// text on dark rows, small black boxes) touch every per-page loop that pairs
// glyphs or runs with boxes. The bound is generous on purpose: it catches a
// quadratic slip (minutes), not ordinary machine noise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, box } from '../scripts/make-samples.mjs';

function tablePages(n) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesNum = pdf.reserve();
  const kids = [];
  for (let p = 0; p < n; p++) {
    let s = '';
    for (let r = 0; r < 60; r++) {
      const y = 760 - r * 12;
      for (let c = 0; c < 8; c++) {
        const x = 30 + c * 70;
        const dark = r % 2 === 0;
        s += box(x, y, 69, 11, dark ? 0.2 : 0.95);
        s += `BT /F1 7 Tf ${dark ? 1 : 0} g ${x + 2} ${y + 3} Td (R${r} C${c} ok) Tj ET\n`;
      }
      if (r % 4 === 0) s += box(560, y + 1, 30, 9, 0);
    }
    const c = pdf.add(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
    kids.push(pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`));
  }
  pdf.set(pagesNum, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('a 40-page dense table document audits quickly and raises no leaks', async () => {
  const bytes = tablePages(40);
  const t0 = performance.now();
  const r = await audit(bytes, { pdfjs });
  const ms = performance.now() - t0;
  assert.equal(r.pageCount, 40);
  assert.deepEqual(r.findings.filter((f) => f.severity === 'leak').map((f) => f.title), []);
  assert.ok(ms < 20000, `audit took ${Math.round(ms)} ms`);
});
