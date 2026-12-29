#!/usr/bin/env node
'use strict';
/**
 * What a job costs is for level 3 and admin: the division pages in a real
 * browser, clicked through.
 *
 * Run: node scripts/test-job-money-tiers-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * The pages are served as files, and every /api request is answered here with
 * one job: the same sentinel figures as scripts/test-job-money-tiers.js (bid
 * unit cost 432.17, pay rate 87.53, equipment rate 133.71, material unit cost
 * 61.29, contract 913.29, invoice 345.67, PO unit cost 222.33, truck rate
 * 77.71; line budget 4321.70, labor 700.24, equipment 401.13, material
 * 306.45, total 1407.82; on the Kiewit pages, which charge a machine at
 * least 4 hours a day, equipment 534.84 and total 1541.53). A second,
 * finished job on the same cost code gives the Production Rate view a past
 * average that the running job is above.
 *
 * At each level, on a desktop window (1400×900) and a phone (390×844):
 *   - the card's Daily Tracking: no rate or cost drawn below level 3; at
 *     level 2 a labor-hours cell and a quantity cell are edited, with no page
 *     error and no dollar figure back in the row or the totals; Export CSV;
 *   - Job Summary, printed and emailed (the report tab and the email dialog
 *     caught where they open);
 *   - the header's Daily Summary (not offered below level 3) and the Crew
 *     Sign-In Sheet;
 *   - Turf's Production Rate: the cost card and unit costs at level 3 only;
 *   - Paving and Kiewit: the level 2 Home, and the Analytics menu, with a
 *     direct call for Labor Analytics;
 *   - Trucking as sales: no truck rate or total, on screen or in the CSV;
 *   - the Schedule: level 1 has the tab, view only, as sales is (no Mark
 *     Complete, no Projection Planner); at level 2 a Mark Complete saves the
 *     job with costFree, at level 3 without it;
 *   - Turf level 2's Bid Items: twelve columns and no dollar figure but the
 *     contract value;
 *   - the out-of-date banner: none while the job index names this build, and
 *     shown at boot when it names a newer one (X-FCT-Min-Page-Rev).
 *
 * Below level 3 the jobs are read as the server sends them there, through its
 * own redaction (api/lib/money-redact.js redactJob): no bid price, each line
 * marked priced and with its weight in percent complete. The page's copy
 * holds no price, the job's percent complete is level 3's, and in Turf level
 * 2's Bid Items the priced line is locked (no remove, its codes kept).
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');

const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';
// What the server sends of a job's record below level 3.
const { redactJob } = require(path.join(ROOT, 'api/lib/money-redact.js'));
const { listServer } = require('./lib/list-stub');
const PRICE_KEYS = ['unit_cost', 'unitCost', 'bid_item_cost', 'bidItemCost'];

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 500) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const S = {
  bidUC: '432.17', pay: '87.53', equipRate: '133.71', matUC: '61.29',
  contract: '913.29', invoice: '345.67', poUC: '222.33', truckRate: '77.71',
  lineBudget: '4321.70', labor: '700.24', equip: '401.13', material: '306.45', total: '1407.82',
  // Kiewit Pinetree and Mansio charge a machine at least 4 hours a day: the
  // job's 3 equipment hours are charged 4 there.
  equipMin: '534.84', totalMin: '1541.53',
};
const HIDDEN = [S.bidUC, S.pay, S.equipRate, S.matUC, S.lineBudget, S.labor, S.equip, S.material, S.total, S.equipMin, S.totalMin];
const norm = s => String(s || '').replace(/,/g, '');
const hiddenIn = s => HIDDEN.filter(x => norm(s).includes(x));
const dollars = s => [...norm(s).matchAll(/\$\s?(-?\d+(?:\.\d+)?)/g)].map(m => m[1]);
const notAllowed = (s, allowed) => {
  const ok = new Set(allowed.flatMap(a => [a, String(Number(a))]));
  return dollars(s).filter(a => !ok.has(a) && !ok.has(String(Number(a))));
};
const day = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const TODAY = day(0);

const PAGES = [
  { file: 'tracker.html',         key: 'T', division: 'turf',   prefix: 'fct_',        levels: ['level3', 'level2', 'level1', 'sales'] },
  { file: 'paving.html',          key: 'P', division: 'paving', prefix: 'fct_paving_', levels: ['level3', 'level2', 'level1', 'sales'] },
  { file: 'kiewit-pinetree.html', key: 'K', division: 'kiewit', prefix: 'fct_kiewit_', levels: ['level3', 'level2', 'level1'], dayMin: true },
  { file: 'kiewit-mansio.html',   key: 'M', division: 'mansio', prefix: 'fct_mansio_', levels: ['level2'], dayMin: true },
];

function fixture() {
  const row = {
    id: 'd1', date: TODAY, field_type: 'Labor', employee: 'Alex Test', cost_code: '100', sub_code: '01', job_class: 'Operator',
    labor_hours: '8', rate: S.pay, equipment: 'Loader 1', equip_hours: '3', equip_unit_cost: S.equipRate,
    material: 'Stone', supplier: 'Rock Co', po_num: 'PO-9', units_purchased: '5', unit_cost: S.matUC, material_cost: S.material, quantity: '4',
  };
  // Finished at a far lower cost a unit: the past average the job runs above.
  const past = {
    id: 'p1', date: day(200), field_type: 'Labor', employee: 'Alex Test', cost_code: '100', sub_code: '01', job_class: 'Operator',
    labor_hours: '8', rate: S.pay, quantity: '40',
  };
  return {
    projects: {
      jm1: {
        id: 'jm1', 'project-name': 'Hollow Creek Field', 'job-number': 'JM-101', client: 'Test Client', status: 'In Progress',
        'contract-amount': S.contract, 'start-date': day(60), 'end-date': day(-120),
        invoices: [{ id: 'i1', date: day(20), amount: S.invoice, number: 'INV-1', note: '' }],
        bidItems: [{ id: 'b1', cost_code: '100', sub_code: '01', description: 'Excavation', unit: 'CY', quantity: '10', unit_cost: S.bidUC, status: 'Active', change_orders: [] }],
      },
      jm0: {
        id: 'jm0', 'project-name': 'Old Mill Lot', 'job-number': 'JM-100', status: 'Complete', 'contract-amount': '500',
        'start-date': day(240), 'end-date': day(190),
        bidItems: [{ id: 'b0', cost_code: '100', sub_code: '01', description: 'Excavation', unit: 'CY', quantity: '40', unit_cost: '20', status: 'Complete', change_orders: [] }],
      },
    },
    rows: [Object.assign({ _projectId: 'jm1' }, row), Object.assign({ _projectId: 'jm0' }, past)],
    po: { id: 'po1', po_number: 'PO-5', title: 'Aggregate', supplier: 'Rock Co', status: 'pending', date_created: day(30),
          project_id: 'jm1', cost_code: '100', sub_code: '01', lines: [{ id: 'L1', description: 'Stone', qty: '2', unit_cost: S.poUC }] },
    truck: { id: 'tr1', tr_number: 'TR-1', project_id: 'jm1', driver: 'Sam Driver', truck_type: 'Tri-axle', material_hauled: 'Stone',
             loads: '2', rate: S.truckRate, hours: '2', date: TODAY, status: 'pending', notes: '' },
  };
}

const server = http.createServer((rq, res) => {
  const f = path.join(ROOT, decodeURIComponent(rq.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});

let browser = null, BASE = '';
async function openPage(page0, level, viewport, opts = {}) {
  const ctx = await browser.newContext({ viewport, locale: 'en-US', acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [], puts = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  const fx = fixture();
  // Below level 3 the job is read without its bid prices, as the server sends it.
  const asSent = level === 'level3' || level === 'admin' || typeof redactJob !== 'function' ? (v => v) : redactJob;
  const user = { userId: 9, username: 'tester', name: 'Tester', companyCode: 'FCT', role: level === 'sales' ? 'level1' : level,
                 isPlatformAdmin: false, divisionRoles: { [page0.division]: level }, allowedDivisions: [page0.division] };
  await page.addInitScript(({ user, division }) => {
    localStorage.setItem('fct_token', 'harness');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'mansio', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The polls are left out: the job read once is the job checked.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 10000 ? 0 : every(fn, ms, ...rest));
  }, { user, division: page0.division });
  const listStubs = {};
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    // The lists record, changed one entry at a time (build 6; Turf seeds its
    // CRM pick lists once): its endpoint by the server's own rules.
    const lk = p === '/api/data/' + page0.prefix + 'lists' ? page0.prefix + 'lists' : null;
    if (lk && (m === 'GET' || m === 'POST')) {
      const LS = listStubs[lk] || (listStubs[lk] = listServer(lk));
      if (m === 'GET') return json(LS.read());
      let body = null; try { body = JSON.parse(rq.postData() || 'null'); } catch {}
      puts.push({ path: p + url.search, method: m, body });
      const r = LS.post(body);
      return json(r.body, r.status);
    }
    if (m !== 'GET') {
      let body = null; try { body = JSON.parse(rq.postData() || 'null'); } catch {}
      puts.push({ path: p + url.search, method: m, body });
      return json({ ok: true });
    }
    if (p === '/api/data/_batch') {
      const keys = String(url.searchParams.get('keys') || '').split(',');
      const values = {};
      keys.forEach(k => { const id = k.replace(/^.*project_/, ''); if (fx.projects[id]) values[k] = asSent(fx.projects[id]); });
      return json({ values });
    }
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      if (key === page0.prefix + 'projects_index') {
        const headers = opts.minRev ? { 'X-FCT-Min-Page-Rev': String(opts.minRev) } : {};
        return route.fulfill({ status: 200, contentType: 'application/json', headers,
          body: JSON.stringify({ value: { ids: ['jm0', 'jm1'], _ts: 1 } }) }).catch(() => {});
      }
      return json({ value: null });
    }
    if (p === '/api/daily-rows') return json({ rows: fx.rows, hasMore: false });
    if (p === '/api/purchase-orders') return json({ purchaseOrders: [fx.po], updatedAt: null });
    if (p === '/api/trucking') return json({ truckingEntries: [fx.truck] });
    if (p === '/api/deadlines') return json({ deadlines: [] });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json({ projects: [] });
    // The cost-recovery panel's report, as the server sends it with costs.
    if (p === '/api/equipment-utilization') {
      const d = page0.division;
      return json({
        ok: true, year: 2026, years: [2026], today: TODAY, hoursPerDay: 8, costs: true, focus: d, labels: { [d]: 'Here' }, registerCount: 1,
        period: { started: true, complete: false, to: TODAY, workDays: 240, yearWorkDays: 250 },
        fleet: { machines: 1, used: 1, idle: 0, hours: 3, availableHours: 1920, utilization: 0.0016, costed: 1,
                 costToDate: 512.39, annualCost: 618.47, earned: 401.13, recovery: 0.78, belowBreakEven: 1, shortfall: 111.26 },
        machines: [{ name: 'Loader 1', onRegister: true, byDivision: { [d]: 3 }, hours: 3, utilization: 0.0016, breakEvenToDate: 3.83,
                     recovery: 0.78, shortfall: 111.26, rate: 133.71, annualCost: 618.47, costToDate: 512.39, earned: 401.13, state: 'short', status: 'Active' }],
      });
    }
    return json({});
  });
  await page.goto(BASE + '/' + page0.file);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded
    && projectsList.some(p => p.id === 'jm1' && (p.dailyRows || []).length), null, { timeout: 30000 });
  await sleep(600);
  // Where a report opens (a tab of its own, or the email dialog), it is
  // caught instead; BroadcastChannel is cleared so no report tab is waited on.
  await page.evaluate(() => {
    window.__reports = [];
    window.BroadcastChannel = undefined;
    window.dwReportTab = () => ({ fill(h) { window.__reports.push(String(h)); }, fail() {}, progress() {}, close() {}, closed: false });
    window.openReportEmailModal = o => { window.__reports.push(String(o && o.getHTML ? o.getHTML() : '')); };
  });
  return { ctx, page, errors, puts };
}
const textAndTitles = (page, sel) => page.evaluate(sel => {
  const el = document.querySelector(sel);
  if (!el) return null;
  return el.innerText + '\n' + [...el.querySelectorAll('[title]')].map(n => n.getAttribute('title')).join('\n');
}, sel);
async function download(page, click) {
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), click()]);
  const file = await dl.path();
  return fs.readFileSync(file, 'utf8');
}
async function showTab(page, tab) {
  await page.evaluate(tab => { const b = document.querySelector(`.tab-btn[data-tab="${tab}"]`); if (b) b.click(); }, tab);
  await sleep(250);
}

// Each page's percent complete for the job at level 3, by window.
const pctAt3 = {};

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    assert('(control) the server\'s redaction is there to read the jobs through below level 3', typeof redactJob === 'function');
    for (const viewport of [{ width: 1400, height: 900 }, { width: 390, height: 844 }]) {
      const phone = viewport.width < 768;
      for (const pg of PAGES) {
        for (const level of pg.levels) {
          if (phone && pg.key === 'M') continue;
          console.log(`\n[${pg.file} — ${level} — ${phone ? 'phone' : 'desktop'}]`);
          const { ctx, page, errors, puts } = await openPage(pg, level, viewport);
          const money = level === 'level3';
          try {
            // ── The job as read: its bid prices at level 3 only; its percent complete alike ──
            const read = await page.evaluate(() => {
              const p = getProj('jm1');
              return { line: p.bidItems[0], pct: bidProjectPct('jm1').pct };
            });
            const pctKey = pg.key + (phone ? ':phone' : ':desktop');
            if (money) {
              pctAt3[pctKey] = read.pct;
              assert('the job read with its bid price (control)', read.line.unit_cost === S.bidUC, JSON.stringify(read.line));
            } else {
              assert('the job read without its bid price: its line marked priced, weighing 100',
                !PRICE_KEYS.some(k => k in read.line) && read.line.priced === true && read.line.pctWeight === 100, JSON.stringify(read.line));
              const copy = await page.evaluate(() => localStorage.getItem(PROJECTS_KEY) || '');
              let lines = null;
              try { lines = JSON.parse(copy).flatMap(j => (j && j.bidItems) || []); } catch { lines = null; }
              assert('  the browser\'s copy of the jobs holds no bid price', !copy.includes(S.bidUC) && Array.isArray(lines) && lines.length > 0
                && lines.every(b => !PRICE_KEYS.some(k => k in b)), copy.slice(0, 200));
              if (pctKey in pctAt3) {
                assert(`  the job's percent complete is level 3's (${pctAt3[pctKey]})`, Math.abs(read.pct - pctAt3[pctKey]) <= 1 && read.pct > 0, `${read.pct} vs ${pctAt3[pctKey]}`);
              }
            }
            // ── Daily Tracking, from the card ──
            if (level !== 'sales') {
              await showTab(page, 'info');
              await page.evaluate(() => {
                const b = [...document.querySelectorAll('button')].find(x => /openDailyView\('jm1'\)/.test(x.getAttribute('onclick') || ''));
                if (b) b.click(); else openDailyView('jm1');
              });
              await page.waitForSelector('#daily-fullscreen', { state: 'visible', timeout: 10000 });
              await sleep(300);
              const t = await textAndTitles(page, '#daily-fullscreen');
              const html = await page.evaluate(() => document.getElementById('daily-fullscreen').innerHTML);
              if (money) assert('daily: rates and costs on screen (control)', norm(t).includes(S.labor) && norm(html).includes(S.pay));
              else {
                assert('daily: no rate or cost drawn', hiddenIn(html).length === 0, hiddenIn(html));
                assert('daily: no dollar figure in its text or titles', dollars(t).length === 0, dollars(t));
              }
              if (level === 'level2') {
                // An edit redraws the row's cells and the totals in place.
                const hrs = page.locator('#daily-fullscreen tbody [data-f="labor_hours"]').first();
                await hrs.fill('9'); await hrs.press('Tab');
                const qty = page.locator('#daily-fullscreen tbody [data-f="quantity"]').first();
                await qty.fill('6'); await qty.press('Tab');
                await sleep(400);
                const t2 = await textAndTitles(page, '#daily-fullscreen');
                assert('daily (level 2): editing hours and quantity raises no error', errors.length === 0, errors.join(' | '));
                assert('  and puts no dollar figure in the row or the totals', dollars(t2).length === 0, dollars(t2));
                const lh = await page.evaluate(() => (document.getElementById('dft-lhrs') || {}).textContent || '');
                assert('  the labor-hours total follows the edit', /9/.test(lh), lh);
                // Units typed on an entry with no material price behind them
                // (the edit stores a material cost of 0): "No price on file".
                // On an unpriced entry, and on one just added.
                const chipAfterUnits = async i => {
                  const u = page.locator(`#daily-fullscreen tbody input[data-f="units_purchased"][data-i="${i}"]`);
                  await u.fill('7'); await u.press('Tab');
                  await sleep(300);
                  return page.evaluate(i => {
                    const el = document.querySelector(`#daily-fullscreen tbody input[data-f="units_purchased"][data-i="${i}"]`);
                    const tr = el && el.closest('tr');
                    const np = tr && tr.querySelector('.dr-np[data-np="material"]');
                    const row = getProj('jm1').dailyRows[i];
                    return { chip: !!(np && /No price on file/.test(np.textContent)), cost: row && row.material_cost, units: row && row.units_purchased };
                  }, i);
                };
                const unpricedAt = await page.evaluate(today => {
                  const p = getProj('jm1');
                  p.dailyRows.push(Object.assign(defaultDailyRow(), { id: 'np-unpriced', _projectId: 'jm1', date: today,
                    field_type: 'Material', material: 'Sand', units_purchased: '', unit_cost: '', material_cost: '' }));
                  renderDailyTable('jm1');
                  return p.dailyRows.length - 1;
                }, TODAY);
                const unpriced = await chipAfterUnits(unpricedAt);
                assert('daily (level 2): units typed on an entry with no material price show "No price on file"',
                  unpriced.chip && unpriced.units === '7' && !(parseFloat(unpriced.cost) > 0), JSON.stringify(unpriced));
                const addedAt = await page.evaluate(() => { addDailyRow('jm1'); return getProj('jm1').dailyRows.length - 1; });
                const added = await chipAfterUnits(addedAt);
                assert('  and on an entry just added', added.chip && added.units === '7', JSON.stringify(added));
                assert('  with no dollar figure', dollars(await textAndTitles(page, '#daily-fullscreen')).length === 0);
              }
              const csv = await download(page, () => page.click('#daily-fs-export'));
              if (money) assert('daily CSV: rates and costs (control)', norm(csv).includes(S.pay));
              else assert('daily CSV: cost-free', hiddenIn(csv).length === 0 && !/Rate|Labor Cost|Total Cost/.test(csv.split('\n')[0]), csv.slice(0, 200));
              await page.evaluate(() => closeDailyView());
            }

            // ── Job Summary, printed and emailed ──
            if (level !== 'sales') {
              await page.evaluate(() => {
                const b = [...document.querySelectorAll('button')].find(x => /openJobSummaryModal\('jm1'\)/.test(x.getAttribute('onclick') || ''));
                if (b) b.click(); else openJobSummaryModal('jm1');
              });
              await page.waitForSelector('#job-summary-modal', { state: 'visible', timeout: 5000 });
              await page.evaluate(() => { window.__reports.length = 0; });
              await page.click('#job-summary-modal button[onclick="jobSummaryPrint()"]');
              await page.waitForFunction(() => window.__reports.length > 0, null, { timeout: 15000 }).catch(() => {});
              const printed = await page.evaluate(() => window.__reports.join(''));
              await page.evaluate(() => { window.__reports.length = 0; openJobSummaryModal('jm1'); });
              await page.click('#job-summary-modal button[onclick="jobSummaryEmail()"]');
              await page.waitForFunction(() => window.__reports.length > 0, null, { timeout: 15000 }).catch(() => {});
              const emailed = await page.evaluate(() => window.__reports.join(''));
              assert('Job Summary: printed and emailed', printed.includes('Hollow Creek Field') && emailed.includes('Hollow Creek Field'));
              for (const [what, h] of [['printed', printed], ['emailed', emailed]]) {
                const body = h.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ');
                if (money) assert(`Job Summary ${what}: bid and actual cost (control)`, norm(h).includes(S.bidUC) && norm(h).includes(pg.dayMin ? S.totalMin : S.total));
                else {
                  assert(`Job Summary ${what}: no bid, rate or cost`, hiddenIn(h).length === 0, hiddenIn(h));
                  const bad = notAllowed(body, [S.contract, S.invoice, S.poUC, '444.66', '0']);
                  assert(`Job Summary ${what}: no dollar figure but contract, invoices and purchase orders`, bad.length === 0, bad);
                }
              }
            }

            // ── Header: Daily Summary and the Sign-In Sheet ──
            {
              const hdr = await page.evaluate(() => document.getElementById('header-actions').innerText);
              if (money) assert('header: Daily Summary (control)', /Daily Summary/.test(hdr));
              else assert('header: no Daily Summary', !/Daily Summary/.test(hdr), hdr);
              await page.evaluate(() => { window.__reports.length = 0; openCrewSignInOverlay(); });
              await page.waitForSelector('#crew-signin-overlay', { timeout: 5000 });
              await sleep(120);   // the overlay focuses its date box first
              await page.fill('#csi-date', TODAY);
              await page.click('#crew-signin-overlay .btn-green');
              await page.waitForFunction(() => window.__reports.length > 0, null, { timeout: 10000 }).catch(() => {});
              const sign = await page.evaluate(() => window.__reports.join(''));
              assert('Sign-In Sheet: drawn', sign.includes('Alex Test'));
              const body = sign.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ');
              if (money) assert('Sign-In Sheet: labor $ (control)', norm(body).includes(S.labor));
              else assert('Sign-In Sheet: no dollar figure', dollars(body).length === 0 && hiddenIn(sign).length === 0, dollars(body));
            }

            // ── Production Rate (Turf; level 2 and 3 have the button) ──
            if (pg.key === 'T' && (level === 'level2' || level === 'level3')) {
              await showTab(page, 'info');
              await page.evaluate(() => {
                const b = [...document.querySelectorAll('button')].find(x => /openProductionRateView\('jm1'\)/.test(x.getAttribute('onclick') || ''));
                if (b) b.click(); else openProductionRateView('jm1');
              });
              await page.waitForFunction(() => { const b = document.getElementById('prod-fs-body'); return b && b.querySelector('table'); }, null, { timeout: 10000 });
              // Every group, open or folded: the text the view holds.
              const t = await page.evaluate(() => { const b = document.getElementById('prod-fs-body');
                return b.textContent + '\n' + [...b.querySelectorAll('[title]')].map(n => n.getAttribute('title')).join('\n'); });
              if (money) assert('production rate: the cost card and unit costs (control)', /Reduce Unit Cost/.test(t) && dollars(t).length > 0, t.slice(0, 300));
              else {
                assert('production rate: no cost card', !/Reduce Unit Cost|Final Push/.test(t));
                assert('production rate: no unit cost', dollars(t).length === 0 && hiddenIn(t).length === 0, dollars(t));
              }
              await page.evaluate(() => { if (typeof closeProductionRateView === 'function') closeProductionRateView(); });
            }

            // ── Paving and Kiewit: the level 2 Home and the Analytics menu ──
            if (pg.key !== 'T' && level === 'level2') {
              await showTab(page, 'home');
              const t = await textAndTitles(page, '#home-content');
              assert('Home (level 2): the job is listed', /Hollow Creek Field/.test(t || ''));
              assert('Home (level 2): no bid, cost or profit', hiddenIn(t).length === 0 && !norm(t).includes('4322'), hiddenIn(t));
              const bad = notAllowed(t, [S.contract, '913', '1413', '1413.29', '913.29', '500', '0']);
              assert('Home (level 2): no dollar figure but contract value', bad.length === 0, bad);
              // The Status Breakdown, counted, and the Activity Log without a cost.
              const lite = await page.evaluate(() => {
                const home = document.getElementById('home-content');
                const legend = home.querySelector('.status-legend');
                const acts = [...home.querySelectorAll('.activity-row')];
                return { legend: legend && legend.offsetParent !== null ? legend.textContent.replace(/\s+/g, ' ') : null,
                  acts: acts.filter(a => a.offsetParent !== null).map(a => a.textContent.replace(/\s+/g, ' ').trim()),
                  cost: !!home.querySelector('.activity-cost') };
              });
              assert('Home (level 2): the Status Breakdown, counted', !!lite.legend && /Active — 1\b/.test(lite.legend) && /Complete — 1\b/.test(lite.legend), lite.legend);
              assert('Home (level 2): the Activity Log, its entries without a cost',
                lite.acts.some(a => /Hollow Creek Field/.test(a) && /Alex Test/.test(a)) && !lite.cost && lite.acts.every(a => !/\$/.test(a)), JSON.stringify(lite));
              if (phone) {
                const mob = await textAndTitles(page, '#mob-proj-cards');
                assert('phone cards (level 2): no Bid, Actual or Remaining', mob !== null && dollars(mob).length === 0 && !/Remaining/.test(mob), mob);
              }
            }
            if (pg.key !== 'T' && (level === 'level2' || level === 'level1')) {
              const shown = await page.evaluate(() => ['equip', 'labor', 'scale', 'subcode', 'customrpt', 'financials']
                .filter(t => { const el = document.getElementById('analytics-item-' + t); return el && getComputedStyle(el).display !== 'none'; }));
              assert('analytics: Equipment Utilization and Custom Reporting only', JSON.stringify(shown) === '["equip","customrpt"]', JSON.stringify(shown));
              const drawn = await page.evaluate(() => {
                const el = document.getElementById('labor-content');
                const before = el ? el.innerHTML : '';
                analyticsSwitchTab('labor');
                return (el ? el.innerHTML : '') !== before;
              });
              assert('  a direct call for Labor Analytics draws nothing', drawn === false);
              await page.evaluate(() => analyticsSwitchTab('equip'));
              await sleep(500);
              const eu = await textAndTitles(page, '#equip-content');
              const rec = await textAndTitles(page, '#equip-recovery');
              assert('equipment utilization: hours, no dollar figure', /Loader 1/.test(eu || '') && dollars(eu).length === 0, dollars(eu || ''));
              assert('  and the cost-recovery panel is hours and utilization only', /Loader 1/.test(rec || '') && dollars(rec).length === 0
                && !/Below break-even|Short by/.test(rec), rec);
            }

            // ── Trucking as sales ──
            if (level === 'sales') {
              await showTab(page, 'trucking');
              const html = await page.evaluate(() => document.getElementById('trucking-root').innerHTML);
              const t = await textAndTitles(page, '#trucking-root');
              assert('trucking (sales): the entry is listed', /TR-1/.test(html));
              assert('trucking (sales): no truck rate or total', !norm(html).includes(S.truckRate) && dollars(t).length === 0, dollars(t));
              const csv = await download(page, () => page.evaluate(() => exportTRCSV()));
              assert('trucking CSV (sales): no Rate or Total', !norm(csv).includes(S.truckRate) && !/Rate|Total/.test(csv.split('\n')[0]), csv.slice(0, 200));
            } else if (level === 'level2' || level === 'level1') {
              await showTab(page, 'trucking');
              const html = await page.evaluate(() => document.getElementById('trucking-root').innerHTML);
              assert('trucking: the truck rate and total stay at levels 1 and 2', norm(html).includes(S.truckRate) && norm(html).includes('155.42'));
            }
            // ── The Schedule: level 1 reads it, level 2 and up mark lines complete ──
            {
              const canEdit = level === 'level2' || level === 'level3';
              // Paving has a Schedule tab; Turf and Kiewit a Schedules menu
              // holding the Schedule and the Construction Schedule.
              const st = await page.evaluate(() => {
                const shown = el => !!el && getComputedStyle(el).display !== 'none' && el.style.display !== 'none';
                const b = document.querySelector('.tab-btn[data-tab="schedule"]');
                const wrap = document.querySelector('.schedules-dropdown-wrap');
                const item = id => document.getElementById('schedules-item-' + id);
                return { schedule: b ? shown(b) : shown(wrap) && shown(item('schedule')),
                         construction: !!item('construction') && shown(wrap) && shown(item('construction')) };
              });
              if (level === 'level1') {
                assert('schedule (level 1): the tab is shown', st.schedule, JSON.stringify(st));
                assert('  and no Construction Schedule', !st.construction, JSON.stringify(st));
              }
              await page.evaluate(() => {
                if (typeof schedulesSwitchTab === 'function' && document.getElementById('schedules-item-schedule')) schedulesSwitchTab('schedule');
                else { const b = document.querySelector('.tab-btn[data-tab="schedule"]'); if (b) b.click(); }
              });
              await sleep(250);
              await page.evaluate(async () => {
                const sel = document.getElementById('sched-proj-select');
                sel.innerHTML = '<option value="jm1">job</option>'; sel.value = 'jm1';
                await renderScheduleTab();
              });
              await sleep(250);
              const sc = await page.evaluate(() => ({
                marks: [...document.querySelectorAll('#sched-body button')].filter(b => /Mark Complete/.test(b.textContent)).length,
                line: /Excavation|100/.test((document.getElementById('sched-body') || {}).textContent || ''),
                pp: (() => { const b = document.getElementById('sched-pp-btn'); return !!b && getComputedStyle(b).display !== 'none'; })(),
              }));
              assert('schedule: the job\'s line is drawn', sc.line);
              if (!canEdit) {
                assert('schedule (view only): no Mark Complete and no Projection Planner', sc.marks === 0 && !sc.pp, JSON.stringify(sc));
              } else {
                assert('schedule: Mark Complete and the Projection Planner (control)', sc.marks > 0 && sc.pp, JSON.stringify(sc));
                puts.length = 0;
                await page.evaluate(() => [...document.querySelectorAll('#sched-body button')].find(b => /Mark Complete/.test(b.textContent)).click());
                for (let i = 0; i < 30 && !puts.some(x => /project_jm1/.test(x.path)); i++) await sleep(100);
                const put = puts.find(x => /project_jm1/.test(x.path));
                assert(`schedule: Mark Complete saves the job${money ? ' (control: no costFree)' : ' with costFree'}`,
                  put && put.body && put.body.value && (money ? put.body.costFree === undefined : put.body.costFree === true),
                  JSON.stringify(puts.map(x => x.path + ' ' + JSON.stringify(x.body && x.body.costFree))));
              }
            }

            // ── Turf level 2: the bid without its money ──
            if (pg.key === 'T' && level === 'level2' && !phone) {
              await showTab(page, 'info');
              await page.evaluate(() => {
                const b = [...document.querySelectorAll('button')].find(x => /openBidView\('jm1'\)/.test(x.getAttribute('onclick') || ''));
                if (b) b.click(); else openBidView('jm1');
              });
              await page.waitForSelector('#bid-fullscreen', { state: 'visible', timeout: 10000 });
              await sleep(400);
              const bv = await page.evaluate(() => {
                const fs = document.getElementById('bid-fullscreen');
                const row = fs.querySelector('tbody tr.bid-group-child:not(.bid-group-total)');
                return { th: fs.querySelectorAll('thead th').length, td: row ? row.children.length : 0,
                         uc: !!fs.querySelector('td.bid-uc'), html: fs.innerHTML,
                         del: row ? !!row.querySelector('.del-btn') : null, codesTip: row ? !!row.querySelector('td[title]') : null };
              });
              assert('bid view (level 2): the line read priced is locked (no remove, its codes kept)', bv.del === false && bv.codesTip === true, JSON.stringify([bv.del, bv.codesTip]));
              const t = await textAndTitles(page, '#bid-fullscreen');
              assert('bid view (level 2): twelve columns, no Unit Cost box', bv.th === 12 && bv.td === 12 && !bv.uc, JSON.stringify([bv.th, bv.td, bv.uc]));
              assert('bid view (level 2): no bid, cost or rate figure', hiddenIn(bv.html).length === 0, hiddenIn(bv.html));
              assert('bid view (level 2): no dollar figure but the contract value', notAllowed(t, [S.contract]).length === 0, notAllowed(t, [S.contract]));
              await page.evaluate(() => closeBidView());
            }

            assert('no page error', errors.length === 0, errors.slice(0, 3).join(' | '));
          } catch (e) {
            assert('the walk-through finished', false, e.message);
          }
          await ctx.close();
        }
      }
    }

    // ── The out-of-date banner (advisory: it blocks nothing) ──
    for (const pg of PAGES) {
      console.log(`\n[${pg.file} — the out-of-date banner]`);
      const rev = Number((fs.readFileSync(path.join(ROOT, pg.file), 'utf8').match(/const FCT_PAGE_REV = '(\d+)'/) || [])[1]);
      for (const [minRev, want] of [[rev, false], [rev + 1, true]]) {
        const { ctx, page, errors } = await openPage(pg, 'level2', { width: 1400, height: 900 }, { minRev });
        try {
          // A page with the job saves' message list (G1b) shows it there, a
          // line of its own (key page-rev); the others in the save banner.
          const b = await page.evaluate(() => {
            const line = document.querySelector('#job-notices .job-notice[data-key="page-rev"] .job-notice-msg');
            if (line) return { shown: true, msg: line.textContent };
            const el = document.getElementById('save-error-banner');
            return { shown: !!el && getComputedStyle(el).display !== 'none', msg: (document.getElementById('save-error-msg') || {}).textContent || '' };
          });
          if (want) assert(`the job index names build ${minRev}: "out of date, reload" is shown`, b.shown && /This page is out of date\. Reload the page/.test(b.msg), JSON.stringify(b));
          else assert(`the job index names build ${minRev} (this page's): no banner`, !b.shown, JSON.stringify(b));
          assert('  and the jobs still load', await page.evaluate(() => projectsList.some(p => p.id === 'jm1')));
          assert('  no page error', errors.length === 0, errors.slice(0, 3).join(' | '));
        } catch (e) {
          assert('the banner check finished', false, e.message);
        }
        await ctx.close();
      }
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(err => { console.error(err); process.exit(1); });
