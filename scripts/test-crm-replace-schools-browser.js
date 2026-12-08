#!/usr/bin/env node
'use strict';
/**
 * Companies CSV "Replace all" on tracker.html (Turf) keeps the schools — they
 * share the companies list — and takes them from the list as stored, read
 * just before the import is saved, not from the page's copy. In a real
 * browser, over the real data handler and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-crm-replace-schools-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * The replace is saved marked (?force=1): the server does not weigh it
 * against what is stored. Kept from the page's copy, the schools a colleague
 * added after this page read the list were erased by it. Checked here:
 *
 *   (a) the page read 3 companies and 1 school; a colleague then stored 8 more
 *       schools; Replace all with a file of 2 companies stores those 2 and
 *       all 9 schools, and the page shows the same;
 *   (b) a school the file brings back that a colleague added meanwhile is
 *       merged into the stored one, not added a second time;
 *   (c) when that read fails nothing is saved, the page says the import was
 *       not made and to try again, and the stored list is as it was; tried
 *       again with the read answered, it is made, and the message goes.
 *
 * This tab's own saves of the schools on their way land first, then the list
 * is read: one not stored yet when it was read was erased by the replace.
 *
 *   (d) a school added here whose save is still on its way: the list is not
 *       read until that save has landed, and the school is kept;
 *   (e) one whose saves failed, and a school a colleague stored since:
 *       nothing of the import is made. The failed save is not sent again
 *       (sent whole, the page's older copy erased the colleague's school),
 *       and the school added here would not be in the import, which keeps
 *       the schools as read: the page says the import was not made, and to
 *       reload, make again any change that is not there, then import the
 *       file again. Reloaded and imported again, it is made, and the
 *       colleague's school is kept;
 *   (f) a school added here from a tab that is behind, its save on its way
 *       and then refused: nothing of the import is sent, and the page says
 *       the import was not made and that the school added here was not saved
 *       either, in the server's words (said still once the list shows: the
 *       read's own reason hid the refusal); the stored list is as it was;
 *       tried again, the import is made, every stored school kept, and the
 *       message goes;
 *   (g) a school edited here while the read was out (its save landed before
 *       the answer came back): the list is read again, and the edit kept;
 *   (h) as (e), with saves that never reached the server (the connection
 *       reset);
 *   (i) a school edited here whose saves failed: as (e);
 *   (j) a company edited here whose saves failed: as (e). Which change did
 *       not land is not known to the page;
 *   (k) a school added here, its saves landed, then a company's saves failed:
 *       as (e), and once reloaded the import keeps the school, once;
 *   (l) a school added here whose saves were stored, their answers lost: as
 *       (e), since the page cannot tell they were stored; once reloaded the
 *       import keeps the school, once;
 *   (m) a company's saves failed, and a colleague stored a school: as (e);
 *   (n) an import whose own save failed, asked for again: as (e); once
 *       reloaded it is made, and the school the file brings is stored once;
 *   (p) a school added here whose saves failed, then an edit whose save
 *       lands, carrying it: the import is made, and keeps the school, once;
 *   (q) a school added here whose saves failed, then an edit from this tab,
 *       which is behind, refused as a wipe: the list read again over the
 *       page drops the school too, and the refusal does not count as a save
 *       that landed: as (e). The import used to be made without the school,
 *       and nothing said so;
 *   (r) as (q), and the edit then made again, its save landing: as (e), since
 *       that save does not carry the school the list read again dropped;
 *   (s) a school added here whose saves failed, then a poll that reads the
 *       list over it, then an edit whose save lands: as (r). In both the
 *       import was made without the school, and nothing said so.
 *
 * After any of these the import used to be made, and the page then guessed
 * which change made here it had left out. It told people to make again a
 * school that was stored, which was then there twice, and said nothing of
 * some that were lost.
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
const CO = 'TESTU1FJACRM';
const KEY = 'fct_crm_companies';

const pool = new Pool({ connectionString: URL_, max: 4 });
// Neon's tagged template, and its sql(text, params) form.
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const USERS = {
  office: { userId: 1, username: 'office', name: 'office user', companyCode: CO, role: 'admin', isPlatformAdmin: false,
            divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin' }, allowedDivisions: ['turf', 'paving', 'kiewit'] },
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
const H = { data: require(path.join(ROOT, 'api/data/[key].js')) };

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined && detail !== '' ? '  — ' + String(detail).slice(0, 400) : ''}`); }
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

const server = http.createServer((rq, res) => {
  const f = path.join(ROOT, decodeURIComponent(rq.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});

const cleanUp = () => pool.query('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
const putKey = (key, value) => pool.query(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await pool.query('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.rows.length ? r.rows[0].value : undefined; };
const idsOf = v => (Array.isArray(v) ? v.map(x => x && x.id) : []);
const sorted = a => [...a].sort();
const sameSet = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

const COMPANY = (id, name, type) => ({ id, tag: '', lead_contact: '', company_name: name, contact_type: type || 'Contractor',
  work_phone: '', email_domain: '', work_website: '', address: '', city: 'Erie', state: 'PA', zip: '', field_type: '', field_size: '',
  personal_interest: '', turf_product: '' });
const SCHOOL = (id, name) => COMPANY(id, name, 'High School');
const isSchool = c => /school|college|universit|academy|\bhs\b/i.test(String((c && c.contact_type) || ''));
// What the page read: 3 companies and 1 school.
const READ = [COMPANY('C1', 'Co 1'), COMPANY('C2', 'Co 2'), COMPANY('C3', 'Co 3'), SCHOOL('S1', 'Allegany High School')];
// The 8 schools a colleague stored after that.
const ADDED = ['Bradford', 'Cambridge', 'Corry', 'Fairview', 'Girard', 'Harbor Creek', 'McDowell', 'Northwestern']
  .map((n, i) => SCHOOL('S' + (i + 2), n + ' High School'));
const NINE = ['S1', ...idsOf(ADDED)];
const FILE = 'company_name,contact_type,city,state\nNew Co A,Contractor,Erie,PA\nNew Co B,Contractor,Erie,PA\n';

let browser = null, BASE = '';
const OPEN = [];
/** One scenario: one that throws (a control a build has not got) is a failure, and the next one runs. */
async function section(name, fn) {
  try { await fn(); }
  catch (err) { assert(`${name}: the checks ran to the end`, false, String((err && err.message) || err).split('\n')[0]); }
  finally { while (OPEN.length) await OPEN.pop().close().catch(() => {}); }
}
/**
 * tracker.html opened for Turf. `ctl.fail`: the keys whose reads are answered
 * 503, as a server that could not read them answers. Every request to
 * /api/data is logged: method, key, whether it was marked ?force=1, the ids
 * a PUT carried, and the answer.
 */
