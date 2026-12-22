#!/usr/bin/env node
'use strict';
/**
 * Kiewit Mansio across the timesheet chain — no database.
 *
 * Run: node scripts/test-mansio-timesheet.js
 *
 * Kiewit Mansio ('mansio') is a job division built as Kiewit Pinetree
 * ('kiewit') is: its jobs live at fct_mansio_project_<id>, listed by
 * fct_mansio_projects_index, its people and machines on fct_mansio_lists. A
 * worker has to be able to pick a Mansio job on Timesheet, the office has to
 * be able to code and approve the day on Payroll, and each step has to read
 * MANSIO's records — not Pinetree's, and not turf's, which is where every
 * unlisted division falls back to.
 *
 * Every endpoint here runs for real against an in-memory app_data; only the
 * database driver and the sign-in are stood in for. The page checks run the
 * pages' own functions, lifted out of the HTML.
 *
 * The DB-backed half — approving a Mansio day and what lands in daily_tracking
 * — is scripts/test-mansio-timesheet-sql.js.
 */

const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');
const Module = require('module');
const { requireFn } = require('./lib/fn-source');

const ROOT = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── In-memory app_data, and the statements the readers here send ──────────
const STORE = new Map();
let OT_ROWS = [];
const OT_PARAMS = [];
function fakeSql(strings, ...values) {
  const text = strings.join('?');
  if (/FROM\s+timesheet_entries/i.test(text)) { OT_PARAMS.push(values); return Promise.resolve(OT_ROWS); }
  if (/key\s*=\s*ANY\(/i.test(text)) {
    const keys = values[0] || [];
    return Promise.resolve(keys.filter(k => STORE.has(k)).map(k => ({ key: k, value: STORE.get(k) })));
  }
  if (/FROM\s+app_data\s+WHERE\s+key\s*=/i.test(text)) {
    const k = values[0];
    return Promise.resolve(STORE.has(k) ? [{ key: k, value: STORE.get(k) }] : []);
  }
  if (/FROM\s+employees\b/i.test(text) || /FROM\s+quarry_employees\b/i.test(text)) return Promise.resolve([]);
  return Promise.reject(new Error('unexpected SQL: ' + text.replace(/\s+/g, ' ').slice(0, 140)));
}

// The real api/lib/auth.js for every access rule; only the sign-in is replaced.
// requireDivision is restated over the real normalizeDivision and
// hasDivisionAccess because the real one reads the account from the database.
let PAYLOAD = null;
const realAuthPath = path.join(ROOT, 'api', 'lib', 'auth.js');
const origLoad = Module._load;
Module._load = function (request, parent) {
  if (request === '@neondatabase/serverless') return { neon: () => fakeSql };
  if (request === './lib/auth' && parent
      && /api[\\/](timesheet-jobs|timesheet-job-costcodes|job-overtime)\.js$/.test(parent.filename || '')) {
    const real = origLoad.call(this, realAuthPath, parent);
    return Object.assign({}, real, {
      requireAuth: async () => PAYLOAD,
      requireDivision: async (req, res) => {
        const division = real.normalizeDivision(req.query && req.query.division);
        if (!division) { res.status(400).json({ error: 'division query param is required' }); return null; }
        if (!real.hasDivisionAccess(PAYLOAD, division)) {
          res.status(403).json({ error: 'You do not have access to this division' });
          return null;
        }
        return { payload: PAYLOAD, division };
      },
    });
  }
  return origLoad.apply(this, arguments);
};

const jobsHandler     = require(path.join(ROOT, 'api', 'timesheet-jobs.js'));
const costCodeHandler = require(path.join(ROOT, 'api', 'timesheet-job-costcodes.js'));
const overtimeHandler = require(path.join(ROOT, 'api', 'job-overtime.js'));
const { readEmployeeRoster } = require(path.join(ROOT, 'api', 'lib', 'roster.js'));
const entries = require(path.join(ROOT, 'api', 'timesheet-entries.js'))._test;

async function call(handler, query, payload) {
  PAYLOAD = payload;
  const res = {
    statusCode: 200, body: null,
    setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; },
  };
  await handler({ method: 'GET', query, headers: {} }, res);
  return res;
}

const WORKER  = { companyCode: 'FCT', userId: 7,  username: 'strickallen', divisionRoles: { timesheet: 'level1' } };
const PAYROLL = { companyCode: 'FCT', userId: 42, username: 'office',      divisionRoles: { payroll: 'level3' } };
const MANSIO_PM = { companyCode: 'FCT', userId: 9, username: 'pm',         divisionRoles: { mansio: 'level3' } };

