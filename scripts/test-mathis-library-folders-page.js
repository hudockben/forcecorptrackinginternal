#!/usr/bin/env node
'use strict';
/**
 * Library folders on the Mathis page (mathis.html's Library drawer, driving
 * window.Mathis.library from mathis.js, widget m6), in a real browser.
 *
 * Run: node scripts/test-mathis-library-folders-page.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *      SHOTS=<folder> also saves preview pictures there (stand-in data).
 *
 * The owner's words (2026-12-16): "it would be great in the library is a user
 * can create a folder structure for themselves or others in the company can
 * access like the individual files has". Asked how a shared folder's access
 * works, the owner chose "Follows the folder": a folder's who-can-read applies
 * to everything inside it; nothing inside can be more open than its folder;
 * narrowing a folder narrows its contents.
 *
 * What it holds the drawer to:
 *   - one folder at a time: a breadcrumb (Library › Quotes › 2026) inside a
 *     folder, its subfolders first (icon, name, who can read it), then its
 *     files; a folder opens on a click, the breadcrumb goes back;
 *   - "New folder" beside "Upload a file…", made in the folder open, filed
 *     with the same who-can-read choice, which starts as the folder's own
 *     (Only me at the top) and never offers anything more open than it;
 *   - an upload goes into the folder open (folderId sent), filed as the
 *     folder by default; at the top no folderId is sent at all;
 *   - per file "Move…" (the folders it can go to, and "Library (top)"), and a
 *     plain warning where the move limits who can see it; the endpoint's
 *     refusal (moving out) in its own words;
 *   - per folder that can be managed: Rename, Who can read (narrowing warns
 *     "Everything in this folder will be visible only to …"), Move (never
 *     into itself or below it, never past the deepest level), Delete (a
 *     folder that is not empty is refused in the endpoint's sentence, and
 *     nothing about what is in it is shown);
 *   - folder and file names are text, never markup, everywhere they appear;
 *   - the keyboard reaches and works all of it, with a visible focus;
 *     Escape closes a form before the drawer;
 *   - at 390 px and 1280 px nothing runs past the drawer;
 *   - both directions of an old copy: an older server (no folders) leaves
 *     the drawer exactly as before; an older cached widget (m5, no folder
 *     calls) under this page shows no folder controls and never uploads into
 *     a folder, yet each file's who-can-read and Re-file still follow its
 *     folder; the paperclip's private top-level upload is unchanged;
 *   - a document picked on the neuron map's Documents card opens the drawer
 *     on the folder that holds it (as the endpoint now has it), focused;
 *   - the focus is never dropped to the page: a row deleted or moved away
 *     hands it to the row beside it, a form closed hands it to its button;
 *   - lines name a folder as the endpoint saved it; an upload into a folder
 *     that has gone says the file was not uploaded; a listing cut off at its
 *     cap never calls a folder empty;
 *   - the drawer on the white page (2026-12-16): white, its links, focus
 *     rings and save buttons in the app's green at AA contrast, Delete red,
 *     warnings amber, nothing left in the old indigo or blue;
 *   - a company admin's clear-out (the owner, 2026-12-16: "let company admins
 *     clear them out after a confirm"): when Delete is refused because the
 *     folder is not empty, a company admin (and only one, under a widget
 *     that has the calls, m7) gets "Clear out…"; it counts what is inside
 *     (folder_clear_check) and asks "Delete “…” and everything in it — N
 *     files and M folders, H of them you can't see. This can't be undone."
 *     with a red Clear out and Cancel, never a name of what is inside; the
 *     clear sends the counts checked (hidden too) and the check's token
 *     (folder_clear) and lands on the folder that held it; a 409 (changed
 *     since the check, one file swapped for another or made private
 *     included) asks for a new check;
 *     the keyboard reaches all of it and the focus is never dropped.
 *
 * Harness: a stub server serving the repository's own page, widget and map,
 * answering /api/ai/mathis-library per the folders contract with invented
 * folders and files (nothing here is DataWatch data). The test runs against
 * whatever files sit beside it: copied into a worktree of an older commit, it
 * runs against that commit's page and widget.
 */
const path = require('path');
const http = require('http');
const fs   = require('fs');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, f));

// ── The older widget: m5, as committed at 58e6b3c (no folder calls) ─────────
// A shallow clone may not have that commit; the older widget is then made
// from today's by taking its folder calls away.
function gitShow(spec) {
  try { return execFileSync('git', ['show', spec], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return null; }
}
function olderWidget() {
  const real = gitShow('58e6b3c:mathis.js');
  if (real && /library: \{/.test(real) && !/folderCreate/.test(real)) return { src: real, real: true };
  const cur = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  return {
    src: cur.replace(/\b(move|folderCreate|folderUpdate|folderDelete): function/g, (m, k) => '_no_' + k + ': function')
      .replace(/\n[^\n]*opts\.folderId[^\n]*/, ''),
    real: false,
  };
}

// ── Stand-in library ────────────────────────────────────────────────────────
const HOSTILE = '<img src=x onerror="window.__pwned=1">Sample <b>bold</b> folder';
const HOSTILE_DOC = '<img src=x onerror="window.__pwned=2">Sample <i>doc</i>.pdf';
const LONG = 'Sample-' + 'x'.repeat(113);       // 120 characters, no space to break at
const DIVNAME = { paving: 'Paving', turf: 'Turf Management' };
const RANKS = { sales: 1, basic: 2, full: 3 };
const LVL = { sales: 'everyone there, sales included', basic: 'level 1 and up', full: 'level 3 and admins only' };
const TARGETS = [
  { visibility: 'private', division: null, name: 'Only me', maxLevel: null },
  { visibility: 'division', division: 'paving', name: 'Paving', maxLevel: 'full' },
  { visibility: 'division', division: 'turf', name: 'Turf Management', maxLevel: 'basic' },
];
const words = f => f.visibility === 'private' ? 'Only you'
  : f.visibility === 'division' ? DIVNAME[f.division] + ' — ' + LVL[f.minLevel]
  : 'Everyone in the company — ' + LVL[f.minLevel];
function within(inner, outer) {
  if (!outer) return true;
  if (inner.visibility === 'private') return true;
  if (outer.visibility === 'private') return false;
  if (RANKS[inner.minLevel] < RANKS[outer.minLevel]) return false;
  if (inner.visibility === 'division') return outer.visibility === 'company' || inner.division === outer.division;
  return outer.visibility === 'company';
}
const NOT_EMPTY = 'This folder isn\'t empty. Move or delete what\'s in it first.';
// A company admin's targets: the endpoint offers "Everyone in the company"
// to a company admin only (targetsFor in api/lib/mathis-library.js).
const ADMIN_TARGETS = TARGETS.concat([{ visibility: 'company', division: null, name: 'Everyone in the company', maxLevel: 'full' }]);
const CLEAR_ADMIN_ONLY = 'Only a company admin can clear out a folder.';
const CLEAR_CHANGED = 'This folder changed since you checked. Check again before clearing it out.';
const MOVE_OUT = 'You can\'t move this out of its folder: it would become visible to more people than you can share with.';

function freshLibrary() {
  const F = (id, parentId, name, visibility, division, minLevel, o = {}) => Object.assign(
    { id, parentId, name, visibility, division, minLevel, ownerName: 'sample.user', mine: true, canManage: true, canAdd: true }, o);
  const folders = [
    F(101, null, 'Sample quotes', 'division', 'paving', 'basic', { ownerName: 'A. Sample', mine: false }),
    F(102, 101, '2026', 'division', 'paving', 'full'),
    F(103, null, 'Sample specs', 'company', null, 'basic', { ownerName: 'Office (sample)', mine: false, canManage: false }),
    F(104, null, 'My drafts', 'private', null, 'basic'),
    F(105, null, HOSTILE, 'division', 'turf', 'basic'),
    F(106, null, 'Looks empty', 'division', 'paving', 'basic'),
    F(107, null, 'Old sample folder', 'private', null, 'basic'),
  ];
  // Under My drafts, seven more: My drafts is level 1, Level 8 the deepest.
  for (let k = 2; k <= 8; k++) folders.push(F(118 + k, k === 2 ? 104 : 118 + k - 1, 'Level ' + k, 'private', null, 'basic'));
  const D = (id, folderId, title, visibility, division, minLevel, o = {}) => Object.assign(
    { id, folderId, title, filename: title, kind: 'pdf', sizeBytes: 20480, status: 'ready', visibility, division, minLevel,
      ownerName: 'sample.user', mine: true, canManage: true, downloadable: true }, o);
  const docs = [
    D(201, null, 'Sample price list.pdf', 'division', 'paving', 'basic', { ownerName: 'A. Sample', mine: false }),
    D(202, 101, 'Sample quote 14.pdf', 'division', 'paving', 'basic'),
    D(203, 102, 'Sample company handbook.pdf', 'company', null, 'sales', { ownerName: 'Office (sample)', mine: false }),
    D(204, 105, HOSTILE_DOC, 'division', 'turf', 'basic'),
    D(205, 104, 'Sample draft.txt', 'private', null, 'basic', { kind: 'text' }),
  ];
  // What this login cannot read: never listed, but it keeps a folder from
  // being empty. The page must not say anything about it.
  const hidden = { 106: 1 };
  return { folders, docs, hidden, seq: 300 };
}

// WCAG contrast of two computed colours (rgb()/rgba() strings, opaque).
const lum = c => {
  const m = String(c).match(/[\d.]+/g).map(Number);
  const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]);
};
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const WHITE = 'rgb(255, 255, 255)';
const GREEN = 'rgb(21, 128, 61)';      // #15803d, the page's --accent / --ring / --link
// The old accents: indigo (#4f46e5, #4338ca), the drawer's blue ring
// (#8ab4ff) and the old link blue (#2563eb). None may be left in the drawer.
const OLD_ACCENTS = ['rgb(79, 70, 229)', 'rgb(67, 56, 202)', 'rgb(138, 180, 255)', 'rgb(37, 99, 235)'];

