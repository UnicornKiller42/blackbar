// The plain CLI output's page column is as wide as the file's longest page
// label, so a finding on page 1000 lines up with one on page 1, and the
// recovered text under it lines up with the severity column.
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

// 1000 pages: a name under a box on the first and the last, the rest blank.
function build(count) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const name = 'Quinn Arbor';
  const leak = pdf.add(stream('', text(72, 700, 12, `Filed by ${name} today.`) + box(72 + textWidth('Filed by ', 12) - 1, 696, textWidth(name, 12) + 2, 16)));
  const blank = pdf.add(stream('', ''));
  const kids = [];
  for (let i = 1; i <= count; i++) {
    const contents = i === 1 || i === count ? leak : blank;
    kids.push(`${pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${contents} 0 R >>`)} 0 R`);
  }
  pdf.set(pagesN, `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${count} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('page 1000 lines up with page 1 in the plain output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-column-'));
  try {
    const path = join(dir, 'a.pdf');
    writeFileSync(path, build(1000));
    const { code, stdout } = await run(['--show-recovered', path]);
    assert.equal(code, 1, stdout);
    const lines = stdout.split('\n');
    assert.ok(lines.some((l) => /^ {2}p\.1 {5}leak {2}Text under a black box {2}\(fix:/.test(l)), stdout);
    assert.ok(lines.some((l) => /^ {2}p\.1000 {2}leak {2}Text under a black box {2}\(fix:/.test(l)), stdout);
    const recovered = lines.filter((l) => l.includes('| Quinn Arbor'));
    assert.equal(recovered.length, 2, stdout);
    for (const l of recovered) assert.equal(l.indexOf('|'), '  p.1000  '.length, stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
