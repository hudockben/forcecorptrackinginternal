#!/usr/bin/env node
'use strict';
/**
 * What a login is sent that its pages never show it, against the real
 * handlers and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-hidden-records-sql.js
 *
 *   The CRM and Lucius   each division's CRM records (fct_crm_*,
 *                        fct_paving_crm_*, fct_kiewit_crm_*,
 *                        fct_mansio_crm_*) and Turf's Lucius records
 *                        (fct_lucius_*) are read by sales, level 3 and admin
 *                        in the key's division, whose page shows the CRM tab.
 *                        Level 1 and 2 are refused a read (403, 'Refused'),
 *                        and a batch read leaves the key out and names it
 *                        under `refused`; so is a login with no access. A
 *                        whole save (PUT, PATCH, a forced empty PUT) from
 *                        them is refused the same way, nothing stored; sales
 *                        and level 3 still save them. The CRM's AI tools
 *                        (api/ai/crm-*.js) refuse level 1 and 2 before
 *                        anything else.
 *   A job, to sales      the job card beyond the job's identity (its people,
 *                        terms, crew and details) is not sent to the sales
 *                        level, single or batch, Turf and Paving; level 1 and
 *                        2 still get it. A sales save, of its own copy or of
 *                        a full copy an older tab holds, keeps every one of
 *                        them as stored; a change to one is named `kept`,
 *                        with the card's line; a partial update of one is
 *                        refused (403).
 *   /api/projects        no job to a login without Turf access; to the sales
 *                        level the identity and bid lines alone; level 1 and
 *                        up the card.
 *   Daily rows, to sales the employee, job class, hours, machine and crew
 *                        size are not sent (a payroll haul keeps its driver,
 *                        truck and hours, as the Trucking tab lists them);
 *                        level 1 and 2 still get them. A row saved without
 *                        them, by anyone, keeps them as stored, a payroll
 *                        row (linked to a timesheet) too. The rows
 *                        an old job record still carries go the same way
 *                        to sales, and moved out as read (POST, or a PUT of
 *                        a row not stored yet) keep them from the record.
 *   The pages            each job page's list of what a sales copy is
 *                        read without is the server's.
 *
 * Only this test's company (HIDDENREC) is written, and it is taken off.
 */
const path = require('path');
const fs = require('fs');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'hidden-records-test-secret';
process.env.DATABASE_URL = URL;
// The CRM's AI tools are answered before any call out: never a key here.
delete process.env.ANTHROPIC_API_KEY;

const CO = 'HIDDENREC';
const pool = new Pool({ connectionString: URL, max: 10 });
const origLoad = Module._load;
const ROOT = path.resolve(__dirname, '..');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const neonShim = { neon: () => async (strings, ...values) => {
  if (typeof strings === 'string') return (await pool.query(strings, values[0] || [])).rows;
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return (await pool.query(text, values)).rows;
} };
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return neonShim;
  if (request === '@anthropic-ai/sdk') return function NoApi() { throw new Error('the Anthropic API is never called here'); };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
