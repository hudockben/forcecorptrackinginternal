#!/usr/bin/env node
'use strict';
/**
 * Turf's combined invoice, in a real browser: one bill for several jobs.
 *
 * Run: node scripts/test-invoice-combo-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       default /opt/pw-browsers/chromium)
 *
 * The four Hempfield fields are jobs of their own on one Site; the office
 * bills them on one $650,000 invoice. Checked here, on tracker.html over a
 * stub server that stores what is saved and reads it back:
 *
 *   - "+ Combined Invoice" on a field's card: the Site's fields offered and
 *     ticked, each one's share by contract shown as the total is typed; Save
 *     writes each field's share as an invoice of its own, every card's
 *     Invoiced to Date shows it, and a reload reads the same back;
 *   - Home: each field's share on the stage card where the field stands, and
 *     Invoiced vs Cost counting the combined invoice once; Financials: each
 *     field's Invoiced is its share, its Net Profit set against its own cost;
 *   - a colleague's older copy of one field saved over its share: the card
 *     says the shares are out of step, and Edit, then Save, puts it back;
 *   - Edit from another field: a new total shared out again on every job,
 *     each share keeping its id; Delete: off every job, asked first;
 *   - ⇄ on a lump keyed on one field: shared out, billed once, its id kept;
 *   - by hand: Save held while the shares do not add up, and said why; a
 *     credit shared below zero; a job with no contract named;
 *   - the keyboard: Tab kept in the dialog, Escape lets a search go before it
 *     closes, and the focus goes back to what opened it;
 *   - a phone: the dialog within the screen's width, its Save in reach;
 *   - deleting a job that carries a share says so first;
 *   - a level1 viewer: the share says what it is, and nothing to change it.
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
const same  = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clone = v => JSON.parse(JSON.stringify(v));

const bid = (id, cost) => [{ id: 'b' + id, cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: cost, unit: 'LS', change_orders: [] }];
// Three fields on Site "Hempfield" (one typed ' hempfield '); Football's Site
// is typed in its card by the test. Woodland Hills is on another site, and
// Hempfield Annex, on the Site, has no contract amount yet.
const PROJECTS = [
  { id: 'bb', 'project-name': 'Hempfield Baseball', status: 'In Progress', site: 'Hempfield', 'contract-amount': '1000000',
    'start-date': '2026-04-06', 'end-date': '2026-08-28', invoiced: '', bidItems: bid('bb', 800000) },
  { id: 'sb', 'project-name': 'Hempfield Softball', status: 'In Progress', site: ' hempfield ', 'contract-amount': '1400000', 'revised-amount': '1500000',
    'start-date': '2026-04-06', 'end-date': '2026-08-28', invoiced: '', bidItems: bid('sb', 1200000) },
  { id: 'sc', 'project-name': 'Hempfield Soccer', status: 'Awarded', site: 'Hempfield', 'contract-amount': '500000',
    'start-date': '2026-09-01', 'end-date': '2026-11-20', invoiced: '', bidItems: bid('sc', 400000) },
  { id: 'fb', 'project-name': 'Hempfield Football', status: 'Complete', site: '', 'contract-amount': '2000000',
    'start-date': '2025-06-02', 'end-date': '2026-03-31', invoiced: '', bidItems: bid('fb', 1600000) },
  { id: 'wh', 'project-name': 'Woodland Hills', status: 'In Progress', site: 'Woodland Hills', 'contract-amount': '170000',
    'start-date': '2025-11-03', 'end-date': '2026-06-09', invoiced: '2000',
    invoices: [{ id: 'w1', date: '2026-03-31', amount: '2000', number: '1002', note: '' }], bidItems: bid('wh', 164970.64) },
  { id: 'ax', 'project-name': 'Hempfield Annex', status: 'Bidding', site: 'HEMPFIELD', invoiced: '', bidItems: [] },
];
const ROWS = [['bb', '2026-04-20', 50000], ['sb', '2026-05-04', 80000], ['fb', '2025-09-15', 900000], ['fb', '2026-03-10', 300000], ['wh', '2026-02-03', 700]]
  .map(([pid, date, cost], i) => ({ id: 'r' + i, _projectId: pid, date, cost_code: '100', sub_code: 'Turf', quantity: '1',
    total_cost: String(cost), labor_hours: '8', rate: '30' }));
const SHARES = { bb: '130000', sb: '195000', sc: '65000', fb: '260000' };   // $650,000 by contract (5.0M in all)
const HF = Object.keys(SHARES);

const ADMIN  = { id: 7, username: 'office', role: 'admin', companyCode: 'FCT', isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit'] };
const VIEWER = { id: 8, username: 'viewer', role: 'level1', companyCode: 'FCT', allowedDivisions: ['turf'], divisionRoles: { turf: 'level1' } };

// The server: the job list and every job blob as last PUT, so a reload reads
// back what was saved; `puts` logs each job save in order.
function makeStore() {
  return { index: { ids: PROJECTS.map(p => p.id), _ts: 1000 },
           blobs: Object.fromEntries(PROJECTS.map(p => ['fct_project_' + p.id, clone(p)])), puts: [], patches: [] };
}
async function openPage(browser, store, user = ADMIN, ctxOpts = {}) {
  const ctx  = await browser.newContext({ viewport: { width: 1500, height: 1000 }, locale: 'en-US', ...ctxOpts });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(u => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_division', 'turf');
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The minute's polls off: the test runs the jobs poll itself (pollNow).
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, user);
  await page.route('**/api/**', async route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/daily-rows') {
      if (m !== 'GET') return json({ ok: true });
      const since = u.searchParams.get('since') || '', pid = u.searchParams.get('projectId') || '';
      return json({ rows: ROWS.filter(r => (!pid || r._projectId === pid) && (!since || r.date >= since)).map(r => ({ ...r })), hasMore: false });
    }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(','), values = {};
      // A job read: held while the test holds it, refused while it says so.
      if (keys.some(k => k.startsWith('fct_project_'))) {
        if (store.hold) await store.hold;
        if (store.batchFail) return json({ error: 'down' }, 500);
      }
      // A job deleted is null there, as deleteProject leaves it, and read back so.
      keys.forEach(k => { if (store.blobs[k] !== undefined) values[k] = clone(store.blobs[k]); });
      if (keys.includes('fct_lists')) values.fct_lists = { equipment: [], employees: [], suppliers: [] };
      return json({ values });
    }
    if (p === '/api/data/fct_projects_index') {
      if (m === 'PUT') { try { store.index = JSON.parse(req.postData() || '{}').value; } catch { /* kept */ } return json({ ok: true }); }
      return json({ value: clone(store.index) });
    }
    if (m === 'PUT' && p.startsWith('/api/data/fct_project_')) {
      const k = decodeURIComponent(p.slice('/api/data/'.length));
      try { store.blobs[k] = JSON.parse(req.postData() || '{}').value; store.puts.push(k); } catch { /* kept */ }
      return json({ ok: true });
    }
    // As the server does: the fields merged into the job it holds, and into
    // nothing else — a job deleted (null) answers 404. Every one refused
    // while the test says so.
    if (m === 'PATCH' && p.startsWith('/api/data/fct_project_')) {
      const k = decodeURIComponent(p.slice('/api/data/'.length));
      if (store.patchFail) return json({ error: 'down' }, 500);
      const b = store.blobs[k];
      if (!b || typeof b !== 'object' || Array.isArray(b)) return json({ error: 'Not found' }, 404);
      try {
        Object.assign(b, clone(JSON.parse(req.postData() || '{}').fields || {}));
        store.patches.push(k);
      } catch { /* kept */ }
      return json({ ok: true });
    }
    if (p.startsWith('/api/data/')) return json({ value: null });
    return json({});
  });
  await page.goto((await BASE) + '/tracker.html');
  await page.waitForFunction(({ n, r }) => typeof projectsList !== 'undefined' && projectsList.length === n
    && typeof getAllDailyRows === 'function' && getAllDailyRows().length === r, { n: PROJECTS.length, r: ROWS.length }, { timeout: 30000 });
  return { ctx, page, errors };
}
// As scripts/test-invoices-browser.js opens a card.
async function openCard(page, id) {
  await page.evaluate(id => goToProject(id), id);
  await page.evaluate(() => new Promise(r => setTimeout(() => requestAnimationFrame(() => r()), 50)));
  await page.evaluate(id => { const c = document.getElementById('pcard-' + id); if (c && !c.classList.contains('expanded')) toggleCard(id); }, id);
  await page.waitForFunction(id => { const c = document.getElementById('pcard-' + id); return c && c.classList.contains('expanded'); }, id, { timeout: 10000 });
  await page.evaluate(id => document.getElementById('inv-block-' + id).scrollIntoView({ block: 'center' }), id);
}
async function until(cond, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }
// Each job's lines as the page holds them.
const linesIn = (page, ids) => page.evaluate(ids => Object.fromEntries(ids.map(id => [id, (getProj(id).invoices || [])
  .map(l => ({ id: l.id, date: l.date, amount: l.amount, number: l.number || '', combo: l.combo ? { id: l.combo.id, total: l.combo.total, jobs: l.combo.jobs } : null }))])), ids);
