#!/usr/bin/env node
'use strict';
/**
 * Apply template on the Construction Schedule, Turf (tracker.html) and Kiewit
 * (kiewit-pinetree.html): a replace checked against a base, never forced. The
 * real page in a real browser, over the real data handler and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-cs-template-base-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * Applying a template over a schedule's tasks replaces them on purpose. It used
 * to be saved with ?force=1, from whatever copy the tab held, and the force
 * stayed on until a save landed: a tab whose copy was out of date (the
 * schedule tab has no poll) erased the rows saved from elsewhere since, and a
 * forced save that failed on the network went out again, still forced, with
 * the next edit. Now the page saves what it holds, reads the schedule, and
 * applies the template only over the tasks stored; its saves carry that
 * read's updated_at (baseUpdatedAt) until one lands, and the server refuses
 * them if anyone has saved since. Checked here, on each page:
 *
 *   - a tab out of date (it read 6 tasks; 10 more stored since) applies
 *     nothing: no save of the schedule, the 16 stored intact, the page says
 *     why and shows the 16, and says so until the schedule is saved; applied
 *     again then, it is saved, and that message goes;
 *   - over current content the template is saved: sent with the base of the
 *     read (the stored updated_at), not ?force=1; the edit after it has none;
 *   - its save fails on the network, then a colleague stores rows: the next
 *     edit's save carries the same base and is refused (409 Conflict), sent
 *     once, nothing stored is lost, the page says the template was not applied
 *     and shows what is stored; that message goes once the next save lands;
 *   - its save fails on the network and nobody else edits: the next edit's
 *     save, with the base, lands the replace;
 *   - its save landed but the answer was lost: the next edit meets its own
 *     replace as a Conflict; the page says that change was not saved, and
 *     shows the stored copy, the template on it;
 *   - an edit made while the replace's save is out waits for its answer, then
 *     goes as an ordinary save: no Conflict with its own replace;
 *   - the read before it fails, or the tab's own waiting change cannot be
 *     saved first: nothing applied, nothing sent over the stored rows, and the
 *     page says why;
 *   - tasks holding only a cost code, sub code or deliverable are asked about
 *     before they are replaced, and No changes nothing;
 *   - tasks stored without a Code or Subcode field (older saves): the editor
 *     fills in blank ones as it draws them, which is no change, and the
 *     template is applied (saved with a base), not refused as changed.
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
const CO = 'TESTU1FJACSBASE';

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
async function until(cond, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (await cond()) return true; } catch { /* not there yet */ }
    await sleep(100);
  }
  return false;
}
// The same content whatever order its keys came back in (jsonb sorts them).
const stable = v => (v === null || typeof v !== 'object') ? JSON.stringify(v)
  : Array.isArray(v) ? '[' + v.map(stable).join(',') + ']'
  : '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
const same = (a, b) => stable(a) === stable(b);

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
const stampOf = async key => {
  const r = await pool.query('SELECT updated_at FROM app_data WHERE key = $1', [CO + ':' + key]);
  return r.rows.length ? new Date(r.rows[0].updated_at).toISOString() : null;
};
const storedRows = async key => { const v = await getKey(key); return v && Array.isArray(v.rows) ? v.rows : null; };
const idsOf = rows => (rows || []).map(r => r.id);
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
const TEMPLATES = [tpl('tp1', 'Turf field standard', 6), tpl('tp2', 'Track and field', 8)];
const isTpl1 = rows => Array.isArray(rows) && rows.length === 6 && rows.every(r => /^Turf field standard step/.test(r.description || ''));
const JOB = (id, name) => ({ id, 'project-name': name, status: 'In Progress', 'contract-amount': '100000', 'start-date': day(120), 'end-date': day(-30),
  bidItems: [{ id: 'b-' + id, cost_code: 'Turf', sub_code: 'Install', unit: 'SF', quantity: '1000', unit_cost: '5', change_orders: [] }] });