async function openPage() {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' });
  OPEN.push(ctx);
  const page = await ctx.newPage();
  const errors = [], log = [], ctl = { fail: new Set(), failPuts: 0, dropPuts: 0, loseAnswers: 0, holdPut: null, holdGetAnswer: null };
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ t, user }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', 'turf');
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // No polls: what the page holds is what it read as it loaded.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: 'office', user: USERS.office });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const q = Object.fromEntries(url.searchParams);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      const e = { m, key, force: url.searchParams.get('force') === '1', at: Date.now() };
      if (m === 'PUT') {
        try { e.ids = idsOf(JSON.parse(rq.postData() || '{}').value); } catch { /* not JSON */ }
      }
      log.push(e);
      if (m === 'GET' && ctl.fail.has(key)) { e.status = 503; return json({ error: 'Service unavailable' }, 503); }
      // The next saves of the list answered 500, as a server that failed.
      if (m === 'PUT' && key === KEY && ctl.failPuts > 0) { ctl.failPuts--; e.status = 500; return json({ error: 'Server error' }, 500); }
      // The next saves of the list never reach the server: the connection reset.
      if (m === 'PUT' && key === KEY && ctl.dropPuts > 0) { ctl.dropPuts--; e.status = 'dropped'; return route.abort('connectionreset').catch(() => {}); }
      // The next save of the list held before it reaches the server.
      if (m === 'PUT' && key === KEY && ctl.holdPut) { const h = ctl.holdPut; ctl.holdPut = null; e.held = true; await h; }
      const rqH = Object.assign({}, rq.headers());
      e.status = await new Promise(resolve => {
        let body = {};
        try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
        const vreq = { method: m, query: { ...q, key }, headers: rqH, body };
        const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
          json(o) { e.body = o; resolve(this.statusCode); return this; }, end() { resolve(this.statusCode); return this; } };
        Promise.resolve(H.data(vreq, vres)).catch(err => { vres.statusCode = 500; e.body = { error: err.message }; resolve(500); });
      });
      // The next saves of the list stored, and their answers lost on the way back.
      if (m === 'PUT' && key === KEY && ctl.loseAnswers > 0) { ctl.loseAnswers--; e.lost = true; return route.abort('connectionreset').catch(() => {}); }
      // The next read of the list answered by the server, and its answer held
      // on the way back: what it carries is the list as it stood when it was read.
      if (m === 'GET' && key === KEY && ctl.holdGetAnswer) { const h = ctl.holdGetAnswer; ctl.holdGetAnswer = null; e.heldAnswer = true; await h; }
      route.fulfill({ status: e.status, contentType: 'application/json', body: JSON.stringify(e.body === undefined ? null : e.body) }).catch(() => {});
      return;
    }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    if (p === '/api/trucking') return json(m === 'GET' ? { truckingEntries: [] } : { ok: true });
    return json({});
  });
  await page.goto(BASE + '/tracker.html');
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded, null, { timeout: 30000 });
  await quiet(log);
  await page.click('.tab-btn[data-tab="crm"]');
  await page.click('.crm-sub-btn[data-crm-tab="companies"]');
  await sleep(200);
  return { ctx, page, errors, log, ctl };
}
// No request for 2 s: the load is in.
async function quiet(log, ms = 2000) {
  let last = -1;
  await until(async () => { const n = log.length; const done = n === last; last = n; if (!done) await sleep(ms); return done; }, 30000);
}
const putsOf = (o, from) => o.log.slice(from).filter(e => e.m === 'PUT' && e.key === KEY);
// The page's polls, run once as a tab coming back into view runs them: the
// list as stored, read and taken over the page. Nothing may hold the focus,
// or they stand down.
async function pollOnce(o) {
  const from = o.log.length;
  await o.page.evaluate(() => {
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await until(() => o.log.slice(from).some(e => e.m === 'GET' && e.key === KEY && e.status), 8000);
  await quiet(o.log, 1000);
}
const getsOf = (o, from) => o.log.slice(from).filter(e => e.m === 'GET' && e.key === KEY);
const brief = sent => JSON.stringify(sent.map(e => [e.status, (e.ids || []).length, e.force ? 'force' : '']));
const banner = o => o.page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || {}).textContent || '' : '';
});
const held = o => o.page.evaluate(() => (crmCompanies || []).map(c => ({ id: c.id, name: c.company_name, type: c.contact_type })));

