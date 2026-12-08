#!/usr/bin/env node
'use strict';
/**
 * The Construction Schedule editor and its templates, on Turf (tracker.html)
 * and Kiewit (kiewit-pinetree.html), when a read fails or a tab is out of
 * date: the real page in a real browser, over the real data handler and a
 * real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-cs-unloaded-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * A job's schedule (fct_conschedule_<job>, fct_kiewit_conschedule_<job>) and
 * the templates (fct_conschedule_templates, fct_kiewit_conschedule_templates)
 * are each saved whole. A read that failed used to stand in as an empty one:
 * a blank schedule, an empty template list, and the next change saved that
 * over everything stored. Checked here, on each page:
 *
 *   - a failed read of the schedule opens no blank schedule to edit: the tab
 *     says it could not be loaded, and nothing is saved — the add, Save now,
 *     leaving the job — so the stored rows stay. Once a read succeeds (the
 *     page tries again by itself, or Try again), the same add saves and keeps
 *     them;
 *   - a failed read of the templates is not taken for an empty list: Save as
 *     template, Delete template and Apply template change nothing and say why;
 *     once the templates are read (again by itself), the new one is saved
 *     beside the others;
 *   - Apply template over a schedule's tasks is a deliberate replace: sent with
 *     the baseUpdatedAt of the read its tasks were checked against (never
 *     ?force=1) and stored, as is another one straight after; the edit after it
 *     is an ordinary save, with no base, and so is a template applied to a new,
 *     blank schedule (scripts/test-cs-template-base-browser.js has the rest);
 *   - a tab whose copy is out of date — it read 2 rows, and 10 more were stored
 *     since from another tab — is refused when it adds one: it shows the
 *     server's reason as it stands, not that the edit was kept, sends that save
 *     once, then shows the 12 stored rows, and its next add saves. The same for
 *     the templates;
 *   - a save the server could not check (503 Unavailable) says why, and that
 *     the change is still on the page and goes with the next save, and the
 *     next edit saves it;
 *   - with the lists loaded, the ordinary add, edit, delete, leaving the job,
 *     Save as template and Delete template still save, none of them forced.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path   = require('path');
const http   = require('http');
const fs     = require('fs');
const Module = require('module');
const { Pool } = require('pg');

const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';
const URL_   = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }
const CO = 'TESTCSUNLOADED';

const pool = new Pool({ connectionString: URL_, max: 4 });
// Neon's tagged template, and its sql(text, params) form.
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const ROLES = { turf: 'admin', paving: 'admin', kiewit: 'admin' };
const USERS = {
  office: { userId: 1, username: 'office', name: 'Office user', companyCode: CO, companyName: 'Test Co', role: 'admin',
            isPlatformAdmin: false, divisionRoles: ROLES, allowedDivisions: Object.keys(ROLES) },
};
const whoOf = r => USERS[String((r.headers && (r.headers.authorization || r.headers.Authorization)) || '').replace(/^Bearer\s+/, '')] || null;
const AUTH = path.resolve(ROOT, 'api/lib/auth.js');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const realAuth = require(AUTH);
const authStub = Object.assign({}, realAuth, {
  requireAuth: async (r, res) => { const u = whoOf(r); if (!u) { res.status(401).json({ error: 'no' }); return null; } return u; },
  requireDivision: async (r, res) => {
    const u = whoOf(r); if (!u) { res.status(401).json({ error: 'no' }); return null; }
    return { payload: u, division: (r.query && r.query.division) || 'turf' };
  },
});
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === AUTH) return authStub;
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return orig.apply(this, arguments);
};
process.env.DATABASE_URL = URL_;
const H = {
  data: require(path.join(ROOT, 'api/data/[key].js')),
  rows: require(path.join(ROOT, 'api/daily-rows.js')),
  bid:  require(path.join(ROOT, 'api/bid-items.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined && detail !== '' ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }

const server = http.createServer((rq, res) => {
  const f = path.join(ROOT, decodeURIComponent(rq.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.json') ? 'application/json' : 'text/html' });
  res.end(fs.readFileSync(f));
});

async function cleanUp() {
  await pool.query('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await pool.query('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
}
// "Another user": straight into the database.
const putKey = (key, value) => pool.query(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await pool.query('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.rows.length ? r.rows[0].value : undefined; };
const storedRowIds = async key => { const v = await getKey(key); return v && Array.isArray(v.rows) ? v.rows.map(r => r.id) : null; };
const storedTplIds = async key => { const v = await getKey(key); return Array.isArray(v) ? v.map(t => t.id) : null; };
const day = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

// ── What is stored ────────────────────────────────────────────────────────────
const WORK = ['Mobilize', 'Erosion controls', 'Strip topsoil', 'Rough grade', 'Storm drain', 'Stone base',
  'Fine grade', 'Curb and nailer', 'Turf install', 'Infill', 'Striping', 'Punch list'];
const task = (id, description, duration) => ({ id, kind: 'task', status: 'Not Yet Started', priority: 'High', start: '', end: '',
  duration: String(duration), sched: 'seq', offField: false, code: '', subcode: '', description, deliverable: '', pct: 0, deps: [] });
const rowsN = (n, tag) => Array.from({ length: n }, (_, i) => task(`${tag}${i + 1}`, `${WORK[i % WORK.length]} (${tag}${i + 1})`, 2 + (i % 4)));
const sched = (jobId, rows) => ({ v: 1, workWeek: 5, header: { heading: 'Stadium', projectTitle: 'Field', pm: 'Dale', company: 'Test Co', date: '12/1/26' },
  rows, projectId: jobId, updatedAt: '2026-12-01T00:00:00.000Z' });
const tplRows = (k, name) => Array.from({ length: k }, (_, i) => ({ kind: 'task', status: 'Not Yet Started', priority: 'High', start: '', end: '',
  duration: String(1 + i), sched: 'seq', tid: 't' + i, schedRef: '', offField: false, code: '', subcode: '',
  description: `${name} step ${i + 1}`, deliverable: '', pct: 0 }));
const tpl = (id, name, k) => ({ id, name, rows: tplRows(k, name) });
const JOB = (id, name) => ({ id, 'project-name': name, status: 'In Progress', 'contract-amount': '100000', 'start-date': day(120), 'end-date': day(-30),
  bidItems: [{ id: 'b-' + id, cost_code: 'Turf', sub_code: 'Install', unit: 'SF', quantity: '1000', unit_cost: '5', change_orders: [] }] });

const PAGES = [
  { file: 'tracker.html', division: 'turf', prefix: 'fct_', cs: 'fct_conschedule_', tpl: 'fct_conschedule_templates',
    index: { ids: ['j1', 'j2'], archived: [], _ts: 1000 } },
  { file: 'kiewit-pinetree.html', division: 'kiewit', prefix: 'fct_kiewit_', cs: 'fct_kiewit_conschedule_', tpl: 'fct_kiewit_conschedule_templates',
    index: { ids: ['j1', 'j2'], _ts: 1000 } },
];
async function seedJobs(cfg) {
  await putKey(cfg.prefix + 'project_j1', JOB('j1', 'Job One'));
  await putKey(cfg.prefix + 'project_j2', JOB('j2', 'Job Two'));
  await putKey(cfg.prefix + 'projects_index', cfg.index);
  await putKey(cfg.prefix + 'lists', { equipment: [], employees: [{ name: 'Dale' }], suppliers: [], cost_codes: [{ value: 'Turf', description: 'Turf' }] });
}

// ── The page ──────────────────────────────────────────────────────────────────
function viaHandler(handler, route, query, headers) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  return new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers, body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  }).then(out => {
    route.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.body) }).catch(() => {});
    return out;
  });
}

let browser = null, BASE = '';
/**
 * The page opened and booted, on its Construction Schedule tab. `ctl.failGet`:
 * the keys whose reads are answered 503 (a failed read) while they are in it.
 * `ctl.answerPut[key]`: the next save of that key answered with this instead
 * of being handled. `ctl.prompt`: what the next prompt is answered with.
 * Every request to the data handler is in `log`, a save with what it sent,
 * whether it was forced, the base it carried (baseUpdatedAt), and the answer.
 */
