#!/usr/bin/env node
'use strict';
/**
 * The phone days review list, against a real Postgres: the real
 * api/daily-rows.js and api/lib/qty-review.js, real sign-in tokens.
 *
 * Days stored before the phone Daily Entry fix hold a code block's quantity
 * on every crew member's row (a crew of 3 putting down 100 SY stored 300).
 * Level 3 and admin of the division see them listed and fix each one with a
 * confirm: the quantity stays on the row the form put first, the others get
 * 0, only if every row still holds what the list showed, all in one
 * statement; whoever fixed it may Undo it for 24 hours.
 *
 *   A  who: level 3 and admin of THAT division (and a platform admin) see
 *      the list and may fix and undo; level 1, level 2 and sales are 403,
 *      nothing read or changed; a level 3 elsewhere is level 2 here; the
 *      division in the query only; a division with no job pages: 400
 *   B  what the list says: the day's rows by name, hours and quantity, the
 *      row that keeps it, the job's Running Qty for the code as stored, after
 *      this day and with every listed day fixed, the unit; no money; this
 *      division and company only
 *   C  days it must find: a day 100 / 100 / 0 (an old tab's edit put the copy
 *      back), 0 / 100 / 100, rows the write-ahead log sent again later (their
 *      own created_at), a submit's ids a few ms apart (the old form's one
 *      loop), a row whose hours were edited, two blocks on one code (two
 *      days), codes written differently that the pages read as one
 *   D  days it must leave alone: the Daily Tracking grid's rows, payroll's,
 *      two separate entries of the same day, a crew of one, other dates or
 *      codes, a material or order row, a machine's row, an archived job, a
 *      job no longer on the list, quantity 0
 *   E  the fix: 100 / 0 / 0, the 0s stamped later so the live rows feed
 *      brings them (another login's feed read shows them), the kept row not
 *      written, a receipt naming who, the server log naming no one; refused
 *      with nothing changed when a row was deleted, edited, joined by another
 *      row, or keeps it on another row; the same request sent again is
 *      answered from its receipt; a page's own edit afterwards is a 200
 *   F  one statement: a row changed between the list's check and the write
 *      (the hook), and a row held by another transaction that changes it
 *      before letting go: nothing changed at all
 *   G  the Undo: the quantities back, only by whoever fixed it, within 24
 *      hours, only where no row changed since; twice is said so; offered in
 *      the list until undone
 *   H  the list is bounded: 100 days and "N more"; the open job's first
 *   I  the review's findings: two crews' saves 300 ms apart are two submits
 *      (neither crew's quantity set to 0 for the other's); two blocks on one
 *      code fixed one after the other, as listed; a row corrected by hand to
 *      another figure is left out; a row with no employee is left out; a
 *      delete landing on a listed row refuses the fix; an account made again
 *      under the same name cannot undo; past the 20,000-row read no day is
 *      listed cut short; a read failing after the fix is stored still
 *      answers what was done; a lasting record names who fixed it after the
 *      receipts' sweep
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db>_test node scripts/test-qty-review-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes companies of its own. Invented names only.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'qty-review-test-secret';

const CO = 'QAQTYREV', CO2 = 'QAQTYREV2';
const pool = new Pool({ connectionString: URL, max: 8 });
// A connection lost right after a write: once a statement matching `after`
// has run, every statement fails until `armed` is cleared.
const FAULT = { after: null, armed: false, failed: 0 };
const shimSql = async (strings, ...values) => {
  let text = '', params = values;
  if (typeof strings === 'string') { text = strings; params = values[0] || []; }
  else strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  if (FAULT.armed) { FAULT.failed++; throw new Error('Connection terminated unexpectedly'); }
  const rows = (await pool.query(text, params)).rows;
  if (FAULT.after && FAULT.after.test(text)) { FAULT.after = null; FAULT.armed = true; }
  return rows;
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => shimSql };
  return origLoad.apply(this, arguments);
};

const ROOT = path.resolve(__dirname, '..');
const jwt = require('jsonwebtoken');
let PAGE_REV = '1';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }
const H = { rows: require(path.join(ROOT, 'api/daily-rows.js')) };
const rowOps = require(path.join(ROOT, 'api/lib/daily-row-ops.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : ''}`); }
}
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const J = v => JSON.stringify(v);
const sleep = ms => new Promise(r => setTimeout(r, ms));

let warned = [], inCall = 0;
const REAL_WARN = console.warn, REAL_ERROR = console.error;
async function call(method, query, body, user) {
  const res = {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; },
  };
  const headers = { 'x-fct-page-rev': PAGE_REV, authorization: 'Bearer ' + user.token };
  if (!inCall++) { warned = []; console.warn = (...a) => warned.push(a.join(' ')); console.error = () => {}; }
  try { await H.rows({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res); }
  catch (err) { res.statusCode = 'threw'; res.body = { error: err.message }; }
  finally { if (!--inCall) { console.warn = REAL_WARN; console.error = REAL_ERROR; } }
  return res;
}

// ── People, jobs ─────────────────────────────────────────────────────────
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PRE = { turf: 'fct_', paving: 'fct_paving_', kiewit: 'fct_kiewit_', mansio: 'fct_mansio_' };
const PEOPLE = {
  T1: { turf: 'level1' }, T2: { turf: 'level2' }, T3: { turf: 'level3' }, TA: { turf: 'admin' }, TS: { turf: 'sales' },
  T3B: { turf: 'level3' }, P3: { paving: 'level3' }, P2: { paving: 'level2' }, PS: { paving: 'sales' },
  K3: { kiewit: 'level3' }, K2: { kiewit: 'level2' }, M3: { mansio: 'admin' }, M1: { mansio: 'level1' },
  MIX: { turf: 'level3', paving: 'level2', trucking: 'level3' },
  OTHER: { turf: 'admin' },
  T3X: { turf: 'level3' },
};
const U = {};
const CREW = ['Test Foreman One', 'Test Laborer Two', 'Test Laborer Three'];
const job = (d, w, extra) => Object.assign({ id: 'qr' + w.toLowerCase() + d, 'project-name': 'Sample Field Job ' + w, 'job-number': 'QR-' + w,
  bidItems: [{ id: 'bi1', cost_code: 'Site', sub_code: 'Grade', unit: 'SY', quantity: '1000', unit_cost: '5' },
             { id: 'bi2', cost_code: 'Site', sub_code: 'Seed', unit: 'SF', quantity: '5000', unit_cost: '1' }] }, extra || {});
const JID = (d, w) => 'qr' + w.toLowerCase() + d;
const putKey = (co, key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [co + ':' + key, JSON.stringify(value)]);

async function teardown() {
  for (const co of [CO, CO2]) {
    await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [co]);
    await q(`DELETE FROM timesheet_entries WHERE company_code = $1`, [co]).catch(() => {});
    await q(`DELETE FROM record_tombstones WHERE company_code = $1`, [co]).catch(() => {});
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [co + ':%']);
    await q(`DELETE FROM users WHERE company_code = $1`, [co]);
    await q(`DELETE FROM companies WHERE code = $1`, [co]);
  }
}
async function setup() {
  await teardown();
  for (const co of [CO, CO2]) {
    await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Qty Review Test Co', $2)`, [co, DIVS.concat(['trucking'])]);
  }
  const mk = async (name, roles, co, admin) => {
    const username = ('qa_qrev_' + name).toLowerCase();
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
      VALUES ($1, $2, 'x', 'level1', $3::jsonb, $4) RETURNING id`, [username, co, JSON.stringify(roles), Boolean(admin)]);
    U[name] = { id: row.id, username, token: jwt.sign({ userId: row.id, username, companyCode: co, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  };
  for (const [name, roles] of Object.entries(PEOPLE)) await mk(name, roles, name === 'OTHER' ? CO2 : CO, false);
  await mk('PLAT', {}, CO, true);
  for (const d of DIVS) {
    for (const w of ['A', 'B', 'C']) await putKey(CO, PRE[d] + 'project_' + JID(d, w), job(d, w));
    await putKey(CO, PRE[d] + 'project_' + JID(d, 'R'), job(d, 'R', { archived: true }));
  }
  await putKey(CO2, 'fct_project_' + JID('turf', 'A'), job('turf', 'A'));
}

// ── Rows stored as the old phone form stored them (and as others do) ──────
let SEQ = 0;
/** A uid() id minted at time t (the form's: Date.now() base 36, then random digits). */
const uid = t => t.toString(36) + ('r' + (++SEQ).toString(36) + 'q0z').slice(0, 6);
let T = Date.UTC(2026, 10, 3, 14, 0, 0);
const nextT = () => (T += 3600e3);
/**
 * Rows put in the table directly, as a day stored before the fix lies there.
 * spec: { d, w, date, crew, qty (one or per row), hours, cc, sc, t0, gap (ms
 * between the uid times), ids (own), co, created (per row, s ago), extra }
 */
