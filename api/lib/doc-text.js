'use strict';
/**
 * Text out of an uploaded document, for the Mathis Library.
 *
 *   detectType(buffer, filename) → { kind, contentType } | { error }
 *   extractText(buffer, { kind, filename, timeMs? })
 *       → Promise<{ pages: [{ page, text }], thin, warnings, pageCount }>
 *         or throws an Error whose message is plain English, fit to show.
 *         A PDF's also carries pageSizes ([[width, height] in points, as
 *         shown] per page read) and drawing: true when its pages are 11 × 17
 *         in or larger and look like a drawing (many paths, little text)
 *         rather than a big-page text document (looksLikeDrawing), and
 *         timedOut: true when a shorter `timeMs` stopped it before its last
 *         page
 *   extractLayout(buffer, { maxPages, timeMs })
 *       → Promise<{ pageCount, pages: [{ page, width, height, rotate,
 *         items: [{ str, x, y, w, h, angle }], counts }], timedOut }>:
 *         every text run of a PDF's first pages with its position and size,
 *         for the plan reader's first pass (./mathis-plan-sheet.js)
 *   chunkPages(pages, { size }) → [{ chunkNo, page, body }]
 *
 * Kinds: 'pdf', 'docx', 'xlsx', 'pptx', 'csv', 'txt', 'md', 'image'. An image's
 * contentType comes from its own bytes (image/jpeg, image/png, image/webp,
 * image/gif).
 *
 * `page` is the page of a PDF, the slide of a presentation and the sheet of a
 * workbook, counted from 1 — and null where a file has no pages a reader would
 * recognise (Word, CSV, TXT, MD), rather than a number that would mislead.
 * A PDF's pages are all listed, blank ones with text '', so pages.length is its
 * page count. `thin` means the text layer is too thin to be the document (an
 * image, or a scanned PDF): the caller hands it to doc-ocr.js. `pageCount` is
 * the number of pages, slides or sheets, or null.
 *
 * Nothing here trusts the file. The type is decided by the bytes as well as by
 * the name, and a mismatch is refused. Office files are read with a small zip
 * reader whose inflating is capped in total (a zip bomb stops at the cap, not
 * at the machine's memory) and in entries; their XML is read by a tokenizer
 * that never interprets a DOCTYPE or expands an entity beyond XML's five and
 * numeric references. Control characters are stripped, the kept text is
 * capped, and a malformed file ends in an Error with a sentence a person can
 * act on — never in a crash.
 *
 * PDF text comes from unpdf (a serverless build of pdf.js, no native code, no
 * dependencies). It is ESM-only, so it is loaded with import() on first use.
 * pdf.js takes ownership of a plain Uint8Array it is given, so it is always
 * handed a fresh copy, and one document proxy serves the whole read. That
 * read runs in a child process this one watches and stops — on memory, on
 * time and on the page count — because pdf.js trusts the file in ways an
 * upload can't be trusted (see the PDF section).
 */

const zlib = require('zlib');
const fs = require('fs');
const { fork } = require('child_process');

// ── Limits ──────────────────────────────────────────────────────────────────
// Everything an Office file may inflate to, across all the entries read. Real
// workbooks and decks of 20 MB unpack to a fraction of this; a bomb hits it.
const MAX_INFLATED_BYTES = 60 * 1024 * 1024;
// Entries in a zip's central directory. A 500-slide deck with pictures is a
// couple of thousand.
const MAX_ZIP_ENTRIES = 10000;
// Text kept per document. Past this the rest is dropped and a warning says so.
const MAX_TEXT_CHARS = 1500000;
// Below this many non-space characters per page on average, a PDF's text
// layer is not the document — it is a scan, or close to one.
const THIN_CHARS_PER_PAGE = 40;
const DEFAULT_CHUNK_CHARS = 1800;
// PDF pages read per extractText call, so a document past the text cap stops
// being read once the cap is reached.
const PDF_BATCH = 50;
// The PDF readers running in this process (one child process each) may hold
// this much memory between them; past it the biggest is stopped and its file
// refused. Real PDFs read in a fraction of it.
const PDF_MEMORY_BYTES = 400 * 1024 * 1024;
// A PDF read is stopped after this long, keeping the pages read so far. The
// finish request has 300 s in all; this leaves room for a scan read and the
// writes after it.
const PDF_READ_MS = 120000;
// Pages a PDF may have. pdf.js believes a page count it can't disprove, so a
// 600-byte file can claim a billion; past this the file is refused unread.
const PDF_MAX_PAGES = 20000;
// The reader's own JavaScript heap (decoded streams sit outside it, which is
// why its memory is watched from here as well).
const PDF_HEAP_MB = 384;
// How often the readers' memory is looked at.
const PDF_WATCH_MS = 20;
// A reader stopped for memory while others ran beside it (it fitted alone)
// is tried once more on its own: it waits at most this long for the others
// to finish, and reads started meanwhile wait for it as long.
const PDF_RETRY_WAIT_MS = 30000;
// …and only with at least this much of its time left.
const PDF_RETRY_MIN_MS = 5000;
// Columns laid out in place in a spreadsheet row; cells past it are named.
const MAX_ROW_COLUMNS = 512;

// ── Types ───────────────────────────────────────────────────────────────────
const CT = {
  pdf:  'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv:  'text/csv',
  txt:  'text/plain',
  md:   'text/markdown',
};

// What the library takes, by extension. `contentType` for an image is what
// the name claims; detectType replaces it with what the bytes are.
const TYPES = [
  { ext: 'pdf',      kind: 'pdf',   contentType: CT.pdf,  label: 'PDF' },
  { ext: 'docx',     kind: 'docx',  contentType: CT.docx, label: 'Word document' },
  { ext: 'xlsx',     kind: 'xlsx',  contentType: CT.xlsx, label: 'Excel workbook' },
  { ext: 'pptx',     kind: 'pptx',  contentType: CT.pptx, label: 'PowerPoint presentation' },
  { ext: 'csv',      kind: 'csv',   contentType: CT.csv,  label: 'CSV' },
  { ext: 'txt',      kind: 'txt',   contentType: CT.txt,  label: 'Text' },
  { ext: 'md',       kind: 'md',    contentType: CT.md,   label: 'Markdown' },
  { ext: 'markdown', kind: 'md',    contentType: CT.md,   label: 'Markdown' },
  { ext: 'jpg',      kind: 'image', contentType: 'image/jpeg', label: 'JPG picture' },
  { ext: 'jpeg',     kind: 'image', contentType: 'image/jpeg', label: 'JPG picture' },
  { ext: 'png',      kind: 'image', contentType: 'image/png',  label: 'PNG picture' },
  { ext: 'webp',     kind: 'image', contentType: 'image/webp', label: 'WEBP picture' },
  { ext: 'gif',      kind: 'image', contentType: 'image/gif',  label: 'GIF picture' },
];
const BY_EXT = new Map(TYPES.map(t => [t.ext, t]));
const KINDS = new Set(TYPES.map(t => t.kind));
const ACCEPT = TYPES.map(t => '.' + t.ext).join(',');
const SUPPORTED_SENTENCE = 'The library takes PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx), CSV, TXT and MD files, and JPG, PNG, WEBP or GIF pictures.';
const HEIC_MSG = 'HEIC photos can’t be read. Save it as JPG (on an iPhone: Settings › Camera › Formats › Most Compatible, or share it as JPEG) and upload that.';

// Formats people will try, with what to do instead.
const REFUSED = (() => {
  const m = {};
  const set = (exts, msg) => exts.forEach(e => { m[e] = msg; });
  set(['doc', 'dot', 'dotx', 'docm', 'dotm'], ext => `.${ext} files can’t be read. Open it in Word, choose File › Save As › Word Document (.docx), and upload that.`);
  set(['xls', 'xlsm', 'xlsb', 'xlt', 'xltx', 'xltm'], ext => `.${ext} files can’t be read. Open it in Excel, choose File › Save As › Excel Workbook (.xlsx), and upload that.`);
  set(['ppt', 'pptm', 'pps', 'ppsx', 'ppsm', 'pot', 'potx', 'potm'], ext => `.${ext} files can’t be read. Open it in PowerPoint, choose File › Save As › PowerPoint Presentation (.pptx), and upload that.`);
  set(['heic', 'heif'], () => HEIC_MSG);
  set(['tif', 'tiff', 'bmp'], ext => `.${ext} pictures can’t be read. Save it as PNG or JPG (or as a PDF) and upload that.`);
  set(['svg'], () => 'SVG drawings can’t be read. Save it as PNG or PDF and upload that.');
  set(['rtf', 'odt', 'pages', 'wpd', 'wps'], ext => `.${ext} files can’t be read. Save it as a Word document (.docx) or a PDF and upload that.`);
  set(['ods', 'numbers'], ext => `.${ext} files can’t be read. Save it as an Excel workbook (.xlsx) or CSV and upload that.`);
  set(['odp', 'key'], ext => `.${ext} files can’t be read. Save it as a PowerPoint presentation (.pptx) or a PDF and upload that.`);
  set(['htm', 'html', 'mht', 'mhtml', 'xhtml'], () => 'Web pages can’t be added as they are. Print or save the page as a PDF and upload that.');
  set(['eml', 'msg'], () => 'Emails can’t be added as they are. Print or save the email as a PDF and upload that.');
  set(['zip', '7z', 'rar', 'gz', 'tgz', 'tar'], () => 'Archives can’t be added. Unpack it and upload the files inside one at a time.');
  set(['dwg', 'dxf', 'dgn'], () => 'Drawings can’t be read in that format. Export the drawing as a PDF and upload that.');
  set(['json', 'xml', 'log', 'tsv', 'tab'], ext => `.${ext} files can’t be added as they are. Save it as .txt (or .csv for a table) and upload that.`);
  return m;
})();

// What a file's bytes say it is, for messages.
const WHAT = {
  pdf:   'a PDF',
  docx:  'a Word document (.docx)',
  xlsx:  'an Excel workbook (.xlsx)',
  pptx:  'a PowerPoint presentation (.pptx)',
  zip:   'a zip archive',
  ole:   'an old-format Office file (.doc, .xls or .ppt) or a password-protected one',
  jpeg:  'a JPG picture',
  png:   'a PNG picture',
  gif:   'a GIF picture',
  webp:  'a WEBP picture',
  heic:  'a HEIC photo',
  tiff:  'a TIFF picture',
  bmp:   'a BMP picture',
  gzip:  'a compressed archive',
  rtf:   'an RTF document',
  text:  'plain text',
  binary: 'binary data, not text',
};
// The extension to rename to, for a mismatch the library could read.
const RENAME_TO = { pdf: 'pdf', docx: 'docx', xlsx: 'xlsx', pptx: 'pptx', jpeg: 'jpg', png: 'png', gif: 'gif', webp: 'webp', text: 'txt' };
const IMAGE_SNIFF = { jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };
const OFFICE = new Set(['docx', 'xlsx', 'pptx']);
const OLD_NAME = { docx: '.doc', xlsx: '.xls', pptx: '.ppt' };
const TEXT_KINDS = new Set(['csv', 'txt', 'md']);

// ── Errors ──────────────────────────────────────────────────────────────────
/** An Error whose message is written for the person who uploaded the file. */
function userError(message, cause) {
  const e = new Error(message);
  e.userFacing = true;
  if (cause) e.cause = cause;
  return e;
}

// ── Small helpers ───────────────────────────────────────────────────────────
function toBuffer(b) {
  if (Buffer.isBuffer(b)) return b;
  if (b instanceof Uint8Array) return Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  if (b instanceof ArrayBuffer) return Buffer.from(b);
  return null;
}

