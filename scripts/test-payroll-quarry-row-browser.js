#!/usr/bin/env node
'use strict';
/**
 * A turf day's row sent to the quarry, in payroll's split window, below
 * Payroll level 3, in a real browser: payroll.html opened as a Payroll level 1
 * approver and a Payroll level 3 one, through the real handlers
 * (api/timesheet-entries.js, api/timesheet-jobs.js, api/data/[key].js), real
 * sign-in tokens and a real Postgres.
 *
 * Quarry pay rates are Payroll level 3 and admin only (api/lib/quarry-pay.js).
 *
 *   level 1   re-editing a turf day level 3 posted with a Crushing row and a
 *             Daily row at 77.77: neither row shows a rate or a rate box, each
 *             reads "Not shown at your level", the Crushing row still asks for
 *             its product; the save sends no rate and says moneyHidden, and
 *             both rows keep 77.77. Approving a fresh turf day with a row sent
 *             to the quarry: no rate box, the save goes through without one
 *             and the row takes the employee's list rate (30).
 *   level 3   the rate in its box, as before; a fresh row is asked for one.
 *   lowered   a level 3 page whose login was lowered to level 1 since: the
 *             re-edit's answer says quarryRatesHidden, so the window shows no
 *             rate and its save sends none; the posted rate stays.
 *   old page  the page as it was before this change (git b5f197af's
 *             payroll.html, the same split window as the one just before this
 *             change, or OLD_PAYROLL_HTML) at level 1: it is sent no rate, so
 *             it asks for one; whatever it types (999) is not stored — the
 *             posted rate stays, a fresh row takes the list rate.
 *   quarry    a quarry day's own window (Approve & Inject, Edit Row) and the
 *   day       bulk approve card, on the same terms: at level 1 no rate box
 *             (never the $26 default), "Not shown at your level", the save
 *             sends no rate and says moneyHidden, a posted rate (41.37)
 *             stays and a fresh day takes the list rate; a window opened at
 *             level 1 whose login was promoted to level 3 before it saved
 *             still keeps 41.37; level 3 has the box as before; a level 3
 *             page whose login was lowered greys it once the re-edit's
 *             answer says quarryRatesHidden.
 *
 * Invented data only (company PQROWUI, "Example Field", "Example Pit",
 * "Test Hand Workerone", "Product 7A").
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-payroll-quarry-row-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path   = require('path');
const http   = require('http');
const fs     = require('fs');
const Module = require('module');
const { Pool } = require('pg');

const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';
const URL_   = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'payroll-quarry-row-browser-secret';
process.env.DATABASE_URL = URL_;
const CO = 'PQROWUI';

const pool = new Pool({ connectionString: URL_, max: 8 });
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const orig = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  return orig.apply(this, arguments);
};
const jwt = require('jsonwebtoken');
const { accessFromRow } = require(path.join(ROOT, 'api/lib/auth.js'));
const { MIN_PAGE_REV } = require(path.join(ROOT, 'api/lib/page-rev.js'));
const H = {
  ts:   require(path.join(ROOT, 'api/timesheet-entries.js')),
  jobs: require(path.join(ROOT, 'api/timesheet-jobs.js')),
  data: require(path.join(ROOT, 'api/data/[key].js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const J = v => JSON.stringify(v);
const _log = console.log, _err = console.error;
console.warn = () => {};
console.error = (...a) => { if (typeof a[0] === 'string' && /^\s*✗/.test(a[0])) _err(...a); };
console.log = (...a) => { if (!(typeof a[0] === 'string' && /^\[/.test(a[0]))) _log(...a); };

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = { PR1: { payroll: 'level1' }, PR3: { payroll: 'level3' }, DEMO: { payroll: 'level3' }, UP: { payroll: 'level1' }, WORKER: { timesheet: 'level1' } };
const DIVS = ['payroll', 'timesheet', 'turf', 'quarry'];
const U = {};
async function teardown() {
  try { await q(`DELETE FROM timesheet_entries WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  for (const t of ['quarry_daily_entries', 'quarry_crushing_entries', 'quarry_employees', 'quarry_locations', 'quarry_products', 'record_tombstones']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  }
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  try { await q(`DELETE FROM timesheet_audit_log WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Quarry Row UI', $2)`, [CO, DIVS]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const username = name === 'WORKER' ? 'workerone' : 'pqrow.' + name.toLowerCase();
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
      VALUES ($1, $2, 'x', 'level1', false, $3::jsonb) RETURNING id`, [username, CO, J(roles)]);
    const access = accessFromRow({ role: 'level1', division_roles: roles, is_platform_admin: false, allowed_divisions: DIVS });
    const token = jwt.sign({ userId: row.id, username, companyCode: CO, ...access }, process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, username, token, user: { id: row.id, username, companyCode: CO, companyName: 'Quarry Row UI', role: 'level1', ...access } };
  }
}
function viaHandler(handler, route, query, headers) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  return new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers, body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; },
      send(o) { resolve({ status: this.statusCode, body: o }); return this; },
      end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  }).then(({ status, body: out }) => {
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(out) }).catch(() => {});
    return { status, body: out };
  });
}
const callHandler = (handler, method, query, body, who) => new Promise(resolve => {
  const res = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode }); return this; } };
  Promise.resolve(handler({ method, query, headers: { authorization: 'Bearer ' + U[who].token, 'x-fct-page-rev': String(MIN_PAGE_REV) }, body }, res))
    .catch(err => resolve({ status: 500, body: { error: err.message } }));
});

// ── Stored values (a rate no other figure here shares) ──────────────────
const RATE = '77.77';
async function seed() {
  await q(`INSERT INTO quarry_locations (id, company_code, name) VALUES ('loc-1', $1, 'Example Pit')`, [CO]);
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())`,
    [CO + ':fct_quarry_lists', J({ location: [{ id: 'loc-1', name: 'Example Pit' }], product: [{ id: 'prod-1', name: 'Product 7A' }],
      employees: [{ id: 'emp-1', name: 'Test Hand Workerone', rate: 30 }], equipment: [], tasks: [] })]);
}
let dayN = 0;
async function turfDay() {
  dayN++;
  const date = `2026-08-${String(dayN).padStart(2, '0')}`;
  const [e] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division,
      job_id, job_label, computed_hours, start_time, end_time, submitted_at)
    VALUES ($1, $2, 'workerone', 'daily', $3, 'submitted', 'turf', 'p-field-1', 'Example Field', 8, '07:00', '15:00', NOW()) RETURNING id`,
    [CO, U.WORKER.id, date]);
  return String(e.id);
}
// A turf day posted by level 3: 3 hours to Crushing, 5 to Daily, each at 77.77.
async function postedTurfDay() {
  const id = await turfDay();
  const r = await callHandler(H.ts, 'POST', { action: 'approve', id }, { haul_type: '', split: [
    { cost_code: '', sub_code: '', labor_hours: 3, equip_hours: 0, quantity: 0, is_travel: false, is_haul: false,
      dest: { division: 'quarry', job_id: 'crushing:loc-1', job_label: 'Crushing — Example Pit',
        quarry: { hourlyRate: Number(RATE), productId: 'prod-1', productName: 'Product 7A' } } },
    { cost_code: '', sub_code: '', labor_hours: 5, equip_hours: 0, quantity: 0, is_travel: false, is_haul: false,
      dest: { division: 'quarry', job_id: 'daily:loc-1', job_label: 'Daily — Example Pit', quarry: { rate: Number(RATE) } } },
  ] }, 'PR3');
  if (r.status !== 200) throw new Error('seed turf day ' + J(r));
  return id;
}
const blobOf = async key => ((await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]))[0] || {}).value;
const posted = async id => {
  const c = ((await blobOf('fct_quarry_crushing')) || []).filter(x => String(x.id).startsWith(`tsq-${id}-`));
  const d = ((await blobOf('fct_quarry_daily')) || []).filter(x => String(x.id).startsWith(`tsq-${id}-`));
  return J([c.map(x => x.hourlyRate), d.map(x => x.rate)]);
};
const POSTED = J([[77.77], [77.77]]);

// ── The page ─────────────────────────────────────────────────────────────
const OLD_REV = 'b5f197afcc1c409b3c89ea75d9778e9d50e42950';
let OLD_HTML = null;
try {
  OLD_HTML = process.env.OLD_PAYROLL_HTML ? fs.readFileSync(process.env.OLD_PAYROLL_HTML)
    : require('child_process').execFileSync('git', ['-C', ROOT, 'show', OLD_REV + ':payroll.html'], { maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
} catch { OLD_HTML = null; }
const server = http.createServer((rq, res) => {
  if (rq.url.split('?')[0] === '/payroll-old.html' && OLD_HTML) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(OLD_HTML); }
  const f = path.join(ROOT, decodeURIComponent(rq.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  const type = f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : f.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
  res.writeHead(200, { 'Content-Type': type });
  res.end(fs.readFileSync(f));
});
let browser = null, BASE = '';
async function openPayroll(who, file = '/payroll.html') {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ s }) => {
    localStorage.setItem('fct_token', s.token);
    localStorage.setItem('fct_user', JSON.stringify(s.user));
    localStorage.setItem('fct_company_code', s.user.companyCode);
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { s: U[who] });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname;
    const query = Object.fromEntries(url.searchParams);
    let h = null;
    if (p === '/api/timesheet-entries') h = H.ts;
    else if (p === '/api/timesheet-jobs') h = H.jobs;
    else if (p.startsWith('/api/data/')) { h = H.data; query.key = decodeURIComponent(p.slice('/api/data/'.length)); }
    if (h) {
      const e = { m: rq.method(), p, query, sent: rq.postData() ? JSON.parse(rq.postData()) : null };
      log.push(e);
      const out = await viaHandler(h, route, query, Object.assign({ 'x-fct-page-rev': String(MIN_PAGE_REV) }, rq.headers()));
      e.status = out.status; e.body = out.body;
      return;
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }).catch(() => {});
  });
  await page.goto(BASE + file);
  await page.waitForFunction(() => typeof openSplitModal === 'function' && typeof allEntries !== 'undefined', null, { timeout: 60000 });
  await sleep(1500);
  return { ctx, page, errors, log };
}
// The entry as the list hands it to the page.
const entryOf = (page, id) => page.evaluate(async id => {
  const r = await fetch('/api/timesheet-entries?status=submitted_approved&scope=all&from=2026-08-01&to=2026-08-31', { headers: authHeaders() });
  const j = await r.json();
  return (j.entries || []).find(e => String(e.id) === String(id)) || null;
}, id);
async function openSplit(page, id, mode) {
  const e = await entryOf(page, id);
  if (!e) throw new Error('entry not listed ' + id);
  await page.evaluate(({ e, mode }) => { openSplitModal(e, mode); }, { e, mode });
  await page.waitForFunction(() => document.getElementById('splitBackdrop').classList.contains('open')
    && splitRowLoad !== 'pending' && splitRows.length > 0, null, { timeout: 20000 });
  await sleep(800);
}
// The fresh approve's one row, sent to the quarry: Daily, or Crushing with its product.
async function sendRowToQuarry(page, job) {
  await page.evaluate(async job => {
    // One labour row carrying the whole day.
    while (splitRows.length > 1) splitDeleteRow(splitRows.length - 1);
    splitOnChange(0, 'labor_hours', 8);
    await splitOnDestDivision(0, 'quarry');
    await splitOnDestJob(0, job);
    if (job.startsWith('crushing:')) splitOnChange(0, 'dest_product', 'Product 7A');
  }, job);
  await sleep(400);
}
const tableHtml = page => page.evaluate(() => document.getElementById('splitTbody').innerHTML);
const tableText = page => page.evaluate(() => document.getElementById('splitTbody').innerText);
const rateBoxes = page => page.evaluate(() => [...document.querySelectorAll('#splitTbody input')]
  .filter(i => i.placeholder === '$/hr').map(i => i.value));
const answerHaul = page => page.evaluate(() => {
  splitRows.forEach((r, i) => { if (splitRowNeedsHaulAnswer(r)) splitOnChange(i, 'haul_type', 'none'); });
});
async function save(page, log) {
  await answerHaul(page);
  const before = log.length;
  await page.evaluate(() => { splitSave(); });
  await page.waitForFunction(() => /success|error/.test(document.getElementById('splitMsg').className), null, { timeout: 20000 })
    .catch(async err => { throw new Error(err.message + ' — ' + J(await page.evaluate(() => [document.getElementById('splitMsg').className, document.getElementById('splitMsg').textContent, splitRowLoad]))); });
  const msg = await page.evaluate(() => document.getElementById('splitMsg').textContent);
  const sent = log.slice(before).find(e => e.m === 'POST' && /approve|resplit/.test(e.query.action || ''));
  if (sent && sent.status === 200) await page.waitForFunction(() => !document.getElementById('splitBackdrop').classList.contains('open'), null, { timeout: 10000 }).catch(() => {});
  return { sent, msg };
}
const quarryOf = body => ((body && body.split) || []).filter(r => r && r.dest && r.dest.division === 'quarry').map(r => r.dest.quarry || null);

// ── A quarry day's own window ─────────────────────────────────────────────
const QRATE = '41.37';
async function quarryDay(job) {
  dayN++;
  const date = `2026-08-${String(dayN).padStart(2, '0')}`;
  const label = (job.startsWith('crushing:') ? 'Crushing' : 'Daily') + ' — Example Pit';
  const [e] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division,
      job_id, job_label, computed_hours, start_time, end_time, submitted_at)
    VALUES ($1, $2, 'workerone', 'daily', $3, 'submitted', 'quarry', $4, $5, 8, '07:00', '15:00', NOW()) RETURNING id`,
    [CO, U.WORKER.id, date, job, label]);
  return String(e.id);
}
// A quarry Daily day level 3 approved at 41.37 (the list has 30).
async function postedQuarryDay() {
  const id = await quarryDay('daily:loc-1');
  const r = await callHandler(H.ts, 'POST', { action: 'approve', id },
    { quarry: { rate: Number(QRATE), equipmentName: '', taskName: '', fuelGallons: 0, ppg: 0 } }, 'PR3');
  if (r.status !== 200) throw new Error('seed quarry day ' + J(r));
  return id;
}
async function openQuarry(page, id, mode) {
  const e = await entryOf(page, id);
  if (!e) throw new Error('entry not listed ' + id);
  await page.evaluate(({ e, mode }) => { openQuarryModal(e, mode); }, { e, mode });
  await page.waitForFunction(() => document.getElementById('quarryBackdrop').classList.contains('open')
    && quarryRowLoad !== 'pending' && !!document.getElementById('quarryFields').innerHTML, null, { timeout: 20000 });
  await sleep(600);
}
const quarryForm = page => page.evaluate(() => {
  const f = document.getElementById('quarryFields');
  return { html: f.innerHTML, text: f.innerText, boxes: [...f.querySelectorAll('#q_rate, #q_hourlyRate')].map(i => i.value) };
});
async function saveQuarry(page, log) {
  const before = log.length;
  await page.evaluate(() => { quarrySave(); });
  await page.waitForFunction(() => /success|error/.test(document.getElementById('quarryMsg').className), null, { timeout: 20000 })
    .catch(async err => { throw new Error(err.message + ' — ' + J(await page.evaluate(() => [document.getElementById('quarryMsg').className, document.getElementById('quarryMsg').textContent]))); });
  const msg = await page.evaluate(() => document.getElementById('quarryMsg').textContent);
  const sent = log.slice(before).find(e => e.m === 'POST' && /approve|resplit/.test(e.query.action || ''));
  if (sent && sent.status === 200) await page.waitForFunction(() => !document.getElementById('quarryBackdrop').classList.contains('open'), null, { timeout: 10000 }).catch(() => {});
  return { sent, msg };
}
const quarryRateSent = body => !!(body && body.quarry && ('rate' in body.quarry || 'hourlyRate' in body.quarry));
// The bulk approve card for one pending day: its text, its rate boxes, and the body it would send.
const bulkFor = (page, id) => page.evaluate(async id => {
  const r = await fetch('/api/timesheet-entries?status=submitted_approved&scope=all&from=2026-08-01&to=2026-08-31', { headers: authHeaders() });
  const e = ((await r.json()).entries || []).find(x => String(x.id) === String(id));
  await openBulkApprove([e], 'test');
  await new Promise(res => setTimeout(res, 800));
  const g = bulkGroups.find(x => x.type === 'quarry');
  const wrap = document.getElementById('bulkGroupsWrap');
  const out = { text: wrap.innerText, html: wrap.innerHTML, boxes: [...wrap.querySelectorAll('input[placeholder="auto · per employee"]')].length,
    body: g ? buildBulkBody(g, e) : null, intro: document.querySelector('#bulkBackdrop .bulk-intro').innerText };
  try { closeBulk(true); } catch (_) { /* no such */ }
  return out;
}, id);
const sendsRate = body => quarryOf(body).some(qq => qq && ('rate' in qq || 'hourlyRate' in qq));

