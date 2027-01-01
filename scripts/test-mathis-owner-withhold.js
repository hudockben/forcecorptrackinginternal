#!/usr/bin/env node
'use strict';
/**
 * Owner withholding (sharing, PR 3): an answer that drew on something its
 * owner has since lost is held back from them, in the conversation they
 * reopen (GET /api/ai/mathis-module?id=N) and in the history replayed to
 * the model on their next question (api/ai/mathis.js). Their questions stay.
 * api/lib/mathis-share.js meets, judgeThread, liveChecks, ownerVerdict.
 *
 * Run: node scripts/test-mathis-owner-withhold.js
 *
 * What it holds them to:
 *   1. A demoted owner sees "This answer used information you can no longer
 *      open." (withheld: true) in place of the answer, keeps the question,
 *      and the model is given "(An earlier answer here used data you can no
 *      longer open.)" in its place; a later answer that was not given the
 *      lost one stays.
 *   2. An owner whose access has not changed sees exactly what they saw
 *      before (the conversation and the replayed request byte for byte),
 *      including a Turf-only owner who asked about Paving, a login without
 *      the library, another person's document id, a central purchaser, an
 *      Executive-only login's company-wide machines, and 200 job files read
 *      with no per-file query.
 *   3. Inheritance is followed through any number of answers, with no cap
 *      on keys; untracked answers after tracking began follow the answers
 *      before them; a ledger version not trusted reads as untracked; the
 *      markers are never judged.
 *   4. Deleted sources do not count; renames go through ALIASES; a gone
 *      company-wide records area with no alias, and an unknown key, do. An
 *      intercompany answer is held back once its owner loses a level 3 that
 *      decided which entries' money it showed, and only then:
 *      Intercompany's level 3 alone when they held it
 *      (tier:intercompany:full), so losing Trucking or Dust Control beside
 *      it holds nothing back; else Trucking's or Dust Control's
 *      (icvia:<division>:full), which an Intercompany level 3 held now
 *      also keeps (by a role in that division or Intercompany, never by
 *      the account's own role); its keys are all of kinds meets() judges.
 *      Old rows with tier:trucking:full or tier:dust:full keep their
 *      stricter meaning.
 *      The intercompany and dust figures, on
 *      their own and in the executive roll-up, are held back once their
 *      owner falls below the level they were read at; the other figures not
 *      yet audited, the same at every level, are not.
 *   5. A check that cannot be made never reads as lost access: 503 on the
 *      conversation, "could not be checked" in the replay, the same
 *      conversation kept; so does an answer the keys read did not see (the
 *      conversation removed between the two reads). An answer stored
 *      without its keys (a preview, the fallback write) is held back once
 *      the owner's access mark has changed.
 *   6. Every records area, field and digest part name is in the snapshot
 *      below; one that disappears without an ALIASES entry fails here.
 *
 * No database, no network, no model: SQL is a stub holding one conversation
 * (messages and their key rows) and a small library; the model is scripted.
 * Every fixture is invented (Sample Job 1, Sample Crew 1, owner id 7).
 */

