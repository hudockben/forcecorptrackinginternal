#!/usr/bin/env node
'use strict';
/**
 * The CRM lists when a read of them fails, in a real browser: tracker.html
 * (Turf: contacts, companies and schools, opportunities, fields, logged
 * touches, status changes) and paving.html (contacts, companies,
 * opportunities), over the real data handler and a real Postgres. Kiewit
 * (kiewit-pinetree.html) shows no CRM tab, but polls its three lists and
 * keeps Paving's code for them: those functions are called directly.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-crm-unloaded-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * Each list is saved whole, and its loader took a read that failed for an
 * empty list: the tab showed none, someone added one, and the page saved its
 * list of one over every entry stored. Checked here, list by list:
 *
 *   (a) its read fails as the page loads (answered 503): an ordinary add
 *       sends nothing of that list, the stored list is as it was, and the
 *       page says why — not that the change was kept — and reads it again;
 *   (b) a read then succeeds (the 60-second poll, or for the status log,
 *       which nothing polls, the page's own retry): the same add is saved,
 *       and the stored entries are kept. Nothing stored is a list too. A
 *       read that was out meanwhile and is answered late, with what was
 *       stored before that add, does not take the add off the page;
 *   (c) a deliberate replace — CSV "Replace all" — is sent marked
 *       (?force=1) and stored; an ordinary save is not marked: CSV "Append",
 *       and a "Log it" or a status change whose save ages most of the log
 *       out (the server does not count entries that old as stored);
 *   (d) a tab that read 2 entries, after another user stored 10 more: its
 *       add is refused by the server, the page shows the server's words
 *       without "kept locally", sends it once, and ends showing the 12;
 *   (e) with the list loaded, an ordinary add, edit and delete are saved.
 *
 * The polls are run by hand (a tab coming back into view runs them). The
 * status log is written by logCrmStatusChange, called here directly: the
 * stage and status pickers write the opportunity's field on `input`, before
 * the `change` handler reads the old value to log the move, so in a browser
 * they log nothing (that is not this suite's to change).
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
const CO = 'TESTU1CRMUNL';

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
// The same content whatever order its keys came back in (jsonb sorts them).
const stable = v => (v === null || typeof v !== 'object') ? JSON.stringify(v)
  : Array.isArray(v) ? '[' + v.map(stable).join(',') + ']'
  : '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
const same = (a, b) => stable(a) === stable(b);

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

// ── Entries ──────────────────────────────────────────────────────────────────
const ago = days => new Date(Date.now() - days * 864e5).toISOString();
const PERSON  = (id, name) => ({ id, tag: '', lead_contact: '', name, company: 'Acme Turf', work_email: '', title: '', contact_type: '',
  work_phone: '', work_website: '', address: '', city: '', state: '', zip: '', linkedin: '', personal_interest: '', turf_product: '', description: '' });
const COMPANY = (id, name, type) => ({ id, tag: '', lead_contact: '', company_name: name, contact_type: type || 'Contractor',
  work_phone: '', email_domain: '', work_website: '', address: '', city: 'Erie', state: 'PA', zip: '', field_type: '', field_size: '',
  personal_interest: '', turf_product: '' });
const OPP     = (id, name) => ({ id, tag: '', lead_contact: '', name, company: 'Acme Turf', stage: 'Prospecting', value: '1000',
  close_date: '', win_pct: '', status: 'Open', loss_reason: '', priority: '', source: '', personal_interest: '', turf_product: '', description: '' });
const FIELD   = (id, name) => ({ id, company_id: '', company_name: 'Acme Turf', field_name: name, field_type: 'Football', field_size: '',
  installed_year: '2015', turf_product: '', notes: '', osm_id: '', osm_lat: null, osm_lng: null });
const TOUCH   = (id, days) => ({ id, at: ago(days), person_id: 'P1', opp_id: '', company: 'Acme Turf', channel: 'Call', note: 'touch ' + id,
  next_step: '', next_step_date: '', by: 'office user' });
const MOVE    = (id, days) => ({ id, at: ago(days), opp_id: 'O1', opp_name: 'Opp O1', company: 'Acme Turf', field: 'Stage',
  from: 'Prospecting', to: 'Proposal', by: 'office user' });
const range = (prefix, n, make, start = 1) => Array.from({ length: n }, (_, i) => make(prefix + (start + i), `${prefix} ${start + i}`));

let browser = null, BASE = '';
// The pages open, closed when their section ends, however it ends.
const OPEN = [];
/** A page's checks: one that throws (an element a build has not got) is a failure, and the next section runs. */
async function section(name, fn) {
  try { await fn(); }
  catch (err) { assert(`${name}: the checks ran to the end`, false, String((err && err.message) || err).split('\n')[0]); }
  finally { while (OPEN.length) await OPEN.pop().close().catch(() => {}); }
}
/**
 * The page `file` opened for `division`. `ctl.fail`: the keys whose reads are
 * answered 503, as a server that could not read them answers; changed at any
 * time. Every request to /api/data is logged: method, key, whether it was
 * marked ?force=1, the entries a PUT carried and the answer.
 */
async function openPage(file, division, fail) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' });
  OPEN.push(ctx);
  const page = await ctx.newPage();
  const errors = [], log = [];
  // `ctl.holdNext(key)`: the next read of `key` is read from the server at
  // once and answered only on `.release()` — a slow answer, stale by then.
  const ctl = { fail: new Set(fail || []), hold: null };
  ctl.holdNext = key => {
    const h = { key, taken: false };
    h.gate = new Promise(r => { h.release = r; });
    ctl.hold = h;
    return h;
  };
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ t, user, division }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The polls are run by hand here.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: 'office', user: USERS.office, division });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const q = Object.fromEntries(url.searchParams);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      const e = { m, key, force: url.searchParams.get('force') === '1', at: Date.now() };
      if (m === 'PUT') {
        try { const v = JSON.parse(rq.postData() || '{}').value; e.ids = idsOf(v); e.n = Array.isArray(v) ? v.length : null; } catch { /* not JSON */ }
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
      const h = ctl.hold;
      if (m === 'GET' && h && h.key === key && !h.taken) { h.taken = true; await h.gate; }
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
  await page.goto(BASE + '/' + file);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded, null, { timeout: 30000 });
  await quiet(log);
  return { ctx, page, errors, log, ctl };
}
// No request for 2 s: the load is in.
async function quiet(log, ms = 2000) {
  let last = -1;
  await until(async () => { const n = log.length; const done = n === last; last = n; if (!done) await sleep(ms); return done; }, 30000);
}

const putsOf = (o, key, from = 0) => o.log.slice(from).filter(e => e.m === 'PUT' && e.key === key);
const getsOf = (o, key, from = 0) => o.log.slice(from).filter(e => e.m === 'GET' && e.key === key);
const clearBanner = o => o.page.evaluate(() => { const b = document.getElementById('save-error-banner'); if (b) b.style.display = 'none'; });
const banner = o => o.page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || {}).textContent || '' : '';
});
const rootText = (o, id) => o.page.evaluate(id => (document.getElementById(id) || {}).textContent || '', id).then(t => t.replace(/\s+/g, ' '));
// The rows a table shows, by the id its inputs carry.
const shownIds = (o, rootId, attr = 'data-crm-id') => o.page.evaluate(({ rootId, attr }) =>
  [...new Set([...document.querySelectorAll(`#${rootId} [${attr}]`)].map(el => el.getAttribute(attr)))], { rootId, attr }).catch(() => []);