/** The last path segment of a name a browser sent (C:\fakepath\x.pdf → x.pdf). */
function baseName(filename) {
  const s = String(filename == null ? '' : filename).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const cut = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return (cut >= 0 ? s.slice(cut + 1) : s).replace(/[\s.]+$/, '');
}

function extOf(filename) {
  const n = baseName(filename);
  const dot = n.lastIndexOf('.');
  return dot > 0 ? n.slice(dot + 1).toLowerCase() : '';
}

/**
 * Text as data: lone surrogates repaired, line ends unified, control
 * characters (C0 except tab and newline, DEL, C1, BOMs) removed, trailing
 * space trimmed from lines and runs of blank lines collapsed. Postgres refuses
 * a NUL in TEXT outright, so this runs on everything before it is stored.
 */
function cleanText(s) {
  if (s == null) return '';
  let t = String(s);
  if (typeof t.toWellFormed === 'function') t = t.toWellFormed();
  t = t.replace(/\r\n?|[\u000b\u000c\u2028\u2029]/g, '\n')
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f\ufeff\ufffe\uffff]/g, '')
    .replace(/[ \t\u00a0]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
  return t.trim();
}

const nonSpace = s => s.replace(/\s+/g, '').length;
const fmtInt = n => Number(n).toLocaleString('en-US');

// ── Type detection ──────────────────────────────────────────────────────────
/** By name alone — what 'start' can check before a byte has arrived. */
function typeFromName(filename) {
  const name = baseName(filename);
  if (!name) return { error: 'The file has no name.' };
  const ext = extOf(name);
  if (!ext) return { error: `“${name}” has no extension (like .pdf or .docx), so its type can’t be told. ${SUPPORTED_SENTENCE}` };
  const t = BY_EXT.get(ext);
  if (t) return { kind: t.kind, contentType: t.contentType };
  const refused = REFUSED[ext];
  return { error: refused ? refused(ext) : `.${ext} files can’t be added to the library. ${SUPPORTED_SENTENCE}` };
}

const startsWith = (buf, bytes, at = 0) => buf.length >= at + bytes.length && bytes.every((b, i) => buf[at + i] === b);
const ascii = (buf, at, len) => buf.toString('latin1', at, at + len);

/** What the bytes are, as far as the library cares. */
function sniff(buf) {
  if (!buf.length) return 'empty';
  if (ascii(buf, 0, 5) === '%PDF-') return 'pdf';
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04]) || startsWith(buf, [0x50, 0x4b, 0x05, 0x06])) return 'zip';
  if (startsWith(buf, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return 'ole';
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (ascii(buf, 0, 6) === 'GIF87a' || ascii(buf, 0, 6) === 'GIF89a') return 'gif';
  if (ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 4) === 'WEBP') return 'webp';
  if (ascii(buf, 4, 4) === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|avif)$/.test(ascii(buf, 8, 4))) return 'heic';
  if (startsWith(buf, [0x49, 0x49, 0x2a, 0x00]) || startsWith(buf, [0x4d, 0x4d, 0x00, 0x2a])) return 'tiff';
  if (startsWith(buf, [0x1f, 0x8b])) return 'gzip';
  if (ascii(buf, 0, 5) === '{\\rtf') return 'rtf';
  // A byte-order mark says text outright (UTF-16 text is full of NULs).
  if (startsWith(buf, [0xef, 0xbb, 0xbf]) || startsWith(buf, [0xff, 0xfe]) || startsWith(buf, [0xfe, 0xff])) return 'text';
  if (ascii(buf, 0, 2) === 'BM' && buf.length > 26 && buf.readUInt32LE(2) === buf.length) return 'bmp';
  // Text has next to no control bytes (tab, newlines and ESC aside); binary
  // data is about one byte in eleven. A stray NUL in a long log stays text.
  const head = buf.subarray(0, 65536);
  let ctl = 0;
  for (let i = 0; i < head.length; i++) {
    const b = head[i];
    if (b < 9 || (b > 13 && b < 32 && b !== 27)) ctl++;
  }
  return ctl > head.length * 0.01 ? 'binary' : 'text';
}

function mismatch(name, ext, what) {
  const to = RENAME_TO[what];
  const tail = to
    ? ` Rename it to end in .${to} and upload it again.`
    : ` ${SUPPORTED_SENTENCE}`;
  return { error: `“${name}” is named .${ext} but it is really ${WHAT[what] || 'something else'}.${tail}` };
}

/**
 * The type of an upload, from its bytes and its name together. A name the
 * bytes contradict is refused — with one exception: among pictures, a PNG
 * saved as .jpg (common from phones and the web) is taken as the PNG it is,
 * since the content type then comes from the bytes and nothing is misread.
 */
function detectType(buffer, filename) {
  const name = baseName(filename);
  const byName = typeFromName(name);
  if (byName.error) return byName;
  const buf = toBuffer(buffer);
  if (!buf || !buf.length) return { error: `“${name}” is empty.` };
  const ext = extOf(name);
  const want = byName.kind;
  const what = sniff(buf);

  if (want === 'pdf') {
    // pdf.js accepts a header anywhere in the first kilobyte.
    if (what === 'pdf' || buf.subarray(0, 1024).includes('%PDF-')) return { kind: 'pdf', contentType: CT.pdf };
    return mismatch(name, ext, officeWhat(buf, what));
  }

  if (OFFICE.has(want)) {
    if (what === 'ole') {
      return { error: `“${name}” can’t be opened: it is password-protected, or it is an old ${OLD_NAME[want]} file renamed to .${ext}. Remove the password, or open it and save it as .${want}, then upload it again.` };
    }
    if (what !== 'zip') return mismatch(name, ext, what);
    let office;
    try { office = officeKind(new Zip(buf)); }
    catch (e) { return { error: e.userFacing ? `“${name}”: ${e.message}` : damagedMessage(want) }; }
    if (!office) return { error: `“${name}” is a zip archive, not ${WHAT[want]}. ${SUPPORTED_SENTENCE}` };
    if (office.kind !== want) return mismatch(name, ext, office.kind);
    return { kind: want, contentType: CT[want] };
  }

  if (want === 'image') {
    if (IMAGE_SNIFF[what]) return { kind: 'image', contentType: IMAGE_SNIFF[what] };
    if (what === 'heic') return { error: HEIC_MSG };
    return mismatch(name, ext, officeWhat(buf, what));
  }

  // csv, txt, md — the bytes cannot tell these apart, so the name decides.
  if (what === 'text') return { kind: want, contentType: CT[want] };
  return mismatch(name, ext, officeWhat(buf, what));
}

/** A zip that is really a Word/Excel/PowerPoint file is named as such. */
function officeWhat(buf, what) {
  if (what !== 'zip') return what;
  try { const o = officeKind(new Zip(buf)); return o ? o.kind : 'zip'; } catch (_) { return 'zip'; }
}

function damagedMessage(kind) {
  const app = { docx: 'Word', xlsx: 'Excel', pptx: 'PowerPoint' }[kind] || 'the program that made it';
  return `This file is damaged — its contents can’t be unpacked. Open it in ${app}, save a fresh copy, and upload that.`;
}

// ── Zip ─────────────────────────────────────────────────────────────────────
// Just enough of the format for Office files: the central directory, stored
// and deflated entries, no zip64, no encryption, no spanning.
const zipDamaged = () => userError('This file is damaged — its zip structure can’t be read. Open it in the program that made it, save a fresh copy, and upload that.');
const zipTooBig = () => userError(`This file unpacks to more than ${MAX_INFLATED_BYTES / 1048576} MB, which is more than the library reads. Split it into smaller files and upload those.`);

class Zip {
  constructor(buf) {
    this.buf = buf;
    this.budget = MAX_INFLATED_BYTES;
    this.entries = new Map();
    this.lower = new Map();
    this._readCentralDirectory();
  }

  _readCentralDirectory() {
    const buf = this.buf;
    if (buf.length < 22) throw zipDamaged();
    let eocd = -1;
    const stop = Math.max(0, buf.length - 22 - 0xffff);
    for (let i = buf.length - 22; i >= stop; i--) {
      if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) { eocd = i; break; }
    }
    if (eocd < 0) throw zipDamaged();
    const count = buf.readUInt16LE(eocd + 10);
    const cdSize = buf.readUInt32LE(eocd + 12);
    const cdOff = buf.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
      throw userError('This file uses a zip format too large for the library (zip64). Save a smaller copy and upload that.');
    }
    if (count > MAX_ZIP_ENTRIES) throw userError(`This file holds ${fmtInt(count)} parts, more than the library reads (${fmtInt(MAX_ZIP_ENTRIES)}). Split it into smaller files and upload those.`);
    if (cdOff + cdSize > eocd) throw zipDamaged();
    let p = cdOff;
    for (let n = 0; n < count; n++) {
      if (p + 46 > eocd || buf.readUInt32LE(p) !== 0x02014b50) throw zipDamaged();
      const flags = buf.readUInt16LE(p + 8);
      const method = buf.readUInt16LE(p + 10);
      const compSize = buf.readUInt32LE(p + 20);
      const size = buf.readUInt32LE(p + 24);
      const nameLen = buf.readUInt16LE(p + 28);
      const extraLen = buf.readUInt16LE(p + 30);
      const commentLen = buf.readUInt16LE(p + 32);
      const localOff = buf.readUInt32LE(p + 42);
      const nameEnd = p + 46 + nameLen;
      if (nameEnd > eocd) throw zipDamaged();
      const name = buf.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, nameEnd).replace(/\\/g, '/').replace(/^\/+/, '');
      // The first of two entries with one name wins; a second is ignored.
      if (!this.entries.has(name)) {
        const e = { name, flags, method, compSize, size, localOff };
        this.entries.set(name, e);
        const lc = name.toLowerCase();
        if (!this.lower.has(lc)) this.lower.set(lc, e);
      }
      p = nameEnd + extraLen + commentLen;
    }
  }

  /** OPC part names are case-insensitive; zip names are not. */
  _entry(name) {
    return this.entries.get(name) || this.lower.get(String(name).toLowerCase()) || null;
  }

  has(name) { return !!this._entry(name); }

  /** The entry's bytes, or null when there is no such entry. */
  read(name) {
    const e = this._entry(name);
    if (!e) return null;
    if (e.flags & 0x1) throw userError('This file is password-protected. Open it, remove the password, save it, and upload it again.');
    const raw = this._raw(e);
    let out;
    if (e.method === 0) {
      if (raw.length > this.budget) throw zipTooBig();
      out = raw;
    } else if (e.method === 8) {
      if (this.budget <= 0) throw zipTooBig();
      try {
        out = zlib.inflateRawSync(raw, { maxOutputLength: this.budget });
      } catch (err) {
        if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError)) throw zipTooBig();
        throw zipDamaged();
      }
    } else {
      throw userError('This file is compressed in a way the library can’t unpack. Open it, save a fresh copy, and upload that.');
    }
    this.budget -= out.length;
    return out;
  }

  /** The entry as text (UTF-8, or UTF-16 with a byte-order mark), or null. */
  text(name) {
    const b = this.read(name);
    return b ? bytesToText(b) : null;
  }

  /**
   * As much of an entry as the remaining budget allows: { text, truncated }
   * or null when there is no such entry. For a part whose beginning is worth
   * having on its own — a worksheet's first rows — where read() would refuse
   * the whole file. The inflate streams and stops at the budget, so a bomb
   * costs the budget and no more.
   */
  async textPrefix(name) {
    const e = this._entry(name);
    if (!e) return null;
    if (e.flags & 0x1) throw userError('This file is password-protected. Open it, remove the password, save it, and upload it again.');
    if (this.budget <= 0) return { text: '', truncated: true };
    const raw = this._raw(e);
    const limit = this.budget;
    if (e.method === 0) {
      const buf = raw.subarray(0, Math.min(raw.length, limit));
      this.budget -= buf.length;
      return { text: bytesToText(buf), truncated: raw.length > limit };
    }
    if (e.method !== 8) throw userError('This file is compressed in a way the library can’t unpack. Open it, save a fresh copy, and upload that.');
    const { buf, truncated } = await new Promise((resolve, reject) => {
      const inf = zlib.createInflateRaw();
      const parts = [];
      let total = 0, done = false;
      const finish = (v, err) => { if (done) return; done = true; if (err) reject(err); else resolve(v); };
      inf.on('data', c => {
        if (done) return;
        if (total + c.length > limit) {
          // More than the budget: keep what fits and stop inflating.
          parts.push(c.subarray(0, limit - total));
          total = limit;
          inf.destroy();
          finish({ buf: Buffer.concat(parts), truncated: true });
        } else { parts.push(c); total += c.length; }
      });
      inf.on('end', () => finish({ buf: Buffer.concat(parts), truncated: false }));
      inf.on('error', () => finish(null, zipDamaged()));
      inf.end(raw);
    });
    this.budget -= buf.length;
    return { text: bytesToText(buf), truncated };
  }

  /** An entry's compressed bytes, bounds-checked. */
  _raw(e) {
    const buf = this.buf;
    const lo = e.localOff;
    if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== 0x04034b50) throw zipDamaged();
    const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
    const end = start + e.compSize;
    if (end > buf.length) throw zipDamaged();
    return buf.subarray(start, end);
  }
}

