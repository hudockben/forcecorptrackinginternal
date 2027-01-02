#!/usr/bin/env node
'use strict';
/**
 * The turn ledger (sharing, PR 2): every answer records what it drew on.
 * api/lib/mathis-share.js, and the places that key their own returns: the
 * data engine (api/lib/mathis-data/engine.js runQuery), the job files
 * (api/lib/mathis-vault.js run), folders and files by name
 * (api/lib/mathis-browse.js run), the other tools (api/lib/mathis-tools.js
 * runTool) and the question endpoint (api/ai/mathis.js).
 *
 * Run: node scripts/test-mathis-turn-sources.js
 *
 * What it holds the ledger to:
 *   1. Every tool declares its keys. The names are read from runTool's own
 *      dispatch, the toolsFor grid and the action registry; a tool added
 *      without keys fails here (and records owner-only until it has them).
 *   2. Every return of runQuery and the job-file read carries `used`, read
 *      from their source, so a branch added later without keys fails here;
 *      browse and runTool key everything at one exit.
 *   3. Every error branch is keyed, with the expected prefixes.
 *   4. A key records only what the owner held when the turn ran (nn:, and
 *      only:<owner> for the library or a document they could not open).
 *   5. Fail closed: no `used`, an empty one outside USED_EMPTY_OK, or a key
 *      builder that throws, make that call (or message) owner-only, and
 *      never change a model request or what the browser is sent.
 *   6. The dataset differential: logins of the same reach and tier, the
 *      same tier with different tabs included, get the same rows from
 *      every dataset except the three that say they are shaped by the asker
 *      (employee_directory, change_orders, intercompany_billing), and from
 *      those too when the keys they record for the asker are the same; no
 *      loader binds the asker. The intercompany list records the levels
 *      that decided which entries' money it showed: tier:intercompany:full
 *      alone when Intercompany level 3 is held, else icvia:<division>:full
 *      for each of Trucking and Dust Control held at level 3 (from any
 *      other dataset an icvia: key is only:<owner>); the pool
 *      mixes levels across its three divisions. The figures record their
 *      level only where they differ by it (dust, intercompany).
 *   7. DIGEST_PARTS says exactly which parts each login's job digest has.
 *   8. DIVISION_WORDS names every division by every label the app uses.
 *   9. Writes only: the model and the browser never see a key, and a
 *      preview deploy writes none.
 *
 * No database, no network, no model: SQL is a stub (a fixture world built
 * from each statement's own column list), the model is scripted. Every
 * fixture is invented (Sample Job 1, Sample Crew 1, logins asker-*).
 */

