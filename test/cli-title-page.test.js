// The plain CLI output drops "on page N" from a title, since its first
// column already gives the page, but never from a name the file supplies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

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

// A page with a name under a box, a file attached to the document and one
// pinned to the page, both named with "on page" in them.
function build() {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const name = 'Quinn Arbor';
  const content = text(72, 700, 12, `Filed by ${name} today.`) + box(72 + textWidth('Filed by ', 12) - 1, 696, textWidth(name, 12) + 2, 16);
  const file = (n) => pdf.add(`<< /Type /Filespec /F (${n}) /UF (${n}) /EF << /F ${pdf.add(stream('/Type /EmbeddedFile', 'notes'))} 0 R >> >>`);
  const pinned = pdf.add(`<< /Type /Annot /Subtype /FileAttachment /Rect [500 700 520 720] /FS ${file('draft on page 1.txt')} 0 R >>`);
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${pdf.add(stream('', content))} 0 R /Annots [${pinned} 0 R] >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Names << /EmbeddedFiles << /Names [(a) ${file('minutes on page 3.txt')} 0 R] >> >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('names with "on page N" in them are printed whole', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-title-'));
  try {
    const path = join(dir, 'a.pdf');
    writeFileSync(path, build());
    const { code, stdout } = await run([path]);
    assert.equal(code, 1);
    const lines = stdout.split('\n');
    assert.ok(lines.some((l) => /^ {2}p\.1 {4}leak {2}Text under a black box {2}\(fix:/.test(l)), stdout);
    assert.ok(lines.some((l) => /^ {2}file {3}warn {2}Attached file: minutes on page 3\.txt {2}\(fix:/.test(l)), stdout);
    assert.ok(lines.some((l) => /^ {2}p\.1 {4}warn {2}File attached to page 1: draft on page 1\.txt {2}\(fix:/.test(l)), stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
