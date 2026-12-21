#!/usr/bin/env node
'use strict';
/**
 * The pages' list block (tracker.html, paving.html, kiewit-pinetree.html;
 * kiewit-mansio.html is built from Kiewit's), run for real.
 *
 * Run: node scripts/test-list-block.js
 *
 * A list (the employees, machines, suppliers, cost codes, pick lists) is
 * changed one entry at a time from build 6: each change is an operation on
 * the list as stored (POST /api/data/<key>, api/lib/list-entries.js). Before,
 * every change saved the page's whole copy of the lists over the stored one:
 * a colleague's supplier added a minute before was gone, a machine Mathis
 * removed came back, a change typed while a save was out was dropped by the
 * next poll, and the remove button removed the neighbour of the entry pressed
 * once a poll had moved it.
 *
 * Over tracker.html's own block (lifted between its markers, with the job
 * block's clocks, rule 8 and words it uses) and a stub server that runs the
 * server's own rules (scripts/lib/list-stub.js: readRequest, applyOps,
 * answerResults, removeRule, receipts, tombstones), each tab a sandbox of its
 * own with clocks the test sets, checked here:
 *
 *   - two tabs' changes to different entries both land; the same field is
 *     weighed by rule 8 by elapsed times (PR 4's example, the page's clock
 *     five minutes fast and slow, set two minutes forward and back between
 *     the change and the answer, a negative age); a remove against a newer
 *     change, a rename followed through its tombstone;
 *   - an answer lost is sent again under the same id and answered from the
 *     receipt (replayed), weighed by the replay's age; after four tries the
 *     key is parked with its line and tried again by the retry timer, the
 *     tab hidden or not, never while the session is over; after a day
 *     unanswered it is settled by a read, part by part;
 *   - a refused request is refused once, its operations off the queue, the
 *     ones waiting behind it sent; a lost then refused one says "may have
 *     been saved" and reads the key; a 401 marks the key signed out, named
 *     in the sign-in note; a 413 splits; the remove rule drops only removes;
 *   - a change made before the first answered read waits with its line, and
 *     is sent once the read is answered; a poll read keeps every change
 *     still to save; a read sent before a change landed is dropped;
 *   - a rate's set waits 600 ms after the typing and joins a set still
 *     waiting (keeping its first stamp); the idle promise waits for it;
 *   - the leave prompt's names, the sign-in note's, the composite's
 *     follow-up, Recount, exists with blank-filling, a duplicated tab's own
 *     id, nothing written to the browser's storage;
 *   - the page's applier against the server's applyOps, operation by
 *     operation, on what both apply alike;
 *   - found in review: an entry stored with no name is changed, named (an
 *     add and a remove in one request) and removed, and the server takes ""
 *     for a set and a remove, never a rename (G2-V2); a rename that does
 *     not land (a colleague's later rename, a name listed meanwhile with the
 *     merge declined, a read between, a set in its own request) sends what
 *     was typed since to the entry, never to the name (G2-V5); a change is
 *     drawn after its event and never under the cursor, and a box that is
 *     not the lists' holds no read back (G2-V1, G2-V6); a name typed in a box
 *     not left yet is counted by the leave prompt and made when the page is
 *     hidden or left (G2-V3);
 *   - the block is word for word the same on the three pages and Mansio.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { sliceSource, requireFn } = require('./lib/fn-source');
const { listServer } = require('./lib/list-stub');
const LE = require('../api/lib/list-entries');

const ROOT = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const SRC = read('tracker.html');

let passed = 0, failed = 0;
function ok(label, cond, detail) {
  let good = false, why;
  try { good = Boolean(typeof cond === 'function' ? cond() : cond); } catch (e) { why = 'threw: ' + e.message; }
  if (good) { passed++; console.log('  ✓ ' + label); return; }
  failed++;
  if (why === undefined && detail !== undefined) { try { why = typeof detail === 'function' ? detail() : (typeof detail === 'string' ? detail : JSON.stringify(detail)); } catch (e) { why = String(e); } }
  console.error('  ✗ ' + label + (why ? '  — ' + String(why).slice(0, 600) : ''));
}
const section = t => console.log(`\n══ ${t}`);
const clone = v => JSON.parse(JSON.stringify(v));
const J = v => JSON.stringify(v);

let BLOCK = null;
try { BLOCK = sliceSource(SRC, '/* ══ LIST SAVES: begin', '/* ══ LIST SAVES: end', 'the list block'); } catch (e) { BLOCK = null; }
ok('tracker.html has the list block (between its markers)', BLOCK !== null);
if (!BLOCK) { console.log(`\n${passed} passed, ${failed} failed`); process.exit(1); }
const JOB_FNS = ['_jobNow', '_jobElapsed', '_jobNewer', '_jobShown', '_jobJoinNames', '_keepaliveTake'].map(n => requireFn(SRC, n)).join('\n')
  + '\nasync ' + requireFn(SRC, 'apiGetChecked');

// ── The world: true time, a server, tabs ────────────────────────────────
const world = { t: 1_800_000_000_000, timers: [] };
const LISTS = 'fct_lists';
let server = null;
function freshServer(init) { server = listServer(LISTS, init, { now: () => world.t }); return server; }

const settle = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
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
  const tab = {
    name: opts.name || `tab${++tabNo}`, skew: opts.skew || 0, monoOff: 1000 + Math.floor(Math.random() * 1000), wallJump: 0,
    notices: new Map(), log: [], hooks: [], copies: 0, redraws: 0, renamed: [], merge: false, listeners: {},
    session: { over: false }, active: null, visibility: 'visible', storageWrites: 0, signoutNoteLeft: null,
  };
  const wall = () => world.t + tab.skew + tab.wallJump;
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
    if (r.later) await r.later;
    return resp(r.status, r.body);
  }
  function route(req) {
    if (req.method === 'POST' && /\/api\/data\/fct_lists$/.test(req.url)) return server.post(req.body);
    if (req.method === 'GET' && /\/api\/data\/fct_lists\?versions=1$/.test(req.url)) return { status: 200, body: server.read() };
    return { status: 404, body: { error: 'Not found' } };
  }
  const timers = {
    setTimeout: (fn, ms) => { const x = { at: world.t + (Number(ms) || 0), fn }; world.timers.push(x); return x; },
    clearTimeout: x => { if (x) x.dead = true; },
    setInterval: (fn, ms) => { const x = { at: world.t + ms, fn, every: ms }; world.timers.push(x); return x; },
  };
  const noStorage = { getItem() { tab.storageWrites++; return null; }, setItem() { tab.storageWrites++; }, removeItem() { tab.storageWrites++; } };
  const doc = {
    get activeElement() { return tab.active; },
    get visibilityState() { return tab.visibility; },
    addEventListener(type, fn) { (tab.listeners[type] = tab.listeners[type] || []).push(fn); },
  };
  const ctx = vm.createContext({
    console, JSON, Math, Object, Array, String, Number, Boolean, Promise, Set, Map, Error, TypeError, RegExp, Symbol, Infinity, NaN, isFinite, parseFloat, parseInt,
    TextEncoder, Uint8Array, Date: FakeDate, performance: { now: mono },
    crypto: require('crypto').webcrypto,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, setInterval: timers.setInterval,
    document: doc, window: { addEventListener(type, fn) { (tab.listeners['w:' + type] = tab.listeners['w:' + type] || []).push(fn); } },
    localStorage: noStorage, sessionStorage: noStorage,
    fetch: fetchStub, API_BASE: '/api', fctToken: 'tok', FCT_PAGE_REV: '7',
    logout() { tab.loggedOut = true; }, _showPageOutOfDate() {},
    _fctSessionOver: () => tab.session.over,
    _jobNotice(key, text, o) { tab.notices.set(key, { text, until: (o && o.until) || '' }); },
    _jobNoticeClear(key) { tab.notices.delete(key); },
    _jobRetryers: [], _jobUnsavedCheckers: [], _jobSignedOutNamers: [],
    _jobSignoutNote: Object.assign(() => {}, { left: null }),
  });
  vm.runInContext(JOB_FNS + '\n' + BLOCK + `
    _listRegister('fct_lists', {
      title: 'the lists',
      take(copy) { __tab.copy = copy; __tab.copies++; },
      redraw() { __tab.redraws++; },
      renamed(op, r) { __tab.renamed.push({ op: JSON.parse(JSON.stringify(op)), r }); },
      askMerge(op, from, to) { __tab.asked = [from, to]; return __tab.merge; },
    });`, Object.assign(ctx, { __tab: tab }));
  tab.ctx = ctx;
  tab.run = code => vm.runInContext(code, ctx);
  tab.q = () => tab.run(`_listQueue('fct_lists')`);
  tab.base = () => tab.run(`_listBase['fct_lists']`);
  tab.shadow = () => clone(tab.run(`_listShadow('fct_lists')`));
  tab.load = async () => { const got = tab.run(`_listRead('fct_lists')`); await settle(); return got; };
  tab.do = op => { tab.ctx.__op = op; const r = tab.run(`_listDo('fct_lists', __op)`); return r; };
  tab.set = (list, match, field, value, now) => { Object.assign(tab.ctx, { __a: [list, match, field, value, now] }); return tab.run(`_listSet('fct_lists', ...__a)`); };
  tab.retry = async () => { tab.run(`_jobRetryers.forEach(f => f())`); await settle(); };
  tab.unsaved = () => clone(tab.run(`_jobUnsavedCheckers.flatMap(f => f())`));
  tab.signedOutNames = () => clone(tab.run(`_jobSignedOutNamers.flatMap(f => f())`));
  tab.posts = () => tab.log.filter(r => r.method === 'POST');
  tab.line = re => [...tab.notices.entries()].find(([k, v]) => re.test(k) || re.test(v.text));
  tab.lines = () => [...tab.notices.entries()].map(([k, v]) => `${k}: ${v.text}`);
  tab.fire = async (type) => { (tab.listeners[type] || []).forEach(f => f()); await settle(); };
  return tab;
}
const SUP = (name, more) => Object.assign({ name, state: '', address: '', phone: '', website: '' }, more || {});
const supOf = (v, name) => (v && v.suppliers || []).find(s => (typeof s === 'string' ? s : s.name).toLowerCase() === name.toLowerCase());
const empOf = (v, name) => (v && v.employees || []).find(s => (typeof s === 'string' ? s : s.name).toLowerCase() === name.toLowerCase());
const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN;

(async () => {
  // ── The block on every page ──
  section('The block on every job page, word for word');
  for (const f of ['paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html']) {
    let theirs = null;
    try { theirs = sliceSource(read(f), '/* ══ LIST SAVES: begin', '/* ══ LIST SAVES: end', f); } catch { theirs = null; }
    ok(`${f}: the list block word for word as tracker.html's`, theirs === BLOCK, theirs === null ? 'no block' : 'differs');
    ok(`${f}: its own key outside it, registered after it`, /\n\s*_listRegister\(LISTS_KEY, \{/.test(read(f).slice(read(f).indexOf('/* ══ LIST SAVES: end'))));
  }
  ok('no key and no "kiewit" in the block\'s code (each page registers its own key; Mansio is built from it unchanged)',
    !/['"`]fct_/.test(BLOCK) && !/kiewit/i.test(BLOCK.replace(/tracker\.html, paving\.html and\s+kiewit-pinetree\.html \(kiewit-mansio\.html is built from Kiewit's\)/, '')));
  ok('no journal, no Web Lock, no clock offset, nothing kept in the browser',
    !/localStorage|sessionStorage|navigator\.locks|indexedDB|clockOffset|_jobOffset/.test(BLOCK));
  ok('messages go through the job saves\' message list, never the single save banner', /_jobNotice\(/.test(BLOCK) && !/_showSaveError/.test(BLOCK));
  ok('the retry timer, the leave prompt and the sign-in note are the job block\'s (hooks), not a second copy',
    /_jobRetryers\.push\(_listRetryTick\)/.test(BLOCK) && /_jobUnsavedCheckers\.push\(_listUnsavedNames\)/.test(BLOCK)
    && /_jobSignedOutNamers\.push\(/.test(BLOCK) && !/addEventListener\('beforeunload'/.test(BLOCK) && !/setInterval\(/.test(BLOCK));
  {
    const jb = sliceSource(SRC, '/* ══ JOB SAVES: begin', '/* ══ JOB SAVES: end', 'job block');
    ok('the job block names what the list block holds signed out in the sign-in note (R21)',
      /const _jobSignedOutNamers = \[\];/.test(jb) && /_jobSignedOutNamers\.forEach\(fn => \{ try \{ \(fn\(\) \|\| \[\]\)\.forEach\(n => names\.push\(n\)\)/.test(requireFn(jb, '_jobSignoutNote')));
  }

  // ── The page's applier, against the server's ──
  section('The page\'s applier against the server\'s applyOps');
  {
    const tab = makeTab();
    const KEY = 'fct_lists';
    const start = {
      employees: ['Ann Bell', { name: 'Cy Dee', prevailing_rate: 40, non_prevailing_rate: 30, job_class: 'Op' }],
      equipment: [{ name: 'Loader 1', unit_cost: 50 }],
      suppliers: [SUP('Acme Supply', { phone: '555-0100' }), 'Bolt Bros'],
      cost_codes: ['100', { value: '200', description: 'Base' }],
      field_types: ['Soccer', 'Baseball'], job_classes: ['Op'], infill_types: [],
    };
    const cases = [
      [{ op: 'add', list: 'employees', entry: { name: ' Eve Fox ', prevailing_rate: '45', job_class: 'Op' } }],
      [{ op: 'add', list: 'suppliers', entry: { name: 'Zed Co', state: 'pa' } }],
      [{ op: 'add', list: 'field_types', entry: '  Lacrosse ' }],
      [{ op: 'add', list: 'cost_codes', entry: { value: ' 300 ', description: 'Top' } }],
      [{ op: 'set', list: 'employees', match: 'ann bell', fields: { prevailing_rate: 41 }, expect: {} }],
      [{ op: 'set', list: 'suppliers', match: 'BOLT  BROS', fields: { state: 'oh', phone: '555-0199' }, expect: {} }],
      [{ op: 'set', list: 'cost_codes', match: '100', fields: { description: 'Sub' }, expect: { description: '' } }],
      [{ op: 'rename', list: 'suppliers', match: 'acme supply', to: 'Acme Supply Co' }],
      [{ op: 'rename', list: 'suppliers', match: 'acme supply', to: 'ACME supply' }],
      [{ op: 'rename', list: 'suppliers', match: 'acme supply', to: 'Bolt Bros', merge: true }],
      [{ op: 'rename', list: 'field_types', match: 'soccer', to: 'Futbol' }],
      [{ op: 'rename', list: 'cost_codes', match: '200', to: '201' }],
      [{ op: 'remove', list: 'equipment', match: 'loader 1', expect: { name: 'Loader 1', unit_cost: 50 } }],
      [{ op: 'remove', list: 'suppliers', match: 'bolt bros' }],
      [{ op: 'seed', lists: { crm_sources: ['Referral', 'Web'], crm_loss_reasons: ['Price'] } }],
      [{ op: 'add', list: 'suppliers', entry: { name: 'New One' } }, { op: 'set', list: 'suppliers', match: 'new one', fields: { phone: '1' }, expect: {} },
        { op: 'rename', list: 'suppliers', match: 'new one', to: 'Newer One' }, { op: 'remove', list: 'employees', match: 'cy dee' }],
    ];
    const canonList = (key, v) => {
      const shapes = LE.shapesFor(key);
      const out = {};
      for (const [l, shape] of shapes) out[l] = (Array.isArray(v && v[l]) ? v[l] : []).map(e => LE.canonEntry(LE.normEntry(shape, e)));
      out._seeded = Boolean(v && v[LE.CRM_SEEDED_MARK]);
      return JSON.stringify(out);
    };
    for (const ops of cases) {
      const srv = LE.applyOps(clone(start), clone(ops), { key: KEY, below3: false, tombstones: new Map(), atomic: false });
      tab.ctx.__s = clone(start); tab.ctx.__o = clone(ops);
      const mine = clone(tab.run('_listApply(__s, __o)'));
      ok(`${ops.map(o => `${o.op} ${o.list || ''}`).join(', ')}: the page expects what the server stores`,
        canonList(KEY, mine) === canonList(KEY, srv.value || start), () => `page ${canonList(KEY, mine)}\nserver ${canonList(KEY, srv.value)}`);
    }
    // The fold and the keys, as the server's.
    for (const [list, a, b] of [['suppliers', ' Acme  SUPPLY ', 'acme supply'], ['cost_codes', ' 100 ', '100'], ['field_types', 'Soccer\tField', 'soccer field']]) {
      tab.ctx.__x = [list, a];
      ok(`${list}: "${a}" is keyed as the server keys it`, tab.run('_listFold(_LIST_SHAPES[__x[0]], __x[1])') === b
        && LE.foldKey(LE.shapesFor(KEY).get(list), a) === b);
    }
    for (const [x, y, same] of [['', null, true], [25, '25', true], ['25', '25.0', false], [0, '', false], [{ a: 1, b: '' }, { a: '1' }, true]]) {
      tab.ctx.__x = [x, y];
      ok(`same value ${JSON.stringify(x)} / ${JSON.stringify(y)}: ${same}, as the server's`, tab.run('_listSame(__x[0], __x[1])') === same && LE.sameValue(x, y) === same);
    }
  }

  // ── Loading, and a change before it ──
  section('A change before the first read (10.1 finding 5): kept, sent once the list loads');
  {
    freshServer({ employees: [{ name: 'Ann Bell', prevailing_rate: 40 }], suppliers: [] });
    const tab = makeTab();
    tab.hooks.push(req => (req.method === 'GET' && tab.failReads ? { status: 500, body: {} } : null));
    tab.failReads = true;
    await tab.load();
    tab.do({ op: 'add', list: 'employees', entry: { name: 'Bo Cole', prevailing_rate: 35, non_prevailing_rate: 0, job_class: '' } });
    await settle();
    ok('nothing is sent before an answered read', tab.posts().length === 0);
    const l = tab.line(/:unloaded$/);
    ok('  its line: "not saved yet: the list has not loaded … It is sent once the list loads", with until',
      l && /is not saved yet: the list has not loaded from the server\. It is sent once the list loads\./.test(l[1].text) && l[1].until === 'land'
      && !/Reload the page, then make it again/.test(l[1].text), tab.lines());
    ok('  the page shows the change', Boolean(empOf(tab.copy, 'Bo Cole')));
    ok('  the leave prompt counts it', tab.unsaved().length === 1 && /Employees/.test(tab.unsaved()[0]), tab.unsaved());
    const idle = tab.run(`_listIdle('fct_lists')`);
    let idleDone = false; idle.then(() => { idleDone = true; });
    await settle();
    ok('  the idle promise does not wait on a list that has not loaded (the refresh-rates POST is not held forever)', idleDone);
    tab.failReads = false;
    await tab.load();
    await settle();
    ok('the read answered: the add is sent, put on what was read, and lands', tab.posts().length === 1 && Boolean(empOf(server.value, 'Bo Cole')) && Boolean(empOf(server.value, 'Ann Bell')));
    ok('  and the line goes', !tab.line(/:unloaded$/), tab.lines());
    ok('  nothing left to save', tab.unsaved().length === 0);
  }

  // ── Two tabs ──
  section('Two current tabs, different entries (T4) and Mathis between read and write (T5)');
  {
    freshServer({ suppliers: [SUP('Yolo Rock', { phone: '555-0001' })], equipment: [{ name: 'Loader 1', unit_cost: 50 }, { name: 'Dozer 2', unit_cost: 80 }] });
    const A = makeTab({ name: 'A' }), B = makeTab({ name: 'B' });
    await A.load(); await B.load();
    A.do({ op: 'add', list: 'suppliers', entry: { name: 'X Supply' } });
    await settle();
    B.set('suppliers', 'yolo rock', 'phone', '555-0002', true);
    await settle();
    ok('tab A\'s new supplier and tab B\'s phone are both stored', Boolean(supOf(server.value, 'X Supply')) && supOf(server.value, 'Yolo Rock').phone === '555-0002', server.value);
    ok('  no request of either carried a whole list', [...A.posts(), ...B.posts()].every(p => Array.isArray(p.body.ops) && !('value' in p.body)));
    // Mathis (through the endpoint) removes a machine after the page's read.
    server.colleague([{ op: 'remove', list: 'equipment', match: 'dozer 2' }]);
    A.set('equipment', 'loader 1', 'unit_cost', 55, true);
    await settle();
    ok('the page\'s next change lands, and the machine removed meanwhile stays removed',
      server.value.equipment.length === 1 && server.value.equipment[0].unit_cost === 55, server.value.equipment);
    await A.load();
    ok('  the next read shows it gone on the page too', A.copy.equipment.length === 1);
  }

  // ── Rule 8 ──
  section('The same field: rule 8 by elapsed times (T18, PR 4\'s example)');
  for (const [label, skew, jump] of [['the page\'s clock right', 0, 0], ['five minutes fast', 5 * MIN, 0], ['five minutes slow', -5 * MIN, 0]]) {
    freshServer({ employees: [{ name: 'Ann Bell', prevailing_rate: 40 }] });
    const tab = makeTab({ skew });
    await tab.load();
    let release; const gate = new Promise(r => { release = r; });
    tab.hooks.push(req => (req.method === 'POST' && !tab.passed ? (tab.passed = true, { hold: gate }) : null));
    await advance(10 * SEC);
    tab.set('employees', 'ann bell', 'prevailing_rate', 45, true);
    await settle();
    await advance(30 * SEC);
    server.colleague([{ op: 'set', list: 'employees', match: 'ann bell', fields: { prevailing_rate: 50 }, expect: { prevailing_rate: 40 } }]);
    await advance(5 * SEC);
    release(); await settle();
    ok(`${label}: the colleague's later value stands`, empOf(server.value, 'Ann Bell').prevailing_rate === 50, server.value.employees);
    const l = tab.line(/:notkept:/);
    ok('  the person is told, naming the list, the entry and the value', l && /prevailing rate of “Ann Bell” on the Employees list was changed by someone else meanwhile; your value “45” was not saved\./.test(l[1].text), tab.lines());
    ok('  the page shows the stored value', empOf(tab.copy, 'Ann Bell').prevailing_rate === 50);
    // A change made after the colleague's write goes again and is stored.
    await advance(20 * SEC);
    let release2; const gate2 = new Promise(r => { release2 = r; });
    tab.hooks.push(req => (req.method === 'POST' && !tab.passed2 ? (tab.passed2 = true, { hold: gate2 }) : null));
    server.colleague([{ op: 'set', list: 'employees', match: 'ann bell', fields: { prevailing_rate: 52 }, expect: { prevailing_rate: 50 } }]);
    await advance(5 * SEC);
    tab.set('employees', 'ann bell', 'prevailing_rate', 60, true);
    await settle();
    await advance(1 * SEC);
    release2(); await settle(); await settle();
    ok(`${label}: a rate set after the colleague's write (elapsed < age) is sent again and stored`, empOf(server.value, 'Ann Bell').prevailing_rate === 60, server.value.employees);
  }
  {
    // Clock corrections between the change and the answer.
    for (const [label, wallJump, want] of [['the wall clock set 2 minutes forward: the colleague\'s value stands (the safe side)', 2 * MIN, 50],
      ['set 2 minutes back with the monotonic clock steady: as a clock left alone (the colleague\'s later value stands)', -2 * MIN, 50]]) {
      freshServer({ employees: [{ name: 'Ann Bell', prevailing_rate: 40 }] });
      const tab = makeTab();
      await tab.load();
      let release; const gate = new Promise(r => { release = r; });
      tab.hooks.push(req => (req.method === 'POST' && !tab.passed ? (tab.passed = true, { hold: gate }) : null));
      await advance(10 * SEC);
      tab.set('employees', 'ann bell', 'prevailing_rate', 45, true);
      await settle();
      await advance(30 * SEC);
      server.colleague([{ op: 'set', list: 'employees', match: 'ann bell', fields: { prevailing_rate: 50 }, expect: { prevailing_rate: 40 } }]);
      await advance(5 * SEC);
      tab.wallJump = wallJump;
      release(); await settle();
      ok(label, empOf(server.value, 'Ann Bell').prevailing_rate === want, server.value.employees);
    }
    // A page value newer by less than the jump is listed as not saved too.
    freshServer({ employees: [{ name: 'Ann Bell', prevailing_rate: 40 }] });
    const tab = makeTab();
    await tab.load();
    let release; const gate = new Promise(r => { release = r; });
    tab.hooks.push(req => (req.method === 'POST' && !tab.passed ? (tab.passed = true, { hold: gate }) : null));
    server.colleague([{ op: 'set', list: 'employees', match: 'ann bell', fields: { prevailing_rate: 50 }, expect: { prevailing_rate: 40 } }]);
    await advance(30 * SEC);
    tab.set('employees', 'ann bell', 'prevailing_rate', 45, true);
    await settle();
    await advance(5 * SEC);
    tab.wallJump = 2 * MIN;
    release(); await settle();
    ok('a page value newer by less than a forward jump is listed as not saved (never an older value written)',
      empOf(server.value, 'Ann Bell').prevailing_rate === 50 && Boolean(tab.line(/:notkept:/)), server.value.employees);
    // A row stamped ahead: negative age keeps the stored value.
    freshServer({ employees: [{ name: 'Ann Bell', prevailing_rate: 40 }] });
    const t2 = makeTab();
    await t2.load();
    server.colleague([{ op: 'set', list: 'employees', match: 'ann bell', fields: { prevailing_rate: 50 }, expect: { prevailing_rate: 40 } }]);
    server.written = world.t + 10 * MIN;
    await advance(SEC);
    t2.set('employees', 'ann bell', 'prevailing_rate', 45, true);
    await settle();
    ok('a negative age (a row stamped ahead) keeps the stored value', empOf(server.value, 'Ann Bell').prevailing_rate === 50 && Boolean(t2.line(/:notkept:/)));
  }

  section('Stamps per path (T28) and the set\'s wait');
  {
    freshServer({ suppliers: [SUP('Acme Supply', { phone: '555-0100', website: 'a.test' })] });
    const tab = makeTab();
    await tab.load();
    tab.set('suppliers', 'acme supply', 'phone', '555-01', false);
    await advance(300);
    tab.set('suppliers', 'acme supply', 'phone', '555-011', false);
    await advance(300);
    ok('a set waits 600 ms after the typing stops: nothing sent while typing', tab.posts().length === 0);
    const q = tab.q();
    ok('  the second burst joined the first set, keeping its stamp', q.waiting.length === 1 && q.waiting[0].fields.phone === '555-011');
    await advance(700);
    ok('  sent once, after the wait', tab.posts().length === 1 && supOf(server.value, 'Acme Supply').phone === '555-011');
    // A request parked since 09:00 (sent, its answer lost, then no
    // connection); a colleague changed the phone at 10:30; the person typed
    // it at 10:59, in a set waiting behind the parked request.
    world.t = Date.UTC(2026, 11, 21, 8, 0, 0);
    freshServer({ suppliers: [SUP('Acme Supply', { phone: '555-0100', website: 'a.test' })] });
    const t2 = makeTab();
    await t2.load();
    await advance(HOUR);   // 09:00
    t2.hooks.push(req => (req.method === 'POST' ? (t2.n = (t2.n || 0) + 1, t2.n === 1 ? { drop: true } : t2.down ? { throw: true } : null) : null));
    t2.down = true;
    t2.set('suppliers', 'acme supply', 'website', 'b.test', true);
    await settle();
    ok('an answer lost, then three failed sends: the key is parked', t2.q().parked === true && t2.posts().length === 4, t2.posts().length);
    await advance(90 * MIN);   // 10:30
    server.colleague([{ op: 'set', list: 'suppliers', match: 'acme supply', fields: { phone: '555-0300' }, expect: { phone: '555-0100' } }]);
    await advance(29 * MIN);   // 10:59
    t2.set('suppliers', 'acme supply', 'phone', '555-0400', true);
    await settle();
    const w = t2.q().waiting;
    ok('  the phone\'s set waits behind the parked request with its own stamp (10:59), not the request\'s (09:00)',
      w.length === 1 && w[0].since.phone && w[0].since.phone.wall - t2.q().out.first.wall >= 119 * MIN, w);
    await advance(MIN);   // 11:00
    t2.down = false;
    await t2.retry();
    await settle();
    ok('the phone typed after the colleague\'s change is stored (the person\'s value)',
      supOf(server.value, 'Acme Supply').phone === '555-0400' && supOf(server.value, 'Acme Supply').website === 'b.test', supOf(server.value, 'Acme Supply'));
    ok('  and no line says it was not saved', !t2.line(/:notkept:/), t2.lines());
  }

  section('Lost answers, parked keys and the retry timer (T11, T13, T17)');
  {
    freshServer({ suppliers: [SUP('Acme Supply')] });
    const tab = makeTab();
    await tab.load();
    let n = 0;
    tab.hooks.push(req => (req.method === 'POST' && n++ === 0 ? { drop: true } : null));
    tab.do({ op: 'add', list: 'suppliers', entry: { name: 'X Supply' } });
    await settle();
    const rids = tab.posts().map(p => p.body.rid);
    ok('an answer lost after the write: the same request is sent again under the same id', rids.length === 2 && rids[0] === rids[1]);
    ok('  answered from the receipt: stored once', server.value.suppliers.filter(s => s.name === 'X Supply').length === 1);
    // S-S1: added, answer lost, offline; a colleague deletes it; back online: stays deleted.
    freshServer({ suppliers: [SUP('Acme Supply')] });
    const t2 = makeTab();
    await t2.load();
    t2.hooks.push(req => (req.method === 'POST' ? (t2.n = (t2.n || 0) + 1, t2.n === 1 ? { drop: true } : t2.offline ? { throw: true } : null) : null));
    t2.offline = true;
    t2.do({ op: 'add', list: 'suppliers', entry: { name: 'Y Supply' } });
    await settle();
    ok('  (offline after the lost answer: parked)', t2.q().parked === true);
    server.colleague([{ op: 'remove', list: 'suppliers', match: 'y supply' }]);
    t2.offline = false;
    await t2.fire('w:online');
    await t2.retry();
    ok('the re-send after a colleague deleted it is answered replayed, and the supplier stays deleted (S-S1)',
      !supOf(server.value, 'Y Supply') && t2.q().out === null && !t2.q().parked, server.value.suppliers);
    // Busy four times: parked with its line; hidden tab; the retry timer lands it.
    freshServer({ suppliers: [SUP('Acme Supply')] });
    const t3 = makeTab();
    await t3.load();
    t3.busy = true;
    t3.hooks.push(req => (req.method === 'POST' && t3.busy ? { status: 503, body: { error: 'Busy', detail: 'busy' } } : null));
    t3.set('suppliers', 'acme supply', 'phone', '1', true);
    await settle();
    const parked = t3.line(/:parked$/);
    ok('four Busy answers park the key, with its line (until it lands)', t3.q().parked && parked && parked[1].until === 'land'
      && /is not saved yet: someone else kept saving the list, or the connection failed\. It is kept on this page and tried again every minute\./.test(parked[1].text), t3.lines());
    ok('  the leave prompt counts it', t3.unsaved().length === 1);
    const rid = t3.posts()[0].body.rid;
    t3.visibility = 'hidden';
    t3.session.over = true;
    await t3.retry();
    ok('  nothing is sent while the session is over', t3.posts().length === 4);
    t3.session.over = false;
    t3.busy = false;
    // A poll read while parked keeps the parked change on the page.
    await t3.load();
    ok('  a poll read while parked keeps the change on the page', supOf(t3.copy, 'Acme Supply').phone === '1');
    await t3.retry();
    ok('the retry timer (the tab hidden) sends the same request again and it lands; the line goes',
      supOf(server.value, 'Acme Supply').phone === '1' && t3.posts().slice(-1)[0].body.rid === rid && !t3.line(/:parked$/), t3.lines());
    ok('  nothing left to save', t3.unsaved().length === 0);
  }

  section('A replayed Conflict is weighed by the replay\'s age (T29)');
  {
    world.t = Date.UTC(2026, 11, 21, 9, 59, 30);
    freshServer({ suppliers: [SUP('X Supply', { phone: 'a', website: 'w0' })] });
    const tab = makeTab();
    await tab.load();
    server.colleague([{ op: 'set', list: 'suppliers', match: 'x supply', fields: { phone: 'c' }, expect: { phone: 'a' } }]);
    await advance(30 * SEC);   // 10:00:00
    tab.hooks.push(req => (req.method === 'POST' ? (tab.n = (tab.n || 0) + 1, tab.n === 1 ? { drop: true } : tab.n <= 4 ? { throw: true } : null) : null));
    tab.set('suppliers', 'x supply', 'phone', 'b', false);
    tab.set('suppliers', 'x supply', 'website', 'w1', false);
    await advance(1 * SEC);  // sent at 10:00:01: website lands, phone Conflict, answer lost; then offline: parked
    ok('(the website landed, the answer lost, the key parked)', supOf(server.value, 'X Supply').website === 'w1' && tab.q().parked);
    await advance(2 * MIN - SEC);   // 10:02:00
    server.colleague([{ op: 'set', list: 'suppliers', match: 'x supply', fields: { phone: 'd' }, expect: { phone: 'c' } }]);
    await advance(MIN);   // 10:03:00
    await tab.retry();
    ok('the re-send is answered replayed with the phone d and an age of 60 s: B\'s d stands', supOf(server.value, 'X Supply').phone === 'd', supOf(server.value, 'X Supply'));
    ok('  nothing more is sent for the phone', !tab.posts().slice(5).some(p => p.body.ops.some(o => o.fields && o.fields.phone)), tab.posts().length);
    ok('  and the person is told their value was not saved', Boolean(tab.line(/:notkept:/)) && /your value “b” was not saved/.test(tab.line(/:notkept:/)[1].text), tab.lines());
  }

  section('A delete against a newer change (T23), and a rename followed');
  {
    freshServer({ suppliers: [SUP('X Supply', { phone: '1' }), SUP('Q Supply')] });
    const A = makeTab({ name: 'A' }), B = makeTab({ name: 'B' });
    await A.load(); await B.load();
    let release; const gate = new Promise(r => { release = r; });
    A.hooks.push(req => (req.method === 'POST' && !A.passed ? (A.passed = true, { hold: gate }) : null));
    A.do({ op: 'remove', list: 'suppliers', match: 'x supply' });
    await advance(5 * SEC);
    B.set('suppliers', 'x supply', 'phone', '2', true);
    await advance(5 * SEC);
    release(); await settle();
    ok('A\'s delay remove answers Conflict: X stays with B\'s phone', supOf(server.value, 'X Supply') && supOf(server.value, 'X Supply').phone === '2', server.value.suppliers);
    ok('  and A is told its delete was not saved', A.line(/:notkept:/) && /Your delete of “X Supply” on the Suppliers list was not saved: someone changed it meanwhile\./.test(A.line(/:notkept:/)[1].text), A.lines());
    ok('  A\'s page shows X again, with B\'s phone', supOf(A.copy, 'X Supply') && supOf(A.copy, 'X Supply').phone === '2');
    // A remove made after B's change (A read X with B's phone) removes it.
    await A.load();
    A.do({ op: 'remove', list: 'suppliers', match: 'x supply' });
    await settle();
    ok('a remove made on a copy with B\'s change removes it at once', !supOf(server.value, 'X Supply'));
    // A remove of an entry B renamed since: Conflict with followed; A's older remove loses.
    freshServer({ suppliers: [SUP('X Supply'), SUP('Q Supply')] });
    const C = makeTab(), D = makeTab();
    await C.load(); await D.load();
    let rel; const g2 = new Promise(r => { rel = r; });
    C.hooks.push(req => (req.method === 'POST' && !C.passed ? (C.passed = true, { hold: g2 }) : null));
    C.do({ op: 'remove', list: 'suppliers', match: 'x supply' });
    await advance(5 * SEC);
    D.do({ op: 'rename', list: 'suppliers', match: 'x supply', to: 'X Supply Co' });
    await advance(5 * SEC);
    rel(); await settle();
    ok('a remove of an entry renamed since, made before the rename: the renamed entry stays', Boolean(supOf(server.value, 'X Supply Co')));
    ok('  and the line says it had been renamed', C.line(/:notkept:/) && /“X Supply” was renamed to “X Supply Co” meanwhile; your delete was not saved\./.test(C.line(/:notkept:/)[1].text), C.lines());
    // Made after the rename (elapsed < age): removed under the new name, with "had been renamed".
    freshServer({ suppliers: [SUP('X Supply'), SUP('Q Supply')] });
    const E = makeTab(), F = makeTab();
    await E.load(); await F.load();
    F.do({ op: 'rename', list: 'suppliers', match: 'x supply', to: 'X Supply Co' });
    await advance(20 * SEC);
    E.do({ op: 'remove', list: 'suppliers', match: 'x supply' });
    await settle();
    ok('a remove made after the rename lands under the new name', !supOf(server.value, 'X Supply Co') && !supOf(server.value, 'X Supply'), server.value.suppliers);
    ok('  telling the person it had been renamed', E.line(/:notkept:/) && /“X Supply” had been renamed to “X Supply Co”; your change was made to it\./.test(E.line(/:notkept:/)[1].text), E.lines());
    // An edit follows a rename to the new name.
    freshServer({ suppliers: [SUP('X Supply')] });
    const G = makeTab(), H = makeTab();
    await G.load(); await H.load();
    H.do({ op: 'rename', list: 'suppliers', match: 'x supply', to: 'X Supply Co' });
    await settle();
    G.set('suppliers', 'x supply', 'phone', '9', true);
    await settle();
    ok('an edit to an entry renamed meanwhile follows it to the new name and lands', supOf(server.value, 'X Supply Co').phone === '9', server.value.suppliers);
    ok('  the page shows it under the new name', supOf(G.copy, 'X Supply Co') && supOf(G.copy, 'X Supply Co').phone === '9' && !supOf(G.copy, 'X Supply'), G.copy.suppliers);
    // An edit to an entry someone deleted: dropped, told.
    server.colleague([{ op: 'remove', list: 'suppliers', match: 'x supply co' }]);
    G.set('suppliers', 'x supply co', 'phone', '8', true);
    await settle();
    ok('an edit to an entry deleted meanwhile is dropped and the person told (deleted stays deleted)',
      !supOf(server.value, 'X Supply Co') && /was not kept: someone deleted it meanwhile/.test((G.line(/:notkept:/) || [0, { text: '' }])[1].text) && !supOf(G.copy, 'X Supply Co'), G.lines());
  }

  section('Two people add one supplier: one entry, both people\'s details (exists)');
  {
    freshServer({ suppliers: [] });
    const A = makeTab(), B = makeTab();
    await A.load(); await B.load();
    A.do({ op: 'add', list: 'suppliers', entry: { name: 'Zed Co', phone: '555-1' } });
    await settle();
    B.do({ op: 'add', list: 'suppliers', entry: { name: 'ZED CO', phone: '555-2', address: '1 Main St' } });
    await settle();
    const z = server.value.suppliers.filter(s => s.name.toLowerCase() === 'zed co');
    ok('one entry, the first person\'s phone, the second\'s address', z.length === 1 && z[0].phone === '555-1' && z[0].address === '1 Main St', z);
    ok('  the second is told their phone was not kept', /your value “555-2” was not kept/.test((B.line(/:notkept:/) || [0, { text: '' }])[1].text), B.lines());
  }

  section('Recount: a duplicated key, found again by what the entry holds');
  {
    freshServer({ equipment: [{ name: 'Truck', unit_cost: 10 }, { name: 'Truck', unit_cost: 20 }] });
    const tab = makeTab();
    await tab.load();
    ok('a duplicated entry is addressed by nth and of', JSON.stringify(tab.run(`_listAddr(_listShadow('fct_lists').equipment, _LIST_SHAPES.equipment, 1)`)) === JSON.stringify({ key: 'truck', nth: 2, of: 2 }));
    let release; const gate = new Promise(r => { release = r; });
    tab.hooks.push(req => (req.method === 'POST' && !tab.passed ? (tab.passed = true, { hold: gate }) : null));
    tab.set('equipment', { key: 'truck', nth: 2, of: 2 }, 'unit_cost', 25, true);
    await settle();
    server.value.equipment.unshift({ name: 'truck', unit_cost: 5 });
    server.version++;
    release(); await settle();
    ok('the set is sent once more with the new nth and of, and lands on the entry the person changed',
      JSON.stringify(server.value.equipment.map(e => e.unit_cost)) === '[5,10,25]', server.value.equipment);
  }

  section('Refused requests: once each, the ones behind them sent (T26), lost then refused (T31)');
  for (const [label, status, body] of [['409 Refused', 409, { error: 'Refused', detail: 'This list could not be saved.' }],
    ['409 Reload without wipe', 409, { error: 'Reload', detail: 'This page is out of date.' }],
    ['404 Not a list', 404, { error: 'Not a list', detail: 'not a list' }], ['405', 405, { error: 'Method not allowed' }],
    ['403 (a level)', 403, { error: 'Refused', detail: 'The suppliers are changed by level 3 and admin only, so this was not saved.' }]]) {
    freshServer({ suppliers: [SUP('Acme Supply', { phone: '0' })], employees: [{ name: 'Ann Bell', prevailing_rate: 40 }] });
    const tab = makeTab();
    await tab.load();
    let release; const gate = new Promise(r => { release = r; });
    tab.hooks.push(req => (req.method === 'POST' && !tab.passed ? (tab.passed = true, { hold: gate.then(() => null) }) : null));
    tab.hooks.push(req => (req.method === 'POST' && tab.refuse ? (tab.refuse = false, { status, body }) : null));
    tab.refuse = true;
    tab.set('suppliers', 'acme supply', 'phone', '1', true);
    await settle();
    tab.set('employees', 'ann bell', 'prevailing_rate', 41, true);
    await settle();
    ok(`${label}: the waiting set counts for the leave prompt while the refused one is out`, tab.unsaved().length === 1);
    await tab.load();
    ok('  a poll read meanwhile keeps the waiting set on the screen', empOf(tab.copy, 'Ann Bell').prevailing_rate === 41);
    release(); await settle(); await settle();
    const lines = [...tab.notices.entries()].filter(([k]) => /:refused:/.test(k));
    ok('  one not-saved line', lines.length === 1 && /was not saved/.test(lines[0][1].text) && !/may have been saved/.test(lines[0][1].text), tab.lines());
    ok('  its operation off the queue, its path back to the stored value', supOf(tab.copy, 'Acme Supply').phone === '0' && supOf(server.value, 'Acme Supply').phone === '0');
    ok('  the set waiting behind it went as the next request and landed', empOf(server.value, 'Ann Bell').prevailing_rate === 41);
    const n = tab.posts().length;
    await tab.retry(); await tab.load(); await advance(2 * MIN);
    ok('  never sent again by the retry timer, a poll or a later change; no leave prompt', tab.posts().length === n && tab.unsaved().length === 0, tab.posts().length - n);
  }
  for (const [label, refusal] of [['a floor raised (409 Reload)', { status: 409, body: { error: 'Reload', detail: 'This page is out of date: reload it.' } }],
    ['a level changed (403)', { status: 403, body: { error: 'Refused', detail: 'The suppliers are changed by level 3 and admin only, so this was not saved.' } }]]) {
    freshServer({ suppliers: [SUP('Acme Supply', { phone: '0' })] });
    const tab = makeTab();
    await tab.load();
    tab.hooks.push(req => (req.method === 'POST' ? (tab.n = (tab.n || 0) + 1, tab.n === 1 ? { drop: true } : tab.n === 2 ? refusal : null) : null));
    tab.set('suppliers', 'acme supply', 'phone', '1', true);
    await settle(); await settle();
    const l = tab.line(/:refused:/);
    ok(`a request whose first send landed, then refused (${label}): "may have been saved: check", never "not saved"`, l && /may have been saved: check the Suppliers list, and make it again if it is not there\./.test(l[1].text) && !/not saved/.test(l[1].text), tab.lines());
    ok('  the key is read at once: the screen shows what is stored, the change included', supOf(tab.copy, 'Acme Supply').phone === '1');
  }
  {
    freshServer({ suppliers: [SUP('Acme Supply')] });
    const tab = makeTab();
    await tab.load();
    let n = 0;
    tab.hooks.push(req => (req.method === 'POST' && n++ === 0 ? { status: 200, body: { ok: true, version: server.read().version, read: server.read().version, age: 1,
      results: [{ status: 'refused', detail: 'This machine comes from the equipment register.' }, { status: 'ok' }] } } : null));
    tab.do({ op: 'add', list: 'suppliers', entry: { name: 'R1' } });
    tab.do({ op: 'add', list: 'suppliers', entry: { name: 'R2' } });
    await settle();
    ok('a refused result inside a 200 answer drops only its own operation', /not saved: This machine comes from the equipment register/.test((tab.line(/:notkept:/) || [0, { text: '' }])[1].text) && tab.unsaved().length === 0, tab.lines());
  }

  section('Signed out (T24): kept on the screen, not sent, named in the sign-in note');
  {
    freshServer({ suppliers: [SUP('Acme Supply', { phone: '0' })] });
    const tab = makeTab();
    await tab.load();
    tab.hooks.push(req => (req.method === 'POST' ? { status: 401, body: { error: 'Unauthorized' } } : null));
    tab.set('suppliers', 'acme supply', 'phone', '1', true);
    await settle();
    const l = tab.line(/:signedout$/);
    ok('a 401 marks the key signed out; its line says not saved, sign in again, make it again (never "kept")',
      l && /Your session has expired, so your change to the Suppliers list was not saved\. Sign in again, then make the change again\./.test(l[1].text) && !/kept/.test(l[1].text), tab.lines());
    ok('  the change stays on the screen', supOf(tab.copy, 'Acme Supply').phone === '1');
    const n = tab.posts().length;
    await tab.retry(); await advance(2 * MIN);
    ok('  no retry sends it', tab.posts().length === n);
    await tab.load();
    ok('  a read re-applies onto it', supOf(tab.copy, 'Acme Supply').phone === '1');
    ok('  no leave prompt for it (staying cannot save it)', tab.unsaved().length === 0);
    ok('  the sign-in note names the list', JSON.stringify(tab.signedOutNames()) === JSON.stringify(['the Suppliers list']), tab.signedOutNames());
  }

  section('413 splits, the remove rule, the splitter');
  {
    freshServer({ field_types: [] });
    const tab = makeTab();
    await tab.load();
    tab.hooks.push(req => (req.method === 'POST' && req.body.ops.length > 2 ? { status: 413, body: { error: 'TooLarge', detail: 'too large' } } : null));
    tab.run(`_listQueue('fct_lists').soon = setTimeout(() => {}, 1e12)`);
    for (const v of ['A1', 'A2', 'A3', 'A4']) tab.do({ op: 'add', list: 'field_types', entry: v });
    tab.run(`clearTimeout(_listQueue('fct_lists').soon); _listQueue('fct_lists').soon = null; _listPump('fct_lists')`);
    await settle(); await settle();
    ok('a 413 splits the request in two and both halves land; nothing shown as refused',
      JSON.stringify(server.value.field_types) === JSON.stringify(['A1', 'A2', 'A3', 'A4']) && ![...tab.notices.keys()].some(k => /refused/.test(k)), tab.lines());
    ok('  each half its own id', new Set(tab.posts().map(p => p.body.rid)).size === tab.posts().length);
    // Deletes made one by one are never read as a list emptied.
    freshServer({ field_types: ['A', 'B', 'C', 'D'] });
    const t2 = makeTab();
    await t2.load();
    t2.run(`_listQueue('fct_lists').soon = setTimeout(() => {}, 1e12)`);
    for (const v of ['a', 'b', 'c']) t2.do({ op: 'remove', list: 'field_types', match: v });
    t2.run(`clearTimeout(_listQueue('fct_lists').soon); _listQueue('fct_lists').soon = null; _listPump('fct_lists')`);
    await settle(); await settle();
    ok('three deletes made one by one: at most two removes of a list per request, so the remove rule never refuses them',
      JSON.stringify(server.value.field_types) === JSON.stringify(['D']) && t2.posts().every(p => p.body.ops.filter(o => o.op === 'remove').length <= 2), t2.posts().map(p => p.body.ops.length));
    // The remove rule (Reload with wipe): only the removes refused; the rest goes again.
    freshServer({ field_types: ['A', 'B', 'C', 'D'] });
    const t3 = makeTab();
    await t3.load();
    let n = 0;
    t3.hooks.push(req => (req.method === 'POST' && n++ === 0 ? { status: 409, body: { error: 'Reload', detail: 'Not saved: this would remove 3 of the 4 entries.', wipe: { stored: 4, kept: 1, added: 0 } } } : null));
    t3.run(`_listQueue('fct_lists').soon = setTimeout(() => {}, 1e12)`);
    t3.do({ op: 'add', list: 'field_types', entry: 'E' });
    t3.do({ op: 'remove', list: 'field_types', match: 'a' });
    t3.run(`clearTimeout(_listQueue('fct_lists').soon); _listQueue('fct_lists').soon = null; _listPump('fct_lists')`);
    await settle(); await settle();
    ok('a Reload with wipe drops the removes (told) and sends the rest again', server.value.field_types.includes('E') && server.value.field_types.includes('A')
      && /Your delete on the Field Types list was not saved/.test((t3.line(/:refused:/) || [0, { text: '' }])[1].text), [server.value.field_types, t3.lines()]);
  }

  section('The 24-hour settle, part by part (T27)');
  {
    // Not written since: the operations go as a new request.
    freshServer({ suppliers: [SUP('Acme Supply')] });
    const tab = makeTab();
    await tab.load();
    await advance(HOUR);
    tab.offline = true;
    tab.hooks.push(req => (req.method === 'POST' && tab.offline ? { throw: true } : null));
    tab.do({ op: 'add', list: 'suppliers', entry: { name: 'S1' } });
    await settle();
    const rid = tab.posts()[0].body.rid;
    for (let h = 0; h < 25; h++) { await advance(HOUR); await tab.retry(); }
    ok('(re-sent under its id while unanswered, for a day)', tab.posts().filter(p => p.body.rid === rid).length > 4);
    const before = tab.posts().length;
    tab.offline = false;
    await advance(HOUR); await tab.retry(); await settle();
    ok('after 24 hours it is not sent again with its id', tab.posts().slice(before).every(p => p.body.rid !== rid), tab.posts().slice(before).map(p => p.body.rid));
    ok('  the list not written since: its operations go as a new request and land', Boolean(supOf(server.value, 'S1')));
  }
  {
    freshServer({ suppliers: [SUP('Acme Supply', { phone: '0', website: 'w' }), SUP('Gone Co'), SUP('Bolt Bros', { phone: '1' })] });
    const tab = makeTab();
    await tab.load();
    tab.hooks.push(req => (req.method === 'POST' ? (tab.n = (tab.n || 0) + 1, tab.n === 1 ? { drop: true } : tab.offline ? { throw: true } : null) : null));
    tab.offline = true;
    tab.run(`_listQueue('fct_lists').soon = setTimeout(() => {}, 1e12)`);
    tab.do({ op: 'add', list: 'suppliers', entry: { name: 'New Co' } });
    tab.do({ op: 'remove', list: 'suppliers', match: 'gone co' });
    tab.set('suppliers', 'acme supply', 'website', 'w2', false);
    tab.set('suppliers', 'bolt bros', 'phone', '2', false);
    tab.run(`clearTimeout(_listQueue('fct_lists').soon); clearTimeout(_listQueue('fct_lists').soon); _listQueue('fct_lists').soon = null; _listPump('fct_lists')`);
    await settle();
    // Landed, then undone by colleagues; a set still at expect is put back; one changed by a colleague.
    server.colleague([{ op: 'remove', list: 'suppliers', match: 'new co' }]);
    server.colleague([{ op: 'add', list: 'suppliers', entry: { name: 'Gone Co' } }]);
    server.colleague([{ op: 'set', list: 'suppliers', match: 'acme supply', fields: { website: 'w' }, expect: { website: 'w2' } }]);
    await advance(2 * HOUR);
    server.colleague([{ op: 'set', list: 'suppliers', match: 'bolt bros', fields: { phone: '3' }, expect: { phone: '2' } }]);
    for (let h = 0; h < 23; h++) { await advance(HOUR); await tab.retry(); }
    tab.offline = false;
    await advance(HOUR); await tab.retry(); await settle(); await settle();
    const l = tab.line(/:settled:/);
    ok('an added entry absent and a removed one present are not sent again, listed as "may have been saved and then undone"',
      !supOf(server.value, 'New Co') && Boolean(supOf(server.value, 'Gone Co')) && l && /may have been saved and then undone by someone else, so it was not sent again: adding “New Co” and deleting “Gone Co”\./.test(l[1].text), tab.lines());
    ok('  a set whose field still holds its expect goes again in a new request and lands', supOf(server.value, 'Acme Supply').website === 'w2', supOf(server.value, 'Acme Supply'));
    ok('  a set a colleague changed since: the colleague\'s value stands (an elapsed day), and the person is told',
      supOf(server.value, 'Bolt Bros').phone === '3' && /your value “2” was not saved/.test((tab.line(/:notkept:/) || [0, { text: '' }])[1].text), [supOf(server.value, 'Bolt Bros'), tab.lines()]);
  }
  {
    // The wall clock jumped forward a day: the settle comes early (the safe side).
    freshServer({ suppliers: [SUP('Acme Supply')] });
    const tab = makeTab();
    await tab.load();
    await advance(MIN);
    tab.offline = true;
    tab.hooks.push(req => (req.method === 'POST' && tab.offline ? { throw: true } : null));
    tab.do({ op: 'add', list: 'suppliers', entry: { name: 'S2' } });
    await settle();
    const rid = tab.posts()[0].body.rid;
    const sentWithId = () => tab.posts().filter(p => p.body.rid === rid).length;
    const before = sentWithId();
    tab.wallJump = 25 * HOUR;
    tab.offline = false;
    await advance(MIN); await tab.retry(); await settle();
    ok('the wall clock jumped forward a day: settled by a read early (the safe side): not sent again with its id, and listed, never written twice',
      sentWithId() === before && !supOf(server.value, 'S2') && /may have been saved and then undone/.test((tab.line(/:settled:/) || [0, { text: '' }])[1].text), tab.lines());
    // Set back a day with the monotonic clock running: it does not come late.
    freshServer({ suppliers: [SUP('Acme Supply')] });
    const t2 = makeTab();
    await t2.load();
    await advance(MIN);
    t2.offline = true;
    t2.hooks.push(req => (req.method === 'POST' && t2.offline ? { throw: true } : null));
    t2.do({ op: 'add', list: 'suppliers', entry: { name: 'S3' } });
    await settle();
    const rid2 = t2.posts()[0].body.rid;
    t2.wallJump = -24 * HOUR;
    await advance(24 * HOUR + MIN);
    t2.offline = false;
    await t2.retry(); await settle();
    ok('  set back a day with the monotonic clock running: it does not come late (settled, the list not written since: sent as a new request, and lands)', t2.posts().slice(-1)[0].body.rid !== rid2 && Boolean(supOf(server.value, 'S3')));
  }

  section('Reads: a read sent before a change landed is dropped; the composite\'s follow-up');
  {
    freshServer({ suppliers: [SUP('Acme Supply', { phone: '0' })] });
    const tab = makeTab();
    await tab.load();
    let release; const gate = new Promise(r => { release = r; });
    tab.hooks.push(req => (req.method === 'GET' && !tab.held ? (tab.held = true, { hold: gate }) : null));
    const reading = tab.load();
    await settle();
    tab.set('suppliers', 'acme supply', 'phone', '1', true);
    await settle();
    const seq = tab.base().seq;
    release(); await reading; await settle();
    ok('a read sent before this page\'s change landed is dropped: base and page copy kept', tab.base().seq === seq && supOf(tab.copy, 'Acme Supply').phone === '1');
  }
  {
    freshServer({ suppliers: [SUP('Acme Supply')] });
    const tab = makeTab();
    await tab.load();
    let busy = true;
    server.composite = () => (busy ? { po_error: 'busy' } : { po_ids: ['po1'], pos: 1 });
    tab.do({ op: 'rename', list: 'suppliers', match: 'acme supply', to: 'Acme Group' });
    await settle();
    const l = tab.line(/:finish:/);
    ok('a supplier rename whose orders were busy: the page\'s hook ran, and the follow-up waits with its line',
      tab.renamed.length === 1 && l && /The purchase orders naming "Acme Supply" still say "Acme Supply"; this is tried again every minute\./.test(l[1].text) && l[1].until === 'land', tab.lines());
    ok('  the leave prompt counts it', tab.unsaved().length === 1);
    busy = false;
    await tab.retry(); await settle();
    ok('the retry timer sends the rename again as a new request: the orders move, the line goes',
      tab.renamed.length === 2 && JSON.stringify(tab.renamed[1].r.po_ids) === '["po1"]' && !tab.line(/:finish:/) && tab.unsaved().length === 0, [tab.lines(), tab.renamed.map(x => x.r)]);
    ok('  sent under a new id, the rename followed its own tombstone (ok)', tab.posts().length === 2 && tab.posts()[0].body.rid !== tab.posts()[1].body.rid);
  }

  section('A duplicated tab (T30) and nothing in the browser\'s storage');
  {
    freshServer({ suppliers: [] });
    const A = makeTab(), B = makeTab();
    await A.load(); await B.load();
    A.do({ op: 'add', list: 'suppliers', entry: { name: 'From A' } });
    B.do({ op: 'add', list: 'suppliers', entry: { name: 'From B' } });
    await settle();
    ok('each tab makes its own page id: the first requests\' ids differ, both land, neither is replayed',
      A.posts()[0].body.rid !== B.posts()[0].body.rid && Boolean(supOf(server.value, 'From A')) && Boolean(supOf(server.value, 'From B')));
    ok('  no id or change written to the browser\'s storage', A.storageWrites === 0 && B.storageWrites === 0);
  }

  section('The idle promise: a rate typed, then the dialog closed (S-S6 at the block)');
  {
    freshServer({ employees: [{ name: 'Ann Bell', prevailing_rate: 0 }] });
    const tab = makeTab();
    await tab.load();
    tab.set('employees', 'ann bell', 'prevailing_rate', 44, false);
    tab.run(`_listFlush('fct_lists')`);
    let landedAtIdle = null;
    tab.run(`_listIdle('fct_lists')`).then(() => { landedAtIdle = server.value.employees[0].prevailing_rate; });
    await settle();
    ok('closing sends the waiting set at once, and the idle promise settles only once it has landed', landedAtIdle === 44, landedAtIdle);
  }

  // ── Found in review (G2-V1, V2, V3, V5, V6) ──
  // A call the code before these fixes did not have answers 'threw: …'.
  const tryRun = (tab, code) => { try { return tab.run(code); } catch (e) { return 'threw: ' + e.message; } };
  const gets = tab => tab.log.filter(r => r.method === 'GET').length;

  section('An entry saved with no name (an older page\'s "+ Add" nobody typed in): changed, named and removed (G2-V2)');
  {
    freshServer({
      suppliers: [SUP('Acme Supply'), SUP('', { phone: '555-0007' })],
      employees: [{ name: 'Ann Bell', prevailing_rate: 40 }, { name: '', prevailing_rate: 0, non_prevailing_rate: 0, job_class: '' }],
      field_types: ['Soccer', ''],
    });
    const tab = makeTab();
    await tab.load();
    ok('the page finds it by its key, ""', tryRun(tab, `_listFind(_listShadow('fct_lists').suppliers, _LIST_SHAPES.suppliers, '').index`) === 1);
    ok('  its phone typed: sent', tab.set('suppliers', '', 'phone', '555-0008', true) === true);
    await settle();
    ok('  and stored on it', (server.value.suppliers.find(s => s.name === '') || {}).phone === '555-0008', server.value.suppliers);
    const boxes = [{ dataset: { entry: '' } }, { dataset: { entry: '' } }];
    tab.ctx.__b = boxes;
    const n0 = tab.posts().length;
    ok('named "Delta Stone" (the row\'s name box left)', tryRun(tab, `_listRename('fct_lists', 'suppliers', '', 'Delta Stone', __b)`) === true);
    await settle();
    const p = tab.posts().slice(n0);
    ok('  one request: added under the name with its details, the nameless one removed (nothing follows a blank name)',
      p.length === 1 && p[0].body.ops.map(o => o.op).join() === 'add,remove' && p[0].body.ops[1].match === '' && p[0].body.ops[0].entry.phone === '555-0008', p.map(x => x.body));
    ok('  stored: "Delta Stone" with its phone, and no supplier without a name',
      Boolean(supOf(server.value, 'Delta Stone')) && supOf(server.value, 'Delta Stone').phone === '555-0008' && !server.value.suppliers.some(s => s.name === ''), server.value.suppliers);
    ok('  the row\'s boxes name it "delta stone" from the start', boxes.every(b => b.dataset.entry === 'delta stone'), boxes);
    ok('  nothing said, nothing left to save', tab.lines().length === 0 && tab.unsaved().length === 0, tab.lines());
    ok('an employee saved with no name, named "Eve Park" in Manage Lists', tryRun(tab, `_listRename('fct_lists', 'employees', '', 'Eve Park')`) === true);
    await settle();
    ok('  stored, and nobody left without a name', Boolean(empOf(server.value, 'Eve Park')) && !server.value.employees.some(e => e.name === ''), server.value.employees);
    ok('a blank pick-list entry removed (✕)', tab.do({ op: 'remove', list: 'field_types', match: '' }) === true);
    await settle();
    ok('  gone from the stored list, nothing said', J(server.value.field_types) === '["Soccer"]' && tab.lines().length === 0, [server.value.field_types, tab.lines()]);
    const rq = ops => LE.readRequest('fct_lists', { rid: 'page.t.1', ops });
    ok('the server takes "" as an entry for a set and a remove (one of several too)',
      !rq([{ op: 'set', list: 'suppliers', match: '', fields: { phone: '1' }, expect: {} }]).status
      && !rq([{ op: 'remove', list: 'field_types', match: { key: '', nth: 1, of: 2 } }]).status);
    ok('  never for a rename (a supplier\'s would carry every record with no supplier)',
      rq([{ op: 'rename', list: 'suppliers', match: '', to: 'X' }]).status === 400);
  }

  section('A rename that does not land: what was typed since goes to the entry, never to the name (G2-V5)');
  {
    // A colleague renamed it later: the person's rename is not kept.
    freshServer({ suppliers: [SUP('Acme Supply', { phone: '555-0100' }), SUP('Bolt Bros', { phone: '555-0200' })] });
    const tab = makeTab();
    await tab.load();
    let release; const gate = new Promise(r => { release = r; });
    tab.hooks.push(req => (req.method === 'POST' && !tab.passed ? (tab.passed = true, { hold: gate }) : null));
    tab.do({ op: 'rename', list: 'suppliers', match: 'acme supply', to: 'Acme South' });
    await settle();
    await advance(2 * SEC);
    tab.set('suppliers', 'acme south', 'phone', '555-4444', true);   // the row's boxes name it by its new name
    await advance(2 * SEC);
    server.colleague([{ op: 'rename', list: 'suppliers', match: 'acme supply', to: 'Acme North' }]);
    release(); await settle(); await advance(SEC);
    ok('renamed by a colleague after: the phone typed since lands on the supplier as it is named now',
      supOf(server.value, 'Acme North') && supOf(server.value, 'Acme North').phone === '555-4444' && !supOf(server.value, 'Acme South'), server.value.suppliers);
    ok('  no "someone deleted it" line (nobody did)', !tab.lines().some(l => /deleted/.test(l)), tab.lines());
    ok('  nothing left to save', tab.unsaved().length === 0, tab.unsaved());
  }
  {
    // The same, the set in the rename's own request (answered skipped).
    freshServer({ suppliers: [SUP('Acme Supply', { phone: '555-0100' })] });
    const tab = makeTab();
    await tab.load();
    let release; const gate = new Promise(r => { release = r; });
    tab.hooks.push(req => (req.method === 'POST' && !tab.passed ? (tab.passed = true, { hold: gate }) : null));
    tab.run(`{ const q = _listQueue('fct_lists'); q.cycling = true;
      _listDo('fct_lists', { op: 'rename', list: 'suppliers', match: 'acme supply', to: 'Acme South' });
      _listSet('fct_lists', 'suppliers', 'acme south', 'phone', '555-4444', true);
      q.cycling = false; _listPump('fct_lists'); }`);
    await settle();
    ok('(control) the rename and the phone go in one request', tab.posts().length === 1 && tab.posts()[0].body.ops.length === 2, tab.posts().map(x => x.body.ops));
    await advance(2 * SEC);
    server.colleague([{ op: 'rename', list: 'suppliers', match: 'acme supply', to: 'Acme North' }]);
    release(); await settle(); await advance(SEC);
    ok('  the phone, answered skipped behind the rename not kept, is sent to the supplier as it is named now and lands',
      supOf(server.value, 'Acme North') && supOf(server.value, 'Acme North').phone === '555-4444', [server.value.suppliers, tab.posts().map(x => x.body.ops)]);
    ok('  no "someone deleted it" line', !tab.lines().some(l => /deleted/.test(l)), tab.lines());
  }
  {
    // "Cobalt" listed by a colleague meanwhile; the merge declined.
    freshServer({ suppliers: [SUP('Bolt Bros', { phone: '555-0200' })] });
    const tab = makeTab();
    await tab.load();
    server.colleague([{ op: 'add', list: 'suppliers', entry: { name: 'Cobalt', phone: '555-0000' } }]);
    let release; const gate = new Promise(r => { release = r; });
    tab.hooks.push(req => (req.method === 'POST' && !tab.passed ? (tab.passed = true, { hold: gate }) : null));
    tab.merge = false;
    tab.do({ op: 'rename', list: 'suppliers', match: 'bolt bros', to: 'Cobalt' });
    await settle();
    tab.set('suppliers', 'cobalt', 'phone', '555-5555', true);
    release(); await settle(); await advance(SEC);
    ok('"Cobalt" was listed meanwhile and the merge is declined: the phone typed since lands on Bolt Bros',
      supOf(server.value, 'Bolt Bros').phone === '555-5555', server.value.suppliers);
    ok('  the colleague\'s Cobalt keeps its own phone', supOf(server.value, 'Cobalt').phone === '555-0000', server.value.suppliers);
    ok('  the merge was asked', J(tab.asked) === '["Bolt Bros","Cobalt"]', tab.asked);
  }
  {
    // A read lands while the rename is out and shows the colleague's "Cobalt":
    // the name typed under still means the person's own entry.
    freshServer({ suppliers: [SUP('Bolt Bros', { phone: '555-0200' })] });
    const tab = makeTab();
    await tab.load();
    server.colleague([{ op: 'add', list: 'suppliers', entry: { name: 'Cobalt', phone: '555-0000' } }]);
    let release; const gate = new Promise(r => { release = r; });
    tab.hooks.push(req => (req.method === 'POST' && !tab.passed ? (tab.passed = true, { hold: gate }) : null));
    tab.merge = false;
    tab.do({ op: 'rename', list: 'suppliers', match: 'bolt bros', to: 'Cobalt' });
    await settle();
    await tab.load();
    tab.set('suppliers', 'cobalt', 'phone', '555-7777', true);
    release(); await settle(); await advance(SEC);
    ok('a read between the rename and its answer: the phone lands on Bolt Bros, the colleague\'s Cobalt untouched',
      supOf(server.value, 'Bolt Bros').phone === '555-7777' && supOf(server.value, 'Cobalt').phone === '555-0000', server.value.suppliers);
  }
  {
    // The boxes: named by the new name while the rename is out, by the old one again after.
    freshServer({ suppliers: [SUP('Bolt Bros', { phone: '555-0200' })] });
    const tab = makeTab();
    await tab.load();
    server.colleague([{ op: 'add', list: 'suppliers', entry: { name: 'Cobalt', phone: '555-0000' } }]);
    let release; const gate = new Promise(r => { release = r; });
    tab.hooks.push(req => (req.method === 'POST' && !tab.passed ? (tab.passed = true, { hold: gate }) : null));
    tab.merge = false;
    const boxes = [{ dataset: { entry: 'bolt bros' } }];
    tab.ctx.__b = boxes;
    ok('the rename made from the row', tryRun(tab, `_listRename('fct_lists', 'suppliers', 'bolt bros', 'Cobalt', __b)`) === true);
    await settle();
    ok('  the row\'s boxes name it "cobalt" while it is out', boxes[0].dataset.entry === 'cobalt', boxes);
    // A read lands meanwhile and shows the colleague's Cobalt: the row's
    // boxes still mean Bolt Bros, not the colleague's entry.
    await tab.load();
    tab.set('suppliers', boxes[0].dataset.entry, 'phone', '555-6666', true);
    release(); await settle(); await advance(SEC);
    ok('  with a read between: the phone lands on Bolt Bros, the colleague\'s Cobalt untouched',
      supOf(server.value, 'Bolt Bros').phone === '555-6666' && supOf(server.value, 'Cobalt').phone === '555-0000', server.value.suppliers);
    ok('  the row\'s boxes name Bolt Bros again', boxes[0].dataset.entry === 'bolt bros', boxes);
  }

  section('Drawn after the event, never under the cursor; a box elsewhere holds nothing back (G2-V1, G2-V6)');
  {
    freshServer({ suppliers: [SUP('Acme Supply')] });
    const tab = makeTab();
    await tab.load();
    await advance(0);
    tab.run(`_listReg['fct_lists'].area = '#lists-area'`);
    const inArea = { tagName: 'INPUT', closest: sel => (sel === '#lists-area' ? {} : null) };
    const elsewhere = { tagName: 'INPUT', closest: () => null };
    const r0 = tab.redraws;
    tab.active = null;   // a box being left: its change event runs before the next box has the focus
    tab.do({ op: 'add', list: 'suppliers', entry: { name: 'Delta Stone' } });
    ok('a change made as a box is left is not drawn from inside that event (it would take away the box clicked or tabbed into)', tab.redraws === r0, tab.redraws - r0);
    ok('  the page copy is taken at once (the pickers read it)', Boolean(supOf(tab.copy, 'Delta Stone')));
    tab.active = inArea;   // the focus lands on the next box of the lists
    await advance(0);
    ok('  the next box of the lists in use: not drawn', tab.redraws === r0, tab.redraws - r0);
    tab.active = null;
    await tab.fire('focusout'); await advance(0);
    ok('  drawn once it is left', tab.redraws === r0 + 1, tab.redraws - r0);

    server.colleague([{ op: 'add', list: 'suppliers', entry: { name: 'Echo Co' } }]);
    tab.active = elsewhere;
    let g0 = gets(tab);
    tab.run(`_listReadSoon('fct_lists')`); await settle(); await advance(0);
    ok('the poll with the cursor in a box that is not the lists\' (a daily row\'s): read at once, and drawn',
      gets(tab) === g0 + 1 && Boolean(supOf(tab.copy, 'Echo Co')) && tab.redraws === r0 + 2, [gets(tab) - g0, tab.redraws - r0]);
    server.colleague([{ op: 'add', list: 'suppliers', entry: { name: 'Fox Co' } }]);
    tab.active = inArea;
    g0 = gets(tab);
    tab.run(`_listReadSoon('fct_lists')`); await settle();
    ok('the poll with the cursor in a box of the lists: the read waits', gets(tab) === g0 && !supOf(tab.copy, 'Fox Co'));
    tab.active = elsewhere;
    await tab.fire('focusout'); await advance(0); await settle(); await advance(0);
    ok('  and is made once that box is left for one elsewhere', gets(tab) === g0 + 1 && Boolean(supOf(tab.copy, 'Fox Co')), gets(tab) - g0);
    tab.active = null;
  }

  section('A name typed in a box not left yet (G2-V3): the leave prompt counts it; hiding or leaving the page makes it');
  for (const how of ['pagehide', 'hidden']) {
    freshServer({ employees: [{ name: 'Ann Bell', prevailing_rate: 40 }] });
    const tab = makeTab();
    await tab.load();
    const el = { tagName: 'INPUT', value: 'Ann Bell', isConnected: true, dataset: { entry: 'ann bell' }, closest: () => null };
    tab.active = el;
    tab.ctx.__el = el;
    const typed = v => { el.value = v; return tryRun(tab, `_listTyped('fct_lists', 'employees', __el,
      () => _listDo('fct_lists', { op: 'rename', list: 'employees', match: _listMatchOf(__el), to: __el.value.trim(), boxes: [__el] }))`); };
    typed('Ann Bell');
    ok(`${how}: the name as it was: nothing to save`, tab.unsaved().length === 0, tab.unsaved());
    typed('Ann Bell-Ray');
    ok('  a new name typed, the box not left: the leave prompt names the Employees list', tab.unsaved().some(n => /Employees/.test(n)), tab.unsaved());
    if (how === 'pagehide') await tab.fire('w:pagehide');
    else { tab.visibility = 'hidden'; await tab.fire('visibilitychange'); }
    await settle();
    const last = tab.posts().slice(-1)[0];
    ok(`  the page ${how === 'pagehide' ? 'left' : 'hidden'}: the rename is made and sent${how === 'pagehide' ? ' with keepalive' : ''}`,
      last && last.body.ops[0].op === 'rename' && last.body.ops[0].to === 'Ann Bell-Ray' && (how !== 'pagehide' || last.keepalive), tab.posts().map(x => [x.keepalive, x.body.ops]));
    ok('  and stored', Boolean(empOf(server.value, 'Ann Bell-Ray')) && !empOf(server.value, 'Ann Bell'), server.value.employees);
    ok('  nothing left to save', tab.unsaved().length === 0, tab.unsaved());
    tab.visibility = 'visible';
    tab.active = null;
    el.value = 'Ann Bell-Rays';
    ok('  a box no longer in use is not counted', tab.unsaved().length === 0, tab.unsaved());
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
