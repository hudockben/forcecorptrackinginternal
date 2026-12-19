#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards on fuel, the fuel office, a driver's haul report and
 * Quarry Sales drafts (PR 3, G5), against a real Postgres: one's own fuel
 * entries (a new draft, a draft's change, its submit, its delete); Fuel
 * Admin's paths on everyone's (approve and un-approve, the balance mark, the
 * office's correction, the delete), its vehicle list (a truck added, changed,
 * deleted) and its saved statement matches (a truck's line ticked, a match
 * deleted); a driver's report on a haul of their schedule; and one's own
 * Quarry Sales drafts (a new draft, a change, a delete).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-actions-g5-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model, api/ai/mathis-actions.js, and the pages' own handlers
 * (api/fuel-submissions.js, api/fuel-vehicles.js,
 * api/fuel-statement-matches.js, api/driver/schedule.js,
 * api/quarry-sales-submissions.js), with the neon driver swapped for this
 * pool. The stand-in model never reaches the network; the key below is a
 * placeholder the stub ignores.
 *
 * Covers, for each kind: who may (T1: a fuel-only login refused every Fuel
 * Admin path, a login with no driver link refused, another driver's haul
 * refused, another login's draft, a submitted sale and a draft already in
 * Sales Tracking refused); the card equal to what lands, read back through
 * the page's own GET; stale cards; a double confirm writing once; Undo by the
 * owner's rules; the typed record on every delete; the handlers' audit rows
 * and the change log; and the chat turn offering these tools only to change
 * requests, delete tools only to delete requests, and none to an older
 * widget. And the regression of the fuel PUT's new optional field: a PUT with
 * a stale expectUpdatedAt is refused with nothing saved.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-actions-g5-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

const pool = new Pool({ connectionString: URL_, max: 8 });
// A database fault, once: the next statement matching failOnce throws (an
// attempt that dies part way, leaving an interrupted card).
let failOnce = null;
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  if (failOnce && failOnce.test(text)) { failOnce = null; throw new Error('injected fault'); }
  return c.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};

