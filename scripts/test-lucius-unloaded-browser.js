#!/usr/bin/env node
'use strict';
/**
 * Lucius (tracker.html, CRM ▸ Lucius) when a list it saves whole has not been
 * read: its saved locations and its fields cache, in a real browser over the
 * real data handler and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-lucius-unloaded-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * A read that failed was taken for nothing stored. The location select then
 * offered nothing, and ＋ Save stored a list of the one new location over all
 * of them; a scan merged what it found into an empty cache and saved that, and
 * every field it did not find was gone, with the status someone had set on it.
 * The map library and the Overpass service are answered here by stubs.
 * Checked:
 *
 *   - both reads failed (503): ＋ Save, a scan and a status change send nothing
 *     of either list, +Opp files nothing in the CRM, the stored lists are as
 *     they were, and the page says why — not that the change was kept;
 *   - the reads answer again: the page reads both again by itself, without
 *     the tab being opened again, and its message that they had not loaded
 *     goes; then ＋ Save, a status change and a scan are saved, the stored
 *     entries kept, and ✕ Stale is saved as before;
 *   - the page loaded 2 saved locations, another user stored 10 more, and the
 *     page saves a third: the server refuses it, the page shows the server's
 *     words, does not send it again, and reads the list, showing the 12 stored;
 *   - with the lists loaded, the ordinary changes are saved as before, and a
 *     read that answers with nothing stored counts as loaded.
 *
 * There is no deliberate replace of either list, and the server does not
 * check the fields cache, so neither is tried here.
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
const CO = 'TESTU1LUCIUS';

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
const H = {
  data: require(path.join(ROOT, 'api/data/[key].js')),
  rows: require(path.join(ROOT, 'api/daily-rows.js')),
};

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

const LOC_KEY = 'fct_lucius_locations', FIELDS_KEY = 'fct_lucius_fields', CONFIG_KEY = 'fct_lucius_config';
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

// What is stored: saved locations (no ids), and fields with a status on some.
const A0 = { lat: 40.6, lng: -80.1 };
const LOC = (name, lat, lng) => ({ name, lat, lng, radiusMiles: 10 });
const TWO = () => [LOC('Area A', 40.6, -80.1), LOC('Area B', 41.2, -79.4)];
const TEN = () => Array.from({ length: 10 }, (_, i) => LOC('Peer ' + (i + 1), 39 + i / 10, -81 + i / 10));
const FIELD = (n, extra) => Object.assign({ id: 'osm/way/' + n, name: 'Field ' + n, lat: A0.lat + (n % 10) / 100, lng: A0.lng - (n % 7) / 100,
  surface: n % 2 ? 'artificial_turf' : 'grass', addr: (10 + n) + ' School Rd, Mapleton, PA, 15001', leisure: 'pitch',
  sport: n % 3 ? 'soccer' : 'american_football', operator: '', website: '', osmType: 'way', osmId: String(n), isTurf: Boolean(n % 2),
  lastSeen: '2026-11-20T15:00:00.000Z', firstSeen: '2026-10-01T15:00:00.000Z' }, extra || {});
const SIX = () => [1, 2, 3, 4, 5, 6].map(n => FIELD(n, n === 1 ? { status: 'Contacted' } : n === 2 ? { status: 'Interested' } : {}));
// What Overpass answers for field n.
const OSM = n => ({ type: 'way', id: n, center: { lat: A0.lat + (n % 10) / 100, lon: A0.lng - (n % 7) / 100 },
  tags: { leisure: 'pitch', name: 'Field ' + n, sport: n % 3 ? 'soccer' : 'american_football', surface: n % 2 ? 'artificial_turf' : 'grass' } });
const OVERPASS = { elements: [], calls: 0 };
// Leaflet, enough for the page to draw nothing: every call answers another of these.
const LEAFLET_STUB = `(function(){
  function obj(){ var p = new Proxy(function(){}, { get: function(t, k){ if (k === 'then') return undefined; if (k === Symbol.toPrimitive) return function(){ return ''; }; return function(){ return p; }; }, apply: function(){ return p; } }); return p; }
  window.L = { map: obj, tileLayer: obj, circle: obj, marker: obj, icon: function(){ return {}; }, control: { layers: obj }, latLng: function(a, b){ return [a, b]; } };
})();`;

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
 * tracker.html opened as the office user. `ctl.fail` (from `fail`): the keys
 * whose reads are answered 503 while they are in it. `ctl.prompt`: the name
 * typed when the page asks for one. Every request to the data handler is logged.
 */
