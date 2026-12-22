// Document properties and XMP that repeat a word hidden under a box: the
// box hides the name on the page, but File > Properties still shows it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

const NAME = 'Dana Whitlock';
const X = 72 + textWidth('Witness: ', 12);
// The name under a black box, and a visible body line.
const COVERED = text(72, 700, 12, `Witness: ${NAME}`) + box(X - 1, 696, textWidth(NAME, 12) + 2, 16) + text(72, 600, 12, 'The witness arrived at noon.');

const xmpPacket = (inner) => `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
${inner}
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

function build({ content = COVERED, info = '', xmp = null } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const c = pdf.add(stream('', content));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const meta = xmp ? ` /Metadata ${pdf.add(stream('/Type /Metadata /Subtype /XML', xmpPacket(xmp)))} 0 R` : '';
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R${meta} >>`);
  const infoRef = info ? ` /Info ${pdf.add(`<< ${info} >>`)} 0 R` : '';
  return pdf.bytes(`/Root ${cat} 0 R${infoRef}`);
}

test('a document title that repeats a word hidden under a box is a leak', async () => {
  const r = await run(build({ info: '/Title (Interview with Whitlock) /Producer (Writer)' }));
  assert.equal(statuses(r)['under-box'], 'leak');
  const f = of(r, 'outside');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Document property repeats hidden text');
  assert.equal(f[0].recovered, 'Title: Interview with Whitlock');
  assert.doesNotMatch(f[0].detail, /whitlock/i);
  assert.equal(f[0].page, null);
  assert.equal(statuses(r).outside, 'leak');
  // The plain metadata warning stays as it was.
  assert.equal(statuses(r).metadata, 'warn');
});

test('an author or custom property naming the covered person is a leak', async () => {
  const r = await run(build({ info: '/Author (D. Whitlock) /Client (Whitlock family trust)' }));
  const f = of(r, 'outside');
  assert.deepEqual(
    f.map((x) => [x.severity, x.recovered]),
    [
      ['leak', 'Author: D. Whitlock'],
      ['leak', 'Client: Whitlock family trust'],
    ],
  );
});

test('an XMP description that repeats a hidden word is a leak', async () => {
  const r = await run(build({ xmp: '<dc:description><rdf:Alt><rdf:li xml:lang="x-default">Statement of Dana Whitlock</rdf:li></rdf:Alt></dc:description>' }));
  const f = of(r, 'outside');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].recovered, 'XMP description: Statement of Dana Whitlock');
});

test('a white word repeated in the title is a leak too', async () => {
  const content = text(72, 700, 12, 'Witness: ') + text(X, 700, 12, NAME, '1 g ') + text(72, 600, 12, 'The witness arrived at noon.');
  const r = await run(build({ content, info: '/Subject (Whitlock statement)' }));
  assert.equal(statuses(r).hidden, 'leak');
  const f = of(r, 'outside');
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, 'Subject: Whitlock statement');
});

test('properties that only repeat words shown in the open stay quiet', async () => {
  // The covered surname is printed again, visibly, in the heading: the
  // title gives nothing away. Words in the title no page shows ("draft")
  // are left to the metadata warning, not repeated as text outside the page.
  const content = text(72, 740, 12, 'Whitlock interview') + COVERED;
  const r = await run(build({ content, info: '/Title (Draft Whitlock interview) /Author (Paralegal team)', xmp: '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Draft memo</rdf:li></rdf:Alt></dc:title>' }));
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.deepEqual(of(r, 'outside'), []);
  assert.equal(statuses(r).outside, 'pass');
  assert.equal(statuses(r).metadata, 'warn');
});

test('properties on a file with nothing hidden stay a plain warning', async () => {
  const content = text(72, 700, 12, `Witness: ${NAME}`);
  const r = await run(build({ content, info: '/Title (Interview with Whitlock) /Keywords (deposition, Harlow)' }));
  assert.deepEqual(of(r, 'outside'), []);
  assert.equal(statuses(r).metadata, 'warn');
});
