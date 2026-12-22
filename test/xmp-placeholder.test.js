// A placeholder title such as Untitled names no one, in the XMP metadata as
// well as in the document properties.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, stream } from '../scripts/make-samples.mjs';

const xmpPacket = (inner) => `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">
${inner}
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

function withTitle(title) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(stream('', text(72, 700, 12, 'The committee met on Friday.')));
  const pagesN = pdf.reserve();
  const pageN = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const xmp = `<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${title}</rdf:li></rdf:Alt></dc:title>`;
  const meta = pdf.add(stream('/Type /Metadata /Subtype /XML', xmpPacket(xmp)));
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Metadata ${meta} 0 R >>`);
  const info = pdf.add(`<< /Title (${title}) /Producer (macOS Quartz PDFContext) >>`);
  return audit(pdf.bytes(`/Root ${cat} 0 R /Info ${info} 0 R`), { pdfjs });
}

test('a placeholder XMP title such as Untitled is not reported', async () => {
  for (const t of ['Untitled', 'Untitled 2', 'untitled-1']) {
    const r = await withTitle(t);
    assert.deepEqual(r.findings.filter((f) => f.check === 'metadata'), [], t);
    assert.equal(r.checks.find((c) => c.id === 'metadata').status, 'pass', t);
  }
});

test('a real XMP title is still reported', async () => {
  const r = await withTitle('Minutes for R. Okafor');
  const f = r.findings.filter((x) => x.check === 'metadata');
  assert.deepEqual(f.map((x) => x.title), ['Document properties name Title', 'XMP metadata names title']);
  assert.equal(f[1].recovered, 'XMP title: Minutes for R. Okafor');
});
