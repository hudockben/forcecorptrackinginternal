#!/usr/bin/env node
'use strict';
/**
 * GET /api/company/deleted-came-back over a real Postgres: it finds the jobs
 * and Daily Tracking entries the old recovery passes put back after they were
 * deleted, and nothing else.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-deleted-came-back-sql.js
 *
 * Until the fix in scripts/test-deleted-job-stays-deleted.js, the job pages
 * put a deleted Turf job back from the old single list (fct_projects), with
 * its March entries, and put back an entry on that list deleted from a job
 * with nothing in the last 90 days. This seeds what that left — the old list,
 * the records, the entries stamped when they went in, a nightly copy — beside
 * what must not be taken for it: a job left alone, one still deleted, entries
 * that went in during the 03-31 pass, a job whose own newer entry survived,
 * another company's entries on the same job id, another division's. The real
 * handler runs, its SQL sent to Postgres through a stand-in for the Neon
 * driver; auth is stubbed. Only this test's companies' rows are written, and
 * they are taken off again.
 */

const path   = require('path');
const Module = require('module');
const { Client } = require('pg');

const url = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (url.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  console.error('This script writes to app_data and daily_tracking. Point PG_TEST_URL at a scratch database.');
  process.exit(1);
}

const CO = 'TESTCAMEBACK', OTHER = 'TESTCAMEBACK2';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

const db = new Client({ connectionString: url });
const neonShim = () => (strings, ...vals) => {
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return db.query(text, vals).then(r => r.rows);
};

const realAuth = require(path.resolve(__dirname, '../api/lib/auth.js'));
let who = null;   // the payload the next request is made with
const orig = Module._load;
Module._load = function (req, parent) {
  const fromIt = parent && parent.filename && parent.filename.endsWith(path.join('api', 'company', 'deleted-came-back.js'));
  if (req === '@neondatabase/serverless') return { neon: neonShim };
  if (fromIt && req === '../lib/auth') {
    return {
      requireAuth: (rq, rs) => { if (!who) { rs.status(401).json({ error: 'no' }); return null; } return who; },
      hasDivisionAccess: realAuth.hasDivisionAccess,
    };
  }
  return orig.apply(this, arguments);
};
const handler = require(path.resolve(__dirname, '../api/company/deleted-came-back.js'));
const { entryCost, SETTLED_AT } = handler._test;

const call = (method, payload) => new Promise((resolve, reject) => {
  who = payload;
  const req = { method, query: {}, headers: {}, body: {} };
  const res = {
    headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this._c = c; return this; },
    json(o) { resolve({ code: this._c || 200, body: o, headers: this.headers }); },
    end() { resolve({ code: this._c || 200, body: null, headers: this.headers }); },
  };
  Promise.resolve(handler(req, res)).catch(reject);
});