function bytesToText(b) {
  if (b[0] === 0xff && b[1] === 0xfe) return b.toString('utf16le', 2);
  if (b[0] === 0xfe && b[1] === 0xff) return Buffer.from(b.subarray(2, 2 + ((b.length - 2) & ~1))).swap16().toString('utf16le');
  const s = b.toString('utf8');
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** A target from a .rels file, as a part name: relative to the source's folder. */
function resolvePart(baseDir, target) {
  let t = String(target || '');
  try { t = decodeURIComponent(t); } catch (_) { /* keep as written */ }
  t = t.replace(/\\/g, '/');
  const joined = t.startsWith('/') ? t.slice(1) : (baseDir ? baseDir + '/' : '') + t;
  const out = [];
  for (const seg of joined.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop(); else out.push(seg);
  }
  return out.join('/');
}
const dirOf = part => (part.includes('/') ? part.slice(0, part.lastIndexOf('/')) : '');
const relsPathFor = part => {
  const d = dirOf(part);
  return (d ? d + '/' : '') + '_rels/' + part.slice(part.lastIndexOf('/') + 1) + '.rels';
};

/** id → { type, target } for a part's relationships (external ones left out). */
function readRels(zip, relsPath, baseDir) {
  const map = new Map();
  const xml = zip.text(relsPath);
  if (!xml) return map;
  scanXml(xml, {
    open(n, a) {
      if (n !== 'Relationship') return;
      if ((attr(a, 'TargetMode') || '').toLowerCase() === 'external') return;
      const id = attr(a, 'Id');
      if (id) map.set(id, { type: attr(a, 'Type') || '', target: resolvePart(baseDir, attr(a, 'Target')) });
    },
  });
  return map;
}

/** Which Office file a zip is, and where its main part lives, or null. */
function officeKind(zip) {
  let main = null;
  for (const r of readRels(zip, '_rels/.rels', '').values()) {
    if (/\/officeDocument$/.test(r.type)) { main = r.target; break; }
  }
  let type = '';
  const ct = main && zip.text('[Content_Types].xml');
  if (ct) {
    const want = '/' + main.toLowerCase();
    scanXml(ct, {
      open(n, a) {
        if (n === 'Override' && (attr(a, 'PartName') || '').toLowerCase() === want) type = attr(a, 'ContentType') || '';
      },
    });
  }
  const family = t => (/wordprocessingml|ms-word/i.test(t) ? 'docx'
    : /spreadsheetml|ms-excel/i.test(t) ? 'xlsx'
      : /presentationml|ms-powerpoint/i.test(t) ? 'pptx' : null);
  let kind = type ? family(type) : null;
  if (!kind && main) kind = /^word\//i.test(main) ? 'docx' : /^xl\//i.test(main) ? 'xlsx' : /^ppt\//i.test(main) ? 'pptx' : null;
  if (!kind || !main || !zip.has(main)) {
    // No usable package relationships: the parts every generator uses.
    const known = [['docx', 'word/document.xml'], ['xlsx', 'xl/workbook.xml'], ['pptx', 'ppt/presentation.xml']];
    const hit = known.find(([, part]) => zip.has(part));
    if (!hit) return null;
    [kind, main] = hit;
  }
  return { kind, main };
}

// ── XML ─────────────────────────────────────────────────────────────────────
/**
 * Walks XML calling h.open(localName, attrs), h.close(localName) and
 * h.text(raw, isCdata), until it ends or a handler sets h.stop. It is a
 * tokenizer, not a parser: a DOCTYPE, comment
 * or processing instruction is skipped without being read, so no entity is
 * ever defined, fetched or expanded. Linear in the input, whatever it holds.
 */
function scanXml(xml, h) {
  const n = xml.length;
  let pos = 0;
  while (pos < n && !h.stop) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) { if (h.text) h.text(xml.slice(pos), false); break; }
    if (lt > pos && h.text) h.text(xml.slice(pos, lt), false);
    const c1 = xml.charCodeAt(lt + 1);
    if (c1 === 33) { // <!
      if (xml.startsWith('<!--', lt)) { const e = xml.indexOf('-->', lt + 4); pos = e < 0 ? n : e + 3; continue; }
      if (xml.startsWith('<![CDATA[', lt)) {
        const e = xml.indexOf(']]>', lt + 9);
        if (h.text) h.text(xml.slice(lt + 9, e < 0 ? n : e), true);
        pos = e < 0 ? n : e + 3;
        continue;
      }
      const e = xml.indexOf('>', lt + 2); pos = e < 0 ? n : e + 1; continue;
    }
    if (c1 === 63) { const e = xml.indexOf('?>', lt + 2); pos = e < 0 ? n : e + 2; continue; } // <?
    // An element tag ends at the first '>' outside quotes. An unclosed quote
    // falls back to the first '>' — which can happen at most once per quote
    // character, so the scan stays linear.
    let end = -1, q = 0;
    for (let k = lt + 1; k < n; k++) {
      const c = xml.charCodeAt(k);
      if (q) { if (c === q) q = 0; } else if (c === 62) { end = k; break; } else if (c === 34 || c === 39) q = c;
    }
    if (end < 0) { end = xml.indexOf('>', lt + 1); if (end < 0) break; }
    let inner = xml.slice(lt + 1, end);
    const closing = inner.charCodeAt(0) === 47;
    if (closing) inner = inner.slice(1);
    let self = false;
    if (inner.charCodeAt(inner.length - 1) === 47) { self = true; inner = inner.slice(0, -1); }
    const sp = inner.search(/\s/);
    const qname = sp < 0 ? inner : inner.slice(0, sp);
    const local = qname.slice(qname.indexOf(':') + 1);
    if (closing) { if (h.close) h.close(local); } else {
      if (h.open) h.open(local, sp < 0 ? '' : inner.slice(sp));
      if (self && h.close) h.close(local);
    }
    pos = end + 1;
  }
}

/** XML's five entities and numeric references; anything else stays as written. */
function decodeXml(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|lt|gt|amp|quot|apos);/g, (m, g) => {
    switch (g) {
      case 'lt': return '<';
      case 'gt': return '>';
      case 'amp': return '&';
      case 'quot': return '"';
      case 'apos': return '\'';
      default: {
        const cp = g[1] === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
        if (!Number.isFinite(cp) || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '';
        return String.fromCodePoint(cp);
      }
    }
  });
}

const ATTR_RE = new Map();
/** An unprefixed attribute's decoded value, or null. */
function attr(attrs, name) {
  if (!attrs) return null;
  let re = ATTR_RE.get(name);
  if (!re) {
    re = new RegExp('(?:^|\\s)' + name.replace(/[.\-]/g, '\\$&') + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')');
    ATTR_RE.set(name, re);
  }
  const m = re.exec(attrs);
  return m ? decodeXml(m[1] !== undefined ? m[1] : m[2]) : null;
}
/** A relationship id attribute (r:id, whatever its prefix), or null. */
function relId(attrs) {
  const m = /(?:^|\s)[\w.\-]+:id\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attrs || '');
  return m ? decodeXml(m[1] !== undefined ? m[1] : m[2]) : null;
}

/** Excel's own escape for characters XML cannot carry: _x000D_ and so on. */
const decodeExcelEscapes = s => (s.indexOf('_x') < 0 ? s
  : s.replace(/_x([0-9A-Fa-f]{4})_/g, (m, h) => String.fromCharCode(parseInt(h, 16))));

/**
 * The text of a WordprocessingML or DrawingML part (a Word body, a slide):
 * runs of text, tabs and breaks, one line per paragraph, and tables as rows
 * with cells joined by " | ". Fallback content (a second copy of a drawing for
 * old readers), moved-from text and deleted text are left out; text stays text.
 */
function ooxmlText(xml) {
  const out = [];
  const tables = [];
  let inText = 0, skip = 0, tabStops = 0, field = 0;
  const top = () => tables[tables.length - 1];
  const inCell = () => { const t = top(); return !!(t && t.cell); };
  const push = s => {
    const t = top();
    if (!t) out.push(s); else if (t.cell) t.cell.push(s);
  };
  const cellText = parts => parts.join('').replace(/\s*\n\s*/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
  scanXml(xml, {
    open(n, a) {
      if (n === 'Fallback' || n === 'moveFrom') { skip++; return; }
      if (skip) return;
      switch (n) {
        case 't': inText++; break;
        case 'tabs': case 'tabLst': tabStops++; break;
        case 'tab': case 'ptab': if (!tabStops) push(inCell() ? ' ' : '\t'); break;
        case 'br': case 'cr': push(inCell() ? ' ' : '\n'); break;
        case 'noBreakHyphen': push('-'); break;
        case 'fld': if ((attr(a, 'type') || '') === 'slidenum') field++; break;
        case 'tbl': tables.push({ rows: [], row: null, cell: null }); break;
        case 'tr': if (top()) top().row = []; break;
        case 'tc': if (top()) top().cell = []; break;
        default: break;
      }
    },
    close(n) {
      if (n === 'Fallback' || n === 'moveFrom') { if (skip) skip--; return; }
      if (skip) return;
      switch (n) {
        case 't': if (inText) inText--; break;
        case 'tabs': case 'tabLst': if (tabStops) tabStops--; break;
        case 'fld': if (field) field--; break;
        case 'p': push(inCell() ? ' ' : '\n'); break;
        case 'tc': { const t = top(); if (t && t.cell) { if (t.row) t.row.push(cellText(t.cell)); t.cell = null; } break; }
        case 'tr': { const t = top(); if (t && t.row) { t.rows.push(t.row); t.row = null; } break; }
        case 'tbl': {
          const t = tables.pop();
          if (t) {
            const rows = t.rows.filter(r => r.some(c => c)).map(r => r.join(' | '));
            if (rows.length) push(rows.join('\n') + '\n');
          }
          break;
        }
        default: break;
      }
    },
    text(s, cdata) {
      if (inText > 0 && !skip && !field) push(cdata ? s : decodeXml(s));
    },
  });
  return out.join('');
}

// ── Word ────────────────────────────────────────────────────────────────────
function extractDocx(zip, main) {
  const xml = zip.text(main);
  if (xml == null) throw userError('This Word document has no body to read. Open it in Word, save a fresh copy, and upload that.');
  let text = ooxmlText(xml);
  const rels = readRels(zip, relsPathFor(main), dirOf(main));
  for (const [kindRe, heading] of [[/\/footnotes$/, 'Footnotes'], [/\/endnotes$/, 'Endnotes']]) {
    for (const r of rels.values()) {
      if (!kindRe.test(r.type)) continue;
      const notes = cleanText(ooxmlText(zip.text(r.target) || ''));
      if (notes) text += `\n\n${heading}:\n${notes}`;
    }
  }
  return { pages: [{ page: null, text }], pageCount: null };
}

// ── PowerPoint ──────────────────────────────────────────────────────────────
function extractPptx(zip, main) {
  const xml = zip.text(main);
  if (xml == null) throw userError('This presentation has no slides list. Open it in PowerPoint, save a fresh copy, and upload that.');
  const rels = readRels(zip, relsPathFor(main), dirOf(main));
  const ids = [];
  scanXml(xml, { open(n, a) { if (n === 'sldId') { const id = relId(a); if (id) ids.push(id); } } });
  const pages = [];
  ids.forEach((id, i) => {
    const rel = rels.get(id);
    const slideXml = rel ? zip.text(rel.target) : null;
    if (slideXml == null) { pages.push({ page: i + 1, text: '' }); return; }
    const root = /<(?:[\w.\-]+:)?sld\b([^>]*)>/.exec(slideXml);
    const hidden = !!(root && attr(root[1], 'show') === '0');
    let text = ooxmlText(slideXml);
    const slideRels = readRels(zip, relsPathFor(rel.target), dirOf(rel.target));
    for (const r of slideRels.values()) {
      if (!/\/notesSlide$/.test(r.type)) continue;
      const notes = cleanText(ooxmlText(zip.text(r.target) || ''));
      if (notes) text += `\n\nSpeaker notes:\n${notes}`;
    }
    pages.push({ page: i + 1, text: (hidden ? '(Hidden slide)\n' : '') + text });
  });
  return { pages, pageCount: ids.length };
}

// ── Excel ───────────────────────────────────────────────────────────────────
// Built-in number formats that show a date or time.
const BUILTIN_DATE = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 57, 58]);
const BUILTIN_TIME = new Set([18, 19, 20, 21, 32, 33, 45, 46, 47, 55, 56]);
const BUILTIN_PERCENT = new Set([9, 10]);

