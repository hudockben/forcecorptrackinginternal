#!/usr/bin/env node
'use strict';
/**
 * The sharing oracle (sharing, PR 3): api/lib/mathis-share.js meets, checked
 * against what the model was actually given. Owner withholding uses meets for
 * the owner; P4 will use the same meets for the people a conversation is
 * shared with. This holds it to the plan's differential rule before anyone
 * else is ever served:
 *
 *   For every owner × reader × read: run the read as the owner through the
 *   real tools (real loaders, real digest builders) over a stub database,
 *   take exactly what the model got, and its keys. If every key is met by
 *   the reader (owner: false), then every value the model got (each leaf of
 *   the figures, by its name) is in the reader's OWN run of the same read,
 *   and every division, records area or field named in an error is one the
 *   reader holds or has in their own catalogue.
 *
 * Run: node scripts/test-mathis-share-oracle.js
 *
 * Also:
 *   - nn:<division> is met by readers who hold it, and not by others.
 *   - The share floor: a Turf sales reader does not meet a Turf level 1
 *     owner's job figures (they carry the roster by name), nor
 *     q:employees:turf:sales; the owner themselves does.
 *   - Central purchasing's q:purchase_orders:paving:… and the Executive
 *     login's q:equipment_register:unassigned:full are met by readers
 *     through the same gate and by no one else.
 *   - The intercompany list: a level 3 answer is met only by a reader at
 *     level 3 or admin in every division whose level decided which entries'
 *     money it showed (tier:intercompany:full when its owner held
 *     Intercompany level 3; otherwise icvia:<division>:full for Trucking or
 *     Dust Control, which a reader at level 3 in Intercompany meets too,
 *     since it shows every entry's money); a reader at level 2 there is not,
 *     even one at level 3 through the other of the two (the same reach).
 *   - Written help (step 6, PR 6.1): an answer is met only by a reader who
 *     holds its division and has every control it named (hn:<d>:<need>,
 *     tab:<d>:<tab>): Turf level 2's naming "+ Add Delivery" is hidden from
 *     a Turf level 1 reader and shown to level 3; Turf level 3's naming
 *     "Manage Lists" is hidden from level 2; an unknown need is met by no
 *     one; level 2's naming the uploader's "Move to trash" is shown to every
 *     administrator (whose Delete covers it), never cut off at it. Swept
 *     over every login × job division × tab × topic, with copies that drop
 *     the need check or the control keys caught.
 *   - Mutation: copies of mathis-share.js with one rule taken out (the
 *     holder check, fieldOpen, the tier check, a digest part check, the n:
 *     check, the tab: check, the tier: check, the share floor, the records
 *     area's own gate, and the icvia: check's parts) are each caught by the
 *     oracle.
 *
 * Sharing, PR 4: the same differential through cutFor (the pairs a reader is
 * shown of a whole conversation), the question's own keys in the cut, and
 * v: met through liveChecks' job-file statement.
 *
 * Logins (plan §10): platform admin; company admin; Turf admin, level 3, 2,
 * 1 and sales; Paving level 2 alone and with Executive; Kiewit sales; payroll
 * approver and coder; central purchasing; field-only; holders of one other
 * division each (Quarry, Trucking, Dust Control, Kiewit Mansio); Executive
 * without Turf; Executive only; the intercompany list's levels 3 (Trucking,
 * Dust Control, Intercompany, and Trucking level 3 with Dust Control level
 * 2) and its levels mixed (Intercompany level 1, 2 or 3 beside a Trucking or
 * Dust Control level, and Dust Control level 3 with Turf level 3). A login
 * in another company is not here: the company is P4's audience rule
 * (Company only), not meets.
 *
 * No database, no network, no model: every SELECT is answered from its own
 * column list with invented values (Sample Job 1, Sample Crew 1).
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');
const root = p => path.resolve(__dirname, '..', p);

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test/test';
process.env.JWT_SECRET   = process.env.JWT_SECRET   || 'test-secret-for-share-oracle';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
delete process.env.VERCEL_ENV;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined && detail !== '' ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 1500) : ''}`); }
}
const section = t => console.log(`\n══════════ ${t} ══════════`);
const REAL_ERROR = console.error;
const REAL_WARN = console.warn;
async function quiet(fn) {
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.error = REAL_ERROR; console.warn = REAL_WARN; }
}
async function part(name, fn) {
  try { await fn(); } catch (e) { assert(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e)); }
}

// ── The fixture world (as scripts/test-mathis-turn-sources.js has it) ────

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
  // one from neither, each with its own figures, so a reader shown less of
  // them than its owner is caught (mathis-data/divisions.js intercompany_billing).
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


// The endpoint module is loaded only for modelDigest (what the model is
// handed of a figures result); its database and model are never reached.
const neonPath = require.resolve('@neondatabase/serverless');
// A section may answer the endpoints' statements itself (part 2's renamed chat).
let neonOverride = null;
require.cache[neonPath] = { id: neonPath, filename: neonPath, loaded: true, exports: { neon: () => (neonOverride ? neonOverride() : makeWorld().sql) } };
function NoModel() { this.messages = { create: () => { throw new Error('the model is never called here'); } }; }
const sdkPath = require.resolve('@anthropic-ai/sdk');
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: NoModel };

const SHARE_PATH = root('api/lib/mathis-share.js');
let share = null;
try { share = require(SHARE_PATH); } catch { share = null; }
const data    = require(root('api/lib/mathis-data'));
const engine  = data.engine;
const mctx    = require(root('api/lib/mathis-context.js'));
const tools_  = require(root('api/lib/mathis-tools.js'));
const help_   = require(root('api/lib/mathis-help.js'));
const browse  = require(root('api/lib/mathis-browse.js'));
const askApi  = require(root('api/ai/mathis.js'));
const P3 = Boolean(share && typeof share.meets === 'function');

// ── Logins ────────────────────────────────────────────────────────────────

let nextId = 910000;
function login(name, roles, over = {}) {
  const id = ++nextId;
  return Object.assign({ name, userId: id, username: `reader-${id}-q3x`, companyCode: COMPANY, role: 'level1',
    divisionRoles: roles, allowedDivisions: [], isPlatformAdmin: false }, over);
}
const EVERY = {};
for (const d of ['turf', 'paving', 'kiewit', 'mansio', 'quarry', 'dust', 'trucking', 'intercompany', 'executive', 'scheduler',
  'fuel_admin', 'purchase_orders', 'safety']) EVERY[d] = 'admin';
EVERY.payroll = 'level3';
const LOGINS = [
  login('platform admin', {}, { role: 'admin', isPlatformAdmin: true }),
  login('company admin', EVERY, { role: 'admin' }),
  login('Turf admin', { turf: 'admin' }, { role: 'level3' }),
  login('Turf level 3', { turf: 'level3' }, { role: 'level3' }),
  login('Turf level 2', { turf: 'level2' }, { role: 'level2' }),
  login('Turf level 1', { turf: 'level1' }),
  login('Turf sales', { turf: 'sales' }),
  login('Paving level 2', { paving: 'level2' }, { role: 'level2' }),
  login('Paving level 2 + Executive', { paving: 'level2', executive: 'level1' }, { role: 'level2' }),
  login('Kiewit sales', { kiewit: 'sales' }),
  login('payroll approver', { payroll: 'level3' }, { role: 'level3' }),
  login('payroll coder', { payroll: 'level2' }, { role: 'level2' }),
  login('central purchasing', { purchase_orders: 'level2' }, { role: 'level2' }),
  login('field only', { timesheet: 'level1' }),
  login('Quarry level 3', { quarry: 'level3' }, { role: 'level3' }),
  login('Trucking level 2', { trucking: 'level2' }, { role: 'level2' }),
  login('Dust Control level 1', { dust: 'level1' }),
  login('Kiewit Mansio level 1', { mansio: 'level1' }),
  login('Executive without Turf', { executive: 'level1', paving: 'level1' }),
  login('Executive only', { executive: 'level1' }),
  login('Trucking level 3', { trucking: 'level3' }, { role: 'level3' }),
  login('Dust Control level 3', { dust: 'level3' }, { role: 'level3' }),
  login('Intercompany level 3', { intercompany: 'level3' }, { role: 'level3' }),
  login('Trucking level 3 + Dust Control level 2', { trucking: 'level3', dust: 'level2' }, { role: 'level3' }),
  // Levels mixed across the intercompany list's three divisions, and a
  // level 3 elsewhere beside one: a row that turns on a level its keys do
  // not name reaches one of these as a reader who meets them.
  login('Intercompany level 1 + Trucking level 3', { intercompany: 'level1', trucking: 'level3' }, { role: 'level3' }),
  login('Intercompany level 2 + Dust Control level 3', { intercompany: 'level2', dust: 'level3' }, { role: 'level3' }),
  login('Intercompany level 3 + Trucking level 1', { intercompany: 'level3', trucking: 'level1' }, { role: 'level3' }),
  login('Intercompany + Trucking level 3', { intercompany: 'level3', trucking: 'level3' }, { role: 'level3' }),
  login('Dust Control level 3 + Turf level 3', { dust: 'level3', turf: 'level3' }, { role: 'level3' }),
  // The other panel pages' own sides (6.3): the Safety Center's crew and
  // supervisor, the Scheduler's haul window, the haul log's read-only level,
  // Quarry Sales with and without Quarry, and the Fuel Admin grant.
  login('Safety crew', { safety: 'level1' }),
  login('Safety supervisor', { safety: 'level3' }, { role: 'level3' }),
  login('Scheduler level 1', { scheduler: 'level1' }),
  login('Scheduler level 2', { scheduler: 'level2' }, { role: 'level2' }),
  login('Trucking level 1', { trucking: 'level1' }),
  login('Quarry Sales only', { quarry_sales: 'level1' }),
  login('Quarry Sales + Quarry level 1', { quarry_sales: 'level1', quarry: 'level1' }),
  login('Fuel Admin', { fuel_admin: 'level1' }),
];
const byName = n => LOGINS.find(L => L.name === n);

// ── Reads ─────────────────────────────────────────────────────────────────

function reads() {
  const out = [];
  for (const [k, ds] of data.registry) {
    const divs = Array.isArray(ds.divisions) && ds.divisions.length ? ds.divisions : [null];
    for (const d of divs) {
      const filters = d ? { filters: [{ field: 'division', op: 'eq', value: d }] } : {};
      out.push({ name: 'query_data', input: Object.assign({ dataset: k }, filters) });
      out.push({ name: 'query_data', input: Object.assign({ dataset: k, columns: Object.keys(ds.fields) }, filters) });
    }
  }
  // Change orders by kind and date only: no field of them carries a tab, so
  // only the tab key stands between Turf level 1 and level 2's Quantity rows.
  out.push({ name: 'query_data', input: { dataset: 'change_orders', columns: ['job', 'kind', 'number', 'date'], filters: [{ field: 'division', op: 'eq', value: 'turf' }] } });
  // The equipment areas the Executive division reads through its own gate.
  out.push({ name: 'query_data', input: { dataset: 'equipment_register', filters: [{ field: 'division', op: 'eq', value: 'unassigned' }] } });
  for (const d of tools_.SUPPORTED) out.push({ name: 'get_division_figures', input: { division: d } });
  for (const d of tools_.JOB_HISTORY_DIVISIONS) out.push({ name: 'get_job_history', input: { division: d } });
  for (const d of tools_.JOB_HISTORY_DIVISIONS) out.push({ name: browse.BROWSE_TOOL, input: { where: 'job_documents', division: d } });
  out.push({ name: browse.BROWSE_TOOL, input: { where: 'library' } });
  // Errors and a correction.
  out.push({ name: 'query_data', input: { dataset: 'no_such_area' } });
  out.push({ name: 'query_data', input: { dataset: 'jobs', columns: ['job', 'no_such_field'] } });
  // A field refused by its payIn, naming the asker's level in Intercompany
  // (engine payShutReason): every column of the list is more than a read
  // may ask for, so this is the read that reaches it.
  out.push({ name: 'query_data', input: { dataset: 'intercompany_billing', columns: ['date', 'ic_amount'] } });
  out.push({ name: 'query_data', input: { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Sampel Job 1' }] } });
  out.push({ name: 'get_division_figures', input: { division: 'no_such_division' } });
  return out;
}
const READS = reads();
const label = r => `${r.name} ${JSON.stringify(r.input)}`;

// ── What the model got ────────────────────────────────────────────────────

const CODE = '0123456789abcdef';
const ctxOf = L => ({ sql: makeWorld().sql, companyCode: COMPANY, authz: L, division: null, previews: true, browses: true });
async function runAs(L, r) {
  let out;
  try { out = await quiet(() => tools_.runTool(ctxOf(L), r.name, r.input)); }
  catch (e) { out = { error: 'That data could not be read just now.' }; }
  let view;
  if (out && out.help) view = { json: out.help };
  else if (out && out.digest) {
    if (out.digest.kind === 'library') view = { text: tools_.libraryForModel(out.digest, CODE) };
    else if (out.digest.kind === 'browse') view = { text: tools_.browseForModel(out.digest, CODE) };
    else view = { json: JSON.parse(JSON.stringify(askApi.modelDigest(out.digest, { documentIds: false }))) };
  } else view = { text: String((out && out.error) || 'No data.') };
  const keys = (out && Array.isArray(out.used) ? out.used : []).map(k => (typeof k === 'string' ? { key: k, detail: {} }
    : { key: k.key, detail: k.detail ? { fields: k.detail.fields, parts: k.detail.parts } : {} }));
  return { view, keys, used: Boolean(out && Array.isArray(out.used)) };
}

// Wording that describes the asker's own view rather than carrying data:
// what a digest says it covers, its limits, which view it is, and whether
// costs, hours, pay or the crew by job are shown to THIS asker. heldFigures
// names the figures left blank at the asker's level, as excludedDivisions
// lists them too (engine HELD_FIGURES_LIMIT): a reader shown those figures
// has no such note in their own run.
const WORDING = new Set(['covers', 'limits', 'view', 'notCovered', 'costVisible', 'hoursVisible', 'payVisible',
  'assignedVisible', 'excludedDivisions', 'unreadable', 'heldFigures']);
// Counts of what the asker was shown: the owner's may be smaller than the
// reader's (the reader sees more rows), never larger.
const COUNTS = new Set(['matchedRows', 'shown', 'groupCount', 'total', 'count', 'contractJobs', 'activeProjects', 'totalProjects']);
// The directory's rosters: a list of names, and "Another crew list" stands
// for a list the asker does not hold (company.js OTHER_ROSTER), which names
// nothing.
const NAMES_NOTHING = new Set(['Another crew list', 'a division crew list']);
function tokens(v, key = '', out = { set: new Set(), counts: new Map() }) {
  if (WORDING.has(key)) return out;
  if (Array.isArray(v)) { for (const x of v) tokens(x, key, out); return out; }
  if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) tokens(x, k, out); return out; }
  if (v == null) return out;                      // nothing given
  if (COUNTS.has(key) && typeof v === 'number') {
    out.counts.set(key, Math.max(out.counts.has(key) ? out.counts.get(key) : -Infinity, v));
    return out;
  }
  if (key === 'rosters' && typeof v === 'string') {
    for (const r of v.split(', ')) if (!NAMES_NOTHING.has(r)) out.set.add(`${key}=${JSON.stringify(r)}`);
    return out;
  }
  out.set.add(`${key}=${JSON.stringify(v)}`);
  return out;
}
const textOf = view => (view.json ? JSON.stringify(view.json) : view.text);
const DIV_NAMES = Object.entries(tools_.HUMAN);
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The divisions a text names, by key (as a JSON value) or by its label. */
function divisionsNamed(text) {
  const out = new Set();
  for (const [d, name] of DIV_NAMES) if (text.includes(`"${d}"`) || new RegExp(`\\b${esc(name)}\\b`).test(text)) out.add(d);
  return out;
}
/*
 * The sentences of a refusal that say a login's level and name division d
 * ("IC amount needs level 3 or admin in Intercompany; this login holds level
 * 2 there", "...level 1 in Dust Control."): a reader who does not hold d is
 * told the asker's level there unless their own run says the same, word for
 * word. Naming d in their own run is not enough: theirs may say "this login
 * does not hold Intercompany".
 */