async function crmTab(o, sub) {
  await o.page.click('.tab-btn[data-tab="crm"]');
  await o.page.click(`.crm-sub-btn[data-crm-tab="${sub}"]`);
  await sleep(200);
}
// A tab coming back into view runs the polls; nothing may hold the focus,
// or the CRM's stands down.
async function poll(o) {
  await o.page.evaluate(() => {
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    document.dispatchEvent(new Event('visibilitychange'));
  });
}
async function sentAfter(o, key, from, ms = 8000) {
  await until(() => putsOf(o, key, from).some(e => e.status), ms);
  await sleep(150);
  return putsOf(o, key, from);
}
const brief = sent => JSON.stringify(sent.map(e => [e.status, e.n, e.force ? 'force' : '']));

/** (a): the action sends nothing of `key`, leaves what is stored, and the page says why. */
async function refusedUnloaded(o, { key, noun, label, act }) {
  const before = await getKey(key);
  await clearBanner(o);
  const from = o.log.length;
  await act();
  await sleep(900);
  const sent = putsOf(o, key, from);
  assert(`${label}: nothing of the list is sent`, sent.length === 0, brief(sent));
  assert('  the stored list is as it was', same(await getKey(key), before), JSON.stringify(idsOf(await getKey(key))));
  const b = await banner(o);
  assert(`  and the page says why: the ${noun} have not loaded, so it was not saved — not that it was kept`,
    b.includes(`The ${noun} have not loaded from the server, so that change was not saved`) && !/kept locally/i.test(b), b || 'no message');
}

/** (b), (c), (e): the action's save of `key` is answered 200, marked or not as `forced`, and `check` holds of what is stored. */
async function saved(o, { key, label, act, forced = false, check, detail }) {
  await clearBanner(o);
  const from = o.log.length;
  await act();
  const sent = await sentAfter(o, key, from);
  assert(`${label}: saved`, sent.length >= 1 && sent.every(e => e.status === 200), brief(sent));
  assert(forced ? '  marked as a deliberate replace (?force=1)' : '  not marked as a replace',
    sent.length >= 1 && sent.every(e => e.force === forced), brief(sent));
  const st = await getKey(key);
  if (check) assert('  ' + detail, check(st), JSON.stringify(idsOf(st)));
  assert('  no save error shown', (await banner(o)) === '', await banner(o));
  return st;
}

/** (d): the add is refused by the server, said in its words, sent once, and the page shows the 12 stored. */
async function refusedStale(o, { key, noun, label, act, onPage, shown }) {
  await clearBanner(o);
  const from = o.log.length;
  await act();
  const sent = await sentAfter(o, key, from);
  await until(async () => (await banner(o)) !== '', 4000);
  assert(`${label}: refused by the server (409)`, sent.length === 1 && sent[0].status === 409, brief(sent));
  const b = await banner(o);
  assert(`  the page shows the server's words: it would have erased the 10 ${noun} this page does not have, reload`,
    b.includes(`Not saved: it would have erased 10 saved ${noun} that this page does not have`) && b.includes('Reload the page, then make the change again.'), b || 'no message');
  assert('  without saying the change was kept', b !== '' && !/kept locally/i.test(b), b);
  await until(async () => (await o.page.evaluate(onPage)) === 12, 6000);
  await sleep(1500);
  assert('  sent once: not again on its own', putsOf(o, key, from).length === 1, brief(putsOf(o, key, from)));
  const st = await getKey(key);
  assert('  the 12 stored are still stored', Array.isArray(st) && st.length === 12, JSON.stringify(idsOf(st)));
  const n = await o.page.evaluate(onPage).catch(() => null);
  const rows = shown ? (await shown()).length : n;
  assert('  and the page, having read the list again, shows the 12', n === 12 && rows === 12, `holds ${n}, shows ${rows}`);
}

async function openTouch(o, personId) {
  await o.page.click(`#crm-people-root button[onclick="openCrmTouch('person','${personId}')"]`);
  await o.page.waitForSelector('#crm-touch-overlay.open #crm-touch-note', { timeout: 5000 });
  await o.page.fill('#crm-touch-note', 'Called about the football field');
}
async function logTouch(o, personId) {
  await openTouch(o, personId);
  await o.page.click('#crm-touch-overlay button.btn-green');
}
const touchOpen = o => o.page.evaluate(() => document.getElementById('crm-touch-overlay').classList.contains('open'));
const statusMove = (o, oppId, field, from, to) => o.page.evaluate(({ oppId, field, from, to }) => {
  const opp = (crmOpportunities || []).find(x => x.id === oppId) || { id: oppId, name: 'Opp ' + oppId, company: 'Acme Turf' };
  logCrmStatusChange(opp, field, from, to);
}, { oppId, field, from, to });

