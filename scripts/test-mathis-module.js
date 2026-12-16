#!/usr/bin/env node
'use strict';
/**
 * Tests for the Mathis page: its endpoint (api/ai/mathis-module.js), the page
 * itself (mathis.html), the widget embedded in it (mathis.js in its
 * #mathis-module mode), the way in from divisions.html, and feedback from it.
 *
 * Run: node scripts/test-mathis-module.js
 *
 * What these hold the page to, worst first:
 *
 *   1. A conversation is its owner's. Every statement that reads or deletes
 *      one carries the caller's company AND user id; somebody else's thread
 *      answers exactly like one that does not exist.
 *   2. What the page says this login can read is what the server will
 *      actually read for it — the same catalogue, from levels re-read from
 *      the account, naming no division the login does not hold.
 *   3. Words typed by people stay words. A thread title, an earlier question
 *      or a cell in a table is never markup, and a CSV never hands Excel a
 *      live formula.
 *   4. Unknown is not zero: a failed read is an error, not an empty list, and
 *      a blank cell is a dash. A table's warnings travel with the table.
 *   5. The page cannot swap a conversation under an answer still arriving.
 *
 * No database and no network: the driver is replaced in the require cache,
 * and the page runs in jsdom with fetch stubbed.
 */

const fs   = require('fs');
const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test/test';
process.env.JWT_SECRET   = process.env.JWT_SECRET   || 'test-secret-for-mathis-module';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

const jwt = require('jsonwebtoken');
const COMPANY = 'FC';
const USER_ID = 7;

