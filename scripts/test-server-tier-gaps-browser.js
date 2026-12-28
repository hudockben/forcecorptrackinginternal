#!/usr/bin/env node
'use strict';
/**
 * Server tier gaps, in a real browser: each page whose saves the server now
 * checks by level, opened as each level the page offers the save to, saves —
 * through the real handlers, the real sign-in (a real token, the users row
 * read on every request) and a real Postgres. And where the page does not
 * offer it, the page shows no way to, and the same request sent with that
 * page's own token is refused.
 *
 *   tracker.html          Bid Items at level 2, 3, admin; a deadline posted
 *                         on Home at level 3 and admin, deleted by admin;
 *                         a supplier contact at level 2; a custom report
 *                         saved at level 3 and admin; Delete Project at
 *                         level 3 and admin
 *   paving.html, kiewit-pinetree.html, kiewit-mansio.html
 *                         Bid Items at level 3 and admin; a deadline posted
 *                         at level 2, 3, admin, deleted by the division's
 *                         admin (a Paving admin who is Turf level 2 too);
 *                         Delete Project at level 3 and admin (and by that
 *                         Paving admin)
 *   trucking.html         a trucking level 1 saves Manage Lists; the haul
 *                         log's rows it views (test-haul-log-levels.js)
 *   payroll.html, timesheet.html   read the truck rosters (?lists=1)
 *   dust.html             a dust user saves rows, a dust admin the settings
 *   intercompany.html     an intercompany user reads the UB rates
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-server-tier-gaps-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'tier-gaps-browser-secret';
process.env.DATABASE_URL = URL_;
const CO = 'TIERGAPSUI';

const pool = new Pool({ connectionString: URL_, max: 8 });
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const orig = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  return orig.apply(this, arguments);
};
const jwt = require('jsonwebtoken');
const { accessFromRow } = require(path.join(ROOT, 'api/lib/auth.js'));
const H = {
  data:      require(path.join(ROOT, 'api/data/[key].js')),
  bid:       require(path.join(ROOT, 'api/bid-items.js')),
  rows:      require(path.join(ROOT, 'api/daily-rows.js')),
  deadlines: require(path.join(ROOT, 'api/deadlines.js')),
  truck:     require(path.join(ROOT, 'api/truck-division.js')),
  contacts:  require(path.join(ROOT, 'api/supplier-contacts.js')),
  reports:   require(path.join(ROOT, 'api/custom-reports.js')),
  dustRows:  require(path.join(ROOT, 'api/dust-rows.js')),
  dustCfg:   require(path.join(ROOT, 'api/dust-config.js')),
  dustAudit: require(path.join(ROOT, 'api/dust-audit.js')),
  projects:  require(path.join(ROOT, 'api/projects.js')),
};
const ROUTES = {
  '/api/bid-items': H.bid, '/api/daily-rows': H.rows, '/api/deadlines': H.deadlines,
  '/api/truck-division': H.truck, '/api/supplier-contacts': H.contacts, '/api/custom-reports': H.reports,
  '/api/dust-rows': H.dustRows, '/api/dust-config': H.dustCfg, '/api/dust-audit': H.dustAudit,
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 500) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(150); } return false; }
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);

// ── People: a users row each; the page holds what login.js hands it ───────
const PEOPLE = {
  T_L1: { turf: 'level1' }, T_L2: { turf: 'level2' }, T_L3: { turf: 'level3' }, T_ADMIN: { turf: 'admin' },
  P_L2: { paving: 'level2' }, P_L3: { paving: 'level3' }, P_ADMIN: { paving: 'admin' },
  TL2_PA: { turf: 'level2', paving: 'admin' },
  K_L2: { kiewit: 'level2' }, K_L3: { kiewit: 'level3' }, K_ADMIN: { kiewit: 'admin' },
  M_L2: { mansio: 'level2' }, M_L3: { mansio: 'level3' }, M_ADMIN: { mansio: 'admin' },
  TRUCK1: { trucking: 'level1' }, PAYROLL: { payroll: 'level3' }, TIMESHEET: { timesheet: 'level1' },
  DUST1: { dust: 'level1' }, DUST_A: { dust: 'admin' }, IC: { intercompany: 'level3' },
};
const U = {};
const DIVS = ['turf', 'paving', 'kiewit', 'mansio', 'trucking', 'dust', 'intercompany'];
async function teardown() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  for (const t of ['deadlines', 'custom_reports', 'supplier_contacts', 'truck_division_entries', 'truck_division_units',
    'dropdown_lists', 'procurement_items', 'dust_control_entries', 'dust_settings', 'dust_equipment', 'dust_companies',
    'daily_tracking', 'purchase_orders', 'intercompany_billing_entries', 'dust_control_audit_log']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* not there: nothing of ours */ }
  }
  try { await q(`DELETE FROM bid_items WHERE company_code = $1`, [CO]); await q(`DELETE FROM projects WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Tier Gaps UI', $2)`, [CO, DIVS]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const role = roles.turf && roles.turf !== 'sales' ? roles.turf : 'level1';
    const username = name.toLowerCase().replace(/_/g, '.');
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
      VALUES ($1, $2, 'x', $3, false, $4::jsonb) RETURNING id`, [username, CO, role, JSON.stringify(roles)]);
    const access = accessFromRow({ role, division_roles: roles, is_platform_admin: false, allowed_divisions: DIVS });
    const token = jwt.sign({ userId: row.id, username, companyCode: CO, ...access }, process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, username, token,
      user: { username, companyCode: CO, companyName: 'Tier Gaps UI', ...access } };
  }
}

// ── Pages ────────────────────────────────────────────────────────────────
const server = http.createServer((rq, res) => {
  const f = path.join(ROOT, decodeURIComponent(rq.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  const type = f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : f.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
  res.writeHead(200, { 'Content-Type': type });
  res.end(fs.readFileSync(f));
});
function viaHandler(handler, route, query, headers) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  return new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers, body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; },
      send(o) { resolve({ status: this.statusCode, body: o }); return this; },
      end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  }).then(({ status, body: out }) => {
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(out) }).catch(() => {});
    return { status, body: out };
  });
}

let browser = null, BASE = '';
async function openPage(file, who, division, ready) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [], alerts = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => {
    if (d.type() === 'confirm') return d.accept().catch(() => {});
    alerts.push(d.type() + ': ' + d.message());
    return d.dismiss().catch(() => {});
  });
  await page.addInitScript(({ s, d }) => {
    localStorage.setItem('fct_token', s.token);
    localStorage.setItem('fct_user', JSON.stringify(s.user));
    localStorage.setItem('fct_division', d);
    localStorage.setItem('fct_company_code', s.user.companyCode);
    try { ['turf', 'paving', 'kiewit', 'mansio', 'dust', 'trucking', 'intercompany', 'payroll', 'timesheet', 'personal']
      .forEach(x => sessionStorage.setItem('fct_mathis_nudge_' + x, '1')); } catch (_) { /* fine */ }
    // The minute-long polls stay out of the way.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { s: U[who], d: division });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const query = Object.fromEntries(url.searchParams);
    const headers = Object.assign({}, rq.headers());
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    let h = ROUTES[p] || null;
    if (p.startsWith('/api/data/')) { h = H.data; query.key = decodeURIComponent(p.slice('/api/data/'.length)); }
    // The job pages' delete of a job from the jobs table (_deleteJobEverywhere).
    if (p === '/api/projects' && m !== 'GET') h = H.projects;
    if (h) {
      // A request this test sends itself from the page (sendFromPage), not the page's own.
      const e = { m, p, query, status: null, probe: headers['x-test-probe'] === '1' };
      log.push(e);
      const out = await viaHandler(h, route, query, headers);
      e.status = out.status; e.body = out.body;
      return;
    }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    if (p === '/api/driver/logins') return json({ logins: [] });
    return json({});
  });
  await page.goto(BASE + '/' + file);
  if (ready) await page.waitForFunction(ready, null, { timeout: 45000 });
  await sleep(2500);   // the load's own reads and saves
  return { ctx, page, errors, log, alerts };
}
const answered = (log, m, p, pred = () => true) => log.filter(e => e.m === m && e.p === p && e.status != null && pred(e));
// A request of the page's own refused by an endpoint this change checks.
const CHECKED = /^\/api\/(bid-items|deadlines|truck-division|supplier-contacts|custom-reports|dust-rows|dust-config|dust-audit|projects)$/;
const ownRefusals = log => log.filter(e => !e.probe && e.status >= 400
  && (CHECKED.test(e.p) || (e.p.startsWith('/api/data/') && e.query.key === 'fct_purchase_orders')));
function noRefusals(log) {
  const r = ownRefusals(log);
  assert(`none of the page's own requests to these endpoints was refused`, r.length === 0,
    JSON.stringify(r.map(e => [e.m, e.p, e.query.key || '', e.status, e.body])));
}

