#!/usr/bin/env node
'use strict';
/**
 * The floating Mathis panel on every page that lists the records it reads
 * again (G7), in a real browser. No database and no model: every /api/ call
 * is answered here, and the chat answers with a fixed red delete card.
 *
 *   1. The card looks the same on every such page as in the console. The
 *      panel shares its page's style sheet, and a page's own rules for every
 *      box and label ("input, select {...}", 'input[type="text"]', "label"
 *      in capitals) must never reach the card's typed name or its label:
 *      white box, dark text, 14 px, 36 px tall, the label as written. At
 *      phone width the typed box is still the card's full width, 40 px tall.
 *   2. A change that lands while the user types on in the panel's question
 *      box is read again at once (within a second): a box of the panel is
 *      not the page's. A box of the page still holds the read back until the
 *      focus leaves it, and it goes the moment the focus moves to the panel.
 *      Not on executive.html and quarry.html, whose listener reads nothing
 *      under the cursor and holds nothing back for the focus.
 *
 * On the code before this was fixed, 1 fails on fuel, timesheet, safety,
 * scheduler, driver and quarry-sales (and at phone width on safety), and 2
 * on every page that holds a read back for the focus.
 *
 * Run: node scripts/test-mathis-panel-pages-browser.js [page.html ...]
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright or Chromium is missing).
 *
 * An invented company, login and record; nothing is stored anywhere.
 */

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs   = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Each page: the division it opens on, and the 'fct-records' message for a
// kind it lists, with the read that message must start.
const PAGES = {
  'tracker.html':         { division: 'turf', msg: { kind: 'po', division: 'turf' }, read: /^\/api\/purchase-orders\?division=turf$/ },
  'paving.html':          { division: 'paving', msg: { kind: 'po', division: 'paving' }, read: /^\/api\/purchase-orders\?division=paving$/ },
  'kiewit-pinetree.html': { division: 'kiewit', msg: { kind: 'po', division: 'kiewit' }, read: /^\/api\/purchase-orders\?division=kiewit$/ },
  'kiewit-mansio.html':   { division: 'mansio', msg: { kind: 'po', division: 'mansio' }, read: /^\/api\/purchase-orders\?division=mansio$/ },
  'fuel.html':            { division: 'fuel', msg: { kind: 'fuel', division: 'fuel' }, read: /^\/api\/fuel-submissions\?/ },
  'fuel-admin.html':      { division: 'fuel_admin', msg: { kind: 'fuel-vehicle', division: 'fuel_admin' }, read: /^\/api\/fuel-vehicles\b/ },
  'payroll.html':         { division: 'payroll', msg: { kind: 'timesheet', division: 'payroll' }, read: /^\/api\/timesheet-entries\?/ },
  'timesheet.html':       { division: 'timesheet', msg: { kind: 'timesheet', division: 'timesheet' }, read: /^\/api\/timesheet-entries\?/ },
  'safety.html':          { division: 'safety', msg: { kind: 'safety-doc', division: 'safety' }, read: /^\/api\/safety-documents\b/ },
  'scheduler.html':       { division: 'scheduler', msg: { kind: 'sched-rows', division: 'scheduler' }, read: /^\/api\/scheduler\/board\b/ },
  'driver.html':          { division: 'driver', msg: { kind: 'driver', division: 'driver' }, read: /^\/api\/driver\/schedule\b/ },
  'quarry-sales.html':    { division: 'quarry_sales', msg: { kind: 'qsales', division: 'quarry_sales' }, read: /^\/api\/quarry-sales-submissions\?/ },
  'executive.html':       { division: 'executive', msg: null },
  'quarry.html':          { division: 'quarry', msg: null },
};
const only = process.argv.slice(2);
const DIVS = ['turf', 'paving', 'kiewit', 'mansio', 'quarry', 'payroll', 'scheduler', 'executive', 'fuel_admin', 'timesheet', 'fuel', 'driver',
  'quarry_sales', 'purchase_orders', 'safety'];
const ROLES = Object.fromEntries(DIVS.map(d => [d, 'admin']));
const TOKEN = 'x.' + Buffer.from(JSON.stringify({ userId: 7, username: 'rae.o', companyCode: 'PANELPGCO', role: 'admin', exp: 4102444800 })).toString('base64url') + '.y';
const USER = { id: 7, username: 'rae.o', name: 'Rae O.', role: 'admin', companyCode: 'PANELPGCO', divisionRoles: ROLES, allowedDivisions: DIVS, isPlatformAdmin: false };

