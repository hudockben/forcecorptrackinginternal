#!/usr/bin/env node
'use strict';
/**
 * A deleted job stays deleted.
 *
 * Run: node scripts/test-deleted-job-stays-deleted.js
 *
 * Each division page still holds the single list every job was kept in before
 * jobs were stored one record apiece (fct_projects, fct_paving_projects,
 * fct_kiewit_projects). Nothing ever deletes it. Every load of the jobs — at
 * boot, and from the minute poll once the job index has changed, which a
 * delete does — ran a recovery pass over it, and any job on it and not on the
 * page was put back: its old copy saved over the null a delete leaves, the
 * index written with it again, and the Daily Tracking rows that old copy
 * carried posted again. So a job old enough to be on that list could not be
 * deleted. It was back within a minute on the deleting tab's own next poll,
 * and on everyone else's, with no bid and only the cost its old copy carried.
 * The same pass also saved that old copy over a job's own, newer record when
 * the job had only dropped off the index.
 *
 * So this boots each page in a real DOM over a scripted server that keeps the
 * job records and the Daily Tracking rows as the real one does: a delete
 * stores null under the job's key; a batch read hands that null back and
 * leaves out keys with no record; the key listing names deleted keys too
 * (their value is JSON null, which is not SQL NULL); a POST of rows inserts
 * those not there; a delete by job takes all of the job's rows.
 */

const fs   = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = (...p) => path.resolve(__dirname, '..', ...p);

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '\n      ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600) : ''}`); }
}
const settle = (ms = 500) => new Promise(res => setTimeout(res, ms));
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

const PAGES = [
  { file: 'tracker.html',         division: 'turf',   pre: 'fct_' },
  { file: 'paving.html',          division: 'paving', pre: 'fct_paving_' },
  { file: 'kiewit-pinetree.html', division: 'kiewit', pre: 'fct_kiewit_' },
];
const ROLES = { turf: 'admin', paving: 'admin', kiewit: 'admin' };
const PM   = { userId: 1, username: 'pm',   name: 'Pat Manager', companyCode: 'XCO', role: 'admin', isPlatformAdmin: false, divisionRoles: ROLES, allowedDivisions: Object.keys(ROLES) };
const PEER = { userId: 2, username: 'peer', name: 'Bo Colleague', companyCode: 'XCO', role: 'admin', isPlatformAdmin: false, divisionRoles: ROLES, allowedDivisions: Object.keys(ROLES) };

const row = (id, date, cost) => ({ id, date, employee: 'Joe', cost_code: 'Turf', sub_code: 'Install',
  labor_hours: '8', rate: '40', quantity: '100', material_cost: String(cost) });

/**
 * One company's stored data for `page`:
 *   p1 Penn Cambria — a current job, on the old list too;
 *   p2 Union HS     — the job to delete, on the old list with two of its rows;
 *   plus whatever `extra` adds. Rows: p1 r1; p2 old1, old2 (moved off the old
 *   list long ago) and new3 (entered since).
 */
function companyStore(page, extra = {}) {
  const data = {
    [`${page.pre}project_p1`]: { id: 'p1', 'project-name': 'Penn Cambria', 'job-number': '26119', status: 'In Progress', bidItems: [] },
    [`${page.pre}project_p2`]: { id: 'p2', 'project-name': 'Union HS', 'job-number': '2481', status: 'Complete',
      bidItems: [{ id: 'b1', cost_code: 'Turf', sub_code: 'Install', unit: 'SF', quantity: '100', unit_cost: '188.75' }] },
    [`${page.pre}projects_index`]: { ids: ['p1', 'p2'], _ts: 1000 },
    // The old single list, as the migration left it: older copies, rows embedded.
    [`${page.pre}projects`]: [
      { id: 'p1', 'project-name': 'Penn Cambria', 'job-number': '26119', status: 'Awarded', bidItems: [], dailyRows: [] },
      { id: 'p2', 'project-name': 'Union HS', 'job-number': '2481', status: 'Complete', bidItems: [],
        dailyRows: [row('old1', '2025-05-01', 6000), row('old2', '2025-05-02', 6500)] },
    ],
  };
  const rows = [
    { row_id: 'r1',   project_id: 'p1', division: page.division, row: row('r1', '2026-11-20', 900) },
    { row_id: 'old1', project_id: 'p2', division: page.division, row: row('old1', '2025-05-01', 6000) },
    { row_id: 'old2', project_id: 'p2', division: page.division, row: row('old2', '2025-05-02', 6500) },
    { row_id: 'new3', project_id: 'p2', division: page.division, row: row('new3', '2025-08-14', 1200) },
  ];
  Object.assign(data, extra);
  return { data, rows };
}