// ── Job pages ────────────────────────────────────────────────────────────
const JOB = 'tgui1', LINE = 'tgui-b1';
const KEYS = {
  turf:   { file: 'tracker.html',         index: 'fct_projects_index',        prefix: 'fct_project_' },
  paving: { file: 'paving.html',          index: 'fct_paving_projects_index', prefix: 'fct_paving_project_' },
  kiewit: { file: 'kiewit-pinetree.html', index: 'fct_kiewit_projects_index', prefix: 'fct_kiewit_project_' },
  mansio: { file: 'kiewit-mansio.html',   index: 'fct_mansio_projects_index', prefix: 'fct_mansio_project_' },
};
const day = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const putKey = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => ((await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]))[0] || {}).value;
async function seedJob(division) {
  const k = KEYS[division];
  await putKey(k.index, { ids: [JOB], _ts: Date.now() - 60000 });
  await putKey(k.prefix + JOB, { id: JOB, 'project-name': 'Tier Job', status: 'In Progress', 'contract-amount': '100000',
    'start-date': day(60), 'end-date': day(-60),
    bidItems: [{ id: LINE, cost_code: 'Turf', sub_code: 'Install', unit: 'SF', quantity: '1000', unit_cost: '5', change_orders: [] }] });
  if (division === 'turf') await q(`INSERT INTO projects (id, company_code, name) VALUES ($1, $2, 'Tier Job') ON CONFLICT (id) DO NOTHING`, [JOB, CO]);
}
const lineQty = async division => {
  const v = await getKey(KEYS[division].prefix + JOB);
  const l = v && (v.bidItems || []).find(b => b.id === LINE);
  return l ? String(l.quantity) : null;
};
const visible = (page, sel) => page.evaluate(s => { const el = document.querySelector(s); return Boolean(el && el.offsetParent !== null); }, sel);
// The same request the page's own save sends, from the page, with its token
// and build: what the server says to this level.
const sendFromPage = (page, method, url, body) => page.evaluate(async ([method, url, body]) => {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-Test-Probe': '1', Authorization: 'Bearer ' + localStorage.getItem('fct_token') },
    body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch (_) { /* none */ }
  return { status: r.status, body: j };
}, [method, url, body]);

