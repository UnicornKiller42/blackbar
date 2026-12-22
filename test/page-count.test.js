// pdf.js takes a file's page count from /Count at the top of its page tree.
// A damaged file whose /Count is too low (0, say) opens in pdf.js with fewer
// pages than the tree holds, while other readers walk the tree and show
// them all. The pages left out are never checked, so such a file is named
// as checked only in part instead of passing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { verdictFor } from '../src/app.js';
import { Pdf, text, box, stream } from '../scripts/make-samples.mjs';

const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
const LEAK = text(72, 700, 12, 'Account holder Quinn Arbor') + box(160, 695, 90, 18);
const CLEAN = text(72, 700, 12, 'Nothing to see here.');
const TITLE = 'Pages left out of the page count';

// Pages with `contents`, under a /Pages node that says it has `count`.
// `nested` puts the pages under a second /Pages node; `orphan` adds a page
// object that no page tree lists.
function build(contents, count, { nested = false, orphan = false } = {}) {
  const pdf = new Pdf();
  const font = pdf.add(FONT);
  const top = pdf.reserve();
  const mid = nested ? pdf.reserve() : top;
  const page = (c, parent) => pdf.add(`<< /Type /Page /Parent ${parent} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${pdf.add(stream('', c))} 0 R >>`);
  const kids = contents.map((c) => page(c, mid));
  if (orphan) page(LEAK, top);
  if (nested) {
    pdf.set(mid, `<< /Type /Pages /Parent ${top} 0 R /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${count} >>`);
    pdf.set(top, `<< /Type /Pages /Kids [${mid} 0 R] /Count ${count} >>`);
  } else {
    pdf.set(top, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${count} >>`);
  }
  const cat = pdf.add(`<< /Type /Catalog /Pages ${top} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const run = (bytes) => audit(bytes, { pdfjs });

test('a page tree that says it has no pages is checked only in part, not passed', async () => {
  const r = await run(build([LEAK], 0));
  assert.equal(r.pageCount, 0);
  const f = r.findings.find((x) => x.title === TITLE);
  assert.ok(f, JSON.stringify(r.findings.map((x) => x.title)));
  assert.equal(f.severity, 'warn');
  assert.match(f.detail, /holds 1 page, but it says it has 0/);
  const v = verdictFor(r);
  assert.match(v.line, /^Check incomplete/);
});

test('pages past a /Count that is too low are named', async () => {
  for (const nested of [false, true]) {
    const r = await run(build([CLEAN, LEAK, CLEAN], 1, { nested }));
    assert.equal(r.pageCount, 1, `nested ${nested}`);
    const f = r.findings.find((x) => x.title === TITLE);
    assert.ok(f, `nested ${nested}`);
    assert.match(f.detail, /holds 3 pages, but it says it has 1\b/);
    assert.match(verdictFor(r).line, /^Check incomplete/);
  }
});

test('a page tree whose count is right, or a page no tree lists, adds nothing', async () => {
  const r = await run(build([CLEAN, CLEAN], 2, { nested: true }));
  assert.ok(!r.findings.some((x) => x.title === TITLE));
  const o = await run(build([CLEAN], 1, { orphan: true }));
  assert.ok(!o.findings.some((x) => x.title === TITLE));
});
