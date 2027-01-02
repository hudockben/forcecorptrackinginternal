#!/usr/bin/env node
'use strict';
/**
 * Mathis: faster answers, and a table only when asked — the server's half.
 *
 * Run: node scripts/test-mathis-speed-server.js
 *
 * The owner's words (2026-12-31): "also we need to speed up getting the
 * answer and i dont want the dataset to show everytime mathis works through
 * it unless its requested", and, told fast mode costs about 1.6x today's
 * price per answer, "Use fast mode".
 *
 * What is held here, each section named for its change:
 *   L1. One log line per question: per model call the speed and model that
 *       served it, its tokens, ms to the first event and the call's ms;
 *       per tool read its ms. No word of the question in it.
 *   (later sections are added with their changes)
 *
 * No database, no network, no model: the driver and the SDK are replaced in
 * the require cache. Never the real API (the owner's rule: no Anthropic API
 * calls in tests; scripted fakes only).
 */

const path = require('path');
const fs = require('fs');
const root = p => path.resolve(__dirname, '..', p);

process.env.ANTHROPIC_API_KEY = 'sk-ant-test-not-a-key';
process.env.DATABASE_URL      = process.env.DATABASE_URL || 'postgres://test/test';
process.env.JWT_SECRET        = process.env.JWT_SECRET   || 'test-secret-for-mathis-speed';
delete process.env.VERCEL_ENV;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const jwt = require('jsonwebtoken');
const COMPANY = 'FC';
const USER_ID = 7;

// ── Fixtures (stand-in names only) ────────────────────────────────────────
const PROJECTS = {
  p1: { id: 'p1', 'project-name': 'Sample Field Job A', 'job-number': '26040', status: 'In Progress', 'contract-amount': '123894',
        bidItems: [{ cost_code: '2100', sub_code: 'A', quantity: 100, unit_cost: 1000, description: 'Base repair' }],
        assigned_employees: ['Test Foreman One'], assigned_equipment: ['Roller 3'] },
  p2: { id: 'p2', 'project-name': 'Sample Field Job B', 'job-number': '26004', status: 'In Progress', 'contract-amount': '90000',
        bidItems: [{ cost_code: '2100', sub_code: 'B', quantity: 50, unit_cost: 900 }],
        assigned_employees: [], assigned_equipment: ['Paver 1'] },
  p3: { id: 'p3', 'project-name': 'Sample Field Job C', 'job-number': '26077', status: 'In Progress', 'contract-amount': '40000',
        bidItems: [], assigned_employees: [], assigned_equipment: [] },
};
const IDS = ['p1', 'p2', 'p3'];
const COST = [
  { project_id: 'p1', cost_code: '2100', sub_code: 'A', actual: 30000, range_actual: 0, range_rows: 0, rqty: 30 },
  { project_id: 'p2', cost_code: '2100', sub_code: 'B', actual: 52000, range_actual: 0, range_rows: 0, rqty: 40 },
  { project_id: 'p3', cost_code: '9000', sub_code: '', actual: 12000, range_actual: 0, range_rows: 0, rqty: 0 },
];
const PURCHASE_ORDERS = [
  { id: 'po1', po_number: 'PO-1', project_id: 'p1', supplier: 'Sample Supplier A', status: 'Open', title: 'Stone', lines: [{ qty: 10, unit_cost: 10, tax: 0 }] },
];
const BLOBS = {
  fct_paving_projects_index: { ids: IDS },
  fct_purchase_orders_paving: PURCHASE_ORDERS,
  'fct_purchase_orders:paving': PURCHASE_ORDERS,
  fct_paving_lists: { employees: [{ name: 'Test Foreman One' }], equipment: [{ name: 'Roller 3' }, { name: 'Paver 1' }] },
  fct_paving_cost_rows: [],
};

// ── The stubbed database ──────────────────────────────────────────────────
// Every statement is recorded with the order it STARTED and the order it
// LANDED in (seq), so a test can tell statements that wait on each other
// from statements that run together. dbOpts.hold: [{ re, ms }] delays the
// statements that match; dbOpts.fail: a regex of statements that throw.
let statements = [];
let dbOpts = {};
let seq = 0;
const events = [];      // { kind: 'sql-start'|'sql-end'|'model'|..., what, at: seq }
const mark = (kind, what) => events.push({ kind, what, at: ++seq });
function answerFor(text, values) {
  const o = dbOpts;
  if (/FROM users u JOIN companies c/.test(text)) {
    return [{ division_roles: o.divisionRoles || { paving: 'level3' }, divisions: null, role: 'level2',
      is_platform_admin: false, company_code: COMPANY, allowed_divisions: null }];
  }
  if (/INSERT INTO mathis_usage/.test(text)) return [{ turns: 1 }];
  if (/INSERT INTO mathis_threads/.test(text)) return [{ id: 501 }];
  if (/SELECT id FROM mathis_threads/.test(text)) return o.ownThread ? [{ id: o.ownThread }] : [];
  if (/SELECT seed_thread_id/.test(text)) return [{ seed_thread_id: null, seed_through_turn: null }];
  if (/FROM mathis_messages/.test(text) && /ORDER BY id DESC/.test(text)) return (o.history || []).slice().reverse();
  if (/SELECT value FROM app_data/.test(text)) {
    const key = String(values[0] || '');
    if (!key.startsWith(`${COMPANY}:`)) return [];
    const bare = key.slice(COMPANY.length + 1);
    return bare in BLOBS ? [{ value: BLOBS[bare] }] : [];
  }
  if (/SELECT key, value FROM app_data/.test(text)) {
    const keys = values[0] || [];
    return keys.map(k => {
      const s = String(k);
      if (s.startsWith(`${COMPANY}:`) && s.slice(COMPANY.length + 1) in BLOBS) return { key: k, value: BLOBS[s.slice(COMPANY.length + 1)] };
      const id = s.split('fct_paving_project_')[1];
      return PROJECTS[id] ? { key: k, value: PROJECTS[id] } : null;
    }).filter(Boolean);
  }
  if (/FROM daily_tracking/.test(text)) {
    const ids = new Set((values[2] || []).map(String));
    return COST.filter(r => !ids.size || ids.has(r.project_id));
  }
  if (o.answer) { const a = o.answer(text, values); if (a) return a; }
  return [];
}
function makeSql() {
  const sql = (strings, ...values) => {
    const text = (Array.isArray(strings) ? strings.join('?') : String(strings)).replace(/\s+/g, ' ').trim();
    const rec = { text, values, startedAt: ++seq, landedAt: null };
    statements.push(rec);
    mark('sql-start', text);
    const o = dbOpts;
    const hold = (o.hold || []).find(h => h.re.test(text));
    const run = () => {
      if (o.fail && o.fail.test(text)) return Promise.reject(new Error('connection lost'));
      // dbOpts.failKey: a statement whose values name a matching key throws (a blob that could not be read).
      if (o.failKey && [].concat(...values.map(v => (Array.isArray(v) ? v : [v]))).some(v => o.failKey.test(String(v)))) {
        return Promise.reject(new Error('connection lost'));
      }
      return Promise.resolve(answerFor(text, values));
    };
    const p = hold ? sleep(hold.ms).then(run) : Promise.resolve().then(run);
    return p.then(r => { rec.landedAt = ++seq; mark('sql-end', text); return r; },
      e => { rec.landedAt = ++seq; mark('sql-end', text); throw e; });
  };
  // A fragment builder some modules use (sql(text) as a function of a string).
  return sql;
}
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = { id: neonPath, filename: neonPath, loaded: true,
  exports: { neon: () => (...args) => makeSql()(...args) } };

// ── The stubbed model ─────────────────────────────────────────────────────
// modelScript: an array of turns, or a function (attempt, body, opts) → turn.
// A turn: { text, tools: [{name, input}], stop, startUsage, deltaUsage,
//   model, fallbackBlock, thinking, delayMs, throw: {status, message},
//   throwSync, midError: true (throw after the text) }.
const modelCalls = [];
let modelScript = null;
function* modelEvents(turn, body) {
  yield { type: 'message_start', message: { model: turn.model || body.model, ...(turn.startUsage !== undefined ? { usage: turn.startUsage } : {}) } };
  let index = 0;
  if (turn.fallbackBlock) {
    yield { type: 'content_block_start', index, content_block: { type: 'fallback', ...turn.fallbackBlock } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  if (turn.thinking) {
    yield { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } };
    yield { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: turn.thinking } };
    yield { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig-' + index } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  if (turn.text) {
    yield { type: 'content_block_start', index, content_block: { type: 'text' } };
    yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: turn.text } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  if (turn.midError) throw Object.assign(new Error('stream broke'), { status: undefined });
  for (const t of turn.tools || []) {
    yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `tu_${modelCalls.length}_${index}`, name: t.name } };
    yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(t.input || {}) } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  yield { type: 'message_delta', delta: { stop_reason: turn.stop || 'end_turn' }, ...(turn.deltaUsage !== undefined ? { usage: turn.deltaUsage } : {}) };
  yield { type: 'message_stop' };
}
function FakeAnthropic() {
  this.messages = {
    create: (body, opts) => {
      const i = modelCalls.length;
      modelCalls.push({ body: JSON.parse(JSON.stringify(body)), opts: JSON.parse(JSON.stringify(opts || {})) });
      mark('model', String(i));
      const turn = (typeof modelScript === 'function' ? modelScript(i, body, opts) : (modelScript && modelScript[i]))
        || { text: 'Here it is.', stop: 'end_turn' };
      if (turn.throwSync) throw Object.assign(new Error(turn.throwSync.message || 'bad field'), turn.throwSync);
      if (turn.throw) return Promise.reject(Object.assign(new Error(turn.throw.message || 'refused'), turn.throw));
      const gen = modelEvents(turn, body);
      const iter = { [Symbol.asyncIterator]: () => ({ next: () => {
        try { return Promise.resolve(gen.next()); } catch (e) { return Promise.reject(e); }
      } }) };
      return turn.delayMs ? sleep(turn.delayMs).then(() => iter) : Promise.resolve(iter);
    },
  };
}
const sdkPath = require.resolve('@anthropic-ai/sdk');
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const handler = require(root('api/ai/mathis.js'));
const stream_ = require(root('api/lib/mathis-stream.js'));
const tools_ = require(root('api/lib/mathis-tools.js'));

// ── The log, captured ─────────────────────────────────────────────────────
const logLines = [];
const realLog = console.log;
console.log = (...a) => {
  const s = a.map(String).join(' ');
  if (s.startsWith('[mathis]')) { logLines.push(s); return; }
  realLog(...a);
};
const answerLines = () => logLines.filter(l => l.startsWith('[mathis] answer '));
const answerLog = () => { const l = answerLines(); return l.length ? JSON.parse(l[l.length - 1].slice('[mathis] answer '.length)) : null; };

// ── Calling the endpoint ──────────────────────────────────────────────────
function tokenFor(roles) {
  return jwt.sign({ userId: USER_ID, username: 'tforeman', companyCode: COMPANY, role: 'level2',
    divisionRoles: roles, isPlatformAdmin: false }, process.env.JWT_SECRET);
}
function mkRes() {
  const res = { statusCode: null, body: null, headers: {}, raw: '', frames: [], doneAt: null };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; res.doneAt = ++seq; mark('json', ''); return res; };
  res.writeHead = (c, h) => { res.statusCode = c; Object.assign(res.headers, h || {}); return res; };
  res.write = chunk => {
    res.raw += String(chunk);
    const ev = (/^event: (.+)$/m.exec(String(chunk)) || [])[1];
    const data = (/^data: (.+)$/m.exec(String(chunk)) || [])[1];
    let parsed = null; try { parsed = JSON.parse(data); } catch (e) { parsed = null; }
    res.frames.push({ ev, data: parsed, at: ++seq });
    mark('frame', ev);
    if (ev === 'done') res.doneAt = seq;
    return true;
  };
  res.end = () => res;
  return res;
}
async function ask(body, { roles = { paving: 'level3' }, script = null, sse = false, db = {} } = {}) {
  dbOpts = Object.assign({ divisionRoles: roles }, db);
  statements = [];
  events.length = 0;
  modelCalls.length = 0;
  logLines.length = 0;
  modelScript = script;
  const headers = { authorization: `Bearer ${tokenFor(roles)}` };
  if (sse) headers.accept = 'text/event-stream';
  const res = mkRes();
  try { await handler({ method: 'POST', headers, body, query: {} }, res); }
  finally { modelScript = null; }
  return res;
}
const bodies = () => modelCalls.map(c => c.body);

