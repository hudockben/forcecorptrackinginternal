#!/usr/bin/env node
'use strict';
/**
 * The dust and trucking pages' list buttons, and trucking's report rows, reach
 * the name they stand for when it holds an apostrophe, a backslash or a line
 * break. In a real browser.
 *
 * Run: node scripts/test-list-buttons-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       default /opt/pw-browsers/chromium)
 *
 * Each of these passes a name to its handler as a '…' string inside an inline
 * onclick. The browser decodes the attribute and then reads it as JavaScript,
 * so the name has to be escaped for JavaScript as well as for HTML. Dust's
 * states list escaped it for HTML only, so an apostrophe ended the string and
 * the ✕ did nothing. Its materials, MU and employee lists, the trucking lists
 * panel and trucking's report rows escaped the apostrophe and nothing else: a
 * backslash then escaped the character after it (Calcium\Chloride arrived as
 * CalciumChloride, so nothing was removed, and an employee's rate was filed
 * under a name nobody has), a backslash at the end swallowed the closing
 * quote, and a line break was a syntax error. A domain-style sign-in such as
 * FCT\jsmith could not be unlinked.
 *
 * Checked over a stub server, on each page's real lists and handlers: every
 * ✕ removes its own name and only that one, an employee's rate is saved under
 * the employee's name, a unit's number reaches that unit, and a sign-in is
 * unlinked; on trucking's Equipment Utilization and Driver Performance, a
 * row opens its own breakdown. The page raises no error.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
// A name as it reads in this log: a line break in it shown as \n.
const show = s => JSON.stringify(s);

const ADMIN = { id: 7, userId: 7, username: 'office', role: 'admin', companyCode: 'FCT', companyName: 'Force Corp',
  isPlatformAdmin: true, allowedDivisions: ['dust', 'trucking'], divisionRoles: { dust: 'admin', trucking: 'admin' } };

async function openPage(browser, file, division) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ user, division }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { user: ADMIN, division });
  await page.route('**/api/**', route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/data/_batch') return json({ values: {} });
    if (p === '/api/data/_keys') return json({ prefix: u.searchParams.get('prefix') || '', ids: [] });
    if (p.startsWith('/api/data/')) return json(m === 'GET' ? { value: null, updated_at: null } : { ok: true });
    return json({ ok: true, value: null, user: null, users: [], employees: [], jobs: [], entries: [], rows: [], groups: [] });
  });
  await page.goto((await BASE) + '/' + file);
  await page.waitForFunction(() => document.readyState === 'complete', null, { timeout: 20000 });
  await sleep(1500);   // the boot's own loads settle before the lists are set
  return { page, errors };
}

// ── dust.html ─────────────────────────────────────────────────────────────────
const DUST = {
  materials: [`Kinkead's Lime`, 'Calcium\\Chloride', 'Ends With\\'],
  mu:        ['Back\\slash MU', 'Line\nBreak'],
  states:    [`O'Hare`, 'PA'],
  employees: [`O'Brien\\Jr`, 'Smith, Ann'],
};

async function dust(browser) {
  console.log('\ndust.html ▸ Manage Lists');
  const { page, errors } = await openPage(browser, 'dust.html', 'dust');
  await page.waitForFunction(() => typeof dustLists !== 'undefined' && typeof renderListPanels === 'function',
    null, { timeout: 20000 });
  const set = () => page.evaluate(L => {
    dustLists.materials = L.materials.slice();
    dustLists.mu        = L.mu.slice();
    dustLists.states    = L.states.slice();
    dustLists.employees = L.employees.slice();
    dustLists.employee_rates = {};
    renderListPanels();
  }, DUST);
  await set();

  // The ✕ beside a name: found by the name the row shows, then clicked.
  const removeVia = (panel, name) => page.evaluate(({ panel, name }) => {
    const item = [...document.querySelectorAll(`#li-${panel} .list-item`)]
      .find(it => it.querySelector('span').textContent === name);
    if (!item) return { found: false };
    item.querySelector('.remove-item').click();
    return { found: true, left: (dustLists[panel] || []).slice() };
  }, { panel, name });

  for (const panel of ['materials', 'mu', 'states', 'employees']) {
    for (const name of DUST[panel]) {
      await set();
      const r = await removeVia(panel, name);
      const want = DUST[panel].filter(n => n !== name);
      ok(`${panel}: the ✕ beside ${show(name)} removes it, and only it`,
        r.found && r.left.length === want.length && want.every(n => r.left.includes(n)), JSON.stringify(r));
    }
  }

  // The labour rate box saves under the employee it sits beside.
  for (const name of DUST.employees) {
    await set();
    const rates = await page.evaluate(name => {
      const item = [...document.querySelectorAll('#li-employees .list-item')]
        .find(it => it.querySelector('span').textContent === name);
      if (!item) return null;
      const box = item.querySelector('input[type=number]');
      box.value = '42.5';
      box.dispatchEvent(new Event('input'));
      return Object.assign({}, dustLists.employee_rates);
    }, name);
    ok(`employees: the rate typed beside ${show(name)} is saved under that name`,
      rates && rates[name] === 42.5 && Object.keys(rates).length === 1, JSON.stringify(rates));
  }
  ok('no page errors', errors.length === 0, errors.slice(0, 4).join(' | '));
  await page.close();
}

// ── trucking.html ─────────────────────────────────────────────────────────────
const DRIVERS = [`O'Hara, Sean`, 'Back\\Slash, Bob', 'Ends With\\', 'Line\nBreak, Lee'];
const UNITS   = ['Truck\\7', `Tom's Tandem`];
const LOGINS  = { 'FCT\\jsmith': `O'Hara, Sean`, 'plainuser': 'Back\\Slash, Bob' };
const today = new Date().toISOString().slice(0, 10);
const ENTRIES = [
  { id: 't1', actual_date: today, driver: 'Back\\Slash, Bob', unit: 'Truck\\7', customer: 'Kinkead', total_hours: 4, haul_fee: 100 },
  { id: 't2', actual_date: today, driver: `O'Hara, Sean`, unit: `Tom's Tandem`, customer: 'Kinkead', total_hours: 3, haul_fee: 100 },
  { id: 't3', actual_date: today, driver: 'Ends With\\', unit: 'Line\nBreak 9', customer: 'Kinkead', total_hours: 2, haul_fee: 100 },
];

async function trucking(browser) {
  console.log('\ntrucking.html ▸ Manage Lists');
  const { page, errors } = await openPage(browser, 'trucking.html', 'trucking');
  await page.waitForFunction(() => typeof divTruckLists !== 'undefined' && typeof listsOpenTab === 'function',
    null, { timeout: 20000 });
  const set = tab => page.evaluate(({ D, U, L, tab }) => {
    divTruckLists.drivers = D.slice();
    divTruckLists.units   = U.map(name => ({ name, number: '', type: '' }));
    divTruckLists.removed = { drivers: [], customers: [], units: [], materials: [] };
    driverLoginMap = Object.assign({}, L);
    _driverLoginsLoaded = true;
    listsOpenTab(tab);
  }, { D: DRIVERS, U: UNITS, L: LOGINS, tab });

  for (const name of DRIVERS) {
    await set('drivers');
    const r = await page.evaluate(name => {
      const item = [...document.querySelectorAll('#lists-panel-body .lists-item')]
        .find(it => it.querySelector('.li-name') && it.querySelector('.li-name').textContent === name);
      const btn = item && [...item.querySelectorAll('button')].find(b => /^removeFromList\(/.test(b.getAttribute('onclick') || ''));
      if (!btn) return { found: false };
      btn.click();
      return { found: true, left: divTruckLists.drivers.slice() };
    }, name);
    const want = DRIVERS.filter(n => n !== name);
    ok(`drivers: the ✕ beside ${show(name)} removes it, and only it`,
      r.found && r.left.length === want.length && want.every(n => r.left.includes(n)), JSON.stringify(r));
  }

  for (const name of UNITS) {
    await set('units');
    const r = await page.evaluate(name => {
      const item = [...document.querySelectorAll('#lists-panel-body .lists-item')]
        .find(it => it.querySelector('input.li-edit') && it.querySelector('input.li-edit').value === name);
      if (!item) return { found: false };
      const num = item.querySelector('input.li-num');
      num.value = '77';
      num.dispatchEvent(new Event('change'));
      const number = (divTruckLists.units.find(u => u.name === name) || {}).number;
      const again = [...document.querySelectorAll('#lists-panel-body .lists-item')]
        .find(it => it.querySelector('input.li-edit') && it.querySelector('input.li-edit').value === name);
      // The ✕, not the merge button that sits before it.
      const del = again && [...again.querySelectorAll('button')].find(b => /^removeUnit\(/.test(b.getAttribute('onclick') || ''));
      if (!del) return { found: true, number, del: false };
      del.click();
      return { found: true, number, left: divTruckLists.units.map(u => u.name) };
    }, name);
    ok(`units: the number typed beside ${show(name)} reaches that unit`, r.found && r.number === '77', JSON.stringify(r));
    ok('  and its ✕ removes it, and only it',
      r.found && !!r.left && r.left.length === UNITS.length - 1 && !r.left.includes(name), JSON.stringify(r));
  }

  for (const username of Object.keys(LOGINS)) {
    await set('logins');
    const r = await page.evaluate(username => {
      const item = [...document.querySelectorAll('#lists-panel-body .lists-item')]
        .find(it => it.querySelector('.li-name') && it.querySelector('.li-name').textContent.trim().replace(/\s+/g, ' ')
          .startsWith(username + ' →'));
      const btn = item && [...item.querySelectorAll('button')].find(b => /^unlinkDriverLogin\(/.test(b.getAttribute('onclick') || ''));
      if (!btn) return { found: false };
      btn.click();
      return { found: true, left: Object.keys(driverLoginMap) };
    }, username);
    ok(`sign-ins: Unlink beside ${show(username)} unlinks it, and only it`,
      r.found && r.left.length === Object.keys(LOGINS).length - 1 && !r.left.includes(username), JSON.stringify(r));
  }

  console.log('\ntrucking.html ▸ Equipment Utilization and Driver Performance');
  for (const [report, key] of [['equipment', 'unit'], ['driver', 'driver']]) {
    for (const name of [...new Set(ENTRIES.map(e => e[key]))]) {
      const r = await page.evaluate(({ E, report, name }) => {
        // expandedEquipRows and the rest are the page's own top-level
        // bindings, not properties of window, so each is named outright.
        divEntries = E.map(e => Object.assign({}, e));
        equipYearFilter = 'all';
        driverPerfYearFilter = 'all';
        const open = report === 'equipment' ? expandedEquipRows : expandedDriverRows;
        open.clear();
        if (report === 'equipment') renderEquipmentUtilization(); else renderDriverPerformance();
        const root = document.getElementById(report === 'equipment' ? 'sub-equipment-utilization' : 'sub-driver-performance');
        // The row whose name cell (the second; the first holds the caret)
        // starts with the name: the equipment row adds the unit's number.
        const row = [...root.querySelectorAll('tr[onclick]')]
          .find(tr => tr.cells.length > 1 && tr.cells[1].firstChild && tr.cells[1].firstChild.textContent.trim() === name);
        if (!row) return { found: false };
        row.click();
        const sub = document.getElementById((report === 'equipment' ? 'equ-sub-' : 'drv-sub-') + name);
        return { found: true, open: [...open], shown: !!sub && sub.style.display === 'table-row' };
      }, { E: ENTRIES, report, name }).catch(e => ({ error: e.message }));
      ok(`${report}: the row for ${show(name)} opens its own breakdown`,
        r.found && r.open.length === 1 && r.open[0] === name && r.shown, JSON.stringify(r));
    }
  }
  ok('no page errors', errors.length === 0, errors.slice(0, 4).join(' | '));
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try {
    await dust(browser);
    await trucking(browser);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
