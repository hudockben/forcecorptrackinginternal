#!/usr/bin/env node
'use strict';
/**
 * Mathis file preview, the widget half (mathis.js m16 and mathis.html), in a
 * real browser: where Preview is offered, when a file is shown under an
 * answer with no tap, and that an older copy of either side keeps working.
 *
 * Run: PW_CHROMIUM=/opt/pw-browsers/chromium NODE_PATH=/usr/local/lib/node_modules_global \
 *        node scripts/test-mathis-preview-widget-browser.js
 *      (prints "playwright not installed — skipping" and exits 0 without
 *      NODE_PATH: read the pass count). ONLY=W2,P13 runs the sections whose
 *      names hold those words.
 *
 * The owner's words (2026-12-18): "when a user asks for a file, that the
 * prompt will show a preview of it so the user can read it right from there
 * rather than having to download it and save it off. i still want the
 * download option".
 *
 * Sections:
 *   W1  the page loads widget m16 by its own URL; the widget claims 'preview'
 *       on the Mathis page and on a division page; mathis-preview.js is not
 *       fetched with the page, nor with an answer, only once a file is
 *       previewed.
 *   W2  a library answer's sources: Preview on each passage, opened at its
 *       page; Download once per document; Back closes the reader and leaves
 *       no history entry behind; the focus goes back; the reader's Download
 *       reuses the part it read only while the file is the same one.
 *   W2b a plan set's passage: "Preview sheet" where its sheet has a picture,
 *       opened at that sheet; the sheet list asked once per set.
 *   W3  a library file Mathis was asked to show (present 'file'): shown under
 *       the answer, its entry in the sources left out, so it is offered once
 *       (the scan line kept); where the reader cannot be fetched, the widget
 *       draws its row; without present nothing is fetched;
 *       a PDF's page 1 only on the Mathis page (a caption row on a division
 *       page, no frame, no parts).
 *   W3c one answer that searched for the file (or read it) and then showed it:
 *       the file offered once, its passages kept; the caption row's buttons
 *       name their file; a later file's row says its size and pages.
 *   W4  a job file Mathis was asked to show (rule 1.2): one row and present
 *       'file' shows it, and the answer's kept digest says how the bucket
 *       answered; the second such file in the same answer gets the
 *       caption row only; two rows, no present, or an unknown size: nothing
 *       fetched; a job PDF on a division page: the caption row only.
 *   W4b its signed address refused (403): no picture, and the answer's kept
 *       digest says the fetch failed.
 *   W5  a job document read for the answer: Preview and Open, no Download
 *       outside the reader; the reader has Download and Open in a new tab.
 *   W6  the Library drawer: Preview before Download; a plan set's Preview
 *       after Sheets, once sheets are read; a search hit inside a file opens
 *       at its page (a plan set's at its sheet, by place, not seq); a sheet's
 *       picture opens that sheet.
 *   W7  a new conversation closes the reader, lets go of the pictures under
 *       answers (their addresses revoked) and leaves no dead Back press.
 *   W8  Data Saver: nothing is shown without a tap, and the reader itself is
 *       not fetched until one: the file's row (name, size, Preview, Download,
 *       Open) is drawn by the widget.
 *   W9  a phone whose bucket gives no CORS: after the reader has found that
 *       out, a PDF name opens its tab inside the tap again (one tap, as
 *       before the reader), and the reader offers Download and Open once.
 *   W10 a caption row in the floating panel on a 390 px phone: the name and
 *       size on a line of their own, then Preview, Download and Open on one
 *       row, each at least 40 px; one line on a wide screen.
 *   P13 old copies: the m15 widget (537020c) under this page offers no
 *       Preview and nothing breaks; this widget under the m15 page previews
 *       in the chat, and the drawer is as it was; an older server (no stored
 *       text route, no present) gives no auto-preview and "No text preview".
 *
 * Harness: a stub server on one origin serving the repository's own
 * mathis.html, mathis.js, mathis-preview.js and vendored pdf.js (with
 * vercel.json's header rules), a stand-in division page, the library
 * endpoint, /api/document-download with same-origin "signed" addresses, and
 * /api/ai/mathis answering with digests set by each check. Every name and
 * file is made up here; nothing is DataWatch data.
 */
const path = require('path');
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, f));
const VENDOR = '/vendor/pdfjs-6.5.438/';
const PART = 2 * 1024 * 1024;
const M15 = '537020c';

/* The widget's own way of writing a size and a kind (mathis.js fileSizeWords,
   fileKindWords), lifted by brace count: what the rows here must say. */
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
// eslint-disable-next-line no-new-func
const words = new Function(liftWidgetFn('fileSizeWords') + '\n' + liftWidgetFn('fileKindWords') + '\nreturn { size: fileSizeWords, kind: fileKindWords };')();

function gitShow(spec) {
  try { return execFileSync('git', ['show', spec], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }); }
  catch { return null; }
}

// ── Stand-in files ──────────────────────────────────────────────────────────
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
async function makePdf(PDFLib, pages, mark) {
  const { PDFDocument, StandardFonts, rgb } = PDFLib;
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let p = 1; p <= pages; p++) {
    const pg = doc.addPage([612, 792]);
    pg.drawRectangle({ x: 40, y: 650, width: 532, height: 90, color: rgb(0.1, 0.12, 0.16) });
    pg.drawText(mark + ' page ' + p, { x: 60, y: 680, size: 28, font, color: rgb(1, 1, 1) });
    for (let i = 0; i < 12; i++) pg.drawText('Made-up line ' + (i + 1) + ' of page ' + p + '.', { x: 60, y: 600 - i * 18, size: 12, font });
  }
  return Buffer.from(await doc.save());
}

// ── The stub server ─────────────────────────────────────────────────────────
const S = {
  docs: new Map(), vault: new Map(), log: [], assets: [], widgetUrls: [], posts: [],
  widget: 'new', page: 'new', oldServer: false, answer: null, search: null,
  // The reader cannot be fetched (L1: the widget draws the file's row itself).
  noReader: false,
  // W9: signed addresses on another origin (the bucket), with or without CORS.
  crossBucket: false, bucketCors: true, bucketLog: [],
};
let OLD_WIDGET = null, OLD_PAGE = null;
function addDoc(o) {
  const bytes = o.bytes || Buffer.alloc(0);
  const meta = Object.assign({
    id: o.id, title: o.title, filename: o.filename || o.title, kind: o.kind, sizeBytes: bytes.length, sha256: sha(bytes),
    partCount: bytes.length ? Math.ceil(bytes.length / PART) : 0, partBytes: PART, pages: o.pages == null ? null : o.pages,
    status: o.status || 'ready', ocr: false, visibility: 'company', division: null, divisionName: null, minLevel: 'basic',
    ownerName: 'tlane', mine: true, canManage: true, folderId: null, createdAt: '2026-12-01T12:00:00.000Z', updatedAt: '2026-12-01T12:00:00.000Z',
    downloadable: o.kind !== 'plans' && bytes.length > 0, plan: o.plan || null,
  }, o.meta || {});
  S.docs.set(o.id, { meta, bytes, chunks: o.chunks || [], sheets: o.sheets || null, pics: o.pics || {} });
}
function addVault(id, name, contentType, bytes) { S.vault.set(id, { name, contentType, bytes }); }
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
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json' };
function serveStatic(res, p, body) {
  const h = { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-store' };
  for (const r of RULES) if (r.re.test(p)) for (const x of r.headers) h[x.key] = x.value;
  res.writeHead(200, h);
  res.end(body);
}
function json(res, code, o) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(o));
}
const DIVISION_PAGE = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Paving</title>' +
  '<script>const DIVISION = \'paving\';</script><script src="mathis.js" defer></script></head><body><h1>Paving</h1></body></html>';

