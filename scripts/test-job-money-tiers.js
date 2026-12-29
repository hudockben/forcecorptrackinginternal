#!/usr/bin/env node
'use strict';
/**
 * What a job costs is for level 3 and admin: the division pages, booted.
 *
 * Run: node scripts/test-job-money-tiers.js
 *
 * Level 1 and level 2 see what their job-page tabs show and nothing of what a
 * job costs: no bid budgets, unit costs, pay or equipment rates, the cost of
 * daily entries, projected cost or profit. Contract value, invoices,
 * retention and purchase-order money stay where they are, and so do truck
 * rates on the Trucking tab (sales sees none of them). Level 3 and admin see
 * exactly what they saw before.
 *
 * Each page (Turf, Paving, Kiewit Pinetree and the generated Kiewit Mansio)
 * is booted in a real DOM at admin, level 3, level 2, level 1 and, on Turf
 * and Paving, sales. One job is put in its list with sentinel figures — every
 * one below 1000 with cents no other figure has, and the text is read with
 * its thousands commas taken out:
 *
 *   bid unit cost 432.17 · pay rate 87.53 · equipment rate 133.71 ·
 *   material unit cost 61.29 · contract 913.29 · invoice 345.67 ·
 *   PO unit cost 222.33 · truck rate 77.71
 *
 * and, from 10 units on the line and one daily row of 8 labor hours, 3
 * equipment hours and 5 units of material: line budget 4321.70, labor 700.24,
 * equipment 401.13, material 306.45, total 1407.82. Kiewit Pinetree and Mansio
 * charge a machine at least 4 hours a day, so there the 3 hours are charged
 * 4: equipment 534.84, total 1541.53.
 *
 * Each place the page draws is then read for those figures and, below level
 * 3, for any dollar amount the level is not shown (/\$\s?-?\d/ over the text
 * and title attributes, every amount found checked against the few the level
 * keeps).
 */