async function openPage(cfg, ctl) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [], dialogs = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => {
    dialogs.push(d.type() + ': ' + d.message());
    (d.type() === 'prompt' ? d.accept(ctl.prompt || '') : d.accept()).catch(() => {});
  });
  await page.addInitScript(({ t, user, division }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The minute-long polls stay out of it; nothing here waits on one.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: 'office', user: USERS.office, division: cfg.division });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const q = Object.fromEntries(url.searchParams);
    const headers = Object.assign({}, rq.headers());
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      const e = { m, key, force: q.force === '1', t: Date.now() };
      if (m === 'PUT') {
        try { const b = JSON.parse(rq.postData() || '{}'); e.value = b.value; e.base = b.baseUpdatedAt; } catch { e.value = undefined; }
      }
      log.push(e);
      if (m === 'GET' && ctl.failGet.has(key)) { e.status = 503; e.body = { error: 'Database error' }; return json(e.body, 503); }
      if (m === 'PUT' && ctl.answerPut[key]) {
        const a = ctl.answerPut[key]; delete ctl.answerPut[key];
        e.status = a.status; e.body = a.body; return json(a.body, a.status);
      }
      const out = await viaHandler(H.data, route, { ...q, key }, headers);
      e.body = out.body; e.status = out.status;
      return;
    }
    if (p === '/api/daily-rows') { await viaHandler(H.rows, route, q, headers); return; }
    if (p === '/api/bid-items') { await viaHandler(H.bid, route, q, headers); return; }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/trucking') return json(m === 'GET' ? { truckingEntries: [] } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    return json({});
  });
  await page.goto(BASE + '/' + cfg.file);
  await page.waitForFunction(() => typeof _bootReady !== 'undefined', null, { timeout: 30000 });
  await page.evaluate(() => _bootReady);
  await sleep(500);
  await page.evaluate(() => schedulesSwitchTab('construction'));
  await page.waitForSelector('#cs-job-input', { timeout: 10000 });
  return { ctx, page, errors, log, dialogs };
}

