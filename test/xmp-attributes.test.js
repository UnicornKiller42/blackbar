// XMP writes a simple property either as an element or, in its compact
// form, as an attribute of rdf:Description (as Adobe's XMP toolkit does).
// pdf.js reads only the elements, so blackbar reads the attributes itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, stream } from '../scripts/make-samples.mjs';

const xmpPacket = (attrs, inner = '') => `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/"
  xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
  ${attrs}>
${inner}
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

function withXmp(attrs, inner) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(stream('', text(72, 700, 12, 'The committee met on Friday.')));
  const pagesN = pdf.reserve();
  const pageN = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const meta = pdf.add(stream('/Type /Metadata /Subtype /XML', xmpPacket(attrs, inner)));
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Metadata ${meta} 0 R >>`);
  return audit(pdf.bytes(`/Root ${cat} 0 R`), { pdfjs });
}

test('XMP properties written as attributes are reported', async () => {
  const r = await withXmp('pdf:Keywords="Okafor; witness &amp; family" photoshop:AuthorsPosition=\'Case officer\' xmp:CreatorTool="Microsoft Word"');
  const f = r.findings.filter((x) => x.check === 'metadata');
  assert.deepEqual(f.map((x) => x.title), ['XMP metadata names keywords, author position']);
  assert.equal(f[0].recovered, 'XMP keywords: Okafor; witness & family\nXMP author position: Case officer');
});

test('an attribute and an element of the same property are reported once', async () => {
  const r = await withXmp('pdf:Keywords="Okafor"', '<pdf:Keywords>Okafor</pdf:Keywords>');
  const f = r.findings.filter((x) => x.check === 'metadata');
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, 'XMP keywords: Okafor');
});

test('placeholder and tool attributes stay quiet', async () => {
  const r = await withXmp('pdf:Producer="Acrobat Distiller 21.0" xmp:CreatorTool="Adobe InDesign 18.0" rdf:about=""', '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Untitled</rdf:li></rdf:Alt></dc:title>');
  assert.deepEqual(r.findings.filter((x) => x.check === 'metadata'), []);
});