// The current widget (m39): it claims 'ondemand', so a read it did not ask
// to see is kept on request. OLD_WIDGET is m31's claims, a copy open from
// before the change (RS1).
const WIDGET = ['query', 'library', 'open', 'preview', 'ondemand'];
const OLD_WIDGET = ['query', 'library', 'open', 'preview'];
const ANSWER_READ = { name: 'query_data', input: { dataset: 'jobs', columns: ['job', 'contract'] } };

(async () => {

// ── L1. One log line per question ─────────────────────────────────────────
console.log('\nL1. usage and timing, one log line per question');
{
  // collectTurn on its own: usage from message_start and message_delta.
  async function collect(events) {
    const it = { [Symbol.asyncIterator]: () => { let i = 0; return { next: () => Promise.resolve(i < events.length ? { value: events[i++], done: false } : { done: true }) }; } };
    return stream_.collectTurn(it, null, { now: (() => { let t = 1000; return () => (t += 5); })() });
  }
  const a = await collect([
    { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 1100, cache_read_input_tokens: 18400, cache_creation_input_tokens: 0, output_tokens: 1, speed: 'fast' } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi.' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 120 } },
    { type: 'message_delta', delta: {}, usage: { output_tokens: 140 } },
  ]);
  const u = a.usage || {};
  assert('collectTurn returns the call\'s usage: input, cache read and write, the last cumulative output',
    u.input === 1100 && u.cacheRead === 18400 && u.cacheWrite === 0 && u.output === 140, JSON.stringify(u));
  assert('  the speed that served it, and the model', u.speed === 'fast' && u.model === 'claude-opus-5-5', JSON.stringify(u));
  assert('  the time of the first event and of the first text, from the clock it is given',
    u.firstEventAt === 1005 && u.firstTextAt > u.firstEventAt, JSON.stringify([u.firstEventAt, u.firstTextAt]));
  const b = await collect([
    { type: 'message_start', message: { usage: 'garbled' } },
    { type: 'content_block_start', index: 0, content_block: { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'fallback-model' } } },
    { type: 'content_block_start', index: 1, content_block: { type: 'text' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 'many', speed: 'standard' } },
  ]);
  assert('a garbled or missing usage is null, never a guess; speed read from message_delta too',
    b.usage.input === null && b.usage.output === null && b.usage.speed === 'standard', JSON.stringify(b.usage));
  assert('  a fallback block is recorded as a switch between models',
    b.usage.fallbacks.length === 1 && b.usage.fallbacks[0].from === 'claude-opus-5-5' && b.usage.fallbacks[0].to === 'fallback-model',
    JSON.stringify(b.usage.fallbacks));
  assert('  and the answer is collected as before', b.text === 'ok' && b.stopReason === 'end_turn', JSON.stringify([b.text, b.stopReason]));

  // Through the handler: a two-call question.
  const QUESTION = 'which jobs on Sample Field Job A are over budget, secret words xyzzy';
  const r = await ask({ message: QUESTION, division: 'paving', renders: WIDGET }, { sse: true, script: [
    { tools: [ANSWER_READ], stop: 'tool_use', startUsage: { input_tokens: 900, cache_read_input_tokens: 18000, cache_creation_input_tokens: 0, output_tokens: 1 }, deltaUsage: { output_tokens: 80 } },
    { text: 'Two jobs are over.', stop: 'end_turn', startUsage: { input_tokens: 3000, cache_read_input_tokens: 18000, cache_creation_input_tokens: 0, output_tokens: 1, speed: 'fast' }, deltaUsage: { output_tokens: 300, speed: 'fast' } },
  ] });
  const lines = answerLines();
  assert('one [mathis] answer line for the question', lines.length === 1, String(lines.length));
  const log = answerLog() || {};
  assert('  one record per model call, with its tokens',
    Array.isArray(log.calls) && log.calls.length === 2 && log.calls[0].in === 900 && log.calls[0].cr === 18000 && log.calls[0].out === 80
      && log.calls[1].out === 300, JSON.stringify(log.calls));
  assert('  each call\'s speed: as reported, else what was sent',
    log.calls && log.calls[1].speed === 'fast' && typeof log.calls[0].speed === 'string', JSON.stringify(log.calls && log.calls.map(c => c.speed)));
  assert('  ms to the first event and the call\'s ms are numbers',
    log.calls && log.calls.every(c => typeof c.first === 'number' && typeof c.ms === 'number'), JSON.stringify(log.calls));
  assert('  the tool read and its ms', Array.isArray(log.tools) && log.tools.length === 1 && log.tools[0].name === 'query_data'
    && typeof log.tools[0].ms === 'number', JSON.stringify(log.tools));
  assert('  the outcome', log.outcome === 'answered', log.outcome);
  assert('  and no word of the question, the answer or a job name in it',
    !/xyzzy|Sample Field Job|over budget|Two jobs/.test(lines[0] || ''), lines[0]);

  // A failed call: still one line, with the status.
  const e = await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: () => ({ throw: { status: 500, message: 'down' } }) });
  const el = answerLog() || {};
  assert('a question that fails still logs one line, with the status only',
    answerLines().length === 1 && el.outcome === 'error' && el.status === 500 && e.statusCode === 502, JSON.stringify(el));

  // The fallback option dropped on a 400: said in the line.
  await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: (i, body) => (
    body.fallbacks ? { throw: { status: 400, message: 'unknown beta' } } : { text: 'Hello.', stop: 'end_turn' }) });
  const dl = answerLog() || {};
  assert('a call that had to be sent again without the fallback option says so (a status only)',
    dl.calls && dl.calls.length === 1 && /fallbacks:400/.test(JSON.stringify(dl.calls[0])), JSON.stringify(dl.calls));
}

// ── W1. "Working it out" once the reads are done ──────────────────────────
console.log('\nW1. the status line after the reads');
{
  const r = await ask({ message: 'what is the contract on each job', division: 'paving', renders: WIDGET }, { sse: true, script: [
    { tools: [ANSWER_READ], stop: 'tool_use' },
    { text: 'The contracts are listed.', stop: 'end_turn' },
  ] });
  const order = r.frames.map(f => (f.ev === 'step' ? `step:${f.data && f.data.label}` : f.ev));
  const read = order.findIndex(e => /^step:/.test(e) && e !== 'step:Working it out');
  const working = order.indexOf('step:Working it out');
  const firstText = order.indexOf('text');
  assert('the stream says "Working it out" after the read and before the answer\'s words',
    read >= 0 && working > read && firstText > working && order[order.length - 1] === 'done', order.join(' '));
  const j = await ask({ message: 'what is the contract on each job', division: 'paving', renders: WIDGET }, { script: [
    { tools: [ANSWER_READ], stop: 'tool_use' },
    { text: 'The contracts are listed.', stop: 'end_turn' },
  ] });
  assert('  and the JSON body\'s steps list carries it after the read',
    j.body && Array.isArray(j.body.steps) && j.body.steps.length === 2 && j.body.steps[1] === 'Working it out', JSON.stringify(j.body && j.body.steps));
  const g = await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { sse: true, script: [{ text: 'Hello.', stop: 'end_turn' }] });
  assert('  a question with no read gets no such step', !g.frames.some(f => f.ev === 'step'), JSON.stringify(g.frames.map(f => f.ev)));
}

// ── D1. The done frame sooner ─────────────────────────────────────────────
console.log('\nD1. the done frame does not wait on the shared count, and still waits for the write');
{
  const SHARES = /mathis_thread_shares/;
  const WRITE = /INSERT INTO mathis_messages/;
  const r = await ask({ message: 'what is the contract on each job', division: 'all', renders: WIDGET }, { sse: true,
    db: { hold: [{ re: SHARES, ms: 250 }, { re: WRITE, ms: 120 }] },
    script: [{ tools: [ANSWER_READ], stop: 'tool_use', delayMs: 300 }, { text: 'Listed.', stop: 'end_turn' }] });
  const share = statements.find(x => SHARES.test(x.text));
  const firstModel = events.find(e => e.kind === 'model');
  const lastModel = events.filter(e => e.kind === 'model').pop();
  assert('the shared count is asked beside the first model call, not after the answer',
    share && firstModel && lastModel && lastModel !== firstModel && share.startedAt < lastModel.at && Math.abs(share.startedAt - firstModel.at) <= 3,
    JSON.stringify({ share: share && share.startedAt, first: firstModel && firstModel.at, last: lastModel && lastModel.at }));
  assert('  so it has landed before the answer call is even made',
    share && lastModel && share.landedAt < lastModel.at, JSON.stringify({ landed: share && share.landedAt, model: lastModel && lastModel.at }));
  const done = r.frames.find(f => f.ev === 'done');
  assert('  and its value is still in the done frame', done && done.data && done.data.sharedUnseen === 0, JSON.stringify(done && done.data));
  const write = statements.find(x => WRITE.test(x.text));
  assert('the done frame still comes after the conversation\'s write lands (a held write holds it)',
    write && r.doneAt && write.landedAt < r.doneAt, JSON.stringify({ write: write && write.landedAt, done: r.doneAt }));

  // The gap row follows the conversation's write (learning plan, part 8): it
  // carries the conversation's and the answer's ids, which the write makes.
  // Only a turn with a gap pays that one extra round; the done frame still
  // waits for both.
  const GAP = /INSERT INTO mathis_gaps/;
  const g2 = await ask({ message: 'how is the quarry doing', division: 'paving', renders: WIDGET }, { sse: true,
    db: { hold: [{ re: GAP, ms: 120 }, { re: WRITE, ms: 120 }] },
    script: [{ tools: [{ name: 'get_division_figures', input: { division: 'quarry' } }], stop: 'tool_use' }, { text: 'I cannot see that.', stop: 'end_turn' }] });
  const gap = statements.find(x => GAP.test(x.text));
  const w2 = statements.find(x => WRITE.test(x.text));
  assert('the gap row starts once the conversation\'s write has landed, with the conversation\'s id',
    gap && w2 && gap.startedAt > w2.landedAt && gap.values.includes(501),
    JSON.stringify({ gap: gap && [gap.startedAt, gap.landedAt, gap.values], write: w2 && [w2.startedAt, w2.landedAt] }));
  assert('  and the done frame still waits for the gap row', gap && g2.doneAt && gap.landedAt < g2.doneAt,
    JSON.stringify({ gap: gap && gap.landedAt, done: g2.doneAt }));
  const p = await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { sse: true, script: [{ text: 'Hello.', stop: 'end_turn' }] });
  const pd = p.frames.find(f => f.ev === 'done');
  assert('a division panel never asks for the count and its done frame has none',
    !statements.some(x => SHARES.test(x.text)) && pd && !('sharedUnseen' in pd.data), JSON.stringify(pd && pd.data));
}

