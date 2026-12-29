#!/usr/bin/env node
'use strict';
/**
 * The help inventory of the panel pages other than the job pages, against
 * the pages themselves, level by level, in a real browser (step 6, PR 6.3).
 * mathis-help.js says which of a page's controls a login has (needMet, its
 * tabs by tabOpen); this boots the real page as that login and reads what it
 * draws. They must agree both ways: a control the help says the login has is
 * on the page, and one it says the login lacks is not. And the help text for
 * that login names a control's button exactly when the page draws it (a
 * control it lacks is named by the level it takes, never by its button).
 *
 *   1. Payroll: an approver (level 3) stays on the page, with every tab and
 *      "Approve Selected" / "Approve All Submitted"; a coder (level 2) is sent
 *      to coding.html before the page draws, and the help has nothing of
 *      Payroll's for them.
 *   2. Fuel Admin: a holder of the grant gets every tab and the approve
 *      buttons; a login without it is shown the page's no-access notice, and
 *      the help has nothing of Fuel Admin's for them.
 *   3. The Safety Center: a supervisor (level 3) gets the Sign-Off Report,
 *      Sign Rate and Safety Hours tabs, "Post document" and Archive; the crew
 *      (level 1) only Documents.
 *   4. Trucking at levels 1, 2 and 3: the haul log's "+ Add Row", "Upload
 *      CSV" and "CSV Template" (level 2 up); "+ Add assignment" on today's
 *      board (level 2 up) and on yesterday's (level 3 up).
 *   5. Every other page, every tab and every control its help knows, at a
 *      low and a top level (6.3 review): the Scheduler (levels 1, 2, 3),
 *      Quarry, Dust Control and Intercompany (levels 1 and 3), Executive
 *      (level 1 and admin), Quarry Sales (alone and with Quarry), the
 *      Timesheet, Fuel and the Driver page. Each control is found on the page
 *      as a person would reach it (its tab, a sub-tab, the menu or window it
 *      sits in, the draft row that opens a draft), so a level put on any of
 *      them later fails here until the help says the same. A page's control
 *      this test has no way to find fails it too. Quarry Sales' "Everyone's"
 *      is judged by whether it works (setWho), not by whether it shows: the
 *      page draws it, dead, for a login without Quarry (its CSS beats the
 *      hidden attribute; open, outside this test).
 *   5b. Dust Control's Analytics, at levels 1 and 3 (6.3 review): each
 *      sub-tab opened, and the help's sentence on "Export PDF" names as the
 *      exception exactly the sub-tabs the page hides it on (Equipment).
 *
 * Run: node scripts/test-help-inventory-pages-browser.js
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright or Chromium is missing). No database and no model: every
 *      /api/ call is answered here, the Safety Center's permissions by the
 *      server's own rule (safetyCapabilities).
 *
 * An invented company, logins and one invented form; nothing is stored.
 */

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs   = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const root = (...p) => path.join(ROOT, ...p);
const CHROME = [process.env.PW_CHROMIUM, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }

const help = require(root('api/lib/mathis-help.js'));
const ctxLib = require(root('api/lib/mathis-context.js'));
const safetyLib = require(root('api/lib/safety.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const COMPANY = 'HELPINVCO';
let nextId = 70;
// A login: the token the pages read, the user they keep, and the claims the
// server (and so the help) reads.
function login(name, roles) {
  const id = ++nextId;
  const allowed = Object.keys(roles).filter(d => roles[d] && roles[d] !== 'no_access');
  const top = Object.values(roles).includes('admin') ? 'admin' : Object.values(roles).includes('level3') ? 'level3'
    : Object.values(roles).includes('level2') ? 'level2' : 'level1';
  const claims = { userId: id, username: `inv.reader${id}`, companyCode: COMPANY, role: top, divisionRoles: roles,
    allowedDivisions: allowed, isPlatformAdmin: false };
  const token = 'x.' + Buffer.from(JSON.stringify(Object.assign({ exp: 4102444800 }, claims))).toString('base64url') + '.y';
  const user = { id, username: claims.username, name: `Test Reader ${id}`, role: top, companyCode: COMPANY, divisionRoles: roles,
    allowedDivisions: allowed, isPlatformAdmin: false };
  return { name, claims, token, user };
}
const claimsOf = req => {
  const t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  try { return JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8')); } catch { return null; }
};

// One draft of the login's own on each form page (Quarry Sales, Fuel, the
// Timesheet): its row opens it, and "Delete Draft" is drawn only for an open
// draft. Answered to that page alone (Payroll and Fuel Admin read the same
// lists).
const today = new Date().toISOString().slice(0, 10);
const DRAFTS = {
  'quarry-sales.html': { id: 'qs-draft-1', status: 'draft', work_date: today, customer_name: 'Test Customer One', product_name: 'Sample Stone', tons: 10 },
  'fuel.html': { id: 'fu-draft-1', status: 'draft', work_date: today, vehicle: 'Test Truck One', gallons: 12 },
  'timesheet.html': { id: 'ts-draft-1', status: 'draft', work_date: today, entry_type: 'daily', hours: 8, rows: [] },
};
const draftFor = (req, u) => {
  const from = String(req.headers.referer || '').split('?')[0].split('/').pop();
  return u.searchParams.get('status') === 'draft' && DRAFTS[from] ? [DRAFTS[from]] : [];
};
function stubValue(p, m, req, u) {
  if (p === '/api/safety-documents') {
    return { documents: [{ id: 'doc-sample-1', title: 'Sample Tailgate Form', createdAt: '2026-12-01T12:00:00.000Z', signedByMe: false,
      expectedCount: 3, signedCount: 1, outstandingCount: 2 }], storageConfigured: true,
      permissions: safetyLib.safetyCapabilities(claimsOf(req) || {}) };
  }
  if (p === '/api/data/_batch') return { values: {} };
  if (p === '/api/data/_keys') return { ids: [] };
  // Intercompany's company list: one invented company, so its Remove shows.
  if (p === '/api/data/fct_intercompany_companies' && m === 'GET') {
    return { value: [{ id: 'co-sample-1', name: 'Test Supply Co', divisions: ['dust'], notes: '' }], updated_at: '2026-12-01T00:00:00.000Z' };
  }
  if (p.startsWith('/api/data/')) return m === 'GET' ? { value: null, updated_at: '2026-12-01T00:00:00.000Z' } : { ok: true };
  if (p === '/api/timesheet-entries') return { entries: draftFor(req, u) };
  if (p === '/api/timesheet-jobs') return { jobs: [] };
  if (p === '/api/timesheet-supervisors') return { supervisors: [] };
  if (p === '/api/quarry-sales-submissions') return { entries: draftFor(req, u) };
  if (p === '/api/quarry-sales-lists') return { lists: {} };
  if (p === '/api/purchase-orders') return { purchaseOrders: [], updatedAt: '2026-12-01T00:00:00.000Z', retiredNumbers: [] };
  if (p === '/api/daily-rows') return { rows: [], hasMore: false };
  if (p === '/api/deadlines') return { deadlines: [] };
  if (p === '/api/dust-rows') return { rows: [] };
  if (p === '/api/vacation') return { requests: [], entries: [] };
  if (p === '/api/employees') return { employees: [] };
  if (p === '/api/equipment') return { equipment: [] };
  // The Trucking division: no hauls, two invented drivers on the roster (the
  // day board draws its timeline, and its add button, only with drivers).
  if (p === '/api/truck-division') {
    return m === 'GET' ? { entries: [], lists: { drivers: ['Test Driver One', 'Test Driver Two'], customers: [], units: [], locations: [], materials: [] } }
      : { ok: true };
  }
  if (p === '/api/fuel-submissions') return { ok: true, entries: draftFor(req, u) };
  if (p === '/api/fuel-vehicles') return { vehicles: [] };
  if (p === '/api/fuel-employees') return { employees: [] };
  if (p === '/api/documents') return { documents: [], folders: [], counts: {} };
  if (p === '/api/ai/mathis-actions') return { cards: [] };
  return {};
}
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (p.startsWith('/_vercel/')) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(''); }
  if (p.startsWith('/api/')) {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (p === '/api/ai/mathis' && req.method === 'POST') return res.end(JSON.stringify({ answer: 'Noted.', threadId: 3 }));
    return res.end(JSON.stringify(stubValue(p, req.method, req, u)));
  }
  const f = path.join(ROOT, decodeURIComponent(p === '/' ? '/index.html' : p));
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
  res.end(fs.readFileSync(f));
});