function libraryApi(req, res, q) {
  if (req.headers.authorization !== 'Bearer t') return json(res, 401, { error: 'You are signed out.' });
  if (q.get('probe')) return json(res, 200, { library: true, limits: { maxBytes: 20 * 1048576, partBytes: PART } });
  if (q.has('q')) return json(res, 200, S.search || { folders: [], documents: [], inside: [] });
  if (!q.has('id')) {
    const out = { documents: [...S.docs.values()].map(d => d.meta), targets: [{ visibility: 'private', division: null, name: 'Only me', maxLevel: null }],
      limits: { maxBytes: 20 * 1048576, partBytes: PART, folders: { maxDepth: 8, nameMax: 120 } } };
    if (!S.oldServer) out.folders = [];
    return json(res, 200, out);
  }
  const d = S.docs.get(Number(q.get('id')));
  if (!d) return json(res, 404, { error: 'No such document.' });
  const m = d.meta;
  if (q.has('part')) {
    const k = Number(q.get('part'));
    if (!m.downloadable || !(k >= 0 && k < m.partCount)) return json(res, 400, { error: 'part is out of range.' });
    return json(res, 200, { part: k, partCount: m.partCount, data: d.bytes.subarray(k * PART, (k + 1) * PART).toString('base64') });
  }
  if (q.has('text')) {
    // An older server has no stored-text route: ?id=N answers as ever.
    if (S.oldServer) return json(res, 200, { document: m });
    const chunks = d.chunks.map((c, i) => ({ no: i, page: c.page == null ? null : c.page, text: c.text }));
    return json(res, 200, { id: m.id, status: m.status, label: 'page', ocr: false, from: 0, next: null, chunks });
  }
  if (q.has('head')) return json(res, 200, { id: m.id, text: d.chunks.length ? d.chunks[0].text.slice(0, 300) : '' });
  if (q.has('sheets')) return json(res, 200, { sheets: d.sheets || [] });
  if (q.has('sheet')) {
    const seq = Number(q.get('sheet'));
    if (q.has('preview')) {
      const pic = d.pics[seq];
      if (!pic) return json(res, 404, { error: 'No preview.' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=300' });
      return res.end(pic);
    }
    const s = (d.sheets || []).find(x => x.seq === seq);
    return s ? json(res, 200, { notice: 'stand-in', sheet: { seq, page: s.page, number: s.number, title: s.title }, read: true, text: 'Read from ' + s.number + '.', verbatim: false, cut: false })
      : json(res, 404, { error: 'No such sheet.' });
  }
  return json(res, 200, { document: m });
}
let APP = '', BUCKET = '';
function bucketServe(req, res, p, q, cors) {
  const v = S.vault.get(decodeURIComponent(p.slice(3)));
  const h = cors ? { 'Access-Control-Allow-Origin': APP } : {};
  if (!v) { res.writeHead(404, h); return res.end(); }
  res.writeHead(200, Object.assign({ 'Content-Type': v.contentType, 'Content-Length': String(v.bytes.length),
    'Content-Disposition': (q.get('inline') === '1' ? 'inline' : 'attachment') + '; filename="x"' }, h));
  return res.end(v.bytes);
}
function startStub() {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const q = u.searchParams;
    if (p.startsWith('/api/') || p.startsWith('/b/')) S.log.push({ path: p, url: req.url, query: Object.fromEntries(q), auth: req.headers.authorization || '' });
    if (p === '/mathis.html') return serveStatic(res, p, S.page === 'old' ? OLD_PAGE : src('mathis.html'));
    if (p === '/division.html') return serveStatic(res, p, DIVISION_PAGE);
    if (p === '/mathis.js') { S.widgetUrls.push(req.url); return serveStatic(res, p, S.widget === 'old' ? OLD_WIDGET : src('mathis.js')); }
    if (p === '/mathis-preview.js') {
      S.assets.push(req.url);
      if (S.noReader || !fs.existsSync(path.join(ROOT, 'mathis-preview.js'))) { res.writeHead(404); return res.end(); }
      return serveStatic(res, p, src('mathis-preview.js'));
    }
    if (p.startsWith(VENDOR)) {
      const f = path.join(ROOT, p);
      if (!f.startsWith(path.join(ROOT, 'vendor')) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
      return serveStatic(res, p, fs.readFileSync(f));
    }
    if (p === '/api/ai/mathis-module') {
      if (q.get('catalog')) return json(res, 200, { fieldOnly: false,
        divisions: [{ division: 'paving', name: 'Paving', level: 'full', means: 'stand-in', narrows: true }],
        datasets: [{ key: 'documents', label: 'Documents', bestTier: 'basic' }] });
      if (q.get('pulse')) return json(res, 200, { asOf: new Date().toISOString(), divisions: [] });
      return json(res, 200, { threads: [] });
    }
    if (p === '/api/ai/mathis-library') return libraryApi(req, res, q);
    if (p === '/api/document-download') {
      if (req.headers.authorization !== 'Bearer t') return json(res, 401, { error: 'You are signed out.' });
      const v = S.vault.get(String(q.get('id')));
      if (!v) return json(res, 404, { error: 'No such document.' });
      const inline = q.get('inline') === '1' && INLINE_SAFE.has(v.contentType);
      return json(res, 200, { url: (S.crossBucket ? BUCKET : APP) + '/b/' + encodeURIComponent(q.get('id')) + '?sig=stand-in&inline=' + (inline ? 1 : 0),
        filename: v.name, contentType: v.contentType, inline, expiresIn: 300 });
    }
    if (p.startsWith('/b/')) {
      const v = S.vault.get(decodeURIComponent(p.slice(3)));
      if (!v) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': v.contentType, 'Content-Length': String(v.bytes.length),
        'Content-Disposition': (q.get('inline') === '1' ? 'inline' : 'attachment') + '; filename="x"' });
      return res.end(v.bytes);
    }
    if (p === '/api/ai/mathis' && req.method === 'POST') {
      let raw = '';
      req.on('data', c => { raw += c; });
      await new Promise(r => req.on('end', r));
      let body = null;
      try { body = JSON.parse(raw); } catch { body = null; }
      S.posts.push(body);
      return json(res, 200, Object.assign({ ok: true, answer: 'Here it is.', threadId: 40 + S.posts.length, turnsRemaining: null }, S.answer || { digests: [] }));
    }
    if (p === '/blank.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<!doctype html><title>blank</title>'); }
    res.writeHead(404); res.end();
  });
  const bucket = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    S.bucketLog.push({ url: req.url, origin: req.headers.origin || '' });
    if (u.pathname.startsWith('/b/')) return bucketServe(req, res, u.pathname, u.searchParams, S.bucketCors);
    res.writeHead(404); res.end();
  });
  server.on('close', () => bucket.close());
  return new Promise(r => server.listen(0, '127.0.0.1', () => bucket.listen(0, '127.0.0.1', () => {
    APP = 'http://127.0.0.1:' + server.address().port;
    BUCKET = 'http://localhost:' + bucket.address().port;
    r(server);
  })));
}

// ── Digests (made up) ───────────────────────────────────────────────────────
const qd = o => Object.assign({
  kind: 'query', dataset: 'documents', label: 'Files', query: { filters: [], limit: 50 }, divisions: ['Paving'], excludedDivisions: [],
  unreadable: [], loadCapped: false, truncated: false, limits: [], linkColumn: 'filename',
  columns: [{ key: 'job', label: 'Job', type: 'text' }, { key: 'filename', label: 'File', type: 'text' }],
}, o);
const fileQ = (label, files, extra) => qd(Object.assign({
  label, matchedRows: files.length, shown: files.length,
  rows: files.map(f => ({ job: 'Birchwood Lane resurfacing', filename: f.name })),
  links: files.map(f => Object.assign({ kind: 'vault', division: 'paving', id: f.id }, f.size ? { sizeBytes: f.size } : {})),
}, extra || {}));
const SOURCES = {
  kind: 'library', mode: 'search', query: 'curb', notice: 'outside material',
  results: [
    { documentId: 501, title: 'Birchwood Lane spec.pdf', page: 2, pageLabel: 'page', chunkNo: 1, kind: 'pdf', ocr: false, snippet: 'Curb height on page two.' },
    { documentId: 501, title: 'Birchwood Lane spec.pdf', page: 3, pageLabel: 'page', chunkNo: 2, kind: 'pdf', ocr: false, snippet: 'Curb joints on page three.' },
    { documentId: 502, title: 'Tlane site notes.txt', page: null, kind: 'txt', ocr: false, snippet: 'Curb notes from the site.' },
  ],
};
const readOf = (id, title, kind, present) => Object.assign({
  kind: 'library', mode: 'read', notice: 'outside material',
  document: { id, title, kind, status: 'ready', downloadable: true }, fromChunk: 0, nextChunk: null, text: 'stand-in',
  results: [{ documentId: id, title, page: kind === 'pdf' ? 1 : null, pageLabel: 'page', kind, ocr: false, snippet: 'SNIPPET-OF-' + id }],
}, present ? { present: 'file' } : {});
const VAULT_READ = {
  kind: 'library', mode: 'read', notice: 'stand-in',
  document: { id: 'v_pdf', title: 'Birchwood contract.pdf', kind: 'pdf', pages: 3, pageLabel: 'page', ocr: false, status: 'ready', downloadable: false },
  fromChunk: 1, nextChunk: null, text: '[page 1] Stand-in contract text.',
  results: [{ documentId: 'v_pdf', title: 'Birchwood contract.pdf', page: 1, pageLabel: 'page', chunkNo: 1, kind: 'pdf', ocr: false, downloadable: false, snippet: 'Stand-in contract text.' }],
  covers: ['the text of one job document'], downloadable: false, open: { kind: 'vault', division: 'paving', id: 'v_pdf' },
};

// ── Checks ──────────────────────────────────────────────────────────────────
let passed = 0, failed = 0;
function ok(label, cond, detail) {
  if (cond) { passed++; console.log('  \u2713 ' + label); }
  else { failed++; console.log('  \u2717 ' + label + (detail !== undefined && detail !== '' ? '  \u2014 ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); }
}
const ONLY = String(process.env.ONLY || '').split(',').map(s => s.trim()).filter(Boolean);
async function section(name, fn) {
  if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
  console.log('\n\u2550\u2550\u2550\u2550 ' + name + ' \u2550\u2550\u2550\u2550');
  try { await fn(); } catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 4).join(' | ')); }
}
const EXPECTED = /Failed to load resource: the server responded with a status of (400|401|403|404|409|500)/;