const SAYS_LEVEL = /\bthis login (?:holds|does not hold)\b|\blevel \d (?:in|and)\b|\bno level that reaches it\b|\bneeds level \d\b/;
function levelSentences(text, d) {
  const name = tools_.HUMAN[d];
  return String(text).split(/(?<=\.)\s+/).filter(s => SAYS_LEVEL.test(s)
    && (s.includes(`"${d}"`) || new RegExp(`\\b${esc(name)}\\b`).test(s)));
}
/** Records areas an error names (by key), and fields of the read's own area. */
function namesIn(text, dsKey) {
  const out = { datasets: [], fields: [] };
  for (const k of data.registry.keys()) if (new RegExp(`\\b${k}\\b`).test(text)) out.datasets.push(k);
  const ds = dsKey && data.registry.get(dsKey);
  if (ds) for (const f of Object.keys(ds.fields)) if (f.includes('_') && new RegExp(`\\b${f}\\b`).test(text)) out.fields.push([dsKey, f]);
  return out;
}
const heldBy = (R, d) => mctx.resolveDivision(d, R) === d;

/** What the reader would learn from the owner's view that their own run does not show them. */
function leaks(owner, mine, R, r) {
  const bad = [];
  const restricted = owner.view.json && owner.view.json.kind === 'restricted';   // wording about the owner's own access, no data
  if (owner.view.json && !restricted) {
    if (!mine.view.json) bad.push(`the reader's own run is an error: ${mine.view.text}`);
    else {
      const have = tokens(mine.view.json);
      const got = tokens(owner.view.json);
      for (const t of got.set) if (!have.set.has(t)) bad.push(t);
      for (const [k, n] of got.counts) {
        if (have.counts.has(k) && have.counts.get(k) >= n) continue;
        // Level 1 and 2's division totals count the jobs with a contract
        // (mathis-digests.js basicSummary); a reader at level 3 is given
        // every job's contract instead, so the count is theirs already.
        if (k === 'contractJobs' && !have.counts.has(k) && r.input && engine.tierIn(R, r.input.division) === 'full') continue;
        bad.push(`${k}=${n} (count)`);
      }
    }
  } else if (!owner.view.json && owner.view.text !== mine.view.text) {
    const n = namesIn(owner.view.text, r.input && r.input.dataset);
    for (const k of n.datasets) if (!engine.reachOf(data.registry.get(k), R).size) bad.push(`records area ${k}`);
    for (const [k, f] of n.fields) {
      const ds = data.registry.get(k);
      if (![...engine.reachOf(ds, R)].some(([d, t]) => engine.fieldOpen(ds, R, d, t, f))) bad.push(`field ${k}.${f}`);
    }
  }
  const mineText = textOf(mine.view);
  for (const d of divisionsNamed(textOf(owner.view))) {
    if (heldBy(R, d)) continue;
    if (!divisionsNamed(mineText).has(d)) { bad.push(`division ${d}`); continue; }
    // A refusal's sentence (a digest's wording is the model's guidance, and
    // its figures are compared above).
    if (owner.view.json) continue;
    const theirs = levelSentences(mineText, d);
    const told = levelSentences(textOf(owner.view), d).find(x => !theirs.includes(x));
    if (told) bad.push(`division ${d}, the asker's level: ${told.slice(0, 160)}`);
  }
  return bad;
}

