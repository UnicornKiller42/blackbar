// bin/blackbar.mjs: SARIF output and GitHub Actions annotations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');
const ex = (name) => join(root, 'examples', name);
const IDS = ['under-box', 'unapplied', 'revisions', 'hidden', 'outside', 'metadata', 'attachments', 'widths'];

function run(args, env = {}) {
  return new Promise((resolve, reject) => {
    const base = { ...process.env, NO_COLOR: '', BLACKBAR_DEBUG: '' };
    delete base.GITHUB_ACTIONS;
    const child = spawn(process.execPath, [cli, ...args], { cwd: root, env: { ...base, ...env } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// Leak text recovered from case-file.pdf, to make sure SARIF never carries it.
async function recoveredLeaks() {
  const r = await run(['--json', '--show-recovered', ex('case-file.pdf')]);
  const [report] = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  const texts = report.findings.filter((f) => f.severity === 'leak').map((f) => f.recovered).filter(Boolean);
  assert.ok(texts.length > 0);
  return texts;
}

test('--format sarif prints a SARIF 2.1.0 log with one rule per check', async () => {
  const r = await run(['--format', 'sarif', ex('case-file.pdf'), ex('good.pdf')]);
  assert.equal(r.code, 1);
  const log = JSON.parse(r.stdout);
  assert.equal(log.version, '2.1.0');
  assert.equal(log.runs.length, 1);
  const { driver } = log.runs[0].tool;
  assert.equal(driver.name, 'blackbar');
  assert.deepEqual(driver.rules.map((x) => x.id), IDS);
  const anchors = new Set([...readFileSync(join(root, 'how-it-works.html'), 'utf8').matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
  for (const rule of driver.rules) {
    assert.ok(rule.shortDescription.text);
    const [base, anchor] = rule.helpUri.split('#');
    assert.equal(base, 'https://unicornkiller42.github.io/blackbar/how-it-works.html');
    assert.ok(anchors.has(anchor), `how-it-works.html has #${anchor}`);
  }

  const results = log.runs[0].results;
  const json = await run(['--json', ex('case-file.pdf'), ex('good.pdf')]);
  const findings = json.stdout.trim().split('\n').map((l) => JSON.parse(l)).flatMap((o) => o.findings.map((f) => ({ ...f, file: o.file })));
  assert.equal(results.length, findings.length);
  results.forEach((res, i) => {
    const f = findings[i];
    assert.equal(res.ruleId, f.check);
    assert.equal(driver.rules[res.ruleIndex].id, f.check);
    assert.equal(res.level, f.severity === 'leak' ? 'error' : 'warning');
    assert.ok(res.message.text.startsWith(f.title));
    assert.ok(res.message.text.includes(f.detail));
    const loc = res.locations[0].physicalLocation;
    assert.equal(loc.artifactLocation.uri, f.file);
    assert.ok(!('region' in loc));
    assert.equal(res.properties.page, f.page ?? undefined);
    assert.ok(!('recovered' in res.properties));
  });
  assert.ok(results.some((x) => x.level === 'error'));
  assert.ok(results.some((x) => x.level === 'warning'));
  assert.equal(log.runs[0].invocations[0].executionSuccessful, true);
});

test('SARIF leaves recovered text out unless --show-recovered is given', async () => {
  const texts = await recoveredLeaks();
  const plain = await run(['--format=sarif', ex('case-file.pdf')]);
  for (const t of texts) assert.ok(!plain.stdout.includes(t), `SARIF leaks ${JSON.stringify(t)}`);

  const shown = JSON.parse((await run(['--format', 'sarif', '--show-recovered', ex('case-file.pdf')])).stdout);
  const recovered = shown.runs[0].results.map((x) => x.properties.recovered).filter(Boolean);
  for (const t of texts) assert.ok(recovered.includes(t));
});

test('--sarif writes the log to a file next to the plain output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-sarif-'));
  try {
    const out = join(dir, 'out.sarif');
    const r = await run(['--sarif', out, ex('case-file.pdf'), 'does-not-exist.pdf']);
    assert.equal(r.code, 2);
    assert.match(r.stdout, /^5 leaks on 3 pages {2}examples\/case-file\.pdf/);
    const log = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(log.version, '2.1.0');
    assert.ok(log.runs[0].results.length > 0);
    const inv = log.runs[0].invocations[0];
    assert.equal(inv.executionSuccessful, false);
    assert.match(inv.toolExecutionNotifications[0].message.text, /does-not-exist\.pdf: No such file/);
    for (const t of await recoveredLeaks()) assert.ok(!readFileSync(out, 'utf8').includes(t));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--format json is the same as --json, and bad formats are usage errors', async () => {
  const a = await run(['--json', ex('good.pdf')]);
  const b = await run(['--format', 'json', ex('good.pdf')]);
  assert.equal(b.code, a.code);
  const strip = (out) => out.trim().split('\n').map((l) => { const o = JSON.parse(l); delete o.stats.ms; return o; });
  assert.deepEqual(strip(b.stdout), strip(a.stdout));
  assert.equal((await run(['--format', 'xml', ex('good.pdf')])).code, 2);
  assert.equal((await run(['--sarif', ex('good.pdf')])).code, 2, '--sarif swallowing the only path leaves no files');
});

test('in GitHub Actions each finding is printed as an escaped workflow command', async () => {
  const r = await run([ex('case-file.pdf'), 'does-not-exist.pdf'], { GITHUB_ACTIONS: 'true' });
  assert.equal(r.code, 2);
  const cmds = r.stdout.split('\n').filter((l) => l.startsWith('::'));
  const json = JSON.parse((await run(['--json', ex('case-file.pdf')])).stdout);
  assert.equal(cmds.length, json.findings.length + 1);
  for (const c of cmds) assert.match(c, /^::(error|warning) file=[^,:]+,title=[^,:]+::\S/);
  assert.equal(cmds.filter((c) => c.startsWith('::error file=examples/case-file.pdf,')).length,
    json.findings.filter((f) => f.severity === 'leak').length);
  // Titles with ":" and "," are escaped as properties.
  assert.ok(cmds.some((c) => c.includes('title=Attached file%3A readings.txt::')));
  assert.ok(cmds.some((c) => c.includes('title=Document properties name Author%2C Title::')));
  assert.ok(cmds.some((c) => c.startsWith('::error file=does-not-exist.pdf,title=blackbar could not read this file::No such file.')));
  for (const t of await recoveredLeaks()) assert.ok(!r.stdout.includes(t));
});

test('workflow command escaping follows GitHub rules', async () => {
  // Drive the escaping through a file name with every special character.
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-gha-'));
  try {
    const name = join(dir, 'a%b,c:d\re\nf.pdf');
    const r = await run([name], { GITHUB_ACTIONS: 'true' });
    assert.equal(r.code, 2);
    const cmd = r.stdout.split('\n').find((l) => l.startsWith('::error'));
    assert.ok(cmd, r.stdout);
    assert.ok(cmd.includes('a%25b%2Cc%3Ad%0De%0Af.pdf,title=blackbar could not read this file::'), cmd);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no workflow commands outside GitHub Actions or with machine output', async () => {
  const off = await run([ex('case-file.pdf')]);
  assert.ok(!/^::/m.test(off.stdout));
  const notTrue = await run([ex('case-file.pdf')], { GITHUB_ACTIONS: 'false' });
  assert.ok(!/^::/m.test(notTrue.stdout));
  const json = await run(['--json', ex('case-file.pdf')], { GITHUB_ACTIONS: 'true' });
  assert.ok(!/^::/m.test(json.stdout));
  const sarif = await run(['--format', 'sarif', ex('case-file.pdf')], { GITHUB_ACTIONS: 'true' });
  assert.ok(!/^::/m.test(sarif.stdout));
  JSON.parse(sarif.stdout);
});

test('no PDF found still writes a valid, empty SARIF log, and exits 2', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-nopdf-'));
  try {
    const out = join(dir, 'out.sarif');
    for (const args of [['--sarif', out, dir], ['--format', 'sarif', dir]]) {
      const r = await run(args);
      assert.equal(r.code, 2, args.join(' '));
      assert.equal(r.stderr, 'blackbar: no PDF files found in the given paths.\n');
      const log = JSON.parse(args[0] === '--sarif' ? readFileSync(out, 'utf8') : r.stdout);
      assert.equal(log.version, '2.1.0');
      assert.equal(log.runs.length, 1);
      assert.deepEqual(log.runs[0].results, []);
      const [inv] = log.runs[0].invocations;
      assert.equal(inv.executionSuccessful, false);
      assert.equal(inv.toolExecutionNotifications.length, 1);
      assert.equal(inv.toolExecutionNotifications[0].level, 'error');
      assert.match(inv.toolExecutionNotifications[0].message.text, /No PDF files were found/);
      if (args[0] === '--sarif') assert.equal(r.stdout, '');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the SARIF rule list covers every check the audit can emit', async () => {
  const { CHECKS } = await import('../src/audit.js');
  const r = await run(['--format', 'sarif', ex('good.pdf')]);
  const { rules } = JSON.parse(r.stdout).runs[0].tool.driver;
  const ids = rules.map((x) => x.id);
  assert.deepEqual(ids, CHECKS.map(([id]) => id));
  assert.deepEqual(rules.map((x) => x.name), CHECKS.map(([, name]) => name));
  // Every check id written into a finding in the engine has a rule.
  const src = readFileSync(join(root, 'src', 'audit.js'), 'utf8');
  const emitted = new Set([...src.matchAll(/\bcheck: '([a-z-]+)'/g)].map((m) => m[1]));
  assert.ok(emitted.size >= ids.length);
  for (const id of emitted) assert.ok(ids.includes(id), `no SARIF rule for check ${id}`);
  for (const rule of rules) {
    assert.ok(rule.fullDescription.text.startsWith(rule.shortDescription.text) || rule.fullDescription.text.length > rule.shortDescription.text.length);
    assert.ok(rule.help.text.startsWith(rule.fullDescription.text));
    for (const t of [rule.shortDescription.text, rule.fullDescription.text]) assert.ok(!/\bsafe/i.test(t), `${rule.id} says safe`);
  }
  // The rules name what their findings are about, as the page and README do:
  // a black form field is an Unapplied redaction, a script or document
  // property that repeats hidden text is Text outside the page.
  assert.match(rules.find((x) => x.id === 'unapplied').shortDescription.text, /form field/);
  const outside = rules.find((x) => x.id === 'outside').shortDescription.text;
  assert.match(outside, /\bscript\b/);
  assert.match(outside, /document property/);
  // Hidden text explains its newer kinds: layers, pictures and form fields.
  const hidden = rules.find((x) => x.id === 'hidden');
  assert.match(hidden.shortDescription.text, /form field/);
  assert.match(hidden.shortDescription.text, /faint/);
  assert.match(hidden.shortDescription.text, /letters draw nothing/);
  for (const word of [/switched off/, /picture/, /stencil/, /form field values? drawn white/, /form data/, /faint/, /Type3 font whose letters draw nothing/]) {
    assert.match(hidden.fullDescription.text, word);
  }
});