// The one card every question is answered with: a red delete, its record's
// name to be typed.
let seq = 0;
function deleteCard() {
  seq++;
  return { id: ('d7c0ffee' + String(seq).padStart(4, '0')).padEnd(32, 'a'), thread: 11, kind: 'procurement.delete', status: 'proposed',
    expiresAt: new Date(Date.now() + 25 * 60000).toISOString(), danger: true,
    title: 'Delete a Procurement row · Turf', divisionLabel: 'Turf', request: 'delete the Wire Mesh procurement row',
    confirm: { typed: 'Wire Mesh', label: 'Delete' },
    blocks: [{ heading: 'Wire Mesh', summary: 'Larkspur Field 2', rows: [{ label: 'Vendor', after: 'Copperline Supply' }, { label: 'Quantity', after: '40 SHT' }] }],
    sections: [{ key: 'deleted', heading: 'Deleted with it', items: ['The row\'s link to PO-0042'] }] };
}

const st = { calls: [] };
function stubValue(p, m) {
  if (p === '/api/purchase-orders') return m === 'GET' ? { purchaseOrders: [], updatedAt: '2026-12-01T00:00:00.000Z', retiredNumbers: [] } : { ok: true };
  if (p === '/api/daily-rows') return m === 'GET' ? { rows: [], hasMore: false } : { ok: true };
  if (p === '/api/deadlines') return { deadlines: [] };
  if (p === '/api/data/_batch') return { values: {} };
  if (p.startsWith('/api/data/')) return m === 'GET' ? { value: null, updated_at: '2026-12-01T00:00:00.000Z' } : { ok: true };
  if (p === '/api/documents') return { documents: [], folders: [], counts: {} };
  if (p === '/api/fuel-submissions') return { ok: true, entries: [] };
  if (p === '/api/fuel-employees') return { employees: [] };
  if (p === '/api/supplier-contacts') return { contacts: [] };
  if (p === '/api/procurement') return { items: [] };
  return {};
}
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
function readBody(req) { return new Promise(r => { let s = ''; req.on('data', d => { s += d; }); req.on('end', () => r(s)); req.on('error', () => r(s)); }); }
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (p.startsWith('/_vercel/')) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(''); }
  if (p.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') await readBody(req);
    st.calls.push({ method: req.method, path: p, url: p + u.search, at: Date.now() });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (p === '/api/ai/mathis' && req.method === 'POST') return res.end(JSON.stringify({ answer: 'The card is ready to confirm.', threadId: 11, proposals: [deleteCard()] }));
    if (p === '/api/ai/mathis-actions') return res.end(JSON.stringify(req.method === 'GET' ? { cards: [] } : { error: 'Not here.' }));
    if (p === '/api/ai/mathis-library') return res.end('{"error":"No library for this login."}');
    return res.end(JSON.stringify(stubValue(p, req.method)));
  }
  const f = path.join(ROOT, decodeURIComponent(p === '/' ? '/index.html' : p));
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
  res.end(fs.readFileSync(f));
});

let browser, BASE;
async function openPage(file, division, width) {
  const ctx = await browser.newContext({ viewport: { width: width || 1280, height: 860 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.errors = [];
  page.on('pageerror', e => page.errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ token, u, division }) => {
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    if (division) localStorage.setItem('fct_division', division);
    // The job pages' own minute polls are switched off, so a read seen here
    // is the one the 'fct-records' message asked for.
    const was = window.setInterval;
    window.setInterval = function (fn, ms) {
      if (typeof fn === 'function' && /^(?:_poll\w*|_poRefreshRetired)$/.test(fn.name)) return 0;
      return was.apply(this, arguments);
    };
  }, { token: TOKEN, u: USER, division });
  await page.goto(BASE + '/' + file);
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 25000 });
  await sleep(800);
  return { ctx, page };
}
async function drawCard(page) {
  await page.evaluate(() => window.Mathis.ask('delete the Wire Mesh procurement row'));
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('#mathis-log .mathis-card .mathis-card-ti'), null, { timeout: 8000 }).catch(() => {});
}
// What the card's typed name and its label look like.
const LOOK = ['backgroundColor', 'color', 'fontSize', 'fontFamily', 'fontWeight', 'height', 'minHeight', 'paddingLeft', 'paddingTop', 'borderTopColor',
  'borderTopWidth', 'borderTopLeftRadius', 'textTransform', 'letterSpacing', 'boxSizing'];
const LABEL = ['color', 'fontSize', 'fontWeight', 'fontFamily', 'textTransform', 'letterSpacing', 'display'];
async function looks(page) {
  return page.evaluate(([look, label]) => {
    const card = [...document.querySelectorAll('#mathis-log .mathis-card')].pop();
    const ti = card && card.querySelector('.mathis-card-ti'), tl = card && card.querySelector('.mathis-card-tl');
    const go = card && card.querySelector('.mathis-card-go');
    if (!ti || !tl) return null;
    const pick = (el, ks) => { const s = getComputedStyle(el); return Object.fromEntries(ks.map(k => [k, s[k]])); };
    return { ti: pick(ti, look), tl: pick(tl, label), tiWidth: ti.getBoundingClientRect().width, goWidth: go.getBoundingClientRect().width,
      inPanel: Boolean(ti.closest('#mathis-panel')) };
  }, [LOOK, LABEL]);
}
const diff = (a, b) => Object.keys(b).filter(k => a[k] !== b[k]).map(k => `${k}: ${a[k]} (console ${b[k]})`);
const readsSince = (n, re) => st.calls.slice(n).filter(c => c.method === 'GET' && re.test(c.url));

