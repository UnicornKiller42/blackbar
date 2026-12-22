// A file sealed with encryption pdf.js can't open, such as certificate
// security (Adobe.PubSec, for named recipients) or a vendor's own handler,
// is refused for its encryption, not called damaged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { plainError } from '../src/app.js';
import { Pdf, text, stream } from '../scripts/make-samples.mjs';

function sealed(encrypt) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesN = pdf.reserve();
  const c = pdf.add(stream('', text(72, 700, 12, 'Account holder Quinn Arbor')));
  const page = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  const enc = pdf.add(encrypt);
  return pdf.bytes(`/Root ${cat} 0 R /Encrypt ${enc} 0 R /ID [<0707> <0707>]`);
}

const HANDLERS = {
  certificate: '<< /Filter /Adobe.PubSec /SubFilter /adbe.pkcs7.s5 /V 4 /R 4 /Length 128 /CF << /DefaultCryptFilter << /CFM /AESV2 /Recipients [<3082>] >> >> /StmF /DefaultCryptFilter /StrF /DefaultCryptFilter >>',
  vendor: '<< /Filter /FOPN_foweb /V 1 /R 2 >>',
  'unknown algorithm': '<< /Filter /Standard /V 3 /R 3 /Length 128 /O <00> /U <00> /P -4 >>',
};

for (const [kind, dict] of Object.entries(HANDLERS)) {
  test(`${kind} encryption is named as such, not as damage`, async () => {
    await assert.rejects(audit(sealed(dict), { pdfjs }), (err) => {
      assert.match(err.message, /encrypted in a way blackbar can't open/);
      assert.doesNotMatch(err.message, /damaged/);
      assert.equal(plainError(err), err.message, 'shown as is in the app');
      return true;
    });
  });
}
