#!/usr/bin/env node
'use strict';
/**
 * The save-error banner on the three job pages (tracker.html, paving.html,
 * kiewit-pinetree.html), and their Trucking tab while its entries have not
 * loaded, in a real browser over the real trucking and data handlers and a
 * real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-save-banner-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       PAGES=tracker.html,paving.html the pages — all three by default)
 *
 * The banner said a change was not saved and stayed up until it was
 * dismissed: after the list it named had loaded, and after a save of that
 * list had landed. It told the person to reload, though the page reads the
 * list again by itself. The Trucking tab said "No trucking entries yet" while
 * its entries were loading, or had failed to load. Checked, in full on Turf
 * and in part on Paving and Kiewit, which share the code:
 *
 *   - the trucking entries' read fails at open: the tab says they could not
 *     be loaded and that the page is trying again; + New Entry sends nothing
 *     and the banner says the page is reading them again; once the page's own
 *     retry has read them, the banner is gone and the tab shows them;
 *   - the contacts' read fails at open: + Add Person sends nothing, and once
 *     the page's retry has read them the banner is gone. A banner about
 *     another list (the trucking entries) stays when the companies load, and
 *     goes when the trucking entries load on the poll;
 *   - the inventory entries' read fails at open: + New Entry sends nothing,
 *     and once the poll has read them the banner is gone and the entry made
 *     again is saved (Paving and Kiewit do not read them again: the banner
 *     says to reload);
 *   - the trucking entries load on the poll as an empty list: the tab says
 *     there are none, no longer that they could not be loaded;
 *   - a trucking save answered 503 shows the server's words, less "Try again
 *     in a moment", and that the change is still on the page and goes with
 *     the next save, or is to be made again if the page stops showing it (its
 *     "Try again" alone read as "make it again", and made again, the entry
 *     was stored twice; "kept locally" was untrue once a poll had put the
 *     stored list back); one that never reached the server says the edits
 *     are kept. Either way the entry stays on the page, the page does
 *     not read the entries again over it, and the next save carries it: once
 *     that save lands the banner is gone and every entry is stored;
 *   - an entry added while its save fails, then typed into, and a box typed
 *     into while one of its keystrokes' saves fails: the row stays, the box
 *     keeps the cursor and what was typed, and the next keystroke's save
 *     stores the entry and the typing (the page used to read the entries
 *     again after a save that failed, and put the stored list back over them);
 *   - a trucking save that fails while an earlier one is on its way: the
 *     earlier one landing does not take the banner down, since the change
 *     that failed is not stored yet; the next save stores it, and the banner
 *     goes;
 *   - the same for a contact, whose saves go through the pages' shared save
 *     (apiPut), on all three pages: its save answered 503 while an earlier
 *     one is on its way. The earlier one landing took the banner down, and
 *     once a poll had put the stored list back, the contact was gone and
 *     nothing on the page said so;
 *   - a contact's save answered 503, then a company's: the banner shows the
 *     message about the companies, and once a company saves, the message
 *     about the contact comes back, since it is still not stored (one
 *     list's save landing took down the banner, and the other's change was
 *     then dropped unseen); once a contact saves, the banner goes. A message
 *     dismissed does not come back (all three pages);
 *   - a contact's save that never reached the server, then a company's
 *     answered 500: each message is about its list, so once a contact and
 *     then a company have saved, the banner goes (said about no list, the
 *     first message came back once the companies' went, though all was
 *     stored); a message about no list, shown before a list's, does not
 *     come back once that list saves (all three pages);
 *   - a refused trucking save, then an entry added while the page reads the
 *     list again: the banner says the entries have not loaded, and once they
 *     have, the refusal's words show again, since the refused add is still
 *     not stored (the banner went); once the add made again is saved, it
 *     goes (all three pages);
 *   - a refused save's banner stays while the page reads the list again, and
 *     goes when that list's next save lands;
 *   - the first trucking read slow, another read the page waits for as it
 *     loads slower still: the tab says the entries are loading, and shows
 *     them as soon as they come.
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
const CO = 'TESTU1FJBBANNER';

// `full`: every check (Turf); Paving and Kiewit share the code and run a part.
// Kiewit shows no CRM tab: its contacts are added by calling the page's own function.
const PAGES = {
  'tracker.html':         { division: 'turf',   prefix: 'fct_',        full: true },
  'paving.html':          { division: 'paving', prefix: 'fct_paving_', full: false },
  'kiewit-pinetree.html': { division: 'kiewit', prefix: 'fct_kiewit_', full: false, noCrmTab: true },
};
const ONLY = (process.env.PAGES || '').split(',').map(s => s.trim()).filter(Boolean);

const pool = new Pool({ connectionString: URL_, max: 4 });
// Neon's tagged template, and its sql(text, params) form.
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const USER = { userId: 1, username: 'anna', name: 'Anna A', companyCode: CO, role: 'admin', isPlatformAdmin: false,
               divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin' }, allowedDivisions: ['turf', 'paving', 'kiewit'] };
const whoOf = r => String((r.headers && (r.headers.authorization || r.headers.Authorization)) || '').replace(/^Bearer\s+/, '') === 'anna' ? USER : null;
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
  data:     require(path.join(ROOT, 'api/data/[key].js')),
  trucking: require(path.join(ROOT, 'api/trucking.js')),
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
  bid:      require(path.join(ROOT, 'api/bid-items.js')),
};
// What the server answers when it could not check a save against what is
// stored (api/lib/wipe-guard.js), word for word.
const UNCHECKED = (() => {
  const { refuseUnchecked } = require(path.join(ROOT, 'api/lib/wipe-guard.js'));
  const out = {}, quiet = console.error;
  console.error = () => {};
  try { refuseUnchecked({ status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } }, 'trucking'); }
  finally { console.error = quiet; }
  return out;
})();

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 500) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    try { if (await cond()) return true; } catch { /* not there yet */ }
    if (Date.now() > end) return false;
    await sleep(100);
  }
}
const sameSet = (a, b) => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');

