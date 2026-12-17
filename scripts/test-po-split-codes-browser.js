#!/usr/bin/env node
'use strict';
/**
 * One purchase order under several of a job's sub codes, on the Turf
 * Purchase Orders tab and on central purchasing, in a real browser against a
 * real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-po-split-codes-browser.js
 *      (default postgres://fct_test_user:test@localhost/fct_test; Chromium at
 *       PW_CHROMIUM or /opt/pw-browsers/chromium, else it skips)
 *      SHOTS=dir  also saves screenshots of the expanded order there.
 *
 * The case from the field: Three Rivers Concrete invoices $300,000 on one PO
 * number, and inside it $16,000 is the job's Flatwork, $37,000 its Curb and
 * the rest its Walls. Each part has to be charged to its own sub code. Entered
 * as three deliveries on the order's own code (Flatwork), on the tab:
 *  - "+ Split across sub codes" adds a row on the same job and puts the
 *    cursor in its Sub Code; Curb is picked there;
 *  - the own row's "+ Sub code" adds another; Walls is picked there;
 *  - a code already on the order is not offered for another row;
 *  - the Job column (headed Sub Code, as the order is on one job) moves each
 *    delivery to its code, and its job row keeps its id and takes the code;
 *  - each code's row in "Jobs on this PO" shows its own figure, the order
 *    says "+ 2 more sub codes" under its Project, and the job's PO list and
 *    Daily Tracking PO picker still list the order once;
 *  - a row's "+ Delivery" puts the new delivery under that row's code.
 * Then on central purchasing (purchase-orders.html): the same order's rows
 * are listed, "+ Add sub code" adds another (Steps), and a delivery moved
 * there keeps its row, under Steps.
 */

const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const Module = require('module');
const { Pool } = require('pg');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }

const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'po-split-codes-browser-secret';
const pool = new Pool({ connectionString: URL_, max: 6 });
const makeSql = c => (strings, ...values) => {
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return c.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};
const jwt = require('jsonwebtoken');
const { MIN_PAGE_REV } = require(path.join(ROOT, 'api/lib/page-rev.js'));
const HANDLERS = {
  '/api/purchase-orders': require(path.join(ROOT, 'api/purchase-orders.js')),
  '/api/daily-rows':      require(path.join(ROOT, 'api/daily-rows.js')),
};

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 700) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const money = v => Math.round(Number(v) * 100) / 100;

const CO = 'POCODEB';
let TOKEN = null;
async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]);
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'PO codes browser', '{turf,purchase_orders}')", [CO]);
  const roles = { turf: 'admin' };
  const id = (await q("INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ('pocodeb', $1, 'x', 'admin', $2) RETURNING id",
    [CO, JSON.stringify(roles)]))[0].id;
  TOKEN = jwt.sign({ userId: id, username: 'pocodeb', name: 'Ada', companyCode: CO, role: 'admin', divisionRoles: roles }, process.env.JWT_SECRET);
}
async function callApi(method, url, body) {
  const u = new URL(url, 'http://x');
  const handler = HANDLERS[u.pathname];
  const res = { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
  await handler({ method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKEN, 'x-fct-page-rev': String(MIN_PAGE_REV) } }, res);
  return res;
}

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

const bid = (cc, sc, d) => ({ id: 'b-' + sc, cost_code: cc, sub_code: sc, description: d || '' });
const PROJECTS = {
  wh: { id: 'wh', 'project-name': 'Woodland Hills Stadium', 'job-number': '26201', status: 'In Progress', site: '',
        bidItems: [bid('Concrete', 'Flatwork', '4" flatwork'), bid('Concrete', 'Curb', 'Vertical curb'), bid('Concrete', 'Walls'), bid('Concrete', 'Steps')] },
  ox: { id: 'ox', 'project-name': 'Penn Cambria Field', 'job-number': '26100', status: 'In Progress', site: '',
        bidItems: [bid('Concrete', 'Curb')] },
};
const IDS = Object.keys(PROJECTS);
const LISTS = { equipment: [], employees: [{ name: 'Sam' }], suppliers: [{ name: 'Three Rivers Concrete' }] };

