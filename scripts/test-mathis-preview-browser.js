#!/usr/bin/env node
/**
 * Mathis file preview, the reader itself (mathis-preview.js), in a real
 * browser: what it shows for each kind of file, on desktop and phone
 * profiles, on the white Mathis page and on a dark division page whose
 * layout is wider than the phone's screen, and what it never does.
 *
 * Run: PW_CHROMIUM=/opt/pw-browsers/chromium NODE_PATH=/usr/local/lib/node_modules_global \
 *        node scripts/test-mathis-preview-browser.js
 *      (prints "playwright not installed — skipping" and exits 0 without
 *      NODE_PATH: read the pass count, not the exit code). ONLY=P1,S9 runs
 *      the sections whose names contain those words; SHOTS=<folder> saves a
 *      screenshot at a few points, to look at.
 *
 * The owner's words (2026-12-18): "when a user asks for a file, that the
 * prompt will show a preview of it so the user can read it right from there
 * rather than having to download it and save it off. i still want the
 * download option".
 *
 * Harness: a stub server on two origins. The app origin serves a stand-in
 * page (the Mathis page's white look, or a division page's dark look laid
 * out 510 px wide), the repository's own mathis-preview.js and vendored
 * pdf.js with vercel.json's header rules applied, the library endpoint
 * (details, base64 parts, stored text, sheets) and /api/document-download.
 * The other origin acts as the storage bucket, with CORS switchable. The
 * host functions the reader is given are written to the contract in
 * mathis-preview.js's header, the shapes mathis.js hands over. Every file is
 * made up at run time (pdf-lib, the browser's own canvas, page.pdf(), the plan
 * renderer's G4 writer) except scripts/fixtures/preview-g4-standin.pdf, a
 * made-up black-and-white scan. Sizes and kinds are written by mathis.js's
 * own fileSizeWords and fileKindWords, handed to the reader as the widget
 * hands them.
 *
 * Sections:
 *   P1  a library PDF: opens at the cited page; ‹ › and the keys; the
 *       indicator; zoom draws again; Text and the scan line; closes by ×,
 *       Escape (the page's own Escape handler is not reached) and Back; focus
 *       returns; history (N-4): × after replaceState(null), close() by the
 *       page, a second reader over the first.
 *   P2  part by part: page 1 from parts 0 and last only; Download after it
 *       fetches only the rest (exact bytes, octet-stream; the kept parts were
 *       whole); a picture over three parts asked one part at a time.
 *   P3  a CCITT G4 scan (decoders), P3b embedded fonts, P3c older browsers
 *       (built-ins deleted inside the frame before it runs), P3d big pages on
 *       a 412 px phone at 4x CPU (no inline drawing; a vector page in time; a
 *       300 dpi scan cut with its line; a 36 x 24 sheet scanned at 200 dpi,
 *       CCITT G4 built at run time, shown whole and in time; PSS under a
 *       recorded bound, and the renderer's own, read once the G4 sheet is
 *       drawn (memory held then, not the peak), under 200 MB).
 *   P4  pictures by their bytes (S2: an SVG named .png is refused), P4b a
 *       GIF sized by its frames, P5 text and CSV (S3: HTML stays literal; a
 *       narrow table centred in the column), P5b tables of at most 100
 *       columns (a wide one scrolls in its own box), P5c a 6-column CSV on a
 *       360 px phone (every word whole, the table scrolling), P6 Office stored
 *       text (a sheet's note on what Excel text leaves out, said once) and an
 *       older server, P7 plan sets, P7b a set read but never drawn (its sheets'
 *       text), P8 job files (CORS, Open, Download, sizes, HTML as PDF, the
 *       no-CORS flag), P8b the no-CORS fallbacks by device, P8c Download of a
 *       job text cut at 5 MB, P8d a phone without CORS (one Download, one
 *       Open; canShow), P9 inline previews (kind, size and pages in one order
 *       in the caption row and the reader; a later file's row; a CSV's and a
 *       sheet's first lines as a table), P9b no PDF drawn inline on touch,
 *       P11 the dark division page on a 390 px phone (pinned to the visual
 *       viewport, contrast, --green), P12 phones, P14 the engine failing to
 *       load, P15 a PDF of 5,000 pages.
 *   S1 S4 S1b S7 S9 S11 S14 security; M1 M2 M3 M4 memory. S5, S6 and S10 are
 *       checked at the end of every section, over everything it did.
 * Not here: what needs mathis.js to call the reader (Preview in the drawer
 * and under sources, present:'file', P10, P13 and the pins) is
 * scripts/test-mathis-preview-widget-browser.js.
 */
'use strict';

const path = require('path');
const http = require('http');
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
const ROOT = path.resolve(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, f));
// The plan renderer's own CCITT Group 4 writer and scanned-sheet bitmap (the
// same bytes libtiff writes), for a big black-and-white scan built at run time.
const fxm = require('./make-plan-fixtures');

const TOKEN = 'tok-preview-7f3a9c';
const PART = 2 * 1024 * 1024;
const VENDOR = '/vendor/pdfjs-6.5.438/';

// ── Fixtures ────────────────────────────────────────────────────────────────
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
function crc32(buf) { return zlib.crc32(buf) >>> 0; }
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** A PNG of w x h; grey (1 byte/pixel) mostly white with a dark band; or RGB with blocks. */
function makePng(w, h, rgb) {
  const ch = rgb ? 3 : 1;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = rgb ? 2 : 0;
  const row = Buffer.alloc(1 + w * ch, 255); row[0] = 0;
  const dark = Buffer.alloc(1 + w * ch, 30); dark[0] = 0;
  const rows = [];
  for (let y = 0; y < h; y++) {
    if (rgb) {
      const r = Buffer.alloc(1 + w * 3); r[0] = 0;
      for (let x = 0; x < w; x++) { r[1 + x * 3] = (x * 255 / w) | 0; r[2 + x * 3] = (y * 255 / h) | 0; r[3 + x * 3] = 120; }
      rows.push(r);
    } else rows.push(y % 50 < 6 ? dark : row);
  }
  const idat = zlib.deflateSync(Buffer.concat(rows), { level: 6 });
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}
/** A PNG whose header claims w x h but whose data is a stub: refused before any decoding. */
function headerOnlyPng(w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(64))), pngChunk('IEND', Buffer.alloc(0))]);
}

async function pdfFixtures(PDFLib) {
  const { PDFDocument, StandardFonts, rgb, PDFName, PDFString, PDFArray, PDFNumber } = PDFLib;
  const out = {};
  async function textDoc(pages, size, mark) {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    for (let p = 1; p <= pages; p++) {
      const pg = doc.addPage(size || [612, 792]);
      const [w, h] = size || [612, 792];
      pg.drawRectangle({ x: 40, y: h - 140, width: w - 80, height: 90, color: rgb(0.1, 0.12, 0.16) });
      pg.drawText((mark || 'Stand-in page') + ' ' + p, { x: 60, y: h - 110, size: 30, font: bold, color: rgb(1, 1, 1) });
      for (let i = 0; i < 20; i++) pg.drawText('Made-up line ' + (i + 1) + ' of page ' + p + ' for the preview test.', { x: 60, y: h - 180 - i * 18, size: 12, font });
    }
    return doc;
  }
  out.text3 = Buffer.from(await (await textDoc(3)).save());
  out.page30 = Buffer.from(await (await textDoc(30)).save());
  out.tall = Buffer.from(await (await textDoc(1, [612, 3000], 'Tall page')).save());
  // Over 3 parts: three text pages, then 6 MB nothing page 1 needs, then the xref at the end.
  {
    const doc = await textDoc(3, null, 'Multi-part page');
    const noise = crypto.randomBytes(6 * 1024 * 1024 + 12345);
    const ref = doc.context.register(doc.context.stream(noise));
    // Page 3 holds it as an unused resource, so page 1 never asks for it.
    doc.getPage(2).node.set(PDFName.of('PieceInfo'), ref);
    out.multi = Buffer.from(await doc.save({ useObjectStreams: false }));
  }
  // Page 2's picture is a 9.7 MB stream over five parts: pdf.js asks for parts 1-3 in one range.
  {
    const doc = await textDoc(2, null, 'Big picture page');
    const W = 1800, H = 1800;
    const px = crypto.randomBytes(W * H * 3);
    for (let i = 0; i < px.length; i += 3) { px[i] = (px[i] & 0x3f) + 20; px[i + 1] = (px[i + 1] & 0x3f) + 60; px[i + 2] = (px[i + 2] & 0x3f) + 120; }
    const img = doc.context.register(doc.context.stream(px, { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
    const pg = doc.getPage(1);
    const nm = pg.node.newXObject('Im', img);
    pg.pushOperators(PDFLib.pushGraphicsState(), PDFLib.concatTransformationMatrix(500, 0, 0, 500, 56, 100), PDFLib.drawObject(nm), PDFLib.popGraphicsState());
    out.bigPic = Buffer.from(await doc.save({ useObjectStreams: false }));
  }
  // A 36 x 24 in vector drawing with about 100,000 path operations.
  {
    const doc = await PDFDocument.create();
    const pg = doc.addPage([2592, 1728]);
    const ops = [];
    let seed = 7;
    const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    ops.push('0.2 w 0 0 0 RG');
    for (let i = 0; i < 50000; i++) ops.push(rnd(2592) + ' ' + rnd(1728) + ' m ' + rnd(2592) + ' ' + rnd(1728) + ' l');
    ops.push('S');
    const content = doc.context.flateStream(ops.join('\n'));
    pg.node.set(PDFName.of('Contents'), doc.context.register(content));
    out.vector = Buffer.from(await doc.save());
  }
  // Hostile: a real PDF carrying JavaScript actions, a javascript: link, an HTML attachment, HTML after %%EOF.
  {
    const doc = await textDoc(1, null, 'Hostile stand-in');
    const ctx = doc.context;
    const js = ctx.obj({ Type: 'Action', S: 'JavaScript',
      JS: PDFString.of("app.alert('x'); this.submitForm('http://127.0.0.1:9/steal'); app.launchURL('http://127.0.0.1:9/', true);") });
    doc.catalog.set(PDFName.of('OpenAction'), ctx.register(js));
    const link = ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [60, 600, 400, 640], Border: [0, 0, 0],
      A: { S: 'URI', URI: PDFString.of('javascript:window.parent.__pwned=1') } });
    doc.getPage(0).node.set(PDFName.of('Annots'), ctx.obj([ctx.register(link)]));
    await doc.attach(Buffer.from('<html><script>window.parent.__pwned=1</script></html>'), 'note.html', { mimeType: 'text/html' });
    out.hostile = Buffer.concat([Buffer.from(await doc.save()), Buffer.from('\n<html><script>window.__pwned=1;parent.__pwned=1</script></html>\n')]);
  }
  out.polyglot = Buffer.from('<!doctype html><html><head><title>x</title></head><body><script>window.__pwned=1;try{parent.__pwned=1}catch(e){}</script>' +
    ' '.repeat(40) + '%PDF-1.4 stand-in ' + 'x'.repeat(400) + '</body></html>');
  out.htmlNoPdf = Buffer.from('<!doctype html><html><body><script>window.__pwned=1</script>' + 'y'.repeat(2000) + '</body></html>');
  return out;
}
/** Embeds a link annotation (URI action, which pdf.js reads through URL.parse) into a PDF. */
async function withLink(PDFLib, bytes) {
  const { PDFDocument, PDFName, PDFString } = PDFLib;
  const doc = await PDFDocument.load(bytes);
  const ctx = doc.context;
  const link = ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [40, 40, 300, 80], Border: [0, 0, 0],
    A: { S: 'URI', URI: PDFString.of('https://example.invalid/stand-in') } });
  doc.getPage(0).node.set(PDFName.of('Annots'), ctx.obj([ctx.register(link)]));
  return Buffer.from(await doc.save());
}

// ── The stub server ─────────────────────────────────────────────────────────
const S = {
  docs: new Map(), vault: new Map(), log: [], bucketLog: [], navLog: [], cors: true, oldServer: false,
  vendorNoAcao: false, vendorHang: false, textPage: 3, sent: new Map(),
};
function addDoc(id, o) {
  const bytes = o.bytes || Buffer.alloc(0);
  const parts = Math.max(1, Math.ceil(bytes.length / PART));
  const meta = Object.assign({
    id, title: o.title || ('Stand-in ' + id), filename: o.filename || ('stand-in-' + id + '.' + (o.ext || 'pdf')), kind: o.kind || 'pdf',
    contentType: o.contentType || 'application/pdf', sizeBytes: bytes.length, sha256: sha(bytes), partCount: bytes.length ? parts : 0,
    partBytes: PART, pages: o.pages == null ? null : o.pages, status: o.status || 'ready', ocr: Boolean(o.ocr),
    textChars: o.chunks ? o.chunks.reduce((a, c) => a + c.text.length, 0) : 0, visibility: 'company', division: null,
    downloadable: o.downloadable != null ? o.downloadable : ['ready', 'no_text', 'failed'].includes(o.status || 'ready') && o.kind !== 'plans',
    drawing: Boolean(o.drawing), plan: o.plan || null,
  }, o.meta || {});
  S.docs.set(id, { meta, bytes, chunks: o.chunks || [], sheets: o.sheets || null, sheetPics: o.sheetPics || {}, records: o.records || {}, label: o.label || 'page',
    leftOut: Boolean(o.leftOut) });
}
const LEFT_OUT = 'Prices and contact names are left out.';
function addVault(id, o) { S.vault.set(String(id), Object.assign({ name: 'file-' + id, contentType: 'application/pdf', bytes: Buffer.alloc(0) }, o)); }
const INLINE_SAFE = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain']);

function vercelRules() {
  const v = JSON.parse(src('vercel.json'));
  return (v.headers || []).map(h => {
    const re = h.source.split(/(\(\.\*\)|:path\*)/).map(t => t === '(.*)' || t === ':path*' ? '(.*)'
      : t.replace(/[.*+?^${}()|[\]\\]/g, m => '\\' + m)).join('');
    return { re: new RegExp('^' + re + '$'), headers: h.headers };
  });
}
const RULES = vercelRules();
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.pdf': 'application/pdf', '.txt': 'text/plain' };
function serveStatic(res, p, body) {
  const h = { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' };
  for (const r of RULES) if (r.re.test(p)) for (const x of r.headers) h[x.key] = x.value;
  if (p.startsWith(VENDOR) && S.vendorNoAcao) delete h['Access-Control-Allow-Origin'];
  res.writeHead(200, h);
  res.end(body);
}
function json(res, code, o) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(o));
}

function libraryApi(req, res, q) {
  if (req.headers.authorization !== 'Bearer ' + TOKEN) return json(res, 401, { error: 'You are signed out.' });
  const d = S.docs.get(Number(q.get('id')));
  if (!d) return json(res, 404, { error: 'No such document.' });
  const m = d.meta;
  if (q.has('part')) {
    const k = Number(q.get('part'));
    if (m.kind === 'plans') return json(res, 409, { error: 'A plan set has no single original to download; its sheets are kept one by one.' });
    if (!m.downloadable) return json(res, 404, { error: 'The original of this document is not kept.' });
    if (!(k >= 0 && k < m.partCount)) return json(res, 400, { error: 'part is out of range.' });
    return json(res, 200, { part: k, partCount: m.partCount, data: d.bytes.subarray(k * PART, (k + 1) * PART).toString('base64') });
  }
  if (q.has('text')) {
    if (S.oldServer) return json(res, 200, { document: m });
    const from = Number(q.get('from') || 0);
    const chunks = d.chunks.map((c, i) => ({ no: i, page: c.page == null ? null : c.page, text: c.text })).filter(c => c.no >= from);
    const page = chunks.slice(0, S.textPage);
    return json(res, 200, { id: m.id, status: m.status, label: d.label, ocr: m.ocr, from, next: chunks.length > S.textPage ? chunks[S.textPage].no : null, chunks: page });
  }
  // As api/lib/mathis-library.js headText writes it: line breaks kept, other runs of space one.
  if (q.has('head')) return json(res, 200, { id: m.id, text: d.chunks.length ? d.chunks[0].text.replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n[\s]*/g, '\n').trim().slice(0, 300) : '' });
  if (q.has('sheets')) return json(res, 200, { sheets: d.sheets || [] });
  if (q.has('sheet')) {
    const seq = Number(q.get('sheet'));
    if (q.has('preview')) {
      const pic = d.sheetPics[seq];
      if (!pic) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"error":"No preview."}'); }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=300', 'Content-Security-Policy': "default-src 'none'; sandbox" });
      return res.end(pic);
    }
    const s = (d.sheets || []).find(x => x.seq === seq);
    if (!s) return json(res, 404, { error: 'No such sheet.' });
    // leftOut: answered as the server does since prices and contact names are left out
    // there (the sentence as the text's last line, and as leftOut); else as an older server.
    if (d.leftOut) {
      return json(res, 200, { notice: 'stand-in', sheet: { seq, page: s.page, number: s.number, title: s.title }, read: true,
        text: (d.records[seq] || '') + '\n\n' + LEFT_OUT, verbatim: false, cut: false, leftOut: LEFT_OUT });
    }
    return json(res, 200, { notice: 'stand-in', sheet: { seq, page: s.page, number: s.number, title: s.title }, read: true, text: d.records[seq] || '', verbatim: false, cut: false });
  }
  return json(res, 200, { document: m });
}

let APP = '', BUCKET = '';
function documentDownload(req, res, q) {
  if (req.headers.authorization !== 'Bearer ' + TOKEN) return json(res, 401, { error: 'You are signed out.' });
  const v = S.vault.get(String(q.get('id')));
  if (!v) return json(res, 404, { error: 'No such document.' });
  const inline = Boolean(q.get('inline')) && INLINE_SAFE.has(v.contentType);
  const base = v.sameOrigin ? APP : BUCKET;
  return json(res, 200, { url: base + '/b/' + encodeURIComponent(q.get('id')) + '?X-Amz-Signature=stand-in&inline=' + (inline ? 1 : 0),
    filename: v.name, contentType: v.contentType, inline, expiresIn: 300 });
}
function bucket(req, res, u, q) {
  S.bucketLog.push({ url: req.url, auth: req.headers.authorization || '', cookie: req.headers.cookie || '', origin: req.headers.origin || '' });
  if (u.pathname === '/nav.html') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('<!doctype html><script>addEventListener("message",e=>{fetch("/log?m="+encodeURIComponent(JSON.stringify(e.data&&e.data.t||"x")))});</script>navigated');
  }
  if (u.pathname === '/log') { S.navLog.push(q.get('m')); res.writeHead(204); return res.end(); }
  const id = decodeURIComponent(u.pathname.replace(/^\/b\//, ''));
  const v = S.vault.get(id);
  if (!v) { res.writeHead(404); return res.end(); }
  const h = { 'Content-Type': v.contentType, 'Content-Disposition': (q.get('inline') === '1' ? 'inline' : 'attachment') + '; filename="x"' };
  if (S.cors) h['Access-Control-Allow-Origin'] = APP;
  if (v.lie) {
    h['Content-Length'] = String(40 * 1024 * 1024);
    res.writeHead(200, h);
    let sent = 0;
    const iv = setInterval(() => { if (sent > 40 * 1024 * 1024) return; res.write(Buffer.alloc(65536, 32)); sent += 65536; S.sent.set(id, sent); }, 30);
    res.on('close', () => clearInterval(iv));
    return;
  }
  if (v.chunked) {
    res.writeHead(200, h);
    let at = 0;
    const step = () => {
      if (at >= v.bytes.length) return res.end();
      const n = Math.min(256 * 1024, v.bytes.length - at);
      res.write(v.bytes.subarray(at, at + n), () => { at += n; S.sent.set(id, at); setImmediate(step); });
    };
    res.on('close', () => { at = Infinity; });
    return step();
  }
  h['Content-Length'] = String(v.bytes.length);
  res.writeHead(200, h);
  res.end(v.bytes);
}

const CONSOLE_VARS = ':root{color-scheme:light;--bg:#ffffff;--surface:#ffffff;--surface2:#eff2f7;--card:#ffffff;--border:#e1e6ec;' +
  '--text:#14171c;--muted:#5b6572;--green:#16a34a;--red:#dc2626;--accent:#15803d;--blue:#15803d}';
const DARK_VARS = ':root{--bg:#0a0a0f;--surface:#111118;--surface2:#1a1a26;--border:#2a2a3a;--green:#22c55e;--red:#ef4444;' +
  '--blue:#60a5fa;--text:#e0e0e0;--muted:#666;--accent:#8b5cf6;--card:#14141c}';
function harnessPage(kind) {
  const dark = kind === 'division';
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>stand-in</title><style>' + (dark ? DARK_VARS : CONSOLE_VARS) +
    'body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,sans-serif}' +
    (dark ? '.wide{width:510px;padding:12px;box-sizing:border-box}.wide div{height:120px;margin:8px 0;background:var(--surface2)}' +
      '#mathis-panel{position:fixed;right:8px;left:8px;bottom:74px;height:420px;z-index:10071;background:var(--card);border:1px solid var(--border);' +
      'border-radius:12px;padding:10px;overflow:auto}'
      : '#chat{max-width:760px;margin:0 auto;padding:20px}#log{display:flex;flex-direction:column;gap:12px}.spacer{height:1600px}') +
    '</style></head><body>' +
    (dark
      ? '<div class="wide"><h1>Stand-in job page</h1><div></div><div></div><div></div><div></div><div></div><div></div><div></div><div></div></div>' +
        '<div id="mathis-panel" class="mathis-embed-not"><div id="log"></div><button id="go" type="button">Preview</button></div>'
      : '<div id="chat"><div id="drawer" data-open="1">Library drawer (stand-in)</div><div id="log"></div><button id="go" type="button">Preview</button>' +
        '<div class="spacer"></div></div><div id="already" inert>already inert</div>') +
    '<script src="/harness-host.js"></script><script src="/mathis-preview.js"></script></body></html>';
}
/* The widget's one way of writing a file's size and kind (mathis.js
   fileSizeWords, fileKindWords), lifted out of its source by brace count and
   handed to the reader as the widget's previewHost hands it (L3). */
const WIDGET_WORDS_MISSING = [];
function liftWidgetFn(name) {
  const s = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  const at = s.indexOf('function ' + name + '(');
  // Missing (an older mathis.js): no words at all, and a failed check in main().
  if (at < 0) { WIDGET_WORDS_MISSING.push(name); return 'function ' + name + '() { return \'\'; }'; }
  let i = s.indexOf('{', at), depth = 0;
  for (; i < s.length; i++) { if (s[i] === '{') depth++; else if (s[i] === '}' && --depth === 0) break; }
  return s.slice(at, i + 1);
}
const WIDGET_WORDS = liftWidgetFn('fileSizeWords') + '\n' + liftWidgetFn('fileKindWords');
const widgetWords = new Function(WIDGET_WORDS + '\nreturn { size: fileSizeWords, kind: fileKindWords };')(); // eslint-disable-line no-new-func
const HOST_JS = String.raw`(function () {
  'use strict';
  ${WIDGET_WORDS}
  var LIB = '/api/ai/mathis-library';
  function token() { return localStorage.getItem('fct_token') || ''; }
  window.__saved = []; window.__opened = []; window.__notes = []; window.__results = [];
  function request(method, qs, payload, signal) {
    var init = { method: method, headers: { Authorization: 'Bearer ' + token() } };
    if (signal) init.signal = signal;
    var p; try { p = fetch(LIB + (qs || ''), init); } catch (e) { p = Promise.reject(e); }
    return p.then(function (r) { return r.json().catch(function () { return null; }).then(function (j) {
      if (r.ok && j) return j;
      var err = new Error((j && typeof j.error === 'string' && j.error) || (r.status === 401 ? 'You are signed out. Reload the page and sign in again.' : 'The library could not be reached just now. Please try again.'));
      err.status = r.status; throw err;
    }); }, function () {
      var err = new Error('Could not reach the library. Check your connection and try again.');
      err.status = 0; if (signal && signal.aborted) err.aborted = true; throw err;
    });
  }
  function b64(s) { var bin = atob(String(s || '')); var out = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }
  async function libDownload(id, cache) {
    var doc = (cache && cache.doc) || (await request('GET', '?id=' + id)).document;
    var n = doc.partCount, parts = [], fetched = [];
    var before = cache && cache.parts ? Object.keys(cache.parts).map(function (k) { return [Number(k), cache.parts[k].length]; }) : [];
    for (var k = 0; k < n; k++) {
      var b = cache && cache.parts && cache.parts[k];
      if (!b || !b.length) { var pt = await request('GET', '?id=' + id + '&part=' + k); b = b64(pt.data); fetched.push(k); }
      parts.push(b);
    }
    var total = parts.reduce(function (a, x) { return a + x.length; }, 0);
    if (total !== doc.sizeBytes) throw new Error('The download arrived incomplete. Try again.');
    var blob = new Blob(parts, { type: 'application/octet-stream' });
    var h = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    var hex = Array.from(new Uint8Array(h)).map(function (x) { return x.toString(16).padStart(2, '0'); }).join('');
    if (hex !== doc.sha256) throw new Error('The download arrived damaged. Try again.');
    window.__saved.push({ id: id, fetched: fetched, sha: hex, type: blob.type, size: total, cachedBefore: before });
    return doc;
  }
  function vaultUrl(link, inline, signal) {
    var u = '/api/document-download?division=' + encodeURIComponent(link.division) + '&id=' + encodeURIComponent(link.id) +
      (link.poId ? '&poId=' + encodeURIComponent(link.poId) : '') + (inline ? '&inline=1' : '');
    return fetch(u, { headers: { Authorization: 'Bearer ' + token() }, signal: signal }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (j) {
        if (r.ok && j && typeof j.url === 'string') return j;
        throw new Error((j && j.error) || 'The file could not be opened just now. Please try again.');
      });
    });
  }
  function openVault(link, name, line, btn, opts) {
    var download = Boolean(opts && opts.download);
    window.__opened.push({ id: link.id, poId: link.poId || null, download: download });
    var tab = null; try { tab = window.open('', '_blank'); } catch (e) { tab = null; }
    if (tab) { try { tab.opener = null; } catch (e) {} }
    vaultUrl(link, !download).then(function (j) { if (tab) tab.location.href = j.url; }, function (e) { if (tab) tab.close(); line.textContent = e.message; line.hidden = false; });
  }
  function planSheets(id) { return request('GET', '?id=' + id + '&sheets=1').then(function (j) { return j.sheets; }); }
  function planSheetRecord(id, seq) { return request('GET', '?id=' + id + '&sheet=' + seq); }
  function planSheetPreview(id, seq) {
    return fetch(LIB + '?id=' + id + '&sheet=' + seq + '&preview=1', { headers: { Authorization: 'Bearer ' + token() } }).then(function (r) {
      if (r.status === 404) return null;
      if (!r.ok || String(r.headers.get('Content-Type')).indexOf('image/jpeg') !== 0) throw new Error('The picture could not be fetched just now.');
      return r.blob().then(function (b) { return new Blob([b], { type: 'image/jpeg' }); });
    });
  }
  window.makeHost = function (o) {
    return Object.assign({ request: request, b64: b64, libDownload: libDownload, vaultUrl: vaultUrl, openVault: openVault,
      planSheets: planSheets, planSheetRecord: planSheetRecord, planSheetPreview: planSheetPreview, z: 10075,
      sizeWords: fileSizeWords, kindWords: fileKindWords,
      embedded: !document.getElementById('mathis-panel'), note: function (k, v) { window.__notes.push([k, v]); } }, o || {});
  };
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') { var d = document.getElementById('drawer'); if (d) d.dataset.open = '0'; } });
  document.getElementById('go').addEventListener('click', function (ev) {
    if (!window.MathisPreview) { window.__results.push({ error: 'no MathisPreview' }); return; }
    var spec = Object.assign({}, window.__spec, { opener: ev.currentTarget });
    window.MathisPreview.open(spec, window.makeHost(window.__hostOpts)).then(function (r) { window.__results.push(r); }, function (e) { window.__results.push({ error: e.message }); });
  });
})();`;

function startStub() {
  const app = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const q = u.searchParams;
    S.log.push({ path: u.pathname, url: req.url, auth: req.headers.authorization || '' });
    if (u.pathname === '/harness.html') return serveStatic(res, '/harness.html', harnessPage('console'));
    if (u.pathname === '/division.html') return serveStatic(res, '/division.html', harnessPage('division'));
    if (u.pathname === '/harness-host.js') return serveStatic(res, '/harness-host.js', HOST_JS);
    if (u.pathname === '/mathis-preview.js') {
      let body;
      try { body = src('mathis-preview.js'); } catch (e) { res.writeHead(404); return res.end(); }
      return serveStatic(res, '/mathis-preview.js', body);
    }
    if (u.pathname.startsWith(VENDOR)) {
      if (S.vendorHang && /pdfjs\.mjs$/.test(u.pathname)) return;      // never answers
      const f = path.join(ROOT, u.pathname);
      if (!f.startsWith(path.join(ROOT, 'vendor')) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
      return serveStatic(res, u.pathname, fs.readFileSync(f));
    }
    if (u.pathname === '/vendor/pdf-lib.min.js') return serveStatic(res, u.pathname, src('vendor/pdf-lib.min.js'));
    if (u.pathname === '/api/ai/mathis-library') return libraryApi(req, res, q);
    if (u.pathname === '/api/document-download') return documentDownload(req, res, q);
    if (u.pathname.startsWith('/b/')) return bucket(req, res, u, q);       // a same-origin "signed" address (S11)
    if (u.pathname === '/blank.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<!doctype html><title>blank</title>'); }
    res.writeHead(404); res.end();
  });
  const store = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    bucket(req, res, u, u.searchParams);
  });
  return new Promise(r => app.listen(0, '127.0.0.1', () => store.listen(0, '127.0.0.1', () => {
    APP = 'http://127.0.0.1:' + app.address().port;
    BUCKET = 'http://localhost:' + store.address().port;
    r({ app, store });
  })));
}

