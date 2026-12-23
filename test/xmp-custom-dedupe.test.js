// Acrobat writes a custom document property to both the Info dictionary and
// the XMP block (pdfx namespace). One with the same name and value in both
// is listed once under Metadata; one whose XMP copy differs is still listed,
// marked as differing, since a stale copy left in XMP is what blackbar is for.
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

const xmpPacket = (inner) => `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:pdfx="http://ns.adobe.com/pdfx/1.3/">
${inner}
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

function build({ content = PLAIN, info = '', inner = '' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(stream('', content));
  const pagesN = pdf.reserve();
  const pageN = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const meta = pdf.add(stream('/Type /Metadata /Subtype /XML', xmpPacket(inner)));
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Metadata ${meta} 0 R >>`);
  const infoRef = info ? ` /Info ${pdf.add(`<< ${info} >>`)} 0 R` : '';
  return audit(pdf.bytes(`/Root ${cat} 0 R${infoRef}`), { pdfjs });
}
const of = (r, id) => r.findings.filter((f) => f.check === id);
const lines = (r) => of(r, 'metadata').flatMap((f) => f.recovered.split('\n'));

test('a custom property in both the Info dictionary and XMP with the same value is listed once', async () => {
  const label = 'MSIP_Label_1b2c3d4e-0000-4abc-9def-0123456789ab_Name';
  const r = await build({
    info: `/Client (Okafor family) /Department (Witness care) /${label} (Confidential) /Case#20Officer (R. Okafor)`,
    inner: `<pdfx:Client>Okafor family</pdfx:Client><pdfx:Department>Witness care</pdfx:Department><pdfx:${label}>Confidential</pdfx:${label}><pdfx:Case_x0020_Officer>R. Okafor</pdfx:Case_x0020_Officer>`,
  });
  assert.deepEqual(lines(r).sort(), [`${label}: Confidential`, 'Case Officer: R. Okafor', 'Client: Okafor family', 'Department: Witness care'].sort());
  assert.deepEqual(of(r, 'metadata').map((f) => f.title), [`Document properties name Client, Department, ${label}, Case Officer`]);
});

test('names are compared without regard to case', async () => {
  const r = await build({ info: '/client (Okafor family)', inner: '<pdfx:Client>Okafor family</pdfx:Client>' });
  assert.deepEqual(lines(r), ['client: Okafor family']);
});

test('an XMP copy that differs from the Info dictionary is still listed, marked as differing', async () => {
  const r = await build({
    info: '/Client (Beta Holdings) /Department (Witness care)',
    inner: '<pdfx:Client>Okafor family</pdfx:Client><pdfx:Department>Witness care</pdfx:Department>',
  });
  const [doc, xmp] = of(r, 'metadata');
  assert.equal(doc.recovered, 'Client: Beta Holdings\nDepartment: Witness care');
  assert.equal(xmp.title, 'XMP metadata names Client');
  assert.equal(xmp.recovered, 'XMP Client: Okafor family (differs from the document properties)');
});

test('an XMP copy is listed in full when the Info dictionary has none', async () => {
  const r = await build({ info: '/Department (Witness care)', inner: '<pdfx:Client>Okafor family</pdfx:Client><pdfx:Department>Witness care</pdfx:Department>' });
  assert.deepEqual(of(r, 'metadata').map((f) => f.recovered), ['Department: Witness care', 'XMP Client: Okafor family']);
});

test('a property in both naming the covered person raises one leak', async () => {
  const r = await build({ content: COVERED, info: '/Client (Whitlock family trust)', inner: '<pdfx:Client>Whitlock family trust</pdfx:Client>' });
  const f = of(r, 'outside');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Document property repeats hidden text');
  assert.equal(f[0].recovered, 'Client: Whitlock family trust');
});

test('a stale XMP copy naming the covered person is a leak of its own', async () => {
  const r = await build({ content: COVERED, info: '/Client (Beta Holdings)', inner: '<pdfx:Client>Whitlock family trust</pdfx:Client>' });
  const f = of(r, 'outside').filter((x) => x.severity === 'leak');
  assert.deepEqual(f.map((x) => x.recovered), ['XMP Client: Whitlock family trust']);
});

test('the service worker cache is renewed for the deduplicated custom properties', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 190, 'cache version bumped for the deduplicated custom properties');
});
