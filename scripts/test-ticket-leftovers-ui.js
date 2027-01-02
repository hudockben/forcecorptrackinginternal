#!/usr/bin/env node
'use strict';
/**
 * Manage System → Data Check's third section, "Leftover truck tickets"
 * (api/company/ticket-leftovers.js, its SQL covered by
 * test-ticket-leftovers-sql.js), in a real browser against the real API and
 * a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pass@localhost/some_test node scripts/test-ticket-leftovers-ui.js
 *      (skips cleanly without a Chrome; set CHROME_EXECUTABLE_PATH, or have
 *       Playwright's Chromium at /opt/pw-browsers)
 *
 * Checks that the link divisions.html#data-check opens Data Check for an
 * admin with an explicit answer ("none", checked when); that no one else's
 * page asks this check anything; that the line above the tabs counts the
 * leftovers still there and the tickets set aside by a save in the last 30
 * days (an older copy, one back on the list and one cleared from Data Check
 * are listed, not counted); that Review lists both, per division,
 * with what the ticket was, its job, its cost row and the last backup that
 * held it; that values typed in a ticket (made-up markup in its number,
 * driver, material, job name, id) show as text and run nothing; that a
 * check answered 500, 404 or {} says "could not run" and nothing above the
 * tabs, the other checks answering as ever; and that a phone's width holds
 * the list with no sideways scroll. Invented names only.
 */

const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [
  process.env.CHROME_EXECUTABLE_PATH,
  process.env.PW_CHROMIUM,
  '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }
process.env.CHROME_EXECUTABLE_PATH = CHROME;

const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET   = 'ticket-leftovers-ui-secret';
process.env.DATABASE_URL = URL_;

const client = new Pool({ connectionString: URL_, max: 4 });
function makeSql(c) {
  return (strings, ...values) => {
    let text = '';
    strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    return c.query(text, values).then(r => r.rows);
  };
}
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(client) };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
const { launchBrowser } = require(path.join(ROOT, 'api/lib/pdf.js'));
const LEFT_FILE = path.join(ROOT, 'api/company/ticket-leftovers.js');
const ROUTES = {
  '/api/auth/verify':                  require(path.join(ROOT, 'api/auth/verify.js')),
  '/api/company/users':                require(path.join(ROOT, 'api/company/users.js')),
  '/api/email/report-schedules':       require(path.join(ROOT, 'api/email/report-schedules.js')),
  '/api/company/deleted-came-back':    require(path.join(ROOT, 'api/company/deleted-came-back.js')),
  '/api/company/hidden-archived-jobs': require(path.join(ROOT, 'api/company/hidden-archived-jobs.js')),
};
// Before this route existed the address answered as any unknown /api/ path
// here does, {} — which the page must not take for "none".
if (fs.existsSync(LEFT_FILE)) ROUTES['/api/company/ticket-leftovers'] = require(LEFT_FILE);

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 600) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sameList = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const cell = (row, i) => ((row && row.cells) || [])[i] || '';

function adapt(handler) {
  return (req, res, body) => {
    const u = new globalThis.URL(req.url, 'http://x');
    const vreq = { method: req.method, headers: req.headers, query: Object.fromEntries(u.searchParams), body };
    const vres = {
      statusCode: 200,
      setHeader: (k, v) => res.setHeader(k, v),
      status(c) { this.statusCode = c; return this; },
      json(o) { res.writeHead(this.statusCode, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); return this; },
      end() { res.writeHead(this.statusCode); res.end(); return this; },
    };
    return Promise.resolve(handler(vreq, vres)).catch(err => { res.writeHead(500); res.end(String(err.message)); });
  };
}

// What this check answers: 'real', a status, or 'empty' for a bare {}.
let answer = 'real';
let calls = 0;
function stand(res, how) {
  if (how === 'empty') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{}'); }
  res.writeHead(how, { 'Content-Type': how === 404 ? 'text/html' : 'application/json' });
  return res.end(how === 404 ? '<h1>Not found</h1>' : JSON.stringify({ ok: false, error: 'The check could not be run: timeout' }));
}
const server = http.createServer(async (req, res) => {
  const p = decodeURIComponent(new globalThis.URL(req.url, 'http://x').pathname);
  if (p === '/api/company/ticket-leftovers') {
    calls++;
    if (answer !== 'real') return stand(res, answer);
  }
  if (ROUTES[p]) {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => { let body = {}; try { body = raw ? JSON.parse(raw) : {}; } catch {} adapt(ROUTES[p])(req, res, body); });
    return;
  }
  if (p.startsWith('/api/')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{}'); }
  const f = path.join(ROOT, p === '/' ? 'index.html' : p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(f));
});

