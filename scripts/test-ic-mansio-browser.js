#!/usr/bin/env node
'use strict';
/**
 * Kiewit Mansio on the Intercompany page, in a real browser.
 *
 * Run: node scripts/test-ic-mansio-browser.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *      PW_CHROMIUM=/path/to/chrome picks the browser binary;
 *      PAGES_ROOT=/dir serves intercompany.html from another copy — an older
 *      checkout, which has no Kiewit Mansio, fails these checks;
 *      BASE_ROOT=/dir also opens that copy's intercompany.html on the same
 *      data and checks the Kiewit Pinetree sub-tab comes out byte for byte the
 *      same there as here.
 *
 * Kiewit Mansio is a second Kiewit division, built like Kiewit Pinetree. On
 * this page that means:
 *
 *   Company Info — a Kiewit Mansio sub-tab right after Kiewit Pinetree, in
 *   Pinetree's colour: the division's own labor, pulled from
 *   daily-rows?division=mansio (labor rows only — a material row carries no
 *   hours), named from its own fct_mansio_project_ blobs, grouped by project
 *   and billed at its own IC labor rate. The rate is saved as mansioLabor in
 *   the shared rates blob, beside kiewitLabor and with it untouched, and read
 *   back from there by the next person to open the page; moving it changes
 *   Mansio's figures and none of Pinetree's. The project dropdown lists
 *   Mansio's jobs and filters to one. Pinetree reads only its own division,
 *   at its own rate.
 *   The minute's poll picks up new Mansio labor while its sub-tab is open,
 *   and leaves the division alone while another sub-tab is.
 *   Someone with no Kiewit Mansio role gets a 403 from the division: the
 *   sub-tab says there is no Kiewit Mansio labor, and Pinetree and the
 *   Reports carry on without it.
 *
 *   Reports → Job Summary — Mansio's daily rows and trucking are pulled in
 *   beside Turf, Paving and Kiewit Pinetree, its job names resolved from its
 *   fct_mansio_project_ blobs, and its jobs listed under their own Kiewit
 *   Mansio group (a Kiewit Mansio tag on each, a Kiewit Mansio subtotal) —
 *   not under Turf, which takes every row no other division claims. The
 *   Excel export carries the group too.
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

// ── The data: one job per division, two on Kiewit Mansio ──────────────────
// The clock is held at mid-June 2026, so the page's default range (this
// year) holds every row.
const NOW = new Date('2026-06-15T12:00:00');
const RAMP = 'Mansio <Ramp> & "Deck"';   // markup in a name must stay text

const ROWS = {
  turf: [
    { id: 't-1', _projectId: 't1', date: '2026-03-10', labor_hours: '5', rate: '30', employee: 'Terry Turf', cost_code: '100', sub_code: 'Turf' },
  ],
  paving: [],
  kiewit: [
    { id: 'k-1', _projectId: 'k1', date: '2026-03-04', labor_hours: '10', rate: '45', employee: 'Pat Pine', cost_code: '200', sub_code: 'Forms' },
    { id: 'k-2', _projectId: 'k1', date: '2026-04-09', labor_hours: '6',  rate: '45', employee: 'Pat Pine', cost_code: '200', sub_code: 'Forms', timesheet_entry_id: 41 },
  ],
  mansio: [
    { id: 'm-1', _projectId: 'm1', date: '2026-03-02', labor_hours: '8',   rate: '40', employee: 'Max Mansio', cost_code: '300', sub_code: 'Grade' },
    { id: 'm-2', _projectId: 'm1', date: '2026-05-11', labor_hours: '4.5', rate: '40', employee: 'Max Mansio', cost_code: '300', sub_code: 'Grade', timesheet_entry_id: 77 },
    { id: 'm-3', _projectId: 'm2', date: '2026-04-20', labor_hours: '10',  rate: '38', employee: 'Lee Ramp',   cost_code: '310', sub_code: 'Pour' },
    // A material row: no hours, so nothing to bill at a labor rate.
    { id: 'm-4', _projectId: 'm2', date: '2026-04-21', labor_hours: '0', quantity: '5', total_cost: '900', cost_code: '320', sub_code: 'Rebar' },
  ],
};
const TRUCKING = {
  turf: [], paving: [], kiewit: [],
  mansio: [{ id: 'mt-1', project_id: 'm2', date: '2026-04-22', truck_type: 'Tri Axle', rate: '100', hours: '3' }],
};
const TURF_PROJECTS = [{ id: 't1', 'project-name': 'Turf Field', 'job-number': 'T-1' }];
const BLOBS = {
  fct_kiewit_project_k1: { id: 'k1', 'project-name': 'Pinetree Bridge', 'job-number': 'K-101' },
  fct_mansio_project_m1: { id: 'm1', 'project-name': 'Mansio Yard',     'job-number': 'M-201' },
  fct_mansio_project_m2: { id: 'm2', 'project-name': RAMP,              'job-number': 'M-202' },
};
const RATES = { truck: 150, labor: 95, dust: 0.05, ub: 0.4, quarryLabor: 121, kiewitLabor: 110, mansioLabor: 95 };

function makeState(over = {}) {
  return {
    rows: clone(ROWS), trucking: clone(TRUCKING), rates: clone(RATES),
    mansioStatus: 200, requests: [], batchKeys: [], puts: [], unknown: [],
    ...over,
  };
}

async function openPage(browser, baseUrl, st) {
  const ctx  = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  page.setDefaultTimeout(T);   // nothing here should take long; an old page fails fast
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.clock.setFixedTime(NOW);
  await page.addInitScript(() => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ username: 'tester', role: 'admin', companyCode: 'FC', companyName: 'Test Co' }));
    localStorage.setItem('fct_division', 'intercompany');
    ['intercompany', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The minute's poll is kept for the test to run when it chooses.
    window.__icPolls = [];
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => {
      if (ms === 60000) { window.__icPolls.push(fn); return 0; }
      return every(fn, ms, ...rest);
    };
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
      if (div === 'mansio' && st.mansioStatus !== 200) return json({ error: 'Forbidden' }, st.mansioStatus);
      return json({ rows: clone((st.rows[div] || []).filter(r => !since || r.date >= since)), hasMore: false });
    }
    if (p === '/api/trucking' && m === 'GET') {
      if (div === 'mansio' && st.mansioStatus !== 200) return json({ error: 'Forbidden' }, st.mansioStatus);
      return json({ truckingEntries: clone(st.trucking[div] || []) });
    }
    if (p === '/api/projects')    return json({ projects: clone(TURF_PROJECTS) });
    if (p === '/api/dust-config') return json({ settings: {}, lists: { companies: [] } });
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',').filter(Boolean);
      st.batchKeys.push(...keys);
      const values = {};
      keys.forEach(k => { if (BLOBS[k]) values[k] = clone(BLOBS[k]); });
      return json({ values });
    }
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      if (m === 'PUT') {
        let body = {};
        try { body = JSON.parse(req.postData() || '{}'); } catch {}
        st.puts.push({ key, value: body.value });
        if (key === 'fct_intercompany_rates') st.rates = body.value;
        return json({ ok: true });
      }
      if (key === 'fct_intercompany_rates') return json({ value: clone(st.rates) });
      return json({ value: null });
    }
    st.unknown.push(m + ' ' + p);
    return json({});
  });
  await page.goto(baseUrl + '/intercompany.html');
  await page.waitForFunction(() => typeof switchTab === 'function');
  return { ctx, page, errors };
}

async function openCompanyInfo(page) {
  await page.click('.tab-btn[data-tab="company-info"]');
  await page.waitForFunction(() => {
    const s = document.querySelector('#ciBody .ci-empty strong');
    return !s || s.textContent !== 'Loading';
  }, null, { timeout: T });
}

async function openSubTab(page, id) {
  await page.click('#' + id, { timeout: T });
  await page.waitForFunction(() => {
    const s = document.querySelector('#ciBody .ci-empty strong');
    return !s || s.textContent !== 'Loading';
  }, null, { timeout: T });
}

// The cards on the Company Info body: name, each stat by its label, and the
// division label the section carries.
function readCards(page) {
  return page.$$eval('#ciBody .ci-co-card', cards => cards.map(c => {
    const stats = {};
    c.querySelectorAll('.ci-co-stat').forEach(s => {
      stats[s.querySelector('.ci-co-stat-lbl').textContent.trim()] = s.querySelector('.ci-co-stat-val').textContent.trim();
    });
    const lbl = c.querySelector('.ci-div-label');
    return {
      name: c.querySelector('.ci-co-name').textContent,
      ...stats,
      label: lbl ? lbl.className : '',
      detIds: [...c.querySelectorAll('.ci-mdet-row')].map(r => r.id),
    };
  }));
}

const emptyText = page => page.$eval('#ciBody', b => {
  const e = b.querySelector('.ci-empty');
  return e ? e.textContent.replace(/\s+/g, ' ').trim() : '';
});

async function step(label, fn) {
  try { await fn(); }
  catch (e) { ok(label, false, e.message.split('\n')[0]); }
}

// ── The Job Summary, read off the table: each project row with the group it
//    sits in, each subtotal, and the totals row. ──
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
    const cells = tr => [...tr.children].map(td => td.textContent.trim());
    const out = { projects: [], subtotals: [], totals: null, error: '' };
    const tbl = b.querySelector('table');
    if (!tbl) { out.error = b.textContent.trim(); return out; }
    let pending = [];
    tbl.querySelectorAll('tbody tr').forEach(tr => {
      if (tr.classList.contains('js-subtotal')) {
        const c = cells(tr);
        out.subtotals.push({ label: c[0], cells: c.slice(2) });
        pending.forEach(p => { p.group = c[0].split(' Subtotal')[0]; });
        pending = [];
        return;
      }
      const tag = tr.querySelector('.div-tag');
      const nameCell = tr.children[0].cloneNode(true);
      nameCell.querySelectorAll('.div-tag, .js-jobno').forEach(e => e.remove());
      const row = {
        name: nameCell.textContent.trim(),
        tag: tag ? tag.className.replace(/\s*js-inline\s*/, ' ').trim() : '',
        tagText: tag ? tag.textContent : '',
        cells: cells(tr).slice(1),
        group: null,
      };
      out.projects.push(row);
      pending.push(row);
    });
    const tf = tbl.querySelector('tfoot tr');
    out.totals = tf ? cells(tf) : null;
    return out;
  });
}

