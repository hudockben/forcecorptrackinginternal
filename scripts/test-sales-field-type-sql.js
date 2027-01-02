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
 *   The card's other few-valued boxes          (SF-009, owner's call of
 *   by a sales save: contract type,            2026-12-29) the same: sent as
 *   prevailing wage, site, each exclude box    the job's value, as a guess or
 *                                              blank, one answer and one
 *                                              stored record (testGuesses).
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
 * Below level 2 (the owner's answer of 2026-12-25, Q38), in Turf and Paving:
 *
 *   PUT a stored job by level 1                both boxes kept as stored,
 *                                              whatever the copy sends (a
 *                                              change, a blank, neither); the
 *                                              rest of the save lands; a box
 *                                              sent other than as stored is
 *                                              named kept, with the level 1
 *                                              line for the boxes named (no
 *                                              "reload", nothing said of other
 *                                              changes made), and its stored
 *                                              value handed back (`picks`);
 *                                              never one sent as stored, nor a
 *                                              blank, null or missing one where
 *                                              the job has none; a copy read
 *                                              as sales keeps the sales rule.
 *   PUT over a stored record that is not one   neither box taken, the one sent
 *   (the old merge fault's list) by level 1    named.
 *   PUT a job with no record by level 1        made as sent (a page gives a
 *                                              job it loads its record).
 *   PATCH by level 1 naming either             refused (403, the level 1
 *                                              sentence, no "reload"), nothing
 *                                              stored; the pin's and a combined
 *                                              invoice's share answer as before.
 *   Kiewit Pinetree and Kiewit Mansio          the same keep below level 2 (a
 *                                              hand-made record with a box);
 *                                              level 2 stores it.
 *   PUT and PATCH by level 2, 3, admin and     stored, as before; Mathis's
 *   a platform admin                           job tools from level 2 alone,
 *                                              for either box.
 *
 * Fails on the code before 6f771136's follow-up: a level 1 save stored the
 * boxes as sent (or dropped them with a copy that left them out), named
 * neither, and a level 1 PATCH of either was stored. Fails on that
 * follow-up's first build: the answer handed back no stored values, its line
 * said "they" for one box and "Your other changes were saved." whatever else
 * the save held, and a level 1 save over a stored list took both as sent.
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
// The card's kept line, as the job pages show it, and which line a list of kept keys gets.
const { SALES_KEPT_CARD_DETAIL, salesKeptDetail } = require(path.join(ROOT, 'api/lib/job-money-keep.js'));
const { SALES_HIDDEN_JOB_KEYS } = require(path.join(ROOT, 'api/lib/money-redact.js'));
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
  K_L1: { roles: { kiewit: 'level1' } }, K_L2: { roles: { kiewit: 'level2' } },
  M_L1: { roles: { mansio: 'level1' } }, M_L2: { roles: { mansio: 'level2' } },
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
    // Every hidden key the copy carries is named (SF-009: by what was sent,
    // never by the stored value), with the line for what they are.
    const sentHidden = SALES_HIDDEN_JOB_KEYS.filter(k => own(l1copy, k));
    assert(`${d}: a level 1 copy saved unchanged by ${who}: 200, both named kept with every hidden key it carries and their line, both stored values stand`,
      r.statusCode === 200 && named('field-type') && named('scope-of-work') && JSON.stringify(r.body.kept) === JSON.stringify(sentHidden)
      && r.body.detail === salesKeptDetail(sentHidden) && bothAsStored(after), `${show(r)} ${JSON.stringify(after)}`);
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

// SF-009: the card's few-valued boxes, guessed one save at a time. Whatever
// a sales save sends of one (the job's own value, another, blank), its
// answer is the same and the record stored is the same, so a guess is never
// told right or wrong. Before, a right guess was named nothing and a wrong
// one named kept.
const GUESSES = [
  ['contract-type', 'Lump Sum', 'Unit Price'], ['contract_type', 'Lump Sum', 'Time and Material'],
  ['prevailing_wage', true, false], ['site', 'North Lot', 'South Lot'],
  ['exclude-from-executive', false, true], ['exclude_from_executive', false, true], ['exclude-from-scheduler', true, false],
];
const GUESS_JOB = () => Object.assign(JOB(), Object.fromEntries(GUESSES.map(([k, mine]) => [k, mine])));
async function testGuesses() {
  console.log('\n[SF-009: a sales save is answered the same whatever it sends for contract type, prevailing wage, site and the exclude boxes]');
  await setup();
  for (const { d, p, sales, edit } of DIVS) {
    const key = p + 'project_' + JOB_ID;
    const who = sales[0];
    await put(key, GUESS_JOB());
    // A copy read at level 2 (a tab opened then, its login moved down to
    // sales since, or a save made by hand), and the sales level's own copy.
    const full = (await call(H.data, 'GET', { key }, undefined, U[edit])).body.value;
    const mine = (await call(H.data, 'GET', { key }, undefined, U[who])).body.value;
    assert(`${d}: (setup) the level 2 copy carries every box; the sales copy none`, GUESSES.every(([k]) => own(full, k)) && !GUESSES.some(([k]) => own(mine, k)),
      JSON.stringify({ full, mine }));
    for (const [copyName, copy] of [['a level 2 copy', full], [`${who}'s own copy`, mine]]) {
      for (const [box, right, wrong] of GUESSES) {
        const answers = [], records = [];
        for (const sent of [right, wrong, '']) {
          await put(key, GUESS_JOB());
          const r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, copy, { [box]: sent, 'end-date': '2027-06-20' }), costFree: true }, U[who]);
          const after = await stored(key);
          answers.push(r.statusCode + ' ' + JSON.stringify(r.body));
          records.push(JSON.stringify(after));
          assert(`${d}: ${copyName} by ${who}, ${box} sent ${sent === right ? 'as the job\'s own value' : sent === '' ? 'blank' : 'as a guess'}: 200, the box as stored, the end date taken`,
            r.statusCode === 200 && JSON.stringify(after[box]) === JSON.stringify(right) && after['end-date'] === '2027-06-20', `${show(r)} ${JSON.stringify(after)}`);
        }
        assert(`${d}:   ${copyName}, ${box}: one answer for the job's own value, a guess and a blank (regression: a right guess was named nothing, a wrong one named kept)`,
          new Set(answers).size === 1, answers);
        assert(`${d}:   ${copyName}, ${box}: one stored record for all three`, new Set(records).size === 1, records);
      }
    }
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

// ── Below level 2 (owner's answer of 2026-12-25, Q38) ────────────────────
// The lines a level 1 save is told with, word for word (not read from the
// server's own constants, so a change to them is caught here).
const LINE_FT = "Your level in this division cannot change a job's Field Type, so it was kept as it was. Anything else you changed was saved.";
const LINE_SW = "Your level in this division cannot change a job's Scope of Work, so it was kept as it was. Anything else you changed was saved.";
const LINE_BOTH = "Your level in this division cannot change a job's Field Type or Scope of Work, so they were kept as they were. Anything else you changed was saved.";
const LINE_OF = { 'field-type': LINE_FT, 'scope-of-work': LINE_SW };
const MERGE_REFUSAL = "Your level in this division cannot change a job's Field Type or Scope of Work.";
async function testBelowLevel2() {
  console.log('\n[below level 2: a level 1 save keeps the stored Field Type and Scope of Work and lands the rest; a level 1 merge of either is refused]');
  await setup();
  const keptOf = r => (r.body && Array.isArray(r.body.kept) ? r.body.kept : []);
  const picksOf = r => (r.body && r.body.picks !== undefined ? JSON.stringify(r.body.picks) : 'none');
  // Nothing said of either box: not named, no line, no stored values handed back.
  const quietOf = r => !keptOf(r).length && !r.body.detail && r.body.picks === undefined;
  for (const { d, p, sales, edit, l1 } of DIVS) {
    const key = p + 'project_' + JOB_ID;
    // A change to both and to the end date, from the copy level 1 reads.
    await put(key, JOB());
    const read = (await call(H.data, 'GET', { key }, undefined, U[l1])).body.value;
    let r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, read, { 'field-type': 'Gopher Polo', 'scope-of-work': 'Comet Resurface', 'end-date': '2027-06-15' }), costFree: true }, U[l1]);
    let after = await stored(key);
    assert(`${d}: ${l1} changes both boxes and the end date: 200, the end date stored, both boxes as stored (before: stored as sent)`,
      r.statusCode === 200 && after['end-date'] === '2027-06-15' && bothAsStored(after), `${show(r)} ${JSON.stringify(after)}`);
    assert(`${d}:   both named kept, with the line for both, and their stored values handed back (before: neither named, nothing handed back)`,
      JSON.stringify(keptOf(r)) === JSON.stringify(['field-type', 'scope-of-work']) && r.body.detail === LINE_BOTH
      && picksOf(r) === JSON.stringify({ 'field-type': TYPE, 'scope-of-work': SOW }), show(r));
    // Each box alone: a change and a blank are kept and named; the stored value sent is not named.
    for (const [box, mine, guess] of BOXES) {
      for (const sent of [guess, '', null, mine]) {
        await put(key, JOB());
        r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, read, { [box]: sent, notes: 'level 1 note' }), costFree: true }, U[l1]);
        after = await stored(key);
        const named = keptOf(r).includes(box);
        assert(`${sent === mine ? '(guard) ' : ''}${d}: ${l1} sends ${box} ${sent === mine ? 'as stored' : sent ? `as "${sent}"` : sent === null ? 'as null' : 'blank'}: 200, the note taken, both as stored, ${sent === mine ? 'nothing named' : `${box} alone named, with its own line and its stored value`}`,
          r.statusCode === 200 && after.notes === 'level 1 note' && bothAsStored(after)
          && (sent === mine ? quietOf(r) : named && keptOf(r).length === 1 && r.body.detail === LINE_OF[box] && picksOf(r) === JSON.stringify({ [box]: mine })),
          `${show(r)} ${JSON.stringify(after)}`);
      }
    }
    // The copy sent back unchanged: nothing named.
    await put(key, JOB());
    r = await call(H.data, 'PUT', { key }, { value: read, costFree: true }, U[l1]);
    after = await stored(key);
    assert(`(guard) ${d}: ${l1} saves its copy unchanged: 200, both as stored, nothing named`, r.statusCode === 200 && bothAsStored(after) && quietOf(r),
      `${show(r)} ${JSON.stringify(after)}`);
    // A copy that leaves both out (a hand-made request): both stored values stand, nothing named.
    const bare = Object.assign({}, read); delete bare['field-type']; delete bare['scope-of-work'];
    await put(key, JOB());
    r = await call(H.data, 'PUT', { key }, { value: Object.assign(bare, { notes: 'bare' }), costFree: true }, U[l1]);
    after = await stored(key);
    assert(`${d}: ${l1} sends a copy without either box: 200, the note taken, both stored values stand, nothing named (before: both dropped)`,
      r.statusCode === 200 && after.notes === 'bare' && bothAsStored(after) && quietOf(r), `${show(r)} ${JSON.stringify(after)}`);
    // The same without costFree (a hand-made request, not a page's).
    await put(key, JOB());
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, read, { 'field-type': 'Gopher Polo', notes: 'no costFree' }) }, U[l1]);
    after = await stored(key);
    assert(`${d}: ${l1}'s save without costFree: the same (200, note taken, both as stored, field-type named)`,
      r.statusCode === 200 && after.notes === 'no costFree' && bothAsStored(after) && JSON.stringify(keptOf(r)) === '["field-type"]'
      && r.body.detail === LINE_FT, `${show(r)} ${JSON.stringify(after)}`);
    // A copy read at level 2 (a tab opened then, its login moved down to level 1 since).
    await put(key, JOB());
    const l2copy = (await call(H.data, 'GET', { key }, undefined, U[edit])).body.value;
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, l2copy, { 'scope-of-work': 'Comet Resurface' }), costFree: true }, U[l1]);
    after = await stored(key);
    assert(`${d}: a copy read at level 2 saved by ${l1} with a new scope of work: kept, named, its stored value handed back`, r.statusCode === 200 && bothAsStored(after)
      && JSON.stringify(keptOf(r)) === '["scope-of-work"]' && r.body.detail === LINE_SW && picksOf(r) === JSON.stringify({ 'scope-of-work': SOW }),
      `${show(r)} ${JSON.stringify(after)}`);
    // (guard) A copy read as sales, saved by level 1 (a login moved up from sales): the sales rule, neither named.
    await put(key, JOB());
    const salesCopy = (await call(H.data, 'GET', { key }, undefined, U[sales[0]])).body.value;
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, salesCopy, { 'field-type': 'Gopher Polo' }), costFree: true }, U[l1]);
    after = await stored(key);
    assert(`(guard) ${d}: a copy read by ${sales[0]} saved by ${l1}: both as stored, neither named`, r.statusCode === 200 && bothAsStored(after)
      && !keptOf(r).includes('field-type') && !keptOf(r).includes('scope-of-work') && r.body.picks === undefined, `${show(r)} ${JSON.stringify(after)}`);
    // A job with neither box: a level 1 save does not give it one.
    const none = JOB(); delete none['field-type']; delete none['scope-of-work'];
    await put(key, none);
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, none, { 'field-type': 'Gopher Polo', 'scope-of-work': 'Comet Resurface' }), costFree: true }, U[l1]);
    after = await stored(key);
    assert(`${d}: ${l1} sends both for a job with neither: not taken, both named, no stored value to hand back`, r.statusCode === 200 && !hasFT(after)
      && JSON.stringify(keptOf(r)) === JSON.stringify(['field-type', 'scope-of-work']) && r.body.detail === LINE_BOTH && picksOf(r) === '{}',
      `${show(r)} ${JSON.stringify(after)}`);
    // Blank, null and missing are one value: a save that sends a box as blank
    // or null where the job has none, or as null where it is blank, or blank
    // where it is null, changes nothing and is told nothing.
    for (const [had, sentAs, label] of [[undefined, '', 'blank where the job has neither'], [undefined, null, 'null where the job has neither'],
      ['', null, 'null where both are blank'], [null, '', 'blank where both are null']]) {
      const rec = JOB();
      for (const k of ['field-type', 'scope-of-work']) { if (had === undefined) delete rec[k]; else rec[k] = had; }
      await put(key, rec);
      r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, rec, { 'field-type': sentAs, 'scope-of-work': sentAs, notes: 'same boxes' }), costFree: true }, U[l1]);
      after = await stored(key);
      const asWas = ['field-type', 'scope-of-work'].every(k => (had === undefined ? !own(after, k) : own(after, k) && after[k] === had));
      assert(`${d}: ${l1} sends both ${label}: 200, the note taken, the boxes as they were, nothing named`, r.statusCode === 200 && after.notes === 'same boxes'
        && asWas && quietOf(r), `${show(r)} ${JSON.stringify(after)}`);
    }
    // A stored record that is not one (the old merge fault left a list where
    // a job's record was): the pages read it as no job, but a save on its
    // version is written over it. Below level 2 neither box is taken (the
    // record holds neither), and the one sent is named.
    await put(key, [JOB(), { x: 1 }]);
    const g = await call(H.data, 'GET', { key, versions: '1' }, undefined, U[l1]);
    r = await call(H.data, 'PUT', { key, versions: '1' }, { value: Object.assign(JOB(), { 'field-type': 'Gopher Polo', notes: 'over a list' }), costFree: true,
      baseVersion: g.body && g.body.version }, U[l1]);
    after = await stored(key);
    assert(`${d}: ${l1} saves on the version of a record stored as a list: 200, the note taken, neither box taken, both named (before: Gopher Polo stored, neither named)`,
      g.statusCode === 200 && g.body.value === null && r.statusCode === 200 && isObj(after) && after.notes === 'over a list' && !hasFT(after)
      && JSON.stringify(keptOf(r)) === JSON.stringify(['field-type', 'scope-of-work']) && r.body.detail === LINE_BOTH && picksOf(r) === '{}',
      `${show(g)} ${show(r)} ${JSON.stringify(after)}`);
    // (guard) No record: made as sent, as a level 1 page gives a job it loads its record.
    await q(`DELETE FROM app_data WHERE key = $1`, [CO + ':' + key]);
    r = await call(H.data, 'PUT', { key }, { value: JOB(), costFree: true }, U[l1]);
    after = await stored(key);
    assert(`(guard) ${d}: ${l1} makes the record of a job that has none: both kept as sent`, r.statusCode === 200 && bothAsStored(after) && quietOf(r),
      `${show(r)} ${JSON.stringify(after)}`);
    // A partial update naming either, then both: refused, nothing stored.
    for (const fields of [{ 'field-type': 'Gopher Polo' }, { 'scope-of-work': 'Comet Resurface' }, { 'field-type': 'Gopher Polo', 'scope-of-work': 'Comet Resurface', notes: 'merged' }]) {
      await put(key, JOB());
      const was = JSON.stringify(await stored(key));
      r = await call(H.data, 'PATCH', { key, versions: '1' }, { fields }, U[l1]);
      const said = (r.body && r.body.error) || '';
      assert(`${d}: ${l1} merges ${Object.keys(fields).join(' + ')} on the stored version: refused (403, the level 1 sentence, no reload asked for), nothing stored (before: 200, stored)`,
        r.statusCode === 403 && said === MERGE_REFUSAL && !/reload/i.test(said) && JSON.stringify(await stored(key)) === was, show(r));
    }
    // (guard) The pages' own merges at level 1 and 2 (the pin, a combined invoice's share) answer as before.
    for (const who of [l1, edit]) {
      await put(key, JOB());
      r = await call(H.data, 'PATCH', { key, versions: '1' }, { fields: { pinned: true } }, U[who]);
      assert(`(guard) ${d}: ${who} merges the pin: 200, stored`, r.statusCode === 200 && (await stored(key)).pinned === true, show(r));
      await put(key, JOB());
      const share = { invoices: [{ id: 'iv-1', date: '2026-10-01', amount: '1000', note: 'share' }], invoiced: '1000' };
      r = await call(H.data, 'PATCH', { key, versions: '1' }, { fields: share }, U[who]);
      after = await stored(key);
      assert(`(guard) ${d}: ${who} merges a combined invoice's share: 200, stored, both boxes as stored`, r.statusCode === 200
        && Array.isArray(after.invoices) && after.invoices.length === 1 && bothAsStored(after), show(r));
    }
  }
  // Kiewit Pinetree and Kiewit Mansio: their pages have no such boxes, but
  // the keep holds there too below level 2 (a record given one by hand).
  await q(`UPDATE companies SET allowed_divisions = $2 WHERE code = $1`, [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  for (const [d, p, l1, l2] of [['kiewit', 'fct_kiewit_', 'K_L1', 'K_L2'], ['mansio', 'fct_mansio_', 'M_L1', 'M_L2']]) {
    const key = p + 'project_' + JOB_ID;
    await put(key, JOB());
    const read = (await call(H.data, 'GET', { key }, undefined, U[l1])).body.value;
    let r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, read, { 'field-type': 'Gopher Polo', notes: `${d} level 1 note` }), costFree: true }, U[l1]);
    let after = await stored(key);
    assert(`${d}: ${l1} changes a record's field type and notes: 200, the note taken, both as stored, field-type named`, r.statusCode === 200
      && after.notes === `${d} level 1 note` && bothAsStored(after) && JSON.stringify(keptOf(r)) === '["field-type"]' && r.body.detail === LINE_FT,
      `${show(r)} ${JSON.stringify(after)}`);
    r = await call(H.data, 'PATCH', { key, versions: '1' }, { fields: { 'scope-of-work': 'Comet Resurface' } }, U[l1]);
    assert(`${d}: ${l1} merges the scope of work: refused (403), nothing stored`, r.statusCode === 403 && (r.body && r.body.error) === MERGE_REFUSAL
      && bothAsStored(await stored(key)), show(r));
    await put(key, JOB());
    const read2 = (await call(H.data, 'GET', { key }, undefined, U[l2])).body.value;
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, read2, { 'field-type': 'Gopher Polo' }), costFree: true }, U[l2]);
    after = await stored(key);
    assert(`(guard) ${d}: ${l2} changes it: stored, nothing named`, r.statusCode === 200 && after['field-type'] === 'Gopher Polo' && quietOf(r),
      `${show(r)} ${JSON.stringify(after)}`);
  }
  // (guard) Level 2 and up change both, by a whole save and by a merge.
  for (const [who, d, p] of [['T_L2', 'turf', 'fct_'], ['T_L3', 'turf', 'fct_'], ['T_ADMIN', 'turf', 'fct_'], ['PLAT', 'turf', 'fct_'],
    ['P_L2', 'paving', 'fct_paving_'], ['P_L3', 'paving', 'fct_paving_'], ['PLAT', 'paving', 'fct_paving_'], ['TS_PL2', 'paving', 'fct_paving_'], ['TL2_PS', 'turf', 'fct_']]) {
    const key = p + 'project_' + JOB_ID;
    await put(key, JOB());
    const read = (await call(H.data, 'GET', { key }, undefined, U[who])).body.value;
    let r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, read, { 'field-type': 'Gopher Polo', 'scope-of-work': 'Comet Resurface' }), costFree: true }, U[who]);
    let after = await stored(key);
    assert(`(guard) ${d}: ${who} changes both by a whole save: stored, nothing named`, r.statusCode === 200 && after['field-type'] === 'Gopher Polo'
      && after['scope-of-work'] === 'Comet Resurface' && quietOf(r), `${show(r)} ${JSON.stringify(after)}`);
    r = await call(H.data, 'PATCH', { key, versions: '1' }, { fields: { 'field-type': 'Mole Croquet', 'scope-of-work': 'Star Dust Infill' } }, U[who]);
    after = await stored(key);
    assert(`(guard) ${d}: ${who} merges both: stored`, r.statusCode === 200 && after['field-type'] === 'Mole Croquet' && after['scope-of-work'] === 'Star Dust Infill', show(r));
  }
  // (guard) Mathis offers the job's fields from level 2 alone, and the server holds a Mathis merge of either to it.
  const { fieldsPolicy } = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/jobs.js'));
  const { authzFrom } = require(path.join(ROOT, 'api/lib/mathis-context.js'));
  const MK = require(path.join(ROOT, 'api/lib/mathis-knobs.js'));
  const payloadOf = who => quiet(() => requireAuth({ headers: { authorization: 'Bearer ' + U[who].token }, query: {} }, fakeRes()));
  for (const [who, d, may] of [['T_L1', 'turf', false], ['P_L1', 'paving', false], ['T_SALES', 'turf', false], ['T_L2', 'turf', true], ['P_L2', 'paving', true], ['T_L3', 'turf', true]]) {
    const payload = await payloadOf(who);
    const pol = fieldsPolicy(authzFrom(payload), d);
    const key = (d === 'turf' ? 'fct_' : 'fct_paving_') + 'project_' + JOB_ID;
    const req = { [MK.MATHIS_CALL]: true };
    for (const [box, v] of [['field-type', 'Gopher Polo'], ['scope-of-work', 'Comet Resurface']]) {
      const refusal = MK.patchRefusal(req, key, { [box]: v }, payload);
      assert(`(guard) Mathis, ${who} in ${d}: ${may ? `offered the job's fields, a merge of ${box} let through` : `not offered the job's fields, a merge of ${box} refused`}`,
        Boolean(pol && pol.ok) === may && (refusal == null) === may, JSON.stringify({ pol, refusal }));
    }
  }
}

(async () => {
  for (const part of [testReads, testSaves, testGuesses, testMerges, testPages, testReportsAndMathis, testBelowLevel2]) {
    try { await part(); }
    catch (err) { failed++; console.error(`  ✗ ${part.name} threw:`, err && err.stack || err); }
  }
  await teardown().catch(() => {});
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