const CO = 'TESTTLUI';
async function cleanUp() {
  await client.query("DELETE FROM app_data WHERE split_part(key, ':', 1) = $1", [CO]);
  await client.query('DELETE FROM app_data_snapshots WHERE company_code = $1', [CO]);
  await client.query('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await client.query('DELETE FROM trucking_entries WHERE company_code = $1', [CO]);
  await client.query('DELETE FROM trucking_entries_cleared WHERE company_code = $1', [CO]);
  await client.query('DELETE FROM report_schedules WHERE company_code = $1', [CO]);
  await client.query('DELETE FROM users WHERE company_code = $1', [CO]);
  await client.query('DELETE FROM companies WHERE code = $1', [CO]);
}
const put = (key, value, at) => client.query('INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, $3)',
  [CO + ':' + key, JSON.stringify(value), at || '2026-12-22T08:00:00Z']);
const row = (d, id, extra) => {
  const r = Object.assign({ tr_number: null, driver: null, truck_type: 'Tri-Axle 12', project_id: '', date: '2026-12-01',
    material_hauled: 'Stone', loads: 10, hours: 5, tr_row_id: null }, extra || {});
  return client.query(`INSERT INTO trucking_entries (id, company_code, division, tr_number, driver, truck_type, project_id, date,
    material_hauled, loads, rate, hours, status, tr_row_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 100, $11, 'pending', $12)`,
  [id, CO, d, r.tr_number, r.driver, r.truck_type, r.project_id, r.date, r.material_hauled, r.loads, r.hours, r.tr_row_id]);
};
const kept = (d, id, entry, at, reason) => client.query(`INSERT INTO trucking_entries_cleared (company_code, division, id, entry, list_saved_at,
  cleared_at, cleared_by, reason) VALUES ($1, $2, $3, $4::jsonb, $5, $5, NULL, $6)`,
[CO, d, id, JSON.stringify(Object.assign({ id }, entry)), at, reason || 'left-on-write']);

// Made-up values that look like markup: what someone could type in a ticket.
const INJ = {
  id:     '"><img id="inj-id" src=x onerror="window.__hit=1">',
  tr:     '<b id="inj-tr">TR-0007</b>',
  driver: '<img id="inj-driver" src=x onerror="window.__hit=2">Test Driver Seven',
  mat:    '<svg id="inj-mat" onload="window.__hit=3"></svg>Stone',
  job:    '<script>window.__hit=4</script>Sample Field Job A',
  kept:   '<i id="inj-kept">Test Driver Three</i>',
};
const DAY = 24 * 3600 * 1000;
async function seedLeftovers() {
  await put('fct_project_job-100', { id: 'job-100', 'project-name': INJ.job, 'job-number': 'SF-A' });
  await put('fct_trucking:turf', [{ id: 'k1', tr_number: 'TR-0001' }], '2026-12-21T10:00:00Z');
  await row('turf', 'k1', { tr_number: 'TR-0001' });
  await row('turf', INJ.id, { tr_number: INJ.tr, driver: INJ.driver, material_hauled: INJ.mat, project_id: 'job-100', tr_row_id: 'r-lo1', date: '2026-11-03' });
  await client.query(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, rate, labor_hours)
    VALUES ('r-lo1', 'job-100', $1, 'turf', '2026-11-03', 'Test Foreman One', 30, 8)`, [CO]);
  await row('turf', 'lo-2', { tr_number: 'TR-0008', driver: 'Test Driver Eight', date: '2026-11-04' });
  await put('fct_trucking:paving', [], '2026-12-19T10:00:00Z');
  await row('paving', 'lo-p1', { tr_number: 'TR-0101', driver: 'Test Driver Two' });
  // Set aside: one in the last days (counted on the line), one long ago (listed only).
  await kept('turf', 'lo-new', { tr_number: 'TR-0003', driver: INJ.kept, date: '2026-10-01', loads: '4.00' }, new Date(Date.now() - 2 * DAY).toISOString());
  await kept('turf', 'lo-old', { tr_number: 'TR-0002', driver: 'Test Driver Four', date: '2026-01-01' }, new Date(Date.now() - 90 * DAY).toISOString());
  // Also recent, and not counted on the line (review R6B-4): k1, set aside by a save and on the list again since;
  // lo-clr, cleared from Data Check (not taken away by a save).
  await kept('turf', 'k1', { tr_number: 'TR-0001', driver: 'Test Driver One', date: '2026-12-01' }, new Date(Date.now() - 1 * DAY).toISOString());
  await kept('turf', 'lo-clr', { tr_number: 'TR-0005', driver: 'Test Driver Five', date: '2026-10-02' }, new Date(Date.now() - 3 * DAY).toISOString(), 'leftover');
}

(async () => {
  await cleanUp();
  await client.query("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Company UI', '{turf,paving,kiewit,mansio}')", [CO]);
  const people = {};
  const OTHERS = [
    ['tl.viewer', 'level1', { turf: 'level1', paving: 'level1' }, 'level 1'],
    ['tl.l2',     'level2', { turf: 'level2', paving: 'level2' }, 'level 2'],
    ['tl.l3',     'level3', { turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3' }, 'level 3'],
    ['tl.sales',  'level1', { turf: 'sales', paving: 'sales' }, 'sales in Turf and Paving'],
  ];
  for (const [username, role, roles] of [['tl.admin', 'admin', { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' }], ...OTHERS]) {
    const id = (await client.query(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
      VALUES ($1, $2, 'x', $3, $4) RETURNING id`, [username, CO, role, JSON.stringify(roles)])).rows[0].id;
    people[username] = jwt.sign({ userId: id, username, companyCode: CO, companyName: 'Sample Company UI', role, divisionRoles: roles,
      allowedDivisions: Object.keys(roles), isPlatformAdmin: false }, process.env.JWT_SECRET, { expiresIn: '1h' });
  }

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const blobFor = async username => {
    const v = await (await fetch(base + '/api/auth/verify', { headers: { Authorization: 'Bearer ' + people[username] } })).json();
    return JSON.stringify(Object.assign({ companyName: 'Sample Company UI' }, v.user));
  };
  const browser = await launchBrowser();
  const shots = process.env.SHOT_DIR || '';
  try {
    const open = async (username, url, width) => {
      const page = await browser.newPage();
      await page.setViewport({ width: width || 1440, height: 1000 });
      page.__errors = [];
      page.on('pageerror', e => page.__errors.push(e.message));
      page.on('dialog', d => d.dismiss().catch(() => {}));
      await page.evaluateOnNewDocument((t, u) => {
        if (sessionStorage.getItem('__seeded')) return;
        sessionStorage.setItem('__seeded', '1');
        localStorage.setItem('fct_token', t);
        localStorage.setItem('fct_user', u);
      }, people[username], await blobFor(username));
      await page.goto(base + url, { waitUntil: 'domcontentloaded' });
      return page;
    };
    const leftAnswer = page => page.evaluate(() => {
      const el = document.getElementById('dc-left-answer');
      return el ? el.innerText.replace(/\s+/g, ' ').trim() : null;
    });
    const alertState = page => page.evaluate(() => {
      const a = document.getElementById('dcAlert');
      const btn = document.getElementById('muTabBtnDataCheck');
      const b = btn.getBoundingClientRect();
      return { hidden: a.hidden || getComputedStyle(a).display === 'none', text: document.getElementById('dcAlertText').innerText.replace(/\s+/g, ' ').trim(),
        review: getComputedStyle(btn).display !== 'none' && b.width > 0 };
    });
    const review = async page => {
      if ((await alertState(page)).review) return page.click('#muTabBtnDataCheck');
      return page.evaluate(() => switchUserSubTab('datacheck'));
    };

    console.log('The link, for an admin, with nothing found');
    calls = 0;
    const page = await open('tl.admin', '/divisions.html#data-check');
    await page.waitForFunction(() => /checked/.test((document.getElementById('dc-left-answer') || {}).innerText || ''), { timeout: 10000 }).catch(() => {});
    ok('the section is there, under its own heading', await page.evaluate(() =>
      /Leftover truck tickets/i.test((document.querySelector('#dc-leftovers .mu-group-label') || {}).textContent || '')));
    const none = await leftAnswer(page);
    ok('  it answers outright: none, and when it checked',
      /^Turf, Paving, Kiewit Pinetree and Kiewit Mansio: none \(checked \w{3} \d{1,2}, \d{4}, \d{1,2}:\d{2} [AP]M\)\.$/.test(none || ''), none);
    ok('  asked once', calls >= 1, calls);
    ok('  nothing above the tabs but the panel\'s own heading', await page.evaluate(() =>
      document.getElementById('dcAlertText').innerText.trim() === 'Data check: nothing that was deleted has come back.'));

    console.log('\nNo one else\'s page asks it');
    for (const [username, , , who] of OTHERS) {
      calls = 0;
      const other = await open(username, '/divisions.html#data-check');
      await sleep(1500);
      ok(`${who}: not one request to this check`, calls === 0, calls);
      ok('  no page errors', other.__errors.length === 0, other.__errors.join(' | '));
      await other.close();
    }

    console.log('\nFound: the line above the tabs');
    await seedLeftovers();
    await page.click('.modal-close');
    await page.evaluate(() => { window.__hit = undefined; });
    await page.click('#addUserBtn');
    await page.waitForFunction(() => /leftover/.test(document.getElementById('dcAlertText').innerText), { timeout: 8000 }).catch(() => {});
    const a = await alertState(page);
    ok('it counts the leftovers still there, and the one set aside by a save in the last 30 days (not the older copy, nor one back on the list, nor one cleared from Data Check)',
      !a.hidden && a.text === 'Data check: 3 leftover truck tickets are hidden from the Trucking tab. 1 truck ticket was set aside by a save in the last 30 days (a copy is kept).'
      && a.review, a);

    console.log('\nReview');
    await review(page);
    await page.waitForSelector('#dc-leftovers .dc-left-there', { timeout: 8000 }).catch(() => {});
    const panel = await page.evaluate(() => ({
      answer: (document.getElementById('dc-left-answer') || {}).innerText,
      notes: [...document.querySelectorAll('#dc-leftovers .mu-note')].map(n => n.innerText.replace(/\s+/g, ' ').trim()),
      labels: [...document.querySelectorAll('#dc-leftovers .mu-group-label')].map(l => l.textContent.replace(/\s+/g, ' ').trim()),
      there: [...document.querySelectorAll('#dc-leftovers .dc-left-there')].map(t => ({ division: t.dataset.division,
        rows: [...t.querySelectorAll('tbody tr')].map(tr => ({ id: tr.getAttribute('data-ticket'), cells: [...tr.cells].map(td => td.innerText.replace(/\s+/g, ' ').trim()) })) })),
      aside: [...document.querySelectorAll('#dc-leftovers .dc-left-aside')].map(t => ({ division: t.dataset.division,
        rows: [...t.querySelectorAll('tbody tr')].map(tr => ({ id: tr.getAttribute('data-ticket'), cells: [...tr.cells].map(td => td.innerText.replace(/\s+/g, ' ').trim()) })) })),
      buttons: document.querySelectorAll('#dc-leftovers button, #dc-leftovers a').length,
    }));
    ok('its answer: how many still there, how many copies kept, where, when it checked',
      /^3 leftovers still there, 4 copies kept of ones set aside, in Turf, Paving, Kiewit Pinetree and Kiewit Mansio \(checked /.test((panel.answer || '').replace(/\s+/g, ' ')), panel.answer);
    ok('  says what a leftover is, that it is hidden and not saved back, and that nothing here changes anything',
      panel.notes.some(n => /A leftover is a truck ticket/.test(n) && /Leftovers are hidden/.test(n) && /no save can put one back/.test(n) && /Nothing here changes anything\./.test(n)), panel.notes);
    ok('  a heading per list with tickets; Kiewit Pinetree and Kiewit Mansio say none',
      panel.labels.some(l => /^Turf · 2 leftovers still there$/i.test(l)) && panel.labels.some(l => /^Turf · 4 copies kept of tickets set aside$/i.test(l))
      && panel.labels.some(l => /^Paving · 1 leftover still there$/i.test(l))
      && panel.notes.includes('Kiewit Pinetree: none.') && panel.notes.includes('Kiewit Mansio: none.'), panel);
    ok('  under Turf, the list it sits beside; under Paving, that the list is empty',
      panel.notes.some(n => /^Beside a ticket list of 1 ticket, last saved Dec 21, 2026/.test(n)) && panel.notes.some(n => /^The ticket list is empty, last saved Dec 19, 2026/.test(n)), panel.notes);
    const turf = (panel.there.find(t => t.division === 'turf') || { rows: [] }).rows;
    const lo1 = turf.find(r => r.id === INJ.id) || { cells: [] };
    ok('the leftover with markup typed in it: its id carried as written; number, day, job, driver, loads and hours as text',
      turf.length === 2 && lo1.cells[0] === INJ.tr && lo1.cells[1] === 'Nov 3, 2026' && lo1.cells[2] === INJ.job + ' · SF-A'
      && lo1.cells[3] === INJ.driver + ' · Tri-Axle 12' && lo1.cells[4] === '10 loads · 5 h', lo1);
    ok('  its cost row still in Daily Tracking; no backup kept has it on the list',
      /^Its cost row is still in Daily Tracking\s*No backup kept has it on the list$/.test(lo1.cells[5] || ''), lo1.cells[5]);
    const aside = (panel.aside.find(t => t.division === 'turf') || { rows: [] }).rows;
    ok('set aside: newest first, when, why, the copy kept; its driver as text',
      aside.length === 4 && sameList(aside.map(r => r.id), ['k1', 'lo-new', 'lo-clr', 'lo-old']) && aside[1].cells[3] === INJ.kept
      && /Taken away by a ticket save; copy kept$/.test(aside[1].cells[5] || ''), aside);
    ok('  k1 says it is back on the ticket list now; lo-clr that it was cleared from Data Check',
      /Taken away by a ticket save; copy kept\s*It is back on the ticket list now$/.test(cell(aside[0], 5))
      && /Cleared from Data Check; copy kept$/.test(cell(aside[2], 5)), [cell(aside[0], 5), cell(aside[2], 5)]);
    ok('  read only: no button or link in the section', panel.buttons === 0, panel.buttons);
    const harm = await page.evaluate(() => ({
      hit: window.__hit,
      ids: ['inj-id', 'inj-tr', 'inj-driver', 'inj-mat', 'inj-kept'].filter(id => document.getElementById(id)),
      tags: document.querySelectorAll('#dc-leftovers img, #dc-leftovers svg, #dc-leftovers b, #dc-leftovers i, #dc-leftovers script').length,
    }));
    ok('made-up markup made no element and ran nothing', harm.hit === undefined && !harm.ids.length && harm.tags === 0, harm);
    const spill = await page.evaluate(() => [...document.querySelectorAll('#dc-leftovers td')]
      .filter(td => { const r = document.createRange(); r.selectNodeContents(td);
        return [...r.getClientRects()].some(x => x.right > td.getBoundingClientRect().right + 1); })
      .map(td => td.dataset.label));
    ok('  nothing spills out of its cell', !spill.length, spill);
    if (shots) await page.screenshot({ path: path.join(shots, 'leftovers-found.png'), fullPage: true });

    console.log('\nOn a phone');
    await page.setViewport({ width: 390, height: 844 });
    await sleep(500);
    const phone = await page.evaluate(() => {
      const b = document.getElementById('muBody');
      const head = document.querySelector('#dc-leftovers .dc-left-there thead');
      const td = document.querySelector('#dc-leftovers .dc-left-there tbody td:nth-child(4)');
      const wide = [...document.querySelectorAll('#dc-leftovers *')].filter(e => e.getBoundingClientRect().right > window.innerWidth + 1).length;
      return { sw: b.scrollWidth, cw: b.clientWidth, headShown: head && getComputedStyle(head).display !== 'none',
        label: td && getComputedStyle(td, '::before').content, wide };
    });
    ok('the lists fit with no sideways scroll, each ticket a card with its lines labelled',
      phone.sw <= phone.cw + 1 && phone.headShown === false && phone.label === '"Driver / truck"' && phone.wide === 0, phone);
    if (shots) await page.screenshot({ path: path.join(shots, 'leftovers-phone.png') });
    await page.setViewport({ width: 1440, height: 1000 });

    console.log('\nA check that cannot run');
    for (const how of [500, 404, 'empty']) {
      answer = how;
      await page.click('#muTabBtnUsers');
      await page.click('.modal-close');
      const before = calls;
      await page.click('#addUserBtn');
      await page.waitForFunction(() => document.getElementById('dcAlert').hidden, { timeout: 8000 }).catch(() => {});
      await sleep(400);
      ok(`answered ${how === 'empty' ? '{}' : how}: nothing above the tabs`, calls > before && await page.$eval('#dcAlert', el => el.hidden), calls - before);
      await page.evaluate(() => switchUserSubTab('datacheck'));
      await page.waitForFunction(() => /^Could not run/.test((document.getElementById('dc-left-answer') || {}).innerText || ''), { timeout: 8000 }).catch(() => {});
      const said = await leftAnswer(page);
      const want = how === 500 ? /^Could not run: timeout$/ : how === 404 ? /^Could not run: .*404/ : /^Could not run: .*HTTP 200/;
      ok('  the section says it could not run, and why, listing nothing (never "none")', want.test(said || '')
        && await page.$$eval('#dc-leftovers table', t => t.length) === 0, said);
      ok('  the other two checks answered as ever', await page.evaluate(() =>
        /None of your divisions kept the old job list/.test(document.getElementById('dc-intro').innerText)
        && /: none \(checked /.test((document.getElementById('dc-hidden-answer') || {}).innerText || '')));
    }
    answer = 'real';
    ok('no page errors', page.__errors.length === 0, page.__errors.join(' | '));
  } finally {
    await browser.close();
    server.close();
    await cleanUp();
    await client.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