// TIER_ONLY=<regex> runs just the runs it matches (a page file or a login), for a quick look.
const only = name => !process.env.TIER_ONLY || new RegExp(process.env.TIER_ONLY).test(name);
async function jobPage({ division, who, bid, post, del, delJob, extra }) {
  const k = KEYS[division];
  if (!only(`${k.file} ${who}`)) return;
  console.log(`\n[${k.file} as ${who}]`);
  await seedJob(division);
  const tag = `${who} posts ${Date.now()}`;
  const o = await openPage(k.file, who, division, () => typeof _projectsLoaded !== 'undefined' && _projectsLoaded);
  const { page, log, alerts } = o;
  try {
    // ── The Bid Items view ──
    const infoBtn = '.tab-btn[data-tab="info"]';
    if (await visible(page, infoBtn)) { await page.click(infoBtn); await sleep(800); }
    const bidBtn = `#proj-root button[onclick*="openBidView('${JOB}')"]`;
    const offered = await page.locator(bidBtn).count() > 0;
    if (bid) {
      assert(`the job card offers Bid Items →`, offered);
      if (offered) {
        await page.click(bidBtn);
        const qty = `#bid-fullscreen #btbody-${JOB} input[oninput*="'quantity'"]`;
        await page.waitForSelector(qty, { timeout: 15000 });
        const n = String(700 + Math.floor(Math.random() * 200));
        await page.fill(qty, n);
        const saved = await until(async () => (await lineQty(division)) === n);
        await until(() => answered(log, 'PUT', '/api/bid-items').length > 0, 5000);
        await sleep(300);
        const puts = answered(log, 'PUT', '/api/bid-items');
        assert(`the edited quantity is saved (${n})`, saved, await lineQty(division));
        assert(`  the page's bid line save is answered 200`, puts.length >= 1 && puts.every(e => e.status === 200),
          JSON.stringify(puts.map(e => [e.status, e.body])));
        await page.evaluate(() => closeBidView());   // as the page's ← Back does
        await sleep(500);
      }
    } else {
      assert(`the page offers no Bid Items view at this level`, !offered);
      const before = await lineQty(division);
      const r = await sendFromPage(page, 'PUT', `/api/bid-items?id=${LINE}&projectId=${JOB}&projectKey=${k.prefix}${JOB}`,
        { bidItem: { id: LINE, cost_code: 'Turf', sub_code: 'Install', unit: 'SF', quantity: '1', unit_cost: '5' }, ts: Date.now() });
      assert(`  and the bid line save, sent with this page's token, is refused (403)`, r.status === 403, JSON.stringify(r));
      assert(`  the line is as it was`, (await lineQty(division)) === before, await lineQty(division));
    }

    // ── A deadline on Home ──
    const homeBtn = '.tab-btn[data-tab="home"]';
    const homeShown = await visible(page, homeBtn);
    if (post) {
      assert(`the Home tab is shown`, homeShown);
      await page.click(homeBtn);
      await page.waitForSelector('#dl-input', { state: 'visible', timeout: 15000 });
      // Home redraws itself as its reads come in, and a redraw empties the
      // box: typed again, as somebody would, until the post goes.
      for (let i = 0; i < 4 && !answered(log, 'POST', '/api/deadlines').length && !log.some(e => e.m === 'POST' && e.p === '/api/deadlines'); i++) {
        await sleep(1000);
        await page.fill('#dl-input', tag);
        await page.fill('#dl-date', '2027-01-15');
        await page.click('.dl-post-btn');
        await until(() => log.some(e => e.m === 'POST' && e.p === '/api/deadlines'), 3000);
      }
      const stored = await until(async () => (await q(`SELECT id FROM deadlines WHERE company_code = $1 AND division = $2 AND message = $3`, [CO, division, tag])).length === 1);
      await until(() => answered(log, 'POST', '/api/deadlines').length > 0, 5000);
      const posts = answered(log, 'POST', '/api/deadlines');
      assert(`the deadline posted on Home is stored`, stored);
      assert(`  answered 201`, posts.length === 1 && posts[0].status === 201, JSON.stringify(posts.map(e => [e.status, e.body])));
      const listed = await until(() => page.evaluate(t => [...document.querySelectorAll('#deadline-posts .dl-post-msg')].some(e => e.textContent === t), tag));
      assert(`  and listed on the page`, listed);
      const delOffered = await page.evaluate(t => {
        const post = [...document.querySelectorAll('#deadline-posts .dl-post')].find(e => e.querySelector('.dl-post-msg').textContent === t);
        return Boolean(post && post.querySelector('.board-delete-btn'));
      }, tag);
      if (del) {
        assert(`the page offers ✕ on it`, delOffered);
        const [row] = await q(`SELECT id FROM deadlines WHERE company_code = $1 AND message = $2`, [CO, tag]);
        if (row) {
          await page.click(`#dlpost-${row.id} .board-delete-btn`);
          const gone = await until(async () => (await q(`SELECT id FROM deadlines WHERE id = $1`, [row.id])).length === 0);
          await until(() => answered(log, 'DELETE', '/api/deadlines').length > 0, 5000);
          const dels = answered(log, 'DELETE', '/api/deadlines');
          assert(`  ✕ deletes it`, gone);
          assert(`  answered 200`, dels.length === 1 && dels[0].status === 200, JSON.stringify(dels.map(e => [e.status, e.body])));
        }
      } else {
        assert(`the page offers no ✕ at this level`, !delOffered);
      }
    } else {
      assert(`the page shows no Home tab, so no deadline composer`, !homeShown);
      const before = (await q(`SELECT COUNT(*)::int AS n FROM deadlines WHERE company_code = $1`, [CO]))[0].n;
      const r = await sendFromPage(page, 'POST', `/api/deadlines?division=${division}`, { message: tag, deadline_date: null, project_name: '' });
      assert(`  and the post, sent with this page's token, is refused (403)`, r.status === 403, JSON.stringify(r));
      assert(`  nothing stored`, (await q(`SELECT COUNT(*)::int AS n FROM deadlines WHERE company_code = $1`, [CO]))[0].n === before);
    }
    if (extra) await extra(o);
    await deleteJob(o, delJob);
    assert(`no alert from a refused save`, alerts.length === 0, alerts.join(' | '));
    const banner = await page.evaluate(() => {
      const b = document.getElementById('save-error-banner');
      return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || b).textContent : '';
    });
    assert(`no save error on screen`, !banner, banner);
    noRefusals(log);
  } finally {
    await o.ctx.close();
  }
}

