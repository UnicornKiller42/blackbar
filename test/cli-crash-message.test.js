// The crash handler cleaned the whole stack, then turned every \x0a back into
// a line break to keep the stack frames on lines of their own. That undid the
// cleaning of the message too: a newline from a file name, or a literal \x0a,
// in a crash message started a new line, and with it a workflow command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');
const ex = (name) => join(root, 'examples', name);

test('a crash message stays on one line while its stack frames keep theirs', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'blackbar-crash-')));
  try {
    const pre = join(dir, 'pre.mjs');
    writeFileSync(pre, "process.cwd = () => { throw new Error('bad a\\n::error::fake and \\\\x0a::warning::lit'); };\n");
    const r = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', pathToFileURL(pre).href, cli, ex('good.pdf')], { cwd: root, env: { ...process.env, GITHUB_ACTIONS: '' } });
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr }));
    });
    assert.equal(r.code, 2);
    const lines = r.stderr.trimEnd().split('\n');
    assert.equal(lines[0], 'blackbar: Error: bad a\\x0a::error::fake and \\x0a::warning::lit');
    assert.ok(lines.length > 1);
    for (const line of lines.slice(1)) assert.match(line, /^ {4}at /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
