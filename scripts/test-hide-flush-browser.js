#!/usr/bin/env node
'use strict';
/**
 * Dust Control and Truck Division in a real browser: what a hide — another
 * tab looked at, the window minimised, the phone locked — saves, and what the
 * poll run on coming back reads.
 *
 * Run: node scripts/test-hide-flush-browser.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *      PW_CHROMIUM=/path/to/chrome picks the browser binary;
 *      PAGES_ROOT=/dir serves dust.html and trucking.html from another copy.
 *
 * Chromium carries 64 KB of keepalive requests at once and refuses one past
 * that, unsent. Both pages flushed a save still on its debounce as one
 * keepalive request carrying the whole book — and a season of Dust rows or a
 * year of truck entries is past 64 KB on its own — so the edit never left, and
 * the poll on coming back read the server's copy over it. Both pages also sent
 * their whole book on hides with nothing waiting to go (Dust on every hide,
 * Truck on every hide after the first edit), putting the tab's copy back over
 * whatever a colleague had saved since it last polled.
 *
 * Dust:
 *   - a book past 64 KB, edited and hidden inside the debounce: the edit
 *     reaches the server and is still there after the poll;
 *   - the poll on coming back waits for a flushed save still out, and drops
 *     a read that was out while a save went;
 *   - a hide with nothing waiting sends nothing, so a colleague's edit made
 *     since this tab last polled stands — the rows, the config, Other
 *     Billing and Product Cost (its debounce, once fired, no longer waiting);
 *     an Other Billing edit still waiting is flushed, and a profit margin
 *     edit the config, alone;
 *   - the rows and the config flushed together share the 64 KB: a config
 *     that does not fit beside the rows goes the ordinary way, and arrives;
 *     the allowance is given back once a flush is answered.
 * Truck:
 *   - the same for a division past 64 KB;
 *   - once an edit's save has gone, a later hide sends nothing, so a row a
 *     colleague added since stands;
 *   - the poll waits for a save still out, and drops a read a save overtook;
 *   - "Saved" only once the server has the save;
 *   - a scheduler board too big to go as keepalive — alone, or beside the
 *     division's flush — is saved the ordinary way, merged, and arrives.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT = path.resolve(process.env.PAGES_ROOT || path.resolve(__dirname, '..'));
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clone = v => JSON.parse(JSON.stringify(v));
const utf8 = s => Buffer.byteLength(s, 'utf8');

/* Every page: signed in, its visibility ours to set (headless Chromium never
   hides a page), the minute's poll left to the test — coming back to the tab
   runs it, as it does for a person — and every fetch the page makes noted
   with whether it asked for keepalive and how it ended. */
function init({ division }) {
  localStorage.setItem('fct_token', 'x.y.z');
  localStorage.setItem('fct_user', JSON.stringify({ id: 1, userId: 1, username: 'tester', role: 'admin',
    companyCode: 'TEST', companyName: 'Test Co', allowedDivisions: [division] }));
  localStorage.setItem('fct_division', division);
  sessionStorage.setItem('fct_mathis_nudge_' + division, '1');
  window.alert = () => {}; window.confirm = () => true;
  window.__vis = 'visible';
  Object.defineProperty(Document.prototype, 'visibilityState', { get() { return window.__vis; }, configurable: true });
  Object.defineProperty(Document.prototype, 'hidden', { get() { return window.__vis === 'hidden'; }, configurable: true });
  const every = window.setInterval;
  window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  const f0 = window.fetch;
  window.__fetches = [];
  window.fetch = function (input, opts) {
    const rec = { url: typeof input === 'string' ? input : input.url, method: (opts && opts.method) || 'GET',
                  keepalive: !!(opts && opts.keepalive), outcome: 'out' };
    window.__fetches.push(rec);
    const p = f0.apply(this, arguments);
    p.then(r => { rec.outcome = 'answered ' + r.status; }, e => { rec.outcome = 'failed: ' + e.message; });
    return p;
  };
}
const hide = page => page.evaluate(() => { window.__vis = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); });
const show = page => page.evaluate(() => { window.__vis = 'visible'; document.dispatchEvent(new Event('visibilitychange')); });
const fetches = (page, re) => page.evaluate(src => window.__fetches.filter(f => f.method !== 'GET' && new RegExp(src).test(f.url)), re);

