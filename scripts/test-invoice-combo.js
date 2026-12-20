#!/usr/bin/env node
'use strict';
/**
 * Combined invoices: one bill for several jobs (Turf).
 *
 * Run: node scripts/test-invoice-combo.js
 *
 * The office bills several jobs on one invoice — the four Hempfield fields,
 * each a job of its own, go out on one $650,000 bill — and had to key the
 * whole of it onto one field, whose Invoiced, Net Profit and Bonus then took
 * the other fields' billing while theirs read nothing billed. A combined
 * invoice is keyed once and shared out over two jobs or more: each job it
 * covers carries its share as an invoice line of its own (p.invoices), with
 * `combo`, the invoice whole, on each share.
 *
 * Checked here, on the code lifted from tracker.html, over a stub server that
 * keeps each job as stored and merges a PATCH into it as the real one does:
 *
 *   - the sharing: by contract to the cent, the shares adding up to the
 *     invoice exactly, a credit shared below zero, a job with no contract
 *     taking nothing, nothing to share by when no job has a contract;
 *   - Save (_invComboSave): this page's saves of the jobs sent first, the jobs
 *     read afresh, and only their invoices written — a colleague's change to
 *     a covered job (its contract, its bid, an invoice of its own) made while
 *     this page held an older copy is kept; a share on each job, the line it
 *     is on recorded; an invoice keyed on one field split across the fields,
 *     keeping its id, or taken off its job where that job is not ticked — an
 *     Invoiced to Date figure too; a change written on every share, its
 *     revision counted; nothing written for one job alone, where a job ticked
 *     has gone, the jobs cannot be read, or the invoice was changed or
 *     deleted elsewhere since it was opened, or the invoice being split
 *     changed, went or was split;
 *   - a save that fails on a job tried once more, then named, with the way
 *     back for a Save and for a Delete; the job list's stamp once, after;
 *   - the lines a save takes off other jobs written only once a share has
 *     landed, each job read again first, so a colleague's invoice saved
 *     there meanwhile stays; a write whose answer was lost, its jobs read
 *     again until a read lands (env.later runs those tries); a deleted job's
 *     marks carried onto the jobs left in hand at once, an invoice changed
 *     there meanwhile kept;
 *   - an older copy of a job saved over a split: the invoice back whole
 *     beside the shares, said on both rows, and Save taking it off — never
 *     a second share beside it, never billed twice;
 *   - Delete: the invoice off every job, and the lump it was split from if an
 *     older copy put that back, marked deleted on each; a share an older copy
 *     puts back afterwards known for a leftover, which Save will not put back;
 *   - the shares out of step (_invComboState, invComboTag), and a name shown
 *     as text, never markup;
 *   - the card (_invBlockHTML with Turf's dialog in reach): a share's boxes
 *     locked, its Edit in place of the ✕; ⇄ and "+ Combined Invoice"; none of
 *     it without edit rights; invSet and invDel leave a share alone;
 *   - Home's Invoiced vs Cost: a combined invoice is one invoice in a row's
 *     count and the totals', on Turf and Paving alike;
 *   - a phone's daily entry does not save its copy of the job over the
 *     server's, on every page.
 */

const fs   = require('fs');
const path = require('path');
const { sliceSource } = require('./lib/fn-source');

const read = f => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8');

let passed = 0, failed = 0;
function check(label, cond, detail) {
  let ok = false, why;
  try { ok = Boolean(cond()); } catch (e) { why = 'threw: ' + e.message; }
  if (ok) { passed++; console.log('  ✓ ' + label); return; }
  failed++;
  if (why === undefined && detail) { try { why = typeof detail === 'function' ? detail() : detail; } catch (e) { why = 'detail threw: ' + e.message; } }
  console.error('  ✗ ' + label + (why ? '  — ' + why : ''));
}
const same  = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clone = v => JSON.parse(JSON.stringify(v));
const tick  = () => new Promise(r => setTimeout(r, 0));

function extractFunction(src, name) {
  const start = src.search(new RegExp(`(?:async )?function ${name}\\(`));
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  for (let j = src.indexOf('{', start); j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`${name} is not closed`);
}
function extractConst(src, name) {
  const m = new RegExp(`const ${name}\\s*=`).exec(src);
  if (!m) throw new Error(`${name} not found`);
  const end = src.slice(m.index).search(/;[ \t]*\r?\n/);
  return src.slice(m.index, m.index + end + 1);
}
const invBlock = src => {
  const a = src.indexOf('/* ── Invoices: what a job billed, and when');
  const b = src.indexOf('function projectCardHTML(p) {');
  if (a < 0 || b < a) throw new Error('invoice block not found');
  return src.slice(a, b);
};
// Turf's combined invoices: from their heading to the Projects tab's draw.
const comboBlock = src => {
  const a = src.indexOf('/* ── Combined invoices: one bill for several jobs');
  const b = src.indexOf('function renderProjectsTab() {', a);
  if (a < 0 || b < a) throw new Error('combined-invoice block not found');
  return src.slice(a, b);
};

/* The server: each job as stored, by id — a job deleted is null there, as
   deleteProject leaves it, and a read hands that null back. A PUT stores it
   whole; a PATCH merges its fields in, as `value || fields` does, and into
   nothing else: a job deleted, or not there at all, answers 404; and into an
   archived job only under the archive the PATCH names (archivedAs), a job
   restored or archived again since answering 409, as the real one does. `fails`
   maps a job id to how many of its PATCHes fail; `lose`, to how many land
   with their answer lost on the way back — the connection gone; `readFails`
   fails every read while set, `readFailsNext` the next that many. */
function makeServer(jobs) {
  return { blobs: Object.fromEntries(jobs.map(p => [p.id, clone(p)])), fails: {}, lose: {}, readFails: false, readFailsNext: 0, log: [],
           at: {}, t0: Date.now(), sentOn: [] };
}
/* A job's version as the stub server hands it out (a read with versions=1,
   a save's answer): of what it holds, so a colleague's change made here by
   hand moves it as a save would. A PATCH naming another (baseVersion) is a
   Conflict, as the real one answers. */
const verOf = b => { const t = JSON.stringify(b === undefined ? null : b); let h = 0; for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0; return 'h' + (h >>> 0).toString(36) + '.' + t.length; };
/* The page's invoice code and Turf's combined invoices over a stub of what
   they read besides, the page's jobs its own copies of the server's.
   `env`: perm, server, the page's jobs (else copies of the server's),
   whether they have loaded, the DOM's elements by id, confirm's answer, the
   saves of the page's waiting out their pause and out, by job. */
function load(env = {}) {
  const src = read('tracker.html');
  // The job saves (G1b): the block's queue orders each job's saves, the
  // combined invoice's among them; it keeps the saves out (_bidSavesOut) and
  // the messages it shows (here, in the log). Its minute timer held; no job
  // is filed or drawn here.
  const jobSaves = /\/\* ══ JOB SAVES: begin/.test(src);
  const jobCode = !jobSaves ? '' : [
    'const setInterval = () => 0, _fctSessionOver = () => false; let _loggingOut = false;',
    'const _biSavePending = {}, _biSaveTimers = {};',
    'function _jobFileAs() {} function _jobRedraw() {} function _bidTakeMarks() {}',
    extractFunction(src, '_keepaliveTake'), extractConst(src, '_JOB_KEY'),
    sliceSource(src, '/* ══ JOB SAVES: begin', '/* ══ JOB SAVES: end', "tracker.html's job saves block"),
    extractFunction(src, '_jobSaveResent'),
    '_jobNotice = (key, text) => hooks.notice(key, text); _jobNoticeClear = () => {};',
    'Object.assign(_bidSavesOut, __out);',
  ].join('\n');
  // Each scan of every job's invoices for one combined invoice, counted.
  const code = [jobCode, invBlock(src), comboBlock(src), extractFunction(src, 'fmt'), extractFunction(src, '_dailySortDate'),
                extractFunction(src, 'escJs'), extractConst(src, '_cbEsc')].join('\n\n')
    .replace(/function _invComboPieces\(cid, jobs = projectsList\) \{/, m => m + ' hooks.scans++;');
  const server = env.server || makeServer([]);
  const log = { order: [], banners: [], alerts: [], asked: [], refused: [], stamps: 0, notices: [] };
  const els = env.els || {};
  let n = 0;
  const box = { projects: env.projects || Object.values(server.blobs).map(clone), loaded: env.loaded !== false,
                archived: env.archived || [] };
  const out = env.out || {};
  const timers = env.timers || {};
  const api = new Function('perm', 'box', 'document', 'uid', 'confirm', 'alert', 'CSS', 'dailyRowCost', '_unloadedSaveRefused',
                           'window', 'localStorage', '__out', '_saveProjTimers', 'hooks', 'setTimeout', 'fetch', 'clearTimeout', `
    let projectsList = box.projects;
    let archivedProjects = box.archived;
    let _projectsLoaded = box.loaded;
    let _projSaveSeq = 0;
    const PROJECTS_KEY = 'fct_projects@T', API_BASE = '/api', fctToken = 't';
    const getProj = id => projectsList.find(p => p.id === id);
    const saveProject = id => hooks.saveProject(id);
    const _projBlob = p => { const { dailyRows, _drFullLoaded, ...b } = p; return b; };
    ${jobSaves ? '' : 'const _bidSavesOut = __out;\n    const _bidSaveOut = (id, pr) => hooks.saveOut(id, pr);'}
    const _putProjectThenRenamedLines = (id, p, opts) => hooks.put(id, p, opts);
    const saveProjectIndex = () => hooks.stamp();
    const _showSaveError = (auth, msg) => hooks.banner(msg);
    const apiBatchGetChecked = (keys, o) => hooks.read(keys, o);
    // The jobs read again whole, as the jobs poll reads them (env.loadFails:
    // the read failing); the redraw after; this page's saves out.
    // env.loadHold: the read held after the jobs are taken in, as the real
    // one awaits its daily rows after its last check.
    const loadProjects = async () => {
      hooks.loads++;
      if (hooks.loadFails()) return false;
      projectsList = hooks.fromServer();
      if (hooks.loadHold()) await hooks.loadHold();
      return true;
    };
    const _redrawJobFigures = () => { hooks.redraws++; };
    let activeTab = 'home';
    const _projSavesPending = () => Object.keys(_saveProjTimers).length > 0 || Object.values(_bidSavesOut).some(set => set && set.size > 0);
    ${code}
    return { _invComboShares, _invComboSave, _invComboDelete, _invComboState, _invComboPieces, _invComboFromOf, invComboTag,
             invComboSplit, _invComboDeletedFrom: typeof _invComboDeletedFrom === 'function' ? _invComboDeletedFrom : null,
             _invComboCarryMarks: typeof _invComboCarryMarks === 'function' ? _invComboCarryMarks : null,
             _invComboMemoized: typeof _invComboMemoized === 'function' ? _invComboMemoized : null,
             scans: () => hooks.scans,
             unsure: () => (typeof _invComboUnsure === 'object' ? [..._invComboUnsure.keys()].sort() : null),
             _invComboReload: typeof _invComboReload === 'function' ? _invComboReload : null,
             loads: () => hooks.loads, redraws: () => hooks.redraws,
             _invComboSiblings, _invComboContract, _invBlockHTML, _invLines, _invTotal, invSet, invDel,
             seq: () => _projSaveSeq, saving: () => _invComboSaving, jobs: () => projectsList,
             setJobs: list => { projectsList = list; }, setLoaded: v => { _projectsLoaded = v; },
             archived: () => archivedProjects, setArchived: list => { archivedProjects = list; },
             outs: () => _bidSavesOut };`)(
    env.perm || { canEdit: true }, box,
    { getElementById: id => els[id] || null, get activeElement() { return env.active || null; }, body: {}, querySelector: () => (env.dialogOpen ? {} : null),
      addEventListener: () => {}, visibilityState: 'visible' },
    () => 'new' + (++n),
    m => { log.asked.push(m); return env.confirm === undefined ? true : env.confirm; },
    m => log.alerts.push(m),
    { escape: s => String(s) },
    r => Number(r.cost) || 0,
    what => log.refused.push(what),
    { addEventListener: (type, fn) => { if (type === 'beforeunload') log.unload = fn; } },
    { setItem: () => {} },
    out, timers,
    {
      scans: 0, loads: 0, redraws: 0,
      loadFails: () => !!env.loadFails, loadHold: () => env.loadHold || null,
      fromServer: () => Object.values(server.blobs).filter(b => b && typeof b === 'object' && !Array.isArray(b)).map(clone),
      saveProject: id => log.order.push('saveProject:' + id),
      saveOut: (id, pr) => { const set = out[id] || (out[id] = new Set()); set.add(pr); Promise.resolve(pr).then(() => set.delete(pr), () => set.delete(pr)); return pr; },
      put: (id, p) => { log.order.push('put:' + id); server.blobs[id] = clone(p); server.at[id] = Date.now(); return Promise.resolve(true); },
      notice: (key, text) => log.notices.push([key, text]),
      stamp: () => { log.stamps++; log.order.push('stamp'); },
      banner: m => log.banners.push(m),
      read: (keys, o) => {
        log.order.push('read:' + keys.map(k => k.replace('fct_project_', '')).sort().join(','));
        if (server.readFails) return Promise.resolve({ ok: false, values: {} });
        if (server.readFailsNext > 0) { server.readFailsNext--; return Promise.resolve({ ok: false, values: {} }); }
        const values = {};
        keys.forEach(k => { const b = server.blobs[k.replace('fct_project_', '')]; if (b !== undefined) values[k] = clone(b); });
        // With versions=1: each job's version, and how long before the read it
        // was last written.
        const versions = {}, ages = {};
        if (o && o.versions) keys.forEach(k => { const id = k.replace('fct_project_', ''); versions[k] = verOf(server.blobs[id]); ages[k] = Date.now() - (server.at[id] || server.t0); });
        // What lands on the server between this read and the writes after it.
        if (env.afterRead) { const f = env.afterRead; env.afterRead = null; f(); }
        return Promise.resolve(o && o.versions ? { ok: true, values, versions, ages } : { ok: true, values });
      },
    },
    // The retry's pause, not waited out here; what lands on the server in it.
    // A wait of ten seconds or more — the jobs read again after a lost answer
    // (_invComboRecheck) — waits in env.later for a check to run it (later()).
    (fn, ms) => {
      if (ms >= 10000) { const w = () => fn(); w.ms = ms; w.id = 'later' + (++n); (env.later || (env.later = [])).push(w); return w.id; }
      return globalThis.setTimeout(() => { if (env.onPause) { const f = env.onPause; env.onPause = null; f(); } fn(); }, 0);
    },
    (url, init) => {
      const id = decodeURIComponent(String(url).replace(/^.*\/data\/fct_project_/, '').split('?')[0]);
      log.order.push('patch:' + id);
      const body = JSON.parse(init.body);
      server.log.push({ id, fields: body.fields, ...(body.archivedAs !== undefined ? { archivedAs: body.archivedAs } : {}) });
      // The version the PATCH was sent on (G1b): written only on it.
      if (body.baseVersion !== undefined) server.sentOn.push({ id, baseVersion: body.baseVersion, stored: verOf(server.blobs[id]) });
      if (server.fails[id] > 0) { server.fails[id]--; return Promise.resolve({ ok: false, status: 500 }); }
      const b = server.blobs[id];
      if (!b || typeof b !== 'object' || Array.isArray(b)) return Promise.resolve({ ok: false, status: 404 });
      if (b.archived === true ? body.archivedAs !== b.archivedAt : !!body.archivedAs) {
        return Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve({ error: 'Archived' }) });
      }
      if (body.baseVersion && body.baseVersion !== verOf(b)) {
        return Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve({ error: 'Conflict' }) });
      }
      Object.assign(b, clone(JSON.parse(init.body).fields));
      server.at[id] = Date.now();
      if (server.lose[id] > 0) { server.lose[id]--; return Promise.reject(new TypeError('Failed to fetch')); }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, version: verOf(b) }) });
    },
    id => {
      if (typeof id === 'string' && id.startsWith('later')) { if (env.later) env.later = env.later.filter(w => w.id !== id); return; }
      globalThis.clearTimeout(id);
    });
  // The saves out: the block's own where the page has the job saves.
  return Object.assign(api, { log, els, out: jobSaves ? api.outs() : out, timers, server, env });
}

