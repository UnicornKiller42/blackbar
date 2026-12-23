// Custom properties read from XMP (Acrobat's pdfx namespace) are bounded and
// their names are decoded with care: a file with thousands of them, an
// escape that decodes to a control character or half a surrogate pair, a
// very long name, or a date in XMP's own form must not make noise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, stream } from '../scripts/make-samples.mjs';

const xmpPacket = (inner) => `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:pdfx="http://ns.adobe.com/pdfx/1.3/">
${inner}
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

function build(inner) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(stream('', text(72, 700, 12, 'The committee met on Friday.')));
  const pagesN = pdf.reserve();
  const pageN = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const meta = pdf.add(stream('/Type /Metadata /Subtype /XML', xmpPacket(inner)));
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Metadata ${meta} 0 R >>`);
  return audit(pdf.bytes(`/Root ${cat} 0 R`), { pdfjs });
}
const meta = (r) => r.findings.filter((f) => f.check === 'metadata');

test('thousands of custom properties in XMP are read up to a cap and the rest counted', async () => {
  let inner = '';
  for (let i = 0; i < 3000; i++) inner += `<pdfx:Prop${i}>value ${i}</pdfx:Prop${i}>\n`;
  const [f] = meta(await build(inner));
  const lines = f.recovered.split('\n');
  assert.ok(lines.length <= 50, `${lines.length} lines`);
  assert.ok(f.title.length < 1000, `title of ${f.title.length} characters`);
  assert.match(f.title, /and \d+ more$/);
});

test('an escape that decodes to a control character or half a surrogate pair is kept as written', async () => {
  const [f] = meta(await build('<pdfx:Case_x000A_Officer>R. Okafor</pdfx:Case_x000A_Officer><pdfx:S_xD800_T>Ward 4</pdfx:S_xD800_T><pdfx:A_x00ZZ_B>Kiln</pdfx:A_x00ZZ_B>'));
  assert.equal(f.recovered, 'XMP Case_x000A_Officer: R. Okafor\nXMP S_xD800_T: Ward 4\nXMP A_x00ZZ_B: Kiln');
});

test('a very long custom property name is cut', async () => {
  const name = 'L'.repeat(5000);
  const [f] = meta(await build(`<pdfx:${name}>Okafor</pdfx:${name}>`));
  assert.ok(f.title.length < 200, `title of ${f.title.length} characters`);
  assert.match(f.recovered, /^XMP L+…: Okafor$/);
});

test('a date in XMP form stays quiet like a PDF date', async () => {
  assert.deepEqual(meta(await build('<pdfx:Reviewed>2024-03-11T10:15:00+01:00</pdfx:Reviewed><pdfx:Signed>2024-03-11T09:00:00.000Z</pdfx:Signed>')), []);
});

test('the service worker cache is renewed for the bounded XMP reader', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 189, 'cache version bumped for the bounded XMP reader');
});