let browser, BASE;
async function openPage(file, division, L) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.errors = [];
  page.on('pageerror', e => page.errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ token, u, division }) => {
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    localStorage.setItem('fct_division', division);
    sessionStorage.setItem('fct_mathis_nudge_' + division, '1');
    // No minute-long polls in a test that lasts seconds.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { token: L.token, u: L.user, division });
  await page.goto(BASE + '/' + file);
  await page.waitForLoadState('load').catch(() => {});
  await sleep(1200);
  return { ctx, page };
}
// Drawn: in the page and not hidden (by itself, a parent or a closed tab).
const drawn = (page, sel, text) => page.evaluate(([sel, text]) => [...document.querySelectorAll(sel)]
  .some(el => (!text || el.textContent.replace(/\s+/g, ' ').includes(text)) && el.getClientRects().length > 0
    && getComputedStyle(el).visibility !== 'hidden'), [sel, text]).catch(() => false);
const inDom = (page, sel) => page.evaluate(sel => Boolean(document.querySelector(sel)), sel).catch(() => false);
// Every word of help this login is given on this page: each topic, on no
// tab and on each tab of the page.
function helpText(L, d) {
  const out = [];
  for (const tab of [null].concat(help.PAGE_TABS[d] || [])) {
    for (const t of help.topicsFor(L.claims, d, { tab })) {
      const h = help.helpFor(L.claims, d, t, { tab });
      if (h && h.text) out.push(h.text);
    }
  }
  return out.join('\n');
}
// The help and the page agree on one control: met ↔ drawn, and the text
// names its button ↔ drawn.
function agree(L, d, key, isDrawn, text) {
  const c = help.CONTROLS[key];
  const met = help.needMet(L.claims, d, help.needOf(key, d));
  ok(`${L.name}: ${c.mention || c.label} — the help says ${met ? 'has it' : 'lacks it'}, the page ${isDrawn ? 'draws it' : 'does not'}`, met === isDrawn,
    { need: help.needOf(key, d), met, isDrawn });
  if (text !== undefined && c.kind !== 'tab') {
    const named = text.includes(`"${c.label}"`);
    ok(`  and its help names "${c.label}" ${isDrawn ? 'as a button it has' : 'nowhere'}`, !isDrawn ? !named : named || !text, named);
  }
}
function agreeTab(L, d, tab, isDrawn) {
  const open = help.tabOpen(L.claims, d, tab);
  ok(`${L.name}: the ${help.CONTROLS[`${d}.tab.${tab}`].label} tab — the help says ${open ? 'open' : 'not open'}, the page ${isDrawn ? 'draws it' : 'does not'}`,
    open === isDrawn, { open, isDrawn });
}