// ── Delete Project ──
// Where the page offers it (perm.canDeleteProject: admin and level 3 of the
// page's division), the job deleted from its card the way somebody would:
// Delete Project, its name typed, Delete Project. The page's delete from the
// jobs table goes with it, through the real handler. Where the page does not
// offer it, no button, and the same request sent with this page's token is
// refused. A row of the job in the jobs table either way, to see it go or stay.
const jobRow = async () => (await q(`SELECT id FROM projects WHERE id = $1 AND company_code = $2`, [JOB, CO])).length;
async function deleteJob({ page, log }, offered) {
  await q(`INSERT INTO projects (id, company_code, name) VALUES ($1, $2, 'Tier Job') ON CONFLICT (id) DO NOTHING`, [JOB, CO]);
  const infoBtn = '.tab-btn[data-tab="info"]';
  if (await visible(page, infoBtn)) { await page.click(infoBtn); await sleep(600); }
  await until(() => page.evaluate(id => Boolean(document.getElementById('pcard-' + id)), JOB), 10000);
  const btn = `#pcard-${JOB} button[onclick="deleteProject('${JOB}')"]`;
  const shown = await page.locator(btn).count() > 0;
  if (offered) {
    assert(`the job card offers Delete Project`, shown);
    if (!shown) return;
    await page.evaluate(s => document.querySelector(s).click(), btn);
    await page.waitForSelector('#dp-input', { timeout: 10000 });
    await page.fill('#dp-input', 'Tier Job');
    await page.click('#dp-confirm');
    const gone = await until(async () => (await jobRow()) === 0);
    await until(() => answered(log, 'DELETE', '/api/projects').length > 0, 5000);
    const dels = answered(log, 'DELETE', '/api/projects', e => !e.probe);
    assert(`  Delete Project takes the job from the jobs table`, gone, await jobRow());
    assert(`  the page's delete there is answered 200`, dels.length === 1 && dels[0].status === 200, JSON.stringify(dels.map(e => [e.status, e.body])));
    assert(`  and the job is off the page's list`, await page.evaluate(id => !projectsList.some(p => p.id === id), JOB));
  } else {
    assert(`the job card offers no Delete Project at this level`, !shown);
    const r = await sendFromPage(page, 'DELETE', `/api/projects?id=${JOB}`);
    assert(`  and the delete, sent with this page's token, is refused (403)`, r.status === 403, JSON.stringify(r));
    assert(`  the job is still in the jobs table`, (await jobRow()) === 1);
  }
}