const jobs4 = () => [
  { id: 'bb', 'project-name': 'Hempfield Baseball', site: 'Hempfield', status: 'In Progress', 'revised-amount': '1000000', invoices: [] },
  { id: 'sb', 'project-name': 'Hempfield Softball', site: ' hempfield ', status: 'Complete', 'contract-amount': '1500000', invoices: [] },
  { id: 'sc', 'project-name': 'Hempfield Soccer', site: 'Hempfield', status: 'Awarded', 'contract-value': '500000' },
  { id: 'fb', 'project-name': 'Hempfield Football', site: 'Hempfield', status: 'Bidding', 'contract-amount': '2000000', invoices: [] },
  { id: 'wh', 'project-name': 'Woodland Hills', site: '', status: 'Complete', 'contract-amount': '900000', invoices: [] },
];
const F = (o = {}) => ({ date: '', number: '', note: '', total: 0, by: 'contract', ...o });
// A new combined invoice's dialog state, copied for each save (`{ ...NEW }`):
// a save writes its id and its copies into the state it is given.
const NEW = Object.freeze({ mode: 'new', projId: 'bb', lineId: '', cid: '', base: null, goneBase: null, src: null, by: 'contract' });
// What the server bills, over the jobs.
const billed = S => Object.values(S.blobs).reduce((s, b) => s + (!b || typeof b !== 'object' ? 0
  : Array.isArray(b.invoices) ? b.invoices.reduce((t, l) => t + (parseFloat(l.amount) || 0), 0) : (parseFloat(b.invoiced) || 0)), 0);
// An edit's dialog state, as _invComboOpenSaved fills it, over the page's state.
const editOf = (I, projId, lineId) => {
  const l = (I.jobs().find(p => p.id === projId).invoices || []).find(x => x.id === lineId);
  const st = I._invComboState(l.combo.id);
  return { mode: 'edit', projId, lineId, cid: l.combo.id, src: null, by: st.combo.by,
           base: { rev: st.combo.rev, at: st.combo.at }, goneBase: st.gone ? { rev: st.gone.rev, at: st.gone.at } : null };
};
// The page reading its jobs again from the server: what the poll does — a
// job deleted there (null) left out.
const reread = I => I.setJobs(Object.values(I.server.blobs).filter(b => b && typeof b === 'object' && !Array.isArray(b)).map(clone));
// The waits of ten seconds and more the page has set (env.later), run — one
// round: each may set the next.
const later = async I => { const fns = (I.env.later || []).splice(0); for (const f of fns) await f(); return fns.length; };

// The harness, for scripts/test-invoice-combo-sweep.js; the checks below run
// only when this file is run itself.
module.exports = { load, makeServer, jobs4, F, NEW, billed, editOf, reread, later, clone, same };
if (require.main === module) (async () => {
// ── The sharing ─────────────────────────────────────────────────────────────
console.log('\n══════════ sharing by contract, to the cent ══════════');
{
  const I = load();
  check('$650,000 over contracts of $1,000,000 and $1,500,000 is $260,000 and $390,000',
    () => same(I._invComboShares(650000, [1000000, 1500000]), [260000, 390000]), () => JSON.stringify(I._invComboShares(650000, [1000000, 1500000])));
  check('$100 in three equal parts: the cent left over goes to the first, and they add up to $100',
    () => same(I._invComboShares(100, [1, 1, 1]), [33.34, 33.33, 33.33]), () => JSON.stringify(I._invComboShares(100, [1, 1, 1])));
  check('a credit is shared the same way, every part below zero',
    () => same(I._invComboShares(-100, [1, 1, 1]), [-33.34, -33.33, -33.33]), () => JSON.stringify(I._invComboShares(-100, [1, 1, 1])));
  check('a job with no contract takes nothing, and the rest take it all', () => same(I._invComboShares(100, [0, 3, 1]), [0, 75, 25]));
  check('a contract below zero counts as none', () => same(I._invComboShares(10, [-5, 1]), [0, 10]));
  check('nothing to share by when no job has a contract', () => I._invComboShares(650000, [0, 0]) === null && I._invComboShares(5, []) === null);
  check('no part is minus zero', () => I._invComboShares(-0.001, [1, 1]).every(v => !Object.is(v, -0)));
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let bad = '';
  for (let k = 0; k < 3000 && !bad; k++) {
    const total = Math.round((rnd() - 0.2) * 1e8) / 100;
    const ws = Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => (rnd() < 0.15 ? 0 : Math.round(rnd() * 1e9) / 100));
    const parts = I._invComboShares(total, ws);
    if (!ws.some(w => w > 0)) { if (parts !== null) bad = `${total} ${ws}: not null`; continue; }
    const sum = parts.reduce((s, x) => s + Math.round(x * 100), 0);
    if (sum !== Math.round(total * 100)) bad = `${total} over ${ws}: adds up to ${sum / 100}`;
    else if (parts.some(x => Math.abs(Math.round(x * 100) - x * 100) > 1e-6)) bad = `${total} over ${ws}: a part is not whole cents`;
    else if (parts.some((x, i) => ws[i] <= 0 && x !== 0)) bad = `${total} over ${ws}: a job with no contract takes some`;
    else if (parts.some(x => x && Math.sign(x) !== Math.sign(total))) bad = `${total} over ${ws}: a part of the wrong sign`;
    else {
      const W = ws.reduce((s, w) => s + (w > 0 ? w : 0), 0);
      const far = parts.findIndex((x, i) => Math.abs(x * 100 - Math.round(total * 100) * (ws[i] > 0 ? ws[i] : 0) / W) > 1 + 1e-6);
      if (far >= 0) bad = `${total} over ${ws}: part ${far} is more than a cent off its share`;
    }
  }
  check('3,000 totals and contracts of every shape: whole cents, the total\'s sign, adding up to it, each within a cent of its share', () => !bad, () => bad);
  const J = jobs4(), L = load({ projects: J });
  check('the jobs on a Site, its own left out, by name, whatever their status; the Site read without case or extra spaces',
    () => same(L._invComboSiblings(J[0]).map(p => p.id), ['fb', 'sc', 'sb']) && same(L._invComboSiblings(J[4]), []));
  check('a job\'s contract: revised, else original, else the card\'s contract value',
    () => [J[0], J[1], J[2]].map(L._invComboContract).join() === '1000000,1500000,500000');
}

// ── Save ────────────────────────────────────────────────────────────────────
console.log('\n══════════ Save ══════════');
{
  const S = makeServer(jobs4());
  const I = load({ server: S });
  // While this page held its copies, a colleague changed Soccer: its contract,
  // its bid, and an invoice of its own.
  Object.assign(S.blobs.sc, { 'revised-amount': '550000', bidItems: [{ id: 'b1', quantity: 14 }],
                              invoices: [{ id: 'S-12', date: '2026-04-30', amount: '12000', number: 'S-12', note: '' }], invoiced: '12000' });
  const seq0 = I.seq();
  const pending = I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 260000 }, { id: 'sc', amount: 130000 }],
    F({ date: '2026-05-01', number: '1042', note: 'Pay app 3', total: 650000 }));
  check('Save: the jobs count as saving at once, and the reads out are overtaken', () => I.saving() === 1 && I.seq() > seq0);
  const res = await pending;
  const [bb, sb, sc] = ['bb', 'sb', 'sc'].map(id => S.blobs[id]);
  check('a new combined invoice: on the server, a share on each job ticked, of the share it was given',
    () => res.done && bb.invoices.length === 1 && sb.invoices.length === 1 && bb.invoices[0].amount === '260000' && sb.invoices[0].amount === '260000'
      && sc.invoices.some(l => l.combo && l.amount === '130000'), () => JSON.stringify({ res, bb: bb.invoices, sb: sb.invoices, sc: sc.invoices }));
  const a = bb.invoices[0], s2 = sb.invoices[0];
  check('  each with the invoice\'s date, number and note, and the invoice whole, the line each share is on recorded',
    () => [a, s2].every(l => l.date === '2026-05-01' && l.number === '1042' && l.note === 'Pay app 3')
      && a.combo.id === s2.combo.id && a.combo.total === '650000' && a.combo.rev === 1 && a.combo.by === 'contract'
      && same(a.combo.jobs.map(j => [j.id, j.amount, j.line]), [['bb', '260000', a.id], ['sb', '260000', s2.id], ['sc', '130000', sc.invoices.find(l => l.combo).id]]),
    () => JSON.stringify(a.combo));
  check('  a colleague\'s change to Soccer, made while this page held an older copy, kept: its contract, its bid, its own invoice',
    () => sc['revised-amount'] === '550000' && same(sc.bidItems, [{ id: 'b1', quantity: 14 }]) && sc.invoices[0].id === 'S-12'
      && sc.invoices.length === 2 && sc.invoiced === '142000', () => JSON.stringify(sc));
  check('  only the jobs\' invoices written — a PATCH of invoices, Invoiced to Date — never a job whole',
    () => !I.log.order.some(x => x.startsWith('put:')) && S.log.every(x => same(Object.keys(x.fields).sort(), ['invoiced', 'invoices'])), () => JSON.stringify(I.log.order));
  check('  read, then written, then the job list\'s stamp once', () => same(I.log.order, ['read:bb,sb,sc', 'patch:bb', 'patch:sb', 'patch:sc', 'stamp']),
    () => JSON.stringify(I.log.order));
  // The job saves (G1b): each written on the version the dialog read of it.
  if (/\/\* ══ JOB SAVES: begin/.test(read('tracker.html'))) {
    check('  each job\'s PATCH on the version the dialog\'s read had of it', () => S.sentOn.length === 3 && S.sentOn.every(x => x.baseVersion === x.stored),
      () => JSON.stringify(S.sentOn));
  }
  const pg = id => I.jobs().find(p => p.id === id);
  check('  the page takes in what the server now holds: each job\'s invoices, Soccer\'s own with its share',
    () => same(pg('sc').invoices, sc.invoices) && pg('sc').invoiced === '142000' && same(pg('bb').invoices, bb.invoices), () => JSON.stringify(pg('sc')));
  check('  and nothing else of a job: the page\'s copy is for the poll to bring in', () => pg('sc')['revised-amount'] === undefined);
  check('  the line on the job it was opened from is said, for the focus', () => res.lineId === a.id);
  check('  nothing counts as saving once it has landed, no banner', () => I.saving() === 0 && I.log.banners.length === 0 && (I.out.bb || new Set()).size === 0);
  check('  and its shares are in step', () => I._invComboState(a.combo.id).problems.length === 0);

  // Edit: the total, a job added, the way of sharing.
  I.log.order.length = 0;
  const ids = [a.id, s2.id];
  const res2 = await I._invComboSave(editOf(I, 'sb', s2.id), [{ id: 'sb', amount: 300000 }, { id: 'bb', amount: 300000 }, { id: 'fb', amount: 100000 }],
    F({ date: '2026-05-02', number: '1042A', total: 700000, by: 'hand' }));
  const fb = S.blobs.fb;
  check('a change: every share written again on its own line, a job added given a share, a job left out losing its own',
    () => res2.done && bb.invoices.length === 1 && sb.invoices.length === 1 && fb.invoices.length === 1
      && bb.invoices[0].id === ids[0] && sb.invoices[0].id === ids[1] && bb.invoices[0].amount === '300000' && fb.invoices[0].amount === '100000'
      && same(sc.invoices.map(l => l.id), ['S-12']) && sc.invoiced === '12000',
    () => JSON.stringify([bb.invoices, sb.invoices, fb.invoices, sc.invoices]));
  check('  with the new date, number, note and way of sharing, at its next revision, the jobs in the order shown',
    () => [bb, sb, fb].every(p => p.invoices[0].date === '2026-05-02' && p.invoices[0].number === '1042A' && p.invoices[0].combo.by === 'hand'
      && p.invoices[0].combo.total === '700000' && p.invoices[0].combo.rev === 2)
      && same(sb.invoices[0].combo.jobs.map(j => j.id), ['sb', 'bb', 'fb']));
  check('  read over every job it covered or will cover', () => I.log.order[0] === 'read:bb,fb,sb,sc', () => JSON.stringify(I.log.order));

  // Changed on another computer since it was opened: nothing written.
  const stale = editOf(I, 'bb', ids[0]);
  S.blobs.bb.invoices[0].combo.rev = 3;   // a colleague's change landed first
  const before = JSON.stringify(S.blobs);
  const res3 = await I._invComboSave(stale, [{ id: 'bb', amount: 1 }, { id: 'sb', amount: 1 }], F({ total: 2, by: 'hand' }));
  check('changed on another computer since it was opened, as the server\'s copy shows: nothing written',
    () => res3.stop === 'changed' && JSON.stringify(S.blobs) === before, () => JSON.stringify(res3));
  check('  and the page takes in the newer copy, to show it again', () => I.jobs().find(p => p.id === 'bb').invoices[0].combo.rev === 3);

  // One job alone: no combined invoice.
  const res4 = await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 5 }], F({ total: 5 }));
  check('one job alone is no combined invoice: nothing read, nothing written', () => res4.stop === 'one' && JSON.stringify(S.blobs) === before);
}
{
  // What stands in the way.
  const S = makeServer(jobs4());
  const I = load({ server: S });
  const before = JSON.stringify(S.blobs);
  S.blobs.sb = null;   // a colleague deleted Softball
  const r1 = await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 50 }, { id: 'sb', amount: 50 }], F({ total: 100 }));
  check('a job ticked that the server no longer holds: nothing written, the job named, never put back',
    () => r1.stop === 'gone' && same(r1.gone, ['sb']) && S.blobs.sb === null && JSON.stringify(S.blobs.bb) === JSON.stringify(JSON.parse(before).bb)
      && !I.log.order.some(x => /^(put|patch)/.test(x)), () => JSON.stringify([r1, I.log.order]));
  S.readFails = true;
  const r2 = await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 50 }, { id: 'fb', amount: 50 }], F({ total: 100 }));
  check('the jobs cannot be read: nothing written', () => r2.stop === 'read' && !I.log.order.some(x => /^(put|patch)/.test(x)) && I.saving() === 0);
  S.readFails = false;
  I.setLoaded(false);
  const r3 = await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 50 }, { id: 'fb', amount: 50 }], F({ total: 100 }));
  check('the jobs not loaded from the server: nothing read or written, and the page says why', () => r3.stop === 'unloaded' && same(I.log.refused, ['jobs']));
  I.setLoaded(true);
  const ro = load({ server: S, perm: { canEdit: false } });
  const r4 = await ro._invComboSave({ ...NEW }, [{ id: 'bb', amount: 50 }, { id: 'fb', amount: 50 }], F({ total: 100 }));
  check('without edit rights: nothing read or written', () => r4.stop === 'perm' && ro.log.order.length === 0);
}

