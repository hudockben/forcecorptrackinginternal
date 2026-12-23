#!/usr/bin/env node
'use strict';
/**
 * A job's Field Type and Scope of Work (Project Details, `field-type` and
 * `scope-of-work`) are not sent to the sales level, against a real Postgres:
 * the real api/data/[key].js, real sign-in tokens and the real requireAuth
 * reading each users row.
 *
 * The sales level sees a job's identity alone (its name, number, client,
 * place, dates and status: money-redact.js SALES_HIDDEN_JOB_KEYS); the two
 * boxes are the card's, picked from Manage Lists' Field Types and Scope of
 * Work, and Mathis gives them from level 1 up. So, in Turf and in Paving,
 * each by the caller's own level there:
 *
 *   GET a job's record, through _batch, and    the sales level: neither key;
 *   on the division's old single list          level 1, 2, 3, admin and a
 *                                              platform admin: as stored.
 *   PUT a job's record, by the sales level     the stored values kept,
 *                                              whether the copy leaves them
 *                                              out (as it now reads it),
 *                                              blanks them or sends others;
 *                                              another change of its lands.
 *                                              Named kept by what was sent
 *                                              alone, never by the stored
 *                                              value: a copy read as sales
 *                                              never names them, any other
 *                                              copy that sends them always
 *                                              does, so the answer never tells
 *                                              a guess from the job's value.
 *                                              (The known cost: a level 1
 *                                              copy saved unchanged by a login
 *                                              moved to sales is told the card
 *                                              was kept; nothing is lost.)
 *   PUT by level 2                             sets them, as before.
 *   PATCH by the sales level                   refused (403, "card"), nothing
 *                                              stored; level 2 merges them.
 *   The pages' own list (_JOB_SALES_HIDDEN)    names both, on all four pages,
 *                                              so a sales copy's missing box is
 *                                              never read as cleared.
 *   Custom Reporting, its AI builder and       (guards) refuse the sales level
 *   send-report                                (they read both boxes).
 *   Mathis's jobs dataset                      (guard) neither column to the
 *                                              sales level; level 1 both.
 *
 * Fails on the code before (e62aa17b): every sales read carried both boxes,
 * a sales save stored whatever it sent for them, a sales PATCH of either was
 * stored, and the kept answer never named them. The guards pass before and
 * after by design.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-sales-field-type-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own.
 */

const fs     = require('fs');
const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'sales-field-type-test-secret';
delete process.env.ANTHROPIC_API_KEY;

const CO = 'SALESFT';
const pool = new Pool({ connectionString: URL, max: 10 });

// The driver the handlers get: each statement as the neon driver sends it.
// The model's SDK is never reached: a call to it fails the suite.
const origLoad = Module._load;
const ROOT = path.resolve(__dirname, '..');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const DELIVERY = path.resolve(ROOT, 'api/lib/report-delivery.js');
let delivered = 0;
const neonShim = { neon: () => async (strings, ...values) => {
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return (await pool.query(text, values)).rows;
} };
const sqlTag = neonShim.neon();
let modelCalled = 0;
function NoModel() { this.messages = { create: async () => { modelCalled++; throw new Error('the model is never called here'); } }; }
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return neonShim;
  if (request === '@anthropic-ai/sdk') return Object.assign(NoModel, { default: NoModel, Anthropic: NoModel });
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  // send-report's delivery: never reached here (counted if it were).
  if (resolved === DELIVERY) return { deliverReport: async () => { delivered++; throw new Error('never delivered here'); }, pdfFilenameFor: () => 'x.pdf', finalSubjectFor: () => 'x' };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
