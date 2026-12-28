#!/usr/bin/env node
'use strict';
/**
 * Who changes a job's Field Type and Scope of Work (Turf and Paving job
 * cards, Project Details), in a real browser over the real handlers and a
 * real Postgres, signed in with real tokens. The owner's answer of
 * 2026-12-25 (Q38): level 2, level 3 and admin, on the page and through the
 * server; level 1 reads both and changes neither.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-field-type-level1-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * This checkout's pages:
 *   - Turf level 1 and Paving level 1: both boxes read-only, showing the
 *     job's own values; a change forced on either (the box enabled by hand)
 *     sends no save, and the stored job keeps both; a change to the card's
 *     notes still saves, both boxes as stored;
 *   - Turf level 2 and level 3, Paving level 2: both boxes open, a pick
 *     stored;
 *   - Turf level 2 and Paving level 2 moved down to level 1 while the page
 *     stays open (its boxes still open): its pick is not stored, the rest
 *     of the save is, and the page shows the server's line for the box as a
 *     notice, no error; with no read of the job (no poll here) the page
 *     holds the stored value again at once, in its copy, in the base it
 *     saves on and in the box (a box still in use is drawn again once left);
 *     moved back up to level 2, its next save of the card stores the note
 *     and leaves the box as stored.
 *
 * A tab left open on the pages as they were before this change (build 8,
 * the boxes open at every level), over the server as it is now:
 *   - Turf level 1 and Paving level 1: a Field Type and a Scope of Work
 *     picked and a note typed: every save answered 200, the note stored,
 *     both boxes as stored, the server's line shown as a notice (not an
 *     error), no reload asked for; at the next read of the job the tab's
 *     boxes show the stored values again;
 *   - Turf level 2: its pick stored, as before.
 *
 * Fails on the code before (6f771136): this checkout's boxes were open at
 * level 1 and a pick was stored, and the server stored an old tab's level 1
 * pick. Fails on this change's first build: a tab moved down kept showing its
 * pick until it read the job again, and once moved back up its next save
 * stored the pick it had been told was kept; the line said "they" for one
 * box and "Your other changes were saved." whatever else the save held.
 *
 * The old pages are read from git (the parent of the commit that drew the
 * boxes read-only, or this checkout's own commit where that is not
 * committed yet): a shallow clone missing it prints SKIP and exits non-zero.
 * Only this test's company (FTLEVEL1) is written, and it is taken off.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path   = require('path');
const http   = require('http');
const fs     = require('fs');
const Module = require('module');
const { execFileSync } = require('child_process');
const { Pool } = require('pg');

const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';
const URL_   = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'field-type-level1-secret';
process.env.DATABASE_URL = URL_;
delete process.env.ANTHROPIC_API_KEY;
const CO = 'FTLEVEL1';

// ── The old build ────────────────────────────────────────────────────────
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
function commitOf(ref) { try { return git('rev-parse', '--verify', '--quiet', ref + '^{commit}').trim(); } catch { return ''; } }
function firstWith(text) {
  try { return git('log', '--format=%H', '-S' + text, '--', 'tracker.html').trim().split('\n').filter(Boolean).pop() || ''; }
  catch { return ''; }
}
const MARK = "A job's Field Type and Scope of Work: level 2 and up";
const OLD = (() => { const c = firstWith(MARK); return c ? commitOf(c + '^') : commitOf('HEAD'); })();
if (!OLD) { console.log('SKIP: the pages before this change are not in this clone\'s history (git fetch --deepen=300, then run again)'); process.exit(1); }
const fileCache = new Map();
function fileAt(sha, rel) {
  const k = sha + ':' + rel;
  if (!fileCache.has(k)) {
    let body = null;
    try { body = execFileSync('git', ['show', k], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { body = null; }
    fileCache.set(k, body);
  }
  return fileCache.get(k);
}

// ── The server: the real handlers on Postgres ────────────────────────────
const pool = new Pool({ connectionString: URL_, max: 6 });
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const orig = Module._load;
function NoModel() { this.messages = { create: async () => { throw new Error('the model is never called here'); } }; }
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  if (request === '@anthropic-ai/sdk') return Object.assign(NoModel, { default: NoModel, Anthropic: NoModel });
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return orig.apply(this, arguments);
};
const jwt = require('jsonwebtoken');
const H = {
  data:     require(path.join(ROOT, 'api/data/[key].js')),
  bid:      require(path.join(ROOT, 'api/bid-items.js')),
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
  trucking: require(path.join(ROOT, 'api/trucking.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

const PEOPLE = {
  t_l1: { turf: 'level1' }, t_l2: { turf: 'level2' }, t_l3: { turf: 'level3' }, t_l2down: { turf: 'level2' },
  p_l1: { paving: 'level1' }, p_l2: { paving: 'level2' }, p_l2down: { paving: 'level2' },
};
const U = {};
async function teardown() {
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM trucking_entries WHERE company_code = $1', [CO]);
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Field Type Level Test', $2)`, [CO, ['turf', 'paving']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const username = 'ftl1_' + name;
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'level1', $3::jsonb) RETURNING id`,
      [username, CO, JSON.stringify(roles)]);
    const division = Object.keys(roles)[0];
    U[name] = {
      id: row.id,
      token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }),
      // What sign-in hands the page (login.js), for its own idea of the level.
      user: { id: row.id, username, name: username, companyCode: CO, role: roles[division], divisionRoles: roles,
              allowedDivisions: Object.keys(roles), isPlatformAdmin: false },
    };
  }
}
const putKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };

// Invented data only.
const JOB = 'ftl1job';
const DIV = {
  turf:   { file: 'tracker.html', prefix: 'fct_', label: 'Turf' },
  paving: { file: 'paving.html',  prefix: 'fct_paving_', label: 'Paving' },
};
const jobKey = d => DIV[d].prefix + 'project_' + JOB;
const STORED = { 'field-type': 'Soccer', 'scope-of-work': 'Full Conversion' };
const OTHER  = { 'field-type': 'Football', 'scope-of-work': 'Tear Out & Replace' };
async function seed(d) {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  const P = DIV[d].prefix;
  await putKey(jobKey(d), Object.assign({ id: JOB, 'project-name': 'Moonbeam Meadow Fields', 'job-number': '26-901', status: 'In Progress',
    client: 'Moonbeam Schools', 'contract-amount': '100000', notes: '', bidItems: [] }, STORED));
  await putKey(P + 'projects_index', { ids: [JOB], _ts: 1000 });
  await putKey(P + 'lists', { equipment: [], employees: [], suppliers: [], field_types: ['Soccer', 'Football'],
    scope_of_work: ['Full Conversion', 'Tear Out & Replace'], _crm_lists_seeded: true });
}

// ── The pages ────────────────────────────────────────────────────────────
let BASE = '';
const server = http.createServer((rq, res) => {
  const m = /^\/(cur|old)\/(.*)$/.exec(decodeURIComponent(rq.url.split('?')[0]));
  let body = null;
  if (m && m[1] === 'old') body = fileAt(OLD, m[2]);
  if (m && m[1] === 'cur') {
    const f = path.join(ROOT, m[2]);
    if (f.startsWith(ROOT + path.sep) && fs.existsSync(f) && !fs.statSync(f).isDirectory()) body = fs.readFileSync(f);
  }
  if (!body) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': /\.js$/.test(m[2]) ? 'text/javascript' : /\.css$/.test(m[2]) ? 'text/css' : 'text/html' });
  res.end(body);
});

// Each write is handed to its handler in the order the page sent it.
let chain = Promise.resolve();
function viaHandler(handler, route, query, entry) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  const run = () => new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers: rq.headers(), body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  });
  const p = rq.method() === 'GET' ? run() : (chain = chain.then(run, run));
  return p.then(({ status, body: out }) => {
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(out) }).catch(() => {});
    if (entry) entry.answer = out;
    return status;
  });
}

let browser = null;
const sel = `select[data-field-type-job="${JOB}"]`;
const swSel = `select[data-scope-of-work-job="${JOB}"]`;
const BOX = { 'field-type': sel, 'scope-of-work': swSel };
async function openTab(build, who, d) {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d2 => d2.dismiss().catch(() => {}));
  await page.addInitScript(({ t, user, division }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'personal'].forEach(x => sessionStorage.setItem('fct_mathis_nudge_' + x, '1'));
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: U[who].token, user: U[who].user, division: d });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const qy = Object.fromEntries(url.searchParams);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const note = key => { const e = { m, key }; log.push(e); return e; };
    if (p.startsWith('/api/data/')) { const key = decodeURIComponent(p.slice('/api/data/'.length)); const e = note(key); e.status = await viaHandler(H.data, route, { ...qy, key }, e); return; }
    if (p === '/api/bid-items') { const e = note('bid-items'); e.status = await viaHandler(H.bid, route, qy, e); return; }
    if (p === '/api/daily-rows') { const e = note('daily-rows'); e.status = await viaHandler(H.rows, route, qy, e); return; }
    if (p === '/api/trucking') { const e = note('trucking'); e.status = await viaHandler(H.trucking, route, qy, e); return; }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    return json({});
  });
  await page.goto(`${BASE}/${build}/${DIV[d].file}`);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded && typeof _listsLoaded !== 'undefined' && _listsLoaded,
    null, { timeout: 30000 });
  await quiet(log);
  await page.evaluate(() => document.querySelector('.tab-btn[data-tab="info"]').click());
  await page.waitForFunction(job => !!document.getElementById('pcard-' + job), JOB, { timeout: 15000 });
  await page.evaluate(id => { goToProject(id); const c = document.getElementById('pcard-' + id); if (c && !c.classList.contains('expanded')) toggleCard(id); }, JOB);
  await page.waitForSelector(sel, { timeout: 15000 });
  await quiet(log);
  return { ctx, page, errors, log };
}
// No request for 1.5 s, and none still being answered.
async function quiet(log, ms = 1500) {
  let last = -1;
  await until(async () => {
    const n = log.length, open = log.some(e => e.status === undefined);
    const done = n === last && !open; last = n; if (!done) await sleep(ms); return done;
  }, 60000);
  await chain;
}
// The page's own saves let go of (focus off, the queue empty).
async function settle(tab) {
  await tab.page.evaluate(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
  await until(() => tab.page.evaluate(() => typeof _projSavesPending !== 'function' || !_projSavesPending()), 20000);
  await quiet(tab.log);
}
const saveError = page => page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? document.getElementById('save-error-msg').textContent : '';
});
const notices = page => page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')]
  .map(el => ({ text: (el.querySelector('.job-notice-msg') || el).textContent.trim(), bg: getComputedStyle(el).backgroundColor })));
const jobPuts = (tab, d) => tab.log.filter(e => e.m === 'PUT' && e.key === jobKey(d));
const boxState = (page, s) => page.evaluate(s => { const el = document.querySelector(s); return el ? { disabled: el.disabled, value: el.value } : null; }, s);
const copyOf = (page, k) => page.evaluate(([id, k]) => { const p = getProj(id); return p ? p[k] : undefined; }, [JOB, k]);
// The copy the page's next save is weighed against (its base).
const baseOf = (page, k) => page.evaluate(([id, k]) => { const b = _jobBase[id]; return b && b.copy ? b.copy[k] : undefined; }, [JOB, k]);
// The page's reads of the jobs (none here but its own load: no poll runs).
const jobReads = (tab, d) => tab.log.filter(e => e.m === 'GET' && (e.key === jobKey(d) || e.key === '_batch' || e.key === DIV[d].prefix + 'projects_index')).length;
const asStored = v => v && v['field-type'] === STORED['field-type'] && v['scope-of-work'] === STORED['scope-of-work'];
// The server's lines for a level 1 save that sent either box changed, word
// for word: the Field Type alone, and both.
const LINE_FT = "Your level in this division cannot change a job's Field Type, so it was kept as it was. Anything else you changed was saved.";
const LINE_BOTH = "Your level in this division cannot change a job's Field Type or Scope of Work, so they were kept as they were. Anything else you changed was saved.";
const LINE = /cannot change a job's (Field Type|Scope of Work|Field Type or Scope of Work), so (it was|they were) kept as (it was|they were)\. Anything else you changed was saved\.$/;
const SLATE = 'rgb(51, 65, 85)';

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined, args: ['--no-sandbox'] });
  try {
    await setup();

    // ── This checkout's pages ──
    for (const [who, d] of [['t_l1', 'turf'], ['p_l1', 'paving']]) {
      console.log(`\n[this checkout, ${DIV[d].label} level 1: both boxes read-only; a change forced on either is not saved; the card's notes still are]`);
      await seed(d);
      const tab = await openTab('cur', who, d);
      for (const k of ['field-type', 'scope-of-work']) {
        const st = await boxState(tab.page, BOX[k]);
        assert(`${k}: read-only, showing the stored ${STORED[k]} (before: open)`, st && st.disabled === true && st.value === STORED[k], JSON.stringify(st));
        const before = jobPuts(tab, d).length;
        await tab.page.evaluate(([s, v]) => { const el = document.querySelector(s); el.disabled = false; el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); }, [BOX[k], OTHER[k]]);
        await settle(tab);
        await sleep(400);
        const rec = await getKey(jobKey(d));
        assert(`${k}: a change forced on it sends no save, the stored job keeps ${STORED[k]} (before: ${OTHER[k]} stored)`,
          jobPuts(tab, d).length === before && asStored(rec) && await copyOf(tab.page, k) === STORED[k], JSON.stringify({ sent: jobPuts(tab, d).length - before, rec }));
      }
      await tab.page.evaluate(id => updateProjectField(id, 'notes', 'level 1 note'), JOB);
      await settle(tab);
      await until(async () => ((await getKey(jobKey(d))) || {}).notes === 'level 1 note');
      const rec = await getKey(jobKey(d));
      assert('the card\'s notes saved (as before), both boxes as stored', rec.notes === 'level 1 note' && asStored(rec)
        && jobPuts(tab, d).every(e => e.status === 200), JSON.stringify({ rec, puts: jobPuts(tab, d).map(e => e.status) }));
      assert('no error shown, no script error', await saveError(tab.page) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      await tab.ctx.close();
    }

    for (const [who, d] of [['t_l2', 'turf'], ['t_l3', 'turf'], ['p_l2', 'paving']]) {
      console.log(`\n[this checkout, ${DIV[d].label} ${who.slice(-2).replace('l', 'level ')}: both boxes open, a pick stored]`);
      await seed(d);
      const tab = await openTab('cur', who, d);
      for (const k of ['field-type', 'scope-of-work']) {
        const st = await boxState(tab.page, BOX[k]);
        assert(`(guard) ${k}: open, showing the stored ${STORED[k]}`, st && st.disabled === false && st.value === STORED[k], JSON.stringify(st));
        await tab.page.selectOption(BOX[k], OTHER[k]);
        await settle(tab);
        await until(async () => ((await getKey(jobKey(d))) || {})[k] === OTHER[k]);
        assert(`(guard) ${k}: ${OTHER[k]} picked is stored`, ((await getKey(jobKey(d))) || {})[k] === OTHER[k], JSON.stringify(await getKey(jobKey(d))));
      }
      assert('(guard) no notice, no error', (await notices(tab.page)).length === 0 && await saveError(tab.page) === '' && tab.errors.length === 0,
        JSON.stringify(await notices(tab.page)) + tab.errors.join(' | '));
      await tab.ctx.close();
    }

    for (const [who, d] of [['t_l2down', 'turf'], ['p_l2down', 'paving']]) {
      console.log(`\n[this checkout, ${DIV[d].label} level 2 moved down to level 1 while the page stays open: its pick is not stored, the rest is; told by a notice; the stored value back on the page at once; moved back up, a later save leaves it as stored]`);
      await seed(d);
      await q('UPDATE users SET division_roles = $1::jsonb WHERE id = $2', [JSON.stringify({ [d]: 'level2' }), U[who].id]);
      const tab = await openTab('cur', who, d);
      await q('UPDATE users SET division_roles = $1::jsonb WHERE id = $2', [JSON.stringify({ [d]: 'level1' }), U[who].id]);
      assert('(control) the page loaded at level 2 keeps its boxes open', (await boxState(tab.page, sel)).disabled === false);
      const reads = jobReads(tab, d);
      // The pick made with the box in use, and a note: one save.
      await tab.page.focus(sel);
      await tab.page.selectOption(sel, OTHER['field-type']);
      await tab.page.evaluate(id => updateProjectField(id, 'notes', 'moved down note'), JOB);
      await until(() => jobPuts(tab, d).some(e => e.answer && Array.isArray(e.answer.kept)), 20000);
      await sleep(300);
      const inUse = await tab.page.evaluate(s => document.activeElement === document.querySelector(s), sel);
      const drawnInUse = (await boxState(tab.page, sel)).value;
      const copyInUse = await copyOf(tab.page, 'field-type');
      await settle(tab);
      await until(async () => ((await getKey(jobKey(d))) || {}).notes === 'moved down note');
      const rec = await getKey(jobKey(d));
      const puts = jobPuts(tab, d);
      assert('every save answered 200; the note stored, the Field Type as stored (before: Football stored)', puts.length > 0 && puts.every(e => e.status === 200)
        && rec.notes === 'moved down note' && asStored(rec), JSON.stringify({ rec, puts: puts.map(e => [e.status, e.answer]) }));
      const ns = await notices(tab.page);
      assert('the page shows the server\'s line for the Field Type as a notice (slate, not an error), with no reload asked for, and no error banner',
        ns.some(n => n.text.endsWith(LINE_FT) && n.bg === SLATE && !/reload/i.test(n.text)) && await saveError(tab.page) === '' && tab.errors.length === 0,
        JSON.stringify(ns) + ' ' + (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      const shown = { copy: await copyOf(tab.page, 'field-type'), base: await baseOf(tab.page, 'field-type'), box: (await boxState(tab.page, sel)).value,
        sw: [await copyOf(tab.page, 'scope-of-work'), await baseOf(tab.page, 'scope-of-work')], reads: jobReads(tab, d) - reads };
      assert(`with no read of the job, the page holds and shows the stored ${STORED['field-type']} again: its copy, the base it saves on, the box (before: ${OTHER['field-type']} until the job was read again)`,
        shown.reads === 0 && shown.copy === STORED['field-type'] && shown.base === STORED['field-type'] && shown.box === STORED['field-type']
        && shown.sw[0] === STORED['scope-of-work'] && shown.sw[1] === STORED['scope-of-work'], JSON.stringify(shown));
      assert('the box was not drawn again while still in use, and was once left (before: the copy held the pick)', inUse && drawnInUse === OTHER['field-type']
        && copyInUse === STORED['field-type'], JSON.stringify({ inUse, drawnInUse, copyInUse }));
      // Moved back up to level 2: the tab's next save of the card.
      await q('UPDATE users SET division_roles = $1::jsonb WHERE id = $2', [JSON.stringify({ [d]: 'level2' }), U[who].id]);
      const n0 = jobPuts(tab, d).length;
      await tab.page.evaluate(id => updateProjectField(id, 'notes', 'back at level 2'), JOB);
      await settle(tab);
      await until(async () => ((await getKey(jobKey(d))) || {}).notes === 'back at level 2');
      const rec2 = await getKey(jobKey(d));
      const later = jobPuts(tab, d).slice(n0);
      assert(`moved back up to level 2, its next save stores the note and leaves the Field Type as stored, naming nothing (before: ${OTHER['field-type']} stored with no word)`,
        rec2.notes === 'back at level 2' && asStored(rec2) && later.length > 0 && later.every(e => e.status === 200 && !(e.answer && e.answer.kept)),
        JSON.stringify({ rec2, later: later.map(e => [e.status, e.answer]) }));
      assert('(guard) no script error', tab.errors.length === 0, tab.errors.join(' | '));
      await tab.ctx.close();
    }

    // ── A tab left open on the pages before this change ──
    for (const [who, d] of [['t_l1', 'turf'], ['p_l1', 'paving']]) {
      console.log(`\n[a tab of the pages before this change (${OLD.slice(0, 8)}), ${DIV[d].label} level 1: a Field Type and a Scope of Work picked, a note typed]`);
      await seed(d);
      const tab = await openTab('old', who, d);
      assert('(control) the old page draws both boxes open at level 1', (await boxState(tab.page, sel)).disabled === false && (await boxState(tab.page, swSel)).disabled === false);
      await tab.page.selectOption(sel, OTHER['field-type']);
      await settle(tab);
      await tab.page.selectOption(swSel, OTHER['scope-of-work']);
      await tab.page.evaluate(id => updateProjectField(id, 'notes', 'old tab note'), JOB);
      await settle(tab);
      await until(async () => ((await getKey(jobKey(d))) || {}).notes === 'old tab note');
      const rec = await getKey(jobKey(d));
      const puts = jobPuts(tab, d);
      assert('every save answered 200, the note stored', puts.length > 0 && puts.every(e => e.status === 200) && rec.notes === 'old tab note',
        JSON.stringify({ rec, puts: puts.map(e => [e.status, e.answer]) }));
      assert(`both boxes as stored (${STORED['field-type']}, ${STORED['scope-of-work']}) (before: the picks stored)`, asStored(rec), JSON.stringify(rec));
      const ns = await notices(tab.page);
      assert('the tab shows the server\'s line for both boxes as a notice (slate), no reload asked for, no error banner, no script error',
        ns.some(n => n.text.endsWith(LINE_BOTH) && LINE.test(n.text) && n.bg === SLATE && !/reload/i.test(n.text)) && await saveError(tab.page) === '' && tab.errors.length === 0,
        JSON.stringify(ns) + ' ' + (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      // The next read of the job: a colleague moves the job list's stamp, and the tab comes back to the screen.
      const P = DIV[d].prefix;
      await putKey(P + 'projects_index', { ids: [JOB], _ts: Date.now() });
      await tab.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      const back = await until(async () => await copyOf(tab.page, 'field-type') === STORED['field-type']
        && await copyOf(tab.page, 'scope-of-work') === STORED['scope-of-work'], 15000);
      await settle(tab);
      const shown = { ft: (await boxState(tab.page, sel) || {}).value, sw: (await boxState(tab.page, swSel) || {}).value };
      assert('at the next read of the job the tab holds and shows the stored values again, and saves nothing more of them',
        back && (shown.ft === STORED['field-type'] || shown.ft === undefined) && asStored(await getKey(jobKey(d))),
        JSON.stringify({ back, shown, copy: [await copyOf(tab.page, 'field-type'), await copyOf(tab.page, 'scope-of-work')] }));
      await tab.ctx.close();
    }

    console.log(`\n[a tab of the pages before this change, Turf level 2: its pick stored, as before]`);
    {
      await seed('turf');
      const tab = await openTab('old', 't_l2', 'turf');
      await tab.page.selectOption(sel, OTHER['field-type']);
      await settle(tab);
      await until(async () => ((await getKey(jobKey('turf'))) || {})['field-type'] === OTHER['field-type']);
      const rec = await getKey(jobKey('turf'));
      assert('(guard) Football stored, no notice, no error', rec['field-type'] === OTHER['field-type'] && (await notices(tab.page)).length === 0
        && await saveError(tab.page) === '' && tab.errors.length === 0, JSON.stringify({ rec, ns: await notices(tab.page) }));
      await tab.ctx.close();
    }
  } catch (err) {
    failed++;
    console.error('  ✗ threw: ' + (err && err.stack || err));
  } finally {
    await teardown().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    await pool.end().catch(() => {});
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
