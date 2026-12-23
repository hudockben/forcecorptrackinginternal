/* folder-upload.js (f1) — uploading a folder to the Mathis library, in the browser.
 *
 * Loaded only when someone uploads a folder from the Library drawer
 * (window.Mathis.library.folderScan / uploadFolder in mathis.js fetch
 * /folder-upload.js?v=f1 the first time), never by the division pages. It
 * turns what was picked, dropped or zipped into one list of files and sends
 * them through the library's ordinary upload (start, parts, finish) at
 * /api/ai/mathis-library:
 *
 *   - scan(): a folder picked (webkitdirectory), a folder dragged in (walked
 *     with hard caps: 32 levels, 5,000 entries, a loop guard), a zip (read in
 *     the browser, every cap checked against its central directory before
 *     anything is unpacked) or several files. Known system files are left
 *     out with a count; hidden files and folders, files of a type the
 *     library does not take, HEIC photos, empty and over-size files, names
 *     too long and zips inside the folder are skipped and listed. Names are
 *     cleaned exactly as the server cleans them (NFC first).
 *   - plan(): where each file goes. The folder picked becomes a folder
 *     inside the folder open; each subfolder one inside that. A folder of
 *     the same name already there is reused when the chosen who-can-read
 *     fits inside it; folders deeper than the library allows are merged
 *     into the deepest one allowed.
 *   - describe(): the ready step's lines. Nothing is sent before it.
 *   - upload(): fingerprints each file, asks the server which are already in
 *     the folder they would land in (have), and sends the rest a few at a
 *     time. Every start carries its own random uploadRef, so a start sent
 *     again after a lost answer gets its own row back; every take-back is
 *     DELETE ?ifUploading=1, and only of rows this run started. Up to 3 rows
 *     between start and finish-sent (2 on touch screens) and up to 3
 *     finishes in flight: never more than 6 unfinished uploads of this run.
 *   - summary(): what happened, in lines.
 *
 * Contract (kept by every later version, additive only): window.MathisFolderUpload
 * = { version, config, scan(sources, opts, deps), upload(scan, filing, opts,
 * deps), natural, plan, describe, summary }. Result shapes may only grow.
 *
 * Nothing here reads what the files say, and no amount of money is ever
 * written. File and folder names are handed to the page as text; the page
 * shows them as text, never markup.
 */
