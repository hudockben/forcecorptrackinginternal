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
 *   - a book in the last 4 KB under 64 KB still goes as keepalive, and two
 *     flushes back to back are not refused: the allowance comes back once
 *     the answer has been read, when the browser lets the request go;
 *   - a number typed and not committed (the cursor still in the box) goes
 *     with the close — rows, Other Billing, Product Cost; one typed and typed
 *     back to what it was is nothing to send, after a colleague's save;
 *   - a save that failed for want of an answer goes again on the next hide or
 *     close — rows, the UB rate, a list edit, Other Billing, Product Cost — and
 *     the poll then keeps it; one the server refused does not, and once the
 *     poll has read the server's copy back, nothing of it goes; a 408 or 429
 *     is no refusal (the config queue tries it again), and a refusal does not
 *     stop a later save that got no answer; a failed import is the import's;
 *   - the last Other Billing and Product Cost rows deleted inside the
 *     debounce: the empty books go;
 *   - the save dot after a hide's save: not left on "saving", and an error
 *     left up — not painted over by another book's save in the same hide, nor
 *     blanked by an earlier save's fade;
 *   - Other Billing's poll drops a read a save overtook, and waits for every
 *     save of the book still out, not only the last.
 * Truck:
 *   - the same for a division past 64 KB, and in the last 4 KB under it;
 *   - once an edit's save has gone, a later hide sends nothing, so a row a
 *     colleague added since stands;
 *   - the poll waits for a save still out, and drops a read a save overtook;
 *   - "Saved" only once the server has the save — whichever save carries it;
 *     a CSV import whose save failed does not end on "SAVED";
 *   - a time typed and not committed goes with the close (with the keyboard,
 *     and in a browser that holds change until the box is left); one typed
 *     back sends nothing; a save that got no answer goes again on the next
 *     hide, and the poll keeps it;
 *   - nothing is saved before the division has been read: a failed first read
 *     and Intercompany's rows are not sent as the division;
 *   - the poll takes up "Not a driver", so a colleague's is not written over;
 *   - a merge or unit rename waiting on a dispatch board's load is not read
 *     over by the poll, and goes with a close in that wait; one made while a
 *     board is already loading waits for it and renames its hauls too;
 *   - a scheduler board too big to go as keepalive — alone, or beside the
 *     division's flush, on a hide or a close — is saved the ordinary way,
 *     merged, never written over a colleague's hauls as it is;
 *   - a board flushed on a hide reads saved once answered, so a later hide
 *     sends nothing over a colleague's haul; an edit made while the board's
 *     save is out reaches the server too; a close's save answered while the
 *     merge's read is out does not make that read drop the edit; a hide while
 *     the read is out sends the board; a hide's save that fails is retried,
 *     merged.
 *
 * HIDE_FLUSH_FAIL_FAST=1 stops at the first failure.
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
  else   {
    failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : ''));
    // HIDE_FLUSH_FAIL_FAST=1 stops at the first failure (mutation runs).
    if (process.env.HIDE_FLUSH_FAIL_FAST) { console.log(`\n${passed} passed, ${failed} failed`); process.exit(1); }
  }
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
    // A read that fails: `ctl.failGet[key]` times, with that status.
    if (m === 'GET' && ctl.failGet && ctl.failGet[key] && ctl.failGet[key].times > 0) {
      ctl.failGet[key].times--;
      ctl.log.push({ key, bytes: 0 });
      return json({ error: 'down' }, ctl.failGet[key].status);
    }
    const answer = m === 'GET' ? handle(m, p, null) : null;   // a read sees the server as it arrives
    ctl.log.push({ key, bytes: utf8(body) });
    if (ctl.hold.has(key)) await new Promise(go => ctl.held.push({ key, go }));
    if (m !== 'GET' && ctl.fail && ctl.fail[key]) return json({ error: 'down' }, ctl.fail[key]);
    // A write that fails `ctl.failPut[key].times` times, then goes through.
    if (m !== 'GET' && ctl.failPut && ctl.failPut[key] && ctl.failPut[key].times > 0) {
      ctl.failPut[key].times--;
      return json({ error: 'busy' }, ctl.failPut[key].status);
    }
    // No answer at all: the connection dropped.
    if (m !== 'GET' && ctl.abort && ctl.abort[key]) return route.abort('failed').catch(() => {});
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
      // Payroll rows the server no longer has (un-approved), which it drops and names.
      const withdrawn = (store.withdraw || []).filter(id => byId.has(id));
      withdrawn.forEach(id => byId.delete(id));
      store.rows = [...byId.values()];
      return { body: { ok: true, withdrawn } };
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

  // ── A book in the last 4 KB under 64 KB still goes as keepalive ──────────
  {
    console.log('\n[Dust: a book between 60 and 64 KB, a row edited and the tab hidden inside the debounce]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 162 });
    const bytes = await page.evaluate(() => new Blob([JSON.stringify({ dustRows: rows, deletedIds: [] })]).size);
    ok('the book is between 60 and 64 KB (' + bytes.toLocaleString() + ' bytes)', bytes > 61440 && bytes <= 65536);
    await page.evaluate(() => {
      set(rows.findIndex(r => r.id === 'r0100'), 'gallons_ub', '4321');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(1200);
    const last = (await fetches(page, 'dust-rows')).slice(-1);
    ok('the flush went as keepalive — what a closing page still sends — and was answered',
      last.length === 1 && last[0].keepalive && last[0].outcome === 'answered 200', JSON.stringify(last));
    ok('  the edit reached the server', store.rows.find(r => r.id === 'r0100').gallons_ub === '4321');
    await ctx.close();
  }

  // ── A number typed and not yet committed, the tab closed ─────────────────
  {
    console.log('\n[Dust: a number typed into a row, the tab closed with the cursor still in the box]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    const idx = await page.evaluate(() => rows.findIndex(r => r.id === 'r0059'));
    await page.click('.tab-btn[data-tab="tracking"]');
    await page.click(`input[oninput="_liveSet(${idx},'gallons_ub',this.value)"]`);
    await page.keyboard.press('Control+A');
    await page.keyboard.type('1577');
    await sleep(1300);
    ok('typed with the keyboard: in the row, still in the box, no save waiting', await page.evaluate(i =>
      rows[i].gallons_ub === '1577' && document.activeElement.tagName === 'INPUT' && saveTimer == null, idx));
    const n = ctl.log.length;
    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await sleep(800);
    ok('the close sends the rows, carrying it', store.rows.find(r => r.id === 'r0059').gallons_ub === '1577',
      store.rows.find(r => r.id === 'r0059').gallons_ub);
    ok('  once, as keepalive', writes(ctl, /dust-rows/, n).length === 1
      && (await fetches(page, 'dust-rows')).slice(-1).every(f => f.keepalive), JSON.stringify(writes(ctl, DUST_BOOKS, n)));
    // Other Billing and Product Cost type the same way (oninput → their live setters).
    const m = ctl.log.length;
    await page.evaluate(() => { _obLiveSet(0, 'gallons_bags', '433'); _pcLiveSet(0, 'units', '44'); });
    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await sleep(800);
    ok('so are an Other Billing and a Product Cost number', store.ob[0].gallons_bags === '433' && store.pc[0].units === '44',
      JSON.stringify([store.ob[0].gallons_bags, store.pc[0].units]));
    ok('  and the rows, sent already, are not sent again', writes(ctl, /dust-rows/, m).length === 0,
      JSON.stringify(writes(ctl, DUST_BOOKS, m)));
    await ctx.close();
  }

  // ── A save that failed goes again on the next hide ───────────────────────
  {
    console.log('\n[Dust: a row save that failed, then the tab hidden once the server is back]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    ctl.fail = { 'PUT /api/dust-rows': 503 };
    await page.evaluate(() => set(rows.findIndex(r => r.id === 'r0010'), 'gallons_ub', '7777'));
    await sleep(1500);
    ok('its save failed', store.rows.find(r => r.id === 'r0010').gallons_ub === '1200');
    ctl.fail = null;
    await hide(page);
    await sleep(700);
    ok('the hide sends it again, and the server has it', store.rows.find(r => r.id === 'r0010').gallons_ub === '7777',
      store.rows.find(r => r.id === 'r0010').gallons_ub);
    await show(page);
    await sleep(1200);
    ok('  the poll on coming back keeps it', await page.evaluate(() => rows.find(r => r.id === 'r0010').gallons_ub) === '7777');
    let n = ctl.log.length;
    await hide(page);
    await sleep(600);
    ok('  and the hide after that, with it saved, sends nothing', writes(ctl, DUST_BOOKS, n).length === 0,
      JSON.stringify(writes(ctl, DUST_BOOKS, n)));
    await show(page);
    await sleep(800);
    // A rate limit is no refusal: another try may get past it.
    ctl.fail = { 'PUT /api/dust-rows': 429 };
    await page.evaluate(() => set(rows.findIndex(r => r.id === 'r0016'), 'gallons_ub', '4444'));
    await sleep(1500);
    ctl.fail = null;
    await hide(page);
    await sleep(600);
    ok('a save met by a rate limit (429) goes again on the next hide', store.rows.find(r => r.id === 'r0016').gallons_ub === '4444');
    await show(page);
    await sleep(800);
    // A refusal is the answer the same save gets again: not sent again.
    ctl.fail = { 'PUT /api/dust-rows': 409 };
    await page.evaluate(() => set(rows.findIndex(r => r.id === 'r0011'), 'gallons_ub', '6666'));
    await sleep(1500);
    ctl.fail = null;
    n = ctl.log.length;
    await hide(page);
    await sleep(600);
    ok('a save the server refused is not sent again by a hide', writes(ctl, /dust-rows/, n).length === 0,
      JSON.stringify(writes(ctl, DUST_BOOKS, n)));
    await ctx.close();
  }
  {
    console.log('\n[Dust: a row save that failed, then the poll reads the server\'s copy before any hide]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    ctl.fail = { 'PUT /api/dust-rows': 503 };
    await page.evaluate(() => set(rows.findIndex(r => r.id === 'r0012'), 'gallons_ub', '5555'));
    await sleep(1500);
    ctl.fail = null;
    store.rows.find(r => r.id === 'r0013').inv_number = 'COLLEAGUE';
    await show(page);   // the minute's poll
    await sleep(1200);
    const n = ctl.log.length;
    await hide(page);
    await sleep(600);
    ok('once the poll has taken up the server\'s copy, a hide sends nothing of it back',
      writes(ctl, /dust-rows/, n).length === 0 && store.rows.find(r => r.id === 'r0013').inv_number === 'COLLEAGUE',
      JSON.stringify(writes(ctl, DUST_BOOKS, n)));
    await ctx.close();
  }
  {
    console.log('\n[Dust: Other Billing and Product Cost saves that failed]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    ctl.abort = { 'PUT /api/data/dust_other_billing_rows': true, 'PUT /api/data/dust_product_cost_rows': true };
    await page.evaluate(() => { obSet(0, 'gallons_bags', '410'); pcSet(0, 'units', '41'); });
    await sleep(1500);
    ok('both saves failed', store.ob[0].gallons_bags === '400' && store.pc[0].units === '40');
    ctl.abort = null;
    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await sleep(800);
    ok('the close sends both again, and the server has them', store.ob[0].gallons_bags === '410' && store.pc[0].units === '41',
      JSON.stringify([store.ob[0].gallons_bags, store.pc[0].units]));
    await ctx.close();
  }
  {
    console.log('\n[Dust: a UB rate whose save failed, then the tab hidden]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    ctl.fail = { 'PUT /api/dust-config': 503 };
    await page.evaluate(() => onUbRateChange('0.44'));
    await sleep(4500);   // the debounce, and the config queue's three tries
    ok('its save failed', store.ub === 0.35 && await page.evaluate(() => _configPutInFlight === 0), String(store.ub));
    ctl.fail = null;
    await hide(page);
    await sleep(700);
    ok('the hide sends the config again, carrying it', store.ub === 0.44, String(store.ub));
    await show(page);
    await sleep(800);
    // A list edit (Manage Lists saves at once, through the same queue).
    ctl.fail = { 'PUT /api/dust-config': 503 };
    await page.evaluate(() => { dustLists.employees.push('Nora Quinn'); saveLists(); });
    await sleep(3600);   // the queue's three tries
    ok('a list edit whose save failed', !store.lists.employees.includes('Nora Quinn')
      && await page.evaluate(() => _configPutInFlight === 0));
    ctl.fail = null;
    await hide(page);
    await sleep(700);
    ok('  is sent again by the next hide', store.lists.employees.includes('Nora Quinn'), JSON.stringify(store.lists.employees));
    ok('  and the dot no longer says it failed', await page.evaluate(() => !/error/.test(saveDot.className)),
      await page.evaluate(() => saveDot.className));
    await ctx.close();
  }
  {
    console.log('\n[Dust: a UB rate and a profit margin whose saves failed, then the poll, then the tab hidden]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    ctl.fail = { 'PUT /api/dust-config': 503 };
    await page.evaluate(() => onUbRateChange('0.46'));
    await sleep(4500);
    ok('its save failed', store.ub === 0.35 && await page.evaluate(() => _configPutInFlight === 0), String(store.ub));
    ctl.fail = null;
    // The poll's quiet spell after a config save, run out.
    await page.evaluate(() => { _configChangedAt = 0; });
    await show(page);
    await sleep(1200);
    ok('the poll read the config back, keeping the rate this tab has not saved',
      await page.evaluate(() => typeof _configLostSeq !== 'undefined' && _configLostSeq === 0 && Math.abs(ubRate - 0.46) < 1e-9));
    await hide(page);
    await sleep(700);
    ok('  which the next hide sends', store.ub === 0.46, String(store.ub));
    await show(page);
    await sleep(800);
    ctl.fail = { 'PUT /api/dust-config': 503 };
    await page.evaluate(() => { document.getElementById('pm-base-gal').value = '333'; pmOnInput(); });
    await sleep(4500);
    ok('a profit margin whose save failed', store.pm.base_gal !== 333, JSON.stringify(store.pm));
    ctl.fail = null;
    await page.evaluate(() => { _configChangedAt = 0; });
    await show(page);
    await sleep(1200);
    ok('  kept by the poll', await page.evaluate(() => typeof _configLostSeq !== 'undefined' && _configLostSeq === 0 && profitMargin.base_gal === 333));
    await hide(page);
    await sleep(700);
    ok('  and sent by the next hide', store.pm.base_gal === 333, JSON.stringify(store.pm));
    await ctx.close();
  }

  // ── A flush the moment the one before it is answered ─────────────────────
  {
    console.log('\n[Dust: two Product Cost flushes, the second sent the moment the first is answered]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    const res = await page.evaluate(async () => {
      pcRows = Array.from({ length: 200 }, (_, i) => ({ ...pcRows[0], id: 'pc-' + i, supplier: 'Supplier ' + i }));
      const size = new Blob([JSON.stringify({ value: pcRows })]).size;
      const a = await pcSave({ keepalive: true });
      pcRows[0].units = '42';
      const b = await pcSave({ keepalive: true });
      return { size, a, b, sent: window.__fetches.filter(f => f.method === 'PUT').slice(-2) };
    });
    ok(`two do not fit at once (${res.size.toLocaleString()} bytes each)`, res.size * 2 > 65536 && res.size < 65536);
    ok('the second is not refused: the first is still counted until its answer is read, so the second goes the ordinary way',
      res.a === true && res.b === true && res.sent[0].keepalive && !res.sent[1].keepalive, JSON.stringify(res.sent));
    ok('  the server has it', store.pc[0].units === '42');
    await page.waitForFunction(() => typeof _keepaliveTake !== 'function' || (_keepaliveTake.out || 0) === 0, null, { timeout: 5000 });
    const third = await page.evaluate(async () => {
      pcRows[0].units = '43';
      const ok3 = await pcSave({ keepalive: true });
      return { ok3, sent: window.__fetches.filter(f => f.method === 'PUT').slice(-1)[0] };
    });
    ok('once it has been read, the next goes as keepalive again, and is answered',
      third.ok3 && third.sent.keepalive && store.pc[0].units === '43', JSON.stringify(third));
    await ctx.close();
  }

  // ── The last row deleted, the tab hidden inside the debounce ─────────────
  {
    console.log('\n[Dust: the last Other Billing and Product Cost rows deleted, the tab hidden inside the debounce]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    await page.evaluate(() => {
      obDeleteRow(0);
      pcDeleteRow(0);
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(800);
    ok('both deletes reach the server', store.ob.length === 0 && store.pc.length === 0,
      JSON.stringify([store.ob.length, store.pc.length]));
    await show(page);
    await sleep(1200);
    ok('  and the poll on coming back does not bring the row back', await page.evaluate(() => obRows.length === 0));
    await ctx.close();
  }

  // ── The save dot after a hide ────────────────────────────────────────────
  {
    console.log('\n[Dust: the save dot after a hide\'s save]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    await page.evaluate(() => {
      obSet(0, 'gallons_bags', '411');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(700);
    ok('an Other Billing flush, answered, does not leave the dot on "saving"', store.ob[0].gallons_bags === '411'
      && await page.evaluate(() => !/saving/.test(saveDot.className)), await page.evaluate(() => saveDot.className));
    await show(page);
    await sleep(800);
    ctl.fail = { 'PUT /api/dust-rows': 503 };
    await page.evaluate(() => {
      set(rows.findIndex(r => r.id === 'r0014'), 'gallons_ub', '3333');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(4000);
    ok('a hide\'s save that failed leaves the error up for the office to see on coming back',
      await page.evaluate(() => /error/.test(saveDot.className)), await page.evaluate(() => saveDot.className));
    await ctx.close();
  }

  // ── Other Billing's poll and its saves ───────────────────────────────────
  {
    console.log('\n[Dust: an Other Billing poll\'s read still out while an edit is saved]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    ctl.hold.add('GET /api/data/dust_other_billing_rows');
    await show(page);
    await sleep(300);
    ok('the read is out', ctl.held.some(h => h.key === 'GET /api/data/dust_other_billing_rows'));
    ctl.hold.clear();
    await page.evaluate(() => obSet(0, 'gallons_bags', '420'));
    await sleep(1400);
    ok('the edit was saved', store.ob[0].gallons_bags === '420');
    await letGo(ctl, 'GET /api/data/dust_other_billing_rows');
    await sleep(300);
    ok('the read, from before the save, is not taken up', await page.evaluate(() => obRows[0].gallons_bags) === '420');
    await ctx.close();
  }
  {
    console.log('\n[Dust: two Other Billing saves out, the first answered, then back on the tab]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    ctl.hold.add('PUT /api/data/dust_other_billing_rows');
    await page.evaluate(() => obSet(0, 'gallons_bags', '430'));
    await sleep(1400);   // the debounce fired: its save is out
    await page.evaluate(() => {
      obSet(0, 'trucking_hrs', '3');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(300);
    ok('both saves are out', ctl.held.filter(h => h.key === 'PUT /api/data/dust_other_billing_rows').length === 2);
    ctl.hold.clear();
    await letGo(ctl, 'PUT /api/data/dust_other_billing_rows');   // the first: the server has 430, not 3 hours
    await show(page);
    await sleep(800);
    ok('the poll does not read over the edit the second still carries',
      await page.evaluate(() => obRows[0].trucking_hrs) === '3', await page.evaluate(() => obRows[0].trucking_hrs));
    await letGo(ctl, 'PUT /api/data/dust_other_billing_rows');
    ok('  which then reaches the server', store.ob[0].trucking_hrs === '3' && store.ob[0].gallons_bags === '430');
    await ctx.close();
  }
  // ── A number typed and typed back is nothing to send ─────────────────────
  {
    console.log('\n[Dust: a number typed and typed back, then a colleague saves, then the tab is hidden or closed]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    const idx = await page.evaluate(() => rows.findIndex(r => r.id === 'r0059'));
    await page.click('.tab-btn[data-tab="tracking"]');
    await page.click(`input[oninput="_liveSet(${idx},'gallons_ub',this.value)"]`);
    await page.keyboard.press('End');
    await page.keyboard.type('5');
    await page.keyboard.press('Backspace');   // back to what it was: no change event comes
    // The same in Other Billing and Product Cost, as their boxes' oninput calls them.
    await page.evaluate(() => {
      _obLiveSet(0, 'gallons_bags', '4005'); _obLiveSet(0, 'gallons_bags', '400');
      _pcLiveSet(0, 'units', '45');          _pcLiveSet(0, 'units', '40');
    });
    await sleep(1300);
    // Saved by colleagues since this tab last read.
    store.rows.find(r => r.id === 'r0030').inv_number = 'COLLEAGUE';
    store.ob.push({ ...clone(OB_ROW), id: 'ob-colleague' });
    store.pc.push({ ...clone(PC_ROW), id: 'pc-colleague' });
    const n = ctl.log.length;
    await hide(page);
    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await sleep(800);
    ok('nothing is sent: the books hold nothing new', writes(ctl, DUST_BOOKS, n).length === 0,
      JSON.stringify(writes(ctl, DUST_BOOKS, n)));
    ok('  the colleagues\' row edit and their new rows stand', store.rows.find(r => r.id === 'r0030').inv_number === 'COLLEAGUE'
      && store.ob.some(r => r.id === 'ob-colleague') && store.pc.some(r => r.id === 'pc-colleague'));
    await ctx.close();
  }

  // ── A failed import is the import's to say ───────────────────────────────
  {
    console.log('\n[Dust: an import whose save failed, then the tab hidden]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    ctl.fail = { 'PUT /api/dust-rows': 503 };
    await page.evaluate(() => {
      openImportModal();
      document.getElementById('importUpdateMode').checked = true;
      importBuffer = [{ ...rows.find(r => r.id === 'r0010'), id: undefined, gallons_ub: '5000' }];
      return confirmImport();
    });
    await sleep(500);
    ok('the import says its save failed', await page.evaluate(() =>
      /failed/i.test((document.getElementById('importStatus') || {}).textContent || '')));
    ctl.fail = null;
    await page.evaluate(() => closeImportModal());
    store.rows.find(r => r.id === 'r0031').inv_number = 'COLLEAGUE';
    const n = ctl.log.length;
    await hide(page);
    await sleep(600);
    ok('the hide sends no rows: the tab\'s own book holds nothing unsent', writes(ctl, /dust-rows/, n).length === 0
      && store.rows.find(r => r.id === 'r0031').inv_number === 'COLLEAGUE', JSON.stringify(writes(ctl, DUST_BOOKS, n)));
    await ctx.close();
  }
  {
    console.log('\n[Dust: a row save that failed, then an import that saves]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    ctl.fail = { 'PUT /api/dust-rows': 503 };
    await page.evaluate(() => set(rows.findIndex(r => r.id === 'r0015'), 'gallons_ub', '1515'));
    await sleep(1500);
    ctl.fail = null;
    store.withdraw = ['r0002'];   // and payroll has since withdrawn one of the rows the tab holds
    await page.evaluate(() => {
      openImportModal();
      document.getElementById('importUpdateMode').checked = true;
      importBuffer = [{ ...rows.find(r => r.id === 'r0010'), id: undefined, gallons_ub: '5000' }];
      return confirmImport();
    });
    await sleep(600);
    ok('the import saved, carrying the failed edit too', store.rows.find(r => r.id === 'r0015').gallons_ub === '1515'
      && store.rows.find(r => r.id === 'r0010').gallons_ub === '5000');
    ok('  and the row payroll withdrew stays off the page', await page.evaluate(() => !rows.some(r => r.id === 'r0002')));
    store.rows.find(r => r.id === 'r0030').inv_number = 'COLLEAGUE';
    const n = ctl.log.length;
    await hide(page);
    await sleep(600);
    ok('  so the next hide sends nothing over a colleague\'s edit', writes(ctl, /dust-rows/, n).length === 0
      && store.rows.find(r => r.id === 'r0030').inv_number === 'COLLEAGUE', JSON.stringify(writes(ctl, DUST_BOOKS, n)));
    await ctx.close();
  }
  {
    console.log('\n[Dust: a box holding 0 typed into and emptied again]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    const unsent = await page.evaluate(() => {
      const i = rows.findIndex(r => r.id === 'r0016');
      rows[i].gallons_ub = 0;   // as an import's '0' leaves it: the box shows nothing
      _liveSet(i, 'gallons_ub', '5');
      _liveSet(i, 'gallons_ub', '');
      return typeof _rowsUnsent === 'function' ? _rowsUnsent() : null;
    });
    ok('nothing to send: the box shows what it showed', unsent === false);
    await ctx.close();
  }

  // ── A rate limit is no refusal ───────────────────────────────────────────
  {
    console.log('\n[Dust: a UB rate whose save met a rate limit (429), then the tab hidden]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    ctl.fail = { 'PUT /api/dust-config': 429 };
    await page.evaluate(() => onUbRateChange('0.47'));
    await sleep(4500);   // the debounce, and the queue's three tries
    ok('its save failed, and nothing says the server refused it', store.ub === 0.35
      && await page.evaluate(() => !_dustConfigRefusal), await page.evaluate(() => _dustConfigRefusal));
    ctl.fail = null;
    await hide(page);
    await sleep(700);
    ok('the hide sends it again', store.ub === 0.47, String(store.ub));
    await show(page);
    await sleep(800);
    // A 429 on the queue's first try: its next try saves it, no hide needed.
    ctl.failPut = { 'PUT /api/dust-config': { times: 1, status: 429 } };
    const nq = ctl.log.length;
    await page.evaluate(() => onUbRateChange('0.49'));
    await sleep(3000);
    ok('the queue tries a 429 again, and its next try saves it', store.ub === 0.49
      && ctl.failPut['PUT /api/dust-config'].times === 0
      && writes(ctl, /dust-config/, nq).length >= 2, String(store.ub));
    ctl.failPut = null;
    // A hide's own config save answered 429: no refusal either, and the next hide sends it.
    ctl.fail = { 'PUT /api/dust-config': 429 };
    await page.evaluate(() => {
      onUbRateChange('0.51');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(600);
    ok('a hide\'s config save met by a 429 is no refusal', store.ub === 0.49
      && await page.evaluate(() => !_dustConfigRefusal), await page.evaluate(() => _dustConfigRefusal));
    ctl.fail = null;
    await show(page);
    await sleep(300);
    await hide(page);
    await sleep(600);
    ok('  and the next hide sends it', store.ub === 0.51, String(store.ub));
    await show(page);
    await sleep(500);
    // A refusal, then a save that gets no answer: that one still goes again.
    ctl.fail = { 'PUT /api/dust-config': 409 };
    await page.evaluate(() => onUbRateChange('0'));
    await sleep(1500);
    ok('a refused save', await page.evaluate(() => !!_dustConfigRefusal) && store.ub === 0.51, String(store.ub));
    ctl.fail = { 'PUT /api/dust-config': 503 };
    await page.evaluate(() => { dustLists.employees.push('Ike Mendez'); saveLists(); });
    await sleep(3600);
    ctl.fail = null;
    await hide(page);
    await sleep(700);
    ok('  then a list edit whose save got no answer: the hide sends it, refusal or not',
      store.lists.employees.includes('Ike Mendez'), JSON.stringify(store.lists.employees));
    await ctx.close();
  }

  // ── The dot, when one book's save fails and another's goes through ───────
  {
    console.log('\n[Dust: a hide whose row save fails while its Other Billing save goes through]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    ctl.fail = { 'PUT /api/dust-rows': 503 };
    ctl.hold.add('PUT /api/data/dust_other_billing_rows');
    await page.evaluate(() => {
      set(rows.findIndex(r => r.id === 'r0015'), 'gallons_ub', '2222');
      obSet(0, 'gallons_bags', '412');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(600);    // the rows' save has failed; Other Billing's is held
    ctl.hold.clear();
    await letGo(ctl, 'PUT /api/data/dust_other_billing_rows');
    await sleep(300);
    ok('the dot stays on the error: the rows still are not saved', store.ob[0].gallons_bags === '412'
      && await page.evaluate(() => /error/.test(saveDot.className)), await page.evaluate(() => saveDot.className));
    // A refusal (not a save to send again) in one hide, beside a success.
    await show(page);
    await sleep(500);
    ctl.fail = { 'PUT /api/dust-rows': 409 };
    ctl.hold.add('PUT /api/data/dust_other_billing_rows');
    await page.evaluate(() => {
      set(rows.findIndex(r => r.id === 'r0019'), 'gallons_ub', '1919');
      obSet(0, 'gallons_bags', '413');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(600);
    ctl.hold.clear();
    await letGo(ctl, 'PUT /api/data/dust_other_billing_rows');
    await sleep(300);
    ok('a refusal in the same hide is not painted over either', store.ob[0].gallons_bags === '413'
      && await page.evaluate(() => /error/.test(saveDot.className)), await page.evaluate(() => saveDot.className));
    await ctx.close();
  }
  {
    console.log('\n[Dust: a save just answered, then within its moment a hide whose save fails]');
    const { ctx, page, ctl, store } = await openDust(browser, { rows: 60 });
    await page.evaluate(() => set(rows.findIndex(r => r.id === 'r0017'), 'gallons_ub', '1717'));
    await sleep(1300);   // saved by its debounce: "saved", fading
    ok('the debounced save is "saved"', await page.evaluate(() => /saved/.test(saveDot.className)));
    ctl.fail = { 'PUT /api/dust-rows': 503 };
    await page.evaluate(() => {
      set(rows.findIndex(r => r.id === 'r0018'), 'gallons_ub', '1818');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(3500);   // past the first save's fade
    ok('its fade does not blank the hide\'s error', await page.evaluate(() => /error/.test(saveDot.className)),
      await page.evaluate(() => saveDot.className));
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

async function openTruck(browser, { entries = 50, blobs = {}, failGet = null, waitLoaded = true } = {}) {
  const ctx  = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  // The page's clock stands in the fixture's year (its hauls are 2026): Truck
  // Tracking opens on the year the page's clock is in.
  await ctx.clock.install({ time: new Date('2026-11-02T15:00:00Z') });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  const store = { entries: truckEntries(entries),
                  lists: { drivers: ['Pat Reilly'], customers: ['Ox Hill'], units: [{ name: '12', number: '12', type: 'triaxle' }],
                           locations: [], materials: [] },
                  blobs: { fct_trucking_schedule: schedBoardValue(4), fct_trucking_labor_schedule: schedBoardValue(0), ...blobs } };
  const ctl = { store, log: [], hold: new Set(), held: [], fail: null, failGet, errors };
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
  if (waitLoaded) await page.waitForFunction(n => typeof divEntries !== 'undefined' && divEntries.length === n && _divEntriesLoaded,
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
    ok('a save that failed is not "Saved"', await page.evaluate(() => _isSaved) === false);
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

  // ── A division in the last 4 KB under 64 KB still goes as keepalive ──────
  {
    console.log('\n[Truck: a division between 60 and 64 KB, an entry edited and the tab hidden inside the debounce]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 230 });
    const bytes = await page.evaluate(() => new Blob([JSON.stringify({ entries: divEntries, lists: divTruckLists })]).size);
    ok('the division is between 60 and 64 KB (' + bytes.toLocaleString() + ' bytes)', bytes > 61440 && bytes <= 65536);
    await page.evaluate(() => {
      divEntries.find(e => e.id === 'e0100').haul_fee = '4321';
      schedSave();
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(1000);
    const last = (await fetches(page, 'truck-division')).slice(-1);
    ok('the flush went as keepalive and was answered', last.length === 1 && last[0].keepalive
      && last[0].outcome === 'answered 200', JSON.stringify(last));
    ok('  the edit reached the server', store.entries.find(e => e.id === 'e0100').haul_fee === '4321');
    await ctx.close();
  }

  // ── A flush the moment the one before it is answered ─────────────────────
  {
    console.log('\n[Truck: two flushes, the second sent the moment the first is answered]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 130 });
    const res = await page.evaluate(async () => {
      const size = new Blob([JSON.stringify({ entries: divEntries, lists: divTruckLists })]).size;
      divEntries.find(e => e.id === 'e0003').notes = 'first';
      const a = await tdDivPut({ keepalive: true });
      divEntries.find(e => e.id === 'e0003').notes = 'second';
      const b = await tdDivPut({ keepalive: true });
      return { size, a, b, sent: window.__fetches.filter(f => f.method === 'PUT').slice(-2) };
    });
    ok(`two do not fit at once (${res.size.toLocaleString()} bytes each)`, res.size * 2 > 65536 && res.size < 65536);
    await sleep(300);
    ok('the second is not refused: the first is still counted until its answer is read, so the second goes the ordinary way',
      res.a === true && res.b === true && res.sent[0].keepalive && !res.sent[1].keepalive, JSON.stringify(res.sent));
    ok('  the server has it', store.entries.find(e => e.id === 'e0003').notes === 'second');
    await ctx.close();
  }

  // ── A time typed and not yet committed, the tab closed ───────────────────
  {
    // Chromium fires change with every keyboard edit of a time box (see the
    // keyboard case below); this is a browser that holds it until the box is left.
    console.log('\n[Truck: a start time typed in a browser that commits on leaving the box, the tab closed in it]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    await page.evaluate(() => _liveHours('e0004', 'actual_start', '05:15'));   // the box's oninput
    await sleep(900);
    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await sleep(800);
    ok('the close sends the division, carrying it', store.entries.find(e => e.id === 'e0004').actual_start === '05:15',
      store.entries.find(e => e.id === 'e0004').actual_start);
    await ctx.close();
  }

  // ── A save that failed goes again on the next hide ───────────────────────
  {
    console.log('\n[Truck: a division save that got no answer, then the tab hidden once the network is back]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    ctl.abort = { 'PUT /api/truck-division': true };
    await page.evaluate(editEntry('e0006', 'haul_fee', '666'));
    await sleep(1200);
    ok('its save failed, and the banner says the edits are kept', store.entries.find(e => e.id === 'e0006').haul_fee === '850'
      && await page.evaluate(() => document.getElementById('save-error-banner').style.display !== 'none'));
    ctl.abort = null;
    await hide(page);
    await sleep(700);
    ok('the hide sends it again, and the server has it', store.entries.find(e => e.id === 'e0006').haul_fee === '666');
    await show(page);
    await sleep(1200);
    ok('  the poll on coming back keeps it', await entryOf(page, 'e0006', 'haul_fee') === '666');
    ok('  and says "Saved"', await page.evaluate(() => _isSaved) === true);
    const n = ctl.log.length;
    await hide(page);
    await sleep(600);
    ok('  the hide after that sends nothing', writes(ctl, TRUCK_BOOKS, n).length === 0, JSON.stringify(writes(ctl, TRUCK_BOOKS, n)));
    await ctx.close();
  }

  // ── "Saved" whichever save carries the edit ──────────────────────────────
  {
    console.log('\n[Truck: an edit whose save failed, then carried by a list\'s save]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    ctl.fail = { 'PUT /api/truck-division': 500 };
    await page.evaluate(editEntry('e0012', 'notes', 'x'));
    await sleep(1100);
    ok('not "Saved" after the failure', await page.evaluate(() => _isSaved) === false);
    ctl.fail = null;
    await page.evaluate(() => saveTruckLists());
    await sleep(500);
    ok('"Saved" once a list\'s save has carried it to the server', store.entries.find(e => e.id === 'e0012').notes === 'x'
      && await page.evaluate(() => _isSaved) === true);
    // A CSV import whose save fails is not "SAVED" either.
    await page.evaluate(() => document.querySelector('.tab-btn[data-tab="truck-tracking"]').click());
    await sleep(500);
    ctl.fail = { 'PUT /api/truck-division': 500 };
    await page.evaluate(() => importCSV('Task Number,Actual Date,Driver,Haul Fee\nTR-7777,2026-05-01,Pat Reilly,400\n'));
    await sleep(3600);
    const status = await page.evaluate(() => {
      const el = document.getElementById('save-status');
      return el ? { text: el.textContent, shown: el.style.display !== 'none' } : null;
    });
    ok('a CSV import whose save failed does not end on "SAVED"', !!status && !(status.shown && /SAVED/.test(status.text)),
      JSON.stringify(status));
    await ctx.close();
  }

  // ── Merge and rename hold the poll while the boards load ─────────────────
  {
    console.log('\n[Truck: a driver merged while a dispatch board is still loading, and the poll runs]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    ctl.hold.add('GET /api/data/fct_trucking_schedule');
    await page.evaluate(() => { mergeIntoName('drivers', 'Pat Reilly', 'Patrick Reilly'); });
    await sleep(300);
    ok('the merge is waiting on the board', ctl.held.some(h => h.key === 'GET /api/data/fct_trucking_schedule'));
    await show(page);   // the poll
    await sleep(800);
    ok('the poll did not read over the renamed rows', await entryOf(page, 'e0001', 'driver') === 'Patrick Reilly',
      await entryOf(page, 'e0001', 'driver'));
    ctl.hold.clear();
    while (await letGo(ctl, 'GET /api/data/fct_trucking_schedule'));
    await sleep(800);
    ok('  and the merge\'s save carries them to the server', store.entries.every(e => e.driver === 'Patrick Reilly'),
      JSON.stringify([...new Set(store.entries.map(e => e.driver))]));
    await ctx.close();
  }

  // ── The scheduler's boards: answered, done ───────────────────────────────
  {
    console.log('\n[Truck: a dispatch board flushed on a hide, then a colleague adds a haul, then the tab is hidden again]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    await page.evaluate(() => schedEnsureLoaded('trucking'));
    await page.waitForFunction(() => schedS('trucking').loaded, null, { timeout: 10000 });
    await page.evaluate(() => {
      const st = schedS('trucking');
      st.assignments['2026-04-01'].push({ id: 'mine-1', driver: 'Pat Reilly', customer: 'Ox Hill', unit: '12', start: '07:00', notes: 'mine' });
      schedMarkDirty('trucking');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(800);
    const flushed = (await fetches(page, 'fct_trucking_schedule')).slice(-1);
    ok('the board went as keepalive and the server has it', flushed.length === 1 && flushed[0].keepalive
      && store.blobs.fct_trucking_schedule.assignments['2026-04-01'].some(a => a.id === 'mine-1'), JSON.stringify(flushed));
    ok('  answered, the board reads saved', await page.evaluate(() => !schedS('trucking').dirty && schedS('trucking').status === 'saved'),
      await page.evaluate(() => JSON.stringify({ dirty: schedS('trucking').dirty, status: schedS('trucking').status })));
    await show(page);
    await sleep(500);
    store.blobs.fct_trucking_schedule.assignments['2026-04-02'].push({ id: 'col-1', driver: 'Pat Reilly',
      customer: 'Ox Hill', unit: '12', start: '08:00', notes: 'a colleague\'s haul' });
    const n = ctl.log.length;
    await hide(page);
    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await sleep(800);
    ok('the next hide and close send nothing', writes(ctl, TRUCK_BOOKS, n).length === 0, JSON.stringify(writes(ctl, TRUCK_BOOKS, n)));
    ok('  the colleague\'s haul stands', store.blobs.fct_trucking_schedule.assignments['2026-04-02'].some(a => a.id === 'col-1'));
    await ctx.close();
  }
  {
    console.log('\n[Truck: a board edit made while the board\'s save is out]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    await page.evaluate(() => schedEnsureLoaded('trucking'));
    await page.waitForFunction(() => schedS('trucking').loaded, null, { timeout: 10000 });
    ctl.hold.add('PUT /api/data/fct_trucking_schedule');
    const add = id => page.evaluate(id => {
      schedS('trucking').assignments['2026-04-01'].push({ id, driver: 'Pat Reilly', customer: 'Ox Hill', unit: '12', start: '07:00', notes: id });
      schedMarkDirty('trucking');
    }, id);
    await add('first');
    await sleep(1000);   // its debounce fired: merged and sent, and held
    ok('the first edit\'s save is out', ctl.held.some(h => h.key === 'PUT /api/data/fct_trucking_schedule'));
    await add('second');
    await sleep(900);    // its debounce fired too, and waits on the save out
    ctl.hold.clear();
    await letGo(ctl, 'PUT /api/data/fct_trucking_schedule');
    await sleep(2000);
    const ids = store.blobs.fct_trucking_schedule.assignments['2026-04-01'].map(a => a.id);
    ok('the edit made while it was out reaches the server too', ids.includes('first') && ids.includes('second'), JSON.stringify(ids));
    ok('  and the board then reads saved', await page.evaluate(() => !schedS('trucking').dirty));
    await ctx.close();
  }
  {
    console.log('\n[Truck: the tab closed with a division edit and a board edit waiting, past 64 KB between them]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 170 });
    await page.evaluate(() => schedEnsureLoaded('trucking'));
    await page.waitForFunction(() => schedS('trucking').loaded, null, { timeout: 10000 });
    // A colleague's haul, added since this tab read the board.
    store.blobs.fct_trucking_schedule.assignments['2026-04-03'].push({ id: 'col-9', driver: 'Pat Reilly',
      customer: 'Ox Hill', unit: '12', start: '10:00', notes: 'a colleague\'s haul' });
    // The merge's read, which a page that lingers (in-app navigation) sees answered.
    ctl.hold.add('GET /api/data/fct_trucking_schedule');
    const n = ctl.log.length;
    await page.evaluate(v => {
      const st = schedS('trucking');
      Object.assign(st.assignments, v.assignments);
      schedMarkDirty('trucking');
      divEntries.find(e => e.id === 'e0011').haul_fee = '1111';
      schedSave();
      window.dispatchEvent(new Event('beforeunload'));
    }, schedBoardValue(190, 'c'));
    await sleep(800);
    ok('the division went', store.entries.find(e => e.id === 'e0011').haul_fee === '1111');
    ok('  the board, not fitting beside it, is not written as it is: it waits on the merge\'s read',
      writes(ctl, /fct_trucking_schedule/, n).length === 0, JSON.stringify(writes(ctl, TRUCK_BOOKS, n)));
    ctl.hold.clear();
    await letGo(ctl, 'GET /api/data/fct_trucking_schedule');
    await sleep(1000);
    const all = Object.values(store.blobs.fct_trucking_schedule.assignments).flat().map(a => a.id);
    ok('  answered, the board goes merged: this tab\'s hauls and the colleague\'s',
      all.includes('col-9') && all.includes('ac0') && all.includes('ac189'), String(all.length));
    ok('no page errors', !ctl.errors.length, ctl.errors.slice(0, 2).join(' | '));
    await ctx.close();
  }
  // ── A close's answer, while the board's merge read is out ────────────────
  {
    console.log('\n[Truck: a board edit, its merge read out, the tab closed — and the page lives on]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    await page.evaluate(() => schedEnsureLoaded('trucking'));
    await page.waitForFunction(() => schedS('trucking').loaded, null, { timeout: 10000 });
    ctl.hold.add('GET /api/data/fct_trucking_schedule');
    await page.evaluate(() => {
      schedS('trucking').assignments['2026-04-01'].push({ id: 'mine-2', driver: 'Pat Reilly', customer: 'Ox Hill',
        unit: '12', start: '07:00', notes: 'mine' });
      schedMarkDirty('trucking');
    });
    await sleep(900);   // the debounce fired: the merge's read is out
    ok('the merge\'s read is out', ctl.held.some(h => h.key === 'GET /api/data/fct_trucking_schedule'));
    const n = ctl.log.length;
    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));   // a navigation that lingers
    await sleep(500);
    ok('the close sends nothing beside the save that is out', writes(ctl, /fct_trucking_schedule/, n).length === 0,
      JSON.stringify(writes(ctl, TRUCK_BOOKS, n)));
    ctl.hold.clear();
    await letGo(ctl, 'GET /api/data/fct_trucking_schedule');
    await sleep(1200);
    ok('that save, answered, carries the haul: server', store.blobs.fct_trucking_schedule
      .assignments['2026-04-01'].some(a => a.id === 'mine-2'));
    ok('  page, saved', await page.evaluate(() => !schedS('trucking').dirty
      && schedS('trucking').assignments['2026-04-01'].some(a => a.id === 'mine-2')));
    await ctx.close();
  }

  // ── A hide while the board's merge read is out ───────────────────────────
  {
    console.log('\n[Truck: a board edit, its merge read out, then the tab hidden]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    await page.evaluate(() => schedEnsureLoaded('trucking'));
    await page.waitForFunction(() => schedS('trucking').loaded, null, { timeout: 10000 });
    // A colleague's haul, saved since this tab read the board: the merge's read takes it in.
    store.blobs.fct_trucking_schedule.assignments['2026-04-02'].push({ id: 'col-3', driver: 'Pat Reilly',
      customer: 'Ox Hill', unit: '12', start: '08:00', notes: 'a colleague\'s haul' });
    ctl.hold.add('GET /api/data/fct_trucking_schedule');
    await page.evaluate(() => {
      schedS('trucking').assignments['2026-04-01'].push({ id: 'mine-3', driver: 'Pat Reilly', customer: 'Ox Hill',
        unit: '12', start: '07:00', notes: 'mine' });
      schedMarkDirty('trucking');
    });
    await sleep(900);
    const n = ctl.log.length;
    await hide(page);
    await sleep(500);
    ok('the hide sends nothing beside the save that is out', writes(ctl, /fct_trucking_schedule/, n).length === 0,
      JSON.stringify(writes(ctl, TRUCK_BOOKS, n)));
    ctl.hold.clear();
    await letGo(ctl, 'GET /api/data/fct_trucking_schedule');
    await sleep(1200);
    ok('  that save, merged, carries the haul and keeps the colleague\'s', writes(ctl, /fct_trucking_schedule/, n).length === 1
      && store.blobs.fct_trucking_schedule.assignments['2026-04-01'].some(a => a.id === 'mine-3')
      && store.blobs.fct_trucking_schedule.assignments['2026-04-02'].some(a => a.id === 'col-3')
      && await page.evaluate(() => !schedS('trucking').dirty), JSON.stringify(writes(ctl, TRUCK_BOOKS, n)));
    await ctx.close();
  }

  // ── A merge made while a board is loading ────────────────────────────────
  {
    console.log('\n[Truck: a driver merged while the dispatch board is already loading]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    ctl.hold.add('GET /api/data/fct_trucking_schedule');
    await page.evaluate(() => { schedEnsureLoaded('trucking'); });   // the Scheduler opening
    await sleep(300);
    await page.evaluate(() => { mergeIntoName('drivers', 'Pat Reilly', 'Patrick Reilly'); });
    await sleep(300);
    ctl.hold.clear();
    while (await letGo(ctl, 'GET /api/data/fct_trucking_schedule'));
    await sleep(1500);
    ok('the board\'s hauls take the new name too', await page.evaluate(() =>
      Object.values(schedS('trucking').assignments).flat().every(a => a.driver === 'Patrick Reilly')),
      await page.evaluate(() => JSON.stringify([...new Set(Object.values(schedS('trucking').assignments).flat().map(a => a.driver))])));
    await ctx.close();
  }
  {
    console.log('\n[Truck: a driver merged while a dispatch board loads, and the tab closed in that wait]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    ctl.hold.add('GET /api/data/fct_trucking_schedule');
    await page.evaluate(() => { mergeIntoName('drivers', 'Pat Reilly', 'Patrick Reilly'); });
    await sleep(300);
    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await sleep(800);
    ok('the close sends no half of it: rows, list and boards all keep the old name, to redo',
      store.entries.every(e => e.driver === 'Pat Reilly'), JSON.stringify([...new Set(store.entries.map(e => e.driver))]));
    await ctx.close();
  }

  // ── Nothing saved before the division has been read ──────────────────────
  {
    console.log('\n[Truck: the division\'s first read fails, Intercompany answers, then the server comes back]');
    const ic = ['e0000', 'e0001', 'e0002'].map((id, i) => ({ id: 'ic-' + i, source: 'trucking', source_id: id,
      task_number: 'TR-100' + i, actual_date: '2026-01-0' + (i + 1), driver: 'Pat Reilly', unit: '12',
      customer: 'Ox Hill', haul_fee: '850', total_hours: '8.5', sent_at: '2026-01-05T00:00:00.000Z' }));
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50, waitLoaded: false,
      blobs: { fct_intercompany_billing_entries: ic },
      failGet: { 'GET /api/truck-division': { times: 1, status: 504 } } });
    await sleep(500);
    ok('the read failed: nothing loaded', await page.evaluate(() => !_divEntriesLoaded));
    ok('  and the page does not show Intercompany\'s rows as if they were the division',
      await page.evaluate(() => divEntries.length === 0), await page.evaluate(() => divEntries.length));
    ok('  and nothing was saved over the server', writes(ctl, /truck-division/).length === 0 && store.entries.length === 50,
      JSON.stringify(writes(ctl, /truck-division/)));
    await hide(page);
    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await sleep(600);
    ok('a hide and a close send nothing either', writes(ctl, /truck-division/).length === 0 && store.entries.length === 50);
    await page.evaluate(() => {
      divEntries.push({ id: 'early-1', task_number: 'TR-9100', actual_date: '2026-06-01', driver: 'Pat Reilly',
        unit: '12', actual_start: '', actual_end: '', total_hours: '', haul_fee: '500', customer: 'Ox Hill',
        description: '', division: '', notes: '' });
      schedSave();
    });
    await sleep(1000);
    ok('a row added before then is not sent as the whole division', writes(ctl, /truck-division/).length === 0
      && store.entries.length === 50, JSON.stringify(writes(ctl, /truck-division/)));
    ok('  and the page says why it is not saved — not that it is kept', await page.evaluate(() => {
      const t = (document.getElementById('save-error-msg') || {}).textContent || '';
      return /have not loaded/.test(t) && !/kept locally/.test(t); }));
    await show(page);   // the poll
    await sleep(1500);
    ok('the poll then loads the division, whole', await page.evaluate(() => _divEntriesLoaded && divEntries.length === 50));
    ok('  and takes down the banner saying it had not loaded', await page.evaluate(() => {
      const b = document.getElementById('save-error-banner'); return !!b && b.style.display === 'none'; }));
    await ctx.close();
  }

  // ── The lists the poll did not read ──────────────────────────────────────
  {
    console.log('\n[Truck: a colleague marks a sign-in "Not a driver", then this tab saves an edit]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    store.lists.notDrivers = ['office.front'];
    store.entries.find(e => e.id === 'e0020').notes = 'colleague';   // and a row of theirs, so the poll takes it all up
    await show(page);   // the poll
    await sleep(1200);
    ok('the poll takes it up', await page.evaluate(() => (divTruckLists.notDrivers || []).includes('office.front')));
    await page.evaluate(editEntry('e0013', 'notes', 'mine'));
    await sleep(1100);
    ok('  and this tab\'s next save keeps it', (store.lists.notDrivers || []).includes('office.front')
      && store.entries.find(e => e.id === 'e0013').notes === 'mine', JSON.stringify(store.lists.notDrivers));
    await ctx.close();
  }

  // ── A time typed with the keyboard ───────────────────────────────────────
  {
    console.log('\n[Truck: a start time typed with the keyboard, the tab closed with the cursor still in the box]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    await page.click('.tab-btn[data-tab="truck-tracking"]');
    await sleep(400);
    await page.click(`input[oninput="_liveHours('e0004','actual_start',this.value)"]`);
    await page.keyboard.type('05');
    await page.keyboard.type('15');
    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await sleep(800);
    ok('the close sends it', store.entries.find(e => e.id === 'e0004').actual_start === '05:15',
      store.entries.find(e => e.id === 'e0004').actual_start);
    await page.evaluate(() => { _liveHours('e0005', 'actual_start', '05:30'); _liveHours('e0005', 'actual_start', '06:00'); });
    const n = ctl.log.length;
    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await sleep(600);
    ok('a time typed back to what it was sends nothing', writes(ctl, /truck-division/, n).length === 0,
      JSON.stringify(writes(ctl, TRUCK_BOOKS, n)));
    await ctx.close();
  }
  // ── A unit renamed while the boards load ─────────────────────────────────
  {
    console.log('\n[Truck: a unit renamed while a dispatch board is still loading, and the poll runs]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    ctl.hold.add('GET /api/data/fct_trucking_schedule');
    await page.evaluate(() => { renameUnit('12', '12A'); });
    await sleep(300);
    await show(page);   // the poll
    await sleep(800);
    ok('the poll did not read over the renamed rows', await entryOf(page, 'e0001', 'unit') === '12A');
    ctl.hold.clear();
    while (await letGo(ctl, 'GET /api/data/fct_trucking_schedule'));
    await sleep(800);
    ok('  then the rename\'s save carries both to the server', store.entries.every(e => e.unit === '12A')
      && store.lists.units.some(u => u.name === '12A'));
    await ctx.close();
  }
  {
    console.log('\n[Truck: a unit a payroll row still names, renamed]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    await page.evaluate(() => { divEntries.push({ ...divEntries[0], id: 'tst-1', task_number: 'TR-9200' }); });
    await page.evaluate(() => renameUnit('12', '12A'));
    await sleep(600);
    ok('the old name\'s number and type are kept for Put back', await page.evaluate(() =>
      divTruckLists.removed.unitNumbers['12'] === '12' && divTruckLists.removed.unitTypes['12'] === 'triaxle'),
      await page.evaluate(() => JSON.stringify(divTruckLists.removed)));
    await ctx.close();
  }
  {
    console.log('\n[Truck: an empty division whose first read fails, then a poll reads it]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 0, waitLoaded: false,
      failGet: { 'GET /api/truck-division': { times: 1, status: 504 } } });
    await sleep(300);
    await show(page);   // the poll, answered: the same empty division
    await sleep(1200);
    ok('a read with nothing to take up still counts as loaded', await page.evaluate(() => _divEntriesLoaded));
    await page.evaluate(() => {
      divEntries.push({ ...{ id: 'first-1', task_number: 'TR-0001', actual_date: '2026-06-02', driver: 'Pat Reilly',
        unit: '12', actual_start: '', actual_end: '', total_hours: '', haul_fee: '300', customer: 'Ox Hill',
        description: '', division: '', notes: '' } });
      schedSave();
    });
    await sleep(1000);
    ok('  so the first row is saved', store.entries.some(e => e.id === 'first-1'), String(store.entries.length));
    await ctx.close();
  }
  {
    console.log('\n[Truck: rows added before a failed first read is retried]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 4, waitLoaded: false,
      failGet: { 'GET /api/truck-division': { times: 1, status: 504 } } });
    await sleep(300);
    await page.evaluate(() => {
      for (let i = 0; i < 10; i++) divEntries.push({ id: 'pre-' + i, task_number: 'TR-95' + i, actual_date: '2026-06-03',
        driver: 'Pat Reilly', unit: '12', actual_start: '', actual_end: '', total_hours: '', haul_fee: '100',
        customer: 'Ox Hill', description: '', division: '', notes: '' });
    });
    await show(page);   // the poll
    await sleep(1200);
    ok('the poll still loads the division: its "fewer rows" guard waits for a first read',
      await page.evaluate(() => _divEntriesLoaded && divEntries.length === 4) && store.entries.length === 4);
    await ctx.close();
  }
  {
    console.log('\n[Truck: the division read refused for an expired session]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50, waitLoaded: false,
      failGet: { 'GET /api/truck-division': { times: 99, status: 401 } } });
    await sleep(300);
    await page.evaluate(() => {
      divEntries.push({ id: 'late-1', task_number: 'TR-9300', actual_date: '2026-06-04', driver: 'Pat Reilly', unit: '12',
        actual_start: '', actual_end: '', total_hours: '', haul_fee: '200', customer: 'Ox Hill', description: '',
        division: '', notes: '' });
      schedSave();
    });
    await sleep(900);
    ok('an edit says the session has expired, with the sign-in link', await page.evaluate(() => {
      const t = (document.getElementById('save-error-msg') || {}).textContent || '';
      const l = document.getElementById('save-error-login-link');
      return /session has expired/.test(t) && !!l && !l.hidden; }));
    await ctx.close();
  }
  {
    console.log('\n[Truck: a board\'s merge read that fails]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    await page.evaluate(() => schedEnsureLoaded('trucking'));
    await page.waitForFunction(() => schedS('trucking').loaded, null, { timeout: 10000 });
    store.blobs.fct_trucking_schedule.assignments['2026-04-02'].push({ id: 'col-6', driver: 'Pat Reilly',
      customer: 'Ox Hill', unit: '12', start: '08:00', notes: 'a colleague\'s haul' });
    ctl.failGet = { 'GET /api/data/fct_trucking_schedule': { times: 1, status: 503 } };
    const n = ctl.log.length;
    await page.evaluate(() => {
      schedS('trucking').assignments['2026-04-01'].push({ id: 'mine-6', driver: 'Pat Reilly', customer: 'Ox Hill',
        unit: '12', start: '07:00', notes: 'mine' });
      schedMarkDirty('trucking');
    });
    await sleep(1000);
    ok('the board is not written unmerged over the colleague\'s haul', writes(ctl, /fct_trucking_schedule/, n).length === 0
      && await page.evaluate(() => schedS('trucking').status === 'error'), JSON.stringify(writes(ctl, TRUCK_BOOKS, n)));
    await sleep(6000);   // the retry, merged
    const ids = Object.values(store.blobs.fct_trucking_schedule.assignments).flat().map(a => a.id);
    ok('  the retry merges: both stand', ids.includes('mine-6') && ids.includes('col-6'), JSON.stringify(ids));
    await ctx.close();
  }
  {
    console.log('\n[Truck: a board save whose PUT fails, then a colleague removes a haul the merge took in]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    await page.evaluate(() => schedEnsureLoaded('trucking'));
    await page.waitForFunction(() => schedS('trucking').loaded, null, { timeout: 10000 });
    store.blobs.fct_trucking_schedule.assignments['2026-04-02'].push({ id: 'col-7', driver: 'Pat Reilly',
      customer: 'Ox Hill', unit: '12', start: '08:00', notes: 'a colleague\'s haul' });
    ctl.fail = { 'PUT /api/data/fct_trucking_schedule': 503 };
    await page.evaluate(() => {
      schedS('trucking').assignments['2026-04-01'].push({ id: 'mine-7', driver: 'Pat Reilly', customer: 'Ox Hill',
        unit: '12', start: '07:00', notes: 'mine' });
      schedMarkDirty('trucking');
    });
    await sleep(1200);   // merged (col-7 taken in), PUT failed
    ctl.fail = null;
    store.blobs.fct_trucking_schedule.assignments['2026-04-02'] =
      store.blobs.fct_trucking_schedule.assignments['2026-04-02'].filter(a => a.id !== 'col-7');   // the colleague removes it
    await sleep(6000);   // the retry
    const ids = Object.values(store.blobs.fct_trucking_schedule.assignments).flat().map(a => a.id);
    ok('the retry saves this tab\'s haul and does not put the colleague\'s removed one back',
      ids.includes('mine-7') && !ids.includes('col-7'), JSON.stringify(ids));
    await ctx.close();
  }

  // ── The boards: a hide with the save out, a hide's save that fails ───────
  {
    console.log('\n[Truck: a hide while the board\'s save, carrying every edit, is out]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    await page.evaluate(() => schedEnsureLoaded('trucking'));
    await page.waitForFunction(() => schedS('trucking').loaded, null, { timeout: 10000 });
    ctl.hold.add('PUT /api/data/fct_trucking_schedule');
    await page.evaluate(() => {
      schedS('trucking').assignments['2026-04-01'].push({ id: 'mine-4', driver: 'Pat Reilly', customer: 'Ox Hill',
        unit: '12', start: '07:00', notes: 'mine' });
      schedMarkDirty('trucking');
    });
    await sleep(1000);   // merged and sent; its answer held
    const n = ctl.log.length;
    await hide(page);
    await sleep(300);
    ok('the hide sends nothing more: the save out carries it', writes(ctl, /fct_trucking_schedule/, n).length === 0,
      JSON.stringify(writes(ctl, TRUCK_BOOKS, n)));
    ctl.hold.clear();
    await letGo(ctl, 'PUT /api/data/fct_trucking_schedule');
    ok('  answered, the board reads saved', await page.evaluate(() => !schedS('trucking').dirty)
      && store.blobs.fct_trucking_schedule.assignments['2026-04-01'].some(a => a.id === 'mine-4'));
    await ctx.close();
  }
  {
    console.log('\n[Truck: a board flushed on a hide whose save fails, then a colleague adds a haul]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    await page.evaluate(() => schedEnsureLoaded('trucking'));
    await page.waitForFunction(() => schedS('trucking').loaded, null, { timeout: 10000 });
    ctl.fail = { 'PUT /api/data/fct_trucking_schedule': 503 };
    await page.evaluate(() => {
      schedS('trucking').assignments['2026-04-01'].push({ id: 'mine-5', driver: 'Pat Reilly', customer: 'Ox Hill',
        unit: '12', start: '07:00', notes: 'mine' });
      schedMarkDirty('trucking');
      window.__vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(500);
    ok('the hide\'s save failed: still to save, and it says so', await page.evaluate(() =>
      schedS('trucking').dirty && schedS('trucking').status === 'error'));
    ctl.fail = null;
    store.blobs.fct_trucking_schedule.assignments['2026-04-02'].push({ id: 'col-5', driver: 'Pat Reilly',
      customer: 'Ox Hill', unit: '12', start: '08:00', notes: 'a colleague\'s haul' });
    await sleep(6000);   // the retry, merged
    const ids = Object.values(store.blobs.fct_trucking_schedule.assignments).flat().map(a => a.id);
    ok('the retry saves it, merged: the colleague\'s haul stands beside it', ids.includes('mine-5') && ids.includes('col-5'),
      JSON.stringify(ids));
    ok('  and the board reads saved', await page.evaluate(() => !schedS('trucking').dirty && schedS('trucking').status === 'saved'));
    await ctx.close();
  }

  // ── A CSV import that saves ──────────────────────────────────────────────
  {
    console.log('\n[Truck: a CSV import whose save goes through]');
    const { ctx, page, ctl, store } = await openTruck(browser, { entries: 50 });
    await page.click('.tab-btn[data-tab="truck-tracking"]');
    await sleep(400);
    ctl.hold.add('PUT /api/truck-division');
    await page.evaluate(() => importCSV('Task Number,Actual Date,Driver,Haul Fee\nTR-7778,2026-05-02,Pat Reilly,410\n'));
    await sleep(900);
    const first = await page.evaluate(() => {
      const el = document.getElementById('save-status');
      return el ? { text: el.textContent, shown: el.style.display !== 'none' } : null;
    });
    ok('it says the rows are imported', !!first && first.shown && /1 row imported/.test(first.text), JSON.stringify(first));
    await sleep(2600);
    const held = await page.evaluate(() => {
      const el = document.getElementById('save-status');
      return el ? { text: el.textContent, shown: el.style.display !== 'none' } : null;
    });
    ok('  not "SAVED" while its save is still out', !!held && !(held.shown && /SAVED/.test(held.text)), JSON.stringify(held));
    ctl.hold.clear();
    while (await letGo(ctl, 'PUT /api/truck-division'));
    await sleep(300);
    const done = await page.evaluate(() => {
      const el = document.getElementById('save-status');
      return el ? { text: el.textContent, shown: el.style.display !== 'none' } : null;
    });
    ok('  and "SAVED" once it is answered', !!done && done.shown && /SAVED/.test(done.text)
      && store.entries.some(e => e.task_number === 'TR-7778'), JSON.stringify(done));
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