/** A scripted server over one company's store `S` ({ data, rows }). */
function server(page, S) {
  const toClient = r => Object.assign(clone(r.row), { id: r.row_id, _projectId: r.project_id });
  const insert = (projectId, rw) => {
    const id = String(rw.id);
    if (!S.rows.some(r => r.row_id === id)) S.rows.push({ row_id: id, project_id: projectId, division: page.division, row: clone(rw) });
  };
  return (call, u) => {
    const p = u.pathname, m = call.method, q = u.searchParams;
    if (p === '/api/data/_batch') {
      const values = {};
      (q.get('keys') || '').split(',').forEach(k => { if (k in S.data) values[k] = clone(S.data[k]); });
      return { status: 200, body: { values } };
    }
    if (p === '/api/data/_keys') {
      // As the real query: `value IS NOT NULL` keeps a deleted job's key, whose
      // value is JSON null, not SQL NULL.
      const prefix = q.get('prefix') || '';
      const ids = Object.keys(S.data).filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length)).filter(id => /^[a-zA-Z0-9_-]+$/.test(id));
      return { status: 200, body: { prefix, ids } };
    }
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      if (m === 'GET') return { status: 200, body: { value: key in S.data ? clone(S.data[key]) : null, updated_at: null } };
      if (m === 'PUT') { S.data[key] = call.body && 'value' in call.body ? clone(call.body.value) : null; return { status: 200, body: { ok: true } }; }
      return { status: 200, body: { ok: true } };
    }
    if (p === '/api/daily-rows') {
      const div = q.get('division') || page.division;
      if (m === 'GET') {
        if (Number(q.get('offset') || 0) > 0) return { status: 200, body: { rows: [], hasMore: false } };
        const since = q.get('since'), pid = q.get('projectId');
        const rows = S.rows.filter(r => r.division === div && (!since || r.row.date >= since) && (!pid || r.project_id === pid));
        return { status: 200, body: { rows: rows.map(toClient), hasMore: false } };
      }
      if (m === 'POST') {
        const b = call.body || {};
        (Array.isArray(b.rows) ? b.rows : (b.row ? [b.row] : [])).forEach(rw => insert(b.projectId, rw));
        return { status: 200, body: { ok: true } };
      }
      if (m === 'PUT') {
        const b = call.body || {};
        if (b.row) { S.rows = S.rows.filter(r => r.row_id !== String(b.row.id)); insert(b.projectId, b.row); }
        return { status: 200, body: { ok: true } };
      }
      if (m === 'DELETE') {
        if (q.get('projectId')) S.rows = S.rows.filter(r => !(r.project_id === q.get('projectId') && r.division === div));
        else if (q.get('id')) S.rows = S.rows.filter(r => r.row_id !== q.get('id'));
        return { status: 200, body: { ok: true } };
      }
    }
    if (p === '/api/projects' && m === 'DELETE') {
      S.rows = S.rows.filter(r => r.project_id !== q.get('id'));
      return { status: 200, body: { ok: true } };
    }
    if ((p === '/api/documents' || p === '/api/procurement') && m === 'DELETE') return { status: 200, body: { ok: true } };
    if (p === '/api/purchase-orders' && m === 'GET') return { status: 200, body: { purchaseOrders: [], updatedAt: null } };
    return null;
  };
}