const server = http.createServer((rq, res) => {
  const f = path.join(ROOT, decodeURIComponent(rq.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});

async function cleanUp() {
  await pool.query('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  for (const t of ['daily_tracking', 'trucking_entries', 'scale_manual_entries', 'bid_items', 'app_data_snapshots', 'companies']) {
    await pool.query(`DELETE FROM ${t} WHERE ${t === 'companies' ? 'code' : 'company_code'} = $1`, [CO]);
  }
}
const putKey = (key, value) => pool.query(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await pool.query('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.rows.length ? r.rows[0].value : undefined; };
const day = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

const LISTS = {
  employees: [{ name: 'Dale Hart', non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Laborer' }],
  job_classes: ['Laborer', 'Driver'], equipment: [{ name: 'Tri-Axle', unit_cost: 95 }], suppliers: [{ name: 'Acme', state: 'PA' }],
  field_types: ['Install'], cost_codes: [{ value: 'Turf', description: 'Turf' }],
};
const JOB = (id, name) => ({ id, 'project-name': name, status: 'In Progress', 'contract-amount': '100000', 'start-date': day(200), 'end-date': day(-30),
  bidItems: [{ id: 'b1-' + id, cost_code: 'Turf', sub_code: 'Install', unit: 'SF', quantity: '1000', unit_cost: '5', change_orders: [] }] });
const TR = (id, n) => ({ id, tr_number: 'TR-' + String(n).padStart(4, '0'), driver: 'Dale Hart', truck_type: 'Tri-Axle', project_id: '',
  date: day(10 + n), material_hauled: 'Stone', loads: '3', rate: '95', hours: '6', status: 'pending', notes: '', cost_code: '', sub_code: '' });
const PERSON = (id, name) => ({ id, tag: '', lead_contact: '', name, company: 'Acme Turf', work_email: '', title: '', contact_type: '',
  work_phone: '', work_website: '', address: '', city: '', state: '', zip: '', linkedin: '', personal_interest: '', turf_product: '', description: '' });
const COMPANY = (id, name) => ({ id, tag: '', lead_contact: '', company_name: name, contact_type: 'Contractor',
  work_phone: '', email_domain: '', work_website: '', address: '', city: 'Erie', state: 'PA', zip: '', field_type: '', field_size: '',
  personal_interest: '', turf_product: '' });

/** Two jobs, the lists, the trucking entries given, two contacts and two companies. */
async function seed(cfg, trucking) {
  await cleanUp();
  const P = cfg.prefix, DV = cfg.division;
  // The company, which the trucking entries' table (the handler's mirror of the list) refers to.
  await pool.query("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test U1 banner', $2)", [CO, ['turf', 'paving', 'kiewit']]);
  await putKey(P + 'lists', LISTS);
  await putKey(P + 'project_j1', JOB('j1', 'Job One'));
  await putKey(P + 'project_j2', JOB('j2', 'Job Two'));
  await putKey(P + 'projects_index', DV === 'turf' ? { ids: ['j1', 'j2'], archived: [], _ts: Date.now() - 5000 } : { ids: ['j1', 'j2'], _ts: Date.now() - 5000 });
  await putKey('fct_trucking:' + DV, trucking);
  await putKey(P + 'crm_people', [PERSON('p1', 'Pat One'), PERSON('p2', 'Pam Two')]);
  await putKey(P + 'crm_companies', [COMPANY('c1', 'Acme Turf'), COMPANY('c2', 'Erie Sports')]);
  await putKey(P + 'scale_manual', []);
  await putKey(P + 'soe_units', {});
}

/** A request handed to the real handler as the server would: its answer, for the page and the log. */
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
/** Every read of `key` answered only once the function returned is called. */
function hold(ctl, key) {
  let release;
  ctl.held = ctl.held || {};
  ctl.held[key] = new Promise(r => { release = r; });
  return () => { delete ctl.held[key]; release(); };
}
/** The next save of `key` handled only once the function returned is called. */
function holdPut(ctl, key) {
  let release;
  ctl.heldPut = ctl.heldPut || {};
  ctl.heldPut[key] = new Promise(r => { release = r; });
  return () => release();
}
/**
 * The page opened. `ctl`, changed by the test as it goes, keyed by 'trucking'
 * for the trucking entries and by data key otherwise: `fail`, reads answered
 * 503; `held`, reads answered only once released (hold); `heldPut`, the next
 * save handled only once released (holdPut); `answerPut`, saves answered so
 * instead of stored; `dropPut`, the next save never reaching the server. `wait` false: returned as soon as the page is open, not once it has
 * loaded.
 */
async function openPage(file, cfg, ctl, wait = true) {
  ctl.fail = ctl.fail || new Set();
  ctl.held = ctl.held || {};
  ctl.heldPut = ctl.heldPut || {};
  ctl.answerPut = ctl.answerPut || {};
  ctl.dropPut = ctl.dropPut || new Set();
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);   // a control that is not there fails the scenario soon
  const errors = [], log = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ user, division }) => {
    localStorage.setItem('fct_token', user.username);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The polls are run by hand here.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { user: USER, division: cfg.division });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const q = Object.fromEntries(url.searchParams);
    const headers = Object.assign({}, rq.headers());
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const key = p === '/api/trucking' ? 'trucking' : p.startsWith('/api/data/') ? decodeURIComponent(p.slice('/api/data/'.length)) : null;
    if (key !== null) {
      const e = { m, key, t: Date.now(), force: q.force === '1', status: 0 };
      log.push(e);
      if (m === 'GET' && ctl.fail.has(key)) { e.status = 503; e.done = Date.now(); return json({ error: 'Database error', detail: 'test: this read fails' }, 503); }
      if (m === 'GET' && ctl.held[key]) await ctl.held[key];
      if (m === 'PUT' && ctl.heldPut[key]) { const h = ctl.heldPut[key]; delete ctl.heldPut[key]; await h; }
      if (m === 'PUT' && ctl.dropPut.has(key)) { ctl.dropPut.delete(key); e.status = -1; e.done = Date.now(); return route.abort('failed').catch(() => {}); }
      if (m === 'PUT' && ctl.answerPut[key]) { const a = ctl.answerPut[key]; e.status = a.status; e.answer = a.body; e.done = Date.now(); return json(a.body, a.status); }
      const out = await viaHandler(key === 'trucking' ? H.trucking : H.data, route, key === 'trucking' ? q : { ...q, key }, headers);
      e.status = out.status; e.answer = out.body; e.done = Date.now();
      return;
    }
    if (p === '/api/daily-rows') return viaHandler(H.rows, route, q, headers);
    if (p === '/api/bid-items')  return viaHandler(H.bid, route, q, headers);
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    return json({});
  });
  await page.goto(BASE + '/' + file, { timeout: 40000 });
  if (wait) {
    await page.waitForFunction(() => typeof _bootReady !== 'undefined', null, { timeout: 40000 });
    await page.evaluate(() => _bootReady.then(() => true, () => true));
    await quiet(log);
  }
  return { ctx, page, errors, log };
}
// No request for 1.5 s: the load and its follow-ups are in.
async function quiet(log, ms = 1500) {
  let last = -1;
  await until(async () => { const n = log.length; const done = n === last; last = n; if (!done) await sleep(ms); return done; }, 60000);
}
const banner = page => page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? document.getElementById('save-error-msg').textContent : '';
});
const dismiss = page => page.evaluate(() => { const b = document.getElementById('save-error-banner'); if (b) b.style.display = 'none'; });
const puts = (log, key, since = 0) => log.slice(since).filter(e => e.m === 'PUT' && e.key === key);
const readOk = (log, key, since = 0) => log.slice(since).some(e => e.m === 'GET' && e.key === key && e.status === 200);
const notLoaded = what => `⚠ The ${what} have not loaded from the server, so that change was not saved. The page is reading them again: make the change once they show.`;
const KEPT = '⚠ Changes could not be saved to the server. Your edits are kept locally.';
const TR_FAILED = 'The trucking entries could not be loaded from the server. The page is trying again.';
const TR_LOADING = 'Loading trucking entries…';

