// Bidi embedding, override and isolate controls (U+202A-202E, U+2066-2069)
// reorder the text after them: a file name "invoice" + U+202E + "fdp.exe"
// reads as "invoiceexe.pdf", and the rest of its line turns round with it.
// Text from a PDF (file names, properties, comments, recovered text) shows
// them by name instead, as [U+202E].
const BIDI = /[‪-‮⁦-⁩]/g;

export const showBidi = (s) => String(s ?? '').replace(BIDI, (c) => `[U+${c.charCodeAt(0).toString(16).toUpperCase()}]`);
