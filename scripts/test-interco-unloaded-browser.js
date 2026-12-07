#!/usr/bin/env node
'use strict';
/**
 * intercompany.html when a list it saves whole has not been read: the
 * companies (⚙ Manage Lists) and the IC rates (Company Info), in a real
 * browser over the real data handler and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-interco-unloaded-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * A read of the companies that failed left the page an empty list: Manage
 * Lists said "No companies yet", and the next company added was saved as the
 * whole list, over every company there was. A read of the rates that failed
 * left the boxes holding this browser's last copy or the defaults, and the
 * first keystroke in one saved all six of those over the stored rates — the
 * UB rate with them, which the page reads from the dust settings. Checked:
 *
 *   - the reads failed (503): adding a company and changing a rate send
 *     nothing, the stored values are as they were, and the page says why —
 *     not that the change was kept; the form keeps the company typed in;
 *   - the reads answer again: the companies poll completes the load even with
 *     a box being typed in, the page reads the rates (and, on another page,
 *     the companies) again by itself, and the same add and rate change are
 *     saved, the stored entries kept;
 *   - the rates are not saved while the dust UB rate they start from has not
 *     been read, and are once it has;
 *   - the page loaded 2 companies, another user stored 10 more, and the page
 *     adds one: the server refuses it, the page shows the server's words,
 *     does not send it again, and reads the list, showing the 12 stored;
 *   - the same, but the read after the refusal fails: the companies count as
 *     not loaded, so removing the refused company (which the page still
 *     shows) sends nothing — sent, it was stored over the 12, erasing 10 —
 *     and the page says why; once a read works, Manage Lists shows the 12,
 *     the banner is gone, and the add made again is saved;
 *   - with the lists loaded, adding, editing and removing a company and
 *     changing a rate are saved as before.
 *
 * Neither list has a deliberate replace, and the server does not check the
 * rates, so neither is tried here.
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
const CO = 'TESTU1INTERCO';

const pool = new Pool({ connectionString: URL_, max: 4 });
// Neon's tagged template, and its sql(text, params) form.
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const USERS = {
  office: { userId: 1, username: 'office', name: 'office user', companyCode: CO, companyName: 'Test Co', role: 'admin', isPlatformAdmin: false,
            divisionRoles: { intercompany: 'admin' }, allowedDivisions: ['intercompany'] },
};
const whoOf = r => USERS[String((r.headers && (r.headers.authorization || r.headers.Authorization)) || '').replace(/^Bearer\s+/, '')] || null;
const AUTH = path.resolve(ROOT, 'api/lib/auth.js');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const realAuth = require(AUTH);
const authStub = Object.assign({}, realAuth, {
  requireAuth: async (r, res) => { const u = whoOf(r); if (!u) { res.status(401).json({ error: 'no' }); return null; } return u; },
  requireDivision: async (r, res) => {
    const u = whoOf(r); if (!u) { res.status(401).json({ error: 'no' }); return null; }
    return { payload: u, division: (r.query && r.query.division) || 'intercompany' };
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
const H = { data: require(path.join(ROOT, 'api/data/[key].js')) };

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 500) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }

const server = http.createServer((rq, res) => {
  const f = path.join(ROOT, decodeURIComponent(rq.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html' });
  res.end(fs.readFileSync(f));
});

const CO_KEY = 'fct_intercompany_companies', RATES_KEY = 'fct_intercompany_rates', DUST = 'dust-config';
const cleanUp = () => pool.query('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
const putKey = (key, value) => pool.query(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await pool.query('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.rows.length ? r.rows[0].value : undefined; };
// The same content, whatever order the keys come back in (jsonb sorts them).
const stable = v => (v && typeof v === 'object'
  ? (Array.isArray(v) ? '[' + v.map(stable).join(',') + ']' : '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}')
  : JSON.stringify(v));
const same = (a, b) => stable(a) === stable(b);

const COMPANY = (id, name, divisions) => ({ id, name, divisions, notes: '' });
const TWO = () => [COMPANY('co-alpha', 'Alpha Energy', ['trucking']), COMPANY('co-beta', 'Beta Gas', ['dust'])];
const TEN = () => Array.from({ length: 10 }, (_, i) => COMPANY('co-peer-' + (i + 1), 'Peer Co ' + String.fromCharCode(65 + i), ['trucking']));
// UB 0: not set here, so the page takes the dust settings' (0.45 below).
const RATES = () => ({ truck: 130, labor: 125, dust: 110, ub: 0, quarryLabor: 95, kiewitLabor: 140 });
const DUST_CONFIG = { settings: { ub_rate: '0.45' }, lists: { companies: [] } };
const names = list => (list || []).map(c => c.name);

// A request handed to the real handler as the server would be; the answer, and what it said.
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
 * intercompany.html opened as the office user. `ctl.fail` (from `fail`):
 * the data keys, and 'dust-config', whose reads are answered 503 while they
 * are in it. The dust settings are a stub; every data request is logged.
 */
