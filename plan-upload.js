/* plan-upload.js (p1) — adding a plan set to the Mathis library, in the browser.
 *
 * Loaded only when someone adds a plan set (window.Mathis.library.uploadPlanSet
 * in mathis.js fetches /plan-upload.js?v=p1 the first time), never by the
 * division pages. It turns what was picked or dropped into one-page sheets and
 * sends them to /api/ai/mathis-library:
 *
 *   - a zip of sheets: its central directory is read from the end of the file
 *     (only the directory and each entry's own bytes are read, never the whole
 *     zip at once); stored and deflated entries, deflated through
 *     DecompressionStream('deflate-raw'), each checked against its size and
 *     CRC; zip64, encrypted and spanned zips are refused in a sentence, and
 *     entries that are not PDFs are skipped and listed (whether an entry is
 *     a PDF is told by its first bytes, not its name; a zip inside the zip
 *     and a name the zip holds twice are each named apart);
 *   - several PDFs at once;
 *   - a multi-page PDF, split into one-page PDFs by pdf-lib (vendor/
 *     pdf-lib.min.js, MIT), which is loaded only for a PDF that may have more
 *     than one page. pdf-lib holds the whole file in memory, hence the page's
 *     "use a desktop or laptop" note. An encrypted PDF asks for a
 *     Print to PDF copy; a page that comes out over the sheet limit stops it.
 *
 * Order: the natural sort of the names ("Page_2" before "Page_10"), then page
 * order. Each sheet gets its own SHA-256 (crypto.subtle). Every limit is
 * checked here before anything is sent; the server checks them all again.
 * Then plan_start, three sheets at once, each sheet's parts in order, retries
 * with backoff on a dropped connection, 5xx and 429, a sheet the server says
 * did not arrive intact (422) sent again once, a part the server says it is
 * still checking that sheet for (409, code 'checking') sent again until the
 * check is done (said in the progress while it waits), and plan_finish,
 * which Stop does not interrupt (the server files the sheets once it has it,
 * whatever the page does). The library's own 429 (this login holds too many
 * unfinished uploads) is not tried again: waiting does not clear it.
 *
 * Resume: nothing is taken back on a failure. Picking the same files again
 * sends the same sheets (pdf-lib's split is byte-for-byte repeatable), and
 * plan_start answers the unfinished set with the sheets it already holds, so
 * only what is missing is sent. The server sweeps unfinished sets after 24 h.
 *
 * Nothing here reads what the sheets say: the server's free first pass does.
 * File names are shown by the page as text, never markup.
 */
