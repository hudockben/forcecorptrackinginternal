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
 *   3. (step 6, PR 6.1) On each of the four job pages, a job picked on the
 *      Documents tab is sent with a question asked there, not with one
 *      asked after switching to Purchase Orders (docsProjectId stays set;
 *      the widget sent it from every tab), and again back on Documents. On
 *      a phone (390 x 844, touch, mobile layout), on Daily Entry, the
 *      Mathis button sits clear of the Submit Daily Entry button: lifted
 *      while Submit is held at the foot of the screen or crosses the
 *      button's place, and NOT lifted when Submit sits above it (in the
 *      middle of the screen with a tall list under it, or just above it).
 *      With a 34 px home bar (an emulated safe area) the button and its
 *      greeting sit above it.
 *
 *   4. (step 6, PR 6.3) On the pages with no .tab-panel, the tab the user
 *      is on is sent with a question: Payroll and Fuel Admin (their
 *      .tab.active), the Scheduler (its header tab), Executive (its exec
 *      tab) and the Safety Center (its tab), first the one the page opens on
 *      and then the one clicked. A Safety supervisor's panel is a division
 *      panel (its name, the full page link); a crew member's is "your
 *      entries", with no full page link, and sends the Documents tab.
 *   5. (6.3 review) The Safety panel follows the page's own answer, not the
 *      level the browser kept at sign-in: a platform admin with no Safety
 *      grant gets the division panel; a stored level 3 the server now calls
 *      crew gets "your entries" with no full page link and no paperclip; a
 *      stored level 1 the server now calls a supervisor gets both; and an
 *      answer that lands while the panel is open is followed at once.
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
const JOB_FILES = ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'];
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

// safetyPerms: the Safety Center's permissions in its documents answer (null:
// none, so the page keeps the level it stored); safetyHoldMs: that answer held
// back so long; library: the Mathis library says this login has one.
const st = { calls: [], safetyPerms: null, safetyHoldMs: 0, library: false };
function stubValue(p, m) {
  if (p === '/api/safety-documents' && st.safetyPerms) return { documents: [], storageConfigured: true, permissions: st.safetyPerms };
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
    const sent = req.method !== 'GET' && req.method !== 'HEAD' ? await readBody(req) : '';
    st.calls.push({ method: req.method, path: p, url: p + u.search, at: Date.now(), body: sent });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (p === '/api/ai/mathis' && req.method === 'POST') return res.end(JSON.stringify({ answer: 'The card is ready to confirm.', threadId: 11, proposals: [deleteCard()] }));
    if (p === '/api/ai/mathis-actions') return res.end(JSON.stringify(req.method === 'GET' ? { cards: [] } : { error: 'Not here.' }));
    if (p === '/api/ai/mathis-library') return res.end(st.library ? '{"library":true,"limits":{}}' : '{"error":"No library for this login."}');
    if (p === '/api/safety-documents' && st.safetyHoldMs) await sleep(st.safetyHoldMs);
    return res.end(JSON.stringify(stubValue(p, req.method)));
  }
  const f = path.join(ROOT, decodeURIComponent(p === '/' ? '/index.html' : p));
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
  res.end(fs.readFileSync(f));
});