/** Boot `page.file` signed in as `user`, the browser holding `storage`. Every call is recorded. */
function boot(page, user, storage, route) {
  const calls = [];
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => {
    if (/Not implemented: navigation/i.test(e.message || '')) return;
    errors.push(e.message);
  });
  const EMPTY = { ok: true, value: null, user: null, employees: [], jobs: [], entries: [], rows: [], groups: [] };
  const dom = new JSDOM(fs.readFileSync(root(page.file), 'utf8'), {
    runScripts: 'dangerously',
    url: 'https://datawatch.app/' + page.file,
    virtualConsole: vc,
    beforeParse(w) {
      Object.entries(storage || {}).forEach(([k, v]) => w.localStorage.setItem(k, v));
      w.localStorage.setItem('fct_token', 'tok-' + user.username);
      w.localStorage.setItem('fct_user', JSON.stringify(user));
      w.localStorage.setItem('fct_division', page.division);
      w.fetch = async (url, init) => {
        const call = { url: String(url), method: (init && init.method) || 'GET', body: null };
        try { call.body = init && init.body ? JSON.parse(init.body) : null; } catch { call.body = init.body; }
        calls.push(call);
        const u = new URL(call.url, 'https://datawatch.app');
        let res = await Promise.resolve(route(call, u));
        if (!res) res = { status: 200, body: EMPTY };
        const status = res.status || 200;
        return { ok: status >= 200 && status < 300, status, json: async () => clone(res.body), text: async () => JSON.stringify(res.body) };
      };
      w.matchMedia = w.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
      w.scrollTo = () => {};
      w.alert = () => {}; w.confirm = () => true; w.prompt = () => null;
      w.HTMLCanvasElement.prototype.getContext = () => null;
      // A tab in view, so coming back to it runs the polls (visibilitychange).
      Object.defineProperty(w.document, 'visibilityState', { configurable: true, get: () => 'visible' });
      Object.defineProperty(w.document, 'hidden', { configurable: true, get: () => false });
    },
  });
  const w = dom.window;
  return {
    w, calls, errors,
    ids: () => w.eval('projectsList.map(p => p.id)'),
    kept: () => {
      const out = {};
      for (let i = 0; i < w.localStorage.length; i++) {
        const k = w.localStorage.key(i);
        if (!['fct_token', 'fct_user', 'fct_division'].includes(k)) out[k] = w.localStorage.getItem(k);
      }
      return out;
    },
    since: n => calls.slice(n),
    /** The jobs poll, as coming back to the tab runs it. */
    poll: async () => { w.document.dispatchEvent(new w.Event('visibilitychange')); await settle(700); },
  };
}

/** Delete `id` through the page's own dialog, typing the job's name. */
async function deleteJob(b, id, name) {
  b.w.eval(`deleteProject(${JSON.stringify(id)})`);
  const inp = b.w.document.getElementById('dp-input');
  if (!inp) return false;
  inp.value = name;
  inp.dispatchEvent(new b.w.Event('input'));
  b.w.document.getElementById('dp-confirm').click();
  await settle(600);
  return true;
}

/** Wait for the page's backfill of rows older than 90 days. */
async function backfilled(b) {
  await b.w.eval('_drBackfillDone');
  await settle(150);
}
const rowIdsOn = (b, id) => b.w.eval(`(getProj(${JSON.stringify(id)}) ? getProj(${JSON.stringify(id)}).dailyRows : []).map(r => String(r.id)).sort()`);

