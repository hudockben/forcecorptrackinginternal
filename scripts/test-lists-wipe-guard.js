#!/usr/bin/env node
'use strict';
/**
 * A failed read of the pick lists must never be saved back as the lists.
 *
 * Run: node scripts/test-lists-wipe-guard.js
 *
 * fct_lists holds turf's employee roster, equipment list, suppliers and cost
 * codes in one object. tracker.html read it with apiGet, which answers null
 * both when nothing is stored and when the request failed, and on null the
 * page carried on with the empty defaults. Since the CRM pick lists arrived,
 * loadLists() also seeds those into any blob without the seeded marker and
 * saves — and the empty defaults never carry the marker. So a single failed
 * read at page load saved empty employees, equipment and suppliers over the
 * company's real ones, leaving every project's Assigned Employees / Equipment
 * boxes blank. The server's bulk-wipe check only looks at array blobs, and
 * this one is an object, so it let the save through.
 *
 * Three halves, each pinned here:
 *
 *   The page. A failed read saves nothing, not even the months-old local copy
 *   it used to push back; a change made before a read has succeeded waits on
 *   the page, with its line, and is sent as an operation once the lists load
 *   (build 6: a list is changed one entry at a time, never saved whole); a
 *   retry finishes the load and redraws. An answered read behaves as before.
 *
 *   The server. A PUT of fct_lists, fct_paving_lists or fct_kiewit_lists may
 *   not empty or drop a list holding more than one entry. One-at-a-time
 *   removal still works. Since G5 such a save is taken only from a page of
 *   build 8 on, on the version it read (or, naming none, where there is no
 *   list yet): a tab still running an older page is refused before it.
 *
 *   The empty box. The list div is written with nothing inside when the list
 *   is empty, so its :empty placeholder shows instead of a blank strip.
 */

const fs     = require('fs');
const path   = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const SRC  = fs.readFileSync(path.join(ROOT, 'tracker.html'), 'utf8');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