(function () {
  'use strict';
  const VERSION = 'f1';
  if (window.MathisFolderUpload && window.MathisFolderUpload.version === VERSION) return;

  const MB = 1048576;
  const GB = 1024 * MB;
  // Mutable for tests (shorter waits); the page never changes them.
  const config = {
    maxFiles: 300,            // files one upload sends (D8)
    maxBytes: GB,             // bytes one upload sends (D8)
    maxNewFolders: 300,       // folders one upload makes (D8)
    walkDepth: 32,            // levels below a dropped folder
    walkEntries: 5000,        // files and folders visited, all told
    walkFiles: 600,           // the walk stops early past this many files
    zipEntries: 5000,         // a zip's directory entries
    parallel: 3,              // files between start and finish-sent
    parallelTouch: 2,         // the same on a touch screen
    finishParallel: 3,        // finishes in flight
    bigPdfBytes: 8 * MB,      // PDFs over this finish one at a time
    checkAhead: 100,          // the check runs at most this many files ahead
    haveFirst: 10,            // the first have batch
    haveBatch: 50,            // every later one
    retryDelays: [1000, 2500, 5000, 10000, 20000],
    waitEveryMs: 15000,       // a start refused for open uploads, tried again this often
    waitForMs: 120000,        // for up to this long
    staleMinutes: 30,         // unfinished uploads older than this are offered for deletion
    takeBackMs: 5000,         // each take-back DELETE
    ocrImageBytes: 3750000,   // pictures over this are read from a smaller copy (doc-ocr), counted in the scan
    failuresInRow: 3,         // files in a row out of retries stop the run
  };
  const DEFAULT_TYPES = ['pdf', 'docx', 'xlsx', 'pptx', 'csv', 'txt', 'md', 'jpg', 'jpeg', 'png', 'webp', 'gif'];
  const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
  const FILE_MAX = 20 * MB;
  const FILENAME_MAX = 200;
  const LEVEL_RANK = { sales: 1, basic: 2, full: 3 };
  const ALLOWED_WORDS = 'The library takes PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx), CSV, TXT, MD, '
    + 'and JPG, PNG, WEBP or GIF pictures.';

  const WALK_CAP = 'This folder is too deep or loops back on itself (or holds too many items to look through). Upload its subfolders one at a time.';
  const CANT_CHECK = 'The library can\u2019t check which files are already there just now, so nothing was sent. Try again later.';
  const CANT_CHECK_LATER = 'The library can\u2019t check which files are already there just now.';
  const NO_SUBTLE = 'This browser cannot fingerprint the files before sending them, so it cannot upload here. ' +
    'Use a current browser, on the site\u2019s https address.';
  const NO_FILING = 'You can no longer file at this level here.';
  const IN_A_ROW = 'The library could not be reached for 3 files in a row.';
  const NOT_READY = 'The upload is not ready. Choose the folder again.';

  function fail(message, extra) {
    const e = new Error(message);
    e.folderUpload = true;
    if (extra) Object.keys(extra).forEach(k => { e[k] = extra[k]; });
    return e;
  }
  const q = s => '\u201c' + s + '\u201d';
  const num = n => Number(n).toLocaleString('en-US');
  const plural = (n, one, many) => num(n) + ' ' + (Number(n) === 1 ? one : (many || one + 's'));
  function sizeWords(n) {
    n = Number(n) || 0;
    if (n >= GB) return (n / GB).toFixed(1) + ' GB';
    if (n >= 10 * MB) return Math.round(n / MB) + ' MB';
    if (n >= MB) return (n / MB).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return n + ' B';
  }

  // ── Natural order ─────────────────────────────────────────────────────────
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  function natural(a, b) {
    return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
  }

  // ── Names, cleaned exactly as the server cleans them ─────────────────────
  // Copies of cleanTitle, cleanFilename and cleanFolderName in
  // api/lib/mathis-library.js (a test runs a table of names through both).
  function cleanTitle(v) {
    return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function cleanFilename(v) {
    return cleanTitle(String(v == null ? '' : v).split(/[\\/]/).pop());
  }
  function cleanFolderName(v) {
    return String(v == null ? '' : v)
      .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
      .replace(/\s+/g, ' ').trim();
  }
  function nfc(s) {
    s = String(s == null ? '' : s);
    try { return s.normalize('NFC'); } catch (e) { return s; }
  }
  const fold = s => String(s).toLowerCase();
  // At most `max` UTF-16 units (the server counts them), never half a pair.
  function cut(s, max) {
    let t = s.slice(0, max);
    if (/[\ud800-\udbff]$/.test(t)) t = t.slice(0, -1);
    return t;
  }
  const extOf = name => { const m = /\.([A-Za-z0-9]{1,10})$/.exec(String(name || '')); return m ? m[1].toLowerCase() : ''; };

  // Known system names (D9), case-insensitive: left out without a word but a count.
  const SYS_FILES = [/^\.ds_store$/, /^\._/, /^\.gitkeep$/, /^thumbs\.db$/, /^ehthumbs\.db$/, /^desktop\.ini$/, /^icon\r$/, /^~\$/, /^~.*\.tmp$/];
  const SYS_DIRS = new Set(['__macosx', '.git', '.svn', '.hg', '$recycle.bin', 'system volume information', '.trashes',
    '.spotlight-v100', '.fseventsd', '.temporaryitems']);
  const isSysFile = n => { const l = String(n).toLowerCase(); return SYS_FILES.some(re => re.test(l)); };
  const isSysDir = n => SYS_DIRS.has(String(n).toLowerCase());
  const isHidden = n => String(n).charAt(0) === '.';

  // ── Who can read: a filing is { visibility, division, minLevel } ─────────
  // The server's within(): everybody who can read `inner` can read `outer`.
  function within(inner, outer) {
    if (!outer) return true;
    if (!inner) return false;
    const lvl = x => x.minLevel || x.min_level;
    const geq = (a, b) => Boolean(LEVEL_RANK[a]) && Boolean(LEVEL_RANK[b]) && LEVEL_RANK[a] >= LEVEL_RANK[b];
    if (inner.visibility === 'private') return true;
    if (inner.visibility === 'division') {
      if (outer.visibility === 'division') return Boolean(inner.division) && inner.division === outer.division && geq(lvl(inner), lvl(outer));
      if (outer.visibility === 'company') return geq(lvl(inner), lvl(outer));
      return false;
    }
    if (inner.visibility === 'company') return outer.visibility === 'company' && geq(lvl(inner), lvl(outer));
    return false;
  }
  function filingOf(f) {
    f = f || {};
    const out = { visibility: f.visibility || 'private' };
    if (out.visibility === 'division') out.division = f.division || null;
    if (out.visibility !== 'private') out.minLevel = f.minLevel || 'basic';
    return out;
  }
  const sameFiling = (a, b) => a.visibility === b.visibility && (a.division || null) === (b.division || null)
    && (a.visibility === 'private' || (a.minLevel || a.min_level) === (b.minLevel || b.min_level));

  // ── The library's limits, as the listing gives them ─────────────────────
  function limitsOf(L) {
    L = L && typeof L === 'object' ? L : {};
    const types = Array.isArray(L.types) && L.types.length
      ? L.types.map(t => String((t && t.ext) || '').toLowerCase()).filter(Boolean) : DEFAULT_TYPES;
    const f = L.folders || {};
    return {
      types: new Set(types),
      maxBytes: Number(L.maxBytes) > 0 ? Number(L.maxBytes) : FILE_MAX,
      maxDepth: Number(f.maxDepth) > 0 ? Number(f.maxDepth) : 8,
      nameMax: Number(f.nameMax) > 0 ? Number(f.nameMax) : 120,
      haveMax: L.have && Number(L.have.maxHashes) > 0 ? Number(L.have.maxHashes) : 200,
    };
  }

  // ── Bytes ─────────────────────────────────────────────────────────────────
  function bytesOf(blob) {
    if (blob instanceof Uint8Array) return Promise.resolve(blob);
    if (blob && typeof blob.arrayBuffer === 'function') return blob.arrayBuffer().then(b => new Uint8Array(b));
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(new Uint8Array(fr.result));
      fr.onerror = () => reject(fail('A file could not be read from this computer.'));
      fr.readAsArrayBuffer(blob);
    });
  }
  function b64Of(bytes) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => { const s = String(fr.result || ''); const i = s.indexOf(','); resolve(i >= 0 ? s.slice(i + 1) : ''); };
      fr.onerror = () => reject(fail('A part of a file could not be read from this computer.'));
      fr.readAsDataURL(new Blob([bytes]));
    });
  }
  function hex(buf) {
    const b = new Uint8Array(buf);
    let out = '';
    for (let i = 0; i < b.length; i++) out += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return out;
  }
  function subtleOf() {
    try { return (window.crypto && window.crypto.subtle) || null; } catch (e) { return null; }
  }
  // A start's own reference: 128 random bits as 32 lowercase hex characters.
  function newRef() {
    const b = new Uint8Array(16);
    window.crypto.getRandomValues(b);
    return hex(b);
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
  // The central directory, read from the end of the file (as plan-upload.js
  // reads it): no zip64, no spanning. Only the directory is read while the
  // folder is looked through; an entry's bytes are unpacked only when it is
  // fingerprinted and again when it is sent, each stopped past the size the
  // directory declared. Names: UTF-8 first (flagged or not), else Windows-1252.
  const zipDamaged = name => fail(q(name) + ' is damaged \u2014 what is inside can\u2019t be unpacked. Zip the folder again, or choose the folder itself.', { code: 'zip_damaged' });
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
        'Unzip it on your computer and choose the folder itself.', { code: 'zip64' });
    }
    if (disk !== 0 || cdDisk !== 0) {
      throw fail(q(name) + ' is one part of a zip split across several files. Unzip it on your computer and choose the folder itself.', { code: 'zip_split' });
    }
    if (count > config.zipEntries) throw fail(WALK_CAP, { code: 'too_many' });
    if (cdOff + cdSize > tailStart + eocd) throw zipDamaged(name);
    const cd = await bytesOf(file.slice(cdOff, cdOff + cdSize));
    const cv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
    const utf8 = new TextDecoder('utf-8');
    let strict = null;
    try { strict = new TextDecoder('utf-8', { fatal: true }); } catch (e) { strict = null; }
    let latin;
    try { latin = new TextDecoder('windows-1252'); } catch (e) { latin = utf8; }
    const decode = (raw, flags) => {
      if (flags & 0x800) return utf8.decode(raw);
      if (strict) { try { return strict.decode(raw); } catch (e) { /* not UTF-8 */ } }
      return latin.decode(raw);
    };
    const entries = [];
    const seen = new Set();
    const repeated = [];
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
      const ename = decode(cd.subarray(p + 46, p + 46 + nameLen), flags).replace(/\\/g, '/').replace(/^\/+/, '');
      if (compSize === 0xffffffff || usize === 0xffffffff || localOff === 0xffffffff) {
        throw fail(q(name) + ' is a zip64 zip (the format for very large zips), which can\u2019t be unpacked here. ' +
          'Unzip it on your computer and choose the folder itself.', { code: 'zip64' });
      }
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
  async function zipEntryBytes(file, e) {
    if (e.flags & 0x1) throw fail(q(e.name) + ' is locked with a password.', { code: 'locked' });
    const lh = await bytesOf(file.slice(e.localOff, e.localOff + 30));
    const lv = new DataView(lh.buffer, lh.byteOffset, lh.byteLength);
    if (lh.length < 30 || lv.getUint32(0, true) !== 0x04034b50) throw fail(q(e.name) + ' is damaged in the zip.', { code: 'damaged' });
    const start = e.localOff + 30 + lv.getUint16(26, true) + lv.getUint16(28, true);
    const end = start + e.compSize;
    if (end > file.size) throw fail(q(e.name) + ' is damaged in the zip.', { code: 'damaged' });
    const raw = file.slice(start, end);
    let out;
    if (e.method === 0) {
      if (e.compSize !== e.size) throw fail(q(e.name) + ' is damaged in the zip.', { code: 'damaged' });
      out = await bytesOf(raw);
    } else if (e.method === 8) {
      let ds;
      try { ds = new DecompressionStream('deflate-raw'); }
      catch (err) {
        throw fail('This browser can\u2019t unpack zips. Unzip it on your computer and choose the folder itself, ' +
          'or use a current Chrome, Edge, Safari or Firefox.', { code: 'no_unzip' });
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
          if (total > e.size) { try { reader.cancel(); } catch (x) { /* closed */ } throw fail(q(e.name) + ' is damaged in the zip.', { code: 'damaged' }); }
          chunks.push(r.value);
        }
      } catch (err) {
        if (err && err.folderUpload) throw err;
        throw fail(q(e.name) + ' is damaged in the zip.', { code: 'damaged' });
      }
      if (total !== e.size) throw fail(q(e.name) + ' is damaged in the zip.', { code: 'damaged' });
      out = new Uint8Array(total);
      let o = 0;
      chunks.forEach(c => { out.set(c, o); o += c.length; });
    } else {
      throw fail(q(e.name) + ' is packed in a way the browser can\u2019t unpack.', { code: 'zip_method' });
    }
    if (crc32(out) !== e.crc) throw fail(q(e.name) + ' is damaged in the zip.', { code: 'damaged' });
    return out;
  }

  // ── Scanning: what was picked, dropped or zipped → one list ──────────────
  function collector(lim, say) {
    const C = {
      lim, say,
      items: [], skipped: [], junk: 0, junkExample: '', roots: [], cuts: [], odd: [],
      seenDirs: new Set(), files: 0, visited: 0, cut: false, refused: null, label: '',
    };
    C.folderName = raw => {
      let n = cleanFolderName(nfc(raw));
      if (n.length > lim.nameMax) {
        const was = n;
        n = cleanFolderName(cut(n, lim.nameMax));
        if (!C.cuts.some(c => c.from === was)) C.cuts.push({ from: was, to: n });
      }
      return n || 'Folder';
    };
    C.junkOne = (name, key) => {
      if (key) { if (C.seenDirs.has('j:' + key)) return; C.seenDirs.add('j:' + key); }
      C.junk++;
      if (!C.junkExample) C.junkExample = String(name).replace(/\r/g, '');
    };
    C.hiddenDir = (dirs, i) => {
      const key = 'h:' + dirs.slice(0, i + 1).join('/');
      if (C.seenDirs.has(key)) return;
      C.seenDirs.add(key);
      C.skipped.push({ path: dirs.slice(0, i).map(C.folderName), name: cleanFolderName(nfc(dirs[i])) + '/', reason: 'hidden' });
    };
    C.addRoot = (raw, source, label) => { C.roots.push({ name: C.folderName(raw), source, label: String(label || raw) }); };
    // One file: the filters in order, then kept. `dirs` are raw folder names
    // (the root first), `rawName` the file's own name.
    C.consider = (dirs, rawName, size, open, origin) => {
      for (let i = 0; i < dirs.length; i++) {
        if (isSysDir(dirs[i])) { C.junkOne(dirs[i], dirs.slice(0, i + 1).join('/')); return; }
        if (isHidden(dirs[i])) { C.hiddenDir(dirs, i); return; }
      }
      if (isSysFile(rawName)) { C.junkOne(rawName); return; }
      const path = dirs.map(C.folderName);
      const name = cleanFilename(nfc(rawName));
      if (isHidden(rawName)) { C.skipped.push({ path, name, reason: 'hidden' }); return; }
      const ext = extOf(name);
      const skip = (reason, extra) => { C.skipped.push(Object.assign({ path, name, reason }, extra || {})); };
      if (ext === 'zip') return skip('zip');
      if (ext === 'heic' || ext === 'heif') return skip('heic');
      if (!C.lim.types.has(ext)) return skip('type');
      if (!(Number(size) > 0)) return skip('empty');
      if (Number(size) > C.lim.maxBytes) return skip('size', { size: Number(size) });
      if (!name || name.length > FILENAME_MAX) return skip('name');
      C.items.push({ path, name, size: Number(size), ext, image: IMAGE_EXT.has(ext), open, origin });
    };
    return C;
  }

  // A folder picked with webkitdirectory: each file's relative path, its
  // first part the folder picked (D1). A file with none is a loose file.
  function addPicked(C, files) {
    const roots = new Set();
    for (const f of Array.prototype.slice.call(files || [])) {
      if (!f) continue;
      const rel = String(f.webkitRelativePath || '');
      const parts = rel ? rel.split('/').filter(s => s !== '') : [];
      const open = () => Promise.resolve(f);
      // The folders are the path less the file's own name. A name holding a
      // backslash ("Back\slash.txt", allowed on a Mac) may come with its
      // pieces as path parts too ("Probe/Back/slash.txt"): they are its name,
      // not a folder.
      const tail = String(f.name || '').split(/[\\/]/).filter(s => s !== '');
      let cut = 1;
      if (tail.length > 1 && parts.length > tail.length && tail.every((t, i) => parts[parts.length - tail.length + i] === t)) cut = tail.length;
      if (parts.length - cut < 1) { C.consider([], f.name, f.size, open, 'disk'); continue; }
      if (!roots.has(parts[0])) { roots.add(parts[0]); C.addRoot(parts[0], 'folder', parts[0]); }
      C.consider(parts.slice(0, -cut), f.name, f.size, open, 'disk');
    }
  }

  // ── The walk of a folder dragged in ──
  // An explicit stack, readEntries() called until it answers nothing (Chrome
  // gives at most 100 entries a call), and hard caps: past any of them the
  // whole scan stops with one sentence and nothing is sent.
  const entryFile = entry => new Promise((resolve, reject) => entry.file(resolve, reject));
  async function readAll(dir) {
    const reader = dir.createReader();
    const out = [];
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch || !batch.length) return out;
      for (const e of batch) out.push(e);
      if (out.length > config.walkEntries) return out;
    }
  }
  // "…/A/B/A/B/A/B": the same run of 1 to 4 names three times in a row.
  function loops(dirs) {
    for (let k = 1; k <= 4; k++) {
      if (dirs.length < 3 * k) continue;
      const a = dirs.slice(-k).join('\u0000');
      if (dirs.slice(-2 * k, -k).join('\u0000') === a && dirs.slice(-3 * k, -2 * k).join('\u0000') === a) return true;
    }
    return false;
  }
  async function walkDir(C, root, signal) {
    C.addRoot(root.name, 'drop', root.name);
    const stack = [{ entry: root, dirs: [root.name], depth: 0 }];
    while (stack.length) {
      if (signal && signal.aborted) throw fail('stopped', { aborted: true });
      const cur = stack.pop();
      if (cur.depth > config.walkDepth || loops(cur.dirs)) { C.refused = WALK_CAP; return; }
      let children;
      try { children = await readAll(cur.entry); }
      catch (err) {
        C.skipped.push({ path: cur.dirs.slice(0, -1).map(C.folderName), name: C.folderName(cur.dirs[cur.dirs.length - 1]) + '/', reason: 'unreadable', folder: true });
        continue;
      }
      for (const ch of children) {
        if (++C.visited > config.walkEntries) { C.refused = WALK_CAP; return; }
        if (ch.isDirectory) {
          const dirs = cur.dirs.concat(ch.name);
          if (isSysDir(ch.name)) { C.junkOne(ch.name, dirs.join('/')); continue; }
          if (isHidden(ch.name)) { C.hiddenDir(dirs, dirs.length - 1); continue; }
          stack.push({ entry: ch, dirs, depth: cur.depth + 1 });
        } else if (ch.isFile) {
          if (isSysFile(ch.name)) { C.junkOne(ch.name); continue; }
          let file;
          try { file = await entryFile(ch); }
          catch (err) {
            C.skipped.push({ path: cur.dirs.map(C.folderName), name: cleanFilename(nfc(ch.name)), reason: 'unreadable' });
            continue;
          }
          C.consider(cur.dirs, ch.name, file.size, () => Promise.resolve(file), 'disk');
          C.files++;
          if (C.files > config.walkFiles) { C.cut = true; return; }
          if (C.files % 20 === 0) C.say('Looking through ' + q(C.folderName(root.name)) + '\u2026 ' + plural(C.files, 'file') + ' so far');
        }
      }
    }
  }

  // ── A zip: its directory only, every path normalised, nothing unpacked ──
  async function addZip(C, file) {
    const zname = cleanFilename(nfc(file.name));
    const base = C.folderName(zname.replace(/\.zip$/i, '')) || 'Folder';
    let z;
    try { z = await readZip(file); }
    catch (err) {
      if (err && err.code === 'too_many') { C.refused = WALK_CAP; return; }
      C.skipped.push({ path: [], name: zname, reason: 'zipfail', detail: (err && err.message) || 'This zip can\u2019t be unpacked here.' });
      return;
    }
    const recs = [];
    for (const e of z.entries) {
      if (/\/$/.test(e.name)) continue;                          // a folder's own entry
      let segs = e.name.split('/').filter(s => s !== '' && s !== '.');
      if (segs.length && /^[A-Za-z]:$/.test(segs[0])) segs.shift();
      if (!segs.length) continue;
      let odd = false;
      if (segs.includes('..')) {
        odd = true;
        segs = [segs[segs.length - 1]];
        if (segs[0] === '..') continue;
      }
      const raw = segs.pop();
      recs.push({ e, dirs: segs, raw, odd });
    }
    // System and hidden names first: the Mac's __MACOSX must not stop "one
    // top folder" being the root.
    // An entry with an odd path does not count: it goes at the top of the root.
    const kept = recs.filter(r => !r.odd && !r.dirs.some(d => isSysDir(d) || isHidden(d)) && !isSysFile(r.raw) && !isHidden(r.raw));
    const top = kept.length && kept.every(r => r.dirs.length >= 1 && r.dirs[0] === kept[0].dirs[0]) ? kept[0].dirs[0] : null;
    const rootRaw = top != null ? top : base;
    C.addRoot(rootRaw, 'zip', zname);
    for (const r of recs) {
      const dirs = r.odd ? [rootRaw] : top != null ? r.dirs : [rootRaw].concat(r.dirs);
      if (r.odd) C.odd.push(cleanFilename(nfc(r.raw)));
      const e = r.e;
      const path = () => dirs.map(C.folderName);
      const name = cleanFilename(nfc(r.raw));
      const flagged = dirs.some(d => isSysDir(d) || isHidden(d)) || isSysFile(r.raw) || isHidden(r.raw);
      if (!flagged) {
        if (e.flags & 0x1) { C.skipped.push({ path: path(), name, reason: 'locked' }); continue; }
        if (/\.zip$/i.test(name)) { C.skipped.push({ path: path(), name, reason: 'zip' }); continue; }
        if (e.method !== 0 && e.method !== 8) { C.skipped.push({ path: path(), name, reason: 'method' }); continue; }
      }
      C.consider(dirs, r.raw, e.size, () => zipEntryBytes(file, e).then(u => new Blob([u])), 'zip');
    }
    for (const n of z.repeated) {
      const segs = n.split('/').filter(s => s !== '' && s !== '.');
      const raw = segs.pop();
      if (raw == null || isSysFile(raw) || segs.some(isSysDir)) continue;
      C.skipped.push({ path: (top != null ? segs : [rootRaw].concat(segs)).map(C.folderName), name: cleanFilename(nfc(raw)), reason: 'repeat' });
    }
  }

  /**
   * scan(sources, opts, deps) → Promise<scan>
   *   sources: [{ kind: 'picked', files }  a folder picked (webkitdirectory)
   *            | { kind: 'drop', items: [{ entry, file }] }  copied inside the drop event
   *            | { kind: 'zip', file } | { kind: 'files', files }]
   *   opts:    { limits (the listing's), onProgress(message), signal }
   *   scan = { version, roots: [{ name, source, label }], items: [{ path, name, size,
   *            ext, image, open(): Promise<Blob>, origin }], skipped: [{ path, name,
   *            reason, size?, detail? }], junk, junkExample, folders, bytes, pictures,
   *            bigPictures, merged: [{ name, labels }], cuts: [{ from, to }], odd: [names],
   *            refused: sentence | null, cut: bool (more files than the walk looks at) }
   */
  async function scan(sources, opts) {
    opts = opts || {};
    const lim = limitsOf(opts.limits);
    const say = m => { if (typeof opts.onProgress === 'function') { try { opts.onProgress(m); } catch (e) { /* the page's */ } } };
    const signal = opts.signal || null;
    const C = collector(lim, say);
    for (const src of Array.isArray(sources) ? sources : []) {
      if (C.refused || C.cut) break;
      if (!src) continue;
      if (src.kind === 'picked') {
        addPicked(C, src.files);
      } else if (src.kind === 'zip') {
        say('Reading ' + q(String(src.file && src.file.name)) + '\u2026');
        if (src.file) await addZip(C, src.file);
      } else if (src.kind === 'files' || src.kind === 'drop') {
        const list = src.kind === 'files' ? Array.prototype.slice.call(src.files || []).map(f => ({ entry: null, file: f })) : (src.items || []);
        for (const x of list) {
          if (C.refused || C.cut) break;
          const entry = x && x.entry;
          if (entry && entry.isDirectory) {
            say('Looking through ' + q(C.folderName(entry.name)) + '\u2026');
            await walkDir(C, entry, signal);
            continue;
          }
          let file = x && x.file;
          if (!file && entry && entry.isFile) {
            try { file = await entryFile(entry); }
            catch (err) { C.skipped.push({ path: [], name: cleanFilename(nfc(entry.name)), reason: 'unreadable' }); continue; }
          }
          if (!file) continue;
          if (/\.zip$/i.test(String(file.name || '')) && !isSysFile(file.name) && !isHidden(file.name)) {
            say('Reading ' + q(String(file.name)) + '\u2026');
            await addZip(C, file);
          } else {
            C.consider([], file.name, file.size, () => Promise.resolve(file), 'disk');
          }
        }
      }
    }
    const full = it => it.path.concat(it.name).join('/');
    C.items.sort((a, b) => natural(full(a), full(b)));
    C.skipped.sort((a, b) => natural(a.path.concat(a.name).join('/'), b.path.concat(b.name).join('/')));
    const folders = new Set();
    let bytes = 0, pictures = 0, bigPictures = 0;
    for (const it of C.items) {
      for (let i = 1; i <= it.path.length; i++) folders.add(it.path.slice(0, i).map(fold).join('/'));
      bytes += it.size;
      if (it.image) { pictures++; if (it.size > config.ocrImageBytes) bigPictures++; }
    }
    const byName = new Map();
    for (const r of C.roots) {
      const k = fold(r.name);
      if (!byName.has(k)) byName.set(k, { name: r.name, labels: [] });
      const g = byName.get(k);
      if (!g.labels.includes(r.label)) g.labels.push(r.label);
    }
    const merged = [];
    byName.forEach(g => { if (g.labels.length > 1) merged.push(g); });
    return {
      version: VERSION,
      roots: C.roots, items: C.items, skipped: C.skipped, junk: C.junk, junkExample: C.junkExample || '.DS_Store',
      folders: folders.size, bytes, pictures, bigPictures, merged, cuts: C.cuts, odd: C.odd,
      refused: C.refused, cut: C.cut,
    };
  }

  // ── Where each file goes (§6) ─────────────────────────────────────────────
  function treeOf(folders) {
    const byId = new Map();
    for (const f of Array.isArray(folders) ? folders : []) {
      const id = Number(f && f.id);
      if (Number.isFinite(id) && id > 0 && !byId.has(id)) byId.set(id, f);
    }
    const up = new Map();
    byId.forEach((f, id) => {
      const p = f.parentId == null ? null : Number(f.parentId);
      up.set(id, p !== id && byId.has(p) ? p : null);
    });
    byId.forEach((f, id) => {
      const seen = new Set([id]);
      let prev = id;
      for (let p = up.get(id); p != null; prev = p, p = up.get(p)) {
        if (seen.has(p)) { up.set(prev, null); break; }
        seen.add(p);
      }
    });
    const kids = new Map();
    byId.forEach((f, id) => {
      const p = up.get(id);
      if (!kids.has(p)) kids.set(p, []);
      kids.get(p).push(f);
    });
    return { byId, up, kids };
  }
  function depthIn(tree, id) {
    let n = 0;
    for (let f = id == null ? null : tree.byId.get(Number(id)); f; f = tree.byId.get(tree.up.get(Number(f.id)))) n++;
    return n;
  }
  const filingOfFolder = f => ({ visibility: f.visibility, division: f.division || null, minLevel: f.minLevel || f.min_level || 'basic' });

  /**
   * plan(scan, ctx) → { destId, destName, problem: null | 'gone' | 'filing',
   *   nodes: [{ key, parentKey, name, depth, id, existing, reused, second }],
   *   itemDest: [node key per scan item], newCount, over, seconds: [names],
   *   flattened: [{ to: [names], files }] }
   *   ctx: { folders (the listing's), destId (null: the top), filing, limits, only: [item indexes] }
   * The same scan planned on a fresher listing gives the same keys, so two
   * plans can be compared (samePlan).
   */
  function plan(scanned, ctx) {
    ctx = ctx || {};
    const lim = limitsOf(ctx.limits);
    const filing = filingOf(ctx.filing);
    const tree = treeOf(ctx.folders);
    const destId = ctx.destId == null ? null : Number(ctx.destId);
    const out = { destId, destName: null, problem: null, nodes: [], itemDest: [], newCount: 0, over: false,
      seconds: [], flattened: [], filing };
    if (destId != null) {
      const d = tree.byId.get(destId);
      if (!d) { out.problem = 'gone'; return out; }
      out.destName = String(d.name || '');
      if (!within(filing, filingOfFolder(d))) { out.problem = 'filing'; return out; }
    }
    const base = depthIn(tree, destId);
    const room = Math.max(0, lim.maxDepth - base);
    const nodes = new Map();
    nodes.set('', { key: '', parentKey: null, name: out.destName, depth: base, id: destId, existing: true, reused: false, second: false });
    const flat = new Map();
    const only = Array.isArray(ctx.only) ? new Set(ctx.only) : null;
    (scanned && scanned.items || []).forEach((it, idx) => {
      if (only && !only.has(idx)) { out.itemDest[idx] = null; return; }
      let p = it.path;
      if (p.length > room) {
        const to = p.slice(0, room);
        const k = to.map(fold).join('/');
        if (!flat.has(k)) flat.set(k, { to, files: 0 });
        flat.get(k).files++;
        p = to;
      }
      let key = '';
      for (let i = 0; i < p.length; i++) {
        const k = key + '/' + fold(p[i]);
        if (!nodes.has(k)) {
          const parent = nodes.get(key);
          const node = { key: k, parentKey: key, name: p[i], depth: parent.depth + 1, id: null, existing: false, reused: false, second: false };
          if (parent.existing) {
            const same = (tree.kids.get(parent.id == null ? null : Number(parent.id)) || [])
              .filter(f => fold(cleanFolderName(nfc(f.name))) === fold(p[i]));
            const fit = same.filter(f => within(filing, filingOfFolder(f))).sort((a, b) => Number(a.id) - Number(b.id));
            if (fit.length) { node.id = Number(fit[0].id); node.existing = true; node.reused = true; }
            else if (same.length) { node.second = true; out.seconds.push(p[i]); }
          }
          nodes.set(k, node);
        }
        key = k;
      }
      out.itemDest[idx] = key;
    });
    out.nodes = Array.from(nodes.values());
    out.newCount = out.nodes.filter(n => !n.existing).length;
    out.over = out.newCount > config.maxNewFolders;
    out.flattened = Array.from(flat.values());
    return out;
  }
  // Whether a plan worked out again on a fresher listing still does the same.
  function samePlan(a, b) {
    if (!a || !b || a.problem || b.problem || a.destId !== b.destId) return false;
    if (a.nodes.length !== b.nodes.length) return false;
    const m = new Map(b.nodes.map(n => [n.key, n]));
    return a.nodes.every(n => { const o = m.get(n.key); return o && o.id === n.id && o.existing === n.existing; });
  }

  // ── The ready step (§8.1) ──
  const SKIP_WORDS = {
    type: 'Not a type the library takes',
    heic: 'HEIC photos',
    size: 'Over 20 MB',
    empty: 'Empty',
    hidden: 'Hidden',
    name: 'Name too long',
    zip: 'Zips inside the folder are not unpacked',
    locked: 'Locked with a password',
    damaged: 'Damaged in the zip',
    method: 'Packed in a way the browser can\u2019t unpack',
    repeat: 'Held more than once in the zip',
    unreadable: 'Could not be read from this computer',
    zipfail: 'Zips that can\u2019t be unpacked here',
    changed: 'Changed or could not be read since it was checked',
    same: 'Same file as another in this folder',
    refused: 'Refused by the library',
  };
  const SKIP_ORDER = ['type', 'heic', 'size', 'empty', 'hidden', 'changed', 'unreadable', 'zip', 'zipfail', 'locked', 'damaged', 'method',
    'repeat', 'name', 'same', 'refused'];
  const labelOf = x => (x.path && x.path.length > 1 ? x.path.slice(1).concat(x.name) : [x.name]).join('/');
  const fullOf = x => (x.path || []).concat(x.name).join('/');
  function skipName(x) {
    if (x.reason === 'size' && x.size) return labelOf(x) + ' (' + (x.size / MB).toFixed(1) + ' MB)';
    if (x.reason === 'same' && x.sameAs) return labelOf(x) + ' (same as ' + x.sameAs + ')';
    if ((x.reason === 'zipfail' || x.reason === 'refused') && x.detail) return labelOf(x) + ' \u2014 ' + x.detail;
    return labelOf(x);
  }
  function skipGroups(list) {
    const by = new Map();
    for (const x of list) {
      if (!by.has(x.reason)) by.set(x.reason, []);
      by.get(x.reason).push(x);
    }
    const out = [];
    for (const r of SKIP_ORDER.concat(Array.from(by.keys()).filter(k => !SKIP_ORDER.includes(k)))) {
      const xs = by.get(r);
      if (!xs || !xs.length) continue;
      let tail = '';
      if (r === 'type') tail = ALLOWED_WORDS;
      else if (r === 'heic') tail = 'Export them as JPG.';
      else if (r === 'zip') tail = 'Upload each zip on its own.';
      out.push({ reason: r, text: (SKIP_WORDS[r] || 'Skipped') + ' (' + num(xs.length) + ')', names: xs.map(skipName), tail });
    }
    return out;
  }
  const destWords = P => (P.destId == null ? 'the library' : q(P.destName));
  // The folders the run puts directly into the destination.
  const topNodes = P => P.nodes.filter(n => n.parentKey === '');
  function whereLine(n, folders, bytes, P, looseN) {
    const head = plural(n, 'file') + (folders ? ' in ' + plural(folders, 'folder') : '') + ' (' + sizeWords(bytes) + ') go' + (n === 1 ? 'es' : '') + ' into ' + destWords(P);
    const tops = topNodes(P);
    if (!tops.length) return head + '.';
    const made = tops.filter(t => !t.existing), used = tops.filter(t => t.existing);
    const parts = [];
    if (made.length) parts.push((made.length === 1 ? 'a new folder ' : plural(made.length, 'new folder') + ' ') + made.map(t => q(t.name)).join(', '));
    if (used.length) parts.push((used.length === 1 ? 'the folder ' : 'the folders ') + used.map(t => q(t.name)).join(', ') + ' already there');
    return head + ', in ' + parts.join(' and ') + (looseN ? ' (and ' + plural(looseN, 'file') + ' loose)' : '') + '.';
  }
  function noteBlocks(scanned, P, past) {
    const out = [];
    for (const g of scanned.merged || []) {
      out.push({ id: 'merged', cls: 's', text: g.labels.map(q).join(' and ') + ' ' + (past ? 'both went' : 'both go') + ' into one folder ' + q(g.name) + '.' });
    }
    for (const c of scanned.cuts || []) {
      out.push({ id: 'cut', cls: 's', text: 'The folder name ' + q(c.from.slice(0, 40) + (c.from.length > 40 ? '\u2026' : '')) + ' ' + (past ? 'was' : 'is') + ' cut to its first ' + c.to.length + ' characters.' });
    }
    if (P) {
      for (const s of P.seconds || []) {
        out.push({ id: 'second', cls: 's', text: past ? 'Made a second ' + q(s) + ' because the one there is shared more narrowly.'
          : 'A second ' + q(s) + ' will be made, because the one there is shared more narrowly.' });
      }
      for (const f of P.flattened || []) {
        const to = f.to.length ? q(f.to.join(' \u203a ')) : destWords(P);
        out.push({ id: 'flat', cls: 's', text: 'Folders go at most 8 levels deep, so ' + plural(f.files, 'file') + ' from deeper folders ' + (past ? 'went' : 'go') + ' into ' + to + '.' });
      }
    }
    if ((scanned.odd || []).length) {
      out.push({ id: 'odd', cls: 's', text: plural(scanned.odd.length, 'file') + ' had an odd path in the zip and ' + (scanned.odd.length === 1 ? (past ? 'was' : 'is') : (past ? 'were' : 'are')) + ' put at the top of it.', names: scanned.odd.slice() });
    }
    return out;
  }

  /**
   * describe(scan, plan, ctx) → { blocks: [{ id, text, cls?, names?, tail? }], count, bytes, canSend, button }
   *   ctx: { filingWords }. The page draws every block as text.
   */
  function describe(scanned, P, ctx) {
    ctx = ctx || {};
    const blocks = [];
    const items = scanned.items;
    const n = items.length;
    let canSend = n > 0 && !scanned.refused && !scanned.cut;
    if (scanned.refused) {
      blocks.push({ id: 'refused', cls: 'err', text: scanned.refused });
      return { blocks, count: 0, bytes: 0, canSend: false, button: '' };
    }
    const one = scanned.roots.length === 1 && items.every(it => it.path.length >= 1);
    const what = one ? 'This folder has ' : 'This upload has ';
    if (scanned.cut) {
      blocks.push({ id: 'over', cls: 'err', text: what + 'more than ' + num(config.walkFiles) + ' files. One upload takes up to ' + num(config.maxFiles) +
        ' files and 1 GB: upload its subfolders one at a time.' });
      return { blocks, count: n, bytes: scanned.bytes, canSend: false, button: '' };
    }
    if (n > config.maxFiles || scanned.bytes > config.maxBytes) {
      blocks.push({ id: 'over', cls: 'err', text: what + plural(n, 'file') + ' (' + sizeWords(scanned.bytes) + '). One upload takes up to ' + num(config.maxFiles) +
        ' files and 1 GB: upload its subfolders one at a time.' });
      canSend = false;
    } else if (P && P.over) {
      blocks.push({ id: 'over', cls: 'err', text: what + plural(P.newCount, 'new folder') + ' to make. One upload makes up to ' + num(config.maxNewFolders) +
        ' folders: upload its subfolders one at a time.' });
      canSend = false;
    }
    if (!n) {
      blocks.push({ id: 'none', cls: 'err', text: 'Nothing in what you chose can be added to the library.' });
    } else if (P && !P.problem) {
      const looseN = items.filter((it, i) => P.itemDest[i] === '').length;
      const folders = P.nodes.filter(x => x.key !== '').length;
      blocks.push({ id: 'where', cls: 'lead', text: whereLine(n, folders, scanned.bytes, P, P.nodes.length > 1 ? looseN : 0) });
    }
    if (ctx.filingWords) blocks.push({ id: 'who', cls: 'lead', text: 'Who can read them: ' + ctx.filingWords + '.' });
    const plain = scanned.skipped.filter(x => x.reason !== 'hidden' && x.reason !== 'heic');
    if (plain.length) {
      blocks.push({ id: 'skipped', cls: 's', text: plural(plain.length, 'file') + ' will be skipped.', groups: skipGroups(plain) });
    }
    if (scanned.junk) {
      blocks.push({ id: 'junk', cls: 's', text: 'Left out ' + plural(scanned.junk, 'system file') + ' such as ' + scanned.junkExample + '.' });
    }
    const hidden = scanned.skipped.filter(x => x.reason === 'hidden');
    if (hidden.length) {
      const dirs = hidden.filter(x => /\/$/.test(x.name)).length, files = hidden.length - dirs;
      const parts = [];
      if (files) parts.push(plural(files, 'hidden file'));
      if (dirs) parts.push(plural(dirs, 'hidden folder'));
      blocks.push({ id: 'hidden', cls: 's', text: parts.join(' and ') + (hidden.length === 1 ? ' is' : ' are') + ' skipped.', names: hidden.map(labelOf) });
    }
    if (scanned.pictures) {
      // A picture over 3.75 MB (or 8,000 pixels on a side) is read too, from
      // a smaller copy the server makes for that read (api/lib/doc-ocr.js);
      // one it cannot read is named after the upload ('bigpictures-reread'
      // with Read again where the library offers it, else 'bigpictures').
      const t = plural(scanned.pictures, 'picture') + (scanned.pictures === 1 ? ' will be' : ' will be') + ' read by the scan reader, which takes longer (scanned PDFs too).';
      blocks.push({ id: 'pictures', cls: 's', text: t });
    }
    const heic = scanned.skipped.filter(x => x.reason === 'heic');
    if (heic.length) blocks.push({ id: 'heic', cls: 'warn', text: 'HEIC photos are not taken (' + num(heic.length) + '): export them as JPG.', names: heic.map(labelOf) });
    for (const b of noteBlocks(scanned, P, false)) blocks.push(b);
    if (n) blocks.push({ id: 'dups', cls: 's', text: 'Files already in these folders are not sent again.' });
    return { blocks, count: n, bytes: scanned.bytes, canSend: canSend && Boolean(P) && !P.problem,
      button: 'Upload ' + plural(n, 'file') };
  }

  // ── Sending (§8) ──────────────────────────────────────────────────────────
  // A dropped connection, a request timeout, the server's trouble and the
  // platform's own 429 (not the endpoint's JSON) may have done what was asked
  // and lost the answer: tried again. Everything else is an answer.
  const openLimit = err => Boolean(err) && (err.code === 'open_uploads' || (err.status === 429 && err.endpoint === true));
  const ambiguous = err => !err || err.status === 0 || err.status == null || err.status === 408 || err.status >= 500
    || (err.status === 429 && !openLimit(err));
  const STOPPED = { stopped: true };
  const stopErr = (sentence, code) => ({ stopRun: true, sentence, code: code || null });
  function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
  }

  /**
   * upload(scan, filing, opts, deps) → Promise<result>
   *   filing: { visibility, division, minLevel, folderId } (folderId: where it goes; null the top)
   *   opts:   { plan (plan() on the listing read when Upload was pressed), skipElsewhere,
   *             retryRefused, only: [item indexes], signal (Stop), touch, onProgress(p) }
   *           p = { stage: 'check' | 'folder' | 'send' | 'wait' | 'finish', message, retry,
   *                 bytesSent, bytesTotal, n, of, counts: { added, already, skipped },
   *                 stopHidden, offer: null | { text, names, plans, remove() } }
   *   deps:   { request(method, qs, payload, signal) (mathis.js's libFetch), list() → the
   *             listing, keepDelete(id) (a keepalive DELETE ?ifUploading=1), limits, window }
   *   result: { stopped, userStop, interrupted, error, errorCode, dest, roots, total, added,
   *             already, stillReading, unread, refused, elsewhere, skipped, failed, junk,
   *             junkExample, notes, foldersMade, left, requests }
   */
  async function upload(scanned, filing, opts, deps) {
    opts = opts || {};
    deps = deps || {};
    const request = deps.request;
    if (typeof request !== 'function') throw fail('The library could not be reached from this page.');
    const sub = subtleOf();
    if (!sub) throw fail(NO_SUBTLE);
    const P = opts.plan;
    if (!scanned || !Array.isArray(scanned.items) || !P || P.problem || scanned.refused || scanned.cut) throw fail(NOT_READY);
    const only = Array.isArray(opts.only) ? new Set(opts.only) : null;
    const F = filingOf(filing);
    const destId = P.destId;
    const destName = P.destName;
    const win = deps.window || (typeof window !== 'undefined' ? window : null);
    const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    const maxSenders = opts.touch ? config.parallelTouch : config.parallel;
    const outer = opts.signal || null;

    const nodes = new Map(P.nodes.map(n => [n.key, Object.assign({}, n, { made: null, adopted: false, madeByRun: false, started: 0 })]));
    const units = [];
    scanned.items.forEach((it, idx) => {
      if (only && !only.has(idx)) return;
      const node = nodes.get(P.itemDest[idx]);
      if (!node) return;
      units.push({ idx, it, node, size: it.size, sha: null, state: 'queued', checked: deferred() });
    });
    if (!only && units.length > config.maxFiles) throw fail(NOT_READY);
    if (!only && units.reduce((n, u) => n + u.size, 0) > config.maxBytes) throw fail(NOT_READY);

    const R = {
      stopped: false, userStop: false, interrupted: false, sentence: null, code: null,
      ctl: new AbortController(),
      rows: new Map(),          // id → { unit, finishSent } — rows this run's own starts returned
      started: new Set(),       // every id this run's starts returned
      starts: new Set(),        // starts in flight (promises)
      tree: treeOf([]),
      left: 0,
      requests: {},
      inRow: 0,
      waitSince: null,
      offerAsked: false,
      back: null,
      relisting: null,
      madeCount: 0,
    };
    const res = {
      added: [], already: [], stillReading: [], refused: [], elsewhere: [], skipped: [], failed: [],
    };
    let total = units.reduce((n, u) => n + u.size, 0);
    let sent = 0;
    let toSend = units.length;
    let sendNo = 0;
    let stage = 'check', message = '', retryLine = '', offer = null, onlyFinishes = false, activeSenders = 0;

    const counts = () => ({ added: res.added.length, already: res.already.length + res.elsewhere.filter(e => e.skipped).length,
      skipped: res.skipped.length + res.refused.length + (only ? 0 : scanned.skipped.length) });
    function say(patch) {
      if (patch) {
        if ('stage' in patch) stage = patch.stage;
        if ('message' in patch) message = patch.message;
        if ('retry' in patch) retryLine = patch.retry;
        if ('offer' in patch) offer = patch.offer;
      }
      if (typeof opts.onProgress !== 'function') return;
      try {
        opts.onProgress({ stage, message, retry: retryLine, bytesSent: sent, bytesTotal: total, n: sendNo, of: toSend,
          counts: counts(), stopHidden: onlyFinishes, offer });
      } catch (e) { /* the page's own trouble */ }
    }
    const tally = kind => { R.requests[kind] = (R.requests[kind] || 0) + 1; };

    // ── Stopping ──
    const waiters = [];
    const wake = () => { waiters.splice(0).forEach(f => f()); };
    const waitWake = () => new Promise(r => waiters.push(r));
    function stop(sentence, code) {
      if (R.stopped) return;
      R.stopped = true;
      R.sentence = sentence || null;
      R.code = code || null;
      try { R.ctl.abort(); } catch (e) { /* aborted */ }
      units.forEach(u => u.checked.resolve());
      wake();
      pump();
    }
    const onOuter = () => {
      if (onlyFinishes) return;       // Stop is hidden then: a finish can't be stopped
      R.userStop = true;
      stop(null, 'stopped');
    };
    if (outer) {
      if (outer.aborted) onOuter();
      else outer.addEventListener('abort', onOuter);
    }
    function nap(ms, abortable) {
      return new Promise((resolve, reject) => {
        const sig = abortable === false ? null : R.ctl.signal;
        if (sig && sig.aborted) { reject(STOPPED); return; }
        const t = setTimeout(() => { if (sig) sig.removeEventListener('abort', off); resolve(); }, ms);
        function off() { clearTimeout(t); reject(STOPPED); }
        if (sig) sig.addEventListener('abort', off, { once: true });
      });
    }

    // One request, tried again (with backoff) when it may not have arrived.
    // o.abortable false: Stop is not passed on (start, finish, take-back).
    async function call(kind, method, qs, payload, o) {
      o = o || {};
      for (let attempt = 0; ; attempt++) {
        if (o.abortable !== false && R.stopped) throw STOPPED;
        tally(kind);
        try {
          const j = await request(method, qs, payload, o.abortable === false ? undefined : R.ctl.signal);
          if (attempt) say({ retry: '' });
          return j;
        } catch (err) {
          if (o.abortable !== false && R.ctl.signal.aborted) throw STOPPED;
          if (!ambiguous(err) || attempt >= config.retryDelays.length || (o.stopWait && R.stopped)) throw err;
          const ms = config.retryDelays[attempt] * (0.85 + Math.random() * 0.3);
          say({ retry: 'Connection dropped \u2014 trying again in ' + Math.max(1, Math.round(ms / 1000)) + ' s\u2026' });
          await nap(ms, o.abortable);
        }
      }
    }
    // The sentence a refusal stops the run with.
    function sentenceFor(err, folderName) {
      if (!err) return 'The upload stopped.';
      if (err.status === 403 && err.code === 'filing') return NO_FILING;
      if (err.code === 'no_folder') {
        const n = folderName || destName;
        return n ? q(n) + ' is no longer in your library (deleted, or no longer shared with you), so the rest was not uploaded.'
          : 'A folder of this upload is no longer in your library, so the rest was not uploaded.';
      }
      return String(err.message || 'The library refused the upload.');
    }

    // ── The listing, read again ──
    async function relist() {
      if (!R.relisting) {
        R.relisting = (async () => {
          if (typeof deps.list !== 'function') throw stopErr('The library list could not be read again just now.');
          tally('list');
          const j = await deps.list();
          R.tree = treeOf(j && j.folders);
          return R.tree;
        })().then(t => { R.relisting = null; return t; }, err => { R.relisting = null; throw err; });
      }
      return R.relisting;
    }
    // 409 changed: the listing read again, the destination and the filing
    // checked again on it; the request is tried once more by its caller.
    async function afterChanged(err) {
      let t;
      try { t = await relist(); }
      catch (e) { if (e && e.stopRun) throw e; throw stopErr(sentenceFor(err)); }
      if (destId != null) {
        const d = t.byId.get(Number(destId));
        if (!d) throw stopErr(sentenceFor({ code: 'no_folder' }), 'no_folder');
        if (!within(F, filingOfFolder(d))) throw stopErr(q(destName) + ' is now shared more narrowly than the Who can read it choice, so the rest was not uploaded.', 'not_within');
      }
    }

    // ── Folders: made just before their first file, parents first ──
    function ensureFolder(node) {
      if (node.id != null) return Promise.resolve(node.id);
      if (node.key === '') return Promise.resolve(destId);
      if (!node.made) {
        node.made = (async () => {
          const pid = await ensureFolder(nodes.get(node.parentKey));
          return makeFolder(node, pid);
        })();
      }
      return node.made;
    }
    // A folder of this name, filing and owner made since `snapshot` (the
    // parent's children as this run last knew them): a create whose answer
    // was lost. Clock-free.
    function adoptable(t, pid, name, snapshot) {
      const kids = t.kids.get(pid == null ? null : Number(pid)) || [];
      const hit = kids.filter(f => f.mine === true && !snapshot.has(Number(f.id)) && cleanFolderName(nfc(f.name)) === name && sameFiling(filingOfFolder(f), F))
        .sort((a, b) => Number(a.id) - Number(b.id));
      return hit[0] || null;
    }
    // The listing read again after a create may have been lost, tried again
    // with the backoff: never passed over (a create sent again blind could
    // make the folder twice). Past the tries, the run stops.
    async function relistSurely(err) {
      for (let k = 0; ; k++) {
        if (R.stopped) throw STOPPED;
        try { return await relist(); }
        catch (e) {
          if (e && e.stopRun) throw e;
          if (R.ctl.signal.aborted) throw STOPPED;
          if (k >= config.retryDelays.length) throw stopErr(sentenceFor(err));
          await nap(config.retryDelays[k] * (0.85 + Math.random() * 0.3));
        }
      }
    }
    async function makeFolder(node, pid) {
      say({ stage: activeSenders && sendNo ? stage : 'folder', message: 'Making folder ' + q(node.name) + '\u2026' });
      const snapshot = new Set((R.tree.kids.get(pid == null ? null : Number(pid)) || []).map(f => Number(f.id)));
      // createRef: the same on every try of this create, so a create sent
      // again (by this page, or by the browser itself on a dropped
      // connection, which this page never sees) gets the folder it made back.
      const body = Object.assign({ action: 'folder_create', name: node.name, parentId: pid == null ? null : Number(pid) }, F, { createRef: newRef() });
      let changedOnce = false;
      for (let attempt = 0; ; attempt++) {
        if (R.stopped) throw STOPPED;
        tally('folder_create');
        try {
          const j = await request('POST', '', body, R.ctl.signal);
          const f = j && j.folder;
          if (!f || f.id == null) throw stopErr('The library did not say which folder it made. Upload the same folder again to send the rest.');
          node.id = Number(f.id);
          node.madeByRun = true;
          R.madeCount++;
          return node.id;
        } catch (err) {
          if (err && err.stopRun) throw err;
          if (R.ctl.signal.aborted) throw STOPPED;
          if (ambiguous(err)) {
            // Lost on the way back? Read the listing and take the folder that
            // create made, if it did. Never deleted by this run's clean-up.
            // Sent again only once the listing has been read and holds none.
            const t = await relistSurely(err);
            const hit = adoptable(t, pid, node.name, snapshot);
            if (hit) { node.id = Number(hit.id); node.adopted = true; return node.id; }
            if (attempt >= config.retryDelays.length) throw stopErr(sentenceFor(err));
            await nap(config.retryDelays[attempt] * (0.85 + Math.random() * 0.3));
            continue;
          }
          if (err.code === 'changed' && !changedOnce) { changedOnce = true; await afterChanged(err); continue; }
          if (err.code === 'no_folder') throw stopErr(sentenceFor(err, pid === destId ? destName : (R.tree.byId.get(Number(pid)) || {}).name), 'no_folder');
          throw stopErr(sentenceFor(err), err.code || ('status_' + err.status));
        }
      }
    }

    // ── Slots: rows between start and finish-sent ──
    let cap = maxSenders;
    let held = 0;
    let finishSentTick = deferred();
    async function slot() {
      while (!R.stopped && held >= cap) await waitWake();
      if (R.stopped) throw STOPPED;
      held++;
    }
    function release() { held--; wake(); }
    function finishSent() {
      const d = finishSentTick;
      finishSentTick = deferred();
      d.resolve();
      wake();
    }

    // ── The finish pool: up to 3 at once, PDFs over 8 MB one at a time ──
    const pool = { queue: [], running: 0, big: 0, all: [] };
    function poolAdd(e) {
      e.sent = deferred();
      e.done = deferred();
      pool.queue.push(e);
      pool.all.push(e);
      pump();
      return e.sent.promise;
    }
    function pump() {
      for (;;) {
        if (pool.running >= config.finishParallel) return;
        const i = pool.queue.findIndex(e => !e.big || pool.big === 0);
        if (i < 0) return;
        const e = pool.queue.splice(i, 1)[0];
        if (R.stopped) { e.sent.resolve(false); e.done.resolve(); continue; }
        pool.running++;
        if (e.big) pool.big++;
        runFinish(e).then(() => {
          pool.running--;
          if (e.big) pool.big--;
          e.done.resolve();
          pump();
          drawFinishing();
        });
      }
    }
    async function runFinish(e) {
      const row = R.rows.get(e.id);
      if (row) row.finishSent = true;
      e.sent.resolve(true);
      let doc = null, err = null;
      try {
        const p = call('finish', 'POST', '', { action: 'finish', id: e.id }, { abortable: false });
        if (!e.stuck) finishSent();
        const j = await p;
        doc = j && j.document;
      } catch (x) { err = x; }
      if (!doc && err && !ambiguous(err) && row) {
        // Refused (not lost): still unfinished, so taken back like any other.
        row.finishSent = false;
        e.unit.node.started--;
        await takeBackOne(e.id);
      }
      e.settled = true;
      settleFinish(e, doc, err);
    }
    function settleFinish(e, doc, err) {
      const u = e.unit;
      const entry = { name: u.it.name, label: labelOf(u.it), path: u.it.path, doc: doc || null };
      if (e.stuck) {
        if (doc) res.already.push(Object.assign(entry, { copy: doc, how: 'stuck' }));
        else res.already.push(Object.assign(entry, { copy: e.copy, how: 'stuck' }));
        return say();
      }
      if (!doc) {
        if (err && !ambiguous(err)) {
          res.failed.push(Object.assign(entry, { sentence: String(err.message || 'It could not be finished.') }));
        } else {
          // Sent, and no answer: the library reads it whatever this page does.
          res.added.push(entry);
          res.stillReading.push(entry);
        }
        return say();
      }
      if (doc.status === 'processing') res.stillReading.push(entry);
      res.added.push(entry);
      if (u.elsewhere) res.elsewhere.push({ name: u.it.name, label: labelOf(u.it), elsewhere: u.elsewhere, skipped: false });
      say();
    }
    function drawFinishing() {
      if (!onlyFinishes || R.stopped) return;
      const left = pool.running + pool.queue.length;
      if (left) say({ stage: 'finish', message: 'Reading the last ' + plural(left, 'file') + '\u2026 They finish even if you close the page.' });
    }

    // ── Skipping ──
    function skip(u, reason, extra) {
      if (u.state === 'skip') return;
      u.state = 'skip';
      total -= u.size;
      toSend--;
      if (reason) res.skipped.push(Object.assign({ path: u.it.path, name: u.it.name, reason }, extra || {}));
      say();
    }
    function settle(u, state) {
      u.state = state;
      if (state !== 'send') { total -= u.size; toSend--; }
    }

    // ── The check: fingerprints, then have, ahead of the senders ──
    const seen = new Map();
    async function flush(batch) {
      if (!batch.length || R.stopped) return;
      const items = batch.map(u => ({ sha256: u.sha, name: u.it.name, folderId: u.node.id != null ? u.node.id : (u.node.key === '' ? destId : null),
        fresh: u.node.id == null && u.node.key !== '' }));
      let j;
      try { j = await call('have', 'POST', '', { action: 'have', filing: F, items }); }
      catch (err) {
        if (err === STOPPED) throw err;
        if (err && (err.status === 400 || err.status === 404 || err.status === 405)) {
          throw stopErr(R.started.size ? CANT_CHECK_LATER : CANT_CHECK, 'cant_check');
        }
        throw stopErr(sentenceFor(err), err && err.code);
      }
      const byKey = new Map();
      for (const a of Array.isArray(j && j.have) ? j.have : []) {
        if (!a || typeof a !== 'object') continue;
        const k = JSON.stringify([String(a.sha256 || '').toLowerCase(), String(a.name || ''), a.folderId == null ? null : Number(a.folderId), a.fresh === true]);
        if (!byKey.has(k)) byKey.set(k, a);
      }
      batch.forEach((u, i) => {
        const it = items[i];
        const a = byKey.get(JSON.stringify([it.sha256, it.name, it.folderId == null ? null : Number(it.folderId), it.fresh])) || null;
        verdict(u, a);
        u.checked.resolve();
      });
      say();
    }
    function verdict(u, a) {
      const v = a && a.verdict;
      const entry = { name: u.it.name, label: labelOf(u.it), path: u.it.path };
      if (v === 'present' && a.copy) { settle(u, 'already'); res.already.push(Object.assign(entry, { copy: a.copy, how: 'present' })); return; }
      if (v === 'stuck_mine' && a.copy && a.copy.id != null) {
        settle(u, 'stuck');
        poolAdd({ id: Number(a.copy.id), unit: u, stuck: true, copy: a.copy, big: false });
        return;
      }
      if (v === 'present_unread' && a.copy) { settle(u, 'already'); res.already.push(Object.assign(entry, { copy: a.copy, how: 'unread' })); return; }
      if (v === 'refused_before' && a.copy && !opts.retryRefused) {
        settle(u, 'refused');
        res.refused.push(Object.assign(entry, { copy: a.copy, idx: u.idx }));
        return;
      }
      if (a && a.elsewhere && opts.skipElsewhere) {
        settle(u, 'elsewhere');
        res.elsewhere.push({ name: u.it.name, label: labelOf(u.it), elsewhere: a.elsewhere, skipped: true });
        return;
      }
      u.state = 'send';
      if (a && a.elsewhere) u.elsewhere = a.elsewhere;
    }
    // The files before `upto` the check has passed on to the senders (in a
    // batch, or answered) that no sender has taken yet. A file the check
    // skipped (the same as another here, changed, damaged…) is not counted:
    // it holds no sender up, and a window filled with them (110 copies of one
    // blank form) would keep the batch unsent while every sender waited on a
    // file in it, for good.
    function ahead(upto) {
      let n = 0, answered = 0;
      for (let j = 0; j < upto; j++) {
        const x = units[j];
        if (x.taken || x.state === 'skip') continue;
        n++;
        if (x.state !== 'queued') answered++;
      }
      return { n, answered };
    }
    async function checker() {
      let batch = [];
      let first = true;
      for (let i = 0; i < units.length; i++) {
        if (R.stopped) return;
        const u = units[i];
        // 100 passed on ahead of the senders: wait for them. At least 50 of
        // those have their answer already (a batch holds 50 at most), so the
        // batch is not sent early: the checks go 50 at a time, not one per
        // file sent. Should none of them have one (all in the batch), the
        // batch goes now: a sender may be waiting on it.
        for (;;) {
          if (R.stopped) return;
          const a = ahead(i);
          if (a.n < config.checkAhead) break;
          if (!a.answered && batch.length) { await flush(batch); batch = []; first = false; continue; }
          await waitWake();
        }
        if (!sendNo && !activeSenders) say({ stage: 'check', message: 'Checking ' + num(i + 1) + ' of ' + plural(units.length, 'file') + '\u2026' });
        let bytes = null;
        try {
          bytes = await bytesOf(await u.it.open());
          if (R.stopped) return;
          u.sha = hex(await sub.digest('SHA-256', bytes));
        } catch (err) {
          if (R.stopped) return;
          if (err && err.code === 'no_unzip') throw stopErr(err.message, 'no_unzip');
          skip(u, err && err.code === 'damaged' ? 'damaged' : err && err.code === 'zip_method' ? 'method' : err && err.code === 'locked' ? 'locked' : 'unreadable');
          u.checked.resolve();
          continue;
        }
        if (bytes.length !== u.size) {
          skip(u, 'changed');
          u.checked.resolve();
          continue;
        }
        bytes = null;
        // D4: one copy per destination folder.
        const dk = u.sha + '|' + u.node.key;
        if (seen.has(dk)) {
          skip(u, 'same', { sameAs: fullOf(seen.get(dk).it) });
          u.checked.resolve();
          continue;
        }
        seen.set(dk, u);
        batch.push(u);
        if (batch.length >= (first ? config.haveFirst : config.haveBatch)) { await flush(batch); batch = []; first = false; }
      }
      if (batch.length) await flush(batch);
    }

    // ── Sending one file ──
    const REQUEUED = { requeued: true };
    async function startOne(u, folderId, ref) {
      const body = { action: 'start', filename: u.it.name, sizeBytes: u.size, sha256: u.sha, visibility: F.visibility, uploadRef: ref };
      if (F.division) body.division = F.division;
      if (F.minLevel) body.minLevel = F.minLevel;
      if (folderId != null) body.folderId = Number(folderId);
      let changedOnce = false;
      let afterStop = false;
      for (let attempt = 0; ; attempt++) {
        tally('start');
        const p = request('POST', '', body);       // never aborted halfway
        R.starts.add(p);
        let j;
        try { j = await p; }
        catch (err) {
          R.starts.delete(p);
          if (ambiguous(err)) {
            // The insert may have committed: the same ref again answers with
            // its row (or makes it now). After a stop, once more at once, so
            // the row can be taken back.
            if (R.stopped) {
              if (afterStop) { R.left++; throw STOPPED; }
              afterStop = true;
              continue;
            }
            if (attempt >= config.retryDelays.length) throw Object.assign(err, { outOfTries: true });
            const ms = config.retryDelays[attempt] * (0.85 + Math.random() * 0.3);
            say({ retry: 'Connection dropped \u2014 trying again in ' + Math.max(1, Math.round(ms / 1000)) + ' s\u2026' });
            try { await nap(ms); } catch (e) { afterStop = true; /* stopped: the next try is the last */ }
            continue;
          }
          if (err.code === 'changed' && !changedOnce && !R.stopped) { changedOnce = true; await afterChanged(err); continue; }
          throw err;
        }
        R.starts.delete(p);
        const id = j && j.id;
        if (id == null) throw stopErr('The library did not accept the upload.');
        R.rows.set(Number(id), { unit: u, finishSent: false });
        R.started.add(Number(id));
        if (attempt) say({ retry: '' });
        return { id: Number(id), partBytes: Number(j.partBytes) || 2097152, partCount: Number(j.partCount) || 0 };
      }
    }
    async function takeBackOne(id) {
      const row = R.rows.get(id);
      if (!row || row.finishSent) return;
      tally('delete');
      try { await request('DELETE', '?id=' + encodeURIComponent(id) + '&ifUploading=1'); R.rows.delete(id); }
      catch (err) {
        if (err && (err.status === 404 || err.code === 'not_uploading')) { R.rows.delete(id); return; }
        // Kept for the run's own take-back to try once more.
      }
    }
    async function openUploads() {
      // Nothing of this run's is held: wait, and offer the person's stale ones.
      if (R.waitSince == null) R.waitSince = now();
      say({ stage: 'wait', message: 'Waiting for your other uploads to finish\u2026' });
      if (!R.offerAsked) {
        R.offerAsked = true;
        try {
          tally('unfinished');
          const j = await request('GET', '?unfinished=1');
          const rows = Array.isArray(j && j.unfinished) ? j.unfinished : [];
          const stale = rows.filter(r => r && Number(r.minutes) > config.staleMinutes && !R.started.has(Number(r.id)));
          const files = stale.filter(r => !r.plan), plans = stale.filter(r => r.plan);
          if (files.length || plans.length) {
            const oldest = Math.max.apply(null, stale.map(r => Number(r.minutes) || 0));
            const o = {
              text: files.length ? 'You have ' + plural(files.length, 'unfinished upload') + ' from earlier (the oldest ' + ago(Math.max.apply(null, files.map(r => Number(r.minutes) || 0))) + ').' : '',
              names: files.map(r => String(r.title || r.filename || 'Upload')),
              plans: plans.length ? plural(plans.length, 'plan set') + (plans.length === 1 ? ' is' : ' are') + ' not finished: carry ' + (plans.length === 1 ? 'it' : 'them') + ' on from Add a plan set, or delete ' + (plans.length === 1 ? 'it' : 'them') + '.' : '',
              oldest,
              remove: null,
            };
            if (files.length) {
              o.remove = async () => {
                let gone = 0;
                for (const r of files) {
                  tally('delete');
                  try { await request('DELETE', '?id=' + encodeURIComponent(r.id) + '&ifUploading=1'); gone++; }
                  catch (err) { if (err && err.status === 404) gone++; }
                }
                say({ offer: null });
                wake();
                return gone;
              };
            }
            say({ offer: o });
          }
        } catch (err) { /* only an offer */ }
      }
      if (now() - R.waitSince >= config.waitForMs) {
        throw stopErr('You have 8 uploads still unfinished (in another tab, or ones that were cut off). Delete the ones marked \u201cUpload not finished\u201d, ' +
          'or let them finish, then upload the same folder into ' + (destId == null ? 'the top of the library' : q(destName)) +
          ' again with the same Who can read it choice: the files already added will be skipped.', 'open_uploads');
      }
      await Promise.race([nap(config.waitEveryMs), waitWake()]);
      if (R.stopped) throw STOPPED;
    }
    async function sendOne(u) {
      // 1. Read whole once more and fingerprinted again: nothing is read from
      // the disk between start and finish.
      let bytes;
      try {
        bytes = await bytesOf(await u.it.open());
        if (R.stopped) return;
        const h = hex(await sub.digest('SHA-256', bytes));
        if (h !== u.sha || bytes.length !== u.size) throw new Error('changed');
      } catch (err) {
        if (R.stopped || err === STOPPED) return;
        skip(u, 'changed');
        return;
      }
      // 2. Its folder.
      const folderId = await ensureFolder(u.node);
      if (R.stopped) return;
      let restarted = false;
      for (;;) {
        // 3. Start, with a fresh reference for this attempt.
        await slot();
        const ref = newRef();
        let st;
        try {
          sendNo = Math.min(toSend, sendNo + 1);
          say({ stage: 'send', message: 'Uploading ' + num(sendNo) + ' of ' + num(toSend) + ' \u2014 ' + labelOf(u.it) });
          st = await startOne(u, folderId, ref);
        } catch (err) {
          release();
          sendNo = Math.max(0, sendNo - 1);
          if (err === STOPPED || R.stopped) return;
          if (err && err.stopRun) throw err;
          if (openLimit(err)) {
            const others = held;
            if (others > 0) {
              cap = Math.max(1, others);
              queue.unshift(u);
              const tick = finishSentTick.promise;
              await Promise.race([tick, waitWake()]);
              return REQUEUED;
            }
            await openUploads();
            continue;
          }
          if (err && err.outOfTries) { outOfTries(u, err); return; }
          if (err && (err.status === 413 || err.status === 415)) {
            skip(u, 'refused', { detail: String(err.message || '') });
            return;
          }
          throw stopErr(sentenceFor(err, err && err.code === 'no_folder' ? u.node.name : null), (err && err.code) || ('status_' + (err && err.status)));
        }
        R.waitSince = null;
        cap = Math.min(maxSenders, cap + 1);
        if (R.stopped) { release(); return; }
        const id = st.id;
        // 4. Its parts, from the copy in memory.
        let toFinish = true;
        let mine = 0;
        try {
          for (let k = 0; k < st.partCount; k++) {
            if (R.stopped) break;
            const a = k * st.partBytes;
            const b = Math.min(u.size, a + st.partBytes);
            const data = await b64Of(bytes.subarray(a, b));
            try {
              await call('put', 'PUT', '?id=' + encodeURIComponent(id) + '&part=' + k, { data });
            } catch (err) {
              if (err === STOPPED) break;
              if (err && err.status === 409) break;           // no longer uploading: finish says how it stands
              throw err;
            }
            mine += b - a;
            sent += b - a;
            say();
          }
        } catch (err) {
          sent -= mine;
          toFinish = false;
          if (err && err.status === 404 && !restarted) {
            // The row went (deleted elsewhere): the file once more, afresh.
            restarted = true;
            R.rows.delete(id);
            release();
            sendNo = Math.max(0, sendNo - 1);
            continue;
          }
          await takeBackOne(id);
          release();
          if (err && (err.status === 401 || err.status === 403)) throw stopErr(sentenceFor(err), err.code);
          if (err && ambiguous(err)) { outOfTries(u, err); return; }
          if (err && err.status >= 400 && err.status < 500) throw stopErr(sentenceFor(err), err.code || ('status_' + err.status));
          res.failed.push({ name: u.it.name, label: labelOf(u.it), path: u.it.path, sentence: String((err && err.message) || 'It could not be sent.') });
          say();
          return;
        }
        if (R.stopped || !toFinish) { release(); return; }
        // 5. Finish: handed to the pool; this sender moves on once it is sent.
        R.inRow = 0;
        u.node.started++;
        const big = u.it.ext === 'pdf' && u.size > config.bigPdfBytes;
        const wasSent = await poolAdd({ id, unit: u, big });
        release();
        bytes = null;
        if (!wasSent) u.node.started--;     // stopped first: taken back, its folder may go
        return;
      }
    }
    function outOfTries(u, err) {
      res.failed.push({ name: u.it.name, label: labelOf(u.it), path: u.it.path,
        sentence: err && err.status === 0 ? 'The connection dropped, and trying again didn\u2019t get through.' : String((err && err.message) || 'It could not be sent.') });
      say();
      if (++R.inRow >= config.failuresInRow) throw stopErr(IN_A_ROW + ' Upload the same folder again later to send the rest.', 'connection');
    }

    // ── The senders ──
    const queue = units.slice();
    async function sender() {
      while (!R.stopped) {
        const u = queue.shift();
        if (!u) return;
        u.taken = true;
        wake();
        await u.checked.promise;
        if (R.stopped) return;
        if (u.state !== 'send') continue;
        activeSenders++;
        try {
          const r = await sendOne(u);
          if (r === REQUEUED) u.taken = false;
        } finally { activeSenders--; }
      }
    }
    async function guard(p) {
      try { await p; }
      catch (err) {
        if (err === STOPPED || R.stopped) return;
        if (err && err.stopRun) { stop(err.sentence, err.code); return; }
        stop('Something went wrong while uploading. Upload the same folder again to send the rest.', 'unexpected');
        setTimeout(() => { throw err; });
      }
    }

    // ── Take-back: every row this run started whose finish was not sent ──
    async function takeBack() {
      // A start already sent is let answer, so its row is known.
      await Promise.all(Array.from(R.starts).map(p => p.then(() => {}, () => {})));
      const ids = Array.from(R.rows.entries()).filter(([, r]) => !r.finishSent).map(([id]) => id);
      await Promise.all(ids.map(id => {
        tally('delete');
        let timer = null;
        const del = request('DELETE', '?id=' + encodeURIComponent(id) + '&ifUploading=1').then(() => true, err =>
          Boolean(err) && (err.status === 404 || err.code === 'not_uploading'));
        const cap5 = new Promise(r => { timer = setTimeout(() => r(false), config.takeBackMs); });
        return Promise.race([del, cap5]).then(ok => {
          clearTimeout(timer);
          if (ok) R.rows.delete(id); else R.left++;
        });
      }));
    }
    // The folders this run made that hold nothing it started, deepest first.
    async function cleanUp() {
      const made = Array.from(nodes.values()).filter(n => n.madeByRun && n.id != null);
      const holds = new Set();
      for (const n of nodes.values()) {
        if (!n.started) continue;
        for (let x = n; x && x.key !== ''; x = nodes.get(x.parentKey)) holds.add(x.key);
      }
      const empty = made.filter(n => !holds.has(n.key)).sort((a, b) => b.depth - a.depth);
      for (const n of empty) {
        tally('folder_delete');
        try { await request('POST', '', { action: 'folder_delete', id: n.id }); R.madeCount--; } catch (e) { /* kept: not empty, or gone */ }
      }
    }

    // ── Leaving the page (§8.5) ──
    const busyLeaving = () => !R.done && !onlyFinishes && !R.stopped;
    const onBeforeUnload = e => {
      if (!busyLeaving()) return undefined;
      e.preventDefault();
      e.returnValue = '';
      return '';
    };
    const onPageHide = e => {
      if (R.done) return;
      if (e && e.persisted) {
        // It may come back from the back-forward cache: nothing deleted that
        // might still be sent; stopped fully, taken back on pageshow.
        R.interrupted = true;
        R.back = deferred();
        stop(null, 'interrupted');
        return;
      }
      for (const [id, r] of R.rows) {
        if (r.finishSent) continue;
        tally('delete');
        try { if (typeof deps.keepDelete === 'function') deps.keepDelete(id); } catch (x) { /* best effort */ }
      }
    };
    const onPageShow = e => { if (e && e.persisted && R.back) R.back.resolve(); };
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('beforeunload', onBeforeUnload);
      win.addEventListener('pagehide', onPageHide);
      win.addEventListener('pageshow', onPageShow);
    }

    // ── The run ──
    try {
      if (!units.length) {
        R.done = true;
      } else {
        say({ stage: 'check', message: 'Checking 1 of ' + plural(units.length, 'file') + '\u2026' });
        const work = [guard(checker())];
        for (let i = 0; i < Math.min(maxSenders, units.length); i++) work.push(guard(sender()));
        await Promise.all(work);
        if (!R.stopped) {
          onlyFinishes = true;
          drawFinishing();
          say();
          await Promise.all(pool.all.map(e => e.done.promise));
        }
      }
      if (R.interrupted && R.back) await R.back.promise;
      // Every run, not only a stopped one: a row whose own take-back failed
      // (its parts out of tries, its finish refused) is tried once more here,
      // and counted in "N unfinished uploads were left" if it stays.
      await takeBack();
      await cleanUp();
    } finally {
      R.done = true;
      if (outer) outer.removeEventListener('abort', onOuter);
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('beforeunload', onBeforeUnload);
        win.removeEventListener('pagehide', onPageHide);
        win.removeEventListener('pageshow', onPageShow);
      }
    }
    // Finishes sent but not yet answered when a stop ended the run: the
    // library reads them all the same.
    for (const e of pool.all) {
      if (e.stuck || e.settled || !R.rows.has(e.id) || !R.rows.get(e.id).finishSent) continue;
      const entry = { name: e.unit.it.name, label: labelOf(e.unit.it), path: e.unit.it.path, doc: null };
      res.added.push(entry);
      res.stillReading.push(entry);
    }
    return {
      version: VERSION,
      stopped: R.stopped, userStop: R.userStop, interrupted: R.interrupted,
      error: R.userStop || R.interrupted ? null : R.sentence, errorCode: R.code,
      dest: { id: destId, name: destName }, filing: F,
      roots: topNodes(P).map(n => n.name), loose: units.filter(u => u.node.key === '').length,
      total: units.length,
      added: res.added, already: res.already, stillReading: res.stillReading, refused: res.refused, elsewhere: res.elsewhere,
      skipped: (only ? [] : scanned.skipped).concat(res.skipped), failed: res.failed,
      junk: only ? 0 : scanned.junk, junkExample: scanned.junkExample,
      notes: only ? [] : noteBlocks(scanned, P, true),
      foldersMade: Math.max(0, R.madeCount), left: R.left, requests: R.requests,
    };
  }
  function ago(min) {
    min = Number(min) || 0;
    if (min < 90) return plural(Math.max(1, Math.round(min)), 'minute') + ' ago';
    if (min < 48 * 60) return plural(Math.round(min / 60), 'hour') + ' ago';
    return plural(Math.round(min / 1440), 'day') + ' ago';
  }

  // ── The summary (§10.3) ───────────────────────────────────────────────────
  /**
   * summary(result, ctx) → [{ id, text, cls, names?, action?, ids?, groups? }]
   *   ctx: { folderPath(id) → 'Specs › Old Fields' | null }
   * Every line only when it is not zero. No amounts of money.
   */
  function summary(r, ctx) {
    ctx = ctx || {};
    const out = [];
    const into = r.dest && r.dest.id != null ? q(r.dest.name) : 'the top of the library';
    const rest = 'Upload the same folder into ' + into + ' again with the same Who can read it choice to send the rest.';
    const toDest = r.dest && r.dest.id != null ? 'to ' + q(r.dest.name) : 'to the library';
    const fromRoots = r.roots && r.roots.length ? ' from ' + r.roots.map(q).join(' and ') : '';
    const added = r.added.length;
    if (r.interrupted) out.push({ id: 'lead', cls: 'err', text: 'The upload was interrupted when you left the page.' });
    else if (r.userStop) out.push({ id: 'lead', cls: 'lead', text: 'Stopped.' });
    else if (r.stopped) out.push({ id: 'lead', cls: 'err', text: 'The upload stopped: ' + (r.error || 'the library refused it.') });
    if (r.stopped) {
      const where = r.roots && r.roots.length === 1 ? q(r.roots[0]) : (r.dest && r.dest.id != null ? q(r.dest.name) : 'the library');
      out.push({ id: 'added', cls: 'lead', text: 'Added ' + num(added) + ' of ' + plural(r.total, 'file') + ' to ' + where + '.' });
    } else if (added) {
      out.push({ id: 'added', cls: 'lead', text: 'Added ' + plural(added, 'file') + fromRoots + ' ' + toDest +
        (r.foldersMade ? ' (' + plural(r.foldersMade, 'new folder') + ')' : '') + '.' });
    } else if (!r.already.length) {
      out.push({ id: 'added', cls: 'lead', text: 'Nothing was added.' });
    }
    if (r.already.length) {
      const n = r.already.length;
      out.push({ id: 'already', cls: 's', text: num(n) + (n === 1 ? ' was' : ' were') +
        ' already in these folders, so ' + (n === 1 ? 'it was' : 'they were') + ' not added again.', names: r.already.map(a => a.label), fold: true });
    }
    const also = r.elsewhere.filter(e => !e.skipped), skippedAway = r.elsewhere.filter(e => e.skipped);
    const whereOf = e => {
      const id = e.elsewhere && e.elsewhere.folderId;
      const p = id == null ? 'the top of the library' : (typeof ctx.folderPath === 'function' && ctx.folderPath(id));
      return p ? 'in ' + p : 'in another folder';
    };
    if (also.length) {
      out.push({ id: 'elsewhere', cls: 's', text: num(also.length) + (also.length === 1 ? ' is' : ' are') + ' also elsewhere in the library; ' +
        (also.length === 1 ? 'it was' : 'they were') + ' added here too.', names: also.map(e => e.label + ' \u2014 also ' + whereOf(e)), fold: true });
    }
    if (skippedAway.length) {
      out.push({ id: 'elsewhere-skipped', cls: 's', text: num(skippedAway.length) + (skippedAway.length === 1 ? ' was' : ' were') +
        ' already elsewhere in the library, so ' + (skippedAway.length === 1 ? 'it was' : 'they were') + ' not added.', names: skippedAway.map(e => e.label + ' \u2014 ' + whereOf(e)), fold: true });
    }
    if (r.stillReading.length) {
      const n = r.stillReading.length;
      out.push({ id: 'reading', cls: 's', text: num(n) + (n === 1 ? ' is' : ' are') + ' still being read. If ' + (n === 1 ? 'it' : 'one') +
        ' still says so tomorrow, delete it and upload it again.', names: r.stillReading.map(x => x.label) });
    }
    // Did not read, by why (each document's own sentence).
    const unread = [];
    for (const a of r.added) if (a.doc && (a.doc.status === 'no_text' || a.doc.status === 'failed')) unread.push({ label: a.label, doc: a.doc });
    for (const a of r.already) {
      const d = a.how === 'stuck' ? a.doc || a.copy : a.copy;
      if (d && (d.status === 'no_text' || d.status === 'failed')) unread.push({ label: a.label, doc: d });
    }
    const said = x => x.label + (x.doc.error ? ' \u2014 ' + x.doc.error : '');
    const busy = unread.filter(x => x.doc.errorCode === 'busy' || x.doc.errorCode === 'timeout');
    if (busy.length) {
      const can = busy.filter(x => x.doc.canReread === true);
      out.push({ id: 'busy', cls: 'warn', text: 'The scan reader was busy for ' + plural(busy.length, 'file') + '. ' +
        (can.length ? 'Use Read again on ' + (busy.length === 1 ? 'it' : 'them') + ' in a few minutes.' : 'Upload ' + (busy.length === 1 ? 'it' : 'them') + ' again later, or ask someone who manages ' + (busy.length === 1 ? 'it' : 'them') + '.'),
        names: busy.map(said), action: can.length ? 'reread' : null, ids: can.map(x => Number(x.doc.id)) });
    }
    const big = unread.filter(x => x.doc.errorCode === 'too_big_to_read');
    const bigPdf = big.filter(x => /pdf/i.test(String(x.doc.contentType || x.doc.kind || '')) && Number(x.doc.pages) > 10);
    const bigPic = big.filter(x => !bigPdf.includes(x) && /^image\//i.test(String(x.doc.contentType || '')));
    if (bigPdf.length) {
      out.push({ id: 'longscans', cls: 'warn', text: plural(bigPdf.length, 'scanned PDF') + (bigPdf.length === 1 ? ' has' : ' have') + ' more than 10 pages, so ' +
        (bigPdf.length === 1 ? 'its' : 'their') + ' text was not read. If ' + (bigPdf.length === 1 ? 'it is a plan' : 'they are plans') + ', add ' + (bigPdf.length === 1 ? 'it' : 'them') + ' as a plan set to have every sheet read.', names: bigPdf.map(x => x.label) });
    }
    // Pictures too large to read as uploaded: those the library offers Read
    // again for (canReread: smaller copies may read them) say so with the
    // button; the rest are past what the copies cover, or not this login's
    // to read again.
    const picAgain = bigPic.filter(x => x.doc.canReread === true);
    const picPast = bigPic.filter(x => !picAgain.includes(x));
    if (picAgain.length) {
      out.push({ id: 'bigpictures-reread', cls: 'warn', text: plural(picAgain.length, 'picture') + ' could not be read as uploaded. Use Read again to read ' +
        (picAgain.length === 1 ? 'it' : 'them') + ' from smaller copies.', names: picAgain.map(x => x.label), action: 'reread', ids: picAgain.map(x => Number(x.doc.id)) });
    }
    if (picPast.length) {
      out.push({ id: 'bigpictures', cls: 'warn', text: picPast.length === 1 ? '1 picture is too large to read. Save a smaller copy and upload that.'
        : plural(picPast.length, 'picture') + ' are too large to read. Save smaller copies and upload those.', names: picPast.map(x => x.label) });
    }
    const other = unread.filter(x => !busy.includes(x) && !bigPdf.includes(x) && !bigPic.includes(x));
    if (other.length) {
      const can = other.filter(x => x.doc.canReread === true);
      out.push({ id: 'unread', cls: 'warn', text: 'Did not read (' + num(other.length) + '):', names: other.map(said),
        action: can.length ? 'reread' : null, ids: can.map(x => Number(x.doc.id)) });
    }
    const drawings = r.added.filter(a => a.doc && a.doc.drawing === true);
    if (drawings.length) {
      out.push({ id: 'drawings', cls: 's', text: drawings.length === 1 ? '1 looks like a drawing: add it as a plan set to have every sheet read.'
        : num(drawings.length) + ' look like drawings: add them as a plan set to have every sheet read.', names: drawings.map(a => a.label) });
    }
    if (r.refused.length) {
      out.push({ id: 'refused', cls: 'warn', text: 'Tried before and refused (' + num(r.refused.length) + '):',
        names: r.refused.map(x => x.label + (x.copy && x.copy.error ? ' \u2014 ' + x.copy.error : '')), action: 'retry', idx: r.refused.map(x => x.idx) });
    }
    const skipped = r.skipped;
    if (skipped.length) {
      out.push({ id: 'skipped', cls: 's', text: 'Skipped ' + num(skipped.length) + ':', groups: skipGroups(skipped) });
    }
    if (r.junk) out.push({ id: 'junk', cls: 's', text: 'Left out ' + plural(r.junk, 'system file') + ' such as ' + (r.junkExample || '.DS_Store') + '.' });
    for (const n of r.notes || []) out.push(n);
    if (r.failed.length) {
      out.push({ id: 'failed', cls: 'err', text: 'Could not be sent (' + num(r.failed.length) + '):', names: r.failed.map(x => x.label + ' \u2014 ' + x.sentence) });
    }
    if (r.left) {
      out.push({ id: 'left', cls: 'warn', text: r.left === 1 ? '1 unfinished upload was left. It clears after a day, or delete the one marked \u201cUpload not finished\u201d.'
        : num(r.left) + ' unfinished uploads were left. They clear after a day, or delete the ones marked \u201cUpload not finished\u201d.' });
    }
    if (r.stopped) out.push({ id: 'rest', cls: 's', text: rest });
    return out;
  }

  window.MathisFolderUpload = {
    version: VERSION,
    config,
    scan,
    upload,
    natural,
    plan,
    samePlan,
    describe,
    summary,
    // For tests: the page's copies of the server's rules and the zip reader.
    _test: { cleanTitle, cleanFilename, cleanFolderName, nfc, within, isSysFile, isSysDir, loops, readZip, zipEntryBytes, treeOf, limitsOf, skipGroups, sizeWords },
  };
})();