function seed() {
  STORE.clear();
  const put = (k, v) => STORE.set('FCT:' + k, v);
  // Mansio's live jobs, by its own index. M300 has a record but is off the
  // index (a deleted job's leftover); M400 is archived.
  put('fct_mansio_projects_index', ['M100', 'M200', 'M400']);
  put('fct_mansio_project_M100', { 'project-name': 'Mansio Plant', 'job-number': '27001', status: 'In Progress',
    bidItems: [{ cost_code: '31-200', sub_code: 'Excavation' }, { cost_code: '31-200', sub_code: 'Backfill' },
               { cost_code: '03-100', sub_code: '' }] });
  put('fct_mansio_project_M200', { name: 'Mansio Substation', status: 'Awarded' });
  put('fct_mansio_project_M300', { name: 'Off the index' });
  put('fct_mansio_project_M400', { name: 'Archived Mansio job', archived: true });
  // Pinetree and turf each hold a job of their own — and a namesake of M100
  // with different codes — so a reader that strayed would show it.
  put('fct_kiewit_projects_index', ['K1', 'M100']);
  put('fct_kiewit_project_K1',   { name: 'Pinetree Mainline' });
  put('fct_kiewit_project_M100', { name: 'Pinetree namesake', bidItems: [{ cost_code: '99-999', sub_code: 'Pinetree' }] });
  put('fct_projects_index', ['T7', 'M100']);
  put('fct_project_T7',   { name: 'Hempfield Fields' });
  put('fct_project_M100', { name: 'Turf namesake', bidItems: [{ cost_code: '88-888', sub_code: 'Turf' }] });
  // Somebody only Mansio's list carries.
  put('fct_mansio_lists',  { employees: [{ name: 'Morgan Mansio', job_class: 'Operator' }], equipment: [] });
  put('fct_kiewit_lists',  { employees: [{ name: 'Pat Pinetree' }], equipment: [] });
  put('fct_paving_lists',  { employees: [], equipment: [] });
}

// ── Server: the job picker ────────────────────────────────────────────────
async function jobPicker() {
  console.log('\n[/api/timesheet-jobs?division=mansio lists Mansio\'s jobs off its own index]');
  seed();
  const r = await call(jobsHandler, { division: 'mansio' }, WORKER);
  assert('mansio is a division the picker answers for', r.statusCode === 200, `${r.statusCode} ${JSON.stringify(r.body)}`);
  const jobs = (r.body && r.body.jobs) || [];
  assert('exactly the live Mansio jobs, labelled as the other divisions label theirs',
    same(jobs, [{ id: 'M100', label: 'Mansio Plant · 27001' }, { id: 'M200', label: 'Mansio Substation' }]),
    JSON.stringify(jobs));
  assert('no Pinetree or turf job leaks in', !jobs.some(j => /Pinetree|Hempfield|namesake/.test(j.label)),
    JSON.stringify(jobs));

  const k = await call(jobsHandler, { division: 'kiewit' }, WORKER);
  assert('Pinetree\'s picker is unchanged — and holds no Mansio job',
    k.statusCode === 200 && same((k.body.jobs || []).map(j => j.id).sort(), ['K1', 'M100'])
      && !(k.body.jobs || []).some(j => /Mansio/.test(j.label)),
    JSON.stringify(k.body));

  const t = await call(jobsHandler, { division: 'bogus' }, WORKER);
  assert('the 400 for an unknown division names mansio among the choices',
    t.statusCode === 400 && /\bmansio\b/.test(t.body.error), JSON.stringify(t.body));
}

// ── Server: the cost codes the split modal offers ────────────────────────
async function costCodes() {
  console.log('\n[/api/timesheet-job-costcodes reads a Mansio job\'s own codes]');
  seed();
  const r = await call(costCodeHandler, { division: 'mansio', jobId: 'M100' }, PAYROLL);
  assert('answered', r.statusCode === 200, `${r.statusCode} ${JSON.stringify(r.body)}`);
  assert('the codes are Mansio M100\'s — not its Pinetree or turf namesake\'s',
    same(r.body && r.body.cost_codes, [
      { cost_code: '03-100', sub_codes: [''] },
      { cost_code: '31-200', sub_codes: ['Backfill', 'Excavation'] },
    ]), JSON.stringify(r.body));
  const k = await call(costCodeHandler, { division: 'kiewit', jobId: 'M100' }, PAYROLL);
  assert('Pinetree\'s job of the same number still reads Pinetree\'s codes',
    k.statusCode === 200 && same(k.body.cost_codes, [{ cost_code: '99-999', sub_codes: ['Pinetree'] }]),
    JSON.stringify(k.body));
}

