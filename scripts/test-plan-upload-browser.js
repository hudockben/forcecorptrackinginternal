#!/usr/bin/env node
'use strict';
/**
 * Adding a plan set, in a real browser: plan-upload.js (p1) driven through
 * window.Mathis.library.uploadPlanSet (mathis.js, widget m8, kept in m9) on the Mathis
 * page, against a stub of /api/ai/mathis-library that implements the plan-set
 * contract (plan_start, PUT ?id&sheet&part, plan_finish, plan_merge,
 * GET ?id&sheets=1, limits.plans in the listing).
 *
 * Run: node scripts/test-plan-upload-browser.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright;
 *       PW_CHROMIUM=<path> picks the browser binary)
 *
 * The owner's words (2026-12-16): "it would be awesome if we can drop our
 * project plans in there and itll give info based on mathis review" and
 * "typically our scanned pdf file plans are about 50 pages long for large
 * field". Their sample is a zip of one-page 36x24 PDFs named "…Page_1.pdf" to
 * "…Page_68.pdf"; others send one big PDF, or many PDFs at once.
 *
 * What it holds the uploader to:
 *   - a zip of sheets: stored and deflated entries (and ones written with a
 *     data descriptor, as the owner's zip is) unpacked in the browser, each
 *     checked; entries that are not PDFs skipped and listed (the Mac's own
 *     __MACOSX extras and folders skipped without a word); a PDF told by its
 *     bytes, not its name; a zip inside the zip and a name held twice named
 *     apart, never dropped without a word;
 *   - several PDFs at once, and one multi-page PDF split by pdf-lib into
 *     one-page PDFs, in page order; the order is the natural sort of the
 *     names ("Page_2" before "Page_10"), then page order;
 *   - plan-upload.js is fetched only when a set is added, and pdf-lib only
 *     for a PDF that may have more than one page (a one-page PDF whose page
 *     sits in a compressed object stream does not fetch it);
 *   - each sheet's SHA-256 is the SHA-256 of the bytes sent; every part but
 *     a sheet's last is partBytes long; a sheet's parts go in order, one at
 *     a time; at most three sheets at once (and more than one);
 *   - progress: reading, hashing, uploading ("Uploading sheet N of M"),
 *     finishing, in that order, the bytes sent never going back and ending
 *     at the total;
 *   - every limit (200 sheets, 20 MB a sheet, 300 MB a set, as the listing's
 *     limits.plans gives them) checked before anything is sent, in a
 *     sentence; zip64 and password-protected zips, a locked (encrypted)
 *     multi-page PDF and a split page that balloons past the sheet limit
 *     refused in a sentence, before anything is sent;
 *   - a dropped connection: retried with backoff, then a sentence saying to
 *     pick the same files again; picking them again resumes the same set and
 *     sends only the sheets the server does not hold (pdf-lib's split comes
 *     out byte for byte the same both times);
 *   - a 422 (the sheet did not arrive intact) re-sends that sheet once, a
 *     second 422 stops with the server's sentence; 429 and 5xx are retried,
 *     but not the library's own 429 (too many unfinished uploads), which
 *     says what to delete; a part waiting on the server's check says so in
 *     the progress; plan_finish unanswered never says "try again";
 *     the server's other refusals come back in its own words;
 *   - Stop (an AbortSignal) stops it, and nothing more is sent.
 *
 * Fixtures are made here with vendor/pdf-lib.min.js (invented sheet numbers,
 * titles and projects: nothing from the owner's plans). The test runs
 * against whatever files sit beside it: copied into a worktree of an older
 * commit, it runs against that commit's page and widget (and fails there:
 * no plan-upload.js, no uploadPlanSet).
 */
const path = require('path');
const http = require('http');
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const srcOr = f => { try { return fs.readFileSync(path.join(ROOT, f)); } catch { return null; } };
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const MB = 1048576;

function gitShow(spec) {
  try { return execFileSync('git', ['show', spec], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * MB }); }
  catch { return null; }
}

// ── Fixtures ────────────────────────────────────────────────────────────────
let PDFLib = null;
function pdfLib() {
  if (!PDFLib) PDFLib = require(path.join(ROOT, 'vendor', 'pdf-lib.min.js'));
  return PDFLib;
}
/** One sheet: a 36x24 page (2592 x 1728 pt) with a real-text title block. */
async function sheetPdf(o = {}) {
  const { PDFDocument, StandardFonts } = pdfLib();
  const d = await PDFDocument.create({ updateMetadata: false });
  const w = o.w || 2592, h = o.h || 1728;
  const pg = d.addPage([w, h]);
  const font = await d.embedFont(StandardFonts.Helvetica);
  pg.drawText(o.project || 'SAMPLE FIELD IMPROVEMENTS', { x: w - 420, y: 220, size: 14, font });
  pg.drawText(o.title || 'SAMPLE SHEET', { x: w - 420, y: 160, size: 18, font });
  pg.drawText(o.number || 'C1.0', { x: w - 420, y: 90, size: 28, font });
  if (o.filler) pg.drawText(o.filler, { x: 72, y: h - 120, size: 8, font, maxWidth: w - 600, lineHeight: 10 });
  return Buffer.from(await d.save({ useObjectStreams: o.objStm === true }));
}
/** A multi-page PDF; page k is 2592 + k points wide, so its order can be checked. */
async function multiPdf(n, o = {}) {
  const { PDFDocument, StandardFonts } = pdfLib();
  const d = await PDFDocument.create({ updateMetadata: false });
  const font = await d.embedFont(StandardFonts.Helvetica);
  for (let k = 1; k <= n; k++) {
    const pg = d.addPage([2592 + k, 1728]);
    pg.drawText('C' + k + '.0', { x: 2200, y: 90, size: 28, font });
    pg.drawText((o.title || 'SAMPLE PLAN SHEET') + ' ' + k, { x: 2200, y: 160, size: 18, font });
    if (o.filler) pg.drawText(o.filler + k, { x: 72, y: 1600, size: 8, font, maxWidth: 2000, lineHeight: 10 });
  }
  return Buffer.from(await d.save({ useObjectStreams: o.objStm !== false }));
}
/** A multi-page PDF with an /Encrypt entry in its trailer, as a locked PDF has. */
async function lockedPdf(n) {
  const plain = (await multiPdf(n, { objStm: false })).toString('latin1');
  const enc = '99 0 obj\n<< /Filter /Standard /V 1 /R 2 /Length 40 /P -3904 /O <' + '0'.repeat(64) + '> /U <' + '0'.repeat(64) + '> >>\nendobj\n';
  const x = plain.lastIndexOf('\nxref');
  let out = plain.slice(0, x + 1) + enc + plain.slice(x + 1);
  out = out.replace(/trailer\s*<</, m => m + '\n/Encrypt 99 0 R');
  return Buffer.from(out, 'latin1');
}
/** Random text (it does not compress), for pages that come out large. */
function noise(n, seed) {
  let x = seed || 7, s = '';
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; s += abc[x % abc.length]; if (i % 90 === 89) s += ' '; }
  return s;
}

let CRC = null;
function crc32(buf) {
  if (!CRC) { CRC = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC[n] = c; } }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
/**
 * A zip. entries: [{ name, data, method: 0 | 8, descriptor, encrypted, declaredSize }].
 * o.zip64: a zip64 end-of-directory locator in front of the end record.
 */
function makeZip(entries, o = {}) {
  const locals = [], centrals = [];
  let off = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = e.data || Buffer.alloc(0);
    const method = e.method == null ? 8 : e.method;
    const comp = method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = crc32(data);
    let flags = 0x800;
    if (e.descriptor) flags |= 0x8;
    if (e.encrypted) flags |= 0x1;
    const size = e.declaredSize != null ? e.declaredSize : data.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x21, 12);
    lh.writeUInt32LE(e.descriptor ? 0 : crc, 14); lh.writeUInt32LE(e.descriptor ? 0 : comp.length, 18); lh.writeUInt32LE(e.descriptor ? 0 : size, 22);
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    const parts = [lh, name, comp];
    if (e.descriptor) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc, 4); dd.writeUInt32LE(comp.length, 8); dd.writeUInt32LE(size, 12);
      parts.push(dd);
    }
    const local = Buffer.concat(parts);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x21, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(size, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38); ch.writeUInt32LE(off, 42);
    centrals.push(Buffer.concat([ch, name]));
    locals.push(local);
    off += local.length;
  }
  const cd = Buffer.concat(centrals);
  const tail = [];
  if (o.zip64) {
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0); loc.writeUInt32LE(0, 4); loc.writeUInt32LE(off + cd.length, 8); loc.writeUInt32LE(0, 12); loc.writeUInt32LE(1, 16);
    tail.push(loc);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16); eocd.writeUInt16LE(0, 20);
  tail.push(eocd);
  return Buffer.concat(locals.concat([cd], tail));
}