// The page's own controls.
const ADD_TR = '#trucking-root button[onclick="addTR()"]';
const trShown = page => page.$$eval('#trucking-root .del-btn[data-tab="trucking"][data-tr-id]', bs => [...new Set(bs.map(b => b.dataset.trId))]);
const trBody = page => page.evaluate(() => ((document.querySelector('#trucking-root tbody') || {}).textContent || '').replace(/\s+/g, ' ').trim());
async function openTab(page, tab) { await page.click(`.tab-btn[data-tab="${tab}"]`); await sleep(600); }
/** + Add Person: from the CRM tab's Contacts, or, on a page that shows no CRM tab, the page's own function. */
async function addPerson(page, cfg) {
  if (cfg.noCrmTab) return page.evaluate(() => addCrmPerson());
  await page.click('.tab-btn[data-tab="crm"]');
  await page.click('.crm-sub-btn[data-crm-tab="people"]');
  await sleep(300);
  await page.click('#crm-people-root button[onclick="addCrmPerson()"]');
}
// A tab coming back into view runs the polls; nothing may hold the focus, or
// they stand down.
async function poll(page) {
  await page.evaluate(() => {
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    document.dispatchEvent(new Event('visibilitychange'));
  });
}
async function addTrucking(page, log) {
  const mark = log.length;
  await page.click(ADD_TR);
  await until(() => puts(log, 'trucking', mark).some(e => e.done), 8000);
  await sleep(300);
  return puts(log, 'trucking', mark);
}

/**
 * The trucking entries' read fails at open; the page's own retry reads them.
 */
async function truckingRetry(file, cfg) {
  console.log(`\n[${file}: the trucking entries' read fails at open; the page reads them again]`);
  await seed(cfg, [TR('t1', 1), TR('t2', 2), TR('t3', 3), TR('t4', 4)]);
  const ctl = { fail: new Set(['trucking']) };
  const { ctx, page, errors, log } = await openPage(file, cfg, ctl);
  try {
    await openTab(page, 'trucking');
    const body = await trBody(page);
    assert('the Trucking tab says the entries could not be loaded and that the page is trying again', body.includes(TR_FAILED) && !/No trucking entries/.test(body), body);
    let mark = log.length;
    await page.click(ADD_TR);
    await sleep(1000);
    assert('+ New Entry sends nothing', puts(log, 'trucking', mark).length === 0, JSON.stringify(puts(log, 'trucking', mark).map(e => e.status)));
    assert('… and the banner says the page is reading them again, to make the change once they show', await banner(page) === notLoaded('trucking entries'), await banner(page));
    mark = log.length;
    ctl.fail.delete('trucking');
    // The page reads again 2, 5, 15 and 30 seconds apart.
    assert('the page reads them again by itself', await until(() => readOk(log, 'trucking', mark), 40000));
    assert('… and the banner is gone', await until(async () => (await banner(page)) === '', 3000), await banner(page));
    assert('… and the tab shows the 4 stored, without its note', await until(async () => sameSet(await trShown(page), ['t1', 't2', 't3', 't4']), 5000)
      && !(await trBody(page)).includes(TR_FAILED), JSON.stringify(await trShown(page)));
    const sent = await addTrucking(page, log);
    assert('… and + New Entry saves', sent.length === 1 && sent[0].status === 200, JSON.stringify(sent.map(e => [e.status, e.answer])));
    assert('… with no banner', await banner(page) === '', await banner(page));
    assert('no error on the page', errors.length === 0, [...new Set(errors)].join(' | '));
  } finally {
    await ctx.close();
  }
}

/**
 * The contacts, the CRM companies and the trucking entries all fail to read at
 * open: each banner goes when its own list loads, and stays when another does.
 */
async function bannerPerList(file, cfg) {
  console.log(`\n[${file}: a banner goes when its own list loads, and stays when another does]`);
  const P = cfg.prefix, PEOPLE = P + 'crm_people', COS = P + 'crm_companies';
  await seed(cfg, [TR('t1', 1), TR('t2', 2)]);
  const ctl = { fail: new Set(['trucking', PEOPLE, COS]) };
  const { ctx, page, errors, log } = await openPage(file, cfg, ctl);
  try {
    let mark = log.length;
    await addPerson(page, cfg);
    await sleep(1000);
    assert('contacts not loaded: + Add Person sends nothing', puts(log, PEOPLE, mark).length === 0, JSON.stringify(puts(log, PEOPLE, mark).map(e => e.status)));
    assert('… and the banner says the page is reading them again', await banner(page) === notLoaded('contacts'), await banner(page));
    mark = log.length;
    ctl.fail.delete(PEOPLE);
    assert('the page reads the contacts again by itself', await until(() => readOk(log, PEOPLE, mark), 40000));
    assert('… and the banner is gone', await until(async () => (await banner(page)) === '', 3000), await banner(page));
    if (!cfg.full) return;

    await openTab(page, 'trucking');
    await page.click(ADD_TR);
    await sleep(800);
    assert('trucking entries not loaded: + New Entry says so', await banner(page) === notLoaded('trucking entries'), await banner(page));
    mark = log.length;
    ctl.fail.delete(COS);
    await poll(page);
    assert('the poll reads the CRM companies', await until(() => readOk(log, COS, mark), 10000));
    await sleep(800);
    assert('… and the banner about the trucking entries stays', await banner(page) === notLoaded('trucking entries'), await banner(page));
    mark = log.length;
    ctl.fail.delete('trucking');
    await poll(page);
    assert('the poll reads the trucking entries', await until(() => readOk(log, 'trucking', mark), 10000));
    assert('… and the banner is gone', await until(async () => (await banner(page)) === '', 3000), await banner(page));
    assert('… and the tab shows them, without its note', await until(async () => sameSet(await trShown(page), ['t1', 't2']), 5000)
      && !(await trBody(page)).includes(TR_FAILED), JSON.stringify(await trShown(page)));
    assert('no error on the page', errors.length === 0, [...new Set(errors)].join(' | '));
  } finally {
    await ctx.close();
  }
}

