// Acrobat keeps custom document properties (File > Properties > Custom) in
// the XMP block too, in the pdfx namespace. A tool that clears the Info
// dictionary but not XMP leaves them there, so blackbar reads them like the
// Info dictionary's own custom keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const NAME = 'Dana Whitlock';
const X = 72 + textWidth('Witness: ', 12);
const COVERED = text(72, 700, 12, `Witness: ${NAME}`) + box(X - 1, 696, textWidth(NAME, 12) + 2, 16) + text(72, 600, 12, 'The witness arrived at noon.');
const PLAIN = text(72, 700, 12, 'The committee met on Friday.');

const xmpPacket = (attrs, inner) => `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:pdfx="http://ns.adobe.com/pdfx/1.3/"
  ${attrs}>
${inner}
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

function build({ content = PLAIN, attrs = '', inner = '' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(stream('', content));
  const pagesN = pdf.reserve();
  const pageN = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const meta = pdf.add(stream('/Type /Metadata /Subtype /XML', xmpPacket(attrs, inner)));
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Metadata ${meta} 0 R >>`);
  return audit(pdf.bytes(`/Root ${cat} 0 R`), { pdfjs });
}
const of = (r, id) => r.findings.filter((f) => f.check === id);

test('custom properties in XMP are reported, as elements and as attributes', async () => {
  const r = await build({ attrs: 'pdfx:Department="Witness care"', inner: '<pdfx:Client>Okafor family</pdfx:Client>' });
  const f = of(r, 'metadata');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'XMP metadata names Client, Department');
  assert.equal(f[0].recovered, 'XMP Client: Okafor family\nXMP Department: Witness care');
});

test('a custom property name with an escaped space reads with the space', async () => {
  const r = await build({ inner: '<pdfx:Case_x0020_Officer>R. Okafor</pdfx:Case_x0020_Officer>' });
  assert.equal(of(r, 'metadata')[0]?.recovered, 'XMP Case Officer: R. Okafor');
});

test('tool keys, versions and dates in pdfx stay quiet', async () => {
  const r = await build({
    attrs: 'pdfx:SourceModified="D:20240311101500" pdfx:GTS_PDFXVersion="PDF/X-1:2001" pdfx:GTS_PDFXConformance="PDF/X-1a:2001"',
    inner: '<pdfx:Revision>21.0.0</pdfx:Revision><pdfx:Note>Untitled</pdfx:Note>',
  });
  assert.deepEqual(of(r, 'metadata'), []);
});

test('an XMP custom property naming the covered person is a leak', async () => {
  const r = await build({ content: COVERED, inner: '<pdfx:Client>Whitlock family trust</pdfx:Client>' });
  const f = of(r, 'outside');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Document property repeats hidden text');
  assert.equal(f[0].recovered, 'XMP Client: Whitlock family trust');
});

test('the service worker cache is renewed for the changed engine', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 188, 'cache version bumped for the XMP custom properties');
});