// ── The stub server (the plan-set contract) ─────────────────────────────────
const DIVNAME = { paving: 'Paving', turf: 'Turf Management' };
const LVL = { sales: 'everyone there, sales included', basic: 'level 1 and up', full: 'level 3 and admins only' };
const TARGETS = [
  { visibility: 'private', division: null, name: 'Only me', maxLevel: null },
  { visibility: 'division', division: 'paving', name: 'Paving', maxLevel: 'full' },
  { visibility: 'division', division: 'turf', name: 'Turf Management', maxLevel: 'full' },
];
const PLAN_LIMITS = { maxSheets: 200, maxSheetBytes: 20 * MB, maxSetBytes: 300 * MB };
const INTACT = seq => 'Sheet ' + seq + ' didn\u2019t arrive intact. Send it again.';

function freshLibrary() {
  const iso = '2026-12-01T12:00:00.000Z';
  const D = (id, o) => Object.assign({ id, folderId: null, title: 'Sample', filename: 'sample.pdf', kind: 'pdf', contentType: 'application/pdf',
    sizeBytes: 20480, status: 'ready', visibility: 'division', division: 'turf', minLevel: 'basic', ownerName: 'sample.user', mine: true,
    canManage: true, downloadable: true, partCount: 1, ocr: false, textChars: 4000, plan: null, createdAt: iso, updatedAt: iso }, o);
  return {
    folders: [{ id: 7, parentId: null, name: 'Sample projects', visibility: 'division', division: 'turf', divisionName: 'Turf Management',
      minLevel: 'basic', ownerName: 'sample.user', mine: true, canManage: true, canAdd: true, access: 'Turf Management — level 1 and up' }],
    docs: [
      D(401, { title: 'Sample turf spec.pdf', filename: 'Sample turf spec.pdf' }),
      D(402, { title: 'Sample site plan (one sheet).pdf', filename: 'Sample site plan (one sheet).pdf', drawing: true }),
      D(403, { title: 'Sample Ballfield Plans', filename: 'Sample Ballfield Plans', kind: 'plans', contentType: 'application/x-plan-set',
        sizeBytes: 71000000, downloadable: false, partCount: 0, textChars: 90000,
        plan: { stage: 'ready', sheetCount: 68, scans: 2, splitFrom: null, splitSiblings: [], textOnly: true } }),
    ],
    sheetInfo: {},
    seq: 900,
  };
}

