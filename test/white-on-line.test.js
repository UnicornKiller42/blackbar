// White text printed on a thick dark stroked line, such as a title bar drawn
// as one wide line (`24 w m l S`), a label on a thick road or arrow in a
// diagram, or a heading on the band of a thick frame, shows on the page. It
// must not be reported as hidden white text. White text with only bare
// paper, a white line, a thin rule or a see-through line under it is still
// hidden text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, textWidth } from '../scripts/make-samples.mjs';

function onePage(content) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(stream('', content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  pdf.set(
    pg,
    `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /ExtGState << /Faint << /CA 0.03 >> >> >> /Contents ${c} 0 R >>`,
  );
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const run = (content) => audit(onePage(content), { pdfjs });
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden');
const titles = (r) => r.findings.map((f) => f.title).join('; ');

const BODY = text(72, 600, 12, 'The parties settled the claim.');
const TITLE = 'Quarterly report for the board';
const white = (x, y, size, s) => `1 g BT /F1 ${size} Tf ${x} ${y} Td (${s}) Tj ET 0 g\n`;

test('white text on a thick dark line drawn as a title bar raises nothing', async () => {
  const r = await run(BODY + '0.1 0.2 0.5 RG 24 w 60 704 m 552 704 l S\n' + white(72, 699, 14, TITLE));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('white text on the band of a thick black frame raises nothing', async () => {
  const r = await run(BODY + '0 G 30 w 80 680 400 40 re S\n' + white(90, 716, 12, 'Header in white on the frame'));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('white text on a thick slanted line drawn with it raises nothing', async () => {
  // A diagram label on a 20 pt arrow at 30 degrees, set along the arrow.
  const r = await run(
    BODY +
      'q 0.866 0.5 -0.5 0.866 150 300 cm 0.2 0.2 0.2 RG 20 w 0 0 m 300 0 l S Q\n' +
      `1 g BT /F1 12 Tf 0.866 0.5 -0.5 0.866 150 300 Tm 20 -4 Td (Data flows to the archive) Tj ET 0 g\n`,
  );
  assert.deepEqual(hidden(r), [], titles(r));
});

test('white text on a block of thin black lines laid edge to edge raises nothing', async () => {
  let lines = '0 G 1 w\n';
  for (let k = 0; k < 18; k++) lines += `60 ${690.5 + k} m 552 ${690.5 + k} l S\n`;
  const r = await run(BODY + lines + white(72, 695, 12, TITLE));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('white text on bare paper is still white text', async () => {
  const r = await run(BODY + white(72, 699, 14, TITLE));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'White text on page 1');
  assert.equal(f[0].recovered, TITLE);
});

test('white text running off the end of a dark line: only the words past it are reported', async () => {
  const end = (72 + textWidth('Quarterly report ', 14)).toFixed(2);
  const r = await run(BODY + `0 G 24 w 60 704 m ${end} 704 l S\n` + white(72, 699, 14, 'Quarterly report hidden appendix wording'));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'White text on page 1');
  assert.doesNotMatch(f[0].recovered, /Quarterly/);
  assert.equal(f[0].recovered, 'hidden appendix wording');
});

test('white text on a white line is still a leak, reported once as a cover-up', async () => {
  const r = await run(BODY + '1 G 24 w 60 704 m 552 704 l S\n' + white(72, 699, 14, TITLE));
  assert.deepEqual(hidden(r), [], titles(r));
  assert.deepEqual(r.findings.filter((f) => f.severity === 'leak').map((f) => f.title), ['White text on a white line on page 1']);
});

test('white text on a thin or faint line, or inside a thick frame, is still white text', async () => {
  const cases = {
    'thin rule': '0 G 1 w 60 704 m 552 704 l S\n' + white(72, 699, 14, TITLE),
    'inside a thick frame, clear of its border': '0 G 30 w 80 600 400 120 re S\n' + white(110, 655, 14, TITLE),
    'faint line': '/Faint gs 0 G 24 w 60 704 m 552 704 l S\n' + white(72, 699, 14, TITLE),
  };
  for (const [name, content] of Object.entries(cases)) {
    const f = hidden(await run(BODY + content));
    assert.equal(f.length, 1, `${name}: ${f.map((x) => x.title).join('; ')}`);
    assert.equal(f[0].title, 'White text on page 1', name);
  }
});