// ── The saves ───────────────────────────────────────────────────────────────
console.log('\n══════════ the saves ══════════');
{
  // A save of Softball's already out, and one of Baseball's waiting out its pause.
  const S = makeServer(jobs4());
  let land;
  const earlier = new Promise(r => { land = r; });
  const out = { sb: new Set([earlier]) };
  let fired = false;
  const timers = { bb: setTimeout(() => { fired = true; }, 50) };
  const I = load({ server: S, out, timers });
  I.jobs().find(p => p.id === 'bb').notes = 'typed on this page';
  const pending = I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 1 }, { id: 'sb', amount: 1 }], F({ total: 2, by: 'hand' }));
  await tick(); await tick();
  check('this page\'s save of a job waiting out its pause is sent first, whole, as it was to be',
    () => same(I.log.order, ['put:bb']) && S.blobs.bb.notes === 'typed on this page' && !('bb' in timers), () => JSON.stringify(I.log.order));
  check('  and nothing is read until its save already out has landed: read before, the server\'s copy lacked it', () => !I.log.order.some(x => x.startsWith('read')));
  land();
  await pending;
  check('  once it has, the jobs are read, written, and stamped once', () => same(I.log.order, ['put:bb', 'read:bb,sb', 'patch:bb', 'patch:sb', 'stamp']),
    () => JSON.stringify(I.log.order));
  await new Promise(r => setTimeout(r, 70));
  check('  and the paused save never fires on its own', () => fired === false);
}
{
  const S = makeServer(jobs4());
  S.fails.sb = 1;
  const I = load({ server: S });
  const res = await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 1 }, { id: 'sb', amount: 1 }], F({ total: 2, by: 'hand' }));
  check('a job whose save fails once is tried again, and lands: no banner',
    () => res.done && same(res.failed, []) && I.log.order.filter(x => x === 'patch:sb').length === 2 && S.blobs.sb.invoices.length === 1 && I.log.banners.length === 0,
    () => JSON.stringify(I.log.order));
}
{
  const S = makeServer(jobs4());
  S.fails.sb = 2;
  const I = load({ server: S });
  const res = await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 1 }, { id: 'sb', amount: 1 }], F({ total: 2, by: 'hand' }));
  check('a job whose save fails twice is named, with the way back for a Save', () => same(res.failed, ['sb']) && I.log.banners.length === 1
    && /did not save on Hempfield Softball\. Reload the page: its shares show as out of step, and Edit, then Save, on any of them puts them right\./.test(I.log.banners[0]),
    () => JSON.stringify(I.log.banners));
  check('  the stamp still goes, once', () => I.log.stamps === 1);
  const e = { preventDefault() { this.asked = true; } };
  I.log.unload(e);
  check('  leaving the page once it has landed is not asked about', () => !e.asked);
}
{
  const S = makeServer(jobs4());
  let land;
  const out = { bb: new Set([new Promise(r => { land = r; })]) };
  const I = load({ server: S, out });
  const pending = I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 1 }, { id: 'sb', amount: 1 }], F({ total: 2, by: 'hand' }));
  const e = { preventDefault() { this.asked = true; } };
  I.log.unload(e);
  check('leaving the page with a combined save still out: asked first', () => e.asked === true);
  land();
  await pending;
}

// ── An older copy of a job over a split ─────────────────────────────────────
console.log('\n══════════ an older copy over a split ══════════');
const lumpOn = jobs => { jobs[0].invoices = [{ id: 'L1', date: '2026-04-15', amount: '650000', number: '77', note: 'all fields' }]; return jobs; };
const SPLIT = Object.freeze({ mode: 'split', projId: 'bb', lineId: 'L1', cid: '', base: null, goneBase: null, by: 'contract',
                src: Object.freeze({ amount: '650000', date: '2026-04-15', number: '77', note: 'all fields' }) });
{
  // Ticked: Baseball keeps the lump's line as its share.
  const S = makeServer(lumpOn(jobs4()));
  const I = load({ server: S });
  const res = await I._invComboSave({ ...SPLIT }, [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }], F({ date: '2026-04-15', number: '77', note: 'all fields', total: 650000 }));
  const share = S.blobs.bb.invoices[0];
  check('⇄ split, Baseball ticked: the lump stays on Baseball as its share, keeping its id, the split\'s source recorded',
    () => res.done && res.lineId === 'L1' && share.id === 'L1' && share.amount === '260000' && same(share.combo.from, { job: 'bb', line: 'L1' })
      && S.blobs.sb.invoices[0].amount === '390000' && billed(S) === 650000, () => JSON.stringify(S.blobs.bb));
  // A colleague's page, holding Baseball from before the split, saves it whole.
  S.blobs.bb.invoices = [{ id: 'L1', date: '2026-04-15', amount: '650000', number: '77', note: 'all fields' }];
  reread(I);
  const st = I._invComboState(share.combo.id);
  check('  an older copy of Baseball saved over it: the lump back whole, said, not taken for a missing share',
    () => billed(S) === 1040000 && st.problems.some(p => /Hempfield Baseball carries the invoice whole, \$650,000\.00, where its share of \$260,000\.00 belongs/.test(p)),
    () => JSON.stringify(st.problems));
  const pj = I.jobs().find(p => p.id === 'bb');
  check('  its own row says so, and its ⇄ will not split it again', () => /back here whole/.test(I.invComboTag(pj, pj.invoices[0])) && I._invComboFromOf(pj, pj.invoices[0]) === share.combo.id);
  const s2 = I.jobs().find(p => p.id === 'sb').invoices[0];
  const res2 = await I._invComboSave(editOf(I, 'sb', s2.id), [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }], F({ date: '2026-04-15', number: '77', note: 'all fields', total: 650000 }));
  check('  Save from Softball: the lump\'s line made Baseball\'s share again — no second share beside it, billed once',
    () => res2.done && same(S.blobs.bb.invoices.map(l => [l.id, l.amount, !!l.combo]), [['L1', '260000', true]]) && billed(S) === 650000
      && I._invComboState(share.combo.id).problems.length === 0, () => JSON.stringify(S.blobs.bb.invoices));
}
{
  // Not ticked: the lump leaves Baseball.
  const S = makeServer(lumpOn(jobs4()));
  const I = load({ server: S });
  await I._invComboSave({ ...SPLIT }, [{ id: 'sb', amount: 487500 }, { id: 'sc', amount: 162500 }], F({ date: '2026-04-15', number: '77', total: 650000 }));
  check('⇄ split onto other fields, Baseball not ticked: the lump leaves it, billed once', () => same(S.blobs.bb.invoices, []) && S.blobs.bb.invoiced === '' && billed(S) === 650000);
  const cid = S.blobs.sb.invoices[0].combo.id;
  S.blobs.bb.invoices = [{ id: 'L1', date: '2026-04-15', amount: '650000', number: '77', note: '' }];
  S.blobs.bb.invoiced = '650000';
  reread(I);
  const st = I._invComboState(cid);
  check('  an older copy of Baseball puts the lump back: said, beside the shares',
    () => st.problems.some(p => /Hempfield Baseball still carries the invoice it was split from, \$650,000\.00, beside the shares/.test(p)), () => JSON.stringify(st.problems));
  const s2 = I.jobs().find(p => p.id === 'sb').invoices[0];
  const res = await I._invComboSave(editOf(I, 'sb', s2.id), [{ id: 'sb', amount: 487500 }, { id: 'sc', amount: 162500 }], F({ date: '2026-04-15', number: '77', total: 650000 }));
  check('  Save from Softball takes it off Baseball again, reading Baseball though it carries no share',
    () => res.done && same(S.blobs.bb.invoices, []) && billed(S) === 650000 && I._invComboState(cid).problems.length === 0, () => JSON.stringify(S.blobs.bb));
}
{
  // An Invoiced to Date figure: the job keyed in before invoices had lines.
  const S = makeServer(jobs4());
  delete S.blobs.bb.invoices;
  S.blobs.bb.invoiced = '650000';
  const I = load({ server: S });
  const st = { ...SPLIT, lineId: 'invoiced-to-date', src: { amount: '650000', date: '', number: '', note: '' } };
  const res = await I._invComboSave(st, [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }], F({ total: 650000 }));
  check('an Invoiced to Date figure split: written out as a line, which becomes the job\'s share',
    () => res.done && same(S.blobs.bb.invoices.map(l => [l.id, l.amount, !!l.combo]), [['invoiced-to-date', '260000', true]]) && S.blobs.bb.invoiced === '260000',
    () => JSON.stringify(S.blobs.bb));
  const S2 = makeServer(jobs4());
  delete S2.blobs.bb.invoices;
  S2.blobs.bb.invoiced = '650000';
  const I2 = load({ server: S2 });
  await I2._invComboSave(st, [{ id: 'sb', amount: 390000 }, { id: 'sc', amount: 260000 }], F({ total: 650000 }));
  check('  and onto other fields, its job not ticked: the figure leaves its job, not counted twice',
    () => same(S2.blobs.bb.invoices, []) && S2.blobs.bb.invoiced === '' && billed(S2) === 650000, () => JSON.stringify(S2.blobs.bb));
}
{
  // The invoice being split changed, or went, on another computer while the dialog was open.
  const S = makeServer(lumpOn(jobs4()));
  const I = load({ server: S });
  S.blobs.bb.invoices[0].amount = '700000';
  const before = JSON.stringify(S.blobs);
  const r1 = await I._invComboSave({ ...SPLIT }, [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }], F({ total: 650000 }));
  check('the invoice being split changed on another computer: nothing written, shown again', () => r1.stop === 'source-changed' && JSON.stringify(S.blobs) === before);
  S.blobs.bb.invoices = [];
  const r2 = await I._invComboSave({ ...SPLIT }, [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }], F({ total: 650000 }));
  check('  or deleted there: nothing written', () => r2.stop === 'source-gone' && same(S.blobs.bb.invoices, []) && same(S.blobs.sb.invoices, []));
}

// ── Delete ──────────────────────────────────────────────────────────────────
console.log('\n══════════ Delete ══════════');
{
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 200 }, { id: 'sb', amount: 300 }, { id: 'fb', amount: 500 }], F({ date: '2026-02-03', number: 'X9', total: 1000, by: 'hand' }));
  S.blobs.bb.invoices.push({ id: 'keep', date: '', amount: '5', number: '', note: '' });
  reread(I);
  const cid = S.blobs.bb.invoices[0].combo.id;
  const share = clone(S.blobs.sb.invoices[0]);
  const no = load({ server: S, confirm: false });
  const r0 = await no._invComboDelete(editOf(no, 'bb', S.blobs.bb.invoices[0].id));
  check('Delete asks first, naming the invoice, its amount, its date and how many jobs; No leaves it',
    () => r0.stop === 'asked' && /invoice X9 for \$1,000\.00 dated 02\/03\/2026 from all 3 jobs/.test(no.log.asked[0] || '') && S.blobs.bb.invoices.length === 2,
    () => JSON.stringify(no.log.asked));
  I.log.order.length = 0;
  const r1 = await I._invComboDelete(editOf(I, 'bb', S.blobs.bb.invoices[0].id));
  check('Yes: off every job on the server, the job\'s other invoices left, marked deleted on each',
    () => r1.done && same(S.blobs.bb.invoices.map(l => l.id), ['keep']) && same(S.blobs.sb.invoices, []) && same(S.blobs.fb.invoices, [])
      && S.blobs.bb.invoiced === '5' && ['bb', 'sb', 'fb'].every(id => S.blobs[id].invoiceCombosGone[cid].rev === 2), () => JSON.stringify(S.blobs.bb));
  check('  read, then each job\'s invoices written, then the stamp', () => I.log.order[0] === 'read:bb,fb,sb'
    && same(I.log.order.slice(1, 4).sort(), ['patch:bb', 'patch:fb', 'patch:sb']) && I.log.order[4] === 'stamp' && I.log.order.length === 5,
    () => JSON.stringify(I.log.order));
  // An older copy of Softball, saved since by a page that held it, puts its share back.
  S.blobs.sb.invoices = [share];
  reread(I);
  const st = I._invComboState(cid);
  check('a share an older copy puts back after the Delete: known for a leftover', () => st.deleted && /deleted on another computer/.test(st.problems[0]), () => JSON.stringify(st));
  check('  its row says to take it off', () => /Left over from a deleted combined invoice/.test(I.invComboTag(I.jobs().find(p => p.id === 'sb'), I.jobs().find(p => p.id === 'sb').invoices[0])));
  const r2 = await I._invComboSave(editOf(I, 'sb', share.id), [{ id: 'bb', amount: 200 }, { id: 'sb', amount: 300 }, { id: 'fb', amount: 500 }], F({ total: 1000, by: 'hand' }));
  check('  Save will not put a deleted invoice back on every job', () => r2.stop === 'deleted' && same(S.blobs.bb.invoices.map(l => l.id), ['keep']) && billed(S) === 305,
    () => JSON.stringify(r2));
  const r3 = await I._invComboDelete(editOf(I, 'sb', share.id));
  check('  Delete takes the leftover off', () => r3.done && same(S.blobs.sb.invoices, []) && billed(S) === 5);
}
{
  // Delete after an older copy put the lump back beside a split's shares.
  const S = makeServer(lumpOn(jobs4()));
  const I = load({ server: S });
  await I._invComboSave({ ...SPLIT }, [{ id: 'sb', amount: 390000 }, { id: 'sc', amount: 260000 }], F({ total: 650000 }));
  S.blobs.bb.invoices = [{ id: 'L1', date: '2026-04-15', amount: '650000', number: '77', note: 'all fields' }];
  reread(I);
  const s2 = I.jobs().find(p => p.id === 'sb').invoices[0];
  await I._invComboDelete(editOf(I, 'sb', s2.id));
  check('Delete over a split whose lump came back takes the lump off too: the invoice is gone, not half', () => billed(S) === 0 && same(S.blobs.bb.invoices, []),
    () => JSON.stringify(S.blobs.bb));
}
{
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 1 }, { id: 'sb', amount: 1 }], F({ total: 2, by: 'hand' }));
  // Softball's two tries at taking it off both fail.
  S.fails.sb = 2;
  const l = I.jobs().find(p => p.id === 'bb').invoices[0];
  await I._invComboDelete(editOf(I, 'bb', l.id));
  check('a Delete that does not reach a job says to delete what is left — not to save it again',
    () => I.log.banners.length === 1 && /was not taken off Hempfield Softball\. Reload the page: what is left of it there is marked left over, with the way to take it off\./.test(I.log.banners[0]),
    () => JSON.stringify(I.log.banners));
}

