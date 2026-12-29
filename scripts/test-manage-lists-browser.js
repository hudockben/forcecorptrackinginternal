#!/usr/bin/env node
'use strict';
/**
 * Manage Dropdown Lists, in a real browser: can a machine be taken off the list?
 *
 * Run: node scripts/test-manage-lists-browser.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *
 * The modal's ✕, its inline edits and its confirm popover are all wired by
 * delegation on the modal's body. On tracker.html that body was looked up as
 * the FIRST '.modal-body' on the page — and when the CRM Lists modal was added
 * above it in the markup, every handler quietly moved there. Nothing threw:
 * ✕ on an equipment row did nothing, a cost typed into a row was never saved,
 * and ✕ in CRM Lists raised a second, stray "Are you sure?". A suite that lifts
 * functions out of the page cannot see that; only clicking can.
 *
 * Also covered: a double-click on ✕. The handler used to keep an "already
 * open" flag that a click elsewhere never cleared, and the second click of a
 * double-click IS a click elsewhere — so the popover flashed, vanished, and
 * that row's ✕ stayed dead until the list was redrawn.
 *
 * Run against all three division pages, which carry the same modal.
 *
 * Also: a machine from the equipment register (register: true) keeps the
 * sheet's name — shown as text, a Register tag, no ✕ — and stays as it was
 * after other edits. Its rate is the division's to set: typed in, it is sent
 * as one set of the rate and the server (its install rule, run here by the
 * stand-in) keeps it as the division's own, with the sheet's rate beside it;
 * Use sheet rate puts the sheet's back. The Quarry's Manage Lists shows the
 * tag in place of Delete.
 *
 * From build 6 every change here is one operation on the list as stored
 * (POST /api/data/<key>), answered by a stand-in that runs the server's own
 * rules (scripts/lib/list-stub.js); no whole save of the lists is sent.
 *
 * Harness traps (see test-haul-browser.js): served over HTTP, not file://, and
 * fct_division must match the page or it bounces to divisions.html.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const { listServer } = require('./lib/list-stub');

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
    res.writeHead(404); return res.end('no');
  }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const TOKEN = 'x.y.z';
const PAGES = [
  { file: 'tracker.html',         division: 'turf',   listsKey: 'fct_lists',        crm: true },
  { file: 'paving.html',          division: 'paving', listsKey: 'fct_paving_lists', crm: false },
  { file: 'kiewit-pinetree.html', division: 'kiewit', listsKey: 'fct_kiewit_lists', crm: false },
];

// The tail of the equipment list in the report that started this.
const EQUIPMENT = ['Groomer', 'Hamm Roller', 'Hydroseed Truck', 'Pick', 'Pick Up', 'PickUp',
  'Pickup', 'Recalimer', 'Reclaimer', 'Rock Truck'].map((name, i) => ({ name, unit_cost: 10 * (i + 1) }))
  .concat([
    { name: 'Cat 315 Excavator - 1234', register: true, unit_cost: 95 },
    { name: 'Odd <i>Model</i> Loader - 2222', register: true, unit_cost: '' },
    { name: 'Deere 310 Backhoe - 5555', register: true, unit_cost: 120, own_rate: true, register_rate: 100 },
  ]);
const REGISTER = EQUIPMENT.filter(e => e.register);
// The register's install as the server keeps each list to it (rates from the sheet).
const R = require('../api/lib/equipment-rename');
const INSTALL = { installed: [{ name: 'Cat 315 Excavator - 1234', rate: 95 }, { name: 'Odd <i>Model</i> Loader - 2222', rate: null },
  { name: 'Deere 310 Backhoe - 5555', rate: 100 }], retired: new Set() };

async function run(browser, { file, division, listsKey, crm }) {
  console.log(`\n${file}`);
  const S = listServer(listsKey, {
    equipment: EQUIPMENT.map(e => ({ ...e })),
    employees: [{ name: 'Sam', non_prevailing_rate: 30, prevailing_rate: 50, job_class: '' }],
    field_types: ['Football', 'Soccer'], job_classes: ['Laborer', 'Operator'],
    infill_types: [], cost_codes: [], suppliers: [],
  }, { save: v => R.enforceInstall(v, division, INSTALL) });
  const STORE = {};
  let wholeSaves = 0;
  const page = await browser.newPage({ viewport: { width: 1474, height: 889 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ t, division }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'hudockben', role: 'admin',
      companyCode: 'FCT', isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit'] }));
    localStorage.setItem('fct_division', division);
  }, { t: TOKEN, division });
  await page.route('**/api/**', route => {
    const req = route.request();
    const u   = new URL(req.url());
    const p   = u.pathname;
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',').filter(Boolean);
      return json({ values: Object.fromEntries(keys.filter(k => k in STORE).map(k => [k, STORE[k]])) });
    }
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      if (key === listsKey) {
        if (req.method() === 'GET') return json(S.read());
        if (req.method() === 'POST') {
          const r = S.post(JSON.parse(req.postData() || '{}'));
          return route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body) });
        }
        if (req.method() === 'PUT') { wholeSaves++; return route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"Refused"}' }); }
      }
      if (req.method() === 'GET') return json({ value: key in STORE ? STORE[key] : null });
      if (req.method() === 'PUT') {
        try { STORE[key] = JSON.parse(req.postData() || '{}').value; } catch {}
        return json({ ok: true });
      }
    }
    return json({});
  });

  await page.goto((await BASE) + '/' + file);
  await page.waitForFunction(() => typeof _listsLoaded !== 'undefined' && _listsLoaded
    && Array.isArray(lists.equipment) && lists.equipment.length > 0, null, { timeout: 20000 });
  await sleep(300);

  const onPage   = () => page.evaluate(() => lists.equipment.map(e => e.name));
  const onServer = () => (S.value.equipment || []).map(e => e.name);
  const popovers = () => page.locator('.del-confirm').count();
  const xFor = async name => {
    const btn = page.locator(`#items-equipment .remove-item[data-idx="${(await onPage()).indexOf(name)}"]`);
    await btn.scrollIntoViewIfNeeded();
    return btn;
  };

  await page.evaluate(() => openModal());
  await page.click('#modal-tabs .modal-tab-btn[data-list="equipment"]');

  // The register's machines: the sheet's name as text, the rate in a box.
  const regRowsNow = () => page.$$eval('#items-equipment .list-item-register', els => els.map(el => ({
    text: el.innerText.replace(/\s+/g, ' ').trim(),
    names: el.querySelectorAll('input[data-field="name"], select').length,
    rate: (el.querySelector('input[data-field="unit_cost"]') || {}).value,
    x: el.querySelectorAll('.remove-item').length,
    markup: el.querySelectorAll('i').length,
    own: el.classList.contains('list-item-own-rate'),
    back: (el.querySelector('.list-item-sheet-rate') || {}).textContent || '',
  })));
  let regRows = await regRowsNow();
  ok('the register\'s machines show their names as text, with a Register tag', regRows.length === 3
    && /^Cat 315 Excavator - 1234 Register Cost:$/i.test(regRows[0].text)
    && /^Odd <i>Model<\/i> Loader - 2222 Register Cost:$/i.test(regRows[1].text)
    && /^Deere 310 Backhoe - 5555 Register Use sheet rate \(100\.00\) Cost:$/i.test(regRows[2].text), JSON.stringify(regRows));
  ok('…the rate in a box (95, none, and the backhoe\'s own 120); no name box, no ✕', regRows[0].rate === '95' && regRows[1].rate === ''
    && regRows[2].rate === '120' && regRows.every(r => r.names === 0 && r.x === 0), JSON.stringify(regRows));
  ok('…only the backhoe marked as this division\'s own rate, with the way back to the sheet\'s', !regRows[0].own && !regRows[1].own && regRows[2].own
    && !regRows[0].back && !regRows[1].back, JSON.stringify(regRows));
  ok('…markup in a name is shown as text, never run', regRows.every(r => r.markup === 0));
  ok('…with a note saying names change in the register sheet and a rate typed here stays',
    /change their names in the register sheet.*A rate typed here is this division's own and stays when the sheet is loaded again/i.test(await page.innerText('#items-equipment .list-register-note')));
  ok('the machines added by hand keep their boxes and ✕',
    await page.locator('#items-equipment .list-item:not(.list-item-register) .remove-item').count() === EQUIPMENT.length - REGISTER.length);

  // ✕ then Yes takes the machine off the list, on the page and on the server.
  await (await xFor('Pick')).click();
  await sleep(100);
  ok('✕ on an equipment row opens the confirm', await popovers() === 1, `${await popovers()} open`);
  if (await popovers()) await page.click('.del-confirm .dc-yes');
  await sleep(300);
  ok('Yes removes it from the list on the page', !(await onPage()).includes('Pick'));
  ok('…and from the list stored on the server, by one remove', !onServer().includes('Pick')
    && JSON.stringify(S.posts.slice(-1)[0].ops.map(o => [o.op, o.list, o.match])) === '[["remove","equipment","pick"]]', onServer().join(', '));
  ok('…and nothing else', onServer().length === EQUIPMENT.length - 1, `${onServer().length} left`);
  ok('…and the row is gone from the modal',
    !(await page.locator('#items-equipment input[data-field="name"]').evaluateAll(els => els.map(e => e.value))).includes('Pick'));

  // No keeps it.
  await (await xFor('Pickup')).click();
  await sleep(100);
  if (await popovers()) await page.click('.del-confirm .dc-no');
  await sleep(200);
  ok('No keeps it', (await onPage()).includes('Pickup') && onServer().includes('Pickup'));

  // A double-click leaves the confirm up, and the ✕ still works after the
  // confirm is closed by clicking somewhere else.
  await (await xFor('Recalimer')).dblclick();
  await sleep(100);
  ok('a double-click on ✕ leaves the confirm open', await popovers() === 1, `${await popovers()} open`);
  await page.click('#modal-overlay .modal-header h2');
  await sleep(100);
  ok('a click elsewhere closes it', await popovers() === 0);
  await (await xFor('Recalimer')).click();
  await sleep(100);
  ok('…and the same ✕ opens it again', await popovers() === 1, `${await popovers()} open`);
  if (await popovers()) await page.click('.del-confirm .dc-yes');
  await sleep(300);
  ok('…and Yes removes that one', !(await onPage()).includes('Recalimer') && !onServer().includes('Recalimer'));

  // An edit typed into a row is saved.
  const hIdx = (await onPage()).indexOf('Hydroseed Truck');
  const cost = page.locator(`#items-equipment input[data-idx="${hIdx}"][data-field="unit_cost"]`);
  await cost.fill('45');
  await cost.blur();
  await sleep(300);
  const saved = (S.value.equipment.find(e => e.name === 'Hydroseed Truck') || {}).unit_cost;
  ok('a unit cost typed into a row is saved, as one set of that field', saved === 45
    && JSON.stringify(S.posts.slice(-1)[0].ops.map(o => [o.op, o.match, Object.keys(o.fields || {})])) === '[["set","hydroseed truck",["unit_cost"]]]', `server has ${saved}`);
  const regSaved = S.value.equipment.filter(e => e.register);
  ok('…and the register\'s machines are as they were', JSON.stringify(regSaved) === JSON.stringify(REGISTER),
    JSON.stringify(regSaved));

  // A register machine's rate typed in: this division's own from then on.
  const regBox = name => page.locator(`#items-equipment input[data-idx="${REGISTER_IDX(name)}"][data-field="unit_cost"]`);
  const REGISTER_IDX = name => EQUIPMENT_NOW.indexOf(name);
  let EQUIPMENT_NOW = await onPage();
  await regBox('Cat 315 Excavator - 1234').fill('110');
  await regBox('Cat 315 Excavator - 1234').blur();
  await page.waitForFunction(() => document.querySelector('#items-equipment .list-item-own-rate .list-item-sheet-rate[data-sheet-rate="95"]'), null, { timeout: 5000 }).catch(() => {});
  const cat = S.value.equipment.find(e => e.name === 'Cat 315 Excavator - 1234') || {};
  ok('a register machine\'s rate typed in is sent as one set of the rate, and kept as this division\'s own beside the sheet\'s 95',
    cat.unit_cost === 110 && cat.own_rate === true && cat.register_rate === 95 && cat.register === true
    && JSON.stringify(S.posts.slice(-1)[0].ops.map(o => [o.op, o.match, Object.keys(o.fields || {})])) === '[["set","cat 315 excavator - 1234",["unit_cost"]]]', JSON.stringify(cat));
  regRows = await regRowsNow();
  ok('…the row now offers Use sheet rate (95.00), its name still text', regRows[0].own && /Use sheet rate \(95\.00\)/.test(regRows[0].back)
    && regRows[0].rate === '110' && regRows[0].names === 0, JSON.stringify(regRows[0]));
  EQUIPMENT_NOW = await onPage();
  await page.locator('#items-equipment .list-item-own-rate .list-item-sheet-rate[data-sheet-rate="100"]').click();
  await page.waitForFunction(() => !document.querySelector('.list-item-sheet-rate[data-sheet-rate="100"]'), null, { timeout: 5000 }).catch(() => {});
  const deere = S.value.equipment.find(e => e.name === 'Deere 310 Backhoe - 5555') || {};
  ok('Use sheet rate on the backhoe: the sheet\'s 100 saved and the marks off, so it follows the sheet again',
    deere.unit_cost === 100 && !('own_rate' in deere) && !('register_rate' in deere) && deere.register === true, JSON.stringify(deere));
  regRows = await regRowsNow();
  ok('…its box shows 100 and the button is gone', regRows[2].rate === '100' && !regRows[2].own && !regRows[2].back, JSON.stringify(regRows[2]));
  // SHOTS=<dir>: a picture of the equipment list (over this test's stand-in data).
  if (process.env.SHOTS) {
    await page.locator('#items-equipment').scrollIntoViewIfNeeded();
    await page.locator('#items-equipment').screenshot({ path: path.join(process.env.SHOTS, `register-rates-${division}.png`) });
  }

  // Another list on the same modal: Field Types.
  await page.click('#modal-tabs .modal-tab-btn[data-list="field_types"]');
  await page.locator('#items-field_types .remove-item[data-idx="1"]').click();
  await sleep(100);
  if (await popovers()) await page.click('.del-confirm .dc-yes');
  await sleep(300);
  ok('✕ works on Field Types too', JSON.stringify(S.value.field_types) === '["Football"]',
    JSON.stringify(S.value.field_types));

  await page.evaluate(() => closeModal());

  // ✕ in CRM Lists runs its own confirm and nothing else.
  if (crm) {
    ok('Turf\'s CRM pick lists were seeded by one seed operation, the other lists untouched',
      S.posts.filter(b => b.ops.some(o => o.op === 'seed')).length === 1 && S.value.crm_contact_types.length > 0 && S.value._crm_lists_seeded === true
      && S.value.employees.length === 1, JSON.stringify(S.posts.map(b => b.ops.map(o => o.op))));
    await page.evaluate(() => openCrmLists('crm_contact_types'));
    await sleep(200);
    const before = await page.evaluate(() => (lists.crm_contact_types || []).length);
    await page.locator('#crm-lists-body .remove-item[title="Remove from the list"]').first().click();
    await sleep(200);
    ok('✕ in CRM Lists raises no stray Manage Lists confirm', await popovers() === 0, `${await popovers()} open`);
    await sleep(300);
    ok('…and still removes its value', await page.evaluate(() => (lists.crm_contact_types || []).length) === before - 1
      && S.value.crm_contact_types.length === before - 1);
    await page.evaluate(() => closeCrmLists());
  }

  ok('no whole save of the lists was sent (build 6: one operation per change)', wholeSaves === 0, `${wholeSaves} sent`);

  ok('no page errors', errors.length === 0, errors.join(' | '));
  await page.close();
}

async function runQuarry(browser) {
  console.log('\nquarry.html');
  const STORE = {
    fct_quarry_lists: {
      customer: [], product: [], tasks: [], employees: [], location: [],
      equipment: [{ id: 'reg-1', name: 'Cat 950 Loader - 3333', register: true }, { id: 'q9', name: 'Spare Screen' }],
    },
  };
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ t }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'hudockben', role: 'admin',
      companyCode: 'FCT', isPlatformAdmin: true, allowedDivisions: ['quarry'] }));
    localStorage.setItem('fct_division', 'quarry');
  }, { t: TOKEN });
  await page.route('**/api/**', route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname;
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',').filter(Boolean);
      return json({ values: Object.fromEntries(keys.filter(k => k in STORE).map(k => [k, STORE[k]])) });
    }
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      if (req.method() === 'GET') return json({ value: key in STORE ? STORE[key] : null });
      if (req.method() === 'PUT') { try { STORE[key] = JSON.parse(req.postData() || '{}').value; } catch {} return json({ ok: true }); }
    }
    return json({});
  });
  await page.goto((await BASE) + '/quarry.html');
  await page.waitForFunction(() => typeof listsLoaded !== 'undefined' && listsLoaded, null, { timeout: 20000 }).catch(() => {});
  await page.evaluate(() => openManageLists());
  await page.evaluate(() => switchListTab('equipment'));
  await page.waitForSelector('#ml-equipment .ml-item', { timeout: 10000 }).catch(() => {});
  const items = await page.$$eval('#ml-equipment .ml-item', els => els.map(el => ({
    name: el.querySelector('.ml-item-name').innerText, del: !!el.querySelector('.btn-del'), tag: (el.querySelector('.ml-tag') || {}).innerText || '' })));
  const reg = items.find(i => i.name === 'Cat 950 Loader - 3333'), own = items.find(i => i.name === 'Spare Screen');
  ok('the register\'s machine: a Register tag, no Delete', reg && /register/i.test(reg.tag) && !reg.del, JSON.stringify(items));
  ok('a machine added by hand keeps its Delete', own && own.del && !own.tag, JSON.stringify(items));
  ok('…with the note saying where to change it', /register sheet/i.test(await page.innerText('#ml-equipment .ml-register-note').catch(() => '')));
  ok('no page errors', errors.length === 0, errors.join(' | '));
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    for (const p of PAGES) await run(browser, p);
    await runQuarry(browser);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
