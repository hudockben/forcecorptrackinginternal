#!/usr/bin/env node
'use strict';
/**
 * Construction templates, Scale of Economy entries and unit settings saved
 * one change at a time, build 8 (PR 5 G4): tracker.html, paving.html and
 * kiewit-pinetree.html run for real.
 *
 * Run: node scripts/test-g4-block.js
 *
 * Before build 8 each of these saves put the page's whole copy of the key
 * over the stored one (apiPut): a template saved in one tab was dropped by a
 * delete in another whose menu was read before it; the menu was read once
 * per tab and never again, and a failed read was taken as no templates; two
 * tabs sending Scale of Economy entries at once kept one tab's; a unit set
 * in one tab put back every unit the other had changed meanwhile, and its
 * jobs' bid units were rewritten whether the unit landed or not. From build
 * 8 the page still changes its copy and calls its save function; the list
 * block sends each difference as an operation (POST /api/data/<key>), and a
 * unit is one set (or clearing) of its own map key, its jobs rewritten only
 * once it lands.
 *
 * Over the pages' own code (the list block, the templates' and the Scale of
 * Economy's registrations, saves, loads and _pollSoe, _soeSetUnit, the job
 * block's leave prompt) and a stub server running the server's own rules
 * (scripts/lib/list-stub.js over api/lib/list-entries.js), each tab a
 * sandbox of its own with clocks the test sets, checked here (spec G4
 * T1-T8, and 11.2 (a) / 11.6 C3):
 *
 *   - T1: [Y, Z] stored when tab B read them; A saves X; B deletes Y: X and
 *     Z stand, Y is gone (B's read failing at the delete included);
 *   - T2: a menu opened again shows a template saved in another tab since;
 *   - T3: two tabs send Scale of Economy entries at once: both stored; a
 *     manual delete removes that entry alone;
 *   - T4: levels by the endpoint's own rule, and a refusal shown in words;
 *   - T5: applying a template still goes through the schedule's own save
 *     (force, on its base); one deleted meanwhile is not applied;
 *   - T7: a failed template read, then a template saved: one add, no remove,
 *     sent once a read answers (the retry timer reads again);
 *   - T8: two units changed in two tabs both stored; the same unit in both:
 *     the later change stands (rule 8 by elapsed times), and the person
 *     whose value was not kept is told, naming the unit;
 *   - 11.2: a unit set answered Conflict (not newer) saves no job; a set
 *     answered Busy, then ok from the timer, saves the jobs once; an answer
 *     lost and replayed saves them once; a clear is a remove with expect;
 *   - _pollSoe puts the page's unsaved changes on what it reads;
 *   - found in review: a unit committed as the page shows it (nothing to
 *     send) moves no job until a read shows it stored, and the person is
 *     told where it is not; a clear answered from its receipt is read
 *     before its jobs are cleared; the same unit committed while its set is
 *     out waits for that set; a unit change a day old settled by a read
 *     (landed, sent again as new, or left and told); a set and a clear
 *     weighed by when each was made, a waiting change keeping its first
 *     stamp; a code with letters kept as typed, a clear on its way shown at
 *     once; a held set leaving a bid unit changed since as it is, its jobs'
 *     change stamped when the unit was set; the units read waiting for a
 *     Scale of Economy box only; a read resetting the chart's figures;
 *   - a template applied or saved while another job is opened before the
 *     templates are read: never put on, or taken from, the other job; one
 *     already deleted by someone else an information line; a read while a
 *     menu is in use filling the menus;
 *   - build 8 on all four pages, Mansio built from Kiewit, the list block
 *     the same on all four, 'cs-template' and 'scale' among the records
 *     kinds the pages read again, no whole save of these keys left.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const { sliceSource, requireFn } = require('./lib/fn-source');
const { listServer } = require('./lib/list-stub');
const LE = require('../api/lib/list-entries');

const ROOT = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const FILES = { tracker: 'tracker.html', paving: 'paving.html', kiewit: 'kiewit-pinetree.html' };
const SRC = Object.fromEntries(Object.entries(FILES).map(([k, f]) => [k, read(f)]));
const PFX = { tracker: 'fct_', paving: 'fct_paving_', kiewit: 'fct_kiewit_' };
const KEYS = page => ({
  scale: PFX[page] + 'scale_manual', units: PFX[page] + 'soe_units',
  templates: page === 'paving' ? null : PFX[page] + 'conschedule_templates',
});

let passed = 0, failed = 0;
function ok(label, cond, detail) {
  let good = false, why;
  try { good = Boolean(typeof cond === 'function' ? cond() : cond); } catch (e) { why = 'threw: ' + e.message; }
  if (good) { passed++; console.log('  ✓ ' + label); return; }
  failed++;
  if (why === undefined && detail !== undefined) { try { why = typeof detail === 'function' ? detail() : (typeof detail === 'string' ? detail : JSON.stringify(detail)); } catch (e) { why = String(e); } }
  console.error('  ✗ ' + label + (why ? '  — ' + String(why).slice(0, 700) : ''));
}
const section = t => console.log(`\n══ ${t}`);
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN;
const J = v => JSON.stringify(v);

// ── The pages' code, lifted ─────────────────────────────────────────────
function tryLift(fn) { try { return fn(); } catch (e) { return { error: e.message }; } }
const asyncFn = (src, name) => 'async ' + requireFn(src, name);
// A function a build may not have (a check of what it lacks fails, not the lift).
const optFn = (src, name) => { try { return requireFn(src, name); } catch { return ''; } };
const constLine = (src, name) => {
  const m = new RegExp(`^const ${name}\\s*=.*$`, 'm').exec(src);
  if (!m) throw new Error(`${name} not found`);
  return m[0];
};
function liftPage(page) {
  const src = SRC[page];
  const core = [];
  core.push(['_jobNow', '_jobElapsed', '_jobNewer', '_jobShown', '_jobJoinNames', '_jobQueue', '_keepaliveTake', 'apiPutAnswer'].map(n => requireFn(src, n)).join('\n'));
  core.push(asyncFn(src, '_jobAnswer'), asyncFn(src, 'apiGetChecked'));
  core.push(['_jobUnsavedNames', '_jobSignOut', '_jobSignoutNote'].map(n => requireFn(src, n)).join('\n'));
  const bu = src.indexOf("window.addEventListener('beforeunload', e => {\n  if (_loggingOut) return;");
  if (bu < 0) throw new Error('the job block\'s leave prompt not found');
  core.push(src.slice(bu, src.indexOf('\n});', bu) + 4));
  core.push(sliceSource(src, '/* ══ LIST SAVES: begin', '/* ══ LIST SAVES: end', `${page} list block`, 'function _listMapSet('));
  const own = [];
  own.push(constLine(src, 'SCALE_MANUAL_KEY'), constLine(src, 'SOE_UNITS_KEY'));
  own.push(asyncFn(src, 'loadScaleManualEntries'), requireFn(src, 'saveScaleManualEntries'), asyncFn(src, 'loadSoeUnitOverrides'));
  own.push(sliceSource(src, '// ── Scale of Economy — saved one change at a time', '// ── Scale of Economy — sent-entries helpers',
    `${page}'s Scale of Economy registrations`, '_listRegister(SOE_UNITS_KEY'));
  own.push(requireFn(src, '_soeDeleteManual'), requireFn(src, '_soeSendConfirm'), requireFn(src, '_soeSetUnit'), optFn(src, '_soeBidUnits'), requireFn(src, '_soeUnitToJobs'), asyncFn(src, '_pollSoe'));
  if (page !== 'paving') {
    own.push(sliceSource(src, '/* ── templates (reusable task lists across jobs)', '/* ── view helpers', `${page}'s templates`, 'async function _csDeleteTemplate'));
  }
  return { core: core.join('\n'), own: own.join('\n') };
}
const LIFT = Object.fromEntries(Object.keys(FILES).map(p => [p, tryLift(() => liftPage(p))]));
for (const p of Object.keys(FILES)) {
  ok(`${FILES[p]}: the list block (with map keys), the Scale of Economy's${p === 'paving' ? '' : ' and the templates\''} saves and the leave prompt lift`, !LIFT[p].error, LIFT[p].error);
}
const LIFTED = Object.values(LIFT).every(l => !l.error);

// ── The world: true time, a server per key, tabs ────────────────────────
const world = { t: 1_800_000_000_000, timers: [] };
let servers = {};
function srv(key, init) {
  const s = listServer(key, init, { now: () => world.t });
  servers[key] = s;
  return s;
}
function freshServers(map) { servers = {}; Object.keys(map).forEach(k => srv(k, map[k])); }

const settle = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
async function advance(ms) {
  const end = world.t + ms;
  for (;;) {
    const due = world.timers.filter(x => !x.dead && x.at <= end).sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    world.t = Math.max(world.t, due.at);
    if (due.every) due.at += due.every; else due.dead = true;
    try { due.fn(); } catch (e) { console.error('timer threw', e); }
    await settle();
  }
  world.t = end;
  await settle();
}

let tabNo = 0;
function makeTab(opts) {
  opts = opts || {};
  const page = opts.page || 'tracker';
  const tab = {
    name: opts.name || `tab${++tabNo}`, page, skew: opts.skew || 0, monoOff: 1000 + Math.floor(Math.random() * 1000),
    notices: new Map(), log: [], hooks: [], listeners: {}, draws: [], confirms: [], confirmAnswer: true, alerts: [],
    session: { over: false }, active: null, visibility: 'visible', storage: new Map(), promptAnswer: null,
    jobSaves: [], jobStamps: [], scheduleSaves: [], menus: {}, pop: null,
  };
  const wall = () => world.t + tab.skew;
  const mono = () => world.t - 1_799_000_000_000 + tab.monoOff;
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(wall()); }
    static now() { return wall(); }
  }
  const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => clone(body === undefined ? null : body) });
  async function fetchStub(url, init) {
    const req = { url: String(url), method: (init && init.method) || 'GET', body: init && init.body ? JSON.parse(init.body) : null, keepalive: Boolean(init && init.keepalive) };
    tab.log.push(req);
    for (const h of tab.hooks.slice()) {
      const r = h(req);
      if (!r) continue;
      if (r.hold) await r.hold;
      if (r.drop) { route(req); if (r.after) r.after(); throw new TypeError('Failed to fetch'); }
      if (r.throw) throw new TypeError('Failed to fetch');
      if (r.status) return resp(r.status, r.body);
    }
    const r = route(req);
    return resp(r.status, r.body);
  }
  function route(req) {
    const m = /^\/api\/data\/([A-Za-z0-9_-]+)(\?.*)?$/.exec(req.url);
    const s = m && servers[m[1]];
    if (!s) return { status: 404, body: { error: 'Not found' } };
    const qs = m[2] || '';
    if (req.method === 'POST' && !qs) return s.post(req.body);
    if (req.method === 'GET' && qs === '?versions=1') return { status: 200, body: s.read() };
    return { status: 404, body: { error: 'Not found' } };
  }
  const timers = {
    setTimeout: (fn, ms) => { const x = { at: world.t + (Number(ms) || 0), fn }; world.timers.push(x); return x; },
    clearTimeout: x => { if (x) x.dead = true; },
    setInterval: (fn, ms) => { const x = { at: world.t + ms, fn, every: ms }; world.timers.push(x); return x; },
  };
  const storage = {
    getItem: k => (tab.storage.has(k) ? tab.storage.get(k) : null),
    setItem: (k, v) => { tab.storage.set(k, String(v)); },
    removeItem: k => { tab.storage.delete(k); },
  };
  const doc = {
    get activeElement() { return tab.active; },
    get visibilityState() { return tab.visibility; },
    addEventListener(type, fn) { (tab.listeners[type] = tab.listeners[type] || []).push(fn); },
    getElementById: id => {
      if (id === 'soe-send-pop') return tab.pop;
      if (id === 'soe-send-label') return { value: '' };
      if (id === 'cs-tmpl-apply' || id === 'cs-tmpl-delete') return tab.menus[id] || (tab.menus[id] = { innerHTML: '' });
      return null;
    },
    querySelector: () => null,
  };
  const ctx = vm.createContext({
    console, JSON, Math, Object, Array, String, Number, Boolean, Promise, Set, Map, Error, TypeError, RegExp, Symbol, Infinity, NaN, isFinite, parseFloat, parseInt,
    TextEncoder, Uint8Array, Date: FakeDate, performance: { now: mono }, AbortController,
    crypto: require('crypto').webcrypto, encodeURIComponent,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, setInterval: timers.setInterval,
    document: doc, window: { addEventListener(type, fn) { (tab.listeners['w:' + type] = tab.listeners['w:' + type] || []).push(fn); } },
    localStorage: storage, sessionStorage: storage,
    fetch: fetchStub, API_BASE: '/api', fctToken: 'tok', FCT_PAGE_REV: '8', fctUser: { name: 'Pat Tester' },
    logout() { tab.loggedOut = true; }, _showPageOutOfDate() {},
    _fctSessionOver: () => tab.session.over,
    _jobNotice(key, text, o) { tab.notices.set(key, { text, until: (o && o.until) || '', info: Boolean(o && o.info) }); },
    _jobNoticeClear(key) { tab.notices.delete(key); },
    _jobRetryers: [],
    _jobNameOf: id => id,
    confirm(msg) { tab.confirms.push(msg); return tab.confirmAnswer; },
    alert(msg) { tab.alerts.push(msg); },
    prompt() { return tab.promptAnswer; },
  });
  const prelude = `
    var _loggingOut = false;
    const _jobUnsavedCheckers = [], _jobSignedOutNamers = [];
    const _saveProjTimers = {}, _biSavePending = {}, _bidSavesOut = {}, _jobQ = {};
    var perm = { canSeeJobCost: true };
    let activeTab = 'scale', _projSubAggCache = null;
    let scaleManualEntries = [], soeUnitOverrides = {};
    let projectsList = [];
    function saveProject(id) {
      const p = projectsList.find(x => x.id === id);
      __tab.jobSaves.push({ id, units: (p && p.bidItems || []).map(b => b.unit) });
      // When the change was made, as the job block will stamp it (_jobTouch).
      const q = _jobQ[id];
      __tab.jobStamps.push({ id, t0: q && q.t0 ? { wall: q.t0.wall, mono: q.t0.mono } : null });
    }
    function renderScaleOfEconomy() { __tab.draws.push('scale'); }
    let _csTemplates = null, _csData = null, _csProjId = null, _csForce = false, _csUidNo = 0;
    function _csUid() { return __tab.name + '-' + (++_csUidNo); }
    function _csRowDuration(r) { return r.duration || ''; }
    function _csSchedOf(r) { return r.sched || 'dates'; }
    function _csEsc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
    function _csScheduleSave() { __tab.scheduleSaves.push({ force: _csForce, rows: JSON.parse(JSON.stringify(_csData.rows)) }); }
    function renderConstructionSchedule() { __tab.draws.push('schedule'); }
  `;
  vm.runInContext(prelude + LIFT[page].core + '\n' + LIFT[page].own, Object.assign(ctx, { __tab: tab }));
  tab.ctx = ctx;
  tab.keys = KEYS(page);
  tab.run = code => vm.runInContext(code, ctx);
  tab.q = key => tab.run(`_listQueue(${J(key)})`);
  tab.load = async key => { tab.run(`_listRead(${J(key)})`); await settle(); };
  tab.loadAll = async () => { for (const k of Object.values(tab.keys)) if (k) await tab.load(k); };
  tab.retry = async () => { tab.run('_jobRetryers.forEach(f => f())'); await settle(); };
  tab.unsaved = () => clone(tab.run('_jobUnsavedNames()'));
  tab.posts = key => tab.log.filter(r => r.method === 'POST' && (!key || r.url === `/api/data/${key}`));
  tab.puts = () => tab.log.filter(r => r.method === 'PUT');
  tab.gets = key => tab.log.filter(r => r.method === 'GET' && (!key || r.url.startsWith(`/api/data/${key}?`)));
  tab.line = re => [...tab.notices.entries()].find(([k, v]) => re.test(k) || re.test(v.text));
  tab.lines = () => [...tab.notices.entries()].map(([k, v]) => `${k}: ${v.text}`);
  tab.fire = async type => { (tab.listeners[type] || []).forEach(f => f()); await settle(); };
  tab.leaveAsks = () => {
    const e = { prevented: false, preventDefault() { this.prevented = true; }, returnValue: undefined };
    (tab.listeners['w:beforeunload'] || []).forEach(f => f(e));
    return e.prevented;
  };
  // A box of the Scale of Economy in use (or another one on the page).
  tab.box = inScale => ({ tagName: 'INPUT', isConnected: true, value: '', closest: sel => (inScale && /#tab-scale/.test(sel) ? {} : null) });
  tab.get = expr => clone(tab.run(expr));
  // The send-to-Scale-of-Economy popover, as _soeSendFromCT leaves it.
  tab.send = (rows) => {
    tab.pop = { _projects: rows.map(r => Object.assign({ costCode: '100', subCode: '01', run_qty: 1000, total_cost: 5000, labor_hrs: 10, equip_hrs: 5, bid_qty: 1000, bid_unit_cost: 5 }, r)),
      _sourceBtn: null, remove() { tab.pop = null; } };
    tab.run('_soeSendConfirm()');
  };
  return tab;
}
// A hold: the request waits for `gate.open()` before it reaches the server.
function gate() { let open; const p = new Promise(r => { open = r; }); return { p, open }; }
const ids = list => (Array.isArray(list) ? list : []).map(x => x && x.id);
const TPL = (id, name, rows) => ({ id, name, rows: rows || [{ kind: 'task', description: `${name} task`, tid: id + '-r1', schedRef: '' }] });
const ENTRY = (id, label, code) => ({ id, label, cost_code: code || '100', sub_code: '01', run_qty: 1000, total_cost: 5000, labor_hrs: 10, equip_hrs: 5, bid_qty: 1000, bid_unit_cost: 5, created_at: '2026-12-01' });
const JOBS = () => [
  { id: 'j1', bidItems: [{ id: 'b1', cost_code: '100', sub_code: '01', unit: 'TN' }, { id: 'b2', cost_code: '200', sub_code: '02', unit: 'SF' }] },
  { id: 'j2', bidItems: [{ id: 'b3', cost_code: '100', sub_code: '01', unit: 'TN' }] },
  { id: 'j3', bidItems: [{ id: 'b4', cost_code: '300', sub_code: '', unit: 'EA' }] },
];

(async () => {
  // ── Source checks ──
  section('Build 11 on every page; Mansio built from Kiewit; the list block the same on all four; no whole save of these keys left');
  {
    const pages = ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'];
    for (const f of pages) ok(`${f}: FCT_PAGE_REV is '11'`, /\nconst FCT_PAGE_REV = '11';\n/.test(read(f)));
    let check = null;
    try { check = execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-kiewit-mansio.js'), '--check'], { cwd: ROOT, encoding: 'utf8' }); } catch (e) { check = null; }
    ok('kiewit-mansio.html is built from kiewit-pinetree.html (build-kiewit-mansio --check)', check !== null && /up to date/.test(check), check);
    const blocks = pages.map(f => { try { return sliceSource(read(f), '/* ══ LIST SAVES: begin', '/* ══ LIST SAVES: end', f); } catch (e) { return null; } });
    ok('the list block is word for word the same on the four pages', blocks[0] && blocks.every(b => b === blocks[0]));
    ok('  and it sends a map key\'s value (_listWire), and knows map keys (_listMapSet)', blocks[0] && /'fields', 'value', 'expect'/.test(blocks[0]) && /function _listMapSet\(/.test(blocks[0]));
    for (const f of pages) {
      const s = read(f);
      const pre = f === 'tracker.html' ? 'fct_' : f === 'paving.html' ? 'fct_paving_' : f === 'kiewit-pinetree.html' ? 'fct_kiewit_' : 'fct_mansio_';
      ok(`${f}: no whole save of the Scale of Economy entries or units (no apiPut of ${pre}scale_manual or ${pre}soe_units)`,
        !new RegExp(`apiPut\\(\\s*'${pre}(?:scale_manual|soe_units)'`).test(s) && !/apiPut\(\s*SCALE_MANUAL_KEY|apiPut\(\s*SOE_UNITS_KEY/.test(s));
      ok(`${f}: saveSoeUnitOverrides is gone; _soeSetUnit sends one set through the list block (_listMapSet)`,
        !/saveSoeUnitOverrides/.test(s) && /function _soeSetUnit\([^)]*\) \{[\s\S]{0,1400}_listMapSet\(SOE_UNITS_KEY/.test(s));
      ok(`${f}: the loads read through the list block (a failed read never taken as none)`,
        /async function loadScaleManualEntries\(\) \{[\s\S]{0,500}await _listRead\(SCALE_MANUAL_KEY\);/.test(s) && /async function loadSoeUnitOverrides\(\) \{[\s\S]{0,200}await _listRead\(SOE_UNITS_KEY\);/.test(s));
      const kinds = (/const _RECORDS_KINDS = [\s\S]*?\]\);/.exec(s) || [''])[0];
      const hasTpl = f !== 'paving.html';
      ok(`${f}: 'scale'${hasTpl ? " and 'cs-template'" : ''} among the records it reads again${hasTpl ? '' : " ('cs-template' not: no templates here)"}`,
        /'scale'/.test(kinds) && /'cs-template'/.test(kinds) === hasTpl
        && /kind === 'scale'\) \{\s*_pollSoe\(\)/.test(s) && (!hasTpl || /kind === 'cs-template'\) \{\s*if \(document\.getElementById\('cs-tmpl-apply'\)\) _csTemplatesOpened\(\);/.test(s)), kinds);
      if (hasTpl) {
        ok(`${f}: the templates save no whole copy (_csPersistTemplates gone, no apiPut of the templates key)`,
          !/_csPersistTemplates/.test(s) && !new RegExp(`apiPut\\(\\s*'${pre}conschedule_templates'`).test(s));
        ok(`${f}: the menus read again on every opening (mousedown and focus), and are always drawn`,
          /<select id="cs-tmpl-apply" onmousedown="_csTemplatesOpened\(\)" onfocus="_csTemplatesOpened\(\)"/.test(s)
          && /<select id="cs-tmpl-delete" onmousedown="_csTemplatesOpened\(\)" onfocus="_csTemplatesOpened\(\)"/.test(s));
        // T5: applying a template is the schedule's own save, on its base, with force.
        ok(`${f}: a schedule is still saved by _csSend on its base with force (PR 4's path, T5)`,
          /async function _csSend\(keepalive\) \{[\s\S]{0,900}apiPutAnswer\(key, payload, \{ baseVersion: base && base\.v, force,/.test(s));
      }
    }
  }

  // ── Levels (T4) ──
  section('Who may change templates, Scale of Economy entries and units (T4): the endpoint\'s own rule');
  {
    const who = (div, level) => ({ divisionRoles: { [div]: level }, role: level });
    const add = { op: 'add', entry: { id: 'x' } };
    const set = { op: 'set', match: '100||01', value: 'SY', expect: '' };
    const tpl = d => `fct_${d === 'turf' ? '' : d + '_'}conschedule_templates`;
    ok('Turf level 2: a template refused, in words', /Construction templates are changed by sales, level 3 and admin only/.test(String(LE.levelRefusal(who('turf', 'level2'), tpl('turf'), '', add))));
    ok('Turf level 1: a template refused', LE.levelRefusal(who('turf', 'level1'), tpl('turf'), '', add) !== null);
    for (const level of ['sales', 'level3', 'admin']) ok(`Turf ${level}: a template allowed`, LE.levelRefusal(who('turf', level), tpl('turf'), '', add) === null);
    for (const d of ['kiewit', 'mansio']) {
      for (const level of ['level2', 'level3', 'admin']) ok(`${d} ${level}: a template allowed`, LE.levelRefusal(who(d, level), tpl(d), '', add) === null);
      ok(`${d} level 1: a template refused, in words`, /changed by level 2, level 3 and admin only/.test(String(LE.levelRefusal(who(d, 'level1'), tpl(d), '', add))));
    }
    for (const d of ['turf', 'paving', 'kiewit', 'mansio']) {
      const pre = d === 'turf' ? 'fct_' : `fct_${d}_`;
      for (const level of ['level1', 'level2', 'sales']) {
        ok(`${d} ${level}: a Scale of Economy entry and a unit refused, in words`,
          /Scale of Economy entries are changed by level 3 and admin only/.test(String(LE.levelRefusal(who(d, level), pre + 'scale_manual', '', add)))
          && /Scale of Economy units are changed by level 3 and admin only/.test(String(LE.levelRefusal(who(d, level), pre + 'soe_units', '', set))));
      }
      for (const level of ['level3', 'admin']) {
        ok(`${d} ${level}: both allowed`, LE.levelRefusal(who(d, level), pre + 'scale_manual', '', add) === null && LE.levelRefusal(who(d, level), pre + 'soe_units', '', set) === null);
      }
    }
  }

  if (!LIFTED) {
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(1);
  }

  for (const page of ['tracker', 'kiewit']) {
    const K = KEYS(page);
    // ── T1 ──
    section(`${FILES[page]}: [Y, Z] read by tab B; A saves X; B deletes Y: X and Z stand, Y is gone (T1)`);
    for (const failAtDelete of [false, true]) {
      freshServers({ [K.templates]: [TPL('y', 'Stand-in Fields'), TPL('z', 'Stand-in Courts')] });
      const A = makeTab({ page }), B = makeTab({ page });
      for (const t of [A, B]) { t.run('_csTemplatesOpened()'); await settle(); }
      ok(`${failAtDelete ? '(B\'s read fails at the delete) ' : ''}both menus read [Y, Z]`, J(ids(A.get('_csTemplates'))) === '["y","z"]' && J(ids(B.get('_csTemplates'))) === '["y","z"]');
      A.run(`_csData = { rows: [{ id: 'r1', kind: 'task', description: 'Excavate', duration: 3 }, { id: 'r2', kind: 'task', description: 'Base', schedRef: 'r1' }] }`);
      A.promptAnswer = 'Stand-in Track';
      A.run('_csSaveAsTemplate()');
      await settle(); await advance(SEC);
      const x = (servers[K.templates].value || []).find(t => t.name === 'Stand-in Track');
      ok('  A\'s template is stored (one add)', x && A.posts(K.templates).length === 1 && J(A.posts(K.templates)[0].body.ops.map(o => o.op)) === '["add"]',
        J(A.posts(K.templates).map(p => p.body)));
      ok('  its rows as the page maps them (a "same time as" link kept by tid)', x && x.rows.length === 2 && x.rows[1].schedRef === 'r1' && x.rows[0].tid === 'r1' && !x.rows[0].start);
      if (failAtDelete) B.hooks.push(req => (req.method === 'GET' ? { status: 500, body: {} } : null));
      B.run(`_csDeleteTemplate('y', 'Stand-in Fields')`);
      await settle(); await advance(SEC);
      const stored = servers[K.templates].value;
      ok('  X and Z stand, Y is gone', J(ids(stored).sort()) === J([x && x.id, 'z'].sort()), J(ids(stored)));
      const bp = B.posts(K.templates);
      ok('  B sent one remove of Y, with what it had as expect, and nothing whole', bp.length === 1 && bp[0].body.ops.length === 1 && bp[0].body.ops[0].op === 'remove'
        && bp[0].body.ops[0].match === 'y' && bp[0].body.ops[0].list === '' && bp[0].body.ops[0].expect && bp[0].body.ops[0].expect.name === 'Stand-in Fields'
        && A.puts().length === 0 && B.puts().length === 0, J(bp.map(p => p.body)));
      ok('  B asked before deleting, naming the template', B.confirms.length === 1 && /Stand-in Fields/.test(B.confirms[0]), J(B.confirms));
      if (!failAtDelete) ok('  and B\'s menu now holds X and Z', J(ids(B.get('_csTemplates')).sort()) === J([x && x.id, 'z'].sort()) && /Stand-in Track/.test(B.menus['cs-tmpl-apply'].innerHTML), B.menus['cs-tmpl-apply'] && B.menus['cs-tmpl-apply'].innerHTML);
      ok('  no line on either page', A.lines().length === 0 && B.lines().length === 0, J([A.lines(), B.lines()]));
    }

    // ── T2 ──
    section(`${FILES[page]}: a menu opened again shows a template saved in another tab since (T2)`);
    {
      freshServers({ [K.templates]: [TPL('y', 'Stand-in Fields')] });
      const A = makeTab({ page }), B = makeTab({ page });
      for (const t of [A, B]) { t.run('_csTemplatesOpened()'); await settle(); }
      A.run(`_csData = { rows: [{ id: 'r1', kind: 'task', description: 'Excavate' }] }`);
      A.promptAnswer = 'Stand-in Track';
      A.run('_csSaveAsTemplate()');
      await settle(); await advance(SEC);
      ok('B\'s menu before it is opened again: Y alone', !/Stand-in Track/.test(B.menus['cs-tmpl-apply'].innerHTML));
      const g0 = B.gets(K.templates).length;
      B.run('_csTemplatesOpened()'); await settle();
      ok('B opens the menu: it reads again (apiGetChecked, versions=1)', B.gets(K.templates).length === g0 + 1 && /\?versions=1$/.test(B.gets(K.templates).pop().url));
      ok('  and both menus (Apply, Delete) show A\'s template', /Stand-in Track/.test(B.menus['cs-tmpl-apply'].innerHTML) && /Stand-in Track/.test(B.menus['cs-tmpl-delete'].innerHTML),
        B.menus['cs-tmpl-apply'].innerHTML);
      // A second opening while the first read is out reads once.
      const hold = gate();
      B.hooks.push(req => (req.method === 'GET' && !B.held ? (B.held = true, { hold: hold.p }) : null));
      const g1 = B.gets(K.templates).length;
      B.run('_csTemplatesOpened()'); B.run('_csTemplatesOpened()'); await settle();
      ok('  pressed and focused at once (two openings): one read', B.gets(K.templates).length === g1 + 1);
      ok('  "Reading the saved templates…" is not shown over templates already read', !/Reading the saved/.test(B.menus['cs-tmpl-apply'].innerHTML));
      hold.open(); await settle();
      // An empty list loaded says so; it is not a failed read.
      freshServers({ [K.templates]: [] });
      const C = makeTab({ page });
      C.run('_csTemplatesOpened()'); await settle();
      ok('none saved: the menu says "No templates saved yet"', /No templates saved yet/.test(C.menus['cs-tmpl-apply'].innerHTML), C.menus['cs-tmpl-apply'].innerHTML);
    }

    // ── T7 ──
    section(`${FILES[page]}: a failed template read, then a template saved: one add, no remove (T7)`);
    {
      freshServers({ [K.templates]: [TPL('y', 'Stand-in Fields'), TPL('z', 'Stand-in Courts')] });
      const A = makeTab({ page });
      A.failReads = true;
      A.hooks.push(req => (req.method === 'GET' && A.failReads ? { status: 500, body: {} } : null));
      A.run('_csTemplatesOpened()'); await settle();
      ok('the read failed: no templates taken (null, not [])', A.get('_csTemplates') === null);
      ok('  the menu says they could not be read, never "No templates saved yet"', /could not be read/.test(A.menus['cs-tmpl-apply'].innerHTML) && !/No templates saved yet/.test(A.menus['cs-tmpl-apply'].innerHTML),
        A.menus['cs-tmpl-apply'].innerHTML);
      A.run(`_csData = { rows: [{ id: 'r1', kind: 'task', description: 'Excavate' }] }`);
      A.promptAnswer = 'Stand-in Track';
      A.run('_csSaveAsTemplate()');
      await settle(); await advance(SEC);
      ok('  the template saved meanwhile is kept on the page and not sent (the list has not loaded)', A.posts().length === 0 && J(A.get('_csTemplates').map(t => t.name)) === '["Stand-in Track"]');
      ok('  with its line ("not saved yet ... sent once the list loads")', A.line(/unloaded/) && /Construction Templates list is not saved yet/.test(A.line(/unloaded/)[1].text), A.lines());
      ok('  and the leave prompt asks', A.leaveAsks() && J(A.unsaved()).includes('Construction Templates'), A.unsaved());
      A.failReads = false;
      await A.retry(); await advance(SEC);
      const p = A.posts(K.templates);
      ok('the retry timer reads again; the save sends one add and no remove', p.length === 1 && J(p[0].body.ops.map(o => o.op)) === '["add"]', J(p.map(x => x.body)));
      const three = J(['Stand-in Courts', 'Stand-in Fields', 'Stand-in Track']);
      ok('  Y, Z and the new template stored', J((servers[K.templates].value || []).map(t => t.name).sort()) === three, J(servers[K.templates].value));
      ok('  the page holds all three, the line gone, nothing to ask on leaving', J(A.get('_csTemplates').map(t => t.name).sort()) === three
        && !A.line(/unloaded/) && !A.leaveAsks(), A.lines());
    }

    // ── T5 ──
    section(`${FILES[page]}: applying a template still goes through the schedule's own save (T5)`);
    {
      freshServers({ [K.templates]: [TPL('y', 'Stand-in Fields', [
        { kind: 'task', description: 'Excavate', tid: 't1', schedRef: '' }, { kind: 'task', description: 'Base', tid: 't2', schedRef: 't1' }])] });
      const A = makeTab({ page });
      A.run('_csTemplatesOpened()'); await settle();
      A.run(`_csData = { rows: [{ id: 'old1', kind: 'task', description: 'Old work', start: '2026-12-01' }], baseline: { savedAt: 1 } }`);
      A.run(`_csApplyTemplate('y', 'Stand-in Fields')`); await settle();
      const saves = A.scheduleSaves;
      ok('applied: one schedule save, with force (a deliberate replace on the schedule\'s version)', saves.length === 1 && saves[0].force === true && A.get('_csForce') === true, J(saves));
      const rows = A.get('_csData.rows');
      ok('  the template\'s rows with fresh ids, "same time as" re-pointed, the baseline dropped', rows.length === 2 && rows.every(r => !r.tid) && rows[1].schedRef === rows[0].id
        && rows[0].id !== 't1' && A.get('_csData.baseline') === undefined, J(rows));
      ok('  asked first (the job had work)', A.confirms.length === 1 && /Stand-in Fields/.test(A.confirms[0]));
      ok('  no template was changed by applying one', A.posts().length === 0);
      // Deleted meanwhile by someone else: read again at the pick, not applied.
      servers[K.templates].colleague([{ op: 'remove', list: '', match: 'y' }]);
      A.run(`_csApplyTemplate('y', 'Stand-in Fields')`); await settle();
      ok('a template deleted in another tab meanwhile: not applied, and the person is told, naming it', A.scheduleSaves.length === 1
        && A.line(/gone/) && /“Stand-in Fields” was deleted by someone else meanwhile, so it was not applied/.test(A.line(/gone/)[1].text), A.lines());
      ok('  and the menus no longer offer it', !/Stand-in Fields/.test(A.menus['cs-tmpl-apply'].innerHTML));
    }

    // A refusal (T4 on the page): shown once, in the server's words; nothing kept to send.
    section(`${FILES[page]}: a template refused by the server's level rule is shown in its words`);
    {
      freshServers({ [K.templates]: [] });
      const A = makeTab({ page });
      A.run('_csTemplatesOpened()'); await settle();
      const words = LE.levelRefusal({ divisionRoles: { turf: 'level2' }, role: 'level2' }, 'fct_conschedule_templates', '', { op: 'add' });
      A.hooks.push(req => (req.method === 'POST' ? { status: 403, body: { error: 'Refused', detail: words } } : null));
      A.run(`_csData = { rows: [{ id: 'r1', kind: 'task', description: 'Excavate' }] }`);
      A.promptAnswer = 'Stand-in Track';
      A.run('_csSaveAsTemplate()'); await settle(); await advance(SEC);
      ok('the line says it was not saved, in the server\'s words', A.line(/refused/) && A.line(/refused/)[1].text.includes(words), A.lines());
      ok('  sent once, not kept to send again; the page shows the templates as stored', A.posts().length === 1 && A.unsaved().length === 0 && J(A.get('_csTemplates')) === '[]');
    }
  }

  // ── T3, scale entries ──
  for (const page of ['tracker', 'paving', 'kiewit']) {
    const K = KEYS(page);
    section(`${FILES[page]}: two tabs send Scale of Economy entries at once: both stored; a manual delete removes that one (T3)`);
    {
      freshServers({ [K.scale]: [ENTRY('e1', 'Stand-in Park')], [K.units]: {} });
      const A = makeTab({ page }), B = makeTab({ page });
      for (const t of [A, B]) { t.run('Promise.all([loadScaleManualEntries(), loadSoeUnitOverrides()])'); await settle(); }
      A.send([{ label: 'Stand-in North', costCode: '100' }]);
      B.send([{ label: 'Stand-in South', costCode: '200' }, { label: 'Stand-in East', costCode: '200' }]);
      ok('each page shows its own entries at once', A.get('scaleManualEntries.length') === 2 && B.get('scaleManualEntries.length') === 3);
      await advance(SEC);
      const labels = () => (servers[K.scale].value || []).map(e => e.label).sort();
      ok('both tabs\' entries stored beside the first', J(labels()) === J(['Stand-in East', 'Stand-in North', 'Stand-in Park', 'Stand-in South']), J(labels()));
      ok('  each sent as adds, nothing whole', J(A.posts(K.scale).flatMap(p => p.body.ops.map(o => o.op))) === '["add"]'
        && J(B.posts(K.scale).flatMap(p => p.body.ops.map(o => o.op))) === '["add","add"]' && A.puts().length + B.puts().length === 0);
      await A.run('_pollSoe()'); await settle();
      ok('A\'s poll takes B\'s entries', J(A.get('scaleManualEntries').map(e => e.label).sort()) === J(labels()));
      // A colleague's entry after B read: B's delete of e1 leaves it.
      servers[K.scale].colleague([{ op: 'add', list: '', entry: ENTRY('e9', 'Stand-in West') }]);
      B.run(`_soeDeleteManual('e1')`);
      await advance(SEC);
      const bp = B.posts(K.scale).pop();
      ok('B\'s manual delete: one remove of that entry, with expect', bp && bp.body.ops.length === 1 && bp.body.ops[0].op === 'remove' && bp.body.ops[0].match === 'e1' && bp.body.ops[0].expect && bp.body.ops[0].expect.label === 'Stand-in Park', J(bp && bp.body));
      ok('  the entry gone; every other entry stands, the colleague\'s added since B\'s read included', J(labels()) === J(['Stand-in East', 'Stand-in North', 'Stand-in South', 'Stand-in West']), J(labels()));
      ok('  asked first', B.confirms.length === 1);
      ok('no line on either page', A.lines().length === 0 && B.lines().length === 0, J([A.lines(), B.lines()]));
    }

    section(`${FILES[page]}: _pollSoe puts the page's changes still to save on what it reads`);
    {
      freshServers({ [K.scale]: [ENTRY('e1', 'Stand-in Park')], [K.units]: { '100||01': 'TN' } });
      const A = makeTab({ page });
      A.run('Promise.all([loadScaleManualEntries(), loadSoeUnitOverrides()])'); await settle();
      const hold = gate();
      A.hooks.push(req => (req.method === 'POST' && req.url.endsWith(K.units) && !A.held ? (A.held = true, { hold: hold.p }) : null));
      A.run(`projectsList = ${J(JOBS())}`);
      A.run(`_soeSetUnit('100', '01', 'CY')`); await settle();
      A.send([{ label: 'Stand-in North' }]);
      servers[K.scale].colleague([{ op: 'add', list: '', entry: ENTRY('e9', 'Stand-in West') }]);
      servers[K.units].colleague([{ op: 'set', list: '', match: '200||02', value: 'LF', expect: '' }]);
      await A.run('_pollSoe()'); await settle();
      ok('the poll took the colleague\'s entry and kept the one not sent yet', J(A.get('scaleManualEntries').map(e => e.label).sort()) === J(['Stand-in North', 'Stand-in Park', 'Stand-in West']),
        J(A.get('scaleManualEntries')));
      ok('  the colleague\'s unit taken, the person\'s unit still on screen while its set is out', A.get('soeUnitOverrides["200||02"]') === 'LF' && A.get('soeUnitOverrides["100||01"]') === 'CY',
        J(A.get('soeUnitOverrides')));
      ok('  no job saved yet: the unit has not landed', A.jobSaves.length === 0, J(A.jobSaves));
      hold.open(); await settle(); await advance(SEC);
      ok('then both land: the entries and the units as made', J((servers[K.scale].value || []).map(e => e.label).sort()) === J(['Stand-in North', 'Stand-in Park', 'Stand-in West'])
        && J(servers[K.units].value) === J({ '100||01': 'CY', '200||02': 'LF' }), J([servers[K.scale].value, servers[K.units].value]));
      ok('  and only then the jobs with that code (j1, j2) are saved, once each, in CY', J(A.jobSaves) === J([{ id: 'j1', units: ['CY', 'SF'] }, { id: 'j2', units: ['CY'] }]), J(A.jobSaves));
      // A box of the Scale of Economy in use: the read waits for it to be left.
      const g0 = A.gets(K.scale).length;
      A.active = A.box(true);
      await A.run('_pollSoe()'); await settle();
      ok('a Scale of Economy box in use: the poll reads nothing yet', A.gets(K.scale).length === g0);
      A.active = null;
      await A.fire('focusout'); await advance(10);
      ok('  left: it reads then', A.gets(K.scale).length === g0 + 1);
      // Below level 3 the entries are not read; the units are.
      A.run('perm.canSeeJobCost = false');
      const s0 = A.gets(K.scale).length, u0 = A.gets(K.units).length;
      await A.run('_pollSoe()'); await settle();
      ok('below level 3: the poll reads the units, never the entries', A.gets(K.scale).length === s0 && A.gets(K.units).length === u0 + 1);
    }

    // ── T8 and 11.2 (a), unit settings ──
    section(`${FILES[page]}: unit settings, one set per unit (T8)`);
    {
      freshServers({ [K.scale]: [], [K.units]: { '300||': 'EA' } });
      const A = makeTab({ page }), B = makeTab({ page });
      for (const t of [A, B]) { t.run('Promise.all([loadScaleManualEntries(), loadSoeUnitOverrides()])'); await settle(); t.run(`projectsList = ${J(JOBS())}`); }
      A.run(`_soeSetUnit('100', '01', 'SY')`);
      B.run(`_soeSetUnit('200', '02', 'LF')`);
      await settle(); await advance(SEC);
      ok('two tabs, two units: both stored, beside the one there', J(servers[K.units].value) === J({ '300||': 'EA', '100||01': 'SY', '200||02': 'LF' }), J(servers[K.units].value));
      const w = A.posts(K.units)[0];
      ok('  each a set of its own key, through the endpoint: { op: set, list: "", match: "100||01", value: "SY", expect: "" }', w && J(w.body.ops) === J([{ op: 'set', list: '', match: '100||01', value: 'SY', expect: '' }]), J(w && w.body));
      ok('  each tab saved the jobs of its own unit only', J(A.jobSaves) === J([{ id: 'j1', units: ['SY', 'SF'] }, { id: 'j2', units: ['SY'] }]) && J(B.jobSaves) === J([{ id: 'j1', units: ['TN', 'LF'] }]),
        J([A.jobSaves, B.jobSaves]));
      // A clear: a remove of that map key, with expect.
      await A.run('_pollSoe()'); await settle();
      A.jobSaves.length = 0;
      A.run(`_soeSetUnit('300', '', '')`); await settle(); await advance(SEC);
      const c = A.posts(K.units).pop();
      ok('a unit cleared: a remove of its key with what the page had as expect', c && J(c.body.ops) === J([{ op: 'remove', list: '', match: '300||', expect: 'EA' }]), J(c && c.body));
      ok('  the key gone; the others stand', J(servers[K.units].value) === J({ '100||01': 'SY', '200||02': 'LF' }), J(servers[K.units].value));
      ok('  then its jobs\' bid units cleared (j3)', J(A.jobSaves) === J([{ id: 'j3', units: [''] }]), J(A.jobSaves));
      ok('no line on either page', A.lines().length === 0 && B.lines().length === 0, J([A.lines(), B.lines()]));
    }

    section(`${FILES[page]}: the same unit in two tabs: the later change stands (rule 8 by elapsed times); the other is told, and saves no job`);
    for (const later of ['A', 'B']) {
      freshServers({ [K.scale]: [], [K.units]: { '100||01': 'TN' } });
      await advance(HOUR);
      const A = makeTab({ page }), B = makeTab({ page, skew: -7 * MIN });   // B's clock 7 minutes slow: elapsed times, not clock readings
      for (const t of [A, B]) { t.run('Promise.all([loadScaleManualEntries(), loadSoeUnitOverrides()])'); await settle(); t.run(`projectsList = ${J(JOBS())}`); }
      const hold = gate();
      B.hooks.push(req => (req.method === 'POST' && !B.held ? (B.held = true, { hold: hold.p }) : null));
      if (later === 'A') {
        // B's change made first; its send held. A's made 5 s later lands first.
        B.run(`_soeSetUnit('100', '01', 'CY')`); await settle();
        await advance(5 * SEC);
        A.run(`_soeSetUnit('100', '01', 'LF')`); await settle();
        await advance(5 * SEC);
        hold.open(); await settle(); await advance(SEC);
        ok('A\'s change (made later) stands', servers[K.units].value['100||01'] === 'LF', J(servers[K.units].value));
        const line = B.line(/notkept/);
        ok('  B is told, in plain words naming the unit, the value that stands and its own', line && line[1].text === 'The unit of “100 / 01” on the Scale of Economy units list was changed to “LF” by someone else meanwhile; your value “CY” was not saved.',
          J(B.lines()));
        ok('  a unit set answered Conflict, not newer: B saved no job (11.2 (a))', B.jobSaves.length === 0, J(B.jobSaves));
        ok('  B\'s page shows the unit that stands, and has nothing left to send', B.get('soeUnitOverrides["100||01"]') === 'LF' && B.unsaved().length === 0, J([B.get('soeUnitOverrides'), B.unsaved()]));
        ok('  A saved its jobs in LF, and has no line', J(A.jobSaves) === J([{ id: 'j1', units: ['LF', 'SF'] }, { id: 'j2', units: ['LF'] }]) && A.lines().length === 0, J([A.jobSaves, A.lines()]));
      } else {
        // A's change lands first; B's, made after it on a copy read before it, is the later one.
        A.run(`_soeSetUnit('100', '01', 'LF')`); await settle(); await advance(SEC);
        await advance(5 * SEC);
        B.run(`_soeSetUnit('100', '01', 'CY')`); await settle();
        hold.open(); await settle(); await advance(SEC);
        ok('B\'s change (made later, on a copy read before A\'s) stands: sent again on the stored value', servers[K.units].value['100||01'] === 'CY'
          && B.posts(K.units).length === 2 && B.posts(K.units)[1].body.ops[0].expect === 'LF', J([servers[K.units].value, B.posts(K.units).map(p => p.body)]));
        ok('  B saved its jobs once, in CY, and has no line', J(B.jobSaves) === J([{ id: 'j1', units: ['CY', 'SF'] }, { id: 'j2', units: ['CY'] }]) && B.lines().length === 0, J([B.jobSaves, B.lines()]));
      }
    }

    section(`${FILES[page]}: a unit set parked (Busy), then ok from the retry timer: the jobs saved once (11.6 C3)`);
    {
      freshServers({ [K.scale]: [], [K.units]: {} });
      const A = makeTab({ page });
      A.run('Promise.all([loadScaleManualEntries(), loadSoeUnitOverrides()])'); await settle();
      A.run(`projectsList = ${J(JOBS())}`);
      A.busy = true;
      A.hooks.push(req => (req.method === 'POST' && A.busy ? { status: 503, body: { error: 'Busy', detail: 'Someone else is saving.' } } : null));
      A.run(`_soeSetUnit('100', '01', 'SY')`); await settle(); await advance(SEC);
      ok('answered Busy four times: parked, with its line, and no job saved', A.posts(K.units).length === 4 && A.line(/parked/) && A.jobSaves.length === 0, J([A.posts(K.units).length, A.lines(), A.jobSaves]));
      ok('  the unit still on screen, and the leave prompt asks, naming the units', A.get('soeUnitOverrides["100||01"]') === 'SY' && A.leaveAsks() && /Scale of Economy units/.test(J(A.unsaved())), J(A.unsaved()));
      A.busy = false;
      await advance(MIN); await A.retry(); await advance(SEC);
      ok('the retry timer sends it again: stored', J(servers[K.units].value) === J({ '100||01': 'SY' }));
      ok('  and then the jobs are saved, once each', J(A.jobSaves) === J([{ id: 'j1', units: ['SY', 'SF'] }, { id: 'j2', units: ['SY'] }]), J(A.jobSaves));
      await A.retry(); await advance(MIN);
      ok('  not again on the next tick; the line gone, nothing to ask on leaving', A.jobSaves.length === 2 && !A.line(/parked/) && !A.leaveAsks(), J([A.jobSaves, A.lines()]));
    }

    section(`${FILES[page]}: a unit set whose answer was lost: sent again under its id, answered from its receipt, the jobs saved once`);
    {
      freshServers({ [K.scale]: [], [K.units]: {} });
      const A = makeTab({ page });
      A.run('Promise.all([loadScaleManualEntries(), loadSoeUnitOverrides()])'); await settle();
      A.run(`projectsList = ${J(JOBS())}`);
      A.hooks.push(req => (req.method === 'POST' && !A.dropped ? (A.dropped = true, { drop: true }) : null));
      A.run(`_soeSetUnit('100', '01', 'SY')`); await settle(); await advance(SEC);
      const p = A.posts(K.units);
      ok('sent twice under one id; stored once', p.length === 2 && p[0].body.rid === p[1].body.rid && J(servers[K.units].value) === J({ '100||01': 'SY' }), J(p.map(x => x.body)));
      ok('  the jobs saved once each', J(A.jobSaves) === J([{ id: 'j1', units: ['SY', 'SF'] }, { id: 'j2', units: ['SY'] }]), J(A.jobSaves));
      // Lost, and changed by someone else before the page heard: theirs stands, no job rewritten here.
      A.jobSaves.length = 0;
      A.hooks.length = 0;
      A.hooks.push(req => (req.method === 'POST' && !A.lost2 ? (A.lost2 = true,
        { drop: true, after: () => servers[K.units].colleague([{ op: 'set', list: '', match: '100||01', value: 'LF', expect: 'CY' }]) }) : null));
      A.run(`_soeSetUnit('100', '01', 'CY')`); await settle(); await advance(SEC);
      ok('lost, then changed by someone else before the answer came: theirs stands', servers[K.units].value['100||01'] === 'LF', J(servers[K.units].value));
      ok('  the person is told theirs was saved and then changed; no job rewritten here', A.line(/notkept/) && /was saved, then changed to “LF” by someone else meanwhile/.test(A.line(/notkept/)[1].text)
        && A.jobSaves.length === 0, J([A.lines(), A.jobSaves]));
    }

    section(`${FILES[page]}: a unit set refused, or not loaded yet`);
    {
      freshServers({ [K.scale]: [], [K.units]: { '100||01': 'TN' } });
      const A = makeTab({ page });
      A.run('Promise.all([loadScaleManualEntries(), loadSoeUnitOverrides()])'); await settle();
      A.run(`projectsList = ${J(JOBS())}`);
      const words = LE.levelRefusal({ divisionRoles: { turf: 'level2' }, role: 'level2' }, 'fct_soe_units', '', { op: 'set' });
      A.hooks.push(req => (req.method === 'POST' && !A.refusedOnce ? (A.refusedOnce = true, { status: 403, body: { error: 'Refused', detail: words } }) : null));
      A.run(`_soeSetUnit('100', '01', 'SY')`); await settle(); await advance(SEC);
      ok('refused (a level): the line in the server\'s words, no job saved, the stored unit shown again', A.line(/refused/) && A.line(/refused/)[1].text.includes(words)
        && A.jobSaves.length === 0 && A.get('soeUnitOverrides["100||01"]') === 'TN', J([A.lines(), A.jobSaves, A.get('soeUnitOverrides')]));
      // Before the units have loaded: kept, sent once a read answers, weighed against what it finds.
      freshServers({ [K.scale]: [], [K.units]: { '100||01': 'TN' } });
      await advance(HOUR);   // the stored unit set an hour ago
      const B = makeTab({ page });
      B.failReads = true;
      B.hooks.push(req => (req.method === 'GET' && B.failReads ? { status: 500, body: {} } : null));
      B.run('Promise.all([loadScaleManualEntries(), loadSoeUnitOverrides()])'); await settle();
      B.run(`projectsList = ${J(JOBS())}`);
      B.run(`_soeSetUnit('100', '01', '')`); await settle(); await advance(SEC);
      ok('a unit cleared before the units loaded: nothing sent, no job changed, its line shown', B.posts().length === 0 && B.jobSaves.length === 0 && B.line(/unloaded/), J([B.lines(), B.jobSaves]));
      B.failReads = false;
      await B.retry(); await advance(SEC);
      ok('  read by the retry timer, then sent: the stored unit cleared (rule 8: the person\'s clear is the later change)', J(servers[K.units].value) === '{}', J([servers[K.units].value, B.posts().map(p => p.body)]));
      ok('  and then its jobs\' bid units cleared, once', J(B.jobSaves) === J([{ id: 'j1', units: ['', 'SF'] }, { id: 'j2', units: [''] }]), J(B.jobSaves));
      if (page !== 'tracker') {
        const C = makeTab({ page });
        C.run('Promise.all([loadScaleManualEntries(), loadSoeUnitOverrides()])'); await settle();
        C.run(`projectsList = ${J(JOBS())}; perm.canSeeJobCost = false`);
        C.run(`_soeSetUnit('100', '01', 'SY')`); C.send([{ label: 'Stand-in North' }]); await settle(); await advance(SEC);
        ok('below level 3 (Paving, Kiewit): nothing sent, no job saved, as before', C.posts().length === 0 && C.jobSaves.length === 0);
      }
    }
  }

  // ── Found in review: what follows a unit (its jobs) only from a value the
  // server holds; a clear answered from its receipt; a day's settling; rule 8
  // on a clear; letters in a code; a set held back while a job changed ──
  const UNITS = (t, line) => { const l = t.line(line || /notkept/); return l ? l[1].text : ''; };
  for (const page of ['tracker', 'paving', 'kiewit']) {
    const K = KEYS(page);
    const two = async () => {
      const tabs = [makeTab({ page }), makeTab({ page })];
      for (const t of tabs) { t.run('Promise.all([loadScaleManualEntries(), loadSoeUnitOverrides()])'); await settle(); t.run(`projectsList = ${J(JOBS())}`); }
      return tabs;
    };
    const one = async () => (await two())[0];

    section(`${FILES[page]}: a unit committed as the page shows it, its copy older than what is stored: the jobs follow only a unit the server holds`);
    {
      freshServers({ [K.scale]: [], [K.units]: { '100||01': 'TN' } });
      await advance(HOUR);
      const [A, B] = await two();
      B.run(`_soeSetUnit('100', '01', 'LF')`); await settle(); await advance(SEC);
      // A's jobs already carry B's LF (a job read: PR 4's conflict re-read),
      // its units not read since: its cell still shows TN.
      A.run(`projectsList.forEach(p => (p.bidItems || []).forEach(b => { if (b.cost_code === '100' && b.sub_code === '01') b.unit = 'LF'; }))`);
      await advance(20 * SEC);
      const g0 = A.gets(K.units).length;
      A.run(`_soeSetUnit('100', '01', 'TN')`); await settle(); await advance(SEC);
      ok('the cell left as it showed ("TN"): nothing sent, the units read to check, and no job rewritten to TN', A.posts(K.units).length === 0 && A.gets(K.units).length === g0 + 1
        && A.jobSaves.length === 0 && J(servers[K.units].value) === J({ '100||01': 'LF' }), J([A.posts(K.units).length, A.gets(K.units).length - g0, A.jobSaves, servers[K.units].value]));
      ok('  the page shows the unit stored, and the person is told, naming the unit and both values', A.get('soeUnitOverrides["100||01"]') === 'LF'
        && UNITS(A) === 'The unit of “100 / 01” on the Scale of Economy units list was changed to “LF” by someone else meanwhile; your value “TN” was not saved.', J([A.get('soeUnitOverrides'), A.lines()]));
      A.notices.clear();
      A.run(`projectsList.find(p => p.id === 'j2').bidItems[0].unit = 'XX'`);
      A.run(`_soeSetUnit('100', '01', 'LF')`); await settle(); await advance(SEC);
      ok('committed as stored ("LF"), one job\'s bid unit different: the read shows LF, and that job alone is saved, once, in LF', A.posts(K.units).length === 0
        && J(A.jobSaves) === J([{ id: 'j2', units: ['LF'] }]) && A.lines().length === 0, J([A.jobSaves, A.lines()]));
      // The read fails: nothing follows, and the person is told.
      A.jobSaves.length = 0;
      A.run(`projectsList.find(p => p.id === 'j2').bidItems[0].unit = 'XX'`);
      A.hooks.push(req => (req.method === 'GET' && A.failOnce ? (A.failOnce = false, { status: 500, body: {} }) : null));
      A.failOnce = true;
      A.run(`_soeSetUnit('100', '01', 'LF')`); await settle(); await advance(SEC);
      ok('  the read to check it fails: no job saved, and the line says so', A.jobSaves.length === 0
        && UNITS(A) === 'Your change to the unit of “100 / 01” on the Scale of Economy units list was not saved: the list could not be read from the server to check it. Make the change again.', J([A.jobSaves, A.lines()]));
    }

    section(`${FILES[page]}: a clear whose answer was lost, sent again and answered from its receipt: a read decides what follows`);
    for (const colleague of [true, false]) {
      freshServers({ [K.scale]: [], [K.units]: { '100||01': 'TN' } });
      await advance(HOUR);
      const A = await one();
      A.hooks.push(req => (req.method === 'POST' && !A.lost ? (A.lost = true,
        { drop: true, after: () => { if (colleague) servers[K.units].colleague([{ op: 'set', list: '', match: '100||01', value: 'LF', expect: '' }]); } }) : null));
      A.run(`_soeSetUnit('100', '01', '')`); await settle(); await advance(SEC);
      const p = A.posts(K.units);
      ok(`${colleague ? 'a colleague set the unit after the clear landed' : 'nobody changed it since'}: the clear sent twice under one id`, p.length === 2 && p[0].body.rid === p[1].body.rid
        && p[1].body.ops[0].op === 'remove', J(p.map(x => x.body)));
      if (colleague) {
        ok('  the colleague\'s later unit stands; no job cleared here', servers[K.units].value['100||01'] === 'LF' && A.jobSaves.length === 0, J([servers[K.units].value, A.jobSaves]));
        ok('  the person is told, naming the unit and the value that stands; the page shows it',
          UNITS(A) === 'The unit of “100 / 01” on the Scale of Economy units list was cleared, then changed to “LF” by someone else meanwhile.'
          && A.get('soeUnitOverrides["100||01"]') === 'LF', J([A.lines(), A.get('soeUnitOverrides')]));
      } else {
        ok('  the read shows it cleared: the jobs\' bid units cleared once, no line', J(A.jobSaves) === J([{ id: 'j1', units: ['', 'SF'] }, { id: 'j2', units: [''] }])
          && A.lines().length === 0 && A.get('soeUnitOverrides["100||01"]') === undefined, J([A.jobSaves, A.lines()]));
      }
    }

    section(`${FILES[page]}: the same unit committed again while its set is on its way: no read, and no job saved until the set lands`);
    {
      freshServers({ [K.scale]: [], [K.units]: { '100||01': 'TN' } });
      const A = await one();
      const hold = gate();
      A.hooks.push(req => (req.method === 'POST' && !A.held ? (A.held = true, { hold: hold.p }) : null));
      A.run(`_soeSetUnit('100', '01', 'SY')`); await settle();
      const g0 = A.gets(K.units).length;
      A.run(`_soeSetUnit('100', '01', 'SY')`); await settle(); await advance(SEC);
      ok('while the set is out: one set sent, nothing read, no job saved', A.posts(K.units).length === 1 && A.gets(K.units).length === g0 && A.jobSaves.length === 0,
        J([A.posts(K.units).length, A.gets(K.units).length - g0, A.jobSaves]));
      hold.open(); await settle(); await advance(SEC);
      ok('  it lands: the jobs saved once each, in SY; no line', J(A.jobSaves) === J([{ id: 'j1', units: ['SY', 'SF'] }, { id: 'j2', units: ['SY'] }]) && A.lines().length === 0,
        J([A.jobSaves, A.lines()]));
    }

    section(`${FILES[page]}: a unit change whose answers never came, settled by a read a day later`);
    {
      // The set landed, each answer lost: the read shows it, the jobs follow once.
      freshServers({ [K.scale]: [], [K.units]: { '100||01': 'TN', '200||02': 'SF' } });
      const A = await one();
      let n = 0;
      A.lossy = true;
      A.hooks.push(req => (req.method === 'POST' && A.lossy ? (n++ === 0 ? { drop: true } : { throw: true }) : null));
      A.run(`_soeSetUnit('100', '01', 'SY')`); await settle(); await advance(SEC);
      ok('(control) stored once, its answers lost: parked, no job saved', servers[K.units].value['100||01'] === 'SY' && A.q(K.units).parked && A.jobSaves.length === 0);
      await advance(HOUR);
      servers[K.units].colleague([{ op: 'set', list: '', match: '200||02', value: 'LF', expect: 'SF' }]);
      await advance(25 * HOUR);
      A.lossy = false;
      const p0 = A.posts(K.units).length;
      await A.retry(); await advance(SEC);
      ok('a day later the retry timer reads instead of sending it again; the read shows SY: the jobs saved once each, no line', A.posts(K.units).length === p0
        && J(A.jobSaves) === J([{ id: 'j1', units: ['SY', 'SF'] }, { id: 'j2', units: ['SY'] }]) && A.lines().length === 0, J([A.posts(K.units).length - p0, A.jobSaves, A.lines()]));
      ok('  nothing left to send or ask about', !A.leaveAsks() && !A.q(K.units).parked);
    }
    {
      // Never landed; a colleague's change of the unit meanwhile: sent again as new, and weighed.
      freshServers({ [K.scale]: [], [K.units]: { '100||01': 'TN' } });
      const A = await one();
      A.lossy = true;
      A.hooks.push(req => (req.method === 'POST' && A.lossy ? { throw: true } : null));
      A.run(`_soeSetUnit('100', '01', 'SY')`); await settle(); await advance(SEC);
      await advance(HOUR);
      servers[K.units].colleague([{ op: 'set', list: '', match: '100||01', value: 'LF', expect: 'TN' }]);
      await advance(25 * HOUR);
      A.lossy = false;
      const p = A.posts(K.units), rid0 = p[p.length - 1].body.rid;
      await A.retry(); await advance(SEC);
      const p2 = A.posts(K.units).slice(p.length);
      ok('never stored, the unit changed by someone else since: the set sent again as a new request (a new id)', p2.length >= 1 && p2[0].body.rid !== rid0
        && p2[0].body.ops[0].op === 'set' && p2[0].body.ops[0].value === 'SY', J(p2.map(x => x.body)));
      ok('  the colleague\'s unit stands (the set is a day old); the person is told; no job saved', servers[K.units].value['100||01'] === 'LF' && A.jobSaves.length === 0
        && UNITS(A) === 'The unit of “100 / 01” on the Scale of Economy units list was changed to “LF” by someone else meanwhile; your value “SY” was not saved.', J([servers[K.units].value, A.jobSaves, A.lines()]));
    }
    {
      // A clear never landed, the list written since, the unit still held: not sent again, told, no job change.
      freshServers({ [K.scale]: [], [K.units]: { '100||01': 'TN', '200||02': 'SF' } });
      const A = await one();
      A.lossy = true;
      A.hooks.push(req => (req.method === 'POST' && A.lossy ? { throw: true } : null));
      A.run(`_soeSetUnit('100', '01', '')`); await settle(); await advance(SEC);
      await advance(HOUR);
      servers[K.units].colleague([{ op: 'set', list: '', match: '200||02', value: 'LF', expect: 'SF' }]);
      await advance(25 * HOUR);
      A.lossy = false;
      const p0 = A.posts(K.units).length;
      await A.retry(); await advance(SEC);
      const l = A.line(/settled/);
      ok('a clear a day old, the unit still held and the list written since: not sent again, and the person told it may have been undone', A.posts(K.units).length === p0
        && l && /may have been saved and then undone by someone else, so it was not sent again: clearing “100 \/ 01”\.$/.test(l[1].text), J([A.posts(K.units).length - p0, A.lines()]));
      ok('  no job\'s bid unit cleared; the page shows the unit stored', A.jobSaves.length === 0 && A.get('soeUnitOverrides["100||01"]') === 'TN', J([A.jobSaves, A.get('soeUnitOverrides')]));
    }

    section(`${FILES[page]}: a unit set while a colleague clears it: weighed by when each was made`);
    for (const later of ['B', 'A']) {
      freshServers({ [K.scale]: [], [K.units]: { '100||01': 'TN' } });
      await advance(HOUR);
      const [A, B] = await two();
      const hold = gate();
      A.hooks.push(req => (req.method === 'POST' && !A.held ? (A.held = true, { hold: hold.p }) : null));
      if (later === 'B') {
        A.run(`_soeSetUnit('100', '01', 'CY')`); await settle();
        await advance(5 * SEC);
        B.run(`_soeSetUnit('100', '01', '')`); await settle(); await advance(SEC);
      } else {
        B.run(`_soeSetUnit('100', '01', '')`); await settle(); await advance(SEC);
        await advance(5 * SEC);
        A.run(`_soeSetUnit('100', '01', 'CY')`); await settle();
      }
      hold.open(); await settle(); await advance(SEC);
      if (later === 'B') {
        ok('B\'s clear, made after A\'s set (held), stands', servers[K.units].value['100||01'] === undefined, J(servers[K.units].value));
        ok('  A is told the unit was cleared by someone else and its value not saved; A saved no job; A shows it cleared',
          UNITS(A) === 'The unit of “100 / 01” on the Scale of Economy units list was cleared by someone else meanwhile; your value “CY” was not saved.'
          && A.jobSaves.length === 0 && A.get('soeUnitOverrides["100||01"]') === undefined, J([A.lines(), A.jobSaves, A.get('soeUnitOverrides')]));
      } else {
        ok('A\'s set, made after B\'s clear on a copy read before it, stands: sent again as a new setting', servers[K.units].value['100||01'] === 'CY'
          && A.posts(K.units).length === 2 && A.posts(K.units)[1].body.ops[0].expect === '', J([servers[K.units].value, A.posts(K.units).map(x => x.body)]));
        ok('  A saved its jobs once, in CY; no line', J(A.jobSaves) === J([{ id: 'j1', units: ['CY', 'SF'] }, { id: 'j2', units: ['CY'] }]) && A.lines().length === 0, J([A.jobSaves, A.lines()]));
      }
    }

    section(`${FILES[page]}: a unit changed twice while its change waits: weighed by when it was first changed`);
    {
      freshServers({ [K.scale]: [], [K.units]: { '100||01': 'TN', '200||02': 'SF' } });
      await advance(HOUR);
      const A = await one();
      // Another unit's change on its way (held), one a colleague has made
      // too: it lands writing nothing, so the list's age stays the colleague's.
      const hold = gate();
      A.hooks.push(req => (req.method === 'POST' && !A.held ? (A.held = true, { hold: hold.p }) : null));
      servers[K.units].colleague([{ op: 'set', list: '', match: '200||02', value: 'LF', expect: 'SF' }]);
      A.run(`_soeSetUnit('200', '02', 'LF')`); await settle(); await advance(SEC);
      A.run(`_soeSetUnit('100', '01', 'CY')`); await settle();
      await advance(10 * SEC);
      servers[K.units].colleague([{ op: 'set', list: '', match: '100||01', value: 'YD', expect: 'TN' }]);
      await advance(10 * SEC);
      A.run(`_soeSetUnit('100', '01', 'SY')`); await settle();
      const waiting = A.get(`_listQueue(${J(K.units)}).waiting.map(o => [o.match, o.value])`);
      ok('(control) one change of 100 / 01 waiting behind the one on its way, SY', A.posts(K.units).length === 1 && J(waiting) === J([['100||01', 'SY']]), J(waiting));
      await advance(40 * SEC);
      hold.open(); await settle(); await advance(SEC);
      ok('the colleague\'s change, made after the person first changed the unit (though before the second change), stands', servers[K.units].value['100||01'] === 'YD'
        && servers[K.units].value['200||02'] === 'LF' && A.posts(K.units).length === 2, J([servers[K.units].value, A.posts(K.units).map(x => x.body)]));
      ok('  the person is told; no job saved in SY', UNITS(A) === 'The unit of “100 / 01” on the Scale of Economy units list was changed to “YD” by someone else meanwhile; your value “SY” was not saved.'
        && !A.jobSaves.some(s => s.units.includes('SY')), J([A.lines(), A.jobSaves]));
    }

    section(`${FILES[page]}: a code with letters is stored as typed; a clear on its way shows the unit cleared`);
    {
      freshServers({ [K.scale]: [], [K.units]: { 'B10||Ab': 'TN' } });
      const A = await one();
      A.run(`projectsList = ${J([{ id: 'j7', bidItems: [{ id: 'b7', cost_code: 'B10', sub_code: 'Ab', unit: 'TN' }] }])}`);
      A.run(`_soeSetUnit('B10', 'Ab', 'CY')`); await settle(); await advance(SEC);
      ok('set: stored under "B10||Ab", as typed (no second, lower-cased key)', J(servers[K.units].value) === J({ 'B10||Ab': 'CY' }) && A.posts(K.units)[0].body.ops[0].match === 'B10||Ab'
        && A.posts(K.units)[0].body.ops[0].expect === 'TN', J([servers[K.units].value, A.posts(K.units).map(x => x.body)]));
      ok('  its job saved, in CY', J(A.jobSaves) === J([{ id: 'j7', units: ['CY'] }]), J(A.jobSaves));
      const hold = gate();
      A.hooks.push(req => (req.method === 'POST' && !A.held ? (A.held = true, { hold: hold.p }) : null));
      A.run(`_soeSetUnit('B10', 'Ab', '')`); await settle();
      ok('a clear on its way: the page shows the unit cleared at once', !Object.prototype.hasOwnProperty.call(A.get('soeUnitOverrides') || {}, 'B10||Ab'), J(A.get('soeUnitOverrides')));
      hold.open(); await settle(); await advance(SEC);
      ok('  it lands: the key gone, its job cleared', J(servers[K.units].value) === '{}' && J(A.jobSaves.slice(1)) === J([{ id: 'j7', units: [''] }]), J([servers[K.units].value, A.jobSaves]));
    }

    section(`${FILES[page]}: a unit held back while a job's bid unit was changed: that bid unit stands, and the jobs' change is stamped when the unit was set`);
    {
      freshServers({ [K.scale]: [], [K.units]: { '100||01': 'TN' } });
      const A = await one();
      A.busy = true;
      A.hooks.push(req => (req.method === 'POST' && A.busy ? { status: 503, body: { error: 'Busy', detail: 'Someone else is saving.' } } : null));
      const at = A.get('_jobNow()');
      A.run(`_soeSetUnit('100', '01', 'CY')`); await settle(); await advance(SEC);
      ok('(control) parked, no job saved', A.q(K.units).parked && A.jobSaves.length === 0);
      await advance(30 * SEC);
      // A colleague's later change of j2's bid unit, read into this page.
      A.run(`projectsList.find(p => p.id === 'j2').bidItems[0].unit = 'YD'`);
      await advance(30 * SEC);
      A.busy = false;
      await A.retry(); await advance(SEC);
      ok('the unit lands: j2, whose bid unit was changed meanwhile, is left as it is; j1 follows', servers[K.units].value['100||01'] === 'CY'
        && J(A.jobSaves) === J([{ id: 'j1', units: ['CY', 'SF'] }]) && A.get('projectsList.find(p => p.id === "j2").bidItems[0].unit') === 'YD', J(A.jobSaves));
      ok('  the person is told, naming the unit and the job', UNITS(A, /moved/) === 'The bid unit of “100 / 01” on j2 was changed meanwhile, so the unit “CY” set on the Scale of Economy was not put on it.', J(A.lines()));
      const st = A.jobStamps[0] && A.jobStamps[0].t0;
      ok('  j1\'s change carries the moment the unit was set, a minute before it landed (rule 8 weighs a colleague\'s change of it by that)',
        A.jobStamps.length === 1 && st && st.wall === at.wall && st.mono === at.mono, J([A.jobStamps, at]));
    }

    section(`${FILES[page]}: the units read waits for a box of the Scale of Economy in use, never for one elsewhere; a read reaches the chart`);
    {
      freshServers({ [K.scale]: [ENTRY('e1', 'Stand-in Park')], [K.units]: { '100||01': 'TN' } });
      const A = await one();
      const u0 = A.gets(K.units).length;
      A.active = A.box(true);
      await A.run('_pollSoe()'); await settle();
      ok('a Scale of Economy box in use: the poll reads no units yet', A.gets(K.units).length === u0);
      A.active = null;
      await A.fire('focusout'); await advance(10);
      ok('  left: it reads them then', A.gets(K.units).length === u0 + 1);
      A.active = A.box(false);
      await A.run('_pollSoe()'); await settle();
      ok('a box elsewhere on the page in use: the units are read', A.gets(K.units).length === u0 + 2);
      A.active = null;
      // A colleague's entry swapped for another (the count unchanged): the chart's figures are worked out again.
      A.run('_projSubAggCache = { stale: true }');
      servers[K.scale].colleague([{ op: 'remove', list: '', match: 'e1' }, { op: 'add', list: '', entry: ENTRY('e9', 'Stand-in West') }]);
      await A.run('_pollSoe()'); await settle();
      ok('a read that takes a colleague\'s entries resets the Scale of Economy chart\'s figures', J(A.get('scaleManualEntries').map(e => e.label)) === '["Stand-in West"]'
        && A.get('_projSubAggCache') === null, J([A.get('scaleManualEntries'), A.get('_projSubAggCache')]));
    }
  }

  for (const page of ['tracker', 'kiewit']) {
    const K = KEYS(page);
    section(`${FILES[page]}: a template picked, or saved, while another job is opened before the templates are read`);
    {
      freshServers({ [K.templates]: [TPL('y', 'Stand-in Fields', [{ kind: 'task', description: 'Mobilize', tid: 't1', schedRef: '' }])] });
      const A = makeTab({ page });
      A.run('_csTemplatesOpened()'); await settle();
      let hold = gate();
      A.hooks.push(req => (req.method === 'GET' && A.holdReads ? { hold: hold.p } : null));
      A.run(`_csProjId = 'p1'; _csData = { rows: [{ id: 'r1', kind: 'task', description: 'Excavate' }] }`);
      A.holdReads = true;
      A.run(`_csApplyTemplate('y', 'Stand-in Fields')`); await settle();
      A.run(`_csProjId = 'p2'; _csData = { rows: [] }`);
      A.holdReads = false; hold.open(); await settle(); await advance(SEC);
      ok('apply: not put on the job opened meanwhile (nothing saved, its tasks untouched, nothing asked)', A.scheduleSaves.length === 0 && J(A.get('_csData.rows')) === '[]'
        && A.confirms.length === 0, J([A.scheduleSaves, A.get('_csData'), A.confirms]));
      const l = A.line(/cs:template:moved/);
      ok('  the person is told it was not applied, naming the job it was picked on', l && l[1].text === 'The template “Stand-in Fields” was not applied: another job was opened before the templates were read. Open p1 and apply it again.'
        && l[1].info === true, J(A.lines()));
      for (const [label, to] of [['another job opened', `_csProjId = 'p2'; _csData = { rows: [{ id: 'q1', kind: 'task', description: 'Other task' }] }`],
        ['the job closed', '_csProjId = null; _csData = null']]) {
        hold = gate();
        A.run(`_csProjId = 'p1'; _csData = { rows: [{ id: 'r1', kind: 'task', description: 'Excavate' }] }`);
        A.holdReads = true;
        A.promptAnswer = `From job one (${label})`;
        A.run('_csSaveAsTemplate()'); await settle();
        A.run(to);
        A.holdReads = false; hold.open(); await settle(); await advance(SEC);
        const t = (servers[K.templates].value || []).find(x => x.name === A.promptAnswer);
        ok(`save as, ${label} while the templates were read: the template holds the tasks of the job it was saved from`, t && J(t.rows.map(r => r.description)) === '["Excavate"]',
          J(servers[K.templates].value));
      }
    }

    section(`${FILES[page]}: a template someone else already deleted, deleted or applied from a menu that still lists it: an information line`);
    {
      freshServers({ [K.templates]: [TPL('y', 'Stand-in Fields'), TPL('z', 'Stand-in Courts')] });
      const A = makeTab({ page });
      A.run('_csTemplatesOpened()'); await settle();
      servers[K.templates].colleague([{ op: 'remove', list: '', match: 'y' }]);
      A.run(`_csDeleteTemplate('y', 'Stand-in Fields')`); await settle(); await advance(SEC);
      const l = A.line(/gone/);
      ok('delete: nothing sent, nothing asked; the line says it had already been deleted by someone else', A.posts().length === 0 && A.confirms.length === 0
        && l && l[1].text === 'The template “Stand-in Fields” had already been deleted by someone else.', J([A.posts().length, A.confirms, A.lines()]));
      ok('  shown as information, not as an error', l && l[1].info === true);
      A.notices.clear();
      servers[K.templates].colleague([{ op: 'remove', list: '', match: 'z' }]);
      A.run(`_csProjId = 'p1'; _csData = { rows: [] }`);
      A.run(`_csApplyTemplate('z', 'Stand-in Courts')`); await settle();
      const l2 = A.line(/gone/);
      ok('apply: not applied, and its line is information too', A.scheduleSaves.length === 0 && l2 && /“Stand-in Courts” was deleted by someone else meanwhile, so it was not applied/.test(l2[1].text)
        && l2[1].info === true, J(A.lines()));
    }

    section(`${FILES[page]}: a read while a template menu is in use puts what it found in the menus at once`);
    {
      freshServers({ [K.templates]: [TPL('y', 'Stand-in Fields')] });
      const A = makeTab({ page });
      A.failReads = true;
      A.hooks.push(req => (req.method === 'GET' && A.failReads ? { status: 500, body: {} } : null));
      A.run('_csTemplatesOpened()'); await settle();
      A.run(`_csProjId = 'p1'; _csData = { rows: [{ id: 'r1', kind: 'task', description: 'Excavate' }] }`);
      A.promptAnswer = 'Stand-in Track';
      A.run('_csSaveAsTemplate()'); await settle(); await advance(SEC);
      ok('(control) the read failed: the menu says so, the template waits', /could not be read/.test(A.menus['cs-tmpl-apply'].innerHTML) && A.posts().length === 0);
      // The Apply menu in use (its list open) when the retry timer's read answers.
      A.active = { tagName: 'SELECT', isConnected: true, value: '', closest: sel => (/#cs-tmpl-apply/.test(sel) ? {} : null) };
      A.failReads = false;
      await A.retry(); await advance(SEC);
      const m = A.menus['cs-tmpl-apply'].innerHTML;
      ok('the menu in use shows the templates read and the one saved, not "could not be read"', /Stand-in Fields/.test(m) && /Stand-in Track/.test(m) && !/could not be read/.test(m), m);
      ok('  and the saved one is sent', A.posts(K.templates).length === 1);
      A.active = null;
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
