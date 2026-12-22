// The SARIF note for a file blackbar could not read names the file. Results
// already show bidi controls in a file name by name, as [U+202E], so GitHub
// does not turn the rest of the line round; the note carried them raw, so
// "x" + U+202E + "fdp.exe.pdf" read as a different name in the run's notes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/blackbar.mjs', import.meta.url));

function run(args) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, NO_COLOR: '', BLACKBAR_DEBUG: '' };
    delete env.GITHUB_ACTIONS;
    const child = spawn(process.execPath, [cli, ...args], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('SARIF: bidi controls in the name of an unreadable file are shown by name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-sarif-'));
  try {
    const file = join(dir, 'x‮fdp.exe.pdf');
    writeFileSync(file, 'not a pdf at all');
    const r = await run(['--format', 'sarif', file]);
    assert.equal(r.code, 2);
    const [note] = JSON.parse(r.stdout).runs[0].invocations[0].toolExecutionNotifications;
    assert.ok(!/[‪-‮⁦-⁩]/.test(note.message.text), note.message.text);
    assert.match(note.message.text, /x\[U\+202E\]fdp\.exe\.pdf: /);
    // The location is a URI, which keeps the name exactly.
    assert.match(note.locations[0].physicalLocation.artifactLocation.uri, /x%E2%80%AEfdp\.exe\.pdf$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