// tracker.html extras: a supplier contact (Turf level 2 writes), a custom report.
async function supplierContact({ page, log }) {
  await page.waitForFunction(() => window.FCTProcurement && FCTProcurement.contacts, null, { timeout: 20000 });
  const name = 'Tier Supply ' + Date.now();
  const r = await page.evaluate(async n => {
    try { const C = _supContacts(); const c = await C.upsert({ supplier_name: n, name: 'Pat Gaps', email: 'pat@example.com' }); return { ok: true, c }; }
    catch (e) { return { ok: false, error: e.message }; }
  }, name);
  const rows = await q(`SELECT * FROM supplier_contacts WHERE company_code = $1 AND supplier_name = $2`, [CO, name]);
  assert(`the page's contact client saves a supplier contact`, r.ok && rows.length === 1, JSON.stringify(r));
  const posts = answered(log, 'POST', '/api/supplier-contacts');
  assert(`  answered 201`, posts.length === 1 && posts[0].status === 201, JSON.stringify(posts.map(e => [e.status, e.body])));
}
async function customReport({ page, log }) {
  const shown = await visible(page, '#analytics-tab-btn');
  assert(`the Analytics menu is shown`, shown);
  await page.hover('#analytics-tab-btn');
  await page.click('#analytics-item-customrpt');
  await page.waitForSelector('#cr-content .cr-root', { timeout: 20000 });
  await page.waitForFunction(() => window.FCTCustomReports._internals.state().loaded, null, { timeout: 20000 });
  const name = 'Tier report ' + Date.now();
  await page.click('#cr-content [data-act="starter"] >> nth=0');   // Start from… the first report
  await page.waitForSelector('#cr-content [data-act="save"]', { timeout: 15000 });
  await page.click('#cr-content [data-act="save"]');
  await page.waitForSelector('.cr-modal #cr-m-name', { timeout: 10000 });
  await page.fill('.cr-modal #cr-m-name', name);
  await page.click('.cr-modal [data-m="ok"]');
  const stored = await until(async () => (await q(`SELECT id FROM custom_reports WHERE company_code = $1 AND name = $2`, [CO, name])).length === 1);
  await until(() => answered(log, 'POST', '/api/custom-reports', e => !e.query.action).length > 0, 5000);
  const posts = answered(log, 'POST', '/api/custom-reports', e => !e.query.action);
  assert(`Custom Reporting → Save stores the report`, stored);
  assert(`  answered 201`, posts.length === 1 && posts[0].status === 201, JSON.stringify(posts.map(e => [e.status, e.body])));
}
async function noAnalytics({ page }) {
  assert(`the Analytics menu (Custom Reporting with it) is not shown`, !(await visible(page, '#analytics-tab-btn')));
  const r = await sendFromPage(page, 'POST', '/api/custom-reports?division=turf', { name: 'Not offered', definition: { v: 1 } });
  assert(`  and a report save sent with this page's token is refused (403)`, r.status === 403, JSON.stringify(r));
}