let PAGE_REV = '8';
try { PAGE_REV = String(Math.max(8, Number(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV) || 0)); } catch { /* none */ }
const H = {
  data: require(path.join(ROOT, 'api/data/[key].js')),
  projects: require(path.join(ROOT, 'api/projects.js')),
  rows: require(path.join(ROOT, 'api/daily-rows.js')),
};
const AI = {};
for (const n of ['crm-search', 'crm-find-contacts', 'crm-news']) {
  try { AI[n] = require(path.join(ROOT, 'api/ai', n + '.js')); } catch (err) { AI[n] = null; }
}

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const quiet = async fn => {
  const w = console.warn, e = console.error, l = console.log;
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; console.log = l; }
};
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const J = v => JSON.stringify(v, (k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x));
const has = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k);

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, getHeader(k) { return this.headers[String(k).toLowerCase()]; },
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
const JV = require(path.join(ROOT, 'api/lib/job-version.js'));
async function withBase(handler, method, query, body) {
  if ((method !== 'PUT' && method !== 'PATCH') || handler !== H.data || !body || typeof body !== 'object' || 'baseVersion' in body) return body;
  const key = (query || {}).key;
  if (!key || !JV.isVersionedKey(key)) return body;
  const r = await q(`SELECT ${JV.VERSION_SQL} AS v FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.length ? Object.assign({}, body, { baseVersion: r[0].v }) : body;
}
async function call(handler, method, query, body, user, rev = PAGE_REV) {
  body = await withBase(handler, method, query, body);
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': rev, authorization: 'Bearer ' + user.token };
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) { res.statusCode = 599; res.body = { threw: err.message }; }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
// roles: a division_roles map, or null for a platform admin.
const PEOPLE = {
  T_SALES: { turf: 'sales' }, T_L1: { turf: 'level1' }, T_L2: { turf: 'level2' }, T_L3: { turf: 'level3' }, T_ADMIN: { turf: 'admin' },
  P_SALES: { paving: 'sales' }, P_L1: { paving: 'level1' }, P_L2: { paving: 'level2' }, P_L3: { paving: 'level3' },
  K_L1: { kiewit: 'level1' }, K_L3: { kiewit: 'level3' }, M_L2: { mansio: 'level2' }, M_ADMIN: { mansio: 'admin' },
  // The sales setting outside Turf and Paving reads as no access.
  K_SALES: { kiewit: 'sales' },
  // Each division by its own level.
  MIX_TS_PL1: { turf: 'sales', paving: 'level1' }, MIX_TL1_PS: { turf: 'level1', paving: 'sales' },
  // No job division at all.
  NONE: { quarry: 'level3' },
  PLAT: null,
};
const U = {};
async function teardown() {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM timesheet_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM bid_items WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM projects WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Hidden Records Test', $2)`, [CO, ['turf', 'paving', 'kiewit', 'mansio', 'quarry']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const plat = roles === null;
    const username = ('hiddenrec_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, plat ? 'admin' : 'level1', plat, roles ? JSON.stringify(roles) : null]);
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
const levelIn = (who, d) => (PEOPLE[who] === null ? 'admin' : PEOPLE[who][d]);

// ── The CRM and Lucius ───────────────────────────────────────────────────
const CRM_KEYS = {
  turf: ['fct_crm_people', 'fct_crm_companies', 'fct_crm_opportunities', 'fct_crm_fields', 'fct_crm_status_log', 'fct_crm_touches', 'fct_crm_news',
         'fct_lucius_fields', 'fct_lucius_locations', 'fct_lucius_config'],
  paving: ['fct_paving_crm_people', 'fct_paving_crm_companies', 'fct_paving_crm_opportunities'],
  kiewit: ['fct_kiewit_crm_people', 'fct_kiewit_crm_companies', 'fct_kiewit_crm_opportunities'],
  mansio: ['fct_mansio_crm_people', 'fct_mansio_crm_companies', 'fct_mansio_crm_opportunities'],
};
const CRM_VALUE = key => (key === 'fct_crm_news' ? { items: [{ id: 'n1', title: 'A field opens' }] }
  : key === 'fct_lucius_config' ? { radius: 10 }
  : [{ id: key + '_1', name: 'Pat Example', company: 'Example Schools', value: '100000' }]);
// Who is sent them: sales (Turf and Paving), level 3 and admin, in the key's division.
const crmReader = (who, d) => { const lv = levelIn(who, d); return lv === 'admin' || lv === 'level3' || (lv === 'sales' && (d === 'turf' || d === 'paving')); };
// Level 1 and 2 with access to the division: told it is not theirs.
const belowCrm = (who, d) => ['level1', 'level2'].includes(levelIn(who, d));

async function testCrmReads() {
  console.log('\n[the CRM and Lucius: read by sales, level 3 and admin in the division only]');
  await setup();
  for (const keys of Object.values(CRM_KEYS)) for (const k of keys) await put(k, CRM_VALUE(k));
  await put('fct_projects_index', { ids: [], _ts: 1 });
  for (const [d, keys] of Object.entries(CRM_KEYS)) {
    for (const who of Object.keys(PEOPLE)) {
      const reads = crmReader(who, d);
      const answers = [];
      for (const key of keys) {
        const r = await call(H.data, 'GET', { key }, undefined, U[who]);
        const rv = await call(H.data, 'GET', { key, versions: '1' }, undefined, U[who]);
        answers.push({ key, r, rv });
      }
      if (reads) {
        assert(`${d}: ${who} reads each (${keys.length}), as stored`, answers.every(({ key, r, rv }) => r.statusCode === 200 && J(r.body.value) === J(CRM_VALUE(key))
          && rv.statusCode === 200 && J(rv.body.value) === J(CRM_VALUE(key))), J(answers.map(a => [a.key, a.r.statusCode, a.rv.statusCode])));
      } else {
        assert(`${d}: ${who} is refused each (403), with nothing of them in the answer`, answers.every(({ r, rv }) => r.statusCode === 403 && rv.statusCode === 403
          && !/Pat Example|A field opens|radius/.test(JSON.stringify(r.body) + JSON.stringify(rv.body))),
        J(answers.map(a => [a.key, a.r.statusCode, a.rv.statusCode])));
        if (belowCrm(who, d)) {
          const what = d === 'turf' ? null : 'The CRM is sales, level 3 and admin only.';
          assert(`${d}: ${who}: told 'Refused', the CRM (or Lucius) is sales, level 3 and admin only, and not kept by the browser`,
            answers.every(({ key, r }) => r.body && r.body.error === 'Refused'
              && r.body.detail === (what || (/^fct_lucius_/.test(key) ? 'Lucius is sales, level 3 and admin only.' : 'The CRM is sales, level 3 and admin only.'))
              && /no-store/.test(String(r.headers['cache-control'] || ''))), J(answers.map(a => a.r.body)));
        }
      }
      // A batch read: those it may not read left out and named, the rest as before.
      const b = await call(H.data, 'GET', { key: '_batch', keys: keys.concat(['fct_projects_index']).join(','), versions: '1' }, undefined, U[who]);
      const vals = (b.body && b.body.values) || {};
      if (reads) {
        assert(`${d}: ${who}, one batch: each of them sent, none named refused`, b.statusCode === 200 && keys.every(k => J(vals[k]) === J(CRM_VALUE(k)))
          && !(b.body.refused || []).some(k => keys.includes(k)), show(b));
      } else {
        assert(`${d}: ${who}, one batch: none of them sent, each named under refused, no-store`, b.statusCode === 200 && keys.every(k => !has(vals, k))
          && keys.every(k => (b.body.refused || []).includes(k)) && !/Pat Example|A field opens|radius/.test(JSON.stringify(b.body))
          && /no-store/.test(String(b.headers['cache-control'] || '')), show(b));
        if (levelIn(who, 'turf')) {
          assert(`${d}: ${who}, the same batch: the job index still sent`, has(vals, 'fct_projects_index'), show(b));
        }
      }
    }
  }
  // The stored records are as they were: nothing here writes them.
  const after = [];
  for (const keys of Object.values(CRM_KEYS)) for (const k of keys) after.push(J(await stored(k)) === J(CRM_VALUE(k)));
  assert('every CRM and Lucius record as stored', after.every(Boolean));
}

// A whole save of them (PUT, PATCH), from a login that is not sent them: refused
// as a read is, nothing stored. Sales, level 3 and admin save them (control:
// the records with no one-at-a-time list, taken; the lists, not refused by
// this rule).
async function testCrmWrites() {
  console.log('\n[the CRM and Lucius: saved whole by sales, level 3 and admin in the division only]');
  await setup();
  const SENT = key => (key === 'fct_crm_news' ? { items: [{ id: 'n2', title: 'Overwritten' }] }
    : key === 'fct_lucius_config' ? { radius: 99 }
    : [{ id: 'x1', name: 'Overwritten' }]);
  const listKey = key => !['fct_crm_news', 'fct_lucius_config'].includes(key);
  for (const [d, keys] of Object.entries(CRM_KEYS)) {
    for (const who of Object.keys(PEOPLE)) {
      const reads = crmReader(who, d);
      const answers = [];
      for (const key of keys) {
        await put(key, CRM_VALUE(key));
        const p = await call(H.data, 'PUT', { key }, { value: SENT(key) }, U[who]);
        const afterPut = await stored(key);
        await put(key, CRM_VALUE(key));
        const pa = await call(H.data, 'PATCH', { key }, { fields: { radius: 1, items: [] } }, U[who]);
        const afterPatch = await stored(key);
        await put(key, CRM_VALUE(key));
        const wipe = listKey(key) ? await call(H.data, 'PUT', { key, force: '1' }, { value: [] }, U[who]) : null;
        const afterWipe = await stored(key);
        await put(key, CRM_VALUE(key));
        answers.push({ key, p, pa, wipe, afterPut, afterPatch, afterWipe });
      }
      if (!reads) {
        assert(`${d}: ${who}: a whole save, a merge and a forced empty save of each refused (403), nothing stored`,
          answers.every(a => a.p.statusCode === 403 && a.pa.statusCode === 403 && (!a.wipe || a.wipe.statusCode === 403)
            && J(a.afterPut) === J(CRM_VALUE(a.key)) && J(a.afterPatch) === J(CRM_VALUE(a.key)) && J(a.afterWipe) === J(CRM_VALUE(a.key))),
          J(answers.map(a => [a.key, a.p.statusCode, a.pa.statusCode, a.wipe && a.wipe.statusCode, J(a.afterPut).slice(0, 60)])));
        if (belowCrm(who, d)) {
          const words = key => `${/^fct_lucius_/.test(key) ? 'Lucius is' : 'The CRM is'} sales, level 3 and admin only, so this was not saved.`;
          assert(`${d}: ${who}:   told 'Refused', sales, level 3 and admin only, not saved`,
            answers.every(a => [a.p, a.pa, a.wipe].filter(Boolean).every(r => r.body && r.body.error === 'Refused' && r.body.detail === words(a.key))),
            J(answers.map(a => [a.p.body, a.pa.body])));
        }
      } else {
        const own = answers.filter(a => !listKey(a.key));
        assert(`${d}: ${who}: none refused as the CRM's (control)`, answers.every(a => [a.p, a.pa, a.wipe].filter(Boolean)
          .every(r => !(r.statusCode === 403 && /sales, level 3 and admin only/.test(String(r.body && r.body.detail))))),
          J(answers.map(a => [a.key, a.p.statusCode, a.p.body])));
        if (own.length) {
          assert(`${d}: ${who}:   the news and Lucius' settings saved whole, taken (control)`,
            own.every(a => a.p.statusCode === 200 && J(a.afterPut) === J(SENT(a.key))), J(own.map(a => [a.key, a.p.statusCode, a.afterPut])));
        }
      }
    }
  }
}

async function testCrmTools() {
  console.log('\n[the CRM\'s AI tools: refused to level 1 and 2 before anything else]');
  await setup();
  const bodies = { 'crm-search': { query: 'schools with turf fields' }, 'crm-find-contacts': { company: 'Example Schools', query: 'athletic director' }, 'crm-news': { region: 'us' } };
  for (const [n, h] of Object.entries(AI)) {
    if (!h) { assert(`${n}: loads`, false, 'missing'); continue; }
    for (const who of ['T_L1', 'T_L2', 'MIX_TL1_PS']) {
      const r = await call(h, 'POST', {}, bodies[n], U[who]);
      assert(`${n}: ${who} refused (403, 'Refused')`, r.statusCode === 403 && r.body && r.body.error === 'Refused'
        && r.body.detail === 'The CRM is sales, level 3 and admin only.', show(r));
    }
    for (const who of ['T_SALES', 'T_L3', 'PLAT', 'MIX_TS_PL1']) {
      const r = await call(h, 'POST', {}, bodies[n], U[who]);
      assert(`${n}: ${who} not refused (answered as before: not configured here, no key)`, r.statusCode === 503, show(r));
    }
    const r = await call(h, 'POST', {}, bodies[n], U.P_L3);
    assert(`${n}: no Turf access: 403 as before`, r.statusCode === 403, show(r));
  }
}

// ── A job's card, to sales ───────────────────────────────────────────────
const CARD = {
  gc: 'Example Builders', pm: 'Dana Example', super: 'Sam Example', superintendent: 'Sam Example', estimator: 'Eli Example',
  'client-contact': 'Pat Example', 'contract-type': 'Lump Sum', contract_type: 'Lump Sum', prevailing_wage: true,
  'contract-days': '120', contract_days: '120', assigned_employees: ['Ann Example', 'Bo Example'], assigned_equipment: ['Loader 1'],
  address: '100 Field Rd', scope: 'Sod and seed', notes: 'Gate code 1000', sqft: '40000', site: 'North Campus', 'home-year': '2026',
  'exclude-from-executive': false, exclude_from_executive: false, 'exclude-from-scheduler': false,
  ppSchedule: { 'Sod||Install': { '2027-03-01': { employees: ['Ann Example'], equipment: ['Loader 1'] } } },
  'bid-group-measures': { Sod: { qty: '1000', unit: 'SY' } },
};
const IDENT = { 'project-name': 'North Field', 'job-number': '26-100', client: 'Example Schools', 'city-state': 'Northfield, MN',
  'start-date': '2027-03-01', 'end-date': '2027-06-30', status: 'In Progress' };
const JOB = id => Object.assign({ id }, IDENT, CARD, {
  'contract-amount': '200000', retention: '5', invoices: [{ id: 'i1', amount: '50000', date: '2027-04-01' }],
  bidItems: [{ id: 'b1', cost_code: 'Sod', sub_code: 'Install', unit: 'SY', quantity: '1000', unit_cost: '20', change_orders: [] }],
});
const CARD_KEYS = Object.keys(CARD);

async function testJobReads() {
  console.log('\n[a job\'s card is not sent to the sales level; level 1 and 2 still read it]');
  await setup();
  const jobs = { turf: 'fct_project_hj1', paving: 'fct_paving_project_hj2' };
  await put(jobs.turf, JOB('hj1'));
  await put(jobs.paving, JOB('hj2'));
  for (const [d, key] of Object.entries(jobs)) {
    for (const who of Object.keys(PEOPLE)) {
      const lv = levelIn(who, d);
      if (!lv || (lv === 'sales' && d !== 'turf' && d !== 'paving')) continue;
      const r = await call(H.data, 'GET', { key }, undefined, U[who]);
      const b = await call(H.data, 'GET', { key: '_batch', keys: key, versions: '1' }, undefined, U[who]);
      const v = r.body && r.body.value, bv = b.body && b.body.values && b.body.values[key];
      if (lv === 'sales') {
        assert(`${d}: ${who}: none of the card (${CARD_KEYS.length} keys), single and batch`, r.statusCode === 200 && b.statusCode === 200
          && CARD_KEYS.every(k => !has(v, k) && !has(bv, k)), J({ single: Object.keys(v || {}), batch: Object.keys(bv || {}) }));
        assert(`${d}: ${who}:   the identity as stored, and the bid lines`, Object.entries(IDENT).every(([k, x]) => v[k] === x && bv[k] === x)
          && Array.isArray(v.bidItems) && v.bidItems.length === 1 && v.contractHidden === true, J(v));
        assert(`${d}: ${who}:   none of the card's words anywhere in the answer`,
          !/Dana Example|Example Builders|Sam Example|Eli Example|Gate code|100 Field Rd|North Campus|Loader 1|Ann Example/.test(JSON.stringify(r.body) + JSON.stringify(b.body)), show(r));
      } else {
        assert(`${d}: ${who}: the card as stored`, r.statusCode === 200 && CARD_KEYS.every(k => J(v[k]) === J(CARD[k])), J(v));
      }
    }
  }
}

async function testJobSaves() {
  console.log('\n[a sales save keeps the card as stored, from its own copy or an older tab\'s full copy]');
  await setup();
  const { salesKeptDetail } = require(path.join(ROOT, 'api/lib/job-money-keep.js'));
  const { SALES_HIDDEN_JOB_KEYS } = require(path.join(ROOT, 'api/lib/money-redact.js'));
  for (const [d, key, sales, l1] of [['turf', 'fct_project_hj1', 'T_SALES', 'T_L1'], ['paving', 'fct_paving_project_hj2', 'P_SALES', 'P_L1']]) {
    const id = key.replace(/^.*project_/, '');
    // Its own copy, read without the card: the end date changed.
    await put(key, JOB(id));
    let own = (await call(H.data, 'GET', { key }, undefined, U[sales])).body.value;
    let r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, own, { 'end-date': '2027-07-15', dailyRows: [] }), costFree: true }, U[sales]);
    let after = await stored(key);
    assert(`${d}: ${sales} saves its own copy: 200, every card value as stored, its change taken, nothing named kept`,
      r.statusCode === 200 && CARD_KEYS.every(k => J(after[k]) === J(CARD[k])) && after['end-date'] === '2027-07-15'
      && !has(r.body, 'kept') && !has(after, 'contractHidden'), `${show(r)} ${J(after)}`);
    // The same copy blanking nothing it holds: a second save, the card still as stored.
    own = (await call(H.data, 'GET', { key }, undefined, U[sales])).body.value;
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, own, { status: 'Substantially Complete', dailyRows: [] }), costFree: true }, U[sales]);
    after = await stored(key);
    assert(`${d}:   again: 200, the card as stored`, r.statusCode === 200 && CARD_KEYS.every(k => J(after[k]) === J(CARD[k])) && after.status === 'Substantially Complete', show(r));

    // An older tab's full copy (read before this rule, as level 1 reads it
    // now), as it was. Every hidden key it carries is named kept, changed or
    // not (SF-009, owner's call of 2026-12-29: by what was sent, never by the
    // stored value), with the card's line.
    await put(key, JOB(id));
    const full = (await call(H.data, 'GET', { key }, undefined, U[l1])).body.value;
    const sentHidden = SALES_HIDDEN_JOB_KEYS.filter(k => has(full, k));
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, full, { dailyRows: [] }), costFree: true }, U[sales]);
    after = await stored(key);
    assert(`${d}: ${sales} saves an older tab's full copy unchanged: 200, the card as stored, every hidden key it sent named kept, with the line for them`,
      r.statusCode === 200 && CARD_KEYS.every(k => J(after[k]) === J(CARD[k])) && J(r.body.kept) === J(sentHidden)
      && CARD_KEYS.every(k => r.body.kept.includes(k)) && r.body.detail === salesKeptDetail(sentHidden), `${show(r)} ${J(after)}`);
    const unchangedAnswer = J(r.body);
    // ... and with its PM, notes and crew changed, or blanked: kept as stored, named.
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, full, { pm: 'Someone Else', notes: '', assigned_employees: [], dailyRows: [] }), costFree: true }, U[sales]);
    after = await stored(key);
    assert(`${d}: ${sales}, a full copy with the PM, notes and crew changed: 200, each kept as stored`,
      r.statusCode === 200 && CARD_KEYS.every(k => J(after[k]) === J(CARD[k])), `${show(r)} ${J(after)}`);
    assert(`${d}:   the answer the same as the unchanged copy's: a change is not told from the job's own value`, J(r.body) === unchangedAnswer
      && r.body.kept.includes('pm') && r.body.kept.includes('notes') && r.body.kept.includes('assigned_employees'), `${show(r)} vs ${unchangedAnswer}`);
    // ... and with the card left out altogether (a copy that never had it).
    const bare = Object.fromEntries(Object.entries(full).filter(([k]) => !CARD_KEYS.includes(k)));
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, bare, { dailyRows: [] }), costFree: true }, U[sales]);
    after = await stored(key);
    assert(`${d}: ${sales}, a copy without the card: 200, every card value as stored`, r.statusCode === 200 && CARD_KEYS.every(k => J(after[k]) === J(CARD[k])), show(r));

    // A partial update of one, the Home pin among them: refused, nothing
    // stored. A key outside the card, its status: taken (control).
    const before = J(await stored(key));
    for (const fields of [{ pm: 'Someone Else' }, { assigned_employees: [] }, { notes: 'x' }, { pinned: true }]) {
      r = await call(H.data, 'PATCH', { key }, { fields }, U[sales]);
      assert(`${d}: ${sales} merges ${Object.keys(fields)[0]}: 403, nothing stored`, r.statusCode === 403
        && (r.body && r.body.error) === "Your level in this division cannot change a job's card." && J(await stored(key)) === before, show(r));
    }
    r = await call(H.data, 'PATCH', { key }, { fields: { status: 'Complete' } }, U[sales]);
    assert(`${d}: ${sales} merges the status: 200 (control)`, r.statusCode === 200 && (await stored(key)).status === 'Complete', show(r));

    // Level 2 still changes the card (control).
    await put(key, JOB(id));
    const l2who = d === 'turf' ? 'T_L2' : 'P_L2';
    const l2 = (await call(H.data, 'GET', { key }, undefined, U[l2who])).body.value;
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, l2, { pm: 'New PM', dailyRows: [] }), costFree: true }, U[l2who]);
    assert(`${d}: ${l2who} changes the PM: 200, taken (control)`, r.statusCode === 200 && (await stored(key)).pm === 'New PM', show(r));
  }
}