const ADMIN    = { companyCode: CO, role: 'admin', isPlatformAdmin: false, divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin' } };
const PLATFORM = { companyCode: CO, role: 'level1', isPlatformAdmin: true };
const NO_PAVE  = { companyCode: CO, role: 'admin', isPlatformAdmin: false, divisionRoles: { turf: 'admin', paving: 'no_access', kiewit: 'admin' } };
const FULL     = { companyCode: CO, role: 'level3', isPlatformAdmin: false, divisionRoles: { turf: 'level3', paving: 'level3', kiewit: 'level3' } };
const DIV_ADMIN = { companyCode: CO, role: 'level3', isPlatformAdmin: false, divisionRoles: { turf: 'admin' } };

// The old list as March saved it: every job with its entries inside.
const row = (id, date, extra) => Object.assign({ id, date, employee: 'Dale', cost_code: 'Turf', sub_code: 'Install', rate: '30', labor_hours: '8' }, extra || {});
const OLD = [
  { id: 'j1', 'project-name': 'Union HS', 'job-number': '2481', status: 'Complete',
    dailyRows: [row('tcb-u1', '2025-08-01'), row('tcb-u2', '2025-08-02'), row('tcb-u3', '2025-08-03', { employee: '', equipment: 'Loader', equip_unit_cost: '90', equip_hours: '5', rate: '0', labor_hours: '0' })] },
  { id: 'j2', 'project-name': 'Windber Fields',
    dailyRows: [row('tcb-w1', '2025-09-01'), row('tcb-w2', '2025-09-02')] },
  { id: 'j3', 'project-name': 'Penn Cambria', 'job-number': '2025-010', status: 'Complete',
    dailyRows: [row('tcb-p1', '2025-07-01'), row('tcb-p2', '2025-07-02')] },
  { id: 'j4', 'project-name': 'Hempfield North', 'job-number': '2025-014', status: 'Complete',
    dailyRows: [row('tcb-h1', '2025-06-10'), row('tcb-h2', '2025-06-12', { employee: 'Ray', labor_hours: '6', material: 'Sod', material_cost: '400' }), row('tcb-h3', '2025-06-14')] },
  { id: 'j5', 'project-name': 'Westmont', dailyRows: [row('tcb-x1', '2025-05-01')] },
  { id: 'j6', 'project-name': 'Richland', 'job-number': '2026-001', status: 'Bidding', dailyRows: [] },
  { id: 'j7', 'project-name': 'Somerset', 'job-number': '2026-002' },
  { id: 'j8', 'project-name': 'Conemaugh', 'job-number': '2025-020', status: 'Complete',
    dailyRows: [row('tcb-c1', '2025-10-01'), row('tcb-c2', '2025-10-02')] },
  { id: 'j9', 'project-name': 'Portage', 'job-number': '2025-030', status: 'Complete', dailyRows: [row('tcb-q1', '2025-04-01')] },
  { id: 'j10', 'project-name': 'Ebensburg', dailyRows: [row('tcb-e1', '2025-04-02')] },
];
const rec = (id, name, extra) => Object.assign({ id, 'project-name': name }, extra || {});

// What is in Daily Tracking, and when each went in.
const MOVE = '2026-03-16T16:00:00Z';
const DT = [
  // Union HS: deleted four times, back each time; its March entries all went in today.
  ['tcb-u1', 'j1', '2025-08-01', '2026-12-03T10:00:00Z', { employee: 'Dale', rate: 30, labor_hours: 8 }],
  ['tcb-u2', 'j1', '2025-08-02', '2026-12-03T10:00:00Z', { employee: 'Dale', rate: 30, labor_hours: 8 }],
  ['tcb-u3', 'j1', '2025-08-03', '2026-12-03T10:00:01Z', { equipment: 'Loader', equip_unit_cost: 90, equip_hours: 5 }],
  // Windber Fields: back on 11-20.
  ['tcb-w1', 'j2', '2025-09-01', '2026-11-20T14:00:00Z', { employee: 'Dale', rate: 30, labor_hours: 8 }],
  ['tcb-w2', 'j2', '2025-09-02', '2026-11-20T14:00:00Z', { employee: 'Dale', rate: 30, labor_hours: 8, equip_total_override: 250, equip_unit_cost: 90, equip_hours: 5 }],
  // Penn Cambria: left alone — moved in March, and an entry of its own since.
  ['tcb-p1', 'j3', '2025-07-01', MOVE, { employee: 'Dale', rate: 30, labor_hours: 8 }],
  ['tcb-p2', 'j3', '2025-07-02', MOVE, { employee: 'Dale', rate: 30, labor_hours: 8 }],
  ['tcb-p3', 'j3', '2026-06-01', '2026-06-01T12:00:00Z', { employee: 'Dale', rate: 30, labor_hours: 8 }],
  // Hempfield North: h2 deleted (re-entered as h2b in May) and put back in October.
  ['tcb-h1', 'j4', '2025-06-10', MOVE, { employee: 'Dale', rate: 30, labor_hours: 8 }],
  ['tcb-h2', 'j4', '2025-06-12', '2026-10-05T09:00:00Z', { employee: 'Ray', rate: 30, labor_hours: 6, material: 'Sod', material_cost: 400 }],
  ['tcb-h3', 'j4', '2025-06-14', MOVE, { employee: 'Dale', rate: 30, labor_hours: 8 }],
  ['tcb-h2b', 'j4', '2025-06-12', '2026-05-10T08:00:00Z', { employee: 'Ray', rate: 32, labor_hours: 6, material: 'Sod', material_cost: 400, cost_code: 'Turf', sub_code: 'Sod' }],
  // Conemaugh: both March entries deleted by hand and put back, its own May entry kept.
  ['tcb-c1', 'j8', '2025-10-01', '2026-09-01T07:00:00Z', { employee: 'Dale', rate: 30, labor_hours: 8 }],
  ['tcb-c2', 'j8', '2025-10-02', '2026-09-01T07:00:00Z', { employee: 'Dale', rate: 30, labor_hours: 8 }],
  ['tcb-n8', 'j8', '2026-05-02', '2026-05-02T07:00:00Z', { employee: 'Dale', rate: 30, labor_hours: 8 }],
  // Portage: its March entry went in with the first 90-day pass, 03-31 — the move, not a put-back.
  ['tcb-q1', 'j9', '2025-04-01', '2026-03-31T18:00:00Z', { employee: 'Dale', rate: 30, labor_hours: 8 }],
  // Ebensburg (no record of its own) has its entry too; it is no job here.
  ['tcb-e1', 'j10', '2025-04-02', MOVE, { employee: 'Dale', rate: 30, labor_hours: 8 }],
];
// Not this company's or not this division's, on the same job ids.
const DT_ELSEWHERE = [
  ['tcb-o1', 'j1', '2025-01-01', '2026-01-05T00:00:00Z', { employee: 'Other', rate: 30, labor_hours: 8 }, OTHER, 'turf'],
  ['tcb-o2', 'j6', '2025-01-01', '2026-11-01T00:00:00Z', { employee: 'Other', rate: 30, labor_hours: 8 }, CO, 'paving'],
  ['tcb-o3', 'j3', '2025-07-01', '2026-11-01T00:00:00Z', { employee: 'Dale', rate: 30, labor_hours: 8 }, OTHER, 'turf'],
];

async function seed() {
  await cleanUp();
  const put = (key, value, at) => db.query(
    `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, $3)`, [key, JSON.stringify(value), at || '2026-11-01T00:00:00Z']);
  await put(`${CO}:fct_projects`, OLD, '2026-03-16T13:30:00Z');
  await put(`${CO}:fct_kiewit_projects`, []);              // an empty old list: none
  // Paving: no old list at all.
  await put(`${CO}:fct_project_j1`, rec('j1', 'Union HS', { 'job-number': '2481', status: 'Complete' }));
  await put(`${CO}:fct_project_j2`, rec('j2', 'Windber Fields'));
  await put(`${CO}:fct_project_j3`, rec('j3', 'Penn Cambria', { 'job-number': '2025-010', status: 'Complete' }));
  await put(`${CO}:fct_project_j4`, rec('j4', 'Hempfield North', { 'job-number': '2025-014', status: 'Complete' }));
  await put(`${CO}:fct_project_j5`, null);                 // deleted, and stays so
  await put(`${CO}:fct_project_j6`, rec('j6', 'Richland', { 'job-number': '2026-001', status: 'Bidding' }));
  await put(`${CO}:fct_project_j7`, rec('j7', 'Somerset', { 'job-number': '2026-002', status: 'Active' }));
  await put(`${CO}:fct_project_j8`, rec('j8', 'Conemaugh', { 'job-number': '2025-020', status: 'Complete' }));
  await put(`${CO}:fct_project_j9`, rec('j9', 'Portage', { 'job-number': '2025-030', status: 'Complete' }));
  // Another company's records of the same ids say nothing here.
  await put(`${OTHER}:fct_projects`, OLD);
  await put(`${OTHER}:fct_project_j1`, rec('j1', 'Not ours'));
  // The nightly copies: Somerset caught deleted on 11-28, and back since; Penn
  // Cambria never; Westmont deleted and still so.
  const snap = (key, value, at) => db.query(
    `INSERT INTO app_data_snapshots (key, taken_at, company_code, value, value_hash, source_updated_at)
     VALUES ($1, $2, $3, $4::jsonb, md5($4::jsonb::text), $2)`, [key, at, key.split(':')[0], JSON.stringify(value)]);
  await snap(`${CO}:fct_project_j7`, rec('j7', 'Somerset', { 'job-number': '2026-002' }), '2026-11-20T08:00:00Z');
  await snap(`${CO}:fct_project_j7`, null, '2026-11-28T08:00:00Z');
  await snap(`${CO}:fct_project_j7`, rec('j7', 'Somerset', { 'job-number': '2026-002' }), '2026-11-29T08:00:00Z');
  await snap(`${CO}:fct_project_j3`, rec('j3', 'Penn Cambria'), '2026-11-20T08:00:00Z');
  await snap(`${CO}:fct_project_j5`, null, '2026-11-25T08:00:00Z');
  const ins = (r, co, division) => {
    const [rowId, proj, date, at, f] = r;
    return db.query(`
      INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, created_at, updated_at,
        employee, equipment, material, cost_code, sub_code, rate, labor_hours, equip_unit_cost, equip_hours,
        equip_total_override, material_cost)
      VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      [rowId, proj, co, division, date, at, f.employee || null, f.equipment || null, f.material || null,
       f.cost_code || 'Turf', f.sub_code || 'Install', f.rate || 0, f.labor_hours || 0, f.equip_unit_cost || 0,
       f.equip_hours || 0, f.equip_total_override == null ? null : f.equip_total_override, f.material_cost || 0]);
  };
  for (const r of DT) await ins(r, CO, 'turf');
  for (const r of DT_ELSEWHERE) await ins(r, r[5], r[6]);
}

async function cleanUp() {
  for (const co of [CO, OTHER]) {
    await db.query(`DELETE FROM app_data WHERE key LIKE $1`, [co + ':%']);
    await db.query(`DELETE FROM app_data_snapshots WHERE key LIKE $1`, [co + ':%']);
    await db.query(`DELETE FROM daily_tracking WHERE company_code = $1`, [co]);
  }
}

const fingerprint = async () => {
  const a = await db.query(`SELECT md5(string_agg(key || value::text || updated_at::text, '|' ORDER BY key)) AS h FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  const d = await db.query(`SELECT md5(string_agg(row_id || project_id || created_at::text || updated_at::text, '|' ORDER BY row_id)) AS h FROM daily_tracking WHERE company_code = $1`, [CO]);
  return a.rows[0].h + '/' + d.rows[0].h;
};

(async () => {
  await db.connect();
  try {
    await seed();
    const before = await fingerprint();

    console.log('\n[a company admin asks]');
    const r = await call('GET', ADMIN);
    assert('answered', r.code === 200 && r.body && r.body.ok, JSON.stringify(r.body).slice(0, 300));
    assert('not cached', r.headers['Cache-Control'] === 'no-store', JSON.stringify(r.headers));
    assert('says when the move had settled', r.body.settledAt === SETTLED_AT, r.body.settledAt);
    const divs = Object.fromEntries((r.body.divisions || []).map(d => [d.division, d]));
    assert('every division they can open, in order', (r.body.divisions || []).map(d => d.division).join() === 'turf,paving,kiewit',
      JSON.stringify((r.body.divisions || []).map(d => d.division)));
    const turf = divs.turf || {};
    assert('Turf: the old list, its jobs and its entries counted', turf.oldList && turf.oldList.jobs === 10 && turf.oldList.entries === 15
      && turf.oldList.savedAt === '2026-03-16T13:30:00.000Z', JSON.stringify(turf.oldList));
    assert('Turf: when its entries first moved', turf.movedAt === '2026-03-16T16:00:00.000Z', turf.movedAt);
    assert('Paving: never had an old list, so nothing to find', divs.paving && divs.paving.oldList === null
      && !divs.paving.jobs.length && !divs.paving.entries.length && !divs.paving.unknown.length, JSON.stringify(divs.paving));
    assert('Kiewit: an empty old list is none either', divs.kiewit && divs.kiewit.oldList === null, JSON.stringify(divs.kiewit));

    console.log('\n[jobs that came back after being deleted]');
    const jobs = turf.jobs || [];
    assert('Union HS, Somerset and Windber Fields — the latest back first', jobs.map(j => j.name).join() === 'Union HS,Somerset,Windber Fields',
      JSON.stringify(jobs.map(j => j.name)));
    const uhs = jobs.find(j => j.id === 'j1') || {};
    const uhsCost = 30 * 8 + 30 * 8 + 90 * 5;
    assert('Union HS: all three March entries back at once, on 12-03', uhs.allBack === true && uhs.entries === 3
      && uhs.backAt === '2026-12-03T10:00:00.000Z' && uhs.jobNumber === '2481' && uhs.status === 'Complete', JSON.stringify(uhs));
    assert('  with what they cost and their labor hours', uhs.cost === uhsCost && uhs.laborHours === 16, JSON.stringify(uhs));
    assert('  another company\'s older entry on the same job id does not count against it', uhs.allBack === true, JSON.stringify(uhs));
    assert('  no backup caught it deleted', uhs.deletedSeenAt === null, JSON.stringify(uhs));
    const wf = jobs.find(j => j.id === 'j2') || {};
    assert('Windber Fields: back on 11-20; an equipment total typed in is taken as it is',
      wf.allBack === true && wf.entries === 2 && wf.backAt === '2026-11-20T14:00:00.000Z' && wf.cost === 30 * 8 * 2 + 250, JSON.stringify(wf));
    const som = jobs.find(j => j.id === 'j7') || {};
    assert('Somerset (no entries to show it): the backup of 11-28 caught it deleted', som.deletedSeenAt === '2026-11-28T08:00:00.000Z'
      && som.allBack === false && som.entries === 0 && som.backAt === null, JSON.stringify(som));

    console.log('\n[entries that came back on jobs kept]');
    const ents = turf.entries || [];
    assert('Conemaugh and Hempfield North, by name', ents.map(e => e.name).join() === 'Conemaugh,Hempfield North', JSON.stringify(ents.map(e => e.name)));
    const hn = ents.find(e => e.id === 'j4') || {};
    const h2 = (hn.rows || [])[0] || {};
    assert('Hempfield North: the one entry put back, with its cost', hn.count === 1 && hn.rows.length === 1 && hn.cost === 30 * 6 + 400
      && hn.laborHours === 6, JSON.stringify(hn));
    assert('  the entry: its work date, when it went back, who and what', h2.rowId === 'tcb-h2' && h2.date === '2025-06-12'
      && h2.putBackAt === '2026-10-05T09:00:00.000Z' && h2.employee === 'Ray' && h2.material === 'Sod' && h2.costCode === 'Turf'
      && h2.laborHours === 6 && h2.cost === 580, JSON.stringify(h2));
    assert('  and the entry the same work was keyed again as — counted twice', h2.twin && h2.twin.rowId === 'tcb-h2b'
      && h2.twin.addedAt === '2026-05-10T08:00:00.000Z', JSON.stringify(h2.twin));
    const cm = ents.find(e => e.id === 'j8') || {};
    assert('Conemaugh: both March entries back; its own May entry, kept all along, says the job was never deleted',
      cm.count === 2 && (cm.rows || []).map(x => x.rowId).join() === 'tcb-c1,tcb-c2' && !jobs.some(j => j.id === 'j8'), JSON.stringify(cm));
    assert('  no twin where there is none', (cm.rows || []).every(x => x.twin === null), JSON.stringify(cm.rows));

    console.log('\n[can\'t tell]');
    assert('Richland: on the old list, no entries at all (another division\'s entry on its id aside)',
      (turf.unknown || []).map(j => j.name).join() === 'Richland' && turf.unknown[0].jobNumber === '2026-001' && turf.unknown[0].status === 'Bidding',
      JSON.stringify(turf.unknown));

    console.log('\n[not listed]');
    const listed = new Set([...jobs, ...ents, ...(turf.unknown || [])].map(j => j.id));
    assert('Penn Cambria, left alone (moved in March)', !listed.has('j3'), JSON.stringify([...listed]));
    assert('Westmont, deleted and still deleted', !listed.has('j5'));
    assert('Portage, whose entry went in with the 03-31 pass', !listed.has('j9'));
    assert('Ebensburg, with no record of its own', !listed.has('j10'));
    assert('truncated: no', turf.truncated === false);

    console.log('\n[read only]');
    assert('nothing it read was changed', (await fingerprint()) === before);

    console.log('\n[who may ask]');
    const pf = await call('GET', PLATFORM);
    assert('a platform admin: every division', pf.code === 200 && pf.body.divisions.map(d => d.division).join() === 'turf,paving,kiewit', JSON.stringify(pf.body).slice(0, 200));
    const np = await call('GET', NO_PAVE);
    assert('a company admin without Paving: Paving left out', np.code === 200 && np.body.divisions.map(d => d.division).join() === 'turf,kiewit',
      JSON.stringify(np.body.divisions && np.body.divisions.map(d => d.division)));
    const full = await call('GET', FULL);
    assert('full access, not admin: refused', full.code === 403 && /admin/i.test(full.body.error), JSON.stringify(full));
    const da = await call('GET', DIV_ADMIN);
    assert('a division admin who is not a company admin: refused (the Users tab\'s rule)', da.code === 403, JSON.stringify(da));
    const anon = await call('GET', null);
    assert('signed out: refused', anon.code === 401, JSON.stringify(anon));
    const post = await call('POST', ADMIN);
    assert('only GET', post.code === 405, JSON.stringify(post));

    // Archive Job (tracker.html) takes a job off the job list, its entries
    // kept so its production rates count in Cost Tracking. Archiving one that
    // came back whole is choosing to keep it: not listed. Entries that came
    // back on a kept job still count there, so they are, marked archived.
    console.log('\n[archived jobs]');
    {
      const archive = id => db.query(
        `UPDATE app_data SET value = value || '{"archived": true, "archivedAt": "2026-12-03T15:00:00.000Z"}'::jsonb WHERE key = $1`,
        [`${CO}:fct_project_${id}`]);
      for (const id of ['j1', 'j7', 'j4', 'j6']) await archive(id);
      const a = await call('GET', ADMIN);
      const t = ((a.body && a.body.divisions) || []).find(d => d.division === 'turf') || {};
      const ids = list => (list || []).map(j => j.id);
      assert('answered', a.code === 200 && a.body.ok, JSON.stringify(a.body).slice(0, 300));
      assert('a job that came back whole, archived: not listed (Union HS); nor one a backup caught deleted (Somerset)',
        !ids(t.jobs).includes('j1') && !ids(t.jobs).includes('j7') && ids(t.jobs).join() === 'j2', JSON.stringify(ids(t.jobs)));
      const hnA = (t.entries || []).find(e => e.id === 'j4') || {};
      assert('entries that came back on a job since archived: still listed, marked archived (Hempfield North)',
        hnA.archived === true && hnA.count === 1 && (hnA.rows || []).map(x => x.rowId).join() === 'tcb-h2', JSON.stringify(hnA));
      assert('  a job not archived is not marked (Conemaugh)', ((t.entries || []).find(e => e.id === 'j8') || {}).archived === false,
        JSON.stringify(t.entries && t.entries.map(e => [e.id, e.archived])));
      assert('a can\'t-tell job, archived: not listed (Richland)', !ids(t.unknown).includes('j6') && !(t.unknown || []).length, JSON.stringify(ids(t.unknown)));
    }

    console.log('\n[the cost of an entry, as the page works it out]');
    assert('labor, plus equipment as unit cost × hours, plus material', entryCost({ rate: '30', labor_hours: '8', equip_unit_cost: '90', equip_hours: '2', material_cost: '15.5' }) === 240 + 180 + 15.5);
    assert('an equipment total typed in is taken, not multiplied again', entryCost({ equip_total_override: '250', equip_unit_cost: '90', equip_hours: '5' }) === 250);
    assert('a zero total falls back to unit cost × hours, as calcDaily\'s ||', entryCost({ equip_total_override: '0', equip_unit_cost: '90', equip_hours: '5' }) === 450);

    console.log('\n[a company with nothing to find]');
    await cleanUp();
    const none = await call('GET', ADMIN);
    assert('answered with nothing in any division', none.code === 200 && none.body.divisions.every(d => d.oldList === null && !d.jobs.length && !d.entries.length && !d.unknown.length),
      JSON.stringify(none.body));
  } finally {
    await cleanUp().catch(() => {});
    await db.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