/**
 * The inventory entries' read fails at open, and + New Entry is refused: once
 * the poll reads them, the banner saying they had not loaded is gone, and the
 * entry made again is saved.
 */
async function inventoryOnPoll(file, cfg) {
  console.log(`\n[${file}: inventory entries not loaded at open; the poll reads them]`);
  const KI = cfg.prefix + 'inventory';
  await seed(cfg, [TR('t1', 1)]);
  const ctl = { fail: new Set([KI]) };
  const { ctx, page, errors, log } = await openPage(file, cfg, ctl);
  try {
    let mark = log.length;
    await page.evaluate(() => addINV());
    await sleep(800);
    assert('inventory not loaded: + New Entry sends nothing', puts(log, KI, mark).length === 0, JSON.stringify(puts(log, KI, mark).map(e => e.status)));
    if (!cfg.full) {
      // Paving and Kiewit do not read the inventory entries again by themselves.
      assert('… and the banner says to reload the page, then make it again', await banner(page) === '⚠ The inventory entries have not loaded '
        + 'from the server, so that change was not saved. Reload the page, then make it again.', await banner(page));
      return;
    }
    assert('… and the banner says the page is reading them again', await banner(page) === notLoaded('inventory entries'), await banner(page));
    mark = log.length;
    ctl.fail.delete(KI);
    await poll(page);
    assert('the poll reads the inventory entries', await until(() => readOk(log, KI, mark), 10000));
    assert('… and the banner is gone', await until(async () => (await banner(page)) === '', 3000), await banner(page));
    mark = log.length;
    await page.evaluate(() => addINV());
    assert('+ New Entry, made again, is saved (200)', await until(() => puts(log, KI, mark).some(e => e.done && e.status === 200), 8000),
      JSON.stringify(puts(log, KI, mark).map(e => e.status)));
    assert('no error on the page', errors.length === 0, [...new Set(errors)].join(' | '));
  } finally {
    await ctx.close();
  }
}

/**
 * No trucking entries stored, and the read fails at open: once the poll reads
 * the empty list, the tab says there are none.
 */
async function emptyOnPoll(file, cfg) {
  console.log(`\n[${file}: no trucking entries stored; the poll reads them after a read that failed]`);
  await seed(cfg, []);
  const ctl = { fail: new Set(['trucking']) };
  const { ctx, page, errors, log } = await openPage(file, cfg, ctl);
  try {
    await openTab(page, 'trucking');
    assert('the tab says the entries could not be loaded', (await trBody(page)).includes(TR_FAILED), await trBody(page));
    const mark = log.length;
    ctl.fail.delete('trucking');
    await poll(page);
    assert('the poll reads them', await until(() => readOk(log, 'trucking', mark), 10000));
    assert('… and the tab says there are none, no longer that they could not be loaded',
      await until(async () => /No trucking entries yet/.test(await trBody(page)) && !(await trBody(page)).includes(TR_FAILED), 5000), await trBody(page));
    assert('no error on the page', errors.length === 0, [...new Set(errors)].join(' | '));
  } finally {
    await ctx.close();
  }
}

/** No read of the trucking entries in the log since `mark`. */
const noTruckingRead = (log, mark) => !log.slice(mark).some(e => e.m === 'GET' && e.key === 'trucking');

/**
 * A loaded list: a trucking save answered 503, then one that never reaches
 * the server, then one that lands. The entries whose saves failed stay on the
 * page, and the page does not read the entries again over them: the save that
 * lands carries them, and the banner goes.
 */
async function truckingSaveFails(file, cfg) {
  console.log(`\n[${file}: trucking saves that fail, then one that lands]`);
  const TK = 'fct_trucking:' + cfg.division;
  await seed(cfg, [TR('t1', 1), TR('t2', 2)]);
  const ctl = {};
  const { ctx, page, errors, log } = await openPage(file, cfg, ctl);
  try {
    await openTab(page, 'trucking');
    await page.waitForSelector(ADD_TR, { timeout: 10000 });
    ctl.answerPut.trucking = UNCHECKED;
    let mark = log.length;
    let sent = await addTrucking(page, log);
    delete ctl.answerPut.trucking;
    assert('(control) the save is answered 503, as the server answers one it could not check', sent.length === 1 && sent[0].status === 503, JSON.stringify(sent.map(e => e.status)));
    assert('… and the banner shows the server\'s words, and that the change is still on the page and goes with the next save',
      await banner(page) === '⚠ ' + UNCHECKED.body.detail.replace(/\s*Try again in a moment\.?\s*$/, '') + ' The change is still on this page and goes with the next save; if the page stops showing it, make it again.', await banner(page));
    await sleep(2500);   // the page read the entries again 2 s after such a save
    assert('… the entry stays on the page, and the page does not read the entries again over it',
      (await trShown(page)).length === 3 && noTruckingRead(log, mark), JSON.stringify([await trShown(page), log.slice(mark).map(e => [e.m, e.key, e.status])]));
    ctl.dropPut.add('trucking');
    mark = log.length;
    sent = await addTrucking(page, log);
    assert('(control) the next save never reaches the server', sent.length === 1 && sent[0].status === -1, JSON.stringify(sent.map(e => e.status)));
    assert('… and the banner says the edits are kept', await banner(page) === KEPT, await banner(page));
    await sleep(2500);
    assert('… both entries stay on the page, and the page does not read the entries again',
      (await trShown(page)).length === 4 && noTruckingRead(log, mark), JSON.stringify([await trShown(page), log.slice(mark).map(e => [e.m, e.key, e.status])]));
    const shown = await trShown(page);
    sent = await addTrucking(page, log);
    assert('the next entry\'s save lands', sent.length === 1 && sent[0].status === 200, JSON.stringify(sent.map(e => [e.status, e.answer])));
    assert('… and the banner is gone', await until(async () => (await banner(page)) === '', 3000), await banner(page));
    const st = await getKey(TK);
    assert('… stored: the 2 entries, the two whose saves failed, and the new one',
      Array.isArray(st) && st.length === 5 && shown.every(id => st.some(e => e.id === id)), JSON.stringify((st || []).map(e => e.id)));
    assert('no error on the page', errors.length === 0, [...new Set(errors)].join(' | '));
  } finally {
    await ctx.close();
  }
}

/**
 * Typing through a save that failed. An entry added while its save fails,
 * then typed into; then a box typed into while one keystroke's save fails.
 * The row stays, the box keeps the cursor and what was typed, and the next
 * keystroke's save stores it all.
 */
