#!/usr/bin/env node
'use strict';
/**
 * Intercompany, when the server does not send job money at the reader's
 * level, in a real browser.
 *
 * Run: node scripts/test-intercompany-hidden-browser.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *      PW_CHROMIUM=/path/to/chrome picks the browser binary;
 *      PAGES_ROOT=/dir serves intercompany.html from another copy — a copy
 *      from before this change draws hidden money as $0.00 and drops the jobs
 *      whose cost it cannot see, and fails these checks;
 *      BASE_ROOT=/dir also opens that copy's intercompany.html on the full
 *      answers and checks the Job Summary and the Kiewit labor come out byte
 *      for byte the same there as here.
 *
 * The owner's rule: level 1 and 2 see only what their job pages show. Daily
 * rows' pay rates and machine prices, and inventory, are level 3 and admin
 * only; level 1/2 still see truck rates; sales sees no money at all. The
 * server holds that money back in each division by the reader's level in it:
 * a daily-rows answer says `moneyHidden: true` and its rows carry no `rate`,
 * `equip_unit_cost`, `unit_cost`, `material_cost` or overrides; a sales
 * reader's trucking entries carry no `rate`; inventory is refused (403).
 *
 * The intercompany page reads every division's daily rows, trucking and
 * inventory for two views, and before this change read a missing figure as
 * 0. Checked here, with the API stubbed in the shapes above:
 *
 *   Reports → Job Summary
 *     - full answers: today's figures, cell for cell, and no word of hiding;
 *     - level 1/2 (rows held back, truck rates sent, inventory refused): each
 *       money cell held back reads "Hidden at your level", never $0.00; a
 *       Trucking-tab row is costed from its entry's rate; a sum that leaves
 *       some out shows what was sent, "+ hidden"; every job is still listed
 *       with its hours; a note says the totals add only the costs shown, and
 *       that inventory is hidden;
 *     - sales (truck rates held back too; one division's answer without the
 *       flag, its rows without the keys): every money cell hidden;
 *     - the Excel export: a hidden cost is the text "Hidden at your level",
 *       never a 0, and a column names the costs each row leaves out;
 *     - No Data still says inventory is hidden.
 *   Company Info → Kiewit Pinetree
 *     - full: rate and labor cost as today;
 *     - held back: hours and the IC bill (hours × the IC rate) as before, the
 *       Rate and Labor Cost cells, month sums, totals and the card's Labor
 *       Cost read "Hidden at your level".
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT      = path.resolve(process.env.PAGES_ROOT || path.join(__dirname, '..'));
const BASE_ROOT = process.env.BASE_ROOT ? path.resolve(process.env.BASE_ROOT) : null;
const CHROME    = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';

function serve(root) {
  const server = http.createServer((req, res) => {
    const f = path.join(root, decodeURIComponent(req.url.split('?')[0]));
    if (!f.startsWith(root + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
      res.writeHead(404); return res.end('no');
    }
    res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html' });
    res.end(fs.readFileSync(f));
  });
  const url = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  return { server, url };
}

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
};
const same  = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clone = v => JSON.parse(JSON.stringify(v));
const show  = v => JSON.stringify(v);
const T     = 5000;   // ms any one wait may take
const HID   = 'Hidden at your level';

async function step(label, fn) {
  try { await fn(); }
  catch (e) { ok(label, false, e.message.split('\n')[0]); }
}

// ── The data ────────────────────────────────────────────────────────────────
// The clock is held at mid-June 2026; the report window is the first half.
const NOW = new Date('2026-06-15T12:00:00');
const START = '2026-01-01', END = '2026-06-30';

const ROWS = {
  turf: [
    // Labor and a machine.
    { id: 't-1', _projectId: 't1', date: '2026-03-10', job_class: 'Laborer', employee: 'Terry Turf',
      labor_hours: '8', rate: '30', equipment: 'Skid Steer', equip_unit_cost: '50', equip_hours: '4',
      units_purchased: '', unit_cost: '', material_cost: '', cost_code: '100', sub_code: 'Turf' },
    // A haul approved off a driver's timesheet: the Lowboy column.
    { id: 't-2', _projectId: 't1', date: '2026-03-11', job_class: 'Truck Driver', employee: 'Dee Driver',
      labor_hours: '2', rate: '0', equipment: 'Lowboy', equip_unit_cost: '150', equip_hours: '2',
      units_purchased: '', unit_cost: '', material_cost: '', timesheet_entry_id: '9' },
    // The Trucking tab's own row for entry te-1: the Tri Axle column.
    { id: 'tr-row-1', _projectId: 't1', date: '2026-03-12', job_class: 'Trucking', employee: 'Tom Truck',
      labor_hours: '0', rate: '0', equipment: 'Tri-Axle', equip_unit_cost: '100', equip_hours: '3',
      units_purchased: '', unit_cost: '', material_cost: '' },
    // Labor only, no machine.
    { id: 't-4', _projectId: 't2', date: '2026-04-02', job_class: 'Laborer', employee: 'Lou Labor',
      labor_hours: '5', rate: '40', equipment: '', equip_unit_cost: '0', equip_hours: '0',
      units_purchased: '', unit_cost: '', material_cost: '' },
  ],
  paving: [
    { id: 'v-1', _projectId: 'p1', date: '2026-05-05', job_class: 'Operator', employee: 'Pete Pave',
      labor_hours: '10', rate: '35', equipment: 'Roller', equip_unit_cost: '60', equip_hours: '6',
      units_purchased: '', unit_cost: '', material_cost: '' },
  ],
  kiewit: [
    { id: 'k-1', _projectId: 'k1', date: '2026-03-04', labor_hours: '10', rate: '45', employee: 'Pat Pine',
      cost_code: '200', sub_code: 'Forms', equipment: '', equip_unit_cost: '0', equip_hours: '0',
      units_purchased: '', unit_cost: '', material_cost: '' },
    { id: 'k-2', _projectId: 'k1', date: '2026-04-09', labor_hours: '6', rate: '45', employee: 'Pat Pine',
      cost_code: '200', sub_code: 'Forms', equipment: '', equip_unit_cost: '0', equip_hours: '0',
      units_purchased: '', unit_cost: '', material_cost: '', timesheet_entry_id: '41' },
  ],
  mansio: [],
};
const TRUCKING = {
  turf: [
    // Mirrored by tr-row-1 above.
    { id: 'te-1', tr_number: 'TR-1', project_id: 't1', date: '2026-03-12', truck_type: 'Tri-Axle', rate: '100', hours: '3', tr_row_id: 'tr-row-1' },
    // No daily row of its own: counted from the entry.
    { id: 'te-2', tr_number: 'TR-2', project_id: 't2', date: '2026-04-03', truck_type: 'Lowboy 4', rate: '140', hours: '2' },
  ],
  paving: [], kiewit: [], mansio: [],
};
const INVENTORY = [
  // Infill production with no job: the report's standalone infill row.
  { id: 'i-1', date: '2026-03-15', hours: '6', rate: '20', equip_unit_cost: '15', equip_hours: '2' },
  // On Turf Field.
  { id: 'i-2', project_id: 't1', date: '2026-03-16', hours: '2', rate: '20', equip_unit_cost: '0', equip_hours: '0' },
];
const TURF_PROJECTS = [
  { id: 't1', 'project-name': 'Turf Field', 'job-number': 'T-1' },
  { id: 't2', 'project-name': 'Turf Lot',   'job-number': 'T-2' },
];
const BLOBS = {
  fct_paving_project_p1: { id: 'p1', 'project-name': 'Paving Lot',      'job-number': 'P-1' },
  fct_kiewit_project_k1: { id: 'k1', 'project-name': 'Pinetree Bridge', 'job-number': 'K-101' },
};
const RATES = { truck: 150, labor: 95, dust: 0.05, ub: 0.4, quarryLabor: 121, kiewitLabor: 110, mansioLabor: 95 };

// What the server leaves off a daily row, and off a sales reader's trucking
// entry, when the money is not the reader's to see.
const ROW_MONEY = ['rate', 'equip_unit_cost', 'unit_cost', 'material_cost', 'equip_total_override', 'total_cost'];
const strip = (o, keys) => { const c = clone(o); keys.forEach(k => delete c[k]); return c; };
// And what it leaves off a row for the sales level: who worked, their hours, the machine.
const ROW_PEOPLE = ['employee', 'job_class', 'labor_hours', 'equipment', 'equip_hours', 'num_laborers'];

// mode: 'full' (level 3/admin), 'l2' (level 1/2: rows held back, truck
// rates sent, inventory refused), 'sales' (truck rates held back too; the
// paving answer leaves off the flag, so only its rows say it).
function makeState(mode) {
  return { mode, requests: [], unknown: [] };
}

async function openPage(browser, baseUrl, st) {
  const ctx  = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  page.setDefaultTimeout(T);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.clock.setFixedTime(NOW);
  await page.addInitScript(() => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ username: 'tester', role: 'admin', companyCode: 'FC', companyName: 'Test Co' }));
    localStorage.setItem('fct_division', 'intercompany');
    ['intercompany', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The minute's poll is never run by itself here.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms === 60000 ? 0 : every(fn, ms, ...rest));
  });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname, m = req.method();
    const div = u.searchParams.get('division') || 'turf';
    const since = u.searchParams.get('since') || '';
    st.requests.push(m + ' ' + p + u.search);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/daily-rows' && m === 'GET') {
      let rows = clone((ROWS[div] || []).filter(r => !since || r.date >= since));
      if (st.mode === 'full') return json({ rows, hasMore: false });
      rows = rows.map(r => strip(r, ROW_MONEY));
      // A sales reader in Turf and Paving: who worked not sent either (api/daily-rows.js salesDailyRowShown).
      if (st.mode === 'salesPeople' && (div === 'turf' || div === 'paving')) rows = rows.map(r => strip(r, ROW_PEOPLE));
      if ((st.mode === 'sales' || st.mode === 'salesPeople') && div === 'paving') return json({ rows, hasMore: false });
      return json({ rows, hasMore: false, moneyHidden: true });
    }
    if (p === '/api/trucking' && m === 'GET') {
      let list = clone(TRUCKING[div] || []);
      if (st.mode === 'sales' || st.mode === 'salesPeople') list = list.map(t => strip(t, ['rate', 'rate_was']));
      return json({ truckingEntries: list });
    }
    if (p === '/api/projects')    return json({ projects: clone(TURF_PROJECTS) });
    if (p === '/api/dust-config') return json({ settings: {}, lists: { companies: [] } });
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',').filter(Boolean);
      const values = {};
      keys.forEach(k => { if (BLOBS[k]) values[k] = clone(BLOBS[k]); });
      return json({ values });
    }
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      if (m !== 'GET') return json({ ok: true });
      if (key === 'fct_inventory') {
        if (st.mode !== 'full') return json({ error: 'Forbidden', detail: 'Inventory is level 3 and admin only.' }, 403);
        return json({ value: clone(INVENTORY) });
      }
      if (key === 'fct_intercompany_rates') return json({ value: clone(RATES) });
      return json({ value: null });
    }
    st.unknown.push(m + ' ' + p);
    return json({});
  });
  await page.goto(baseUrl + '/intercompany.html');
  await page.waitForFunction(() => typeof switchTab === 'function');
  return { ctx, page, errors };
}

// ── The Job Summary, read off the screen: the note, each project row, each
//    subtotal, the totals row. Cells by the table's own order: date range,
//    labor, equipment, lowboy, tri axle, total, hours. ──
async function runJobSummary(page, start, end) {
  await page.click('.tab-btn[data-tab="reports"]');
  await page.fill('#jsStartDate', start);
  await page.fill('#jsEndDate', end);
  await page.click('button[onclick="runJobSummaryReport()"]');
  await page.waitForFunction(() => {
    const b = document.getElementById('jsSummaryBody');
    return b && (b.querySelector('table') || /Error|No Data/.test(b.textContent));
  }, null, { timeout: T });
  return page.$eval('#jsSummaryBody', b => {
    const cells = tr => [...tr.children].map(td => td.textContent.replace(/\s+/g, ' ').trim());
    const note = b.querySelector('.ic-hidden-note');
    const out = { html: b.innerHTML, text: b.textContent.replace(/\s+/g, ' ').trim(),
      note: note ? note.textContent.trim() : '', projects: {}, subtotals: [], totals: null, error: '' };
    const tbl = b.querySelector('table');
    if (!tbl) { out.error = out.text; return out; }
    tbl.querySelectorAll('tbody tr').forEach(tr => {
      if (tr.classList.contains('js-subtotal')) { const c = cells(tr); out.subtotals.push({ label: c[0], cells: c.slice(2) }); return; }
      const nameCell = tr.children[0].cloneNode(true);
      nameCell.querySelectorAll('.div-tag, .js-jobno').forEach(e => e.remove());
      out.projects[nameCell.textContent.trim()] = cells(tr).slice(1);
    });
    const tf = tbl.querySelector('tfoot tr');
    out.totals = tf ? cells(tf).slice(2) : null;
    return out;
  });
}

// The Excel export of the report on screen, built by the page and read back
// here: a stored ZIP, so each part is plain text behind its local header.
async function exportSheets(page) {
  const bytes = await page.evaluate(async () => {
    if (!_jsReport) return null;
    const buf = await buildJobSummaryXlsx(_jsReport).arrayBuffer();
    return Array.from(new Uint8Array(buf));
  });
  if (!bytes) return null;
  const buf = Buffer.from(bytes);
  const parts = {};
  for (let at = 0; buf.readUInt32LE(at) === 0x04034b50;) {
    const size = buf.readUInt32LE(at + 18), nlen = buf.readUInt16LE(at + 26), xlen = buf.readUInt16LE(at + 28);
    const name = buf.slice(at + 30, at + 30 + nlen).toString('utf8');
    const dataAt = at + 30 + nlen + xlen;
    parts[name] = buf.slice(dataAt, dataAt + size).toString('utf8');
    at = dataAt + size;
  }
  // sheet XML → { A1: value } (a string for inline text, else a number)
  const cells = xml => {
    const out = {};
    for (const m of xml.matchAll(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const body = m[3] || '';
      const t = /<t[^>]*>([\s\S]*?)<\/t>/.exec(body);
      const v = /<v>([^<]*)<\/v>/.exec(body);
      const f = /<f>([^<]*)<\/f>/.exec(body);
      out[m[1]] = t ? t[1] : v ? Number(v[1]) : null;
      if (f) out[m[1] + ':f'] = f[1];
    }
    return out;
  };
  return {
    raw: parts['xl/worksheets/sheet1.xml'] || '',
    s1: cells(parts['xl/worksheets/sheet1.xml'] || ''),
    s2: parts['xl/worksheets/sheet2.xml'] ? cells(parts['xl/worksheets/sheet2.xml']) : null,
  };
}

// ── Company Info → Kiewit Pinetree, read off the screen ──
async function openKiewitLabor(page) {
  await page.click('.tab-btn[data-tab="company-info"]');
  await page.waitForFunction(() => {
    const s = document.querySelector('#ciBody .ci-empty strong');
    return !s || s.textContent !== 'Loading';
  }, null, { timeout: T });
  await page.click('#ciSubKiewit', { timeout: T });
  await page.waitForFunction(() => document.querySelector('#ciBody .ci-co-card')
    || /No Kiewit/.test(document.getElementById('ciBody').textContent), null, { timeout: T });
}
function readKiewit(page) {
  return page.$eval('#ciBody', b => {
    const cells = tr => [...tr.children].map(td => td.textContent.replace(/\s+/g, ' ').trim());
    return [...b.querySelectorAll('.ci-co-card')].map(c => {
      const stats = {};
      c.querySelectorAll('.ci-co-stat').forEach(s => {
        stats[s.querySelector('.ci-co-stat-lbl').textContent.trim()] = s.querySelector('.ci-co-stat-val').textContent.replace(/\s+/g, ' ').trim();
      });
      return {
        name: c.querySelector('.ci-co-name').textContent,
        stats,
        head: [...c.querySelectorAll('.ci-div-stat')].map(s => s.textContent.replace(/\s+/g, ' ').trim()),
        months: [...c.querySelectorAll('.ci-month-table tr.ci-month-row')].map(cells),
        total: cells(c.querySelector('.ci-month-table tr.ci-month-total')),
        entries: [...c.querySelectorAll('.ci-detail-table tbody tr')].map(cells),
      };
    });
  });
}

(async () => {
  const exe = fs.existsSync(CHROME) ? CHROME : undefined;
  const browser = await chromium.launch({ executablePath: exe });
  const main = serve(ROOT);
  const baseUrl = await main.url;
  const base = BASE_ROOT ? serve(BASE_ROOT) : null;
  const baseRootUrl = base ? await base.url : null;
  console.log('Serving ' + ROOT + (BASE_ROOT ? ' (and ' + BASE_ROOT + ' to compare the full answers)' : ''));

  try {
    // ════════════════════════════════════════════════════════════════════
    console.log('\nFull answers (level 3, admin): today\'s figures');
    let fullJs = null, fullKw = null;
    {
      const st = makeState('full');
      const { ctx, page, errors } = await openPage(browser, baseUrl, st);
      await step('Job Summary', async () => {
        const r = fullJs = await runJobSummary(page, START, END);
        ok('the report rendered a table', !r.error, r.error);
        ok('Turf Field: labor 8 h × $30 + inventory 2 h × $20, Skid Steer 4 h × $50, a $300 lowboy haul, the $300 Trucking-tab row (its entry not counted twice)',
          same(r.projects['Turf Field'], ['2026-03-10 – 2026-03-16', '$280.00', '$200.00', '$300.00', '$300.00', '$1,080.00', '12.0 hrs']),
          show(r.projects['Turf Field']));
        ok('Turf Lot: 5 h × $40, and a Trucking-tab entry with no row of its own, 2 h × $140',
          same(r.projects['Turf Lot'], ['2026-04-02 – 2026-04-03', '$200.00', '$0.00', '$280.00', '—', '$480.00', '5.0 hrs']),
          show(r.projects['Turf Lot']));
        ok('Paving Lot: 10 h × $35, Roller 6 h × $60',
          same(r.projects['Paving Lot'], ['2026-05-05', '$350.00', '$360.00', '—', '—', '$710.00', '10.0 hrs']),
          show(r.projects['Paving Lot']));
        ok('Pinetree Bridge: 16 h × $45',
          same(r.projects['Pinetree Bridge'], ['2026-03-04 – 2026-04-09', '$720.00', '$0.00', '—', '—', '$720.00', '16.0 hrs']),
          show(r.projects['Pinetree Bridge']));
        ok('the infill row: 6 h × $20, 2 h × $15', /Rubber Infill Production/.test(r.text) && r.text.includes('$150.00'));
        ok('totals', same(r.totals, ['$1,670.00', '$590.00', '$580.00', '$300.00', '$3,140.00', '49.0 hrs']), show(r.totals));
        ok('nothing says hidden', !/hidden/i.test(r.text) && r.note === '', r.note);
      });
      await step('Excel export', async () => {
        const x = await exportSheets(page);
        ok('the export was built', !!x);
        ok('no column for hidden costs, and the filter stops at K', x && !('L4' in x.s1) && x.raw.includes('<autoFilter ref="A4:K'), x && show(x.s1.L4));
        ok('the summary line says nothing of hiding', x && !/hidden/i.test(String(x.s1.A2)), x && x.s1.A2);
        ok('Turf Field labor is a number', x && x.s1.F5 === 280, x && show(x.s1.F5));
      });
      await step('Company Info → Kiewit Pinetree', async () => {
        await openKiewitLabor(page);
        const [c] = fullKw = await readKiewit(page);
        ok('one card, as today: 2 entries, 16 h, $720.00 labor, IC 16 h × $110 = $1,760.00',
          c && same(c.stats, { Entries: '2', 'Labor Hours': '16.00 hrs', 'Labor Cost': '$720.00', Intercompany: '$1,760.00' }), c && show(c.stats));
        ok('each entry shows its rate and labor cost',
          c && same(c.entries.map(e => [e[5], e[6]]), [['$45.00/hr', '$450.00'], ['$45.00/hr', '$270.00']]), c && show(c.entries));
        ok('nothing says hidden', !/hidden/i.test(await page.textContent('#ciBody')));
      });
      ok('no script errors', errors.length === 0, errors.join(' | '));
      await ctx.close();
    }

    if (base) {
      console.log('\nFull answers, byte for byte against ' + BASE_ROOT);
      const st = makeState('full');
      const { ctx, page } = await openPage(browser, baseRootUrl, st);
      await step('the same Job Summary and Kiewit labor', async () => {
        const r = await runJobSummary(page, START, END);
        ok('the Job Summary is the same, byte for byte', fullJs && r.html === fullJs.html);
        await openKiewitLabor(page);
        const k = await readKiewit(page);
        ok('the Kiewit labor is the same', same(k, fullKw), show(k));
      });
      await ctx.close();
    }

    // ════════════════════════════════════════════════════════════════════
    console.log('\nLevel 1/2: daily-row money held back, truck rates sent, inventory refused');
    {
      const st = makeState('l2');
      const { ctx, page, errors } = await openPage(browser, baseUrl, st);
      await step('Job Summary', async () => {
        const r = await runJobSummary(page, START, END);
        ok('the report rendered a table (jobs whose cost is hidden are not dropped)', !r.error, r.error);
        ok('every job is still listed', same(Object.keys(r.projects).sort(), ['Paving Lot', 'Pinetree Bridge', 'Turf Field', 'Turf Lot']),
          show(Object.keys(r.projects)));
        ok('Turf Field: labor, Skid Steer and the lowboy haul hidden; the Trucking-tab row costed from its entry\'s rate (3 h × $100); the total says it leaves some out; hours as before less the refused inventory',
          same(r.projects['Turf Field'], ['2026-03-10 – 2026-03-12', HID, HID, HID, '$300.00', '$300.00 + hidden', '10.0 hrs']),
          show(r.projects['Turf Field']));
        ok('Turf Lot: labor hidden; no machine, so no machine money to hide; the entry-only truck as before',
          same(r.projects['Turf Lot'], ['2026-04-02 – 2026-04-03', HID, '$0.00', '$280.00', '—', '$280.00 + hidden', '5.0 hrs']),
          show(r.projects['Turf Lot']));
        ok('Paving Lot: labor and Roller hidden, hours kept',
          same(r.projects['Paving Lot'], ['2026-05-05', HID, HID, '—', '—', HID, '10.0 hrs']), show(r.projects['Paving Lot']));
        ok('Pinetree Bridge: labor hidden, hours kept',
          same(r.projects['Pinetree Bridge'], ['2026-03-04 – 2026-04-09', HID, '$0.00', '—', '—', HID, '16.0 hrs']),
          show(r.projects['Pinetree Bridge']));
        ok('no infill row: inventory was refused', !/Rubber Infill Production/.test(r.text));
        const turfSub = r.subtotals.find(s => /^Turf Subtotal/.test(s.label));
        ok('the Turf subtotal adds what was sent and says what it leaves out',
          turfSub && same(turfSub.cells, [HID, HID, '$280.00 + hidden', '$300.00', '$580.00 + hidden', '15.0 hrs']), show(turfSub));
        ok('the totals add only what was sent, and say so',
          same(r.totals, [HID, HID, '$280.00 + hidden', '$300.00', '$580.00 + hidden', '41.0 hrs']), show(r.totals));
        ok('no hidden cost is drawn as $0.00', Object.keys(r.projects).length === 4
          && !Object.values(r.projects).some(c => c[1] === '$0.00') && !r.totals.includes('$0.00'));
        ok('a note says the totals add only the costs shown, and that inventory is hidden',
          r.note === 'Some costs are hidden at your level, so the totals add only the costs shown. Inventory: hidden at your level.', r.note);
      });
      await step('Excel export', async () => {
        const x = await exportSheets(page);
        ok('the export was built', !!x);
        if (!x) return;
        const s = x.s1;
        // Rows: Turf Field 5, Turf Lot 6, Paving Lot 7, Pinetree Bridge 8, totals 9.
        ok('the rows in the table\'s order', same([5, 6, 7, 8].map(n => s['B' + n]), ['Turf Field', 'Turf Lot', 'Paving Lot', 'Pinetree Bridge']),
          show([5, 6, 7, 8].map(n => s['B' + n])));
        ok('a hidden cost is the text "Hidden at your level", not a 0',
          s.F5 === HID && s.G5 === HID && s.H5 === HID && s.F7 === HID && s.G7 === HID && s.F8 === HID, show([s.F5, s.G5, s.H5, s.F7, s.G7, s.F8]));
        ok('what was sent stays a number', s.I5 === 300 && s.H6 === 280 && s.G6 === 0, show([s.I5, s.H6, s.G6]));
        ok('Total Amount still sums the row, which skips the text', s['J5:f'] === 'SUM(F5:I5)' && s.J5 === 300, show([s['J5:f'], s.J5]));
        ok('a row whose costs are all hidden: its Total Amount is the text too, not a formula worth 0',
          s.J7 === HID && !('J7:f' in s) && s.J8 === HID, show([s.J7, s.J8]));
        ok('hours as sent', s.K5 === 10 && s.K8 === 16, show([s.K5, s.K8]));
        ok('a column names the costs each row leaves out',
          s.L4 === HID && s.L5 === 'Labor, Equipment, Lowboy' && s.L6 === 'Labor' && s.L7 === 'Labor, Equipment' && s.L8 === 'Labor',
          show([s.L4, s.L5, s.L6, s.L7, s.L8]));
        ok('the totals sum what was sent', s.J9 === 580 && s.H9 === 280 && s.I9 === 300
          && s['J9:f'] === 'SUBTOTAL(109,J5:J8)', show([s.H9, s.I9, s.J9, s['J9:f']]));
        ok('a total with nothing sent is the text, not a 0', s.F9 === HID && s.G9 === HID && s.K9 === 41, show([s.F9, s.G9, s.K9]));
        ok('the filter takes in the new column', x.raw.includes('<autoFilter ref="A4:L8"/>'));
        ok('the summary line says some costs and inventory are hidden',
          /some costs hidden at your level, so the totals add only the costs shown/.test(s.A2) && /inventory hidden at your level/.test(s.A2), s.A2);
        ok('the By Division sheet says so too', x.s2 && /some costs hidden at your level/.test(x.s2.A2), x.s2 && x.s2.A2);
        // By Division: Turf 5, Paving 6, Kiewit Pinetree 7, totals 8; C labor … G total.
        ok('By Division: a division whose labor is all hidden says so, not 0',
          x.s2 && x.s2.C5 === HID && x.s2.C6 === HID && x.s2.G6 === HID && x.s2.C8 === HID, x.s2 && show([x.s2.C5, x.s2.C6, x.s2.G6, x.s2.C8]));
        ok('By Division: what was sent still adds up', x.s2 && x.s2.G5 === 580 && x.s2.G8 === 580 && x.s2.H8 === 41,
          x.s2 && show([x.s2.G5, x.s2.G8, x.s2.H8]));
      });
      await step('No Data still says inventory is hidden', async () => {
        const r = await runJobSummary(page, '2025-01-01', '2025-01-31');
        ok('No Data, and the inventory refusal named',
          /No Data/.test(r.text) && /Inventory: hidden at your level\./.test(r.text), r.text);
      });
      await step('Company Info → Kiewit Pinetree', async () => {
        await openKiewitLabor(page);
        const [c] = await readKiewit(page);
        ok('the card keeps its entries, hours and IC bill; its Labor Cost is hidden',
          c && same(c.stats, { Entries: '2', 'Labor Hours': '16.00 hrs', 'Labor Cost': HID, Intercompany: '$1,760.00' }), c && show(c.stats));
        ok('the section header too', c && same(c.head, ['2 entries', '16.00 hrs', HID, '$1,760.00 IC']), c && show(c.head));
        ok('each month: hours and IC as before, labor cost hidden',
          c && same(c.months.map(m => m.slice(1)), [['1', '10.00 hrs', HID, '$1,100.00'], ['1', '6.00 hrs', HID, '$660.00']]), c && show(c.months));
        ok('the totals row', c && same(c.total.slice(1), ['2', '16.00 hrs', HID, '$1,760.00']), c && show(c.total));
        ok('each entry: hours and IC kept, rate and labor cost hidden',
          c && same(c.entries.map(e => [e[4], e[5], e[6], e[7]]), [['10.00 hrs', HID, HID, '$1,100.00'], ['6.00 hrs', HID, HID, '$660.00']]),
          c && show(c.entries));
        ok('no labor cost drawn as $0.00', !/\$0\.00/.test(await page.textContent('#ciBody')));
      });
      ok('no script errors', errors.length === 0, errors.join(' | '));
      await ctx.close();
    }

    // ════════════════════════════════════════════════════════════════════
    console.log('\nSales: truck rates held back too; one division says it only by its rows');
    {
      const st = makeState('sales');
      const { ctx, page, errors } = await openPage(browser, baseUrl, st);
      await step('Job Summary', async () => {
        const r = await runJobSummary(page, START, END);
        ok('the report rendered a table', !r.error, r.error);
        ok('Turf Field: every cost hidden, the Trucking-tab row too; hours kept',
          same(r.projects['Turf Field'], ['2026-03-10 – 2026-03-12', HID, HID, HID, HID, HID, '10.0 hrs']), show(r.projects['Turf Field']));
        ok('Turf Lot: the entry-only truck hidden too',
          same(r.projects['Turf Lot'], ['2026-04-02 – 2026-04-03', HID, '$0.00', HID, '—', HID, '5.0 hrs']), show(r.projects['Turf Lot']));
        ok('Paving Lot: hidden though its answer carries no flag — its rows have no money keys',
          same(r.projects['Paving Lot'], ['2026-05-05', HID, HID, '—', '—', HID, '10.0 hrs']), show(r.projects['Paving Lot']));
        ok('totals: all hidden, hours kept', same(r.totals, [HID, HID, HID, HID, HID, '41.0 hrs']), show(r.totals));
        ok('the note', /^Some costs are hidden at your level/.test(r.note), r.note);
        ok('all four jobs listed, and not a dollar of hidden money drawn', Object.keys(r.projects).length === 4
          && !Object.values(r.projects).some(c => c.slice(1, 6).some(v => /\$/.test(v) && v !== '$0.00')), show(r.projects));
      });
      await step('Company Info → Kiewit Pinetree', async () => {
        await openKiewitLabor(page);
        const [c] = await readKiewit(page);
        ok('Labor Cost hidden, hours and IC kept',
          c && c.stats['Labor Cost'] === HID && c.stats['Labor Hours'] === '16.00 hrs' && c.stats.Intercompany === '$1,760.00', c && show(c.stats));
      });
      ok('no script errors', errors.length === 0, errors.join(' | '));
      await ctx.close();
    }

    // ════════════════════════════════════════════════════════════════════
    console.log('\nSales in Turf and Paving: their rows come without who worked, their hours or the machine');
    {
      const st = makeState('salesPeople');
      const { ctx, page, errors } = await openPage(browser, baseUrl, st);
      await step('Job Summary', async () => {
        const r = await runJobSummary(page, START, END);
        ok('the report rendered a table', !r.error, r.error);
        ok('all four jobs listed', same(Object.keys(r.projects).sort(), ['Paving Lot', 'Pinetree Bridge', 'Turf Field', 'Turf Lot']), show(Object.keys(r.projects)));
        for (const job of ['Turf Field', 'Turf Lot', 'Paving Lot']) {
          const c = r.projects[job] || [];
          ok(`${job}: the hours "${HID}", never 0.0 hrs`, c[6] === HID, show(c));
          ok(`${job}: the labor and machine cost hidden, never $0.00`, c[1] === HID && c[2] === HID, show(c));
        }
        ok('Pinetree Bridge (not sales there): its hours as before', (r.projects['Pinetree Bridge'] || [])[6] === '16.0 hrs', show(r.projects['Pinetree Bridge']));
        const turfSub = r.subtotals.find(x => /^Turf Subtotal/.test(x.label));
        ok('the Turf subtotal\'s hours hidden', turfSub && turfSub.cells[5] === HID, show(turfSub));
        ok('the totals: the hours sent, "+ hidden"', r.totals && r.totals[5] === '16.0 hrs + hidden', show(r.totals));
        ok('no hours drawn as 0.0', !/(^|[^0-9.])0\.0 hrs/.test(r.text), r.text.slice(0, 400));
        const x = await exportSheets(page);
        // Rows: Turf Field 5, Turf Lot 6, Paving Lot 7, Pinetree Bridge 8; hours in K.
        const k = x && x.s1 ? [5, 6, 7, 8].map(n => x.s1['K' + n]) : null;
        ok('the Excel export: a hidden hours cell is the text, not a 0; Pinetree\'s as sent', k && same(k, [HID, HID, HID, 16]), show(k));
      });
      ok('no script errors', errors.length === 0, errors.join(' | '));
      await ctx.close();
    }
  } finally {
    await browser.close();
    main.server.close();
    if (base) base.server.close();
  }

  console.log(`\n${failed === 0 ? '✅' : '❌'}  ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