// ── Server: overtime on a Mansio job ─────────────────────────────────────
async function overtime() {
  console.log('\n[/api/job-overtime?division=mansio]');
  // Six nine-hour days on M100 in one week: past forty, so the job has overtime.
  OT_ROWS = ['2026-07-27', '2026-07-28', '2026-07-29', '2026-07-30', '2026-07-31', '2026-08-01'].map((d, i) => ({
    id: 100 + i, username: 'strickallen', entry_type: 'daily', status: 'approved',
    division: 'mansio', job_id: 'M100', work_date: d, created_at: `${d} 18:00:00`,
    computed_hours: 9, travel_hours: 0, haul_type: null, haul_hours: 0, haul_off_site_hours: 0, time_off_hours: 0,
  }));
  OT_PARAMS.length = 0;
  const r = await call(overtimeHandler, { division: 'mansio' }, MANSIO_PM);
  assert('mansio is a job division the overtime report answers for', r.statusCode === 200,
    `${r.statusCode} ${JSON.stringify(r.body)}`);
  assert('it asks payroll about Mansio\'s days', OT_PARAMS.some(v => v.includes('mansio')),
    JSON.stringify(OT_PARAMS));
  const m = r.body && r.body.jobs && r.body.jobs.M100;
  assert('and credits the overtime to the Mansio job', !!m && m.otHours > 0, JSON.stringify(r.body));
  const bad = await call(overtimeHandler, { division: 'dust' }, { companyCode: 'FCT', divisionRoles: { dust: 'level3' } });
  assert('the refusal for a non-job division names Mansio among the job divisions',
    bad.statusCode === 400 && /mansio/.test(bad.body.error), JSON.stringify(bad.body));
}

// ── Server: the company roster ───────────────────────────────────────────
async function roster() {
  console.log('\n[the company roster reads Mansio\'s list]');
  seed();
  const people = await readEmployeeRoster(fakeSql, 'FCT');
  const morgan = people.find(p => p.name === 'Morgan Mansio');
  assert('somebody only on fct_mansio_lists is on the roster', !!morgan, JSON.stringify(people.map(p => p.name)));
  assert('tagged as coming from mansio, with the job class the list gives',
    morgan && morgan.source === 'mansio' && morgan.job_class === 'Operator', JSON.stringify(morgan));
  assert('Pinetree\'s people are still there too', people.some(p => p.name === 'Pat Pinetree'));
}

// ── Server: the split's destinations ─────────────────────────────────────
function splitDest() {
  console.log('\n[a payroll split can send a row to Kiewit Mansio]');
  const r = entries.normalizeSplitDest({ division: 'mansio', job_id: 'M100', job_label: 'Mansio Plant' }, 0);
  assert('mansio is an accepted destination', !r.error && r.dest && r.dest.division === 'mansio' && r.dest.job_id === 'M100',
    JSON.stringify(r));
  assert('the server\'s destination list carries it', entries.SPLIT_DEST_DIVISIONS.includes('mansio'),
    JSON.stringify(entries.SPLIT_DEST_DIVISIONS));
}

// ── Pages ────────────────────────────────────────────────────────────────
const API = read('api/timesheet-entries.js');
const AUTO_INJECT = vm.runInNewContext(
  (API.match(/^const AUTO_INJECT_DIVISIONS = (\[[^\n]+\]);/m) || [])[1] || '[]');

function evalIn(code, ctx) {
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return ctx;
}
// The array or object literal a `const NAME = ...;` declares, evaluated.
function constValue(src, name, where) {
  const m = src.match(new RegExp(`const ${name} = ([\\[{][\\s\\S]*?[\\]}]);`));
  if (!m) throw new Error(`${where}: const ${name} not found`);
  return vm.runInNewContext('(' + m[1] + ')');
}
// Every <option value="kiewit"> in a page is followed straight away by Mansio's.
function optionsPaired(src) {
  const kiewit = src.match(/<option value="kiewit">Kiewit Pinetree<\/option>/g) || [];
  const paired = src.match(/<option value="kiewit">Kiewit Pinetree<\/option>\s*<option value="mansio">Kiewit Mansio<\/option>/g) || [];
  return { kiewit: kiewit.length, paired: paired.length };
}

