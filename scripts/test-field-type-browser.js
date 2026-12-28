#!/usr/bin/env node
'use strict';
/**
 * A job's Field Type and Scope of Work, in a real browser: Turf's and
 * Paving's Project Details offer them from Manage Lists' Field Types and
 * Scope of Work, and the job keeps them.
 *
 * Run: node scripts/test-field-type-browser.js
 *      (skips cleanly when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * The owner's request (2026-12-22): a "Field Type" dropdown on the job card
 * that the office fills in Manage Lists, so a report or Mathis can answer
 * "what was our average contract price for a football field". It first came
 * with a list of its own (Project Field Types, filled with sports); the owner
 * then asked for the card to offer what is on Field Types, the list the Daily
 * Tracking rows' Field Type uses, and for that one list alone.
 *
 * Turf, as an admin, on a lists record that still holds the one-day Project
 * Field Types list:
 *   - the page sends nothing to the lists on load;
 *   - the card's Field Type offers Field Types, not Project Field Types;
 *     picking Football saves it on the job (and only there);
 *   - Manage Lists has no Project Field Types tab, and its Field Types tab
 *     says it feeds the job card; a type added there is offered on the open
 *     card at once;
 *   - a type taken off the list stays on the jobs that have it, shown as
 *     "(not on the list)", and drawing the card does not change the job;
 *   - a name with markup is drawn as text.
 * Turf, level 2: nothing is sent; the card offers the same Field Types.
 * Paving, as an admin: nothing is sent on load; a type added to Field Types
 *   is offered and saved.
 *
 * The job's Scope of Work (asked for the same day: "tear out & replace or
 * full conversion, etc"), the same way from Manage Lists' own Scope of Work
 * tab, kept as 'scope-of-work' — not the card's free-text Project Scope /
 * Description ('scope'): Turf and Paving, a tab beside Field Types, a scope
 * added there offered on the open card at once, one taken off kept on its
 * jobs, level 2 refused by the server.
 *
 * The lists endpoint is the server's own rules (scripts/lib/list-stub.js over
 * api/lib/list-entries.js), with its level check (levelRefusal) in front.
 *
 * Who changes the two boxes (the owner's answer of 2026-12-25, Q38): level 2,
 * level 3 and admin. In Turf and in Paving, at level 1 both boxes show the
 * job's own value and are read-only, drawn as the card's other read-only box
 * (Working Days Logged); a change forced on either, or updateProjectField
 * called for either, sends no save and leaves the job's copy as it was; the
 * rest of the card still saves. At level 2 and level 3 both are open and a
 * pick is saved. (Before: open at level 1, and the pick saved.)
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';
const { listServer } = require('./lib/list-stub');
const LE = require('../api/lib/list-entries');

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
async function until(cond, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }

const SPORTS = ['Football', 'Soccer', 'Baseball', 'Softball', 'Lacrosse', 'Field Hockey', 'Multi-Sport', 'Practice', 'Track Infield', 'Other'];
const FIELD_TYPES = ['Football', 'Soccer', 'Baseball/Softball'];
const PAGES = {
  turf:   { file: 'tracker.html', listsKey: 'fct_lists',        index: 'fct_projects_index',        prefix: 'fct_project_' },
  paving: { file: 'paving.html',  listsKey: 'fct_paving_lists', index: 'fct_paving_projects_index', prefix: 'fct_paving_project_' },
};
const ADMIN = { id: 7, username: 'office', role: 'admin', companyCode: 'FCT', isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit'] };
const L2 = { id: 9, username: 'foreman', role: 'level2', companyCode: 'FCT', allowedDivisions: ['turf'], divisionRoles: { turf: 'level2' } };
// One login a level, each division its own (Q38's checks).
const AT = (id, division, level) => ({ id, username: `${division}.${level}`, role: level, companyCode: 'FCT', allowedDivisions: [division], divisionRoles: { [division]: level } });
// The CRM's own pick lists were filled long ago (its marker), so what a page
// sends here is this change's alone. project_field_types: the sports the
// one-day version added on a live company's first level 3 page load.
const BASE_LISTS = { employees: [], equipment: [], suppliers: [], field_types: FIELD_TYPES.slice(), job_classes: [], infill_types: [], cost_codes: [],
  project_field_types: SPORTS.slice(), _crm_lists_seeded: true };
const JOB = { id: 'fr', 'project-name': 'Moonbeam Meadow Fields', 'job-number': '26-901', status: 'In Progress', sqft: '100000',
  'contract-value': '2000000.00', bidItems: [] };

async function openPage(browser, division, user, lists, jobExtra) {
  const P = PAGES[division];
  const S = listServer(P.listsKey, lists);
  const store = { index: { ids: [JOB.id], _ts: 1000 }, blobs: { [P.prefix + JOB.id]: Object.assign(clone(JOB), jobExtra || {}) }, puts: [], wholeListSaves: 0, refused: [] };
  const ctx  = await browser.newContext({ viewport: { width: 1500, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ u, division }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { u: user, division });
  await page.route('**/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname, m = req.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/daily-rows') return json(m === 'GET' ? { rows: [], hasMore: false } : { ok: true });
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/data/_batch') {
      const keys = (url.searchParams.get('keys') || '').split(','), values = {};
      keys.forEach(k => { if (store.blobs[k] !== undefined) values[k] = clone(store.blobs[k]); });
      return json({ values });
    }
    if (p === '/api/data/' + P.index) {
      if (m === 'PUT') { try { store.index = JSON.parse(req.postData() || '{}').value; } catch { /* kept */ } return json({ ok: true }); }
      return json({ value: clone(store.index) });
    }
    if (p === '/api/data/' + P.listsKey) {
      if (m === 'GET') return json(S.read());
      if (m === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        // The server's level rule, in front of its list rules.
        for (const op of body.ops || []) {
          const why = LE.levelRefusal(user, P.listsKey, op.list, op);
          if (why) { store.refused.push(why); return json({ error: 'Forbidden', detail: why }, 403); }
        }
        const r = S.post(body);
        return json(r.body, r.status);
      }
      if (m === 'PUT') { store.wholeListSaves++; return json({ error: 'Refused' }, 409); }
    }
    if (m === 'PUT' && p.startsWith('/api/data/' + P.prefix)) {
      const k = decodeURIComponent(p.slice('/api/data/'.length));
      try { store.blobs[k] = JSON.parse(req.postData() || '{}').value; store.puts.push(k); } catch { /* kept */ }
      return json({ ok: true });
    }
    if (p.startsWith('/api/data/')) return json(m === 'GET' ? { value: null } : { ok: true });
    return json({});
  });
  await page.goto((await BASE) + '/' + P.file);
  await page.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.length === 1
    && typeof _listsLoaded !== 'undefined' && _listsLoaded, null, { timeout: 30000 });
  await page.evaluate(id => goToProject(id), JOB.id);
  await page.evaluate(id => { const c = document.getElementById('pcard-' + id); if (c && !c.classList.contains('expanded')) toggleCard(id); }, JOB.id);
  await page.waitForSelector(`select[data-field-type-job="${JOB.id}"]`, { timeout: 10000 });
  return { ctx, page, errors, S, store, P };
}
const sel = `select[data-field-type-job="${JOB.id}"]`;
const options = page => page.evaluate(s => [...document.querySelector(s).options].map(o => o.textContent), sel);
const chosen = page => page.evaluate(s => document.querySelector(s).value, sel);
const labelOf = page => page.evaluate(s => {
  const f = document.querySelector(s).closest('.info-field');
  return f ? f.querySelector('label').textContent.trim() : '';
}, sel);
async function quiet(page) {
  await page.evaluate(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
  return until(() => page.evaluate(() => (typeof _projSavesPending !== 'function' || !_projSavesPending())
    && (typeof _listIdle !== 'function' || true)));
}
async function listsSettled(page, key) {
  return until(() => page.evaluate(k => {
    const q = typeof _listQueue === 'function' ? _listQueue(k) : null;
    return !q || (!q.out && !q.waiting.length && !q.parts.length);
  }, key));
}
async function openManage(page) {
  await page.evaluate(() => openModal());
  await page.click('.modal-tab-btn[data-list="field_types"]');
  await page.waitForSelector('#panel-field_types.active');
}
async function addType(page, name) {
  await page.fill('#new-field_types', name);
  await page.click('#panel-field_types .add-item-row button');
}

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try {
    console.log('\n══════════ Turf, admin ══════════');
    {
      const o = await openPage(browser, 'turf', ADMIN, clone(BASE_LISTS));
      const { page, S, store, P } = o;
      await sleep(800);
      ok('the page sends nothing to the lists on load (no list is filled)', S.posts.length === 0 && store.wholeListSaves === 0,
        JSON.stringify(S.posts.map(b => b.ops)));
      ok('the card says Field Type, next to the field area', await labelOf(page) === 'Field Type'
        && await page.evaluate(s => document.querySelector(s).closest('.info-field').previousElementSibling.querySelector('label').textContent.trim(), sel) === 'Field Sq Ft');
      ok('…and offers "— Select —" and Manage Lists\' Field Types, nothing picked yet',
        same(await options(page), ['— Select —', ...FIELD_TYPES]) && await chosen(page) === '', JSON.stringify(await options(page)));
      ok('…not the one-day Project Field Types list', !(await options(page)).includes('Lacrosse'));

      await page.selectOption(sel, 'Football');
      await quiet(page);
      await until(() => (store.blobs[P.prefix + JOB.id] || {})['field-type'] === 'Football');
      ok('picking Football saves it on the job', (store.blobs[P.prefix + JOB.id] || {})['field-type'] === 'Football',
        JSON.stringify(store.blobs[P.prefix + JOB.id]));
      ok('…its other details kept, and the lists untouched', (store.blobs[P.prefix + JOB.id] || {})['contract-value'] === '2000000.00'
        && (store.blobs[P.prefix + JOB.id] || {}).sqft === '100000' && S.posts.length === 0);

      await openManage(page);
      const tabs = await page.evaluate(() => [...document.querySelectorAll('#modal-tabs .modal-tab-btn')].map(b => b.textContent.trim()));
      ok('Manage Lists has no Project Field Types tab', tabs[0] === 'Field Types' && !tabs.includes('Project Field Types')
        && !(await page.$('#panel-project_field_types')), JSON.stringify(tabs));
      const note = await page.evaluate(() => (document.querySelector('#panel-field_types p') || {}).textContent || '');
      ok('…and its Field Types tab says it is also the job card\'s Field Type', /Daily Tracking/.test(note) && /Project Details/.test(note), note);
      await addType(page, 'Multi-Sport');
      await listsSettled(page, P.listsKey);
      ok('a type added to Field Types is on the server list', S.value.field_types.includes('Multi-Sport'), JSON.stringify(S.value.field_types));
      ok('…as one add to Field Types', S.posts.length === 1 && same(S.posts[0].ops.map(op => [op.op, op.list]), [['add', 'field_types']]),
        JSON.stringify(S.posts.map(b => b.ops)));
      ok('…and offered on the open card at once, Football still picked',
        (await options(page)).includes('Multi-Sport') && await chosen(page) === 'Football', JSON.stringify(await options(page)));
      await addType(page, 'football');
      await sleep(300);
      ok('a type already on the list is not added twice', S.value.field_types.filter(v => v.toLowerCase() === 'football').length === 1,
        JSON.stringify(S.value.field_types));

      // Take Football off the list.
      const idx = (await page.evaluate(() => lists.field_types.slice())).indexOf('Football');
      await page.click(`#items-field_types .remove-item[data-idx="${idx}"]`);
      await page.click('.del-confirm .dc-yes');
      await listsSettled(page, P.listsKey);
      ok('Football is taken off the list', !S.value.field_types.includes('Football'), JSON.stringify(S.value.field_types));
      const putsBefore = store.puts.length;
      ok('…the job keeps it, shown as "(not on the list)" and still picked',
        (await options(page)).includes('Football (not on the list)') && await chosen(page) === 'Football', JSON.stringify(await options(page)));
      await page.evaluate(() => closeModal());
      await page.evaluate(() => renderProjectsTab());
      await page.evaluate(id => { const c = document.getElementById('pcard-' + id); if (c && !c.classList.contains('expanded')) toggleCard(id); }, JOB.id);
      await sleep(300);
      ok('…drawn again, the card changes nothing on the job', store.puts.length === putsBefore
        && (store.blobs[P.prefix + JOB.id] || {})['field-type'] === 'Football' && await chosen(page) === 'Football');

      // Markup in a name is text.
      await openManage(page);
      await addType(page, '<img src=x onerror="window.__ft=1">Turf & Track');
      await listsSettled(page, P.listsKey);
      await page.evaluate(() => closeModal());
      await sleep(200);
      const marked = await page.evaluate(s => ({ imgs: document.querySelector(s).querySelectorAll('img').length, ran: !!window.__ft,
        text: [...document.querySelector(s).options].map(o => o.textContent).find(t => /Turf & Track/.test(t)) || '' }), sel);
      ok('a name with markup is drawn as text, nothing run', marked.imgs === 0 && !marked.ran && marked.text === '<img src=x onerror="window.__ft=1">Turf & Track',
        JSON.stringify(marked));
      await page.selectOption(sel, '<img src=x onerror="window.__ft=1">Turf & Track');
      await quiet(page);
      await until(() => /Turf & Track/.test((store.blobs[P.prefix + JOB.id] || {})['field-type'] || ''));
      ok('…and is saved on the job exactly as named', (store.blobs[P.prefix + JOB.id] || {})['field-type'] === '<img src=x onerror="window.__ft=1">Turf & Track');
      ok('no page error', o.errors.length === 0, o.errors.join(' | '));
      await o.ctx.close();
    }

    console.log('\n══════════ Turf, a job picked from the one-day list ══════════');
    {
      const o = await openPage(browser, 'turf', ADMIN, clone(BASE_LISTS));
      await o.page.evaluate(id => { getProj(id)['field-type'] = 'Lacrosse'; renderProjectsTab(); }, JOB.id);
      await o.page.evaluate(id => { const c = document.getElementById('pcard-' + id); if (c && !c.classList.contains('expanded')) toggleCard(id); }, JOB.id);
      await sleep(300);
      ok('a type picked yesterday that Field Types does not hold is kept, shown as "(not on the list)"',
        (await options(o.page)).includes('Lacrosse (not on the list)') && await chosen(o.page) === 'Lacrosse', JSON.stringify(await options(o.page)));
      ok('no page error', o.errors.length === 0, o.errors.join(' | '));
      await o.ctx.close();
    }

    console.log('\n══════════ Turf, level 2 ══════════');
    {
      const o = await openPage(browser, 'turf', L2, clone(BASE_LISTS));
      await sleep(800);
      ok('a level 2 page sends nothing to the lists', o.S.posts.length === 0 && o.store.refused.length === 0,
        JSON.stringify({ posts: o.S.posts.length, refused: o.store.refused }));
      ok('…and its card offers the same Field Types', same(await options(o.page), ['— Select —', ...FIELD_TYPES]), JSON.stringify(await options(o.page)));
      ok('the server refuses a level 2 change to Field Types in words',
        /level 3 and admin only/.test(LE.levelRefusal(L2, 'fct_lists', 'field_types', { op: 'add', entry: 'Football' }) || ''));
      ok('no page error', o.errors.length === 0, o.errors.join(' | '));
      await o.ctx.close();
    }

    console.log('\n══════════ Turf, Field Types empty ══════════');
    {
      const o = await openPage(browser, 'turf', ADMIN, { ...clone(BASE_LISTS), field_types: [] });
      await sleep(600);
      ok('the card says there are no field types yet, and nothing is sent', same(await options(o.page), ['— No field types yet —']) && o.S.posts.length === 0,
        JSON.stringify(await options(o.page)));
      ok('no page error', o.errors.length === 0, o.errors.join(' | '));
      await o.ctx.close();
    }

    console.log('\n══════════ Paving, admin ══════════');
    {
      const o = await openPage(browser, 'paving', ADMIN, { ...clone(BASE_LISTS), field_types: ['Tennis Courts'] });
      const { page, S, store, P } = o;
      await sleep(800);
      ok('Paving sends nothing to the lists on load', S.posts.length === 0, JSON.stringify(S.posts));
      ok('the card says Field Type, next to the field area, offering Paving\'s Field Types', await labelOf(page) === 'Field Type'
        && await page.evaluate(s => document.querySelector(s).closest('.info-field').previousElementSibling.querySelector('label').textContent.trim(), sel) === 'Field Sq Yd'
        && same(await options(page), ['— Select —', 'Tennis Courts']), JSON.stringify(await options(page)));
      await openManage(page);
      const tabs = await page.evaluate(() => [...document.querySelectorAll('#modal-tabs .modal-tab-btn')].map(b => b.textContent.trim()));
      ok('Manage Lists has no Project Field Types tab', !tabs.includes('Project Field Types'), JSON.stringify(tabs));
      await addType(page, 'Running Track');
      await listsSettled(page, P.listsKey);
      ok('a type added to Field Types is on the server list', same(S.value.field_types, ['Tennis Courts', 'Running Track']), JSON.stringify(S.value.field_types));
      await page.evaluate(() => closeModal());
      ok('…and offered on the card', same(await options(page), ['— Select —', 'Tennis Courts', 'Running Track']), JSON.stringify(await options(page)));
      await page.selectOption(sel, 'Running Track');
      await quiet(page);
      await until(() => (store.blobs[P.prefix + JOB.id] || {})['field-type'] === 'Running Track');
      ok('picking it saves it on the job', (store.blobs[P.prefix + JOB.id] || {})['field-type'] === 'Running Track');
      ok('no page error', o.errors.length === 0, o.errors.join(' | '));
      await o.ctx.close();
    }

    const swSel = `select[data-scope-of-work-job="${JOB.id}"]`;
    const swOptions = page => page.evaluate(s => [...document.querySelector(s).options].map(o => o.textContent), swSel);
    const swChosen = page => page.evaluate(s => document.querySelector(s).value, swSel);
    async function openScopeTab(page) {
      await page.evaluate(() => openModal());
      await page.click('.modal-tab-btn[data-list="scope_of_work"]');
      await page.waitForSelector('#panel-scope_of_work.active');
    }
    async function addScope(page, name) {
      await page.fill('#new-scope_of_work', name);
      await page.click('#panel-scope_of_work .add-item-row button');
    }
    for (const division of ['turf', 'paving']) {
      console.log(`\n══════════ ${division === 'turf' ? 'Turf' : 'Paving'}, admin: Scope of Work ══════════`);
      const o = await openPage(browser, division, ADMIN, { ...clone(BASE_LISTS), scope_of_work: ['Tear Out & Replace', 'Full Conversion'] });
      const { page, S, store, P } = o;
      await sleep(600);
      ok('nothing is sent to the lists on load', S.posts.length === 0, JSON.stringify(S.posts.map(b => b.ops)));
      const where = await page.evaluate(s => {
        const f = document.querySelector(s).closest('.info-field');
        return { label: f.querySelector('label').textContent.trim(), before: f.previousElementSibling.querySelector('label').textContent.trim() };
      }, swSel);
      ok('the card says Scope of Work, under Field Type', where.label === 'Scope of Work' && where.before === 'Field Type', JSON.stringify(where));
      ok('…and offers "— Select —" and Manage Lists\' Scope of Work, nothing picked yet',
        same(await swOptions(page), ['— Select —', 'Tear Out & Replace', 'Full Conversion']) && await swChosen(page) === '', JSON.stringify(await swOptions(page)));

      await page.selectOption(swSel, 'Tear Out & Replace');
      await quiet(page);
      await until(() => (store.blobs[P.prefix + JOB.id] || {})['scope-of-work'] === 'Tear Out & Replace');
      const saved = store.blobs[P.prefix + JOB.id] || {};
      ok('picking Tear Out & Replace saves it on the job as scope-of-work, not in the free-text scope',
        saved['scope-of-work'] === 'Tear Out & Replace' && !('scope' in saved) && saved['contract-value'] === '2000000.00', JSON.stringify(saved));

      await openScopeTab(page);
      const tabs = await page.evaluate(() => [...document.querySelectorAll('#modal-tabs .modal-tab-btn')].map(b => b.textContent.trim()));
      ok('Manage Lists has a Scope of Work tab beside Field Types', tabs[0] === 'Field Types' && tabs[1] === 'Scope of Work', JSON.stringify(tabs));
      const shown = await page.evaluate(() => [...document.querySelectorAll('#items-scope_of_work input')].map(i => i.value));
      ok('…listing the scopes', same(shown, ['Tear Out & Replace', 'Full Conversion']), JSON.stringify(shown));
      await addScope(page, 'New Build');
      await listsSettled(page, P.listsKey);
      ok('a scope added there is on the server list, as one add', same(S.value.scope_of_work, ['Tear Out & Replace', 'Full Conversion', 'New Build'])
        && S.posts.length === 1 && same(S.posts[0].ops.map(op => [op.op, op.list]), [['add', 'scope_of_work']]), JSON.stringify(S.value.scope_of_work));
      ok('…and offered on the open card at once, Tear Out & Replace still picked',
        (await swOptions(page)).includes('New Build') && await swChosen(page) === 'Tear Out & Replace', JSON.stringify(await swOptions(page)));
      ok('…and not among the Field Types', !(await options(page)).includes('New Build') && same(S.value.field_types, FIELD_TYPES));

      const idx = (await page.evaluate(() => lists.scope_of_work.slice())).indexOf('Tear Out & Replace');
      await page.click(`#items-scope_of_work .remove-item[data-idx="${idx}"]`);
      await page.click('.del-confirm .dc-yes');
      await listsSettled(page, P.listsKey);
      ok('Tear Out & Replace is taken off the list', !S.value.scope_of_work.includes('Tear Out & Replace'), JSON.stringify(S.value.scope_of_work));
      const putsBefore = store.puts.length;
      ok('…the job keeps it, shown as "(not on the list)" and still picked',
        (await swOptions(page)).includes('Tear Out & Replace (not on the list)') && await swChosen(page) === 'Tear Out & Replace', JSON.stringify(await swOptions(page)));
      await page.evaluate(() => closeModal());
      await page.evaluate(() => renderProjectsTab());
      await page.evaluate(id => { const c = document.getElementById('pcard-' + id); if (c && !c.classList.contains('expanded')) toggleCard(id); }, JOB.id);
      await sleep(300);
      ok('…drawn again, the card changes nothing on the job', store.puts.length === putsBefore
        && (store.blobs[P.prefix + JOB.id] || {})['scope-of-work'] === 'Tear Out & Replace' && await swChosen(page) === 'Tear Out & Replace');

      await openScopeTab(page);
      await addScope(page, '<img src=x onerror="window.__sw=1">Mill & Fill');
      await listsSettled(page, P.listsKey);
      await page.evaluate(() => closeModal());
      await sleep(200);
      const marked = await page.evaluate(s => ({ imgs: document.querySelector(s).querySelectorAll('img').length, ran: !!window.__sw,
        text: [...document.querySelector(s).options].map(o => o.textContent).find(t => /Mill & Fill/.test(t)) || '' }), swSel);
      ok('a scope with markup is drawn as text, nothing run', marked.imgs === 0 && !marked.ran
        && marked.text === '<img src=x onerror="window.__sw=1">Mill & Fill', JSON.stringify(marked));
      ok('no page error', o.errors.length === 0, o.errors.join(' | '));
      await o.ctx.close();
    }

    console.log('\n══════════ Turf, level 2: Scope of Work ══════════');
    {
      const o = await openPage(browser, 'turf', L2, { ...clone(BASE_LISTS), scope_of_work: ['Full Conversion'] });
      await sleep(600);
      ok('a level 2 page sends nothing to the lists, and its card offers the same scopes', o.S.posts.length === 0
        && same(await swOptions(o.page), ['— Select —', 'Full Conversion']), JSON.stringify(await swOptions(o.page)));
      ok('the server refuses a level 2 change to Scope of Work in words',
        /level 3 and admin only/.test(LE.levelRefusal(L2, 'fct_lists', 'scope_of_work', { op: 'add', entry: 'New Build' }) || ''));
      ok('no page error', o.errors.length === 0, o.errors.join(' | '));
      await o.ctx.close();
    }

    console.log('\n══════════ Turf, a lists record from before Scope of Work ══════════');
    {
      const o = await openPage(browser, 'turf', ADMIN, clone(BASE_LISTS));
      await sleep(600);
      ok('the card says there are no scopes of work yet, and nothing is sent', same(await swOptions(o.page), ['— No scopes of work yet —'])
        && o.S.posts.length === 0, JSON.stringify(await swOptions(o.page)));
      await openScopeTab(o.page);
      await addScope(o.page, 'Full Conversion');
      await listsSettled(o.page, o.P.listsKey);
      ok('the first scope added makes the list', same(o.S.value.scope_of_work, ['Full Conversion']), JSON.stringify(o.S.value));
      ok('no page error', o.errors.length === 0, o.errors.join(' | '));
      await o.ctx.close();
    }

    // ── Who changes the two boxes (Q38): level 2 and up ──
    const PICKED = { 'field-type': 'Soccer', 'scope-of-work': 'Full Conversion' };
    const SCOPES = ['Tear Out & Replace', 'Full Conversion'];
    const look = (page, s) => page.evaluate(s => {
      const el = document.querySelector(s);
      const wdl = [...document.querySelectorAll('.info-field')].find(f => (f.querySelector('label') || {}).textContent === 'Working Days Logged');
      const ro = wdl && wdl.querySelector('input');
      const cs = el ? getComputedStyle(el) : null, rs = ro ? getComputedStyle(ro) : null;
      return { disabled: el ? el.disabled : null, value: el ? el.value : null, color: cs && cs.color, cursor: cs && cs.cursor,
        roColor: rs && rs.color, roCursor: rs && rs.cursor, roDisabled: ro ? ro.disabled : null };
    }, s);
    let uid = 40;
    for (const division of ['turf', 'paving']) {
      const P = PAGES[division];
      for (const level of ['level1', 'level2', 'level3']) {
        const name = `${division === 'turf' ? 'Turf' : 'Paving'}, ${level.replace('level', 'level ')}`;
        console.log(`\n══════════ ${name}: who changes the Field Type and Scope of Work ══════════`);
        const o = await openPage(browser, division, AT(uid++, division, level), { ...clone(BASE_LISTS), scope_of_work: SCOPES.slice() }, PICKED);
        const { page, store } = o;
        await sleep(600);
        await quiet(page);
        const job = () => store.blobs[P.prefix + JOB.id] || {};
        const putsBefore = store.puts.length;
        if (level === 'level1') {
          for (const [s, key, other] of [[sel, 'field-type', 'Football'], [swSel, 'scope-of-work', 'Tear Out & Replace']]) {
            const l = await look(page, s);
            ok(`${key}: read-only, showing the job's ${PICKED[key]} (before: open)`, l.disabled === true && l.value === PICKED[key], JSON.stringify(l));
            ok(`${key}: drawn as the card's other read-only box, Working Days Logged`, l.roDisabled === true && l.color === l.roColor && l.cursor === l.roCursor,
              JSON.stringify(l));
            // A change forced on it (the box enabled by hand), then the handler called outright.
            await page.evaluate(([s, v]) => { const el = document.querySelector(s); el.disabled = false; el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); }, [s, other]);
            await page.evaluate(([id, k, v]) => updateProjectField(id, k, v), [JOB.id, key, other]);
            await quiet(page);
            await sleep(500);
            const copy = await page.evaluate(([id, k]) => getProj(id)[k], [JOB.id, key]);
            ok(`${key}: a change forced on it sends no save, and the page's copy keeps ${PICKED[key]} (before: saved)`, store.puts.length === putsBefore
              && job()[key] === PICKED[key] && copy === PICKED[key], JSON.stringify({ puts: store.puts.length - putsBefore, stored: job()[key], copy }));
          }
          // The rest of the card is level 1's as before (a wider question, not this change).
          await page.evaluate(id => updateProjectField(id, 'notes', 'level 1 note'), JOB.id);
          await quiet(page);
          await until(() => job().notes === 'level 1 note');
          ok('the card\'s other boxes still save at level 1 (as before), and the two boxes are as they were (before: the forced picks saved)', job().notes === 'level 1 note'
            && job()['field-type'] === PICKED['field-type'] && job()['scope-of-work'] === PICKED['scope-of-work'], JSON.stringify(job()));
        } else {
          for (const [s, key, other] of [[sel, 'field-type', 'Football'], [swSel, 'scope-of-work', 'Tear Out & Replace']]) {
            const l = await look(page, s);
            ok(`(guard) ${key}: open, showing the job's ${PICKED[key]}`, l.disabled === false && l.value === PICKED[key], JSON.stringify(l));
            await page.selectOption(s, other);
            await quiet(page);
            await until(() => job()[key] === other);
            ok(`(guard) ${key}: ${other} picked is saved on the job`, job()[key] === other, JSON.stringify(job()));
          }
        }
        ok('no page error', o.errors.length === 0, o.errors.join(' | '));
        await o.ctx.close();
      }
    }
  } catch (err) {
    failed++;
    console.log('  ✗ threw: ' + (err && err.stack || err));
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
