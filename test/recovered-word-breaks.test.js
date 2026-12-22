// Recovered text keeps words and lines apart when each one is drawn as a
// run of its own (its own Td or BT, no space glyph between them), as many
// PDF writers place text. Before, the words under a box ran together.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, textWidth, box } from '../scripts/make-samples.mjs';

function onePage(content, keys = '') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pg = pdf.add(`<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] ${keys} /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add('<< /Type /Catalog /Pages 4 0 R >>');
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const wq = textWidth('Quinn', 12);
const recovered = async (content, keys) => {
  const r = await audit(onePage(content, keys), { pdfjs });
  return r.findings.filter((f) => f.check === 'under-box').map((f) => f.recovered);
};

test('words placed with Td under a box are kept apart', async () => {
  const content = `BT /F1 12 Tf 100 300 Td (Quinn) Tj ${wq + 4} 0 Td (Arbor) Tj ET\n` + box(98, 297, 2 * wq + 10, 13);
  assert.deepEqual(await recovered(content), ['Quinn Arbor']);
});

test('words in separate text objects under a box are kept apart', async () => {
  const content = `BT /F1 12 Tf 100 300 Td (Quinn) Tj ET BT /F1 12 Tf ${100 + wq + 4} 300 Td (Arbor) Tj ET\n` + box(98, 297, 2 * wq + 10, 13);
  assert.deepEqual(await recovered(content), ['Quinn Arbor']);
});

test('two lines under one box are kept apart', async () => {
  const content = 'BT /F1 12 Tf 100 300 Td (Quinn) Tj 0 -14 Td (Arbor) Tj ET\n' + box(98, 283, wq + 4, 28);
  assert.deepEqual(await recovered(content), ['Quinn Arbor']);
});

test('a word drawn in pieces that touch stays one word', async () => {
  const content = `BT /F1 12 Tf 100 300 Td (Qu) Tj ${textWidth('Qu', 12)} 0 Td (inn) Tj ET\n` + box(98, 297, wq + 4, 13);
  assert.deepEqual(await recovered(content), ['Quinn']);
});

test('sideways words placed with Td are kept apart, letters are not', async () => {
  const content = `q 0 1 -1 0 612 0 cm BT /F1 12 Tf 100 300 Td (Qu) Tj ${textWidth('Qu', 12)} 0 Td (inn) Tj ${textWidth('inn', 12) + 4} 0 Td (Arbor) Tj ET\n` + box(98, 297, 2 * wq + 10, 13) + 'Q\n';
  assert.deepEqual(await recovered(content, '/Rotate 270'), ['Quinn Arbor']);
});