/* The fake API's requests can be held: `ctl.hold` names "METHOD /path"; each
   matching request waits in `ctl.held` until let go. A read is answered with
   what the server held when it arrived; a write is applied when let go. */
async function hookApi(page, ctl, handle) {
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname, m = req.method();
    const key = `${m} ${p}`;
    const body = req.postData() || '';
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const answer = m === 'GET' ? handle(m, p, null) : null;   // a read sees the server as it arrives
    ctl.log.push({ key, bytes: utf8(body) });
    if (ctl.hold.has(key)) await new Promise(go => ctl.held.push({ key, go }));
    if (m !== 'GET' && ctl.fail && ctl.fail[key]) return json({ error: 'down' }, ctl.fail[key]);
    const out = answer || handle(m, p, body ? JSON.parse(body) : {});
    return json(out.body, out.status || 200);
  });
}
// What the hide flushes write. Not the presence heartbeat, which writes on a
// clock of its own.
const DUST_BOOKS  = /dust-rows|dust-config|dust_other_billing_rows|dust_product_cost_rows/;
const TRUCK_BOOKS = /truck-division|fct_trucking_schedule|fct_trucking_labor_schedule/;
const writes = (ctl, re, from = 0) => ctl.log.slice(from).filter(q => !q.key.startsWith('GET ') && re.test(q.key));
const letGo = async (ctl, key) => {
  const i = ctl.held.findIndex(h => h.key === key);
  if (i < 0) return false;
  ctl.held.splice(i, 1)[0].go();
  await sleep(200);
  return true;
};

/* ══════════════════════════════════════════════════════════════════════════
   DUST CONTROL
══════════════════════════════════════════════════════════════════════════ */
const PM = { base_gal: 275, base_rate: 4.1, soap_gal: 5, soap_rate: 22, water_gal: 2000, water_rate: 0.01,
             mix_parts: 8, charge_basis: 'ub', charge: null };
const dustLists = (extraCompanies = 0) => ({
  equipment: [{ id: 'eq-1', name: 'Distributor Truck 4000', unit_number: '4000', vehicle_rate: 120 }],
  employees: ['John Doe'], materials: ['ClearFrac'], states: ['PA', 'WV'], mu: ['GAL'],
  companies: [{ id: 'co-1', name: 'CNX', tier: '', v1_rate: 130, v2_rate: 65, ub_rate: null,
    locations: [{ id: 'l-1', name: 'Bear Hollow', state: 'PA' }], men: [{ id: 'm-1', name: 'Bill Reed' }] }]
    .concat(Array.from({ length: extraCompanies }, (_, i) => ({
      id: 'co-x' + i, name: 'Customer ' + String(i).padStart(3, '0'), tier: '', v1_rate: 120, v2_rate: 60, ub_rate: null,
      locations: [{ id: 'l-x' + i, name: 'Pad ' + i + ' North', state: 'WV' }], men: [{ id: 'm-x' + i, name: 'Foreman ' + i }] }))),
  employee_rates: { 'John Doe': 31.5 },
  cost_codes: [{ id: 'cc-1', name: '100 Dust', sub_codes: [{ id: 'sc-1', name: '100.1 Spray' }] }],
});
// A season of rows, as a dust crew logs them: one a day per truck.
const dustRows = n => Array.from({ length: n }, (_, i) => ({
  id: 'r' + String(i).padStart(4, '0'), date: new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10),
  start_time: '07:00', end_time: '11:30', company: 'CNX', company_man: 'Bill Reed', location: 'Bear Hollow', state: 'PA',
  vehicle1: 'Distributor Truck 4000', v1_unit: '4000', v1_rate: '130', vehicle2: '', v2_unit: '', v2_rate: '',
  gallons_ub: '1200', inv_number: 'INV-' + (5000 + i), inv_sent: '', inv_received: '', inv_status: '',
  cm_approval: '', inv_location: '',
}));
const OB_ROW = { id: 'ob-1', date: '2026-03-02', customer: 'CNX', destination: 'Bear Hollow', state: 'PA',
                 material: 'ClearFrac', gallons_bags: '400', price_per_unit: '2.5', trucking_hrs: '2', trucking_rate: '95' };
