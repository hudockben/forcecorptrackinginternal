#!/usr/bin/env node
'use strict';
/**
 * The rate refresh prices a split row the way its approval did, over a real
 * PostgreSQL.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-refresh-rates-routed-sql.js
 *      (defaults to postgres://fct_test_user:test@localhost/fct_test)
 *
 * Set the database up first — auth-schema.sql THEN neon-schema.sql, the same
 * order scripts/run-schema.js uses.
 *
 * DESTRUCTIVE: truncates timesheet_entries, daily_tracking, timesheet_audit_log
 * and app_data. It refuses to run against a database whose name doesn't look
 * like a test database.
 *
 * Payroll can send part of a day to another job — on the man's own division or
 * on another one. The approval prices each such row off the job it was SENT
 * to: that job's prevailing-wage flag, under that division's job records. The
 * rate refresh (POST ?action=refresh-rates, and the ?unpriced=1 blank fill a
 * division tab runs when Manage Lists closes) re-prices those rows in place,
 * and it read the flag off the DAY's own job instead — under the division the
 * row was sent to. So the refresh undid the approval:
 *
 *   - a turf day with five hours sent onto a prevailing-wage Kiewit Mansio job
 *     was approved at Mansio's prevailing $67, and every refresh after that
 *     dropped it to the standard $41 (fct_mansio_project_<turf job> is no job
 *     at all, so it read as standard);
 *   - a day on a prevailing-wage job with hours sent to a standard job on the
 *     same division put the premium back onto them;
 *   - and where the other division happened to have a job of the same number
 *     on prevailing wage, a standard row took that job's premium.
 *
 * It also looked the man up on the destination's list only. The approval falls
 * back to his own division's list when he is not on the destination's — a turf
 * hand lent to Mansio for the afternoon is priced from turf's — and the refresh
 * reported that same man as "not on the list", left his row as it was, and
 * could never fill it if it had posted at $0. Nor could turf's tab, whose list
 * prices that row: its blank fill only ever looked at turf's own rows.
 *
 * Every figure is seeded differently per division, so each assertion only
 * passes when the rate came from the right job and the right list.
 */

const path   = require('path');
const Module = require('module');
const { Client } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';

// This truncates. Make it hard to point at something real by accident.
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  console.error('This script truncates tables. Point PG_TEST_URL at a scratch database.');
  process.exit(1);
}

const client = new Client({ connectionString: URL });

// neon-serverless' tagged template, backed by pg: same contract (a Promise of
// the row array), so the handler cannot tell the difference.
function makeSql(c) {
  return (strings, ...values) => {
    let text = '';
    strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    return c.query(text, values).then(r => r.rows);
  };
}

// The REAL api/lib/auth.js with only requireAuth replaced, so who may approve
// is decided by the permission code the server runs.
let AUTH = null;
const realAuthPath = path.resolve(__dirname, '..', 'api', 'lib', 'auth.js');
const origLoad = Module._load;
Module._load = function (request, parent) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(client) };
  if (request === './lib/auth' && parent && /timesheet-entries\.js$/.test(parent.filename || '')) {
    const real = origLoad.call(this, realAuthPath, parent);
    return Object.assign({}, real, { requireAuth: () => AUTH });
  }
  return origLoad.apply(this, arguments);
};