async function openPage(fail = []) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [];
  const ctl = { fail: new Set(fail) };
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ t, user }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', 'intercompany');
    ['turf', 'paving', 'kiewit', 'personal', 'intercompany'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The polls are run by hand here.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: 'office', user: USERS.office });
  await page.route(u => u.origin !== BASE, route => route.abort());
  await page.route(u => u.origin === BASE && u.pathname.startsWith('/api/'), async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const q = Object.fromEntries(url.searchParams);
    const headers = Object.assign({}, rq.headers());
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      const e = { m, key, force: q.force === '1', status: null, answer: null, value: undefined };
      log.push(e);
      const reads = key === '_batch' ? String(q.keys || '').split(',') : [key];
      if (m === 'GET' && reads.some(k => ctl.fail.has(k))) { e.status = 503; return json({ error: 'Service Unavailable (test)' }, 503); }
      if (m === 'PUT') { try { e.value = JSON.parse(rq.postData() || '{}').value; } catch { /* none */ } }
      const out = await viaHandler(H.data, route, { ...q, key }, headers);
      e.status = out.status; e.answer = out.body;
      return;
    }
    if (p === '/api/dust-config') {
      const e = { m, key: DUST, status: null };
      log.push(e);
      e.status = ctl.fail.has(DUST) ? 503 : 200;
      return e.status === 503 ? json({ error: 'Service Unavailable (test)' }, 503) : json(DUST_CONFIG);
    }
    if (p === '/api/daily-rows') return json({ rows: [] });
    return json({});
  });
  await page.goto(BASE + '/intercompany.html');
  await page.waitForFunction(() => typeof icEntriesLoaded !== 'undefined' && icEntriesLoaded, null, { timeout: 30000 });
  await until(() => answered(log, 'GET', CO_KEY) && answered(log, 'GET', RATES_KEY) && answered(log, 'GET', DUST), 15000);
  await sleep(300);
  return { ctx, page, errors, log, ctl };
}
const answered = (log, m, key) => log.some(e => e.m === m && e.key === key && e.status !== null);
const puts = (log, key, from = 0) => log.slice(from).filter(e => e.m === 'PUT' && e.key === key);
const banner = page => page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? document.getElementById('save-error-msg').textContent : '';
});
const hideBanner = page => page.evaluate(() => { const b = document.getElementById('save-error-banner'); if (b) b.style.display = 'none'; });
const listShown = page => page.evaluate(() => [...document.querySelectorAll('#coListBody .co-item-name')].map(el => el.textContent));
const listText = page => page.evaluate(() => document.getElementById('coListBody').textContent.trim());
const box = (page, id) => page.evaluate(i => document.getElementById(i).value, id);
const boxes = async page => ({ truck: await box(page, 'ciTruckRate'), labor: await box(page, 'ciLaborRate'), dust: await box(page, 'ciDustRate'),
  ub: await box(page, 'ciUbRate'), quarryLabor: await box(page, 'ciQuarryLaborRate'), kiewitLabor: await box(page, 'ciKiewitLaborRate') });