// ── In every page: what the checks read ─────────────────────────────────────
/* Runs before any of the page's own scripts. In the app's page it records
 * every object URL made or revoked and the type of every Blob, every message
 * sent or received over a MessagePort, every frame added (its sandbox, src,
 * and how many documents it loaded) and every srcdoc set. Into each renderer
 * frame's srcdoc it puts, first, a hook that keeps the port the frame
 * receives (so a check can forge messages from inside) and, for the compat
 * check, deletes the built-ins older browsers lack. It is turned into text:
 * it shares nothing with this file. */
function initFn(o) {
  /* Runs inside each renderer frame, put first in its srcdoc (ahead of the frame's CSP and its
   * module). Init scripts can run late in a sandboxed frame that has a process of its own. */
  function frameHook(c) {
    const d = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
    Object.defineProperty(MessagePort.prototype, 'onmessage', {
      configurable: true, enumerable: true, get() { return d.get.call(this); },
      set(f) { window.__port = this; d.set.call(this, f); },
    });
    if (c.compat) {
      const IP = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
      for (const k of ['map', 'filter', 'take', 'drop', 'flatMap', 'reduce', 'toArray', 'forEach', 'some', 'every', 'find']) delete IP[k];
      delete globalThis.Iterator;
      delete Set.prototype.intersection;
      delete ArrayBuffer.prototype.transferToFixedLength;
      delete URL.parse;
      delete Array.prototype.toSpliced;
      window.__compat = true;
    }
  }
  if (location.origin !== o.app) return;
  if (o.viewer != null) Object.defineProperty(Navigator.prototype, 'pdfViewerEnabled', { get: () => o.viewer, configurable: true });
  if (o.touchPoints != null) Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => o.touchPoints, configurable: true });
  if (o.saveData) Object.defineProperty(Navigator.prototype, 'connection', { get: () => ({ saveData: true }), configurable: true });
  window.__urls = []; window.__revoked = []; window.__blobs = []; window.__sent = []; window.__got = []; window.__frames = [];
  const tok = o.token;
  function hasTok(b) {
    if (!(b instanceof ArrayBuffer) || b.byteLength < tok.length) return false;
    const s = new TextDecoder('latin1').decode(new Uint8Array(b));
    return s.indexOf(tok) >= 0;
  }
  function summ(m) {
    const out = { t: m && typeof m === 'object' ? m.t : typeof m, at: Math.round(performance.now()) };
    if (!m || typeof m !== 'object') return out;
    for (const k of ['begin', 'end', 'page', 'job', 'size', 'whole', 'code', 'w', 'h', 'pages', 'cut', 'partBytes']) if (k in m) out[k] = m[k];
    const data = m.data || m.first;
    if (data instanceof ArrayBuffer) {
      const b = new Uint8Array(data);
      out.len = b.length;
      out.head = Array.from(b.subarray(0, 5));
      out.tok = hasTok(data);
    }
    try { out.str = JSON.stringify(m, (k, v) => (v instanceof ArrayBuffer ? '[bytes]' : v)).indexOf(tok) >= 0; } catch (e) { out.str = false; }
    return out;
  }
  const cou = URL.createObjectURL, rou = URL.revokeObjectURL;
  URL.createObjectURL = function (b) {
    const u = cou.call(URL, b);
    window.__urls.push({ u, type: b && b.type, size: b && b.size });
    return u;
  };
  URL.revokeObjectURL = function (u) { window.__revoked.push(u); return rou.call(URL, u); };
  // How much of any response body the page itself read, and how often it stopped reading.
  window.__read = 0; window.__cancels = 0;
  const rd = ReadableStreamDefaultReader.prototype.read;
  ReadableStreamDefaultReader.prototype.read = function () {
    return rd.call(this).then(r => { if (r && r.value && r.value.byteLength) window.__read += r.value.byteLength; return r; });
  };
  const rc = ReadableStreamDefaultReader.prototype.cancel;
  ReadableStreamDefaultReader.prototype.cancel = function (x) { window.__cancels++; return rc.call(this, x); };
  const sc = ReadableStream.prototype.cancel;
  ReadableStream.prototype.cancel = function (x) { window.__cancels++; return sc.call(this, x); };
  window.__srcdocs = [];
  const sd = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc');
  Object.defineProperty(HTMLIFrameElement.prototype, 'srcdoc', {
    configurable: true, enumerable: true, get() { return sd.get.call(this); },
    set(v) {
      v = String(v);
      window.__srcdocs.push({ tok: v.indexOf(tok) >= 0, len: v.length });
      sd.set.call(this, v.replace('<head>', '<head><script>(' + frameHook.toString() + ')(' + JSON.stringify({ compat: Boolean(o.compat) }) + ');</' + 'script>'));
    },
  });
  const B = window.Blob;
  window.Blob = new Proxy(B, { construct(t, args, nt) { const b = Reflect.construct(t, args, nt); window.__blobs.push(b.type); return b; } });
  const pm = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (m) {
    try { window.__sent.push(summ(m)); } catch (e) { /* recorded what it could */ }
    return pm.apply(this, arguments);
  };
  const d = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
  Object.defineProperty(MessagePort.prototype, 'onmessage', {
    configurable: true, enumerable: true, get() { return d.get.call(this); },
    set(f) {
      d.set.call(this, typeof f === 'function' ? function (ev) { try { window.__got.push(summ(ev.data)); } catch (e) { /* recorded */ } return f.call(this, ev); } : f);
    },
  });
  new MutationObserver(list => {
    for (const m of list) for (const n of m.addedNodes) {
      const all = n.nodeType === 1 ? (n.tagName === 'IFRAME' ? [n] : Array.from(n.querySelectorAll ? n.querySelectorAll('iframe') : [])) : [];
      for (const f of all) {
        const rec = { cls: f.className, sandbox: f.getAttribute('sandbox'), src: f.getAttribute('src'), srcdoc: f.hasAttribute('srcdoc'), loads: 0 };
        window.__frames.push(rec);
        f.addEventListener('load', () => { rec.loads++; });
      }
    }
  }).observe(document, { childList: true, subtree: true });
}

// ── Checks ──────────────────────────────────────────────────────────────────
let pass = 0, fail = 0;
const failed = [];
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); return true; }
  fail++;
  failed.push(name);
  console.log('  FAIL ' + name + (detail !== undefined ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 400) : ''));
  return false;
}
const ONLY = String(process.env.ONLY || '').split(',').map(s => s.trim()).filter(Boolean);
async function section(name, fn) {
  if (ONLY.length && !ONLY.some(w => name.indexOf(w) >= 0)) return;
  console.log('\n' + name);
  const t0 = Date.now();
  try { await fn(); } catch (e) { ok(false, name + ': ran to the end', (e && e.stack) || String(e)); }
  console.log('  (' + ((Date.now() - t0) / 1000).toFixed(1) + ' s)');
}

const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const IPAD_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15';
const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const PROFILES = {
  desktop: { viewport: { width: 1440, height: 900 }, userAgent: LINUX_UA },
  phone390: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: IPHONE_UA },
  phone412: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true, userAgent: ANDROID_UA },
  phone360: { viewport: { width: 360, height: 780 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: ANDROID_UA },
};
const VECTOR_MS = 1250;        // the first green run (822 ms at 4x CPU) + 50 %
const G4_MS = 2250;            // the first green run (1481 ms at 4x CPU) + 50 %
const PSS_MB = 500;           // the first green run (324 MB) + 50 %
// The 200 dpi G4 sheet on a touch phone, the renderer's PSS once the sheet is drawn (memory
// held then, one reading, not the peak while drawing): 94-140 MB with pdf.js drawing its
// pictures on the page's canvas, 318-394 MB with OffscreenCanvas bitmaps (the code before).
const G4_RENDERER_MB = 200;
function procTree(rootPid) {
  const kids = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = fs.readFileSync('/proc/' + d + '/stat', 'utf8');
      const ppid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(Number(d));
    } catch (e) { /* gone */ }
  }
  const out = [], todo = [rootPid];
  while (todo.length) { const p = todo.pop(); out.push(p); (kids.get(p) || []).forEach(k => todo.push(k)); }
  return out;
}
/** PSS over the browser's processes, from /proc/<pid>/smaps_rollup (the probe's run-b.js method). */
function pss(pids) {
  let total = 0;
  const by = {};
  for (const p of pids) {
    try {
      const cmd = fs.readFileSync('/proc/' + p + '/cmdline', 'utf8');
      const type = (/--type=([a-z-]+)/.exec(cmd) || [0, 'browser'])[1];
      const m = /Pss:\s+(\d+) kB/.exec(fs.readFileSync('/proc/' + p + '/smaps_rollup', 'utf8'));
      const kb = m ? Number(m[1]) : 0;
      by[type] = (by[type] || 0) + kb;
      total += kb;
    } catch (e) { /* gone */ }
  }
  return { totalMB: Math.round(total / 1024), byTypeMB: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, Math.round(v / 1024)])) };
}
function browserPid(tag) {
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try { if (fs.readFileSync('/proc/' + d + '/cmdline', 'utf8').indexOf(tag) >= 0) return Number(d); } catch (e) { /* gone */ }
  }
  return null;
}
const PIC_OK = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/octet-stream'];

let browser = null;
const errors = [];
const consoleLines = [];
const contexts = [];
async function ctxFor(prof, o) {
  o = o || {};
  const ctx = await (o.browser || browser).newContext(Object.assign({}, PROFILES[prof], o.ctx || {}));
  contexts.push(ctx);
  await ctx.addInitScript({ content: '(' + initFn.toString() + ')(' + JSON.stringify(Object.assign({ app: APP, token: TOKEN }, o.init || {})) + ');' });
  return ctx;
}
async function harness(ctx, which) {
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => consoleLines.push(m.text()));
  await page.goto(APP + '/blank.html');
  await page.evaluate(t => localStorage.setItem('fct_token', t), TOKEN);
  await page.goto(APP + '/' + (which || 'harness') + '.html');
  return page;
}
async function loaded(page) {
  const has = await page.evaluate(() => Boolean(window.MathisPreview && window.MathisPreview.api === 1 &&
    typeof window.MathisPreview.open === 'function' && typeof window.MathisPreview.inline === 'function'));
  return ok(has, 'mathis-preview.js loads: window.MathisPreview with api 1, open and inline');
}
/** Opens the reader from the harness's button (a real click: the history entry is the person's). */
async function openVia(page, spec, hostOpts) {
  const n = await page.evaluate(([s, h]) => { window.__spec = s; window.__hostOpts = h; return window.__results.length; }, [spec, hostOpts || null]);
  await page.click('#go');
  await page.waitForFunction(k => window.__results.length > k, n, { timeout: 45000 });
  return page.evaluate(() => window.__results[window.__results.length - 1]);
}
/** Opens the reader without a click (a second reader over the first, or a forged caller). */
async function openEval(page, spec) {
  return page.evaluate(s => window.MathisPreview.open(Object.assign({ opener: document.getElementById('go') }, s), window.makeHost(window.__hostOpts)), spec);
}
async function drawn(page, k, timeout) {
  await page.waitForFunction(k => {
    const i = document.querySelector('.mpv-page[data-page="' + k + '"] img');
    return Boolean(i && i.complete && i.naturalWidth > 0);
  }, k, { timeout: timeout || 30000 });
}
const ind = page => page.evaluate(() => { const e = document.querySelector('.mpv-ind span'); return e ? e.textContent : null; });
const sub = page => page.evaluate(() => { const e = document.querySelector('.mpv-sub'); return e ? e.textContent : null; });
const bodyText = page => page.evaluate(() => { const b = document.querySelector('.mpv-body'); return b ? b.innerText : ''; });
const readerOpen = page => page.evaluate(() => Boolean(document.querySelector('.mpv-root')));
/** The share of a drawn picture's pixels that are dark. */
async function darkFrac(page, sel) {
  return page.evaluate(sel => {
    const i = document.querySelector(sel);
    if (!i || !i.naturalWidth) return -1;
    const c = document.createElement('canvas');
    c.width = i.naturalWidth; c.height = i.naturalHeight;
    const x = c.getContext('2d');
    x.drawImage(i, 0, 0);
    const d = x.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let p = 0; p < d.length; p += 4) if (d[p] + d[p + 1] + d[p + 2] < 384) n++;
    c.width = 0;
    return n / (d.length / 4);
  }, sel);
}
/** A caption row's layout (L2): its name-and-size line and its buttons. */
function capLayout(page, sel) {
  return page.evaluate(sel => {
    const row = document.querySelector(sel);
    if (!row) return null;
    const w = row.querySelector('.mpv-in-what').getBoundingClientRect(), r = row.getBoundingClientRect();
    const bs = Array.from(row.querySelectorAll('button')).filter(b => !b.hidden && b.getClientRects().length).map(b => {
      const x = b.getBoundingClientRect();
      return { t: b.textContent, top: Math.round(x.top), bottom: Math.round(x.bottom), h: Math.round(x.height), left: Math.round(x.left), right: Math.round(x.right) };
    });
    return { rowW: Math.round(r.width), rowL: Math.round(r.left), rowR: Math.round(r.right), whatTop: Math.round(w.top), whatBottom: Math.round(w.bottom), what: row.querySelector('.mpv-in-what').textContent, bs };
  }, sel);
}
/** Where the first table sits in the reader's text column (L4): the column's content box and the table's own box. */
function tablePlace(page) {
  return page.evaluate(() => {
    const col = document.querySelector('.mpv-text'), wrap = document.querySelector('.mpv-text .mpv-twrap');
    if (!col || !wrap) return null;
    const cs = getComputedStyle(col), c = col.getBoundingClientRect(), w = wrap.getBoundingClientRect();
    const l = c.left + parseFloat(cs.paddingLeft), r = c.right - parseFloat(cs.paddingRight);
    const body = document.querySelector('.mpv-body');
    return { colL: Math.round(l), colR: Math.round(r), l: Math.round(w.left), r: Math.round(w.right), scrollW: wrap.scrollWidth, clientW: wrap.clientWidth,
      overflowX: getComputedStyle(wrap).overflowX, bodySide: body ? body.scrollWidth - body.clientWidth : -1 };
  });
}
async function shot(page, name) {
  if (!process.env.SHOTS) return;
  fs.mkdirSync(process.env.SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(process.env.SHOTS, name + '.png') });
}
async function closeX(page) {
  await page.click('.mpv-root .mpv-x');
  await page.waitForFunction(() => !document.querySelector('.mpv-root'), null, { timeout: 5000 });
}
const libRequests = (pred) => S.log.filter(l => l.path === '/api/ai/mathis-library' && (!pred || pred(new URL(l.url, 'http://x').searchParams)));
const partsAsked = id => libRequests(q => q.get('id') === String(id) && q.has('part')).map(l => Number(new URL(l.url, 'http://x').searchParams.get('part')));
async function rendererFrame(page) { const h = await page.$('iframe.mpv-engine'); return h ? h.contentFrame() : null; }