// ── K1. A cache breakpoint after the read tools; the prefix stays byte-stable ──
console.log('\nK1. the tools breakpoint, and the request prefix between calls');
{
  // Every cache_control marker taken out, so what is left is what the cache keys on.
  const strip = x => JSON.parse(JSON.stringify(x, (k, v) => (k === 'cache_control' ? undefined : v)));
  const marks = b => JSON.stringify([b.tools, b.system, b.messages]).split('"cache_control"').length - 1;
  const markedAt = b => (b.tools || []).map((t, i) => (t.cache_control ? i : -1)).filter(i => i >= 0);
  // Request N's tools, system and messages (markers stripped) are a byte
  // prefix of request N+1's: the tools and system the same bytes, and each
  // earlier message unchanged in place.
  function prefixHolds(bs) {
    for (let i = 0; i + 1 < bs.length; i++) {
      const a = strip(bs[i]), b = strip(bs[i + 1]);
      if (JSON.stringify(a.tools) !== JSON.stringify(b.tools)) return `tools differ between call ${i} and ${i + 1}`;
      if (JSON.stringify(a.system) !== JSON.stringify(b.system)) return `system differs between call ${i} and ${i + 1}`;
      if (b.messages.length < a.messages.length) return `messages shrank at call ${i + 1}`;
      for (let m = 0; m < a.messages.length; m++) {
        if (JSON.stringify(a.messages[m]) !== JSON.stringify(b.messages[m])) return `message ${m} changed between call ${i} and ${i + 1}`;
      }
      const ja = JSON.stringify(a.messages);
      if (!JSON.stringify(b.messages).startsWith(ja.slice(0, -1))) return `messages of call ${i} are not a byte prefix of call ${i + 1}'s`;
    }
    return '';
  }
  const OWNER = { paving: 'level3', turf: 'level3' };
  // An owner's console question that takes three calls.
  await ask({ message: 'check the jobs then compare contracts', division: 'all', renders: WIDGET }, { roles: OWNER, script: [
    { tools: [{ name: 'get_division_figures', input: { division: 'paving' } }], stop: 'tool_use', thinking: 'which division' },
    { tools: [ANSWER_READ], stop: 'tool_use', thinking: 'now the jobs' },
    { text: 'Compared.', stop: 'end_turn' },
  ] });
  const ob = bodies();
  assert('an owner console question: three calls, each with one marker on its last tool and one on the system text',
    ob.length === 3 && ob.every(b => markedAt(b).length === 1 && markedAt(b)[0] === b.tools.length - 1
      && b.system.length === 1 && b.system[0].cache_control && b.system[0].cache_control.type === 'ephemeral'),
    JSON.stringify(ob.map(b => [markedAt(b), b.tools.length])));
  assert('  never more than four breakpoints in a request, and none inside messages',
    ob.every(b => marks(b) <= 4 && !JSON.stringify(b.messages).includes('cache_control')), JSON.stringify(ob.map(marks)));
  const op = prefixHolds(ob);
  assert('  each request\'s tools, system and messages are a byte prefix of the next one\'s', !op, op);
  const ownerTools = JSON.stringify(ob[0].tools) + JSON.stringify(ob[0].system);
  await ask({ message: 'how many jobs are there', division: 'all', renders: WIDGET }, { roles: OWNER, script: [{ text: 'Three.', stop: 'end_turn' }] });
  assert('  a second question by the same login sends byte-identical tools and system',
    bodies().length === 1 && JSON.stringify(bodies()[0].tools) + JSON.stringify(bodies()[0].system) === ownerTools);
  assert('  and still carries exactly one tool marker (the shared definitions are never marked)',
    markedAt(bodies()[0]).length === 1);

  // A change question: the change tools come after the reads, and the marker
  // stays on the last read tool, so the reads are read from the cache.
  const ACT = WIDGET.concat(['action']);
  await ask({ message: 'what is on PO-1', division: 'all', renders: ACT, turnId: 'turn-k1-plain-0001' }, { roles: OWNER, script: [{ text: 'A PO.', stop: 'end_turn' }] });
  const plainNames = new Set(bodies()[0].tools.map(t => t.name));
  await ask({ message: 'add a delivery of 10 tons to PO-1', division: 'all', renders: ACT, turnId: 'turn-k1-change-0001' }, { roles: OWNER, script: [{ text: 'Which line?', stop: 'end_turn' }] });
  const cb = bodies()[0];
  const names = cb.tools.map(t => t.name);
  const lastRead = names.map((n, i) => (plainNames.has(n) ? i : -1)).filter(i => i >= 0).pop();
  assert('a change question: change tools follow the reads, and the one tool marker is on the last read tool',
    names.length > lastRead + 1 && names.slice(lastRead + 1).every(n => !plainNames.has(n))
      && markedAt(cb).length === 1 && markedAt(cb)[0] === lastRead,
    JSON.stringify({ marked: markedAt(cb), lastRead, n: names.length, after: names.slice(lastRead + 1) }));

  // A level 1 floating-panel question, two calls.
  await ask({ message: 'what is the contract on each job', division: 'paving', renders: WIDGET }, { roles: { paving: 'level1' }, script: [
    { tools: [ANSWER_READ], stop: 'tool_use' }, { text: 'Listed.', stop: 'end_turn' },
  ] });
  const lb = bodies();
  const lp = prefixHolds(lb);
  assert('a level 1 floating-panel question: one tool marker, on its last tool, and the prefix holds',
    lb.length === 2 && lb.every(b => markedAt(b).length === 1 && markedAt(b)[0] === b.tools.length - 1) && !lp, lp || JSON.stringify(lb.map(markedAt)));

  // The helper on its own never touches what it is given.
  const defs = [{ name: 'a' }, { name: 'b' }, { name: 'propose_x' }];
  const out = handler.withToolsBreakpoint(defs, new Set(['propose_x']));
  assert('withToolsBreakpoint marks a copy of the last read tool and leaves the definitions alone',
    out[1].cache_control && !defs[1].cache_control && out[1] !== defs[1] && out[0] === defs[0] && out[2] === defs[2] && !out[2].cache_control);
}

// ── M1. Mathis moves to the newer model ───────────────────────────────────
console.log('\nM1. the model, thinking, effort and tool_choice on every call');
{
  // Eight calls: the eighth is the last the loop may make, so it is sent
  // with tool_choice none (the only forced choice the newer model accepts).
  const script = [];
  for (let i = 0; i < 7; i++) script.push({ tools: [{ name: 'get_division_figures', input: { division: 'paving' } }], stop: 'tool_use' });
  script.push({ text: 'Done.', stop: 'end_turn' });
  await ask({ message: 'go through paving several times', division: 'paving', renders: WIDGET }, { script });
  const bs = bodies();
  assert('every call goes to the newer model id with a 16000 token cap',
    bs.length === 8 && bs.every(b => b.model === 'claude-opus-5-5' && b.max_tokens === 16000), JSON.stringify(bs.map(b => [b.model, b.max_tokens])));
  assert('  thinking is adaptive on every call (never disabled, never a token budget)',
    bs.every(b => b.thinking && b.thinking.type === 'adaptive' && Object.keys(b.thinking).length === 1), JSON.stringify(bs.map(b => b.thinking)));
  assert('  effort is set on every call: low on the first, medium after',
    bs.every(b => b.output_config && typeof b.output_config.effort === 'string')
      && bs[0].output_config.effort === 'low' && bs.slice(1).every(b => b.output_config.effort === 'medium'),
    JSON.stringify(bs.map(b => b.output_config)));
  assert('  tool_choice is absent, or none on the last call (a forced any/tool is a 400 on the newer model)',
    bs.slice(0, 7).every(b => !('tool_choice' in b)) && bs[7].tool_choice && bs[7].tool_choice.type === 'none'
      && bs.every(b => !b.tool_choice || b.tool_choice.type === 'none'), JSON.stringify(bs.map(b => b.tool_choice || null)));
}