async function main() {
  await setup();
  await seed();
  const port = await new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  BASE = 'http://127.0.0.1:' + port;
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });

  // ── Payroll level 1 ────────────────────────────────────────────────────
  console.log('\nPayroll level 1: a row sent to the quarry shows no rate and sends none');
  {
    const { ctx, page, errors, log } = await openPayroll('PR1');
    const id = await postedTurfDay();
    await openSplit(page, id, 'resplit');
    const html = await tableHtml(page), text = await tableText(page), boxes = await rateBoxes(page);
    const hidden = (text.match(/Not shown at your level/g) || []).length;
    assert('re-editing a turf day posted at 77.77: no rate anywhere in the window, no rate box, both quarry rows read "Not shown at your level"',
      !html.includes(RATE) && boxes.length === 0 && hidden === 2, `${hidden} ${J(boxes)} ${text.slice(0, 400)}`);
    assert('  the Crushing row still asks for its product (Product 7A)',
      await page.evaluate(() => { const s = document.querySelector('#splitTbody select.dest-product, #splitTbody input.dest-time[type="text"]'); return !!s && s.value === 'Product 7A'; }));
    const { sent, msg } = await save(page, log);
    assert('  its save sends no rate and says moneyHidden; both rows keep 77.77',
      sent && sent.status === 200 && sent.sent && sent.sent.moneyHidden === true && quarryOf(sent.sent).length === 2 && !sendsRate(sent.sent)
      && (await posted(id)) === POSTED, `${msg} ${J(sent && sent.sent)} ${await posted(id)}`);
    assert('  the answer\'s entry carries no rate', sent && !J(sent.body).includes(RATE), J(sent && sent.body).slice(0, 300));

    const fresh = await turfDay();
    await openSplit(page, fresh, 'approve');
    await sendRowToQuarry(page, 'crushing:loc-1');
    const text2 = await tableText(page), boxes2 = await rateBoxes(page);
    assert('approving a fresh turf day, its row sent to Crushing: no rate box, "Not shown at your level", the product asked for',
      boxes2.length === 0 && /Not shown at your level/.test(text2)
      && await page.evaluate(() => !!document.querySelector('#splitTbody select.dest-product, #splitTbody input.dest-time[type="text"]')), `${J(boxes2)} ${text2.slice(0, 300)}`);
    const { sent: s2, msg: m2 } = await save(page, log);
    assert('  its save goes through with no rate (not asked for one); the row takes the employee\'s list rate (30)',
      s2 && s2.status === 200 && !sendsRate(s2.sent) && s2.sent.moneyHidden === true && (await posted(fresh)) === J([[30], []]),
      `${m2} ${J(s2 && s2.sent)} ${await posted(fresh)}`);
    assert('  no page errors', errors.length === 0, J(errors));
    await ctx.close();
  }

  // ── Payroll level 3 ────────────────────────────────────────────────────
  console.log('\nPayroll level 3: the rate in its box, as before');
  {
    const { ctx, page, errors, log } = await openPayroll('PR3');
    const id = await postedTurfDay();
    await openSplit(page, id, 'resplit');
    const boxes = await rateBoxes(page), text = await tableText(page);
    assert('re-editing a turf day posted at 77.77: both rate boxes hold 77.77, nothing says "Not shown"',
      boxes.length === 2 && boxes.every(v => Number(v) === 77.77) && !/Not shown at your level/.test(text), J(boxes));
    await page.evaluate(() => splitRows.forEach((r, i) => { if (r.dest_division === 'quarry') splitOnChange(i, 'dest_rate', '81.5'); }));
    const { sent } = await save(page, log);
    assert('  a rate typed there (81.5) is sent and stored as typed',
      sent && sent.status === 200 && sendsRate(sent.sent) && !sent.sent.moneyHidden && (await posted(id)) === J([[81.5], [81.5]]),
      `${J(sent && sent.sent)} ${await posted(id)}`);
    const fresh = await turfDay();
    await openSplit(page, fresh, 'approve');
    await sendRowToQuarry(page, 'daily:loc-1');
    const boxes2 = await rateBoxes(page);
    await answerHaul(page);
    await page.evaluate(() => { splitSave(); });
    await page.waitForFunction(() => /error/.test(document.getElementById('splitMsg').className), null, { timeout: 10000 }).catch(() => {});
    const msg = await page.evaluate(() => document.getElementById('splitMsg').textContent);
    assert('a fresh row sent to the quarry: a rate box, and the save asks for a rate before posting',
      boxes2.length === 1 && /give this row an hourly rate/.test(msg) && (await posted(fresh)) === J([[], []]), `${J(boxes2)} ${msg}`);
    assert('  no page errors', errors.length === 0, J(errors));
    await ctx.close();
  }

  // ── A level 3 page left open, its login lowered ───────────────────────
  console.log('\nA Payroll level 3 page left open, the login lowered to level 1 since');
  {
    const { ctx, page, errors, log } = await openPayroll('DEMO');
    const id = await postedTurfDay();
    await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [J({ payroll: 'level1' }), U.DEMO.id]);
    await openSplit(page, id, 'resplit');
    const html = await tableHtml(page), boxes = await rateBoxes(page), text = await tableText(page);
    assert('re-editing a posted day: the answer said quarryRatesHidden, so no rate, no rate box, "Not shown at your level"',
      !html.includes(RATE) && boxes.length === 0 && /Not shown at your level/.test(text), `${J(boxes)} ${text.slice(0, 300)}`);
    const { sent, msg } = await save(page, log);
    assert('  its save sends no rate and says moneyHidden; both rows keep 77.77',
      sent && sent.status === 200 && sent.sent.moneyHidden === true && !sendsRate(sent.sent) && (await posted(id)) === POSTED,
      `${msg} ${J(sent && sent.sent)} ${await posted(id)}`);
    assert('  no page errors', errors.length === 0, J(errors));
    await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [J(PEOPLE.DEMO), U.DEMO.id]);
    await ctx.close();
  }

  // ── A quarry day's own window ─────────────────────────────────────────
  console.log('\nA quarry day\'s own window and the bulk card: no quarry rate below Payroll level 3');
  {
    const { ctx, page, errors, log } = await openPayroll('PR1');
    const id = await postedQuarryDay();
    await openQuarry(page, id, 'resplit');
    const f = await quarryForm(page);
    assert('level 1, Edit Row on a quarry day posted at 41.37: no rate box, no rate, never the $26 default, "Not shown at your level"',
      f.boxes.length === 0 && !f.html.includes(QRATE) && !/Default quarry rate/.test(f.html) && /Not shown at your level/.test(f.text),
      `${J(f.boxes)} ${f.text.slice(0, 300)}`);
    const { sent, msg } = await saveQuarry(page, log);
    assert('  its save sends no rate and says moneyHidden; the row keeps 41.37',
      sent && sent.status === 200 && sent.sent && sent.sent.moneyHidden === true && !quarryRateSent(sent.sent)
      && (await posted(id)) === J([[], [Number(QRATE)]]), `${msg} ${J(sent && sent.sent)} ${await posted(id)}`);

    const fresh = await quarryDay('crushing:loc-1');
    await openQuarry(page, fresh, 'approve');
    const f2 = await quarryForm(page);
    assert('level 1, Approve & Inject on a fresh Crushing day: no rate box, "Not shown at your level", the product still asked for',
      f2.boxes.length === 0 && /Not shown at your level/.test(f2.text) && /q_productName/.test(f2.html), `${J(f2.boxes)} ${f2.text.slice(0, 300)}`);
    await page.evaluate(() => { const el = document.getElementById('q_productName'); el.value = 'Product 7A'; });
    const { sent: s2, msg: m2 } = await saveQuarry(page, log);
    assert('  its save sends no rate and says moneyHidden; the row takes the employee\'s list rate (30)',
      s2 && s2.status === 200 && s2.sent.moneyHidden === true && !quarryRateSent(s2.sent) && (await posted(fresh)) === J([[30], []]),
      `${m2} ${J(s2 && s2.sent)} ${await posted(fresh)}`);

    const pending = await quarryDay('daily:loc-1');
    const b = await bulkFor(page, pending);
    assert('level 1, the bulk approve card: no quarry rate box, "Not shown at your level"; its body sends no rate and says moneyHidden',
      b.boxes === 0 && /Not shown at your level/.test(b.text) && b.body && b.body.moneyHidden === true && !quarryRateSent(b.body),
      `${b.boxes} ${J(b.body)} ${b.text.slice(0, 300)}`);
    assert('  its intro asks for no quarry rate', /Set the cost code \/ sub code once per project/.test(b.intro) && !/quarry rate/i.test(b.intro), b.intro);
    assert('  no page errors', errors.length === 0, J(errors));
    await ctx.close();
  }
  {
    // A window opened at level 1, the login promoted to level 3 before it saves.
    const { ctx, page, log } = await openPayroll('UP');
    const id = await postedQuarryDay();
    await openQuarry(page, id, 'resplit');
    await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [J({ payroll: 'level3' }), U.UP.id]);
    const { sent, msg } = await saveQuarry(page, log);
    assert('a quarry Edit Row opened at level 1 and saved after the login was promoted to level 3: it says moneyHidden, so the row keeps 41.37',
      sent && sent.status === 200 && sent.sent.moneyHidden === true && !quarryRateSent(sent.sent) && (await posted(id)) === J([[], [Number(QRATE)]]),
      `${msg} ${J(sent && sent.sent)} ${await posted(id)}`);
    await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [J(PEOPLE.UP), U.UP.id]);
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await openPayroll('PR3');
    const id = await postedQuarryDay();
    await openQuarry(page, id, 'resplit');
    const f = await quarryForm(page);
    assert('level 3, Edit Row: the box holds 41.37, nothing says "Not shown" (as before)',
      f.boxes.length === 1 && Number(f.boxes[0]) === Number(QRATE) && !/Not shown at your level/.test(f.text), `${J(f.boxes)} ${f.text.slice(0, 200)}`);
    await page.evaluate(() => closeQuarry());
    const pending = await quarryDay('daily:loc-1');
    const b = await bulkFor(page, pending);
    assert('  the bulk card: a rate box, and its body sends a rate (no moneyHidden), as before',
      b.boxes === 1 && b.body && !b.body.moneyHidden && quarryRateSent(b.body), `${b.boxes} ${J(b.body)}`);
    assert('  no page errors', errors.length === 0, J(errors));
    await ctx.close();
  }
  {
    // A level 3 page left open, the login lowered to level 1 since.
    const { ctx, page, errors, log } = await openPayroll('DEMO');
    const id = await postedQuarryDay();
    await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [J({ payroll: 'level1' }), U.DEMO.id]);
    await openQuarry(page, id, 'resplit');
    const f = await quarryForm(page);
    assert('a level 3 page whose login was lowered: Edit Row\'s answer said quarryRatesHidden, so no rate box, "Not shown at your level"',
      f.boxes.length === 0 && /Not shown at your level/.test(f.text) && !f.html.includes(QRATE), `${J(f.boxes)} ${f.text.slice(0, 300)}`);
    const { sent, msg } = await saveQuarry(page, log);
    assert('  its save sends no rate and says moneyHidden; the row keeps 41.37',
      sent && sent.status === 200 && sent.sent.moneyHidden === true && !quarryRateSent(sent.sent) && (await posted(id)) === J([[], [Number(QRATE)]]),
      `${msg} ${J(sent && sent.sent)} ${await posted(id)}`);
    assert('  no page errors', errors.length === 0, J(errors));
    await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [J(PEOPLE.DEMO), U.DEMO.id]);
    await ctx.close();
  }

  // ── A page opened before this change, at level 1 ──────────────────────
  console.log('\nThe page before this change, open at level 1');
  if (!OLD_HTML) {
    console.log('  (no old page to serve — set OLD_PAYROLL_HTML)');
  } else {
    const { ctx, page, log } = await openPayroll('PR1', '/payroll-old.html');
    const id = await postedTurfDay();
    await openSplit(page, id, 'resplit');
    const html = await tableHtml(page);
    assert('it is sent no rate (its rate boxes come up blank)', !html.includes(RATE), html.slice(0, 300));
    await answerHaul(page);
    await page.evaluate(() => { splitSave(); });
    await page.waitForFunction(() => /success|error/.test(document.getElementById('splitMsg').className), null, { timeout: 10000 }).catch(() => {});
    const asked = await page.evaluate(() => document.getElementById('splitMsg').textContent);
    assert('  so it asks for one before saving (nothing posted yet)', /hourly rate/.test(asked) && (await posted(id)) === POSTED, asked);
    await page.evaluate(() => splitRows.forEach((r, i) => { if (r.dest_division === 'quarry') splitOnChange(i, 'dest_rate', '999'); }));
    const { sent, msg } = await save(page, log);
    assert('  with 999 typed, its save goes through and both rows keep 77.77 (999 is not stored)',
      sent && sent.status === 200 && (await posted(id)) === POSTED, `${msg} ${J(sent && sent.sent)} ${await posted(id)}`);
    const fresh = await turfDay();
    await openSplit(page, fresh, 'approve');
    await sendRowToQuarry(page, 'daily:loc-1');
    await page.evaluate(() => splitOnChange(0, 'dest_rate', '999'));
    const { sent: s2, msg: m2 } = await save(page, log);
    assert('  a fresh row it sends to the quarry at a typed 999 takes the employee\'s list rate (30)',
      s2 && s2.status === 200 && (await posted(fresh)) === J([[], [30]]), `${m2} ${J(s2 && s2.sent)} ${await posted(fresh)}`);
    await ctx.close();
  }
}

main()
  .catch(err => { failed++; _err('  ✗ threw:', err && err.stack); })
  .finally(async () => {
    try { if (browser) await browser.close(); } catch { /* ok */ }
    try { server.close(); } catch { /* ok */ }
    try { await teardown(); } catch { /* ok */ }
    await pool.end();
    _log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