/** A function out of tracker.html, `async` included when it has one. */
function extractFunction(src, name) {
  let start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found in tracker.html`);
  if (src.slice(start - 6, start) === 'async ') start -= 6;
  let depth = 0;
  for (let j = src.indexOf('{', start); j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`${name} is not closed`);
}

function extractConst(src, name) {
  const start = src.indexOf(`const ${name} = [`);
  if (start < 0) throw new Error(`${name} not found in tracker.html`);
  let depth = 0;
  for (let j = src.indexOf('[', start); j < src.length; j++) {
    if (src[j] === '[') depth++;
    else if (src[j] === ']' && --depth === 0) return src.slice(start, j + 1) + ';';
  }
  throw new Error(`${name} is not closed`);
}

/** The whole lists section: LISTS_KEY and defaultLists down to its registration with the list block. */
function extractListsSection(src, key = 'fct_lists') {
  const start = src.indexOf(`const LISTS_KEY = '${key}';`);
  if (start < 0) throw new Error(`lists section for ${key} not found`);
  const reg = src.indexOf('_listRegister(LISTS_KEY, {', start);
  if (reg < 0) throw new Error(`the lists of ${key} are not registered with the list block`);
  return src.slice(start, src.indexOf('\n});', reg) + 4);
}
/** The list block (build 6), between its markers. */
function extractListBlock(src) {
  const a = src.indexOf('/* ══ LIST SAVES: begin'), b = src.indexOf('/* ══ LIST SAVES: end');
  if (a < 0 || b < 0) throw new Error('the list block not found');
  return src.slice(a, b);
}

// A company's lists as the server holds them.
const STORED = {
  employees: [
    { name: 'Allen Strick', non_prevailing_rate: 31.5, prevailing_rate: 52.1, job_class: 'Foreman' },
    { name: 'Ted Devalerio', non_prevailing_rate: 28, prevailing_rate: 49, job_class: 'Operator' },
    { name: 'Sam Ortiz', non_prevailing_rate: 24, prevailing_rate: 44, job_class: 'Laborer' },
  ],
  equipment: [{ name: 'CAT 299D', unit_cost: 65 }, { name: 'Skid Steer', unit_cost: 40 }],
  suppliers: [{ name: 'Acme Turf', state: 'PA', address: '', phone: '', website: '' },
              { name: 'Infill Co', state: 'NJ', address: '', phone: '', website: '' }],
  job_classes: ['Foreman', 'Operator', 'Laborer'],
  field_types: ['Soccer', 'Football'],
  infill_types: ['Crumb', 'Sand'],
  cost_codes: [{ value: '420', description: 'Turf' }, { value: '310', description: 'Base' }],
  _crm_lists_seeded: true,
};

/* ─────────────────────────────────────────────────────────────────────────
   1. The page
   ───────────────────────────────────────────────────────────────────────── */

/**
 * A fresh copy of the page's lists code (its section, the list block it
 * registers with) with every outside call stubbed. `respond` answers each
 * GET: a {status, body} object, or 'network' to throw. Every write the page
 * sends is kept: `puts` (a whole save, which build 6 never sends) and
 * `posts` (the list block's operations, each answered as landed).
 */
function page({ respond, local = null, focused = null, tab = 'info', src = SRC, key = 'fct_lists', mobileForm = null }) {
  const puts = [], posts = [], timers = [], draws = [], notices = new Map();
  let logouts = 0;
  let reads = 0;
  let version = 1;
  const fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const k = decodeURIComponent(String(url).replace(/^\/api\/data\//, '').replace(/\?.*$/, ''));
    if (method === 'PUT') { puts.push({ key: k, value: JSON.parse(init.body).value }); return { status: 200, ok: true, json: async () => ({}) }; }
    if (method === 'POST') {
      const body = JSON.parse(init.body);
      posts.push({ key: k, ops: body.ops });
      const read = 'v' + version;
      version++;
      return { status: 200, ok: true, json: async () => ({ ok: true, version: 'v' + version, read, age: 1000, results: body.ops.map(() => ({ status: 'ok' })) }) };
    }
    reads++;
    const r = await respond(url);
    if (r === 'network') throw new Error('Failed to fetch');
    return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => (r.body && 'value' in r.body ? Object.assign({ version: 'v' + version, age: 60000 }, r.body) : r.body) };
  };
  const el = () => ({ dataset: {}, classList: { contains: () => false } });
  const stubs = {
    fetch,
    API_BASE: '/api',
    fctToken: 'tok',
    logout: () => { logouts++; },
    localStorage: { getItem: k => (local && k === key ? JSON.stringify(local) : null), setItem() { throw new Error('the lists write nothing to localStorage'); } },
    _fctSessionOver: () => false,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    performance: { now: () => Date.now() },
    crypto: require('crypto').webcrypto,
    TextEncoder,
    _jobNotice: (k, text, o) => { notices.set(k, { text, until: (o && o.until) || '' }); },
    _jobNoticeClear: k => { notices.delete(k); },
    _jobRetryers: [], _jobUnsavedCheckers: [], _jobSignedOutNamers: [], _jobSignoutNote: () => {},
    _supListRenamed: () => {}, _supMergeAsk: () => false, renderCrmListsModal: () => {},
    document: {
      activeElement: focused ? { tagName: focused } : null,
      querySelector: () => null,
      getElementById: id => (id === 'mob-entry-root' ? mobileForm : null),
      addEventListener() {},
      visibilityState: 'visible',
    },
    window: { addEventListener() {} },
    activeTab: tab,
    renderProjectsTab: () => draws.push('projects'),
    renderSupplierTab: () => draws.push('suppliers'),
    renderAllListPanels: () => draws.push('panels'),
    renderMobileEntryForm: () => draws.push('mobile'),
  };
  const code = [
    extractFunction(src, 'apiGetChecked'),
    ...['_jobNow', '_jobElapsed', '_jobNewer', '_jobShown', '_jobJoinNames', '_keepaliveTake'].map(n => extractFunction(src, n)),
    extractListBlock(src),
    // Only the turf page seeds the CRM lists.
    ...(key === 'fct_lists' ? [extractConst(src, '_CRM_LISTS'), extractFunction(src, '_crmSeedLists')] : []),
    extractListsSection(src, key),
    `return {
       loadLists, _redrawAfterListsLoad,
       change: op => _listDo(LISTS_KEY, op),
       get lists() { return lists; },
       get loaded() { return _listsLoaded; },
       get pending() { return _listsRedrawPending; },
       get reads() { return reads(); },
       unsaved: () => _jobUnsavedCheckers.flatMap(f => f()),
     };`,
  ].join('\n');
  stubs.reads = () => reads;
  const api = new Function(...Object.keys(stubs), code)(...Object.values(stubs));
  // Runs the oldest queued retry, as the timer would.
  api.fireRetry = async () => { const t = timers.shift(); if (t) await t.fn(); return t; };
  return { api, puts, posts, timers, draws, notices, logouts: () => logouts };
}

const listsPuts = (P, key = 'fct_lists') => P.puts.filter(p => p.key === key);
const listsPosts = (P, key = 'fct_lists') => P.posts.filter(p => p.key === key);
const turns = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const NEW_HIRE = { op: 'add', list: 'employees', entry: { name: 'New Hire', non_prevailing_rate: 20, prevailing_rate: 40, job_class: '' } };

(async () => {
  console.log('\n[a failed read saves nothing]');
  for (const [label, respond] of [
    ['a 503 from the account check', () => ({ status: 503, body: { error: 'Could not check your access' } })],
    ['a 500',                        () => ({ status: 500, body: { error: 'boom' } })],
    ['a dropped connection',         () => 'network'],
  ]) {
    const P = page({ respond });
    await P.api.loadLists();
    await turns();
    assert(`${label}: nothing of the lists written`, listsPuts(P).length === 0 && listsPosts(P).length === 0,
      JSON.stringify([P.puts, P.posts]));
    assert(`${label}: the page knows it has not loaded`, P.api.loaded === false);
    assert(`${label}: the page still has lists to draw with`,
      Array.isArray(P.api.lists.employees) && Array.isArray(P.api.lists.equipment));
    assert(`${label}: a retry is queued`, P.timers.length === 1 && P.timers[0].ms === 2000,
      JSON.stringify(P.timers.map(t => t.ms)));
  }

  console.log('\n[a failed read does not push an old local copy back]');
  {
    const old = { employees: ['Somebody Who Left'], equipment: [] };
    const P = page({ respond: () => ({ status: 503, body: {} }), local: old });
    await P.api.loadLists();
    await turns();
    assert('the local copy is not written over the server', listsPuts(P).length === 0 && listsPosts(P).length === 0,
      JSON.stringify([P.puts, P.posts]));
    assert('nor shown as the lists', !P.api.lists.employees.some(e => e.name === 'Somebody Who Left'));
  }

  console.log('\n[a change made before the lists have loaded waits for them]');
  {
    let fail = true;
    const P = page({ respond: () => (fail ? { status: 503, body: {} } : { status: 200, body: { value: STORED } }) });
    await P.api.loadLists();
    P.api.change(NEW_HIRE);
    await turns();
    assert('nothing is sent', listsPuts(P).length === 0 && listsPosts(P).length === 0);
    const line = [...P.notices.values()].find(n => /has not loaded/.test(n.text));
    assert('and says so: not saved yet, sent once the list loads, until it is',
      line && /is not saved yet: the list has not loaded from the server\. It is sent once the list loads\./.test(line.text) && line.until === 'land',
      JSON.stringify([...P.notices.values()]));
    assert('the change stays on the page, and leaving asks first', P.api.lists.employees.some(e => e.name === 'New Hire') && P.api.unsaved().length === 1);
    fail = false;
    await P.api.fireRetry();
    await turns();
    const sent = listsPosts(P);
    assert('once the lists load it is sent, as one operation, never the whole lists',
      sent.length === 1 && sent[0].ops.length === 1 && sent[0].ops[0].op === 'add' && sent[0].ops[0].entry.name === 'New Hire' && listsPuts(P).length === 0,
      JSON.stringify(P.posts));
    assert('put on what was read: the roster and the new hire', P.api.lists.employees.length === 4);
    assert('and the line goes', ![...P.notices.values()].some(n => /has not loaded/.test(n.text)));
  }

  console.log('\n[a retry that succeeds finishes the load]');
  {
    let fail = true;
    const P = page({ respond: () => (fail ? { status: 503, body: {} } : { status: 200, body: { value: STORED } }) });
    await P.api.loadLists();
    fail = false;
    await P.api.fireRetry();
    await turns();
    assert('loaded', P.api.loaded === true);
    assert('the real roster is there', P.api.lists.employees.length === 3 && P.api.lists.equipment.length === 2);
    assert('the open project cards are redrawn', P.draws.includes('projects'), JSON.stringify(P.draws));
    assert('an already-seeded blob is not written', listsPuts(P).length === 0 && listsPosts(P).length === 0);
    P.api.change({ op: 'remove', list: 'equipment', match: 'skid steer' });
    await turns();
    const sent = listsPosts(P);
    assert('and a change then goes as its own operation (the rest of the lists untouched)',
      sent.length === 1 && sent[0].ops.length === 1 && sent[0].ops[0].op === 'remove' && listsPuts(P).length === 0, JSON.stringify(P.posts));
  }

  console.log('\n[retries back off, then stop]');
  {
    const P = page({ respond: () => ({ status: 503, body: {} }) });
    await P.api.loadLists();
    const waits = [];
    let t;
    while ((t = await P.api.fireRetry())) waits.push(t.ms);
    assert('2s, 5s, 15s, 30s', JSON.stringify(waits) === JSON.stringify([2000, 5000, 15000, 30000]), JSON.stringify(waits));
    assert('still nothing written', listsPuts(P).length === 0 && listsPosts(P).length === 0);
  }

  console.log('\n[a redraw waits for a field to be let go of]');
  {
    const P = page({ respond: () => ({ status: 200, body: { value: STORED } }), focused: 'INPUT' });
    await P.api.loadLists();
    P.api._redrawAfterListsLoad();
    assert('no redraw while typing', P.draws.length === 0);
    assert('the redraw is left pending for the poll', P.api.pending === true);
  }

  console.log('\n[the phone\'s Daily Entry form]');
  for (const file of ['tracker.html', 'paving.html', 'kiewit-pinetree.html']) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const key = { 'tracker.html': 'fct_lists', 'paving.html': 'fct_paving_lists', 'kiewit-pinetree.html': 'fct_kiewit_lists' }[file];
    {
      const P = page({ src, key, tab: 'mob-entry', mobileForm: { dataset: {} }, respond: () => ({ status: 200, body: { value: STORED } }) });
      await P.api.loadLists();
      P.api._redrawAfterListsLoad();
      assert(`${file}: drawn with no crew to pick, it is redrawn once the lists arrive`, P.draws.includes('mobile'), JSON.stringify(P.draws));
    }
    {
      const P = page({ src, key, tab: 'mob-entry', mobileForm: { dataset: { touched: '1' } }, respond: () => ({ status: 200, body: { value: STORED } }) });
      await P.api.loadLists();
      P.api._redrawAfterListsLoad();
      assert(`${file}: but not over something already entered in it`, !P.draws.includes('mobile'), JSON.stringify(P.draws));
    }
    const form = extractFunction(src, 'renderMobileEntryForm');
    assert(`${file}: each fresh draw clears the mark, and an edit sets it`,
      /delete el\.dataset\.touched;/.test(form) && /addEventListener\('input', touched\)/.test(form) && /addEventListener\('change', touched\)/.test(form)
        && form.indexOf('delete el.dataset.touched') > form.indexOf('el.innerHTML = `'));
    assert(`${file}: repeating the last entry sets it too`,
      /form\.dataset\.touched = '1'/.test(extractFunction(src, 'mobRepeatLastEntry')));
  }

  console.log('\n[an answered read behaves as before]');
  {
    const P = page({ respond: () => ({ status: 200, body: { value: STORED } }) });
    await P.api.loadLists();
    await turns();
    assert('loaded', P.api.loaded === true);
    assert('employees kept, rates and all',
      P.api.lists.employees[0].prevailing_rate === 52.1 && P.api.lists.employees[0].job_class === 'Foreman');
    assert('nothing written for a blob already seeded', listsPuts(P).length === 0 && listsPosts(P).length === 0);
    // (The page copy is drawn after the read's own turn: a zero-delay timer.)
    assert('no retry queued', P.timers.every(t => t.ms === 0), JSON.stringify(P.timers.map(t => t.ms)));
  }
  {
    const unseeded = { ...STORED };
    delete unseeded._crm_lists_seeded;
    const P = page({ respond: () => ({ status: 200, body: { value: unseeded } }) });
    await P.api.loadLists();
    await turns();
    const sent = listsPosts(P);
    assert('an unseeded blob that WAS read is seeded once, as one seed operation', sent.length === 1 && sent[0].ops.length === 1 && sent[0].ops[0].op === 'seed',
      JSON.stringify(P.posts));
    assert('which names the CRM lists alone: the roster and equipment are never sent',
      sent[0] && Object.keys(sent[0].ops[0].lists).every(k => /^crm_/.test(k)) && listsPuts(P).length === 0);
    assert('and the CRM lists are filled on the page, the roster kept', P.api.lists.crm_sources.length > 0 && P.api.lists.employees.length === 3);
  }
  {
    // A company whose server has never held lists: this browser's own old
    // copy is no longer carried over (it could be months old); the first
    // change made creates the record.
    const old = { employees: ['Allen Strick'], equipment: [{ name: 'Skid Steer', unit_cost: 40 }] };
    const P = page({ respond: () => ({ status: 200, body: { value: null } }), local: old });
    await P.api.loadLists();
    await turns();
    assert('the server answering "none": loaded, empty, and this browser\'s old copy neither shown nor written',
      P.api.loaded === true && P.api.lists.employees.length === 0 && listsPuts(P).length === 0
        && !listsPosts(P).some(p => p.ops.some(o => o.op !== 'seed')), JSON.stringify([P.puts, P.posts]));
  }
  {
    const P = page({ respond: () => ({ status: 200, body: { value: { employees: ['Legacy Name'] } } }) });
    await P.api.loadLists();
    assert('string employees are still migrated',
      P.api.lists.employees[0].name === 'Legacy Name' && P.api.lists.employees[0].non_prevailing_rate === 0);
  }

  console.log('\n[a 401 signs out and saves nothing]');
  {
    const P = page({ respond: () => ({ status: 401, body: {} }) });
    await P.api.loadLists();
    await turns();
    assert('signed out', P.logouts() === 1);
    assert('nothing written', listsPuts(P).length === 0 && listsPosts(P).length === 0);
  }

  console.log('\n[paving and kiewit: the same guard on their own lists]');
  for (const [file, key] of [['paving.html', 'fct_paving_lists'], ['kiewit-pinetree.html', 'fct_kiewit_lists']]) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const written = P => listsPuts(P, key).length + listsPosts(P, key).length;
    {
      const P = page({ src, key, respond: () => ({ status: 503, body: {} }), local: { employees: ['Somebody Who Left'] } });
      await P.api.loadLists();
      await turns();
      assert(`${file}: a failed read pushes no old copy`, written(P) === 0, JSON.stringify([P.puts, P.posts]));
      assert(`${file}: not loaded, retry queued`, P.api.loaded === false && P.timers.length === 1 && P.timers[0].ms === 2000);
      P.api.change(NEW_HIRE);
      await turns();
      assert(`${file}: a change before the load is not sent, and its line says it waits`, written(P) === 0
        && [...P.notices.values()].some(n => /has not loaded/.test(n.text) && n.until === 'land'));
    }
    {
      let fail = true;
      const P = page({ src, key, respond: () => (fail ? { status: 503, body: {} } : { status: 200, body: { value: STORED } }) });
      await P.api.loadLists();
      fail = false;
      await P.api.fireRetry();
      await turns();
      assert(`${file}: the retry finishes the load and redraws`, P.api.loaded === true && P.api.lists.employees.length === 3 && P.draws.includes('projects'));
      P.api.change(NEW_HIRE);
      await turns();
      assert(`${file}: then a change goes as one operation`, listsPosts(P, key).length === 1 && listsPosts(P, key)[0].ops.length === 1 && listsPuts(P, key).length === 0);
    }
    {
      const P = page({ src, key, respond: () => ({ status: 200, body: { value: null } }), local: { employees: ['Allen Strick'] } });
      await P.api.loadLists();
      await turns();
      assert(`${file}: a server that has never held lists: loaded, the local copy neither shown nor written`,
        written(P) === 0 && P.api.loaded === true && P.api.lists.employees.length === 0);
    }
  }

  console.log('\n[one read of the lists at a time]');
  for (const [file, key] of [['tracker.html', 'fct_lists'], ['paving.html', 'fct_paving_lists'], ['kiewit-pinetree.html', 'fct_kiewit_lists']]) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    // The first read hangs; the second would answer at once with older lists.
    const answers = [];
    const OLDER = { ...STORED, employees: STORED.employees.slice(0, 1) };
    let n = 0;
    const P = page({ src, key, respond: () => (n++ === 0
      ? new Promise(resolve => answers.push(() => resolve({ status: 200, body: { value: STORED } })))
      : { status: 200, body: { value: OLDER } }) });
    const first = P.api.loadLists();            // the page's own load, slow to answer
    const second = P.api.loadLists();           // the poll, a minute on
    await Promise.resolve();
    assert(`${file}: a second load waits for the read under way`, P.api.reads === 1, `${P.api.reads} reads`);
    answers.shift()();
    await Promise.all([first, second]);
    assert(`${file}: and both see that one read's lists`, P.api.loaded === true && P.api.lists.employees.length === 3,
      `${P.api.lists.employees.length} employees`);
    await P.api.loadLists();
    assert(`${file}: once it has answered, a new load reads again`, P.api.reads === 2);
  }

  /* ───────────────────────────────────────────────────────────────────────
     2. The server
     ─────────────────────────────────────────────────────────────────────── */

  // G5 changed this stand-in: the saves below are sent as a page of build 8
  // sends them, on the version they read, so it also answers the read with
  // the version (job-version.js readVersioned) and the write on it.
  const db = { value: null, exists: false, version: '2026-12-01T00:00:00.000001Z', n: 1 };
  const nextVersion = () => `2026-12-01T00:00:00.${String(++db.n).padStart(6, '0')}Z`;
  const orig = Module._load;
  Module._load = function (req, parent) {
    if (req === '@neondatabase/serverless') {
      return { neon: () => (strings, ...vals) => {
        // A statement may open with a comment (-- ...) saying what it is.
        const q = strings.join(' ').replace(/--[^\n]*(\n|$)/g, ' ').replace(/\s+/g, ' ').trim();
        if (/^SELECT value, updated_at FROM app_data/.test(q)) {
          return Promise.resolve(db.exists ? [{ value: db.value, updated_at: new Date() }] : []);
        }
        if (/^SELECT value FROM app_data/.test(q)) {
          return Promise.resolve(db.exists ? [{ value: db.value }] : []);
        }
        if (/^SELECT value, to_char\(updated_at/.test(q)) {
          return Promise.resolve(db.exists ? [{ value: db.value, version: db.version }] : []);
        }
        if (/^UPDATE app_data SET value = , updated_at = GREATEST/.test(q)) {
          if (!db.exists || vals[2] !== db.version) return Promise.resolve([]);
          db.value = JSON.parse(vals[0]);
          db.version = nextVersion();
          return Promise.resolve([{ version: db.version }]);
        }
        if (/^INSERT INTO app_data .* ON CONFLICT \(key\) DO NOTHING/.test(q)) {
          if (db.exists) return Promise.resolve([]);
          db.value = JSON.parse(vals[1]);
          db.exists = true;
          db.version = nextVersion();
          return Promise.resolve([{ version: db.version }]);
        }
        if (/^INSERT INTO app_data/.test(q)) {
          db.value = JSON.parse(vals[1]);
          db.exists = true;
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      }};
    }
    if (req === '../lib/auth' && parent && parent.filename.includes('data')) {
      return {
        requireAuth: async () => ({ companyCode: 'ACME', isPlatformAdmin: true, userId: 1, username: 'tester' }),
        hasDivisionAccess: () => true,
        hasAnyDivisionAccess: () => true,
        divisionForKey: () => null,
        isSharedKey: () => true,
        isCrossDivisionKey: () => false,
        isIcQuarryReadOnlyGet: () => false,
        CROSS_DIVISION_CONTRIBUTORS: [],
        // A platform admin (requireAuth above) sets job money and the lists'
        // rates in every division (a save below level 3 keeps them as
        // stored: scripts/test-lists-merge-sql.js).
        mayPriceBid: () => true,
        mayEditBid: () => true,
        isSalesIn: () => false,
      };
    }
    if (req === '../lib/sync-normalized' && parent && parent.filename.includes('data')) {
      return { syncForKey: async () => {} };
    }
    return orig.apply(this, arguments);
  };
  const handler = require(path.join(ROOT, 'api', 'data', '[key].js'));
  Module._load = orig;

  // As a page of build 8 saves a list whole: on the version it read; with
  // `base: null`, naming none (made only where there is none yet); `rev`
  // the build the page names.
  const put = (key, value, query = {}, { base = db.version, rev = '8' } = {}) => new Promise(resolve => {
    const req = { method: 'PUT', query: { key, ...query }, headers: rev === null ? {} : { 'x-fct-page-rev': rev },
      body: base === null ? { value } : { value, baseVersion: base } };
    const res = {
      setHeader() {}, status(c) { this._c = c; return this; },
      json(o) { resolve({ code: this._c || 200, body: o }); },
      end() { resolve({ code: this._c || 200, body: null }); },
    };
    handler(req, res);
  });
  const store = v => { db.value = JSON.parse(JSON.stringify(v)); db.exists = v !== null; };

  // Exactly what the page saved after a failed read: every list empty, the
  // CRM lists seeded, the marker set.
  const WIPE = {
    field_types: [], employees: [], job_classes: [], equipment: [], suppliers: [], infill_types: [],
    cost_codes: [], crm_contact_types: ['Athletic Director'], crm_org_types: ['School District'],
    crm_field_types: ['Football'], crm_turf_products: [], crm_sources: ['Referral'],
    crm_loss_reasons: ['Price'], crm_lead_contacts: [], _crm_lists_seeded: true,
  };

  console.log('\n[the server refuses to empty a list]');
  {
    store(STORED);
    const r = await put('fct_lists', WIPE);
    assert('the wipe is refused with 409', r.code === 409, JSON.stringify(r));
    assert('the stored roster survives', db.value.employees.length === 3 && db.value.equipment.length === 2);
    assert('the refusal names the lists', /employees \(3\)/.test(r.body.detail) && /equipment \(2\)/.test(r.body.detail),
      r.body && r.body.detail);
  }
  {
    store(STORED);
    const next = { ...STORED };
    delete next.employees;
    const r = await put('fct_lists', next);
    assert('dropping a list outright is refused too', r.code === 409, JSON.stringify(r));
  }
  {
    store(STORED);
    const r = await put('fct_lists', null);
    assert('so is saving null over the lists', r.code === 409, JSON.stringify(r));
  }
  for (const key of ['fct_paving_lists', 'fct_kiewit_lists']) {
    store(STORED);
    const r = await put(key, WIPE);
    assert(`${key} is guarded the same way`, r.code === 409, JSON.stringify(r));
  }

  console.log('\n[ordinary saves still land]');
  {
    store(STORED);
    const r = await put('fct_lists', { ...STORED, employees: STORED.employees.slice(0, 2) });
    assert('removing one employee', r.code === 200, JSON.stringify(r));
    assert('is stored', db.value.employees.length === 2);
  }
  {
    store({ ...STORED, employees: [STORED.employees[0]] });
    const r = await put('fct_lists', { ...STORED, employees: [] });
    assert('removing the last one', r.code === 200, JSON.stringify(r));
  }
  {
    store(STORED);
    const r = await put('fct_lists', { ...STORED, crm_sources: ['Referral'] });
    assert('adding a list the stored blob did not have', r.code === 200, JSON.stringify(r));
  }
  {
    store(null);
    const r = await put('fct_lists', WIPE, {}, { base: null });
    assert('the first save of a new company', r.code === 200, JSON.stringify(r));
  }
  {
    store(STORED);
    const r = await put('fct_lists', WIPE, { force: '1' });
    assert('a deliberate wipe with ?force=1', r.code === 200, JSON.stringify(r));
  }
  {
    store({ people: ['a', 'b'] });
    const r = await put('fct_presence', { people: [] }, {}, { base: null });
    assert('other object blobs are left alone', r.code === 200, JSON.stringify(r));
  }

  console.log('\n[G5: a tab still running a page before build 8 is refused before the guard]');
  {
    store(STORED);
    const before = JSON.stringify(db.value);
    const RELOAD = 'This page is out of date, so the change was not saved. Reload the page, then make the change again.';
    const wipe = await put('fct_lists', WIPE, {}, { base: null, rev: null });
    const one = await put('fct_lists', { ...STORED, employees: STORED.employees.slice(0, 2) }, {}, { base: null, rev: '7' });
    assert('its wipe, and its ordinary save, are refused with the reload line; nothing written',
      [wipe, one].every(r => r.code === 409 && r.body.error === 'Reload' && r.body.detail === RELOAD) && JSON.stringify(db.value) === before,
      JSON.stringify([wipe, one]));
    const made = await put('fct_lists', STORED, {}, { base: null });
    assert('a save of build 8 that names no version, over a stored list: Conflict, nothing written',
      made.code === 409 && made.body.error === 'Conflict' && JSON.stringify(db.value) === before, JSON.stringify(made));
  }

  /* ───────────────────────────────────────────────────────────────────────
     3. The empty box
     ─────────────────────────────────────────────────────────────────────── */

  console.log('\n[an empty list shows its placeholder]');
  {
    // :empty only matches an element with no text at all, whitespace
    // included, so the map must sit flush against both tags.
    const opens = SRC.match(/<div class="assign-list[^"]*">\$\{lists\.(employees|equipment)\.map\(/g) || [];
    assert('both lists open flush against the div', opens.length === 2, JSON.stringify(opens));
    const closes = SRC.match(/<\/label>`\)\.join\(''\)\}<\/div>/g) || [];
    assert('and close flush against it', closes.length >= 2, String(closes.length));
    assert('an unloaded list says so', /\.assign-list\.assign-list-unloaded:empty::after\s*\{\s*content:/.test(SRC));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
