/* mathis-preview.js (v1) — reading a file right where Mathis shows it, keeping Download.
 *
 * The owner (2026-12-18): "when a user asks for a file, that the prompt will
 * show a preview of it so the user can read it right from there rather than
 * having to download it and save it off. i still want the download option".
 *
 * Loaded by mathis.js the first time a Preview (or an inline preview under an
 * answer) is needed, never on page load. It holds:
 *
 *   - the reader: a sheet over the page (full screen on phones, pinned to the
 *     visual viewport so it fits the screen on the job pages too, whose layout
 *     is wider than a phone's screen; a centred sheet on desktop) with page
 *     through, zoom, Text, Download, and for job files Open in a new tab. The
 *     page behind is made inert while it is open and given back exactly as it
 *     was. One history entry is used, so the phone's Back button closes it.
 *   - what it shows, by what the BYTES are (never by a type a server or a
 *     name claimed):
 *       PDF   — pdf.js 6.5.438 (vendor/pdfjs-6.5.438) drawing pages to JPEG
 *               pictures inside a sandboxed srcdoc frame with no origin of its
 *               own (it cannot read the sign-in token), one frame per
 *               document, spoken to only over a MessageChannel handed over on
 *               the frame's first load; a second load (the frame navigated)
 *               ends it. Library PDFs are fetched part by part, only as pdf.js
 *               asks for them.
 *       pictures — PNG, JPEG, GIF, WEBP by their magic numbers, shown from a
 *               Blob typed from those bytes; drawn down to 16 MP on touch
 *               screens, refused over 100 MP before any decoding.
 *       text, CSV, Markdown — decoded as the library decoded them for Mathis
 *               (UTF-8/UTF-16 byte order marks, else Windows-1252), shown only
 *               as text (textContent), CSV as a table of its first 500 rows.
 *       Word, Excel, PowerPoint — the library's stored text (?id=N&text=1).
 *       plan sets — the sheet pictures the plan reader already drew.
 *       job files — the signed address /api/document-download hands out,
 *               fetched with CORS where the bucket allows it; otherwise a
 *               picture is shown by its address, a PDF in the browser's own
 *               viewer on a desktop that has one, and anything else opens in
 *               a new tab as before.
 *   - inline previews under an answer (inline()): a small picture of page 1,
 *     a picture file, a plan sheet, or the first lines of a text file, with
 *     Preview and Download. At most 12 stay alive.
 *
 * Contract (kept by every later version, additive only):
 *   window.MathisPreview = { api: 1, open(spec, host), inline(spec, box, host), close(opts), canShow(spec) }
 *   spec  { from: 'library', id, title?, kind?, page?, seq?, view?: 'text', opener?, entry?, auto?, downloadable? }
 *         { from: 'vault', link: { kind: 'vault', division, id, poId? }, name, sizeBytes?, opener?, entry?, auto? }
 *         auto (inline() only): false draws the caption row and fetches nothing.
 *         downloadable (inline() only): false, as a plan set is, puts no Download on the row.
 *         page: the page (a plan set: the sheet's ordinal position) to open at; seq: a plan sheet's
 *         seq; opener: the element focus goes back to; entry: the n of a history entry
 *         { mathisPreview: n } the caller already pushed inside the click (else open() pushes one,
 *         or replaces the one an open reader holds).
 *   host  (from mathis.js; no token in it):
 *         request(method, qs, payload, signal) → Promise<json>   the library endpoint (libFetch)
 *         b64(s) → Uint8Array
 *         libDownload(id, cache) → Promise                        cache = { doc, parts: { k: Uint8Array } },
 *                                                                 parts already fetched; read, never changed
 *         vaultUrl(link, inline, signal) → Promise<{ url, contentType, inline, filename }>
 *         openVault(link, name, line, btn, opts)                  opts.download: as an attachment
 *         planSheets(id), planSheetPreview(id, seq) → Blob|null, planSheetRecord(id, seq)
 *         z (number), embedded (true on the Mathis page), note(key, value) (the answer's kept digest:
 *         each call adds to what was noted), divisionName(key) (optional),
 *         sizeWords(bytes) → '4.8 KB', kindWords(kind) → 'PDF', 'Picture'… (how every size and kind
 *         is written; without them a caption leaves size and kind out)
 *   open() resolves when the first view is drawn ({ ok: true }) or failed ({ ok: false, error }); the
 *   reader stays open and says why. canShow(spec) (added later in v1; check it is there) is false
 *   only for a job file this device can just open in a new tab while the bucket is believed to give
 *   no CORS: the caller then opens that tab inside the tap instead. close() closes the reader (and goes back one history entry only
 *   when that entry is still its own); close({ inline: true }) also drops every inline preview.
 *
 * Nothing here reads localStorage, puts markup together from data, or makes a
 * Blob of any type but image/png|jpeg|gif|webp (shown) or
 * application/octet-stream (saved). PDF bytes are never made into a Blob.
 */
