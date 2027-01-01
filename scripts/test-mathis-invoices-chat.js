#!/usr/bin/env node
'use strict';
/**
 * "What have we invoiced on <a job>?" — the whole Mathis conversation.
 *
 * Run: node scripts/test-mathis-invoices-chat.js
 *
 * The owner's screenshot (2026-12-21): asked "what are our invoiced amounts
 * on the <a tennis court job> project", Mathis said the records had "no
 * invoicing … no accounts-receivable side" and named an internal dataset
 * ("po_deliveries"), while the job's card keeps every invoice. Held here,
 * through the real endpoint with a scripted model:
 *
 *   1. A Turf level 1 login: the model is offered job invoices, reads them,
 *      and is handed every invoice row and the total; the browser draws the
 *      rows under the pages' words (Date, Invoice #, Amount, Note).
 *   2. The prompt: plain words only — never a dataset, field, tool or column
 *      id — a job's billing is always kept (never "not tracked"), invoices on
 *      purchase orders are suppliers' bills, the invoice example, and still
 *      never a price for reading plan sheets.
 *   3. The Turf sales level: refused in plain words; no invoice number, note
 *      or total reaches the model or the browser.
 *   4. A Paving-only login asking for the Turf job: none of Turf's invoices,
 *      and Turf never named.
 *
 * No database, no network, no model: the driver and the SDK are replaced in
 * the require cache.
 */

const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'sk-ant-test';
process.env.DATABASE_URL      = process.env.DATABASE_URL      || 'postgres://test/test';
process.env.JWT_SECRET        = process.env.JWT_SECRET        || 'test-secret-for-mathis-invoices';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const J = x => JSON.stringify(x);

const jwt = require('jsonwebtoken');
const COMPANY = 'FC';
const USER_ID = 7;

// ── Fixtures: invented jobs, round figures ────────────────────────────────
const SECRET_NUMBER = 'INV-ZEPHYR-1001';
const SECRET_NOTE = 'Zephyr progress billing';
const TURF = {
  t1: { id: 't1', 'project-name': 'Maple Ridge Tennis Courts', 'job-number': 'T-100', status: 'In Progress',
        'contract-amount': '100000', 'revised-amount': '120000', retention: '10', bidItems: [],
        invoices: [
          { id: 'i1', date: '2026-03-15', amount: '40000', number: SECRET_NUMBER, note: SECRET_NOTE },
          { id: 'i2', date: '2026-09-30', amount: '60000', number: 'INV-1002', note: 'Progress 2' },
          { id: 'i3', date: '2026-10-20', amount: '-5000', number: 'CR-7', note: 'Credit for punch list' },
        ] },
  t2: { id: 't2', 'project-name': 'Cedar Run Fields', 'job-number': 'T-101', status: 'In Progress', 'contract-amount': '80000', bidItems: [] },
};
const PAVING = {
  p1: { id: 'p1', 'project-name': 'Willow Creek Lot', 'job-number': 'P-200', status: 'In Progress', 'contract-amount': '200000', bidItems: [],
        invoices: [{ id: 'v1', date: '2026-07-01', amount: '50000', number: 'PV-1', note: 'Paving progress' }] },
};
const BLOBS = {
  fct_projects_index: { ids: Object.keys(TURF) },
  fct_paving_projects_index: { ids: Object.keys(PAVING) },
};

