#!/usr/bin/env node
'use strict';
/**
 * The CRM logs (logged touches, status changes) when a save ages old entries
 * out, in a real browser: tracker.html over the real data handler and a real
 * Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-crm-ageout-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * The save that adds a touch drops the touches older than two years (a
 * status change: those older than 400 days). Once most of a log was that old,
 * the server took such a save for a wipe and refused it, from every tab, and
 * reloading did not help. The page then marked such a save as a deliberate
 * replace (?force=1), which the server does not check — so from a tab whose
 * copy was behind, it erased what colleagues had logged since. Now the server
 * does not count entries that old as stored, and the page marks nothing:
 *
 *   (a) a "Log it", or a status change, whose save ages most of the stored
 *       log out (six of eight, or the whole log) is sent unmarked, saved,
 *       and stored: the recent entries and the new one;
 *   (b) the same from a tab that does not have colleagues' recent entries
 *       (its poll was skipped while the note box had the cursor; the status
 *       log is read only once) is refused by the server, the colleagues'
 *       entries stay stored, the page says so in the server's words and reads
 *       the log again; the same change then saves, and keeps theirs.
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
const CO = 'TESTU1FSRVAGE';

const pool = new Pool({ connectionString: URL_, max: 4 });
// Neon's tagged template, and its sql(text, params) form.
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const USERS = {
  office: { userId: 1, username: 'office', name: 'office user', companyCode: CO, role: 'admin', isPlatformAdmin: false,
            divisionRoles: { turf: 'admin' }, allowedDivisions: ['turf'] },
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

// ── Entries ──────────────────────────────────────────────────────────────────
const ago = days => new Date(Date.now() - days * 864e5).toISOString();
const PERSON = (id, name) => ({ id, tag: '', lead_contact: '', name, company: 'Acme Turf', work_email: '', title: '', contact_type: '',
  work_phone: '', work_website: '', address: '', city: '', state: '', zip: '', linkedin: '', personal_interest: '', turf_product: '', description: '' });
const OPP    = (id, name) => ({ id, tag: '', lead_contact: '', name, company: 'Acme Turf', stage: 'Prospecting', value: '1000',
  close_date: '', win_pct: '', status: 'Open', loss_reason: '', priority: '', source: '', personal_interest: '', turf_product: '', description: '' });
const TOUCH  = (id, days, by = 'office user') => ({ id, at: ago(days), person_id: 'P1', opp_id: '', company: 'Acme Turf', channel: 'Call',
  note: 'touch ' + id, next_step: '', next_step_date: '', by });
const MOVE   = (id, days, by = 'office user') => ({ id, at: ago(days), opp_id: 'O1', opp_name: 'Opp O1', company: 'Acme Turf', field: 'Stage',
  from: 'Prospecting', to: 'Proposal', by });
const range = (prefix, n, make) => Array.from({ length: n }, (_, i) => make(prefix + (i + 1), `${prefix} ${i + 1}`));
// Past the page's age-out: touches are kept two years (730 days), status changes 400.
const OLD_TOUCHES = () => range('OT', 6, id => TOUCH(id, 800));
const OLD_MOVES   = () => range('OL', 6, id => MOVE(id, 500));
const NOTE = 'Called about the football field';

let browser = null, BASE = '';
const OPEN = [];
/** A section's checks: one that throws is a failure, and the next section runs. */
async function section(name, fn) {
  try { await fn(); }
  catch (err) { assert(`${name}: the checks ran to the end`, false, String((err && err.message) || err).split('\n')[0]); }
  finally { while (OPEN.length) await OPEN.pop().close().catch(() => {}); }
}
/**
 * tracker.html opened for Turf. Every request to /api/data is answered by the
 * real handler and logged: method, key, whether it was marked ?force=1, the
 * entries a PUT carried and the answer. The polls are run by hand.
 */
async function openPage() {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' });
  OPEN.push(ctx);
  const page = await ctx.newPage();
  const errors = [], log = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ t, user }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', 'turf');
    sessionStorage.setItem('fct_mathis_nudge_turf', '1');
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: 'office', user: USERS.office });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const q = Object.fromEntries(url.searchParams);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      const e = { m, key, force: url.searchParams.get('force') === '1' };
      if (m === 'PUT') {
        try { const v = JSON.parse(rq.postData() || '{}').value; e.ids = idsOf(v); e.n = Array.isArray(v) ? v.length : null; } catch { /* not JSON */ }
      }
      log.push(e);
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
  return { ctx, page, errors, log };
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
async function crmTab(o, sub) {
  await o.page.click('.tab-btn[data-tab="crm"]');
  await o.page.click(`.crm-sub-btn[data-crm-tab="${sub}"]`);
  await sleep(200);
}
async function sentAfter(o, key, from, ms = 8000) {
  await until(() => putsOf(o, key, from).some(e => e.status), ms);
  await sleep(150);
  return putsOf(o, key, from);
}
const brief = sent => JSON.stringify(sent.map(e => [e.status, e.n, e.force ? 'force' : '']));
// The ids of the log the page holds (declared with `let`: not on window).
const onPage = (o, list) => o.page.evaluate(list => (list === 'crmTouches' ? crmTouches : crmStatusLog).map(e => e.id), list);