// ── F1. Mathis uses fast mode ─────────────────────────────────────────────
console.log('\nF1. fast mode on every call, and a refused fast call never costs the answer');
{
  const assistants = b => (b.messages || []).filter(m => m.role === 'assistant').length;
  // Each turn reports the speed it was served at, as the API does.
  const served = (turn, body) => Object.assign({ deltaUsage: { output_tokens: 10, speed: body.speed || 'standard' } }, turn);
  // A two-call question: a read, then the answer. `refuse(i, body)` may
  // return a turn (a throw, a refusal) for an attempt instead.
  const twoCalls = refuse => (i, body) => {
    const r = refuse && refuse(i, body);
    if (r) return r;
    return served(assistants(body) === 0 ? { tools: [ANSWER_READ], stop: 'tool_use' } : { text: 'The contract is $123,894.', stop: 'end_turn' }, body);
  };
  const realNow = handler.clock.now;
  let now = 5e12;
  handler.clock.now = () => now;
  const reset = () => { handler.speedHold.until = 0; handler.speedHold.why = null; };
  const noSpeed = b => !('speed' in b);
  const bodyLess = (b, k) => { const c = JSON.parse(JSON.stringify(b)); delete c[k]; return JSON.stringify(c); };
  try {
    assert('MATHIS_SPEED is fast (one constant; null turns it off)', handler.MATHIS_SPEED === 'fast');

    reset();
    const a = await ask({ message: 'what is the contract on Sample Field Job A', division: 'paving', renders: WIDGET }, { script: twoCalls() });
    assert('every call carries speed fast, the newer model id, the fallback option, and no SDK retries',
      modelCalls.length === 2 && modelCalls.every(c => c.body.speed === 'fast' && c.body.model === 'claude-opus-5-5'
        && c.body.fallbacks === 'default' && c.opts.maxRetries === 0 && c.opts.headers && c.opts.headers['anthropic-beta'] === 'server-side-fallback-2026-07-01'),
      JSON.stringify(modelCalls.map(c => [c.body.speed, c.body.model, c.body.fallbacks, c.opts.maxRetries])));
    const al = answerLog() || {};
    assert('  the log line names the speed that served each call, and that fast was asked',
      a.body && a.body.ok && al.speedAsked === 'fast' && al.calls.length === 2 && al.calls.every(c => c.speed === 'fast') && !al.speedSwitched,
      JSON.stringify(al));

    // A fast-limit 429 on the second call.
    reset();
    const r429 = await ask({ message: 'what is the contract on Sample Field Job A', division: 'paving', renders: WIDGET }, { sse: true,
      script: twoCalls((i, body) => (body.speed && assistants(body) === 1
        ? { throw: { status: 429, message: 'rate limited: fast mode', headers: { 'retry-after': '30' } } } : null)) });
    const mc = modelCalls.map(c => c);
    assert('a fast 429: the same call is sent again at once at standard speed, with the SDK\'s usual retries',
      mc.length === 3 && mc[0].body.speed === 'fast' && mc[1].body.speed === 'fast' && noSpeed(mc[2].body)
        && mc[2].opts.maxRetries === undefined && mc[2].body.fallbacks === 'default',
      JSON.stringify(mc.map(c => [c.body.speed || '-', c.opts.maxRetries])));
    assert('  the standard body is the fast body apart from speed (the prefix holds at both speeds)',
      bodyLess(mc[1].body, 'speed') === JSON.stringify(mc[2].body));
    const doneA = r429.frames.find(f => f.ev === 'done');
    assert('  and the answer still arrives', doneA && /123,894/.test(r429.frames.filter(f => f.ev === 'text').map(f => f.data && f.data.text).join('')),
      JSON.stringify(r429.frames.map(f => f.ev)));
    const l429 = answerLog() || {};
    assert('  the log line: fast, then standard with the reason (a status only)',
      l429.calls && l429.calls.length === 2 && l429.calls[0].speed === 'fast' && l429.calls[1].speed === 'standard'
        && l429.calls[1].switched === 'fast refused: 429' && l429.speedSwitched === 'fast refused: 429', JSON.stringify(l429));
    // The next questions on this instance go standard until retry-after.
    now += 10 * 1000;
    await ask({ message: 'what is the contract on Sample Field Job A', division: 'paving', renders: WIDGET }, { script: twoCalls() });
    assert('  a question 10 s later (inside retry-after 30 s) goes standard from its first call, and says it was held',
      modelCalls.length === 2 && modelCalls.every(c => noSpeed(c.body)) && (answerLog() || {}).speedHeld === '429', JSON.stringify(answerLog()));
    now += 25 * 1000;
    await ask({ message: 'what is the contract on Sample Field Job A', division: 'paving', renders: WIDGET }, { script: twoCalls() });
    assert('  and once it has passed, fast again', modelCalls.length === 2 && modelCalls.every(c => c.body.speed === 'fast'));

    // Later calls in the question stay standard: a 429 on the FIRST call.
    reset();
    await ask({ message: 'what is the contract on Sample Field Job A', division: 'paving', renders: WIDGET }, {
      script: twoCalls((i, body) => (body.speed ? { throw: { status: 429, message: 'too many' } } : null)) });
    assert('a fast 429 on the first call: every later call of the question is standard (one switch)',
      modelCalls.length === 3 && modelCalls[0].body.speed === 'fast' && noSpeed(modelCalls[1].body) && noSpeed(modelCalls[2].body),
      JSON.stringify(modelCalls.map(c => c.body.speed || '-')));
    now += 61 * 1000;   // past the 60 s hold a 429 without retry-after gets

    // A 400 that names speed.
    reset();
    const r400 = await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: (i, body) => (body.speed
      ? { throw: { status: 400, message: 'speed: fast mode is not available for this model' } } : served({ text: 'Hello.', stop: 'end_turn' }, body)) });
    assert('a 400 naming speed: sent again at standard speed, the fallback option kept',
      r400.body && r400.body.ok && modelCalls.length === 2 && noSpeed(modelCalls[1].body) && modelCalls[1].body.fallbacks === 'default',
      JSON.stringify(modelCalls.map(c => [c.body.speed || '-', c.body.fallbacks || '-'])));
    now += 9 * 60 * 1000;
    await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: twoCalls() });
    assert('  held at standard for ten minutes on this instance (9 minutes later: standard)', modelCalls.every(c => noSpeed(c.body)));
    now += 2 * 60 * 1000;
    await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: twoCalls() });
    assert('  (11 minutes later: fast again)', modelCalls.length >= 1 && modelCalls.every(c => c.body.speed === 'fast'));

    // A 400 that names only the fallback option keeps fast; that attempt's 429 goes standard without it.
    reset();
    const rfb = await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: (i, body) => {
      if (body.fallbacks) return { throw: { status: 400, message: 'fallbacks: unknown field for this beta' } };
      if (body.speed) return { throw: { status: 429, message: 'too many' } };
      return served({ text: 'Hello.', stop: 'end_turn' }, body);
    } });
    const fb = modelCalls.map(c => c.body);
    assert('a 400 naming only the fallback option: fast again without it; that attempt\'s 429: standard without it',
      rfb.body && rfb.body.ok && fb.length === 3 && fb[0].speed === 'fast' && fb[0].fallbacks === 'default'
        && fb[1].speed === 'fast' && !('fallbacks' in fb[1]) && modelCalls[1].opts.maxRetries === 0
        && noSpeed(fb[2]) && !('fallbacks' in fb[2]),
      JSON.stringify(fb.map(b => [b.speed || '-', b.fallbacks || '-'])));
    const lfb = answerLog() || {};
    assert('  the log line says the fallback option was dropped and why fast did not serve',
      lfb.calls && lfb.calls[0].dropped === 'fallbacks:400' && lfb.calls[0].switched === 'fast refused: 429' && lfb.calls[0].speed === 'standard',
      JSON.stringify(lfb.calls));
    now += 61 * 1000;
    reset();
    await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: (i, body) => (body.fallbacks
      ? { throw: { status: 400, message: 'unknown beta' } } : served({ text: 'Hello.', stop: 'end_turn' }, body)) });
    assert('  (and when fast without the option works, it serves fast)',
      modelCalls.length === 2 && modelCalls[1].body.speed === 'fast' && (answerLog() || { calls: [{}] }).calls[0].speed === 'fast');

    // A genuine 400 on every rung is raised as today.
    reset();
    const bad = await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: () => ({ throw: { status: 400, message: 'messages: roles must alternate' } }) });
    assert('a genuine 400 on every rung: at most three attempts, then "Mathis could not answer that just now"',
      modelCalls.length === 3 && bad.statusCode === 502 && /could not answer/.test(JSON.stringify(bad.body)), JSON.stringify([modelCalls.length, bad.statusCode, bad.body]));

    // 5xx, 529, a dropped connection, an SDK objection: standard with retries.
    for (const [label, turn] of [['a 500', { throw: { status: 500, message: 'server error' } }],
      ['a 529 (overloaded)', { throw: { status: 529, message: 'overloaded' } }],
      ['a dropped connection', { throw: { message: 'Connection error.', name: 'APIConnectionError' } }],
      ['an error raised before the request went out', { throwSync: { message: 'unknown parameter speed' } }]]) {
      reset();
      const x = await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: (i, body) => (body.speed ? turn : served({ text: 'Hello.', stop: 'end_turn' }, body)) });
      assert(`${label} on fast: the same call at standard speed with the SDK's retries, and the answer arrives`,
        x.body && x.body.ok && modelCalls.length === 2 && noSpeed(modelCalls[1].body) && modelCalls[1].opts.maxRetries === undefined,
        JSON.stringify([x.statusCode, modelCalls.map(c => [c.body.speed || '-', c.opts.maxRetries])]));
      assert('  and it holds no later question at standard speed', handler.speedHold.until === 0);
    }

    // A fast refusal before any text: once more at standard speed.
    reset();
    const rr = await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: (i, body) => (body.speed
      ? { stop: 'refusal' } : served({ text: 'Hello.', stop: 'end_turn' }, body)) });
    assert('a fast call refused before any text is sent once more at standard speed, with the fallback option',
      rr.body && rr.body.ok && rr.body.answer === 'Hello.' && modelCalls.length === 2 && noSpeed(modelCalls[1].body) && modelCalls[1].body.fallbacks === 'default',
      JSON.stringify([rr.body && rr.body.answer, modelCalls.map(c => c.body.speed || '-')]));
    const lr = answerLog() || {};
    assert('  the log has both calls, the refused fast one and the standard one',
      lr.calls && lr.calls.length === 2 && lr.calls[0].stop === 'refusal' && lr.calls[1].switched === 'fast refused: refusal', JSON.stringify(lr.calls));
    reset();
    const rs = await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: () => ({ stop: 'refusal' }) });
    assert('  refused at standard speed too: today\'s refused answer, after two calls',
      rs.body && rs.body.ok && /can't answer that one/.test(rs.body.answer) && modelCalls.length === 2, JSON.stringify([rs.body && rs.body.answer, modelCalls.length]));

    // A stream that breaks.
    reset();
    const mid = await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { sse: true, script: () => ({ text: 'Partial words', midError: true }) });
    const midText = mid.frames.filter(f => f.ev === 'text').map(f => f.data && f.data.text).join('');
    assert('a fast stream that breaks after text: today\'s error, no second call, the text not doubled',
      modelCalls.length === 1 && mid.frames.some(f => f.ev === 'error') && midText === 'Partial words', JSON.stringify([modelCalls.length, midText, mid.frames.map(f => f.ev)]));
    reset();
    const mid2 = await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: (i, body) => (body.speed
      ? { thinking: 'hm', midError: true } : served({ text: 'Hello.', stop: 'end_turn' }, body)) });
    assert('a fast stream that breaks before any text: sent once more at standard speed, and answered',
      mid2.body && mid2.body.ok && mid2.body.answer === 'Hello.' && modelCalls.length === 2 && noSpeed(modelCalls[1].body),
      JSON.stringify([mid2.statusCode, mid2.body && mid2.body.answer, modelCalls.length]));
    reset();
    const mid3 = await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: () => ({ thinking: 'hm', midError: true }) });
    assert('  and if the standard one breaks too: today\'s error', mid3.statusCode === 502 && modelCalls.length === 2, String(mid3.statusCode));

    // MATHIS_SPEED = null: the one-line off switch.
    const Module = require('module');
    const file = root('api/ai/mathis.js');
    const src = fs.readFileSync(file, 'utf8');
    const offSrc = src.replace("const MATHIS_SPEED = 'fast';", 'const MATHIS_SPEED = null;');
    const off = new Module(file, module);
    off.filename = file;
    off.paths = Module._nodeModulePaths(path.dirname(file));
    off._compile(offSrc, file);
    assert('MATHIS_SPEED is one line in api/ai/mathis.js', offSrc !== src && off.exports.MATHIS_SPEED === null);
    const realHandler = handler;
    statements = []; modelCalls.length = 0; logLines.length = 0;
    dbOpts = { divisionRoles: { paving: 'level3' } };
    modelScript = twoCalls();
    const offRes = mkRes();
    try {
      await off.exports({ method: 'POST', headers: { authorization: `Bearer ${tokenFor({ paving: 'level3' })}` },
        body: { message: 'what is the contract', division: 'paving', renders: WIDGET }, query: {} }, offRes);
    } finally { modelScript = null; }
    void realHandler;
    assert('  set to null: no speed key on any call, the fallback option as before, the SDK\'s usual retries',
      offRes.body && offRes.body.ok && modelCalls.length === 2 && modelCalls.every(c => noSpeed(c.body) && c.body.fallbacks === 'default' && c.opts.maxRetries === undefined),
      JSON.stringify(modelCalls.map(c => [c.body.speed || '-', c.opts.maxRetries])));
    const offLog = answerLog() || {};
    assert('  and the log says standard was asked', offLog.speedAsked === 'standard' && offLog.calls.every(c => c.speed === 'standard'), JSON.stringify(offLog));
  } finally { handler.clock.now = realNow; reset(); }
}