const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test/test';
process.env.JWT_SECRET   = process.env.JWT_SECRET   || 'test-secret-for-owner-withhold';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
delete process.env.VERCEL_ENV;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined && detail !== '' ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : ''}`); }
}
const section = t => console.log(`\n══════════ ${t} ══════════`);
const REAL_ERROR = console.error;
async function part(name, fn) {
  try { await fn(); } catch (e) { assert(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e)); }
}

const COMPANY = 'ZZTEST';
const OWNER = 7;
const THREAD = 77;
const WITHHELD = 'This answer used information you can no longer open.';
const REPLAY_WITHHELD = '(An earlier answer here used data you can no longer open.)';
const REPLAY_UNCHECKED = '(An earlier answer here could not be checked just now.)';

// ── The stubbed database: one conversation and a small library ───────────

const W = {
  roles: { turf: 'level3' }, role: 'level3', platform: false,
  messages: [],            // { id, role, content, created_at, turn_no, sources_recorded, keys: [{ ref, key, detail }] }
  docs: new Map(),         // library documents, by id
  folders: new Map(),      // library folders, by id
  fail: null,              // a pattern: that statement throws
  hide: null,              // ids the keys read does not see ('all': none at all)
  statements: [],
  writes: [],
};
function keyRows() {
  const out = [];
  for (const m of W.messages.slice().sort((a, b) => a.id - b.id)) {
    if (W.hide === 'all' || (W.hide && W.hide.has(m.id))) continue;
    const base = { id: String(m.id), role: m.role, turn_no: m.turn_no, sources_recorded: m.sources_recorded,
      access_mark: m.access_mark == null ? null : m.access_mark };
    if (!m.keys.length) { out.push(Object.assign({}, base, { ref: null, source_key: null, fields: null, parts: null })); continue; }
    for (const k of m.keys) {
      const d = k.detail || {};
      out.push(Object.assign({}, base, { ref: k.ref, source_key: k.key,
        fields: d.fields === undefined ? null : d.fields, parts: d.parts === undefined ? null : d.parts }));
    }
  }
  return out;
}
function chainOf(folderId) {
  if (folderId == null) return null;
  const out = [];
  let cur = folderId;
  const seen = new Set();
  while (cur != null && W.folders.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    const f = W.folders.get(cur);
    out.push([f.id, f.parent_id, f.owner_id, f.visibility, f.division, f.min_level]);
    cur = f.parent_id;
  }
  return JSON.stringify(out);
}
function answer(text, values) {
  W.statements.push({ text, values });
  if (W.fail && W.fail.test(text)) throw new Error('connection lost');
  if (/FROM\s+users u\s+JOIN\s+companies c/.test(text)) {
    return [{ division_roles: W.roles, divisions: null, role: W.role, is_platform_admin: W.platform, company_code: COMPANY, allowed_divisions: null }];
  }
  // GET ?id: the owner check, the window of words.
  if (/SELECT id, division, created_at, updated_at FROM mathis_threads/.test(text)) {
    return Number(values[0]) === THREAD && values.includes(COMPANY) && values.includes(OWNER)
      ? [{ id: String(THREAD), division: 'all', created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-02T10:00:00Z' }] : [];
  }
  if (/SELECT (m\.id, )?m\.role, m\.content, m\.created_at/.test(text)) {
    const limit = values[values.length - 1];
    return W.messages.slice().sort((a, b) => b.id - a.id).slice(0, limit)
      .map(m => ({ id: String(m.id), role: m.role, content: m.content, created_at: m.created_at, turn_no: m.turn_no }));
  }
  // The keys of the whole conversation (mathis-share.js ownerVerdict).
  if (/^\s*SELECT\b/.test(text) && /mathis_turn_sources/.test(text)) {
    if (/\bcontent\b/.test(text)) throw new Error('the keys read must never read content');
    return keyRows();
  }
  // The library's live checks.
  if (/FROM mathis_library_folders f\s+WHERE f\.company_code/.test(text)) {
    return [...W.folders.values()].map(f => ({ id: String(f.id), parent_id: f.parent_id == null ? null : String(f.parent_id),
      owner_id: f.owner_id, visibility: f.visibility, division: f.division, min_level: f.min_level }));
  }
  if (/SELECT 'doc' AS kind/.test(text)) {
    if (!values.includes(COMPANY)) throw new Error('which ids are gone is read in the caller\'s company only');
    const arrays = values.filter(v => Array.isArray(v));
    const docs = arrays[0] || [], folders = arrays[1] || [];
    return docs.filter(id => W.docs.has(Number(id))).map(id => ({ kind: 'doc', id: String(id) }))
      .concat(folders.filter(id => W.folders.has(Number(id))).map(id => ({ kind: 'folder', id: String(id) })));
  }
  if (/FROM mathis_library_docs d\s+WHERE d\.id = ANY/.test(text)) {
    const ids = values.find(v => Array.isArray(v)) || [];
    return ids.filter(id => W.docs.has(Number(id))).map(id => {
      const d = W.docs.get(Number(id));
      return Object.assign({ company_code: COMPANY, status: 'ready', owner_name: 'Sample Owner', title: `Sample Document ${d.id}` }, d,
        { id: String(d.id), folder_chain: chainOf(d.folder_id) });
    });
  }
  // The question endpoint (api/ai/mathis.js).
  if (/INSERT INTO mathis_usage/.test(text)) return [{ turns: 1 }];
  if (/SELECT id FROM mathis_threads/.test(text)) return Number(values[0]) === THREAD ? [{ id: values[0] }] : [];
  if (/INSERT INTO mathis_threads/.test(text)) return [{ id: '501' }];
  if (/SELECT (id, )?role, content FROM mathis_messages/.test(text)) {
    const limit = values[values.length - 1];
    return W.messages.slice().sort((a, b) => b.id - a.id).slice(0, limit)
      .map(m => ({ id: String(m.id), role: m.role, content: m.content }));
  }
  if (/WITH t AS/.test(text) && /mathis_messages/.test(text)) {
    W.writes.push({ text, values });
    return [{ question_id: '9001', answer_id: '9002' }];
  }
  return [];
}
function stubSql() {
  const fn = (strings, ...values) => {
    const text = typeof strings === 'string' ? strings : strings.join('?');
    try { return Promise.resolve(answer(text, typeof strings === 'string' ? (values[0] || []) : values)); }
    catch (e) { return Promise.reject(e); }
  };
  fn.query = (text, values) => fn(String(text), values || []);
  fn.transaction = qs => Promise.all(qs);
  return fn;
}
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = { id: neonPath, filename: neonPath, loaded: true, exports: { neon: () => stubSql() } };

// ── The stubbed model ─────────────────────────────────────────────────────
const modelCalls = [];
function* modelEvents(text) {
  yield { type: 'message_start', message: {} };
  yield { type: 'content_block_start', index: 0, content_block: { type: 'text' } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
  yield { type: 'content_block_stop', index: 0 };
  yield { type: 'message_delta', delta: { stop_reason: 'end_turn' } };
  yield { type: 'message_stop' };
}
function FakeAnthropic() {
  this.messages = {
    create: body => {
      modelCalls.push(JSON.parse(JSON.stringify(body)));
      const gen = modelEvents('Sample answer.');
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
const sdkPath = require.resolve('@anthropic-ai/sdk');
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const jwt = require('jsonwebtoken');
const share = require(root('api/lib/mathis-share.js'));
const data = require(root('api/lib/mathis-data'));
const tools_ = require(root('api/lib/mathis-tools.js'));
const moduleApi = require(root('api/ai/mathis-module.js'));
const askApi = require(root('api/ai/mathis.js'));
const P3 = typeof share.meets === 'function' && typeof share.judgeThread === 'function';

askApi.clock.now = () => Date.UTC(2026, 11, 10, 15, 0, 0);
tools_.outsideCode = () => '0123456789abcdef';

const token = () => jwt.sign({ userId: OWNER, username: 'owner-q7x', name: 'Sample Owner', companyCode: COMPANY, role: W.role,
  divisionRoles: W.roles }, process.env.JWT_SECRET);
function resStub() {
  const chunks = [];
  return { statusCode: 200, body: null, headers: {}, chunks,
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; }, flushHeaders() {},
    writeHead(c) { this.statusCode = c; return this; }, write(s) { chunks.push(String(s)); return true; } };
}
/** GET ?id=THREAD as the owner, with the roles in W. */
async function open() {
  W.statements = [];
  const res = resStub();
  console.error = () => {};
  try { await moduleApi({ method: 'GET', query: { id: String(THREAD) }, headers: { authorization: `Bearer ${token()}` } }, res); }
  finally { console.error = REAL_ERROR; }
  return res;
}
/** A new question in the conversation: the request the model got, the write, the done frame. */
async function ask(message = 'And now?') {
  W.statements = [];
  W.writes = [];
  modelCalls.length = 0;
  const res = resStub();
  const logged = [];
  console.error = (...a) => { logged.push(a.map(String).join(' ')); };
  try {
    await askApi({ method: 'POST', query: {}, headers: { authorization: `Bearer ${token()}`, 'x-fct-page-rev': '99' },
      body: { message, division: 'all', threadId: THREAD, stream: true, renders: ['query', 'library', 'browse'] } }, res);
  } finally { console.error = REAL_ERROR; }
  const sse = res.chunks.join('');
  const done = /event: done\ndata: (.*)\n/.exec(sse);
  let doneData = null;
  try { doneData = done ? JSON.parse(done[1]) : null; } catch { doneData = null; }
  const write = W.writes[0] || null;
  let records = null;
  if (write) {
    const at = write.text.indexOf('::jsonb) AS r(');
    const idx = write.text.slice(0, at).split('?').length - 2;
    try { records = JSON.parse(write.values[idx]); } catch { records = null; }
  }
  return { res, call: modelCalls[0] || null, sse, done: doneData, write, records, logged };
}
const history = r => (r.call ? r.call.messages.slice(0, -1) : null);

// ── Building conversations ────────────────────────────────────────────────

/**
 * Turns, oldest first: { q, a, keys (the answer's), qkeys (the question's),
 * tracked (default true), ver (default 1), inh: [answer ids] }. Question k
 * gets id base+2k-1 and its answer base+2k.
 */
function conversation(turns, base = 0) {
  W.messages = [];
  turns.forEach((t, i) => {
    const qid = base + 2 * i + 1, aid = base + 2 * i + 2;
    const tracked = t.tracked !== false;
    const ver = tracked ? [{ ref: 'ver', key: `ver:${t.ver || 1}` }] : [];
    const at = `2026-12-0${1 + (i % 9)}T10:00:${String(i % 60).padStart(2, '0')}Z`;
    W.messages.push({ id: qid, role: 'user', content: t.q || `Sample question ${i + 1}`, created_at: at,
      turn_no: tracked ? i + 1 : null, sources_recorded: tracked && t.recorded !== false, keys: tracked ? ver.concat(t.qkeys || []) : [] });
    W.messages.push({ id: aid, role: 'assistant', content: t.a || `Sample answer ${i + 1}.`, created_at: at,
      turn_no: tracked ? i + 1 : null, sources_recorded: tracked && t.recorded !== false,
      keys: tracked ? ver.concat(t.keys || [], (t.inh || []).map(id => ({ ref: 'inh', key: `inhref:${id}` }))) : [] });
  });
}
/** The same conversation as P2 judged it: nothing read back (every message untracked). */
function untrackedCopy() {
  return W.messages.map(m => Object.assign({}, m, { sources_recorded: false }));
}
const byId = res => new Map(((res.body && res.body.messages) || []).map((m, i) => [i, m]));
const contentOf = (res, i) => { const m = byId(res).get(i); return m ? m.content : undefined; };

// Keys as the real tools write them (an empty database: the keys of a read
// do not depend on its rows).
async function keysOf(roles, role, name, input) {
  const authz = { userId: OWNER, username: 'owner-q7x', companyCode: COMPANY, role, divisionRoles: roles, allowedDivisions: [], isPlatformAdmin: false };
  const empty = () => Promise.resolve([]);
  const sql = (...a) => empty(a); sql.query = empty; sql.transaction = q => Promise.all(q);
  const out = await tools_.runTool({ sql, companyCode: COMPANY, authz, division: null, previews: true, browses: true }, name, input);
  return (out.used || []).map(k => ({ ref: 'd1', key: k.key, detail: k.detail ? { fields: k.detail.fields, parts: k.detail.parts } : {} }));
}
const as = (roles, role = 'level1') => { W.roles = roles; W.role = role; };
const authzAs = (roles, role) => ({ userId: OWNER, username: 'owner-q7x', companyCode: COMPANY, role, divisionRoles: roles,
  allowedDivisions: [], isPlatformAdmin: false });
// Keys a tool gives without running it (its result's shape is enough).
const keysFrom = list => (list || []).map(k => ({ ref: 'd1', key: k.key, detail: k.detail ? { fields: k.detail.fields, parts: k.detail.parts } : {} }));
const SAMPLE_CARD = { kind: 'po.create', division: 'paving' };

// ── The registry snapshot (sharing default 25) ────────────────────────────
// Every records area (dataset) with its fields, and every digest part, as
// they were when owner withholding was built. A name that disappears from
// the app without an ALIASES entry in api/lib/mathis-share.js fails here: a
// rename must never hold back an owner's answers. New names need no entry.
const SNAPSHOT = {
  datasets: {
    jobs: ['division', 'job', 'job_number', 'field_type', 'status', 'complete', 'client', 'gc', 'pm', 'superintendent',
      'estimator', 'location', 'contract_type', 'prevailing_wage', 'start_date', 'end_date', 'contract', 'bid_budget',
      'cost_to_date', 'projected_final_cost', 'variance', 'projected_overrun', 'projected_profit', 'projected_margin_pct',
      'gp_earned_to_date', 'percent_complete', 'original_contract', 'revised_contract', 'contract_value', 'invoiced_to_date',
      'invoice_count', 'retention_pct', 'left_to_bill', 'over_contract', 'net_profit', 'bonus_amount', 'man_hours', 'ot_hours',
      'home_year', 'field_area', 'field_area_unit', 'contract_days', 'address', 'client_contact', 'site', 'scope', 'notes',
      'hidden_from_rollup', 'hidden_from_scheduler', 'pinned'],
    job_invoices: ['division', 'job', 'job_number', 'date', 'invoice_number', 'amount', 'note', 'combined', 'carried_over'],
    contract_years: ['division', 'job', 'job_number', 'year', 'contract', 'share_pct', 'takes_rest', 'bid'],
    bid_lines: ['division', 'job', 'job_number', 'cost_code', 'sub_code', 'description', 'unit', 'original_quantity',
      'change_order_quantity', 'quantity', 'unit_cost', 'budget', 'planned_rate', 'status', 'complete', 'start_date',
      'target_date'],
    change_orders: ['division', 'job', 'job_number', 'kind', 'number', 'co_no', 'seq', 'date', 'description', 'cost_code',
      'sub_code', 'line_description', 'unit', 'qty_change', 'amount', 'line_unit_cost', 'bid_cost_change'],
    daily_entries: ['date', 'division', 'job', 'job_number', 'cost_code', 'sub_code', 'field_type', 'quantity', 'labor_hours',
      'site_hours', 'crew_size', 'equipment', 'equip_hours', 'material', 'supplier', 'po_number', 'units_purchased', 'employee',
      'job_class', 'rate', 'labor_cost', 'equip_cost', 'material_cost', 'total_cost'],
    archived_jobs: ['division', 'job', 'job_number', 'status', 'client', 'archived_on', 'archived_by', 'entries', 'cost'],
    infill_entries: ['division', 'inv_number', 'date', 'job', 'job_number', 'on_job', 'rubber_type', 'bags', 'poundage',
      'material', 'supplier', 'po_number', 'units', 'unit_cost', 'employee', 'job_class', 'rate', 'hours', 'equipment',
      'equip_hours', 'equip_unit_cost'],
    schedule_tasks: ['division', 'job', 'job_number', 'job_status', 'section', 'row_type', 'task', 'cost_code', 'sub_code',
      'deliverable', 'status', 'priority', 'complete', 'start_date', 'end_date', 'duration_days', 'percent_complete', 'timing',
      'off_field', 'depends_on', 'weight_days', 'weighted_pct'],
    scheduler_assignments: ['date', 'resource', 'resource_type', 'operator', 'division', 'home_division', 'job', 'cost_code',
      'half_day', 'source', 'double_booked'],
    scheduler_time_off: ['date', 'person', 'status', 'type', 'hours', 'partial', 'away_all_day'],
    crm_opportunities: ['division', 'name', 'company', 'lead_contact', 'stage', 'status', 'open', 'value', 'win_pct',
      'weighted_value', 'close_date', 'created_date', 'priority', 'source', 'loss_reason', 'tag', 'turf_product', 'description'],
    crm_companies: ['division', 'company', 'contact_type', 'is_school', 'tag', 'lead_contact', 'work_phone', 'email_domain',
      'work_website', 'city', 'county', 'state', 'zip', 'sector', 'athletics_level', 'enrollment', 'territory', 'miles_to_line',
      'field_type', 'field_size', 'turf_product', 'personal_interest', 'notes', 'field_count', 'oldest_field_year'],
    crm_people: ['division', 'name', 'company', 'title', 'contact_type', 'tag', 'lead_contact', 'work_email', 'work_phone',
      'work_website', 'city', 'state', 'zip', 'turf_product', 'personal_interest', 'description'],
    crm_fields: ['division', 'company', 'field_name', 'field_type', 'field_size', 'installed_year', 'age_years', 'age_bucket',
      'turf_product', 'notes'],
    purchase_orders: ['date', 'division', 'po_number', 'title', 'supplier', 'status', 'job', 'job_number', 'job_id', 'cost_code',
      'sub_code', 'raised_by', 'created_by', 'status_changed_by', 'status_changed_on', 'split', 'deliveries', 'last_delivery',
      'running_qty', 'running_amount', 'running_tax', 'running_total'],
    po_deliveries: ['date', 'division', 'po_number', 'title', 'supplier', 'order_status', 'job', 'job_number', 'job_id',
      'cost_code', 'sub_code', 'invoice_number', 'employee', 'quantity', 'unit_cost', 'amount', 'tax', 'total'],
    job_trucks: ['date', 'division', 'tr_number', 'job', 'job_number', 'job_id', 'cost_code', 'sub_code', 'driver', 'truck',
      'material', 'loads', 'hours', 'status', 'status_changed_by', 'status_changed_on', 'notes', 'rate', 'total'],
    truck_hauls: ['date', 'task_number', 'driver', 'unit', 'start', 'end', 'hours', 'haul_fee', 'revenue', 'customer',
      'description', 'haul_division', 'invoice_number', 'invoiced_date', 'invoice_sent_date', 'date_paid', 'invoice_status',
      'invoice_state', 'from_payroll'],
    driver_reports: ['date', 'driver', 'tons', 'loads', 'start', 'end', 'tickets', 'submitted'],
    fuel: ['date', 'employee', 'truck_number', 'gallons', 'odometer', 'fuel_card', 'fuel_type', 'fueling_site', 'city', 'state',
      'tank_number', 'status', 'balance_status', 'approved_by', 'imported', 'vehicle_make', 'vehicle_year', 'ifta',
      'vehicle_active'],
    timesheets: ['date', 'entry_type', 'status', 'division', 'job', 'start_time', 'end_time', 'work_hours', 'travel_hours',
      'total_hours', 'truck_hours', 'haul_type', 'truck_unit', 'lunch_break', 'operated_equipment', 'time_off_type',
      'leave_hours', 'employee', 'supervisor', 'approved_by'],
    quarry_sales: ['date', 'division', 'location', 'customer', 'product', 'tons', 'price_per_ton', 'amount', 'payment', 'employee'],
    quarry_production: ['date', 'division', 'kind', 'location', 'product', 'equipment', 'task', 'hours', 'hours_crushing',
      'loads', 'tons_per_load', 'tons_crushed', 'fuel_gallons', 'fuel_price', 'fuel_cost', 'comments', 'employee', 'rate',
      'labor_cost', 'total_cost'],
    dust_billing: ['date', 'division', 'book', 'customer', 'location', 'state', 'company_man', 'unit', 'vehicle_1',
      'vehicle_1_rate', 'vehicle_2', 'vehicle_2_rate', 'field_hours', 'vehicle_total', 'ub_gallons', 'ub_rate', 'ub_total',
      'material', 'quantity', 'measure', 'price_per_unit', 'material_total', 'trucking_hours', 'trucking_rate', 'trucking_total',
      'activity', 'ees_name', 'job_number', 'billable', 'worked_hours', 'hourly_rate', 'invoice_total', 'unpriced',
      'invoice_number', 'invoice_sent', 'payment_received', 'invoice_status', 'cm_approval', 'driver'],
    intercompany_billing: ['date', 'division', 'from_division', 'source', 'company', 'customer', 'location', 'description',
      'task_number', 'unit', 'job_number', 'billing', 'hours', 'ub_gallons', 'haul_fee', 'customer_total', 'ic_amount',
      'ic_status', 'invoice_sent', 'payment_received', 'aged', 'sent_date', 'driver'],
    safety_documents: ['week_of', 'division', 'title', 'description', 'posted_by', 'posted_date', 'archived',
      'excluded_from_rate', 'signatures', 'roster_signed', 'expected_signers', 'outstanding', 'percent_signed'],
    safety_signatures: ['signed_date', 'signed_time', 'division', 'signer', 'document', 'week_of', 'document_archived',
      'drew_signature'],
    safety_hours: ['date', 'division', 'employee', 'activity', 'hours', 'travel_hours', 'status', 'supervisor'],
    equipment_register: ['division', 'machine', 'vin', 'make', 'model', 'type', 'model_year', 'status', 'ownership', 'in_fleet',
      'moves_between_divisions', 'in_service_date', 'odometer_miles', 'odometer_as_of', 'internal_rate', 'annual_payment',
      'annual_depreciation', 'annual_insurance', 'annual_registration', 'annual_other', 'annual_ownership_cost',
      'break_even_hours_year'],
    equipment_utilization: ['year', 'through', 'division', 'machine', 'on_register', 'type', 'make', 'model', 'status',
      'ownership', 'in_fleet', 'use_state', 'hours', 'days_used', 'jobs', 'last_used', 'available_hours', 'utilization_pct',
      'charged', 'internal_rate', 'annual_ownership_cost', 'ownership_cost_to_date', 'break_even_hours_year',
      'break_even_hours_to_date', 'earned', 'recovery_pct', 'shortfall', 'recovery_state'],
    equipment_hours: ['month', 'division', 'machine', 'on_register', 'home_division', 'hours', 'days'],
    employees: ['division', 'name', 'job_class', 'prevailing_rate', 'non_prevailing_rate', 'rate'],
    employee_directory: ['name', 'job_class', 'supervisor', 'driver', 'phone', 'email', 'reports_to', 'rosters'],
    suppliers: ['division', 'supplier', 'state', 'address', 'phone', 'website', 'contacts'],
    supplier_contacts: ['division', 'supplier', 'name', 'email', 'phone', 'added', 'updated'],
    deadlines: ['division', 'deadline_date', 'message', 'job', 'posted_by', 'posted'],
    company_board: ['division', 'posted', 'message', 'posted_by', 'completed'],
    documents: ['division', 'job', 'job_number', 'folders', 'filename', 'file_type', 'size_mb', 'uploaded_by', 'uploaded',
      'on_purchase_order'],
    procurement: ['division', 'job', 'job_number', 'source', 'cost_code', 'sub_code', 'material', 'quantity', 'unit',
      'sca_status', 'date_needed', 'lead_time_days', 'date_ordered', 'date_delivered', 'vendor', 'quote_number', 'contact',
      'email', 'has_po', 'bid_qty_at_send', 'bid_unit_at_send', 'attachments'],
    labor: ['division', 'employee', 'job', 'job_number', 'hours', 'labor_cost', 'avg_rate', 'min_rate', 'max_rate', 'days',
      'first_worked', 'last_worked'],
  },
  parts: ['jobs.identity', 'jobs.contract', 'jobs.money', 'po.orders', 'docs.names', 'crew.names', 'crew.assigned', 'crew.pay',
    'crew.worked', 'equip.roster', 'equip.hours', 'equip.cost', 'costcodes', 'inventory.rubber', 'history'],
};

(async () => {
  if (!P3) {
    // Before owner withholding: no meets, no judgeThread. Named failures, and
    // the end-to-end checks below still run (and fail) against the old code.
    assert('api/lib/mathis-share.js has meets and judgeThread', false, 'missing');
  }

  // ── 1. A demoted owner ───────────────────────────────────────────────────
  section('a demoted owner');
  const PAY = await keysOf({ turf: 'level3' }, 'level3', 'get_division_figures', { division: 'turf' });
  const L1PARTS = await keysOf({ turf: 'level1' }, 'level1', 'get_division_figures', { division: 'turf' });
  await part('demoted', async () => {
    assert('the keys come from the real tools: Turf level 3\'s figures carry pay, level 1\'s do not',
      PAY.some(k => k.key === 'f:turf:full' && k.detail.parts.includes('crew.pay')) && L1PARTS.some(k => k.key === 'f:turf:basic'), [PAY, L1PARTS]);
    conversation([
      { q: 'What did the Turf crews earn on Sample Job 1?', a: 'Sample Crew 1 earned 4,000 at 40 an hour.', keys: PAY.concat([{ ref: 'scan', key: 'n:turf' }]) },
    ]);
    as({ turf: 'level3' }, 'level3');
    const before = await open();
    assert('before the demotion the answer is shown as stored', before.statusCode === 200 && contentOf(before, 1) === 'Sample Crew 1 earned 4,000 at 40 an hour.', before.body);
    as({ turf: 'level1' });
    const after = await open();
    const m = (after.body && after.body.messages) || [];
    assert('after it, GET ?id shows the answer as "This answer used information you can no longer open."',
      after.statusCode === 200 && m[1] && m[1].content === WITHHELD, m[1]);
    // Part 1a: each message also carries its id and turnNo (a withheld one
    // too, so a thumb can point at it); nothing else is added.
    assert('  …with withheld: true beside it, and nothing else added', m[1] && m[1].withheld === true
      && Object.keys(m[1]).sort().join() === 'content,createdAt,id,role,turnNo,withheld' && m[1].role === 'assistant'
      && Number.isInteger(m[1].id) && m[1].turnNo === 1, m[1]);
    assert('  …and the question stays, word for word, without a withheld flag',
      m[0] && m[0].content === 'What did the Turf crews earn on Sample Job 1?' && m[0].withheld === undefined, m[0]);
    assert('  the stored words never reach the response', !JSON.stringify(after.body).includes('4,000'));
    const r = await ask();
    const h = history(r) || [];
    assert('the replay gives the model "(An earlier answer here used data you can no longer open.)" in its place',
      h.length === 2 && h[1].role === 'assistant' && h[1].content === REPLAY_WITHHELD, h);
    assert('  …and the question as it was (no figure of the answer anywhere in the request)',
      h[0] && h[0].content === 'What did the Turf crews earn on Sample Job 1?' && !JSON.stringify(r.call).includes('4,000'), h[0]);
    const inh = (r.records || []).filter(x => x.ref === 'inh');
    assert('  the new answer is not recorded as given the withheld one (no inhref:2)', r.write && !inh.some(x => x.key === 'inhref:2'), inh);
  });

  await part('written after the demotion', async () => {
    conversation([
      { q: 'What did the Turf crews earn?', a: 'Sample Crew 1 earned 4,000.', keys: PAY },
      { q: 'Which jobs are open?', a: 'Sample Job 1 and Sample Job 2.', keys: L1PARTS },
      { q: 'And the first one?', a: 'Sample Job 1 is in progress.', keys: [{ ref: 'scan', key: 'n:turf' }], inh: [4] },
    ]);
    as({ turf: 'level1' });
    const res = await open();
    const m = res.body.messages;
    assert('an answer written after the demotion, given the placeholder and not the lost answer (no inhref to it), stays shown',
      m[1].content === WITHHELD && m[3].content === 'Sample Job 1 and Sample Job 2.' && m[5].content === 'Sample Job 1 is in progress.', m.map(x => x.content));
    const r = await ask();
    const h = history(r);
    assert('  …and the replay sends it in full, with only the lost one replaced',
      h.length === 6 && h[1].content === REPLAY_WITHHELD && h[3].content === 'Sample Job 1 and Sample Job 2.' && h[5].content === 'Sample Job 1 is in progress.', h);
    const inh = (r.records || []).filter(x => x.ref === 'inh').map(x => x.key).sort();
    assert('  the new answer records exactly the answers sent in full (inhref:4, inhref:6)', JSON.stringify(inh) === '["inhref:4","inhref:6"]', inh);
  });

  await part('written help at the owner\'s old level', async () => {
    // Step 6, PR 6.1: help written for Turf level 2 names "+ Add Delivery";
    // its keys (the real get_help's) carry hn:turf:edit, which the owner
    // dropped to level 1 no longer meets, so they lose the answer that named
    // a button they no longer have. Promoted to level 3, they keep it.
    const authz = authzAs({ turf: 'level2' }, 'level2');
    const empty = () => Promise.resolve([]);
    const sql = (...a) => empty(a); sql.query = empty; sql.transaction = q => Promise.all(q);
    const out = await tools_.runTool({ sql, companyCode: COMPANY, authz, division: 'turf', helpTab: 'po', previews: true, browses: true },
      'get_help', { topic: 'purchase_orders' });
    const keys = keysFrom(out.used);
    const text = out.help ? out.help.text : '';
    assert('the real help for Turf level 2 names "+ Add Delivery" and is keyed hn:turf:edit and tab:turf:po',
      /\+ Add Delivery/.test(text) && keys.some(k => k.key === 'hn:turf:edit') && keys.some(k => k.key === 'tab:turf:po'), keys);
    conversation([{ q: 'How do I add a delivery?', a: 'Open the order and use + Add Delivery.', keys }]);
    as({ turf: 'level2' }, 'level2');
    const kept = await open();
    assert('  shown to its owner while they are at level 2', kept.statusCode === 200 && contentOf(kept, 1) === 'Open the order and use + Add Delivery.', kept.body);
    as({ turf: 'level1' });
    const lost = await open();
    assert('  dropped to level 1, the owner loses it (withheld), question kept',
      lost.statusCode === 200 && contentOf(lost, 1) === WITHHELD && contentOf(lost, 0) === 'How do I add a delivery?', lost.body);
    const r = await ask();
    const h = history(r) || [];
    assert('  …and the model is given the placeholder in its place', h.length === 2 && h[1].content === REPLAY_WITHHELD
      && !JSON.stringify(r.call).includes('use + Add Delivery'), h);
    as({ turf: 'level3' }, 'level3');
    const up = await open();
    assert('  promoted to level 3 instead, they keep it', up.statusCode === 200 && contentOf(up, 1) === 'Open the order and use + Add Delivery.', up.body);
  });

  await part('written help, the owner promoted to admin', async () => {
    // Documents help written for Turf level 2 names the uploader's "Move to
    // trash", which an administrator does not get (they get Delete, which
    // does more). Promoted to Turf admin, the owner has more access, not
    // less: they keep their answer, never "information you can no longer
    // open".
    const authz = authzAs({ turf: 'level2' }, 'level2');
    const empty = () => Promise.resolve([]);
    const sql = (...a) => empty(a); sql.query = empty; sql.transaction = q => Promise.all(q);
    const out = await tools_.runTool({ sql, companyCode: COMPANY, authz, division: 'turf', helpTab: 'docs', previews: true, browses: true },
      'get_help', { topic: 'documents' });
    const keys = keysFrom(out.used);
    const text = out.help ? out.help.text : '';
    assert('the real documents help for Turf level 2 names "Move to trash"', /Move to trash/.test(text), text.slice(0, 200));
    conversation([{ q: 'How do I bin my upload?', a: 'Use Move to trash on the file within 24 hours.', keys }]);
    as({ turf: 'level2' }, 'level2');
    const kept = await open();
    assert('  shown to its owner at level 2', kept.statusCode === 200 && contentOf(kept, 1) === 'Use Move to trash on the file within 24 hours.', kept.body);
    as({ turf: 'admin' }, 'admin');
    const up = await open();
    assert('  promoted to Turf admin, they keep it (not withheld)', up.statusCode === 200
      && contentOf(up, 1) === 'Use Move to trash on the file within 24 hours.' && contentOf(up, 1) !== WITHHELD, up.body);
    as({ turf: 'level1' });
    const down = await open();
    assert('  dropped to level 1 instead, they lose it (it named a button level 1 does not have)', down.statusCode === 200 && contentOf(down, 1) === WITHHELD, down.body);
  });

  // ── 2. Unchanged owners ──────────────────────────────────────────────────
  section('owners whose access has not changed see exactly what they saw');
  const unchanged = async (label, roles, role, turns, check) => {
    conversation(turns);
    as(roles, role);
    const tracked = await open();
    const trackedAsk = await ask();
    const statements = W.statements.slice();
    const saved = W.messages;
    W.messages = untrackedCopy();
    const plain = await open();
    const plainAsk = await ask();
    W.messages = saved;
    assert(`${label}: GET ?id is byte-identical to the conversation unjudged`,
      tracked.statusCode === 200 && JSON.stringify(tracked.body) === JSON.stringify(plain.body), [tracked.body, plain.body]);
    assert(`  …and so is the replayed model request`, Boolean(trackedAsk.call) && JSON.stringify(trackedAsk.call) === JSON.stringify(plainAsk.call)
      && history(trackedAsk).length === turns.length * 2, [history(trackedAsk), history(plainAsk)]);
    if (check) check(tracked, statements);
  };
  await part('unchanged', async () => {
    const TURF2 = { turf: 'level2' };
    const pavingRefused = await keysOf(TURF2, 'level2', 'get_division_figures', { division: 'paving' });
    assert('a Turf-only owner asking for Paving\'s figures records nn:paving (not held then), never n:paving',
      pavingRefused.some(k => k.key === 'nn:paving') && !pavingRefused.some(k => k.key === 'n:paving'), pavingRefused);
    const turfJobs = await keysOf(TURF2, 'level2', 'query_data', { dataset: 'jobs', columns: ['job', 'status'] });
    await unchanged('a Turf-only owner who asked about Paving, then two Turf questions', TURF2, 'level2', [
      { q: 'How is Paving doing?', a: 'That division is not one you can see here.', qkeys: [{ ref: 'scan', key: 'nn:paving' }],
        keys: pavingRefused.concat([{ ref: 'scan', key: 'nn:paving' }]) },
      { q: 'Which Turf jobs are open?', a: 'Sample Job 1 and Sample Job 2.', keys: turfJobs.concat([{ ref: 'scan', key: 'n:turf' }]), inh: [2] },
      { q: 'And on the Turf schedule?', a: 'Sample Job 1 starts first.', keys: [{ ref: 'scan', key: 'n:turf' }], inh: [2, 4] },
    ]);
    await unchanged('a login without the library who asked for it', { quarry: 'level1' }, 'level1', [
      { q: 'What is in the library?', a: 'The library is not available to you.', keys: [{ ref: 'd1', key: `only:${OWNER}` }] },
    ]);
    await unchanged('a request for another person\'s private document id', TURF2, 'level2', [
      { q: 'Read document 999.', a: 'There is no document with that id you can open.', keys: [{ ref: 'd1', key: `only:${OWNER}` }] },
    ]);
    const po = await keysOf({ purchase_orders: 'level2' }, 'level2', 'query_data', { dataset: 'purchase_orders', filters: [{ field: 'division', op: 'eq', value: 'paving' }] });
    assert('a central purchaser\'s read of Paving\'s orders is keyed q:purchase_orders:paving:… (its own gate)', po.some(k => /^q:purchase_orders:paving:/.test(k.key)), po);
    await unchanged('a central purchaser reading purchase orders for Paving', { purchase_orders: 'level2' }, 'level2', [
      { q: 'Open orders for Paving?', a: 'Two sample orders are open.', keys: po.concat([{ ref: 'scan', key: 'nn:paving' }]) },
    ]);
    const eq = await keysOf({ executive: 'level1' }, 'level1', 'query_data', { dataset: 'equipment_register' });
    assert('an Executive-only login\'s machines with no home division are keyed q:equipment_register:unassigned:full', eq.some(k => k.key === 'q:equipment_register:unassigned:full'), eq);
    await unchanged('an Executive-only login reading machines with no home division', { executive: 'level1' }, 'level1', [
      { q: 'Which machines have no home?', a: 'Sample Loader 1.', keys: eq.concat([{ ref: 'scan', key: 'n:executive' }]) },
    ]);
    const files = Array.from({ length: 200 }, (_, i) => ({ ref: 'd1', key: `v:turf:sample-file-${i + 1}` }));
    await unchanged('an answer that listed 200 job files', { turf: 'level1' }, 'level1', [
      { q: 'List the Turf job files.', a: 'Two hundred sample files.', keys: files.concat([{ ref: 'd1', key: 'n:turf' }]) },
    ], (res, statements) => {
      assert('  …with no per-file query: nothing reads project_documents', !statements.some(s => /project_documents/.test(s.text)), statements.map(s => s.text.slice(0, 60)));
    });
    const docKeys = [{ ref: 'd1', key: 'lib' }, { ref: 'd1', key: 'doc:41' }, { ref: 'd1', key: 'lfold:51' }];
    W.docs = new Map([[41, { id: 41, owner_id: OWNER, visibility: 'division', division: 'turf', min_level: 'basic', folder_id: 51 }]]);
    W.folders = new Map([[51, { id: 51, parent_id: null, owner_id: OWNER, visibility: 'division', division: 'turf', min_level: 'basic' }]]);
    await unchanged('an answer that quoted a library document in a folder, both still readable', TURF2, 'level2', [
      { q: 'What does the sample spec say?', a: 'It says 6 inches.', keys: docKeys },
    ], (res, statements) => {
      // docs8 E: the turn's count of files shared with this login (one read of mathis_library_tags) is not the check.
      const lib = statements.filter(s => /mathis_library/.test(s.text) && !/mathis_library_tags/.test(s.text));
      assert('  …with the library checked in batched statements: the folders and the documents, nothing for what is readable',
        lib.length === 2, lib.map(s => s.text.slice(0, 80)));
    });
  });

  // ── 3. Inheritance, tracking and markers ─────────────────────────────────
  section('inheritance, tracking and markers');
  await part('three hops', async () => {
    // A pay figure read at message 2, restated without a tool call at 20, 38
    // and 56, each answer naming only the one before it.
    const turns = [];
    for (let k = 1; k <= 30; k++) {
      const aid = 2 * k;
      const t = { q: `Sample question ${k}`, a: `Sample answer ${k}.`, keys: [{ ref: 'scan', key: 'n:turf' }] };
      if (aid === 2) { t.keys = PAY; t.a = 'Sample Crew 1 earns 40 an hour.'; }
      if (aid === 20) { t.inh = [2]; t.a = 'As before, 40 an hour.'; }
      if (aid === 38) { t.inh = [20]; t.a = 'Still 40 an hour.'; }
      if (aid === 56) { t.inh = [38]; t.a = 'Yes, 40 an hour.'; }
      turns.push(t);
    }
    conversation(turns);
    as({ turf: 'level3' }, 'level3');
    const before = await open();
    assert('before the demotion all 30 answers are shown', before.body.messages.filter(m => m.withheld).length === 0);
    as({ turf: 'level1' });
    const res = await open();
    const out = res.body.messages.map((m, i) => (m.withheld ? i + 1 : null)).filter(Boolean);
    assert('after it, the answer that read the pay and the three that restated it (2, 20, 38, 56) are all withheld, and only those',
      JSON.stringify(out) === '[2,20,38,56]', out);
    const r = await ask();
    const h = history(r);
    const placeholders = h.map((m, i) => (m.content === REPLAY_WITHHELD ? i : null)).filter(x => x != null);
    assert('  …and the replay (the newest 20 messages, 41-60) replaces 56 alone; 38 is outside it',
      h.length === 20 && JSON.stringify(placeholders) === '[15]' && !JSON.stringify(r.call).includes('40 an hour'), placeholders);
  });

  await part('no cap', async () => {
    const many = Array.from({ length: 600 }, (_, i) => ({ ref: 'd1', key: `v:turf:sample-file-${i + 1}` }));
    conversation([
      { q: 'Everything about Turf?', a: 'Sample summary with pay.', keys: many.concat(PAY) },
      { q: 'Say it again.', a: 'Sample summary again.', keys: [], inh: [2] },
    ]);
    as({ turf: 'level3' }, 'level3');
    const before = await open();
    as({ turf: 'level1' });
    const res = await open();
    assert('an answer with more than 500 distinct keys is shown while they are met, withheld after a demotion, and so is the answer given it',
      before.body.messages.every(m => !m.withheld) && res.body.messages[1].withheld === true && res.body.messages[3].withheld === true, res.body.messages);
  });

  await part('untracked after tracking', async () => {
    conversation([
      { q: 'Old question', a: 'An answer from before the ledger.', tracked: false },
      { q: 'Pay?', a: 'Sample pay answer.', keys: PAY },
      { q: 'From an older server', a: 'An answer written untracked after tracking began.', tracked: false },
    ]);
    as({ turf: 'level3' }, 'level3');
    const before = await open();
    as({ turf: 'level1' });
    const after = await open();
    const b = before.body.messages, a = after.body.messages;
    assert('an untracked answer after the first tracked message is shown while every answer before it is',
      b.every(m => !m.withheld), b);
    assert('  …and withheld once an answer before it is; an untracked one before the first tracked message is still shown',
      !a[1].withheld && a[1].content === 'An answer from before the ledger.' && a[3].withheld && a[5].withheld, a);
    conversation([
      { q: 'Pay?', a: 'Sample pay answer under a version no longer trusted.', keys: PAY, ver: 2 },
      { q: 'More?', a: 'Sample untracked answer.', tracked: false },
    ]);
    as({ turf: 'level1' });
    const v2 = await open();
    assert('a message whose ledger version is not on LEDGER_VERSIONS reads as untracked: shown, and the answer after it too',
      v2.body.messages.every(m => !m.withheld), v2.body.messages);
    conversation([{ q: 'Pay?', a: 'Sample pay answer without its flag.', keys: PAY, recorded: false }]);
    const flag = await open();
    assert('  …and so does one with a ledger version but sources_recorded FALSE', flag.body.messages.every(m => !m.withheld), flag.body.messages);
  });

  await part('markers', async () => {
    conversation([
      { q: 'Hello', a: 'Hello there.', keys: [] },
      { q: 'And?', a: 'Nothing more.', keys: [], inh: [2] },
    ]);
    as({ quarry: 'level1' });
    const res = await open();
    assert('an answer whose only keys are ver:1 and inhref: to a shown answer is shown',
      res.body.messages.every(m => !m.withheld), res.body.messages);
    conversation([{ q: 'Hello', a: 'Hello there.', keys: [], inh: [999] }]);
    const gone = await open();
    assert('  …and one whose inhref: names a message that is not there is withheld', gone.body.messages[1].withheld === true, gone.body.messages);
  });

  // ── 4. What the owner can lose, and what does not count ──────────────────
  section('what the owner can lose, and what does not count');
  const one = async (keys, roles, role, qkeys) => {
    conversation([{ q: 'Sample question', a: 'Sample answer.', keys, qkeys }]);
    as(roles, role);
    const res = await open();
    if (res.statusCode !== 200) return `status ${res.statusCode}`;
    return res.body.messages[1].withheld === true ? 'withheld' : 'shown';
  };
  await part('losses', async () => {
    const tab = await keysOf({ turf: 'level2' }, 'level2', 'query_data', { dataset: 'change_orders', columns: ['job', 'kind', 'number', 'date', 'amount'] });
    assert('a Turf level 2 change-order read records tab:turf:bid|cost', tab.some(k => k.key === 'tab:turf:bid|cost'), tab);
    const cases = [
      ['a lost division (n:)', [{ ref: 'scan', key: 'n:paving' }], { turf: 'level2', paving: 'level1' }, { turf: 'level2' }],
      ['a sales setting outside Turf and Paving counts as no access', [{ ref: 'scan', key: 'n:quarry' }], { quarry: 'level1' }, { quarry: 'sales' }],
      ['a level (q:…:full)', (await keysOf({ turf: 'level3' }, 'level3', 'query_data', { dataset: 'jobs', columns: ['job', 'cost_to_date'] })), { turf: 'level3' }, { turf: 'level1' }, 'level3'],
      ['a tab (Turf level 2 → 1 on change orders)', tab, { turf: 'level2' }, { turf: 'level1' }],
      ['a records area\'s own gate (central purchasing)', (await keysOf({ purchase_orders: 'level2' }, 'level2', 'query_data', { dataset: 'purchase_orders', filters: [{ field: 'division', op: 'eq', value: 'paving' }] })),
        { purchase_orders: 'level2' }, { turf: 'level2' }],
      ['the Executive division (f:executive, x:)', (await keysOf({ turf: 'level1', executive: 'level1' }, 'level1', 'get_division_figures', { division: 'executive' })),
        { turf: 'level1', executive: 'level1' }, { turf: 'level1' }],
      ['central purchasing (f:purchase_orders, pod:)', (await keysOf({ purchase_orders: 'level2' }, 'level2', 'get_division_figures', { division: 'purchase_orders' })),
        { purchase_orders: 'level2' }, { quarry: 'level2' }],
      ['the library (lib)', [{ ref: 'd1', key: 'lib' }], { turf: 'level2' }, { timesheet: 'level1' }],
      ['a job division\'s files (v:)', [{ ref: 'd1', key: 'v:turf:sample-file-1' }], { turf: 'level1' }, { paving: 'level1' }],
      ['a figures builder not yet checked (Trucking: only:<owner> and n:trucking)',
        keysFrom(share.keysFor('get_division_figures', { division: 'trucking' }, { digest: { kind: 'trucking' } }, { authz: authzAs({ turf: 'level3', trucking: 'level3' }, 'level3') })),
        { turf: 'level3', trucking: 'level3' }, { turf: 'level3' }, 'level3', 'level3'],
      ['the Executive division alone, Turf level 3 kept (f:executive)', (await keysOf({ turf: 'level3', executive: 'level1' }, 'level3', 'get_division_figures', { division: 'executive' })),
        { turf: 'level3', executive: 'level1' }, { turf: 'level3' }, 'level3', 'level3'],
      ['a change card\'s level (card:po.create:paving:level3, Paving kept at level 1)',
        keysFrom(share.cardKeys(SAMPLE_CARD, authzAs({ paving: 'level3' }, 'level3'))), { paving: 'level3' }, { paving: 'level1' }, 'level3', 'level1'],
      ['a change card\'s division (card:po.create:paving:level1)',
        keysFrom(share.cardKeys(SAMPLE_CARD, authzAs({ paving: 'level1' }, 'level1'))), { paving: 'level1' }, { turf: 'level1' }],
    ];
    for (const [label, keys, was, now, wasRole, nowRole] of cases) {
      const b = await one(keys, was, wasRole || 'level1');
      const a = await one(keys, now, nowRole || 'level1');
      assert(`${label}: shown while held, withheld once lost`, b === 'shown' && a === 'withheld', [b, a, keys.map(k => k.key)]);
    }
    assert('only:<owner> is always the owner\'s; only:<anyone else> never is',
      (await one([{ ref: 'd1', key: `only:${OWNER}` }], { quarry: 'level1' })) === 'shown'
        && (await one([{ ref: 'd1', key: 'only:8' }], { quarry: 'level1' })) === 'withheld');
    assert('nn:<division> (not held when asked) is never withheld from the owner, held now or not',
      (await one([{ ref: 'scan', key: 'nn:paving' }], { turf: 'level1' })) === 'shown'
        && (await one([{ ref: 'scan', key: 'nn:paving' }], { paving: 'level1' })) === 'shown');
    assert('a question\'s attachment the owner can no longer read holds back its answer (default 14)',
      (W.docs = new Map([[43, { id: 43, owner_id: 8, visibility: 'private', division: null, min_level: 'basic', folder_id: null }]]), W.folders = new Map(),
        await one([], { turf: 'level2' }, 'level2', [{ ref: 'a', key: 'doc:43' }])) === 'withheld');
  });

  // The intercompany list (the owner's decision 9): which entries' money a
  // level 3 answer showed turns on the divisions its owner was level 3 in
  // (Intercompany: every entry and the IC amount; Trucking or Dust Control:
  // that division's own entries), recorded beside the read's q: key as
  // tier:intercompany:full, or icvia:<division>:full for Trucking or Dust
  // Control below Intercompany level 3. The owner keeps such an answer while
  // they keep those levels (or, for icvia:, gain Intercompany level 3, which
  // shows every entry's money), and loses it with any one of them.
  await part('intercompany answers', async () => {
    const IC = { dataset: 'intercompany_billing', columns: ['date', 'from_division', 'customer', 'hours', 'customer_total'] };
    const IC_AMT = { dataset: 'intercompany_billing', columns: ['date', 'company', 'customer_total', 'ic_amount'] };
    const T3 = { trucking: 'level3' }, D3 = { dust: 'level3' }, I3 = { intercompany: 'level3' }, TD3 = { trucking: 'level3', dust: 'level3' };
    const owners = {
      'Trucking level 3': [T3, await keysOf(T3, 'level3', 'query_data', IC)],
      'Dust Control level 3': [D3, await keysOf(D3, 'level3', 'query_data', IC)],
      'Intercompany level 3': [I3, await keysOf(I3, 'level3', 'query_data', IC_AMT)],
      'Trucking and Dust Control level 3': [TD3, await keysOf(TD3, 'level3', 'query_data', IC)],
      'Intercompany and Trucking level 3': [{ intercompany: 'level3', trucking: 'level3' },
        await keysOf({ intercompany: 'level3', trucking: 'level3' }, 'level3', 'query_data', IC)],
      'Intercompany level 1, Trucking level 3': [{ intercompany: 'level1', trucking: 'level3' },
        await keysOf({ intercompany: 'level1', trucking: 'level3' }, 'level3', 'query_data', IC)],
      'Intercompany level 2, Dust Control level 3': [{ intercompany: 'level2', dust: 'level3' },
        await keysOf({ intercompany: 'level2', dust: 'level3' }, 'level3', 'query_data', IC)],
      'admin in all three': [{ intercompany: 'admin', trucking: 'admin', dust: 'admin' },
        await keysOf({ intercompany: 'admin', trucking: 'admin', dust: 'admin' }, 'level3', 'query_data', IC)],
    };
    const CASES = new Set([...share.meets.toString().matchAll(/case '([a-z]+)':/g)].map(m => m[1]));
    const odd = [];
    for (const [name, [roles, keys]] of Object.entries(owners)) {
      for (const k of keys) {
        if (!CASES.has(k.key.split(':')[0]) || !share.meets(k, authzAs(roles, 'level3'), { owner: true })) odd.push(`${name}: ${k.key}`);
      }
    }
    assert('every key an intercompany read records is of a kind meets() judges (its cases), and met by its owner as they were',
      CASES.has('tier') && CASES.has('icvia') && odd.length === 0 && Object.values(owners).every(([, keys]) => keys.some(k => /^(?:tier|icvia):/.test(k.key))),
      odd.length ? odd : Object.fromEntries(Object.entries(owners).map(([n, [, k]]) => [n, k.map(x => x.key)])));
    for (const [name, [roles, keys]] of Object.entries(owners)) {
      assert(`${name}, access unchanged: their intercompany answer is shown`, (await one(keys, roles, 'level3')) === 'shown', keys.map(k => k.key));
    }
    // Which keys the owner no longer meets after a change, by meets itself.
    const unmet = (keys, roles, role) => keys.filter(k => !share.meets(k, authzAs(roles, role), { owner: true })).map(k => k.key).sort();
    const drops = [
      ['Trucking level 3 dropped to level 2', 'Trucking level 3', { trucking: 'level2' }, 'level2',
        ['icvia:trucking:full', 'q:intercompany_billing:intercompany:full']],
      ['Dust Control level 3 dropped to level 2', 'Dust Control level 3', { dust: 'level2' }, 'level2',
        ['icvia:dust:full', 'q:intercompany_billing:intercompany:full']],
      ['Intercompany access removed', 'Intercompany level 3', { turf: 'level3' }, 'level3',
        ['q:intercompany_billing:intercompany:full', 'tier:intercompany:full']],
      // Still level 3 through the other division, so the read's own key is
      // still met: only the level whose entries' money it showed is lost.
      ['Dust Control dropped to level 2, Trucking level 3 kept', 'Trucking and Dust Control level 3', { trucking: 'level3', dust: 'level2' }, 'level3',
        ['icvia:dust:full']],
      // Level 3 in the other one of the two does not stand in for it, and
      // neither does Intercompany below level 3.
      ['Trucking access removed, Dust Control level 3 given', 'Trucking level 3', { dust: 'level3' }, 'level3',
        ['icvia:trucking:full']],
      ['Trucking dropped to level 2, Intercompany level 2 given', 'Trucking level 3', { trucking: 'level2', intercompany: 'level2' }, 'level2',
        ['icvia:trucking:full', 'q:intercompany_billing:intercompany:full']],
      ['Dust Control dropped to level 2, Intercompany level 2 kept', 'Intercompany level 2, Dust Control level 3', { intercompany: 'level2', dust: 'level2' }, 'level2',
        ['icvia:dust:full', 'q:intercompany_billing:intercompany:full']],
      ['Intercompany access removed, Trucking level 3 kept', 'Intercompany and Trucking level 3', { trucking: 'level3' }, 'level3',
        ['tier:intercompany:full']],
      ['Intercompany dropped to level 2, Trucking and Dust Control admin kept', 'admin in all three',
        { intercompany: 'level2', trucking: 'admin', dust: 'admin' }, 'level3', ['tier:intercompany:full']],
      ['Trucking level 3 set to sales (no access outside Turf and Paving)', 'Trucking level 3', { trucking: 'sales' }, 'level1',
        ['icvia:trucking:full', 'q:intercompany_billing:intercompany:full']],
    ];
    for (const [label, who, now, role, lost] of drops) {
      const [roles, keys] = owners[who];
      const before = await one(keys, roles, 'level3');
      const after = await one(keys, now, role);
      const gone = unmet(keys, now, role);
      assert(`${who}, ${label}: shown before, withheld after, by exactly ${lost.join(' and ')}`,
        before === 'shown' && after === 'withheld' && JSON.stringify(gone) === JSON.stringify(lost), [before, after, gone]);
    }
    // Intercompany's level 3 shows every entry's money whatever the other
    // two levels are: losing one of them beside it changes no row, so it
    // holds nothing back.
    const kept = [
      ['Intercompany level 1 removed, Trucking level 3 kept (its rows never turned on it)', 'Intercompany level 1, Trucking level 3', { trucking: 'level3' }, 'level3'],
      ['Trucking level 3 made admin', 'Trucking level 3', { trucking: 'admin' }, 'level3'],
      ['Intercompany level 3 added', 'Dust Control level 3', { dust: 'level3', intercompany: 'level3' }, 'level3'],
      ['Trucking dropped to level 2, Intercompany level 3 kept', 'Intercompany and Trucking level 3', { intercompany: 'level3', trucking: 'level2' }, 'level3'],
      ['Trucking access removed, Intercompany level 3 kept', 'Intercompany and Trucking level 3', { intercompany: 'level3' }, 'level3'],
      ['Dust Control dropped to level 2, Intercompany and Trucking admin kept', 'admin in all three', { intercompany: 'admin', trucking: 'admin', dust: 'level2' }, 'level3'],
      // Intercompany's level 3 shows every entry's money, so it stands in
      // for a Trucking or Dust Control level 3 lost beside it (the owner's
      // call, 2026-12-23).
      ['Trucking dropped to level 2, Intercompany level 3 given', 'Trucking level 3', { trucking: 'level2', intercompany: 'level3' }, 'level3'],
      ['Trucking access removed, Intercompany level 3 given', 'Trucking level 3', { intercompany: 'level3' }, 'level3'],
      ['Dust Control dropped to level 2, Intercompany level 3 given', 'Dust Control level 3', { dust: 'level2', intercompany: 'level3' }, 'level3'],
      ['Dust Control dropped to level 1, Intercompany raised from level 2 to admin', 'Intercompany level 2, Dust Control level 3', { dust: 'level1', intercompany: 'admin' }, 'level3'],
      ['both dropped to level 2, Intercompany level 3 given', 'Trucking and Dust Control level 3', { trucking: 'level2', dust: 'level2', intercompany: 'level3' }, 'level3'],
    ];
    for (const [label, who, now, role] of kept) {
      const [, keys] = owners[who];
      const after = await one(keys, now, role);
      assert(`${who}, ${label}: still shown`, after === 'shown' && unmet(keys, now, role).length === 0, [after, unmet(keys, now, role)]);
    }
    // Rows written before icvia: (tier:trucking:full, tier:dust:full on an
    // intercompany read) keep their stricter meaning: Intercompany level 3
    // does not stand in for them, nor for the dust figures' own level
    // (guards).
    const oldRow = [{ ref: 'd1', key: 'q:intercompany_billing:intercompany:full', detail: { fields: ['date', 'customer_total'] } },
      { ref: 'd1', key: 'tier:trucking:full', detail: {} }];
    assert('an answer stored with the old tier:trucking:full, Trucking dropped to level 2 and Intercompany level 3 given: still withheld, by exactly tier:trucking:full (guard)',
      (await one(oldRow, T3, 'level3')) === 'shown' && (await one(oldRow, { trucking: 'level2', intercompany: 'level3' }, 'level3')) === 'withheld'
        && JSON.stringify(unmet(oldRow, { trucking: 'level2', intercompany: 'level3' }, 'level3')) === '["tier:trucking:full"]',
      unmet(oldRow, { trucking: 'level2', intercompany: 'level3' }, 'level3'));
    const oldDust = [{ ref: 'd1', key: 'q:intercompany_billing:intercompany:full', detail: { fields: ['date', 'customer_total'] } },
      { ref: 'd1', key: 'tier:dust:full', detail: {} }];
    assert('  …and the same with the old tier:dust:full, Dust Control dropped to level 2 and Intercompany level 3 given (guard)',
      (await one(oldDust, D3, 'level3')) === 'shown' && (await one(oldDust, { dust: 'level2', intercompany: 'level3' }, 'level3')) === 'withheld');
    const dustFigs3 = keysFrom(share.keysFor('get_division_figures', { division: 'dust' }, { digest: { kind: 'dust' } }, { authz: authzAs(D3, 'level3') }));
    assert('the dust figures read at Dust Control level 3, Dust Control dropped to level 2 and Intercompany level 3 given: withheld, by exactly tier:dust:full (guard)',
      (await one(dustFigs3, { dust: 'level2', intercompany: 'level3' }, 'level3')) === 'withheld'
        && JSON.stringify(unmet(dustFigs3, { dust: 'level2', intercompany: 'level3' }, 'level3')) === '["tier:dust:full"]',
      [dustFigs3.map(k => k.key), unmet(dustFigs3, { dust: 'level2', intercompany: 'level3' }, 'level3')]);
    // icvia: fails closed on anything but icvia:trucking:full and
    // icvia:dust:full, for the owner too.
    const ALL3 = authzAs({ trucking: 'level3', dust: 'level3', intercompany: 'level3', turf: 'level3' }, 'level3');
    const icviaOdd = ['icvia:intercompany:full', 'icvia:turf:full', 'icvia:moon:full', 'icvia:dust:basic', 'icvia:dust:sales', 'icvia:dust:level3',
      'icvia:dust', 'icvia', 'icvia:dust:full:x', 'icvia::full', 'icvia:DUST:full', ' icvia:dust:full', 'xicvia:dust:full']
      .filter(k => share.meets(k, ALL3, { owner: true }) || share.meets({ key: k, detail: {} }, ALL3, { owner: false }));
    assert('icvia:<division>:full is met by level 3 or admin in that division or in Intercompany, and fails closed on any other division, level or shape',
      share.meets('icvia:trucking:full', authzAs({ trucking: 'admin' }, 'level3'), { owner: false })
        && share.meets('icvia:trucking:full', authzAs({ intercompany: 'level3' }, 'level3'), { owner: false })
        && share.meets('icvia:dust:full', authzAs({ intercompany: 'admin', dust: 'level1' }, 'level3'), { owner: true })
        && share.meets('icvia:dust:full', Object.assign(authzAs({}, 'admin'), { isPlatformAdmin: true }), { owner: false })
        && !share.meets('icvia:trucking:full', authzAs({ trucking: 'level2', intercompany: 'level2' }, 'level2'), { owner: true })
        && !share.meets('icvia:trucking:full', authzAs({ dust: 'level3' }, 'level3'), { owner: true })
        && !share.meets('icvia:dust:full', authzAs({ trucking: 'level3' }, 'level3'), { owner: true })
        && !share.meets('icvia:trucking:full', authzAs({ trucking: 'sales', intercompany: 'sales' }, 'level1'), { owner: true })
        && icviaOdd.length === 0, icviaOdd);
    // The account's own role is not a division level: an account whose role
    // is admin, with a role list that gives it no Intercompany, Trucking or
    // Dust Control role (Turf admin only, or none at all), meets no icvia:
    // key, owner or not, as its pages show it nothing on the list. An older
    // admin account with no role list at all takes its company's divisions,
    // as its pages do, so it meets them (guard).
    const roleAdmin = [authzAs({ turf: 'admin' }, 'admin'), authzAs({}, 'admin')];
    const roleAdminMet = [];
    for (const R of roleAdmin) {
      for (const k of ['icvia:trucking:full', 'icvia:dust:full']) {
        for (const owner of [true, false]) if (share.meets(k, R, { owner }) || share.meets({ key: k, detail: {} }, R, { owner })) roleAdminMet.push(`${JSON.stringify(R.divisionRoles)} ${k} owner:${owner}`);
      }
    }
    const nullAdmin = Object.assign(authzAs(null, 'admin'), { allowedDivisions: ['intercompany', 'trucking', 'dust'] });
    assert('an account whose role is admin but whose role list holds no Intercompany, Trucking or Dust Control meets no icvia: key, owner or not; one with no role list at all takes its company\'s divisions and meets them (guard)',
      roleAdminMet.length === 0 && share.meets('icvia:trucking:full', nullAdmin, { owner: false }) && share.meets('icvia:dust:full', nullAdmin, { owner: true }),
      roleAdminMet);
    // The intercompany and dust figures (get_division_figures): money at
    // level 3 and admin only since decision 9, and the quarry figures, whose
    // labor dollars are, so the level they were read at is recorded too, and
    // a fall below it holds them back.
    const figs = (d, roles) => keysFrom(share.keysFor('get_division_figures', { division: d }, { digest: { kind: d } }, { authz: authzAs(roles, 'level3') }));
    const Q3 = { quarry: 'level3' };
    const icFigs = figs('intercompany', I3), dustFigs = figs('dust', D3), ic1Figs = figs('intercompany', { intercompany: 'level1' });
    const quarryFigs = figs('quarry', Q3), quarry1Figs = figs('quarry', { quarry: 'level1' });
    assert('the intercompany, dust and quarry figures record the level they were read at',
      icFigs.some(k => k.key === 'tier:intercompany:full') && dustFigs.some(k => k.key === 'tier:dust:full') && ic1Figs.some(k => k.key === 'tier:intercompany:basic')
        && quarryFigs.some(k => k.key === 'tier:quarry:full') && quarry1Figs.some(k => k.key === 'tier:quarry:basic'),
      [icFigs, dustFigs, ic1Figs, quarryFigs, quarry1Figs].map(l => l.map(k => k.key)));
    for (const [label, keys, was, now, lost] of [
      ['the intercompany figures at level 3, Intercompany dropped to level 2', icFigs, I3, { intercompany: 'level2' }, ['tier:intercompany:full']],
      ['the dust figures at level 3, Dust Control dropped to level 2', dustFigs, D3, { dust: 'level2' }, ['tier:dust:full']],
      ['the quarry figures at level 3 (labor dollars in them), Quarry dropped to level 2', quarryFigs, Q3, { quarry: 'level2' }, ['tier:quarry:full']],
    ]) {
      const before = await one(keys, was, 'level3');
      const after = await one(keys, now, 'level2');
      const gone = unmet(keys, now, 'level2');
      assert(`${label}: shown before, withheld after, by exactly ${lost.join(' and ')}`,
        before === 'shown' && after === 'withheld' && JSON.stringify(gone) === JSON.stringify(lost), [before, after, gone]);
    }
    assert('the intercompany figures at level 1: still shown at level 2 and after a rise to level 3',
      (await one(ic1Figs, { intercompany: 'level2' }, 'level2')) === 'shown' && (await one(ic1Figs, I3, 'level3')) === 'shown');
    assert('  …and so are the quarry figures at level 1',
      (await one(quarry1Figs, { quarry: 'level2' }, 'level2')) === 'shown' && (await one(quarry1Figs, Q3, 'level3')) === 'shown');
    // The other figures not yet audited give the same figures at every level
    // of their division (scripts/test-mathis-turn-sources.js 'figures by
    // level'): a drop from level 3 to level 2 holds none of them back, and
    // losing the division still does.
    const same = [];
    for (const d of ['trucking', 'scheduler', 'fuel_admin']) {
      const keys = await keysOf({ [d]: 'level3' }, 'level3', 'get_division_figures', { division: d });
      same.push(`${d}: ${await one(keys, { [d]: 'level3' }, 'level3')} / ${await one(keys, { [d]: 'level2' }, 'level2')} / ${await one(keys, { turf: 'level3' }, 'level3')} [${keys.map(k => k.key).join(' ')}]`);
    }
    assert('the trucking, scheduler and fuel administration figures read at level 3: shown, still shown after a drop to level 2, withheld once the division goes',
      same.every(x => / shown \/ shown \/ withheld \[/.test(` ${x}`)), same);
    // The quarry figures read through the real tool at level 3: withheld
    // after a drop to level 2 (their labor dollars), and once the division
    // goes.
    {
      const keys = await keysOf(Q3, 'level3', 'get_division_figures', { division: 'quarry' });
      const got = [await one(keys, Q3, 'level3'), await one(keys, { quarry: 'level2' }, 'level2'), await one(keys, { turf: 'level3' }, 'level3')];
      assert('the quarry figures read at level 3: shown, withheld after a drop to level 2 (by exactly tier:quarry:full), withheld once the division goes',
        got.join(' / ') === 'shown / withheld / withheld' && JSON.stringify(unmet(keys, { quarry: 'level2' }, 'level2')) === '["tier:quarry:full"]',
        [got, keys.map(k => k.key)]);
    }
    // The executive roll-up's dust, intercompany and quarry slices carry the
    // same money as those figures do: the level each was read at is recorded, so
    // a fall below it in either division holds the roll-up back, while a
    // fall in a division whose slice is the same at every level does not.
    const EXR = { executive: 'level3', dust: 'level3', intercompany: 'level3', trucking: 'level3', quarry: 'level3' };
    const ex = await keysOf(EXR, 'level3', 'get_division_figures', { division: 'executive' });
    for (const [label, now, lost] of [
      ['access unchanged', EXR, []],
      ['Intercompany dropped to level 1', Object.assign({}, EXR, { intercompany: 'level1' }), ['tier:intercompany:full']],
      ['Dust Control dropped to level 1', Object.assign({}, EXR, { dust: 'level1' }), ['tier:dust:full']],
      ['Quarry dropped to level 2', Object.assign({}, EXR, { quarry: 'level2' }), ['tier:quarry:full']],
      // Intercompany level 3 kept does not stand in for Dust Control's level
      // on the roll-up's dust slice (its money includes lines not billed
      // through Intercompany): only icvia: keys are met through it (guard).
      ['Dust Control dropped to level 2, Intercompany level 3 kept', Object.assign({}, EXR, { dust: 'level2' }), ['tier:dust:full']],
      ['Trucking dropped to level 2', Object.assign({}, EXR, { trucking: 'level2' }), []],
    ]) {
      const got = await one(ex, now, 'level3');
      const gone = unmet(ex, now, 'level3');
      assert(`the executive roll-up read at Executive, Dust Control, Intercompany, Trucking and Quarry level 3, ${label}: ${lost.length ? `withheld, by exactly ${lost.join(' and ')}` : 'shown'}`,
        got === (lost.length ? 'withheld' : 'shown') && JSON.stringify(gone) === JSON.stringify(lost), [got, gone, ex.map(k => k.key)]);
    }
    assert('tier:<division>:<tier> is met at that tier or above and fails closed on anything else (an unknown division or tier, a short or long key)',
      share.meets('tier:dust:full', authzAs({ dust: 'admin' }, 'level3'), { owner: false })
        && share.meets('tier:dust:basic', authzAs({ dust: 'level3' }, 'level3'), { owner: false })
        && !share.meets('tier:dust:full', authzAs({ dust: 'level2' }, 'level2'), { owner: true })
        && !share.meets('tier:moon:full', authzAs({ dust: 'level3' }, 'level3'), { owner: true })
        && !share.meets('tier:dust:level3', authzAs({ dust: 'level3' }, 'level3'), { owner: true })
        && !share.meets('tier:dust', authzAs({ dust: 'level3' }, 'level3'), { owner: true })
        && !share.meets('tier:dust:full:x', authzAs({ dust: 'level3' }, 'level3'), { owner: true }));
  });

  await part('gone and renamed', async () => {
    W.folders = new Map([[52, { id: 52, parent_id: null, owner_id: 8, visibility: 'private', division: null, min_level: 'basic' }]]);
    W.docs = new Map([
      [42, { id: 42, owner_id: 8, visibility: 'private', division: null, min_level: 'basic', folder_id: null }],
      [44, { id: 44, owner_id: OWNER, visibility: 'division', division: 'turf', min_level: 'basic', folder_id: null }],
    ]);
    const TURF2 = { turf: 'level2' };
    assert('a deleted library document does not withhold', (await one([{ ref: 'd1', key: 'lib' }, { ref: 'd1', key: 'doc:41' }], TURF2, 'level2')) === 'shown');
    assert('a deleted library folder does not withhold', (await one([{ ref: 'd1', key: 'lib' }, { ref: 'd1', key: 'lfold:51' }], TURF2, 'level2')) === 'shown');
    assert('a document re-filed beyond the owner withholds', (await one([{ ref: 'd1', key: 'doc:42' }], TURF2, 'level2')) === 'withheld');
    assert('a folder re-filed beyond the owner withholds', (await one([{ ref: 'd1', key: 'lfold:52' }], TURF2, 'level2')) === 'withheld');
    assert('a document still readable does not', (await one([{ ref: 'd1', key: 'doc:44' }], TURF2, 'level2')) === 'shown');
    assert('a job file gone or in the trash does not withhold while the owner holds its division (no file is looked up)',
      (await one([{ ref: 'd1', key: 'v:turf:no-such-file' }], { turf: 'level1' })) === 'shown' && !W.statements.some(s => /project_documents/.test(s.text)));
    assert('  …and losing the division withholds it', (await one([{ ref: 'd1', key: 'v:turf:no-such-file' }], { paving: 'level1' })) === 'withheld');
    assert('a job file id with a colon in it is read whole', (await one([{ ref: 'd1', key: 'v:turf:sample:file:1' }], { turf: 'level1' })) === 'shown');

    share._test.aliases = { datasets: { old_area: 'employee_directory', old_jobs: 'jobs' }, fields: { jobs: { old_cost: 'cost_to_date' }, employee_directory: { old_name: 'name' } },
      parts: { 'crew.roster': 'crew.names' } };
    try {
      const L3 = { turf: 'level3' };
      const renamedField = [{ ref: 'd1', key: 'q:jobs:turf:full', detail: { fields: ['job', 'old_cost'] } }];
      assert('a renamed field with an alias, the tier still held: shown', (await one(renamedField, L3, 'level3')) === 'shown');
      assert('  …after a demotion: withheld', (await one(renamedField, { turf: 'level1' })) === 'withheld');
      const directoryField = [{ ref: 'd1', key: 'q:employee_directory:*:basic', detail: { fields: ['old_name'] } }];
      assert('a renamed field of a company-wide area, with an alias: shown', (await one(directoryField, TURF2, 'level2')) === 'shown');
      assert('a renamed records area, with an alias: shown', (await one([{ ref: 'd1', key: 'q:old_area:*:basic', detail: { fields: ['name'] } }], TURF2, 'level2')) === 'shown');
      assert('a renamed digest part, with an alias: shown', (await one([{ ref: 'd1', key: 'f:turf:basic', detail: { parts: ['jobs.identity', 'crew.roster'] } }], TURF2, 'level2')) === 'shown');
    } finally { share._test.aliases = null; }
    assert('without the alias, a gone field of a company-wide area is withheld (no division to check, default 13)',
      (await one([{ ref: 'd1', key: 'q:employee_directory:*:basic', detail: { fields: ['old_name'] } }], TURF2, 'level2')) === 'withheld');
    assert('a gone company-wide records area with no alias is withheld', (await one([{ ref: 'd1', key: 'q:old_area:*:basic', detail: { fields: [] } }], TURF2, 'level2')) === 'withheld');
    assert('a gone records area of a division the owner still holds at that tier is shown; once lost, withheld',
      (await one([{ ref: 'd1', key: 'q:old_jobs:turf:basic', detail: { fields: ['job'] } }], TURF2, 'level2')) === 'shown'
        && (await one([{ ref: 'd1', key: 'q:old_jobs:turf:basic', detail: { fields: ['job'] } }], { paving: 'level2' }, 'level2')) === 'withheld');
    assert('a gone field of a division area, tier still held: shown (the owner exemption)',
      (await one([{ ref: 'd1', key: 'q:jobs:turf:full', detail: { fields: ['gone_field'] } }], { turf: 'level3' }, 'level3')) === 'shown');
    assert('a digest part no rule knows: shown to the owner while the view is held, withheld once it is not',
      (await one([{ ref: 'd1', key: 'f:turf:basic', detail: { parts: ['jobs.identity', 'odd.part'] } }], TURF2, 'level2')) === 'shown'
        && (await one([{ ref: 'd1', key: 'f:turf:basic', detail: { parts: ['jobs.identity', 'odd.part'] } }], { turf: 'sales' }, 'sales')) === 'withheld');
    assert('dsr: and fld: of a gone records area or field are withheld',
      (await one([{ ref: 'd1', key: 'dsr:old_area' }], TURF2, 'level2')) === 'withheld'
        && (await one([{ ref: 'd1', key: 'fld:jobs:old_cost' }], TURF2, 'level2')) === 'withheld');
    assert('a records area named in a refusal stays shown to its owner while it exists, even one they could not open then',
      (await one([{ ref: 'd1', key: 'dsr:labor' }], { turf: 'level1' })) === 'shown');
    assert('an unknown prefix withholds; so do keys written later (thr:, seed:, file:) until they are read',
      (await one([{ ref: 'd1', key: 'zzz:1' }], TURF2, 'level2')) === 'withheld'
        && (await one([{ ref: 'seed', key: 'thr:12' }], TURF2, 'level2')) === 'withheld'
        && (await one([{ ref: 'd1', key: 'file:12' }], TURF2, 'level2')) === 'withheld');
  });

  // ── 5. A check that cannot be made ───────────────────────────────────────
  section('a check that cannot be made');
  await part('failed checks', async () => {
    conversation([
      { q: 'What did the Turf crews earn?', a: 'Sample Crew 1 earned 4,000.', keys: PAY },
      { q: 'Quote the spec.', a: 'It says 6 inches.', keys: [{ ref: 'd1', key: 'doc:44' }] },
    ]);
    as({ turf: 'level3' }, 'level3');
    // The keys read only: the turn's own write (which names the table too)
    // goes through.
    for (const [label, fail] of [['the keys read', /^\s*SELECT\b[\s\S]*mathis_turn_sources/], ['a live check (the library)', /mathis_library_folders/]]) {
      W.fail = fail;
      const res = await open();
      assert(`${label} failing: GET ?id answers 503 "Could not read that conversation just now."`,
        res.statusCode === 503 && res.body && res.body.error === 'Could not read that conversation just now.' && !res.body.messages, [res.statusCode, res.body]);
      const r = await ask();
      W.fail = null;
      const h = history(r) || [];
      assert('  …the replay sends "(An earlier answer here could not be checked just now.)" for every earlier answer, never "no longer open"',
        h.length === 4 && h[1].content === REPLAY_UNCHECKED && h[3].content === REPLAY_UNCHECKED && h[0].content === 'What did the Turf crews earn?', h);
      assert('  …the turn is still written to the same conversation, and done keeps its id',
        r.write && r.write.values.includes(THREAD) && r.done && r.done.threadId === THREAD && !r.done.threadReset, [r.done, Boolean(r.write)]);
      assert('  …with no earlier answer recorded as given in full', !(r.records || []).some(x => x.ref === 'inh'), r.records);
      assert('  …and the failure is logged', r.logged.some(l => /could not be checked/.test(l)), r.logged);
    }
  });

  await part('answers the keys read did not see', async () => {
    conversation([
      { q: 'Which Turf jobs are open?', a: 'Sample Job 1 and Sample Job 2.', keys: [{ ref: 'scan', key: 'n:turf' }] },
      { q: 'And the next one?', a: 'Sample Job 3.', keys: [{ ref: 'scan', key: 'n:turf' }] },
    ]);
    as({ turf: 'level3' }, 'level3');
    W.hide = new Set([4]);
    let res, r;
    try { res = await open(); r = await ask(); } finally { W.hide = null; }
    assert('an answer the keys read did not see: GET ?id answers 503, never the answer unjudged',
      res.statusCode === 503 && !res.body.messages, [res.statusCode, res.body]);
    const h = history(r) || [];
    assert('  …the replay sends it as "could not be checked", and the answers it saw as they are',
      h.length === 4 && h[1].content === 'Sample Job 1 and Sample Job 2.' && h[3].content === REPLAY_UNCHECKED, h);
    assert('  …and only the answer sent in full is recorded as given', JSON.stringify((r.records || []).filter(x => x.ref === 'inh').map(x => x.key)) === '["inhref:2"]', r.records);
    // The conversation removed between the window read and the keys read
    // (another tab): the keys read sees no message at all.
    conversation([{ q: 'How is Paving doing?', a: 'Sample Paving answer.', tracked: false }]);
    as({ turf: 'level3' }, 'level3');
    W.hide = 'all';
    try { res = await open(); r = await ask(); } finally { W.hide = null; }
    assert('a conversation the keys read no longer finds: GET ?id answers 503, never its answers unjudged',
      res.statusCode === 503 && !res.body.messages, [res.statusCode, res.body]);
    const h2 = history(r) || [];
    assert('  …and the replay sends "could not be checked" in place of each answer', h2.length === 2 && h2[1].content === REPLAY_UNCHECKED, h2);
  });

  await part('answers stored without their keys', async () => {
    // The owner's access mark now, as the question endpoint writes it.
    const markAs = async (roles, role) => {
      as(roles, role);
      conversation([]);
      const r = await ask('Sample question for the mark.');
      return (r.write && r.write.values.find(v => typeof v === 'string' && /^m1:[0-9a-f]{32}$/.test(v))) || null;
    };
    const BOTH = { turf: 'level3', paving: 'level3' };
    const mark = await markAs(BOTH, 'level3');
    assert('the question endpoint writes the owner\'s access mark with its turn, the same for the same access',
      /^m1:/.test(String(mark)) && mark === await markAs(BOTH, 'level3') && mark !== await markAs({ turf: 'level3' }, 'level3'), mark);
    // A preview's answer, first in its conversation: untracked, a turn number, a mark.
    const preview = () => {
      conversation([{ q: 'How is Paving doing?', a: 'Sample Paving answer from a preview.', tracked: false },
        { q: 'Anything else?', a: 'Sample answer from before the ledger.', tracked: false }]);
      W.messages[0].turn_no = W.messages[1].turn_no = 1;
      W.messages[0].access_mark = W.messages[1].access_mark = mark;
    };
    preview();
    as(BOTH, 'level3');
    let res = await open();
    assert('an answer a preview stored, first in its conversation: shown while the owner\'s access is the same',
      res.statusCode === 200 && res.body.messages.every(m => !m.withheld), res.body);
    as({ turf: 'level3' }, 'level3');
    res = await open();
    assert('  …held back once their access has changed (Paving lost)', res.statusCode === 200 && res.body.messages[1].withheld === true
      && res.body.messages[1].content === WITHHELD, res.body.messages);
    assert('  …and an answer after it with neither keys nor mark (an older server) is held back with it',
      res.body.messages[3].withheld === true, res.body.messages);
    const r = await ask();
    const h = history(r) || [];
    assert('  …the replay sends the placeholder in its place', h.length === 4 && h[1].content === REPLAY_WITHHELD && h[3].content === REPLAY_WITHHELD, h);
    preview();
    as(Object.assign({ quarry: 'level1' }, BOTH), 'level3');
    res = await open();
    assert('  …a gain of access holds it back too: the mark cannot tell a gain from a loss', res.body.messages[1].withheld === true, res.body.messages);
    // The one fallback write, after a tracked answer that is still shown.
    conversation([
      { q: 'Which Turf jobs are open?', a: 'Sample Job 1.', keys: [{ ref: 'scan', key: 'n:turf' }] },
      { q: 'How is Paving doing?', a: 'Sample Paving answer kept by the fallback write.', recorded: false, keys: [] },
    ]);
    W.messages[2].access_mark = W.messages[3].access_mark = mark;
    as(BOTH, 'level3');
    res = await open();
    assert('an answer the fallback write kept, after tracked answers: shown while the access is the same', res.body.messages.every(m => !m.withheld), res.body.messages);
    as({ turf: 'level3' }, 'level3');
    res = await open();
    assert('  …held back once it has changed, while the tracked answer before it stays', !res.body.messages[1].withheld && res.body.messages[3].withheld === true, res.body.messages);
    // What is left: an answer from before the ledger, first in its conversation.
    conversation([{ q: 'How is Paving doing?', a: 'Sample Paving answer from before the ledger.', tracked: false }]);
    as({ turf: 'level3' }, 'level3');
    res = await open();
    assert('an answer from before the ledger, first in its conversation, is still shown (nothing records what it read)',
      res.statusCode === 200 && !res.body.messages[1].withheld, res.body.messages);
  });

  // ── 6. Unit checks on the walk and the keys statement ────────────────────
  section('the walk and the keys statement');
  await part('units', async () => {
    if (!P3) { assert('meets, judgeThread and groupRows exist', false); return; }
    const R = { userId: OWNER, companyCode: COMPANY, role: 'level1', divisionRoles: { turf: 'level1' } };
    const v = share.judgeThread([
      { id: 1, role: 'user', turnNo: 1, sourcesRecorded: true, keys: [{ ref: 'ver', key: 'ver:1' }] },
      { id: 2, role: 'assistant', turnNo: 1, sourcesRecorded: true, keys: [{ ref: 'ver', key: 'ver:1' }, { ref: 'scan', key: 'n:paving' }] },
    ], R, { owner: true });
    assert('judgeThread withholds an answer whose key is not met and never a question', v.withheld.has(2) && !v.withheld.has(1) && v.tracked === true, [...v.withheld]);
    assert('meets never judges the markers (a bare marker is not met: callers keep them out)',
      share.meets('ver:1', R, { owner: true }) === false && share.meets('inhref:2', R, { owner: true }) === false);
    const rows = share.groupRows([{ id: '5', role: 'assistant', turn_no: 3, sources_recorded: true, ref: 'd1', source_key: 'q:jobs:turf:basic', fields: '["job"]', parts: null },
      { id: '5', role: 'assistant', turn_no: 3, sources_recorded: true, ref: 'ver', source_key: 'ver:1', fields: null, parts: null },
      { id: '4', role: 'user', turn_no: 3, sources_recorded: true, ref: null, source_key: null }, { id: 'x', role: 'user' }]);
    assert('groupRows: one message per id, in id order, keys with their fields (JSON text read too), a keyless message kept, a bad id dropped',
      rows.length === 2 && rows[0].id === 4 && rows[0].keys.length === 0 && rows[1].keys.length === 2 && rows[1].keys[0].detail.fields[0] === 'job', rows);
    assert('groupRows keeps each message\'s access mark',
      share.groupRows([{ id: '6', role: 'assistant', turn_no: 1, sources_recorded: false, access_mark: 'm1:abc', ref: null, source_key: null }])[0].accessMark === 'm1:abc');
    const live = { docs: { readable: new Set(), gone: new Set([41]) }, folders: { readable: new Set(), gone: new Set([51]) }, files: new Set(['turf:12']) };
    const T1 = { userId: 8, companyCode: COMPANY, role: 'level1', divisionRoles: { turf: 'level1' } };
    assert('a deleted library document or folder counts for the owner only, never for anyone else',
      share.meets('doc:41', T1, { owner: true, live }) && !share.meets('doc:41', T1, { owner: false, live })
        && share.meets('lfold:51', T1, { owner: true, live }) && !share.meets('lfold:51', T1, { owner: false, live }));
    assert('a job file: anyone else needs it still there (P4\'s check), the owner only the division',
      share.meets('v:turf:12', T1, { owner: false, live }) && !share.meets('v:turf:13', T1, { owner: false, live })
        && !share.meets('v:turf:12', T1, { owner: false, live: null }) && share.meets('v:turf:13', T1, { owner: true, live: null }));
    const card3 = share.cardKeys(SAMPLE_CARD, authzAs({ paving: 'level3' }, 'level3')).find(k => k.key.startsWith('card:'));
    assert('a change card is met at its level or above, never below, off its division, or for a kind or level not known',
      card3 && share.meets(card3, authzAs({ paving: 'level3' }, 'level3'), { owner: true }) && share.meets(card3, authzAs({ paving: 'admin' }, 'admin'), { owner: true })
        && !share.meets(card3, authzAs({ paving: 'level1' }, 'level1'), { owner: true }) && !share.meets(card3, authzAs({ turf: 'level3' }, 'level3'), { owner: true })
        && !share.meets({ key: 'card:po.nothing:paving:level3', detail: {} }, authzAs({ paving: 'level3' }, 'level3'), { owner: true })
        && !share.meets({ key: 'card:po.create:paving:chief', detail: {} }, authzAs({ paving: 'level3' }, 'level3'), { owner: true })
        && !share.meets({ key: 'card:po.create:paving', detail: {} }, authzAs({ paving: 'level3' }, 'level3'), { owner: true }), card3);
    assert('  …and a tagged line it showed that the level no longer sees is not met',
      !share.meets({ key: card3.key, detail: { parts: ['no_such_tag'] } }, authzAs({ paving: 'level3' }, 'level3'), { owner: true }));
    const legacy = [{ id: 1, role: 'user', turnNo: null, sourcesRecorded: false, keys: [] }, { id: 2, role: 'assistant', turnNo: null, sourcesRecorded: false, keys: [] }];
    assert('an untracked answer is never shown to anyone but its owner', share.judgeThread(legacy, T1, { owner: false }).withheld.has(2)
      && !share.judgeThread(legacy, T1, { owner: true }).withheld.has(2));
    const none = { withheld: new Set(), ids: new Set(), tracked: false };
    assert('answerState: an answer with an id the keys read did not see is unchecked, tracked conversation or not; one with no id follows the conversation',
      share.answerState(none, '9') === 'unchecked' && share.answerState(none, 9) === 'unchecked' && share.answerState(none, undefined) === 'shown'
        && share.answerState({ withheld: new Set(), ids: new Set(), tracked: true }, undefined) === 'unchecked');
    conversation([{ q: 'Sample question', a: 'Sample answer.', keys: [{ ref: 'scan', key: 'n:turf' }] }]);
    as({ turf: 'level1' });
    await open();
    const st = W.statements.find(s => /mathis_turn_sources/.test(s.text));
    assert('the keys statement reads no content and no whole detail, only its fields and parts, joined back to the owner check',
      st && !/\bcontent\b/.test(st.text) && !/s\.detail\s*(,|AS|FROM)/.test(st.text) && /detail->'fields'/.test(st.text) && /m\.access_mark/.test(st.text)
        && /JOIN mathis_threads t/.test(st.text) && st.values.includes(COMPANY) && st.values.includes(OWNER), st && st.text);
  });

  // ── 7. The registry snapshot ─────────────────────────────────────────────
  section('every name a key can carry is kept or aliased');
  await part('snapshot', async () => {
    const aliases = share.ALIASES;
    assert('api/lib/mathis-share.js has an ALIASES table for records areas, fields and digest parts',
      Boolean(aliases && aliases.datasets && aliases.fields && aliases.parts), aliases);
    const table = aliases || { datasets: {}, fields: {}, parts: {} };
    const follow = (map, n) => { let c = n; for (let i = 0; i < 8 && map && Object.prototype.hasOwnProperty.call(map, c); i++) c = map[c]; return c; };
    const lostFrom = snap => {
      const lost = [];
      for (const [ds, fields] of Object.entries(snap.datasets || {})) {
        const now = data.registry.get(follow(table.datasets, ds));
        if (!now) { lost.push(`dataset ${ds}`); continue; }
        for (const f of fields) if (!now.fields[follow((table.fields || {})[now.key], f)]) lost.push(`field ${ds}.${f}`);
      }
      for (const p of snap.parts || []) if (!(share.DIGEST_PARTS || {})[follow(table.parts, p)]) lost.push(`part ${p}`);
      return lost;
    };
    const lost = lostFrom(SNAPSHOT);
    assert(`every records area (${Object.keys(SNAPSHOT.datasets).length}), field and digest part in the snapshot is still there or has an ALIASES entry`,
      Object.keys(SNAPSHOT.datasets).length >= 41 && lost.length === 0, lost);
    const planted = lostFrom({ datasets: { jobs: ['job', 'sample_removed_field'], sample_removed_area: ['sample_field'] }, parts: ['sample.removed'] });
    assert('…and the check catches a records area, a field and a part removed without an alias',
      JSON.stringify(planted) === JSON.stringify(['field jobs.sample_removed_field', 'dataset sample_removed_area', 'part sample.removed']), planted);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