// ── Jobs deleted elsewhere, writes lost ─────────────────────────────────────
console.log('\n══════════ jobs deleted elsewhere, writes lost ══════════');
const three = () => [{ id: 'bb', amount: 200000 }, { id: 'sb', amount: 300000 }, { id: 'sc', amount: 150000 }];
{
  // Soccer's first write fails, and in the pause a colleague's page saves an
  // invoice of Soccer's own.
  const S = makeServer(jobs4());
  S.blobs.sc.invoices = [{ id: 'S1', date: '2026-01-10', amount: '20000', number: 'S-1', note: '' }];
  S.blobs.sc.invoiced = '20000';
  S.fails.sc = 1;
  const I = load({ server: S, onPause: () => {
    S.blobs.sc.invoices.push({ id: 'S2', date: '2026-02-10', amount: '45000', number: 'S-2', note: '' });
    S.blobs.sc.invoiced = '65000';
  } });
  const res = await I._invComboSave({ ...NEW }, three(), F({ number: '1042', total: 650000, by: 'hand' }));
  const sc = S.blobs.sc;
  check('a write tried again is made on the job read afresh: a colleague\'s invoice saved in the pause stands, beside the share',
    () => res.done && same(res.failed, []) && same(sc.invoices.map(l => l.number), ['S-1', 'S-2', '1042']) && sc.invoiced === '215000' && I.log.banners.length === 0,
    () => JSON.stringify({ res, sc, order: I.log.order }));
  check('  the job read again before the second try', () => same(I.log.order.filter(x => x.startsWith('read')), ['read:bb,sb,sc', 'read:sc']), () => JSON.stringify(I.log.order));
  check('  and the page holds what the server does', () => same(I.jobs().find(p => p.id === 'sc').invoices.map(l => l.number), ['S-1', 'S-2', '1042']));
}
{
  // In the pause a colleague saves the same invoice anew: Soccer's share is
  // theirs now, and is not written back over.
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, three(), F({ number: '1042', total: 650000, by: 'hand' }));
  const share = I.jobs().find(p => p.id === 'sc').invoices[0];
  S.fails.sc = 1;
  I.env.onPause = () => { const l = S.blobs.sc.invoices[0]; l.amount = '160000'; l.combo = { ...l.combo, rev: 5 }; };
  const r = await I._invComboSave(editOf(I, 'sc', share.id), [{ id: 'bb', amount: 210000 }, { id: 'sb', amount: 290000 }, { id: 'sc', amount: 150000 }],
    F({ number: '1042', total: 650000, by: 'hand' }));
  check('  a share a colleague saved anew in the pause is left as they saved it, and the job named',
    () => r.done && same(r.failed, ['sc']) && S.blobs.sc.invoices[0].amount === '160000' && /did not save on Hempfield Soccer/.test(I.log.banners[0] || ''),
    () => JSON.stringify({ r, sc: S.blobs.sc.invoices, b: I.log.banners }));
}
{
  const S = makeServer(jobs4());
  S.fails = { bb: 2, sb: 2, sc: 2 };
  const I = load({ server: S });
  const st = { ...NEW };
  const res = await I._invComboSave(st, three(), F({ number: '1042', total: 650000, by: 'hand' }));
  check('every write failing: nothing of it saved, and so answered — the dialog is not closed as if it were',
    () => res.stop === 'unsent' && billed(S) === 0 && I.log.banners.length === 0, () => JSON.stringify(res));
  check('  the page shows what the server holds: no share on any job, and no stamp', () => I.jobs().every(p => !(p.invoices || []).some(l => l.combo)) && I.log.stamps === 0);
  const again = await I._invComboSave(st, three(), F({ number: '1042', total: 650000, by: 'hand' }));
  check('  Save again, the server back: saved, under the same invoice', () => again.done && billed(S) === 650000
    && ['bb', 'sb', 'sc'].every(id => S.blobs[id].invoices[0].combo.id === st.newId), () => JSON.stringify(again));
}
{
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, three(), F({ number: '1042', total: 650000, by: 'hand' }));
  const l = I.jobs()[0].invoices[0];
  S.fails = { bb: 2, sb: 2, sc: 2 };
  const res = await I._invComboSave(editOf(I, 'bb', l.id), [{ id: 'bb', amount: 100000 }, { id: 'sb', amount: 100000 }, { id: 'sc', amount: 100000 }],
    F({ number: '1042b', total: 300000, by: 'hand' }));
  check('  an edit whose every write fails: the page keeps the invoice as saved, not as edited',
    () => res.stop === 'unsent' && I.jobs()[0].invoices[0].amount === '200000' && I.jobs()[0].invoices[0].number === '1042', () => JSON.stringify(I.jobs()[0].invoices));
}
{
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-1', total: 650000, by: 'hand' }));
  const l = I.jobs()[0].invoices[0];
  const st = editOf(I, 'bb', l.id);
  // A colleague deletes Soccer; this page has not read the jobs since.
  S.blobs.sc = null;
  const r1 = await I._invComboSave(st, [{ id: 'bb', amount: 120000 }, { id: 'sb', amount: 180000 }, { id: 'sc', amount: 30000 }], F({ number: 'HF-1', total: 330000, by: 'hand' }));
  check('a job ticked, deleted on another computer: nothing saved, the job named', () => r1.stop === 'gone' && same(r1.gone, ['sc']) && billed(S) === 500000, () => JSON.stringify(r1));
  check('  and taken off this page, as a delete here takes a job off: its stamp will not list it again', () => !I.jobs().some(p => p.id === 'sc'));
  const r2 = await I._invComboSave(st, [{ id: 'bb', amount: 120000 }, { id: 'sb', amount: 180000 }], F({ number: 'HF-1', total: 300000, by: 'hand' }));
  check('  Save again over the rest: saved — not "changed on another computer" over and over', () => r2.done && billed(S) === 300000 && S.blobs.sc === null, () => JSON.stringify(r2));
}
{
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-1', total: 650000, by: 'hand' }));
  const l = I.jobs()[0].invoices[0];
  S.blobs.sc = null;
  const r = await I._invComboSave(editOf(I, 'bb', l.id), [{ id: 'bb', amount: 200000 }, { id: 'sb', amount: 300000 }], F({ number: 'HF-1', total: 500000, by: 'hand' }));
  check('a job it covers deleted elsewhere and not ticked, this page still listing it: Save over the rest goes through',
    () => r.done && billed(S) === 500000 && !I.jobs().some(p => p.id === 'sc'), () => JSON.stringify(r));
}
{
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-1', total: 650000, by: 'hand' }));
  const l = I.jobs()[0].invoices[0];
  S.blobs.sc = null;
  const r = await I._invComboDelete(editOf(I, 'bb', l.id));
  check('  and Delete takes it off the jobs left — not "changed on another computer"', () => r.done && billed(S) === 0 && S.blobs.sc === null, () => JSON.stringify(r));
}
{
  const S = makeServer(jobs4());
  const I = load({ server: S, afterRead: () => { S.blobs.sc = null; } });
  const r = await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-2', total: 650000, by: 'hand' }));
  check('a job deleted between the read and its write: its null stays null, never an array', () => S.blobs.sc === null, () => JSON.stringify(S.blobs.sc));
  check('  the rest saved, the job taken off this page, and the banner says its share went with it',
    () => r.done && billed(S) === 500000 && !I.jobs().some(p => p.id === 'sc') && I.log.banners.length === 1
      && /deleted on another computer as it saved, its share with it/.test(I.log.banners[0]), () => JSON.stringify({ r, b: I.log.banners }));
}
{
  const S = makeServer(jobs4());
  S.fails.sc = 1;
  const I = load({ server: S, onPause: () => { S.blobs.sc = null; } });
  const r = await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-3', total: 650000, by: 'hand' }));
  check('  deleted in the pause before a second try: not written, its null kept, the job off this page',
    () => r.done && same(r.failed, []) && S.blobs.sc === null && !I.jobs().some(p => p.id === 'sc'), () => JSON.stringify(r));
}
{
  const S = makeServer(jobs4());
  delete S.blobs.sc;   // its first save has not landed
  const I = load({ server: S, projects: jobs4() });
  const r = await I._invComboSave({ ...NEW }, three(), F({ total: 650000, by: 'hand' }));
  check('a job ticked that is not on the server yet: nothing written, the job named', () => r.stop === 'unsaved' && same(r.unsaved, ['sc'])
    && billed(S) === 0 && !I.log.order.some(x => x.startsWith('patch')) && I.jobs().some(p => p.id === 'sc'), () => JSON.stringify(r));
}
{
  // Softball's share lost (its write failed twice); the office deletes the
  // invoice; an older copy of Baseball, from before the Delete, is saved whole.
  const S = makeServer(jobs4());
  const I = load({ server: S });
  S.fails.sb = 2;
  await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }], F({ number: '1042', total: 650000, by: 'hand' }));
  reread(I);
  const l = I.jobs()[0].invoices[0];
  const before = clone(S.blobs.bb);
  const r = await I._invComboDelete(editOf(I, 'bb', l.id));
  check('Delete marks the invoice deleted on every job it read — Softball too, which had lost its share',
    () => r.done && S.blobs.bb.invoiceCombosGone[l.combo.id] && S.blobs.sb.invoiceCombosGone && S.blobs.sb.invoiceCombosGone[l.combo.id],
    () => JSON.stringify({ bb: S.blobs.bb.invoiceCombosGone, sb: S.blobs.sb.invoiceCombosGone }));
  S.blobs.bb = before;
  reread(I);
  const st = I._invComboState(l.combo.id);
  check('  so a share an older copy of Baseball puts back is a leftover — not "out of step", to be saved again', () => st && st.deleted
    && /Left over from a deleted combined invoice/.test(I.invComboTag(I.jobs()[0], I.jobs()[0].invoices[0])), () => JSON.stringify(st && st.problems));
  const r2 = await I._invComboSave(editOf(I, 'bb', l.id), [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }], F({ number: '1042', total: 650000, by: 'hand' }));
  check('  and Save will not bill it again on both jobs', () => r2.stop === 'deleted' && billed(S) === 260000, () => JSON.stringify(r2));
}
{
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 1000 }, { id: 'sb', amount: 1000 }], F({ total: 2000, by: 'hand' }));
  // An older copy of Softball, from when it had only an Invoiced to Date figure.
  S.blobs.sb = { ...clone(jobs4()[1]), invoiced: '5000' };
  delete S.blobs.sb.invoices;
  reread(I);
  const l = I.jobs()[0].invoices[0];
  await I._invComboDelete(editOf(I, 'bb', l.id));
  check('  a job it covers holding only an Invoiced to Date figure: marked, the figure kept, nothing else of it written',
    () => S.blobs.sb.invoiced === '5000' && !('invoices' in S.blobs.sb) && S.blobs.sb.invoiceCombosGone[l.combo.id] && billed(S) === 5000,
    () => JSON.stringify(S.blobs.sb));
}
{
  const S = makeServer(lumpOn(jobs4()));
  const I = load({ server: S });
  const pre = clone(S.blobs.bb);   // Baseball before the split, the lump on it
  await I._invComboSave({ ...SPLIT }, [{ id: 'sb', amount: 390000 }, { id: 'sc', amount: 260000 }], F({ number: '77', total: 650000 }));
  const s = I.jobs().find(p => p.id === 'sb').invoices[0];
  await I._invComboDelete(editOf(I, 'sb', s.id));
  check('a split deleted: nothing billed', () => billed(S) === 0, () => billed(S));
  S.blobs.bb = pre;   // a colleague's page, holding Baseball from before the split, saves it whole
  reread(I);
  const bb = I.jobs().find(p => p.id === 'bb'), lump = bb.invoices[0];
  check('  the lump an older copy puts back is flagged, a leftover of the deleted invoice, with ✕ to take it off',
    () => /Left over from a deleted combined invoice &mdash; &#10005; takes it off/.test(I.invComboTag(bb, lump)), () => I.invComboTag(bb, lump));
  // The dialog needs a page: here, reaching it is ⇄ opening it.
  let opened = false;
  try { I.invComboSplit('bb', 'L1'); } catch { opened = true; }
  check('  and ⇄ will not split it again', () => !opened && I.log.alerts.length === 1 && /deleted since/.test(I.log.alerts[0]), () => JSON.stringify(I.log.alerts));
  const wh = I.jobs().find(p => p.id === 'wh');
  check('  (control) an invoice of a job\'s own, never split: no flag', () => I.invComboTag(wh, { id: 'L1', amount: '5' }) === '');
}
{
  // An older copy puts the lump back beside the shares; Delete then cannot
  // reach Baseball.
  const S = makeServer(lumpOn(jobs4()));
  const I = load({ server: S });
  await I._invComboSave({ ...SPLIT }, [{ id: 'sb', amount: 390000 }, { id: 'sc', amount: 260000 }], F({ number: '77', total: 650000 }));
  S.blobs.bb.invoices = [{ id: 'L1', date: '2026-04-15', amount: '650000', number: '77', note: 'all fields' }];
  S.blobs.bb.invoiced = '650000';
  reread(I);
  S.fails.bb = 2;
  const s = I.jobs().find(p => p.id === 'sb').invoices[0];
  const r = await I._invComboDelete(editOf(I, 'sb', s.id));
  check('a Delete that cannot take the lump off the job it was split from: that job named',
    () => r.done && same(r.failed, ['bb']) && /not taken off Hempfield Baseball/.test(I.log.banners[0] || ''), () => JSON.stringify({ r, b: I.log.banners }));
  reread(I);
  const bb = I.jobs().find(p => p.id === 'bb');
  check('  after a reload the lump says it is left over, with ✕ to take it off — the way the banner points to',
    () => /Left over from a deleted combined invoice/.test(I.invComboTag(bb, bb.invoices[0])) && billed(S) === 650000, () => I.invComboTag(bb, bb.invoices[0]));
}
{
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }], F({ date: '2026-05-01', number: '1042', note: 'fields', total: 650000 }));
  const l = I.jobs()[0].invoices[0];
  const pre = clone(S.blobs.bb);   // Baseball as a colleague's page still holds it
  // Softball deleted on another computer, and read so here.
  S.blobs.sb = null;
  reread(I);
  const keep = (I2, lid) => I2._invComboSave({ ...editOf(I2, 'bb', lid), missing: [{ id: 'sb', amount: '390000' }], covers: ['bb', 'sb'] },
    [{ id: 'bb', amount: 650000 }], F({ date: '2026-05-01', number: '1042', note: 'fields', total: 650000 }));
  const r = await keep(I, l.id);
  const bb = S.blobs.bb;
  check('the one job left of a combined invoice: Save puts the whole of it on that job, still a combined invoice, its share on the same line',
    () => r.done && bb.invoices.length === 1 && bb.invoices[0].id === l.id && bb.invoices[0].amount === '650000'
      && same(bb.invoices[0].combo.jobs.map(j => j.id), ['bb']) && bb.invoiced === '650000' && billed(S) === 650000, () => JSON.stringify({ r, bb }));
  check('  with no mark of a delete anywhere', () => !bb.invoiceCombosGone, () => JSON.stringify(bb.invoiceCombosGone));
  reread(I);
  const tag1 = I.invComboTag(I.jobs()[0], I.jobs()[0].invoices[0]);
  check('  its row says it is on this job alone, in step', () => /Combined invoice 1042, \$650,000\.00, on this job alone/.test(tag1) && !/bad/.test(tag1), () => tag1);
  // A colleague's page, holding Baseball from before, saves it whole: its old share is back.
  S.blobs.bb = clone(pre);
  reread(I);
  const back = I.jobs()[0].invoices[0];
  const tag2 = I.invComboTag(I.jobs()[0], back);
  check('  an older copy of Baseball saved over it: its old share says its other jobs are gone, to keep it or delete it — not a deleted invoice\'s leftover, which only Delete clears',
    () => />&#9888; Its other jobs are gone &mdash; Edit to keep it here, or delete it</.test(tag2) && !/Left over/.test(tag2), () => tag2);
  const r2 = await keep(I, back.id);
  check('  and Save puts the whole invoice back on it', () => r2.done && billed(S) === 650000 && S.blobs.bb.invoices.length === 1, () => JSON.stringify({ r2, bb: S.blobs.bb }));
  // Its write lost: nothing of it lands, and the dialog stays open to try again.
  S.blobs.bb = clone(pre);
  reread(I);
  S.fails.bb = 2;
  const r3 = await keep(I, I.jobs()[0].invoices[0].id);
  check('  its one write failing twice: nothing saved, said so, the old share still flagged, to save again',
    () => r3.stop === 'unsent' && billed(S) === 260000 && /Its other jobs are gone/.test(I.invComboTag(I.jobs()[0], I.jobs()[0].invoices[0])),
    () => JSON.stringify({ r3, billed: billed(S), first: I.jobs()[0].id, tag: I.invComboTag(I.jobs()[0], I.jobs()[0].invoices[0]) }));
}
{
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 1 }, { id: 'sb', amount: 1 }], F({ total: 2, by: 'hand' }));
  const l = I.jobs()[0].invoices[0];
  const r = await I._invComboSave(editOf(I, 'bb', l.id), [{ id: 'bb', amount: 2 }], F({ total: 2, by: 'hand' }));
  check('  (control) one job ticked of an invoice that lost none: nothing saved, two are needed', () => r.stop === 'one' && billed(S) === 2, () => JSON.stringify(r));
}
{
  // A colleague adds Hempfield Tennis and shares the invoice over it too.
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-1', total: 650000, by: 'hand' }));
  S.blobs.nw = { id: 'nw', 'project-name': 'Hempfield Tennis', site: 'Hempfield', status: 'Awarded', 'contract-amount': '1000000', invoices: [] };
  const C = load({ server: S });
  const cl = C.jobs().find(p => p.id === 'bb').invoices[0];
  const rc = await C._invComboSave(editOf(C, 'bb', cl.id), [{ id: 'bb', amount: 200000 }, { id: 'sb', amount: 300000 }, { id: 'sc', amount: 100000 }, { id: 'nw', amount: 100000 }],
    F({ number: 'HF-1', total: 700000, by: 'hand' }));
  // This page takes in the newer copy of the jobs it holds, but has not read Tennis.
  I.setJobs(I.jobs().map(p => clone(S.blobs[p.id])));
  const l = I.jobs()[0].invoices[0];
  const st = { ...editOf(I, 'bb', l.id), missing: [{ id: 'nw', amount: '100000' }] };
  const r = await I._invComboSave(st, [{ id: 'bb', amount: 233333.33 }, { id: 'sb', amount: 350000 }, { id: 'sc', amount: 116666.67 }], F({ number: 'HF-1', total: 700000, by: 'hand' }));
  check('a job the invoice covers that this page has not read yet: nothing saved — its share not taken off as if it were deleted',
    () => rc.done && r.stop === 'behind' && S.blobs.nw.invoices.length === 1 && S.blobs.nw.invoices[0].amount === '100000', () => JSON.stringify({ rc, r, nw: S.blobs.nw }));
  reread(I);
  const l2 = I.jobs()[0].invoices[0];
  const r2 = await I._invComboSave(editOf(I, 'bb', l2.id), [{ id: 'bb', amount: 200000 }, { id: 'sb', amount: 300000 }, { id: 'sc', amount: 100000 }, { id: 'nw', amount: 100000 }],
    F({ number: 'HF-1b', total: 700000, by: 'hand' }));
  check('  read again, the page saves it over all four', () => r2.done && S.blobs.nw.invoices[0].number === 'HF-1b' && billed(S) === 700000, () => JSON.stringify(r2));
}