let browser;
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';
async function open(where, o = {}) {
  S.log = []; S.assets = []; S.posts = []; S.widgetUrls = []; S.answer = null; S.search = null; S.bucketLog = []; S.noReader = false;
  const ctx = await browser.newContext(o.phone
    ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: IPHONE_UA }
    : { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  p.setDefaultTimeout(10000);
  p.errors = [];
  p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
  p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
  await p.addInitScript(saveData => {
    // The page only: the reader's sandboxed engine frames have no storage.
    if (window.top !== window) return;
    localStorage.setItem('fct_token', 't');
    localStorage.setItem('fct_user', JSON.stringify({ username: 'tlane' }));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    window.__revoked = [];
    const rv = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = u => { window.__revoked.push(String(u)); return rv(u); };
    if (saveData) Object.defineProperty(navigator, 'connection', { configurable: true, get: () => ({ saveData: true }) });
  }, Boolean(o.saveData));
  await p.goto(APP + (where === 'module' ? '/mathis.html' : '/division.html'));
  await p.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 10000 });
  await p.waitForTimeout(300);
  return p;
}
const close = p => p.context().close();
async function ask(p, text, digests) {
  S.answer = { digests };
  await p.evaluate(t => window.Mathis.ask(t), text);
  await p.waitForFunction(() => window.Mathis && !window.Mathis.busy(), null, { timeout: 10000 });
  await p.waitForTimeout(150);
}
const lastMsg = (p, sel) => p.evaluate(s => { const all = document.querySelectorAll('#mathis-log ' + s); return all.length; }, sel);
const downloads = () => S.log.filter(l => l.path === '/api/document-download');
/* A caption row's layout (L2): its name-and-size line and its buttons. */
const capLayout = (p, sel) => p.evaluate(sel => {
  const row = document.querySelector(sel);
  if (!row) return null;
  const w = row.querySelector('.mpv-in-what').getBoundingClientRect(), r = row.getBoundingClientRect();
  const bs = Array.from(row.querySelectorAll('button')).filter(b => !b.hidden && b.getClientRects().length).map(b => {
    const x = b.getBoundingClientRect();
    return { t: b.textContent, top: Math.round(x.top), bottom: Math.round(x.bottom), h: Math.round(x.height), right: Math.round(x.right) };
  });
  return { rowW: Math.round(r.width), rowR: Math.round(r.right), whatTop: Math.round(w.top), whatBottom: Math.round(w.bottom), what: row.querySelector('.mpv-in-what').textContent, bs };
}, sel);
/* What the latest answer's sources offer (L1): its buttons, its source entries, its notes. */
const lastSources = p => p.evaluate(() => {
  const all = document.querySelectorAll('#mathis-log .mathis-src');
  const box = all[all.length - 1];
  if (!box) return null;
  const bs = Array.from(box.querySelectorAll('button')).map(b => b.textContent);
  return { preview: bs.filter(t => t === 'Preview').length, download: bs.filter(t => t === 'Download').length, buttons: bs,
    entries: box.querySelectorAll('.mathis-src-list li').length, notes: Array.from(box.querySelectorAll('.mathis-note')).map(n => n.textContent),
    row: (box.querySelector('.mathis-pv .mathis-pv-t') || {}).textContent || null };
});
const libAsked = pred => S.log.filter(l => l.path === '/api/ai/mathis-library' && pred(l.query));
async function drawn(p, k) {
  await p.waitForFunction(k => {
    const i = document.querySelector('.mpv-root .mpv-page[data-page="' + k + '"] img');
    return Boolean(i && i.complete && i.naturalWidth > 0);
  }, k, { timeout: 30000 });
}
const ind = p => p.evaluate(() => { const e = document.querySelector('.mpv-root .mpv-ind span'); return e ? e.textContent : null; });
const readerGone = p => p.waitForFunction(() => !document.querySelector('.mpv-root'), null, { timeout: 6000 });
const notPreviewState = p => p.evaluate(() => !(history.state && typeof history.state === 'object' && history.state.mathisPreview));
const inlinePic = (p, nth) => p.waitForFunction(n => {
  const box = document.querySelectorAll('#mathis-log .mathis-pv')[n];
  const i = box && box.querySelector('.mpv-in-pic img');
  return Boolean(i && i.complete && i.naturalWidth > 0);
}, nth || 0, { timeout: 30000 }).then(() => true, () => false);