// ── The stand-in model ──────────────────────────────────────────────────────
const sdkPath = require.resolve('@anthropic-ai/sdk');
const sent = [];
let script = null;
let callIndex = 0;
function* eventsFor(turn) {
  yield { type: 'message_start', message: {} };
  let index = 0;
  if (turn.text) {
    yield { type: 'content_block_start', index, content_block: { type: 'text' } };
    yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: turn.text } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  for (let i = 0; i < (turn.tools || []).length; i++) {
    const t = turn.tools[i];
    yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `tu_${i}_${index}`, name: t.name } };
    yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(t.input || {}) } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  yield { type: 'message_delta', delta: { stop_reason: turn.stop || 'end_turn' } };
  yield { type: 'message_stop' };
}
function FakeAnthropic() {
  this.messages = {
    create: (body) => {
      sent.push(body);
      const turn = script ? script(body, callIndex++) : { text: 'ok', stop: 'end_turn' };
      const gen = eventsFor(turn);
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const jwt      = require('jsonwebtoken');
const auth     = require(path.join(ROOT, 'api/lib/auth.js'));
const mctx     = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));

const fuelHandler    = require(path.join(ROOT, 'api/fuel-submissions.js'));
const vehHandler     = require(path.join(ROOT, 'api/fuel-vehicles.js'));
const matchHandler   = require(path.join(ROOT, 'api/fuel-statement-matches.js'));
const driverHandler  = require(path.join(ROOT, 'api/driver/schedule.js'));
const salesHandler   = require(path.join(ROOT, 'api/quarry-sales-submissions.js'));
const actHandler     = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler     = require(path.join(ROOT, 'api/ai/mathis.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  \u2713 ' + l); }
  else   { failed++; console.log('  \u2717 ' + l + (d !== undefined && d !== '' ? '  \u2014 ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const section = t => console.log('\n' + t);
const flat = c => JSON.stringify(c);

const CO = 'MATHGFIVETEST';
const TOKENS = {};
const IDS = {};
// A Friday. Wednesday is 12/16, Thursday 12/17.
const TODAY = '2026-12-18';

async function cleanUp() {
  for (const t of ['fuel_match_audit_log', 'fuel_statement_lines', 'fuel_statement_matches', 'fuel_vehicle_account_refs', 'fuel_vehicles', 'fuel_audit_log',
    'fuel_submissions', 'trucking_driver_reports', 'quarry_sales_entries', 'quarry_sales_submissions']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_action_log WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

// fuel.d and fuel.e are field logins on Fuel Submissions; fadmin Fuel Admin's
// admin (no Fuel Submissions); fboth both; drv.a and drv.b drivers linked to
// Avery Lane and Blake Moss, drv.none a driver with no link; trk.o the
// trucking office; qs.a and qs.b Quarry Sales logins; qoffice the quarry
// office (no Quarry Sales); turf.x a company admin (users.role admin) with
// none of these; none.n a login whose fuel grant is no_access; plat.a a
// platform admin; fadm2 Fuel Submissions' admin who is Fuel Admin too, and
// qoff2 Quarry Sales' admin who is the quarry office too (the change logs).
const PEOPLE = {
  'fuel.d':   { roles: { fuel: 'level1' } },
  'fuel.e':   { roles: { fuel: 'level1' } },
  'fadmin':   { roles: { fuel_admin: 'admin' } },
  'fboth':    { roles: { fuel: 'level1', fuel_admin: 'level2' } },
  'drv.a':    { roles: { driver: 'level1' } },
  'drv.b':    { roles: { driver: 'level1' } },
  'drv.none': { roles: { driver: 'level1' } },
  'trk.o':    { roles: { trucking: 'admin' } },
  'qs.a':     { roles: { quarry_sales: 'level1' } },
  'qs.b':     { roles: { quarry_sales: 'level1' } },
  'qoffice':  { roles: { quarry: 'admin' } },
  'turf.x':   { roles: { turf: 'admin' }, role: 'admin' },
  'none.n':   { roles: { fuel: 'no_access', driver: 'no_access', quarry_sales: 'no_access' } },
  'plat.a':   { roles: null, platform: true },
  'fadm2':    { roles: { fuel: 'admin', fuel_admin: 'admin' } },
  'qoff2':    { roles: { quarry_sales: 'admin', quarry: 'admin' } },
};

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Fieldline Sports Co', '{turf,fuel,fuel_admin,driver,trucking,quarry,quarry_sales}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const role = p.platform ? 'admin' : (p.role || 'level1');
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`,
      [username, CO, role, p.roles ? JSON.stringify(p.roles) : null, Boolean(p.platform)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: username, companyCode: CO, role,
      divisionRoles: p.roles || undefined, isPlatformAdmin: Boolean(p.platform) }, process.env.JWT_SECRET);
  }
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function call(h, method, url, body, as) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[as || 'fuel.d'], 'x-fct-page-rev': '99' } };
  await h(req, res);
  return res;
}
const act = (method, url, body, as) => call(actHandler, method, url, body, as);
const fuelApi = (method, url, body, as) => call(fuelHandler, method, url, body, as);
const vehApi = (method, url, body, as) => call(vehHandler, method, url, body, as);
const matchApi = (method, url, body, as) => call(matchHandler, method, url, body, as);
const drvApi = (method, url, body, as) => call(driverHandler, method, url, body, as);
const salesApi = (method, url, body, as) => call(salesHandler, method, url, body, as);
const pool_sql = makeSql(pool);

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `g5-${Date.now().toString(36)}-${++turnSeq}`;
async function propose(user, tool, input, o = {}) {
  const authz = await authzOf(user);
  const thread = o.thread || await newThread(user);
  const openNeeds = await actions.store.openNeeds(pool_sql, { companyCode: CO, userId: IDS[user], threadId: thread });
  const out = await actions.propose({
    sql: pool_sql, authz, authorization: 'Bearer ' + TOKENS[user], threadId: thread, turnId: o.turnId || turnId(),
    message: o.message, today: TODAY, attachments: [], openNeeds,
  }, tool, input);
  return Object.assign(out, { thread });
}
const confirm = (user, card, extra) => act('POST', '/api/ai/mathis-actions', Object.assign({ op: 'confirm', id: card.id, thread: card.thread }, extra || {}), user);
const undo = (user, card) => act('POST', '/api/ai/mathis-actions', { op: 'undo', id: card.id, thread: card.thread }, user);
const cancel = (user, card) => card ? act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: card.id, thread: card.thread }, user) : null;
async function logOf(id) { return q('SELECT event, user_id, username, division, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
async function setRoles(user, roles) { await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[user]]); }
async function age(card, hours) { await q(`UPDATE mathis_actions SET finished_at = NOW() - make_interval(hours => $2::int) WHERE id = $1`, [card.id, hours]); }
const blockRow = (card, key) => (card.blocks || []).flatMap(b => b.rows || []).find(r => r.key === key) || null;
const rowKeys = card => (card.blocks || []).flatMap(b => b.rows || []).map(r => r.key);
const sectionText = (card, key) => flat(((card.sections || []).find(s => s.key === key) || {}).items || []);
const shown = card => flat({ blocks: card.blocks, sections: card.sections, notes: card.notes, warnings: card.warnings, confirm: card.confirm, title: card.title, summary: card.summary });
const executedOnce = async id => (await logOf(id)).filter(e => e.event === 'executed').length === 1;
async function fresh() {
  await q(`UPDATE mathis_action_log SET created_at = created_at - INTERVAL '2 hours'
           WHERE company_code = $1 AND event IN ('proposed', 'confirmed', 'refused', 'stale')`, [CO]);
}
/** Who may: each [user, who, true | a reason pattern]. */
async function whoMay(title, tool, input, message, cases) {
  section(title);
  await fresh();
  for (const [user, who, want] of cases) {
    const r = await propose(user, tool, typeof input === 'function' ? input(user) : input, { message });
    if (want === true) ok(`${who}: a card`, r.card && r.card.status === 'proposed', r.error || (r.card && { status: r.card.status, needs: r.card.needs }));
    else ok(`${who}: no card`, !(r.card && r.card.status === 'proposed') && want.test(r.error || ''), r.error || (r.card && r.card.status));
    if (r.card) await cancel(user, r.card);
  }
}
async function confirmTwice(user, card, extra) {
  const [c1, c2] = await Promise.all([confirm(user, card, extra), confirm(user, card, extra)]);
  const once = await executedOnce(card.id);
  ok('  two confirms at once: both done, written once', c1.body.card && c1.body.card.status === 'done' && c2.body.card && c2.body.card.status === 'done' && once,
    [c1.statusCode, c1.body, c2.statusCode, c2.body]);
  return c1;
}
async function logged(card, handler, method, user, division) {
  const ex = (await logOf(card.id)).find(e => e.event === 'executed');
  ok(`  the log names ${handler} ${method}, ${user} confirming, under ${division}`, ex && ex.detail.handler === handler && ex.detail.method === method
    && ex.detail.confirmer === user && ex.division === division, ex);
}
async function demoted(user, card, roles, unchanged, extra) {
  await setRoles(user, roles);
  let r;
  try { r = await confirm(user, card, extra); } finally { await setRoles(user, PEOPLE[user].roles); }
  ok('  a grant taken away before the confirm: refused, nothing written', r.statusCode === 403 && r.body.card && r.body.card.status === 'refused' && await unchanged(),
    [r.statusCode, r.body]);
}
async function noUndoAfter(user, card, hours) {
  await age(card, hours);
  const u = await undo(user, card);
  ok(`  Undo after ${hours} hours: refused`, u.statusCode !== 200 || !(u.body.card && u.body.card.id !== card.id), [u.statusCode, u.body && u.body.error]);
}

// ── Fuel: the pages' own reads and writes ───────────────────────────────────

const FUEL_OPTS = require(path.join(ROOT, 'api/lib/fuel-options.js'));
const BULK = FUEL_OPTS.FUEL_CARDS.find(c => /bulk/i.test(c));
const FULL = (date, truck, gallons, o = {}) => Object.assign({ work_date: date, employee_username: o.employee || 'fuel.d', fuel_card: BULK, fuel_type: 'Diesel',
  mileage: 120500, truck_number: truck, beginning_meter: 0, ending_meter: 0, gallons, fueling_site: 'Shop yard', city_fueled: 'Millbrook', state: 'PA', tank_number: 2 }, o.body || {});
async function fuelEntry(user, body, o = {}) {
  const r = await fuelApi('POST', '/api/fuel-submissions', body, user);
  if (!(r.statusCode === 200 && r.body.entry)) throw new Error(`could not save a fuel entry: ${r.statusCode} ${flat(r.body)}`);
  const id = Number(r.body.entry.id);
  if (o.submit || o.approve) {
    const s = await fuelApi('POST', `/api/fuel-submissions?action=submit&id=${id}`, {}, user);
    if (s.statusCode !== 200) throw new Error(`could not submit ${id}: ${flat(s.body)}`);
  }
  if (o.approve) {
    const a = await fuelApi('POST', `/api/fuel-submissions?action=approve&id=${id}`, {}, 'fadmin');
    if (a.statusCode !== 200) throw new Error(`could not approve ${id}: ${flat(a.body)}`);
  }
  if (o.balance) {
    const b = await fuelApi('POST', '/api/fuel-submissions?action=balance', { ids: [id], balance_status: o.balance, balance_note: o.note || '' }, 'fadmin');
    if (b.statusCode !== 200) throw new Error(`could not mark ${id}: ${flat(b.body)}`);
  }
  return id;
}
async function fuelRow(id) { return (await q('SELECT * FROM fuel_submissions WHERE id = $1', [id]))[0] || null; }
async function ownFuel(user) { return ((await fuelApi('GET', '/api/fuel-submissions?from=2026-11-01&to=2026-12-31', null, user)).body || {}).entries || []; }
async function officeFuel() { return ((await fuelApi('GET', '/api/fuel-submissions?scope=all&status=submitted_approved&from=2026-11-01&to=2026-12-31', null, 'fadmin')).body || {}).entries || []; }
async function snapFuel() {
  return flat(await q(`SELECT id, user_id, status, balance_status, balance_note, work_date::text, employee_username, fuel_card, fuel_type, mileage, truck_number,
    beginning_meter, ending_meter, gallons, fueling_site, city_fueled, state, tank_number, updated_at FROM fuel_submissions WHERE company_code = $1 ORDER BY id`, [CO]));
}
async function fuelAudit(id, action) {
  return q('SELECT action, user_id, username FROM fuel_audit_log WHERE company_code = $1 AND entry_id = $2 AND ($3::text IS NULL OR action = $3) ORDER BY id',
    [CO, id, action || null]);
}

// ── fuel.create-draft ───────────────────────────────────────────────────────

const NEW_MSG = 'add a fuel entry for today: truck 412, 38 gallons, bulk fuel no card, diesel';
const NEW_IN = { truck_number: 412, gallons: 38, fuel_card: 'bulk fuel, no card', fuel_type: 'diesel' };

async function fuelCreate() {
  await whoMay('A new fuel draft: who may (a login with Fuel Submissions, on its own)', 'propose_fuel_entry', NEW_IN, NEW_MSG, [
    ['none.n', 'a login whose fuel grant is no_access', /do not have access to Fuel Submissions/],
    ['turf.x', 'a company admin with no fuel grant', /do not have access to Fuel Submissions/],
    ['fadmin', 'Fuel Admin with no Fuel Submissions', /do not have access to Fuel Submissions/],
    ['fuel.d', 'a field login', true],
    ['plat.a', 'a platform admin', true],
  ]);

  section('A new fuel draft: the card, the confirm, read back, Undo');
  await fresh();
  const before = await snapFuel();
  const tid = turnId();
  const p = await propose('fuel.d', 'propose_fuel_entry', NEW_IN, { message: NEW_MSG, turnId: tid });
  ok('the card: the day, who fueled, the card, the type, the truck, the gallons, a draft', p.card && p.card.kind === 'fuel.create-draft' && p.card.division === 'fuel'
    && blockRow(p.card, 'date') && /12\/18\/2026/.test(blockRow(p.card, 'date').after) && blockRow(p.card, 'employee').after === 'fuel.d'
    && blockRow(p.card, 'card').after === BULK && blockRow(p.card, 'type').after === 'Diesel' && /412/.test(blockRow(p.card, 'truck').after)
    && /38/.test(blockRow(p.card, 'gallons').after) && /Draft/.test(blockRow(p.card, 'status').after), p.error || p.card);
  if (!p.card) return;
  ok('  it says what is still to fill in before a submit', /Still to fill in/.test(flat(p.card.notes)), p.card.notes);
  ok('  no price or total on the card', !/\$|price|total/i.test(shown(p.card)), shown(p.card));
  ok('  nothing written before the confirm', await snapFuel() === before);
  const again = await propose('fuel.d', 'propose_fuel_entry', NEW_IN, { message: NEW_MSG, turnId: tid, thread: p.thread });
  ok('  the same turn sent again: the same card', again.card && again.card.id === p.card.id, again.card && again.card.id);
  const c1 = await confirmTwice('fuel.d', p.card);
  const mine = (await ownFuel('fuel.d')).filter(e => e.work_date === TODAY);
  ok('  read back through Fuel Submissions\' own list: one draft, as the card showed', mine.length === 1 && mine[0].status === 'draft' && Number(mine[0].truck_number) === 412
    && Number(mine[0].gallons) === 38 && mine[0].fuel_card === BULK && mine[0].fuel_type === 'Diesel' && mine[0].employee_username === 'fuel.d', mine);
  const res = c1.body.card.result || {};
  ok('  the result: saved, Undo offered, the fuel page told which entry', /Saved a fuel draft/.test(res.message || '') && res.undo && res.undo.offered
    && res.touched && res.touched.kind === 'fuel' && flat(res.touched.divisions) === '["fuel"]' && flat(res.touched.ids) === flat([String(mine[0] && mine[0].id)]), res);
  await logged(p.card, 'fuel-submissions', 'POST', 'fuel.d', 'fuel');
  const audit = mine[0] ? await fuelAudit(Number(mine[0].id)) : [];
  ok('  the handler\'s own audit row, in fuel.d\'s name', audit.length >= 1 && audit.every(a => Number(a.user_id) === IDS['fuel.d']), audit);

  section('A new fuel draft: a near copy warns, a stale card, Undo by a typed delete');
  const near = await propose('fuel.d', 'propose_fuel_entry', NEW_IN, { message: NEW_MSG });
  ok('the same truck on the same day again: a warning that it would be a second one', near.card && /You already have a draft for 12\/18 truck 412/.test(flat(near.card.warnings)),
    near.error || near.card);
  if (near.card) await cancel('fuel.d', near.card);
  const st = await propose('fuel.d', 'propose_fuel_entry', Object.assign({}, NEW_IN, { truck_number: 415, date: 'yesterday' }),
    { message: 'add a fuel entry for yesterday: truck 415, 38 gallons, bulk fuel no card, diesel' });
  await fuelEntry('fuel.d', { work_date: '2026-12-17', truck_number: 415, gallons: 20 });
  const stc = st.card ? await confirm('fuel.d', st.card) : null;
  ok('the same truck saved on the page meanwhile: the confirm is stale, and nothing more is written', stc && stc.statusCode === 409 && stc.body.card.status === 'stale'
    && (await ownFuel('fuel.d')).filter(e => e.work_date === '2026-12-17').length === 1, stc && stc.body);
  if (stc && stc.body.next) await cancel('fuel.d', stc.body.next);
  const u = await undo('fuel.d', p.card);
  ok('Undo opens a red delete card that asks for the day and truck typed', u.statusCode === 200 && u.body.card && u.body.card.kind === 'fuel.delete-draft'
    && u.body.card.confirm && u.body.card.confirm.typed === '12/18 truck 412', u.body);
  const wrong = u.body.card ? await confirm('fuel.d', u.body.card, { confirmText: '12/18' }) : null;
  ok('  the wrong text typed: refused, the draft still there', wrong && wrong.statusCode !== 200 && (await ownFuel('fuel.d')).some(e => e.work_date === TODAY), wrong && wrong.body);
  const uc = u.body.card ? await confirm('fuel.d', u.body.card, { confirmText: '12/18 truck 412' }) : null;
  ok('  typed as shown: the draft is deleted', uc && uc.body.card.status === 'done' && !(await ownFuel('fuel.d')).some(e => e.work_date === TODAY), uc && uc.body);

  section('A new fuel draft: what the user did not type is never put on it');
  const made = await propose('fuel.d', 'propose_fuel_entry', Object.assign({}, NEW_IN, { gallons: 40 }), { message: NEW_MSG });
  ok('gallons the user did not type: no card', !(made.card && made.card.status === 'proposed') && /not in what they typed|own/.test(made.error || ''), made.error || made.card);
  const card2 = await propose('fuel.d', 'propose_fuel_entry', Object.assign({}, NEW_IN, { fuel_card: 'Wex' }), { message: NEW_MSG });
  ok('a fuel card the user did not say: no card', !(card2.card && card2.card.status === 'proposed') && /did not say Wex/.test(card2.error || ''), card2.error || card2.card);
}

// ── The fuel PUT's compare-and-set (regression) ─────────────────────────────

async function stalePut() {
  section('Regression: a fuel PUT with a stale expectUpdatedAt is refused, nothing saved');
  const id = await fuelEntry('fuel.d', { work_date: '2026-12-10', truck_number: 430, gallons: 30 });
  const read = await fuelRow(id);
  const at = new Date(read.updated_at).toISOString();
  const first = await fuelApi('PUT', `/api/fuel-submissions?id=${id}`, { work_date: '2026-12-10', truck_number: 430, gallons: 31, expectUpdatedAt: at }, 'fuel.d');
  ok('sent with the time it was read: saved', first.statusCode === 200 && Number((await fuelRow(id)).gallons) === 31, [first.statusCode, first.body]);
  const snap = await snapFuel();
  const stale = await fuelApi('PUT', `/api/fuel-submissions?id=${id}`, { work_date: '2026-12-10', truck_number: 430, gallons: 99, expectUpdatedAt: at }, 'fuel.d');
  ok('sent again with the old time: 409 changed, the entry as it is now, nothing saved', stale.statusCode === 409 && stale.body.error === 'changed'
    && stale.body.entry && Number(stale.body.entry.gallons) === 31 && await snapFuel() === snap, [stale.statusCode, stale.body]);
  const bad = await fuelApi('PUT', `/api/fuel-submissions?id=${id}`, { work_date: '2026-12-10', truck_number: 430, gallons: 99, expectUpdatedAt: 'last week' }, 'fuel.d');
  ok('a time that is not a time: 400, nothing saved', bad.statusCode === 400 && await snapFuel() === snap, [bad.statusCode, bad.body]);
  const old = await fuelApi('PUT', `/api/fuel-submissions?id=${id}`, { work_date: '2026-12-10', truck_number: 430, gallons: 32 }, 'fuel.d');
  ok('a page open from before (no expectUpdatedAt): saved as before', old.statusCode === 200 && Number((await fuelRow(id)).gallons) === 32, [old.statusCode, old.body]);
  await fuelApi('DELETE', `/api/fuel-submissions?id=${id}`, null, 'fuel.d');
}

// ── fuel.edit-draft ─────────────────────────────────────────────────────────

async function fuelEdit() {
  section('A fuel draft\'s change: the card, the confirm, read back, Undo');
  const id = await fuelEntry('fuel.d', { work_date: '2026-12-16', truck_number: 412, gallons: 41, fuel_card: BULK, fuel_type: 'Diesel', employee_username: 'fuel.d' });
  await fuelEntry('fuel.e', { work_date: '2026-12-16', truck_number: 412, gallons: 55 });
  const msg = 'change the gallons on my Wednesday fuel draft to 44';
  const p = await propose('fuel.d', 'propose_fuel_entry_change', { date: 'Wednesday', set: { gallons: 44 } }, { message: msg });
  ok('the card: the gallons, 41 to 44, and nothing else', p.card && p.card.kind === 'fuel.edit-draft' && flat(rowKeys(p.card)) === '["gallons"]'
    && /41/.test(blockRow(p.card, 'gallons').before) && /44/.test(blockRow(p.card, 'gallons').after), p.error || p.card);
  if (!p.card) return;
  const item = await q('SELECT request FROM mathis_action_items WHERE action_id = $1', [p.card.id]);
  ok('  its PUT carries the draft\'s updated_at as expectUpdatedAt', item[0] && item[0].request.call.method === 'PUT'
    && Date.parse(item[0].request.call.body.expectUpdatedAt) === new Date((await fuelRow(id)).updated_at).getTime(), item[0] && item[0].request);
  const other = await propose('fuel.e', 'propose_fuel_entry_change', { date: 'Wednesday', set: { gallons: 44 } }, { message: msg });
  ok('  another login\'s card names only its own draft', other.card && other.card.record !== undefined && /41|55/.test(flat(blockRow(other.card, 'gallons')))
    && /55/.test(blockRow(other.card, 'gallons').before), other.error || other.card);
  if (other.card) await cancel('fuel.e', other.card);
  const c = await confirmTwice('fuel.d', p.card);
  const now = await fuelRow(id);
  ok('  read back: 44 gallons, still a draft', Number(now.gallons) === 44 && now.status === 'draft', now);
  await logged(p.card, 'fuel-submissions', 'PUT', 'fuel.d', 'fuel');
  ok('  Undo offered', c.body.card.result && c.body.card.result.undo && c.body.card.result.undo.offered, c.body.card.result);
  const u = await undo('fuel.d', p.card);
  ok('  Undo opens a card putting 41 back', u.statusCode === 200 && u.body.card && u.body.card.kind === 'fuel.edit-draft' && /41/.test(blockRow(u.body.card, 'gallons').after), u.body);
  const uc = u.body.card ? await confirm('fuel.d', u.body.card) : null;
  ok('  confirmed: 41 again', uc && uc.body.card.status === 'done' && Number((await fuelRow(id)).gallons) === 41, uc && uc.body);

  section('A fuel draft\'s change: changed on the page first, the card is stale');
  const p2 = await propose('fuel.d', 'propose_fuel_entry_change', { date: 'Wednesday', set: { gallons: 44 } }, { message: msg });
  await fuelApi('PUT', `/api/fuel-submissions?id=${id}`, Object.assign(FULL('2026-12-16', 412, 42), { fuel_card: BULK }), 'fuel.d');
  const snap = await snapFuel();
  const c2 = p2.card ? await confirm('fuel.d', p2.card) : null;
  ok('the confirm is stale, nothing more written', c2 && c2.statusCode === 409 && c2.body.card.status === 'stale' && await snapFuel() === snap, c2 && c2.body);
  if (c2 && c2.body.next) await cancel('fuel.d', c2.body.next);
  const p3 = await propose('fuel.d', 'propose_fuel_entry_change', { date: 'Wednesday', set: { gallons: 45 } }, { message: 'change the gallons on my Wednesday fuel draft to 45' });
  ok('a card made after it', p3.card && p3.card.status === 'proposed', p3.error || p3.card);
  if (p3.card) await demoted('fuel.d', p3.card, { fuel: 'no_access' }, async () => Number((await fuelRow(id)).gallons) === 42);
  if (p3.card) await cancel('fuel.d', p3.card);
  FUEL.wed = id;
}
const FUEL = {};

// ── fuel.submit ─────────────────────────────────────────────────────────────

async function fuelSubmit() {
  section('A fuel submit: incomplete refused; the card, the confirm, no Undo');
  const thin = await fuelEntry('fuel.d', { work_date: '2026-12-14', truck_number: 433, gallons: 12 });
  const r1 = await propose('fuel.d', 'propose_fuel_submit', { truck: 433 }, { message: 'submit my fuel draft for truck 433' });
  ok('a draft with fields still empty: no card, and they are named', !(r1.card && r1.card.status === 'proposed') && /Fuel Card|Mileage|Fueling Site/i.test(r1.error || r1.refused || ''),
    r1.error || r1.card);
  const id = FUEL.wed;
  const p = await propose('fuel.d', 'propose_fuel_submit', { date: 'Wednesday' }, { message: 'submit my Wednesday fuel entry' });
  ok('a complete draft: the card, draft to submitted, no Undo', p.card && p.card.kind === 'fuel.submit' && /Submitted/.test(blockRow(p.card, 'status').after)
    && /Draft/.test(blockRow(p.card, 'status').before) && /No Undo|cannot be undone|no undo/i.test(shown(p.card)), p.error || p.card);
  if (!p.card) return;
  const c = await confirmTwice('fuel.d', p.card);
  ok('  read back: submitted', (await fuelRow(id)).status === 'submitted', await fuelRow(id));
  ok('  no Undo offered', !(c.body.card.result && c.body.card.result.undo && c.body.card.result.undo.offered), c.body.card.result);
  await logged(p.card, 'fuel-submissions', 'POST', 'fuel.d', 'fuel');
  const again = await propose('fuel.d', 'propose_fuel_entry_change', { date: 'Wednesday', set: { gallons: 50 } }, { message: 'change the gallons on my Wednesday fuel draft to 50' });
  ok('  a submitted entry is not the field login\'s to change', !(again.card && again.card.status === 'proposed'), again.error || again.card);
  const dup = await fuelEntry('fuel.d', FULL('2026-12-16', 412, 42));
  const d = await propose('fuel.d', 'propose_fuel_submit', { date: 'Wednesday' }, { message: 'submit my Wednesday fuel entry' });
  ok('a copy of a submitted fill-up: refused, it would be a duplicate', !(d.card && d.card.status === 'proposed') && /already|duplicate|same/i.test(d.error || d.refused || ''), d.error || d.card);
  await fuelApi('DELETE', `/api/fuel-submissions?id=${dup}`, null, 'fuel.d');
  await fuelApi('DELETE', `/api/fuel-submissions?id=${thin}`, null, 'fuel.d');
}

// ── fuel.delete-draft ───────────────────────────────────────────────────────

async function fuelDelete() {
  section('A fuel draft\'s delete: only one\'s own draft, the typed day and truck, Undo saves it again');
  const id = await fuelEntry('fuel.d', FULL('2026-12-15', 418, 26));
  const msg = 'delete my Tuesday fuel draft for truck 418';
  const other = await propose('fuel.e', 'propose_fuel_entry_delete', { date: 'Tuesday', truck: 418 }, { message: msg });
  ok('another login: no card for fuel.d\'s draft', !(other.card && other.card.status === 'proposed'), other.error || other.card);
  if (other.card) await cancel('fuel.e', other.card);
  const sub = await propose('fuel.d', 'propose_fuel_entry_delete', { date: 'Wednesday', truck: 412 }, { message: 'delete my Wednesday fuel entry for truck 412' });
  ok('a submitted entry: no card', !(sub.card && sub.card.status === 'proposed'), sub.error || sub.card);
  const p = await propose('fuel.d', 'propose_fuel_entry_delete', { date: 'Tuesday', truck: 418 }, { message: msg });
  ok('the card: red, the day and truck typed', p.card && p.card.kind === 'fuel.delete-draft' && p.card.danger && p.card.confirm && p.card.confirm.typed === '12/15 truck 418',
    p.error || p.card);
  if (!p.card) return;
  const none = await confirm('fuel.d', p.card);
  ok('  nothing typed: refused, the draft still there', none.statusCode !== 200 && await fuelRow(id), none.body);
  const c = await confirmTwice('fuel.d', p.card, { confirmText: '12/15 truck 418' });
  ok('  typed: the draft is gone', !(await fuelRow(id)), await fuelRow(id));
  await logged(p.card, 'fuel-submissions', 'DELETE', 'fuel.d', 'fuel');
  const audit = await fuelAudit(id, 'DELETE');
  ok('  the handler\'s audit row keeps a copy, in fuel.d\'s name', audit.length === 1 && Number(audit[0].user_id) === IDS['fuel.d'], audit);
  const u = await undo('fuel.d', p.card);
  ok('Undo opens a card saving it again as a new draft', u.statusCode === 200 && u.body.card && u.body.card.kind === 'fuel.create-draft' && /418/.test(blockRow(u.body.card, 'truck').after),
    u.body);
  const uc = u.body.card ? await confirm('fuel.d', u.body.card) : null;
  ok('  confirmed: the draft is back, as it was', uc && uc.body.card.status === 'done'
    && (await ownFuel('fuel.d')).some(e => e.work_date === '2026-12-15' && Number(e.truck_number) === 418 && Number(e.gallons) === 26 && e.status === 'draft'), uc && uc.body);
}

// ── Fuel Admin: approve and un-approve, the balance mark ────────────────────

async function fuelApprove() {
  const id = await fuelEntry('fuel.e', FULL('2026-12-11', 501, 61, { employee: 'fuel.e' }), { submit: true });
  const msg = 'approve the 12/11 fill-up for truck 501';
  await whoMay('Fuel Admin\'s approval: who may (Fuel Admin only)', 'propose_fuel_approval', { date: '12/11', truck: 501, approve: true }, msg, [
    ['fuel.d', 'a fuel-only login', /Only Fuel Admin/],
    ['turf.x', 'a company admin with no Fuel Admin', /Only Fuel Admin/],
    ['fadmin', 'Fuel Admin', true],
    ['fboth', 'a login with Fuel Admin at level 2', true],
    ['plat.a', 'a platform admin', true],
  ]);

  section('An approval: the card, the confirm, read back, Undo');
  const p = await propose('fadmin', 'propose_fuel_approval', { date: '12/11', truck: 501, approve: true }, { message: msg });
  ok('the card: submitted to approved, the entry named', p.card && p.card.kind === 'fueladmin.approve-unapprove' && p.card.division === 'fuel_admin'
    && /Approved/.test(blockRow(p.card, 'status').after) && /Submitted/.test(blockRow(p.card, 'status').before) && /12\/11 truck 501/.test(p.card.record), p.error || p.card);
  if (!p.card) return;
  const keysOf = card => (card.blocks || []).flatMap(bl => bl.rows || []).map(r => r.key);
  ok('  one\'s own fill-up: "Submitted by fuel.e" once, no Employee line saying it again', blockRow(p.card, 'owner') && blockRow(p.card, 'owner').after === 'fuel.e'
    && !keysOf(p.card).includes('employee'), keysOf(p.card));
  {
    const other = await fuelEntry('fuel.e', FULL('2026-12-12', 509, 22), { submit: true });
    const po = await propose('fadmin', 'propose_fuel_approval', { date: '12/12', truck: 509, approve: true }, { message: 'approve the 12/12 fill-up for truck 509' });
    ok('  a fill-up submitted for someone else: both who submitted it and who fueled', po.card && blockRow(po.card, 'owner').after === 'fuel.e'
      && blockRow(po.card, 'employee') && blockRow(po.card, 'employee').after === 'fuel.d', po.error || (po.card && keysOf(po.card)));
    if (po.card) await cancel('fadmin', po.card);
    await q('DELETE FROM fuel_submissions WHERE id = $1', [other]);
  }
  await confirmTwice('fadmin', p.card);
  ok('  read back through Fuel Admin\'s list: approved', (await officeFuel()).some(e => Number(e.id) === id && e.status === 'approved'));
  await logged(p.card, 'fuel-submissions', 'POST', 'fadmin', 'fuel_admin');
  ok('  the handler\'s APPROVE audit row in fadmin\'s name', (await fuelAudit(id)).some(a => /APPROVE/i.test(a.action) && Number(a.user_id) === IDS.fadmin), await fuelAudit(id));
  const u = await undo('fadmin', p.card);
  ok('  Undo opens an un-approve card', u.statusCode === 200 && u.body.card && u.body.card.kind === 'fueladmin.approve-unapprove' && /Submitted/.test(blockRow(u.body.card, 'status').after), u.body);
  const uc = u.body.card ? await confirm('fadmin', u.body.card) : null;
  ok('  confirmed: submitted again', uc && uc.body.card.status === 'done' && (await fuelRow(id)).status === 'submitted', uc && uc.body);

  section('An un-approve says it clears the balance mark; its Undo puts the mark back');
  await fuelApi('POST', `/api/fuel-submissions?action=approve&id=${id}`, {}, 'fadmin');
  await fuelApi('POST', '/api/fuel-submissions?action=balance', { ids: [id], balance_status: 'issue', balance_note: 'Card swiped twice' }, 'fadmin');
  const un = await propose('fadmin', 'propose_fuel_approval', { date: '12/11', truck: 501, approve: false }, { message: 'unapprove the 12/11 fill-up for truck 501' });
  ok('the card: approved to submitted, and the issue mark cleared', un.card && /Submitted/.test(blockRow(un.card, 'status').after)
    && blockRow(un.card, 'balance') && /Issue/i.test(blockRow(un.card, 'balance').before) && /Not balanced|Pending/i.test(blockRow(un.card, 'balance').after), un.error || un.card);
  if (!un.card) return;
  await confirm('fadmin', un.card);
  const r1 = await fuelRow(id);
  ok('  read back: submitted, the mark pending', r1.status === 'submitted' && r1.balance_status === 'pending', r1);
  const uu = await undo('fadmin', un.card);
  const uuc = uu.body.card ? await confirm('fadmin', uu.body.card) : null;
  const r2 = await fuelRow(id);
  ok('  Undo: approved again, with the issue mark and its note back', uuc && uuc.body.card.status === 'done' && r2.status === 'approved' && r2.balance_status === 'issue'
    && r2.balance_note === 'Card swiped twice', [uu.body, uuc && uuc.body, r2]);
  FUEL.e501 = id;
}

async function fuelBalance() {
  section('The balance mark: one approved entry, the note only with an issue, Undo');
  const id = await fuelEntry('fuel.e', FULL('2026-12-09', 502, 48, { employee: 'fuel.e' }), { approve: true });
  const msg = 'mark the 12/9 fill-up for truck 502 balanced';
  const no = await propose('fuel.d', 'propose_fuel_balance', { date: '12/9', truck: 502, mark: 'balanced' }, { message: msg });
  ok('a fuel-only login: no card', !(no.card && no.card.status === 'proposed') && /Only Fuel Admin/.test(no.error || ''), no.error || no.card);
  const p = await propose('fadmin', 'propose_fuel_balance', { date: '12/9', truck: 502, mark: 'balanced' }, { message: msg });
  ok('the card: not balanced to balanced', p.card && p.card.kind === 'fueladmin.balance' && /Balanced/.test(blockRow(p.card, 'balance').after), p.error || p.card);
  if (!p.card) return;
  await confirmTwice('fadmin', p.card);
  ok('  read back: balanced', (await fuelRow(id)).balance_status === 'balanced', await fuelRow(id));
  const u = await undo('fadmin', p.card);
  const uc = u.body.card ? await confirm('fadmin', u.body.card) : null;
  ok('  Undo: not balanced again', uc && uc.body.card.status === 'done' && (await fuelRow(id)).balance_status === 'pending', [u.body, uc && uc.body]);
  const iss = await propose('fadmin', 'propose_fuel_balance', { date: '12/9', truck: 502, mark: 'issue', note: 'Not on the statement' },
    { message: 'flag the 12/9 fill-up for truck 502 as an issue: Not on the statement' });
  ok('an issue with the user\'s note', iss.card && /Issue/.test(blockRow(iss.card, 'balance').after) && /Not on the statement/.test(flat(blockRow(iss.card, 'balance_note'))), iss.error || iss.card);
  if (iss.card) await confirm('fadmin', iss.card);
  ok('  read back: an issue, with the note', (await fuelRow(id)).balance_status === 'issue' && (await fuelRow(id)).balance_note === 'Not on the statement', await fuelRow(id));
  const made = await propose('fadmin', 'propose_fuel_balance', { date: '12/9', truck: 502, mark: 'issue', note: 'Driver error' }, { message: 'flag the 12/9 fill-up for truck 502 as an issue' });
  ok('a note the user did not type: no card', !(made.card && made.card.status === 'proposed'), made.error || made.card);
  const sub = await fuelEntry('fuel.e', FULL('2026-12-08', 503, 30, { employee: 'fuel.e' }), { submit: true });
  const notYet = await propose('fadmin', 'propose_fuel_balance', { date: '12/8', truck: 503, mark: 'balanced' }, { message: 'mark the 12/8 fill-up for truck 503 balanced' });
  ok('an entry not yet approved: no card', !(notYet.card && notYet.card.status === 'proposed'), notYet.error || notYet.card);
  FUEL.e502 = id;
  FUEL.e503 = sub;
}

// ── Fuel Admin: the office's correction and delete ──────────────────────────

async function fuelOffice() {
  section('Fuel Admin\'s correction: the card says the balance mark is cleared; the confirm, Undo');
  const id = FUEL.e502;
  const msg = 'change the gallons on the 12/9 fill-up for truck 502 to 46';
  const no = await propose('fuel.d', 'propose_fuel_office_edit', { date: '12/9', truck: 502, set: { gallons: 46 } }, { message: msg });
  ok('a fuel-only login: no card', !(no.card && no.card.status === 'proposed') && /Only Fuel Admin/.test(no.error || ''), no.error || no.card);
  const p = await propose('fadmin', 'propose_fuel_office_edit', { date: '12/9', truck: 502, set: { gallons: 46 } }, { message: msg });
  ok('the card: 48 to 46 gallons, and the issue mark cleared', p.card && p.card.kind === 'fueladmin.edit' && /46/.test(blockRow(p.card, 'gallons').after)
    && /48/.test(blockRow(p.card, 'gallons').before) && /clear|balanc/i.test(shown(p.card)), p.error || p.card);
  if (!p.card) return;
  await confirmTwice('fadmin', p.card);
  const r = await fuelRow(id);
  ok('  read back: 46 gallons, still approved, the mark back to pending', Number(r.gallons) === 46 && r.status === 'approved' && r.balance_status === 'pending', r);
  ok('  the handler\'s UPDATE audit row in fadmin\'s name', (await fuelAudit(id)).some(a => /UPDATE|EDIT/i.test(a.action) && Number(a.user_id) === IDS.fadmin), await fuelAudit(id));
  const u = await undo('fadmin', p.card);
  const uc = u.body.card ? await confirm('fadmin', u.body.card) : null;
  const r2 = await fuelRow(id);
  ok('  the Undo card shows the issue mark and its note put back', u.body.card && /issue/i.test((blockRow(u.body.card, 'balance') || {}).after || '')
    && (blockRow(u.body.card, 'balance_note') || {}).after === 'Not on the statement', u.body.card && u.body.card.blocks);
  ok('  Undo: 48 gallons, and the issue mark with its note back', uc && uc.body.card.status === 'done' && Number(r2.gallons) === 48 && r2.balance_status === 'issue'
    && r2.balance_note === 'Not on the statement', [u.body, uc && uc.body, r2]);
  const draft = await fuelEntry('fuel.e', FULL('2026-12-07', 504, 20, { employee: 'fuel.e' }));
  const dr = await propose('fadmin', 'propose_fuel_office_edit', { date: '12/7', truck: 504, set: { gallons: 21 } }, { message: 'change the gallons on the 12/7 fill-up for truck 504 to 21' });
  ok('a draft (still its owner\'s): no card', !(dr.card && dr.card.status === 'proposed'), dr.error || dr.card);
  FUEL.draft504 = draft;

  section('Fuel Admin\'s delete: red, the typed day and truck, no Undo, the audit copy');
  const del = FUEL.e503;
  const no2 = await propose('fuel.d', 'propose_fuel_office_delete', { date: '12/8', truck: 503 }, { message: 'delete the 12/8 fill-up for truck 503' });
  ok('a fuel-only login: no card', !(no2.card && no2.card.status === 'proposed') && /Only Fuel Admin/.test(no2.error || ''), no2.error || no2.card);
  const d = await propose('fadmin', 'propose_fuel_office_delete', { date: '12/8', truck: 503 }, { message: 'delete the 12/8 fill-up for truck 503' });
  ok('the card: red, typed "12/8 truck 503", no Undo said', d.card && d.card.kind === 'fueladmin.delete' && d.card.danger && d.card.confirm && d.card.confirm.typed === '12/8 truck 503',
    d.error || d.card);
  if (!d.card) return;
  const wrong = await confirm('fadmin', d.card, { confirmText: '503' });
  ok('  the wrong text: refused, the entry still there', wrong.statusCode !== 200 && await fuelRow(del), wrong.body);
  const c = await confirmTwice('fadmin', d.card, { confirmText: '12/8 truck 503' });
  ok('  typed: gone, and no Undo offered', !(await fuelRow(del)) && !(c.body.card.result && c.body.card.result.undo && c.body.card.result.undo.offered), c.body.card.result);
  ok('  the handler\'s DELETE audit row keeps a copy, in fadmin\'s name', (await fuelAudit(del, 'DELETE')).some(a => Number(a.user_id) === IDS.fadmin), await fuelAudit(del));
  await logged(d.card, 'fuel-submissions', 'DELETE', 'fadmin', 'fuel_admin');
}

// ── Fuel Admin: the vehicle list ────────────────────────────────────────────

async function vehRow(n) { return (await q('SELECT * FROM fuel_vehicles WHERE company_code = $1 AND truck_number = $2', [CO, n]))[0] || null; }
async function vehicles() {
  section('The vehicle list: who may, a truck added, changed, Undo');
  const add = { truck_number: 615, vin: '1FDUF5HT0GEA00001', make: 'Ford', model_year: 2016 };
  const msg = 'add truck 615 to the vehicle list, VIN 1FDUF5HT0GEA00001, Ford, 2016';
  const no = await propose('fuel.d', 'propose_fuel_vehicle', add, { message: msg });
  ok('a fuel-only login: no card', !(no.card && no.card.status === 'proposed') && /Only Fuel Admin/.test(no.error || ''), no.error || no.card);
  const p = await propose('fadmin', 'propose_fuel_vehicle', add, { message: msg });
  ok('the card: a new truck 615, its VIN, make and year', p.card && p.card.kind === 'fuel.vehicle.create-edit' && /1FDUF5HT0GEA00001/.test(shown(p.card))
    && /Ford/.test(shown(p.card)) && /2016/.test(shown(p.card)), p.error || p.card);
  if (!p.card) return;
  await confirmTwice('fadmin', p.card);
  const v = await vehRow(615);
  ok('  read back through the vehicle list: truck 615', v && v.vin === '1FDUF5HT0GEA00001' && v.make === 'Ford' && Number(v.model_year) === 2016 && v.active === true, v);
  const list = ((await vehApi('GET', '/api/fuel-vehicles?include_inactive=1', null, 'fadmin')).body || {}).vehicles || [];
  ok('  and the page\'s own GET lists it', list.some(x => Number(x.truck_number) === 615), list);
  await logged(p.card, 'fuel-vehicles', 'POST', 'fadmin', 'fuel_admin');
  const e = await propose('fadmin', 'propose_fuel_vehicle', { truck_number: 615, active: false, notes: 'Sold at auction' }, { message: 'retire truck 615, notes: Sold at auction' });
  ok('a change: retired, the note', e.card && /Sold at auction/.test(shown(e.card)) && /Retired|No|inactive/i.test(shown(e.card)), e.error || e.card);
  if (e.card) await confirm('fadmin', e.card);
  ok('  read back: retired', (await vehRow(615)).active === false && (await vehRow(615)).notes === 'Sold at auction', await vehRow(615));
  const u = e.card ? await undo('fadmin', e.card) : { body: {} };
  const uc = u.body.card ? await confirm('fadmin', u.body.card) : null;
  ok('  Undo: active again, no note', uc && uc.body.card.status === 'done' && (await vehRow(615)).active === true && !(await vehRow(615)).notes, [u.body, uc && uc.body]);

  section('The vehicle list: a truck deleted with its number typed, Undo adds it back');
  const d = await propose('fadmin', 'propose_fuel_vehicle_delete', { truck_number: 615 }, { message: 'delete truck 615 from the vehicle list' });
  ok('the card: red, typed "615"', d.card && d.card.kind === 'fuel.vehicle.delete' && d.card.danger && d.card.confirm && d.card.confirm.typed === '615', d.error || d.card);
  if (!d.card) return;
  const wrong = await confirm('fadmin', d.card, { confirmText: '651' });
  ok('  the wrong number: refused, still listed', wrong.statusCode !== 200 && await vehRow(615), wrong.body);
  await confirmTwice('fadmin', d.card, { confirmText: '615' });
  ok('  typed: gone from the list', !(await vehRow(615)));
  await logged(d.card, 'fuel-vehicles', 'DELETE', 'fadmin', 'fuel_admin');
  const u2 = await undo('fadmin', d.card);
  const uc2 = u2.body.card ? await confirm('fadmin', u2.body.card) : null;
  ok('  Undo: truck 615 back with its VIN', uc2 && uc2.body.card.status === 'done' && (await vehRow(615)) && (await vehRow(615)).vin === '1FDUF5HT0GEA00001', [u2.body, uc2 && uc2.body]);
  const x = await propose('fadmin', 'propose_fuel_vehicle_delete', { truck_number: 999 }, { message: 'delete truck 999 from the vehicle list' });
  ok('a truck not on the list: no card', !(x.card && x.card.status === 'proposed'), x.error || x.card);
}

// ── Fuel Admin: saved statement matches ─────────────────────────────────────

async function matches() {
  const save = await matchApi('POST', '/api/fuel-statement-matches', { account: 'Ridgeline', period_start: '2026-11-01', period_end: '2026-11-30', lines: [
    { truck_number: 412, ours: 100, statement: 100, difference: 0, fills: 3, verdict: 'match' },
    { truck_number: 501, ours: 80, statement: 95, difference: -15, fills: 2, verdict: 'variance' },
  ] }, 'fadmin');
  ok('(setup) Fuel Admin saves a November match on the page', save.statusCode === 200 && save.body.match, [save.statusCode, save.body]);
  const matchId = save.body.match && Number(save.body.match.id);
  const line = async () => (await q('SELECT * FROM fuel_statement_lines WHERE match_id = $1 AND truck_number = 501', [matchId]))[0] || null;

  section('A statement line ticked: who may, the card, the confirm, Undo');
  const msg = 'tick truck 501 on the Ridgeline November match as resolved, note: Second card found';
  const inp = { match: 'Ridgeline November', truck_number: 501, resolved: true, note: 'Second card found' };
  const no = await propose('fuel.d', 'propose_fuel_match_line', inp, { message: msg });
  ok('a fuel-only login: no card', !(no.card && no.card.status === 'proposed') && /Only Fuel Admin/.test(no.error || ''), no.error || no.card);
  const p = await propose('fadmin', 'propose_fuel_match_line', inp, { message: msg });
  ok('the card: truck 501\'s line, resolved, the note', p.card && p.card.kind === 'fuel.match.tick' && /Yes|Resolved/i.test(blockRow(p.card, 'resolved').after)
    && /Second card found/.test(blockRow(p.card, 'line_note').after), p.error || p.card);
  if (!p.card) return;
  await confirmTwice('fadmin', p.card);
  const l = await line();
  ok('  read back: resolved by fadmin, the note', l.resolved === true && l.resolution_note === 'Second card found' && Number(l.resolved_by_user_id) === IDS.fadmin, l);
  const got = await matchApi('GET', `/api/fuel-statement-matches?id=${matchId}`, null, 'fadmin');
  ok('  and the page\'s own GET shows it ticked', (got.body.lines || []).some(x => Number(x.truck_number) === 501 && x.resolved === true), got.body);
  await logged(p.card, 'fuel-statement-matches', 'PATCH', 'fadmin', 'fuel_admin');
  const audit = await q('SELECT action, user_id FROM fuel_match_audit_log WHERE company_code = $1 AND match_id = $2 ORDER BY id', [CO, matchId]);
  ok('  the handler\'s TICK audit row in fadmin\'s name', audit.some(a => /TICK/i.test(a.action) && Number(a.user_id) === IDS.fadmin), audit);
  const u = await undo('fadmin', p.card);
  const uc = u.body.card ? await confirm('fadmin', u.body.card) : null;
  const l2 = await line();
  ok('  Undo: un-ticked, no note', uc && uc.body.card.status === 'done' && l2.resolved === false && !l2.resolution_note, [u.body, uc && uc.body, l2]);

  section('A saved match deleted: red, its account and month typed, no Undo');
  const d = await propose('fadmin', 'propose_fuel_match_delete', { match: 'Ridgeline November' }, { message: 'delete the Ridgeline November statement match' });
  ok('the card: red, typed "Ridgeline November 2026"', d.card && d.card.kind === 'fuel.match.delete' && d.card.danger && d.card.confirm && d.card.confirm.typed === 'Ridgeline November 2026',
    d.error || d.card);
  if (!d.card) return;
  const wrong = await confirm('fadmin', d.card, { confirmText: 'Ridgeline' });
  ok('  the wrong text: refused, the match still there', wrong.statusCode !== 200 && (await q('SELECT id FROM fuel_statement_matches WHERE id = $1', [matchId])).length === 1, wrong.body);
  const c = await confirmTwice('fadmin', d.card, { confirmText: 'Ridgeline November 2026' });
  ok('  typed: the match and its lines are gone, no Undo offered', (await q('SELECT id FROM fuel_statement_matches WHERE id = $1', [matchId])).length === 0
    && (await q('SELECT id FROM fuel_statement_lines WHERE match_id = $1', [matchId])).length === 0
    && !(c.body.card.result && c.body.card.result.undo && c.body.card.result.undo.offered), c.body.card.result);
  ok('  the result tells the fuel office which match', c.body.card.result && c.body.card.result.touched && c.body.card.result.touched.kind === 'fuel-match'
    && flat(c.body.card.result.touched.ids) === flat([String(matchId)]), c.body.card.result);
  await logged(d.card, 'fuel-statement-matches', 'DELETE', 'fadmin', 'fuel_admin');
}

// ── The driver page: a haul's report ────────────────────────────────────────

const blob = (k, v) => q(`INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  [`${CO}:${k}`, JSON.stringify(v)]);
const HAULS = () => ({ assignments: {
  [TODAY]: [
    { id: 'as-1', driver: 'Avery Lane', start: '07:00', end: '15:30', customer: 'Oak Street Paving', material: '#57 stone', location: 'North pit', rate: 95, total: 1235 },
    { id: 'as-2', driver: 'Avery Lane', start: '13:00', end: '16:00', customer: 'Pine Ridge Lot', material: 'Fill', location: 'South pit', rate: 80, total: 240 },
    { id: 'as-3', driver: 'Blake Moss', start: '07:00', end: '15:00', customer: 'Cedar Court', material: 'Asphalt', location: 'Plant', rate: 110, total: 990 },
  ],
} });
async function reportRow(id) { return (await q('SELECT * FROM trucking_driver_reports WHERE company_code = $1 AND assignment_id = $2', [CO, id]))[0] || null; }
async function driverReport() {
  await blob('fct_trucking_schedule', HAULS());
  await blob('fct_trucking_driver_logins', { map: { 'drv.a': 'Avery Lane', 'drv.b': 'Blake Moss' } });
  const msg = 'report 12 loads, 260 tons on my 7am haul, tickets 4411 and 4412';
  const inp = { start: '7am', loads: 12, tons: 260, tickets: '4411 and 4412' };
  await whoMay('A haul report: who may (a driver, on a haul of their own schedule)', 'propose_haul_report', inp, msg, [
    ['none.n', 'a login whose driver grant is no_access', /do not have access to the driver page/],
    ['fuel.d', 'a fuel login with no driver page', /do not have access to the driver page/],
    ['drv.none', 'a driver whose login is not linked', /not linked to a driver/],
    ['drv.a', 'Avery Lane\'s login', true],
  ]);
  const other = await propose('drv.b', 'propose_haul_report', { job: 'Oak Street', loads: 12, tons: 260 }, { message: 'report 12 loads, 260 tons on my Oak Street haul' });
  ok('another driver naming Avery\'s haul: no card for it', !(other.card && other.card.status === 'proposed' && /Oak Street/.test(other.card.record || '')), other.error || other.card);
  if (other.card) await cancel('drv.b', other.card);

  section('A haul report: the card, the confirm, read back, Undo');
  const p = await propose('drv.a', 'propose_haul_report', inp, { message: msg });
  ok('the card: the 7am Oak Street haul, 12 loads, 260 tons, the tickets, the scheduled times as the start and end', p.card && p.card.kind === 'driver.report'
    && p.card.division === 'driver' && /7:00 AM/.test(p.card.record) && /Oak Street/.test(p.card.record) && /12/.test(blockRow(p.card, 'loads').after)
    && /260/.test(blockRow(p.card, 'tons').after) && /4411 and 4412/.test(blockRow(p.card, 'tickets').after) && /7:00 AM/.test(blockRow(p.card, 'actual_start').after)
    && /3:30 PM/.test(blockRow(p.card, 'actual_end').after), p.error || p.card);
  if (!p.card) return;
  ok('  no rate or total on the card', !/\$|\b95\b|1,?235|rate|total/i.test(shown(p.card)), shown(p.card));
  ok('  it says the scheduled times were taken as the actual ones', /scheduled/i.test(flat(p.card.notes)), p.card.notes);
  const c = await confirmTwice('drv.a', p.card);
  const r = await reportRow('as-1');
  ok('  read back: the report filed under Avery Lane', r && Number(r.loads) === 12 && Number(r.tons) === 260 && r.tickets === '4411 and 4412' && r.actual_start === '07:00'
    && r.actual_end === '15:30', r);
  const page = await drvApi('GET', `/api/driver/schedule?from=${TODAY}&to=${TODAY}`, null, 'drv.a');
  const as1 = ((page.body.days || [])[0] || { assignments: [] }).assignments.find(a => a.id === 'as-1');
  ok('  and the driver page\'s own GET shows it reported', as1 && as1.report && Number(as1.report.loads) === 12, page.body);
  await logged(p.card, 'driver/schedule', 'POST', 'drv.a', 'driver');
  ok('  a first report has no Undo, and says so', !(c.body.card.result && c.body.card.result.undo && c.body.card.result.undo.offered), c.body.card.result);

  section('A haul report updated: the changes only, Undo puts the report back');
  const p2 = await propose('drv.a', 'propose_haul_report', { start: '7am', loads: 13, notes: 'Waited an hour at the plant' },
    { message: 'change my 7am haul to 13 loads, notes: Waited an hour at the plant' });
  ok('the card: 12 to 13 loads, the note', p2.card && /12/.test(blockRow(p2.card, 'loads').before) && /13/.test(blockRow(p2.card, 'loads').after)
    && /Waited an hour/.test(blockRow(p2.card, 'report_notes').after), p2.error || p2.card);
  if (!p2.card) return;
  const c2 = await confirm('drv.a', p2.card);
  ok('  read back: 13 loads, the note, the tons kept', Number((await reportRow('as-1')).loads) === 13 && Number((await reportRow('as-1')).tons) === 260
    && (await reportRow('as-1')).notes === 'Waited an hour at the plant', await reportRow('as-1'));
  const u = await undo('drv.a', p2.card);
  const uc = u.body.card ? await confirm('drv.a', u.body.card) : null;
  ok('  Undo: 12 loads and no note again', c2.body.card.status === 'done' && uc && uc.body.card.status === 'done' && Number((await reportRow('as-1')).loads) === 12
    && !(await reportRow('as-1')).notes, [u.body, uc && uc.body]);

  section('A haul report: the haul moved to another driver after the card, the confirm is refused');
  const p3 = await propose('drv.a', 'propose_haul_report', { start: '1pm', loads: 3, tons: 66 }, { message: 'report 3 loads, 66 tons on my 1pm haul' });
  ok('a card for the 1pm Pine Ridge haul', p3.card && /Pine Ridge/.test(p3.card.record || ''), p3.error || p3.card);
  const moved = HAULS();
  moved.assignments[TODAY][1].driver = 'Blake Moss';
  await blob('fct_trucking_schedule', moved);
  const c3 = p3.card ? await confirm('drv.a', p3.card) : null;
  ok('  the confirm: not done, nothing filed for the haul', c3 && c3.body.card && c3.body.card.status !== 'done' && !(await reportRow('as-2')), c3 && c3.body);
  if (c3 && c3.body.next) await cancel('drv.a', c3.body.next);
  const made = await propose('drv.a', 'propose_haul_report', { start: '7am', loads: 14 }, { message: 'report 12 loads on my 7am haul' });
  ok('a figure the user did not type: no card', !(made.card && made.card.status === 'proposed'), made.error || made.card);
}

// ── Quarry Sales drafts ─────────────────────────────────────────────────────

// The quarry's Manage Lists blob: its buckets as it names them.
const LISTS = { location: [{ id: 'loc-n', name: 'North Pit' }, { id: 'loc-s', name: 'South Pit' }],
  employees: [{ id: 'emp-a', name: 'Robin qs.a' }, { id: 'emp-b', name: 'Kai Ortiz' }],
  customer: [{ id: 'cus-r', name: 'Ridge Builders' }, { id: 'cus-m', name: 'Maple Grove Homes' }],
  product: [{ id: 'pr-57', name: '#57 Stone' }, { id: 'pr-cr', name: 'Crusher Run' }] };
async function saleRow(id) { return (await q('SELECT * FROM quarry_sales_submissions WHERE id = $1', [id]))[0] || null; }
async function ownSales(user) { return ((await salesApi('GET', '/api/quarry-sales-submissions', null, user)).body || {}).entries || []; }
async function sale(user, body, o = {}) {
  const r = await salesApi('POST', '/api/quarry-sales-submissions', Object.assign({ work_date: TODAY }, body), user);
  if (!(r.statusCode === 200 && r.body.entry)) throw new Error(`could not save a sale: ${r.statusCode} ${flat(r.body)}`);
  return Number(r.body.entry.id);
}
async function salesDrafts() {
  await blob('fct_quarry_lists', LISTS);
  const msg = 'save a sale draft: Ridge Builders, 22 tons of #57, North Pit, $14.50 a ton, cash';
  const inp = { customer: 'Ridge Builders', tons: 22, product: '#57', location: 'North Pit', price_per_ton: 14.5, payment: 'cash' };
  await whoMay('A new sale draft: who may (a login with Quarry Sales, on its own form)', 'propose_sale_draft', inp, msg, [
    ['none.n', 'a login whose Quarry Sales grant is no_access', /do not have access to Quarry Sales/],
    ['qoffice', 'the quarry office with no Quarry Sales', /do not have access to Quarry Sales/],
    ['qs.a', 'a Quarry Sales login', true],
    ['plat.a', 'a platform admin', true],
  ]);

  section('A new sale draft: the card, the confirm, read back, Undo by a typed delete');
  const p = await propose('qs.a', 'propose_sale_draft', inp, { message: msg });
  ok('the card: the day, the pit, who sold it (the form\'s own pick), the customer, the product, tons, price, amount, payment', p.card && p.card.kind === 'qsales.draft.create'
    && p.card.division === 'quarry_sales' && /12\/18\/2026/.test(blockRow(p.card, 'date').after) && blockRow(p.card, 'location').after === 'North Pit'
    && blockRow(p.card, 'employee').after === 'Robin qs.a' && blockRow(p.card, 'customer').after === 'Ridge Builders' && blockRow(p.card, 'product').after === '#57 Stone'
    && /22/.test(blockRow(p.card, 'tons').after) && /14\.50/.test(blockRow(p.card, 'price').after) && /319\.00/.test(blockRow(p.card, 'amount').after)
    && blockRow(p.card, 'payment').after === 'Cash', p.error || p.card);
  if (!p.card) return;
  await confirmTwice('qs.a', p.card);
  const mine = await ownSales('qs.a');
  ok('  read back through Quarry Sales\' own list: one draft, as the card showed', mine.length === 1 && mine[0].status === 'draft' && mine[0].customer_id === 'cus-r'
    && mine[0].product_id === 'pr-57' && Number(mine[0].tons) === 22 && Number(mine[0].price_per_ton) === 14.5 && mine[0].payment === 'Cash', mine);
  await logged(p.card, 'quarry-sales-submissions', 'POST', 'qs.a', 'quarry_sales');
  const id = Number(mine[0] && mine[0].id);
  const u = await undo('qs.a', p.card);
  ok('  Undo opens a red delete card asking for "12/18 Ridge Builders"', u.statusCode === 200 && u.body.card && u.body.card.kind === 'qsales.delete'
    && u.body.card.confirm && u.body.card.confirm.typed === '12/18 Ridge Builders', u.body);
  if (u.body.card) await cancel('qs.a', u.body.card);
  const made = await propose('qs.a', 'propose_sale_draft', Object.assign({}, inp, { tons: 24 }), { message: msg });
  ok('tons the user did not type: no card', !(made.card && made.card.status === 'proposed') && /not in what they typed/.test(made.error || ''), made.error || made.card);
  const pay = await propose('qs.a', 'propose_sale_draft', Object.assign({}, inp, { payment: 'credit' }), { message: msg });
  ok('a payment the user did not say: no card', !(pay.card && pay.card.status === 'proposed'), pay.error || pay.card);

  section('A sale draft\'s change: only one\'s own draft, the card, the confirm, Undo');
  const edit = { customer: 'Ridge Builders', set: { tons: 24 } };
  const emsg = 'change the tons on my Ridge Builders sale draft to 24';
  const other = await propose('qs.b', 'propose_sale_draft_change', edit, { message: emsg });
  ok('another login: no card for qs.a\'s draft', !(other.card && other.card.status === 'proposed'), other.error || other.card);
  const e = await propose('qs.a', 'propose_sale_draft_change', edit, { message: emsg });
  ok('the card: 22 to 24 tons, and the amount with it', e.card && e.card.kind === 'qsales.draft.edit' && /22/.test(blockRow(e.card, 'tons').before) && /24/.test(blockRow(e.card, 'tons').after)
    && /348\.00/.test(blockRow(e.card, 'amount').after), e.error || e.card);
  if (e.card) await confirmTwice('qs.a', e.card);
  ok('  read back: 24 tons', Number((await saleRow(id)).tons) === 24, await saleRow(id));
  const eu = e.card ? await undo('qs.a', e.card) : { body: {} };
  const euc = eu.body.card ? await confirm('qs.a', eu.body.card) : null;
  ok('  Undo: 22 tons again', euc && euc.body.card.status === 'done' && Number((await saleRow(id)).tons) === 22, [eu.body, euc && euc.body]);
  const st = await propose('qs.a', 'propose_sale_draft_change', { customer: 'Ridge Builders', set: { tons: 23 } }, { message: 'change the tons on my Ridge Builders sale draft to 23' });
  await salesApi('PUT', `/api/quarry-sales-submissions?id=${id}`, { work_date: TODAY, customer_id: 'cus-r', customer_name: 'Ridge Builders', tons: 21, location_id: 'loc-n',
    location_name: 'North Pit', product_id: 'pr-57', product_name: '#57 Stone', price_per_ton: 14.5, payment: 'Cash', employee_id: 'emp-a', employee_name: 'Robin qs.a' }, 'qs.a');
  const stc = st.card ? await confirm('qs.a', st.card) : null;
  ok('changed on the form first: the card is stale, the form\'s 21 tons kept', stc && stc.statusCode === 409 && stc.body.card.status === 'stale' && Number((await saleRow(id)).tons) === 21,
    stc && stc.body);
  if (stc && stc.body.next) await cancel('qs.a', stc.body.next);

  section('A sale draft\'s delete: red, the day and customer typed; refused for a submitted sale or one already in Sales Tracking');
  const d = await propose('qs.a', 'propose_sale_draft_delete', { customer: 'Ridge Builders' }, { message: 'delete my Ridge Builders sale draft' });
  ok('the card: red, typed "12/18 Ridge Builders"', d.card && d.card.kind === 'qsales.delete' && d.card.danger && d.card.confirm.typed === '12/18 Ridge Builders', d.error || d.card);
  if (d.card) {
    const wrong = await confirm('qs.a', d.card, { confirmText: 'Ridge' });
    ok('  the wrong text: refused, the draft still there', wrong.statusCode !== 200 && await saleRow(id), wrong.body);
    await confirmTwice('qs.a', d.card, { confirmText: '12/18 Ridge Builders' });
    ok('  typed: the draft is gone', !(await saleRow(id)));
    await logged(d.card, 'quarry-sales-submissions', 'DELETE', 'qs.a', 'quarry_sales');
    const du = await undo('qs.a', d.card);
    const duc = du.body.card ? await confirm('qs.a', du.body.card) : null;
    ok('  Undo: saved again as a new draft, as it was', duc && duc.body.card.status === 'done'
      && (await ownSales('qs.a')).some(s => s.status === 'draft' && s.customer_id === 'cus-r' && Number(s.tons) === 21), [du.body, duc && duc.body]);
  }
  const subId = await sale('qs.b', { location_id: 'loc-s', location_name: 'South Pit', employee_id: 'emp-b', employee_name: 'Kai Ortiz', customer_id: 'cus-m',
    customer_name: 'Maple Grove Homes', product_id: 'pr-cr', product_name: 'Crusher Run', tons: 10, price_per_ton: 12, payment: 'Credit' });
  const subm = await salesApi('POST', `/api/quarry-sales-submissions?action=submit&id=${subId}`, {}, 'qs.b');
  ok('(setup) qs.b submits a Maple Grove sale on the form', subm.statusCode === 200, [subm.statusCode, subm.body]);
  const ds = await propose('qs.b', 'propose_sale_draft_delete', { customer: 'Maple Grove' }, { message: 'delete my Maple Grove sale' });
  ok('a submitted sale: no card (the quarry office removes it)', !(ds.card && ds.card.status === 'proposed') && await saleRow(subId), ds.error || ds.refused || ds.card);
  const injId = await sale('qs.b', { customer_id: 'cus-r', customer_name: 'Ridge Builders', tons: 5 });
  const grid = ((await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:fct_quarry_sales`]))[0] || {}).value || [];
  await blob('fct_quarry_sales', grid.concat([{ id: `qss-${injId}-row`, customerName: 'Ridge Builders', tons: 5 }]));
  const di = await propose('qs.b', 'propose_sale_draft_delete', { customer: 'Ridge Builders' }, { message: 'delete my Ridge Builders sale draft' });
  ok('a draft whose row is already in Sales Tracking: no card', !(di.card && di.card.status === 'proposed') && /Sales Tracking/.test(di.error || di.refused || '') && await saleRow(injId),
    di.error || di.refused || di.card);
}

// ── The change logs ─────────────────────────────────────────────────────────

const logAs = (user, division) => act('GET', `/api/ai/mathis-actions?log=division&division=${division}`, null, user);
async function logs() {
  section('The change logs: each page\'s admins only');
  const fa = await logAs('fadmin', 'fuel_admin');
  ok('Fuel Admin\'s admin reads its log: approvals, the balance, the correction, the delete, the vehicles, the matches', fa.statusCode === 200
    && ['fueladmin.approve-unapprove', 'fueladmin.balance', 'fueladmin.edit', 'fueladmin.delete', 'fuel.vehicle.create-edit', 'fuel.vehicle.delete', 'fuel.match.tick',
      'fuel.match.delete'].every(k => (fa.body.actions || []).some(a => a.kind === k)), [fa.statusCode, [...new Set((fa.body.actions || []).map(a => a.kind))]]);
  for (const [user, d] of [['fuel.d', 'fuel'], ['fboth', 'fuel_admin'], ['drv.a', 'driver'], ['qs.a', 'quarry_sales'], ['turf.x', 'fuel_admin']]) {
    const r = await logAs(user, d);
    ok(`${user} reading the ${d} log: refused`, r.statusCode === 403, [r.statusCode, r.body]);
  }
  const pl = await logAs('plat.a', 'fuel');
  ok('a platform admin reads Fuel Submissions\' log, with fuel.d\'s cards', pl.statusCode === 200 && (pl.body.actions || []).some(a => a.kind === 'fuel.create-draft'),
    [pl.statusCode, (pl.body.actions || []).map(a => a.kind)]);
  const qsl = await logAs('plat.a', 'quarry_sales');
  ok('  and Quarry Sales\' log', qsl.statusCode === 200 && (qsl.body.actions || []).some(a => a.kind === 'qsales.draft.create'), [qsl.statusCode, qsl.body]);
  const drl = await logAs('plat.a', 'driver');
  ok('  and the driver page\'s log', drl.statusCode === 200 && (drl.body.actions || []).some(a => a.kind === 'driver.report'), [drl.statusCode, drl.body]);
}

// ── The review's fixes ──────────────────────────────────────────────────────

const itemBody = async card => ((await q('SELECT request FROM mathis_action_items WHERE action_id = $1 ORDER BY seq', [card.id]))[0] || {}).request;
const iso = t => (t == null ? null : new Date(t).toISOString());
async function reviewFixes() {
  await fresh();
  section('Fuel Admin\'s delete: a submitted or approved entry only (the grid never lists a draft)');
  const draft = await fuelEntry('fuel.e', FULL('2026-12-14', 777, 12, { employee: 'fuel.e' }));
  ok('(setup) the Fuel Admin page\'s own GET does not list fuel.e\'s draft', !(await officeFuel()).some(e => Number(e.id) === draft));
  const pd = await propose('fadmin', 'propose_fuel_office_delete', { date: '12/14', truck: 777 }, { message: 'delete the 12/14 fill-up for truck 777' });
  ok('a draft: no card, and the draft still there', !(pd.card && pd.card.status === 'proposed') && Boolean(await fuelRow(draft)),
    pd.error || (pd.card && { kind: pd.card.kind, record: pd.card.record, needs: pd.card.needs }));
  if (pd.card) await cancel('fadmin', pd.card);
  const appr = await fuelEntry('fuel.e', FULL('2026-12-13', 778, 14, { employee: 'fuel.e' }), { approve: true });
  const pa = await propose('fadmin', 'propose_fuel_office_delete', { date: '12/13', truck: 778 }, { message: 'delete the 12/13 fill-up for truck 778' });
  ok('(setup) an approved entry: a card', pa.card && pa.card.status === 'proposed', pa.error || pa.card);
  if (pa.card) {
    // A card made before this rule, for a draft (its print is the draft's):
    // the confirm still never deletes a draft.
    const FH = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/fuel.js')).helpers;
    await q("UPDATE fuel_submissions SET status = 'draft' WHERE id = $1", [appr]);
    await q('UPDATE mathis_action_items SET base_print = $2 WHERE action_id = $1', [pa.card.id, FH.entryPrint(await FH.readEntry(pool_sql, CO, appr))]);
    const c = await confirm('fadmin', pa.card, { confirmText: pa.card.confirm.typed });
    ok('  a draft at the confirm: not deleted, and the card says it is its owner\'s', c.body.card && c.body.card.status !== 'done' && Boolean(await fuelRow(appr))
      && /its owner's/.test(flat(c.body.card.result)), [c.statusCode, c.body.card && c.body.card.result]);
    if (c.body.next) await cancel('fadmin', c.body.next);
  }

  section('The change logs: a draft\'s cards are its owner\'s (the office pages never list drafts)');
  const fd = await propose('fuel.d', 'propose_fuel_entry', { truck_number: 788, gallons: 9, fuel_card: 'bulk fuel, no card' },
    { message: 'add a fuel entry for today: truck 788, 9 gallons, bulk fuel no card' });
  if (fd.card) await confirm('fuel.d', fd.card);
  await fuelEntry('fuel.d', FULL('2026-12-12', 789, 15));
  const fs = await propose('fuel.d', 'propose_fuel_submit', { truck: 789 }, { message: 'submit my fuel draft for truck 789' });
  if (fs.card) await confirm('fuel.d', fs.card);
  ok('(setup) fuel.d made a draft and sent it in through cards', fd.card && fs.card, fd.error || fs.error);
  const fl = await logAs('fadm2', 'fuel');
  const fk = (fl.body.actions || []).filter(a => Number(a.user_id) === IDS['fuel.d'] || a.username === 'fuel.d').map(a => a.kind);
  ok('Fuel Submissions\' admin who is Fuel Admin too: none of fuel.d\'s draft cards', fl.statusCode === 200 && !fk.some(k => /-draft$/.test(k)), [fl.statusCode, fk]);
  ok('  but fuel.d\'s submit, which Fuel Admin reviews', fk.includes('fuel.submit'), fk);
  const pl = await logAs('plat.a', 'fuel');
  ok('  a platform admin still reads the drafts\' cards', (pl.body.actions || []).some(a => a.kind === 'fuel.create-draft'), [pl.statusCode, (pl.body.actions || []).map(a => a.kind)]);
  await blob('fct_quarry_lists', LISTS);
  const sd = await propose('qs.a', 'propose_sale_draft', { customer: 'Ridge Builders', tons: 22, price_per_ton: 14.5 }, { message: 'save a sale draft: Ridge Builders, 22 tons, $14.50 a ton' });
  if (sd.card) await confirm('qs.a', sd.card);
  ok('(setup) qs.a made a sale draft through a card', sd.card && sd.card.status === 'proposed', sd.error || (sd.card && sd.card.needs));
  const ql = await logAs('qoff2', 'quarry_sales');
  const qk = (ql.body.actions || []).filter(a => Number(a.user_id) === IDS['qs.a'] || a.username === 'qs.a').map(a => a.kind);
  ok('Quarry Sales\' admin who is the quarry office too: none of qs.a\'s draft cards', ql.statusCode === 200 && !qk.length, [ql.statusCode, qk]);

  section('A sale draft\'s tons cleared: the amount charged stays what the handler keeps');
  const sid = await sale('qs.b', { location_id: 'loc-n', location_name: 'North Pit', employee_id: 'emp-b', employee_name: 'Kai Ortiz', customer_id: 'cus-m',
    customer_name: 'Maple Grove Homes', product_id: 'pr-57', product_name: '#57 Stone', tons: 22, price_per_ton: 14.5, payment: 'Cash' });
  ok('(setup) qs.b\'s draft is recorded at $319.00', Number((await saleRow(sid)).amount_charged) === 319, await saleRow(sid));
  const ce = await propose('qs.b', 'propose_sale_draft_change', { customer: 'Maple Grove', clear: ['tons'] }, { message: 'clear the tons on my Maple Grove sale draft' });
  ok('the card: the tons cleared, the amount charged not shown changing, and it says $319.00 stays', ce.card && /22/.test((blockRow(ce.card, 'tons') || {}).before || '')
    && !blockRow(ce.card, 'amount') && /stays \$319\.00/.test(flat(ce.card.notes)), ce.error || (ce.card && { blocks: ce.card.blocks, notes: ce.card.notes }));
  if (ce.card) {
    const cc = await confirm('qs.b', ce.card);
    const r = await saleRow(sid);
    const listed = (await ownSales('qs.b')).find(x => Number(x.id) === sid) || {};
    ok('  confirmed: no tons, and $319.00 still recorded and listed, as the card said', cc.body.card && cc.body.card.status === 'done' && r.tons == null
      && Number(r.amount_charged) === 319 && Number(listed.amount_charged) === 319, [cc.body.card && cc.body.card.status, r, listed]);
    const cu = await undo('qs.b', ce.card);
    ok('  Undo is offered (the draft reads as the card left it)', cu.statusCode === 200 && cu.body.card, [cu.statusCode, cu.body && cu.body.error]);
    if (cu.body.card) await cancel('qs.b', cu.body.card);
  }

  section('A note saved on a ticked statement line: the card says the tick moves to the one saving');
  const ms = await matchApi('POST', '/api/fuel-statement-matches', { account: 'Summit Fuel', period_start: '2026-10-01', period_end: '2026-10-31', lines: [
    { truck_number: 610, ours: 60, statement: 75, difference: -15, fills: 2, verdict: 'variance' }] }, 'fadmin');
  const mid = ms.body.match && Number(ms.body.match.id);
  const lid = (await q('SELECT id FROM fuel_statement_lines WHERE match_id = $1 AND truck_number = 610', [mid]))[0].id;
  const tk = await matchApi('PATCH', `/api/fuel-statement-matches?line_id=${lid}`, { resolved: true, resolution_note: 'Card swap' }, 'fboth');
  await q("UPDATE fuel_statement_lines SET resolved_at = '2026-12-15T15:00:00Z' WHERE id = $1", [lid]);
  ok('(setup) fboth ticked truck 610 on the Summit Fuel October match on 12/15', tk.statusCode === 200, [tk.statusCode, tk.body]);
  const nt = await propose('fadmin', 'propose_fuel_match_line', { match: 'Summit Fuel October', truck_number: 610, note: 'Receipt found at the shop' },
    { message: 'change the note on truck 610 on the Summit Fuel October statement match to: Receipt found at the shop' });
  const tb = nt.card ? blockRow(nt.card, 'ticked_by') : null;
  ok('the card: ticked by fboth (12/15) before, fadmin after', tb && /fboth/.test(tb.before || '') && /12\/15/.test(tb.before || '') && /fadmin/.test(tb.after || ''),
    nt.error || (nt.card && nt.card.blocks));
  ok('  and Afterwards says Undo puts the note back while the tick stays under your name', nt.card && /tick stays under your name/.test(sectionText(nt.card, 'afterwards')),
    nt.card && sectionText(nt.card, 'afterwards'));
  if (nt.card) {
    await confirm('fadmin', nt.card);
    const l = (await q('SELECT resolved_by_name, resolution_note FROM fuel_statement_lines WHERE id = $1', [lid]))[0];
    ok('  confirmed: the note saved, the tick under fadmin, as the card said', l.resolution_note === 'Receipt found at the shop' && l.resolved_by_name === 'fadmin', l);
  }

  section('The forms\' saves write only over what they read (expectUpdatedAt), as Fuel Submissions\' does');
  const SALE = { work_date: TODAY, customer_id: 'cus-m', customer_name: 'Maple Grove Homes', location_id: 'loc-n', location_name: 'North Pit', product_id: 'pr-57',
    product_name: '#57 Stone', price_per_ton: 14.5, payment: 'Cash', employee_id: 'emp-a', employee_name: 'Robin qs.a' };
  const qid = await sale('qs.a', Object.assign({}, SALE, { tons: 9 }));
  // (Maple Grove: qs.a's only draft for it.)
  const qat = iso((await saleRow(qid)).updated_at);
  const put = (tons, extra, as) => salesApi('PUT', `/api/quarry-sales-submissions?id=${qid}`, Object.assign({}, SALE, { tons }, extra || {}), as || 'qs.a');
  const s1 = await put(8, { expectUpdatedAt: qat });
  ok('Quarry Sales: a save of the draft as read: saved', s1.statusCode === 200 && Number((await saleRow(qid)).tons) === 8, [s1.statusCode, s1.body]);
  const s2 = await put(7, { expectUpdatedAt: qat });
  ok('  the same read again after that save: 409 changed, nothing saved, the draft as it is now', s2.statusCode === 409 && s2.body.error === 'changed'
    && Number(s2.body.entry && s2.body.entry.tons) === 8 && Number((await saleRow(qid)).tons) === 8, [s2.statusCode, s2.body]);
  const s3 = await put(5, { expectUpdatedAt: '2020-01-01T00:00:00.000Z' }, 'qs.b');
  ok('  another login with a stale read: refused as before, no draft in the answer', s3.statusCode === 403 && !(s3.body && s3.body.entry) && Number((await saleRow(qid)).tons) === 8,
    [s3.statusCode, s3.body]);
  const s4 = await put(6);
  ok('  an older open copy of the page (no expectUpdatedAt): saved as before', s4.statusCode === 200 && Number((await saleRow(qid)).tons) === 6, [s4.statusCode, s4.body]);
  const se = await propose('qs.a', 'propose_sale_draft_change', { customer: 'Maple Grove', set: { tons: 4 } }, { message: 'change the tons on my Maple Grove sale draft to 4' });
  const seb = se.card ? await itemBody(se.card) : null;
  ok('  a Mathis card\'s save carries the draft\'s updated_at as it read it', seb && seb.call.body.expectUpdatedAt === iso((await saleRow(qid)).updated_at),
    seb || se.error || se.refused || (se.card && { status: se.card.status, needs: se.card.needs }) || Object.keys(se));
  if (se.card) await cancel('qs.a', se.card);

  const v0 = (await vehApi('POST', '/api/fuel-vehicles', { truck_number: 640, make: 'Mack', active: true }, 'fadmin')).body.vehicle;
  const vat = iso(v0.updated_at);
  const vpost = (notes, extra) => vehApi('POST', '/api/fuel-vehicles', Object.assign({ id: v0.id, truck_number: 640, make: 'Mack', active: true, notes }, extra || {}), 'fadmin');
  const v1 = await vpost('New tires', { expectUpdatedAt: vat });
  ok('the vehicle list: a save of the truck as read: saved', v1.statusCode === 200 && (await vehRow(640)).notes === 'New tires', [v1.statusCode, v1.body]);
  const v2 = await vpost('Old copy', { expectUpdatedAt: vat });
  ok('  the same read again after that save: 409 changed, nothing saved', v2.statusCode === 409 && v2.body.error === 'changed' && v2.body.vehicle && v2.body.vehicle.notes === 'New tires'
    && (await vehRow(640)).notes === 'New tires', [v2.statusCode, v2.body]);
  const v3 = await vpost('Older copy');
  ok('  an older open copy of the page: saved as before', v3.statusCode === 200 && (await vehRow(640)).notes === 'Older copy', [v3.statusCode, v3.body]);
  const ve = await propose('fadmin', 'propose_fuel_vehicle', { truck_number: 640, notes: 'Back from the shop' }, { message: 'change truck 640 on the vehicle list, notes: Back from the shop' });
  const veb = ve.card ? await itemBody(ve.card) : null;
  ok('  a Mathis card\'s save carries the truck\'s updated_at as it read it', veb && veb.call.body.expectUpdatedAt === iso((await vehRow(640)).updated_at), veb || ve.error);
  if (ve.card) await cancel('fadmin', ve.card);

  await blob('fct_trucking_schedule', HAULS());
  await blob('fct_trucking_driver_logins', { map: { 'drv.a': 'Avery Lane', 'drv.b': 'Blake Moss' } });
  await q("DELETE FROM trucking_driver_reports WHERE company_code = $1 AND assignment_id IN ('as-2', 'as-3')", [CO]);
  const send = (as, id, loads, extra) => drvApi('POST', '/api/driver/schedule', Object.assign({ assignment_id: id, loads, tons: loads * 20 }, extra || {}), as);
  const d0 = await send('drv.b', 'as-3', 5, { expectUpdatedAt: null });
  ok('the driver page: a first report, expecting none: sent', d0.statusCode === 200 && Number((await reportRow('as-3')).loads) === 5, [d0.statusCode, d0.body]);
  const dat = iso((await reportRow('as-3')).updated_at);
  const d1 = await send('drv.b', 'as-3', 6, { expectUpdatedAt: dat });
  ok('  a report sent over the one it read: sent', d1.statusCode === 200 && Number((await reportRow('as-3')).loads) === 6, [d1.statusCode, d1.body]);
  const d2 = await send('drv.b', 'as-3', 7, { expectUpdatedAt: dat });
  ok('  the same read again after that: 409 changed, nothing sent, the report as it is now', d2.statusCode === 409 && d2.body.error === 'changed'
    && Number(d2.body.report && d2.body.report.loads) === 6 && Number((await reportRow('as-3')).loads) === 6, [d2.statusCode, d2.body]);
  const d3 = await send('drv.b', 'as-3', 8, { expectUpdatedAt: null });
  ok('  expecting no report where there is one: 409, nothing sent', d3.statusCode === 409 && Number((await reportRow('as-3')).loads) === 6, [d3.statusCode, d3.body]);
  const d4 = await send('drv.b', 'as-3', 9);
  ok('  an older open copy of the page: sent as before', d4.statusCode === 200 && Number((await reportRow('as-3')).loads) === 9, [d4.statusCode, d4.body]);
  const d5 = await send('drv.a', 'as-3', 1, { expectUpdatedAt: dat });
  ok('  another driver on that haul: refused as before, no report in the answer', d5.statusCode === 404 && !(d5.body && d5.body.report) && Number((await reportRow('as-3')).loads) === 9,
    [d5.statusCode, d5.body]);
  const dc = await propose('drv.b', 'propose_haul_report', { start: '7am', loads: 10 }, { message: 'change my 7am haul to 10 loads' });
  const dcb = dc.card ? await itemBody(dc.card) : null;
  ok('  a Mathis card\'s report carries the report\'s updated_at as it read it', dcb && dcb.call.body.expectUpdatedAt === iso((await reportRow('as-3')).updated_at), dcb || dc.error);
  if (dc.card) await cancel('drv.b', dc.card);
  const dn = await propose('drv.a', 'propose_haul_report', { start: '1pm', loads: 3, tons: 66 }, { message: 'report 3 loads, 66 tons on my 1pm haul' });
  const dnb = dn.card ? await itemBody(dn.card) : null;
  ok('  and a first report\'s card expects none', dnb && Object.prototype.hasOwnProperty.call(dnb.call.body, 'expectUpdatedAt') && dnb.call.body.expectUpdatedAt === null, dnb || dn.error);
  if (dn.card) await cancel('drv.a', dn.card);
}

// ── The chat turn ───────────────────────────────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
const OLD = ['query', 'library', 'open'];
async function ask(user, body) {
  sent.length = 0; callIndex = 0;
  return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user);
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const G5_TOOL = /^propose_(fuel_|haul_report|sale_draft)/;

async function chat() {
  section('The chat turn: which turns get these tools');
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const cases = [
    // [message, user, renders, wanted (all offered), unwanted (none may be); null: no G5 tool at all]
    ['add a fuel entry: truck 412, 38 gallons, today', 'fuel.d', CONSOLE, ['propose_fuel_entry', 'propose_fuel_entry_change'], ['propose_fuel_entry_delete', 'propose_fuel_approval']],
    ['add a fuel entry: truck 412, 38 gallons, today', 'fadmin', CONSOLE, [], ['propose_fuel_entry']],
    ['submit my fuel entry for today', 'fuel.d', CONSOLE, ['propose_fuel_submit'], ['propose_fuel_entry_delete']],
    ['delete my Tuesday fuel draft', 'fuel.d', CONSOLE, ['propose_fuel_entry_delete'], []],
    ['do not delete my Tuesday fuel draft', 'fuel.d', CONSOLE, [], ['propose_fuel_entry_delete']],
    ['remove the gallons from my Tuesday fuel draft', 'fuel.d', CONSOLE, ['propose_fuel_entry_change'], ['propose_fuel_entry_delete']],
    ['mark these three fill-ups balanced', 'fadmin', CONSOLE, ['propose_fuel_balance', 'propose_fuel_approval'], ['propose_fuel_office_delete']],
    ['mark these three fill-ups balanced', 'fuel.d', CONSOLE, [], ['propose_fuel_balance']],
    ['unapprove the 12/11 fill-up for truck 501', 'fadmin', CONSOLE, ['propose_fuel_approval'], []],
    ['delete truck 615 from the vehicle list', 'fadmin', CONSOLE, ['propose_fuel_vehicle_delete'], ['propose_fuel_office_delete', 'propose_fuel_match_delete']],
    ['delete the Ridgeline November statement match', 'fadmin', CONSOLE, ['propose_fuel_match_delete'], ['propose_fuel_vehicle_delete', 'propose_fuel_office_delete']],
    ['delete the 12/8 fill-up for truck 503', 'fadmin', CONSOLE, ['propose_fuel_office_delete'], ['propose_fuel_vehicle_delete', 'propose_fuel_match_delete']],
    ['tick truck 501 on the Ridgeline statement match as resolved', 'fadmin', CONSOLE, ['propose_fuel_match_line'], ['propose_fuel_match_delete']],
    ['report 12 loads, 260 tons on my 7am haul', 'drv.a', CONSOLE, ['propose_haul_report'], []],
    ['report 12 loads, 260 tons on my 7am haul', 'fuel.d', CONSOLE, [], ['propose_haul_report']],
    ['save a sale draft: Ridge Builders, 22 tons of #57, cash', 'qs.a', CONSOLE, ['propose_sale_draft', 'propose_sale_draft_change'], ['propose_sale_draft_delete', 'propose_haul_report']],
    ['delete my Ridge Builders sale draft', 'qs.a', CONSOLE, ['propose_sale_draft_delete'], []],
    ['save a sale draft: Ridge Builders, 22 tons of #57, cash', 'qoffice', CONSOLE, [], null],
    // Questions: none of these tools.
    ['how much fuel did truck 412 use?', 'fadmin', CONSOLE, [], null],
    ['what\'s the fuel variance this month?', 'fadmin', CONSOLE, [], null],
    ['what are my hauls today?', 'drv.a', CONSOLE, [], null],
    ['what did we sell yesterday?', 'qs.a', CONSOLE, [], null],
    ['did I submit my fuel entry?', 'fuel.d', CONSOLE, [], null],
    // An older widget: none.
    ['add a fuel entry: truck 412, 38 gallons, today', 'fuel.d', OLD, [], null],
    ['mark these three fill-ups balanced', 'fadmin', OLD, [], null],
    ['report 12 loads, 260 tons on my 7am haul', 'drv.a', OLD, [], null],
    ['delete my Ridge Builders sale draft', 'qs.a', OLD, [], null],
  ];
  for (const [message, user, renders, want, unwanted] of cases) {
    await ask(user, { message, renders, turnId: turnId() });
    const got = offered();
    const mine = got.filter(n => G5_TOOL.test(n));
    const label = `${user} "${message}"${renders === OLD ? ' (an older widget)' : ''}`;
    if (unwanted === null) ok(`${label}: none of these tools`, mine.length === 0, got);
    else ok(`${label}: ${want.length ? want.join(', ') : 'not ' + unwanted.join(', ')}`, want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n)), got);
  }

  section('The chat turn: a card through the model');
  const before = await snapFuel();
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_fuel_entry', input: NEW_IN }], stop: 'tool_use' }
    : { text: 'The card is ready to confirm.', stop: 'end_turn' };
  const r1 = await ask('fuel.d', { message: NEW_MSG, renders: CONSOLE, turnId: turnId(), today: TODAY });
  ok('the card comes back with the answer', r1.statusCode === 200 && r1.body.proposals && r1.body.proposals.length === 1
    && r1.body.proposals[0].kind === 'fuel.create-draft' && r1.body.proposals[0].status === 'proposed', r1.body);
  ok('  nothing is written before the confirm', await snapFuel() === before);
  if (r1.body.proposals && r1.body.proposals[0]) await act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: r1.body.proposals[0].id, thread: r1.body.threadId }, 'fuel.d');
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_fuel_entry_delete', input: { date: 'Tuesday' } }], stop: 'tool_use' }
    : { text: 'Done.', stop: 'end_turn' };
  const r2 = await ask('fuel.d', { message: 'change the gallons on my Tuesday fuel draft to 30', renders: CONSOLE, turnId: turnId(), today: TODAY });
  ok('a delete the turn did not ask for makes no card', !(r2.body.proposals || []).length, r2.body.proposals);
  script = null;
}
// ── T1: every tool, table-driven ─────────────────────────────────────────────
// Each of the sixteen tools proposed at each tier that may not use it gives no
// card: a login without the page, a login of another page, and for Fuel
// Admin's work (its deletes among them) a fuel-only login. Another login's own
// fuel entry, haul or sale draft is refused in its own section above. And the
// tools that add a record, their grant taken away before the confirm, are
// refused with nothing written.
async function t1Pass() {
  section('T1 (every tool): each tier that may not use it gets no card');
  await fresh();
  const TIER_NO = /You do not have access to (Fuel Submissions|the driver page|Quarry Sales)\.|Only Fuel Admin can do this\.|not linked to a driver yet/;
  const OUT = [['none.n', 'a login whose grant is no_access'], ['turf.x', 'a company admin with none of these pages']];
  const FUEL_ADMIN_NO = OUT.concat([['fuel.d', 'a fuel-only login'], ['fuel.e', 'another fuel-only login'], ['drv.a', 'a driver']]);
  const T1 = [
    ['propose_fuel_entry', NEW_IN, NEW_MSG, OUT.concat([['drv.a', 'a driver'], ['qs.a', 'a Quarry Sales login']])],
    ['propose_fuel_entry_change', { date: '12/10', set: { gallons: 44 } }, 'change the gallons on my 12/10 fuel draft to 44', OUT.concat([['drv.a', 'a driver']])],
    ['propose_fuel_submit', { truck: 433 }, 'submit my fuel draft for truck 433', OUT.concat([['drv.a', 'a driver']])],
    ['propose_fuel_entry_delete', { date: '12/10', truck: 418 }, 'delete my 12/10 fuel draft for truck 418', OUT.concat([['drv.a', 'a driver']])],
    ['propose_fuel_approval', { date: '12/11', truck: 501, approve: true }, 'approve the 12/11 fill-up for truck 501', FUEL_ADMIN_NO],
    ['propose_fuel_balance', { date: '12/9', truck: 502, mark: 'balanced' }, 'mark the 12/9 fill-up for truck 502 balanced', FUEL_ADMIN_NO],
    ['propose_fuel_office_edit', { date: '12/9', truck: 502, set: { gallons: 46 } }, 'change the gallons on the 12/9 fill-up for truck 502 to 46', FUEL_ADMIN_NO],
    ['propose_fuel_office_delete', { date: '12/8', truck: 503 }, 'delete the 12/8 fill-up for truck 503', FUEL_ADMIN_NO],
    ['propose_fuel_vehicle', { truck_number: 616, vin: '1FDUF5HT0GEA00002', make: 'Ford', model_year: 2017 },
      'add truck 616 to the vehicle list, VIN 1FDUF5HT0GEA00002, Ford, 2017', FUEL_ADMIN_NO],
    ['propose_fuel_vehicle_delete', { truck_number: 615 }, 'delete truck 615 from the vehicle list', FUEL_ADMIN_NO],
    ['propose_fuel_match_line', { match: 'Ridgeline November', truck_number: 501, resolved: true }, 'tick the truck 501 line on the Ridgeline November statement match', FUEL_ADMIN_NO],
    ['propose_fuel_match_delete', { match: 'Ridgeline November' }, 'delete the Ridgeline November statement match', FUEL_ADMIN_NO],
    ['propose_haul_report', { job: 'Oak Street', loads: 12, tons: 260 }, 'report 12 loads, 260 tons on my Oak Street haul',
      OUT.concat([['fuel.d', 'a fuel-only login'], ['trk.o', 'the trucking office (not a driver)']])],
    ['propose_sale_draft', { customer: 'Ridge Builders', tons: 22, product: '#57', location: 'North Pit', price_per_ton: 14.5, payment: 'cash' },
      'save a sale draft: Ridge Builders, 22 tons of #57, North Pit, $14.50 a ton, cash', OUT.concat([['fuel.d', 'a fuel-only login'], ['qoffice', 'the quarry office with no Quarry Sales']])],
    ['propose_sale_draft_change', { customer: 'Ridge Builders', set: { tons: 24 } }, 'change my Ridge Builders sale draft to 24 tons',
      OUT.concat([['fuel.d', 'a fuel-only login'], ['qoffice', 'the quarry office with no Quarry Sales']])],
    ['propose_sale_draft_delete', { customer: 'Ridge Builders' }, 'delete my Ridge Builders sale draft',
      OUT.concat([['fuel.d', 'a fuel-only login'], ['qoffice', 'the quarry office with no Quarry Sales']])],
  ];
  for (const [tool, input, message, no] of T1) {
    for (const [user, who] of no) {
      const r = await propose(user, tool, input, { message });
      // The refusal is the tier's, not a request the tool cannot read.
      ok(`${tool}: ${who}: no card, and the reason is the page`, !r.card && TIER_NO.test(r.error || ''), r.error || (r.card && r.card.status));
      if (r.card) await cancel(user, r.card);
    }
    await fresh();
  }
  section('T1 (every tool): its grant taken away before the confirm: refused, nothing written');
  // Records of its own, on days and trucks the sections above do not use.
  const d1 = await fuelEntry('fuel.d', FULL('2026-12-02', 702, 30));
  await fuelEntry('fuel.e', FULL('2026-12-03', 703, 40, { employee: 'fuel.e' }), { submit: true });
  await fuelEntry('fuel.e', FULL('2026-12-04', 704, 40, { employee: 'fuel.e' }), { approve: true });
  const veh = await vehApi('POST', '/api/fuel-vehicles', { truck_number: 717, make: 'Kenworth', active: true }, 'fadmin');
  const mat = await matchApi('POST', '/api/fuel-statement-matches', { account: 'Valley Card', period_start: '2026-09-01', period_end: '2026-09-30', lines: [
    { truck_number: 412, ours: 50, statement: 60, difference: -10, fills: 1, verdict: 'variance' }] }, 'fadmin');
  await blob('fct_trucking_schedule', HAULS());
  await blob('fct_trucking_driver_logins', { map: { 'drv.a': 'Avery Lane', 'drv.b': 'Blake Moss' } });
  await blob('fct_quarry_lists', Object.assign({}, LISTS, { customer: LISTS.customer.concat([{ id: 'cus-b', name: 'Birch Hollow Farms' }]) }));
  await sale('qs.a', { location_id: 'loc-n', location_name: 'North Pit', employee_id: 'emp-a', employee_name: 'Robin qs.a', customer_id: 'cus-b',
    customer_name: 'Birch Hollow Farms', product_id: 'pr-cr', product_name: 'Crusher Run', tons: 9, price_per_ton: 12, payment: 'Cash' });
  ok('(setup) the T1 records: a draft, a submitted and an approved fill-up, a truck, a saved match', d1 && veh.statusCode === 200 && mat.statusCode === 200,
    [veh.statusCode, mat.statusCode]);
  const writes = async () => flat([await q('SELECT * FROM fuel_submissions WHERE company_code = $1 ORDER BY id', [CO]),
    await q('SELECT * FROM fuel_vehicles WHERE company_code = $1 ORDER BY truck_number', [CO]),
    await q('SELECT * FROM fuel_statement_matches WHERE company_code = $1 ORDER BY id', [CO]),
    await q('SELECT l.* FROM fuel_statement_lines l JOIN fuel_statement_matches m ON m.id = l.match_id WHERE m.company_code = $1 ORDER BY l.match_id, l.truck_number', [CO]),
    await q('SELECT * FROM trucking_driver_reports WHERE company_code = $1 ORDER BY assignment_id', [CO]),
    await q('SELECT * FROM quarry_sales_submissions WHERE company_code = $1 ORDER BY id', [CO])]);
  const FUEL_OFF = { fuel: 'no_access' };
  const ADMIN_OFF = { fuel_admin: 'no_access' };
  const DEMOTE = [
    ['propose_fuel_entry', NEW_IN, NEW_MSG, 'fuel.d', FUEL_OFF],
    ['propose_fuel_entry_change', { date: '12/2', set: { gallons: 31 } }, 'change the gallons on my 12/2 fuel draft to 31', 'fuel.d', FUEL_OFF],
    ['propose_fuel_submit', { date: '12/2' }, 'submit my 12/2 fuel entry', 'fuel.d', FUEL_OFF],
    ['propose_fuel_entry_delete', { date: '12/2', truck: 702 }, 'delete my 12/2 fuel draft for truck 702', 'fuel.d', FUEL_OFF],
    ['propose_fuel_approval', { date: '12/3', truck: 703, approve: true }, 'approve the 12/3 fill-up for truck 703', 'fadmin', ADMIN_OFF],
    ['propose_fuel_balance', { date: '12/4', truck: 704, mark: 'balanced' }, 'mark the 12/4 fill-up for truck 704 balanced', 'fadmin', ADMIN_OFF],
    ['propose_fuel_office_edit', { date: '12/4', truck: 704, set: { gallons: 41 } }, 'change the gallons on the 12/4 fill-up for truck 704 to 41', 'fadmin', ADMIN_OFF],
    ['propose_fuel_office_delete', { date: '12/3', truck: 703 }, 'delete the 12/3 fill-up for truck 703', 'fadmin', ADMIN_OFF],
    ['propose_fuel_vehicle', { truck_number: 616, vin: '1FDUF5HT0GEA00002', make: 'Ford', model_year: 2017 }, 'add truck 616 to the vehicle list, VIN 1FDUF5HT0GEA00002, Ford, 2017',
      'fadmin', ADMIN_OFF],
    ['propose_fuel_vehicle_delete', { truck_number: 717 }, 'delete truck 717 from the vehicle list', 'fadmin', ADMIN_OFF],
    ['propose_fuel_match_line', { match: 'Valley Card September', truck_number: 412, resolved: true }, 'tick truck 412 on the Valley Card September match as resolved',
      'fadmin', ADMIN_OFF],
    ['propose_fuel_match_delete', { match: 'Valley Card September' }, 'delete the Valley Card September statement match', 'fadmin', ADMIN_OFF],
    ['propose_haul_report', { start: '1pm', loads: 3, tons: 66 }, 'report 3 loads, 66 tons on my 1pm haul', 'drv.a', { driver: 'no_access' }],
    ['propose_sale_draft', { customer: 'Ridge Builders', tons: 22, product: '#57', location: 'North Pit', price_per_ton: 14.5, payment: 'cash' },
      'save a sale draft: Ridge Builders, 22 tons of #57, North Pit, $14.50 a ton, cash', 'qs.a', { quarry_sales: 'no_access' }],
    ['propose_sale_draft_change', { customer: 'Birch Hollow', set: { tons: 10 } }, 'change the tons on my Birch Hollow sale draft to 10', 'qs.a', { quarry_sales: 'no_access' }],
    ['propose_sale_draft_delete', { customer: 'Birch Hollow' }, 'delete my Birch Hollow sale draft', 'qs.a', { quarry_sales: 'no_access' }],
  ];
  const covered = new Set(DEMOTE.map(r => r[0]));
  ok('T1: the demote table covers every tool the no-card table does', T1.every(r => covered.has(r[0])) && covered.size === T1.length, [...covered]);
  for (const [tool, input, message, by, demote] of DEMOTE) {
    const p = await propose(by, tool, input, { message });
    if (!(p.card && p.card.status === 'proposed')) { ok(`${tool}: (setup) a card for ${by}`, false, p.error || (p.card && p.card.status)); continue; }
    const before = await writes();
    await setRoles(by, demote);
    let c;
    // A red card's typed text is given, so the refusal is the grant's and not the text's.
    const extra = p.card.confirm && p.card.confirm.typed ? { confirmText: p.card.confirm.typed } : undefined;
    try { c = await confirm(by, p.card, extra); } finally { await setRoles(by, PEOPLE[by].roles); }
    ok(`${tool}: ${by} moved down before the confirm: refused, nothing written`, c.statusCode === 403 && c.body.card && c.body.card.status === 'refused'
      && (await writes()) === before, [c.statusCode, c.body && (c.body.error || (c.body.card && c.body.card.status))]);
    await fresh();
  }
}

const STEPS = [fuelCreate, stalePut, fuelEdit, fuelSubmit, fuelDelete, fuelApprove, fuelBalance, fuelOffice, vehicles, matches, driverReport, salesDrafts, logs, reviewFixes, chat, t1Pass];

(async () => {
  try {
    await setUp();
    for (const f of (process.env.G5_ONLY ? process.env.G5_ONLY.split(',') : STEPS.map(s => s.name))) await STEPS.find(s => s.name === f)();
  } catch (err) {
    failed++;
    console.log('  \u2717 threw: ' + (err && err.stack || err));
  } finally {
    await cleanUp().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