function formatKind(code) {
  // Quoted text, escapes and [colour]/[$-409] sections say nothing about the
  // value; [h]/[mm]/[ss] (elapsed time) do.
  const c = String(code || '').replace(/"[^"]*"/g, '').replace(/\\./g, '').replace(/_./g, '').replace(/\*./g, '')
    .replace(/\[(?![hms]+\])[^\]]*\]/gi, '').toLowerCase();
  if (!c || c === 'general' || c === '@') return null;
  const hasDate = /[dy]/.test(c) || /(^|[^h:])m{3,}/.test(c);
  const hasTime = /[hs]/.test(c) || /am\/pm|a\/p/.test(c);
  if (hasDate) return hasTime ? 'datetime' : 'date';
  if (hasTime) return 'time';
  if (c.includes('%')) return 'percent';
  return null;
}

function parseStyles(xml) {
  const custom = new Map();
  const xf = [];
  let inCellXfs = 0;
  if (xml) {
    scanXml(xml, {
      open(n, a) {
        if (n === 'numFmt') custom.set(Number(attr(a, 'numFmtId')), attr(a, 'formatCode') || '');
        else if (n === 'cellXfs') inCellXfs++;
        else if (n === 'xf' && inCellXfs) xf.push(Number(attr(a, 'numFmtId') || 0));
      },
      close(n) { if (n === 'cellXfs' && inCellXfs) inCellXfs--; },
    });
  }
  const memo = new Map();
  return function kindOf(styleIndex) {
    const id = xf[Number(styleIndex) || 0];
    if (id == null) return null;
    if (memo.has(id)) return memo.get(id);
    let k = null;
    if (custom.has(id)) k = formatKind(custom.get(id));
    else if (BUILTIN_DATE.has(id)) k = 'date';
    else if (BUILTIN_TIME.has(id)) k = id === 22 ? 'datetime' : 'time';
    else if (BUILTIN_PERCENT.has(id)) k = 'percent';
    memo.set(id, k);
    return k;
  };
}

function parseSharedStrings(xml) {
  const out = [];
  if (!xml) return out;
  let cur = null, inT = 0, inRPh = 0;
  scanXml(xml, {
    open(n) { if (n === 'si') cur = []; else if (n === 'rPh') inRPh++; else if (n === 't') inT++; },
    close(n) {
      if (n === 'si') { out.push(cur ? decodeExcelEscapes(cur.join('')) : ''); cur = null; }
      else if (n === 'rPh') { if (inRPh) inRPh--; } else if (n === 't') { if (inT) inT--; }
    },
    text(s, cdata) { if (cur && inT > 0 && !inRPh) cur.push(cdata ? s : decodeXml(s)); },
  });
  return out;
}