const PC_ROW = { id: 'pc-1', date: '2026-03-02', hours: '6', mix_type: 'Spray', cost_code: '', sub_code: '',
                 employee: 'John Doe', rate: '31.5', material: 'ClearFrac', supplier: 'Acme', units: '40', unit_cost: '3' };

async function openDust(browser, { rows = 60, extraCompanies = 0 } = {}) {
  const ctx  = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  const store = { rows: dustRows(rows), ub: 0.35, pm: clone(PM), lists: dustLists(extraCompanies),
                  ob: [clone(OB_ROW)], pc: [clone(PC_ROW)] };
  const ctl = { store, log: [], hold: new Set(), held: [], fail: null, errors };
  await page.addInitScript(init, { division: 'dust' });
  await hookApi(page, ctl, (m, p, body) => {
    if (p === '/api/dust-rows') {
      if (m === 'GET') return { body: { dustRows: clone(store.rows) } };
      // Upserts the rows it carries; deletes only the ids it names.
      const byId = new Map(store.rows.map(r => [r.id, r]));
      for (const r of body.dustRows || []) byId.set(r.id, clone(r));
      for (const id of body.deletedIds || []) byId.delete(id);
      store.rows = [...byId.values()];
      return { body: { ok: true, withdrawn: [] } };
    }
    if (p === '/api/dust-config') {
      if (m === 'GET') return { body: { settings: { ub_rate: store.ub, profit_margin: clone(store.pm) }, lists: clone(store.lists) } };
      const s = body.settings || {};
      if (s.ub_rate != null && (s.ub_rate_base == null || Math.abs(s.ub_rate - s.ub_rate_base) > 1e-9)) store.ub = s.ub_rate;
      if (s.profit_margin) store.pm = clone(s.profit_margin);
      if (body.lists) store.lists = clone(body.lists);
      return { body: { ok: true, settings: { ub_rate: store.ub } } };
    }
    if (p === '/api/dust-audit') return { body: { events: [] } };
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      const book = key === 'dust_other_billing_rows' ? 'ob' : key === 'dust_product_cost_rows' ? 'pc' : null;
      if (m === 'GET') {
        if (book) return { body: { value: clone(store[book]), updated_at: '2026-10-01T00:00:00.000Z' } };
        const value = /intercompany/.test(key) ? [] : null;
        return { body: { value, updated_at: '2026-10-01T00:00:00.000Z' } };
      }
      if (book) store[book] = clone(body.value);
      return { body: { ok: true } };
    }
    return { body: {} };
  });
  await page.goto((await BASE) + '/dust.html');
  await page.waitForFunction(n => typeof rows !== 'undefined' && rows.length === n && dustLoaded && dustConfigLoaded
    && obLoaded && pcLoaded, rows, { timeout: 30000 });
  await sleep(1500);   // init()'s own saves and mirrors
  return { ctx, page, ctl, store };
}