console.log('\n══════════ the writes in order, answers lost, a deleted job\'s marks, the draw ══════════');
{
  // ⇄ over Softball and Soccer, Baseball (the lump's job) unticked: both
  // writes that carry it fail twice; Baseball's, which only takes the lump
  // off, would have landed on its own.
  const S = makeServer(lumpOn(jobs4()));
  S.fails = { sb: 2, sc: 2 };
  const I = load({ server: S });
  const r = await I._invComboSave({ ...SPLIT }, [{ id: 'sb', amount: 487500 }, { id: 'sc', amount: 162500 }], F({ number: '77', total: 650000 }));
  check('a split whose every write carrying it fails: nothing saved — the lump not taken off its job, the invoice not gone from the books',
    () => r.stop === 'unsent' && billed(S) === 650000 && S.blobs.bb.invoices.length === 1 && S.blobs.bb.invoices[0].id === 'L1'
      && !I.log.order.includes('patch:bb'), () => JSON.stringify({ r, billed: billed(S), order: I.log.order }));
}
{
  const S = makeServer(lumpOn(jobs4()));
  S.fails = { sb: 1, sc: 1 };
  const I = load({ server: S, onPause: () => { S.readFails = true; } });
  const r = await I._invComboSave({ ...SPLIT }, [{ id: 'sb', amount: 487500 }, { id: 'sc', amount: 162500 }], F({ number: '77', total: 650000 }));
  check('  the same with each failing once and the read after the pause failing', () => r.stop === 'unsent' && billed(S) === 650000,
    () => JSON.stringify({ r, billed: billed(S) }));
}
{
  // An edit moving the invoice off Baseball and Softball onto Soccer and Woodland Hills.
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }], F({ number: '1042', total: 650000, by: 'hand' }));
  const l = I.jobs()[0].invoices[0];
  S.fails = { sc: 2, wh: 2 };
  const r = await I._invComboSave(editOf(I, 'bb', l.id), [{ id: 'sc', amount: 325000 }, { id: 'wh', amount: 325000 }], F({ number: '1042', total: 650000, by: 'hand' }));
  check('an edit moving it onto other jobs whose writes fail: its shares not taken off the jobs it was on',
    () => r.stop === 'unsent' && billed(S) === 650000 && S.blobs.bb.invoices.length === 1 && S.blobs.sb.invoices.length === 1,
    () => JSON.stringify({ r, billed: billed(S) }));
}
{
  const S = makeServer(lumpOn(jobs4()));
  S.fails = { sb: 2 };
  const I = load({ server: S, afterRead: () => { S.blobs.sc = null; } });
  const r = await I._invComboSave({ ...SPLIT }, [{ id: 'sb', amount: 487500 }, { id: 'sc', amount: 162500 }], F({ number: '77', total: 650000 }));
  check('  one write failing, the other job deleted as it saves: nothing saved, the lump kept, the deleted job named',
    () => r.stop === 'unsent' && same(r.gone, ['sc']) && billed(S) === 650000 && S.blobs.sc === null, () => JSON.stringify({ r, billed: billed(S) }));
}
{
  const S = makeServer(lumpOn(jobs4()));
  const I = load({ server: S, afterRead: () => { S.blobs.sb = null; S.blobs.sc = null; } });
  const r = await I._invComboSave({ ...SPLIT }, [{ id: 'sb', amount: 487500 }, { id: 'sc', amount: 162500 }], F({ number: '77', total: 650000 }));
  check('  every job it was to go on deleted as it saves: said so, the lump kept',
    () => r.stop === 'gone' && same([...r.gone].sort(), ['sb', 'sc']) && billed(S) === 650000, () => JSON.stringify({ r, billed: billed(S) }));
}
{
  // Control: one write carrying it lands, so the lump comes off after it.
  const S = makeServer(lumpOn(jobs4()));
  S.fails = { sc: 2 };
  const I = load({ server: S });
  const r = await I._invComboSave({ ...SPLIT }, [{ id: 'sb', amount: 487500 }, { id: 'sc', amount: 162500 }], F({ number: '77', total: 650000 }));
  const order = I.log.order.filter(x => x.startsWith('patch'));
  const sb = I.jobs().find(p => p.id === 'sb');
  check('  (control) a write carrying it lands: the lump comes off after it, and the share that landed says the other is missing',
    () => r.done && same(r.failed, ['sc']) && order.indexOf('patch:bb') > order.indexOf('patch:sb') && !S.blobs.bb.invoices.length
      && /Out of step/.test(I.invComboTag(sb, sb.invoices[0])), () => JSON.stringify({ r, order }));
}
{
  // The connection lost as the writes land: each stored, each answer lost,
  // and the read after the pause failing too.
  const S = makeServer(jobs4());
  S.lose = { bb: 1, sb: 1, sc: 1 };
  const I = load({ server: S, onPause: () => { S.readFails = true; } });
  const st = { ...NEW };
  const r = await I._invComboSave(st, three(), F({ number: '1042', total: 650000, by: 'hand' }));
  check('every answer lost, the jobs not read again since: not "nothing was saved" — unknown, as it is',
    () => r.stop === 'unknown' && billed(S) === 650000, () => JSON.stringify({ r, billed: billed(S) }));
  S.readFails = false;
  const again = await I._invComboSave(st, three(), F({ number: '1042', total: 650000, by: 'hand' }));
  check('  Save again once the connection is back: the same invoice, never a second one',
    () => again.done && billed(S) === 650000 && ['bb', 'sb', 'sc'].every(id => S.blobs[id].invoices.length === 1 && S.blobs[id].invoices[0].combo.id === st.newId),
    () => JSON.stringify({ again, billed: billed(S) }));
}
{
  const S = makeServer(jobs4());
  S.lose = { bb: 1, sb: 1, sc: 1 };
  const I = load({ server: S });
  const r = await I._invComboSave({ ...NEW }, three(), F({ number: '1042', total: 650000, by: 'hand' }));
  check('  (control) answers lost, the jobs read again after the pause: found saved, nothing sent twice, no banner',
    () => r.done && same(r.failed, []) && billed(S) === 650000 && I.log.banners.length === 0 && I.log.order.filter(x => x === 'patch:bb').length === 1,
    () => JSON.stringify({ r, order: I.log.order, b: I.log.banners }));
}
{
  // ⇄, Baseball unticked: the answers of the writes carrying it lost, the
  // jobs not read again — the lump is not taken off on a guess.
  const S = makeServer(lumpOn(jobs4()));
  S.lose = { sb: 1, sc: 1 };
  const I = load({ server: S, onPause: () => { S.readFails = true; } });
  const st = { ...SPLIT };
  const parts = [{ id: 'sb', amount: 487500 }, { id: 'sc', amount: 162500 }];
  const r = await I._invComboSave(st, parts, F({ number: '77', total: 650000 }));
  check('a split whose answers were lost: unknown, and the lump left on its job until a share is known to have landed',
    () => r.stop === 'unknown' && S.blobs.bb.invoices.length === 1 && !I.log.order.includes('patch:bb'), () => JSON.stringify({ r, order: I.log.order }));
  S.readFails = false;
  const again = await I._invComboSave(st, parts, F({ number: '77', total: 650000 }));
  check('  Save again: its own shares known for its own — not "split on another computer" — the lump taken off, billed once',
    () => again.done && billed(S) === 650000 && !S.blobs.bb.invoices.length && S.blobs.sb.invoices.length === 1 && S.blobs.sc.invoices.length === 1,
    () => JSON.stringify({ again, billed: billed(S) }));
}
{
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, three(), F({ number: '1042', total: 650000, by: 'hand' }));
  const l = I.jobs()[0].invoices[0];
  const st = editOf(I, 'bb', l.id);
  S.lose = { bb: 1, sb: 1, sc: 1 };
  I.env.onPause = () => { S.readFails = true; };
  const parts = [{ id: 'bb', amount: 300000 }, { id: 'sb', amount: 250000 }, { id: 'sc', amount: 100000 }];
  const r = await I._invComboSave(st, parts, F({ number: '1042', total: 650000, by: 'hand' }));
  S.readFails = false;
  const again = await I._invComboSave(st, parts, F({ number: '1042', total: 650000, by: 'hand' }));
  check('an edit whose answers were lost: Save again goes through — its own copy is no change from another computer',
    () => r.stop === 'unknown' && again.done && S.blobs.bb.invoices[0].amount === '300000' && billed(S) === 650000, () => JSON.stringify({ r, again }));
}
{
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, three(), F({ number: '1042', total: 650000, by: 'hand' }));
  const l = I.jobs()[0].invoices[0];
  const st = editOf(I, 'bb', l.id);
  S.lose = { bb: 1, sb: 1, sc: 1 };
  I.env.onPause = () => { S.readFails = true; };
  await I._invComboSave(st, [{ id: 'bb', amount: 300000 }, { id: 'sb', amount: 250000 }, { id: 'sc', amount: 100000 }], F({ number: '1042', total: 650000, by: 'hand' }));
  S.readFails = false;
  const d = await I._invComboDelete(st);
  check('  and Delete in the same dialog after it goes through too', () => d.done && billed(S) === 0, () => JSON.stringify({ d, billed: billed(S) }));
}
{
  // Lost answers; then a Save whose every write fails; then Save again.
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, three(), F({ number: '1042', total: 650000, by: 'hand' }));
  const l = I.jobs()[0].invoices[0];
  const st = editOf(I, 'bb', l.id);
  const parts = [{ id: 'bb', amount: 300000 }, { id: 'sb', amount: 250000 }, { id: 'sc', amount: 100000 }];
  S.lose = { bb: 1, sb: 1, sc: 1 };
  I.env.onPause = () => { S.readFails = true; };
  const r1 = await I._invComboSave(st, parts, F({ number: '1042', total: 650000, by: 'hand' }));
  S.readFails = false;
  S.fails = { bb: 2, sb: 2, sc: 2 };
  const r2 = await I._invComboSave(st, parts, F({ number: '1042', total: 650000, by: 'hand' }));
  const r3 = await I._invComboSave(st, parts, F({ number: '1042', total: 650000, by: 'hand' }));
  check('  answers lost, then a Save whose every write fails, then Save again: the copy its first Save left still known for its own',
    () => r1.stop === 'unknown' && r2.stop === 'unsent' && r3.done && billed(S) === 650000 && S.blobs.bb.invoices[0].amount === '300000',
    () => JSON.stringify({ r1, r2, r3 }));
}
{
  // Over Baseball, Softball and Soccer; Soccer deleted. A Delete reaches
  // Softball but not Baseball, whose share is then a leftover, known so by
  // the mark on Softball. Then Softball is deleted here.
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-1', total: 650000, by: 'hand' }));
  S.blobs.sc = null;
  reread(I);
  const l = I.jobs()[0].invoices[0];
  S.fails.bb = 2;
  const d = await I._invComboDelete(editOf(I, 'bb', l.id));
  reread(I);
  const bb = () => I.jobs().find(p => p.id === 'bb');
  check('a Delete that did not reach Baseball: its share a leftover, known so by the mark on Softball',
    () => d.done && same(d.failed, ['bb']) && /Left over/.test(I.invComboTag(bb(), bb().invoices[0])), () => I.invComboTag(bb(), bb().invoices[0]));
  const carried = I._invComboCarryMarks ? await I._invComboCarryMarks(I.jobs().find(p => p.id === 'sb')) : null;
  S.blobs.sb = null;   // deleteProject's null
  reread(I);
  check('  Softball deleted here: its mark carried onto Baseball first, so the share still reads as a leftover',
    () => !!carried && !!(S.blobs.bb.invoiceCombosGone || {})[l.combo.id] && /Left over/.test(I.invComboTag(bb(), bb().invoices[0])),
    () => JSON.stringify({ carried, gone: S.blobs.bb.invoiceCombosGone, tag: I.invComboTag(bb(), bb().invoices[0]) }));
  const r = await I._invComboSave({ ...editOf(I, 'bb', l.id), missing: [{ id: 'sb', amount: '300000' }, { id: 'sc', amount: '150000' }], covers: ['bb', 'sb', 'sc'] },
    [{ id: 'bb', amount: 650000 }], F({ number: 'HF-1', total: 650000, by: 'hand' }));
  check('  and Save will not bill all of it on Baseball', () => r.stop === 'deleted' && billed(S) === 200000, () => JSON.stringify({ r, billed: billed(S) }));
}
{
  // Over Baseball and Softball; Softball deleted, then the invoice — its
  // mark on Baseball alone — then an older copy of Baseball saved whole.
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }], F({ number: 'HF-1', total: 650000, by: 'hand' }));
  const pre = clone(S.blobs.bb);
  S.blobs.sb = null;
  reread(I);
  const l = I.jobs()[0].invoices[0];
  await I._invComboDelete(editOf(I, 'bb', l.id));
  S.blobs.bb = pre;
  reread(I);
  const t = I.invComboTag(I.jobs()[0], I.jobs()[0].invoices[0]);
  check('a deleted invoice whose one mark an older copy of the job left wiped: its share does not send the user to Save all of it there — it asks, keep it or delete it',
    () => />&#9888; Its other jobs are gone &mdash; Edit to keep it here, or delete it</.test(t), () => t);
}
{
  // 40 jobs of their own, three invoices each; 30 combined invoices, each
  // over two jobs of their own.
  const jobs = [];
  for (let i = 0; i < 40; i++) {
    jobs.push({ id: 'p' + i, 'project-name': 'Job ' + i, invoices: [1, 2, 3].map(k => ({ id: `p${i}-${k}`, date: '2026-01-0' + k, amount: '100', number: '', note: '' })) });
  }
  for (let c = 0; c < 30; c++) {
    const a = 'q' + c + 'a', b = 'q' + c + 'b';
    const combo = { id: 'k' + c, rev: 1, total: '200', by: 'hand', jobs: [{ id: a, amount: '100', line: 'ka' + c }, { id: b, amount: '100', line: 'kb' + c }], at: '2026-01-01' };
    jobs.push({ id: a, 'project-name': 'A' + c, invoices: [{ id: 'ka' + c, date: '2026-01-01', amount: '100', number: '', note: '', combo: clone(combo) }] });
    jobs.push({ id: b, 'project-name': 'B' + c, invoices: [{ id: 'kb' + c, date: '2026-01-01', amount: '100', number: '', note: '', combo: clone(combo) }] });
  }
  const I = load({ projects: jobs });
  const s0 = I.scans();
  jobs.slice(0, 10).forEach(p => I._invBlockHTML(p));
  const plain = I.scans() - s0;
  check('the Jobs tab drawing a page of jobs with no share: no combined invoice worked out for any of its 30 rows — each row worked out all 30, and the tab took seconds to draw',
    () => plain === 0, () => `scans of every job's invoices: ${plain}`);
  const s1 = I.scans();
  const draw = () => jobs.slice(40, 60).map(p => I._invBlockHTML(p)).join('');
  if (I._invComboMemoized) I._invComboMemoized(draw); else draw();
  const shares = I.scans() - s1;
  check('  a page of 20 shares of 10 combined invoices: each worked out once for the draw, not once for each of its rows',
    () => shares === 10, () => `scans: ${shares}`);
}