// ── The stubbed database ──────────────────────────────────────────────────
let dbOpts = {};
function makeSql() {
  return (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    const o = dbOpts;
    if (/FROM users u JOIN companies c/.test(text)) {
      return Promise.resolve([{
        division_roles: o.divisionRoles, divisions: null, role: 'level1',
        is_platform_admin: false, company_code: COMPANY, allowed_divisions: null,
      }]);
    }
    if (/INSERT INTO mathis_usage/.test(text)) return Promise.resolve([{ turns: 1 }]);
    if (/INSERT INTO mathis_threads/.test(text)) return Promise.resolve([{ id: 501 }]);
    if (/SELECT id FROM mathis_threads/.test(text)) return Promise.resolve([]);
    if (/FROM mathis_messages/.test(text)) return Promise.resolve([]);
    if (/INSERT INTO mathis_messages|UPDATE mathis_threads|INSERT INTO mathis_gaps/.test(text)) return Promise.resolve([]);
    if (/SELECT value FROM app_data/.test(text)) {
      const key = String(values[0] || '');
      if (!key.startsWith(`${COMPANY}:`)) return Promise.resolve([]);
      const bare = key.slice(COMPANY.length + 1);
      return Promise.resolve(bare in BLOBS ? [{ value: BLOBS[bare] }] : []);
    }
    if (/SELECT key, value FROM app_data/.test(text)) {
      const keys = values[0] || [];
      return Promise.resolve(keys.map(k => {
        const s = String(k);
        const pv = s.split('fct_paving_project_')[1];
        if (pv !== undefined) return PAVING[pv] ? { key: k, value: PAVING[pv] } : null;
        const tf = s.split('fct_project_')[1];
        return TURF[tf] ? { key: k, value: TURF[tf] } : null;
      }).filter(Boolean));
    }
    return Promise.resolve([]);
  };
}
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = {
  id: neonPath, filename: neonPath, loaded: true,
  exports: { neon: () => (...args) => makeSql()(...args) },
};

// ── The stubbed model ─────────────────────────────────────────────────────
const modelCalls = [];
let modelScript = null;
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
      const i = modelCalls.length;
      modelCalls.push(JSON.parse(JSON.stringify(body)));
      const turn = (modelScript && modelScript[i]) || { text: 'Here it is.', stop: 'end_turn' };
      const gen = modelEvents(turn);
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
const sdkPath = require.resolve('@anthropic-ai/sdk');
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const askApi = require(root('api/ai/mathis.js'));

// ── Calling the endpoint ──────────────────────────────────────────────────
function tokenFor(roles) {
  return jwt.sign({ userId: USER_ID, username: 'tester', companyCode: COMPANY, role: 'level1',
    divisionRoles: roles, isPlatformAdmin: false }, process.env.JWT_SECRET);
}
function mkRes() {
  const res = { statusCode: null, body: null, headers: {}, raw: '' };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.writeHead = (c, h) => { res.statusCode = c; Object.assign(res.headers, h || {}); return res; };
  res.write = chunk => { res.raw += String(chunk); return true; };
  res.end = () => res;
  return res;
}
async function ask(body, { roles, script = null } = {}) {
  dbOpts = { divisionRoles: roles };
  modelCalls.length = 0;
  modelScript = script;
  const res = mkRes();
  const realError = console.error;
  console.error = () => {};
  try { await askApi({ method: 'POST', headers: { authorization: `Bearer ${tokenFor(roles)}` }, body, query: {} }, res); }
  finally { modelScript = null; console.error = realError; }
  return res;
}
const toolDef = name => ((modelCalls[0] && modelCalls[0].tools) || []).find(t => t.name === name) || null;
function resultsSent() {
  const msgs = (modelCalls[1] && modelCalls[1].messages) || [];
  const last = msgs[msgs.length - 1];
  return last && Array.isArray(last.content) ? last.content.filter(b => b && b.type === 'tool_result') : [];
}
const resultText = r => (typeof r.content === 'string' ? r.content : J(r.content));

const QUESTION = 'what are our invoiced amounts on the maple ridge tennis court project';
const INVOICE_READ = job => [
  { tools: [{ name: 'query_data', input: {
    dataset: 'job_invoices', filters: [{ field: 'job', op: 'eq', value: job }],
    columns: ['date', 'invoice_number', 'amount', 'note'], show: 'answer' } }], stop: 'tool_use' },
  { text: 'Maple Ridge Tennis Courts has invoiced $95,000 to date.', stop: 'end_turn' },
];
// An id the model or the browser must never be handed in plain text: a word
// joined to another by an underscore (field and dataset ids), outside the
// query's own echo of what was asked for.
const UNDERSCORE_ID = /\b[a-z]+_[a-z][a-z_]*\b/;