const PAGES = [
  { file: 'tracker.html', division: 'turf', prefix: 'fct_', cs: 'fct_conschedule_', tpl: 'fct_conschedule_templates',
    index: { ids: ['j1', 'j2'], archived: [], _ts: 1000 } },
  { file: 'kiewit-pinetree.html', division: 'kiewit', prefix: 'fct_kiewit_', cs: 'fct_kiewit_conschedule_', tpl: 'fct_kiewit_conschedule_templates',
    index: { ids: ['j1', 'j2'], _ts: 1000 } },
];
async function seed(cfg, rows) {
  await cleanUp();
  await putKey(cfg.prefix + 'project_j1', JOB('j1', 'Job One'));
  await putKey(cfg.prefix + 'project_j2', JOB('j2', 'Job Two'));
  await putKey(cfg.prefix + 'projects_index', cfg.index);
  await putKey(cfg.prefix + 'lists', { equipment: [], employees: [{ name: 'Dale' }], suppliers: [], cost_codes: [{ value: 'Turf', description: 'Turf' }] });
  await putKey(cfg.tpl, TEMPLATES);
  await putKey(cfg.cs + 'j1', sched('j1', rows));
}

// ── The page ──────────────────────────────────────────────────────────────────
function handle(handler, rq, query, headers) {
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  return new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers, body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  });
}
async function viaHandler(handler, route, query, headers) {
  const out = await handle(handler, route.request(), query, headers);
  route.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.body) }).catch(() => {});
  return out;
}

let browser = null, BASE = '';
/**
 * The page opened and booted, on its Construction Schedule tab. `ctl.failGet`:
 * keys whose reads are answered 503. `ctl.dropPut`: keys whose next save never
 * reaches the server (a dropped connection). `ctl.losePut`: keys whose next
 * save is stored, its answer lost on the way back. `ctl.holdPut(key)`: the
 * next save of `key` reaches the server only on `.release()`.
 * `ctl.dismissConfirm`: the next confirm is answered No. Every request to the
 * data handler is in `log`: a save with what it sent, whether it was forced,
 * the base it carried (baseUpdatedAt), and the answer.
 */