console.log('\n══════════ lines taken off on a fresh read, lost answers read again, marks carried in hand ══════════');
const C9 = () => ({ id: 'C9', date: '2026-05-01', amount: '40000', number: 'C-9', note: '' });
// A colleague's page keys C-9 on Baseball and saves the job whole.
const keyC9 = S => () => { S.blobs.bb.invoices.push(C9()); S.blobs.bb.invoiced = String((parseFloat(S.blobs.bb.invoiced) || 0) + 40000); };
{
  // ⇄ over Softball and Soccer, Baseball (the lump's job) unticked. Softball's
  // write fails once; in the pause a colleague keys C-9 on Baseball.
  const S = makeServer(lumpOn(jobs4()));
  S.blobs.bb.invoiced = '650000';
  S.fails = { sb: 1 };
  const I = load({ server: S, onPause: keyC9(S) });
  const r = await I._invComboSave({ ...SPLIT }, [{ id: 'sb', amount: 487500 }, { id: 'sc', amount: 162500 }], F({ number: '77', total: 650000 }));
  const bb = S.blobs.bb;
  check('a split taking the lump off its job once the shares have landed: the job read again first — an invoice a colleague saved on it meanwhile stands',
    () => r.done && same(r.failed, []) && same(bb.invoices.map(l => l.number), ['C-9']) && bb.invoiced === '40000' && billed(S) === 690000 && I.log.banners.length === 0,
    () => JSON.stringify({ r, bb: bb.invoices, invoiced: bb.invoiced, billed: billed(S), order: I.log.order }));
  const o = I.log.order;
  check('  read again after the shares landed, just before its own write', () => o.indexOf('read:bb') > o.lastIndexOf('patch:sb') && o.indexOf('read:bb') < o.indexOf('patch:bb'),
    () => JSON.stringify(o));
  reread(I);
  check('  and nothing is flagged', () => I.jobs().every(p => (p.invoices || []).every(l => !/class="inv-combo-tag bad/.test(I.invComboTag(p, l)))),
    () => JSON.stringify(I.jobs().map(p => (p.invoices || []).map(l => I.invComboTag(p, l)))));
}
{
  // No write failing: the colleague's save lands while the shares are written.
  const S = makeServer(lumpOn(jobs4()));
  S.blobs.bb.invoiced = '650000';
  const I = load({ server: S, afterRead: keyC9(S) });
  const r = await I._invComboSave({ ...SPLIT }, [{ id: 'sb', amount: 487500 }, { id: 'sc', amount: 162500 }], F({ number: '77', total: 650000 }));
  check('  the same with no write failing, the colleague\'s save landing while the shares were written: it stands',
    () => r.done && same(S.blobs.bb.invoices.map(l => l.number), ['C-9']) && billed(S) === 690000,
    () => JSON.stringify({ r, bb: S.blobs.bb.invoices, billed: billed(S), order: I.log.order }));
}
{
  // An edit taking Soccer off; a colleague keys S-12 on Soccer meanwhile.
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-1', total: 650000, by: 'hand' }));
  const l = I.jobs()[0].invoices[0];
  I.env.afterRead = () => { S.blobs.sc.invoices.push({ id: 'S12', date: '2026-05-02', amount: '12000', number: 'S-12', note: '' }); S.blobs.sc.invoiced = '162000'; };
  const r = await I._invComboSave(editOf(I, 'bb', l.id), [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }], F({ number: 'HF-1', total: 650000, by: 'hand' }));
  check('an edit taking a job off: its share comes off the job as the server then has it — an invoice keyed there meanwhile stands',
    () => r.done && same(S.blobs.sc.invoices.map(x => x.number), ['S-12']) && S.blobs.sc.invoiced === '12000' && billed(S) === 662000,
    () => JSON.stringify({ r, sc: S.blobs.sc, billed: billed(S) }));
}
{
  // The lump itself corrected by a colleague meanwhile: not taken off over it.
  const S = makeServer(lumpOn(jobs4()));
  const I = load({ server: S, afterRead: () => { S.blobs.bb.invoices[0].amount = '700000'; S.blobs.bb.invoiced = '700000'; } });
  const r = await I._invComboSave({ ...SPLIT }, [{ id: 'sb', amount: 487500 }, { id: 'sc', amount: 162500 }], F({ number: '77', total: 650000 }));
  check('  the lump corrected by a colleague meanwhile: left as they saved it, and its job named — not wiped',
    () => r.done && same(r.failed, ['bb']) && S.blobs.bb.invoices.length === 1 && S.blobs.bb.invoices[0].amount === '700000'
      && /did not save on Hempfield Baseball/.test(I.log.banners[0] || ''), () => JSON.stringify({ r, bb: S.blobs.bb, b: I.log.banners }));
}
{
  // The read before the lump's write failing: not written on a guess.
  const S = makeServer(lumpOn(jobs4()));
  const I = load({ server: S, afterRead: () => { S.readFails = true; } });
  const r = await I._invComboSave({ ...SPLIT }, [{ id: 'sb', amount: 487500 }, { id: 'sc', amount: 162500 }], F({ number: '77', total: 650000 }));
  check('  that read failing: the lump left on its job, the shares saved, the job named',
    () => r.done && same(r.failed, ['bb']) && S.blobs.bb.invoices.length === 1 && S.blobs.bb.invoices[0].id === 'L1' && !I.log.order.includes('patch:bb')
      && S.blobs.sb.invoices.length === 1 && /did not save on Hempfield Baseball/.test(I.log.banners[0] || ''), () => JSON.stringify({ r, order: I.log.order, b: I.log.banners }));
}
{
  // The read before the lump's write failing once — a connection lost for a
  // moment — as a write that fails once is tried again.
  // The connection down from just after the step's first read until the
  // pause: tried again at once, the read fails as well.
  const S = makeServer(lumpOn(jobs4()));
  S.blobs.bb.invoiced = '650000';
  const I = load({ server: S, afterRead: () => { S.readFails = true; }, onPause: () => { S.readFails = false; } });
  const r = await I._invComboSave({ ...SPLIT }, [{ id: 'sb', amount: 487500 }, { id: 'sc', amount: 162500 }], F({ number: '77', total: 650000 }));
  check('  that read failing, the connection down for a moment: tried again a little later, and the lump comes off — not left beside the shares, billed twice',
    () => r.done && same(r.failed, []) && !S.blobs.bb.invoices.length && billed(S) === 650000 && I.log.banners.length === 0,
    () => JSON.stringify({ r, bb: S.blobs.bb.invoices, billed: billed(S), order: I.log.order, b: I.log.banners }));
}
{
  // An edit taking Soccer off, the read before that write failing once.
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-1', total: 650000, by: 'hand' }));
  const l = I.jobs()[0].invoices[0];
  I.env.afterRead = () => { S.readFails = true; };
  I.env.onPause = () => { S.readFails = false; };
  const r = await I._invComboSave(editOf(I, 'bb', l.id), [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }], F({ number: 'HF-1', total: 650000, by: 'hand' }));
  check('  an edit taking a job off, the read before its write failing for a moment: its share comes off all the same',
    () => r.done && same(r.failed, []) && !(S.blobs.sc.invoices || []).length && billed(S) === 650000,
    () => JSON.stringify({ r, sc: S.blobs.sc.invoices, billed: billed(S), order: I.log.order }));
}
{
  // Every answer lost, the read after the pause failing: unknown. The dialog
  // left so, and the connection out for minutes.
  const S = makeServer(jobs4());
  S.lose = { bb: 1, sb: 1, sc: 1 };
  const I = load({ server: S, onPause: () => { S.readFails = true; } });
  const r = await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-11', total: 650000, by: 'hand' }));
  check('answers lost: the jobs written are unsure, and reading them again is set going at once — not only when the dialog is left',
    () => r.stop === 'unknown' && same(I.unsure(), ['bb', 'sb', 'sc']) && (I.env.later || []).length === 1 && I.log.stamps === 0,
    () => JSON.stringify({ r, unsure: I.unsure(), later: (I.env.later || []).length }));
  I.env.loadFails = true;
  for (let i = 0; i < 9; i++) await later(I);
  check('  the connection out for minutes: tried each time, never given up, the page still showing no share',
    () => I.loads() === 9 && (I.env.later || []).length === 1 && same(I.unsure(), ['bb', 'sb', 'sc']) && I.jobs().every(p => !(p.invoices || []).some(l => l.combo)),
    () => JSON.stringify({ loads: I.loads(), later: (I.env.later || []).length, unsure: I.unsure() }));
  I.env.loadFails = false;
  S.readFails = false;
  await later(I);
  check('  the connection back: read — every card shows what landed, the job list stamped so other pages read it too, nothing left to try',
    () => I.jobs().filter(p => (p.invoices || []).some(l => l.combo && l.number === 'HF-11')).length === 3 && I.log.stamps === 1
      && same(I.unsure(), []) && !(I.env.later || []).length && I.redraws() === 1,
    () => JSON.stringify({ stamps: I.log.stamps, unsure: I.unsure(), later: (I.env.later || []).length, redraws: I.redraws() }));
}
{
  const S = makeServer(jobs4());
  S.lose = { bb: 1, sb: 1, sc: 1 };
  const I = load({ server: S, onPause: () => { S.readFails = true; } });
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-11', total: 650000, by: 'hand' }));
  S.readFails = false;
  I.env.active = { tagName: 'INPUT' };
  await later(I);
  const typing = I.loads();
  I.env.active = null;
  I.env.dialogOpen = true;
  await later(I);
  const dialog = I.loads();
  I.env.dialogOpen = false;
  I.out.x = new Set([new Promise(() => {})]);
  await later(I);
  const saving = I.loads();
  delete I.out.x;
  await later(I);
  check('  not read over a box with the caret, under a dialog, or with a save of this page\'s out — then read',
    () => typing === 0 && dialog === 0 && saving === 0 && I.loads() === 1 && same(I.unsure(), []), () => JSON.stringify({ typing, dialog, saving, loads: I.loads() }));
}
{
  // Save again in the dialog once the connection is back: the jobs it reads
  // are sure again, and nothing is left to read.
  const S = makeServer(jobs4());
  S.lose = { bb: 1, sb: 1, sc: 1 };
  const I = load({ server: S, onPause: () => { S.readFails = true; } });
  const st = { ...NEW };
  await I._invComboSave(st, three(), F({ number: 'HF-11', total: 650000, by: 'hand' }));
  S.readFails = false;
  const again = await I._invComboSave(st, three(), F({ number: 'HF-11', total: 650000, by: 'hand' }));
  const stamps = I.log.stamps;
  await later(I);
  check('  Save again landing: its jobs read so are sure again, the list stamped with it, and the next try reads nothing',
    () => again.done && same(I.unsure(), []) && stamps === 1 && I.loads() === 0 && !(I.env.later || []).length && billed(S) === 650000,
    () => JSON.stringify({ again, unsure: I.unsure(), stamps, loads: I.loads() }));
}
{
  // HF-11's answers lost; the page's read of the jobs again under way — its
  // jobs taken in, its rows still to come — as HF-12 is keyed over the same
  // jobs and its answers are lost too.
  const S = makeServer(jobs4());
  S.lose = { bb: 1, sb: 1, sc: 1 };
  const I = load({ server: S, onPause: () => { S.readFails = true; } });
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-11', total: 650000, by: 'hand' }));
  S.readFails = false;
  let letGo;
  I.env.loadHold = new Promise(r => { letGo = r; });
  const reading = later(I);
  await tick();
  I.env.loadHold = null;
  S.lose = { bb: 1, sb: 1, sc: 1 };
  I.env.onPause = () => { S.readFails = true; };
  const r2 = await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-12', total: 650000, by: 'hand' }));
  S.readFails = false;
  letGo();
  await reading;
  const after = I.unsure(), waiting = (I.env.later || []).map(w => w.ms);
  check('  a read of the jobs answered before another write\'s answers were lost does not clear them: still unsure, the next try in ten seconds',
    () => r2.stop === 'unknown' && same(after, ['bb', 'sb', 'sc']) && same(waiting, [10000]), () => JSON.stringify({ r2, after, waiting }));
  await later(I);
  check('  read then: every card shows HF-12 too, nothing left unsure',
    () => I.jobs().filter(p => (p.invoices || []).some(l => l.number === 'HF-12')).length === 3 && same(I.unsure(), []) && !(I.env.later || []).length,
    () => JSON.stringify({ unsure: I.unsure(), later: (I.env.later || []).length }));
}
{
  // The connection out past the first minute, the tries a minute apart; then
  // another write's answers lost.
  const S = makeServer(jobs4());
  S.lose = { bb: 1, sb: 1, sc: 1 };
  const I = load({ server: S, onPause: () => { S.readFails = true; } });
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-11', total: 650000, by: 'hand' }));
  I.env.loadFails = true;
  for (let i = 0; i < 7; i++) await later(I);
  const slow = (I.env.later || []).map(w => w.ms);
  S.readFails = false;
  S.lose = { wh: 1, bb: 1 };
  I.env.onPause = () => { S.readFails = true; };
  await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 1000 }, { id: 'wh', amount: 1000 }], F({ number: 'W-1', total: 2000, by: 'hand' }));
  const soon = (I.env.later || []).map(w => w.ms);
  check('  another answer lost while the tries wait a minute apart: the next try brought forward to ten seconds, one round still',
    () => same(slow, [60000]) && same(soon, [10000]) && same(I.unsure(), ['bb', 'sb', 'sc', 'wh']), () => JSON.stringify({ slow, soon, unsure: I.unsure() }));
  await later(I);
  const then = (I.env.later || []).map(w => w.ms);
  check('  and the round started over: that try failing too, the next is ten seconds after it — not a minute', () => same(then, [10000]),
    () => JSON.stringify(then));
}
{
  // HF-11's answers lost; while the page reads the jobs again, the office
  // saves HF-12 over them — answered, the jobs read so — and then HF-13,
  // whose answers are lost.
  const S = makeServer(jobs4());
  S.lose = { bb: 1, sb: 1, sc: 1 };
  const I = load({ server: S, onPause: () => { S.readFails = true; } });
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-11', total: 650000, by: 'hand' }));
  S.readFails = false;
  let letGo;
  I.env.loadHold = new Promise(r => { letGo = r; });
  const reading = later(I);
  await tick();
  I.env.loadHold = null;
  const r12 = await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-12', total: 650000, by: 'hand' }));
  const after12 = I.unsure();
  S.lose = { bb: 1, sb: 1, sc: 1 };
  I.env.onPause = () => { S.readFails = true; };
  const r13 = await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-13', total: 650000, by: 'hand' }));
  S.readFails = false;
  letGo();
  await reading;
  const after = I.unsure(), waiting = (I.env.later || []).map(w => w.ms);
  check('  read again, cleared by a Save that read them, then lost again — all during one read of the jobs: still unsure, the next try in ten seconds',
    () => r12.done && same(after12, []) && r13.stop === 'unknown' && same(after, ['bb', 'sb', 'sc']) && same(waiting, [10000]),
    () => JSON.stringify({ r12: r12.stop || 'done', after12, r13, after, waiting }));
  await later(I);
  check('  read then: every card shows HF-13', () => I.jobs().filter(p => (p.invoices || []).some(l => l.number === 'HF-13')).length === 3 && same(I.unsure(), []),
    () => JSON.stringify(I.unsure()));
}
{
  // The jobs read again after "added on another computer" (_invComboReload)
  // while a Save's answers are lost on them.
  const S = makeServer(jobs4());
  const I = load({ server: S });
  S.lose = { bb: 1, sb: 1, sc: 1 };
  I.env.onPause = () => { S.readFails = true; };
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-14', total: 650000, by: 'hand' }));
  S.readFails = false;
  let letGo;
  I.env.loadHold = new Promise(r => { letGo = r; });
  const reloading = I._invComboReload ? I._invComboReload(null, 'bb') : Promise.resolve();
  await tick();
  I.env.loadHold = null;
  S.lose = { bb: 1, sb: 1, sc: 1 };
  I.env.onPause = () => { S.readFails = true; };
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-15', total: 650000, by: 'hand' }));
  S.readFails = false;
  letGo();
  await reloading;
  check('  the same for the read after "added on another computer": a Save\'s answers lost during it leave its jobs unsure',
    () => !!I._invComboReload && same(I.unsure(), ['bb', 'sb', 'sc']), () => JSON.stringify(I.unsure()));
}
{
  // A lost answer on one job of a Save that landed elsewhere: that job is
  // read again too.
  const S = makeServer(jobs4());
  S.lose = { sc: 1 };
  const I = load({ server: S, onPause: () => { S.readFails = true; } });
  const r = await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-12', total: 650000, by: 'hand' }));
  check('  a Save landing but for one job, its answer lost: that job unsure, and read again', () => r.done && same(r.failed, ['sc']) && same(I.unsure(), ['sc']) && (I.env.later || []).length === 1
      && /answer from Hempfield Soccer was lost/.test(I.log.banners[0] || ''),
    () => JSON.stringify({ r, unsure: I.unsure(), b: I.log.banners }));
}
{
  // Over Baseball, Softball and Soccer; Soccer deleted; a Delete reaching
  // Softball but not Baseball, its share left over, the mark on Softball.
  // Baseball has an invoice of its own, B-1.
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-6', total: 650000, by: 'hand' }));
  S.blobs.bb.invoices.push({ id: 'B1', date: '2026-03-01', amount: '1000', number: 'B-1', note: '' });
  S.blobs.bb.invoiced = '201000';
  S.blobs.sc = null;
  reread(I);
  const l = I.jobs()[0].invoices[0];
  S.fails.bb = 2;
  await I._invComboDelete(editOf(I, 'bb', l.id));
  reread(I);
  const bb = () => I.jobs().find(p => p.id === 'bb');
  // Softball deleted here; the page free meanwhile, and B-1 changed in hand
  // while the mark is written.
  I.env.afterRead = () => { bb().invoices.find(x => x.id === 'B1').amount = '2500'; };
  const pr = I._invComboCarryMarks ? I._invComboCarryMarks(I.jobs().find(p => p.id === 'sb')) : Promise.resolve(null);
  const inHand = !!(bb().invoiceCombosGone || {})[l.combo.id];
  const res = await pr;
  check('a deleted job\'s marks carried: marked in hand at once, so a save of the job while the write is out carries the mark too',
    () => inHand, () => JSON.stringify(bb().invoiceCombosGone));
  check('  and an invoice changed on that job while the write was out is kept as changed — not put back as first read',
    () => !!res && bb().invoices.find(x => x.id === 'B1').amount === '2500' && !!(bb().invoiceCombosGone || {})[l.combo.id]
      && !!(S.blobs.bb.invoiceCombosGone || {})[l.combo.id] && S.blobs.bb.invoices.find(x => x.id === 'B1').amount === '1000',
    () => JSON.stringify({ res, inHand: bb().invoices, server: S.blobs.bb.invoices }));
}
{
  // The same marks carried as the connection goes: the write stored, its
  // answer lost, the read after the pause refused.
  const S = makeServer(jobs4());
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, three(), F({ number: 'HF-6', total: 650000, by: 'hand' }));
  S.blobs.sc = null;
  reread(I);
  const l = I.jobs()[0].invoices[0];
  S.fails.bb = 2;
  await I._invComboDelete(editOf(I, 'bb', l.id));
  reread(I);
  S.lose = { bb: 1 };
  I.env.onPause = () => { S.readFails = true; };
  const res = I._invComboCarryMarks ? await I._invComboCarryMarks(I.jobs().find(p => p.id === 'sb')) : null;
  S.readFails = false;
  const bb = I.jobs().find(p => p.id === 'bb');
  check('  the marks\' answer lost: no job left unsure for it — the marks are on it in hand already, and no invoice of it can be missing from its card',
    () => !!res && res.stop === 'unknown' && same(I.unsure(), []) && !(I.env.later || []).length && !!(bb.invoiceCombosGone || {})[l.combo.id],
    () => JSON.stringify({ res, unsure: I.unsure(), later: (I.env.later || []).length }));
}