// ── 5. The other pages: how each tab and control is found ───────────────
// A control found as a person reaches it: its tab clicked, then `pre` (a
// sub-tab, a menu, a window, a draft row: a selector clicked, or a step run
// in the page), then drawn on screen. probe: the control is judged by
// whether it works, not by whether it shows.
async function locate(page, P, c) {
  if (c.tab) { await page.click(P.tab(c.tab)).catch(() => {}); await sleep(450); }
  for (const pre of [].concat(c.pre || [])) {
    if (typeof pre === 'function') await page.evaluate(pre).catch(() => {});
    else await page.click(pre).catch(() => {});
    await sleep(450);
  }
  return drawn(page, c.sel, c.text);
}
// met ↔ drawn, and the help names its button only where the page draws it.
function agreeOn(L, d, key, isDrawn, text, how) {
  const c = help.CONTROLS[key];
  const met = help.needMet(L.claims, d, help.needOf(key, d));
  ok(`${L.name}: "${c.label}" — the help says ${met ? 'has it' : 'lacks it'}, the page ${isDrawn ? 'draws it' : 'does not'}`, met === isDrawn,
    Object.assign({ need: help.needOf(key, d), met, isDrawn }, how ? { how } : {}));
  if (text.includes(`"${c.label}"`) && !isDrawn) ok(`  and its help does not name "${c.label}"`, false, 'named, but not on the page');
}
const tabBtn = k => `.tab-btn[data-tab="${k}"]`;
// A job the board finds short on crew: the Attention tab lists it with its
// "⚡ Fill" and "Staff…" buttons. The board's own gap finder needs a job's bid
// and schedule; here it is handed one invented gap and the board redrawn.
const GAP = () => {
  window.gapItems = () => [{ job: { division: 'turf', id: 'job-sample-1', name: 'Sample Field Job A' }, codes: [{ costCode: '100' }],
    worst: 'behind', type: 'unstaffed', need: 2, staffed: 0 }];
  if (typeof render === 'function') render();
};
const OTHER_PAGES = {
  scheduler: { file: 'scheduler.html', tab: k => `#tab-${k}`,
    logins: [['level 1', { scheduler: 'level1' }], ['level 2', { scheduler: 'level2' }], ['level 3', { scheduler: 'level3' }]],
    controls: {
      today: { sel: '#wkToday' }, day: { sel: '#spanDay' }, week: { sel: '#spanWeek' },
      pdf: { sel: 'button[title="Print or email the dispatch schedule as a PDF"]' },
      needs_crew: { tab: 'job', sel: 'button[title="Only show sub-codes that are behind or at risk"]' },
      new_crew: { pre: ['#moreBtn', '#crewsBtn'], sel: '[onclick="newCrew()"]' },
      fill: { tab: 'attention', pre: GAP, sel: '[onclick^="autoFill("]' },
      staff: { tab: 'attention', pre: GAP, sel: 'button', text: 'Staff…' },
      insights: { tab: 'ai', sel: '#genAi' },
    } },
  quarry: { file: 'quarry.html', tab: tabBtn,
    logins: [['level 1', { quarry: 'level1' }], ['level 3', { quarry: 'level3' }]],
    controls: {
      lists: { sel: '[onclick="openManageLists()"]' },
      add_row: { tab: 'daily', sel: '#dailyAddBtn' },
      bulk: { tab: 'daily', sel: '[onclick="openBulk(\'daily\')"]' },
      download: { tab: 'daily', sel: '[onclick="toggleExportMenu(\'daily\')"]' },
      opening: { tab: 'inventory', sel: '[onclick="addInvOpeningRow()"]' },
      'rpt.royalties': { tab: 'reports', sel: '[onclick="switchRptSubTab(\'royalties\')"]' },
      'rpt.salestax': { tab: 'reports', sel: '[onclick="switchRptSubTab(\'salestax\')"]' },
      'rpt.lock': { tab: 'reports', pre: '[onclick="switchRptSubTab(\'royalties\')"]', sel: '[onclick="royToggleLock()"]' },
      'rpt.filed': { tab: 'reports', pre: '[onclick="switchRptSubTab(\'salestax\')"]', sel: '[onclick="stxToggleLock()"]' },
    } },
  quarry_sales: { file: 'quarry-sales.html', tab: () => null,
    logins: [['alone', { quarry_sales: 'level1' }], ['with Quarry', { quarry_sales: 'level1', quarry: 'level1' }]],
    controls: {
      save: { sel: '[onclick="saveDraft()"]' }, submit: { sel: '[onclick="submitEntry()"]' },
      delete_draft: { pre: '.entry.draft', sel: '[onclick="deleteDraft()"]' },
      // Works only for a login that also holds Quarry (canSeeCompany).
      everyone: { probe: async page => {
        const shown = await drawn(page, '[onclick="setWho(false)"]');
        const works = await page.evaluate(() => {
          const b = document.getElementById('whoAll');
          if (!b) return false;
          b.click();
          return b.getAttribute('aria-pressed') === 'true' && /Everyone/.test((document.getElementById('entriesTitle') || {}).textContent || '');
        }).catch(() => false);
        return { shown, works };
      } },
    } },
  dust: { file: 'dust.html', tab: tabBtn,
    logins: [['level 1', { dust: 'level1' }], ['level 3', { dust: 'level3' }]],
    controls: {
      lists: { sel: '#manageListsBtn' },
      add_row: { tab: 'tracking', sel: 'button.btn-add[onclick="addRow()"]' },
      import: { tab: 'tracking', sel: '[onclick="openImportModal()"]' },
      repair: { tab: 'tracking', sel: '[onclick="repairListsFromRows()"]' },
      print: { tab: 'tracking', sel: '[onclick="openPrintModal()"]' },
      'an.pdf': { tab: 'analytics', sel: '[onclick="exportPDF()"]' },
      'an.equip': { tab: 'analytics', sel: '.an-subtab[data-an="equipment"]' },
      'audit.csv': { tab: 'reports', sel: '[onclick="exportAuditCsv()"]' },
    } },
  intercompany: { file: 'intercompany.html', tab: tabBtn,
    logins: [['level 1', { intercompany: 'level1' }], ['level 3', { intercompany: 'level3' }]],
    controls: {
      lists: { sel: '[onclick="openManageLists()"]' },
      'co.save': { pre: '[onclick="openManageLists()"]', sel: '[onclick="saveCompany()"]' },
      'co.remove': { pre: '[onclick="openManageLists()"]', sel: '[onclick^="deleteCompany("]' },
      'rpt.jobs': { tab: 'reports', sel: '[onclick="switchRptSubTab(\'job-summary\')"]' },
      'rpt.fin': { tab: 'reports', sel: '[onclick="switchRptSubTab(\'financials\')"]' },
      'rpt.run': { tab: 'reports', pre: '[onclick="switchRptSubTab(\'financials\')"]', sel: '[onclick="runIcFinancials()"]' },
    } },
  executive: { file: 'executive.html', tab: k => `#execTabs .exec-tab[data-view="${k}"]`,
    logins: [['level 1', { executive: 'level1' }], ['admin', { executive: 'admin' }]],
    controls: {
      pdf: { tab: 'report', sel: '[onclick="openReportPicker()"]' },
      email: { tab: 'report', sel: '[onclick="openEmailPicker()"]' },
    } },
  timesheet: { file: 'timesheet.html', tab: () => null,
    logins: [['level 1', { timesheet: 'level1' }]],
    controls: {
      daily: { sel: '[onclick="setType(\'daily\')"]' }, time_off: { sel: '[onclick="setType(\'time_off\')"]' },
      save: { sel: '[onclick="saveDraft()"]' }, submit: { sel: '[onclick="submitEntry()"]' },
      delete_draft: { pre: '.entry.draft', sel: '[onclick="deleteDraft()"]' },
    } },
  fuel: { file: 'fuel.html', tab: () => null,
    logins: [['level 1', { fuel: 'level1' }]],
    controls: {
      save: { sel: '#btn-save' }, submit: { sel: '#btn-submit' },
      delete_draft: { pre: '.entry.draft', sel: '[onclick="deleteDraft()"]' },
    } },
  driver: { file: 'driver.html', tab: () => null,
    logins: [['level 1', { driver: 'level1' }]],
    controls: { prev: { sel: '[onclick="step(-1)"]' }, next: { sel: '[onclick="step(1)"]' } } },
};

