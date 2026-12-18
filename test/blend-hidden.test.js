// Text drawn with a blend mode that leaves white paper white (black text in
// Screen or Lighten, any colour in Overlay, Soft light or Color) shows nothing
// on the page, but its characters are still in the file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden');
const titles = (r) => r.findings.map((f) => `${f.check}: ${f.title}`).join('; ');

const MODES = ['Normal', 'Multiply', 'Screen', 'Lighten', 'Overlay', 'SoftLight', 'HardLight', 'Difference', 'Exclusion', 'ColorDodge', 'ColorBurn', 'Darken', 'Color', 'Luminosity'];

function onePage(content, { group } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const gs = MODES.map((m) => `/${m} << /Type /ExtGState /BM /${m} >>`).join(' ');
  const res = `<< /Font << /F1 ${font} 0 R >> /ExtGState << ${gs} >> >>`;
  let xo = '';
  if (group) {
    const form = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources ${res} /Group << /Type /Group /S /Transparency /I ${!!group.isolated} >>`, group.content));
    xo = ` /XObject << /G1 ${form} 0 R >>`;
  }
  const c = pdf.add(stream('', content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /ExtGState << ${gs} >>${xo} >> /Contents ${c} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const SECRET = 'Informant: Marta Kovac, 14 Elm Road.';
const shown = text(72, 600, 12, 'The witness statement follows.');
const blended = (mode, colour = '0 g') => `q /${mode} gs ${colour} BT /F1 12 Tf 72 700 Td (${SECRET}) Tj ET Q\n`;

for (const [mode, colour] of [['Screen', '0 g'], ['Lighten', '0 g'], ['ColorDodge', '0 g'], ['Overlay', '0 g'], ['SoftLight', '0 g'], ['ColorBurn', '0 g'], ['Color', '0 0 0 rg'], ['HardLight', '0.6 g']]) {
  test(`${colour === '0 g' ? 'black' : colour} text in ${mode} on white paper is reported as invisible`, async () => {
    const r = await run(onePage(shown + blended(mode, colour)));
    const f = hidden(r);
    assert.equal(f.length, 1, titles(r));
    assert.equal(f[0].title, 'Invisible text on page 1');
    assert.equal(f[0].severity, 'leak');
    assert.equal(f[0].recovered, SECRET);
  });
}

for (const mode of ['Normal', 'Multiply', 'Darken', 'Luminosity', 'HardLight']) {
  test(`black text in ${mode} shows and raises nothing`, async () => {
    const r = await run(onePage(shown + blended(mode)));
    assert.deepEqual(r.findings, [], titles(r));
  });
}

test('white text in Difference prints black on white paper and raises nothing', async () => {
  const r = await run(onePage(shown + blended('Difference', '1 g')));
  assert.deepEqual(r.findings, [], titles(r));
});

test('white text in Exclusion prints black too', async () => {
  const r = await run(onePage(shown + blended('Exclusion', '1 g')));
  assert.deepEqual(r.findings, [], titles(r));
});

test('black text in Difference is reported as invisible', async () => {
  const r = await run(onePage(shown + blended('Difference')));
  assert.equal(hidden(r).length, 1, titles(r));
  assert.equal(hidden(r)[0].recovered, SECRET);
});

test('black text in Screen over a dark box drawn before it shows and is not hidden text', async () => {
  const box = '0.1 0.1 0.4 rg 60 690 320 30 re f\n';
  const r = await run(onePage(shown + box + blended('Screen', '0.2 g')));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('blend mode reset to Normal before the line leaves it alone', async () => {
  const r = await run(onePage(shown + `q /Screen gs /Normal gs 0 g BT /F1 12 Tf 72 700 Td (${SECRET}) Tj ET Q\n`));
  assert.deepEqual(r.findings, [], titles(r));
});

test('blend mode ends with Q: the next line in Normal shows', async () => {
  const r = await run(onePage(shown + `q /Screen gs Q 0 g BT /F1 12 Tf 72 700 Td (${SECRET}) Tj ET\n`));
  assert.deepEqual(r.findings, [], titles(r));
});

test('Screen text inside an isolated group is not judged against the paper', async () => {
  // In an isolated group the text blends with nothing, so it paints black,
  // and the group is laid on the page normally.
  const r = await run(onePage(shown + 'q /G1 Do Q\n', { group: { content: blended('Screen'), isolated: true } }));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('Screen text inside a non-isolated group still blends with the paper', async () => {
  const r = await run(onePage(shown + 'q /G1 Do Q\n', { group: { content: blended('Screen'), isolated: false } }));
  assert.equal(hidden(r).length, 1, titles(r));
  assert.equal(hidden(r)[0].recovered, SECRET);
});
