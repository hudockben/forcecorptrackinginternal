#!/usr/bin/env node
'use strict';
/**
 * Buttons and checkboxes that pass typed text to their handler still work when
 * the text holds an apostrophe or a backslash, and the sub-code production PDF
 * shows the job, cost code and sub code as text. In a real browser.
 *
 * Run: node scripts/test-handler-quotes-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       default /opt/pw-browsers/chromium)
 *
 * The division pages put names and codes into inline handlers as '…' strings.
 * Escaping them for HTML alone (esc(), or ' turned into &#39;) leaves the
 * handler's JavaScript unescaped, because the browser decodes the attribute
 * before it reads the script. So an apostrophe ended the string: the crew
 * checkbox and Select All for an employee named O'Brien did nothing, nor did
 * the ⇩ PDF button of a sub code such as 6' Chain Link, nor the production
 * plan's bid item row for it. A backslash passed a different value (Fence\Gate
 * arrived as FenceGate), and a line break, which a spreadsheet cell can hold
 * and an import keeps, made the handler a syntax error. And the PDF wrote the
 * job name, cost code, sub code and the table's unit into its print window
 * raw, so markup in any of them became part of the report.
 *
 * Select All then updated each box by matching its label, cut at the first
 * "(", or its handler's text against the names. Neither matched a name such
 * as Sean O'Neil (Jr) once the handler held it JS-escaped, so that box kept
 * showing the old state while the name had been assigned.
 *
 * Checked on all three division pages, over a stub server: each employee's and
 * each piece of equipment's checkbox assigns exactly that name; Select All
 * assigns every one and ticks every box, and Deselect All takes them all off
 * and clears every box; each sub code's PDF button opens its report, whose title
 * and headings read as the job and codes are typed, with nothing made from one;
 * each production plan row picks its own bid item. The page raises no error.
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
// A code as it reads in this log: a line break in it shown as \n.
const show = s => String(s).replace(/\n/g, '\\n');

const PAGES = [
  { file: 'tracker.html',         division: 'turf',   pre: 'fct_' },
  { file: 'paving.html',          division: 'paving', pre: 'fct_paving_' },
  { file: 'kiewit-pinetree.html', division: 'kiewit', pre: 'fct_kiewit_' },
];

// Pat O'Brien is the foreman, so his label reads "Pat O'Brien (Foreman)".
const EMPLOYEES = [`Pat O'Brien`, 'Back\\slash Bob', 'Ann Lee', `Sean O'Neil (Jr)`];
const EQUIPMENT = [`6' Mower`, 'Skid Steer', `6' Trailer (Tandem)`];
// What each assignment checkbox's label reads.
const LABELS = [...EMPLOYEES.map((n, i) => i === 0 ? `${n} (Foreman)` : n), ...EQUIPMENT];
// The job's name has markup but no apostrophe, so its own PDF buttons were not
// already broken by it: each sub code decides whether its button works.
const JOB_NAME = 'Smith <b>North</b> &amp; "Sons"';
const BID = [
  { cost_code: '02-100', sub_code: `6' Chain Link`, unit: '<u>LF</u> & "ft"', quantity: 1000 },
  // No apostrophe here, so this button worked before: it shows what the
  // report itself does with markup, in its headings and in the table's unit.
  { cost_code: '02-200 <i>Site</i>', sub_code: '<img src=x onerror=window.__ran=(window.__ran||[]).concat(/pdf/.source)>', unit: '<u>EA</u>', quantity: 50 },
  { cost_code: '02-300', sub_code: 'Fence\\Gate', unit: 'EA', quantity: 20 },
  { cost_code: '02-400', sub_code: 'Chain Link\n6 ft', unit: 'LF', quantity: 30 },
];

const ADMIN = { id: 7, username: 'office', role: 'admin', companyCode: 'FCT', isPlatformAdmin: true,
  allowedDivisions: ['turf', 'paving', 'kiewit'], divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin' } };

async function run(browser, { file, division, pre }) {
  console.log(`\n${file}`);
  const job = { id: 'm1', 'project-name': JOB_NAME, client: 'Penn Cambria SD', status: 'In Progress',
    bidItems: BID.map((b, i) => ({ id: 'bi' + i, ...b, unit_price: 10 })),
    assigned_employees: [], assigned_equipment: [] };
  const STORE = {
    [`${pre}projects_index`]: { ids: ['m1'], _ts: 1000 },
    [`${pre}project_m1`]: job,
    [`${pre}lists`]: { employees: EMPLOYEES.map((name, i) => ({ name, job_class: i === 0 ? 'Foreman' : '' })),
                       equipment: EQUIPMENT.map(name => ({ name, unit_cost: 0 })) },
  };
  const puts = [];

  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ user, division }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { user: ADMIN, division });
  await page.route('**/api/**', route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/data/_batch') {
      const values = {};
      (u.searchParams.get('keys') || '').split(',').forEach(k => { if (k in STORE) values[k] = STORE[k]; });
      return json({ values });
    }
    if (p === '/api/data/_keys') {
      const prefix = u.searchParams.get('prefix') || '';
      return json({ prefix, ids: Object.keys(STORE).filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length)) });
    }
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      if (m === 'GET') return json({ value: key in STORE ? STORE[key] : null, updated_at: null });
      try { puts.push({ key, value: JSON.parse(req.postData() || '{}').value }); } catch {}
      return json({ ok: true });
    }
    if (p === '/api/daily-rows') return json(m === 'GET' ? { rows: [], hasMore: false } : { ok: true });
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    return json({ ok: true, value: null, user: null, employees: [], jobs: [], entries: [], rows: [], groups: [] });
  });

  await page.goto((await BASE) + '/' + file);
  await page.waitForFunction(n => typeof _projectsLoaded !== 'undefined' && _projectsLoaded && projectsList.length === 1
    && typeof _listsLoaded !== 'undefined' && _listsLoaded && lists.employees.length === n, EMPLOYEES.length, { timeout: 20000 });

  // ── Crew and equipment assignment ───────────────────────────────────────────
  console.log('  [Project Dashboard ▸ assigned crew and equipment]');
  await page.click('.tab-btn[data-tab=info]');
  await page.waitForFunction(n => document.querySelectorAll('#proj-root .assign-check input[type=checkbox]').length === n,
    EMPLOYEES.length + EQUIPMENT.length, { timeout: 10000 });
  // A box is found by its label's whole text: a name may hold a "(" itself.
  const tick = text => page.evaluate(text => {
    const label = [...document.querySelectorAll('#proj-root .assign-check')]
      .find(l => l.textContent.trim().replace(/\s+/g, ' ') === text);
    if (!label) return 'no checkbox';
    label.querySelector('input').click();
    const p = getProj('m1');
    return { employees: (p.assigned_employees || []).slice(), equipment: (p.assigned_equipment || []).slice() };
  }, text);
  for (const [field, names, first] of [['employees', EMPLOYEES, 0], ['equipment', EQUIPMENT, EMPLOYEES.length]]) {
    for (const [i, name] of names.entries()) {
      const on = await tick(LABELS[first + i]);
      ok(`ticking ${name} assigns exactly that name`, on[field] && on[field].length === 1 && on[field][0] === name, JSON.stringify(on));
      const off = await tick(LABELS[first + i]);
      ok('  and unticking it takes it off again', off[field] && off[field].length === 0, JSON.stringify(off));
    }
  }
  // Both buttons pressed at once; the boxes read straight after, as the user
  // sees them before anything else redraws the list.
  const pressAll = () => page.evaluate(() => {
    const btns = [...document.querySelectorAll('#proj-root .assign-col-wrap .assign-col-label button')];
    btns.forEach(b => b.click());
    const p = getProj('m1');
    return { employees: (p.assigned_employees || []).slice(), equipment: (p.assigned_equipment || []).slice(), buttons: btns.length,
      boxes: [...document.querySelectorAll('#proj-root .assign-check')]
        .map(l => ({ label: l.textContent.trim().replace(/\s+/g, ' '), checked: l.querySelector('input').checked })) };
  });
  const boxesAre = (boxes, checked) => boxes.length === LABELS.length && boxes.every(b => b.checked === checked);
  const wrong = (boxes, checked) => JSON.stringify(boxes.filter(b => b.checked !== checked).map(b => b.label));
  puts.length = 0;
  const all = await pressAll();
  ok('Select All assigns every employee by name',
    all.employees.length === EMPLOYEES.length && EMPLOYEES.every(n => all.employees.includes(n)), JSON.stringify(all.employees));
  ok('  and every piece of equipment',
    all.equipment.length === EQUIPMENT.length && EQUIPMENT.every(n => all.equipment.includes(n)), JSON.stringify(all.equipment));
  ok('  and ticks every box, a name holding "(" and an apostrophe included', boxesAre(all.boxes, true), wrong(all.boxes, true));
  // The page saves a job 600ms after its last change.
  for (let t = 0; t < 30 && !puts.some(x => x.key === `${pre}project_m1`); t++) await sleep(100);
  const saved = puts.filter(x => x.key === `${pre}project_m1`).pop();
  ok('  and the job is saved with them',
    saved && EMPLOYEES.every(n => (saved.value.assigned_employees || []).includes(n))
    && EQUIPMENT.every(n => (saved.value.assigned_equipment || []).includes(n)),
    JSON.stringify(saved && { e: saved.value.assigned_employees, q: saved.value.assigned_equipment }));
  const none = await pressAll();
  ok('Deselect All takes every name off again',
    none.employees.length === 0 && none.equipment.length === 0, JSON.stringify({ e: none.employees, q: none.equipment }));
  ok('  and clears every box', boxesAre(none.boxes, false), wrong(none.boxes, false));

  // ── Daily Production Rate ▸ ⇩ PDF ───────────────────────────────────────────
  console.log('  [Daily Production Rate ▸ ⇩ PDF]');
  const today = new Date().toISOString().slice(0, 10);
  await page.evaluate(({ bid, today }) => {
    const p = getProj('m1');
    p.dailyRows = bid.map((b, i) => ({ id: 'r' + i, project_id: 'm1', date: today, cost_code: b.cost_code,
      sub_code: b.sub_code, quantity: 10 + i, labor_hours: 8, equip_hours: 2, rate: 30, employees: [] }));
    // The print window, caught: what the report writes into it. A report
    // opens through dwReportTab (report-tab.js), which posts the document
    // to a noopener tab over a BroadcastChannel; with none on the page it
    // writes into the window open('') hands back, which is caught here.
    window.__printed = [];
    window.BroadcastChannel = undefined;
    window.open = () => ({ document: { write: (...c) => window.__printed.push(c.join('')), close() {} }, focus() {}, print() {} });
    openProductionRateView('m1');
  }, { bid: BID, today });
  const buttons = await page.evaluate(() => document.querySelectorAll('#prod-fs-body button[title="Export to PDF"]').length);
  ok('each sub code has its PDF button', buttons === BID.length, String(buttons));
  for (let i = 0; i < BID.length; i++) {
    const b = BID[i];
    const doc = await page.evaluate(i => {
      window.__printed = [];
      document.querySelectorAll('#prod-fs-body button[title="Export to PDF"]')[i].click();
      if (!window.__printed.length) return null;
      const d = new DOMParser().parseFromString(window.__printed.join(''), 'text/html');
      const text = sel => { const e = d.querySelector(sel); return e ? e.textContent : null; };
      return {
        title: d.title, h1: text('h1'), h2: text('h2'),
        made: [...d.querySelectorAll('body img, body b, body i, body u')].map(e => e.outerHTML.slice(0, 60)),
        head: [...d.querySelectorAll('thead th')].map(th => th.textContent).filter(t => /^Quantity/.test(t)),
      };
    }, i);
    console.log(`    [${b.cost_code} / ${show(b.sub_code)}]`);
    ok('its PDF button opens the report', !!doc);
    // A document's title reads with its white space collapsed.
    ok('  the window\'s title names the job and codes as typed',
      doc && doc.title === `${JOB_NAME} — ${b.cost_code} / ${b.sub_code} Production Report`.replace(/\s+/g, ' '),
      JSON.stringify(doc && doc.title));
    ok('  and so do its headings',
      doc && doc.h1 === JOB_NAME && doc.h2 === `${b.cost_code} — ${b.sub_code}`, JSON.stringify(doc && [doc.h1, doc.h2]));
    ok('  the quantity header carries the unit as typed',
      doc && doc.head.length === 1 && doc.head[0] === `Quantity (${b.unit})`, JSON.stringify(doc && doc.head));
    ok('  and nothing in the report is made from them', doc && doc.made.length === 0, JSON.stringify(doc && doc.made));
  }
  await page.evaluate(() => { if (typeof closeProductionRateView === 'function') closeProductionRateView(); });

  // ── Production plan ▸ bid item rows ─────────────────────────────────────────
  console.log('  [Production plan ▸ all bid items]');
  for (const b of BID) {
    const key = `${b.cost_code}||${b.sub_code}`;
    const got = await page.evaluate(({ i }) => {
      _pp.projId = 'm1'; _pp.biKey = null; _pp.multiCode = true;
      _ppOpen();
      const cells = [...document.querySelectorAll('#pp-overlay td[onclick^="_ppSetBi("]')]
        .filter(td => !/_ppSelectDay/.test(td.getAttribute('onclick')));
      if (cells.length <= i) return { cells: cells.length };
      cells[i].click();
      const r = { biKey: _pp.biKey, multiCode: _pp.multiCode, cells: cells.length };
      _ppClose();
      return r;
    }, { i: BID.indexOf(b) });
    ok(`the row for ${show(b.sub_code)} picks that bid item`, got.biKey === key && got.multiCode === false, JSON.stringify(got));
  }

  // ── Nothing ran ─────────────────────────────────────────────────────────────
  await sleep(300);
  const left = await page.evaluate(() => (window.__ran || []).slice());
  ok('nothing in a name or code ran', left.length === 0, JSON.stringify(left));
  ok('no page errors from the time the page opened', errors.length === 0, errors.slice(0, 4).join(' | '));
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try {
    for (const p of PAGES) await run(browser, p);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