async function seed() {
  await setUp();
  const order = {
    id: 'tr1', po_number: 'PO-0300', title: 'Ready-mix', supplier: 'Three Rivers Concrete', status: 'approved', notes: '',
    date_created: '2026-12-01', project_id: 'wh', cost_code: 'Concrete', sub_code: 'Flatwork',
    lines: [
      { id: 'f1', invoice_num: 'TR-9001', date: '2026-12-05', qty: '1', unit_cost: '16000', tax: '', tax_pct: '', employee: '' },
      { id: 'c1', invoice_num: 'TR-9001', date: '2026-12-05', qty: '1', unit_cost: '37000', tax: '', tax_pct: '', employee: '' },
      { id: 'w1', invoice_num: 'TR-9001', date: '2026-12-05', qty: '1', unit_cost: '247000', tax: '', tax_pct: '', employee: '' },
    ],
  };
  const r = await callApi('POST', '/api/purchase-orders?division=turf', { purchaseOrder: order });
  if (!r.body || !r.body.ok) throw new Error('seed failed: ' + JSON.stringify(r.body));
}

async function openTab(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const page = await ctx.newPage();
  const errors = [], dialogs = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => { dialogs.push(d.message()); d.accept().catch(() => {}); });
  await page.addInitScript(() => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'pocodeb', name: 'Ada', role: 'admin', companyCode: 'POCODEB',
      divisionRoles: { turf: 'admin' }, allowedDivisions: ['turf'] }));
    localStorage.setItem('fct_division', 'turf');
  });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname, m = req.method();
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
    const send = (status, b) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (HANDLERS[p]) {
      const r = await callApi(m, u.pathname + u.search, body);
      return send(r.statusCode, r.body);
    }
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',');
      const values = {};
      IDS.forEach(id => { if (keys.includes('fct_project_' + id)) values['fct_project_' + id] = PROJECTS[id]; });
      if (keys.includes('fct_lists')) values.fct_lists = LISTS;
      return send(200, { values });
    }
    if (p === '/api/data/fct_projects_index') return send(200, { value: IDS });
    if (p === '/api/data/fct_lists' && m === 'GET') return send(200, { value: LISTS });
    const pm = p.match(/^\/api\/data\/fct_project_(\w+)$/);
    if (pm && m === 'GET') return send(200, { value: PROJECTS[pm[1]] || null });
    if (p.startsWith('/api/data/')) return send(200, { value: null });
    return send(200, {});
  });
  await page.goto((await BASE) + '/tracker.html');
  await page.waitForFunction(n => typeof projectsList !== 'undefined' && projectsList.length === n
    && _poLoadOk && purchaseOrders.length === 1, IDS.length, { timeout: 25000 });
  await sleep(600);
  await page.click('.tab-btn[data-tab="po"]');
  await sleep(300);
  return { ctx, page, errors, dialogs };
}
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(100); }
}
const settled = page => until(() => page.evaluate(() => !_poSaving && !_poSaveAgain && !Object.keys(_poEditedFields).length
  && !Object.keys(_poEditedLines).length));