// ── The grid ──────────────────────────────────────────────────────────────

const RUNS = new Map();      // `${login}|${read}` → run
async function runOf(L, r) {
  const k = `${L.userId}|${label(r)}`;
  if (!RUNS.has(k)) RUNS.set(k, await runAs(L, r));
  return RUNS.get(k);
}
const isMarker = k => /^(ver|inhref):/.test(k);
/** Does R meet every key of a run (as a reader, not its owner), under a given meets? */
function metAll(meetsFn, run, R) {
  const keys = run.keys.filter(k => !isMarker(k.key));
  return keys.length > 0 && keys.every(k => meetsFn(k, R, { owner: false, live: null }));
}
/** Every owner × reader × read the meets given lets through, and what each would leak. */
async function sweep(meetsFn) {
  const out = { met: 0, leaks: [] };
  for (const O of LOGINS) {
    for (const r of READS) {
      const run = await runOf(O, r);
      for (const R of LOGINS) {
        if (R === O || !metAll(meetsFn, run, R)) continue;
        out.met++;
        const bad = leaks(run, await runOf(R, r), R, r);
        if (bad.length) out.leaks.push({ owner: O.name, reader: R.name, read: label(r), keys: run.keys.map(k => k.key).join(' '), bad: bad.slice(0, 4) });
      }
    }
  }
  return out;
}

/**
 * mathis-share.js with one rule taken out ([from, to] replacements, each
 * found exactly once), compiled at its own path so its requires resolve as
 * the real one's do.
 */
function mutantModule(name, ...edits) {
  let src = fs.readFileSync(SHARE_PATH, 'utf8');
  for (const [from, to] of edits) {
    if (src.split(from).length !== 2) return { name, error: `the rule to take out was not found once: ${from}` };
    src = src.replace(from, to);
  }
  const m = new Module(SHARE_PATH, module);
  m.filename = SHARE_PATH;
  m.paths = Module._nodeModulePaths(path.dirname(SHARE_PATH));
  m._compile(src, SHARE_PATH);
  return { name, exports: m.exports };
}
function mutant(name, ...edits) {
  const m = mutantModule(name, ...edits);
  return m.error ? m : { name, meets: m.exports.meets };
}
const MUTANTS = () => [
  mutant('the holder check on a job division\'s figures (f:)',
    ['if (!VIEW_RANK[view] || !holds(R, d)) return false;', 'if (!VIEW_RANK[view]) return false;'],
    ['if (!rule || !heldThen(authz, d)) return false;', 'if (!rule) return false;']),
  mutant('fieldOpen on a records area\'s fields (q:)',
    ['if (!engine.fieldOpen(ds, R, d, have, name)) return false;', '']),
  mutant('the tier check on a records area (q:)',
    ['if (!tierAtLeast(have, need)) return false;', 'if (!have) return false;']),
  mutant('the digest part check (f:)',
    ['if (!partRuleMet(part, R, d)) return false;', '']),
  mutant('the n: check',
    ['return p.length === 2 && holds(R, p[1]);', 'return p.length === 2;']),
  mutant('the tab: check',
    ["return p.length === 3 && holds(R, p[1]) && ctx.tabVisible(R, p[1], p[2].split('|').filter(Boolean));", 'return p.length === 3 && holds(R, p[1]);']),
  mutant('the tier: check',
    ['return p.length === 3 && Boolean(TIERS[p[2]]) && holdsAt(R, p[1], p[2]);', 'return p.length === 3;']),
  mutant('the share floor',
    ["const need = owner ? tier : higher(tier, SHARE_FLOOR.datasets[ds.key] || 'sales');", 'const need = tier;'],
    ['const floor = owner ? null : SHARE_FLOOR.parts[part];', 'const floor = null;']),
  mutant('the records area\'s own gate on q: (reachOf)',
    ['const have = engine.reachOf(ds, R).get(d);', 'const have = engineOf().tierIn(R, d);']),
  mutant('the icvia: check\'s Intercompany level (level 2 accepted)',
    ["|| holdsAt(R, 'intercompany', 'full'));", "|| holdsAt(R, 'intercompany', 'basic'));"]),
  mutant('the icvia: check\'s division (either of the two at level 3 accepted)',
    ["&& (holdsAt(R, p[1], 'full') ||", "&& (holdsAt(R, 'trucking', 'full') || holdsAt(R, 'dust', 'full') ||"]),
  mutant('the icvia: check\'s division test (any division)',
    ["return p.length === 3 && ['trucking', 'dust'].includes(p[1]) && p[2] === 'full'", "return p.length === 3 && p[2] === 'full'"]),
  mutant('the icvia: check\'s level test (any level)',
    ["return p.length === 3 && ['trucking', 'dust'].includes(p[1]) && p[2] === 'full'", "return p.length === 3 && ['trucking', 'dust'].includes(p[1])"]),
];

/*
 * Rules pinned by name: what the documented tiers say, for keys whose
 * content the stub world cannot tell apart (the tier a records area was read
 * at when every field is open lower down; the share floor, which is policy
 * and not a page difference; a digest part whose tab no level of that view
 * lacks today). Each is [key, detail, who meets it]; everyone else in the
 * grid must not.
 */