async function openPage(fail = []) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [], dialogs = [];
  const ctl = { fail: new Set(fail), prompt: 'Area D' };
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => {
    dialogs.push(d.type() + ': ' + d.message());
    (d.type() === 'prompt' ? d.accept(ctl.prompt) : d.accept()).catch(() => {});
  });
  await page.addInitScript(({ t, user }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', 'turf');
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // No poll runs by itself here.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: 'office', user: USERS.office });
  // Nothing leaves this machine: Leaflet and Overpass are stubs.
  await page.route(u => u.origin !== BASE, route => {
    const u = route.request().url();
    if (/unpkg\.com\/leaflet@[^/]+\/dist\/leaflet\.js/.test(u)) return route.fulfill({ status: 200, contentType: 'text/javascript', body: LEAFLET_STUB });
    if (/unpkg\.com\/leaflet@[^/]+\/dist\/leaflet\.css/.test(u)) return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    if (/overpass/.test(u)) {
      OVERPASS.calls++;
      return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ elements: OVERPASS.elements }) });
    }
    return route.abort();
  });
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
    if (p === '/api/config/mapbox') return json({ token: '' });
    if (p === '/api/daily-rows') return viaHandler(H.rows, route, q, headers);
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    return json({});
  });
  await page.goto(BASE + '/tracker.html');
  await page.waitForFunction(() => typeof _bootReady !== 'undefined', null, { timeout: 30000 });
  await page.evaluate(() => _bootReady);
  return { ctx, page, errors, log, ctl, dialogs };
}
const answered = (log, m, key) => log.some(e => e.m === m && e.key === key && e.status !== null);
// CRM ▸ Lucius, as a person opens it, then the list view.
async function openLucius(t) {
  await t.page.click('.tab-btn[data-tab="crm"]');
  await t.page.click('.crm-sub-btn[data-crm-tab="lucius"]');
  await until(() => answered(t.log, 'GET', LOC_KEY) && answered(t.log, 'GET', FIELDS_KEY), 20000);
  await sleep(400);
  await t.page.click('#lucius-view-list');
  await sleep(200);
}
const puts = (log, key, from = 0) => log.slice(from).filter(e => e.m === 'PUT' && e.key === key);
const writes = (log, from = 0) => log.slice(from).filter(e => e.m !== 'GET' && e.key !== 'fct_presence');
const banner = page => page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? document.getElementById('save-error-msg').textContent : '';
});
const hideBanner = page => page.evaluate(() => { const b = document.getElementById('save-error-banner'); if (b) b.style.display = 'none'; });
const statusLine = page => page.evaluate(() => (document.getElementById('lucius-status') || {}).textContent.trim().replace(/\s+/g, ' '));
// The saved locations the select offers (its first option is "— custom —").
const offered = page => page.evaluate(() => [...document.querySelectorAll('#lucius-saved-loc-sel option')].filter(o => o.value !== '').map(o => o.textContent));
const rowsShown = page => page.evaluate(() => [...document.querySelectorAll('#lucius-list-body tr')].map(tr => tr.querySelector('td a').textContent));
// A field's status select in the list (field n), as shown: null where the
// field is not listed. Set, as a person picks one: false where it is not listed.
const statusSel = n => `select[onchange="_luciusSetFieldStatus('osm/way/${n}', this.value)"]`;
const statusShown = (page, n) => page.evaluate(sel => { const el = document.querySelector(sel); return el ? el.value : null; }, statusSel(n));
async function setStatus(page, n, status) {
  if (!(await page.$(statusSel(n)))) return false;
  await page.selectOption(statusSel(n), status);
  return true;
}
// A button the page shows, clicked: false where it does not show it.
async function clickIfShown(page, sel) {
  const el = await page.$(sel);
  if (!el || !(await el.isVisible())) return false;
  await el.click();
  return true;
}
const statusOf = (fields, n) => ((fields || []).find(f => f.id === 'osm/way/' + n) || {}).status;
const ids = fields => (fields || []).map(f => f.id.replace('osm/way/', '')).join(' ');
async function saveLocation(t, name) {
  t.ctl.prompt = name;
  await t.page.click('button[onclick="_luciusSaveLocationPrompt()"]');
}
async function scan(t, elements) {
  OVERPASS.elements = elements;
  const was = OVERPASS.calls;
  await t.page.click('#lucius-run-btn');
  await until(async () => OVERPASS.calls > was && !(await t.page.evaluate(() => document.getElementById('lucius-run-btn').disabled)), 20000);
  await sleep(300);
}
const NOT_LOADED = /have not loaded from the server, so that change was not saved\. The page is reading them again: make the change once they show\./;

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    // ── Both reads fail ──────────────────────────────────────────────────────
    console.log('\n[the saved locations and the fields cache could not be read]');
    await cleanUp();
    await putKey(CONFIG_KEY, { lat: A0.lat, lng: A0.lng, radiusMiles: 10 });
    await putKey(LOC_KEY, TWO());
    await putKey(FIELDS_KEY, SIX());
    const one = await openPage([LOC_KEY, FIELDS_KEY]);
    await openLucius(one);
    const p = one.page;
    assert('(control) both reads were answered 503', one.log.some(e => e.key === LOC_KEY && e.status === 503) && one.log.some(e => e.key === FIELDS_KEY && e.status === 503),
      JSON.stringify(one.log.filter(e => e.key.startsWith('fct_lucius')).map(e => [e.m, e.key, e.status])));
    assert('the select offers no saved location, and says they have not loaded',
      (await offered(p)).length === 0 && await p.evaluate(() => /have not loaded/.test(document.getElementById('lucius-saved-loc-sel').textContent)),
      await p.evaluate(() => document.getElementById('lucius-saved-loc-sel').textContent));

    let mark = one.log.length;
    await saveLocation(one, 'Area D');
    await sleep(1500);
    assert('＋ Save sends nothing of the saved locations', puts(one.log, LOC_KEY, mark).length === 0, JSON.stringify(puts(one.log, LOC_KEY, mark).map(e => [e.status, e.value])));
    assert('  the stored locations are as they were', same(await getKey(LOC_KEY), TWO()), JSON.stringify(await getKey(LOC_KEY)));
    assert('  and the page says why, without saying the change was kept',
      /The saved locations have not loaded/.test(await banner(p)) && NOT_LOADED.test(await banner(p)) && !/kept locally/i.test(await banner(p)), await banner(p));
    await hideBanner(p);

    assert('the list shows no field, and the page says the saved fields have not loaded',
      (await rowsShown(p)).length === 0 && /saved fields have not loaded/.test(await statusLine(p)), `${(await rowsShown(p)).length} rows; "${await statusLine(p)}"`);
    mark = one.log.length;
    await scan(one, [4, 5, 6, 7, 8].map(OSM));
    assert('(control) a scan with the read failed again shows what it found', (await rowsShown(p)).length === 5, (await rowsShown(p)).join(', '));
    assert('  and sends nothing of the fields cache', puts(one.log, FIELDS_KEY, mark).length === 0, JSON.stringify(puts(one.log, FIELDS_KEY, mark).map(e => [e.status, ids(e.value)])));
    assert('  the stored fields are as they were, their statuses with them', same(await getKey(FIELDS_KEY), SIX()), ids(await getKey(FIELDS_KEY)));
    assert('  the status line says the scan was not saved', /not saved: the saved fields have not loaded/.test(await statusLine(p)), await statusLine(p));
    assert('  and the banner says why, without saying it was kept',
      /The Lucius fields have not loaded/.test(await banner(p)) && NOT_LOADED.test(await banner(p)) && !/kept locally/i.test(await banner(p)), await banner(p));
    await hideBanner(p);

    mark = one.log.length;
    await setStatus(p, 7, 'Contacted');
    await sleep(1200);
    assert('a status set on a field the scan found sends nothing', puts(one.log, FIELDS_KEY, mark).length === 0, JSON.stringify(puts(one.log, FIELDS_KEY, mark).map(e => [e.status, ids(e.value)])));
    assert('  the page says why, and shows the status the field had', NOT_LOADED.test(await banner(p))
      && await statusShown(p, 7) === 'Uncontacted', `${await banner(p)} / ${await statusShown(p, 7)}`);
    await hideBanner(p);

    mark = one.log.length;
    await clickIfShown(p, `button[onclick="_luciusSendToCrm('osm/way/8','opportunity')"]`);
    await sleep(1500);
    assert('+Opp on a field files nothing: no save is sent at all', writes(one.log, mark).length === 0, JSON.stringify(writes(one.log, mark).map(e => [e.m, e.key, e.status])));
    assert('  and the page says why', /The Lucius fields have not loaded/.test(await banner(p)), await banner(p));
    assert('the stored lists are still as they were', same(await getKey(LOC_KEY), TWO()) && same(await getKey(FIELDS_KEY), SIX()));

    // ── The reads answer again ───────────────────────────────────────────────
    console.log('\n[the reads answer again]');
    one.ctl.fail.clear();
    const openings = one.log.filter(e => e.m === 'GET' && e.key === CONFIG_KEY).length;
    // The page reads again 2, 5, 15 and 30 seconds apart: the longest gap is waited out.
    const back = await until(async () => (await offered(p)).length === 2 && (await rowsShown(p)).length === 6, 60000);
    assert('the page reads both again by itself, soon: the select offers the 2 stored, the list shows the 6 stored fields',
      back, `${(await offered(p)).join(', ')} / ${(await rowsShown(p)).join(', ')}`);
    assert('  without the tab being opened again', one.log.filter(e => e.m === 'GET' && e.key === CONFIG_KEY).length === openings);
    assert('  and the message that said the fields had not loaded is gone once they show', (await banner(p)) === '', await banner(p));
    assert('  with the statuses stored on them', await statusShown(p, 1) === 'Contacted' && await statusShown(p, 2) === 'Interested',
      `${await statusShown(p, 1)} / ${await statusShown(p, 2)}`);
    assert('  and the status line says what it shows', /^Showing 6 cached fields/.test(await statusLine(p)), await statusLine(p));

    mark = one.log.length;
    await saveLocation(one, 'Area D');
    await until(() => puts(one.log, LOC_KEY, mark).some(e => e.status !== null), 8000);
    await sleep(300);
    const locAfter = await getKey(LOC_KEY);
    assert('＋ Save is saved: once, and the stored locations are kept',
      puts(one.log, LOC_KEY, mark).length === 1 && puts(one.log, LOC_KEY, mark)[0].status === 200
      && same((locAfter || []).map(l => l.name), ['Area A', 'Area B', 'Area D']), JSON.stringify([puts(one.log, LOC_KEY, mark).map(e => e.status), (locAfter || []).map(l => l.name)]));
    assert('  and the select offers all three', same(await offered(p), ['Area A', 'Area B', 'Area D']), (await offered(p)).join(', '));

    mark = one.log.length;
    await setStatus(p, 3, 'Interested');
    await until(() => puts(one.log, FIELDS_KEY, mark).some(e => e.status !== null), 8000);
    let fields = await getKey(FIELDS_KEY);
    assert('a status change is saved, the other stored fields and their statuses kept',
      puts(one.log, FIELDS_KEY, mark).length === 1 && ids(fields) === '1 2 3 4 5 6'
      && statusOf(fields, 1) === 'Contacted' && statusOf(fields, 2) === 'Interested' && statusOf(fields, 3) === 'Interested',
      JSON.stringify((fields || []).map(f => [f.id, f.status])));

    mark = one.log.length;
    await scan(one, [4, 5, 6, 7, 8].map(OSM));
    fields = await getKey(FIELDS_KEY);
    assert('a scan is saved, merged into the stored fields: the ones it did not find kept, with their statuses',
      puts(one.log, FIELDS_KEY, mark).length === 1 && puts(one.log, FIELDS_KEY, mark)[0].status === 200 && ids(fields) === '1 2 3 4 5 6 7 8'
      && statusOf(fields, 1) === 'Contacted' && statusOf(fields, 2) === 'Interested' && statusOf(fields, 3) === 'Interested',
      JSON.stringify([puts(one.log, FIELDS_KEY, mark).map(e => e.status), (fields || []).map(f => [f.id, f.status])]));
    assert('  and the status line does not say it was not saved', !/not saved/.test(await statusLine(p)), await statusLine(p));

    // ✕ Stale: the one change that drops many fields at once, as before.
    mark = one.log.length;
    await clickIfShown(p, '#lucius-remove-stale-btn');
    await until(() => puts(one.log, FIELDS_KEY, mark).some(e => e.status !== null), 8000);
    fields = await getKey(FIELDS_KEY);
    assert('✕ Stale is saved as before: the three the scan did not find are removed',
      puts(one.log, FIELDS_KEY, mark).length === 1 && puts(one.log, FIELDS_KEY, mark)[0].status === 200 && !puts(one.log, FIELDS_KEY, mark)[0].force
      && ids(fields) === '4 5 6 7 8', JSON.stringify([puts(one.log, FIELDS_KEY, mark).map(e => [e.status, e.force]), ids(fields)]));
    assert('the page shows no save error', (await banner(p)) === '', await banner(p));
    assert('no page errors', one.errors.length === 0, one.errors.join(' | '));
    await one.ctx.close();

    // ── Another user's locations: the server refuses, the page reads again ──
    console.log('\n[the page loaded 2 saved locations; another user stored 10 more]');
    await cleanUp();
    await putKey(CONFIG_KEY, { lat: A0.lat, lng: A0.lng, radiusMiles: 10 });
    await putKey(LOC_KEY, TWO());
    await putKey(FIELDS_KEY, SIX());
    const two = await openPage();
    await openLucius(two);
    const p2 = two.page;
    assert('(control) the page offers the 2 stored', same(await offered(p2), ['Area A', 'Area B']), (await offered(p2)).join(', '));
    const TWELVE = TWO().concat(TEN());
    await putKey(LOC_KEY, TWELVE);
    mark = two.log.length;
    await saveLocation(two, 'Area D');
    await until(() => puts(two.log, LOC_KEY, mark).some(e => e.status !== null), 8000);
    await until(async () => (await offered(p2)).length === 12, 8000);
    await sleep(3000);
    const refused = puts(two.log, LOC_KEY, mark);
    const detail = refused[0] && refused[0].answer && refused[0].answer.detail;
    assert('＋ Save is refused by the server (409, as a wipe)', refused.length >= 1 && refused[0].status === 409 && Boolean(refused[0].answer && refused[0].answer.wipe),
      JSON.stringify(refused.map(e => [e.status, e.answer])));
    assert('  the page shows the server\'s words as they are, without saying the change was kept',
      Boolean(detail) && (await banner(p2)) === '⚠ ' + detail && !/kept locally/i.test(await banner(p2)), await banner(p2));
    assert('  it does not send it again', refused.length === 1, refused.length + ' saves');
    assert('  it reads the list again', two.log.slice(mark).some(e => e.m === 'GET' && e.key === LOC_KEY && e.status === 200));
    assert('  and shows the 12 stored', same(await offered(p2), TWELVE.map(l => l.name)), (await offered(p2)).join(', '));
    assert('  which are as the other user left them', same(await getKey(LOC_KEY), TWELVE), JSON.stringify((await getKey(LOC_KEY) || []).map(l => l.name)));

    // ── Ordinary changes with the lists loaded ──────────────────────────────
    console.log('\n[ordinary changes with the lists loaded]');
    await hideBanner(p2);
    mark = two.log.length;
    await saveLocation(two, 'Area E');
    await until(() => puts(two.log, LOC_KEY, mark).some(e => e.status !== null), 8000);
    assert('＋ Save is saved, over the 12 it read', puts(two.log, LOC_KEY, mark).length === 1 && puts(two.log, LOC_KEY, mark)[0].status === 200
      && same(((await getKey(LOC_KEY)) || []).map(l => l.name), TWELVE.map(l => l.name).concat('Area E')),
      JSON.stringify([puts(two.log, LOC_KEY, mark).map(e => e.status), ((await getKey(LOC_KEY)) || []).map(l => l.name)]));
    mark = two.log.length;
    await setStatus(p2, 4, 'Contacted');
    await until(() => puts(two.log, FIELDS_KEY, mark).some(e => e.status !== null), 8000);
    fields = await getKey(FIELDS_KEY);
    assert('a status change is saved', puts(two.log, FIELDS_KEY, mark).length === 1 && ids(fields) === '1 2 3 4 5 6'
      && statusOf(fields, 1) === 'Contacted' && statusOf(fields, 2) === 'Interested' && statusOf(fields, 4) === 'Contacted',
      JSON.stringify((fields || []).map(f => [f.id, f.status])));
    mark = two.log.length;
    await scan(two, [5, 6, 7, 8].map(OSM));
    fields = await getKey(FIELDS_KEY);
    assert('a scan is saved, merged into the stored fields', puts(two.log, FIELDS_KEY, mark).length === 1 && ids(fields) === '1 2 3 4 5 6 7 8'
      && statusOf(fields, 1) === 'Contacted' && statusOf(fields, 2) === 'Interested' && statusOf(fields, 4) === 'Contacted',
      JSON.stringify([puts(two.log, FIELDS_KEY, mark).map(e => e.status), (fields || []).map(f => [f.id, f.status])]));
    assert('the page shows no save error', (await banner(p2)) === '', await banner(p2));
    assert('no page errors', two.errors.length === 0, two.errors.join(' | '));
    await two.ctx.close();

    // A company with nothing stored yet: the read answered, so both are loaded.
    console.log('\n[nothing stored yet]');
    await cleanUp();
    await putKey(CONFIG_KEY, { lat: A0.lat, lng: A0.lng, radiusMiles: 10 });
    const three = await openPage();
    await openLucius(three);
    mark = three.log.length;
    await saveLocation(three, 'Area D');
    await until(() => puts(three.log, LOC_KEY, mark).some(e => e.status !== null), 8000);
    assert('a read that answers with nothing stored counts as loaded: ＋ Save is saved',
      same(((await getKey(LOC_KEY)) || []).map(l => l.name), ['Area D']), JSON.stringify(await getKey(LOC_KEY)));
    mark = three.log.length;
    await scan(three, [1, 2, 3].map(OSM));
    assert('  and so is a scan', ids(await getKey(FIELDS_KEY)) === '1 2 3', JSON.stringify(await getKey(FIELDS_KEY)));
    assert('  the page shows no save error', (await banner(three.page)) === '', await banner(three.page));
    assert('no page errors', three.errors.length === 0, three.errors.join(' | '));
    await three.ctx.close();
  } finally {
    await cleanUp().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