/** Delete one Daily Tracking row as the ✕ beside it does, once confirmed. */
function deleteRow(b, projId, rowId) {
  b.w.eval(`(() => {
    const p = getProj(${JSON.stringify(projId)});
    const at = p.dailyRows.findIndex(r => String(r.id) === ${JSON.stringify(rowId)});
    if (at < 0) throw new Error('no row ' + ${JSON.stringify(rowId)});
    p.dailyRows.splice(at, 1);
    _poRowDelete(${JSON.stringify(rowId)});
  })()`);
}

const pathOf = c => new URL(c.url, 'https://datawatch.app').pathname;
const jobWrites = (calls, page, id) => calls.filter(c => c.method === 'PUT' && pathOf(c) === `/api/data/${page.pre}project_${id}`
  && c.body && c.body.value && typeof c.body.value === 'object');
const rowPostsFor = (calls, id) => calls.filter(c => c.method === 'POST' && pathOf(c) === '/api/daily-rows' && c.body && c.body.projectId === id);
const rowsOf = (S, id) => S.rows.filter(r => r.project_id === id).map(r => r.row_id).sort();
const indexIds = (S, page) => ((S.data[`${page.pre}projects_index`] || {}).ids || []).slice();

/** That `id` is gone everywhere: off the page, null on the server, off the index, no rows. */
function assertGone(label, b, S, page, id, sinceCall) {
  const sent = b.since(sinceCall);
  assert(`${label}: the job is not on the page`, !b.ids().includes(id), b.ids());
  assert(`${label}: its record is still deleted (null) on the server`, S.data[`${page.pre}project_${id}`] === null, S.data[`${page.pre}project_${id}`]);
  assert(`${label}:   and no save of it was sent`, jobWrites(sent, page, id).length === 0, jobWrites(sent, page, id).map(c => c.body.value['project-name']));
  assert(`${label}: the job index does not list it`, !indexIds(S, page).includes(id), indexIds(S, page));
  assert(`${label}: none of its Daily Tracking rows came back`, rowsOf(S, id).length === 0, rowsOf(S, id));
  assert(`${label}:   and none was posted`, rowPostsFor(sent, id).length === 0, rowPostsFor(sent, id).map(c => JSON.stringify(c.body.rows || c.body.row).slice(0, 120)));
}