let PAGE_REV = '1';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }
const H = {
  data: require(path.join(ROOT, 'api/data/[key].js')),
  reports: require(path.join(ROOT, 'api/custom-reports.js')),
  builder: require(path.join(ROOT, 'api/ai/report-builder.js')),
  send: require(path.join(ROOT, 'api/email/send-report.js')),
};
// The card's kept line, as the job pages show it.
const { SALES_KEPT_CARD_DETAIL } = require(path.join(ROOT, 'api/lib/job-money-keep.js'));
const { requireAuth } = require(path.join(ROOT, 'api/lib/auth.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const quiet = async fn => {
  const w = console.warn, e = console.error, l = console.log;
  console.warn = () => {}; console.error = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; console.log = l; }
};
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
// A save of a stored job record names the version the page read it at.
const JV = require(path.join(ROOT, 'api/lib/job-version.js'));
async function withBase(method, query, body) {
  if ((method !== 'PUT' && method !== 'PATCH') || !body || typeof body !== 'object' || 'baseVersion' in body) return body;
  const key = (query || {}).key;
  if (!key || !JV.isVersionedKey(key)) return body;
  const r = await q(`SELECT ${JV.VERSION_SQL} AS v FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.length ? Object.assign({}, body, { baseVersion: r[0].v }) : body;
}
async function call(handler, method, query, body, user, rev = PAGE_REV) {
  if (handler === H.data) body = await withBase(method, query, body);
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': rev, authorization: 'Bearer ' + user.token };
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) { res.statusCode = 599; res.body = { threw: err.message }; }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  T_SALES: { roles: { turf: 'sales' } },
  P_SALES: { roles: { paving: 'sales' } },
  TS_PL2: { roles: { turf: 'sales', paving: 'level2' } },
  TL2_PS: { roles: { turf: 'level2', paving: 'sales' } },
  T_L1: { roles: { turf: 'level1' } }, T_L2: { roles: { turf: 'level2' } }, T_L3: { roles: { turf: 'level3' } }, T_ADMIN: { roles: { turf: 'admin' } },
  P_L1: { roles: { paving: 'level1' } }, P_L2: { roles: { paving: 'level2' } }, P_L3: { roles: { paving: 'level3' } },
  PLAT: { roles: null },
};
const U = {};
async function teardown() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sales Field Type Test', $2)`, [CO, ['turf', 'paving']]);
  for (const [name, spec] of Object.entries(PEOPLE)) {
    const plat = spec.roles === null;
    const username = ('salesft_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, plat ? 'admin' : 'level1', plat, spec.roles ? JSON.stringify(spec.roles) : null]);
    U[name] = { id: row.id, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}

const put = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const stored = async key => {
  const r = await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.length ? r[0].value : undefined;
};

const JOB_ID = 'ftjob';
const TYPE = 'Quidditch Pitch';
const SOW = 'Moon Rock Conversion';
const JOB = () => ({
  id: JOB_ID, 'project-name': 'Moonbeam Meadow Fields', 'job-number': '26-901', status: 'In Progress',
  client: 'Moonbeam Schools', 'city-state': 'Moonbeam, ZZ', 'start-date': '2026-09-01', 'end-date': '2027-05-30',
  'field-type': TYPE, 'scope-of-work': SOW, sqft: '41000', 'contract-amount': '90000',
});
const BOXES = [['field-type', TYPE, 'Gopher Polo'], ['scope-of-work', SOW, 'Comet Resurface']];
const DIVS = [
  { d: 'turf', p: 'fct_', sales: ['T_SALES', 'TS_PL2'], basic: ['T_L1', 'T_L2', 'TL2_PS'], top: ['T_L3', 'T_ADMIN', 'PLAT'], edit: 'T_L2', l1: 'T_L1' },
  { d: 'paving', p: 'fct_paving_', sales: ['P_SALES', 'TL2_PS'], basic: ['P_L1', 'P_L2', 'TS_PL2'], top: ['P_L3', 'PLAT'], edit: 'P_L2', l1: 'P_L1' },
];
const own = (v, k) => isObj(v) && Object.prototype.hasOwnProperty.call(v, k);
// Either box in a record (hasFT), or either stored value anywhere in an answer (typeIn).
const hasFT = v => own(v, 'field-type') || own(v, 'scope-of-work');
const typeIn = v => { const j = JSON.stringify(v === undefined ? null : v); return j.includes(TYPE) || j.includes(SOW); };
const bothAsStored = v => isObj(v) && v['field-type'] === TYPE && v['scope-of-work'] === SOW;

async function testReads() {
  console.log('\n[a job\'s record read in Turf and Paving: the sales level is not sent its Field Type or Scope of Work; level 1 and up are]');
  await setup();
  for (const { d, p, sales, basic, top } of DIVS) {
    const key = p + 'project_' + JOB_ID;
    const list = p + 'projects';
    await put(key, JOB());
    await put(list, [JOB()]);
    for (const who of sales) {
      const r = await call(H.data, 'GET', { key }, undefined, U[who]);
      const v = r.body && r.body.value;
      assert(`${d}: ${who} reads the record: neither field-type nor scope-of-work, neither value anywhere, its name and number as stored`,
        r.statusCode === 200 && isObj(v) && !hasFT(v) && !typeIn(r.body) && v['project-name'] === JOB()['project-name'] && v['job-number'] === '26-901', show(r));
      const b = await call(H.data, 'GET', { key: '_batch', keys: `${key},${list}` }, undefined, U[who]);
      const vs = (b.body && b.body.values) || {};
      assert(`${d}: ${who} through _batch: neither the record nor the old list's job carries it`,
        b.statusCode === 200 && isObj(vs[key]) && !hasFT(vs[key]) && Array.isArray(vs[list]) && !hasFT(vs[list][0]) && !typeIn(b.body), show(b));
      const o = await call(H.data, 'GET', { key: list }, undefined, U[who]);
      assert(`${d}: ${who} reads the old list: its job without either`, o.statusCode === 200 && Array.isArray(o.body.value) && !hasFT(o.body.value[0]), show(o));
    }
    for (const who of basic.concat(top)) {
      const r = await call(H.data, 'GET', { key }, undefined, U[who]);
      const b = await call(H.data, 'GET', { key: '_batch', keys: `${key},${list}` }, undefined, U[who]);
      const vs = (b.body && b.body.values) || {};
      assert(`${d}: ${who} reads both as stored (the record, _batch and the old list)`, r.statusCode === 200 && bothAsStored(r.body.value)
        && bothAsStored(vs[key]) && Array.isArray(vs[list]) && bothAsStored(vs[list][0]), show(r));
    }
  }
  // One batch, two divisions, a level in each.
  const b = await call(H.data, 'GET', { key: '_batch', keys: `fct_project_${JOB_ID},fct_paving_project_${JOB_ID}` }, undefined, U.TS_PL2);
  const vs = (b.body && b.body.values) || {};
  assert('sales in Turf and level 2 in Paving, one batch: Turf\'s without them, Paving\'s with them',
    isObj(vs['fct_project_' + JOB_ID]) && !hasFT(vs['fct_project_' + JOB_ID]) && bothAsStored(vs['fct_paving_project_' + JOB_ID]), show(b));
}

async function testSaves() {
  console.log('\n[a sales save keeps the stored Field Type and Scope of Work; level 2 sets them]');
  await setup();
  for (const { d, p, sales, edit, l1 } of DIVS) {
    const key = p + 'project_' + JOB_ID;
    const who = sales[0];
    await put(key, JOB());
    const read = (await call(H.data, 'GET', { key }, undefined, U[who])).body.value;
    let r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, read, { 'end-date': '2027-06-15' }), costFree: true }, U[who]);
    let after = await stored(key);
    const named = k => (r.body.kept || []).includes(k);
    assert(`${d}: ${who} saves its copy (neither box in it) with a new end date: 200, the end date taken, both boxes as stored, neither named kept`,
      r.statusCode === 200 && after['end-date'] === '2027-06-15' && bothAsStored(after) && !named('field-type') && !named('scope-of-work'),
      `${show(r)} ${JSON.stringify(after)}`);
    // Its own copy (read as sales) with a box put in: kept as stored, and
    // never named, whether it is the job's own value or not.
    for (const [box, mine, guess] of BOXES) {
      for (const sent of ['', guess, mine]) {
        await put(key, JOB());
        r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, read, { [box]: sent }), costFree: true }, U[who]);
        after = await stored(key);
        assert(`${d}: ${who}'s own copy sends ${box} ${sent ? `as "${sent}"` : 'blank'}: 200, stored as it was, not named kept (the same answer whatever it sent)`,
          r.statusCode === 200 && bothAsStored(after) && !named(box), `${show(r)} ${JSON.stringify(after)}`);
      }
    }
    // A copy read at level 2 (a tab opened then, its login moved down to
    // sales since): named kept whenever it sends one, its stored value too,
    // so the answer never tells a guess from the job's value.
    const full = (await call(H.data, 'GET', { key }, undefined, U[edit])).body.value;
    for (const [box, mine, guess] of BOXES) {
      const answers = [];
      for (const sent of [mine, '', guess]) {
        await put(key, JOB());
        r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, full, { [box]: sent }), costFree: true }, U[who]);
        after = await stored(key);
        answers.push(JSON.stringify(r.body.kept || []));
        assert(`${d}: ${who} sends a full copy with ${box} ${sent === mine ? 'as stored' : sent ? `as "${sent}"` : 'blank'}: 200, stored as it was, named kept`,
          r.statusCode === 200 && bothAsStored(after) && named(box), `${show(r)} ${JSON.stringify(after)}`);
      }
      assert(`${d}:   ${box}: the job's own value and a guess get one answer`, new Set(answers).size === 1, answers);
    }
    // The known cost, kept: a tab opened at level 1 whose login was moved to
    // sales since, saved with nothing changed, is told the card was kept (the
    // card's line). True: nothing of the card is stored from it, nothing lost.
    await put(key, JOB());
    const l1copy = (await call(H.data, 'GET', { key }, undefined, U[l1])).body.value;
    r = await call(H.data, 'PUT', { key }, { value: l1copy, costFree: true }, U[who]);
    after = await stored(key);
    assert(`${d}: a level 1 copy saved unchanged by ${who}: 200, both named kept with the card's line, both stored values stand`,
      r.statusCode === 200 && named('field-type') && named('scope-of-work') && SALES_KEPT_CARD_DETAIL && r.body.detail === SALES_KEPT_CARD_DETAIL
      && bothAsStored(after), `${show(r)} ${JSON.stringify(after)}`);
    // A job with neither: a sales save does not give it one.
    const none = JOB(); delete none['field-type']; delete none['scope-of-work'];
    await put(key, none);
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, read, { 'field-type': 'Gopher Polo', 'scope-of-work': 'Comet Resurface' }), costFree: true }, U[who]);
    after = await stored(key);
    assert(`${d}: ${who} sends both for a job with neither: not taken`, r.statusCode === 200 && !hasFT(after), `${show(r)} ${JSON.stringify(after)}`);
    // Level 2 sets them, as before.
    await put(key, JOB());
    const l2 = (await call(H.data, 'GET', { key }, undefined, U[edit])).body.value;
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, l2, { 'field-type': 'Gopher Polo', 'scope-of-work': 'Comet Resurface' }), costFree: true }, U[edit]);
    after = await stored(key);
    assert(`${d}: ${edit} changes both: stored`, r.statusCode === 200 && after['field-type'] === 'Gopher Polo' && after['scope-of-work'] === 'Comet Resurface',
      `${show(r)} ${JSON.stringify(after)}`);
  }
}