(async () => {

// ── 1. A Turf level 1 login asks ──────────────────────────────────────────
console.log('\n══════════ 1. Turf level 1: what have we invoiced ══════════');
{
  const res = await ask({ message: QUESTION, division: 'turf', renders: ['query'] },
    { roles: { turf: 'level1' }, script: INVOICE_READ('Maple Ridge Tennis Courts') });
  const def = toolDef('query_data');
  const en = def && def.input_schema.properties.dataset.enum;
  assert('the model is offered job invoices, and told what they are',
    !!def && en.includes('job_invoices') && /What a job billed its owner is job_invoices/.test(def.description), J(en));
  const sent = resultsSent();
  const text = sent.length ? resultText(sent[0]) : '';
  let got = null;
  try { got = JSON.parse(text); } catch (e) { got = null; }
  const rows = (got && got.rows) || [];
  assert('the read succeeds and the model is handed every invoice row, newest first',
    sent.length === 1 && !sent[0].is_error && rows.length === 3
      && J(rows.map(r => [r.date, r.invoice_number, r.amount])) === J([['2026-10-20', 'CR-7', -5000], ['2026-09-30', 'INV-1002', 60000], ['2026-03-15', SECRET_NUMBER, 40000]]),
    text.slice(0, 500));
  assert('  with the total of what the job has invoiced', got && got.totals && got.totals.amount === 95000, J(got && got.totals));
  assert('  and the limits: no invoices is "no invoices yet", never untracked; a PO\'s invoices are suppliers\' bills',
    /no invoices yet/.test(text) && /Never say a job's billing or invoicing is not tracked/.test(text) && /SUPPLIERS billed the company/.test(text));
  const b = res.body || {};
  // T1: a read the user did not ask to see is kept under the answer on
  // request (onDemand), not drawn; the rows are the same.
  const d = (b.digests || []).concat(b.onDemand || [])[0] || {};
  assert('the browser is sent the invoice rows under the pages\' words (kept to open on request)',
    res.statusCode === 200 && d.kind === 'query' && d.label === 'Job invoices' && (d.rows || []).length === 3
      && J((d.columns || []).map(c => c.label)) === J(['Date', 'Invoice #', 'Amount', 'Note']), J({ status: res.statusCode, cols: d.columns, label: d.label }));
  assert('  with the same total', d.totals && d.totals.amount === 95000, J(d.totals));
  assert('  and the reply the model wrote', /invoiced \$95,000 to date/.test(b.answer || ''), J(b).slice(0, 300));
  const reasons = J([(d.excludedDivisions || []).map(e => e.reason), d.unreadable || [], d.notCovered || []]);
  assert('  no reason or note shown names an internal id', !UNDERSCORE_ID.test(reasons), reasons);
}

// ── 2. The prompt ─────────────────────────────────────────────────────────
console.log('\n══════════ 2. the prompt ══════════');
{
  const SYSTEM = askApi.SYSTEM;
  const sys = J((modelCalls[0] && modelCalls[0].system) || '');
  assert('the prompt the model is sent is the one checked here', sys.includes('Never write a dataset, field, tool or column id'));
  assert('plain words only: never a dataset, field, tool or column id, nothing joined by underscores',
    /Write in plain words, as the pages name things\. Never write a dataset, field, tool or column id/.test(SYSTEM)
      && /no words joined by underscores/.test(SYSTEM));
  assert('  and when something is not available, one plain line, without listing what a record holds',
    /When something is not available, say so in one plain line, without listing what a record holds/.test(SYSTEM));
  assert('a job\'s billing is always kept: never "not tracked", a job with none has no invoices yet',
    /Every job keeps what it billed its owner, invoice by invoice/.test(SYSTEM)
      && /Never say a job's billing or invoicing is not tracked or not kept: a job with none has no invoices yet\./.test(SYSTEM));
  assert('invoices on purchase orders are what suppliers billed, never what a job billed',
    /Invoices on purchase orders are what suppliers billed the company, never what a job billed\./.test(SYSTEM));
  assert('the example: invoiced amounts on a job read its invoices, then invoiced to date and how many, in words (T1)',
    /"What are our invoiced amounts on <a job>\?" — query_data on job_invoices, filtered to that job/.test(SYSTEM)
      && /Then what the job has invoiced to date \(the list's total\) and how many invoices, in a line or two\./.test(SYSTEM));
  assert('still never a price for reading plan sheets',
    /Never quote what reading plan sheets costs, or any price, estimate or limit for reading them/.test(SYSTEM));
  assert('the prompt names no division', !/\b(turf|paving|kiewit|mansio|trucking)\b/i.test(SYSTEM),
    (SYSTEM.match(/.{30}\b(turf|paving|kiewit|mansio|trucking)\b.{30}/i) || [''])[0]);
}

// ── 3. The Turf sales level ───────────────────────────────────────────────
console.log('\n══════════ 3. Turf sales ══════════');
{
  const res = await ask({ message: QUESTION, division: 'turf', renders: ['query'] },
    { roles: { turf: 'sales' }, script: INVOICE_READ('Maple Ridge Tennis Courts') });
  const def = toolDef('query_data');
  assert('job invoices are not offered to the sales level', !!def && !def.input_schema.properties.dataset.enum.includes('job_invoices'),
    def && J(def.input_schema.properties.dataset.enum));
  const sent = resultsSent();
  const text = sent.length ? resultText(sent[0]) : '';
  assert('asked for anyway, the read is refused', sent.length === 1 && (sent[0].is_error || /"error"/.test(text)) && !/"rows":\[\{/.test(text), text.slice(0, 300));
  const everything = J(modelCalls) + J(res.body) + res.raw;
  assert('no invoice number, note or total reaches the model or the browser',
    !everything.includes(SECRET_NUMBER) && !everything.includes(SECRET_NOTE) && !everything.includes('95000') && !everything.includes('INV-1002'),
    (everything.match(/.{40}(INV-|95000|Zephyr).{40}/) || [''])[0]);
}

// ── 4. A Paving-only login ────────────────────────────────────────────────
console.log('\n══════════ 4. a Paving-only login ══════════');
{
  const res = await ask({ message: QUESTION, division: 'paving', renders: ['query'] },
    { roles: { paving: 'level3' }, script: INVOICE_READ('Maple Ridge Tennis Courts') });
  const def = toolDef('query_data');
  assert('job invoices are offered (its own division\'s)', !!def && def.input_schema.properties.dataset.enum.includes('job_invoices'));
  const sent = resultsSent();
  const text = sent.length ? resultText(sent[0]) : '';
  let got = null;
  try { got = JSON.parse(text); } catch (e) { got = null; }
  assert('the Turf job matches no job it can read: an empty answer that says so — never "no invoices yet" for that job',
    sent.length === 1 && got && got.rows.length === 0 && J(got.unmatchedJobs) === J(['Maple Ridge Tennis Courts'])
      && got.limits.some(l => /never say the job has no rows \(no invoices/.test(l) && /never say the job does not exist/.test(l)), text.slice(0, 300));
  const everything = J(modelCalls.map(c => ({ tools: c.tools, messages: c.messages }))) + J(res.body) + res.raw;
  assert('none of Turf\'s invoices reach the model or the browser',
    !everything.includes(SECRET_NUMBER) && !everything.includes(SECRET_NOTE) && !everything.includes('INV-1002') && !everything.includes('Cedar Run'),
    (everything.match(/.{40}(INV-|Zephyr|Cedar Run).{40}/) || [''])[0]);
  assert('  and Turf is never named', !/Turf/.test(everything), (everything.match(/.{40}Turf.{40}/) || [''])[0]);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