const fs   = require('fs');
const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test/test';
process.env.JWT_SECRET   = process.env.JWT_SECRET   || 'test-secret-for-turn-sources';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
delete process.env.VERCEL_ENV;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined && detail !== '' ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : ''}`); }
}
const section = t => console.log(`\n══════════ ${t} ══════════`);
const REAL_ERROR = console.error;
async function quiet(fn) {
  console.error = () => {};
  try { return await fn(); } finally { console.error = REAL_ERROR; }
}
async function part(name, fn) {
  try { await fn(); } catch (e) { assert(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e)); }
}

// ── The fixture world: every SELECT answered from its own column list ────

const COMPANY = 'ZZTEST';
const DIV_KEYS = ['turf', 'dust', 'paving', 'kiewit', 'mansio', 'trucking', 'quarry', 'quarry_sales', 'intercompany', 'executive',
  'scheduler', 'payroll', 'fuel_admin', 'fuel', 'timesheet', 'driver', 'purchase_orders', 'safety'];
function splitTop(s) {
  const out = []; let d = 0, cur = '', q = false;
  for (const ch of s) {
    if (ch === "'") q = !q;
    if (!q && ch === '(') d++;
    if (!q && ch === ')') d--;
    if (!q && d === 0 && ch === ',') { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map(x => x.trim());
}
function columnsOf(text) {
  const at = text.search(/\bSELECT\s/i);
  if (at < 0) return null;
  const body = text.slice(at + 6);
  let d = 0, q = false, end = -1;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "'") q = !q;
    if (q) continue;
    if (ch === '(') d++; else if (ch === ')') d--;
    else if (d === 0 && /^\sFROM\s/i.test(body.slice(i, i + 6))) { end = i; break; }
  }
  if (end < 0) return null;
  const list = body.slice(0, end).replace(/^\s*DISTINCT\s+(ON\s*\([^)]*\)\s*)?/i, '');
  return splitTop(list).map(c => {
    const as = /\bAS\s+("?)([A-Za-z_][A-Za-z0-9_]*)\1\s*$/i.exec(c);
    if (as) return as[2];
    const id = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(c);
    return id ? id[1] : c;
  });
}
function valueFor(col, i, scope) {
  const c = col.toLowerCase();
  const div = scope.divisions.length ? scope.divisions[i % scope.divisions.length] : 'turf';
  const n = i % 3 + 1;
  if (c === 'division' || c === 'home_division') return div;
  if (c === 'company_code') return scope.company;
  if (c === 'project_id' || c === 'job_id') return `${div}-${(i % 2) + 1}`;
  if (c === 'id' || /_id$/.test(c) || c === 'doc_id') return i + 1;
  if (/^(is_|has_)|submitted|archived|completed|drew|moves_between|^active$|^signed$/.test(c)) return i % 2 === 0;
  if (c === 'model_year' || c === 'year') return 2024;
  if (/date|_at$|^day$|week_of|^posted$|^added$|^updated$/.test(c)) return `2026-12-${String(1 + (i % 9)).padStart(2, '0')}`;
  if (/(^|_)(start|end)(_time)?$|time$/.test(c)) return i % 2 ? '07:00' : '15:30';
  if (/hours|qty|quantity|loads|tons|gallons|mileage|rate|cost|amount|price|total|size|count|^n$|fee|miles|pct|percent|bytes|_num$|number$|^v$|tickets|units|odometer|reading|weight|yards|^seq$|sort_order/.test(c)) return (i + 1) * 10;
  if (c === 'username' || /_user(name)?$/.test(c) || c === 'uploaded_by' || c === 'created_by' || c === 'author_user') return `crew${n}`;
  if (c === 'status') return 'Open';
  if (c === 'splits' || c === 'value' || c === 'list') return null;
  return `Sample ${col} ${n}`;
}
function scopeOf(values) {
  const divisions = [];
  for (const v of values) {
    if (Array.isArray(v)) for (const x of v) if (DIV_KEYS.includes(x) && !divisions.includes(x)) divisions.push(x);
    if (typeof v === 'string' && DIV_KEYS.includes(v) && !divisions.includes(v)) divisions.push(v);
  }
  return { divisions, company: COMPANY };
}
function project(d, n) {
  return {
    id: `${d}-${n}`, 'project-name': `Sample Job ${n}`, 'job-number': `${d.slice(0, 2).toUpperCase()}-10${n}`,
    status: 'In Progress', 'contract-value': 100000 * n, 'start-date': '2026-10-01', 'target-completion': '2027-03-01',
    pm: 'Sample PM', client: 'Sample Client', superintendent: 'Sample Super', gc: 'Sample GC', location: 'Sample Town',
    bidItems: [
      { cost_code: '100', sub_code: 'A', description: 'Sample line A', unit: 'SY', quantity: 1000, unit_cost: 5,
        start_date: '2026-11-01', target_date: '2026-12-20', status: 'Active',
        change_orders: [{ qty_delta: 50, date: '2026-12-02', note: 'CO #1 sample' }, { qty_delta: -20, date: '2026-12-05', note: 'Sample trim' }] },
      { cost_code: '200', sub_code: 'B', description: 'Sample line B', unit: 'TON', quantity: 400, unit_cost: 20,
        start_date: '2026-11-10', target_date: '2026-12-30', status: 'Active' },
    ],
    'contract-cos': [{ number: 'CO-1', date: '2026-12-03', amount: 5000, note: 'Sample contract change' }],
    invoices: [{ number: 'INV-1', date: '2026-12-01', amount: 20000, retention: 1000, status: 'Sent' }],
    'contract-years': { years: [{ year: '2026', amount: 40000 * n }], rest: '2027' },
    trucks: [], documents: [], procurement: [{ item: 'Sample item', status: 'Ordered', date: '2026-12-01' }],
  };
}
const SINK = i => ({
  id: i + 1, name: `Sample Name ${i + 1}`, title: `Sample Title ${i + 1}`, date: `2026-12-0${i + 1}`, work_date: `2026-12-0${i + 1}`,
  actual_date: `2026-12-0${i + 1}`, start_date: '2026-12-01', end_date: '2026-12-09', created_at: '2026-12-01T12:00:00Z', updated_at: '2026-12-02T12:00:00Z',
  division: 'turf', project_id: `turf-${(i % 2) + 1}`, projectId: `turf-${(i % 2) + 1}`, job: 'Sample Job 1', job_name: 'Sample Job 1', jobName: 'Sample Job 1', project: 'Sample Job 1',
  company: `Sample Co ${i + 1}`, companyName: `Sample Co ${i + 1}`, contact: 'Sample Contact', customer: `Sample Customer ${i + 1}`,
  material: 'Sample Stone', product: 'Sample Stone', tons: 10 * (i + 1), qty: 10, quantity: 10, amount: 1000, total: 1000, rate: 10, price: 10,
  hours: 8, loads: 2, status: 'Open', stage: 'Lead', value: 50000, notes: 'Sample note', note: 'Sample note', description: 'Sample description',
  employee: `Sample Crew ${i + 1}`, driver: `Sample Driver ${i + 1}`, truck: `T-${i + 1}`, unit: `U-${i + 1}`, equipment: `Sample Loader ${i + 1}`,
  cost_code: '100', sub_code: 'A', phone: '555-0100', email: `sample${i + 1}@example.invalid`, type: 'Sample', kind: 'Sample', source: 'Sample',
  job_class: 'Operator', first: 'Sample', last: `Person ${i + 1}`, firstName: 'Sample', lastName: `Person ${i + 1}`,
});
const JOB_BLOBS = { fct_projects: 'turf', fct_paving_projects: 'paving', fct_kiewit_projects: 'kiewit', fct_mansio_projects: 'mansio' };
function blobFor(rawKey) {
  const key = rawKey.split(':').slice(1).join(':');
  if (JOB_BLOBS[key]) return [project(JOB_BLOBS[key], 1), project(JOB_BLOBS[key], 2)];
  if (key === 'fct_projects_index') return { ids: ['turf-1', 'turf-2'], archived: ['turf-9'] };
  const one = /^fct_(?:(paving|kiewit|mansio)_)?project_(.+)$/.exec(key);
  if (one) {
    const d = one[1] || 'turf';
    const n = Number(String(one[2]).split('-').pop()) || 1;
    return Object.assign(project(d, n), { id: one[2] }, n === 9 ? { archived: true, 'project-name': 'Sample Old Job 9' } : {});
  }
  if (/_index$/.test(key)) return null;
  if (/^fct(_paving|_kiewit|_mansio)?_lists$/.test(key)) {
    return {
      employees: [{ name: 'Sample Crew 1', job_class: 'Operator', prevailing_rate: 40, non_prevailing_rate: 30 },
        { name: 'Sample Crew 2', job_class: 'Laborer', prevailing_rate: 30, non_prevailing_rate: 20 }],
      equipment: [{ name: 'Sample Loader 1', unit_cost: 100 }, { name: 'Sample Roller 2', unit_cost: 80 }],
      suppliers: ['Sample Supplier 1'],
    };
  }
  if (key === 'fct_scheduler_assignments') {
    return { assignments: { '2026-12-01': [
      { resource: 'Sample Crew 1', kind: 'person', division: 'turf', jobId: 'turf-1', jobName: 'Sample Job 1', costCode: '100' },
      { resource: 'Sample Loader 1', kind: 'equipment', op: 'Sample Crew 2', division: 'paving', jobId: 'paving-1', jobName: 'Sample Job 1', costCode: '200' },
    ] } };
  }
  if (/^fct_trucking(_labor)?_schedule$/.test(key)) return null;
  // The intercompany list: an entry from each sending division's books and
  // one from neither, so each division's level 3 is shown its own entries'
  // money and not the others' (mathis-data/divisions.js intercompany_billing).
  if (key === 'fct_intercompany_billing_entries') {
    return [
      { id: 'ic-1', source: 'trucking', source_id: 'tr-1', company_name: 'Sample Co 1', customer: 'Sample Customer 1', actual_date: '2026-12-02',
        total_hours: 8, total: 1100, haul_fee: 110, driver: 'Sample Driver 1' },
      { id: 'ic-2', source: 'dust', source_id: 'dc-1', company_name: 'Sample Co 2', customer: 'Sample Customer 2', actual_date: '2026-12-03',
        total_hours: 4, total: 2200, v1_total: 200, v2_total: 0, gallons_ub: 20, driver: 'Sample Driver 2', invoice_sent_date: '2026-12-04' },
      { id: 'ic-3', source: 'dust-other-billing', source_id: 'ob-1', company_name: 'Sample Co 2', customer: 'Sample Customer 3', actual_date: '2026-12-05', total: 3300 },
      { id: 'ic-4', source: 'Sample', source_id: 'x-1', company_name: 'Sample Co 3', customer: 'Sample Customer 4', actual_date: '2026-12-06', total: 4400 },
    ];
  }
  // The companies on the Intercompany page: one enrolled for Dust Control
  // and named as a Dust Tracking line's customer here (the stub's company
  // column), so below level 3 the dust figures leave that line's money out
  // (api/lib/ic-enrolment.js).
  if (key === 'fct_intercompany_companies') return [{ id: 'co-1', name: 'Sample company 1', divisions: ['dust'] }];
  if (/conschedule_/.test(key)) {
    return { rows: [
      { kind: 'task', id: 'r1', code: '100', subcode: 'A', description: 'Sample task', start: '2026-12-01', end: '2026-12-10', pct: 50, status: 'In Progress' },
      { kind: 'milestone', id: 'r2', description: 'Sample milestone', start: '2026-12-15', end: '2026-12-15' },
    ] };
  }
  return [SINK(0), SINK(1), SINK(2)];
}
function appData(text, values) {
  if (/jsonb_typeof/.test(text)) {
    const field = values.find(v => typeof v === 'string' && !v.includes(':'));
    const keys = values.find(v => Array.isArray(v)) || [];
    return keys.map(k => ({ key: k, kind: 'object', list: field === 'suppliers' ? ['Sample Supplier 1', 'Sample Supplier 2']
      : [{ name: 'Sample Crew 1', job_class: 'Operator', prevailing_rate: 40, non_prevailing_rate: 30 }, { name: 'Sample Crew 2', job_class: 'Laborer' }] }));
  }
  if (/WHERE key = ANY/.test(text)) {
    const keys = values.find(v => Array.isArray(v)) || [];
    return keys.map(k => ({ key: k, value: blobFor(k) })).filter(r => r.value != null);
  }
  const k = values.find(v => typeof v === 'string' && v.includes(':'));
  const v = k ? blobFor(k) : null;
  return v == null ? [] : [{ value: v }];
}
/** A fresh world: its sql, every value bound into it, and a way to make it fail. */
function makeWorld(o = {}) {
  const bound = [];
  const statements = [];
  function answer(text, values) {
    statements.push(text);
    for (const v of values) bound.push(v);
    if (o.fail && o.fail.test(text)) throw new Error('connection lost');
    if (/^\s*(INSERT|UPDATE|DELETE|WITH)/i.test(text)) return [];
    if (/FROM app_data/i.test(text)) return appData(text, values);
    if (o.empty) return [];
    const cols = columnsOf(text);
    if (!cols) return [];
    const scope = scopeOf(values);
    const rows = [];
    for (let i = 0; i < 4; i++) {
      const r = {};
      for (const c of cols) r[c] = valueFor(c, i, scope);
      rows.push(r);
    }
    return rows;
  }
  const run = (text, values) => { try { return Promise.resolve(answer(text, values)); } catch (e) { return Promise.reject(e); } };
  const sql = (strings, ...values) => (typeof strings === 'string'
    ? run(strings.replace(/\s+/g, ' ').trim(), values[0] || [])
    : run(strings.join('?').replace(/\s+/g, ' ').trim(), values));
  sql.query = (text, values) => run(String(text).replace(/\s+/g, ' ').trim(), values || []);
  sql.transaction = qs => Promise.all(qs);
  return { sql, bound, statements };
}

// ── The question endpoint's database and model ───────────────────────────

const ep = { login: null, history: [], threadOwned: false, writes: [], fail: null, all: [], onWriteStore: null };
function endpointSql() {
  const world = makeWorld();
  const fn = (strings, ...values) => {
    if (typeof strings === 'string') return world.sql(strings, ...values);
    const text = strings.join('?');
    ep.all.push({ text, values });
    if (ep.fail && ep.fail.test(text)) return Promise.reject(new Error('connection lost'));
    if (/FROM\s+users u\s+JOIN\s+companies c/.test(text)) {
      const L = ep.login;
      return Promise.resolve(L ? [{ division_roles: L.divisionRoles, divisions: null, role: L.role, is_platform_admin: Boolean(L.isPlatformAdmin),
        company_code: COMPANY, allowed_divisions: null }] : []);
    }
    if (/INSERT INTO mathis_usage/.test(text)) return Promise.resolve([{ turns: 1 }]);
    if (/INSERT INTO mathis_threads/.test(text)) return Promise.resolve([{ id: '501' }]);
    if (/SELECT id FROM mathis_threads/.test(text)) return Promise.resolve(ep.threadOwned ? [{ id: values[0] }] : []);
    if (/SELECT (id, )?role, content FROM mathis_messages/.test(text)) {
      return Promise.resolve(ep.history.slice().reverse().map(m => Object.assign({}, m)));
    }
    // The keys of a conversation, read back since sharing PR 3 (the owner's
    // earlier answers checked before they are replayed): the history's
    // messages, each as a server from before the ledger wrote it (no turn
    // number, no keys, no mark), so each is shown and replayed in full.
    if (/^\s*SELECT\b/.test(text) && /mathis_turn_sources/.test(text)) {
      return Promise.resolve(ep.history.filter(m => m.id != null).map(m => ({ id: String(m.id), role: m.role, turn_no: null,
        sources_recorded: false, access_mark: null, ref: null, source_key: null, fields: null, parts: null })));
    }
    if (/mathis_turn_sources/.test(text) || (/WITH t AS/.test(text) && /mathis_messages/.test(text))) {
      ep.writes.push({ text, values });
      return Promise.resolve([{ question_id: '9001', answer_id: '9002' }]);
    }
    if (/INSERT INTO mathis_messages/.test(text)) { ep.writes.push({ text, values, old: true }); return Promise.resolve([{ id: '9001' }]); }
    if (/mathis_|change_cards|mathis_actions/.test(text)) return Promise.resolve([]);
    return world.sql(strings, ...values);
  };
  fn.transaction = qs => Promise.all(qs);
  fn.query = world.sql.query;
  return fn;
}
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = { id: neonPath, filename: neonPath, loaded: true, exports: { neon: () => endpointSql() } };

const modelCalls = [];
let modelScript = null;
let onModelCall = null;
function* modelEvents(turn) {
  yield { type: 'message_start', message: {} };
  let index = 0;
  if (turn.text) {
    yield { type: 'content_block_start', index, content_block: { type: 'text' } };
    yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: turn.text } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  for (const t of turn.tools || []) {
    yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `tu_${index}`, name: t.name } };
    yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(t.input || {}) } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  yield { type: 'message_delta', delta: { stop_reason: turn.stop || 'end_turn' } };
  yield { type: 'message_stop' };
}
function FakeAnthropic() {
  this.messages = {
    create: body => {
      // A new chat's title on the live site (part 2): answered apart, so the
      // answer's calls keep their numbers.
      if (body && body.model === 'claude-haiku-5-5') return Promise.resolve({ content: [{ type: 'text', text: 'Sample title' }] });
      const i = modelCalls.length;
      modelCalls.push(JSON.parse(JSON.stringify(body)));
      if (onModelCall) onModelCall(i);
      const turn = (modelScript && modelScript[i]) || { text: 'Hello there.', stop: 'end_turn' };
      const gen = modelEvents(turn);
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
const sdkPath = require.resolve('@anthropic-ai/sdk');
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const jwt      = require('jsonwebtoken');
let share = null;
let shareLoadError = null;
try { share = require(root('api/lib/mathis-share.js')); } catch (e) { shareLoadError = e; share = null; }
const auth     = require(root('api/lib/auth.js'));
const mctx     = require(root('api/lib/mathis-context.js'));
const data     = require(root('api/lib/mathis-data'));
const engine   = data.engine;
const tools_   = require(root('api/lib/mathis-tools.js'));
const vault    = require(root('api/lib/mathis-vault.js'));
const gate     = require(root('api/lib/vault-gate.js'));
const browse   = require(root('api/lib/mathis-browse.js'));
// The plan tools (plan review): on an older checkout they are missing, and
// the checks that need them fail rather than the whole file.
let planTools = null;
try { planTools = require(root('api/lib/mathis-plan-tools.js')); } catch { planTools = null; }
const library  = require(root('api/lib/mathis-library.js'));
const digests  = require(root('api/lib/mathis-digests.js'));
const actions_ = require(root('api/lib/mathis-actions'));
const help_    = require(root('api/lib/mathis-help.js'));
const askApi   = require(root('api/ai/mathis.js'));
let SHORT = null;
try { SHORT = require(root('api/ai/mathis-module.js')).SHORT || null; } catch { SHORT = null; }

// ── Logins (invented ids and names, distinctive so a bound one is found) ─

let nextId = 900000;
function login(roles, over = {}) {
  const id = ++nextId;
  return Object.assign({ userId: id, username: `asker-${id}-q1x`, name: `Asker ${id}`, companyCode: COMPANY, role: 'level1',
    divisionRoles: roles, allowedDivisions: [], isPlatformAdmin: false }, over);
}
const tokenOf = L => jwt.sign({ userId: L.userId, username: L.username, name: L.name, companyCode: COMPANY, role: L.role,
  divisionRoles: L.divisionRoles, isPlatformAdmin: Boolean(L.isPlatformAdmin) }, process.env.JWT_SECRET);
const ctxOf = (L, o = {}) => Object.assign({ sql: makeWorld(o.world).sql, companyCode: COMPANY, authz: L, division: null,
  previews: true, browses: true }, o.c || {});
const keysOf = out => (out && Array.isArray(out.used) ? out.used.map(k => (typeof k === 'string' ? k : k && k.key)) : null);
const ONLY = L => `only:${L.userId}`;

/** One question through the endpoint. → { res, calls, sse, write, records, keys(m), tracked } */
// A fixed clock and a fixed fence code, so two runs of one question can be
// compared byte for byte.
const FIXED_NOW = Date.UTC(2026, 11, 10, 15, 0, 0);
askApi.clock.now = () => FIXED_NOW;
tools_.outsideCode = () => '0123456789abcdef';
async function ask(L, body, o = {}) {
  ep.login = L;
  ep.history = (o.history || []).slice();
  ep.threadOwned = Boolean(o.threadOwned);
  ep.writes = [];
  ep.fail = o.fail || null;
  ep.all = [];
  modelCalls.length = 0;
  modelScript = o.script || null;
  onModelCall = o.onModelCall || null;
  const chunks = [];
  const res = { statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; }, flushHeaders() {},
    writeHead(c) { this.statusCode = c; return this; }, write(s) { chunks.push(String(s)); return true; } };
  const req = { method: 'POST', query: {}, headers: { authorization: `Bearer ${tokenOf(L)}`, 'x-fct-page-rev': '99' },
    body: Object.assign({ stream: true, renders: ['query', 'library', 'browse', 'preview', 'open'] }, body) };
  const logged = [];
  console.error = (...a) => { logged.push(a.map(String).join(' ')); };
  try { await askApi(req, res); } finally { console.error = REAL_ERROR; modelScript = null; onModelCall = null; }
  const write = ep.writes.find(w => !w.old) || null;
  let records = null, tracked = null;
  if (write && /mathis_turn_sources/.test(write.text)) {
    const at = write.text.indexOf('::jsonb) AS r(');
    const idx = write.text.slice(0, at).split('?').length - 2;
    try { records = JSON.parse(write.values[idx]); } catch { records = null; }
    const t = write.text.indexOf('t.turns, ');
    tracked = write.values[write.text.slice(0, t).split('?').length - 1];
  }
  const keys = m => (records || []).filter(r => !m || r.m === m).map(r => `${r.ref}|${r.key}`);
  return { res, calls: modelCalls.slice(), sse: chunks.join(''), write, records, keys, tracked, logged };
}
// Every request and frame seen, for the writes-only check at the end.
const SEEN = { calls: [], sse: [] };
async function askSeen(L, body, o) {
  const r = await ask(L, body, o);
  SEEN.calls.push(...r.calls.map(c => JSON.stringify(c)));
  SEEN.sse.push(r.sse);
  return r;
}

(async () => {
  if (!share) {
    // Old code: each part of the ledger is missing. Named failures, not a crash.
    for (const name of ['api/lib/mathis-share.js loads', 'every tool declares its keys', 'every runQuery return carries used',
      'every error branch is keyed', 'keys record access held at the time', 'fail closed', 'the asker-shaped differential',
      'DIGEST_PARTS agrees with partsOf', 'DIVISION_WORDS covers every label', 'writes only', 'previews write no keys']) {
      assert(name, false, shareLoadError ? shareLoadError.message.split('\n')[0] : 'missing');
    }
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(1);
  }

  // ── 1. Every tool declares its keys ──────────────────────────────────────
  section('every tool declares its keys');
  const toolsSrc = fs.readFileSync(root('api/lib/mathis-tools.js'), 'utf8');
  await part('static dispatch', async () => {
    const dispatch = functionSource(toolsSrc, 'runToolCall') || functionSource(toolsSrc, 'runTool');
    const names = dispatchNames(dispatch);
    assert('runTool\'s dispatch is read: it names the library, data, help, records, history and figures tools, the job files and browse',
      ['search_library', 'read_library_document', 'query_data', 'get_help', 'get_my_records', 'get_job_history', 'get_division_figures',
        vault.TOOL_NAME, browse.BROWSE_TOOL, browse.FIND_TOOL].every(n => names.includes(n)), names.join(', '));
    // The toolsFor grid: every login shape and every render claim.
    const grid = new Set();
    const shapes = [{ turf: 'level3' }, { paving: 'level1' }, { turf: 'sales' }, { timesheet: 'level1' }, { executive: 'level1' },
      { purchase_orders: 'level2' }, { quarry: 'level3', safety: 'level1', fuel: 'level1', driver: 'level1' }];
    const renderSets = [[], ['query'], ['query', 'library', 'browse', 'preview', 'open', 'action', 'files', 'multi'],
      ['query', 'library', 'browse', 'preview', 'open', 'action', 'files', 'multi', 'plans', 'compare'],
      ['query', 'library', 'browse', 'preview', 'open', 'action', 'files', 'multi', 'plans', 'compare', 'make']];
    for (const roles of shapes) {
      const L = login(roles);
      const scope = mctx.divisionScope(L);
      for (const d of [null, 'all', ...Object.keys(roles)]) {
        for (const renders of renderSets) {
          for (const t of tools_.toolsFor(scope, d, L, { renders, makeTurn: true }) || []) grid.add(t.name);
        }
      }
    }
    // The plan tools are dispatched by their list (planTools.NAMES), and
    // offered to a widget that claims 'plans': both read here, so a plan
    // tool without keys fails the next check.
    assert('…and the plan tools: dispatched by their list, and offered by the grid to a widget that draws them',
      Boolean(planTools) && planTools.NAMES.length >= 3 && planTools.NAMES.every(n => names.includes(n) && grid.has(n)),
      planTools ? planTools.NAMES.filter(n => !names.includes(n) || !grid.has(n)).join(', ') : 'api/lib/mathis-plan-tools.js missing');
    // A made document (doc-make.js): offered to a console that claims
    // 'make' in a turn that may make one, so its keys are checked here too.
    assert('…and make_document: dispatched, and offered by the grid to a console that claims \'make\'',
      names.includes('make_document') && grid.has('make_document'), `dispatched ${names.includes('make_document')}, offered ${grid.has('make_document')}`);
    const actionNames = [...actions_.registry.BY_NAME.keys()];
    const all = [...new Set([...names, ...grid, ...actionNames])];
    const undeclared = all.filter(n => !share.declares(n));
    assert(`all ${all.length} tool names (dispatch, toolsFor grid, ${actionNames.length} action tools) declare their keys`,
      undeclared.length === 0 && actionNames.length > 0, undeclared.join(', '));
    const offeredNotDispatched = [...grid].filter(n => !names.includes(n));
    assert('every tool the grid offers is one runTool dispatches', offeredNotDispatched.length === 0, offeredNotDispatched.join(', '));
    const stale = Object.keys(share.TOOL_KEYS).filter(n => !names.includes(n));
    assert('…and TOOL_KEYS names no tool runTool does not dispatch', stale.length === 0, stale.join(', '));
    // A tool added later without keys fails this check.
    const added = dispatchNames(dispatch.replace(/\{/, "{\n  if (name === 'plan_review_markups') { return { digest: {} }; }\n"));
    assert('a tool added to runTool without keys (as a plan tool would be) is caught by this check',
      added.includes('plan_review_markups') && !share.declares('plan_review_markups'));
  });

  // ── 2. Every return carries `used` ───────────────────────────────────────
  section('every return carries its keys, read from the source');
  await part('static returns', async () => {
    const engSrc = fs.readFileSync(root('api/lib/mathis-data/engine.js'), 'utf8');
    const vaultSrc = fs.readFileSync(root('api/lib/mathis-vault.js'), 'utf8');
    const browseSrc = fs.readFileSync(root('api/lib/mathis-browse.js'), 'utf8');
    const rq = unkeyedReturns(functionSource(engSrc, 'runQuery'));
    assert(`every return of runQuery has a used list (${rq.total} returns read)`, rq.total >= 10 && rq.missing.length === 0, rq.missing.join(' | '));
    const vr = unkeyedReturns(functionSource(vaultSrc, 'run'));
    assert(`every return of the job-file read (mathis-vault.js run) has a used list (${vr.total} returns read)`,
      vr.total >= 8 && vr.missing.length === 0, vr.missing.join(' | '));
    const planted = unkeyedReturns(functionSource(engSrc, 'runQuery').replace(/\{/, "{\n  if (input && input.planted) return { error: 'A branch added later.' };\n"));
    assert('a branch added to runQuery later without keys is caught by this check', planted.missing.length === 1, planted.missing.join(' | '));
    // Browse and runTool key every return at one exit: the tool body is only
    // reached through it.
    const runB = functionSource(browseSrc, 'run');
    assert('mathis-browse.js run keys every result of its body (runCall) and its helpers at one exit',
      /await runCall\(/.test(runB) && /share\.browseKeys/.test(runB) && /\{\s*\.\.\.out,\s*used\s*\}/.test(runB)
        && (browseSrc.match(/\brunCall\(/g) || []).length === 2, runB.slice(0, 300));
    const runT = functionSource(toolsSrc, 'runTool');
    assert('runTool keys every result of its dispatch (runToolCall) at one exit',
      /await runToolCall\(/.test(runT) && /share\.keysFor/.test(runT) && (toolsSrc.match(/\brunToolCall\(/g) || []).length === 2, runT.slice(0, 300));
    assert('the browse tools reach browse.run only, and the job file vault.run only, from runTool',
      (toolsSrc.match(/browse\.run\(/g) || []).length === 1 && (toolsSrc.match(/vault\.run\(/g) || []).length === 1);
  });

  // ── 3. Every error branch is keyed ───────────────────────────────────────
  section('every error branch is keyed');
  const T3 = login({ turf: 'level3' }, { role: 'level3' });
  const TP = login({ turf: 'level3', paving: 'level1' }, { role: 'level3' });
  const T1 = login({ turf: 'level1' });
  const run = (L, name, input, o) => quiet(() => tools_.runTool(ctxOf(L, o), name, input));
  const prefixes = (out, want, label) => {
    const k = keysOf(out);
    assert(label, Array.isArray(k) && k.length > 0 && k.every(x => want.some(p => x.startsWith(p))), JSON.stringify(out && (out.error || '').slice(0, 80)) + ' ' + JSON.stringify(k));
    return k || [];
  };
  await part('engine branches', async () => {
    let o = await run(T3, 'query_data', { dataset: 'no_such_dataset' });
    const k1 = prefixes(o, ['dsr:'], 'no such dataset: a dsr: key for every dataset offered');
    assert('  …which is the list the sentence names', o.error && k1.every(k => o.error.includes(k.slice(4))));
    o = await run(T3, 'query_data', { dataset: 'quarry_production' });
    assert('kept only for divisions not held: dsr:<dataset>', /kept only for divisions/.test(o.error) && JSON.stringify(keysOf(o)) === '["dsr:quarry_production"]', keysOf(o));
    o = await run(T1, 'query_data', { dataset: 'equipment_register' });
    assert('below the floor in every division held: dsr:<dataset> and n:<division>',
      /access level/.test(o.error) && JSON.stringify(keysOf(o)) === '["dsr:equipment_register","n:turf"]', [o.error, keysOf(o)]);
    o = await run(T3, 'query_data', { dataset: 'jobs', columns: ['no_such_field'] });
    const kf = prefixes(o, ['dsr:jobs', 'fld:jobs:'], 'a field it does not know: dsr:<dataset> and fld:<dataset>:<field> for each field it lists');
    assert('  …every field the sentence lists, and no money field a level 1 would not be told of beyond this login\'s own',
      kf.filter(k => k.startsWith('fld:')).every(k => o.error.includes(k.split(':')[2])));
    // The same refusal for a level 1 login: its fld: keys are the fields IT
    // can see, never every field of the area (fld: keys are judged for the
    // owner too, so a money field named here would hold back their own
    // refusal answer with no change of access).
    o = await run(T1, 'query_data', { dataset: 'jobs', columns: ['no_such_field'] });
    {
      const ds = data.registry.get('jobs');
      const named = (keysOf(o) || []).filter(k => k.startsWith('fld:jobs:')).map(k => k.split(':')[2]);
      const openTo = f => [...engine.reachOf(ds, T1)].some(([d, t]) => engine.fieldOpen(ds, T1, d, t, f));
      const closed = Object.keys(ds.fields).filter(f => !openTo(f));
      assert('a level 1 login\'s unknown field: fld: keys only for the fields it can see, each one open to it, never a money field',
        named.length > 0 && closed.length > 0 && named.every(openTo) && !named.some(f => closed.includes(f)), { named, closed });
    }
    o = await run(TP, 'query_data', { dataset: 'jobs', columns: ['job', 'projected_profit'], filters: [{ field: 'division', op: 'eq', value: 'paving' }] });
    assert('every division asked for is below the field\'s level: dsr:<dataset> and n:<division>',
      /^Not at this user's access level/.test(o.error) && JSON.stringify(keysOf(o)) === '["dsr:jobs","n:paving"]', [o.error, keysOf(o)]);
    o = await run(T3, 'query_data', { dataset: 'jobs', filters: [{ field: 'division', op: 'eq', value: 'paving' }] });
    assert('the filter names only divisions not held (engine :1051): dsr:<dataset> and nn:<division>, never n:',
      /^None of the divisions that filter names/.test(o.error) && JSON.stringify(keysOf(o)) === '["dsr:jobs","nn:paving"]', [o.error, keysOf(o)]);
    o = await run(T3, 'query_data', { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Sampel Job 1' }] });
    assert('a job name corrected: the q: key of what was read to find the closest names',
      /^No job matches/.test(o.error) && JSON.stringify(keysOf(o)) === '["q:jobs:turf:full"]', [o.error, keysOf(o)]);
    o = await run(T3, 'query_data', { dataset: 'deadlines' }, { world: { fail: /FROM deadlines/ } });
    assert('a read that failed: the q: key of what it tried to read',
      /could not be read just now/.test(o.error) && keysOf(o).length > 0 && keysOf(o).every(k => k.startsWith('q:deadlines:')), [o.error, keysOf(o)]);
    const toy = { key: 'toy', label: 'Toy', about: 'toy', divisions: ['turf', 'paving'], minTier: 'basic',
      fields: { division: { type: 'text', label: 'Division' }, name: { type: 'text', label: 'Name' } }, defaultColumns: ['division', 'name'] };
    for (const [label, load, re] of [
      ['a loader\'s own refusal (QueryError)', async () => { throw new engine.QueryError('Sample refusal from the loader.'); }, /^Sample refusal/],
      ['a loader that failed', async () => { throw new Error('boom'); }, /could not be read just now\. Say so/],
      ['every division unreadable', async () => ({ rows: [], unreadable: ['turf'] }), /could not be read just now \(/],
    ]) {
      const reg = new Map([['toy', Object.assign({}, toy, { load })]]);
      const r = await quiet(() => engine.runQuery(ctxOf(T3), reg, { dataset: 'toy' }));
      assert(`${label}: q:<dataset>:<division>:<tier>`, re.test(r.error) && JSON.stringify(keysOf(r)) === '["q:toy:turf:full"]', [r.error, keysOf(r)]);
    }
    o = await run(TP, 'query_data', { dataset: 'jobs', columns: ['job', 'projected_profit'] });
    assert('a read with a division left out for its level: q: for what was read, n: for the one left out',
      o.digest && JSON.stringify(keysOf(o)) === '["q:jobs:turf:full","n:paving"]', keysOf(o));
    o = await run(TP, 'query_data', { dataset: 'jobs', filters: [{ field: 'division', op: 'eq', value: 'paving' }] }, { c: { focus: { divisions: ['turf'] } } });
    assert('a read outside the page\'s focus, refused before the engine: the focus divisions by key (n:turf), never a label',
      /narrowed this question to Turf/.test(o.error) && JSON.stringify(keysOf(o)) === '["n:turf"]', [o.error, keysOf(o)]);
  });

  await part('job file branches', async () => {
    let o = await run(T3, vault.TOOL_NAME, { division: 'paving', document_id: 5 });
    assert('a job file in a division not held: nn:<division>', JSON.stringify(keysOf(o)) === '["nn:paving"]', [o.error, keysOf(o)]);
    o = await run(T3, vault.TOOL_NAME, { division: 'nowhere', document_id: 5 });
    assert('…a division that is not one: only:<owner>', JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(T3)]), [o.error, keysOf(o)]);
    o = await run(T3, vault.TOOL_NAME, { division: 'turf', document_id: '../x' });
    assert('an id that is not one: n:<division>', o.error && JSON.stringify(keysOf(o)) === '["n:turf"]', [o.error, keysOf(o)]);
    o = await run(T3, vault.TOOL_NAME, { division: 'turf', document_id: 5, pages: 'zz' });
    assert('pages that are not a range: n:<division>', /^pages must/.test(o.error) && JSON.stringify(keysOf(o)) === '["n:turf"]', [o.error, keysOf(o)]);
    o = await run(T3, vault.TOOL_NAME, { division: 'turf', document_id: 5 }, { world: { empty: true } });
    assert('the gate refuses (no such file): v:<division>:<id>', o.error && JSON.stringify(keysOf(o)) === '["v:turf:5"]', [o.error, keysOf(o)]);
    const realCheck = gate.check;
    gate.check = async () => ({ ok: true, doc: { id: 5, filename: 'sample.pdf', content_type: 'application/pdf', size_bytes: 10 } });
    try {
      o = await run(T3, vault.TOOL_NAME, { division: 'turf', document_id: 5 }, { c: { deadlineAt: FIXED_NOW - 1 } });
    } finally { gate.check = realCheck; }
    assert('no time left to read it: v:<division>:<id>', /no time left/.test(o.error) && JSON.stringify(keysOf(o)) === '["v:turf:5"]', [o.error, keysOf(o)]);
  });

  await part('browse branches', async () => {
    const reach = (held, lib) => ({ held, library: lib });
    let o = await quiet(() => browse.run(ctxOf(T3), browse.BROWSE_TOOL, { where: 'library' }, reach(['turf'], false)));
    assert('the library asked for by a login without it: only:<owner>, never lib', JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(T3)]), [o.error, keysOf(o)]);
    o = await quiet(() => browse.run(ctxOf(T3), browse.BROWSE_TOOL, { where: 'job_documents', division: 'paving' }, reach(['turf'], true)));
    assert('job files in a division not held: nn:<division>, and lib for a login with the library',
      JSON.stringify(keysOf(o)) === '["nn:paving","lib"]', [o.error, keysOf(o)]);
    o = await quiet(() => browse.run(ctxOf(T3), browse.FIND_TOOL, { name: 'a' }, reach(['turf'], false)));
    assert('a name too short to look for, without the library: only:<owner>', JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(T3)]), [o.error, keysOf(o)]);
    const listing = share.browseKeys({ authz: T3 }, browse.BROWSE_TOOL, {}, { held: ['turf'], library: true }, { digest: {
      kind: 'browse', mode: 'list', where: 'library', at: { tree: 'library', folder: { id: 7 } },
      folders: [{ tree: 'library', id: 8 }, { tree: 'job_documents', division: 'turf' }],
      files: [{ tree: 'library', id: 41 }, { tree: 'job_documents', division: 'turf', id: 12 }, { tree: 'somewhere', id: 1 }] } }).map(k => k.key);
    assert('a listing keys every folder and file it names; anything it does not recognise is owner-only',
      ['lib', 'lfold:7', 'lfold:8', 'n:turf', 'doc:41', 'v:turf:12', ONLY(T3)].every(k => listing.includes(k)), listing);
  });

  await part('the other tools', async () => {
    const noLib = login({ timesheet: 'level1' });
    let o = await run(noLib, 'search_library', { query: 'sample' });
    assert('the library refused (not this login\'s): only:<owner>, never lib', JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(noLib)]), [o.error, keysOf(o)]);
    o = await run(T3, 'search_library', { query: '   ' });
    assert('search_library with no words: lib', /needs a query/.test(o.error) && JSON.stringify(keysOf(o)) === '["lib"]', [o.error, keysOf(o)]);
    const realSearch = library.searchLibrary, realRead = library.readDocument;
    library.searchLibrary = async () => ({ available: true, query: 'sample', results: [
      { documentId: 41, title: 'Sample Spec', chunkNo: 2, snippet: 'Sample' }, { documentId: 41, title: 'Sample Spec', chunkNo: 5, snippet: 'Sample' },
      { documentId: 42, title: 'Sample Plan', chunkNo: 0, snippet: 'Sample' }] });
    library.readDocument = async (c, a, id) => (Number(id) === 41 ? { document: { id: 41, title: 'Sample Spec' }, text: 'Sample text.', fromChunk: 3, nextChunk: 4 } : null);
    try {
      o = await run(T3, 'search_library', { query: 'sample' });
      const doc41 = (o.used || []).find(k => k.key === 'doc:41');
      assert('a search: lib, and doc:<id> for each document with the chunks it gave',
        JSON.stringify(keysOf(o)) === '["lib","doc:41","doc:42"]' && doc41 && JSON.stringify(doc41.detail.chunks) === '[2,5]' && doc41.doc === 41, o.used);
      o = await run(T3, 'read_library_document', { id: 41, from_chunk: 3 });
      assert('a read: doc:<id> with the chunk it started at', JSON.stringify(o.used) === JSON.stringify([{ key: 'doc:41', doc: 41, detail: { chunks: [3], next: 4 } }]), o.used);
      o = await run(T3, 'read_library_document', { id: 77 });
      assert('another user\'s private document (or none): only:<owner>, never doc:<id>', JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(T3)]), [o.error, keysOf(o)]);
    } finally { library.searchLibrary = realSearch; library.readDocument = realRead; }

    o = await run(T3, 'get_help', { topic: 'sample' }, { c: { division: null } });
    assert('get_help on the Mathis page (no division): only:<owner>, never n:null', JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(T3)]), keysOf(o));
    o = await run(T3, 'get_help', { topic: 'sample' }, { c: { division: 'turf' } });
    assert('get_help on a page of a division held: n:<division>', JSON.stringify(keysOf(o)) === '["n:turf"]', keysOf(o));
    // Written help (6.1): the division, and for each control it named its
    // tab and its need. Level 3 is also told of the ✕ that deletes an order
    // (po.delete_order, need manage), so hn:turf:manage follows.
    o = await run(T3, 'get_help', { topic: 'purchase_orders' }, { c: { division: 'turf', helpTab: 'po' } });
    assert('get_help written: n:<division>, then tab:<d>:<tab> and hn:<d>:<need> for each control named',
      o.help && /\+ Add Delivery/.test(o.help.text) && /To delete an order, use/.test(o.help.text) && JSON.stringify(keysOf(o)) === '["n:turf","tab:turf:po","hn:turf:edit","hn:turf:manage"]', keysOf(o));
    o = await run(T3, 'get_help', { topic: 'lists_and_rates' }, { c: { division: 'turf' } });
    assert('  …"Manage Lists" adds hn:turf:cost', (keysOf(o) || []).includes('hn:turf:cost') && (keysOf(o) || [])[0] === 'n:turf', keysOf(o));
    const realBack = help_.readBack;
    help_.readBack = () => null;
    try {
      o = await run(T3, 'get_help', { topic: 'purchase_orders' }, { c: { division: 'turf' } });
      assert('  help whose text cannot be read back into its controls: only:<owner>', JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(T3)]), keysOf(o));
    } finally { help_.readBack = realBack; }
    o = await run(T3, 'get_my_records', { area: 'no_such_area' });
    assert('a records area that is not one (USED_EMPTY_OK): no keys at all', /^There is no records area called/.test(o.error) && JSON.stringify(o.used) === '[]', o.used);
    o = await run(T3, 'get_my_records', { area: 'fuel' });
    assert('a queue not held: only:<owner>', /not available/.test(o.error) && JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(T3)]), [o.error, keysOf(o)]);
    o = await run(T3, 'get_my_records', { area: 'timesheet' });
    assert('the owner\'s own records: only:<owner>', JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(T3)]), keysOf(o));
    const FU = login({ fuel: 'level1', turf: 'level1' });
    o = await run(FU, 'get_my_records', { area: 'fuel' });
    assert('the owner\'s own queue beyond the timesheet: only:<owner>, and n:<queue>, read only while it is held',
      o.digest && JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(FU), 'n:fuel']), [o.error, keysOf(o)]);

    o = await run(T3, 'get_job_history', { division: 'paving' });
    assert('history of a division not held: nn:<division>', JSON.stringify(keysOf(o)) === '["nn:paving"]', [o.error, keysOf(o)]);
    const QT = login({ turf: 'level3', quarry: 'level1' }, { role: 'level3' });
    o = await run(QT, 'get_job_history', { division: 'quarry' });
    assert('history of a division that keeps none: n:<division>', /keep a history/.test(o.error) && JSON.stringify(keysOf(o)) === '["n:quarry"]', [o.error, keysOf(o)]);
    const realHistory = digests.jobHistory;
    digests.jobHistory = async () => null;
    try { o = await run(T3, 'get_job_history', { division: 'turf' }); } finally { digests.jobHistory = realHistory; }
    assert('a history that could not be read: n:<division>', /could not be read/.test(o.error) && JSON.stringify(keysOf(o)) === '["n:turf"]', [o.error, keysOf(o)]);
    o = await run(T3, 'get_job_history', { division: 'turf' });
    assert('a history: f:<division>:full with its part', o.digest && JSON.stringify(o.used) === JSON.stringify([{ key: 'f:turf:full', detail: { parts: ['history'] } }]), o.used);

    o = await run(T3, 'get_division_figures', { division: 'paving' });
    assert('figures of a division not held: nn:<division>', JSON.stringify(keysOf(o)) === '["nn:paving"]', [o.error, keysOf(o)]);
    const S = login({ safety: 'level1', turf: 'level1' });
    o = await run(S, 'get_division_figures', { division: 'safety' });
    assert('figures of a held division not wired in (safety): n:<division>', o.error && JSON.stringify(keysOf(o)) === '["n:safety"]', [o.error, keysOf(o)]);
    o = await run(T3, 'get_division_figures', { division: 'turf' });
    const f = (o.used || [])[0];
    assert('a job division\'s figures: f:<division>:<view> with the digest\'s parts',
      o.digest && o.used.length === 1 && f.key === 'f:turf:full' && f.detail.parts.includes('jobs.money') && f.detail.parts.includes('jobs.identity'), o.used);
    const TT = login({ turf: 'level3', trucking: 'level1' }, { role: 'level3' });
    o = await run(TT, 'get_division_figures', { division: 'trucking' });
    assert('a figures builder not yet audited (Trucking): only:<owner> and n:<division>, so its owner no longer meets it once the division goes; no level, as its figures are the same at every level (\'figures by level\' below)',
      o.digest && JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(TT), 'n:trucking']), keysOf(o));
    // The quarry figures hold their labor dollars below Quarry level 3 (pay
    // rates and labor are level 3 and admin only): the level they were read
    // at is recorded, level 1 and 2 as basic.
    o = await run(QT, 'get_division_figures', { division: 'quarry' });
    assert('the quarry figures at Quarry level 1: only:<owner>, n:quarry and tier:quarry:basic (labor dollars are level 3 and admin only)',
      o.digest && JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(QT), 'n:quarry', 'tier:quarry:basic']), keysOf(o));
    for (const d of ['dust', 'trucking', 'intercompany', 'quarry', 'scheduler', 'fuel_admin', 'payroll']) {
      const L = login({ [d]: d === 'payroll' ? 'admin' : 'level3', turf: 'level1' });
      o = await run(L, 'get_division_figures', { division: d });
      const want = [ONLY(L), `n:${d}`].concat(['dust', 'intercompany', 'quarry'].includes(d) ? [`tier:${d}:full`] : []);
      assert(`  …the same for ${d}${want.length > 2 ? `, with tier:${d}:full: its ${d === 'quarry' ? 'labor dollars are' : 'money is'} level 3 and admin only${d === 'quarry' ? '' : ' (decision 9)'}` : ''}`,
        o.digest && JSON.stringify(keysOf(o)) === JSON.stringify(want), [o.error, keysOf(o)]);
    }
    // Since the owner's decision 9 the intercompany and dust figures give
    // their money at level 3 and admin only: the level they were read at, in
    // the division asked about and in no other, is recorded, level 1 and 2
    // as basic.
    for (const [d, roles, tier] of [['intercompany', { intercompany: 'level1' }, 'basic'], ['intercompany', { intercompany: 'level2' }, 'basic'],
      ['dust', { dust: 'level2' }, 'basic'], ['intercompany', { intercompany: 'admin' }, 'full'],
      ['dust', { dust: 'level3', intercompany: 'level1' }, 'full'], ['dust', { dust: 'level1', intercompany: 'level3' }, 'basic'],
      ['intercompany', { intercompany: 'level2', dust: 'level3', trucking: 'level3' }, 'basic'], ['intercompany', { intercompany: 'level3', dust: 'level1' }, 'full']]) {
      const L = login(roles, Object.values(roles).some(v => v === 'admin' || v === 'level3') ? { role: 'level3' } : {});
      o = await run(L, 'get_division_figures', { division: d });
      assert(`  ${d} figures for ${JSON.stringify(roles)}: tier:${d}:${tier}`, o.digest && JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(L), `n:${d}`, `tier:${d}:${tier}`]), [o.error, keysOf(o)]);
    }
    const EX = login({ executive: 'level1', turf: 'level1' });
    o = await run(EX, 'get_division_figures', { division: 'executive' });
    assert('the executive roll-up: f:executive and only:<owner> (default 2), with an x: key per job division slice',
      o.digest && keysOf(o)[0] === 'f:executive' && keysOf(o).includes(ONLY(EX)) && keysOf(o).some(k => /^x:turf:/.test(k)), keysOf(o));
    // Its other slices: n:<division> each, and for the dust and intercompany
    // slices, whose money is level 3 and admin only (decision 9), and the
    // quarry slice, whose labor dollars are, the level each was read at, so
    // an owner who falls below it there no longer meets the roll-up.
    for (const [roles, want] of [
      [{ executive: 'level3', dust: 'level3', intercompany: 'level1', trucking: 'level3', quarry: 'level2' },
        ['n:dust', 'n:intercompany', 'n:quarry', 'n:trucking', 'tier:dust:full', 'tier:intercompany:basic', 'tier:quarry:basic']],
      [{ executive: 'level1', trucking: 'level1', quarry: 'admin' },
        ['n:quarry', 'n:trucking', 'tier:quarry:full']],
      [{ executive: 'level1', dust: 'level2', intercompany: 'level3', payroll: 'level3', scheduler: 'level3' },
        ['n:dust', 'n:intercompany', 'n:payroll', 'n:scheduler', 'tier:dust:basic', 'tier:intercompany:full']],
    ]) {
      const L = login(roles, { role: 'level3' });
      o = await run(L, 'get_division_figures', { division: 'executive' });
      const got = (keysOf(o) || []).filter(k => /^(?:n|tier):/.test(k)).sort();
      assert(`  …${JSON.stringify(roles)}: ${want.join(', ')}`, o.digest && JSON.stringify(got) === JSON.stringify(want), [o.error, keysOf(o)]);
    }
    // The x: key's view is worked in mathis-share.js (rollupViewOf); it must
    // be the view the roll-up used for that slice: figures beyond the
    // contract for full, the contract alone for basic (never, as the
    // Executive division lifts it), no figure at all for sales. The parts
    // are read off the slice's fields, so a sales slice's empty (null) money
    // fields still count: stricter, never looser, than its view.
    const views = [];
    for (const lvl of ['sales', 'level1', 'level2', 'level3']) {
      for (const d of ['turf', 'paving']) {
        const A = login({ executive: 'level1', [d]: lvl });
        const r = await run(A, 'get_division_figures', { division: 'executive' });
        const x = (r.used || []).find(k => k.key.startsWith(`x:${d}:`));
        const sl = ((r.digest && r.digest.divisions || []).find(p => p.division === d) || {}).slice || {};
        const figs = ['contract', 'actualCost', 'projectedProfit', 'gpEarnedToDate'].filter(k => sl[k] != null);
        const want = figs.some(k => k !== 'contract') ? 'full' : /^contract value only/.test(sl.measure || '') ? 'basic' : figs.length ? '?' : 'sales';
        const parts = x ? x.detail.parts : [];
        const covers = want === 'full' ? parts.includes('jobs.money') : want === 'basic' ? parts.includes('jobs.contract') : true;
        views.push(`${d} ${lvl}: ${x ? x.key : 'none'} [${parts.join(',')}] slice ${want}${x && x.key === `x:${d}:${want}` && covers ? '' : ' MISMATCH'}`);
      }
    }
    assert('…and each x: key\'s view is the one its slice was built at (sales: no figure; level 1 to 3 with the Executive division: full), its parts never fewer',
      views.every(v => !/MISMATCH|none/.test(v)) && views.some(v => /x:turf:full/.test(v)) && views.some(v => /x:paving:sales/.test(v)), views);
    const PO = login({ purchase_orders: 'level2' });
    o = await run(PO, 'get_division_figures', { division: 'purchase_orders' });
    assert('central purchasing: f:purchase_orders:<tier> and pod:<division> for each division it read',
      o.digest && keysOf(o)[0] === 'f:purchase_orders:basic' && keysOf(o).slice(1).every(k => /^pod:/.test(k)), keysOf(o));

    o = await run(T3, 'no_such_tool', {});
    assert('a tool that does not exist (USED_EMPTY_OK): no keys at all', /^There is no tool called/.test(o.error) && JSON.stringify(o.used) === '[]', o);
    assert('USED_EMPTY_OK is exactly the two pinned sentences',
      JSON.stringify(share.USED_EMPTY_OK.map(r => r.source)) === JSON.stringify(['^There is no tool called [\\s\\S]{0,40}?( here)?\\.$', '^There is no records area called [\\s\\S]{0,40}\\.$']),
      share.USED_EMPTY_OK.map(r => r.source));
  });

  // The plan tools read plan sets, which are library documents: each set
  // shown is doc:<id>, as a library read records one; a refusal is the
  // owner's only. Their results are stood in for here (planTools.run, which
  // runTool calls); scripts/test-plan-review-sql.js runs them for real.
  await part('plan tool branches', async () => {
    if (!planTools) throw new Error('api/lib/mathis-plan-tools.js is missing');
    const noLib = login({ timesheet: 'level1' });
    let o = await run(noLib, 'plan_sets', {});
    assert('plan sets not available to this login (no library): only:<owner>, never lib',
      /not available/.test(o.error) && JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(noLib)]), [o.error, keysOf(o)]);
    const realRun = planTools.run;
    const SET = { id: 41, title: 'Sample Plans' };
    const answers = {
      sets: { digest: { kind: 'plans', mode: 'sets', sets: [{ id: 41, title: 'Sample Plans' }, { id: 42, title: 'Sample Plans 2' }] } },
      none: { digest: { kind: 'plans', mode: 'sets', sets: [] } },
      sheet: { digest: { kind: 'plans', mode: 'sheet', set: SET, found: true, sheet: { seq: 1, page: 1, number: 'C-101' }, read: true, text: 'Sample' } },
      nosheet: { digest: { kind: 'plans', mode: 'sheet', set: SET, found: false, asked: 'Z-9', sheetCount: 3 } },
      review: { digest: { kind: 'plans', mode: 'review', set: SET, review: { state: 'ready', sections: { parts: [] } } } },
      unreadable: { error: planTools.NOT_READABLE },
      noSheet: { error: 'read_plan_sheet needs sheet: its number as printed (C-101), or its place in the set (3).' },
      badSection: { error: 'section must be one of a to g (index, revisions, specs, quantities, issues, unread, trades), or left out for the whole review.' },
      odd: { digest: { kind: 'plans', mode: 'review', set: { id: 'x' } } },
      oddList: { digest: { kind: 'plans', mode: 'sets', sets: [{ id: 41, title: 'Sample Plans' }, { id: 'x', title: 'Odd' }, { id: 2.5, title: 'Odd 2' }] } },
    };
    let next = null;
    planTools.run = async () => answers[next];
    const via = async (name, input, which) => { next = which; return run(T3, name, input); };
    try {
      o = await via('plan_sets', {}, 'sets');
      assert('plan_sets: lib, and doc:<id> for each set it lists (as a library search)', JSON.stringify(keysOf(o)) === '["lib","doc:41","doc:42"]'
        && o.used.find(k => k.key === 'doc:42').doc === 42, o.used);
      o = await via('plan_sets', {}, 'none');
      assert('…no set to list: lib', JSON.stringify(keysOf(o)) === '["lib"]', o.used);
      o = await via('read_plan_sheet', { set: 41, sheet: 'C-101' }, 'sheet');
      assert('read_plan_sheet: doc:<set id> (the set is a library document)', JSON.stringify(o.used) === JSON.stringify([{ key: 'doc:41', doc: 41 }]), o.used);
      o = await via('read_plan_sheet', { set: 41, sheet: 'Z-9' }, 'nosheet');
      assert('…no sheet of that number (the set and its sheet count named): doc:<set id>', JSON.stringify(keysOf(o)) === '["doc:41"]', o.used);
      o = await via('read_plan_review', { set: 41 }, 'review');
      assert('read_plan_review: doc:<set id>', JSON.stringify(o.used) === JSON.stringify([{ key: 'doc:41', doc: 41 }]), o.used);
      for (const name of ['read_plan_sheet', 'read_plan_review']) {
        o = await via(name, { set: 77, sheet: '1' }, 'unreadable');
        assert(`${name}: a set this login cannot read (or none): only:<owner>, never doc:<id asked>`,
          JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(T3)]), [o.error, keysOf(o)]);
      }
      o = await via('read_plan_sheet', { set: 41 }, 'noSheet');
      assert('read_plan_sheet with no sheet named (after the set was found): doc:<set id>', JSON.stringify(keysOf(o)) === '["doc:41"]', [o.error, keysOf(o)]);
      o = await via('read_plan_review', { set: '41', section: 'z' }, 'badSection');
      assert('read_plan_review with a section that is not one (after the set was found): doc:<set id>', JSON.stringify(keysOf(o)) === '["doc:41"]', [o.error, keysOf(o)]);
      o = await via('read_plan_review', { set: 'x', section: 'z' }, 'badSection');
      assert('…the same sentence with no set id that is one: only:<owner>', JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(T3)]), [o.error, keysOf(o)]);
      o = await via('read_plan_review', { set: 41 }, 'odd');
      assert('a plans digest without a set id it can key: only:<owner>', JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(T3)]), keysOf(o));
      o = await via('plan_sets', {}, 'oddList');
      assert('plan_sets listing a set whose id is not a whole number: that set is only:<owner>, never skipped',
        JSON.stringify([...new Set(keysOf(o))]) === JSON.stringify(['lib', 'doc:41', ONLY(T3)]) && keysOf(o).length === 4, keysOf(o));

      // plan_compare: the set, and the job and bid lines it showed, at the
      // asker's reach in the job's division (as query_data records them),
      // never above basic: the comparison is the same from level 1 up.
      const cmpOf = compare => ({ digest: { kind: 'plans', mode: 'compare', set: SET, compare } });
      const job = { division: 'turf', divisionName: 'Turf Management', id: 't-1', name: 'Sample Job 1', number: 'S-1' };
      answers.cmpBid = cmpOf({ linkState: 'linked', link: job, bid: true, rows: [{ description: 'Sample line', bidQuantity: 10 }] });
      answers.cmpNoLink = cmpOf({ linkState: 'none', link: null, bid: false, rows: [] });
      answers.cmpUnlisted = cmpOf({ linkState: 'unlisted', link: { division: 'turf', divisionName: 'Turf Management' }, bid: false, note: 'The linked job is no longer listed.' });
      answers.cmpNoBid = cmpOf({ linkState: 'linked', link: { ...job, division: 'paving', divisionName: 'Paving' }, bid: false, note: 'Your level doesn\'t include this job\'s bid lines.' });
      answers.cmpElsewhere = cmpOf({ linkState: 'linked', link: { ...job, division: 'paving', divisionName: 'Paving' }, bid: true });
      answers.cmpOdd = { digest: { kind: 'plans', mode: 'compare', set: SET } };
      answers.cmpNotDivision = cmpOf({ linkState: 'linked', link: { ...job, division: 'no_such_division', divisionName: 'Elsewhere' }, bid: true });
      const FIELDS = '["cost_code","sub_code","description","unit","original_quantity","change_order_quantity","quantity"]';
      o = await via('plan_compare', { set: 41 }, 'cmpBid');
      const byKey = k => (o.used || []).find(x => x.key === k) || {};
      assert('plan_compare with the bid shown: doc:<set id>, q:jobs:<division>:<reach> (division, job, job #) and q:bid_lines:<division>:<reach> (codes, description, unit, quantities); a level 3 records basic, as the comparison is the same from level 1 up',
        JSON.stringify(keysOf(o)) === '["doc:41","q:jobs:turf:basic","q:bid_lines:turf:basic"]'
          && JSON.stringify(byKey('q:jobs:turf:basic').detail.fields) === '["division","job","job_number"]'
          && JSON.stringify(byKey('q:bid_lines:turf:basic').detail.fields) === FIELDS, o.used);
      assert('…no field it records is a price, and every one is a field of its records area',
        ['bid_lines', 'jobs'].every(ds => Array.isArray((share.PLAN_COMPARE_FIELDS || {})[ds])
          && share.PLAN_COMPARE_FIELDS[ds].every(f => data.registry.get(ds).fields[f] && !['money', 'price'].includes(data.registry.get(ds).fields[f].type))));
      const L1 = login({ turf: 'level1' });
      next = 'cmpBid';
      o = await run(L1, 'plan_compare', { set: 41 });
      assert('…at the level it was read: a turf level 1 records q:bid_lines:turf:basic', JSON.stringify(keysOf(o)) === '["doc:41","q:jobs:turf:basic","q:bid_lines:turf:basic"]', keysOf(o));
      o = await via('plan_compare', { set: 41 }, 'cmpNoLink');
      assert('not linked, or linked where this login cannot see (never mentioned): the set alone', JSON.stringify(keysOf(o)) === '["doc:41"]', keysOf(o));
      o = await via('plan_compare', { set: 41 }, 'cmpUnlisted');
      assert('a linked job no longer listed: the set, and the job list\'s division only', JSON.stringify(keysOf(o)) === '["doc:41","q:jobs:turf:basic"]'
        && JSON.stringify(o.used[1].detail.fields) === '["division"]', o.used);
      const SEER = login({ turf: 'level3', paving: 'sales' }, { role: 'level3' });
      next = 'cmpNoBid';
      o = await run(SEER, 'plan_compare', { set: 41 });
      assert('"Your level doesn\'t include this job\'s bid lines" (paving sales): the set, the job named at sales, n:paving, nothing of the bid',
        JSON.stringify(keysOf(o)) === '["doc:41","q:jobs:paving:sales","n:paving"]', keysOf(o));
      o = await via('plan_compare', { set: 41 }, 'cmpElsewhere');
      assert('a job in a division this login has no job list in: only:<owner> in place of each key it cannot place',
        JSON.stringify(keysOf(o)) === JSON.stringify(['doc:41', ONLY(T3), ONLY(T3)]), keysOf(o));
      o = await via('plan_compare', { set: 41 }, 'unreadable');
      assert('plan_compare on a set this login cannot read: only:<owner>', JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(T3)]), keysOf(o));
      o = await via('plan_compare', { set: 41 }, 'cmpOdd');
      assert('a comparison digest with no comparison in it: only:<owner>', JSON.stringify(keysOf(o)) === JSON.stringify([ONLY(T3)]), keysOf(o));
      const ADM = login({ turf: 'level3', paving: 'level3' }, { role: 'admin' });
      next = 'cmpBid';
      o = await run(ADM, 'plan_compare', { set: 41 });
      assert('…a company admin\'s comparison records basic too', JSON.stringify(keysOf(o)) === '["doc:41","q:jobs:turf:basic","q:bid_lines:turf:basic"]', keysOf(o));
      o = await via('plan_compare', { set: 41 }, 'cmpNotDivision');
      assert('a link whose division is not one: the set and only:<owner>, never dropped', JSON.stringify(keysOf(o)) === JSON.stringify(['doc:41', ONLY(T3)]), keysOf(o));
    } finally { planTools.run = realRun; }
  });

  // ── 4. Held at the time ──────────────────────────────────────────────────
  section('a key records only what the owner held when the turn ran');
  const TURF = login({ turf: 'level3' }, { role: 'level3' });
  await part('held then', async () => {
    const r = await askSeen(TURF, { message: 'How is Paving doing?', division: 'all' }, { script: [
      { tools: [{ name: 'get_division_figures', input: { division: 'paving' } }], stop: 'tool_use' },
      { text: 'Paving is not a division I can see for you.', stop: 'end_turn' },
    ] });
    assert('a Turf-only owner asking how Paving is doing: never n:paving, and the question is not scanned (the asker\'s words, PM-PLR-5)',
      !r.keys('q').some(k => k.startsWith('scan|')) && !r.records.some(x => x.key === 'n:paving'), r.keys());
    assert('  …and from the refusal, under the call\'s own ref (d1)', r.keys('a').includes('d1|nn:paving'), r.keys('a'));
    assert('  …and from the answer\'s scan', r.keys('a').includes('scan|nn:paving'), r.keys('a'));
    const noLib = login({ timesheet: 'level1' });
    const r2 = await askSeen(noLib, { message: 'find the spec', division: 'all' }, { script: [
      { tools: [{ name: 'search_library', input: { query: 'spec' } }], stop: 'tool_use' }, { text: 'Not here.', stop: 'end_turn' }] });
    assert('a login without the library asking for it: only:<owner>, never lib',
      r2.keys('a').includes(`d1|${ONLY(noLib)}`) && !r2.records.some(x => x.key === 'lib'), r2.keys());
    const realRead = library.readDocument;
    library.readDocument = async () => null;
    let r3;
    try {
      r3 = await askSeen(TURF, { message: 'read document 77', division: 'all' }, { script: [
        { tools: [{ name: 'read_library_document', input: { id: 77 } }], stop: 'tool_use' }, { text: 'I cannot open that.', stop: 'end_turn' }] });
    } finally { library.readDocument = realRead; }
    assert('another user\'s private document id: only:<owner>, never doc:<id>',
      r3.keys('a').includes(`d1|${ONLY(TURF)}`) && !r3.records.some(x => /^doc:/.test(x.key)), r3.keys());
  });

  // ── 5. Fail closed ───────────────────────────────────────────────────────
  section('fail closed');
  await part('runtime fallback', async () => {
    const realRun = tools_.runTool;
    const stubbed = async (out) => {
      tools_.runTool = async () => out;
      try {
        return await ask(TURF, { message: 'sample question', division: 'all' }, { script: [
          { tools: [{ name: 'get_help', input: { topic: 'x' } }], stop: 'tool_use' }, { text: 'Sample answer.', stop: 'end_turn' }] });
      } finally { tools_.runTool = realRun; }
    };
    let r = await stubbed({ digest: { kind: 'sample' } });
    assert('a tool result with no used at all: only:<owner>', JSON.stringify(r.keys('a').filter(k => k.startsWith('d1|'))) === JSON.stringify([`d1|${ONLY(TURF)}`]), r.keys('a'));
    r = await stubbed({ error: 'Something about the company.', used: [] });
    assert('used: [] with an error outside USED_EMPTY_OK: only:<owner>', JSON.stringify(r.keys('a').filter(k => k.startsWith('d1|'))) === JSON.stringify([`d1|${ONLY(TURF)}`]), r.keys('a'));
    r = await stubbed({ error: 'There is no tool called sample_tool.', used: [] });
    assert('used: [] with a USED_EMPTY_OK error: nothing under the call', r.keys('a').filter(k => k.startsWith('d1|')).length === 0, r.keys('a'));
    tools_.runTool = async () => { throw new Error('boom'); };
    try {
      r = await ask(TURF, { message: 'sample question', division: 'all' }, { script: [
        { tools: [{ name: 'get_help', input: { topic: 'x' } }], stop: 'tool_use' }, { text: 'Sample answer.', stop: 'end_turn' }] });
    } finally { tools_.runTool = realRun; }
    assert('a tool that throws: only:<owner>', JSON.stringify(r.keys('a').filter(k => k.startsWith('d1|'))) === JSON.stringify([`d1|${ONLY(TURF)}`]), r.keys('a'));
  });

  await part('loop refusals', async () => {
    // On a Turf page get_help records n:turf, so a call the budget refused
    // shows its own owner-only key, not one every call would have had.
    const budget = [];
    for (let i = 0; i < askApi.MAX_TOOL_CALLS + 2; i++) budget.push({ name: 'get_help', input: { topic: `t${i}` } });
    const r = await ask(TURF, { message: 'sample question', division: 'turf' }, { script: [
      { tools: budget, stop: 'tool_use' }, { text: 'Sample answer.', stop: 'end_turn' }] });
    const refs = [...new Set(r.records.filter(x => /^d\d+$/.test(x.ref)).map(x => x.ref))];
    const last = `d${budget.length}`;
    const under = ref => r.keys('a').filter(k => k.startsWith(ref + '|'));
    assert('every call, the ones refused for the spent budget included, has its own ref d1…dn in call order',
      refs.includes('d1') && refs.includes(last), refs.join(','));
    assert(`  …the calls within the budget (d1…d${askApi.MAX_TOOL_CALLS}) keep their own keys (n:turf)`,
      JSON.stringify(under('d1')) === '["d1|n:turf"]' && JSON.stringify(under(`d${askApi.MAX_TOOL_CALLS}`)) === `["d${askApi.MAX_TOOL_CALLS}|n:turf"]`, r.keys('a'));
    assert('  …and every call the budget refused is owner-only, and only that',
      [askApi.MAX_TOOL_CALLS + 1, askApi.MAX_TOOL_CALLS + 2].every(n => JSON.stringify(under(`d${n}`)) === JSON.stringify([`d${n}|${ONLY(TURF)}`])),
      [under(`d${askApi.MAX_TOOL_CALLS + 1}`), under(last)]);
    // Out of time: the clock passes the turn's budget while the model is
    // answering, so its tool call is refused before it runs.
    const realNow = askApi.clock.now;
    let bump = 0;
    askApi.clock.now = () => FIXED_NOW + bump;
    let rt;
    try {
      rt = await ask(TURF, { message: 'sample question', division: 'turf' }, { script: [
        { tools: [{ name: 'get_help', input: { topic: 'late' } }], stop: 'tool_use' }, { text: 'Sample answer.', stop: 'end_turn' }],
        onModelCall: i => { if (i === 0) bump = askApi.WALL_BUDGET_MS + 1000; } });
    } finally { askApi.clock.now = realNow; }
    const refusedLate = rt.calls[1] && JSON.stringify(rt.calls[1].messages).includes('The time for this question is nearly up');
    assert('a call refused because the time is up is owner-only, and only that',
      refusedLate && JSON.stringify(rt.keys('a').filter(k => k.startsWith('d1|'))) === JSON.stringify([`d1|${ONLY(TURF)}`]), [refusedLate, rt.keys('a')]);
    const r2 = await ask(TURF, { message: 'sample question', division: 'all', renders: [] }, { script: [
      { tools: [{ name: 'search_library', input: { query: 'x' } }], stop: 'tool_use' }, { text: 'Sample answer.', stop: 'end_turn' }] });
    assert('a tool the widget never claimed ("There is no tool called"): nothing read, no keys under it',
      r2.records && !r2.records.some(x => x.ref === 'd1'), r2.keys());
  });

  await part('throwing key builders', async () => {
    const ALL3 = login({ turf: 'level2', trucking: 'level1', quarry: 'level1' });
    const cases = [
      { name: 'shapedBy', L: ALL3, message: 'who is on the crews?', tool: { name: 'query_data', input: { dataset: 'employee_directory' } },
        patch: () => { const ds = data.registry.get('employee_directory'); const real = ds.shapedBy; ds.shapedBy = () => { throw new Error('forced'); }; return () => { ds.shapedBy = real; }; },
        want: r => JSON.stringify(r.keys('a').filter(k => k.startsWith('d1|'))) === JSON.stringify([`d1|${ONLY(ALL3)}`]) },
      { name: 'partsOf', L: TURF, message: 'how are the jobs?', tool: { name: 'get_division_figures', input: { division: 'turf' } },
        patch: () => { const real = share.partsOf; share.partsOf = () => { throw new Error('forced'); }; return () => { share.partsOf = real; }; },
        want: r => JSON.stringify(r.keys('a').filter(k => k.startsWith('d1|'))) === JSON.stringify([`d1|${ONLY(TURF)}`]) },
      { name: 'keysFor', L: TURF, message: 'help please', tool: { name: 'get_help', input: { topic: 'x' } },
        patch: () => { const real = share.keysFor; share.keysFor = () => { throw new Error('forced'); }; return () => { share.keysFor = real; }; },
        want: r => JSON.stringify(r.keys('a').filter(k => k.startsWith('d1|'))) === JSON.stringify([`d1|${ONLY(TURF)}`]) },
      { name: 'scanDivisions', L: TURF, message: 'How is Turf doing?', tool: null,
        patch: () => { const real = share.scanDivisions; share.scanDivisions = () => { throw new Error('forced'); }; return () => { share.scanDivisions = real; }; },
        want: r => !r.keys('q').some(k => k.startsWith('scan|')) && r.keys('a').includes(`scan|${ONLY(TURF)}`) && !r.records.some(x => x.key === 'n:turf') },
      { name: 'mergeKeys', L: TURF, message: 'How is Turf doing?', tool: null,
        patch: () => { const real = share.mergeKeys; share.mergeKeys = () => { throw new Error('forced'); }; return () => { share.mergeKeys = real; }; },
        want: r => r.keys('q').includes(`err|${ONLY(TURF)}`) && r.keys('a').includes(`err|${ONLY(TURF)}`) && r.keys('a').includes('ver|ver:1') },
    ];
    for (const c of cases) {
      const script = c.tool
        ? [{ tools: [c.tool], stop: 'tool_use' }, { text: 'Turf Management looks fine.', stop: 'end_turn' }]
        : [{ text: 'Turf Management looks fine.', stop: 'end_turn' }];
      const base = await askSeen(c.L, { message: c.message, division: 'all' }, { script });
      const undo = c.patch();
      let r;
      try { r = await askSeen(c.L, { message: c.message, division: 'all' }, { script }); } finally { undo(); }
      assert(`${c.name} throws: every model request is byte-identical`, JSON.stringify(r.calls) === JSON.stringify(base.calls) && r.calls.length === base.calls.length);
      assert(`  …every frame sent to the browser is byte-identical`, r.sse === base.sse && r.sse.length > 0);
      assert(`  …the turn is stored, with only:<owner> where the builder failed`, Boolean(r.write && r.records) && c.want(r), r.keys());
    }
  });

  // ── 6. The rest of the turn ──────────────────────────────────────────────
  section('the rest of the turn: attachments, merge, earlier answers, re-runs');
  await part('attachments', async () => {
    const real = tools_.loadAttachments;
    tools_.loadAttachments = async () => [{ id: 41, title: 'Sample Spec', kind: 'PDF', pages: 1, ocr: false, contentType: 'application/pdf', text: 'Sample text.' }];
    let r;
    try { r = await askSeen(TURF, { message: 'what does it say?', division: 'all', attachments: [41], threadId: 77 }, { threadOwned: true }); }
    finally { tools_.loadAttachments = real; }
    const rec = (r.records || []).find(x => x.key === 'doc:41');
    assert('an attachment is on the question under ref a, with its document id', rec && rec.m === 'q' && rec.ref === 'a' && rec.doc === 41, r.records);
    const ids = r.write && r.write.values.find(v => typeof v === 'string' && v === '[41]');
    assert('  …and attachment_ids is still stored on the question', Boolean(ids), r.write && r.write.values);
  });

  await part('merge', async () => {
    const r = await askSeen(TURF, { message: 'contracts and costs', division: 'all' }, { script: [
      { tools: [{ name: 'query_data', input: { dataset: 'jobs', columns: ['job', 'contract'] } },
        { name: 'query_data', input: { dataset: 'jobs', columns: ['job', 'cost_to_date'] } }], stop: 'tool_use' },
      { text: 'Sample answer.', stop: 'end_turn' }] });
    const d1 = r.records.find(x => x.ref === 'd1' && x.key === 'q:jobs:turf:full');
    const d2 = r.records.find(x => x.ref === 'd2' && x.key === 'q:jobs:turf:full');
    assert('two calls on the same dataset, division and tier with different fields both survive, each with its fields',
      d1 && d2 && d1.detail.fields.includes('contract') && d2.detail.fields.includes('cost_to_date') && !d1.detail.fields.includes('cost_to_date'), [d1, d2]);
    const ids = r.records.map(x => `${x.m}|${x.ref}|${x.key}`);
    assert('no (message, ref, key) reaches the statement twice, and no key is empty or NULL',
      new Set(ids).size === ids.length && r.records.every(x => typeof x.key === 'string' && x.key && typeof x.ref === 'string' && x.ref), ids);
    const m = share.mergeKeys([{ m: 'a', ref: 'd1', key: 'q:x:turf:full', detail: { fields: ['a'] } }, { m: 'a', ref: 'd1', key: 'q:x:turf:full', detail: { fields: ['b'] } },
      { m: 'a', ref: 'd1', key: '' }, { m: 'a', ref: 'd1', key: null }, { m: 'a', ref: '', key: 'n:turf' }]);
    assert('mergeKeys joins the fields of one (message, ref, key) and drops empty and NULL keys and refs',
      m.length === 1 && JSON.stringify(m[0].detail.fields) === '["a","b"]', m);
  });

  await part('earlier answers', async () => {
    const history = [{ id: 11, role: 'user', content: 'Sample question one' }, { id: 12, role: 'assistant', content: 'Sample answer one.' },
      { id: 13, role: 'user', content: 'Sample question two' }, { id: 14, role: 'assistant', content: 'Sample answer two.' }];
    const r = await askSeen(TURF, { message: 'and now?', division: 'all', threadId: 77 }, { threadOwned: true, history,
      // Another tab stores a turn on the same conversation between this
      // turn's replay read and its write.
      onModelCall: () => { ep.history.push({ id: 15, role: 'user', content: 'Other tab' }, { id: 16, role: 'assistant', content: 'Other tab answer.' }); } });
    const inh = (r.records || []).filter(x => x.ref === 'inh').map(x => x.key);
    assert('the answer\'s inhref: ids are exactly the answers replayed to the model, not another tab\'s turn stored since',
      JSON.stringify(inh.sort()) === JSON.stringify(['inhref:12', 'inhref:14']), inh);
    assert('  …and the model was given that history', r.calls[0] && r.calls[0].messages.length === 5, r.calls[0] && r.calls[0].messages.length);
  });

  await part('context keys', async () => {
    // On the Project Dashboard, where the job views open (6.1: on a tab
    // where none can be, an older widget's job is stale and dropped).
    const page = await askSeen(TURF, { message: 'how is this one doing?', division: 'turf', pageContext: { job: 'Sample Field A', tab: 'info' } });
    assert('a question asked on a job page with a job open: n:<page division> on the answer, under ref ctx',
      JSON.stringify(page.keys('a').filter(k => k.startsWith('ctx|'))) === '["ctx|n:turf"]', page.keys('a'));
    const sys = r => (r.calls[0] ? JSON.stringify(r.calls[0]) : '');
    assert('  …and the model is told the job is open', /with the job \\"Sample Field A\\" open/.test(sys(page)), sys(page).slice(0, 300));
    // A widget from before 6.1 sends the job picked on Documents from every
    // tab (docsProjectId stays set): on Purchase Orders it is dropped, with
    // its key; on Documents it is kept.
    const stale = await askSeen(TURF, { message: 'how is this one doing?', division: 'turf', pageContext: { job: 'Sample Field A', tab: 'po' } });
    assert('an old widget\'s Documents job sent from the Purchase Orders tab: no job in the prompt, and no ctx key',
      stale.write && !/Sample Field A/.test(sys(stale)) && /on the po tab/.test(sys(stale)) && !stale.keys('a').some(k => k.startsWith('ctx|')),
      [sys(stale).slice(0, 300), stale.keys('a')]);
    const docs = await askSeen(TURF, { message: 'how is this one doing?', division: 'turf', pageContext: { job: 'Sample Field A', tab: 'docs' } });
    assert('  …and from the Documents tab, the job is kept (ctx|n:turf)', /with the job \\"Sample Field A\\" open/.test(sys(docs))
      && JSON.stringify(docs.keys('a').filter(k => k.startsWith('ctx|'))) === '["ctx|n:turf"]', docs.keys('a'));
    const cost = await askSeen(TURF, { message: 'how is this one doing?', division: 'turf', pageContext: { job: 'Sample Field A', tab: 'cost' } });
    assert('  …and from Cost Tracking, where no job view opens either, it is dropped', cost.write && !/Sample Field A/.test(sys(cost))
      && !cost.keys('a').some(k => k.startsWith('ctx|')), cost.keys('a'));
    const noJob = await askSeen(TURF, { message: 'how is this one doing?', division: 'turf', pageContext: { tab: 'cost' } });
    assert('  …and no ctx key when no job was open', noJob.write && !noJob.keys('a').some(k => k.startsWith('ctx|')), noJob.keys('a'));
    const TQ = login({ turf: 'level3', quarry: 'level1' }, { role: 'level3' });
    const focus = await askSeen(TQ, { message: 'how are we doing?', division: 'all', focus: { divisions: ['quarry', 'nowhere'] } });
    assert('a focus picked on the map: n:<division> by its key, under ref ctx (never a label, never an unknown one)',
      JSON.stringify(focus.keys('a').filter(k => k.startsWith('ctx|'))) === '["ctx|n:quarry"]', focus.keys('a'));
  });

  await part('change cards', async () => {
    const PV = login({ paving: 'level3' }, { role: 'level3' });
    const tool = { name: 'propose_purchase_order', description: 'Sample', input_schema: { type: 'object', properties: {} } };
    const card = { v: 1, id: 'c0ffee01', kind: 'po.create', verb: 'create', division: 'paving', divisionLabel: 'Paving', status: 'proposed',
      title: 'Create purchase order · Paving', record: 'PO-0001', blocks: [], sections: [], notes: [], warnings: [] };
    const real = { gate: actions_.intent.gate, toolsFor: actions_.registry.toolsFor, propose: actions_.propose,
      threadRows: actions_.store.threadRows };
    actions_.intent.gate = () => ({ offer: true, files: false, del: false, kinds: null, families: null, delFamilies: null, delKinds: null, po: true });
    actions_.registry.toolsFor = () => [tool];
    let made = 0;
    actions_.propose = async () => (++made === 1 ? { card, modelText: 'CARD: Create purchase order · Paving' } : { error: 'Sample refusal. Nothing was prepared.' });
    const body = { message: 'make a purchase order', division: 'all', threadId: 77, turnId: 'turn-sample-0001',
      renders: ['query', 'library', 'browse', 'preview', 'open', 'action'] };
    let r, r2;
    try {
      r = await askSeen(PV, body, { threadOwned: true, script: [
        { tools: [{ name: tool.name, input: {} }, { name: tool.name, input: {} }], stop: 'tool_use' }, { text: 'The card is ready.', stop: 'end_turn' }] });
      made = 1;
      r2 = await askSeen(PV, body, { threadOwned: true, script: [
        { tools: [{ name: tool.name, input: {} }], stop: 'tool_use' }, { text: 'No card this time.', stop: 'end_turn' }] });
    } finally { Object.assign(actions_.intent, { gate: real.gate }); actions_.registry.toolsFor = real.toolsFor; actions_.propose = real.propose; }
    const tierKey = share.cardKeys(card, PV).map(k => k.key).find(k => k.startsWith('card:'));
    const under = (x, ref) => x.keys('a').filter(k => k.startsWith(ref + '|')).sort();
    assert('a change card: only:<owner>, its division, and card:<kind>:<division>:<tier>, the level it was shown at',
      tierKey === 'card:po.create:paving:level3'
        && JSON.stringify(under(r, 'd1')) === JSON.stringify([`d1|${tierKey}`, 'd1|n:paving', `d1|${ONLY(PV)}`].sort()), under(r, 'd1'));
    const tagged = (r.records || []).find(x => x.ref === 'd1' && x.key === tierKey);
    assert('  …with the tagged lines that level showed (prices, suppliers, procurement)',
      tagged && JSON.stringify(tagged.detail.parts) === '["daily_money","procurement","vendors"]', tagged);
    assert('a second card in one message, refused: owner-only, and only that',
      JSON.stringify(under(r, 'd2')) === JSON.stringify([`d2|${ONLY(PV)}`]), under(r, 'd2'));
    assert('a card that could not be made: owner-only, and only that',
      JSON.stringify(under(r2, 'd1')) === JSON.stringify([`d1|${ONLY(PV)}`]), under(r2, 'd1'));
    // The cards' status lines in the context: owner-only, and each card's keys.
    actions_.store.threadRows = async () => [{ id: 'c0ffee01', kind: 'po.create', division: 'paving', status: 'done', card,
      result: { ok: true, message: 'Saved PO-0001.' } }];
    let r3;
    try { r3 = await askSeen(PV, { message: 'what did that card do?', division: 'all', threadId: 77, renders: body.renders }, { threadOwned: true }); }
    finally { actions_.store.threadRows = real.threadRows; }
    assert('the cards\' status lines in the context: only:<owner> under ref act, and each card\'s division and level',
      JSON.stringify(under(r3, 'act')) === JSON.stringify([`act|${tierKey}`, 'act|n:paving', `act|${ONLY(PV)}`].sort()), under(r3, 'act'));
    const plain = await askSeen(PV, { message: 'what did that card do?', division: 'all', threadId: 77, renders: body.renders }, { threadOwned: true });
    assert('  …and none when no card line was sent', plain.write && !plain.keys('a').some(k => k.startsWith('act|')), plain.keys('a'));
  });

  await part('detail.input', async () => {
    const input = { dataset: 'jobs', filters: [{ field: 'division', op: 'eq', value: 'Turf Management' }], columns: ['job', 'contract', 'status'],
      sort: { by: 'contract', dir: 'desc' }, limit: 5 };
    const o = await quiet(() => data.runQuery(ctxOf(T3), input));
    const q = (o.used || []).find(k => /^q:jobs:/.test(k.key));
    assert('a query\'s detail.input is the input as the engine accepted it (a division by its key, the columns, sort and limit)',
      q && q.detail.input.dataset === 'jobs' && q.detail.input.filters[0].value === 'turf' && JSON.stringify(q.detail.input.columns) === '["job","contract","status"]'
        && q.detail.input.sort.by === 'contract' && q.detail.input.limit === 5, q && q.detail);
    const again = await quiet(() => data.runQuery(ctxOf(T3), q.detail.input));
    assert('  …and running it again gives the same rows', o.digest && again.digest && o.digest.rows.length > 0
      && JSON.stringify(again.digest.rows) === JSON.stringify(o.digest.rows));
    const g = await quiet(() => data.runQuery(ctxOf(T3), { dataset: 'jobs', group_by: ['status'], metrics: [{ fn: 'sum', field: 'contract' }, { fn: 'count' }] }));
    const gq = (g.used || []).find(k => /^q:jobs:/.test(k.key));
    const gAgain = gq && await quiet(() => data.runQuery(ctxOf(T3), gq.detail.input));
    assert('  …a grouped one too (group_by and metric objects)', gq && JSON.stringify(gq.detail.input.metrics) === '[{"fn":"sum","field":"contract"},{"fn":"count"}]'
      && gAgain && JSON.stringify(gAgain.digest.rows) === JSON.stringify(g.digest.rows), gq && gq.detail.input);
  });

  // ── 7. The asker-shaped differential ─────────────────────────────────────
  section('the asker-shaped differential');
  await part('differential', async () => {
    const LEVELS = ['sales', 'level1', 'level2', 'level3', 'admin'];
    const pool = [];
    for (const d of auth.ALL_DIVISIONS) for (const l of LEVELS) pool.push(login({ [d]: l }, l === 'admin' ? { role: 'level3' } : {}));
    for (const extra of ['paving', 'kiewit', 'mansio', 'quarry', 'trucking', 'scheduler']) for (const l of ['level1', 'level2']) pool.push(login({ turf: l, [extra]: 'level1' }));
    pool.push(login({}, { role: 'admin' }), login({}, { role: 'admin', isPlatformAdmin: true }));
    pool.push(login({ turf: 'level2', paving: 'level2', kiewit: 'level2', mansio: 'level2' }), login({ turf: 'level1', paving: 'level1', kiewit: 'level1', mansio: 'level1' }));
    // Levels mixed across the intercompany list's three divisions, and a
    // level 3 elsewhere beside them: logins whose asker-shaped keys match a
    // single-division login's, so a row that turns on a level the keys do
    // not name is caught.
    for (const roles of [{ intercompany: 'level1', trucking: 'level3' }, { intercompany: 'level2', dust: 'level3' },
      { intercompany: 'level3', trucking: 'level1' }, { intercompany: 'level3', trucking: 'level3' }, { intercompany: 'level3', dust: 'level3', trucking: 'level2' },
      { trucking: 'level3', dust: 'level2' }, { trucking: 'level3', dust: 'level3' }, { dust: 'level3', turf: 'level3' }, { trucking: 'level3', quarry: 'level3' }]) {
      pool.push(login(roles, { role: 'level3' }));
    }
    const differs = new Map();
    const compared = new Set();
    const withRows = new Set();
    const boundAsker = [];
    const boundDiffers = [];
    const shapedDiffers = [];
    const pairsSeen = new Set();
    // The keys the ledger records for what shaped a dataset's rows for this
    // asker (share.queryKeys, as a read records them), '' for a dataset that
    // says none do.
    const shapedOf = (ds, a, reach) => (ds.askerShaped
      ? JSON.stringify(share.queryKeys(ds, { authz: a, reach, allowed: [...reach.keys()], plan: null })
        .map(k => k.key).filter(k => !k.startsWith('q:')).sort())
      : '');
    for (const [key, ds] of data.registry) {
      const groups = new Map();
      for (const a of pool) {
        const reach = engine.reachOf(ds, a);
        if (!reach.size) continue;
        const g = JSON.stringify([...reach].sort());
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(a);
      }
      for (const logins of groups.values()) {
        if (logins.length < 2) continue;
        const cols = Object.keys(ds.fields).filter(f => logins.every(a => [...engine.reachOf(ds, a)].every(([d, t]) => engine.fieldOpen(ds, a, d, t, f)))).slice(0, 20);
        if (!cols.length) continue;
        const outs = [];
        for (const a of logins) {
          const w = makeWorld();
          const out = await quiet(() => data.runQuery({ sql: w.sql, companyCode: COMPANY, authz: a, division: null }, { dataset: key, columns: cols }));
          outs.push({ a, out, bound: w.bound, shaped: shapedOf(ds, a, engine.reachOf(ds, a)) });
          if (out.digest && Array.isArray(out.digest.rows) && out.digest.rows.length) withRows.add(key);
          if (w.bound.some(v => v === a.userId || v === String(a.userId) || v === a.username || (Array.isArray(v) && (v.includes(a.userId) || v.includes(a.username))))) boundAsker.push(`${key} ${a.username}`);
        }
        compared.add(key);
        // The engine's own note of a division held below a dataset's floor
        // is keyed apart (n:<division>), and so is set aside here.
        const strip = o => { if (!o.digest) return o.error; const g = Object.assign({}, o.digest); delete g.excludedDivisions; return g; };
        const canon = v => JSON.stringify(v.map(x => (x && typeof x === 'object' ? JSON.stringify(x) : x)));
        const base = JSON.stringify(strip(outs[0].out));
        const roles = x => `${JSON.stringify(x.a.divisionRoles)}${x.a.role === 'admin' ? ' admin' : ''}`;
        for (const o of outs.slice(1)) {
          pairsSeen.add(`${roles(outs[0])}~${roles(o)}`);
          if (JSON.stringify(strip(o.out)) !== base) {
            if (!differs.has(key)) differs.set(key, []);
            differs.get(key).push(`${roles(outs[0])} vs ${roles(o)}`);
          }
        }
        // Within one reach, logins the ledger records the same asker-shaped
        // keys for: the same rows, and the same values bound.
        const bySig = new Map();
        for (const o of outs) {
          if (!bySig.has(o.shaped)) bySig.set(o.shaped, []);
          bySig.get(o.shaped).push(o);
        }
        for (const same of bySig.values()) {
          for (const o of same.slice(1)) {
            if (JSON.stringify(strip(o.out)) !== JSON.stringify(strip(same[0].out))) shapedDiffers.push(`${key}: ${roles(same[0])} vs ${roles(o)} (${o.shaped || 'none'})`);
            if (canon(o.bound) !== canon(same[0].bound)) boundDiffers.push(key);
          }
        }
      }
    }
    const shaped = [...data.registry.values()].filter(ds => ds.askerShaped).map(ds => ds.key).sort();
    const found = [...differs.keys()].sort();
    assert(`compared over ${compared.size} of ${data.registry.size} datasets, ${withRows.size} of them with rows`,
      compared.size >= data.registry.size - 1 && withRows.size >= 36, [...data.registry.keys()].filter(k => !compared.has(k) || !withRows.has(k)).join(', '));
    assert('the login pairs include the same tier with different tabs: Turf, Paving and Kiewit level 1 against level 2',
      ['turf', 'paving', 'kiewit'].every(d => pairsSeen.has(`{"${d}":"level1"}~{"${d}":"level2"}`)), [...pairsSeen].slice(0, 5));
    const SHAPED = '["change_orders","employee_directory","intercompany_billing"]';
    assert('the datasets whose rows turn on the asker are exactly employee_directory, change_orders and intercompany_billing',
      JSON.stringify(found) === SHAPED, found.map(k => `${k}: ${differs.get(k)[0]}`).join(' | '));
    assert('  …and exactly those say so (askerShaped)', JSON.stringify(shaped) === SHAPED, shaped);
    assert('  change_orders differs for Turf level 1 against level 2 (the Bid Items view)',
      (differs.get('change_orders') || []).some(s => s.startsWith('{"turf":"level1"} vs {"turf":"level2"}')), differs.get('change_orders'));
    assert('  intercompany_billing differs between logins reached at level 3 (by the division they are level 3 in)',
      (differs.get('intercompany_billing') || []).some(s => /level3|admin/.test(s)), differs.get('intercompany_billing'));
    assert('logins of one reach for whom the ledger records the same asker-shaped keys get the same rows from every dataset: the keys say all the rows turn on',
      shapedDiffers.length === 0, shapedDiffers.slice(0, 5));
    assert('no loader binds the asker\'s user id or username', boundAsker.length === 0, boundAsker.slice(0, 5));
    assert('no loader binds anything else that turns on the asker: logins of one reach and the same asker-shaped keys bind the same values',
      boundDiffers.length === 0, [...new Set(boundDiffers)]);
    // What the two record.
    const L1 = pool.find(a => JSON.stringify(a.divisionRoles) === '{"turf":"level1"}');
    const L2 = pool.find(a => JSON.stringify(a.divisionRoles) === '{"turf":"level2"}');
    const co1 = await quiet(() => data.runQuery(ctxOf(L1), { dataset: 'change_orders' }));
    const co2 = await quiet(() => data.runQuery(ctxOf(L2), { dataset: 'change_orders' }));
    assert('change_orders records tab:<division>:bid|cost only where the Bid Items view or Cost Tracking was open',
      keysOf(co2).includes('tab:turf:bid|cost') && !keysOf(co1).some(k => k.startsWith('tab:')), [keysOf(co1), keysOf(co2)]);
    const DQ = login({ turf: 'level2', quarry: 'level1', paving: 'level1' });
    const dir = await quiet(() => data.runQuery(ctxOf(DQ), { dataset: 'employee_directory' }));
    assert('employee_directory records n:<division> for each crew-list division held then (paving, kiewit, mansio, quarry)',
      JSON.stringify(keysOf(dir).filter(k => k.startsWith('n:'))) === '["n:paving","n:quarry"]', keysOf(dir));
    // checkDataset holds the declaration together.
    const bad = [{ askerShaped: 'yes', shapedBy: () => [] }, { askerShaped: true }, { shapedBy: () => [] }];
    const refused = bad.map(extra => { try { engine.checkDataset(Object.assign({}, data.registry.get('deadlines'), extra)); return false; } catch { return true; } });
    assert('checkDataset refuses askerShaped that is not true, askerShaped without shapedBy, and shapedBy without askerShaped', refused.every(Boolean), refused);
  });

  // The intercompany list (the owner's decision 9): every login reaches it in
  // Intercompany alone, at level 3 when level 3 or admin in Intercompany,
  // Trucking or Dust Control; but which entries' money it is shown turns on
  // which of those three it is level 3 in. Intercompany's level 3 is
  // recorded as tier:intercompany:full; Trucking's or Dust Control's, below
  // it, as icvia:<division>:full (which Intercompany level 3 also meets):
  // keys the ledger judges, never a bare name.
  await part('intercompany_billing', async () => {
    const Q = 'q:intercompany_billing:intercompany';
    const cases = [
      ['Trucking level 2', login({ trucking: 'level2' }), [`${Q}:basic`]],
      ['Trucking level 3', login({ trucking: 'level3' }), [`${Q}:full`, 'icvia:trucking:full']],
      ['Trucking admin', login({ trucking: 'admin' }, { role: 'level3' }), [`${Q}:full`, 'icvia:trucking:full']],
      ['Dust Control level 2', login({ dust: 'level2' }), [`${Q}:basic`]],
      ['Dust Control level 3', login({ dust: 'level3' }), [`${Q}:full`, 'icvia:dust:full']],
      ['Intercompany level 3', login({ intercompany: 'level3' }), [`${Q}:full`, 'tier:intercompany:full']],
      ['Intercompany level 1, Trucking level 3', login({ intercompany: 'level1', trucking: 'level3' }), [`${Q}:full`, 'icvia:trucking:full']],
      ['Intercompany level 2, Dust Control level 3', login({ intercompany: 'level2', dust: 'level3' }), [`${Q}:full`, 'icvia:dust:full']],
      ['Trucking and Dust Control level 3', login({ trucking: 'level3', dust: 'level3' }), [`${Q}:full`, 'icvia:dust:full', 'icvia:trucking:full']],
      // Intercompany level 3 shows every entry's money whatever the other
      // two levels are, so it alone is named.
      ['Intercompany and Trucking level 3', login({ intercompany: 'level3', trucking: 'level3' }), [`${Q}:full`, 'tier:intercompany:full']],
      ['Intercompany level 3, Trucking level 1', login({ intercompany: 'level3', trucking: 'level1' }), [`${Q}:full`, 'tier:intercompany:full']],
      ['admin in all three', login({ intercompany: 'admin', trucking: 'admin', dust: 'admin' }, { role: 'admin' }), [`${Q}:full`, 'tier:intercompany:full']],
      ['a platform admin', login({}, { role: 'admin', isPlatformAdmin: true }), [`${Q}:full`, 'tier:intercompany:full']],
    ];
    const got = {};
    for (const [name, L, want] of cases) {
      const o = await quiet(() => data.runQuery(ctxOf(L), { dataset: 'intercompany_billing' }));
      const keys = (keysOf(o) || []).slice().sort();
      got[name] = keys;
      assert(`${name}: an intercompany read records exactly ${want.join(', ')}`, JSON.stringify(keys) === JSON.stringify(want.slice().sort()), keys);
    }
    // The forms the ledger writes for this read: the read itself, and the
    // level held in each division whose entries' money it showed.
    const FORMS = [/^q:intercompany_billing:intercompany:(?:basic|full)$/, /^tier:intercompany:full$/, /^icvia:(?:trucking|dust):full$/];
    const all = [].concat(...Object.values(got));
    assert('every key an intercompany read records is a ledger key (q:<dataset>:<division>:<tier>, tier:intercompany:full or icvia:<division>:full), never a bare division name',
      all.length > 0 && all.every(k => FORMS.some(re => re.test(k))), all.filter(k => !FORMS.some(re => re.test(k))));
    assert('  …and never tier:trucking:full or tier:dust:full, which the list wrote only before icvia: (those old rows keep the stricter meaning) and Intercompany level 3 does not meet; tier:dust:<tier> is also the dust figures\' and the executive roll-up\'s key',
      !all.some(k => /^tier:(?:trucking|dust):/.test(k)), all.filter(k => /^tier:(?:trucking|dust):/.test(k)));
    // queryKeys itself, as the ledger calls it: the literal icvia keys, kept
    // through the shapedBy gate (SHAPED_KEY and shapedKey), never turned
    // into only:<owner>.
    const ICDS = data.registry.get('intercompany_billing');
    const qk = L => share.queryKeys(ICDS, { authz: L, allowed: ['intercompany'], reach: new Map([['intercompany', 'full']]), plan: null })
      .map(k => k.key).sort();
    const TQ = login({ trucking: 'level3' }), DQ3 = login({ dust: 'level3' }), BQ = login({ trucking: 'level3', dust: 'level3' });
    assert('queryKeys gives a Trucking level 3 icvia:trucking:full, a Dust Control level 3 icvia:dust:full, and one level 3 in both each, never only:<owner>',
      JSON.stringify(qk(TQ)) === JSON.stringify([`${Q}:full`, 'icvia:trucking:full'].sort())
        && JSON.stringify(qk(DQ3)) === JSON.stringify([`${Q}:full`, 'icvia:dust:full'].sort())
        && JSON.stringify(qk(BQ)) === JSON.stringify([`${Q}:full`, 'icvia:dust:full', 'icvia:trucking:full'].sort()),
      [qk(TQ), qk(DQ3), qk(BQ)]);
    // icvia: is the intercompany list's alone: Intercompany level 3 meets it
    // because it is shown every entry of that list. Given by any other
    // records area, even in its exact form, it is only:<owner> in its place,
    // so no other answer is opened to Intercompany level 3 by mistake.
    const viaOther = {};
    const otherAreas = ['employee_directory', 'change_orders'].map(k => data.registry.get(k))
      .concat([{ key: 'made_up_area', askerShaped: true, divisions: null, fields: {}, shapedBy: () => [] }]);
    for (const ods of otherAreas) {
      const realBy = ods.shapedBy;
      try {
        for (const key of ['icvia:trucking:full', 'icvia:dust:full']) {
          for (const give of [[{ key }], [key]]) {
            ods.shapedBy = () => give;
            const got = share.queryKeys(ods, { authz: DQ3, allowed: ['dust'], reach: new Map([['dust', 'full'], ['*', 'full']]), plan: null })
              .map(k => k.key).filter(k => !k.startsWith('q:'));
            viaOther[`${ods.key} ${typeof give[0] === 'string' ? 'text' : 'key'} ${key}`] = got;
          }
        }
      } finally { ods.shapedBy = realBy; }
    }
    assert('icvia:trucking:full or icvia:dust:full given by any records area but the intercompany list (the employee directory, change orders, a made-up one) is recorded as only:<owner>',
      Object.keys(viaOther).length === 12 && Object.values(viaOther).every(k => JSON.stringify(k) === JSON.stringify([ONLY(DQ3)])), viaOther);
    // The same columns, the same reach, different rows: the keys tell them apart.
    const cols = ['date', 'from_division', 'customer', 'hours', 'customer_total', 'haul_fee', 'driver'];
    const T3 = login({ trucking: 'level3' }), D3 = login({ dust: 'level3' });
    const t = await quiet(() => data.runQuery(ctxOf(T3), { dataset: 'intercompany_billing', columns: cols }));
    const d = await quiet(() => data.runQuery(ctxOf(D3), { dataset: 'intercompany_billing', columns: cols }));
    const charged = o => ((o.digest && o.digest.rows) || []).filter(r => r.customer_total != null).map(r => r.from_division).sort();
    assert('a Trucking level 3 is shown the charges of Trucking\'s entries, a Dust Control level 3 those of Dust Control\'s, at the same reach',
      engine.reachOf(data.registry.get('intercompany_billing'), T3).get('intercompany') === 'full'
        && engine.reachOf(data.registry.get('intercompany_billing'), D3).get('intercompany') === 'full'
        && JSON.stringify(charged(t)) === '["Trucking"]' && JSON.stringify(charged(d)) === '["Dust Control","Dust Control"]', [charged(t), charged(d)]);
    assert('  …and their reads record different keys', JSON.stringify(keysOf(t).sort()) !== JSON.stringify(keysOf(d).sort()), [keysOf(t), keysOf(d)]);
    // A dataset whose shapedBy gives something the ledger does not judge (a
    // bare division name, a key of another kind, a division that is not
    // one): owner-only in its place, the read's own key kept.
    const IC = data.registry.get('intercompany_billing');
    const real = IC.shapedBy;
    const odd = {};
    try {
      for (const [name, give] of [['a bare division name', ['dust']], ['a key of another kind', [{ key: 'zzz:dust' }]],
        ['a division that is not one', [{ key: 'tier:moon:full' }]], ['no key at all', [{}]],
        // Near misses of the kinds it does take: a level named as Manage
        // Users names it, a prefix before the kind, a part too many.
        ['a level that is not a tier', [{ key: 'tier:dust:level3' }]], ['a prefix before the kind', [{ key: 'xtier:dust:full' }]],
        ['a part too many', [{ key: 'tier:dust:full:x' }]], ['a near miss given as text', ['tier:dust:admin']],
        // icvia: is taken for Trucking and Dust Control at level 3 only.
        ['icvia: for Intercompany', [{ key: 'icvia:intercompany:full' }]], ['icvia: at level 2', [{ key: 'icvia:dust:basic' }]],
        ['icvia: for a division that is not one', [{ key: 'icvia:moon:full' }]], ['icvia: for another division', [{ key: 'icvia:turf:full' }]],
        ['a prefix before icvia', [{ key: 'xicvia:dust:full' }]], ['icvia: with a part too many', [{ key: 'icvia:dust:full:x' }]],
        ['icvia: with a part too few', [{ key: 'icvia:dust' }]], ['icvia: a level named as Manage Users names it', ['icvia:trucking:level3']]]) {
        IC.shapedBy = () => give;
        const o = await quiet(() => data.runQuery(ctxOf(D3), { dataset: 'intercompany_billing' }));
        odd[name] = (keysOf(o) || []).slice().sort();
      }
    } finally { IC.shapedBy = real; }
    assert('a shapedBy key the ledger does not judge is recorded as only:<owner> in its place, beside the read\'s own q: key',
      Object.values(odd).every(k => JSON.stringify(k) === JSON.stringify([`${Q}:full`, ONLY(D3)].sort())), odd);
    // A refusal of the list names the asker's level in each division it is
    // reached through, or that none of them reaches it (engine viaLevels,
    // heldBelow): each of Trucking and Dust Control is recorded beside
    // Intercompany, held then (n:) or not (nn:). A read that left nothing
    // out names none of them (the exact keys of the reads above).
    for (const [name, L, columns, want, said] of [
      ['a login with Dust Control level 1 and no Intercompany or Trucking role, asking for the customer charge', login({ dust: 'level1' }),
        ['date', 'customer_total'], ['dsr:intercompany_billing', 'n:dust', 'nn:intercompany', 'nn:trucking'], /this login holds level 1 in Dust Control\./],
      ['Intercompany level 1 and Trucking level 2, asking for the customer charge', login({ intercompany: 'level1', trucking: 'level2' }),
        ['date', 'customer_total'], ['dsr:intercompany_billing', 'n:intercompany', 'n:trucking', 'nn:dust'], /level 1 in Intercompany and level 2 in Trucking\./],
      ['Intercompany at the sales setting alone (no access outside Turf and Paving)', login({ intercompany: 'sales' }),
        undefined, ['dsr:intercompany_billing', 'n:intercompany', 'nn:dust', 'nn:trucking'], /needs level 1 or above in Intercompany, Trucking or Dust Control/],
    ]) {
      const o = await quiet(() => data.runQuery(ctxOf(L), { dataset: 'intercompany_billing', columns }));
      const keys = (keysOf(o) || []).slice().sort();
      assert(`${name}: refused, naming its levels, and records exactly ${want.join(', ')}`,
        said.test(String(o.error || '')) && JSON.stringify(keys) === JSON.stringify(want.slice().sort()), [String(o.error || '').slice(0, 220), keys]);
    }
    // A field refused by its payIn names the asker's level in that division,
    // or that they do not hold it (engine payShutReason: "IC amount needs
    // level 3 or admin in Intercompany; this login holds level 2 there"):
    // Intercompany is recorded beside the dsr: and fld: keys, held then (n:)
    // or not (nn:), so a Trucking level 3 reader without Intercompany is not
    // told it. A refusal of the fields that names no level records no division.
    {
      const IC2T3 = login({ intercompany: 'level2', trucking: 'level3' });
      const amount = { columns: ['date', 'ic_amount'] };
      for (const [name, L, ask, want, said] of [
        ['Intercompany level 2 and Trucking level 3, asking for the IC amount', IC2T3, amount, 'n:intercompany',
          /IC amount needs level 3 or admin in Intercompany; this login holds level 2 there/],
        ['Trucking level 3 alone, asking for the IC amount', login({ trucking: 'level3' }), amount, 'nn:intercompany',
          /IC amount needs level 3 or admin in Intercompany; this login does not hold Intercompany/],
        ['Dust Control level 3 and Intercompany level 1, filtering on the IC amount', login({ intercompany: 'level1', dust: 'level3' }),
          { filters: [{ field: 'ic_amount', op: 'gt', value: 0 }] }, 'n:intercompany',
          /IC amount needs level 3 or admin in Intercompany; this login holds level 1 there/],
      ]) {
        const o = await quiet(() => data.runQuery(ctxOf(L), Object.assign({ dataset: 'intercompany_billing' }, ask)));
        const keys = keysOf(o) || [];
        assert(`${name}: refused naming that level, and records ${want} (and no other division) beside dsr:intercompany_billing and the fields it may name`,
          said.test(String(o.error || '')) && JSON.stringify(keys.filter(k => /^nn?:/.test(k))) === JSON.stringify([want])
            && keys.includes('dsr:intercompany_billing') && keys.some(k => k.startsWith('fld:intercompany_billing:'))
            && !keys.includes('fld:intercompany_billing:ic_amount'), [String(o.error || '').slice(0, 220), keys]);
      }
      const other = await quiet(() => data.runQuery(ctxOf(IC2T3), { dataset: 'intercompany_billing', columns: ['date', 'no_such_field'] }));
      assert('a refusal of the fields that names no level (a field that is not one) records no division',
        /is not a field/.test(String(other.error || '')) && Array.isArray(other.used) && !(keysOf(other) || []).some(k => /^nn?:/.test(k)),
        [String(other.error || '').slice(0, 120), keysOf(other)]);
    }
    // Through the endpoint: a Trucking level 3's question that reads the
    // list records icvia:trucking:full on its answer, and neither the model
    // nor the browser is given it (the writes-only check below reads this
    // turn too).
    const TA = login({ trucking: 'level3' }, { role: 'level3' });
    const turn = await askSeen(TA, { message: 'What was billed through the list this month?', division: 'all' }, { script: [
      { tools: [{ name: 'query_data', input: { dataset: 'intercompany_billing', columns: ['date', 'from_division', 'customer_total'] } }], stop: 'tool_use' },
      { text: 'Sample answer.', stop: 'end_turn' }] });
    const icv = (turn.records || []).filter(x => x.m === 'a' && x.ref === 'd1').map(x => x.key).sort();
    assert('through the endpoint, a Trucking level 3\'s intercompany read records q:…:full and icvia:trucking:full on the answer',
      JSON.stringify(icv) === JSON.stringify([`${Q}:full`, 'icvia:trucking:full'].sort()), turn.records);
    assert('  …and no model request or frame of that turn carries icvia:',
      turn.calls.length === 2 && !turn.calls.some(c => /icvia:/.test(JSON.stringify(c))) && !/icvia:/.test(turn.sse), turn.calls.length);
  });

  // The figures not yet audited record the level they were read at only
  // where their figures turn on it (share.LEVEL_SHAPED_FIGURES: the dust and
  // intercompany figures, money at level 3 and admin only since the owner's
  // decision 9, and the quarry figures, whose labor dollars are), on their
  // own and as an executive roll-up slice. Every other
  // builder must give the same figures at every level of its division:
  // otherwise an owner who falls a level would keep an answer that showed
  // more than that level shows, and this fails until the builder is added.
  await part('figures by level', async () => {
    // Each level at which the division is held: one not held (a payroll
    // coder, for whom Mathis does not open Payroll) is refused, which its
    // n:<division> key already covers.
    const LEVELS = [['level1', {}], ['level2', { role: 'level2' }], ['level3', { role: 'level3' }], ['admin', { role: 'level3' }]];
    const view = o => (o.digest ? JSON.stringify(o.digest) : `error: ${o.error}`);
    const figures = async (L, division) => view(await quiet(() => tools_.runTool(ctxOf(L), 'get_division_figures', { division })));
    const sliceOf = (o, d) => { try { const g = JSON.parse(o); return JSON.stringify((g.divisions || []).find(p => p.division === d) || null); } catch { return o; } };
    const own = { same: [], differ: [] }, rollup = { same: [], differ: [] };
    const few = [];
    const COMPARED = ['quarry', 'trucking', 'scheduler', 'fuel_admin', 'payroll', 'dust', 'intercompany'];
    for (const d of COMPARED) {
      const outs = [], slices = [];
      for (const [lvl, over] of LEVELS) {
        const L = login({ [d]: lvl }, over), X = login({ executive: 'level1', [d]: lvl }, over);
        if (mctx.resolveDivision(d, L) !== d) continue;
        outs.push(await figures(L, d));
        if (digests.EXEC_DIVISIONS.includes(d)) slices.push(sliceOf(await figures(X, 'executive'), d));
      }
      if (outs.length < 3 || outs.some(x => x.startsWith('error:'))) few.push(d);
      (outs.every(x => x === outs[0]) ? own.same : own.differ).push(d);
      if (slices.length) (slices.every(x => x === slices[0]) ? rollup.same : rollup.differ).push(d);
    }
    assert('each division\'s figures compared at three levels or more, every one a figure set', few.length === 0, few);
    const listed = JSON.stringify([...share.LEVEL_SHAPED_FIGURES].sort());
    // Every division compared is in one list or the other; the roll-up has
    // no fuel administration slice.
    const sameWant = COMPARED.filter(d => !share.LEVEL_SHAPED_FIGURES.includes(d));
    assert(`the figures that differ by level in their own division are exactly those that record it (${listed}); the same at every level: ${own.same.join(', ')}`,
      JSON.stringify(own.differ.slice().sort()) === listed && JSON.stringify(own.same.slice().sort()) === JSON.stringify(sameWant.slice().sort()), own);
    assert(`  …and so are the executive roll-up's slices of the divisions without jobs; the same at every level: ${rollup.same.join(', ')}`,
      JSON.stringify(rollup.differ.slice().sort()) === listed
        && JSON.stringify(rollup.same.slice().sort()) === JSON.stringify(sameWant.filter(d => digests.EXEC_DIVISIONS.includes(d)).sort()), rollup);
  });

  // ── 8. DIGEST_PARTS ──────────────────────────────────────────────────────
  section('DIGEST_PARTS agrees with partsOf');
  await part('digest parts', async () => {
    const seen = new Set();
    const closed = new Set();
    const bad = [];
    for (const d of ['turf', 'paving', 'kiewit', 'mansio']) {
      for (const lvl of ['sales', 'level1', 'level2', 'level3', 'admin']) {
        const L = login({ [d]: lvl }, lvl === 'admin' ? { role: 'admin' } : {});
        const g = await quiet(() => digests.buildDigest({ sql: makeWorld().sql, companyCode: COMPANY, authz: L, division: d }, d, {}));
        const parts = share.partsOf(g);
        const want = Object.keys(share.DIGEST_PARTS).filter(p => p !== 'history' && share.partRuleMet(p, L, d));
        for (const p of parts) seen.add(p);
        for (const p of Object.keys(share.DIGEST_PARTS)) if (!want.includes(p)) closed.add(p);
        const miss = want.filter(p => !parts.includes(p)), extra = parts.filter(p => !want.includes(p));
        if (miss.length || extra.length) bad.push(`${d} ${lvl}: missing ${miss.join(',')} extra ${extra.join(',')}`);
      }
    }
    assert('for every job division and level, the parts a digest has are exactly the parts DIGEST_PARTS says that login meets',
      bad.length === 0, bad.join(' | '));
    const all = Object.keys(share.DIGEST_PARTS).filter(p => p !== 'history');
    assert('…every part is seen open for some login', all.every(p => seen.has(p)), all.filter(p => !seen.has(p)));
    // The parts whose rule turns on a level, a tab, pay or the division are
    // built both ways; the rest are open at every level of a job page.
    const LEVELLED = ['jobs.contract', 'jobs.money', 'crew.assigned', 'crew.pay', 'crew.worked', 'equip.roster', 'equip.hours', 'equip.cost', 'costcodes', 'inventory.rubber'];
    assert('…and every part with a level, tab, pay or division rule is also built for a login it is closed to',
      LEVELLED.every(p => closed.has(p) && seen.has(p)), LEVELLED.filter(p => !closed.has(p)));
    const h = share.partsOf({ kind: 'history' });
    assert('a job history is the history part; a restricted one has none; anything else unknown',
      JSON.stringify(h) === '["history"]' && share.partsOf({ kind: 'restricted' }).length === 0 && JSON.stringify(share.partsOf({ kind: 'odd' })) === '["unknown"]');
  });

  // ── 9. DIVISION_WORDS ────────────────────────────────────────────────────
  section('DIVISION_WORDS');
  await part('division words', async () => {
    const covered = new Set(share.DIVISION_WORDS.flatMap(w => w.divisions));
    const noEntry = auth.ALL_DIVISIONS.filter(d => !covered.has(d));
    assert('every division has an entry', noEntry.length === 0, noEntry);
    const labels = [];
    for (const [d, l] of Object.entries(tools_.HUMAN || {})) labels.push(['HUMAN', d, l]);
    for (const [d, l] of Object.entries(mctx.JOB_PAGE_NAME || {})) labels.push(['JOB_PAGE_NAME', d, l]);
    for (const [d, l] of Object.entries(SHORT || {})) labels.push(['SHORT', d, l]);
    for (const [d, l] of Object.entries(library.DIVISION_NAMES || {})) labels.push(['DIVISION_NAMES', d, l]);
    const misses = labels.filter(([, d, l]) => typeof l === 'string' && !share.UNSCANNED_LABELS.includes(l) && !share.divisionsNamed(l).includes(d));
    assert(`every label the app uses for a division (${labels.length}, from HUMAN, JOB_PAGE_NAME, SHORT and the library's names) names it, but the pinned exceptions`,
      Boolean(SHORT) && labels.length > 30 && misses.length === 0, SHORT ? misses.map(m => m.join(':')) : 'SHORT (api/ai/mathis-module.js) did not load');
    assert('the pinned exceptions are exactly "POs", "Fuel" and "Driver" (default 18), and none of them is matched bare',
      JSON.stringify(share.UNSCANNED_LABELS) === '["POs","Fuel","Driver"]' && share.UNSCANNED_LABELS.every(l => !share.divisionsNamed(l).length));
    const cases = [
      ['the trucking tab on that job', []], ['Trucking had a big week', ['trucking']], ['check the purchase orders', []],
      ['Purchase Orders approved it', ['purchase_orders']], ['Kiewit Pinetree', ['kiewit']], ['the Kiewit jobs', ['kiewit', 'mansio']],
      ['quarry sales', ['quarry', 'quarry_sales']], ['Timesheets were late', ['timesheet']], ['my timesheets', []],
    ];
    const wrong = cases.filter(([t, want]) => JSON.stringify(share.divisionsNamed(t).sort()) !== JSON.stringify(want.slice().sort()));
    assert('tab words count only capitalised or as the division; a bare "Kiewit" is both of its pages', wrong.length === 0,
      wrong.map(([t]) => `${t} → ${share.divisionsNamed(t).join(',')}`));
    const ALL3 = login({ turf: 'level2', trucking: 'level1', quarry: 'level1' });
    const r = await askSeen(ALL3, { message: 'hello', division: 'all' }, { script: [{ text: 'Hi! I can help with Turf Management, Trucking and the Quarry.', stop: 'end_turn' }] });
    assert('a greeting naming Turf, Trucking and Quarry from an owner holding all three: n:turf, n:trucking, n:quarry, and no tool keys',
      ['scan|n:turf', 'scan|n:trucking', 'scan|n:quarry'].every(k => r.keys('a').includes(k)) && !r.records.some(x => /^d\d/.test(x.ref)), r.keys('a'));
  });

  // ── 9b. Mathis's own sentences (PM-PLR-5) ───────────────────────────────
  // The scan reads only what Mathis wrote in its own words: not the question
  // (the asker's), and not what the answer quoted from a document or a plan
  // sheet it read (share.ownWords). Keys stored before are never worked out
  // again.
  section('Mathis\'s own sentences: the division-word scan (PM-PLR-5)');
  await part('own sentences', async () => {
    assert('share.ownWords is there', typeof share.ownWords === 'function');
    const SPEC = 'All asphalt paving shall be 3 in. thick over the base course. Turf areas get 4 in. of topsoil.';
    const lib = { digest: { kind: 'library', mode: 'search', query: 'paving', results: [
      { documentId: 41, title: 'Sample Spec', page: 2, pageLabel: 'page', chunkNo: 1, snippet: SPEC }] },
    used: [{ key: 'lib' }, { key: 'doc:41', doc: 41 }] };
    const sheet = { digest: { kind: 'plans', mode: 'sheet', set: { id: 42, title: 'Sample Plans' }, found: true, read: true,
      sheet: { seq: 1, page: 1, number: 'C-101', title: 'Sample Notes' }, text: 'Note 4: Dust control by watering twice a day during grading.' },
    used: [{ key: 'doc:42', doc: 42 }] };
    const realRun = tools_.runTool;
    const turn = async (out, tool, message, text, renders) => {
      tools_.runTool = async () => out;
      try {
        return await askSeen(TURF, Object.assign({ message, division: 'all' }, renders ? { renders } : {}), { script: [
          { tools: [tool], stop: 'tool_use' }, { text, stop: 'end_turn' }] });
      } finally { tools_.runTool = realRun; }
    };
    const scans = (r, m) => r.keys(m).filter(k => k.startsWith('scan|')).sort();
    const search = { name: 'search_library', input: { query: 'paving' } };
    let r = await turn(lib, search, 'What does the spec say about paving and Turf areas?',
      'The spec says “All asphalt paving shall be 3 in. thick over the base course.” (Sample Spec, page 2)\n> Turf areas get 4 in. of topsoil.\n\nThat is all it says on this.');
    assert('a quote from a document the answer read, in quotation marks or a blockquote: not scanned (no n:turf, no nn:paving)',
      r.tracked === true && scans(r, 'a').length === 0, scans(r, 'a'));
    assert('…the question naming Paving and Turf is not scanned either', scans(r, 'q').length === 0, scans(r, 'q'));
    assert('…and the document read is still keyed, so a reader must be able to read it', r.keys('a').includes('d1|doc:41'), r.keys('a'));
    r = await turn(lib, search, 'and the spec?', '| Item | Spec |\n|---|---|\n| C-101 | All asphalt paving shall be 3 in. thick over the base course |\n\nNothing else.');
    assert('a table cell quoting the document: not scanned', scans(r, 'a').length === 0, scans(r, 'a'));
    r = await turn(lib, search, 'and the spec?', 'Paving is not a division you hold here; the spec says “All asphalt paving shall be 3 in. thick over the base course.”');
    assert('Mathis\'s own sentence naming Paving beside the quote: nn:paving', JSON.stringify(scans(r, 'a')) === '["scan|nn:paving"]', scans(r, 'a'));
    r = await turn(lib, search, 'and the spec?', 'It says “Paving crews start on Monday.”');
    assert('a quote found in nothing this turn read is Mathis\'s own: nn:paving', JSON.stringify(scans(r, 'a')) === '["scan|nn:paving"]', scans(r, 'a'));
    r = await turn(lib, search, 'and the spec?', 'The word “Paving” is in the spec, and so is “Turf”.');
    assert('a single quoted word is Mathis\'s own, though the document has it: nn:paving and n:turf',
      JSON.stringify(scans(r, 'a')) === '["scan|n:turf","scan|nn:paving"]', scans(r, 'a'));
    r = await turn(lib, search, 'and the spec?', 'The spec calls for asphalt paving three inches thick.');
    assert('a paraphrase of the document is Mathis\'s own sentence: nn:paving', JSON.stringify(scans(r, 'a')) === '["scan|nn:paving"]', scans(r, 'a'));
    r = await turn(sheet, { name: 'read_plan_sheet', input: { set: 42, sheet: 'C-101' } }, 'what does C-101 say about dust?',
      'Sheet C-101, note 4: “Dust control by watering twice a day during grading.”',
      ['query', 'library', 'browse', 'preview', 'open', 'plans']);
    assert('a quote from a plan sheet the answer read: not scanned (no nn:dust)', r.keys('a').includes('d1|doc:42') && scans(r, 'a').length === 0, r.keys('a'));
    // A quote is taken out only where it stands: the same words written again
    // in a sentence of Mathis's own are scanned, and a piece is found in the
    // material only as whole words.
    r = await turn(lib, search, 'and the spec?', 'The spec says “asphalt paving”. Separately, our asphalt paving crew is two weeks behind.');
    assert('the quoted words again in a sentence of Mathis\'s own: that sentence is scanned (nn:paving)',
      JSON.stringify(scans(r, 'a')) === '["scan|nn:paving"]', scans(r, 'a'));
    r = await turn(lib, search, 'and the spec?', '| Item | Spec |\n|---|---|\n| Surface | asphalt paving |\n\nOur asphalt paving crew is two weeks behind.');
    assert('…and after a table cell quoting them: nn:paving', JSON.stringify(scans(r, 'a')) === '["scan|nn:paving"]', scans(r, 'a'));
    const lib2 = { digest: { kind: 'library', mode: 'search', query: 'division', results: [
      { documentId: 41, title: 'Sample Spec', page: 3, pageLabel: 'page', chunkNo: 2, snippet: 'The repaving division of the work is by area.' }] },
    used: [{ key: 'lib' }, { key: 'doc:41', doc: 41 }] };
    r = await turn(lib2, search, 'and the spec?', 'The spec splits the “paving division” of the work by area.');
    assert('a quote the material has only inside a longer word ("repaving division") is Mathis\'s own: nn:paving',
      JSON.stringify(scans(r, 'a')) === '["scan|nn:paving"]', scans(r, 'a'));
    // A document attached to the question is quoted material too.
    const realLoad = tools_.loadAttachments;
    tools_.loadAttachments = async () => [{ id: 41, title: 'Sample Spec', kind: 'PDF', pages: 1, ocr: false, contentType: 'application/pdf', text: SPEC }];
    const attachedQuote = 'It says “All asphalt paving shall be 3 in. thick over the base course.”';
    try {
      r = await askSeen(TURF, { message: 'what does it say?', division: 'all', attachments: [41], threadId: 77 },
        { threadOwned: true, script: [{ text: attachedQuote, stop: 'end_turn' }] });
    } finally { tools_.loadAttachments = realLoad; }
    assert('a quote from a document attached to the question: not scanned, and the attachment is keyed',
      r.tracked === true && scans(r, 'a').length === 0 && (r.records || []).some(x => x.key === 'doc:41'), r.keys());
    r = await askSeen(TURF, { message: 'what does it say?', division: 'all' }, { script: [{ text: attachedQuote, stop: 'end_turn' }] });
    assert('…the same words with nothing attached or read are Mathis\'s own: nn:paving', JSON.stringify(scans(r, 'a')) === '["scan|nn:paving"]', scans(r, 'a'));
    // Unit: what is material, and what is not.
    const mat = ['<<<OUTSIDE MATERIAL x>>>\nSample\n\nAsphalt paving, 3 in.\n<<<END OUTSIDE MATERIAL x>>>'];
    assert('ownWords: a piece found whole in the material is taken out; with no material nothing is',
      share.divisionsNamed(share.ownWords('Sheet note: “Asphalt paving, 3 in.”', mat)).length === 0
        && JSON.stringify(share.divisionsNamed(share.ownWords('Sheet note: “Asphalt paving, 3 in.”', []))) === '["paving"]');
    // Nothing that reads the ledger back works keys out again from words:
    // an answer stored before keeps the keys it was given.
    const shareSrc = fs.readFileSync(root('api/lib/mathis-share.js'), 'utf8');
    const callers = name => (shareSrc.match(new RegExp(`\\b(?:self\\.)?${name}\\(`, 'g')) || []).length;
    assert('scanDivisions and ownWords are called only by the ledger\'s scan (a stored row\'s keys are never worked out again)',
      callers('scanDivisions') === 2 && callers('ownWords') === 2 && /scan\(m, text, quoted\) \{ guarded\(m, 'scan', \(\) => self\.scanDivisions\(self\.ownWords\(text, quoted\), authz\)\); \}/.test(shareSrc),
      [callers('scanDivisions'), callers('ownWords')]);
  });

  // ── 10. Writes only, and previews ────────────────────────────────────────
  section('writes only');
  await part('writes only', async () => {
    const script = [{ tools: [{ name: 'query_data', input: { dataset: 'jobs', columns: ['job', 'contract'] } }], stop: 'tool_use' },
      { text: 'Turf Management has two jobs.', stop: 'end_turn' }];
    const on = await askSeen(TURF, { message: 'How is Turf doing?', division: 'all' }, { script });
    const off = await askSeen(TURF, { message: 'How is Turf doing?', division: 'all' }, { script, fail: /WITH t AS/ });
    assert('every model request is byte-identical with the ledger written and with its write failing',
      on.calls.length === 2 && JSON.stringify(on.calls) === JSON.stringify(off.calls));
    // Part 1a: the done frame names the stored question and answer, so a turn
    // whose write failed (nothing stored) has no ids; everything else the
    // browser is sent is the same.
    const noIds = s => s.replace(/,"questionId":\d+,"answerId":\d+/g, '');
    assert('…and so is every frame sent to the browser, apart from the stored ids',
      on.sse.length > 0 && noIds(on.sse) === noIds(off.sse));
    assert('…which the done frame carries only when the turn was stored',
      /"questionId":9001,"answerId":9002\}/.test(on.sse) && !/questionId|answerId/.test(off.sse), [on.sse.slice(-160), off.sse.slice(-160)]);
    assert('…a failed write is logged, and the answer was still shown', off.logged.some(l => /turn write failed/.test(l)) && /Turf Management has two jobs/.test(off.sse));
    const KEY_RE = /"used":\[(?:\{|\])|source_key|\bonly:\d|\bnn?:(?:turf|paving|kiewit|mansio|quarry|trucking|dust)\b|\bq:[a-z_]+:[a-z_*]+:|\bdsr:|\bfld:|\btab:[a-z_]+:bid|\btier:[a-z_]+:(?:sales|basic|full)|\bicvia:|\bf:[a-z_]+:(?:sales|basic|full)|\bx:[a-z_]+:|\bpod:|\blfold:|\bdoc:\d|\bv:[a-z_]+:\d|\binhref:|\bver:\d/;
    const leakCall = SEEN.calls.find(c => KEY_RE.test(c));
    const leakSse = SEEN.sse.find(s => KEY_RE.test(s));
    assert(`no model request (${SEEN.calls.length}) and no frame (${SEEN.sse.length} responses) in this file carries used, source_key or a key`,
      SEEN.calls.length > 20 && !leakCall && !leakSse, (leakCall || leakSse || '').match(KEY_RE));
  });

  section('previews');
  await part('previews', async () => {
    process.env.VERCEL_ENV = 'preview';
    let r;
    try { r = await ask(TURF, { message: 'How is Turf doing?', division: 'all' }, { script: [{ text: 'Turf Management is fine.', stop: 'end_turn' }] }); }
    finally { delete process.env.VERCEL_ENV; }
    assert('VERCEL_ENV=preview: the turn is stored untracked (sources_recorded FALSE) with no keys',
      r.write && r.tracked === false && Array.isArray(r.records) && r.records.length === 0, [r.tracked, r.records]);
    r = await ask(TURF, { message: 'How is Turf doing?', division: 'all' }, { script: [{ text: 'Turf Management is fine.', stop: 'end_turn' }] });
    assert('VERCEL_ENV unset: tracked, with ver:1 on both messages', r.tracked === true && r.keys('q').includes('ver|ver:1') && r.keys('a').includes('ver|ver:1'), r.keys());
    process.env.VERCEL_ENV = 'production';
    try { r = await ask(TURF, { message: 'How is Turf doing?', division: 'all' }, { script: [{ text: 'Turf Management is fine.', stop: 'end_turn' }] }); }
    finally { delete process.env.VERCEL_ENV; }
    assert('VERCEL_ENV=production: tracked, with ver:1', r.tracked === true && r.keys('a').includes('ver|ver:1'));
    assert('LEDGER_VERSION is 1 and the versions trusted are [1]', share.LEDGER_VERSION === 1 && JSON.stringify(share.LEDGER_VERSIONS) === '[1]');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

// ── A small reader of JavaScript source: code apart from strings, comments
//    and regular expressions, enough to find a function and its returns. ──

/** The source with every string, template text, comment and regex body blanked (same length). */
function codeMask(src) {
  const out = src.split('');
  const blank = (a, b) => { for (let i = a; i < b; i++) if (out[i] !== '\n') out[i] = ' '; };
  let i = 0;
  const stack = [];   // template nesting: depth of ${ braces at which a template resumes
  let braces = 0;
  let prev = '';      // last significant character
  let prevWord = '';
  while (i < src.length) {
    const ch = src[i], nx = src[i + 1];
    if (ch === '/' && nx === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? src.length : e; blank(i, end); i = end; continue; }
    if (ch === '/' && nx === '*') { const e = src.indexOf('*/', i + 2); const end = e < 0 ? src.length : e + 2; blank(i, end); i = end; continue; }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== ch) { if (src[j] === '\\') j++; j++; }
      blank(i + 1, j); i = j + 1; prev = 'a'; prevWord = ''; continue;
    }
    if (ch === '`' || (ch === '}' && stack.length && stack[stack.length - 1] === braces)) {
      if (ch === '}') stack.pop();
      let j = i + 1;
      while (j < src.length && src[j] !== '`' && !(src[j] === '$' && src[j + 1] === '{')) { if (src[j] === '\\') j++; j++; }
      blank(i + 1, j);
      if (src[j] === '$') { stack.push(braces); i = j + 2; prev = '{'; continue; }
      i = j + 1; prev = 'a'; prevWord = ''; continue;
    }
    if (ch === '/') {
      const regexOk = !prev || '(,=:[!&|?{};+-*%<>~^'.includes(prev) || ['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new'].includes(prevWord);
      if (regexOk) {
        let j = i + 1, cls = false;
        while (j < src.length && (cls || src[j] !== '/')) { if (src[j] === '\\') j++; else if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; j++; }
        blank(i + 1, j); i = j + 1;
        while (/[a-z]/i.test(src[i] || '')) i++;
        prev = 'a'; prevWord = ''; continue;
      }
    }
    if (ch === '{') braces++;
    if (ch === '}') braces--;
    if (/\s/.test(ch)) { i++; continue; }
    if (/[A-Za-z_$0-9]/.test(ch)) {
      let j = i; while (/[A-Za-z_$0-9]/.test(src[j] || '')) j++;
      prevWord = src.slice(i, j); prev = 'a'; i = j; continue;
    }
    prev = ch; prevWord = ''; i++;
  }
  return out.join('');
}
function matchClose(masked, open) {
  const pairs = { '{': '}', '(': ')', '[': ']' };
  const o = masked[open], c = pairs[o];
  let d = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === o) d++;
    else if (masked[i] === c) { d--; if (!d) return i; }
  }
  return -1;
}
/** The source of a top-level function declaration (async or not), by name. */
function functionSource(src, name) {
  const masked = codeMask(src);
  const re = new RegExp(`(^|\\n)(async\\s+)?function\\s+${name}\\s*\\(`, 'g');
  const m = re.exec(masked);
  if (!m) return null;
  const paren = masked.indexOf('(', m.index + m[0].length - 1);
  const close = matchClose(masked, paren);
  const brace = masked.indexOf('{', close);
  const end = matchClose(masked, brace);
  return src.slice(m.index, end + 1);
}
/** The tool names a dispatch function compares `name` with. */
function dispatchNames(fnSrc) {
  const names = new Set();
  const consts = { 'vault.TOOL_NAME': vault.TOOL_NAME, 'browse.BROWSE_TOOL': browse.BROWSE_TOOL, 'browse.FIND_TOOL': browse.FIND_TOOL };
  for (const m of String(fnSrc || '').matchAll(/name === (?:'([a-z_]+)'|([A-Za-z_.]+))/g)) {
    if (m[1]) names.add(m[1]);
    else if (consts[m[2]]) names.add(consts[m[2]]);
    else names.add(`<unknown ${m[2]}>`);
  }
  // A list of names dispatched together (the plan tools: planTools.NAMES).
  const lists = { 'planTools.NAMES': planTools ? planTools.NAMES : null };
  for (const m of String(fnSrc || '').matchAll(/([A-Za-z_.]+)\.includes\(name\)/g)) {
    if (Array.isArray(lists[m[1]])) for (const n of lists[m[1]]) names.add(n);
    else names.add(`<unknown ${m[1]}>`);
  }
  return [...names];
}
/**
 * The returns of a function, outside the functions nested in it, that give
 * back an error, a digest or a spread result without a `used` beside it; and
 * any return of something else that is not a plain value.
 */