// ── Trucking, payroll, timesheet ─────────────────────────────────────────
const TRUCK_LISTS = { drivers: ['Pat Reilly'], customers: ['Ox Hill'], units: [{ name: 'Unit 7', number: '7', type: 'triaxle' }],
  locations: [], materials: [], rates: { 'Ox Hill': '121' } };
const TRUCK_ENTRIES = [1, 2, 3].map(i => ({ id: 'tg-e' + i, task_number: 'TR-10' + i, actual_date: day(i), driver: 'Pat Reilly',
  unit: 'Unit 7', actual_start: '06:00', actual_end: '14:30', total_hours: '8.5', haul_fee: '850', customer: 'Ox Hill',
  description: 'Stone haul', division: 'Paving', notes: '' }));
async function trucking() {
  if (!only('trucking.html TRUCK1')) return;
  console.log('\n[trucking.html as a trucking level 1]');
  await putKey('fct_truck_division', TRUCK_ENTRIES);
  await putKey('fct_truck_division_lists', TRUCK_LISTS);
  const o = await openPage('trucking.html', 'TRUCK1', 'trucking',
    () => typeof divEntries !== 'undefined' && _divEntriesLoaded && divEntries.length === 3);
  try {
    // Manage Lists is at every level: a customer added there is saved.
    await o.page.evaluate(() => {
      openManageLists();
      document.getElementById('lists-new-customers').value = 'Fen Gate';
      addToList('customers');
    });
    const listed = await until(async () => (((await getKey('fct_truck_division_lists')) || {}).customers || []).includes('Fen Gate'));
    await until(() => answered(o.log, 'PUT', '/api/truck-division').length > 0, 5000);
    const puts = answered(o.log, 'PUT', '/api/truck-division');
    assert('a customer added in Manage Lists is saved', listed);
    assert('  the page\'s save is answered 200', puts.length >= 1 && puts.every(e => e.status === 200), JSON.stringify(puts.map(e => [e.status, e.body])));
    const lists = await getKey('fct_truck_division_lists');
    assert('  the rosters it carries are stored with it', lists && (lists.units || []).some(u => u.name === 'Unit 7') && (lists.drivers || []).includes('Pat Reilly'), JSON.stringify(lists));
    const gets = answered(o.log, 'GET', '/api/truck-division');
    assert('the page\'s read of the haul log is answered 200', gets.length >= 1 && gets.every(e => e.status === 200), JSON.stringify(gets.map(e => e.status)));
    assert('no alert', o.alerts.length === 0, o.alerts.join(' | '));
    noRefusals(o.log);
    // Level 1 views the haul log: a row changed straight on the page's copy
    // is kept as stored, and the page is told so (409, haulLog 'view').
    const n = answered(o.log, 'PUT', '/api/truck-division').length;
    await o.page.evaluate(() => { divEntries.find(e => e.id === 'tg-e2').haul_fee = '555'; schedSave(); });
    await until(() => answered(o.log, 'PUT', '/api/truck-division').length > n, 5000);
    const kept = answered(o.log, 'PUT', '/api/truck-division').slice(n);
    assert('a haul fee changed straight on the page\'s rows is not stored (level 1 views the haul log)',
      ((await getKey('fct_truck_division')) || []).some(e => e.id === 'tg-e2' && e.haul_fee === '850'));
    assert('  answered 409, saved, haulLog view', kept.length === 1 && kept[0].status === 409
      && /"haulLog":"view"/.test(JSON.stringify(kept[0].body)), JSON.stringify(kept.map(e => [e.status, e.body])));
  } finally { await o.ctx.close(); }
}
async function rosterReader(file, who, division, fn) {
  if (!only(`${file} ${who}`)) return;
  console.log(`\n[${file} as ${who}: the truck rosters]`);
  const o = await openPage(file, who, division, new Function(`return typeof ${fn} === 'function'`));
  try {
    const got = await o.page.evaluate(async f => {
      const out = await window[f]();
      const units = out && (out.units || out);
      return Array.isArray(units) ? units.map(u => (typeof u === 'string' ? u : u.name)) : null;
    }, fn);
    assert(`the page's ${fn}() gets the units`, Array.isArray(got) && got.includes('Unit 7'), JSON.stringify(got));
    const gets = answered(o.log, 'GET', '/api/truck-division', e => e.query.lists === '1');
    assert(`  its read (?lists=1) is answered 200`, gets.length >= 1 && gets.every(e => e.status === 200), JSON.stringify(gets.map(e => [e.status, e.body])));
    const full = await sendFromPage(o.page, 'GET', '/api/truck-division');
    assert(`  the full haul log, which this page never reads, is refused to this login (403)`, full.status === 403, JSON.stringify(full).slice(0, 200));
    noRefusals(o.log);
  } finally { await o.ctx.close(); }
}