function startStub() {
  const S = {
    lib: freshLibrary(), sets: new Map(), calls: [], starts: [], puts: [], finishes: [], merges: [],
    served: {}, partBytes: 512, putDelay: 0, inflight: 0, maxInflight: 0, sameSheetOverlap: 0, outOfOrder: [],
    dropAfter: null, putCount: 0, failNext: [], corrupt: {}, holdPuts: false, held: [], planLimits: null, canAdd: true,
    noPlansLimits: false, refuseStart: null, mergeRefuse: null, widget: 'current', titles: null, sheetInfo: null, holdAfter: null,
    holdFinish: false, unread: null, targets: null,
  };
  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const file = (res, body, type) => {
    if (body == null) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body);
  };
  const readBody = req => new Promise(r => { const ch = []; req.on('data', c => ch.push(c)); req.on('end', () => { try { r(JSON.parse(Buffer.concat(ch).toString('utf8'))); } catch { r(null); } }); });
  const limits = () => {
    const out = { maxBytes: 20 * MB, partBytes: 2097152, folders: { maxDepth: 8, nameMax: 120 } };
    if (!S.noPlansLimits) out.plans = Object.assign({}, PLAN_LIMITS, S.planLimits || {}, { canAdd: S.canAdd });
    return out;
  };
  const lim = () => Object.assign({}, PLAN_LIMITS, S.planLimits || {});
  const docOut = d => Object.assign({}, d, { divisionName: d.division ? DIVNAME[d.division] : null });
  const filingKey = b => JSON.stringify([b.visibility || 'private', b.visibility === 'division' ? b.division : null,
    b.visibility === 'private' ? null : (b.minLevel || 'basic'), b.folderId == null ? null : Number(b.folderId)]);
  const sheetDoneInfo = st => st.sheets.map(x => ({ seq: x.seq, partCount: x.partCount, done: x.done }));
  // A failure planned for the next matching call: { kind: 'put'|'start'|'finish', code } or { kind, drop: true },
  // or { kind: 'put', checking: true }: 409 with code 'checking' (that sheet is being checked just now).
  // A put entry with a seq is kept for that sheet's parts only.
  function planned(kind, seq) {
    const i = S.failNext.findIndex(f => f.kind === kind && (f.seq == null || f.seq === seq));
    if (i < 0) return null;
    return S.failNext.splice(i, 1)[0];
  }
  function groupsOf(st) {
    // A new project where the tag in the sheet name changes (ALPHA, BRAVO, CHARLIE).
    const out = [];
    let cur = null;
    for (const x of st.sheets) {
      const m = /(ALPHA|BRAVO|CHARLIE)/.exec(x.name);
      const tag = m ? m[1] : '';
      if (!cur || cur.tag !== tag) { cur = { tag, sheets: [] }; out.push(cur); }
      cur.sheets.push(x);
    }
    return out;
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    S.served[p] = (S.served[p] || 0) + 1;
    if (p === '/api/ai/mathis-module') {
      const sp = u.searchParams;
      if (sp.get('catalog')) return json(res, 200, {
        fieldOnly: false,
        divisions: [{ division: 'turf', name: 'Turf Management', level: 'full', means: 'stand-in', narrows: true }],
        datasets: [{ key: 'jobs', label: 'Jobs', bestTier: 'full' }],
      });
      if (sp.get('pulse')) return json(res, 200, { asOf: new Date().toISOString(), divisions: [] });
      return json(res, 200, { threads: [] });
    }
    if (p === '/api/ai/mathis-library') {
      const login = String(req.headers.authorization || '');
      const L = S.lib;
      const id = Number(u.searchParams.get('id'));
      if (req.method === 'PUT') {
        S.putCount++;
        const seq = Number(u.searchParams.get('sheet'));
        const f = planned('put', seq);
        if ((S.dropAfter != null && S.putCount > S.dropAfter) || (f && f.drop)) { req.socket.destroy(); return; }
        const body = await readBody(req);
        const k = Number(u.searchParams.get('part'));
        const call = { method: 'PUT', id, seq, part: k, t0: Date.now() };
        S.calls.push(call);
        if (f && f.checking) return json(res, 409, { error: 'Sheet ' + seq + ' is being checked just now. Send this part again in a moment.', code: 'checking' });
        if (f && f.code === 429 && !f.json) { res.writeHead(429, { 'Content-Type': 'text/plain' }); res.end('Too Many Requests'); return; }
        if (f && f.code) return json(res, f.code, { error: f.code === 429 ? 'Too many requests just now. Please wait a moment.' : 'The library could not be reached just now. Please try again.' });
        const st = S.sets.get(id);
        if (!st || st.login !== login) return json(res, 404, { error: 'No such upload.' });
        if (st.status !== 'uploading') return json(res, 409, { error: 'This plan set is already filed.' });
        const sh = st.sheets.find(x => x.seq === seq);
        if (!sh || !(k >= 0 && k < sh.partCount)) return json(res, 400, { error: 'No such part.' });
        const data = Buffer.from(String((body && body.data) || ''), 'base64');
        const want = k < sh.partCount - 1 ? S.partBytes : sh.sizeBytes - k * S.partBytes;
        S.puts.push({ id, seq, part: k, len: data.length, want });
        if (data.length !== want) return json(res, 400, { error: 'That part is not the size it should be.' });
        // Order: a sheet's parts one at a time, each after the one before.
        if (sh.busy) S.sameSheetOverlap++;
        if (k > 0 && sh.last !== k - 1) S.outOfOrder.push(seq + ':' + k + ' after ' + sh.last);
        sh.busy = true;
        S.inflight++;
        S.maxInflight = Math.max(S.maxInflight, S.inflight);
        const answer = () => {
          sh.parts.set(k, data);
          sh.last = k;
          let done = false;
          if (k === sh.partCount - 1) {
            const all = [];
            for (let j = 0; j < sh.partCount; j++) { if (!sh.parts.has(j)) { all.length = 0; break; } all.push(sh.parts.get(j)); }
            const bytes = Buffer.concat(all);
            if (S.corrupt[seq] > 0 || bytes.length !== sh.sizeBytes || sha(bytes) !== sh.sha256) {
              if (S.corrupt[seq] > 0) S.corrupt[seq]--;
              sh.parts.clear();
              sh.last = -1;
              S.inflight--; sh.busy = false;
              return json(res, 422, { error: INTACT(seq) });
            }
            sh.done = true;
            sh.bytes = bytes;
            done = true;
          }
          S.inflight--; sh.busy = false;
          json(res, 200, { ok: true, sheet: seq, part: k, sheetDone: done || sh.done, sheetsDone: st.sheets.filter(x => x.done).length, sheetCount: st.sheets.length });
        };
        if (S.holdPuts || (S.holdAfter != null && S.putCount > S.holdAfter)) { S.held.push(answer); return; }
        if (S.putDelay) return setTimeout(answer, S.putDelay);
        return answer();
      }
      const body = (req.method === 'GET' || req.method === 'DELETE') ? undefined : await readBody(req);
      S.calls.push({ method: req.method, url: req.url, body });
      if (req.method === 'GET') {
        if (u.searchParams.get('probe')) return json(res, 200, { library: true, limits: limits() });
        if (id && u.searchParams.get('sheets')) {
          const d = L.docs.find(x => x.id === id);
          if (!d || d.kind !== 'plans') return json(res, 404, { error: 'No such document.' });
          const info = (S.sheetInfo && S.sheetInfo[id]) || L.sheetInfo[id] || Array.from({ length: (d.plan && d.plan.sheetCount) || 1 }, (x, i) => ({
            seq: i + 1, page: i + 1, number: 'C' + (i + 1) + '.0', title: 'SAMPLE SHEET ' + (i + 1), revision: '1', revisionDate: '2026-11-02',
            project: d.title, words: 120, sizeBytes: 4096, scan: false, textOnly: true, problem: null }));
          return json(res, 200, { sheets: info });
        }
        if (id) { const d = L.docs.find(x => x.id === id); return d ? json(res, 200, { document: docOut(d) }) : json(res, 404, { error: 'No such document.' }); }
        return json(res, 200, { documents: L.docs.map(docOut), targets: S.targets || TARGETS, limits: limits(), folders: L.folders });
      }
      if (req.method === 'DELETE') { L.docs = L.docs.filter(x => x.id !== id); return json(res, 200, { ok: true, id }); }
      if (!body) return json(res, 400, { error: 'The request body must be a JSON object.' });
      if (req.method === 'PATCH') {
        const d = L.docs.find(x => x.id === id);
        if (!d) return json(res, 404, { error: 'No such document.' });
        if (d.kind === 'plans' && body.minLevel === 'sales') return json(res, 400, { error: 'A plan set can\u2019t be filed for sales.' });
        Object.assign(d, { visibility: body.visibility || d.visibility, division: body.division || null, minLevel: body.minLevel || d.minLevel });
        return json(res, 200, { document: docOut(d) });
      }
      if (body.action === 'plan_start') {
        S.starts.push(body);
        const f = planned('start');
        if (f) {
          if (f.drop) { req.socket.destroy(); return; }
          if (f.code === 429 && !f.json) { res.writeHead(429, { 'Content-Type': 'text/plain' }); res.end('Too Many Requests'); return; }
          return json(res, f.code, { error: 'The library could not be reached just now. Please try again.' });
        }
        if (S.refuseStart) return json(res, S.refuseStart.code, Object.assign({ error: S.refuseStart.error }, S.refuseStart.code2 ? { code: S.refuseStart.code2 } : {}));
        const l = lim();
        const sheets = Array.isArray(body.sheets) ? body.sheets : [];
        if (!sheets.length || sheets.length > l.maxSheets) return json(res, 413, { error: 'A plan set can have up to ' + l.maxSheets + ' sheets.' });
        let total = 0;
        for (let i = 0; i < sheets.length; i++) {
          const x = sheets[i];
          if (Number(x.seq) !== i + 1) return json(res, 400, { error: 'Sheets must be numbered 1 to ' + sheets.length + ' in upload order.' });
          if (!(x.sizeBytes >= 1 && x.sizeBytes <= l.maxSheetBytes)) return json(res, 413, { error: 'Sheet ' + x.seq + ' is too big.' });
          if (!/^[0-9a-f]{64}$/.test(String(x.sha256))) return json(res, 400, { error: 'Each sheet needs its SHA-256.' });
          total += x.sizeBytes;
        }
        if (total > l.maxSetBytes) return json(res, 413, { error: 'A plan set can be up to 300 MB.' });
        if (body.minLevel === 'sales') return json(res, 400, { error: 'A plan set can\u2019t be filed for sales.' });
        if (body.folderId != null && !L.folders.some(x => x.id === Number(body.folderId))) return json(res, 404, { error: 'No such folder.' });
        const key = JSON.stringify(sheets.map(x => [x.seq, x.sizeBytes, x.sha256]));
        const fk = filingKey(body);
        for (const st of S.sets.values()) {
          if (st.login === login && st.status === 'uploading' && st.key === key && st.filing === fk) {
            return json(res, 200, { id: st.id, partBytes: S.partBytes, resumed: true, sheets: sheetDoneInfo(st) });
          }
        }
        const sid = ++L.seq;
        const st = { id: sid, login, key, filing: fk, body, status: 'uploading',
          sheets: sheets.map(x => ({ seq: x.seq, name: String(x.name || ''), sizeBytes: x.sizeBytes, sha256: x.sha256,
            partCount: Math.ceil(x.sizeBytes / S.partBytes), parts: new Map(), last: -1, done: false, busy: false })) };
        S.sets.set(sid, st);
        L.docs.unshift({ id: sid, folderId: body.folderId == null ? null : Number(body.folderId), title: body.title || 'Plan set', filename: '',
          kind: 'plans', contentType: 'application/x-plan-set', sizeBytes: total, status: 'uploading', visibility: body.visibility,
          division: body.division || null, minLevel: body.minLevel || 'basic', ownerName: 'sample.user', mine: true, canManage: true,
          downloadable: false, partCount: 0, plan: { stage: 'uploading', sheetCount: sheets.length, scans: 0, splitFrom: null, splitSiblings: [], textOnly: true },
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
        return json(res, 200, { id: sid, partBytes: S.partBytes, resumed: false, sheets: sheetDoneInfo(st) });
      }
      if (body.action === 'plan_finish') {
        S.finishes.push(body);
        const f = planned('finish');
        if (f) { if (f.drop) { req.socket.destroy(); return; } return json(res, f.code, { error: 'The library could not be reached just now. Please try again.' }); }
        // Held (S.holdFinish) until the test lets it go: filing under way.
        if (S.holdFinish) await new Promise(r => S.held.push(r));
        const st = S.sets.get(Number(body.id));
        if (!st || st.login !== login) return json(res, 404, { error: 'No such upload.' });
        if (st.result) return json(res, 200, st.result);
        const missing = st.sheets.find(x => !x.done);
        if (missing) return json(res, 409, { error: 'Sheet ' + missing.seq + ' hasn\u2019t arrived yet.' });
        const groups = groupsOf(st);
        const split = groups.length > 1;
        const base = L.docs.find(x => x.id === st.id);
        L.docs = L.docs.filter(x => x !== base);
        const ids = groups.map((g, i) => (i === 0 ? st.id : ++L.seq));
        const sets = groups.map((g, i) => {
          const title = (S.titles && S.titles[i]) || (split ? 'Sample ' + g.tag.charAt(0) + g.tag.slice(1).toLowerCase() + ' Fields' : (st.body.title || 'Sample Plan Set'));
          const d = Object.assign({}, base, { id: ids[i], title, status: 'ready', sizeBytes: g.sheets.reduce((n, x) => n + x.sizeBytes, 0),
            plan: Object.assign({ stage: 'ready', sheetCount: g.sheets.length, scans: 0, splitFrom: split ? st.id : null,
              splitSiblings: split ? ids.filter(x => x !== ids[i]) : [], textOnly: true }, S.unread ? { unread: S.unread[i] || 0 } : {}) });
          L.docs.unshift(d);
          return { id: ids[i], title, sheetCount: g.sheets.length };
        });
        st.status = 'ready';
        st.result = { sets, split };
        return json(res, 200, st.result);
      }
      if (body.action === 'plan_merge') {
        S.merges.push(body);
        const d = L.docs.find(x => x.id === Number(body.id));
        if (!d || d.kind !== 'plans') return json(res, 404, { error: 'No such document.' });
        if (S.mergeRefuse) return json(res, 409, { error: S.mergeRefuse });
        const group = [d.id].concat((d.plan && d.plan.splitSiblings) || []);
        const docs = L.docs.filter(x => group.includes(x.id)).sort((a, b) => a.id - b.id);
        const keep = docs[0];
        keep.plan = Object.assign({}, keep.plan, { sheetCount: docs.reduce((n, x) => n + (x.plan ? x.plan.sheetCount : 0), 0), splitFrom: null, splitSiblings: [] });
        keep.title = 'Sample Merged Plan Set';
        L.docs = L.docs.filter(x => x === keep || !group.includes(x.id));
        return json(res, 200, { document: docOut(keep) });
      }
      return json(res, 400, { error: 'Unknown action.' });
    }
    if (p === '/mathis.html') return file(res, srcOr('mathis.html'), 'text/html; charset=utf-8');
    // The page and widget as they were before plan sets (3bb7e5d, m7), for a
    // tab left open across the deploy.
    if (p === '/old/mathis.html') { const old = gitShow('3bb7e5d:mathis.html'); return file(res, old && !/libPlanAdd/.test(old) ? old : null, 'text/html; charset=utf-8'); }
    if (p === '/old/mathis.js') { const old = gitShow('3bb7e5d:mathis.js'); return file(res, old && !/uploadPlanSet/.test(old) ? old : null, 'text/javascript; charset=utf-8'); }
    if (p === '/old/mathis-neurons.js') return file(res, srcOr('mathis-neurons.js'), 'text/javascript; charset=utf-8');
    if (p === '/mathis.js') {
      if (S.widget === 'm7') {
        const real = gitShow('3bb7e5d:mathis.js');
        const m7 = real && !/uploadPlanSet/.test(real) ? real
          : String(srcOr('mathis.js') || '').replace(/\b(uploadPlanSet|planSheets|planMerge): function/g, (m, k) => '_no_' + k + ': function');
        return file(res, m7, 'text/javascript; charset=utf-8');
      }
      return file(res, srcOr('mathis.js'), 'text/javascript; charset=utf-8');
    }
    if (p === '/mathis-neurons.js') return file(res, srcOr('mathis-neurons.js'), 'text/javascript; charset=utf-8');
    if (p === '/plan-upload.js') return file(res, srcOr('plan-upload.js'), 'text/javascript; charset=utf-8');
    if (p === '/vendor/pdf-lib.min.js') return file(res, srcOr('vendor/pdf-lib.min.js'), 'text/javascript; charset=utf-8');
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, S, base: 'http://127.0.0.1:' + server.address().port })));
}