const stored = (store, id) => store.blobs['fct_project_' + id] || {};
// The jobs poll run now, as on coming back to the tab (headless Chromium stays visible).
const pollNow = page => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
// Every save of the page's landed, nothing holding the poll back.
async function quiet(page) {
  await page.evaluate(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
  return until(() => page.evaluate(() => !_projSavesPending() && !_invComboSaving));
}
const DLG = '#inv-combo-dlg';
// COMBO_SHOTS=<dir>: screenshots of the dialog and the card, to look at.
const SHOTS = process.env.COMBO_SHOTS || '';
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, name + '.png') }) : null);
const shownShares = (page, ids) => page.evaluate(ids => ids.map(id => {
  const b = document.querySelector(`#inv-combo-rows tr[data-job="${id}"] input[type="number"]`);
  return b ? b.value : null;
}), ids);
const status = page => page.evaluate(() => (document.getElementById('inv-combo-status') || {}).textContent || '');
const saveOff = page => page.evaluate(() => document.querySelector('#inv-combo-dlg [data-act="save"]').disabled);

async function homeFigures(page) {
  await page.evaluate(() => document.querySelector('.tab-btn[data-tab="home"]').click());
  await page.waitForSelector('#home-content .stage-card');
  return page.evaluate(() => {
    const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
    const cards = [...document.querySelectorAll('#home-content .stage-stack > .stage-card')];
    const iv = cards.find(x => tx(x.querySelector('.stage-name')) === 'Invoiced vs Cost');
    const stage = {};
    cards.forEach(c => {
      const t = [...c.querySelectorAll('.home-metric-item')].find(x => tx(x.querySelector('.home-metric-label')) === 'Invoiced'
        && x.dataset.sb && !x.dataset.sb.startsWith('inv|'));
      if (t) stage[tx(c.querySelector('.stage-name'))] = [tx(t.querySelector('.home-metric-value')), tx(t.querySelector('.home-metric-sub'))];
    });
    return { stage,
      tiles: iv ? [...iv.querySelectorAll('.home-metric-item')].map(t => [tx(t.querySelector('.home-metric-label')), tx(t.querySelector('.home-metric-value')), tx(t.querySelector('.home-metric-sub'))]) : null,
      rows: iv ? [...iv.querySelectorAll('.stage-table tbody tr')].map(tr => [...tr.children].map(td => tx(td))) : null };
  });
}
async function financials(page, preset) {
  await page.evaluate(() => analyticsSwitchTab('financials'));
  await page.waitForSelector('#fin-preset');
  await page.selectOption('#fin-preset', preset);
  return page.evaluate(() => {
    const t = document.querySelector('#fin-table table');
    const hs = [...t.querySelectorAll('thead th')].map(th => th.textContent.trim());
    const out = {};
    t.querySelectorAll('tbody tr').forEach(tr => {
      const cs = [...tr.children].map(td => td.textContent.replace(/\s+/g, ' ').trim());
      const at = h => (hs.indexOf(h) >= 0 ? cs[hs.indexOf(h)] : undefined);
      out[tr.querySelector('.pt-name').textContent.trim()] = { inv: at('Invoiced'), inRange: at('Invoiced in Range'), net: at('Net Profit') };
    });
    return out;
  });
}

// A combined invoice as saved: its share on each job in `store`, on line
// 's-<cid>-<job>'.
function putCombo(store, cid, number, total, by, parts, rev = 1, at = '2026-05-01T00:00:00.000Z') {
  const jobs = parts.map(([id, amount]) => ({ id, amount: String(amount), line: `s-${cid}-${id}` }));
  parts.forEach(([id, amount]) => {
    const b = store.blobs['fct_project_' + id];
    const line = { id: `s-${cid}-${id}`, date: '2026-05-01', amount: String(amount), number, note: '',
                   combo: { id: cid, rev, total: String(total), by, jobs: jobs.map(j => ({ ...j })), at } };
    b.invoices = (b.invoices || []).filter(l => !(l.combo && l.combo.id === cid)).concat([line]);
    b.invoiced = String(b.invoices.reduce((t, l) => t + Number(l.amount || 0), 0));
  });
}
// A job deleted on another computer, as deleteProject does it: null left
// where it was stored, and the job off the job list.
function deleteOn(store, id) {
  store.blobs['fct_project_' + id] = null;
  store.index = { ids: store.index.ids.filter(x => x !== id), _ts: store.index._ts + 1 };
}
const tagOf = (page, id, line) => page.evaluate(([id, line]) => {
  const t = document.querySelector(`#inv-block-${id} tr[data-inv="${line}"] .inv-combo-tag`);
  return t ? t.textContent.replace(/\s+/g, ' ').trim() : '';
}, [id, line]);
const isOn = (page, act) => page.evaluate(a => !!document.activeElement && document.activeElement.dataset.act === a, act);

/* Jobs deleted on another computer, a read or the writes refused, a job this
   page has not read yet: what the review after the first rework found. */