(function () {
  'use strict';
  if (window.MathisPreview && window.MathisPreview.api >= 1) return;

  const MB = 1048576;
  const PDFJS = '6.5.438';
  const PDF_DIR = '/vendor/pdfjs-' + PDFJS + '/';
  // Mutable for tests (shorter waits); the page never changes them.
  const config = {
    openMs: 15000,              // the engine must open the document within this
    pageMsTouch: 25000,         // and draw a page within this, on touch screens
    pageMsDesk: 45000,          // and on desktops
    vaultMaxBytes: 30 * MB,     // a job file's PDF or picture, counted as it arrives
    vaultTextBytes: 5 * MB,     // a job file's text, cut there
    noCorsMs: 10 * 60 * 1000,   // how long "the bucket has no CORS" is believed
    csvRows: 500,
    tableCols: 100,             // a table's columns shown, CSV or a workbook's sheet
    tableCells: 50000,          // and its cells: one very wide row must not hang the page
    textChars: 600000,
    picMaxPx: 100e6,            // refused above this, before decoding
    picTouchPx: 16e6,           // drawn down to this on touch screens
    thumbPx: 2e6,               // inline pictures
    pagePxDesk: 16.7e6,         // a drawn page's pixels
    pagePxTouch: 8e6,
    maxDpr: 2,
    imageTouchPx: 40e6,         // pdf.js maxImageSize
    imageDeskPx: 100e6,
    canvasTouchBytes: 64 * MB,  // pdf.js canvasMaxAreaInBytes
    canvasDeskBytes: 256 * MB,
    alivePages: 6,              // page pictures held at once
    aliveInline: 12,            // inline pictures held at once
    rangeMax: 8 * MB,
    inlineParts: 2,             // an inline PDF's page 1 must come from this many parts
    inlineBytes: 4 * MB,        // an inline picture or job PDF
    jpegQuality: 0.88,
  };
  const ZOOMS = [1, 1.5, 2, 3];
  const PIC_TYPES = /^image\/(png|jpeg|gif|webp)$/;
  const INLINE_MAX_PT = [792, 1224];      // 11 x 17 in, either way round
  let uid = 0;

  // ── Small helpers ──────────────────────────────────────────────────────────
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }
  function button(label, cls, onClick, aria) {
    const b = el('button', cls, label);
    b.type = 'button';
    if (aria) { b.setAttribute('aria-label', aria); b.title = aria; }
    if (onClick) b.addEventListener('click', onClick);
    return b;
  }
  function media(q) {
    try { return window.matchMedia(q).matches; } catch (e) { return false; }
  }
  const isTouch = () => media('(pointer:coarse)');
  const isPhone = () => media('(max-width:600px), (pointer:coarse)');
  /* How a size and a kind are written: the host's words (mathis.js's, the same under an
   * answer, on a card and in the Library drawer), never a second way of writing them here.
   * A host without them: the size and kind are left out. */
  function sizeIn(host, n) {
    if (!host || typeof host.sizeWords !== 'function' || !(Number(n) >= 0)) return '';
    try { return String(host.sizeWords(Number(n)) || ''); } catch (e) { return ''; }
  }
  function kindIn(host, kind) {
    if (!host || typeof host.kindWords !== 'function' || kind == null || kind === '') return '';
    try { return String(host.kindWords(String(kind)) || ''); } catch (e) { return ''; }
  }
  function kindOfName(name) {
    const m = /\.([a-z0-9]{1,8})$/i.exec(String(name || ''));
    const ext = m ? m[1].toLowerCase() : '';
    if (ext === 'pdf') return 'pdf';
    if (/^(png|jpe?g|gif|webp)$/.test(ext)) return 'image';
    if (ext === 'txt') return 'txt';
    if (ext === 'csv') return 'csv';
    if (ext === 'md' || ext === 'markdown') return 'md';
    return ext;
  }
  function message(err, fallback) {
    return (err && typeof err.message === 'string' && err.message) || fallback;
  }
  function enc(v) { return encodeURIComponent(String(v)); }
  function b64(s) {
    const bin = atob(String(s || ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function concat(list, total) {
    if (total == null) total = list.reduce((a, b) => a + b.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const a of list) { out.set(a.subarray(0, Math.min(a.length, total - at)), at); at += a.length; if (at >= total) break; }
    return out;
  }
  function randomNonce() {
    const b = new Uint8Array(18);
    crypto.getRandomValues(b);
    let s = '';
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s).replace(/[+/=]/g, '');
  }
  const isInt = v => typeof v === 'number' && Number.isInteger(v);
  const isPos = v => typeof v === 'number' && isFinite(v) && v > 0;
  function abortError() {
    const e = new Error('Stopped.');
    e.aborted = true;
    return e;
  }

  // ── What the bytes are ─────────────────────────────────────────────────────
  /** %PDF- within the first 1024 bytes, as the library and pdf.js accept. */
  function isPdf(b) {
    const n = Math.min(b.length, 1024) - 5;
    for (let i = 0; i <= n; i++) {
      if (b[i] === 0x25 && b[i + 1] === 0x50 && b[i + 2] === 0x44 && b[i + 3] === 0x46 && b[i + 4] === 0x2d) return true;
    }
    return false;
  }
  /** The picture type its magic numbers say (the same test as mathis.js picType), or ''. */
  function picType(b) {
    if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
    if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
    return '';
  }
  const isJpeg = b => b && b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  /** A picture's size from its header, before anything decodes it: { w, h } or null. */
  function picSize(b, type) {
    const be16 = i => (b[i] << 8) | b[i + 1];
    const le16 = i => b[i] | (b[i + 1] << 8);
    const be32 = i => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
    const le24 = i => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
    try {
      if (type === 'image/png' && b.length >= 24) return { w: be32(16), h: be32(20) };
      if (type === 'image/gif' && b.length >= 13) {
        // The screen size alone can lie: the browser decodes a GIF at least as large as its
        // frames, so every frame's far corner counts. Extensions and frame data are skipped
        // by their sub-blocks; the walk stops at the trailer or the end of the bytes.
        let w = le16(6), h = le16(8);
        const table = flags => ((flags & 0x80) ? 3 * (2 << (flags & 7)) : 0);
        const blocks = i => { while (i < b.length && b[i]) i += b[i] + 1; return i + 1; };
        let i = 13 + table(b[10]);
        while (i < b.length) {
          if (b[i] === 0x2c && i + 10 <= b.length) {
            w = Math.max(w, le16(i + 1) + le16(i + 5));
            h = Math.max(h, le16(i + 3) + le16(i + 7));
            i = blocks(i + 10 + table(b[i + 9]) + 1);
          } else if (b[i] === 0x21) {
            i = blocks(i + 2);
          } else break;
        }
        return { w, h };
      }
      if (type === 'image/webp' && b.length >= 30) {
        const tag = String.fromCharCode(b[12], b[13], b[14], b[15]);
        if (tag === 'VP8 ') return { w: le16(26) & 0x3fff, h: le16(28) & 0x3fff };
        if (tag === 'VP8L') return { w: 1 + (((b[22] & 0x3f) << 8) | b[21]), h: 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)) };
        if (tag === 'VP8X') return { w: 1 + le24(24), h: 1 + le24(27) };
        return null;
      }
      if (type === 'image/jpeg') {
        let i = 2;
        while (i + 9 < b.length) {
          if (b[i] !== 0xff) { i++; continue; }
          const m = b[i + 1];
          if (m === 0xff) { i++; continue; }
          if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
          if ((m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf)) {
            return { w: be16(i + 7), h: be16(i + 5) };
          }
          i += 2 + be16(i + 2);
        }
      }
    } catch (e) { /* a header too short */ }
    return null;
  }

  // ── Text, decoded as the library decoded it for Mathis (doc-text.js decodeTextBytes) ──
  const NOT_UTF8 = 'The file was not UTF-8; it was read as Windows-1252 (Western European) text.';
  /** { text, note } or null for bytes that are not text (NUL in the first KB without a UTF-16 mark).
   *  whole: false when these are only the start of the file (a character cut at the end is held back). */
  function decodeText(b, whole) {
    const stream = { stream: !whole };
    if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
      return { text: new TextDecoder('utf-8').decode(b.subarray(3), stream), note: '' };
    }
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
      return { text: new TextDecoder('utf-16le').decode(b.subarray(2, 2 + ((b.length - 2) & ~1))), note: '' };
    }
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
      return { text: new TextDecoder('utf-16be').decode(b.subarray(2, 2 + ((b.length - 2) & ~1))), note: '' };
    }
    for (let i = 0, n = Math.min(b.length, 1024); i < n; i++) if (b[i] === 0) return null;
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(b, stream), note: '' };
    } catch (e) {
      // Excel's plain "CSV" and Notepad's "ANSI" are Windows-1252, not UTF-8.
      let text;
      try { text = new TextDecoder('windows-1252').decode(b); } catch (e2) { text = new TextDecoder('latin1').decode(b); }
      return { text, note: NOT_UTF8 };
    }
  }

  /** RFC 4180: the first `keep` rows, and how many there are. */
  function parseCsv(text, keep) {
    const rows = [];
    let row = [], cell = '', q = false, count = 0, i = 0;
    const n = text.length;
    const endRow = () => {
      row.push(cell); cell = '';
      if (!(row.length === 1 && row[0] === '')) { if (rows.length < keep) rows.push(row); count++; }
      row = [];
    };
    while (i < n) {
      const c = text[i];
      if (q) {
        if (c === '"') {
          if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
          q = false; i++; continue;
        }
        cell += c; i++; continue;
      }
      if (c === '"' && cell === '') { q = true; i++; continue; }
      if (c === ',') { row.push(cell); cell = ''; i++; continue; }
      if (c === '\r') { endRow(); i += text[i + 1] === '\n' ? 2 : 1; continue; }
      if (c === '\n') { endRow(); i++; continue; }
      cell += c; i++;
    }
    if (cell !== '' || row.length) endRow();
    return { rows, count };
  }
  const NUMERIC = /^[-+(]?[$€£]?\s?[-+]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?%?\)?$/;

  // ── The renderer frame (PDF only) ─────────────────────────────────────────
  /* What runs inside the sandboxed srcdoc frame. It is turned into text and
   * put in the frame's own document: it shares nothing with this page. Its
   * only way out is the MessagePort the page hands over with the first hello;
   * window messages after that one are ignored. */
  function frameMain(BASE, TOUCH, LIM) {
    'use strict';
    // 1. What pdf.js 6.5.438 calls that older browsers lack (iOS 16.4–18.3,
    //    Chrome before 122), each only where missing.
    const def = (o, k, f) => {
      if (o && typeof o[k] !== 'function') Object.defineProperty(o, k, { value: f, writable: true, configurable: true });
    };
    const IterProto = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
    if (typeof globalThis.Iterator !== 'function') {
      const Iter = function Iterator() {};
      Iter.prototype = IterProto;
      Object.defineProperty(globalThis, 'Iterator', { value: Iter, writable: true, configurable: true });
    }
    const over = it => ({ [Symbol.iterator]() { return it; } });
    def(IterProto, 'map', function (f) { const it = this; let i = 0; return (function* () { for (const v of over(it)) yield f(v, i++); })(); });
    def(IterProto, 'filter', function (f) { const it = this; let i = 0; return (function* () { for (const v of over(it)) if (f(v, i++)) yield v; })(); });
    def(IterProto, 'forEach', function (f) { let i = 0; for (const v of over(this)) f(v, i++); });
    def(IterProto, 'some', function (f) { let i = 0; for (const v of over(this)) if (f(v, i++)) return true; return false; });
    def(IterProto, 'every', function (f) { let i = 0; for (const v of over(this)) if (!f(v, i++)) return false; return true; });
    def(IterProto, 'find', function (f) { let i = 0; for (const v of over(this)) if (f(v, i++)) return v; return undefined; });
    def(IterProto, 'reduce', function (f, ...init) {
      let i = 0, has = init.length > 0, acc = init[0];
      for (const v of over(this)) { if (!has) { acc = v; has = true; i++; continue; } acc = f(acc, v, i++); }
      if (!has) throw new TypeError('Reduce of empty iterator with no initial value');
      return acc;
    });
    def(IterProto, 'toArray', function () { return Array.from(over(this)); });
    def(Set.prototype, 'intersection', function (other) {
      const out = new Set();
      for (const v of this) if (other.has(v)) out.add(v);
      return out;
    });
    // Called for every font a page uses (compileFontInfo): Safari 17.4, Chrome 114.
    def(ArrayBuffer.prototype, 'transferToFixedLength', function (len) {
      const n = len === undefined ? this.byteLength : Math.max(0, Math.floor(len));
      const out = new ArrayBuffer(n);
      new Uint8Array(out).set(new Uint8Array(this, 0, Math.min(n, this.byteLength)));
      return out;
    });
    // Links and URI actions (createValidAbsoluteUrl): Safari 18, Chrome 126.
    def(URL, 'parse', function (u, base) {
      try { return base === undefined ? new URL(u) : new URL(u, base); } catch (e) { return null; }
    });
    def(Array.prototype, 'toSpliced', function (...a) { const c = Array.prototype.slice.call(this); c.splice(...a); return c; });

    // 2. pdf.js draws in steps through requestAnimationFrame, which a browser
    //    holds back in a frame nobody sees, and a timer in an unseen frame of
    //    another origin runs about once a second (a page then takes a second
    //    or more). A message to itself is neither: each step runs next.
    const tick = new MessageChannel();
    const steps = new Map();
    let stepNo = 0;
    tick.port1.addEventListener('message', ev => {
      const cb = steps.get(ev.data);
      if (!cb) return;
      steps.delete(ev.data);
      cb(performance.now());
    });
    tick.port1.start();
    window.requestAnimationFrame = cb => { const id = ++stepNo; steps.set(id, cb); tick.port2.postMessage(id); return id; };
    window.cancelAnimationFrame = id => { steps.delete(id); };

    // 3. pdf.js leaves out an image over maxImageSize and only warns.
    let cut = false;
    const warn0 = console.warn;
    console.warn = function (...a) {
      try { if (String(a[0]).indexOf('Image exceeded maximum allowed size') >= 0) cut = true; } catch (e) { /* nothing */ }
      return warn0.apply(console, a);
    };

    // 4. Black-and-white scans (CCITT, JBIG2) and JPEG 2000 need the bundled decoders.
    globalThis[Symbol.for('unpdf.loadImageDecoder')] = n => import(BASE + 'pdfjs-decoders.mjs').then(m => m.loadDecoder(n));

    let port = null;
    function post(m, tr) { if (port) port.postMessage(m, tr || []); }
    function onHello(ev) {
      if (port || ev.source !== window.parent || !ev.data || ev.data.t !== 'hello' || !ev.ports || ev.ports.length !== 1) return;
      port = ev.ports[0];
      window.removeEventListener('message', onHello);
      port.onmessage = onPort;
    }
    window.addEventListener('message', onHello);

    // 5. The engine, with no worker: the build's in-thread worker is used.
    const engine = import(BASE + 'pdfjs.mjs');
    engine.catch(() => {});

    let task = null, doc = null, transport = null, pages = 0, size = 0, partBytes = 0;
    const queue = [];
    let busy = false;
    const canvas = document.createElement('canvas');

    // pdf.js asks for runs of chunks in one range and expects one answer for it. It is asked
    // of the page part by part (each answer at most one part) and put back together here.
    const pieces = new Map();          // a piece's begin → [{ req, i, end }]
    function want(begin, end) {
      const req = { begin, end, got: [], left: 0 };
      for (let b = begin; b < end;) {
        const e = Math.min(end, (Math.floor(b / partBytes) + 1) * partBytes);
        const list = pieces.get(b) || [];
        list.push({ req, i: req.left++, end: e });
        pieces.set(b, list);
        post({ t: 'want', begin: b, end: e });
        b = e;
      }
    }
    function gotRange(begin, data) {
      const list = pieces.get(begin);
      const k = list ? list.findIndex(p => p.end - begin === data.length) : -1;
      if (k < 0) return;                 // nothing asked for starts here with this length
      const p = list.splice(k, 1)[0];
      if (!list.length) pieces.delete(begin);
      p.req.got[p.i] = data;
      if (--p.req.left > 0) return;
      const r = p.req;
      let all = r.got[0];
      if (r.got.length > 1) {
        all = new Uint8Array(r.end - r.begin);
        let at = 0;
        for (const g of r.got) { all.set(g, at); at += g.length; }
      }
      transport.onDataRange(r.begin, all);
    }
    async function openDoc(m) {
      let lib;
      try { lib = await engine; } catch (e) { post({ t: 'fail', code: 'engine' }); return; }
      size = m.size;
      partBytes = m.partBytes;
      const opts = {
        enableXfa: false, disableAutoFetch: true, disableStream: true,
        maxImageSize: TOUCH ? LIM.imageTouchPx : LIM.imageDeskPx,
        canvasMaxAreaInBytes: TOUCH ? LIM.canvasTouchBytes : LIM.canvasDeskBytes,
        // On a touch screen pdf.js draws a page's pictures on the page's own canvas, not
        // through bitmaps made on an OffscreenCanvas: a 36 x 24 sheet scanned black and
        // white at 200 dpi (34.6 MP) is otherwise decoded to a full-size bitmap and drawn
        // down a step at a time. In the reader test's 412 px phone at 4x CPU the browser
        // then peaked over 600 MB and still held ~500 MB once the page showed; drawn this
        // way it peaks near 420 MB and holds ~230 MB (P3d).
        isOffscreenCanvasSupported: !TOUCH,
      };
      const first = new Uint8Array(m.first);
      if (m.whole) opts.data = first;
      else {
        transport = new lib.PDFDataRangeTransport(size, first);
        transport.requestDataRange = want;
        opts.range = transport;
        opts.length = size;
        opts.rangeChunkSize = partBytes;
      }
      try {
        task = lib.getDocument(opts);
        doc = await task.promise;
        pages = doc.numPages;
        const p1 = await doc.getPage(1);
        const vp = p1.getViewport({ scale: 1 });
        post({ t: 'opened', pages, w1: vp.width, h1: vp.height });
      } catch (e) {
        post({ t: 'fail', code: e && e.name === 'PasswordException' ? 'password' : 'open' });
      }
    }
    // A page's picture as JPEG bytes. canvas.toBlob waits for an idle moment, and a frame with
    // a process of its own may get none: toBlob then waits a second a page. Once seen waiting,
    // the frame encodes at once (toDataURL) instead.
    let encodeNow = false;
    async function jpeg(c) {
      if (!encodeNow) {
        const late = new Promise(r => setTimeout(() => r('late'), 400));
        const blob = await Promise.race([new Promise(r => c.toBlob(r, 'image/jpeg', LIM.jpegQuality)), late]);
        if (blob !== 'late') return blob ? blob.arrayBuffer() : null;
        encodeNow = true;
      }
      const url = c.toDataURL('image/jpeg', LIM.jpegQuality);
      const bin = atob(url.slice(url.indexOf(',') + 1));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out.buffer;
    }
    async function run() {
      if (busy || !queue.length || !doc) return;
      const m = queue.shift();
      busy = true;
      try {
        const page = await doc.getPage(m.page);
        const vp1 = page.getViewport({ scale: 1 });
        let scale = (m.cssWidth * m.dpr) / vp1.width;
        // A backstop: the page decides the pixels, but never past what a canvas can hold.
        const most = TOUCH ? LIM.pagePxTouch : LIM.pagePxDesk;
        if (vp1.width * vp1.height * scale * scale > most) scale = Math.sqrt(most / (vp1.width * vp1.height));
        const vp = page.getViewport({ scale });
        canvas.width = Math.max(1, Math.floor(vp.width));
        canvas.height = Math.max(1, Math.floor(vp.height));
        const ctx = canvas.getContext('2d', { alpha: false });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        cut = false;
        await page.render({ canvasContext: ctx, canvas, viewport: vp, background: '#ffffff' }).promise;
        const data = await jpeg(canvas);
        const w = canvas.width, h = canvas.height;
        canvas.width = 0; canvas.height = 0;
        page.cleanup();
        if (TOUCH) await doc.cleanup();
        if (!data) throw new Error('no picture');
        post({ t: 'page', job: m.job, page: m.page, w, h, cut, data }, [data]);
      } catch (e) {
        canvas.width = 0; canvas.height = 0;
        post({ t: 'fail', code: 'render', job: m.job });
      }
      busy = false;
      run();
    }
    function onPort(ev) {
      const m = ev.data;
      if (!m || typeof m !== 'object') return;
      if (m.t === 'open' && !task) { openDoc(m); return; }
      if (m.t === 'range' && transport && Number.isInteger(m.begin) && m.data instanceof ArrayBuffer) {
        gotRange(m.begin, new Uint8Array(m.data));
        return;
      }
      if (m.t === 'render' && doc && Number.isInteger(m.page) && m.page >= 1 && m.page <= pages &&
          m.cssWidth > 0 && m.cssWidth < 100000 && m.dpr > 0 && m.dpr <= 4) {
        queue.push(m);
        run();
        return;
      }
      if (m.t === 'close') {
        queue.length = 0;
        try { if (task) task.destroy(); } catch (e) { /* gone */ }
      }
    }
  }

  /** The frame's document: its CSP, then frameMain with its inputs, as a nonce'd module. */
  function frameDoc(nonce, touch) {
    const origin = location.origin;
    const base = origin + PDF_DIR;
    const lim = {
      imageTouchPx: config.imageTouchPx, imageDeskPx: config.imageDeskPx, canvasTouchBytes: config.canvasTouchBytes,
      canvasDeskBytes: config.canvasDeskBytes, pagePxTouch: config.pagePxTouch * 1.05, pagePxDesk: config.pagePxDesk * 1.05,
      jpegQuality: config.jpegQuality,
    };
    const csp = "default-src 'none'; script-src 'nonce-" + nonce + "' " + base + " 'wasm-unsafe-eval'; " +
      "style-src 'unsafe-inline'; img-src blob: data:; connect-src 'none'";
    const code = '(' + frameMain.toString() + ')(' + JSON.stringify(base) + ',' + (touch ? 'true' : 'false') + ',' +
      JSON.stringify(lim) + ');';
    return '<!doctype html><html><head><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="' + csp + '">' +
      '</head><body><script type="module" nonce="' + nonce + '">' + code.replace(/<\//g, '<\\/') + '</' + 'script></body></html>';
  }

  /* One frame for one document, never reused. It is in the viewport but
   * invisible (not display:none, which would stop it drawing), and removed
   * after use, on a failure, on the watchdog, or the moment it navigates. */
  function makeFrame(opts) {
    const touch = Boolean(opts.touch);
    const F = { dead: false, opened: null, size: 0, ranged: false, jobs: new Map(), job: 0, onWant: opts.onWant || null };
    const f = document.createElement('iframe');
    f.setAttribute('sandbox', 'allow-scripts');
    f.setAttribute('aria-hidden', 'true');
    f.setAttribute('tabindex', '-1');
    f.setAttribute('referrerpolicy', 'no-referrer');
    f.title = '';
    f.className = 'mpv-engine';
    f.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none;border:0;margin:0;padding:0';
    const ch = new MessageChannel();
    const port = ch.port1;
    let loads = 0;
    let readyOk, readyNo;
    F.ready = new Promise((res, rej) => { readyOk = res; readyNo = rej; });
    F.ready.catch(() => {});
    let openWait = null;
    f.addEventListener('load', () => {
      loads++;
      if (loads === 1 && !F.dead) {
        // The only message ever posted to the frame's window, and the only
        // one the frame accepts there. Everything after goes over the port,
        // which a document the frame navigates to does not have.
        try { f.contentWindow.postMessage({ t: 'hello', v: 1 }, '*', [ch.port2]); readyOk(); } catch (e) { F.kill('engine'); }
      } else {
        F.kill('navigated');
      }
    });
    port.onmessage = ev => onMsg(ev.data);
    F.frame = f;

    function onMsg(m) {
      if (F.dead || !m || typeof m !== 'object' || typeof m.t !== 'string') return;
      if (m.t === 'want') {
        const b = m.begin, e = m.end;
        if (!F.ranged || !F.onWant || !isInt(b) || !isInt(e) || b < 0 || e <= b || e > F.size || e - b > config.rangeMax) return;
        F.onWant(b, e);
        return;
      }
      if (m.t === 'opened') {
        if (F.opened || !openWait || !isInt(m.pages) || m.pages < 1 || m.pages > 100000 || !isPos(m.w1) || !isPos(m.h1) ||
            m.w1 > 1e6 || m.h1 > 1e6) return;
        F.opened = { pages: m.pages, w1: m.w1, h1: m.h1 };
        const w = openWait;
        openWait = null;
        clearTimeout(w.timer);
        w.ok(F.opened);
        return;
      }
      if (m.t === 'page') {
        const j = F.jobs.get(m.job);
        if (!j || !F.opened || m.page !== j.page || !isInt(m.page) || m.page < 1 || m.page > F.opened.pages) return;
        if (!(m.data instanceof ArrayBuffer) || !isPos(m.w) || !isPos(m.h) || m.w > 20000 || m.h > 20000) return;
        const data = new Uint8Array(m.data);
        if (!isJpeg(data)) return;            // only a JPEG picture of a page is ever taken
        F.jobs.delete(m.job);
        clearTimeout(j.timer);
        j.ok({ data, w: m.w, h: m.h, cut: m.cut === true });
        return;
      }
      if (m.t === 'fail') {
        const code = ['engine', 'open', 'password', 'render'].indexOf(m.code) >= 0 ? m.code : null;
        if (!code) return;
        if (code === 'render') {
          const j = F.jobs.get(m.job);
          if (!j) return;
          F.jobs.delete(m.job);
          clearTimeout(j.timer);
          j.no(failure('render'));
          return;
        }
        if (openWait) { const w = openWait; openWait = null; clearTimeout(w.timer); w.no(failure(code)); }
      }
    }
    function failure(code) {
      const e = new Error(code);
      e.code = code;
      return e;
    }
    F.open = function (msg) {
      if (F.dead) return Promise.reject(failure('engine'));
      F.size = msg.size;
      F.ranged = !msg.whole;
      return F.ready.then(() => new Promise((ok, no) => {
        openWait = { ok, no, timer: setTimeout(() => { F.kill('slow-open'); }, config.openMs) };
        const first = msg.first;
        port.postMessage({ t: 'open', size: msg.size, partBytes: msg.partBytes, whole: Boolean(msg.whole), first: first.buffer }, [first.buffer]);
      }));
    };
    F.range = function (begin, data) {
      if (F.dead) return;
      port.postMessage({ t: 'range', begin, data: data.buffer }, [data.buffer]);
    };
    F.render = function (page, cssWidth, dpr) {
      if (F.dead) return Promise.reject(failure('gone'));
      const job = ++F.job;
      return new Promise((ok, no) => {
        const j = { page, ok, no, timer: setTimeout(() => F.kill('slow-page'), touch ? config.pageMsTouch : config.pageMsDesk) };
        F.jobs.set(job, j);
        port.postMessage({ t: 'render', job, page, cssWidth, dpr });
      });
    };
    F.kill = function (why) {
      if (F.dead) return;
      F.dead = true;
      F.why = why || 'closed';
      try { port.postMessage({ t: 'close' }); } catch (e) { /* closed */ }
      try { port.close(); } catch (e) { /* closed */ }
      if (f.parentNode) f.parentNode.removeChild(f);
      const err = failure(F.why);
      readyNo(err);
      if (openWait) { clearTimeout(openWait.timer); openWait.no(err); openWait = null; }
      for (const j of F.jobs.values()) { clearTimeout(j.timer); j.no(err); }
      F.jobs.clear();
      if (opts.onDead) opts.onDead(F.why);
    };
    f.srcdoc = frameDoc(randomNonce(), touch);
    document.body.appendChild(f);
    return F;
  }

  // ── Job files: the signed address, fetched with CORS where the bucket allows ──
  // "No CORS" is believed only after two failures in a row, for ten minutes,
  // and forgotten at the first success.
  const cors = { fails: 0, since: 0, last: 0 };
  function noCors() {
    if (!cors.since) return false;
    if (Date.now() - cors.since < config.noCorsMs) return true;
    cors.since = 0;
    cors.fails = 0;
    return false;
  }
  function corsFailed() {
    cors.fails++;
    cors.last = Date.now();
    if (cors.fails >= 2) cors.since = Date.now();
  }
  function corsWorked() { cors.fails = 0; cors.since = 0; }
  /** The bytes behind a signed address: { bytes, cut }. Counted as they arrive, whatever
   *  Content-Length says; past `max` the fetch stops ("too large"), or with cutOk the bytes
   *  so far are kept. Never a Blob: only this page's own whitelisted type is ever put on them. */
  async function corsBytes(url, max, signal, cutOk) {
    let res;
    try {
      res = await fetch(url, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal });
    } catch (e) {
      if (signal && signal.aborted) throw abortError();
      const err = new Error('cors');
      err.cors = true;
      throw err;
    }
    const tooLarge = () => { const e = new Error('This file is too large to show here. Download it to open it.'); e.tooLarge = true; return e; };
    if (!res.ok) throw new Error('The file could not be fetched just now. Download it, or open it in a new tab.');
    const len = Number(res.headers.get('Content-Length'));
    if (!cutOk && isFinite(len) && len > max) {
      try { await res.body.cancel(); } catch (e) { /* gone */ }
      throw tooLarge();
    }
    if (!res.body || typeof res.body.getReader !== 'function') {
      const all = new Uint8Array(await res.arrayBuffer());
      if (all.length > max && !cutOk) throw tooLarge();
      return { bytes: all.length > max ? all.slice(0, max) : all, cut: all.length > max };
    }
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0, cut = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (got + value.length > max) {
        if (!cutOk) { try { await reader.cancel(); } catch (e) { /* gone */ } throw tooLarge(); }
        chunks.push(value.subarray(0, max - got));
        got = max;
        cut = true;
        try { await reader.cancel(); } catch (e) { /* gone */ }
        break;
      }
      chunks.push(value);
      got += value.length;
    }
    return { bytes: concat(chunks, got), cut };
  }
  /** The browser's own PDF viewer in a plain frame: only on a desktop that has one, for a
   *  pinned inline PDF on another origin (D-2). Any sandbox would block the viewer. */
  function viewerFrameOk(url, info) {
    if (!viewerDevice()) return false;
    if (!info || info.contentType !== 'application/pdf' || info.inline !== true) return false;
    let u;
    try { u = new URL(url, location.href); } catch (e) { return false; }
    if (u.origin === location.origin) return false;
    // https: always; http: only on an http: page, which is only ever a local test server.
    return u.protocol === 'https:' || (u.protocol === 'http:' && location.protocol === 'http:');
  }
  /** A desktop browser whose own PDF viewer works in a frame (not iOS or iPadOS, not Android). */
  function viewerDevice() {
    if (navigator.pdfViewerEnabled !== true) return false;
    const ua = String(navigator.userAgent || '');
    if (/iPhone|iPad|iPod/.test(ua)) return false;
    if (/Macintosh/.test(ua) && Number(navigator.maxTouchPoints) > 1) return false;
    return !/Android/.test(ua);
  }
  /** Whether opening spec would show the file here, as far as is known before any request. False
   *  only for a job file that, without CORS, this device can just open in a new tab (a PDF where
   *  the browser shows none in a frame; text or CSV anywhere), while the bucket is believed to
   *  give none: any failure in the last ten minutes with no success since. Looser than noCors(),
   *  which decides what the reader itself tries: a wrong guess here only opens the tab the file
   *  opened in before the reader. */
  function canShow(spec) {
    if (!spec || spec.from !== 'vault') return true;
    const kind = kindOfName(spec.name);
    if (kind === 'image' || !(cors.fails > 0 && Date.now() - cors.last < config.noCorsMs)) return true;
    return kind === 'pdf' && viewerDevice();
  }
  function familyOf(contentType) {
    const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
    if (ct === 'application/pdf') return 'pdf';
    if (PIC_TYPES.test(ct)) return 'picture';
    if (ct === 'text/plain') return 'text';
    if (ct === 'text/csv') return 'csv';
    return '';
  }

  // ── Pictures ───────────────────────────────────────────────────────────────
  /** A picture's bytes made safe to show: { blob, w, h } typed from its own bytes, drawn
   *  down past maxPx, or an Error with the sentence to show. */
  async function pictureBlob(bytes, maxPx) {
    const type = picType(bytes);
    if (!type) throw new Error('This file is not a picture this preview can show. Download it to see what it is.');
    const dim = picSize(bytes, type);
    if (!dim || !(dim.w > 0) || !(dim.h > 0)) throw new Error('This picture could not be read here. Download it to open it.');
    if (dim.w * dim.h > config.picMaxPx) {
      throw new Error('This picture is too large to show here (' + Math.round(dim.w * dim.h / 1e6) + ' megapixels). Download it to open it.');
    }
    const blob = new Blob([bytes], { type });
    if (!maxPx || dim.w * dim.h <= maxPx) return { blob, w: dim.w, h: dim.h, type };
    return drawDown(blob, dim, maxPx);
  }
  async function drawDown(blob, dim, maxPx) {
    const s = Math.sqrt(maxPx / (dim.w * dim.h));
    const tw = Math.max(1, Math.floor(dim.w * s)), th = Math.max(1, Math.floor(dim.h * s));
    let src = null, url = null;
    try {
      if (typeof createImageBitmap === 'function') {
        try { src = await createImageBitmap(blob, { resizeWidth: tw, resizeHeight: th, resizeQuality: 'high' }); } catch (e) { src = null; }
      }
      if (!src) {
        url = URL.createObjectURL(blob);
        const img = new Image();
        img.src = url;
        await img.decode();
        src = img;
      }
      const c = document.createElement('canvas');
      c.width = tw; c.height = th;
      const ctx = c.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, tw, th);
      ctx.drawImage(src, 0, 0, tw, th);
      const out = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9));
      c.width = 0; c.height = 0;
      if (!out) throw new Error('no picture');
      return { blob: new Blob([out], { type: 'image/jpeg' }), w: tw, h: th, type: 'image/jpeg', drawnDown: true };
    } catch (e) {
      throw new Error('This picture could not be drawn on this device. Download it to open it.');
    } finally {
      if (src && typeof src.close === 'function') src.close();
      if (url) URL.revokeObjectURL(url);
    }
  }

  // ── Looks ──────────────────────────────────────────────────────────────────
  // The widget's own variables, never --accent (a division page may set it to
  // violet, pink or orange): green from --green, greys from the host page.
  const CSS = [
    '.mpv-root{position:fixed;left:0;top:0;width:100vw;height:100vh;height:100dvh;display:flex;align-items:center;',
    'justify-content:center;font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--text,#e0e0e0);',
    'overscroll-behavior:contain;touch-action:manipulation;outline:none}',
    '.mpv-dim{position:absolute;inset:0;background:rgba(15,23,42,.55)}',
    '.mpv-sheet{position:relative;display:flex;flex-direction:column;width:min(1100px,96%);height:calc(100% - 48px);',
    'background:var(--card,#14141c);border:1px solid var(--border,#2a2a35);border-radius:12px;overflow:hidden;',
    'box-shadow:0 24px 64px rgba(0,0,0,.45)}',
    '.mpv-phone .mpv-sheet{width:100%;height:100%;border:none;border-radius:0;box-shadow:none}',
    '.mpv-phone .mpv-dim{display:none}',
    '.mpv-bar{display:flex;align-items:center;gap:4px;padding:6px 8px;flex:0 0 auto;min-width:0;background:var(--card,#14141c)}',
    '.mpv-top{border-bottom:1px solid var(--border,#2a2a35)}',
    '.mpv-bottom{border-top:1px solid var(--border,#2a2a35);justify-content:center;flex-wrap:nowrap;overflow-x:auto}',
    '.mpv-bottom[hidden]{display:none}',
    '.mpv-titles{flex:1 1 auto;min-width:0;padding:0 4px}',
    '.mpv-title{font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text,#e0e0e0)}',
    '.mpv-sub{font-size:11.5px;color:var(--text,#e0e0e0);opacity:.78;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.mpv-phone .mpv-sub{white-space:normal}',
    '.mpv-nav{display:flex;align-items:center;gap:2px;flex:0 0 auto}',
    '.mpv-b{min-width:34px;min-height:34px;padding:0 9px;border-radius:8px;border:1px solid transparent;background:none;',
    'color:var(--text,#e0e0e0);font:inherit;font-size:13px;cursor:pointer;display:inline-flex;align-items:center;',
    'justify-content:center;gap:4px;white-space:nowrap;flex:0 0 auto}',
    '.mpv-phone .mpv-b{min-width:40px;min-height:40px}',
    '.mpv-b:hover{background:rgba(127,127,127,.16)}',
    '.mpv-b:focus-visible{outline:2px solid var(--green,#22c55e);outline-offset:1px}',
    '.mpv-b[disabled]{opacity:.38;cursor:default;background:none}',
    '.mpv-b[hidden]{display:none}',
    '.mpv-b[aria-busy=true]{opacity:.6;cursor:progress}',
    '.mpv-x{font-size:20px;line-height:1}',
    '.mpv-dl{border-color:var(--green,#22c55e);color:var(--text,#e0e0e0);font-weight:500}',
    '.mpv-dl:hover{background:var(--green,#22c55e);color:#08130c}',
    '.mpv-ind{min-width:64px;text-align:center;font-variant-numeric:tabular-nums;font-size:12.5px;padding:0 4px}',
    '.mpv-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}',
    '.mpv-line{flex:0 0 auto;font-size:12px;padding:5px 12px;border-bottom:1px solid var(--border,#2a2a35);overflow-wrap:anywhere}',
    '.mpv-line[hidden]{display:none}',
    '.mpv-line.err{color:var(--red,#ef4444)}',
    '.mpv-line a{color:var(--blue,#60a5fa)}',
    '.mpv-body{position:relative;flex:1 1 auto;overflow:auto;overscroll-behavior:contain;outline:none;',
    '-webkit-overflow-scrolling:touch;background:var(--bg,#0a0a0f)}',
    '.mpv-embed .mpv-body{background:var(--surface2,#eff2f7)}',
    '.mpv-pages{display:flex;flex-direction:column;align-items:center;gap:12px;padding:12px;min-width:min-content}',
    '.mpv-page{position:relative;flex:0 0 auto;background:#fff;box-shadow:0 1px 4px rgba(0,0,0,.28)}',
    '.mpv-page img{display:block;width:100%;height:100%;-webkit-user-drag:none;user-select:none}',
    '.mpv-page .mpv-pmsg{position:absolute;left:0;right:0;top:40%;text-align:center;font-size:12px;color:#475569;padding:0 12px}',
    '.mpv-msg{max-width:560px;margin:48px auto;padding:0 20px;text-align:center;font-size:14px;color:var(--text,#e0e0e0)}',
    '.mpv-msg.err{color:var(--red,#ef4444)}',
    '.mpv-msg .mpv-acts{justify-content:center;margin-top:14px}',
    '.mpv-acts{display:flex;flex-wrap:wrap;gap:8px;align-items:center}',
    '.mpv-text{max-width:860px;margin:0 auto;padding:16px 18px 28px;color:var(--text,#e0e0e0)}',
    '.mpv-text h3{font:600 12px/1.4 system-ui,-apple-system,sans-serif;text-transform:uppercase;letter-spacing:.04em;',
    'opacity:.75;margin:18px 0 6px}',
    '.mpv-text h3:first-child{margin-top:0}',
    '.mpv-prose{white-space:pre-wrap;overflow-wrap:anywhere;font:13.5px/1.6 system-ui,-apple-system,sans-serif;user-select:text}',
    '.mpv-pre{white-space:pre-wrap;overflow-wrap:anywhere;font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;margin:0;user-select:text}',
    '.mpv-note{font-size:12px;opacity:.8;margin:0 0 10px}',
    '.mpv-more{margin-top:14px}',
    // A table as wide as its columns, centred in the column; one wider than the column scrolls
    // sideways inside its own box. A sheet's name sits over its table's left edge.
    '.mpv-twrap{overflow-x:auto;width:fit-content;max-width:100%;margin:0 auto 8px}',
    '.mpv-tblk{width:fit-content;max-width:100%;margin:0 auto}',
    '.mpv-tblk>.mpv-twrap{margin:0 0 8px}',
    '.mpv-text .mpv-tblk>h3:first-child{margin-top:18px}',
    '.mpv-tbl{border-collapse:collapse;font-size:12.5px;user-select:text}',
    // break-word, not anywhere: a cell is never narrower than its longest word, so a table too
    // wide for the column scrolls in its box rather than splitting its words letter by letter.
    '.mpv-tbl th,.mpv-tbl td{border:1px solid var(--border,#2a2a35);padding:3px 7px;vertical-align:top;text-align:left;',
    'white-space:pre-wrap;max-width:420px;overflow-wrap:break-word}',
    '.mpv-tbl th{font-weight:600}',
    '.mpv-tbl td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}',
    '.mpv-viewer{display:block;width:100%;height:100%;border:0;background:#fff}',
    // The inline box under an answer.
    '.mpv-in{margin-top:9px;border:1px solid var(--border,#2a2a35);border-radius:10px;overflow:hidden;background:var(--card,#14141c);',
    'color:var(--text,#e0e0e0);max-width:100%;container-type:inline-size}',
    '.mpv-in-pic{display:block;position:relative;width:100%;max-height:420px;overflow:hidden;border:0;margin:0;padding:0;',
    'background:var(--surface2,#1a1a26);cursor:zoom-in;text-align:left}',
    '.mpv-in-pic img{display:block;width:100%;height:auto}',
    '.mpv-in-pic.mpv-in-tall:after{content:"";position:absolute;left:0;right:0;bottom:0;height:48px;',
    'background:linear-gradient(rgba(255,255,255,0),var(--surface2,#1a1a26))}',
    '.mpv-in-pic:focus-visible{outline:2px solid var(--green,#22c55e);outline-offset:-2px}',
    '.mpv-in-head{padding:9px 11px;font-size:12.5px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:160px;overflow:hidden}',
    // A CSV's or a sheet's first rows: a small table from the left edge, scrolling sideways in
    // its box where it is wider; the sheet's name over it, the note under it.
    '.mpv-in-tbl{max-height:200px;white-space:normal}',
    '.mpv-in-tbl .mpv-twrap{margin:0;max-height:150px;overflow:auto}',
    '.mpv-in-tbl .mpv-tbl{font-size:12px}',
    '.mpv-in-sheet{font-weight:600;font-size:11.5px;margin:0 0 4px}',
    '.mpv-in-note{font-size:11.5px;opacity:.8;margin-top:5px}',
    '.mpv-in-cap{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;padding:7px 10px;font-size:12px;',
    'border-top:1px solid var(--border,#2a2a35)}',
    '.mpv-in-cap:first-child{border-top:none}',
    '.mpv-in-what{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}',
    // Preview, Download and Open wrap as one group, never apart; in a narrow box (a phone, the
    // floating panel) the name and size have their own line above them.
    '.mpv-in-bs{display:flex;flex-wrap:nowrap;align-items:center;gap:8px;flex:0 0 auto;max-width:100%}',
    '@container (max-width:480px){.mpv-in-what{flex-basis:100%}}',
    '.mpv-in-b{background:none;border:1px solid var(--border,#2a2a35);border-radius:7px;padding:3px 10px;cursor:pointer;',
    'font:12px system-ui,-apple-system,sans-serif;color:var(--text,#e0e0e0)}',
    '.mpv-in-b.mpv-in-dl{border-color:var(--green,#22c55e)}',
    '.mpv-in-b:hover{border-color:var(--green,#22c55e)}',
    '.mpv-in-b:focus-visible{outline:2px solid var(--green,#22c55e);outline-offset:1px}',
    '.mpv-in-b[aria-busy=true]{opacity:.6;cursor:progress}',
    '.mpv-in-b[hidden]{display:none}',
    '.mpv-in-line{padding:0 10px 7px;font-size:11.5px;overflow-wrap:anywhere}',
    '.mpv-in-line[hidden]{display:none}',
    '.mpv-in-line.err{color:var(--red,#ef4444)}',
    '@media (pointer:coarse){.mpv-in-b{min-height:40px;padding:0 12px}}',
    '@media (max-width:600px){.mpv-in-pic{max-height:55vh}}',
    '.mpv-in.mpv-in-panel .mpv-in-pic{max-height:min(300px,40vh)}',
    '@media (prefers-reduced-motion:reduce){.mpv-root *{scroll-behavior:auto}}',
  ].join('');
  function ensureStyle() {
    if (document.getElementById('mathis-preview-style')) return;
    const s = document.createElement('style');
    s.id = 'mathis-preview-style';
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  // ── The reader ─────────────────────────────────────────────────────────────
  let R = null;                  // the open reader, one at a time
  let entrySeq = Math.floor(Math.random() * 1e6) * 1000;
  let backPending = false, backTimer = 0, pushAfterBack = 0;

  function onPop(ev) {
    if (backPending) {
      backPending = false;
      clearTimeout(backTimer);
      if (pushAfterBack) {
        const n = pushAfterBack;
        pushAfterBack = 0;
        if (R && R.entry === n) history.pushState({ mathisPreview: n }, '');
      }
      return;
    }
    if (R && !(ev.state && ev.state.mathisPreview === R.entry)) closeReader('pop');
  }
  window.addEventListener('popstate', onPop);

  /** The history entry a new reader uses: the caller's, the open reader's (replaced), or a new one. */
  function takeEntry(spec, prev) {
    if (Number.isFinite(spec.entry)) return spec.entry;
    const n = ++entrySeq;
    const st = history.state;
    if (prev || (st && typeof st === 'object' && st.mathisPreview)) {
      try { history.replaceState({ mathisPreview: n }, ''); } catch (e) { /* refused */ }
    } else if (backPending) {
      pushAfterBack = n;               // pushed once the back in flight has landed
    } else {
      try { history.pushState({ mathisPreview: n }, ''); } catch (e) { /* refused */ }
    }
    return n;
  }

  function closeReader(why) {
    const r = R;
    if (!r) return;
    R = null;
    r.closed = true;
    try { r.ac.abort(); } catch (e) { /* done */ }
    if (r.list) r.list.destroy();
    for (const F of r.frames) F.kill('closed');
    r.frames.length = 0;
    for (const u of r.urls) { try { URL.revokeObjectURL(u); } catch (e) { /* gone */ } }
    r.urls.clear();
    r.cache = null;
    r.bytes = null;
    window.removeEventListener('keydown', r.onKey, true);
    window.removeEventListener('resize', r.onResize);
    if (window.visualViewport) {
      window.visualViewport.removeEventListener('resize', r.onViewport);
      window.visualViewport.removeEventListener('scroll', r.onViewport);
    }
    if (r.root.parentNode) r.root.parentNode.removeChild(r.root);
    for (const c of r.inerted) c.removeAttribute('inert');
    r.inerted.length = 0;
    document.documentElement.style.overflow = r.htmlOverflow;
    document.body.style.overflow = r.bodyOverflow;
    if (why !== 'pop' && why !== 'replace') {
      if (pushAfterBack === r.entry) pushAfterBack = 0;
      else if (history.state && history.state.mathisPreview === r.entry) {
        backPending = true;
        clearTimeout(backTimer);
        backTimer = setTimeout(() => { backPending = false; }, 1500);
        history.back();
      }
    }
    if (why !== 'replace') {
      const o = r.opener;
      if (o && o.isConnected && typeof o.focus === 'function') { try { o.focus({ preventScroll: true }); } catch (e) { /* gone */ } }
    }
    if (r.done) r.done({ ok: false, error: 'closed' });
  }

  function buildReader(r) {
    const root = el('div', 'mpv-root' + (r.host.embedded ? ' mpv-embed' : ''));
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.tabIndex = -1;
    root.style.zIndex = String(Number(r.host.z) || 10075);
    const tid = 'mpv-title-' + (++uid);
    root.setAttribute('aria-labelledby', tid);
    const dim = el('div', 'mpv-dim');
    dim.addEventListener('click', () => closeReader('x'));
    const sheet = el('div', 'mpv-sheet');
    const top = el('div', 'mpv-bar mpv-top');
    const x = button('\u00d7', 'mpv-b mpv-x', () => closeReader('x'), 'Close');
    const titles = el('div', 'mpv-titles');
    const title = el('div', 'mpv-title');
    title.id = tid;
    const sub = el('div', 'mpv-sub');
    titles.append(title, sub);
    const nav = el('div', 'mpv-nav');
    const prev = button('\u2039', 'mpv-b', () => stepBy(r, -1), 'Previous page');
    const ind = el('div', 'mpv-ind');
    ind.setAttribute('aria-live', 'polite');
    const indShow = el('span');
    indShow.setAttribute('aria-hidden', 'true');
    const indSay = el('span', 'mpv-sr');
    ind.append(indShow, indSay);
    const next = button('\u203a', 'mpv-b', () => stepBy(r, 1), 'Next page');
    const zout = button('\u2212', 'mpv-b', () => r.list && r.list.zoomBy(-1), 'Zoom out');
    const zin = button('+', 'mpv-b', () => r.list && r.list.zoomBy(1), 'Zoom in');
    const text = button('Text', 'mpv-b', () => r.toggleText());
    const openb = button('Open in a new tab', 'mpv-b', ev => r.openTab(ev.currentTarget));
    nav.append(prev, ind, next, zout, zin, text, openb);
    const dl = button('Download', 'mpv-b mpv-dl', ev => r.download(ev.currentTarget));
    top.append(x, titles, nav, dl);
    const line = el('div', 'mpv-line');
    line.setAttribute('role', 'status');
    line.hidden = true;
    const body = el('div', 'mpv-body');
    body.tabIndex = 0;
    const bottom = el('div', 'mpv-bar mpv-bottom');
    sheet.append(top, line, body, bottom);
    root.append(dim, sheet);
    Object.assign(r, { root, sheet, top, bottom, x, title, sub, nav, prev, ind, indShow, indSay, next, zout, zin, text, openb, dl, line, body });
    for (const b of [prev, next, zout, zin, text, openb, dl]) b.hidden = true;
    ind.hidden = true;
  }

  /** \u2039 and \u203a: the pages, or a plan set's sheets as text where none has a picture. */
  function stepBy(r, d) {
    if (r.list) r.list.step(d);
    else if (r.pager) r.pager.step(d);
  }
  /** Phone or desktop: the nav moves to a bottom bar on phones, and Open says less. */
  function place(r) {
    const phone = isPhone();
    r.phone = phone;
    r.root.classList.toggle('mpv-phone', phone);
    if (phone) { if (r.nav.parentNode !== r.bottom) r.bottom.appendChild(r.nav); }
    else if (r.nav.parentNode !== r.top) r.top.insertBefore(r.nav, r.dl);
    r.openb.textContent = phone ? 'Open' : 'Open in a new tab';
    r.openb.setAttribute('aria-label', 'Open in a new tab');
    r.bottom.hidden = !phone || !Array.prototype.some.call(r.nav.children, c => !c.hidden && c.style.display !== 'none');
  }
  /** Pinned to what is on screen: the job pages lay out wider than a phone's screen, and a
   *  fixed box sized to their layout would run off it. */
  function pin(r) {
    const vv = window.visualViewport;
    const s = r.root.style;
    if (!vv) { s.left = '0px'; s.top = '0px'; s.width = ''; s.height = ''; return; }
    s.left = vv.offsetLeft + 'px';
    s.top = vv.offsetTop + 'px';
    s.width = vv.width + 'px';
    s.height = vv.height + 'px';
  }
  function focusables(root) {
    return Array.prototype.filter.call(root.querySelectorAll('button,[href],input,select,textarea,[tabindex]'), e =>
      !e.disabled && !e.hidden && e.tabIndex >= 0 && e.getClientRects().length > 0 && !e.closest('[hidden]'));
  }

  function say(r, text, isErr) {
    r.line.textContent = text || '';
    r.line.classList.toggle('err', Boolean(isErr));
    r.line.hidden = !text;
  }
  function setSub(r) {
    const parts = r.subParts.filter(Boolean);
    if (r.view === 'text' && r.textLine) parts.push(r.textLine);
    if (r.cutNote && r.view !== 'text') parts.push('Part of this page is too large to draw on this device \u2014 Download to see it all');
    r.sub.textContent = parts.join(' \u00b7 ');
  }
  /** One view in the body at a time: pages, text, or a message. */
  function showView(r, name, node) {
    r.view = name;
    // A message is shown once; pages and text are kept to go back to.
    for (const c of Array.from(r.body.children)) {
      if (c === node) continue;
      if (c.classList.contains('mpv-msg')) c.remove(); else c.hidden = true;
    }
    if (node && node.parentNode !== r.body) r.body.appendChild(node);
    if (node) node.hidden = false;
    const own = name === 'msg' && node && node.dataset ? String(node.dataset.acts || '') : '';
    r.dl.style.display = /\bdl\b/.test(own) ? 'none' : '';
    r.openb.style.display = /\bopen\b/.test(own) ? 'none' : '';
    const pages = name === 'pages' && r.list;
    const sheets = name === 'text' && !r.list && r.pager;
    for (const b of [r.prev, r.next]) b.hidden = !(pages || sheets);
    for (const b of [r.zout, r.zin]) b.hidden = !pages;
    r.ind.hidden = !(pages || sheets);
    r.text.textContent = name === 'text' ? 'Pages' : 'Text';
    r.text.hidden = !(r.canText && r.list);
    setSub(r);
    place(r);
    if (pages) r.list.refresh();
    if (sheets) r.pager.indicate();
  }
  function showMessage(r, text, o) {
    o = o || {};
    const box = el('div', 'mpv-msg' + (o.err ? ' err' : ''));
    box.setAttribute('role', o.err ? 'alert' : 'status');
    box.appendChild(el('div', null, text));
    const acts = el('div', 'mpv-acts');
    if (o.download && !r.dl.hidden) acts.appendChild(button('Download', 'mpv-b mpv-dl', ev => r.download(ev.currentTarget)));
    if (o.open && !r.openb.hidden) acts.appendChild(button('Open in a new tab', 'mpv-b mpv-dl', ev => r.openTab(ev.currentTarget)));
    if (o.text && r.canText) acts.appendChild(button('Show the text', 'mpv-b', () => r.showText()));
    if (acts.children.length) box.appendChild(acts);
    // Offered here, so the bars' own copies step aside while this shows (showView): each once.
    box.dataset.acts = [o.download && !r.dl.hidden ? 'dl' : '', o.open && !r.openb.hidden ? 'open' : ''].join(' ');
    showView(r, 'msg', box);
    return box;
  }
  function note(r, patch) {
    Object.assign(r.diag, patch);
    if (typeof r.host.note === 'function') { try { r.host.note('preview', Object.assign({}, r.diag)); } catch (e) { /* the page's */ } }
  }
  function keep(r, blob) {
    const u = URL.createObjectURL(blob);
    r.urls.add(u);
    return u;
  }
  function drop(r, u) {
    if (!u) return;
    try { URL.revokeObjectURL(u); } catch (e) { /* gone */ }
    r.urls.delete(u);
  }

  // ── Pages: stacked, scrolled, drawn as they come near, at most a few alive ──
  /* prov: { count, label ('Page' | 'Sheet' | 'Picture'), start (index), fixed (drawn once, zoom by
   *   CSS), sizeOf(i) → { w, h }, draw(i, cssW, dpr) → Promise<{ blob | src, w, h, cut }>, alt(i) } */
  function PageList(r, prov) {
    const L = { zoom: 0, cur: Math.max(0, Math.min(prov.count - 1, prov.start || 0)), items: [], alive: [], queue: [],
      busy: null, dead: false, tops: [], key: '' };
    const box = el('div', 'mpv-pages');
    for (let i = 0; i < prov.count; i++) {
      const p = el('div', 'mpv-page');
      p.dataset.page = String(i + 1);
      L.items.push({ i, box: p, img: null, url: null, drawn: '', fail: false, size: null });
      box.appendChild(p);
    }
    L.node = box;
    const touch = isTouch();
    const budget = () => touch ? config.pagePxTouch : config.pagePxDesk;
    function fitWidth() {
      const w = r.body.clientWidth || r.sheet.clientWidth || 360;
      return Math.max(120, w - 24);
    }
    function sizeOf(it) {
      const s = it.size || prov.sizeOf(it.i) || { w: 612, h: 792 };
      return s.w > 0 && s.h > 0 ? s : { w: 612, h: 792 };
    }
    /* fw: the width to fit, read once by the caller for a whole layout. Read per page, it
     * forced the browser to lay the page out again after every page's size was set: a
     * thousand-page PDF held the page for seconds, a crafted one for good. */
    function cssOf(it, zoom, fw) {
      const s = sizeOf(it);
      if (fw == null) fw = fitWidth();
      // A picture is never blown up past its own size to fit the width.
      const base = prov.fixed ? Math.min(fw, s.w) : fw;
      const w = Math.max(1, Math.round(base * ZOOMS[zoom]));
      return { w, h: Math.round(w * s.h / s.w) };
    }
    function dprFor(c) {
      const dev = Math.min(window.devicePixelRatio || 1, config.maxDpr);
      return Math.max(0.25, Math.min(dev, Math.sqrt(budget() / (c.w * c.h))));
    }
    function layout() {
      const fw = fitWidth();
      L.key = String(L.zoom) + ':' + fw;
      let y = 12;
      L.tops = [];
      for (const it of L.items) {
        const c = cssOf(it, L.zoom, fw);
        it.css = c;
        it.box.style.width = c.w + 'px';
        it.box.style.height = c.h + 'px';
        L.tops.push(y);
        y += c.h + 12;
      }
    }
    function indicate() {
      const n = prov.count, k = L.cur + 1;
      r.indShow.textContent = k + ' / ' + n;
      r.indSay.textContent = prov.label + ' ' + k + ' of ' + n;
      r.prev.disabled = L.cur <= 0;
      r.next.disabled = L.cur >= n - 1;
      r.zout.disabled = L.zoom <= 0;
      r.zin.disabled = L.zoom >= ZOOMS.length - 1;
      if (prov.onPage) prov.onPage(L.cur);
    }
    /** The page under the middle of the view, and the pages near it. */
    function scan() {
      if (L.dead || !L.tops.length) return;
      const top = r.body.scrollTop, vh = r.body.clientHeight || 600, mid = top + vh / 2;
      let lo = 0, hi = L.tops.length - 1;
      while (lo < hi) { const m = (lo + hi + 1) >> 1; if (L.tops[m] <= mid) lo = m; else hi = m - 1; }
      if (lo !== L.cur) { L.cur = lo; indicate(); }
      const near = [];
      for (let i = Math.max(0, lo - 3); i < Math.min(L.items.length, lo + 4); i++) {
        const t = L.tops[i], b = t + L.items[i].css.h;
        if (b >= top - vh * 0.5 && t <= top + vh * 1.5) near.push(L.items[i]);
      }
      near.sort((a, b) => Math.abs(a.i - L.cur) - Math.abs(b.i - L.cur));
      L.near = new Set(near);
      L.queue = L.queue.filter(it => L.near.has(it));
      for (const it of near) want(it);
      pump();
    }
    function stale(it) { return prov.fixed ? !it.url && !it.src : it.drawn !== L.key; }
    function want(it) {
      if (it.fail || !stale(it) || L.busy === it || L.queue.indexOf(it) >= 0) return;
      L.queue.push(it);
      L.queue.sort((a, b) => Math.abs(a.i - L.cur) - Math.abs(b.i - L.cur));
      if (L.queue.length > 2) L.queue.length = 2;     // one in flight and two waiting
    }
    function pump() {
      if (L.dead || L.busy || !L.queue.length) return;
      const it = L.queue.shift();
      if (!stale(it)) { pump(); return; }
      L.busy = it;
      const key = L.key, c = it.css;
      const dpr = dprFor(c);
      Promise.resolve().then(() => prov.draw(it.i, c.w, dpr)).then(res => {
        if (L.dead) { if (res && res.blob) return; return; }
        if (!res) { it.fail = true; pageNote(it, 'Nothing to show for this ' + prov.label.toLowerCase() + '.'); return; }
        const was = it.url;
        let url = null;
        if (res.blob) url = keep(r, res.blob);
        if (!it.img) {
          it.img = el('img');
          it.img.alt = prov.alt ? prov.alt(it.i) : prov.label + ' ' + (it.i + 1);
          it.img.draggable = false;
          it.img.decoding = 'async';
          it.img.addEventListener('error', () => { if (prov.onImgError) prov.onImgError(it); });
          const img = it.img;
          img.addEventListener('load', () => {
            if (!prov.fixed || L.dead || it.img !== img || !img.naturalWidth) return;
            const s = sizeOf(it);
            if (img.naturalWidth !== s.w || img.naturalHeight !== s.h) {     // its real size, once known
              it.size = { w: img.naturalWidth, h: img.naturalHeight };
              relayout();
            }
          });
          it.box.appendChild(it.img);
        }
        it.img.src = url || res.src;
        it.url = url;
        it.src = res.src || null;
        drop(r, was);
        it.drawn = key;
        if (res.cut) { r.cutNote = true; setSub(r); }
        if (res.w > 0 && res.h > 0 && (prov.fixed || !it.size)) {
          const s = sizeOf(it);
          if (Math.abs(res.w / res.h - s.w / s.h) > 0.01) { it.size = { w: res.w, h: res.h }; relayout(); }
        }
        const pmsg = it.box.querySelector('.mpv-pmsg');
        if (pmsg) pmsg.remove();
        alive(it);
      }, err => {
        if (L.dead) return;
        if (err && (err.aborted || err.code === 'closed')) return;
        it.fail = true;
        if (prov.onFail) prov.onFail(err, it); else pageNote(it, message(err, 'This page could not be drawn.'));
      }).then(() => {
        if (L.busy === it) L.busy = null;
        // Look again: the page just drawn may be stale already (zoomed while it was drawing).
        if (!L.dead) scan();
      });
    }
    function pageNote(it, text) {
      let m = it.box.querySelector('.mpv-pmsg');
      if (!m) { m = el('div', 'mpv-pmsg'); it.box.appendChild(m); }
      m.textContent = text;
    }
    /** At most config.alivePages pictures held; the farthest from the page in view goes first. */
    function alive(it) {
      L.alive = L.alive.filter(x => x !== it);
      L.alive.push(it);
      while (L.alive.length > config.alivePages) {
        L.alive.sort((a, b) => Math.abs(b.i - L.cur) - Math.abs(a.i - L.cur));
        const out = L.alive.shift();
        evict(out);
      }
    }
    function evict(it) {
      if (it.img) { it.img.removeAttribute('src'); it.img.remove(); it.img = null; }
      drop(r, it.url);
      it.url = null;
      it.src = null;
      it.drawn = '';
    }
    function relayout() {
      const it = L.items[L.cur];
      const was = L.tops[L.cur] || 0;
      const into = r.body.scrollTop - was;
      const frac = it && it.css && it.css.h ? into / it.css.h : 0;
      layout();
      if (it) r.body.scrollTop = L.tops[L.cur] + frac * it.css.h;
      indicate();
      scan();
    }
    L.refresh = function () {
      if (L.dead) return;
      if (!L.started) { L.start(); return; }
      if (L.key !== String(L.zoom) + ':' + fitWidth()) relayout(); else scan();
    };
    L.goTo = function (i) {
      i = Math.max(0, Math.min(prov.count - 1, i));
      L.cur = i;
      r.body.scrollTop = Math.max(0, L.tops[i] - 12);
      indicate();
      scan();
    };
    L.step = function (d) { L.goTo(L.cur + d); };
    /** Zoom in or out a step: drawn again sharp, within the pixel budget (a lower DPR first). */
    L.zoomBy = function (d) {
      const z = Math.max(0, Math.min(ZOOMS.length - 1, L.zoom + d));
      if (z === L.zoom) return;
      if (d > 0 && !prov.fixed) {
        const it = L.items[L.cur];
        const c = cssOf(it, z);
        if (Math.sqrt(budget() / (c.w * c.h)) < 1) { say(r, 'That is as close as this device can draw this page.'); return; }
      }
      say(r, '');
      L.zoom = z;
      relayout();
    };
    L.toggleZoom = function () { L.zoom === 0 ? L.zoomBy(2) : (L.zoom = 1, L.zoomBy(-1)); };
    let tick = 0;
    function onScroll() {
      if (tick) return;
      tick = requestAnimationFrame(() => { tick = 0; scan(); });
    }
    r.body.addEventListener('scroll', onScroll, { passive: true });
    // Double-click, or a double tap, toggles fit and 2x.
    let lastTap = 0, lastX = 0, lastY = 0;
    function dbl(ev) { if (ev.target.closest && ev.target.closest('.mpv-page')) { ev.preventDefault(); L.toggleZoom(); } }
    function tap(ev) {
      if (ev.pointerType !== 'touch' || !(ev.target.closest && ev.target.closest('.mpv-page'))) return;
      const now = ev.timeStamp;
      if (now - lastTap < 320 && Math.abs(ev.clientX - lastX) < 30 && Math.abs(ev.clientY - lastY) < 30) { lastTap = 0; L.toggleZoom(); return; }
      lastTap = now; lastX = ev.clientX; lastY = ev.clientY;
    }
    box.addEventListener('dblclick', dbl);
    box.addEventListener('pointerup', tap);
    L.destroy = function () {
      L.dead = true;
      r.body.removeEventListener('scroll', onScroll);
      if (tick) cancelAnimationFrame(tick);
      for (const it of L.items) evict(it);
      L.queue.length = 0;
    };
    L.start = function () {
      L.started = true;
      layout();
      indicate();
      L.goTo(L.cur);
    };
    L.items.forEach(it => { it.css = { w: 0, h: 0 }; });
    return L;
  }

  // ── Text views ─────────────────────────────────────────────────────────────
  const TEXT_ONLY = 'Text only \u2014 layout, pictures and formatting are not shown. Download to see the file as it is.';
  const SHEET_NOTE = 'Values as last saved in Excel \u2014 formulas and formatting are not shown, and a cell holding \u201c | \u201d shows as two cells.';
  const SCAN_LINE = 'text read from a scan \u2014 figures can be misread';
  const SHEET_SHORT = 'Values as last saved in Excel \u2014 no formulas or formatting.';
  function plainView(dec, cut) {
    const wrap = el('div', 'mpv-text');
    let text = dec.text;
    if (text.length > config.textChars) { text = text.slice(0, config.textChars); cut = true; }
    if (dec.note) wrap.appendChild(el('p', 'mpv-note', dec.note));
    wrap.appendChild(el('pre', 'mpv-pre', text));
    if (cut) wrap.appendChild(el('p', 'mpv-note mpv-more', 'Showing the start of the file \u2014 Download it for the rest.'));
    return wrap;
  }
  /** A table of rows: at most config.tableCols columns and config.tableCells cells, each
   *  cut said above it. The wrapper's `shown` is how many rows made it in. rowNote: false
   *  when the caller says itself how many rows are shown. */
  function tableOf(rows, rowNote) {
    const t = el('table', 'mpv-tbl');
    const maxCols = config.tableCols;
    let cells = 0, shown = 0, widest = 0;
    for (const row of rows) widest = Math.max(widest, row.length);
    for (const row of rows) {
      const n = Math.min(row.length, maxCols);
      if (shown && cells + n > config.tableCells) break;
      const tr = el('tr');
      for (let k = 0; k < n; k++) {
        const v = row[k];
        const c = el(shown === 0 ? 'th' : 'td', null, v);
        if (shown > 0 && NUMERIC.test(String(v).trim())) c.className = 'n';
        tr.appendChild(c);
      }
      t.appendChild(tr);
      cells += n;
      shown++;
    }
    const w = el('div', 'mpv-twrap');
    if (widest > maxCols) w.appendChild(el('p', 'mpv-note', 'Showing the first ' + maxCols + ' of ' + widest + ' columns \u2014 Download it for all of them.'));
    if (rowNote !== false && shown < rows.length) w.appendChild(el('p', 'mpv-note', 'Showing the first ' + shown + ' of ' + rows.length + ' rows \u2014 Download it for all of them.'));
    w.appendChild(t);
    w.shown = shown;
    return w;
  }
  function csvView(dec, cut) {
    const wrap = el('div', 'mpv-text');
    if (dec.note) wrap.appendChild(el('p', 'mpv-note', dec.note));
    const got = parseCsv(dec.text, config.csvRows);
    const table = tableOf(got.rows, false);
    const kept = table.shown;
    if (cut) wrap.appendChild(el('p', 'mpv-note', 'Showing the first ' + kept + ' rows \u2014 Download it for all of them.'));
    else if (got.count > kept) wrap.appendChild(el('p', 'mpv-note', 'Showing the first ' + kept + ' of ' + got.count + ' rows \u2014 Download it for all of them.'));
    wrap.appendChild(table);
    return wrap;
  }

  /* The library's stored text (?id=N&text=1&from=K): page or slide heads, one table per sheet of
   * a workbook. An older server answers ?text=1 with the document alone: no chunks, "No text". */
  function storedText(r, doc) {
    const wrap = el('div', 'mpv-text');
    const isSheet = doc.kind === 'xlsx';
    // A workbook's stored text is its cells' saved values, a row a line, cells split at " | ".
    if (isSheet) wrap.appendChild(el('p', 'mpv-note', SHEET_NOTE));
    let curPage, curBlock = null, curTable = null;
    const label = { page: 'Page', slide: 'Slide', sheet: 'Sheet' };
    function addChunks(j) {
      const word = label[j.label] || 'Page';
      for (const c of j.chunks) {
        const text = String(c && c.text != null ? c.text : '');
        const page = c && Number.isInteger(c.page) ? c.page : null;
        if (isSheet) {
          const lines = text.split('\n');
          // Each sheet in a block of its own: its name over its table, the two centred together.
          const sheet = name => {
            const blk = el('section', 'mpv-tblk');
            if (name != null) blk.appendChild(el('h3', null, name));
            wrap.appendChild(blk);
            curTable = { rows: [], node: null, blk };
            curPage = page;
          };
          if (/^Sheet: /.test(lines[0] || '')) {
            const head = lines.shift();
            if (!/^Sheet: .* \(continued\)/.test(head) || page !== curPage || !curTable) {
              sheet(head.replace(/^Sheet: /, '').replace(/ \(continued\).*$/, ''));
            }
          } else if (!curTable || page !== curPage) {
            sheet(page != null ? 'Sheet ' + page : null);
          }
          const rows = lines.filter(l => l !== '').map(l => l.split(' | '));
          curTable.rows = curTable.rows.concat(rows);
          const node = tableOf(curTable.rows);
          if (curTable.node) curTable.node.replaceWith(node); else curTable.blk.appendChild(node);
          curTable.node = node;
          continue;
        }
        if (!curBlock || page !== curPage) {
          if (page != null) wrap.appendChild(el('h3', null, word + ' ' + page));
          curBlock = el('div', 'mpv-prose');
          wrap.appendChild(curBlock);
          curPage = page;
          curBlock.textContent = text;
        } else {
          curBlock.textContent += '\n' + text;
        }
      }
    }
    let more = null, chars = 0;
    function load(from) {
      const qs = '?id=' + enc(doc.id) + '&text=1' + (from ? '&from=' + enc(from) : '');
      return r.host.request('GET', qs, undefined, r.signal).then(j => {
        if (!j || !Array.isArray(j.chunks)) { const e = new Error('No text preview'); e.noText = true; throw e; }
        if (more) { more.remove(); more = null; }
        if (!from && !j.chunks.length) { const e = new Error('No text to show'); e.noText = true; throw e; }
        if (!from && j.ocr) r.ocr = true;
        addChunks(j);
        for (const c of j.chunks) chars += String(c.text || '').length;
        if (j.next != null && Number.isInteger(j.next) && chars < config.textChars) {
          more = button('Load more', 'mpv-b mpv-more', ev => {
            const b = ev.currentTarget;
            b.setAttribute('aria-busy', 'true');
            load(j.next).then(null, e => { b.removeAttribute('aria-busy'); say(r, message(e, 'The rest could not be fetched. Try again.'), true); });
          });
          wrap.appendChild(more);
        } else if (j.next != null) {
          wrap.appendChild(el('p', 'mpv-note mpv-more', 'This is the start of the text \u2014 Download the file for the rest.'));
        }
        return wrap;
      });
    }
    return load(0);
  }

  /* The line over a text view. An Excel file's own note (SHEET_NOTE, over its first table)
   * already says what its text leaves out, so its header does not say it again. */
  function textLine(r) {
    const only = r.doc && r.doc.kind === 'xlsx' ? '' : TEXT_ONLY;
    return [only, r.ocr ? SCAN_LINE : ''].filter(Boolean).join(' \u00b7 ');
  }
  function showText(r) {
    if (r.textNode) {
      r.textLine = textLine(r);
      showView(r, 'text', r.textNode);
      return Promise.resolve(true);
    }
    if (r.textWait) return r.textWait;
    say(r, 'Loading the text\u2026');
    const p = r.textFor ? r.textFor() : storedText(r, r.doc);
    r.textWait = p.then(node => {
      r.textWait = null;
      if (r.closed) return false;
      say(r, '');
      r.textNode = node;
      r.textLine = textLine(r);
      showView(r, 'text', node);
      return true;
    }, err => {
      r.textWait = null;
      if (r.closed) return false;
      say(r, '');
      if (err && err.noText) {
        showMessage(r, 'No text preview \u2014 there is no text kept for this file. Download it to open it.', { download: true });
        return false;
      }
      throw err;
    });
    return r.textWait;
  }
  function toggleText(r) {
    if (r.view === 'text') {
      if (r.list) { r.textLine = ''; showView(r, 'pages', r.list.node); }
      return;
    }
    if (r.textFor && r.textKey && r.textNode && r.textNode.dataset.key !== r.textKey()) { r.textNode.remove(); r.textNode = null; }
    showText(r).then(null, err => say(r, message(err, 'The text could not be fetched. Try again.'), true));
  }

  // ── Library files ──────────────────────────────────────────────────────────
  const FINISHED = ['ready', 'no_text', 'failed'];
  function partGetter(r, doc) {
    const n = Number(doc.partCount) || 0, pb = Number(doc.partBytes) || 2 * MB, size = Number(doc.sizeBytes);
    const cache = r.cache = { doc, parts: {} };
    const wait = {};
    r.fetched = [];
    return function get(k) {
      if (cache.parts[k]) return Promise.resolve(cache.parts[k]);
      if (!wait[k]) {
        r.partNow = k;
        if (r.loading) r.loading(k);
        wait[k] = r.host.request('GET', '?id=' + enc(doc.id) + '&part=' + k, undefined, r.signal).then(pt => {
          if (!pt || typeof pt.data !== 'string' || Number(pt.part) !== k) throw new Error('Part of the file did not come back. Try again.');
          const b = typeof r.host.b64 === 'function' ? r.host.b64(pt.data) : b64(pt.data);
          const want = k < n - 1 ? pb : size - pb * (n - 1);
          if (b.length !== want) throw new Error('Part of the file arrived incomplete. Try again.');
          cache.parts[k] = b;
          r.fetched.push(k);
          return b;
        });
        wait[k].then(null, () => { delete wait[k]; });
      }
      return wait[k];
    };
  }
  function loadingView(r, what) {
    const box = showMessage(r, what);
    r.loading = k => {
      if (r.view !== 'msg' || !box.isConnected) return;
      const n = Number(r.doc && r.doc.partCount) || 0;
      box.firstChild.textContent = what + (n > 1 && k != null ? ' (part ' + (k + 1) + ' of ' + n + ')' : '');
    };
  }

  // Where the file is from, in the caption row: the host's words where it
  // gives them (docs8 F1: a file Mathis made, not saved yet), else the library.
  const fromIn = host => (host && typeof host.fromWords === 'string' && host.fromWords) || 'from the library';
  async function loadLibrary(r) {
    const spec = r.spec;
    r.title.textContent = spec.title || 'Document';
    r.subParts = [kindIn(r.host, spec.kind), fromIn(r.host)];
    setSub(r);
    loadingView(r, 'Loading\u2026');
    const j = await r.host.request('GET', '?id=' + enc(spec.id), undefined, r.signal);
    const doc = j && j.document;
    if (!doc) throw new Error('That document is no longer in the library.');
    r.doc = doc;
    r.title.textContent = doc.title || doc.filename || spec.title || 'Document';
    if (doc.kind === 'plans') return loadPlan(r, doc);
    r.dl.hidden = !doc.downloadable;
    const kind = doc.kind;
    // Kind, size, pages: the order of the caption row under an answer and of a card.
    r.subParts = [kindIn(r.host, kind) || 'File', sizeIn(r.host, doc.sizeBytes),
      kind === 'pdf' && doc.pages ? doc.pages + (doc.pages === 1 ? ' page' : ' pages') : '', fromIn(r.host)];
    setSub(r);
    if (FINISHED.indexOf(doc.status) < 0) {
      showMessage(r, 'This document is still being uploaded or read.');
      return { ok: false, error: 'not finished' };
    }
    r.canText = doc.status === 'ready' && Number(doc.textChars) !== 0 && ['pdf', 'docx', 'xlsx', 'pptx'].indexOf(kind) >= 0;
    if (['docx', 'xlsx', 'pptx'].indexOf(kind) >= 0) {
      r.textOnly = true;
      if (doc.status !== 'ready') {
        showMessage(r, 'No text preview \u2014 this file could not be read. Download it to open it.', { download: true });
        return { ok: false, error: 'no text' };
      }
      return showText(r).then(ok => ({ ok }));
    }
    if (!doc.downloadable) {
      if (r.canText) return showText(r).then(ok => ({ ok }));
      showMessage(r, doc.status === 'failed' || doc.status === 'no_text' ? 'The original of this document is not kept.' : 'This file cannot be shown here.');
      return { ok: false, error: 'not kept' };
    }
    if (spec.view === 'text' && r.canText) return showText(r).then(ok => ({ ok }));
    if (kind === 'pdf') return libraryPdf(r, doc);
    if (kind === 'image') return libraryPicture(r, doc);
    if (kind === 'txt' || kind === 'md' || kind === 'csv') return libraryText(r, doc);
    showMessage(r, 'This kind of file is not shown here. Download it to open it.', { download: true });
    return { ok: false, error: 'kind' };
  }

  async function libraryPdf(r, doc) {
    const get = partGetter(r, doc);
    loadingView(r, 'Loading page ' + (Number(r.spec.page) > 1 ? r.spec.page : 1) + '\u2026');
    const first = await get(0);
    if (!isPdf(first)) {
      showMessage(r, 'This file is not a PDF by its contents, so it is not shown here. Download it to see what it is.', { err: true, download: true });
      return { ok: false, error: 'not a pdf' };
    }
    const n = Number(doc.partCount) || 1;
    return pdfPages(r, { size: Number(doc.sizeBytes), partBytes: Number(doc.partBytes) || 2 * MB, first, whole: n <= 1, get, parts: n });
  }

  /** PDF bytes → the frame → pages. src: { size, partBytes, first, whole, get(k) }. */
  async function pdfPages(r, src) {
    const F = makeFrame({
      touch: isTouch(),
      onWant: (b, e) => answerWant(r, F, src, b, e),
      onDead: why => frameDied(r, why),
    });
    r.frames.push(F);
    let opened;
    try {
      opened = await F.open({ size: src.size, partBytes: src.partBytes, whole: src.whole, first: src.first.slice() });
    } catch (e) {
      F.kill('engine');                 // whatever failed, this frame is done
      if (r.closed) return { ok: false, error: 'closed' };
      return engineFailed(r, e);
    }
    if (r.closed) return { ok: false, error: 'closed' };
    r.loading = null;
    note(r, { engine: 'ok' });
    const pagesWord = opened.pages + (opened.pages === 1 ? ' page' : ' pages');
    if (r.doc && r.subParts[2] === '') r.subParts[2] = pagesWord;
    else if (!r.doc) r.subParts.splice(3, 0, pagesWord);      // a job file: after its division and size
    const title = r.title.textContent;
    r.list = PageList(r, {
      count: opened.pages, label: 'Page', start: Math.max(0, (Number(r.spec.page) || 1) - 1),
      sizeOf: () => ({ w: opened.w1, h: opened.h1 }),
      draw: (i, cssW, dpr) => F.render(i + 1, cssW, dpr).then(p => ({ blob: new Blob([p.data], { type: 'image/jpeg' }), w: p.w, h: p.h, cut: p.cut })),
      alt: i => 'Page ' + (i + 1) + ' of ' + title,
      onFail: (err, it) => {
        const m = it.box.querySelector('.mpv-pmsg') || it.box.appendChild(el('div', 'mpv-pmsg'));
        m.textContent = 'This page could not be drawn here. Download the file to see it.';
      },
    });
    // The other pages' sizes are not known until drawn: page 1's stands in for them.
    showView(r, 'pages', r.list.node);
    r.list.start();
    return { ok: true };
  }
  function answerWant(r, F, src, b, e) {
    const pb = src.partBytes;
    const k0 = Math.floor(b / pb), k1 = Math.floor((e - 1) / pb);
    if (src.budget) {
      for (let k = k0; k <= k1; k++) if (!src.budget(k)) { F.kill('budget'); return; }
    }
    const ks = [];
    for (let k = k0; k <= k1; k++) ks.push(k);
    Promise.all(ks.map(k => src.get(k))).then(arrs => {
      if (F.dead) return;
      const data = arrs.length === 1 ? arrs[0].slice(b - k0 * pb, e - k0 * pb) : concat(arrs).slice(b - k0 * pb, e - k0 * pb);
      if (data.length !== e - b) { F.kill('short'); return; }
      F.range(b, data);
    }, err => {
      if (F.dead || r.closed || (err && err.aborted)) return;
      F.kill('fetch');
      if (r.showError) r.showError(message(err, 'Part of the file could not be fetched. Try again.'));
    });
  }
  function engineFailed(r, e) {
    const code = e && e.code;
    if (code === 'password') {
      showMessage(r, 'This PDF has a password \u2014 Download it to open it.', { download: true, text: true });
      return { ok: false, error: 'password' };
    }
    if (code === 'open') {
      showMessage(r, 'This PDF could not be opened here. Download it to see it.', { err: true, download: true, text: true });
      return { ok: false, error: 'open' };
    }
    if (code === 'fetch' || code === 'short') return { ok: false, error: 'fetch' };
    note(r, { engine: 'failed' });
    if (r.canText) {
      r.engineLine = 'Pages can\u2019t be drawn on this device \u2014 this is the text read from the file';
      return showText(r).then(ok => { if (ok) { r.subParts.push(r.engineLine); setSub(r); } return { ok, error: 'engine' }; });
    }
    showMessage(r, 'Pages can\u2019t be drawn on this device. Download the file to see it.', { download: true, open: true });
    return { ok: false, error: 'engine' };
  }
  function frameDied(r, why) {
    if (r.closed || R !== r || why === 'closed' || why === 'slow-open' || why === 'engine') return;
    if (why === 'slow-page') {
      note(r, { engine: 'slow' });
      showMessage(r, 'This page is taking too long to draw here \u2014 Download it.', { download: true, open: true, text: true });
      return;
    }
    if (why === 'navigated') {
      showMessage(r, 'The preview stopped. Download the file to see it.', { err: true, download: true, open: true });
    }
  }

  async function libraryPicture(r, doc) {
    const get = partGetter(r, doc);
    loadingView(r, 'Loading the picture\u2026');
    const n = Number(doc.partCount) || 0;
    const parts = [];
    for (let k = 0; k < n; k++) parts.push(await get(k));
    const bytes = concat(parts);
    let pic;
    try { pic = await pictureBlob(bytes, isTouch() ? config.picTouchPx : 0); } catch (e) {
      showMessage(r, message(e, 'This picture cannot be shown here.'), { err: true, download: true });
      return { ok: false, error: 'picture' };
    }
    return showPicture(r, pic);
  }
  function showPicture(r, pic) {
    r.loading = null;
    if (!pic.src) r.subParts.splice(r.subParts.length - 1, 0, pic.drawnDown ? 'shown smaller on this device' : (pic.w + ' \u00d7 ' + pic.h));
    const title = r.title.textContent;
    r.list = PageList(r, {
      count: 1, label: 'Picture', fixed: true, sizeOf: () => ({ w: pic.w, h: pic.h }),
      draw: () => Promise.resolve(pic.src ? { src: pic.src, w: pic.w, h: pic.h } : { blob: pic.blob, w: pic.w, h: pic.h }),
      alt: () => title,
      onImgError: () => showMessage(r, 'This picture could not be shown here. Download it, or open it in a new tab.', { err: true, download: true, open: true }),
    });
    showView(r, 'pages', r.list.node);
    r.list.start();
    return { ok: true };
  }

  async function libraryText(r, doc) {
    const get = partGetter(r, doc);
    loadingView(r, 'Loading\u2026');
    const first = await get(0);
    const whole = (Number(doc.partCount) || 1) <= 1;
    return showTextBytes(r, first, !whole, doc.kind);
  }
  function showTextBytes(r, bytes, cut, kind) {
    r.loading = null;
    const dec = decodeText(bytes, !cut);
    if (!dec) {
      showMessage(r, 'This file is not plain text, so it is not shown here. Download it to see what it is.', { err: true, download: true, open: true });
      return { ok: false, error: 'not text' };
    }
    const node = kind === 'csv' ? csvView(dec, cut) : plainView(dec, cut);
    showView(r, 'text', node);
    return { ok: true };
  }

  // ── Plan sets: the sheet pictures the plan reader drew ─────────────────────
  async function loadPlan(r, doc) {
    r.dl.hidden = true;               // no single original: nothing to download
    const sheets = await r.host.planSheets(doc.id);
    const all = (Array.isArray(sheets) ? sheets : []).filter(s => s && Number.isInteger(Number(s.seq)));
    all.sort((a, b) => Number(a.seq) - Number(b.seq));
    const pics = all.filter(s => s.reading && s.reading.preview === true);
    const spec = r.spec;
    let target = null;
    if (spec.seq != null) target = all.find(s => Number(s.seq) === Number(spec.seq)) || null;
    else if (spec.page != null) target = all.find(s => Number(s.page) === Number(spec.page)) || null;
    const sheetName = s => {
      const bits = [];
      if (s.number) bits.push(String(s.number));
      if (s.title) bits.push(String(s.title));
      return 'Sheet ' + (s.page != null ? s.page : s.seq) + (bits.length ? ' \u2014 ' + bits.join(' ') : '');
    };
    r.subParts = ['Plan set', pics.length + ' of ' + all.length + ' sheets have a picture'];
    const sheetPart = r.subParts.length;
    r.subParts.push('');
    setSub(r);
    let current = target || pics[0] || null;
    const hasRecord = s => Boolean(s && s.reading && s.reading.hasRecord);
    r.textFor = () => {
      const s = current;
      return r.host.planSheetRecord(doc.id, s.seq).then(j => {
        const wrap = el('div', 'mpv-text');
        wrap.dataset.key = String(s.seq);
        wrap.appendChild(el('h3', null, sheetName(s)));
        // Prices and contact names are left out by the server, said once above the text.
        const left = j && typeof j.leftOut === 'string' ? j.leftOut : '';
        let text = j && j.text != null ? String(j.text) : '';
        if (left) {
          wrap.appendChild(el('p', 'mpv-note', left));
          if (text.endsWith(left)) text = text.slice(0, -left.length).trimEnd();
        }
        wrap.appendChild(el('div', 'mpv-prose', text));
        return wrap;
      });
    };
    r.textKey = () => String(current && current.seq);
    const onSheet = s => {
      current = s;
      r.subParts[sheetPart] = s ? 'sheet ' + (s.page != null ? s.page : s.seq) : '';
      r.canText = hasRecord(s);
      if (r.view === 'pages') r.text.hidden = !r.canText;
      setSub(r);
    };
    if (pics.length) {
      const title = r.title.textContent;
      const start = target && pics.indexOf(target) >= 0 ? pics.indexOf(target) : 0;
      r.list = PageList(r, {
        count: pics.length, label: 'Sheet', fixed: true, start,
        sizeOf: () => ({ w: 1200, h: 800 }),
        draw: i => r.host.planSheetPreview(doc.id, pics[i].seq).then(async blob => {
          if (!blob) return null;
          const bytes = new Uint8Array(await blob.arrayBuffer());
          if (!isJpeg(bytes)) throw new Error('This sheet\u2019s picture could not be shown.');
          const dim = picSize(bytes, 'image/jpeg') || { w: 1200, h: 800 };
          return { blob: new Blob([bytes], { type: 'image/jpeg' }), w: dim.w, h: dim.h };
        }),
        alt: i => sheetName(pics[i]) + ' of ' + title,
        onPage: i => onSheet(pics[i]),
      });
      r.subParts.push('pictures are about 1,200 px wide, so close zoom is soft');
    }
    if (!pics.length) {
      // Read, but no sheet drawn (a set read before sheet pictures were kept, or a picture that
      // was not saved): what was read off each sheet, a sheet at a time.
      const recs = all.filter(hasRecord);
      if (!recs.length) {
        showMessage(r, 'No sheet of this plan set has a picture yet.');
        return { ok: false, error: 'no pictures' };
      }
      let at = Math.max(0, recs.indexOf(target)), busy = false;
      const go = k => {
        at = k;
        busy = true;
        onSheet(recs[at]);
        if (r.textNode) { r.textNode.remove(); r.textNode = null; }
        r.pager.indicate();
        return showText(r).then(shown => shown, err => {
          if (!r.closed) say(r, message(err, 'What was read off this sheet could not be fetched. Try again.'), true);
          return false;
        }).then(shown => { busy = false; if (!r.closed) r.pager.indicate(); return shown; });
      };
      r.pager = {
        indicate() {
          r.indShow.textContent = (at + 1) + ' / ' + recs.length;
          r.indSay.textContent = 'Sheet ' + (at + 1) + ' of ' + recs.length + ' read';
          r.prev.disabled = busy || at <= 0;
          r.next.disabled = busy || at >= recs.length - 1;
        },
        step(d) {
          const k = Math.max(0, Math.min(recs.length - 1, at + d));
          if (!busy && k !== at) go(k);
        },
      };
      r.subParts[1] = 'no sheet has a picture yet';
      return go(at).then(shown => ({ ok: shown }));
    }
    // The hit's sheet has no picture but its reading is kept: its text.
    if (target && pics.indexOf(target) < 0) {
      onSheet(target);
      if (hasRecord(target)) return showText(r).then(ok => { if (r.list) r.text.hidden = false; return { ok }; });
    }
    showView(r, 'pages', r.list.node);
    r.list.start();
    onSheet(pics[r.list.cur] || current);
    return { ok: true };
  }

  // ── Job files ──────────────────────────────────────────────────────────────
  async function loadVault(r) {
    const spec = r.spec, link = spec.link;
    const name = String(spec.name || 'File');
    r.title.textContent = name;
    const dv = String(link && link.division || '');
    const dvName = typeof r.host.divisionName === 'function' ? r.host.divisionName(dv)
      : dv.replace(/_/g, ' ').replace(/\b[a-z]/g, c => c.toUpperCase());
    r.subParts = ['Job file', dvName, spec.sizeBytes > 0 ? sizeIn(r.host, spec.sizeBytes) : ''];
    setSub(r);
    r.dl.hidden = false;
    r.openb.hidden = false;
    loadingView(r, 'Loading\u2026');
    let info;
    try { info = await r.host.vaultUrl(link, true, r.signal); } catch (e) {
      if (r.closed) return { ok: false, error: 'closed' };
      showMessage(r, message(e, 'The file could not be opened just now. Please try again.'), { err: true, open: true });
      return { ok: false, error: message(e, 'refused') };
    }
    const url = info && typeof info.url === 'string' && /^https?:\/\//i.test(info.url) ? info.url : '';
    if (!url) {
      showMessage(r, 'The file could not be opened just now. Please try again.', { err: true, open: true });
      return { ok: false, error: 'no url' };
    }
    if (info.filename) r.filename = String(info.filename);
    const ct = String(info.contentType || '').toLowerCase().split(';')[0].trim();
    const fam = familyOf(ct);
    if (!fam || (fam !== 'csv' && info.inline !== true)) {
      showMessage(r, 'This kind of file is not shown here. Download it, or open it in a new tab.', { download: true, open: true });
      return { ok: false, error: 'kind' };
    }
    const textual = fam === 'text' || fam === 'csv';
    let got = null;
    if (!noCors()) {
      try {
        got = await corsBytes(url, textual ? config.vaultTextBytes : config.vaultMaxBytes, r.signal, textual);
        corsWorked();
        note(r, { cors: 'ok' });
      } catch (e) {
        if (r.closed || (e && e.aborted)) return { ok: false, error: 'closed' };
        if (e && e.cors) { corsFailed(); note(r, { cors: 'none' }); }
        else {
          showMessage(r, message(e, 'The file could not be fetched just now.'), { err: !e.tooLarge, download: true, open: true });
          return { ok: false, error: e && e.tooLarge ? 'too large' : 'fetch' };
        }
      }
    } else {
      note(r, { cors: 'none' });
    }
    if (got) {
      const bytes = got.bytes;
      // Download reuses bytes in hand only when they are the whole file: a text file cut at
      // 5 MB for showing is fetched whole again, as the attachment it is.
      r.bytes = got.cut ? null : bytes;
      if (fam === 'pdf') {
        if (!isPdf(bytes)) {
          r.bytes = null;
          showMessage(r, 'This file is not a PDF by its contents, so it is not shown here. Download it, or open it in a new tab.', { err: true, download: true, open: true });
          return { ok: false, error: 'not a pdf' };
        }
        return pdfPages(r, { size: bytes.length, partBytes: bytes.length, first: bytes, whole: true, get: () => Promise.resolve(bytes) });
      }
      if (fam === 'picture') {
        let pic;
        try { pic = await pictureBlob(bytes, isTouch() ? config.picTouchPx : 0); } catch (e) {
          showMessage(r, message(e, 'This picture cannot be shown here.'), { err: true, download: true, open: true });
          return { ok: false, error: 'picture' };
        }
        r.subParts.push('');
        return showPicture(r, pic);
      }
      return showTextBytes(r, bytes, got.cut, fam === 'csv' ? 'csv' : 'txt');
    }
    // No CORS from the bucket: what the browser can show by the address alone.
    if (fam === 'picture') {
      r.subParts.push('');
      return showPicture(r, { src: url, w: 1200, h: 900 });
    }
    if (fam === 'pdf' && viewerFrameOk(url, { contentType: ct, inline: info.inline })) {
      const f = document.createElement('iframe');
      f.className = 'mpv-viewer';
      f.setAttribute('referrerpolicy', 'no-referrer');
      f.title = name;
      f.src = url;
      r.loading = null;
      showView(r, 'pages-viewer', f);
      return { ok: true };
    }
    showMessage(r, fam === 'pdf' ? 'On this device this file opens in a new tab.' : 'This file opens in a new tab here.', { open: true, download: true });
    return { ok: false, error: 'no cors' };
  }

  // ── Download and Open ──────────────────────────────────────────────────────
  function saveBytes(bytes, name) {
    // octet-stream whatever the file is: saved, never shown as a page.
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name || 'file';
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { a.remove(); try { URL.revokeObjectURL(url); } catch (e) { /* gone */ } }, 1500);
  }
  function download(r, btn) {
    if (btn && btn.getAttribute('aria-busy') === 'true') return;
    const host = r.host;
    if (r.spec.from === 'vault') {
      if (r.bytes && r.bytes.length) { saveBytes(r.bytes, r.filename || r.spec.name); return; }
      if (typeof host.openVault === 'function') host.openVault(r.spec.link, r.spec.name, r.line, btn, { download: true });
      return;
    }
    if (!r.doc || typeof host.libDownload !== 'function') return;
    if (btn) btn.setAttribute('aria-busy', 'true');
    say(r, 'Downloading\u2026');
    Promise.resolve().then(() => host.libDownload(r.doc.id, r.cache || { doc: r.doc, parts: {} })).then(() => {
      if (R === r) say(r, '');
    }, err => {
      if (R === r) say(r, 'Could not download it: ' + message(err, 'please try again.'), true);
    }).then(() => { if (btn) btn.removeAttribute('aria-busy'); });
  }
  function openTab(r, btn) {
    if (r.spec.from !== 'vault' || typeof r.host.openVault !== 'function') return;
    r.host.openVault(r.spec.link, r.spec.name, r.line, btn);
  }

  function keys(r, ev) {
    if (R !== r) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      closeReader('x');
      return;
    }
    if (ev.key === 'Tab') {
      const list = focusables(r.root);
      if (!list.length) { ev.preventDefault(); return; }
      const a = document.activeElement;
      const i = list.indexOf(a);
      if (!r.root.contains(a) || a === r.root) { ev.preventDefault(); (ev.shiftKey ? list[list.length - 1] : list[0]).focus(); return; }
      if (ev.shiftKey && i <= 0) { ev.preventDefault(); list[list.length - 1].focus(); return; }
      if (!ev.shiftKey && i === list.length - 1) { ev.preventDefault(); list[0].focus(); }
      return;
    }
    if (ev.altKey || ev.ctrlKey || ev.metaKey || r.view !== 'pages' || !r.list) return;
    const k = ev.key;
    if (k === 'PageDown' || k === 'ArrowRight') { ev.preventDefault(); r.list.step(1); }
    else if (k === 'PageUp' || k === 'ArrowLeft') { ev.preventDefault(); r.list.step(-1); }
    else if (k === '+' || k === '=') { ev.preventDefault(); r.list.zoomBy(1); }
    else if (k === '-' || k === '_') { ev.preventDefault(); r.list.zoomBy(-1); }
  }

  /** Opens the reader. Called inside the click, so its history entry counts as the person's own. */
  function open(spec, host) {
    if (!spec || typeof spec !== 'object' || !host || typeof host !== 'object' ||
        (spec.from !== 'vault' && spec.from !== 'library') || (spec.from === 'vault' && !(spec.link && spec.link.kind === 'vault')) ||
        (spec.from === 'library' && !(Number(spec.id) > 0))) {
      return Promise.reject(new Error('Nothing to show.'));
    }
    ensureStyle();
    const prev = R;
    const opener = spec.opener || (prev ? prev.opener : document.activeElement);
    const entry = takeEntry(spec, prev);
    if (prev) closeReader('replace');
    const r = { spec, host, entry, opener, ac: new AbortController(), frames: [], urls: new Set(), inerted: [], diag: { engine: null, cors: null },
      subParts: [], view: '', canText: false, list: null, closed: false };
    r.signal = r.ac.signal;
    buildReader(r);
    // The page behind: inert while this is open (no scrolling it from the bars, no Find on Page
    // matching it), and given back exactly as it was.
    r.htmlOverflow = document.documentElement.style.overflow;
    r.bodyOverflow = document.body.style.overflow;
    for (const c of Array.from(document.body.children)) {
      if (c.hasAttribute('inert') || /^(SCRIPT|STYLE|LINK|TEMPLATE)$/.test(c.tagName)) continue;
      c.setAttribute('inert', '');
      r.inerted.push(c);
    }
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    document.body.appendChild(r.root);
    R = r;
    r.download = btn => download(r, btn);
    r.openTab = btn => openTab(r, btn);
    r.toggleText = () => toggleText(r);
    r.showText = () => { showText(r).then(null, err => say(r, message(err, 'The text could not be fetched.'), true)); };
    r.showError = text => showMessage(r, text, { err: true, download: true, open: true });
    place(r);
    pin(r);
    let tick = 0;
    r.onViewport = () => {
      if (tick) return;
      tick = requestAnimationFrame(() => { tick = 0; if (R !== r) return; pin(r); if (r.list && r.view === 'pages') r.list.refresh(); });
    };
    r.onResize = () => { if (R !== r) return; place(r); r.onViewport(); };
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', r.onViewport);
      window.visualViewport.addEventListener('scroll', r.onViewport);
    }
    window.addEventListener('resize', r.onResize);
    r.onKey = ev => keys(r, ev);
    window.addEventListener('keydown', r.onKey, true);
    try { r.x.focus({ preventScroll: true }); } catch (e) { r.x.focus(); }
    const done = new Promise(res => { r.done = res; });
    const finish = res => { if (r.done) { const d = r.done; r.done = null; d(res); } };
    Promise.resolve().then(() => spec.from === 'vault' ? loadVault(r) : loadLibrary(r)).then(res => {
      if (r.closed) return;
      if (r.view === 'msg' && r.loading) r.loading = null;
      finish(res || { ok: true });
    }, err => {
      if (r.closed || (err && err.aborted)) { finish({ ok: false, error: 'closed' }); return; }
      const text = message(err, 'This file could not be shown just now. Please try again.');
      showMessage(r, text, { err: true, download: Boolean(r.doc && r.doc.downloadable) || spec.from === 'vault', open: spec.from === 'vault' });
      if (!r.doc || !r.doc.downloadable) r.dl.hidden = spec.from !== 'vault';
      finish({ ok: false, error: text });
    });
    return done;
  }

  // ── Inline previews under an answer ────────────────────────────────────────
  /* Drawn with no tap only because the caller decided this answer is about one file the person
   * asked to see (rule 1.2). Here: nothing with Data Saver; a picture of at most 4 MB; a PDF's
   * page 1 only on the Mathis page and not on a touch screen, never for a drawing or a page 1
   * over 11 x 17 in, and only from the first two parts (a job PDF: at most 4 MB); a plan set's
   * first sheet with a picture; the first lines of a text or Office file. Anything else, a
   * caption row with Preview. */
  const inlines = [];
  let inlineChain = Promise.resolve();
  function saveData() {
    try { return Boolean(navigator.connection && navigator.connection.saveData); } catch (e) { return false; }
  }
  function inline(spec, box, host) {
    if (!spec || !box || !host || (spec.from !== 'vault' && spec.from !== 'library')) return { drop() {} };
    ensureStyle();
    const vault = spec.from === 'vault';
    const I = { spec, host, box, dead: false, url: null, frame: null, ac: new AbortController(), cache: null, doc: null };
    I.signal = I.ac.signal;
    box.classList.add('mpv-in');
    box.classList.toggle('mpv-in-panel', !host.embedded);
    box.textContent = '';
    const name = String((vault ? spec.name : spec.title) || 'File');
    const cap = el('div', 'mpv-in-cap');
    const what = el('span', 'mpv-in-what');
    const line = el('div', 'mpv-in-line');
    line.setAttribute('role', 'status');
    line.hidden = true;
    const preview = button('Preview', 'mpv-in-b', ev => openFrom(I, ev.currentTarget, 1));
    const dl = button('Download', 'mpv-in-b mpv-in-dl', ev => inlineDownload(I, ev.currentTarget));
    // The buttons as one group: where the row is too narrow for the name and all of them, the
    // name takes a line of its own and Preview, Download and Open stay together on the next.
    const bs = el('span', 'mpv-in-bs');
    bs.append(preview, dl);
    if (vault) bs.appendChild(button('Open', 'mpv-in-b', ev => host.openVault(spec.link, spec.name, line, ev.currentTarget)));
    // A plan set has no one original to download; nor has a file whose original was not kept.
    if (!vault && (spec.kind === 'plans' || spec.downloadable === false)) dl.hidden = true;
    cap.append(what, bs);
    box.append(cap, line);
    I.cap = cap; I.what = what; I.line = line; I.dl = dl; I.bs = bs;
    I.words = [name, kindIn(host, vault ? kindOfName(name) : spec.kind), spec.sizeBytes > 0 ? sizeIn(host, spec.sizeBytes) : ''];
    caption(I);
    const handle = { drop() { dropInline(I); } };
    if (saveData()) return handle;
    // auto false: the caption row only (a later file of the same answer, rule 1.2). A library
    // file's row still reads its details (?id=N, no part), so it says its size and pages as the
    // first file's row does.
    if (spec.auto === false) {
      if (!vault) inlineWords(I).then(null, () => null);
      return handle;
    }
    inlineChain = inlineChain.then(() => (I.dead ? null : (vault ? inlineVault(I) : inlineLibrary(I))).then(null, () => null));
    return handle;
  }
  /** The caption row's words, and each button's name: with two files under one answer a screen
   *  reader hears "Preview Birchwood Lane spec.pdf", never "Preview" twice. */
  function caption(I) {
    I.what.textContent = I.words.filter(Boolean).join(' \u00b7 ');
    for (const b of Array.from(I.bs.children)) b.setAttribute('aria-label', b.textContent + ' ' + (I.words[0] || 'the file'));
  }
  function openFrom(I, btn, page, seq) {
    const s = Object.assign({}, I.spec, { opener: btn });
    if (page != null) s.page = page;
    if (seq != null) s.seq = seq;
    delete s.entry;
    return open(s, I.host);
  }
  function inlineDownload(I, btn) {
    const host = I.host, spec = I.spec;
    if (spec.from === 'vault') {
      if (typeof host.openVault === 'function') host.openVault(spec.link, spec.name, I.line, btn, { download: true });
      return;
    }
    if (typeof host.libDownload !== 'function' || btn.getAttribute('aria-busy') === 'true') return;
    btn.setAttribute('aria-busy', 'true');
    Promise.resolve().then(() => host.libDownload(spec.id, I.cache || null)).then(() => {
      I.line.hidden = true;
    }, err => {
      I.line.textContent = 'Could not download it: ' + message(err, 'please try again.');
      I.line.classList.add('err');
      I.line.hidden = false;
    }).then(() => btn.removeAttribute('aria-busy'));
  }
  /** The picture area: reserved at its own shape before the picture arrives, so nothing jumps. */
  function picArea(I, w, h, alt, page, seq) {
    const b = el('button', 'mpv-in-pic');
    b.type = 'button';
    b.setAttribute('aria-label', 'Preview ' + alt);
    if (w > 0 && h > 0) b.style.aspectRatio = w + ' / ' + h;
    if (h > w * 1.4) b.classList.add('mpv-in-tall');
    b.addEventListener('click', ev => openFrom(I, ev.currentTarget, page, seq));
    I.box.insertBefore(b, I.cap);
    I.pic = b;
    I.alt = alt;
    return b;
  }
  function showThumb(I, blob, w, h) {
    if (I.dead) return;
    const u = URL.createObjectURL(blob);
    const img = el('img');
    img.alt = I.alt;
    img.src = u;
    I.url = u;
    if (I.pic) { I.pic.style.aspectRatio = w + ' / ' + h; I.pic.appendChild(img); }
    inlines.push(I);
    while (inlines.filter(x => x.url).length > config.aliveInline) {
      const old = inlines.find(x => x.url);
      revert(old);
    }
  }
  /** Back to the caption row: the picture goes and its address is revoked. */
  function revert(I) {
    const i = inlines.indexOf(I);
    if (i >= 0) inlines.splice(i, 1);
    if (I.url) { try { URL.revokeObjectURL(I.url); } catch (e) { /* gone */ } I.url = null; }
    if (I.pic) { I.pic.remove(); I.pic = null; }
  }
  function dropInline(I) {
    if (I.dead) return;
    I.dead = true;
    try { I.ac.abort(); } catch (e) { /* done */ }
    if (I.frame) I.frame.kill('closed');
    revert(I);
    I.cache = null;
  }
  /** A library file's details (?id=N): its caption row's name, kind, size and pages, and
   *  whether it has an original to download. The document, or null. */
  async function inlineWords(I) {
    const host = I.host;
    const j = await host.request('GET', '?id=' + enc(I.spec.id), undefined, I.signal);
    const doc = j && j.document;
    if (!doc || I.dead) return null;
    I.doc = doc;
    const kind = doc.kind;
    I.words = [doc.title || doc.filename || I.words[0], kindIn(host, kind), kind === 'plans' ? '' : sizeIn(host, doc.sizeBytes),
      kind === 'pdf' && doc.pages ? doc.pages + (doc.pages === 1 ? ' page' : ' pages') : ''];
    if (doc.drawing === true) I.words[1] = 'Drawing';
    caption(I);
    I.dl.hidden = !doc.downloadable;
    return doc;
  }
  async function inlineLibrary(I) {
    const host = I.host, spec = I.spec;
    const doc = await inlineWords(I);
    if (!doc || I.dead) return;
    const kind = doc.kind;
    if (kind === 'plans') {
      const sheets = await host.planSheets(doc.id);
      const pics = (Array.isArray(sheets) ? sheets : []).filter(s => s && s.reading && s.reading.preview === true)
        .sort((a, b) => Number(a.seq) - Number(b.seq));
      let s = null;
      if (spec.seq != null) s = pics.find(x => Number(x.seq) === Number(spec.seq)) || null;
      else if (spec.page != null) s = pics.find(x => Number(x.page) === Number(spec.page)) || null;
      s = s || pics[0];
      if (!s || I.dead) return;
      const blob = await host.planSheetPreview(doc.id, s.seq);
      if (!blob || I.dead) return;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (!isJpeg(bytes)) return;
      const dim = picSize(bytes, 'image/jpeg') || { w: 3, h: 2 };
      picArea(I, dim.w, dim.h, 'Sheet ' + (s.page != null ? s.page : s.seq) + ' of ' + (doc.title || 'the plan set'), null, s.seq);
      showThumb(I, new Blob([bytes], { type: 'image/jpeg' }), dim.w, dim.h);
      return;
    }
    if (FINISHED.indexOf(doc.status) < 0) return;
    if (kind === 'image') {
      if (!doc.downloadable || !(Number(doc.sizeBytes) <= config.inlineBytes)) return;
      const get = inlineParts(I, doc);
      const parts = [];
      for (let k = 0; k < (Number(doc.partCount) || 0); k++) parts.push(await get(k));
      const bytes = concat(parts);
      const type = picType(bytes);
      const dim = type && picSize(bytes, type);
      if (!dim) return;
      picArea(I, dim.w, dim.h, doc.title || 'the picture', 1);
      const pic = await pictureBlob(bytes, config.thumbPx).catch(() => null);
      if (pic) showThumb(I, pic.blob, pic.w, pic.h); else revert(I);
      return;
    }
    if (kind === 'pdf') {
      // Never on a touch screen: there the engine frame shares the page's process, and a PDF
      // built to swell when read would hold the page with no tap. A tap away, in the reader.
      if (!host.embedded || isTouch() || doc.drawing === true || !doc.downloadable) return;
      const get = inlineParts(I, doc);
      const first = await get(0);
      if (!isPdf(first) || I.dead) return;
      const n = Number(doc.partCount) || 1;
      const used = new Set([0]);
      return inlinePdf(I, { size: Number(doc.sizeBytes), partBytes: Number(doc.partBytes) || 2 * MB, first, whole: n <= 1, get,
        budget: k => { used.add(k); return used.size <= config.inlineParts; } }, doc.title || 'the document');
    }
    if (doc.downloadable === false) return;
    const h = await host.request('GET', '?id=' + enc(spec.id) + '&head=1', undefined, I.signal);
    const text = h && typeof h.text === 'string' ? h.text : '';
    if (!text || I.dead) return;
    const head = (kind === 'csv' || kind === 'xlsx') && headTable(text, kind) || el('div', 'mpv-in-head', text);
    I.box.insertBefore(head, I.cap);
    I.head = head;
  }
  /* A CSV's or a workbook's first lines (?head=1, at most HEAD_CHARS characters, line breaks
   * kept) as the reader shows them: a small table, a workbook's first sheet's name over it and
   * its note under it. A last line the cut may have broken is left out. null where that leaves
   * no table of two rows: the text as it is, then. */
  const HEAD_CHARS = 300;
  function headTable(text, kind) {
    let lines = text.split('\n');
    let cut = text.length >= HEAD_CHARS;
    let sheet = null;
    if (kind === 'xlsx') {
      if (/^Sheet: /.test(lines[0] || '')) sheet = lines.shift().replace(/^Sheet: /, '').replace(/ \(continued\).*$/, '');
      // The first sheet only: where the next one starts, this one has ended whole.
      const next = lines.findIndex(l => /^Sheet: /.test(l));
      if (next >= 0) { lines = lines.slice(0, next); cut = false; }
    }
    let rows;
    if (kind === 'csv') rows = parseCsv(lines.join('\n'), 50).rows;
    else rows = lines.filter(l => l !== '').map(l => l.split(' | '));
    if (cut) rows = rows.slice(0, -1);
    if (rows.length < 2 || rows.every(r => r.length < 2)) return null;
    const box = el('div', 'mpv-in-head mpv-in-tbl');
    if (sheet) box.appendChild(el('div', 'mpv-in-sheet', sheet));
    box.appendChild(tableOf(rows, false));
    if (kind === 'xlsx') box.appendChild(el('div', 'mpv-in-note', SHEET_SHORT));
    return box;
  }
  function inlineParts(I, doc) {
    const n = Number(doc.partCount) || 0, pb = Number(doc.partBytes) || 2 * MB, size = Number(doc.sizeBytes);
    I.cache = { doc, parts: {} };
    return k => {
      if (I.cache.parts[k]) return Promise.resolve(I.cache.parts[k]);
      return I.host.request('GET', '?id=' + enc(doc.id) + '&part=' + k, undefined, I.signal).then(pt => {
        if (!pt || typeof pt.data !== 'string' || Number(pt.part) !== k) throw new Error('part');
        const b = typeof I.host.b64 === 'function' ? I.host.b64(pt.data) : b64(pt.data);
        if (b.length !== (k < n - 1 ? pb : size - pb * (n - 1))) throw new Error('part');
        if (I.cache) I.cache.parts[k] = b;
        return b;
      });
    };
  }
  /** What an inline preview found out, kept on the answer's digest as the reader's own notes are
   *  (the engine loaded or not; the bucket allowed the fetch or not). */
  function noteInline(I, value) {
    if (typeof I.host.note === 'function') { try { I.host.note('preview', value); } catch (e) { /* the page's */ } }
  }
  /** Page 1 of a PDF, in a frame of its own that is removed once the picture is in hand. */
  async function inlinePdf(I, src, title) {
    const fake = { closed: false };
    const F = makeFrame({ touch: isTouch(), onWant: (b, e) => answerWant(fake, F, src, b, e) });
    I.frame = F;
    let opened = null;
    try {
      opened = await F.open({ size: src.size, partBytes: src.partBytes, whole: src.whole, first: src.first.slice() });
      noteInline(I, { engine: 'ok' });
      const a = Math.min(opened.w1, opened.h1), b = Math.max(opened.w1, opened.h1);
      if (a > INLINE_MAX_PT[0] + 1 || b > INLINE_MAX_PT[1] + 1) {
        I.words[1] = 'Drawing';
        I.words.push((opened.w1 / 72).toFixed(0) + ' \u00d7 ' + (opened.h1 / 72).toFixed(0) + ' in');
        caption(I);
        return;
      }
      if (I.dead) return;
      const area = picArea(I, opened.w1, opened.h1, 'First page of ' + title, 1);
      const cssW = Math.max(160, Math.min(900, area.clientWidth || I.box.clientWidth || 600));
      const cssH = cssW * opened.h1 / opened.w1;
      const dpr = Math.max(0.5, Math.min(window.devicePixelRatio || 1, config.maxDpr, Math.sqrt(config.thumbPx / (cssW * cssH))));
      const p = await F.render(1, cssW, dpr);
      showThumb(I, new Blob([p.data], { type: 'image/jpeg' }), p.w, p.h);
    } catch (e) {
      // The engine did not load or open in time; not a PDF it refused (a password, a broken file),
      // the parts it may read used up, or the answer let go of (as the reader counts it).
      const code = e && e.code;
      if (!opened && !I.dead && ['password', 'open', 'fetch', 'short', 'budget', 'closed'].indexOf(code) < 0) noteInline(I, { engine: 'failed' });
      revert(I);
    } finally {
      F.kill('closed');
      if (I.frame === F) I.frame = null;
    }
  }
  async function inlineVault(I) {
    const host = I.host, spec = I.spec;
    const kind = kindOfName(spec.name);
    const size = Number(spec.sizeBytes);
    if (kind !== 'image' && !(kind === 'pdf' && host.embedded && !isTouch())) return;
    if (!(size > 0 && size <= config.inlineBytes) || typeof host.vaultUrl !== 'function') return;
    const info = await host.vaultUrl(spec.link, true, I.signal);
    const url = info && typeof info.url === 'string' && /^https?:\/\//i.test(info.url) ? info.url : '';
    const fam = familyOf(info && info.contentType);
    if (!url || I.dead || info.inline !== true || (fam !== 'picture' && fam !== 'pdf')) return;
    let got = null;
    if (!noCors()) {
      try { got = await corsBytes(url, config.inlineBytes, I.signal, false); corsWorked(); } catch (e) {
        if (e && e.cors) corsFailed();
        if (I.dead) return;
        // The bucket answered and could be read, but not with the file (an expired address,
        // a file over the limit): said on the answer's kept digest, as a refusal is.
        if (!(e && e.cors)) { noteInline(I, { cors: 'ok', fetch: e && e.tooLarge ? 'large' : 'failed' }); return; }
      }
    }
    noteInline(I, { cors: got ? 'ok' : 'none' });
    if (fam === 'picture') {
      if (got) {
        const type = picType(got.bytes);
        const dim = type && picSize(got.bytes, type);
        if (!dim) return;
        picArea(I, dim.w, dim.h, spec.name, 1);
        const pic = await pictureBlob(got.bytes, config.thumbPx).catch(() => null);
        if (pic) showThumb(I, pic.blob, pic.w, pic.h); else revert(I);
        return;
      }
      // Without CORS the picture is shown by its signed address; an <img> never runs script.
      const area = picArea(I, 4, 3, spec.name, 1);
      const img = el('img');
      img.alt = spec.name;
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('load', () => { if (img.naturalWidth) area.style.aspectRatio = img.naturalWidth + ' / ' + img.naturalHeight; });
      img.addEventListener('error', () => revert(I));
      img.src = url;
      area.appendChild(img);
      return;
    }
    if (!got || !isPdf(got.bytes)) return;
    return inlinePdf(I, { size: got.bytes.length, partBytes: got.bytes.length, first: got.bytes, whole: true, get: () => Promise.resolve(got.bytes) }, spec.name);
  }

  function close(opts) {
    closeReader('x');
    if (opts && opts.inline) {
      for (const I of inlines.slice()) dropInline(I);
      inlines.length = 0;
    }
  }

  window.MathisPreview = {
    api: 1,
    open,
    inline,
    close,
    canShow,
    config,
    // For tests: the pure parts.
    _test: { decodeText, parseCsv, picType, picSize, isPdf, viewerFrameOk, familyOf, noCors, cors },
  };
})();