const PINS = [
  ['q:jobs:turf:full', { fields: ['job', 'status'] }, ['platform admin', 'company admin', 'Turf admin', 'Turf level 3', 'Dust Control level 3 + Turf level 3'],
    'a records area read at level 3 needs level 3, even for its level 1 columns'],
  ['q:employees:turf:sales', { fields: ['name'] }, ['platform admin', 'company admin', 'Turf admin', 'Turf level 3', 'Turf level 2', 'Turf level 1', 'Dust Control level 3 + Turf level 3'],
    'the share floor: a roster read at the sales level needs level 1 (Turf sales does not meet it)'],
  ['f:turf:sales', { parts: ['jobs.identity', 'crew.names'] }, ['platform admin', 'company admin', 'Turf admin', 'Turf level 3', 'Turf level 2', 'Turf level 1', 'Dust Control level 3 + Turf level 3'],
    'the share floor: job figures at the sales level carrying the roster by name need level 1'],
  ['f:turf:sales', { parts: ['jobs.identity'] }, ['platform admin', 'company admin', 'Turf admin', 'Turf level 3', 'Turf level 2', 'Turf level 1', 'Turf sales', 'Dust Control level 3 + Turf level 3'],
    'job identity alone at the sales level: every Turf holder'],
  ['f:turf:basic', { parts: ['jobs.identity', 'equip.hours'] }, ['platform admin', 'company admin', 'Turf admin', 'Turf level 3', 'Dust Control level 3 + Turf level 3'],
    'a digest part needs its tab: machine hours are on Equipment Utilization, which Turf level 1 and 2 do not open'],
  ['f:turf:basic', { parts: ['inventory.rubber'] }, ['platform admin', 'company admin', 'Turf admin', 'Turf level 3', 'Dust Control level 3 + Turf level 3'],
    'rubber inventory: level 3 and admin only'],
  ['tab:turf:bid|cost', {}, ['platform admin', 'company admin', 'Turf admin', 'Turf level 3', 'Turf level 2', 'Dust Control level 3 + Turf level 3'],
    'Bid Items or Cost Tracking open: Turf level 2 and up, not level 1 or sales'],
  ['f:paving:basic', { parts: ['jobs.identity'] }, ['platform admin', 'company admin', 'Paving level 2', 'Paving level 2 + Executive', 'Executive without Turf'],
    'Paving\'s figures: Paving holders only'],
  ['n:paving', {}, ['platform admin', 'company admin', 'Paving level 2', 'Paving level 2 + Executive', 'Executive without Turf'],
    'n:paving: Paving holders only'],
  ['q:change_orders:turf:basic', { fields: ['cost_code'] }, ['platform admin', 'company admin', 'Turf admin', 'Turf level 3', 'Turf level 2', 'Dust Control level 3 + Turf level 3'],
    'a change order\'s bid line (cost code) is on Bid Items: Turf level 2 and up'],
  ['q:purchase_orders:paving:basic', { fields: ['po_number'] }, ['platform admin', 'company admin', 'Paving level 2', 'Paving level 2 + Executive', 'central purchasing', 'Executive without Turf'],
    'Paving\'s orders: through their own gate (central purchasing) or by holding Paving'],
  ['q:equipment_register:unassigned:full', { fields: ['machine'] }, ['platform admin', 'company admin', 'Paving level 2 + Executive', 'Executive without Turf', 'Executive only'],
    'machines with no home division: through the Executive division only'],
  ['tier:dust:full', {}, ['platform admin', 'company admin', 'Dust Control level 3', 'Intercompany level 2 + Dust Control level 3', 'Dust Control level 3 + Turf level 3'],
    'level 3 in Dust Control: not Dust Control level 1 or 2, nor level 3 in Trucking or Intercompany'],
  ['tier:trucking:full', {}, ['platform admin', 'company admin', 'Trucking level 3', 'Trucking level 3 + Dust Control level 2',
    'Intercompany level 1 + Trucking level 3', 'Intercompany + Trucking level 3'],
    'level 3 in Trucking: not Trucking level 2, nor level 3 in Dust Control or Intercompany'],
  ['tier:intercompany:full', {}, ['platform admin', 'company admin', 'Intercompany level 3', 'Intercompany level 3 + Trucking level 1', 'Intercompany + Trucking level 3'],
    'level 3 in Intercompany: not level 3 in Trucking or Dust Control'],
  // The intercompany list read at Trucking or Dust Control level 3, below
  // Intercompany level 3 (the owner's call, 2026-12-23): Intercompany's
  // level 3 shows every entry's money, so it meets them too. The dust
  // figures' and old rows' tier:dust:full and tier:trucking:full above stay
  // as they are.
  ['icvia:trucking:full', {}, ['platform admin', 'company admin', 'Trucking level 3', 'Trucking level 3 + Dust Control level 2',
    'Intercompany level 1 + Trucking level 3', 'Intercompany + Trucking level 3', 'Intercompany level 3', 'Intercompany level 3 + Trucking level 1'],
    'the intercompany list read at Trucking level 3: level 3 in Trucking or in Intercompany; not Trucking level 2, Dust Control level 3 or Intercompany level 1 or 2'],
  ['icvia:dust:full', {}, ['platform admin', 'company admin', 'Dust Control level 3', 'Intercompany level 2 + Dust Control level 3', 'Dust Control level 3 + Turf level 3',
    'Intercompany level 3', 'Intercompany level 3 + Trucking level 1', 'Intercompany + Trucking level 3'],
    'the intercompany list read at Dust Control level 3: level 3 in Dust Control or in Intercompany; not Dust Control level 1 or 2, Trucking level 3 or Intercompany level 1 or 2'],
  ['icvia:intercompany:full', {}, [], 'icvia: names Trucking or Dust Control only: no one meets it for Intercompany'],
  ['icvia:turf:full', {}, [], 'icvia: names Trucking or Dust Control only: no one meets it for another division'],
  ['icvia:dust:basic', {}, [], 'icvia: is level 3 only: no one meets it at another level'],
];
function pinsMissed(meetsFn) {
  const out = [];
  for (const [key, detail, who, why] of PINS) {
    const got = LOGINS.filter(R => meetsFn({ key, detail }, R, { owner: false, live: null })).map(R => R.name);
    if (JSON.stringify(got) !== JSON.stringify(LOGINS.filter(R => who.includes(R.name)).map(R => R.name))) out.push({ key, why, got });
  }
  return out;
}