(async () => {
  try {
    BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
    browser = await chromium.launch({ executablePath: CHROME });

    // ── 1. Payroll ──────────────────────────────────────────────────────
    console.log('\n[1. Payroll: an approver and a coder]');
    {
      const L = login('Payroll approver (level 3)', { payroll: 'level3' });
      const { ctx, page } = await openPage('payroll.html', 'payroll', L);
      ok('(setup) the approver stays on payroll.html', /\/payroll\.html$/.test(page.url()), page.url());
      const text = helpText(L, 'payroll');
      for (const t of help.PAGE_TABS.payroll) agreeTab(L, 'payroll', t, await drawn(page, `.tab[data-tab="${t}"]`));
      agree(L, 'payroll', 'payroll.approve_selected', await inDom(page, '#approveSelectedBtn'), text);
      agree(L, 'payroll', 'payroll.approve_all', await inDom(page, '#approveAllBtn'), text);
      ok('  the approver is offered Payroll\'s help', help.topicsFor(L.claims, 'payroll').length > 0 && ctxLib.resolveDivision('payroll', L.claims) === 'payroll');
      ok('no page errors', !page.errors.length, page.errors.slice(0, 3));
      await ctx.close();
    }
    {
      const L = login('Payroll coder (level 2)', { payroll: 'level2' });
      const { ctx, page } = await openPage('payroll.html', 'payroll', L);
      const url = page.url();
      ok('(setup) the coder is sent to coding.html before the page draws', /\/coding\.html$/.test(url), url);
      const onPayroll = /\/payroll\.html$/.test(url);
      for (const key of ['payroll.approve_selected', 'payroll.approve_all', 'payroll.approve_one', 'payroll.unapprove', 'payroll.delete']) {
        agree(L, 'payroll', key, onPayroll && await inDom(page, '#approveSelectedBtn'));
      }
      for (const t of help.PAGE_TABS.payroll) agreeTab(L, 'payroll', t, onPayroll && await drawn(page, `.tab[data-tab="${t}"]`));
      ok('  and the help has nothing of Payroll\'s for them: no topic, and the division is not theirs to ask about',
        help.topicsFor(L.claims, 'payroll').length === 0 && ctxLib.resolveDivision('payroll', L.claims) !== 'payroll'
          && help.helpFor(L.claims, 'payroll', 'review_queue') === null);
      await ctx.close();
    }

    // ── 2. Fuel Admin ───────────────────────────────────────────────────
    console.log('\n[2. Fuel Admin: a holder of the grant, and a login without it]');
    {
      const L = login('Fuel Admin holder', { fuel_admin: 'level1' });
      const { ctx, page } = await openPage('fuel-admin.html', 'fuel_admin', L);
      const text = helpText(L, 'fuel_admin');
      ok('(setup) the page is drawn, not its no-access notice', await drawn(page, '#mainContent') && !(await drawn(page, '#noAccess')));
      for (const t of help.PAGE_TABS.fuel_admin) agreeTab(L, 'fuel_admin', t, await drawn(page, `.tab[data-tab="${t}"]`));
      agree(L, 'fuel_admin', 'fuel_admin.approve_selected', await inDom(page, '#mainContent button[onclick="bulkApprove()"]'), text);
      agree(L, 'fuel_admin', 'fuel_admin.approve_all', await inDom(page, '#mainContent button[onclick="approveAllSubmitted()"]'), text);
      await page.click('.tab[data-tab="vehicles"]').catch(() => {});
      await sleep(500);
      agree(L, 'fuel_admin', 'fuel_admin.add_vehicle', await drawn(page, 'button', 'Add Vehicle'), text);
      ok('no page errors', !page.errors.length, page.errors.slice(0, 3));
      await ctx.close();
    }
    {
      const L = login('Fuel only (no Fuel Admin)', { fuel: 'level1' });
      const { ctx, page } = await openPage('fuel-admin.html', 'fuel_admin', L);
      const notice = await drawn(page, '#noAccess');
      ok('(setup) the page shows its no-access notice', notice && !(await drawn(page, '#mainContent')));
      agree(L, 'fuel_admin', 'fuel_admin.approve_selected', !notice && await drawn(page, '#mainContent button', 'Approve Selected'));
      ok('  and the help has nothing of Fuel Admin\'s for them', help.topicsFor(L.claims, 'fuel_admin').length === 0
        && help.helpFor(L.claims, 'fuel_admin', 'review_queue') === null);
      await ctx.close();
    }

    // ── 3. The Safety Center ────────────────────────────────────────────
    console.log('\n[3. The Safety Center: a supervisor and the crew]');
    for (const [name, lvl] of [['Safety supervisor (level 3)', 'level3'], ['Safety crew (level 1)', 'level1'], ['Safety crew (level 2)', 'level2']]) {
      const L = login(name, { safety: lvl });
      const { ctx, page } = await openPage('safety.html', 'safety', L);
      await page.waitForFunction(() => document.querySelector('.doc-card, [data-doc-id], #upBtn') || document.body.textContent.includes('Sample Tailgate Form'),
        null, { timeout: 8000 }).catch(() => {});
      const text = helpText(L, 'safety');
      const tabIds = { docs: 'tabDocs', report: 'tabReport', rate: 'tabRate', hours: 'tabHours' };
      for (const t of help.PAGE_TABS.safety) agreeTab(L, 'safety', t, await drawn(page, '#' + tabIds[t]));
      agree(L, 'safety', 'safety.post', await drawn(page, '#upBtn', 'Post document'), text);
      agree(L, 'safety', 'safety.archive', await drawn(page, 'button[data-act="archive"]', 'Archive'), text);
      ok(`  ${name}: the help speaks of the report tabs only where the page draws them`,
        /Sign-Off Report/.test(text) === (await drawn(page, '#tabReport')), text.slice(0, 300));
      ok('no page errors', !page.errors.length, page.errors.slice(0, 3));
      await ctx.close();
    }

    // ── 4. Trucking ─────────────────────────────────────────────────────
    console.log('\n[4. Trucking at levels 1, 2 and 3: the haul log and the board]');
    for (const lvl of ['level1', 'level2', 'level3']) {
      const L = login(`Trucking ${lvl.replace('level', 'level ')}`, { trucking: lvl });
      const { ctx, page } = await openPage('trucking.html', 'trucking', L);
      const text = helpText(L, 'trucking');
      await page.click('.tab-btn[data-tab="truck-tracking"]');
      await sleep(600);
      agree(L, 'trucking', 'trucking.haul.add_row', await drawn(page, 'button', '+ Add Row'), text);
      agree(L, 'trucking', 'trucking.haul.upload', await drawn(page, 'button', 'Upload CSV'), text);
      agree(L, 'trucking', 'trucking.haul.template', await drawn(page, 'button', 'CSV Template'), text);
      await page.click('.tab-btn[data-tab="scheduler"]');
      await page.waitForFunction(() => schedS('trucking').loaded, null, { timeout: 15000 }).catch(() => {});
      await sleep(300);
      const board = await page.evaluate(() => {
        const st = schedS('trucking');
        const rootEl = () => document.getElementById('sched-board-trucking');
        const today = schedOfficeDay();
        const days = [];
        const at = day => {
          st.anchor = day; st.view = 'day'; renderScheduler('trucking');
          days.push(st.loaded && !/Loading schedule|No drivers on the roster/.test(rootEl().textContent) && /Test Driver One/.test(rootEl().textContent));
          return [...rootEl().querySelectorAll('button')].some(b => /\+ Add assignment/.test(b.textContent) && b.getClientRects().length > 0);
        };
        return { today: at(today), earlier: at(schedAddDays(today, -1)), days };
      }).catch(e => ({ error: e.message }));
      ok('(setup) the board is read and draws both days, with the roster\'s drivers', board && !board.error && board.days.every(Boolean), board);
      agree(L, 'trucking', 'trucking.board.add', Boolean(board && board.today), text);
      const earlierMet = help.needMet(L.claims, 'trucking', 'trucking.board:earlier');
      ok(`${L.name}: "+ Add assignment" on yesterday's board — the help says ${earlierMet ? 'has it' : 'lacks it'}, the page ${board && board.earlier ? 'draws it' : 'does not'}`,
        earlierMet === Boolean(board && board.earlier), board);
      ok('no page errors', !page.errors.length, page.errors.slice(0, 3));
      await ctx.close();
    }

    // ── 5. Every other page: each tab and each control its help knows ────
    for (const [d, P] of Object.entries(OTHER_PAGES)) {
      console.log(`\n[5. ${help.pageName(d)}: every tab and control, ${P.logins.map(x => x[0]).join(', ')}]`);
      const keys = Object.keys(help.CONTROLS).filter(k => help.CONTROLS[k].divisions.includes(d) && help.CONTROLS[k].kind !== 'tab' && help.CONTROLS[k].kind !== 'gate');
      const short = k => k.slice(d.length + 1);
      const unfound = keys.filter(k => !P.controls[short(k)]);
      ok(`${help.pageName(d)}: every control of its help has a way to be found on the page here`, unfound.length === 0, unfound);
      for (const [lname, roles] of P.logins) {
        const L = login(`${help.pageName(d)} ${lname}`, roles);
        const text = helpText(L, d);
        const plain = keys.filter(k => P.controls[short(k)] && !P.controls[short(k)].pre && !P.controls[short(k)].probe);
        const fresh = keys.filter(k => P.controls[short(k)] && (P.controls[short(k)].pre || P.controls[short(k)].probe));
        let { ctx, page } = await openPage(P.file, d, L);
        ok(`(setup) ${L.name} stays on ${P.file}`, page.url().endsWith('/' + P.file), page.url());
        for (const t of help.PAGE_TABS[d] || []) agreeTab(L, d, t, await drawn(page, P.tab(t)));
        for (const k of plain) agreeOn(L, d, k, await locate(page, P, P.controls[short(k)]), text);
        ok('no page errors', !page.errors.length, page.errors.slice(0, 3));
        await ctx.close();
        // A control behind a window, a menu, a sub-tab or a draft: on a page
        // of its own, so one window left open hides nothing else.
        for (const k of fresh) {
          ({ ctx, page } = await openPage(P.file, d, L));
          const c = P.controls[short(k)];
          if (c.probe) {
            const r = await c.probe(page);
            agreeOn(L, d, k, r.works, text, `works: ${r.works}; on screen: ${r.shown}`);
            if (r.shown !== r.works) console.log(`  (open, R63-4) ${L.name}: "${help.CONTROLS[k].label}" is on screen ${r.shown ? 'but does nothing' : 'though it works'}`);
          } else agreeOn(L, d, k, await locate(page, P, c), text);
          await ctx.close();
        }
      }
    }

    // ── 5b. Dust Control's Analytics: Export PDF on each sub-tab ────────
    // (6.3 review D1) The page hides Export PDF on its Equipment sub-tab;
    // the help's sentence about Export PDF names each sub-tab it is hidden
    // on as the one it does not save, and no other.
    console.log('\n[5b. Dust Control: Export PDF on each Analytics sub-tab, as the help says]');
    for (const [lname, roles] of OTHER_PAGES.dust.logins) {
      const L = login(`Dust Control ${lname}`, roles);
      const { ctx, page } = await openPage('dust.html', 'dust', L);
      await page.click(tabBtn('analytics')).catch(() => {});
      await sleep(450);
      const subs = await page.evaluate(() => [...document.querySelectorAll('.an-subtab')].map(b => ({ key: b.dataset.an, label: b.textContent.trim() })));
      const h = help.helpFor(L.claims, 'dust', help.THIS_TAB, { tab: 'analytics' });
      const pdfSentence = ((h ? h.text : '').split(/(?<=\.) /).find(x => /"Export PDF"/.test(x)) || '');
      ok(`(setup) ${L.name}: the Analytics tab draws its sub-tabs, Equipment among them, and the help has a sentence on "Export PDF"`,
        subs.length >= 5 && subs.some(x => x.key === 'equipment') && Boolean(pdfSentence), { subs, pdfSentence });
      const wrong = [];
      for (const sub of subs) {
        await page.click(`.an-subtab[data-an="${sub.key}"]`).catch(() => {});
        await sleep(250);
        const pdf = await drawn(page, '[onclick="exportPDF()"]');
        const excepted = pdfSentence.includes(`but "${sub.label}"`);
        if (pdf === excepted) wrong.push(`${sub.label}: the page ${pdf ? 'shows' : 'hides'} Export PDF; the help ${excepted ? 'names it as the exception' : 'says it saves it'}`);
      }
      ok(`${L.name}: on every Analytics sub-tab the help's "Export PDF" sentence matches the page (it saves all but Equipment)`, wrong.length === 0, wrong);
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