// ── T1. Tables only when asked: the server and the prompt ─────────────────
console.log('\nT1. a read is drawn only when the user asked to see rows');
{
  const evs = r => r.frames.map(f => f.ev);
  const onlyAnswer = show => [{ tools: [{ name: 'query_data', input: Object.assign({ dataset: 'jobs', columns: ['job', 'contract'] }, show ? { show } : {}) }], stop: 'tool_use' },
    { text: 'Sample Field Job A has the largest contract, $123,894, of 3 jobs.', stop: 'end_turn' }];

  // The default: kept on request, never drawn.
  const s1 = await ask({ message: 'which job has the biggest contract', division: 'paving', renders: WIDGET }, { sse: true, script: onlyAnswer() });
  const od = s1.frames.filter(f => f.ev === 'ondemand');
  assert('a read with no show: one ondemand frame (the rows, in the figures shape), no figures frame',
    od.length === 1 && !evs(s1).includes('figures') && od[0].data && od[0].data.kind === 'query' && od[0].data.rows.length === 3 && !('limits' in od[0].data),
    evs(s1).join(','));
  const j1 = await ask({ message: 'which job has the biggest contract', division: 'paving', renders: WIDGET }, { script: onlyAnswer('answer') });
  assert('  JSON: the rows in onDemand, never in digests or digest',
    j1.body && j1.body.digests.length === 0 && j1.body.digest === null && Array.isArray(j1.body.onDemand) && j1.body.onDemand.length === 1,
    JSON.stringify({ d: j1.body && j1.body.digests.length, o: j1.body && (j1.body.onDemand || []).length }));
  const l1 = answerLog() || {};
  assert('  the log line counts it (ondemand 1) and says the words did not ask for rows',
    l1.shown && l1.shown.ondemand === 1 && l1.shown.table === 0 && l1.asksForRows === false, JSON.stringify(l1.shown) + ' ' + l1.asksForRows);

  // show "table": drawn as before.
  const s2 = await ask({ message: 'list the jobs and their contracts', division: 'paving', renders: WIDGET }, { sse: true, script: onlyAnswer('table') });
  assert('a read with show "table": drawn as figures, nothing kept on request',
    evs(s2).filter(e => e === 'figures').length === 1 && !evs(s2).includes('ondemand'), evs(s2).join(','));
  const l2 = answerLog() || {};
  assert('  the log line counts it (table 1), and the words asked for rows', l2.shown && l2.shown.table === 1 && l2.asksForRows === true, JSON.stringify(l2));

  // show "check": a lookup, as before.
  const s3 = await ask({ message: 'what is the contract on sample field job a', division: 'paving', renders: WIDGET }, { sse: true, script: [
    { tools: [{ name: 'query_data', input: { dataset: 'jobs', columns: ['job'], show: 'check' } }], stop: 'tool_use' },
    { text: 'Which one?', stop: 'end_turn' }] });
  assert('a read with show "check": a lookup, never drawn nor kept on request',
    evs(s3).filter(e => e === 'lookup').length === 1 && !evs(s3).includes('figures') && !evs(s3).includes('ondemand'), evs(s3).join(','));

  // get_division_figures and get_job_history the same way.
  const s4 = await ask({ message: 'how is paving doing', division: 'paving', renders: WIDGET }, { sse: true, script: [
    { tools: [{ name: 'get_division_figures', input: { division: 'paving' } }], stop: 'tool_use' }, { text: 'Paving is fine.', stop: 'end_turn' }] });
  assert('get_division_figures with no show: kept on request', evs(s4).includes('ondemand') && !evs(s4).includes('figures'), evs(s4).join(','));

  // presentFor, every branch.
  // The current widget claims 'ondemand' (opts.ondemand); RS1 holds what
  // a copy that does not claim it gets.
  const P = (n, i, d, o) => tools_.presentFor(n, i, d, Object.assign({ ondemand: true }, o || {}));
  const q = { kind: 'query', dataset: 'jobs', rows: [] };
  assert('presentFor: answer (or nothing) → ondemand, table → table, check → check',
    P('query_data', {}, q) === 'ondemand' && P('query_data', { show: 'answer' }, q) === 'ondemand' && P('query_data', { show: ' Table ' }, q) === 'table'
      && P('query_data', { show: 'check' }, q) === 'check' && P('get_job_history', {}, { kind: 'history' }) === 'ondemand');
  assert('  show "file" on a widget that previews → file; on one that does not → table (the user asked to see the files)',
    P('query_data', { show: 'file' }, q, { previews: true }) === 'file' && P('query_data', { show: 'file' }, q, { previews: false }) === 'table');
  assert('  a documents query is drawn whatever show says (its file names open)',
    P('query_data', {}, { kind: 'query', dataset: 'documents' }) === 'table' && P('query_data', { show: 'answer' }, { kind: 'query', dataset: 'documents' }) === 'table');
  assert('  folder listings and finds by name are drawn; asking which job is a check',
    P('browse_files', {}, { kind: 'browse' }) === 'table' && P('find_files', { show: 'answer' }, { kind: 'browse' }) === 'table');
  assert('  the library\'s sources, a job file read and the plan tools are drawn (they take no show)',
    P('search_library', {}, { kind: 'library' }) === 'table' && P('read_library_document', {}, { kind: 'library' }) === 'table'
      && P('read_job_document', {}, { kind: 'library' }) === 'table' && P('plan_sets', {}, { kind: 'plans' }) === 'table' && P('plan_compare', {}, { kind: 'plans' }) === 'table');
  assert('  get_my_records takes show: nothing → ondemand, table → table',
    P('get_my_records', {}, { kind: 'personal' }) === 'ondemand' && P('get_my_records', { show: 'table' }, { kind: 'personal' }) === 'table');
  assert('  a job search that matched nothing is always a check',
    P('get_division_figures', { show: 'table' }, { kind: 'jobs', searchedEveryJob: true, includedProjects: 0 }) === 'check');

  // The tools the model is offered say so.
  await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: [{ text: 'Hello.', stop: 'end_turn' }] });
  const defs = bodies()[0].tools;
  const def = n => defs.find(t => t.name === n) || {};
  const showOfDef = n => ((def(n).input_schema || {}).properties || {}).show;
  assert('the tools that return figures take show answer, table or check (get_my_records too)',
    ['query_data', 'get_division_figures', 'get_my_records'].every(n => showOfDef(n) && JSON.stringify(showOfDef(n).enum.filter(v => v !== 'file')) === JSON.stringify(['answer', 'table', 'check'])),
    JSON.stringify(['query_data', 'get_division_figures', 'get_my_records'].map(n => showOfDef(n) && showOfDef(n).enum)));
  const sd = (showOfDef('query_data') || {}).description || '';
  assert('  and say "answer" is not drawn (the words carry the figures) and "table" is for rows the user asked to see',
    /"answer" \(the default\): what your answer is built from; it is not drawn, so your words carry the figures asked for/.test(sd)
      && /"table": the user asked to see rows/.test(sd) && !/this result is the answer, drawn under your reply as a table/.test(sd), sd);
  assert('  query_data\'s words: answer from a read that holds it, never read again only to change what is shown',
    /never read again only to change what is shown/.test(def('query_data').description || '')
      && !/a read with show "answer" \(the default\) is drawn for the user as a table/.test(def('query_data').description || ''));
  assert('  get_division_figures\'s words: drawn only with show "table"',
    /drawn under your reply only with `show` "table"/.test(def('get_division_figures').description || '')
      && !/Each result is drawn under your reply unless/.test(def('get_division_figures').description || ''));

  // The prompt: the words are the answer.
  const S = handler.SYSTEM;
  assert('the prompt: reads are not drawn unless asked; "table" only for a question that asks to see rows',
    /Reads are not drawn unless the user asked to see rows\./.test(S) && /A read with show "table" is drawn under your reply as a table, and is only for a question that asks to see rows/.test(S)
      && !/Every read with show "answer" \(the default\) is drawn under your reply as a table/.test(S));
  assert('  your words are the answer: the asked figures in plain words, and the figures a worked-out number came from',
    /Your words are the answer: the rows you read are not shown unless the user asked to see them\. Give the figures that were asked for in plain words/.test(S)
      && /and the figures a worked-out number came from/.test(S));
  assert('  a long list: the few that matter most, how many in all, and that the full list can be shown',
    /a longer one gets the few that matter most, how many there are in all, and one line saying the full list can be shown/.test(S));
  assert('  only after a "table" read does the table carry the rows; sources and files are named, not re-listed',
    /Only after a show "table" read, do not re-list what the table shows/.test(S) && /Lists of sources and files are shown under your reply: name what answers, and do not re-list them/.test(S)
      && !/do not reproduce the table — refer to it/.test(S));
  assert('  the caveats stay beside the figure they change',
    /Where a read says a division was left out, a read could not be made or a total is a floor, say so beside the figure it changes/.test(S));
  assert('  answer from a read that already holds it; never read again only to change what is shown',
    /When a read already holds what was asked, answer from it: do not read again only to change what is shown/.test(S));
  assert('  "show me that table": read again with show "table", same filters and columns',
    /\("show me that table", "list them"\), read it again with show "table", the same filters and columns: earlier reads are not kept between questions/.test(S));
  assert('  the over-budget example names the jobs in words, the "List ..." example draws them',
    /Then name them with how far over each is; past five, the five furthest over, how many there are in all, and one line that the full list can be shown\./.test(S)
      && /"List the jobs projected to finish over budget\." — the same read with show "table"\. Then one line; the table carries the jobs\./.test(S));
  assert('  a lookup gets its figure in a line or two (no "its line and its table")',
    /A lookup gets its figure in a line or two\./.test(S) && !/its line and its table/.test(S) && !/no table beside the answer/.test(S));
  // Part 1b: formatted like a chat (the current widget draws it), still no
  // markdown tables, and plain text where a line says the screen shows it.
  assert('  still no markdown tables (formatted like a chat since part 1b), and still no division named',
    /No markdown tables/.test(S) && /use plain text and "- " bullets only/.test(S) && !/\b(turf|paving|kiewit|mansio|trucking|quarry)\b/i.test(S));
}

// ── R3. A round's plain reads run together ───────────────────────────────
console.log('\nR3. a round made only of plain reads runs them at the same time');
{
  // The engine is replaced by a fake with a delay per call (tools_.runTool,
  // which the handler calls through the module): what is held here is the
  // loop, not the reads.
  const realRun = tools_.runTool;
  const trace = [];
  let seenCtx = null;
  const fakeRun = async (c, name, input) => {
    const tag = String((input && input.tag) || name);
    trace.push('start:' + tag);
    if (input && input.peek) seenCtx = { turnResults: Array.isArray(c.turnResults) ? c.turnResults.map(r => `${r.handle}:${r.dataset}`) : null };
    await sleep(Number(input && input.ms) || 0);
    trace.push('end:' + tag);
    if (input && input.boom) throw new Error('stand-in read failure');
    // As keepForMaker keeps a query_data result for make_document.
    if (Array.isArray(c.turnResults)) c.turnResults.push({ handle: `q${c.turnResults.length + 1}`, dataset: tag, made: {}, digest: {} });
    return { digest: { kind: 'query', dataset: 'jobs', label: tag, columns: [{ key: 'job', label: 'Job', type: 'text' }], rows: [{ job: tag }], query: { filters: [] } }, used: [] };
  };
  const READ = (tag, ms, extra) => ({ name: 'query_data', input: Object.assign({ dataset: 'jobs', tag, ms }, extra || {}) });
  tools_.runTool = fakeRun;
  try {
    // Four reads, the first the slowest: finished in the reverse order.
    trace.length = 0;
    const t0 = Date.now();
    const r = await ask({ message: 'four reads', division: 'paving', renders: WIDGET }, { sse: true, script: [
      { tools: [READ('R1', 240), READ('R2', 180), READ('R3', 120), READ('R4', 60)], stop: 'tool_use' },
      { text: 'Done.', stop: 'end_turn' }] });
    const wall = Date.now() - t0;
    const starts = trace.filter(x => x.startsWith('start:'));
    const firstEnd = trace.findIndex(x => x.startsWith('end:'));
    assert('all four reads start before the first one finishes', starts.length === 4 && trace.slice(0, 4).every(x => x.startsWith('start:')) && firstEnd === 4, trace.join(','));
    assert('  the reads finished in the reverse order (the fake\'s delays)', trace.filter(x => x.startsWith('end:')).join(',') === 'end:R4,end:R3,end:R2,end:R1', trace.join(','));
    assert('  the question takes about the slowest read, not the sum (under 480 ms; the sum is 600)', wall < 480, wall + ' ms');
    const steps = r.frames.filter(f => f.ev === 'step').map(f => f.data && f.data.label);
    const firstResult = r.frames.findIndex(f => f.ev === 'ondemand');
    assert('  the four step labels go first, in call order, before any result frame',
      firstResult > 0 && r.frames.slice(0, firstResult).filter(f => f.ev === 'step').length === 4, JSON.stringify(r.frames.map(f => f.ev)));
    const od = r.frames.filter(f => f.ev === 'ondemand').map(f => f.data && f.data.label);
    assert('  the result frames come in call order', od.join(',') === 'R1,R2,R3,R4', od.join(','));
    const asked = (bodies()[0] || {}).messages;
    const second = bodies()[1] || {};
    const uses = ((second.messages || []).slice(-2)[0] || {}).content || [];
    const resultsMsg = ((second.messages || []).slice(-1)[0] || {}).content || [];
    const useIds = uses.filter(b => b.type === 'tool_use').map(b => b.id);
    const resIds = resultsMsg.map(b => b.tool_use_id);
    assert('  the tool_results are in tool_use order, in one user message', useIds.length === 4 && JSON.stringify(useIds) === JSON.stringify(resIds), JSON.stringify([useIds, resIds]));
    assert('  each result is its own read', resultsMsg.map(b => (JSON.parse(b.content).label)).join(',') === 'R1,R2,R3,R4', resultsMsg.map(b => String(b.content).slice(0, 60)).join(' | '));
    const lg = answerLog() || {};
    assert('  the log line\'s reads are in call order, each with its own time', (lg.tools || []).length === 4 && lg.tools[0].ms >= lg.tools[3].ms, JSON.stringify(lg.tools));
    assert('  and "Working it out" after them', r.frames.filter(f => f.ev === 'step').slice(-1)[0].data.label === 'Working it out', JSON.stringify(steps));
    void asked;

    // A read that throws: the same is_error result as one at a time.
    trace.length = 0;
    await ask({ message: 'one fails', division: 'paving', renders: WIDGET }, { script: [
      { tools: [READ('A', 30), READ('B', 10, { boom: true }), READ('C', 20)], stop: 'tool_use' },
      { text: 'Done.', stop: 'end_turn' }] });
    const res2 = ((bodies()[1] || {}).messages || []).slice(-1)[0].content || [];
    assert('a read that throws: its own is_error, "That data could not be read just now.", the others untouched',
      res2.length === 3 && !res2[0].is_error && res2[1].is_error === true && res2[1].content === 'That data could not be read just now.' && !res2[2].is_error,
      JSON.stringify(res2.map(b => [b.is_error || false, String(b.content).slice(0, 40)])));

    // The budget: 17 reads in one round, the 17th refused exactly as before.
    trace.length = 0;
    const many = [];
    for (let i = 1; i <= 17; i++) many.push(READ('N' + i, 5));
    await ask({ message: 'seventeen', division: 'paving', renders: WIDGET }, { script: [{ tools: many, stop: 'tool_use' }, { text: 'Done.', stop: 'end_turn' }] });
    const res3 = ((bodies()[1] || {}).messages || []).slice(-1)[0].content || [];
    assert('17 reads in a round: 16 run, the 17th is refused with the budget line, in its place',
      trace.filter(x => x.startsWith('start:')).length === 16 && res3.length === 17 && res3[16].is_error === true
        && /The tool budget for this question is spent/.test(res3[16].content) && res3.slice(0, 16).every(b => !b.is_error),
      JSON.stringify({ ran: trace.filter(x => x.startsWith('start:')).length, n: res3.length, last: res3[16] && res3[16].content }));

    // A round holding a read that is not plain runs one at a time.
    trace.length = 0;
    await ask({ message: 'mixed', division: 'paving', renders: WIDGET.concat(['open']) }, { script: [
      { tools: [READ('P', 60), { name: 'read_job_document', input: { tag: 'J', ms: 10, division: 'paving', id: 'x' } }], stop: 'tool_use' },
      { text: 'Done.', stop: 'end_turn' }] });
    assert('a round with a job file\'s read runs one by one (the read ends before the next starts)',
      trace.join(',') === 'start:P,end:P,start:J,end:J', trace.join(','));

    // A round with a change tool in it: one by one, as ever (here the
    // widget was offered no change tools, so it is refused in its place).
    trace.length = 0;
    await ask({ message: 'add a delivery', division: 'paving', renders: WIDGET }, { script: [
      { tools: [READ('Q1', 40), { name: 'propose_procurement_row_delete', input: {} }, READ('Q2', 5)], stop: 'tool_use' },
      { text: 'Done.', stop: 'end_turn' }] });
    const res4 = ((bodies()[1] || {}).messages || []).slice(-1)[0].content || [];
    assert('a round with a change tool runs one by one, the refusal in its place',
      trace.join(',') === 'start:Q1,end:Q1,start:Q2,end:Q2' && res4.length === 3 && res4[1].is_error === true && /There is no tool called propose_procurement_row_delete here/.test(res4[1].content),
      trace.join(',') + ' ' + JSON.stringify(res4.map(b => String(b.content).slice(0, 40))));

    // One read alone: as ever (nothing to run together).
    trace.length = 0;
    await ask({ message: 'one', division: 'paving', renders: WIDGET }, { script: [{ tools: [READ('S', 5)], stop: 'tool_use' }, { text: 'Done.', stop: 'end_turn' }] });
    assert('a single read runs as before', trace.join(',') === 'start:S,end:S', trace.join(','));

    // make_document's handles (q1, q2, …) follow call order, not the order
    // the reads finished in.
    trace.length = 0;
    seenCtx = null;
    await ask({ message: 'make a file', division: 'paving', renders: WIDGET.concat(['make']), threadId: 501, turnId: 'turn-r3-parallel' }, { db: { ownThread: 501 }, script: [
      { tools: [READ('first', 90), READ('second', 45), READ('third', 5)], stop: 'tool_use' },
      { tools: [READ('peek', 0, { peek: true })], stop: 'tool_use' },
      { text: 'Done.', stop: 'end_turn' }] });
    assert('make_document\'s results are numbered in call order (q1 first, q2 second, q3 third) though they finished the other way',
      seenCtx && JSON.stringify(seenCtx.turnResults) === JSON.stringify(['q1:first', 'q2:second', 'q3:third']), JSON.stringify(seenCtx));
  } finally {
    tools_.runTool = realRun;
  }
  assert('the plain reads are named: query_data, get_division_figures, get_job_history, get_my_records, search_library, browse_files, find_files, get_help',
    handler.PARALLEL_READS instanceof Set && [...handler.PARALLEL_READS].sort().join(',') === ['query_data', 'get_division_figures', 'get_job_history', 'get_my_records', 'search_library', 'browse_files', 'find_files', 'get_help'].sort().join(',')
      && !['read_job_document', 'read_library_document', 'make_document', 'plan_sets'].some(n => handler.PARALLEL_READS.has(n)));
}