// ── The jobs table ───────────────────────────────────────────────────────
async function testProjectsTable() {
  console.log('\n[GET /api/projects: no job without Turf access; sales the identity; level 1 and up the card]');
  await setup();
  await q(`INSERT INTO projects (id, company_code, name, job_number, status, client, city_state, gc, pm, superintendent, estimator,
             client_contact, address, scope, notes, sqft, contract_type, contract_amount, retention)
           VALUES ('tp1', $1, 'Table Job', '26-411', 'In Progress', 'Example Schools', 'Northfield, MN', 'Example Builders', 'Dana Example',
             'Sam Example', 'Eli Example', 'Pat Example', '100 Field Rd', 'Sod and seed', 'Gate code 1000', '40000', 'Lump Sum', 200000, 5)`, [CO]);
  await q(`INSERT INTO bid_items (id, project_id, company_code, cost_code, sub_code, quantity, unit, unit_cost)
           VALUES ('tb1', 'tp1', $1, 'Sod', 'Install', 1000, 'SY', 20)`, [CO]);
  const cardKeys = ['gc', 'pm', 'super', 'estimator', 'client-contact', 'address', 'scope', 'notes', 'sqft', 'contract-type', 'prevailing_wage',
    'assigned_employees', 'assigned_equipment', 'contract-days', 'contract-amount', 'revised-amount', 'retention'];
  for (const who of Object.keys(PEOPLE)) {
    const r = await call(H.projects, 'GET', {}, undefined, U[who]);
    const list = (r.body && r.body.projects) || null;
    const p = (list && list[0]) || {};
    const lv = levelIn(who, 'turf');
    const noStore = /no-store/.test(String(r.headers['cache-control'] || ''));
    if (!lv) {
      assert(`${who} (no Turf access): no job at all`, r.statusCode === 200 && Array.isArray(list) && list.length === 0 && noStore, show(r));
    } else if (lv === 'sales') {
      assert(`${who}: the job's identity and bid lines, none of the card`, r.statusCode === 200 && p['project-name'] === 'Table Job' && p['job-number'] === '26-411'
        && p.client === 'Example Schools' && p.status === 'In Progress' && Array.isArray(p.bidItems) && p.bidItems.length === 1
        && cardKeys.every(k => !has(p, k)) && !/Dana Example|Example Builders|Gate code|100 Field Rd/.test(JSON.stringify(r.body)) && noStore, show(r));
    } else {
      assert(`${who}: the card (PM, GC, address, notes)`, r.statusCode === 200 && p.pm === 'Dana Example' && p.gc === 'Example Builders'
        && p.address === '100 Field Rd' && p.notes === 'Gate code 1000' && parseFloat(p['contract-amount']) === 200000, show(r));
    }
  }
}