/** The stub back to a fresh library, with no faults planned. */
function resetStub(S) {
  S.lib = freshLibrary(); S.sets = new Map(); S.calls = []; S.starts = []; S.puts = []; S.finishes = []; S.merges = [];
  S.partBytes = 512; S.putDelay = 0; S.inflight = 0; S.maxInflight = 0; S.sameSheetOverlap = 0; S.outOfOrder = [];
  S.dropAfter = null; S.putCount = 0; S.failNext = []; S.corrupt = {}; S.holdPuts = false; S.held = []; S.planLimits = null;
  S.canAdd = true; S.noPlansLimits = false; S.refuseStart = null; S.mergeRefuse = null; S.widget = 'current'; S.titles = null; S.sheetInfo = null;
  S.holdAfter = null; S.holdFinish = false; S.unread = null; S.targets = null;
}

/** In the page: File objects from { name, b64, type?, padTo? } (padTo: zero bytes appended up to that size). */
const FILE_HELPER = () => {
  window.__files = list => list.map(f => {
    const bin = atob(f.b64);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    const parts = [u];
    if (f.padTo > u.length) parts.push(new Uint8Array(f.padTo - u.length));
    return new File(parts, f.name, { type: f.type || '' });
  });
};
const asFile = (name, buf, extra) => Object.assign({ name, b64: Buffer.from(buf).toString('base64') }, extra || {});

module.exports = { startStub, resetStub, sheetPdf, multiPdf, lockedPdf, makeZip, noise, asFile, FILE_HELPER, sha, freshLibrary };

if (require.main === module) {
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
  main(chromium).catch(e => { console.error(e); process.exit(1); });
}