async function testMerges() {
  console.log('\n[a partial save of the Field Type or the Scope of Work: refused to the sales level]');
  await setup();
  for (const { d, p, sales, edit } of DIVS) {
    const key = p + 'project_' + JOB_ID;
    for (const [box, , guess] of BOXES) {
      await put(key, JOB());
      const was = JSON.stringify(await stored(key));
      // With the version the record is at (a job record's PATCH needs one: without it, 400 before any level check).
      let r = await call(H.data, 'PATCH', { key, versions: '1' }, { fields: { [box]: guess } }, U[sales[0]]);
      assert(`${d}: ${sales[0]} merges ${box} on the stored version: refused (403, the job's card), nothing stored`, r.statusCode === 403
        && (r.body && r.body.error) === "Your level in this division cannot change a job's card." && JSON.stringify(await stored(key)) === was, show(r));
      r = await call(H.data, 'PATCH', { key, versions: '1' }, { fields: { [box]: guess } }, U[edit]);
      assert(`${d}: ${edit} merges ${box}: 200, stored`, r.statusCode === 200 && (await stored(key))[box] === guess, show(r));
    }
  }
}

function testPages() {
  console.log('\n[the pages\' own list of what a sales copy is read without names both boxes]');
  const { SALES_HIDDEN_JOB_KEYS, SALES_CARD_JOB_KEYS } = require(path.join(ROOT, 'api/lib/money-redact.js'));
  for (const box of ['field-type', 'scope-of-work']) {
    assert(`money-redact.js: ${box} is one of the card's keys the sales level is not sent`, SALES_CARD_JOB_KEYS.includes(box)
      && SALES_HIDDEN_JOB_KEYS.includes(box));
  }
  for (const f of ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const m = /const _JOB_SALES_HIDDEN = (\[[\s\S]*?\]);/.exec(src);
    let list = null;
    try { list = m ? Function('return ' + m[1].replace(/\/\/[^\n]*/g, ''))() : null; } catch { list = null; }
    assert(`${f}: _JOB_SALES_HIDDEN names 'field-type' and 'scope-of-work'`, Array.isArray(list) && list.includes('field-type') && list.includes('scope-of-work'),
      m && m[1].slice(-120));
  }
}