// ── R1. One question reads the job lists once ─────────────────────────────
console.log('\nR1. one question reads each job list once');
{
  const listReads = () => statements.filter(x => JSON.stringify(x.values || []).includes('fct_paving_projects_index')).length;
  const J1 = { name: 'query_data', input: { dataset: 'jobs', columns: ['job', 'contract'], show: 'table' } };
  const J2 = { name: 'query_data', input: { dataset: 'jobs', columns: ['job', 'job_number'], show: 'table' } };
  const resultsOf = i => (((bodies()[i] || {}).messages || []).slice(-1)[0] || {}).content || [];

  await ask({ message: 'one read', division: 'paving', renders: WIDGET }, { script: [{ tools: [J2], stop: 'tool_use' }, { text: 'Done.', stop: 'end_turn' }] });
  const one = listReads();
  const alone = JSON.stringify(resultsOf(1).map(b => b.content));
  assert('a question with one jobs read reads the paving job list (the baseline)', one >= 1, String(one));

  await ask({ message: 'two reads, two rounds', division: 'paving', renders: WIDGET }, { script: [
    { tools: [J1], stop: 'tool_use' }, { tools: [J2], stop: 'tool_use' }, { text: 'Done.', stop: 'end_turn' }] });
  const two = listReads();
  assert('two jobs reads in one question (two rounds): the job list is read no more than for one', two === one, `${two} vs ${one}`);
  assert('  the second read\'s result is exactly what it is on its own', JSON.stringify(resultsOf(2).map(b => b.content)) === alone,
    JSON.stringify(resultsOf(2).map(b => String(b.content).slice(0, 80))));

  await ask({ message: 'two reads, one round', division: 'paving', renders: WIDGET }, { script: [
    { tools: [J1, J2], stop: 'tool_use' }, { text: 'Done.', stop: 'end_turn' }] });
  assert('two jobs reads in one round (run together): the job list is still read once', listReads() === one, `${listReads()} vs ${one}`);
  assert('  and the second result is exactly what it is on its own', JSON.stringify([resultsOf(1)[1] && resultsOf(1)[1].content]) === alone);

  await ask({ message: 'one read', division: 'paving', renders: WIDGET }, { script: [{ tools: [J2], stop: 'tool_use' }, { text: 'Done.', stop: 'end_turn' }] });
  assert('the next question reads the list again (nothing kept between questions)', listReads() === one, String(listReads()));

  // Two logins, one after the other: a level 3 read with money in it, then
  // a level 1 read: the second reads its own list and gets exactly what it
  // gets alone.
  const JM = { name: 'query_data', input: { dataset: 'jobs', columns: ['job', 'contract', 'projected_profit'], show: 'table' } };
  await ask({ message: 'one read', division: 'paving', renders: WIDGET }, { roles: { paving: 'level1' }, script: [{ tools: [J1], stop: 'tool_use' }, { text: 'Done.', stop: 'end_turn' }] });
  const l1Alone = JSON.stringify(resultsOf(1).map(b => b.content));
  await ask({ message: 'one read', division: 'paving', renders: WIDGET }, { roles: { paving: 'level3' }, script: [{ tools: [JM], stop: 'tool_use' }, { text: 'Done.', stop: 'end_turn' }] });
  const l3 = JSON.stringify(resultsOf(1).map(b => b.content));
  await ask({ message: 'one read', division: 'paving', renders: WIDGET }, { roles: { paving: 'level1' }, script: [{ tools: [J1], stop: 'tool_use' }, { text: 'Done.', stop: 'end_turn' }] });
  assert('a level 1 login after a level 3 one reads its own list and gets exactly its own result (no money from the level 3 read)',
    listReads() === one && JSON.stringify(resultsOf(1).map(b => b.content)) === l1Alone && /rojected profit|projected_profit/.test(l3) && !/projected_profit/.test(l1Alone),
    JSON.stringify({ reads: listReads(), same: JSON.stringify(resultsOf(1).map(b => b.content)) === l1Alone }));

  // The memo itself: per request, a copy for each reader, a failure not kept.
  const jobsData = require(root('api/lib/mathis-data/jobs.js'));
  let reads = 0, failNext = false;
  const fakeDiv = { read: async () => { reads++; if (failNext) { failNext = false; throw new Error('stand-in'); } return [{ id: 'p1', 'project-name': 'Sample Field Job A' }]; } };
  const deps = jobsData._deps;
  const realDiv = deps && deps.jobDivision;
  if (deps && realDiv) {
    deps.jobDivision = () => fakeDiv;
    try {
      const memo = new Map();
      const c1 = { sql: null, companyCode: COMPANY, memo };
      const a = await jobsData.readJobLists(c1, ['paving']);
      a.lists.get('paving')[0]['project-name'] = 'changed by a reader';
      const b = await jobsData.readJobLists(c1, ['paving']);
      assert('readJobLists with a memo: one read, and a reader\'s change never reaches the next reader',
        reads === 1 && b.lists.get('paving')[0]['project-name'] === 'Sample Field Job A', JSON.stringify({ reads, name: b.lists.get('paving')[0]['project-name'] }));
      await jobsData.readJobLists({ sql: null, companyCode: COMPANY }, ['paving']);
      await jobsData.readJobLists({ sql: null, companyCode: COMPANY, memo: new Map() }, ['paving']);
      assert('  no memo, or another request\'s memo: read again', reads === 3, String(reads));
      reads = 0; failNext = true;
      const m2 = new Map();
      const f1 = await jobsData.readJobLists({ sql: null, companyCode: COMPANY, memo: m2 }, ['paving']);
      const f2 = await jobsData.readJobLists({ sql: null, companyCode: COMPANY, memo: m2 }, ['paving']);
      assert('  a read that fails is unreadable and not kept: the next read tries again',
        f1.unreadable.includes('paving') && !f2.unreadable.length && reads === 2, JSON.stringify({ f1: f1.unreadable, f2: f2.unreadable, reads }));
    } finally { deps.jobDivision = realDiv; }
  } else {
    assert('jobs.js exposes its deps for the memo check', false);
  }
}

// ── T3. The eval learns the split (not run) ──────────────────────────────
console.log('\nT3. the eval set counts what is drawn and what is kept on request');
{
  const { execFileSync } = require('child_process');
  let listed = '', code = 0;
  try {
    const env = Object.assign({}, process.env);
    delete env.ANTHROPIC_API_KEY; delete env.DATABASE_URL;
    listed = execFileSync('node', [root('scripts/eval-mathis.js'), '--list'], { encoding: 'utf8', env });
  } catch (e) { code = e.status || 1; listed = String(e.stdout || '') + String(e.stderr || ''); }
  assert('--list runs with no key and no database, and lists "List the jobs projected to finish over budget."',
    code === 0 && /over-budget-list/.test(listed) && /List the jobs projected to finish over budget\./.test(listed), listed.slice(0, 200));
  const ev = require(root('scripts/eval-mathis.js'));
  const byId = id => ev.CASES.find(c => c.id === id) || { expect: [] };
  const ob = byId('over-budget-only'), ol = byId('over-budget-list'), cf = byId('contract-files-only');
  assert('"Which jobs are over budget?": no table drawn, one read kept, and the words name the jobs and how many',
    ob.expect.some(e => e.maxShown === 0) && ob.expect.some(e => e.maxOnDemand === 1)
      && ob.expect.some(e => e.say && e.say.test('Three jobs are over: Sample Field Job A, B and C.') && e.say.test('Sample Field Job A and 11 other jobs are over.') && !e.say.test('Some jobs are over budget.')));
  assert('"List the jobs over budget": one table drawn, at least and at most', ol.expect.some(e => e.minShown === 1) && ol.expect.some(e => e.maxShown === 1));
  assert('the contract files keep one drawn table and the 60-word line (documents stay drawn)',
    cf.expect.some(e => e.maxShown === 1) && cf.expect.some(e => e.maxWords === 60));
  const one = { id: 'z', expect: [{ maxShown: 0, note: 'none' }, { maxOnDemand: 1, note: 'one' }] };
  const kept = { digests: [], onDemand: [{ kind: 'query', rows: [{ job: 'Sample Field Job A' }] }], toolCallsUsed: 1 };
  assert('judge: a read kept on request passes maxShown 0; a drawn one fails it',
    ev.judge(one, 'Sample Field Job A.', kept).length === 0
      && ev.judge(one, 'x', { digests: [{ rows: [] }], onDemand: [] }).some(p => /1 tables drawn, over 0/.test(p)));
  assert('  two kept fail maxOnDemand 1; minShown and maxRead count as named',
    ev.judge(one, 'x', { digests: [], onDemand: [{}, {}] }).some(p => /2 reads kept on request, over 1/.test(p))
      && ev.judge({ expect: [{ minShown: 1, note: 'n' }] }, 'x', kept).some(p => /0 tables drawn, under 1/.test(p))
      && ev.judge({ expect: [{ maxRead: 1, note: 'n' }] }, 'x', { digests: [{}], onDemand: [{}] }).some(p => /2 reads drawn or kept, over 1/.test(p)));
  assert('  namesJob reads the figures kept on request too',
    ev.judge({ expect: [{ namesJob: true, note: 'n' }] }, 'Watch Sample Field Job A.', kept).length === 0);
}

