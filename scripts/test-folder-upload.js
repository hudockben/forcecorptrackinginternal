#!/usr/bin/env node
'use strict';
/**
 * Uploading a folder to the Mathis library, the engine alone: folder-upload.js
 * (f1) run in a plain Node context (a vm, with the browser's Blob, File,
 * crypto.subtle, DecompressionStream and a FileReader stand-in), against a
 * fake library in memory that applies the server's rules: the 8 unfinished
 * uploads a login may hold, exact part sizes, the finish claim, have's
 * verdicts, start's uploadRef, DELETE's ifUploading, who can read (within)
 * and the folder depth, and the machine codes beside each sentence. Faults
 * are planned call by call: an answer lost on the way back after the
 * request was carried out, a platform 429 or 503, the endpoint's refusals.
 *
 * Run: node scripts/test-folder-upload.js   (no database, no browser)
 *
 * The fake library (FakeLibrary) is exported for the page suite
 * (test-mathis-folder-upload-page.js), which serves it over HTTP.
 *
 * Every name, figure and folder here is invented. Nothing here reads an
 * amount of money, and the summary is checked to hold none.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const crypto = require('crypto');
const ROOT = path.resolve(__dirname, '..');
const MB = 1048576;
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

// ── The fake library ─────────────────────────────────────────────────────────
const RANK = { sales: 1, basic: 2, full: 3 };
const DIVNAME = { paving: 'Paving', turf: 'Turf Management' };
const LEVEL_WORDS = { sales: 'everyone there, sales included', basic: 'level 1 and up', full: 'level 3 and admins only' };
const TYPES = ['pdf', 'docx', 'xlsx', 'pptx', 'csv', 'txt', 'md', 'jpg', 'jpeg', 'png', 'webp', 'gif'];
const IMG = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
const UNREAD_FIXED = new Set(['too_big_to_read', 'no_text_found', 'unreadable']);
const UNREAD_PASSING = new Set(['busy', 'timeout']);
// The server's rule for a picture too large to read as uploaded
// (api/lib/mathis-library.js pictureFromCopies): smaller copies may read it
// when the sides its sentence names are within what they cover
// (api/lib/picture-pieces.js layoutFor), or it names none.
const PIECES = require(path.join(ROOT, 'api/lib/picture-pieces.js'));
function pictureFromCopies(d) {
  // (The server's kind for a picture is 'image'; this fake keeps its extension.)
  if (!(d.kind === 'image' || IMG.has(d.kind)) || d.errorCode !== 'too_big_to_read') return false;
  const m = /(\d+) \u00d7 (\d+) pixels/.exec(String(d.error || ''));
  return !m || Boolean(PIECES.layoutFor(Number(m[1]), Number(m[2])));
}
const NO_FOLDER = 'No such folder.';
const CHANGED = 'Somebody changed this just now. Reload and try again.';
const OPEN_MAX = 8;
// The server's within(): everybody who can read `inner` can read `outer`.
function within(inner, outer) {
  if (!outer) return true;
  if (!inner) return false;
  const lv = x => x.minLevel || x.min_level;
  const geq = (a, b) => Boolean(RANK[a]) && Boolean(RANK[b]) && RANK[a] >= RANK[b];
  if (inner.visibility === 'private') return true;
  if (inner.visibility === 'division') {
    if (outer.visibility === 'division') return Boolean(inner.division) && inner.division === outer.division && geq(lv(inner), lv(outer));
    if (outer.visibility === 'company') return geq(lv(inner), lv(outer));
    return false;
  }
  if (inner.visibility === 'company') return outer.visibility === 'company' && geq(lv(inner), lv(outer));
  return false;
}
const typeOf = name => { const m = /\.([A-Za-z0-9]{1,10})$/.exec(name); return m ? m[1].toLowerCase() : ''; };
function cleanTitle(v) { return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim(); }
function cleanFilename(v) { return cleanTitle(String(v == null ? '' : v).split(/[\\/]/).pop()); }
function cleanFolderName(v) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim();
}

class FakeLibrary {
  constructor(o = {}) {
    this.partBytes = o.partBytes || 1024;
    this.folders = [];
    this.docs = [];
    this.seq = 500;
    this.fseq = 1000;
    // Logins: id → the divisions they hold, with their level there.
    this.logins = {
      1: { id: 1, name: 'sample.user', divisions: { paving: 'full', turf: 'full' } },
      2: { id: 2, name: 'other.user', divisions: { turf: 'full' } },
      3: { id: 3, name: 'sales.user', divisions: { paving: 'sales' } },
    };
    this.calls = [];
    this.faults = [];
    this.delay = o.delay == null ? 1 : o.delay;
    this.readMs = o.readMs == null ? 2 : o.readMs;
    this.reader = o.reader || (() => ({ status: 'ready' }));
    this.maxOpen = {};
    this.maxOpenRef = 0;
    this.ocr = 0;
    this.listLimit = o.listLimit || 1000;
    this.noHave = false;
    this.inserts = [];
  }
  // ── state helpers ──
  login(id) { return this.logins[id] || this.logins[1]; }
  folder(id) { return this.folders.find(f => f.id === Number(id)) || null; }
  chain(fid) {
    const out = [];
    const seen = new Set();
    for (let f = this.folder(fid); f && !seen.has(f.id); f = f.parentId == null ? null : this.folder(f.parentId)) { seen.add(f.id); out.push(f); }
    return out;
  }
  depth(fid) { return fid == null ? 0 : this.chain(fid).length; }
  // The read rule: its own filing lets the login in (or it is theirs), and every folder above it does.
  filingLets(x, L) {
    if (x.ownerId === L.id) return true;
    if (x.visibility === 'private') return false;
    if (x.visibility === 'company') return Object.keys(L.divisions).some(d => RANK[L.divisions[d]] >= RANK[x.minLevel]);
    const lv = L.divisions[x.division];
    return Boolean(lv) && RANK[lv] >= RANK[x.minLevel];
  }
  folderReadable(f, L) { return Boolean(f) && this.chain(f.id).every(x => this.filingLets(x, L)); }
  docReadable(d, L) {
    if (!this.filingLets(d, L)) return false;
    return d.folderId == null || this.folderReadable(this.folder(d.folderId), L);
  }
  manageable(d, L) { return d.ownerId === L.id; }
  openOf(ownerId) { return this.docs.filter(d => d.ownerId === ownerId && d.status === 'uploading').length; }
  targets(L) {
    const out = [{ visibility: 'private', division: null, name: 'Only me', maxLevel: null }];
    for (const d of Object.keys(L.divisions)) out.push({ visibility: 'division', division: d, name: DIVNAME[d] || d, maxLevel: L.divisions[d] });
    return out;
  }
  resolve(L, b) {
    const vis = b.visibility || 'private';
    if (vis === 'private') return { visibility: 'private', division: null, minLevel: 'basic' };
    if (vis === 'division') {
      const t = this.targets(L).find(x => x.visibility === 'division' && x.division === b.division);
      if (!t) throw this.err(403, 'A document can only be filed to a division you hold.', 'filing');
      const lvl = b.minLevel || 'basic';
      if (!RANK[lvl] || RANK[lvl] > RANK[t.maxLevel]) throw this.err(403, 'You can\u2019t file at that level in this division.', 'filing');
      return { visibility: 'division', division: b.division, minLevel: lvl };
    }
    throw this.err(403, 'You can\u2019t file for the whole company.', 'filing');
  }
  err(status, error, code) { return { status, body: code ? { error, code } : { error } }; }
  meta(d, L) {
    const can = this.manageable(d, L);
    const code = d.errorCode || null;
    return {
      id: d.id, title: d.title, filename: d.filename, folderId: d.folderId, sizeBytes: d.sizeBytes, status: d.status,
      visibility: d.visibility, division: d.division, divisionName: d.division ? DIVNAME[d.division] : null, minLevel: d.minLevel,
      mine: d.ownerId === L.id, canManage: can, error: d.error || null, errorCode: code, pages: d.pages || null,
      contentType: d.contentType || null, kind: d.kind || null, drawing: d.drawing === true,
      downloadable: d.hasOriginal && ['ready', 'no_text', 'failed'].includes(d.status),
      canReread: (d.status === 'no_text' || d.status === 'failed') && d.hasOriginal && (code === null || UNREAD_PASSING.has(code) || pictureFromCopies(d)) && can,
      ocr: false, createdAt: d.createdAt, updatedAt: d.createdAt,
    };
  }
  folderMeta(f, L) {
    return { id: f.id, parentId: f.parentId, name: f.name, visibility: f.visibility, division: f.division, divisionName: f.division ? DIVNAME[f.division] : null,
      minLevel: f.minLevel, mine: f.ownerId === L.id, canManage: f.ownerId === L.id, canAdd: f.canAdd !== false, ownerName: 'sample.user' };
  }
  limits() {
    return {
      maxBytes: 20 * MB, partBytes: this.partBytes, maxParts: 10,
      types: TYPES.map(ext => ({ ext, label: ext.toUpperCase() })), accept: TYPES.map(e => '.' + e).join(','),
      folders: { maxDepth: 8, nameMax: 120 },
      ...(this.noHave ? {} : { have: { maxHashes: 200 }, byFolder: true }),
      plans: { maxSheets: 200, maxSheetBytes: 20 * MB, maxSetBytes: 300 * MB, canAdd: true },
    };
  }
  // ── one request: { status, body } ──
  async handle(loginId, method, qs, payload) {
    const L = this.login(loginId);
    const q = new URLSearchParams(String(qs || '').replace(/^\?/, ''));
    const b = payload || {};
    if (method === 'GET') {
      if (q.has('unfinished')) {
        return { status: 200, body: { unfinished: this.docs.filter(d => d.ownerId === L.id && d.status === 'uploading')
          .map(d => ({ id: d.id, title: d.title, filename: d.filename, plan: d.kind === 'plans', folderId: d.folderId, minutes: d.minutes || 0 })) } };
      }
      if (q.has('folder')) {
        const raw = q.get('folder');
        const fid = raw === 'top' ? null : Number(raw);
        if (fid != null && !this.folderReadable(this.folder(fid), L)) return this.err(404, NO_FOLDER, 'no_folder');
        const docs = this.docs.filter(d => d.folderId === fid && this.docReadable(d, L)).sort((a, c) => c.id - a.id);
        const out = { folder: fid, documents: docs.slice(0, this.listLimit).map(d => this.meta(d, L)) };
        if (docs.length > this.listLimit) out.truncated = true;
        return { status: 200, body: out };
      }
      if (q.has('id')) {
        const d = this.docs.find(x => x.id === Number(q.get('id')));
        if (!d || !this.docReadable(d, L)) return this.err(404, 'No such document.');
        return { status: 200, body: { document: this.meta(d, L) } };
      }
      const docs = this.docs.filter(d => this.docReadable(d, L)).sort((a, c) => c.id - a.id);
      const out = {
        documents: docs.slice(0, this.listLimit).map(d => this.meta(d, L)),
        folders: this.folders.filter(f => this.folderReadable(f, L)).map(f => this.folderMeta(f, L)),
        targets: this.targets(L), limits: this.limits(),
      };
      if (docs.length > this.listLimit) out.truncated = true;
      return { status: 200, body: out };
    }
    if (method === 'DELETE') {
      const id = Number(q.get('id'));
      const d = this.docs.find(x => x.id === id);
      if (!d || !this.docReadable(d, L)) return this.err(404, 'No such document.');
      if (!this.manageable(d, L)) return this.err(403, 'Only whoever uploaded it can delete it.');
      const only = q.has('ifUploading') && !['0', 'false'].includes(q.get('ifUploading'));
      if (only && d.status !== 'uploading') return this.err(409, 'This upload has already been finished, so it was not deleted.', 'not_uploading');
      this.docs = this.docs.filter(x => x !== d);
      return { status: 200, body: { ok: true } };
    }
    if (method === 'PUT') {
      const id = Number(q.get('id'));
      const k = Number(q.get('part'));
      const d = this.docs.find(x => x.id === id && x.ownerId === L.id);
      if (!d) return this.err(404, 'No such upload.');
      if (d.status !== 'uploading') return this.err(409, 'This upload is no longer being uploaded.');
      if (!(k >= 0 && k < d.partCount)) return this.err(400, 'part must be 0 to ' + (d.partCount - 1) + '.');
      const data = Buffer.from(String(b.data || ''), 'base64');
      const want = k < d.partCount - 1 ? this.partBytes : d.sizeBytes - k * this.partBytes;
      if (data.length !== want) return this.err(400, 'Part ' + k + ' is the wrong size.');
      d.parts.set(k, data);
      return { status: 200, body: { part: k } };
    }
    if (method !== 'POST') return this.err(405, 'No.');
    if (b.action === 'have') {
      if (this.noHave) return this.err(400, "action must be 'start' or 'finish'.");
      const F = this.resolve(L, b.filing || {});
      if (!Array.isArray(b.items) || !b.items.length || b.items.length > 200) return this.err(400, 'items must be a list of 1 to 200 files.');
      return { status: 200, body: { have: b.items.map(it => this.verdict(L, F, it)) } };
    }
    if (b.action === 'start') return this.start(L, b);
    if (b.action === 'finish') return this.finish(L, Number(b.id));
    if (b.action === 'reread') {
      const d = this.docs.find(x => x.id === Number(b.id));
      if (!d || !this.docReadable(d, L)) return this.err(404, 'No such document.');
      if (!this.meta(d, L).canReread) return this.err(409, 'Only a document whose text could not be read can be read again.');
      d.status = 'ready'; d.errorCode = null; d.error = null;
      return { status: 200, body: { document: this.meta(d, L) } };
    }
    if (b.action === 'folder_create') {
      const name = cleanFolderName(b.name);
      if (!name || name.length > 120) return this.err(400, 'A folder name can be up to 120 characters.');
      const pid = b.parentId == null ? null : Number(b.parentId);
      // createRef, as the server has it: the same create again → the folder it made.
      const ref = typeof b.createRef === 'string' && /^[0-9a-f]{32}$/.test(b.createRef) && !this.noCreateRef ? b.createRef : null;
      if (ref) {
        const F0 = this.resolve(L, b);
        const f0 = this.folders.find(f => f.ownerId === L.id && f.createRef === ref);
        if (f0) {
          const same = f0.name === name && f0.parentId === pid && f0.visibility === F0.visibility && (f0.division || null) === (F0.division || null) && f0.minLevel === F0.minLevel;
          if (!same) return this.err(409, 'This folder was already made differently. Upload the folder again.', 'ref_conflict');
          return { status: 201, body: { folder: this.folderMeta(f0, L) } };
        }
      }
      const parent = pid == null ? null : this.folder(pid);
      if (pid != null && !this.folderReadable(parent, L)) return this.err(404, NO_FOLDER, 'no_folder');
      const F = this.resolve(L, b);
      if (parent && !within(F, parent)) return this.err(400, 'A folder in \u201c' + parent.name + '\u201d can be shared no more widely than it is.', 'not_within');
      if (this.depth(pid) + 1 > 8) return this.err(400, 'Folders go at most 8 levels deep.', 'too_deep');
      if (this.folders.length >= (this.folderCap || 5000)) return this.err(409, 'This company has 5,000 folders, the most the library holds.', 'too_many_folders');
      const f = Object.assign({ id: ++this.fseq, parentId: pid, name, ownerId: L.id, createRef: ref }, F);
      this.folders.push(f);
      return { status: 201, body: { folder: this.folderMeta(f, L) } };
    }
    if (b.action === 'folder_delete') {
      const f = this.folder(b.id);
      if (!f || !this.folderReadable(f, L)) return this.err(404, NO_FOLDER, 'no_folder');
      if (this.folders.some(x => x.parentId === f.id) || this.docs.some(d => d.folderId === f.id)) {
        return this.err(409, 'This folder isn\u2019t empty. Move or delete what\u2019s in it first.');
      }
      this.folders = this.folders.filter(x => x !== f);
      return { status: 200, body: { ok: true } };
    }
    return this.err(400, 'Unknown action.');
  }
  start(L, b) {
    const filename = cleanFilename(b.filename);
    if (!filename) return this.err(400, 'filename is required.');
    if (filename.length > 200) return this.err(400, 'That file name is too long (200 characters at most). Rename the file and try again.');
    const ext = typeOf(filename);
    if (!TYPES.includes(ext)) return this.err(415, 'The library takes PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx), CSV, TXT, MD, and JPG, PNG, WEBP or GIF pictures.');
    const size = Number(b.sizeBytes);
    if (!(size > 0)) return this.err(400, 'That file is empty.');
    if (size > 20 * MB) return this.err(413, 'That file is ' + (size / MB).toFixed(1) + ' MB. The library takes files of up to 20 MB.');
    const sh = String(b.sha256 || '');
    if (!/^[0-9a-f]{64}$/.test(sh)) return this.err(400, 'sha256 must be the file\u2019s SHA-256.');
    let F;
    try { F = this.resolve(L, b); } catch (e) { return e; }
    const fid = b.folderId == null ? null : Number(b.folderId);
    const ref = typeof b.uploadRef === 'string' && /^[0-9a-f]{32}$/.test(b.uploadRef) ? b.uploadRef : null;
    if (ref) {
      const again = this.docs.find(d => d.uploadRef === ref && d.ownerId === L.id);
      if (again) {
        const same = again.status === 'uploading' && again.filename === filename && again.sizeBytes === size && again.sha256 === sh
          && again.folderId === fid && again.visibility === F.visibility && (again.division || null) === (F.division || null) && again.minLevel === F.minLevel;
        if (same) return { status: 201, body: { id: again.id, partBytes: this.partBytes, partCount: again.partCount } };
        return this.err(409, 'This upload was already started differently. Start it again.', 'ref_conflict');
      }
    }
    if (fid != null) {
      const f = this.folder(fid);
      if (!this.folderReadable(f, L)) return this.err(404, NO_FOLDER, 'no_folder');
      if (!within(F, f)) return this.err(400, 'A document in \u201c' + f.name + '\u201d can be shared no more widely than the folder is.', 'not_within');
      if (this.changedOnce) { this.changedOnce--; return this.err(409, CHANGED, 'changed'); }
    }
    if (this.openOf(L.id) >= OPEN_MAX) {
      return this.err(429, 'You have 8 uploads still unfinished. Let them finish (or wait a day for them to clear) and try again.', 'open_uploads');
    }
    const d = Object.assign({ id: ++this.seq, ownerId: L.id, folderId: fid, title: filename.replace(/\.[A-Za-z0-9]{1,10}$/, '') || filename,
      filename, sizeBytes: size, sha256: sh, status: 'uploading', partCount: Math.ceil(size / this.partBytes), parts: new Map(), uploadRef: ref,
      hasOriginal: true, contentType: IMG.has(ext) ? 'image/' + (ext === 'jpg' ? 'jpeg' : ext) : ext === 'pdf' ? 'application/pdf' : 'application/octet-stream',
      kind: ext, createdAt: new Date().toISOString(), minutes: 0 }, F);
    this.docs.push(d);
    this.inserts.push(d.id);
    const open = this.openOf(L.id);
    this.maxOpen[L.id] = Math.max(this.maxOpen[L.id] || 0, open);
    return { status: 201, body: { id: d.id, partBytes: this.partBytes, partCount: d.partCount } };
  }
  async finish(L, id) {
    const d = this.docs.find(x => x.id === id && x.ownerId === L.id);
    if (!d) return this.err(404, 'No such upload.');
    if (d.status !== 'uploading' && !(d.status === 'processing' && d.stuck)) return { status: 200, body: { document: this.meta(d, L) } };
    for (let k = 0; k < d.partCount; k++) if (!d.parts.has(k)) return this.err(400, 'Part ' + k + ' has not arrived.');
    d.status = 'processing';
    d.stuck = false;
    const bytes = Buffer.concat(Array.from({ length: d.partCount }, (x, k) => d.parts.get(k)));
    if (sha(bytes) !== d.sha256) { d.status = 'failed'; d.error = 'The file did not arrive intact.'; d.errorCode = 'damaged'; d.hasOriginal = false; return { status: 200, body: { document: this.meta(d, L) } }; }
    if (IMG.has(typeOf(d.filename))) this.ocr++;
    if (this.readMs) await new Promise(r => setTimeout(r, this.readMs));
    if (!this.docs.includes(d)) return this.err(404, 'No such upload.');
    const out = this.reader(d) || { status: 'ready' };
    Object.assign(d, { status: out.status || 'ready', error: out.error || null, errorCode: out.errorCode || null, drawing: out.drawing === true, pages: out.pages || null });
    if (out.hasOriginal === false) d.hasOriginal = false;
    return { status: 200, body: { document: this.meta(d, L) } };
  }
  verdict(L, F, it) {
    const name = cleanFilename(it.name);
    const fid = it.folderId == null ? null : Number(it.folderId);
    const fresh = it.fresh === true;
    const copies = this.docs.filter(d => d.sha256 === String(it.sha256).toLowerCase() && d.status !== 'uploading' && d.kind !== 'plans' && this.docReadable(d, L))
      .sort((a, c) => ({ ready: 0, processing: 1, no_text: 2 }[a.status] ?? 3) - ({ ready: 0, processing: 1, no_text: 2 }[c.status] ?? 3) || c.id - a.id);
    const here = fresh ? [] : copies.filter(d => d.folderId === fid);
    const there = fresh ? copies : copies.filter(d => d.folderId !== fid);
    const open = d => within(F, d);
    const stuck = d => d.status === 'processing' && d.stuck === true;
    const live = d => d.status === 'ready' || (d.status === 'processing' && !stuck(d));
    const unread = d => (d.status === 'no_text' || d.status === 'failed') && d.hasOriginal;
    const code = d => d.errorCode || null;
    let verdict = 'none';
    let copy = here.find(d => open(d) && live(d));
    if (copy) verdict = 'present';
    if (!copy) { copy = here.find(d => open(d) && stuck(d) && d.ownerId === L.id); if (copy) verdict = 'stuck_mine'; }
    if (!copy) { copy = here.find(d => open(d) && unread(d) && (UNREAD_FIXED.has(code(d)) || this.meta(d, L).canReread)); if (copy) verdict = 'present_unread'; }
    if (!copy) { copy = here.find(d => d.status === 'failed' && !d.hasOriginal && d.filename === name && (code(d) === null || code(d) === 'wrong_type')); if (copy) verdict = 'refused_before'; }
    const away = there.find(d => d.hasOriginal && (live(d) || (unread(d) && UNREAD_FIXED.has(code(d)))) && open(d)
      && (d.folderId == null || this.chain(d.folderId).every(f => within(F, f))));
    return { sha256: String(it.sha256).toLowerCase(), name, folderId: fid, fresh, verdict, copy: copy ? this.meta(copy, L) : null,
      elsewhere: away ? { id: away.id, title: away.title, folderId: away.folderId, status: away.status } : null };
  }
  // ── faults, then the request, as mathis.js's libFetch would see it ──
  // A fault: { match(method, qs, payload), do: 'drop' | 'after' (carried out, answer lost) | 'twice' (carried out twice, the second answer given: a browser's own resend) | 'p429' | 'p503'
  //   | { status, error, code } , times }
  takeFault(method, qs, payload) {
    const i = this.faults.findIndex(f => f.match(method, qs, payload || {}));
    if (i < 0) return null;
    const f = this.faults[i];
    if (!(--f.times > 0)) this.faults.splice(i, 1);
    return f;
  }
  requester(loginId = 1) {
    return (method, qs, payload, signal) => {
      const call = { method, qs: qs || '', payload: payload === undefined ? undefined : JSON.parse(JSON.stringify(payload)), t: Date.now() };
      this.calls.push(call);
      const lost = () => { const e = new Error('Could not reach the library. Check your connection and try again.'); e.status = 0; return e; };
      return new Promise((resolve, reject) => {
        let done = false;
        const onAbort = () => { if (!done) { done = true; reject(lost()); } };
        if (signal) { if (signal.aborted) { onAbort(); return; } signal.addEventListener('abort', onAbort, { once: true }); }
        setTimeout(async () => {
          if (done) return;
          const f = this.takeFault(method, qs, payload);
          let r;
          if (f && f.do === 'drop') { done = true; call.dropped = true; reject(lost()); return; }
          if (f && f.do === 'p429') { done = true; const e = new Error('The library could not be reached just now. Please try again.'); e.status = 429; reject(e); return; }
          if (f && f.do === 'p503') { done = true; const e = new Error('The library could not be reached just now. Please try again.'); e.status = 503; reject(e); return; }
          if (f && typeof f.do === 'object') r = { status: f.do.status, body: f.do.code ? { error: f.do.error, code: f.do.code } : { error: f.do.error } };
          else if (f && f.do === 'twice') {
            // A browser's own resend of a request whose connection dropped
            // after the server carried it out: carried out twice, the page
            // sees only the second answer.
            const first = await this.handle(loginId, method, qs, payload);
            this.calls.push(Object.assign({}, call, { status: first.status, resentByBrowser: true }));
            r = await this.handle(loginId, method, qs, payload);
          } else r = await this.handle(loginId, method, qs, payload);
          call.status = r.status;
          if (f && f.do === 'after') { call.lostAnswer = true; if (!done) { done = true; reject(lost()); } return; }
          if (done) return;
          done = true;
          if (signal) signal.removeEventListener('abort', onAbort);
          if (r.status >= 200 && r.status < 300) { resolve(r.body); return; }
          const e = new Error(r.body && r.body.error || 'The library could not be reached just now. Please try again.');
          e.status = r.status;
          if (r.body && typeof r.body.error === 'string') e.endpoint = true;
          if (r.body && typeof r.body.code === 'string') e.code = r.body.code;
          reject(e);
        }, typeof this.delay === 'function' ? this.delay(method, qs, payload) : this.delay);
      });
    };
  }
  fault(match, how, times = 1) { this.faults.push({ match, do: how, times }); }
}
const isAction = a => (m, qs, p) => m === 'POST' && p && p.action === a;


// ── The engine in a browser-like context ───────────────────────────────────
class FakeFileReader {
  readAsDataURL(blob) {
    blob.arrayBuffer().then(b => { this.result = 'data:application/octet-stream;base64,' + Buffer.from(b).toString('base64'); if (this.onload) this.onload(); },
      e => { if (this.onerror) this.onerror(e); });
  }
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then(b => { this.result = b; if (this.onload) this.onload(); }, e => { if (this.onerror) this.onerror(e); });
  }
}
function loadEngine(extra) {
  const ctx = Object.assign({
    crypto: crypto.webcrypto, Intl, TextDecoder, TextEncoder, Blob, File, setTimeout, clearTimeout, AbortController, Promise, console,
    DecompressionStream, FileReader: FakeFileReader, Uint8Array, DataView, Int32Array, Map, Set, Math, JSON, Date, Error, Array, Object, String, Number,
  }, extra || {});
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'folder-upload.js'), 'utf8'), ctx, { filename: 'folder-upload.js' });
  const m = ctx.MathisFolderUpload;
  if (!m) throw new Error('folder-upload.js did not define window.MathisFolderUpload');
  Object.assign(m.config, { retryDelays: [4, 8, 12, 16, 20], waitEveryMs: 15, waitForMs: 150, takeBackMs: 150 });
  return { m, ctx };
}

// ── Fixtures (invented) ─────────────────────────────────────────────────────
const LIMITS = new FakeLibrary().limits();
const filled = (n, seed) => { const b = Buffer.alloc(n); let x = seed || 7; for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; b[i] = x & 0xff; } return b; };
function picked(list) {
  // list: [[relativePath, bytes | size]]
  return list.map(([rel, data]) => {
    const buf = Buffer.isBuffer(data) ? data : filled(Number(data) || 0, rel.length);
    const name = rel.split('/').pop();
    const f = new File([buf], name);
    Object.defineProperty(f, 'webkitRelativePath', { value: rel });
    return f;
  });
}
let CRC = null;
function crc32(buf) {
  if (!CRC) { CRC = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC[n] = c; } }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
// A zip: entries [{ name, data, method, encrypted, declaredSize, flags, badCrc, rawName }]
function makeZip(entries, o = {}) {
  const locals = [], centrals = [];
  let off = 0;
  for (const e of entries) {
    const name = e.rawName || Buffer.from(e.name, 'utf8');
    const data = e.data || Buffer.alloc(0);
    const method = e.method == null ? 8 : e.method;
    const comp = method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = e.badCrc ? (crc32(data) ^ 1) >>> 0 : crc32(data);
    let flags = e.flags != null ? e.flags : 0x800;
    if (e.encrypted) flags |= 0x1;
    const size = e.declaredSize != null ? e.declaredSize : data.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(size, 22);
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    const local = Buffer.concat([lh, name, comp]);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(size, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42);
    centrals.push(Buffer.concat([ch, name]));
    locals.push(local);
    off += local.length;
  }
  const cd = Buffer.concat(centrals);
  const tail = [];
  if (o.zip64) {
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0); loc.writeUInt32LE(off + cd.length, 8); loc.writeUInt32LE(1, 16);
    tail.push(loc);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  tail.push(eocd);
  return Buffer.concat(locals.concat([cd], tail));
}
// Fake FileSystemEntry trees for the walk: { name: [children] | bytes }
function entryTree(name, spec, o = {}) {
  if (Array.isArray(spec) || (spec && spec.__dir)) {
    const kids = () => (spec.__dir ? spec.__dir() : spec).map(([n, s]) => entryTree(n, s, o));
    const dir = {
      isDirectory: true, isFile: false, name,
      createReader() {
        let all = null, at = 0;
        return {
          readEntries(ok, bad) {
            setTimeout(() => {
              if (spec.__fail) { bad(new Error('NotReadableError')); return; }
              if (!all) all = kids();
              const batch = all.slice(at, at + 100);
              at += batch.length;
              o.calls = (o.calls || 0) + 1;
              ok(batch);
            }, 0);
          },
        };
      },
    };
    return dir;
  }
  return {
    isDirectory: false, isFile: true, name,
    file(ok, bad) { setTimeout(() => { if (spec && spec.__bad) bad(new Error('NotFoundError')); else ok(new File([Buffer.isBuffer(spec) ? spec : filled(Number(spec) || 10, name.length)], name)); }, 0); },
  };
}

// ── The run helpers ───────────────────────────────────────────────────────
async function prepared(m, lib, sources, o = {}) {
  const scan = await m.scan(sources, { limits: lib.limits() });
  const L = await lib.handle(1, 'GET', '');
  const filing = o.filing || { visibility: 'division', division: 'paving', minLevel: 'basic' };
  const P = m.plan(scan, { folders: L.body.folders, destId: o.destId == null ? null : o.destId, filing, limits: L.body.limits, only: o.only });
  return { scan, P, filing };
}
async function runUpload(m, lib, scan, P, filing, opts = {}, deps = {}) {
  const progress = [];
  const result = await m.upload(scan, Object.assign({}, filing, { folderId: P.destId }), Object.assign({
    plan: P, onProgress: p => progress.push(JSON.parse(JSON.stringify(Object.assign({}, p, { offer: p.offer ? { text: p.offer.text, plans: p.offer.plans, names: p.offer.names } : null })))),
  }, opts), Object.assign({ request: lib.requester(1), list: () => lib.handle(1, 'GET', '').then(r => r.body), keepDelete: () => {}, limits: lib.limits(), window: null }, deps));
  return { result, progress };
}
module.exports = { FakeLibrary, within, cleanTitle, cleanFilename, cleanFolderName, isAction, loadEngine, picked, prepared, runUpload, filled, makeZip, entryTree, sha };
const MONEY = /\$\s?\d|\bUSD\b|\d+\.\d\d\b(?!\s?MB)/;

async function main() {
  let passed = 0, failed = 0;
  const ok = (label, cond, detail) => {
    if (cond) { passed++; console.log('  \u2713 ' + label); }
    else { failed++; console.log('  \u2717 ' + label + (detail !== undefined ? '\n      ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); }
  };
  const { m } = loadEngine();
  ok('folder-upload.js defines its contract (version f1, config, scan, upload, natural)',
    m.version === 'f1' && typeof m.scan === 'function' && typeof m.upload === 'function' && typeof m.natural === 'function' && m.config.maxFiles === 300);

  // ── Names ──
  console.log('\nNames, cleaned as the server cleans them');
  let lib0 = null;
  try { lib0 = require(path.join(ROOT, 'api/lib/mathis-library.js'))._test; } catch (e) { lib0 = null; }
  const NAMES = ['Bid\\Final.pdf', 'a/b/c.pdf', '  Site\tplan\n2.pdf ', 'Tab\u0007bell.pdf', '\u202eevil\u202c.pdf', 'Right\u200fmark.pdf',
    'x'.repeat(130) + '.pdf', '', '   ', 'Caf\u00e9.pdf', 'Cafe\u0301.pdf', 'Iso\u2066late\u2069d', 'Multi   space', '\u0085next line'];
  const T = m._test;
  if (lib0 && lib0.cleanTitle && lib0.cleanFilename && lib0.cleanFolderName) {
    const bad = NAMES.filter(n => T.cleanTitle(n) !== lib0.cleanTitle(n) || T.cleanFilename(n) !== lib0.cleanFilename(n) || T.cleanFolderName(n) !== lib0.cleanFolderName(n));
    ok('the page\u2019s cleanTitle, cleanFilename and cleanFolderName give the server\u2019s answers over ' + NAMES.length + ' names', bad.length === 0, bad);
  } else ok('the server exports its cleaners for this comparison (lib._test)', false);
  ok('"Bid\\Final.pdf" is sent and shown as "Final.pdf"', T.cleanFilename('Bid\\Final.pdf') === 'Final.pdf');
  {
    // REGRESSION (verify, page nit): a picked file named "Back\slash name.txt"
    // comes from Chromium as "Probe/Back/slash name.txt": a folder "Back" was made.
    const mkFile = (rel, name) => { const f = new File([filled(40, 3)], name); Object.defineProperty(f, 'webkitRelativePath', { value: rel }); return f; };
    const sc = await m.scan([{ kind: 'picked', files: [mkFile('Probe/Back/slash name.txt', 'Back\\slash name.txt'), mkFile('Probe/Back\\slash two.txt', 'Back\\slash two.txt'),
      mkFile('Probe/Sub/Plain.txt', 'Plain.txt'), mkFile('Loose\\one.txt', 'Loose\\one.txt')] }], { limits: new FakeLibrary().limits() });
    const where = Object.fromEntries(sc.items.map(it => [it.name, it.path.join('/')]));
    ok('a name with a backslash: its pieces are its name, never a folder ("Probe/Back/slash name.txt" goes in Probe, as "slash name.txt")',
      where['slash name.txt'] === 'Probe' && where['slash two.txt'] === 'Probe' && where['Plain.txt'] === 'Probe/Sub' && where['one.txt'] === '', where);
  }
  {
    const lib = new FakeLibrary();
    const scan = await m.scan([{ kind: 'picked', files: picked([['Maple Ridge Fields/Cafe\u0301 layout.pdf', 100], ['Maple Ridge Fields/.DS_Store', 10],
      ['Maple Ridge Fields/THUMBS.DB', 10], ['Maple Ridge Fields/Desktop.INI', 10], ['Maple Ridge Fields/~$Turf spec.docx', 10],
      ['Maple Ridge Fields/._Grading plan.pdf', 10], ['Maple Ridge Fields/.notes.txt', 10], ['Maple Ridge Fields/.drafts/one.pdf', 10],
      ['Maple Ridge Fields/.drafts/two.pdf', 10], ['Maple Ridge Fields/__MACOSX/x.pdf', 10], ['Maple Ridge Fields/__MACOSX/y.pdf', 10],
      ['Maple Ridge Fields/Survey.dwg', 10], ['Maple Ridge Fields/Photo.HEIC', 10], ['Maple Ridge Fields/Bid.zip', 10], ['Maple Ridge Fields/Blank.txt', 0],
      ['Maple Ridge Fields/Notes.txt', 40]]) }], { limits: lib.limits() });
    const names = scan.items.map(it => it.name);
    ok('an NFD name ("Cafe\u0301") is kept in NFC ("Caf\u00e9")', names.includes('Caf\u00e9 layout.pdf') && !names.some(n => /e\u0301/.test(n)), names);
    ok('system names are left out without a word, case-insensitively, and counted (6, __MACOSX once)', scan.junk === 6 && !scan.skipped.some(x => /ds_store|thumbs|desktop|~\$|^\._|macosx/i.test(x.name)), [scan.junk, scan.skipped]);
    const hidden = scan.skipped.filter(x => x.reason === 'hidden').map(x => x.name).sort();
    ok('hidden files and folders are listed, a hidden folder once', JSON.stringify(hidden) === JSON.stringify(['.drafts/', '.notes.txt']), hidden);
    const why = Object.fromEntries(scan.skipped.map(x => [x.name, x.reason]));
    ok('a .dwg is not a type taken, a .HEIC its own group, a zip inside listed, an empty file listed', why['Survey.dwg'] === 'type' && why['Photo.HEIC'] === 'heic' && why['Bid.zip'] === 'zip' && why['Blank.txt'] === 'empty', why);
    ok('only the two files the library takes are kept', scan.items.length === 2, names);
    // Two roots of one name.
    const zip = new File([makeZip([{ name: 'Maple Ridge Fields/Specs/Turf spec.docx', data: filled(300, 3) }])], 'Maple Ridge Fields.zip');
    const both = await m.scan([{ kind: 'picked', files: picked([['Maple Ridge Fields/Notes.txt', 40]]) }, { kind: 'zip', file: zip }], { limits: lib.limits() });
    const d = m.describe(both, m.plan(both, { folders: [], destId: null, filing: { visibility: 'private' }, limits: lib.limits() }), { filingWords: 'Only you' });
    const merged = d.blocks.find(b => b.id === 'merged');
    ok('a folder and a zip of the same name go into one folder, and the ready step says so',
      merged && merged.text === '\u201cMaple Ridge Fields\u201d and \u201cMaple Ridge Fields.zip\u201d both go into one folder \u201cMaple Ridge Fields\u201d.'
      && both.items.every(it => it.path[0] === 'Maple Ridge Fields'), merged);
  }

  // ── Zip paths ──
  console.log('\nZips');
  {
    const lib = new FakeLibrary();
    let made = 0;
    const spy = loadEngine({ DecompressionStream: class extends DecompressionStream { constructor(f) { super(f); made++; } } });
    const zipFile = (entries, name, o) => new File([makeZip(entries, o)], name || 'Sample.zip');
    const z1 = zipFile([
      { name: './Top/a.pdf', data: filled(50, 1) },
      { name: 'Top/../x.pdf', data: filled(50, 2) },
      { name: 'C:/Top/c.pdf', data: filled(50, 3), method: 0 },
      { name: 'Top\\sub\\d.pdf', data: filled(50, 4) },
      { name: 'Top/locked.pdf', data: filled(50, 5), method: 0, encrypted: true },
      { name: 'Top/Spec.docx', data: filled(80, 6) },
      { name: 'Top/inner.zip', data: filled(30, 7) },
      { name: '__MACOSX/Top/._a.pdf', data: filled(10, 8) },
      { name: 'Top/', data: Buffer.alloc(0), method: 0 },
    ]);
    const s1 = await spy.m.scan([{ kind: 'zip', file: z1 }], { limits: lib.limits() });
    const full = s1.items.map(it => it.path.concat(it.name).join('/')).sort();
    ok('"./Top/a.pdf" reads as Top/a.pdf, "C:/Top/c.pdf" as Top/c.pdf, "\\" separators as folders, a .docx kept',
      ['Top/Spec.docx', 'Top/a.pdf', 'Top/c.pdf', 'Top/sub/d.pdf'].every(p => full.includes(p)), full);
    ok('"Top/../x.pdf" is kept, put at the top of the zip\u2019s folder ("Top/x.pdf") and noted as an odd path', full.includes('Top/x.pdf') && s1.odd.includes('x.pdf'), [full, s1.odd]);
    const r1 = Object.fromEntries(s1.skipped.map(x => [x.name, x.reason]));
    ok('a locked entry is listed as locked and never unpacked; a zip inside is listed', r1['locked.pdf'] === 'locked' && r1['inner.zip'] === 'zip' && made === 0, [r1, made]);
    ok('__MACOSX inside a zip is left out without a word', s1.junk >= 1 && !s1.skipped.some(x => /macosx|\._a/i.test(x.name)), s1.skipped);
    const big = [];
    for (let i = 0; i < 2000; i++) big.push({ name: 'Top/f' + i + '.pdf', data: filled(4, i), method: 0, declaredSize: 15 * MB });
    const s2 = await spy.m.scan([{ kind: 'zip', file: zipFile(big) }], { limits: lib.limits() });
    const d2 = spy.m.describe(s2, spy.m.plan(s2, { folders: [], destId: null, filing: { visibility: 'private' }, limits: lib.limits() }), {});
    ok('2,000 entries declaring 30 GB are refused in the ready step before anything is unpacked (no DecompressionStream made)',
      made === 0 && !d2.canSend && /One upload takes up to 300 files and 1 GB/.test(d2.blocks[0].text), [made, d2.blocks[0]]);
    const many = [];
    for (let i = 0; i < 5001; i++) many.push({ name: 'Top/f' + i + '.pdf', data: filled(2, i), method: 0 });
    const s3 = await spy.m.scan([{ kind: 'zip', file: zipFile(many) }], { limits: lib.limits() });
    ok('a zip of more than 5,000 entries is refused with the walk\u2019s sentence', s3.refused && /too deep or loops back/.test(s3.refused), s3.refused);
    const k301 = [];
    for (let i = 0; i < 301; i++) k301.push({ name: 'Top/f' + i + '.txt', data: filled(3, i), method: 0 });
    const s4 = await spy.m.scan([{ kind: 'zip', file: zipFile(k301) }], { limits: lib.limits() });
    const d4 = spy.m.describe(s4, spy.m.plan(s4, { folders: [], destId: null, filing: { visibility: 'private' }, limits: lib.limits() }), {});
    ok('301 kept entries: "This folder has 301 files (…). One upload takes up to 300 files and 1 GB…", no send button',
      !d4.canSend && /^This folder has 301 files \(903 B\)\. One upload takes up to 300 files and 1 GB: upload its subfolders one at a time\.$/.test(d4.blocks[0].text), d4.blocks[0]);
    const s5 = await spy.m.scan([{ kind: 'zip', file: zipFile([{ name: 'a.pdf', data: filled(10, 1) }], 'Old.zip', { zip64: true }) }], { limits: lib.limits() });
    ok('a zip64 zip is skipped with its sentence', s5.skipped.some(x => x.reason === 'zipfail' && /zip64/.test(x.detail)), s5.skipped);
    // Unflagged names: UTF-8 first, else Windows-1252.
    const z6 = zipFile([{ name: 'x', rawName: Buffer.from('Top/Caf\u00e9.pdf', 'utf8'), flags: 0, data: filled(10, 1) },
      { name: 'y', rawName: Buffer.from([0x54, 0x6f, 0x70, 0x2f, 0x4e, 0xe9, 0x65, 0x2e, 0x70, 0x64, 0x66]), flags: 0, data: filled(10, 2) }]);
    const s6 = await spy.m.scan([{ kind: 'zip', file: z6 }], { limits: lib.limits() });
    ok('unflagged names: UTF-8 when they are, else Windows-1252', s6.items.map(i => i.name).sort().join('|') === 'Caf\u00e9.pdf|N\u00e9e.pdf', s6.items.map(i => i.name));
    // A damaged entry is found when it is fingerprinted: listed, never started.
    const z7 = zipFile([{ name: 'Top/good.pdf', data: filled(60, 1) }, { name: 'Top/bad.pdf', data: filled(60, 2), badCrc: true }]);
    const s7 = await spy.m.scan([{ kind: 'zip', file: z7 }], { limits: lib.limits() });
    const P7 = spy.m.plan(s7, { folders: [], destId: null, filing: { visibility: 'private' }, limits: lib.limits() });
    const { result: r7 } = await runUpload(spy.m, lib, s7, P7, { visibility: 'private' });
    ok('a bad CRC is listed as damaged and never started; the good entry is added',
      r7.added.length === 1 && r7.skipped.some(x => x.name === 'bad.pdf' && x.reason === 'damaged') && !lib.calls.some(c => c.payload && c.payload.filename === 'bad.pdf'), r7.skipped);
  }

  // ── The walk ──
  console.log('\nThe walk of a folder dragged in');
  {
    const lib = new FakeLibrary();
    const kids = [];
    for (let i = 0; i < 250; i++) kids.push(['f' + i + '.txt', 20]);
    const o = {};
    const s = await m.scan([{ kind: 'drop', items: [{ entry: entryTree('Bulk', kids, o) }] }], { limits: lib.limits() });
    ok('250 entries handed back 100 at a time all arrive (readEntries called until it answers nothing)', s.items.length === 250 && o.calls === 4, [s.items.length, o.calls]);
    const loop = []; loop.__dir = () => [['A', loop], ['x.txt', 10]];
    const s2 = await m.scan([{ kind: 'drop', items: [{ entry: entryTree('Loop', loop) }] }], { limits: lib.limits() });
    ok('a folder that holds itself stops with the sentence', s2.refused === 'This folder is too deep or loops back on itself (or holds too many items to look through). Upload its subfolders one at a time.', s2.refused);
    let deep = [['leaf.txt', 10]];
    for (let i = 40; i >= 1; i--) deep = [['L' + i, deep]];
    const s3 = await m.scan([{ kind: 'drop', items: [{ entry: entryTree('Deep', deep) }] }], { limits: lib.limits() });
    ok('a 40-deep chain stops at 32 levels', Boolean(s3.refused), s3.refused);
    let ok31 = [['leaf.txt', 10]];
    for (let i = 31; i >= 1; i--) ok31 = [['L' + i, ok31]];
    const s3b = await m.scan([{ kind: 'drop', items: [{ entry: entryTree('Deep', ok31) }] }], { limits: lib.limits() });
    ok('31 levels below the root are walked', !s3b.refused && s3b.items.length === 1, s3b.refused);
    const wide = [];
    for (let i = 0; i < 60; i++) { const sub = []; for (let j = 0; j < 100; j++) sub.push(['d' + j, []]); wide.push(['w' + i, sub]); }
    const s4 = await m.scan([{ kind: 'drop', items: [{ entry: entryTree('Wide', wide) }] }], { limits: lib.limits() });
    ok('6,000 entries stop at 5,000', Boolean(s4.refused), s4.refused);
    const mix = [['ok.pdf', 30], ['gone.pdf', { __bad: true }], ['Locked', Object.assign([['x.pdf', 10]], { __fail: true })]];
    const s5 = await m.scan([{ kind: 'drop', items: [{ entry: entryTree('Mixed', mix) }, { entry: null, file: new File([filled(20, 1)], 'Loose.txt') }] }], { limits: lib.limits() });
    ok('an entry that can\u2019t be read and a folder that can\u2019t be read are listed; the walk goes on; loose files go in',
      s5.items.map(i => i.name).sort().join('|') === 'Loose.txt|ok.pdf' && s5.skipped.filter(x => x.reason === 'unreadable').length === 2, s5.skipped);
    const lots = [];
    for (let i = 0; i < 700; i++) lots.push(['f' + i + '.txt', 10]);
    const s6 = await m.scan([{ kind: 'drop', items: [{ entry: entryTree('Lots', lots) }] }], { limits: lib.limits() });
    const d6 = m.describe(s6, null, {});
    ok('the walk stops early past 600 files, and says to upload the subfolders', s6.cut && !d6.canSend && /more than 600 files/.test(d6.blocks[0].text), d6.blocks[0]);
  }

  // ── The folder plan ──
  console.log('\nThe folder plan');
  {
    const lib = new FakeLibrary();
    const F = { visibility: 'division', division: 'paving', minLevel: 'basic' };
    // Specs (paving basic) holds "Field 2" (paving basic, id 31) and "field 2" (paving full, id 30, narrower).
    lib.folders.push({ id: 21, parentId: null, name: 'Specs', visibility: 'division', division: 'paving', minLevel: 'basic', ownerId: 1 });
    lib.folders.push({ id: 30, parentId: 21, name: 'field 2', visibility: 'division', division: 'paving', minLevel: 'full', ownerId: 1 });
    lib.folders.push({ id: 31, parentId: 21, name: 'Field 2', visibility: 'division', division: 'paving', minLevel: 'basic', ownerId: 1 });
    lib.folders.push({ id: 32, parentId: 21, name: 'FIELD 2', visibility: 'division', division: 'paving', minLevel: 'basic', ownerId: 1 });
    lib.folders.push({ id: 33, parentId: 21, name: 'Drainage', visibility: 'division', division: 'paving', minLevel: 'full', ownerId: 1 });
    const scan = await m.scan([{ kind: 'picked', files: picked([['Up/a.pdf', 10]]) }], { limits: lib.limits() });
    // Upload straight into Specs: paths below the root.
    scan.items = [{ path: ['Field 2'], name: 'a.pdf', size: 10 }, { path: ['Drainage'], name: 'b.pdf', size: 10 }];
    const L = (await lib.handle(1, 'GET', '')).body;
    const P = m.plan(scan, { folders: L.folders, destId: 21, filing: F, limits: L.limits });
    const n = k => P.nodes.find(x => x.key === k);
    ok('"Field 2" reuses the lowest-id folder of that name (case-folded) that fits the filing', n('/field 2').id === 31 && n('/field 2').reused, n('/field 2'));
    ok('a same-named folder shared more narrowly is not reused: a second one is made, with the note', n('/drainage').id == null && n('/drainage').second && P.seconds.includes('Drainage'));
    const d = m.describe(scan, P, { filingWords: 'Paving \u2014 level 1 and up' });
    ok('the note: "A second \u201cDrainage\u201d will be made, because the one there is shared more narrowly."',
      d.blocks.some(b => b.text === 'A second \u201cDrainage\u201d will be made, because the one there is shared more narrowly.'), d.blocks.map(b => b.text));
    // Depth: destination at 6 with a 4-deep path; at 8.
    let pid = null;
    const chainIds = [];
    for (let i = 1; i <= 8; i++) { lib.folders.push({ id: 100 + i, parentId: pid, name: 'D' + i, visibility: 'private', division: null, minLevel: 'basic', ownerId: 1 }); pid = 100 + i; chainIds.push(pid); }
    const L2 = (await lib.handle(1, 'GET', '')).body;
    const s2 = { items: [{ path: ['Root', 'A', 'B', 'C'], name: 'x.pdf', size: 10 }, { path: ['Root', 'A'], name: 'y.pdf', size: 10 }], skipped: [], roots: [{ name: 'Root' }], merged: [], cuts: [], odd: [], bytes: 20, folders: 4, pictures: 0, bigPictures: 0, junk: 0 };
    const P6 = m.plan(s2, { folders: L2.folders, destId: 106, filing: { visibility: 'private' }, limits: L2.limits });
    ok('into a folder 6 deep, a 4-deep path is merged into the deepest allowed (2 more levels)', P6.itemDest[0] === '/root/a' && P6.flattened.length === 1 && P6.flattened[0].files === 1, [P6.itemDest, P6.flattened]);
    const d6 = m.describe(s2, P6, {});
    ok('…and the ready step names where they go', d6.blocks.some(b => b.text === 'Folders go at most 8 levels deep, so 1 file from deeper folders go into \u201cRoot \u203a A\u201d.'), d6.blocks.map(b => b.text));
    const P8 = m.plan(s2, { folders: L2.folders, destId: 108, filing: { visibility: 'private' }, limits: L2.limits });
    ok('into a folder 8 deep, every file goes into it', P8.itemDest.every(k => k === '') && P8.newCount === 0, P8.itemDest);
    // 150-character names are cut to 120, with a note.
    const s3 = await m.scan([{ kind: 'picked', files: picked([['R'.repeat(150) + '/a.pdf', 10]]) }], { limits: lib.limits() });
    ok('a 150-character folder name is cut to 120, and noted', s3.items[0].path[0].length === 120 && s3.cuts.length === 1, s3.cuts);
    // 301 new folders.
    const s4 = { items: [], skipped: [], roots: [{ name: 'Many' }], merged: [], cuts: [], odd: [], bytes: 0, folders: 0, pictures: 0, bigPictures: 0, junk: 0 };
    for (let i = 0; i < 300; i++) s4.items.push({ path: ['Many', 'F' + i], name: 'a.txt', size: 1 });
    s4.bytes = 300;
    const P4 = m.plan(s4, { folders: [], destId: null, filing: { visibility: 'private' }, limits: lib.limits() });
    const d4 = m.describe(s4, P4, {});
    ok('more than 300 new folders: refused in the ready step', P4.over && !d4.canSend && /301 new folders to make\. One upload makes up to 300 folders/.test(d4.blocks[0].text), d4.blocks[0]);
    const Pg = m.plan(s4, { folders: [], destId: 999, filing: { visibility: 'private' }, limits: lib.limits() });
    ok('a destination no longer there is said, and nothing can be sent', Pg.problem === 'gone' && !m.describe(s4, Pg, {}).canSend);
    const Pf = m.plan(s4, { folders: L.folders, destId: 33, filing: F, limits: L.limits });
    ok('a filing wider than the destination is refused in the plan', Pf.problem === 'filing');
  }

  // ── Duplicates ──
  console.log('\nDuplicates (have)');
  {
    const lib = new FakeLibrary();
    const F = { visibility: 'division', division: 'paving', minLevel: 'basic' };
    lib.folders.push({ id: 21, parentId: null, name: 'Specs', visibility: 'division', division: 'paving', minLevel: 'basic', ownerId: 1 });
    lib.folders.push({ id: 22, parentId: null, name: 'Old Fields', visibility: 'division', division: 'paving', minLevel: 'basic', ownerId: 1 });
    lib.folders.push({ id: 23, parentId: null, name: 'Narrow', visibility: 'division', division: 'paving', minLevel: 'full', ownerId: 1 });
    const B = {};
    'ready narrower toobig busymine busyother wrongtype stuck elsewhere narrowelse fresh detail missing'.split(' ').forEach((k, i) => { B[k] = filled(200 + i, 50 + i); });
    const seed = (k, o) => lib.docs.push(Object.assign({ id: ++lib.seq, ownerId: 1, folderId: 21, title: k, filename: k + '.pdf', sizeBytes: B[k].length, sha256: sha(B[k]),
      status: 'ready', partCount: 1, parts: new Map(), hasOriginal: true, visibility: 'division', division: 'paving', minLevel: 'basic', kind: 'pdf' }, o));
    seed('ready');
    seed('narrower', { minLevel: 'full' });
    seed('toobig', { status: 'no_text', errorCode: 'too_big_to_read', error: 'This scan has 14 pages; up to 10 are read.' });
    seed('busymine', { status: 'no_text', errorCode: 'busy', error: 'The scan reader was busy.' });
    seed('busyother', { status: 'no_text', errorCode: 'busy', error: 'The scan reader was busy.', ownerId: 2 });
    seed('wrongtype', { status: 'failed', errorCode: 'wrong_type', error: 'This is not really a PDF.', hasOriginal: false });
    seed('stuck', { status: 'processing', stuck: true });
    seed('elsewhere', { folderId: 22 });
    seed('narrowelse', { folderId: 23 });
    const files = [['Fields/ready.pdf', B.ready], ['Fields/narrower.pdf', B.narrower], ['Fields/toobig.pdf', B.toobig], ['Fields/busymine.pdf', B.busymine],
      ['Fields/busyother.pdf', B.busyother], ['Fields/wrongtype.pdf', B.wrongtype], ['Fields/stuck.pdf', B.stuck], ['Fields/elsewhere.pdf', B.elsewhere],
      ['Fields/narrowelse.pdf', B.narrowelse]];
    // Into Specs directly: a scan whose root is the files themselves (Choose files…).
    const loose = files.map(([rel, b]) => new File([b], rel.split('/').pop()));
    const scan = await m.scan([{ kind: 'files', files: loose }], { limits: lib.limits() });
    const L = (await lib.handle(1, 'GET', '')).body;
    const P = m.plan(scan, { folders: L.folders, destId: 21, filing: F, limits: L.limits });
    const before = lib.docs.length;
    const { result: r } = await runUpload(m, lib, scan, P, F);
    const startedNames = lib.calls.filter(c => c.payload && c.payload.action === 'start').map(c => c.payload.filename).sort();
    ok('sent: the narrower copy\u2019s file, the one whose busy copy is someone else\u2019s, the one elsewhere, the one in a narrower folder',
      JSON.stringify(startedNames) === JSON.stringify(['busyother.pdf', 'elsewhere.pdf', 'narrowelse.pdf', 'narrower.pdf']), startedNames);
    const how = Object.fromEntries(r.already.map(a => [a.name, a.how]));
    ok('present → skipped; too big to read → skipped with its reason; your busy copy → skipped; your stuck copy → finished',
      how['ready.pdf'] === 'present' && how['toobig.pdf'] === 'unread' && how['busymine.pdf'] === 'unread' && how['stuck.pdf'] === 'stuck', how);
    const stuckId = lib.docs.find(d => d.title === 'stuck').id;
    ok('your own stuck copy gets a finish on its id', lib.calls.some(c => c.payload && c.payload.action === 'finish' && c.payload.id === stuckId));
    ok('a refused copy of the same name is not sent: "Tried before and refused"', r.refused.length === 1 && r.refused[0].name === 'wrongtype.pdf');
    ok('elsewhere (without the box): sent, and named', r.elsewhere.length === 1 && r.elsewhere[0].name === 'elsewhere.pdf' && !r.elsewhere[0].skipped, r.elsewhere);
    const lines = m.summary(r, { folderPath: id => (id === 22 ? 'Old Fields' : null) });
    const text = lines.map(l => l.text + (l.names ? ' [' + l.names.join('; ') + ']' : '')).join('\n');
    ok('summary: "Added 4 files to \u201cSpecs\u201d."', lines.some(l => l.text === 'Added 4 files to \u201cSpecs\u201d.'), text);
    ok('summary: "4 were already in these folders, so they were not added again."', lines.some(l => l.text === '4 were already in these folders, so they were not added again.'), text);
    ok('summary: "1 is also elsewhere in the library; it was added here too." naming Old Fields', /1 is also elsewhere in the library; it was added here too\. \[elsewhere\.pdf \u2014 also in Old Fields\]/.test(text), text);
    ok('summary: the busy one with Read again, and the too-big one under its own line',
      lines.some(l => l.id === 'busy' && l.action === 'reread' && l.text === 'The scan reader was busy for 1 file. Use Read again on it in a few minutes.')
      && lines.some(l => l.id === 'unread' || l.id === 'longscans'), text);
    ok('summary: "Tried before and refused (1):" with its sentence and "Try these again"', lines.some(l => l.id === 'refused' && l.action === 'retry' && /wrongtype\.pdf \u2014 This is not really a PDF\./.test(l.names[0])), text);
    ok('no amount of money anywhere in the summary', !MONEY.test(text), text);
    // The same files again: nothing is sent.
    lib.calls = [];
    const P2 = m.plan(scan, { folders: (await lib.handle(1, 'GET', '')).body.folders, destId: 21, filing: F, limits: L.limits });
    const { result: r2 } = await runUpload(m, lib, scan, P2, F);
    const started2 = lib.calls.filter(c => c.payload && c.payload.action === 'start').map(c => c.payload.filename);
    ok('the same files again: nothing sent, nothing added', started2.length === 0 && r2.added.length === 0, started2);
    // With "Also skip files that are already elsewhere": the covering copy is skipped; a copy in a
    // narrower folder (made after the page's tree was read) does not count, and the file is sent.
    const libE = new FakeLibrary();
    libE.folders.push({ id: 21, parentId: null, name: 'Specs', visibility: 'division', division: 'paving', minLevel: 'basic', ownerId: 1 });
    libE.folders.push({ id: 22, parentId: null, name: 'Old Fields', visibility: 'division', division: 'paving', minLevel: 'basic', ownerId: 1 });
    const LE = (await libE.handle(1, 'GET', '')).body;
    libE.folders.push({ id: 23, parentId: null, name: 'Narrow', visibility: 'division', division: 'paving', minLevel: 'full', ownerId: 1 });
    for (const [k, fid] of [['elsewhere', 22], ['narrowelse', 23]]) {
      libE.docs.push({ id: ++libE.seq, ownerId: 1, folderId: fid, title: k, filename: k + '.pdf', sizeBytes: B[k].length, sha256: sha(B[k]), status: 'ready',
        partCount: 1, parts: new Map(), hasOriginal: true, visibility: 'division', division: 'paving', minLevel: fid === 23 ? 'full' : 'basic', kind: 'pdf' });
    }
    const sE = await m.scan([{ kind: 'files', files: [new File([B.elsewhere], 'elsewhere.pdf'), new File([B.narrowelse], 'narrowelse.pdf')] }], { limits: libE.limits() });
    const PE = m.plan(sE, { folders: LE.folders, destId: 21, filing: F, limits: LE.limits });
    const { result: rE } = await runUpload(m, libE, sE, PE, F, { skipElsewhere: true });
    const sentE = libE.calls.filter(c => c.payload && c.payload.action === 'start').map(c => c.payload.filename);
    ok('box ticked: the covering copy elsewhere is skipped and named; the one in a narrower folder the page did not know is sent',
      JSON.stringify(sentE) === JSON.stringify(['narrowelse.pdf']) && rE.elsewhere.length === 1 && rE.elsewhere[0].skipped && rE.elsewhere[0].name === 'elsewhere.pdf', [sentE, rE.elsewhere]);
    const lE = m.summary(rE, { folderPath: id => (id === 22 ? 'Old Fields' : null) });
    ok('…"1 was already elsewhere in the library, so it was not added." naming where',
      lE.some(l => l.text === '1 was already elsewhere in the library, so it was not added.' && l.names[0] === 'elsewhere.pdf \u2014 in Old Fields'), lE.map(l => [l.text, l.names]));
    // D4 inside the run: the "Detail A" trio.
    const lib2 = new FakeLibrary();
    const det = filled(300, 99);
    const s3 = await m.scan([{ kind: 'picked', files: picked([['Maple Ridge Fields/Field 1/Detail A.pdf', det], ['Maple Ridge Fields/Field 2/Detail A.pdf', det],
      ['Maple Ridge Fields/Field 2/Detail A copy.pdf', det]]) }], { limits: lib2.limits() });
    const P3 = m.plan(s3, { folders: [], destId: null, filing: { visibility: 'private' }, limits: lib2.limits() });
    const { result: r3 } = await runUpload(m, lib2, s3, P3, { visibility: 'private' });
    ok('the same file in Field 1 and twice in Field 2: two sent, one listed as the same file',
      r3.added.length === 2 && r3.skipped.length === 1 && r3.skipped[0].reason === 'same' && r3.skipped[0].path.join('/') === 'Maple Ridge Fields/Field 2'
      && /^Maple Ridge Fields\/Field 2\/Detail A( copy)?\.pdf$/.test(r3.skipped[0].sameAs) && !r3.skipped[0].sameAs.endsWith('/' + r3.skipped[0].name), r3.skipped);
    // An item missing from the answer is sent.
    const lib3 = new FakeLibrary();
    const realHandle = lib3.handle.bind(lib3);
    lib3.handle = async (l, meth, qs, p) => { const r = await realHandle(l, meth, qs, p); if (p && p.action === 'have') r.body.have = r.body.have.slice(1); return r; };
    const s5 = await m.scan([{ kind: 'files', files: [new File([B.missing], 'one.pdf'), new File([B.fresh], 'two.pdf')] }], { limits: lib3.limits() });
    const P5 = m.plan(s5, { folders: [], destId: null, filing: { visibility: 'private' }, limits: lib3.limits() });
    const { result: r5 } = await runUpload(m, lib3, s5, P5, { visibility: 'private' });
    ok('an item missing from have\u2019s answer is sent', r5.added.length === 2, r5);
    void before;
  }

  // ── The queue ──
  console.log('\nThe queue');
  {
    // 40 files, slow reads: at most 3 between start and finish-sent, 6 open in all.
    const lib = new FakeLibrary({ readMs: 25, partBytes: 256 });
    const list = [];
    for (let i = 0; i < 40; i++) list.push(['Bulk/f' + String(i).padStart(2, '0') + '.txt', filled(600, i + 1)]);
    const { scan, P } = await prepared(m, lib, [{ kind: 'picked', files: picked(list) }], { filing: { visibility: 'private' } });
    let between = 0, maxBetween = 0;
    const startedIds = new Set();
    const req = lib.requester(1);
    const spyReq = (meth, qs, p, sig) => {
      const pr = req(meth, qs, p, sig);
      if (p && p.action === 'start') pr.then(j => { if (!startedIds.has(j.id)) { startedIds.add(j.id); between++; maxBetween = Math.max(maxBetween, between); } }, () => {});
      if (p && p.action === 'finish') between--;
      return pr;
    };
    const t0 = Date.now();
    const { result, progress } = await runUpload(m, lib, scan, P, { visibility: 'private' }, {}, { request: spyReq });
    ok('40 files: all added', result.added.length === 40 && !result.stopped, result.error);
    ok('at most 3 between start and finish-sent (and more than 1)', maxBetween <= 3 && maxBetween > 1, maxBetween);
    ok('at most 6 of this run unfinished at once (the login never above 8)', lib.maxOpen[1] <= 6, lib.maxOpen);
    ok('the bytes sent never go back and end at the total', progress.every((p, i) => i === 0 || p.bytesSent >= progress[i - 1].bytesSent || p.bytesTotal < progress[i - 1].bytesTotal)
      && progress[progress.length - 1].bytesSent === progress[progress.length - 1].bytesTotal, progress.slice(-2));
    ok('Stop is hidden once only finishes remain ("Reading the last …")', progress.some(p => p.stopHidden && /^Reading the last \d+ files?\u2026 They finish even if you close the page\.$/.test(p.message)), progress.filter(p => p.stopHidden).slice(0, 2));
    ok('"Uploading N of M — path" step lines', progress.some(p => /^Uploading \d+ of 40 \u2014 f\d\d\.txt$/.test(p.message)), progress.map(p => p.message).filter(Boolean).slice(0, 8));
    ok('two listing reads are the page\u2019s; the engine reads none on a clean run', !lib.calls.some(c => c.method === 'GET'));
    const kinds = {};
    lib.calls.forEach(c => { const k = c.payload && c.payload.action ? c.payload.action : c.method; kinds[k] = (kinds[k] || 0) + 1; });
    ok('requests by kind: 40 starts, 120 parts, 40 finishes, 2 have batches (10 + 30)', kinds.start === 40 && kinds.PUT === 120 && kinds.finish === 40 && kinds.have === 2, kinds);
    void t0;
    // 300 files: the checks go 10, then about 50 at a time, also once 100 ahead of the senders.
    const lib5 = new FakeLibrary({ partBytes: 4096 });
    const many = Array.from({ length: 300 }, (x, i) => ['Many/b' + (i % 10) + '/f' + String(i).padStart(3, '0') + '.txt', Buffer.concat([Buffer.from('file ' + i + '\n'), filled(300, i + 1)])]);
    const p5 = await prepared(m, lib5, [{ kind: 'picked', files: picked(many) }], { filing: { visibility: 'private' } });
    const { result: r5 } = await runUpload(m, lib5, p5.scan, p5.P, { visibility: 'private' });
    const haves = lib5.calls.filter(c => c.payload && c.payload.action === 'have');
    ok('300 files: all added, checked in 8 have requests at most (10, then about 50 at a time)', r5.added.length === 300 && haves.length <= 8,
      [r5.added.length, haves.map(c => c.payload.items.length)]);
    // REGRESSION (verify, page 1): 100 or more files in a row skipped by the
    // check (the same blank form copied over and over, entries damaged in a
    // zip) filled the check's window while every sender waited on a file in
    // the unsent batch: "Checking 103 of 113 files…" for good.
    const hangs = async (label, sources, opts, want) => {
      const libH = new FakeLibrary({ partBytes: 64 * 1024 });
      const pH = await prepared(m, libH, sources, { filing: { visibility: 'private' } });
      const ctlH = new AbortController();
      let hung = false;
      const t = setTimeout(() => { hung = true; ctlH.abort(); }, 8000);
      const { result: rH } = await runUpload(m, libH, pH.scan, pH.P, { visibility: 'private' }, Object.assign({ signal: ctlH.signal }, opts));
      clearTimeout(t);
      const hv = libH.calls.filter(c => c.payload && c.payload.action === 'have').length;
      ok(label, !hung && !rH.stopped && rH.added.length === want.added && hv >= 1 && hv <= 2, [hung, rH.stopped, rH.added.length, hv, rH.requests]);
    };
    const blank = filled(2000, 99);
    const copies = [['Box/a.txt', 1000], ['Box/b.txt', 1100], ['Box/c.txt', 1200]];
    for (let i = 1; i <= 101; i++) copies.push(['Box/Blank form ' + String(i).padStart(3, '0') + '.txt', blank]);
    await hangs('3 files, then 101 copies of one blank form in the same folder: the run ends (4 added, the rest "same file"), checked in 1 have request', [{ kind: 'picked', files: picked(copies) }], {}, { added: 4 });
    await hangs('…the same with 2 senders (a touch screen)', [{ kind: 'picked', files: picked(copies) }], { touch: true }, { added: 4 });
    const zipEntries = [{ name: 'Pack/a.txt', data: filled(900, 1) }, { name: 'Pack/b.txt', data: filled(900, 2) }, { name: 'Pack/c.txt', data: filled(900, 3) }];
    for (let i = 0; i < 101; i++) zipEntries.push({ name: 'Pack/d' + String(i).padStart(3, '0') + '.txt', data: filled(900, 10 + i), badCrc: true });
    await hangs('…3 good zip entries, then 101 damaged ones: the run ends (3 added, 101 damaged)', [{ kind: 'zip', file: new File([makeZip(zipEntries)], 'Pack.zip') }], {}, { added: 3 });
    // With 6 left open by "another tab": the login never passes 8.
    const lib2 = new FakeLibrary({ readMs: 25, partBytes: 256 });
    for (let i = 0; i < 6; i++) lib2.docs.push({ id: ++lib2.seq, ownerId: 1, folderId: null, title: 'Other tab ' + i, filename: 'o' + i + '.pdf', sizeBytes: 10, sha256: sha(Buffer.from('o' + i)), status: 'uploading', partCount: 1, parts: new Map(), hasOriginal: true, visibility: 'private', division: null, minLevel: 'basic', minutes: 2 });
    const others = lib2.docs.map(d => d.id);
    const p2 = await prepared(m, lib2, [{ kind: 'picked', files: picked(list.slice(0, 20)) }], { filing: { visibility: 'private' } });
    const { result: r2, progress: g2 } = await runUpload(m, lib2, p2.scan, p2.P, { visibility: 'private' });
    ok('6 left open by another tab: all 20 added, the login never above 8', r2.added.length === 20 && lib2.maxOpen[1] <= 8, [r2.added.length, lib2.maxOpen, r2.error]);
    ok('…the endpoint\u2019s 429 shrank the senders, and the other tab\u2019s rows were never touched',
      lib2.calls.some(c => c.status === 429) && others.every(id => lib2.docs.some(d => d.id === id && d.status === 'uploading'))
      && !lib2.calls.some(c => c.method === 'DELETE'), lib2.calls.filter(c => c.status === 429).length);
    void g2;
    // 8 left open, nothing of this run's: waits, offers only the stale non-plan rows, then stops.
    const lib3 = new FakeLibrary();
    for (let i = 0; i < 8; i++) lib3.docs.push({ id: ++lib3.seq, ownerId: 1, folderId: null, title: 'Left ' + i, filename: 'l' + i + '.pdf', sizeBytes: 10, sha256: sha(Buffer.from('l' + i)),
      status: 'uploading', partCount: 1, parts: new Map(), hasOriginal: true, visibility: 'private', division: null, minLevel: 'basic', minutes: i < 3 ? 45 : 5, kind: i === 0 ? 'plans' : 'pdf' });
    const p3 = await prepared(m, lib3, [{ kind: 'picked', files: picked(list.slice(0, 2)) }], { filing: { visibility: 'private' } });
    const { result: r3, progress: g3 } = await runUpload(m, lib3, p3.scan, p3.P, { visibility: 'private' });
    const offer = g3.map(p => p.offer).find(Boolean);
    ok('8 left open: "Waiting for your other uploads to finish…"', g3.some(p => p.message === 'Waiting for your other uploads to finish\u2026'));
    ok('the offer names only the stale (over 30 minutes), non-plan rows, and the plan set apart', offer && offer.names.length === 2 && /^You have 2 unfinished uploads from earlier \(the oldest 45 minutes ago\)\.$/.test(offer.text) && /^1 plan set is not finished/.test(offer.plans), offer);
    ok('after 2 minutes (here shortened) the run stops with the sentence, nothing deleted', r3.stopped && r3.errorCode === 'open_uploads' && /^You have 8 uploads still unfinished/.test(r3.error) && !lib3.calls.some(c => c.method === 'DELETE'), r3.error);
    // The offer's "Delete them": ifUploading=1, only those rows; the run then goes on.
    const lib4 = new FakeLibrary();
    for (let i = 0; i < 8; i++) lib4.docs.push({ id: ++lib4.seq, ownerId: 1, folderId: null, title: 'Left ' + i, filename: 'l' + i + '.pdf', sizeBytes: 10, sha256: sha(Buffer.from('l' + i)),
      status: 'uploading', partCount: 1, parts: new Map(), hasOriginal: true, visibility: 'private', division: null, minLevel: 'basic', minutes: 60, kind: 'pdf' });
    const stale = lib4.docs.map(d => d.id);
    const p4 = await prepared(m, lib4, [{ kind: 'picked', files: picked(list.slice(0, 2)) }], { filing: { visibility: 'private' } });
    let removed = null;
    const { result: r4 } = await m.upload(p4.scan, { visibility: 'private', folderId: null }, {
      plan: p4.P, onProgress: p => { if (p.offer && p.offer.remove && !removed) removed = p.offer.remove(); },
    }, { request: lib4.requester(1), list: () => lib4.handle(1, 'GET', '').then(x => x.body), window: null }).then(result => ({ result }));
    await removed;
    const dels = lib4.calls.filter(c => c.method === 'DELETE');
    ok('"Delete them" sends DELETE ?ifUploading=1 for the stale rows only, and the run then finishes',
      r4.added.length === 2 && dels.length === 8 && dels.every(c => /ifUploading=1/.test(c.qs) && stale.includes(Number(/id=(\d+)/.exec(c.qs)[1]))), [r4.added.length, dels.length, r4.error]);
  }

  // ── Faults ──
  console.log('\nFaults');
  {
    const F = { visibility: 'private' };
    const files = () => picked([['Site/a.pdf', filled(700, 1)], ['Site/b.pdf', filled(700, 2)], ['Site/c.pdf', filled(700, 3)]]);
    // 503 after the start committed: the same uploadRef, one row.
    let lib = new FakeLibrary({ partBytes: 256 });
    lib.fault(isAction('start'), 'after');
    lib.fault((meth, qs, p) => p.action === 'start' && p.filename === 'b.pdf', 'p503');
    let x = await prepared(m, lib, [{ kind: 'picked', files: files() }], { filing: F });
    let { result } = await runUpload(m, lib, x.scan, x.P, F);
    const starts = lib.calls.filter(c => c.payload && c.payload.action === 'start');
    const firstLost = starts.find(c => c.lostAnswer);
    const again = starts.filter(c => firstLost && c.payload.uploadRef === firstLost.payload.uploadRef);
    ok('a start carried out whose answer was lost is sent again with the same uploadRef, and makes one row',
      result.added.length === 3 && again.length >= 2 && lib.docs.length === 3 && lib.inserts.length === 3, [result.added.length, again.length, lib.docs.length]);
    ok('every start carries its own 32-hex uploadRef', starts.every(c => /^[0-9a-f]{32}$/.test(c.payload.uploadRef)) && new Set(starts.map(c => c.payload.uploadRef)).size === 3, starts.map(c => c.payload.uploadRef));
    // A 502, a 504 and a dropped part: retried.
    lib = new FakeLibrary({ partBytes: 256 });
    lib.fault((meth) => meth === 'PUT', 'p503');
    lib.fault((meth) => meth === 'PUT', 'drop');
    lib.fault(isAction('finish'), 'p429');
    x = await prepared(m, lib, [{ kind: 'picked', files: files() }], { filing: F });
    ({ result } = await runUpload(m, lib, x.scan, x.P, F));
    ok('a 503 and a dropped part, and the platform\u2019s 429 on a finish, are tried again', result.added.length === 3 && !result.stopped, result.error);
    // A dropped finish answer: resent; still added.
    lib = new FakeLibrary({ partBytes: 256 });
    lib.fault(isAction('finish'), 'after');
    x = await prepared(m, lib, [{ kind: 'picked', files: files() }], { filing: F });
    ({ result } = await runUpload(m, lib, x.scan, x.P, F));
    ok('a finish whose answer was lost is sent again, and the file is added once', result.added.length === 3 && lib.docs.filter(d => d.status === 'ready').length === 3, result);
    // A file changed after the check: never started, listed.
    lib = new FakeLibrary({ partBytes: 256 });
    let reads = 0;
    const shifty = { name: 'shifty.pdf', size: 300, webkitRelativePath: 'Site/shifty.pdf', arrayBuffer: () => Promise.resolve(filled(300, reads++ ? 77 : 76).buffer) };
    x = await prepared(m, lib, [{ kind: 'picked', files: [shifty].concat(files().slice(0, 1)) }], { filing: F });
    ({ result } = await runUpload(m, lib, x.scan, x.P, F));
    ok('a file changed between the check and its send is listed and never started',
      result.skipped.some(x2 => x2.name === 'shifty.pdf' && x2.reason === 'changed') && !lib.calls.some(c => c.payload && c.payload.filename === 'shifty.pdf' && c.payload.action === 'start') && result.added.length === 1, result.skipped);
    // 413/415 skip; an unknown 400 stops.
    lib = new FakeLibrary({ partBytes: 256 });
    lib.fault((meth, qs, p) => p.action === 'start' && p.filename === 'a.pdf', { status: 415, error: 'The library takes PDF, Word (.docx), …' });
    x = await prepared(m, lib, [{ kind: 'picked', files: files() }], { filing: F });
    ({ result } = await runUpload(m, lib, x.scan, x.P, F));
    ok('a 415 on one start skips that file; the rest go', result.added.length === 2 && result.skipped.some(s => s.name === 'a.pdf' && s.reason === 'refused'), result);
    lib = new FakeLibrary({ partBytes: 256 });
    lib.fault((meth, qs, p) => p.action === 'start' && p.filename === 'a.pdf', { status: 400, error: 'Something new the page does not know.' });
    x = await prepared(m, lib, [{ kind: 'picked', files: files() }], { filing: F });
    ({ result } = await runUpload(m, lib, x.scan, x.P, F));
    ok('an unknown 400 on a start stops the run, in the endpoint\u2019s words, and nothing is left unfinished',
      result.stopped && result.error === 'Something new the page does not know.' && !lib.docs.some(d => d.status === 'uploading'), [result.error, lib.docs.map(d => d.status)]);
    // 3 in a row.
    lib = new FakeLibrary({ partBytes: 256 });
    lib.fault(isAction('start'), 'drop', 100);
    x = await prepared(m, lib, [{ kind: 'picked', files: picked([['S/1.pdf', 10], ['S/2.pdf', 11], ['S/3.pdf', 12], ['S/4.pdf', 13], ['S/5.pdf', 14]]) }], { filing: F });
    ({ result } = await runUpload(m, lib, x.scan, x.P, F));
    ok('3 files in a row out of tries stop the run: "The library could not be reached for 3 files in a row."',
      result.stopped && /^The library could not be reached for 3 files in a row\./.test(result.error) && result.failed.length >= 3, result.error);
    // have 400 / 404: stop before any start.
    for (const status of [400, 404]) {
      lib = new FakeLibrary();
      lib.fault(isAction('have'), { status, error: 'Unknown action.' }, 5);
      x = await prepared(m, lib, [{ kind: 'picked', files: files() }], { filing: F });
      ({ result } = await runUpload(m, lib, x.scan, x.P, F));
      ok('have answering ' + status + ': the run stops before any start, with the sentence',
        result.stopped && result.error === 'The library can\u2019t check which files are already there just now, so nothing was sent. Try again later.' && !lib.calls.some(c => c.payload && c.payload.action === 'start'), result.error);
    }
  }

  // ── Rights and codes ──
  console.log('\nRights, codes and taking back');
  {
    const F = { visibility: 'division', division: 'paving', minLevel: 'basic' };
    const mk = () => {
      const lib = new FakeLibrary({ partBytes: 256, readMs: 5 });
      lib.folders.push({ id: 21, parentId: null, name: 'Specs', visibility: 'division', division: 'paving', minLevel: 'basic', ownerId: 1 });
      return lib;
    };
    const tree = () => {
      const l = [];
      for (let i = 0; i < 12; i++) l.push(['Maple Ridge Fields/Field ' + (i % 3 + 1) + '/f' + i + '.pdf', filled(600, i + 3)]);
      return picked(l);
    };
    // The destination deleted mid-run → no_folder: stop, take back, 0 uploading rows.
    let lib = mk();
    let x = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
    let finishes = 0;
    const base = lib.handle.bind(lib);
    lib.handle = async (l, meth, qs, p) => {
      if (p && p.action === 'finish' && ++finishes === 4) {
        // Somebody clears out Specs (an admin's clear-out: everything in it, unfinished uploads too).
        const ids = new Set(lib.folders.map(f => f.id));
        lib.docs = lib.docs.filter(d => !ids.has(d.folderId));
        lib.folders = [];
      }
      return base(l, meth, qs, p);
    };
    let { result } = await runUpload(m, lib, x.scan, x.P, F);
    ok('the destination deleted mid-run: the run stops in a sentence naming the folder', result.stopped && result.errorCode === 'no_folder'
      && /^\u201c(Specs|Field \d|Maple Ridge Fields)\u201d is no longer in your library \(deleted, or no longer shared with you\), so the rest was not uploaded\.$/.test(result.error), result.error);
    ok('…and 0 rows are left uploading', !lib.docs.some(d => d.status === 'uploading'), lib.docs.filter(d => d.status === 'uploading').map(d => d.id));
    // The destination narrowed → not_within stops; each accepted start was within the folder at that moment.
    lib = mk();
    x = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
    finishes = 0;
    const base2 = lib.handle.bind(lib);
    lib.handle = async (l, meth, qs, p) => {
      if (p && p.action === 'finish' && ++finishes === 3) lib.folders.forEach(f => { f.minLevel = 'full'; });
      return base2(l, meth, qs, p);
    };
    ({ result } = await runUpload(m, lib, x.scan, x.P, F));
    ok('the destination narrowed mid-run: not_within stops the run in the endpoint\u2019s words', result.stopped && result.errorCode === 'not_within', [result.errorCode, result.error]);
    ok('…every row the fake accepted was within its folder when it was accepted; none left uploading', lib.docs.every(d => d.folderId == null || d.status !== 'uploading') , lib.docs.map(d => d.status));
    // changed: one re-read and one retry.
    lib = mk();
    lib.changedOnce = 1;
    x = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
    let lists = 0;
    ({ result } = await runUpload(m, lib, x.scan, x.P, F, {}, { list: () => { lists++; return lib.handle(1, 'GET', '').then(r => r.body); } }));
    ok('409 changed on a start: the listing read once more and the start tried once more; all added', result.added.length === 12 && lists === 1 && lib.changedOnce === 0, [result.added.length, lists]);
    lib = mk();
    lib.fault((meth, qs, p) => p.action === 'start' && p.filename === 'f0.pdf', { status: 409, error: 'Somebody changed this just now. Reload and try again.', code: 'changed' }, 2);
    x = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
    ({ result } = await runUpload(m, lib, x.scan, x.P, F));
    ok('a second 409 changed stops the run in its words', result.stopped && result.errorCode === 'changed' && result.error === 'Somebody changed this just now. Reload and try again.', [result.errorCode, result.error]);
    // too_deep, filing, too_many_folders stop with their words.
    for (const [code, status, text] of [['too_deep', 400, 'Folders go at most 8 levels deep.'], ['filing', 403, 'You can no longer file at this level here.'],
      ['too_many_folders', 409, 'This company has 5,000 folders, the most the library holds.']]) {
      lib = mk();
      lib.fault(isAction('folder_create'), { status, error: code === 'filing' ? 'A document can only be filed to a division you hold.' : text, code });
      x = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
      ({ result } = await runUpload(m, lib, x.scan, x.P, F));
      ok('folder_create refused with ' + code + ': the run stops, "' + text + '"', result.stopped && result.errorCode === code && result.error === text && result.added.length === 0, [result.errorCode, result.error]);
    }
    // ref_conflict stops.
    lib = mk();
    lib.fault(isAction('start'), { status: 409, error: 'This upload was already started differently. Start it again.', code: 'ref_conflict' });
    x = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
    ({ result } = await runUpload(m, lib, x.scan, x.P, F));
    ok('ref_conflict stops the run in its words', result.stopped && result.errorCode === 'ref_conflict', result.error);
    // A lost folder_create answer: adopted, 0 extra folders, never deleted by the clean-up.
    lib = mk();
    lib.fault((meth, qs, p) => p.action === 'folder_create' && p.name === 'Maple Ridge Fields', 'after');
    x = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
    ({ result } = await runUpload(m, lib, x.scan, x.P, F));
    const roots = lib.folders.filter(f => f.name === 'Maple Ridge Fields');
    ok('a folder_create whose answer was lost: the listing read, the folder adopted, none made twice', roots.length === 1 && result.added.length === 12
      && lib.calls.filter(c => c.payload && c.payload.action === 'folder_create' && c.payload.name === 'Maple Ridge Fields').length === 1, [roots.length, result.added.length]);
    ok('the folders are made parents first, each with the run\u2019s filing', lib.folders.filter(f => f.id !== 21).every(f => f.visibility === 'division' && f.division === 'paving' && f.minLevel === 'basic')
      && lib.calls.filter(c => c.payload && c.payload.action === 'folder_create').findIndex(c => c.payload.name === 'Maple Ridge Fields') === 0);
    // REGRESSION (verify, page 2): a folder_create whose connection dropped
    // after the server made the folder is sent again by the browser itself
    // (Chromium on a reused keep-alive connection), unseen by the page: a
    // second, empty folder of the same name, which the next run then filled.
    lib = mk();
    lib.fault((meth, qs, p) => p.action === 'folder_create' && p.name === 'Maple Ridge Fields', 'twice');
    x = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
    ({ result } = await runUpload(m, lib, x.scan, x.P, F));
    const creates = lib.calls.filter(c => c.payload && c.payload.action === 'folder_create');
    ok('a folder_create the browser sent twice by itself: one folder (its createRef gives the same one back), all 12 added in it',
      lib.folders.filter(f => f.name === 'Maple Ridge Fields').length === 1 && result.added.length === 12 && creates.some(c => c.resentByBrowser)
        && lib.docs.filter(d => d.status !== 'uploading').every(d => lib.folders.some(f => f.id === d.folderId)), [lib.folders.filter(f => f.name === 'Maple Ridge Fields').length, result.added.length]);
    ok('…every folder_create carries a createRef of 32 lowercase hex, a different one for each folder',
      creates.every(c => /^[0-9a-f]{32}$/.test(c.payload.createRef)) && new Set(creates.filter(c => !c.resentByBrowser).map(c => c.payload.createRef)).size === creates.filter(c => !c.resentByBrowser).length, creates.map(c => c.payload.createRef));
    // …and the same one on every try of one folder (dropped twice before it got through).
    lib = mk();
    lib.fault((meth, qs, p) => p.action === 'folder_create' && p.name === 'Maple Ridge Fields', 'drop', 2);
    x = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
    ({ result } = await runUpload(m, lib, x.scan, x.P, F));
    const tries = lib.calls.filter(c => c.payload && c.payload.action === 'folder_create' && c.payload.name === 'Maple Ridge Fields');
    ok('a folder_create dropped twice: tried 3 times with the same createRef, one folder', tries.length === 3 && new Set(tries.map(c => c.payload.createRef)).size === 1 && /^[0-9a-f]{32}$/.test(tries[0].payload.createRef)
      && lib.folders.filter(f => f.name === 'Maple Ridge Fields').length === 1 && result.added.length === 12, [tries.length, tries.map(c => c.payload.createRef)]);
    // A lost answer, then the listing can't be read once (a server without
    // createRef, so only the page stands between it and a second folder):
    // the listing is read again until it can be, never passed over.
    lib = mk();
    lib.noCreateRef = true;
    lib.fault((meth, qs, p) => p.action === 'folder_create' && p.name === 'Maple Ridge Fields', 'after');
    x = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
    let listFails = 1, listCalls = 0;
    const listOnce = () => { listCalls++; return listFails-- > 0 ? Promise.reject(Object.assign(new Error('The library could not be reached just now. Please try again.'), { status: 503 })) : lib.handle(1, 'GET', '').then(r => r.body); };
    ({ result } = await runUpload(m, lib, x.scan, x.P, F, {}, { list: listOnce }));
    ok('a lost folder_create answer, then the listing unreadable once: read again, the folder adopted, never made twice',
      lib.folders.filter(f => f.name === 'Maple Ridge Fields').length === 1 && result.added.length === 12 && listCalls === 2
        && lib.calls.filter(c => c.payload && c.payload.action === 'folder_create' && c.payload.name === 'Maple Ridge Fields').length === 1,
      [lib.folders.filter(f => f.name === 'Maple Ridge Fields').length, result.added.length, listCalls]);
    // …and a listing that never comes back: the run stops, nothing made twice, nothing started.
    lib = mk();
    lib.noCreateRef = true;
    lib.fault((meth, qs, p) => p.action === 'folder_create' && p.name === 'Maple Ridge Fields', 'after');
    x = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
    ({ result } = await runUpload(m, lib, x.scan, x.P, F, {}, { list: () => Promise.reject(Object.assign(new Error('The library could not be reached just now. Please try again.'), { status: 503 })) }));
    ok('…the listing never readable: the run stops in words, no second folder, no file started',
      result.stopped && !result.userStop && typeof result.error === 'string' && result.error.length > 0 && lib.folders.filter(f => f.name === 'Maple Ridge Fields').length === 1
        && !lib.calls.some(c => c.payload && c.payload.action === 'start') && lib.calls.filter(c => c.payload && c.payload.action === 'folder_create').length === 1,
      [result.stopped, result.error, lib.folders.filter(f => f.name === 'Maple Ridge Fields').length]);
    // Stop midway: take back only this run's rows, before the folders go; finishes kept; the rest on a re-run.
    lib = mk();
    for (let i = 0; i < 3; i++) lib.docs.push({ id: ++lib.seq, ownerId: 1, folderId: null, title: 'Other ' + i, filename: 'o' + i + '.pdf', sizeBytes: 10, sha256: sha(Buffer.from('x' + i)), status: 'uploading', partCount: 1, parts: new Map(), hasOriginal: true, visibility: 'private', division: null, minLevel: 'basic' });
    const othersIds = lib.docs.filter(d => d.status === 'uploading').map(d => d.id);
    x = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
    const ctl = new AbortController();
    let fin = 0;
    const order = [];
    const req = lib.requester(1);
    const spy = (meth, qs, p, sig) => {
      if (p && p.action === 'finish' && ++fin === 5) setTimeout(() => ctl.abort(), 0);
      if (meth === 'DELETE') order.push('delete');
      if (p && p.action === 'folder_delete') order.push('folder_delete');
      return req(meth, qs, p, sig);
    };
    ({ result } = await runUpload(m, lib, x.scan, x.P, F, { signal: ctl.signal }, { request: spy }));
    const dels = lib.calls.filter(c => c.method === 'DELETE');
    ok('Stop: "Stopped." and "Added K of 12 files to \u201cMaple Ridge Fields\u201d."', result.userStop && m.summary(result, {}).some(l => l.text === 'Added ' + result.added.length + ' of 12 files to \u201cMaple Ridge Fields\u201d.') && m.summary(result, {})[0].text === 'Stopped.', m.summary(result, {}).slice(0, 2));
    ok('Stop never sends a DELETE for an id its own starts did not return, and each has ifUploading=1',
      dels.every(c => /ifUploading=1/.test(c.qs) && !othersIds.includes(Number(/id=(\d+)/.exec(c.qs)[1]))) && othersIds.every(id => lib.docs.some(d => d.id === id)), dels.map(c => c.qs));
    ok('…no row of this run is left uploading; the finishes sent are kept', !lib.docs.some(d => d.status === 'uploading' && !othersIds.includes(d.id))
      && lib.docs.filter(d => !othersIds.includes(d.id) && (d.status === 'ready' || d.status === 'processing')).length >= 5, lib.docs.map(d => d.status));
    ok('…take-back (the DELETEs) before the empty folders go', order.lastIndexOf('delete') < order.indexOf('folder_delete') || !order.includes('folder_delete') || !order.includes('delete'), order);
    ok('…the summary ends with "Upload the same folder into \u201cSpecs\u201d again with the same Who can read it choice to send the rest."',
      m.summary(result, {}).slice(-1)[0].text === 'Upload the same folder into \u201cSpecs\u201d again with the same Who can read it choice to send the rest.');
    const firstAdded = result.added.length;
    lib.calls = [];
    const again = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
    const { result: r2 } = await runUpload(m, lib, again.scan, again.P, F);
    const sentAgain = lib.calls.filter(c => c.payload && c.payload.action === 'start').length;
    ok('the same folder again sends exactly the rest', r2.added.length === 12 - firstAdded && sentAgain === 12 - firstAdded && r2.already.length === firstAdded, [firstAdded, r2.added.length, sentAgain]);
    lib.calls = [];
    const third = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
    const { result: r3 } = await runUpload(m, lib, third.scan, third.P, F);
    ok('and once more: 0 sent, no new folder', r3.added.length === 0 && !lib.calls.some(c => c.payload && (c.payload.action === 'start' || c.payload.action === 'folder_create'))
      && m.summary(r3, {})[0].text === '12 were already in these folders, so they were not added again.', m.summary(r3, {}).map(l => l.text));
    // Failed take-backs: "were left".
    lib = mk();
    x = await prepared(m, lib, [{ kind: 'picked', files: tree() }], { filing: F, destId: 21 });
    const ctl2 = new AbortController();
    let puts = 0;
    lib.fault(meth => meth === 'DELETE', { status: 503, error: 'The library could not be reached just now.' }, 50);
    const req2 = lib.requester(1);
    ({ result } = await runUpload(m, lib, x.scan, x.P, F, { signal: ctl2.signal }, { request: (meth, qs, p, sig) => { if (meth === 'PUT' && ++puts === 4) ctl2.abort(); return req2(meth, qs, p, sig); } }));
    const left = m.summary(result, {}).find(l => l.id === 'left');
    ok('take-backs that fail are counted: "N unfinished uploads were left…"', result.left > 0 && left && /unfinished uploads? (was|were) left/.test(left.text), [result.left, left]);
    // REGRESSION (verify, page 5): in a run that was not stopped, a row whose
    // parts ran out of tries and whose take-back failed once was left
    // 'uploading' (holding one of the 8 for a day), and the summary said nothing.
    for (const [label, fails, wantLeft] of [['its take-back failing once: tried again at the end of the run, none left', 1, 0],
      ['its take-back failing every time: counted, "1 unfinished upload was left…"', 50, 1]]) {
      const libL = new FakeLibrary({ partBytes: 64 * 1024 });
      const listL = [['Box/a.txt', 1000], ['Box/b.txt', 1100], ['Box/c.txt', 1200], ['Box/d.txt', 1300]];
      const pL = await prepared(m, libL, [{ kind: 'picked', files: picked(listL) }], { filing: { visibility: 'private' } });
      let aId = null;
      libL.fault((meth, qs) => meth === 'PUT' && (aId == null ? (aId = Number(/id=(\d+)/.exec(qs)[1])) : Number(/id=(\d+)/.exec(qs)[1]) === aId), 'drop', 6);
      libL.fault(meth => meth === 'DELETE', 'p503', fails);
      const { result: rL } = await runUpload(m, libL, pL.scan, pL.P, { visibility: 'private' });
      const stillOpen = libL.docs.filter(d => d.status === 'uploading').length;
      const leftLine = m.summary(rL, {}).find(l => l.id === 'left');
      ok('a run not stopped, one file\'s parts out of tries and ' + label, !rL.stopped && rL.added.length === 3 && rL.failed.length === 1 && stillOpen === wantLeft
        && rL.left === wantLeft && Boolean(leftLine) === (wantLeft > 0), [rL.stopped, rL.added.length, rL.failed.length, stillOpen, rL.left, leftLine && leftLine.text]);
    }
  }

  // ── Leaving the page ──
  console.log('\nLeaving the page');
  {
    const F = { visibility: 'private' };
    const mkWin = () => { const t = new EventTarget(); return t; };
    // pagehide (not persisted): keepalive DELETEs for this run's unfinished rows.
    let lib = new FakeLibrary({ partBytes: 256, delay: () => 3 });
    let x = await prepared(m, lib, [{ kind: 'picked', files: picked([['S/a.pdf', filled(900, 1)], ['S/b.pdf', filled(900, 2)], ['S/c.pdf', filled(900, 3)]]) }], { filing: F });
    let win = mkWin();
    const kept = [];
    let puts = 0;
    const req = lib.requester(1);
    let blocked = null;
    const run = runUpload(m, lib, x.scan, x.P, F, {}, {
      window: win, keepDelete: id => kept.push(id),
      request: (meth, qs, p, sig) => {
        if (meth === 'PUT' && ++puts === 2) {
          const ev = new Event('beforeunload', { cancelable: true });
          win.dispatchEvent(ev);
          blocked = ev.defaultPrevented;
          const ph = new Event('pagehide');
          ph.persisted = false;
          win.dispatchEvent(ph);
        }
        return req(meth, qs, p, sig);
      },
    });
    await run;
    ok('beforeunload asks while files are being sent', blocked === true);
    ok('pagehide: a keepalive DELETE for each row of this run whose finish was not sent', kept.length >= 1 && kept.every(id => lib.inserts.includes(id)), kept);
    // persisted pagehide then pageshow: stopped, taken back on pageshow, "interrupted".
    lib = new FakeLibrary({ partBytes: 256 });
    x = await prepared(m, lib, [{ kind: 'picked', files: picked([['S/a.pdf', filled(900, 1)], ['S/b.pdf', filled(900, 2)]]) }], { filing: F });
    win = mkWin();
    const kept2 = [];
    puts = 0;
    const req2 = lib.requester(1);
    let shown = false;
    const p2 = runUpload(m, lib, x.scan, x.P, F, {}, {
      window: win, keepDelete: id => kept2.push(id),
      request: (meth, qs, p, sig) => {
        if (meth === 'PUT' && ++puts === 1) {
          const ph = new Event('pagehide'); ph.persisted = true; win.dispatchEvent(ph);
          setTimeout(() => { shown = true; const ps = new Event('pageshow'); ps.persisted = true; win.dispatchEvent(ps); }, 60);
        }
        return req(meth, qs, p, sig);
      },
    });
    const { result: r2 } = await p2;
    ok('a pagehide into the back-forward cache sends no keepalive DELETE, stops, and takes back on pageshow',
      kept2.length === 0 && shown && r2.interrupted && !lib.docs.some(d => d.status === 'uploading')
      && m.summary(r2, {})[0].text === 'The upload was interrupted when you left the page.', [kept2, r2.interrupted, lib.docs.map(d => d.status)]);
  }

  // ── The summary ──
  console.log('\nThe summary');
  {
    const R = (o) => Object.assign({ stopped: false, userStop: false, interrupted: false, error: null, dest: { id: 21, name: 'Specs' }, roots: ['Maple Ridge Fields'],
      total: 0, added: [], already: [], stillReading: [], refused: [], elsewhere: [], skipped: [], failed: [], junk: 0, notes: [], foldersMade: 0, left: 0 }, o);
    const doc = (o) => Object.assign({ id: 1, status: 'ready' }, o);
    const add = (n, o) => Array.from({ length: n }, (x, i) => ({ name: 'f' + i + '.pdf', label: 'f' + i + '.pdf', doc: doc(Object.assign({ id: i + 1 }, o)) }));
    let L = m.summary(R({ total: 187, added: add(187), foldersMade: 6 }), {});
    ok('"Added 187 files from \u201cMaple Ridge Fields\u201d to \u201cSpecs\u201d (6 new folders)."', L[0].text === 'Added 187 files from \u201cMaple Ridge Fields\u201d to \u201cSpecs\u201d (6 new folders).', L[0].text);
    L = m.summary(R({ dest: { id: null, name: null }, total: 1, added: add(1), foldersMade: 1 }), {});
    ok('"Added 1 file from \u201cMaple Ridge Fields\u201d to the library (1 new folder)."', L[0].text === 'Added 1 file from \u201cMaple Ridge Fields\u201d to the library (1 new folder).', L[0].text);
    L = m.summary(R({ total: 4, stillReading: add(1), added: add(4) }), {});
    ok('"1 is still being read. If it still says so tomorrow, delete it and upload it again."', L.some(l => l.text === '1 is still being read. If it still says so tomorrow, delete it and upload it again.'), L.map(l => l.text));
    L = m.summary(R({ total: 4, added: add(4, { status: 'no_text', errorCode: 'busy', error: 'The scan reader was busy.', canReread: false }) }), {});
    ok('busy without canReread: "Upload them again later, or ask someone who manages them."', L.some(l => l.text === 'The scan reader was busy for 4 files. Upload them again later, or ask someone who manages them.' && !l.action), L.map(l => l.text));
    L = m.summary(R({ total: 3, added: add(3, { status: 'no_text', errorCode: 'too_big_to_read', contentType: 'application/pdf', pages: 14, error: 'Only 10 pages are read.' }) }), {});
    ok('"3 scanned PDFs have more than 10 pages, so their text was not read. If they are plans, add them as a plan set…"',
      L.some(l => l.text === '3 scanned PDFs have more than 10 pages, so their text was not read. If they are plans, add them as a plan set to have every sheet read.'), L.map(l => l.text));
    L = m.summary(R({ total: 2, added: add(2, { status: 'no_text', errorCode: 'too_big_to_read', contentType: 'image/jpeg' }) }), {});
    ok('"2 pictures are too large to read. Save smaller copies and upload those." (no Read again offered for them; the old limits are gone from the line)',
      L.some(l => l.id === 'bigpictures' && l.text === '2 pictures are too large to read. Save smaller copies and upload those.' && !l.action)
        && !L.some(l => /3\.75 MB|8,000 pixels/.test(l.text)), L.map(l => l.text));
    L = m.summary(R({ total: 1, added: add(1, { status: 'no_text', errorCode: 'too_big_to_read', contentType: 'image/png' }) }), {});
    ok('"1 picture is too large to read. Save a smaller copy and upload that."', L.some(l => l.id === 'bigpictures' && l.text === '1 picture is too large to read. Save a smaller copy and upload that.' && !l.action), L.map(l => l.text));
    // Offered Read again by the library (canReread): smaller copies may read them.
    const pics = add(3, { status: 'no_text', errorCode: 'too_big_to_read', contentType: 'image/png', kind: 'image' });
    pics[0].doc.canReread = true; pics[2].doc.canReread = true;
    L = m.summary(R({ total: 3, added: pics }), {});
    const again = L.find(l => l.id === 'bigpictures-reread'), past = L.find(l => l.id === 'bigpictures');
    ok('pictures the library offers Read again for: "2 pictures could not be read as uploaded. Use Read again to read them from smaller copies." with Read again on those two only',
      again && again.text === '2 pictures could not be read as uploaded. Use Read again to read them from smaller copies.' && again.action === 'reread'
        && JSON.stringify(again.ids) === JSON.stringify([1, 3]) && JSON.stringify(again.names) === JSON.stringify(['f0.pdf', 'f2.pdf']), again);
    ok('…and the one not offered under its own line: "1 picture is too large to read. Save a smaller copy and upload that.", no action',
      past && past.text === '1 picture is too large to read. Save a smaller copy and upload that.' && !past.action && JSON.stringify(past.names) === JSON.stringify(['f1.pdf']), past);
    L = m.summary(R({ total: 1, added: add(1, { status: 'no_text', errorCode: 'too_big_to_read', contentType: 'image/jpeg', canReread: true }) }), {});
    ok('"1 picture could not be read as uploaded. Use Read again to read it from smaller copies."',
      L.some(l => l.id === 'bigpictures-reread' && l.text === '1 picture could not be read as uploaded. Use Read again to read it from smaller copies.' && l.action === 'reread' && l.ids[0] === 1)
        && !L.some(l => l.id === 'bigpictures'), L.map(l => l.text));
    // The fake library's offer is the server's rule (sides within the copies' limits, or none named).
    const FL = new FakeLibrary();
    const P = (error, o) => FL.meta(Object.assign({ id: 1, ownerId: 1, status: 'no_text', hasOriginal: true, kind: 'image', errorCode: 'too_big_to_read', error }, o), FL.login(1)).canReread;
    ok('(the fake library offers it as the server does: no sides named, 1,500 x 12,000: yes; 20,000 x 20,000, or 12,000 x 9,000 at 20 MB: no; another\u2019s, or no original: no)',
      P('This picture is 5.2 MB, too large to read.') === true && P('This picture is 1500 \u00d7 12000 pixels; the reader takes at most 8000 on a side.') === true
        && P('This picture is 20000 \u00d7 20000 pixels; the reader takes at most 8000 on a side.') === false && P('This picture is 20.0 MB (12000 \u00d7 9000 pixels), too large to read.') === false
        && P('This picture is 5.2 MB, too large to read.', { ownerId: 2 }) === false && P('This picture is 5.2 MB, too large to read.', { hasOriginal: false }) === false
        && P('This scan has 14 pages.', { kind: 'pdf' }) === false);
    L = m.summary(R({ total: 7, added: add(7, { drawing: true }) }), {});
    ok('"7 look like drawings: add them as a plan set to have every sheet read."', L.some(l => l.text === '7 look like drawings: add them as a plan set to have every sheet read.'));
    L = m.summary(R({ total: 2, added: add(1), skipped: [{ path: ['Maple Ridge Fields'], name: 'Survey.dwg', reason: 'type' }, { path: ['Maple Ridge Fields'], name: 'Aerial.pdf', reason: 'size', size: 31.4 * MB }], junk: 14, junkExample: '.DS_Store' }), {});
    const sk = L.find(l => l.id === 'skipped');
    ok('"Skipped 2:" grouped, sizes in MB, the library\u2019s own list of what it takes',
      sk && sk.text === 'Skipped 2:' && sk.groups[0].text === 'Not a type the library takes (1)' && /^The library takes PDF/.test(sk.groups[0].tail) && sk.groups[1].names[0] === 'Aerial.pdf (31.4 MB)', sk);
    ok('"Left out 14 system files such as .DS_Store."', L.some(l => l.text === 'Left out 14 system files such as .DS_Store.'));
    L = m.summary(R({ total: 1, left: 1, stopped: true, userStop: true }), {});
    ok('"1 unfinished upload was left. It clears after a day, or delete the one marked \u201cUpload not finished\u201d."',
      L.some(l => l.text === '1 unfinished upload was left. It clears after a day, or delete the one marked \u201cUpload not finished\u201d.'), L.map(l => l.text));
    L = m.summary(R({ stopped: true, error: 'Folders go at most 8 levels deep.', total: 10, added: add(3) }), {});
    ok('a run stopped by the library: "The upload stopped: <its sentence>" then "Added 3 of 10 files…"', L[0].text === 'The upload stopped: Folders go at most 8 levels deep.' && L[1].text === 'Added 3 of 10 files to \u201cMaple Ridge Fields\u201d.', L.map(l => l.text));
    const all = m.summary(R({ total: 50, added: add(50, { status: 'no_text', errorCode: 'unreadable', error: 'This file could not be read.' }), already: add(41).map(a => Object.assign(a, { how: 'present', copy: a.doc })) }), {});
    ok('lists keep every name (the page folds those over 10 under "Show all")', all.find(l => l.id === 'already').names.length === 41);
    ok('no amount of money in any line', !all.some(l => MONEY.test(l.text)));
    const sw = m._test.sizeWords;
    ok('sizes read as people write them: 300 B, 1.1 KB, 16 KB, 4.5 MB, 31 MB, 1.0 GB',
      sw(300) === '300 B' && sw(1100) === '1.1 KB' && sw(16000) === '16 KB' && sw(4.5 * MB) === '4.5 MB' && sw(31.4 * MB) === '31 MB' && sw(1024 * MB) === '1.0 GB',
      [sw(300), sw(1100), sw(16000), sw(4.5 * MB), sw(31.4 * MB), sw(1024 * MB)]);
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
