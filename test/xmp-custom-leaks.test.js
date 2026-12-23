// Custom properties in XMP that repeat a hidden word are leaks wherever they
// sit: past the 40 listed under Metadata, and under a prefix other than
// pdfx bound to Acrobat's pdfx namespace.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const NAME = 'Dana Whitlock';
const X = 72 + textWidth('Witness: ', 12);
const COVERED = text(72, 700, 12, `Witness: ${NAME}`) + box(X - 1, 696, textWidth(NAME, 12) + 2, 16) + text(72, 600, 12, 'The witness arrived at noon.');

const xmpPacket = (inner) => `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:pdfx="http://ns.adobe.com/pdfx/1.3/" xmlns:cp="http://ns.adobe.com/pdfx/1.3/" xmlns:other="http://example.com/other/">
${inner}
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

function build(inner) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(stream('', COVERED));
  const pagesN = pdf.reserve();
  const pageN = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const meta = pdf.add(stream('/Type /Metadata /Subtype /XML', xmpPacket(inner)));
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Metadata ${meta} 0 R >>`);
  return audit(pdf.bytes(`/Root ${cat} 0 R`), { pdfjs });
}
const of = (r, id) => r.findings.filter((f) => f.check === id);

test('a custom property past the 40 listed that names the covered person is still a leak', async () => {
  let inner = '';
  for (let i = 0; i < 40; i++) inner += `<pdfx:Note${i}>filler ${i}</pdfx:Note${i}>`;
  const r = await build(`${inner}<pdfx:Client>Whitlock family trust</pdfx:Client>`);
  assert.match(of(r, 'metadata')[0].title, /and 1 more$/);
  const leaks = of(r, 'outside').filter((f) => f.severity === 'leak');
  assert.deepEqual(leaks.map((f) => f.recovered), ['XMP Client: Whitlock family trust']);
});

test('a custom property under another prefix bound to the pdfx namespace is read', async () => {
  const r = await build('<cp:Client>Whitlock family trust</cp:Client><other:Client>Okafor</other:Client>');
  assert.deepEqual(of(r, 'metadata').map((f) => f.recovered), ['XMP Client: Whitlock family trust']);
  assert.deepEqual(of(r, 'outside').map((f) => f.recovered), ['XMP Client: Whitlock family trust']);
});

test('the service worker cache is renewed for the XMP custom property leaks', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 199, 'cache version bumped for the XMP custom property leaks');
});