// ── R2. The jobs datasets read each division's figures at the same time ──
console.log('\nR2. each division\'s job figures are read at the same time');
{
  const jobsData = require(root('api/lib/mathis-data/jobs.js'));
  const deps = jobsData._deps;
  const jobsSet = jobsData.datasets.find(x => x.key === 'jobs');
  const archivedSet = jobsData.datasets.find(x => x.key === 'archived_jobs');
  const DIVS = ['paving', 'turf', 'trucking'];
  // The first division is the slowest, so a loader that waits on each in
  // turn ends them in order; one that reads them together ends the last first.
  const DELAY = { paving: 60, turf: 30, trucking: 5 };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const projectsOf = d => [1, 2].map(i => ({ id: `${d}-${i}`, 'project-name': `Sample Field Job ${d} ${i}`, 'contract-amount': 100000 * i, status: 'In Progress' }));
  let trace = [];
  const failOn = new Set();
  const stand = {
    jobDivision: d => ({ key: d, name: d, read: async () => projectsOf(d) }),
    readCsComplete: async (sql, code, prefix, ids) => { const d = String(ids[0]).split('-')[0]; trace.push(`start:${d}`); await sleep(DELAY[d]); if (failOn.has(d)) { trace.push(`end:${d}`); throw new Error('stand-in'); } return new Map(); },
    buildFinancials: async (sql, code, d, projects) => { await sleep(1); trace.push(`end:${d}`); return { perProject: new Map(projects.map((p, i) => [p.id, { bid: 50000 * (i + 1), actual: 20000, projected: 60000 * (i + 1) }])) }; },
    readFinSettings: async (c, d) => { await sleep(DELAY[d] / 2); if (failOn.has(`${d}:settings`)) throw new Error('stand-in'); return null; },
    readOvertime: async (c, d) => { await sleep(1); if (failOn.has(`${d}:ot`)) throw new Error('stand-in'); return new Map(); },
    readManHours: async (c, d) => { await sleep(DELAY[d]); if (failOn.has(`${d}:man`)) throw new Error('stand-in'); return new Map(); },
    readArchived: async (c, d) => { trace.push(`start:${d}`); await sleep(DELAY[d]); trace.push(`end:${d}`); if (failOn.has(`${d}:archived`)) throw new Error('stand-in'); return [{ id: `${d}-a`, 'project-name': `Sample Field Job ${d} archived`, archivedAt: '2026-11-02T10:00:00Z' }]; },
    readArchivedEntries: async (c, d, ids) => { await sleep(DELAY[d] / 3); if (failOn.has(`${d}:entries`)) throw new Error('stand-in'); return new Map([[ids[0], { entries: 3, cost: 1200 }]]); },
  };
  const real = {};
  for (const k of Object.keys(stand)) { real[k] = deps[k]; deps[k] = stand[k]; }
  const quiet = console.error; console.error = (...a) => { if (!/^\[mathis/.test(String(a[0]))) quiet(...a); };
  try {
    const scope = { divisions: DIVS, tiers: new Map(DIVS.map(d => [d, 'full'])), fields: null };
    const cOf = () => ({ sql: null, companyCode: COMPANY, authz: null, memo: new Map() });
    trace = [];
    const t0 = Date.now();
    const got = await jobsSet.load(cOf(), scope);
    const took = Date.now() - t0;
    const starts = trace.filter(x => x.startsWith('start:'));
    assert('jobs: every division\'s figures start before the first ends', trace.slice(0, 3).every(x => x.startsWith('start:')) && starts.length === 3, trace.join(','));
    assert('  the read takes about the slowest division, not the sum', took < 60 + 30 + 5 + 30, `${took} ms`);
    assert('  the rows stay in division order, each division\'s jobs in list order',
      JSON.stringify(got.rows.map(r => r.division + ':' + r.job)) === JSON.stringify(DIVS.flatMap(d => projectsOf(d).map(p => `${d}:${p['project-name']}`))),
      JSON.stringify(got.rows.map(r => r.division)));
    assert('  with each job\'s own figures', got.rows[0].projected_final_cost === 60000 && got.rows[1].projected_final_cost === 120000 && got.rows[5].cost_to_date === 20000,
      JSON.stringify(got.rows.slice(0, 2).map(r => [r.projected_final_cost, r.cost_to_date])));

    failOn.add('paving'); failOn.add('trucking'); failOn.add('turf:settings'); failOn.add('turf:man');
    const bad = await jobsSet.load(cOf(), scope);
    assert('jobs: divisions that fail are unreadable in division order (the slowest first), their rows left out',
      JSON.stringify(bad.unreadable) === JSON.stringify(['paving', 'trucking']) && bad.rows.every(r => r.division === 'turf') && bad.rows.length === 2,
      JSON.stringify({ unreadable: bad.unreadable, rows: bad.rows.map(r => r.division) }));
    assert('  a figure that fails is named once, in the order the figures are asked',
      JSON.stringify(bad.unreadFigures) === JSON.stringify([`${jobsData.divisionLabel('turf')}'s bonus percentages`, `${jobsData.divisionLabel('turf')}'s man hours`]),
      JSON.stringify(bad.unreadFigures));
    failOn.clear();

    trace = [];
    const ar = await archivedSet.load(cOf(), { divisions: DIVS, tiers: new Map(DIVS.map(d => [d, 'full'])), fields: null });
    assert('archived jobs: every division\'s read starts before the first ends', trace.slice(0, 3).every(x => x.startsWith('start:')), trace.join(','));
    assert('  the rows stay in division order', JSON.stringify(ar.rows.map(r => r.division)) === JSON.stringify(DIVS), JSON.stringify(ar.rows.map(r => r.division)));
    failOn.add('paving:archived'); failOn.add('turf:entries');
    const arBad = await archivedSet.load(cOf(), { divisions: DIVS, tiers: new Map(DIVS.map(d => [d, 'full'])), fields: null });
    assert('  a failed list and a failed entries read are unreadable in division order',
      JSON.stringify(arBad.unreadable) === JSON.stringify(['paving', `${jobsData.divisionLabel('turf')}'s archived jobs' daily entries`])
        && JSON.stringify(arBad.rows.map(r => [r.division, r.entries])) === JSON.stringify([['turf', null], ['trucking', 3]]),
      JSON.stringify({ u: arBad.unreadable, rows: arBad.rows.map(r => [r.division, r.entries]) }));
    failOn.clear();
  } finally {
    console.error = quiet;
    for (const k of Object.keys(real)) deps[k] = real[k];
  }
}

// ── P1. The reads before the first model call run together ───────────────
console.log('\nP1. the four reads before the first model call run together');
{
  const actionsMod = require(root('api/lib/mathis-actions'));
  const filesMod = require(root('api/lib/mathis-actions/files.js'));
  const makeMod = require(root('api/lib/doc-make.js'));
  const tagsMod = require(root('api/lib/mathis-tags.js'));
  const libMod = require(root('api/lib/mathis-library.js'));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let trace = [];
  const fails = new Set();
  const held = (name, ms, value) => async () => {
    trace.push(`start:${name}`);
    await sleep(ms);
    trace.push(`end:${name}`);
    if (fails.has(name)) throw new Error('stand-in');
    return value;
  };
  const real = {
    gate: actionsMod.gateRecords, files: filesMod.earlierIdsFor, drafts: makeMod.liveDraftsOf,
    tags: tagsMod.taggedCount, lib: libMod.hasLibrary,
  };
  actionsMod.gateRecords = held('gate', 40, []);
  filesMod.earlierIdsFor = held('files', 30, [7]);
  makeMod.liveDraftsOf = held('drafts', 20, []);
  tagsMod.taggedCount = held('tags', 10, 2);
  libMod.hasLibrary = () => true;
  const quiet = console.error; console.error = (...a) => { if (!/^\[mathis/.test(String(a[0]))) quiet(...a); };
  try {
    const body = { message: 'hello again', division: 'all', renders: WIDGET.concat(['action', 'make', 'tags']), threadId: 501, turnId: 'turn-p1-together' };
    const opts = { db: { ownThread: 501, history: [{ id: 1, role: 'user', content: 'earlier' }, { id: 2, role: 'assistant', content: 'earlier answer' }] },
      script: [{ text: 'Hello.', stop: 'end_turn' }] };
    trace = [];
    const t0 = Date.now();
    const r = await ask(body, opts);
    const took = Date.now() - t0;
    const starts = trace.filter(x => x.startsWith('start:'));
    assert('saved report names, earlier files, live drafts and the tagged count all start before any ends',
      new Set(trace.slice(0, 4)).size === 4 && trace.slice(0, 4).every(x => x.startsWith('start:')) && starts.length >= 4, trace.join(','));
    assert('  (the tagged count is read once more after the answer, as before, since there were some)',
      trace.slice(8).join(',') === 'start:tags,end:tags', trace.join(','));
    assert('  they take about the slowest of them, not the sum', took < 40 + 30 + 20 + 10 + 60, `${took} ms`);
    assert('  and the answer is as before', r.statusCode === 200 && /Hello\./.test(JSON.stringify(r.body || '')), JSON.stringify(r.statusCode));
    const ctxText = JSON.stringify((bodies()[0] || {}).messages || []);
    assert('  the tagged count still reaches the model\'s context', /2 files were shared with you since you last looked/.test(ctxText), ctxText.slice(0, 160));

    for (const f of ['gate', 'files', 'drafts', 'tags']) {
      fails.clear(); fails.add(f);
      trace = [];
      const rf = await ask(body, opts);
      const text = JSON.stringify((bodies()[0] || {}).messages || []);
      assert(`  a ${f} read that fails leaves the others and the answer as before`,
        rf.statusCode === 200 && new Set(trace.slice(0, 8).filter(x => x.startsWith('end:'))).size === 4
          && (f === 'tags' ? !/shared with you since you last looked/.test(text) : /2 files were shared with you/.test(text)),
        JSON.stringify({ status: rf.statusCode, trace }));
    }
    fails.clear();
    trace = [];
    await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: [{ text: 'Hello.', stop: 'end_turn' }] });
    assert('a console that claims none of them reads none of them', trace.length === 0, trace.join(','));
  } finally {
    console.error = quiet;
    actionsMod.gateRecords = real.gate; filesMod.earlierIdsFor = real.files; makeMod.liveDraftsOf = real.drafts;
    tagsMod.taggedCount = real.tags; libMod.hasLibrary = real.lib;
  }
}