async function importReplace(o, text) {
  const chooser = o.page.waitForEvent('filechooser', { timeout: 5000 });
  await o.page.click(`#crm-companies-root button[onclick="_crmTriggerUpload('companies')"]`);
  const fc = await chooser;
  await fc.setFiles({ name: 'companies.csv', mimeType: 'text/csv', buffer: Buffer.from(text) });
  await o.page.waitForSelector('#crm-upload-modal', { timeout: 5000 });
  await o.page.check('#crm-upload-modal input[name="crm-import-mode"][value="replace"]');
  await o.page.click('#crm-upload-modal button.btn-green');
}
// The page read READ; a colleague has since stored the 8 more schools.
async function readThenColleague() {
  await cleanUp();
  await putKey(KEY, READ);
  const o = await openPage();
  const h = await held(o);
  assert('(control) the page read 3 companies and 1 school', sameSet(h.map(c => c.id), idsOf(READ)), JSON.stringify(h.map(c => c.id)));
  await putKey(KEY, [...READ, ...ADDED]);
  return o;
}
const READ_FAILED = '⚠ The import was not made: the companies and schools could not be read from the server. Try again.';
const NOT_LOADED_YET = '⚠ The import was not made: the companies and schools have not loaded from the server. The page is reading them again: try again once they show.';
const KEPT_LOCALLY = '⚠ Changes could not be saved to the server. Your edits are kept locally.';
// The import not made: a save of a change made here had not landed.
const NOT_SAVED_FIRST = '⚠ The import was not made: a change made on this page has not been saved to the server. '
  + 'Reload the page, make again any change of yours that is not there, then import the file again.';
// The import stopped by a save of a change made here that the server refused:
// its words, after what was not made.
const REFUSED_IMPORT = detail => '⚠ The import was not made, and the change made here just before it was not saved: '
  + String(detail).replace(/^Not saved: /, '') + ' Then import the file again.';
function gate() { let open; const p = new Promise(r => { open = r; }); return { p, open }; }
// The page read READ. + Add School on the Schools tab, the name typed in, and
// back to Companies: the new school's id. The saves it sends (the add, the
// typing, the cell left) go as the route lets them.
async function addSchool(o, name) {
  await o.page.click('.crm-sub-btn[data-crm-tab="schools"]');
  await o.page.click('#crm-schools-root button[onclick="addCrmSchool()"]');
  const id = await o.page.evaluate(() => crmCompanies[0] && crmCompanies[0].id);
  await o.page.locator(`#crm-schools-root input[data-crm-id="${id}"][data-crm-field="company_name"]`).fill(name);
  await o.page.click('.crm-sub-btn[data-crm-tab="companies"]');
  return id;
}
async function freshPage() {
  await cleanUp();
  await putKey(KEY, READ);
  const o = await openPage();
  const h = await held(o);
  assert('(control) the page read 3 companies and 1 school', sameSet(h.map(c => c.id), idsOf(READ)), JSON.stringify(h.map(c => c.id)));
  return o;
}
const FILE_PLUS = (st, extra) => sameSet(st.filter(c => !isSchool(c)).map(c => c.company_name), ['New Co A', 'New Co B'])
  && sameSet(idsOf(st.filter(isSchool)), ['S1', ...extra]);
// The file with a school in it as well.
const FILE_SCHOOL = FILE + 'Corry Area High School,High School,Corry,PA\n';

// Replace all while a save of a change made here has not landed: nothing of
// the import is sent, the stored list is as it was, and the page says the
// import was not made, and to reload, make again any change that is not
// there, then import the file again.
async function importStopped(o, name, text = FILE) {
  const fromImport = o.log.length;
  const stored = JSON.stringify(await getKey(KEY));
  await importReplace(o, text);
  await until(async () => (await banner(o)) === NOT_SAVED_FIRST, 8000);
  await sleep(300);
  assert(`${name}: the import is not made: nothing of it is sent, and the stored list is as it was`,
    putsOf(o, fromImport).length === 0 && JSON.stringify(await getKey(KEY)) === stored, brief(putsOf(o, fromImport)));
  assert('  the page says so, and to reload, make again any change not there, then import the file again',
    (await banner(o)) === NOT_SAVED_FIRST, await banner(o));
}
// The page reloaded, and the file imported again: made, saved once (200,
// forced), and nothing said against it. What is stored after it.
async function reloadAndImport(name, text = FILE) {
  const o = await openPage();
  const fromImport = o.log.length;
  await importReplace(o, text);
  await until(() => putsOf(o, fromImport).some(e => e.force && e.status), 8000);
  await sleep(300);
  const sent = putsOf(o, fromImport);
  assert(`${name}, reloaded: the file imported again is made (200, forced), and no message shows`,
    sent.length === 1 && sent[0].status === 200 && sent[0].force && (await banner(o)) === '',
    brief(sent) + ' ' + await banner(o));
  assert('  no page errors after the reload', o.errors.length === 0, o.errors.join(' | '));
  return await getKey(KEY) || [];
}
// A company edited here whose saves all fail (500), the cell then left.
async function failCompanyEdit(o) {
  o.ctl.failPuts = 99;
  const from = o.log.length;
  const cell = o.page.locator('#crm-companies-root input[data-crm-id="C1"][data-crm-field="company_name"]');
  await cell.fill('Co 1 Renamed');
  await cell.blur();
  await quiet(o.log, 1000);
  o.ctl.failPuts = 0;
  assert('(control) the company edit\'s saves failed (500)', putsOf(o, from).length >= 1 && putsOf(o, from).every(e => e.status === 500),
    brief(putsOf(o, from)));
}
// Replace all with the file, on this page, made: the saves it sent.
async function importMade(o, text = FILE) {
  const fromImport = o.log.length;
  await importReplace(o, text);
  await until(() => putsOf(o, fromImport).some(e => e.force && e.status), 8000);
  await sleep(300);
  return putsOf(o, fromImport);
}