// ── Out of step ─────────────────────────────────────────────────────────────
console.log('\n══════════ shares out of step ══════════');
{
  const fresh = async () => {
    const S = makeServer(jobs4());
    const I = load({ server: S });
    await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 400 }, { id: 'sb', amount: 600 }], F({ date: '2026-03-01', number: '5', total: 1000 }));
    const J = I.jobs();
    return { S, I, J, cid: J[0].invoices[0].combo.id };
  };
  {
    const { J, I } = await fresh();
    const tag = I.invComboTag(J[0], J[0].invoices[0]);
    check('in step: the share says what it is a share of', () => /Share of invoice 5, \$1,000\.00 over 2 jobs/.test(tag) && !/bad/.test(tag), () => tag);
    check('  and its title names each job\'s share', () => /Hempfield Baseball \$400\.00 · Hempfield Softball \$600\.00/.test(tag), () => tag);
  }
  {
    const { J, I, cid } = await fresh();
    J[1].invoices = [];
    const s = I._invComboState(cid);
    check('a share missing: out of step, the job named', () => s.problems.some(p => /Hempfield Softball has no share/.test(p)) && !s.deleted, () => JSON.stringify(s.problems));
    check('  and the row says so', () => /Out of step/.test(I.invComboTag(J[0], J[0].invoices[0])));
  }
  {
    const { J, I, cid } = await fresh();
    J[1].invoices[0].amount = '650';
    check('a share of another amount: out of step', () => I._invComboState(cid).problems.some(p => /Softball's share is \$650\.00, not \$600\.00/.test(p)));
  }
  {
    const { J, I, cid } = await fresh();
    J[1].invoices[0].combo.rev = 0;
    J[1].invoices[0].number = '4';
    const s = I._invComboState(cid);
    check('an older copy of a share: out of step, and the newest copy is the one read',
      () => s.problems.some(p => /Softball's share is an older copy/.test(p)) && s.line === J[0].invoices[0], () => JSON.stringify(s.problems));
  }
  {
    const { J, I, cid } = await fresh();
    J[3].invoices = [{ ...J[0].invoices[0], id: 'old', combo: { ...J[0].invoices[0].combo, rev: 0 } }];
    check('a share left on a job no longer covered: out of step', () => I._invComboState(cid).problems.some(p => /Football still carries a share/.test(p)));
  }
  {
    const { J, I, cid } = await fresh();
    J[0].invoices.push({ ...J[0].invoices[0], id: 'dup' });
    check('a job carrying two shares: out of step', () => I._invComboState(cid).problems.some(p => /Baseball carries 2 shares/.test(p)));
  }
  {
    const { J, I, cid } = await fresh();
    I.setJobs(J.filter(p => p.id !== 'sb'));
    check('a job it covers deleted: out of step', () => I._invComboState(cid).problems.some(p => /no longer in the job list/.test(p)));
  }
  {
    const evil = '"><img src=x onerror=alert(1)>';
    const J = jobs4();
    J[1]['project-name'] = evil;
    const S = makeServer(J);
    const I = load({ server: S });
    await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 1 }, { id: 'sb', amount: 1 }], F({ number: evil, total: 2, by: 'hand' }));
    const pj = I.jobs()[0];
    const tag = I.invComboTag(pj, pj.invoices[0]);
    check('a name or a number is shown as text, never markup', () => !tag.includes('<img') && tag.includes('&lt;img'), () => tag);
  }
}

