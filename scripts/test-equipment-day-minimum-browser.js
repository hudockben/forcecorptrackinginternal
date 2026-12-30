#!/usr/bin/env node
'use strict';
/**
 * Kiewit's 4-hour minimum on the job pages (kiewit-pinetree.html, and
 * kiewit-mansio.html built from it): a machine that runs less than 4 hours in
 * a day across the division's jobs is charged 4, the top-up on one entry
 * (api/lib/equipment-day-minimum.js holds the rule; the page's copy is
 * _eqDayMinimums, held equal to it by test-equipment-day-minimum-sql.js).
 *
 *   1  the Daily Tracking table: the entry carrying a short day's top-up shows
 *      its hours × rate plus the top-up, with a "4-hr min" tag saying why; a
 *      day with its 4 hours across two jobs, a day carried by the other job,
 *      and a Trucking row show hours × rate with no tag; the totals row adds
 *      the top-up
 *   2  an edit moves it at once: more hours on this job's entry take the
 *      top-up from the other job's; a day reaching 4 drops it; a date moved
 *      to another day makes two short days
 *   3  every other figure takes it as calcDaily gives it: a row with an
 *      imported total adds the top-up to that total (dailyRowCost), and the
 *      Equipment Utilization tab's machine cost
 *   4  below level 3 the cost cells are not drawn, and nothing breaks
 *   5  Turf (tracker.html) has no minimum
 *   6  a pickup is charged the hours it ran (the owner's call: its hours are
 *      the drive to the site and back)
 *
 * Fail before the change: 1's tags and dollars, 2, 3 (and 4 has nothing
 * to check then but the errors).
 *
 * Run: node scripts/test-equipment-day-minimum-browser.js
 *      (no database; skips when playwright is not installed; PW_CHROMIUM
 *      picks the browser; SHOTS=<dir> saves a screenshot of each table)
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

let passed = 0, failed = 0, TAG = '';
const ok = (l, c, d) => {
  const label = `[${TAG}] ${l}`;
  if (c) { passed++; console.log('  ✓ ' + label); }
  else   { failed++; console.log('  ✗ ' + label + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 600) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const close = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6;

// Invented jobs, machines and entries.
const D1 = '2027-01-11', D2 = '2027-01-12';
const JOBS = {
  p1: { id: 'p1', 'project-name': 'Sample Unit 1', 'job-number': '0001', status: 'In Progress', bidItems: [] },
  p2: { id: 'p2', 'project-name': 'Sample Unit 2', 'job-number': '0002', status: 'In Progress', bidItems: [] },
};
const eq = (id, projectId, date, equipment, hours, rate, extra) => Object.assign({
  id, _projectId: projectId, date, field_type: '', employee: '', cost_code: '100', sub_code: 'Grade', job_class: '',
  rate: '', labor_hours: '', equipment, equip_unit_cost: String(rate), equip_hours: String(hours), material: '',
  supplier: '', po_num: '', units_purchased: '', unit_cost: '', material_cost: '', quantity: '',
}, extra || {});
const ROWS = [
  eq('r1', 'p1', D1, 'Cat 315 Excavator - 1234', 2.5, 121),           // alone, 2.5: 1.5 more here
  eq('r2', 'p1', D1, 'Deere 310 Backhoe - 5555', 2, 100),             // 2 + 2 across the jobs: none
  eq('r3', 'p2', D1, 'Deere 310 Backhoe - 5555', 2, 100),
  eq('r4', 'p1', D1, 'Volvo A40 Truck - 0001', 1, 140),               // 1 here, 1.5 on p2: p2 carries 1.5
  eq('r5', 'p2', D1, 'Volvo A40 Truck - 0001', 1.5, 140),
  eq('r6', 'p1', D1, 'Mack GU713 Tri-Axle - 0634', 2, 121, { job_class: 'Trucking' }), // Trucking: none
  eq('r7', 'p2', D2, 'Light Plant - 61', 1, 40, { total_cost: '500' }), // an imported total: 3 more on top
  eq('r8', 'p2', D2, 'Chevrolet 3500 Pickup - 0042', 2, 20),          // a pickup: the hours it ran, none
];
const MACHINES = [...new Set(ROWS.map(r => r.equipment))].map(name => ({ name, unit_cost: 100 }));

const PAGES = [
  { file: 'kiewit-pinetree.html', key: 'kiewit', division: 'kiewit', pre: 'fct_kiewit_', min: true },
  { file: 'kiewit-mansio.html',   key: 'mansio', division: 'mansio', pre: 'fct_mansio_', min: true },
  { file: 'tracker.html',         key: 'turf',   division: 'turf',   pre: 'fct_',        min: false },
];

async function run(browser, cfg, role) {
  TAG = `${cfg.key} ${role}`;
  console.log(`\n${cfg.file} — ${role}`);
  const LISTS = { equipment: MACHINES, employees: [], suppliers: [] };
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, r => r.abort());
  await ctx.addInitScript(([division, role]) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'sample.user', role,
      companyCode: 'SAMPLE', isPlatformAdmin: false, allowedDivisions: [division] }));
    localStorage.setItem('fct_division', division);
  }, [cfg.division, role]);
  await ctx.route('**/api/**', route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname, m = req.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    if (p === '/api/daily-rows') {
      if (m === 'GET') {
        const pid = u.searchParams.get('projectId');
        let rows = ROWS.filter(r => !pid || r._projectId === pid).map(r => ({ ...r }));
        if (role !== 'admin') rows = rows.map(({ equip_unit_cost, rate, unit_cost, material_cost, total_cost, ...r }) => r);
        return json({ rows, hasMore: false, ...(role !== 'admin' ? { moneyHidden: true } : {}) });
      }
      return json({ ok: true });
    }
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',');
      const values = {};
      for (const id of Object.keys(JOBS)) if (keys.includes(cfg.pre + 'project_' + id)) values[cfg.pre + 'project_' + id] = JOBS[id];
      if (keys.includes(cfg.pre + 'lists')) values[cfg.pre + 'lists'] = LISTS;
      return json({ values });
    }
    if (p === '/api/data/' + cfg.pre + 'projects_index') return json({ value: Object.keys(JOBS) });
    if (p === '/api/data/' + cfg.pre + 'lists' && m === 'GET') return json({ value: LISTS });
    if (p.startsWith('/api/data/')) return json({ value: null });
    return json({});
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  const E = (fn, arg) => page.evaluate(fn, arg);

  await page.goto((await BASE) + '/' + cfg.file);
  await page.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.length === 2
    && projectsList.every(p => (p.dailyRows || []).length >= 3), null, { timeout: 30000 });
  await sleep(600);
  await E(() => openDailyView('p1'));
  await page.waitForFunction(() => document.querySelectorAll('#daily-tbody-p1 tr[data-row-id]').length >= 4, null, { timeout: 15000 });
  const cell = id => E(rid => {
    const tr = document.querySelector(`#daily-tbody-p1 tr[data-row-id="${rid}"]`);
    if (!tr) return null;
    const c = tr.querySelectorAll('td.calc');
    if (c.length < 4) return { cells: c.length };
    const tag = c[1].querySelector('.dr-min');
    return { equip: c[1].childNodes[0] ? c[1].childNodes[0].textContent.trim() : '', total: c[3].textContent.trim(),
      tag: tag ? tag.textContent : null, tip: tag ? tag.getAttribute('title') : null };
  }, id);
  const calc = id => E(rid => {
    for (const p of projectsList) {
      const r = (p.dailyRows || []).find(x => x.id === rid);
      if (r) { const c = calcDaily(r); return { equip: c.equip_total, min: c.equip_min_hours || 0, row: dailyRowCost(r) }; }
    }
    return null;
  }, id);
  const edit = (id, f, v) => E(([rid, f, v]) => {
    const el = document.querySelector(`#daily-tbody-p1 tr[data-row-id="${rid}"] [data-f="${f}"]`);
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, [id, f, v]);

  if (role !== 'admin') {
    // ── 4. Below level 3 ──────────────────────────────────────────────────
    const n = await E(() => document.querySelectorAll('#daily-tbody-p1 td.calc, #daily-tbody-p1 .dr-min').length);
    ok('no cost cells and no "4-hr min" tag are drawn', n === 0, n);
    await edit('r4', 'equip_hours', '2');
    await sleep(300);
    ok('an edit of hours draws without an error', !errors.length, errors.join(' | '));
    await ctx.close();
    return;
  }

  if (!cfg.min) {
    // ── 5. Turf ─────────────────────────────────────────────────────────────
    const r1 = await cell('r1');
    ok('a 2.5-hour day is 2.5 × 121 ($302.50), with no tag', r1 && r1.equip === '$302.50' && r1.tag === null, r1);
    ok('the page has no 4-hour minimum', await E(() => typeof _eqDayMin === 'undefined'));
    ok('no page errors', !errors.length, errors.join(' | '));
    await ctx.close();
    return;
  }

  // ── 1. The table as loaded ──────────────────────────────────────────────
  const r1 = await cell('r1');
  ok('the excavator\'s 2.5-hour day: $484.00 (4 × 121) with a "4-hr min" tag', r1 && r1.equip === '$484.00' && r1.tag === '4-hr min' && r1.total === '$484.00', r1);
  ok('the tag says why: ran 2.50 hrs on the day, 1.50 more charged here',
    r1 && /ran 2\.50? hrs on 2027-01-11/.test(r1.tip) && /1\.50? more hrs/.test(r1.tip) && /Cat 315 Excavator - 1234/.test(r1.tip), r1 && r1.tip);
  const r2 = await cell('r2');
  ok('2 + 2 hours across the two jobs: $200.00, no tag', r2 && r2.equip === '$200.00' && r2.tag === null, r2);
  const r4 = await cell('r4');
  ok('1 hour here while the other job ran it 1.5: $140.00, no tag (the other job carries it)', r4 && r4.equip === '$140.00' && r4.tag === null, r4);
  const r5 = await calc('r5');
  ok('…the other job\'s entry carries 1.5 more ($420.00)', r5 && close(r5.min, 1.5) && close(r5.equip, 420), r5);
  const r6 = await cell('r6');
  ok('a Trucking row keeps hours × rate ($242.00), no tag', r6 && r6.equip === '$242.00' && r6.tag === null, r6);
  const tot = await E(() => document.getElementById('dft-ecost').textContent.trim());
  ok('the totals row adds the top-up ($484 + $200 + $140 + $242 = $1,066.00)', tot === '$1,066.00', tot);
  if (process.env.SHOTS) {
    fs.mkdirSync(process.env.SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(process.env.SHOTS, `day-minimum-${cfg.key}.png`) });
  }

  // ── 2. An edit moves it ─────────────────────────────────────────────────
  await edit('r4', 'equip_hours', '2');
  await sleep(200);
  const r4b = await cell('r4');
  ok('2 hours here, 1.5 on the other job: this entry now carries 0.5 more ($350.00, tagged)', r4b && r4b.equip === '$350.00' && r4b.tag === '4-hr min', r4b);
  const r5b = await calc('r5');
  ok('…and the other job\'s entry is back to 1.5 × 140 ($210.00)', r5b && r5b.min === 0 && close(r5b.equip, 210), r5b);
  await edit('r1', 'equip_hours', '4');
  await sleep(200);
  const r1b = await cell('r1');
  ok('the excavator at 4 hours: $484.00 with no tag', r1b && r1b.equip === '$484.00' && r1b.tag === null, r1b);
  await edit('r2', 'date', D2);
  await sleep(200);
  const r2b = await cell('r2');
  ok('the backhoe\'s entry moved to the next day: 2 hours alone there, charged 4 ($400.00, tagged)', r2b && r2b.equip === '$400.00' && r2b.tag === '4-hr min', r2b);
  const r3b = await calc('r3');
  ok('…and the other job\'s 2 hours, alone on the first day now, are charged 4 ($400.00)', r3b && close(r3b.min, 2) && close(r3b.equip, 400), r3b);
  const tot2 = await E(() => document.getElementById('dft-ecost').textContent.trim());
  ok('the totals row follows ($484 + $400 + $350 + $242 = $1,476.00)', tot2 === '$1,476.00', tot2);

  // ── 3. The other figures ────────────────────────────────────────────────
  const r8 = await calc('r8');
  ok('a pickup\'s 2-hour day: charged the 2 hours it ran ($40), no minimum (the drive to the site and back)', r8 && r8.min === 0 && close(r8.equip, 40), r8);
  const r7 = await calc('r7');
  ok('an imported total of $500 takes the 3 hours\' top-up on top ($620.00)', r7 && close(r7.min, 3) && close(r7.row, 620), r7);
  const agg = await E(() => { const a = _buildEquipAgg({}); return { exc: a['Cat 315 Excavator - 1234'], volvo: a['Volvo A40 Truck - 0001'] }; });
  ok('Equipment Utilization: the Volvo\'s cost is $350 + $210, its hours 3.5',
    agg.volvo && close(agg.volvo.cost, 560) && close(agg.volvo.hours, 3.5), agg.volvo && { cost: agg.volvo.cost, hours: agg.volvo.hours });
  ok('no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch(fs.existsSync(CHROME) ? { executablePath: CHROME } : {});
  try {
    for (const cfg of PAGES) {
      await run(browser, cfg, 'admin');
      if (cfg.min) await run(browser, cfg, 'level2');
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