(async () => {
  const t0 = Date.now();
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    // ── (a) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: Replace all with 2 companies, after a colleague stored 8 more schools]');
    await section('(a)', async () => {
      const o = await readThenColleague();
      const from = o.log.length;
      await importReplace(o, FILE);
      await until(() => putsOf(o, from).some(e => e.status), 8000);
      await sleep(300);
      const sent = putsOf(o, from);
      assert('the companies were read again after the import was asked for (200)', getsOf(o, from).some(e => e.status === 200),
        JSON.stringify(getsOf(o, from).map(e => e.status)));
      assert('saved once (200), marked as a deliberate replace (?force=1)', sent.length === 1 && sent[0].status === 200 && sent[0].force, brief(sent));
      const st = await getKey(KEY) || [];
      const names = st.filter(c => !isSchool(c)).map(c => c.company_name);
      assert('  stored: the file\'s 2 companies, none of the 3 it replaced', sameSet(names, ['New Co A', 'New Co B']), JSON.stringify(names));
      assert('  and all 9 schools: the one the page read and the 8 the colleague stored', sameSet(idsOf(st.filter(isSchool)), NINE),
        JSON.stringify(idsOf(st.filter(isSchool))));
      assert('  11 stored in all', st.length === 11, String(st.length));
      const h = await held(o);
      assert('the page holds the same 11', sameSet(h.map(c => c.id), idsOf(st)), JSON.stringify(h.map(c => c.id)));
      assert('no save error shown', (await banner(o)) === '', await banner(o));
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
    });

    // ── (b) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: the file brings back one of the schools the colleague stored]');
    await section('(b)', async () => {
      const o = await readThenColleague();
      const from = o.log.length;
      await importReplace(o, FILE + 'Bradford High School,High School,Erie,PA\n');
      await until(() => putsOf(o, from).some(e => e.status), 8000);
      await sleep(300);
      const sent = putsOf(o, from);
      assert('saved once (200), marked as a deliberate replace', sent.length === 1 && sent[0].status === 200 && sent[0].force, brief(sent));
      const st = await getKey(KEY) || [];
      const bradford = st.filter(c => c.company_name === 'Bradford High School');
      assert('  it is merged into the stored one, not added again: one Bradford High School, the colleague\'s',
        bradford.length === 1 && bradford[0].id === 'S2', JSON.stringify(bradford.map(c => c.id)));
      assert('  and the 9 schools stored, beside the file\'s 2 companies', sameSet(idsOf(st.filter(isSchool)), NINE)
        && sameSet(st.filter(c => !isSchool(c)).map(c => c.company_name), ['New Co A', 'New Co B']), JSON.stringify(st.map(c => c.company_name)));
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
    });

    // ── (c) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: Replace all when the companies cannot be read just before]');
    await section('(c)', async () => {
      const o = await readThenColleague();
      const before = await getKey(KEY);
      o.ctl.fail.add(KEY);
      let from = o.log.length;
      await importReplace(o, FILE);
      await until(async () => (await banner(o)) !== '', 4000);
      await sleep(1500);
      assert('(control) the companies were read again, answered 503', getsOf(o, from).some(e => e.status === 503),
        JSON.stringify(getsOf(o, from).map(e => e.status)));
      assert('nothing of the list is sent', putsOf(o, from).length === 0, brief(putsOf(o, from)));
      assert('  the stored list is as it was: 3 companies and 9 schools', JSON.stringify(idsOf(await getKey(KEY))) === JSON.stringify(idsOf(before)),
        JSON.stringify(idsOf(await getKey(KEY))));
      const b = await banner(o);
      assert('  the page says the import was not made, and to try again (not that anything was kept)', b === READ_FAILED && !/kept/i.test(b), b || 'no message');
      const h = await held(o);
      assert('  and the page\'s list is as it was: no import on it', sameSet(h.map(c => c.id), idsOf(READ)), JSON.stringify(h.map(c => c.id)));
      // Tried again with the read answered, the message still up: made.
      o.ctl.fail.delete(KEY);
      from = o.log.length;
      await importReplace(o, FILE);
      await until(() => putsOf(o, from).some(e => e.status), 8000);
      await sleep(300);
      const sent = putsOf(o, from);
      const st = await getKey(KEY) || [];
      assert('tried again with the read answered: saved (200), forced, the file\'s 2 companies and the 9 schools stored',
        sent.length === 1 && sent[0].status === 200 && sent[0].force && sameSet(idsOf(st.filter(isSchool)), NINE)
          && sameSet(st.filter(c => !isSchool(c)).map(c => c.company_name), ['New Co A', 'New Co B']), brief(sent) + ' ' + JSON.stringify(idsOf(st)));
      assert('  the message that said the import was not made is gone', (await banner(o)) === '', await banner(o));
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
    });

    // ── (d) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: Replace all while the save of a school just added here is still on its way]');
    await section('(d)', async () => {
      const o = await freshPage();
      const hold = gate();
      o.ctl.holdPut = hold.p;
      const from = o.log.length;
      const id = await addSchool(o, 'Bradford Area HS');
      assert('(control) the school\'s save is out, held', await until(() => putsOf(o, from).some(e => e.held), 4000), brief(putsOf(o, from)));
      const fromImport = o.log.length;
      await importReplace(o, FILE);
      await sleep(1500);
      assert('the list is not read while this tab\'s save of it is out', getsOf(o, fromImport).length === 0,
        JSON.stringify(getsOf(o, fromImport).map(e => e.status)));
      hold.open();
      await until(() => putsOf(o, from).some(e => e.force && e.status), 8000);
      await sleep(300);
      const sent = putsOf(o, from);
      assert('the school\'s saves land (200), then the list is read (200), then the replace is saved (200, forced)',
        sent.length >= 2 && sent.slice(0, -1).every(e => e.status === 200 && !e.force) && sent[sent.length - 1].status === 200
          && sent[sent.length - 1].force && getsOf(o, fromImport).length === 1 && getsOf(o, fromImport)[0].status === 200,
        brief(sent) + ' reads ' + JSON.stringify(getsOf(o, fromImport).map(e => e.status)));
      const st = await getKey(KEY) || [];
      const school = st.find(c => c.id === id);
      assert('  stored: the file\'s 2 companies, Allegany and the school added here, by the name typed',
        FILE_PLUS(st, [id]) && school && school.company_name === 'Bradford Area HS', JSON.stringify(st.map(c => c.company_name)));
      const h = await held(o);
      assert('  the page holds the same', sameSet(h.map(c => c.id), idsOf(st)), JSON.stringify(h.map(c => c.name)));
      assert('no save error shown', (await banner(o)) === '', await banner(o));
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
    });

    // ── (e) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: Replace all after the saves of a school added here failed, and a colleague stored a school]');
    await section('(e)', async () => {
      const o = await freshPage();
      o.ctl.failPuts = 99;
      const from = o.log.length;
      const id = await addSchool(o, 'Bradford Area HS');
      await quiet(o.log, 1000);
      o.ctl.failPuts = 0;
      assert('(control) the school\'s saves failed (500), and the page says the edits are kept here',
        putsOf(o, from).length >= 1 && putsOf(o, from).every(e => e.status === 500) && (await banner(o)) === KEPT_LOCALLY,
        brief(putsOf(o, from)) + ' ' + await banner(o));
      assert('(control) the school is not stored', !(await getKey(KEY) || []).some(c => c.id === id));
      await putKey(KEY, [...READ, SCHOOL('SD', 'Dansville Central School')]);
      await importStopped(o, '(e)');
      assert('  the failed save is not sent again: the colleague\'s school is kept', (await getKey(KEY) || []).some(c => c.id === 'SD'));
      assert('  the page still holds the school added here', (await held(o)).some(c => c.id === id), JSON.stringify((await held(o)).map(c => c.name)));
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
      const st = await reloadAndImport('(e)');
      assert('  stored: the file\'s 2 companies, Allegany and the colleague\'s school', FILE_PLUS(st, ['SD']),
        JSON.stringify(st.map(c => c.company_name)));
    });

    // ── (f) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: Replace all while a save of a school added here, from a tab that is behind, is on its way and then refused]');
    await section('(f)', async () => {
      const o = await readThenColleague();
      const hold = gate();
      o.ctl.holdPut = hold.p;
      const from = o.log.length;
      await addSchool(o, 'Bradford Area HS');
      assert('(control) the school\'s save is out, held', await until(() => putsOf(o, from).some(e => e.held), 4000), brief(putsOf(o, from)));
      let fromImport = o.log.length;
      await importReplace(o, FILE);
      await sleep(1000);
      hold.open();
      await until(async () => /^⚠ The import was not made/.test(await banner(o)), 6000);
      await sleep(300);
      let sent = putsOf(o, from);
      assert('(control) that save is refused (409): it would have erased the 8 schools the colleague stored',
        sent.length >= 1 && sent[0].status === 409 && sent.every(e => !e.force), brief(sent));
      const refusedWith = REFUSED_IMPORT(sent[0] && sent[0].body && sent[0].body.detail);
      assert('nothing of the import is sent', putsOf(o, fromImport).every(e => !e.force), brief(putsOf(o, fromImport)));
      const b = await banner(o);
      assert('  the page says the import was not made, and that the school added here was not saved either, in the server\'s words',
        b === refusedWith && b !== NOT_LOADED_YET, b || 'no message');
      assert('  the stored list is as the colleague left it', sameSet(idsOf(await getKey(KEY)), [...idsOf(READ), ...idsOf(ADDED)]),
        JSON.stringify(idsOf(await getKey(KEY))));
      assert('  the page reads the list again', await until(async () => (await held(o)).length === 12, 8000), JSON.stringify((await held(o)).map(c => c.id)));
      await sleep(500);
      assert('  … and still says so once it shows', (await banner(o)) === refusedWith, await banner(o) || 'no message');
      // Tried again: made, every stored school kept, the message gone.
      fromImport = o.log.length;
      await importReplace(o, FILE);
      await until(() => putsOf(o, fromImport).some(e => e.force && e.status), 8000);
      await sleep(300);
      sent = putsOf(o, fromImport);
      const st = await getKey(KEY) || [];
      assert('tried again: the replace is saved (200, forced), the nine schools kept',
        sent.length === 1 && sent[0].status === 200 && sent[0].force && FILE_PLUS(st, idsOf(ADDED)),
        brief(sent) + ' ' + JSON.stringify(st.map(c => c.company_name)));
      assert('  the message that said the import was not made is gone', (await banner(o)) === '', await banner(o));
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
    });

    // ── (g) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: a school edited here while Replace all reads the list]');
    await section('(g)', async () => {
      const o = await freshPage();
      const hold = gate();
      o.ctl.holdGetAnswer = hold.p;
      const fromImport = o.log.length;
      await importReplace(o, FILE);
      assert('(control) the list is read, its answer held', await until(() => getsOf(o, fromImport).some(e => e.heldAnswer), 4000));
      await o.page.click('.crm-sub-btn[data-crm-tab="schools"]');
      await o.page.locator('#crm-schools-root input[data-crm-id="S1"][data-crm-field="company_name"]').fill('Allegany-Limestone High School');
      await until(() => putsOf(o, fromImport).some(e => e.status === 200 && !e.force), 4000);
      assert('(control) the edit\'s save landed (200) before the read\'s answer came back',
        putsOf(o, fromImport).some(e => e.status === 200 && !e.force), brief(putsOf(o, fromImport)));
      hold.open();
      await until(() => putsOf(o, fromImport).some(e => e.force && e.status), 8000);
      await sleep(300);
      const reads = getsOf(o, fromImport);
      assert('the list is read again (200) after that answer', reads.length === 2 && reads[1].status === 200, JSON.stringify(reads.map(e => e.status)));
      const st = await getKey(KEY) || [];
      const s1 = st.find(c => c.id === 'S1');
      assert('  the replace is saved (200, forced) and keeps the school as edited here',
        FILE_PLUS(st, []) && s1 && s1.company_name === 'Allegany-Limestone High School', JSON.stringify(st.map(c => c.company_name)));
      assert('no save error shown', (await banner(o)) === '', await banner(o));
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
    });

    // ── (h) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: Replace all after the saves of a school added here never reached the server]');
    await section('(h)', async () => {
      const o = await freshPage();
      o.ctl.dropPuts = 99;
      const from = o.log.length;
      const id = await addSchool(o, 'Bradford Area HS');
      await quiet(o.log, 1000);
      o.ctl.dropPuts = 0;
      assert('(control) the school\'s saves never reached the server, and the page says the edits are kept here',
        putsOf(o, from).length >= 1 && putsOf(o, from).every(e => e.status === 'dropped') && (await banner(o)) === KEPT_LOCALLY,
        brief(putsOf(o, from)) + ' ' + await banner(o));
      await importStopped(o, '(h)');
      assert('  the page still holds the school added here', (await held(o)).some(c => c.id === id), JSON.stringify((await held(o)).map(c => c.name)));
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
      const st = await reloadAndImport('(h)');
      assert('  stored: the file\'s 2 companies and Allegany', FILE_PLUS(st, []), JSON.stringify(st.map(c => c.company_name)));
    });

    // ── (i) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: Replace all after the saves of a school edited here failed]');
    await section('(i)', async () => {
      const o = await freshPage();
      o.ctl.failPuts = 99;
      const from = o.log.length;
      await o.page.click('.crm-sub-btn[data-crm-tab="schools"]');
      await o.page.locator('#crm-schools-root input[data-crm-id="S1"][data-crm-field="company_name"]').fill('Allegany-Limestone High School');
      await o.page.click('.crm-sub-btn[data-crm-tab="companies"]');
      await quiet(o.log, 1000);
      o.ctl.failPuts = 0;
      assert('(control) the edit\'s saves failed (500), and the page says the edits are kept here',
        putsOf(o, from).length >= 1 && putsOf(o, from).every(e => e.status === 500) && (await banner(o)) === KEPT_LOCALLY,
        brief(putsOf(o, from)) + ' ' + await banner(o));
      await importStopped(o, '(i)');
      assert('  the page still holds the edit', (await held(o)).some(c => c.id === 'S1' && c.name === 'Allegany-Limestone High School'),
        JSON.stringify((await held(o)).map(c => c.name)));
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
      const st = await reloadAndImport('(i)');
      const s1 = st.find(c => c.id === 'S1');
      assert('  stored: the file\'s 2 companies and Allegany as stored', FILE_PLUS(st, []) && s1 && s1.company_name === 'Allegany High School',
        JSON.stringify(st.map(c => c.company_name)));
    });

    // ── (j) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: Replace all after the saves of a company edited here failed]');
    await section('(j)', async () => {
      const o = await freshPage();
      await failCompanyEdit(o);
      await importStopped(o, '(j)');
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
      const st = await reloadAndImport('(j)');
      assert('  stored: the file\'s 2 companies and Allegany', FILE_PLUS(st, []), JSON.stringify(st.map(c => c.company_name)));
    });

    // ── (k) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: a school added here and stored, then a company edit whose saves failed, then Replace all]');
    await section('(k)', async () => {
      const o = await freshPage();
      const from = o.log.length;
      const id = await addSchool(o, 'Bradford Area HS');
      await quiet(o.log, 1000);
      assert('(control) the school\'s saves landed (200), and it is stored', putsOf(o, from).length >= 1 && putsOf(o, from).every(e => e.status === 200)
        && (await getKey(KEY) || []).some(c => c.id === id && c.company_name === 'Bradford Area HS'), brief(putsOf(o, from)));
      await failCompanyEdit(o);
      await importStopped(o, '(k)');
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
      const st = await reloadAndImport('(k)');
      assert('  stored: the file\'s 2 companies, Allegany and the school added here, once',
        FILE_PLUS(st, [id]) && st.filter(c => c.id === id).length === 1, JSON.stringify(st.map(c => c.company_name)));
    });

    // ── (l) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: a school added here whose saves were stored, their answers lost, then Replace all]');
    await section('(l)', async () => {
      const o = await freshPage();
      o.ctl.loseAnswers = 99;
      const from = o.log.length;
      const id = await addSchool(o, 'Bradford Area HS');
      await quiet(o.log, 1000);
      o.ctl.loseAnswers = 0;
      assert('(control) the school\'s saves were stored and their answers lost, and the page says the edits are kept here',
        putsOf(o, from).length >= 1 && putsOf(o, from).every(e => e.lost) && (await getKey(KEY) || []).some(c => c.id === id)
          && (await banner(o)) === KEPT_LOCALLY, brief(putsOf(o, from)) + ' ' + await banner(o));
      await importStopped(o, '(l)');
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
      const st = await reloadAndImport('(l)');
      assert('  stored: the file\'s 2 companies, Allegany and the school added here, once',
        FILE_PLUS(st, [id]) && st.filter(c => c.id === id).length === 1, JSON.stringify(st.map(c => c.company_name)));
    });

    // ── (m) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: a company edit whose saves failed, a school a colleague stored since, then Replace all]');
    await section('(m)', async () => {
      const o = await freshPage();
      await failCompanyEdit(o);
      await putKey(KEY, [...READ, SCHOOL('SD', 'Dansville Central School')]);
      await importStopped(o, '(m)');
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
      const st = await reloadAndImport('(m)');
      assert('  stored: the file\'s 2 companies, Allegany and the colleague\'s school', FILE_PLUS(st, ['SD']),
        JSON.stringify(st.map(c => c.company_name)));
    });

    // ── (n) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: Replace all whose own save failed, asked for again]');
    await section('(n)', async () => {
      const o = await freshPage();
      o.ctl.failPuts = 1;
      const from = o.log.length;
      await importReplace(o, FILE_SCHOOL);
      await until(() => putsOf(o, from).some(e => e.force && e.status), 8000);
      await sleep(300);
      o.ctl.failPuts = 0;
      assert('(control) the import\'s save failed (500, forced), and nothing of it is stored',
        putsOf(o, from).length === 1 && putsOf(o, from)[0].status === 500 && putsOf(o, from)[0].force
          && sameSet(idsOf(await getKey(KEY)), idsOf(READ)), brief(putsOf(o, from)));
      await importStopped(o, '(n)', FILE_SCHOOL);
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
      const st = await reloadAndImport('(n)', FILE_SCHOOL);
      assert('  stored: the file\'s 2 companies and its school, once, and Allegany',
        sameSet(st.filter(c => !isSchool(c)).map(c => c.company_name), ['New Co A', 'New Co B'])
          && st.filter(c => c.company_name === 'Corry Area High School').length === 1 && st.some(c => c.id === 'S1') && st.length === 4,
        JSON.stringify(st.map(c => c.company_name)));
    });

    // ── (p) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: a school added here whose saves failed, then an edit whose save lands, then Replace all]');
    await section('(p)', async () => {
      const o = await freshPage();
      o.ctl.failPuts = 99;
      const id = await addSchool(o, 'Bradford Area HS');
      await quiet(o.log, 1000);
      o.ctl.failPuts = 0;
      const from = o.log.length;
      const cell = o.page.locator('#crm-companies-root input[data-crm-id="C2"][data-crm-field="company_name"]');
      await cell.fill('Co 2 Renamed');
      await cell.blur();
      await quiet(o.log, 1000);
      assert('(control) that edit\'s save landed (200), and carried the school added here',
        putsOf(o, from).length >= 1 && putsOf(o, from).every(e => e.status === 200) && (await getKey(KEY) || []).some(c => c.id === id),
        brief(putsOf(o, from)));
      const sent = await importMade(o);
      const st = await getKey(KEY) || [];
      assert('the import is made (200, forced), and keeps the school added here, once',
        sent.length === 1 && sent[0].status === 200 && sent[0].force && FILE_PLUS(st, [id]) && st.filter(c => c.id === id).length === 1,
        brief(sent) + ' ' + JSON.stringify(st.map(c => c.company_name)));
      assert('  nothing says the import was not made', !(await banner(o)).includes('The import was'), await banner(o));
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
    });

    // ── (q) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: a school added here whose saves failed, then an edit refused from a tab that is behind, then Replace all]');
    await section('(q)', async () => {
      const o = await readThenColleague();
      o.ctl.failPuts = 99;
      let from = o.log.length;
      const id = await addSchool(o, 'Bradford Area HS');
      await quiet(o.log, 1000);
      o.ctl.failPuts = 0;
      assert('(control) the school\'s saves failed (500)', putsOf(o, from).length >= 1 && putsOf(o, from).every(e => e.status === 500),
        brief(putsOf(o, from)));
      from = o.log.length;
      const cell = o.page.locator('#crm-companies-root input[data-crm-id="C2"][data-crm-field="company_name"]');
      await cell.fill('Co 2 Renamed');
      await cell.blur();
      await until(() => putsOf(o, from).some(e => e.status === 409), 6000);
      assert('(control) the edit\'s save is refused (409): it would have erased the 8 schools the colleague stored',
        putsOf(o, from).some(e => e.status === 409), brief(putsOf(o, from)));
      assert('(control) the page reads the list again: the 12 stored, without the school added here',
        await until(async () => (await held(o)).length === 12, 8000) && !(await held(o)).some(c => c.id === id),
        JSON.stringify((await held(o)).map(c => c.name)));
      await quiet(o.log, 1000);
      await importStopped(o, '(q)');
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
      const st = await reloadAndImport('(q)');
      assert('  stored: the file\'s 2 companies and the 9 schools', FILE_PLUS(st, idsOf(ADDED)), JSON.stringify(st.map(c => c.company_name)));
    });

    // ── (r) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: as (q), and the refused edit then made again, its save landing, then Replace all]');
    await section('(r)', async () => {
      const o = await readThenColleague();
      o.ctl.failPuts = 99;
      let from = o.log.length;
      const id = await addSchool(o, 'Bradford Area HS');
      await quiet(o.log, 1000);
      o.ctl.failPuts = 0;
      assert('(control) the school\'s saves failed (500)', putsOf(o, from).length >= 1 && putsOf(o, from).every(e => e.status === 500),
        brief(putsOf(o, from)));
      from = o.log.length;
      const cell = () => o.page.locator('#crm-companies-root input[data-crm-id="C2"][data-crm-field="company_name"]');
      await cell().fill('Co 2 Renamed');
      await cell().blur();
      await until(() => putsOf(o, from).some(e => e.status === 409), 6000);
      assert('(control) the edit\'s save is refused (409)', putsOf(o, from).some(e => e.status === 409), brief(putsOf(o, from)));
      assert('(control) the page reads the list again: the 12 stored, without the school added here',
        await until(async () => (await held(o)).length === 12, 8000) && !(await held(o)).some(c => c.id === id),
        JSON.stringify((await held(o)).map(c => c.name)));
      await quiet(o.log, 1000);
      from = o.log.length;
      await cell().fill('Co 2 Renamed');
      await cell().blur();
      await quiet(o.log, 1000);
      assert('(control) the edit made again: its save lands (200), and the school added here is not in it',
        putsOf(o, from).length >= 1 && putsOf(o, from).every(e => e.status === 200) && !(await getKey(KEY) || []).some(c => c.id === id)
          && (await getKey(KEY) || []).some(c => c.id === 'C2' && c.company_name === 'Co 2 Renamed'), brief(putsOf(o, from)));
      await importStopped(o, '(r)');
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
      const st = await reloadAndImport('(r)');
      assert('  stored: the file\'s 2 companies and the 9 schools', FILE_PLUS(st, idsOf(ADDED)), JSON.stringify(st.map(c => c.company_name)));
    });

    // ── (s) ───────────────────────────────────────────────────────────────────
    console.log('\n[tracker.html: a school added here whose saves failed, a poll, an edit whose save lands, then Replace all]');
    await section('(s)', async () => {
      const o = await freshPage();
      o.ctl.failPuts = 99;
      let from = o.log.length;
      const id = await addSchool(o, 'Bradford Area HS');
      await quiet(o.log, 1000);
      o.ctl.failPuts = 0;
      assert('(control) the school\'s saves failed (500)', putsOf(o, from).length >= 1 && putsOf(o, from).every(e => e.status === 500),
        brief(putsOf(o, from)));
      await pollOnce(o);
      assert('(control) the poll takes the list as stored over the page: the school added here is gone from it',
        sameSet((await held(o)).map(c => c.id), idsOf(READ)), JSON.stringify((await held(o)).map(c => c.name)));
      from = o.log.length;
      const cell = o.page.locator('#crm-companies-root input[data-crm-id="C2"][data-crm-field="company_name"]');
      await cell.fill('Co 2 Renamed');
      await cell.blur();
      await quiet(o.log, 1000);
      assert('(control) an edit made after: its save lands (200), and the school added here is not in it',
        putsOf(o, from).length >= 1 && putsOf(o, from).every(e => e.status === 200) && !(await getKey(KEY) || []).some(c => c.id === id),
        brief(putsOf(o, from)));
      await importStopped(o, '(s)');
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
      const st = await reloadAndImport('(s)');
      assert('  stored: the file\'s 2 companies and Allegany', FILE_PLUS(st, []), JSON.stringify(st.map(c => c.company_name)));
    });
  } finally {
    await cleanUp().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed  (${Math.round((Date.now() - t0) / 1000)} s)`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
