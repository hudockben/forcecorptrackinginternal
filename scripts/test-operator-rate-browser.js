#!/usr/bin/env node
'use strict';
/**
 * Kiewit's operator rate on the job pages (kiewit-pinetree.html, and
 * kiewit-mansio.html built from it): an entry where the employee ran a
 * machine other than a pickup is charged at $75 an hour, whatever his own
 * rate (api/lib/operator-rate.js holds the rule for the server; the page's
 * copy is _opRate, held equal to it by test-operator-rate.js).
 *
 *   1  the Daily Tracking table as loaded: an operator entry's rate cell is
 *      locked at 75 and says why; an entry with no machine, in a pickup, a
 *      machine's own row (no labour hours) and a payroll row are not
 *   2  edits: a machine picked → 75, locked, and the save sends 75; the
 *      machine cleared → his own rate again, unlocked; a pickup → his own;
 *      Aaron's own $80 comes down to 75 on a machine; labour hours typed on
 *      a machine's own row → 75; typing in a locked cell changes nothing;
 *      travel → 45 and back → 75; the labour cost follows (8 × 75)
 *   3  the phone form: the operator's row with his machine → 75, a pickup
 *      driver's row → his own, a second machine's own row → 0; below level 3
 *      no rate is sent (the server prices it)
 *   4  Turf (tracker.html) has no operator rate: a machine picked keeps his
 *      own rate, nothing locked
 *
 * Fail before the change: 1's lock, 2, 3's 75.
 *
 * Run: node scripts/test-operator-rate-browser.js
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
const num = v => parseFloat(v);

// Invented job, people and machines.
const D1 = '2027-01-11';
const JOBS = { p1: { id: 'p1', 'project-name': 'Sample Unit 1', 'job-number': '0001', status: 'In Progress', bidItems: [], prevailing_wage: false } };
const SKID = 'Cat 289D Skid - 4471', ROLLER = 'Cat 433e Roller - 1180', PICKUP = 'Chevrolet 3500 Pickup - 0042', MINI = 'Cat 305 Mini Excavator - 0712';
const LISTS = {
  employees: [{ name: 'Kevin Sample', non_prevailing_rate: 60, prevailing_rate: 70, job_class: 'Operator' },
              { name: 'Aaron Sample', non_prevailing_rate: 80, prevailing_rate: 90, job_class: 'Salary' }],
  equipment: [{ name: SKID, unit_cost: 55 }, { name: ROLLER, unit_cost: 40 }, { name: PICKUP, unit_cost: 20 }, { name: MINI, unit_cost: 65 }],
  suppliers: [],
};
const row = (id, extra) => Object.assign({
  id, _projectId: 'p1', date: D1, field_type: '', employee: '', cost_code: '100', sub_code: 'Grade', job_class: '',
  rate: '', labor_hours: '', equipment: '', equip_unit_cost: '', equip_hours: '', material: '',
  supplier: '', po_num: '', units_purchased: '', unit_cost: '', material_cost: '', quantity: '',
}, extra || {});
const ROWS = [
  row('a1', { employee: 'Kevin Sample', labor_hours: '8', rate: '60' }),                                      // no machine
  row('a2', { employee: 'Kevin Sample', labor_hours: '8', rate: '75', equipment: SKID, equip_hours: '8', equip_unit_cost: '55' }),
  row('a3', { employee: 'Aaron Sample', labor_hours: '2', rate: '80', equipment: PICKUP, equip_hours: '2', equip_unit_cost: '20' }),
  row('a4', { employee: 'Kevin Sample', labor_hours: '0', rate: '0', equipment: ROLLER, equip_hours: '4', equip_unit_cost: '40' }), // a machine's own row
  row('a5', { employee: 'Kevin Sample', labor_hours: '8', rate: '75', equipment: ROLLER, equip_hours: '8', equip_unit_cost: '40', timesheet_entry_id: '991' }),
];

const PAGES = [
  { file: 'kiewit-pinetree.html', key: 'kiewit', division: 'kiewit', pre: 'fct_kiewit_', op: true },
  { file: 'kiewit-mansio.html',   key: 'mansio', division: 'mansio', pre: 'fct_mansio_', op: true },
  { file: 'tracker.html',         key: 'turf',   division: 'turf',   pre: 'fct_',        op: false },
];

async function run(browser, cfg, role) {
  TAG = `${cfg.key} ${role}`;
  console.log(`\n${cfg.file} — ${role}`);
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, r => r.abort());
  await ctx.addInitScript(([division, role]) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'sample.user', role,
      companyCode: 'SAMPLE', isPlatformAdmin: false, allowedDivisions: [division] }));
    localStorage.setItem('fct_division', division);
  }, [cfg.division, role]);
  const puts = {}, posts = [];
  // The server's copy: each save kept, so the page's own reloads read it back.
  const store = ROWS.map(r => ({ ...r }));
  await ctx.route('**/api/**', route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname, m = req.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    if (p === '/api/daily-rows') {
      if (m === 'GET') {
        if (u.searchParams.get('changedSince')) return json({ rows: [], hasMore: false });
        let rows = store.map(r => ({ ...r }));
        if (role !== 'admin') rows = rows.map(({ equip_unit_cost, rate, unit_cost, material_cost, total_cost, ...r }) => r);
        return json({ rows, hasMore: false, ...(role !== 'admin' ? { moneyHidden: true } : {}) });
      }
      let body = {}; try { body = JSON.parse(req.postData() || '{}'); } catch { /* none */ }
      if (m === 'PUT') {
        const id = u.searchParams.get('id') || (body.row && body.row.id);
        (puts[id] = puts[id] || []).push(body.row || body);
        const kept = store.find(r => r.id === id);
        if (kept && body.row) for (const k of Object.keys(kept)) if (k !== '_projectId' && k in body.row) kept[k] = body.row[k] == null ? '' : String(body.row[k]);
      }
      if (m === 'POST') posts.push(body);
      return json({ ok: true, inserted: (body.rows || []).length });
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
  page.on('dialog', d => { errors.push('dialog: ' + d.message()); d.dismiss().catch(() => {}); });
  const E = (fn, arg) => page.evaluate(fn, arg);

  await page.goto((await BASE) + '/' + cfg.file);
  await page.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.length === 1
    && (projectsList[0].dailyRows || []).length >= 5, null, { timeout: 30000 });
  await sleep(600);
  await E(() => openDailyView('p1'));
  await page.waitForFunction(() => document.querySelectorAll('#daily-tbody-p1 tr[data-row-id]').length >= 5, null, { timeout: 15000 });

  const rateCell = id => E(rid => {
    const inp = document.querySelector(`#daily-tbody-p1 tr[data-row-id="${rid}"] input[data-f="rate"]`);
    const r = projectsList[0].dailyRows.find(x => x.id === rid);
    if (!inp) return { none: true, rate: r && r.rate };
    return { shown: inp.value, rate: r && String(r.rate), locked: inp.readOnly, tip: inp.getAttribute('title') || '',
      labor: typeof calcDaily === 'function' ? calcDaily(r).labor_cost : null };
  }, id);
  // A value typed, or picked from a combobox as cbCommitInput commits it (its
  // keystrokes stop in cbOnInput; only the commit reaches the row's listener).
  const edit = (id, f, v) => E(([rid, f, v]) => {
    const el = document.querySelector(`#daily-tbody-p1 tr[data-row-id="${rid}"] [data-f="${f}"]`);
    el.value = v;
    const cb = el.classList.contains('cb-input');
    if (cb) el._cbBypassFilter = true;
    try {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } finally { if (cb) delete el._cbBypassFilter; }
  }, [id, f, v]);
  const lastPut = id => (puts[id] || []).slice(-1)[0] || null;

  if (role === 'admin' && cfg.op) {
    // ── 1. As loaded ──────────────────────────────────────────────────────
    const a2 = await rateCell('a2');
    ok('Kevin on the skid: 75, locked, and the cell says why', a2.shown === '75' && a2.locked && /operator rate/i.test(a2.tip) && /\$75/.test(a2.tip), a2);
    const a1 = await rateCell('a1'), a3 = await rateCell('a3'), a4 = await rateCell('a4'), a5 = await rateCell('a5');
    ok('no machine (60), in a pickup (80), a machine\'s own row (0): not locked',
      a1.shown === '60' && !a1.locked && a3.shown === '80' && !a3.locked && a4.shown === '0' && !a4.locked, { a1, a3, a4 });
    ok('a payroll row: not marked as the operator rate (payroll sets its rate)', !/operator rate/i.test(a5.tip || ''), a5);
    if (process.env.SHOTS) {
      fs.mkdirSync(process.env.SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(process.env.SHOTS, `operator-rate-${cfg.key}.png`) });
    }

    // ── 2. Edits ──────────────────────────────────────────────────────────
    await edit('a1', 'equipment', SKID); await sleep(250);
    let c = await rateCell('a1');
    ok('the skid picked on Kevin\'s $60 row: 75, locked', c.shown === '75' && num(c.rate) === 75 && c.locked, c);
    ok('…the labour cost is 8 × 75 = $600', c.labor === 600, c.labor);
    await sleep(200);
    ok('…and the save sends 75', lastPut('a1') && num(lastPut('a1').rate) === 75, lastPut('a1'));
    await edit('a1', 'equipment', ''); await sleep(250);
    c = await rateCell('a1');
    ok('the machine cleared: his own 60 again, unlocked', c.shown === '60' && num(c.rate) === 60 && !c.locked, c);
    await edit('a1', 'equipment', PICKUP); await sleep(250);
    c = await rateCell('a1');
    ok('a pickup picked: still 60, unlocked', c.shown === '60' && !c.locked, c);
    await edit('a3', 'equipment', MINI); await sleep(250);
    c = await rateCell('a3');
    ok('Aaron ($80) moved from the pickup to the mini excavator: 75 (the ceiling), locked', c.shown === '75' && num(c.rate) === 75 && c.locked, c);
    await edit('a4', 'labor_hours', '3'); await sleep(250);
    c = await rateCell('a4');
    ok('labour hours typed on the roller\'s own row: 75, locked', c.shown === '75' && num(c.rate) === 75 && c.locked, c);
    await edit('a2', 'rate', '50'); await sleep(250);
    c = await rateCell('a2');
    ok('typing 50 into the locked cell: still 75', c.shown === '75' && num(c.rate) === 75, c);
    await edit('a2', 'sub_code', 'Travel'); await sleep(250);
    c = await rateCell('a2');
    ok('the skid row put on travel: 45, unlocked', c.shown === '45' && !c.locked, c);
    await edit('a2', 'sub_code', 'Grade'); await sleep(250);
    c = await rateCell('a2');
    ok('…back off travel: 75, locked', c.shown === '75' && c.locked, c);
  }

  if (cfg.op) {
    // ── 3. The phone form ─────────────────────────────────────────────────
    posts.length = 0;
    const sent = await E(async ([skid, roller, pickup]) => {
      document.querySelector('.tab-btn[data-tab="mob-entry"]')?.click();
      await new Promise(r => setTimeout(r, 400));
      const sel = document.getElementById('mob-project');
      if (!sel) return { error: 'no phone form' };
      sel.value = 'p1'; sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 300));
      const d = document.getElementById('mob-date'); d.value = '2027-01-12'; d.dispatchEvent(new Event('change', { bubbles: true }));
      for (const n of ['Kevin Sample', 'Aaron Sample']) { const cb = document.querySelector(`.mob-emp-cb[value="${n}"]`); if (cb) cb.checked = true; }
      const h = document.querySelector('.mob-hrs-inp[data-block="0"]'); if (h) h.value = '8';
      window._mobCollectEquipBlocks = () => [
        { name: skid, uc: 55, hours: 8, operator: 'Kevin Sample' },
        { name: pickup, uc: 20, hours: 8, operator: 'Aaron Sample' },
        { name: roller, uc: 40, hours: 3, operator: 'Kevin Sample' },
      ];
      await submitMobileEntry();
      return { ok: true };
    }, [SKID, ROLLER, PICKUP]);
    await sleep(400);
    const rows = posts.flatMap(b => b.rows || []);
    const kev = rows.find(r => r.employee === 'Kevin Sample' && r.equipment === SKID);
    const aar = rows.find(r => r.employee === 'Aaron Sample' && r.equipment === PICKUP);
    const rol = rows.find(r => r.equipment === ROLLER);
    ok('the phone form sent its rows', sent && sent.ok && rows.length === 3, { sent, n: rows.length, errors });
    if (role === 'admin') {
      ok('Kevin\'s row with the skid: 75', kev && num(kev.rate) === 75, kev);
      ok('Aaron\'s row with the pickup: his own 80', aar && num(aar.rate) === 80, aar);
      ok('the roller\'s own row (no labour hours): 0', rol && num(rol.rate) === 0 && num(rol.labor_hours) === 0, rol);
    } else {
      ok('below level 3: no rate sent (the server prices it)', rows.length === 3 && rows.every(r => !('rate' in r)), rows.map(r => r.rate));
    }
  }

  if (!cfg.op) {
    // ── 4. Turf ───────────────────────────────────────────────────────────
    await edit('a1', 'equipment', SKID); await sleep(250);
    const c = await rateCell('a1');
    ok('the skid picked on Kevin\'s $60 row: still 60, nothing locked', c.shown === '60' && !c.locked, c);
    const a2 = await rateCell('a2');
    ok('the stored skid row is not locked', !a2.locked, a2);
    ok('the page has no operator rate', await E(() => typeof _opRate === 'undefined'));
  }
  ok('no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch(fs.existsSync(CHROME) ? { executablePath: CHROME } : {});
  try {
    for (const cfg of PAGES) {
      await run(browser, cfg, 'admin');
      if (cfg.op) await run(browser, cfg, 'level2');
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