const handler = require(path.resolve(__dirname, '..', 'api', 'timesheet-entries.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

const field = (userId, username) => ({ companyCode: 'FCT', userId, username, divisionRoles: { timesheet: 'level1' } });
const ALLEN = field(7, 'strickallen');   // on every division's list
const DANA  = field(8, 'lentdana');      // on turf's list only
const GUS   = field(9, 'ghostgus');      // on nobody's list
const ADMIN = { companyCode: 'FCT', userId: 42, username: 'office', divisionRoles: { timesheet: 'level1', payroll: 'level3' } };

async function call(method, query, body, auth) {
  AUTH = auth;
  const res = {
    statusCode: 200, body: null,
    setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; },
  };
  await handler({ method, query: query || {}, body: body || {} }, res);
  return res;
}

const q = (t, v) => client.query(t, v);
const put = (key, value) => q(
  `INSERT INTO app_data (key, value) VALUES ($1, $2)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  [key, JSON.stringify(value)]);

const man = (name, jobClass, standard, prevailing) =>
  ({ name, job_class: jobClass, non_prevailing_rate: standard, prevailing_rate: prevailing });

// Each division's list at a given set of figures. Dana is on turf's alone.
async function putLists(r) {
  await put('FCT:fct_lists', { employees: [
    man('Allen Strick', 'Turf Laborer', r.turfAllen[0], r.turfAllen[1]),
    man('Dana Lent',    'Turf Laborer', r.turfDana[0],  r.turfDana[1]),
  ], equipment: [] });
  await put('FCT:fct_paving_lists', { employees: [
    man('Allen Strick', 'Paving Operator', r.pavingAllen[0], r.pavingAllen[1]),
  ], equipment: [] });
  await put('FCT:fct_mansio_lists', { employees: [
    man('Allen Strick', 'Mansio Operator', r.mansioAllen[0], r.mansioAllen[1]),
  ], equipment: [] });
}

const RATES = {
  turfAllen: [22, 31], turfDana: [25, 35], pavingAllen: [30, 52], mansioAllen: [41, 67],
};
const RAISED = {
  turfAllen: [24, 33], turfDana: [27, 38], pavingAllen: [32, 55], mansioAllen: [44, 72],
};

async function seed() {
  await q(`TRUNCATE daily_tracking, timesheet_entries, timesheet_audit_log, app_data RESTART IDENTITY CASCADE`);
  await q(`DELETE FROM users WHERE id IN (7, 8, 9, 42)`);
  await q(`INSERT INTO companies (code, name) VALUES ('FCT','Force Corp') ON CONFLICT (code) DO NOTHING`);
  await q(`INSERT INTO users (id, company_code, username, password_hash, role)
           VALUES (7,'FCT','strickallen','x','level1'), (8,'FCT','lentdana','x','level1'),
                  (9,'FCT','ghostgus','x','level1'),    (42,'FCT','office','x','admin')`);

  // Turf: T7 is a standard job, P1 a prevailing-wage one.
  await put('FCT:fct_project_T7', { name: 'Hempfield Fields', prevailing_wage: false });
  await put('FCT:fct_project_P1', { name: 'County Park',      prevailing_wage: true });
  // Mansio: M100 is prevailing wage, and there is no Mansio job T7 or P1.
  await put('FCT:fct_mansio_project_M100', { name: 'Mansio Plant', prevailing_wage: true });
  // Paving: V5 is standard — and paving has a prevailing-wage job that shares
  // the turf job's number, which is the one the old refresh read.
  await put('FCT:fct_paving_project_V5', { name: 'Route 30 Overlay', prevailing_wage: false });
  await put('FCT:fct_paving_project_T7', { name: 'Paving namesake',  prevailing_wage: true });
}

// 07:00–16:30 is 9.5 gross; the lunch answer takes 30 minutes off, so the
// server lands on 9.00 work + 1.00 travel = 10 hours to split.
const day = (date, jobId, jobLabel) => ({
  entry_type: 'daily', work_date: date, division: 'turf',
  job_id: jobId, job_label: jobLabel,
  start_time: '07:00', end_time: '16:30', lunch_break: true, operated_equipment: false,
  travel_to_site_hours: '0.5', travel_to_shop_hours: '0.5',
  supervisor_id: 3, supervisor_name: 'Steve Travis', notes: '',
});

const work   = (hours, dest) => Object.assign(
  { cost_code: '02-100', sub_code: 'A', quantity: 0, equipment: '', labor_hours: hours, equip_hours: 0, is_travel: false },
  dest ? { dest } : null);
const travel = hours =>
  ({ cost_code: '02-900', sub_code: '', quantity: 0, equipment: '', labor_hours: hours, equip_hours: 0, is_travel: true });

const TO_MANSIO = { division: 'mansio', job_id: 'M100', job_label: 'Mansio Plant' };
const TO_T7     = { division: 'turf',   job_id: 'T7',   job_label: 'Hempfield Fields' };
const TO_PAVING = { division: 'paving', job_id: 'V5',   job_label: 'Route 30 Overlay' };

// File, submit and approve one day with the given split. Returns its id.
async function approvedDay(who, entry, split) {
  const created = await call('POST', {}, entry, who);
  const id = created.body && created.body.entry && created.body.entry.id;
  if (!id) throw new Error(`could not file ${entry.work_date}: ${JSON.stringify(created.body)}`);
  const sub = await call('POST', { action: 'submit', id }, {}, who);
  if (sub.statusCode !== 200) throw new Error(`could not submit ${id}: ${JSON.stringify(sub.body)}`);
  const appr = await call('POST', { action: 'approve', id }, { split }, ADMIN);
  if (!(appr.statusCode === 200 && appr.body.entry && appr.body.entry.status === 'approved')) {
    throw new Error(`could not approve ${id}: ${appr.statusCode} ${JSON.stringify(appr.body)}`);
  }
  return id;
}

const rowsOf = async id => (await q(
  `SELECT * FROM daily_tracking WHERE timesheet_entry_id = $1 ORDER BY row_id`, [id])).rows;
// The day's rows, as [division, job, travel?, rate] — what each assertion reads.
const priced = rows => rows.map(r =>
  `${r.division}/${r.project_id}${r.field_type === 'Travel' ? '/travel' : ''}=${Number(r.rate)}`).sort();
const refresh = query => call('POST', Object.assign({ action: 'refresh-rates' }, query), {}, ADMIN);

async function run() {
  await client.connect();
  await seed();

  // ── Approved before two rates were on the lists: these rows post at $0 ──
  // Dana's turf rate, for E and G — every row of hers, the one lent to Mansio
  // too, since turf's list is what prices her. Allen's Mansio rate, for H —
  // only the row sent to Mansio, since Mansio's list is what prices that one.
  await putLists(Object.assign({}, RATES, { turfDana: [0, 0], mansioAllen: [0, 0] }));
  const dayE = await approvedDay(DANA, day('2026-08-07', 'T7', 'Hempfield Fields'),
    [work(4), work(5, TO_MANSIO), travel(1)]);
  const dayH = await approvedDay(ALLEN, day('2026-08-08', 'T7', 'Hempfield Fields'),
    [work(4), work(5, TO_MANSIO), travel(1)]);
  const dayG = await approvedDay(DANA, day('2026-08-09', 'T7', 'Hempfield Fields'),
    [work(4), work(5, TO_MANSIO), travel(1)]);
  await putLists(RATES);

  // ── The days, approved at today's rates ──────────────────────────────────
  const dayA = await approvedDay(ALLEN, day('2026-08-03', 'T7', 'Hempfield Fields'),
    [work(4), work(5, TO_MANSIO), travel(1)]);
  const dayB = await approvedDay(ALLEN, day('2026-08-04', 'P1', 'County Park'),
    [work(5), work(4, TO_T7), travel(1)]);
  const dayC = await approvedDay(ALLEN, day('2026-08-05', 'T7', 'Hempfield Fields'),
    [work(5), work(4, TO_PAVING), travel(1)]);
  const dayD = await approvedDay(DANA, day('2026-08-06', 'T7', 'Hempfield Fields'),
    [work(4), work(5, TO_MANSIO), travel(1)]);
  const dayF = await approvedDay(GUS, day('2026-08-12', 'T7', 'Hempfield Fields'),
    [work(4), work(5, TO_MANSIO), travel(1)]);

  console.log('\n[the approval prices each row off the job it was sent to]');
  const approvedAs = {
    A: priced(await rowsOf(dayA)), B: priced(await rowsOf(dayB)),
    C: priced(await rowsOf(dayC)), D: priced(await rowsOf(dayD)),
  };
  assert('a turf day sending five hours to prevailing-wage Mansio M100: that row at Mansio\'s prevailing $67',
    JSON.stringify(approvedAs.A) === JSON.stringify(['mansio/M100=67', 'turf/T7/travel=22', 'turf/T7=22']),
    JSON.stringify(approvedAs.A));
  assert('a day on prevailing-wage P1 sending four hours to standard T7: those at turf\'s standard $22',
    JSON.stringify(approvedAs.B) === JSON.stringify(['turf/P1/travel=22', 'turf/P1=31', 'turf/T7=22']),
    JSON.stringify(approvedAs.B));
  assert('a day sending four hours to standard paving V5: those at paving\'s standard $30',
    JSON.stringify(approvedAs.C) === JSON.stringify(['paving/V5=30', 'turf/T7/travel=22', 'turf/T7=22']),
    JSON.stringify(approvedAs.C));
  assert('Dana, on turf\'s list only, lent to M100: priced from turf\'s list at her prevailing $35',
    JSON.stringify(approvedAs.D) === JSON.stringify(['mansio/M100=35', 'turf/T7/travel=25', 'turf/T7=25']),
    JSON.stringify(approvedAs.D));

  // ── A refresh with nothing changed must change nothing ───────────────────
  console.log('\n[a refresh straight after approval leaves every row as approved]');
  const same = await refresh({ from: '2026-08-03', to: '2026-08-06' });
  assert('refresh ran', same.statusCode === 200 && same.body.ok, JSON.stringify(same.body));
  assert('it updated no row — every one was already priced right',
    same.body && same.body.updated === 0, same.body && String(same.body.updated));
  assert('the Mansio row keeps its prevailing $67 (it used to drop to the standard $41)',
    JSON.stringify(priced(await rowsOf(dayA))) === JSON.stringify(approvedAs.A),
    JSON.stringify(priced(await rowsOf(dayA))));
  assert('the hours sent to standard T7 keep $22 (they used to take P1\'s premium, $31)',
    JSON.stringify(priced(await rowsOf(dayB))) === JSON.stringify(approvedAs.B),
    JSON.stringify(priced(await rowsOf(dayB))));
  assert('the paving row keeps $30 (it used to read paving\'s own job T7 and take $52)',
    JSON.stringify(priced(await rowsOf(dayC))) === JSON.stringify(approvedAs.C),
    JSON.stringify(priced(await rowsOf(dayC))));
  assert('nobody is reported missing from a list — Dana is found on turf\'s, as the approval found her',
    same.body && Array.isArray(same.body.unresolved) && same.body.unresolved.length === 0,
    JSON.stringify(same.body && same.body.unresolved));

  // ── New rates: each row moves to the new rate of its own job's kind ──────
  console.log('\n[after a raise, each row takes the new rate its own job pays]');
  await putLists(RAISED);
  const raised = await refresh({ from: '2026-08-03', to: '2026-08-06' });
  assert('refresh ran', raised.statusCode === 200 && raised.body.ok, JSON.stringify(raised.body));
  const a2 = priced(await rowsOf(dayA));
  const b2 = priced(await rowsOf(dayB));
  const c2 = priced(await rowsOf(dayC));
  const d2 = priced(await rowsOf(dayD));
  assert('the Mansio row takes Mansio\'s new prevailing $72, not its new standard $44',
    a2.includes('mansio/M100=72'), JSON.stringify(a2));
  assert('  and the rows that stayed on standard T7 take turf\'s new standard $24',
    a2.includes('turf/T7=24') && a2.includes('turf/T7/travel=24'), JSON.stringify(a2));
  assert('the hours sent to standard T7 take $24, and P1\'s own hours its new prevailing $33',
    b2.includes('turf/T7=24') && b2.includes('turf/P1=33'), JSON.stringify(b2));
  assert('the paving row takes paving\'s new standard $32, not its prevailing $55',
    c2.includes('paving/V5=32'), JSON.stringify(c2));
  assert('Dana\'s Mansio row takes her new turf prevailing $38 instead of being left at $35',
    d2.includes('mansio/M100=38') && d2.includes('turf/T7=27'), JSON.stringify(d2));
  assert('and she is still not reported missing',
    raised.body && Array.isArray(raised.body.unresolved) && raised.body.unresolved.length === 0,
    JSON.stringify(raised.body && raised.body.unresolved));

  // ── The blank fill a division tab runs when Manage Lists closes ──────────
  // Lists are at RAISED from here: Dana 27 / 38 on turf, Allen 44 / 72 on Mansio.
  console.log('\n[turf\'s blank fill prices every row turf\'s list prices — the one lent to Mansio too]');
  assert('E posted at $0 throughout, and H\'s row on Mansio at $0',
    (await rowsOf(dayE)).every(r => Number(r.rate) === 0)
    && Number(((await rowsOf(dayH)).find(r => r.division === 'mansio') || {}).rate) === 0,
    JSON.stringify([priced(await rowsOf(dayE)), priced(await rowsOf(dayH))]));
  const turfFill = await refresh({ unpriced: '1', division: 'turf', from: '2026-08-07', to: '2026-08-08' });
  assert('the fill ran', turfFill.statusCode === 200 && turfFill.body.ok, JSON.stringify(turfFill.body));
  const e2 = priced(await rowsOf(dayE));
  assert('Dana\'s day on turf takes her new standard $27, and her row lent to Mansio her prevailing $38 — '
    + 'M100 is prevailing wage, and turf\'s list is the one that prices her',
    JSON.stringify(e2) === JSON.stringify(['mansio/M100=38', 'turf/T7/travel=27', 'turf/T7=27']),
    JSON.stringify(e2));
  const lentE = (await rowsOf(dayE)).find(r => r.division === 'mansio');
  assert('  with her name and job class off turf\'s list',
    lentE && lentE.employee === 'Dana Lent' && lentE.job_class === 'Turf Laborer',
    lentE && JSON.stringify([lentE.employee, lentE.job_class]));
  const h2 = (await rowsOf(dayH)).find(r => r.division === 'mansio');
  assert('Allen\'s row on Mansio stays at $0 — Mansio\'s list prices him, so it is Mansio\'s fill, not turf\'s',
    h2 && Number(h2.rate) === 0, h2 && String(h2.rate));
  assert('  and turf\'s fill names nobody as missing — that row is not turf\'s to answer for',
    Array.isArray(turfFill.body.unresolved) && turfFill.body.unresolved.length === 0,
    JSON.stringify(turfFill.body.unresolved));
  assert('three rows filled, all of them Dana\'s', turfFill.body.updated === 3, String(turfFill.body.updated));

  console.log('\n[Mansio\'s blank fill prices its own $0 rows, off whichever list prices each man]');
  const mansioFill = await refresh({ unpriced: '1', division: 'mansio', from: '2026-08-08', to: '2026-08-09' });
  assert('the fill ran', mansioFill.statusCode === 200 && mansioFill.body.ok, JSON.stringify(mansioFill.body));
  const h3 = (await rowsOf(dayH)).find(r => r.division === 'mansio');
  assert('Allen\'s row on Mansio takes Mansio\'s prevailing $72, off M100 — not its standard $44',
    h3 && Number(h3.rate) === 72, h3 && String(h3.rate));
  const g3 = (await rowsOf(dayG)).find(r => r.division === 'mansio');
  assert('Dana\'s row on Mansio takes her turf prevailing $38 — she is on turf\'s list, not Mansio\'s',
    g3 && Number(g3.rate) === 38, g3 && String(g3.rate));
  assert('  and her rows on turf stay at $0 for turf\'s own fill — Mansio\'s does not reach them',
    (await rowsOf(dayG)).filter(r => r.division === 'turf').every(r => Number(r.rate) === 0),
    JSON.stringify(priced(await rowsOf(dayG))));
  assert('  and nobody is reported missing', Array.isArray(mansioFill.body.unresolved)
    && mansioFill.body.unresolved.length === 0, JSON.stringify(mansioFill.body.unresolved));

  // ── Somebody on no list is still reported, under the division searched ──
  console.log('\n[a man on nobody\'s list is still reported, not priced]');
  const ghost = await refresh({ from: '2026-08-12', to: '2026-08-12' });
  assert('refresh ran', ghost.statusCode === 200 && ghost.body.ok, JSON.stringify(ghost.body));
  const missing = (ghost.body && ghost.body.unresolved) || [];
  assert('Gus is reported on Mansio (one row) and on turf (two rows)',
    missing.some(u => u.username === 'ghostgus' && u.division === 'mansio' && u.rows === 1)
    && missing.some(u => u.username === 'ghostgus' && u.division === 'turf' && u.rows === 2),
    JSON.stringify(missing));
  assert('  with Mansio\'s list shown, so the office can see he is not on it',
    ghost.body && ghost.body.rosters && Array.isArray(ghost.body.rosters.mansio)
    && ghost.body.rosters.mansio.includes('Allen Strick'),
    JSON.stringify(ghost.body && ghost.body.rosters));
  assert('  and his rows are left as approved',
    (await rowsOf(dayF)).every(r => Number(r.rate) === 0), JSON.stringify(priced(await rowsOf(dayF))));

  console.log(`\n${passed} passed, ${failed} failed`);
  await client.end();
  process.exit(failed ? 1 : 0);
}

run().catch(async err => {
  console.error(err);
  try { await client.end(); } catch (_) { /* already closed */ }
  process.exit(1);
});