async function payrollPage() {
  console.log('\n[payroll.html]');
  const src = read('payroll.html');
  const o = optionsPaired(src);
  assert('both division selects offer Kiewit Mansio after Kiewit Pinetree', o.kiewit === 2 && o.paired === 2,
    JSON.stringify(o));

  const { prettyDiv } = evalIn(requireFn(src, 'prettyDiv', 'payroll.html'), {});
  assert('prettyDiv names it Kiewit Mansio', prettyDiv('mansio') === 'Kiewit Mansio', prettyDiv('mansio'));
  assert('and Pinetree is still Kiewit Pinetree', prettyDiv('kiewit') === 'Kiewit Pinetree', prettyDiv('kiewit'));

  const SPLIT_DIVISIONS = constValue(src, 'SPLIT_DIVISIONS', 'payroll.html');
  assert('a Mansio day goes through the split modal — the divisions the server injects for',
    same(SPLIT_DIVISIONS, AUTO_INJECT) && SPLIT_DIVISIONS.includes('mansio'),
    `page ${JSON.stringify(SPLIT_DIVISIONS)} vs server ${JSON.stringify(AUTO_INJECT)}`);
  const daily = constValue(src, 'SPLIT_DEST_DAILY', 'payroll.html');
  const dests = constValue(src, 'SPLIT_DEST_DIVISIONS', 'payroll.html');
  assert('the split\'s destination picker offers Mansio, as a daily_tracking destination',
    daily.includes('mansio') && dests.includes('mansio'), JSON.stringify({ daily, dests }));

  // The split modal's per-job machines come from the payroll endpoint
  // (machines=1), which sends a payroll login with the job's division the
  // job's machines and nothing else of it (api/lib/payroll-machines.js).
  const fetched = [];
  const ctx = evalIn(
    requireFn(src, 'splitEquipNamesFor', 'payroll.html') + '\nasync ' + requireFn(src, 'loadEquipmentForSplit', 'payroll.html'),
    {
      splitEquipmentGlobal: ['Excavator'], splitEquipmentByDivision: {}, splitProjEquipment: null,
      _projEquipCache: {}, authHeaders: () => ({}), URLSearchParams,
      fetch: async url => {
        fetched.push(url);
        return { ok: true, json: async () => ({ cost_codes: [], assigned_equipment: ['Mansio Loader'] }) };
      },
    });
  const list = await ctx.loadEquipmentForSplit('mansio', 'M100');
  assert('a Mansio job\'s assigned machines are read from the payroll endpoint, for division mansio and the job',
    same(fetched, ['/api/timesheet-job-costcodes?division=mansio&jobId=M100&machines=1']), JSON.stringify(fetched));
  assert('and offered in the split', Array.isArray(list) && list.includes('Mansio Loader'), JSON.stringify(list));
  fetched.length = 0;
  await ctx.loadEquipmentForSplit('kiewit', 'K1');
  assert('Pinetree\'s from the same endpoint, for division kiewit',
    same(fetched, ['/api/timesheet-job-costcodes?division=kiewit&jobId=K1&machines=1']), JSON.stringify(fetched));
}

function timesheetPage() {
  console.log('\n[timesheet.html]');
  const src = read('timesheet.html');
  const o = optionsPaired(src);
  assert('the division picker offers Kiewit Mansio after Kiewit Pinetree', o.kiewit === 1 && o.paired === 1,
    JSON.stringify(o));
  const { prettyDivision } = evalIn(requireFn(src, 'prettyDivision', 'timesheet.html'), {});
  assert('prettyDivision names it Kiewit Mansio', prettyDivision('mansio') === 'Kiewit Mansio', prettyDivision('mansio'));
  const haul = constValue(src, 'HAUL_UNIT_DIVISIONS', 'timesheet.html');
  assert('a haul on a Mansio job asks for its truck — the list mirrors the server\'s injecting divisions',
    same(haul, AUTO_INJECT) && haul.includes('mansio'),
    `page ${JSON.stringify(haul)} vs server ${JSON.stringify(AUTO_INJECT)}`);
}

function otherPages() {
  console.log('\n[coding.html, driver.html, trucking.html]');
  const coding = constValue(read('coding.html'), 'DIV_LABEL', 'coding.html');
  assert('Code Time labels a Mansio day Mansio, and a Pinetree day Pinetree', coding.mansio === 'Mansio' && coding.kiewit === 'Pinetree', JSON.stringify(coding));
  const driver = constValue(read('driver.html'), 'DIV_LABEL', 'driver.html');
  assert('the driver page labels a Mansio haul Mansio, and a Pinetree haul Pinetree', driver.mansio === 'Mansio' && driver.kiewit === 'Pinetree', JSON.stringify(driver));
  const sched = constValue(read('trucking.html'), 'SCHED_DIVISIONS', 'trucking.html');
  const keys = sched.map(d => d.key);
  assert('the trucking Scheduler can assign a haul to a Mansio job, listed right after Pinetree',
    keys.indexOf('mansio') === keys.indexOf('kiewit') + 1 && sched.find(d => d.key === 'mansio').label === 'Mansio'
    && sched.find(d => d.key === 'kiewit').label === 'Pinetree',
    JSON.stringify(sched));
}

(async () => {
  try {
    await jobPicker();
    await costCodes();
    await overtime();
    await roster();
    splitDest();
    await payrollPage();
    timesheetPage();
    otherPages();
  } catch (err) {
    failed++;
    console.error('  ✗ threw:', err && err.stack || err);
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