// ── The card ────────────────────────────────────────────────────────────────
console.log('\n══════════ the card ══════════');
{
  const S = makeServer(jobs4());
  S.blobs.wh.invoices = [{ id: 'P1', date: '2026-01-05', amount: '1200', number: '', note: '' }, { id: 'P0', date: '', amount: '', number: '', note: '' }];
  const I = load({ server: S });
  await I._invComboSave({ ...NEW }, [{ id: 'bb', amount: 400 }, { id: 'sb', amount: 600 }], F({ date: '2026-03-01', number: '5', note: 'n', total: 1000 }));
  const J = I.jobs();
  const share = J[0].invoices[0];
  const html = I._invBlockHTML(J[0]);
  const row = (html.match(/<tr data-inv="[^"]*" class="inv-combo">[\s\S]*?<\/tr>/) || [''])[0];
  check('a share\'s row: every box locked, no ✕, Edit in its place, what it is a share of under its note',
    () => row && (row.match(/<input /g) || []).length === 4 && (row.match(/ disabled>/g) || []).length === 4
      && !row.includes('invSet(') && !row.includes('invDel(') && row.includes(`invComboEdit('bb','${share.id}')`) && row.includes('inv-combo-tag'),
    () => row || html);
  const plain = I._invBlockHTML(J[4]);
  check('a plain invoice: its ✕ and ⇄ — one just added, its amount still to come, too', () => plain.includes(`invComboSplit('wh','P1')`) && plain.includes(`invDel('wh','P1')`)
    && plain.includes(`invComboSplit('wh','P0')`) && !plain.includes('inv-combo-tag'), () => plain);
  check('  and "+ Combined Invoice" beside "+ Add Invoice"', () => plain.includes(`invComboNew('wh')`) && plain.includes(`invAdd('wh')`));
  const ro = load({ server: S, perm: { canEdit: false } });
  const roHtml = ro._invBlockHTML(ro.jobs()[0]) + ro._invBlockHTML(ro.jobs()[4]);
  check('without edit rights: no Edit, no ⇄, no "+ Combined Invoice", every box disabled — the share still says what it is',
    () => !roHtml.includes('invComboEdit(') && !roHtml.includes('invComboSplit(') && !roHtml.includes('invComboNew(')
      && (roHtml.match(/<input /g) || []).length === (roHtml.match(/ disabled>/g) || []).length && roHtml.includes('inv-combo-tag'), () => roHtml);
  const els = { 'inv-block-bb': { innerHTML: '' }, 'inv-total-bb': { value: '' }, 'inv-years-bb': { innerHTML: '' } };
  const I2 = load({ server: S, els });
  const pj = I2.jobs()[0];
  const was = JSON.stringify(pj);
  I2.invSet('bb', share.id, 'amount', '1', null);
  I2.invSet('bb', share.id, 'date', '2026-12-31', null);
  I2.invDel('bb', share.id);
  check('invSet and invDel leave a share alone, and draw the list as it stands', () => JSON.stringify(pj) === was
    && !I2.log.order.some(x => x.startsWith('saveProject')) && I2.log.asked.length === 0 && els['inv-block-bb'].innerHTML.includes('inv-combo-tag'),
    () => JSON.stringify(I2.log));
}

// ── Home: one invoice, however many jobs share it ───────────────────────────
console.log('\n══════════ Home: Invoiced vs Cost ══════════');
const HOME_FNS = ['projIsDone', '_homeStageOf', '_homePeriodMonths', '_homeMonthDate', '_homeMonthOf', '_homePeriodRow', '_homeInvoiceView'];
for (const file of ['tracker.html', 'paving.html']) {
  console.log(`\n[${file}]`);
  const src = read(file);
  const helpers = src.slice(src.indexOf('/* ── Invoices: what a job billed, and when'), src.indexOf('function _invTotalText('));
  const code = [helpers, extractConst(src, 'HOME_OWN_DATES'), ...HOME_FNS.map(n => extractFunction(src, n))].join('\n\n');
  const H = new Function('fmt', `${code}\n return { view: _homeInvoiceView };`)(n => Number(n).toFixed(2));
  const combo = (id, total, jobs) => ({ id, rev: 1, total: String(total), by: 'contract', jobs, at: '2026-03-02T00:00:00.000Z' });
  const C = combo('c1', 1000, [{ id: 'a', amount: '400' }, { id: 'b', amount: '350' }, { id: 'c', amount: '250' }]);
  const U = combo('u1', 90, [{ id: 'a', amount: '30' }, { id: 'b', amount: '60' }]);
  const P = [
    { id: 'a', 'project-name': 'A', status: 'Complete', invoices: [{ id: 'x1', date: '2026-03-01', amount: '400', combo: C },
      { id: 'x2', date: '2026-03-09', amount: '75' }, { id: 'x3', date: '', amount: '30', combo: U }] },
    { id: 'b', 'project-name': 'B', status: 'In Progress', invoices: [{ id: 'y1', date: '2026-03-01', amount: '350', combo: C },
      { id: 'y2', date: '', amount: '60', combo: U }] },
    { id: 'c', 'project-name': 'C', status: 'Awarded', invoices: [{ id: 'z1', date: '2026-03-01', amount: '250', combo: C }] },
  ];
  const all = H.view(P, { year: '', part: '' });
  check('every year: a combined invoice over three jobs and one of A\'s own are two invoices in 2026 on three jobs, its whole amount counted',
    () => all.rows['2026'].invoices === 2 && all.rows['2026'].jobs === 3 && all.rows['2026'].amount === 1075, () => JSON.stringify(all.rows['2026']));
  check('  and with the undated combined invoice, three invoices in all',
    () => all.totals.invoices === 3 && all.totals.jobs === 3 && all.totals.amount === 1165, () => JSON.stringify(all.totals));
  check('  each job\'s own line counts its share as an invoice of its, and says what it counted',
    () => same(all.rows['2026'].list.map(j => [j.id, j.amount, j.invoices, j.keys]),
      [['a', 475, 2, ['c:c1', 'l:a:1']], ['b', 350, 1, ['c:c1']], ['c', 250, 1, ['c:c1']]]), () => JSON.stringify(all.rows['2026'].list));
  check('  an undated combined invoice is one invoice in the No date row',
    () => all.rows[''] && all.rows[''].invoices === 1 && all.rows[''].amount === 90 && all.rows[''].jobs === 2, () => JSON.stringify(all.rows['']));
  const y26 = H.view(P, { year: '2026', part: '' });
  check('2026: one combined invoice and one of A\'s own in March, two invoices; the undated one is left out, once',
    () => y26.totals.invoices === 2 && y26.rows['2026-03'] && y26.rows['2026-03'].invoices === 2 && y26.noDateOut.invoices === 1
      && y26.noDateOut.amount === 90 && y26.noDateOut.jobs.length === 2, () => JSON.stringify({ t: y26.totals, n: y26.noDateOut }));
  const plainOnly = H.view([{ id: 'p', 'project-name': 'P', status: 'Complete', invoices: [{ id: 'q', date: '2026-01-01', amount: '5' }, { id: 'q', date: '2026-01-02', amount: '6' }] }], { year: '', part: '' });
  check('  (control) invoices of a job\'s own count one each, as before — two with the same id too', () => plainOnly.totals.invoices === 2 && plainOnly.rows['2026'].invoices === 2);
  const src2 = src.slice(src.indexOf('  const ivJobs = yr => {'), src.indexOf('  const invTipHTML = (yr, field, full) => {'));
  check('  the breakdown gathers each job\'s keys, and its foot counts distinct ones',
    () => /r\.keys\.push\(\.\.\.\(j\.keys \|\| \[\]\)\)/.test(src2) && src.includes(": k === 'diff' ? signed(sum('diff')) : new Set(list.flatMap(j => j.keys || [])).size);"));
}

// ── A job it covers archived ────────────────────────────────────────────────
// Archive Job keeps the record, marked archived, off the job list. Its
// dialog says a combined invoice it carries a share of reads short on the
// jobs left until it is shared again among them (open it from one of them and
// Save), or the job is restored. That Save stopped as "a job this invoice
// covers was added on another computer" every time, and a delete left the
// archived job's share on it, refused, named "Untitled Project".
console.log('\n══════════ a job it covers archived ══════════');
{
  const AS = '2026-12-03T15:00:00.000Z';
  // The server archives job `id`; the page holds it archived, off its job
  // list — or, `stale`, has not read the archive yet.
  const archive = (I, id, stale) => {
    Object.assign(I.server.blobs[id], { archived: true, archivedAt: AS, archivedBy: 'Office' });
    if (stale) return;
    I.setArchived([...I.archived(), clone(I.server.blobs[id])]);
    I.setJobs(I.jobs().filter(p => p.id !== id));
  };
  const shareOn = (S, id) => (S.blobs[id].invoices || []).filter(l => l.combo).map(l => Number(l.amount));
  const made = async (parts, total) => {
    const S = makeServer(jobs4());
    const I = load({ server: S });
    await I._invComboSave({ ...NEW }, parts, F({ total, by: 'hand' }));
    reread(I);
    return { S, I };
  };
  const edit = I => editOf(I, 'bb', (I.jobs().find(p => p.id === 'bb').invoices || []).find(l => l.combo).id);
  const three = [{ id: 'bb', amount: 100 }, { id: 'sb', amount: 100 }, { id: 'sc', amount: 100 }];
  {
    const { S, I } = await made(three, 300);
    archive(I, 'sc');
    const res = await I._invComboSave(edit(I), [{ id: 'bb', amount: 150 }, { id: 'sb', amount: 150 }], F({ total: 300, by: 'hand' }));
    check('shared again among the jobs left, as the archive\'s dialog says: saved — not stopped as a job added on another computer',
      () => res.done && !res.stop && !I.log.alerts.length, () => JSON.stringify(res));
    check('  the jobs left carry $150 each on the server, and the archived job\'s share is taken off it',
      () => same(shareOn(S, 'bb'), [150]) && same(shareOn(S, 'sb'), [150]) && same(shareOn(S, 'sc'), []),
      () => JSON.stringify([shareOn(S, 'bb'), shareOn(S, 'sb'), shareOn(S, 'sc')]));
    check('  the change to it named its archive, and it is still archived as it was',
      () => S.log.some(e => e.id === 'sc' && e.archivedAs === AS) && S.log.filter(e => e.id !== 'sc').every(e => e.archivedAs === undefined)
        && S.blobs.sc.archived === true && S.blobs.sc.archivedAt === AS, () => JSON.stringify(S.log.map(e => [e.id, e.archivedAs])));
    check('  no banner, and $300 billed in all', () => !I.log.banners.length && billed(S) === 300, () => I.log.banners.join(' | ') + ' ' + billed(S));
  }
  {
    const { S, I } = await made([{ id: 'bb', amount: 100 }, { id: 'sc', amount: 100 }], 200);
    archive(I, 'sc');
    const res = await I._invComboSave(edit(I), [{ id: 'bb', amount: 200 }], F({ total: 200, by: 'hand' }));
    check('one job left: it takes the whole invoice, its archived partner\'s share taken off',
      () => res.done && same(shareOn(S, 'bb'), [200]) && same(shareOn(S, 'sc'), []), () => JSON.stringify({ res, bb: shareOn(S, 'bb'), sc: shareOn(S, 'sc') }));
  }
  {
    const { S, I } = await made(three, 300);
    archive(I, 'sc');
    const res = await I._invComboDelete(edit(I));
    check('deleted: off every job, the archived one too, with no banner',
      () => res.done && !(res.failed || []).length && ['bb', 'sb', 'sc'].every(id => !shareOn(S, id).length) && !I.log.banners.length,
      () => JSON.stringify({ res, banners: I.log.banners, sc: shareOn(S, 'sc') }));
    check('  the job is still archived', () => S.blobs.sc.archived === true && S.blobs.sc.archivedAt === AS);
  }
  {
    const { S, I } = await made(three, 300);
    archive(I, 'sc', true);
    const res = await I._invComboSave(edit(I), [{ id: 'bb', amount: 90 }, { id: 'sb', amount: 110 }, { id: 'sc', amount: 100 }], F({ total: 300, by: 'hand', note: 'x' }));
    check('a page that has not read the archive: its change to the archived job refused, named on the banner',
      () => (res.failed || []).includes('sc') && S.blobs.sc.archived === true && (S.blobs.sc.invoices || []).every(l => !l.combo || l.note !== 'x')
        && I.log.banners.some(b => /Hempfield Soccer/.test(b)), () => JSON.stringify({ res, banners: I.log.banners }));
  }
  for (const [what, since] of [['archived again', b => { b.archivedAt = '2026-12-04T09:00:00.000Z'; }],
                               ['restored', b => { b.archived = false; b.restoredAt = '2026-12-04T09:00:00.000Z'; }]]) {
    const { S, I } = await made(three, 300);
    archive(I, 'sc');
    since(S.blobs.sc);
    const res = await I._invComboSave(edit(I), [{ id: 'bb', amount: 150 }, { id: 'sb', amount: 150 }], F({ total: 300, by: 'hand' }));
    check(`the job ${what} on another computer since this page read it: the page is behind, nothing written`,
      () => res.stop === 'behind' && same(shareOn(S, 'bb'), [100]) && same(shareOn(S, 'sc'), [100]), () => JSON.stringify(res));
  }
  {
    const { S, I } = await made(three, 300);
    archive(I, 'sc');
    S.fails.sc = 5;
    const res = await I._invComboDelete(edit(I));
    check('a delete that could not reach the archived job names it on the banner, not as an untitled job',
      () => (res.failed || []).includes('sc') && I.log.banners.some(b => /not taken off Hempfield Soccer/.test(b)) && !I.log.banners.some(b => /Untitled/.test(b)),
      () => JSON.stringify({ res, banners: I.log.banners }));
  }
}

// ── A phone's daily entry ───────────────────────────────────────────────────
console.log('\n══════════ a phone\'s daily entry ══════════');
for (const file of ['tracker.html', 'paving.html', 'kiewit-pinetree.html']) {
  const fn = extractFunction(read(file), 'submitMobileEntry');
  check(`${file}: the entry does not save the phone's copy of the job over the server's; the job list's stamp still moves`,
    () => !/saveProject\(/.test(fn) && /if \(_projectsLoaded\) saveProjectIndex\(\);/.test(fn), () => (fn.match(/.*saveProject.*/g) || []).join(' | '));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