async function openTouch(o, personId) {
  await o.page.click(`#crm-people-root button[onclick="openCrmTouch('person','${personId}')"]`);
  await o.page.waitForSelector('#crm-touch-overlay.open #crm-touch-note', { timeout: 5000 });
  await o.page.fill('#crm-touch-note', NOTE);
}
const clickLogIt = o => o.page.click('#crm-touch-overlay button.btn-green');
async function logTouch(o, personId) { await openTouch(o, personId); await clickLogIt(o); }
// The stage and status pickers write the field on `input`, before the
// `change` handler reads the old value to log the move, so in a browser they
// log nothing (not this suite's to change): the log is written directly.
const statusMove = (o, oppId, from, to) => o.page.evaluate(({ oppId, from, to }) => {
  const opp = (crmOpportunities || []).find(x => x.id === oppId) || { id: oppId, name: 'Opp ' + oppId, company: 'Acme Turf' };
  logCrmStatusChange(opp, 'stage', from, to);
}, { oppId, from, to });

/** (a): the change is sent once, unmarked, saved; `check` holds of what is stored. */
async function agesOutAndSaves(o, { key, list, label, act, check, detail }) {
  await clearBanner(o);
  const from = o.log.length;
  await act();
  const sent = await sentAfter(o, key, from);
  assert(`${label}: saved (200)`, sent.length === 1 && sent[0].status === 200, brief(sent));
  assert('  not marked as a replace (no ?force=1)', sent.length >= 1 && sent.every(e => !e.force), brief(sent));
  const st = await getKey(key);
  assert('  ' + detail, check(st), JSON.stringify(idsOf(st)));
  assert('  the page holds what is stored', JSON.stringify((await onPage(o, list)).sort()) === JSON.stringify(idsOf(st).sort()),
    JSON.stringify(await onPage(o, list)));
  assert('  no save error shown', (await banner(o)) === '', await banner(o));
}

/**
 * (b): the change, from a copy without the colleagues' 10 entries `theirs`,
 * is refused by the server, the 10 stay stored, the page says so and reads
 * the 12 stored again; `again` then makes the same change, and it saves.
 */