const stored = async () => {
  const r = await callApi('GET', '/api/purchase-orders?division=turf');
  return (r.body.purchaseOrders || []).find(p => p.id === 'tr1') || null;
};
const rowOf = async id => (await q('SELECT row_id, project_id, cost_code, sub_code, material_cost FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, String(id)]))[0] || null;
const rowsOnJob = () => q("SELECT row_id, project_id, cost_code, sub_code, material_cost FROM daily_tracking WHERE company_code = $1 AND po_num = 'PO-0300' ORDER BY row_id", [CO]);
const lineOf = (po, id) => ((po && po.lines) || []).find(l => l && l.id === id) || null;
const optValues = (page, key) => page.evaluate(k => cbOptionsFor(k).map(o => o.value), key);

(async () => {
  const shots = process.env.SHOTS || '';
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    await seed();
    const seeded = await stored();
    const rowIds = Object.fromEntries(seeded.lines.map(l => [l.id, l.po_row_id]));
    ok('(seeded: three deliveries on the order\'s own code, each with its row)', Object.values(rowIds).every(Boolean)
      && (await rowsOnJob()).every(r => r.sub_code === 'Flatwork'), await rowsOnJob());

    const { page, errors, dialogs } = await openTab(browser);
    const shot = async (name, sel) => {
      if (!shots) return;
      const el = sel ? await page.$(sel) : null;
      await (el || page).screenshot({ path: path.join(shots, name + '.png') });
    };

    console.log('\n[the Turf tab: an order on one job and one code, opened]');
    await page.evaluate(() => _togglePOLines('tr1'));
    await sleep(200);
    const offer = await page.$eval('#po-jobs-tr1', el => el.textContent.replace(/\s+/g, ' ')).catch(() => '');
    ok('it offers to split across sub codes, beside splitting across jobs', /\+ Split across jobs/.test(offer) && /\+ Split across sub codes/.test(offer), offer);

    console.log('\n[+ Split across sub codes: Curb]');
    await page.click('#po-jobs-tr1 button:has-text("+ Split across sub codes")');
    await settled(page);
    let po = await stored();
    const curb = (po.splits || [])[0];
    ok('a row is added on the same job, its code still to pick', (po.splits || []).length === 1 && curb.project_id === 'wh'
      && !curb.cost_code && !curb.sub_code, po.splits);
    const focused = await page.evaluate(id => {
      const box = document.querySelector('#po-split-sub-' + id + ' .cb-input');
      return !!box && document.activeElement === box;
    }, curb.id);
    ok('  and the cursor is in its Sub Code', focused);
    const curbOffers = await optValues(page, 'po_split_subcodes:tr1|' + curb.id);
    ok('  which offers the job\'s other codes, not the order\'s own (Flatwork)', !curbOffers.includes('Concrete||Flatwork')
      && curbOffers.includes('Concrete||Curb') && curbOffers.includes('Concrete||Walls'), curbOffers);
    await page.keyboard.type('curb');
    await sleep(150);
    await page.keyboard.press('Enter');
    await settled(page);
    po = await stored();
    ok('Curb is stored on that row', (po.splits || []).find(s => s.id === curb.id).sub_code === 'Curb'
      && po.splits.find(s => s.id === curb.id).cost_code === 'Concrete' && po.splits.find(s => s.id === curb.id).project_id === 'wh', po.splits);

    console.log('\n[the own row\'s + Sub code: Walls]');
    await page.click('#po-jobs-tr1 tbody tr:first-child button:has-text("+ Sub code")');
    await settled(page);
    po = await stored();
    const walls = (po.splits || []).find(s => s.id !== curb.id);
    ok('another row on the same job', (po.splits || []).length === 2 && walls && walls.project_id === 'wh', po.splits);
    const wallsOffers = await optValues(page, 'po_split_subcodes:tr1|' + walls.id);
    ok('  its codes leave out Flatwork and Curb, which other rows have', !wallsOffers.includes('Concrete||Flatwork')
      && !wallsOffers.includes('Concrete||Curb') && wallsOffers.includes('Concrete||Walls'), wallsOffers);
    await page.click('#po-split-sub-' + walls.id + ' .cb-input');
    await sleep(150);
    await page.keyboard.type('walls');
    await sleep(150);
    await page.keyboard.press('Enter');
    await settled(page);
    po = await stored();
    ok('Walls is stored on it', po.splits.find(s => s.id === walls.id).sub_code === 'Walls', po.splits);
    const relabelled = await page.$$eval('select[data-line-id="c1"][data-line-field="split"] option', os => os.map(o => o.textContent.trim()));
    ok('  and the deliveries\' pickers call that row Walls at once, with no redraw', relabelled.some(t => /Walls/.test(t))
      && !relabelled.some(t => /no sub code yet/.test(t)), relabelled);
    const ownOffers = await optValues(page, 'po_subcodes:tr1');
    ok('the order\'s own Sub Code no longer offers Curb or Walls', !ownOffers.includes('Concrete||Curb') && !ownOffers.includes('Concrete||Walls')
      && ownOffers.includes('Concrete||Flatwork'), ownOffers);

    console.log('\n[+ Add sub code, twice before a code is picked]');
    await page.click('#po-jobs-tr1 button:has-text("+ Add sub code")');
    await settled(page);
    await page.click('#po-jobs-tr1 button:has-text("+ Add sub code")');
    await settled(page);
    po = await stored();
    const blanks = po.splits.filter(s => !s.sub_code);
    ok('the row still waiting for its code is used, not a second one added', po.splits.length === 3 && blanks.length === 1, po.splits);
    await page.evaluate(id => removePOSplit('tr1', id), blanks[0].id);
    await settled(page);
    ok('  and comes off again', (await stored()).splits.length === 2, (await stored()).splits);

    console.log('\n[the deliveries, each moved to its code]');
    const head = await page.$$eval('#po-lines-tr1 table thead th', ths => ths.map(t => t.textContent.trim()));
    ok('the deliveries table gains a column, headed Sub Code (one job)', head.includes('Sub Code')
      && head.indexOf('Sub Code') < head.indexOf('Invoice / Ticket #'), head);
    const labels = await page.$$eval('select[data-line-id="c1"][data-line-field="split"] option', os => os.map(o => o.textContent.trim()));
    ok('  its choices are the codes, each once', labels.length === 3 && /Flatwork/.test(labels[0]) && labels.some(t => /Curb/.test(t))
      && labels.some(t => /Walls/.test(t)) && !labels.some(t => /Woodland/.test(t)), labels);
    await page.selectOption('select[data-line-id="c1"][data-line-field="split"]', curb.id);
    await settled(page);
    await page.selectOption('select[data-line-id="w1"][data-line-field="split"]', walls.id);
    await settled(page);
    await sleep(300);
    po = await stored();
    ok('each delivery is under its row', lineOf(po, 'c1').split === curb.id && lineOf(po, 'w1').split === walls.id && !lineOf(po, 'f1').split,
      po.lines.map(l => [l.id, l.split]));
    const rc = await rowOf(rowIds.c1), rw = await rowOf(rowIds.w1), rf = await rowOf(rowIds.f1);
    ok('  and each keeps its job row, which takes the code', lineOf(po, 'c1').po_row_id === rowIds.c1 && lineOf(po, 'w1').po_row_id === rowIds.w1
      && rc && rc.sub_code === 'Curb' && rw && rw.sub_code === 'Walls' && rf.sub_code === 'Flatwork', [rc, rw, rf]);
    ok('  for its own amount: $16,000 Flatwork, $37,000 Curb, $247,000 Walls',
      money(rf.material_cost) === 16000 && money(rc.material_cost) === 37000 && money(rw.material_cost) === 247000);
    ok('  and nothing else was raised: the job carries the invoice once', (await rowsOnJob()).length === 3, await rowsOnJob());
    await page.evaluate(() => renderPOTab());
    await sleep(200);
    const amt = key => page.$eval('#po-job-amt-tr1-' + key, el => el.textContent.trim()).catch(() => null);
    const shown = { own: await amt('own'), curb: await amt(curb.id), walls: await amt(walls.id) };
    ok('"Jobs on this PO" shows each code\'s figure', shown.own === '$16,000.00' && shown.curb === '$37,000.00' && shown.walls === '$247,000.00', shown);
    const chip = await page.$eval('tr:has(#po-arrow-tr1) td:nth-child(4)', el => el.textContent.replace(/\s+/g, ' ')).catch(() => '');
    ok('the order says "+ 2 more sub codes" under its Project', /\+ 2 more sub codes/.test(chip) && !/more job/.test(chip), chip);
    await shot('1-turf-tab', 'tr#po-lines-tr1');

    console.log('\n[⇄ on a delivery: split across the sub codes]');
    {
      await page.click('#po-lines-tr1 button[data-split-line="f1"]');
      await sleep(200);
      const dlg = await page.evaluate(() => {
        const d = document.getElementById('po-split-dlg');
        return d ? { title: d.firstElementChild.firstElementChild.textContent.trim(), head: d.querySelector('thead th').textContent.trim(),
          rows: d.querySelectorAll('input[data-split-key]').length } : null;
      });
      ok('the dialog is titled for sub codes and lists each of the order\'s rows', dlg && dlg.title === 'Split this delivery across sub codes'
        && dlg.head === 'Sub Code' && dlg.rows === 3, dlg);
      await page.keyboard.press('Escape');
      await page.evaluate(() => { const d = document.getElementById('po-split-dlg'); if (d) d.remove(); });
      await sleep(150);
    }

    console.log('\n[what the Job column says]');
    {
      const said = await page.evaluate(() => {
        const po = purchaseOrders.find(p => p.id === 'tr1');
        const daily = (cc, sc) => _poLineEntryLabel(po, { id: 'x', source: PO_DAILY_SOURCE, cost_code: cc, sub_code: sc });
        return {
          steps: daily('Concrete', 'Steps'),
          flat: daily('Concrete', 'Flatwork'),
          typed: _poLineEntryLabel(po, { id: 'y', cost_code: '', sub_code: '' }),
          noOwn: _poLineJobHead({ id: 'n', project_id: '', splits: [{ id: 's1', project_id: 'ox' }] }),
          noOwnLabel: _poEntryLabel({ id: 'n', project_id: '', splits: [{ id: 's1', project_id: 'ox' }] }, 's1'),
          oneJob: _poLineJobHead(po),
          twoJobs: _poLineJobHead({ id: 'm', project_id: 'wh', cost_code: 'Concrete', sub_code: 'Flatwork',
            splits: [{ id: 's1', project_id: 'wh', cost_code: 'Concrete', sub_code: 'Curb' }, { id: 's2', project_id: 'ox' }] }),
        };
      });
      ok('a Daily Tracking delivery under a code the order lacks is labelled with its own code', said.steps === 'Concrete / Steps (not one of this PO\'s sub codes)', said.steps);
      ok('  one under the order\'s code reads as that row', said.flat === 'Concrete / Flatwork — 4" flatwork', said.flat);
      ok('  and a typed delivery reads as its row', /Flatwork/.test(said.typed) && !/not one of/.test(said.typed), said.typed);
      ok('an order with no job of its own and one other job is headed Job, its row named by job', said.noOwn === 'Job'
        && said.noOwnLabel === 'Penn Cambria Field', said);
      ok('  one job under several codes: Sub Code; two jobs, one with several codes: Job / Sub Code', said.oneJob === 'Sub Code'
        && said.twoJobs === 'Job / Sub Code', said);
    }

    console.log('\n[the job\'s own views]');
    const share = await page.evaluate(() => _poProjectTotals(purchaseOrders.find(p => p.id === 'tr1'), 'wh').total);
    ok('the job\'s share is the whole invoice, once', money(share) === 300000, share);
    const picker = await page.evaluate(() => makePOSelect('wh', '', 0, null));
    ok('its Daily Tracking PO # picker lists the order once', (picker.match(/<option value="PO-0300"/g) || []).length === 1, picker);
    const notOffered = await page.evaluate(() => makePOSelect('ox', '', 0, null));
    ok('  a job it does not book to does not', !/PO-0300/.test(notOffered));

    console.log('\n[a row\'s + Delivery]');
    {
      const before = (await stored()).lines.length;
      await page.evaluate(() => { _poExpanded.add('tr1'); renderPOTab(); });
      await sleep(150);
      const curbRow = await page.$(`#po-jobs-tr1 tbody tr:has(#po-split-sub-${curb.id})`);
      await (await curbRow.$('button:has-text("+ Delivery")')).click();
      await settled(page);
      po = await stored();
      const added = po.lines.find(l => !['f1', 'c1', 'w1'].includes(l.id));
      ok('the new delivery is under that row\'s code', po.lines.length === before + 1 && added && added.split === curb.id, po.lines.map(l => [l.id, l.split]));
      await page.evaluate(id => deletePOLine('tr1', id), added.id);
      await settled(page);
      ok('  (and comes off again)', !(await stored()).lines.some(l => l.id === added.id));
    }

    ok('(the tab ran with no errors)', errors.length === 0, errors);
    ok('(and asked nothing)', dialogs.length === 0, dialogs);

    console.log('\n[central purchasing: the same order on purchase-orders.html]');
    {
      const codesOf = id => PROJECTS[id].bidItems.map(b => ({ cost_code: b.cost_code, sub_code: b.sub_code, description: b.description || '' }));
      const CATALOG = {
        divisions: [{ division: 'turf', label: 'Turf Management', projects: IDS.map(id => ({
          id, name: PROJECTS[id]['project-name'], jobNumber: PROJECTS[id]['job-number'], codes: codesOf(id), done: false,
        })) }],
        vendors: [{ name: 'Three Rivers Concrete' }], employees: [{ name: 'Sam' }], truncated: [],
      };
      const ctx2 = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
      const cp = await ctx2.newPage();
      const cErrors = [];
      cp.on('pageerror', e => cErrors.push(e.message));
      cp.on('dialog', d => d.accept().catch(() => {}));
      await cp.addInitScript(() => {
        localStorage.setItem('fct_token', 'x.y.z');
        localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'pocodeb', name: 'Ada', companyCode: 'POCODEB',
          divisionRoles: { turf: 'admin' }, allowedDivisions: ['turf'] }));
        localStorage.setItem('fct_division', 'purchase_orders');
      });
      await cp.route('**/api/**', async route => {
        const req = route.request();
        const u = new URL(req.url());
        const p = u.pathname, m = req.method();
        let body = null;
        try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
        const send = (status, b) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
        if (p === '/api/po-catalog') return send(200, CATALOG);
        if (p === '/api/purchase-orders') {
          if (u.searchParams.get('division') !== 'turf') return send(200, { purchaseOrders: [] });
          const r = await callApi(m, u.pathname + u.search, body);
          return send(r.statusCode, r.body);
        }
        if (p === '/api/documents') return send(200, m === 'GET' ? { counts: {}, documents: [] } : {});
        return send(200, {});
      });
      // A crew logs concrete for Steps on the job's Daily Tracking, under this
      // PO # — before the order has a Steps row. (The job's record, which a
      // daily entry needs on the server; the tab's are served by the route.)
      await q('INSERT INTO app_data (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
        [CO + ':fct_project_wh', JSON.stringify(PROJECTS.wh)]);
      const logged = await callApi('POST', '/api/daily-rows?division=turf', { projectId: 'wh', row: {
        id: 'dr-steps', date: '2026-12-07', field_type: 'Material', employee: '', cost_code: 'Concrete', sub_code: 'Steps',
        material: 'concrete', supplier: 'Three Rivers Concrete', po_num: 'PO-0300', units_purchased: '1', unit_cost: '500', material_cost: '500' } });
      const dailyLine = await until(async () => ((await stored()).lines || []).find(l => l.po_row_id === 'dr-steps'));
      ok('(a Daily Tracking row under Steps, a code the order lacks, is on it as a delivery)', logged.statusCode === 200 && !!dailyLine,
        [logged.body, dailyLine]);
      await cp.goto((await BASE) + '/purchase-orders.html');
      await until(() => cp.evaluate(() => typeof purchaseOrders !== 'undefined' && purchaseOrders.some(p => p.id === 'tr1')));
      await cp.evaluate(() => toggleLines('tr1'));
      await sleep(250);
      // Each row: its job (a split row's is the picked option), its code (a
      // split row's is in its code box) and its amount.
      const panel = await cp.$$eval('.lines-wrap .jobs-panel tbody tr', trs => trs.map(tr => {
        const sel = tr.querySelector('select[aria-label="Job"]');
        const box = tr.querySelector('.cb-input');
        const tds = tr.querySelectorAll('td');
        return { job: sel ? sel.options[sel.selectedIndex].textContent : tds[0].textContent,
          code: box ? box.value : tds[1].textContent, amt: tds[3] ? tds[3].textContent.trim() : '' };
      }));
      // The Steps delivery sits in the order's own row until Steps is one of
      // its rows, so that row's figure has it: $16,000 + $500.
      ok('the order\'s three codes are listed on its one job, with their figures', panel.length === 3
        && panel.every(r => /Woodland Hills/.test(r.job))
        && /Flatwork/.test(panel[0].code) && panel[0].amt === '$16,500.00'
        && panel.some(r => /Curb/.test(r.code) && r.amt === '$37,000.00') && panel.some(r => /Walls/.test(r.code) && r.amt === '$247,000.00'), panel);
      const dailyCell = await cp.$$eval(`.lines-wrap td[data-line-job="tr1"][data-line-id="${dailyLine && dailyLine.id}"]`, tds => tds.map(t => t.textContent.trim()));
      ok('  its Sub Code cell names its own code, not the row it sits in', dailyCell.length > 0
        && dailyCell.every(t => t === 'Concrete / Steps (not one of this PO\'s sub codes)'), dailyCell);
      const filedUnder = await cp.evaluate(() => {
        const po = purchaseOrders.find(p => p.id === 'tr1');
        const c1 = po.lines.find(l => l.id === 'c1');
        return lineCostCodeFor(po, Object.assign({}, c1, { cost_code: '' }));
      });
      ok('  a delivery on another of the job\'s sub codes files under the job\'s cost code', filedUnder === 'Concrete', filedUnder);
      const cHead = await cp.$$eval('.lines-wrap table', ts => ts.map(t => [...t.querySelectorAll('thead th')].map(h => h.textContent.trim())));
      ok('its deliveries\' column is headed Sub Code here too', cHead.some(h => h[0] === 'Sub Code' && h[1] === 'Invoice / Ticket #'), cHead);
      const cChip = await cp.$eval('tr.po-head td:nth-child(5)', el => el.textContent.replace(/\s+/g, ' ')).catch(() => '');
      ok('the order says "+ 2 more sub codes" under its Job', /\+ 2 more sub codes/.test(cChip), cChip);

      await cp.click('.lines-wrap .jobs-panel button:has-text("+ Add sub code")');
      const blank = await until(async () => { const x = await stored(); return (x.splits || []).find(s => s.project_id === 'wh' && !s.sub_code); });
      ok('"+ Add sub code" adds a row on the same job', !!blank, (await stored()).splits);
      await sleep(300);
      const box = `.lines-wrap .cb[data-list="split-codes"][data-split="${blank && blank.id}"] .cb-input`;
      const cOffers = await cp.evaluate(sel => { const cb = document.querySelector(sel)?.closest('.cb'); return cb ? cbOptionsFor(cb).map(o => o.value) : null; }, box);
      ok('  its codes leave out those the order already has', Array.isArray(cOffers) && cOffers.length === 1 && cOffers[0] === 'Concrete||Steps', cOffers);
      await cp.click(box);
      await sleep(150);
      await cp.keyboard.type('steps');
      await sleep(150);
      await cp.keyboard.press('Enter');
      const steps = await until(async () => { const x = await stored(); return (x.splits || []).find(s => s.id === blank.id && s.sub_code === 'Steps'); });
      ok('Steps is stored on it', !!steps, (await stored()).splits);
      const placed = await until(async () => { const x = await stored(); const d = (x.lines || []).find(l => l.po_row_id === 'dr-steps'); return d && d.split === blank.id ? d : null; });
      const drNow = await rowOf('dr-steps');
      ok('  the Daily Tracking delivery under Steps moves to that row, its job row as it was', !!placed
        && drNow && drNow.project_id === 'wh' && drNow.sub_code === 'Steps' && money(drNow.material_cost) === 500,
        [((await stored()).lines || []).find(l => l.po_row_id === 'dr-steps'), drNow]);
      const cLabels = await cp.$$eval(`.lines-wrap select[onchange*="setLineJob('tr1','w1'"] option`, os => os.map(o => o.textContent.trim()));
      ok('  and the deliveries\' pickers call that row Steps at once', cLabels.some(t => /Steps/.test(t))
        && !cLabels.some(t => /no sub code yet/.test(t)), cLabels);

      await sleep(300);
      await cp.selectOption(`.lines-wrap select[onchange*="setLineJob('tr1','w1'"]`, blank.id);
      const moved = await until(async () => { const x = await stored(); return lineOf(x, 'w1').split === blank.id ? x : null; });
      await sleep(300);
      const rwNow = await rowOf(rowIds.w1);
      ok('a delivery moved to Steps here is under Steps', !!moved, moved && lineOf(moved, 'w1'));
      ok('  and keeps its row, which takes Steps', moved && lineOf(moved, 'w1').po_row_id === rowIds.w1
        && rwNow && rwNow.project_id === 'wh' && rwNow.sub_code === 'Steps' && money(rwNow.material_cost) === 247000, rwNow);
      if (shots) {
        await cp.evaluate(() => render());
        await sleep(200);
        const el = await cp.$('.lines-wrap');
        if (el) await el.screenshot({ path: path.join(shots, '2-central-purchasing.png') });
      }
      ok('(the purchasing page ran with no errors)', cErrors.length === 0, cErrors);
      await ctx2.close();
    }
  } catch (err) {
    failed++;
    console.log('  ✗ crashed: ' + (err && err.stack || err));
  } finally {
    await browser.close();
    server.close();
    try { await cleanUp(); } catch { /* best effort */ }
    await pool.end();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