(function () {
  'use strict';
  if (window.MathisPlanUpload && window.MathisPlanUpload.version === 'p1') return;

  const MB = 1048576;
  // Mirrors the listing's limits.plans; the figures the server sends win.
  const DEFAULTS = { maxSheets: 200, maxSheetBytes: 20 * MB, maxSetBytes: 300 * MB };
  // Mutable for tests (shorter waits); the page never changes them.
  const config = {
    retryDelays: [1000, 2500, 5000, 10000, 20000],
    parallel: 3,
    pdfLibUrl: '/vendor/pdf-lib.min.js',
    // A part the server answers "being checked just now" (409, code
    // 'checking': that sheet's last part is already in and being read) is
    // sent again this often, for up to this long.
    checkingDelayMs: 2000,
    checkingWaitMs: 75000,
  };
  const CARRY_ON = 'Pick the same files again to carry on — the sheets already sent are kept for a day.';
  // After plan_finish was sent and no answer came back, the server may have
  // filed the sheets all the same: picking them again would file them twice.
  // So the sentence never opens with "try again".
  const MAYBE_FILED = 'They may already be filed: check the list before adding them again (if it could not be read, press Try again there). ' +
    'If it says \u201cUpload not finished\u201d, pick the same files again to carry on.';
  // This login already holds as many unfinished uploads as it may (the
  // library's 429): they are listed, and can be deleted.
  const OPEN_UPLOADS = 'uploads still unfinished. Delete the ones marked \u201cUpload not finished\u201d in the library (or wait a day for them to clear), then add the set again.';

  function fail(message, extra) {
    const e = new Error(message);
    e.planUpload = true;
    if (extra) Object.keys(extra).forEach(k => { e[k] = extra[k]; });
    return e;
  }
  const mb = n => (n / MB).toFixed(1) + ' MB';
  const q = s => '\u201c' + s + '\u201d';
  const plural = (n, one, many) => n.toLocaleString('en-US') + ' ' + (n === 1 ? one : (many || one + 's'));

  // ── Natural order ─────────────────────────────────────────────────────────
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  function natural(a, b) {
    return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
  }

  // ── Bytes ─────────────────────────────────────────────────────────────────
  function bytesOf(blob) {
    if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer().then(b => new Uint8Array(b));
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(new Uint8Array(fr.result));
      fr.onerror = () => reject(fail('A file could not be read from this computer.'));
      fr.readAsArrayBuffer(blob);
    });
  }
  function b64Of(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => { const s = String(fr.result || ''); const i = s.indexOf(','); resolve(i >= 0 ? s.slice(i + 1) : ''); };
      fr.onerror = () => reject(fail('A sheet could not be read from this computer.'));
      fr.readAsDataURL(blob);
    });
  }
  function hex(buf) {
    const b = new Uint8Array(buf);
    let out = '';
    for (let i = 0; i < b.length; i++) out += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return out;
  }
  // The first `n` bytes start with `sig` somewhere in the first `within`.
  function startsWithin(bytes, sig, within) {
    const stop = Math.min(bytes.length - sig.length, within);
    for (let i = 0; i <= stop; i++) {
      let ok = true;
      for (let j = 0; j < sig.length; j++) if (bytes[i + j] !== sig.charCodeAt(j)) { ok = false; break; }
      if (ok) return true;
    }
    return false;
  }
  function find(bytes, sig, from) {
    const first = sig.charCodeAt(0), n = sig.length;
    for (let i = from || 0; i <= bytes.length - n; i++) {
      if (bytes[i] !== first) continue;
      let j = 1;
      while (j < n && bytes[i + j] === sig.charCodeAt(j)) j++;
      if (j === n) return i;
    }
    return -1;
  }

  let crcTable = null;
  function crc32(bytes) {
    if (!crcTable) {
      crcTable = new Int32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crcTable[n] = c;
      }
    }
    let c = -1;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  }

  // ── Zip ───────────────────────────────────────────────────────────────────
  // The central directory, as the server's Zip class (api/lib/doc-text.js)
  // reads it: no zip64, no encryption, no spanning. Read by slices of the
  // file: the end, the directory, then each entry.
  const zipDamaged = name => fail(q(name) + ' is damaged — what is inside can\u2019t be unpacked. Zip the sheets again, or pick the PDF files themselves.');
  async function readZip(file) {
    const name = file.name;
    const size = file.size;
    if (size < 22) throw zipDamaged(name);
    const tailStart = Math.max(0, size - (22 + 0xffff + 20));
    const tail = await bytesOf(file.slice(tailStart));
    const dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) { eocd = i; break; }
    }
    if (eocd < 0) throw zipDamaged(name);
    const disk = dv.getUint16(eocd + 4, true), cdDisk = dv.getUint16(eocd + 6, true);
    const count = dv.getUint16(eocd + 10, true);
    const cdSize = dv.getUint32(eocd + 12, true);
    const cdOff = dv.getUint32(eocd + 16, true);
    const zip64Locator = eocd >= 20 && dv.getUint32(eocd - 20, true) === 0x07064b50;
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff || zip64Locator) {
      throw fail(q(name) + ' is a zip64 zip (the format for very large zips), which can\u2019t be unpacked here. ' +
        'Unzip it on your computer and pick the PDF files themselves.', { code: 'zip64' });
    }
    if (disk !== 0 || cdDisk !== 0) {
      throw fail(q(name) + ' is one part of a zip split across several files. Unzip it on your computer and pick the PDF files themselves.');
    }
    if (cdOff + cdSize > tailStart + eocd) throw zipDamaged(name);
    const cd = await bytesOf(file.slice(cdOff, cdOff + cdSize));
    const cv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
    const utf8 = new TextDecoder('utf-8');
    let latin;
    try { latin = new TextDecoder('windows-1252'); } catch (e) { latin = utf8; }
    const entries = [];
    const seen = new Set();
    const repeated = [];       // names the zip holds more than once (each said once)
    let p = 0;
    for (let n = 0; n < count; n++) {
      if (p + 46 > cd.length || cv.getUint32(p, true) !== 0x02014b50) throw zipDamaged(name);
      const flags = cv.getUint16(p + 8, true);
      const method = cv.getUint16(p + 10, true);
      const crc = cv.getUint32(p + 16, true);
      const compSize = cv.getUint32(p + 20, true);
      const usize = cv.getUint32(p + 24, true);
      const nameLen = cv.getUint16(p + 28, true);
      const extraLen = cv.getUint16(p + 30, true);
      const commentLen = cv.getUint16(p + 32, true);
      const localOff = cv.getUint32(p + 42, true);
      if (p + 46 + nameLen > cd.length) throw zipDamaged(name);
      const raw = cd.subarray(p + 46, p + 46 + nameLen);
      const ename = (flags & 0x800 ? utf8 : latin).decode(raw).replace(/\\/g, '/').replace(/^\/+/, '');
      if (compSize === 0xffffffff || usize === 0xffffffff || localOff === 0xffffffff) {
        throw fail(q(name) + ' is a zip64 zip (the format for very large zips), which can\u2019t be unpacked here. ' +
          'Unzip it on your computer and pick the PDF files themselves.', { code: 'zip64' });
      }
      // The first of two entries with one name wins, as on the server; the
      // others are named in the line after it (a folder's own entry aside).
      if (!seen.has(ename)) {
        seen.add(ename);
        entries.push({ name: ename, flags, method, crc, compSize, size: usize, localOff });
      } else if (!/\/$/.test(ename) && !repeated.includes(ename)) {
        repeated.push(ename);
      }
      p += 46 + nameLen + extraLen + commentLen;
    }
    return { entries, repeated };
  }
  // The first bytes of an entry (up to n), to tell a PDF or a zip by what it
  // holds rather than by its name: a stored entry's slice, or a deflated
  // one's first output, the rest never unpacked. Empty when it can't be read.
  async function zipEntryHead(file, e, n) {
    try {
      if (e.flags & 0x1) return new Uint8Array(0);
      const lh = await bytesOf(file.slice(e.localOff, e.localOff + 30));
      const lv = new DataView(lh.buffer, lh.byteOffset, lh.byteLength);
      if (lh.length < 30 || lv.getUint32(0, true) !== 0x04034b50) return new Uint8Array(0);
      const start = e.localOff + 30 + lv.getUint16(26, true) + lv.getUint16(28, true);
      if (e.method === 0) return await bytesOf(file.slice(start, start + Math.min(n, e.compSize)));
      if (e.method !== 8) return new Uint8Array(0);
      const reader = file.slice(start, start + e.compSize).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
      const chunks = [];
      let total = 0;
      try {
        while (total < n) {
          const r = await reader.read();
          if (r.done) break;
          chunks.push(r.value);
          total += r.value.length;
        }
      } finally {
        try { reader.cancel(); } catch (x) { /* already closed */ }
      }
      const out = new Uint8Array(Math.min(total, n));
      let o = 0;
      for (const c of chunks) { if (o >= out.length) break; out.set(c.subarray(0, out.length - o), o); o += c.length; }
      return out;
    } catch (err) {
      return new Uint8Array(0);
    }
  }
  async function zipEntryBytes(file, e) {
    const lh = await bytesOf(file.slice(e.localOff, e.localOff + 30));
    const lv = new DataView(lh.buffer, lh.byteOffset, lh.byteLength);
    if (lh.length < 30 || lv.getUint32(0, true) !== 0x04034b50) throw zipDamaged(file.name);
    const start = e.localOff + 30 + lv.getUint16(26, true) + lv.getUint16(28, true);
    const end = start + e.compSize;
    if (end > file.size) throw zipDamaged(file.name);
    const raw = file.slice(start, end);
    let out;
    if (e.method === 0) {
      if (e.compSize !== e.size) throw zipDamaged(file.name);
      out = await bytesOf(raw);
    } else if (e.method === 8) {
      let ds;
      try { ds = new DecompressionStream('deflate-raw'); }
      catch (err) {
        throw fail('This browser can\u2019t unpack zips. Unzip ' + q(file.name) + ' on your computer and pick the PDF files themselves, ' +
          'or use a current Chrome, Edge, Safari or Firefox.');
      }
      const reader = raw.stream().pipeThrough(ds).getReader();
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const r = await reader.read();
          if (r.done) break;
          total += r.value.length;
          // Never more than the directory said: a zip bomb costs nothing.
          if (total > e.size) { try { reader.cancel(); } catch (x) {} throw zipDamaged(file.name); }
          chunks.push(r.value);
        }
      } catch (err) {
        if (err && err.planUpload) throw err;
        throw zipDamaged(file.name);
      }
      if (total !== e.size) throw zipDamaged(file.name);
      out = new Uint8Array(total);
      let o = 0;
      chunks.forEach(c => { out.set(c, o); o += c.length; });
    } else {
      throw fail(q(file.name) + ' is compressed in a way the browser can\u2019t unpack. Unzip it on your computer and pick the PDF files themselves.');
    }
    if (crc32(out) !== e.crc) throw zipDamaged(file.name);
    return out;
  }

  // ── PDF ───────────────────────────────────────────────────────────────────
  // How many pages, cheaply, without pdf-lib: the page objects in plain view,
  // and those packed in compressed object streams (inflated here). 1 only
  // when it is certain; otherwise null, and pdf-lib is asked.
  function pageObjects(bytes) {
    let count = 0;
    for (let i = find(bytes, '/Type'); i >= 0; i = find(bytes, '/Type', i + 5)) {
      let j = i + 5;
      while (j < bytes.length && (bytes[j] === 0x20 || bytes[j] === 0x0a || bytes[j] === 0x0d || bytes[j] === 0x09 || bytes[j] === 0x0c || bytes[j] === 0x00)) j++;
      if (bytes[j] !== 0x2f || bytes[j + 1] !== 0x50 || bytes[j + 2] !== 0x61 || bytes[j + 3] !== 0x67 || bytes[j + 4] !== 0x65) continue;   // /Page
      const c = bytes[j + 5];
      const regular = c !== undefined && !(c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00 ||
        c === 0x2f || c === 0x3e || c === 0x3c || c === 0x5b || c === 0x5d || c === 0x28 || c === 0x29 || c === 0x25 || c === 0x7b || c === 0x7d);
      if (!regular) count++;
      if (count > 1) return count;
    }
    return count;
  }
  function quickPageCount(bytes) {
    if (find(bytes, '/ObjStm') >= 0) return null;
    return pageObjects(bytes) === 1 ? 1 : null;
  }
  const latin1 = bytes => { let t = ''; for (let i = 0; i < bytes.length; i++) t += String.fromCharCode(bytes[i]); return t; };
  async function inflate(bytes) {
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      total += r.value.length;
      if (total > 64 * MB) throw new Error('too big');
      chunks.push(r.value);
    }
    const out = new Uint8Array(total);
    let o = 0;
    chunks.forEach(c => { out.set(c, o); o += c.length; });
    return out;
  }
  async function pageCount(bytes) {
    const plain = find(bytes, '/ObjStm') < 0;
    if (plain) return quickPageCount(bytes);
    let count = pageObjects(bytes);
    if (count > 1) return null;
    try {
      for (let i = find(bytes, '/ObjStm'); i >= 0; i = find(bytes, '/ObjStm', i + 7)) {
        // The stream's dictionary: from its "obj" to its "stream".
        let a = i;
        while (a > 2 && !(bytes[a - 3] === 0x6f && bytes[a - 2] === 0x62 && bytes[a - 1] === 0x6a) && i - a < 4096) a--;
        const st = find(bytes, 'stream', i);
        if (st < 0 || st - i > 4096) return null;
        const dict = latin1(bytes.subarray(a, st));
        const len = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
        if (!len || !/\/Filter\s*\/FlateDecode/.test(dict) || /\/DecodeParms|\/Predictor/.test(dict)) return null;
        let d0 = st + 6;
        if (bytes[d0] === 0x0d) d0++;
        if (bytes[d0] === 0x0a) d0++;
        const data = bytes.subarray(d0, d0 + Number(len[1]));
        count += pageObjects(await inflate(data));
        if (count > 1) return null;
      }
    } catch (e) {
      return null;
    }
    return count === 1 ? 1 : null;
  }
  const isPdf = bytes => startsWithin(bytes, '%PDF-', 1024);
  const isZip = bytes => bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06));

  let pdfLibP = null;
  function loadPdfLib() {
    const have = window.PDFLib;
    if (have && have.PDFDocument) return Promise.resolve(have);
    if (!pdfLibP) {
      pdfLibP = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = config.pdfLibUrl;
        s.async = true;
        s.onload = () => (window.PDFLib && window.PDFLib.PDFDocument ? resolve(window.PDFLib) : reject(new Error('no PDFLib')));
        s.onerror = () => reject(new Error('not loaded'));
        document.head.appendChild(s);
      }).catch(() => {
        pdfLibP = null;
        throw fail('The part that splits a PDF into sheets could not be loaded. Check your connection and try again.');
      });
    }
    return pdfLibP;
  }
  // Encrypted: often only "editing restricted" (it opens without a
  // password), which is still more than the split here can undo.
  const lockedPdf = name => fail(q(name) + ' is encrypted (password-protected, or restricted from editing), so the browser can\u2019t split it into sheets. ' +
    'Open it, print it to a new PDF (Print, then Save as PDF or Microsoft Print to PDF), and add that copy.', { code: 'encrypted' });

  // One PDF → its sheets: itself when it has one page, else one one-page PDF
  // per page, in page order.
  // `orig`: the file itself when it was picked (kept as it is, not copied).
  async function sheetsOfPdf(name, bytes, orig, lim, room, say) {
    const whole = () => [{ name, blob: orig || new Blob([bytes], { type: 'application/pdf' }), size: bytes.length }];
    // One page for certain: kept whole, without pdf-lib (one too big is
    // refused with the other limits, before anything is sent).
    if (await pageCount(bytes) === 1) return whole();
    say({ phase: 'splitting', sheet: 0, sheets: 0, message: 'Opening ' + q(name) + '\u2026' });
    const PDFLib = await loadPdfLib();
    let src;
    try {
      src = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false,
        parseSpeed: PDFLib.ParseSpeeds ? PDFLib.ParseSpeeds.Fast : undefined });
    } catch (err) {
      if (find(bytes, '/Encrypt') >= 0) throw lockedPdf(name);
      throw fail(q(name) + ' could not be opened as a PDF here — it may be damaged. Open it and save a fresh copy (or print it to a new PDF), then add that.');
    }
    const n = src.getPageCount();
    if (n < 1) throw fail(q(name) + ' has no pages in it.');
    if (n === 1) return whole();
    if (src.isEncrypted) throw lockedPdf(name);
    if (n > room) {
      throw fail(q(name) + ' has ' + plural(n, 'page') + ', more than a plan set can hold (' + lim.maxSheets + ' sheets). ' +
        'Split it into smaller sets and add each.', { code: 'too_many' });
    }
    const out = [];
    for (let i = 0; i < n; i++) {
      say({ phase: 'splitting', sheet: i + 1, sheets: n, message: 'Splitting ' + q(name) + ' \u2014 page ' + (i + 1) + ' of ' + n });
      const one = await PDFLib.PDFDocument.create({ updateMetadata: false });
      const [pg] = await one.copyPages(src, [i]);
      one.addPage(pg);
      const b = await one.save();
      if (b.length > lim.maxSheetBytes) {
        throw fail('Page ' + (i + 1) + ' of ' + q(name) + ' comes to ' + mb(b.length) + ' on its own, over the ' + mb(lim.maxSheetBytes).replace('.0 ', ' ') +
          ' a sheet can be. Print the PDF to a new PDF (which usually makes it smaller) and add that copy.', { code: 'sheet_too_big' });
      }
      out.push({ name: name + ', page ' + (i + 1), blob: new Blob([b], { type: 'application/pdf' }), size: b.length });
    }
    return out;
  }

  // ── What was picked → sheets ──────────────────────────────────────────────
  // Resolves with { sheets: [{ name, blob, size }], skipped: [names],
  // nested: [names of zips inside a zip], repeated: [names a zip held twice] }.
  async function collect(files, lim, say) {
    const list = Array.prototype.slice.call(files || []).filter(Boolean);
    if (!list.length) throw fail('Choose a zip of sheets or the PDF files to add.');
    const sources = [];      // { name, bytes() }: every PDF, from a zip or picked
    const skipped = [];
    const nested = [];
    const repeated = [];
    let order = 0;
    for (const file of list) {
      const fname = String(file.name || 'file');
      say({ phase: 'reading', message: 'Reading ' + q(fname) + '\u2026' });
      const head = await bytesOf(file.slice(0, 1024));
      if (isZip(head) || (/\.zip$/i.test(fname) && !isPdf(head))) {
        const zip = await readZip(file);
        zip.repeated.forEach(n => { if (!repeated.includes(n)) repeated.push(n); });
        for (const e of zip.entries) {
          const base = e.name.split('/').pop();
          // Folders, and the Mac's own extras (__MACOSX/, ._name): not the
          // person's files, so not listed either.
          if (!base || /\/$/.test(e.name) || /(^|\/)__MACOSX\//.test(e.name) || /^\._/.test(base) || base === '.DS_Store' || base === 'Thumbs.db') continue;
          // A PDF is told by its first bytes (a sheet saved without ".pdf"
          // is still a sheet); a zip inside the zip is named apart, since its
          // sheets are not unpacked here (by its name: a .docx or .xlsx is a
          // zip inside too, and is simply not a PDF). A zip is never a PDF,
          // even when a PDF stored in it shows "%PDF-" within its first bytes.
          if (!/\.pdf$/i.test(base)) {
            const eh = e.size > 0 ? await zipEntryHead(file, e, 1024) : new Uint8Array(0);
            if (isZip(eh) || !isPdf(eh)) { (/\.zip$/i.test(base) ? nested : skipped).push(e.name); continue; }
          }
          if (e.flags & 0x1) {
            throw fail(q(fname) + ' is password-protected. Unzip it on your computer and pick the PDF files themselves.', { code: 'zip_encrypted' });
          }
          if (e.size > lim.maxSetBytes) {
            throw fail(q(e.name) + ' in ' + q(fname) + ' unpacks to ' + mb(e.size) + ', more than a whole plan set can be (' +
              mb(lim.maxSetBytes).replace('.0 ', ' ') + ').', { code: 'set_too_big' });
          }
          sources.push({ name: e.name, order: order++, bytes: () => zipEntryBytes(file, e), orig: null });
        }
      } else if (isPdf(head)) {
        // Never read into memory only to be refused: more than a whole set.
        if (file.size > lim.maxSetBytes) {
          throw fail(q(fname) + ' is ' + mb(file.size) + ', more than a whole plan set can be (' + mb(lim.maxSetBytes).replace('.0 ', ' ') +
            '). Split it into smaller PDFs and add each as its own set.', { code: 'set_too_big' });
        }
        sources.push({ name: fname, order: order++, bytes: () => bytesOf(file), orig: file });
      } else {
        skipped.push(fname);
      }
    }
    if (sources.length > lim.maxSheets) {
      throw fail('That is ' + plural(sources.length, 'PDF') + ', more than a plan set can hold (' + lim.maxSheets + ' sheets). ' +
        'Split it into smaller sets and add each.', { code: 'too_many' });
    }
    sources.sort((a, b) => natural(a.name, b.name) || a.order - b.order);
    const sheets = [];
    for (const s of sources) {
      say({ phase: 'reading', sheet: 0, sheets: sheets.length, message: 'Reading ' + q(s.name) + '\u2026' });
      let bytes = await s.bytes();
      if (!isPdf(bytes)) {
        if (bytes.length === 0) throw fail(q(s.name) + ' is empty.', { code: 'empty' });
        skipped.push(s.name);
        continue;
      }
      const room = lim.maxSheets - sheets.length;
      const got = await sheetsOfPdf(s.name, bytes, s.orig, lim, Math.max(room, 1), say);
      bytes = null;
      got.forEach(g => sheets.push(g));
      if (sheets.length > lim.maxSheets) {
        throw fail('That comes to ' + plural(sheets.length, 'sheet') + ', more than a plan set can hold (' + lim.maxSheets + '). ' +
          'Split it into smaller sets and add each.', { code: 'too_many' });
      }
    }
    return { sheets, skipped, nested, repeated };
  }

  // "a.zip", "a.zip and b.zip", "a.zip, b.zip and 3 more".
  function someNames(names, most) {
    const shown = names.slice(0, most || 5).map(q);
    const more = names.length - shown.length;
    if (more > 0) return shown.join(', ') + ' and ' + more + ' more';
    return shown.length > 1 ? shown.slice(0, -1).join(', ') + ' and ' + shown[shown.length - 1] : (shown[0] || '');
  }
  function checkLimits(sheets, skipped, lim, nested) {
    if (!sheets.length) {
      const inner = nested && nested.length
        ? ' ' + someNames(nested) + (nested.length === 1 ? ' is a zip' : ' are zips') + ' inside the zip: unzip ' + (nested.length === 1 ? 'it' : 'them') + ' and add the sheets.'
        : '';
      throw fail('No PDF sheets were found in what you picked' + (skipped.length ? ' (' + skipped.slice(0, 5).join(', ') +
        (skipped.length > 5 ? ' and ' + (skipped.length - 5) + ' more' : '') + ' are not PDFs)' : '') + '.' + inner, { code: 'none' });
    }
    if (sheets.length > lim.maxSheets) {
      throw fail('That comes to ' + plural(sheets.length, 'sheet') + ', more than a plan set can hold (' + lim.maxSheets + '). ' +
        'Split it into smaller sets and add each.', { code: 'too_many' });
    }
    let total = 0;
    for (const s of sheets) {
      if (s.size < 1) throw fail(q(s.name) + ' is empty.', { code: 'empty' });
      if (s.size > lim.maxSheetBytes) {
        throw fail(q(s.name) + ' is ' + mb(s.size) + '. A sheet can be up to ' + mb(lim.maxSheetBytes).replace('.0 ', ' ') +
          ' — print it to a new PDF (which usually makes it smaller) and add the set again.', { code: 'sheet_too_big' });
      }
      total += s.size;
    }
    if (total > lim.maxSetBytes) {
      throw fail('These sheets come to ' + mb(total) + '. A plan set can be up to ' + mb(lim.maxSetBytes).replace('.0 ', ' ') +
        ' — split it into smaller sets and add each.', { code: 'set_too_big' });
    }
    return total;
  }

  // ── Sending ───────────────────────────────────────────────────────────────
  // The library's own 429 (its sentence in JSON: this login holds too many
  // unfinished uploads) is not cleared by waiting, so it is not tried again;
  // a bare 429 from the platform in front of it is.
  const openLimit = err => Boolean(err) && (err.code === 'open_uploads' || (err.status === 429 && err.endpoint === true));
  const retryable = err => !err || err.status === 0 || (err.status === 429 && !openLimit(err)) || err.status >= 500 || err.status == null;
  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(done, ms);
      function done() { if (signal) signal.removeEventListener('abort', stop); resolve(); }
      function stop() { clearTimeout(t); reject(fail('stopped', { aborted: true })); }
      if (signal) {
        if (signal.aborted) { clearTimeout(t); stop(); return; }
        signal.addEventListener('abort', stop, { once: true });
      }
    });
  }

  /**
   * upload(files, filing, opts, deps) → Promise<{ id, sets, split, resumed, skipped, sheets }>
   *   filing: { visibility, division, minLevel, folderId, title?, note? }
   *   opts:   { onProgress(p), signal }, p = { phase, sheet, sheets, bytesSent, bytesTotal, message,
   *             waiting: the sheet the server is still checking while a part waits for it, else null }
   *   → also { nested: [zips inside a zip], repeated: [names a zip held twice] } beside skipped
   *   deps:   { request(method, qs, payload, signal) → Promise<json> (mathis.js's libFetch:
   *             rejects with an Error carrying the endpoint's sentence and .status, 0 when
   *             the connection failed), limits: the listing's limits.plans }
   */
  async function upload(files, filing, opts, deps) {
    opts = opts || {};
    deps = deps || {};
    filing = filing || {};
    const signal = opts.signal || null;
    const request = deps.request;
    if (typeof request !== 'function') throw fail('The library could not be reached from this page.');
    const L = deps.limits || {};
    const lim = {
      maxSheets: Number(L.maxSheets) > 0 ? Number(L.maxSheets) : DEFAULTS.maxSheets,
      maxSheetBytes: Number(L.maxSheetBytes) > 0 ? Number(L.maxSheetBytes) : DEFAULTS.maxSheetBytes,
      maxSetBytes: Number(L.maxSetBytes) > 0 ? Number(L.maxSetBytes) : DEFAULTS.maxSetBytes,
    };
    const state = { phase: 'reading', sheet: 0, sheets: 0, bytesSent: 0, bytesTotal: 0, message: '', waiting: null };
    // Every step says whether a part is waiting on the server's check; one
    // that does not say so is not.
    const say = patch => {
      Object.assign(state, { waiting: null }, patch || {});
      if (typeof opts.onProgress === 'function') {
        try { opts.onProgress({ phase: state.phase, sheet: state.sheet, sheets: state.sheets, bytesSent: state.bytesSent,
          bytesTotal: state.bytesTotal, message: state.message, waiting: state.waiting }); } catch (e) { /* the page's own trouble */ }
      }
    };
    let started = false;
    // Once plan_finish is sent the server files the sheets whatever this
    // page does: from then on Stop is not passed on (the page hides it).
    let finishSent = false;
    const stoppedError = () => fail(started
      ? 'The upload was stopped. ' + CARRY_ON
      : 'The upload was stopped before anything was sent.', { aborted: true, name: 'AbortError' });
    const checkStop = () => { if (signal && signal.aborted) throw stoppedError(); };

    try {
      checkStop();
      const sub = window.crypto && window.crypto.subtle;
      if (!sub) {
        throw fail('This browser cannot fingerprint the sheets before sending them, so it cannot upload here. ' +
          'Use a current browser, on the site\u2019s https address.');
      }
      // 1. Read, unzip, split, in order.
      const got = await collect(files, lim, p => { checkStop(); say(p); });
      checkStop();
      const sheets = got.sheets;
      const total = checkLimits(sheets, got.skipped, lim, got.nested);
      say({ sheets: sheets.length, bytesTotal: total });

      // 2. A fingerprint per sheet.
      for (let i = 0; i < sheets.length; i++) {
        checkStop();
        say({ phase: 'hashing', sheet: i + 1, message: 'Checking sheet ' + (i + 1) + ' of ' + sheets.length });
        sheets[i].sha256 = hex(await sub.digest('SHA-256', await bytesOf(sheets[i].blob)));
        sheets[i].seq = i + 1;
      }

      // One request, tried again on a dropped connection, 5xx and 429.
      // `stoppable` false: Stop is not passed on (plan_finish).
      async function call(method, qs, payload, stoppable) {
        const sig = stoppable === false ? null : signal;
        for (let attempt = 0; ; attempt++) {
          if (sig) checkStop();
          try {
            return await request(method, qs, payload, sig || undefined);
          } catch (err) {
            if (sig && sig.aborted) throw stoppedError();
            if (!retryable(err) || attempt >= config.retryDelays.length) throw err;
            try { await sleep(config.retryDelays[attempt] * (0.85 + Math.random() * 0.3), sig); }
            catch (e) { throw stoppedError(); }
          }
        }
      }

      // 3. Start (or find the unfinished set these same sheets went to).
      say({ phase: 'uploading', sheet: 0, message: 'Starting the upload\u2026' });
      const start = { action: 'plan_start', visibility: filing.visibility || 'private',
        sheets: sheets.map(s => ({ seq: s.seq, name: s.name, sizeBytes: s.size, sha256: s.sha256 })) };
      if (filing.division) start.division = filing.division;
      if (filing.minLevel) start.minLevel = filing.minLevel;
      if (filing.folderId != null && filing.folderId !== '') start.folderId = Number(filing.folderId);
      if (filing.title) start.title = String(filing.title);
      if (filing.note) start.note = String(filing.note);
      let st;
      try { st = await call('POST', '', start); }
      catch (err) {
        if (err && err.aborted) throw err;
        if (openLimit(err)) {
          const n = /(\d+) uploads still unfinished/.exec(String(err.message || ''));
          throw fail('You have ' + (n ? n[1] : 'too many') + ' ' + OPEN_UPLOADS, { status: err.status, code: 'open_uploads' });
        }
        throw fail((err && err.message) || 'The library did not accept the plan set.', { status: err && err.status });
      }
      const id = st && st.id;
      const partBytes = Number(st && st.partBytes);
      if (!id || !(partBytes > 0) || !Array.isArray(st.sheets)) throw fail('The library did not accept the plan set.');
      started = true;
      const bySeq = new Map(st.sheets.map(x => [Number(x.seq), x]));
      let sent = 0;
      let done = 0;
      const todo = [];
      for (const s of sheets) {
        const a = bySeq.get(s.seq);
        s.partCount = Math.ceil(s.size / partBytes);
        if (!a || (Number(a.partCount) || 0) !== s.partCount) throw fail('The library answered for different sheets than these. Try again.');
        if (a.done === true) { sent += s.size; done++; } else todo.push(s);
      }
      const resumed = st.resumed === true;
      const progress = msg => say({ phase: 'uploading', sheet: Math.min(sheets.length, done + 1), bytesSent: sent,
        message: msg || (done >= sheets.length ? 'All ' + sheets.length + ' sheets sent'
          : 'Uploading sheet ' + Math.min(sheets.length, done + 1) + ' of ' + sheets.length) });
      progress(resumed && done ? 'Carrying on: ' + done + ' of ' + sheets.length + ' sheets were already sent' : '');

      // 4. Three sheets at once, each one's parts in order.
      let stop = null;
      // One part. A 409 with code 'checking' means that sheet's last part is
      // already in and being read (an answer lost on the way back, and the
      // part sent again; or a sheet picked again while its check runs): the
      // part goes again every checkingDelayMs until the check is done, for
      // up to checkingWaitMs.
      // While it waits, the progress says so (waiting: that sheet), so a
      // minute of nothing moving never looks like a hung upload.
      async function sendPart(s, k, data) {
        const t0 = Date.now();
        for (;;) {
          try {
            return await call('PUT', '?id=' + encodeURIComponent(id) + '&sheet=' + s.seq + '&part=' + k, { data });
          } catch (err) {
            if (!(err && err.status === 409 && err.code === 'checking') || stop) throw err;
            if (Date.now() - t0 >= config.checkingWaitMs) {
              throw fail('Sheet ' + s.seq + ' is still being read on the server. Pick the same files again in a few minutes to carry on \u2014 the sheets already sent are kept for a day.',
                { status: 409, code: 'checking' });
            }
            say({ phase: 'uploading', sheet: Math.min(sheets.length, done + 1), bytesSent: sent, waiting: s.seq,
              message: 'Sheet ' + s.seq + ' is still being read on the server \u2014 waiting for it\u2026' });
            try { await sleep(config.checkingDelayMs, signal); } catch (e) { throw stoppedError(); }
          }
        }
      }
      async function sendSheet(s) {
        let again = false;
        for (;;) {
          let mine = 0;
          try {
            for (let k = 0; k < s.partCount; k++) {
              if (stop) return;
              const a = k * partBytes;
              const b = Math.min(s.size, a + partBytes);
              const data = await b64Of(s.blob.slice(a, b));
              await sendPart(s, k, data);
              mine += b - a;
              sent += b - a;
              progress();
            }
            done++;
            progress();
            return;
          } catch (err) {
            sent -= mine;
            // The server found the sheet not as fingerprinted and cleared it:
            // sent again from its first part, once.
            if (err && err.status === 422 && !again && !stop) { again = true; progress(); continue; }
            throw err;
          }
        }
      }
      const queue = todo.slice();
      const workers = [];
      // Counted once: each worker takes its first sheet off the queue as it
      // starts, so a bound read from the queue each time would start fewer.
      const nWorkers = Math.min(config.parallel, queue.length);
      for (let w = 0; w < nWorkers; w++) {
        workers.push((async () => {
          while (!stop && queue.length) {
            const s = queue.shift();
            try { await sendSheet(s); }
            catch (err) { if (!stop) stop = { err, sheet: s }; }
          }
        })());
      }
      await Promise.all(workers);
      if (stop) {
        const err = stop.err;
        if (err && err.aborted) throw err;
        if (signal && signal.aborted) throw stoppedError();
        const where = 'sheet ' + stop.sheet.seq + ' of ' + sheets.length;
        if (err && err.status === 0) {
          throw fail('The connection dropped while sending ' + where + ', and trying again didn\u2019t get through. ' + CARRY_ON, { status: 0, id });
        }
        if (retryable(err)) throw fail(((err && err.message) || 'The library could not be reached just now.') + ' ' + CARRY_ON, { status: err && err.status, id });
        throw fail((err && err.message) || 'Sheet ' + stop.sheet.seq + ' could not be sent.', { status: err && err.status, id });
      }

      // 5. Finish: the server groups the sheets into projects and files them.
      // Not stopped from here: once sent, the server files them whatever
      // this page does (the page hides Stop for this phase).
      checkStop();
      finishSent = true;
      say({ phase: 'finishing', sheet: sheets.length, bytesSent: sent, message: 'Filing ' + plural(sheets.length, 'sheet') + '\u2026' });
      let fin;
      try { fin = await call('POST', '', { action: 'plan_finish', id }, false); }
      catch (err) {
        // No answer (or the server's trouble): it may have filed them. The
        // fetch's own "check your connection and try again" is left out,
        // since adding them again is what would file them twice.
        if (retryable(err)) {
          throw fail((err && err.status === 0 ? 'The connection dropped while the sheets were being filed.'
            : 'The library ran into trouble while the sheets were being filed.') + ' ' + MAYBE_FILED, { status: err && err.status, id, maybeFiled: true });
        }
        throw fail((err && err.message) || 'The plan set could not be filed.', { status: err && err.status, id });
      }
      if (!fin || !Array.isArray(fin.sets) || !fin.sets.length) throw fail('The sheets arrived, but the library did not say how it filed them. ' + MAYBE_FILED, { id, maybeFiled: true });
      say({ phase: 'finishing', message: fin.split ? 'Filed as ' + fin.sets.length + ' plan sets' : 'Filed' });
      return { id, sets: fin.sets, split: fin.split === true, resumed, skipped: got.skipped, nested: got.nested,
        repeated: got.repeated, sheets: sheets.length };
    } catch (err) {
      if (signal && signal.aborted && !finishSent && !(err && err.aborted)) throw stoppedError();
      throw err;
    }
  }

  window.MathisPlanUpload = {
    version: 'p1',
    config,
    upload,
    // For tests and the page: the order and the cheap page count.
    natural,
    pageCount,
  };
})();