// ── Dust, intercompany ───────────────────────────────────────────────────
const DUST_LISTS = {
  equipment: [{ id: 'eq-1', name: 'Distributor Truck 4000', unit_number: '4000', vehicle_rate: 120 }],
  employees: ['John Doe'], materials: ['ClearFrac'], states: ['PA', 'WV'], mu: ['GAL'],
  companies: [{ id: 'co-1', name: 'CNX', tier: '', v1_rate: 130, v2_rate: 65, ub_rate: 0.52,
    locations: [{ id: 'l-1', name: 'Bear Hollow', state: 'PA' }], men: [{ id: 'm-1', name: 'Bill Reed' }] }],
  employee_rates: { 'John Doe': 31.5 }, cost_codes: [],
};
const DUST_ROW = { id: 'tg-r1', date: day(3), start_time: '07:00', end_time: '11:30', company: 'CNX', company_man: 'Bill Reed',
  location: 'Bear Hollow', state: 'PA', vehicle1: 'Distributor Truck 4000', v1_unit: '4000', v1_rate: '130', vehicle2: '',
  v2_unit: '', v2_rate: '', gallons_ub: '1200', inv_number: 'INV-5000', inv_sent: '', inv_received: '', inv_status: '',
  cm_approval: '', inv_location: '' };