(async () => {
  const exe = fs.existsSync(CHROME) ? CHROME : undefined;
  const browser = await chromium.launch({ executablePath: exe });
  const main = serve(ROOT);
  const baseUrl = await main.url;
  console.log('Serving ' + ROOT + (BASE_ROOT ? ' (and ' + BASE_ROOT + ' to compare Pinetree)' : ''));

  try {
    // ════════════════════════════════════════════════════════════════════
    console.log('\nCompany Info — the Kiewit Mansio sub-tab');
    const st = makeState();
    const { ctx, page, errors } = await openPage(browser, baseUrl, st);
    await openCompanyInfo(page);

    const bar = await page.$$eval('.ci-subtab-bar .ci-subtab-btn', bs => bs.map(b => ({ id: b.id, text: b.textContent.trim() })));
    const iK = bar.findIndex(b => b.id === 'ciSubKiewit');
    const iM = bar.findIndex(b => b.id === 'ciSubMansio');
    ok('a Kiewit Mansio sub-tab sits right after Kiewit Pinetree',
      iK >= 0 && iM === iK + 1 && bar[iM].text === 'Kiewit Mansio', show(bar.map(b => b.text)));
    const fits = await page.$eval('.ci-subtab-bar', b => b.scrollWidth <= b.clientWidth);
    ok('the sub-tab bar still fits on a desktop screen', fits);
    // On a tablet held upright the seven sub-tabs are wider than the screen:
    // the bar scrolls, the page does not.
    await page.setViewportSize({ width: 768, height: 1000 });
    const narrow = await page.evaluate(() => {
      const b = document.querySelector('.ci-subtab-bar');
      return { bar: b.scrollWidth > b.clientWidth, page: document.documentElement.scrollWidth > window.innerWidth };
    });
    ok('at 768px the sub-tab bar scrolls rather than the page', !narrow.page, show(narrow));
    await page.setViewportSize({ width: 1440, height: 1000 });

    await step('the Kiewit Mansio sub-tab opens', async () => {
      await openSubTab(page, 'ciSubMansio');
      const s = await page.evaluate(() => ({
        btn: document.getElementById('ciSubMansio').className,
        pine: document.getElementById('ciSubKiewit').className,
        group: getComputedStyle(document.getElementById('ciMansioRatesGroup')).display,
        kGroup: getComputedStyle(document.getElementById('ciKiewitRatesGroup')).display,
        rate: document.getElementById('ciMansioLaborRate').value,
      }));
      ok('its button is the one lit', s.btn === 'ci-subtab-btn st-mansio' && s.pine === 'ci-subtab-btn', show(s));
      ok('its own IC labor rate shows, Pinetree\'s does not', s.group !== 'none' && s.kGroup === 'none', show(s));
      ok('the rate is the one saved for Kiewit Mansio (95), not Pinetree\'s (110)', s.rate === '95', s.rate);
      const colours = await page.evaluate(() => {
        const c = sel => { const e = document.createElement('span'); e.className = sel; document.body.appendChild(e);
          const cs = getComputedStyle(e); const v = [cs.color, cs.backgroundColor, cs.borderBottomColor]; e.remove(); return v; };
        return {
          btn:   [c('ci-subtab-btn st-mansio'), c('ci-subtab-btn st-kiewit')],
          label: [c('ci-div-label mansio'),     c('ci-div-label kiewit')],
          tag:   [c('div-tag mansio'),          c('div-tag kiewit')],
        };
      });
      ok('the tab, its section label and its report tag wear Pinetree\'s colour',
        same(colours.btn[0], colours.btn[1]) && same(colours.label[0], colours.label[1]) && same(colours.tag[0], colours.tag[1])
        && colours.tag[0][0] === 'rgb(139, 92, 246)', show(colours));
    });

    await step('Kiewit Mansio labor is listed by project', async () => {
      const cards = await readCards(page);
      ok('one card per Mansio job, biggest IC first, named from fct_mansio_project_ blobs',
        same(cards.map(c => c.name), ['Mansio Yard', RAMP]), show(cards.map(c => c.name)));
      const yard = cards[0] || {}, ramp = cards[1] || {};
      ok('Mansio Yard: 2 entries, 12.50 hrs, $500.00 labor, IC = 12.5 hrs × $95 = $1,187.50',
        yard.Entries === '2' && yard['Labor Hours'] === '12.50 hrs' && yard['Labor Cost'] === '$500.00' && yard.Intercompany === '$1,187.50', show(yard));
      ok('the Ramp: its material row (no hours) is not billed — 1 entry, IC = 10 hrs × $95 = $950.00',
        ramp.Entries === '1' && ramp['Labor Hours'] === '10.00 hrs' && ramp.Intercompany === '$950.00', show(ramp));
      ok('a name with markup in it stays text', await page.$('#ciBody ramp') === null);
      ok('the sections carry the Mansio label and their own ids',
        yard.label === 'ci-div-label mansio' && same(yard.detIds, ['ci-km-0-m0', 'ci-km-0-m1']) && same(ramp.detIds, ['ci-km-1-m0']),
        show([yard.label, yard.detIds, ramp.detIds]));
      ok('the entry count is Mansio\'s', (await page.textContent('#ciCount')) === '3 entries', await page.textContent('#ciCount'));
      const projects = await page.$$eval('#ciCoFilter option', os => os.map(o => o.value));
      ok('the project dropdown lists Mansio\'s jobs, not Pinetree\'s',
        projects.includes('m1') && projects.includes('m2') && !projects.includes('k1'), show(projects));
      const keys = st.batchKeys.filter(k => /m[12]$/.test(k));
      ok('the names were read from fct_mansio_project_ keys only',
        keys.includes('fct_mansio_project_m1') && keys.includes('fct_mansio_project_m2')
        && !keys.some(k => /^fct_(kiewit_)?project_m/.test(k)), show(keys));
      ok('the labor came from the mansio division', st.requests.some(r => /^GET \/api\/daily-rows\?division=mansio&/.test(r)));

      // A month opens to its entries, each billed at the Mansio rate.
      await page.click('#ciBody .ci-co-card:first-child .ci-month-row >> nth=1');
      const det = await page.evaluate(() => {
        const d = document.getElementById('ci-km-0-m1');
        return { open: d.classList.contains('open'), ic: [...d.querySelectorAll('.ci-detail-table tbody tr')].map(tr => tr.lastElementChild.textContent.trim()) };
      });
      ok('May opens to its entry: 4.5 hrs × $95 = $427.50', det.open && same(det.ic, ['$427.50']), show(det));

      await page.selectOption('#ciCoFilter', 'm2');
      const one = await readCards(page);
      ok('picking a job shows that job alone',
        same(one.map(c => c.name), [RAMP]) && (await page.textContent('#ciCount')) === '1 entry', show(one.map(c => c.name)));
      await page.selectOption('#ciCoFilter', 'all');
    });

    await step('the Mansio rate is its own', async () => {
      const before = st.puts.filter(p => p.key === 'fct_intercompany_rates').length;
      await page.fill('#ciMansioLaborRate', '100');
      const deadline = Date.now() + T;
      while (st.puts.filter(p => p.key === 'fct_intercompany_rates').length === before && Date.now() < deadline) await page.waitForTimeout(25);
      const put = st.puts.filter(p => p.key === 'fct_intercompany_rates').pop();
      const v = put && put.value || {};
      ok('the change is saved to the shared rates blob as mansioLabor', v.mansioLabor === 100, show(v));
      ok('…beside the other rates, Pinetree\'s untouched',
        v.kiewitLabor === 110 && v.quarryLabor === 121 && v.truck === 150 && v.labor === 95, show(v));
      const ls = await page.evaluate(() => [localStorage.getItem('ic_mansio_labor_rate'), localStorage.getItem('ic_kiewit_labor_rate')]);
      ok('and kept in the browser under ic_mansio_labor_rate', same(ls, ['100', '110']), show(ls));
      const cards = await readCards(page);
      ok('Mansio\'s IC totals follow: 12.5 × $100 = $1,250.00, 10 × $100 = $1,000.00',
        same(cards.map(c => c.Intercompany), ['$1,250.00', '$1,000.00']), show(cards.map(c => c.Intercompany)));
    });

    await step('the Kiewit Pinetree sub-tab is Pinetree\'s alone', async () => {
      await openSubTab(page, 'ciSubKiewit');
      const cards = await readCards(page);
      ok('Pinetree shows its own job only', same(cards.map(c => c.name), ['Pinetree Bridge']), show(cards.map(c => c.name)));
      const c = cards[0] || {};
      ok('at its own rate: 16 hrs × $110 = $1,760.00 — the Mansio change did not touch it',
        c.Intercompany === '$1,760.00' && c['Labor Hours'] === '16.00 hrs' && c.Entries === '2', show(c));
      ok('its sections keep Pinetree\'s label and ids',
        c.label === 'ci-div-label kiewit' && same(c.detIds, ['ci-kw-0-m0', 'ci-kw-0-m1']), show([c.label, c.detIds]));
      ok('the rate box shown is Pinetree\'s, at 110',
        await page.evaluate(() => getComputedStyle(document.getElementById('ciKiewitRatesGroup')).display !== 'none'
          && getComputedStyle(document.getElementById('ciMansioRatesGroup')).display === 'none'
          && document.getElementById('ciKiewitLaborRate').value === '110'));
    });

    await step('the minute\'s poll', async () => {
      await openSubTab(page, 'ciSubMansio');
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      st.rows.mansio.push({ id: 'm-5', _projectId: 'm1', date: '2026-06-01', labor_hours: '2', rate: '40', employee: 'Max Mansio', cost_code: '300', sub_code: 'Grade' });
      await page.evaluate(() => Promise.all(window.__icPolls.map(f => f())));
      await page.waitForFunction(() => /14\.50 hrs/.test(document.getElementById('ciBody').textContent), null, { timeout: T });
      const cards = await readCards(page);
      ok('with Mansio open, new Mansio labor comes in: Mansio Yard 14.5 hrs × $100 = $1,450.00',
        cards[0] && cards[0]['Labor Hours'] === '14.50 hrs' && cards[0].Intercompany === '$1,450.00', show(cards[0]));
      await openSubTab(page, 'ciSubKiewit');
      const asked = st.requests.filter(r => /division=mansio/.test(r)).length;
      await page.evaluate(() => Promise.all(window.__icPolls.map(f => f())));
      await page.waitForTimeout(100);
      ok('with Pinetree open, the poll does not read Kiewit Mansio',
        st.requests.filter(r => /division=mansio/.test(r)).length === asked);
    });

    ok('no script errors', errors.length === 0, errors.join(' | '));
    await ctx.close();

    // ════════════════════════════════════════════════════════════════════
    console.log('\nCompany Info — the Mansio rate read back by the next person');
    await step('the saved rate is read back', async () => {
      const st2 = makeState({ rates: { ...RATES, mansioLabor: 100 } });
      const { ctx: c2, page: p2, errors: e2 } = await openPage(browser, baseUrl, st2);
      await openCompanyInfo(p2);
      await openSubTab(p2, 'ciSubMansio');
      ok('a fresh browser reads mansioLabor from the shared blob: the box says 100',
        (await p2.inputValue('#ciMansioLaborRate')) === '100', await p2.inputValue('#ciMansioLaborRate'));
      const cards = await readCards(p2);
      ok('and bills at it: $1,250.00 and $1,000.00', same(cards.map(c => c.Intercompany), ['$1,250.00', '$1,000.00']), show(cards.map(c => c.Intercompany)));
      ok('no script errors', e2.length === 0, e2.join(' | '));
      await c2.close();
    });

    // ════════════════════════════════════════════════════════════════════
    console.log('\nReports — Job Summary groups Kiewit Mansio on its own');
    await step('the Job Summary', async () => {
      const st3 = makeState();
      const { ctx: c3, page: p3, errors: e3 } = await openPage(browser, baseUrl, st3);
      const rep = await runJobSummary(p3, '2026-01-01', '2026-06-30');
      ok('the report ran', !rep.error, rep.error);
      ok('Mansio\'s rows and trucking were asked for',
        st3.requests.some(r => /^GET \/api\/daily-rows\?division=mansio&since=2026-01-01/.test(r))
        && st3.requests.some(r => r === 'GET /api/trucking?division=mansio'));
      const byName = Object.fromEntries(rep.projects.map(p => [p.name, p]));
      ok('every job is listed once',
        same(rep.projects.map(p => p.name).sort(), ['Mansio Yard', RAMP, 'Pinetree Bridge', 'Turf Field'].sort()), show(rep.projects.map(p => p.name)));
      ok('the groups run Turf, Kiewit Pinetree, Kiewit Mansio',
        same(rep.subtotals.map(s => s.label), ['Turf Subtotal — 1 project', 'Kiewit Pinetree Subtotal — 1 project', 'Kiewit Mansio Subtotal — 2 projects']),
        show(rep.subtotals.map(s => s.label)));
      const yard = byName['Mansio Yard'] || {}, ramp = byName[RAMP] || {};
      ok('the Mansio jobs sit in the Kiewit Mansio group, not Turf',
        yard.group === 'Kiewit Mansio' && ramp.group === 'Kiewit Mansio', show([yard.group, ramp.group]));
      ok('each wears a Kiewit Mansio tag', yard.tag === 'div-tag mansio' && yard.tagText === 'Kiewit Mansio'
        && ramp.tag === 'div-tag mansio' && ramp.tagText === 'Kiewit Mansio', show([yard.tag, yard.tagText, ramp.tag]));
      ok('Turf holds Turf alone', byName['Turf Field'] && byName['Turf Field'].group === 'Turf' && byName['Turf Field'].tag === 'div-tag turf');
      ok('Pinetree holds Pinetree alone', byName['Pinetree Bridge'] && byName['Pinetree Bridge'].group === 'Kiewit Pinetree'
        && byName['Pinetree Bridge'].tagText === 'Kiewit Pinetree');
      ok('the job names came from fct_mansio_project_ blobs',
        st3.batchKeys.includes('fct_mansio_project_m1') && st3.batchKeys.includes('fct_mansio_project_m2')
        && !st3.batchKeys.some(k => /^fct_(kiewit_)?project_m/.test(k)), show(st3.batchKeys));
      ok('a name with markup in it stays text', await p3.$('#jsSummaryBody ramp') === null);
      ok('Mansio Yard: $500.00 labor over 12.5 hrs',
        same(yard.cells, ['2026-03-02 – 2026-05-11', '$500.00', '$0.00', '—', '—', '$500.00', '12.5 hrs']), show(yard.cells));
      ok('the Ramp: $380.00 labor plus its Mansio tri-axle haul, $300.00',
        same(ramp.cells, ['2026-04-20 – 2026-04-22', '$380.00', '$0.00', '—', '$300.00', '$680.00', '10.0 hrs']), show(ramp.cells));
      const sub = rep.subtotals.find(s => s.label.startsWith('Kiewit Mansio')) || {};
      ok('the Kiewit Mansio subtotal adds the two',
        same(sub.cells, ['$880.00', '$0.00', '—', '$300.00', '$1,180.00', '22.5 hrs']), show(sub.cells));
      const turf = rep.subtotals.find(s => s.label.startsWith('Turf')) || {};
      ok('the Turf subtotal has nothing of Mansio\'s in it',
        same(turf.cells, ['$150.00', '$0.00', '—', '—', '$150.00', '5.0 hrs']), show(turf.cells));
      ok('the totals row counts all four jobs',
        same(rep.totals, ['TOTALS — 4 projects', '—', '$1,750.00', '$0.00', '—', '$300.00', '$2,050.00', '43.5 hrs']), show(rep.totals));
      const x = await p3.evaluate(() => _jsReport && {
        divisions: _jsReport.divisions.map(d => d.label),
        rows: _jsReport.rows.map(r => [r.name, r.division, r.divLabel]),
      });
      ok('the Excel export carries the Kiewit Mansio group',
        x && same(x.divisions, ['Turf', 'Kiewit Pinetree', 'Kiewit Mansio'])
        && x.rows.filter(r => r[2] === 'Kiewit Mansio').map(r => r[0]).sort().join('|') === ['Mansio Yard', RAMP].sort().join('|')
        && x.rows.filter(r => r[1] === 'mansio').every(r => r[2] === 'Kiewit Mansio'), show(x));
      ok('no script errors', e3.length === 0, e3.join(' | '));
      await c3.close();
    });

    // ════════════════════════════════════════════════════════════════════
    console.log('\nNo Kiewit Mansio role — the division answers 403');
    await step('without a Mansio role', async () => {
      const st4 = makeState({ mansioStatus: 403 });
      const { ctx: c4, page: p4, errors: e4 } = await openPage(browser, baseUrl, st4);
      await openCompanyInfo(p4);
      await openSubTab(p4, 'ciSubMansio');
      const empty = await emptyText(p4);
      ok('the Mansio sub-tab says there is no Kiewit Mansio labor', /^No Kiewit Mansio Entries No Kiewit Mansio labor yet\./.test(empty), empty);
      await openSubTab(p4, 'ciSubKiewit');
      const cards = await readCards(p4);
      ok('Pinetree carries on', same(cards.map(c => c.name), ['Pinetree Bridge']), show(cards.map(c => c.name)));
      const rep = await runJobSummary(p4, '2026-01-01', '2026-06-30');
      ok('the Job Summary runs without Mansio',
        !rep.error && same(rep.subtotals.map(s => s.label), ['Turf Subtotal — 1 project', 'Kiewit Pinetree Subtotal — 1 project']),
        rep.error || show(rep.subtotals.map(s => s.label)));
      ok('no script errors', e4.length === 0, e4.join(' | '));
      await c4.close();
    });

    // ════════════════════════════════════════════════════════════════════
    if (BASE_ROOT) {
      console.log('\nKiewit Pinetree, byte for byte against ' + BASE_ROOT);
      const base = serve(BASE_ROOT);
      const baseU = await base.url;
      await step('Pinetree is unchanged', async () => {
        const read = async url => {
          const s = makeState();
          const { ctx: c, page: p } = await openPage(browser, url, s);
          await openCompanyInfo(p);
          await openSubTab(p, 'ciSubKiewit');
          const out = await p.evaluate(() => ({
            body: document.getElementById('ciBody').innerHTML,
            count: document.getElementById('ciCount').textContent,
            filter: document.getElementById('ciCoFilter').innerHTML,
          }));
          await p.selectOption('#ciCoFilter', 'k1');
          out.filtered = await p.evaluate(() => document.getElementById('ciBody').innerHTML);
          await c.close();
          return out;
        };
        const [mine, theirs] = await Promise.all([read(baseUrl), read(baseU)]);
        ok('the Kiewit Pinetree sub-tab renders the same HTML', mine.body === theirs.body && mine.body.length > 1000,
          mine.body.length + ' vs ' + theirs.body.length + ' chars');
        ok('…the same entry count and project dropdown', mine.count === theirs.count && mine.filter === theirs.filter,
          show([mine.count, theirs.count]));
        ok('…and the same when filtered to one job', mine.filtered === theirs.filtered);
      });
      base.server.close();
    }
  } finally {
    await browser.close();
    main.server.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
