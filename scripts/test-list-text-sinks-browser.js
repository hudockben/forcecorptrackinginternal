#!/usr/bin/env node
'use strict';
/**
 * Names from the lists and the daily rows are drawn as text in three places
 * that drew them as they were stored, on every job page, in a real browser.
 *
 * Run: node scripts/test-list-text-sinks-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       default /opt/pw-browsers/chromium)
 *
 * Found while checking the esc() fix (esc() escaping & < > as well as ")
 * with a crawl that stored script-running names and opened every tab. These
 * three never went through esc() at all, so they ran on every page before
 * the fix and after it:
 *   - Manage Lists ▸ Employees: each employee's job-class menu put the class
 *     in its option's label as stored (its value was escaped).
 *   - Equipment Utilization: a piece's Cost Codes cell joined the daily
 *     rows' cost codes as stored.
 *   - Production plan: both scheduling-conflict banners (one bid item, and
 *     All bid items) listed the double-booked employees as stored.
 * A class, a cost code or an employee such as <img src=x onerror=…> ran its
 * script for whoever opened them, and "A & B <C>" lost its <C>.
 *
 * Checked on Turf, Paving, Kiewit Pinetree and Kiewit Mansio, over a stub
 * server: each shows as stored, as text; nothing in one runs; no element
 * comes from one; the page raises no error.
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

const PAGES = [
  { file: 'tracker.html',         division: 'turf',   pre: 'fct_' },
  { file: 'paving.html',          division: 'paving', pre: 'fct_paving_' },
  { file: 'kiewit-pinetree.html', division: 'kiewit', pre: 'fct_kiewit_' },
  { file: 'kiewit-mansio.html',   division: 'mansio', pre: 'fct_mansio_' },
];
// Each one, if it ever ran, adds its tag to window.__ran.
const run = tag => `<img src=x onerror=window.__ran=(window.__ran||[]).concat(/${tag}/.source)>`;
const CLASS = 'Op & Laborer <Grade 2> ' + run('jobclass');
const CODES = ['02-100 Fence & Gate <A> ' + run('code1'), '03-200 ' + run('code2')];
const EMP   = 'Pat & Lee <Jr> ' + run('emp');
const EQUIP = 'Skid Steer';

const ADMIN = { id: 7, username: 'office', role: 'admin', companyCode: 'FCT', isPlatformAdmin: true,
  allowedDivisions: ['turf', 'paving', 'kiewit', 'mansio'],
  divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' } };

async function check(browser, { file, division, pre }) {
  console.log(`\n${file}`);
  const today = new Date();
  const ds = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-15`;
  const bid = CODES.map((c, i) => ({ id: 'b' + i, cost_code: c, sub_code: 'S' + i, unit: 'LF', quantity: 100 }))
    .concat([{ id: 'b2', cost_code: '04-300', sub_code: 'S2', unit: 'LF', quantity: 100 }]);
  const job = { id: 'm1', 'project-name': 'Penn Cambria', client: 'Penn Cambria SD', status: 'In Progress',
    bidItems: bid, assigned_employees: [EMP], assigned_equipment: [EQUIP] };
  const rows = CODES.map((c, i) => ({ id: 'r' + i, project_id: 'm1', date: ds, cost_code: c, sub_code: 'S' + i,
    quantity: 10, labor_hours: 8, equip_hours: 4, equipment: EQUIP, employee: EMP, rate: 30 }));
  const STORE = {
    [`${pre}projects_index`]: { ids: ['m1'], _ts: 1000 },
    [`${pre}project_m1`]: { ...job, dailyRows: rows },
    [`${pre}lists`]: { employees: [{ name: EMP, job_class: CLASS }], equipment: [{ name: EQUIP, unit_cost: 50 }],
                       job_classes: [CLASS, 'Foreman'] },
  };

  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ user, division }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'mansio', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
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
    // A list change: one result per operation, as api/lib/list-entries.js answers.
    if (p.startsWith('/api/data/') && m === 'POST') {
      let ops = [];
      try { ops = JSON.parse(req.postData() || '{}').ops || []; } catch { /* none */ }
      return json({ ok: true, version: 1, read: 1, age: 0, results: ops.map(() => ({ status: 'ok' })) });
    }
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      if (m === 'GET') return json({ value: key in STORE ? STORE[key] : null, updated_at: null });
      return json({ ok: true });
    }
    if (p === '/api/daily-rows') return json(m === 'GET' ? { rows, hasMore: false } : { ok: true });
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    // The Equipment tab's cost-recovery panel (equipment-cost.js): no machines.
    if (p === '/api/equipment-utilization') return json({ year: today.getFullYear(), years: [today.getFullYear()], machines: [], costs: true });
    return json({ ok: true, value: null, user: null, employees: [], jobs: [], entries: [], rows: [], groups: [] });
  });

  await page.goto((await BASE) + '/' + file);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded && projectsList.length === 1
    && typeof _listsLoaded !== 'undefined' && _listsLoaded, null, { timeout: 20000 });

  // ── Manage Lists ▸ Employees: the job-class menu ──
  const jc = await page.evaluate(() => {
    renderAllListPanels();
    const sel = [...document.querySelectorAll('#items-employees select')]
      .find(s => [...s.options].some(o => o.text === 'Foreman'));
    if (!sel) return null;
    return { texts: [...sel.options].map(o => o.text), values: [...sel.options].map(o => o.value),
      made: sel.querySelectorAll('img, b, i').length, picked: sel.value };
  });
  ok('Manage Lists ▸ Employees has the job-class menu', !!jc);
  ok('  each class shows as stored, as text', !!jc && jc.texts.includes(CLASS), JSON.stringify(jc && jc.texts));
  ok('  and is the option\'s value too', !!jc && jc.values.includes(CLASS) && jc.picked === CLASS, JSON.stringify(jc && jc.values));
  ok('  and no element comes from it', !!jc && jc.made === 0, String(jc && jc.made));

  // ── Equipment Utilization: a piece's Cost Codes cell ──
  const eq = await page.evaluate(({ EQUIP }) => {
    const b = document.querySelector('.tab-btn[data-tab="equip"]');
    if (b) b.click();
    if (typeof renderEquipTable === 'function') renderEquipTable();
    const row = [...document.querySelectorAll('#equip-table tbody tr')].find(tr => tr.textContent.includes(EQUIP));
    if (!row) return null;
    const cells = [...row.children];
    return { texts: cells.map(td => td.textContent), made: row.querySelectorAll('img, b, i').length };
  }, { EQUIP });
  await sleep(300);
  const joined = [...CODES].sort().join(', ');
  ok('Equipment Utilization lists the piece', !!eq);
  ok('  its Cost Codes cell shows the codes as stored, as text', !!eq && eq.texts.includes(joined), JSON.stringify(eq && eq.texts));
  ok('  and no element comes from them', !!eq && eq.made === 0, String(eq && eq.made));

  // ── Production plan: the scheduling-conflict banners ──
  // Pat is put on all three bid items on one day, which is a conflict (more
  // than two codes in a day).
  const pp = await page.evaluate(({ ds, EMP }) => {
    const p = getProj('m1');
    const keys = p.bidItems.map(b => `${b.cost_code}||${b.sub_code}`);
    const d = new Date(ds + 'T12:00:00');
    Object.assign(_pp, { projId: 'm1', biKey: keys[0], month: d.getMonth(), year: d.getFullYear(), open: true,
      multiCode: false, selectedDay: null, touched: new Set() });
    _pp.schedule = Object.fromEntries(keys.map(k => [k, { [ds]: { employees: [EMP], equipment: [], crew: {} } }]));
    const read = () => {
      const ov = document.getElementById('pp-overlay');
      const banner = ov && [...ov.querySelectorAll('div')].find(el => /conflict/.test(el.textContent) && el.textContent.includes('—')
        && getComputedStyle(el).borderTopStyle === 'solid' && /239, 68, 68/.test(getComputedStyle(el).borderTopColor));
      return banner ? { text: banner.textContent.replace(/\s+/g, ' '), made: banner.querySelectorAll('img, b, i').length } : null;
    };
    _ppRender();
    const one = read();
    _pp.multiCode = true;
    _ppRender();
    const all = read();
    _pp.open = false;
    const ov = document.getElementById('pp-overlay');
    if (ov) ov.remove();
    return { one, all };
  }, { ds, EMP });
  await sleep(300);
  const flat = EMP.replace(/\s+/g, ' ');
  ok('the production plan shows its conflict banner for a bid item', !!pp.one, JSON.stringify(pp));
  ok('  naming the double-booked employee as stored, as text', !!pp.one && pp.one.text.includes(flat), JSON.stringify(pp.one));
  ok('  and no element comes from the name', !!pp.one && pp.one.made === 0, JSON.stringify(pp.one));
  ok('and its banner for all bid items', !!pp.all, JSON.stringify(pp));
  ok('  naming the employee as stored, as text', !!pp.all && pp.all.text.includes(flat), JSON.stringify(pp.all));
  ok('  and no element comes from the name', !!pp.all && pp.all.made === 0, JSON.stringify(pp.all));

  await sleep(500);
  const ran = await page.evaluate(() => window.__ran || []);
  ok('nothing in a class, a code or a name ran', ran.length === 0, JSON.stringify(ran));
  ok('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try {
    for (const p of PAGES) await check(browser, p);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${failed ? '✗' : '✓'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