async function store(spec) {
  const crew = spec.crew || CREW;
  const t0 = spec.t0 || nextT();
  const ids = [];
  for (let i = 0; i < crew.length; i++) {
    const id = spec.ids ? spec.ids[i] : uid(t0 + i * (spec.gap || 1));
    ids.push(id);
    const qty = Array.isArray(spec.qty) ? spec.qty[i] : (spec.qty == null ? 100 : spec.qty);
    const hours = Array.isArray(spec.hours) ? spec.hours[i] : (spec.hours == null ? 8 : spec.hours);
    const extra = Object.assign({}, spec.extra || {}, (spec.extraAt && spec.extraAt[i]) || {});
    const ago = spec.created ? (Array.isArray(spec.created) ? spec.created[i] : spec.created) : 3600 * 24 * 20;
    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code,
        job_class, rate, labor_hours, equipment, equip_unit_cost, equip_hours, material, supplier, po_num, units_purchased, unit_cost,
        material_cost, quantity, num_laborers, timesheet_entry_id, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5::date, '', $6, $7, $8, 'Laborer', 30, $9, $10, 0, 0, $11, $12, $13, $14, $15, $16, $17, $18, $19,
        NOW() - make_interval(secs => $20::int), NOW() - make_interval(secs => $20::int))`,
      [id, spec.pid || JID(spec.d || 'turf', spec.w || 'A'), spec.co || CO, spec.d || 'turf', spec.date || '2026-11-20',
       crew[i], spec.cc == null ? 'Site' : spec.cc, spec.sc == null ? 'Grade' : spec.sc, hours, extra.equipment || null,
       extra.material || null, extra.supplier || null, extra.po_num || null, extra.units_purchased || 0, extra.unit_cost || 0,
       extra.material_cost || 0, qty, extra.num_laborers == null ? null : extra.num_laborers, extra.timesheet_entry_id == null ? null : extra.timesheet_entry_id, ago]);
  }
  return ids;
}
const clear = () => q(`DELETE FROM daily_tracking WHERE company_code = ANY($1)`, [[CO, CO2]])
  .then(() => q(`DELETE FROM record_tombstones WHERE company_code = ANY($1)`, [[CO, CO2]]));
const rowsOf = ids => q(`SELECT row_id, employee, quantity::float8 AS qty, labor_hours::float8 AS hrs,
    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version, updated_at, created_at
  FROM daily_tracking WHERE row_id = ANY($1)`, [ids]).then(rs => ids.map(id => rs.find(r => r.row_id === id) || null));
const qtys = async ids => (await rowsOf(ids)).map(r => (r ? r.qty : null));
const list = (d, user, extra) => call('GET', Object.assign({ division: d, qtyReview: '1' }, extra || {}), undefined, user);
const groupWith = (body, id) => (body && Array.isArray(body.groups) ? body.groups.find(g => g.rows.some(r => r.id === id)) : null);
let RID = 0;
const rid = () => 'qa-qrev-' + (++RID) + '-' + Date.now().toString(36);
const fixBody = (g, over) => Object.assign({ rid: rid(), rows: g.rows.map(r => ({ id: r.id, version: r.version })), keep: g.keep }, over || {});
const fix = (d, body, user) => call('POST', { division: d, action: 'qty-fix' }, body, user);
const undo = (d, body, user) => call('POST', { division: d, action: 'qty-undo' }, body, user);
const MONEY = ['rate', 'equip_unit_cost', 'unit_cost', 'material_cost', 'equip_total_override', 'total_cost', 'labor_cost', 'cost'];
const keysDeep = (v, out = new Set()) => {
  if (Array.isArray(v)) v.forEach(x => keysDeep(x, out));
  else if (v && typeof v === 'object') Object.keys(v).forEach(k => { out.add(k); keysDeep(v[k], out); });
  return out;
};

(async () => {
  await setup();

  // ── A. Who ───────────────────────────────────────────────────────────────
  console.log('\n[A. level 3 and admin of that division only]');
  {
    const ids = await store({ d: 'turf', w: 'A' });
    for (const who of ['T3', 'TA', 'PLAT', 'MIX']) {
      const r = await list('turf', U[who]);
      assert(`${who} (${J(PEOPLE[who] || 'platform admin')}): the list, the day in it`, r.statusCode === 200 && groupWith(r.body, ids[0]), [r.statusCode, r.body]);
    }
    const g = groupWith((await list('turf', U.T3)).body, ids[0]);
    for (const who of ['T1', 'T2', 'TS']) {
      const r = await list('turf', U[who]);
      assert(`${who} (${PEOPLE[who].turf}): 403, nothing listed`, r.statusCode === 403 && !('groups' in (r.body || {})) && /level 3 and admin/.test(r.body.error), r.body);
      const f = await fix('turf', fixBody(g), U[who]);
      assert(`${who}: a fix is 403, nothing changed`, f.statusCode === 403 && J(await qtys(ids)) === J([100, 100, 100]), [f.statusCode, f.body]);
      const un = await undo('turf', { rid: rid(), of: 'qa-none' }, U[who]);
      assert(`${who}: an Undo is 403`, un.statusCode === 403, un.body);
    }
    const mixP = await list('paving', U.MIX);
    assert('level 3 in Turf, level 2 in Paving: Paving\'s list is 403 (the level in that division, not the account\'s)', mixP.statusCode === 403, mixP.body);
    const p3t = await list('turf', U.P3);
    assert('level 3 in Paving only: Turf\'s list is 403 (no access there)', p3t.statusCode === 403, p3t.body);
    for (const [who, d] of [['P2', 'paving'], ['PS', 'paving'], ['K2', 'kiewit'], ['M1', 'mansio']]) {
      const r = await list(d, U[who]);
      assert(`${who} in ${d}: 403`, r.statusCode === 403, r.body);
    }
    for (const [who, d] of [['P3', 'paving'], ['K3', 'kiewit'], ['M3', 'mansio']]) {
      const r = await list(d, U[who]);
      assert(`${who} in ${d}: 200`, r.statusCode === 200 && Array.isArray(r.body.groups), r.body);
    }
    const noDiv = await call('GET', { qtyReview: '1' }, { division: 'turf' }, U.T3);
    assert('the division sent only in the body: 400, nothing listed', noDiv.statusCode === 400 && !('groups' in noDiv.body), noDiv.body);
    const truck = await list('trucking', U.MIX);
    assert('a division with no job pages (Trucking, level 3 there): 400', truck.statusCode === 400, truck.body);
    const fixTruck = await fix('trucking', fixBody(g), U.MIX);
    assert('  and a fix there: 400, nothing changed', fixTruck.statusCode === 400 && J(await qtys(ids)) === J([100, 100, 100]), fixTruck.body);
    const other = await list('turf', U.OTHER);
    assert('another company\'s admin: its own list, without this company\'s day', other.statusCode === 200 && !groupWith(other.body, ids[0]), other.body);
    const otherFix = await fix('turf', fixBody(g), U.OTHER);
    assert('  and its fix of this company\'s rows: refused, nothing changed', otherFix.statusCode === 409 && J(await qtys(ids)) === J([100, 100, 100]), otherFix.body);
    const p3f = await fix('paving', fixBody(g), U.P3);
    assert('a Paving level 3 naming Turf\'s rows in Paving: refused (not found there), nothing changed', p3f.statusCode === 409 && J(await qtys(ids)) === J([100, 100, 100]), p3f.body);
    await clear();
  }

  // ── B. What the list says ────────────────────────────────────────────────
  console.log('\n[B. what the list says]');
  {
    const day = await store({ d: 'turf', w: 'A', date: '2026-11-20' });
    const day2 = await store({ d: 'turf', w: 'A', date: '2026-11-21' });
    // The Daily Tracking grid's own day: numeric ids, the quantity on one row.
    const grid = ['1764000000001.11', '1764000000002.22', '1764000000003.33'];
    await store({ d: 'turf', w: 'A', date: '2026-11-22', ids: grid, qty: [100, 0, 0] });
    // Paving's own copied day, and another company's.
    const pav = await store({ d: 'paving', w: 'A' });
    const co2 = await store({ d: 'turf', w: 'A', co: CO2 });
    const r = await list('turf', U.T3);
    const g = groupWith(r.body, day[0]);
    assert('two copied days of job A listed, nothing else', r.statusCode === 200 && r.body.total === 2 && r.body.groups.length === 2 && r.body.more === 0, r.body);
    assert('  each row by name, hours and quantity, in the form\'s order',
      g && J(g.rows.map(x => [x.employee, x.hours, x.quantity])) === J([[CREW[0], 8, 100], [CREW[1], 8, 100], [CREW[2], 8, 100]]), g);
    assert('  the quantity kept on Test Foreman One\'s row (the form\'s first)', g && g.keep === day[0] && g.key === day[0], g);
    assert('  the job, date, codes and unit', g && g.job.name === 'Sample Field Job A' && g.job.number === 'QR-A' && g.date === '2026-11-20'
      && g.costCode === 'Site' && g.subCode === 'Grade' && g.unit === 'SY' && g.quantity === 100 && g.projectId === JID('turf', 'A'), g);
    assert('  Running Qty for Site / Grade: stored 700, 500 after this day, 300 with both days fixed',
      g && g.runningQty.stored === 700 && g.runningQty.afterThis === 500 && g.runningQty.once === 300, g && g.runningQty);
    assert('  each row\'s version, as the row\'s last write stamped it', g && J(g.rows.map(x => x.version)) === J((await rowsOf(day)).map(x => x.version)), g);
    const keys = keysDeep(r.body);
    assert('  no money anywhere in the answer', !MONEY.some(k => keys.has(k)), [...keys]);
    assert('  the second day too; no other division\'s or company\'s day', groupWith(r.body, day2[0]) && !groupWith(r.body, pav[0]) && !groupWith(r.body, co2[0]));
    const p = await list('paving', U.P3);
    assert('Paving\'s list: its own day only', p.body.total === 1 && groupWith(p.body, pav[0]), p.body);
    assert('the answer is not kept by the browser (private, no-store)', r.headers['cache-control'] === 'private, no-store', r.headers);
    await clear();
  }

  // ── C. Days it must find ─────────────────────────────────────────────────
  console.log('\n[C. days it must find]');
  {
    const partial = await store({ d: 'turf', w: 'A', date: '2026-11-01', qty: [100, 100, 0] });
    const later = await store({ d: 'turf', w: 'A', date: '2026-11-02', qty: [0, 100, 100] });
    const wal = await store({ d: 'turf', w: 'A', date: '2026-11-03', created: [86400 * 3, 86400 * 2, 3600] });
    const slow = await store({ d: 'turf', w: 'A', date: '2026-11-04', gap: 5 });
    const edited = await store({ d: 'turf', w: 'A', date: '2026-11-05', hours: [8, 7.5, 8] });
    // Two blocks on one code, the same quantity: the crew twice in one submit.
    const t0 = nextT();
    const twice = await store({ d: 'turf', w: 'A', date: '2026-11-06', crew: CREW.concat(CREW), t0, hours: [8, 8, 8, 2, 2, 2] });
    // Codes typed differently that the pages read as the same code.
    const codes = await store({ d: 'turf', w: 'A', date: '2026-11-07', crew: CREW.slice(0, 2), cc: 'Site', sc: 'Grade' });
    const codes2 = await store({ d: 'turf', w: 'A', date: '2026-11-07', crew: [CREW[2]], cc: ' site ', sc: 'GRADE', t0: Number(require(path.join(ROOT, 'api/lib/qty-once.js')).uidTime(codes[1])) + 2 });
    // Every page's division.
    const per = {};
    for (const d of ['paving', 'kiewit', 'mansio']) per[d] = await store({ d, w: 'B' });
    const r = await list('turf', U.TA);
    const gp = groupWith(r.body, partial[0]);
    assert('100 / 100 / 0 (an old tab\'s edit put the copy back): the two rows that share it',
      gp && J(gp.rows.map(x => x.id)) === J(partial.slice(0, 2)) && gp.keep === partial[0], gp);
    const gl = groupWith(r.body, later[1]);
    assert('0 / 100 / 100: the two that share it, kept on Test Laborer Two\'s (not assumed on the first crew member\'s)',
      gl && J(gl.rows.map(x => x.id)) === J(later.slice(1)) && gl.keep === later[1], gl);
    const gw = groupWith(r.body, wal[0]);
    assert('rows the write-ahead log sent again later (each its own created_at): one day', gw && gw.rows.length === 3, gw);
    const gs = groupWith(r.body, slow[0]);
    assert('a submit\'s ids a few ms apart (5 ms each, as the old form\'s one loop mints them): one day', gs && gs.rows.length === 3, gs);
    const ge = groupWith(r.body, edited[0]);
    assert('a row whose hours were edited since: still the day, its hours as stored', ge && ge.rows.length === 3 && ge.rows[1].hours === 7.5, ge);
    const g1 = groupWith(r.body, twice[0]), g2 = groupWith(r.body, twice[3]);
    assert('two blocks on one code, the same quantity: two days, each the crew once',
      g1 && g2 && g1 !== g2 && g1.rows.length === 3 && g2.rows.length === 3
      && J(g1.rows.map(x => x.employee).sort()) === J(CREW.slice().sort()) && J(g2.rows.map(x => x.employee).sort()) === J(CREW.slice().sort()), [g1, g2]);
    const gc = groupWith(r.body, codes[0]);
    assert('" site " / "GRADE" read as Site / Grade (as the pages read codes): one day of 3', gc && gc.rows.length === 3 && gc.rows.some(x => x.id === codes2[0]), gc);
    for (const d of Object.keys(per)) {
      const rd = await list(d, d === 'paving' ? U.P3 : d === 'kiewit' ? U.K3 : U.M3);
      assert(`${d}: its day listed`, groupWith(rd.body, per[d][0]) && groupWith(rd.body, per[d][0]).rows.length === 3, rd.body);
    }
    await clear();
  }

  // ── D. Days it must leave alone ──────────────────────────────────────────
  console.log('\n[D. days it must leave alone]');
  {
    const grid = ['1764000000011.11', '1764000000012.22', '1764000000013.33'];
    await store({ d: 'turf', w: 'A', date: '2026-11-10', ids: grid });
    // Payroll's rows: each carries its timesheet entry (ids that would pass as uid()s).
    const ts = [];
    for (let i = 0; i < 3; i++) {
      const [e] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division, job_id)
        VALUES ($1, $2, $3, 'daily', '2026-11-10', 'approved', 'turf', $4) RETURNING id`, [CO, U.T1.id, U.T1.username, JID('turf', 'A')]);
      ts.push({ timesheet_entry_id: e.id });
    }
    await store({ d: 'turf', w: 'A', date: '2026-11-10', crew: CREW, extraAt: ts });
    const sep1 = await store({ d: 'turf', w: 'A', date: '2026-11-11', crew: [CREW[0]] });
    await store({ d: 'turf', w: 'A', date: '2026-11-11', crew: [CREW[1]], t0: Number(require(path.join(ROOT, 'api/lib/qty-once.js')).uidTime(sep1[0])) + 300000 });
    await store({ d: 'turf', w: 'A', date: '2026-11-12', crew: [CREW[0]] });
    const t = nextT();
    await store({ d: 'turf', w: 'A', date: '2026-11-13', crew: [CREW[0]], t0: t });
    await store({ d: 'turf', w: 'A', date: '2026-11-14', crew: [CREW[1]], t0: t + 1 });
    const t2 = nextT();
    await store({ d: 'turf', w: 'A', date: '2026-11-15', crew: [CREW[0]], t0: t2, sc: 'Grade' });
    await store({ d: 'turf', w: 'A', date: '2026-11-15', crew: [CREW[1]], t0: t2 + 1, sc: 'Seed' });
    await store({ d: 'turf', w: 'A', date: '2026-11-16', extraAt: [{ material: 'Sample infill' }, { material: 'Sample infill' }, {}] });
    await store({ d: 'turf', w: 'A', date: '2026-11-17', extraAt: [{ po_num: 'QR-1' }, { po_num: 'QR-1' }, {}] });
    await store({ d: 'turf', w: 'A', date: '2026-11-18', extra: { num_laborers: 3 } });
    await store({ d: 'turf', w: 'A', date: '2026-11-19', crew: ['', '', ''], extra: { equipment: 'Sample Loader 1' } });
    await store({ d: 'turf', w: 'A', date: '2026-11-23', qty: 0 });
    await store({ d: 'turf', w: 'A', date: '2026-11-24', qty: [100, 50, 25] });
    await store({ d: 'turf', w: 'R', date: '2026-11-25' });
    await store({ d: 'turf', pid: 'qrgoneturf', date: '2026-11-26' });
    const r = await list('turf', U.T3);
    assert('the grid\'s rows, payroll\'s, separate entries, a crew of one, other dates or codes, material, order and crew-size rows, machines, quantity 0, different quantities, an archived job and a job gone: none listed',
      r.statusCode === 200 && r.body.total === 0 && r.body.groups.length === 0, r.body && r.body.groups && r.body.groups.map(g => [g.date, g.rows.map(x => x.employee)]));
    await clear();
  }

  // ── E. The fix ───────────────────────────────────────────────────────────
  console.log('\n[E. the fix]');
  {
    const ids = await store({ d: 'turf', w: 'A', date: '2026-11-20' });
    const g = groupWith((await list('turf', U.T3)).body, ids[0]);
    const before = await rowsOf(ids);
    const cursor = (await q(`SELECT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v`))[0].v;
    await sleep(5);
    const body = fixBody(g);
    const f = await fix('turf', body, U.T3);
    const logged = warned.join('\n');
    const after = await rowsOf(ids);
    assert('fixed: 100 / 0 / 0 (it was 100 / 100 / 100)', f.statusCode === 200 && J(after.map(x => x.qty)) === J([100, 0, 0]), [f.statusCode, f.body]);
    assert('  the answer: kept on Test Foreman One\'s row, the others 0, Running Qty 300 → 100',
      f.body.keptOn === ids[0] && J(f.body.zeroed) === J(ids.slice(1)) && f.body.runningQty.before === 300 && f.body.runningQty.after === 100, f.body);
    assert('  the day\'s rows in the answer, with their versions (for the page\'s merge)',
      Array.isArray(f.body.rows) && f.body.rows.length === 3 && J(f.body.rows.map(x => Number(x.quantity))) === J([100, 0, 0])
      && f.body.rows.every((x, i) => x.version === after[i].version && x._projectId === JID('turf', 'A')), f.body.rows);
    assert('  the 0s stamped later than before (what the live rows feed reads), the kept row not written',
      after[1].updated_at > before[1].updated_at && after[2].updated_at > before[2].updated_at && after[0].version === before[0].version, [before.map(x => x.version), after.map(x => x.version)]);
    const feed = await call('GET', { division: 'turf', changedSince: cursor }, undefined, U.T2);
    const fed = (feed.body.rows || []).filter(x => ids.includes(x.id));
    assert('  another login\'s feed read (level 2) brings the 0s, no reload, its money left out',
      feed.statusCode === 200 && fed.length === 2 && fed.every(x => Number(x.quantity) === 0 && !('rate' in x)) && feed.body.moneyHidden === true, feed.body);
    const [rc] = await q(`SELECT kind, scope, deleted_by, via, snapshot FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_req' AND record_id = $2`, [CO, body.rid]);
    assert('  a receipt: who fixed it, which rows, what each held', rc && rc.kind === 'daily_req' && rc.scope === 'daily-rows:turf' && rc.deleted_by === U.T3.username
      && rc.via === 'page' && rc.snapshot.op === 'qty-fix' && J(rc.snapshot.rows.map(x => [x.id, x.before])) === J([[ids[1], 100], [ids[2], 100]])
      && rc.snapshot.keep.id === ids[0] && rc.snapshot.results.status === 'ok', rc);
    assert('  the server log names the job, the rows and the receipt, and no one\'s name',
      /\[qty-review\] a phone day fixed on job qraturf/.test(logged) && logged.includes(ids[1]) && logged.includes(body.rid) && !CREW.some(n => logged.includes(n)), logged);
    const l2 = await list('turf', U.T3);
    assert('  the list no longer has it', !groupWith(l2.body, ids[0]) && l2.body.total === 0, l2.body);
    assert('  and offers its Undo to whoever fixed it, by name and day',
      l2.body.undo.length === 1 && l2.body.undo[0].rid === body.rid && l2.body.undo[0].keptOn === CREW[0] && J(l2.body.undo[0].zeroed) === J(CREW.slice(1))
      && l2.body.undo[0].job.name === 'Sample Field Job A' && l2.body.undo[0].date === '2026-11-20' && l2.body.undo[0].unit === 'SY', l2.body.undo);
    const otherL3 = await list('turf', U.T3B);
    assert('  not to another level 3', otherL3.body.undo.length === 0, otherL3.body.undo);
    const again = await fix('turf', body, U.T3);
    assert('the same request sent again: its answer from the receipt, nothing done twice',
      again.statusCode === 200 && again.body.replayed === true && again.body.keptOn === ids[0] && J((await rowsOf(ids)).map(x => x.version)) === J(after.map(x => x.version)), again.body);
    const other = await fix('turf', Object.assign({}, body, { keep: ids[1] }), U.T3);
    assert('the same rid asking something else: refused', other.statusCode === 409 && other.body.error === 'Refused', other.body);
    const theirs = await fix('turf', body, U.T3B);
    assert('the same rid from another login: refused', theirs.statusCode === 409, theirs.body);
    // A page's own edit of a row set to 0 afterwards: a 200, as always.
    const put = await call('PUT', { division: 'turf', id: ids[1] }, { projectId: JID('turf', 'A'), row: { id: ids[1], date: '2026-11-20', employee: CREW[1], cost_code: 'Site', sub_code: 'Grade', labor_hours: '7.5', quantity: '0', rate: '30' } }, U.T3);
    assert('a page\'s own edit of a row set to 0, after: 200, no 409', put.statusCode === 200, put.body);
    // An old tab's own edit puts the copy back (it held 100): listed again.
    const putOld = await call('PUT', { division: 'turf', id: ids[2] }, { projectId: JID('turf', 'A'), row: { id: ids[2], date: '2026-11-20', employee: CREW[2], cost_code: 'Site', sub_code: 'Grade', labor_hours: '8', quantity: '100', rate: '30' } }, U.T2);
    const back = await list('turf', U.T3);
    const gb = groupWith(back.body, ids[0]);
    assert('an old tab\'s edit putting 100 back (200): the day listed again with the two rows that share it',
      putOld.statusCode === 200 && gb && J(gb.rows.map(x => x.id)) === J([ids[0], ids[2]]), [putOld.statusCode, gb]);
    await clear();
  }
  {
    // Refusals: nothing changed.
    const mk = async () => { const ids = await store({ d: 'turf', w: 'A' }); return { ids, g: groupWith((await list('turf', U.T3)).body, ids[0]) }; };
    let { ids, g } = await mk();
    await q(`UPDATE daily_tracking SET labor_hours = 6, updated_at = NOW() WHERE row_id = $1`, [ids[2]]);
    let f = await fix('turf', fixBody(g), U.T3);
    assert('a row edited since the list (its hours): 409, said plainly, nothing changed',
      f.statusCode === 409 && f.body.status === 'stale' && /changed since the list was drawn/.test(f.body.detail) && J(await qtys(ids)) === J([100, 100, 100]), f.body);
    await clear();
    ({ ids, g } = await mk());
    const del = await call('POST', { division: 'turf', action: 'remove' }, { rid: rid(), id: ids[2] }, U.T3);
    f = await fix('turf', fixBody(g), U.T3);
    assert('a row deleted since: 409 "deleted", nothing changed', del.statusCode === 200 && f.statusCode === 409 && /deleted since/.test(f.body.detail)
      && J(await qtys(ids)) === J([100, 100, null]), [del.body, f.body]);
    await clear();
    ({ ids, g } = await mk());
    const joined = await store({ d: 'turf', w: 'A', crew: ['Test Laborer Four'], t0: Number(require(path.join(ROOT, 'api/lib/qty-once.js')).uidTime(ids[2])) + 1 });
    f = await fix('turf', fixBody(g), U.T3);
    assert('another row of the submit holding it now (a fourth crew member\'s): 409, nothing changed',
      f.statusCode === 409 && f.body.status === 'stale' && J(await qtys(ids.concat(joined))) === J([100, 100, 100, 100]), f.body);
    await clear();
    ({ ids, g } = await mk());
    f = await fix('turf', fixBody(g, { keep: ids[1] }), U.T3);
    assert('keeping it on another row than the list\'s: 409, nothing changed', f.statusCode === 409 && J(await qtys(ids)) === J([100, 100, 100]), f.body);
    f = await fix('turf', fixBody(g, { rows: g.rows.slice(0, 2).map(r => ({ id: r.id, version: r.version })) }), U.T3);
    assert('naming only some of the day\'s rows: 409, nothing changed', f.statusCode === 409 && J(await qtys(ids)) === J([100, 100, 100]), f.body);
    await q(`UPDATE daily_tracking SET quantity = 40, updated_at = NOW() WHERE row_id = ANY($1)`, [ids.slice(1)]);
    const g2 = { rows: (await rowsOf(ids)).map(r => ({ id: r.row_id, version: r.version })), keep: ids[0] };
    f = await fix('turf', { rid: rid(), rows: g2.rows, keep: ids[0] }, U.T3);
    assert('a day that no longer looks copied (100 / 40 / 40, versions current): 409 "no longer looks copied", nothing changed',
      f.statusCode === 409 && /no longer looks copied/.test(f.body.detail) && J(await qtys(ids)) === J([100, 40, 40]), f.body);
    await clear();
    ({ ids, g } = await mk());
    await putKey(CO, 'fct_project_' + JID('turf', 'A'), job('turf', 'A', { archived: true }));
    f = await fix('turf', fixBody(g), U.T3);
    assert('the job archived since: refused, said so, nothing changed', f.statusCode === 409 && /archived/.test(f.body.detail) && J(await qtys(ids)) === J([100, 100, 100]), f.body);
    await putKey(CO, 'fct_project_' + JID('turf', 'A'), job('turf', 'A'));
    for (const [label, over] of [
      ['no rid', { rid: undefined }], ['a page using a card\'s rid', { rid: 'mathis.' + 'a'.repeat(32) }],
      ['one row', { rows: [{ id: ids[0], version: g.rows[0].version }] }], ['no versions', { rows: ids.map(id => ({ id })) }],
      ['a row twice', { rows: [g.rows[0], g.rows[0], g.rows[1]].map(r => ({ id: r.id, version: r.version })) }],
      ['keep not among the rows', { keep: 'nope' }],
    ]) {
      f = await fix('turf', fixBody(g, over), U.T3);
      assert(`${label}: 400, nothing changed`, f.statusCode === 400 && J(await qtys(ids)) === J([100, 100, 100]), f.body);
    }
    await clear();
  }

  // ── F. One statement ─────────────────────────────────────────────────────
  console.log('\n[F. all or nothing]');
  {
    let ids = await store({ d: 'turf', w: 'A' });
    let g = groupWith((await list('turf', U.T3)).body, ids[0]);
    rowOps.hooks._beforeWrite = async ({ op }) => {
      if (op !== 'qty-fix') return;
      // A page's edit of row 3's hours lands between the check and the write.
      await q(`UPDATE daily_tracking SET labor_hours = 7, updated_at = clock_timestamp() WHERE row_id = $1`, [ids[2]]);
    };
    let f = await fix('turf', fixBody(g), U.T3);
    rowOps.hooks._beforeWrite = null;
    assert('a row edited between the check and the write: 409, and row 2 is not set to 0 either (nothing at all changed)',
      f.statusCode === 409 && J(await qtys(ids)) === J([100, 100, 100]), [f.body, await qtys(ids)]);
    const [noRc] = await q(`SELECT 1 FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_req' AND snapshot->>'op' = 'qty-fix'`, [CO]);
    assert('  no receipt kept', !noRc);
    await clear();

    // Another transaction holds row 3 and changes it before letting go: the
    // fix waits, then finds it changed, and writes nothing.
    ids = await store({ d: 'turf', w: 'A' });
    g = groupWith((await list('turf', U.T3)).body, ids[0]);
    const other = await pool.connect();
    await other.query('BEGIN');
    await other.query(`SELECT 1 FROM daily_tracking WHERE row_id = $1 FOR UPDATE`, [ids[2]]);
    const pending = fix('turf', fixBody(g), U.T3);
    await sleep(400);
    await other.query(`UPDATE daily_tracking SET quantity = 90, updated_at = clock_timestamp() WHERE row_id = $1`, [ids[2]]);
    await other.query('COMMIT');
    other.release();
    f = await pending;
    assert('a row held by another save that changes it, then lets go: the fix waits, then 409, nothing changed',
      f.statusCode === 409 && J(await qtys(ids)) === J([100, 100, 90]), [f.body, await qtys(ids)]);
    await clear();

    // Two fixes of one day at once (two tabs): one lands, the other is told.
    ids = await store({ d: 'turf', w: 'A' });
    g = groupWith((await list('turf', U.T3)).body, ids[0]);
    const [a, b] = await Promise.all([fix('turf', fixBody(g), U.T3), fix('turf', fixBody(g), U.TA)]);
    assert('two fixes of one day at once: one 200, the other 409, the day 100 / 0 / 0 once',
      [a.statusCode, b.statusCode].sort().join() === '200,409' && J(await qtys(ids)) === J([100, 0, 0]), [a.body, b.body]);
    await clear();
  }

  // ── G. The Undo ──────────────────────────────────────────────────────────
  console.log('\n[G. the Undo]');
  {
    const mkFixed = async (user = U.T3) => {
      const ids = await store({ d: 'turf', w: 'A' });
      const g = groupWith((await list('turf', user)).body, ids[0]);
      const body = fixBody(g);
      const f = await fix('turf', body, user);
      return { ids, rid: body.rid, f };
    };
    let { ids, rid: of } = await mkFixed();
    const fixedV = await rowsOf(ids);
    const ub = { rid: rid(), of };
    let u = await undo('turf', ub, U.T3);
    const undoLog = warned.slice();
    let now = await rowsOf(ids);
    assert('Undo by whoever fixed it: 100 / 100 / 100 again, Running Qty 100 → 300',
      u.statusCode === 200 && J(now.map(x => x.qty)) === J([100, 100, 100]) && u.body.runningQty.before === 100 && u.body.runningQty.after === 300, [u.statusCode, u.body]);
    assert('  the rows put back stamped later (the feed brings them), the kept row not written',
      now[1].updated_at > fixedV[1].updated_at && now[2].updated_at > fixedV[2].updated_at && now[0].version === fixedV[0].version);
    assert('  the day\'s rows in the answer', Array.isArray(u.body.rows) && u.body.rows.length === 3 && J(u.body.rows.map(x => Number(x.quantity))) === J([100, 100, 100]), u.body.rows);
    const l = await list('turf', U.T3);
    assert('  the day listed again, and no Undo offered for it', groupWith(l.body, ids[0]) && l.body.undo.length === 0, l.body);
    const twice = await undo('turf', { rid: rid(), of }, U.T3);
    assert('  undone again: said so, nothing changed', twice.statusCode === 200 && twice.body.status === 'alreadyUndone'
      && J((await rowsOf(ids)).map(x => x.version)) === J(now.map(x => x.version)), twice.body);
    const replay = await undo('turf', ub, U.T3);
    assert('  the same Undo sent again: its answer from the receipt', replay.statusCode === 200 && replay.body.replayed === true, replay.body);
    assert('  the server log names the rows and the receipt, and no one', undoLog.some(w => /fix undone on job qraturf/.test(w) && w.includes(ub.rid) && w.includes(ids[1]))
      && undoLog.every(w => !CREW.some(n => w.includes(n))), undoLog);
    await clear();

    ({ ids, rid: of } = await mkFixed());
    u = await undo('turf', { rid: rid(), of }, U.T3B);
    assert('another level 3\'s Undo: refused, said so, nothing changed', u.statusCode === 409 && /Only whoever fixed this day/.test(u.body.detail) && J(await qtys(ids)) === J([100, 0, 0]), u.body);
    u = await undo('turf', { rid: rid(), of }, U.TA);
    assert('an admin\'s Undo of a level 3\'s fix: refused (the delete Undo\'s rule)', u.statusCode === 409 && J(await qtys(ids)) === J([100, 0, 0]), u.body);
    await q(`UPDATE daily_tracking SET labor_hours = 6, updated_at = clock_timestamp() WHERE row_id = $1`, [ids[1]]);
    u = await undo('turf', { rid: rid(), of }, U.T3);
    assert('a row changed since the fix: refused, said so, nothing changed', u.statusCode === 409 && /changed since the fix/.test(u.body.detail) && J(await qtys(ids)) === J([100, 0, 0]), u.body);
    await clear();

    ({ ids, rid: of } = await mkFixed());
    await q(`UPDATE daily_tracking SET quantity = 120, updated_at = clock_timestamp() WHERE row_id = $1`, [ids[0]]);
    u = await undo('turf', { rid: rid(), of }, U.T3);
    assert('the kept row changed since the fix (120): refused, nothing changed', u.statusCode === 409 && J(await qtys(ids)) === J([120, 0, 0]), u.body);
    await clear();

    ({ ids, rid: of } = await mkFixed());
    await q(`UPDATE record_tombstones SET deleted_at = NOW() - interval '25 hours' WHERE company_code = $1 AND record_id = $2`, [CO, of]);
    u = await undo('turf', { rid: rid(), of }, U.T3);
    assert('more than 24 hours after the fix: refused, said so', u.statusCode === 409 && /more than 24 hours/.test(u.body.detail) && J(await qtys(ids)) === J([100, 0, 0]), u.body);
    const l24 = await list('turf', U.T3);
    assert('  and the list no longer offers it', l24.body.undo.length === 0, l24.body.undo);
    await clear();

    ({ ids, rid: of } = await mkFixed());
    await q(`UPDATE users SET division_roles = '{"turf":"level2"}'::jsonb WHERE id = $1`, [U.T3.id]);
    u = await undo('turf', { rid: rid(), of }, U.T3);
    await q(`UPDATE users SET division_roles = '{"turf":"level3"}'::jsonb WHERE id = $1`, [U.T3.id]);
    assert('whoever fixed it, level 2 now: 403, nothing changed', u.statusCode === 403 && J(await qtys(ids)) === J([100, 0, 0]), u.body);
    u = await undo('turf', { rid: rid(), of: 'qa-not-a-fix' }, U.T3);
    assert('an Undo of no fix: refused', u.statusCode === 409, u.body);
    u = await undo('turf', { rid: 'same', of: 'same' }, U.T3);
    assert('an Undo naming itself: 400', u.statusCode === 400, u.body);
    const [x, y] = await Promise.all([undo('turf', { rid: rid(), of }, U.T3), undo('turf', { rid: rid(), of }, U.T3)]);
    assert('two Undos at once: the quantities back once, the other told it was undone or refused',
      J(await qtys(ids)) === J([100, 100, 100]) && [x, y].filter(r => r.statusCode === 200 && r.body.status === 'ok').length === 1, [x.body, y.body]);
    await clear();
  }

  // ── H. Bounded ───────────────────────────────────────────────────────────
  console.log('\n[H. bounded]');
  {
    for (let i = 0; i < 130; i++) {
      const date = new Date(Date.UTC(2026, 5, 1) + i * 86400e3).toISOString().slice(0, 10);
      await store({ d: 'turf', w: i < 120 ? 'A' : 'B', date, crew: CREW.slice(0, 2) });
    }
    const r = await list('turf', U.T3);
    assert('130 days: 100 sent, the total 130, "30 more"', r.body.total === 130 && r.body.groups.length === 100 && r.body.more === 30, [r.body.total, r.body.groups.length, r.body.more]);
    assert('  by job, the latest day first', r.body.groups[0].job.name === 'Sample Field Job A' && r.body.groups[0].date > r.body.groups[1].date, r.body.groups.slice(0, 2).map(g => [g.job.name, g.date]));
    const f = await list('turf', U.T3, { first: JID('turf', 'B') });
    assert('  the open job\'s days first (first=job B): its 10 ahead of job A\'s', f.body.groups.slice(0, 10).every(g => g.projectId === JID('turf', 'B'))
      && f.body.groups[10].projectId === JID('turf', 'A'), f.body.groups.slice(0, 11).map(g => g.projectId));
    await clear();
  }

  // ── I. The review's findings ─────────────────────────────────────────────
  console.log('\n[I. the review\'s findings]');
  const CREW2 = ['Test Foreman Four', 'Test Laborer Five', 'Test Laborer Six'];
  const qtyOnceLib = require(path.join(ROOT, 'api/lib/qty-once.js'));
  const sum = a => a.reduce((t, x) => t + (x || 0), 0);
  {
    // B-S1: two crews' saves 300 ms apart (same job, day, code and figure).
    // The fixed form: each crew's quantity on its own first row, 100 / 0 / 0.
    const t0 = nextT();
    const fixedA = await store({ d: 'turf', w: 'A', date: '2026-10-01', t0, qty: [100, 0, 0] });
    const fixedB = await store({ d: 'turf', w: 'A', date: '2026-10-01', t0: t0 + 300, crew: CREW2, qty: [100, 0, 0] });
    // The old form: each crew's rows all holding it, 100 / 100 / 100.
    const t1 = nextT();
    const oldA = await store({ d: 'turf', w: 'A', date: '2026-10-02', t0: t1 });
    const oldB = await store({ d: 'turf', w: 'A', date: '2026-10-02', t0: t1 + 300, crew: CREW2 });
    let r = await list('turf', U.T3);
    assert('B-S1: two crews\' saves on the fixed form, 300 ms apart (100 / 0 / 0 each): not listed (both right as stored)',
      !groupWith(r.body, fixedA[0]) && !groupWith(r.body, fixedB[0]), r.body.groups.map(g => [g.date, g.rows.map(x => x.employee)]));
    const ga = groupWith(r.body, oldA[0]), gb = groupWith(r.body, oldB[0]);
    assert('B-S1: two crews\' old-form saves, 300 ms apart: two days of 3 (each crew\'s own), not one day of 6',
      ga && gb && ga !== gb && J(ga.rows.map(x => x.id)) === J(oldA) && J(gb.rows.map(x => x.id)) === J(oldB), [ga, gb]);
    const f1 = ga ? await fix('turf', fixBody(ga), U.T3) : { statusCode: 0 };
    assert('  fixing the first crew\'s day leaves the second crew\'s 100s as they are', f1.statusCode === 200
      && J(await qtys(oldA)) === J([100, 0, 0]) && J(await qtys(oldB)) === J([100, 100, 100]), [f1.body, await qtys(oldA), await qtys(oldB)]);
    const f2 = gb ? await fix('turf', fixBody(gb), U.T3) : { statusCode: 0 };
    assert('  both fixed: 200 for the day (100 each crew), not 100', f2.statusCode === 200 && sum((await qtys(oldA)).concat(await qtys(oldB))) === 200,
      [f2.body, await qtys(oldA), await qtys(oldB)]);
    await clear();
  }
  {
    // B-S2: two blocks on one code, the same quantity, 5 h then 3 h: fixed one
    // after the other, each as the list showed it.
    for (const [label, ids] of [
      ['ids 1 ms apart', null],
      ['every id in the same ms', (() => { const t = nextT(); return [0, 1, 2, 3, 4, 5].map(() => uid(t)); })()],
    ]) {
      const day = await store({ d: 'turf', w: 'A', date: '2026-10-03', crew: CREW.concat(CREW), hours: [5, 5, 5, 3, 3, 3], ids: ids || undefined });
      const first = await list('turf', U.T3);
      const groups = first.body.groups.filter(g => g.rows.some(x => day.includes(x.id)));
      assert(`B-S2 (${label}): two days listed, each the crew once with one block's hours`, groups.length === 2
        && groups.every(g => g.rows.length === 3 && new Set(g.rows.map(x => x.employee)).size === 3 && new Set(g.rows.map(x => x.hours)).size === 1),
        groups.map(g => g.rows.map(x => [x.employee, x.hours])));
      if (groups.length !== 2) { await clear(); continue; }
      const a = await fix('turf', fixBody(groups[0]), U.T3);
      const mid = await list('turf', U.T3);
      const left = mid.body.groups.filter(g => g.rows.some(x => day.includes(x.id)));
      assert(`  the first fixed (200); read again, the other day is still its own block's three rows`, a.statusCode === 200 && left.length === 1
        && J(left[0].rows.map(x => x.id).sort()) === J(groups[1].rows.map(x => x.id).sort()), [a.body, left.map(g => g.rows.map(x => [x.employee, x.hours, x.quantity]))]);
      const b = await fix('turf', fixBody(groups[1]), U.T3);
      assert(`  the second fixed as the first list showed it: 200 (not "no longer looks copied"), the code holding 200 (100 a block)`,
        b.statusCode === 200 && sum(await qtys(day)) === 200, [b.statusCode, b.body, await qtys(day)]);
      const end = await list('turf', U.T3);
      assert('  nothing of that day listed after', !end.body.groups.some(g => g.rows.some(x => day.includes(x.id))), end.body.groups);
      await clear();
    }
  }
  {
    // F4: one row of the submit corrected by hand to another figure (40), and
    // a later submit that day holding 40 on another code: only the 100s.
    const grade = await store({ d: 'turf', w: 'A', date: '2026-10-04' });
    await q(`UPDATE daily_tracking SET quantity = 40, updated_at = NOW() - interval '10 days' WHERE row_id = $1`, [grade[2]]);
    const seed = await store({ d: 'turf', w: 'A', date: '2026-10-04', crew: CREW.slice(0, 2), qty: 40, sc: 'Seed' });
    const r = await list('turf', U.T3);
    const gg = groupWith(r.body, grade[0]);
    assert('F4: a row corrected by hand to 40 beside two 100s: the day is the two 100s only', gg && J(gg.rows.map(x => x.id)) === J(grade.slice(0, 2)),
      gg && gg.rows.map(x => [x.employee, x.quantity]));
    assert('  Running Qty for Site / Grade: 240 now, 140 after this day', gg && gg.runningQty.stored === 240 && gg.runningQty.afterThis === 140, gg && gg.runningQty);
    const f = gg ? await fix('turf', fixBody(gg), U.T3) : { statusCode: 0 };
    assert('  fixed: 100 / 0 / 40 (the hand-entered 40 kept), the Seed day untouched', f.statusCode === 200
      && J(await qtys(grade)) === J([100, 0, 40]) && J(await qtys(seed)) === J([40, 40]), [f.body, await qtys(grade), await qtys(seed)]);
    await clear();
  }
  {
    // M1: a row with no employee (a machine's) holding the same quantity in
    // the same submit: left out.
    const ids = await store({ d: 'turf', w: 'A', date: '2026-10-05', crew: [CREW[0], CREW[1], ''], extraAt: [{}, {}, { equipment: 'Sample Loader 1' }] });
    const r = await list('turf', U.T3);
    const g = groupWith(r.body, ids[0]);
    assert('M1: a row with no employee holding the same 100: the day is the two named rows', g && J(g.rows.map(x => x.id)) === J(ids.slice(0, 2)),
      g && g.rows.map(x => [x.employee, x.quantity]));
    const f = g ? await fix('turf', fixBody(g), U.T3) : { statusCode: 0 };
    assert('  fixed: 100 / 0 / 100, the machine\'s row left as it is', f.statusCode === 200 && J(await qtys(ids)) === J([100, 0, 100]), [f.body, await qtys(ids)]);
    await clear();
  }
  {
    // M2: a delete landing on a listed row (its tombstone written while the
    // row is still stored): the fix refused, nothing changed, no receipt.
    const ids = await store({ d: 'turf', w: 'A', date: '2026-10-06' });
    const g = groupWith((await list('turf', U.T3)).body, ids[0]);
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason) VALUES ($1, 'daily_row', 'turf', $2, 'turf', 'deleted')`, [CO, ids[2]]);
    const f = await fix('turf', fixBody(g), U.T3);
    const [rc] = await q(`SELECT 1 FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_req' AND snapshot->>'op' = 'qty-fix'`, [CO]);
    assert('M2: a row with a delete landing (its tombstone in): 409, nothing changed, no receipt', f.statusCode === 409 && J(await qtys(ids)) === J([100, 100, 100]) && !rc,
      [f.statusCode, f.body, await qtys(ids)]);
    await clear();
  }
  {
    // M3: whoever fixed it, the account deleted and made again under the same
    // username: not the same account, so no Undo.
    const ids = await store({ d: 'turf', w: 'A', date: '2026-10-07' });
    const g = groupWith((await list('turf', U.T3X)).body, ids[0]);
    const body = fixBody(g);
    const f = await fix('turf', body, U.T3X);
    await q(`DELETE FROM users WHERE id = $1`, [U.T3X.id]);
    const [again] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'level1', '{"turf":"level3"}'::jsonb) RETURNING id`, [U.T3X.username, CO]);
    const newer = { id: again.id, username: U.T3X.username, token: jwt.sign({ userId: again.id, username: U.T3X.username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
    const l = await list('turf', newer);
    const u = await undo('turf', { rid: rid(), of: body.rid }, newer);
    assert('M3: an account made again under the fixer\'s username: no Undo offered, an Undo refused, nothing changed',
      f.statusCode === 200 && l.statusCode === 200 && l.body.undo.length === 0 && u.statusCode === 409 && /Only whoever fixed this day/.test(u.body.detail || '')
      && J(await qtys(ids)) === J([100, 0, 0]), [f.statusCode, l.body.undo, u.statusCode, u.body, await qtys(ids)]);
    await clear();
  }
  {
    // B-S4: the connection lost right after the fix is stored: the answer
    // still says what was done (200), never a 500 with the database's words.
    const ids = await store({ d: 'turf', w: 'A', date: '2026-10-08' });
    const g = groupWith((await list('turf', U.T3)).body, ids[0]);
    const body = fixBody(g);
    FAULT.after = /AS zeroed_n|AS restored_n/;
    const f = await fix('turf', body, U.T3);
    FAULT.armed = false; FAULT.after = null;
    assert('B-S4: every read after the stored fix failing: 200, ok, kept on the first row, the others 0 (no 500, no database words)',
      f.statusCode === 200 && f.body.ok === true && f.body.keptOn === ids[0] && J(f.body.zeroed) === J(ids.slice(1))
      && !/terminated|Database error/i.test(J(f.body)) && J(await qtys(ids)) === J([100, 0, 0]), [f.statusCode, f.body, await qtys(ids)]);
    assert('  the rows not read said so (the page then reads the rows feed)', f.body.rowsUnread === true && Array.isArray(f.body.rows) && f.body.rows.length === 0, f.body);
    const again = await fix('turf', body, U.T3);
    assert('  the same request sent again: answered from the receipt, nothing done twice', again.statusCode === 200 && again.body.replayed === true
      && again.body.keptOn === ids[0] && J(await qtys(ids)) === J([100, 0, 0]), again.body);
    FAULT.after = /AS zeroed_n|AS restored_n/;
    const u = await undo('turf', { rid: rid(), of: body.rid }, U.T3);
    FAULT.armed = false; FAULT.after = null;
    assert('  and an Undo the same way: 200, the quantities back', u.statusCode === 200 && u.body.ok === true && u.body.status === 'ok'
      && !/terminated|Database error/i.test(J(u.body)) && J(await qtys(ids)) === J([100, 100, 100]), [u.statusCode, u.body, await qtys(ids)]);
    await clear();
  }
  {
    // B-S3: a lasting record of who fixed it, past the receipts' 48-hour sweep.
    const ids = await store({ d: 'turf', w: 'A', date: '2026-10-09' });
    const g = groupWith((await list('turf', U.T3)).body, ids[0]);
    const body = fixBody(g);
    const f = await fix('turf', body, U.T3);
    const ids2 = await store({ d: 'turf', w: 'A', date: '2026-10-10' });
    const g2 = groupWith((await list('turf', U.T3)).body, ids2[0]);
    const body2 = fixBody(g2);
    await fix('turf', body2, U.TA);
    const u = await undo('turf', { rid: rid(), of: body2.rid }, U.TA);
    await q(`UPDATE record_tombstones SET deleted_at = NOW() - interval '49 hours' WHERE company_code = $1`, [CO]);
    await rowOps.sweepDailyReceipts(shimSql);
    const receipts = await q(`SELECT 1 FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_req'`, [CO]);
    const logs = await q(`SELECT record_id, scope, deleted_by, snapshot FROM record_tombstones WHERE company_code = $1 AND kind = 'qty_fix_log' ORDER BY record_id`, [CO]);
    const l1 = logs.find(x => x.record_id === body.rid), l2 = logs.find(x => x.record_id === body2.rid);
    assert('B-S3: after the receipts\' sweep (49 hours on), a lasting record of each fix: who confirmed it, the day, the row kept, what each zeroed row held',
      f.statusCode === 200 && receipts.length === 0 && l1 && l1.deleted_by === U.T3.username && l1.scope === 'daily-rows:turf'
      && l1.snapshot.keep.id === ids[0] && l1.snapshot.keep.employee === CREW[0] && l1.snapshot.day.date === '2026-10-09' && l1.snapshot.day.job.name === 'Sample Field Job A'
      && J(l1.snapshot.rows.map(x => [x.id, x.employee, x.before])) === J([[ids[1], CREW[1], 100], [ids[2], CREW[2], 100]]) && typeof l1.snapshot.at === 'string',
      [receipts.length, logs]);
    assert('  an undone fix\'s record says who undid it and when', u.statusCode === 200 && l2 && l2.deleted_by === U.TA.username
      && l2.snapshot.undone && l2.snapshot.undone.by === U.TA.username && typeof l2.snapshot.undone.at === 'string' && !l1.snapshot.undone, l2);
    const shown = await list('turf', U.T3);
    assert('  the record is never sent with the list (only this login\'s fixes of the last 24 hours, from their receipts)', shown.statusCode === 200 && shown.body.undo.length === 0
      && !J(shown.body).includes(body.rid), shown.body.undo);
    await clear();
  }
  {
    // B-S5: past the 20,000-row read, the day the cut fell in is left out
    // whole: every day listed can be fixed.
    const days = 6667, idsAll = [], dates = [], emps = [];
    let t = nextT();
    for (let i = 0; i < days; i++) {
      const date = new Date(Date.UTC(2008, 0, 1) + i * 86400e3).toISOString().slice(0, 10);
      t += 1000;
      for (let k = 0; k < 3; k++) { idsAll.push(uid(t + k)); dates.push(date); emps.push(CREW[k]); }
    }
    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code, job_class, rate,
        labor_hours, equip_unit_cost, equip_hours, units_purchased, unit_cost, material_cost, quantity, created_at, updated_at)
      SELECT x.id, $2, $3, 'turf', x.d::date, '', x.e, 'Site', 'Grade', 'Laborer', 30, 8, 0, 0, 0, 0, 0, 100, NOW() - interval '20 days', NOW() - interval '20 days'
      FROM unnest($1::text[], $4::text[], $5::text[]) AS x(id, d, e)`, [idsAll, JID('turf', 'A'), CO, dates, emps]);
    const r = await list('turf', U.T3);
    const top = r.body.groups && r.body.groups[0];
    assert('B-S5: 20,001 rows (6,667 days of 3): partial, the day cut short left out (6,666 listed)', r.statusCode === 200 && r.body.partial === true && r.body.total === days - 1,
      [r.statusCode, r.body.partial, r.body.total, r.body.more]);
    assert('  every day sent whole: the first (the latest read) has its 3 rows', top && top.rows.length === 3 && r.body.groups.every(g => g.rows.length === 3),
      top && [top.date, top.rows.length]);
    const f = top ? await fix('turf', fixBody(top), U.T3) : { statusCode: 0 };
    assert('  and it can be fixed (200)', f.statusCode === 200, [f.statusCode, f.body]);
    await clear();
  }

  await teardown();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async err => {
  console.error('the run stopped:', err && err.stack || err);
  try { await teardown(); await pool.end(); } catch { /* */ }
  process.exit(1);
});
