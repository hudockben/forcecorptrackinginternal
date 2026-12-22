#!/usr/bin/env node
'use strict';
/**
 * Nothing on a job page is escaped twice, in a real browser.
 *
 * Run: node scripts/test-esc-no-double-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       default /opt/pw-browsers/chromium)
 *
 * esc() on the job pages escapes & < > and " (it once escaped only "). A
 * value escaped once already and then passed through esc() would show its
 * entities as text: "Smith & Sons" as "Smith &amp; Sons". So:
 *   - every input esc() is handed is plain text: none holds an entity such as
 *     &amp; or &mdash;, or a tag;
 *   - no text, tooltip or box on the page shows an entity as text.
 * The data's names, codes, clients, suppliers and notes all hold a raw "&",
 * which is what a value escaped twice gives itself away by.
 *
 * Checked on Turf, Paving, Kiewit Pinetree and Kiewit Mansio over a stub
 * server: the page opens, every tab is opened in turn, and the bid,
 * production-rate and job views, the lists panels and the delete dialog of
 * each job are drawn. The test also checks that its own detector flags a
 * value escaped before it reaches esc(), so a pass means something.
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

const today = new Date().toISOString().slice(0, 10);
const EMP = ['Ann & Lee', 'Bob Smith', 'Cal & Co'];
const EQ  = ['Mower & Deck', 'Skid Steer'];
const BID = [
  { id: 'b1', cost_code: '02-100 Fence & Gate', sub_code: 'Chain & Link', unit: 'LF', quantity: 1000, unit_cost: 12, unit_price: 12 },
  { id: 'b2', cost_code: '02-100 Fence & Gate', sub_code: 'Posts & Rails', unit: 'EA', quantity: 50, unit_cost: 30, unit_price: 30 },
  { id: 'b3', cost_code: '03-200 Turf & Infill', sub_code: 'Infill & Sand', unit: 'SF', quantity: 80000, unit_cost: 1.2, unit_price: 1.2 },
];
const job = (id, name) => ({ id, 'project-name': name, client: 'R&D Schools', pm: 'Pat & Co', 'job-number': 'J-1&2',
  status: 'In Progress', 'start-date': '2026-06-01', 'end-date': '2027-01-30', location: 'Penn & Main',
  contract: 500000, bidItems: BID.map(b => ({ ...b, id: id + b.id })), assigned_employees: EMP, assigned_equipment: EQ,
  invoices: [{ id: 'i1', date: today, amount: 10000, note: 'Pay app 1 & 2' }], change_orders: [], notes: 'Gate & fence notes' });
const JOBS = [job('j1', 'Smith & Sons Field'), job('j2', 'Penn & Cambria Stadium')];
const ROWS = JOBS.flatMap(j => j.bidItems.map((b, i) => ({ id: j.id + 'r' + i, project_id: j.id, date: today,
  cost_code: b.cost_code, sub_code: b.sub_code, quantity: 10 + i, labor_hours: 8, equip_hours: 2, rate: 30,
  employees: EMP.slice(0, 2), equipment: EQ[0], employee: EMP[0], notes: 'Rain & wind', foreman: EMP[0] })));
const LISTS = {
  employees: EMP.map((name, i) => ({ name, job_class: i ? 'Laborer & Op' : 'Foreman', rate: 30 })),
  equipment: EQ.map(name => ({ name, unit_cost: 50 })),
  cost_codes: [{ value: '02-100 Fence & Gate', description: 'Fence & gate work' }, { value: '03-200 Turf & Infill', description: 'Turf & infill' }],
  suppliers: [{ name: 'Acme & Co', address: '1 Main & 2nd', phone: '555', state: 'PA' }],
  job_classes: ['Laborer & Op', 'Foreman'],
};
const POS = JOBS.map((j, i) => ({ id: 'po' + i, po_number: 'PO-' + i, project_id: j.id, title: 'Rock & sand', supplier: 'Acme & Co',
  status: 'Open', date_created: today, cost_code: '02-100 Fence & Gate', sub_code: 'Chain & Link', created_by: 'Ann & Lee',
  lines: [{ id: 'l' + i, description: 'Stone & dust', qty: 10, unit: 'TN', unit_cost: 20 }] }));
const ADMIN = { id: 7, userId: 7, username: 'office', role: 'admin', companyCode: 'FCT', companyName: 'Force & Corp',
  isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit', 'mansio'],
  divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' } };

async function check(browser, { file, division, pre }) {
  console.log(`\n${file}`);
  const STORE = { [`${pre}projects_index`]: { ids: JOBS.map(j => j.id), _ts: 1000 }, [`${pre}lists`]: LISTS };
  JOBS.forEach(j => { STORE[`${pre}project_${j.id}`] = { ...j, dailyRows: ROWS.filter(r => r.project_id === j.id) }; });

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
    // Reports open into a window that is caught and dropped.
    window.BroadcastChannel = undefined;
    window.open = () => ({ document: { write() {}, close() {}, open() {} }, focus() {}, print() {}, close() {} });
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
    if (p === '/api/daily-rows') {
      const pid = u.searchParams.get('project_id');
      return json(m === 'GET' ? { rows: ROWS.filter(r => !pid || r.project_id === pid), hasMore: false } : { ok: true });
    }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: POS, updatedAt: null } : { ok: true });
    if (p === '/api/equipment-utilization') {
      const y = new Date().getFullYear();
      return json({ year: y, years: [y], machines: [], costs: true });
    }
    return json({ ok: true, value: null, user: null, employees: [], jobs: [], entries: [], rows: [], groups: [] });
  });

  await page.goto((await BASE) + '/' + file);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded && projectsList.length === 2,
    null, { timeout: 20000 });

  // esc() is a global function of the page; every call reaches it through the
  // global object, so replacing it there sees each one.
  await page.evaluate(() => {
    const RE = /&(?:amp|lt|gt|quot|apos|nbsp|mdash|ndash|middot|bull|times|rarr|larr|#\d+|#x[0-9a-f]+);|<\/?[a-z][\w-]*[\s>\/]/i;
    const orig = window.esc;
    window.__esc = { n: 0, bad: [] };
    window.esc = function (s) {
      window.__esc.n++;
      const v = String(s || '');
      if (RE.test(v) && window.__esc.bad.length < 50) {
        window.__esc.bad.push(v.slice(0, 120) + '  @ ' + ((new Error().stack || '').split('\n')[2] || '').trim());
      }
      return orig.apply(this, arguments);
    };
  });
  const control = await page.evaluate(() => {
    const k = window.__esc.bad.length;
    esc('R&amp;D');
    const hit = window.__esc.bad.length === k + 1;
    window.__esc.bad.length = k;
    return hit;
  });
  ok('the detector flags a value escaped before it reaches esc()', control);

  // What the page shows: text, tooltips, placeholders and box values.
  const shown = () => page.evaluate(() => {
    const ENT = /&(?:amp|lt|gt|quot|apos|nbsp|mdash|ndash|middot|#\d+|#x[0-9a-f]+);/i;
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.parentElement && /^(SCRIPT|STYLE|TEXTAREA)$/.test(n.parentElement.tagName)) continue;
      if (ENT.test(n.nodeValue)) out.push('text: ' + n.nodeValue.trim().slice(0, 100));
    }
    document.querySelectorAll('[title], [placeholder], input, option').forEach(el => {
      ['title', 'placeholder'].forEach(a => { const v = el.getAttribute(a); if (v && ENT.test(v)) out.push(a + ': ' + v.slice(0, 100)); });
      if ((el.tagName === 'INPUT' || el.tagName === 'OPTION') && ENT.test(el.value || '')) out.push('value: ' + el.value.slice(0, 100));
    });
    return out;
  });

  const tabs = await page.evaluate(() => [...document.querySelectorAll('.tab-btn[data-tab]')].map(b => b.dataset.tab));
  const seen = new Set();
  for (const t of tabs) {
    await page.evaluate(t => { const b = document.querySelector(`.tab-btn[data-tab="${t}"]`); if (b) b.click(); }, t).catch(() => {});
    await sleep(400);
    (await shown()).forEach(s => seen.add(t + ' ▸ ' + s));
  }
  await page.evaluate(() => {
    const call = (fn, ...a) => { try { if (typeof window[fn] === 'function') window[fn](...a); } catch { /* a view this page lacks */ } };
    call('renderAllListPanels');
    for (const p of projectsList) {
      call('openBidView', p.id);
      call('openProductionRateView', p.id);
      call('deleteProject', p.id);
    }
  });
  await sleep(600);
  (await shown()).forEach(s => seen.add('views ▸ ' + s));

  const r = await page.evaluate(() => window.__esc);
  ok(`esc() was used as the page drew (${r.n} calls over ${tabs.length} tabs and the job views)`, r.n > 200, String(r.n));
  ok('  and every input it was handed was plain text, escaped by nothing before it',
    r.bad.length === 0, '\n      ' + r.bad.slice(0, 6).join('\n      '));
  ok('no text, tooltip or box on the page shows an entity as text', seen.size === 0,
    '\n      ' + [...seen].slice(0, 8).join('\n      '));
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