/** What every section ends with: S5, S6 and S10 over everything the section did, and no page errors. */
async function endChecks(page, tag) {
  const r = await page.evaluate(([tok]) => ({
    urls: (window.__urls || []).map(u => u.type),
    blobs: window.__blobs || [],
    frames: (window.__frames || []).map(f => ({ cls: f.cls, sandbox: f.sandbox, src: f.src, srcdoc: f.srcdoc, loads: f.loads })),
    sentTok: (window.__sent || []).filter(m => m.tok || m.str).length,
    srcdocTok: (window.__srcdocs || []).filter(x => x.tok).length,
    imgTok: Array.from(document.querySelectorAll('img')).filter(i => (i.getAttribute('src') || '').indexOf(tok) >= 0).length,
    pwned: window.__pwned === undefined ? null : window.__pwned,
  }), [TOKEN]);
  ok(r.urls.every(t => PIC_OK.indexOf(t) >= 0), tag + ': S5 every object URL is of a picture or octet-stream', r.urls);
  ok(r.blobs.every(t => PIC_OK.indexOf(t) >= 0), tag + ': S5 every Blob made in the page is typed picture or octet-stream', r.blobs);
  const bad = r.frames.filter(f => !(f.cls === 'mpv-engine' && f.sandbox === 'allow-scripts' && f.srcdoc && !f.src) &&
    !(f.cls === 'mpv-viewer' && f.sandbox === null && /^https?:\/\//.test(f.src || '') && f.src.indexOf(APP) !== 0));
  ok(!bad.length, tag + ': S6 only sandboxed srcdoc engine frames (and a cross-origin viewer frame)', bad);
  ok(r.frames.every(f => f.loads <= 1 || f.cls === 'mpv-viewer'), tag + ': S6 never two documents in one engine frame', r.frames);
  ok(!r.sentTok && !r.imgTok && !r.srcdocTok, tag + ': S10 the token is in no message, srcdoc or picture address', r);
  const urlTok = S.log.concat(S.bucketLog).filter(l => l.url.indexOf(TOKEN) >= 0);
  ok(!urlTok.length, tag + ': S10 the token is in no request URL', urlTok.map(l => l.url));
  ok(r.pwned === null, tag + ': nothing from a file ran in the page (__pwned unset)', r.pwned);
}

// ── Samples ─────────────────────────────────────────────────────────────────
const enc = s => Buffer.from(s, 'utf8');
function chunksFor(pages, word) {
  const out = [];
  for (let p = 1; p <= pages; p++) out.push({ page: p, text: (word || 'Made-up line') + ' 1 of page ' + p + ' for the preview test.\nAnother made-up line on page ' + p + '.' });
  return out;
}
async function browserSamples(page) {
  return page.evaluate(async () => {
    async function canvasBytes(w, h, type, q, draw) {
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const x = c.getContext('2d');
      draw(x, w, h);
      const b = await new Promise(r => c.toBlob(r, type, q));
      c.width = 0; c.height = 0;
      const u = new Uint8Array(await b.arrayBuffer());
      let s = '';
      for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode.apply(null, u.subarray(i, i + 32768));
      return btoa(s);
    }
    const photo = (x, w, h) => {
      const g = x.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, '#1e3a5f'); g.addColorStop(1, '#f59e0b');
      x.fillStyle = g; x.fillRect(0, 0, w, h);
      x.fillStyle = '#111'; x.fillRect(w * 0.1, h * 0.6, w * 0.8, h * 0.1);
    };
    const sheet = label => (x, w, h) => {
      x.fillStyle = '#fff'; x.fillRect(0, 0, w, h);
      x.strokeStyle = '#000'; x.lineWidth = 3;
      for (let i = 0; i < 12; i++) x.strokeRect(40 + i * 20, 40 + i * 14, w - 80 - i * 40, h - 80 - i * 28);
      x.fillStyle = '#000'; x.font = 'bold 48px sans-serif'; x.fillText(label, 80, 120);
    };
    const scan = (x, w, h) => {
      x.fillStyle = '#fff'; x.fillRect(0, 0, w, h);
      x.strokeStyle = '#222'; x.lineWidth = 6;
      for (let i = 0; i < 40; i++) { x.beginPath(); x.moveTo(300 + i * 250, 300); x.lineTo(300 + i * 250, h - 300); x.stroke(); }
      x.fillStyle = '#000'; x.font = 'bold 220px sans-serif'; x.fillText('STAND-IN SCAN', 600, 800);
    };
    return {
      jpeg: await canvasBytes(640, 480, 'image/jpeg', 0.9, photo),
      webp: await canvasBytes(400, 300, 'image/webp', 0.9, photo),
      sheetA: await canvasBytes(1200, 800, 'image/jpeg', 0.85, sheet('A-101 Stand-in floor plan')),
      sheetB: await canvasBytes(1200, 800, 'image/jpeg', 0.85, sheet('E-301 Stand-in lighting')),
      scan300: await canvasBytes(10800, 7200, 'image/jpeg', 0.6, scan),
    };
  });
}
async function pagePdf(ctx) {
  const p = await ctx.newPage();
  await p.setContent('<!doctype html><html><body style="font-family:serif;margin:40px">' +
    '<h1 style="font-size:64px;margin:0 0 20px">Stand-in Heading</h1>' +
    '<p style="font-size:28px;line-height:1.4">' + 'Made-up words in an embedded font for the preview test. '.repeat(12) + '</p>' +
    '<p style="font-size:28px;font-family:monospace">0123456789 ABCDEFGHIJ klmnopqrst</p></body></html>');
  const pdf = await p.pdf({ format: 'Letter', printBackground: true });
  await p.close();
  return Buffer.from(pdf);
}
/* Six columns of made-up quantities: wider than a 360 px phone, every word in it whole. */
const CSV6 = ['Item,Description,Unit,Quantity,Unit price,Amount', '1,Fine grading,SY,10000,2.00,20000.00',
  '2,Geotextile fabric,SY,10000,1.50,15000.00', '3,Aggregate base course,TON,3000,30.00,90000.00',
  '4,Prime coat,GAL,1200,4.00,4800.00', '5,Asphalt binder course,TON,1500,80.00,120000.00'].join('\r\n') + '\r\n';
function csv600() {
  const rows = ['Item,Note,Amount'];
  for (let i = 1; i < 600; i++) {
    if (i === 3) rows.push('"Stand-in, with a comma","line one\nline two",1200.50');
    else if (i === 4) rows.push('"<img src=x onerror=window.__pwned=1>","<b>bold</b>",7');
    else rows.push('Stand-in item ' + i + ',plain,' + (i * 3));
  }
  return enc(rows.join('\r\n') + '\r\n');
}
function cp1252() {
  // "Temp 72°F, ½ inch, café" in Windows-1252: ° B0, ½ BD, é E9.
  return Buffer.concat([enc('Temp 72'), Buffer.from([0xb0]), enc('F, '), Buffer.from([0xbd]), enc(' inch, caf'), Buffer.from([0xe9]), enc('\n')]);
}
function utf16le() { return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Stand-in UTF-16 line, ½ and é.\n', 'utf16le')]); }
function splitEuro() {
  // '€' (E2 82 AC) straddles the 2 MB part boundary.
  const a = Buffer.alloc(PART - 1, 0x61);
  return Buffer.concat([a, enc('\u20ac'), enc('tail after the cut\n'.repeat(20))]);
}

/* A GIF89a made by hand: a screen of sw x sh, a two-colour table, and frames [{ x, y, w, h }]
 * each after a graphic-control extension, every pixel colour 0. Its LZW data is the real
 * thing for frames up to `real` pixels; past that only clear + end (the header is what is
 * checked: a frame that large must never be decoded). */
function lzwZeros(n) {
  const clear = 4, eoi = 5, out = [];
  let buf = 0, len = 0, size = 3, next = 6, run = 1, left = n;
  const emit = c => { buf |= c << len; len += size; while (len >= 8) { out.push(buf & 0xff); buf >>>= 8; len -= 8; } };
  emit(clear);
  while (left > 0) {
    const L = Math.min(run, left);
    emit(L === 1 ? 0 : eoi + L - 1);
    left -= L;
    if (left > 0 && next < 4096) { if (next >= (1 << size) && size < 12) size++; if (L === run) run++; next++; }
  }
  emit(eoi);
  if (len > 0) out.push(buf & 0xff);
  return Buffer.from(out);
}
function makeGif(sw, sh, frames, real) {
  const head = Buffer.alloc(13);
  head.write('GIF89a', 0, 'latin1');
  head.writeUInt16LE(sw, 6); head.writeUInt16LE(sh, 8);
  head[10] = 0x80;                                     // a global table of 2 colours
  const parts = [head, Buffer.from([0x22, 0x88, 0x33, 0xff, 0xff, 0xff])];
  for (const f of frames) {
    parts.push(Buffer.from([0x21, 0xf9, 4, 0, 10, 0, 0, 0]));          // graphic control: 0.1 s
    const d = Buffer.alloc(10);
    d[0] = 0x2c; d.writeUInt16LE(f.x, 1); d.writeUInt16LE(f.y, 3); d.writeUInt16LE(f.w, 5); d.writeUInt16LE(f.h, 7);
    const data = f.w * f.h <= (real || 1e6) ? lzwZeros(f.w * f.h) : Buffer.from([0x2c]);      // clear, end
    parts.push(d, Buffer.from([2]));
    for (let i = 0; i < data.length; i += 255) { const c = data.subarray(i, i + 255); parts.push(Buffer.from([c.length]), c); }
    parts.push(Buffer.from([0]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}
/* A PDF of n Letter pages sharing one small content stream, in a page tree of 1,000 a node. */
function manyPagesPdf(n) {
  const per = 1000, groups = Math.ceil(n / per), first = 5 + groups;
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [' + Array.from({ length: groups }, (_, g) => (5 + g) + ' 0 R').join(' ') + '] /Count ' + n + ' >>'];
  const content = 'BT /F1 18 Tf 72 700 Td (Stand-in page) Tj ET';
  objs.push('<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (let g = 0; g < groups; g++) {
    const kids = [];
    for (let k = 0; k < Math.min(per, n - g * per); k++) kids.push((first + g * per + k) + ' 0 R');
    objs.push('<< /Type /Pages /Parent 2 0 R /Kids [' + kids.join(' ') + '] /Count ' + kids.length + ' >>');
  }
  for (let i = 0; i < n; i++) objs.push('<< /Type /Page /Parent ' + (5 + Math.floor(i / per)) + ' 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 3 0 R >>');
  const out = ['%PDF-1.7\n'];
  let at = out[0].length;
  const offs = objs.map((o, i) => { const t = (i + 1) + ' 0 obj\n' + o + '\nendobj\n'; out.push(t); const here = at; at += t.length; return here; });
  out.push('xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n' + offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + at + '\n%%EOF\n');
  return Buffer.from(out.join(''), 'latin1');
}
/* A CSV of `rows` lines of `cols` columns; the first line its heads. */
function wideCsv(rows, cols) {
  const lines = [];
  for (let r = 0; r < rows; r++) {
    const cells = [];
    for (let c = 0; c < cols; c++) cells.push(r === 0 ? 'Col ' + (c + 1) : String(r * 10 + c));
    lines.push(cells.join(','));
  }
  return enc(lines.join('\r\n') + '\r\n');
}
/* A ticket export over 5 MB, for the job-file cut: every line made up. */
function bigTicketsCsv() {
  const lines = ['Ticket,Material,Tons'];
  let size = 0, i = 0;
  while (size < 6 * 1048576) { const l = 'T-' + (100000 + i) + ',Stand-in base stone,' + (10 + i % 17) + '.25'; lines.push(l); size += l.length + 2; i++; }
  return enc(lines.join('\r\n') + '\r\n');
}
/* The page's longest stall: a 50 ms interval's lateness, reset by mark(). */
const LAG = '(() => { if (window.__lagOn) { window.__lag = 0; return; } window.__lagOn = true; window.__lag = 0; let last = performance.now();' +
  ' setInterval(() => { const n = performance.now(); window.__lag = Math.max(window.__lag, n - last - 50); last = n; }, 50); })()';

// ── The sections ────────────────────────────────────────────────────────────
async function main() {
  let pw;
  try { pw = require('playwright'); } catch (e) { console.log('playwright not installed — skipping'); process.exit(0); }
  const PDFLib = require(path.join(ROOT, 'vendor/pdf-lib.min.js'));
  const tag = '--preview-test=' + process.pid + '-' + Date.now();
  const launch = { headless: true, args: [tag] };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  browser = await pw.chromium.launch(launch);
  const servers = await startStub();

  // Samples.
  const pdfs = await pdfFixtures(PDFLib);
  const mk = await ctxFor('desktop');
  const mkPage = await mk.newPage();
  await mkPage.goto(APP + '/blank.html');
  const bs = await browserSamples(mkPage);
  const fontPdf = await pagePdf(mk);
  await mk.close();
  const JPEG = Buffer.from(bs.jpeg, 'base64'), WEBP = Buffer.from(bs.webp, 'base64');
  const SHEET_A = Buffer.from(bs.sheetA, 'base64'), SHEET_B = Buffer.from(bs.sheetB, 'base64');
  const SCAN300 = Buffer.from(bs.scan300, 'base64');
  const linkPdf = await withLink(PDFLib, fontPdf);
  let scanPdf;
  {
    const doc = await PDFLib.PDFDocument.create();
    const img = await doc.embedJpg(SCAN300);
    doc.addPage([2592, 1728]).drawImage(img, { x: 0, y: 0, width: 2592, height: 1728 });
    scanPdf = Buffer.from(await doc.save());
  }
  // A 36 x 24 in sheet scanned black and white at 200 dpi, CCITT G4: 7200 x 4800, 34.6 MP, under
  // the phone's 40 MP image limit, so it is drawn whole (drawn down), never cut. Mostly white: the
  // renderer's scanned sheet (border, field lines, notes) with a heavy frame and a title bar.
  let g4Big;
  {
    const sh = fxm.scanSheetBits(36, 24, 200);
    const { bits, w, h } = sh;
    const rect = (x0, y0, x1, y1) => { for (let y = y0; y < y1; y++) bits.fill(1, y * w + x0, y * w + x1); };
    rect(0, 0, w, 50); rect(0, h - 50, w, h); rect(0, 0, 50, h); rect(w - 50, 0, w, h);
    rect(Math.round(w * 0.83), h - 700, w - 100, h - 400);
    let black = 0;
    for (let i = 0; i < bits.length; i++) black += bits[i];
    g4Big = fxm.handPdf([
      { dict: '/Type /Catalog /Pages 2 0 R' },
      { dict: '/Type /Pages /Kids [3 0 R] /Count 1' },
      { dict: '/Type /Page /Parent 2 0 R /MediaBox [0 0 2592 1728] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R' },
      { dict: '', stream: Buffer.from('q 2592 0 0 1728 0 0 cm /Im1 Do Q\n', 'latin1') },
      { dict: `/Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns ${w} /Rows ${h} >>`,
        stream: fxm.ccittG4(bits, w, h) },
    ]);
    ok(w * h === 34560000 && black / bits.length < 0.1 && g4Big.indexOf('CCITTFaxDecode') > 0,
      'the 200 dpi G4 sheet is 7200 x 4800 (34.6 MP) and mostly white', { w, h, black: black / bits.length, bytes: g4Big.length });
  }
  let bigText;
  {
    const doc = await PDFLib.PDFDocument.create();
    const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
    doc.addPage([2592, 1728]).drawText('Stand-in 36 x 24 sheet', { x: 100, y: 1500, size: 60, font });
    bigText = Buffer.from(await doc.save());
  }
  let tall14400;
  {
    const doc = await PDFLib.PDFDocument.create();
    const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
    const pg = doc.addPage([612, 14400]);
    for (let y = 14300; y > 0; y -= 400) pg.drawText('Stand-in long page at ' + y, { x: 60, y, size: 24, font });
    tall14400 = Buffer.from(await doc.save());
  }
  ok(!WIDGET_WORDS_MISSING.length, 'mathis.js writes a size and a kind one way (fileSizeWords, fileKindWords), handed to the reader', WIDGET_WORDS_MISSING);
  const G4 = src('scripts/fixtures/preview-g4-standin.pdf');
  ok(G4.length <= 50 * 1024 && G4.subarray(0, 5).toString() === '%PDF-' && G4.indexOf('CCITTFaxDecode') > 0,
    'the committed G4 stand-in is a PDF of at most 50 KB with a CCITT image', G4.length);
  console.log('samples: multi ' + pdfs.multi.length + ' B, scan300 jpeg ' + SCAN300.length + ' B, font pdf ' + fontPdf.length + ' B');

  // The library, as the endpoint reports it.
  addDoc(11, { bytes: pdfs.text3, pages: 3, title: 'Stand-in site report', chunks: chunksFor(3) });
  addDoc(12, { bytes: pdfs.text3, pages: 3, title: 'Stand-in scanned report', chunks: chunksFor(3, 'Scanned line'), ocr: true });
  addDoc(13, { bytes: pdfs.text3, pages: 3, title: 'Stand-in drawing flag', drawing: true });
  addDoc(21, { bytes: pdfs.multi, pages: 3, title: 'Stand-in long submittal', chunks: chunksFor(3) });
  addDoc(22, { bytes: pdfs.bigPic, pages: 2, title: 'Stand-in big picture' });
  addDoc(31, { bytes: G4, pages: 1, title: 'Stand-in copier scan' });
  addDoc(32, { bytes: fontPdf, pages: 1, title: 'Stand-in embedded fonts' });
  addDoc(33, { bytes: linkPdf, pages: 1, title: 'Stand-in fonts and a link' });
  addDoc(34, { bytes: pdfs.vector, pages: 1, title: 'Stand-in vector drawing', drawing: true });
  addDoc(35, { bytes: scanPdf, pages: 1, title: 'Stand-in 300 dpi scan' });
  addDoc(36, { bytes: bigText, pages: 1, title: 'Stand-in 36 x 24 sheet' });
  addDoc(37, { bytes: g4Big, pages: 1, title: 'Stand-in 200 dpi G4 sheet' });
  addDoc(41, { bytes: makePng(300, 200, true), kind: 'image', ext: 'png', contentType: 'image/png', title: 'Stand-in small picture' });
  addDoc(42, { bytes: JPEG, kind: 'image', ext: 'jpg', contentType: 'image/jpeg', title: 'Stand-in photo' });
  addDoc(43, { bytes: WEBP, kind: 'image', ext: 'webp', contentType: 'image/webp', title: 'Stand-in webp' });
  addDoc(44, { bytes: JPEG, kind: 'image', filename: 'stand-in-photo.png', contentType: 'image/png', title: 'Stand-in JPEG named png' });
  addDoc(45, { bytes: headerOnlyPng(20000, 20000), kind: 'image', ext: 'png', contentType: 'image/png', title: 'Stand-in huge header' });
  addDoc(46, { bytes: makePng(5000, 4000, false), kind: 'image', ext: 'png', contentType: 'image/png', title: 'Stand-in 20 MP picture' });
  addDoc(47, { bytes: enc('<svg xmlns="http://www.w3.org/2000/svg" onload="window.__pwned=1;parent.__pwned=1"><rect width="10" height="10"/></svg>'),
    kind: 'image', ext: 'png', contentType: 'image/png', title: 'Stand-in svg named png' });
  addDoc(59, { bytes: enc(CSV6), kind: 'csv', ext: 'csv', contentType: 'text/csv', title: 'Stand-in base course quantities.csv',
    chunks: [{ page: null, text: CSV6 }] });
  const CSV_LONG = ['Item,Description,Unit,Quantity,Unit price,Amount'].concat(Array.from({ length: 14 }, (_, i) =>
    (i + 1) + ',Stand-in item ' + (i + 1) + ',TON,100,1.00,100.00')).join('\n') + '\n';
  addDoc(60, { bytes: enc(CSV_LONG), kind: 'csv', ext: 'csv', contentType: 'text/csv', title: 'Stand-in long quantities.csv',
    chunks: [{ page: null, text: CSV_LONG }] });
  addDoc(51, { bytes: csv600(), kind: 'csv', ext: 'csv', contentType: 'text/csv', title: 'Stand-in tickets', chunks: [{ page: null, text: 'Item,Note,Amount' }] });
  addDoc(52, { bytes: enc('Stand-in notes\n<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>\nline three\n'), kind: 'txt', ext: 'txt',
    contentType: 'text/plain', title: 'Stand-in notes', chunks: [{ page: null, text: 'Stand-in notes, the first lines kept for Mathis.' }] });
  addDoc(53, { bytes: enc('# Stand-in heading\n\n<iframe src="javascript:parent.__pwned=1"></iframe>\n'), kind: 'md', ext: 'md', contentType: 'text/markdown', title: 'Stand-in markdown' });
  addDoc(54, { bytes: cp1252(), kind: 'txt', ext: 'txt', contentType: 'text/plain', title: 'Stand-in 1252' });
  addDoc(55, { bytes: utf16le(), kind: 'txt', ext: 'txt', contentType: 'text/plain', title: 'Stand-in UTF-16' });
  addDoc(56, { bytes: splitEuro(), kind: 'txt', ext: 'txt', contentType: 'text/plain', title: 'Stand-in split euro' });
  addDoc(61, { kind: 'docx', ext: 'docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', title: 'Stand-in scope',
    bytes: enc('PK stand-in'), chunks: [{ page: 1, text: 'Scope part one.' }, { page: 1, text: 'Scope part two.' }, { page: 2, text: 'Scope page two.' }, { page: 3, text: 'Scope page three.' }] });
  addDoc(62, { kind: 'xlsx', ext: 'xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', title: 'Stand-in bid', label: 'sheet',
    bytes: enc('PK stand-in'), chunks: [
      { page: 1, text: 'Sheet: Costs\nItem | Qty | Amount\nStand-in pipe | 4 | 1,200.00' },
      { page: 1, text: 'Sheet: Costs (continued) \u2014 first row: Stand-in valve | 2 | 300.00\nStand-in valve | 2 | 300.00' },
      { page: 2, text: 'Sheet: Crew\nName | Hours\nStand-in crew A | 8' }] });
  addDoc(65, { kind: 'xlsx', ext: 'xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', title: 'Stand-in two sheets', label: 'sheet',
    bytes: enc('PK stand-in'), chunks: [{ page: 1, text: 'Sheet: Small\nArea | Tons\nNorth lot | 120\nSheet: Next\nCrew | Hours\nStand-in crew A | 8' }] });
  addDoc(63, { kind: 'pptx', ext: 'pptx', contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', title: 'Stand-in deck', label: 'slide',
    bytes: enc('PK stand-in'), chunks: [{ page: 1, text: 'Slide one words.' }, { page: 2, text: 'Slide two words.' }] });
  const SEQS = [3, 7, 11, 15, 19, 23];
  const sheets = SEQS.map((seq, i) => ({ seq, page: i + 1, number: ['G-001', 'A-101', 'A-201', 'S-201', 'E-301', 'M-401'][i],
    title: ['Stand-in cover', 'Stand-in floor plan', 'Stand-in elevations', 'Stand-in framing', 'Stand-in lighting', 'Stand-in ducts'][i],
    textOnly: false, reading: { state: 'read', hasRecord: i !== 0, preview: i === 1 || i === 4 } }));
  addDoc(71, { kind: 'plans', title: 'Stand-in plan set', bytes: Buffer.alloc(0), sheets, sheetPics: { 7: SHEET_A, 19: SHEET_B },
    records: { 7: 'Read from A-101: stand-in rooms.', 15: 'Read from S-201: stand-in joists at 16 in.', 19: 'Read from E-301: stand-in fixtures.' } });
  addDoc(72, { kind: 'plans', title: 'Stand-in plan set without pictures', bytes: Buffer.alloc(0),
    sheets: sheets.map(s => Object.assign({}, s, { reading: { state: 'text', hasRecord: false, preview: false } })) });
  // The server says image/jpeg, but the bytes of sheet 2's picture are HTML.
  addDoc(73, { kind: 'plans', title: 'Stand-in plan set with a bad picture', bytes: Buffer.alloc(0), sheets,
    sheetPics: { 7: enc('<html><script>parent.__pwned=1</script></html>'), 19: SHEET_B }, records: {} });
  addDoc(81, { bytes: pdfs.page30, pages: 30, title: 'Stand-in thirty pages' });
  addDoc(82, { bytes: pdfs.tall, pages: 1, title: 'Stand-in tall page' });
  addDoc(83, { bytes: tall14400, pages: 1, title: 'Stand-in very long page' });
  addDoc(91, { bytes: pdfs.htmlNoPdf, title: 'Stand-in html as pdf' });
  addDoc(92, { bytes: pdfs.polyglot, title: 'Stand-in polyglot' });
  addDoc(93, { bytes: pdfs.hostile, pages: 1, title: 'Stand-in hostile pdf' });
  addDoc(94, { bytes: pdfs.htmlNoPdf, title: 'Stand-in failed html', status: 'failed', downloadable: true });
  addDoc(95, { bytes: pdfs.text3, pages: 3, title: 'Stand-in second document', chunks: chunksFor(3) });
  // Job files behind signed addresses.
  addVault('v1', { name: 'stand-in-contract.pdf', contentType: 'application/pdf', bytes: pdfs.text3 });
  addVault('v2', { name: 'stand-in-photo.jpg', contentType: 'image/jpeg', bytes: JPEG });
  addVault('v3', { name: 'stand-in-big.pdf', contentType: 'application/pdf', lie: true });
  addVault('v4', { name: 'stand-in-log.txt', contentType: 'text/plain', chunked: true, bytes: Buffer.alloc(64 * 1024 * 1024, 0x61) });
  addVault('v5', { name: 'stand-in-fake.pdf', contentType: 'application/pdf', bytes: pdfs.htmlNoPdf });
  addVault('v6', { name: 'stand-in-scope.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: enc('PK stand-in') });
  addVault('v7', { name: 'stand-in-same-origin.pdf', contentType: 'application/pdf', bytes: pdfs.text3, sameOrigin: true });
  // The review's cases: a job CSV over the 5 MB text cut, a GIF whose frame outgrows its
  // screen, wide CSVs, a plan set read but never drawn, and a PDF of 5,000 pages.
  const TICKETS = bigTicketsCsv();
  addVault('v8', { name: 'stand-in-haul-tickets.csv', contentType: 'text/csv', bytes: TICKETS });
  const LYING_GIF = makeGif(1, 1, [{ x: 0, y: 0, w: 12000, h: 12000 }]);
  const HONEST_GIF = makeGif(40, 30, [{ x: 0, y: 0, w: 40, h: 30 }, { x: 10, y: 5, w: 20, h: 20 }]);
  addDoc(48, { bytes: LYING_GIF, kind: 'image', ext: 'gif', contentType: 'image/gif', title: 'Stand-in tiny GIF' });
  addDoc(49, { bytes: HONEST_GIF, kind: 'image', ext: 'gif', contentType: 'image/gif', title: 'Stand-in animated GIF' });
  addVault('v9', { name: 'stand-in-site-photo.gif', contentType: 'image/gif', bytes: LYING_GIF });
  addDoc(57, { bytes: wideCsv(3, 20000), kind: 'csv', ext: 'csv', contentType: 'text/csv', title: 'Stand-in wide export' });
  addDoc(58, { bytes: enc(','.repeat(2 * 1048576 - 2) + '\r\n'), kind: 'csv', ext: 'csv', contentType: 'text/csv', title: 'Stand-in comma file' });
  addDoc(64, { kind: 'xlsx', ext: 'xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', title: 'Stand-in wide sheet', label: 'sheet',
    bytes: enc('PK stand-in'), chunks: [{ page: 1, text: 'Sheet: Wide\n' + Array.from({ length: 150 }, (_, c) => 'H' + (c + 1)).join(' | ') + '\n' +
      Array.from({ length: 150 }, (_, c) => String(c)).join(' | ') }] });
  addDoc(74, { kind: 'plans', title: 'Stand-in plan set read before pictures', bytes: Buffer.alloc(0),
    sheets: sheets.map((s, i) => Object.assign({}, s, { reading: { state: i % 2 ? 'read' : 'text', hasRecord: i % 2 === 1, preview: false } })),
    records: { 7: 'Read from A-101: stand-in rooms.', 15: 'Read from S-201: stand-in joists at 16 in.', 23: 'Read from M-401: stand-in ducts.' }, leftOut: true });
  addDoc(84, { bytes: manyPagesPdf(5000), pages: 5000, title: 'Stand-in five thousand pages' });
  const vault = (id, name, size) => ({ from: 'vault', link: { kind: 'vault', division: 'stand_in_division', id }, name, sizeBytes: size });

  // P1 ──────────────────────────────────────────────────────────────────────
  await section('P1 library PDF: opens at the cited page, keys, indicator, zoom, Text, close by ×/Escape/Back, history', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    const L0 = await page.evaluate(() => history.length);
    const res = await openVia(page, { from: 'library', id: 11, title: 'Stand-in site report', kind: 'pdf', page: 2 });
    ok(res && res.ok === true, 'open() resolves { ok: true } once page 2 is ready', res);
    await drawn(page, 2);
    ok(await ind(page) === '2 / 3', 'opens at the cited page: "2 / 3"', await ind(page));
    ok(await page.textContent('.mpv-ind .mpv-sr') === 'Page 2 of 3', 'the indicator says "Page 2 of 3" to a screen reader');
    const a11y = await page.evaluate(() => {
      const r = document.querySelector('.mpv-root');
      const t = document.getElementById(r.getAttribute('aria-labelledby'));
      return { role: r.getAttribute('role'), modal: r.getAttribute('aria-modal'), title: t && t.textContent,
        focus: document.activeElement && document.activeElement.getAttribute('aria-label'), live: document.querySelector('.mpv-ind').getAttribute('aria-live') };
    });
    ok(a11y.role === 'dialog' && a11y.modal === 'true' && a11y.title === 'Stand-in site report' && a11y.focus === 'Close' && a11y.live === 'polite',
      'a modal dialog named by its title, focus on Close, the indicator polite', a11y);
    const st = await page.evaluate(() => ({ len: history.length, st: history.state }));
    ok(st.len === L0 + 1 && st.st && Number.isFinite(st.st.mathisPreview), 'one history entry { mathisPreview } pushed', st);
    ok((await sub(page)).indexOf('PDF \u00b7 ' + widgetWords.size(S.docs.get(11).bytes.length) + ' \u00b7 3 pages \u00b7 from the library') === 0,
      'the sub-line: PDF · size · 3 pages · from the library (the caption row\'s order)', await sub(page));
    for (const [key, want] of [['ArrowRight', '3 / 3'], ['ArrowLeft', '2 / 3'], ['PageDown', '3 / 3'], ['PageUp', '2 / 3']]) {
      await page.keyboard.press(key);
      await page.waitForFunction(w => document.querySelector('.mpv-ind span').textContent === w, want, { timeout: 5000 }).catch(() => {});
      ok(await ind(page) === want, key + ' moves to ' + want, await ind(page));
    }
    await page.click('.mpv-root [aria-label="Next page"]');
    ok(await ind(page) === '3 / 3', '› moves to 3 / 3');
    await drawn(page, 3);
    ok(await page.evaluate(() => document.querySelector('[aria-label="Next page"]').disabled), '› is disabled on the last page');
    await page.click('.mpv-root [aria-label="Previous page"]');
    ok(await ind(page) === '2 / 3', '‹ moves back to 2 / 3');
    // Zoom draws the page again at the new width.
    await drawn(page, 2);
    const z0 = await page.evaluate(() => { const b = document.querySelector('.mpv-page[data-page="2"]'); return { w: b.offsetWidth, n: b.querySelector('img').naturalWidth }; });
    await page.keyboard.press('+');
    await page.waitForFunction(n => { const i = document.querySelector('.mpv-page[data-page="2"] img'); return i && i.complete && i.naturalWidth > n * 1.3; }, z0.n, { timeout: 20000 }).catch(() => {});
    const z1 = await page.evaluate(() => { const b = document.querySelector('.mpv-page[data-page="2"]'); const i = b.querySelector('img'); return { w: b.offsetWidth, n: i ? i.naturalWidth : 0 }; });
    ok(Math.abs(z1.w / z0.w - 1.5) < 0.02 && z1.n > z0.n * 1.3, '+ zooms 1.5x and the page is drawn again wider (not stretched)', { z0, z1 });
    ok(await ind(page) === '2 / 3', 'zooming keeps the page in view', await ind(page));
    await page.click('.mpv-root [aria-label="Zoom out"]');
    await page.waitForFunction(w => document.querySelector('.mpv-page[data-page="2"]').offsetWidth === w, z0.w, { timeout: 5000 }).catch(() => {});
    ok(await page.evaluate(() => document.querySelector('.mpv-page[data-page="2"]').offsetWidth) === z0.w, '− zooms back to fit');
    // Text: the stored text, with the "Text only" line.
    const textBtn = '.mpv-root .mpv-nav button:text-is("Text")';
    ok(await page.isVisible(textBtn), 'Text is offered for a PDF with stored text');
    await page.click(textBtn);
    await page.waitForSelector('.mpv-text', { timeout: 10000 });
    const tv = await page.evaluate(() => ({ h: Array.from(document.querySelectorAll('.mpv-text h3')).map(h => h.textContent),
      t: document.querySelector('.mpv-text').textContent, pagesHidden: document.querySelector('.mpv-pages').hidden,
      btn: Array.from(document.querySelectorAll('.mpv-nav button')).filter(b => !b.hidden).map(b => b.textContent) }));
    await shot(page, 'p1-text');
    ok(tv.h.join(',') === 'Page 1,Page 2,Page 3' && tv.t.indexOf('Made-up line 1 of page 2') >= 0 && tv.pagesHidden, 'Text shows the stored text by page', tv);
    ok((await sub(page)).indexOf('Text only \u2014 layout, pictures and formatting are not shown') >= 0 && (await sub(page)).indexOf('scan') < 0,
      'the "Text only" line, and no scan line for a document that was not a scan', await sub(page));
    ok(tv.btn.indexOf('Pages') >= 0, 'the Text button now reads Pages', tv.btn);
    await page.click('.mpv-root .mpv-nav button:text-is("Pages")');
    ok(await page.evaluate(() => !document.querySelector('.mpv-pages').hidden && !document.querySelector('.mpv-ind').hidden), 'Pages goes back to the pages');
    // Close by ×: the entry goes, focus returns to the button.
    await closeX(page);
    await page.waitForFunction(() => !(history.state && history.state.mathisPreview), null, { timeout: 3000 }).catch(() => {});
    const after = await page.evaluate(() => ({ st: history.state, focus: document.activeElement && document.activeElement.id, url: location.pathname,
      frames: document.querySelectorAll('iframe').length, inert: Array.from(document.body.children).filter(c => c.hasAttribute('inert')).map(c => c.id) }));
    ok(after.st === null && after.url === '/harness.html', '× closes and takes its own history entry back', after);
    ok(after.focus === 'go', 'focus returns to the button that opened it', after.focus);
    ok(after.frames === 0, 'the renderer frame is gone', after.frames);
    ok(after.inert.join(',') === 'already', 'the page behind is given back exactly (only what was inert before stays inert)', after.inert);
    // Escape closes the reader only: the drawer stays open.
    await openVia(page, { from: 'library', id: 11, title: 'Stand-in site report', kind: 'pdf' });
    await drawn(page, 1);
    await page.keyboard.press('Escape');
    ok(!await readerOpen(page), 'Escape closes the reader');
    ok(await page.evaluate(() => document.getElementById('drawer').dataset.open) === '1', 'Escape does not reach the page: the drawer stays open');
    await page.waitForFunction(() => history.state === null, null, { timeout: 3000 }).catch(() => {});
    // Back closes it and stays on the page.
    await openVia(page, { from: 'library', id: 11, title: 'Stand-in site report', kind: 'pdf' });
    await page.goBack();
    await page.waitForFunction(() => !document.querySelector('.mpv-root'), null, { timeout: 5000 }).catch(() => {});
    ok(!await readerOpen(page) && new URL(page.url()).pathname === '/harness.html', 'Back closes the reader and stays on the page', page.url());
    ok(await page.evaluate(() => document.activeElement && document.activeElement.id) === 'go', 'after Back, focus returns to the button');
    // An OCR document: the scan line.
    await openVia(page, { from: 'library', id: 12, title: 'Stand-in scanned report', kind: 'pdf', view: 'text' });
    await page.waitForSelector('.mpv-text', { timeout: 10000 });
    ok((await sub(page)).indexOf('text read from a scan \u2014 figures can be misread') >= 0, 'an OCR document says its text was read from a scan', await sub(page));
    await closeX(page);
    await page.waitForFunction(() => history.state === null, null, { timeout: 3000 }).catch(() => {});
    // N-4: × after the page replaced the reader's entry (executive.html:803's replaceState(null)) goes back nowhere.
    await openVia(page, { from: 'library', id: 11, title: 'Stand-in site report', kind: 'pdf' });
    await page.evaluate(() => { window.__pops = 0; addEventListener('popstate', () => { window.__pops++; }); history.replaceState(null, ''); });
    await closeX(page);
    await page.waitForTimeout(700);
    ok(new URL(page.url()).pathname === '/harness.html' && await page.evaluate(() => window.__pops) === 0,
      '× after the page replaced the entry does not go back a page', { url: page.url(), pops: await page.evaluate(() => window.__pops) });
    await endChecks(page, 'P1');
    // N-4: closed by the page (New conversation's close()): no dead Back press left.
    const p2 = await harness(ctx);
    await openVia(p2, { from: 'library', id: 11, title: 'Stand-in site report', kind: 'pdf' });
    await p2.evaluate(() => window.MathisPreview.close());
    await p2.waitForFunction(() => history.state === null, null, { timeout: 3000 }).catch(() => {});
    await p2.goBack();
    await p2.waitForTimeout(300);
    ok(new URL(p2.url()).pathname === '/blank.html', 'after close() by the page, one Back press leaves the page (no dead entry)', p2.url());
    // N-4: a second reader over the first replaces the entry.
    const p3 = await harness(ctx);
    const L3 = await p3.evaluate(() => history.length);
    await openVia(p3, { from: 'library', id: 11, title: 'Stand-in site report', kind: 'pdf' });
    await drawn(p3, 1);
    const r2 = await openEval(p3, { from: 'library', id: 95, title: 'Stand-in second document', kind: 'pdf' });
    await drawn(p3, 1);
    const h3 = await p3.evaluate(() => ({ len: history.length, st: history.state, roots: document.querySelectorAll('.mpv-root').length,
      title: document.querySelector('.mpv-title').textContent, frames: document.querySelectorAll('iframe.mpv-engine').length }));
    ok(r2 && r2.ok && h3.len === L3 + 1 && h3.st && h3.st.mathisPreview && h3.roots === 1 && h3.title === 'Stand-in second document' && h3.frames === 1,
      'a second reader replaces the first: one entry, one reader, one frame', h3);
    await closeX(p3);
    await p3.waitForFunction(() => history.state === null, null, { timeout: 3000 }).catch(() => {});
    await p3.goBack();
    await p3.waitForTimeout(300);
    ok(new URL(p3.url()).pathname === '/blank.html', 'after closing it, one Back press leaves the page', p3.url());
    await ctx.close();
  });

  // P2 ──────────────────────────────────────────────────────────────────────
  await section('P2 a PDF over four parts: page 1 from parts 0 and last only; Download fetches only the rest', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    const meta = S.docs.get(21).meta;
    ok(meta.partCount >= 4, 'the sample has at least four parts', meta.partCount);
    S.log.length = 0;
    const res = await openVia(page, { from: 'library', id: 21, title: 'Stand-in long submittal', kind: 'pdf' });
    await drawn(page, 1);
    await page.waitForTimeout(600);
    const asked = partsAsked(21);
    ok(res.ok && asked.slice().sort((a, b) => a - b).join(',') === '0,' + (meta.partCount - 1), 'page 1 appears after exactly parts 0 and ' + (meta.partCount - 1), asked);
    ok(asked.length === new Set(asked).size, 'no part is fetched twice', asked);
    const ws = await page.evaluate(() => (window.__got || []).filter(m => m.t === 'want'));
    ok(ws.every(w => w.end - w.begin <= 2 * 1024 * 1024), 'the frame asks part by part', ws);
    await page.click('.mpv-root .mpv-top .mpv-dl');
    await page.waitForFunction(() => window.__saved.length > 0 || /Could not/.test(document.querySelector('.mpv-line').textContent), null, { timeout: 30000 });
    const saved = await page.evaluate(() => window.__saved[0]);
    const missing = [];
    for (let k = 0; k < meta.partCount; k++) if (asked.indexOf(k) < 0) missing.push(k);
    ok(saved && saved.fetched.join(',') === missing.join(','), 'Download after the preview fetches only the missing parts ' + missing.join(','), saved);
    ok(saved && saved.sha === meta.sha256 && saved.size === meta.sizeBytes && saved.type === 'application/octet-stream',
      'Download saves the exact bytes (SHA-256 checked) as octet-stream', saved);
    const before = (saved && saved.cachedBefore) || [];
    const lastLen = meta.sizeBytes - PART * (meta.partCount - 1);
    ok(before.length === 2 && before.some(([k, n]) => k === 0 && n === PART) && before.some(([k, n]) => k === meta.partCount - 1 && n === lastLen),
      'the parts the preview kept were whole when Download read them (never handed to the frame)', before);
    await closeX(page);
    // A picture over parts 1-3: pdf.js asks for one 6 MB range; it is fetched part by part and put back together.
    const m22 = S.docs.get(22).meta;
    S.log.length = 0;
    const g0 = await page.evaluate(() => window.__got.length);
    await openVia(page, { from: 'library', id: 22, title: 'Stand-in big picture', kind: 'pdf' });
    await drawn(page, 1);
    await page.keyboard.press('PageDown');
    await drawn(page, 2, 30000).catch(() => {});
    const g22 = await page.evaluate(g0 => ({ wants: window.__got.slice(g0).filter(m => m.t === 'want').map(m => [m.begin, m.end]),
      ok: Boolean(document.querySelector('.mpv-page[data-page="2"] img')) }), g0);
    const asked22 = partsAsked(22).sort((a, b) => a - b);
    ok(m22.partCount === 5 && g22.ok && asked22.join(',') === '0,1,2,3,4' && g22.wants.every(([b, e]) => e - b <= PART),
      'a page whose picture runs over parts 1-3 is drawn: each part asked for once, at most one part per request', { parts: m22.partCount, asked22, g22 });
    const blue = await page.evaluate(() => {
      const i = document.querySelector('.mpv-page[data-page="2"] img');
      const c = document.createElement('canvas'); c.width = i.naturalWidth; c.height = i.naturalHeight;
      const x = c.getContext('2d'); x.drawImage(i, 0, 0);
      const d = x.getImageData(Math.round(c.width * 0.3), Math.round(c.height * 0.55), 1, 1).data;
      return [d[0], d[1], d[2]];
    });
    ok(blue[2] > 110 && blue[2] > blue[0] + 40, 'the picture is there (its blue noise, not a blank page)', blue);
    await closeX(page);
    await endChecks(page, 'P2');
    await ctx.close();
  });

  // P3 ──────────────────────────────────────────────────────────────────────
  await section('P3 a CCITT G4 scan draws (decoders from the vendor folder, under the frame CSP)', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    S.log.length = 0;
    consoleLines.length = 0;
    await openVia(page, { from: 'library', id: 31, title: 'Stand-in copier scan', kind: 'pdf' });
    await drawn(page, 1, 45000);
    const dark = await darkFrac(page, '.mpv-page[data-page="1"] img');
    ok(dark > 0.01, 'the G4 page has more than 1 % dark pixels', dark);
    ok(S.log.some(l => l.path === VENDOR + 'pdfjs-decoders.mjs'), 'the decoders came from the vendor folder', S.log.map(l => l.path).filter(p => p.startsWith(VENDOR)));
    ok(!consoleLines.some(l => /Content Security Policy|No image decoder/i.test(l)), 'no CSP refusal and no missing decoder', consoleLines.filter(l => /Content Security|decoder/i.test(l)));
    await endChecks(page, 'P3');
    await ctx.close();
  });

  await section('P3b a PDF with embedded subset fonts (Chromium page.pdf()) draws its text under the frame CSP', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    consoleLines.length = 0;
    await openVia(page, { from: 'library', id: 32, title: 'Stand-in embedded fonts', kind: 'pdf' });
    await drawn(page, 1);
    const dark = await darkFrac(page, '.mpv-page[data-page="1"] img');
    ok(dark > 0.004, 'the text drawn in its embedded fonts shows dark pixels', dark);
    ok(!consoleLines.some(l => /Content Security Policy/i.test(l)), 'no CSP refusal while drawing fonts', consoleLines.filter(l => /Content Security/i.test(l)));
    await endChecks(page, 'P3b');
    await ctx.close();
  });

  await section('P3c older browsers: without Iterator helpers, Set#intersection, transferToFixedLength, URL.parse, toSpliced', async () => {
    const ctx = await ctxFor('desktop', { init: { compat: true } });
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    await openVia(page, { from: 'library', id: 33, title: 'Stand-in fonts and a link', kind: 'pdf' });
    await drawn(page, 1);
    const dark = await darkFrac(page, '.mpv-page[data-page="1"] img');
    ok(dark > 0.004, 'the embedded-font PDF with a link annotation still draws its text', dark);
    const fr = await rendererFrame(page);
    const inFrame = fr ? await fr.evaluate(() => ({
      compat: window.__compat === true,
      poly: ['transferToFixedLength'].map(k => String(ArrayBuffer.prototype[k])).concat([String(URL.parse), String(Set.prototype.intersection),
        String(Array.prototype.toSpliced), String(globalThis.Iterator)]).every(s => s.indexOf('[native code]') < 0),
    })) : null;
    ok(inFrame && inFrame.compat && inFrame.poly, 'inside the frame the built-ins were gone and the polyfills stood in', inFrame);
    await endChecks(page, 'P3c');
    await ctx.close();
  });

  // P3d ─────────────────────────────────────────────────────────────────────
  await section('P3d big pages on a 412 x 915 touch phone at 4x CPU: no inline drawing, vector in time, a 300 dpi scan cut with its line, a 200 dpi G4 sheet whole', async () => {
    // The renderer frame in the page's own process (as on a phone, which does not give a sandboxed
    // frame a process of its own), so the 4x slowdown covers the drawing too.
    const tag2 = tag + '-inproc';
    const inproc = await pw.chromium.launch(Object.assign({}, launch, { args: [tag2, '--disable-features=IsolateSandboxedIframes'] }));
    const ctx = await ctxFor('phone412', { browser: inproc });
    const page = await harness(ctx);
    if (!await loaded(page)) { await inproc.close(); return; }
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    S.log.length = 0;
    await page.evaluate(() => {
      for (const id of [34, 35]) {
        const b = document.createElement('div');
        b.id = 'in' + id;
        document.getElementById('log').appendChild(b);
        window.MathisPreview.inline({ from: 'library', id, kind: 'pdf', title: 'Stand-in ' + id }, b, window.makeHost());
      }
    });
    await page.waitForFunction(() => /1 page/.test(document.querySelector('#in35 .mpv-in-what').textContent), null, { timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(500);
    const inl = await page.evaluate(() => ({ a: document.querySelector('#in34 .mpv-in-what').textContent, b: document.querySelector('#in35 .mpv-in-what').textContent,
      pics: document.querySelectorAll('.mpv-in-pic').length, frames: window.__frames.length }));
    ok(/Drawing/.test(inl.a) && !partsAsked(34).length, 'a document flagged as a drawing gets a caption row, and nothing is fetched', { inl, parts: partsAsked(34) });
    ok(/1 page/.test(inl.b) && !partsAsked(35).length && inl.pics === 0 && inl.frames === 0,
      'on a touch screen no PDF page is drawn inline, a big scan neither: a caption row, no part fetched, no frame made (desktop: P9)', { inl, parts: partsAsked(35) });
    // The reader: a 36 x 24 in vector page with about 100,000 path operations.
    let t0 = Date.now();
    await openVia(page, { from: 'library', id: 34, title: 'Stand-in vector drawing', kind: 'pdf' });
    await drawn(page, 1, 120000);
    const tVector = Date.now() - t0;
    console.log('    vector page drawn in ' + tVector + ' ms at 4x CPU');
    ok(tVector < VECTOR_MS, 'the vector page shows within ' + VECTOR_MS + ' ms (first green run + 50 %)', tVector);
    ok(await darkFrac(page, '.mpv-page[data-page="1"] img') > 0.01, 'its lines are drawn');
    await closeX(page);
    // A 36 x 24 in 300 dpi grey scan: 77.8 MP, over the phone's image limit.
    t0 = Date.now();
    await openVia(page, { from: 'library', id: 35, title: 'Stand-in 300 dpi scan', kind: 'pdf' });
    await drawn(page, 1, 120000);
    console.log('    300 dpi scan drawn in ' + (Date.now() - t0) + ' ms at 4x CPU');
    ok((await sub(page)).indexOf('Part of this page is too large to draw on this device \u2014 Download to see it all') >= 0,
      'the 300 dpi scan shows with the "too large" line', await sub(page));
    const targets = (await (await inproc.newBrowserCDPSession()).send('Target.getTargets')).targetInfos.map(t => t.type);
    ok(targets.indexOf('iframe') < 0, 'the frame ran in the page\'s process, under the 4x slowdown', targets);
    const mem = pss(procTree(browserPid(tag2)));
    console.log('    PSS ' + JSON.stringify(mem));
    ok(mem.totalMB < PSS_MB, 'the browser stays under ' + PSS_MB + ' MB PSS while showing it', mem);
    await closeX(page);
    // A 36 x 24 in sheet scanned black and white at 200 dpi, CCITT G4: 7200 x 4800, 34.6 MP. Under
    // the phone's image limit, so it shows whole, drawn down, with no "too large" line.
    t0 = Date.now();
    await openVia(page, { from: 'library', id: 37, title: 'Stand-in 200 dpi G4 sheet', kind: 'pdf' });
    await drawn(page, 1, 120000);
    const tG4 = Date.now() - t0;
    console.log('    200 dpi G4 sheet drawn in ' + tG4 + ' ms at 4x CPU');
    const g4Dark = await darkFrac(page, '.mpv-page[data-page="1"] img');
    ok(g4Dark > 0.01, 'the G4 sheet is drawn: over 1 % of its pixels dark', g4Dark);
    ok((await sub(page)).indexOf('Part of this page is too large') < 0, 'the whole sheet shows: no "Part of this page is too large" line', await sub(page));
    ok(tG4 < G4_MS, 'the G4 sheet shows within ' + G4_MS + ' ms (first green run + 50 %)', tG4);
    const memG4 = pss(procTree(browserPid(tag2)));
    console.log('    PSS ' + JSON.stringify(memG4));
    ok(memG4.totalMB < PSS_MB, 'the browser stays under ' + PSS_MB + ' MB PSS while showing the G4 sheet', memG4);
    ok((memG4.byTypeMB.renderer || 0) < G4_RENDERER_MB, 'F1: once the G4 sheet is drawn the renderer holds under ' + G4_RENDERER_MB +
      ' MB PSS (its pictures drawn on the page\'s own canvas, not as OffscreenCanvas bitmaps: those held 318-394 MB)', memG4);
    await closeX(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await endChecks(page, 'P3d');
    await ctx.close();
    await inproc.close();
  });

  // P4 ──────────────────────────────────────────────────────────────────────
  await section('P4 pictures by their bytes; drawn down on touch; refused over 100 MP before decoding; inline at most 2 MP', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    for (const [id, type, w, h, what] of [[41, 'image/png', 300, 200, 'a PNG'], [42, 'image/jpeg', 640, 480, 'a JPEG'], [43, 'image/webp', 400, 300, 'a WEBP'],
      [44, 'image/jpeg', 640, 480, 'a JPEG stored as .png (shown as image/jpeg)'], [46, 'image/png', 5000, 4000, 'a 20 MP PNG on a desktop']]) {
      const u0 = await page.evaluate(() => window.__urls.length);
      const res = await openVia(page, { from: 'library', id, kind: 'image', title: 'Stand-in ' + id });
      await drawn(page, 1, 20000).catch(() => {});
      const got = await page.evaluate(u0 => {
        const i = document.querySelector('.mpv-page[data-page="1"] img');
        return { n: i ? [i.naturalWidth, i.naturalHeight] : null, types: window.__urls.slice(u0).map(u => u.type) };
      }, u0);
      ok(res.ok && got.n && got.n[0] === w && got.n[1] === h && got.types.join(',') === type, what + ' is shown, from a Blob typed ' + type, got);
      ok((await sub(page)).indexOf(w + ' \u00d7 ' + h) >= 0, what + ': its size is in the sub-line', await sub(page));
      await closeX(page);
    }
    for (const [id, want, what] of [[45, 'This picture is too large to show here (400 megapixels). Download it to open it.', 'a PNG header claiming 20000 x 20000 is refused before decoding'],
      [47, 'This file is not a picture this preview can show. Download it to see what it is.', 'S2: an SVG with onload stored as .png is refused']]) {
      const u0 = await page.evaluate(() => window.__urls.length);
      const res = await openVia(page, { from: 'library', id, kind: 'image', title: 'Stand-in ' + id });
      const got = await page.evaluate(u0 => ({ msg: (document.querySelector('.mpv-msg') || {}).textContent, imgs: document.querySelectorAll('.mpv-root img').length,
        urls: window.__urls.length - u0, dl: Boolean(document.querySelector('.mpv-msg .mpv-dl')) }), u0);
      ok(!res.ok && got.msg && got.msg.indexOf(want) === 0 && got.imgs === 0 && got.urls === 0 && got.dl, what + ', with Download', got);
      await closeX(page);
    }
    // Inline: a picture's thumbnail is at most 2 MP.
    await page.evaluate(() => {
      const b = document.createElement('div');
      b.id = 'in46';
      document.getElementById('log').appendChild(b);
      window.MathisPreview.inline({ from: 'library', id: 46, kind: 'image', title: 'Stand-in 46' }, b, window.makeHost());
    });
    await page.waitForFunction(() => { const i = document.querySelector('#in46 .mpv-in-pic img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 20000 }).catch(() => {});
    const th = await page.evaluate(() => { const i = document.querySelector('#in46 .mpv-in-pic img'); return i ? [i.naturalWidth, i.naturalHeight] : null; });
    ok(th && th[0] * th[1] <= 2e6 && Math.abs(th[0] / th[1] - 1.25) < 0.01, 'an inline picture is drawn at most 2 MP, its shape kept', th);
    await endChecks(page, 'P4 desktop');
    await ctx.close();
    const ph = await ctxFor('phone390');
    const pp = await harness(ph);
    await openVia(pp, { from: 'library', id: 46, kind: 'image', title: 'Stand-in 46' });
    await drawn(pp, 1, 30000).catch(() => {});
    const n = await pp.evaluate(() => { const i = document.querySelector('.mpv-page[data-page="1"] img'); return i ? [i.naturalWidth, i.naturalHeight] : null; });
    ok(n && n[0] * n[1] <= 16e6 && Math.abs(n[0] / n[1] - 1.25) < 0.01, 'on a touch phone a 20 MP picture is drawn down to at most 16 MP', n);
    ok((await sub(pp)).indexOf('shown smaller on this device') >= 0, '… and says it is shown smaller', await sub(pp));
    await endChecks(pp, 'P4 phone');
    await ph.close();
  });

  await section('P4b a GIF is sized by its frames, not its screen alone: a 1 x 1 screen over a 12000 x 12000 frame is refused (library, job file, inline)', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    const dims = await page.evaluate(([a, b]) => {
      const u = x => Uint8Array.from(atob(x), c => c.charCodeAt(0));
      return [window.MathisPreview._test.picSize(u(a), 'image/gif'), window.MathisPreview._test.picSize(u(b), 'image/gif')];
    }, [LYING_GIF.toString('base64'), HONEST_GIF.toString('base64')]);
    ok(dims[0] && dims[0].w === 12000 && dims[0].h === 12000 && dims[1] && dims[1].w === 40 && dims[1].h === 30,
      'its size counts every frame: the lying GIF is 12000 x 12000, an honest animated one its own 40 x 30', dims);
    const want = 'This picture is too large to show here (144 megapixels). Download it to open it.';
    const u0 = await page.evaluate(() => window.__urls.length);
    let res = await openVia(page, { from: 'library', id: 48, kind: 'image', title: 'Stand-in tiny GIF' });
    let got = await page.evaluate(u0 => ({ msg: (document.querySelector('.mpv-msg') || {}).textContent, imgs: document.querySelectorAll('.mpv-root img').length,
      urls: window.__urls.length - u0 }), u0);
    ok(!res.ok && got.msg && got.msg.indexOf(want) === 0 && got.imgs === 0 && got.urls === 0, 'a library GIF whose frame is 144 MP is refused before decoding', got);
    await closeX(page);
    S.cors = true;
    res = await openVia(page, vault('v9', 'stand-in-site-photo.gif', LYING_GIF.length));
    got = await page.evaluate(() => ({ msg: (document.querySelector('.mpv-msg') || {}).textContent, imgs: document.querySelectorAll('.mpv-root img').length }));
    ok(!res.ok && got.msg && got.msg.indexOf(want) === 0 && got.imgs === 0, '\u2026 and as a job file', got);
    await closeX(page);
    res = await openVia(page, { from: 'library', id: 49, kind: 'image', title: 'Stand-in animated GIF' });
    await drawn(page, 1, 20000).catch(() => {});
    got = await page.evaluate(() => { const i = document.querySelector('.mpv-page[data-page="1"] img'); return i ? [i.naturalWidth, i.naturalHeight] : null; });
    ok(res.ok && got && got[0] === 40 && got[1] === 30, 'an honest animated GIF is still shown', got);
    await closeX(page);
    S.log.length = 0;
    S.bucketLog.length = 0;
    await page.evaluate(n => {
      for (const [id, spec] of [['g48', { from: 'library', id: 48, kind: 'image', title: 'Stand-in tiny GIF' }],
        ['g9', { from: 'vault', link: { kind: 'vault', division: 'stand_in_division', id: 'v9' }, name: 'stand-in-site-photo.gif', sizeBytes: n }]]) {
        const b = document.createElement('div');
        b.id = id;
        document.getElementById('log').appendChild(b);
        window.MathisPreview.inline(spec, b, window.makeHost());
      }
    }, LYING_GIF.length);
    await page.waitForTimeout(2500);
    got = await page.evaluate(() => ({ pics: document.querySelectorAll('#g48 .mpv-in-pic, #g9 .mpv-in-pic').length,
      sizes: Array.from(document.querySelectorAll('#g48 img, #g9 img')).map(i => i.naturalWidth + ' x ' + i.naturalHeight) }));
    ok(got.pics === 0 && partsAsked(48).length === 1 && S.bucketLog.some(l => l.url.indexOf('/b/v9') === 0),
      'inline with no tap: both were read, neither is drawn (a library file and a job file)', { got, parts: partsAsked(48) });
    await endChecks(page, 'P4b');
    await ctx.close();
  });

  // P5 ──────────────────────────────────────────────────────────────────────
  await section('P5 CSV, TXT, MD, Windows-1252, UTF-16 and a character split at the 2 MB cut', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    await openVia(page, { from: 'library', id: 51, kind: 'csv', title: 'Stand-in tickets' });
    const csv = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('.mpv-text .mpv-tbl tr'));
      return { rows: rows.length, head: Array.from(rows[0].children).map(c => c.tagName + ':' + c.textContent),
        r3: rows[3] ? Array.from(rows[3].children).map(c => c.textContent) : null, r4: rows[4] ? Array.from(rows[4].children).map(c => c.textContent) : null,
        num: rows[3] ? rows[3].children[2].className : '', note: (document.querySelector('.mpv-text .mpv-note') || {}).textContent,
        els: document.querySelectorAll('.mpv-root img, .mpv-root script, .mpv-root b').length };
    });
    await shot(page, 'p5-csv');
    ok(csv.rows === 500 && csv.note === 'Showing the first 500 of 600 rows \u2014 Download it for all of them.', 'a 600-row CSV: a 500-row table and "first 500 of 600"', csv);
    ok(csv.head.join('|') === 'TH:Item|TH:Note|TH:Amount' && csv.r3 && csv.r3[0] === 'Stand-in, with a comma' && csv.r3[1] === 'line one\nline two' && csv.num === 'n',
      'quoted commas and newlines stay in their cells; amounts align right', csv);
    ok(csv.r4 && csv.r4[0] === '<img src=x onerror=window.__pwned=1>' && csv.els === 0, 'S3: HTML in a CSV cell is literal text, no element is made', csv);
    const narrow = await tablePlace(page);
    ok(narrow && narrow.r - narrow.l < (narrow.colR - narrow.colL) - 200 && Math.abs((narrow.l + narrow.r) / 2 - (narrow.colL + narrow.colR) / 2) <= 2
      && narrow.scrollW <= narrow.clientW, 'L4: a narrow table (3 columns) sits in the middle of the 860 px reader column, not against its left edge', narrow);
    await closeX(page);
    for (const [id, kind, lit, what] of [[52, 'txt', '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>', 'a .txt'],
      [53, 'md', '<iframe src="javascript:parent.__pwned=1"></iframe>', 'a .md']]) {
      await openVia(page, { from: 'library', id, kind, title: 'Stand-in ' + id });
      const t = await page.evaluate(() => ({ pre: (document.querySelector('.mpv-text pre.mpv-pre') || {}).textContent || '',
        els: document.querySelectorAll('.mpv-root img, .mpv-root script, .mpv-root iframe').length }));
      ok(t.pre.indexOf(lit) >= 0 && t.els === 0, 'S3: ' + what + ' goes in a <pre> as literal text, no element is made', t);
      await closeX(page);
    }
    await openVia(page, { from: 'library', id: 54, kind: 'txt', title: 'Stand-in 1252' });
    let t = await page.evaluate(() => document.querySelector('.mpv-text').textContent);
    ok(t.indexOf('Temp 72\u00b0F, \u00bd inch, caf\u00e9') >= 0 && t.indexOf('The file was not UTF-8; it was read as Windows-1252 (Western European) text.') >= 0,
      'Windows-1252 bytes show as °, ½ and é, with the library\'s sentence', t);
    await closeX(page);
    await openVia(page, { from: 'library', id: 55, kind: 'txt', title: 'Stand-in UTF-16' });
    t = await page.evaluate(() => document.querySelector('.mpv-text').textContent);
    ok(t.indexOf('Stand-in UTF-16 line, \u00bd and \u00e9.') >= 0 && t.indexOf('Windows-1252') < 0, 'a UTF-16 LE file with a BOM is shown, not refused', t.slice(0, 200));
    await closeX(page);
    S.log.length = 0;
    await openVia(page, { from: 'library', id: 56, kind: 'txt', title: 'Stand-in split euro' });
    t = await page.evaluate(() => document.querySelector('.mpv-text').textContent);
    ok(t.indexOf('Windows-1252') < 0 && t.indexOf('\u00e2') < 0 && t.indexOf('Showing the start of the file \u2014 Download it for the rest.') >= 0,
      'a 3-byte character split at the 2 MB cut does not turn the file into Windows-1252', t.slice(-200));
    ok(partsAsked(56).join(',') === '0', 'a long text file shows from its first part only', partsAsked(56));
    await endChecks(page, 'P5');
    await ctx.close();
  });

  await section('P5b a CSV or a sheet wider than 100 columns: the first 100, said; one 2 MB row of commas does not hold the page', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    const table = () => page.evaluate(() => ({ cols: Array.from(document.querySelectorAll('.mpv-text .mpv-tbl tr')).map(r => r.cells.length),
      notes: Array.from(document.querySelectorAll('.mpv-text .mpv-note')).map(n => n.textContent) }));
    await openVia(page, { from: 'library', id: 57, kind: 'csv', title: 'Stand-in wide export' });
    let t = await table();
    ok(t.cols.join(',') === '100,100,100' && t.notes.indexOf('Showing the first 100 of 20000 columns \u2014 Download it for all of them.') >= 0,
      'a CSV of 20,000 columns: 100 a row, and it says so', t);
    const wide = await tablePlace(page);
    ok(wide && Math.abs(wide.l - wide.colL) <= 1 && Math.abs(wide.r - wide.colR) <= 1 && wide.scrollW > wide.clientW + 200 && /auto|scroll/.test(wide.overflowX)
      && wide.bodySide <= 0, 'L4: a wide table fills the column and scrolls sideways inside its own box; the reader does not', wide);
    const scrolled = await page.evaluate(() => { const w = document.querySelector('.mpv-text .mpv-twrap'); w.scrollLeft = 400; return w.scrollLeft; });
    ok(scrolled === 400, '  and it does scroll', scrolled);
    await closeX(page);
    await openVia(page, { from: 'library', id: 64, kind: 'xlsx', title: 'Stand-in wide sheet' });
    await page.waitForSelector('.mpv-text .mpv-tbl', { timeout: 10000 });
    t = await table();
    ok(t.cols.join(',') === '100,100' && t.notes.indexOf('Showing the first 100 of 150 columns \u2014 Download it for all of them.') >= 0,
      'an Excel sheet of 150 columns from the stored text: the same', t);
    await closeX(page);
    await endChecks(page, 'P5b');
    await ctx.close();
    // Its own context: on a page without the cap this held the page for good.
    const c2 = await ctxFor('desktop');
    try {
      const p2 = await harness(c2);
      await p2.evaluate(LAG);
      const t0 = Date.now();
      const res = await Promise.race([openVia(p2, { from: 'library', id: 58, kind: 'csv', title: 'Stand-in comma file' }),
        new Promise(r => setTimeout(() => r({ ok: false, error: 'still drawing after 60 s' }), 60000))]);
      const ms = Date.now() - t0;
      t = res.ok ? await p2.evaluate(() => ({ cells: document.querySelectorAll('.mpv-text .mpv-tbl td, .mpv-text .mpv-tbl th').length, lag: Math.round(window.__lag),
        notes: Array.from(document.querySelectorAll('.mpv-text .mpv-note')).map(n => n.textContent) })) : res;
      ok(res.ok && t.cells === 100 && t.lag < 5000 && t.notes.some(n => n.indexOf('Showing the first 100 of 2097151 columns') === 0),
        'a 2 MB CSV that is one row of commas: 100 cells, shown in ' + ms + ' ms, the page held at most ' + t.lag + ' ms', t);
    } finally { await c2.close(); }
  });

  await section('P5c a 6-column CSV on a 360 px phone: every word whole in its cell, the table scrolling sideways in its box', async () => {
    const ctx = await ctxFor('phone360');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    await openVia(page, { from: 'library', id: 59, kind: 'csv', title: 'Stand-in base course quantities.csv' });
    await page.waitForSelector('.mpv-root .mpv-tbl', { timeout: 10000 });
    // A word split over two line boxes of its cell: its Range has client rects at two heights.
    const m = await page.evaluate(() => {
      let words = 0, split = 0;
      const where = [];
      for (const c of document.querySelectorAll('.mpv-root .mpv-tbl th, .mpv-root .mpv-tbl td')) {
        const t = c.firstChild;
        if (!t || t.nodeType !== 3) continue;
        const re = /\S+/g;
        let x;
        while ((x = re.exec(t.data))) {
          words++;
          const r = document.createRange();
          r.setStart(t, x.index);
          r.setEnd(t, x.index + x[0].length);
          const tops = new Set(Array.from(r.getClientRects()).map(q => Math.round(q.top)));
          if (tops.size > 1) { split++; if (where.length < 8) where.push(x[0]); }
        }
      }
      const w = document.querySelector('.mpv-root .mpv-twrap');
      return { words, split, where, scrollW: w.scrollWidth, clientW: w.clientWidth, overflowX: getComputedStyle(w).overflowX,
        bodySide: document.querySelector('.mpv-root .mpv-body').scrollWidth - document.querySelector('.mpv-root .mpv-body').clientWidth };
    });
    await shot(page, 'p5c-csv6-phone360');
    ok(m.words > 40 && m.split === 0, 'V1: no word in a cell is split across two lines ("Description", "TON", "Geotextile" whole)', m);
    ok(m.scrollW > m.clientW && /auto|scroll/.test(m.overflowX) && m.bodySide <= 0,
      'V1: the table, wider than the phone, scrolls sideways in its own box; the reader does not', m);
    const scrolled = await page.evaluate(() => { const w = document.querySelector('.mpv-root .mpv-twrap'); w.scrollLeft = 40; return w.scrollLeft; });
    ok(scrolled === 40, '  and it does scroll', scrolled);
    await closeX(page);
    await endChecks(page, 'P5c');
    await ctx.close();
  });

  // P6 ──────────────────────────────────────────────────────────────────────
  await section('P6 Word, Excel and PowerPoint from the stored text: page heads, a table per sheet, "Text only", Load more, an old server', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    S.textPage = 3;
    await openVia(page, { from: 'library', id: 61, kind: 'docx', title: 'Stand-in scope' });
    await page.waitForSelector('.mpv-text', { timeout: 10000 });
    let d = await page.evaluate(() => ({ h: Array.from(document.querySelectorAll('.mpv-text h3')).map(h => h.textContent),
      first: (document.querySelector('.mpv-text .mpv-prose') || {}).textContent, more: Boolean(document.querySelector('.mpv-text button.mpv-more')),
      dl: !document.querySelector('.mpv-top .mpv-dl').hidden, nav: Array.from(document.querySelectorAll('.mpv-nav > *')).filter(b => !b.hidden).length }));
    ok(d.h.join(',') === 'Page 1,Page 2' && d.first === 'Scope part one.\nScope part two.' && d.more, 'a Word file: page heads, chunks of a page together, Load more', d);
    ok(d.dl && d.nav === 0, 'Download is there; no page controls for text', d);
    const noteOf = () => page.evaluate(() => ({ first: (document.querySelector('.mpv-text > :first-child') || {}).className || '',
      notes: Array.from(document.querySelectorAll('.mpv-text .mpv-note')).map(n => n.textContent) }));
    const SHEET_NOTE = 'Values as last saved in Excel \u2014 formulas and formatting are not shown, and a cell holding \u201c | \u201d shows as two cells.';
    let nt = await noteOf();
    ok(nt.notes.indexOf(SHEET_NOTE) < 0, 'F2: a Word file has no note about Excel', nt);
    ok((await sub(page)).indexOf('Text only \u2014 layout, pictures and formatting are not shown. Download to see the file as it is.') >= 0, 'the "Text only" line', await sub(page));
    await page.click('.mpv-text button.mpv-more');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.mpv-text h3')).some(h => h.textContent === 'Page 3'), null, { timeout: 5000 }).catch(() => {});
    d = await page.evaluate(() => ({ h: Array.from(document.querySelectorAll('.mpv-text h3')).map(h => h.textContent), more: Boolean(document.querySelector('.mpv-text button.mpv-more')) }));
    ok(d.h.join(',') === 'Page 1,Page 2,Page 3' && !d.more, 'Load more adds the rest', d);
    await closeX(page);
    S.textPage = 10;
    await openVia(page, { from: 'library', id: 62, kind: 'xlsx', title: 'Stand-in bid' });
    await page.waitForSelector('.mpv-text', { timeout: 10000 });
    d = await page.evaluate(() => ({ h: Array.from(document.querySelectorAll('.mpv-text h3')).map(h => h.textContent),
      tables: Array.from(document.querySelectorAll('.mpv-text .mpv-tbl')).map(t => Array.from(t.rows).map(r => Array.from(r.cells).map(c => c.textContent).join('|'))),
      n: Array.from(document.querySelectorAll('.mpv-text td.n')).map(c => c.textContent) }));
    await shot(page, 'p6-xlsx');
    ok(d.h.join(',') === 'Costs,Crew' && d.tables.length === 2, 'an Excel file: one table per sheet, a continued sheet stays one table', d);
    nt = await noteOf();
    ok(nt.first === 'mpv-note' && nt.notes[0] === SHEET_NOTE && nt.notes.filter(n => n === SHEET_NOTE).length === 1,
      'F2: one note at the top of an Excel file: "' + SHEET_NOTE + '"', nt);
    const said = await page.evaluate(() => ({ sub: document.querySelector('.mpv-sub').textContent, body: document.querySelector('.mpv-text').textContent }));
    ok((said.sub + ' ' + said.body).split('formatting').length - 1 === 1 && said.sub.indexOf('Text only') < 0 && said.sub.indexOf('Excel workbook') === 0,
      'V3: an Excel file says once that formatting is not shown (its note; the header leaves "Text only" out)', said.sub);
    const blocks = await page.evaluate(() => Array.from(document.querySelectorAll('.mpv-text .mpv-tblk')).map(b => {
      const h = b.querySelector('h3').getBoundingClientRect(), t = b.querySelector('.mpv-twrap').getBoundingClientRect();
      return Math.round(h.left - t.left);
    }));
    ok(blocks.length === 2 && blocks.every(x => x === 0), 'L4: each sheet\'s name sits over its own table', blocks);
    ok(d.tables[0] && d.tables[0].join(';') === 'Item|Qty|Amount;Stand-in pipe|4|1,200.00;Stand-in valve|2|300.00' && d.n.indexOf('1,200.00') >= 0,
      'its rows in order, numbers aligned right', d);
    await closeX(page);
    await openVia(page, { from: 'library', id: 63, kind: 'pptx', title: 'Stand-in deck' });
    await page.waitForSelector('.mpv-text', { timeout: 10000 });
    d = await page.evaluate(() => Array.from(document.querySelectorAll('.mpv-text h3')).map(h => h.textContent));
    ok(d.join(',') === 'Slide 1,Slide 2', 'a PowerPoint: slide heads', d);
    nt = await noteOf();
    ok(nt.notes.indexOf(SHEET_NOTE) < 0, 'F2: nor has a PowerPoint', nt);
    await closeX(page);
    S.oldServer = true;
    const res = await openVia(page, { from: 'library', id: 61, kind: 'docx', title: 'Stand-in scope' });
    d = await page.evaluate(() => ({ msg: (document.querySelector('.mpv-msg') || {}).textContent, dl: Boolean(document.querySelector('.mpv-msg .mpv-dl')) }));
    ok(res.ok === false && d.msg && d.msg.indexOf('No text preview \u2014 there is no text kept for this file. Download it to open it.') === 0 && d.dl,
      'an older server (?text=1 answers the document alone): "No text preview" and Download', d);
    S.oldServer = false;
    await closeX(page);
    await endChecks(page, 'P6');
    await ctx.close();
  });

  // P7 ──────────────────────────────────────────────────────────────────────
  await section('P7 plan sets: only sheets with pictures, "2 of 6", a hit without a picture gives its text, page → seq', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    await openVia(page, { from: 'library', id: 71, kind: 'plans', title: 'Stand-in plan set' });
    await drawn(page, 1);
    let p = await page.evaluate(() => ({ ind: document.querySelector('.mpv-ind span').textContent, sub: document.querySelector('.mpv-sub').textContent,
      dl: document.querySelector('.mpv-top .mpv-dl').hidden, alt: document.querySelector('.mpv-page[data-page="1"] img').alt,
      sr: document.querySelector('.mpv-ind .mpv-sr').textContent }));
    await shot(page, 'p7-plan');
    ok(p.ind === '1 / 2' && p.sr === 'Sheet 1 of 2' && /2 of 6 sheets have a picture/.test(p.sub) && /sheet 2/.test(p.sub), 'only the two sheets with pictures, "2 of 6"', p);
    ok(p.dl === true, 'no Download for a plan set (it has no single original)', p.dl);
    ok(p.alt === 'Sheet 2 \u2014 A-101 Stand-in floor plan of Stand-in plan set', 'each picture is named by its sheet', p.alt);
    await page.keyboard.press('ArrowRight');
    await drawn(page, 2);
    p = await page.evaluate(() => ({ ind: document.querySelector('.mpv-ind span').textContent, sub: document.querySelector('.mpv-sub').textContent }));
    ok(p.ind === '2 / 2' && /sheet 5/.test(p.sub), 'the next picture is sheet 5', p);
    await page.click('.mpv-root .mpv-nav button:text-is("Text")');
    await page.waitForSelector('.mpv-text', { timeout: 10000 });
    p = await page.evaluate(() => document.querySelector('.mpv-text').textContent);
    ok(/Read from E-301/.test(p), 'Text shows what was read from the sheet in view', p);
    ok(!/left out/.test(p) && !(await page.evaluate(() => Boolean(document.querySelector('.mpv-text .mpv-note')))),
      'an answer without leftOut (an older server): the text as sent, no note', p);
    await closeX(page);
    await openVia(page, { from: 'library', id: 71, kind: 'plans', title: 'Stand-in plan set', seq: 15 });
    await page.waitForSelector('.mpv-text', { timeout: 10000 });
    p = await page.evaluate(() => ({ t: document.querySelector('.mpv-text').textContent,
      btn: Array.from(document.querySelectorAll('.mpv-nav button')).filter(b => !b.hidden).map(b => b.textContent) }));
    ok(/Sheet 4 \u2014 S-201 Stand-in framing/.test(p.t) && /stand-in joists/.test(p.t) && p.btn.indexOf('Pages') >= 0,
      'a hit on sheet 4 (read, no picture) opens its sheet text, with Pages to see the pictures', p);
    await closeX(page);
    await openVia(page, { from: 'library', id: 71, kind: 'plans', title: 'Stand-in plan set', page: 5 });
    await drawn(page, 2);
    ok(await ind(page) === '2 / 2', 'a hit on page 5 opens at that sheet (seq 19)', await ind(page));
    await closeX(page);
    const res = await openVia(page, { from: 'library', id: 72, kind: 'plans', title: 'Stand-in plan set without pictures' });
    p = await page.evaluate(() => (document.querySelector('.mpv-msg') || {}).textContent);
    ok(!res.ok && p === 'No sheet of this plan set has a picture yet.', 'a set with no pictures says so', p);
    await closeX(page);
    await page.evaluate(() => {
      for (const id of [71, 72]) {
        const b = document.createElement('div');
        b.id = 'in' + id;
        document.getElementById('log').appendChild(b);
        window.MathisPreview.inline({ from: 'library', id, kind: 'plans', title: 'Stand-in ' + id }, b, window.makeHost());
      }
    });
    await page.waitForFunction(() => { const i = document.querySelector('#in71 .mpv-in-pic img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(500);
    p = await page.evaluate(() => ({ a: (document.querySelector('#in71 .mpv-in-pic') || {}).getAttribute ? document.querySelector('#in71 .mpv-in-pic').getAttribute('aria-label') : null,
      b: document.querySelectorAll('#in72 .mpv-in-pic').length, dl: document.querySelector('#in71 .mpv-in-dl').hidden }));
    ok(p.a === 'Preview Sheet 2 of Stand-in plan set' && p.b === 0 && p.dl, 'inline: the first sheet with a picture; none for a set without; no Download', p);
    // A sheet picture whose bytes are not a JPEG is never shown, in the reader or inline.
    await openVia(page, { from: 'library', id: 73, kind: 'plans', title: 'Stand-in plan set with a bad picture' });
    await page.waitForFunction(() => { const m = document.querySelector('.mpv-page[data-page="1"] .mpv-pmsg'); return m && m.textContent; }, null, { timeout: 10000 }).catch(() => {});
    p = await page.evaluate(() => ({ msg: (document.querySelector('.mpv-page[data-page="1"] .mpv-pmsg') || {}).textContent || null,
      img: Boolean(document.querySelector('.mpv-page[data-page="1"] img')) }));
    ok(p.msg === 'This sheet\u2019s picture could not be shown.' && !p.img, 'a sheet picture that is not a JPEG is not shown: its page says so', p);
    await closeX(page);
    await page.evaluate(() => {
      const b = document.createElement('div');
      b.id = 'in73';
      document.getElementById('log').appendChild(b);
      window.MathisPreview.inline({ from: 'library', id: 73, kind: 'plans', title: 'Stand-in 73' }, b, window.makeHost());
    });
    await page.waitForTimeout(1500);
    p = await page.evaluate(() => document.querySelectorAll('#in73 .mpv-in-pic').length);
    ok(p === 0, 'inline: no picture for a set whose first picture is not a JPEG', p);
    await endChecks(page, 'P7');
    await ctx.close();
  });

  await section('P7b a plan set read but never drawn: what was read off each sheet, a sheet at a time', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    const state = () => page.evaluate(() => {
      const t = document.querySelector('.mpv-body .mpv-text:not([hidden])');
      const b = l => { const x = document.querySelector('.mpv-root [aria-label="' + l + '"]'); return x ? (x.hidden ? 'hidden' : x.disabled ? 'off' : 'on') : 'none'; };
      return { t: t ? t.textContent : '', ind: (document.querySelector('.mpv-ind span') || {}).textContent, sr: (document.querySelector('.mpv-ind .mpv-sr') || {}).textContent,
        msg: (document.querySelector('.mpv-msg') || {}).textContent || null, prev: b('Previous page'), next: b('Next page'), zoom: b('Zoom in'),
        dl: document.querySelector('.mpv-top .mpv-dl').hidden, sub: document.querySelector('.mpv-sub').textContent };
    });
    const res = await openVia(page, { from: 'library', id: 74, kind: 'plans', title: 'Stand-in plan set read before pictures' });
    let g = await state();
    ok(res.ok && /^Sheet 2 \u2014 A-101 Stand-in floor plan/.test(g.t) && /Read from A-101/.test(g.t) && g.ind === '1 / 3' && g.sr === 'Sheet 1 of 3 read'
      && g.prev === 'off' && g.next === 'on' && g.zoom === 'hidden' && g.dl === true && /no sheet has a picture yet/.test(g.sub),
      'Preview on it opens what was read off its first read sheet, "1 / 3", no zoom, no Download', g);
    const lo = await page.evaluate(() => {
      const t = document.querySelector('.mpv-body .mpv-text:not([hidden])');
      return { kids: Array.from(t.children).map(k => k.tagName + (k.className ? '.' + k.className : '')).join(), note: (t.querySelector('.mpv-note') || {}).textContent || null,
        prose: (t.querySelector('.mpv-prose') || {}).textContent, n: (t.textContent.match(/Prices and contact names are left out\./g) || []).length };
    });
    ok(lo.note === LEFT_OUT && lo.kids === 'H3,P.mpv-note,DIV.mpv-prose' && lo.prose === 'Read from A-101: stand-in rooms.' && lo.n === 1,
      'it says above the text, once, that prices and contact names are left out (the server\'s last line is not shown twice)', lo);
    await page.click('.mpv-root [aria-label="Next page"]');
    await page.waitForFunction(() => /S-201/.test((document.querySelector('.mpv-body .mpv-text:not([hidden])') || {}).textContent || ''), null, { timeout: 10000 }).catch(() => {});
    await page.waitForFunction(() => !document.querySelector('.mpv-root [aria-label="Next page"]').disabled, null, { timeout: 5000 }).catch(() => {});
    g = await state();
    ok(/stand-in joists/.test(g.t) && g.ind === '2 / 3' && g.prev === 'on' && g.next === 'on' && /sheet 4/.test(g.sub), '\u203a goes to the next read sheet', g);
    await page.click('.mpv-root [aria-label="Next page"]');
    await page.waitForFunction(() => /M-401/.test((document.querySelector('.mpv-body .mpv-text:not([hidden])') || {}).textContent || ''), null, { timeout: 10000 }).catch(() => {});
    await page.waitForFunction(() => !document.querySelector('.mpv-root [aria-label="Previous page"]').disabled, null, { timeout: 5000 }).catch(() => {});
    g = await state();
    ok(/stand-in ducts/.test(g.t) && g.ind === '3 / 3' && g.next === 'off', '\u2026 to the last, where \u203a stops', g);
    await closeX(page);
    await openVia(page, { from: 'library', id: 74, kind: 'plans', title: 'Stand-in plan set read before pictures', seq: 15 });
    g = await state();
    ok(/S-201/.test(g.t) && g.ind === '2 / 3', 'a hit on a read sheet opens at that sheet', g);
    await closeX(page);
    await openVia(page, { from: 'library', id: 74, kind: 'plans', title: 'Stand-in plan set read before pictures', page: 6 });
    g = await state();
    ok(/M-401/.test(g.t) && g.ind === '3 / 3', '\u2026 by its page too', g);
    await closeX(page);
    const r72 = await openVia(page, { from: 'library', id: 72, kind: 'plans', title: 'Stand-in plan set without pictures' });
    g = await state();
    ok(!r72.ok && g.msg === 'No sheet of this plan set has a picture yet.' && g.prev === 'hidden', 'a set with no picture and nothing read still says so', g);
    await closeX(page);
    await endChecks(page, 'P7b');
    await ctx.close();
  });

  // P8 ──────────────────────────────────────────────────────────────────────
  await section('P8 job files: inline=1 with the token, one CORS GET, Open in a new tab, Download, .docx, sizes, HTML as PDF, the no-CORS flag', async () => {
    const ctx = await ctxFor('desktop', { init: { viewer: true } });
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    S.cors = true;
    S.log.length = 0;
    S.bucketLog.length = 0;
    const size1 = S.vault.get('v1').bytes.length;
    const res = await openVia(page, vault('v1', 'stand-in-contract.pdf', size1));
    await drawn(page, 1);
    const dd = S.log.filter(l => l.path === '/api/document-download');
    ok(res.ok && dd.length === 1 && /[?&]inline=1/.test(dd[0].url) && dd[0].auth === 'Bearer ' + TOKEN && /division=stand_in_division/.test(dd[0].url) && /[?&]id=v1/.test(dd[0].url),
      'the name opens the reader: document-download with inline=1 and the token', dd);
    const bl = S.bucketLog.filter(l => l.url.indexOf('/b/v1') === 0);
    ok(bl.length === 1 && bl[0].origin === APP && !bl[0].auth && !bl[0].cookie, 'one CORS GET of the signed address, with no token or cookie', bl);
    ok(await sub(page) === 'Job file \u00b7 Stand In Division \u00b7 ' + widgetWords.size(size1) + ' \u00b7 3 pages', 'the sub-line: Job file · division · size · pages', await sub(page));
    const [popup] = await Promise.all([ctx.waitForEvent('page', { timeout: 10000 }), page.click('.mpv-root .mpv-nav button[aria-label="Open in a new tab"]')]);
    await popup.waitForLoadState('domcontentloaded').catch(() => {});
    await popup.waitForFunction(() => location.href !== 'about:blank', null, { timeout: 10000 }).catch(() => {});
    const opener = await popup.evaluate(() => window.opener === null).catch(e => 'error: ' + e.message);
    const op = await page.evaluate(() => window.__opened[window.__opened.length - 1]);
    ok(opener === true && op && op.id === 'v1' && op.download === false, 'Open in a new tab: a tab with no opener, the file inline', { opener, op, url: popup.url() });
    await popup.close();
    const d0 = S.log.filter(l => l.path === '/api/document-download').length;
    const u0 = await page.evaluate(() => window.__urls.length);
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('.mpv-root .mpv-top .mpv-dl')]);
    const after = await page.evaluate(u0 => window.__urls.slice(u0).map(u => u.type), u0);
    ok(dl.suggestedFilename() === 'stand-in-contract.pdf' && S.log.filter(l => l.path === '/api/document-download').length === d0 && after.join(',') === 'application/octet-stream',
      'Download with the bytes in hand saves them as octet-stream, with no second request', { name: dl.suggestedFilename(), after });
    await closeX(page);
    // A .docx: not shown; Download asks without inline.
    S.log.length = 0;
    await openVia(page, vault('v6', 'stand-in-scope.docx', 11));
    let m = await page.evaluate(() => ({ msg: (document.querySelector('.mpv-msg') || {}).textContent, btns: Array.from(document.querySelectorAll('.mpv-msg button')).map(b => b.textContent) }));
    ok(m.msg && m.msg.indexOf('This kind of file is not shown here. Download it, or open it in a new tab.') === 0 && m.btns.join(',') === 'Download,Open in a new tab',
      'a .docx job file is not shown; Download and Open in a new tab are offered', m);
    ok(S.bucketLog.filter(l => l.url.indexOf('/b/v6') === 0).length === 0, '… and its bytes are not fetched');
    await page.click('.mpv-msg button:text-is("Download")');
    await page.waitForFunction(() => window.__opened.length && window.__opened[window.__opened.length - 1].download === true, null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(500);
    const dd2 = S.log.filter(l => l.path === '/api/document-download');
    ok(dd2.length === 2 && !/[?&]inline=/.test(dd2[1].url), 'Download sends no inline', dd2.map(l => l.url));
    for (const p of ctx.pages()) if (p !== page) await p.close();
    await closeX(page);
    // HTML served for a .pdf: refused by its first bytes, never reaches the engine.
    const f0 = await page.evaluate(() => window.__frames.length);
    await openVia(page, vault('v5', 'stand-in-fake.pdf', 2000));
    m = await page.evaluate(f0 => ({ msg: (document.querySelector('.mpv-msg') || {}).textContent, frames: window.__frames.length - f0 }), f0);
    ok(m.msg && m.msg.indexOf('This file is not a PDF by its contents, so it is not shown here.') === 0 && m.frames === 0, 'HTML served for a .pdf is refused by its first bytes; no frame', m);
    await closeX(page);
    // Content-Length 40 MB: refused before the body is read.
    await page.evaluate(() => { window.__read = 0; window.__cancels = 0; });
    await openVia(page, vault('v3', 'stand-in-big.pdf', 40 * 1024 * 1024));
    await page.waitForTimeout(500);
    m = await page.evaluate(() => ({ msg: (document.querySelector('.mpv-msg') || {}).textContent, read: window.__read, cancels: window.__cancels }));
    ok(m.msg && m.msg.indexOf('This file is too large to show here. Download it to open it.') === 0 && m.read === 0 && m.cancels >= 1,
      'a Content-Length of 40 MB: "too large", the body not read and the request stopped', m);
    await closeX(page);
    // No Content-Length, a 64 MB text body: cut at 5 MB.
    await page.evaluate(() => { window.__read = 0; window.__cancels = 0; });
    await openVia(page, vault('v4', 'stand-in-log.txt', 0));
    m = await page.evaluate(() => ({ text: (document.querySelector('.mpv-text') || {}).textContent || '', read: window.__read, cancels: window.__cancels }));
    ok(m.text.indexOf('Showing the start of the file \u2014 Download it for the rest.') >= 0 && m.read >= 5 * 1048576 && m.read <= 6 * 1048576 && m.cancels >= 1,
      'a text body with no Content-Length is read to 5 MB, then the request is stopped', { read: m.read, cancels: m.cancels });
    await closeX(page);
    // The no-CORS flag (N-3): one failure does not set it, two do, ten minutes later it is forgotten.
    S.cors = false;
    const corsTries = () => S.bucketLog.filter(l => l.url.indexOf('/b/v1') === 0 && l.origin).length;
    const c0 = corsTries();
    await openVia(page, vault('v1', 'stand-in-contract.pdf', size1));
    let fl = await page.evaluate(() => ({ fails: window.MathisPreview._test.cors.fails, no: window.MathisPreview._test.noCors() }));
    ok(fl.fails === 1 && fl.no === false && corsTries() === c0 + 1, 'one CORS failure does not set the flag', fl);
    await closeX(page);
    await openVia(page, vault('v1', 'stand-in-contract.pdf', size1));
    fl = await page.evaluate(() => ({ fails: window.MathisPreview._test.cors.fails, no: window.MathisPreview._test.noCors() }));
    ok(fl.fails === 2 && fl.no === true && corsTries() === c0 + 2, 'two in a row set it', fl);
    await closeX(page);
    await openVia(page, vault('v1', 'stand-in-contract.pdf', size1));
    ok(corsTries() === c0 + 2 && await page.evaluate(() => Boolean(document.querySelector('.mpv-viewer'))), 'while set, no CORS request is tried', corsTries() - c0);
    await closeX(page);
    S.cors = true;
    await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 10 * 60 * 1000 + 1000; });
    await openVia(page, vault('v1', 'stand-in-contract.pdf', size1));
    await drawn(page, 1);
    fl = await page.evaluate(() => ({ fails: window.MathisPreview._test.cors.fails, no: window.MathisPreview._test.noCors() }));
    ok(fl.fails === 0 && fl.no === false && corsTries() === c0 + 3, 'ten minutes later (clock moved) CORS is tried again and works', fl);
    await closeX(page);
    await endChecks(page, 'P8');
    await ctx.close();
  });

  await section('P8b a bucket without CORS, by device: the browser\'s viewer only on a desktop that has one (D-2); pictures by address', async () => {
    S.cors = false;
    const cases = [
      ['a Linux desktop with the viewer', 'desktop', LINUX_UA, true, 0, true],
      ['a phone', 'phone390', IPHONE_UA, true, 5, false],
      ['an iPad (Mac UA with touch)', 'desktop', IPAD_UA, true, 5, false],
      ['an Android UA with a mouse', 'desktop', ANDROID_UA, true, 0, false],
      ['a desktop with pdfViewerEnabled false', 'desktop', LINUX_UA, false, 0, false],
      ['a Windows touch laptop with the viewer', 'desktop', WIN_UA, true, 10, true],
    ];
    let first = true;
    for (const [what, prof, ua, viewer, tp, frame] of cases) {
      const ctx = await ctxFor(prof, { ctx: { userAgent: ua }, init: { viewer, touchPoints: tp } });
      const page = await harness(ctx);
      if (first && !await loaded(page)) { await ctx.close(); return; }
      first = false;
      await openVia(page, vault('v1', 'stand-in-contract.pdf', 1000));
      const g = await page.evaluate(() => {
        const f = document.querySelector('.mpv-viewer');
        return { frame: f ? { src: f.getAttribute('src'), sandbox: f.getAttribute('sandbox') } : null, msg: (document.querySelector('.mpv-msg') || {}).textContent || '',
          open: Boolean(Array.from(document.querySelectorAll('.mpv-msg button')).find(b => b.textContent === 'Open in a new tab')) };
      });
      await shot(page, 'p8b-' + what.replace(/[^a-z0-9]+/gi, '-'));
      if (frame) ok(g.frame && g.frame.src.indexOf(BUCKET + '/b/v1') === 0 && g.frame.sandbox === null, what + ': the PDF in a plain cross-origin frame', g);
      else ok(!g.frame && g.msg.indexOf('On this device this file opens in a new tab.') === 0 && g.open, what + ': Open in a new tab instead', g);
      await closeX(page);
      if (prof === 'phone390' || ua === LINUX_UA && viewer) {
        await openVia(page, vault('v2', 'stand-in-photo.jpg', JPEG.length));
        await page.waitForFunction(() => { const i = document.querySelector('.mpv-page img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(200);
        const p = await page.evaluate(() => { const i = document.querySelector('.mpv-page img'); return i ? { src: i.getAttribute('src'), w: i.naturalWidth, box: i.parentNode.offsetWidth, h: i.parentNode.offsetHeight } : null; });
        ok(p && p.src.indexOf(BUCKET + '/b/v2') === 0 && p.w === 640 && p.box <= 640 && Math.abs(p.box / p.h - 4 / 3) < 0.02,
          what + ': a picture is shown by its signed address when the bucket has no CORS, never blown up past its size', p);
        await closeX(page);
      }
      await endChecks(page, 'P8b ' + what);
      await ctx.close();
    }
    S.cors = true;
  });

  await section('P8c a job CSV or text over the 5 MB cut: Download asks for the whole file, never saves the part shown', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    S.cors = true;
    for (const [id, name, size, note] of [['v8', 'stand-in-haul-tickets.csv', TICKETS.length, 'Showing the first 500 rows \u2014 Download it for all of them.'],
      ['v4', 'stand-in-log.txt', 0, 'Showing the start of the file \u2014 Download it for the rest.']]) {
      await openVia(page, vault(id, name, size));
      const shown = await page.evaluate(() => (document.querySelector('.mpv-text') || {}).textContent || '');
      const [u0, o0] = await page.evaluate(() => [window.__urls.length, window.__opened.length]);
      const dd0 = S.log.filter(l => l.path === '/api/document-download').length;
      const saved = page.waitForEvent('download', { timeout: 3000 }).then(d => d, () => null);
      await page.click('.mpv-root .mpv-top .mpv-dl');
      await page.waitForFunction(o0 => window.__opened.length > o0, o0, { timeout: 5000 }).catch(() => {});
      const d = await saved;
      const got = await page.evaluate(([u0, o0]) => ({ urls: window.__urls.slice(u0).map(u => u.type + ' ' + u.size), opened: window.__opened.slice(o0) }), [u0, o0]);
      const dd = S.log.filter(l => l.path === '/api/document-download').slice(dd0);
      ok(shown.indexOf(note) >= 0 && !d && !got.urls.length && got.opened.length === 1 && got.opened[0].id === id && got.opened[0].download === true
        && dd.length === 1 && !/[?&]inline=/.test(dd[0].url),
        name + ': shown cut ("' + note.split(' \u2014')[0] + '"); Download asks for the whole file as an attachment, none of the 5 MB is saved',
        { got, saved: d && d.suggestedFilename(), dd: dd.map(l => l.url) });
      for (const p of ctx.pages()) if (p !== page) await p.close();
      await closeX(page);
    }
    await endChecks(page, 'P8c');
    await ctx.close();
  });

  await section('P8d a phone, the bucket without CORS: the reader offers Download and Open once each; canShow says such a PDF opens in a tab', async () => {
    S.cors = false;
    try {
      const ctx = await ctxFor('phone390', { init: { viewer: true, touchPoints: 5 } });
      const page = await harness(ctx);
      if (!await loaded(page)) return;
      const pdf = vault('v1', 'stand-in-contract.pdf', 1000);
      const can = () => page.evaluate(p => typeof window.MathisPreview.canShow !== 'function' ? 'no canShow' : [p, Object.assign({}, p, { name: 'stand-in-photo.jpg' }),
        Object.assign({}, p, { name: 'stand-in-log.txt' }), { from: 'library', id: 11 }].map(s => window.MathisPreview.canShow(s)).join(','), pdf);
      let c = await can();
      ok(c === 'true,true,true,true', 'canShow (an addition to api 1): before any CORS failure every file is for the reader', c);
      await openVia(page, pdf);
      const g = await page.evaluate(() => ({ msg: (document.querySelector('.mpv-msg') || {}).textContent || '',
        btns: Array.from(document.querySelectorAll('.mpv-root button')).filter(b => !b.hidden && b.getClientRects().length > 0).map(b => b.textContent),
        bottom: !document.querySelector('.mpv-bottom').hidden }));
      ok(g.msg.indexOf('On this device this file opens in a new tab.') === 0 && g.btns.join(',') === '\u00d7,Download,Open in a new tab' && !g.bottom,
        'its message carries Download and Open in a new tab, and the bars\u2019 copies step aside (no empty bottom bar)', g);
      const [tab] = await Promise.all([ctx.waitForEvent('page', { timeout: 10000 }), page.click('.mpv-msg button:text-is("Open in a new tab")')]);
      ok(tab && (await page.evaluate(() => window.__opened[window.__opened.length - 1].download)) === false, '\u2026 and its Open opens the tab');
      await tab.close();
      await closeX(page);
      c = await can();
      ok(c === 'false,true,false,true', 'after one failure: a PDF (no framed viewer on a phone) and a text file open in a tab; a picture and a library file still the reader', c);
      await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 10 * 60 * 1000 + 1000; });
      c = await can();
      ok(c === 'true,true,true,true', 'ten minutes on (clock moved) the reader tries again', c);
      await endChecks(page, 'P8d phone');
      await ctx.close();
      const dctx = await ctxFor('desktop', { init: { viewer: true } });
      const dp = await harness(dctx);
      await openVia(dp, pdf);
      const d = await dp.evaluate(p => ({ frame: Boolean(document.querySelector('.mpv-viewer')),
        can: typeof window.MathisPreview.canShow === 'function' ? window.MathisPreview.canShow(p) : 'no canShow' }), pdf);
      ok(d.frame && d.can === true, 'a desktop with the browser\u2019s viewer: the PDF in its frame, and canShow stays true', d);
      await closeX(dp);
      await dctx.close();
    } finally { S.cors = true; }
  });

  // P9 ──────────────────────────────────────────────────────────────────────
  await section('P9 inline under an answer: page 1 with no click, caption rows otherwise, nothing fetched where it must not be', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    const inl = (id, spec) => page.evaluate(([id, spec]) => {
      const b = document.createElement('div');
      b.id = id;
      document.getElementById('log').appendChild(b);
      window['h_' + id] = window.MathisPreview.inline(spec, b, window.makeHost());
    }, [id, spec]);
    S.log.length = 0;
    await inl('a11', { from: 'library', id: 11, kind: 'pdf', title: 'Stand-in site report' });
    await page.waitForFunction(() => { const i = document.querySelector('#a11 .mpv-in-pic img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 20000 }).catch(() => {});
    let g = await page.evaluate(() => {
      const i = document.querySelector('#a11 .mpv-in-pic img');
      return { n: i ? i.naturalWidth * i.naturalHeight : 0, alt: i && i.alt, cap: document.querySelector('#a11 .mpv-in-what').textContent,
        btns: Array.from(document.querySelectorAll('#a11 .mpv-in-cap button')).map(b => b.textContent), frames: document.querySelectorAll('iframe').length };
    });
    await shot(page, 'p9-inline');
    ok(g.n > 0 && g.n <= 2e6 && g.alt === 'First page of Stand-in site report', 'a PDF on the Mathis page: page 1 drawn under the answer with no click, at most 2 MP', g);
    ok(g.cap === 'Stand-in site report \u00b7 PDF \u00b7 ' + widgetWords.size(S.docs.get(11).bytes.length) + ' \u00b7 3 pages' && g.btns.join(',') === 'Preview,Download',
      'its caption row: name, kind, size, pages; Preview and Download', g);
    ok(g.frames === 0, 'its frame is removed once the picture is in hand', g.frames);
    ok(partsAsked(11).join(',') === '0', 'only the first part was fetched', partsAsked(11));
    const notes = await page.evaluate(() => window.__notes.filter(n => n[0] === 'preview').map(n => n[1]));
    ok(notes.some(n => n && n.engine === 'ok'), 'F7: the inline page notes engine:"ok" for the answer\'s kept digest', notes);
    // Preview opens the reader at page 1; so does the picture.
    await page.click('#a11 .mpv-in-cap button:text-is("Preview")');
    await drawn(page, 1);
    ok(await ind(page) === '1 / 3', 'Preview opens the reader at page 1');
    const head1 = await sub(page);
    const cap11 = g.cap;
    ok(head1.indexOf(g.cap.replace(/^Stand-in site report \u00b7 /, '') + ' \u00b7 ') === 0,
      'V4: the reader opened from it writes kind, size and pages in the caption row\'s order', { cap: g.cap, head: head1 });
    await closeX(page);
    ok(await page.evaluate(() => document.activeElement && document.activeElement.textContent) === 'Preview', 'closing returns focus to Preview');
    await page.click('#a11 .mpv-in-pic');
    await drawn(page, 1);
    await closeX(page);
    S.log.length = 0;
    await inl('a13', { from: 'library', id: 13, kind: 'pdf', title: 'Stand-in drawing flag' });
    await inl('a36', { from: 'library', id: 36, kind: 'pdf', title: 'Stand-in 36 x 24 sheet' });
    await inl('av', { from: 'vault', link: { kind: 'vault', division: 'stand_in_division', id: 'v2' }, name: 'stand-in-photo.jpg' });
    await page.waitForFunction(() => /36 \u00d7 24 in/.test(document.querySelector('#a36 .mpv-in-what').textContent), null, { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(500);
    g = await page.evaluate(() => ({ a: document.querySelector('#a13 .mpv-in-what').textContent, b: document.querySelector('#a36 .mpv-in-what').textContent,
      pics: document.querySelectorAll('#a13 .mpv-in-pic, #a36 .mpv-in-pic, #av .mpv-in-pic').length,
      vbtns: Array.from(document.querySelectorAll('#av .mpv-in-cap button')).map(b => b.textContent) }));
    ok(/Drawing/.test(g.a) && !partsAsked(13).length, 'drawing:true → a caption row, nothing fetched', g);
    ok(/Drawing \u00b7 .*36 \u00d7 24 in/.test(g.b) && g.pics === 0, 'a page 1 larger than 11 x 17 in → a caption row with its size', g);
    ok(!S.log.some(l => l.path === '/api/document-download') && g.vbtns.join(',') === 'Preview,Download,Open',
      'a job picture with no size → no request; Preview, Download and Open', { g, dd: S.log.filter(l => l.path === '/api/document-download').length });
    const wideCap = await capLayout(page, '#av .mpv-in-cap');
    ok(wideCap && wideCap.rowW > 480 && wideCap.bs.length === 3 && wideCap.bs.every(b => Math.abs(b.top - wideCap.bs[0].top) <= 1)
      && wideCap.bs[0].top < wideCap.whatBottom && wideCap.bs[0].bottom > wideCap.whatTop,
      'L2: on a wide screen a caption row stays one line: name and size, then the buttons beside them', wideCap);
    // A later file of the same answer (auto false): its caption row only, but with its size and
    // pages, read from its details; no part.
    const parts11 = partsAsked(11).length;
    await inl('a11b', { from: 'library', id: 11, kind: 'pdf', title: 'Stand-in site report', auto: false });
    await page.waitForFunction(() => /pages/.test(document.querySelector('#a11b .mpv-in-what').textContent), null, { timeout: 10000 }).catch(() => {});
    const later = await page.evaluate(() => ({ cap: document.querySelector('#a11b .mpv-in-what').textContent, pic: Boolean(document.querySelector('#a11b .mpv-in-pic')) }));
    ok(later.cap === cap11 && !later.pic && partsAsked(11).length === parts11,
      'V5: a later file\'s caption row (auto false) says its size and pages as the first file\'s does, and nothing of the file is fetched', later);
    // A CSV's and a workbook's first lines: a small table, as in the reader.
    await inl('a59', { from: 'library', id: 59, kind: 'csv', title: 'Stand-in base course quantities.csv' });
    await inl('a60', { from: 'library', id: 60, kind: 'csv', title: 'Stand-in long quantities.csv' });
    await inl('a62', { from: 'library', id: 62, kind: 'xlsx', title: 'Stand-in bid' });
    await inl('a65', { from: 'library', id: 65, kind: 'xlsx', title: 'Stand-in two sheets' });
    await page.waitForFunction(() => ['#a59', '#a60', '#a62', '#a65'].every(k => document.querySelector(k + ' .mpv-in-head')), null, { timeout: 10000 }).catch(() => {});
    const heads = await page.evaluate(() => ['#a59', '#a60', '#a62', '#a65'].map(k => {
      const h = document.querySelector(k + ' .mpv-in-head');
      if (!h) return null;
      return { rows: Array.from(h.querySelectorAll('tr')).map(r => Array.from(r.cells).map(c => c.tagName + ':' + c.textContent)),
        sheet: (h.querySelector('.mpv-in-sheet') || {}).textContent || null, note: (h.querySelector('.mpv-in-note') || {}).textContent || null,
        text: h.textContent };
    }));
    ok(heads[0] && heads[0].rows.length === 6 && heads[0].rows[0].join('|') === 'TH:Item|TH:Description|TH:Unit|TH:Quantity|TH:Unit price|TH:Amount'
      && heads[0].rows[2].join('|') === 'TD:2|TD:Geotextile fabric|TD:SY|TD:10000|TD:1.50|TD:15000.00' && heads[0].text.indexOf(',') < 0,
      'V6: a CSV\'s first lines under an answer: a table of its rows, no comma lines', heads[0]);
    ok(heads[1] && heads[1].rows.length >= 3 && heads[1].rows.every(r => r.length === 6) && heads[1].rows[heads[1].rows.length - 1][5] === 'TD:100.00',
      '  a row the 300-character cut broke is left out: every row whole', heads[1]);
    ok(heads[2] && heads[2].sheet === 'Costs' && heads[2].rows.map(r => r.join('|')).join(';') === 'TH:Item|TH:Qty|TH:Amount;TD:Stand-in pipe|TD:4|TD:1,200.00'
      && heads[2].note === 'Values as last saved in Excel \u2014 no formulas or formatting.' && heads[2].text.indexOf('Sheet:') < 0 && heads[2].text.indexOf(' | ') < 0,
      'V6: a workbook\'s: its sheet\'s name over a table of its cells, the Excel note under it; no "Sheet:" or " | "', heads[2]);
    ok(heads[3] && heads[3].sheet === 'Small' && heads[3].rows.map(r => r.join('|')).join(';') === 'TH:Area|TH:Tons;TD:North lot|TD:120',
      '  a workbook whose first lines run into its next sheet: the first sheet\'s table only', heads[3]);
    // The first lines of a text file.
    await inl('a52', { from: 'library', id: 52, kind: 'txt', title: 'Stand-in notes' });
    await page.waitForSelector('#a52 .mpv-in-head', { timeout: 10000 }).catch(() => {});
    ok(await page.evaluate(() => (document.querySelector('#a52 .mpv-in-head') || {}).textContent) === 'Stand-in notes, the first lines kept for Mathis.', 'a text file: its first lines');
    // drop() takes its picture away and revokes its address.
    const u = await page.evaluate(() => { const i = document.querySelector('#a11 .mpv-in-pic img'); const s = i.src; window.h_a11.drop(); return s; });
    ok(await page.evaluate(u => window.__revoked.indexOf(u) >= 0 && !document.querySelector('#a11 .mpv-in-pic'), u), 'drop() removes the picture and revokes its address');
    await endChecks(page, 'P9 console');
    await ctx.close();
    // On a division page (not the Mathis page): a caption row, no frame.
    const dctx = await ctxFor('desktop');
    const dp = await harness(dctx, 'division');
    S.log.length = 0;
    await dp.evaluate(() => {
      const b = document.createElement('div');
      b.id = 'd11';
      document.getElementById('log').appendChild(b);
      window.MathisPreview.inline({ from: 'library', id: 11, kind: 'pdf', title: 'Stand-in site report' }, b, window.makeHost());
    });
    await dp.waitForFunction(() => /3 pages/.test(document.querySelector('#d11 .mpv-in-what').textContent), null, { timeout: 10000 }).catch(() => {});
    await dp.waitForTimeout(500);
    g = await dp.evaluate(() => ({ frames: window.__frames.length, pics: document.querySelectorAll('#d11 .mpv-in-pic').length, panel: document.getElementById('d11').classList.contains('mpv-in-panel') }));
    ok(g.frames === 0 && g.pics === 0 && !partsAsked(11).length && g.panel, 'on a division page: a caption row, no frame, no part fetched', g);
    await endChecks(dp, 'P9 division');
    await dctx.close();
    // Data Saver: nothing at all.
    const sctx = await ctxFor('desktop', { init: { saveData: true } });
    const sp = await harness(sctx);
    S.log.length = 0;
    await sp.evaluate(() => {
      const b = document.createElement('div');
      document.getElementById('log').appendChild(b);
      window.MathisPreview.inline({ from: 'library', id: 11, kind: 'pdf', title: 'Stand-in site report' }, b, window.makeHost());
    });
    await sp.waitForTimeout(800);
    ok(!libRequests().length, 'with Data Saver on, an inline preview fetches nothing', libRequests().map(l => l.url));
    await sctx.close();
  });

  await section('P9b on a touch phone no PDF page is drawn under an answer: a caption row, nothing fetched; a picture still is', async () => {
    S.cors = true;
    const ctx = await ctxFor('phone390');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    S.log.length = 0;
    S.bucketLog.length = 0;
    await page.evaluate(n => {
      for (const [id, spec] of [['t11', { from: 'library', id: 11, kind: 'pdf', title: 'Stand-in site report' }],
        ['tv1', { from: 'vault', link: { kind: 'vault', division: 'stand_in_division', id: 'v1' }, name: 'stand-in-contract.pdf', sizeBytes: n }],
        ['t41', { from: 'library', id: 41, kind: 'image', title: 'Stand-in small picture' }]]) {
        const b = document.createElement('div');
        b.id = id;
        document.getElementById('log').appendChild(b);
        window.MathisPreview.inline(spec, b, window.makeHost());
      }
    }, S.vault.get('v1').bytes.length);
    await page.waitForFunction(() => { const i = document.querySelector('#t41 .mpv-in-pic img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(500);
    const g = await page.evaluate(() => ({ pdfPics: document.querySelectorAll('#t11 .mpv-in-pic, #tv1 .mpv-in-pic').length, frames: window.__frames.length,
      cap: document.querySelector('#t11 .mpv-in-what').textContent, btns: Array.from(document.querySelectorAll('#t11 .mpv-in-cap button')).map(b => b.textContent),
      vbtns: Array.from(document.querySelectorAll('#tv1 .mpv-in-cap button')).map(b => b.textContent), pic: Boolean(document.querySelector('#t41 .mpv-in-pic img')) }));
    ok(g.pdfPics === 0 && g.frames === 0 && !partsAsked(11).length && !S.log.some(l => l.path === '/api/document-download') && !S.bucketLog.length
      && /3 pages/.test(g.cap) && g.btns.join(',') === 'Preview,Download' && g.vbtns.join(',') === 'Preview,Download,Open',
      'a library PDF and a job PDF: caption rows with Preview, no frame, no part, no signed address asked', { g, parts: partsAsked(11) });
    ok(g.pic, 'a small picture is still shown with no tap', g);
    await endChecks(page, 'P9b');
    await ctx.close();
  });

  // P11 ─────────────────────────────────────────────────────────────────────
  /* WCAG contrast of the computed colours, the sub-line's opacity blended in. */
  const contrastIn = page => page.evaluate(() => {
    const rgb = s => (s.match(/[\d.]+/g) || []).map(Number);
    const lum = c => { const a = c.slice(0, 3).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]; };
    const ratio = (f, b) => { const x = lum(f), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const bg = rgb(getComputedStyle(document.querySelector('.mpv-top')).backgroundColor);
    const t = rgb(getComputedStyle(document.querySelector('.mpv-title')).color);
    const sEl = document.querySelector('.mpv-sub');
    const s = rgb(getComputedStyle(sEl).color), op = Number(getComputedStyle(sEl).opacity);
    const sb = s.slice(0, 3).map((v, i) => v * op + bg[i] * (1 - op));
    const dl = getComputedStyle(document.querySelector('.mpv-top .mpv-dl'));
    const css = getComputedStyle(document.documentElement);
    const probe = document.createElement('div');
    document.body.appendChild(probe);
    probe.style.color = css.getPropertyValue('--green').trim(); const green = getComputedStyle(probe).color;
    probe.style.color = css.getPropertyValue('--accent').trim(); const accent = getComputedStyle(probe).color;
    probe.remove();
    return { title: ratio(t, bg), sub: ratio(sb, bg), border: dl.borderTopColor, green, accent };
  });
  await section('P11 the floating panel on a dark division page laid out 510 px wide on a 390 px phone', async () => {
    const ctx = await ctxFor('phone390');
    const page = await harness(ctx, 'division');
    if (!await loaded(page)) return;
    const vp = await page.evaluate(() => ({ vv: visualViewport.width, layout: Math.max(innerWidth, document.documentElement.scrollWidth) }));
    ok(vp.vv === 390 && vp.layout > 500, 'the stub reproduces the job pages: a 390 px screen, a layout over 500 px wide', vp);
    // L2: in the floating panel a job file's caption row gives its name and size a line of their
    // own, then Preview, Download and Open together on one row, each at least 40 px tall.
    await page.evaluate(spec => {
      const b = document.createElement('div');
      b.id = 'capv1';
      document.getElementById('log').appendChild(b);
      window.MathisPreview.inline(spec, b, window.makeHost());
    }, vault('v1', 'stand-in-contract.pdf', pdfs.text3.length));
    await page.waitForFunction(() => document.querySelectorAll('#capv1 .mpv-in-cap button:not([hidden])').length === 3, null, { timeout: 10000 }).catch(() => {});
    const cap = await capLayout(page, '#capv1 .mpv-in-cap');
    await shot(page, 'p11-panel-caption');
    ok(cap && cap.rowW <= 480 && cap.bs.map(b => b.t).join(',') === 'Preview,Download,Open' && cap.bs.every(b => b.top >= cap.whatBottom)
      && cap.bs.every(b => Math.abs(b.top - cap.bs[0].top) <= 1) && cap.bs.every(b => b.h >= 40 && b.right <= cap.rowR + 0.5),
      'L2: the panel\'s caption row: name and size on their own line, then Preview, Download and Open together on one row, each at least 40 px', cap);
    const res = await openVia(page, { from: 'library', id: 11, title: 'Stand-in site report', kind: 'pdf' });
    await drawn(page, 1);
    const g = await page.evaluate(() => {
      const vv = visualViewport;
      const out = [];
      for (const e of document.querySelectorAll('.mpv-root button, .mpv-root .mpv-ind, .mpv-root .mpv-title')) {
        if (e.hidden || e.closest('[hidden]') || !e.getClientRects().length) continue;
        const r = e.getBoundingClientRect();
        const x0 = r.left - vv.offsetLeft, y0 = r.top - vv.offsetTop;
        out.push({ k: e.getAttribute('aria-label') || e.textContent.slice(0, 20), inside: x0 >= -0.5 && y0 >= -0.5 && x0 + r.width <= vv.width + 0.5 && y0 + r.height <= vv.height + 0.5 });
      }
      const p = document.getElementById('mathis-panel').getBoundingClientRect();
      const at = document.elementFromPoint(p.left + p.width / 2, p.top + p.height / 2);
      const root = document.querySelector('.mpv-root').getBoundingClientRect();
      return { out, covered: Boolean(at && at.closest('.mpv-root')), root: [root.left, root.top, root.width, root.height], vv: [vv.offsetLeft, vv.offsetTop, vv.width, vv.height] };
    });
    await shot(page, 'p11-division-phone');
    ok(res.ok && g.out.length >= 6 && g.out.every(o => o.inside), 'every control lies inside the visual viewport', g.out.filter(o => !o.inside));
    ok(g.root.every((v, i) => Math.abs(v - g.vv[i]) < 1), 'the reader is pinned to the visual viewport, not the 510 px layout', g);
    ok(g.covered, 'the reader covers the floating panel', g.covered);
    // Pinch-zoomed (the page scale set to 2 through the DevTools protocol, as a pinch would):
    // the visual viewport is half the screen, and the reader follows it, then follows it back.
    const cdp = await ctx.newCDPSession(page);
    const fit = () => page.evaluate(() => { const vv = visualViewport; const r = document.querySelector('.mpv-root').getBoundingClientRect();
      return { vv: [vv.offsetLeft, vv.offsetTop, vv.width, vv.height], root: [r.left, r.top, r.width, r.height], scale: vv.scale }; });
    const same = z => z.root.every((v, i) => Math.abs(v - z.vv[i]) < 1);
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
    await page.waitForFunction(() => visualViewport.scale === 2, null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(200);
    const z2 = await fit();
    ok(z2.scale === 2 && z2.vv[2] < 200 && same(z2), 'pinch-zoomed 2x, the reader shrinks with the visual viewport (pinned, not the layout\'s size)', z2);
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
    await page.waitForFunction(() => visualViewport.scale === 1, null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(200);
    const z1 = await fit();
    ok(z1.vv[2] === 390 && same(z1), 'zoomed back, the reader fills the screen again', z1);
    await cdp.detach();
    const c = await contrastIn(page);
    ok(c.title >= 4.5 && c.sub >= 4.5, 'title and sub-line contrast at least 4.5:1 on the dark page', c);
    ok(c.border === c.green && c.border !== c.accent, 'Download\'s border is the page\'s --green, never its violet --accent', c);
    await closeX(page);
    ok(await page.evaluate(() => document.activeElement && document.activeElement.id === 'go' && document.getElementById('mathis-panel').isConnected),
      'it closes back to the panel, focus on its button');
    await endChecks(page, 'P11');
    await ctx.close();
    const wctx = await ctxFor('desktop');
    const wp = await harness(wctx);
    await openVia(wp, { from: 'library', id: 11, title: 'Stand-in site report', kind: 'pdf' });
    const w = await contrastIn(wp);
    ok(w.title >= 4.5 && w.sub >= 4.5 && w.border === w.green, 'on the white Mathis page too: contrast, and its own --green', w);
    await wctx.close();
  });

  // P12 ─────────────────────────────────────────────────────────────────────
  await section('P12 phones: no sideways scroll, the reader fills the screen, controls at least 40 px, the page behind inert and still', async () => {
    let first = true;
    for (const prof of ['phone360', 'phone390', 'phone412']) {
      const ctx = await ctxFor(prof);
      const page = await harness(ctx);
      if (first && !await loaded(page)) { await ctx.close(); return; }
      first = false;
      await page.evaluate(() => {
        for (const [id, spec] of [['p11', { from: 'library', id: 11, kind: 'pdf', title: 'Stand-in site report with a long name that goes on and on' }],
          ['p46', { from: 'library', id: 46, kind: 'image', title: 'Stand-in wide picture with a long name that goes on and on' }],
          ['p51', { from: 'library', id: 51, kind: 'csv', title: 'Stand-in tickets' }]]) {
          const b = document.createElement('div');
          b.id = id;
          document.getElementById('log').appendChild(b);
          window.MathisPreview.inline(spec, b, window.makeHost());
        }
      });
      // A PDF is never drawn inline on a touch screen (P9b): its caption row, and a 5000 x 4000 picture's thumbnail.
      await page.waitForFunction(() => { const i = document.querySelector('#p46 .mpv-in-pic img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 20000 }).catch(() => {});
      await page.waitForFunction(() => /\b3 pages\b/.test((document.querySelector('#p11 .mpv-in-what') || {}).textContent || ''), null, { timeout: 10000 }).catch(() => {});
      const sw = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: innerWidth, pic: Boolean(document.querySelector('#p46 .mpv-in-pic img')),
        pdfPic: Boolean(document.querySelector('#p11 .mpv-in-pic img')), cap: Boolean(document.querySelector('#p11 .mpv-in-cap button')) }));
      ok(sw.pic && !sw.pdfPic && sw.cap && sw.sw <= sw.w, prof + ': inline previews (a wide picture, a PDF\u2019s caption row with a long name) cause no sideways scroll', sw);
      await page.evaluate(() => window.scrollTo(0, 300));
      const inert0 = await page.evaluate(() => Array.from(document.body.children).map(c => c.tagName + '#' + c.id + ':' + c.hasAttribute('inert')));
      await openVia(page, { from: 'library', id: 11, title: 'Stand-in site report', kind: 'pdf' });
      await drawn(page, 1);
      const g = await page.evaluate(() => {
        const vv = visualViewport, root = document.querySelector('.mpv-root').getBoundingClientRect();
        const small = [];
        for (const b of document.querySelectorAll('.mpv-root button')) {
          if (b.hidden || b.closest('[hidden]') || !b.getClientRects().length) continue;
          const r = b.getBoundingClientRect();
          if (r.width < 40 || r.height < 40) small.push((b.getAttribute('aria-label') || b.textContent) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
        }
        return { fill: Math.abs(root.width - vv.width) < 1 && Math.abs(root.height - vv.height) < 1 && Math.abs(root.left - vv.offsetLeft) < 1, small,
          inert: Array.from(document.body.children).filter(c => !c.classList.contains('mpv-root') && !c.classList.contains('mpv-engine') &&
            !/^(SCRIPT|STYLE)$/.test(c.tagName) && !c.hasAttribute('inert')).map(c => c.tagName + '#' + c.id),
          overflow: [document.documentElement.style.overflow, document.body.style.overflow], y: scrollY, phone: document.querySelector('.mpv-root').classList.contains('mpv-phone'),
          navInBottom: Boolean(document.querySelector('.mpv-bottom .mpv-nav')) };
      });
      await shot(page, 'p12-' + prof);
      ok(g.fill && g.phone && g.navInBottom, prof + ': the reader fills the visual viewport, page controls in a bottom bar', g);
      ok(!g.small.length, prof + ': every control is at least 40 x 40 px', g.small);
      ok(!g.inert.length && g.overflow.join(',') === 'hidden,hidden', prof + ': the page behind is inert and does not scroll', g);
      await page.mouse.wheel(0, 600);
      await page.touchscreen.tap(20, 20).catch(() => {});
      await page.waitForTimeout(200);
      ok(await page.evaluate(() => scrollY) === g.y, prof + ': the page behind stays where it was', await page.evaluate(() => scrollY));
      if (await readerOpen(page)) await closeX(page);
      const inert1 = await page.evaluate(() => Array.from(document.body.children).map(c => c.tagName + '#' + c.id + ':' + c.hasAttribute('inert')));
      const ov = await page.evaluate(() => [document.documentElement.style.overflow, document.body.style.overflow, scrollY]);
      ok(JSON.stringify(inert1) === JSON.stringify(inert0) && ov[0] === '' && ov[1] === '' && ov[2] === g.y, prof + ': after closing, inert and overflow are exactly as before', { inert0, inert1, ov });
      await endChecks(page, 'P12 ' + prof);
      await ctx.close();
    }
  });

  // P14 ─────────────────────────────────────────────────────────────────────
  await section('P14 the engine cannot load (vendor without ACAO, or hanging): the text within 15 s, engine:"failed" kept', async () => {
    for (const [what, set, openMs] of [['served without ACAO', () => { S.vendorNoAcao = true; }, 0], ['hanging', () => { S.vendorHang = true; }, 4000]]) {
      const ctx = await ctxFor('desktop');
      const page = await harness(ctx);
      if (!await loaded(page)) { await ctx.close(); return; }
      if (openMs) await page.evaluate(ms => { window.MathisPreview.config.openMs = ms; }, openMs);
      set();
      const t0 = Date.now();
      const res = await openVia(page, { from: 'library', id: 11, title: 'Stand-in site report', kind: 'pdf' });
      await page.waitForSelector('.mpv-text', { timeout: 15000 }).catch(() => {});
      const t = Date.now() - t0;
      S.vendorNoAcao = false;
      S.vendorHang = false;
      const g = await page.evaluate(() => ({ text: Boolean(document.querySelector('.mpv-text')) && document.querySelector('.mpv-text').textContent.indexOf('Made-up line') >= 0,
        sub: document.querySelector('.mpv-sub').textContent, notes: window.__notes.map(n => n[1]), frames: document.querySelectorAll('iframe').length }));
      ok(g.text && t < 15000, what + ': the stored text within 15 s (' + t + ' ms)', g);
      ok(g.sub.indexOf('Pages can\u2019t be drawn on this device \u2014 this is the text read from the file') >= 0, what + ': it says why', g.sub);
      ok(g.notes.length && g.notes[g.notes.length - 1].engine === 'failed' && g.frames === 0, what + ': engine:"failed" in the kept digest, the frame gone', g);
      ok(res.ok === true && res.error === 'engine', what + ': open() resolves with the text shown', res);
      await endChecks(page, 'P14 ' + what);
      await ctx.close();
    }
    // With no stored text: the reason and Download, never a spinner.
    const c2 = await ctxFor('desktop');
    const p2 = await harness(c2);
    S.vendorNoAcao = true;
    const r2 = await openVia(p2, { from: 'library', id: 81, title: 'Stand-in thirty pages', kind: 'pdf' });
    S.vendorNoAcao = false;
    const m = await p2.evaluate(() => ({ msg: (document.querySelector('.mpv-msg') || {}).textContent, dl: Boolean(document.querySelector('.mpv-msg .mpv-dl')) }));
    ok(!r2.ok && m.msg && m.msg.indexOf('Pages can\u2019t be drawn on this device. Download the file to see it.') === 0 && m.dl, 'with no stored text: the reason and Download', m);
    await c2.close();
  });

  // Security ────────────────────────────────────────────────────────────────
  await section('S1 S4 HTML stored as a PDF is refused (also a failed row); an HTML polyglot reaches only pdf.js in the frame', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    for (const [id, what] of [[91, 'S1: HTML with no %PDF- in its first KB'], [94, 'S4: a failed row with HTML bytes and kind pdf']]) {
      const f0 = await page.evaluate(() => window.__frames.length);
      const res = await openVia(page, { from: 'library', id, kind: 'pdf', title: 'Stand-in ' + id });
      const g = await page.evaluate(f0 => ({ msg: (document.querySelector('.mpv-msg') || {}).textContent, dl: Boolean(document.querySelector('.mpv-msg .mpv-dl')),
        frames: window.__frames.length - f0 }), f0);
      ok(!res.ok && g.msg && g.msg.indexOf('This file is not a PDF by its contents, so it is not shown here.') === 0 && g.dl && g.frames === 0,
        what + ' is refused before any frame, Download offered', g);
      await closeX(page);
    }
    const f0 = await page.evaluate(() => window.__frames.length);
    const s0 = await page.evaluate(() => window.__sent.length);
    const res = await openVia(page, { from: 'library', id: 92, kind: 'pdf', title: 'Stand-in polyglot' });
    await page.waitForTimeout(800);
    const g = await page.evaluate(([f0, s0]) => ({ frames: window.__frames.length - f0, sent: window.__sent.slice(s0).map(m => m.t + ':' + (m.len || 0)),
      msg: (document.querySelector('.mpv-msg') || {}).textContent, imgs: document.querySelectorAll('.mpv-root img').length }), [f0, s0]);
    ok(g.frames === 1 && g.sent[0] === 'open:' + S.docs.get(92).bytes.length, 'the polyglot (%PDF- at byte ' + S.docs.get(92).bytes.indexOf('%PDF-') + ') goes only to pdf.js in the frame', g);
    ok(!res.ok && g.msg && g.msg.indexOf('This PDF could not be opened here.') === 0 && g.imgs === 0, '… which cannot open it: a message, nothing shown', g);
    await closeX(page);
    await endChecks(page, 'S1');
    await ctx.close();
  });

  await section('S1b a real PDF with JavaScript actions, a javascript: link, an HTML attachment and HTML after %%EOF', async () => {
    const ctx = await ctxFor('desktop');
    let popups = 0, dialogs = 0;
    ctx.on('page', () => { popups++; });
    const page = await harness(ctx);
    page.on('dialog', d => { dialogs++; d.dismiss().catch(() => {}); });
    if (!await loaded(page)) return;
    popups = 0;
    const g0 = await page.evaluate(() => window.__got.length);
    const res = await openVia(page, { from: 'library', id: 93, kind: 'pdf', title: 'Stand-in hostile pdf' });
    await drawn(page, 1);
    await page.click('.mpv-page[data-page="1"]', { position: { x: 120, y: 160 } }).catch(() => {});
    await page.waitForTimeout(1200);
    const g = await page.evaluate(g0 => ({ got: window.__got.slice(g0).map(m => ({ t: m.t, head: m.head })), loads: window.__frames.map(f => f.loads) }), g0);
    ok(res.ok && await darkFrac(page, '.mpv-page[data-page="1"] img') > 0.004, 'it renders');
    ok(popups === 0 && dialogs === 0, 'no popup, page or dialog opens', { popups, dialogs });
    ok(g.loads.length === 1 && g.loads[0] === 1, 'the frame loaded exactly one document', g.loads);
    ok(g.got.length >= 2 && g.got.every(m => m.t === 'opened' || (m.t === 'page' && m.head && m.head[0] === 0xff && m.head[1] === 0xd8 && m.head[2] === 0xff)),
      'the page got only "opened" and "page" messages, every picture starting FF D8 FF', g.got);
    await closeX(page);
    await endChecks(page, 'S1b');
    await ctx.close();
  });

  await section('S7 inside the frame: no storage, no fetch (CSP), no reach into the page, an opaque origin', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    await openVia(page, { from: 'library', id: 11, kind: 'pdf', title: 'Stand-in site report' });
    await drawn(page, 1);
    const fr = await rendererFrame(page);
    const n0 = S.log.filter(l => l.path === '/blank.html').length;
    const g = fr ? await fr.evaluate(async u => {
      const out = { origin: String(self.origin) };
      try { localStorage.getItem('fct_token'); out.ls = 'read'; } catch (e) { out.ls = e.name; }
      try { await fetch(u); out.fetch = 'fetched'; } catch (e) { out.fetch = e.name; }
      try { out.parent = String(window.parent.document.title); } catch (e) { out.parent = e.name; }
      try { out.cookie = document.cookie; } catch (e) { out.cookie = e.name; }
      return out;
    }, APP + '/blank.html') : null;
    ok(g && g.origin === 'null', 'the frame has an opaque origin', g);
    ok(g && g.ls === 'SecurityError' && g.cookie === 'SecurityError', 'localStorage and cookies throw inside the frame', g);
    ok(g && g.fetch === 'TypeError' && S.log.filter(l => l.path === '/blank.html').length === n0, 'a fetch from the frame is refused by its CSP and never sent', g);
    ok(g && g.parent === 'SecurityError', 'the frame cannot reach into the page', g);
    await closeX(page);
    await endChecks(page, 'S7');
    await ctx.close();
  });

  await section('S9 messages forged from inside the frame over its own port are ignored; a second hello is ignored', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    await openVia(page, { from: 'library', id: 21, kind: 'pdf', title: 'Stand-in long submittal' });
    await drawn(page, 1);
    const fr = await rendererFrame(page);
    const size = S.docs.get(21).meta.sizeBytes;
    // A real request over the captured port is answered: the port is the frame's own.
    await fr.evaluate(() => window.__port.postMessage({ t: 'want', begin: 2 * 1048576, end: 2 * 1048576 + 100 }));
    await page.waitForTimeout(500);
    ok(partsAsked(21).indexOf(1) >= 0, 'control: a well-formed request over the captured port is answered (part 1 fetched)', partsAsked(21));
    const n0 = libRequests().length;
    const st0 = await page.evaluate(() => ({ urls: window.__urls.length, srcs: Array.from(document.querySelectorAll('.mpv-page img')).map(i => i.src).join(',') }));
    await fr.evaluate(sz => {
      const p = window.__port;
      const bad = [[-1, 100], [0, sz + 1], [sz - 10, sz + 9 * 1048576], [0, 9 * 1048576], [NaN, 10], ['0', '10'], [0.5, 10], [10, 10], [4194304, 4194304 + 8 * 1048576 + 1], [Infinity, 1]];
      for (const [b, e] of bad) p.postMessage({ t: 'want', begin: b, end: e });
      const html = () => new TextEncoder().encode('<html><script>parent.__pwned=1</script></html>').buffer;
      for (let job = 0; job < 40; job++) {
        p.postMessage({ t: 'page', job, page: 0, w: 10, h: 10, data: html() });
        p.postMessage({ t: 'page', job, page: 99, w: 10, h: 10, data: html() });
        p.postMessage({ t: 'page', job, page: 1, w: 10, h: 10, data: html() });
        p.postMessage({ t: 'page', job, page: 1, w: 10, h: 10, data: 'data:text/html,<b>x</b>' });
        p.postMessage({ t: 'page', job, page: 1, w: 1e9, h: 10, data: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]).buffer });
      }
      p.postMessage({ t: 'opened', pages: 99, w1: 1, h1: 1 });
      p.postMessage({ t: 'fail', code: 'xss' });
      p.postMessage('just a string');
    }, size);
    await page.waitForTimeout(1000);
    const st1 = await page.evaluate(() => ({ urls: window.__urls.length, srcs: Array.from(document.querySelectorAll('.mpv-page img')).map(i => i.src).join(','),
      ind: document.querySelector('.mpv-ind span').textContent, open: Boolean(document.querySelector('.mpv-root')), msg: Boolean(document.querySelector('.mpv-msg')) }));
    ok(libRequests().length === n0, 'out-of-range, oversized, NaN, string and empty ranges fetch nothing', libRequests().slice(n0).map(l => l.url));
    ok(st1.urls === st0.urls && st1.srcs === st0.srcs, 'pages for page 0, past the count, not JPEG, or too wide show nothing', { st0, st1 });
    ok(st1.ind === '1 / 3' && st1.open && !st1.msg, 'a second "opened" and an unknown failure change nothing', st1);
    // A second hello with a new port, posted to the frame by the page: the frame keeps its first port.
    await page.evaluate(() => {
      const f = document.querySelector('iframe.mpv-engine');
      const ch = new MessageChannel();
      window.__evil = [];
      ch.port1.onmessage = e => window.__evil.push(e.data && e.data.t);
      f.contentWindow.postMessage({ t: 'hello', v: 1 }, '*', [ch.port2]);
    });
    await page.waitForTimeout(300);
    await page.keyboard.press('PageDown');
    await drawn(page, 2);
    ok(await page.evaluate(() => window.__evil.length) === 0, 'after a second hello the frame still answers over its first port only', await page.evaluate(() => window.__evil));
    // A forged answer to a real request, sent before the real one: HTML bytes for the page being
    // drawn, with the right job and page. Only a JPEG is taken, so the real picture still shows.
    await fr.evaluate(() => {
      window.__forged = 0;
      const html = new TextEncoder().encode('<html><script>parent.__pwned=1</script></html>');
      window.__port.addEventListener('message', e => {
        const m = e.data;
        if (!m || m.t !== 'render') return;
        window.__forged++;
        window.__port.postMessage({ t: 'page', job: m.job, page: m.page, w: 100, h: 100, data: html.slice().buffer });
      });
    });
    const src2 = await page.evaluate(() => document.querySelector('.mpv-page[data-page="2"] img').src);
    await page.keyboard.press('+');
    let redrawn = true;
    await page.waitForFunction(s => {
      const i = document.querySelector('.mpv-page[data-page="2"] img');
      return Boolean(i && i.src !== s && i.complete && i.naturalWidth > 0);
    }, src2, { timeout: 10000 }).catch(() => { redrawn = false; });
    const forged = await fr.evaluate(() => window.__forged);
    ok(forged > 0, 'control: a forged answer raced each request to draw', forged);
    ok(redrawn, 'a forged answer that is not a JPEG is not taken: the zoomed page shows the real picture', { redrawn, forged });
    await closeX(page);
    await endChecks(page, 'S9');
    await ctx.close();
  });

  await section('S11 a same-origin signed address is never framed', async () => {
    const ctx = await ctxFor('desktop', { init: { viewer: true } });
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    ok(await page.evaluate(u => window.MathisPreview._test.viewerFrameOk(u, { contentType: 'application/pdf', inline: true }), APP + '/b/v7') === false &&
      await page.evaluate(u => window.MathisPreview._test.viewerFrameOk(u, { contentType: 'application/pdf', inline: true }), BUCKET + '/b/v1') === true,
      'the viewer frame is allowed for the bucket\'s origin only, never this page\'s');
    await page.evaluate(() => { const c = window.MathisPreview._test.cors; c.fails = 2; c.since = Date.now(); });
    await openVia(page, vault('v7', 'stand-in-same-origin.pdf', 3000));
    let g = await page.evaluate(() => ({ viewer: document.querySelectorAll('.mpv-viewer').length, msg: (document.querySelector('.mpv-msg') || {}).textContent }));
    ok(g.viewer === 0 && g.msg && g.msg.indexOf('On this device this file opens in a new tab.') === 0, 'with no CORS believed, a same-origin address is not framed', g);
    await closeX(page);
    await page.evaluate(() => { const c = window.MathisPreview._test.cors; c.fails = 0; c.since = 0; });
    await openVia(page, vault('v7', 'stand-in-same-origin.pdf', 3000));
    await drawn(page, 1);
    g = await page.evaluate(() => ({ viewer: document.querySelectorAll('.mpv-viewer').length, frames: window.__frames.map(f => f.cls) }));
    ok(g.viewer === 0, 'fetched instead, and drawn by the engine', g);
    await closeX(page);
    await endChecks(page, 'S11');
    await ctx.close();
  });

  await section('S14 the frame navigated to another origin: removed, sent nothing more; the next document gets a fresh frame', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    S.navLog.length = 0;
    await openVia(page, { from: 'library', id: 81, kind: 'pdf', title: 'Stand-in thirty pages' });
    await drawn(page, 1);
    const fr = await rendererFrame(page);
    const s0 = await page.evaluate(() => window.__sent.length);
    await fr.evaluate(u => { setTimeout(() => { location.href = u; }, 0); }, BUCKET + '/nav.html').catch(() => {});
    await page.waitForFunction(() => !document.querySelector('iframe.mpv-engine'), null, { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(1000);
    const g = await page.evaluate(s0 => ({ frames: document.querySelectorAll('iframe').length, loads: window.__frames.map(f => f.loads),
      sent: window.__sent.slice(s0).map(m => m.t), msg: (document.querySelector('.mpv-msg') || {}).textContent }), s0);
    ok(g.frames === 0 && g.loads[0] === 2, 'the frame that loaded a second document is removed', g);
    ok(g.sent.every(t => t === 'close') && !S.navLog.length && !S.bucketLog.some(l => l.url.indexOf('/log') === 0),
      'nothing more is sent to it (the new document received nothing)', { sent: g.sent, nav: S.navLog });
    ok(g.msg && g.msg.indexOf('The preview stopped. Download the file to see it.') === 0, 'the reader says the preview stopped, with Download', g.msg);
    const s1 = await page.evaluate(() => window.__sent.length);
    await openEval(page, { from: 'library', id: 95, kind: 'pdf', title: 'Stand-in second document' });
    await drawn(page, 1);
    const h = await page.evaluate(s1 => ({ frames: window.__frames.map(f => f.loads), sent: window.__sent.slice(s1).filter(m => m.t === 'open' || m.t === 'range').map(m => m.t + ':' + m.len) }), s1);
    ok(h.frames.length === 2 && h.frames[1] === 1 && h.sent.length === 1 && h.sent[0] === 'open:' + S.docs.get(95).bytes.length,
      'the next document gets a fresh frame that receives only its own bytes', h);
    await closeX(page);
    await ctx.close();
  });

  // Memory ──────────────────────────────────────────────────────────────────
  await section('M1 M2 closing revokes every address the reader made and removes its frame; inline previews: at most 12, all revoked on close', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    await openVia(page, { from: 'library', id: 11, kind: 'pdf', title: 'Stand-in site report' });
    for (let k = 1; k <= 3; k++) { await drawn(page, k); if (k < 3) await page.keyboard.press('PageDown'); }
    await page.keyboard.press('+');
    await page.waitForTimeout(800);
    await closeX(page);
    await openVia(page, { from: 'library', id: 41, kind: 'image', title: 'Stand-in small picture' });
    await drawn(page, 1);
    await openEval(page, { from: 'library', id: 71, kind: 'plans', title: 'Stand-in plan set' });
    await drawn(page, 1);
    await closeX(page);
    let g = await page.evaluate(() => ({ made: window.__urls.length, live: window.__urls.filter(u => window.__revoked.indexOf(u.u) < 0).map(u => u.type),
      frames: document.querySelectorAll('iframe').length }));
    ok(g.made >= 6 && !g.live.length && g.frames === 0, 'M1: after closing, every object URL the reader made is revoked and no frame is left', g);
    // M2: 14 inline pictures: at most 12 alive; close({ inline: true }) revokes them all.
    await page.evaluate(() => {
      for (let i = 0; i < 14; i++) {
        const b = document.createElement('div');
        b.className = 'm2';
        document.getElementById('log').appendChild(b);
        window.MathisPreview.inline({ from: 'library', id: i % 2 ? 41 : 42, kind: 'image', title: 'Stand-in ' + i }, b, window.makeHost());
      }
    });
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.m2 .mpv-in-what')).every(w => / KB/.test(w.textContent)), null, { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(1500);
    g = await page.evaluate(u0 => ({ imgs: document.querySelectorAll('.m2 .mpv-in-pic img').length, live: window.__urls.filter(u => window.__revoked.indexOf(u.u) < 0).length }));
    ok(g.imgs === 12 && g.live === 12, 'M2: of 14 inline pictures, 12 stay alive, the oldest given back', g);
    await page.evaluate(() => window.MathisPreview.close({ inline: true }));
    g = await page.evaluate(() => ({ imgs: document.querySelectorAll('.mpv-in-pic').length, live: window.__urls.filter(u => window.__revoked.indexOf(u.u) < 0).length,
      caps: document.querySelectorAll('.m2 .mpv-in-cap').length }));
    ok(g.imgs === 0 && g.live === 0 && g.caps === 14, 'M2: New conversation (close({ inline: true })) revokes every inline picture; caption rows stay', g);
    await endChecks(page, 'M1 M2');
    await ctx.close();
  });

  await section('M3 scrolling a 30-page PDF: at most 6 pictures alive, memory at page 30 within 15 % of page 5', async () => {
    // A browser of its own, so what earlier sections left behind is not in the sums.
    const tag3 = tag + '-m3';
    const own = await pw.chromium.launch(Object.assign({}, launch, { args: [tag3] }));
    const ctx = await ctxFor('desktop', { browser: own });
    const page = await harness(ctx);
    if (!await loaded(page)) { await own.close(); return; }
    const t0 = Date.now();
    /* What is kept, not what the browser would give back when memory is short: garbage
     * collected, then the signal a phone sends when memory runs low (it empties the decoded
     * picture cache, which otherwise grows about 6 MB a page on this desktop until its budget). */
    const settle = async () => {
      const s = await ctx.newCDPSession(page);
      await s.send('HeapProfiler.collectGarbage');
      await s.send('Memory.simulatePressureNotification', { level: 'critical' });
      const fr = await rendererFrame(page);
      if (fr) {
        try {
          const fs2 = await ctx.newCDPSession(fr);
          await fs2.send('HeapProfiler.collectGarbage');
          await fs2.send('Memory.simulatePressureNotification', { level: 'critical' });
        } catch (e) { /* the frame shares the page's process */ }
      }
      await page.waitForTimeout(700);
    };
    await openVia(page, { from: 'library', id: 81, kind: 'pdf', title: 'Stand-in thirty pages' });
    await drawn(page, 1);
    let most = 0;
    const step = async k => {
      await page.keyboard.press('PageDown');
      await page.waitForFunction(k => document.querySelector('.mpv-ind span').textContent === k + ' / 30', k, { timeout: 5000 });
      await drawn(page, k);
      most = Math.max(most, await page.evaluate(() => document.querySelectorAll('.mpv-page img').length));
    };
    for (let k = 2; k <= 5; k++) await step(k);
    const t5 = Date.now();
    await settle();
    const m5 = pss(procTree(browserPid(tag3)));
    for (let k = 6; k <= 30; k++) await step(k);
    const t30 = Date.now();
    await settle();
    const m30 = pss(procTree(browserPid(tag3)));
    console.log('    PSS at page 5 ' + m5.totalMB + ' MB, at page 30 ' + m30.totalMB + ' MB; most pictures alive ' + most +
      '; pages 1-5 in ' + (t5 - t0) + ' ms, 6-30 in ' + (t30 - t5) + ' ms');
    ok(most <= 6, 'at most 6 page pictures alive at any step', most);
    ok(t30 - t5 < 12000, 'pages 6-30 come in under 12 s: no page waits a second for an idle moment (' + (t30 - t5) + ' ms)', t30 - t5);
    ok(Math.abs(m30.totalMB - m5.totalMB) <= 0.15 * m5.totalMB, 'memory kept plateaus: page 30 within 15 % of page 5 (after GC and a low-memory signal)', { m5, m30 });
    const live = await page.evaluate(() => window.__urls.filter(u => window.__revoked.indexOf(u.u) < 0).length);
    ok(live <= 6, 'and at most 6 object URLs alive', live);
    await closeX(page);
    await endChecks(page, 'M3');
    await ctx.close();
    await own.close();
  });

  await section('M4 on a phone, a 25 MP request is drawn at a lower DPR; a zoom past the budget is refused', async () => {
    const ctx = await ctxFor('phone390');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    await openVia(page, { from: 'library', id: 82, kind: 'pdf', title: 'Stand-in tall page' });
    await drawn(page, 1);
    const w0 = await page.evaluate(() => document.querySelector('.mpv-page[data-page="1"]').offsetWidth);
    for (let i = 0; i < 3; i++) { await page.click('.mpv-root [aria-label="Zoom in"]'); await page.waitForTimeout(150); }
    await page.waitForFunction(w0 => {
      const b = document.querySelector('.mpv-page[data-page="1"]'), i = b.querySelector('img');
      return b.offsetWidth >= w0 * 2.9 && i && i.complete && i.naturalWidth > b.offsetWidth;
    }, w0, { timeout: 20000 }).catch(() => {});
    const g = await page.evaluate(() => {
      const b = document.querySelector('.mpv-page[data-page="1"]'), i = b.querySelector('img');
      return { cssW: b.offsetWidth, cssH: b.offsetHeight, w: i ? i.naturalWidth : 0, h: i ? i.naturalHeight : 0, dpr: devicePixelRatio };
    });
    const asked = g.cssW * g.cssH * 4;
    ok(asked > 20e6 && g.w * g.h <= 8.4e6 && g.w / g.cssW < 2 && g.w / g.cssW > 1, 'zoomed 3x, ' + (asked / 1e6).toFixed(1) + ' MP at DPR 2 is drawn within 8 MP at DPR ' + (g.w / g.cssW).toFixed(2), g);
    await closeX(page);
    await openVia(page, { from: 'library', id: 83, kind: 'pdf', title: 'Stand-in very long page' });
    await drawn(page, 1, 30000);
    const a = await page.evaluate(() => document.querySelector('.mpv-page[data-page="1"]').offsetWidth);
    await page.click('.mpv-root [aria-label="Zoom in"]');
    const b = await page.evaluate(() => document.querySelector('.mpv-page[data-page="1"]').offsetWidth);
    await page.click('.mpv-root [aria-label="Zoom in"]');
    const c = await page.evaluate(() => ({ w: document.querySelector('.mpv-page[data-page="1"]').offsetWidth, line: document.querySelector('.mpv-line').textContent }));
    ok(Math.abs(b / a - 1.5) < 0.02 && c.w === b && c.line === 'That is as close as this device can draw this page.',
      'a 200 in page: 1.5x is drawn, 2x is refused with a sentence', { a, b, c });
    await closeX(page);
    await endChecks(page, 'M4');
    await ctx.close();
  });

  await section('P15 a PDF of 5,000 pages opens, zooms and pages without holding the page', async () => {
    const ctx = await ctxFor('desktop');
    const page = await harness(ctx);
    if (!await loaded(page)) return;
    await page.evaluate(LAG);
    const t0 = Date.now();
    const res = await openVia(page, { from: 'library', id: 84, kind: 'pdf', title: 'Stand-in five thousand pages' });
    await drawn(page, 1, 60000);
    const open = { ms: Date.now() - t0, lag: Math.round(await page.evaluate(() => window.__lag)), ind: await ind(page),
      boxes: await page.evaluate(() => document.querySelectorAll('.mpv-page').length) };
    await page.evaluate(LAG);
    await page.click('.mpv-root [aria-label="Zoom in"]');
    await page.keyboard.press('PageDown');
    await page.click('.mpv-root [aria-label="Zoom out"]');
    await page.waitForTimeout(300);
    const after = { lag: Math.round(await page.evaluate(() => window.__lag)), ind: await ind(page) };
    console.log('    5,000 pages: open ' + JSON.stringify(open) + ', zoom and page ' + JSON.stringify(after));
    ok(res.ok && open.ind === '1 / 5000' && open.boxes === 5000 && open.lag < 1500, 'opened at "1 / 5000", the page held at most ' + open.lag + ' ms (under 1,500)', open);
    ok(after.lag < 1500 && after.ind === '2 / 5000', 'zoom in, a page on, zoom out: held at most ' + after.lag + ' ms', after);
    await closeX(page);
    await endChecks(page, 'P15');
    await ctx.close();
  });

  // (end of sections)
  for (const c of contexts) await c.close().catch(() => {});
  await browser.close();
  servers.app.close();
  servers.store.close();
  const errs = errors.filter(e => !/Execution context was destroyed/.test(e));
  ok(!errs.length, 'no page errors in any section', errs);
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  if (fail) { console.log('Failed:\n  ' + failed.join('\n  ')); process.exit(1); }
}

main().catch(e => { console.error(e); process.exit(1); });