const puts = (log, key) => log.filter(l => l.m === 'PUT' && l.key === key);
const reads = (log, key) => log.filter(l => l.m === 'GET' && l.key === key);
// The next save of `key` after the first `n`, once answered (null if none came).
async function nextPut(T, key, n, ms = 8000) {
  await until(() => puts(T.log, key).length > n && puts(T.log, key)[n].status !== undefined, ms);
  const e = puts(T.log, key)[n];
  return e && e.status !== undefined ? e : null;
}
const banner = page => page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || {}).textContent || '' : '';
});
const hideBanner = page => page.evaluate(() => { const b = document.getElementById('save-error-banner'); if (b) b.style.display = 'none'; });
const rootText = page => page.evaluate(() => (document.getElementById('construction-root') || {}).textContent || '');
const editorShown = page => page.evaluate(() => !!document.getElementById('cs-save-ind'));
const indicator = page => page.evaluate(() => { const e = document.getElementById('cs-save-ind'); return e ? e.textContent : ''; });
// The rows on screen, by id (each has its delete button).
const shownRows = page => page.$$eval('#construction-root button[onclick^="_csDeleteRow("]',
  bs => bs.map(b => (b.getAttribute('onclick').match(/'([^']+)'/) || [])[1]));
const templateMenu = page => page.$$eval('#construction-root select[onchange*="_csApplyTemplate"] option',
  os => os.map(o => o.value).filter(Boolean));
const ADD = '#construction-root button[onclick="_csAddTask()"]';
async function pick(page, name) {
  await page.fill('#cs-job-input', name);
  await page.click('#construction-root button[onclick="_csPickJob()"]');
  await page.waitForFunction(() => {
    const r = document.getElementById('construction-root');
    return !!r && (!!document.getElementById('cs-save-ind') || /could not be loaded/.test(r.textContent));
  }, null, { timeout: 15000 });
}
async function clickIf(page, sel) {
  try { await page.click(sel, { timeout: 2000 }); return true; } catch { return false; }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const has = (list, ids) => Array.isArray(list) && ids.every(id => list.includes(id));

async function runPage(cfg) {
  const CS = id => cfg.cs + id, TPL = cfg.tpl, F = cfg.file;
  const TEMPLATES = [tpl('tp1', 'Turf field standard', 6), tpl('tp2', 'Track and field', 8), tpl('tp3', 'Small repair', 3)];
  const TPL_IDS = TEMPLATES.map(t => t.id);

  // ── A failed read of the schedule, then of the templates ───────────────────
  console.log(`\n[${F}: the schedule's read fails, then succeeds]`);
  await cleanUp();
  await seedJobs(cfg);
  const S12 = rowsN(12, 's');
  const S12_IDS = S12.map(r => r.id);
  await putKey(CS('j1'), sched('j1', S12));
  await putKey(CS('j2'), sched('j2', rowsN(3, 'w')));
  await putKey(TPL, TEMPLATES);
  const ctlA = { failGet: new Set([CS('j1'), TPL]), answerPut: {}, prompt: 'From Job One' };
  const A = await openPage(cfg, ctlA);
  await pick(A.page, 'Job One');
  assert('(control) the read of the schedule was answered 503', reads(A.log, CS('j1')).some(l => l.status === 503),
    JSON.stringify(reads(A.log, CS('j1')).map(l => l.status)));
  assert('no blank schedule is opened to edit: no task table, no + Add Task', !(await editorShown(A.page)) && !(await A.page.$(ADD)),
    (await rootText(A.page)).slice(0, 200));
  assert('  the tab says the schedule could not be loaded, and offers to try again',
    /could not be loaded/.test(await rootText(A.page)) && !!(await A.page.$('#construction-root button[onclick="_csRetryLoad()"]')),
    (await rootText(A.page)).slice(0, 200));
  // The ordinary add, where the page offers it (it did: on the blank schedule).
  if (await A.page.$(ADD)) await A.page.click(ADD);
  // Save now: the save itself, asked for.
  await A.page.evaluate(() => _csSaveNow());
  await sleep(2600);   // past the first retry, which fails too
  assert('nothing of the schedule is sent: no save of it at all', puts(A.log, CS('j1')).length === 0,
    JSON.stringify(puts(A.log, CS('j1')).map(l => [l.status, (l.value && l.value.rows || []).length])));
  assert('  the stored schedule is intact: its 12 rows', same(await storedRowIds(CS('j1')), S12_IDS), JSON.stringify(await storedRowIds(CS('j1'))));
  assert('  a save asked for says why: the rows have not loaded, and not that anything was kept',
    /have not loaded from the server/.test(await banner(A.page)) && !/kept locally/i.test(await banner(A.page)), await banner(A.page));
  assert('  it read the schedule again by itself (still failing)', reads(A.log, CS('j1')).length >= 2, reads(A.log, CS('j1')).length);

  // The read succeeds: the page's next try loads it.
  await hideBanner(A.page);
  ctlA.failGet.delete(CS('j1'));
  const loaded = await until(async () => (await editorShown(A.page)) && (await shownRows(A.page)).length === 12, 12000);
  assert('once the read succeeds, the page loads the schedule by itself: the 12 stored rows on screen', loaded,
    JSON.stringify(await shownRows(A.page)));
  assert('  without saving anything', puts(A.log, CS('j1')).length === 0, puts(A.log, CS('j1')).length);
  let n = puts(A.log, CS('j1')).length;
  await A.page.click(ADD).catch(() => {});
  let e = await nextPut(A, CS('j1'), n);
  assert('the same add then saves (200), as an ordinary save', e && e.status === 200 && !e.force, e && JSON.stringify([e.status, e.force]));
  const after = await storedRowIds(CS('j1'));
  assert('  and keeps the stored rows: 13 stored, the 12 among them', after && after.length === 13 && has(after, S12_IDS), JSON.stringify(after));

  // The templates' read failed when the editor was first drawn.
  console.log(`\n[${F}: the templates' read fails, then succeeds]`);
  await until(() => reads(A.log, TPL).some(l => l.status === 503), 5000);
  assert('(control) the read of the templates was answered 503', reads(A.log, TPL).some(l => l.status === 503),
    JSON.stringify(reads(A.log, TPL).map(l => l.status)));
  await until(async () => /Templates did not load/.test(await rootText(A.page)), 3000);
  assert('no template menus, and the toolbar says the templates did not load',
    (await templateMenu(A.page)).length === 0 && /Templates did not load/.test(await rootText(A.page)),
    JSON.stringify(await templateMenu(A.page)));
  const tplPuts0 = puts(A.log, TPL).length;
  await A.page.click('#construction-root button[onclick="_csSaveAsTemplate()"]').catch(() => {});
  await sleep(1200);
  assert('Save as template sends nothing of the templates', puts(A.log, TPL).length === tplPuts0,
    JSON.stringify(puts(A.log, TPL).map(l => [l.status, (l.value || []).length])));
  assert('  the stored templates are intact', same(await storedTplIds(TPL), TPL_IDS), JSON.stringify(await storedTplIds(TPL)));
  assert('  and the page says why, not that anything was kept',
    /schedule templates have not loaded from the server/.test(await banner(A.page)) && !/kept locally/i.test(await banner(A.page)), await banner(A.page));
  await hideBanner(A.page);
  const rowsBefore = await A.page.evaluate(() => _csData.rows.map(r => r.id));
  n = puts(A.log, CS('j1')).length;
  await A.page.evaluate(() => { _csApplyTemplate('tp1'); _csDeleteTemplate('tp2'); });
  await sleep(1500);
  assert('Apply template and Delete template with the templates unread change nothing: no save of either list',
    puts(A.log, TPL).length === tplPuts0 && puts(A.log, CS('j1')).length === n,
    JSON.stringify(A.log.filter(l => l.m === 'PUT').map(l => [l.key, l.status])));
  assert('  the schedule on screen is as it was', same(await A.page.evaluate(() => _csData.rows.map(r => r.id)), rowsBefore));
  assert('  and the page says why', /schedule templates have not loaded/.test(await banner(A.page)), await banner(A.page));
  await hideBanner(A.page);
  ctlA.failGet.delete(TPL);
  const tplLoaded = await until(async () => same((await templateMenu(A.page)).sort(), TPL_IDS.slice().sort()), 16000);
  assert('once their read succeeds, the page loads the templates by itself: the 3 stored in the menu', tplLoaded,
    JSON.stringify(await templateMenu(A.page)));
  ctlA.prompt = 'From Job One';
  await A.page.click('#construction-root button[onclick="_csSaveAsTemplate()"]').catch(() => {});
  e = await nextPut(A, TPL, tplPuts0);
  assert('Save as template then saves (200)', e && e.status === 200 && !e.force, e && JSON.stringify([e.status, e.force]));
  const tplAfter = await storedTplIds(TPL);
  assert('  beside the stored templates: 4 stored, the 3 among them', tplAfter && tplAfter.length === 4 && has(tplAfter, TPL_IDS), JSON.stringify(tplAfter));

  // Leaving a job whose read failed, and Try again.
  console.log(`\n[${F}: leaving a job whose schedule did not load; Try again]`);
  await A.page.click('#construction-root button[onclick="_csChangeJob()"]');
  await A.page.waitForSelector('#cs-job-input');
  ctlA.failGet.add(CS('j2'));
  await pick(A.page, 'Job Two');
  await A.page.click('#construction-root button[onclick="_csChangeJob()"]').catch(() => {});
  await A.page.waitForSelector('#cs-job-input', { timeout: 5000 }).catch(() => {});
  await sleep(800);
  assert('← Change job from a schedule that did not load saves nothing', puts(A.log, CS('j2')).length === 0,
    JSON.stringify(puts(A.log, CS('j2')).map(l => [l.status, (l.value && l.value.rows || []).length])));
  await pick(A.page, 'Job Two');
  ctlA.failGet.delete(CS('j2'));
  const retried = await clickIf(A.page, '#construction-root button[onclick="_csRetryLoad()"]');
  const two = await until(async () => (await editorShown(A.page)) && (await shownRows(A.page)).length === 3, 5000);
  assert('Try again loads it: its 3 stored rows on screen', retried && two, JSON.stringify(await shownRows(A.page)));
  assert('  and nothing of it was saved meanwhile; the stored rows are as they were',
    puts(A.log, CS('j2')).length === 0 && same(await storedRowIds(CS('j2')), ['w1', 'w2', 'w3']),
    JSON.stringify([puts(A.log, CS('j2')).length, await storedRowIds(CS('j2'))]));
  assert('no page errors', A.errors.length === 0, A.errors.join(' | '));
  await A.ctx.close();

  // ── Loaded: the ordinary flows, and the deliberate replaces ────────────────
  console.log(`\n[${F}: with the lists loaded, the ordinary changes save]`);
  await cleanUp();
  await seedJobs(cfg);
  await putKey(CS('j1'), sched('j1', S12));
  await putKey(TPL, TEMPLATES);
  const ctlB = { failGet: new Set(), answerPut: {}, prompt: '' };
  const B = await openPage(cfg, ctlB);
  await pick(B.page, 'Job One');
  await until(async () => (await shownRows(B.page)).length === 12 && (await templateMenu(B.page)).length === 3, 6000);
  n = puts(B.log, CS('j1')).length;
  await B.page.click(ADD);
  e = await nextPut(B, CS('j1'), n);
  const addedId = (await shownRows(B.page)).find(id => !S12_IDS.includes(id));
  assert('+ Add Task saves (200), not forced', e && e.status === 200 && !e.force, e && JSON.stringify([e.status, e.force]));
  assert('  13 rows stored', ((await storedRowIds(CS('j1'))) || []).length === 13, JSON.stringify(await storedRowIds(CS('j1'))));
  n = puts(B.log, CS('j1')).length;
  await B.page.fill(`#construction-root input[oninput^="_csEdit('${addedId}','description'"]`, 'Goal posts');
  e = await nextPut(B, CS('j1'), n);
  const rowOf = async (key, id) => (((await getKey(key)) || {}).rows || []).find(r => r.id === id);
  assert('typing a description saves it (200), not forced', e && e.status === 200 && !e.force
    && ((await rowOf(CS('j1'), addedId)) || {}).description === 'Goal posts', e && JSON.stringify([e.status, e.force]));
  n = puts(B.log, CS('j1')).length;
  await B.page.click(`#construction-root button[onclick="_csDeleteRow('s1')"]`);
  e = await nextPut(B, CS('j1'), n);
  const afterDel = await storedRowIds(CS('j1'));
  assert('deleting a row saves (200), not forced: 12 stored, without it', e && e.status === 200 && !e.force
    && afterDel && afterDel.length === 12 && !afterDel.includes('s1'), JSON.stringify([e && e.status, afterDel]));
  n = puts(B.log, CS('j1')).length;
  await B.page.fill(`#construction-root input[oninput^="_csEdit('s2','description'"]`, 'Strip topsoil, north end');
  await B.page.click('#construction-root button[onclick="_csChangeJob()"]');
  e = await nextPut(B, CS('j1'), n);
  assert('an edit and ← Change job straight after: the edit is saved as the job is left (200), not forced',
    e && e.status === 200 && !e.force && ((await rowOf(CS('j1'), 's2')) || {}).description === 'Strip topsoil, north end',
    JSON.stringify([e && e.status, (await rowOf(CS('j1'), 's2'))]));
  await pick(B.page, 'Job One');
  await until(async () => (await shownRows(B.page)).length === 12, 5000);
  let tn = puts(B.log, TPL).length;
  ctlB.prompt = 'Job One list';
  await B.page.click('#construction-root button[onclick="_csSaveAsTemplate()"]');
  e = await nextPut(B, TPL, tn);
  let tIds = await storedTplIds(TPL);
  assert('Save as template saves (200), not forced: 4 stored', e && e.status === 200 && !e.force && tIds && tIds.length === 4 && has(tIds, TPL_IDS),
    JSON.stringify([e && e.status, tIds]));
  tn = puts(B.log, TPL).length;
  await B.page.selectOption('#construction-root select[onchange*="_csDeleteTemplate"]', 'tp3');
  e = await nextPut(B, TPL, tn);
  tIds = await storedTplIds(TPL);
  assert('Delete template saves (200), not forced: 3 stored, without it', e && e.status === 200 && !e.force && tIds && tIds.length === 3 && !tIds.includes('tp3'),
    JSON.stringify([e && e.status, tIds]));

  console.log(`\n[${F}: Apply template is a deliberate replace]`);
  n = puts(B.log, CS('j1')).length;
  const dialogs0 = B.dialogs.length;
  await B.page.selectOption('#construction-root select[onchange*="_csApplyTemplate"]', 'tp1');
  e = await nextPut(B, CS('j1'), n);
  let st = (await getKey(CS('j1'))) || {};
  assert('Apply template over the 12 tasks asks first, then is sent with a base (baseUpdatedAt), not ?force=1, and stored (200)',
    B.dialogs.slice(dialogs0).some(d => /^confirm: Replace the current task list/.test(d)) && e && e.status === 200 && !e.force && !!e.base,
    JSON.stringify([B.dialogs.slice(dialogs0), e && e.status, e && e.force, e && e.base]));
  assert('  the stored schedule is the template\'s 6 tasks, none of the 12',
    (st.rows || []).length === 6 && st.rows.every(r => /^Turf field standard step/.test(r.description)) && !st.rows.some(r => S12_IDS.includes(r.id)),
    JSON.stringify((st.rows || []).map(r => r.description)));
  const firstTplRow = (st.rows || [])[0] && st.rows[0].id;
  n = puts(B.log, CS('j1')).length;
  await B.page.fill(`#construction-root input[oninput^="_csEdit('${firstTplRow}','description'"]`, 'Mobilize crew');
  e = await nextPut(B, CS('j1'), n);
  assert('the edit after it is an ordinary save: not forced, no base (200)', e && e.status === 200 && !e.force && !e.base
    && ((await rowOf(CS('j1'), firstTplRow)) || {}).description === 'Mobilize crew', e && JSON.stringify([e.status, e.force, e.base]));
  n = puts(B.log, CS('j1')).length;
  await B.page.selectOption('#construction-root select[onchange*="_csApplyTemplate"]', 'tp2');
  e = await nextPut(B, CS('j1'), n);
  st = (await getKey(CS('j1'))) || {};
  assert('another template applied over those is sent with a base, not forced, and stored: its 8 tasks', e && e.status === 200 && !e.force && !!e.base
    && (st.rows || []).length === 8 && st.rows.every(r => /^Track and field step/.test(r.description)),
    JSON.stringify([e && e.status, e && e.force, e && e.base, (st.rows || []).map(r => r.description)]));
  n = puts(B.log, CS('j1')).length;
  await B.page.evaluate(() => { _csApplyTemplate('tp1'); });
  await B.page.waitForFunction(() => _csData && _csData.rows.length === 6, null, { timeout: 4000 }).catch(() => {});
  await B.page.evaluate(() => { _csApplyTemplate('tp2'); });
  // The second is checked against what is stored, so the first's save, still
  // waiting, goes before it: two saves, each with its own base.
  e = await nextPut(B, CS('j1'), n + 1);
  await sleep(1000);
  st = (await getKey(CS('j1'))) || {};
  const pair = puts(B.log, CS('j1')).slice(n);
  assert('two applied straight after each other, inside one save\'s wait: the first\'s save goes first, then the second\'s; each with a base, '
    + 'neither forced; the second\'s 8 tasks stored',
    pair.length === 2 && pair.every(l => l.status === 200 && !l.force && !!l.base) && pair[0].base !== pair[1].base
      && (pair[0].value.rows || []).length === 6 && (st.rows || []).length === 8 && st.rows.every(r => /^Track and field step/.test(r.description)),
    JSON.stringify([pair.map(l => [l.status, l.force, l.base, (l.value && l.value.rows || []).length]), (st.rows || []).length]));
  n = puts(B.log, CS('j1')).length;
  await B.page.click(ADD);
  e = await nextPut(B, CS('j1'), n);
  assert('  and the add after it is not forced, and has no base (200)', e && e.status === 200 && !e.force && !e.base,
    e && JSON.stringify([e.status, e.force, e.base]));

  // A new schedule: nothing stored, one blank row. The template replaces nothing.
  await B.page.click('#construction-root button[onclick="_csChangeJob()"]');
  await pick(B.page, 'Job Two');
  await until(async () => (await shownRows(B.page)).length === 1, 4000);
  const d2 = B.dialogs.length;
  n = puts(B.log, CS('j2')).length;
  await B.page.selectOption('#construction-root select[onchange*="_csApplyTemplate"]', 'tp1');
  e = await nextPut(B, CS('j2'), n);
  st = (await getKey(CS('j2'))) || {};
  assert('Apply template to a new, blank schedule: no question asked, an ordinary save (not forced, no base), stored (200)',
    B.dialogs.length === d2 && e && e.status === 200 && !e.force && !e.base && (st.rows || []).length === 6,
    JSON.stringify([B.dialogs.slice(d2), e && e.status, e && e.force, e && e.base, (st.rows || []).length]));

  // A save the server could not check against what is stored.
  console.log(`\n[${F}: a save the server could not check]`);
  const UNAVAILABLE = 'The server could not check this save against what is stored, so nothing was saved. Try again in a moment.';
  ctlB.answerPut[CS('j2')] = { status: 503, body: { error: 'Unavailable', detail: UNAVAILABLE } };
  n = puts(B.log, CS('j2')).length;
  await B.page.click(ADD);
  e = await nextPut(B, CS('j2'), n);
  await until(async () => (await banner(B.page)) !== '', 3000);
  assert('(control) the save was answered 503 Unavailable', e && e.status === 503, e && e.status);
  assert('  the page shows the server\'s reason, and that the change is still on the page and goes with the next save',
    (await banner(B.page)) === '⚠ ' + UNAVAILABLE.replace(/\s*Try again in a moment\.?\s*$/, '') + ' The change is still on this page and goes with the next save; if the page stops showing it, make it again.', await banner(B.page));
  assert('  and the schedule\'s indicator shows the save failed', /Save failed/.test(await indicator(B.page)), await indicator(B.page));
  await hideBanner(B.page);
  n = puts(B.log, CS('j2')).length;
  await B.page.click(ADD);
  e = await nextPut(B, CS('j2'), n);
  st = (await getKey(CS('j2'))) || {};
  assert('  the next edit saves it all (200): the 6 tasks and both added', e && e.status === 200 && (st.rows || []).length === 8,
    JSON.stringify([e && e.status, (st.rows || []).length]));
  assert('no page errors', B.errors.length === 0, B.errors.join(' | '));
  await B.ctx.close();

  // ── A tab whose copy is out of date ─────────────────────────────────────────
  console.log(`\n[${F}: a tab that read 2 rows, after 10 more were stored from another tab]`);
  await cleanUp();
  await seedJobs(cfg);
  const TWO = rowsN(2, 'a');
  await putKey(CS('j1'), sched('j1', TWO));
  await putKey(TPL, TEMPLATES.slice(0, 2));
  const ctlC = { failGet: new Set(), answerPut: {}, prompt: '' };
  const C = await openPage(cfg, ctlC);
  await pick(C.page, 'Job One');
  await until(async () => (await shownRows(C.page)).length === 2 && (await templateMenu(C.page)).length === 2, 6000);
  assert('(control) the tab shows the 2 rows and the 2 templates', (await shownRows(C.page)).length === 2 && (await templateMenu(C.page)).length === 2,
    JSON.stringify([await shownRows(C.page), await templateMenu(C.page)]));
  const TWELVE = TWO.concat(rowsN(10, 'n'));
  const TWELVE_IDS = TWELVE.map(r => r.id);
  await putKey(CS('j1'), sched('j1', TWELVE));
  const TPL12 = TEMPLATES.slice(0, 2).concat(Array.from({ length: 10 }, (_, i) => tpl('tx' + (i + 1), 'Colleague template ' + (i + 1), 2)));
  const TPL12_IDS = TPL12.map(t => t.id);
  await putKey(TPL, TPL12);

  n = puts(C.log, CS('j1')).length;
  await C.page.click(ADD);
  e = await nextPut(C, CS('j1'), n);
  const detail = e && e.body && e.body.detail;
  assert('its add is refused by the server: 409, as a wipe (kept 2 of 12, 1 new)', e && e.status === 409 && e.body && e.body.error === 'Reload'
    && same(e.body.wipe, { stored: 12, kept: 2, added: 1 }), e && JSON.stringify([e.status, e.body]));
  await until(async () => (await banner(C.page)) !== '', 3000);
  assert('  the page shows the server\'s text as it stands, not that the edit was kept',
    !!detail && (await banner(C.page)) === '⚠ ' + detail && !/kept/i.test(await banner(C.page)), await banner(C.page));
  const twelveShown = await until(async () => same((await shownRows(C.page)).slice().sort(), TWELVE_IDS.slice().sort()), 6000);
  assert('  it reads the schedule again and shows the 12 stored rows', twelveShown, JSON.stringify(await shownRows(C.page)));
  await sleep(3000);
  assert('  and does not send that save again', puts(C.log, CS('j1')).length === n + 1,
    JSON.stringify(puts(C.log, CS('j1')).slice(n).map(l => [l.status, (l.value && l.value.rows || []).length])));
  assert('  the stored schedule is the 12 rows', same(await storedRowIds(CS('j1')), TWELVE_IDS), JSON.stringify(await storedRowIds(CS('j1'))));
  await hideBanner(C.page);
  n = puts(C.log, CS('j1')).length;
  await C.page.click(ADD).catch(() => {});
  e = await nextPut(C, CS('j1'), n);
  const now13 = await storedRowIds(CS('j1'));
  assert('the tab is not stuck: its next add saves (200), the 12 kept', e && e.status === 200 && now13 && now13.length === 13 && has(now13, TWELVE_IDS),
    JSON.stringify([e && e.status, now13]));

  console.log(`\n[${F}: the same for the templates: 2 read, 10 more stored since]`);
  await hideBanner(C.page);
  tn = puts(C.log, TPL).length;
  ctlC.prompt = 'Stale tab template';
  await C.page.click('#construction-root button[onclick="_csSaveAsTemplate()"]');
  e = await nextPut(C, TPL, tn);
  const tDetail = e && e.body && e.body.detail;
  assert('its Save as template is refused by the server: 409, as a wipe (kept 2 of 12, 1 new)', e && e.status === 409 && e.body && e.body.error === 'Reload'
    && same(e.body.wipe, { stored: 12, kept: 2, added: 1 }), e && JSON.stringify([e.status, e.body]));
  await until(async () => (await banner(C.page)) !== '', 3000);
  assert('  the page shows the server\'s text as it stands, not that the edit was kept',
    !!tDetail && (await banner(C.page)) === '⚠ ' + tDetail && !/kept/i.test(await banner(C.page)), await banner(C.page));
  const twelveTpl = await until(async () => same((await templateMenu(C.page)).slice().sort(), TPL12_IDS.slice().sort()), 6000);
  assert('  it reads the templates again: the 12 stored in the menu', twelveTpl, JSON.stringify(await templateMenu(C.page)));
  await sleep(3000);
  assert('  and does not send that save again', puts(C.log, TPL).length === tn + 1,
    JSON.stringify(puts(C.log, TPL).slice(tn).map(l => [l.status, (l.value || []).length])));
  assert('  the stored templates are the 12', same(await storedTplIds(TPL), TPL12_IDS), JSON.stringify(await storedTplIds(TPL)));
  await hideBanner(C.page);
  tn = puts(C.log, TPL).length;
  ctlC.prompt = 'After the read';
  await C.page.click('#construction-root button[onclick="_csSaveAsTemplate()"]');
  e = await nextPut(C, TPL, tn);
  tIds = await storedTplIds(TPL);
  assert('its next Save as template saves (200), the 12 kept', e && e.status === 200 && tIds && tIds.length === 13 && has(tIds, TPL12_IDS),
    JSON.stringify([e && e.status, tIds]));
  assert('no page errors', C.errors.length === 0, C.errors.join(' | '));
  await C.ctx.close();
}

(async () => {
  const t0 = Date.now();
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    for (const cfg of PAGES) await runPage(cfg);
  } catch (err) {
    failed++;
    console.error('  ✗ the run stopped: ' + (err && err.stack || err));
  } finally {
    await cleanUp().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed  (${Math.round((Date.now() - t0) / 1000)} s)`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
