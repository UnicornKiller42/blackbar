// A page can name one long comment thousands of times, in its /Contents or
// through a form it draws: a file of 200 KB then has the reader go through
// gigabytes. Such a page is skipped with a warning, as one with millions of
// drawing instructions is, and the verdict is "Check incomplete".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { verdictFor } from '../src/app.js';
import { Pdf, text, box } from '../scripts/make-samples.mjs';

const stream = (dict, data) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
const NAME = text(72, 700, 12, 'Quinn Arbor') + box(70, 696, 80, 15);
const long = (size) => `%${'x'.repeat(size)}\n`;
const FORM = '/Type /XObject /Subtype /Form /BBox [0 0 612 792]';

// Object 3 is the page content, object 4 is `extra`.
function file(content, contents, extra = 'null') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pages = pdf.reserve();
  pdf.add(stream('', content));
  pdf.add(extra);
  const p = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Fx 4 0 R >> >> /Contents ${contents} >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${p} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}
const isBusy = (f) => f.title === 'Page 1 has too many drawing instructions to read';

for (const [name, make] of [
  ['named 10,000 times', () => file(NAME + long(100000), `[${'3 0 R '.repeat(10000)}]`)],
  ['named 120,000 times, more than a list is read for', () => file(NAME + long(100000), `[${'3 0 R '.repeat(120000)}]`)],
  ['named 10,000 times in a list of its own', () => file(NAME + long(100000), '4 0 R', `[${'3 0 R '.repeat(10000)}]`)],
  ['in a form drawn 10,000 times', () => file(NAME + '/Fx Do '.repeat(10000), '3 0 R', stream(FORM, long(100000)))],
]) {
  test(`long content ${name} is skipped with a warning`, async () => {
    const t0 = performance.now();
    const r = await audit(make(), { pdfjs });
    const ms = performance.now() - t0;
    assert.equal(r.findings.filter(isBusy).length, 1);
    assert.match(verdictFor(r).line, /^Check incomplete/);
    assert.ok(ms < 20000, `audit took ${Math.round(ms)} ms`);
  });
}

test('long content read once, and short content named often, are read as before', async () => {
  for (const bytes of [
    file(NAME + long(4000000), '3 0 R'),
    file(NAME, `[${'3 0 R '.repeat(300)}]`),
    file(NAME, '4 0 R', `[${'3 0 R '.repeat(300)}]`),
    file(NAME + '/Fx Do '.repeat(300), '3 0 R', stream(FORM, long(10000))),
  ]) {
    const r = await audit(bytes, { pdfjs });
    assert.ok(!r.findings.some(isBusy));
    assert.ok(r.findings.some((f) => f.severity === 'leak' && /Quinn Arbor/.test(f.recovered)));
  }
});