async function truckingTypeThroughFailure(file, cfg) {
  console.log(`\n[${file}: typing into the trucking entries through a save that failed]`);
  const TK = 'fct_trucking:' + cfg.division;
  await seed(cfg, [TR('t1', 1), TR('t2', 2)]);
  const ctl = {};
  const { ctx, page, errors, log } = await openPage(file, cfg, ctl);
  const box = (id, field) => `#trucking-root input[data-tr-id="${id}"][data-tr-field="${field}"]`;
  const focusedOn = (id, field) => page.evaluate(([id, field]) => {
    const a = document.activeElement;
    return !!a && a.dataset.trId === id && a.dataset.trField === field ? a.value : null;
  }, [id, field]);
  const typeOne = async ch => {
    const at = log.length;
    await page.keyboard.type(ch);
    await until(() => puts(log, 'trucking', at).some(e => e.done), 8000);
    return puts(log, 'trucking', at);
  };
  try {
    await openTab(page, 'trucking');
    await page.waitForSelector(ADD_TR, { timeout: 10000 });
    ctl.dropPut.add('trucking');
    let mark = log.length;
    let sent = await addTrucking(page, log);
    const a = (await trShown(page)).find(id => id !== 't1' && id !== 't2');
    assert('(control) the new entry\'s save never reaches the server', sent.length === 1 && sent[0].status === -1 && !!a, JSON.stringify(sent.map(e => e.status)));
    await page.click(box(a, 'material_hauled'));
    for (const ch of 'Gravel') await typeOne(ch);
    await sleep(2500);   // the page read the entries again 2 s after such a save
    assert('the new row stays, and its box keeps the cursor and what was typed',
      (await trShown(page)).includes(a) && await focusedOn(a, 'material_hauled') === 'Gravel', JSON.stringify([await trShown(page), await focusedOn(a, 'material_hauled')]));
    const typed = puts(log, 'trucking', mark).slice(1);
    assert('… each keystroke\'s save lands, and the page does not read the entries again',
      typed.length === 6 && typed.every(e => e.status === 200) && noTruckingRead(log, mark), JSON.stringify([typed.map(e => e.status), log.slice(mark).filter(e => e.m === 'GET').map(e => [e.key, e.status])]));
    assert('… the banner is gone', await banner(page) === '', await banner(page));
    let st = await getKey(TK);
    let got = (st || []).find(e => e.id === a);
    assert('… stored: the 2 entries and the new one, with what was typed',
      Array.isArray(st) && st.length === 3 && !!got && got.material_hauled === 'Gravel', JSON.stringify((st || []).map(e => [e.id, e.material_hauled])));
    mark = log.length;
    await page.click(box('t1', 'notes'));
    sent = await typeOne('a');
    assert('(control) the first keystroke\'s save lands', sent.length === 1 && sent[0].status === 200, JSON.stringify(sent.map(e => e.status)));
    ctl.dropPut.add('trucking');
    sent = await typeOne('b');
    assert('(control) the second keystroke\'s save never reaches the server', sent.length === 1 && sent[0].status === -1, JSON.stringify(sent.map(e => e.status)));
    // The page hears of it a moment after the request is cut.
    assert('… the banner says the edits are kept', await until(async () => (await banner(page)) === KEPT, 3000), await banner(page));
    sent = await typeOne('c');
    await sleep(2500);
    assert('the box keeps the cursor and what was typed', await focusedOn('t1', 'notes') === 'abc', JSON.stringify(await focusedOn('t1', 'notes')));
    assert('… the third keystroke\'s save lands, the page does not read the entries again, and the banner is gone',
      sent.length === 1 && sent[0].status === 200 && noTruckingRead(log, mark) && await banner(page) === '', JSON.stringify([sent.map(e => e.status), await banner(page)]));
    st = await getKey(TK);
    got = (st || []).find(e => e.id === 't1');
    assert('… stored: what was typed, whole', !!got && got.notes === 'abc' && st.length === 3, JSON.stringify((st || []).map(e => [e.id, e.notes])));
    assert('no error on the page', errors.length === 0, [...new Set(errors)].join(' | '));
  } finally {
    await ctx.close();
  }
}

/**
 * A trucking save on its way when the next one fails: the first landing does
 * not take the banner down, since the second change is not stored yet; the
 * next save stores it, and the banner goes.
 */
async function truckingSaveFailsBesideOne(file, cfg) {
  console.log(`\n[${file}: a trucking save fails while an earlier one is on its way]`);
  const TK = 'fct_trucking:' + cfg.division;
  await seed(cfg, [TR('t1', 1), TR('t2', 2)]);
  const ctl = {};
  const { ctx, page, errors, log } = await openPage(file, cfg, ctl);
  let release = () => {};
  try {
    await openTab(page, 'trucking');
    await page.waitForSelector(ADD_TR, { timeout: 10000 });
    release = holdPut(ctl, 'trucking');
    const mark = log.length;
    await page.click(ADD_TR);
    await until(() => puts(log, 'trucking', mark).length === 1, 5000);
    const first = puts(log, 'trucking', mark)[0] || {};
    const withA = await trShown(page);
    const a = withA.find(id => id !== 't1' && id !== 't2');
    ctl.dropPut.add('trucking');
    await page.click(ADD_TR);
    await until(() => puts(log, 'trucking', mark).some(e => e.status === -1), 5000);
    const b = (await trShown(page)).find(id => !withA.includes(id));
    assert('(control) the first save is on its way, the second never reaches the server',
      puts(log, 'trucking', mark).map(e => e.status).join() === '0,-1' && !!a && !!b, JSON.stringify(puts(log, 'trucking', mark).map(e => e.status)));
    assert('… the banner says the edits are kept', await until(async () => (await banner(page)) === KEPT, 3000), await banner(page));
    release();
    assert('the first save lands', await until(() => first.status === 200, 8000), String(first.status));
    await sleep(500);
    assert('… and the banner stays: the second change is not stored yet', await banner(page) === KEPT, await banner(page));
    assert('… both entries stay on the page, and the page does not read the entries again',
      sameSet(await trShown(page), ['t1', 't2', a, b]) && noTruckingRead(log, mark), JSON.stringify(await trShown(page)));
    const sent = await addTrucking(page, log);
    assert('the next entry\'s save lands, and the banner is gone', sent.length === 1 && sent[0].status === 200
      && await until(async () => (await banner(page)) === '', 3000), JSON.stringify([sent.map(e => e.status), await banner(page)]));
    const st = await getKey(TK);
    assert('… stored: the 2 entries, both changes, and the new one',
      Array.isArray(st) && st.length === 5 && ['t1', 't2', a, b].every(id => st.some(e => e.id === id)),
      JSON.stringify((st || []).map(e => e.id)));
    assert('no error on the page', errors.length === 0, [...new Set(errors)].join(' | '));
  } finally {
    release();
    await ctx.close();
  }
}

/**
 * A contact's save answered 503 while an earlier one is on its way: the first
 * landing does not take the banner down, since the second contact is not
 * stored yet; the next save stores it, and the banner goes.
 */