function unkeyedReturns(fnSrc) {
  const src = String(fnSrc || '');
  const masked = codeMask(src);
  const bodyStart = masked.indexOf('{', matchClose(masked, masked.indexOf('(')));
  // The bodies of functions nested inside: their returns are theirs.
  const nested = [];
  for (const m of masked.matchAll(/=>\s*\{|\bfunction\b[^{]*\{/g)) {
    const at = m.index + m[0].length - 1;
    if (at > bodyStart) nested.push([at, matchClose(masked, at)]);
  }
  const inNested = i => nested.some(([a, b]) => i > a && i < b);
  const missing = [];
  let total = 0;
  for (const m of masked.matchAll(/\breturn\b/g)) {
    if (m.index < bodyStart || inNested(m.index)) continue;
    total++;
    let j = m.index + 6;
    while (/\s/.test(masked[j])) j++;
    const line = src.slice(m.index, src.indexOf('\n', m.index)).trim();
    if (masked[j] === '{') {
      const end = matchClose(masked, j);
      const inner = masked.slice(j + 1, end);
      const keys = splitTop(inner).map(p => p.trim()).filter(Boolean).map(p => (p.startsWith('...') ? '...' : (/^([A-Za-z_$][\w$]*)/.exec(p) || [])[1]));
      if ((keys.includes('error') || keys.includes('digest') || keys.includes('...')) && !keys.includes('used')) missing.push(line);
      continue;
    }
    // A return of anything else in these functions would be a result
    // without keys: there are none today.
    missing.push(line);
  }
  return { total, missing };
}