let browser, BASE;
async function openPage(file, division, width, height, opts = {}) {
  const user = opts.user || USER;
  // A phone is a phone: a touch screen and a mobile layout (the page lays
  // out wider than the screen there), not just a narrow window.
  const ctx = await browser.newContext(Object.assign({ viewport: { width: width || 1280, height: height || 860 } },
    opts.mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 3 } : {}));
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
  }, { token: TOKEN, u: user, division });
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
// The open panel's head, as drawn: its name, and whether the full page link
// and the paperclip are on screen (not just in the page); and the page's own
// Sign-Off Report tab and level badge on the Safety Center.
const headOf = page => page.evaluate(() => {
  const vis = el => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const rep = document.getElementById('tabReport');
  return { where: (document.getElementById('mathis-where') || {}).textContent, full: vis(document.querySelector('#mathis-panel .mathis-full')),
    clip: vis(document.getElementById('mathis-clip')), report: rep ? rep.style.display !== 'none' : null,
    badge: (document.getElementById('levelBadge') || {}).textContent, open: vis(document.getElementById('mathis-panel')) };
});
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

    // ── 3. (step 6, PR 6.1) the four job pages ─────────────────────────────
    for (const file of JOB_FILES) {
      if (only.length && !only.includes(file)) continue;
      const division = PAGES[file].division;
      const addJob = pg => pg.evaluate(() => { projectsList.push({ id: 'p-sample-a', 'project-name': 'Sample Field Job A', status: 'active' }); });

      console.log(`\n[${file}: a job picked on Documents, then Purchase Orders, then Documents again]`);
      {
        const { ctx, page } = await openPage(file, division);
        await addJob(page);
        await page.click('.tab-btn[data-tab="docs"]');
        await page.waitForSelector('#docs-proj', { timeout: 10000 });
        await page.evaluate(() => {
          const input = document.getElementById('docs-proj');
          input.value = 'Sample Field Job A';
          delete input.dataset.cbValue;
          input.dispatchEvent(new Event('change', { bubbles: true }));
        });
        ok('(setup) the job is picked on Documents', await page.evaluate(() => docsProjectId === 'p-sample-a'));
        const sentWith = async () => {
          const n0 = st.calls.length;
          await page.evaluate(() => window.Mathis.ask('how is this job doing'));
          await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
          const call = st.calls.slice(n0).find(c => c.method === 'POST' && c.path === '/api/ai/mathis');
          await page.evaluate(() => { const c = document.querySelector('#mathis-panel .mathis-x'); if (c) c.click(); });
          try { return call ? JSON.parse(call.body) : null; } catch { return null; }
        };
        const onDocs = await sentWith();
        ok('asked on Documents: the job is sent, with the tab', onDocs && onDocs.pageContext && onDocs.pageContext.tab === 'docs'
          && onDocs.pageContext.job === 'Sample Field Job A', onDocs && onDocs.pageContext);
        await page.click('.tab-btn[data-tab="po"]');
        await page.waitForFunction(() => activeTab === 'po', null, { timeout: 5000 }).catch(() => {});
        await sleep(300);
        ok('(setup) Purchase Orders is open and the Documents job is still set', await page.evaluate(() => activeTab === 'po' && docsProjectId === 'p-sample-a'));
        const onPo = await sentWith();
        ok('asked on Purchase Orders after it: no job is sent', onPo && onPo.pageContext && onPo.pageContext.tab === 'po' && !('job' in onPo.pageContext),
          onPo && onPo.pageContext);
        await page.click('.tab-btn[data-tab="docs"]');
        await page.waitForSelector('#docs-proj', { timeout: 10000 });
        await sleep(300);
        const again = await sentWith();
        ok('  back on Documents: the job is sent again', again && again.pageContext && again.pageContext.tab === 'docs'
          && again.pageContext.job === 'Sample Field Job A', again && again.pageContext);
        ok('no page errors', !page.errors.length, page.errors.slice(0, 3));
        await ctx.close();
      }

      console.log(`\n[${file} on a phone (390 x 844, touch): Daily Entry]`);
      {
        const ph = await openPage(file, division, 390, 844, { mobile: true });
        const pg = ph.page;
        await addJob(pg);
        ok('(setup) a phone: a coarse pointer and touch', await pg.evaluate(() => matchMedia('(pointer: coarse)').matches && navigator.maxTouchPoints > 0));
        // (A notice of the stub's empty lists can sit over the phone's tab bar.)
        await pg.evaluate(() => document.querySelector('.tab-btn[data-tab="mob-entry"]').click());
        await pg.waitForSelector('.mob-submit-btn', { timeout: 10000 });
        // Where the Mathis button and Submit are, in the page's own frame
        // (the widget's): and where the button sits dropped back.
        const where = async () => {
          await sleep(750);
          return pg.evaluate(() => {
            const l = document.getElementById('mathis-launch'), b = document.querySelector('.mob-submit-btn');
            if (!l || !b) return null;
            const a = l.getBoundingClientRect(), r = b.getBoundingClientRect();
            const vh = window.innerHeight, lift = parseFloat(l.style.marginBottom) || 0;
            const overlap = a.left < r.right && a.right > r.left && a.top < r.bottom && a.bottom > r.top;
            return { overlap, lift, home: Math.round(a.top + lift), launch: [a.top, a.bottom, a.left, a.right].map(Math.round),
              submit: [r.top, r.bottom, r.left, r.right].map(Math.round), vh,
              submitOnScreen: r.bottom > 0 && r.top < vh, launchOnScreen: a.top >= 0 && a.bottom <= vh };
          });
        };
        const scrollBy = dy => pg.evaluate(y => { window.scrollBy(0, y); window.dispatchEvent(new Event('scroll')); }, dy);
        const first = await where();
        ok('(setup) the Submit button and the Mathis button are both on screen', first && first.submitOnScreen && first.launchOnScreen, first);
        ok('the Mathis button does not cover Submit Daily Entry (held at the foot of the screen, it is lifted over it)', first && !first.overlap, first);
        // A tall list of today's entries under Submit (a stand-in), so
        // Submit can scroll up the screen in the page's flow.
        await pg.evaluate(() => {
          const t = document.getElementById('mob-today-entries');
          const s = document.createElement('div');
          s.id = 'panel-test-tall-list';
          s.style.cssText = 'height:1400px;background:transparent';
          t.appendChild(s);
        });
        // Submit's own place in the flow is just above the next button's.
        const submitBottomInFlow = () => pg.evaluate(() => {
          const b = document.querySelector('.mob-submit-btn'), n = b.nextElementSibling;
          return n.getBoundingClientRect().top - parseFloat(getComputedStyle(n).marginTop || '0');
        });
        // Submit mid-screen, the list under it: the button stays at the foot.
        const mid = first.vh * 0.4;
        await scrollBy(Math.round(await submitBottomInFlow() - mid));
        const m = await where();
        ok('(setup) Submit is in the middle of the screen, a tall list under it', m && m.submit[1] < m.vh * 0.6 && m.submit[1] > 0, m);
        ok('  the Mathis button stays at the foot of the screen (not lifted over the form)', m && m.lift === 0 && m.launch[1] >= m.vh - 30 && !m.overlap, m);
        // Submit just above the dropped-back button, not touching it.
        const home = m.home;
        await scrollBy(Math.round(await submitBottomInFlow() - (home - 4)));
        const n = await where();
        ok('(setup) Submit ends just above where the Mathis button sits', n && n.submit[1] <= n.home && n.submit[1] >= n.home - 12, n);
        ok('  the Mathis button stays where it is: they do not meet', n && n.lift === 0 && !n.overlap, n);
        // Submit across the button's place: lifted clear of it.
        await scrollBy(Math.round(await submitBottomInFlow() - (home + 30)));
        const o = await where();
        ok('(setup) Submit crosses where the Mathis button sits', o && o.submit[0] < o.home + 52 && o.submit[1] > o.home, o);
        ok('  the Mathis button is lifted clear of it', o && o.lift > 0 && !o.overlap && o.launch[1] <= o.submit[0], o);
        await pg.evaluate(() => { const s = document.getElementById('panel-test-tall-list'); if (s) s.remove(); });
        await pg.evaluate(() => { const sc = document.scrollingElement || document.documentElement; sc.scrollTop = sc.scrollHeight; window.dispatchEvent(new Event('scroll')); });
        const end = await where();
        ok('at the end of the form: no overlap, the Mathis button on screen', end && !end.overlap && end.launchOnScreen, end);
        ok('  and lifted only if Submit is where it sits', end && (end.lift === 0) === !(end.submit[0] < end.home + 52 && end.submit[1] > end.home), end);
        await pg.evaluate(() => { const sc = document.scrollingElement || document.documentElement; sc.scrollTop = 0; window.dispatchEvent(new Event('scroll')); });
        await pg.evaluate(() => document.querySelector('.tab-btn[data-tab="docs"]').click());
        await sleep(750);
        const back = await pg.evaluate(() => (document.getElementById('mathis-launch') || {}).style.marginBottom || '');
        ok('with no Submit on screen (another tab), the Mathis button drops back to its place', back === '' || back === '0px', back);
        // The phone's home bar: a bottom safe area of 34 px.
        let insets = null;
        try {
          const cdp = await ph.ctx.newCDPSession(pg);
          await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 0, right: 0, bottom: 34 } });
          await sleep(300);
          insets = await pg.evaluate(() => {
            const l = document.getElementById('mathis-launch');
            const probe = document.createElement('div');
            probe.style.cssText = 'position:fixed;bottom:env(safe-area-inset-bottom, 0px)';
            document.body.appendChild(probe);
            const env = getComputedStyle(probe).bottom;
            probe.remove();
            let nudge = document.getElementById('mathis-nudge');
            const made = !nudge;
            if (made) { nudge = document.createElement('div'); nudge.id = 'mathis-nudge'; document.body.appendChild(nudge); }
            const nb = getComputedStyle(nudge).bottom;
            if (made) nudge.remove();
            return { env, launch: getComputedStyle(l).bottom, nudge: nb };
          });
          await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 0, right: 0, bottom: 0 } }).catch(() => {});
        } catch (e) { insets = { error: String(e && e.message || e) }; }
        if (insets && insets.env === '34px') {
          ok('with a 34 px home bar, the Mathis button and its greeting sit above it (52 px and 116 px from the foot)',
            insets.launch === '52px' && insets.nudge === '116px', insets);
        } else {
          console.log('  (note) this Chromium cannot emulate a safe area: ' + JSON.stringify(insets));
          ok('on a touch screen the Mathis button and its greeting sit above the phone\'s home bar (the rule, as written)', await pg.evaluate(() =>
            [...document.querySelectorAll('style')].some(el => el.textContent.includes('@media (pointer:coarse){#mathis-launch{bottom:calc(18px + env(safe-area-inset-bottom, 0px))}'
              + '#mathis-nudge{bottom:calc(82px + env(safe-area-inset-bottom, 0px))}}'))));
        }
        ok('no page errors', !pg.errors.length, pg.errors.slice(0, 3));
        await ph.ctx.close();
      }
    }

    // ── 4. (step 6, PR 6.3) the tab on a page with no .tab-panel ─────────
    const sentFrom = async page => {
      const n0 = st.calls.length;
      await page.evaluate(() => window.Mathis.ask('what is on this tab'));
      await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
      const call = st.calls.slice(n0).find(c => c.method === 'POST' && c.path === '/api/ai/mathis');
      try { return call ? JSON.parse(call.body) : null; } catch { return null; }
    };
    const TAB_CASES = [
      { file: 'payroll.html', first: 'pending', go: page => page.click('.tab[data-tab="approved"]'), then: 'approved' },
      { file: 'fuel-admin.html', first: 'pending', go: page => page.click('.tab[data-tab="balancing"]'), then: 'balancing' },
      { file: 'scheduler.html', first: 'job', go: page => page.click('#tab-crew'), then: 'crew' },
      { file: 'executive.html', first: 'report', go: page => page.click('#execTabs .exec-tab[data-view="labor"]'), then: 'labor' },
      { file: 'safety.html', first: 'docs', go: page => page.click('#tabReport'), then: 'report' },
    ];
    for (const c of TAB_CASES) {
      if (only.length && !only.includes(c.file)) continue;
      console.log(`\n[${c.file}: the tab is sent]`);
      const { ctx, page } = await openPage(c.file, PAGES[c.file].division);
      const a = await sentFrom(page);
      ok(`asked on the tab it opens on: tab "${c.first}" is sent`, a && a.pageContext && a.pageContext.tab === c.first, a && a.pageContext);
      await c.go(page);
      await sleep(400);
      const b = await sentFrom(page);
      ok(`asked after clicking another: tab "${c.then}" is sent`, b && b.pageContext && b.pageContext.tab === c.then, b && b.pageContext);
      if (c.file === 'safety.html') {
        const head = await headOf(page);
        ok('  a supervisor\'s Safety Center panel is a division panel: its name and the full page link', head.where === 'safety' && head.full, head);
      }
      ok('no page errors', !page.errors.length, page.errors.slice(0, 3));
      await ctx.close();
    }
    if (!only.length || only.includes('safety.html')) {
      console.log('\n[safety.html for the crew]');
      const crew = Object.assign({}, USER, { role: 'level1', divisionRoles: { safety: 'level1' }, allowedDivisions: ['safety'] });
      const { ctx, page } = await openPage('safety.html', 'safety', null, null, { user: crew });
      ok('(setup) the page draws no Sign-Off Report tab for the crew', await page.evaluate(() => document.getElementById('tabReport').style.display === 'none'));
      const a = await sentFrom(page);
      const head = await headOf(page);
      ok('a crew member\'s panel is about their own entries, with no full page link', head.where === 'your entries' && !head.full, head);
      ok('  and the Documents tab is sent', a && a.pageContext && a.pageContext.tab === 'docs', a && a.pageContext);
      ok('no page errors', !page.errors.length, page.errors.slice(0, 3));
      await ctx.close();
    }

    // ── 5. (6.3 review) the Safety panel follows the page's own answer ─────
    // The page draws its tabs first from the level the browser kept at
    // sign-in and then from the server's answer (safetyCapabilities). The
    // panel reads the tab the page drew, so it follows the server: a
    // platform admin with no Safety grant is a supervisor; a stored level
    // that is out of date is put right at once, the full page link and the
    // paperclip with it, with no reload and no new sign-in.
    if (!only.length || only.includes('safety.html')) {
      const safetyLib = require(path.join(ROOT, 'api/lib/safety.js'));
      const CASES = [
        { name: 'a platform admin with no Safety Center grant', sup: true,
          user: Object.assign({}, USER, { role: 'admin', isPlatformAdmin: true, divisionRoles: { turf: 'admin' }, allowedDivisions: ['turf'] }),
          perms: safetyLib.safetyCapabilities({ isPlatformAdmin: true, divisionRoles: { turf: 'admin' } }) },
        { name: 'stored login level 3, the server now says crew', sup: false,
          user: Object.assign({}, USER, { role: 'level3', divisionRoles: { safety: 'level3' }, allowedDivisions: ['safety'] }),
          perms: safetyLib.safetyCapabilities({ divisionRoles: { safety: 'level1' } }) },
        { name: 'stored login level 1, the server now says supervisor', sup: true,
          user: Object.assign({}, USER, { role: 'level1', divisionRoles: { safety: 'level1' }, allowedDivisions: ['safety'] }),
          perms: safetyLib.safetyCapabilities({ divisionRoles: { safety: 'level3' } }) },
      ];
      for (const c of CASES) {
        console.log(`\n[safety.html: ${c.name}]`);
        st.safetyPerms = c.perms; st.library = true;
        try {
          const { ctx, page } = await openPage('safety.html', 'safety', null, null, { user: c.user });
          await page.waitForFunction(sup => (document.getElementById('levelBadge') || {}).textContent === (sup ? 'Supervisor' : 'Crew'), c.sup, { timeout: 8000 }).catch(() => {});
          const a = await sentFrom(page);
          // The paperclip waits on the library's answer (asked when the panel opens).
          if (c.sup) await page.waitForFunction(() => { const b = document.getElementById('mathis-clip'); return b && !b.hidden; }, null, { timeout: 4000 }).catch(() => {});
          await sleep(300);
          const h = await headOf(page);
          ok('(setup) the page took the server\'s answer: ' + (c.sup ? 'Supervisor, with the Sign-Off Report tab' : 'Crew, no Sign-Off Report tab'),
            h.badge === (c.sup ? 'Supervisor' : 'Crew') && h.report === c.sup, h);
          ok(c.sup ? 'the panel is a division panel: "safety", the full page link and the paperclip on screen'
            : 'the panel is about their own entries: "your entries", no full page link, no paperclip',
            h.open && (c.sup ? h.where === 'safety' && h.full && h.clip : h.where === 'your entries' && !h.full && !h.clip), h);
          ok('  and the tab the page is on is sent (Documents)', a && a.pageContext && a.pageContext.tab === 'docs', a && a.pageContext);
          ok('no page errors', !page.errors.length, page.errors.slice(0, 3));
          await ctx.close();
        } finally { st.safetyPerms = null; st.library = false; }
      }
      // The answer lands while the panel is open: the panel follows at once.
      console.log('\n[safety.html: the server\'s answer lands while the panel is open]');
      st.safetyPerms = safetyLib.safetyCapabilities({ divisionRoles: { safety: 'level3' } }); st.library = true; st.safetyHoldMs = 4000;
      try {
        const user = Object.assign({}, USER, { role: 'level1', divisionRoles: { safety: 'level1' }, allowedDivisions: ['safety'] });
        const { ctx, page } = await openPage('safety.html', 'safety', null, null, { user });
        await page.click('#mathis-launch');
        await sleep(300);
        const before = await headOf(page);
        ok('(setup) opened before the answer, on the stored crew level: "your entries", no full page link', before.open && before.badge === 'Crew'
          && before.where === 'your entries' && !before.full, before);
        await page.waitForFunction(() => (document.getElementById('levelBadge') || {}).textContent === 'Supervisor', null, { timeout: 12000 }).catch(() => {});
        await sleep(600);
        const after = await headOf(page);
        ok('once the server says supervisor, the open panel shows "safety", the full page link and the paperclip, without being reopened',
          after.open && after.badge === 'Supervisor' && after.where === 'safety' && after.full && after.clip, after);
        ok('no page errors', !page.errors.length, page.errors.slice(0, 3));
        await ctx.close();
      } finally { st.safetyPerms = null; st.library = false; st.safetyHoldMs = 0; }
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