async function contactSaveFailsBesideOne(file, cfg) {
  console.log(`\n[${file}: a contact's save fails while an earlier one is on its way]`);
  const PEOPLE = cfg.prefix + 'crm_people';
  const SAID = '⚠ ' + UNCHECKED.body.detail.replace(/\s*Try again in a moment\.?\s*$/, '')
    + ' The change is still on this page and goes with the next save; if the page stops showing it, make it again.';
  await seed(cfg, [TR('t1', 1)]);
  const ctl = {};
  const { ctx, page, errors, log } = await openPage(file, cfg, ctl);
  let release = () => {};
  try {
    // Kiewit shows no CRM tab, and reads its contacts when first asked for.
    await page.evaluate(() => _crmLoaded.people || _crmRead('people'));
    assert('(control) the contacts are loaded', await until(() => page.evaluate(() => _crmLoaded.people), 8000));
    release = holdPut(ctl, PEOPLE);
    const mark = log.length;
    await addPerson(page, cfg);
    await until(() => puts(log, PEOPLE, mark).length === 1, 5000);
    const first = puts(log, PEOPLE, mark)[0] || {};
    ctl.answerPut[PEOPLE] = UNCHECKED;
    await addPerson(page, cfg);
    await until(() => puts(log, PEOPLE, mark).some(e => e.status === 503), 5000);
    delete ctl.answerPut[PEOPLE];
    assert('(control) the first save is on its way, the second is answered 503, as the server answers one it could not check',
      puts(log, PEOPLE, mark).map(e => e.status).join() === '0,503', JSON.stringify(puts(log, PEOPLE, mark).map(e => e.status)));
    assert('… the banner shows the server\'s words, and that the change is still on the page',
      await until(async () => (await banner(page)) === SAID, 3000), await banner(page));
    release();
    assert('the first save lands', await until(() => first.status === 200, 8000), String(first.status));
    await sleep(500);
    assert('… and the banner stays: the second contact is not stored yet', await banner(page) === SAID, await banner(page));
    let st = await getKey(PEOPLE);
    assert('(control) stored: the 2 contacts and the first added', Array.isArray(st) && st.length === 3, JSON.stringify((st || []).map(e => e.id)));
    const at = log.length;
    await addPerson(page, cfg);
    await until(() => puts(log, PEOPLE, at).some(e => e.done), 8000);
    const sent = puts(log, PEOPLE, at);
    assert('the next contact\'s save lands, and the banner is gone', sent.length === 1 && sent[0].status === 200
      && await until(async () => (await banner(page)) === '', 3000), JSON.stringify([sent.map(e => e.status), await banner(page)]));
    st = await getKey(PEOPLE);
    assert('… stored: the 2 contacts and the 3 added', Array.isArray(st) && st.length === 5, JSON.stringify((st || []).map(e => e.id)));
    assert('no error on the page', errors.length === 0, [...new Set(errors)].join(' | '));
  } finally {
    release();
    await ctx.close();
  }
}

/**
 * A contact's save and then a company's answered 503: once a company saves,
 * the banner says again that the contact is not saved; once a contact saves,
 * it goes. Dismissed, a message does not come back.
 */
async function twoListsOneBanner(file, cfg) {
  console.log(`\n[${file}: a contact's save fails, then a company's; then a company saves]`);
  const PEOPLE = cfg.prefix + 'crm_people', COS = cfg.prefix + 'crm_companies';
  const SAID = '⚠ ' + UNCHECKED.body.detail.replace(/\s*Try again in a moment\.?\s*$/, '')
    + ' The change is still on this page and goes with the next save; if the page stops showing it, make it again.';
  await seed(cfg, [TR('t1', 1)]);
  const ctl = {};
  const { ctx, page, errors, log } = await openPage(file, cfg, ctl);
  const bannerList = () => page.evaluate(() => document.getElementById('save-error-banner').dataset.list);
  const addCompany = () => page.evaluate(() => addCrmCompany());
  const settled = async (key, at) => { await until(() => puts(log, key, at).some(e => e.done), 8000); await sleep(300); return puts(log, key, at); };
  const failing = async (key, add) => {
    ctl.answerPut[key] = UNCHECKED;
    const at = log.length;
    await add();
    const sent = await settled(key, at);
    delete ctl.answerPut[key];
    return sent;
  };
  try {
    // Kiewit shows no CRM tab, and reads its lists when first asked for.
    await page.evaluate(() => Promise.all([_crmLoaded.people || _crmRead('people'), _crmLoaded.companies || _crmRead('companies')]));
    assert('(control) the contacts and companies are loaded', await until(() => page.evaluate(() => _crmLoaded.people && _crmLoaded.companies), 8000));
    const p1 = await failing(PEOPLE, () => addPerson(page, cfg));
    const c1 = await failing(COS, addCompany);
    assert('(control) a contact\'s save and then a company\'s are answered 503',
      p1.length === 1 && p1[0].status === 503 && c1.length === 1 && c1[0].status === 503, JSON.stringify([p1.map(e => e.status), c1.map(e => e.status)]));
    assert('… the banner shows the message about the companies', await banner(page) === SAID && await bannerList() === COS,
      JSON.stringify([await banner(page), await bannerList()]));
    let at = log.length;
    await addCompany();
    let sent = await settled(COS, at);
    assert('the next company\'s save lands (200)', sent.length === 1 && sent[0].status === 200, JSON.stringify(sent.map(e => e.status)));
    assert('… and the banner shows again the message about the contact, which is still not stored',
      await banner(page) === SAID && await bannerList() === PEOPLE, JSON.stringify([await banner(page), await bannerList()]));
    at = log.length;
    await addPerson(page, cfg);
    sent = await settled(PEOPLE, at);
    assert('the next contact\'s save lands, and the banner is gone', sent.length === 1 && sent[0].status === 200
      && await until(async () => (await banner(page)) === '', 3000), JSON.stringify([sent.map(e => e.status), await banner(page)]));
    const people = await getKey(PEOPLE), cos = await getKey(COS);
    assert('… stored: the 2 contacts and the 2 added, the 2 companies and the 2 added',
      Array.isArray(people) && people.length === 4 && Array.isArray(cos) && cos.length === 4,
      JSON.stringify([(people || []).map(e => e.id), (cos || []).map(e => e.id)]));
    // Dismissed, a message does not come back.
    await failing(PEOPLE, () => addPerson(page, cfg));
    await page.click('#save-error-banner button');
    assert('(control) a contact\'s save answered 503, and the banner dismissed', await banner(page) === '', await banner(page));
    await failing(COS, addCompany);
    assert('(control) then a company\'s save answered 503: the banner shows it', await banner(page) === SAID && await bannerList() === COS,
      JSON.stringify([await banner(page), await bannerList()]));
    at = log.length;
    await addCompany();
    sent = await settled(COS, at);
    assert('once a company saves, the banner goes: the message dismissed does not come back', sent.length === 1 && sent[0].status === 200
      && await until(async () => (await banner(page)) === '', 3000), JSON.stringify([sent.map(e => e.status), await banner(page)]));
    assert('no error on the page', errors.length === 0, [...new Set(errors)].join(' | '));
  } finally {
    await ctx.close();
  }
}