const fs   = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = (...p) => path.resolve(__dirname, '..', ...p);

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail ? '\n      ' + String(detail).slice(0, 600) : ''}`); }
}

// ── Sentinels ───────────────────────────────────────────────────────────────
const S = {
  bidUC: '432.17', pay: '87.53', equipRate: '133.71', matUC: '61.29',
  contract: '913.29', invoice: '345.67', poUC: '222.33', truckRate: '77.71',
  lineBudget: '4321.70', labor: '700.24', equip: '401.13', material: '306.45', total: '1407.82',
  // Kiewit's 4-hour minimum: the 3 hours charged 4.
  equipMin: '534.84', totalMin: '1541.53',
};
// Figures no level below 3 is shown, anywhere.
const HIDDEN = [S.bidUC, S.pay, S.equipRate, S.matUC, S.lineBudget, S.labor, S.equip, S.material, S.total, S.equipMin, S.totalMin];
const norm = s => String(s || '').replace(/,/g, '');
const hiddenIn = s => HIDDEN.filter(x => norm(s).includes(x));
// Every dollar amount in a container's text and its title attributes.
function dollarAmounts(el) {
  const texts = [el.textContent || ''];
  el.querySelectorAll('[title]').forEach(n => texts.push(n.getAttribute('title')));
  if (el.getAttribute && el.getAttribute('title')) texts.push(el.getAttribute('title'));
  const out = [];
  texts.forEach(t => { for (const m of norm(t).matchAll(/\$\s?(-?\d+(?:\.\d+)?)/g)) out.push(m[1]); });
  return out;
}
// The amounts a level below 3 may see in a container, and nothing else.
function onlyAllowed(el, allowed) {
  const ok = new Set(allowed.flatMap(a => [a, String(Number(a)), Number(a).toFixed(2)]));
  return dollarAmounts(el).filter(a => !ok.has(a) && !ok.has(String(Number(a))));
}

const PAGES = [
  { file: 'tracker.html',         key: 'T', division: 'turf',   levels: ['admin', 'level3', 'level2', 'level1', 'sales'] },
  { file: 'paving.html',          key: 'P', division: 'paving', levels: ['admin', 'level3', 'level2', 'level1', 'sales'] },
  { file: 'kiewit-pinetree.html', key: 'K', division: 'kiewit', levels: ['admin', 'level3', 'level2', 'level1'], dayMin: true },
  { file: 'kiewit-mansio.html',   key: 'M', division: 'mansio', levels: ['admin', 'level3', 'level2', 'level1'], dayMin: true },
];

// The cost-recovery panel's report, as the server gives it with costs.
const EU_REPORT = division => ({
  ok: true, year: 2026, years: [2026], today: '2026-12-18', hoursPerDay: 8, costs: true, focus: division,
  labels: { [division]: 'Here' }, registerCount: 1,
  period: { started: true, complete: false, to: '2026-12-18', workDays: 240, yearWorkDays: 250 },
  fleet: { machines: 1, used: 1, idle: 0, hours: 3, availableHours: 1920, utilization: 0.0016, costed: 1,
           costToDate: 512.39, annualCost: 618.47, earned: 401.13, recovery: 0.78, belowBreakEven: 1, shortfall: 111.26 },
  machines: [{ name: 'Loader 1', onRegister: true, byDivision: { [division]: 3 }, hours: 3, utilization: 0.0016,
               breakEvenToDate: 3.83, breakEvenYear: 4.62, recovery: 0.78, shortfall: 111.26, rate: 133.71,
               annualCost: 618.47, costToDate: 512.39, earned: 401.13, state: 'short', status: 'Active' }],
});

function boot(page, level) {
  const html = fs.readFileSync(root(page.file), 'utf8');
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => {
    if (/Not implemented: (navigation|window\.open|HTMLCanvasElement)/i.test(e.message || '')) return;
    errors.push(e.message);
  });
  const user = {
    userId: 9, username: 'tester', companyCode: 'FCT', role: level === 'sales' ? 'level1' : level, isPlatformAdmin: false,
    divisionRoles: { [page.division]: level }, allowedDivisions: [page.division],
  };
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'https://datawatch.app/' + page.file,
    virtualConsole: vc,
    beforeParse(w) {
      w.localStorage.setItem('fct_token', 'harness');
      w.localStorage.setItem('fct_user', JSON.stringify(user));
      w.localStorage.setItem('fct_division', page.division);
      w.fetch = url => {
        const body = /\/api\/equipment-utilization/.test(String(url))
          ? EU_REPORT(page.division)
          : { ok: true, value: null, user: null, employees: [], jobs: [], entries: [], rows: [], groups: [] };
        return Promise.resolve({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(body)), text: async () => '' });
      };
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      w.scrollTo = () => {};
      w.alert = () => {}; w.confirm = () => true; w.prompt = () => null;
      w.HTMLCanvasElement.prototype.getContext = () => null;
      // The Auto Reports runner (auto-report.js, loaded beside the page):
      // only what the page registers is kept, to run its builders directly.
      w.__arReg = {};
      w.dwAutoReport = {
        register(type, fn) { w.__arReg[type] = fn; }, ready() {}, jobs() {}, prefetch() { return null; },
        capture: async fn => { await fn(); return null; }, waitFor: async () => {},
      };
    },
  });
  openErrors = errors;
  return { dom, errors };
}
const settle = ms => new Promise(res => setTimeout(res, ms));
// A promise the page lets fail lands here: counted against the page while it
// is open, and ignored once it has been closed (a read still in flight then
// finds no document).
let openErrors = null;
process.on('unhandledRejection', e => { if (openErrors) openErrors.push('unhandled: ' + ((e && e.message) || e)); });

// One job, its purchase order and a trucking entry, with the sentinels.
function fixture() {
  return {
    project: {
      id: 'jm1', 'project-name': 'Hollow Creek Field', 'job-number': 'JM-101', client: 'Test Client', status: 'In Progress',
      'contract-amount': S.contract, 'start-date': '2026-03-01', 'end-date': '2027-03-01',
      invoices: [{ id: 'i1', date: '2026-11-02', amount: S.invoice, number: 'INV-1', note: '' }],
      bidItems: [{ id: 'b1', cost_code: '100', sub_code: '01', description: 'Excavation', unit: 'CY', quantity: '10', unit_cost: S.bidUC, status: 'Active' }],
      dailyRows: [{
        id: 'd1', date: '2026-12-10', field_type: 'Labor', employee: 'Alex Test', cost_code: '100', sub_code: '01', job_class: 'Operator',
        labor_hours: '8', rate: S.pay, equipment: 'Loader 1', equip_hours: '3', equip_unit_cost: S.equipRate,
        material: 'Stone', supplier: 'Rock Co', po_num: 'PO-9', units_purchased: '5', unit_cost: S.matUC, material_cost: S.material, quantity: '4',
      }],
    },
    po: {
      id: 'po1', po_number: 'PO-5', title: 'Aggregate', supplier: 'Rock Co', status: 'pending', date_created: '2026-11-01',
      project_id: 'jm1', cost_code: '100', sub_code: '01', lines: [{ id: 'L1', description: 'Stone', qty: '2', unit_cost: S.poUC }],
    },
    truck: {
      id: 'tr1', tr_number: 'TR-1', project_id: 'jm1', driver: 'Sam Driver', truck_type: 'Tri-axle', material_hauled: 'Stone',
      loads: '2', rate: S.truckRate, hours: '2', date: '2026-12-10', status: 'pending', notes: '',
    },
  };
}

(async () => {
  const results = {};   // page key → level → a summary compared across K and M

  for (const page of PAGES) {
    for (const level of page.levels) {
      console.log(`\n[${page.file} — ${level}]`);
      const { dom, errors } = boot(page, level);
      await settle(350);
      const w = dom.window, doc = w.document;
      const money = level === 'admin' || level === 'level3';
      // The job's equipment and total cost as this page charges them.
      const F = page.dayMin ? { ...S, equip: S.equipMin, total: S.totalMin } : S;
      const sum = {};
      results[page.key] = results[page.key] || {};
      results[page.key][level] = sum;

      // The page's own report paths write into a tab of their own
      // (report-tab.js) or a CSV download; both are caught here instead.
      w.__reports = []; w.__csv = [];
      w.dwReportTab = () => ({ fill(h) { w.__reports.push(String(h)); }, fail() {}, progress() {}, close() {}, closed: false });
      w.Blob = class { constructor(parts) { w.__csv.push((parts || []).join('')); } };
      w.URL.createObjectURL = () => 'blob:harness';
      w.URL.revokeObjectURL = () => {};
      w.HTMLAnchorElement.prototype.click = function () {};
      // The cost-recovery panel is a shared script the page loads beside it.
      w.eval(fs.readFileSync(root('equipment-cost.js'), 'utf8'));

      const fx = fixture();
      w.__fx = fx;
      w.eval(`projectsList = [window.__fx.project]; purchaseOrders = [window.__fx.po]; truckingEntries = [window.__fx.truck]; _poLoadOk = true;`);
      const p = w.eval('projectsList[0]');
      assert('boots without an error', errors.length === 0, errors.slice(0, 3).join(' | '));
      assert(`perm.canSeeJobCost is ${money}`, w.eval('perm.canSeeJobCost') === money);

      const frag = h => { const d = doc.createElement('div'); d.innerHTML = h; return d; };

      // ── The job card ──
      if (level !== 'sales') {
        const card = frag(w.eval('projectCardHTML(projectsList[0])'));
        const h = norm(card.innerHTML);
        sum.card = hiddenIn(card.innerHTML).join(',');
        if (money) {
          assert('card: Bid and Actual badges and Total Bid Cost are there (control)',
            h.includes(S.lineBudget) && h.includes(F.total), dollarAmounts(card).join(' '));
          assert('card: invoices by year carry their cost column (control)', /Cost/.test(card.querySelector('.inv-years') ? card.querySelector('.inv-years').textContent : ''));
        } else {
          assert('card: no bid budget, actual cost or profit', hiddenIn(card.innerHTML).length === 0, hiddenIn(card.innerHTML));
          assert('card: contract and invoice are still shown', h.includes(S.contract) && h.includes(S.invoice));
          // The contract badge rounds it to the dollar.
          assert('card: no dollar figure but the contract and invoices',
            onlyAllowed(card, [S.contract, '913', S.invoice]).length === 0, onlyAllowed(card, [S.contract, '913', S.invoice]));
          const yrs = card.querySelector('.inv-years');
          assert('card: invoices by year have no Cost column', yrs && !/Cost/.test(yrs.textContent), yrs && yrs.textContent);
        }
      }

      // ── Daily Tracking ──
      if (level !== 'sales') {
        w.eval(`openDailyView('jm1')`);
        const fsEl = doc.getElementById('daily-fullscreen');
        const table = fsEl.querySelector('table');
        const html = fsEl.innerHTML;
        sum.daily = hiddenIn(html).join(',');
        // Every row of the head adds up to the columns the body draws.
        const headRows = [...table.querySelectorAll('thead tr')];
        const width = tr => [...tr.children].reduce((s, c) => s + (parseInt(c.getAttribute('colspan'), 10) || 1), 0);
        const bodyRow = table.querySelector('tbody tr');
        const widths = headRows.map(width).concat(bodyRow ? [width(bodyRow)] : []);
        const foot = table.querySelector('tfoot tr');
        if (foot) widths.push(width(foot));
        assert('daily: head, body and totals rows are the same width (control)',
          widths.length > 1 && widths.every(x => x === widths[0]), widths.join(' / '));
        sum.dailyWidth = widths[0];
        if (money) {
          assert('daily: rates and costs are drawn (control)',
            [S.pay, S.equipRate, S.matUC, S.labor, F.equip, F.total].every(x => norm(html).includes(x)), hiddenIn(html));
          assert('daily: the PV Preview and Manage Lists are there (control)',
            !!doc.getElementById('pv-toggle') && !!fsEl.querySelector('button[onclick="openModal()"]'));
        } else {
          assert('daily: no rate, unit cost or cost of an entry anywhere in it', hiddenIn(html).length === 0, hiddenIn(html));
          assert('daily: no dollar figure in its text or titles', dollarAmounts(fsEl).length === 0, dollarAmounts(fsEl));
          assert('daily: no rate or unit-cost inputs', !fsEl.querySelector('[data-f="rate"],[data-f="equip_unit_cost"],[data-f="unit_cost"]'));
          assert('daily: the PV Preview and Manage Lists are gone',
            !doc.getElementById('pv-toggle') && !fsEl.querySelector('button[onclick="openModal()"]'));
          // An edit redraws the row's cells and the totals in place; with no
          // cost cell drawn that must neither throw nor put a figure back.
          const hrs = fsEl.querySelector('tbody tr [data-f="labor_hours"]');
          let threw = null;
          try {
            if (hrs) { hrs.value = '9'; hrs.dispatchEvent(new w.Event('input', { bubbles: true })); hrs.dispatchEvent(new w.Event('change', { bubbles: true })); }
            w.eval(`renderDailyCalcCells('jm1', 0); renderDailyTotals('jm1')`);
          } catch (e) { threw = e.message; }
          assert('daily: an edit and a redraw of the cells and totals do not throw', threw === null && errors.length === 0, threw || errors[0]);
          assert('  and put no dollar figure back', dollarAmounts(fsEl).length === 0, dollarAmounts(fsEl));
          // "No price on file": hours with a blank rate get the chip, a haul
          // row's 0 and a plain 0 do not, and the chip carries no figure.
          w.eval(`projectsList[0].dailyRows.push(
            { id: 'd2', date: '2026-12-11', field_type: 'Labor', employee: 'Blank Rate', cost_code: '100', sub_code: '01', labor_hours: '4', rate: '' },
            { id: 'd3', date: '2026-12-11', field_type: 'Haul — Stone', employee: 'Hal Haul', cost_code: '100', sub_code: '01', labor_hours: '4', rate: '0', equip_hours: '2', equip_unit_cost: '0' },
            { id: 'd4', date: '2026-12-11', field_type: 'Labor', employee: 'Zero Rate', cost_code: '100', sub_code: '01', labor_hours: '4', rate: '0' },
            { id: 'd5', date: '2026-12-11', field_type: 'Material', material: 'Sand', cost_code: '100', sub_code: '01', units_purchased: '7', unit_cost: '', material_cost: '0' },
            { id: 'd6', date: '2026-12-11', field_type: 'Material', material: 'Sand', cost_code: '100', sub_code: '01', units_purchased: '7', unit_cost: '', material_cost: '${S.material}' });
            renderDailyTable('jm1');`);
          // A row is found by its index in the job's rows (data-i).
          const rowOf = id => { const el = fsEl.querySelector(`tbody [data-f="date"][data-i="${{ d1: 0, d2: 1, d3: 2, d4: 3, d5: 4, d6: 5 }[id]}"]`); return el && el.closest('tr'); };
          const chip = id => { const tr = rowOf(id); return tr ? tr.querySelectorAll('.dr-noprice').length : -1; };
          assert('daily: "No price on file" on hours with a blank rate', chip('d2') === 1, chip('d2'));
          assert('  not on a haul row whose rate is 0', chip('d3') === 0, chip('d3'));
          assert('  not on a row whose rate is 0', chip('d4') === 0, chip('d4'));
          assert('  not on a priced row', chip('d1') === 0, chip('d1'));
          // Units typed with no price store a material cost of 0: still none.
          assert('  on units with no material price, their material cost 0 (what typing them stores)', chip('d5') === 1, chip('d5'));
          assert('  not on units whose material cost came in with them', chip('d6') === 0, chip('d6'));
          const chips = [...fsEl.querySelectorAll('.dr-noprice')];
          assert('  and the chip names no figure', chips.length > 0 && chips.every(c => !/\$|\d\.\d/.test(c.textContent + c.getAttribute('title'))),
            chips.map(c => c.textContent + ' / ' + c.getAttribute('title')).join(' | '));
          w.eval(`projectsList[0].dailyRows.splice(1); renderDailyTable('jm1');`);
        }
        // The CSV.
        w.__csv.length = 0;
        let csv = '';
        w.downloadCSV = text => { csv = String(text); };
        w.eval(`exportDailyCSV('jm1')`);
        csv = csv || w.__csv.join('');
        if (money) assert('daily CSV: rates and costs (control)', [S.pay, S.labor, F.total].every(x => norm(csv).includes(x)), csv.slice(0, 300));
        else {
          const head = csv.split('\n')[0].split(',');
          const moneyCols = ['Rate', 'Labor Cost', 'Equip Unit Cost', 'Equip Total Cost', 'Unit Cost', 'Material Cost', 'Total Cost'];
          assert('daily CSV: written, cost-free', csv.length > 0 && hiddenIn(csv).length === 0 && !head.some(h => moneyCols.includes(h)), csv.slice(0, 300));
          assert('  hours and quantity still in it', head.includes('Labor Hours') && head.includes('Equip Hours') && head.includes('Quantity') && /Loader 1/.test(csv));
        }
        w.eval(`closeDailyView && closeDailyView()`);
      }

      // ── Header actions and the reports it opens ──
      {
        const hdr = doc.getElementById('header-actions').innerHTML;
        if (money) assert('header: Daily Summary (control)', /Daily Summary/.test(hdr));
        else assert('header: no Daily Summary', !/Daily Summary/.test(hdr), hdr.slice(0, 200));
        assert('header: the Sign-In Sheet stays', /Sign-In/.test(hdr));
        const ds = w.eval(`exportDailySummaryPDF('all', '2026-12-10', '2026-12-10', { returnHtml: true })`);
        const dsHtml = ds && (ds.html || ds);
        if (money) assert('Daily Summary builds with costs (control)', typeof dsHtml === 'string' && norm(dsHtml).includes(F.total));
        else assert('Daily Summary is not built', !dsHtml);
        w.__reports.length = 0;
        w.eval(`exportCrewSignInPDF('2026-12-10')`);
        const sign = w.__reports.join('');
        assert('Sign-In Sheet is drawn', sign.includes('Alex Test'), sign.slice(0, 200));
        if (money) assert('Sign-In Sheet carries labor $ (control)', norm(sign).includes(S.labor));
        else {
          const el = frag(sign.replace(/<script[\s\S]*?<\/script>/g, ''));
          assert('Sign-In Sheet: hours only, no dollar figure', hiddenIn(sign).length === 0 && dollarAmounts(el).length === 0, dollarAmounts(el));
        }
      }

      // ── Job Summary ──
      if (level !== 'sales') {
        let built = null, threw = null;
        try { built = await w.eval(`exportJobSummary('jm1', { returnHtml: true })`); } catch (e) { threw = e.message; }
        const js = built && built.html || '';
        assert('Job Summary builds', !threw && js.length > 0, threw);
        sum.jobSummary = hiddenIn(js).join(',');
        if (money) assert('Job Summary: bid and actual cost (control)', [S.bidUC, F.total].every(x => norm(js).includes(x)));
        else {
          const el = frag(js.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ''));
          assert('Job Summary: no bid, rate or cost figure', hiddenIn(js).length === 0, hiddenIn(js));
          assert('Job Summary: the contract is there', norm(js).includes(S.contract));
          const bad = onlyAllowed(el, [S.contract, S.invoice, S.poUC, '444.66', '0']);
          assert('Job Summary: no dollar figure but contract, invoices and purchase orders', bad.length === 0, bad);
        }
      }

      // ── Schedule detail ──
      {
        const sched = w.eval(`renderScheduleProjectDetail(projectsList[0])`);
        assert('schedule: the job\'s line is drawn', /Excavation|100/.test(frag(sched).textContent));
        if (money) assert('schedule: "$ est. cost" (control)', /\$[\d,.]+ est\. cost/.test(frag(sched).textContent));
        else assert('schedule: no cost figure', !/est\. cost/.test(sched) && hiddenIn(sched).length === 0 && dollarAmounts(frag(sched)).length === 0, dollarAmounts(frag(sched)));
      }

      // ── Production Rate (Turf; Paving and Kiewit keep it at level 3) ──
      if (page.key === 'T' && level !== 'sales') {
        w.eval(`renderProductionRateView('jm1')`);
        const body = doc.getElementById('prod-fs-body');
        assert('production rate: drawn', /100/.test(body.textContent) && body.querySelector('table'));
        if (money) assert('production rate: unit costs (control)', dollarAmounts(body).length > 0);
        else assert('production rate: no unit cost or cost suggestion', dollarAmounts(body).length === 0 && hiddenIn(body.innerHTML).length === 0, dollarAmounts(body));
      }

      // ── The phone's project cards ──
      if (level !== 'sales') {
        w.eval(`renderMobileProjCards()`);
        const mob = doc.getElementById('mob-proj-cards');
        assert('phone cards: the job is listed', mob && /Hollow Creek Field/.test(mob.textContent));
        if (money) assert('phone cards: Bid, Actual and Remaining (control)', norm(mob.textContent).includes(S.lineBudget));
        else assert('phone cards: no Bid, Actual or Remaining', dollarAmounts(mob).length === 0 && !/Bid|Actual|Remaining/.test(mob.textContent), mob.textContent);
      }

      // ── Custom Reporting: customer-safe below level 3 ──
      assert(`custom reporting: canSeeCosts is ${money}`, w.eval(`_crEngineCfg().perm.canSeeCosts`) === money);

      // ── Home ──
      {
        const visible = w.eval(`!perm.visibleTabs || perm.visibleTabs.has('home')`);
        w.eval(`renderHomeTab()`);
        const home = doc.getElementById('home-content');
        if (page.key === 'T' && !money) {
          assert('Home (Turf): nothing drawn below level 3', home.children.length === 0 && home.textContent.trim() === '', home.innerHTML.slice(0, 120));
        } else if (!visible) {
          assert('Home: not drawn where the tab is not shown', home.children.length === 0 && home.textContent.trim() === '', home.innerHTML.slice(0, 120));
        } else if (money) {
          assert('Home: bid budget and actual (control)', norm(home.innerHTML).includes(S.lineBudget) || norm(home.innerHTML).includes('4322'));
        } else {
          assert('Home (level 2): drawn, with the job and its contract', home.textContent.includes('Hollow Creek Field') && norm(home.innerHTML).includes(S.contract));
          assert('Home (level 2): no bid, cost or profit', hiddenIn(home.innerHTML).length === 0 && !norm(home.innerHTML).includes('4322'), hiddenIn(home.innerHTML));
          const bad = onlyAllowed(home, [S.contract, '913', '0']);
          assert('Home (level 2): no dollar figure but contract value', bad.length === 0, bad);
          assert('Home (level 2): the deadlines board', !!doc.getElementById('dl-input') && !!doc.getElementById('deadline-posts'));
          assert('Home (level 2): no rubber inventory', !/bags in stock/i.test(home.textContent));
          // The bid lines' statuses, counted, and the latest daily entries
          // with their job, worker and hours but no cost (plan row 45); the
          // entry's hours are the 9 the daily edit above left.
          const legend = home.querySelector('.status-legend');
          assert('Home (level 2): the Status Breakdown, counted', /Status Breakdown/.test(home.textContent)
            && !!legend && /Active — 1\b/.test(legend.textContent) && /At Risk — 0\b/.test(legend.textContent), legend && legend.textContent);
          const acts = [...home.querySelectorAll('.activity-row')];
          assert('Home (level 2): the Activity Log, its entry without a cost', /Activity Log/.test(home.textContent)
            && acts.length === 1 && /Hollow Creek Field/.test(acts[0].textContent) && /Alex Test/.test(acts[0].textContent) && /\b9h\b/.test(acts[0].textContent)
            && !home.querySelector('.activity-cost') && !/\$/.test(acts[0].textContent), acts.map(a => a.textContent.replace(/\s+/g, ' ')).join(' | '));
        }
        sum.home = hiddenIn(home.innerHTML).join(',');
      }

      // ── Equipment Utilization (Paving and Kiewit) ──
      if (page.key !== 'T' && level !== 'sales') {
        w.eval(`renderEquipTable()`);
        await settle(60);
        const eu = doc.getElementById('equip-content');
        const rec = doc.getElementById('equip-recovery');
        assert('equipment: the hours are drawn', /3\.0/.test(eu.textContent) && /Loader 1/.test(eu.textContent), eu.textContent.slice(0, 200));
        assert('equipment: the cost-recovery panel is drawn', rec && /Loader 1/.test(rec.textContent), rec && rec.textContent.slice(0, 200));
        if (money) {
          assert('equipment: costs and rates (control)', norm(eu.textContent).includes(F.equip) && dollarAmounts(rec).length > 0);
        } else {
          assert('equipment: no cost, rate or cost per hour', dollarAmounts(eu).length === 0 && hiddenIn(eu.innerHTML).length === 0, dollarAmounts(eu));
          assert('equipment: the panel is hours and utilization only', dollarAmounts(rec).length === 0 && !/Below break-even|Recovery|Short by/.test(rec.textContent),
            rec.textContent.slice(0, 300));
          w.__csv.length = 0; let csv = '';
          w.downloadCSV = text => { csv = String(text); };
          w.eval(`exportEquipCSV()`);
          const head = csv.split('\n')[0].split(',');
          assert('equipment CSV: hours only', csv.length > 0 && hiddenIn(csv).length === 0 && head.includes('Total Hours')
            && !head.some(h => ['Avg Unit Cost', 'Min Rate', 'Max Rate', 'Total Cost', 'Cost/Hr', '% of Cost'].includes(h)), csv.slice(0, 200));
          w.__reports.length = 0;
          w.eval(`exportEquipPDF()`);
          const pdf = w.__reports.join('');
          assert('equipment PDF: hours only', pdf.length > 0 && hiddenIn(pdf).length === 0 && dollarAmounts(frag(pdf.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ''))).length === 0);
        }
      }

      // ── Analytics menu (Paving and Kiewit) ──
      if (page.key !== 'T' && (level === 'level2' || level === 'level1')) {
        const shown = ['equip', 'labor', 'scale', 'subcode', 'customrpt', 'financials']
          .filter(t => { const el = doc.getElementById('analytics-item-' + t); return el && el.style.display !== 'none'; });
        assert('analytics: Equipment Utilization and Custom Reporting only', JSON.stringify(shown) === '["equip","customrpt"]', JSON.stringify(shown));
        const before = (doc.getElementById('labor-content') || {}).innerHTML || '';
        w.eval(`analyticsSwitchTab('labor')`);
        const after = (doc.getElementById('labor-content') || {}).innerHTML || '';
        assert('  a direct call for Labor Analytics draws nothing', after === before, after.slice(0, 120));
      }

      // ── Trucking ──
      {
        w.eval(`renderTruckingTab()`);
        const tr = doc.getElementById('trucking-root');
        const h = norm(tr.innerHTML);
        w.__csv.length = 0;
        w.eval(`exportTRCSV()`);
        const csv = w.__csv.join('');
        if (level === 'sales') {
          assert('trucking (sales): no rate or total', !h.includes(S.truckRate) && !h.includes('155.42') && dollarAmounts(tr).length === 0, dollarAmounts(tr));
          assert('trucking CSV (sales): no Rate or Total', csv.length > 0 && !norm(csv).includes(S.truckRate) && !/Rate|Total/.test(csv.split('\n')[0]), csv.slice(0, 200));
          assert('trucking (sales): the entry is still listed', /Sam Driver|TR-1/.test(tr.innerHTML));
        } else {
          assert('trucking: rate and total', h.includes(S.truckRate) && h.includes('155.42'));
          assert('trucking CSV: rate and total', norm(csv).includes(S.truckRate) && /Rate/.test(csv));
        }
      }

      // ── Purchase orders and the orphan PO # notice ──
      {
        w.eval(`renderPOTab()`);
        const po = doc.getElementById('po-root');
        assert('purchase orders: the line unit cost at every level', norm(po.innerHTML).includes(S.poUC));
        const orphan = po.querySelector('.po-orphans');
        assert('purchase orders: the orphan PO # notice is drawn', !!orphan && /PO-9/.test(orphan.textContent), po.textContent.slice(0, 200));
        if (orphan) {
          if (money) assert('  with its material $ (control)', norm(orphan.textContent).includes(S.material));
          else assert('  as a count of job rows, without $', /1 job row/.test(orphan.textContent) && !/\$/.test(orphan.textContent), orphan.textContent);
          sum.orphan = /\$/.test(orphan.textContent);
        }
      }

      // ── Auto Reports ──
      if (level !== 'sales') {
        const key = { T: 'turf', P: 'paving', K: 'kiewit', M: 'mansio' }[page.key];
        const reg = w.__arReg;
        const run = async type => { try { await reg[type]({ start: '2026-12-10', end: '2026-12-10', projectId: 'jm1' }); return ''; } catch (e) { return e.message; } };
        assert('auto report: the builders are registered', typeof reg[key + '_daily_summary'] === 'function' && typeof reg[key + '_bid_items'] === 'function',
          Object.keys(reg).join(', '));
        if (typeof reg[key + '_daily_summary'] === 'function') {
          const ds = await run(key + '_daily_summary');
          const bi = await run(key + '_bid_items');
          if (money) assert('auto report: no level refusal at level 3 and admin (control)', !/needs level 3/.test(ds + bi), ds + ' / ' + bi);
          else {
            const where = { T: 'Turf', P: 'Paving', K: 'Kiewit Pinetree', M: 'Kiewit Mansio' }[page.key];
            assert(`auto report: the Daily Summary refuses below level 3, naming ${where}`, ds.includes('needs level 3 or admin in ' + where), ds);
            assert('auto report: the Bid Items report refuses below level 3', bi.includes('needs level 3 or admin in ' + where), bi);
          }
        }
      }

      // ── C3: the Schedule at level 1, view-only writes, costFree, the build ──
      {
        const canEdit = level !== 'level1' && level !== 'sales';
        const tabs = w.eval(`perm.visibleTabs ? [...perm.visibleTabs] : null`);
        if (level === 'level1') {
          assert('level 1: the Schedule tab, and the Project Dashboard still first',
            Array.isArray(tabs) && tabs.includes('schedule') && tabs[0] === 'info', JSON.stringify(tabs));
          if (page.key === 'K' || page.key === 'M') {
            assert('level 1: no Construction Schedule (level 2 and up)', !tabs.includes('construction'), JSON.stringify(tabs));
          }
        }
        sum.l1Tabs = level === 'level1' ? JSON.stringify(tabs) : undefined;

        // Mark Complete: offered from level 2; below that the line is read only.
        const sched = frag(w.eval(`renderScheduleProjectDetail(projectsList[0])`));
        const marks = [...sched.querySelectorAll('button')].filter(b => /Mark(ed)? Complete/.test(b.textContent));
        if (canEdit) assert('schedule: Mark Complete is offered (control)', marks.length > 0);
        else assert('schedule: no Mark Complete button (view only)', marks.length === 0, marks.map(b => b.outerHTML).join(' '));
        w.eval(`projectsList[0].bidItems[0].is_complete = false; toggleBidItemComplete('jm1', 'b1')`);
        const toggled = w.eval(`projectsList[0].bidItems[0].is_complete === true`);
        if (canEdit) assert('schedule: toggleBidItemComplete marks the line (control)', toggled);
        else assert('schedule: toggleBidItemComplete changes nothing', !toggled);
        w.eval(`projectsList[0].bidItems[0].is_complete = false`);
        // Projection Planner: its button and its save.
        const sel = doc.getElementById('sched-proj-select');
        if (sel) {
          sel.innerHTML = '<option value="jm1">job</option>'; sel.value = 'jm1';
          await w.eval(`renderScheduleTab()`);
          const pp = doc.getElementById('sched-pp-btn');
          if (canEdit) assert('schedule: the Projection Planner button is shown (control)', pp && pp.style.display !== 'none');
          else assert('schedule: no Projection Planner button', pp && pp.style.display === 'none', pp && pp.outerHTML);
        }
        w.eval(`delete projectsList[0].ppSchedule; _pp.projId = 'jm1'; _pp.schedule = { b1: { '2026-12-14': 5 } }; _ppSave()`);
        const ppSaved = w.eval(`!!projectsList[0].ppSchedule`);
        if (canEdit) assert('schedule: _ppSave stores the plan (control)', ppSaved);
        else assert('schedule: _ppSave stores nothing', !ppSaved);

        // Saves say costFree below level 3, on job and cost-row keys only.
        const calls = [];
        const prevFetch = w.fetch;
        w.fetch = (url, init) => {
          calls.push({ url: String(url), init: init || {} });
          return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ok: true }), text: async () => '' });
        };
        const pre = { T: 'fct_', P: 'fct_paving_', K: 'fct_kiewit_', M: 'fct_mansio_' }[page.key];
        const bodyOf = key => {
          calls.length = 0;
          w.eval(`apiPut(${JSON.stringify(key)}, { probe: 1 })`);
          const c = calls.find(x => x.url.includes('/data/' + key));
          return c ? JSON.parse(c.init.body) : null;
        };
        const job = bodyOf(pre + 'project_jm1'), rows = bodyOf(pre + 'cost_rows'), po = bodyOf(pre + 'purchase_orders');
        if (money) {
          assert('apiPut: no costFree on a job or cost-rows save (control)', job && rows && job.costFree === undefined && rows.costFree === undefined,
            JSON.stringify([job, rows]));
        } else {
          assert('apiPut: a job save says costFree', job && job.costFree === true && job.value && job.value.probe === 1, JSON.stringify(job));
          assert('apiPut: a cost-rows save says costFree', rows && rows.costFree === true, JSON.stringify(rows));
        }
        assert('apiPut: no costFree on any other key', po && po.costFree === undefined, JSON.stringify(po));
        calls.length = 0;
        // A page whose job saves carry versions (G1b) sends a line on the
        // job's version: given one here, as a read of the job hands it out.
        if (w.eval(`typeof _jobSetBase === 'function'`)) w.eval(`_jobSetBase('jm1', 'v-test', getProj('jm1'))`);
        await w.eval(`_doBidItemPut('jm1', 'b1')`);
        const bi = calls.find(x => /\/bid-items/.test(x.url));
        const biBody = bi ? JSON.parse(bi.init.body) : null;
        assert(`bid line save: costFree is ${money ? 'not sent (control)' : 'sent'}`,
          biBody && biBody.bidItem && biBody.bidItem.id === 'b1' && (money ? biBody.costFree === undefined : biBody.costFree === true),
          JSON.stringify(biBody));

        // Scale of Economy (Paving and Kiewit): saved at level 3 and admin only.
        // From build 8 an entry and a unit are each one change sent through
        // the list block (POST), once the key has been read: both read here.
        if (page.key !== 'T') {
          calls.length = 0;
          w.eval(`[SCALE_MANUAL_KEY, SOE_UNITS_KEY].forEach((k, i) => _listTakeRead(k, { ok: true, value: i ? {} : [], version: 'v-test', age: 60000 }, _listBaseSeq))`);
          w.eval(`scaleManualEntries.push({ id: 'e-probe', label: 'Probe' }); saveScaleManualEntries(); _listFlush(SCALE_MANUAL_KEY); _soeSetUnit('100', '01', 'SY'); _soeDeleteManual('nope')`);
          const soe = calls.filter(x => /scale_manual|soe_units/.test(x.url));
          if (money) assert('scale of economy: saves (control)', soe.length >= 2, calls.map(x => x.url).join(' '));
          else assert('scale of economy: no save below level 3', soe.length === 0, soe.map(x => x.url).join(' '));
        }

        // Contract by year (Turf): Split by cost, and the cost-filled split, are level 3's.
        if (page.key === 'T' && canEdit) {
          w.eval(`projectsList[0]['contract-years'] = null; projectsList[0]['start-date'] = '2025-03-01'; cyrSplit('jm1')`);
          const cy = w.eval(`JSON.stringify(projectsList[0]['contract-years'] || null)`);
          if (!money) {
            assert('contract by year: below level 3 the split is left to key', cy !== 'null' && JSON.parse(cy).years.every(y => y.amount === '' && y.bid === ''), cy);
            const before = w.eval(`JSON.stringify(projectsList[0]['contract-years'])`);
            w.eval(`cyrByCost('jm1')`);
            assert('contract by year: cyrByCost changes nothing', w.eval(`JSON.stringify(projectsList[0]['contract-years'])`) === before);
          }
          const card = frag(w.eval('projectCardHTML(projectsList[0])'));
          const byCost = [...card.querySelectorAll('button')].some(b => /Split by cost/.test(b.textContent));
          if (money) assert('contract by year: Split by cost is offered (control)', byCost, card.querySelector('.cyr') ? card.querySelector('.cyr').outerHTML.slice(0, 300) : '');
          else assert('contract by year: no Split by cost', !byCost);
          w.eval(`projectsList[0]['contract-years'] = null; projectsList[0]['start-date'] = '2026-03-01'`);
        }

        // Turf level 2: the bid without its money.
        if (page.key === 'T' && canEdit) {
          w.eval(`openBidView('jm1')`);
          await settle(30);
          const fsEl = doc.getElementById('bid-fullscreen');
          const bidModals = () => [!!doc.getElementById('bcp-modal'), !!doc.getElementById('pc-modal'),
            (doc.getElementById('bid-pdf-modal') || { style: {} }).style.display === 'flex'];
          const ths = fsEl.querySelectorAll('thead th').length;
          const row = fsEl.querySelector('tbody tr.bid-group-child:not(.bid-group-total)');
          const cells = row ? row.children.length : 0;
          const foot = fsEl.querySelector('tfoot tr');
          if (money) {
            assert('bid view: 19 columns, with Unit Cost (control)', ths === 19 && cells === 19 && !!fsEl.querySelector('td.bid-uc input'), `${ths} th / ${cells} td`);
            assert('bid view: the exports, Copy Bid and Procore import are there (control)',
              ['bid-fs-pdf', 'bid-fs-xlsx', 'bid-fs-email', 'bid-fs-copy', 'bid-fs-procore'].every(id => doc.getElementById(id)));
            w.eval(`showBidCopy('jm1'); showProcoreImport('jm1'); showBidPDFOptions('jm1', 'pdf')`);
            assert('Copy Bid, the Procore import and the PDF options open (control)', JSON.stringify(bidModals()) === '[true,true,true]',
              JSON.stringify(bidModals()));
            ['bcp-modal', 'pc-modal'].forEach(id => { const el = doc.getElementById(id); if (el) el.remove(); });
            doc.getElementById('bid-pdf-modal').style.display = 'none';
          } else {
            assert('bid view (level 2): 12 columns in the head, each row and the totals', ths === 12 && cells === 12 && foot && foot.children.length === 12,
              `${ths} th / ${cells} td / ${foot && foot.children.length} foot`);
            assert('bid view (level 2): no Unit Cost box', !fsEl.querySelector('td.bid-uc, td.bid-uc input'));
            assert('bid view (level 2): no bid, cost or rate figure', hiddenIn(fsEl.innerHTML).length === 0, hiddenIn(fsEl.innerHTML));
            const bad = onlyAllowed(fsEl, [S.contract]);
            assert('bid view (level 2): no dollar figure but the contract value', bad.length === 0, bad);
            assert('bid view (level 2): no PDF, XLSX, Email, Copy Bid or Procore import',
              ['bid-fs-pdf', 'bid-fs-xlsx', 'bid-fs-email', 'bid-fs-copy', 'bid-fs-procore'].every(id => !doc.getElementById(id)));
            const del = row && row.querySelector('.bid-del button');
            assert('bid view (level 2): no ✕ on a priced line', !del);
            // Nor its codes and unit, which say what the price is for.
            const hdr1 = fsEl.querySelector('tbody tr.bid-group-hdr');
            assert('bid view (level 2): no sub code box, unit list or cost code box on a priced line',
              row && !row.querySelector('.cb-input') && !row.querySelector('select[onchange*="\'unit\'"]') && hdr1 && !hdr1.querySelector('input.bid-grp-input')
              && /01/.test(row.children[1].textContent) && /CY/.test(row.children[2].textContent) && /100/.test(hdr1.textContent));
            // What the console could still call changes nothing.
            w.eval(`updateBidItem('jm1', 'b1', 'unit_cost', '1')`);
            assert('updateBidItem refuses a price below level 3', w.eval(`projectsList[0].bidItems[0].unit_cost`) === S.bidUC);
            w.eval(`updateBidItem('jm1', 'b1', 'cost_code', '900'); updateBidItem('jm1', 'b1', 'sub_code', '99'); updateBidItem('jm1', 'b1', 'unit', 'LF'); updateBidGroupCode('jm1', '100', '900')`);
            assert('updateBidItem and updateBidGroupCode keep a priced line\'s codes and unit below level 3',
              w.eval(`JSON.stringify(['cost_code', 'sub_code', 'unit'].map(k => projectsList[0].bidItems[0][k]))`) === '["100","01","CY"]',
              w.eval(`JSON.stringify(projectsList[0].bidItems[0])`));
            w.eval(`removeBidItem('jm1', 'b1'); removeBidGroup('jm1', '100')`);
            assert('removeBidItem and removeBidGroup keep a priced line', w.eval(`projectsList[0].bidItems.length`) === 1);
            w.eval(`showBidCopy('jm1'); showProcoreImport('jm1'); showBidPDFOptions('jm1', 'pdf')`);
            assert('showBidCopy, showProcoreImport and showBidPDFOptions open nothing', JSON.stringify(bidModals()) === '[false,false,false]',
              JSON.stringify(bidModals()));
            // An unpriced line has its ✕, and a cost code with none priced has its group ✕.
            w.eval(`projectsList[0].bidItems.push({ id: 'b2', cost_code: '200', sub_code: '02', unit: 'EA', quantity: '3', unit_cost: '' }); renderBidTable('jm1')`);
            const rows2 = [...fsEl.querySelectorAll('tbody tr.bid-group-child:not(.bid-group-total)')];
            const delOf = tr => !!(tr && tr.querySelector('.bid-del button'));
            assert('bid view (level 2): the ✕ is on the unpriced line only',
              rows2.length === 2 && rows2.filter(delOf).length === 1, rows2.map(delOf).join(','));
            const grpDel = [...fsEl.querySelectorAll('tbody tr.bid-group-hdr')].map(tr => !!tr.querySelector('button.del-btn, [onclick*="removeBidGroup"]'));
            assert('bid view (level 2): the group ✕ only where no line is priced', JSON.stringify(grpDel) === '[false,true]', JSON.stringify(grpDel));
            const boxes = rows2.map(tr => [!!tr.querySelector('.cb-input'), !!tr.querySelector('select[onchange*="\'unit\'"]')].join());
            const grpBox = [...fsEl.querySelectorAll('tbody tr.bid-group-hdr')].map(tr => !!tr.querySelector('input.bid-grp-input'));
            assert('bid view (level 2): the unpriced line keeps its sub code box and unit list, and its cost code its box',
              boxes.join(' ') === 'false,false true,true' && JSON.stringify(grpBox) === '[false,true]', boxes.join(' ') + ' ' + JSON.stringify(grpBox));
            w.eval(`updateBidItem('jm1', 'b2', 'sub_code', '03'); updateBidItem('jm1', 'b2', 'unit', 'LF')`);
            assert('updateBidItem still renames an unpriced line below level 3',
              w.eval(`projectsList[0].bidItems[1].sub_code + '/' + projectsList[0].bidItems[1].unit`) === '03/LF');
            w.eval(`projectsList[0].bidItems.splice(1)`);
          }
          w.eval(`closeBidView()`);
        }

        // The advisory banner: the job index names a newer build than this page's.
        // A page with the job saves' message list (G1b) shows it as a line
        // of its own there (key page-rev) instead.
        const banner = doc.getElementById('save-error-banner');
        const revLine = () => doc.querySelector('#job-notices .job-notice[data-key="page-rev"]');
        const outOfDate = () => (revLine() ? revLine().querySelector('.job-notice-msg').textContent
          : banner && banner.style.display !== 'none' ? (doc.getElementById('save-error-msg') || {}).textContent || '' : '');
        const idxKey = { T: 'fct_projects_index', P: 'fct_paving_projects_index', K: 'fct_kiewit_projects_index', M: 'fct_mansio_projects_index' }[page.key];
        const rev = Number(w.eval('FCT_PAGE_REV'));
        // Build 11 on every page: its job saves carry versions (PR 4 G1b),
        // its lists are changed one entry at a time (PR 5 G2), the CRM's
        // records too (PR 5 G3), the templates, Scale of Economy entries
        // and unit settings (PR 5 G4), it reads other people's daily
        // entries and deletes one in one call (PR 6 G3), it saves a
        // trucking ticket at a time (PR 6 G5), and the Turf page an
        // inventory entry at a time (PR 6 G7).
        assert('the page build is 11', rev === 11, rev);
        const answer = min => (url, init) => Promise.resolve({ ok: true, status: 200,
          headers: { get: h => (/^x-fct-min-page-rev$/i.test(h) && min !== null ? String(min) : null) },
          json: async () => ({ value: { ids: ['jm1'], _ts: 1 } }) });
        if (banner) banner.style.display = 'none';
        w.fetch = answer(rev);
        await w.eval(`apiGetChecked(${JSON.stringify(idxKey)})`);
        w.fetch = answer(null);
        await w.eval(`apiGetChecked(${JSON.stringify(idxKey)})`);
        assert('no banner while the server takes this build, or names none', banner && outOfDate() === '');
        w.fetch = answer(rev + 1);
        const got = await w.eval(`apiGetChecked(${JSON.stringify(idxKey)})`);
        const msg = outOfDate();
        assert('a newer build named: the out-of-date banner, and the read still answers',
          /This page is out of date\. Reload the page/.test(msg) && got && got.ok === true, msg);
        if (banner) banner.style.display = 'none';
        if (revLine()) revLine().remove();

        // The row loader's first step moves rows still kept in a job's record
        // and saves the record without them: as any job save goes (costFree
        // below level 3), and "moved" only once that save has landed.
        const logs = [], warns = [];
        const prevLog = w.console.log, prevWarn = w.console.warn;
        w.console.log = (...a) => { logs.push(a.join(' ')); };
        w.console.warn = (...a) => { warns.push(a.join(' ')); };
        for (const putStatus of [200, 409]) {
          const mig = 'mig' + putStatus;
          calls.length = 0; logs.length = 0; warns.length = 0;
          w.fetch = (url, init) => {
            calls.push({ url: String(url), init: init || {} });
            const isPut = !!init && init.method === 'PUT' && String(url).includes('/data/' + pre + 'project_' + mig);
            const status = isPut ? putStatus : 200;
            return Promise.resolve({ ok: status < 400, status, headers: { get: () => null },
              json: async () => (status === 409 ? { error: 'Reload', detail: 'Reload the page, then make the change again.' } : { ok: true, value: null, rows: [], hasMore: false }),
              text: async () => '' });
          };
          w.eval(`projectsList.push({ id: '${mig}', 'project-name': 'Moss Lane', status: 'In Progress', bidItems: [],
            dailyRows: [{ id: 'r-${mig}', date: '2026-12-01', field_type: 'Labor', employee: 'Alex Test', cost_code: '100', sub_code: '01', labor_hours: '2' }] })`);
          await w.eval(`_loadAndMigrateDailyRows()`);
          await settle(20);
          const put = calls.find(x => x.init.method === 'PUT' && x.url.includes('/data/' + pre + 'project_' + mig));
          const putBody = put ? JSON.parse(put.init.body) : null;
          const moved = logs.some(l => new RegExp(`\\[migrate\\] moved 1 rows for project ${mig}\\b`).test(l));
          if (putStatus === 200) {
            assert(`embedded rows: the record's save ${money ? 'says no costFree (control)' : 'says costFree'}`,
              putBody && putBody.value && putBody.value.id === mig && (money ? putBody.costFree === undefined : putBody.costFree === true),
              JSON.stringify(putBody && { costFree: putBody.costFree, id: putBody.value && putBody.value.id }));
            assert('embedded rows: "moved" once the record\'s save has landed', moved, logs.concat(warns).join(' | '));
          } else {
            assert('embedded rows: a record save that was refused is not "moved", and says it failed',
              !!putBody && !moved && warns.some(l => new RegExp(`\\[migrate\\] project ${mig} failed`).test(l)), logs.concat(warns).join(' | '));
          }
        }
        w.console.log = prevLog; w.console.warn = prevWarn;
        if (banner) banner.style.display = 'none';
        w.fetch = prevFetch;
      }

      // Reads still in flight land while the page is open, so a failure is
      // counted against the page that made it, not the next one.
      await settle(50);
      sum.errors = errors.length;
      assert('no page error along the way', errors.length === 0, errors.slice(0, 3).join(' | '));
      openErrors = null;
      w.close();
    }
  }

  // ── Mansio is Kiewit Pinetree, renamed ──
  console.log('\n[kiewit-mansio.html matches kiewit-pinetree.html]');
  for (const level of ['admin', 'level3', 'level2', 'level1']) {
    assert(`${level}: the same results`, JSON.stringify(results.K[level]) === JSON.stringify(results.M[level]),
      JSON.stringify(results.K[level]) + ' vs ' + JSON.stringify(results.M[level]));
  }

  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(err => { console.error(err); process.exit(1); });
