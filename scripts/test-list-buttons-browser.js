#!/usr/bin/env node
'use strict';
/**
 * The dust and trucking pages' list buttons, and trucking's report rows, reach
 * the name they stand for when it holds an apostrophe, a backslash or a line
 * break; dust's reach the id they stand for, as stored, and its rate boxes
 * show stored rates as text. In a real browser.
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
 * Dust's equipment, customers, well pads, company men, cost codes and sub
 * codes are passed to their handlers by id, and /api/dust-config keeps
 * whatever ids and rates a save sent. The ids went into the handlers with no
 * escape at all, and the rates into their boxes' value="…" as markup, so a
 * crafted id or rate ran its script for whoever opened Manage Lists.
 *
 * Checked over a stub server, on each page's real lists and handlers: every
 * ✕ removes its own name and only that one, an employee's rate is saved under
 * the employee's name, a unit's number reaches that unit, and a sign-in is
 * unlinked; on trucking's Equipment Utilization and Driver Performance, a
 * row opens its own breakdown. On dust, with ids holding an apostrophe, a
 * backslash, a line break, or a quote and markup: every handler in the lists
 * parses, each box, arrow, ✕ and + Add reaches its own entry and only that
 * one, each rate box holds its stored rate as text, and nothing in an id or a
 * rate runs. The page raises no error.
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

// ── dust.html: ids and rates as stored ────────────────────────────────────────
// /api/dust-config keeps whatever a save sent: the ids of equipment, customers,
// well pads, company men, cost codes and sub codes, and every rate. Each id
// here holds an apostrophe, a backslash, a line break, or a quote and markup
// that end the attribute it sits in; so do the rates. A handler that broke
// did nothing, one that read a backslash as an escape reached nothing, and the
// markup ran.
const ran = tag => `"><img src=x onerror=window.__ran=(window.__ran||[]).concat(/${tag}/.source)>`;
const STORED = {
  equipment: [
    { id: `eq'1`, name: 'Water Truck 1', unit_number: 'U1', vehicle_rate: 10 },
    { id: 'eq\\2', name: 'Water Truck 2', unit_number: 'U2', vehicle_rate: '1' + ran('vehiclerate') },
    { id: 'eq\n3' + ran('equipmentid'), name: 'Water Truck 3', unit_number: 'U3', vehicle_rate: null },
  ],
  companies: [
    { id: `co'1`, name: 'Acme', tier: 'A', v1_rate: '2' + ran('v1rate'), v2_rate: '3' + ran('v2rate'), ub_rate: '4' + ran('ubrate'),
      men: [{ id: `m'1`, name: 'Ann' }, { id: 'm\\2', name: 'Bob' }],
      locations: [{ id: `l'1`, name: 'Pad A', state: 'PA' }, { id: 'l\n2' + ran('locationid'), name: 'Pad B', state: '' }] },
    { id: 'co\\2' + ran('companyid'), name: 'Beta', tier: 'B', v1_rate: 5, v2_rate: null, ub_rate: null,
      men: [{ id: 'm3' + ran('manid'), name: 'Cy' }], locations: [] },
  ],
  cost_codes: [
    { id: `cc'1`, code: '100', sub_codes: [{ id: `sc'1`, code: '100-1' }, { id: 'sc\\2' + ran('subcodeid'), code: '100-2' }] },
    { id: 'cc\n2' + ran('costcodeid'), code: '200', sub_codes: [] },
  ],
  employees: ['Ann Lee'],
  employee_rates: { 'Ann Lee': '7' + ran('employeerate') },
  states: ['OH', 'PA'],
};

async function dustStored(browser) {
  console.log('\ndust.html ▸ Manage Lists, with ids and rates as stored');
  const { page, errors } = await openPage(browser, 'dust.html', 'dust');
  await page.waitForFunction(() => typeof dustLists !== 'undefined' && typeof renderListPanels === 'function',
    null, { timeout: 20000 });
  // coExpanded and codeExpanded are the page's own top-level bindings.
  const set = () => page.evaluate(S => {
    Object.assign(dustLists, JSON.parse(JSON.stringify(S)));
    coExpanded.clear();
    codeExpanded.clear();
    renderListPanels();
  }, STORED);
  await set();
  await sleep(600);   // any <img src=x> an id or a rate made has failed by now

  const drawn = await page.evaluate(() => {
    const panels = ['li-equipment', 'li-companies', 'li-employees', 'li-codes'].map(id => document.getElementById(id));
    let handlers = 0;
    const broken = [];
    for (const p of panels) for (const el of p.querySelectorAll('*')) for (const a of el.getAttributeNames()) {
      if (!/^on/.test(a)) continue;
      handlers++;
      try { new Function(el.getAttribute(a)); } catch { broken.push(`${a}="${el.getAttribute(a).slice(0, 60)}"`); }
    }
    const boxes = sel => [...document.querySelectorAll(sel)].map(i => i.getAttribute('value'));
    return {
      handlers, broken,
      made: panels.flatMap(p => [...p.querySelectorAll('img')].map(e => e.outerHTML.slice(0, 60))),
      employee: boxes('#li-employees input[type=number]'),
      vehicle:  boxes('#li-equipment input[type=number]'),
      company:  boxes('#li-companies .company-rates-row input[type=number]'),
    };
  });
  ok('every handler in the lists reads as JavaScript', drawn.handlers >= 40 && drawn.broken.length === 0,
    `${drawn.handlers} handlers; ` + drawn.broken.slice(0, 3).join(' | '));
  ok('nothing in the lists is made from an id or a rate', drawn.made.length === 0, JSON.stringify(drawn.made.slice(0, 2)));
  const [A, B] = STORED.companies;
  ok('the employee\'s rate box holds the stored rate as its value, as text',
    JSON.stringify(drawn.employee) === JSON.stringify([STORED.employee_rates['Ann Lee']]), JSON.stringify(drawn.employee));
  ok('  and so do the equipment rate boxes',
    JSON.stringify(drawn.vehicle) === JSON.stringify(STORED.equipment.map(e => e.vehicle_rate == null ? '' : String(e.vehicle_rate))),
    JSON.stringify(drawn.vehicle));
  ok('  and each customer\'s V1, V2 and UB boxes',
    JSON.stringify(drawn.company) === JSON.stringify([A.v1_rate, A.v2_rate, A.ub_rate, '5', '', '']), JSON.stringify(drawn.company));

  // Equipment: the name, unit # and rate boxes reach their own entry, and the ✕
  // removes it.
  for (const eq of STORED.equipment) {
    await set();
    const r = await page.evaluate(name => {
      const it = [...document.querySelectorAll('#li-equipment .list-item')]
        .find(x => x.querySelector('input[type=text]').value === name);
      if (!it) return { found: false };
      const [nameBox, unitBox] = it.querySelectorAll('input[type=text]');
      const rateBox = it.querySelector('input[type=number]');
      unitBox.value = 'U9';    unitBox.dispatchEvent(new Event('input'));
      rateBox.value = '12.5';  rateBox.dispatchEvent(new Event('input'));
      nameBox.value = 'Renamed'; nameBox.dispatchEvent(new Event('input'));
      const after = dustLists.equipment.map(e => ({ id: e.id, name: e.name, unit: e.unit_number, rate: e.vehicle_rate }));
      it.querySelector('.remove-item').click();
      return { found: true, after, left: dustLists.equipment.map(e => e.id) };
    }, eq.name);
    const mine = r.found && r.after.find(e => e.id === eq.id);
    const rest = r.found && r.after.filter(e => e.id !== eq.id);
    ok(`equipment ${show(eq.id.slice(0, 5))}…: its name, unit # and rate boxes reach it, and only it`,
      !!mine && mine.name === 'Renamed' && mine.unit === 'U9' && mine.rate === 12.5
        && rest.every(e => e.name !== 'Renamed' && e.unit !== 'U9'), JSON.stringify(r.found ? r.after : r));
    ok('  and its ✕ removes it, and only it',
      r.found && r.left.length === STORED.equipment.length - 1 && !r.left.includes(eq.id), JSON.stringify(r.left));
  }

  // Customers: the arrow opens the right one; its name, tier and rate boxes, its
  // company men's and well pads' buttons, and its + Add buttons reach it.
  const company = (name, act) => page.evaluate(({ name, act }) => {
    const find = () => [...document.querySelectorAll('#li-companies .company-item')]
      .find(x => x.querySelector('.company-header input[type=text]').value === name);
    const it = find();
    if (!it) return { found: false };
    const type = (box, v, ev = 'input') => { box.value = v; box.dispatchEvent(new Event(ev)); };
    if (act === 'open') {
      it.querySelector('.company-chev').click();
      const again = find();
      return { found: true, open: !!again && !again.querySelector('.company-body').hidden, expanded: [...coExpanded] };
    }
    if (act === 'boxes') {
      const [nameBox, tierBox] = it.querySelectorAll('.company-header input[type=text]');
      type(tierBox, 'Z');
      it.querySelectorAll('.company-rates-row input[type=number]').forEach((b, i) => type(b, String(20 + i)));
      type(nameBox, 'Renamed');
      return { found: true, after: dustLists.companies.map(c => ({ id: c.id, name: c.name, tier: c.tier, rates: [c.v1_rate, c.v2_rate, c.ub_rate] })) };
    }
    if (act === 'add') {
      it.querySelector('.new-man-name-co').value = 'New Man';
      [...it.querySelectorAll('.btn-list-add')].find(b => /^addCompanyMan\(/.test(b.getAttribute('onclick'))).click();
      const it2 = find();
      it2.querySelector('.new-loc-name-co').value = 'New Pad';
      it2.querySelector('.new-loc-state-co').value = 'OH';
      [...it2.querySelectorAll('.btn-list-add')].find(b => /^addCompanyLocation\(/.test(b.getAttribute('onclick'))).click();
      return { found: true, men: dustLists.companies.map(c => [c.id, (c.men || []).map(m => m.name)]),
        locs: dustLists.companies.map(c => [c.id, (c.locations || []).map(l => l.name + '/' + l.state)]) };
    }
    if (act.man) {
      const m = [...it.querySelectorAll('.co-location-item')].find(x => x.querySelector('span') && x.querySelector('span').textContent === act.man);
      if (!m) return { found: false, man: false };
      m.querySelector('.remove-item').click();
      return { found: true, men: dustLists.companies.map(c => [c.id, (c.men || []).map(x => x.id)]) };
    }
    if (act.loc) {
      const l = [...it.querySelectorAll('.co-location-item')].find(x => x.querySelector('input[type=text]') && x.querySelector('input[type=text]').value === act.loc);
      if (!l) return { found: false, loc: false };
      type(l.querySelector('select'), 'OH', 'change');
      type(l.querySelector('input[type=text]'), 'Renamed Pad');
      const after = dustLists.companies.map(c => [c.id, (c.locations || []).map(x => x.name + '/' + x.state)]);
      l.querySelector('.remove-item').click();
      return { found: true, after, locs: dustLists.companies.map(c => [c.id, (c.locations || []).map(x => x.id)]) };
    }
    if (act === 'remove') {
      it.querySelector('.company-header .remove-item').click();
      return { found: true, left: dustLists.companies.map(c => c.id) };
    }
  }, { name, act });

  for (const co of STORED.companies) {
    const tag = show(co.id.slice(0, 5)) + '…';
    await set();
    let r = await company(co.name, 'open');
    ok(`customer ${tag}: its arrow opens it, and only it`,
      r.found && r.open && r.expanded.length === 1 && r.expanded[0] === co.id, JSON.stringify(r));
    await set();
    r = await company(co.name, 'boxes');
    const mine = r.found && r.after.find(c => c.id === co.id);
    ok('  its name, tier, V1, V2 and UB boxes reach it, and only it',
      !!mine && mine.name === 'Renamed' && mine.tier === 'Z' && JSON.stringify(mine.rates) === '[20,21,22]'
        && r.after.filter(c => c.id !== co.id).every(c => c.name !== 'Renamed' && c.tier !== 'Z'), JSON.stringify(r));
    for (const m of co.men) {
      await set();
      r = await company(co.name, { man: m.name });
      const men = r.found && r.men.find(([id]) => id === co.id);
      ok(`  the ✕ beside company man ${show(m.id.slice(0, 4))}… removes him, and only him`,
        !!men && men[1].length === co.men.length - 1 && !men[1].includes(m.id)
          && r.men.filter(([id]) => id !== co.id).every(([id, ids]) => ids.length === STORED.companies.find(c => c.id === id).men.length),
        JSON.stringify(r));
    }
    for (const l of co.locations) {
      await set();
      r = await company(co.name, { loc: l.name });
      const after = r.found && r.after.find(([id]) => id === co.id);
      const locs  = r.found && r.locs.find(([id]) => id === co.id);
      ok(`  well pad ${show(l.id.slice(0, 4))}…: its name box and state reach it`,
        !!after && after[1].includes('Renamed Pad/OH') && after[1].length === co.locations.length, JSON.stringify(r));
      ok('    and its ✕ removes it, and only it', !!locs && locs[1].length === co.locations.length - 1 && !locs[1].includes(l.id),
        JSON.stringify(r.locs));
    }
    await set();
    r = await company(co.name, 'add');
    const men  = r.found && r.men.filter(([, names]) => names.includes('New Man')).map(([id]) => id);
    const locs = r.found && r.locs.filter(([, names]) => names.includes('New Pad/OH')).map(([id]) => id);
    ok('  its + Add buttons add a company man and a well pad to it, and only it',
      !!men && JSON.stringify(men) === JSON.stringify([co.id]) && JSON.stringify(locs) === JSON.stringify([co.id]), JSON.stringify(r));
    await set();
    r = await company(co.name, 'remove');
    ok('  and its ✕ removes it, and only it',
      r.found && r.left.length === STORED.companies.length - 1 && !r.left.includes(co.id), JSON.stringify(r));
  }

  // Cost codes and their sub codes.
  for (const cc of STORED.cost_codes) {
    const tag = show(cc.id.slice(0, 5)) + '…';
    await set();
    const r = await page.evaluate(code => {
      const find = () => [...document.querySelectorAll('#li-codes .company-item')]
        .find(x => x.querySelector('.company-header input[type=text]').value === code);
      let it = find();
      if (!it) return { found: false };
      it.querySelector('.company-chev').click();
      it = find();
      const out = { found: true, open: !!it && !it.querySelector('.company-body').hidden, expanded: [...codeExpanded] };
      it.querySelector('.new-subcode-name').value = '999-9';
      [...it.querySelectorAll('.btn-list-add')].find(b => /^addSubCode\(/.test(b.getAttribute('onclick'))).click();
      out.added = dustLists.cost_codes.filter(c => (c.sub_codes || []).some(s => s.code === '999-9')).map(c => c.id);
      it = find();
      const box = it.querySelector('.company-header input[type=text]');
      box.value = 'Renamed'; box.dispatchEvent(new Event('input'));
      out.renamed = dustLists.cost_codes.filter(c => c.code === 'Renamed').map(c => c.id);
      it.querySelector('.company-header .remove-item').click();
      out.left = dustLists.cost_codes.map(c => c.id);
      return out;
    }, cc.code);
    ok(`cost code ${tag}: its arrow opens it, and only it`,
      r.found && r.open && r.expanded.length === 1 && r.expanded[0] === cc.id, JSON.stringify(r));
    ok('  its + Add adds a sub code to it, and only it', r.found && JSON.stringify(r.added) === JSON.stringify([cc.id]), JSON.stringify(r.added));
    ok('  its code box reaches it, and only it', r.found && JSON.stringify(r.renamed) === JSON.stringify([cc.id]), JSON.stringify(r.renamed));
    ok('  and its ✕ removes it, and only it',
      r.found && r.left.length === STORED.cost_codes.length - 1 && !r.left.includes(cc.id), JSON.stringify(r.left));
    for (const sc of cc.sub_codes) {
      await set();
      const s = await page.evaluate(({ code, sub }) => {
        const it = [...document.querySelectorAll('#li-codes .company-item')]
          .find(x => x.querySelector('.company-header input[type=text]').value === code);
        const row = it && [...it.querySelectorAll('.co-location-item')].find(x => x.querySelector('input').value === sub);
        if (!row) return { found: false };
        const box = row.querySelector('input');
        box.value = 'Renamed'; box.dispatchEvent(new Event('input'));
        const renamed = dustLists.cost_codes.flatMap(c => (c.sub_codes || []).filter(x => x.code === 'Renamed').map(x => x.id));
        row.querySelector('.remove-item').click();
        return { found: true, renamed, left: dustLists.cost_codes.flatMap(c => (c.sub_codes || []).map(x => x.id)) };
      }, { code: cc.code, sub: sc.code });
      ok(`  sub code ${show(sc.id.slice(0, 5))}…: its box reaches it, and its ✕ removes it, and only it`,
        s.found && JSON.stringify(s.renamed) === JSON.stringify([sc.id])
          && s.left.length === STORED.cost_codes.reduce((n, c) => n + c.sub_codes.length, 0) - 1 && !s.left.includes(sc.id),
        JSON.stringify(s));
    }
  }

  const left = await page.evaluate(() => (window.__ran || []).slice());
  ok('nothing in an id or a rate ran', left.length === 0, JSON.stringify(left));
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
    await dustStored(browser);
    await trucking(browser);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