async function importCsv(o, rootId, type, text, mode) {
  const chooser = o.page.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null);
  await o.page.click(`#${rootId} button[onclick="_crmTriggerUpload('${type}')"]`);
  const fc = await chooser;
  if (!fc) return false;
  await fc.setFiles({ name: `${type}.csv`, mimeType: 'text/csv', buffer: Buffer.from(text) });
  await o.page.waitForSelector('#crm-upload-modal', { timeout: 5000 });
  if (mode === 'replace') await o.page.check('#crm-upload-modal input[name="crm-import-mode"][value="replace"]');
  await o.page.click('#crm-upload-modal button.btn-green');
  return true;
}
const namesOf = (v, f) => (Array.isArray(v) ? v.map(x => x && x[f]) : []);

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const t0 = Date.now();
  const lap = what => console.log(`    (${what}: ${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  try {
    // ══ Turf: every CRM list's read fails as the page loads ══════════════════
    await section('Turf, reads failing', async () => {
      console.log('\n[Turf: the CRM lists\' reads fail as the page loads]');
      await cleanUp();
      const T = {
        people: range('P', 3, PERSON),
        companies: [...range('C', 3, COMPANY), COMPANY('S1', 'Allegany High School', 'High School')],
        opportunities: range('O', 3, OPP),
        fields: range('F', 3, FIELD),
        touches: ['T1', 'T2', 'T3'].map(id => TOUCH(id, 10)),
        statusLog: ['L1', 'L2', 'L3'].map(id => MOVE(id, 10)),
      };
      await putKey('fct_crm_people', T.people);
      await putKey('fct_crm_companies', T.companies);
      await putKey('fct_crm_opportunities', T.opportunities);
      await putKey('fct_crm_fields', T.fields);
      await putKey('fct_crm_touches', T.touches);
      await putKey('fct_crm_status_log', T.statusLog);
      const TK = ['fct_crm_people', 'fct_crm_companies', 'fct_crm_opportunities', 'fct_crm_fields', 'fct_crm_touches', 'fct_crm_status_log'];
      const t1 = await openPage('tracker.html', 'turf', TK);
      lap('loaded');

      // The status log first. Nothing polls it: its read is answered from here
      // on, and the page's own retry is what loads it (checked last).
      await refusedUnloaded(t1, { key: 'fct_crm_status_log', noun: 'status changes', label: '(a) a stage change logged',
        act: () => statusMove(t1, 'O1', 'stage', 'Prospecting', 'Proposal') });
      t1.ctl.fail.delete('fct_crm_status_log');

      await crmTab(t1, 'people');
      assert('the People tab says the contacts have not loaded — not "No contacts yet"',
        /contacts have not loaded from the server yet/.test(await rootText(t1, 'crm-people-root')) && !/No contacts yet/.test(await rootText(t1, 'crm-people-root')),
        (await rootText(t1, 'crm-people-root')).slice(0, 200));
      await refusedUnloaded(t1, { key: 'fct_crm_people', noun: 'contacts', label: '(a) + Add Person',
        act: () => t1.page.click('#crm-people-root button[onclick="addCrmPerson()"]') });
      const chooser = t1.page.waitForEvent('filechooser', { timeout: 1500 }).catch(() => null);
      await t1.page.click('#crm-people-root button[onclick="_crmTriggerUpload(\'people\')"]');
      assert('(a) Upload CSV on People opens no file chooser while they have not loaded', (await chooser) === null);

      await crmTab(t1, 'companies');
      assert('the Companies tab says they have not loaded',
        /companies and schools have not loaded from the server yet/.test(await rootText(t1, 'crm-companies-root')), (await rootText(t1, 'crm-companies-root')).slice(0, 200));
      await refusedUnloaded(t1, { key: 'fct_crm_companies', noun: 'companies and schools', label: '(a) + Add Company',
        act: () => t1.page.click('#crm-companies-root button[onclick="addCrmCompany()"]') });
      await crmTab(t1, 'schools');
      await refusedUnloaded(t1, { key: 'fct_crm_companies', noun: 'companies and schools', label: '(a) + Add School',
        act: () => t1.page.click('#crm-schools-root button[onclick="addCrmSchool()"]') });
      await crmTab(t1, 'companies');
      await t1.page.evaluate(() => _crmOrgSetView('companies', 'fields'));
      assert('the Fields view says they have not loaded',
        /fields have not loaded from the server yet/.test(await rootText(t1, 'crm-companies-root')), (await rootText(t1, 'crm-companies-root')).slice(0, 200));
      await refusedUnloaded(t1, { key: 'fct_crm_fields', noun: 'fields', label: '(a) + Add Field',
        act: () => t1.page.click('#crm-companies-root button[onclick="addCrmField(\'\', \'companies\')"]') });
      await t1.page.evaluate(() => _crmOrgSetView('companies', 'companies'));
      await crmTab(t1, 'opportunities');
      assert('the Opportunities tab says they have not loaded',
        /opportunities have not loaded from the server yet/.test(await rootText(t1, 'crm-opportunities-root')), (await rootText(t1, 'crm-opportunities-root')).slice(0, 200));
      await refusedUnloaded(t1, { key: 'fct_crm_opportunities', noun: 'opportunities', label: '(a) + Add Opportunity',
        act: () => t1.page.click('#crm-opportunities-root button[onclick="addCrmOpportunity()"]') });
      // Lucius files a field as a company and a field, two lists saved whole.
      {
        await clearBanner(t1);
        const from = t1.log.length;
        await t1.page.evaluate(() => {
          _luciusAllFields = [{ id: 'lf1', name: 'Test Stadium', sport: 'soccer', osmType: 'way', osmId: '999', lat: 40.1, lng: -80.1, isTurf: true }];
          _luciusAddAllToCrm();
        }).catch(() => {});
        await sleep(900);
        const sent = t1.log.slice(from).filter(e => e.m === 'PUT' && (e.key === 'fct_crm_companies' || e.key === 'fct_crm_fields'));
        assert('(a) Lucius "+ All to CRM" sends neither companies nor fields', sent.length === 0, JSON.stringify(sent.map(e => [e.key, e.status, e.n])));
        assert('  both stored lists are as they were', same(await getKey('fct_crm_companies'), T.companies) && same(await getKey('fct_crm_fields'), T.fields));
        assert('  and the page says why', /have not loaded from the server, so that change was not saved/.test(await banner(t1)), await banner(t1));
        await t1.page.evaluate(() => { _luciusAllFields = []; }).catch(() => {});
      }
      for (const key of TK) {
        assert(`while ${key}'s read fails, the page reads it again (${getsOf(t1, key).length} reads)`, getsOf(t1, key).length >= 2);
      }
      // A poll whose reads fail as well loads nothing.
      {
        const from = t1.log.length;
        await poll(t1);
        await until(() => getsOf(t1, 'fct_crm_people', from).filter(e => e.status).length >= 2, 5000);
        await sleep(300);
      }
      await crmTab(t1, 'people');
      await refusedUnloaded(t1, { key: 'fct_crm_people', noun: 'contacts', label: '(a) after a poll whose reads failed too, + Add Person',
        act: () => t1.page.click('#crm-people-root button[onclick="addCrmPerson()"]') });
      lap('(a) done');

      // (b) The poll reads them. A read of the contacts that was already out
      // (a retry's) and is answered after the add below, with what was stored
      // before it, must not put that copy back over the add.
      ['fct_crm_people', 'fct_crm_companies', 'fct_crm_opportunities', 'fct_crm_fields'].forEach(k => t1.ctl.fail.delete(k));
      const late = t1.ctl.holdNext('fct_crm_people');
      if (!(await t1.page.evaluate(() => { _crmRead('people'); return true; }).catch(() => false))) t1.ctl.hold = null;
      await until(() => late.taken, 3000);
      {
        const from = t1.log.length;
        await poll(t1);
        await until(() => ['fct_crm_people', 'fct_crm_companies', 'fct_crm_opportunities', 'fct_crm_fields']
          .every(k => getsOf(t1, k, from).some(e => e.status === 200)), 8000);
        await sleep(400);
      }
      await crmTab(t1, 'people');
      assert('(b) once the poll has read them, the People tab shows the 3 stored contacts',
        same(await shownIds(t1, 'crm-people-root'), ['P1', 'P2', 'P3']) && !/have not loaded/.test(await rootText(t1, 'crm-people-root')),
        JSON.stringify(await shownIds(t1, 'crm-people-root')));
      const four = await saved(t1, { key: 'fct_crm_people', label: '(b) the same + Add Person',
        act: () => t1.page.click('#crm-people-root button[onclick="addCrmPerson()"]'),
        check: st => idsOf(st).length === 4 && ['P1', 'P2', 'P3'].every(id => idsOf(st).includes(id)), detail: 'the 3 stored kept, and the new one' });
      late.release();
      await sleep(600);
      const onPage = await t1.page.evaluate(() => crmPeople.map(p => p.id)).catch(() => []);
      assert('(b) the read that was out, answered after the add with the 3 stored before it, leaves the add on the page',
        late.taken && onPage.length === 4 && idsOf(four).every(id => onPage.includes(id)) && (await shownIds(t1, 'crm-people-root')).length === 4,
        `${late.taken ? 'answered late' : 'no read was out'}; the page holds ${JSON.stringify(onPage)}`);
      await crmTab(t1, 'companies');
      await saved(t1, { key: 'fct_crm_companies', label: '(b) the same + Add Company',
        act: () => t1.page.click('#crm-companies-root button[onclick="addCrmCompany()"]'),
        check: st => idsOf(st).length === 5 && ['C1', 'C2', 'C3', 'S1'].every(id => idsOf(st).includes(id)), detail: 'the 4 stored kept, and the new one' });
      await crmTab(t1, 'schools');
      await saved(t1, { key: 'fct_crm_companies', label: '(b) the same + Add School',
        act: () => t1.page.click('#crm-schools-root button[onclick="addCrmSchool()"]'),
        check: st => idsOf(st).length === 6 && ['C1', 'C2', 'C3', 'S1'].every(id => idsOf(st).includes(id)), detail: 'the stored kept, and the new school' });
      await crmTab(t1, 'companies');
      await t1.page.evaluate(() => _crmOrgSetView('companies', 'fields'));
      await saved(t1, { key: 'fct_crm_fields', label: '(b) the same + Add Field',
        act: () => t1.page.click('#crm-companies-root button[onclick="addCrmField(\'\', \'companies\')"]'),
        check: st => idsOf(st).length === 4 && ['F1', 'F2', 'F3'].every(id => idsOf(st).includes(id)), detail: 'the 3 stored kept, and the new one' });
      await t1.page.evaluate(() => _crmOrgSetView('companies', 'companies'));
      await crmTab(t1, 'opportunities');
      await saved(t1, { key: 'fct_crm_opportunities', label: '(b) the same + Add Opportunity',
        act: () => t1.page.click('#crm-opportunities-root button[onclick="addCrmOpportunity()"]'),
        check: st => idsOf(st).length === 4 && ['O1', 'O2', 'O3'].every(id => idsOf(st).includes(id)), detail: 'the 3 stored kept, and the new one' });

      // The touches: still failing, with the contacts on screen to log one on.
      await crmTab(t1, 'people');
      await refusedUnloaded(t1, { key: 'fct_crm_touches', noun: 'logged touches', label: '(a) "Log it" on a contact',
        act: () => logTouch(t1, 'P1') });
      assert('  the dialog stays open, with what was typed in it', await touchOpen(t1)
        && (await t1.page.inputValue('#crm-touch-note').catch(() => '')) === 'Called about the football field');
      await t1.page.evaluate(() => closeCrmTouch()).catch(() => {});
      t1.ctl.fail.delete('fct_crm_touches');
      {
        const from = t1.log.length;
        await poll(t1);
        await until(() => getsOf(t1, 'fct_crm_touches', from).some(e => e.status === 200), 8000);
        await sleep(400);
      }
      await saved(t1, { key: 'fct_crm_touches', label: '(b) once the poll has read them, the same "Log it"',
        act: () => logTouch(t1, 'P1'),
        check: st => idsOf(st).length === 4 && ['T1', 'T2', 'T3'].every(id => idsOf(st).includes(id)), detail: 'the 3 stored kept, and the new one' });

      // The status log: read again by the page's retry.
      const loadedLog = await until(() => t1.page.evaluate(() => crmStatusLog.length === 3), 45000);
      lap('status log read');
      assert('(b) the page\'s own retry reads the status log once its read is answered', loadedLog,
        await t1.page.evaluate(() => crmStatusLog.length).catch(e => e.message));
      await saved(t1, { key: 'fct_crm_status_log', label: '(b) the same stage change logged',
        act: () => statusMove(t1, 'O2', 'stage', 'Prospecting', 'Proposal'),
        check: st => idsOf(st).length === 4 && ['L1', 'L2', 'L3'].every(id => idsOf(st).includes(id)), detail: 'the 3 stored kept, and the new one' });
      assert('no page errors', t1.errors.length === 0, t1.errors.join(' | '));
      await t1.ctx.close();
      lap('Turf (a) and (b)');
    });

    // ══ Turf: loaded — ordinary saves, and the deliberate replaces ═══════════
    await section('Turf, loaded', async () => {
      console.log('\n[Turf: loaded — an ordinary add, edit and delete; the deliberate replaces]');
      await cleanUp();
      // Each deliberate replace below keeps few enough of what is stored that
      // the server refuses it as a wipe unless it is marked.
      await putKey('fct_crm_people', range('P', 3, PERSON));
      // Five companies and a school: a Replace all keeps the schools, fewer
      // than half of what is stored.
      await putKey('fct_crm_companies', [...range('C', 5, COMPANY), COMPANY('S1', 'Allegany High School', 'High School')]);
      await putKey('fct_crm_opportunities', range('O', 3, OPP));
      await putKey('fct_crm_fields', range('F', 3, FIELD));
      // Six touches and six status changes past their age, two of each recent.
      // The save that ages the six out is not a replace: the server does not
      // count entries that old as stored, so it is not marked.
      await putKey('fct_crm_touches', [...['T1', 'T2', 'T3', 'T4', 'T5', 'T6'].map(id => TOUCH(id, 800)), TOUCH('T7', 10), TOUCH('T8', 10)]);
      await putKey('fct_crm_status_log', [...['L1', 'L2', 'L3', 'L4', 'L5', 'L6'].map(id => MOVE(id, 500)), MOVE('L7', 10), MOVE('L8', 10)]);
      const t2 = await openPage('tracker.html', 'turf');

      await crmTab(t2, 'people');
      await saved(t2, { key: 'fct_crm_people', label: '(e) + Add Person',
        act: () => t2.page.click('#crm-people-root button[onclick="addCrmPerson()"]'),
        check: st => idsOf(st).length === 4 && ['P1', 'P2', 'P3'].every(id => idsOf(st).includes(id)), detail: '4 stored' });
      await saved(t2, { key: 'fct_crm_people', label: '(e) a name edited',
        act: () => t2.page.fill('#crm-people-root input[data-crm-id="P2"][data-crm-field="name"]', 'Pat Edited'),
        check: st => (st.find(p => p.id === 'P2') || {}).name === 'Pat Edited', detail: 'the new name is stored' });
      await saved(t2, { key: 'fct_crm_people', label: '(e) a contact deleted',
        act: () => t2.page.click('#crm-people-root .del-btn[data-crm-person-id="P3"]'),
        check: st => idsOf(st).length === 3 && !idsOf(st).includes('P3'), detail: 'it is gone, the rest kept' });

      await crmTab(t2, 'companies');
      await saved(t2, { key: 'fct_crm_companies', label: '(e) + Add Company',
        act: () => t2.page.click('#crm-companies-root button[onclick="addCrmCompany()"]'),
        check: st => idsOf(st).length === 7, detail: '7 stored' });
      await saved(t2, { key: 'fct_crm_companies', label: '(e) a company name edited',
        act: () => t2.page.fill('#crm-companies-root input[data-crm-id="C2"][data-crm-field="company_name"]', 'Edited Co'),
        check: st => (st.find(c => c.id === 'C2') || {}).company_name === 'Edited Co', detail: 'the new name is stored' });
      await saved(t2, { key: 'fct_crm_companies', label: '(e) a company deleted',
        act: () => t2.page.click('#crm-companies-root .del-btn[data-crm-company-id="C3"]'),
        check: st => idsOf(st).length === 6 && !idsOf(st).includes('C3'), detail: 'it is gone, the rest kept' });
      await crmTab(t2, 'schools');
      await saved(t2, { key: 'fct_crm_companies', label: '(e) + Add School',
        act: () => t2.page.click('#crm-schools-root button[onclick="addCrmSchool()"]'),
        check: st => idsOf(st).length === 7 && idsOf(st).includes('S1'), detail: '7 stored' });

      await crmTab(t2, 'companies');
      await t2.page.evaluate(() => _crmOrgSetView('companies', 'fields'));
      await saved(t2, { key: 'fct_crm_fields', label: '(e) + Add Field',
        act: () => t2.page.click('#crm-companies-root button[onclick="addCrmField(\'\', \'companies\')"]'),
        check: st => idsOf(st).length === 4, detail: '4 stored' });
      await saved(t2, { key: 'fct_crm_fields', label: '(e) a field name edited',
        act: () => t2.page.fill('#crm-companies-root input[data-crm-field-id="F2"][data-crm-field-col="field_name"]', 'Edited Stadium'),
        check: st => (st.find(f => f.id === 'F2') || {}).field_name === 'Edited Stadium', detail: 'the new name is stored' });
      await saved(t2, { key: 'fct_crm_fields', label: '(e) a field deleted',
        act: () => t2.page.click('#crm-companies-root .del-btn[data-crm-fieldrow-id="F3"]'),
        check: st => idsOf(st).length === 3 && !idsOf(st).includes('F3'), detail: 'it is gone, the rest kept' });
      await t2.page.evaluate(() => _crmOrgSetView('companies', 'companies'));

      await crmTab(t2, 'opportunities');
      await saved(t2, { key: 'fct_crm_opportunities', label: '(e) + Add Opportunity',
        act: () => t2.page.click('#crm-opportunities-root button[onclick="addCrmOpportunity()"]'),
        check: st => idsOf(st).length === 4, detail: '4 stored' });
      await saved(t2, { key: 'fct_crm_opportunities', label: '(e) an opportunity name edited',
        act: () => t2.page.fill('#crm-opportunities-root input[data-crm-id="O2"][data-crm-field="name"]', 'Edited Deal'),
        check: st => (st.find(x => x.id === 'O2') || {}).name === 'Edited Deal', detail: 'the new name is stored' });
      await saved(t2, { key: 'fct_crm_opportunities', label: '(e) an opportunity deleted',
        act: () => t2.page.click('#crm-opportunities-root .del-btn[data-crm-opp-id="O3"]'),
        check: st => idsOf(st).length === 3 && !idsOf(st).includes('O3'), detail: 'it is gone, the rest kept' });

      await crmTab(t2, 'people');
      await saved(t2, { key: 'fct_crm_touches', label: '(c) "Log it" whose save ages six old touches out',
        act: () => logTouch(t2, 'P1'),
        check: st => idsOf(st).length === 3 && ['T7', 'T8'].every(id => idsOf(st).includes(id)), detail: 'stored: the two recent and the new one' });
      await saved(t2, { key: 'fct_crm_touches', label: '(e) "Log it" again, nothing aged out',
        act: () => logTouch(t2, 'P2'),
        check: st => idsOf(st).length === 4 && ['T7', 'T8'].every(id => idsOf(st).includes(id)), detail: '4 stored' });
      await saved(t2, { key: 'fct_crm_status_log', label: '(c) a stage change whose save ages six old moves out',
        act: () => statusMove(t2, 'O1', 'stage', 'Prospecting', 'Proposal'),
        check: st => idsOf(st).length === 3 && ['L7', 'L8'].every(id => idsOf(st).includes(id)), detail: 'stored: the two recent and the new one' });
      await saved(t2, { key: 'fct_crm_status_log', label: '(e) a status change, nothing aged out',
        act: () => statusMove(t2, 'O2', 'status', 'Open', 'Won'),
        check: st => idsOf(st).length === 4 && ['L7', 'L8'].every(id => idsOf(st).includes(id)), detail: '4 stored' });
      // Nor is a save that ages out only a few (two of six): marked, a tab
      // whose copy is behind would drop what others logged since (see the
      // stale tab below).
      await saved(t2, { key: 'fct_crm_touches', label: '(e) two touches past their age stored beside the four',
        act: () => t2.page.evaluate(old => { crmTouches.push(...old); saveCrmTouches(); }, [TOUCH('T9', 800), TOUCH('T10', 800)]),
        check: st => idsOf(st).length === 6, detail: '6 stored' });
      await saved(t2, { key: 'fct_crm_touches', label: '(e) "Log it" whose save ages two of six out',
        act: () => logTouch(t2, 'P1'),
        check: st => idsOf(st).length === 5 && !idsOf(st).includes('T9') && !idsOf(st).includes('T10'), detail: 'stored: the four and the new one, the two old gone' });
      await saved(t2, { key: 'fct_crm_status_log', label: '(e) two moves past their age stored beside the four',
        act: () => t2.page.evaluate(old => { crmStatusLog.push(...old); saveCrmStatusLog(); }, [MOVE('L9', 500), MOVE('L10', 500)]),
        check: st => idsOf(st).length === 6, detail: '6 stored' });
      await saved(t2, { key: 'fct_crm_status_log', label: '(e) a stage change whose save ages two of six out',
        act: () => statusMove(t2, 'O1', 'stage', 'Proposal', 'Negotiation'),
        check: st => idsOf(st).length === 5 && !idsOf(st).includes('L9') && !idsOf(st).includes('L10'), detail: 'stored: the four and the new one, the two old gone' });

      // CSV: Replace all is the deliberate replace; Append is not.
      const PEOPLE_CSV = 'name,company,title\nAnn Replace,Erie Turf,Owner\nBob Replace,Erie Turf,Buyer\n';
      await saved(t2, { key: 'fct_crm_people', label: '(c) People CSV "Replace all"', forced: true,
        act: () => importCsv(t2, 'crm-people-root', 'people', PEOPLE_CSV, 'replace'),
        check: st => same(namesOf(st, 'name').sort(), ['Ann Replace', 'Bob Replace']), detail: 'stored: the file\'s two contacts alone' });
      await saved(t2, { key: 'fct_crm_people', label: '(c) People CSV "Append"',
        act: () => importCsv(t2, 'crm-people-root', 'people', 'name,company\nCal Append,Erie Turf\n', 'append'),
        check: st => same(namesOf(st, 'name').sort(), ['Ann Replace', 'Bob Replace', 'Cal Append']), detail: 'stored: the three' });
      await crmTab(t2, 'companies');
      await saved(t2, { key: 'fct_crm_companies', label: '(c) Companies CSV "Replace all"', forced: true,
        act: () => importCsv(t2, 'crm-companies-root', 'companies', 'company_name,contact_type,city,state\nNew Co A,Contractor,Erie,PA\nNew Co B,Contractor,Erie,PA\n', 'replace'),
        check: st => same(namesOf(st.filter(c => !/School/.test(c.contact_type)), 'company_name').sort(), ['New Co A', 'New Co B'])
          && idsOf(st).includes('S1') && st.length === 4, detail: 'stored: the file\'s two companies, and the two schools kept' });
      await saved(t2, { key: 'fct_crm_companies', label: '(e) the next company edit after it',
        act: () => t2.page.fill(`#crm-companies-root input[data-crm-field="company_name"][value="New Co A"]`, 'New Co A2'),
        check: st => namesOf(st, 'company_name').includes('New Co A2') && st.length === 4, detail: 'stored, the list as it was' });
      await crmTab(t2, 'opportunities');
      await saved(t2, { key: 'fct_crm_opportunities', label: '(c) Opportunities CSV "Replace all"', forced: true,
        act: () => importCsv(t2, 'crm-opportunities-root', 'opportunities', 'name,company,stage,value\nDeal A,Erie Turf,Proposal,5000\nDeal B,Erie Turf,Prospecting,2000\n', 'replace'),
        check: st => same(namesOf(st, 'name').sort(), ['Deal A', 'Deal B']), detail: 'stored: the file\'s two alone' });
      assert('no page errors', t2.errors.length === 0, t2.errors.join(' | '));
      await t2.ctx.close();
      lap('Turf (c) and (e)');
    });

    // ══ Turf: a tab that read 2 of each, before another user stored 10 more ═══
    await section('Turf, stale tab', async () => {
      console.log('\n[Turf: a stale tab — it read 2 of each list, and 10 more of each were stored since]');
      await cleanUp();
      const two = {
        fct_crm_people:        [PERSON('P1', 'Pat 1'), PERSON('P2', 'Pat 2')],
        fct_crm_companies:     [COMPANY('C1', 'Co 1'), COMPANY('C2', 'Co 2')],
        fct_crm_opportunities: [OPP('O1', 'Opp 1'), OPP('O2', 'Opp 2')],
        fct_crm_fields:        [FIELD('F1', 'Field 1'), FIELD('F2', 'Field 2')],
        fct_crm_touches:       [TOUCH('T1', 5), TOUCH('T2', 5)],
        fct_crm_status_log:    [MOVE('L1', 5), MOVE('L2', 5)],
      };
      const more = {
        fct_crm_people:        range('XP', 10, PERSON),
        fct_crm_companies:     range('XC', 10, COMPANY),
        fct_crm_opportunities: range('XO', 10, OPP),
        fct_crm_fields:        range('XF', 10, FIELD),
        fct_crm_touches:       range('XT', 10, id => TOUCH(id, 3)),
        fct_crm_status_log:    range('XL', 10, id => MOVE(id, 3)),
      };
      for (const k of Object.keys(two)) await putKey(k, two[k]);
      const t3 = await openPage('tracker.html', 'turf');
      for (const k of Object.keys(two)) await putKey(k, [...two[k], ...more[k]]);

      await crmTab(t3, 'people');
      await refusedStale(t3, { key: 'fct_crm_people', noun: 'contacts', label: '(d) + Add Person',
        act: () => t3.page.click('#crm-people-root button[onclick="addCrmPerson()"]'),
        onPage: () => crmPeople.length, shown: () => shownIds(t3, 'crm-people-root') });
      await crmTab(t3, 'companies');
      await refusedStale(t3, { key: 'fct_crm_companies', noun: 'companies and schools', label: '(d) + Add Company',
        act: () => t3.page.click('#crm-companies-root button[onclick="addCrmCompany()"]'),
        onPage: () => crmCompanies.length, shown: () => shownIds(t3, 'crm-companies-root') });
      await t3.page.evaluate(() => _crmOrgSetView('companies', 'fields'));
      await refusedStale(t3, { key: 'fct_crm_fields', noun: 'fields', label: '(d) + Add Field',
        act: () => t3.page.click('#crm-companies-root button[onclick="addCrmField(\'\', \'companies\')"]'),
        onPage: () => crmFields.length, shown: () => shownIds(t3, 'crm-companies-root', 'data-crm-fieldrow-id') });
      await t3.page.evaluate(() => _crmOrgSetView('companies', 'companies'));
      await crmTab(t3, 'opportunities');
      await refusedStale(t3, { key: 'fct_crm_opportunities', noun: 'opportunities', label: '(d) + Add Opportunity',
        act: () => t3.page.click('#crm-opportunities-root button[onclick="addCrmOpportunity()"]'),
        onPage: () => crmOpportunities.length, shown: () => shownIds(t3, 'crm-opportunities-root') });
      await crmTab(t3, 'people');
      await refusedStale(t3, { key: 'fct_crm_touches', noun: 'logged touches', label: '(d) "Log it"',
        act: () => logTouch(t3, 'P1'), onPage: () => crmTouches.length });
      await refusedStale(t3, { key: 'fct_crm_status_log', noun: 'status changes', label: '(d) a stage change logged',
        act: () => statusMove(t3, 'O1', 'stage', 'Prospecting', 'Proposal'), onPage: () => crmStatusLog.length });

      // The same from a stale tab whose save also ages a few old entries out
      // (3 of the 15 it holds): not marked as a replace, so the server weighs
      // it and refuses it, rather than letting it drop what others logged: 13
      // more were stored since, more than the 12 recent ones the tab holds
      // (the server does not count the 3 old ones). Read again, the page then
      // saves it.
      const staleAgeOut = async ({ key, noun, push, save, act, onPage, label }) => {
        await t3.page.evaluate(({ push, save, old }) => { window[push](old); window[save](); },
          { push, save, old: key === 'fct_crm_touches' ? [TOUCH('OT1', 800), TOUCH('OT2', 800), TOUCH('OT3', 800)] : [MOVE('OL1', 500), MOVE('OL2', 500), MOVE('OL3', 500)] });
        await until(async () => idsOf(await getKey(key)).length === 15, 5000);
        assert(`${label}: the tab holds 15, three of them past their age, and so does the server`,
          idsOf(await getKey(key)).length === 15 && (await t3.page.evaluate(onPage)) === 15, JSON.stringify(idsOf(await getKey(key))));
        const newer = key === 'fct_crm_touches' ? range('YT', 13, id => TOUCH(id, 2)) : range('YL', 13, id => MOVE(id, 2));
        await putKey(key, [...(await getKey(key)), ...newer]);
        await clearBanner(t3);
        const from = t3.log.length;
        await act();
        const sent = await sentAfter(t3, key, from);
        await until(async () => (await banner(t3)) !== '', 4000);
        assert(`  refused by the server (409), not sent as a replace`, sent.length === 1 && sent[0].status === 409 && !sent[0].force, brief(sent));
        const b = await banner(t3);
        assert(`  the page shows the server's words: the 13 ${noun} it does not have`,
          b.includes(`Not saved: it would have erased 13 saved ${noun} that this page does not have`), b || 'no message');
        assert('  the 28 stored are still stored', idsOf(await getKey(key)).length === 28, JSON.stringify(idsOf(await getKey(key))));
        await until(async () => (await t3.page.evaluate(onPage)) === 28, 6000);
        assert('  and the page reads the 28 again', (await t3.page.evaluate(onPage)) === 28, String(await t3.page.evaluate(onPage)));
        const again = t3.log.length;
        await clearBanner(t3);
        await act();
        const sent2 = await sentAfter(t3, key, again);
        assert(`  then the same change saves (200), not marked: three of 28 aged out`, sent2.length >= 1 && sent2.every(e => e.status === 200 && !e.force), brief(sent2));
        const st = await getKey(key);
        assert('  stored: the 25 and the new one', idsOf(st).length === 26 && !idsOf(st).some(id => /^O[TL]\d$/.test(id)), JSON.stringify(idsOf(st)));
      };
      await t3.page.evaluate(() => {
        window.__pushTouches = old => { crmTouches.push(...old); }; window.__saveTouches = () => saveCrmTouches();
        window.__pushMoves = old => { crmStatusLog.push(...old); }; window.__saveMoves = () => saveCrmStatusLog();
      });
      await staleAgeOut({ key: 'fct_crm_touches', noun: 'logged touches', push: '__pushTouches', save: '__saveTouches',
        label: '(d) "Log it" from a stale tab, its save aging out 3 old touches', act: () => logTouch(t3, 'P1'), onPage: () => crmTouches.length });
      let moveTo = 0;
      await staleAgeOut({ key: 'fct_crm_status_log', noun: 'status changes', push: '__pushMoves', save: '__saveMoves',
        label: '(d) a stage change from a stale tab, its save aging out 3 old moves',
        act: () => statusMove(t3, 'O1', 'stage', 'Proposal', 'Stage ' + (++moveTo)), onPage: () => crmStatusLog.length });
      assert('no page errors', t3.errors.length === 0, t3.errors.join(' | '));
      await t3.ctx.close();
      lap('Turf (d)');
    });

    // ══ Paving: the CRM lists' reads fail as the page loads ══════════════════
    await section('Paving, reads failing', async () => {
      console.log('\n[Paving: the CRM lists\' reads fail as the page loads]');
      await cleanUp();
      // Nothing stored for the opportunities: a read that says so is a list.
      await putKey('fct_paving_crm_people', range('P', 3, PERSON));
      await putKey('fct_paving_crm_companies', range('C', 3, COMPANY));
      const PK = ['fct_paving_crm_people', 'fct_paving_crm_companies', 'fct_paving_crm_opportunities'];
      const p1 = await openPage('paving.html', 'paving', PK);
      await crmTab(p1, 'people');
      assert('the People tab says the contacts have not loaded — not "No contacts yet"',
        /contacts have not loaded from the server yet/.test(await rootText(p1, 'crm-people-root')) && !/No contacts yet/.test(await rootText(p1, 'crm-people-root')),
        (await rootText(p1, 'crm-people-root')).slice(0, 200));
      await refusedUnloaded(p1, { key: 'fct_paving_crm_people', noun: 'contacts', label: '(a) + Add Person',
        act: () => p1.page.click('#crm-people-root button[onclick="addCrmPerson()"]') });
      await crmTab(p1, 'companies');
      await refusedUnloaded(p1, { key: 'fct_paving_crm_companies', noun: 'companies', label: '(a) + Add Company',
        act: () => p1.page.click('#crm-companies-root button[onclick="addCrmCompany()"]') });
      await crmTab(p1, 'opportunities');
      await refusedUnloaded(p1, { key: 'fct_paving_crm_opportunities', noun: 'opportunities', label: '(a) + Add Opportunity',
        act: () => p1.page.click('#crm-opportunities-root button[onclick="addCrmOpportunity()"]') });
      assert('  (nothing was stored for them, and still nothing is)', (await getKey('fct_paving_crm_opportunities')) === undefined);
      for (const key of PK) {
        assert(`while ${key}'s read fails, the page reads it again (${getsOf(p1, key).length} reads)`, getsOf(p1, key).length >= 2);
      }
      PK.forEach(k => p1.ctl.fail.delete(k));
      {
        const from = p1.log.length;
        await poll(p1);
        await until(() => PK.every(k => getsOf(p1, k, from).some(e => e.status === 200)), 8000);
        await sleep(600);
      }
      assert('(b) once the poll has read them, the Opportunities tab says there are none yet — nothing stored is a list',
        /No opportunities yet/.test(await rootText(p1, 'crm-opportunities-root')), (await rootText(p1, 'crm-opportunities-root')).slice(0, 200));
      await saved(p1, { key: 'fct_paving_crm_opportunities', label: '(b) the same + Add Opportunity',
        act: () => p1.page.click('#crm-opportunities-root button[onclick="addCrmOpportunity()"]'),
        check: st => idsOf(st).length === 1, detail: 'the one stored' });
      await crmTab(p1, 'people');
      assert('(b) the People tab shows the 3 stored contacts', same(await shownIds(p1, 'crm-people-root'), ['P1', 'P2', 'P3']),
        JSON.stringify(await shownIds(p1, 'crm-people-root')));
      await saved(p1, { key: 'fct_paving_crm_people', label: '(b) the same + Add Person',
        act: () => p1.page.click('#crm-people-root button[onclick="addCrmPerson()"]'),
        check: st => idsOf(st).length === 4 && ['P1', 'P2', 'P3'].every(id => idsOf(st).includes(id)), detail: 'the 3 stored kept, and the new one' });
      await crmTab(p1, 'companies');
      await saved(p1, { key: 'fct_paving_crm_companies', label: '(b) the same + Add Company',
        act: () => p1.page.click('#crm-companies-root button[onclick="addCrmCompany()"]'),
        check: st => idsOf(st).length === 4 && ['C1', 'C2', 'C3'].every(id => idsOf(st).includes(id)), detail: 'the 3 stored kept, and the new one' });
      assert('no page errors', p1.errors.length === 0, p1.errors.join(' | '));
      await p1.ctx.close();
      lap('Paving (a) and (b)');
    });

    // ══ Paving: loaded — ordinary saves, and the deliberate replaces ═════════
    await section('Paving, loaded', async () => {
      console.log('\n[Paving: loaded — an ordinary add, edit and delete; CSV "Replace all"]');
      await cleanUp();
      await putKey('fct_paving_crm_people', range('P', 3, PERSON));
      await putKey('fct_paving_crm_companies', range('C', 3, COMPANY));
      await putKey('fct_paving_crm_opportunities', range('O', 3, OPP));
      const p2 = await openPage('paving.html', 'paving');
      const pavingLists = [
        { sub: 'people', key: 'fct_paving_crm_people', add: 'addCrmPerson()', idAttr: 'data-crm-person-id', field: 'name', seed: 'P',
          csv: 'name,company,title\nAnn Replace,Erie Paving,Owner\nBob Replace,Erie Paving,Buyer\n', names: ['Ann Replace', 'Bob Replace'] },
        { sub: 'companies', key: 'fct_paving_crm_companies', add: 'addCrmCompany()', idAttr: 'data-crm-company-id', field: 'company_name', seed: 'C',
          csv: 'company_name,contact_type,city,state\nNew Co A,Contractor,Erie,PA\nNew Co B,Contractor,Erie,PA\n', names: ['New Co A', 'New Co B'] },
        { sub: 'opportunities', key: 'fct_paving_crm_opportunities', add: 'addCrmOpportunity()', idAttr: 'data-crm-opp-id', field: 'name', seed: 'O',
          csv: 'name,company,stage,value\nDeal A,Erie Paving,Proposal,5000\nDeal B,Erie Paving,Prospecting,2000\n', names: ['Deal A', 'Deal B'] },
      ];
      for (const L of pavingLists) {
        await crmTab(p2, L.sub);
        const root = `crm-${L.sub}-root`;
        await saved(p2, { key: L.key, label: `(e) ${L.sub}: + Add`,
          act: () => p2.page.click(`#${root} button[onclick="${L.add}"]`), check: st => idsOf(st).length === 4, detail: '4 stored' });
        await saved(p2, { key: L.key, label: `(e) ${L.sub}: an edit`,
          act: () => p2.page.fill(`#${root} input[data-crm-id="${L.seed}2"][data-crm-field="${L.field}"]`, 'Edited'),
          check: st => (st.find(x => x.id === L.seed + '2') || {})[L.field] === 'Edited', detail: 'the edit is stored' });
        await saved(p2, { key: L.key, label: `(e) ${L.sub}: a delete`,
          act: () => p2.page.click(`#${root} .del-btn[${L.idAttr}="${L.seed}3"]`),
          check: st => idsOf(st).length === 3 && !idsOf(st).includes(L.seed + '3'), detail: 'it is gone, the rest kept' });
        await saved(p2, { key: L.key, label: `(c) ${L.sub}: CSV "Replace all"`, forced: true,
          act: () => importCsv(p2, root, L.sub, L.csv, 'replace'),
          check: st => same(namesOf(st, L.field).sort(), L.names), detail: 'stored: the file\'s two alone' });
      }
      await crmTab(p2, 'people');
      await saved(p2, { key: 'fct_paving_crm_people', label: '(c) people: CSV "Append"',
        act: () => importCsv(p2, 'crm-people-root', 'people', 'name,company\nCal Append,Erie Paving\n', 'append'),
        check: st => same(namesOf(st, 'name').sort(), ['Ann Replace', 'Bob Replace', 'Cal Append']), detail: 'stored: the three' });
      assert('no page errors', p2.errors.length === 0, p2.errors.join(' | '));
      await p2.ctx.close();
      lap('Paving (c) and (e)');
    });

    // ══ Paving: a stale tab ═══════════════════════════════════════════════════
    await section('Paving, stale tab', async () => {
      console.log('\n[Paving: a stale tab — it read 2 of each list, and 10 more of each were stored since]');
      await cleanUp();
      const ptwo = {
        fct_paving_crm_people:        [PERSON('P1', 'Pat 1'), PERSON('P2', 'Pat 2')],
        fct_paving_crm_companies:     [COMPANY('C1', 'Co 1'), COMPANY('C2', 'Co 2')],
        fct_paving_crm_opportunities: [OPP('O1', 'Opp 1'), OPP('O2', 'Opp 2')],
      };
      for (const k of Object.keys(ptwo)) await putKey(k, ptwo[k]);
      const p3 = await openPage('paving.html', 'paving');
      await putKey('fct_paving_crm_people', [...ptwo.fct_paving_crm_people, ...range('XP', 10, PERSON)]);
      await putKey('fct_paving_crm_companies', [...ptwo.fct_paving_crm_companies, ...range('XC', 10, COMPANY)]);
      await putKey('fct_paving_crm_opportunities', [...ptwo.fct_paving_crm_opportunities, ...range('XO', 10, OPP)]);
      await crmTab(p3, 'people');
      await refusedStale(p3, { key: 'fct_paving_crm_people', noun: 'contacts', label: '(d) + Add Person',
        act: () => p3.page.click('#crm-people-root button[onclick="addCrmPerson()"]'),
        onPage: () => crmPeople.length, shown: () => shownIds(p3, 'crm-people-root') });
      await crmTab(p3, 'companies');
      // Paving's list holds no schools, and the server names it so (crmNoun in api/lib/wipe-guard.js).
      await refusedStale(p3, { key: 'fct_paving_crm_companies', noun: 'companies', label: '(d) + Add Company',
        act: () => p3.page.click('#crm-companies-root button[onclick="addCrmCompany()"]'),
        onPage: () => crmCompanies.length, shown: () => shownIds(p3, 'crm-companies-root') });
      await crmTab(p3, 'opportunities');
      await refusedStale(p3, { key: 'fct_paving_crm_opportunities', noun: 'opportunities', label: '(d) + Add Opportunity',
        act: () => p3.page.click('#crm-opportunities-root button[onclick="addCrmOpportunity()"]'),
        onPage: () => crmOpportunities.length, shown: () => shownIds(p3, 'crm-opportunities-root') });
      assert('no page errors', p3.errors.length === 0, p3.errors.join(' | '));
      await p3.ctx.close();
      lap('Paving (d)');
    });

    // ══ Kiewit: no CRM tab, but the lists are polled; the code called directly ══
    await section('Kiewit', async () => {
      console.log('\n[Kiewit: no CRM tab is shown, but the page polls its lists — its functions are called directly]');
      await cleanUp();
      await putKey('fct_kiewit_crm_people', range('P', 3, PERSON));
      await putKey('fct_kiewit_crm_companies', [COMPANY('C1', 'Co 1'), COMPANY('C2', 'Co 2')]);
      const KK = ['fct_kiewit_crm_people', 'fct_kiewit_crm_companies', 'fct_kiewit_crm_opportunities'];
      const k1 = await openPage('kiewit-pinetree.html', 'kiewit', KK);
      {
        const from = k1.log.length;
        await poll(k1);
        await until(() => KK.every(k => getsOf(k1, k, from).some(e => e.status === 503)), 8000);
        await sleep(600);
      }
      await refusedUnloaded(k1, { key: 'fct_kiewit_crm_people', noun: 'contacts', label: '(a) addCrmPerson() after the poll\'s reads failed',
        act: () => k1.page.evaluate(() => addCrmPerson()) });
      KK.forEach(k => k1.ctl.fail.delete(k));
      {
        const from = k1.log.length;
        await poll(k1);
        await until(() => KK.every(k => getsOf(k1, k, from).some(e => e.status === 200)), 8000);
        await sleep(600);
      }
      await saved(k1, { key: 'fct_kiewit_crm_people', label: '(b) once the poll has read them, the same add',
        act: () => k1.page.evaluate(() => addCrmPerson()),
        check: st => idsOf(st).length === 4 && ['P1', 'P2', 'P3'].every(id => idsOf(st).includes(id)), detail: 'the 3 stored kept, and the new one' });
      await saved(k1, { key: 'fct_kiewit_crm_opportunities', label: '(b) nothing stored is a list: addCrmOpportunity()',
        act: () => k1.page.evaluate(() => addCrmOpportunity()), check: st => idsOf(st).length === 1, detail: 'the one stored' });
      await putKey('fct_kiewit_crm_companies', [COMPANY('C1', 'Co 1'), COMPANY('C2', 'Co 2'), ...range('XC', 10, COMPANY)]);
      await refusedStale(k1, { key: 'fct_kiewit_crm_companies', noun: 'companies', label: '(d) addCrmCompany() from a tab that read 2 of 12',
        act: () => k1.page.evaluate(() => addCrmCompany()), onPage: () => crmCompanies.length });
      assert('no page errors', k1.errors.length === 0, k1.errors.join(' | '));
      await k1.ctx.close();
      lap('Kiewit');
    });
  } finally {
    await cleanUp().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