(async () => {
  try {
    BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
    browser = await chromium.launch({ executablePath: CHROME });

    console.log('\n[the console: the card as it is meant to look]');
    let ref = null;
    {
      const { ctx, page } = await openPage('mathis.html', null);
      await drawCard(page);
      ref = await looks(page);
      ok('(setup) the console draws the delete card with its typed name', Boolean(ref), ref);
      ok('  a white box, dark text, 14 px, 36 px tall; the label as written', ref && ref.ti.backgroundColor === 'rgb(255, 255, 255)'
        && ref.ti.color === 'rgb(20, 23, 28)' && ref.ti.fontSize === '14px' && ref.ti.height === '36px' && ref.ti.paddingLeft === '10px'
        && ref.ti.borderTopColor === 'rgb(227, 180, 180)' && ref.ti.textTransform === 'none' && ref.tl.textTransform === 'none'
        && ref.tl.letterSpacing === 'normal' && ref.tl.fontSize === '13.5px' && ref.tl.color === 'rgb(127, 29, 29)', ref);
      await ctx.close();
    }
    if (!ref) throw new Error('no console card to compare with');

    for (const [file, cfg] of Object.entries(PAGES)) {
      if (only.length && !only.includes(file)) continue;
      console.log(`\n[${file}]`);
      const { ctx, page } = await openPage(file, cfg.division);
      ok('(setup) the page lists what it reads again', Array.isArray(await page.evaluate(() => window.FCT_RECORDS_LISTENS)));
      await drawCard(page);
      const l = await looks(page);
      ok('(setup) the panel draws the delete card with its typed name', Boolean(l && l.inPanel), l);
      if (l) {
        ok('the typed name looks as in the console (the page\'s own box rules do not reach it)', diff(l.ti, ref.ti).length === 0, diff(l.ti, ref.ti));
        ok('  and so does its label (no capitals, no spacing from the page\'s label rule)', diff(l.tl, ref.tl).length === 0, diff(l.tl, ref.tl));
      }
      if (cfg.msg) {
        // The user types on in the panel's question box when the change lands.
        await page.focus('#mathis-input');
        await page.keyboard.type('and the Rebar #4 procurement row');
        const n0 = st.calls.length;
        await page.evaluate(m => new BroadcastChannel('fct-records').postMessage(Object.assign({ ids: ['1'] }, m)), cfg.msg);
        await sleep(1000);
        const r1 = readsSince(n0, cfg.read);
        ok('a change landing while the user types in the panel\'s question box: read again within a second', r1.length > 0,
          st.calls.slice(n0).map(c => c.url));
        ok('  the question box keeps the focus and what was typed', await page.evaluate(() => document.activeElement
          && document.activeElement.id === 'mathis-input' && document.activeElement.value === 'and the Rebar #4 procurement row'));
        // A box of the page itself still holds the read back.
        await page.evaluate(() => {
          const b = document.createElement('input');
          b.id = 'panel-test-page-box';
          b.type = 'text';
          b.style.cssText = 'position:fixed;left:4px;top:4px;z-index:5;width:120px';
          document.body.appendChild(b);
          b.focus();
        });
        await sleep(200);
        const n1 = st.calls.length;
        await page.evaluate(m => new BroadcastChannel('fct-records').postMessage(Object.assign({ ids: ['2'] }, m)), cfg.msg);
        await sleep(800);
        ok('a change landing while a box of the page has the focus: held back', readsSince(n1, cfg.read).length === 0, st.calls.slice(n1).map(c => c.url));
        await page.focus('#mathis-input');
        await sleep(1000);
        ok('  and read the moment the focus moves to the panel', readsSince(n1, cfg.read).length > 0, st.calls.slice(n1).map(c => c.url));
      }
      ok('no page errors', !page.errors.length, page.errors.slice(0, 3));
      await ctx.close();
    }

    if (!only.length || only.includes('safety.html')) {
      console.log('\n[safety.html on a 390 px phone]');
      const { ctx, page } = await openPage('safety.html', 'safety', 390);
      await drawCard(page);
      const l = await looks(page);
      ok('the typed name is the card\'s full width and 40 px tall, white, 14 px', l && l.tiWidth >= l.goWidth - 2 && l.ti.height === '40px'
        && l.ti.backgroundColor === 'rgb(255, 255, 255)' && l.ti.fontSize === '14px' && l.tl.textTransform === 'none', l);
      ok('no page errors', !page.errors.length, page.errors.slice(0, 3));
      await ctx.close();
    }
  } catch (err) {
    failed++;
    console.log('  ✗ threw: ' + (err && err.stack || err));
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