async function deletions(browser) {
  console.log('\n══════════ jobs deleted elsewhere, writes lost ══════════');
  const store = makeStore();
  putCombo(store, 'c9', 'HF-9', 330000, 'contract', [['bb', 110000], ['sb', 165000], ['sc', 55000]]);
  const o = await openPage(browser, store);
  const { page } = o;
  const dialogs = [];
  page.on('dialog', d => { dialogs.push(d.message()); d.accept().catch(() => {}); });
  try {
    await pollNow(page);   // the poll records the job list, as a page's first minute does
    await quiet(page);
    // Soccer's and Softball's cards open too: Soccer's goes when it is found deleted.
    for (const id of ['sc', 'sb', 'bb']) await openCard(page, id);
    await page.click('#inv-block-bb tr[data-inv="s-c9-bb"] .inv-combo-edit');
    await page.waitForSelector(DLG);
    const blockTop = () => page.evaluate(() => document.getElementById('inv-block-bb').getBoundingClientRect().top);
    const topBefore = await blockTop();
    // A colleague deletes Soccer; this page has not read the jobs since.
    deleteOn(store, 'sc');
    let letGo;
    store.hold = new Promise(r => { letGo = r; });
    await page.focus(`${DLG} [data-act="save"]`);
    await page.keyboard.press('Enter');
    await until(() => status(page).then(t => /Saving/.test(t)));
    const free = await page.evaluate(() => [...document.querySelectorAll('#inv-combo-dlg input, #inv-combo-dlg button')]
      .filter(el => !el.disabled).map(el => el.id || el.dataset.act || el.type));
    ok('while "Saving…" nothing in the dialog takes a key — the total\'s box too, whose figure typed then was dropped', free.length === 0, JSON.stringify(free));
    store.hold = null;
    letGo();
    await until(() => dialogs.length > 0 && page.evaluate(() => !document.querySelector('#inv-combo-rows tr[data-job="sc"]')));
    const rowsNow = await page.$$eval('#inv-combo-rows tr[data-job]', t => t.map(r => r.dataset.job));
    ok('Save with a job ticked that was deleted on another computer: said so, its row off, the rest shared again by contract',
      /deleted on another computer/.test(dialogs[0] || '') && same(rowsNow, ['bb', 'sb', 'ax'])
      && same((await shownShares(page, ['bb', 'sb'])).map(Number), [132000, 198000]), JSON.stringify({ dialogs, rowsNow }));
    ok('  the deleted job off this page too, as a delete here takes it', await page.evaluate(() => !getProj('sc')));
    const topAfter = await blockTop();
    ok('  the Jobs tab drawn again under the dialog keeps Baseball\'s card where it was on the screen',
      Math.abs(topAfter - topBefore) < 2 && topAfter > 0 && topAfter < 1000, JSON.stringify({ topBefore, topAfter }));
    ok('  and the focus back on Save, so Enter saves again', await isOn(page, 'save'));
    const patchesBefore = store.patches.length;
    await page.keyboard.press('Enter');
    await page.waitForSelector(DLG, { state: 'detached' });
    ok('  Enter: saved over the jobs left — no "changed on another computer", over and over',
      dialogs.length === 1 && Number(stored(store, 'bb').invoices[0].amount) === 132000 && Number(stored(store, 'sb').invoices[0].amount) === 198000
      && same(store.patches.slice(patchesBefore).sort(), ['fct_project_bb', 'fct_project_sb']), JSON.stringify({ dialogs, p: store.patches.slice(patchesBefore) }));
    const focusAt = await page.evaluate(() => { const a = document.activeElement, r = a.getBoundingClientRect(); return { cls: a.className, top: r.top, bottom: r.bottom }; });
    ok('  closed, the focus on Baseball\'s row Edit, on the screen', /inv-combo-edit/.test(focusAt.cls) && focusAt.top >= 0 && focusAt.bottom <= 1000, JSON.stringify(focusAt));
    // Out of sight when the dialog closes — the cards drawn again under it —
    // the row's Edit is brought into view before it takes the focus.
    const offAt = await page.evaluate(() => {
      document.activeElement.blur();
      window.scrollTo(0, 0);
      const was = document.querySelector('#inv-block-bb tr[data-inv="s-c9-bb"] .inv-combo-edit').getBoundingClientRect().top;
      _invComboFocus('bb', 's-c9-bb');
      const a = document.activeElement, r = a.getBoundingClientRect();
      return { was, cls: a.className, top: r.top, bottom: r.bottom, h: innerHeight };
    });
    ok('  and one out of sight is brought into view first', offAt.was > offAt.h && /inv-combo-edit/.test(offAt.cls) && offAt.top >= 0 && offAt.bottom <= offAt.h,
      JSON.stringify(offAt));
    ok('  the job list stamped without Soccer, which stays deleted', !store.index.ids.includes('sc') && store.blobs.fct_project_sc === null, JSON.stringify(store.index));
    await quiet(page);
    await pollNow(page);
    await sleep(400);
    await quiet(page);
    ok('  and the next read of the jobs does not save it back', store.blobs.fct_project_sc === null && !store.puts.includes('fct_project_sc')
      && await page.evaluate(() => !getProj('sc')), JSON.stringify(store.puts));

    // Another page, which had not read a colleague's deletion, stamped the job
    // list with the job still on it.
    store.blobs.fct_project_wh = null;
    store.index = { ids: [...store.index.ids], _ts: store.index._ts + 1 };
    await pollNow(page);
    await until(() => page.evaluate(() => !getProj('wh')));
    await sleep(300);
    await quiet(page);
    ok('a job deleted on the server but still on the job list: read as deleted — not saved back whole from this page\'s copy',
      await page.evaluate(() => !getProj('wh')) && store.blobs.fct_project_wh === null && !store.puts.includes('fct_project_wh'), JSON.stringify(store.puts));

    // A combined invoice over two jobs, one of them deleted on another computer.
    putCombo(store, 'c8', 'HF-8', 650000, 'contract', [['bb', 216666.67], ['fb', 433333.33]]);
    deleteOn(store, 'fb');
    await pollNow(page);
    await until(() => page.evaluate(() => !getProj('fb') && (getProj('bb').invoices || []).some(l => l.combo && l.combo.id === 'c8')));
    await openCard(page, 'bb');
    const tag8 = await tagOf(page, 'bb', 's-c8-bb');
    ok('a combined invoice over two jobs, one deleted elsewhere: the share left says it is out of step', /Out of step/.test(tag8), tag8);
    await page.click('#inv-block-bb tr[data-inv="s-c8-bb"] .inv-combo-edit');
    await page.waitForSelector(DLG);
    const st8 = await status(page);
    const warn8 = await page.evaluate(() => (document.querySelector('#inv-combo-dlg .inv-combo-warn') || {}).textContent || '');
    ok('  Edit: one job left — Save held, and the way to bill it the whole invoice said: Delete it here, then + Add Invoice on its card',
      await saveOff(page) && /To bill the whole invoice to one job, Delete it here, then key it on that job's card with \+ Add Invoice\./.test(st8)
      && /With one job left, Delete it here, then key the whole invoice on that job's card with \+ Add Invoice\./.test(warn8.replace(/\s+/g, ' ')), JSON.stringify({ st8, warn8 }));
    dialogs.length = 0;
    await page.click(`${DLG} [data-act="delete"]`);
    await page.waitForSelector(DLG, { state: 'detached' });
    ok('  Delete: its share off Baseball', await until(() => !(stored(store, 'bb').invoices || []).some(l => l.combo && l.combo.id === 'c8')),
      JSON.stringify(stored(store, 'bb').invoices));
    await quiet(page);
    await page.click('#inv-block-bb .inv-add');
    const own8 = await page.evaluate(() => getProj('bb').invoices.slice(-1)[0].id);
    const ownRow = `#inv-block-bb tr[data-inv="${own8}"]`;
    await page.fill(`${ownRow} td:nth-child(1) input`, '2026-05-01');
    await page.fill(`${ownRow} td:nth-child(2) input`, 'HF-8');
    await page.fill(`${ownRow} td:nth-child(3) input`, '650000');
    await quiet(page);
    ok('  then the whole invoice keyed on Baseball with + Add Invoice: an invoice of its own, with no flag',
      await until(() => (stored(store, 'bb').invoices || []).some(l => l.id === own8 && l.amount === '650000' && !l.combo)) && await tagOf(page, 'bb', own8) === '',
      JSON.stringify(stored(store, 'bb').invoices));

    // The jobs' read refused, then every write.
    await quiet(page);
    await openCard(page, 'sb');
    await page.click('#inv-block-sb .inv-combo-add');
    await page.waitForSelector(DLG);
    await page.fill('#inv-combo-number', 'HF-10');
    await page.fill('#inv-combo-total', '1000');
    store.batchFail = true;
    await page.focus(`${DLG} [data-act="save"]`);
    await page.keyboard.press('Enter');
    await until(() => status(page).then(t => /could not be read/.test(t)));
    ok('the jobs\' read refused: nothing saved, said so, and the focus back on Save', /could not be read from the server, so nothing was saved/.test(await status(page))
      && await isOn(page, 'save'), await status(page));
    store.batchFail = false;
    store.patchFail = true;
    await page.keyboard.press('Enter');
    await until(() => status(page).then(t => /Nothing was saved/.test(t)), 9000);
    ok('every write refused: the dialog stays open as keyed and says nothing was saved — not closed as if it were',
      await page.$(DLG) !== null && /Nothing was saved: the server could not be reached\. Try again\./.test(await status(page))
      && await page.inputValue('#inv-combo-number') === 'HF-10' && await isOn(page, 'save'), await status(page));
    ok('  and the page holds no share of it', await page.evaluate(() => !['sb', 'bb'].some(id => (getProj(id).invoices || []).some(l => l.number === 'HF-10'))));
    store.patchFail = false;
    await page.keyboard.press('Enter');
    await page.waitForSelector(DLG, { state: 'detached' });
    ok('  Enter once the server is back: saved', ['sb', 'bb'].every(id => (stored(store, id).invoices || []).some(l => l.number === 'HF-10')));

    // A colleague adds Hempfield Tennis and saves an invoice over it too.
    putCombo(store, 'c7', 'HF-7', 500000, 'contract', [['bb', 200000], ['sb', 300000]]);
    store.index = { ...store.index, _ts: store.index._ts + 1 };
    await quiet(page);
    await pollNow(page);
    await until(() => page.evaluate(() => (getProj('sb').invoices || []).some(l => l.combo && l.combo.id === 'c7')));
    store.blobs.fct_project_tn = { id: 'tn', 'project-name': 'Hempfield Tennis', status: 'Awarded', site: 'Hempfield', 'contract-amount': '500000', invoiced: '', bidItems: [] };
    store.index = { ids: [...store.index.ids, 'tn'], _ts: store.index._ts + 1 };
    putCombo(store, 'c7', 'HF-7', 600000, 'contract', [['bb', 200000], ['sb', 300000], ['tn', 100000]], 2, '2026-05-02T00:00:00.000Z');
    await openCard(page, 'sb');
    await page.click('#inv-block-sb tr[data-inv="s-c7-sb"] .inv-combo-edit');
    await page.waitForSelector(DLG);
    dialogs.length = 0;
    await page.click(`${DLG} [data-act="save"]`);
    await until(() => dialogs.length >= 1);
    await page.waitForSelector(DLG);
    ok('a colleague changed the invoice since it was opened: shown again as it now stands', /changed on another computer/.test(dialogs[0] || ''), JSON.stringify(dialogs));
    const warn7 = await page.evaluate(() => (document.querySelector('#inv-combo-dlg .inv-combo-warn') || {}).textContent || '');
    dialogs.length = 0;
    await page.click(`${DLG} [data-act="save"]`);
    await until(() => dialogs.length >= 1);
    await until(() => page.evaluate(() => !!getProj('tn') && !!document.querySelector('#inv-combo-rows tr[data-job="tn"]')), 10000);
    const rows7 = await page.$$eval('#inv-combo-rows tr[data-job]', t => t.map(r => [r.dataset.job, r.querySelector('input[type=checkbox]').checked]));
    ok('  Save over Tennis, which this page had not read (taken for deleted): nothing saved, the jobs read again, the invoice shown again with Tennis ticked',
      /added on another computer/.test(dialogs[0] || '') && rows7.some(([id, on]) => id === 'tn' && on)
      && (stored(store, 'tn').invoices || []).some(l => l.combo && l.combo.id === 'c7' && Number(l.amount) === 100000), JSON.stringify({ dialogs, rows7, warn7 }));
    if (await page.$(DLG)) await page.click(`${DLG} [data-act="cancel"]`);
    ok('no page errors', !o.errors.length, o.errors.join(' | '));
  } finally {
    await o.ctx.close();
  }
}

async function run(browser) {
  const store = makeStore();
  const o = await openPage(browser, store);
  const { page } = o;
  const dialogs = [];
  // Every alert and confirm, read and answered: Yes unless told otherwise.
  let answer = true;
  page.on('dialog', d => { dialogs.push(d.message()); (answer ? d.accept() : d.dismiss()).catch(() => {}); });
  try {
    // ── Jobs on one Site: Football's typed in its card ──
    console.log('\n══════════ a combined invoice ══════════');
    await openCard(page, 'fb');
    await page.fill('#pcard-fb input[placeholder="e.g. Hempfield"]', 'Hempfield');
    ok('Football put on Site Hempfield from its card, and saved so', await until(() => stored(store, 'fb').site === 'Hempfield'));
    await quiet(page);

    // ── A combined invoice, from Baseball's card ──
    await openCard(page, 'bb');
    await page.click('#inv-block-bb .inv-combo-add');
    await page.waitForSelector(DLG);
    const offered = await page.$$eval(`${DLG} #inv-combo-rows tr[data-job]`, trs => trs.map(tr => [tr.dataset.job, tr.querySelector('input[type=checkbox]').checked]));
    ok('"+ Combined Invoice": Baseball first, then the Site\'s other fields by name — Annex, still being bid, listed but not ticked; Woodland Hills not listed',
      same(offered, [['bb', true], ['ax', false], ['fb', true], ['sc', true], ['sb', true]]), JSON.stringify(offered));
    ok('  the date box has the focus', await page.evaluate(() => document.activeElement && document.activeElement.id === 'inv-combo-date'));
    ok('  Save held until there is a total, and said why', await saveOff(page) && /Enter the invoice total/.test(await status(page)), await status(page));
    await page.fill('#inv-combo-date', '2026-05-01');
    await page.fill('#inv-combo-number', 'HF-3');
    await page.fill('#inv-combo-total', '650000');
    ok('  as the total is typed, each field\'s share by contract shown, adding up to it',
      same((await shownShares(page, HF)).map(Number), HF.map(id => Number(SHARES[id]))), JSON.stringify(await shownShares(page, HF)));
    ok('  and the dialog says what Save will do', !(await saveOff(page)) && /Saves a share on each of the 4 jobs/.test(await status(page)), await status(page));
    const shareCells = await page.$$eval(`${DLG} #inv-combo-rows tr[data-job] td[data-share]`, tds => tds.map(td => td.textContent));
    ok('  with each one\'s share of the whole', same(shareCells, ['20.0%', '', '40.0%', '10.0%', '30.0%']), JSON.stringify(shareCells));
    await shot(page, 'desktop-dialog');
    await page.click(`${DLG} [data-act="save"]`);
    await page.waitForSelector(DLG, { state: 'detached' });

    const L = await linesIn(page, [...HF, 'wh']);
    const cid = L.bb[0] && L.bb[0].combo && L.bb[0].combo.id;
    ok('Save: each field carries one invoice — its share, the invoice\'s date and number, the same combined invoice',
      Boolean(cid) && HF.every(id => L[id].length === 1 && L[id][0].amount === SHARES[id] && L[id][0].date === '2026-05-01'
        && L[id][0].number === 'HF-3' && L[id][0].combo.id === cid && L[id][0].combo.total === '650000'), JSON.stringify(L));
    ok('  Woodland Hills untouched', same(L.wh.map(l => l.id), ['w1']));
    ok('  saved: every field\'s blob carries its share and Invoiced to Date',
      await until(() => HF.every(id => (stored(store, id).invoices || []).some(l => l.combo && l.combo.id === cid && l.amount === SHARES[id])
        && stored(store, id).invoiced === SHARES[id])), JSON.stringify(HF.map(id => stored(store, id).invoiced)));
    const totals = await page.evaluate(ids => ids.map(id => (document.getElementById('inv-total-' + id) || {}).value), HF);
    ok('  every field\'s card shows its share as Invoiced to Date', same(totals, ['$130,000.00', '$195,000.00', '$65,000.00', '$260,000.00']),
      JSON.stringify(totals));
    const rowBB = await page.evaluate(() => {
      const tr = document.querySelector('#inv-block-bb tr.inv-combo');
      return tr && { locked: [...tr.querySelectorAll('input')].every(i => i.disabled), edit: !!tr.querySelector('.inv-combo-edit'),
                     del: !!tr.querySelector('.del-btn'), tag: (tr.querySelector('.inv-combo-tag') || {}).textContent };
    });
    ok('  Baseball\'s row: locked, Edit in place of ✕, and says what it is a share of',
      rowBB && rowBB.locked && rowBB.edit && !rowBB.del && /Share of invoice HF-3, \$650,000\.00 over 4 jobs/.test(rowBB.tag), JSON.stringify(rowBB));
    await page.evaluate(() => document.getElementById('inv-block-bb').scrollIntoView({ block: 'center' }));
    await shot(page, 'desktop-card');
    ok('  the focus back on Baseball\'s row, its Edit', await page.evaluate(() => document.activeElement && document.activeElement.classList.contains('inv-combo-edit')
      && document.activeElement.closest('#inv-block-bb')));

    // ── Read back after a reload ──
    await quiet(page);
    await page.reload();
    await page.waitForFunction(({ n, r }) => typeof projectsList !== 'undefined' && projectsList.length === n
      && typeof getAllDailyRows === 'function' && getAllDailyRows().length === r, { n: PROJECTS.length, r: ROWS.length }, { timeout: 30000 });
    ok('a reload reads the same shares back', same(await linesIn(page, HF), Object.fromEntries(HF.map(id => [id, L[id]]))));

    // ── Home ──
    const h = await homeFigures(page);
    ok('Home stage cards: each field\'s share where the field stands',
      same(h.stage, { 'Completed': ['$260,000', '$1,740,000 left to bill'], 'In Progress': ['$327,000', '$2,343,000 left to bill'],
                      'Awarded': ['$65,000', '1 job billed ahead of the work'] }), JSON.stringify(h.stage));
    ok('Invoiced vs Cost: $652,000 invoiced, the combined invoice counted once',
      same(h.tiles[0], ['Invoiced', '$652,000', '2 invoices on 5 jobs'])
      && same(h.rows, [['2026', '$652,000', '$430,700', '$221,300', '33.9%'], ['2025', '$0', '$900,000', '-$900,000', '—']]),
      JSON.stringify([h.tiles, h.rows]));

    // ── Financials ──
    const f = await financials(page, ''), f26 = await financials(page, 'y2026');
    ok('Financials: each field\'s Invoiced is its share, its Net Profit set against its own cost',
      f['Hempfield Baseball'].inv === '$130,000.00' && f['Hempfield Softball'].inv === '$195,000.00' && f['Hempfield Soccer'].inv === '$65,000.00'
      && f['Hempfield Football'].inv === '$260,000.00' && f['Hempfield Baseball'].net === '$80,000.00 (61.5%)' && f['Hempfield Football'].net === '-$940,000.00 (-361.5%)',
      JSON.stringify(f));
    ok('  all of 2026: Invoiced in Range is each share', HF.every(id => f26[PROJECTS.find(p => p.id === id)['project-name']].inRange === '$' + Number(SHARES[id]).toLocaleString('en-US') + '.00'),
      JSON.stringify(f26));

    // ── A colleague's older copy of Softball lands: out of step, Save mends it ──
    console.log('\n══════════ out of step ══════════');
    const older = clone(stored(store, 'sb')); older.invoices = []; older.invoiced = '';
    store.blobs.fct_project_sb = older; store.index = { ...store.index, _ts: store.index._ts + 1 };
    await quiet(page);
    await pollNow(page);
    await until(() => page.evaluate(() => !(getProj('sb').invoices || []).length));
    await openCard(page, 'bb');
    const tagBB = await page.textContent('#inv-block-bb .inv-combo-tag');
    await shot(page, 'desktop-out-of-step');
    ok('a colleague\'s older copy of Softball saved over its share: Baseball\'s card says the shares are out of step',
      /Out of step with its other shares/.test(tagBB), tagBB);
    const tipBB = await page.getAttribute('#inv-block-bb .inv-combo-tag', 'title');
    ok('  and its title names what is wrong', /Hempfield Softball has no share of it \(its share is \$195,000\.00\)/.test(tipBB || ''), tipBB);
    await page.click('#inv-block-bb .inv-combo-edit');
    await page.waitForSelector(DLG);
    ok('  Edit shows the invoice as its newest copy has it, every field ticked with its share',
      same((await shownShares(page, HF)).map(Number), HF.map(id => Number(SHARES[id])))
      && await page.inputValue('#inv-combo-total') === '650000' && await page.inputValue('#inv-combo-number') === 'HF-3');
    await page.click(`${DLG} [data-act="save"]`);
    await page.waitForSelector(DLG, { state: 'detached' });
    ok('  Save puts Softball\'s share back, on the page and on the server',
      await until(() => (stored(store, 'sb').invoices || []).some(l => l.combo && l.combo.id === cid && l.amount === SHARES.sb) && stored(store, 'sb').invoiced === SHARES.sb),
      JSON.stringify(stored(store, 'sb').invoices));
    ok('  and the card is back in step', !/Out of step/.test(await page.textContent('#inv-block-bb')));

    // ── Edit from Softball: a new total, shared out again, ids kept ──
    console.log('\n══════════ Edit, Delete ══════════');
    await quiet(page);
    const idsBefore = await page.evaluate(ids => ids.map(id => getProj(id).invoices.find(l => l.combo).id), HF);
    await openCard(page, 'sb');
    await page.click('#inv-block-sb .inv-combo-edit');
    await page.waitForSelector(DLG);
    await page.fill('#inv-combo-total', '700000');
    await page.click(`${DLG} [data-act="save"]`);
    await page.waitForSelector(DLG, { state: 'detached' });
    const after = await page.evaluate(ids => ids.map(id => { const l = getProj(id).invoices.find(x => x.combo); return [l.id, l.amount, l.combo.total, l.combo.rev]; }), HF);
    ok('Edit from Softball, the total made $700,000: every field\'s share again by contract, each keeping its id',
      same(after.map(x => x[0]), idsBefore) && same(after.map(x => x[1]), ['140000', '210000', '70000', '280000']) && after.every(x => x[2] === '700000'),
      JSON.stringify(after));
    ok('  saved on every field', await until(() => HF.every(id => (stored(store, id).invoices || []).some(l => l.combo && l.combo.total === '700000'))));

    // ── Deleting a field that carries a share: said first ──
    await quiet(page);
    await page.evaluate(() => deleteProject('sc'));
    const warnDel = await page.evaluate(() => { const o = document.querySelector('.modal-overlay.open #dp-input'); return o ? o.closest('.modal').textContent.replace(/\s+/g, ' ') : ''; });
    ok('deleting a field that carries a share says so before it goes', /carries its share of a combined invoice \(\$70,000\.00\)/.test(warnDel), warnDel.slice(0, 300));
    await page.click('#dp-cancel');

    // ── Delete, from Soccer's row ──
    await openCard(page, 'sc');
    await page.click('#inv-block-sc .inv-combo-edit');
    await page.waitForSelector(DLG);
    dialogs.length = 0;
    answer = true;
    await page.click(`${DLG} [data-act="delete"]`);
    await page.waitForSelector(DLG, { state: 'detached' });
    ok('Delete asks first, naming the invoice and how many jobs', /Delete the invoice HF-3 for \$700,000\.00 dated 05\/01\/2026 from all 4 jobs\?/.test(dialogs[0] || ''),
      JSON.stringify(dialogs));
    ok('  and it comes off every field, on the page and on the server, marked gone',
      await until(() => HF.every(id => !(stored(store, id).invoices || []).some(l => l.combo) && (stored(store, id).invoiceCombosGone || {})[cid]))
      && await page.evaluate(ids => ids.every(id => !(getProj(id).invoices || []).length), HF), JSON.stringify(HF.map(id => stored(store, id).invoices)));
    ok('  Woodland Hills\' own invoice still there', same((stored(store, 'wh').invoices || []).map(l => l.id), ['w1']));

    // ── ⇄ on a lump keyed on one field ──
    console.log('\n══════════ ⇄ on a lump ══════════');
    await quiet(page);
    await openCard(page, 'bb');
    await page.click('#inv-block-bb .inv-add');
    const lumpId = await page.evaluate(() => getProj('bb').invoices.slice(-1)[0].id);
    const lumpRow = `#inv-block-bb tr[data-inv="${lumpId}"]`;
    await page.fill(`${lumpRow} td:nth-child(1) input`, '2026-06-01');
    await page.fill(`${lumpRow} td:nth-child(3) input`, '650000');
    await page.fill(`${lumpRow} td:nth-child(2) input`, 'HF-4');
    ok('a lump of $650,000 keyed on Baseball, saved there', await until(() => stored(store, 'bb').invoiced === '650000'));
    ok('  its ⇄ there at once, though the row was drawn before its amount was keyed', await page.$(`${lumpRow} .inv-combo-split`) !== null);
    await page.click(`${lumpRow} .inv-combo-split`);
    await page.waitForSelector(DLG);
    ok('  ⇄ opens it to split: its total, date and number in the boxes, the total\'s box with the focus',
      await page.inputValue('#inv-combo-total') === '650000' && await page.inputValue('#inv-combo-date') === '2026-06-01'
      && await page.inputValue('#inv-combo-number') === 'HF-4' && await page.evaluate(() => document.activeElement.id === 'inv-combo-total')
      && /Split this invoice across jobs/.test(await page.textContent('#inv-combo-title')));
    await page.click(`${DLG} [data-act="save"]`);
    await page.waitForSelector(DLG, { state: 'detached' });
    const split = await linesIn(page, HF);
    ok('  shared out: Baseball keeps the invoice, its id, as its share; the other fields their shares',
      split.bb.length === 1 && split.bb[0].id === lumpId && split.bb[0].amount === SHARES.bb
      && ['sb', 'sc', 'fb'].every(id => split[id].length === 1 && split[id][0].amount === SHARES[id] && split[id][0].number === 'HF-4'),
      JSON.stringify(split));
    ok('  billed once: the fields\' Invoiced to Date add up to the lump', await until(() => HF.reduce((s, id) => s + Number(stored(store, id).invoiced), 0) === 650000),
      JSON.stringify(HF.map(id => stored(store, id).invoiced)));

    // ── By hand, a credit, a job with no contract ──
    console.log('\n══════════ by hand, a credit, no contract ══════════');
    await quiet(page);
    await openCard(page, 'bb');
    await page.click('#inv-block-bb .inv-combo-add');
    await page.waitForSelector(DLG);
    await page.fill('#inv-combo-total', '1000');
    await page.check(`${DLG} input[name="inv-combo-by"][value="hand"]`);
    ok('by hand: the shares start as by contract, and their boxes open', same((await shownShares(page, ['bb', 'fb', 'sc', 'sb'])).map(Number), [200, 400, 100, 300])
      && await page.evaluate(() => [...document.querySelectorAll('#inv-combo-rows tr[data-job="bb"] input[type="number"]')].every(i => !i.disabled)));
    await page.fill(`#inv-combo-rows tr[data-job="bb"] input[type="number"]`, '190');
    ok('  shares short of the total: Save held, and by how much said', await saveOff(page)
      && /The shares add up to \$990\.00, \$10\.00 less than the invoice\./.test(await status(page)), await status(page));
    await page.fill(`#inv-combo-rows tr[data-job="sb"] input[type="number"]`, '310');
    ok('  made up: Save open again', !(await saveOff(page)), await status(page));
    await page.check('#inv-combo-rows tr[data-job="ax"] input[type="checkbox"]');
    ok('  a job ticked with nothing keyed: named, Save held', await saveOff(page) && /Hempfield Annex takes nothing of this invoice/.test(await status(page)), await status(page));
    await page.check(`${DLG} input[name="inv-combo-by"][value="contract"]`);
    ok('  by contract, a job with no contract amount is named, Save held',
      await saveOff(page) && /Hempfield Annex has no contract amount, so it takes nothing by contract/.test(await status(page)), await status(page));
    await page.uncheck('#inv-combo-rows tr[data-job="ax"] input[type="checkbox"]');
    await page.fill('#inv-combo-total', '-100');
    ok('a credit is shared below zero, adding up to it', same((await shownShares(page, ['bb', 'fb', 'sc', 'sb'])).map(Number), [-20, -40, -10, -30]) && !(await saveOff(page)),
      JSON.stringify(await shownShares(page, ['bb', 'fb', 'sc', 'sb'])));

    // ── Another job, found by name or number ──
    await page.fill('#inv-combo-find', 'woodland');
    ok('another job found by name', (await page.$$eval('#inv-combo-found button[data-add]', bs => bs.map(b => b.dataset.add))).join() === 'wh');
    // ── The keyboard ──
    console.log('\n══════════ the keyboard ══════════');
    await page.focus('#inv-combo-find');
    await page.keyboard.press('Escape');
    ok('Escape in a search under way lets the search go, and the dialog stays',
      await page.$(DLG) !== null && await page.inputValue('#inv-combo-find') === '' && await page.$$eval('#inv-combo-found button', b => b.length) === 0);
    let inside = true;
    for (let k = 0; k < 30; k++) {
      await page.keyboard.press('Tab');
      inside = inside && await page.evaluate(() => !!(document.activeElement && document.activeElement.closest('#inv-combo-dlg')));
    }
    for (let k = 0; k < 30; k++) {
      await page.keyboard.press('Shift+Tab');
      inside = inside && await page.evaluate(() => !!(document.activeElement && document.activeElement.closest('#inv-combo-dlg')));
    }
    ok('Tab and Shift+Tab, thirty times each, never leave the dialog', inside);
    await page.keyboard.press('Escape');
    ok('Escape closes it, saving nothing, the focus back on "+ Combined Invoice"', await page.$(DLG) === null
      && await page.evaluate(() => document.activeElement && document.activeElement.classList.contains('inv-combo-add') && !!document.activeElement.closest('#inv-block-bb'))
      && (await linesIn(page, ['bb'])).bb.length === 1);
    await page.click('#inv-block-bb .inv-combo-add');
    await page.waitForSelector(DLG);
    const box = await page.evaluate(() => { const r = document.querySelector('#inv-combo-dlg .modal').getBoundingClientRect(); return { x: r.left - 5, y: r.top + 5 }; });
    await page.mouse.click(box.x, box.y);
    ok('a press on the backdrop closes it too', await page.$(DLG) === null);

    // ── The review's cases ──
    console.log('\n══════════ more of the dialog ══════════');
    await quiet(page);
    await openCard(page, 'bb');
    await page.dblclick('#inv-block-bb .inv-combo-add');
    ok('"+ Combined Invoice" double-clicked: the dialog stays open — the second press is not taken for one on the backdrop', await page.$(DLG) !== null);
    // Closed by it, opened again, so the checks below still run.
    if (!(await page.$(DLG))) { await page.click('#inv-block-bb .inv-combo-add'); await page.waitForSelector(DLG); }
    const width = await page.evaluate(() => document.querySelector('#inv-combo-dlg .modal').getBoundingClientRect().width);
    ok('  its own width, not .modal\'s 620px', width > 700 && width <= 740, String(width));
    await page.fill('#inv-combo-total', '1000');
    await page.fill('#inv-combo-date', '0025-12-15');
    ok('a date with a two-digit year (it reads 0025): Save held, and why', await saveOff(page)
      && /The date's year reads 0025: type all four digits of the year, or clear the date/.test(await status(page)), await status(page));
    await page.fill('#inv-combo-date', '');
    ok('  cleared, the invoice undated: Save open again', !(await saveOff(page)), await status(page));
    // By hand, by contract, and back: what was keyed by hand comes back.
    await page.check(`${DLG} input[name="inv-combo-by"][value="hand"]`);
    await page.fill('#inv-combo-rows tr[data-job="bb"] input[type="number"]', '250');
    await page.fill('#inv-combo-rows tr[data-job="sb"] input[type="number"]', '250');
    await page.check(`${DLG} input[name="inv-combo-by"][value="contract"]`);
    await page.check(`${DLG} input[name="inv-combo-by"][value="hand"]`);
    ok('by hand, then by contract, then by hand: the shares keyed by hand come back',
      same((await shownShares(page, ['bb', 'fb', 'sc', 'sb'])).map(Number), [250, 400, 100, 250]), JSON.stringify(await shownShares(page, ['bb', 'fb', 'sc', 'sb'])));
    for (const id of ['fb', 'sc', 'sb']) await page.uncheck(`#inv-combo-rows tr[data-job="${id}"] input[type="checkbox"]`);
    ok('one job ticked: no combined invoice, Save held, and the way to key one job\'s invoice said',
      await saveOff(page) && /A combined invoice covers two jobs or more: tick another\. An invoice for one job is keyed on its card with \+ Add Invoice\./.test(await status(page)),
      await status(page));
    await page.fill('#inv-combo-find', 'woodland');
    await page.focus('#inv-combo-found button[data-add]');
    await page.keyboard.press('Escape');
    ok('Escape on a job the search found lets the search go, the dialog stays, the focus back in the search',
      await page.$(DLG) !== null && await page.inputValue('#inv-combo-find') === ''
      && await page.evaluate(() => document.activeElement && document.activeElement.id === 'inv-combo-find'));
    if (await page.$(DLG)) await page.click(`${DLG} [data-act="cancel"]`);

    // A contract changed while the dialog was open: the shares shown are the
    // shares saved.
    await openCard(page, 'bb');
    await page.click('#inv-block-bb .inv-combo-add');
    await page.waitForSelector(DLG);
    await page.fill('#inv-combo-total', '100000');
    const sharesBefore = (await shownShares(page, HF)).map(Number);
    store.blobs.fct_project_sc['contract-amount'] = '1500000';
    store.index = { ...store.index, _ts: store.index._ts + 1 };
    await page.click('#inv-combo-dlg .inv-combo-intro');
    await until(() => page.evaluate(() => !_projSavesPending()));
    await pollNow(page);
    await until(() => page.evaluate(() => getProj('sc')['contract-amount'] === '1500000'));
    ok('  (the jobs read again meanwhile, Soccer\'s contract now $1,500,000)', await page.evaluate(() => getProj('sc')['contract-amount'] === '1500000'));
    await page.click(`${DLG} [data-act="save"]`);
    const sharesAfter = (await shownShares(page, HF)).map(Number);
    ok('a contract changed while the dialog was open: Save holds once, shows the shares as they now are, and says so',
      await page.$(DLG) !== null && /A contract changed since these shares were shown/.test(await status(page))
      && !same(sharesAfter, sharesBefore) && sharesAfter.reduce((s, x) => s + x, 0) === 100000, JSON.stringify([sharesBefore, sharesAfter, await status(page)]));
    // While it is open, a colleague changes Football: its contract, and an invoice of its own.
    store.blobs.fct_project_fb['revised-amount'] = '2100000';
    store.blobs.fct_project_fb.invoices = (store.blobs.fct_project_fb.invoices || []).concat([{ id: 'F-9', date: '2026-06-02', amount: '9000', number: 'F-9', note: '' }]);
    const putsBefore = store.puts.length, patchesBefore = store.patches.length;
    await page.click(`${DLG} [data-act="save"]`);
    await page.waitForSelector(DLG, { state: 'detached' });
    ok('  Save again: saved as shown, each share on its job',
      await until(() => HF.every((id, i) => (stored(store, id).invoices || []).some(l => l.combo && l.combo.total === '100000' && Number(l.amount) === sharesAfter[i]))),
      JSON.stringify(HF.map(id => stored(store, id).invoices)));
    ok('  and a colleague\'s change to Football, made while this page held an older copy, kept: its contract and its own invoice',
      stored(store, 'fb')['revised-amount'] === '2100000' && (stored(store, 'fb').invoices || []).some(l => l.id === 'F-9'),
      JSON.stringify(stored(store, 'fb')));
    ok('  only the jobs\' invoices written — one PATCH a job — and no job saved whole by it',
      store.puts.length === putsBefore && same(store.patches.slice(patchesBefore).sort(), HF.map(id => 'fct_project_' + id).sort()),
      JSON.stringify({ puts: store.puts.slice(putsBefore), patches: store.patches.slice(patchesBefore) }));

    // A lump split onto other fields, its own field not ticked; an older copy
    // of that field then puts the lump back.
    console.log('\n══════════ a lump back after a split ══════════');
    await quiet(page);
    await openCard(page, 'bb');
    await page.click('#inv-block-bb .inv-add');
    const lump2 = await page.evaluate(() => getProj('bb').invoices.slice(-1)[0].id);
    const lumpRow2 = `#inv-block-bb tr[data-inv="${lump2}"]`;
    await page.fill(`${lumpRow2} td:nth-child(1) input`, '2026-07-01');
    await page.fill(`${lumpRow2} td:nth-child(3) input`, '100000');
    await page.fill(`${lumpRow2} td:nth-child(2) input`, 'HF-5');
    await until(() => (stored(store, 'bb').invoices || []).some(l => l.id === lump2 && l.amount === '100000'));
    await quiet(page);
    await page.click(`${lumpRow2} .inv-combo-split`);
    await page.waitForSelector(DLG);
    await page.uncheck('#inv-combo-rows tr[data-job="bb"] input[type="checkbox"]');
    await page.click(`${DLG} [data-act="save"]`);
    await page.waitForSelector(DLG, { state: 'detached' });
    const hf5 = () => Object.values(store.blobs).reduce((s, b) => s + ((b && b.invoices) || []).filter(l => l.number === 'HF-5').reduce((t, l) => t + Number(l.amount), 0), 0);
    ok('split onto the other fields, Baseball not ticked: the lump leaves Baseball, billed once', await until(() => hf5() === 100000
      && !(stored(store, 'bb').invoices || []).some(l => l.id === lump2)), String(hf5()));
    // A colleague's page, holding Baseball from before, saves it whole.
    store.blobs.fct_project_bb.invoices = (store.blobs.fct_project_bb.invoices || []).concat([{ id: lump2, date: '2026-07-01', amount: '100000', number: 'HF-5', note: '' }]);
    store.index = { ...store.index, _ts: store.index._ts + 1 };
    await quiet(page);
    await pollNow(page);
    await until(() => page.evaluate(id => (getProj('bb').invoices || []).some(l => l.id === id), lump2));
    await openCard(page, 'bb');
    const backTag = await page.evaluate(id => { const tr = document.querySelector(`#inv-block-bb tr[data-inv="${id}"]`); const t = tr && tr.querySelector('.inv-combo-tag'); return t ? t.textContent : ''; }, lump2);
    ok('an older copy of Baseball puts the lump back: billed twice, and its row says it was split and is back whole',
      hf5() === 200000 && /Split across 3 jobs, but back here whole/.test(backTag), backTag);
    dialogs.length = 0;
    await page.click(`#inv-block-bb tr[data-inv="${lump2}"] .inv-combo-split`);
    await page.waitForSelector(DLG);
    ok('  its ⇄ will not split it again: it says why, and opens the combined invoice', /already split across jobs/.test(dialogs[0] || '')
      && /Combined invoice/.test(await page.textContent('#inv-combo-title')), JSON.stringify(dialogs));
    await page.click(`${DLG} [data-act="save"]`);
    await page.waitForSelector(DLG, { state: 'detached' });
    ok('  and Save takes it off Baseball again: billed once', await until(() => hf5() === 100000 && !(stored(store, 'bb').invoices || []).some(l => l.id === lump2)),
      String(hf5()));

    ok('no page errors', !o.errors.length, o.errors.join(' | '));
  } finally {
    await o.ctx.close();
  }

  await deletions(browser);

  // ── A phone ──
  console.log('\n══════════ a phone ══════════');
  const ph = await openPage(browser, makeStore(), ADMIN, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    await openCard(ph.page, 'bb');
    await ph.page.evaluate(() => document.querySelector('#inv-block-bb .inv-combo-add').click());
    await ph.page.waitForSelector(DLG);
    await ph.page.fill('#inv-combo-total', '650000');
    await shot(ph.page, 'phone-dialog');
    const g = await ph.page.evaluate(() => {
      const m = document.querySelector('#inv-combo-dlg .modal').getBoundingClientRect();
      const s = document.querySelector('#inv-combo-dlg [data-act="save"]').getBoundingClientRect();
      const ov = document.getElementById('inv-combo-dlg').getBoundingClientRect();
      const vv = window.visualViewport;
      window.__phone = { ov: [ov.left, ov.right, ov.top, ov.bottom], vv: vv && [vv.offsetLeft, vv.offsetTop, vv.width, vv.height, vv.scale],
                         inner: [innerWidth, innerHeight], doc: [document.documentElement.clientWidth, document.documentElement.scrollWidth] };
      // What the screen shows: the page lays out wider than the screen on a
      // phone, and rects are the layout's.
      const X0 = vv.offsetLeft, Y0 = vv.offsetTop, W = X0 + vv.width, H = Y0 + vv.height;
      const hidden = ['th:nth-child(3)', 'td:nth-child(4)'].every(q => getComputedStyle(document.querySelector('#inv-combo-dlg .inv-combo-table ' + q)).display === 'none');
      const under = getComputedStyle(document.querySelector('#inv-combo-rows .inv-combo-phone')).display !== 'none';
      const wide = document.querySelector('#inv-combo-dlg .inv-combo-table-wrap');
      return { inX: m.left >= X0 - 1 && m.right <= W + 1, save: s.top >= Y0 && s.bottom <= H && s.left >= X0 && s.right <= W, hidden, under,
               scrolls: wide.scrollWidth <= wide.clientWidth + 1, W, m: [m.left, m.right], s: [s.top, s.bottom] };
    });
    ok('the dialog within the screen\'s width, Save in reach', g.inX && g.save, JSON.stringify(g) + ' ' + JSON.stringify(await ph.page.evaluate(() => window.__phone)));
    ok('  each job\'s contract and share under its name, the table not wider than the dialog', g.hidden && g.under && g.scrolls, JSON.stringify(g));
    const cdp = await ph.page.context().newCDPSession(ph.page);
    await cdp.send('Input.synthesizePinchGesture', { x: 195, y: 420, scaleFactor: 1.6, gestureSourceType: 'mouse' });
    await sleep(300);
    const z = await ph.page.evaluate(() => {
      const vv = window.visualViewport;
      const r = q => document.querySelector(q).getBoundingClientRect();
      const s = r('#inv-combo-dlg [data-act="save"]'), x = r('#inv-combo-dlg .modal-close');
      const inV = b => b.left >= vv.offsetLeft - 1 && b.right <= vv.offsetLeft + vv.width + 1 && b.top >= vv.offsetTop - 1 && b.bottom <= vv.offsetTop + vv.height + 1;
      return { scale: vv.scale, save: inV(s), close: inV(x) };
    });
    ok('zoomed in, the dialog fits what the screen shows: its ✕ and Save on the screen', z.scale > 1.2 && z.save && z.close, JSON.stringify(z));
    ok('  no page errors', !ph.errors.length, ph.errors.join(' | '));
  } finally {
    await ph.ctx.close();
  }

  // ── A viewer ──
  console.log('\n══════════ a level1 viewer ══════════');
  const vs = makeStore();
  const share = (id, amt) => ({ id: 's' + id, date: '2026-05-01', amount: amt, number: 'HF-3', note: '',
    combo: { id: 'c1', rev: 1, total: '325000', by: 'contract', at: '2026-05-01T00:00:00.000Z', jobs: [{ id: 'bb', amount: '130000' }, { id: 'sb', amount: '195000' }] } });
  vs.blobs.fct_project_bb.invoices = [share('bb', '130000')]; vs.blobs.fct_project_bb.invoiced = '130000';
  vs.blobs.fct_project_sb.invoices = [share('sb', '195000')]; vs.blobs.fct_project_sb.invoiced = '195000';
  const v = await openPage(browser, vs, VIEWER);
  try {
    await openCard(v.page, 'bb');
    const html = await v.page.innerHTML('#inv-block-bb');
    ok('a level1 viewer: no "+ Combined Invoice", no Edit, no ⇄ — the share still says what it is',
      !/invCombo(New|Edit|Split)\(/.test(html) && /Share of invoice HF-3, \$325,000\.00 over 2 jobs/.test(html), html.slice(0, 400));
    ok('  with no page errors', !v.errors.length, v.errors.join(' | '));
  } finally {
    await v.ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try { await run(browser); }
  catch (e) { failed++; console.log('  ✗ the run stopped: ' + (e && e.stack || e)); }
  finally { await browser.close(); server.close(); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
