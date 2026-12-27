#!/usr/bin/env node
'use strict';
/**
 * The CRM's records (and Lucius's fields and saved spots) saved one change
 * at a time, build 7: tracker.html and paving.html run for real.
 *
 * Run: node scripts/test-crm-block.js
 *
 * Before build 7 each CRM save put the page's whole copy of the key over the
 * stored one (apiPut): a colleague's contact added a minute before was gone
 * after the next edit here, a person deleted in one tab came back from the
 * other, a touch logged in two tabs at once kept one, a poll during an edit
 * put the old record back, a failed first read was taken as an empty list,
 * and CSV Replace all was refused by the wipe guard every time. From build 7
 * the page still changes crmPeople and the rest in place and calls its save
 * function; the list block compares the copy with what it expects stored
 * and sends each difference as an operation (POST /api/data/<key>), an
 * import in requests of its own, and a CSV Replace all as one whole PUT on a
 * version read after the person said yes.
 *
 * Over the pages' own code (the list block, the CRM's registrations, save,
 * load, import, Replace all and _pollCrm, Lucius's cache helpers, its scan
 * and its stale fields, the job block's leave prompt, Sign Out and sign-in
 * note) and a stub server running the server's own rules
 * (scripts/lib/list-stub.js over api/lib/list-entries.js, with a whole PUT
 * that checks baseVersion as the endpoint does), each tab a sandbox of its
 * own with clocks the test sets, checked here (spec G3 T1-T17):
 *
 *   - two tabs: an add and an edit both stored (T1); a delete against an
 *     edit, both orders (T2); a touch logged in both, both stored and
 *     trimmed by the server's rule (T4); a status change logged in both
 *     (T6); a clash on one field named in plain words (the record, the
 *     field, the list);
 *   - _pollCrm during an unsaved edit keeps it (T5), a read waits while a
 *     CRM box is in use;
 *   - a failed first read: the edit waits with its line, sends no remove,
 *     and counts for the leave prompt (T10);
 *   - CSV Append of 2,000 filled contacts and a 3,000-school import in parts
 *     (T11); an edit made meanwhile in a request of its own (T12);
 *   - CSV Replace all: one PUT and no operations (T13), the stored schools
 *     kept and a colleague's school added after the page's read kept (T3,
 *     T9), the page's old base answered Conflict (T9), Refused and Conflict
 *     on an unchanged version shown once and never sent again, a lost answer
 *     settled by a read (T15), counted by the leave prompt, Sign Out and the
 *     sign-in note while waiting, out and settling (T17);
 *   - one leave prompt for the CRM (T16): _crmCosSave and its handler gone,
 *     no prompt while signing out;
 *   - levels: sales, level 3 and admin may change every CRM key and
 *     Lucius's, level 1 and 2 may not, Kiewit and Mansio have no CRM (T7);
 *   - Lucius: a status is a set of `status` alone, a scan adds and sets its
 *     own fields and never `status` (a colleague's status set during the
 *     scan stands), "Remove stale fields" one batch with force, a failed
 *     read runs no scan, a saved spot added by name;
 *   - Paving's three keys the same way;
 *   - the server trims the touches and the status log by the pages' rule,
 *     and the page expects what the server stores;
 *   - after G3's review: a read that brings nothing new, and the answer to
 *     the page's own change, draw nothing, and a change read while another
 *     tab is shown is drawn once the CRM is opened again (T and P); an add
 *     sent again after its answer was lost, deleted meanwhile, is not shown
 *     or expected stored, and the person is told; a status move is logged
 *     once its change stands, never one that someone else's later change
 *     replaced; the schools import and Lucius's "+ CRM" and "+ All to CRM"
 *     wait for the CRM to load (no record stored twice); imports of 2,500
 *     contacts and 1,500 schools in parts with an edit alone, an edit typed
 *     just before an import ahead of it; Replace all holding what is typed
 *     while it is out, refusing a second one, keeping an edit made in the
 *     moment before its answer, giving up after two Conflicts or two lost
 *     answers, a 401 said as an expired session; a change's stamp its first
 *     save, a box typed again while its change waits one change with that
 *     stamp, typed back to what it was nothing sent, a hidden tab sending
 *     at once; a colleague's touch indexed, a
 *     field cleared taken, Lucius opened again after a failed read, Paving's
 *     poll waiting for a box in use, a scan planned on the fields read after
 *     its query;
 *   - build 7 on all four pages, Mansio built from Kiewit (T14); 'crm' among
 *     the records a Mathis change reads again on T and P, not K.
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
const SRC = { tracker: read('tracker.html'), paving: read('paving.html') };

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
const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR;

// ── The pages' code, lifted ─────────────────────────────────────────────
function tryLift(fn) { try { return fn(); } catch (e) { return { error: e.message }; } }
const asyncFn = (src, name) => 'async ' + requireFn(src, name);
const constLine = (src, name) => {
  const m = new RegExp(`^const ${name}\\s*=.*$`, 'm').exec(src);
  if (!m) throw new Error(`${name} not found`);
  return m[0];
};
function liftPage(page) {
  const src = SRC[page];
  const parts = [];
  parts.push(['_jobNow', '_jobElapsed', '_jobNewer', '_jobShown', '_jobJoinNames', '_keepaliveTake', 'apiPutAnswer'].map(n => requireFn(src, n)).join('\n'));
  parts.push(asyncFn(src, '_jobAnswer'), asyncFn(src, 'apiGetChecked'));
  // The job block's leave prompt, Sign Out and sign-in note.
  parts.push(['_jobUnsavedNames', '_jobSignOut', '_jobSignoutNote'].map(n => requireFn(src, n)).join('\n'));
  const bu = src.indexOf("window.addEventListener('beforeunload', e => {\n  if (_loggingOut) return;");
  if (bu < 0) throw new Error('the job block\'s leave prompt not found');
  parts.push(src.slice(bu, src.indexOf('\n});', bu) + 4));
  parts.push(sliceSource(src, '/* ══ LIST SAVES: begin', '/* ══ LIST SAVES: end', `${page} list block`));
  const crm = [];
  crm.push(requireFn(src, 'uid'));
  if (page === 'tracker') crm.push(requireFn(src, '_crmIsSchool'), constLine(src, '_CRM_SCHOOL_TYPE_RE'));
  const keys = page === 'tracker' ? ['People', 'Companies', 'Opportunities', 'Fields', 'Touches', 'StatusLog'] : ['People', 'Companies', 'Opportunities'];
  keys.forEach(k => crm.push(asyncFn(src, `loadCrm${k}`), requireFn(src, `saveCrm${k}`)));
  crm.push(requireFn(src, '_crmCommitUpload'), asyncFn(src, '_crmReplaceAll'), asyncFn(src, '_pollCrm'));
  if (page === 'tracker') {
    ['_CRM_LOG_MAX', '_CRM_LOG_DAYS', '_CRM_TOUCH_MAX', '_CRM_TOUCH_DAYS'].forEach(n => crm.push(constLine(src, n)));
    crm.push(requireFn(src, '_crmReindexTouches'), requireFn(src, 'logCrmStatusChange'), requireFn(src, '_crmPlanSchoolImport'),
      requireFn(src, '_crmSchoolKey'), requireFn(src, '_crmCityKey'));
    // A status move waits for its opportunity's change to stand (the fixes
    // after G3's review); a page without it logs at once.
    if (/^let _crmMoves = \[\];$/m.test(src)) crm.push('let _crmMoves = [];', requireFn(src, '_crmLogSettle'));
    // Lucius's "+ CRM" and "+ All to CRM" (matched by OpenStreetMap id).
    crm.push(['_luciusOsmKey', '_luciusCrmLink', '_luciusSplitAddr', '_luciusFieldType', '_luciusGetVisibleFields', '_luciusNotInCrm',
      '_luciusAddToCrm', '_luciusAddAllToCrm'].filter(n => new RegExp(`\\nfunction ${n}\\(`).test(src)).map(n => requireFn(src, n)).join('\n'));
    crm.push(sliceSource(src, "/* ── The CRM's records and Lucius's", '/**\n * Price this division', 'the CRM\'s registrations', '_CRM_KEYS.status_log'));
    crm.push(sliceSource(src, '// ── Saved locations ──', '// ── Filter helpers', 'Lucius\'s cache helpers', '_listRegister(LUCIUS_LOCATIONS_KEY'));
    crm.push(asyncFn(src, '_luciusSetFieldStatus'), asyncFn(src, '_luciusRemoveStale'), asyncFn(src, 'runLucius'));
  } else {
    crm.push(sliceSource(src, "/* ── The CRM's records, saved one change at a time", '/**\n * Price this division', 'the CRM\'s registrations', '_CRM_KEYS.opportunities'));
  }
  return { core: parts.join('\n'), crm: crm.join('\n') };
}
const LIFT = {
  tracker: tryLift(() => liftPage('tracker')),
  paving: tryLift(() => liftPage('paving')),
};
for (const p of ['tracker', 'paving']) ok(`${p}.html: the CRM's saves, the list block and the job block's leave prompt lift`, !LIFT[p].error, LIFT[p].error);
// Without them only the checks of the source and of the server run (below,
// up to the page's applier), so a page before build 7 says what it lacks.
const LIFTED = !LIFT.tracker.error && !LIFT.paving.error;

// ── The world: true time, a server per key, tabs ────────────────────────
const world = { t: 1_800_000_000_000, timers: [] };
let servers = {};
// A key's stand-in: the list endpoint's rules (list-stub), its read, and a
// whole PUT that writes only on the version it names (as the endpoint does
// for a list key's baseVersion, refuseListOnBase).
function srv(key, init) {
  const s = listServer(key, init, { now: () => world.t });
  s.puts = [];
  s.putAnswer = null;   // a test's own answer to the next PUT: (body) => { status, body } or null
  s.put = (body, url) => {
    s.puts.push({ body: clone(body), url });
    if (s.putAnswer) { const a = s.putAnswer(body, url); if (a) return a; }
    const v = s.version ? 'v' + s.version : null;
    if (body.baseVersion !== undefined && body.baseVersion !== v) return { status: 409, body: LE.listConflictBody() };
    s.value = clone(body.value);
    s.version++;
    s.written = world.t;
    return { status: 200, body: { ok: true, version: 'v' + s.version } };
  };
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
    session: { over: false }, active: null, visibility: 'visible', storage: new Map(), overpass: [], importMode: 'append', promptAnswer: null, panel: 'people',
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
      if (r.drop) { route(req); throw new TypeError('Failed to fetch'); }
      if (r.throw) throw new TypeError('Failed to fetch');
      if (r.status) return resp(r.status, r.body);
    }
    const r = route(req);
    return resp(r.status, r.body);
  }
  function route(req) {
    if (/^https:\/\/overpass/.test(req.url)) return { status: 200, body: { elements: clone(tab.overpass) } };
    const m = /^\/api\/data\/([A-Za-z0-9_-]+)(\?.*)?$/.exec(req.url);
    const s = m && servers[m[1]];
    if (!s) return { status: 404, body: { error: 'Not found' } };
    const qs = m[2] || '';
    if (req.method === 'POST' && !qs) return s.post(req.body);
    if (req.method === 'GET' && qs === '?versions=1') return { status: 200, body: s.read() };
    if (req.method === 'PUT' && /^\?versions=1(&force=1)?$/.test(qs)) return s.put(req.body, req.url);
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
    // The CRM's sub-tab shown (`tab.panel`): the one panel that is active.
    getElementById: id => (id === `crm-panel-${tab.panel}` ? { classList: { contains: c => c === 'active' } } : null),
    querySelector: sel => (/crm-import-mode/.test(sel) ? { value: tab.importMode }
      : /\.crm-sub-panel\.active/.test(sel) ? { id: `crm-panel-${tab.panel}` } : null),
  };
  const ctx = vm.createContext({
    console, JSON, Math, Object, Array, String, Number, Boolean, Promise, Set, Map, Error, TypeError, RegExp, Symbol, Infinity, NaN, isFinite, parseFloat, parseInt,
    TextEncoder, Uint8Array, Date: FakeDate, performance: { now: mono }, AbortController,
    crypto: require('crypto').webcrypto, encodeURIComponent,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, setInterval: timers.setInterval,
    document: doc, window: { addEventListener(type, fn) { (tab.listeners['w:' + type] = tab.listeners['w:' + type] || []).push(fn); } },
    localStorage: storage, sessionStorage: storage,
    fetch: fetchStub, API_BASE: '/api', fctToken: 'tok', FCT_PAGE_REV: '8', fctUser: { name: 'Pat Tester' },
    // A login whose page shows the CRM tab (_crmShownHere): every tab, as level 3.
    perm: { visibleTabs: null },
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
  const draw = w => `function ${w}() { __tab.draws.push('${w}'); }`;
  const prelude = `
    var _loggingOut = false;
    const _jobUnsavedCheckers = [], _jobSignedOutNamers = [];
    const _saveProjTimers = {}, _biSavePending = {}, _bidSavesOut = {}, _jobQ = {};
    let crmPeople = [], crmCompanies = [], crmOpportunities = [], crmFields = [], crmTouches = [], crmStatusLog = [], crmNews = null;
    let _crmDataVer = 0, _crmUploadPending = null, _crmSchoolsView = 'schools', activeTab = 'crm';
    let _crmTouchLatest = { person: new Map(), opp: new Map(), company: new Map() };
    const _crmOrgNote = { companies: '', schools: '' };
    const LUCIUS_CACHE_KEY = 'fct_lucius_fields', LUCIUS_LOCATIONS_KEY = 'fct_lucius_locations';
    let _luciusAllFields = [], _luciusSavedLocations = [], _luciusStaleIds = new Set(), _luciusInitDone = true, _luciusMap = null;
    const _luciusConfig = { lat: 40.5, lng: -75.5, radiusMiles: 5 };
    let _luciusFilter = { sport: '', surface: 'all', status: 'all', showStale: true, crm: 'all' };
    const _LUCIUS_SPORT_TO_FIELD = {};
    function _isEditing() { return false; }
    function _ncNormalise(x) { return x; }
    async function apiGet(key) { return null; }
    function _crmPanelActive() { return false; }
    function _luciusSetStatus(t) { __tab.lucStatus = t; }
    function _luciusBuildQuery() { return 'q'; }
    function _luciusQueryTimeout() { return 25; }
    function esc(s) { return String(s); }
    ${['renderCrmPeopleTab', 'renderCrmCompaniesTab', 'renderCrmOpportunitiesTab', 'renderCrmDashboard', 'renderCrmReportsTab', 'renderCrmSchoolsTab',
    'renderCrmNewsTab', '_crmRenderOrgTabs', '_luciusRenderAll', '_luciusInitMap', '_luciusMarkReady', '_luciusUnmarkReady', '_luciusSaveConfig', '_luciusUpdateCircle'].map(draw).join('\n')}
  `;
  vm.runInContext(prelude + LIFT[page].core + '\n' + LIFT[page].crm, Object.assign(ctx, { __tab: tab }));
  tab.ctx = ctx;
  tab.run = code => vm.runInContext(code, ctx);
  tab.q = key => tab.run(`_listQueue(${JSON.stringify(key)})`);
  tab.base = key => tab.run(`_listBase[${JSON.stringify(key)}]`);
  tab.loadAll = async () => {
    tab.run(page === 'tracker'
      ? 'Promise.all([loadCrmPeople(), loadCrmCompanies(), loadCrmOpportunities(), loadCrmFields(), loadCrmTouches(), loadCrmStatusLog()])'
      : 'Promise.all([loadCrmPeople(), loadCrmCompanies(), loadCrmOpportunities()])');
    await settle();
  };
  tab.load = async key => { tab.run(`_listRead(${JSON.stringify(key)})`); await settle(); };
  tab.retry = async () => { tab.run('_jobRetryers.forEach(f => f())'); await settle(); };
  tab.unsaved = () => clone(tab.run('_jobUnsavedNames()'));
  tab.posts = key => tab.log.filter(r => r.method === 'POST' && (!key || r.url === `/api/data/${key}`));
  tab.puts = key => tab.log.filter(r => r.method === 'PUT' && (!key || r.url.startsWith(`/api/data/${key}?`)));
  tab.gets = key => tab.log.filter(r => r.method === 'GET' && (!key || r.url.startsWith(`/api/data/${key}?`)));
  tab.line = re => [...tab.notices.entries()].find(([k, v]) => re.test(k) || re.test(v.text));
  tab.lines = () => [...tab.notices.entries()].map(([k, v]) => `${k}: ${v.text}`);
  tab.fire = async type => { (tab.listeners[type] || []).forEach(f => f()); await settle(); };
  // The browser's question on leaving: true where the page asks.
  tab.leaveAsks = () => {
    const e = { prevented: false, preventDefault() { this.prevented = true; }, returnValue: undefined };
    (tab.listeners['w:beforeunload'] || []).forEach(f => f(e));
    return e.prevented;
  };
  // A box of the CRM in use (or another one on the page).
  tab.box = (inCrm) => ({ tagName: 'INPUT', isConnected: true, value: '', closest: sel => (inCrm && /#tab-crm|#crm-panel-lucius/.test(sel) ? {} : null) });
  return tab;
}
const P = (id, name, more) => Object.assign({ id, name, title: '', work_email: '', work_phone: '', company: 'North High' }, more || {});
const byId = (arr, id) => (Array.isArray(arr) ? arr : []).find(x => x && x.id === id);
// An opportunity's status or stage picked, as its change handler does it:
// the value before read, the box written, the move logged, the row saved.
const move = (tab, field, to) => tab.run(`{ const o = crmOpportunities[0]; const was = o.${field}; o.${field} = ${JSON.stringify(to)};`
  + ` logCrmStatusChange(o, '${field}', was, ${JSON.stringify(to)}); saveCrmOpportunities(); }`);
const K = {
  people: 'fct_crm_people', companies: 'fct_crm_companies', opps: 'fct_crm_opportunities',
  fields: 'fct_crm_fields', touches: 'fct_crm_touches', log: 'fct_crm_status_log',
  lucius: 'fct_lucius_fields', spots: 'fct_lucius_locations',
};
const TURF_KEYS = (init) => Object.assign({ [K.people]: [], [K.companies]: [], [K.opps]: [], [K.fields]: [], [K.touches]: [], [K.log]: [] }, init || {});

(async () => {
  // ── Source checks ──
  section('Build 11 on every page (G4 raised it from 7 to 8, PR 6 G3 to 9, PR 6 G5 to 10, PR 6 G7 to 11); one leave prompt; no whole saves of a CRM key left');
  {
    const pages = ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'];
    for (const f of pages) ok(`${f}: FCT_PAGE_REV is '11'`, /\nconst FCT_PAGE_REV = '11';\n/.test(read(f)));
    let check = null;
    try { check = execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-kiewit-mansio.js'), '--check'], { cwd: ROOT, encoding: 'utf8' }); } catch (e) { check = null; }
    ok('kiewit-mansio.html is built from kiewit-pinetree.html (build-kiewit-mansio --check)', check !== null && /up to date/.test(check), check);
    const T = SRC.tracker, Pv = SRC.paving;
    ok('tracker.html: _crmCosSave is gone, and with it its own leave prompt and _pollCrm\'s skip that read it (T16)', !/_crmCosSave/.test(T));
    const handlers = [...T.matchAll(/addEventListener\('beforeunload'[\s\S]{0,400}/g)].map(m => m[0]);
    ok('  no leave prompt of tracker.html\'s asks about the CRM: the list block\'s (through the job block\'s one handler) is the only one',
      handlers.length > 0 && handlers.every(h => !/crm/i.test(h.split('\n}')[0])), handlers.map(h => h.slice(0, 120)));
    for (const [f, s] of [['tracker.html', T], ['paving.html', Pv]]) {
      ok(`${f}: no CRM key is saved whole any more (no apiPut of a CRM key)`, !/apiPut\(\s*'fct_(?:paving_)?crm_(?:people|companies|opportunities|fields|touches|status_log)'/.test(s));
      ok(`${f}: the CRM loads read through the list block (apiGetChecked, a failed read never taken as [])`,
        /async function loadCrmPeople\(\) \{ await _listRead\('fct_(?:paving_)?crm_people'\); \}/.test(s)
        && !/async function loadCrmCompanies\(\) \{[^}]*apiGet\(/.test(s));
      ok(`${f}: a change from Mathis to a CRM record reads the CRM again ('crm' among the kinds it listens for)`,
        /const _RECORDS_KINDS = [\s\S]{0,300}'lists', 'crm'(?:, '[a-z-]+')*\]\);/.test(s) && /kind === 'crm'\) \{\s*\/\/[^\n]*\n\s*_pollCrm\(\)/.test(s));
    }
    ok('tracker.html: Lucius saves no key whole (its fields and saved spots go through the list block)',
      !/apiPut\(\s*LUCIUS_(?:CACHE|LOCATIONS)_KEY/.test(T) && !/_luciusSaveLocations\b/.test(T));
    const K2 = read('kiewit-pinetree.html');
    ok('kiewit-pinetree.html: no CRM tab, so no \'crm\' kind to listen for (its unreachable CRM code stays as it was)', !/'lists', 'crm'\]/.test(K2));
  }

  // ── Levels (T7) ──
  section('Who may change the CRM and Lucius (T7): the endpoint\'s own rule');
  {
    const who = (div, level) => ({ divisionRoles: { [div]: level }, role: level });
    const add = { op: 'add', entry: { id: 'x' } };
    const turfKeys = ['people', 'companies', 'opportunities', 'fields', 'touches', 'status_log'].map(k => `fct_crm_${k}`).concat(['fct_lucius_fields', 'fct_lucius_locations']);
    const pavKeys = ['people', 'companies', 'opportunities'].map(k => `fct_paving_crm_${k}`);
    for (const [div, keys] of [['turf', turfKeys], ['paving', pavKeys]]) {
      for (const level of ['sales', 'level3', 'admin']) {
        ok(`${div} ${level}: may change ${keys.length} keys`, keys.every(k => LE.levelRefusal(who(div, level), k, '', add) === null),
          keys.map(k => [k, LE.levelRefusal(who(div, level), k, '', add)]));
      }
      for (const level of ['level1', 'level2']) {
        ok(`${div} ${level}: refused on every one, in words`, keys.every(k => /sales, level 3 and admin only/.test(String(LE.levelRefusal(who(div, level), k, '', add)))));
      }
    }
    for (const div of ['kiewit', 'mansio']) {
      for (const level of ['level2', 'level3', 'admin']) {
        ok(`${div} ${level}: "This division has no CRM."`, ['people', 'companies', 'opportunities'].every(k => LE.levelRefusal(who(div, level), `fct_${div}_crm_${k}`, '', add) === 'This division has no CRM.'));
      }
    }
  }

  // ── The server's trimming, and the page's applier against it ──
  section('Touches and the status log trimmed by the server as it writes, by the pages\' rule; the page expects what it stores');
  {
    const now = world.t;
    const at = ago => new Date(now - ago).toISOString();
    const old = [{ id: 't0', at: at(731 * DAY), note: 'too old' }, { id: 't1', at: at(10 * DAY), note: 'kept' }];
    const r = LE.applyOps(clone(old), [{ op: 'add', list: '', entry: { id: 't2', at: at(0), note: 'new' } }], { key: K.touches, tombstones: new Map(), now });
    ok('a touch added: one older than 730 days goes, the rest stay, nobody\'s remove (no tombstone)',
      r.changed && r.value.map(t => t.id).join() === 't1,t2' && r.tombs.length === 0, r.value);
    const many = Array.from({ length: 5000 }, (_, i) => ({ id: `m${i}`, at: at((5000 - i) * 60000) }));
    const r2 = LE.applyOps(clone(many), [{ op: 'add', list: '', entry: { id: 'm-new', at: at(0) } }], { key: K.touches, tombstones: new Map(), now });
    ok('past 5,000 touches the oldest goes', r2.value.length === 5000 && r2.value[0].id === 'm1' && r2.value[4999].id === 'm-new');
    const log = [{ id: 'l0', at: at(401 * DAY) }, { id: 'l1', at: at(399 * DAY) }];
    const r3 = LE.applyOps(clone(log), [{ op: 'add', list: '', entry: { id: 'l2', at: at(0) } }], { key: K.log, tombstones: new Map(), now });
    ok('the status log: older than 400 days goes', r3.value.map(e => e.id).join() === 'l1,l2', r3.value);
    const r4 = LE.applyOps([{ id: 'p0', name: 'Old', at: at(900 * DAY) }], [{ op: 'add', list: '', entry: { id: 'p1', name: 'New' } }], { key: K.people, tombstones: new Map(), now });
    ok('people are never trimmed', r4.value.length === 2);
    ok('the server\'s rule is the page\'s (730 days and 5,000; 400 days and 3,000)', () =>
      LE.CRM_LOG_KEEP.touches.days === 730 && LE.CRM_LOG_KEEP.touches.max === 5000 && LE.CRM_LOG_KEEP.status_log.days === 400 && LE.CRM_LOG_KEEP.status_log.max === 3000
      && /const _CRM_TOUCH_DAYS = 730;/.test(SRC.tracker) && /const _CRM_TOUCH_MAX\s+= 5000;/.test(SRC.tracker)
      && /const _CRM_LOG_DAYS = 400;/.test(SRC.tracker) && /const _CRM_LOG_MAX\s+= 3000;/.test(SRC.tracker));
    if (!LIFTED) { console.log(`\n${passed} passed, ${failed} failed (the pages' code did not lift: the rest cannot run)`); process.exit(1); }
    freshServers(TURF_KEYS());
    const tab = makeTab();
    tab.ctx.__s = { [K.touches]: clone(old) };
    tab.ctx.__o = [{ op: 'add', list: K.touches, entry: { id: 't2', at: at(0), note: 'new' } }];
    const mine = clone(tab.run('_listApply(__s, __o)'));
    ok('the page\'s applier trims its copy the same way', mine[K.touches].map(t => t.id).join() === 't1,t2', mine);
    const shape = tab.run(`_LIST_SHAPES['${K.people}']`);
    const cases = [
      [[P('a', 'Ann')], [P('a', 'Ann'), P('b', 'Bo')]],
      [[P('a', 'Ann'), P('b', 'Bo')], [P('a', 'Ann', { title: 'AD' }), P('b', 'Bo')]],
      [[P('a', 'Ann'), P('b', 'Bo')], [P('b', 'Bo')]],
      [[P('a', 'Ann'), P('b', 'Bo')], [P('c', 'Cy'), P('a', 'Ann'), P('x', 'Xi'), P('b', 'Bo')]],
      [[P('a', 'Ann', { tags: ['x'] })], [Object.assign(P('a', 'Ann'), { tags: ['x', 'y'], extra: 1 })]],
    ];
    for (const [was, now2] of cases) {
      tab.ctx.__w = clone(was); tab.ctx.__n = clone(now2); tab.ctx.__shape = shape;
      const ops = clone(tab.run('_listDiffById(_LIST_SHAPES[' + JSON.stringify(K.people) + '], __w, __n)'));
      const wire = ops.map(o => Object.assign({}, o, { list: '' }));
      const srvOut = LE.applyOps(clone(was), clone(wire), { key: K.people, tombstones: new Map(), now });
      tab.ctx.__ops = ops.map(o => Object.assign({}, o, { list: K.people }));
      const pageOut = clone(tab.run(`_listApply({ ${JSON.stringify(K.people)}: __w }, __ops)`))[K.people];
      ok(`a diff of ${was.length} → ${now2.length} people (${ops.map(o => o.op).join(', ') || 'none'}): the server stores the page's copy, in its order, and the page expects it`,
        JSON.stringify(srvOut.value || was) === JSON.stringify(now2) && JSON.stringify(pageOut) === JSON.stringify(now2),
        () => `server ${JSON.stringify(srvOut.value)}\npage ${JSON.stringify(pageOut)}`);
    }
    // A list that takes additions only: adds alone, whatever else differs.
    tab.ctx.__w = [{ id: 't1', at: at(0), note: 'a' }, { id: 't2', at: at(0) }];
    tab.ctx.__n = [{ id: 't1', at: at(0), note: 'changed here' }, { id: 't3', at: at(0) }];
    const addOnly = clone(tab.run(`_listDiffById(_LIST_SHAPES['${K.touches}'], __w, __n)`));
    ok('touches: the page\'s copy differing from what is stored gives the adds alone (the server refuses any other change to a log)',
      addOnly.length === 1 && addOnly[0].op === 'add' && addOnly[0].entry.id === 't3', addOnly);
  }

  // ── T1: two tabs, an add and an edit ──
  section('Two tabs, the same CRM key (T1): an add in one, an edit in the other, both stored');
  {
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak'), P('p2', 'Lee Ash')] }));
    const A = makeTab({ name: 'A' }), B = makeTab({ name: 'B' });
    await A.loadAll(); await B.loadAll();
    A.run(`crmPeople.unshift(${JSON.stringify(P('q1', 'Quinn Elm'))}); saveCrmPeople();`);
    await advance(SEC);
    ok('tab A\'s new contact is stored, as one add', Boolean(byId(servers[K.people].value, 'q1')) && A.posts(K.people).length === 1
      && A.posts(K.people)[0].body.ops.length === 1 && A.posts(K.people)[0].body.ops[0].op === 'add' && A.posts(K.people)[0].body.ops[0].list === '');
    B.run(`crmPeople.find(p => p.id === 'p1').title = 'Athletic Director'; saveCrmPeople();`);
    await advance(300);
    ok('  a change waits 600 ms after the last save call (typing)', B.posts().length === 0);
    await advance(SEC);
    const v = servers[K.people].value;
    ok('tab B, from a read made before the add, edits a contact: both are stored', Boolean(byId(v, 'q1')) && byId(v, 'p1').title === 'Athletic Director' && v.length === 3, v);
    ok('  B sent one set of that one field, never the list', B.posts(K.people).length === 1 && B.puts().length === 0
      && JSON.stringify(B.posts(K.people)[0].body.ops) === JSON.stringify([{ op: 'set', list: '', match: 'p1', fields: { title: 'Athletic Director' }, expect: { title: '' } }]), B.posts(K.people).map(p => p.body));
    ok('  nothing left to save in either tab', A.unsaved().length === 0 && B.unsaved().length === 0, [A.unsaved(), B.unsaved()]);
    await B.load(K.people);
    ok('  B\'s next read shows A\'s contact, kept in the order stored', B.run('crmPeople.map(p => p.id).join()') === 'q1,p1,p2', B.run('crmPeople.map(p => p.id).join()'));
  }

  // ── T2: delete against edit ──
  section('A delete in one tab against an edit in the other (T2), both orders');
  {
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak'), P('p2', 'Lee Ash')] }));
    const A = makeTab({ name: 'A' }), B = makeTab({ name: 'B' });
    await A.loadAll(); await B.loadAll();
    A.run(`crmPeople = crmPeople.filter(p => p.id !== 'p1'); saveCrmPeople();`);
    await advance(SEC);
    ok('A\'s delete lands', !byId(servers[K.people].value, 'p1'));
    B.run(`crmPeople.find(p => p.id === 'p1').title = 'Coach'; saveCrmPeople();`);
    await advance(SEC);
    ok('B\'s later edit of the deleted contact: it stays deleted', !byId(servers[K.people].value, 'p1') && servers[K.people].value.length === 1, servers[K.people].value);
    const l = B.line(/:notkept:/);
    ok('  and B is told, naming the contact and the list', l && /Your change to “Pat Oak” on the CRM People list was not kept: someone deleted it meanwhile\./.test(l[1].text), B.lines());
    ok('  B\'s page no longer shows the contact', !B.run(`crmPeople.some(p => p.id === 'p1')`));
    // The other order: B's edit lands after A's delete was made, before it landed.
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak'), P('p2', 'Lee Ash')] }));
    const C = makeTab({ name: 'C' }), D = makeTab({ name: 'D' });
    await C.loadAll(); await D.loadAll();
    let release; const gate = new Promise(r => { release = r; });
    C.hooks.push(req => (req.method === 'POST' && !C.held ? (C.held = true, { hold: gate }) : null));
    C.run(`crmPeople = crmPeople.filter(p => p.id !== 'p1'); saveCrmPeople();`);
    await advance(SEC);
    await advance(5 * SEC);
    D.run(`crmPeople.find(p => p.id === 'p1').title = 'Coach'; saveCrmPeople();`);
    await advance(SEC);
    ok('D\'s edit, made after C\'s delete was made, lands first', byId(servers[K.people].value, 'p1').title === 'Coach');
    release(); await settle(); await advance(SEC);
    ok('C\'s delete then lands on a changed contact: the contact stays, with D\'s edit', byId(servers[K.people].value, 'p1') && byId(servers[K.people].value, 'p1').title === 'Coach', servers[K.people].value);
    const l2 = C.line(/:notkept:/);
    ok('  C is told its delete was not saved', l2 && /Your delete of “Pat Oak” on the CRM People list was not saved: someone changed it meanwhile\./.test(l2[1].text), C.lines());
    ok('  C\'s page shows the contact again', C.run(`crmPeople.some(p => p.id === 'p1' && p.title === 'Coach')`));
  }

  // ── A clash on one field, in plain words ──
  section('The same field in two tabs: the later change stands, the other told in plain words');
  {
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak', { work_email: 'pat@north.test' })] }));
    const A = makeTab({ name: 'A' }), B = makeTab({ name: 'B' });
    await A.loadAll(); await B.loadAll();
    let release; const gate = new Promise(r => { release = r; });
    A.hooks.push(req => (req.method === 'POST' && !A.held ? (A.held = true, { hold: gate }) : null));
    A.run(`crmPeople[0].work_email = 'pat.oak@north.test'; saveCrmPeople();`);
    await advance(SEC);
    await advance(20 * SEC);
    B.run(`crmPeople[0].work_email = 'poak@north.test'; saveCrmPeople();`);
    await advance(SEC);
    release(); await settle(); await advance(SEC);
    ok('the later change stands', servers[K.people].value[0].work_email === 'poak@north.test');
    const l = A.line(/:notkept:/);
    ok('  the other tab is told, naming the contact, the field and the list: "The email of “Pat Oak” on the CRM People list was changed by someone else meanwhile"',
      l && /^The email of “Pat Oak” on the CRM People list was changed by someone else meanwhile; your value “pat\.oak@north\.test” was not saved\.$/.test(l[1].text), A.lines());
    ok('  and its page shows the stored value', A.run('crmPeople[0].work_email') === 'poak@north.test');
  }

  // ── T4, T6: logs in two tabs ──
  section('A touch, and a status change, logged in two tabs at once (T4, T6)');
  {
    const oldAt = new Date(world.t - 800 * DAY).toISOString();
    freshServers(TURF_KEYS({ [K.touches]: [{ id: 'tOld', at: oldAt, note: 'long ago' }], [K.opps]: [{ id: 'o1', name: 'North High turf', status: 'Open', stage: 'Lead' }] }));
    const A = makeTab({ name: 'A' }), B = makeTab({ name: 'B' });
    await A.loadAll(); await B.loadAll();
    const touch = id => JSON.stringify({ id, at: new Date(world.t).toISOString(), person_id: 'p1', channel: 'Call', note: `called (${id})` });
    A.run(`crmTouches.push(${touch('tA')}); saveCrmTouches();`);
    B.run(`crmTouches.push(${touch('tB')}); saveCrmTouches();`);
    await advance(SEC);
    const tv = servers[K.touches].value;
    ok('both touches are stored', Boolean(byId(tv, 'tA')) && Boolean(byId(tv, 'tB')), tv);
    ok('  the one older than 730 days was trimmed by the server as it wrote', !byId(tv, 'tOld'));
    ok('  each tab sent its add alone, never a remove', [...A.posts(K.touches), ...B.posts(K.touches)].every(p => p.body.ops.every(o => o.op === 'add')));
    await A.load(K.touches);
    ok('  A\'s next read shows both', A.run(`crmTouches.map(t => t.id).sort().join()`) === 'tA,tB');
    // As the opportunity's change handler does it: the value read, the box
    // written, the move logged, the opportunity saved.
    move(A, 'status', 'Won');
    move(B, 'stage', 'Proposal');
    await advance(SEC); await advance(SEC);
    const lv = servers[K.log].value;
    ok('a status change logged in each tab: both entries kept', Array.isArray(lv) && lv.length === 2 && lv.some(e => e.to === 'Won') && lv.some(e => e.to === 'Proposal'), lv);
    ok('  and both moves stored on the opportunity', servers[K.opps].value[0].status === 'Won' && servers[K.opps].value[0].stage === 'Proposal', servers[K.opps].value);
  }
  section('A status move whose change someone else\'s later one replaced is not logged (B-G3-V4)');
  {
    freshServers(TURF_KEYS({ [K.opps]: [{ id: 'o1', name: 'North High turf', status: 'Open', stage: 'Lead' }] }));
    const A = makeTab({ name: 'A' }), B = makeTab({ name: 'B' });
    await A.loadAll(); await B.loadAll();
    let release; const gate = new Promise(r => { release = r; });
    A.hooks.push(req => (req.method === 'POST' && req.url === `/api/data/${K.opps}` && !A.held ? (A.held = true, { hold: gate }) : null));
    move(A, 'status', 'Won');
    await advance(SEC); await advance(SEC);
    ok('(A\'s Won is out, held)', A.posts(K.opps).length === 1 && servers[K.opps].value[0].status === 'Open');
    move(B, 'status', 'Lost');
    await advance(SEC); await advance(SEC);
    release(); await settle(); await advance(SEC); await advance(SEC); await advance(SEC);
    ok('B\'s later Lost stands; A is told its Won was not kept', servers[K.opps].value[0].status === 'Lost' && A.lines().some(l => /status/i.test(l) && /meanwhile|not saved/.test(l)), A.lines());
    const lv = servers[K.log].value || [];
    ok('  the status log holds Open → Lost alone, not a move to Won that never stood (the Status Changes report counts the log)',
      lv.length === 1 && lv[0].from === 'Open' && lv[0].to === 'Lost', lv.map(e => `${e.from} → ${e.to}`));
    ok('  A\'s copy of the log has no move to Won either', !A.run('crmStatusLog.some(e => e.to === \'Won\')'), A.run('crmStatusLog.map(e => e.to).join()'));
    // A move that stands after a colleague's change of another box: logged.
    move(A, 'stage', 'Proposal');
    await advance(SEC); await advance(SEC); await advance(SEC);
    const lv2 = servers[K.log].value || [];
    ok('a move that stands is logged once it is stored', lv2.length === 2 && lv2.some(e => e.from === 'Lead' && e.to === 'Proposal' && e.field === 'Stage')
      && servers[K.opps].value[0].stage === 'Proposal', lv2.map(e => `${e.from} → ${e.to}`));
  }

  // ── T5: the poll keeps an unsaved edit ──
  section('_pollCrm during an unsaved edit keeps it (T5)');
  {
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak'), P('p2', 'Lee Ash')] }));
    const A = makeTab({ name: 'A' });
    await A.loadAll();
    servers[K.people].colleague([{ op: 'add', list: '', entry: P('p3', 'Rae Fir') }]);
    A.run(`crmPeople.find(p => p.id === 'p1').title = 'Principal'; saveCrmPeople();`);
    await advance(100);
    const before = A.run(`crmPeople.find(p => p.id === 'p1')`);
    await A.run('_pollCrm()'); await settle();
    ok('the poll\'s read is taken: the colleague\'s contact shows', A.run(`crmPeople.some(p => p.id === 'p3')`));
    ok('  the edit not sent yet is still on the page', A.run(`crmPeople.find(p => p.id === 'p1').title`) === 'Principal');
    ok('  in the same record object (a row being typed in keeps its changes)', A.run(`crmPeople.find(p => p.id === 'p1')`) === before);
    await advance(SEC);
    const v = servers[K.people].value;
    ok('  and it is sent and stored beside the colleague\'s', byId(v, 'p1').title === 'Principal' && Boolean(byId(v, 'p3')) && v.length === 3, v);
    // A box of the CRM in use: the poll waits for it to be left.
    servers[K.people].colleague([{ op: 'set', list: '', match: 'p2', fields: { title: 'Coach' }, expect: { title: '' } }]);
    A.active = A.box(true);
    const gets = A.gets(K.people).length;
    await A.run('_pollCrm()'); await settle();
    ok('a box of the CRM in use: the poll does not read the CRM under it', A.gets(K.people).length === gets && A.run(`crmPeople.find(p => p.id === 'p2').title`) === '');
    A.active = null;
    await A.fire('focusout'); await advance(10);
    ok('  read once the box is left', A.gets(K.people).length === gets + 1 && A.run(`crmPeople.find(p => p.id === 'p2').title`) === 'Coach');
    A.active = A.box(false);
    await A.run('_pollCrm()'); await settle();
    ok('  a box elsewhere on the page holds no CRM read back', A.gets(K.people).length === gets + 2);
    A.active = null;
  }

  // ── T10: a failed first read ──
  section('A failed first read, then an edit (T10): no remove, waits with its line, counted for leaving');
  {
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak'), P('p2', 'Lee Ash')] }));
    const A = makeTab({ name: 'A' });
    A.failReads = true;
    A.hooks.push(req => (req.method === 'GET' && A.failReads ? { status: 500, body: {} } : null));
    await A.loadAll();
    ok('the read failed: the page holds nothing, and nothing is taken as an empty list', A.run('crmPeople.length') === 0 && !A.run(`_listLoaded('${K.people}')`));
    A.run(`crmPeople.unshift(${JSON.stringify(P('q1', 'Quinn Elm'))}); saveCrmPeople();`);
    await advance(SEC);
    ok('nothing is sent before an answered read (no remove, no whole save)', A.posts().length === 0 && A.puts().length === 0);
    const l = A.line(/:unloaded$/);
    ok('  its line: "Your change to the CRM People list is not saved yet: the list has not loaded from the server", until it lands',
      l && /^Your change to the CRM People list is not saved yet: the list has not loaded from the server\. It is sent once the list loads\./.test(l[1].text) && l[1].until === 'land', A.lines());
    ok('  the leave prompt counts it', A.unsaved().join() === 'the CRM People list' && A.leaveAsks(), A.unsaved());
    A.failReads = false;
    await A.load(K.people); await advance(SEC);
    const v = servers[K.people].value;
    ok('the read answered: the add is sent alone and lands beside what was stored', v.length === 3 && Boolean(byId(v, 'q1')) && Boolean(byId(v, 'p1'))
      && A.posts(K.people).length === 1 && A.posts(K.people)[0].body.ops.every(o => o.op === 'add'), v);
    ok('  the page shows all three, the line goes, nothing left to save', A.run('crmPeople.length') === 3 && !A.line(/:unloaded$/) && A.unsaved().length === 0, A.lines());
  }

  // ── T11, T12: imports in parts ──
  section('A CSV Append of 2,000 filled contacts and a 3,000-school import land in parts (T11); an edit meanwhile goes alone (T12)');
  {
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak')], [K.companies]: [{ id: 'c1', company_name: 'Elm Builders', contact_type: 'Contractor' }] }));
    const A = makeTab({ name: 'A' });
    await A.loadAll();
    const filler = 'x'.repeat(420);
    const rows = Array.from({ length: 2000 }, (_, i) => P(`imp${i}`, `Contact ${i}`, {
      title: 'Coach', work_email: `c${i}@school${i}.test`, work_phone: '555-0100', company: `School ${i}`, notes: filler, city: 'Springfield', state: 'PA',
    }));
    const bytes = Buffer.byteLength(JSON.stringify(rows.map(r => ({ op: 'add', list: '', entry: r }))));
    ok(`  (the 2,000 contacts' operations come to ${(bytes / 1048576).toFixed(2)} MB, over the 1 MB a request may carry)`, bytes > 1048576);
    let release; const gate = new Promise(r => { release = r; });
    A.hooks.push(req => (req.method === 'POST' && !A.held ? (A.held = true, { hold: gate }) : null));
    A.ctx.__rows = rows;
    A.run('_crmUploadPending = __rows; _crmCommitUpload("people")');
    await settle();
    // An edit made while the first part is out.
    A.run(`crmPeople.find(p => p.id === 'p1').title = 'Principal'; saveCrmPeople();`);
    await advance(SEC);
    ok('  the import counts for leaving while it is out', A.unsaved().join() === 'the CRM People list' && A.leaveAsks());
    release(); await settle(); await advance(SEC); await advance(SEC);
    const posts = A.posts(K.people);
    const v = servers[K.people].value;
    ok('all 2,000 contacts and the person\'s own edit are stored', v.length === 2001 && byId(v, 'p1').title === 'Principal' && Boolean(byId(v, 'imp1999')), v.length);
    ok(`  in ${posts.length} requests, each at most 1,000 operations and 800 KB`, posts.length >= 3
      && posts.every(p => p.body.ops.length <= 1000 && Buffer.byteLength(JSON.stringify(p.body.ops)) <= 800 * 1024), posts.map(p => [p.body.ops.length, Buffer.byteLength(JSON.stringify(p.body.ops))]));
    const editReq = posts.filter(p => p.body.ops.some(o => o.op === 'set'));
    ok('  the edit went in a request of its own, never inside an import part (T12)', editReq.length === 1 && editReq[0].body.ops.length === 1 && editReq[0].body.ops[0].match === 'p1');
    ok('  no import part carries anything but its adds, in the file\'s order', posts.filter(p => p !== editReq[0]).every(p => p.body.ops.every(o => o.op === 'add'))
      && A.run('crmPeople.slice(0, 3).map(p => p.id).join()') === 'imp0,imp1,imp2');
    ok('  nothing left to save', A.unsaved().length === 0);
    // 3,000 schools through the schools import.
    const schools = Array.from({ length: 3000 }, (_, i) => ({ id: `s${i}`, company_name: `Springfield School ${i}`, contact_type: 'School', nces_id: `NC${i}`, state: 'PA', city: `Town ${i}`, notes: '' }));
    A.ctx.__rows = schools;
    A.run('_crmUploadPending = __rows; _crmCommitUpload("schools")');
    await advance(SEC); await advance(SEC);
    const cv = servers[K.companies].value;
    const cposts = A.posts(K.companies);
    ok('a 3,000-school import is stored whole, the company kept', cv.length === 3001 && Boolean(byId(cv, 'c1')), cv.length);
    ok(`  in ${cposts.length} requests of at most 1,000 operations`, cposts.length >= 3 && cposts.every(p => p.body.ops.length <= 1000));
  }

  // ── T13, T3, T9: Replace all ──
  section('CSV Replace all (T13, T3, T9): one whole PUT on a fresh read, the schools kept');
  {
    const school = (id, name) => ({ id, company_name: name, contact_type: 'High School', state: 'PA', city: 'Springfield' });
    freshServers(TURF_KEYS({ [K.companies]: [{ id: 'c1', company_name: 'Elm Builders', contact_type: 'Contractor' }, school('s1', 'North High')] }));
    const A = makeTab({ name: 'A' });
    await A.loadAll();
    const v1 = A.base(K.companies).v;
    servers[K.companies].colleague([{ op: 'add', list: '', entry: school('s2', 'South High') }]);
    A.run(`crmCompanies.find(c => c.id === 'c1').phone = '555-0199'; saveCrmCompanies();`);
    await advance(SEC);
    ok('(the page\'s edit landed on the colleague\'s version; the page\'s read is older)', servers[K.companies].value.find(c => c.id === 'c1').phone === '555-0199' && A.base(K.companies).v !== servers[K.companies].read().version);
    const posts0 = A.posts().length, gets0 = A.gets(K.companies).length;
    A.importMode = 'replace';
    A.ctx.__rows = [{ id: 'n1', company_name: 'Oak Paving', contact_type: 'Contractor' }, { id: 'n2', company_name: 'Ash Supply', contact_type: 'Supplier' }];
    A.run('_crmUploadPending = __rows; _crmCommitUpload("companies")');
    await advance(SEC);
    const v = servers[K.companies].value;
    ok('the file\'s companies replace the companies; the schools stored when it was sent stay, the colleague\'s new one too (T3, T9)',
      v.map(c => c.id).sort().join() === 'n1,n2,s1,s2', v.map(c => c.id));
    ok('  exactly one PUT, with the fresh read\'s version and force, and no operations (T13)', A.puts(K.companies).length === 1 && A.posts().length === posts0
      && A.puts(K.companies)[0].url === `/api/data/${K.companies}?versions=1&force=1` && A.puts(K.companies)[0].body.baseVersion === servers[K.companies].puts[0].body.baseVersion
      && A.gets(K.companies).length === gets0 + 1, A.log.slice(-4).map(r => `${r.method} ${r.url}`));
    const l = A.line(/crm:replace/);
    ok('  the person is told it was saved', l && /^The CRM Companies and Schools list was replaced with the 2 companies from the file, and saved\.$/.test(l[1].text) && l[1].info, A.lines());
    ok('  the page shows what was written, and holds nothing to save', A.run('crmCompanies.map(c => c.id).sort().join()') === 'n1,n2,s1,s2' && A.unsaved().length === 0);
    await advance(SEC);
    ok('  nothing is sent after it', A.posts().length === posts0 && A.puts().length === 1);
    // The variant: a PUT on the page's old base.
    const ans = await A.run(`apiPutAnswer('${K.companies}', [], { baseVersion: ${JSON.stringify(v1)}, force: true })`);
    ok('a whole PUT on the page\'s old read answers Conflict and writes nothing (T9)', ans.status === 409 && ans.error === 'Conflict' && servers[K.companies].value.length === 4);
    // Nothing stored yet: the rows go as an import.
    freshServers(Object.assign(TURF_KEYS(), { [K.people]: undefined }));
    const B = makeTab({ name: 'B' });
    await B.loadAll();
    B.importMode = 'replace';
    B.ctx.__rows = [P('n1', 'Nia Ray'), P('n2', 'Oz Lee')];
    B.run('_crmUploadPending = __rows; _crmCommitUpload("people")');
    await advance(SEC);
    ok('a Replace all of a list with nothing stored yet: the rows are added, as an import (no whole save over no row)', servers[K.people].value.length === 2 && B.puts().length === 0
      && /had nothing saved yet, so the 2 contacts from the file were added to it\./.test((B.line(/crm:replace/) || [0, { text: '' }])[1].text), B.lines());
  }

  section('Replace all refused once, a lost answer settled by a read (T15)');
  {
    const base = [P('p1', 'Pat Oak'), P('p2', 'Lee Ash')];
    const rows = JSON.stringify([P('n1', 'Nia Ray')]);
    for (const [label, answer, want] of [
      ['answered Refused', () => ({ status: 409, body: { error: 'Refused', detail: 'The server did not take this change.' } }), /^Your Replace all of the CRM People list was not saved: The server did not take this change\.$/],
      ['answered Conflict while the list keeps the version it was sent on', () => ({ status: 409, body: LE.listConflictBody() }), /^Your Replace all of the CRM People list was not saved: the server did not take it, though nobody else changed the list\. Reload the page, then make the change again\.$/],
      ['answered 403 (a level)', () => ({ status: 403, body: { error: 'Forbidden', detail: 'The CRM is changed by sales, level 3 and admin only, so this was not saved.' } }), /was not saved: The CRM is changed by sales, level 3 and admin only/],
    ]) {
      freshServers(TURF_KEYS({ [K.people]: clone(base) }));
      const A = makeTab();
      await A.loadAll();
      servers[K.people].putAnswer = answer;
      A.importMode = 'replace';
      A.run(`_crmUploadPending = ${rows}; _crmCommitUpload('people')`);
      await advance(SEC);
      const gets = A.gets(K.people).length;
      ok(`${label}: one PUT, nothing written`, A.puts().length === 1 && servers[K.people].value.length === 2);
      ok('  one not-saved line, in words', [...A.notices.values()].filter(n => /Replace all/.test(n.text)).length === 1 && want.test((A.line(/:replace:/) || [0, { text: '' }])[1].text), A.lines());
      await advance(2 * MIN); await A.retry(); await advance(2 * MIN);
      ok('  never sent again, no retry, no poll', A.puts().length === 1 && A.gets(K.people).length === gets && A.posts().length === 0);
      ok('  and not counted for leaving', A.unsaved().length === 0 && !A.leaveAsks());
      if (/Conflict/.test(label)) ok('  one read after the PUT, to see whether anyone wrote', A.log.filter(r => r.method === 'GET').length === 1 + 6 + 1, A.log.map(r => `${r.method} ${r.url}`));
    }
    // Someone else's write between the read and the PUT: planned again on a new read.
    freshServers(TURF_KEYS({ [K.people]: clone(base) }));
    const C = makeTab();
    await C.loadAll();
    let first = true;
    servers[K.people].putAnswer = () => { if (!first) return null; first = false; servers[K.people].colleague([{ op: 'add', list: '', entry: P('x1', 'Xi Yu') }]); return null; };
    C.importMode = 'replace';
    C.run(`_crmUploadPending = ${rows}; _crmCommitUpload('people')`);
    await advance(SEC);
    ok('a colleague\'s write between the read and the PUT: Conflict, read again, sent once more on the new version, and lands', C.puts().length === 2
      && servers[K.people].value.map(p => p.id).join() === 'n1' && /and saved\.$/.test((C.line(/crm:replace/) || [0, { text: '' }])[1].text), C.lines());
    // A lost answer.
    for (const [label, landed] of [['the file\'s rows stored', true], ['the version unchanged', false]]) {
      freshServers(TURF_KEYS({ [K.people]: clone(base) }));
      const D = makeTab();
      await D.loadAll();
      D.hooks.push(req => (req.method === 'PUT' && !D.dropped ? (D.dropped = true, landed ? { drop: true } : { throw: true }) : null));
      D.importMode = 'replace';
      D.run(`_crmUploadPending = ${rows}; _crmCommitUpload('people')`);
      await advance(SEC);
      ok(`a lost answer, ${label}: settled by a read, ${landed ? 'shown as saved, no second PUT' : 'sent once more and lands'}`,
        servers[K.people].value.map(p => p.id).join() === 'n1' && D.puts().length === (landed ? 1 : 2) && /and saved\.$/.test((D.line(/crm:replace/) || [0, { text: '' }])[1].text), [D.puts().length, D.lines()]);
    }
    // A lost answer whose read fails too: read again each minute, the line shown meanwhile.
    freshServers(TURF_KEYS({ [K.people]: clone(base) }));
    const E = makeTab();
    await E.loadAll();
    E.hooks.push(req => (req.method === 'PUT' && !E.dropped ? (E.dropped = true, { drop: true }) : null));
    E.hooks.push(req => (req.method === 'GET' && E.dropped && E.failReads ? { throw: true } : null));
    E.failReads = true;
    E.importMode = 'replace';
    E.run(`_crmUploadPending = ${rows}; _crmCommitUpload('people')`);
    await advance(SEC);
    const wait = E.line(/:replace$/);
    ok('a lost answer whose read fails: "may not have been saved yet … checked again every minute", until it lands', wait && /may not have been saved yet: the connection failed\. It is checked again every minute\./.test(wait[1].text) && wait[1].until === 'land', E.lines());
    ok('  counted for leaving while it is being settled (T17)', E.unsaved().join() === 'the CRM People list' && E.leaveAsks());
    E.failReads = false;
    await E.retry(); await advance(SEC);
    ok('  the next minute\'s read finds the rows stored: saved, no second PUT, the line gone', E.puts().length === 1 && !E.line(/:replace$/) && /and saved\.$/.test((E.line(/crm:replace/) || [0, { text: '' }])[1].text) && E.unsaved().length === 0, E.lines());
  }

  section('Replace all counted by the leave prompt, Sign Out and the sign-in note while it waits, is out, and is settled (T17)');
  {
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak'), P('p2', 'Lee Ash')] }));
    const A = makeTab();
    await A.loadAll();
    let releasePost; const gatePost = new Promise(r => { releasePost = r; });
    let releasePut; const gatePut = new Promise(r => { releasePut = r; });
    A.hooks.push(req => (req.method === 'POST' && !A.postHeld ? (A.postHeld = true, { hold: gatePost }) : null));
    A.hooks.push(req => (req.method === 'PUT' && !A.putHeld ? (A.putHeld = true, { hold: gatePut }) : null));
    A.run(`crmPeople[0].title = 'Coach'; saveCrmPeople();`);
    await advance(SEC);
    A.importMode = 'replace';
    A.run(`_crmUploadPending = ${JSON.stringify([P('n1', 'Nia Ray')])}; _crmCommitUpload('people')`);
    await settle();
    const counted = () => {
      const names = A.unsaved();
      A.confirms.length = 0; A.loggedOut = false; A.confirmAnswer = false;
      A.run('_jobSignOut()');
      const asked = A.confirms.length === 1 && /^The CRM People list has a change that is not saved yet\. Sign out anyway and lose it\?$/.test(A.confirms[0]) && !A.loggedOut;
      A.storage.delete('fct_signout_note');
      A.run('_jobSignoutNote()');
      const note = JSON.parse(A.storage.get('fct_signout_note') || '{}');
      return names.join() === 'the CRM People list' && A.leaveAsks() && asked && Array.isArray(note.jobs) && note.jobs.includes('the CRM People list');
    };
    ok('waiting for the key\'s own change to land: no PUT yet, and the leave prompt, Sign Out and the sign-in note count it', A.puts().length === 0 && counted(), A.unsaved());
    releasePost(); await settle();
    await advance(10);
    ok('the PUT out: counted', A.puts().length === 1 && counted());
    A.run('_loggingOut = true');
    ok('  while signing out (after a 401) the page does not ask on leaving', !A.leaveAsks());
    A.run('_loggingOut = false');
    releasePut(); await settle(); await advance(SEC);
    ok('landed: none of them counts it', servers[K.people].value.map(p => p.id).join() === 'n1' && A.unsaved().length === 0 && !A.leaveAsks());
    A.confirms.length = 0; A.run('_jobSignOut()');
    ok('  Sign Out asks nothing', A.confirms.length === 0 && A.loggedOut === true);
  }

  section('One leave prompt for the CRM (T16)');
  {
    freshServers(TURF_KEYS({ [K.companies]: [{ id: 'c1', company_name: 'Elm Builders' }] }));
    const A = makeTab();
    await A.loadAll();
    A.run(`crmCompanies[0].phone = '555-0101'; saveCrmCompanies();`);
    ok('a companies edit typed (waiting its moment): the block\'s prompt asks', A.unsaved().join() === 'the CRM Companies and Schools list' && A.leaveAsks(), A.unsaved());
    ok('  one handler asks: the job block\'s, nothing of the CRM\'s own', (A.listeners['w:beforeunload'] || []).length === 1);
    A.run('_loggingOut = true');
    ok('  while signing out it does not ask', !A.leaveAsks());
    A.run('_loggingOut = false');
    let release; const gate = new Promise(r => { release = r; });
    A.hooks.push(req => (req.method === 'POST' && !A.held ? (A.held = true, { hold: gate }) : null));
    await advance(SEC);
    ok('the edit out: still asked', A.posts().length === 1 && A.leaveAsks());
    release(); await settle();
    ok('landed: not asked', !A.leaveAsks() && servers[K.companies].value[0].phone === '555-0101');
    A.run(`crmCompanies[0].phone = '555-0101';`);
    A.run('saveCrmCompanies()');
    ok('a save call that changed nothing is not counted', A.unsaved().length === 0 && !A.leaveAsks());
    await advance(SEC);
    ok('  and sends nothing', A.posts().length === 1);
  }

  // ── Lucius (D7) ──
  section('Lucius\'s fields and saved spots (D7)');
  {
    const field = (id, more) => Object.assign({ id, name: `Field ${id}`, lat: 40.5, lng: -75.5, surface: 'artificial_turf', status: 'Uncontacted', lastSeen: '2026-01-01T00:00:00.000Z', firstSeen: '2026-01-01T00:00:00.000Z' }, more || {});
    freshServers({ [K.lucius]: [field('osm/way/1'), field('osm/way/2'), field('osm/way/3'), field('osm/way/4'), field('osm/way/5')], [K.spots]: [{ name: 'Shop', lat: 40, lng: -75, radiusMiles: 5 }] });
    const A = makeTab({ name: 'A' }), B = makeTab({ name: 'B' });
    ok('the fields are read through the list block', await A.run('_luciusLoadCache()') === true && A.run('_luciusAllFields.length') === 5);
    await B.run('_luciusLoadCache()');
    await A.run(`_luciusSetFieldStatus('osm/way/1', 'Contacted')`);
    await advance(SEC);
    ok('a status changed: one set of `status` alone', A.posts(K.lucius).length === 1
      && JSON.stringify(A.posts(K.lucius)[0].body.ops) === JSON.stringify([{ op: 'set', list: '', match: 'osm/way/1', fields: { status: 'Contacted' }, expect: { status: 'Uncontacted' } }]));
    // A scan in B (read before A's status) finds fields 1-3 again and a new 6; 4 and 5 are not found.
    B.overpass = [1, 2, 3, 6].map(n => ({ type: 'way', id: n, center: { lat: 40.5 + n / 1000, lon: -75.5 }, tags: { name: `Field osm/way/${n}`, surface: 'artificial_turf', leisure: 'pitch' } }));
    await advance(5 * SEC);
    await B.run('runLucius()'); await settle(); await advance(SEC); await advance(SEC);
    const v = servers[K.lucius].value;
    const bOps = B.posts(K.lucius).flatMap(p => p.body.ops);
    ok('a scan: the new field added, the ones found again set, and not one operation touches a status',
      bOps.some(o => o.op === 'add' && o.entry.id === 'osm/way/6') && bOps.every(o => o.op !== 'remove' && !(o.fields && 'status' in o.fields)), bOps.map(o => `${o.op} ${o.match || o.entry.id} ${Object.keys(o.fields || {}).join('/')}`));
    ok('  A\'s status set during the scan stands', byId(v, 'osm/way/1').status === 'Contacted', byId(v, 'osm/way/1'));
    ok('  the fields found again carry the scan\'s new date; the new one is stored', byId(v, 'osm/way/2').lastSeen !== '2026-01-01T00:00:00.000Z' && Boolean(byId(v, 'osm/way/6')) && v.length === 6);
    ok('  the scan went as an import, in requests of its own', B.posts(K.lucius).length >= 1 && B.unsaved().length === 0);
    // Remove stale fields (4 and 5, plus none else): one confirmed batch, with force.
    servers[K.lucius].colleague([{ op: 'add', list: '', entry: field('osm/way/7') }]);
    B.run(`_luciusStaleIds = new Set(['osm/way/2', 'osm/way/3', 'osm/way/4', 'osm/way/5', 'osm/way/6'])`);
    await B.run('_luciusRemoveStale()'); await settle(); await advance(SEC);
    const rem = B.posts(K.lucius).slice(-1)[0];
    ok('"Remove stale fields" (five of seven, past the server\'s remove rule): asked once, sent as one request with force, and stored',
      B.confirms.length === 1 && rem.body.force === true && rem.body.ops.filter(o => o.op === 'remove').length === 5
      && servers[K.lucius].value.map(f => f.id).sort().join() === 'osm/way/1,osm/way/7', [rem.body, servers[K.lucius].value.map(f => f.id)]);
    ok('  a remove made one at a time would still go two to a request (no force)', !/op\.force/.test(requireFn(SRC.tracker, '_luciusSetFieldStatus')));
    // A failed read: no scan.
    const C = makeTab({ name: 'C' });
    C.hooks.push(req => (req.method === 'GET' ? { status: 500, body: {} } : null));
    C.overpass = [{ type: 'way', id: 9, center: { lat: 40, lon: -75 }, tags: {} }];
    await C.run('runLucius()'); await settle();
    ok('a failed read of the fields: no scan runs, nothing is sent, the person is told', !C.log.some(r => /overpass/.test(r.url)) && C.posts().length === 0
      && /could not be read from the server, so the scan did not run/.test(C.lucStatus || ''), C.lucStatus);
    // A saved spot.
    await A.load(K.spots);
    A.promptAnswer = ' North Lot ';
    A.run('_luciusSaveLocationPrompt()');
    await advance(SEC);
    ok('a saved spot: one add, by name, beside the stored ones', A.posts(K.spots).length === 1 && A.posts(K.spots)[0].body.ops[0].op === 'add' && A.posts(K.spots)[0].body.ops[0].list === ''
      && servers[K.spots].value.map(s => s.name).join() === 'Shop,North Lot', servers[K.spots].value);
    A.promptAnswer = 'shop';
    A.run('_luciusSaveLocationPrompt()');
    await advance(SEC);
    ok('  a name already saved is refused on the page, nothing sent', A.alerts.length === 1 && /"shop" is already a saved location\./.test(A.alerts[0]) && A.posts(K.spots).length === 1);
  }

  // ── Paving ──
  section('Paving\'s three CRM keys (T8 on P, in the block)');
  {
    const PK = { people: 'fct_paving_crm_people', companies: 'fct_paving_crm_companies', opps: 'fct_paving_crm_opportunities' };
    freshServers({ [PK.people]: [P('p1', 'Pat Oak')], [PK.companies]: [{ id: 'c1', company_name: 'Elm Builders' }], [PK.opps]: [{ id: 'o1', name: 'Lot paving', stage: 'Lead' }] });
    const A = makeTab({ name: 'PA', page: 'paving' }), B = makeTab({ name: 'PB', page: 'paving' });
    await A.loadAll(); await B.loadAll();
    A.run(`crmPeople.push(${JSON.stringify(P('q1', 'Quinn Elm'))}); saveCrmPeople();`);
    B.run(`crmOpportunities[0].stage = 'Proposal'; saveCrmOpportunities();`);
    B.run(`crmCompanies[0].phone = '555-0102'; saveCrmCompanies();`);
    await advance(SEC);
    ok('an add, an opportunity\'s stage and a company\'s phone, from two tabs: all stored', Boolean(byId(servers[PK.people].value, 'q1'))
      && servers[PK.opps].value[0].stage === 'Proposal' && servers[PK.companies].value[0].phone === '555-0102');
    servers[PK.people].colleague([{ op: 'add', list: '', entry: P('r1', 'Rae Fir') }]);
    B.run(`crmPeople[0].title = 'Owner'; saveCrmPeople();`);
    await B.run('_pollCrm()'); await settle();
    ok('Paving\'s poll reads the three keys through the block, keeping an edit not sent yet', B.run(`crmPeople.find(p => p.id === 'p1').title`) === 'Owner'
      && B.run(`crmPeople.some(p => p.id === 'r1')`) && ['people', 'companies', 'opps'].every(k => B.gets(PK[k]).length === 2));
    await advance(SEC);
    A.ctx.__rows = [P('a1', 'Ada Lin'), P('a2', 'Bo Kim')];
    A.run('_crmUploadPending = __rows; _crmCommitUpload("people")');
    await advance(SEC);
    ok('a CSV Append: the rows added after the last contact this page holds, as Paving always put them (a colleague\'s added meanwhile stays where it was)',
      servers[PK.people].value.map(p => p.id).join() === 'p1,q1,a1,a2,r1', servers[PK.people].value.map(p => p.id));
    A.importMode = 'replace';
    A.ctx.__rows = [{ id: 'n1', company_name: 'Oak Paving' }];
    A.run('_crmUploadPending = __rows; _crmCommitUpload("companies")');
    await advance(SEC);
    ok('a CSV Replace all: one PUT, and the list is the file\'s', A.puts(PK.companies).length === 1 && servers[PK.companies].value.map(c => c.id).join() === 'n1'
      && /^The CRM Companies list was replaced with the 1 company from the file, and saved\.$/.test((A.line(/crm:replace/) || [0, { text: '' }])[1].text), A.lines());
  }

  // ══ After G3's review: the fixes, and the gaps its mutations found ══
  section('A read that brings nothing new draws nothing; a change taken on another tab is drawn when the CRM is opened again (B-G3-V1)');
  {
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak')], [K.companies]: [{ id: 'c1', company_name: 'Elm Builders', contact_type: 'Contractor' }] }));
    const A = makeTab({ name: 'A' });
    A.panel = 'companies';
    await A.loadAll(); await advance(10);
    A.draws.length = 0;
    await A.run('_pollCrm()'); await settle(); await advance(10);
    ok('a poll that finds every CRM list as it was draws nothing again (the rows being read stay where they are)', A.draws.length === 0, A.draws);
    A.run(`crmCompanies[0].phone = '555-0101'; saveCrmCompanies();`);
    await advance(SEC); await advance(10);
    ok('  nor does the answer to this page\'s own change (the page already shows it)', servers[K.companies].value[0].phone === '555-0101' && A.draws.length === 0, A.draws);
    A.run(`activeTab = 'home'`);
    servers[K.companies].colleague([{ op: 'add', list: '', entry: { id: 'c2', company_name: 'Oak Paving', contact_type: 'Contractor' } }]);
    await A.run('_pollCrm()'); await settle(); await advance(10);
    ok('a colleague\'s company read while the person is on another tab: taken, not drawn behind that tab', A.run('crmCompanies.length') === 2 && A.draws.length === 0, A.draws);
    A.run(`activeTab = 'crm'; if (typeof _crmDrawOwed === 'function') _crmDrawOwed();`);
    ok('  drawn once the CRM tab is opened again: the sub-tab shown', A.draws.join() === 'renderCrmCompaniesTab', A.draws);
    A.draws.length = 0;
    A.run(`if (typeof _crmDrawOwed === 'function') _crmDrawOwed();`);
    ok('  and only once', A.draws.length === 0, A.draws);
    const PK = { people: 'fct_paving_crm_people', companies: 'fct_paving_crm_companies', opps: 'fct_paving_crm_opportunities' };
    freshServers({ [PK.people]: [P('p1', 'Pat Oak')], [PK.companies]: [], [PK.opps]: [] });
    const B = makeTab({ name: 'PB', page: 'paving' });
    await B.loadAll(); await advance(10);
    B.draws.length = 0;
    await B.run('_pollCrm()'); await settle(); await advance(10);
    ok('Paving: a poll that finds the lists as they were draws nothing', B.draws.length === 0, B.draws);
    B.run(`activeTab = 'home'`);
    servers[PK.people].colleague([{ op: 'add', list: '', entry: P('r1', 'Rae Fir') }]);
    await B.run('_pollCrm()'); await settle(); await advance(10);
    ok('  a colleague\'s contact read while on another tab: taken, not drawn', B.run('crmPeople.length') === 2 && B.draws.length === 0, B.draws);
    B.run(`activeTab = 'crm'; if (typeof _crmDrawOwed === 'function') _crmDrawOwed();`);
    ok('  drawn once the CRM tab is opened again', B.draws.join() === 'renderCrmPeopleTab', B.draws);
  }

  section('An add sent again after its answer was lost, deleted by someone else meanwhile (B-G3-V2)');
  {
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak')] }));
    const A = makeTab({ name: 'A' });
    await A.loadAll();
    A.hooks.push(req => {
      if (req.method !== 'POST' || req.url !== `/api/data/${K.people}`) return null;
      if (!A.dropped) { A.dropped = true; return { drop: true }; }
      return A.offline ? { throw: true } : null;
    });
    A.offline = true;
    A.run(`crmPeople.push(${JSON.stringify(P('z1', 'Zed Lin'))}); saveCrmPeople();`);
    await advance(SEC); await advance(5 * SEC);
    ok('(the add landed, its answer was lost, and it waits to be sent again)', Boolean(byId(servers[K.people].value, 'z1')) && A.unsaved().length === 1, [servers[K.people].value.map(p => p.id), A.unsaved()]);
    servers[K.people].colleague([{ op: 'remove', list: '', match: 'z1', expect: byId(servers[K.people].value, 'z1') }]);
    A.offline = false;
    await A.retry(); await advance(SEC); await advance(SEC);
    ok('sent again, answered from its receipt: the page no longer shows the contact deleted meanwhile, nor expects it stored',
      !byId(servers[K.people].value, 'z1') && !A.run(`crmPeople.some(p => p.id === 'z1')`) && !byId(A.base(K.people).copy[K.people], 'z1'),
      [A.run('crmPeople.map(p => p.id).join()'), (A.base(K.people).copy[K.people] || []).map(p => p.id)]);
    ok('  the person is told: added, then deleted by someone else meanwhile', A.lines().some(l => /“Zed Lin”.* was added to the CRM People list, then deleted by someone else meanwhile\.$/.test(l)), A.lines());
    ok('  nothing left to save, nothing sent after it', A.unsaved().length === 0 && A.posts(K.people).filter(p => p.body.ops.some(o => o.op === 'add' && o.entry.id === 'z1')).length >= 2
      && A.posts(K.people).every(p => p.body.ops.every(o => o.op === 'add')), A.posts(K.people).map(p => p.body.ops.map(o => o.op)));
  }

  section('What is matched against the CRM as stored waits for it to load (T-F1): the schools import, Lucius\'s "+ CRM" and "+ All to CRM"');
  {
    const stored = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, company_name: `Springfield School ${i}`, contact_type: 'School', nces_id: `NC${i}`, state: 'PA', city: `Town ${i}`, notes: '' }));
    freshServers(TURF_KEYS({ [K.companies]: clone(stored) }));
    const A = makeTab({ name: 'A' });
    A.failReads = true;
    A.hooks.push(req => (req.method === 'GET' && A.failReads ? { status: 500, body: {} } : null));
    await A.loadAll();
    // The state's file again: the same schools by NCES id, under new ids.
    const file = stored.map((x, i) => Object.assign({}, x, { id: `f${i}`, enrollment: '500' }));
    A.ctx.__rows = clone(file);
    A.run('_crmUploadPending = __rows; _crmCommitUpload("schools")');
    await advance(SEC);
    const l = A.line(/crm:notloaded/);
    ok('a schools import while the companies have not loaded: nothing planned or sent, the person told why', A.posts(K.companies).length === 0 && A.run('crmCompanies.length') === 0
      && l && /^The schools were not imported: the CRM Companies and Schools list has not loaded from the server yet, so the file could not be matched against the schools already there\. Try again in a moment\.$/.test(l[1].text), A.lines());
    A.failReads = false;
    await A.load(K.companies); await advance(SEC); await advance(SEC);
    ok('  once it loads, no school is stored a second time', servers[K.companies].value.length === 5, servers[K.companies].value.map(x => x.id));
    A.ctx.__rows = clone(file);
    A.run('_crmUploadPending = __rows; _crmCommitUpload("schools")');
    await advance(SEC); await advance(SEC);
    ok('  the same file imported then: each school found by its NCES id and filled in, none added', servers[K.companies].value.length === 5 && servers[K.companies].value.every(x => x.enrollment === '500'), servers[K.companies].value);
    // Lucius: the field is in the CRM already (company and field by its OpenStreetMap id).
    const company = { id: 'c1', company_name: 'Oak Park Field', contact_type: 'Operator', osm_id: 'way/1' };
    const field = { id: 'f1', company_id: 'c1', company_name: 'Oak Park Field', field_name: 'Oak Park Field', osm_id: 'way/1' };
    freshServers(TURF_KEYS({ [K.companies]: [company], [K.fields]: [field], [K.lucius]: [{ id: 'L1', osmType: 'way', osmId: '1', name: 'Oak Park Field', sport: 'soccer', status: 'Converted', lat: 40.5, lng: -75.5 }] }));
    const B = makeTab({ name: 'B' });
    B.failReads = true;
    B.hooks.push(req => (req.method === 'GET' && B.failReads && /crm_(companies|fields)/.test(req.url) ? { status: 500, body: {} } : null));
    await B.loadAll();
    await B.run('_luciusLoadCache()'); await settle();
    const one = B.run(`_luciusAddToCrm('L1')`);
    B.run('_luciusAddAllToCrm()');
    await advance(SEC);
    ok('Lucius while the CRM\'s companies and fields have not loaded: "+ CRM" and "+ All to CRM" add nothing and say why', one === null && B.posts(K.companies).length === 0 && B.posts(K.fields).length === 0
      && B.run('crmCompanies.length + crmFields.length') === 0 && /^The CRM has not loaded from the server yet, so nothing was added\./.test(B.lucStatus || ''), [B.lucStatus, B.lines()]);
    B.failReads = false;
    await B.load(K.companies); await B.load(K.fields); await advance(SEC); await advance(SEC);
    ok('  once they load, the field is in the CRM once', servers[K.companies].value.length === 1 && servers[K.fields].value.length === 1,
      [servers[K.companies].value.map(c => c.id), servers[K.fields].value.map(f => f.id)]);
    B.run('_luciusAddAllToCrm()');
    await advance(SEC);
    ok('  "+ All to CRM" then finds it there and adds nothing', B.lucStatus === 'Every field shown is already in the CRM.' && servers[K.companies].value.length === 1, B.lucStatus);
  }

  section('Imports in requests of their own, whatever their size or what was typed just before (T-F2)');
  {
    // 2,500 contacts: parts of 1,000, 1,000 and 500; the edit made meanwhile alone.
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak')] }));
    const A = makeTab({ name: 'A' });
    await A.loadAll();
    let release; const gate = new Promise(r => { release = r; });
    A.hooks.push(req => (req.method === 'POST' && !A.held ? (A.held = true, { hold: gate }) : null));
    A.ctx.__rows = Array.from({ length: 2500 }, (_, i) => P(`imp${i}`, `Contact ${i}`, { title: 'Coach' }));
    A.run('_crmUploadPending = __rows; _crmCommitUpload("people")');
    await settle();
    A.run(`crmPeople.find(p => p.id === 'p1').title = 'Principal'; saveCrmPeople();`);
    await advance(SEC);
    release(); await settle(); await advance(SEC); await advance(SEC);
    const sizes = A.posts(K.people).map(p => p.body.ops.length);
    const editReq = A.posts(K.people).filter(p => p.body.ops.some(o => o.op === 'set'));
    ok('a CSV Append of 2,500 contacts: requests of 1,000, 1,000 and 500, and the edit made meanwhile alone', sizes.join() === '1000,1000,500,1'
      && editReq.length === 1 && editReq[0].body.ops.length === 1 && servers[K.people].value.length === 2501, sizes);
    // 1,500 schools: the edit made meanwhile alone.
    freshServers(TURF_KEYS({ [K.companies]: [{ id: 'c1', company_name: 'Elm Builders', contact_type: 'Contractor' }] }));
    const B = makeTab({ name: 'B' });
    await B.loadAll();
    let releaseB; const gateB = new Promise(r => { releaseB = r; });
    B.hooks.push(req => (req.method === 'POST' && !B.held ? (B.held = true, { hold: gateB }) : null));
    B.ctx.__rows = Array.from({ length: 1500 }, (_, i) => ({ id: `s${i}`, company_name: `Springfield School ${i}`, contact_type: 'School', nces_id: `NC${i}`, state: 'PA', city: `Town ${i}`, notes: '' }));
    B.run('_crmUploadPending = __rows; _crmCommitUpload("schools")');
    await settle(); await advance(SEC);
    B.run(`crmCompanies.find(c => c.id === 'c1').phone = '555-0199'; saveCrmCompanies();`);
    await advance(SEC);
    releaseB(); await settle(); await advance(SEC); await advance(SEC);
    const bEdit = B.posts(K.companies).filter(p => p.body.ops.some(o => o.op === 'set'));
    ok('a 1,500-school import: the edit made meanwhile in a request of its own', bEdit.length === 1 && bEdit[0].body.ops.length === 1 && servers[K.companies].value.length === 1501
      && B.posts(K.companies).every(p => p.body.ops.length <= 1000), B.posts(K.companies).map(p => p.body.ops.length));
    // An edit typed just before a CSV Append (inside its moment's wait).
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak')] }));
    const C = makeTab({ name: 'C' });
    await C.loadAll();
    C.run(`crmPeople[0].title = 'Coach'; saveCrmPeople();`);
    await advance(100);
    C.ctx.__rows = Array.from({ length: 10 }, (_, i) => P(`imp${i}`, `Contact ${i}`));
    C.run('_crmUploadPending = __rows; _crmCommitUpload("people")');
    await advance(2 * SEC);
    const cEdit = C.posts(K.people).filter(p => p.body.ops.some(o => o.op === 'set'));
    ok('an edit typed just before a CSV Append goes in a request of its own, ahead of the import', cEdit.length === 1 && cEdit[0].body.ops.length === 1
      && C.posts(K.people)[0] === cEdit[0] && servers[K.people].value.length === 11, C.posts(K.people).map(p => p.body.ops.map(o => o.op).join('+')));
  }

  section('Replace all and what is typed around it (T-F3, T-F4)');
  {
    const rows = JSON.stringify([P('n1', 'Nia Ray')]);
    // An edit while the PUT is out: held until it is answered, then sent on what it wrote.
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak'), P('p2', 'Lee Ash')] }));
    const A = makeTab({ name: 'A' });
    await A.loadAll();
    let releasePut; const gatePut = new Promise(r => { releasePut = r; });
    A.hooks.push(req => (req.method === 'PUT' && !A.putHeld ? (A.putHeld = true, { hold: gatePut }) : null));
    A.importMode = 'replace';
    A.run(`_crmUploadPending = ${rows}; _crmCommitUpload('people')`);
    await settle(); await advance(10);
    A.run(`crmPeople.push(${JSON.stringify(P('e1', 'Eve Elm'))}); saveCrmPeople();`);
    await advance(2 * SEC);
    ok('a contact added while the Replace all is out: nothing sent until it is answered', A.puts(K.people).length === 1 && A.posts(K.people).length === 0, A.log.slice(-3).map(r => `${r.method} ${r.url}`));
    // A second Replace all while the first is out: refused, said once.
    A.run(`_crmUploadPending = ${JSON.stringify([P('n9', 'Ned Oak')])}; _crmCommitUpload('people')`);
    await settle(); await advance(10);
    ok('a second Replace all while one is out: not sent, "still being saved, so this one was not"', A.puts(K.people).length === 1
      && A.lines().some(l => /^list:fct_crm_people:replace:\d+: A Replace all of the CRM People list is still being saved, so this one was not: try again once it is\.$/.test(l)), A.lines());
    releasePut(); await settle(); await advance(2 * SEC); await advance(2 * SEC);
    ok('  answered: the file\'s contact and the one added meanwhile are stored, one PUT in all', servers[K.people].value.map(p => p.id).sort().join() === 'e1,n1' && A.puts(K.people).length === 1,
      servers[K.people].value.map(p => p.id));
    // An edit typed within the moment before the PUT's answer.
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak'), P('p2', 'Lee Ash')] }));
    const B = makeTab({ name: 'B' });
    await B.loadAll();
    let releaseB; const gateB = new Promise(r => { releaseB = r; });
    B.hooks.push(req => (req.method === 'PUT' && !B.putHeld ? (B.putHeld = true, { hold: gateB }) : null));
    B.importMode = 'replace';
    B.run(`_crmUploadPending = ${rows}; _crmCommitUpload('people')`);
    await settle(); await advance(10);
    B.run(`crmPeople.push(${JSON.stringify(P('e1', 'Eve Elm'))}); saveCrmPeople();`);
    await advance(100);
    releaseB(); await settle(); await advance(2 * SEC); await advance(2 * SEC);
    ok('a contact added in the moment before the Replace all is answered: stored beside the file\'s', servers[K.people].value.map(p => p.id).sort().join() === 'e1,n1', servers[K.people].value.map(p => p.id));
    // Conflict twice running (a colleague writes before each PUT): not saved, and said.
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak')] }));
    const C = makeTab({ name: 'C' });
    await C.loadAll();
    let n = 0;
    servers[K.people].putAnswer = () => { if (n++ < 2) servers[K.people].colleague([{ op: 'add', list: '', entry: P('x' + n, 'Xi ' + n) }]); return null; };
    C.importMode = 'replace';
    C.run(`_crmUploadPending = ${rows}; _crmCommitUpload('people')`);
    await advance(SEC);
    ok('Conflict twice running: two PUTs, then not saved and said, the colleagues\' contacts kept', C.puts(K.people).length === 2 && servers[K.people].value.map(p => p.id).sort().join() === 'p1,x1,x2'
      && C.lines().some(l => /Your Replace all of the CRM People list was not saved:/.test(l)), [C.puts(K.people).length, C.lines()]);
    // The PUT's answer lost twice, the list unchanged each time: not sent a third time.
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak')] }));
    const D = makeTab({ name: 'D' });
    await D.loadAll();
    D.hooks.push(req => (req.method === 'PUT' && (D.thrown = (D.thrown || 0) + 1) <= 5 ? { throw: true } : null));
    D.importMode = 'replace';
    D.run(`_crmUploadPending = ${rows}; _crmCommitUpload('people')`);
    await advance(SEC); await advance(MIN); await D.retry(); await advance(MIN);
    ok('the PUT\'s answer lost twice, the list unchanged: sent twice, then "not saved: the connection failed"', D.puts(K.people).length === 2 && servers[K.people].value.map(p => p.id).join() === 'p1'
      && D.lines().some(l => /Your Replace all of the CRM People list was not saved: the connection failed\. Try again\.$/.test(l)), [D.puts(K.people).length, D.lines()]);
    // Signed out when the fresh read is made: said as an expired session.
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak')] }));
    const E = makeTab({ name: 'E' });
    await E.loadAll();
    E.hooks.push(req => (req.method === 'GET' && E.expired ? { status: 401, body: { error: 'Unauthorized' } } : null));
    E.expired = true;
    E.importMode = 'replace';
    E.run(`_crmUploadPending = ${rows}; _crmCommitUpload('people')`);
    await advance(SEC);
    ok('a 401 on the fresh read: "Your session has expired, so your Replace all … was not saved", no PUT', E.puts().length === 0
      && E.lines().some(l => /Your session has expired, so your Replace all of the CRM People list was not saved\. Sign in again, then make the change again\.$/.test(l)), E.lines());
  }

  section('A change\'s moment: its stamp and a hidden tab (T-F5)');
  {
    // The stamp is the first save's: a colleague's change of the same box made after it stands.
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak')] }));
    const A = makeTab({ name: 'A' });
    await A.loadAll();
    A.run(`crmPeople[0].title = 'Coach'; saveCrmPeople();`);
    await advance(300);
    servers[K.people].colleague([{ op: 'set', list: '', match: 'p1', fields: { title: 'Principal' }, expect: { title: '' } }]);
    await advance(200);
    A.run(`crmPeople[0].work_phone = '555-0101'; saveCrmPeople();`);
    await advance(2 * SEC);
    const v = byId(servers[K.people].value, 'p1');
    ok('a title typed, a colleague\'s title saved 0.3 s later, another box typed here: the colleague\'s later title stands, the phone is stored',
      v.title === 'Principal' && v.work_phone === '555-0101' && A.lines().some(l => /title/i.test(l) && /meanwhile/.test(l)), [v, A.lines()]);
    // A box typed in again while its first change waits behind a request
    // out: one change, with the stamp of its first save. A colleague's
    // change of that box saved in between is later, and stands.
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak'), P('p2', 'Lee Ash')] }));
    const C = makeTab({ name: 'C' });
    await C.loadAll();
    let releaseC; const gateC = new Promise(r => { releaseC = r; });
    C.hooks.push(req => (req.method === 'POST' && !C.held ? (C.held = true, { hold: gateC }) : null));
    C.run(`crmPeople[1].work_phone = '555-0102'; saveCrmPeople();`);
    await advance(SEC);
    C.run(`crmPeople[0].title = 'Coach'; saveCrmPeople();`);
    await advance(SEC);
    servers[K.people].colleague([{ op: 'set', list: '', match: 'p1', fields: { title: 'Principal' }, expect: { title: '' } }]);
    await advance(SEC);
    C.run(`crmPeople[0].title = 'Head Coach'; saveCrmPeople();`);
    await advance(SEC);
    releaseC(); await settle(); await advance(SEC); await advance(SEC); await advance(SEC);
    const cv = byId(servers[K.people].value, 'p1');
    const cSets = C.posts(K.people).flatMap(p => p.body.ops).filter(o => o.op === 'set' && o.match === 'p1');
    ok('a box typed in twice while a request is out: sent as one change stamped at its first save, so the colleague\'s title saved in between stands',
      cv.title === 'Principal' && cSets.length === 1 && cSets[0].fields.title === 'Head Coach' && byId(servers[K.people].value, 'p2').work_phone === '555-0102',
      [cv, cSets, C.lines()]);
    // Typed back to what it was while that change waits: nothing to send.
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak'), P('p2', 'Lee Ash')] }));
    const D = makeTab({ name: 'D' });
    await D.loadAll();
    let releaseD; const gateD = new Promise(r => { releaseD = r; });
    D.hooks.push(req => (req.method === 'POST' && !D.held ? (D.held = true, { hold: gateD }) : null));
    D.run(`crmPeople[1].work_phone = '555-0102'; saveCrmPeople();`);
    await advance(SEC);
    D.run(`crmPeople[0].title = 'Coach'; saveCrmPeople();`);
    await advance(SEC);
    D.run(`crmPeople[0].title = ''; saveCrmPeople();`);
    await advance(SEC);
    releaseD(); await settle(); await advance(SEC); await advance(SEC);
    const dSets = D.posts(K.people).flatMap(p => p.body.ops).filter(o => o.match === 'p1');
    ok('  a box typed back to what it was while its change waits: nothing of it is sent, nothing left to save',
      dSets.length === 0 && byId(servers[K.people].value, 'p1').title === '' && D.unsaved().length === 0, [dSets, D.unsaved()]);
    // The tab hidden within the moment's wait: sent at once, to outlive the page.
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak')] }));
    const B = makeTab({ name: 'B' });
    await B.loadAll();
    B.run(`crmPeople[0].title = 'Coach'; saveCrmPeople();`);
    await advance(100);
    B.visibility = 'hidden';
    await B.fire('visibilitychange');
    const posts = B.posts(K.people);
    ok('an edit, then the tab hidden before its moment passed: sent at once, with keepalive', posts.length === 1 && posts[0].keepalive && posts[0].body.ops.length === 1 && posts[0].body.ops[0].op === 'set',
      posts.map(p => [p.keepalive, p.body.ops.map(o => o.op)]));
  }

  section('What a read brings is taken whole (T-F6): touches, a field cleared, Lucius opened again, Paving\'s poll, a scan');
  {
    // A colleague's touch: the last-touch index follows.
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak')], [K.touches]: [] }));
    const A = makeTab({ name: 'A' });
    await A.loadAll();
    servers[K.touches].colleague([{ op: 'add', list: '', entry: { id: 't1', person_id: 'p1', at: new Date(world.t).toISOString(), channel: 'Call', note: 'x' } }]);
    await A.load(K.touches);
    ok('a colleague\'s touch read: the contact\'s last touch is it', A.run(`_crmTouchLatest.person.get('p1') && _crmTouchLatest.person.get('p1').id`) === 't1');
    // A field a colleague cleared (no longer on the stored record): gone from the page's record too.
    freshServers(TURF_KEYS({ [K.people]: [P('p1', 'Pat Oak', { linkedin: 'x' })] }));
    const B = makeTab({ name: 'B' });
    await B.loadAll();
    const rec = B.run('crmPeople[0]');
    delete servers[K.people].value[0].linkedin; servers[K.people].version++;
    await B.load(K.people);
    ok('a field cleared by a colleague: gone from the page\'s record, the record the same object', B.run(`'linkedin' in crmPeople[0]`) === false && B.run('crmPeople[0]') === rec);
    // Lucius opened while its fields' read fails, then opened again: read again.
    freshServers({ [K.lucius]: [{ id: 'osm/way/1', name: 'F1', lat: 40.5, lng: -75.5 }], [K.spots]: [] });
    const C = makeTab({ name: 'C' });
    C.run('async ' + requireFn(SRC.tracker, 'initLuciusTab') + '\nasync ' + requireFn(SRC.tracker, '_luciusLoadLocations')
      + '\nasync function _luciusLoadConfig() {} function _luciusPopulateInputs() {} function _luciusRenderLocationDropdown() {} function _luciusSetView() {} _luciusInitDone = false;');
    C.fail = true;
    C.hooks.push(req => (req.method === 'GET' && C.fail ? { status: 500, body: {} } : null));
    await C.run('initLuciusTab()'); await settle();
    C.fail = false;
    await C.run('initLuciusTab()'); await settle();
    ok('Lucius opened while its fields could not be read, then opened again: read again and shown', C.run('_luciusAllFields.length') === 1, [C.run('_luciusAllFields.length'), C.lucStatus]);
    // Paving: the poll waits while a box of the CRM is in use.
    const PK = { people: 'fct_paving_crm_people', companies: 'fct_paving_crm_companies', opps: 'fct_paving_crm_opportunities' };
    freshServers({ [PK.people]: [P('p1', 'Pat Oak')], [PK.companies]: [], [PK.opps]: [] });
    const D = makeTab({ name: 'PD', page: 'paving' });
    await D.loadAll();
    servers[PK.people].colleague([{ op: 'set', list: '', match: 'p1', fields: { title: 'Coach' }, expect: { title: '' } }]);
    D.active = D.box(true);
    const gets = D.gets(PK.people).length;
    await D.run('_pollCrm()'); await settle();
    ok('Paving: a box of the CRM in use, the poll does not read the CRM under it', D.gets(PK.people).length === gets && D.run('crmPeople[0].title') === '');
    D.active = null;
    await D.fire('focusout'); await advance(10);
    ok('  read once the box is left', D.gets(PK.people).length === gets + 1 && D.run('crmPeople[0].title') === 'Coach');
    // A scan planned on the fields as they are after its query: a field a colleague removed meanwhile, not found again, stays removed.
    const fld = (id, more) => Object.assign({ id, name: `Field ${id}`, lat: 40.5, lng: -75.5, surface: 'artificial_turf', status: 'Uncontacted', lastSeen: '2026-01-01T00:00:00.000Z', firstSeen: '2026-01-01T00:00:00.000Z' }, more || {});
    freshServers({ [K.lucius]: [fld('osm/way/1'), fld('osm/way/2'), fld('osm/way/3')], [K.spots]: [] });
    const E = makeTab({ name: 'E' });
    let releaseQ; const gateQ = new Promise(r => { releaseQ = r; });
    E.hooks.push(req => (/^https:\/\/overpass/.test(req.url) && !E.qHeld ? (E.qHeld = true, { hold: gateQ }) : null));
    E.overpass = [1, 3].map(n => ({ type: 'way', id: n, center: { lat: 40.5 + n / 1000, lon: -75.5 }, tags: { name: `Field osm/way/${n}`, surface: 'artificial_turf', leisure: 'pitch' } }));
    const scan = E.run('runLucius()');
    await settle();
    servers[K.lucius].colleague([{ op: 'remove', list: '', match: 'osm/way/2', expect: byId(servers[K.lucius].value, 'osm/way/2') }]);
    await E.load(K.lucius);
    releaseQ(); await scan; await settle(); await advance(SEC); await advance(SEC);
    ok('a scan whose query was out while a colleague removed a field (not found again): the field stays removed',
      !byId(servers[K.lucius].value, 'osm/way/2') && servers[K.lucius].value.length === 2, servers[K.lucius].value.map(f => f.id));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