// ── Daily rows ───────────────────────────────────────────────────────────
const PEOPLE_KEYS = ['employee', 'job_class', 'labor_hours', 'equipment', 'equip_hours', 'num_laborers'];
async function seedRows() {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  for (const [d, job] of [['turf', 'hj1'], ['paving', 'hj2']]) {
    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code, job_class,
               rate, labor_hours, equipment, equip_unit_cost, equip_hours, quantity, num_laborers)
             VALUES ($1, $2, $3, $4, '2027-04-01', 'Labor', 'Ann Example', 'Sod', 'Install', 'Laborer', 30, 8, 'Loader 1', 90, 6, 250, 3)`,
      ['r_' + d, job, CO, d]);
    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code, job_class,
               rate, labor_hours, equipment, equip_unit_cost, equip_hours, quantity)
             VALUES ($1, $2, $3, $4, '2027-04-02', 'Haul — Sand', 'Bo Example', 'Sod', 'Install', 'Trucking', 25, 5, 'Tri Axle 7', 100, 5, 4)`,
      ['ts1001-' + d, job, CO, d]);
  }
}
const rowIn = (r, id) => ((r.body && r.body.rows) || []).find(x => String(x.id) === id);
async function testDailyRows() {
  console.log('\n[daily rows: the sales level is sent no employee, job class, hours, machine or crew size]');
  await setup();
  await put('fct_project_hj1', JOB('hj1'));
  await put('fct_paving_project_hj2', JOB('hj2'));
  await seedRows();
  for (const d of ['turf', 'paving']) {
    for (const who of Object.keys(PEOPLE)) {
      const lv = levelIn(who, d);
      if (!lv || (lv === 'sales' && d !== 'turf' && d !== 'paving')) continue;
      const job = d === 'turf' ? 'hj1' : 'hj2';
      const reads = [
        ['by job', await call(H.rows, 'GET', { division: d, projectId: job }, undefined, U[who])],
        ['by job since', await call(H.rows, 'GET', { division: d, projectId: job, since: '2027-01-01' }, undefined, U[who])],
        ['since', await call(H.rows, 'GET', { division: d, since: '2027-01-01' }, undefined, U[who])],
        ['all', await call(H.rows, 'GET', { division: d }, undefined, U[who])],
      ];
      const hauls = await call(H.rows, 'GET', { division: d, trucking: '1' }, undefined, U[who]);
      const haul = rowIn(hauls, 'ts1001-' + d);
      if (lv === 'sales') {
        assert(`${d}: ${who}: each read's row without its employee, job class, hours, machine or crew size; its date, codes and quantity as stored`,
          reads.every(([, r]) => { const x = rowIn(r, 'r_' + d); return r.statusCode === 200 && x && PEOPLE_KEYS.every(k => !has(x, k))
            && x.cost_code === 'Sod' && parseFloat(x.quantity) === 250 && String(x.date).slice(0, 10) === '2027-04-01'; }),
          J(reads.map(([n, r]) => [n, r.statusCode, rowIn(r, 'r_' + d)])));
        assert(`${d}: ${who}:   no name or machine anywhere in those answers`, reads.every(([, r]) => !/Ann Example|Loader 1|Laborer/.test(JSON.stringify(r.body))));
        assert(`${d}: ${who}: a payroll haul: its driver, truck and hours as the Trucking tab lists them; no job class, labour hours, crew size or money`,
          hauls.statusCode === 200 && haul && haul.employee === 'Bo Example' && haul.equipment === 'Tri Axle 7' && parseFloat(haul.equip_hours) === 5
          && !has(haul, 'job_class') && !has(haul, 'labor_hours') && !has(haul, 'num_laborers') && !has(haul, 'rate') && !has(haul, 'equip_unit_cost'), show(hauls));
      } else {
        assert(`${d}: ${who}: the row's employee, job class, hours and machine as stored`,
          reads.every(([, r]) => { const x = rowIn(r, 'r_' + d); return r.statusCode === 200 && x && x.employee === 'Ann Example' && x.job_class === 'Laborer'
            && parseFloat(x.labor_hours) === 8 && x.equipment === 'Loader 1' && parseFloat(x.equip_hours) === 6; }),
          J(reads.map(([n, r]) => [n, r.statusCode, rowIn(r, 'r_' + d)])));
        assert(`${d}: ${who}: a payroll haul with its job class and hours`, hauls.statusCode === 200 && haul && haul.job_class === 'Trucking'
          && parseFloat(haul.labor_hours) === 5, show(hauls));
      }
    }
  }

  console.log('\n[a row saved without them keeps them as stored, whoever sends it]');
  const asStored = async id => (await q(`SELECT employee, job_class, labor_hours::float8 AS lh, equipment, equip_hours::float8 AS eh, quantity::float8 AS qty, rate::float8 AS rate
                                          FROM daily_tracking WHERE row_id = $1`, [id]))[0];
  for (const [d, job, sales, l3] of [['turf', 'hj1', 'T_SALES', 'T_L3'], ['paving', 'hj2', 'P_SALES', 'P_L3']]) {
    for (const who of [sales, l3]) {
      await seedRows();
      const copy = rowIn(await call(H.rows, 'GET', { division: d, projectId: job }, undefined, U[sales]), 'r_' + d);
      const sent = Object.assign({}, copy, { quantity: '300' });
      delete sent.noPrice;
      const r = await call(H.rows, 'PUT', { division: d, id: 'r_' + d }, { projectId: job, row: sent }, U[who]);
      const after = await asStored('r_' + d);
      assert(`${d}: ${who} saves the sales copy with its quantity changed: 200, the employee, job class, hours and machine as stored, the quantity taken`,
        r.statusCode === 200 && after.employee === 'Ann Example' && after.job_class === 'Laborer' && after.lh === 8 && after.equipment === 'Loader 1'
        && after.eh === 6 && after.qty === 300 && after.rate === 30, `${show(r)} ${J(after)}`);
    }
    // A payroll row (linked to its timesheet entry) is saved by its own
    // branch, which writes the job class whatever is sent: the sales copy of
    // a haul and of a labour row, saved back, keeps each as stored.
    await seedRows();
    const linked = [];
    for (const [rid, field, cls, lh, emp, eq] of [['tl_haul_' + d, 'Haul — Sand', 'Trucking', 5, 'Bo Example', 'Tri Axle 7'], ['tl_lab_' + d, 'Labor', 'Foreman', 8, 'Ann Example', '']]) {
      const [t] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division, job_id)
                           VALUES ($1, $2, 'hiddenrec_t_l3', 'daily', '2027-04-02', 'approved', $3, $4) RETURNING id`, [CO, U.T_L3.id, d, job]);
      await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code, job_class,
                 rate, labor_hours, equipment, equip_unit_cost, equip_hours, quantity, num_laborers, timesheet_entry_id)
               VALUES ($1, $2, $3, $4, '2027-04-02', $5, $6, 'Sod', 'Install', $7, 25, $8, $9, 100, $10, 4, 1, $11)`,
        [rid, job, CO, d, field, emp, cls, lh, eq, eq ? 5 : 0, t.id]);
      linked.push({ rid, cls, lh, emp, eq, haul: /^Haul/.test(field) });
    }
    for (const x of linked) {
      const g = await call(H.rows, 'GET', x.haul ? { division: d, trucking: '1' } : { division: d, projectId: job }, undefined, U[sales]);
      const copy = rowIn(g, x.rid);
      const sent = Object.assign({}, copy, { quantity: '6' });
      delete sent.noPrice;
      const r = await call(H.rows, 'PUT', { division: d, id: x.rid }, { projectId: job, row: sent }, U[sales]);
      const after = (await q(`SELECT employee, job_class, labor_hours::float8 AS lh, equipment, quantity::float8 AS qty FROM daily_tracking WHERE row_id = $1`, [x.rid]))[0];
      assert(`${d}: ${sales} saves a payroll ${x.haul ? 'haul' : 'labour row'} as read (no job class or labour hours sent), its quantity changed: the job class, labour hours, employee and machine as stored`,
        r.statusCode === 200 && copy && !has(copy, 'job_class') && !has(copy, 'labor_hours') && after.job_class === x.cls && after.lh === x.lh
        && after.employee === x.emp && (after.equipment || '') === x.eq && after.qty === 6, `${show(r)} ${J(after)} ${J(copy)}`);
    }
    // Sent blank, a key is blank (level 3 clearing a field: control).
    await seedRows();
    const full = rowIn(await call(H.rows, 'GET', { division: d, projectId: job }, undefined, U[l3]), 'r_' + d);
    const r = await call(H.rows, 'PUT', { division: d, id: 'r_' + d }, { projectId: job, row: Object.assign({}, full, { equipment: '', equip_hours: '0' }) }, U[l3]);
    const after = await asStored('r_' + d);
    assert(`${d}: ${l3} sends the machine blank: blank (control)`, r.statusCode === 200 && !after.equipment && after.eh === 0 && after.employee === 'Ann Example', `${show(r)} ${J(after)}`);
  }
}