async function testReportsAndMathis() {
  console.log('\n[guards: Custom Reporting, its AI builder and send-report refuse the sales level; Mathis gives both boxes from level 1 up]');
  await setup();
  // A Job Information report naming both columns, as the engine reads them.
  const definition = { version: 5, sections: [{ type: 'table', source: 'job_info', columns: ['project_name', 'field_type', 'scope_of_work'] }] };
  for (const { d, p, sales } of DIVS) {
    await put(p + 'project_' + JOB_ID, JOB());
    await put(p + 'projects_index', { ids: [JOB_ID], _ts: Date.now() });
    const who = sales[0];
    const r = await call(H.reports, 'GET', { division: d }, undefined, U[who]);
    assert(`(guard) ${d}: ${who} opens Custom Reporting: refused (403)`, r.statusCode === 403 && !typeIn(r.body), show(r));
    const pr = await call(H.reports, 'POST', { division: d }, { division: d, name: 'Boxes', definition }, U[who]);
    assert(`(guard) ${d}: ${who} saves a Job Information report naming both columns: refused (403)`, pr.statusCode === 403 && !typeIn(pr.body), show(pr));
    const b = await call(H.builder, 'POST', { division: d }, { division: d, prompt: 'jobs by field type and scope of work' }, U[who]);
    assert(`(guard) ${d}: ${who} asks its AI builder: refused (403), the model never called`, b.statusCode === 403 && modelCalled === 0 && !typeIn(b.body), show(b));
    const sr = await call(H.send, 'POST', {}, { report_type: `${d}_custom_report`, recipients: ['someone@example.invalid'], subject: 'Boxes',
      html: `<table><tr><td>Field Type</td><td>Scope of Work</td></tr></table>`, custom_report: { report_name: 'Boxes', definition } }, U[who]);
    assert(`(guard) ${d}: ${who} sends a custom report: refused (403), nothing delivered`, sr.statusCode === 403 && delivered === 0, show(sr));
  }
  const data = require(path.join(ROOT, 'api/lib/mathis-data'));
  const { authzFrom } = require(path.join(ROOT, 'api/lib/mathis-context.js'));
  const authzOf = async who => {
    const payload = await quiet(() => requireAuth({ headers: { authorization: 'Bearer ' + U[who].token }, query: {} }, fakeRes()));
    return authzFrom(payload);
  };
  const ask = async (who, d, columns) => {
    const authz = await authzOf(who);
    const c = { sql: sqlTag, companyCode: authz.companyCode, authz, division: null };
    const spec = Object.assign({ dataset: 'jobs', filters: [{ field: 'division', op: 'eq', value: d }] }, columns ? { columns } : {});
    try { return { out: await quiet(() => data.runQuery(c, spec)) }; }
    catch (err) { return { threw: err && err.message }; }
  };
  for (const [who, d] of [['T_SALES', 'turf'], ['P_SALES', 'paving']]) {
    const r = await ask(who, d);
    assert(`(guard) ${who} asks Mathis for ${d}'s jobs: answered, the job named, neither box's value anywhere`, !r.threw && JSON.stringify(r.out).includes('Moonbeam Meadow Fields')
      && !typeIn(r.out), JSON.stringify(r).slice(0, 500));
    for (const col of ['field_type', 'scope_of_work']) {
      const n = await ask(who, d, ['job', col]);
      assert(`(guard) ${who} asks for the ${col} column: not a field at that level, the value nowhere`, !n.threw && n.out && n.out.error && !typeIn(n.out), JSON.stringify(n).slice(0, 500));
    }
  }
  for (const [who, d] of [['T_L1', 'turf'], ['P_L1', 'paving']]) {
    const r = await ask(who, d, ['job', 'field_type', 'scope_of_work']);
    const j = JSON.stringify(r.out || null);
    assert(`(guard) ${who} asks for ${d}'s jobs: both boxes in the answer`, !r.threw && j.includes(TYPE) && j.includes(SOW), JSON.stringify(r).slice(0, 500));
  }
}

(async () => {
  for (const part of [testReads, testSaves, testMerges, testPages, testReportsAndMathis]) {
    try { await part(); }
    catch (err) { failed++; console.error(`  ✗ ${part.name} threw:`, err && err.stack || err); }
  }
  await teardown().catch(() => {});
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