async function refusedFromStaleCopy(o, { key, list, noun, label, act, again, theirs }) {
  await clearBanner(o);
  const before = await getKey(key);
  const from = o.log.length;
  await act();
  const sent = await sentAfter(o, key, from);
  await until(async () => (await banner(o)) !== '', 4000);
  assert(`${label}: refused by the server (409), not marked as a replace`,
    sent.length === 1 && sent[0].status === 409 && !sent[0].force, brief(sent));
  const st = await getKey(key);
  assert('  the colleagues\' 10 are still stored, and nothing else changed',
    theirs.every(id => idsOf(st).includes(id)) && JSON.stringify(idsOf(st)) === JSON.stringify(idsOf(before)), JSON.stringify(idsOf(st)));
  const b = await banner(o);
  assert(`  the page shows the server's words: it would have erased the 10 ${noun} it does not have`,
    b.includes(`Not saved: it would have erased 10 saved ${noun} that this page does not have`), b || 'no message');
  await until(async () => (await onPage(o, list)).length === 12, 6000);
  assert('  and the page reads the 12 stored again', (await onPage(o, list)).length === 12
    && JSON.stringify((await onPage(o, list)).sort()) === JSON.stringify(idsOf(st).sort()), JSON.stringify(await onPage(o, list)));
  await sleep(1000);
  assert('  sent once: not again on its own', putsOf(o, key, from).length === 1, brief(putsOf(o, key, from)));
  await clearBanner(o);
  const from2 = o.log.length;
  await again();
  const sent2 = await sentAfter(o, key, from2);
  assert('  then the same change saves (200), not marked', sent2.length === 1 && sent2[0].status === 200 && !sent2[0].force, brief(sent2));
  const st2 = await getKey(key);
  assert('  stored: the 12 and the new one', idsOf(st2).length === 13 && idsOf(st).every(id => idsOf(st2).includes(id)), JSON.stringify(idsOf(st2)));
  assert('  no save error shown', (await banner(o)) === '', await banner(o));
}

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    // ══ (a) a save that ages most of the log out ═════════════════════════════
    await section('(a)', async () => {
      console.log('\n[(a) a "Log it" or a status change whose save ages most of the stored log out]');
      await cleanUp();
      await putKey('fct_crm_people', range('P', 3, PERSON));
      await putKey('fct_crm_opportunities', range('O', 3, OPP));
      // Six past their age, two recent, in each log.
      await putKey('fct_crm_touches', [...OLD_TOUCHES(), TOUCH('T7', 10), TOUCH('T8', 10)]);
      await putKey('fct_crm_status_log', [...OLD_MOVES(), MOVE('L7', 10), MOVE('L8', 10)]);
      const o = await openPage();
      await crmTab(o, 'people');
      assert('the page holds the 8 touches and the 8 status changes stored',
        (await onPage(o, 'crmTouches')).length === 8 && (await onPage(o, 'crmStatusLog')).length === 8);

      await agesOutAndSaves(o, { key: 'fct_crm_touches', list: 'crmTouches', label: '"Log it" whose save ages six of eight touches out',
        act: () => logTouch(o, 'P1'),
        check: st => idsOf(st).length === 3 && ['T7', 'T8'].every(id => idsOf(st).includes(id))
          && st.some(t => t.note === NOTE && t.person_id === 'P1' && !/^T\d$/.test(t.id)),
        detail: 'stored: the two recent and the new touch, with its note' });
      await agesOutAndSaves(o, { key: 'fct_crm_status_log', list: 'crmStatusLog', label: 'a stage change whose save ages six of eight moves out',
        act: () => statusMove(o, 'O1', 'Prospecting', 'Proposal'),
        check: st => idsOf(st).length === 3 && ['L7', 'L8'].every(id => idsOf(st).includes(id))
          && st.some(m => m.opp_id === 'O1' && m.to === 'Proposal' && !/^L\d$/.test(m.id)),
        detail: 'stored: the two recent and the new move' });

      // A log wholly past its age: a CRM not used for two years.
      await putKey('fct_crm_touches', range('OT', 5, id => TOUCH(id, 800)));
      {
        const from = o.log.length;
        await o.page.evaluate(() => { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); });
        await o.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        await until(() => getsOf(o, 'fct_crm_touches', from).some(e => e.status === 200), 8000);
        await until(async () => (await onPage(o, 'crmTouches')).length === 5, 4000);
      }
      assert('the poll reads a log of five touches, all past their age', (await onPage(o, 'crmTouches')).length === 5,
        JSON.stringify(await onPage(o, 'crmTouches')));
      await agesOutAndSaves(o, { key: 'fct_crm_touches', list: 'crmTouches', label: '"Log it" whose save ages all five out',
        act: () => logTouch(o, 'P2'),
        check: st => idsOf(st).length === 1 && st[0].note === NOTE && st[0].person_id === 'P2', detail: 'stored: the new touch alone' });
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
    });

    // ══ (b) the same from a copy without colleagues' recent entries ══════════
    await section('(b)', async () => {
      console.log('\n[(b) the same from a tab that does not have what colleagues logged since it read the log]');
      await cleanUp();
      await putKey('fct_crm_people', range('P', 3, PERSON));
      await putKey('fct_crm_opportunities', range('O', 3, OPP));
      await putKey('fct_crm_touches', [...OLD_TOUCHES(), TOUCH('T7', 10), TOUCH('T8', 10)]);
      await putKey('fct_crm_status_log', [...OLD_MOVES(), MOVE('L7', 10), MOVE('L8', 10)]);
      const o = await openPage();
      await crmTab(o, 'people');
      assert('the page holds the 8 touches and the 8 status changes stored',
        (await onPage(o, 'crmTouches')).length === 8 && (await onPage(o, 'crmStatusLog')).length === 8);

      // The user starts logging a call; the cursor stays in the note box.
      await openTouch(o, 'P1');
      // Meanwhile a colleague logs ten calls. Their first save aged the six
      // old ones out, so what is stored is the two recent and their ten.
      const theirTouches = range('CT', 10, id => TOUCH(id, 0.02, 'rep user'));
      await putKey('fct_crm_touches', [TOUCH('T7', 10), TOUCH('T8', 10), ...theirTouches]);
      // The poll comes round while the user is still typing: it stands down.
      {
        const from = o.log.length;
        await o.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        await until(() => getsOf(o, 'fct_crm_touches', from).some(e => e.status), 6000);
        await sleep(500);
      }
      assert('the poll comes round while the note box has the cursor, and leaves the page\'s 8 touches as they were',
        (await onPage(o, 'crmTouches')).length === 8, JSON.stringify(await onPage(o, 'crmTouches')));
      await refusedFromStaleCopy(o, { key: 'fct_crm_touches', list: 'crmTouches', noun: 'logged touches',
        label: '"Log it", its save aging six of the eight touches the tab holds out',
        act: () => clickLogIt(o), again: () => logTouch(o, 'P1'), theirs: idsOf(theirTouches) });

      // The status log is read once, as the page loads.
      const theirMoves = range('CL', 10, id => MOVE(id, 0.02, 'rep user'));
      await putKey('fct_crm_status_log', [MOVE('L7', 10), MOVE('L8', 10), ...theirMoves]);
      await refusedFromStaleCopy(o, { key: 'fct_crm_status_log', list: 'crmStatusLog', noun: 'status changes',
        label: 'a stage change, its save aging six of the eight moves the tab holds out',
        act: () => statusMove(o, 'O1', 'Prospecting', 'Proposal'), again: () => statusMove(o, 'O1', 'Proposal', 'Negotiation'),
        theirs: idsOf(theirMoves) });
      assert('no page errors', o.errors.length === 0, o.errors.join(' | '));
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
