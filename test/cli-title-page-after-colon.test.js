// The plain CLI output drops "on page N" from the end of a title whose
// colon follows a fixed label ("Scanned page: nothing readable under 1
// black bar on page 1"), as it does before the colon. A file name after the
// colon of "File attached to page N:" is still printed whole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pdf, scanned, stream } from '../scripts/make-samples.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, NO_COLOR: '', BLACKBAR_DEBUG: '' } });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
  });
}

async function plain(bytes) {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-colon-'));
  try {
    const path = join(dir, 'a.pdf');
    writeFileSync(path, bytes);
    return (await run([path])).stdout.split('\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('"on page N" at the end of a scanned-page title is dropped', async () => {
  const lines = await plain(scanned());
  const noise = lines.find((l) => /Scanned page: nothing readable/.test(l));
  assert.ok(noise, lines.join('\n'));
  assert.match(noise, /^ {2}p\.1 {4}warn {2}Scanned page: nothing readable under 1 black bar {2}\(fix:/);
});

test('a pinned file named "... on page N" is still printed whole', async () => {
  const pdf = new Pdf();
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const fs = pdf.add(`<< /Type /Filespec /F (draft on page 1) /UF (draft on page 1) /EF << /F ${pdf.add(stream('/Type /EmbeddedFile', 'notes'))} 0 R >> >>`);
  const pinned = pdf.add(`<< /Type /Annot /Subtype /FileAttachment /Rect [500 700 520 720] /FS ${fs} 0 R >>`);
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Contents ${pdf.add(stream('', ''))} 0 R /Annots [${pinned} 0 R] >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  const lines = await plain(pdf.bytes(`/Root ${cat} 0 R`));
  assert.ok(lines.some((l) => /^ {2}p\.1 {4}warn {2}File attached to page 1: draft on page 1 {2}\(fix:/.test(l)), lines.join('\n'));
});