async function main() {
  let pw;
  try { pw = require('playwright'); } catch { console.log('playwright not installed \u2014 skipping'); process.exit(0); }
  OLD_WIDGET = gitShow(M15 + ':mathis.js');
  OLD_PAGE = gitShow(M15 + ':mathis.html');
  if (!OLD_WIDGET || !OLD_PAGE || !/mathis\.js\?v=m15/.test(OLD_PAGE) || /mathis-preview/.test(OLD_WIDGET)) {
    console.error('The m15 widget and page (' + M15 + ':mathis.js, ' + M15 + ':mathis.html) could not be read from git: the old-copy checks need them.');
    process.exit(1);
  }
  ok('mathis.js writes a size and a kind one way (fileSizeWords, fileKindWords)', !WIDGET_WORDS_MISSING.length, WIDGET_WORDS_MISSING);
  const PDFLib = require(path.join(ROOT, 'vendor/pdf-lib.min.js'));
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  browser = await pw.chromium.launch(launch);
  const server = await startStub();

  // Pictures from the browser's own canvas.
  const mk = await browser.newContext();
  const mp = await mk.newPage();
  await mp.goto(APP + '/blank.html');
  const pics = await mp.evaluate(async () => {
    async function bytes(w, h, type, label) {
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const x = c.getContext('2d');
      x.fillStyle = '#f8fafc'; x.fillRect(0, 0, w, h);
      x.strokeStyle = '#334155'; x.lineWidth = 4; x.strokeRect(20, 20, w - 40, h - 40);
      x.fillStyle = '#16a34a'; x.fillRect(40, h - 90, w - 80, 40);
      x.fillStyle = '#0f172a'; x.font = 'bold 36px sans-serif'; x.fillText(label, 50, 90);
      const b = await new Promise(r => c.toBlob(r, type, 0.85));
      const u = new Uint8Array(await b.arrayBuffer());
      let s = '';
      for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode.apply(null, u.subarray(i, i + 32768));
      return btoa(s);
    }
    return { gate: await bytes(480, 320, 'image/png', 'Gate (stand-in)'), fence: await bytes(480, 320, 'image/png', 'Fence (stand-in)'),
      c1: await bytes(1200, 800, 'image/jpeg', 'C-1 Site plan (stand-in)'), c2: await bytes(1200, 800, 'image/jpeg', 'C-2 Grading (stand-in)') };
  });
  await mk.close();
  const PNG_GATE = Buffer.from(pics.gate, 'base64'), PNG_FENCE = Buffer.from(pics.fence, 'base64');
  const SHEET1 = Buffer.from(pics.c1, 'base64'), SHEET2 = Buffer.from(pics.c2, 'base64');
  const PDF3 = await makePdf(PDFLib, 3, 'Birchwood Lane spec');
  const CONTRACT = await makePdf(PDFLib, 2, 'Birchwood contract');
  const NOTES = Buffer.from('Tlane site notes (stand-in)\nCurb notes from the site.\nSecond line.\n', 'utf8');

  addDoc({ id: 501, title: 'Birchwood Lane spec.pdf', kind: 'pdf', pages: 3, bytes: PDF3,
    chunks: [1, 2, 3].map(p => ({ page: p, text: 'Made-up line on page ' + p + '.' })) });
  addDoc({ id: 502, title: 'Tlane site notes.txt', kind: 'txt', bytes: NOTES, chunks: [{ page: null, text: 'HEAD-OF-502 Tlane site notes (stand-in)' }] });
  addDoc({ id: 503, title: 'Maple Court plans', kind: 'plans', status: 'ready',
    plan: { sheetCount: 2, reading: { state: 'done', read: 2, total: 2, queued: 0, failed: 0 } },
    sheets: [{ seq: 4, page: 1, number: 'C-1', title: 'Site plan', textOnly: false, reading: { state: 'read', hasRecord: true, preview: true, readAt: '2026-12-02T10:00:00.000Z' } },
             { seq: 9, page: 2, number: 'C-2', title: 'Grading', textOnly: false, reading: { state: 'read', hasRecord: true, preview: true, readAt: '2026-12-02T10:00:00.000Z' } }],
    pics: { 4: SHEET1, 9: SHEET2 } });
  addDoc({ id: 504, title: 'Pinecrest scope.docx', kind: 'docx', bytes: Buffer.from('PK stand-in'), chunks: [{ page: 1, text: 'Pinecrest scope words (stand-in).' }] });
  addDoc({ id: 506, title: 'Ridge Road plans', kind: 'plans', status: 'ready',
    plan: { sheetCount: 3, reading: { state: 'idle', read: 0, total: 3, queued: 0, failed: 0 } },
    sheets: [1, 2, 3].map(i => ({ seq: i, page: i, number: 'R-' + i, title: 'Stand-in', textOnly: false, reading: { state: 'text', hasRecord: false, preview: false } })) });
  addVault('v_gate', 'Gate photo.png', 'image/png', PNG_GATE);
  addVault('v_fence', 'Fence photo.png', 'image/png', PNG_FENCE);
  addVault('v_pdf', 'Birchwood contract.pdf', 'application/pdf', CONTRACT);
  addVault('v_docx', 'Change order 4.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', Buffer.from('PK stand-in'));
  const GATE = { id: 'v_gate', name: 'Gate photo.png', size: PNG_GATE.length };
  const FENCE = { id: 'v_fence', name: 'Fence photo.png', size: PNG_FENCE.length };
  const CPDF = { id: 'v_pdf', name: 'Birchwood contract.pdf', size: CONTRACT.length };

  // ── W1 ──
  for (const where of ['module', 'division']) {
    await section('W1 [' + where + '] the widget claims previews; the reader is fetched only when a file is previewed', async () => {
      const p = await open(where);
      if (where === 'module') {
        ok('the Mathis page loads widget m41 (m16\'s reader kept) by its own URL', /^\/mathis\.js\?v=m41$/.test(S.widgetUrls[0] || ''), S.widgetUrls);
        ok('  and the page never loads the reader itself (no script or link for it)',
          !/<(script|link)\b[^>]*mathis-preview/i.test(String(src('mathis.html'))));
      }
      ok('mathis-preview.js is not fetched with the page', S.assets.length === 0, S.assets);
      await ask(p, 'which curb spec?', [SOURCES]);
      const r = (S.posts[S.posts.length - 1] || {}).renders;
      ok('every question says this widget draws previews (renders has preview, beside query, library and open)',
        Array.isArray(r) && ['query', 'library', 'open', 'preview'].every(k => r.includes(k)), r);
      ok('  nor with an answer that offers Preview', S.assets.length === 0 && await p.evaluate(() => typeof window.MathisPreview === 'undefined'), S.assets);
      await p.click('#mathis-log .mathis-src li >> nth=0 >> button:text-is("Preview")');
      await p.waitForSelector('.mpv-root', { timeout: 8000 });
      ok('  but once a file is previewed, by its own versioned URL, once', S.assets.length === 1 && /^\/mathis-preview\.js\?v=v2$/.test(S.assets[0]), S.assets);
      await p.keyboard.press('Escape');
      await readerGone(p);
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    });
  }

  // ── W2 ──
  await section('W2 sources: Preview on each passage, Download once per document, Back closes', async () => {
    const p = await open('module');
    await ask(p, 'what does the spec say about curbs?', [SOURCES]);
    const acts = await p.$$eval('#mathis-log .mathis-src-list li', lis => lis.map(li => [...li.querySelectorAll('.mathis-acts button')].map(b => b.textContent)));
    ok('each passage has Preview; Download once per document, on its first passage',
      JSON.stringify(acts) === JSON.stringify([['Preview', 'Download'], ['Preview'], ['Preview', 'Download']]), acts);
    const labels = await p.$$eval('#mathis-log .mathis-src-list li button', bs => bs.filter(b => b.textContent === 'Preview').map(b => b.getAttribute('aria-label')));
    ok('  each Preview says what it opens, and at which page', labels[0] === 'Preview Birchwood Lane spec.pdf, page 2' && labels[1] === 'Preview Birchwood Lane spec.pdf, page 3'
      && labels[2] === 'Preview Tlane site notes.txt', labels);
    const before = await p.evaluate(() => history.length);
    await p.click('#mathis-log .mathis-src-list li >> nth=1 >> button:text-is("Preview")');
    await drawn(p, 3);
    ok('the second passage\u2019s Preview opens the reader at its page (3 of 3)', (await ind(p)) === '3 / 3', await ind(p));
    ok('  one history entry, taken in the click', (await p.evaluate(() => history.length)) === before + 1 && !(await notPreviewState(p)));
    await p.evaluate(() => history.back());
    await readerGone(p);
    ok('Back closes it, and leaves no entry of its own behind', await notPreviewState(p));
    ok('  the focus goes back to the Preview pressed', await p.evaluate(() => {
      const a = document.activeElement;
      return Boolean(a && a.textContent === 'Preview' && a.getAttribute('aria-label') === 'Preview Birchwood Lane spec.pdf, page 3');
    }));
    // Loaded now: the next one opens straight away; × closes it, going back over its own entry.
    await p.click('#mathis-log .mathis-src-list li >> nth=2 >> button:text-is("Preview")');
    await p.waitForSelector('.mpv-root .mpv-pre', { timeout: 8000 });
    ok('the text file\u2019s Preview shows its text, the reader fetched once in all', /Curb notes from the site\./.test(await p.textContent('.mpv-root .mpv-pre')) && S.assets.length === 1);
    await p.click('.mpv-root .mpv-x');
    await readerGone(p);
    ok('  \u00d7 closes it and takes its history entry with it', await notPreviewState(p) && (await p.evaluate(() => history.length)) >= before);
    // Download from the sources is as before: every part, the exact bytes.
    const [saved] = await Promise.all([p.waitForEvent('download', { timeout: 8000 }), p.click('#mathis-log .mathis-src-list li >> nth=0 >> button:text-is("Download")')]);
    const got = fs.readFileSync(await saved.path());
    ok('Download under a passage still saves the whole file, exactly', got.equals(PDF3) && saved.suggestedFilename() === 'Birchwood Lane spec.pdf', saved.suggestedFilename());
    // The reader's Download: the parts it already read are used again only
    // while the file is the same one (its fingerprint and size, read again).
    await p.click('#mathis-log .mathis-src-list li >> nth=0 >> button:text-is("Preview")');
    await drawn(p, 2);
    const partsBefore = libAsked(x => x.id === '501' && x.part != null).length;
    const metaBefore = libAsked(x => x.id === '501' && x.part == null).length;
    const [again] = await Promise.all([p.waitForEvent('download', { timeout: 8000 }), p.click('.mpv-root .mpv-top button.mpv-dl')]);
    ok('the reader\u2019s Download saves the file exactly, reusing the part it read (asking only what the file is now)',
      fs.readFileSync(await again.path()).equals(PDF3) && libAsked(x => x.id === '501' && x.part != null).length === partsBefore
        && libAsked(x => x.id === '501' && x.part == null).length === metaBefore + 1, [partsBefore, libAsked(x => x.id === '501').map(l => l.url)]);
    const was = S.docs.get(501);
    const NEWER = await makePdf(PDFLib, 3, 'Birchwood Lane spec, revised');
    addDoc({ id: 501, title: 'Birchwood Lane spec.pdf', kind: 'pdf', pages: 3, bytes: NEWER, chunks: was.chunks });
    const [third] = await Promise.all([p.waitForEvent('download', { timeout: 8000 }), p.click('.mpv-root .mpv-top button.mpv-dl')]);
    ok('  and a file replaced since it was read is read afresh, never stitched from the old parts',
      fs.readFileSync(await third.path()).equals(NEWER) && libAsked(x => x.id === '501' && x.part != null).length === partsBefore + 1);
    S.docs.set(501, was);
    await p.keyboard.press('Escape');
    await readerGone(p);
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── W2b ──
  await section('W2b a plan set\u2019s passage: its sheet\u2019s picture, where one was drawn', async () => {
    const p = await open('module');
    await ask(p, 'what does the Maple Court grading sheet say?', [{ kind: 'library', mode: 'search', query: 'grading', notice: 'outside material', results: [
      { documentId: 503, title: 'Maple Court plans', page: 2, pageLabel: 'sheet', chunkNo: 3, kind: 'plans', ocr: false, downloadable: false, snippet: 'Grading notes (stand-in).' },
      { documentId: 506, title: 'Ridge Road plans', page: 1, pageLabel: 'sheet', chunkNo: 1, kind: 'plans', ocr: false, downloadable: false, snippet: 'Not drawn yet.' }] }]);
    await p.waitForSelector('#mathis-log .mathis-src-list li >> nth=0 >> button:text-is("Preview sheet")', { timeout: 8000 });
    await p.waitForTimeout(400);
    const acts = await p.$$eval('#mathis-log .mathis-src-list li', lis => lis.map(li => [...li.querySelectorAll('button')].map(b => b.textContent)));
    ok('a hit on a sheet with a picture: "Preview sheet"; one with none: nothing, and no Download for either',
      JSON.stringify(acts) === '[["Preview sheet"],[]]', acts);
    ok('  the sheet list is asked once per set', libAsked(x => x.id === '503' && x.sheets).length === 1);
    await p.click('#mathis-log .mathis-src-list li >> nth=0 >> button:text-is("Preview sheet")');
    await drawn(p, 2);
    ok('  it opens the reader at that sheet (2 of 2)', (await ind(p)) === '2 / 2', await ind(p));
    await p.keyboard.press('Escape');
    await readerGone(p);
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── W3 ──
  for (const where of ['module', 'division']) {
    await section('W3 [' + where + '] a library file Mathis was asked to show', async () => {
      const p = await open(where);
      await ask(p, 'show me the tlane site notes', [readOf(502, 'Tlane site notes.txt', 'txt', true)]);
      await p.waitForSelector('#mathis-log .mathis-src .mathis-pv .mpv-in-head', { timeout: 8000 }).catch(() => {});
      const head = await p.evaluate(() => { const h = document.querySelector('#mathis-log .mathis-src .mathis-pv .mpv-in-head'); return h ? h.textContent : null; });
      ok('present "file": its first lines are shown under the answer', head === 'HEAD-OF-502 Tlane site notes (stand-in)', head);
      const log = await p.textContent('#mathis-log');
      ok('  its passage is left out (the file is the answer)', !/SNIPPET-OF-502/.test(log));
      ok('  with Preview and Download beside it', JSON.stringify(await p.$$eval('#mathis-log .mathis-pv .mpv-in-cap button', bs => bs.map(b => b.textContent))) === '["Preview","Download"]');
      const once = await lastSources(p);
      ok('L1: the file is offered once: one Preview and one Download in the answer, and no source entry saying its name again',
        once && once.preview === 1 && once.download === 1 && once.entries === 0, once);
      const heads = libAsked(x => x.head).length;
      await ask(p, 'what do the site notes say?', [readOf(502, 'Tlane site notes.txt', 'txt', false)]);
      ok('without present "file" nothing is shown and nothing fetched; the passage is there',
        (await lastMsg(p, '.mathis-pv')) === 1 && libAsked(x => x.head).length === heads && /SNIPPET-OF-502/.test(await p.textContent('#mathis-log')));
      const listed = await lastSources(p);
      ok('  L1: and its source entry keeps its Preview and Download, the kind in words', listed && listed.entries === 1 && listed.preview === 1 && listed.download === 1
        && await p.evaluate(() => { const li = document.querySelectorAll('#mathis-log .mathis-src-list li'); const w = li.length && li[li.length - 1].querySelector('.mathis-note'); return w ? w.textContent : ''; }) === 'Text', listed);
      const parts = libAsked(x => x.id === '501' && x.part != null).length;
      await ask(p, 'show me the Birchwood spec', [readOf(501, 'Birchwood Lane spec.pdf', 'pdf', true)]);
      if (where === 'module') {
        ok('a PDF on the Mathis page: its first page as a picture', await inlinePic(p, 1));
        const asked = libAsked(x => x.id === '501' && x.part != null).map(l => l.query.part);
        ok('  read from its first part only', asked.join() === '0', S.log.filter(l => /id=501/.test(l.url)).map(l => l.url));
        // A file whose text was read from a scan: its entry goes, the scan line stays above it.
        const scanned = readOf(502, 'Tlane site notes.txt', 'txt', true);
        scanned.results = scanned.results.map(r => Object.assign({}, r, { ocr: true }));
        await ask(p, 'show me the scanned notes', [scanned]);
        await p.waitForSelector('#mathis-log .mathis-src >> nth=-1 >> .mathis-pv .mpv-in-cap', { timeout: 8000 }).catch(() => {});
        const sc = await lastSources(p);
        ok('L1: a file read from a scan: no entry for it, and the scan line kept above the preview', sc && sc.entries === 0 && sc.preview === 1 && sc.download === 1
          && sc.notes.filter(n => /scan/.test(n)).join('|') === 'Text read from a scan \u2014 figures can be misread.', sc);
      } else {
        await p.waitForSelector('#mathis-log .mathis-pv >> nth=1 >> .mpv-in-cap', { timeout: 8000 });
        await p.waitForTimeout(800);
        const s = await p.evaluate(() => {
          const box = document.querySelectorAll('#mathis-log .mathis-pv')[1];
          return { cap: box ? box.querySelector('.mpv-in-what').textContent : '', pic: Boolean(box && box.querySelector('.mpv-in-pic')), frame: Boolean(document.querySelector('iframe.mpv-engine')) };
        });
        ok('a PDF on a division page: the caption row, no picture, no frame, no parts', /^Birchwood Lane spec\.pdf \u00b7 PDF/.test(s.cap) && !s.pic && !s.frame
          && libAsked(x => x.id === '501' && x.part != null).length === parts, s);
      }
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    });
  }

  // ── W3b ──
  await section('W3b the reader cannot be fetched: the widget draws the shown file\u2019s row, offered once', async () => {
    const p = await open('module');
    S.noReader = true;
    await ask(p, 'show me the tlane site notes', [readOf(502, 'Tlane site notes.txt', 'txt', true)]);
    await p.waitForSelector('#mathis-log .mathis-pv .mathis-pv-t', { timeout: 8000 }).catch(() => {});
    const r = await lastSources(p);
    await p.waitForFunction(() => / B$| KB$/.test((document.querySelector('#mathis-log .mathis-pv .mathis-pv-t') || {}).textContent || ''), null, { timeout: 5000 }).catch(() => {});
    const r2 = await lastSources(p);
    ok('V5: its row, drawn by the widget: name, kind and size (from its details), Preview and Download; no source entry',
      r2 && r2.row === 'Tlane site notes.txt \u00b7 Text \u00b7 ' + words.size(S.docs.get(502).bytes.length)
      && r.preview === 1 && r.download === 1 && r.entries === 0 && S.assets.length === 1, { r, assets: S.assets });
    const [saved] = await Promise.all([p.waitForEvent('download', { timeout: 8000 }), p.click('#mathis-log .mathis-pv button:text-is("Download")')]);
    ok('  its Download saves the file, exactly', fs.readFileSync(await saved.path()).equals(S.docs.get(502).bytes) && saved.suggestedFilename() === 'Tlane site notes.txt', saved.suggestedFilename());
    ok('  no page errors (but the 404 itself)', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── W3c ──
  /* Every visible Preview and Download in the conversation, and the passages' text. */
  const offers = p => p.evaluate(() => {
    const bs = Array.from(document.querySelectorAll('#mathis-log button')).filter(b => !b.hidden && b.getClientRects().length);
    return { preview: bs.filter(b => b.textContent === 'Preview').length, download: bs.filter(b => b.textContent === 'Download').length,
      snippets: Array.from(document.querySelectorAll('#mathis-log .mathis-src-s')).map(x => x.textContent),
      cap: Array.from(document.querySelectorAll('#mathis-log .mathis-pv .mpv-in-cap button')).map(b => [b.textContent, b.getAttribute('aria-label')]),
      whats: Array.from(document.querySelectorAll('#mathis-log .mathis-pv .mpv-in-what')).map(w => w.textContent) };
  });
  await section('W3c one answer that searched for the file, then showed it: the file offered once', async () => {
    const HITS = { kind: 'library', mode: 'search', query: 'Birchwood spec', notice: 'outside material', results: [
      { documentId: 501, title: 'Birchwood Lane spec.pdf', page: 1, pageLabel: 'page', chunkNo: 0, kind: 'pdf', ocr: false, snippet: 'Birchwood spec, page one.' },
      { documentId: 501, title: 'Birchwood Lane spec.pdf', page: 2, pageLabel: 'page', chunkNo: 1, kind: 'pdf', ocr: false, snippet: 'Birchwood spec, page two.' }] };
    let p = await open('module');
    // The flow the server's prompt asks for: search_library, then read_library_document show "file".
    await ask(p, 'show me the Birchwood spec', [HITS, readOf(501, 'Birchwood Lane spec.pdf', 'pdf', true)]);
    await p.waitForSelector('#mathis-log .mathis-pv .mpv-in-cap', { timeout: 8000 }).catch(() => {});
    await inlinePic(p, 0);
    let o = await offers(p);
    ok('L1: search then show: one Preview and one Download for the file in the answer (the caption row\u2019s)', o.preview === 1 && o.download === 1, o);
    ok('  the search\u2019s passages stay, saying why it was found', o.snippets.join('|') === 'Birchwood spec, page one.|Birchwood spec, page two.', o.snippets);
    ok('L1: the caption row\u2019s buttons say which file they act on', JSON.stringify(o.cap) ===
      JSON.stringify([['Preview', 'Preview Birchwood Lane spec.pdf'], ['Download', 'Download Birchwood Lane spec.pdf']]), o.cap);
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
    // A plain read of it, then the read that shows it, in one answer.
    p = await open('module');
    await ask(p, 'what is the Birchwood spec? show it', [readOf(501, 'Birchwood Lane spec.pdf', 'pdf', false), readOf(501, 'Birchwood Lane spec.pdf', 'pdf', true)]);
    await p.waitForSelector('#mathis-log .mathis-pv .mpv-in-cap', { timeout: 8000 }).catch(() => {});
    o = await offers(p);
    ok('  a plain read, then the read that shows it: one Preview and one Download', o.preview === 1 && o.download === 1 && o.snippets.join() === 'SNIPPET-OF-501', o);
    await close(p);
    // The other way round: shown first, then a search finds it again.
    p = await open('module');
    await ask(p, 'show me the Birchwood spec and where it says so', [readOf(501, 'Birchwood Lane spec.pdf', 'pdf', true), HITS]);
    await p.waitForSelector('#mathis-log .mathis-pv .mpv-in-cap', { timeout: 8000 }).catch(() => {});
    o = await offers(p);
    ok('  shown first, then searched: the search\u2019s passages get no Preview or Download of their own', o.preview === 1 && o.download === 1 && o.snippets.length === 2, o);
    await close(p);
    // Two files shown in one answer: each caption row names its file on its buttons, and the
    // later one (its caption row only) says its size and pages too.
    p = await open('module');
    await ask(p, 'show me the notes and the spec', [readOf(502, 'Tlane site notes.txt', 'txt', true), readOf(501, 'Birchwood Lane spec.pdf', 'pdf', true)]);
    await p.waitForFunction(() => { const w = document.querySelectorAll('#mathis-log .mathis-pv .mpv-in-what'); return w.length === 2 && /pages$/.test(w[1].textContent); }, null, { timeout: 8000 }).catch(() => {});
    o = await offers(p);
    ok('L1: two files: "Preview Tlane site notes.txt", "Download Tlane site notes.txt", then the spec\u2019s, never a bare "Preview"',
      JSON.stringify(o.cap.map(c => c[1])) === JSON.stringify(['Preview Tlane site notes.txt', 'Download Tlane site notes.txt', 'Preview Birchwood Lane spec.pdf', 'Download Birchwood Lane spec.pdf']), o.cap);
    ok('V5: the later file\u2019s caption row says its size and pages, as the first file\u2019s would',
      o.whats[1] === 'Birchwood Lane spec.pdf \u00b7 PDF \u00b7 ' + words.size(S.docs.get(501).bytes.length) + ' \u00b7 3 pages'
        && libAsked(x => x.id === '501' && x.part != null).length === 0, o.whats);
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── W4 ──
  await section('W4 job files Mathis was asked to show (rule 1.2)', async () => {
    const p = await open('module');
    await ask(p, 'show me the gate photo', [fileQ('The gate photo', [GATE], { present: 'file' })]);
    ok('one row, present "file", its size known: the picture under the answer', await inlinePic(p, 0));
    const d0 = downloads();
    ok('  asked inline, once, with the login\u2019s token', d0.length === 1 && d0[0].query.id === 'v_gate' && d0[0].query.inline === '1' && d0[0].auth === 'Bearer t', d0.map(x => x.url));
    // F7: what the bucket did is kept with the answer ("Show the figures I used" under More, and a thumbs-down).
    await p.click('#mathis-log .mathis-quiet button.mathis-more >> nth=-1');
    await p.click('#mathis-log .mathis-more-menu:not([hidden]) button:text-is("Show the figures I used")');
    const kept = await p.evaluate(() => { const r = document.querySelectorAll('#mathis-log .mathis-raw'); try { return JSON.parse(r[r.length - 1].textContent); } catch (e) { return null; } });
    ok('F7: the answer\u2019s kept digest says the picture came over CORS (preview.cors "ok")', kept && kept.preview && kept.preview.cors === 'ok', kept && kept.preview);

    S.log = [];
    await ask(p, 'show me the gate and fence photos', [fileQ('The gate photo', [GATE], { present: 'file' }), fileQ('The fence photo', [FENCE], { present: 'file' })]);
    ok('two such files in one answer: the first is shown', await inlinePic(p, 1));
    await p.waitForTimeout(500);
    const second = await p.evaluate(() => {
      const box = document.querySelectorAll('#mathis-log .mathis-pv')[2];
      return box ? { cap: box.querySelector('.mpv-in-what').textContent, pic: Boolean(box.querySelector('.mpv-in-pic')) } : null;
    });
    ok('  the second gets its caption row only, and is not fetched', second && /^Fence photo\.png/.test(second.cap) && !second.pic
      && downloads().every(x => x.query.id !== 'v_fence'), [second, downloads().map(x => x.query.id)]);

    S.log = [];
    const n = await lastMsg(p, '.mathis-pv');
    await ask(p, 'the gate and fence photos', [fileQ('Two photos', [GATE, FENCE], { present: 'file' })]);
    ok('two rows: nothing shown without a tap, nothing fetched', (await lastMsg(p, '.mathis-pv')) === n && downloads().length === 0);
    await ask(p, 'list the gate photo', [fileQ('The gate photo', [GATE])]);
    ok('no present: nothing shown, nothing fetched', (await lastMsg(p, '.mathis-pv')) === n && downloads().length === 0);
    await ask(p, 'show the gate photo', [fileQ('The gate photo', [{ id: 'v_gate', name: 'Gate photo.png' }], { present: 'file' })]);
    await p.waitForTimeout(600);
    ok('a size not known: the caption row, nothing fetched', (await lastMsg(p, '.mathis-pv')) === n + 1 && downloads().length === 0
      && !(await p.evaluate(k => Boolean(document.querySelectorAll('#mathis-log .mathis-pv')[k].querySelector('.mpv-in-pic')), n)));
    // Pressing the caption's Preview opens it: the same request, now with a tap.
    await p.click('#mathis-log .mathis-pv >> nth=' + n + ' >> .mpv-in-cap button:text-is("Preview")');
    await p.waitForFunction(() => { const i = document.querySelector('.mpv-root .mpv-body img'); return Boolean(i && i.complete && i.naturalWidth > 0); }, null, { timeout: 10000 });
    ok('  and its Preview opens the reader on it', downloads().length === 1 && downloads()[0].query.id === 'v_gate');
    await p.keyboard.press('Escape');
    await readerGone(p);
    // Its Download: the file as an attachment (no inline), in a tab opened at the click.
    const [tab] = await Promise.all([p.context().waitForEvent('page', { timeout: 8000 }),
      p.click('#mathis-log .mathis-pv >> nth=' + n + ' >> .mpv-in-cap button:text-is("Download")')]);
    // The tab is sent to the attachment address; the browser saves it and the tab stays blank.
    const sent = await (async () => { for (let i = 0; i < 40; i++) { if (S.log.some(l => l.path === '/b/v_gate' && l.query.inline === '0')) return true; await p.waitForTimeout(100); } return false; })();
    const dd = downloads()[downloads().length - 1] || {};
    ok('  its Download asks for the file as an attachment (no inline), in a tab that cannot reach back',
      downloads().length === 2 && dd.query.id === 'v_gate' && !('inline' in dd.query) && sent
        && (await tab.evaluate(() => window.opener)) === null, [dd.url, tab.url()]);
    await tab.close();
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);

    const d = await open('division');
    await ask(d, 'show me the Birchwood contract', [fileQ('The contract', [CPDF], { present: 'file' })]);
    await d.waitForSelector('#mathis-log .mathis-pv .mpv-in-cap', { timeout: 8000 });
    await d.waitForTimeout(600);
    ok('a job PDF on a division page: the caption row, no request, no frame', downloads().length === 0
      && !(await d.$('#mathis-log .mathis-pv .mpv-in-pic')) && !(await d.$('iframe.mpv-engine')), downloads().map(x => x.url));
    await ask(d, 'show me the gate photo', [fileQ('The gate photo', [GATE], { present: 'file' })]);
    ok('  a picture there is shown (it needs no engine)', await inlinePic(d, 1));
    ok('  no page errors', d.errors.length === 0, d.errors.join(' | '));
    await close(d);
  });

  // ── W4b ──
  await section('W4b a job file shown under an answer whose signed address the bucket refuses (403): noted on the answer', async () => {
    const p = await open('module');
    let refused = 0;
    await p.route(/\/b\/v_gate\?/, rt => { refused++; return rt.fulfill({ status: 403, contentType: 'text/plain', body: 'expired (stand-in)' }); });
    await ask(p, 'show me the gate photo', [fileQ('The gate photo', [GATE], { present: 'file' })]);
    await p.waitForSelector('#mathis-log .mathis-pv .mpv-in-cap', { timeout: 8000 }).catch(() => {});
    for (let i = 0; i < 80 && !refused; i++) await p.waitForTimeout(100);
    await p.waitForTimeout(800);
    await p.click('#mathis-log .mathis-quiet button.mathis-more >> nth=-1');
    await p.click('#mathis-log .mathis-more-menu:not([hidden]) button:text-is("Show the figures I used")');
    const kept = await p.evaluate(() => { const r = document.querySelectorAll('#mathis-log .mathis-raw'); try { return JSON.parse(r[r.length - 1].textContent); } catch (e) { return null; } });
    ok('F7: no picture, and the kept digest says the fetch failed though the bucket was readable (preview.fetch "failed", cors "ok")',
      kept && kept.preview && kept.preview.fetch === 'failed' && kept.preview.cors === 'ok' && downloads().length === 1 && refused === 1
        && !(await p.$('#mathis-log .mathis-pv .mpv-in-pic')), { preview: kept && kept.preview, dl: downloads().length, refused });
    // The browser logs the refused fetch itself (403): that is the bucket, not the page.
    const errs = p.errors.filter(e => !/status of 403/.test(e));
    ok('  no page errors (but the 403 itself)', errs.length === 0, errs.join(' | '));
    await close(p);
  });

  // ── W5 ──
  for (const where of ['module', 'division']) {
    await section('W5 [' + where + '] a job document read for the answer', async () => {
      const p = await open(where);
      await ask(p, 'what does the Birchwood contract say?', [VAULT_READ]);
      const btns = await p.$$eval('#mathis-log .mathis-src .mathis-acts button', bs => bs.map(b => b.textContent));
      ok('Preview and Open; no Download outside the reader', JSON.stringify(btns) === '["Preview","Open"]', btns);
      await p.click('#mathis-log .mathis-src button:text-is("Preview")');
      await drawn(p, 1);
      const d = downloads()[0] || {};
      ok('Preview opens it in the reader, asked inline with the token', d.query && d.query.id === 'v_pdf' && d.query.inline === '1' && d.auth === 'Bearer t', d.url);
      const top = await p.$$eval('.mpv-root .mpv-top button', bs => bs.filter(b => !b.hidden).map(b => b.getAttribute('aria-label') || b.textContent));
      ok('  where Download and Open in a new tab are', top.includes('Download') && top.includes('Open in a new tab'), top);
      await p.keyboard.press('Escape');
      await readerGone(p);
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    });
  }

  // ── W6 ──
  async function drawerRows(p) {
    return p.$$eval('#libList li.lib-i', lis => lis.map(li => ({ key: li.dataset.key, acts: [...li.querySelectorAll(':scope .lib-acts button')].map(b => b.textContent) })));
  }
  await section('W6 the Library drawer', async () => {
    const p = await open('module');
    await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(p); // the Library: at the chats column's foot, behind the menu button under 900 px
    await p.waitForFunction(() => document.querySelectorAll('#libList li.lib-i').length >= 5, null, { timeout: 8000 });
    const rows = await drawerRows(p);
    const acts = k => (rows.find(r => r.key === k) || { acts: [] }).acts;
    ok('a PDF: Preview first, then Download', acts('d:501').slice(0, 2).join() === 'Preview,Download', acts('d:501'));
    ok('  a text file and a Word file the library read: Preview', acts('d:502')[0] === 'Preview' && acts('d:504')[0] === 'Preview', [acts('d:502'), acts('d:504')]);
    ok('a plan set with sheets read: Sheets, then Preview, no Download', acts('d:503').indexOf('Preview') === acts('d:503').indexOf('Sheets') + 1
      && acts('d:503').indexOf('Sheets') >= 0 && !acts('d:503').includes('Download'), acts('d:503'));
    ok('  one with none read yet: Sheets, no Preview', acts('d:506').includes('Sheets') && !acts('d:506').includes('Preview'), acts('d:506'));
    await p.click('#libList li[data-key="d:501"] .lib-acts button:text-is("Preview")');
    await drawn(p, 1);
    ok('Preview opens the reader at page 1', (await ind(p)) === '1 / 3', await ind(p));
    await p.keyboard.press('Escape');
    await readerGone(p);
    ok('  Escape closes the reader, not the drawer; the focus is back on Preview', await p.evaluate(() =>
      document.body.classList.contains('library') && document.activeElement && document.activeElement.textContent === 'Preview'
        && document.activeElement.closest('li[data-key="d:501"]')));
    await p.click('#libList li[data-key="d:503"] .lib-acts button:text-is("Preview")');
    await drawn(p, 1);
    ok('a plan set\u2019s Preview shows its sheets\u2019 pictures', (await ind(p)) === '1 / 2', await ind(p));
    await p.keyboard.press('Escape');
    await readerGone(p);
    // A sheet's picture in the sheet list opens that sheet.
    await p.click('#libList li[data-key="d:503"] .lib-acts button:text-is("Sheets")');
    await p.waitForFunction(() => {
      const i = document.querySelectorAll('#libList li[data-key="d:503"] .lib-sh-img img');
      return i.length === 2 && [...i].every(x => x.complete && x.naturalWidth > 0);
    }, null, { timeout: 10000 });
    const pic = await p.$eval('#libList li[data-key="d:503"] .lib-sh-img >> nth=1', e => ({ role: e.getAttribute('role'), tab: e.tabIndex, label: e.getAttribute('aria-label') }));
    ok('a sheet\u2019s picture is a button that says what it opens', pic.role === 'button' && pic.tab === 0 && /sheet C-2, Grading: open it in the reader$/.test(pic.label || ''), pic);
    await p.focus('#libList li[data-key="d:503"] .lib-sh-img >> nth=1');
    await p.keyboard.press('Enter');
    await drawn(p, 2);
    ok('  Enter on it opens the reader at that sheet (2 of 2)', (await ind(p)) === '2 / 2', await ind(p));
    await p.keyboard.press('Escape');
    await readerGone(p);
    // A search hit inside a file opens at the page it was found on.
    S.search = { folders: [], documents: [], inside: [Object.assign({}, S.docs.get(501).meta, { path: [], match: { page: 2, pageLabel: 'page', snippet: 'Curb height on page two.' } })] };
    await p.fill('#libQ', 'curb');
    await p.waitForFunction(() => /Inside files/.test((document.getElementById('libList') || {}).textContent || ''), null, { timeout: 8000 });
    const hit = await p.$eval('#libList li[data-key="d:501"] .lib-acts button:text-is("Preview")', b => b.getAttribute('aria-label'));
    ok('an Inside-files hit: Preview says the page it opens at', hit === 'Preview Birchwood Lane spec.pdf, page 2', hit);
    await p.click('#libList li[data-key="d:501"] .lib-acts button:text-is("Preview")');
    await drawn(p, 2);
    ok('  and opens there (2 of 3)', (await ind(p)) === '2 / 3', await ind(p));
    await p.keyboard.press('Escape');
    await readerGone(p);
    // F4: a plan set's Inside-files hit. Its page is the sheet's place in the set (2), not its seq (9).
    S.search = { folders: [], documents: [], inside: [Object.assign({}, S.docs.get(503).meta, { path: [], match: { page: 2, pageLabel: 'sheet', snippet: 'Grading notes (stand-in).' } })] };
    await p.fill('#libQ', 'grading');
    await p.waitForFunction(() => { const b = document.querySelector('#libList li[data-key="d:503"] .lib-acts button[data-part="preview"]'); return Boolean(b); }, null, { timeout: 8000 }).catch(() => {});
    const planHit = await p.$eval('#libList li[data-key="d:503"] .lib-acts button[data-part="preview"]', b => b.getAttribute('aria-label')).catch(() => null);
    ok('F4: a plan set\u2019s Inside-files hit on its second sheet (seq 9): Preview says sheet 2', planHit === 'Preview Maple Court plans, sheet 2', planHit);
    await p.click('#libList li[data-key="d:503"] .lib-acts button[data-part="preview"]');
    await drawn(p, 2);
    const atSheet = await p.evaluate(() => ({ ind: (document.querySelector('.mpv-root .mpv-ind span') || {}).textContent,
      alt: Array.from(document.querySelectorAll('.mpv-root .mpv-page[data-page="2"] img')).map(i => i.alt).join('|'), text: (document.querySelector('.mpv-root') || {}).textContent || '' }));
    ok('  and opens the reader at that sheet, C-2 (2 of 2)', atSheet.ind === '2 / 2' && /C-2/.test(atSheet.alt + atSheet.text), atSheet);
    const seqsAsked = libAsked(x => x.id === '503' && x.sheet != null && x.preview != null).map(l => l.query.sheet);
    ok('  its picture asked by the sheet\u2019s seq (9), never by its place (2)', seqsAsked.includes('9') && !seqsAsked.includes('2'), seqsAsked);
    await p.keyboard.press('Escape');
    await readerGone(p);
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── W7 ──
  await section('W7 a new conversation closes the reader and lets go of the pictures', async () => {
    const p = await open('module');
    await ask(p, 'show me the gate photo', [fileQ('The gate photo', [GATE], { present: 'file' })]);
    ok('the picture is under the answer', await inlinePic(p, 0));
    const url = await p.$eval('#mathis-log .mathis-pv .mpv-in-pic img', i => i.src);
    await p.click('#mathis-log button.mathis-link');
    await p.waitForSelector('.mpv-root', { timeout: 8000 });
    await p.evaluate(() => window.Mathis.newThread());
    await readerGone(p);
    const after = await p.evaluate(() => ({
      revoked: window.__revoked.slice(), log: document.getElementById('mathis-log').children.length,
      inert: [...document.body.children].filter(c => c.hasAttribute('inert')).map(c => c.id || c.tagName),
    }));
    ok('the reader closes with the conversation, and the page behind is given back', after.inert.length === 0, after.inert);
    ok('  the picture under the old answer is let go of (its address revoked)', after.revoked.includes(url), after.revoked);
    ok('  no dead Back press: the reader\u2019s history entry is gone', await notPreviewState(p));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── W8 ──
  await section('W8 Data Saver: nothing without a tap, not even the reader', async () => {
    const p = await open('module', { saveData: true });
    await ask(p, 'show me the gate photo', [fileQ('The gate photo', [GATE], { present: 'file' })]);
    await p.waitForSelector('#mathis-log .mathis-pv button', { timeout: 8000 });
    await p.waitForTimeout(600);
    const row = () => p.evaluate(() => Array.from(document.querySelectorAll('#mathis-log .mathis-pv')).map(b => ({
      t: (b.querySelector('.mathis-pv-t') || {}).textContent || '', btns: Array.from(b.querySelectorAll('button')).map(x => x.textContent) })));
    let r = await row();
    ok('the file\u2019s row: its name, kind and size (written as everywhere), Preview, Download and Open; no picture',
      r.length === 1 && r[0].t === 'Gate photo.png \u00b7 Picture \u00b7 ' + words.size(GATE.size) && r[0].btns.join(',') === 'Preview,Download,Open'
        && !(await p.$('#mathis-log .mathis-pv .mpv-in-pic')), r);
    ok('  nothing fetched: no signed address, and not even the reader', downloads().length === 0 && S.assets.length === 0, { dl: downloads().map(x => x.url), assets: S.assets });
    await p.click('#mathis-log .mathis-pv button:text-is("Preview")');
    await drawn(p, 1);
    ok('  its Preview fetches the reader then, and shows the file', S.assets.length === 1 && downloads().length === 1 && downloads()[0].query.id === 'v_gate', { assets: S.assets, dl: downloads().map(x => x.url) });
    await p.keyboard.press('Escape');
    await readerGone(p);
    await ask(p, 'show me the spec', [readOf(501, 'Birchwood Lane spec.pdf', 'pdf', true)]);
    await p.waitForFunction(() => { const t = document.querySelectorAll('#mathis-log .mathis-pv .mathis-pv-t'); return t.length === 2 && /pages$/.test(t[1].textContent); }, null, { timeout: 5000 }).catch(() => {});
    r = await row();
    const asked = libAsked(q => q.id === '501' && (q.part != null || q.head != null)).length;
    ok('V5: a library file shown under the answer: its row (name, kind, size and pages, from its details) with Preview and Download, no part fetched',
      r.length === 2 && r[1].t === 'Birchwood Lane spec.pdf \u00b7 PDF \u00b7 ' + words.size(S.docs.get(501).bytes.length) + ' \u00b7 3 pages'
      && r[1].btns.join(',') === 'Preview,Download' && asked === 0 && S.assets.length === 1, { r, asked, assets: S.assets });
    const [saved] = await Promise.all([p.waitForEvent('download', { timeout: 8000 }), p.click('#mathis-log .mathis-pv >> nth=1 >> button:text-is("Download")')]);
    ok('  its Download saves the file', saved.suggestedFilename() === 'Birchwood Lane spec.pdf', saved.suggestedFilename());
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── W9 ──
  await section('W9 a phone, the bucket without CORS: once the page knows, a PDF name opens its tab in the tap, as before the reader', async () => {
    S.crossBucket = true;
    S.bucketCors = false;
    try {
      const p = await open('division', { phone: true });
      await ask(p, 'the contract', [fileQ('The contract', [CPDF])]);
      await p.click('#mathis-log button.mathis-link >> nth=0');
      await p.waitForSelector('.mpv-root .mpv-msg', { timeout: 10000 });
      const said = await p.evaluate(() => ({ msg: document.querySelector('.mpv-root .mpv-msg').textContent,
        btns: Array.from(document.querySelectorAll('.mpv-root button')).filter(b => !b.hidden && b.getClientRects().length > 0).map(b => b.textContent) }));
      ok('the first tap: the reader tries the file, and says it opens in a new tab here, with Download and Open once each',
        /^On this device this file opens in a new tab\./.test(said.msg) && said.btns.join(',') === '\u00d7,Download,Open in a new tab'
          && S.bucketLog.some(l => l.origin === APP), { said, bucket: S.bucketLog });
      await p.keyboard.press('Escape');
      await readerGone(p);
      const n0 = downloads().length;
      const nav = () => S.bucketLog.filter(l => l.url.indexOf('/b/v_pdf?') === 0 && /[?&]inline=1/.test(l.url) && !l.origin).length;
      const v0 = nav();
      const [tab] = await Promise.all([p.context().waitForEvent('page', { timeout: 8000 }), p.click('#mathis-log button.mathis-link >> nth=0')]);
      for (let i = 0; i < 40 && nav() === v0; i++) await p.waitForTimeout(100);
      const d = downloads()[n0] || {};
      const opener = await tab.evaluate(() => window.opener).catch(() => null);
      ok('the next tap opens the tab at once, inside the tap: no reader, the signed address asked inline and opened in the tab, cut off from the page',
        !(await p.$('.mpv-root')) && d.query && d.query.id === 'v_pdf' && d.query.inline === '1' && nav() === v0 + 1 && opener === null,
        { d: d.url, nav: nav() - v0, reader: Boolean(await p.$('.mpv-root')) });
      await tab.close().catch(() => {});
      // The browser itself logs the refused fetch: that is the bucket, not the page.
      const errs = p.errors.filter(e => !/blocked by CORS policy|net::ERR_FAILED/.test(e));
      ok('  no page errors (but the browser\u2019s own note of the refused fetch)', errs.length === 0, errs.join(' | '));
      await close(p);
    } finally { S.crossBucket = false; S.bucketCors = true; }
  });

  // ── W10 ──
  await section('W10 a caption row: on a 390 px phone\u2019s floating panel, name and size above the buttons; on a wide screen, one line', async () => {
    const p = await open('division', { phone: true });
    await ask(p, 'show me the Birchwood contract', [fileQ('The contract', [CPDF], { present: 'file' })]);
    await p.waitForSelector('#mathis-log .mathis-pv .mpv-in-cap button', { timeout: 8000 });
    await p.waitForTimeout(400);
    const cap = await capLayout(p, '#mathis-log .mathis-pv .mpv-in-cap');
    ok('L2: in the panel, the name and size have a line of their own, then Preview, Download and Open together on one row, each at least 40 px tall',
      cap && cap.bs.map(b => b.t).join(',') === 'Preview,Download,Open' && cap.bs.every(b => b.top >= cap.whatBottom)
        && cap.bs.every(b => Math.abs(b.top - cap.bs[0].top) <= 1 && b.h >= 40 && b.right <= cap.rowR + 0.5), cap);
    ok('  the name and size written as everywhere', cap && cap.what === 'Birchwood contract.pdf \u00b7 PDF \u00b7 ' + words.size(CPDF.size), cap && cap.what);
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
    const d = await open('module');
    await ask(d, 'show the gate photo', [fileQ('The gate photo', [{ id: 'v_gate', name: 'Gate photo.png' }], { present: 'file' })]);
    await d.waitForSelector('#mathis-log .mathis-pv .mpv-in-cap button', { timeout: 8000 });
    await d.waitForTimeout(300);
    const wide = await capLayout(d, '#mathis-log .mathis-pv .mpv-in-cap');
    ok('L2: on the wide Mathis page the caption row stays one line',
      wide && wide.bs.length === 3 && wide.bs.every(b => Math.abs(b.top - wide.bs[0].top) <= 1) && wide.bs[0].top < wide.whatBottom && wide.bs[0].bottom > wide.whatTop, wide);
    ok('  no page errors', d.errors.length === 0, d.errors.join(' | '));
    await close(d);
  });

  // ── P13 ──
  await section('P13 the m15 widget (still cached) under this page', async () => {
    S.widget = 'old';
    try {
      const p = await open('module');
      await ask(p, 'what does the spec say about curbs?', [SOURCES, fileQ('The gate photo', [GATE], { present: 'file' })]);
      const r = (S.posts[S.posts.length - 1] || {}).renders;
      ok('it claims no previews, so the server offers it none', Array.isArray(r) && !r.includes('preview'), r);
      const btns = await p.$$eval('#mathis-log button', bs => bs.map(b => b.textContent));
      ok('  no Preview anywhere in the chat, Download as before', !btns.includes('Preview') && btns.includes('Download'), btns);
      ok('  a file name opens a tab as before; nothing is shown under the answer', !(await p.$('#mathis-log .mathis-pv')) && downloads().length === 0);
      await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(p); // the Library: at the chats column's foot, behind the menu button under 900 px
      await p.waitForFunction(() => document.querySelectorAll('#libList li.lib-i').length >= 5, null, { timeout: 8000 });
      const rows = await drawerRows(p);
      ok('  the drawer offers no Preview (the page asks the widget first)', rows.every(x => !x.acts.includes('Preview')) && (rows.find(x => x.key === 'd:501') || { acts: [] }).acts[0] === 'Download', rows);
      ok('  the reader is never fetched; no page errors', S.assets.length === 0 && p.errors.length === 0, [S.assets, p.errors]);
      await close(p);
    } finally { S.widget = 'new'; }
  });
  await section('P13 this widget under the m15 page (a tab open since before)', async () => {
    S.page = 'old';
    try {
      const p = await open('module');
      await ask(p, 'what does the spec say about curbs?', [SOURCES]);
      await p.click('#mathis-log .mathis-src-list li >> nth=0 >> button:text-is("Preview")');
      await drawn(p, 2);
      ok('Preview in the chat works: the reader at the passage\u2019s page', (await ind(p)) === '2 / 3', await ind(p));
      await p.keyboard.press('Escape');
      await readerGone(p);
      await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(p); // the Library: at the chats column's foot, behind the menu button under 900 px
      await p.waitForFunction(() => document.querySelectorAll('#libList li.lib-i').length >= 5, null, { timeout: 8000 });
      const rows = await drawerRows(p);
      ok('  the old drawer is as it was: no Preview, Download first', rows.every(x => !x.acts.includes('Preview')) && (rows.find(x => x.key === 'd:501') || { acts: [] }).acts[0] === 'Download', rows);
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    } finally { S.page = 'new'; }
  });
  await section('P13 an older server (no stored text, no present)', async () => {
    S.oldServer = true;
    try {
      const p = await open('module');
      await ask(p, 'what is in the Pinecrest scope?', [Object.assign({}, readOf(504, 'Pinecrest scope.docx', 'docx', false))]);
      ok('no present: nothing is shown under the answer', !(await p.$('#mathis-log .mathis-pv')));
      await p.click('#mathis-log .mathis-src-list li >> nth=0 >> button:text-is("Preview")');
      await p.waitForSelector('.mpv-root .mpv-msg', { timeout: 10000 });
      const said = await p.textContent('.mpv-root .mpv-msg');
      ok('  a Word file\u2019s Preview says "No text preview", with Download', /^No text preview/.test(said) && /Download/.test(said), said);
      await p.keyboard.press('Escape');
      await readerGone(p);
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    } finally { S.oldServer = false; }
  });

  await browser.close();
  server.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