// ── The rows an old record still carries ─────────────────────────────────
// From before each Daily Tracking row was stored on its own: read to the
// sales level without who worked, as from /api/daily-rows; moved out as read
// (the pages' drPostBulk, or a PUT of a row not stored yet), the row takes
// them from the record.
async function testCarriedRows() {
  console.log('\n[rows an old record still carries: the sales level is sent them without who worked; moved out, they keep it]');
  await setup();
  const carried = id => ({ id, date: '2027-04-03', field_type: 'Labor', employee: 'Ann Example', job_class: 'Laborer', labor_hours: '8',
    equipment: 'Loader 1', equip_hours: '6', num_laborers: '3', rate: '30', equip_unit_cost: '90', cost_code: 'Sod', sub_code: 'Install', quantity: '250' });
  const asStored = async id => (await q(`SELECT employee, job_class, labor_hours::float8 AS lh, equipment, equip_hours::float8 AS eh, num_laborers::float8 AS nl,
                                                rate::float8 AS rate, quantity::float8 AS qty
                                         FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, id]))[0];
  const kept = x => x && x.employee === 'Ann Example' && x.job_class === 'Laborer' && x.lh === 8 && x.equipment === 'Loader 1' && x.eh === 6 && x.rate === 30;
  for (const [d, key, job, sales, l1] of [['turf', 'fct_project_hj1', 'hj1', 'T_SALES', 'T_L1'], ['paving', 'fct_paving_project_hj2', 'hj2', 'P_SALES', 'P_L1']]) {
    await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
    await put(key, Object.assign(JOB(job), { dailyRows: [carried('c1_' + d), carried('c2_' + d)] }));
    const r = await call(H.data, 'GET', { key }, undefined, U[sales]);
    const b = await call(H.data, 'GET', { key: '_batch', keys: key }, undefined, U[sales]);
    const rows = (r.body && r.body.value && r.body.value.dailyRows) || [];
    const brows = (b.body && b.body.values && b.body.values[key] && b.body.values[key].dailyRows) || [];
    assert(`${d}: ${sales}: each carried row without its employee, job class, hours, machine or crew size, single and batch; its codes and quantity as stored`,
      r.statusCode === 200 && rows.length === 2 && brows.length === 2
      && rows.concat(brows).every(x => PEOPLE_KEYS.every(k => !has(x, k)) && x.cost_code === 'Sod' && x.quantity === '250'),
      J({ rows, brows }));
    assert(`${d}: ${sales}:   no name or machine anywhere in those answers`, !/Ann Example|Loader 1|Laborer/.test(JSON.stringify(r.body) + JSON.stringify(b.body)));
    const l1rows = ((await call(H.data, 'GET', { key }, undefined, U[l1])).body.value || {}).dailyRows || [];
    assert(`${d}: ${l1}: the carried rows with who worked (control)`, l1rows.length === 2 && l1rows.every(x => x.employee === 'Ann Example' && x.labor_hours === '8'), J(l1rows));

    // Moved out as read: the page's bulk POST, and a PUT of a row not stored yet.
    const sent = id => { const x = Object.assign({}, rows.find(y => y.id === id)); delete x.noPrice; x.costFree = true; return x; };
    let w = await call(H.rows, 'POST', { division: d }, { projectId: job, rows: [sent('c1_' + d)] }, U[sales]);
    let after = await asStored('c1_' + d);
    assert(`${d}: ${sales} moves one out by POST, as read: 200, stored with the record's employee, job class, hours, machine, crew size and rate`,
      w.statusCode === 200 && kept(after) && after.nl === 3 && after.qty === 250, `${show(w)} ${J(after)}`);
    w = await call(H.rows, 'PUT', { division: d, id: 'c2_' + d }, { projectId: job, row: sent('c2_' + d) }, U[sales]);
    after = await asStored('c2_' + d);
    assert(`${d}: ${sales} moves one out by PUT, as read: 200, stored with the record's employee, job class, hours and machine`,
      w.statusCode === 200 && kept(after) && after.qty === 250, `${show(w)} ${J(after)}`);
    // A key sent is the row's own: a carried row sent with another employee (a level 1 tab).
    await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
    w = await call(H.rows, 'POST', { division: d }, { projectId: job, rows: [Object.assign(carried('c1_' + d), { employee: 'Bo Example', costFree: true })] }, U[l1]);
    after = await asStored('c1_' + d);
    assert(`${d}: ${l1} moves one out with its employee changed: taken (control)`, w.statusCode === 200 && after && after.employee === 'Bo Example' && after.lh === 8, `${show(w)} ${J(after)}`);
    // A new row the record does not carry, sent without who worked: nothing made up (control).
    w = await call(H.rows, 'POST', { division: d }, { projectId: job, rows: [{ id: 'n1_' + d, date: '2027-04-04', cost_code: 'Sod', sub_code: 'Install', quantity: '10', costFree: true }] }, U[sales]);
    after = await asStored('n1_' + d);
    assert(`${d}: a new row the record does not carry, sent without who worked: no employee, hours or machine made up (control)`,
      w.statusCode === 200 && after && !after.employee && !after.lh && !after.equipment, `${show(w)} ${J(after)}`);
  }
}

// ── The pages' list is the server's ──────────────────────────────────────
function testPagesList() {
  console.log('\n[the job pages\' list of what a sales copy is read without is the server\'s]');
  const { SALES_HIDDEN_JOB_KEYS } = require(path.join(ROOT, 'api/lib/money-redact.js'));
  for (const f of ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const m = /const _JOB_SALES_HIDDEN = (\[[\s\S]*?\]);/.exec(src);
    let list = null;
    try { list = m ? Function('return ' + m[1].replace(/\/\/[^\n]*/g, ''))() : null; } catch { list = null; }
    assert(`${f}: _JOB_SALES_HIDDEN holds every key the server leaves out`, Array.isArray(list) && J(list.slice().sort()) === J(SALES_HIDDEN_JOB_KEYS.slice().sort()),
      J(list));
  }
}

(async () => {
  for (const part of [testCrmReads, testCrmWrites, testCrmTools, testJobReads, testJobSaves, testProjectsTable, testDailyRows, testCarriedRows, testPagesList]) {
    try { await part(); }
    catch (err) { failed++; console.error(`  ✗ ${part.name} threw: ${err.stack || err.message}`); }
  }
  try { await teardown(); } catch { /* best effort */ }
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