/**
 * A contact's save never reached the server, then a company's was answered
 * 500: both messages are about their lists, and once a contact and a company
 * have saved, the banner goes. A message about no list does not come back
 * once a message shown over it goes.
 */
async function noListMessage(file, cfg) {
  console.log(`\n[${file}: a contact's save never reaches the server, a company's fails; then both save]`);
  const PEOPLE = cfg.prefix + 'crm_people', COS = cfg.prefix + 'crm_companies';
  const SAID = '⚠ ' + UNCHECKED.body.detail.replace(/\s*Try again in a moment\.?\s*$/, '')
    + ' The change is still on this page and goes with the next save; if the page stops showing it, make it again.';
  // As the page words a purchase order not created: a message about no list.
  const PO = 'The purchase order was not created. Check the connection and try again.';
  await seed(cfg, [TR('t1', 1)]);
  const ctl = {};
  const { ctx, page, errors, log } = await openPage(file, cfg, ctl);
  const bannerList = () => page.evaluate(() => document.getElementById('save-error-banner').dataset.list);
  const addCompany = () => page.evaluate(() => addCrmCompany());
  const settled = async (key, at) => { await until(() => puts(log, key, at).some(e => e.done), 8000); await sleep(300); return puts(log, key, at); };
  const shows = async () => JSON.stringify([await banner(page), await bannerList()]);
  try {
    // Kiewit shows no CRM tab, and reads its lists when first asked for.
    await page.evaluate(() => Promise.all([_crmLoaded.people || _crmRead('people'), _crmLoaded.companies || _crmRead('companies')]));
    assert('(control) the contacts and companies are loaded', await until(() => page.evaluate(() => _crmLoaded.people && _crmLoaded.companies), 8000));
    ctl.dropPut.add(PEOPLE);
    let at = log.length;
    await addPerson(page, cfg);
    let sent = await settled(PEOPLE, at);
    assert('(control) a contact\'s save never reaches the server', sent.length === 1 && sent[0].status === -1, JSON.stringify(sent.map(e => e.status)));
    assert('… the banner says the edits are kept, about the contacts', await banner(page) === KEPT && await bannerList() === PEOPLE, await shows());
    ctl.answerPut[COS] = { status: 500, body: { error: 'Server error' } };
    at = log.length;
    await addCompany();
    sent = await settled(COS, at);
    delete ctl.answerPut[COS];
    assert('(control) then a company\'s save is answered 500', sent.length === 1 && sent[0].status === 500, JSON.stringify(sent.map(e => e.status)));
    assert('… the banner says the edits are kept, about the companies', await banner(page) === KEPT && await bannerList() === COS, await shows());
    at = log.length;
    await addPerson(page, cfg);
    sent = await settled(PEOPLE, at);
    assert('the next contact\'s save lands (200)', sent.length === 1 && sent[0].status === 200, JSON.stringify(sent.map(e => e.status)));
    assert('… and the banner still says so about the companies, which are not stored yet', await banner(page) === KEPT && await bannerList() === COS,
      await shows());
    at = log.length;
    await addCompany();
    sent = await settled(COS, at);
    assert('the next company\'s save lands, and the banner is gone: nothing is left unsaved',
      sent.length === 1 && sent[0].status === 200 && await until(async () => (await banner(page)) === '', 3000),
      JSON.stringify(sent.map(e => e.status)) + ' ' + await shows());
    const people = await getKey(PEOPLE), cos = await getKey(COS);
    assert('… stored: the 2 contacts and the 2 added, the 2 companies and the 2 added',
      Array.isArray(people) && people.length === 4 && Array.isArray(cos) && cos.length === 4,
      JSON.stringify([(people || []).map(e => e.id), (cos || []).map(e => e.id)]));
    await page.evaluate(t => _showSaveError(false, t, false), PO);
    assert('(control) a message about no list shows', await banner(page) === '⚠ ' + PO && await bannerList() === '', await shows());
    ctl.answerPut[PEOPLE] = UNCHECKED;
    at = log.length;
    await addPerson(page, cfg);
    sent = await settled(PEOPLE, at);
    delete ctl.answerPut[PEOPLE];
    assert('(control) then a contact\'s save answered 503: the banner shows it', sent.length === 1 && sent[0].status === 503
      && await banner(page) === SAID && await bannerList() === PEOPLE, await shows());
    at = log.length;
    await addPerson(page, cfg);
    sent = await settled(PEOPLE, at);
    assert('once a contact saves, the banner goes: the message about no list does not come back',
      sent.length === 1 && sent[0].status === 200 && await until(async () => (await banner(page)) === '', 3000),
      JSON.stringify(sent.map(e => e.status)) + ' ' + await shows());
    assert('no error on the page', errors.length === 0, [...new Set(errors)].join(' | '));
  } finally {
    await ctx.close();
  }
}

/**
 * A trucking save refused as a wipe; while the page reads the list again, an
 * entry is added, and the page says the entries have not loaded. Once they
 * have, the refusal's words show again: the refused add is still not stored.
 * Once the add made again is saved, the banner goes.
 */