async function dust() {
  if (!only('dust.html intercompany.html DUST1 DUST_A IC')) return;
  await putKey('dust_settings', { ub_rate: 0.35 });
  await putKey('dust_lists', DUST_LISTS);
  // The row, saved the way the page saves one.
  await new Promise(resolve => H.dustRows({ method: 'PUT', query: {}, headers: { authorization: 'Bearer ' + U.DUST_A.token },
    body: { dustRows: [DUST_ROW], deletedIds: [] } }, { setHeader() {}, status() { return this; }, json: resolve, end: resolve }));
  const ready = () => typeof rows !== 'undefined' && typeof dustLoaded !== 'undefined' && dustLoaded && dustConfigLoaded && rows.length === 1;

  console.log('\n[dust.html as a dust level 1: a row]');
  let o = await openPage('dust.html', 'DUST1', 'dust', ready);
  try {
    await o.page.evaluate(() => set(0, 'gallons_ub', '1333'));
    const saved = await until(async () => (await q(`SELECT * FROM dust_control_entries WHERE company_code = $1 AND id = 'tg-r1'`, [CO]))
      .some(r => JSON.stringify(r).includes('1333')));
    await until(() => answered(o.log, 'PUT', '/api/dust-rows').length > 0, 5000);
    const puts = answered(o.log, 'PUT', '/api/dust-rows');
    assert('the edited row is saved', saved);
    assert('  answered 200', puts.length >= 1 && puts.every(e => e.status === 200), JSON.stringify(puts.map(e => [e.status, e.body])));
    const reads = o.log.filter(e => /\/api\/dust-/.test(e.p) && e.m === 'GET');
    assert('the page\'s dust reads are answered 200', reads.length >= 2 && reads.every(e => e.status === 200), JSON.stringify(reads.map(e => [e.p, e.status])));
    assert('no alert', o.alerts.length === 0, o.alerts.join(' | '));
    noRefusals(o.log);
  } finally { await o.ctx.close(); }

  console.log('\n[dust.html as a dust admin: the settings]');
  o = await openPage('dust.html', 'DUST_A', 'dust', ready);
  try {
    await o.page.evaluate(() => { document.getElementById('pm-base-gal').value = '310'; pmOnInput(); });
    const saved = await until(async () => {
      const s = await getKey('dust_settings');
      return Boolean(s && JSON.stringify(s).includes('310'));
    });
    await until(() => answered(o.log, 'PUT', '/api/dust-config').length > 0, 5000);
    await sleep(300);
    const puts = answered(o.log, 'PUT', '/api/dust-config');
    assert('the edited profit margin is saved', saved, JSON.stringify(await getKey('dust_settings')));
    assert('  answered 200', puts.length >= 1 && puts.every(e => e.status === 200), JSON.stringify(puts.map(e => [e.status, e.body])));
    const lists = await getKey('dust_lists');
    assert('  the lists are kept', lists && (lists.companies || []).some(c => c.name === 'CNX'), JSON.stringify(lists).slice(0, 200));
    assert('no alert', o.alerts.length === 0, o.alerts.join(' | '));
    noRefusals(o.log);
  } finally { await o.ctx.close(); }

  console.log('\n[intercompany.html as an intercompany user: the UB rates]');
  o = await openPage('intercompany.html', 'IC', 'intercompany', () => typeof loadRates === 'function');
  try {
    await o.page.evaluate(() => loadRates());
    const got = await o.page.evaluate(() => ({ ub: icUbRate, per: dustCoUbRate }));
    const gets = answered(o.log, 'GET', '/api/dust-config');
    assert('the page\'s read of the dust settings is answered 200', gets.length >= 1 && gets.every(e => e.status === 200), JSON.stringify(gets.map(e => [e.status, e.body])));
    assert('  it takes the UB rate from it', Number(got.ub) === 0.35, JSON.stringify(got));
    assert('  and the customer\'s own UB rate', got.per && Number(got.per.cnx) === 0.52, JSON.stringify(got));
    const body = gets.length ? gets[gets.length - 1].body : {};
    assert('  and nothing else of Dust Control', JSON.stringify(Object.keys(body.lists || {})) === '["companies"]'
      && JSON.stringify(Object.keys(body.settings || {})) === '["ub_rate"]', JSON.stringify(body).slice(0, 300));
    noRefusals(o.log);
  } finally { await o.ctx.close(); }
}

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    await setup();
    // Turf
    await jobPage({ division: 'turf', who: 'T_L1', bid: false, post: false, delJob: false, extra: noAnalytics });
    await jobPage({ division: 'turf', who: 'T_L2', bid: true, post: false, delJob: false, extra: async o => { await supplierContact(o); await noAnalytics(o); } });
    await jobPage({ division: 'turf', who: 'T_L3', bid: true, post: true, del: false, delJob: true, extra: customReport });
    await jobPage({ division: 'turf', who: 'T_ADMIN', bid: true, post: true, del: true, delJob: true, extra: customReport });
    // Paving, Kiewit Pinetree, Kiewit Mansio
    for (const [division, p] of [['paving', 'P'], ['kiewit', 'K'], ['mansio', 'M']]) {
      await jobPage({ division, who: p + '_L2', bid: false, post: true, del: false, delJob: false });
      await jobPage({ division, who: p + '_L3', bid: true, post: true, del: false, delJob: true });
      await jobPage({ division, who: p + '_ADMIN', bid: true, post: true, del: true, delJob: true });
    }
    await jobPage({ division: 'paving', who: 'TL2_PA', bid: true, post: true, del: true, delJob: true });
    // The trucking office and the pages that read its rosters
    await trucking();
    await rosterReader('payroll.html', 'PAYROLL', 'payroll', 'truckListsLoad');
    await rosterReader('timesheet.html', 'TIMESHEET', 'timesheet', 'truckUnitRosterLoad');
    // Dust and intercompany
    await dust();
  } catch (err) {
    failed++;
    console.error('  ✗ suite crashed:', err && err.stack || err);
  } finally {
    await browser.close().catch(() => {});
    server.close();
    await sleep(300);
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