async function dust(browser) {
  // ── A book past 64 KB, edited and hidden inside the debounce ─────────────
  {
    console.log('\n[Dust: a book past 64 KB, a row edited and the tab hidden inside the debounce]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 260 });
    const bytes = await page.evaluate(() => new Blob([JSON.stringify({ dustRows: rows, deletedIds: [] })]).size);
    ok('the book is past what keepalive carries (' + bytes.toLocaleString() + ' bytes)', bytes > 65536);
    const n = ctl.log.length;
    await page.evaluate(() => {
      set(rows.findIndex(r => r.id === 'r0100'), 'gallons_ub', '9999');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(1500);
    ok('the edit reached the server', store.rows.find(r => r.id === 'r0100').gallons_ub === '9999',
      store.rows.find(r => r.id === 'r0100').gallons_ub);
    ok('  one save of the rows, sent the ordinary way', writes(ctl, /dust-rows/, n).length === 1
      && (await fetches(page, 'dust-rows')).slice(-1).every(f => !f.keepalive && f.outcome === 'answered 200'),
      JSON.stringify((await fetches(page, 'dust-rows')).slice(-1)));
    await show(page);
    await sleep(1500);
    ok('still there after the poll on coming back — on the page', await page.evaluate(() =>
      rows.find(r => r.id === 'r0100').gallons_ub) === '9999');
    ok('  and on the server', store.rows.find(r => r.id === 'r0100').gallons_ub === '9999');
    ok('no page errors', !ctl.errors.length, ctl.errors.slice(0, 2).join(' | '));
    await ctx.close();
  }

  // ── The poll on coming back waits for a flushed save still out ──────────
  {
    console.log('\n[Dust: back on the tab while the hide\'s save is still on its way]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    ctl.hold.add('PUT /api/dust-rows');
    await page.evaluate(() => {
      set(rows.findIndex(r => r.id === 'r0010'), 'gallons_ub', '7777');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(300);
    ok('the flush went as keepalive (a small book fits) and is still out',
      ctl.held.some(h => h.key === 'PUT /api/dust-rows')
      && (await fetches(page, 'dust-rows')).slice(-1).every(f => f.keepalive));
    await show(page);
    await sleep(600);
    ok('the poll did not read over it: the page still shows the edit', await page.evaluate(() =>
      rows.find(r => r.id === 'r0010').gallons_ub) === '7777');
    ctl.hold.clear();
    await letGo(ctl, 'PUT /api/dust-rows');
    await show(page);   // the next poll
    await sleep(800);
    ok('answered, the server has it and the next poll keeps it',
      store.rows.find(r => r.id === 'r0010').gallons_ub === '7777'
      && await page.evaluate(() => rows.find(r => r.id === 'r0010').gallons_ub) === '7777');
    await ctx.close();
  }

  // ── A poll's read that was out while a save went ─────────────────────────
  {
    console.log('\n[Dust: a poll\'s read still out while a row edit is saved]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    ctl.hold.add('GET /api/dust-rows');
    await show(page);                       // the poll's read goes, and waits
    await sleep(300);
    ok('the read is out', ctl.held.some(h => h.key === 'GET /api/dust-rows'));
    ctl.hold.delete('GET /api/dust-rows');
    await page.evaluate(() => set(rows.findIndex(r => r.id === 'r0020'), 'inv_number', 'INV-NEW'));
    await sleep(1400);                      // past the debounce: saved and answered
    ok('the edit was saved', store.rows.find(r => r.id === 'r0020').inv_number === 'INV-NEW');
    await letGo(ctl, 'GET /api/dust-rows'); // answered with the rows from before the edit
    await sleep(300);
    ok('the read, from before the save, is not taken up', await page.evaluate(() =>
      rows.find(r => r.id === 'r0020').inv_number) === 'INV-NEW');
    await ctx.close();
  }

  // ── A hide with nothing waiting sends nothing ────────────────────────────
  {
    console.log('\n[Dust: a hide with nothing waiting to go, after a colleague\'s edits]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    // Saved by a colleague since this tab last polled.
    store.rows.find(r => r.id === 'r0030').inv_number = 'COLLEAGUE';
    store.lists.employees.push('Sam Ortiz');
    store.ob[0].gallons_bags = '555';
    store.pc[0].units = '77';
    const n = ctl.log.length;
    await hide(page);
    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await sleep(800);
    ok('nothing was sent', writes(ctl, DUST_BOOKS, n).length === 0, JSON.stringify(writes(ctl, DUST_BOOKS, n)));
    ok('  the colleague\'s row edit stands', store.rows.find(r => r.id === 'r0030').inv_number === 'COLLEAGUE');
    ok('  their new employee too', store.lists.employees.includes('Sam Ortiz'));
    ok('  and their Other Billing and Product Cost edits', store.ob[0].gallons_bags === '555' && store.pc[0].units === '77');
    await show(page);
    await sleep(1500);
    ok('the poll then brings the row edit in', await page.evaluate(() =>
      rows.find(r => r.id === 'r0030').inv_number) === 'COLLEAGUE');
    await ctx.close();
  }

  // ── Other Billing and Product Cost ───────────────────────────────────────
  {
    console.log('\n[Dust: Other Billing and Product Cost]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    let n = ctl.log.length;
    await page.evaluate(() => {
      obSet(0, 'gallons_bags', '410');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(600);
    ok('an Other Billing edit still on its debounce is flushed', store.ob[0].gallons_bags === '410'
      && writes(ctl, /dust_other_billing_rows/, n).length === 1, JSON.stringify(store.ob[0]));
    ok('  and nothing else went', writes(ctl, DUST_BOOKS, n).length === 1, JSON.stringify(writes(ctl, DUST_BOOKS, n)));
    await show(page);
    await sleep(800);
    await page.evaluate(() => pcSet(0, 'units', '41'));
    await sleep(1400);   // the debounce fired: saved
    ok('a Product Cost edit is saved by its debounce', store.pc[0].units === '41');
    store.pc[0].units = '99';               // then a colleague's edit
    n = ctl.log.length;
    await hide(page);
    await sleep(600);
    ok('a later hide sends no Product Cost save — its debounce fired and is done',
      writes(ctl, DUST_BOOKS, n).length === 0 && store.pc[0].units === '99',
      JSON.stringify(writes(ctl, DUST_BOOKS, n)));
    await ctx.close();
  }

  // ── A profit margin edit still on its debounce ───────────────────────────
  {
    console.log('\n[Dust: a profit margin edit, the tab hidden inside its debounce]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    const n = ctl.log.length;
    await page.evaluate(() => {
      document.getElementById('pm-base-gal').value = '310';
      pmOnInput();
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(300);
    ok('the config is flushed, carrying it', store.pm.base_gal === 310
      && writes(ctl, /dust-config/, n).length >= 1, JSON.stringify(store.pm));
    ok('  and no row save went with it — none was waiting', writes(ctl, /dust-rows/, n).length === 0,
      JSON.stringify(writes(ctl, DUST_BOOKS, n)));
    await ctx.close();
  }

  // ── The rows and the config flushed together share the 64 KB ─────────────
  {
    console.log('\n[Dust: a UB rate and a row edit flushed together, past 64 KB between them]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 135, extraCompanies: 110 });
    const sizes = await page.evaluate(() => ({
      rows: new Blob([JSON.stringify({ dustRows: rows, deletedIds: [] })]).size,
      config: new Blob([_dustConfigBody(false).body]).size,
    }));
    ok(`each fits alone, not both (rows ${sizes.rows.toLocaleString()}, config ${sizes.config.toLocaleString()} bytes)`,
      sizes.rows < 61440 && sizes.config < 61440 && sizes.rows + sizes.config > 65536, JSON.stringify(sizes));
    await page.evaluate(() => {
      onUbRateChange('0.42');
      set(rows.findIndex(r => r.id === 'r0040'), 'gallons_ub', '1500');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(1500);
    ok('the row edit reached the server', store.rows.find(r => r.id === 'r0040').gallons_ub === '1500');
    ok('  and the UB rate', store.ub === 0.42, String(store.ub));
    const sent = await page.evaluate(() => window.__fetches.filter(f => f.method === 'PUT' && /dust-(rows|config)/.test(f.url)).slice(-2));
    ok('  the rows as keepalive, the config the ordinary way; neither refused',
      sent.length === 2 && sent[0].keepalive && !sent[1].keepalive && sent.every(f => f.outcome === 'answered 200'),
      JSON.stringify(sent));
    ok('  the allowance given back once answered', await page.evaluate(() =>
      typeof _keepaliveTake === 'function' && (_keepaliveTake.out || 0) === 0));
    await show(page);
    await sleep(800);
    await page.evaluate(() => {
      set(rows.findIndex(r => r.id === 'r0041'), 'gallons_ub', '1600');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(1200);
    const again = await page.evaluate(() => window.__fetches.filter(f => f.method === 'PUT' && /dust-rows/.test(f.url)).slice(-1));
    ok('so the next hide\'s flush goes as keepalive again, and arrives',
      again.length === 1 && again[0].keepalive && store.rows.find(r => r.id === 'r0041').gallons_ub === '1600',
      JSON.stringify(again));
    ok('no page errors', !ctl.errors.length, ctl.errors.slice(0, 2).join(' | '));
    await ctx.close();
  }
}

/* ══════════════════════════════════════════════════════════════════════════
   TRUCK DIVISION
══════════════════════════════════════════════════════════════════════════ */
const truckEntries = n => Array.from({ length: n }, (_, i) => ({
  id: 'e' + String(i).padStart(4, '0'), task_number: 'TR-' + String(1000 + i).padStart(4, '0'),
  actual_date: new Date(Date.UTC(2026, 0, 1) + (i % 300) * 86400000).toISOString().slice(0, 10),
  driver: 'Pat Reilly', unit: '12', actual_start: '06:00', actual_end: '14:30', total_hours: '8.5', haul_fee: '850',
  customer: 'Ox Hill', description: 'Stone haul to the north pad', division: 'Paving', notes: '',
}));
// A dispatch board: `n` hauls over the spring.
const schedBoardValue = (n, tag = '') => {
  const assignments = {};
  for (let i = 0; i < n; i++) {
    const d = new Date(Date.UTC(2026, 3, 1) + (i % 60) * 86400000).toISOString().slice(0, 10);
    (assignments[d] = assignments[d] || []).push({ id: 'a' + tag + i, driver: 'Pat Reilly', customer: 'Ox Hill',
      unit: '12', start: '06:00', notes: 'Stone to the north pad, load ' + i });
  }
  return { version: 1, assignments, hidden: [], deleted: {} };
};

async function openTruck(browser, { entries = 50 } = {}) {
  const ctx  = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  const store = { entries: truckEntries(entries),
                  lists: { drivers: ['Pat Reilly'], customers: ['Ox Hill'], units: ['12'], locations: [], materials: [] },
                  blobs: { fct_trucking_schedule: schedBoardValue(4), fct_trucking_labor_schedule: schedBoardValue(0) } };
  const ctl = { store, log: [], hold: new Set(), held: [], fail: null, errors };
  await page.addInitScript(init, { division: 'trucking' });
  await hookApi(page, ctl, (m, p, body) => {
    if (p === '/api/truck-division') {
      if (m === 'GET') return { body: { entries: clone(store.entries), lists: clone(store.lists) } };
      // A full sync: what the save carries is the division.
      store.entries = clone(body.entries); store.lists = clone(body.lists);
      return { body: { ok: true } };
    }
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      if (m === 'GET') return { body: { value: key in store.blobs ? clone(store.blobs[key]) : null } };
      if (key in store.blobs) store.blobs[key] = clone(body.value);
      return { body: { ok: true } };
    }
    if (p === '/api/driver/logins') return { body: m === 'GET' ? { logins: [] } : { ok: true } };
    return { body: {} };
  });
  await page.goto((await BASE) + '/trucking.html');
  await page.waitForFunction(n => typeof divEntries !== 'undefined' && divEntries.length === n && _divEntriesLoaded,
    entries, { timeout: 30000 });
  await sleep(1500);
  return { ctx, page, ctl, store };
}
const editEntry = (id, field, value) => `(() => { divEntries.find(e => e.id === '${id}')['${field}'] = '${value}'; schedSave(); })()`;
const entryOf = (page, id, field) => page.evaluate(([id, field]) => divEntries.find(e => e.id === id)[field], [id, field]);

async function truck(browser) {
  // ── A division past 64 KB, edited and hidden inside the debounce ─────────
  {
    console.log('\n[Truck: a division past 64 KB, an entry edited and the tab hidden inside the debounce]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 400 });
    const bytes = await page.evaluate(() => new Blob([JSON.stringify({ entries: divEntries, lists: divTruckLists })]).size);
    ok('the division is past what keepalive carries (' + bytes.toLocaleString() + ' bytes)', bytes > 65536);
    const n = ctl.log.length;
    await page.evaluate(() => {
      divEntries.find(e => e.id === 'e0100').haul_fee = '1234';
      schedSave();
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(1500);
    ok('the edit reached the server', store.entries.find(e => e.id === 'e0100').haul_fee === '1234');
    ok('  in one save, sent the ordinary way', writes(ctl, /truck-division/, n).length === 1
      && (await fetches(page, 'truck-division')).slice(-1).every(f => !f.keepalive && f.outcome === 'answered 200'),
      JSON.stringify((await fetches(page, 'truck-division')).slice(-1)));
    await show(page);
    await sleep(1500);
    ok('still there after the poll — on the page', await entryOf(page, 'e0100', 'haul_fee') === '1234');
    ok('  and on the server', store.entries.find(e => e.id === 'e0100').haul_fee === '1234');
    ok('no save error on screen', await page.evaluate(() => {
      const b = document.getElementById('save-error-banner'); return !b || b.style.display === 'none'; }));
    ok('no page errors', !ctl.errors.length, ctl.errors.slice(0, 2).join(' | '));
    await ctx.close();
  }

  // ── Once a save has gone, a later hide sends nothing ─────────────────────
  {
    console.log('\n[Truck: an edit saved, then a colleague adds a row, then the tab is hidden]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    await page.evaluate(editEntry('e0005', 'notes', 'mine'));
    await sleep(1200);   // the debounce fired: saved
    ok('the edit was saved by its debounce', store.entries.find(e => e.id === 'e0005').notes === 'mine');
    store.entries.push({ ...truckEntries(1)[0], id: 'col-1', task_number: 'TR-9001', notes: 'added by a colleague' });
    const n = ctl.log.length;
    await hide(page);
    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await sleep(800);
    ok('nothing was sent', writes(ctl, TRUCK_BOOKS, n).length === 0, JSON.stringify(writes(ctl, TRUCK_BOOKS, n)));
    ok('  the colleague\'s row stands', store.entries.some(e => e.id === 'col-1'));
    await show(page);
    await sleep(1500);
    ok('the poll then brings it in', await page.evaluate(() => divEntries.some(e => e.id === 'col-1')));
    await ctx.close();
  }

  // ── The poll on coming back waits for a save still out ───────────────────
  {
    console.log('\n[Truck: back on the tab while the hide\'s save is still on its way]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    ctl.hold.add('PUT /api/truck-division');
    await page.evaluate(() => {
      divEntries.find(e => e.id === 'e0007').haul_fee = '777';
      schedSave();
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(300);
    ok('the flush went as keepalive and is still out', ctl.held.some(h => h.key === 'PUT /api/truck-division')
      && (await fetches(page, 'truck-division')).slice(-1).every(f => f.keepalive));
    await show(page);
    await sleep(600);
    ok('the poll did not read over it: the page still shows the edit', await entryOf(page, 'e0007', 'haul_fee') === '777');
    ctl.hold.clear();
    await letGo(ctl, 'PUT /api/truck-division');
    await show(page);
    await sleep(800);
    ok('answered, the server has it and the next poll keeps it',
      store.entries.find(e => e.id === 'e0007').haul_fee === '777' && await entryOf(page, 'e0007', 'haul_fee') === '777');
    await ctx.close();
  }

  // ── A poll's read that was out while a save went ─────────────────────────
  {
    console.log('\n[Truck: a poll\'s read still out while an edit is saved]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    ctl.hold.add('GET /api/truck-division');
    await show(page);
    await sleep(300);
    ok('the read is out', ctl.held.some(h => h.key === 'GET /api/truck-division'));
    ctl.hold.delete('GET /api/truck-division');
    await page.evaluate(editEntry('e0008', 'notes', 'later'));
    await sleep(1100);
    ok('the edit was saved', store.entries.find(e => e.id === 'e0008').notes === 'later');
    await letGo(ctl, 'GET /api/truck-division');
    await sleep(300);
    ok('the read, from before the save, is not taken up', await entryOf(page, 'e0008', 'notes') === 'later');
    await ctx.close();
  }

  // ── "Saved" once the server has it ───────────────────────────────────────
  {
    console.log('\n[Truck: "Saved" only once the server has the save]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    ctl.hold.add('PUT /api/truck-division');
    await page.evaluate(editEntry('e0009', 'notes', 'a'));
    await sleep(900);    // the debounce fired; the save is out
    ok('not "Saved" while the save is out', await page.evaluate(() => _isSaved) === false);
    ctl.hold.clear();
    await letGo(ctl, 'PUT /api/truck-division');
    ok('"Saved" once it is answered', await page.evaluate(() => _isSaved) === true);
    ctl.fail = { 'PUT /api/truck-division': 500 };
    await page.evaluate(editEntry('e0009', 'notes', 'b'));
    await sleep(1000);
    ok('a save the server refused is not "Saved"', await page.evaluate(() => _isSaved) === false);
    ok('  and the banner says it was not saved', await page.evaluate(() => {
      const b = document.getElementById('save-error-banner'); return !!b && b.style.display !== 'none'; }));
    ctl.fail = null;
    ctl.hold.add('PUT /api/truck-division');
    await page.evaluate(() => {
      divEntries.find(e => e.id === 'e0009').notes = 'c';
      schedSave();
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(300);
    ok('the hide\'s flush is not "Saved" before it is answered either', await page.evaluate(() => _isSaved) === false);
    ctl.hold.clear();
    await letGo(ctl, 'PUT /api/truck-division');
    ok('  and is once it is', await page.evaluate(() => _isSaved) === true && store.entries.find(e => e.id === 'e0009').notes === 'c');
    await ctx.close();
  }

  // ── The scheduler's boards ───────────────────────────────────────────────
  {
    console.log('\n[Truck: a dispatch board too big to go as keepalive, hidden inside its debounce]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    await page.evaluate(() => schedEnsureLoaded('trucking'));
    await page.waitForFunction(() => schedS('trucking').loaded, null, { timeout: 10000 });
    const big = schedBoardValue(520, 'b');
    const bytes = await page.evaluate(v => {
      const st = schedS('trucking');
      st.assignments = v.assignments;
      schedMarkDirty('trucking');
      const size = new Blob([JSON.stringify({ value: schedBlobValue(st) })]).size;
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      return size;
    }, big);
    ok('the board is past what keepalive carries (' + bytes.toLocaleString() + ' bytes)', bytes > 65536);
    await sleep(1500);
    const saved = store.blobs.fct_trucking_schedule;
    ok('it reached the server', !!saved && Object.values(saved.assignments).flat().length === 520,
      saved && String(Object.values(saved.assignments).flat().length));
    ok('  the ordinary way, after reading the board to merge with it, and was answered',
      (await fetches(page, 'fct_trucking_schedule')).slice(-1).every(f => !f.keepalive && f.outcome === 'answered 200')
      && ctl.log.some(q => q.key === 'GET /api/data/fct_trucking_schedule'),
      JSON.stringify((await fetches(page, 'fct_trucking_schedule')).slice(-1)));
    ok('  and the board reads saved', await page.evaluate(() => !schedS('trucking').dirty));
    await ctx.close();
  }
  {
    console.log('\n[Truck: a division edit and a board edit flushed together, past 64 KB between them]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 170 });
    await page.evaluate(() => schedEnsureLoaded('trucking'));
    await page.waitForFunction(() => schedS('trucking').loaded, null, { timeout: 10000 });
    const board = schedBoardValue(190, 'm');
    const sizes = await page.evaluate(v => {
      const st = schedS('trucking');
      st.assignments = v.assignments;
      schedMarkDirty('trucking');
      divEntries.find(e => e.id === 'e0011').haul_fee = '1111';
      schedSave();
      const out = {
        division: new Blob([JSON.stringify({ entries: divEntries, lists: divTruckLists })]).size,
        board: new Blob([JSON.stringify({ value: schedBlobValue(st) })]).size,
      };
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      return out;
    }, board);
    ok(`each fits alone, not both (division ${sizes.division.toLocaleString()}, board ${sizes.board.toLocaleString()} bytes)`,
      sizes.division < 61440 && sizes.board < 61440 && sizes.division + sizes.board > 65536, JSON.stringify(sizes));
    await sleep(1500);
    ok('the division edit reached the server', store.entries.find(e => e.id === 'e0011').haul_fee === '1111');
    ok('  and the board', Object.values(store.blobs.fct_trucking_schedule.assignments).flat().length === 190);
    const sent = await page.evaluate(() => window.__fetches.filter(f => f.method === 'PUT').slice(-2));
    ok('  the division as keepalive, the board the ordinary way; neither refused',
      sent.length === 2 && sent[0].keepalive && /truck-division/.test(sent[0].url) && !sent[1].keepalive
      && sent.every(f => f.outcome === 'answered 200'), JSON.stringify(sent));
    ok('no page errors', !ctl.errors.length, ctl.errors.slice(0, 2).join(' | '));
    await ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    // HIDE_FLUSH_ONLY=dust|truck runs one page's cases.
    const only = process.env.HIDE_FLUSH_ONLY;
    if (!only || only === 'dust') await dust(browser);
    if (!only || only === 'truck') await truck(browser);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error('FATAL', err); process.exit(1); });