(async () => {
  section('before anything');
  assert('api/lib/mathis-share.js has meets (sharing, PR 3)', P3, share ? Object.keys(share).join(', ') : 'mathis-share.js does not load');
  const sample = await runOf(byName('Turf level 1'), READS[0]);
  assert('the tools give the keys of what each read drew on (used)', sample.used && sample.keys.length > 0, sample.keys);
  if (!P3) {
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(1);
  }

  section('the differential: what the model got, against the reader\'s own');
  let real = null;
  await part('differential', async () => {
    real = await sweep(share.meets);
    const pairs = LOGINS.length * (LOGINS.length - 1) * READS.length;
    let noKeys = 0;
    for (const O of LOGINS) for (const r of READS) if (!(await runOf(O, r)).used) noKeys++;
    assert(`every one of ${LOGINS.length * READS.length} owner runs (${LOGINS.length} logins × ${READS.length} reads) gave its keys`, noKeys === 0, noKeys);
    assert(`no reader who meets an answer's keys is given anything their own run of it does not show them (${real.met} of ${pairs} owner × reader × read met)`,
      real.leaks.length === 0, real.leaks.slice(0, 6));
    assert('…and the grid is not trivial: thousands met, and far more not', real.met > 5000 && real.met < pairs / 2, real.met);
    const L1 = byName('Turf level 1'), L2 = byName('Turf level 2');
    const co = READS.find(r => r.name === 'query_data' && r.input.dataset === 'change_orders' && Array.isArray(r.input.columns) && r.input.columns.length === 4);
    const own2 = await runOf(L2, co), own1 = await runOf(L1, co);
    assert('Turf level 2\'s change orders by kind and date carry the tab key, and Turf level 1 does not meet them',
      own2.keys.some(k => k.key === 'tab:turf:bid|cost') && !metAll(share.meets, own2, L1) && metAll(share.meets, own2, byName('Turf level 3')));
    assert('  …because level 2 is given the Quantity change orders level 1 is not', leaks(own2, own1, L1, co).some(t => /Quantity/.test(t)), leaks(own2, own1, L1, co));
    const pay = await runOf(byName('Turf level 3'), READS.find(r => r.name === 'get_division_figures' && r.input.division === 'turf'));
    assert('Turf level 3\'s figures (pay in them) are met by level 3 and admin, never by level 1 or 2',
      metAll(share.meets, pay, byName('Turf admin')) && !metAll(share.meets, pay, L2) && !metAll(share.meets, pay, L1));
  });

  section('nn:, the share floor, and the gates');
  await part('rules', async () => {
    const odd = [];
    for (const R of LOGINS) for (const d of Object.keys(tools_.HUMAN)) {
      const nn = share.meets(`nn:${d}`, R, { owner: false });
      if (nn !== heldBy(R, d) || nn !== share.meets(`n:${d}`, R, { owner: false })) odd.push([R.name, d, nn]);
    }
    assert('nn:<division> is met by every reader who holds it and by no one else (Kiewit sales holds nothing)', odd.length === 0, odd);
    assert('  …while its owner always meets it', LOGINS.every(R => share.meets('nn:paving', R, { owner: true })));
    const missed = pinsMissed(share.meets);
    assert(`each of ${PINS.length} rules pinned by name is met by exactly the logins its tier names`, missed.length === 0, missed);
    const owner = byName('Turf sales');
    assert('the share floor is never applied to the owner (a Turf sales owner keeps their own roster and figures)',
      share.meets({ key: 'q:employees:turf:sales', detail: { fields: ['name'] } }, owner, { owner: true })
        && share.meets({ key: 'f:turf:sales', detail: { parts: ['jobs.identity', 'crew.names'] } }, owner, { owner: true }));
    const cp = await runOf(byName('central purchasing'), READS.find(r => r.name === 'query_data' && r.input.dataset === 'purchase_orders'
      && r.input.filters && r.input.filters[0].value === 'paving' && !r.input.columns));
    assert('central purchasing\'s read of Paving\'s orders is keyed q:purchase_orders:paving:…, and met by the same gate, never by Turf or Executive only',
      cp.keys.some(k => /^q:purchase_orders:paving:/.test(k.key)) && metAll(share.meets, cp, byName('company admin'))
        && !metAll(share.meets, cp, byName('Turf level 3')) && !metAll(share.meets, cp, byName('Executive only')), cp.keys);
    const ex = await runOf(byName('Executive only'), READS.find(r => r.name === 'query_data' && r.input.dataset === 'equipment_register' && !r.input.columns
      && r.input.filters && r.input.filters[0].value === 'unassigned'));
    assert('the Executive login\'s machines with no home division are keyed q:equipment_register:unassigned:full, met through the Executive division only',
      ex.keys.some(k => k.key === 'q:equipment_register:unassigned:full') && metAll(share.meets, ex, byName('Paving level 2 + Executive'))
        && !metAll(share.meets, ex, byName('Paving level 2')) && !metAll(share.meets, ex, byName('Turf admin')), ex.keys);
  });

  section('the intercompany list');
  await part('intercompany', async () => {
    // Its default columns, which each login is given only the open ones of.
    const read = READS.find(r => r.name === 'query_data' && r.input.dataset === 'intercompany_billing' && !Array.isArray(r.input.columns));
    const D3 = byName('Dust Control level 3'), T3 = byName('Trucking level 3'), I3 = byName('Intercompany level 3');
    const TD = byName('Trucking level 3 + Dust Control level 2');
    const keysOf = run => run.keys.map(k => k.key).filter(k => !isMarker(k)).sort();
    const dust = await runOf(D3, read), truck = await runOf(T3, read), ic = await runOf(I3, read);
    assert('each level 3\'s intercompany read records the read at level 3, and icvia:<division>:full for Trucking or Dust Control, tier:intercompany:full for Intercompany',
      JSON.stringify(keysOf(dust)) === '["icvia:dust:full","q:intercompany_billing:intercompany:full"]'
        && JSON.stringify(keysOf(truck)) === '["icvia:trucking:full","q:intercompany_billing:intercompany:full"]'
        && JSON.stringify(keysOf(ic)) === '["q:intercompany_billing:intercompany:full","tier:intercompany:full"]', [keysOf(dust), keysOf(truck), keysOf(ic)]);
    const metBy = run => LOGINS.filter(R => metAll(share.meets, run, R)).map(R => R.name);
    const I3S = ['Intercompany level 3', 'Intercompany level 3 + Trucking level 1', 'Intercompany + Trucking level 3'];
    assert('a Dust Control level 3\'s answer reaches Dust Control level 3 (beside any other level), Intercompany level 3 and the admins, and no one else',
      JSON.stringify(metBy(dust)) === JSON.stringify(['platform admin', 'company admin', 'Dust Control level 3', 'Intercompany level 3',
        'Intercompany level 2 + Dust Control level 3', 'Intercompany level 3 + Trucking level 1', 'Intercompany + Trucking level 3',
        'Dust Control level 3 + Turf level 3']), metBy(dust));
    const notMet = (run, R) => run.keys.filter(k => !isMarker(k.key) && !share.meets(k, R, { owner: false, live: null })).map(k => k.key);
    assert('  …a reader at level 2 in Dust Control is not cleared, even at level 3 through Trucking (the same reach): only icvia:dust:full stops them',
      !metAll(share.meets, dust, TD) && JSON.stringify(notMet(dust, TD)) === '["icvia:dust:full"]', notMet(dust, TD));
    assert('  …and would be given money their own run does not show them (Dust Control\'s charges)',
      leaks(dust, await runOf(TD, read), TD, read).some(t => /customer_total=2200|customer_total=3300/.test(t)), leaks(dust, await runOf(TD, read), TD, read));
    assert('  …while each Intercompany level 3 reader\'s own run shows them all of it',
      I3S.every(n => metAll(share.meets, dust, byName(n))) && (await Promise.all(I3S.map(async n => leaks(dust, await runOf(byName(n), read), byName(n), read)))).every(l => l.length === 0));
    assert('a Trucking level 3\'s answer reaches Trucking level 3 (beside any other level), Intercompany level 3 and the admins, not Dust Control level 3',
      JSON.stringify(metBy(truck)) === JSON.stringify(['platform admin', 'company admin', 'Trucking level 3', 'Intercompany level 3',
        'Trucking level 3 + Dust Control level 2', 'Intercompany level 1 + Trucking level 3', 'Intercompany level 3 + Trucking level 1',
        'Intercompany + Trucking level 3']), metBy(truck));
    // Intercompany level 3 is shown every entry's money, so it is cleared
    // for an answer read at Trucking level 3 (the owner's call, 2026-12-23);
    // Intercompany level 1 or 2 is not.
    assert('  …and Intercompany level 3, whose own run shows them all of it', metAll(share.meets, truck, I3) && leaks(truck, ic, I3, read).length === 0,
      [notMet(truck, I3), leaks(truck, ic, I3, read)]);
    assert('  …but not a reader at Intercompany level 2 and Dust Control level 3: only icvia:trucking:full stops them',
      JSON.stringify(notMet(truck, byName('Intercompany level 2 + Dust Control level 3'))) === '["icvia:trucking:full"]',
      notMet(truck, byName('Intercompany level 2 + Dust Control level 3')));
    // An owner at level 3 in both Trucking and Dust Control records both
    // keys: a reader needs level 3 in each, or Intercompany level 3. (Two
    // logins outside the grid, so the pins above stay as they are.)
    const TD3 = login('Trucking and Dust Control level 3', { trucking: 'level3', dust: 'level3' }, { role: 'level3' });
    const TD3R = login('Trucking and Dust Control level 3, a second login', { trucking: 'level3', dust: 'level3' }, { role: 'level3' });
    const both3 = await runOf(TD3, read);
    const readers = [TD3R, ...I3S.map(byName)];
    const bothOk = readers.map(R => [R.name, metAll(share.meets, both3, R)]);
    const bothLeaks = [];
    for (const R of readers) { const l = leaks(both3, await runOf(R, read), R, read); if (l.length) bothLeaks.push([R.name, l.slice(0, 3)]); }
    assert('a Trucking and Dust Control level 3\'s answer records icvia:dust:full and icvia:trucking:full, and reaches level 3 in both or Intercompany level 3, with nothing their own run does not show',
      JSON.stringify(keysOf(both3)) === '["icvia:dust:full","icvia:trucking:full","q:intercompany_billing:intercompany:full"]'
        && bothOk.every(([, met]) => met) && bothLeaks.length === 0, [keysOf(both3), bothOk.map(([n, m]) => `${n}: ${m}`), bothLeaks]);
    assert('  …and not Trucking level 3 or Dust Control level 3 alone, nor level 3 in one beside level 2 in the other',
      [T3, D3, TD, byName('Intercompany level 2 + Dust Control level 3'), byName('Intercompany level 1 + Trucking level 3')].every(R => !metAll(share.meets, both3, R)));
    // Intercompany's level 3 decides every row whatever the other two levels
    // are, so an owner who held it beside Trucking's records it alone: such
    // an answer reaches an Intercompany level 3 reader, who is shown the same.
    const both = await runOf(byName('Intercompany + Trucking level 3'), read);
    assert('an Intercompany and Trucking level 3\'s answer records tier:intercompany:full alone, and reaches every Intercompany level 3 and the admins',
      JSON.stringify(keysOf(both)) === '["q:intercompany_billing:intercompany:full","tier:intercompany:full"]'
        && JSON.stringify(metBy(both)) === JSON.stringify(['platform admin', 'company admin', 'Intercompany level 3', 'Intercompany level 3 + Trucking level 1',
          'Intercompany + Trucking level 3']),
      [keysOf(both), metBy(both)]);
    assert('  …and the Intercompany level 3 reader\'s own run shows them all of it', leaks(both, ic, I3, read).length === 0, leaks(both, ic, I3, read));
    const levels2 = await runOf(byName('Trucking level 2'), read);
    assert('a Trucking level 2\'s answer (no money) records no level and reaches every level 3 of the three',
      JSON.stringify(keysOf(levels2)) === '["q:intercompany_billing:intercompany:basic"]'
        && [D3, T3, I3, TD].every(R => metAll(share.meets, levels2, R)), keysOf(levels2));
  });

  section('the cut (sharing, PR 4): the pairs a reader is shown of a shared conversation');
  await part('cut', async () => {
    const P4 = typeof share.cutFor === 'function';
    assert('api/lib/mathis-share.js has cutFor (sharing, PR 4)', P4, Object.keys(share).join(', '));
    if (!P4) return;
    const VER = { ref: 'ver', key: `ver:${share.LEDGER_VERSION}`, detail: {} };
    // The share's company: every login here is in COMPANY (a reader of another company is below).
    const SH = { company_code: COMPANY };
    const asKeys = keys => keys.map(k => ({ ref: 'd0', key: k.key, detail: k.detail || {} }));
    // A conversation as phase 1 groups it: each pair one tracked turn.
    const convOf = pairs => {
      let id = 0;
      const out = [];
      pairs.forEach((p, i) => {
        out.push({ id: ++id, role: 'user', turnNo: i + 1, sourcesRecorded: true, keys: [VER, ...(p.q || [])] });
        out.push({ id: ++id, role: 'assistant', turnNo: i + 1, sourcesRecorded: true, keys: [VER, ...(p.a || [])] });
      });
      return out;
    };
    let viaMeets = 0, viaCut = 0;
    const leaksCut = [], disagree = [];
    for (const O of LOGINS) {
      for (const r of READS) {
        const run = await runOf(O, r);
        const conv = convOf([{ a: asKeys(run.keys) }]);
        for (const R of LOGINS) {
          if (R === O) continue;
          // Every key met (an answer that drew on nothing has none to meet).
          const m = run.keys.filter(k => !isMarker(k.key)).every(k => share.meets(k, R, { owner: false, live: null }));
          const c = share.cutFor(conv, R, null, SH).pairs === 1;
          if (m) viaMeets++;
          if (m !== c) disagree.push({ owner: O.name, reader: R.name, read: label(r), meets: m, cut: c });
          if (!c) continue;
          viaCut++;
          const bad = leaks(run, await runOf(R, r), R, r);
          if (bad.length) leaksCut.push({ owner: O.name, reader: R.name, read: label(r), bad: bad.slice(0, 4) });
        }
      }
    }
    assert(`for every owner × reader × read, cutFor shows the pair exactly when every key is met (${viaCut} shown)`,
      disagree.length === 0 && viaCut === viaMeets && viaCut > 5000, disagree.slice(0, 4));
    assert('…and no reader it shows a pair to is given anything their own run of that read does not show them', leaksCut.length === 0, leaksCut.slice(0, 4));

    const T1 = byName('Turf level 1'), PV = byName('Paving level 2'), CA = byName('company admin');
    const clean = { a: [] };
    const named = convOf([clean, { q: [{ ref: 'scan', key: 'n:paving', detail: {} }], a: [] }, clean]);
    const forT = share.cutFor(named, T1, null, SH), forA = share.cutFor(named, CA, null, SH);
    assert('a question naming Paving stops a Turf reader at pair 1 though its answer is clean, and nothing after it is shown',
      forT.pairs === 1 && forT.cut === true && forT.endId === 2 && JSON.stringify(forT.visibleIds) === '[1,2]' && forA.pairs === 3, [forT, forA]);
    const untracked = convOf([clean, clean, clean]);
    untracked[2].sourcesRecorded = false; untracked[3].sourcesRecorded = false;
    assert('an untracked pair 2 stops everyone else at pair 1, a company admin included', share.cutFor(untracked, CA, null, SH).pairs === 1);
    const lone = convOf([clean]).concat([{ id: 3, role: 'user', turnNo: 2, sourcesRecorded: true, keys: [VER] }]);
    assert('a question with no answer is not shown', JSON.stringify(share.cutFor(lone, CA, null, SH).visibleIds) === '[1,2]');
    const onlyOwner = convOf([clean, { a: [{ key: `only:${PV.userId}`, detail: {} }] }]);
    assert('an Executive roll-up or an action turn (only:<owner>) is never shown to anyone else',
      LOGINS.filter(R => R !== PV).every(R => share.cutFor(onlyOwner, R, null, SH).pairs === 1));
    const roster = convOf([clean, { a: [{ key: 'f:turf:sales', detail: { parts: ['jobs.identity', 'crew.names'] } }] }]);
    assert('a crew roster read at the sales level: Turf sales stops at pair 1, Turf level 1 reads both',
      share.cutFor(roster, byName('Turf sales'), null, SH).pairs === 1 && share.cutFor(roster, T1, null, SH).pairs === 2);
    // PM-F5: the company comes first. meets never asks which company a
    // conversation is in, so a reader of another company (here the company
    // admin's roles in an invented second company) meets every key; the cut
    // must refuse them before a single key is weighed.
    const far = Object.assign({}, CA, { name: 'company admin of another company', userId: CA.userId + 7000, companyCode: 'ZZOTHER' });
    let weighed = 0;
    const spied = () => convOf([clean, { a: [{ ref: 'd1', get key() { weighed++; return 'n:turf'; }, detail: {} }] }]);
    assert('(meets itself has no company check: the other company\'s admin meets n:turf)', share.meets('n:turf', far, { owner: false, live: null }));
    const farCut = share.cutFor(spied(), far, null, SH);
    assert('a reader of another company is shown no pair of a conversation every key of which they meet, and no key is weighed for them',
      farCut.pairs === 0 && farCut.cut === true && farCut.endId === null && weighed === 0, [farCut, weighed]);
    weighed = 0;
    const noShare = share.cutFor(spied(), CA, null);
    assert('…nor anyone, without the share whose company it is', noShare.pairs === 0 && weighed === 0, [noShare, weighed]);
    assert('…while the same company\'s admin is shown both pairs', share.cutFor(spied(), CA, null, SH).pairs === 2 && weighed > 0, weighed);
    const m = mutantModule('the question\'s keys in the cut',
      ['const keys = q.keys.concat(a.keys).filter(k => !isMarker(k.key));', 'const keys = a.keys.filter(k => !isMarker(k.key));']);
    assert('mutation: without the question\'s keys in the cut, the Paving question is shown to a Turf reader (caught)',
      !m.error && m.exports.cutFor(named, T1, null, SH).pairs === 3, m.error);

    // v: for anyone but the owner: the file still there and not in the
    // trash, from liveChecks' own statement.
    const asked = [];
    const fakeSql = (strings, ...values) => {
      asked.push({ text: strings.join('?'), values });
      const ids = values.find(Array.isArray) || [];
      return Promise.resolve(ids.filter(id => /there/.test(id)).map(id => ({ id })));
    };
    const files = convOf([{ a: [{ key: 'v:turf:file-there', detail: {} }, { key: 'v:turf:file-trashed', detail: {} }, { key: 'v:paving:file-there-p', detail: {} }] }]);
    const liveT = await share.liveChecks(fakeSql, T1, files, { owner: false });
    assert('liveChecks for anyone but the owner: one statement per division they may open job files in, for the files there and not in the trash',
      asked.length === 1 && /FROM project_documents/.test(asked[0].text) && /deleted_at IS NULL/.test(asked[0].text)
        && asked[0].values.includes('turf') && asked[0].values.includes(COMPANY) && liveT.files instanceof Set
        && liveT.files.has('turf:file-there') && !liveT.files.has('turf:file-trashed'), [asked.map(a => a.values), liveT.files && [...liveT.files]]);
    assert('v: is met by a reader holding the division only for a file still there, and never without the check',
      share.meets('v:turf:file-there', T1, { owner: false, live: liveT }) && !share.meets('v:turf:file-trashed', T1, { owner: false, live: liveT })
        && !share.meets('v:paving:file-there-p', T1, { owner: false, live: liveT }) && !share.meets('v:turf:file-there', T1, { owner: false, live: null }));
    assert('…so the cut shows that pair only while every file it used is there', share.cutFor(files, T1, liveT, SH).pairs === 0
      && share.cutFor(convOf([{ a: [{ key: 'v:turf:file-there', detail: {} }] }]), T1, liveT, SH).pairs === 1);
    asked.length = 0;
    const liveO = await share.liveChecks(fakeSql, T1, files, { owner: true });
    assert('the owner\'s own judgement is unchanged: no statement, v: met by holding the division', asked.length === 0 && !liveO.files
      && share.meets('v:turf:file-trashed', T1, { owner: true, live: liveO }));
    asked.length = 0;
    await share.liveChecks(fakeSql, PV, files, { owner: false });
    assert('a Paving reader: Paving\'s files are asked about, never Turf\'s', asked.length === 1 && asked[0].values.includes('paving') && !asked[0].values.includes('turf'),
      asked.map(a => a.values));
  });

  section('a renamed conversation, shared (part 2): its reader is shown the first question they may see, never the owner\'s title');
  await part('renamed', async () => {
    if (typeof share.cutFor !== 'function') { assert('api/lib/mathis-share.js has cutFor', false); return; }
    const VER = { ref: 'ver', key: `ver:${share.LEDGER_VERSION}`, detail: {} };
    const SH = { company_code: COMPANY };
    const OWNER = byName('company admin'), T1 = byName('Turf level 1');
    const RENAMED = 'Paving behind on two sample jobs';
    const WORDS = { 1: 'How is turf doing this season?', 2: 'Turf Management is on track.', 3: 'And the paving side?', 4: 'Paving is behind on two sample jobs.' };
    const conv = [
      { id: 1, role: 'user', turnNo: 1, sourcesRecorded: true, keys: [VER] },
      { id: 2, role: 'assistant', turnNo: 1, sourcesRecorded: true, keys: [VER, { ref: 'scan', key: 'n:turf', detail: {} }] },
      { id: 3, role: 'user', turnNo: 2, sourcesRecorded: true, keys: [VER] },
      { id: 4, role: 'assistant', turnNo: 2, sourcesRecorded: true, keys: [VER, { ref: 'scan', key: 'n:paving', detail: {} }] },
    ];
    const cut = share.cutFor(conv, T1, null, SH);
    assert('(a Turf level 1 reader clears the first pair only: the second answer names Paving)',
      cut.pairs === 1 && JSON.stringify(cut.visibleIds) === '[1,2]' && share.cutFor(conv, OWNER, null, SH).pairs === 2, cut);
    const TID = 8801;
    // The share layer's answers for this reader, from the real cut; each
    // carries the owner's stored title as a trap, as a row that held it would.
    const realView = share.readSharedThread, realList = share.sharedList;
    share.readSharedThread = async (sql, R, id) => (Number(R.userId) === T1.userId && Number(id) === TID ? {
      threadId: TID, owner: 'Sample Owner', sharedAt: '2026-12-01T10:00:00Z', pinned: false, title: RENAMED,
      messages: cut.visibleIds.map(m => ({ id: m, role: m % 2 ? 'user' : 'assistant', content: WORDS[m], createdAt: '2026-12-01T10:00:00Z' })),
      cut: cut.cut, endId: cut.visibleIds[cut.visibleIds.length - 1], truncated: false,
    } : null);
    share.sharedList = async (sql, R) => (Number(R.userId) === T1.userId ? {
      list: [{ id: TID, firstQuestion: WORDS[cut.visibleIds[0]], title: RENAMED, owner: 'Sample Owner', sharedAt: '2026-12-01T10:00:00Z', pinned: false, isNew: true }],
      unseen: 1,
    } : { list: [], unseen: 0 });
    // The endpoints' own statements: the login read again, and the owner's
    // list row with the title they gave it.
    const who = [OWNER, T1];
    neonOverride = () => {
      const sql = (strings, ...values) => {
        const text = typeof strings === 'string' ? strings : strings.join('?');
        if (/FROM\s+users u\s+JOIN\s+companies c/.test(text)) {
          const L = who.find(x => values.includes(x.userId));
          return Promise.resolve(L ? [{ division_roles: L.divisionRoles, divisions: null, role: L.role, is_platform_admin: !!L.isPlatformAdmin,
            company_code: COMPANY, allowed_divisions: null }] : []);
        }
        if (/WITH newest AS/.test(text) && values.includes(OWNER.userId)) {
          return Promise.resolve([{ id: String(TID), updated_at: '2026-12-01T10:00:00Z', division: 'all', title: RENAMED, updated_us: '1764583200000000',
            pinned: false, in_page: true, first_question: WORDS[1], questions: 2 }]);
        }
        return Promise.resolve([]);
      };
      sql.query = (text, values) => sql([String(text)], ...(values || []));
      sql.transaction = qs => Promise.all(qs);
      return sql;
    };
    const jwt = require('jsonwebtoken');
    const tokenOf = L => jwt.sign({ userId: L.userId, username: L.username, companyCode: COMPANY }, process.env.JWT_SECRET);
    const fakeRes = () => ({ statusCode: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; },
      status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } });
    const MODULE_PATH = root('api/ai/mathis-module.js');
    const call = async (handler, L, query) => {
      const res = fakeRes();
      const was = console.error;
      console.error = () => {};
      try { await handler({ method: 'GET', headers: { authorization: `Bearer ${tokenOf(L)}` }, query }, res); } finally { console.error = was; }
      return res;
    };
    try {
      const handler = require(MODULE_PATH);
      const view = await call(handler, T1, { shared: String(TID) });
      assert('the shared view: titled by the first question, the first pair only, and the owner\'s title nowhere in it',
        view.statusCode === 200 && view.body.thread.title === WORDS[1] && view.body.messages.length === 2
          && !JSON.stringify(view.body).includes(RENAMED) && !JSON.stringify(view.body).includes(WORDS[3]), view.body);
      for (const query of [{ windows: '1' }, {}]) {
        const l = await call(handler, T1, query);
        const row = ((l.body && l.body.sharedWithMe) || []).find(x => x.id === TID);
        assert(`"Shared with me" (${query.windows ? 'the current page' : 'an older page'}): the first question, never the owner's title`,
          l.statusCode === 200 && row && row.title === WORDS[1] && !JSON.stringify(l.body).includes(RENAMED), l.body);
      }
      const mine = await call(handler, OWNER, { windows: '1' });
      assert('(the trap is live: the owner\'s own list shows the title they gave it)',
        mine.statusCode === 200 && ((mine.body.threads || [])[0] || {}).title === RENAMED, mine.body);
      // Copies of the endpoint that name a shared chat by a stored title are caught.
      const mutantOf = (from, to) => {
        let src = fs.readFileSync(MODULE_PATH, 'utf8');
        if (src.split(from).length !== 2) return { error: `not found once: ${from}` };
        src = src.replace(from, to);
        const m = new Module(MODULE_PATH, module);
        m.filename = MODULE_PATH;
        m.paths = Module._nodeModulePaths(path.dirname(MODULE_PATH));
        m._compile(src, MODULE_PATH);
        return { exports: m.exports };
      };
      const mv = mutantOf("thread: { id: v.threadId, title: titleOf(", "thread: { id: v.threadId, title: v.title || titleOf(");
      const mvRes = mv.error ? null : await call(mv.exports, T1, { shared: String(TID) });
      assert('mutation: a shared view named by the stored title shows the owner\'s title (caught)',
        !mv.error && mvRes.body.thread.title === RENAMED, mv.error || mvRes.body);
      const ml = mutantOf("id: x.id, title: titleOf(x.firstQuestion)", "id: x.id, title: x.title || titleOf(x.firstQuestion)");
      const mlRes = ml.error ? null : await call(ml.exports, T1, { windows: '1' });
      assert('mutation: "Shared with me" named by the stored title shows it (caught)',
        !ml.error && ((mlRes.body.sharedWithMe || [])[0] || {}).title === RENAMED, ml.error || mlRes.body);
    } finally {
      share.readSharedThread = realView;
      share.sharedList = realList;
      neonOverride = null;
    }
  });

  section('written help: met only by a reader who has what it names');
  await part('help', async () => {
    const helpRun = async (L, d, topic, tab, keysFn) => {
      const c = Object.assign(ctxOf(L), { division: d, helpTab: tab || null });
      let out;
      try { out = await quiet(() => tools_.runTool(c, 'get_help', { topic })); } catch (e) { out = { error: String(e) }; }
      const raw = keysFn ? keysFn('get_help', { topic }, out, c) : (out && out.used);
      const keys = (Array.isArray(raw) ? raw : []).map(k => (typeof k === 'string' ? { key: k, detail: {} } : { key: k.key, detail: {} }));
      return { out, keys, text: out && out.help ? out.help.text : null, uses: (out && out.helpUses) || [] };
    };
    const T1 = byName('Turf level 1'), T2 = byName('Turf level 2'), T3 = byName('Turf level 3'), TA = byName('Turf admin');
    const has = (run, k) => run.keys.some(x => x.key === k);
    const po2 = await helpRun(T2, 'turf', 'purchase_orders', 'po');
    assert('Turf level 2\'s help on purchase orders names "+ Add Delivery", keyed n:turf, tab:turf:po and hn:turf:edit',
      /\+ Add Delivery/.test(po2.text || '') && ['n:turf', 'tab:turf:po', 'hn:turf:edit'].every(k => has(po2, k)), po2.keys);
    assert('  hidden from a Turf level 1 reader, shown to Turf level 3, the Turf admin and the company admin',
      !metAll(share.meets, po2, T1) && metAll(share.meets, po2, T3) && metAll(share.meets, po2, TA) && metAll(share.meets, po2, byName('company admin')));
    assert('  and hidden from Turf sales, Paving level 2 and central purchasing (whose orders gate is not the page\'s level)',
      ['Turf sales', 'Paving level 2', 'central purchasing'].every(n => !metAll(share.meets, po2, byName(n))));
    const own1 = await helpRun(T1, 'turf', 'purchase_orders', 'po');
    assert('  …because Turf level 1\'s own help names no such button, and says the level it takes',
      !/\+ Add Delivery|\+ New PO/.test(own1.text || '') && /level 2 or above in Turf/.test(own1.text || ''), own1.text);
    const tab2 = await helpRun(T2, 'turf', 'this_tab', 'po');
    assert('the same help asked as "this tab" on Purchase Orders is keyed the same way', /\+ Add Delivery/.test(tab2.text || '')
      && has(tab2, 'hn:turf:edit') && !metAll(share.meets, tab2, T1) && metAll(share.meets, tab2, T3));
    const lists3 = await helpRun(T3, 'turf', 'lists_and_rates', 'supplier');
    assert('Turf level 3\'s help on lists names "Manage Lists", keyed hn:turf:cost', /Manage Lists/.test(lists3.text || '') && has(lists3, 'hn:turf:cost'), lists3.keys);
    assert('  hidden from Turf level 2 and level 1, shown to the Turf admin', !metAll(share.meets, lists3, T2) && !metAll(share.meets, lists3, T1)
      && metAll(share.meets, lists3, TA));
    const docs2 = await helpRun(T2, 'turf', 'documents', 'docs');
    // "Move to trash" is the uploader's; an administrator gets Delete, which
    // does more. A reader with more access is never cut off at an answer:
    // the share key is the edit need, which every administrator meets.
    assert('Turf level 2\'s documents help names the uploader\'s "Move to trash", keyed hn:turf:edit (never a need an administrator fails)',
      /Move to trash/.test(docs2.text || '') && has(docs2, 'hn:turf:edit') && !docs2.keys.some(k => /own_trash/.test(k.key)), docs2.keys);
    assert('  shown to Turf level 3, the Turf admin, the company admin and the platform admin; hidden from Turf level 1 and Turf sales',
      ['Turf level 3', 'Turf admin', 'company admin', 'platform admin'].every(n => metAll(share.meets, docs2, byName(n)))
        && ['Turf level 1', 'Turf sales'].every(n => !metAll(share.meets, docs2, byName(n))));
    const bad = [];
    for (const R of LOGINS) {
      for (const k of ['hn:turf:bogus', 'hn:turf', 'hn:nowhere:edit', 'hn:turf:edit:extra', 'hn::edit']) {
        if (share.meets(k, R, { owner: false }) || share.meets(k, R, { owner: true })) bad.push(`${R.name} ${k}`);
      }
    }
    assert('an unknown need (hn:turf:bogus) or a malformed hn: key is met by no one, owner or not, the platform admin included', bad.length === 0, bad);
    assert('  while a known one is judged the same for the owner (no exemption): Turf level 1 owning hn:turf:edit does not meet it',
      !share.meets('hn:turf:edit', T1, { owner: true }) && share.meets('hn:turf:edit', T2, { owner: true }));

    // Every login × page it holds (the job pages and, since 6.3, every other
    // panel page) × tab (and none) × topic it is offered: a reader who meets
    // the answer's keys holds the division and has every control the answer
    // named (its tab and its need; on a page other than a job page the tab
    // is the need it is drawn for, help tabOpen).
    // A control a reader lacks only because they have a bigger one: the
    // uploader's "Move to trash" is an administrator's Delete.
    const COVERED_BY = { 'docs.trash': 'delete' };
    const runs = [];
    for (const O of LOGINS) {
      for (const d of help_.HELP_DIVISIONS) {
        if (!heldBy(O, d)) continue;
        for (const tab of [null].concat(help_.PAGE_TABS[d])) {
          for (const topic of help_.topicsFor(O, d, { tab })) runs.push({ O, d, tab, topic });
        }
      }
    }
    const sweepHelp = async (meetsFn, keysFn) => {
      const out = { runs: 0, met: 0, unmet: 0, leaks: [], noHelp: 0 };
      for (const x of runs) {
        const run = await helpRun(x.O, x.d, x.topic, x.tab, keysFn);
        if (!run.text) { out.noHelp++; continue; }
        out.runs++;
        for (const R of LOGINS) {
          if (R === x.O) continue;
          if (!metAll(meetsFn, run, R)) { out.unmet++; continue; }
          out.met++;
          const lacks = [];
          if (!heldBy(R, x.d)) lacks.push(`does not hold ${x.d}`);
          for (const k of run.uses) {
            const c = help_.CONTROLS[k];
            const need = help_.needOf(k, x.d);
            const has = help_.needMet(R, x.d, need) || Boolean(COVERED_BY[k] && help_.needMet(R, x.d, COVERED_BY[k]));
            const tabHas = !c.tab || (help_.JOB_DIVISIONS.includes(x.d) ? help_.needMet(R, x.d, `tab:${c.tab}`) : help_.tabOpen(R, x.d, c.tab));
            if (!has || !tabHas) lacks.push(`${k} (${need})`);
          }
          if (lacks.length) out.leaks.push(`${x.O.name} → ${R.name}: ${x.d} ${x.topic}${x.tab ? ' on ' + x.tab : ''}: ${lacks.slice(0, 3).join(', ')}`);
        }
      }
      return out;
    };
    const real = await sweepHelp(share.meets);
    assert(`every one of ${runs.length} help answers (logins × pages × tabs × topics) was written`, real.noHelp === 0 && real.runs === runs.length, real.noHelp);
    assert(`no reader who meets a help answer's keys lacks a control it named, or its division (${real.met} met, ${real.unmet} not)`,
      real.leaks.length === 0, real.leaks.slice(0, 6));
    assert('  and the sweep is not trivial: many met, and more not', real.met > 1000 && real.unmet > real.met, [real.met, real.unmet]);
    const noNeed = mutant('the hn: need check', ["try { return helpOf().needMet(R, p[1], p.slice(2).join(':')) === true; } catch { return false; }", 'return true;']);
    if (noNeed.error) assert('the copy without the hn: need check was made', false, noNeed.error);
    else {
      const r = await sweepHelp(noNeed.meets);
      assert(`without the hn: need check: caught (${r.leaks.length} leak(s), e.g. ${r.leaks[0] || 'none'})`, r.leaks.length > 0);
    }
    const noUses = mutantModule('help keys without the controls named',
      ['return [{ key: `n:${d}` }].concat(helpOf().keysForUses(d, named).map(key => ({ key })));', 'return [{ key: `n:${d}` }];']);
    if (noUses.error) assert('the copy without the controls\' keys was made', false, noUses.error);
    else {
      const r = await sweepHelp(share.meets, noUses.exports.keysFor);
      assert(`help keys without the controls named: caught (${r.leaks.length} leak(s), e.g. ${r.leaks[0] || 'none'})`, r.leaks.length > 0);
    }
  });

  section('mutation: each rule taken out is caught');
  await part('mutation', async () => {
    for (const m of MUTANTS()) {
      if (m.error) { assert(`${m.name}: the copy was made`, false, m.error); continue; }
      const r = await sweep(m.meets);
      const pins = pinsMissed(m.meets);
      const how = [r.leaks.length ? `${r.leaks.length} leak(s), e.g. ${r.leaks[0].owner} → ${r.leaks[0].reader}: ${r.leaks[0].read} gives ${r.leaks[0].bad[0]}` : null,
        pins.length ? `${pins.length} pinned rule(s) broken, e.g. ${pins[0].why}` : null].filter(Boolean).join('; ');
      assert(`without ${m.name}: caught (${how || 'not caught'})`, r.leaks.length > 0 || pins.length > 0, how);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