(async () => {
  console.log('A deleted job stays deleted.');

  // ── 1. A job on the old list is deleted, and the page is opened again ─────
  for (const page of PAGES) {
    console.log(`\n[${page.file}: Union HS, a job on the old list, is deleted; then the page is opened again]`);
    const S = companyStore(page);
    const d = boot(page, PM, {}, server(page, S));
    await settle(900);
    assert('boots without an error', d.errors.length === 0, d.errors[0]);
    // Its rows are all older than the first read's 90 days: they come with
    // the backfill of older rows, two seconds after boot.
    await backfilled(d);
    assert('Union HS is listed with its three rows', d.ids().includes('p2') && JSON.stringify(rowIdsOn(d, 'p2')) === '["new3","old1","old2"]',
      { ids: d.ids(), rows: rowIdsOn(d, 'p2') });
    assert('the dialog opens and deletes it', await deleteJob(d, 'p2', 'Union HS'));
    assertGone('right after the delete', d, S, page, 'p2', 0);
    const kept = d.kept();
    d.w.close();

    // The PM opens the page again, on the same browser.
    const again = boot(page, PM, kept, server(page, S));
    await settle(900);
    assert('the page opens again without an error', again.errors.length === 0, again.errors[0]);
    assertGone('opened again', again, S, page, 'p2', 0);
    assert('Penn Cambria is still listed', again.ids().includes('p1'), again.ids());
    again.w.close();

    // A colleague opens it on another browser.
    const peer = boot(page, PEER, {}, server(page, S));
    await settle(900);
    assertGone('a colleague opens it', peer, S, page, 'p2', 0);
    peer.w.close();
  }

  // ── 2. The deleting tab's own next poll, and a colleague's open tab ──────
  for (const page of PAGES) {
    console.log(`\n[${page.file}: the minute poll after the delete, on the deleting tab and on a colleague's open tab]`);
    const S = companyStore(page);
    const d = boot(page, PM, {}, server(page, S));
    const peer = boot(page, PEER, {}, server(page, S));
    await settle(900);
    // Both tabs have been open a while: each poll has run once already.
    await d.poll();
    await peer.poll();
    assert('the colleague\'s tab lists Union HS before the delete', peer.ids().includes('p2'), peer.ids());
    const mark = d.calls.length, peerMark = peer.calls.length;
    assert('the dialog opens and deletes it', await deleteJob(d, 'p2', 'Union HS'));
    await d.poll();
    assertGone('the deleting tab\'s next poll', d, S, page, 'p2', mark);
    await peer.poll();
    assertGone('the colleague\'s next poll', peer, S, page, 'p2', peerMark);
    // And the tab that deleted it reads the colleague's poll's index, if any.
    await d.poll();
    assertGone('a poll after that', d, S, page, 'p2', mark);
    d.w.close();
    peer.w.close();
  }

  // ── 3. What the recovery pass is for still works ──────────────────────────
  for (const page of PAGES) {
    console.log(`\n[${page.file}: a job only on the old list, never stored on its own, is still recovered]`);
    const S = companyStore(page);
    S.data[`${page.pre}projects`].push({ id: 'p9', 'project-name': 'Windber Fields', status: '', bidItems: [],
      dailyRows: [row('w1', '2025-04-11', 20238)] });
    const d = boot(page, PM, {}, server(page, S));
    await settle(900);
    assert('boots without an error', d.errors.length === 0, d.errors[0]);
    assert('the job is listed', d.ids().includes('p9'), d.ids());
    assert('  its record is saved', S.data[`${page.pre}project_p9`] && S.data[`${page.pre}project_p9`]['project-name'] === 'Windber Fields', S.data[`${page.pre}project_p9`]);
    assert('  the index lists it', indexIds(S, page).includes('p9'), indexIds(S, page));
    assert('  its rows are moved to Daily Tracking', JSON.stringify(rowsOf(S, 'p9')) === '["w1"]', rowsOf(S, 'p9'));
    // Deleted once, it stays deleted.
    assert('the dialog opens and deletes it', await deleteJob(d, 'p9', 'Windber Fields'));
    const kept = d.kept();
    d.w.close();
    const again = boot(page, PM, kept, server(page, S));
    await settle(900);
    assertGone('then deleted, and the page opened again', again, S, page, 'p9', 0);
    again.w.close();
  }

  // ── 4. A job that dropped off the index keeps its own, newer record ──────
  for (const page of PAGES) {
    console.log(`\n[${page.file}: a job off the index whose own record is stored comes back as that record, not the old copy]`);
    const S = companyStore(page);
    S.data[`${page.pre}project_p3`] = { id: 'p3', 'project-name': 'Westmont', 'job-number': '26201', status: 'In Progress',
      bidItems: [{ id: 'w-b1', cost_code: 'Turf', sub_code: 'Install', unit: 'SF', quantity: '5000', unit_cost: '7.5' }] };
    S.data[`${page.pre}projects`].push({ id: 'p3', 'project-name': 'Westmont (old)', status: 'Bidding', bidItems: [], dailyRows: [] });
    const d = boot(page, PM, {}, server(page, S));
    await settle(900);
    assert('boots without an error', d.errors.length === 0, d.errors[0]);
    const p3 = d.ids().includes('p3') ? d.w.eval("JSON.parse(JSON.stringify(getProj('p3')))") : null;
    assert('the job is listed again', !!p3, d.ids());
    assert('  as its own record: name, status and bid line', p3 && p3['project-name'] === 'Westmont' && p3.status === 'In Progress' && (p3.bidItems || []).length === 1,
      p3 && { name: p3['project-name'], status: p3.status, bid: (p3.bidItems || []).length });
    const stored = S.data[`${page.pre}project_p3`];
    assert('  and its record on the server is not replaced by the old copy', stored && stored['project-name'] === 'Westmont' && (stored.bidItems || []).length === 1,
      stored && { name: stored['project-name'], bid: (stored.bidItems || []).length });
    assert('  the index lists it again', indexIds(S, page).includes('p3'), indexIds(S, page));
    d.w.close();
  }

  // ── 5. A row deleted from a job finished before the last 90 days ─────────
  // Every row of such a job is older than the first read of the rows. A pass
  // took the job for one with no rows, filled them from the old list and
  // posted them again: a row deleted from it was back on the next load.
  for (const page of PAGES) {
    console.log(`\n[${page.file}: a 2025 row deleted from Union HS, then the page opened again]`);
    const S = companyStore(page);
    const d = boot(page, PM, {}, server(page, S));
    await settle(900);
    await backfilled(d);
    assert('Union HS has its three rows', JSON.stringify(rowIdsOn(d, 'p2')) === '["new3","old1","old2"]', rowIdsOn(d, 'p2'));
    deleteRow(d, 'p2', 'old1');
    await settle(500);
    assert('the row is deleted on the server', JSON.stringify(rowsOf(S, 'p2')) === '["new3","old2"]', rowsOf(S, 'p2'));
    const kept = d.kept();
    d.w.close();
    const again = boot(page, PM, kept, server(page, S));
    await settle(900);
    await backfilled(again);
    assert('opened again, the job has the two rows left', JSON.stringify(rowIdsOn(again, 'p2')) === '["new3","old2"]', rowIdsOn(again, 'p2'));
    assert('  the deleted row is not back on the server', JSON.stringify(rowsOf(S, 'p2')) === '["new3","old2"]', rowsOf(S, 'p2'));
    assert('  and no row was posted', again.calls.filter(c => c.method === 'POST' && pathOf(c) === '/api/daily-rows').length === 0,
      again.calls.filter(c => c.method === 'POST' && pathOf(c) === '/api/daily-rows').map(c => JSON.stringify(c.body).slice(0, 120)));
    assert('  nor the job\'s record saved', jobWrites(again.calls, page, 'p2').length === 0, jobWrites(again.calls, page, 'p2').length);
    // ↻ Reload on its Daily Tracking reads the job's rows again: the same two.
    await again.w.eval("reloadDailyRows('p2')");
    await settle(300);
    assert('↻ Reload shows the same two rows', JSON.stringify(rowIdsOn(again, 'p2')) === '["new3","old2"]', rowIdsOn(again, 'p2'));
    again.w.close();
  }

  // ── 6. ↻ Reload on a job whose rows were all deleted ─────────────────────
  for (const page of PAGES) {
    console.log(`\n[${page.file}: every row of Union HS deleted, then ↻ Reload]`);
    const S = companyStore(page);
    const d = boot(page, PM, {}, server(page, S));
    await settle(900);
    await backfilled(d);
    ['old1', 'old2', 'new3'].forEach(id => deleteRow(d, 'p2', id));
    await settle(500);
    assert('its rows are deleted on the server', rowsOf(S, 'p2').length === 0, rowsOf(S, 'p2'));
    const mark = d.calls.length;
    await d.w.eval("reloadDailyRows('p2')");
    await settle(400);
    assert('↻ Reload shows no rows', rowIdsOn(d, 'p2').length === 0, rowIdsOn(d, 'p2'));
    assert('  none is back on the server', rowsOf(S, 'p2').length === 0, rowsOf(S, 'p2'));
    assert('  and none was posted', rowPostsFor(d.since(mark), 'p2').length === 0, rowPostsFor(d.since(mark), 'p2').map(c => JSON.stringify(c.body).slice(0, 120)));
    d.w.close();
  }

  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(err => { console.error(err); process.exit(1); });