// ── The stubbed database ──────────────────────────────────────────────────
let statements = [];
let dbOpts = {};
function makeSql() {
  return (strings, ...values) => {
    const text = strings.join('?');
    statements.push({ text, values });
    const o = dbOpts;
    if (o.fail && o.fail.test(text)) return Promise.reject(new Error('connection lost'));
    if (/FROM\s+users u\s+JOIN\s+companies c/.test(text)) {
      if (o.userMissing) return Promise.resolve([]);
      return Promise.resolve([{
        division_roles: o.divisionRoles === undefined ? { paving: 'level2' } : o.divisionRoles,
        divisions: null, role: o.role || 'level2', is_platform_admin: !!o.isPlatformAdmin,
        company_code: COMPANY, allowed_divisions: null,
      }]);
    }
    if (/DELETE FROM mathis_threads/.test(text)) {
      return Promise.resolve(o.deleteHits ? [{ id: values[0] }] : []);
    }
    if (/SELECT id, division, created_at, updated_at FROM mathis_threads/.test(text)) {
      return Promise.resolve(o.owned
        ? [{ id: String(values[0]), division: 'all', created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-02T10:00:00Z' }]
        : []);
    }
    if (/FROM mathis_messages m\s+JOIN mathis_threads t/.test(text)) {
      return Promise.resolve((o.messages || []).slice());
    }
    if (/FROM mathis_threads t/.test(text)) {
      return Promise.resolve((o.threads || []).slice());
    }
    if (/SELECT id FROM mathis_threads/.test(text)) {
      return Promise.resolve(o.threadOwned ? [{ id: values[0] }] : []);
    }
    if (/INSERT INTO mathis_feedback/.test(text)) return Promise.resolve([]);
    // The question endpoint's own statements (api/ai/mathis.js).
    if (/INSERT INTO mathis_usage/.test(text)) return Promise.resolve([{ turns: 1 }]);
    if (/INSERT INTO mathis_threads/.test(text)) return Promise.resolve([{ id: String(o.newThreadId || 501) }]);
    if (/SELECT role, content FROM mathis_messages/.test(text)) return Promise.resolve((o.history || []).slice());
    return Promise.resolve([]);
  };
}
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = {
  id: neonPath, filename: neonPath, loaded: true,
  exports: { neon: () => (...args) => makeSql()(...args) },
};

// ── The stubbed model, for the question endpoint ─────────────────────────
// Speaks the raw event stream the endpoint consumes. Each scripted turn is
// { text, tools: [{ name, input }], stop }; with no script every call answers
// in words. A snapshot of each request is kept, because the endpoint reuses
// its messages array between calls.
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key';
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
      const i = modelCalls.length;
      modelCalls.push(JSON.parse(JSON.stringify(body)));
      if (onModelCall) onModelCall(body);
      const turn = (modelScript && modelScript[i]) || { text: 'Hello there.', stop: 'end_turn' };
      const gen = modelEvents(turn);
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
const sdkPath = require.resolve('@anthropic-ai/sdk');
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const handler  = require(root('api/ai/mathis-module.js'));
const askApi   = require(root('api/ai/mathis.js'));
const tools_   = require(root('api/lib/mathis-tools.js'));
const feedback = require(root('api/ai/mathis-feedback.js'));
const data     = require(root('api/lib/mathis-data'));
const mctx     = require(root('api/lib/mathis-context.js'));

function tokenFor(over = {}) {
  return jwt.sign(Object.assign({
    userId: USER_ID, username: 'jsmith', companyCode: COMPANY,
    role: 'level2', divisionRoles: { paving: 'level2' }, isPlatformAdmin: false,
  }, over), process.env.JWT_SECRET);
}
function mkRes() {
  const res = { statusCode: null, body: null, headers: {}, ended: false };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = () => { res.ended = true; return res; };
  return res;
}
async function call(fn, { method = 'GET', query = {}, body, token = tokenFor(), db = {} } = {}) {
  statements = [];
  dbOpts = db;
  const headers = token === null ? {} : { authorization: `Bearer ${token}` };
  const req = { method, headers, query, body };
  const res = mkRes();
  const realError = console.error;
  console.error = () => {};               // the failure paths log by design
  try { await fn(req, res); } finally { console.error = realError; }
  return res;
}
const threadStatements = () => statements.filter(s => /mathis_threads|mathis_messages/.test(s.text));
const scopedToCaller = s => /company_code/.test(s.text) && /user_id/.test(s.text)
  && s.values.includes(COMPANY) && s.values.includes(USER_ID);

(async () => {

// ── 1. The endpoint: who may ask, and how ─────────────────────────────────
console.log('\n══════════ the endpoint: who may ask ══════════');
{
  const post = await call(handler, { method: 'POST' });
  assert('anything but GET and DELETE is refused', post.statusCode === 405, String(post.statusCode));
  const opt = await call(handler, { method: 'OPTIONS' });
  assert('  while a preflight is answered', opt.statusCode === 200);
  const anon = await call(handler, { token: null });
  assert('no token is 401', anon.statusCode === 401, String(anon.statusCode));
  const forged = await call(handler, { token: jwt.sign({ userId: USER_ID, companyCode: COMPANY }, 'not-the-secret') });
  assert('  and so is a token signed with anything but the secret', forged.statusCode === 401);
  const gone = await call(handler, { db: { userMissing: true } });
  assert('  and so is an account that no longer exists', gone.statusCode === 401);
  const list = await call(handler, { db: { threads: [] } });
  assert('nothing it answers is cached', list.headers['Cache-Control'] === 'no-store', list.headers['Cache-Control']);
}

// ── 2. The list of conversations ──────────────────────────────────────────
console.log('\n══════════ the list of conversations ══════════');
{
  const long = 'How many tons of 2A did we place on the Franklin job last week and what was the rate per man-hour against the bid?';
  const res = await call(handler, { db: { threads: [
    { id: '12', updated_at: '2026-12-10T15:00:00Z', first_question: long, questions: '3' },
    { id: '11', updated_at: '2026-12-09T15:00:00Z', first_question: '  Hours   by\njob this week ', questions: '1' },
    { id: '10', updated_at: '2026-12-08T15:00:00Z', first_question: null, questions: '0' },
  ] } });
  assert('the list answers', res.statusCode === 200, String(res.statusCode));
  const t = (res.body && res.body.threads) || [];
  assert('a conversation whose first question never landed is not listed',
    t.length === 2 && !t.some(x => x.id === 10), JSON.stringify(t.map(x => x.id)));
  assert('  ids are numbers, not the strings the driver returns', t.every(x => typeof x.id === 'number'));
  assert('a title is the first question, spacing folded', t[1] && t[1].title === 'Hours by job this week', t[1] && t[1].title);
  assert('  and a long one is cut to fit the sidebar',
    t[0] && t[0].title.length === 90 && t[0].title.endsWith('…'), t[0] && t[0].title);
  const st = threadStatements();
  assert('the list is read with the caller\'s company and user id bound in',
    st.length === 1 && scopedToCaller(st[0]), JSON.stringify(st.map(s => s.values)));
  assert('  and only conversations from this page — not a division panel\'s',
    st[0] && /t\.division = 'all'/.test(st[0].text), st[0] && st[0].text);
  assert('  newest first, and bounded',
    st[0] && /ORDER BY t\.updated_at DESC/.test(st[0].text) && st[0].values.includes(handler.LIST_LIMIT));
  assert('titleOf names an empty conversation rather than showing nothing', handler.titleOf('   ') === 'New conversation');

  const broken = await call(handler, { db: { fail: /FROM mathis_threads t/ } });
  assert('a list that cannot be read is an error, never an empty list',
    broken.statusCode === 503 && !(broken.body && broken.body.threads), String(broken.statusCode));
}

// ── 3. Reading one conversation ───────────────────────────────────────────
console.log('\n══════════ reading one conversation ══════════');
{
  const res = await call(handler, { query: { id: '12' }, db: { owned: true, messages: [
    // As the driver returns them: newest first.
    { role: 'assistant', content: 'About 412 tons.', created_at: '2026-12-10T15:01:00Z' },
    { role: 'user', content: '<img src=x onerror=alert(1)>', created_at: '2026-12-10T15:00:30Z' },
    { role: 'system', content: null, created_at: '2026-12-10T15:00:00Z' },
  ] } });
  assert('one of the caller\'s own conversations opens', res.statusCode === 200, String(res.statusCode));
  const m = (res.body && res.body.messages) || [];
  assert('  its turns come back oldest first', m.length === 3 && m[2].content === 'About 412 tons.', JSON.stringify(m));
  assert('  a role is user or assistant and nothing else', m.every(x => x.role === 'user' || x.role === 'assistant'));
  assert('  content is always a string, even a null one', m.every(x => typeof x.content === 'string'));
  assert('  and the words are returned as stored — escaping is the page\'s job, done there',
    m[1] && m[1].content === '<img src=x onerror=alert(1)>');
  assert('  with no table in sight: only words are kept', m.every(x => Object.keys(x).sort().join() === 'content,createdAt,role'));
  const st = threadStatements();
  assert('both statements carry the caller\'s company and user id',
    st.length === 2 && st.every(scopedToCaller), JSON.stringify(st.map(s => s.values)));
  assert('  the messages are joined back to the owner check, not read by thread id alone',
    st[1] && /JOIN mathis_threads t/.test(st[1].text) && /t\.user_id/.test(st[1].text));
  assert('olderNotShown is false for a short conversation', res.body && res.body.olderNotShown === false);

  const many = Array.from({ length: handler.MESSAGE_LIMIT }, (_, i) => ({ role: 'user', content: 'q' + i, created_at: null }));
  const longOne = await call(handler, { query: { id: '12' }, db: { owned: true, messages: many } });
  assert('  and true when the limit was reached, so the page can say so', longOne.body && longOne.body.olderNotShown === true);

  const theirs = await call(handler, { query: { id: '13' }, db: { owned: false, messages: [{ role: 'user', content: 'secret' }] } });
  assert('somebody else\'s conversation is 404, the same as one that does not exist',
    theirs.statusCode === 404 && !JSON.stringify(theirs.body).includes('secret'), String(theirs.statusCode));
  assert('  and its words are never even read',
    !statements.some(s => /mathis_messages/.test(s.text)));

  for (const bad of ['0', '-4', '1.5', '12abc', "1; DELETE FROM mathis_threads"]) {
    const r = await call(handler, { query: { id: bad }, db: { threads: [] } });
    const read = statements.some(s => /SELECT id, division/.test(s.text));
    assert(`an id of ${JSON.stringify(bad)} opens nothing`, r.statusCode === 200 && !read && Array.isArray(r.body.threads));
  }

  const broken = await call(handler, { query: { id: '12' }, db: { owned: true, fail: /mathis_messages/ } });
  assert('a conversation that cannot be read is an error, never an empty one',
    broken.statusCode === 503 && !(broken.body && broken.body.messages));
}

// ── 4. Deleting one ───────────────────────────────────────────────────────
console.log('\n══════════ deleting one ══════════');
{
  const none = await call(handler, { method: 'DELETE', query: {} });
  assert('a delete with no id is refused', none.statusCode === 400 && !statements.some(s => /DELETE/.test(s.text)));
  const bad = await call(handler, { method: 'DELETE', query: { id: '1 OR 1=1' } });
  assert('  and so is one whose id is not a whole number', bad.statusCode === 400 && !statements.some(s => /DELETE/.test(s.text)));
  const theirs = await call(handler, { method: 'DELETE', query: { id: '13' }, db: { deleteHits: false } });
  assert('somebody else\'s conversation cannot be deleted — 404', theirs.statusCode === 404, String(theirs.statusCode));
  const st = statements.filter(s => /DELETE FROM mathis_threads/.test(s.text));
  assert('  because ownership is in the DELETE\'s own WHERE', st.length === 1 && scopedToCaller(st[0]));
  const mine = await call(handler, { method: 'DELETE', query: { id: '12' }, db: { deleteHits: true } });
  assert('the caller\'s own goes', mine.statusCode === 200 && mine.body.ok === true && mine.body.id === 12);
  assert('  and nothing but a mathis_threads row is ever deleted',
    statements.filter(s => /DELETE/.test(s.text)).every(s => /DELETE FROM mathis_threads/.test(s.text)));
  const broken = await call(handler, { method: 'DELETE', query: { id: '12' }, db: { fail: /DELETE FROM mathis_threads/ } });
  assert('a delete that fails says so rather than reporting success', broken.statusCode === 503);
}

// ── 5. What this login can read ───────────────────────────────────────────
console.log('\n══════════ what this login can read ══════════');
{
  const MIXED = { turf: 'level3', paving: 'level2', kiewit: 'sales' };
  const res = await call(handler, { query: { catalog: '1' }, token: tokenFor({ divisionRoles: MIXED }), db: { divisionRoles: MIXED } });
  assert('the catalogue answers', res.statusCode === 200, String(res.statusCode));
  const c = res.body || {};
  const levels = Object.fromEntries((c.divisions || []).map(d => [d.division, d.level]));
  assert('each division the login holds comes with its level',
    levels.turf === 'full' && levels.paving === 'basic' && levels.kiewit === 'sales', JSON.stringify(levels));
  assert('  and no division it does not hold is named',
    Object.keys(levels).sort().join() === 'kiewit,paving,turf', Object.keys(levels).join());
  assert('  each level says in words what it means',
    (c.divisions || []).every(d => typeof d.means === 'string' && d.means.length > 10)
      && /no dollar figures/.test(c.divisions.find(d => d.division === 'kiewit').means)
      && /pay rates/.test(c.divisions.find(d => d.division === 'turf').means));
  const authz = mctx.authzFrom({ userId: USER_ID, username: 'jsmith', companyCode: COMPANY, role: 'level2', divisionRoles: MIXED, isPlatformAdmin: false });
  assert('the datasets listed are exactly the ones the model is offered',
    (c.datasets || []).map(d => d.key).join() === data.catalogFor(authz).map(d => d.key).join(),
    (c.datasets || []).map(d => d.key).join());
  assert('  as key, label, description and the login\'s own level there — no field list, no level internals',
    (c.datasets || []).every(d => ['key', 'label', 'about'].every(k => k in d)
      && Object.keys(d).every(k => ['about', 'key', 'label', 'bestTier'].includes(k))),
    JSON.stringify((c.datasets || [])[0]));
  assert('the catalogue reads nothing but the account',
    statements.every(s => /FROM\s+users u/.test(s.text)), statements.map(s => s.text.slice(0, 40)).join(' | '));

  // The token says level 3; the account now says sales. The account wins.
  const demoted = await call(handler, { query: { catalog: '1' },
    token: tokenFor({ divisionRoles: { turf: 'level3' } }), db: { divisionRoles: { turf: 'sales' } } });
  const dl = demoted.body && demoted.body.divisions && demoted.body.divisions[0];
  assert('levels are re-read from the account, not taken from a 30-day token',
    dl && dl.division === 'turf' && dl.level === 'sales', JSON.stringify(dl));
  assert('  so a demoted login is offered no money datasets',
    !(demoted.body.datasets || []).some(d => d.key === 'bid_lines' || d.key === 'daily_entries'),
    (demoted.body.datasets || []).map(d => d.key).join());

  const field = await call(handler, { query: { catalog: '1' },
    token: tokenFor({ divisionRoles: { timesheet: 'level1', fuel: 'level1' } }),
    db: { divisionRoles: { timesheet: 'level1', fuel: 'level1' } } });
  assert('a field-only login is told so, with nothing else listed',
    field.body && field.body.fieldOnly === true && !field.body.divisions.length && !field.body.datasets.length,
    JSON.stringify(field.body));
  const nothing = await call(handler, { query: { catalog: '1' }, token: tokenFor({ divisionRoles: {} }), db: { divisionRoles: {} } });
  assert('  and so is a login holding no division at all', nothing.body && nothing.body.fieldOnly === true);

  const admin = await call(handler, { query: { catalog: '1' }, token: tokenFor({ isPlatformAdmin: true }), db: { isPlatformAdmin: true } });
  assert('a platform admin sees every dataset at the full level',
    admin.body && admin.body.datasets.length === data.registry.size
      && admin.body.divisions.every(d => d.level === 'full'), admin.body && String(admin.body.datasets.length));
}
{
  // REGRESSION (page-widget-endpoint-5). A login's level differs division by
  // division, so the page checks a starting question against the level held
  // IN THAT DATASET: the engine's bestTier for it, passed through untouched.
  const TIERS = ['sales', 'basic', 'full'];
  const MIX = { paving: 'sales', quarry: 'level3' };
  const mixAuthz = mctx.authzFrom({ userId: USER_ID, username: 'jsmith', companyCode: COMPANY, role: 'level2', divisionRoles: MIX, isPlatformAdmin: false });
  const res = await call(handler, { query: { catalog: '1' }, token: tokenFor({ divisionRoles: MIX }), db: { divisionRoles: MIX } });
  const engineSays = data.catalogFor(mixAuthz);
  const sent = (res.body && res.body.datasets) || [];
  assert('each dataset carries the bestTier the engine gives it, and nothing the engine did not',
    sent.length === engineSays.length && sent.every((d, i) =>
      d.bestTier === (TIERS.includes(engineSays[i].bestTier) ? engineSays[i].bestTier : undefined)),
    JSON.stringify(sent.map(d => [d.key, d.bestTier])));
  if (!engineSays.some(d => d.bestTier)) {
    console.log('  ~ the data engine gives no bestTier yet — the passthrough is checked against a stand-in catalogue below');
  } else {
    const jobs = sent.find(d => d.key === 'jobs');
    assert('  a login at sales in the only jobs division it holds is at sales in jobs, whatever it holds elsewhere',
      !jobs || jobs.bestTier === 'sales', JSON.stringify(jobs));
  }
  // The endpoint's half of the contract, independent of the engine's: a
  // known bestTier is passed through as given, an unknown one is dropped.
  const realCatalogFor = data.catalogFor;
  let standIn, unknown;
  try {
    data.catalogFor = a => realCatalogFor(a).map(d => Object.assign({}, d, { bestTier: d.key === 'jobs' ? 'sales' : 'full' }));
    standIn = await call(handler, { query: { catalog: '1' }, token: tokenFor({ divisionRoles: MIX }), db: { divisionRoles: MIX } });
    data.catalogFor = a => realCatalogFor(a).map(d => Object.assign({}, d, { bestTier: 'level3' }));
    unknown = await call(handler, { query: { catalog: '1' }, token: tokenFor({ divisionRoles: MIX }), db: { divisionRoles: MIX } });
  } finally { data.catalogFor = realCatalogFor; }
  const sd = (standIn.body && standIn.body.datasets) || [];
  assert('  passed through exactly as the engine gives it',
    sd.length > 1 && sd.every(d => d.bestTier === (d.key === 'jobs' ? 'sales' : 'full')),
    JSON.stringify(sd.map(d => [d.key, d.bestTier])));
  assert('  and a level the page would not understand is never sent',
    ((unknown.body && unknown.body.datasets) || []).every(d => !('bestTier' in d)));
}

// ── 6. Feedback from the page ─────────────────────────────────────────────
console.log('\n══════════ feedback from the page ══════════');
{
  const division = async sent => {
    await call(feedback, { method: 'POST', body: { verdict: 'up', division: sent, asked: 'q', answered: 'a' } });
    const ins = statements.find(s => /INSERT INTO mathis_feedback/.test(s.text));
    return ins ? ins.values[4] : undefined;
  };
  assert('feedback from the Mathis page is filed as \'all\'', await division('all') === 'all');
  assert('  however the page spells it', await division(' ALL ') === 'all');
  assert('  a real division is still itself', await division('paving') === 'paving');
  assert('  and anything else is still dropped, not stored as typed', await division('everything') === null);
}

// ── 6b. Asking: the question endpoint the page and the panels share ───────
console.log('\n══════════ asking ══════════');
async function askCall(body, { token = tokenFor(), db = {}, script = null } = {}) {
  modelCalls.length = 0;
  modelScript = script;
  try { return await call(askApi, { method: 'POST', body, token, db }); }
  finally { modelScript = null; onModelCall = null; }
}
const offered = (i = 0) => ((modelCalls[i] && modelCalls[i].tools) || []).map(t => t.name);
{
  // REGRESSION (page-widget-endpoint-1). query_data answers with a table only
  // the current widget can draw. A copy of mathis.js open since before the
  // deploy drops that digest without a word, so the tool is offered only to
  // a widget that says it can draw it.
  const old = await askCall({ message: 'hello', division: 'paving' });
  assert('an older widget, which sends no renders list, is answered', old.statusCode === 200 && old.body && old.body.ok,
    `${old.statusCode} ${JSON.stringify(old.body)}`);
  assert('  and is never offered query_data, whose table it cannot draw',
    !offered().includes('query_data') && offered().includes('get_division_figures'), offered().join());
  assert('  and the model is told so, rather than left to promise a read it has no tool for',
    /query_data is not available here/.test(JSON.stringify(modelCalls[0] && modelCalls[0].messages)));
  const oldSet = offered().join();

  const cur = await askCall({ message: 'hello', division: 'paving', renders: ['query'] });
  assert('a widget that says it draws query tables is offered query_data',
    cur.statusCode === 200 && offered().includes('query_data'), offered().join());
  assert('  and otherwise exactly the tools an older widget gets',
    offered().filter(n => n !== 'query_data').join() === oldSet, offered().join() + ' vs ' + oldSet);
  assert('  with no note telling the model it is missing',
    !/query_data is not available here/.test(JSON.stringify(modelCalls[0] && modelCalls[0].messages)));

  for (const junk of ['query', { 0: 'query' }, [{}], ['queryx'], ['query'.padEnd(40, ' ')], Array(8).fill('nope').concat('query'), null]) {
    await askCall({ message: 'hello', division: 'paving', renders: junk });
    assert(`a renders of ${JSON.stringify(junk).slice(0, 40)} unlocks nothing`, !offered().includes('query_data'), offered().join());
  }
  assert('rendersFrom keeps only known short names, once each',
    tools_.rendersFrom([' Query ', 'query', 'library', 7]).join() === 'query');

  const authzP = mctx.authzFrom({ userId: USER_ID, username: 'jsmith', companyCode: COMPANY, role: 'level2', divisionRoles: { paving: 'level2' }, isPlatformAdmin: false });
  const before = tools_.toolsFor(['paving'], 'paving', authzP).map(t => t.name);
  assert('toolsFor without a renders list leaves query_data out', !before.includes('query_data'), before.join());
  assert('  and with one that claims query, adds only it',
    tools_.toolsFor(['paving'], 'paving', authzP, { renders: ['query'] }).map(t => t.name).filter(n => n !== 'query_data').join() === before.join());

  // An older widget on the Mathis page asks as 'all' with no renders.
  const oldAll = await askCall({ message: 'hello', division: 'all' });
  assert('an older widget asking as the whole company is answered, not crashed',
    oldAll.statusCode === 200 && oldAll.body && oldAll.body.ok, `${oldAll.statusCode} ${JSON.stringify(oldAll.body)}`);
  assert('  with its division figures and no query_data',
    offered().includes('get_division_figures') && !offered().includes('query_data'), offered().join());

  // The model can emit any tool name. One this widget was not offered is
  // not run, so its digest never reaches a widget that would drop it.
  const named = await askCall({ message: 'jobs?', division: 'paving' }, {
    script: [{ tools: [{ name: 'query_data', input: { dataset: 'jobs' } }], stop: 'tool_use' }, { text: 'I cannot list them here.', stop: 'end_turn' }],
  });
  const results = JSON.stringify(modelCalls[1] && modelCalls[1].messages);
  assert('a query_data call from a widget that was not offered it is refused, not run',
    named.statusCode === 200 && /There is no tool called query_data here/.test(results)
      && !(named.body.digests || []).length && !statements.some(s => /app_data|daily_tracking/.test(s.text)),
    results && results.slice(-300));
}
{
  // REGRESSION (levels-engine-jobs-planning-4). The system prompt goes to
  // every caller and is cached for all of them. A division named in it, even
  // as an example, tells a login that does not hold it that it exists.
  const NAMES = [/\bTurf\b/i, /\bPaving\b/i, /Pinetree|Kiewit/i, /Mansio/i, /\bQuarry\b/i, /Dust Control/i, /Intercompany/i, /\btrucking\b/i];
  const hits = NAMES.filter(re => re.test(askApi.SYSTEM)).map(String);
  assert('the system prompt names no division', !hits.length, hits.join(' '));
  await askCall({ message: 'hello', division: 'paving', renders: ['query'] });
  assert('  and it is the system prompt every caller is sent',
    modelCalls[0] && modelCalls[0].system && modelCalls[0].system[0].text === askApi.SYSTEM);
}
{
  // REGRESSION (page-widget-endpoint-2, the server's half). A conversation
  // the client names but that is no longer there — deleted, perhaps in
  // another tab — starts with no history. The client is told, so it can say
  // so instead of leaving the old words on screen as if they were in mind.
  const gone = await askCall({ message: 'and the next week?', division: 'paving', threadId: 42, renders: ['query'] },
    { db: { threadOwned: false, newThreadId: 501 } });
  assert('a claimed conversation that is not there is reported as reset, with the new one\'s id',
    gone.body && gone.body.threadReset === true && gone.body.threadId === 501, JSON.stringify(gone.body));
  const kept = await askCall({ message: 'and the next week?', division: 'paving', threadId: 42, renders: ['query'] },
    { db: { threadOwned: true, history: [{ role: 'assistant', content: 'Earlier answer.' }, { role: 'user', content: 'Earlier question.' }] } });
  assert('  one that is there is carried on, with nothing reported',
    kept.body && kept.body.threadId === 42 && !('threadReset' in kept.body), JSON.stringify(kept.body));
  const unsure = await askCall({ message: 'and the next week?', division: 'paving', threadId: 42, renders: ['query'] },
    { db: { fail: /SELECT id FROM mathis_threads/ } });
  assert('  and a check that failed is not reported as a deletion — that conversation may well exist',
    unsure.statusCode === 200 && !('threadReset' in unsure.body), JSON.stringify(unsure.body));
  const fresh = await askCall({ message: 'hello', division: 'paving', renders: ['query'] }, { db: { newThreadId: 502 } });
  assert('  nor is a new conversation that claimed none', fresh.body && fresh.body.threadId === 502 && !('threadReset' in fresh.body));
}
{
  // REGRESSION (page-widget-endpoint-7). A field-only login on the Mathis
  // page is answered in personal mode. Its conversation is still the page's,
  // so it is filed under 'all' — the only kind the page lists — and comes
  // back in History and on a reload. What it may READ stays personal.
  const FIELD = { timesheet: 'level1' };
  const r = await askCall({ message: 'my hours this week', division: 'all', renders: ['query'] },
    { token: tokenFor({ divisionRoles: FIELD }), db: { divisionRoles: FIELD } });
  const ins = statements.find(s => /INSERT INTO mathis_threads/.test(s.text));
  assert('a field-only login asking from the Mathis page has its conversation filed under the page',
    r.statusCode === 200 && ins && ins.values.includes('all'), ins && JSON.stringify(ins.values));
  assert('  while it is still answered in personal mode, with its own records only',
    r.body.division === null && !offered().includes('get_division_figures') && !offered().includes('query_data')
      && offered().includes('get_my_records'), `${r.body.division} ${offered().join()}`);
  const msgs = statements.filter(s => /INSERT INTO mathis_messages/.test(s.text));
  assert('  and each message keeps the scope that produced it — personal, not the whole company',
    msgs.length === 2 && msgs.every(s => s.values.includes(null) && !s.values.includes('all')), JSON.stringify(msgs.map(s => s.values)));

  await askCall({ message: 'my hours', division: 'paving' },
    { token: tokenFor({ divisionRoles: FIELD }), db: { divisionRoles: FIELD } });
  const elsewhere = statements.find(s => /INSERT INTO mathis_threads/.test(s.text));
  assert('  but the same login\'s conversation on a division page is not the Mathis page\'s',
    elsewhere && !elsewhere.values.includes('all'), elsewhere && JSON.stringify(elsewhere.values));
  await askCall({ message: 'hello', division: 'paving', renders: ['query'] });
  const pav = statements.find(s => /INSERT INTO mathis_threads/.test(s.text));
  assert('  and a division page\'s conversation is filed under its division, as before',
    pav && pav.values.includes('paving') && !pav.values.includes('all'));
}
{
  // REGRESSION (page-widget-endpoint-3, and the review's VB-2). vercel.json
  // gives the function 300 s, and one stopped at the limit loses the whole
  // turn — nothing is saved until the loop is done. Past the time budget no
  // more tools are run or offered and the next call writes the answer. And
  // the decision is made before a call starts: a call that may still ask for
  // tools starts only if it and the answer call after it both fit, each as
  // long as the longest call so far — otherwise a call starting just inside
  // the budget could run a minute and leave the answer call to overrun.
  const vercelCfg = JSON.parse(fs.readFileSync(root('vercel.json'), 'utf8'));
  const limitMs = ((vercelCfg.functions['api/ai/mathis.js'] || {}).maxDuration || 0) * 1000;
  assert('the function limit the loop plans against is the one vercel.json gives it',
    askApi.FUNCTION_LIMIT_MS === limitMs && limitMs > 0, `${askApi.FUNCTION_LIMIT_MS} vs ${limitMs}`);
  assert('the time budget leaves a model call\'s worth of room under the function\'s limit',
    askApi.WALL_BUDGET_MS > 0 && askApi.WALL_BUDGET_MS <= limitMs - 45000, `${askApi.WALL_BUDGET_MS} vs ${limitMs}`);
  // Done with time to save: inside the limit, less what saving needs.
  const inTime = ms => ms <= limitMs - askApi.SAVE_RESERVE_MS;

  // One question on a stopped clock. Model call i moves it on by
  // durations[i] seconds. Returns the response, the requests the model was
  // sent, and how far the clock had moved when the handler returned.
  async function timed(durations, script) {
    const start = 5000000;
    let now = start;
    const realNow = askApi.clock.now;
    askApi.clock.now = () => now;
    let r;
    try {
      modelCalls.length = 0;
      modelScript = script;
      let i = 0;
      onModelCall = () => { now += (durations[i++] || 0) * 1000; };
      r = await call(askApi, { method: 'POST', body: { message: 'a long one', division: 'paving', threadId: 42, renders: ['query'] },
        db: { threadOwned: true } });
    } finally { askApi.clock.now = realNow; modelScript = null; onModelCall = null; }
    return { r, calls: modelCalls.slice(), endMs: now - start,
      saved: statements.filter(s => /INSERT INTO mathis_messages/.test(s.text)).length === 2 };
  }
  const tool = n => ({ name: 'no_such_tool_' + n, input: {} });
  const resultsIn = c => JSON.stringify((c && c.messages) || []);

  // Every call takes two minutes. After the first, a second that may ask for
  // tools would leave no room for the answer after it, so it IS the answer.
  const a = await timed([120, 120, 120], [
    { tools: [tool('a')], stop: 'tool_use' },
    { text: 'Here is what I could check.', stop: 'end_turn' },
  ]);
  assert('the first call may ask for tools', a.calls.length === 2 && !a.calls[0].tool_choice, String(a.calls.length));
  assert('  and the tool it asked for, inside the budget, is run',
    /There is no tool called no_such_tool_a/.test(resultsIn(a.calls[1])) && !/nearly up/.test(resultsIn(a.calls[1])));
  assert('a call that, as long as the first, would leave no time for the answer after it writes the answer — tool_choice none',
    a.calls[1] && a.calls[1].tool_choice && a.calls[1].tool_choice.type === 'none', JSON.stringify(a.calls[1] && a.calls[1].tool_choice));
  assert('  at low effort, so it fits in what is left of the function\'s time',
    a.calls[1] && a.calls[1].output_config && a.calls[1].output_config.effort === 'low', JSON.stringify(a.calls[1] && a.calls[1].output_config));
  assert('  and the answer arrives and is saved, inside the function\'s limit',
    a.r.statusCode === 200 && a.r.body.answer === 'Here is what I could check.' && a.saved && inTime(a.endMs),
    `${a.endMs} ms ${JSON.stringify(a.r.body)}`);

  // The review's case: the first call runs to 229.9 s, just inside the
  // budget. The next is the answer — not a medium-effort round that runs
  // another minute and leaves a third call to overrun the function.
  const b = await timed([229.9, 50, 30], [
    { tools: [tool('a')], stop: 'tool_use' },
    { text: 'What I have so far.', tools: [tool('b')], stop: 'tool_use' },
    { text: ' One round too many.', stop: 'end_turn' },
  ]);
  assert('a call starting just inside the budget, after one that took nearly all of it, writes the answer',
    b.calls[1] && b.calls[1].tool_choice && b.calls[1].tool_choice.type === 'none' && b.calls[1].output_config.effort === 'low',
    JSON.stringify(b.calls[1] && [b.calls[1].tool_choice, b.calls[1].output_config]));
  assert('  and a late call that asks for a tool anyway is still the last one',
    b.calls.length === 2 && b.r.statusCode === 200 && b.r.body.answer === 'What I have so far.' && b.saved,
    `${b.calls.length} ${JSON.stringify(b.r.body && b.r.body.answer)}`);
  assert('  so the turn is saved inside the function\'s limit', inTime(b.endMs), `${b.endMs} ms`);

  // Calls a little over a minute each: tools while there is room for them,
  // and the answer from the call that would leave none.
  const step = n => ({ text: `Step ${n}. `, tools: [tool('s' + n)], stop: 'tool_use' });
  const d = await timed([65, 65, 65, 65, 65, 65], [step(1), step(2), step(3), step(4), step(5), { text: 'Done.', stop: 'end_turn' }]);
  assert('with calls a little over a minute, tools are used while there is room for them',
    d.calls.length >= 3 && !d.calls[1].tool_choice && !d.calls[2].tool_choice, String(d.calls.length));
  assert('  the call that would leave no room writes the answer, and is the last',
    d.calls.length === 4 && d.calls[3].tool_choice && d.calls[3].tool_choice.type === 'none',
    `${d.calls.length} ${JSON.stringify(d.calls.map(c => c.tool_choice || null))}`);
  assert('  and all of it is saved inside the function\'s limit', d.saved && inTime(d.endMs), `${d.endMs} ms`);

  // A call that itself runs past the budget: what it asks for is not run,
  // and the call after it writes the answer.
  const e = await timed([235, 30], [
    { tools: [tool('a')], stop: 'tool_use' },
    { text: 'Here is what I could check.', stop: 'end_turn' },
  ]);
  assert('a tool asked for after the deadline is not run, and the model is told why',
    /The time for this question is nearly up/.test(resultsIn(e.calls[1])) && !/There is no tool called no_such_tool_a/.test(resultsIn(e.calls[1])),
    resultsIn(e.calls[1]).slice(-300));
  assert('  and the next call writes the answer, at low effort, and it is saved',
    e.calls.length === 2 && e.calls[1].tool_choice && e.calls[1].tool_choice.type === 'none'
      && e.calls[1].output_config.effort === 'low' && e.r.body.answer === 'Here is what I could check.' && e.saved,
    `${e.calls.length} ${JSON.stringify(e.r.body)}`);

  // A quick question is untouched by any of this.
  const f = await timed([5, 5, 5], [step(1), step(2), { text: 'Done.', stop: 'end_turn' }]);
  assert('a quick question keeps every tool round it asks for',
    f.calls.length === 3 && f.calls.every(c => !c.tool_choice) && f.r.body.answer === 'Step 1. Step 2. Done.',
    `${f.calls.length} ${JSON.stringify(f.r.body.answer)}`);
}
{
  // REGRESSION (review VB-1). query_data's date_from and date_to are built by
  // the model from the context line's "today", and the engine counts days as
  // the office does (America/New_York). The server's UTC day turns over at
  // 7 pm Eastern, so an evening "today" built from it asked for tomorrow and
  // came back empty. Every clock the handler reads is stopped at `iso`.
  const RealDate = global.Date;
  const stoppedAt = iso => {
    const FIXED = RealDate.parse(iso);
    return class extends RealDate {
      constructor(...a) { if (a.length) super(...a); else super(FIXED); }
      static now() { return FIXED; }
    };
  };
  const todaySent = async iso => {
    global.Date = stoppedAt(iso);
    try { await askCall({ message: 'hours logged today?', division: 'paving', renders: ['query'] }); }
    finally { global.Date = RealDate; }
    const sent = JSON.stringify(modelCalls[0] && modelCalls[0].messages);
    const m = /Today is (\d{4}-\d{2}-\d{2})/.exec(sent || '');
    return { day: m && m[1], sent: sent || '' };
  };
  const evening = await todaySent('2026-12-17T01:30:00Z');     // 8:30 pm Eastern on the 16th
  assert('of an evening in the office, the model is told the office\'s day, not the server\'s UTC tomorrow',
    evening.day === '2026-12-16', String(evening.day));
  assert('  the same day the data engine counts as today',
    evening.day === data.engine.officeToday(new Date('2026-12-17T01:30:00Z')));
  assert('  and whose day it is', /the office's day/.test(evening.sent));
  const morning = await todaySent('2026-12-16T14:00:00Z');
  assert('  and in the morning it is that same day', morning.day === '2026-12-16', String(morning.day));
  const newYear = await todaySent('2027-01-01T03:00:00Z');     // 10 pm on New Year's Eve
  assert('  even on the evening the year turns over in UTC first', newYear.day === '2026-12-31', String(newYear.day));
}
{
  // REGRESSION (review VB-3). A step is on the user's screen, and the model
  // can put anything in a tool's input. A dataset or division the login does
  // not hold is never named there, and a tool this widget was not offered
  // shows no step and spends none of the budget: nothing was read.
  const guesses = [
    { name: 'query_data', input: { dataset: 'quarry_sales' } },
    { name: 'query_data', input: { dataset: 'scheduler_assignments' } },
  ];
  const old = await askCall({ message: 'quarry?', division: 'paving' },
    { script: [{ tools: guesses, stop: 'tool_use' }, { text: 'Not here.', stop: 'end_turn' }] });
  assert('a tool this widget was not offered shows no step',
    old.statusCode === 200 && Array.isArray(old.body.steps) && old.body.steps.length === 0, JSON.stringify(old.body.steps));
  assert('  and spends none of the tool budget', old.body.toolCallsUsed === 0, String(old.body.toolCallsUsed));
  assert('  while the model is still told there is no such tool',
    (JSON.stringify(modelCalls[1] && modelCalls[1].messages).match(/There is no tool called query_data here/g) || []).length === 2);

  const cur = await askCall({ message: 'quarry?', division: 'paving', renders: ['query'] }, { script: [{ tools: guesses.concat([
    { name: 'get_division_figures', input: { division: 'quarry' } },
    { name: 'get_job_history', input: { division: 'kiewit' } },
    { name: 'get_my_records', input: { area: 'driver' } },
  ]), stop: 'tool_use' }, { text: 'Not here.', stop: 'end_turn' }] });
  const shown = (cur.body.steps || []).join(' | ');
  assert('a dataset or division this login does not hold is never named in a step',
    (cur.body.steps || []).length === 5 && !/quarry|scheduler|booking|kiewit|pinetree|haul/i.test(shown), shown);
  const jobsLabel = data.registry.get('jobs').label.toLowerCase();
  const held = await askCall({ message: 'jobs?', division: 'paving', renders: ['query'] }, { script: [{ tools: [
    { name: 'query_data', input: { dataset: 'jobs', group_by: ['status'], metrics: [{ fn: 'count' }] } },
    { name: 'get_division_figures', input: { division: 'paving' } },
  ], stop: 'tool_use' }, { text: 'Here.', stop: 'end_turn' }] });
  assert('  while one it does hold still is',
    (held.body.steps || []).join(' | ') === `Querying ${jobsLabel} | Reading Paving figures`, (held.body.steps || []).join(' | '));
  assert('stepLabelFor names nothing for an input that is not an object',
    tools_.stepLabelFor(['paving'], mctx.authzFrom({ userId: USER_ID, username: 'j', companyCode: COMPANY, role: 'level2', divisionRoles: { paving: 'level2' }, isPlatformAdmin: false }),
      'get_division_figures', 'paving') === 'Reading figures');
}

// ── 7. The page, statically ───────────────────────────────────────────────
console.log('\n══════════ the page, as written ══════════');
const pageHtml = fs.readFileSync(root('mathis.html'), 'utf8');
const pageScript = (pageHtml.match(/<script>([\s\S]*?)<\/script>/g) || []).join('\n');
const widget = fs.readFileSync(root('mathis.js'), 'utf8');
{
  assert('the page sends anyone signed out to the login page',
    /if \(!token \|\| !user\) window\.location\.replace\('index\.html'\)/.test(pageScript));
  assert('  and asks as the whole company — every division this login holds',
    /const DIVISION = 'all';/.test(pageScript));
  assert('  with a place reserved for the module', /<div id="mathis-module"><\/div>/.test(pageHtml));
  // REGRESSION (page-widget-endpoint-4). Every division page caches plain
  // mathis.js; an older copy run here builds a floating launcher and no API.
  assert('the page loads the widget by a versioned URL, not the division pages\' cached one',
    /<script src="mathis\.js\?v=[A-Za-z0-9._-]+" defer><\/script>/.test(pageHtml)
      && !/<script src="mathis\.js" defer>/.test(pageHtml));
  assert('the page script never writes markup: every name and title goes in as text',
    !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(pageScript));
  assert('  and its only server is its own endpoint',
    (pageScript.match(/fetch\(\s*'([^']+)/g) || []).every(f => /\/api\/ai\/mathis-module/.test(f)));

  // Each starting question names the dataset it needs; one naming a dataset
  // that no longer exists would never be offered, silently.
  const starts = [...pageScript.matchAll(/\{ ds: '([a-z_]+)',\s*needs: '([a-z]+)'/g)].map(m => ({ ds: m[1], needs: m[2] }));
  assert('every starting question names a dataset that exists',
    starts.length >= 3 && starts.every(s => data.registry.has(s.ds)),
    starts.filter(s => !data.registry.has(s.ds)).map(s => s.ds).join());
  assert('  at a level that exists', starts.every(s => ['sales', 'basic', 'full'].includes(s.needs)));
  // A suggestion offered at 'sales' must be answerable at sales.
  const salesOk = starts.filter(s => s.needs === 'sales').every(s => {
    const ds = data.registry.get(s.ds);
    return data.engine.TIER_RANK[ds.minTier || 'basic'] <= data.engine.TIER_RANK.sales;
  });
  assert('  and none is offered to sales that sales cannot ask', salesOk);

  const vercel = JSON.parse(fs.readFileSync(root('vercel.json'), 'utf8'));
  const fnCfg = vercel.functions && vercel.functions['api/ai/mathis-module.js'];
  assert('the endpoint is deployed with the library files it requires',
    fnCfg && fnCfg.includeFiles === 'api/**', JSON.stringify(fnCfg));
}

// ── 8. The way in, from divisions.html ────────────────────────────────────
console.log('\n══════════ the way in ══════════');
{
  const div = fs.readFileSync(root('divisions.html'), 'utf8');
  assert('divisions.html has a door to the Mathis page', /<a href="mathis\.html"[^>]*id="mathisEntry"/.test(div));
  assert('  hidden until the script decides', /\.exec-entry \{[^}]*display: none/.test(div));
  const fieldSide = (/const FIELD_SIDE = (\[[^\]]*\])/.exec(div) || [])[1];
  let list = null;
  try { list = JSON.parse(fieldSide.replace(/'/g, '"')); } catch {}
  assert('  and its field-side list is the server\'s own',
    list && list.slice().sort().join() === [...mctx.FIELD_ONLY].sort().join(), fieldSide);

  // The rule, run against the lists it will meet.
  const block = (/(const FIELD_SIDE[\s\S]*?\n    \})/.exec(div) || [])[1];
  const shows = visible => {
    const el = { style: { display: 'none' } };
    const document = { getElementById: id => (id === 'mathisEntry' ? el : null) };
    // eslint-disable-next-line no-new-func
    new Function('visibleDivisions', 'document', block)(visible, document);
    return el.style.display === 'flex';
  };
  assert('  drawn for anyone holding a division',
    block && shows(['paving']) && shows(['timesheet', 'quarry']) && shows(['safety']));
  assert('  and not for a login that only has its own entries',
    block && !shows(['timesheet']) && !shows(['timesheet', 'fuel', 'driver', 'quarry_sales']) && !shows([]));
}

// ── 9. The page running, with the module in it ────────────────────────────
let JSDOM = null, VirtualConsole = null;
try { ({ JSDOM, VirtualConsole } = require('jsdom')); } catch { /* optional dev dependency */ }
const WIDGET_TAG = /<script src="mathis\.js(?:\?v=[^"]*)?" defer><\/script>/;
if (!JSDOM) {
  console.log('  ~ the page in a browser (skipped: jsdom not installed)');
} else {
  console.log('\n══════════ the page, running ══════════');
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const settle = async () => { for (let i = 0; i < 6; i++) await sleep(15); };
  const NUDGE_DELAY = Number((/var NUDGE_DELAY = (\d+)/.exec(widget) || [])[1]) || 1100;

  const HOSTILE = '<img src=x onerror="window.__pwned=1">';
  const CATALOG = {
    fieldOnly: false,
    divisions: [
      { division: 'turf', name: 'Turf Management', level: 'full', means: 'everything' },
      { division: 'paving', name: 'Paving', level: 'basic', means: 'job figures' },
    ],
    datasets: ['daily_entries', 'jobs', 'bid_lines', 'purchase_orders'].map(k => ({ key: k, label: k, about: k })),
  };
  const QUERY = {
    kind: 'query', dataset: 'daily_entries', label: 'Hours ' + HOSTILE,
    query: { group_by: ['job'], date_from: '2026-11-01', date_to: '2026-11-30' },
    divisions: ['Turf Management', 'Paving'],
    excludedDivisions: [{ division: 'Pinetree', reason: 'labor cost needs level 3' }],
    unreadable: ['Paving daily entries'],
    loadCapped: true,
    columns: [
      { key: 'job', label: 'Job', type: 'text' },
      { key: 'hours', label: 'Hours', type: 'number' },
      { key: 'cost', label: 'Labor cost', type: 'money' },
      { key: 'entries', label: 'Entries', type: 'number' },
    ],
    rows: [
      { job: '=HYPERLINK("http://x")', hours: 40, cost: 2400, entries: 9 },
      { job: HOSTILE, hours: 12.5, cost: null, entries: 3 },
      { job: 'Franklin', hours: null, cost: 900, entries: 2 },
      { job: 'Oakmont', hours: 8, cost: 300, entries: 1 },
    ],
    matchedRows: 31, groupCount: 4, shown: 4, truncated: false,
    totals: { hours: 60.5, cost: 3600, entries: 15 },
  };
  const NEGATIVE = Object.assign({}, QUERY, {
    label: 'Variance', excludedDivisions: [], unreadable: [], loadCapped: false,
    columns: [{ key: 'job', label: 'Job', type: 'text' }, { key: 'variance', label: 'Variance', type: 'money' }],
    rows: [{ job: 'A', variance: 500 }, { job: 'B', variance: -200 }], totals: { variance: 300 }, groupCount: 2, shown: 2,
  });

  async function boot(opts = {}) {
    const calls = [];
    const pending = [];
    const state = { confirm: true, clip: null, hang: false, listFail: Boolean(opts.listFail) };
    const answer = opts.answer || (() => ({ answer: 'Here it is.', threadId: 77, digests: [QUERY] }));
    // A function, not a string: a replacement string reads $' and $& in the
    // widget as patterns. The tag is matched whatever its version.
    const html = pageHtml.replace(WIDGET_TAG, () => '<script>' + (opts.widget || widget) + '</script>');
    // A reload is a navigation jsdom does not perform; it reports one instead,
    // which is how a reload is counted here.
    const reloads = [];
    const vc = new VirtualConsole().forwardTo(console, { jsdomErrors: ['unhandled-exception'] });
    vc.on('jsdomError', e => { if (e && e.type === 'not-implemented' && /navigation/.test(e.message)) reloads.push(e.message); });
    const dom = new JSDOM(html, {
      url: 'https://example.test/mathis.html', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc,
      beforeParse(win) {
        win.localStorage.setItem('fct_token', 'test-token');
        win.localStorage.setItem('fct_user', JSON.stringify({ username: 'jsmith' }));
        if (opts.storedThread) win.sessionStorage.setItem('fct_mathis_thread_all', String(opts.storedThread));
        if (opts.beforeParse) opts.beforeParse(win);
        win.confirm = () => state.confirm;
        win.alert = () => {};
        win.HTMLElement.prototype.scrollIntoView = function () {};
        Object.defineProperty(win.navigator, 'clipboard', {
          configurable: true, value: { writeText: t => { state.clip = t; return Promise.resolve(); } },
        });
        win.fetch = (url, init = {}) => {
          const method = init.method || 'GET';
          let body = null;
          try { body = init.body ? JSON.parse(init.body) : null; } catch {}
          calls.push({ url, method, body, auth: init.headers && init.headers.Authorization });
          const reply = (status, json) => Promise.resolve({
            ok: status < 400, status,
            headers: { get: k => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
            json: () => Promise.resolve(json), body: null,
          });
          if (url === '/api/ai/mathis') {
            if (state.hang) return new Promise(r => pending.push(() => r(reply(200, answer(body)))));
            return reply(200, answer(body));
          }
          const m = /^\/api\/ai\/mathis-module(\?.*)?$/.exec(url);
          if (!m) return reply(404, { error: 'unexpected ' + url });
          const qs = new URLSearchParams((m[1] || '').slice(1));
          if (qs.get('catalog')) return opts.catalog === null ? reply(503, { error: 'down' }) : reply(200, opts.catalog || CATALOG);
          if (method === 'DELETE') return reply(200, { ok: true, id: Number(qs.get('id')) });
          if (qs.get('id')) {
            const id = Number(qs.get('id'));
            return reply(200, { thread: { id }, messages: (opts.messages && opts.messages[id]) || [], olderNotShown: false });
          }
          if (state.listFail) return reply(503, { error: 'down' });
          return reply(200, { threads: opts.threads || [] });
        };
      },
    });
    const win = dom.window;
    await new Promise(r => (win.document.readyState === 'complete' ? r() : win.addEventListener('load', r)));
    await settle();
    return { win, doc: win.document, calls, pending, state, reloads };
  }

  const THREADS = [
    { id: 41, title: HOSTILE, questions: 2, updatedAt: '2026-12-01T10:00:00Z' },
    { id: 42, title: 'Hours by job', questions: 1, updatedAt: '2026-12-02T10:00:00Z' },
  ];
  const MESSAGES = { 42: [
    { role: 'user', content: HOSTILE },
    { role: 'assistant', content: 'Forty hours on Franklin.' },
  ] };

  const p = await boot({ threads: THREADS, messages: MESSAGES });
  const { win, doc } = p;
  const M = win.Mathis;

  // ── the module in place of the floating panel
  const panel = doc.getElementById('mathis-panel');
  assert('the panel lives inside the page\'s module slot',
    !!panel && panel.parentNode === doc.getElementById('mathis-module') && panel.classList.contains('mathis-embed'));
  assert('  with no floating launcher', !doc.getElementById('mathis-launch'));
  await sleep(NUDGE_DELAY + 300);
  assert('  and no greeting bubble: the whole page is the introduction', !doc.getElementById('mathis-nudge'));
  assert('the page can drive it', M && ['ask', 'newThread', 'openThread', 'suggest', 'threadId', 'busy']
    .every(k => typeof M[k] === 'function'));

  // ── the empty conversation
  const hello = doc.querySelector('.mathis-hello');
  assert('an empty conversation asks what the user would like to know',
    !!hello && /What would you like to know\?/.test(hello.textContent));
  const sugs = [...doc.querySelectorAll('.mathis-sug')].map(b => b.textContent);
  assert('  offering three starting questions this login can actually ask',
    sugs.length === 3 && sugs[0] === 'Production rates by cost code over the last 30 days', JSON.stringify(sugs));
  const dts = [...doc.querySelectorAll('#accessBody dt')].map(x => x.textContent);
  assert('"What I can read" names this login\'s divisions', dts.join() === 'Turf Management,Paving', dts.join());

  // ── history: titles are text
  const items = [...doc.querySelectorAll('#threads li')];
  assert('earlier conversations are listed', items.length === 2);
  assert('  a title somebody typed is shown as text, never run as markup',
    items[0].querySelector('.t-open').textContent === HOSTILE && !doc.querySelector('#threads img') && !win.__pwned);

  // ── asking
  doc.querySelectorAll('.mathis-sug')[0].click();
  await settle();
  const ask = p.calls.filter(c => c.url === '/api/ai/mathis');
  assert('a starting question is asked exactly as if it were typed',
    ask.length === 1 && ask[0].body.message === sugs[0] && ask[0].method === 'POST', JSON.stringify(ask[0] && ask[0].body));
  assert('  as the whole company, with the login\'s own token',
    ask[0] && ask[0].body.division === 'all' && ask[0].auth === 'Bearer test-token');
  assert('  saying it can draw query tables, so the server offers the tool that makes them',
    ask[0] && Array.isArray(ask[0].body.renders) && ask[0].body.renders.includes('query'),
    JSON.stringify(ask[0] && ask[0].body.renders));
  assert('  and the empty-conversation panel gets out of the way', !doc.querySelector('.mathis-hello'));
  assert('the new conversation is remembered for this tab',
    win.sessionStorage.getItem('fct_mathis_thread_all') === '77' && M.threadId() === 77);
  const listReads = p.calls.filter(c => c.url === '/api/ai/mathis-module' && c.method === 'GET').length;
  assert('  and the history list is re-read so it appears there without a reload', listReads >= 2, String(listReads));

  // ── the table
  const msg = [...doc.querySelectorAll('.mathis-msg.it')].find(e => e.querySelector('.mathis-tbl'));
  assert('a query answer draws its table', !!msg);
  assert('  every cell and caption is text: nothing typed by a colleague becomes markup',
    msg && !msg.querySelector('img') && !win.__pwned && msg.textContent.includes(HOSTILE));
  const rows = msg ? [...msg.querySelectorAll('tbody tr')] : [];
  const hostileRow = rows.find(r => r.cells[0].textContent === HOSTILE);
  assert('  a blank figure is a dash marked unknown — never a zero',
    hostileRow && hostileRow.cells[2].textContent === '—' && hostileRow.cells[2].classList.contains('unk'));
  const foot = msg && msg.querySelector('tfoot');
  assert('  with a totals row from the server\'s own totals',
    foot && /60\.5/.test(foot.textContent) && /3,600/.test(foot.textContent), foot && foot.textContent);
  const warn = msg && msg.querySelector('.mathis-q-warn');
  assert('  saying which division was left out, and why',
    warn && warn.textContent.includes('Not included: Pinetree — labor cost needs level 3'), warn && warn.textContent);
  assert('  what could not be read — missing, not zero',
    warn && /Could not be read just now: Paving daily entries\. Their rows are missing, not zero\./.test(warn.textContent));
  assert('  and that a capped read makes its totals a floor', warn && /totals are a floor/.test(warn.textContent));
  assert('  and the dates it covers',
    msg && /Dates: 2026-11-01 to 2026-11-30/.test(msg.textContent));
  const bars = msg && msg.querySelector('.mathis-bars');
  assert('a grouped answer gets its chart, of a measure with every value present',
    !!bars && bars.getAttribute('aria-label') === 'Entries by Job' && !msg.querySelector('.mathis-bars-pick'),
    bars && bars.getAttribute('aria-label'));
  assert('  never of one with a blank, which a bar would show as zero',
    !/Hours|Labor cost/.test(bars ? bars.getAttribute('aria-label') : 'Hours'));

  // ── sorting
  const hoursTh = msg && [...msg.querySelectorAll('th')].find(th => th.textContent === 'Hours');
  hoursTh.click();
  const sorted = [...msg.querySelectorAll('tbody tr')].map(r => r.cells[1].textContent);
  const th2 = [...msg.querySelectorAll('th')].find(th => th.textContent === 'Hours');
  assert('a header sorts the rows, and says which way',
    th2.getAttribute('aria-sort') === 'ascending' && sorted[0] === '8', JSON.stringify(sorted));
  assert('  with a blank last, not counted as zero', sorted[sorted.length - 1] === '—', JSON.stringify(sorted));

  // ── copy as CSV
  const copy = [...msg.querySelectorAll('button')].find(b => b.textContent === 'copy as CSV');
  copy.click();
  await settle();
  const csv = p.state.clip || '';
  assert('the table copies as CSV', csv.split('\r\n')[0] === 'Job,Hours,Labor cost,Entries', csv.split('\r\n')[0]);
  assert('  a cell that would be a formula in Excel is handed over as text',
    csv.includes(`"'=HYPERLINK(""http://x"")"`), csv.split('\r\n')[1]);
  assert('  a blank stays blank, not 0', csv.includes(',12.5,,3'), csv.split('\r\n')[2]);

  // ── a measure that runs both ways is not drawn as bars
  M.ask('variance by job');
  p.calls.length = 0;
  await settle();
  const answers = [...doc.querySelectorAll('.mathis-msg.it')].filter(e => e.querySelector('.mathis-tbl'));
  assert('(a second answer arrives)', answers.length >= 2);

  // ── reopening an earlier conversation
  items[1].querySelector('.t-open').click();
  await settle();
  assert('opening an earlier conversation reads it from the endpoint',
    p.calls.some(c => c.url === '/api/ai/mathis-module?id=42'));
  const mine = [...doc.querySelectorAll('.mathis-msg.me')];
  assert('  and replays its words as text',
    mine.length === 1 && mine[0].textContent === HOSTILE && !doc.querySelector('#mathis-log img') && !win.__pwned);
  assert('  saying that its tables were not kept',
    /Tables from earlier answers aren.t kept/.test(doc.getElementById('mathis-log').textContent));
  assert('  and carries on that conversation from here',
    M.threadId() === 42 && win.sessionStorage.getItem('fct_mathis_thread_all') === '42');

  // ── a new one
  doc.getElementById('newThread').click();
  await settle();
  assert('New starts an empty conversation',
    M.threadId() === null && win.sessionStorage.getItem('fct_mathis_thread_all') === null
      && !!doc.querySelector('.mathis-hello') && !doc.querySelector('.mathis-msg.me'));

  // ── nothing swaps under an answer still arriving
  p.state.hang = true;
  assert('a question can be asked', M.ask('first') === true && M.busy() === true);
  assert('  but not a second while the first is arriving', M.ask('second') === false);
  assert('  nor a new conversation', M.newThread() === false);
  assert('  nor an earlier one opened', M.openThread(42, []) === false);
  p.state.hang = false;
  p.pending.splice(0).forEach(f => f());
  await settle();
  assert('  and once it has arrived, the page is free again', M.busy() === false);
  for (const bad of [0, -3, 'abc', NaN]) {
    assert(`openThread refuses an id of ${String(bad)}`, M.openThread(bad, []) === false);
  }

  // ── the history drawer
  doc.getElementById('openHistory').click();
  assert('History opens the drawer', doc.body.classList.contains('history')
    && doc.getElementById('openHistory').getAttribute('aria-expanded') === 'true');
  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape' }));
  assert('  and Escape closes it', !doc.body.classList.contains('history'));

  // ── deleting
  M.openThread(42, MESSAGES[42]);
  p.state.confirm = false;
  p.calls.length = 0;
  await settle();
  doc.querySelectorAll('#threads li')[1].querySelector('.t-del').click();
  await settle();
  assert('a delete waits for the user to confirm', !p.calls.some(c => c.method === 'DELETE'));
  p.state.confirm = true;
  doc.querySelectorAll('#threads li')[1].querySelector('.t-del').click();
  await settle();
  const del = p.calls.find(c => c.method === 'DELETE');
  assert('  and then deletes that conversation', del && del.url === '/api/ai/mathis-module?id=42', del && del.url);
  assert('  and, being the open one, the page starts afresh', M.threadId() === null && !!doc.querySelector('.mathis-hello'));

  // ── a chart only where it cannot mislead
  {
    const q = await boot({ answer: () => ({ answer: 'Variance by job.', threadId: 80, digests: [NEGATIVE] }) });
    q.win.Mathis.ask('variance by job');
    await settle();
    const m2 = [...q.doc.querySelectorAll('.mathis-msg.it')].find(e => e.querySelector('.mathis-tbl'));
    assert('a figure that runs both ways from zero gets a table and no bars',
      !!m2 && !m2.querySelector('.mathis-bars'));
  }

  // ── a reload
  {
    const back = await boot({ storedThread: 42, threads: THREADS, messages: MESSAGES });
    assert('a reload picks up the conversation this tab was in',
      back.calls.some(c => c.url === '/api/ai/mathis-module?id=42') && back.win.Mathis.threadId() === 42
        && back.doc.querySelector('.mathis-msg.me').textContent === HOSTILE);
    const stale = await boot({ storedThread: 99, threads: THREADS });
    assert('  and one deleted elsewhere is not reopened: the page starts afresh',
      !stale.calls.some(c => /id=99/.test(c.url)) && stale.win.Mathis.threadId() === null
        && stale.win.sessionStorage.getItem('fct_mathis_thread_all') === null);
  }

  // ── deleting the open conversation while its answer is still arriving
  {
    // REGRESSION (page-widget-endpoint-2). The panel cannot be cleared under
    // a stream, and the done frame names the conversation it started in. It
    // must not bring the deleted id back, and the page starts afresh once the
    // answer is in.
    const writes = [];
    const r = await boot({ storedThread: 42, threads: THREADS, messages: MESSAGES,
      answer: body => ({ answer: 'Because the paving crew moved.', threadId: body.threadId || 42, digests: [] }),
      beforeParse: w => {
        const set = w.Storage.prototype.setItem;
        w.Storage.prototype.setItem = function (k, v) { writes.push([k, String(v)]); return set.call(this, k, v); };
      } });
    const RM = r.win.Mathis;
    assert('(the remembered conversation is open)', RM.threadId() === 42);
    r.state.hang = true;
    RM.ask('why is it behind?');
    assert('(an answer is arriving)', RM.busy() === true);
    r.doc.getElementById('openHistory').click();
    await settle();
    const li = [...r.doc.querySelectorAll('#threads li')].find(x => x.querySelector('.t-open').textContent === 'Hours by job');
    li.querySelector('.t-del').click();
    await settle();
    assert('deleting the open conversation mid-answer lets go of its id at once',
      RM.threadId() === null && r.win.sessionStorage.getItem('fct_mathis_thread_all') === null && RM.busy() === true);
    writes.length = 0;
    r.state.hang = false;
    r.pending.splice(0).forEach(f => f());
    await settle();
    assert('  the answer\'s done frame does not bring it back — not even for a moment',
      RM.threadId() === null && r.win.sessionStorage.getItem('fct_mathis_thread_all') === null
        && !writes.some(([k, v]) => k === 'fct_mathis_thread_all' && v === '42'),
      `${RM.threadId()} ${r.win.sessionStorage.getItem('fct_mathis_thread_all')} ${JSON.stringify(writes)}`);
    assert('  and once the answer is in, the page starts a fresh conversation',
      RM.busy() === false && !!r.doc.querySelector('.mathis-hello') && !r.doc.querySelector('.mathis-msg.me'));
    r.calls.length = 0;
    RM.ask('and next week?');
    await settle();
    const next = r.calls.find(c => c.url === '/api/ai/mathis');
    assert('  so the next question is not sent to the deleted conversation',
      next && next.body.threadId == null, JSON.stringify(next && next.body));
    assert('  and a deleted conversation cannot be reopened by id', RM.openThread(42, []) === false);
  }

  // ── a conversation the server no longer has
  {
    // REGRESSION (page-widget-endpoint-2, the widget's half): deleted in
    // another tab. The server answers without its history and says so.
    const r = await boot({ storedThread: 42, threads: THREADS, messages: MESSAGES,
      answer: () => ({ answer: 'Here is the week.', threadId: 99, threadReset: true, digests: [] }) });
    r.win.Mathis.ask('and the next week?');
    await settle();
    const text = r.doc.getElementById('mathis-log').textContent;
    assert('an answer given without the earlier conversation says plainly that it is gone',
      /earlier conversation is no longer kept/.test(text), text.slice(-200));
    assert('  and the panel carries on in the new conversation, not the stale one',
      r.win.Mathis.threadId() === 99 && r.win.sessionStorage.getItem('fct_mathis_thread_all') === '99');
    const r2 = await boot({ storedThread: 42, threads: THREADS, messages: MESSAGES,
      answer: () => ({ answer: 'Here is the week.', threadId: null, threadReset: true, digests: [] }) });
    r2.win.Mathis.ask('and the next week?');
    await settle();
    assert('  and with no new one to carry on in, it lets go of the stale id',
      r2.win.Mathis.threadId() === null && r2.win.sessionStorage.getItem('fct_mathis_thread_all') === null);
    const r3 = await boot({ storedThread: 42, threads: THREADS, messages: MESSAGES,
      answer: () => ({ answer: 'Here is the week.', threadId: 42, digests: [] }) });
    r3.win.Mathis.ask('and the next week?');
    await settle();
    assert('  while an ordinary answer says nothing of the kind',
      !/no longer kept/.test(r3.doc.getElementById('mathis-log').textContent) && r3.win.Mathis.threadId() === 42);
  }

  // ── starting questions, level by level
  {
    // REGRESSION (page-widget-endpoint-5). Sales in the only jobs division
    // this login holds, full in the quarry: a jobs question that needs money
    // would only be refused, so it is not offered. A dataset with no bestTier
    // falls back to the best level anywhere.
    const mixed = await boot({ catalog: {
      fieldOnly: false,
      divisions: [
        { division: 'paving', name: 'Paving', level: 'sales', means: 'job names' },
        { division: 'quarry', name: 'Quarry', level: 'full', means: 'everything' },
      ],
      datasets: [
        { key: 'jobs', label: 'Jobs', about: 'jobs', bestTier: 'sales' },
        { key: 'purchase_orders', label: 'POs', about: 'pos' },
      ],
    } });
    const s = [...mixed.doc.querySelectorAll('.mathis-sug')].map(b => b.textContent);
    assert('a question needing money in jobs is not offered to a login at sales in jobs, whatever it holds elsewhere',
      !s.includes('Which jobs are projected to finish over budget?'), JSON.stringify(s));
    assert('  while a jobs question sales can ask is', s.includes('Active jobs with their start dates and PMs'), JSON.stringify(s));
    assert('  and a dataset the catalogue gives no level for falls back to the login\'s best',
      s.includes('Top vendors by value ordered this year'), JSON.stringify(s));
  }

  // ── an older widget on this page
  {
    // REGRESSION (page-widget-endpoint-4). A copy of mathis.js that builds no
    // module and no window.Mathis: reload once for the current one, never
    // twice in a row.
    const OLD = 'window.__mathisLoaded = true;';
    const first = await boot({ widget: OLD });
    assert('an older widget on this page is met with one reload',
      first.reloads.length === 1 && first.win.sessionStorage.getItem('fct_mathis_page_reloaded') === '1',
      JSON.stringify(first.reloads));
    const second = await boot({ widget: OLD, beforeParse: w => w.sessionStorage.setItem('fct_mathis_page_reloaded', '1') });
    assert('  and if the reload brings the same copy back, no second reload — it says what happened',
      second.reloads.length === 0 && /did not load properly/.test(second.doc.getElementById('mathis-module').textContent),
      JSON.stringify(second.reloads));
    const noStore = await boot({ widget: OLD, beforeParse: w => {
      Object.defineProperty(w, 'sessionStorage', { configurable: true, get() { throw new Error('storage is off'); } });
    } });
    assert('  and where the guard cannot be kept, it never reloads at all',
      noStore.reloads.length === 0 && /did not load properly/.test(noStore.doc.getElementById('mathis-module').textContent),
      JSON.stringify(noStore.reloads));
    // REGRESSION (review VB-4). Storage that reads but will not keep the
    // guard — a full quota, or a write that is silently dropped — passes
    // the read and fails only the write-and-read-back. Without that check
    // each load would reload again, for ever.
    const quota = await boot({ widget: OLD, beforeParse: w => {
      const set = w.Storage.prototype.setItem;
      w.Storage.prototype.setItem = function (k, v) {
        if (k === 'fct_mathis_page_reloaded') throw new Error('QuotaExceededError');
        return set.call(this, k, v);
      };
    } });
    assert('  nor where storage reads but refuses to keep the guard',
      quota.reloads.length === 0 && /did not load properly/.test(quota.doc.getElementById('mathis-module').textContent),
      JSON.stringify(quota.reloads));
    const dropped = await boot({ widget: OLD, beforeParse: w => {
      const set = w.Storage.prototype.setItem;
      w.Storage.prototype.setItem = function (k, v) { if (k !== 'fct_mathis_page_reloaded') return set.call(this, k, v); };
    } });
    assert('  nor where it drops the guard without a word',
      dropped.reloads.length === 0 && /did not load properly/.test(dropped.doc.getElementById('mathis-module').textContent),
      JSON.stringify(dropped.reloads));
    const good = await boot({ beforeParse: w => w.sessionStorage.setItem('fct_mathis_page_reloaded', '1') });
    assert('the current widget clears the guard, so a later stale copy gets its one reload too',
      good.reloads.length === 0 && good.win.sessionStorage.getItem('fct_mathis_page_reloaded') === null && !!good.win.Mathis);
  }

  // ── a per-unit price
  {
    // CONTRACT with the data engine: a 'price' column is a per-unit price or
    // rate kept to four decimals. Dollars to as many decimals as it has (two
    // at least), never rounded to the cent, never a bare number, never
    // summed. A type this copy does not know is text.
    const PRICE = {
      kind: 'query', dataset: 'po_deliveries', label: 'Unit prices',
      query: { group_by: ['vendor'] }, divisions: ['Paving'], excludedDivisions: [], unreadable: [], loadCapped: false,
      columns: [
        { key: 'vendor', label: 'Vendor', type: 'text' },
        { key: 'unit', label: 'Unit cost', type: 'price' },
        { key: 'qty', label: 'Quantity', type: 'number' },
        { key: 'odd', label: 'Odd', type: 'future_type' },
      ],
      rows: [
        { vendor: 'A', unit: 0.045, qty: 40000, odd: HOSTILE },
        { vendor: 'B', unit: 1.875, qty: 1000, odd: 5 },
        { vendor: 'C', unit: 2, qty: 10, odd: null },
        { vendor: 'D', unit: 0.1234, qty: 1, odd: 'x' },
        { vendor: 'E', unit: -0.5, qty: 2, odd: 'y' },
        { vendor: 'F', unit: '=1+2', qty: 3, odd: 'z' },
        { vendor: 'G', unit: null, qty: 4, odd: 'w' },
      ],
      matchedRows: 9, groupCount: 7, shown: 7, truncated: false,
      totals: { unit: 3.5434, qty: 41020 },
    };
    const PRICE_CHART = Object.assign({}, PRICE, {
      label: 'Prices charted',
      columns: [{ key: 'vendor', label: 'Vendor', type: 'text' }, { key: 'unit', label: 'Unit cost', type: 'price' }],
      rows: [{ vendor: 'A', unit: 0.045 }, { vendor: 'B', unit: 1.875 }], totals: {}, groupCount: 2, shown: 2,
    });
    const r = await boot({ answer: () => ({ answer: 'Prices.', threadId: 81, digests: [PRICE, PRICE_CHART] }) });
    r.win.Mathis.ask('unit prices by vendor');
    await settle();
    const tables = [...r.doc.querySelectorAll('.mathis-msg.it')].filter(e => e.querySelector('.mathis-tbl'));
    const t = tables[0];
    const cell = (vendor, i) => {
      const row = [...t.querySelectorAll('tbody tr')].find(x => x.cells[0].textContent === vendor);
      return row && row.cells[i];
    };
    const shown = ['A', 'B', 'C', 'D', 'E'].map(v => cell(v, 1) && cell(v, 1).textContent);
    assert('a price shows as dollars to as many decimals as it has, at least two',
      shown.join('|') === '$0.045|$1.875|$2.00|$0.1234|-$0.50', shown.join('|'));
    assert('  right-aligned like every figure',
      t && [...t.querySelectorAll('th')].find(th => th.textContent === 'Unit cost').getAttribute('style') === 'text-align:right');
    assert('  and a price that is not a number is unknown, never shown as typed',
      cell('F', 1).textContent === '—' && cell('G', 1).textContent === '—' && cell('G', 1).classList.contains('unk'));
    const foot = t && t.querySelector('tfoot tr');
    assert('prices get no total — a sum of unit prices is not a figure — while quantities still do',
      foot && foot.cells[1].textContent === '' && /41,020/.test(foot.cells[2].textContent), foot && foot.textContent);
    assert('a column of a type this copy does not know is shown as text, never as markup',
      cell('A', 3).textContent === HOSTILE && cell('B', 3).textContent === '5' && cell('C', 3).textContent === '—'
        && !t.querySelector('tbody img') && !r.win.__pwned);
    [...t.querySelectorAll('button')].find(b => b.textContent === 'copy as CSV').click();
    await settle();
    const lines = (r.state.clip || '').split('\r\n');
    assert('the CSV carries the bare price, to every decimal it has',
      lines[0] === 'Vendor,Unit cost,Quantity,Odd' && lines[1].startsWith('A,0.045,40000,')
        && lines[2] === 'B,1.875,1000,5' && lines[3] === 'C,2,10,' && lines[4].startsWith('D,0.1234,'),
      lines.slice(0, 5).join(' / '));
    assert('  a negative one as a number, not as text',
      lines[5] && lines[5].startsWith('E,-0.5,'), lines[5]);
    assert('  and text in a price column still goes through the formula guard',
      lines[6] && lines[6].startsWith("F,'=1+2,"), lines[6]);
    const bars = tables[1] && tables[1].querySelector('.mathis-bars');
    const vals = bars ? [...bars.querySelectorAll('.val')].map(v => v.textContent) : [];
    assert('a charted price is labelled as dollars to its decimals',
      vals.join('|') === '$0.045|$1.875', vals.join('|'));

    // REGRESSION (review VB-6). Only a number is a figure. ' ', true, [] and
    // '5' pass Number() or isFinite() as 0, 1, 0 and 5, and a blank must
    // never show as $0.00 — in a price, a money or a number column.
    const ODD = {
      kind: 'query', dataset: 'po_deliveries', label: 'Odd values',
      query: { group_by: ['vendor'] }, divisions: ['Paving'], excludedDivisions: [], unreadable: [], loadCapped: false,
      columns: [
        { key: 'vendor', label: 'Vendor', type: 'text' },
        { key: 'unit', label: 'Unit cost', type: 'price' },
        { key: 'cost', label: 'Cost', type: 'money' },
        { key: 'qty', label: 'Quantity', type: 'number' },
      ],
      rows: [
        { vendor: 'blank', unit: ' ', cost: ' ', qty: ' ' },
        { vendor: 'yes', unit: true, cost: true, qty: true },
        { vendor: 'list', unit: [], cost: [], qty: [] },
        { vendor: 'typed', unit: '5', cost: '5', qty: '5' },
        { vendor: 'real', unit: 0.5, cost: 1250, qty: 3 },
      ],
      matchedRows: 5, groupCount: 5, shown: 5, truncated: false,
      totals: { cost: ' ', qty: true },
    };
    const o = await boot({ answer: () => ({ answer: 'Odd.', threadId: 82, digests: [ODD] }) });
    o.win.Mathis.ask('odd values');
    await settle();
    const ot = [...o.doc.querySelectorAll('.mathis-msg.it')].map(e => e.querySelector('.mathis-tbl')).filter(Boolean)[0];
    const rowOf = v => ot && [...ot.querySelectorAll('tbody tr')].find(x => x.cells[0].textContent === v);
    const oddCells = ['blank', 'yes', 'list', 'typed'].map(v => rowOf(v) ? [1, 2, 3].map(i => rowOf(v).cells[i].textContent).join(',') : 'missing');
    assert('a value in a figure column that is not a number is unknown — never $0.00, $1.00 or a figure as typed',
      oddCells.every(x => x === '—,—,—'), oddCells.join(' / '));
    const real = rowOf('real') ? [1, 2, 3].map(i => rowOf('real').cells[i].textContent).join(',') : 'missing';
    assert('  while real numbers beside them still show as figures', real === '$0.50,$1,250,3', real);
    const ofoot = ot && ot.querySelector('tfoot tr');
    assert('  and a total that is not a number is unknown too',
      ofoot && ofoot.cells[2].textContent === '—' && ofoot.cells[3].textContent === '—', ofoot && ofoot.textContent);
  }

  // ── a history list that cannot be read
  {
    // REGRESSION (review VB-5). A failed read is never shown as empty: the
    // drawer said "Nothing yet" when the list could not be read at all.
    const shownIn = doc2 => {
      const empty = doc2.getElementById('threadsEmpty');
      const failed = doc2.getElementById('threadsFailed');
      return { empty: Boolean(empty && !empty.hidden), failed: failed && !failed.hidden ? failed.textContent : '' };
    };
    const down = await boot({ listFail: true });
    down.doc.getElementById('openHistory').click();
    await settle();
    const s1 = shownIn(down.doc);
    assert('a history list that could not be read says so',
      /Could not read your conversations just now/.test(s1.failed), JSON.stringify(s1));
    assert('  and never that there is nothing yet', !s1.empty, JSON.stringify(s1));

    const none = await boot({ threads: [] });
    none.doc.getElementById('openHistory').click();
    await settle();
    const s2 = shownIn(none.doc);
    assert('a list read that found nothing says nothing yet, with no failure', s2.empty && !s2.failed, JSON.stringify(s2));

    const some = await boot({ threads: THREADS });
    some.state.listFail = true;
    some.doc.getElementById('openHistory').click();
    await settle();
    const s3 = shownIn(some.doc);
    assert('a re-read that fails keeps the list already read, marked as possibly out of date',
      some.doc.querySelectorAll('#threads li').length === 2 && /may be out of date/.test(s3.failed) && !s3.empty,
      JSON.stringify(s3));
    some.state.listFail = false;
    some.doc.getElementById('closeHistory').click();
    some.doc.getElementById('openHistory').click();
    await settle();
    const s4 = shownIn(some.doc);
    assert('  and a read that works again clears the warning', !s4.failed && !s4.empty, JSON.stringify(s4));
  }

  // ── logins with less
  {
    const f = await boot({ catalog: { fieldOnly: true, divisions: [], datasets: [] } });
    assert('a field-only login is offered no starting questions',
      !f.doc.querySelector('.mathis-sug'));
    assert('  and told what it can ask about here',
      /your own entries/.test(f.doc.querySelector('.mathis-hello').textContent));
    const down = await boot({ catalog: null });
    assert('when the catalogue cannot be read the page still works, offering nothing it cannot back',
      !!down.doc.querySelector('.mathis-hello') && !down.doc.querySelector('.mathis-sug')
        && /Could not check just now/.test(down.doc.getElementById('accessBody').textContent));
  }

  // ── the floating panel elsewhere links here
  {
    const floating = async page => {
      const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
        url: 'https://example.test/' + page, runScripts: 'dangerously', pretendToBeVisual: true,
      });
      const w = dom.window;
      w.localStorage.setItem('fct_token', 'test-token');
      await new Promise(r => (w.document.readyState === 'complete' ? r() : w.addEventListener('load', r)));
      w.eval(widget);
      return w.document;
    };
    const paving = await floating('paving.html');
    const link = paving.querySelector('#mathis-panel .mathis-full');
    assert('a division page\'s panel links to the full page', link && link.getAttribute('href') === 'mathis.html');
    assert('  and keeps its launcher', !!paving.getElementById('mathis-launch'));
    const own = await floating('timesheet.html');
    assert('  but a page about the person\'s own entries does not', !own.querySelector('.mathis-full'));
  }

  // ── the floating panel's chart, and what its requests say
  {
    // REGRESSION (page-widget-endpoint-6). In the small panel the chart sits
    // in a <details>; picking another measure must not fold it shut.
    const TWO = {
      kind: 'query', dataset: 'daily_entries', label: 'Hours by job', query: { group_by: ['job'] },
      divisions: ['Paving'], excludedDivisions: [], unreadable: [], loadCapped: false,
      columns: [{ key: 'job', label: 'Job', type: 'text' }, { key: 'h', label: 'Hours', type: 'number' },
                { key: 'e', label: 'Entries', type: 'number' }],
      rows: [{ job: 'A', h: 4, e: 2 }, { job: 'B', h: 8, e: 3 }],
      matchedRows: 5, groupCount: 2, shown: 2, truncated: false, totals: { h: 12, e: 5 },
    };
    const sentBodies = [];
    const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
      url: 'https://example.test/paving.html', runScripts: 'dangerously', pretendToBeVisual: true,
      beforeParse(w) {
        w.localStorage.setItem('fct_token', 'test-token');
        w.HTMLElement.prototype.scrollIntoView = function () {};
        w.fetch = (url, init = {}) => {
          try { sentBodies.push({ url, body: JSON.parse(init.body) }); } catch { sentBodies.push({ url, body: null }); }
          return Promise.resolve({ ok: true, status: 200, headers: { get: () => 'application/json' }, body: null,
            json: () => Promise.resolve({ answer: 'Hours.', threadId: 5, digests: [TWO] }) });
        };
      },
    });
    const w = dom.window;
    await new Promise(r => (w.document.readyState === 'complete' ? r() : w.addEventListener('load', r)));
    w.eval(widget);
    const d = w.document;
    d.getElementById('mathis-launch').click();
    d.getElementById('mathis-input').value = 'hours by job';
    d.getElementById('mathis-send').click();
    await settle();
    const asked = sentBodies.find(s => s.url === '/api/ai/mathis');
    assert('a division page\'s panel says it can draw query tables too',
      asked && asked.body && asked.body.division === 'paving' && Array.isArray(asked.body.renders) && asked.body.renders.includes('query'),
      JSON.stringify(asked && asked.body));
    const det = () => d.querySelector('#mathis-log details.mathis-sec');
    assert('(the chart is folded away in the small panel)', det() && det().open === false);
    det().open = true;
    const sel = d.querySelector('.mathis-bars-pick');
    sel.focus();
    sel.value = 'e';
    sel.dispatchEvent(new w.Event('change'));
    assert('picking another measure keeps the chart open',
      det() && det().open === true && /Entries by Job/.test(d.querySelector('.mathis-bars').getAttribute('aria-label')),
      det() && String(det().open));
    assert('  and the picker keeps the focus', d.activeElement === d.querySelector('.mathis-bars-pick'));
    det().open = false;
    const sel2 = d.querySelector('.mathis-bars-pick');
    sel2.value = 'h';
    sel2.dispatchEvent(new w.Event('change'));
    assert('  while one left folded stays folded', det() && det().open === false);
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch(err => { console.error('\nharness error:', err); process.exit(1); });