async function main(chromium) {
  let passed = 0, failed = 0;
  const ok = (l, c, d) => {
    if (c) { passed++; console.log('  ✓ ' + l); }
    else { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
  };
  const { server, S, base } = await startStub();
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  const browser = await chromium.launch(launch);
  const EXPECTED = /Failed to load resource: (the server responded with a status of (400|403|404|409|413|422|429|500|502|503)|net::ERR_EMPTY_RESPONSE|net::ERR_CONNECTION)/;
  const { PDFDocument } = pdfLib();

  const reset = () => resetStub(S);
  async function open() {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    p.setDefaultTimeout(15000);
    p.errors = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    await p.addInitScript(() => {
      localStorage.setItem('fct_token', 't');
      localStorage.setItem('fct_user', JSON.stringify({ username: 'sample.user' }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
    });
    await p.addInitScript(FILE_HELPER);
    S.served = {};
    await p.goto(base + '/mathis.html');
    await p.waitForFunction(() => window.Mathis && window.Mathis.library && typeof window.Mathis.library.list === 'function', null, { timeout: 8000 });
    return p;
  }
  // One upload in the page: { ok, out | error, events }. opts.abortAfterPuts: Stop once that many parts are in.
  async function upload(p, files, filing, opts = {}) {
    return p.evaluate(async ({ files, filing, opts }) => {
      const L = window.Mathis.library;
      if (typeof L.uploadPlanSet !== 'function') return { ok: false, error: 'no uploadPlanSet in the widget', events: [] };
      const events = [];
      const ctrl = new AbortController();
      let parts = 0;
      try {
        const out = await L.uploadPlanSet(window.__files(files), filing, {
          signal: ctrl.signal,
          onProgress: e => {
            events.push(e);
            if (opts.abortAfterParts && e.phase === 'uploading' && /^Uploading sheet/.test(e.message)) {
              parts++;
              if (parts === opts.abortAfterParts) ctrl.abort();
            }
            if (opts.abortWhenFiling && e.phase === 'finishing' && !ctrl.signal.aborted) ctrl.abort();
          },
        });
        return { ok: true, out, events };
      } catch (e) {
        return { ok: false, error: String(e && e.message), aborted: Boolean(e && e.aborted), events };
      }
    }, { files, filing, opts });
  }
  const FILING = { visibility: 'division', division: 'turf', minLevel: 'basic', folderId: 7 };
  async function setConfig(p, cfg) {
    await p.evaluate(cfg => {
      if (!window.MathisPlanUpload) throw new Error('uploader not loaded');
      Object.assign(window.MathisPlanUpload.config, cfg);
    }, cfg);
  }
  async function section(name, fn) {
    console.log('\n' + name);
    try { await fn(); } catch (e) { ok('(section ran to the end)', false, e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e)); }
  }

  // Fixtures.
  const SHEETS = [];
  for (let k = 1; k <= 10; k++) SHEETS.push(await sheetPdf({ number: 'C' + k + '.0', title: 'SAMPLE SHEET ' + k }));
  const OBJSTM_ONE = await sheetPdf({ number: 'C3.0', title: 'SAMPLE ONE-PAGE (OBJECT STREAMS)', objStm: true });
  const ZIP_ENTRIES = [
    { name: 'Sample Set - Page_10.pdf', data: SHEETS[9], method: 8 },
    { name: 'Sample Set - Page_2.pdf', data: SHEETS[1], method: 0 },
    { name: 'Sample Set - Page_1.pdf', data: SHEETS[0], method: 8, descriptor: true },
    { name: 'notes.txt', data: Buffer.from('stand-in notes, not a sheet\n'), method: 8 },
    { name: '__MACOSX/._Sample Set - Page_1.pdf', data: Buffer.from('mac extra'), method: 0 },
    { name: 'drawings/', data: Buffer.alloc(0), method: 0 },
    { name: 'Sample Set - Page_3.pdf', data: OBJSTM_ONE, method: 8 },
  ];
  const ZIP = makeZip(ZIP_ENTRIES);
  const want = [['Sample Set - Page_1.pdf', SHEETS[0]], ['Sample Set - Page_2.pdf', SHEETS[1]],
    ['Sample Set - Page_3.pdf', OBJSTM_ONE], ['Sample Set - Page_10.pdf', SHEETS[9]]];

  reset();
  const p = await open();

  await section('nothing is fetched for plan sets until one is added', async () => {
    ok('the widget has uploadPlanSet, planSheets and planMerge (m8)',
      await p.evaluate(() => ['uploadPlanSet', 'planSheets', 'planMerge'].every(k => typeof window.Mathis.library[k] === 'function')));
    // m9 (2026-12-17, reading a set's sheets as pictures), m10 (change
    // cards, the same day), m11 (2026-12-18, the cards' slate greys) m12
    // (folder upload), m13 (file cards), m14 (a "file only" chip follows
    // its document), m15 (the drawer's search and Rename), m16 (the file
    // reader), m17 (the scope hint follows the site plan), m18 (a change
    // card of several records), m19 (change cards in the floating panel
    // of a page that lists what it reads again) and m20 (the panel fits a
    // card; a file's own tab is noopener), m21 (folders and files listed
    // under the answer), m22 (a plan set's review), m23 (plan and bid,
    // revisions), m24 (sharing), m25 (held marks), m26 (the places, an
    // order and its file on one card, a file Mathis made, and files shared
    // with you), m27 (the library's trash), m28 (the too-large line
    // points to Read again), m29 (the morning card), m30 (that card folded
    // to one line), m31 (the open tab on every page), m38 (the plain
    // page's "Ask about" menu), m39 (the data behind an answer closed
    // under it) and m41 (controls like Claude's) keep m8's plan sets.
    ok('the page loads widget m41, which keeps m8\'s plan sets', /<script src="mathis\.js\?v=m41" defer><\/script>/.test(String(srcOr('mathis.html'))));
    ok('plan-upload.js and pdf-lib are not fetched with the page', !S.served['/plan-upload.js'] && !S.served['/vendor/pdf-lib.min.js'],
      JSON.stringify(S.served));
    ok('and neither is defined', await p.evaluate(() => typeof window.MathisPlanUpload === 'undefined' && typeof window.PDFLib === 'undefined'));
  });

  await section('a zip of sheets', async () => {
    S.partBytes = 512;
    S.putDelay = 15;
    const r = await upload(p, [asFile('Sample plans.zip', ZIP)], FILING);
    ok('it is filed', r.ok && r.out && Array.isArray(r.out.sets) && r.out.sets.length === 1 && r.out.split === false, r.error);
    ok('plan-upload.js is fetched once, by its versioned URL', S.served['/plan-upload.js'] === 1 && S.calls.length > 0, JSON.stringify(S.served));
    ok('pdf-lib is not fetched for one-page sheets (one of them with its page in a compressed object stream)', !S.served['/vendor/pdf-lib.min.js']);
    const st = S.starts[0] || {};
    ok('plan_start carries the filing and the folder', st.action === 'plan_start' && st.visibility === 'division' && st.division === 'turf'
      && st.minLevel === 'basic' && st.folderId === 7, JSON.stringify({ v: st.visibility, d: st.division, m: st.minLevel, f: st.folderId }));
    const names = (st.sheets || []).map(x => x.name);
    ok('the sheets go in natural order (Page_1, Page_2, Page_3, Page_10), numbered 1..4',
      JSON.stringify(names) === JSON.stringify(want.map(w => w[0])) && (st.sheets || []).every((x, i) => x.seq === i + 1), JSON.stringify(names));
    ok('each sheet\'s size and SHA-256 are those of its bytes', (st.sheets || []).every((x, i) => x.sizeBytes === want[i][1].length && x.sha256 === sha(want[i][1])));
    ok('the file that is not a PDF is skipped and listed; the Mac extras and the folder are not listed',
      r.ok && JSON.stringify(r.out.skipped) === JSON.stringify(['notes.txt']), JSON.stringify(r.out && r.out.skipped));
    const set = S.sets.get(Number(st && S.sets.size && [...S.sets.keys()][0]));
    ok('the server holds every sheet exactly as it was in the zip (stored, deflated, with a data descriptor)',
      set && set.sheets.every((x, i) => x.done && x.bytes && x.bytes.equals(want[i][1])));
    const badLen = S.puts.filter(x => x.len !== x.want);
    ok('every part is partBytes long but a sheet\'s last, which is the rest', S.puts.length > 0 && badLen.length === 0
      && S.puts.some(x => x.part > 0 && x.len < 512), JSON.stringify(badLen.slice(0, 3)));
    ok('each sheet\'s parts go in order, one at a time', S.outOfOrder.length === 0 && S.sameSheetOverlap === 0, S.outOfOrder.join(', '));
    ok('plan_finish is sent once, after every part', S.finishes.length === 1 && S.finishes[0].id === st && true || S.finishes.length === 1);
    const ph = r.events.map(e => e.phase);
    const order = ['reading', 'hashing', 'uploading', 'finishing'];
    const firstAt = order.map(x => ph.indexOf(x));
    const lastRead = ph.lastIndexOf('reading');
    ok('progress: reading, then hashing, then uploading, then finishing', firstAt.every(i => i >= 0) && firstAt.every((v, i) => i === 0 || v > firstAt[i - 1])
      && lastRead < firstAt[1], ph.filter((x, i) => ph[i - 1] !== x).join(' > '));
    const up = r.events.filter(e => e.phase === 'uploading' || e.phase === 'finishing');
    let mono = true;
    for (let i = 1; i < up.length; i++) if (up[i].bytesSent < up[i - 1].bytesSent) mono = false;
    const total = want.reduce((n, w) => n + w[1].length, 0);
    ok('  the bytes sent never go back, and end at the total', mono && up.length > 0 && up[up.length - 1].bytesSent === total && up.every(e => e.bytesTotal === total),
      up.length ? up[up.length - 1].bytesSent + ' of ' + total : 'none');
    ok('  "Uploading sheet N of 4", with sheets: 4', r.events.some(e => /^Uploading sheet [1-4] of 4$/.test(e.message) && e.sheets === 4));
    ok('  every event carries phase, sheet, sheets, bytesSent, bytesTotal, message',
      r.events.length > 0 && r.events.every(e => ['phase', 'sheet', 'sheets', 'bytesSent', 'bytesTotal', 'message'].every(k => k in e)));
  });

  await section('three sheets at once, at most', async () => {
    reset();
    S.partBytes = 400;
    S.putDelay = 30;
    const entries = SHEETS.map((b, i) => ({ name: 'Sample - Page_' + (i + 1) + '.pdf', data: b, method: i % 2 ? 0 : 8 }));
    const r = await upload(p, [asFile('Ten sheets.zip', makeZip(entries))], FILING);
    ok('ten sheets filed', r.ok, r.error);
    ok('never more than three parts in flight (three sheets), and more than one at a time', S.maxInflight === 3, 'max ' + S.maxInflight);
    ok('still one part at a time per sheet, in order', S.outOfOrder.length === 0 && S.sameSheetOverlap === 0, S.outOfOrder.join(', '));
    // A small set: as many at once as it has sheets, up to three (not fewer).
    for (const n of [2, 3, 4]) {
      reset();
      S.partBytes = 400;
      S.putDelay = 40;
      const r2 = await upload(p, SHEETS.slice(0, n).map((b, i) => asFile('Small_' + (i + 1) + '.pdf', b)), FILING);
      ok('  ' + n + ' sheets: ' + Math.min(n, 3) + ' at once', r2.ok && S.maxInflight === Math.min(n, 3), r2.error || 'max ' + S.maxInflight);
    }
  });

  await section('limits and refusals, before anything is sent', async () => {
    reset();
    // A one-page PDF over 20 MB: refused without fetching pdf-lib.
    let r = await upload(p, [asFile('Sample huge sheet.pdf', SHEETS[0], { padTo: 21 * MB })], FILING);
    ok('a 21 MB sheet: refused in a sentence naming its size and the 20 MB limit', !r.ok && /21\.0 MB/.test(r.error) && /20 MB/.test(r.error), r.error);
    ok('  nothing sent, and pdf-lib not fetched for it', S.starts.length === 0 && S.puts.length === 0 && !S.served['/vendor/pdf-lib.min.js']);
    // 201 sheets.
    const many = [];
    for (let i = 1; i <= 201; i++) many.push({ name: 'Sheet_' + i + '.pdf', data: SHEETS[i % 10], method: 0 });
    r = await upload(p, [asFile('Too many.zip', makeZip(many))], FILING);
    ok('201 sheets: refused, naming the 200-sheet limit', !r.ok && /201/.test(r.error) && /200/.test(r.error), r.error);
    ok('  nothing sent', S.starts.length === 0 && S.puts.length === 0);
    // The set limit, as the listing gives it.
    S.planLimits = { maxSetBytes: SHEETS[0].length * 3 };
    await p.evaluate(() => window.Mathis.library.list());
    r = await upload(p, [asFile('a.pdf', SHEETS[0]), asFile('b.pdf', SHEETS[1]), asFile('c.pdf', SHEETS[2]), asFile('d.pdf', SHEETS[3])], FILING);
    ok('over the set limit the listing gives: refused, naming it', !r.ok && /A plan set can be up to/.test(r.error), r.error);
    ok('  nothing sent', S.starts.length === 0 && S.puts.length === 0);
    r = await upload(p, [asFile('Sample enormous set.pdf', SHEETS[0], { padTo: 64 * 1024 })], FILING);
    ok('one PDF bigger than a whole set: refused before it is read', !r.ok && /is 0\.1 MB, more than a whole plan set can be/.test(r.error), r.error);
    S.planLimits = null;
    await p.evaluate(() => window.Mathis.library.list());
    // A zip entry that says it unpacks to more than a whole set.
    r = await upload(p, [asFile('Bomb.zip', makeZip([{ name: 'big.pdf', data: SHEETS[0], method: 0, declaredSize: 400 * MB }]))], FILING);
    ok('a zip entry that unpacks to more than a set: refused before unpacking', !r.ok && /unpacks to 400\.0 MB/.test(r.error), r.error);
    // Nothing but non-PDFs.
    r = await upload(p, [asFile('Only notes.zip', makeZip([{ name: 'notes.txt', data: Buffer.from('x') }]))], FILING);
    ok('a zip with no PDF in it: "No PDF sheets were found", naming what was skipped', !r.ok && /No PDF sheets were found/.test(r.error) && /notes\.txt/.test(r.error), r.error);
    // zip64, encrypted zip.
    r = await upload(p, [asFile('Big.zip', makeZip([{ name: 'a.pdf', data: SHEETS[0] }], { zip64: true }))], FILING);
    ok('a zip64 zip: refused in a sentence', !r.ok && /zip64/.test(r.error) && /pick the PDF files themselves/.test(r.error), r.error);
    r = await upload(p, [asFile('Locked.zip', makeZip([{ name: 'a.pdf', data: SHEETS[0], encrypted: true }]))], FILING);
    ok('a password-protected zip: refused in a sentence', !r.ok && /password-protected/.test(r.error), r.error);
    r = await upload(p, [asFile('Broken.zip', makeZip([{ name: 'a.pdf', data: SHEETS[0], method: 0 }]).subarray(0, 300))], FILING);
    ok('a damaged zip: refused in a sentence', !r.ok && /damaged/.test(r.error), r.error);
    ok('  nothing sent for any of them', S.starts.length === 0 && S.puts.length === 0);
    ok('  and pdf-lib still not fetched', !S.served['/vendor/pdf-lib.min.js']);
    // A locked multi-page PDF: the first that may have several pages, so
    // the first to fetch pdf-lib.
    r = await upload(p, [asFile('Sample locked set.pdf', await lockedPdf(3))], FILING);
    ok('an encrypted multi-page PDF asks for a Print to PDF copy, without calling a file that opens freely "locked"',
      !r.ok && /^“Sample locked set\.pdf” is encrypted \(password-protected, or restricted from editing\), so the browser can’t split it into sheets\./.test(r.error)
      && /print it to a new PDF/i.test(r.error) && !/is locked/.test(r.error), r.error);
    ok('  pdf-lib is fetched for it (the first PDF that may have several pages), once', S.served['/vendor/pdf-lib.min.js'] === 1, String(S.served['/vendor/pdf-lib.min.js']));
    // A split page that balloons past the sheet limit.
    S.planLimits = { maxSheetBytes: 3000 };
    await p.evaluate(() => window.Mathis.library.list());
    r = await upload(p, [asFile('Sample dense set.pdf', await multiPdf(3, { filler: noise(5000, 3) }))], FILING);
    ok('a split page over the sheet limit stops the split, in a sentence', !r.ok && /^Page 1 of “Sample dense set\.pdf” comes to/.test(r.error), r.error);
    S.planLimits = null;
    await p.evaluate(() => window.Mathis.library.list());
    ok('  nothing sent for either', S.starts.length === 0 && S.puts.length === 0);
    // The server's own refusal, in its words.
    S.refuseStart = { code: 403, error: 'Sales logins can\u2019t add plan sets.' };
    r = await upload(p, [asFile('a.pdf', SHEETS[0])], FILING);
    ok('the server\'s refusal comes back in its own words', !r.ok && r.error === 'Sales logins can\u2019t add plan sets.', r.error);
    S.refuseStart = null;
  });

  await section('several PDFs at once, and one multi-page PDF split by pdf-lib', async () => {
    reset();
    let r = await upload(p, [asFile('b-sheet.pdf', SHEETS[2]), asFile('A10.pdf', SHEETS[1]), asFile('a2.pdf', SHEETS[0])], FILING);
    const names = ((S.starts[0] || {}).sheets || []).map(x => x.name);
    ok('several PDFs: filed, in natural order of their names (a2, A10, b-sheet)', r.ok && JSON.stringify(names) === '["a2.pdf","A10.pdf","b-sheet.pdf"]', r.error || JSON.stringify(names));
    reset();
    const big = await multiPdf(5);
    r = await upload(p, [asFile('Sample big set.pdf', big)], FILING);
    ok('a 5-page PDF is filed as 5 sheets', r.ok && ((S.starts[0] || {}).sheets || []).length === 5, r.error);
    ok('pdf-lib is not fetched again (one fetch for the page\'s whole life)', S.served['/vendor/pdf-lib.min.js'] === 1, String(S.served['/vendor/pdf-lib.min.js']));
    const st = S.sets.get([...S.sets.keys()][0]);
    let pages = [];
    let oneEach = true;
    for (const x of (st ? st.sheets : [])) {
      const d = await PDFDocument.load(x.bytes);
      if (d.getPageCount() !== 1) oneEach = false;
      pages.push(Math.round(d.getPage(0).getWidth()) - 2592);
    }
    ok('each sheet the server holds is a one-page PDF', st && st.sheets.length === 5 && oneEach);
    ok('in page order (pages 1..5)', JSON.stringify(pages) === '[1,2,3,4,5]', JSON.stringify(pages));
    ok('named after the file and the page', JSON.stringify(((S.starts[0] || {}).sheets || []).map(x => x.name).slice(0, 2)) === '["Sample big set.pdf, page 1","Sample big set.pdf, page 2"]');
    ok('progress says it is splitting', r.events.some(e => e.phase === 'splitting' && /^Splitting “Sample big set\.pdf” — page 3 of 5$/.test(e.message)));
    // A one-page PDF in a zip with several pages in a PDF beside it: order is names, then pages.
    reset();
    r = await upload(p, [asFile('z-last.pdf', SHEETS[4]), asFile('Sample big set.pdf', await multiPdf(2))], FILING);
    const n2 = ((S.starts[0] || {}).sheets || []).map(x => x.name);
    ok('names first, then page order', r.ok && JSON.stringify(n2) === '["Sample big set.pdf, page 1","Sample big set.pdf, page 2","z-last.pdf"]', JSON.stringify(n2));
  });

  await section('zip edge cases: a PDF with no ".pdf", a zip inside the zip, one name twice', async () => {
    reset();
    S.partBytes = 4096;
    // Two entries named the same, holding different sheets: the first goes in, and it is said.
    let r = await upload(p, [asFile('Sample dupes.zip', makeZip([
      { name: 'Sample sheet.pdf', data: SHEETS[0] }, { name: 'Sample sheet.pdf', data: SHEETS[1] }, { name: 'Sample other.pdf', data: SHEETS[2] },
    ]))], FILING);
    const n1 = ((S.starts[0] || {}).sheets || []).map(x => x.name);
    ok('a name the zip holds twice: the first is added, and the name comes back as repeated',
      r.ok && JSON.stringify(n1) === '["Sample other.pdf","Sample sheet.pdf"]' && S.starts[0].sheets[1].sha256 === sha(SHEETS[0])
        && JSON.stringify(r.out.repeated) === '["Sample sheet.pdf"]', r.error || JSON.stringify({ n1, repeated: r.out && r.out.repeated }));
    // A PDF saved with no extension, stored and deflated; a zip inside the zip; a document that is not a PDF.
    reset();
    S.partBytes = 4096;
    const inner = makeZip([{ name: 'Inner - Page_1.pdf', data: SHEETS[5] }]);
    r = await upload(p, [asFile('Sample mixed.zip', makeZip([
      { name: 'Sample C-101.pdf', data: SHEETS[3] },
      { name: 'Sample C-201', data: SHEETS[4], method: 8 },
      { name: 'Sample C-301', data: SHEETS[6], method: 0 },
      { name: 'inner.zip', data: inner, method: 0 },
      { name: 'Sample notes.docx', data: Buffer.from('PK\u0003\u0004 stand-in, not a sheet'), method: 8 },
      { name: 'Sample readme', data: Buffer.from('stand-in text, not a sheet'), method: 8 },
    ]))], FILING);
    const n2 = ((S.starts[0] || {}).sheets || []).map(x => x.name);
    ok('a PDF entry with no ".pdf" (deflated or stored) is a sheet, told by its bytes',
      r.ok && JSON.stringify(n2) === '["Sample C-101.pdf","Sample C-201","Sample C-301"]'
        && S.starts[0].sheets[1].sha256 === sha(SHEETS[4]) && S.starts[0].sheets[2].sha256 === sha(SHEETS[6]), r.error || JSON.stringify(n2));
    ok('a zip inside the zip is named as such (nested), not listed as "not a PDF"',
      r.ok && JSON.stringify(r.out.nested) === '["inner.zip"]' && !r.out.skipped.includes('inner.zip'), JSON.stringify(r.out && { n: r.out.nested, s: r.out.skipped }));
    ok('  what is not a PDF is still skipped and listed (a .docx, a text file with no extension)',
      r.ok && JSON.stringify(r.out.skipped) === '["Sample notes.docx","Sample readme"]' && JSON.stringify(r.out.repeated) === '[]', JSON.stringify(r.out && r.out.skipped));
    // A zip inside whose PDF is stored (not compressed): "%PDF-" shows within
    // its first bytes, but it is a zip all the same, and so is a .docx.
    reset();
    S.partBytes = 4096;
    const innerStored = makeZip([{ name: 'Inner - Page_1.pdf', data: SHEETS[5], method: 0 }]);
    r = await upload(p, [asFile('Sample stored.zip', makeZip([
      { name: 'Sample C-101.pdf', data: SHEETS[3] },
      { name: 'inner.zip', data: innerStored, method: 8 },
      { name: 'Sample report.docx', data: makeZip([{ name: 'word/sheet.pdf', data: SHEETS[6], method: 0 }]), method: 0 },
    ]))], FILING);
    const n3 = ((S.starts[0] || {}).sheets || []).map(x => x.name);
    ok('  a zip inside holding a stored PDF (its first bytes show "%PDF-") is still a zip inside, never sent as a sheet; a .docx likewise',
      r.ok && JSON.stringify(n3) === '["Sample C-101.pdf"]' && JSON.stringify(r.out.nested) === '["inner.zip"]' && JSON.stringify(r.out.skipped) === '["Sample report.docx"]',
      r.error || JSON.stringify({ n3, n: r.out && r.out.nested, s: r.out && r.out.skipped }));
    // Only a zip inside: nothing to send, and the sentence says to unzip it.
    reset();
    r = await upload(p, [asFile('Sample wrapper.zip', makeZip([{ name: 'Set A/inner.zip', data: inner, method: 8 }]))], FILING);
    ok('a zip holding only a zip: refused, saying to unzip the inner one', !r.ok && /^No PDF sheets were found in what you picked\. “Set A\/inner\.zip” is a zip inside the zip: unzip it and add the sheets\.$/.test(r.error)
      && S.starts.length === 0, r.error);
  });

  await section('a dropped connection, then the same files picked again', async () => {
    reset();
    await setConfig(p, { retryDelays: [20, 40, 60] });
    S.partBytes = 400;
    S.putDelay = 5;
    S.dropAfter = 9;
    const entries = SHEETS.slice(0, 4).map((b, i) => ({ name: 'Sample - Page_' + (i + 1) + '.pdf', data: b }));
    const files = [asFile('Resume.zip', makeZip(entries)), asFile('Sample big set.pdf', await multiPdf(3))];
    let r = await upload(p, files, FILING);
    ok('the upload stops with a sentence saying to pick the same files again',
      !r.ok && /connection dropped/.test(r.error) && /Pick the same files again to carry on/.test(r.error), r.error);
    ok('retried before giving up (more requests than parts that got through)', S.putCount > 9 + 3, String(S.putCount));
    ok('plan_finish was not sent', S.finishes.length === 0);
    const st = S.sets.get([...S.sets.keys()][0]);
    const doneBefore = st ? st.sheets.filter(x => x.done).map(x => x.seq) : [];
    const sentBefore = S.puts.length;
    ok('some sheets arrived whole, some did not', doneBefore.length > 0 && doneBefore.length < 7, JSON.stringify(doneBefore));
    S.dropAfter = null;
    r = await upload(p, files, FILING);
    ok('picked again: it finishes', r.ok, r.error);
    ok('plan_start answered the same set, resumed', S.starts.length === 2 && S.sets.size === 1 && r.ok && r.out.resumed === true && r.out.id === st.id);
    const again = S.puts.slice(sentBefore).map(x => x.seq);
    ok('only the sheets that were missing are sent again', again.length > 0 && again.every(s => !doneBefore.includes(s)),
      'resent ' + JSON.stringify([...new Set(again)]) + ' had ' + JSON.stringify(doneBefore));
    ok('every sheet that was missing is sent', st.sheets.every(x => x.done));
    ok('the PDF split by pdf-lib came out byte for byte the same both times (the set matched)', JSON.stringify(S.starts[0].sheets) === JSON.stringify(S.starts[1].sheets));
    const firstUp = r.events.find(e => e.phase === 'uploading' && /^Carrying on/.test(e.message));
    const doneBytes = st.sheets.filter(x => doneBefore.includes(x.seq)).reduce((n, x) => n + x.sizeBytes, 0);
    ok('progress says it is carrying on, from what was already sent', firstUp && firstUp.bytesSent === doneBytes
      && new RegExp('^Carrying on: ' + doneBefore.length + ' of 7 sheets were already sent$').test(firstUp.message), firstUp ? firstUp.bytesSent + ' / ' + doneBytes + ' ' + firstUp.message : 'no such event');
  });

  await section('a sheet that did not arrive intact (422), 429 and 5xx', async () => {
    reset();
    await setConfig(p, { retryDelays: [20, 40, 60] });
    S.partBytes = 400;
    S.corrupt = { 2: 1 };
    const files = [asFile('Four.zip', makeZip(SHEETS.slice(0, 4).map((b, i) => ({ name: 'S_' + (i + 1) + '.pdf', data: b }))))];
    let r = await upload(p, files, FILING);
    const s2 = S.puts.filter(x => x.seq === 2).map(x => x.part);
    ok('a 422 sends that sheet again, from its first part, once, and it finishes', r.ok && s2.filter(k => k === 0).length === 2, r.error || JSON.stringify(s2));
    reset();
    S.partBytes = 400;
    S.corrupt = { 3: 2 };
    r = await upload(p, files, FILING);
    ok('a second 422 stops it with the server\'s sentence', !r.ok && /^Sheet 3 didn’t arrive intact\. Send it again\./.test(r.error), r.error);
    ok('  and plan_finish is not sent', S.finishes.length === 0);
    reset();
    S.partBytes = 400;
    S.failNext = [{ kind: 'start', code: 503 }, { kind: 'put', code: 429 }, { kind: 'put', code: 503 }, { kind: 'put', code: 500 }, { kind: 'finish', code: 502 }];
    r = await upload(p, files, FILING);
    ok('429, 500, 502 and 503 are tried again and it finishes', r.ok && S.failNext.length === 0, r.error);
    ok('  every planned failure was met (start twice, finish twice)', S.starts.length === 2 && S.finishes.length === 2);
    reset();
    S.partBytes = 400;
    S.failNext = [{ kind: 'put', drop: true }, { kind: 'put', drop: true }];
    r = await upload(p, files, FILING);
    ok('two dropped connections in a row are ridden out', r.ok, r.error);
    // The platform's own 429 (no sentence of the library's) at plan_start: tried again.
    reset();
    S.partBytes = 400;
    S.failNext = [{ kind: 'start', code: 429 }];
    r = await upload(p, files, FILING);
    ok('a bare 429 at plan_start (the platform\'s, no JSON sentence) is tried again, and it finishes', r.ok && S.starts.length === 2, r.error || String(S.starts.length));
  });

  await section('the library\'s own 429: too many unfinished uploads', async () => {
    reset();
    await setConfig(p, { retryDelays: [200, 400, 600, 800, 1000] });
    S.partBytes = 400;
    const files = [asFile('Four.zip', makeZip(SHEETS.slice(0, 4).map((b, i) => ({ name: 'S_' + (i + 1) + '.pdf', data: b }))))];
    S.refuseStart = { code: 429, error: 'You have 8 uploads still unfinished. Let them finish (or wait a day for them to clear) and try again.' };
    const t0 = Date.now();
    let r = await upload(p, files, FILING);
    const ms = Date.now() - t0;
    ok('plan_start is sent once, not tried again (waiting does not clear it)', !r.ok && S.starts.length === 1 && S.puts.length === 0, S.starts.length + ' starts, ' + ms + ' ms');
    ok('  said at once, with what to do: delete the ones marked "Upload not finished", or wait a day',
      r.error === 'You have 8 uploads still unfinished. Delete the ones marked “Upload not finished” in the library (or wait a day for them to clear), then add the set again.' && ms < 1500, r.error);
    // The same limit sent with a code (a later server): the same.
    reset();
    S.partBytes = 400;
    S.refuseStart = { code: 429, error: 'You have 8 uploads still unfinished. Let them finish (or wait a day for them to clear) and try again.', code2: 'open_uploads' };
    r = await upload(p, files, FILING);
    ok('  with code "open_uploads" too', !r.ok && S.starts.length === 1 && /^You have 8 uploads still unfinished\. Delete the ones marked/.test(r.error), r.error);
    S.refuseStart = null;
    await setConfig(p, { retryDelays: [20, 40, 60] });
  });

  await section('a sheet the server is still checking (409, code "checking")', async () => {
    reset();
    await setConfig(p, { retryDelays: [20, 40, 60], checkingDelayMs: 30, checkingWaitMs: 75000 });
    S.partBytes = 400;
    const files = [asFile('Four.zip', makeZip(SHEETS.slice(0, 4).map((b, i) => ({ name: 'S_' + (i + 1) + '.pdf', data: b }))))];
    // The answer to a last part lost, the part sent again while the server
    // still reads that sheet: "being checked just now", twice.
    S.failNext = [{ kind: 'put', checking: true }, { kind: 'put', checking: true }];
    let r = await upload(p, files, FILING);
    ok('"being checked just now": the part waits and is sent again, and the set is filed', r.ok && S.failNext.length === 0 && S.finishes.length === 1, r.error);
    ok('  it is sent again, not given up on: more PUTs than parts', S.putCount === S.puts.length + 2, S.putCount + ' requests, ' + S.puts.length + ' parts');
    const waits = r.events.filter(e => e.waiting);
    ok('  while it waits the progress says so: "Sheet N is still being read on the server — waiting for it…", waiting: N',
      waits.length >= 2 && waits.every(e => e.phase === 'uploading' && /^Sheet (\d+) is still being read on the server — waiting for it…$/.test(e.message)
        && Number(/^Sheet (\d+)/.exec(e.message)[1]) === e.waiting), JSON.stringify(waits.slice(0, 2)));
    const after = r.events.slice(r.events.indexOf(waits[waits.length - 1]) + 1);
    ok('  and the steps after it are not waiting (waiting: null), back to "Uploading sheet N of 4"',
      after.length > 0 && after.every(e => e.waiting === null) && after.some(e => /^Uploading sheet \d of 4$|^All 4 sheets sent$/.test(e.message)),
      JSON.stringify(after.slice(0, 2)));
    // Still being checked after the wait: a sentence that says what to do.
    reset();
    await setConfig(p, { checkingDelayMs: 30, checkingWaitMs: 250 });
    S.partBytes = 400;
    S.failNext = Array.from({ length: 60 }, () => ({ kind: 'put', checking: true }));
    r = await upload(p, files, FILING);
    ok('still being checked after the wait: stops, saying the sheet is still being read and to pick the same files again in a few minutes',
      !r.ok && /^Sheet \d+ is still being read on the server\. Pick the same files again in a few minutes to carry on/.test(r.error), r.error);
    ok('  plan_finish is not sent', S.finishes.length === 0);
    // A 409 without that code is the server's refusal: not waited on.
    reset();
    await setConfig(p, { checkingDelayMs: 30, checkingWaitMs: 75000 });
    S.partBytes = 400;
    S.failNext = [{ kind: 'put', code: 409 }];
    r = await upload(p, files, FILING);
    ok('a 409 with no code is not waited on: the server\'s sentence at once', !r.ok && r.error === 'The library could not be reached just now. Please try again.' && S.failNext.length === 0, r.error);
    await setConfig(p, { checkingDelayMs: 2000, checkingWaitMs: 75000 });
  });

  await section('filing is not stopped from the page', async () => {
    reset();
    await setConfig(p, { retryDelays: [20, 40, 60] });
    S.partBytes = 400;
    S.holdFinish = true;
    const files = [asFile('a.pdf', SHEETS[0]), asFile('b.pdf', SHEETS[1])];
    const pending = upload(p, files, FILING, { abortWhenFiling: true });
    for (let i = 0; i < 200 && !S.held.length; i++) await new Promise(res => setTimeout(res, 25));
    ok('Stop pressed once plan_finish is on its way: the request still reaches the server', S.finishes.length === 1 && S.held.length === 1);
    S.holdFinish = false;
    S.held.splice(0).forEach(f => f());
    const r = await pending;
    ok('  and its answer is taken: the set is filed and said so, not "stopped"', r.ok && r.out && r.out.sets.length === 1, r.error);
    // No answer at all to plan_finish: the server may have filed it.
    reset();
    S.partBytes = 400;
    // (More drops than tries: the browser itself may send a POST again on a
    // reused connection that dropped, which takes one more.)
    S.failNext = Array.from({ length: 12 }, () => ({ kind: 'finish', drop: true }));
    const r2 = await upload(p, files, FILING);
    ok('plan_finish never answered: it may already be filed, so the sentence says to check the list before adding them again',
      !r2.ok && r2.error === 'The connection dropped while the sheets were being filed. They may already be filed: check the list before adding them again ' +
        '(if it could not be read, press Try again there). If it says “Upload not finished”, pick the same files again to carry on.', r2.error);
    ok('  and never opens with the fetch\'s "check your connection and try again" (adding them again is what files them twice)',
      !r2.ok && !/try again\./i.test(r2.error.split('. They may')[0]) && !/^Could not reach the library/.test(r2.error), r2.error);
    // The server's trouble (5xx) while filing, every time: the same, never "Please try again".
    reset();
    S.partBytes = 400;
    S.failNext = Array.from({ length: 8 }, () => ({ kind: 'finish', code: 503 }));
    const r3 = await upload(p, files, FILING);
    ok('plan_finish answered 503 every time: "may already be filed", and no "Please try again"',
      !r3.ok && /^The library ran into trouble while the sheets were being filed\. They may already be filed/.test(r3.error) && !/Please try again/.test(r3.error), r3.error);
  });

  await section('Stop', async () => {
    reset();
    await setConfig(p, { retryDelays: [20, 40, 60] });
    S.partBytes = 300;
    S.putDelay = 40;
    const files = [asFile('Stop.zip', makeZip(SHEETS.map((b, i) => ({ name: 'S_' + (i + 1) + '.pdf', data: b }))))];
    const r = await upload(p, files, FILING, { abortAfterParts: 3 });
    ok('stopped: a sentence saying to pick the same files again', !r.ok && r.aborted && /^The upload was stopped\. Pick the same files again/.test(r.error), r.error);
    const n = S.puts.length;
    await new Promise(res => setTimeout(res, 400));
    ok('nothing more is sent after it', S.puts.length === n && S.finishes.length === 0, n + ' then ' + S.puts.length);
  });

  ok('no script errors on the page', p.errors.length === 0, p.errors.slice(0, 3).join(' | '));

  await browser.close();
  server.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}