async function openPage(cfg) {
  const ctl = { failGet: new Set(), dropPut: new Set(), losePut: new Set(), hold: null, dismissConfirm: false };
  ctl.holdPut = key => {
    const h = { key, taken: false };
    h.gate = new Promise(r => { h.release = r; });
    ctl.hold = h;
    return h;
  };
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [], dialogs = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => {
    dialogs.push(d.type() + ': ' + d.message());
    const no = d.type() === 'confirm' && ctl.dismissConfirm;
    if (no) ctl.dismissConfirm = false;
    (no ? d.dismiss() : d.accept()).catch(() => {});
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
      if (m === 'PUT' && ctl.dropPut.has(key)) { ctl.dropPut.delete(key); e.status = 'network error'; return route.abort('failed').catch(() => {}); }
      const h = ctl.hold;
      if (m === 'PUT' && h && h.key === key && !h.taken) { h.taken = true; e.held = true; await h.gate; }
      if (m === 'PUT' && ctl.losePut.has(key)) {
        ctl.losePut.delete(key);
        const out = await handle(H.data, rq, { ...q, key }, headers);
        e.body = out.body; e.status = 'answer lost'; e.landed = out.status;
        return route.abort('failed').catch(() => {});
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
  return { ctx, page, errors, log, dialogs, ctl };
}

const puts = (log, key) => log.filter(l => l.m === 'PUT' && l.key === key);
const reads = (log, key) => log.filter(l => l.m === 'GET' && l.key === key);
// The save of `key` after the first `n`, once answered (null if none came).
async function nextPut(T, key, n, ms = 8000) {
  await until(() => puts(T.log, key).length > n && puts(T.log, key)[n].status !== undefined, ms);
  const e = puts(T.log, key)[n];
  return e && e.status !== undefined ? e : null;
}
const banner = page => page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || {}).textContent || '' : '';
});
const indicator = page => page.evaluate(() => { const e = document.getElementById('cs-save-ind'); return e ? e.textContent : ''; });
// The rows on screen, by id (each has its delete button).
const shownRows = page => page.$$eval('#construction-root button[onclick^="_csDeleteRow("]',
  bs => bs.map(b => (b.getAttribute('onclick').match(/'([^']+)'/) || [])[1]));
const templateMenu = page => page.$$eval('#construction-root select[onchange*="_csApplyTemplate"] option',
  os => os.map(o => o.value).filter(Boolean));
const pickTemplate = (page, id) => page.selectOption('#construction-root select[onchange*="_csApplyTemplate"]', id);
const typeInto = (page, rowId, text) => page.fill(`#construction-root input[oninput^="_csEdit('${rowId}','description'"]`, text);
async function pick(page, name) {
  await page.fill('#cs-job-input', name);
  await page.click('#construction-root button[onclick="_csPickJob()"]');
  await page.waitForFunction(() => {
    const r = document.getElementById('construction-root');
    return !!r && (!!document.getElementById('cs-save-ind') || /could not be loaded/.test(r.textContent));
  }, null, { timeout: 15000 });
}
async function openJobOne(cfg, n) {
  const T = await openPage(cfg);
  await pick(T.page, 'Job One');
  await until(async () => (await shownRows(T.page)).length === n && (await templateMenu(T.page)).length === 2, 8000);
  return T;
}
const asked = (T, from) => T.dialogs.slice(from).some(d => /^confirm: Replace the current task list/.test(d));
const brief = list => JSON.stringify(list.map(l => [l.status, l.force ? 'forced' : '', l.base ? 'base' : '', (l.value && l.value.rows || []).length,
  l.body && l.body.error || '']));

const MSG = {
  stale: 'The template was not applied: the schedule had changed since this page read it. It now shows the schedule as stored; apply the template again if it is still wanted.',
  conflict: 'The template was not applied, nor the changes made after it: the schedule was changed meanwhile. It now shows the schedule as stored; apply the template again if it is still wanted.',
  ours: 'Your latest changes to the schedule were not saved. It now shows the schedule as stored; make them again.',
  readFailed: 'The template was not applied: the schedule could not be read from the server to check it first. Try again.',
  flushFailed: 'The template was not applied: the last change to the schedule could not be saved first. Try again.',
  leftConflict: job => `The template applied to the schedule of ${job} was not saved: the schedule was changed meanwhile. ` +
    'Open it to see it as stored, and apply the template again if it is still wanted.',
};
async function says(T, msg) {
  await until(async () => (await banner(T.page)) !== '', 4000);
  const b = await banner(T.page);
  return { ok: b === '⚠ ' + msg && !/kept/i.test(b), b };
}
// One scenario: the page it opened is closed however it ends, and one that
// throws (a control a build has not got) is a failure, and the next one runs.
async function section(name, fn) {
  let T = null;
  try { await fn(t => { T = t; return t; }); }
  catch (err) { assert(`${name}: the checks ran to the end`, false, String((err && err.message) || err).split('\n')[0]); }
  finally { if (T) await T.ctx.close().catch(() => {}); }
}

async function runPage(cfg) {
  const F = cfg.file, CS = cfg.cs + 'j1';
  const SIX = rowsN(6, 's');

  // ── A tab out of date ───────────────────────────────────────────────────────
  console.log(`\n[${F}: a tab that read 6 tasks applies a template after 10 more were stored from elsewhere]`);
  await section(`${F}: a tab out of date`, async open => {
    await seed(cfg, SIX);
    const T = open(await openJobOne(cfg, 6));
    const SIXTEEN = SIX.concat(rowsN(10, 'other'));
    await putKey(CS, sched('j1', SIXTEEN));
    let n = puts(T.log, CS).length, d0 = T.dialogs.length;
    await pickTemplate(T.page, 'tp1');
    const msg = await says(T, MSG.stale);
    await sleep(1500);
    assert('(control) it asked first, as over any tasks', asked(T, d0), JSON.stringify(T.dialogs.slice(d0)));
    assert('nothing is applied: no save of the schedule is sent', puts(T.log, CS).length === n, brief(puts(T.log, CS).slice(n)));
    assert('  the 16 stored tasks are intact', same(await storedRows(CS), SIXTEEN), JSON.stringify(idsOf(await storedRows(CS))));
    assert('  the page says the schedule had changed, so the template was not applied', msg.ok, msg.b);
    assert('  and shows the stored copy: the 16 on screen', same(await shownRows(T.page), idsOf(SIXTEEN)), JSON.stringify(await shownRows(T.page)));
    // Applied again, over what it now holds: saved, and the banner goes.
    assert('  the banner stays up until the schedule is saved', (await banner(T.page)) === '⚠ ' + MSG.stale, await banner(T.page));
    n = puts(T.log, CS).length; d0 = T.dialogs.length;
    const stamp = await stampOf(CS);
    await pickTemplate(T.page, 'tp1');
    const e = await nextPut(T, CS, n);
    assert('applied again, it asks, and is saved (200) with the base of the stored copy, not forced',
      asked(T, d0) && e && e.status === 200 && !e.force && e.base === stamp, JSON.stringify([e && e.status, e && e.force, e && e.base, stamp]));
    assert('  stored: the template\'s 6 tasks', isTpl1(await storedRows(CS)), JSON.stringify((await storedRows(CS) || []).map(r => r.description)));
    assert('  and the banner that said it was not applied is gone', await until(async () => (await banner(T.page)) === '', 3000), await banner(T.page));
    assert('no page errors', T.errors.length === 0, T.errors.join(' | '));
  });

  // ── Over current content ────────────────────────────────────────────────────
  console.log(`\n[${F}: a template applied over the tasks as stored]`);
  await section(`${F}: over the tasks as stored`, async open => {
    await seed(cfg, SIX);
    const T = open(await openJobOne(cfg, 6));
    let n = puts(T.log, CS).length;
    const d0 = T.dialogs.length;
    const stamp = await stampOf(CS);
    await pickTemplate(T.page, 'tp1');
    let e = await nextPut(T, CS, n);
    assert('it asks first, then reads the schedule before it changes anything', asked(T, d0) && reads(T.log, CS).length >= 2,
      JSON.stringify([T.dialogs.slice(d0), reads(T.log, CS).length]));
    assert('the save is answered 200, not forced (?force=1), with the stored copy\'s updated_at as baseUpdatedAt',
      e && e.status === 200 && !e.force && e.base === stamp, JSON.stringify([e && e.status, e && e.force, e && e.base, stamp]));
    const st = await storedRows(CS);
    assert('  stored: the template\'s 6 tasks, none of the 6 it replaced', isTpl1(st) && !st.some(r => idsOf(SIX).includes(r.id)),
      JSON.stringify((st || []).map(r => r.description)));
    await until(async () => /Saved/.test(await indicator(T.page)), 3000);
    assert('  the tab says Saved, and no banner', /Saved/.test(await indicator(T.page)) && (await banner(T.page)) === '',
      JSON.stringify([await indicator(T.page), await banner(T.page)]));
    n = puts(T.log, CS).length;
    await typeInto(T.page, st[0].id, 'Mobilize crew');
    e = await nextPut(T, CS, n);
    assert('the edit after it is an ordinary save: no base, not forced (200)', e && e.status === 200 && !e.force && !e.base
      && ((await storedRows(CS)) || [])[0].description === 'Mobilize crew', brief(e ? [e] : []));
    assert('no page errors', T.errors.length === 0, T.errors.join(' | '));
  });

  // ── Its save fails, then a colleague stores rows ────────────────────────────
  console.log(`\n[${F}: the template's save fails on the network, then a colleague stores rows, then an edit]`);
  await section(`${F}: its save fails, then a colleague stores rows`, async open => {
    await seed(cfg, SIX);
    const T = open(await openJobOne(cfg, 6));
    T.ctl.dropPut.add(CS);
    let n = puts(T.log, CS).length;
    await pickTemplate(T.page, 'tp1');
    let e = await nextPut(T, CS, n);
    assert('(control) the template\'s save never reached the server', e && e.status === 'network error' && !e.force && !!e.base,
      brief(e ? [e] : []));
    const base = e && e.base;
    await until(async () => /Save failed/.test(await indicator(T.page)), 3000);
    const OTHERS = SIX.concat(rowsN(10, 'o'));
    await putKey(CS, sched('j1', OTHERS));
    const rowsNow = await shownRows(T.page);
    n = puts(T.log, CS).length;
    await typeInto(T.page, rowsNow[0], 'Mobilize crew and gear');
    e = await nextPut(T, CS, n);
    assert('the next edit\'s save carries the same base, not forced, and is refused: 409 Conflict',
      e && e.base === base && !e.force && e.status === 409 && e.body && e.body.error === 'Conflict', brief(e ? [e] : []));
    const msg = await says(T, MSG.conflict);
    const back = await until(async () => same(await shownRows(T.page), idsOf(OTHERS)), 6000);
    await sleep(2500);
    assert('  sent once: not again on its own', puts(T.log, CS).length === n + 1, brief(puts(T.log, CS).slice(n)));
    assert('  nothing is wiped: the 16 stored tasks are intact', same(await storedRows(CS), OTHERS), JSON.stringify(idsOf(await storedRows(CS))));
    assert('  the page says the template was not applied, as the schedule was changed meanwhile', msg.ok, msg.b);
    assert('  it read the schedule again: the 16 on screen', back, JSON.stringify(await shownRows(T.page)));
    n = puts(T.log, CS).length;
    await T.page.click('#construction-root button[onclick="_csAddTask()"]');
    e = await nextPut(T, CS, n);
    const st = await storedRows(CS);
    assert('the tab is not stuck: its next add is an ordinary save (200), the 16 kept',
      e && e.status === 200 && !e.base && !e.force && st && st.length === 17 && idsOf(OTHERS).every(id => idsOf(st).includes(id)), brief(e ? [e] : []));
    assert('  and the banner that said the template was not applied is gone', await until(async () => (await banner(T.page)) === '', 3000), await banner(T.page));
    assert('no page errors', T.errors.length === 0, T.errors.join(' | '));
  });

  // ── Its save fails, nobody else edits ───────────────────────────────────────
  console.log(`\n[${F}: the template's save fails on the network; nobody else edits; then an edit]`);
  await section(`${F}: its save fails, nobody else edits`, async open => {
    await seed(cfg, SIX);
    const T = open(await openJobOne(cfg, 6));
    T.ctl.dropPut.add(CS);
    let n = puts(T.log, CS).length;
    await pickTemplate(T.page, 'tp1');
    let e = await nextPut(T, CS, n);
    assert('(control) the template\'s save never reached the server', e && e.status === 'network error', brief(e ? [e] : []));
    const base = e && e.base;
    assert('  the 6 stored tasks are as they were', same(await storedRows(CS), SIX), JSON.stringify(idsOf(await storedRows(CS))));
    const rowsNow = await shownRows(T.page);
    n = puts(T.log, CS).length;
    await typeInto(T.page, rowsNow[0], 'Mobilize crew and gear');
    e = await nextPut(T, CS, n);
    const st = await storedRows(CS);
    assert('the next edit lands the replace: 200, with the same base, not forced',
      e && e.status === 200 && !!base && e.base === base && !e.force, brief(e ? [e] : []));
    assert('  stored: the template\'s 6 tasks with that edit, none of the 6 replaced',
      st && st.length === 6 && st[0].description === 'Mobilize crew and gear' && st.slice(1).every(r => /^Turf field standard step/.test(r.description))
        && !st.some(r => idsOf(SIX).includes(r.id)), JSON.stringify((st || []).map(r => r.description)));
    assert('  and no banner', (await banner(T.page)) === '', await banner(T.page));
    n = puts(T.log, CS).length;
    await typeInto(T.page, rowsNow[1], 'Silt fence');
    e = await nextPut(T, CS, n);
    assert('the edit after that is an ordinary save: no base (200)', e && e.status === 200 && !e.base && !e.force, brief(e ? [e] : []));
    assert('no page errors', T.errors.length === 0, T.errors.join(' | '));
  });

  // ── Its save fails, a colleague stores rows, the job is left ────────────────
  console.log(`\n[${F}: the template's save fails on the network, a colleague stores rows, then the job is left]`);
  await section(`${F}: its save fails, then the job is left`, async open => {
    await seed(cfg, SIX);
    const T = open(await openJobOne(cfg, 6));
    T.ctl.dropPut.add(CS);
    let n = puts(T.log, CS).length;
    await pickTemplate(T.page, 'tp1');
    let e = await nextPut(T, CS, n);
    assert('(control) the template\'s save never reached the server', e && e.status === 'network error' && !e.force && !!e.base,
      brief(e ? [e] : []));
    const base = e && e.base;
    const OTHERS = SIX.concat(rowsN(10, 'o'));
    await putKey(CS, sched('j1', OTHERS));
    n = puts(T.log, CS).length;
    await T.page.click('#construction-root button[onclick="_csChangeJob()"]');
    e = await nextPut(T, CS, n);
    assert('leaving the job sends the replace again, with the same base, not forced, and it is refused: 409 Conflict',
      e && e.base === base && !e.force && e.status === 409 && e.body && e.body.error === 'Conflict', brief(e ? [e] : []));
    const msg = await says(T, MSG.leftConflict('Job One'));
    await sleep(1500);
    assert('  sent once: not again on its own', puts(T.log, CS).length === n + 1, brief(puts(T.log, CS).slice(n)));
    assert('  nothing is wiped: the 16 stored tasks are intact', same(await storedRows(CS), OTHERS), JSON.stringify(idsOf(await storedRows(CS))));
    assert('  the page names the job whose template was not saved, and says why', msg.ok, msg.b);
    await pick(T.page, 'Job One');
    const back = await until(async () => same(await shownRows(T.page), idsOf(OTHERS)), 6000);
    assert('opened again, the job shows the 16 stored', back, JSON.stringify(await shownRows(T.page)));
    assert('no page errors', T.errors.length === 0, T.errors.join(' | '));
  });

  // ── Its save landed, the answer lost ────────────────────────────────────────
  console.log(`\n[${F}: the template's save lands but its answer is lost; then an edit]`);
  await section(`${F}: its save lands, the answer lost`, async open => {
    await seed(cfg, SIX);
    const T = open(await openJobOne(cfg, 6));
    T.ctl.losePut.add(CS);
    let n = puts(T.log, CS).length;
    await pickTemplate(T.page, 'tp1');
    let e = await nextPut(T, CS, n);
    assert('(control) the template\'s save was stored (200), and the page never heard', e && e.status === 'answer lost' && e.landed === 200
      && isTpl1(await storedRows(CS)), brief(e ? [e] : []));
    const tplStored = await storedRows(CS);
    const rowsNow = await shownRows(T.page);
    n = puts(T.log, CS).length;
    await typeInto(T.page, rowsNow[0], 'Mobilize crew and gear');
    e = await nextPut(T, CS, n);
    assert('the next edit meets its own replace: 409 Conflict, nothing more stored',
      e && e.status === 409 && e.body && e.body.error === 'Conflict' && same(await storedRows(CS), tplStored), brief(e ? [e] : []));
    const msg = await says(T, MSG.ours);
    const back = await until(async () => same(await shownRows(T.page), idsOf(tplStored)), 6000);
    assert('  the page says that change was not saved (not that the template was not applied)', msg.ok, msg.b);
    assert('  and shows the stored copy, the template on it', back, JSON.stringify(await shownRows(T.page)));
    assert('no page errors', T.errors.length === 0, T.errors.join(' | '));
  });

  // ── An edit made while the replace's save is out ────────────────────────────
  console.log(`\n[${F}: an edit made while the template's save is still out]`);
  await section(`${F}: an edit while its save is out`, async open => {
    await seed(cfg, SIX);
    const T = open(await openJobOne(cfg, 6));
    const hold = T.ctl.holdPut(CS);
    let n = puts(T.log, CS).length;
    await pickTemplate(T.page, 'tp1');
    await until(() => hold.taken, 6000);
    const rowsNow = await shownRows(T.page);
    await typeInto(T.page, rowsNow[0], 'Mobilize crew and gear');
    await sleep(1800);   // past the edit's own save timer
    assert('(control) the template\'s save is out, with a base', hold.taken && puts(T.log, CS).length === n + 1 && !!puts(T.log, CS)[n].base,
      brief(puts(T.log, CS).slice(n)));
    assert('the edit\'s save waits for its answer: nothing else of the schedule is sent meanwhile', puts(T.log, CS).length === n + 1,
      brief(puts(T.log, CS).slice(n)));
    hold.release();
    await nextPut(T, CS, n + 1);
    await sleep(800);
    const sent = puts(T.log, CS).slice(n);
    const st = await storedRows(CS);
    assert('then it goes, as an ordinary save: the template\'s 200 with its base, the edit\'s 200 with none',
      sent.length === 2 && sent[0].status === 200 && !!sent[0].base && sent[1].status === 200 && !sent[1].base && !sent.some(l => l.force),
      brief(sent));
    assert('  stored: the template\'s tasks with the edit', st && st.length === 6 && st[0].description === 'Mobilize crew and gear'
      && st.slice(1).every(r => /^Turf field standard step/.test(r.description)), JSON.stringify((st || []).map(r => r.description)));
    assert('  no banner', (await banner(T.page)) === '', await banner(T.page));
    assert('no page errors', T.errors.length === 0, T.errors.join(' | '));
  });

  // ── The read before it fails; the waiting change cannot be saved first ─────
  console.log(`\n[${F}: the read before the template fails; then the tab's own change cannot be saved first]`);
  await section(`${F}: the read fails; the waiting change cannot be saved first`, async open => {
    await seed(cfg, SIX);
    const T = open(await openJobOne(cfg, 6));
    T.ctl.failGet.add(CS);
    let n = puts(T.log, CS).length;
    const g0 = reads(T.log, CS).length;
    await pickTemplate(T.page, 'tp1');
    let msg = await says(T, MSG.readFailed);
    await sleep(1500);
    assert('(control) the schedule was read again before the template, answered 503', reads(T.log, CS).slice(g0).some(l => l.status === 503),
      JSON.stringify(reads(T.log, CS).slice(g0).map(l => l.status)));
    assert('nothing is applied: no save sent, the 6 stored and on screen as they were', puts(T.log, CS).length === n
      && same(await storedRows(CS), SIX) && same(await shownRows(T.page), idsOf(SIX)), brief(puts(T.log, CS).slice(n)));
    assert('  the page says why', msg.ok, msg.b);
    T.ctl.failGet.delete(CS);
    await T.page.evaluate(() => { document.getElementById('save-error-banner').style.display = 'none'; });
    // A change typed, its save still waiting, then the template: that save goes
    // first, and is lost on the way. Typed and picked in one go, so the
    // change's own save timer cannot send it before the template is picked.
    T.ctl.dropPut.add(CS);
    n = puts(T.log, CS).length;
    await T.page.evaluate(() => {
      const box = document.querySelector(`#construction-root input[oninput^="_csEdit('s2','description'"]`);
      box.value = 'Erosion controls, west side';
      box.dispatchEvent(new Event('input', { bubbles: true }));
      const menu = document.querySelector('#construction-root select[onchange*="_csApplyTemplate"]');
      menu.value = 'tp1';
      menu.dispatchEvent(new Event('change', { bubbles: true }));
    });
    msg = await says(T, MSG.flushFailed);
    await sleep(1500);
    const sent = puts(T.log, CS).slice(n);
    assert('(control) the waiting change was sent first, and never reached the server',
      sent.length >= 1 && sent[0].status === 'network error' && !sent[0].base && (sent[0].value.rows || []).length === 6, brief(sent));
    assert('nothing more is sent: the template is not applied', sent.length === 1, brief(sent));
    assert('  the 6 stored are as they were', same(await storedRows(CS), SIX), JSON.stringify(idsOf(await storedRows(CS))));
    const tabRows = await T.page.evaluate(() => _csData.rows.map(r => r.description));
    assert('  the tab still holds its 6, with the change typed', tabRows.length === 6 && tabRows[1] === 'Erosion controls, west side',
      JSON.stringify(tabRows));
    assert('  the page says why', msg.ok, msg.b);
    assert('no page errors', T.errors.length === 0, T.errors.join(' | '));
  });

  // ── Tasks holding only a code, sub code or deliverable ──────────────────────
  console.log(`\n[${F}: tasks holding only a cost code, sub code or deliverable]`);
  const CODED = [Object.assign(task('c1', '', ''), { code: 'Turf' }), Object.assign(task('c2', '', ''), { subcode: 'Install' }),
    Object.assign(task('c3', '', ''), { deliverable: 'Shop drawings' })];
  await section(`${F}: tasks holding only a code, sub code or deliverable`, async open => {
    await seed(cfg, CODED);
    const T = open(await openJobOne(cfg, 3));
    T.ctl.dismissConfirm = true;
    let n = puts(T.log, CS).length, d0 = T.dialogs.length;
    await pickTemplate(T.page, 'tp1');
    await sleep(1500);
    assert('Apply template asks before replacing them', asked(T, d0), JSON.stringify(T.dialogs.slice(d0)));
    assert('  answered No: nothing changes, nothing is sent', puts(T.log, CS).length === n && same(await shownRows(T.page), ['c1', 'c2', 'c3'])
      && same(await storedRows(CS), CODED), brief(puts(T.log, CS).slice(n)));
    d0 = T.dialogs.length;
    await pickTemplate(T.page, 'tp1');
    const e = await nextPut(T, CS, n);
    assert('  answered Yes: asked, then saved with a base (200), the template\'s 6 stored',
      asked(T, d0) && e && e.status === 200 && !!e.base && !e.force && isTpl1(await storedRows(CS)), brief(e ? [e] : []));
    assert('no page errors', T.errors.length === 0, T.errors.join(' | '));
  });

  // ── Tasks stored without a Code or Subcode field ────────────────────────────
  console.log(`\n[${F}: tasks stored without a Code or Subcode field, as older saves have them]`);
  const OLD = SIX.map(r => { const o = Object.assign({}, r); delete o.code; delete o.subcode; return o; });
  await section(`${F}: tasks stored without a Code or Subcode field`, async open => {
    await seed(cfg, OLD);
    const T = open(await openJobOne(cfg, 6));
    await sleep(500);
    const filled = await T.page.evaluate(() => (_csData.rows || []).every(r => r.code === '' && r.subcode === ''));
    const st0 = await storedRows(CS);
    assert('(control) the tab\'s rows carry a blank Code and Subcode; the stored ones have neither field',
      filled && st0.every(r => !('code' in r) && !('subcode' in r)), JSON.stringify([filled, st0.map(r => 'code' in r)]));
    const n = puts(T.log, CS).length, d0 = T.dialogs.length;
    const stamp = await stampOf(CS);
    await pickTemplate(T.page, 'tp1');
    const e = await nextPut(T, CS, n);
    assert('Apply template asks, then saves (200) with the base of the stored copy, not forced',
      asked(T, d0) && e && e.status === 200 && !e.force && e.base === stamp, JSON.stringify([e && e.status, e && e.force, e && e.base, stamp]));
    assert('  stored: the template\'s 6 tasks', isTpl1(await storedRows(CS)), JSON.stringify((await storedRows(CS) || []).map(r => r.description)));
    assert('  and no message that the schedule had changed', (await banner(T.page)) === '', await banner(T.page));
    assert('no page errors', T.errors.length === 0, T.errors.join(' | '));
  });
}

(async () => {
  const t0 = Date.now();
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    for (const cfg of PAGES) {
      try { await runPage(cfg); }
      catch (err) { failed++; console.error(`  ✗ ${cfg.file}: the run stopped: ` + (err && err.stack || err)); }
    }
  } finally {
    await cleanUp().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed  (${Math.round((Date.now() - t0) / 1000)} s)`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