const pad2 = n => String(n).padStart(2, '0');
function excelDate(serial, kind, date1904) {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2958465) return null;
  if (kind === 'time') {
    // A time of day, or an elapsed time ([h]:mm) that can pass 24 hours.
    const mins = Math.round(serial * 1440);
    return `${pad2(Math.floor(mins / 60))}:${pad2(mins % 60)}`;
  }
  // 1900 system: day 1 is 1900-01-01 and Excel counts a 29 February 1900 that
  // never was, so from day 61 on the epoch is 1899-12-30.
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, serial < 61 ? 31 : 30);
  const d = new Date(epoch + Math.round(serial * 86400) * 1000);
  if (isNaN(d)) return null;
  const day = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  if (kind === 'date') return day;
  return `${day} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

function formatNumber(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v).trim();
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toPrecision(12)));
}

function colIndex(ref) {
  const m = /^([A-Za-z]{1,3})/.exec(ref || '');
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
function colName(i) {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function cellValue(cell, ss, styleKind, date1904) {
  const v = cell.v.trim();
  switch (cell.t) {
    case 's': { const i = parseInt(v, 10); return Number.isInteger(i) && ss[i] != null ? ss[i] : ''; }
    case 'inlineStr': return decodeExcelEscapes(cell.is);
    case 'str': return decodeExcelEscapes(cell.v);
    case 'b': return v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : v;
    case 'e': return v;
    case 'd': return v;
    default: {
      if (v === '') return '';
      const n = Number(v);
      if (!Number.isFinite(n)) return v;
      const k = styleKind(cell.s);
      if (k === 'date' || k === 'datetime' || k === 'time') return excelDate(n, k, date1904) || formatNumber(n);
      if (k === 'percent') return formatNumber(n * 100) + '%';
      return formatNumber(n);
    }
  }
}

function sheetRows(xml, ss, styleKind, date1904, maxChars = Infinity) {
  const rows = [];
  let chars = 0;
  let row = null, cell = null, lastCol = -1, inV = 0, inIs = 0, inT = 0, inRPh = 0;
  const h = {
    open(n, a) {
      if (n === 'row') { row = []; lastCol = -1; }
      else if (n === 'c' && row) {
        const ref = attr(a, 'r');
        const col = ref ? colIndex(ref) : lastCol + 1;
        cell = { col: col < 0 ? lastCol + 1 : col, t: attr(a, 't'), s: attr(a, 's'), v: '', is: '' };
      } else if (cell) {
        if (n === 'v') inV++; else if (n === 'is') inIs++; else if (n === 't') inT++; else if (n === 'rPh') inRPh++;
      }
    },
    close(n) {
      if (n === 'c' && cell) {
        const val = cellValue(cell, ss, styleKind, date1904).replace(/\s*[\r\n]+\s*/g, ' ').trim();
        if (val !== '') row.push([cell.col, val]);
        lastCol = cell.col; cell = null; inV = inIs = inT = inRPh = 0;
      } else if (n === 'row') {
        if (row && row.length) {
          const line = renderRow(row);
          rows.push(line);
          chars += line.length + 1;
          // Past what can be kept, the rest of the sheet is not read.
          if (chars > maxChars) h.stop = true;
        }
        row = null;
      } else if (cell) {
        if (n === 'v' && inV) inV--; else if (n === 'is' && inIs) inIs--; else if (n === 't' && inT) inT--; else if (n === 'rPh' && inRPh) inRPh--;
      }
    },
    text(s, cdata) {
      if (!cell) return;
      const d = cdata ? s : decodeXml(s);
      if (inV) cell.v += d; else if (inIs && inT && !inRPh) cell.is += d;
    },
  };
  scanXml(xml, h);
  return { rows, stopped: !!h.stop };
}

/** Cells in their columns, so a value sits under its heading; far-out cells named. */
function renderRow(cells) {
  cells.sort((a, b) => a[0] - b[0]);
  const inPlace = [];
  const named = [];
  for (const [col, val] of cells) {
    if (col < MAX_ROW_COLUMNS) inPlace[col] = val; else named.push(`${colName(col)}: ${val}`);
  }
  const line = Array.from(inPlace, v => (v == null ? '' : v)).join(' | ');
  return named.length ? (line ? line + ' | ' : '') + named.join(' | ') : line;
}

async function extractXlsx(zip, main, warnings) {
  const wb = zip.text(main);
  if (wb == null) throw userError('This workbook has no sheet list. Open it in Excel, save a fresh copy, and upload that.');
  const base = dirOf(main);
  const rels = readRels(zip, relsPathFor(main), base);
  const sheets = [];
  let date1904 = false;
  scanXml(wb, {
    open(n, a) {
      if (n === 'sheet') sheets.push({ name: attr(a, 'name') || `Sheet ${sheets.length + 1}`, state: attr(a, 'state') || '', id: relId(a) });
      else if (n === 'workbookPr') { const d = (attr(a, 'date1904') || '').toLowerCase(); date1904 = d === '1' || d === 'true'; }
    },
  });
  const partOf = (re, fallback) => {
    for (const r of rels.values()) if (re.test(r.type)) return r.target;
    return fallback;
  };
  const ss = parseSharedStrings(zip.text(partOf(/\/sharedStrings$/, base + '/sharedStrings.xml')));
  const styleKind = parseStyles(zip.text(partOf(/\/styles$/, base + '/styles.xml')));
  const pages = [];
  let kept = 0;
  const unread = [], partial = [];
  for (let i = 0; i < sheets.length; i++) {
    const s = sheets[i];
    const rel = s.id ? rels.get(s.id) : null;
    const hidden = s.state === 'hidden' || s.state === 'veryHidden';
    const heading = `Sheet: ${cleanText(s.name)}${hidden ? ' (hidden)' : ''}`;
    if (!rel || !/\/worksheet$/.test(rel.type)) {
      pages.push({ page: i + 1, text: `${heading}\n(no cells — a chart or other non-grid sheet)` });
      continue;
    }
    // Once more text is in hand than can be kept, later sheets are listed but
    // not unpacked: a big workbook is read as far as it can be used, and the
    // inflate budget is left for what matters, rather than refusing the file.
    if (kept > MAX_TEXT_CHARS || zip.budget <= 0) {
      pages.push({ page: i + 1, text: '' });
      unread.push(s.name);
      continue;
    }
    const part = await zip.textPrefix(rel.target);
    const { rows, stopped } = part ? sheetRows(part.text, ss, styleKind, date1904, MAX_TEXT_CHARS - kept) : { rows: [], stopped: false };
    if (part && part.truncated && !stopped) partial.push(s.name);
    const header = rows.length ? cleanText(rows[0]).slice(0, 300) : '';
    const text = rows.length ? `${heading}\n${rows.join('\n')}` : `${heading}\n(empty)`;
    kept += text.length;
    pages.push({ page: i + 1, text, continued: `${heading} (continued)${header ? ' — first row: ' + header : ''}` });
  }
  const names = list => list.slice(0, 10).map(n => `“${cleanText(n)}”`).join(', ') + (list.length > 10 ? ` and ${list.length - 10} more` : '');
  if (partial.length) warnings.push(`${partial.length === 1 ? 'Sheet' : 'Sheets'} ${names(partial)} ${partial.length === 1 ? 'is' : 'are'} too large to read in full; only the first part was read.`);
  if (unread.length && kept <= MAX_TEXT_CHARS) warnings.push(`${unread.length === 1 ? 'Sheet' : 'Sheets'} ${names(unread)} could not be read: the workbook unpacks to more than ${MAX_INFLATED_BYTES / 1048576} MB.`);
  return { pages, pageCount: sheets.length };
}

// ── Plain text ──────────────────────────────────────────────────────────────
function decodeTextBytes(buf, warnings) {
  if (startsWith(buf, [0xef, 0xbb, 0xbf])) return buf.toString('utf8', 3);
  if (startsWith(buf, [0xff, 0xfe])) return buf.toString('utf16le', 2);
  if (startsWith(buf, [0xfe, 0xff])) {
    const b = Buffer.from(buf.subarray(2, 2 + ((buf.length - 2) & ~1)));
    return b.swap16().toString('utf16le');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (_) {
    // Excel's plain "CSV" and Notepad's "ANSI" are Windows-1252, not UTF-8.
    warnings.push('The file was not UTF-8; it was read as Windows-1252 (Western European) text.');
    try { return new TextDecoder('windows-1252').decode(buf); } catch (__) { return buf.toString('latin1'); }
  }
}

function extractPlain(buf, kind, warnings) {
  const what = sniff(buf);
  if (what !== 'text') throw userError(`This file is not plain text — it is really ${WHAT[what] || 'binary data'}.`);
  const text = decodeTextBytes(buf, warnings);
  const page = { page: null, text };
  if (kind === 'csv') {
    const first = cleanText(text.slice(0, 2000).split('\n')[0] || '').slice(0, 300);
    if (first) page.continued = `(continued) — first row: ${first}`;
  }
  return { pages: [page], pageCount: null };
}

// ── PDF ─────────────────────────────────────────────────────────────────────
// pdf.js trusts a PDF in three ways an upload can't be trusted. It holds a
// whole decoded stream in memory, so a 1 MB file whose one stream inflates to
// a gigabyte of spaces takes the function down, and every request sharing it.
// It looks pages up in time that grows with the square of a flat page tree,
// so 20 MB of empty pages reads for longer than the function lives. And it
// believes a page count it can't disprove. None of this can be ruled out by
// looking at the file first — filters chain, streams are encrypted, a /Filter
// can sit behind a reference — so the read is contained instead. It runs in a
// child process (readPdfPages, below, is what the child runs), which this
// process kills when the readers' memory passes PDF_MEMORY_BYTES (the file is
// refused) or after PDF_READ_MS (the pages read so far are kept and the rest
// named). A killed process gives back all its memory at once, which a worker
// thread does not, and the read never blocks this process's other requests.
// Pages come back a batch at a time, so a stop keeps what was read.

const PDF_READER_ARG = '--mathis-library-pdf-reader';
const PDF_UNAVAILABLE = 'PDF reading is not available on this server right now. The file is kept; try again later.';
// .unavailable: the reader itself could not run, nothing about the file (a
// second try may pass; the library keeps that as 'busy').
const pdfUnavailable = cause => Object.assign(userError(PDF_UNAVAILABLE, cause), { unavailable: true });

let unpdfPromise = null;
function loadUnpdf(spec) {
  // The literal import('unpdf') is what the bundler traces; `spec` is a stand-in a test names.
  if (!unpdfPromise) unpdfPromise = (spec ? import(spec) : import('unpdf')).catch(err => { unpdfPromise = null; throw err; });
  return unpdfPromise;
}

function pdfError(err) {
  const name = (err && err.name) || '';
  const msg = String((err && err.message) || '');
  if (name === 'PasswordException' || /password/i.test(msg)) {
    return userError('This PDF is password-protected. Open it, save a copy without the password (or print it to a new PDF), and upload that.', err);
  }
  if (/empty/i.test(msg)) return userError('This PDF is empty.', err);
  if (name === 'InvalidPDFException' || /invalid pdf|pdf structure/i.test(msg)) {
    return userError('This file can’t be read as a PDF — it may be damaged or only partly downloaded. Open it on your computer, save a fresh copy, and upload that.', err);
  }
  return userError('This PDF could not be read — it may be damaged or use a format the library doesn’t know. Open it, save or print a fresh copy as PDF, and upload that.', err);
}

// .memory: the reader was stopped for memory (the plan first pass tries once
// more when the allowance was shared, ./mathis-plans.js).
const pdfTooBig = () => Object.assign(userError(`This PDF is too large to read: its contents unpack to more than ${Math.round(_deps.pdfMemoryBytes / 1048576)} MB. Split it into smaller files (or print it to a new PDF) and upload those.`), { memory: true });
// A reader stopped twice beside others, or with no time left to try alone:
// the file is not too big, the server was busy (never "split it").
const pdfBusy = () => Object.assign(userError('This PDF could not be read just now: the server was busy reading other large files at the same time. Try it again in a minute.'), { memory: true, shared: true });
// .timedOut: nothing came back inside the time given (Scan Receipt says so in
// its own words: ../ai/receipt-scan.js).
const pdfTooSlow = () => Object.assign(userError('This PDF takes too long to read — it may be damaged or unusually complex. Open it, print it to a new PDF, and upload that.'), { timedOut: true });
const pdfTooManyPages = n => userError(`This PDF has ${fmtInt(n)} pages, more than the library reads (${fmtInt(PDF_MAX_PAGES)}). Split it into smaller files and upload those.`);

// No picture is ever unpacked here: the text needs none, and counting what a
// page paints (paintCounts) would otherwise unpack every one — a 36 × 24 in
// scan at 300 ppi is 10,800 × 7,200 pixels, over 300 MB as pdf.js holds it.
// maxImageSize 0 makes pdf.js leave every picture out, unread, with a warning
// (warnings on, verbosity 1); the reader process counts those warnings
// (notePdfWarning) to know how many pictures a page paints, and shows none.
const PDF_OPEN_OPTIONS = { verbosity: 1, maxImageSize: 0, stopAtErrors: false };
const SKIPPED_IMAGE_RE = /Image exceeded maximum allowed size/;
let skippedImages = 0;
/** pdf.js's warnings in the reader process: counted when one is a picture left out, never shown. */
function notePdfWarning(msg) {
  if (SKIPPED_IMAGE_RE.test(String(msg))) skippedImages++;
}

async function openPdf(unpdf, buf) {
  try {
    // A fresh copy: pdf.js takes ownership of what it is given.
    return await unpdf.getDocumentProxy(new Uint8Array(buf), { ...PDF_OPEN_OPTIONS });
  } catch (err) {
    throw pdfError(err);
  }
}

// ── Page boxes, drawings and layout ─────────────────────────────────────────
// A page's size is its box as shown — /Rotate applied — in points (1/72 in).
// A page of 11 × 17 in or larger (short side at least BIG_SHORT_PT and area at
// least BIG_AREA_SQIN, so A3 counts too) may be a drawing, and a drawing's
// notes are often lines, not text: the text layer misses them. Up to
// DRAWING_SAMPLE such pages are looked at more closely (their operator lists:
// how many paths, drawn strokes and pictures they paint, no picture unpacked)
// so the library can say so.
const PT_PER_IN = 72;
const BIG_SHORT_PT = 10.5 * PT_PER_IN;
const BIG_AREA_SQIN = 180;
const DRAWING_SAMPLE = 3;
// A big page reads as a drawing when it paints at least this many drawn
// strokes and carries fewer than this many characters of text per square inch
// (a page of prose or a printed spreadsheet at 11 × 17 carries several times
// more). A drawn stroke is one piece of a path (from one move to the next)
// with a curve or a slanted line in it: lettering drawn as lines, arcs,
// contours, hatching. Lines straight across or down never count, so a
// spreadsheet's grid, a schedule's bars and boxed tables are not drawings
// however many of them a page has. Real drawing sheets paint thousands (the
// fewest on any of 68 real sheets: about 4,900), while a chart paints one a
// marker and a schedule or an org chart one a rounded bar, box or arrowhead —
// a few hundred at 11 × 17 — so the line sits well above those.
const DRAWING_MIN_STROKES = 1000;
const DRAWING_MAX_CHARS_PER_SQIN = 12;
// A line is slanted when it leaves both axes by more than half a degree, so a
// ruled line an export ends a hair off true (rounding) still counts as
// straight.
const SLANT = Math.tan(0.5 * Math.PI / 180);
// Without the closer look (the clock or the memory ran out while counting, or
// pdf.js built its paths in a shape drawnStrokes does not know), only a page
// this bare of text is called a drawing.
const DRAWING_BARE_CHARS_PER_SQIN = 4;
// The layout read (plan sheets): text runs kept per page, and their length.
const LAYOUT_MAX_ITEMS = 40000;
const LAYOUT_MAX_STR = 2000;

const r1 = n => Math.round(Number(n) * 10) / 10;

function isBigPage(w, h) {
  const a = Number(w), b = Number(h);
  if (!(a > 0) || !(b > 0)) return false;
  return Math.min(a, b) >= BIG_SHORT_PT && (a * b) / (PT_PER_IN * PT_PER_IN) >= BIG_AREA_SQIN;
}

/** A page's box as shown, [width, height] in points, or null when the reader cannot say. */
async function pageBox(doc, p) {
  if (!doc || typeof doc.getPage !== 'function') return null;
  try {
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    return [r1(vp.width), r1(vp.height)];
  } catch (_) { return null; }
}

/** pdf.js's operator codes, or null (a stand-in reader has none). */
async function opsOf(unpdf) {
  try {
    const pdfjs = typeof unpdf.getResolvedPDFJS === 'function' ? await unpdf.getResolvedPDFJS() : null;
    return pdfjs && pdfjs.OPS ? pdfjs.OPS : null;
  } catch (_) { return null; }
}

/**
 * Drawn strokes in one path as pdf.js builds it (constructPath's path data:
 * moveTo 0 x y, lineTo 1 x y, curveTo 2 + six numbers, quadraticCurveTo 3 +
 * four, closePath 4): the pieces, from one move to the next, holding a curve
 * or a slanted line. Null for data it does not know.
 */
function drawnStrokes(d) {
  if (!d || typeof d.length !== 'number') return null;
  let i = 0, n = 0, cur = false, x = 0, y = 0, sx = 0, sy = 0;
  const line = (nx, ny) => {
    const dx = Math.abs(nx - x), dy = Math.abs(ny - y);
    if (Math.min(dx, dy) > SLANT * Math.max(dx, dy)) cur = true;
    x = nx; y = ny;
  };
  while (i < d.length) {
    const op = d[i++];
    if (op === 0) { if (cur) n++; cur = false; x = sx = d[i]; y = sy = d[i + 1]; i += 2; }
    else if (op === 1) { line(d[i], d[i + 1]); i += 2; }
    else if (op === 2) { cur = true; x = d[i + 4]; y = d[i + 5]; i += 6; }
    else if (op === 3) { cur = true; x = d[i + 2]; y = d[i + 3]; i += 4; }
    else if (op === 4) line(sx, sy);
    else return null;
  }
  return cur ? n + 1 : n;
}

/**
 * What a page paints, counted from its operator list: { paths, drawn,
 * images, texts, invisible } — paths built, drawn strokes among them (pieces
 * with a curve or a slanted line: drawnStrokes; null when pdf.js builds paths
 * in a shape this does not know), pictures painted, text shown, and text set
 * to render invisibly (mode 3 or 7: a scanner's own recognised words laid
 * under the picture). Pictures are never unpacked for this (PDF_OPEN_OPTIONS):
 * pdf.js leaves each one out with a warning, and those are counted. Null when
 * the reader cannot say.
 */
async function paintCounts(page, OPS) {
  if (!OPS || !page || typeof page.getOperatorList !== 'function') return null;
  try {
    const skipped0 = skippedImages;
    const ol = await page.getOperatorList();
    const fn = ol.fnArray || [];
    const args = ol.argsArray || [];
    const IMG = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject,
      OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObjectRepeat, OPS.paintInlineImageXObjectGroup].filter(x => x != null));
    const TXT = new Set([OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText].filter(x => x != null));
    let paths = 0, drawn = 0, images = skippedImages - skipped0, texts = 0, invisible = 0;
    for (let i = 0; i < fn.length; i++) {
      const f = fn[i];
      if (f === OPS.constructPath) {
        paths++;
        // [paint op, [path data], min/max]
        const a = args[i];
        const n = drawn == null ? null : drawnStrokes(Array.isArray(a) && Array.isArray(a[1]) ? a[1][0] : null);
        drawn = n == null ? null : drawn + n;
      } else if (IMG.has(f)) images++;
      else if (TXT.has(f)) texts++;
      else if (f === OPS.setTextRenderingMode) {
        const m = args[i] && args[i][0];
        if (m === 3 || m === 7) invisible++;
      }
    }
    return { paths, drawn, images, texts, invisible };
  } catch (_) { return null; }
}

/**
 * Whether a PDF reads as a drawing: at least one page of 11 × 17 in or
 * larger, and the big pages looked at paint many drawn strokes (curves and
 * slanted lines, not a grid of straight ones) and carry little text for their
 * size (not a big-page text document or a printed spreadsheet). `sizes` is
 * [[w, h]] per page (null where unknown), `texts` the pages' text, `stats`
 * the closer look at up to DRAWING_SAMPLE big pages ([{ page, drawn }]) or
 * null; without it only a page bare of text is called a drawing.
 */
function looksLikeDrawing(sizes, texts, stats) {
  const big = [];
  (sizes || []).forEach((s, i) => { if (s && isBigPage(s[0], s[1])) big.push(i + 1); });
  if (!big.length) return false;
  const density = p => {
    const s = sizes[p - 1];
    const sqin = (s[0] * s[1]) / (PT_PER_IN * PT_PER_IN);
    return nonSpace(String((texts && texts[p - 1]) || '')) / sqin;
  };
  const looked = (stats || []).filter(x => x && big.includes(x.page) && Number.isFinite(x.drawn));
  if (looked.length) {
    const drawn = looked.filter(x => x.drawn >= DRAWING_MIN_STROKES && density(x.page) < DRAWING_MAX_CHARS_PER_SQIN);
    return drawn.length * 2 >= looked.length;
  }
  const sample = big.slice(0, DRAWING_SAMPLE);
  return sample.filter(p => density(p) < DRAWING_BARE_CHARS_PER_SQIN).length * 2 >= sample.length;
}

/**
 * The layout of a page for the plan reader: its box as shown and every text
 * run on it, in the shown page's own frame — origin top left, y down, in
 * points — as [str, x, y, w, h, angle]: (x, y) the start of the run's
 * baseline, w its length along the text, h the font size, angle the
 * direction it reads in degrees (0 left to right, -90 bottom to top, 90 top
 * to bottom). Rotated pages (/Rotate) come out as shown, so a reader working
 * from fractions of the box never needs to know. Its paint counts come after,
 * on their own (readPdfPages).
 */
async function pageLayout(page, p) {
  const vp = page.getViewport({ scale: 1 });
  const m = vp.transform;
  const tc = await page.getTextContent();
  const items = [];
  for (const it of tc.items || []) {
    if (!it || typeof it.str !== 'string' || !it.str || !Array.isArray(it.transform)) continue;
    if (items.length >= LAYOUT_MAX_ITEMS) break;
    const t = it.transform;
    const a = m[0] * t[0] + m[2] * t[1];
    const b = m[1] * t[0] + m[3] * t[1];
    const c = m[0] * t[2] + m[2] * t[3];
    const d = m[1] * t[2] + m[3] * t[3];
    const x = m[0] * t[4] + m[2] * t[5] + m[4];
    const y = m[1] * t[4] + m[3] * t[5] + m[5];
    const h = Math.hypot(c, d) || Math.abs(Number(it.height)) || 0;
    const angle = Math.round(Math.atan2(b, a) * 180 / Math.PI);
    const w = Math.abs(Number(it.width)) || 0;
    items.push([it.str.slice(0, LAYOUT_MAX_STR), r1(x), r1(y), r1(w), r1(h), angle]);
  }
  return { page: p, width: r1(vp.width), height: r1(vp.height), rotate: Number(page.rotate) || 0, items };
}

/**
 * The read itself — what the child process runs. Posts { type: 'open',
 * pageCount }, then { type: 'pages', from, texts, failed, sizes } a batch at
 * a time until every page is read or the text in hand passes MAX_TEXT_CHARS,
 * then { type: 'texts-done' }, then (for up to DRAWING_SAMPLE pages of 11 × 17
 * in or larger) { type: 'counted', page, paths, drawn, images } one page at a
 * time. With layout, instead, for each of the first layout.maxPages pages:
 * { type: 'layout', ...pageLayout }, then { type: 'counts', page, counts }.
 * The text always goes first, so a count that runs out of memory or time
 * costs only the count (runPdfReader). Throws a userError for a file that
 * won't open or has too many pages.
 */
async function readPdfPages(buf, { countOnly = false, unpdfModule = null, layout = null } = {}, post) {
  let unpdf;
  try { unpdf = await loadUnpdf(unpdfModule); } catch (err) { throw pdfUnavailable(err); }
  const doc = await openPdf(unpdf, buf);
  try {
    const count = doc.numPages || 0;
    if (!count) throw userError('This PDF has no pages.');
    if (!countOnly && count > PDF_MAX_PAGES) throw pdfTooManyPages(count);
    post({ type: 'open', pageCount: count });
    if (countOnly) return;
    if (layout) {
      const OPS = await opsOf(unpdf);
      const upTo = Math.min(count, Math.max(1, Math.floor(Number(layout.maxPages)) || 1));
      for (let p = 1; p <= upTo; p++) {
        let page;
        try {
          page = await doc.getPage(p);
          post({ type: 'layout', ...(await pageLayout(page, p)) });
        } catch (err) {
          if ((err && err.name) === 'PasswordException') throw pdfError(err);
          post({ type: 'layout', page: p, failed: true });
          continue;
        }
        const counts = await paintCounts(page, OPS);
        if (counts) post({ type: 'counts', page: p, counts });
        try { page.cleanup(); } catch (_) { /* fine */ }
      }
      return;
    }
    let kept = 0;
    const big = [];
    for (let start = 1; start <= count && kept <= MAX_TEXT_CHARS; start += PDF_BATCH) {
      const nos = [];
      for (let p = start; p < start + PDF_BATCH && p <= count; p++) nos.push(p);
      const texts = nos.map(() => '');
      const failed = [];
      try {
        const r = await unpdf.extractText(doc, { pages: nos, mergePages: false });
        nos.forEach((p, i) => { texts[i] = String((r.text && r.text[i]) || ''); });
      } catch (err) {
        if ((err && err.name) === 'PasswordException') throw pdfError(err);
        // One bad page should not cost the rest: read the batch page by page.
        for (let i = 0; i < nos.length; i++) {
          try { const r = await unpdf.extractText(doc, { pages: [nos[i]], mergePages: false }); texts[i] = String((r.text && r.text[0]) || ''); }
          catch (_) { failed.push(nos[i]); }
        }
      }
      const sizes = [];
      for (const p of nos) {
        const s = await pageBox(doc, p);
        sizes.push(s);
        if (s && isBigPage(s[0], s[1]) && big.length < DRAWING_SAMPLE) big.push(p);
      }
      for (const t of texts) kept += t.length;
      post({ type: 'pages', from: start, texts, failed, sizes });
    }
    post({ type: 'texts-done' });
    if (big.length) {
      const OPS = await opsOf(unpdf);
      for (const p of big) {
        let counts = null;
        try { counts = await paintCounts(await doc.getPage(p), OPS); } catch (_) { counts = null; }
        if (counts) post({ type: 'counted', page: p, paths: counts.paths, drawn: counts.drawn, images: counts.images });
      }
    }
  } finally {
    try { await doc.destroy(); } catch (_) { /* gone */ }
  }
}

/** A process's resident memory in bytes, from /proc (Linux); null where there is none. */
function rssOf(pid) {
  try {
    const m = /^VmRSS:\s*(\d+)\s*kB/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'latin1'));
    return m ? Number(m[1]) * 1024 : null;
  } catch (_) { return null; }
}

// The readers running now, watched together: two at once can't each take the
// whole allowance. Where /proc is missing (not Linux) only the reader's own
// heap limit and the clock apply.
const pdfReaders = new Set();
let pdfWatch = null;
function watchPdfReaders() {
  let total = 0, biggest = null, most = -1;
  for (const r of pdfReaders) {
    const n = rssOf(r.pid) || 0;
    total += n;
    if (n > most) { most = n; biggest = r; }
  }
  // Shared: other readers ran beside it and it fits the allowance by itself,
  // so it may well read alone (readPdf tries it once more).
  if (biggest && total > _deps.pdfMemoryBytes) biggest.stop('memory', pdfReaders.size > 1 && most <= _deps.pdfMemoryBytes);
}

/**
 * Read a PDF in a child process: readPdfPages there, gathered here. Resolves
 * to { pageCount, texts, failed, read, timedOut, sizes, drawing,
 * stoppedEarly } — `read` how many pages came back (in order, from page 1;
 * texts has every page, '' past `read`), `timedOut` when PDF_READ_MS ran out
 * first, `drawing` the big pages counted ([{ page, paths, drawn, images }]
 * or null) and `stoppedEarly` when the reader ran out of memory or died
 * while counting, after the text was all in (the text is kept). With
 * countOnly, to { pageCount }; with layout, to extractLayout's answer.
 * Rejects with a userError for a file that won't open, that needs more memory
 * than the readers may have before its text is in, or that gave nothing in
 * the time.
 */
function runPdfReader(buf, { countOnly = false, layout = null, timeMs = null } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = fork(__filename, [PDF_READER_ARG], {
        serialization: 'advanced',                      // the file goes over as bytes
        execArgv: [`--max-old-space-size=${PDF_HEAP_MB}`],
        env: {},                                        // it needs none of this server's secrets
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
    } catch (err) {
      reject(pdfUnavailable(err));
      return;
    }
    let pageCount = null, texts = null, read = 0, settled = false, textsDone = false;
    const failed = [];
    const sizes = [];
    const layouts = [];
    const drawing = [];
    const finish = o => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pdfReaders.delete(reader);
      if (!pdfReaders.size && pdfWatch) { clearInterval(pdfWatch); pdfWatch = null; }
      try { child.kill('SIGKILL'); } catch (_) { /* gone */ }
      // The text is read first and the paint counts after it, so a reader
      // that runs out of memory (or dies) while counting costs only the
      // counts: the text in hand is kept, the counts it never sent are null.
      const inHand = layout ? layouts.length > 0 : textsDone;
      if (o.err && !(o.soft && inHand)) return reject(o.err);
      const stoppedEarly = Boolean(o.err);
      // Stopped while counting beside other readers: the counts may come alone.
      const stopShared = Boolean(o.err && o.err.shared);
      if (countOnly) return pageCount ? resolve({ pageCount }) : reject(o.timedOut ? pdfTooSlow() : new Error('The PDF reader gave no page count.'));
      if (layout) {
        if (!layouts.length) return reject(o.timedOut ? pdfTooSlow() : new Error('The PDF reader gave no pages.'));
        return resolve({ pageCount, pages: layouts, timedOut: !!o.timedOut, stoppedEarly, stopShared });
      }
      if (!read) return reject(o.timedOut ? pdfTooSlow() : new Error('The PDF reader gave no pages.'));
      resolve({ pageCount, texts, failed, read, timedOut: !!o.timedOut, sizes, drawing: drawing.length ? drawing : null, stoppedEarly, stopShared });
    };
    const reader = {
      pid: child.pid,
      stop: (why, shared) => finish(why === 'memory' ? { err: Object.assign(pdfTooBig(), { shared: Boolean(shared) }), soft: true } : { timedOut: true }),
    };
    const limitMs = Number.isFinite(Number(timeMs)) && Number(timeMs) > 0 ? Math.min(Number(timeMs), _deps.pdfReadMs) : _deps.pdfReadMs;
    const timer = setTimeout(() => reader.stop('time'), limitMs);
    pdfReaders.add(reader);
    if (!pdfWatch) { pdfWatch = setInterval(watchPdfReaders, PDF_WATCH_MS); pdfWatch.unref(); }
    const bad = () => finish({ err: new Error('The PDF reader sent something unexpected.') });
    child.on('message', m => {
      if (settled || !m || typeof m !== 'object') return;
      if (m.type === 'open') {
        const n = m.pageCount;
        if (pageCount != null || !Number.isSafeInteger(n) || n < 1) return bad();
        if (!countOnly && n > PDF_MAX_PAGES) return finish({ err: pdfTooManyPages(n) });
        pageCount = n;
        if (!countOnly && !layout) texts = new Array(n).fill('');
      } else if (m.type === 'pages') {
        const t = m.texts;
        if (layout || !texts || m.from !== read + 1 || !Array.isArray(t) || !t.length || t.length > PDF_BATCH || read + t.length > pageCount
          || !t.every(x => typeof x === 'string') || !Array.isArray(m.failed)) return bad();
        t.forEach((x, i) => { texts[read + i] = x; });
        for (const p of m.failed) if (Number.isSafeInteger(p) && p > read && p <= read + t.length) failed.push(p);
        // Each page's box as shown, where the reader could say (an older one
        // sends none): [w, h] in points, or null.
        t.forEach((_, i) => {
          const sz = Array.isArray(m.sizes) ? m.sizes[i] : null;
          sizes[read + i] = Array.isArray(sz) && sz.length === 2 && sz.every(v => Number.isFinite(v) && v > 0 && v < 1e6) ? [sz[0], sz[1]] : null;
        });
        read += t.length;
      } else if (m.type === 'texts-done') {
        if (layout || !texts || !read) return bad();
        textsDone = true;
      } else if (m.type === 'counted') {
        // One big page looked at closely: what it paints.
        if (layout || !textsDone || drawing.length >= DRAWING_SAMPLE || !Number.isSafeInteger(m.page) || m.page < 1 || m.page > read
          || drawing.some(x => x.page === m.page)) return bad();
        const n = v => (Number.isSafeInteger(v) && v >= 0 ? v : null);
        drawing.push({ page: m.page, paths: n(m.paths), drawn: n(m.drawn), images: n(m.images) });
      } else if (m.type === 'layout') {
        const pg = layoutFrom(m, pageCount, layouts.length + 1);
        if (!layout || !pg) return bad();
        layouts.push(pg);
      } else if (m.type === 'counts') {
        // The paint counts of the page just laid out.
        const pg = layout ? layouts[layouts.length - 1] : null;
        if (!pg || pg.failed || m.page !== pg.page || pg.counts) return bad();
        pg.counts = countsFrom(m.counts);
      } else if (m.type === 'done') {
        finish({});
      } else if (m.type === 'error') {
        const msg = String(m.message || 'The PDF could not be read.').slice(0, 2000);
        finish({ err: m.unavailable ? pdfUnavailable() : m.userFacing ? userError(msg) : new Error(msg) });
      }
    });
    child.on('error', err => finish({ err: pdfUnavailable(err) }));
    child.on('exit', (code, signal) => {
      // Gone without an answer: a heap that ran out aborts, and a kill this
      // process didn't send is the system's out-of-memory killer; anything
      // else is a crash.
      const memory = signal === 'SIGABRT' || signal === 'SIGKILL' || code === 134;
      finish({ err: memory ? pdfTooBig() : new Error(`The PDF reader stopped (${signal || code}).`), soft: true });
    });
    child.send({ buf: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), countOnly, layout: layout || null, unpdfModule: _deps.unpdfModule || null },
      err => { if (err) finish({ err: pdfUnavailable(err) }); });
  });
}

// ── Readers sharing one allowance ───────────────────────────────────────────
// The readers of one process share PDF_MEMORY_BYTES, and past it the biggest
// is stopped. Stopped while other readers ran beside it — a plan sheet's read
// beside an ordinary upload's, two uploads at once — it may well fit alone:
// it is read once more, alone, once the others are done (at most
// PDF_RETRY_WAIT_MS), and reads started meanwhile wait for it as long. So a
// file is called too large to read only when it was read alone; one stopped
// again beside others is turned away as the server being busy.
const sleepMs = ms => new Promise(r => setTimeout(r, ms));
let soloTail = Promise.resolve();
let soloPending = 0;

/** Wait while `busy()` holds, at most `ms`. */
async function waitWhile(busy, ms) {
  const t0 = Date.now();
  while (busy() && Date.now() - t0 < ms) await sleepMs(25);
}

/**
 * runPdfReader, with the read retried alone when it was stopped for memory
 * beside others (an error with .shared, or a result stoppedEarly with
 * stopShared). Every step — waiting for a read being retried alone, the
 * read, waiting for the others, the read alone — fits in one time limit
 * (timeMs, at most PDF_READ_MS). Resolves as runPdfReader does; rejects with
 * pdfBusy where the read stopped beside others and could not be tried alone.
 */
async function readPdf(buf, opts = {}) {
  const t = Number(opts.timeMs);
  const limit = Number.isFinite(t) && t > 0 ? Math.min(t, _deps.pdfReadMs) : _deps.pdfReadMs;
  const started = Date.now();
  const left = () => limit - (Date.now() - started);
  // A read being retried alone goes first.
  await waitWhile(() => soloPending > 0, Math.min(_deps.pdfRetryWaitMs, limit / 4));
  let first = null;
  try {
    first = await runPdfReader(buf, { ...opts, timeMs: Math.max(1, left()) });
    if (!(first.stoppedEarly && first.stopShared)) return first;
  } catch (err) {
    if (!(err && err.memory && err.shared)) throw err;
  }
  // Once more, alone: after the reads now running (and any other read
  // waiting to be retried alone) are done.
  soloPending++;
  const turn = soloTail.then(async () => {
    await waitWhile(() => pdfReaders.size > 0, Math.min(_deps.pdfRetryWaitMs, left() - PDF_RETRY_MIN_MS));
    if (left() < PDF_RETRY_MIN_MS) return { late: true };
    try { return { r: await runPdfReader(buf, { ...opts, timeMs: left() }) }; }
    catch (err) { return { err }; }
  });
  soloTail = turn.then(() => {}, () => {});
  let again;
  try { again = await turn; } finally { soloPending--; }
  if (again.r && !(again.r.stoppedEarly && first)) return again.r;
  // The text the first read had in hand stands (only its counts are missing).
  if (first) return first;
  if (again.late || (again.err && again.err.memory && again.err.shared)) throw pdfBusy();
  throw again.err;
}

/**
 * One { type: 'layout' } message from the reader, checked and copied: the
 * page `want`, its box and its runs ([str, x, y, w, h, angle], finite
 * numbers, strings capped), its paint counts still to come (null until a
 * { type: 'counts' } message fills them in) — or { page, failed: true } for a
 * page the reader could not lay out. Null for anything else.
 */
function layoutFrom(m, pageCount, want) {
  if (!m || m.page !== want || !Number.isSafeInteger(pageCount) || want > pageCount) return null;
  if (m.failed === true) return { page: want, failed: true };
  const fin = v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e7;
  if (!fin(m.width) || !fin(m.height) || m.width <= 0 || m.height <= 0 || !Array.isArray(m.items) || m.items.length > LAYOUT_MAX_ITEMS) return null;
  const items = [];
  for (const it of m.items) {
    if (!Array.isArray(it) || it.length !== 6 || typeof it[0] !== 'string' || !it.slice(1).every(fin)) return null;
    items.push({ str: it[0].slice(0, LAYOUT_MAX_STR), x: it[1], y: it[2], w: Math.max(0, it[3]), h: Math.max(0, it[4]), angle: it[5] });
  }
  const rotate = Number.isSafeInteger(m.rotate) ? ((m.rotate % 360) + 360) % 360 : 0;
  return { page: want, width: m.width, height: m.height, rotate, items, counts: null };
}

/** A page's paint counts from the reader, checked: { paths, drawn, images, texts, invisible } (drawn may be null), or null. */
function countsFrom(c) {
  if (!c || !['paths', 'images', 'texts', 'invisible'].every(k => Number.isSafeInteger(c[k]) && c[k] >= 0)) return null;
  const drawn = Number.isSafeInteger(c.drawn) && c.drawn >= 0 ? c.drawn : null;
  return { paths: c.paths, drawn, images: c.images, texts: c.texts, invisible: c.invisible };
}

/**
 * The layout of a PDF's first pages, for the plan reader: { pageCount,
 * pages: [{ page, width, height, rotate, items: [{ str, x, y, w, h, angle }],
 * counts: { paths, drawn, images, texts, invisible } | null } | { page,
 * failed }], timedOut, stoppedEarly }. counts is null where the reader ran
 * out of memory or time while counting (stoppedEarly: the text is kept all
 * the same). Coordinates are points in the page as shown (rotation applied),
 * origin top left, y down; (x, y) starts a run's baseline, w is its length
 * along the text, h its font size, angle the direction it reads (0 left to
 * right, -90 bottom to top). Read in the same contained child process as the
 * text, stopped at `timeMs` (at most PDF_READ_MS). Throws a userError for a
 * file that won't open.
 */
async function extractLayout(buffer, { maxPages = 1, timeMs = null } = {}) {
  const buf = toBuffer(buffer);
  if (!buf || !buf.length) throw userError('There is no file to read.');
  return readPdf(buf, { layout: { maxPages }, timeMs });
}

/** The number of pages in a PDF (doc-ocr.js uses this when it is not told). */
async function pdfPageCount(buffer) {
  const buf = toBuffer(buffer);
  return (await readPdf(buf, { countOnly: true })).pageCount;
}

/**
 * A PDF's text. `timeMs` (optional) is a shorter limit than PDF_READ_MS for a
 * caller with less time (Scan Receipt); without it the read is as it always
 * was. `timedOut` is true when the clock stopped the read before its last
 * page, so the pages here are only the first ones (and `thin` judges those).
 */
async function extractPdf(buf, warnings, { timeMs } = {}) {
  const { pageCount: count, texts, failed, read, timedOut, sizes, drawing } = await readPdf(buf, { timeMs });
  if (failed.length) {
    if (failed.length >= read) throw userError('None of this PDF’s pages could be read — it may be damaged. Open it, save or print a fresh copy as PDF, and upload that.');
    warnings.push(`${failed.length === 1 ? 'Page' : 'Pages'} ${listPages(failed)} could not be read.`);
  }
  let kept = 0;
  for (let i = 0; i < read; i++) kept += texts[i].length;
  // Short of the last page, the read stopped at the text cap, or on the clock.
  const capped = read < count && kept > MAX_TEXT_CHARS;
  if (read < count && !capped) {
    if (!timedOut) throw new Error('The PDF reader stopped early.');
    warnings.push(`Only pages 1–${read} were read; reading this PDF took longer than the library allows, so pages ${read + 1}–${count} are not searchable.`);
  }
  let shown = 0;
  for (let i = 0; i < read; i++) shown += nonSpace(texts[i]);
  const thin = !capped && shown / read < THIN_CHARS_PER_PAGE;
  const pageSizes = texts.map((_, i) => (sizes && sizes[i]) || null);
  return {
    pages: texts.map((text, i) => ({ page: i + 1, text })), pageCount: count, thin, unreadFrom: capped ? read + 1 : null,
    pageSizes, drawing: looksLikeDrawing(pageSizes, texts, drawing),
    timedOut: read < count && !capped && Boolean(timedOut),
  };
}

function listPages(nums) {
  if (nums.length <= 8) return nums.join(', ');
  return nums.slice(0, 8).join(', ') + ` and ${nums.length - 8} more`;
}

// ── Extraction ──────────────────────────────────────────────────────────────
/** Keep at most `max` characters in all, in page order; say where it stopped. */
function capPages(pages, max, warnings, unit = 'page') {
  let total = 0, cutAt = null;
  for (const p of pages) {
    if (cutAt != null) { p.text = ''; continue; }
    if (total + p.text.length > max) {
      let keep = Math.max(0, max - total);
      const code = p.text.charCodeAt(keep - 1);
      if (code >= 0xd800 && code <= 0xdbff) keep--;
      p.text = p.text.slice(0, keep).trim();
      cutAt = p;
      total = max;
    } else total += p.text.length;
  }
  if (cutAt) {
    const where = cutAt.page != null ? ` (it stops partway through ${unit} ${cutAt.page})` : '';
    warnings.push(`Only the first ${fmtInt(max)} characters of text were kept${where}; the rest of the document is not searchable.`);
  }
  return cutAt != null;
}

/**
 * The text of a document, page by page. `kind` is what detectType returned.
 * Throws an Error with a plain-English message when the file cannot be read.
 * `timeMs` (optional, PDFs only) is a shorter read limit than PDF_READ_MS;
 * a PDF's result then says `timedOut` when the clock stopped it early.
 */
async function extractText(buffer, { kind, filename, timeMs } = {}) {
  const buf = toBuffer(buffer);
  if (!buf) throw userError('There is no file to read.');
  if (!buf.length) throw userError('The file is empty.');
  if (!KINDS.has(kind)) throw userError(`The library can’t read files of type “${kind}”. ${SUPPORTED_SENTENCE}`);
  const warnings = [];
  let result;
  try {
    if (kind === 'image') {
      result = { pages: [], pageCount: null, thin: true };
    } else if (kind === 'pdf') {
      result = await extractPdf(buf, warnings, { timeMs });
    } else if (TEXT_KINDS.has(kind)) {
      result = extractPlain(buf, kind, warnings);
    } else {
      const what = sniff(buf);
      if (what !== 'zip') throw userError(`This file is not ${WHAT[kind]} — it is really ${WHAT[what] || 'something else'}.`);
      const zip = new Zip(buf);
      const office = officeKind(zip);
      if (!office) throw userError(`This file is a zip archive, not ${WHAT[kind]}.`);
      if (office.kind !== kind) throw userError(`This file is really ${WHAT[office.kind]}, not ${WHAT[kind]}.`);
      result = kind === 'docx' ? extractDocx(zip, office.main)
        : kind === 'xlsx' ? await extractXlsx(zip, office.main, warnings)
          : extractPptx(zip, office.main);
    }
  } catch (err) {
    if (err && err.userFacing) throw err;
    // Anything unforeseen in a hostile or odd file still ends in a sentence.
    // .unforeseen: why is not known (a reader that crashed, say), so a second
    // try is not ruled out.
    const name = baseName(filename);
    throw Object.assign(userError(`${name ? `“${name}”` : 'This file'} could not be read — it may be damaged. Open it, save a fresh copy, and upload that.`, err), { unforeseen: true });
  }
  const pages = result.pages.map(p => {
    const out = { page: Number.isInteger(p.page) ? p.page : null, text: cleanText(p.text) };
    if (p.continued) out.continued = cleanText(p.continued);
    return out;
  });
  const cut = capPages(pages, MAX_TEXT_CHARS, warnings, kind === 'xlsx' ? 'sheet' : kind === 'pptx' ? 'slide' : 'page');
  // A PDF stops being read once its raw text passes the cap; should cleaning
  // have brought it back under, the pages never read still need saying.
  if (!cut && result.unreadFrom) {
    warnings.push(`Only pages 1–${result.unreadFrom - 1} were read; the text kept reached the library’s limit, so pages ${result.unreadFrom}–${result.pageCount} are not searchable.`);
  }
  const out = { pages, thin: !!result.thin, warnings, pageCount: result.pageCount == null ? null : result.pageCount };
  // A PDF's page boxes as shown ([w, h] in points, null where unknown), and
  // whether it reads as a drawing: pages of 11 × 17 in or larger that paint
  // many paths and carry little text (so notes drawn as lines go unread).
  if (kind === 'pdf') {
    out.pageSizes = result.pageSizes || [];
    out.drawing = Boolean(result.drawing);
    out.timedOut = Boolean(result.timedOut);
  }
  return out;
}

// ── Chunking ────────────────────────────────────────────────────────────────
/**
 * Pieces of at most `limit` characters, each split at the gentlest boundary
 * that fits: a paragraph, then a line, then a space, then (for a single
 * unbroken run) anywhere but inside a surrogate pair. Each piece remembers
 * what separated it from the one before, so packing can put it back.
 */
function pieces(text, limit) {
  const out = [];
  const hard = (s, sep) => {
    let first = true;
    while (s.length > limit) {
      let cut = limit;
      const code = s.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut--;
      out.push({ text: s.slice(0, cut), sep: first ? sep : '' });
      s = s.slice(cut);
      first = false;
    }
    if (s) out.push({ text: s, sep: first ? sep : '' });
  };
  const words = (line, sep) => {
    let cur = '', curSep = sep;
    for (const w of line.split(/ +/)) {
      if (!w) continue;
      if (w.length > limit) {
        if (cur) { out.push({ text: cur, sep: curSep }); curSep = ' '; cur = ''; }
        hard(w, curSep); curSep = ' ';
        continue;
      }
      if (!cur) cur = w;
      else if (cur.length + 1 + w.length <= limit) cur += ' ' + w;
      else { out.push({ text: cur, sep: curSep }); curSep = ' '; cur = w; }
    }
    if (cur) out.push({ text: cur, sep: curSep });
  };
  text.split(/\n{2,}/).forEach((para, pi) => {
    const psep = pi ? '\n\n' : '';
    if (para.length <= limit) { if (para) out.push({ text: para, sep: psep }); return; }
    para.split('\n').forEach((line, li) => {
      const lsep = li ? '\n' : psep;
      if (line.length <= limit) { if (line) out.push({ text: line, sep: lsep }); } else words(line, lsep);
    });
  });
  return out;
}

/**
 * Chunks for search: about `size` characters, broken at paragraph and line
 * boundaries, never across a page, each tagged with its page. A page that
 * carries `continued` (a sheet's name and first row) starts each of its later
 * chunks with it, so a chunk from the middle of a sheet still says which sheet
 * it is and what its columns are. chunkNo counts from 0 across the document.
 */
function chunkPages(pages, { size = DEFAULT_CHUNK_CHARS } = {}) {
  const max = Math.min(100000, Math.max(200, Math.floor(Number(size)) || DEFAULT_CHUNK_CHARS));
  const chunks = [];
  for (const p of Array.isArray(pages) ? pages : []) {
    const text = cleanText(p && p.text);
    if (!text) continue;
    const page = p && Number.isInteger(p.page) ? p.page : null;
    let cont = p && p.continued ? cleanText(p.continued).replace(/\n+/g, ' ') : '';
    if (cont.length > Math.floor(max / 4)) cont = cont.slice(0, Math.floor(max / 4) - 1).replace(/[\ud800-\udbff]$/, '').trimEnd() + '…';
    const limit = cont ? max - cont.length - 1 : max;
    let cur = null;
    let first = true;
    const flush = () => {
      if (cur == null) return;
      chunks.push({ chunkNo: chunks.length, page, body: first || !cont ? cur : `${cont}\n${cur}` });
      first = false;
      cur = null;
    };
    for (const piece of pieces(text, limit)) {
      const room = first ? max : limit;
      if (cur == null) cur = piece.text;
      else if (cur.length + piece.sep.length + piece.text.length <= room) cur += piece.sep + piece.text;
      else { flush(); cur = piece.text; }
    }
    flush();
  }
  return chunks;
}

// Seams for the tests: a stand-in for unpdf (a module path or file URL the
// reader process imports instead), and the PDF reader's limits.
const _deps = {
  unpdfModule: null,
  pdfReadMs: PDF_READ_MS,
  pdfMemoryBytes: PDF_MEMORY_BYTES,
  pdfRetryWaitMs: PDF_RETRY_WAIT_MS,
};

module.exports = {
  detectType,
  extractText,
  extractLayout,
  isBigPage,
  looksLikeDrawing,
  chunkPages,
  typeFromName,
  cleanText,
  pdfPageCount,
  TYPES,
  ACCEPT,
  MAX_TEXT_CHARS,
  MAX_INFLATED_BYTES,
  MAX_ZIP_ENTRIES,
  THIN_CHARS_PER_PAGE,
  DEFAULT_CHUNK_CHARS,
  PDF_MEMORY_BYTES,
  PDF_READ_MS,
  PDF_MAX_PAGES,
  BIG_SHORT_PT,
  BIG_AREA_SQIN,
  DRAWING_MIN_STROKES,
  DRAWING_MAX_CHARS_PER_SQIN,
  _deps,
  _internal: { Zip, scanXml, decodeXml, ooxmlText, sniff, formatKind, excelDate, pieces, pdfReaders },
};

// ── The PDF reader process ──────────────────────────────────────────────────
// This same file, run by runPdfReader: one read, then it waits to be killed,
// so nothing it sent can be lost to its own exit. If the server goes first,
// so does the read.
if (require.main === module && process.argv[2] === PDF_READER_ARG && typeof process.send === 'function') {
  let started = false;
  // pdf.js's warnings (PDF_OPEN_OPTIONS turns them on) are counted where one
  // is a picture left out unread, and never shown; anything else still is.
  const warn0 = console.warn;
  console.warn = (...args) => {
    const first = String(args[0] == null ? '' : args[0]);
    if (first.startsWith('Warning: ')) { notePdfWarning(first); return; }
    warn0.apply(console, args);
  };
  process.on('disconnect', () => process.exit(0));
  process.on('message', m => {
    if (started) return;
    started = true;
    const post = msg => process.send(msg);
    const bytes = m && m.buf instanceof Uint8Array ? Buffer.from(m.buf.buffer, m.buf.byteOffset, m.buf.byteLength) : Buffer.alloc(0);
    readPdfPages(bytes, m || {}, post).then(
      () => post({ type: 'done' }),
      err => post({ type: 'error', userFacing: !!(err && err.userFacing), unavailable: !!(err && err.unavailable), message: String((err && err.message) || err).slice(0, 2000) }),
    );
  });
}
