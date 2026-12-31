// A box widths finding gives its count in its title and its text, so the web
// page and the Markdown report don't add "Fits about N characters." after it
// a third time. A finding whose text doesn't give the count still gets the note.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import * as app from '../src/app.js';

const file = (name) => new URL(`../examples/${name}`, import.meta.url);

test('a real box widths finding states its count once in its text', async () => {
  const report = await audit(new Uint8Array(readFileSync(file('case-file.pdf'))), { pdfjs });
  const widths = report.findings.filter((f) => f.check === 'widths');
  assert.ok(widths.length > 0, 'the case file has box widths findings');
  const md = app.buildReportText({ name: 'case-file.pdf', sha256: '0'.repeat(64), date: new Date(0), report });
  assert.ok(!md.includes('Fits about'), 'no repeated note in the report');
  for (const f of widths) {
    assert.equal(app.charsNote(f), '', f.title);
    const count = app.plural(f.chars, 'character');
    assert.ok(md.split(`about ${count}`).length - 1 >= 2, 'title and text still give the count');
  }
});

test('a finding whose text leaves out the count still gets the note', () => {
  assert.equal(app.charsNote({ chars: 6, detail: 'A short box narrows down who it is.' }), 'Fits about 6 characters.');
  assert.equal(app.charsNote({ chars: 1 }), 'Fits about 1 character.');
  assert.equal(app.charsNote({ chars: 9, detail: 'Room for about 19 characters.' }), 'Fits about 9 characters.');
  assert.equal(app.charsNote({ detail: 'No count here.' }), '');
});
