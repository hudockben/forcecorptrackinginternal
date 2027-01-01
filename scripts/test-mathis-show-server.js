#!/usr/bin/env node
'use strict';
/**
 * Mathis answers what was asked, and only that — the server's half.
 *
 * Run: node scripts/test-mathis-show-server.js
 *
 * The owner's words, from three answers on the Mathis page (2026-12-16):
 * "just show them what they ask for instead of producing a ton more info than
 * they asked"; asked which jobs are projected to finish over budget, Mathis
 * drew every read it made on the way (all the jobs, a summary by group, then
 * the answer) — "users will only want to see the info they ask for"; asked
 * for a job's contract files, it drew a jobs table, four more sections and
 * fourteen files — "i just want to view the contract files ... a link to view
 * those contracts or view in the prompt is great as well".
 *
 * What is held here:
 *   1. A read the model makes only to find something (show 'check') reaches
 *      the browser as a lookup — SSE event 'lookup', JSON `lookups` — never
 *      as figures. Since the owner's "i dont want the dataset to show
 *      everytime mathis works through it unless its requested" (2026-12-31,
 *      T1), the read an answer is built from (show 'answer') is not drawn
 *      either, for a widget that claims 'ondemand' (m39): SSE 'ondemand',
 *      JSON `onDemand`, never figures, digests or digest. A widget that does
 *      not claim it (every copy open from before m39) is sent that read as
 *      figures, drawn as before, and only the answer (RS1). Show "table"
 *      (the user asked to see rows) is drawn as figures. The model still
 *      gets every result.
 *   2. A job search that matched nothing is always a lookup, names the
 *      closest job names this caller can read, and never says the job does
 *      not exist.
 *   3. A file list's links go to the browser and never to the model; where
 *      the model may read a job file it is handed the file's id instead.
 *   4. read_job_document is offered only where the widget can draw it and
 *      only for divisions this login may open files in, and refuses any
 *      other division whatever the model sends.
 *   5. A digest of a job search carries only those jobs' orders, machines,
 *      crew and files — no catalogue, no rosters.
 *   6. A job with no priced bid lines has no budget: bid and variance null,
 *      and the division's variance counts only jobs that have one, with
 *      those jobs' own cost beside it (actualBudgeted) and a limit saying
 *      bid minus actual is not the variance.
 *   7. The prompt says all of this, and names no division.
 *   7b. Only a widget that claims 'open' is told a file opens from its name;
 *      the widgets of a565cff and c870d08 (renders query, library) draw the
 *      name as plain text and are told to point at the Documents tab.
 *   7c. A misspelt job name the model asks again with is no mathis_gaps row.
 *
 * No database, no network, no model: the driver and the SDK are replaced in
 * the require cache, and the vault's storage and readers are stubs.
 */

const path = require('path');
const fs = require('fs');
const root = p => path.resolve(__dirname, '..', p);

process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'sk-ant-test';
process.env.DATABASE_URL      = process.env.DATABASE_URL      || 'postgres://test/test';
process.env.JWT_SECRET        = process.env.JWT_SECRET        || 'test-secret-for-mathis-show';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}
const has = (o, k) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, k);

const jwt = require('jsonwebtoken');
const COMPANY = 'FC';
const USER_ID = 7;

// ── Fixtures ──────────────────────────────────────────────────────────────
// Three paving jobs. Atwood is priced; Moon is priced and over its budget;
// Hilltop has no priced bid line at all, so it has no budget.
const PROJECTS = {
  p1: { id: 'p1', 'project-name': 'Atwood Borough', 'job-number': '26040', status: 'In Progress', 'contract-amount': '123894',
        bidItems: [{ cost_code: '2100', sub_code: 'A', quantity: 100, unit_cost: 1000, description: 'Base repair' }],
        assigned_employees: ['R. Diaz'], assigned_equipment: ['Roller 3'] },
  p2: { id: 'p2', 'project-name': 'Moon Township', 'job-number': '26004', status: 'In Progress', 'contract-amount': '90000',
        bidItems: [{ cost_code: '2100', sub_code: 'B', quantity: 50, unit_cost: 900 }],
        assigned_employees: ['M. Poole'], assigned_equipment: ['Paver 1'] },
  p3: { id: 'p3', 'project-name': 'Hilltop Courts', 'job-number': '26077', status: 'In Progress', 'contract-amount': '40000',
        bidItems: [], assigned_employees: [], assigned_equipment: [] },
};
const IDS = ['p1', 'p2', 'p3'];
const COST = [
  { project_id: 'p1', cost_code: '2100', sub_code: 'A', actual: 30000, range_actual: 0, range_rows: 0, rqty: 30 },
  { project_id: 'p2', cost_code: '2100', sub_code: 'B', actual: 52000, range_actual: 0, range_rows: 0, rqty: 40 },
  { project_id: 'p3', cost_code: '9000', sub_code: '', actual: 12000, range_actual: 0, range_rows: 0, rqty: 0 },
];
const PURCHASE_ORDERS = [
  { id: 'po1', po_number: 'PO-1', project_id: 'p1', supplier: 'Fisher Quarry', status: 'Open', title: 'Stone', lines: [{ qty: 10, unit_cost: 10, tax: 0 }] },
  { id: 'po2', po_number: 'PO-2', project_id: 'p2', supplier: 'Keystone Steel', status: 'Open', title: 'Rail', lines: [{ qty: 1, unit_cost: 500, tax: 0 }] },
  { id: 'po3', po_number: 'PO-3', project_id: 'p9', supplier: 'Elsewhere Inc', status: 'Open', title: 'Tack', lines: [{ qty: 3, unit_cost: 100, tax: 0 }] },
];
const LISTS = {
  employees: [{ name: 'R. Diaz', job_class: 'Operator', prevailing_rate: 61.25, non_prevailing_rate: 40 }, { name: 'M. Poole' }, { name: 'Z. Nobody' }],
  equipment: [{ name: 'Roller 3', unit_cost: 110 }, { name: 'Paver 1', unit_cost: 225 }, { name: 'Broom 9', unit_cost: 40 }],
};
const COST_ROWS = [{ cost_code: '2100', sub_code: 'A', description: 'Base repair', quantity: 100, bid_item_cost: 1000, status: 'Active' }];
const BLOBS = {
  fct_paving_projects_index: { ids: IDS },
  fct_purchase_orders_paving: PURCHASE_ORDERS,
  'fct_purchase_orders:paving': PURCHASE_ORDERS,
  fct_paving_lists: LISTS,
  fct_paving_cost_rows: COST_ROWS,
};
// The vault: Atwood's contract and a photo, Moon's contract, a General file.
const DOCS = [
  { id: 'doc-a1', doc_id: 'doc-a1', division: 'paving', project_id: 'p1', filename: 'Atwood contract.pdf', content_type: 'application/pdf',
    size_bytes: 2048, uploaded_by: 'jsmith', uploaded_at: '2026-11-02', uploaded: '2026-11-02', folders: 'Contract', on_po: false, storage_key: 'co/FC/a1.pdf', deleted_at: null },
  { id: 'doc-a2', doc_id: 'doc-a2', division: 'paving', project_id: 'p1', filename: 'Atwood photo.jpg', content_type: 'image/jpeg',
    size_bytes: 1024, uploaded_by: 'jsmith', uploaded_at: '2026-11-03', uploaded: '2026-11-03', folders: 'Photos', on_po: false, storage_key: 'co/FC/a2.jpg', deleted_at: null },
  { id: 'doc-m1', doc_id: 'doc-m1', division: 'paving', project_id: 'p2', filename: 'Moon contract.pdf', content_type: 'application/pdf',
    size_bytes: 4096, uploaded_by: 'mpoole', uploaded_at: '2026-11-04', uploaded: '2026-11-04', folders: 'Contract', on_po: false, storage_key: 'co/FC/m1.pdf', deleted_at: null },
  { id: 'doc-g1', doc_id: 'doc-g1', division: 'paving', project_id: null, filename: 'Shop insurance.pdf', content_type: 'application/pdf',
    size_bytes: 512, uploaded_by: 'jsmith', uploaded_at: '2026-10-01', uploaded: '2026-10-01', folders: null, on_po: false, storage_key: 'co/FC/g1.pdf', deleted_at: null },
];

