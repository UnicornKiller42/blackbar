// Recovered text stays out of a finding's title, detail and fix, which the
// app, the Markdown report, JSON, SARIF and CI annotations show even when
// recovered text is switched off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { buildReportText } from '../src/app.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const NAME = 'Dana Whitlock';
const LINE = text(72, 700, 12, `Witness: ${NAME}`) + text(72, 600, 12, 'The witness arrived at noon.');
const BAR = box(72 + textWidth('Witness: ', 12) - 1, 696, textWidth(NAME, 12) + 2, 16);

// One page with the name under a box, and a bookmark that repeats it.
function build() {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${pdf.add(stream('', LINE + BAR))} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const root = pdf.reserve();
  const item = pdf.add(`<< /Title (Interview with ${NAME}) /Parent ${root} 0 R /Dest [${pageN} 0 R /XYZ 0 792 0] >>`);
  pdf.set(root, `<< /Type /Outlines /First ${item} 0 R /Last ${item} 0 R /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Outlines ${root} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('a bookmark repeating a hidden name keeps the name out of its detail', async () => {
  const r = await audit(build(), { pdfjs });
  const leak = r.findings.find((f) => f.check === 'outside' && f.severity === 'leak');
  assert.ok(leak, 'the bookmark is reported');
  assert.match(leak.recovered, /Whitlock/);
  for (const f of r.findings) {
    for (const k of ['title', 'detail', 'fix']) assert.doesNotMatch(String(f[k] ?? ''), /whitlock|dana/i, `${f.title}: ${k}`);
  }
  const md = buildReportText({ name: 'x.pdf', sha256: '', date: new Date(0), report: r });
  assert.doesNotMatch(md, /whitlock|dana/i);
  assert.match(buildReportText({ name: 'x.pdf', sha256: '', date: new Date(0), report: r, includeRecovered: true }), /Whitlock/);
});