async function companyInfo(t) {
  await t.page.click('.tab-btn[data-tab="company-info"]');
  await sleep(800);
}
async function manageLists(t) {
  await t.page.click('.btn-manage-lists');
  await t.page.waitForSelector('#listsBackdrop.open');
  await sleep(500);
}
async function addCompany(t, name) {
  await t.page.fill('#coNameInput', name);
  await t.page.check('#co-div-trucking');
  await t.page.click('.btn-save-co');
}
// A company's Edit or Remove in the list: false where the list does not show it.
async function companyButton(t, name, cls) {
  const btn = t.page.locator('.co-item', { has: t.page.locator('.co-item-name', { hasText: new RegExp('^' + name + '$') }) }).locator(cls);
  if (!(await btn.count())) return false;
  await btn.click();
  return true;
}
// The rest of what is saved with a rate, as stored.
const otherRates = (v, except) => Object.fromEntries(['truck', 'labor', 'dust', 'quarryLabor', 'kiewitLabor'].filter(k => k !== except).map(k => [k, v && v[k]]));
// The rates' words are as they were; the companies' say the page is reading
// them again (and the banner goes once they have loaded).
const NOT_LOADED = /have not loaded from the server, so that change was not saved\. Reload the page, then make it again\./;
const CO_NOT_LOADED = /have not loaded from the server, so that change was not saved\. The page is reading them again: make the change once they show\./;

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    // ── The companies and the rates could not be read ───────────────────────
    console.log('\n[the companies and the IC rates could not be read]');
    await cleanUp();
    await putKey(CO_KEY, TWO());
    await putKey(RATES_KEY, RATES());
    const one = await openPage([CO_KEY, RATES_KEY]);
    const p = one.page;
    assert('(control) both reads were answered 503', one.log.some(e => e.key === CO_KEY && e.status === 503) && one.log.some(e => e.key === RATES_KEY && e.status === 503));

    await companyInfo(one);
    let mark = one.log.length;
    await p.fill('#ciTruckRate', '150');
    await sleep(1500);
    assert('a rate typed in sends nothing', puts(one.log, RATES_KEY, mark).length === 0, JSON.stringify(puts(one.log, RATES_KEY, mark).map(e => [e.status, e.value])));
    assert('  the stored rates are as they were', same(await getKey(RATES_KEY), RATES()), JSON.stringify(await getKey(RATES_KEY)));
    assert('  and the page says why, without saying the change was kept',
      /The IC rates have not loaded/.test(await banner(p)) && NOT_LOADED.test(await banner(p)) && !/kept locally/i.test(await banner(p)), await banner(p));
    await hideBanner(p);

    await manageLists(one);
    assert('Manage Lists says the companies have not loaded (not that there are none)',
      /have not loaded/.test(await listText(p)) && !/No companies yet/.test(await listText(p)), await listText(p));
    mark = one.log.length;
    await addCompany(one, 'Nu Logistics');
    await sleep(1500);
    assert('adding a company sends nothing', puts(one.log, CO_KEY, mark).length === 0, JSON.stringify(puts(one.log, CO_KEY, mark).map(e => [e.status, names(e.value)])));
    assert('  the stored companies are as they were', same(await getKey(CO_KEY), TWO()), JSON.stringify(names(await getKey(CO_KEY))));
    assert('  the page says why, without saying the change was kept',
      /The companies have not loaded/.test(await banner(p)) && CO_NOT_LOADED.test(await banner(p)) && !/kept locally/i.test(await banner(p)), await banner(p));
    assert('  and the form keeps the company, saying it was not saved',
      await box(p, 'coNameInput') === 'Nu Logistics' && /Not saved/.test(await p.textContent('#coFormResult')),
      `${await box(p, 'coNameInput')} / ${await p.textContent('#coFormResult')}`);

    // ── The reads answer again ───────────────────────────────────────────────
    console.log('\n[the reads answer again]');
    // The poll, with the name box focused: a page still holding the list it
    // read keeps it while a box is typed in, but this one holds none.
    const before = await listText(p);
    one.ctl.fail.clear();
    await p.focus('#coNameInput');
    await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await until(async () => (await listShown(p)).length === 2, 3000);
    assert('the companies poll completes the load, a box having the focus: Manage Lists shows the 2 stored',
      /have not loaded/.test(before) && same(await listShown(p), ['Alpha Energy', 'Beta Gas']), `${before} -> ${(await listShown(p)).join(', ')}`);
    assert('  and the banner saying they had not loaded is gone', (await banner(p)) === '', await banner(p));
    // The page reads again 2, 5, 15 and 30 seconds apart: the longest gap is waited out.
    const back = await until(async () => (await box(p, 'ciTruckRate')) === '130', 60000);
    assert('the page reads the rates again by itself, soon: the boxes show the stored rates, the UB rate the dust settings\'',
      back && same(await boxes(p), { truck: '130', labor: '125', dust: '110', ub: '0.45', quarryLabor: '95', kiewitLabor: '140' }), JSON.stringify(await boxes(p)));

    mark = one.log.length;
    await p.click('.btn-save-co');
    await until(() => puts(one.log, CO_KEY, mark).some(e => e.status !== null), 8000);
    await sleep(300);
    assert('the same company, saved again, is saved: once, the stored companies kept',
      puts(one.log, CO_KEY, mark).length === 1 && puts(one.log, CO_KEY, mark)[0].status === 200
      && same(names(await getKey(CO_KEY)), ['Alpha Energy', 'Beta Gas', 'Nu Logistics']),
      JSON.stringify([puts(one.log, CO_KEY, mark).map(e => e.status), names(await getKey(CO_KEY))]));
    assert('  and Manage Lists shows all three', same(await listShown(p), ['Alpha Energy', 'Beta Gas', 'Nu Logistics']), (await listShown(p)).join(', '));
    await p.keyboard.press('Escape');

    mark = one.log.length;
    await p.fill('#ciTruckRate', '150');
    await until(() => puts(one.log, RATES_KEY, mark).some(e => e.status !== null), 8000);
    let rates = await getKey(RATES_KEY);
    assert('the same rate change is saved: once, the other rates as stored',
      puts(one.log, RATES_KEY, mark).length === 1 && puts(one.log, RATES_KEY, mark)[0].status === 200
      && rates && Number(rates.truck) === 150 && same(otherRates(rates, 'truck'), otherRates(RATES(), 'truck')), JSON.stringify(rates));
    assert('the page shows no save error', (await banner(p)) === '', await banner(p));
    assert('no page errors', one.errors.length === 0, one.errors.join(' | '));
    await one.ctx.close();

    // ── The dust settings could not be read; the companies read again later ─
    console.log('\n[the dust settings could not be read, nor the companies]');
    await cleanUp();
    await putKey(CO_KEY, TWO());
    await putKey(RATES_KEY, RATES());
    const two = await openPage([CO_KEY, DUST]);
    const p2 = two.page;
    assert('(control) the rates were read, the dust settings and the companies answered 503',
      two.log.some(e => e.key === RATES_KEY && e.status === 200) && two.log.some(e => e.key === DUST && e.status === 503) && two.log.some(e => e.key === CO_KEY && e.status === 503));
    await companyInfo(two);
    mark = two.log.length;
    await p2.fill('#ciTruckRate', '150');
    await sleep(1500);
    assert('a rate typed in sends nothing while the dust UB rate the rates start from has not been read',
      puts(two.log, RATES_KEY, mark).length === 0, JSON.stringify(puts(two.log, RATES_KEY, mark).map(e => [e.status, e.value])));
    assert('  the stored rates are as they were', same(await getKey(RATES_KEY), RATES()), JSON.stringify(await getKey(RATES_KEY)));
    assert('  and the page says why', /The IC rates have not loaded/.test(await banner(p2)) && !/kept locally/i.test(await banner(p2)), await banner(p2));
    await hideBanner(p2);
    await manageLists(two);
    two.ctl.fail.clear();
    const both = await until(async () => (await listShown(p2)).length === 2 && (await box(p2, 'ciUbRate')) === '0.45', 60000);
    assert('the page reads both again by itself, soon: Manage Lists, left open, shows the 2 stored companies, the UB box the dust settings\' rate',
      both, `${(await listShown(p2)).join(', ') || await listText(p2)} / ${await box(p2, 'ciUbRate')}`);
    mark = two.log.length;
    await companyButton(two, 'Alpha Energy', '.btn-co-del');
    await until(() => puts(two.log, CO_KEY, mark).some(e => e.status !== null), 8000);
    assert('removing a company is then saved, the other kept', puts(two.log, CO_KEY, mark).length === 1 && puts(two.log, CO_KEY, mark)[0].status === 200
      && same(await getKey(CO_KEY), [TWO()[1]]), JSON.stringify(names(await getKey(CO_KEY))));
    await p2.keyboard.press('Escape');
    mark = two.log.length;
    await p2.fill('#ciTruckRate', '160');
    await until(() => puts(two.log, RATES_KEY, mark).some(e => e.status !== null), 8000);
    rates = await getKey(RATES_KEY);
    assert('and a rate change is saved, the other rates as stored', puts(two.log, RATES_KEY, mark).length === 1
      && rates && Number(rates.truck) === 160 && same(otherRates(rates, 'truck'), otherRates(RATES(), 'truck')), JSON.stringify(rates));
    assert('the page shows no save error', (await banner(p2)) === '', await banner(p2));
    assert('no page errors', two.errors.length === 0, two.errors.join(' | '));
    await two.ctx.close();

    // ── Another user's companies: the server refuses, the page reads again ──
    console.log('\n[the page loaded 2 companies; another user stored 10 more]');
    await cleanUp();
    await putKey(CO_KEY, TWO());
    await putKey(RATES_KEY, RATES());
    const three = await openPage();
    const p3 = three.page;
    await manageLists(three);
    assert('(control) Manage Lists shows the 2 stored', same(await listShown(p3), ['Alpha Energy', 'Beta Gas']), (await listShown(p3)).join(', '));
    const TWELVE = TWO().concat(TEN());
    await putKey(CO_KEY, TWELVE);
    mark = three.log.length;
    await addCompany(three, 'Nu Logistics');
    await until(() => puts(three.log, CO_KEY, mark).some(e => e.status !== null), 8000);
    await until(async () => (await listShown(p3)).length === 12, 8000);
    // Read now: the form clears its own note 2.5 seconds after an add.
    const noteAfter = await p3.textContent('#coFormResult');
    await sleep(3000);
    const refused = puts(three.log, CO_KEY, mark);
    const detail = refused[0] && refused[0].answer && refused[0].answer.detail;
    assert('adding a company is refused by the server (409, as a wipe)', refused.length >= 1 && refused[0].status === 409 && Boolean(refused[0].answer && refused[0].answer.wipe),
      JSON.stringify(refused.map(e => [e.status, e.answer])));
    assert('  the page shows the server\'s words as they are, without saying the change was kept',
      Boolean(detail) && (await banner(p3)) === '⚠ ' + detail && !/kept locally/i.test(await banner(p3)), await banner(p3));
    assert('  it does not send it again', refused.length === 1, refused.length + ' saves');
    assert('  it reads the list again', three.log.slice(mark).some(e => e.m === 'GET' && e.key === CO_KEY && e.status === 200));
    assert('  and shows the 12 stored, not saying the company was added',
      same(await listShown(p3), names(TWELVE)) && !/added/.test(noteAfter), `${(await listShown(p3)).join(', ')} / ${noteAfter}`);
    assert('  which are as the other user left them', same(await getKey(CO_KEY), TWELVE), JSON.stringify(names(await getKey(CO_KEY))));

    // ── Ordinary changes with the lists loaded ──────────────────────────────
    console.log('\n[ordinary changes with the lists loaded]');
    await hideBanner(p3);
    mark = three.log.length;
    await addCompany(three, 'Omicron Rail');
    await until(() => puts(three.log, CO_KEY, mark).some(e => e.status !== null), 8000);
    assert('adding a company is saved, over the 12 it read', puts(three.log, CO_KEY, mark).length === 1 && puts(three.log, CO_KEY, mark)[0].status === 200
      && same(names(await getKey(CO_KEY)), names(TWELVE).concat('Omicron Rail')), JSON.stringify(names(await getKey(CO_KEY))));
    mark = three.log.length;
    if (await companyButton(three, 'Beta Gas', '.btn-co-edit')) {
      await p3.fill('#coNameInput', 'Beta Gas LLC');
      await p3.click('.btn-save-co');
    }
    await until(() => puts(three.log, CO_KEY, mark).some(e => e.status !== null), 8000);
    let stored = await getKey(CO_KEY);
    assert('editing one is saved', puts(three.log, CO_KEY, mark).length === 1 && puts(three.log, CO_KEY, mark)[0].status === 200
      && ((stored || []).find(c => c.id === 'co-beta') || {}).name === 'Beta Gas LLC' && (stored || []).length === 13, JSON.stringify(names(stored)));
    mark = three.log.length;
    await companyButton(three, 'Alpha Energy', '.btn-co-del');
    await until(() => puts(three.log, CO_KEY, mark).some(e => e.status !== null), 8000);
    stored = await getKey(CO_KEY);
    assert('removing one is saved', puts(three.log, CO_KEY, mark).length === 1 && puts(three.log, CO_KEY, mark)[0].status === 200
      && !(stored || []).some(c => c.id === 'co-alpha') && (stored || []).length === 12, JSON.stringify(names(stored)));
    await p3.keyboard.press('Escape');
    await companyInfo(three);
    mark = three.log.length;
    await p3.fill('#ciLaborRate', '127');
    await until(() => puts(three.log, RATES_KEY, mark).some(e => e.status !== null), 8000);
    rates = await getKey(RATES_KEY);
    assert('a rate change is saved, the other rates as stored', puts(three.log, RATES_KEY, mark).length === 1
      && rates && Number(rates.labor) === 127 && same(otherRates(rates, 'labor'), otherRates(RATES(), 'labor')), JSON.stringify(rates));
    assert('the page shows no save error', (await banner(p3)) === '', await banner(p3));
    assert('no page errors', three.errors.length === 0, three.errors.join(' | '));
    await three.ctx.close();

    // ── The read after a refused save fails ─────────────────────────────────
    console.log('\n[the page loaded 2 companies; another user stored 10 more; the read after the refused add fails]');
    await cleanUp();
    await putKey(CO_KEY, TWO());
    await putKey(RATES_KEY, RATES());
    const four = await openPage();
    const p4 = four.page;
    await manageLists(four);
    assert('(control) Manage Lists shows the 2 stored', same(await listShown(p4), ['Alpha Energy', 'Beta Gas']), (await listShown(p4)).join(', '));
    await putKey(CO_KEY, TWELVE);
    four.ctl.fail.add(CO_KEY);
    mark = four.log.length;
    await addCompany(four, 'Nu Logistics');
    const readFailed = () => four.log.slice(mark).some(e => e.m === 'GET' && e.key === CO_KEY && e.status === 503);
    await until(() => puts(four.log, CO_KEY, mark).some(e => e.status !== null) && readFailed(), 8000);
    const refusedAdd = puts(four.log, CO_KEY, mark);
    assert('(control) the add is refused by the server (409, as a wipe), and the read after it fails',
      refusedAdd.length === 1 && refusedAdd[0].status === 409 && Boolean(refusedAdd[0].answer && refusedAdd[0].answer.wipe) && readFailed(),
      JSON.stringify(four.log.slice(mark).map(e => [e.m, e.key, e.status])));
    await sleep(500);
    mark = four.log.length;
    const removed = await companyButton(four, 'Nu Logistics', '.btn-co-del');
    await sleep(1500);
    assert('removing the refused company, still shown, sends nothing', removed && puts(four.log, CO_KEY, mark).length === 0,
      `${removed ? 'Remove clicked' : 'no Remove shown'}: ${JSON.stringify(puts(four.log, CO_KEY, mark).map(e => [e.status, names(e.value)]))}`);
    assert('  the page says the companies have not loaded, without saying the change was kept',
      CO_NOT_LOADED.test(await banner(p4)) && !/kept locally/i.test(await banner(p4)), await banner(p4));
    assert('  and the 12 stored are as the other user left them', same(await getKey(CO_KEY), TWELVE), JSON.stringify(names(await getKey(CO_KEY))));
    four.ctl.fail.clear();
    // The page reads again 2, 5, 15 and 30 seconds apart.
    const all12 = await until(async () => (await listShown(p4)).length === 12, 40000);
    assert('once a read works, Manage Lists, left open, shows the 12', all12 && same(await listShown(p4), names(TWELVE)), (await listShown(p4)).join(', ') || await listText(p4));
    assert('  the banner saying they had not loaded is gone', await until(async () => (await banner(p4)) === '', 3000), await banner(p4));
    assert('  and nothing was erased', same(await getKey(CO_KEY), TWELVE), JSON.stringify(names(await getKey(CO_KEY))));
    mark = four.log.length;
    await addCompany(four, 'Nu Logistics');
    await until(() => puts(four.log, CO_KEY, mark).some(e => e.status !== null), 8000);
    assert('the add, made again, is saved, the 12 kept', puts(four.log, CO_KEY, mark).length === 1 && puts(four.log, CO_KEY, mark)[0].status === 200
      && same(names(await getKey(CO_KEY)), names(TWELVE).concat('Nu Logistics')), JSON.stringify(names(await getKey(CO_KEY))));
    assert('the page shows no save error', (await banner(p4)) === '', await banner(p4));
    assert('no page errors', four.errors.length === 0, four.errors.join(' | '));
    await four.ctx.close();
  } finally {
    await cleanUp().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