// ── The stubbed database ──────────────────────────────────────────────────
let statements = [];
let dbOpts = {};
function makeSql() {
  return (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    statements.push({ text, values });
    const o = dbOpts;
    if (/FROM users u JOIN companies c/.test(text)) {
      return Promise.resolve([{
        division_roles: o.divisionRoles || { paving: 'level3' }, divisions: null, role: 'level2',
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
        if (s.startsWith(`${COMPANY}:`) && s.slice(COMPANY.length + 1) in BLOBS) return { key: k, value: BLOBS[s.slice(COMPANY.length + 1)] };
        const id = s.split('fct_paving_project_')[1];
        return PROJECTS[id] ? { key: k, value: PROJECTS[id] } : null;
      }).filter(Boolean));
    }
    if (/FROM daily_tracking/.test(text)) {
      const ids = new Set((values[2] || []).map(String));
      return Promise.resolve(COST.filter(r => !ids.size || ids.has(r.project_id)));
    }
    if (/FROM project_documents/.test(text)) {
      // The Download button's gate: one file by id, company AND division.
      if (/SELECT id, filename, content_type, storage_key, deleted_at/.test(text)) {
        const [id, co, div] = values;
        return Promise.resolve(DOCS.filter(d => d.id === id && co === COMPANY && d.division === div));
      }
      // A job digest's documents, narrowed or not.
      if (/project_id = ANY/.test(text)) {
        const ids = new Set((values.find(Array.isArray) || []).map(String));
        return Promise.resolve(DOCS.filter(d => ids.has(String(d.project_id))));
      }
      return Promise.resolve(DOCS.slice());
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

const askApi  = require(root('api/ai/mathis.js'));
const tools_  = require(root('api/lib/mathis-tools.js'));
const digests = require(root('api/lib/mathis-digests.js'));
const mctx    = require(root('api/lib/mathis-context.js'));
const data    = require(root('api/lib/mathis-data'));
let vault = null;
try { vault = require(root('api/lib/mathis-vault.js')); } catch (e) { vault = null; }

// The vault's reach outside this process, replaced: storage, the download,
// the text reader. Nothing leaves the machine.
const fetched = [];
if (vault) {
  vault._deps.storage = () => ({ isConfigured: () => true, presignDownload: key => `https://storage.invalid/${key}` });
  vault._deps.fetch = async url => {
    fetched.push(url);
    const buf = Buffer.from('%PDF-1.4 stub');
    return { ok: true, status: 200, headers: { get: () => String(buf.length) }, arrayBuffer: async () => buf };
  };
  vault._deps.docText = () => ({
    typeFromName: name => (/\.pdf$/i.test(String(name)) ? { kind: 'pdf', contentType: 'application/pdf' } : { error: 'unsupported' }),
    detectType: () => ({ kind: 'pdf', contentType: 'application/pdf' }),
    extractText: async () => ({ pageCount: 2, pages: [
      { page: 1, text: 'AGREEMENT between the Owner and the Contractor.' },
      { page: 2, text: 'Liquidated damages: $500 per calendar day.' },
    ] }),
  });
}

// ── Calling the endpoint ──────────────────────────────────────────────────
function tokenFor(roles) {
  return jwt.sign({ userId: USER_ID, username: 'jsmith', companyCode: COMPANY, role: 'level2',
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
async function ask(body, { roles = { paving: 'level3' }, script = null, sse = false } = {}) {
  dbOpts = { divisionRoles: roles };
  statements = [];
  modelCalls.length = 0;
  modelScript = script;
  const headers = { authorization: `Bearer ${tokenFor(roles)}` };
  if (sse) headers.accept = 'text/event-stream';
  const res = mkRes();
  try { await askApi({ method: 'POST', headers, body, query: {} }, res); }
  finally { modelScript = null; }
  return res;
}
const offered = () => ((modelCalls[0] && modelCalls[0].tools) || []).map(t => t.name);
const toolDef = name => ((modelCalls[0] && modelCalls[0].tools) || []).find(t => t.name === name) || null;
// The tool_results the model was handed after the first call.
function resultsSent() {
  const msgs = (modelCalls[1] && modelCalls[1].messages) || [];
  const last = msgs[msgs.length - 1];
  return last && Array.isArray(last.content) ? last.content.filter(b => b && b.type === 'tool_result') : [];
}
const resultText = r => (typeof r.content === 'string' ? r.content : JSON.stringify(r.content));

/**
 * The event-stream reader of a widget written before lookups existed (the
 * mathis.js of a565cff and the one before it): each frame's event and data
 * lines, and only step, text, figures, error and done acted on. Anything else
 * falls through unread — which is exactly what an older open tab does.
 */
function oldWidgetFrames(raw) {
  const seen = { figures: [], text: '', steps: [], done: null, error: null };
  for (const frame of String(raw).split('\n\n')) {
    if (!frame.trim()) continue;
    let ev = 'message', data = '';
    frame.split('\n').forEach(line => {
      if (line.indexOf('event:') === 0) ev = line.slice(6).trim();
      else if (line.indexOf('data:') === 0) data += line.slice(5).trim();
    });
    let parsed = null;
    try { parsed = JSON.parse(data); } catch (e) { continue; }
    if (ev === 'step' && parsed) seen.steps.push(parsed.label);
    else if (ev === 'text' && parsed) seen.text += parsed.text || '';
    else if (ev === 'figures' && parsed) seen.figures.push(parsed);
    else if (ev === 'error') seen.error = parsed;
    else if (ev === 'done') seen.done = parsed;
  }
  return seen;
}
const sseEvents = raw => String(raw).split('\n\n').filter(Boolean).map(f => (/^event: (.+)$/m.exec(f) || [])[1]);

const WIDGET = ['query', 'library'];
// The current widget's claim that it keeps a read on request (m39).
const KEEPS = WIDGET.concat(['ondemand']);
// Two reads in one turn: one only to find the job's exact name, one that answers.
const CHECK_THEN_ANSWER = [
  { tools: [
    { name: 'query_data', input: { dataset: 'jobs', columns: ['job', 'job_number'], show: 'check' } },
    { name: 'query_data', input: { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Atwood Borough' }], columns: ['job', 'contract'], show: 'answer' } },
  ], stop: 'tool_use' },
  { text: 'Atwood Borough\'s contract is in the table.', stop: 'end_turn' },
];

(async () => {

// ── 1. show: what is drawn and what is only looked up ─────────────────────
console.log('\nshow: answer and check');
{
  const res = await ask({ message: 'what is the contract on atwood', division: 'paving', renders: KEEPS }, { script: CHECK_THEN_ANSWER });
  const b = res.body || {};
  for (const name of ['query_data', 'get_division_figures', 'get_job_history', 'get_my_records']) {
    const def = toolDef(name);
    const show = def && def.input_schema && def.input_schema.properties && def.input_schema.properties.show;
    assert(`${name} takes show, answer, table or check, and nothing else`,
      !!show && JSON.stringify(show.enum) === JSON.stringify(['answer', 'table', 'check']) && show.type === 'string',
      JSON.stringify(show));
  }
  assert('a JSON answer draws nothing the question did not ask to see: the read that answers is kept on request',
    res.statusCode === 200 && Array.isArray(b.digests) && b.digests.length === 0
      && Array.isArray(b.onDemand) && b.onDemand.length === 1
      && b.onDemand[0].rows.length === 1 && b.onDemand[0].rows[0].job === PROJECTS.p1['project-name'],
    JSON.stringify({ digests: (b.digests || []).length, onDemand: (b.onDemand || []).map(d => d.rows) }));
  assert('  and the read only to find something comes back as a lookup',
    Array.isArray(b.lookups) && b.lookups.length === 1 && b.lookups[0].kind === 'query' && b.lookups[0].rows.length === 3,
    JSON.stringify(b.lookups && b.lookups.map(d => d.rows && d.rows.length)));
  assert('  and the single-digest name an old client reads is empty, never a read kept on request',
    b.digest === null, JSON.stringify(b.digest && b.digest.rows));
  const sent = resultsSent();
  assert('  while the model is handed both results, the lookup included',
    sent.length === 2 && sent.every(r => !r.is_error && /"kind":"query"/.test(resultText(r)))
      && /Hilltop Courts/.test(resultText(sent[0])),
    JSON.stringify(sent.map(r => resultText(r).slice(0, 80))));
  assert('  and both still count against the question\'s tool budget',
    b.toolCallsUsed === 2 && Array.isArray(b.steps) && b.steps.filter(x => x !== 'Working it out').length === 2, JSON.stringify({ used: b.toolCallsUsed, steps: b.steps }));
  // A widget that does not claim 'ondemand' (RS1): the read that answers is drawn, as before.
  const o = (await ask({ message: 'what is the contract on that job', division: 'paving', renders: WIDGET }, { script: CHECK_THEN_ANSWER })).body || {};
  assert('a widget that does not claim ondemand: a JSON answer draws only the read that answers, as before',
    Array.isArray(o.digests) && o.digests.length === 1 && o.digests[0].rows.length === 1 && o.digests[0].rows[0].job === PROJECTS.p1['project-name']
      && !('onDemand' in o) && Array.isArray(o.lookups) && o.lookups.length === 1,
    JSON.stringify({ digests: (o.digests || []).map(d => d.rows), onDemand: o.onDemand, lookups: (o.lookups || []).length }));
  assert('  with the single-digest name an old client reads still the answer',
    o.digest && o.digest.rows && o.digest.rows.length === 1, JSON.stringify(o.digest && o.digest.rows));
}
{
  const res = await ask({ message: 'what is the contract on atwood', division: 'paving', renders: KEEPS }, { script: CHECK_THEN_ANSWER, sse: true });
  const evs = sseEvents(res.raw);
  assert('the event stream sends the answer read as ondemand and the lookup as its own event, and no figures',
    evs.filter(e => e === 'ondemand').length === 1 && evs.filter(e => e === 'lookup').length === 1 && !evs.includes('figures'), evs.join(','));
  // A copy open from before m39 claims no 'ondemand' (RS1): it is sent the
  // read that answers as figures, and draws it and only it, as before.
  const oldRes = await ask({ message: 'what is the contract on that job', division: 'paving', renders: WIDGET }, { script: CHECK_THEN_ANSWER, sse: true });
  const old = oldWidgetFrames(oldRes.raw);
  assert('  so a widget written before lookups existed draws the answer and only the answer, and gets its done',
    old.figures.length === 1 && old.figures[0].rows.length === 1 && old.done && old.done.threadId === 501 && !old.error && /contract/.test(old.text)
      && !sseEvents(oldRes.raw).includes('ondemand'),
    JSON.stringify({ figures: old.figures.map(f => f.rows && f.rows.length), done: !!old.done, evs: sseEvents(oldRes.raw) }));
  const lookupFrame = String(res.raw).split('\n\n').find(f => /^event: lookup$/m.test(f)) || '';
  let lookup = null;
  try { lookup = JSON.parse((/^data: (.+)$/m.exec(lookupFrame) || [])[1]); } catch (e) { lookup = null; }
  assert('  and the lookup frame carries the digest in the figures frame\'s shape',
    lookup && lookup.kind === 'query' && Array.isArray(lookup.rows) && lookup.rows.length === 3 && !has(lookup, 'limits'),
    lookupFrame.slice(0, 120));
}
{
  // No show at all: an answer read, kept on request (T1).
  const res = await ask({ message: 'jobs', division: 'paving', renders: KEEPS }, {
    script: [{ tools: [{ name: 'query_data', input: { dataset: 'jobs', columns: ['job'] } }], stop: 'tool_use' }, { text: 'Three.', stop: 'end_turn' }],
  });
  assert('a read that says nothing is an answer read: kept on request, not drawn',
    (res.body.digests || []).length === 0 && (res.body.onDemand || []).length === 1 && (res.body.lookups || []).length === 0,
    JSON.stringify({ d: (res.body.digests || []).length, o: (res.body.onDemand || []).length, l: res.body.lookups }));
  // show "table": the user asked to see rows, drawn as before.
  const t = await ask({ message: 'list the jobs', division: 'paving', renders: KEEPS }, {
    script: [{ tools: [{ name: 'query_data', input: { dataset: 'jobs', columns: ['job'], show: 'table' } }], stop: 'tool_use' }, { text: 'Three jobs.', stop: 'end_turn' }],
  });
  assert('a read with show "table" is drawn as figures, the single-digest name with it, and nothing is kept on request',
    (t.body.digests || []).length === 1 && t.body.digest && t.body.digest.rows.length === 3 && !('onDemand' in t.body),
    JSON.stringify({ d: (t.body.digests || []).length, o: t.body.onDemand }));
}
{
  // The two other tools that return figures take it too.
  const res = await ask({ message: 'check atwood', division: 'paving', renders: WIDGET }, {
    script: [{ tools: [
      { name: 'get_division_figures', input: { division: 'paving', job: 'Atwood', show: 'check' } },
      { name: 'get_job_history', input: { division: 'paving', show: 'check' } },
    ], stop: 'tool_use' }, { text: 'Checked.', stop: 'end_turn' }],
  });
  const kinds = (res.body.lookups || []).map(d => d.kind);
  assert('get_division_figures and get_job_history with show check are lookups, not figures',
    (res.body.digests || []).length === 0 && kinds.length === 2 && kinds[0] === 'jobs',
    JSON.stringify({ digests: (res.body.digests || []).map(d => d.kind), lookups: kinds }));
}

// ── 2. A job search that matched nothing ──────────────────────────────────
console.log('\nA job name that matches nothing');
{
  const res = await ask({ message: 'financials for atwod borugh', division: 'paving', renders: WIDGET }, {
    script: [{ tools: [{ name: 'get_division_figures', input: { division: 'paving', job: 'Atwod Borugh', show: 'answer' } }], stop: 'tool_use' },
      { text: 'I used Atwood Borough.', stop: 'end_turn' }],
  });
  const look = (res.body.lookups || [])[0] || {};
  assert('a job search that found nothing is a lookup even when asked as an answer',
    (res.body.digests || []).length === 0 && look.kind === 'jobs' && look.includedProjects === 0,
    JSON.stringify({ d: (res.body.digests || []).length, l: (res.body.lookups || []).length }));
  const sent = resultText(resultsSent()[0] || { content: '' });
  assert('  and the model is told the closest job name this login can read',
    /"closest":\["Atwood Borough"\]/.test(sent) && /The closest: \\"Atwood Borough\\"/.test(sent), sent.slice(0, 400));
  assert('  told to ask again with it, and never that the job does not exist',
    /Never say the job does not exist/.test(sent) && !/real absence/.test(sent), sent.slice(0, 400));
  assert('  and it carries none of the division\'s orders, machines, crew or files',
    ['purchaseOrders', 'equipment', 'employees', 'documents', 'costCodes', 'rubberInventory'].every(k => !has(look, k)),
    JSON.stringify(Object.keys(look)));
}

// ── 3. File links: the browser's, never the model's ───────────────────────
console.log('\nFile links');
{
  // A digest with links, whatever the engine of the day builds: the server
  // alone decides what the model's copy carries.
  const real = data.runQuery;
  data.runQuery = async () => ({ digest: {
    kind: 'query', dataset: 'documents', label: 'Documents', covers: ['files'], query: { filters: [], limit: 50 },
    divisions: ['Paving'], excludedDivisions: [], unreadable: [],
    columns: [{ key: 'job', label: 'Job', type: 'text' }, { key: 'filename', label: 'File', type: 'text' }],
    rows: [{ job: 'Atwood Borough', filename: 'Atwood contract.pdf' }, { job: 'Atwood Borough', filename: 'old.dwg' }],
    links: [{ kind: 'vault', division: 'paving', id: 'doc-a1' }, null], linkColumn: 'filename',
    matchedRows: 2, shown: 2, truncated: false, loadCapped: false, limits: ['File names only.'],
  } });
  let res;
  try {
    res = await ask({ message: 'contract files for atwood', division: 'paving', renders: WIDGET }, {
      script: [{ tools: [{ name: 'query_data', input: { dataset: 'documents', columns: ['job', 'filename'] } }], stop: 'tool_use' },
        { text: 'One contract file.', stop: 'end_turn' }],
    });
  } finally { data.runQuery = real; }
  const d = (res.body.digests || [])[0] || {};
  assert('the browser\'s copy of a file list keeps its links and the column they sit on',
    Array.isArray(d.links) && d.links.length === 2 && d.links[0].id === 'doc-a1' && d.linkColumn === 'filename',
    JSON.stringify({ links: d.links, col: d.linkColumn }));
  const sent = resultText(resultsSent()[0] || { content: '' });
  assert('  the model\'s copy has neither',
    sent.length > 0 && !/"links"/.test(sent) && !/"linkColumn"/.test(sent) && !/"kind":"vault"/.test(sent), sent.slice(0, 300));
  assert('  and, where it may read a job file, the row it can open carries that file\'s id instead',
    /"filename":"Atwood contract.pdf","document_id":"doc-a1","document_division":"paving"/.test(sent)
      && !/"filename":"old.dwg","document_id"/.test(sent),
    sent.slice(0, 400));
}
{
  // modelDigest on its own: nothing else is touched.
  const md = askApi.modelDigest;
  const q = { kind: 'query', rows: [{ filename: 'a' }], links: [{ kind: 'vault', division: 'paving', id: 'x1' }], linkColumn: 'filename', limits: ['l'] };
  const plain = typeof md === 'function' ? md(q, {}) : null;
  assert('modelDigest drops links and linkColumn and adds no id where no job file can be read',
    plain && !has(plain, 'links') && !has(plain, 'linkColumn') && !has(plain.rows[0], 'document_id') && plain.limits[0] === 'l' && has(q, 'links'),
    JSON.stringify(plain));
  const jobs = { kind: 'jobs', rows: [{ name: 'A' }], links: 'not mine' };
  assert('  and leaves a digest of any other kind exactly as it was',
    typeof md === 'function' && md(jobs, { documentIds: true }) === jobs);
}
{
  // The real documents dataset, end to end, as a paving level 1 login.
  const res = await ask({ message: 'contract files for atwood', division: 'paving', renders: WIDGET }, {
    roles: { paving: 'level1' },
    script: [{ tools: [{ name: 'query_data', input: { dataset: 'documents', filters: [{ field: 'job', op: 'eq', value: 'Atwood Borough' }, { field: 'folders', op: 'contains', value: 'contract' }], columns: ['job', 'filename'] } }], stop: 'tool_use' },
      { text: 'Atwood\'s contract.', stop: 'end_turn' }],
  });
  const d = (res.body.digests || [])[0] || {};
  const sent = resultText(resultsSent()[0] || { content: '' });
  assert('a real documents read: the browser gets the one contract with its link, the model its id and no link',
    d.rows && d.rows.length === 1 && Array.isArray(d.links) && d.links[0] && d.links[0].id === 'doc-a1'
      && /"document_id":"doc-a1"/.test(sent) && !/"links"/.test(sent),
    JSON.stringify({ rows: d.rows, links: d.links, err: res.body.error, sent: sent.slice(0, 200) }));
}

// ── 4. read_job_document ──────────────────────────────────────────────────
console.log('\nread_job_document');
{
  await ask({ message: 'what does the contract say', division: 'paving', renders: WIDGET }, { roles: { paving: 'level1' } });
  const def = toolDef('read_job_document');
  assert('offered to a widget that draws library sources, for the divisions this login may open files in',
    !!def && JSON.stringify(def.input_schema.properties.division.enum) === '["paving"]', JSON.stringify(def && def.input_schema.properties.division));
  assert('  its description names only those divisions',
    def && !/turf|kiewit|mansio|quarry|dust|trucking|intercompany|purchase_orders/i.test(JSON.stringify(def)), def && def.description.slice(0, 80));

  await ask({ message: 'what does the contract say', division: 'paving', renders: WIDGET }, { roles: { paving: 'sales' } });
  assert('  to sales too, whose Documents tab lists the files', offered().includes('read_job_document'), offered().join());

  await ask({ message: 'what does the contract say', division: 'paving', renders: ['query'] }, { roles: { paving: 'level3' } });
  assert('not offered to a widget that cannot draw its source', !offered().includes('read_job_document'), offered().join());
  assert('  and the model is told it cannot read a job file here',
    /read_job_document is not available here/.test(JSON.stringify(modelCalls[0] && modelCalls[0].messages)));

  await ask({ message: 'what does the contract say', division: 'paving' }, { roles: { paving: 'level3' } });
  assert('  nor to a widget that claims nothing', !offered().includes('read_job_document'), offered().join());

  await ask({ message: 'hours', division: 'payroll', renders: WIDGET }, { roles: { payroll: 'level3' } });
  assert('  nor to a login that holds no division that keeps a vault', !offered().includes('read_job_document'), offered().join());

  await ask({ message: 'files', division: 'all', renders: WIDGET }, { roles: { paving: 'level1', turf: 'sales' } });
  const both = toolDef('read_job_document');
  assert('a login holding two such divisions is offered both, and no other',
    both && JSON.stringify(both.input_schema.properties.division.enum.slice().sort()) === '["paving","turf"]',
    JSON.stringify(both && both.input_schema.properties.division.enum));
}
{
  // The model names a division the login does not hold.
  fetched.length = 0;
  const res = await ask({ message: 'what does the turf contract say', division: 'paving', renders: WIDGET }, {
    roles: { paving: 'level3' },
    script: [{ tools: [{ name: 'read_job_document', input: { division: 'turf', document_id: 'doc-a1' } }], stop: 'tool_use' },
      { text: 'I cannot open that.', stop: 'end_turn' }],
  });
  const r = resultsSent()[0] || {};
  assert('a division the login does not hold is refused, and named nowhere in the refusal',
    r.is_error === true && /not available to this user/.test(resultText(r)) && !/turf/i.test(resultText(r)), resultText(r));
  assert('  with no file looked up and nothing fetched',
    !statements.some(s => /FROM project_documents/.test(s.text)) && fetched.length === 0 && (res.body.digests || []).length === 0,
    JSON.stringify(statements.filter(s => /project_documents/.test(s.text)).map(s => s.text.slice(0, 60))));
}
{
  // A file it may open: read through the gate, the text fenced for the
  // model, the source listed for the browser.
  if (vault) vault._test.clearCache();
  fetched.length = 0;
  const res = await ask({ message: 'what does the atwood contract say about damages', division: 'paving', renders: WIDGET }, {
    roles: { paving: 'level1' },
    script: [{ tools: [{ name: 'read_job_document', input: { division: 'paving', document_id: 'doc-a1' } }], stop: 'tool_use' },
      { text: 'Page 2 of the contract: $500 a day.', stop: 'end_turn' }],
  });
  const d = (res.body.digests || [])[0] || {};
  assert('a job file the login may open is read and its source drawn, with no text and no Library download',
    d.kind === 'library' && d.mode === 'read' && d.open && d.open.kind === 'vault' && d.open.id === 'doc-a1'
      && d.downloadable === false && !has(d, 'text') && fetched.length === 1,
    JSON.stringify({ d, fetched }).slice(0, 300));
  assert('  never as a lookup', (res.body.lookups || []).length === 0);
  assert('  with its own step on the screen', (res.body.steps || []).includes('Reading a job document'), JSON.stringify(res.body.steps));
  const r = resultsSent()[0] || {};
  const blocks = Array.isArray(r.content) ? r.content : [];
  const fence = blocks[1] && blocks[1].text || '';
  assert('  the model gets the facts outside the fence and every word of the file inside it',
    blocks.length === 2 && /<<<OUTSIDE MATERIAL [0-9a-f]{16}>>>/.test(fence) && /Liquidated damages/.test(fence)
      && !/Liquidated damages|Atwood contract/.test(blocks[0].text),
    JSON.stringify(blocks).slice(0, 300));
  assert('  told in pages, as the file is read on, never in library chunks',
    /Job file doc-a1/.test(fence) && /From page 1\./.test(fence) && !/chunk/.test(fence) && /"from_page":1/.test(blocks[0].text),
    fence.slice(0, 300) + ' | ' + (blocks[0] && blocks[0].text.slice(0, 200)));
}
{
  // The read is given a deadline that leaves this call and the answer call
  // room inside the function's limit.
  let seen = null;
  const real = vault ? vault.run : null;
  if (vault) vault.run = async (c) => { seen = c; return { error: 'stub' }; };
  try {
    await ask({ message: 'read it', division: 'paving', renders: WIDGET }, {
      script: [{ tools: [{ name: 'read_job_document', input: { division: 'paving', document_id: 'doc-a1' } }], stop: 'tool_use' },
        { text: 'Could not.', stop: 'end_turn' }],
    });
  } finally { if (vault) vault.run = real; }
  const limit = askApi.FUNCTION_LIMIT_MS - askApi.SAVE_RESERVE_MS;
  assert('a job file\'s read is handed a deadline inside the function\'s limit, with room for two more calls',
    seen && Number.isFinite(seen.deadlineAt) && seen.deadlineAt - Date.now() < limit - 2 * 19000 && seen.deadlineAt - Date.now() > 60000
      && seen.authz && seen.companyCode === COMPANY,
    JSON.stringify(seen && { left: seen.deadlineAt - Date.now() }));
}

// ── 5. A digest of a job search is about those jobs ───────────────────────
console.log('\nA searched job digest');
{
  dbOpts = { divisionRoles: { paving: 'level3' } };
  const authz = { divisionRoles: { paving: 'level3' }, companyCode: COMPANY, userId: USER_ID };
  const c = { sql: makeSql(), companyCode: COMPANY, authz, division: 'paving' };
  const whole = await digests.jobDigest(c, 'paving', {});
  const one = await digests.jobDigest(c, 'paving', { job: 'Atwood' });
  assert('(control) the division\'s digest still carries the whole division\'s lists',
    whole.purchaseOrders && whole.purchaseOrders.count === 3 && whole.costCodes && whole.equipment && whole.equipment.catalogue
      && whole.employees && whole.employees.roster && whole.documents && whole.documents.count === 4,
    JSON.stringify({ po: whole.purchaseOrders && whole.purchaseOrders.count, docs: whole.documents && whole.documents.count }));
  assert('a searched digest carries only the jobs it found',
    one.rows.length === 1 && one.rows[0].name === 'Atwood Borough', JSON.stringify(one.rows.map(r => r.name)));
  assert('  their purchase orders and no others',
    one.purchaseOrders && one.purchaseOrders.count === 1 && one.purchaseOrders.rows.rows[0].poNumber === 'PO-1'
      && one.purchaseOrders.totalValue === 100,
    JSON.stringify(one.purchaseOrders));
  assert('  their files and no others — not another job\'s, not the General area\'s',
    one.documents && one.documents.count === 2 && one.documents.recent.rows.every(r => r.job === 'Atwood Borough')
      && !one.documents.byJob.rows.some(r => /General|outside/.test(r.job)),
    JSON.stringify(one.documents));
  assert('  and the files are asked for by job, not read for the whole division and thrown away',
    statements.some(s => /FROM project_documents/.test(s.text) && /project_id = ANY/.test(s.text)
      && s.values.some(v => Array.isArray(v) && v.length === 1 && v[0] === 'p1')));
  assert('  no cost-code catalogue, no equipment roster, no crew roster',
    !has(one, 'costCodes') && one.equipment && !has(one.equipment, 'catalogue') && !has(one.equipment, 'count')
      && one.employees && !has(one.employees, 'roster') && !has(one.employees, 'count'),
    JSON.stringify({ cc: has(one, 'costCodes'), eq: one.equipment && Object.keys(one.equipment), em: one.employees && Object.keys(one.employees) }));
  assert('  while the machines and people on that job stay',
    one.equipment.byJob.rows.length === 1 && one.equipment.byJob.rows[0].job === 'Atwood Borough'
      && one.employees.byJob.rows.length === 1 && one.employees.byJob.rows[0].assigned.rows[0] === 'R. Diaz',
    JSON.stringify({ eq: one.equipment.byJob, em: one.employees.byJob }));
  const lim = JSON.stringify(one.limits);
  assert('  and its limits no longer say the orders are the whole division\'s',
    !/Purchase orders are listed for the whole division/.test(lim) && /only those against the jobs this search found/.test(lim),
    lim.slice(0, 200));

  const none = await digests.jobDigest(c, 'paving', { job: 'Moon Townsip' });
  assert('a search that found nothing offers the closest names this login can read',
    none.includedProjects === 0 && JSON.stringify(none.closest) === '["Moon Township"]', JSON.stringify(none.closest));
  assert('  says to ask again with it, and never that the job does not exist',
    /The closest: "Moon Township"/.test(none.ordering) && /Never say the job does not exist/.test(none.ordering)
      && !/real absence/.test(none.ordering), none.ordering);
  assert('  and reads nothing more than the job list',
    ['purchaseOrders', 'equipment', 'employees', 'documents', 'costCodes'].every(k => !has(none, k)), JSON.stringify(Object.keys(none)));
  const far = await digests.jobDigest(c, 'paving', { job: 'Zanzibar Quay' });
  assert('  nothing close: no names, ask which job — still never "does not exist"',
    Array.isArray(far.closest) && far.closest.length === 0 && /Ask the user which job they mean/.test(far.ordering)
      && /Never say the job does not exist/.test(far.ordering), far.ordering);
}

// ── 6. No priced bid lines, no budget ─────────────────────────────────────
console.log('\nA job with no budget');
{
  dbOpts = { divisionRoles: { paving: 'level3' } };
  const authz = { divisionRoles: { paving: 'level3' }, companyCode: COMPANY, userId: USER_ID };
  const c = { sql: makeSql(), companyCode: COMPANY, authz, division: 'paving' };
  const d = await digests.jobDigest(c, 'paving', {});
  const hill = d.rows.find(r => r.name === 'Hilltop Courts') || {};
  const moon = d.rows.find(r => r.name === 'Moon Township') || {};
  assert('a job with no priced bid lines has no bid budget and no variance — not $0 and minus its cost',
    hill.bid === null && hill.variance === null && hill.actualCost === 12000, JSON.stringify(hill));
  assert('  while a priced job keeps both', moon.bid === 45000 && moon.variance === -7000, JSON.stringify(moon));
  assert('the division\'s budget and variance count only the jobs that have a budget',
    d.summary && d.summary.bid === 145000 && d.summary.variance === 145000 - 82000 && d.summary.budgetedJobs === 2,
    JSON.stringify(d.summary));
  // The verifier's case: actual is every live job's cost (Hilltop's $12,000
  // too), so bid - actual is not the variance, and the model must be told.
  assert('  and it carries those jobs\' own cost, so bid - actualBudgeted is the variance',
    d.summary && d.summary.actual === 94000 && d.summary.actualBudgeted === 82000
      && d.summary.bid - d.summary.actualBudgeted === d.summary.variance,
    JSON.stringify(d.summary));
  const lim = (d.limits || []).find(l => /summary\.bid and summary\.variance cover only the summary\.budgetedJobs/.test(l)) || '';
  assert('  with a limit saying summary.bid minus summary.actual is not the variance',
    /summary\.variance = summary\.bid - summary\.actualBudgeted/.test(lim)
      && /summary\.bid minus summary\.actual is not the variance/.test(lim),
    JSON.stringify(d.limits).slice(0, 300));
  // No live job with a budget: all three unknown, never 0.
  const savedBid = PROJECTS.p1.bidItems, savedBid2 = PROJECTS.p2.bidItems;
  PROJECTS.p1.bidItems = []; PROJECTS.p2.bidItems = [];
  let bare;
  try { bare = await digests.jobDigest(c, 'paving', {}); }
  finally { PROJECTS.p1.bidItems = savedBid; PROJECTS.p2.bidItems = savedBid2; }
  assert('  no job with a budget: bid, actualBudgeted and variance are all null, not 0',
    bare.summary && bare.summary.bid === null && bare.summary.actualBudgeted === null && bare.summary.variance === null
      && bare.summary.budgetedJobs === 0 && bare.summary.actual === 94000,
    JSON.stringify(bare.summary));
  const basic = await digests.jobDigest({ ...c, authz: { ...authz, divisionRoles: { paving: 'level1' } } }, 'paving', {});
  assert('  (a level 1 digest, which has no budget figures, carries no such limit)',
    !(basic.limits || []).some(l => /summary\.budgetedJobs/.test(l)), JSON.stringify(basic.limits).slice(0, 200));
}

// ── 7. The prompt ─────────────────────────────────────────────────────────
console.log('\nThe prompt');
{
  const S = askApi.SYSTEM;
  const MUST = [
    /Answer exactly what was asked\. A list question gets only the rows that answer it, with only the columns that answer it\. A question about one record gets that record\./,
    /no other jobs or records, no "for context", no list of what else you could look up, no summary of what you read/,
    /Reads are not drawn unless the user asked to see rows\. A read with show "answer" \(the default\) is what your answer is built from: it is not drawn, so your words carry what was asked/,
    /A read with show "table" is drawn under your reply as a table, and is only for a question that asks to see rows/,
    /Filter every read to exactly what was asked, naming only the columns needed and a limit that fits/,
    /Any figure you state must come from an "answer" or "table" read/,
    /When a read already holds what was asked, answer from it: do not read again only to change what is shown/,
    /Write nothing before or between tool calls/,
    /A caveat only when the answer would be wrong or misread without it/,
    /Never list the records the answer left out \(jobs with no budget, files of other jobs\) unless asked/,
    /projected_overrun gt 0/, /co_no eq 10/, /read_job_document/,
    /Give it a job only when you need a named job's financial figures/,
    /Some questions ask for judgement: why, which should I worry about, should I, compare, how is it going/,
    /Only when nothing you can fetch answers the question/,
    /a limit the question does not run into is not worth a line/,
    /no job matches what you asked for and naming the closest job names/,
  ];
  const missing = MUST.filter(re => !re.test(S)).map(String);
  assert('the system prompt says to answer what was asked and nothing else, and how', missing.length === 0, missing.join(' | '));
  // Kept: the site-hours sentences and the colleague who has a view.
  assert('  keeping how production rates are worked and the view a judgement question asks for',
    /quantity per site_hours/.test(S) && /Never divide quantity by labor_hours/.test(S) && /planned_rate/.test(S)
      && /wants a named job and a reason, not a list/.test(S));
  const NAMES = [/\bTurf\b/i, /\bPaving\b/i, /Pinetree|Kiewit/i, /Mansio/i, /\bQuarry\b/i, /Dust Control/i, /Intercompany/i, /\btrucking\b/i,
    /\bexecutive\b/i, /\bpayroll\b/i, /\bscheduler\b/i, /Fuel Administration/i];
  const hits = NAMES.filter(re => re.test(S)).map(String);
  assert('  and still names no division', hits.length === 0, hits.join(' '));
  assert('  well over the 512 tokens below which it silently stops caching', S.split(/\s+/).length > 1500, String(S.split(/\s+/).length));

  await ask({ message: 'how is this job doing', division: 'paving', renders: WIDGET, pageContext: { tab: 'info', job: 'Atwood Borough' } });
  const ctxLine = JSON.stringify(modelCalls[0] && modelCalls[0].messages);
  assert('the open job steers the read to that job\'s records alone, and is still only a hint',
    /read only that job\\u0027s records|read only that job's records/.test(ctxLine) && /query_data filtered to it/.test(ctxLine)
      && /Treat that as a hint/.test(ctxLine) && /not as permission/.test(ctxLine) && !/lead with that job/.test(ctxLine),
    ctxLine.slice(ctxLine.indexOf('browser reports'), ctxLine.indexOf('browser reports') + 300));
  const gdf = toolDef('get_division_figures');
  assert('get_division_figures says its job is for a job\'s financial figures, and query_data for the rest',
    gdf && /you need its financial figures/.test(gdf.input_schema.properties.job.description)
      && /use query_data filtered to that job instead/.test(gdf.input_schema.properties.job.description));
  const qd = toolDef('query_data');
  assert('query_data says to filter to what was asked, that answers are drawn, and how a job name is corrected',
    qd && /Filter to exactly what was asked and name only the columns that answer it/.test(qd.description)
      && /show "check"/.test(qd.description) && /closest job names this user can read/.test(qd.description)
      && /quantity per site_hours/.test(qd.description),
    qd && qd.description.slice(0, 200));
}
{
  // The library renderer's wording for a library document is unchanged.
  const lib = tools_.libraryForModel({ kind: 'library', mode: 'read', document: { id: 4, title: 'Spec', pages: 3, pageLabel: 'page' },
    fromChunk: 2, nextChunk: 3, text: '[page 2] x', covers: [], limits: [] }, 'abcdabcdabcdabcd');
  assert('(control) a library document is still read on in chunks',
    /From chunk 2\. It continues at chunk 3\./.test(lib[1].text) && /"next_chunk":3/.test(lib[0].text), lib[1].text.slice(0, 200));
}

// ── 7b. Whether a file opens from its name is the widget's to claim ───────
console.log('\nWhat the screen can open');
{
  // The widgets of a565cff (m4) and c870d08 (m3) send ['query', 'library']
  // and draw a file name as plain text: they must never be told it opens.
  const CLAIMS = [
    'the file names in the table open the files',
    'the file names in the table open them',
    'the user opens each from its name in the table',
    'File names in a documents table open the files when clicked',
  ];
  const told = () => JSON.stringify({ s: modelCalls[0] && modelCalls[0].system, t: modelCalls[0] && modelCalls[0].tools,
    m: modelCalls[0] && modelCalls[0].messages });
  assert('the cached system prompt promises no link to anybody',
    !/file names in the table open|opens each from its name|names open the files/i.test(askApi.SYSTEM),
    (askApi.SYSTEM.match(/[^.]*file names[^.]*\./gi) || []).join(' | '));

  for (const [who, roles] of [['level 3', { paving: 'level3' }], ['level 1', { paving: 'level1' }]]) {
    await ask({ message: 'in the paving division, for the CNX trees mills 3rd round. provide the contract files', division: 'all', renders: ['query', 'library'] }, { roles });
    const old = told();
    const hits = CLAIMS.filter(cl => old.includes(cl));
    assert(`an older widget (renders query, library) at ${who} is never told a file opens from its name`,
      offered().includes('query_data') && hits.length === 0, hits.join(' | '));
    assert('  and is told to point at the job\'s Documents tab instead',
      /This screen cannot open files from a table: name the files and say they open from the job\\u0027s Documents tab|This screen cannot open files from a table: name the files and say they open from the job's Documents tab/.test(old)
        && /this screen cannot open a file from the table, so name the files and say they open from the job's Documents tab/.test(JSON.stringify(toolDef('query_data'))),
      old.slice(old.indexOf('screen cannot'), old.indexOf('screen cannot') + 160));
  }

  await ask({ message: 'provide the contract files for atwood', division: 'all', renders: ['query', 'library', 'open'] });
  const cur = told();
  assert('the current widget (renders query, library, open) is told a file opens from its name',
    cur.includes('File names in a documents table open the files when clicked.')
      && toolDef('query_data').description.includes('the user opens each from its name in the table')
      && !/This screen cannot open files from a table/.test(cur),
    cur.slice(cur.indexOf('File names'), cur.indexOf('File names') + 120));
  const withOpen = offered();
  await ask({ message: 'provide the contract files for atwood', division: 'all', renders: ['query', 'library'] });
  assert('  and claiming open unlocks no tool of its own',
    JSON.stringify(withOpen) === JSON.stringify(offered()), withOpen.join() + ' / ' + offered().join());
  assert('  rendersFrom keeps open as a known claim', tools_.rendersFrom(['open', 'query', 'Open']).join() === 'open,query',
    tools_.rendersFrom(['open', 'query', 'Open']).join());

  await ask({ message: 'files', division: 'paving', renders: ['library', 'open'] });
  const noQuery = told();
  assert('where no documents table can be drawn (no query_data), neither line is said',
    !offered().includes('query_data') && !/File names in a documents table|This screen cannot open files from a table/.test(noQuery),
    offered().join());
}

// ── 7c. A job name the model corrects is not a gap ────────────────────────
console.log('\nmathis_gaps and a misspelt job');
{
  const gapRows = () => statements.filter(s => /INSERT INTO mathis_gaps/.test(s.text)).map(s => s.values);
  const res = await ask({ message: 'whats the contract on atwod borugh', division: 'paving', renders: WIDGET }, {
    script: [
      { tools: [{ name: 'query_data', input: { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Atwod Borugh' }], columns: ['job', 'contract'] } }], stop: 'tool_use' },
      { tools: [{ name: 'query_data', input: { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Atwood Borough' }], columns: ['job', 'contract'] } }], stop: 'tool_use' },
      { text: 'Atwood Borough\'s contract is in the table.', stop: 'end_turn' },
    ],
  });
  const first = resultsSent()[0] || {};
  assert('(control) the misspelt job comes back as the engine\'s correction',
    first.is_error === true && /^No job matches "Atwod Borugh"\. The closest job names this user can read: "Atwood Borough"/.test(resultText(first)),
    resultText(first).slice(0, 200));
  assert('  and the turn answers from the corrected read', (res.body.digests || []).concat(res.body.onDemand || []).length === 1, JSON.stringify(res.body.onDemand && res.body.onDemand.length));
  assert('a job-name correction writes no mathis_gaps row', gapRows().length === 0, JSON.stringify(gapRows()));

  // Any other tool error is still a gap.
  await ask({ message: 'what is in the widgets dataset', division: 'paving', renders: WIDGET }, {
    script: [{ tools: [{ name: 'query_data', input: { dataset: 'widgets' } }], stop: 'tool_use' },
      { text: 'There is no such dataset.', stop: 'end_turn' }],
  });
  const g = gapRows();
  assert('  while any other tool error still does',
    g.length === 1 && g[0].includes('tool_error') && g[0].some(v => /There is no dataset called "widgets"/.test(String(v))),
    JSON.stringify(g));
}

// ── 8. The eval asks the owner's three questions, and judges what is drawn ──
console.log('\nThe eval set');
{
  const evalPath = path.join(__dirname, 'eval-mathis.js');
  const evalSrc = fs.readFileSync(evalPath, 'utf8');
  // An older eval-mathis.js exits when required (it refuses to run without
  // --yes), so it is read only once it says it can be.
  const readable = /require\.main !== module/.test(evalSrc);
  assert('the eval set can be read by a test without running it', readable);
  const ev = readable ? require(evalPath) : { CASES: [], judge: () => [] };
  const byId = id => ev.CASES.find(c => c.id === id);
  for (const id of ['over-budget-only', 'change-order-number', 'contract-files-only']) {
    const c = byId(id);
    assert(`  it asks ${id} from the Mathis page, as the current widget, with one table at most`,
      c && c.page === 'all' && Array.isArray(c.renders) && c.renders.includes('query') && c.renders.includes('open')
        && c.expect.some(e => [e.maxDigests, e.maxShown, e.maxRead].some(n => n != null && n <= 1)),
      c && JSON.stringify(c.expect.map(e => Object.keys(e))));
  }
  const worry = byId('worry-still-judged');
  assert('  and the control still wants a named job and a reason',
    worry && worry.expect.some(e => e.namesJob) && worry.expect.some(e => e.say && e.say.test('Atwood, because its cost')));
  const cf = byId('contract-files-only');
  assert('  the contract-files case fails an answer quoting the job\'s money',
    cf && cf.expect.some(e => e.avoid && e.avoid.test('Contract is $1,200,000 with a projected profit')));

  const two = { digests: [{ kind: 'query', rows: [{ job: 'Atwood Borough' }] }, { kind: 'jobs', rows: [{ name: 'Moon Lane' }] }], lookups: [{}, {}, {}], toolCallsUsed: 6 };
  const c1 = { id: 'x', expect: [{ maxDigests: 1, note: 'one' }, { maxToolCalls: 4, note: 'four' }] };
  const got = ev.judge(c1, 'Here.', two);
  assert('judge counts the tables drawn (not the lookups) against maxDigests',
    got.some(p => /2 tables drawn, over 1/.test(p)), JSON.stringify(got));
  assert('  and the turn\'s tool calls against maxToolCalls',
    got.some(p => /6 tool calls, over 4/.test(p)), JSON.stringify(got));
  assert('  and passes a turn inside both',
    ev.judge(c1, 'Here.', { digests: [{ rows: [] }], lookups: [{}, {}, {}], toolCallsUsed: 3 }).length === 0);
  const named = { id: 'y', expect: [{ namesJob: true, note: 'named' }] };
  assert('  and namesJob wants a job from a drawn table in the answer',
    ev.judge(named, 'Watch Moon Lane: cost is past its bid.', two).length === 0
      && ev.judge(named, 'Watch the paving jobs.', two).length === 1);
}

// ── 9. Paving's contract: one figure, the page's, in both tools ──────────
// The jobs dataset (query_data) quotes Paving's contract as its page does:
// the original contract plus its contract change orders. get_division_figures
// and the division totals must quote the same figure, or one answer can
// carry two contracts for one job when the cached revised amount has fallen
// behind its change orders.
console.log('\nPaving\'s contract in both tools');
{
  dbOpts = { divisionRoles: { paving: 'level3' } };
  const authz = { divisionRoles: { paving: 'level3' }, companyCode: COMPANY, userId: USER_ID };
  const c = { sql: makeSql(), companyCode: COMPANY, authz, division: 'paving' };
  const saved = PROJECTS.p2;
  // Moon: 90,000 original, one contract change order of 15,000, and a
  // revised amount still at 90,000. Its page quotes 105,000.
  PROJECTS.p2 = Object.assign({}, saved, { 'revised-amount': '90000',
    'contract-cos': [{ id: 'cc1', date: '2026-11-01', number: 'CO-1', amount: '15000', note: 'extra lot' }] });
  let fig, q, tot, basicFig, basicTot;
  try {
    fig = await digests.jobDigest(c, 'paving', { job: 'Moon Township' });
    q = await tools_.runTool(c, 'query_data', { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Moon Township' }],
      columns: ['job', 'contract', 'projected_final_cost', 'projected_profit', 'gp_earned_to_date'] });
    tot = await digests.jobTotals(c, 'paving');
    const l1 = { ...c, authz: { ...authz, divisionRoles: { paving: 'level1' } } };
    dbOpts = { divisionRoles: { paving: 'level1' } };
    basicFig = await digests.jobDigest(l1, 'paving', { job: 'Moon Township' });
    basicTot = await digests.jobTotals(l1, 'paving');
  } finally { PROJECTS.p2 = saved; dbOpts = { divisionRoles: { paving: 'level3' } }; }
  const row = (fig && fig.rows || [])[0] || {};
  const qr = (q && q.digest && q.digest.rows || [])[0] || {};
  assert('(control) the jobs dataset quotes the page\'s contract: 90,000 + 15,000',
    qr.contract === 105000, JSON.stringify(q && (q.error || qr)));
  assert('get_division_figures quotes the same contract for the same job',
    row.contract === 105000 && row.contract === qr.contract, JSON.stringify({ figures: row.contract, query: qr.contract }));
  assert('  and the same projected profit and GP earned to date, worked from it',
    row.projectedProfit === qr.projected_profit && Math.abs(row.gpEarnedToDate - qr.gp_earned_to_date) < 0.01,
    JSON.stringify({ figures: [row.projectedProfit, row.gpEarnedToDate], query: [qr.projected_profit, qr.gp_earned_to_date] }));
  assert('the division totals add the page\'s contract too (123,894 + 105,000 + 40,000)',
    tot && tot.summary && tot.summary.contract === 123894 + 105000 + 40000, JSON.stringify(tot && tot.summary));
  assert('  at level 1 as well: the job\'s contract and the totals\' contract',
    ((basicFig && basicFig.rows || [])[0] || {}).contract === 105000
      && basicTot && basicTot.summary && basicTot.summary.contract === 123894 + 105000 + 40000,
    JSON.stringify({ row: basicFig && basicFig.rows, sum: basicTot && basicTot.summary }));
}

// ── 10. A job digest's files point at read_job_document ──────────────────
// The jobs digest counts the vault and never reads it. Its limit used to say
// what a contract SAYS "cannot be answered", flat, beside a tool that reads
// it: the model is to read it where read_job_document is offered.
console.log('\nA job digest on what a file says');
{
  dbOpts = { divisionRoles: { paving: 'level3' } };
  const authz = { divisionRoles: { paving: 'level3' }, companyCode: COMPANY, userId: USER_ID };
  const c = { sql: makeSql(), companyCode: COMPANY, authz, division: 'paving' };
  for (const [label, d] of [['the division\'s digest', await digests.jobDigest(c, 'paving', {})],
    ['a searched digest', await digests.jobDigest(c, 'paving', { job: 'Atwood' })]]) {
    const lim = (d.limits || []).find(l => /The document vault is counted, never read/.test(l)) || '';
    assert(`${label}: the vault limit says to find the file with a documents query and read it with read_job_document`,
      /read_job_document/.test(lim) && /query_data on documents/.test(lim) && /document_id/.test(lim)
        && /where it is not, say a file's contents cannot be read here/.test(lim),
      lim.slice(0, 300));
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