// ── The stub server ─────────────────────────────────────────────────────────
function startStub() {
  const S = { lib: freshLibrary(), calls: [], starts: [], oldServer: false, widget: 'current', failNextList: 0, holdNext: false, held: [],
    admin: false, clearFail: null, clearTokens: {}, tokenSeq: 0, lastToken: null };
  const OLD = olderWidget();
  S.olderWidgetReal = OLD.real;
  // The page as committed at 58e6b3c (before folders), for an open tab that
  // has not reloaded since: it must go on working over the new widget.
  const OLD_PAGE = gitShow('58e6b3c:mathis.html');
  S.oldPageAvailable = Boolean(OLD_PAGE && !/libNewFolder/.test(OLD_PAGE));
  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const file = (res, body, type) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const readBody = req => new Promise(r => { let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => { try { r(JSON.parse(raw)); } catch { r(null); } }); });
  const iso = '2026-12-01T12:00:00.000Z';
  const limits = () => ({ maxBytes: 20 * 1048576, partBytes: 2097152, folders: { maxDepth: 8, nameMax: 120 } });
  const folderOut = f => ({ id: f.id, parentId: f.parentId, name: f.name, visibility: f.visibility, division: f.division,
    divisionName: f.division ? DIVNAME[f.division] : null, minLevel: f.minLevel, ownerName: f.ownerName, mine: f.mine,
    canManage: f.canManage, canAdd: f.canAdd, access: words(f), createdAt: iso, updatedAt: iso });
  const docOut = d => {
    const o = Object.assign({}, d, { divisionName: d.division ? DIVNAME[d.division] : null, createdAt: iso, updatedAt: iso });
    if (S.oldServer) delete o.folderId;
    return o;
  };
  const folder = id => S.lib.folders.find(f => f.id === Number(id)) || null;
  const depth = id => { let n = 0; for (let f = folder(id); f; f = folder(f.parentId)) n++; return n; };
  const under = (id, anc) => { for (let f = folder(id); f; f = folder(f.parentId)) if (f.id === anc) return true; return false; };
  // As the endpoint cleans a name (cleanFolderName): control characters and
  // the marks that reverse text become spaces, runs of space one.
  const cleanName = n => String(n == null ? '' : n)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim();
  const nameErr = n => {
    const s = String(n == null ? '' : n).trim();
    if (!s || s.length > 120 || /[\u0000-\u001f\u007f]/.test(s)) return 'A folder name must be 1 to 120 characters, with no line breaks.';
    return null;
  };
  const filingFrom = b => ({ visibility: b.visibility, division: b.visibility === 'division' ? b.division : null,
    minLevel: b.visibility === 'private' ? 'basic' : (b.minLevel || 'basic') });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p === '/api/ai/mathis-module') {
      const sp = u.searchParams;
      if (sp.get('catalog')) return json(res, 200, {
        fieldOnly: false,
        divisions: [{ division: 'paving', name: 'Paving', level: 'full', means: 'stand-in', narrows: true },
                    { division: 'turf', name: 'Turf Management', level: 'basic', means: 'stand-in', narrows: true }],
        datasets: [{ key: 'jobs', label: 'Jobs', bestTier: 'full' }],
      });
      if (sp.get('pulse')) return json(res, 200, { asOf: new Date().toISOString(), divisions: [] });
      return json(res, 200, { threads: [] });
    }
    if (p === '/api/ai/mathis-library') {
      const body = (req.method === 'GET' || req.method === 'DELETE') ? undefined : await readBody(req);
      const call = { method: req.method, url: req.url, body };
      S.calls.push(call);
      const L = S.lib;
      const id = Number(u.searchParams.get('id'));
      if (req.method === 'GET') {
        if (u.searchParams.get('probe')) return json(res, 200, { library: true, limits: limits() });
        if (id) { const d = L.docs.find(x => x.id === id && !x.unseen); return d ? json(res, 200, { document: docOut(d) }) : json(res, 404, { error: 'No such document.' }); }
        if (S.failNextList > 0) { S.failNextList--; return json(res, 503, { error: 'The library could not be reached just now. Please try again.' }); }
        // A file marked unseen (its owner made it private since) is no longer
        // this login's to list, though it is still a row in its folder.
        const out = { documents: L.docs.filter(d => !d.unseen).map(docOut), targets: S.admin ? ADMIN_TARGETS : TARGETS, limits: limits() };
        if (!S.oldServer) out.folders = L.folders.map(folderOut);
        else delete out.limits.folders;
        // A listing cut off at its cap (the endpoint lists its newest 1,000).
        if (S.truncated && !S.oldServer) out.truncated = true;
        // Held: answered later, with the library as it was when asked.
        if (S.holdNext) { S.holdNext = false; S.held.push(() => json(res, 200, out)); return; }
        return json(res, 200, out);
      }
      if (req.method === 'PUT') return json(res, 200, { ok: true });
      if (req.method === 'DELETE') { L.docs = L.docs.filter(x => x.id !== id); return json(res, 200, { ok: true, id }); }
      if (!body) return json(res, 400, { error: 'The request body must be a JSON object.' });
      if (req.method === 'PATCH') {
        const d = L.docs.find(x => x.id === id);
        if (!d) return json(res, 404, { error: 'No such document.' });
        if ('folderId' in body) {
          const to = body.folderId == null ? null : Number(body.folderId);
          if (to != null && !folder(to)) return json(res, 404, { error: 'No such folder.' });
          const leaving = d.folderId != null && (to == null || !under(to, d.folderId));
          if (leaving && !d.mine && d.visibility === 'company') return json(res, 403, { error: MOVE_OUT });
          d.folderId = to;
        }
        if (body.visibility) Object.assign(d, filingFrom(body));
        return json(res, 200, { document: docOut(d) });
      }
      // POST
      if (body.action === 'start') {
        S.starts.push(body);
        if (body.folderId != null && !folder(body.folderId)) return json(res, 404, { error: 'No such folder.' });
        const nid = ++L.seq;
        L.pending = L.pending || {};
        L.pending[nid] = body;
        return json(res, 201, { id: nid, partBytes: 2097152, partCount: 1 });
      }
      if (body.action === 'finish') {
        const st = (L.pending || {})[body.id];
        if (!st) return json(res, 404, { error: 'No such upload.' });
        const d = Object.assign({ id: Number(body.id), folderId: st.folderId == null ? null : Number(st.folderId), title: st.filename,
          filename: st.filename, kind: 'text', sizeBytes: st.sizeBytes, status: 'ready', ownerName: 'sample.user', mine: true,
          canManage: true, downloadable: true }, filingFrom(st));
        L.docs.unshift(d);
        return json(res, 200, { document: docOut(d) });
      }
      if (body.action === 'folder_create') {
        const e = nameErr(body.name);
        if (e) return json(res, 400, { error: e });
        const parent = body.parentId == null ? null : folder(body.parentId);
        if (body.parentId != null && !parent) return json(res, 404, { error: 'No such folder.' });
        const fl = filingFrom(body);
        if (parent && !within(fl, parent)) return json(res, 400, { error: 'A folder in this folder can be no more open than the folder (' + words(parent) + ').' });
        if (parent && depth(parent.id) >= 8) return json(res, 400, { error: 'Folders go 8 levels deep at most.' });
        const f = Object.assign({ id: ++L.seq, parentId: parent ? parent.id : null, name: cleanName(body.name),
          ownerName: 'sample.user', mine: true, canManage: true, canAdd: true }, fl);
        L.folders.push(f);
        return json(res, 200, { folder: folderOut(f) });
      }
      if (body.action === 'folder_update') {
        const f = folder(body.id);
        if (!f) return json(res, 404, { error: 'No such folder.' });
        if ('name' in body) { const e = nameErr(body.name); if (e) return json(res, 400, { error: e }); }
        if ('parentId' in body) {
          const to = body.parentId == null ? null : Number(body.parentId);
          if (to != null && !folder(to)) return json(res, 404, { error: 'No such folder.' });
          if (to != null && (to === f.id || under(to, f.id))) return json(res, 409, { error: 'A folder can\'t go inside itself or a folder under it.' });
          f.parentId = to;
        }
        if ('name' in body) f.name = cleanName(body.name);
        if (body.visibility) Object.assign(f, filingFrom(body));
        return json(res, 200, { folder: folderOut(f) });
      }
      if (body.action === 'folder_delete') {
        const f = folder(body.id);
        if (!f) return json(res, 404, { error: 'No such folder.' });
        if (L.folders.some(x => x.parentId === f.id) || L.docs.some(x => x.folderId === f.id) || L.hidden[f.id]) {
          return json(res, 409, { error: NOT_EMPTY });
        }
        L.folders = L.folders.filter(x => x !== f);
        return json(res, 200, { ok: true, id: f.id });
      }
      // A company admin's clear-out, per the contract: everything under the
      // folder, recursively; hidden = what this login cannot read (here the
      // stand-in L.hidden files, never listed, and any file marked unseen).
      if (body.action === 'folder_clear_check' || body.action === 'folder_clear') {
        if (S.clearFail && S.clearFail.action === body.action) { const f = S.clearFail; S.clearFail = null; return json(res, f.code, { error: f.error }); }
        if (!S.admin) return json(res, 403, { error: CLEAR_ADMIN_ONLY });
        const f = folder(body.id);
        if (!f) return json(res, 404, { error: 'No such folder.' });
        const subtree = L.folders.filter(x => x.id !== f.id && under(x.id, f.id));
        const ids = new Set([f.id].concat(subtree.map(x => x.id)));
        const docs = L.docs.filter(d => d.folderId != null && ids.has(d.folderId));
        const anon = [...ids].reduce((n, id) => n + (L.hidden[id] || 0), 0);
        const hidden = anon + docs.filter(d => d.unseen).length;
        const counts = { files: docs.length + anon, folders: subtree.length, hidden };
        // The token stands for exactly the rows counted (here: their ids, and
        // the unseen counts per folder), as the endpoint's does: not for who
        // can see them, so a file made private since the check leaves it as
        // it was, and only the hidden count sent back can tell.
        const members = JSON.stringify([docs.map(d => d.id).sort(), subtree.map(x => x.id).sort(), [...ids].sort().map(id => L.hidden[id] || 0)]);
        if (body.action === 'folder_clear_check') {
          const token = 'stand-in-token-' + (++S.tokenSeq);
          S.clearTokens[token] = { id: f.id, members };
          S.lastToken = token;
          return json(res, 200, Object.assign({ folder: { id: f.id, name: f.name } }, counts, { token }));
        }
        const sealed = typeof body.token === 'string' ? S.clearTokens[body.token] : null;
        if (!sealed) return json(res, 400, { error: 'token must be the one the check answered.' });
        if (sealed.id !== f.id || sealed.members !== members || body.files !== counts.files || body.folders !== counts.folders
            || (body.hidden != null && body.hidden !== counts.hidden)) return json(res, 409, { error: CLEAR_CHANGED });
        L.docs = L.docs.filter(d => !docs.includes(d));
        L.folders = L.folders.filter(x => !ids.has(x.id));
        ids.forEach(id => { delete L.hidden[id]; });
        return json(res, 200, { ok: true, id: f.id, files: counts.files, folders: counts.folders });
      }
      return json(res, 400, { error: 'Unknown action.' });
    }
    if (p === '/mathis.html') return file(res, src('mathis.html'), 'text/html; charset=utf-8');
    if (p === '/old/mathis.html' && S.oldPageAvailable) return file(res, OLD_PAGE, 'text/html; charset=utf-8');
    if (p === '/old/mathis.js') return file(res, src('mathis.js'), 'text/javascript; charset=utf-8');
    if (p === '/old/mathis-neurons.js') return file(res, src('mathis-neurons.js'), 'text/javascript; charset=utf-8');
    if (p === '/mathis.js') {
      // 'm6': today's widget with the clear-out calls taken away, as a copy
      // cached from before them (folders, no folderClear).
      if (S.widget === 'm6') return file(res, src('mathis.js').toString('utf8').replace(/\b(folderClearCheck|folderClear): function/g, (m, k) => '_no_' + k + ': function'), 'text/javascript; charset=utf-8');
      return file(res, S.widget === 'older' ? OLD.src : src('mathis.js'), 'text/javascript; charset=utf-8');
    }
    if (p === '/mathis-neurons.js') return file(res, src('mathis-neurons.js'), 'text/javascript; charset=utf-8');
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, S, base: 'http://127.0.0.1:' + server.address().port })));
}
module.exports = { startStub };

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
    else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
  };
  const { server, S, base } = await startStub();
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  const browser = await chromium.launch(launch);
  const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const EXPECTED = /Failed to load resource: the server responded with a status of (400|403|404|405|409|503)/;
  console.log(S.olderWidgetReal ? '(older widget: mathis.js as committed at 58e6b3c, m5)'
    : '(older widget: today\'s with its folder calls taken away — 58e6b3c is not in this clone)');

  async function open(o = {}) {
    S.lib = freshLibrary();
    if (o.setup) o.setup(S.lib);
    S.calls = []; S.starts = [];
    S.oldServer = Boolean(o.oldServer);
    S.truncated = Boolean(o.truncated);
    S.widget = o.widget || 'current';
    S.admin = Boolean(o.admin);
    S.clearFail = null;
    S.clearTokens = {}; S.lastToken = null;
    const ctx = await browser.newContext(Object.assign({ viewport: o.viewport || { width: 1280, height: 900 }, deviceScaleFactor: 1 },
      o.phone ? { isMobile: true, hasTouch: true } : {}));
    const p = await ctx.newPage();
    p.setDefaultTimeout(5000);
    p.errors = [];
    p.dialogs = [];
    p.answer = true;
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.on('dialog', d => { p.dialogs.push(d.message()); (p.answer ? d.accept() : d.dismiss()).catch(() => {}); });
    await p.addInitScript(() => {
      localStorage.setItem('fct_token', 't');
      localStorage.setItem('fct_user', JSON.stringify({ username: 'sample.user' }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
    });
    await p.goto(base + (o.page === 'old' ? '/old/mathis.html' : '/mathis.html'));
    await p.waitForFunction(() => window.Mathis && window.Mathis.library && typeof window.Mathis.library.list === 'function', null, { timeout: 8000 });
    if (o.drawer !== false) await openDrawer(p);
    return p;
  }
  const close = p => p.context().close();
  async function openDrawer(p) {
    await p.click('#openLibrary');
    await p.waitForFunction(() => document.body.classList.contains('library')
      && document.querySelectorAll('#libList > li').length > 0, null, { timeout: 5000 });
    await p.waitForTimeout(80);
  }
  const listReads = () => S.calls.filter(c => c.method === 'GET' && c.url === '/api/ai/mathis-library').length;
  // Runs `act`, then waits for the drawer to have read the list again.
  async function andReload(p, act) {
    const n = listReads();
    await act();
    const t0 = Date.now();
    while (listReads() <= n && Date.now() - t0 < 4000) await p.waitForTimeout(25);
    await p.waitForTimeout(120);
  }
  const rows = p => p.evaluate(() => [...document.querySelectorAll('#libList > li')].map(li => ({
    key: li.dataset.key || '',
    folder: li.classList.contains('lib-f'),
    name: (li.querySelector('.lib-fname') || li.querySelector('.lib-t') || {}).textContent || '',
    meta: (li.querySelector('.lib-m') || {}).textContent || '',
    acts: [...li.querySelectorAll('.lib-acts > button')].map(b => b.textContent),
    msg: [...li.querySelectorAll(':scope > .lib-s.err')].map(m => m.textContent).join(' '),
    icon: Boolean(li.querySelector('.lib-ficon')),
  })));
  const crumbs = p => p.evaluate(() => {
    const nav = document.getElementById('libCrumbs');
    return !nav || nav.hidden ? null : [...nav.querySelectorAll('li')].map(li => li.textContent.trim());
  });
  const row = (p, key) => p.locator(`#libList > li[data-key="${key}"]`);
  const openF = async (p, id) => { await row(p, 'f:' + id).locator('.lib-fopen').click(); await p.waitForTimeout(60); };
  const act = (p, key, label) => row(p, key).locator('.lib-acts > button', { hasText: label }).first().click();
  const opts = (p, sel) => p.$$eval(sel + ' option', os => os.map(o => ({ v: o.value, t: o.textContent, d: o.disabled })));
  const lastCall = pred => S.calls.filter(pred).pop();
  // The same JSON object, whatever the order of its keys.
  const sorted = v => Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object'
    ? Object.keys(v).sort().reduce((o, k) => { o[k] = sorted(v[k]); return o; }, {}) : v;
  const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
  const bodyOf = action => (lastCall(x => x.body && x.body.action === action) || {}).body;
  const line = p => p.textContent('#libLine');
  const drawerHas = (p, sel) => p.evaluate(s => Boolean(document.querySelector('#libDrawer ' + s)), sel);

  const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
  async function section(name, fn) {
    if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
    console.log('\n══════════ ' + name + ' ══════════');
    try { await fn(); } catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 5).join(' | ')); }
  }

  // ── 1. Navigation ────────────────────────────────────────────────────────
  await section('navigation: one folder at a time, the breadcrumb back', async () => {
    const p = await open();
    let r = await rows(p);
    const firstDoc = r.findIndex(x => !x.folder);
    ok('the top lists its folders first, then its files',
      firstDoc > 0 && r.slice(0, firstDoc).every(x => x.folder) && r.slice(firstDoc).every(x => !x.folder), JSON.stringify(r.map(x => x.name)));
    ok('  the top-level folders, and none of the folders inside them',
      ['Sample quotes', 'Sample specs', 'My drafts', 'Looks empty', 'Old sample folder', HOSTILE].every(n => r.some(x => x.folder && x.name === n))
        && !r.some(x => x.name === '2026' || /^Level /.test(x.name)), JSON.stringify(r.map(x => x.name)));
    ok('  the files at the top only: one filed in a folder is in that folder',
      r.some(x => x.name === 'Sample price list.pdf') && !r.some(x => /quote 14|handbook|draft\.txt|Sample <i>/.test(x.name)), JSON.stringify(r.map(x => x.name)));
    const q = r.find(x => x.key === 'f:101') || {};
    ok('  a folder shows its icon, its name and who can read it, in the words a file uses',
      q.icon && q.meta === 'Folder · made by A. Sample · Paving — level 1 and up', q.meta);
    ok('  no breadcrumb at the top', (await crumbs(p)) === null);
    await openF(p, 101);
    ok('a click opens a folder: "Library › Sample quotes"', JSON.stringify(await crumbs(p)) === JSON.stringify(['Library', 'Sample quotes']),
      JSON.stringify(await crumbs(p)));
    r = await rows(p);
    ok('  its subfolder first, then its file', r.length === 2 && r[0].key === 'f:102' && r[1].key === 'd:202', JSON.stringify(r.map(x => x.key)));
    ok('  the focus goes to where the drawer now is',
      await p.evaluate(() => document.activeElement && document.activeElement.classList.contains('lib-here')
        && document.activeElement.textContent === 'Sample quotes'));
    await openF(p, 102);
    ok('a folder in a folder: "Library › Sample quotes › 2026"',
      JSON.stringify(await crumbs(p)) === JSON.stringify(['Library', 'Sample quotes', '2026']), JSON.stringify(await crumbs(p)));
    r = await rows(p);
    const hb = r.find(x => x.key === 'd:203') || {};
    ok('  a file more open than its folder says who can really read it: the folder\'s',
      /Paving — level 3 and admins only \(limited by its folder\)/.test(hb.meta), hb.meta);
    await p.click('#libCrumbs button.lib-crumb:text-is("Sample quotes")');
    await p.waitForTimeout(60);
    ok('the breadcrumb goes back one', JSON.stringify(await crumbs(p)) === JSON.stringify(['Library', 'Sample quotes']));
    ok('  the focus on the folder just come out of',
      await p.evaluate(() => Boolean(document.activeElement && document.activeElement.closest('li[data-key="f:102"]'))));
    await p.click('#libCrumbs button.lib-crumb:text-is("Library")');
    await p.waitForTimeout(60);
    ok('  and back to the top', (await crumbs(p)) === null && (await rows(p)).some(x => x.key === 'f:101'));
    ok('  focus on the folder come out of',
      await p.evaluate(() => Boolean(document.activeElement && document.activeElement.closest('li[data-key="f:101"]'))));
    await openF(p, 106);
    ok('a folder with nothing this login can read: "Nothing in this folder yet."',
      (await rows(p)).length === 0 && await p.isVisible('#libEmpty') && (await p.textContent('#libEmpty')) === 'Nothing in this folder yet.');
    // (docs8 F2's Shared with me is read when the page loads and when the drawer opens, never by a folder: ?tagged= and ?tags=.)
    ok('  opening folders asked the server nothing', S.calls.filter(c => c.method !== 'GET' || /\?/.test(c.url))
      .every(c => /probe/.test(c.url) || (c.method === 'GET' && /\?(?:tagged=(?:1|count)|tags=mine)$/.test(c.url))),
      S.calls.map(c => c.method + ' ' + c.url).join(' '));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    if (SHOTS) {
      await p.click('#libCrumbs button.lib-crumb:text-is("Library")');
      await p.waitForTimeout(100);
      await p.screenshot({ path: path.join(SHOTS, 'preview-folders-top-1280-stand-in-data.png') });
    }
    await close(p);
  });

  // ── 2. A new folder ──────────────────────────────────────────────────────
  await section('a new folder, made where the drawer is, filed like it', async () => {
    const p = await open();
    ok('"New folder" sits beside "Upload a file…"', await p.evaluate(() => {
      const n = document.getElementById('libNewFolder'), u = document.getElementById('libPick');
      return Boolean(n && u) && !n.hidden && n.parentElement === u.parentElement && n.textContent === 'New folder';
    }));
    ok('  at the top the choice starts as "Only me"', (await p.$eval('#libTarget', s => s.options[s.selectedIndex].textContent)) === 'Only me');
    await openF(p, 101);
    await p.click('#libNewFolder');
    ok('it opens a name field, focused', await p.evaluate(() => !document.getElementById('libNewF').hidden
      && document.activeElement === document.getElementById('libNewName')
      && document.getElementById('libNewFolder').getAttribute('aria-expanded') === 'true'));
    const t = await opts(p, '#libTarget');
    ok('inside "Sample quotes" (Paving, level 1 and up) nothing more open is offered: Only me and Paving, not Turf Management',
      t.map(x => x.t).join('|') === 'Only me|Paving', t.map(x => x.t).join('|'));
    ok('  the choice starts as the folder\'s own', (await p.$eval('#libTarget', s => s.options[s.selectedIndex].textContent)) === 'Paving'
      && (await p.$eval('#libLevel', s => s.value)) === 'basic');
    ok('  levels from the folder\'s up: level 1 and level 3', (await opts(p, '#libLevel')).map(x => x.v).join() === 'basic,full');
    await p.click('#libNewSave');
    ok('a folder needs a name: said, and nothing sent', (await p.textContent('#libNewMsg')) === 'Give the folder a name.'
      && !S.calls.some(c => c.body && c.body.action === 'folder_create'));
    await p.fill('#libNewName', '  Sample 2027  ');
    await andReload(p, () => p.press('#libNewName', 'Enter'));
    const c = lastCall(x => x.body && x.body.action === 'folder_create');
    ok('Enter makes it, in the folder open, filed as chosen',
      c && same(c.body, { action: 'folder_create', name: 'Sample 2027', parentId: 101, visibility: 'division', division: 'paving', minLevel: 'basic' }),
      JSON.stringify(c && c.body));
    const r = await rows(p);
    const made = r.find(x => x.folder && x.name === 'Sample 2027');
    ok('  it is listed there, and the focus is on it', made && await p.evaluate(k => Boolean(document.activeElement
      && document.activeElement.closest('li[data-key="' + k + '"]')), made.key), JSON.stringify(r.map(x => x.name)));
    ok('  the form closes, the line says so', await p.isHidden('#libNewF') && (await line(p)) === 'Made the folder “Sample 2027”.');
    // Level 3 in Paving: the same pickers, the server is sent what is chosen.
    await p.click('#libNewFolder');
    await p.selectOption('#libLevel', 'full');
    await p.fill('#libNewName', 'Sample bids');
    await andReload(p, () => p.click('#libNewSave'));
    ok('  a narrower choice is sent as chosen', same(bodyOf('folder_create'),
      { action: 'folder_create', name: 'Sample bids', parentId: 101, visibility: 'division', division: 'paving', minLevel: 'full' }),
      JSON.stringify(bodyOf('folder_create')));
    // At the top, Only me.
    await p.click('#libCrumbs button.lib-crumb:text-is("Library")');
    await p.waitForTimeout(60);
    ok('back at the top the choice is "Only me" again', (await p.$eval('#libTarget', s => s.options[s.selectedIndex].textContent)) === 'Only me');
    await p.click('#libNewFolder');
    await p.fill('#libNewName', 'Sample top');
    await andReload(p, () => p.click('#libNewSave'));
    ok('  a folder made at the top: parentId null, private',
      same(bodyOf('folder_create'), { action: 'folder_create', name: 'Sample top', parentId: null, visibility: 'private' }),
      JSON.stringify(bodyOf('folder_create')));
    // The endpoint takes out the marks that reverse text: the line names the
    // folder as it was saved, as the list does, not as it was typed.
    await p.click('#libNewFolder');
    await p.fill('#libNewName', 'Sample \u202Egnp.exe');
    await andReload(p, () => p.click('#libNewSave'));
    ok('  the line names the folder as the endpoint saved it (a mark that reverses text taken out), not as typed',
      (await line(p)) === 'Made the folder “Sample gnp.exe”.' && (await rows(p)).some(x => x.folder && x.name === 'Sample gnp.exe'),
      JSON.stringify(await line(p)));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 3. Upload into a folder ──────────────────────────────────────────────
  await section('an upload goes into the folder open, filed like it', async () => {
    const p = await open();
    await openF(p, 101);
    const ownT = '#libList > li[data-key="d:202"] .lib-refile select[aria-label="Who can read it"]';
    const ownL = '#libList > li[data-key="d:202"] .lib-refile select[aria-label="From level"]';
    ok('one\'s own file in "Sample quotes" re-files to Only me or Paving (no Turf Management), level 1 or 3',
      (await opts(p, ownT)).map(x => x.t).join('|') === 'Only me|Paving' && (await opts(p, ownL)).map(x => x.v).join() === 'basic,full',
      JSON.stringify([await opts(p, ownT), await opts(p, ownL)]));
    await openF(p, 102);
    ok('inside "2026" (Paving, level 3) the choice is Paving, level 3', (await p.$eval('#libTarget', s => s.options[s.selectedIndex].textContent)) === 'Paving'
      && (await p.$eval('#libLevel', s => s.value)) === 'full');
    ok('  and nothing wider is offered: Only me or Paving, and only level 3',
      (await opts(p, '#libTarget')).map(x => x.t).join('|') === 'Only me|Paving' && (await opts(p, '#libLevel')).map(x => x.v).join() === 'full',
      JSON.stringify(await opts(p, '#libLevel')));
    const n = S.starts.length;
    await p.setInputFiles('#libFile', { name: 'sample-rates.csv', mimeType: 'text/csv', buffer: Buffer.from('a,b\n1,2\n') });
    await p.waitForFunction(() => /Added/.test(document.getElementById('libLine').textContent), null, { timeout: 6000 });
    const st = S.starts[n] || {};
    ok('the upload is sent with the folder: folderId, and the folder\'s filing',
      st.folderId === 102 && st.visibility === 'division' && st.division === 'paving' && st.minLevel === 'full', JSON.stringify(st));
    await p.waitForTimeout(200);
    ok('  and the file is listed in that folder', (await rows(p)).some(x => x.name === 'sample-rates.csv'));
    await p.click('#libCrumbs button.lib-crumb:text-is("Library")');
    await p.waitForTimeout(60);
    ok('  not at the top', !(await rows(p)).some(x => x.name === 'sample-rates.csv'));
    const m = S.starts.length;
    await p.setInputFiles('#libFile', { name: 'sample-top.csv', mimeType: 'text/csv', buffer: Buffer.from('c,d\n3,4\n') });
    await p.waitForFunction(() => /sample-top/.test(document.getElementById('libLine').textContent) && /Added/.test(document.getElementById('libLine').textContent), null, { timeout: 6000 });
    const top = S.starts[m] || {};
    ok('an upload at the top sends no folderId at all, and is "Only me" unless chosen',
      !('folderId' in top) && top.visibility === 'private', JSON.stringify(top));
    await p.waitForTimeout(150);
    await openF(p, 104);
    ok('inside a private folder only "Only me" is offered, with no level',
      (await opts(p, '#libTarget')).map(x => x.t).join('|') === 'Only me' && await p.isHidden('#libLevelRow'));
    await p.click('#libCrumbs button.lib-crumb:text-is("Library")');
    await p.waitForTimeout(60);
    await openF(p, 105);
    ok('inside a Turf Management folder: Only me or Turf Management (no Paving), level 1',
      (await opts(p, '#libTarget')).map(x => x.t).join('|') === 'Only me|Turf Management'
        && (await opts(p, '#libLevel')).map(x => x.v).join() === 'basic', JSON.stringify(await opts(p, '#libTarget')));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 4. Moving a file ─────────────────────────────────────────────────────
  await section('Move… a file: where it can go, what it changes, the refusal', async () => {
    const p = await open();
    let r = await rows(p);
    ok('a file this login manages offers "Move…"', (r.find(x => x.key === 'd:201') || {}).acts.includes('Move…'),
      JSON.stringify((r.find(x => x.key === 'd:201') || {}).acts));
    await act(p, 'd:201', 'Move…');
    const sel = '#libList > li[data-key="d:201"] select[aria-label="Move to"]';
    const o = await opts(p, sel);
    ok('the choices: every folder it can be added to, by its path; not "Library (top)", where it already is',
      o[0].v === '' && o[0].d && !o.some(x => x.v === 'top') && o.some(x => x.v === '102' && x.t === 'Sample quotes › 2026')
        && o.some(x => x.v === '103' && x.t === 'Sample specs') && o.some(x => x.t === 'My drafts › Level 2 › Level 3'),
      JSON.stringify(o.map(x => x.t)));
    ok('  the focus is on the choice', await p.evaluate(s => document.activeElement === document.querySelector(s), sel));
    await p.selectOption(sel, '101');
    const warnSel = '#libList > li[data-key="d:201"] .lib-warn';
    ok('  into a folder that reads the same: no warning', (await p.textContent(warnSel)) === '');
    await p.selectOption(sel, '102');
    ok('  into a narrower folder: "Moving it here limits who can see it to …"',
      (await p.textContent(warnSel)) === 'Moving it here limits who can see it to Paving — level 3 and admins only.', await p.textContent(warnSel));
    await andReload(p, () => row(p, 'd:201').locator('button:text-is("Move here")').click());
    const c = lastCall(x => x.method === 'PATCH');
    ok('Move here sends the folder', c && c.url === '/api/ai/mathis-library?id=201' && JSON.stringify(c.body) === '{"folderId":102}',
      JSON.stringify(c));
    ok('  the file leaves the top; the line says where it went',
      !(await rows(p)).some(x => x.key === 'd:201') && (await line(p)) === 'Moved “Sample price list.pdf” to “2026”.', await line(p));
    await openF(p, 101);
    await openF(p, 102);
    r = await rows(p);
    ok('  in "2026" it reads as the folder does', /Paving — level 3 and admins only \(limited by its folder\)/.test((r.find(x => x.key === 'd:201') || {}).meta),
      JSON.stringify(r.map(x => x.meta)));
    const rfT = '#libList > li[data-key="d:203"] .lib-refile select[aria-label="Who can read it"]';
    const rfL = '#libList > li[data-key="d:203"] .lib-refile select[aria-label="From level"]';
    ok('re-filing a file in a folder offers nothing more open than the folder: Paving, level 3 (Only me is its uploader\'s alone)',
      (await opts(p, rfT)).map(x => x.t).join('|') === 'Paving' && (await opts(p, rfL)).map(x => x.v).join() === 'full',
      JSON.stringify([await opts(p, rfT), await opts(p, rfL)]));
    const otherT = '#libList > li[data-key="d:201"] .lib-refile select[aria-label="Who can read it"]';
    ok('  the same for the file just moved in', (await opts(p, otherT)).map(x => x.t).join('|') === 'Paving', JSON.stringify(await opts(p, otherT)));
    // Out of the folder: wider again, which the endpoint refuses here.
    await act(p, 'd:203', 'Move…');
    const sel2 = '#libList > li[data-key="d:203"] select[aria-label="Move to"]';
    ok('out of a folder, "Library (top)" is offered', (await opts(p, sel2)).some(x => x.v === 'top' && x.t === 'Library (top)'));
    await p.selectOption(sel2, 'top');
    ok('  and it says who could see it there',
      (await p.textContent('#libList > li[data-key="d:203"] .lib-warn'))
        === 'Moved here, it can be seen by Everyone in the company — everyone there, sales included, as it is filed itself.',
      await p.textContent('#libList > li[data-key="d:203"] .lib-warn'));
    await row(p, 'd:203').locator('button:text-is("Move here")').click();
    await p.waitForTimeout(300);
    r = await rows(p);
    ok('the endpoint\'s refusal is shown in its own words, and the file stays',
      (r.find(x => x.key === 'd:203') || {}).msg === MOVE_OUT, JSON.stringify(r.find(x => x.key === 'd:203')));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 5. Folder actions ────────────────────────────────────────────────────
  await section('a folder: Rename, Who can read, Move, Delete', async () => {
    const p = await open();
    let r = await rows(p);
    ok('a folder this login can manage offers Rename, Who can read, Move… and Delete',
      JSON.stringify((r.find(x => x.key === 'f:101') || {}).acts) === JSON.stringify(['Rename', 'Who can read', 'Move…', 'Delete']));
    ok('  one it can only read offers nothing to change', (r.find(x => x.key === 'f:103') || {}).acts.length === 0);
    // Rename.
    await act(p, 'f:101', 'Rename');
    const nameSel = '#libList > li[data-key="f:101"] input[aria-label="Folder name"]';
    ok('Rename opens the name, filled in and focused', (await p.inputValue(nameSel)) === 'Sample quotes'
      && await p.evaluate(s => document.activeElement === document.querySelector(s), nameSel));
    await p.press(nameSel, 'Escape');
    ok('  Escape closes the form, not the drawer, and goes back to Rename',
      await p.isHidden(nameSel) && await p.evaluate(() => document.body.classList.contains('library')
        && document.activeElement && document.activeElement.textContent === 'Rename'));
    await act(p, 'f:101', 'Rename');
    await p.fill(nameSel, 'Sample quotes (renamed)');
    await andReload(p, () => p.press(nameSel, 'Enter'));
    ok('  saving sends the new name', same(bodyOf('folder_update'), { action: 'folder_update', id: 101, name: 'Sample quotes (renamed)' }),
      JSON.stringify(bodyOf('folder_update')));
    r = await rows(p);
    ok('  and it is listed under it', (r.find(x => x.key === 'f:101') || {}).name === 'Sample quotes (renamed)');
    // Who can read: narrowing warns.
    await act(p, 'f:101', 'Who can read');
    const whoT = '#libList > li[data-key="f:101"] select[aria-label="Who can read it"]';
    const whoL = '#libList > li[data-key="f:101"] select[aria-label="From level"]';
    ok('Who can read: the choices this login can file at (Only me is the maker\'s alone)',
      (await opts(p, whoT)).map(x => x.t).join('|') === 'Paving|Turf Management', JSON.stringify(await opts(p, whoT)));
    await p.selectOption(whoL, 'full');
    const warn = '#libList > li[data-key="f:101"] .lib-warn';
    ok('  narrowing it: "Everything in this folder will be visible only to …"',
      (await p.textContent(warn)) === 'Everything in this folder will be visible only to Paving — level 3 and admins only.', await p.textContent(warn));
    await andReload(p, () => row(p, 'f:101').locator('.lib-form:not([hidden]) button:text-is("Save")').click());
    ok('  saving sends the new filing', same(bodyOf('folder_update'),
      { action: 'folder_update', id: 101, visibility: 'division', division: 'paving', minLevel: 'full' }), JSON.stringify(bodyOf('folder_update')));
    ok('  and the folder reads so', /Paving — level 3 and admins only$/.test((await rows(p)).find(x => x.key === 'f:101').meta));
    // A subfolder's choices go no wider than its folder.
    await openF(p, 101);
    await act(p, 'f:102', 'Who can read');
    const subT = '#libList > li[data-key="f:102"] select[aria-label="Who can read it"]';
    const subL = '#libList > li[data-key="f:102"] select[aria-label="From level"]';
    ok('a subfolder\'s who-can-read goes no wider than its folder: Only me (its maker) or Paving, level 3 only',
      (await opts(p, subT)).map(x => x.t).join('|') === 'Only me|Paving' && (await opts(p, subL)).map(x => x.v).join() === 'full',
      JSON.stringify([await opts(p, subT), await opts(p, subL)]));
    await p.selectOption(subT, { label: 'Only me' });
    ok('  making it private narrows too', (await p.textContent('#libList > li[data-key="f:102"] .lib-warn'))
      === 'Everything in this folder will be visible only to you.', await p.textContent('#libList > li[data-key="f:102"] .lib-warn'));
    await p.click('#libCrumbs button.lib-crumb:text-is("Library")');
    await p.waitForTimeout(60);
    // Widening says what stays as it is; a sideways change is a narrowing.
    await act(p, 'f:104', 'Who can read');
    await p.selectOption('#libList > li[data-key="f:104"] select[aria-label="Who can read it"]', { label: 'Paving' });
    ok('widening a folder says that what is inside keeps its own who-can-read',
      (await p.textContent('#libList > li[data-key="f:104"] .lib-warn')) === 'Each file and folder inside stays limited to its own who-can-read.',
      await p.textContent('#libList > li[data-key="f:104"] .lib-warn'));
    await act(p, 'f:105', 'Who can read');
    await p.selectOption('#libList > li[data-key="f:105"] select[aria-label="Who can read it"]', { label: 'Paving' });
    ok('  from one division to another narrows it for the first',
      (await p.textContent('#libList > li[data-key="f:105"] .lib-warn')) === 'Everything in this folder will be visible only to Paving — level 1 and up.',
      await p.textContent('#libList > li[data-key="f:105"] .lib-warn'));
    // Move a folder.
    await act(p, 'f:106', 'Move…');
    const mv = '#libList > li[data-key="f:106"] select[aria-label="Move to"]';
    const mo = await opts(p, mv);
    ok('Move… a folder: never into itself', !mo.some(x => x.v === '106') && mo.some(x => x.v === '101'), JSON.stringify(mo.map(x => x.t)));
    await p.selectOption(mv, '101');
    await andReload(p, () => row(p, 'f:106').locator('button:text-is("Move here")').click());
    ok('  moving it sends its new parent', same(bodyOf('folder_update'), { action: 'folder_update', id: 106, parentId: 101 }),
      JSON.stringify(bodyOf('folder_update')));
    ok('  and it leaves the top', !(await rows(p)).some(x => x.key === 'f:106'));
    await act(p, 'f:104', 'Move…');
    ok('a folder eight levels deep has nowhere to go but where it is',
      (await row(p, 'f:104').locator('.lib-form:not([hidden])').textContent()) === 'There is no other folder you can move it to.');
    await openF(p, 104);
    await act(p, 'f:120', 'Move…');
    const lo = await opts(p, '#libList > li[data-key="f:120"] select[aria-label="Move to"]');
    ok('  nor into anything under itself (Level 2 can go to the top, not into Level 3…8)',
      lo.some(x => x.v === 'top') && !lo.some(x => /Level/.test(x.t)) && !lo.some(x => x.v === '104'), JSON.stringify(lo.map(x => x.t)));
    for (const id of [120, 121, 122, 123, 124, 125, 126]) await openF(p, id);
    ok('at the deepest level there is no "New folder"', await p.isHidden('#libNewFolder')
      && (await crumbs(p)).length === 9, JSON.stringify(await crumbs(p)));
    ok('  but files can still be uploaded', await p.isVisible('#libPick'));
    await p.click('#libCrumbs button.lib-crumb:text-is("Library")');
    await p.waitForTimeout(60);
    // Delete: refused while anything is in it, said in the endpoint's words.
    p.answer = false;
    await act(p, 'f:107', 'Delete');
    await p.waitForTimeout(100);
    ok('Delete asks first, and No sends nothing', p.dialogs.pop() === 'Delete the folder “Old sample folder”? This cannot be undone.'
      && !S.calls.some(c => c.body && c.body.action === 'folder_delete'));
    p.answer = true;
    await andReload(p, () => act(p, 'f:107', 'Delete'));
    ok('  Yes deletes an empty folder', same(bodyOf('folder_delete'), { action: 'folder_delete', id: 107 }) && !(await rows(p)).some(x => x.key === 'f:107')
      && (await line(p)) === 'Deleted the folder “Old sample folder”.');
    await openF(p, 101);
    await andReload(p, () => act(p, 'f:106', 'Delete'));
    r = await rows(p);
    ok('a folder that is not empty is refused in the endpoint\'s sentence — though nothing in it can be seen here',
      (r.find(x => x.key === 'f:106') || {}).msg === NOT_EMPTY, JSON.stringify(r.find(x => x.key === 'f:106')));
    const seen = await row(p, 'f:106').evaluate(li => li.innerText);
    // (Its folder was narrowed to level 3 above, so that is who can read it.)
    const rest = ['Looks empty', 'Folder · made by you · Paving — level 3 and admins only (limited by its folder)', 'Rename', 'Who can read', 'Move…', 'Delete', NOT_EMPTY]
      .reduce((t, w) => t.split(w).join(''), seen);
    ok('  and nothing about what is in it is shown: no count, no name', rest.trim() === '', JSON.stringify(seen));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 6. Names are text ────────────────────────────────────────────────────
  await section('folder and file names are text, never markup', async () => {
    const p = await open();
    const r = await rows(p);
    ok('a folder name with markup in it is listed as typed', (r.find(x => x.key === 'f:105') || {}).name === HOSTILE);
    await openF(p, 105);
    ok('  in the breadcrumb as typed', JSON.stringify(await crumbs(p)) === JSON.stringify(['Library', HOSTILE]));
    ok('  a file name with markup in it, as typed', (await rows(p)).some(x => x.name === HOSTILE_DOC));
    await act(p, 'd:204', 'Move…');
    ok('  the move choices, as typed', (await opts(p, '#libList > li[data-key="d:204"] select[aria-label="Move to"]')).some(x => x.t === 'Library (top)'));
    await p.click('#libCrumbs button.lib-crumb:text-is("Library")');
    await act(p, 'd:201', 'Move…');
    ok('  a path with it in, as typed', (await opts(p, '#libList > li[data-key="d:201"] select[aria-label="Move to"]')).some(x => x.t === HOSTILE));
    p.answer = false;
    await act(p, 'f:105', 'Delete');
    await p.waitForTimeout(100);
    ok('  the delete question, as typed', p.dialogs.pop() === 'Delete the folder “' + HOSTILE + '”? This cannot be undone.');
    p.answer = true;
    await p.click('#libNewFolder');
    await p.fill('#libNewName', '<svg onload="window.__pwned=3">');
    await andReload(p, () => p.click('#libNewSave'));
    ok('  a name typed with markup is sent and shown as typed',
      (await line(p)) === 'Made the folder “<svg onload="window.__pwned=3">”.' && (await rows(p)).some(x => x.name === '<svg onload="window.__pwned=3">'));
    ok('no markup from a name ever became an element, and nothing ran',
      !(await drawerHas(p, 'img')) && !(await drawerHas(p, 'b')) && !(await drawerHas(p, 'i')) && !(await drawerHas(p, 'svg'))
        && (await p.evaluate(() => window.__pwned)) === undefined);
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 7. The keyboard ──────────────────────────────────────────────────────
  await section('the keyboard: every control reached and worked, the focus seen', async () => {
    const p = await open({ drawer: false });
    await p.focus('#openLibrary');
    await p.keyboard.press('Enter');
    // The drawer is visible as soon as it opens (only its slide is animated),
    // so the focus goes into it on that key press, not left behind it.
    ok('opening the drawer puts the focus on its close button, at once',
      await p.evaluate(() => document.activeElement === document.getElementById('closeLibrary')),
      await p.evaluate(() => document.activeElement && (document.activeElement.id || document.activeElement.tagName)));
    await p.waitForFunction(() => document.querySelectorAll('#libList > li').length > 0);
    await p.waitForTimeout(80);
    let found = false;
    for (let k = 0; k < 40 && !found; k++) {
      await p.keyboard.press('Tab');
      found = await p.evaluate(() => Boolean(document.activeElement && document.activeElement.closest('li[data-key="f:101"]')
        && document.activeElement.classList.contains('lib-fopen')));
    }
    ok('Tab reaches a folder', found);
    const ring = await p.evaluate(() => { const s = getComputedStyle(document.activeElement); return s.outlineStyle + ' ' + s.outlineWidth; });
    ok('  with a focus that can be seen', /^solid [1-9]/.test(ring), ring);
    await p.keyboard.press('Enter');
    await p.waitForTimeout(80);
    ok('Enter opens it; the focus is where the drawer now is', JSON.stringify(await crumbs(p)) === JSON.stringify(['Library', 'Sample quotes'])
      && await p.evaluate(() => document.activeElement.classList.contains('lib-here')));
    await p.keyboard.press('Shift+Tab');
    ok('  Shift+Tab reaches the way back', await p.evaluate(() => document.activeElement.textContent === 'Library'
      && document.activeElement.classList.contains('lib-crumb')));
    await p.keyboard.press('Enter');
    await p.waitForTimeout(80);
    ok('  Enter goes back, onto the folder come out of', (await crumbs(p)) === null
      && await p.evaluate(() => Boolean(document.activeElement.closest('li[data-key="f:101"]'))));
    await p.focus('#libNewFolder');
    await p.keyboard.press('Enter');
    await p.keyboard.type('Sample by keyboard');
    await andReload(p, () => p.keyboard.press('Enter'));
    ok('New folder, a name and Enter make it, all from the keyboard',
      (await rows(p)).some(x => x.folder && x.name === 'Sample by keyboard'));
    await p.focus('#libNewFolder');
    await p.keyboard.press('Enter');
    await p.keyboard.press('Escape');
    ok('  Escape closes the form first', await p.isHidden('#libNewF') && await p.evaluate(() => document.body.classList.contains('library')
      && document.activeElement === document.getElementById('libNewFolder')));
    // Move a file with the keyboard alone.
    await row(p, 'd:201').locator('.lib-acts > button:text-is("Move…")').focus();
    await p.keyboard.press('Enter');
    const sel = '#libList > li[data-key="d:201"] select[aria-label="Move to"]';
    ok('Move… opens with the focus on the choice', await p.evaluate(s => document.activeElement === document.querySelector(s), sel));
    await p.keyboard.press('ArrowDown');
    await p.waitForTimeout(50);
    ok('  the arrows choose', (await p.$eval(sel, s => s.value)) !== '');
    await p.keyboard.press('Tab');
    ok('  Tab goes on to Move here', await p.evaluate(() => document.activeElement.textContent === 'Move here' && !document.activeElement.disabled));
    await p.keyboard.press('Escape');
    await p.keyboard.press('Escape');
    ok('Escape, again, closes the drawer', await p.evaluate(() => !document.body.classList.contains('library')));
    await p.focus('#openHistory');
    await p.keyboard.press('Enter');
    ok('  (the History drawer the same: the focus on its close button, at once)',
      await p.evaluate(() => document.activeElement === document.getElementById('closeHistory')));
    await p.keyboard.press('Escape');
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 7b. Where the focus goes after an action ─────────────────────────────
  await section('the focus after an action stays in the drawer, never dropped to the page', async () => {
    const p = await open();
    const focusedRow = () => p.evaluate(() => {
      const a = document.activeElement;
      const li = a && a.closest('#libList > li');
      return li ? li.dataset.key : (a ? a.tagName + (a.id ? '#' + a.id : '') + (a.className ? '.' + a.className : '') : null);
    });
    const keys = async () => (await rows(p)).map(x => x.key);
    const beside = (list, k) => { const i = list.indexOf(k); return list[i + 1] || list[i - 1]; };
    // Escape on the pickers the New folder form uses.
    await p.click('#libNewFolder');
    await p.fill('#libNewName', 'Half typed');
    await p.focus('#libTarget');
    await p.keyboard.press('Escape');
    ok('Escape on the "Who can read it" picker, with New folder open: the form closes, not the drawer, the focus back on New folder',
      await p.isHidden('#libNewF') && await p.evaluate(() => document.body.classList.contains('library')
        && document.activeElement === document.getElementById('libNewFolder')
        && document.getElementById('libNewFolder').getAttribute('aria-expanded') === 'false'));
    await p.focus('#libTarget');
    await p.keyboard.press('Escape');
    ok('  with the form closed, Escape there closes the drawer', await p.evaluate(() => !document.body.classList.contains('library')));
    await openDrawer(p);
    ok('  reopened, no half-typed form is left open', await p.isHidden('#libNewF'));
    // Rename with nothing changed.
    await act(p, 'f:104', 'Rename');
    const nm = '#libList > li[data-key="f:104"] input[aria-label="Folder name"]';
    const sent = S.calls.length;
    await p.press(nm, 'Enter');
    const st = await p.evaluate(s => {
      const li = document.querySelector('#libList > li[data-key="f:104"]');
      const b = [...li.querySelectorAll('.lib-acts > button')].find(x => x.textContent === 'Rename');
      return { hidden: document.querySelector(s).closest('.lib-form').hidden, expanded: b.getAttribute('aria-expanded'), onRename: document.activeElement === b };
    }, nm);
    ok('Rename, Enter with the name unchanged: the form closes, says it is closed, the focus back on Rename, nothing sent',
      st.hidden && st.expanded === 'false' && st.onRename && S.calls.length === sent, JSON.stringify(st));
    await act(p, 'f:104', 'Rename');
    await p.fill(nm, 'My \u202Edrafts 2');
    await andReload(p, () => p.press(nm, 'Enter'));
    ok('  a rename\'s line names the folder as saved (the mark that reverses text taken out)',
      (await line(p)) === 'Renamed the folder to “My drafts 2”.', JSON.stringify(await line(p)));
    // Delete a folder.
    let k = await keys();
    let want = beside(k, 'f:107');
    await andReload(p, () => act(p, 'f:107', 'Delete'));
    ok('Delete a folder: the focus goes to the row that took its place', !(await keys()).includes('f:107') && (await focusedRow()) === want,
      JSON.stringify([want, await focusedRow()]));
    // Move a folder, from the keyboard.
    k = await keys();
    want = beside(k, 'f:106');
    await act(p, 'f:106', 'Move…');
    await p.selectOption('#libList > li[data-key="f:106"] select[aria-label="Move to"]', '101');
    await row(p, 'f:106').locator('button:text-is("Move here")').focus();
    await andReload(p, () => p.keyboard.press('Enter'));
    ok('Move a folder (Enter on Move here): it leaves the list, the focus goes to the row beside it',
      !(await keys()).includes('f:106') && (await focusedRow()) === want, JSON.stringify([want, await focusedRow()]));
    // Move a file: the last row, so the one before it.
    k = await keys();
    want = beside(k, 'd:201');
    await act(p, 'd:201', 'Move…');
    await p.selectOption('#libList > li[data-key="d:201"] select[aria-label="Move to"]', '101');
    await andReload(p, () => row(p, 'd:201').locator('button:text-is("Move here")').click());
    ok('Move a file (the last row): the focus goes to the row before it', k[k.length - 1] === 'd:201'
      && !(await keys()).includes('d:201') && (await focusedRow()) === want, JSON.stringify([k, want, await focusedRow()]));
    // Delete a file.
    await openF(p, 101);
    k = await keys();
    want = beside(k, 'd:202');
    await andReload(p, () => act(p, 'd:202', 'Delete'));
    ok('Delete a file: the focus goes to the row beside it', !(await keys()).includes('d:202') && (await focusedRow()) === want,
      JSON.stringify([want, await focusedRow()]));
    // Re-file a file: its row is drawn again; the focus stays on it.
    await act(p, 'd:201', 'Re-file');
    await andReload(p, () => row(p, 'd:201').locator('.lib-refile button:text-is("Save")').click());
    ok('Re-file a file: the focus stays on its row', (await focusedRow()) === 'd:201', await focusedRow());
    // The last row of a folder moved out: the focus goes to where the drawer is.
    await p.click('#libCrumbs button.lib-crumb:text-is("Library")');
    await p.waitForTimeout(60);
    await openF(p, 105);
    await act(p, 'd:204', 'Move…');
    await p.selectOption('#libList > li[data-key="d:204"] select[aria-label="Move to"]', 'top');
    await andReload(p, () => row(p, 'd:204').locator('button:text-is("Move here")').click());
    ok('  the only row in a folder moved out: the focus goes to the folder\'s place in the breadcrumb',
      (await rows(p)).length === 0 && await p.evaluate(() => document.activeElement && document.activeElement.classList.contains('lib-here')),
      await focusedRow());
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 8. Phone and desk ────────────────────────────────────────────────────
  for (const vp of [{ width: 390, height: 844, tag: '390', phone: true }, { width: 1280, height: 900, tag: '1280' }]) {
    await section(`at ${vp.width} px wide${vp.phone ? ' (a phone)' : ''} nothing runs past the drawer`, async () => {
      const p = await open({ viewport: { width: vp.width, height: vp.height }, phone: vp.phone });
      // Long names with no space in them, at the top and the two deepest levels.
      S.lib.folders.push({ id: 140, parentId: null, name: LONG, visibility: 'private', division: null, minLevel: 'basic', ownerName: 'sample.user', mine: true, canManage: true, canAdd: true });
      S.lib.folders.find(f => f.id === 125).name = LONG;
      S.lib.folders.find(f => f.id === 126).name = 'Sample-' + 'y'.repeat(113);
      S.lib.docs.push({ id: 240, folderId: 126, title: 'Sample-' + 'z'.repeat(150) + '.pdf', filename: 'z.pdf', kind: 'pdf', sizeBytes: 999,
        status: 'ready', visibility: 'private', division: null, minLevel: 'basic', ownerName: 'sample.user', mine: true, canManage: true, downloadable: true });
      await p.click('#closeLibrary');
      await openDrawer(p);
      const over = () => p.evaluate(() => {
        const dr = document.getElementById('libDrawer').getBoundingClientRect();
        const bad = [...document.querySelectorAll('#libDrawer *')].filter(el => {
          if (!el.getClientRects().length) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && (r.right > dr.right + 1 || r.left < dr.left - 1);
        }).map(el => el.tagName + '.' + el.className + ' ' + Math.round(el.getBoundingClientRect().right));
        const list = document.getElementById('libList');
        return { bad: bad.slice(0, 5), list: list.scrollWidth <= list.clientWidth + 1,
          page: document.documentElement.scrollWidth <= window.innerWidth + 1, drawerRight: Math.round(dr.right), vw: window.innerWidth,
          screen: Math.round(window.visualViewport ? window.visualViewport.width : window.innerWidth) };
      });
      await act(p, 'f:140', 'Move…');
      await act(p, 'd:201', 'Move…');
      await p.selectOption('#libList > li[data-key="d:201"] select[aria-label="Move to"]', '102');
      await p.click('#libNewFolder');
      let o = await over();
      ok('the top, with a long name, a move open and a new folder\'s name', o.bad.length === 0 && o.list && o.page && o.drawerRight <= o.vw
        && o.vw === vp.width && o.screen === vp.width, JSON.stringify(o));
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `preview-folders-top-${vp.tag}-stand-in-data.png`) });
      await openF(p, 104);
      for (const id of [120, 121, 122, 123, 124, 125]) await openF(p, id);
      await act(p, 'f:126', 'Rename');
      o = await over();
      ok('seven levels down, a long name\'s rename fits', o.bad.length === 0 && o.list && o.page, JSON.stringify(o));
      await openF(p, 126);
      await act(p, 'd:240', 'Move…');
      o = await over();
      ok('eight levels down, the breadcrumb wraps, long names and all', o.bad.length === 0 && o.list && o.page
        && (await crumbs(p)).length === 9, JSON.stringify(o));
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `preview-folders-deep-${vp.tag}-stand-in-data.png`) });
      await p.click('#libCrumbs button.lib-crumb:text-is("Library")');
      await openF(p, 101);
      await act(p, 'f:102', 'Who can read');
      await p.selectOption('#libList > li[data-key="f:102"] select[aria-label="From level"]', 'full').catch(() => {});
      await act(p, 'd:202', 'Move…');
      await p.selectOption('#libList > li[data-key="d:202"] select[aria-label="Move to"]', '102');
      o = await over();
      ok('inside a folder with the forms open', o.bad.length === 0 && o.list && o.page, JSON.stringify(o));
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `preview-folders-in-folder-${vp.tag}-stand-in-data.png`) });
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    });
  }

  // ── 8b. On the white page ────────────────────────────────────────────────
  await section('the drawer on the white page: the app\'s green at AA contrast, Delete red, nothing left in indigo', async () => {
    const p = await open();
    const css = (sel, prop) => p.$eval(sel, (el, pr) => getComputedStyle(el)[pr], prop);
    ok('the drawer is white', (await css('#libDrawer', 'backgroundColor')) === WHITE);
    const dl = await css('#libList > li[data-key="d:201"] .lib-acts > button.lib-dl', 'color');
    ok('  Download is in the green, legible on white (AA)', dl === GREEN && contrast(dl, WHITE) >= 4.5, dl);
    const del = await row(p, 'f:101').locator('.lib-acts > button', { hasText: 'Delete' }).evaluate(b => getComputedStyle(b).color);
    ok('  a folder\'s Delete is red, legible on white (AA)', del === 'rgb(185, 28, 28)' && contrast(del, WHITE) >= 4.5, del);
    ok('  "Upload a file…" and "New folder" are white buttons with a fine border',
      (await css('#libPick', 'backgroundColor')) === WHITE && (await css('#libNewFolder', 'backgroundColor')) === WHITE
        && (await css('#libPick', 'borderTopStyle')) === 'solid');
    const name = await row(p, 'f:101').locator('.lib-fopen').evaluate(b => ({ w: getComputedStyle(b).fontWeight, c: getComputedStyle(b).color }));
    ok('  a folder\'s name is dark and medium weight, like a file\'s title', name.w === '500' && contrast(name.c, WHITE) >= 7, JSON.stringify(name));
    await openF(p, 101);
    const crumb = await css('#libCrumbs button.lib-crumb', 'color');
    ok('inside a folder the way back is a green link (AA)', crumb === GREEN && contrast(crumb, WHITE) >= 4.5, crumb);
    ok('  and the folder you are in is dark text', contrast(await css('#libCrumbs .lib-here', 'color'), WHITE) >= 7);
    await act(p, 'f:102', 'Who can read');
    const panel = '#libList > li[data-key="f:102"] .lib-form:not([hidden])';
    const pbg = await css(panel, 'backgroundColor');
    ok('the Who can read panel is a faint card on white', lum(pbg) > 0.85 && pbg !== WHITE, pbg);
    const save = await p.$eval(panel + ' button.lib-pick', b => ({ bg: getComputedStyle(b).backgroundColor, fg: getComputedStyle(b).color, t: b.textContent }));
    ok('  its Save is a solid green button, its white words AA', save.t === 'Save' && save.bg === GREEN && save.fg === WHITE && contrast(save.bg, save.fg) >= 4.5, JSON.stringify(save));
    await p.selectOption(panel + ' select[aria-label="Who can read it"]', { label: 'Only me' });
    const warn = await p.$eval(panel + ' .lib-warn', w => ({ t: w.textContent, c: getComputedStyle(w).color }));
    ok('  a narrowing\'s warning is amber, legible on the card (AA)', /^Everything in this folder will be visible only to you\./.test(warn.t)
      && contrast(warn.c, pbg) >= 4.5, JSON.stringify(warn));
    await act(p, 'd:202', 'Move…');
    const all = await p.evaluate(() => [...document.querySelectorAll('#libDrawer, #libDrawer *')].filter(el => el.getClientRects().length)
      .map(el => { const st = getComputedStyle(el); return [st.color, st.backgroundColor, st.borderTopColor, st.outlineColor].join(';'); }).join('|'));
    const left = OLD_ACCENTS.filter(c => all.includes(c));
    ok('  nothing in the drawer is in the old indigo or blue (forms open)', left.length === 0, left.join(' '));
    // The focus ring, from the keyboard.
    await p.focus('#closeLibrary');
    let found = false;
    for (let k = 0; k < 40 && !found; k++) {
      await p.keyboard.press('Tab');
      found = await p.evaluate(() => Boolean(document.activeElement && document.activeElement.classList.contains('lib-fopen')));
    }
    const ring = await p.evaluate(() => { const st = getComputedStyle(document.activeElement); return { s: st.outlineStyle, w: st.outlineWidth, c: st.outlineColor }; });
    ok('the keyboard\'s focus ring is the green, 2 px, at least 3:1 against white', found && ring.s === 'solid' && ring.w === '2px'
      && ring.c === GREEN && contrast(ring.c, WHITE) >= 3, JSON.stringify(ring));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'preview-folders-white-1280-stand-in-data.png') });
    await close(p);
  });

  // ── 8c. A company admin's clear-out ──────────────────────────────────────
  const clearBtn = (p, key) => row(p, key).locator('button:text-is("Clear out…")');
  const confirmOf = (p, key) => p.evaluate(k => {
    const box = document.querySelector('#libList > li[data-key="' + k + '"] .lib-confirm');
    if (!box) return null;
    const q = box.querySelector('p');
    const go = box.querySelector('[data-part="clear-go"]');
    return { text: q.textContent, role: box.getAttribute('role'), named: box.getAttribute('aria-labelledby') === q.id,
      btns: [...box.querySelectorAll('button')].map(b => b.textContent), focus: document.activeElement && document.activeElement.textContent,
      inBox: box.contains(document.activeElement), bg: getComputedStyle(go).backgroundColor, fg: getComputedStyle(go).color };
  }, key);
  const focusedKey = p => p.evaluate(() => { const li = document.activeElement && document.activeElement.closest('#libList > li'); return li ? li.dataset.key : null; });
  const clearCalls = () => S.calls.filter(c => c.body && /^folder_clear/.test(c.body.action || ''));

  await section('a company admin clears out a folder that is not empty, after a confirm', async () => {
    const p = await open({ admin: true });
    // "Looks empty": nothing this login can see in it, one file it cannot.
    await andReload(p, () => act(p, 'f:106', 'Delete'));
    let r = (await rows(p)).find(x => x.key === 'f:106') || {};
    ok('Delete refused because it is not empty: the endpoint\'s sentence, and "Clear out…" under it',
      r.msg === NOT_EMPTY && await clearBtn(p, 'f:106').count() === 1, JSON.stringify(r));
    ok('  the focus on "Clear out…"', await p.evaluate(() => Boolean(document.activeElement) && document.activeElement.textContent === 'Clear out…'
      && Boolean(document.activeElement.closest('li[data-key="f:106"]'))));
    ok('  nothing counted, nothing named, until it is asked for', clearCalls().length === 0);
    await p.keyboard.press('Enter');
    await p.waitForSelector('#libList > li[data-key="f:106"] .lib-confirm');
    ok('Clear out… (Enter) asks the endpoint to count what is inside', same(bodyOf('folder_clear_check'), { action: 'folder_clear_check', id: 106 }));
    let c = await confirmOf(p, 'f:106');
    ok('  "Delete “Looks empty” and everything in it — 1 file, which you can’t see. This can’t be undone."',
      c && c.text === 'Delete “Looks empty” and everything in it — 1 file, which you can’t see. This can’t be undone.', c && c.text);
    ok('  a red "Clear out" and "Cancel", the focus on Cancel (the safe one)', c && c.btns.join('|') === 'Clear out|Cancel'
      && c.focus === 'Cancel' && c.inBox && c.bg === 'rgb(185, 28, 28)', JSON.stringify(c));
    ok('  the red button\'s white words pass AA', c && contrast(c.bg, c.fg) >= 4.5, c && c.bg + ' / ' + c.fg);
    ok('  a group named by its sentence', c && c.role === 'group' && c.named);
    ok('  nothing deleted yet', S.lib.folders.some(f => f.id === 106) && !clearCalls().some(x => x.body.action === 'folder_clear'));
    await p.keyboard.press('Escape');
    ok('Escape cancels: the confirm closes (not the drawer), the focus back on Delete, nothing deleted',
      !(await confirmOf(p, 'f:106')) && await p.evaluate(() => document.body.classList.contains('library')
        && document.activeElement.textContent === 'Delete' && Boolean(document.activeElement.closest('li[data-key="f:106"]')))
        && S.lib.folders.some(f => f.id === 106));
    await andReload(p, () => act(p, 'f:106', 'Delete'));
    await clearBtn(p, 'f:106').click();
    await p.waitForSelector('#libList > li[data-key="f:106"] .lib-confirm');
    await p.keyboard.press('Shift+Tab');
    ok('  Shift+Tab from Cancel reaches Clear out', await p.evaluate(() => document.activeElement.textContent === 'Clear out'));
    const keys = (await rows(p)).map(x => x.key);
    const want = keys[keys.indexOf('f:106') + 1] || keys[keys.indexOf('f:106') - 1];
    await andReload(p, () => p.keyboard.press('Enter'));
    ok('Clear out (Enter) sends the counts the check gave, and its token', S.lastToken
      && same(bodyOf('folder_clear'), { action: 'folder_clear', id: 106, files: 1, folders: 0, hidden: 1, token: S.lastToken }),
      JSON.stringify(bodyOf('folder_clear')));
    ok('  the folder has gone, "Cleared out “Looks empty”." said', !(await rows(p)).some(x => x.key === 'f:106') && (await line(p)) === 'Cleared out “Looks empty”.',
      await line(p));
    ok('  still in the folder that held it (the top), the focus on the row beside it', (await crumbs(p)) === null && (await focusedKey(p)) === want,
      JSON.stringify([want, await focusedKey(p)]));

    // A folder with things in it, some of them unseen, changed between the
    // check and the clear.
    S.lib.hidden[102] = 2;
    await andReload(p, () => act(p, 'f:101', 'Delete'));
    await clearBtn(p, 'f:101').click();
    await p.waitForSelector('#libList > li[data-key="f:101"] .lib-confirm');
    c = await confirmOf(p, 'f:101');
    ok('the counts, recursively: "— 4 files and 1 folder, 2 of them you can’t see."',
      c && c.text === 'Delete “Sample quotes” and everything in it — 4 files and 1 folder, 2 of them you can’t see. This can’t be undone.', c && c.text);
    const shown = await p.evaluate(() => document.getElementById('libDrawer').innerText);
    ok('  never a name of anything inside, seen or not', !/Sample quote 14|handbook|\b2026\b/.test(shown), shown.slice(0, 200));
    S.lib.docs.push({ id: 260, folderId: 102, title: 'Sample late quote.pdf', filename: 'late.pdf', kind: 'pdf', sizeBytes: 100, status: 'ready',
      visibility: 'division', division: 'paving', minLevel: 'full', ownerName: 'A. Sample', mine: false, canManage: false, downloadable: true });
    await andReload(p, () => row(p, 'f:101').locator('[data-part="clear-go"]').click());
    r = (await rows(p)).find(x => x.key === 'f:101') || {};
    ok('changed since the check: refused in the endpoint\'s words, nothing deleted, "Clear out…" offered again',
      r.msg === CLEAR_CHANGED && S.lib.folders.some(f => f.id === 101) && S.lib.docs.some(d => d.id === 202)
        && await clearBtn(p, 'f:101').count() === 1 && !(await confirmOf(p, 'f:101')), JSON.stringify(r));
    ok('  the focus on "Clear out…"', await p.evaluate(() => document.activeElement && document.activeElement.textContent === 'Clear out…'));
    await clearBtn(p, 'f:101').click();
    await p.waitForSelector('#libList > li[data-key="f:101"] .lib-confirm');
    c = await confirmOf(p, 'f:101');
    ok('  checked again: the new count', c && /— 5 files and 1 folder, 2 of them you can’t see\./.test(c.text), c && c.text);
    // One file swapped for another since that check: the counts are the
    // same, so only the token the page sends back can tell.
    const tokenSeen = S.lastToken;
    S.lib.docs = S.lib.docs.filter(d => d.id !== 260);
    S.lib.docs.push({ id: 261, folderId: 102, title: 'Sample swapped quote.pdf', filename: 'swapped.pdf', kind: 'pdf', sizeBytes: 100, status: 'ready',
      visibility: 'division', division: 'paving', minLevel: 'full', ownerName: 'A. Sample', mine: false, canManage: false, downloadable: true });
    await andReload(p, () => row(p, 'f:101').locator('[data-part="clear-go"]').click());
    r = (await rows(p)).find(x => x.key === 'f:101') || {};
    ok('one file swapped for another since the check (the same counts): the check\'s token sent back, refused, nothing deleted, the new file kept, "Clear out…" offered again',
      (bodyOf('folder_clear') || {}).token === tokenSeen && r.msg === CLEAR_CHANGED && S.lib.folders.some(f => f.id === 101)
        && S.lib.docs.some(d => d.id === 261) && await clearBtn(p, 'f:101').count() === 1 && !(await confirmOf(p, 'f:101')), JSON.stringify(r));
    await clearBtn(p, 'f:101').click();
    await p.waitForSelector('#libList > li[data-key="f:101"] .lib-confirm');
    c = await confirmOf(p, 'f:101');
    ok('  checked again: the same sentence, a new token', c && /— 5 files and 1 folder, 2 of them you can’t see\./.test(c.text) && S.lastToken !== tokenSeen, c && c.text);
    await andReload(p, () => row(p, 'f:101').locator('[data-part="clear-go"]').click());
    ok('  and cleared: the folder and everything under it, seen and unseen, gone',
      !S.lib.folders.some(f => f.id === 101 || f.id === 102) && !S.lib.docs.some(d => [202, 203, 260, 261].includes(d.id)) && !S.lib.hidden[102]
        && (await line(p)) === 'Cleared out “Sample quotes”.', await line(p));

    // From inside a folder: the clear lands back in that folder.
    await openF(p, 104);
    await andReload(p, () => act(p, 'f:120', 'Delete'));
    await clearBtn(p, 'f:120').click();
    await p.waitForSelector('#libList > li[data-key="f:120"] .lib-confirm');
    c = await confirmOf(p, 'f:120');
    ok('inside "My drafts", its "Level 2" (six folders deep below it, nothing hidden): "— 6 folders."',
      c && c.text === 'Delete “Level 2” and everything in it — 6 folders. This can’t be undone.', c && c.text);
    await andReload(p, () => row(p, 'f:120').locator('[data-part="clear-go"]').click());
    ok('  cleared, the drawer is still in "My drafts", the folder that held it',
      JSON.stringify(await crumbs(p)) === JSON.stringify(['Library', 'My drafts']) && !(await rows(p)).some(x => x.key === 'f:120')
        && !S.lib.folders.some(f => f.id >= 120 && f.id <= 126), JSON.stringify(await crumbs(p)));
    ok('  the focus stays in the drawer', await p.evaluate(() => Boolean(document.activeElement && document.activeElement.closest('#libDrawer'))));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    if (SHOTS) {
      await andReload(p, () => p.click('#libCrumbs button.lib-crumb:text-is("Library")'));
      await andReload(p, () => act(p, 'f:105', 'Delete'));
      await clearBtn(p, 'f:105').click();
      await p.waitForSelector('.lib-confirm');
      await p.screenshot({ path: path.join(SHOTS, 'preview-folders-clear-confirm-1280-stand-in-data.png') });
    }
    await close(p);
  });

  await section('a clear-out only for a company admin, under a widget that has it; names as text; refusals said', async () => {
    let p = await open();
    await andReload(p, () => act(p, 'f:106', 'Delete'));
    ok('not a company admin (no "Everyone in the company" target): the refusal, and no "Clear out…"',
      ((await rows(p)).find(x => x.key === 'f:106') || {}).msg === NOT_EMPTY && await p.locator('#libDrawer button:text-is("Clear out…")').count() === 0);
    await close(p);
    p = await open({ admin: true, widget: 'm6' });
    ok('an older cached widget (m6, folders but no clear-out calls)', await p.evaluate(() => typeof window.Mathis.library.folderDelete === 'function'
      && typeof window.Mathis.library.folderClear !== 'function'));
    await andReload(p, () => act(p, 'f:106', 'Delete'));
    ok('  under it a company admin gets the refusal and no "Clear out…"',
      ((await rows(p)).find(x => x.key === 'f:106') || {}).msg === NOT_EMPTY && await p.locator('#libDrawer button:text-is("Clear out…")').count() === 0);
    await close(p);
    p = await open({ admin: true });
    await andReload(p, () => act(p, 'f:105', 'Delete'));
    await clearBtn(p, 'f:105').click();
    await p.waitForSelector('#libList > li[data-key="f:105"] .lib-confirm');
    const c = await confirmOf(p, 'f:105');
    ok('a folder named with markup: the confirm says its name as typed, as text',
      c && c.text === 'Delete “' + HOSTILE + '” and everything in it — 1 file. This can’t be undone.'
        && await p.evaluate(() => !document.querySelector('#libDrawer .lib-confirm img, #libDrawer .lib-confirm b') && window.__pwned === undefined), c && c.text);
    await p.click('#closeLibrary');
    await openDrawer(p);
    ok('closing the drawer drops the confirm: reopened, none is waiting', !(await confirmOf(p, 'f:105'))
      && await p.locator('#libDrawer button:text-is("Clear out…")').count() === 0 && S.lib.folders.some(f => f.id === 105));
    // The check refused: not a company admin after all (levels changed).
    await andReload(p, () => act(p, 'f:106', 'Delete'));
    S.clearFail = { action: 'folder_clear_check', code: 403, error: CLEAR_ADMIN_ONLY };
    await clearBtn(p, 'f:106').click();
    await p.waitForFunction(() => !document.querySelector('#libList > li[data-key="f:106"] [data-part="clear"]'), null, { timeout: 4000 });
    ok('a check refused (403) says why in the row, offers no clear-out, keeps the focus on the row',
      ((await rows(p)).find(x => x.key === 'f:106') || {}).msg === CLEAR_ADMIN_ONLY && !(await confirmOf(p, 'f:106'))
        && (await focusedKey(p)) === 'f:106', JSON.stringify((await rows(p)).find(x => x.key === 'f:106')));
    // The clear itself not reached: the same question stays, with why.
    await andReload(p, () => act(p, 'f:106', 'Delete'));
    await clearBtn(p, 'f:106').click();
    await p.waitForSelector('#libList > li[data-key="f:106"] .lib-confirm');
    S.clearFail = { action: 'folder_clear', code: 503, error: 'The library could not be reached just now. Please try again.' };
    await row(p, 'f:106').locator('[data-part="clear-go"]').click();
    await p.waitForFunction(() => /could not be reached/.test((document.querySelector('#libList > li[data-key="f:106"] .lib-confirm') || {}).textContent || ''), null, { timeout: 4000 });
    ok('a clear that fails (503) keeps the confirm, says why, the focus on Clear out; nothing deleted',
      await p.evaluate(() => document.activeElement && document.activeElement.textContent === 'Clear out'
        && Boolean(document.activeElement.closest('li[data-key="f:106"]'))) && S.lib.folders.some(f => f.id === 106));
    await andReload(p, () => row(p, 'f:106').locator('[data-part="clear-go"]').click());
    ok('  pressed again, it clears', !S.lib.folders.some(f => f.id === 106) && (await line(p)) === 'Cleared out “Looks empty”.');
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // REGRESSION (verify-page, 2026-12-17). The clear sent back the files and
  // folders counted and the check's token, but not how many of them the
  // admin could not see. The token stands for the rows, not for who can see
  // them, so a file its owner made private between the confirm ("— 2 files.",
  // nothing hidden) and the click went unnoticed, and was deleted although
  // the confirm had said the admin could see everything in the folder.
  await section('a file made private between the confirm and the click: the clear is refused, the new check says so', async () => {
    const p = await open({ admin: true, setup: L => {
      L.folders.push({ id: 140, parentId: null, name: 'Sample pair', visibility: 'company', division: null, minLevel: 'basic',
        ownerName: 'sample.user', mine: true, canManage: true, canAdd: true });
      for (const [id, title] of [[270, 'Sample pair one.pdf'], [271, 'Sample pair two.pdf']]) {
        L.docs.push({ id, folderId: 140, title, filename: title, kind: 'pdf', sizeBytes: 100, status: 'ready', visibility: 'company', division: null,
          minLevel: 'basic', ownerName: 'A. Sample', mine: false, canManage: false, downloadable: true });
      }
    } });
    await andReload(p, () => act(p, 'f:140', 'Delete'));
    await clearBtn(p, 'f:140').click();
    await p.waitForSelector('#libList > li[data-key="f:140"] .lib-confirm');
    let c = await confirmOf(p, 'f:140');
    ok('the confirm: "— 2 files." (both seen, so nothing said about unseen ones)',
      c && c.text === 'Delete “Sample pair” and everything in it — 2 files. This can’t be undone.', c && c.text);
    // Its owner makes one of them private: still a row in the folder, the
    // same rows, the same counts of files and folders; only hidden moved.
    S.lib.docs.find(d => d.id === 271).unseen = true;
    await andReload(p, () => row(p, 'f:140').locator('[data-part="clear-go"]').click());
    ok('the clear sends back the hidden count the confirm showed (0)', (bodyOf('folder_clear') || {}).hidden === 0, JSON.stringify(bodyOf('folder_clear')));
    const r = (await rows(p)).find(x => x.key === 'f:140') || {};
    ok('  refused in the endpoint\'s words, nothing deleted, "Clear out…" offered again',
      r.msg === CLEAR_CHANGED && S.lib.folders.some(f => f.id === 140) && S.lib.docs.some(d => d.id === 270) && S.lib.docs.some(d => d.id === 271)
        && await clearBtn(p, 'f:140').count() === 1 && !(await confirmOf(p, 'f:140')), JSON.stringify(r));
    await clearBtn(p, 'f:140').click();
    await p.waitForSelector('#libList > li[data-key="f:140"] .lib-confirm');
    c = await confirmOf(p, 'f:140');
    ok('  checked again: "— 2 files, 1 of them you can’t see." (never its name)',
      c && c.text === 'Delete “Sample pair” and everything in it — 2 files, 1 of them you can’t see. This can’t be undone.'
        && !/Sample pair two/.test(await p.evaluate(() => document.getElementById('libDrawer').innerText)), c && c.text);
    await andReload(p, () => row(p, 'f:140').locator('[data-part="clear-go"]').click());
    ok('  and that confirm, pressed, clears it all', !S.lib.folders.some(f => f.id === 140) && !S.lib.docs.some(d => d.id === 270 || d.id === 271)
      && (await line(p)) === 'Cleared out “Sample pair”.', await line(p));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // REGRESSION (verify-page, 2026-12-17). Against a server without the
  // clear-out (rolled back, this page still open in a tab), the check is
  // answered 400 with the endpoint's developer sentence ("action must be
  // 'start', …"), which the row showed, and "Clear out…" stayed on offer,
  // giving the same answer at every try.
  const OLD_ACTIONS = "action must be 'start', 'finish', 'reread', 'folder_create', 'folder_update' or 'folder_delete'.";
  const CLEAR_MISSING = 'Clearing out folders isn’t available yet. Reload the page and try again.';
  for (const code of [400, 405]) {
    await section('a server without the clear-out (' + code + '): a plain sentence, and no more offers until a reload', async () => {
      const p = await open({ admin: true });
      await andReload(p, () => act(p, 'f:106', 'Delete'));
      S.clearFail = { action: 'folder_clear_check', code, error: code === 400 ? OLD_ACTIONS : 'Method not allowed' };
      await clearBtn(p, 'f:106').click();
      await p.waitForFunction(() => !document.querySelector('#libList > li[data-key="f:106"] [data-part="clear"]'), null, { timeout: 4000 }).catch(() => {});
      const r = (await rows(p)).find(x => x.key === 'f:106') || {};
      ok('the row says clearing out isn’t available yet, never the endpoint\'s sentence', r.msg === CLEAR_MISSING, JSON.stringify(r));
      ok('  no confirm, no "Clear out…", the focus on the row', !(await confirmOf(p, 'f:106'))
        && await p.locator('#libDrawer button:text-is("Clear out…")').count() === 0 && (await focusedKey(p)) === 'f:106');
      await andReload(p, () => act(p, 'f:106', 'Delete'));
      const r2 = (await rows(p)).find(x => x.key === 'f:106') || {};
      ok('Delete again: the refusal, and still no "Clear out…" (the server has none to give)',
        r2.msg === NOT_EMPTY && await p.locator('#libDrawer button:text-is("Clear out…")').count() === 0, JSON.stringify(r2));
      ok('  nothing deleted', S.lib.folders.some(f => f.id === 106));
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    });
  }

  // ── 9. An older server ───────────────────────────────────────────────────
  await section('an older server (no folders): the drawer exactly as before', async () => {
    const p = await open({ oldServer: true });
    const r = await rows(p);
    ok('every file in one list, no folder rows', r.length === 5 && r.every(x => !x.folder), JSON.stringify(r.map(x => x.name)));
    ok('  no breadcrumb, no "New folder", no "Move…"', (await crumbs(p)) === null && await p.isHidden('#libNewFolder')
      && !r.some(x => x.acts.includes('Move…')));
    // m16 adds Preview ahead of Download (the reader reads the same parts
    // Download does, so an older server serves it as it is).
    ok('  the actions as they were, with Preview first (m16)', JSON.stringify((r.find(x => x.key === 'd:201') || {}).acts) === JSON.stringify(['Preview', 'Download', 'Attach to next question', 'Re-file', 'Delete']),
      JSON.stringify((r.find(x => x.key === 'd:201') || {}).acts));
    ok('  who can read as each file is filed', /Everyone in the company — everyone there, sales included$/.test((r.find(x => x.key === 'd:203') || {}).meta));
    const n = S.starts.length;
    await p.setInputFiles('#libFile', { name: 'sample-old.csv', mimeType: 'text/csv', buffer: Buffer.from('a\n1\n') });
    await p.waitForFunction(() => /Added/.test(document.getElementById('libLine').textContent), null, { timeout: 6000 });
    ok('an upload sends no folderId', S.starts[n] && !('folderId' in S.starts[n]) && S.starts[n].visibility === 'private', JSON.stringify(S.starts[n]));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 10. An older widget ──────────────────────────────────────────────────
  await section('an older cached widget (m5) under this page: no folder controls, nothing filed into a folder', async () => {
    const p = await open({ widget: 'older' });
    ok('the widget served has no folder calls', await p.evaluate(() => typeof window.Mathis.library.folderCreate !== 'function'
      && typeof window.Mathis.library.move !== 'function'));
    const r = await rows(p);
    ok('the drawer shows the one flat list it always did: every file, no folder rows', r.length === 5 && r.every(x => !x.folder),
      JSON.stringify(r.map(x => x.name)));
    ok('  no breadcrumb, no "New folder", no "Move…"', (await crumbs(p)) === null && await p.isHidden('#libNewFolder')
      && !r.some(x => x.acts.includes('Move…')));
    // The list is flat, but the folders still narrow what is in them: the
    // handbook (Everyone, sales up) sits in "2026" (Paving, level 3).
    const hb = r.find(x => x.key === 'd:203') || {};
    ok('  yet a file\'s who-can-read still follows its folder: the handbook in "2026" reads as that folder, not as filed',
      /Paving — level 3 and admins only \(limited by its folder\)$/.test(hb.meta), hb.meta);
    const t203 = await opts(p, '#libList > li[data-key="d:203"] .lib-refile select[aria-label="Who can read it"]');
    const l203 = await opts(p, '#libList > li[data-key="d:203"] .lib-refile select[aria-label="From level"]');
    ok('  and its Re-file offers nothing more open than the folder (Paving, level 3), which is all the endpoint would take',
      t203.map(x => x.t).join('|') === 'Paving' && l203.map(x => x.v).join() === 'full', JSON.stringify([t203, l203]));
    const t205 = await opts(p, '#libList > li[data-key="d:205"] .lib-refile select[aria-label="Who can read it"]');
    ok('  one\'s own file in one\'s private folder: Only me, nothing wider', t205.map(x => x.t).join('|') === 'Only me', JSON.stringify(t205));
    const n = S.starts.length;
    await p.setInputFiles('#libFile', { name: 'sample-m5.csv', mimeType: 'text/csv', buffer: Buffer.from('a\n1\n') });
    await p.waitForFunction(() => /Added/.test(document.getElementById('libLine').textContent), null, { timeout: 6000 });
    ok('an upload goes to the top, as before (no folderId), filed as chosen', S.starts[n] && !('folderId' in S.starts[n]), JSON.stringify(S.starts[n]));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 10b. The page from before folders, over this widget ──────────────────
  await section('an open tab of the page from before folders, over this widget and server: as it was', async () => {
    if (!S.oldPageAvailable) { console.log('  (skipped: 58e6b3c is not in this clone)'); return; }
    const p = await open({ page: 'old' });
    const r = await rows(p);
    ok('every file in its one list, no folder controls', r.length === 5 && r.every(x => !x.folder)
      && !(await drawerHas(p, '#libNewFolder')) && !(await drawerHas(p, '#libCrumbs')), JSON.stringify(r.map(x => x.name)));
    const n = S.starts.length;
    await p.setInputFiles('#libFile', { name: 'sample-oldpage.csv', mimeType: 'text/csv', buffer: Buffer.from('a\n1\n') });
    await p.waitForFunction(() => /Added/.test(document.getElementById('libLine').textContent), null, { timeout: 6000 });
    ok('  its upload goes to the top (no folderId)', S.starts[n] && !('folderId' in S.starts[n]), JSON.stringify(S.starts[n]));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 10c. A read that answers late ────────────────────────────────────────
  await section('a list read that answers after a newer one is not drawn over it', async () => {
    const p = await open();
    S.holdNext = true;
    await p.click('#closeLibrary');
    await p.click('#openLibrary');                 // this read is held, with Old sample folder in it
    const t0 = Date.now();
    while (!S.held.length && Date.now() - t0 < 3000) await p.waitForTimeout(25);
    await andReload(p, () => act(p, 'f:107', 'Delete'));
    ok('the delete\'s own read draws the folder gone', !(await rows(p)).some(x => x.key === 'f:107'));
    S.held.splice(0).forEach(go => go());
    await p.waitForTimeout(300);
    ok('  and the older read, answering last, does not bring it back', !(await rows(p)).some(x => x.key === 'f:107'),
      JSON.stringify((await rows(p)).map(x => x.key)));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 11. The paperclip ────────────────────────────────────────────────────
  await section('the panel\'s paperclip still uploads privately, to the top', async () => {
    const p = await open();
    await openF(p, 101);
    await p.click('#closeLibrary');
    await p.focus('#mathis-input');
    await p.waitForSelector('#mathis-clip:not([hidden])', { timeout: 5000 });
    const n = S.starts.length;
    await p.setInputFiles('#mathis-file', { name: 'sample-clip.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    await p.waitForFunction(() => document.querySelector('#mathis-attach .mathis-chip'), null, { timeout: 6000 });
    const st = S.starts[n] || {};
    ok('with a folder open in the drawer, the paperclip sends no folderId, private', !('folderId' in st) && st.visibility === 'private',
      JSON.stringify(st));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 12. A folder that has gone ───────────────────────────────────────────
  await section('a folder that goes while open gives way to the one above', async () => {
    const p = await open();
    await openF(p, 101);
    await openF(p, 102);
    S.lib.folders = S.lib.folders.filter(f => f.id !== 102);
    S.lib.docs = S.lib.docs.filter(d => d.folderId !== 102);
    await andReload(p, async () => { await p.click('#closeLibrary'); await p.click('#openLibrary'); });
    ok('the drawer is back in the folder above, and says the other is gone, naming nothing',
      JSON.stringify(await crumbs(p)) === JSON.stringify(['Library', 'Sample quotes'])
        && (await line(p)) === 'The folder you had open is no longer in your library.', JSON.stringify([await crumbs(p), await line(p)]));
    // A refusal that says the folder has gone reads the list again.
    S.lib.folders = S.lib.folders.filter(f => f.id !== 101);
    await p.click('#libNewFolder');
    await p.fill('#libNewName', 'Sample late');
    await andReload(p, () => p.click('#libNewSave'));
    ok('  making a folder in one that has gone: the endpoint\'s sentence, then the top',
      (await p.textContent('#libNewMsg')) === 'No such folder.' || (await line(p)) === 'The folder you had open is no longer in your library.');
    ok('  (now at the top)', (await crumbs(p)) === null);
    // An upload into a folder that has gone meanwhile: the endpoint refuses
    // it (404) and the read after it moves the drawer up. The line must still
    // say, in red, that the file was not uploaded.
    await openF(p, 105);
    S.lib.folders = S.lib.folders.filter(f => f.id !== 105);
    S.lib.docs = S.lib.docs.filter(d => d.folderId !== 105);
    const n = S.starts.length;
    await p.setInputFiles('#libFile', { name: 'sample-lost.csv', mimeType: 'text/csv', buffer: Buffer.from('a\n1\n') });
    await p.waitForFunction(() => /not uploaded[\s\S]*no longer in your library/.test(document.getElementById('libLine').textContent), null, { timeout: 6000 }).catch(() => {});
    ok('an upload into a folder that has gone: refused, and the line says the file was not uploaded, then that the folder has gone',
      S.starts[n] && S.starts[n].folderId === 105
        && (await line(p)) === '“sample-lost.csv” was not uploaded. No such folder. The folder you had open is no longer in your library.',
      JSON.stringify(await line(p)));
    ok('  in red', await p.evaluate(() => document.getElementById('libLine').classList.contains('err')));
    ok('  the drawer is back at the top, and nothing was kept', (await crumbs(p)) === null && !S.lib.docs.some(d => d.title === 'sample-lost.csv'));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 13. A document picked on the map ─────────────────────────────────────
  await section('a document picked on the map opens the drawer on the folder that holds it', async () => {
    const p = await open({ drawer: false });
    await p.waitForFunction(() => document.body.classList.contains('has-map'), null, { timeout: 8000 });
    const focusedRow = () => p.evaluate(() => { const li = document.activeElement && document.activeElement.closest('#libList > li'); return li ? li.dataset.key : null; });
    // Shows the Documents card (the keyboard shows it), clicks the title on
    // it, and waits for the drawer to have read the list.
    async function pick(title) {
      await p.evaluate(() => document.activeElement && document.activeElement.blur());
      await p.mouse.move(5, 5);
      await p.locator('button.mn-node.docs').first().focus();
      await p.waitForFunction(t => [...document.querySelectorAll('.mn-card-list button')].some(b => b.textContent.includes(t)), title, { timeout: 4000 });
      await andReload(p, () => p.evaluate(t => [...document.querySelectorAll('.mn-card-list button')].find(b => b.textContent.includes(t)).click(), title));
    }
    await pick('Sample quote 14.pdf');
    ok('a file in "Sample quotes", picked on the map: the drawer opens there, not at the top',
      await p.evaluate(() => document.body.classList.contains('library')) && JSON.stringify(await crumbs(p)) === JSON.stringify(['Library', 'Sample quotes']),
      JSON.stringify(await crumbs(p)));
    ok('  its row is listed, and has the focus', (await rows(p)).some(x => x.key === 'd:202') && (await focusedRow()) === 'd:202', await focusedRow());
    await p.click('#libCrumbs button.lib-crumb:text-is("Library")');
    await p.waitForTimeout(60);
    await openF(p, 104);
    ok('  (the drawer left in "My drafts")', JSON.stringify(await crumbs(p)) === JSON.stringify(['Library', 'My drafts']));
    await p.click('#closeLibrary');
    await pick('Sample price list.pdf');
    ok('a file at the top, picked while the drawer was left in "My drafts": the drawer opens at the top, on it',
      (await crumbs(p)) === null && (await rows(p)).some(x => x.key === 'd:201') && (await focusedRow()) === 'd:201',
      JSON.stringify([await crumbs(p), await focusedRow()]));
    // Moved since the map was drawn: the drawer follows it as the endpoint has it now.
    S.lib.docs.find(d => d.id === 202).folderId = 102;
    await p.click('#closeLibrary');
    await pick('Sample quote 14.pdf');
    ok('a file moved since the map was drawn: the drawer opens where it is now ("2026"), on it',
      JSON.stringify(await crumbs(p)) === JSON.stringify(['Library', 'Sample quotes', '2026']) && (await focusedRow()) === 'd:202',
      JSON.stringify([await crumbs(p), await focusedRow()]));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 14. A listing cut off at its cap ─────────────────────────────────────
  await section('a listing cut off at its cap never calls a folder empty', async () => {
    const p = await open({ truncated: true });
    ok('above the list: only the newest files are listed',
      await p.isVisible('#libEmpty') && (await p.textContent('#libEmpty')) === 'Only the newest 5 files in the library are listed. Older ones are not shown.',
      await p.textContent('#libEmpty'));
    ok('  the list itself as usual', (await rows(p)).some(x => x.key === 'f:101') && (await rows(p)).some(x => x.key === 'd:201'));
    await openF(p, 106);
    ok('a folder with none of the listed files in it is not called empty: older ones may be there',
      (await rows(p)).length === 0 && (await p.textContent('#libEmpty')) === 'Only the newest 5 files in the library are listed, and none of them is here. Older ones may be.',
      await p.textContent('#libEmpty'));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