async function refusalThenNotLoaded(file, cfg) {
  console.log(`\n[${file}: a refused trucking save; an add while the page reads the list again; the list loads; the add made again]`);
  const TK = 'fct_trucking:' + cfg.division;
  const T2 = [TR('s1', 1), TR('s2', 2)];
  await seed(cfg, T2);
  const ctl = {};
  const { ctx, page, errors, log } = await openPage(file, cfg, ctl);
  let release = () => {};
  try {
    await putKey(TK, T2.concat(Array.from({ length: 10 }, (_, k) => TR('o' + (k + 1), 20 + k))));
    await openTab(page, 'trucking');
    await page.waitForSelector(ADD_TR, { timeout: 10000 });
    release = hold(ctl, 'trucking');
    const mark = log.length;
    const sent = await addTrucking(page, log);
    const first = sent[0] || {};
    const REFUSED = '⚠ ' + ((first.answer && first.answer.detail) || '?');
    assert('(control) the server refuses the add as a wipe, and the banner shows its words',
      first.status === 409 && !!(first.answer && first.answer.wipe && first.answer.detail) && await banner(page) === REFUSED,
      JSON.stringify(sent.map(e => [e.status, e.answer])) + ' ' + await banner(page));
    assert('(control) the page reads the entries again, and that read is held',
      await until(() => log.slice(mark).some(e => e.m === 'GET' && e.key === 'trucking'), 5000) && !readOk(log, 'trucking', mark));
    await page.click(ADD_TR);
    assert('an entry added meanwhile: nothing is sent, and the banner says the entries have not loaded',
      await until(async () => (await banner(page)) === notLoaded('trucking entries'), 3000) && puts(log, 'trucking', mark).length === 1,
      JSON.stringify(puts(log, 'trucking', mark).map(e => e.status)) + ' ' + await banner(page));
    release();
    assert('the read lands: the 12 entries show', await until(async () => (await trShown(page)).length === 12, 8000) && readOk(log, 'trucking', mark),
      JSON.stringify(await trShown(page)));
    assert('… and the banner shows the server\'s words again: the refused add is still not stored',
      await until(async () => (await banner(page)) === REFUSED, 3000), await banner(page));
    const again = await addTrucking(page, log);
    assert('the add made again is saved, and the banner is gone', again.length === 1 && again[0].status === 200
      && await until(async () => (await banner(page)) === '', 3000), JSON.stringify(again.map(e => e.status)) + ' ' + await banner(page));
    const st = await getKey(TK);
    assert('… stored: the 12 entries and the one added', Array.isArray(st) && st.length === 13, JSON.stringify((st || []).map(e => e.id)));
    assert('no error on the page', errors.length === 0, [...new Set(errors)].join(' | '));
  } finally {
    release();
    await ctx.close();
  }
}

/**
 * The tab read 2 entries; someone else stored 10 more. Its add is refused: the
 * banner stays while the page reads the 12, and goes once a save lands.
 */
async function refusalStays(file, cfg) {
  console.log(`\n[${file}: a refused trucking save; the page reads the list again; the next save lands]`);
  const TK = 'fct_trucking:' + cfg.division;
  const T2 = [TR('s1', 1), TR('s2', 2)];
  await seed(cfg, T2);
  const { ctx, page, errors, log } = await openPage(file, cfg, {});
  try {
    const T12 = T2.concat(Array.from({ length: 10 }, (_, k) => TR('o' + (k + 1), 20 + k)));
    await putKey(TK, T12);
    await openTab(page, 'trucking');
    await page.waitForSelector(ADD_TR, { timeout: 10000 });
    let mark = log.length;
    let sent = await addTrucking(page, log);
    const first = sent[0] || {};
    assert('(control) the server refuses the add as a wipe', first.status === 409 && first.answer && !!first.answer.wipe, JSON.stringify(sent.map(e => [e.status, e.answer])));
    assert('… the page reads the 12 again and shows them', await until(async () => (await trShown(page)).length === 12, 8000) && readOk(log, 'trucking', mark),
      JSON.stringify(await trShown(page)));
    await sleep(500);
    assert('… and the banner still shows the server\'s words: the add is still not saved',
      !!(first.answer && first.answer.detail) && await banner(page) === '⚠ ' + first.answer.detail, await banner(page));
    sent = await addTrucking(page, log);
    assert('the same add, made again, is saved', sent.length === 1 && sent[0].status === 200, JSON.stringify(sent.map(e => [e.status, e.answer])));
    assert('… and the banner is gone', await until(async () => (await banner(page)) === '', 3000), await banner(page));
    assert('no error on the page', errors.length === 0, [...new Set(errors)].join(' | '));
  } finally {
    await ctx.close();
  }
}

/**
 * The first trucking read is slow, and the Scale of Economy units' read (one
 * every page waits for as it loads) slower still: the page has not finished
 * loading when the trucking entries come.
 */
async function slowFirstRead(file, cfg) {
  console.log(`\n[${file}: the Trucking tab opened while its first read is out]`);
  await seed(cfg, [TR('t1', 1), TR('t2', 2), TR('t3', 3)]);
  const ctl = {};
  const releaseTrucking = hold(ctl, 'trucking'), releaseUnits = hold(ctl, cfg.prefix + 'soe_units');
  const { ctx, page, errors, log } = await openPage(file, cfg, ctl, false);
  try {
    await page.waitForSelector('.tab-btn[data-tab="trucking"]', { timeout: 30000 });
    await page.waitForFunction(() => typeof addTR === 'function' && typeof renderTruckingTab === 'function', null, { timeout: 30000 });
    assert('(control) the trucking entries\' read has been asked for, and not answered', await until(() => log.some(e => e.m === 'GET' && e.key === 'trucking'), 15000)
      && !readOk(log, 'trucking'));
    await openTab(page, 'trucking');
    const body = await trBody(page);
    assert('the Trucking tab says the entries are loading, not that there are none', body.includes(TR_LOADING) && !/No trucking entries/.test(body), body);
    releaseTrucking();
    assert('(control) the trucking entries\' read is answered', await until(() => readOk(log, 'trucking'), 10000));
    assert('(control) the page has not finished loading: the units\' read is still out', !readOk(log, cfg.prefix + 'soe_units'));
    assert('… and the tab shows them as soon as they come', await until(async () => sameSet(await trShown(page), ['t1', 't2', 't3']), 3000)
      && !(await trBody(page)).includes(TR_LOADING), JSON.stringify(await trShown(page)) + ' / ' + (await trBody(page)).slice(0, 120));
    releaseUnits();
    await page.evaluate(() => _bootReady.then(() => true, () => true));
    assert('no error on the page', errors.length === 0, [...new Set(errors)].join(' | '));
  } finally {
    releaseTrucking(); releaseUnits();
    await ctx.close();
  }
}

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    for (const [file, cfg] of Object.entries(PAGES)) {
      if (ONLY.length && !ONLY.includes(file)) continue;
      const scenarios = cfg.full
        ? [truckingRetry, bannerPerList, inventoryOnPoll, emptyOnPoll, truckingSaveFails, truckingTypeThroughFailure, truckingSaveFailsBesideOne,
           contactSaveFailsBesideOne, twoListsOneBanner, noListMessage, refusalStays, refusalThenNotLoaded, slowFirstRead]
        : [truckingRetry, bannerPerList, inventoryOnPoll, truckingSaveFails, truckingTypeThroughFailure, contactSaveFailsBesideOne, twoListsOneBanner,
           noListMessage, refusalThenNotLoaded, slowFirstRead];
      for (const scenario of scenarios) {
        try { await scenario(file, cfg); }
        catch (err) { failed++; console.error(`  ✗ ${file}: the scenario stopped: ${String(err && err.message || err).split('\n')[0]}`); }
      }
    }
  } finally {
    try { await browser.close(); } catch { /* closed */ }
    try { await cleanUp(); } catch (err) { console.error('cleanup failed:', err.message); }
    await pool.end();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