// ── RL1. A fast call sent again at standard speed is checked against the time left ──
console.log('\nRL1. a broken fast call is sent again at standard speed only as the time left allows');
{
  const assistants = b => (b.messages || []).filter(m => m.role === 'assistant').length;
  const served = (turn, body) => Object.assign({ deltaUsage: { output_tokens: 10, speed: body.speed || 'standard' } }, turn);
  const realNow = handler.clock.now;
  let now = 6e12;
  handler.clock.now = () => now;
  const reset = () => { handler.speedHold.until = 0; handler.speedHold.why = null; };
  const secs = ms => Math.round(ms / 1000);
  const room = (handler.FUNCTION_LIMIT_MS - handler.SAVE_RESERVE_MS) / 1000;
  const evs = r => r.frames.map(f => f.ev);
  try {
    // Call 0: fast, a read, 5 s. Call 1: fast, thinks `thinkMs`, then the
    // stream breaks before any text (or ends in a refusal). Any standard call
    // with tool_choice none answers in 60 s; one without it asks for one more
    // read (60 s), as a model with room to read more may.
    const run = async (thinkMs, fastTurn) => {
      reset();
      const t0 = now;
      const starts = [];
      const script = (i, body) => {
        starts.push({ at: secs(now - t0), speed: body.speed || 'standard', effort: body.output_config.effort, toolChoice: body.tool_choice ? body.tool_choice.type : '-' });
        const a = assistants(body);
        if (a === 0) { now += 5000; return served({ tools: [ANSWER_READ], stop: 'tool_use' }, body); }
        if (a === 1 && body.speed) { now += thinkMs; return fastTurn; }
        now += 60000;
        if (body.tool_choice && body.tool_choice.type === 'none') return served({ text: 'The contract is $123,894.', stop: 'end_turn' }, body);
        return served({ tools: [{ name: 'query_data', input: { dataset: 'jobs', columns: ['job'] } }], stop: 'tool_use' }, body);
      };
      const r = await ask({ message: 'what is the contract on Sample Field Job A', division: 'paving', renders: WIDGET }, { sse: true, script });
      return { r, starts, endS: secs(now - t0) };
    };

    // The review's S1: the break comes at 205 s, when the loop's own rule
    // (elapsed + 2 x the longest call >= the limit less the save reserve)
    // makes any call starting then a late one.
    const s1 = await run(200000, { thinking: 'long think', midError: true });
    const retry = s1.starts[2] || {};
    assert('a fast call that breaks at 205 s after 200 s of thinking: the standard retry is a late call (effort low, tool_choice none)',
      s1.starts.length >= 3 && retry.at === 205 && retry.speed === 'standard' && retry.effort === 'low' && retry.toolChoice === 'none',
      JSON.stringify(s1.starts));
    assert(`  and the last call: no more reads, no further model call, the question ends at ${s1.endS} s, inside the ${room} s the loop allows`,
      s1.starts.length === 3 && s1.endS <= room, JSON.stringify({ starts: s1.starts, end: s1.endS }));
    const text1 = s1.r.frames.filter(f => f.ev === 'text').map(f => f.data && f.data.text).join('');
    assert('  the answer arrives, with its done frame', evs(s1.r).includes('done') && /123,894/.test(text1) && !evs(s1.r).includes('error'), evs(s1.r).join(','));
    const l1 = answerLog() || {};
    assert('  the log line has the broken fast call and the late standard one',
      l1.calls && l1.calls.length === 3 && l1.calls[1].stop === 'error' && l1.calls[2].switched === 'fast refused: stream', JSON.stringify(l1.calls));

    // With plenty of time the retry is the same call, as before (effort medium, tools open).
    const early = await run(10000, { thinking: 'hm', midError: true });
    assert('a fast call that breaks at 15 s: the standard retry is the same call, tools still open (effort medium, no tool_choice)',
      early.starts.length >= 3 && early.starts[2].at === 15 && early.starts[2].effort === 'medium' && early.starts[2].toolChoice === '-',
      JSON.stringify(early.starts));

    // No room for even one more call: today's error, at once.
    const s2 = await run(270000, { thinking: 'long think', midError: true });
    assert('a fast call that breaks at 275 s (275 + the shortest call >= 290): not sent again, today\'s error frame',
      s2.starts.length === 2 && evs(s2.r).includes('error') && !evs(s2.r).includes('done') && s2.endS === 275,
      JSON.stringify({ starts: s2.starts, frames: evs(s2.r), end: s2.endS }));

    // A refusal with no room left: today's refused answer, not a second call.
    const s3 = await run(270000, { stop: 'refusal' });
    const text3 = s3.r.frames.filter(f => f.ev === 'text').map(f => f.data && f.data.text).join('');
    assert('a fast refusal at 275 s: not sent again, today\'s refused answer',
      s3.starts.length === 2 && evs(s3.r).includes('done') && /can't answer that one/.test(text3),
      JSON.stringify({ starts: s3.starts, frames: evs(s3.r), text: text3 }));
  } finally { handler.clock.now = realNow; reset(); }
}

// ── RL2. Only a 400 that names speed holds fast off for later questions ──
console.log('\nRL2. a 400 that does not name speed or fast mode holds no later question at standard');
{
  const assistants = b => (b.messages || []).filter(m => m.role === 'assistant').length;
  const served = (turn, body) => Object.assign({ deltaUsage: { output_tokens: 10, speed: body.speed || 'standard' } }, turn);
  const realNow = handler.clock.now;
  let now = 7e12;
  handler.clock.now = () => now;
  const reset = () => { handler.speedHold.until = 0; handler.speedHold.why = null; };
  const twoCalls = (i, body) => served(assistants(body) === 0 ? { tools: [ANSWER_READ], stop: 'tool_use' } : { text: 'ok', stop: 'end_turn' }, body);
  try {
    for (const w of ['messages.0.content.0.image.source: image/heic is not supported',
                     'tool_choice: type "tool" and "any" are not supported for this model.',
                     'max_tokens: 200000 is not supported by this model']) {
      assert(`namesSpeed() says no to a 400 about something else: "${w.slice(0, 40)}…"`, handler.namesSpeed({ status: 400, message: w }) === false);
    }
    assert('  and yes to one that names speed or fast mode',
      handler.namesSpeed({ status: 400, message: 'speed: fast mode is not available for this model' }) === true
        && handler.namesSpeed({ status: 400, message: 'Fast mode is not enabled for your organization' }) === true);

    // The review's S2: a 400 about an image, on every rung.
    reset();
    const bad = await ask({ message: 'what does this photo show', division: 'paving', renders: WIDGET }, {
      script: () => ({ throw: { status: 400, message: 'messages.0.content.0.image.source: image/heic is not supported' } }) });
    assert('a 400 about an image type on every rung: the question fails as before (three attempts, 502)',
      modelCalls.length === 3 && bad.statusCode === 502, JSON.stringify([modelCalls.length, bad.statusCode]));
    assert('  and no hold is set for later questions on this instance', handler.speedHold.until === 0 && handler.speedHold.why === null,
      JSON.stringify(handler.speedHold));
    now += 60 * 1000;
    await ask({ message: 'what is the contract on Sample Field Job A', division: 'paving', renders: WIDGET }, { script: twoCalls });
    assert('  another person\'s ordinary question a minute later goes fast',
      modelCalls.length === 2 && modelCalls.every(c => c.body.speed === 'fast') && !(answerLog() || {}).speedHeld, JSON.stringify(answerLog()));

    // A bare "not available" (no field named): this question goes standard, later ones do not wait.
    reset();
    const bare = await ask({ message: 'hello', division: 'paving', renders: WIDGET }, { script: (i, body) => (body.speed
      ? { throw: { status: 400, message: 'This feature is not available for your organization' } } : served({ text: 'Hello.', stop: 'end_turn' }, body)) });
    assert('a bare "not available" 400 on fast: this call is sent again at standard speed and answered',
      bare.body && bare.body.ok && modelCalls.length === 2 && !('speed' in modelCalls[1].body), JSON.stringify(modelCalls.map(c => c.body.speed || '-')));
    assert('  with no hold for later questions', handler.speedHold.until === 0, JSON.stringify(handler.speedHold));
  } finally { handler.clock.now = realNow; reset(); }
}

// ── RS1. A copy open from before the change still draws its reads ─────────
console.log('\nRS1. a widget that does not claim ondemand is sent every read as figures, notes and all');
{
  const evs = r => r.frames.map(f => f.ev);
  const P = (n, i, d, o) => tools_.presentFor(n, i, d, o);
  const q = { kind: 'query', dataset: 'jobs', rows: [] };
  assert('presentFor: a read kept on request is a table unless the widget claims ondemand',
    P('query_data', {}, q, { ondemand: true }) === 'ondemand' && P('query_data', {}, q, { ondemand: false }) === 'table'
      && P('query_data', {}, q) === 'table' && P('get_division_figures', { show: 'answer' }, { kind: 'jobs' }, {}) === 'table'
      && P('get_job_history', {}, { kind: 'history' }, { previews: true }) === 'table');
  assert('  a check stays a check and a file a file, whatever the claim',
    P('query_data', { show: 'check' }, q, {}) === 'check' && P('query_data', { show: 'file' }, q, { previews: true }) === 'file');
  assert('rendersFrom keeps ondemand as a known claim', tools_.rendersFrom(['query', 'OnDemand']).join() === 'query,ondemand',
    tools_.rendersFrom(['query', 'OnDemand']).join());
  // The review's case: "how is paving doing?" while the purchase orders read fails.
  const FIGS = [{ tools: [{ name: 'get_division_figures', input: { division: 'paving' } }], stop: 'tool_use' }, { text: 'Paving has 3 jobs.', stop: 'end_turn' }];
  const failingPOs = { failKey: /fct_purchase_orders/ };
  const withFailingPOs = (body, opts) => ask(body, Object.assign({ db: failingPOs }, opts));
  const old = await withFailingPOs({ message: 'how is paving doing', division: 'paving', renders: OLD_WIDGET }, { sse: true, script: FIGS });
  const fig = old.frames.find(f => f.ev === 'figures');
  assert('m31\'s claims, a read with no show: one figures frame, no ondemand frame',
    evs(old).filter(e => e === 'figures').length === 1 && !evs(old).includes('ondemand'), evs(old).join(','));
  assert('  and the digest carries the part that could not be read, for the note the old widget draws from it',
    fig && fig.data && fig.data.kind === 'jobs' && JSON.stringify(fig.data.unavailableParts || []).toLowerCase().includes('purchase order'),
    JSON.stringify(fig && fig.data && fig.data.unavailableParts));
  const oldJson = await withFailingPOs({ message: 'how is paving doing', division: 'paving', renders: OLD_WIDGET }, { script: FIGS });
  assert('  JSON: in digests and digest (which every older widget draws), no onDemand',
    oldJson.body && oldJson.body.digests.length === 1 && oldJson.body.digest && !('onDemand' in oldJson.body),
    JSON.stringify({ d: oldJson.body && oldJson.body.digests.length, o: oldJson.body && oldJson.body.onDemand }));
  const noClaims = await ask({ message: 'how is paving doing', division: 'paving' }, { sse: true, script: FIGS });
  assert('  a widget that sends no renders at all: figures too', evs(noClaims).includes('figures') && !evs(noClaims).includes('ondemand'), evs(noClaims).join(','));
  const cur = await withFailingPOs({ message: 'how is paving doing', division: 'paving', renders: WIDGET }, { sse: true, script: FIGS });
  const od = cur.frames.find(f => f.ev === 'ondemand');
  assert('the current widget (claims ondemand): the same read as ondemand, no figures frame, the same marks in it',
    od && !evs(cur).includes('figures') && JSON.stringify(od.data.unavailableParts || []).toLowerCase().includes('purchase order'), evs(cur).join(','));
  const l = answerLog() || {};
  assert('  and the log line counts it as kept (ondemand 1)', l.shown && l.shown.ondemand === 1 && l.shown.table === 0, JSON.stringify(l.shown));
  await ask({ message: 'how is paving doing', division: 'paving', renders: OLD_WIDGET }, { script: FIGS });
  const lo = answerLog() || {};
  assert('  for m31\'s claims it counts as drawn (table 1)', lo.shown && lo.shown.table === 1 && lo.shown.ondemand === 0, JSON.stringify(lo.shown));
  const ev = require(root('scripts/eval-mathis.js'));
  const current = ['over-budget-only', 'over-budget-list', 'change-order-number', 'contract-files-only', 'worry-still-judged'];
  assert('the eval asks its current-widget cases with the ondemand claim, and the older-widget case without it',
    current.every(id => ((ev.CASES.find(c => c.id === id) || {}).renders || []).includes('ondemand'))
      && !((ev.CASES.find(c => c.id === 'contract-files-older-widget') || {}).renders || ['ondemand']).includes('ondemand'));
  const widgetSrc = fs.readFileSync(root('mathis.js'), 'utf8');
  const rendersLine = (/var RENDERS = (\[[^\]]*\]);/.exec(widgetSrc) || [])[1] || '';
  assert('mathis.js claims ondemand in RENDERS, and RENDER_CAPS knows it',
    /'ondemand'/.test(rendersLine) && tools_.RENDER_CAPS.includes('ondemand'), rendersLine);
  assert('  the console\'s claims stay within what the server reads (MAX_RENDERS 20 since part 1b)',
    (() => { try { const n = eval(rendersLine).length + 10; return n <= 20 && tools_.rendersFrom(eval(rendersLine)).length === eval(rendersLine).length; } catch (e) { return false; } })(), rendersLine);
}

// ── Summary ───────────────────────────────────────────────────────────────
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
