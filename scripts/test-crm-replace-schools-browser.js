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
 *       again with the read answered, it is made.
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
  const errors = [], log = [], ctl = { fail: new Set() };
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
      const rqH = Object.assign({}, rq.headers());
      e.status = await new Promise(resolve => {
        let body = {};
        try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
        const vreq = { method: m, query: { ...q, key }, headers: rqH, body };
        const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
          json(o) { e.body = o; resolve(this.statusCode); return this; }, end() { resolve(this.statusCode); return this; } };
        Promise.resolve(H.data(vreq, vres)).catch(err => { vres.statusCode = 500; e.body = { error: err.message }; resolve(500); });
      });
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
      // Tried again with the read answered: made.
      o.ctl.fail.delete(KEY);
      await o.page.evaluate(() => { document.getElementById('save-error-banner').style.display = 'none'; });
      from = o.log.length;
      await importReplace(o, FILE);
      await until(() => putsOf(o, from).some(e => e.status), 8000);
      await sleep(300);
      const sent = putsOf(o, from);
      const st = await getKey(KEY) || [];
      assert('tried again with the read answered: saved (200), forced, the file\'s 2 companies and the 9 schools stored',
        sent.length === 1 && sent[0].status === 200 && sent[0].force && sameSet(idsOf(st.filter(isSchool)), NINE)
          && sameSet(st.filter(c => !isSchool(c)).map(c => c.company_name), ['New Co A', 'New Co B']), brief(sent) + ' ' + JSON.stringify(idsOf(st)));
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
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
