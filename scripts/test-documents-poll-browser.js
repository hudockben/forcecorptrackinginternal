#!/usr/bin/env node
'use strict';
/**
 * A job page's Documents tab shows a file filed in another browser without
 * a reload (docs8 F3, documents.js): while the tab is on screen and the page
 * is visible, it asks once a minute for the job's counts and fingerprint
 * (GET /api/documents?costCodeCounts=1, answered since before this change),
 * and reads the job again through refreshIfShowing when the fingerprint has
 * moved, waiting while a dialog of the tab is open or the cursor is in one of
 * its boxes.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db with test in its name> \
 *      PW_CHROMIUM=/opt/pw-browsers/chromium node scripts/test-documents-poll-browser.js
 *      The database must have auth-schema.sql and neon-schema.sql applied.
 *      This file makes and removes its own company (DOCPOLL). SHOTS=<folder>
 *      saves pictures (stand-in data, with a banner that says so).
 *
 * In Chromium, end to end: tracker.html (the Turf job page) and documents.js
 * against the real api/documents.js and api/document-upload-url.js over a
 * local Postgres test database; the object store is in memory. The page's
 * clock is Playwright's (page.clock): time runs as usual and a minute is
 * jumped over with fastForward, so the test does not wait a real minute.
 * Another login's upload goes through the same three requests a second
 * browser's Documents tab sends (ticket, bytes, register).
 *
 * What it holds the tab to:
 *   T(F)1   a file filed by another login shows in the Documents tab that is
 *           on screen within the minute, with no reload, in the folder that
 *           was open; and the same for the General / Non-Job area;
 *   T(F)5   with a dialog of the tab open, or the cursor in its search box,
 *           the tab is not redrawn; it draws once the dialog closes or the
 *           cursor leaves;
 *   steady  once current, each minute asks one small counts request and
 *           never reads the job's listing again;
 *   left    a tab that is not on screen (another tab of the page chosen),
 *           and a page that is hidden, ask nothing; coming back to the page
 *           after a minute asks at once; coming back to the tab reads it;
 *   T(F)6   the redraw keeps the reader's place: a job with 40 cost-code
 *           folders and 40 files in Photos, scrolled to the bottom of both
 *           the folder rail and the listing with the keyboard on a file
 *           link, keeps both scroll positions and the focus when another
 *           login files into another folder of the job;
 *   T(F)7   a press is never lost: with a refresh waiting for the cursor to
 *           leave the search box, pressing a result asks nothing until the
 *           release, and the click opens the preview;
 *   seed    a view-only login (level 1), refused the folder seed on entering
 *           the tab, is not sent it again by the minute check's refresh;
 *   guards  the four job pages are not changed by this (the PO block's
 *           fingerprint, FCT_PAGE_REV '11' (build 11 since an inventory
 *           entry is saved at a time), the Mansio build, documents.js
 *           loaded as before), and documents.js keeps the API they call.
 * All names are invented.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const Module = require('module');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, process.env.CHROME_EXECUTABLE_PATH, '/opt/pw-browsers/chromium']
  .find(p => p && fs.existsSync(p));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  \u2713 ' + l); }
  else { failed++; console.log('  \u2717 ' + l + (d !== undefined && d !== '' ? '  \u2014 ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 8000, step = 100) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(step); }
}

// ── Guards that need no browser or database ────────────────────────────────
function staticGuards() {
  console.log('\n[guards: the job pages and the server are not changed]');
  const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const poBlock = f => {
    const lines = read(f).split('\n');
    const out = [];
    let on = false;
    for (const l of lines) {
      if (/\/\* ── Daily Tracking → Purchase Orders/.test(l)) on = true;
      if (on) out.push(l);
      if (on && /function _subCodeOpts\(po\) \{/.test(l)) break;
    }
    return crypto.createHash('md5').update(out.join('\n') + '\n').digest('hex').slice(0, 8);
  };
  for (const f of ['tracker.html', 'paving.html', 'kiewit-pinetree.html']) {
    ok(`${f}: the purchase-order block is byte for byte as before (e4d15558)`, poBlock(f) === 'e4d15558', poBlock(f));
  }
  for (const f of ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html']) {
    ok(`${f}: FCT_PAGE_REV is '11'`, /FCT_PAGE_REV\s*=\s*'11'/.test(read(f)));
    ok(`${f}: loads documents.js unversioned, as before`, /<script src="documents\.js" defer><\/script>/.test(read(f)));
  }
  let mansio = '';
  try { mansio = execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-kiewit-mansio.js'), '--check'], { cwd: ROOT, encoding: 'utf8' }); }
  catch (e) { mansio = 'failed: ' + (e.stdout || '') + (e.stderr || ''); }
  ok('kiewit-mansio.html is as its build makes it (build-kiewit-mansio --check)', !/failed|out of date/i.test(mansio), mansio.trim());
  const docsJs = read('documents.js');
  ok('documents.js keeps the API the pages call (refreshIfShowing, openTrash, refreshPoCounts, refreshCostCodeCounts)',
    ['refreshIfShowing,', 'openTrash,', 'refreshPoCounts,', 'refreshCostCodeCounts,'].every(k => docsJs.includes('\n    ' + k)));
  // The minute check's own section (from its heading to the public API).
  const at = docsJs.indexOf('// \u2500\u2500 A file filed in another browser');
  const check = at < 0 ? '' : docsJs.slice(at, docsJs.indexOf('// \u2500\u2500 Public API', at));
  ok('the minute check is a named constant of one minute', /const SHOWING_CHECK_MS = 60 \* 1000;/.test(check));
  ok('it asks the counts call that already carries the fingerprint, never a new parameter',
    /refreshCostCodeCounts\(projectId, \{ fresh: true \}\)/.test(check) && !/changedSince/.test(docsJs));
  ok('it reads the job again only through refreshIfShowing (which waits while busy), and never reloads the page',
    /await refreshIfShowing\(cfg\.division, /.test(check) && !/location\.|loadDocuments\(|render\(\)/.test(check));
}

(async () => {
  staticGuards();
  if (!CHROME) { console.log('\nno Chromium on this box: the browser checks are skipped'); return finish(); }
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('\nplaywright not installed: the browser checks are skipped'); return finish(); }
  const { Pool } = require('pg');
  const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_docs_poll_test';
  const dbName = (URL_.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

  process.env.JWT_SECRET = 'documents-poll-secret';
  process.env.DATABASE_URL = 'postgresql://stub/neondb';
  delete process.env.ANTHROPIC_API_KEY;
  process.env.S3_ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
  process.env.S3_BUCKET = 'fct-test';
  process.env.S3_ACCESS_KEY_ID = 'test';
  process.env.S3_SECRET_ACCESS_KEY = 'test';
  delete process.env.S3_MAX_UPLOAD_BYTES;

  const pool = new Pool({ connectionString: URL_, max: 8 });
  const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
  const makeSql = () => async (strings, ...values) => {
    if (typeof strings === 'string') return pool.query(strings, values[0] || []).then(r => r.rows);
    let text = '';
    strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    return pool.query(text, values).then(r => r.rows);
  };
  const origLoad = Module._load;
  Module._load = function (request) {
    if (request === '@neondatabase/serverless') return { neon: () => makeSql() };
    return origLoad.apply(this, arguments);
  };
  // The object store, in memory (the server's HEAD and GET; the page never
  // reaches it here: the other login's upload is made in this process).
  const S3 = new Map();
  const s3Key = url => new URL(String(url)).pathname.split('/').slice(2).map(s => decodeURIComponent(s)).join('/');
  const s3Res = (status, headers, body) => {
    const h = Object.assign({}, headers || {});
    return { ok: status >= 200 && status < 300, status,
      headers: { get: k => (h[String(k).toLowerCase()] == null ? null : String(h[String(k).toLowerCase()])) },
      text: async () => (body == null ? '' : String(body)),
      arrayBuffer: async () => (Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''))) };
  };
  global.fetch = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    const key = s3Key(url);
    const o = S3.get(key);
    if (method === 'HEAD') return o ? s3Res(200, { 'content-length': o.length }) : s3Res(404);
    if (method === 'GET') return o ? s3Res(200, { 'content-length': o.length }, o) : s3Res(404, {}, 'NoSuchKey');
    if (method === 'DELETE') { S3.delete(key); return s3Res(204); }
    return s3Res(400);
  };

  const jwt = require('jsonwebtoken');
  const handler = rel => require(path.join(ROOT, rel));
  const HANDLERS = {
    '/api/documents': handler('api/documents.js'),
    '/api/document-upload-url': handler('api/document-upload-url.js'),
    '/api/purchase-orders': handler('api/purchase-orders.js'),
    '/api/po-catalog': handler('api/po-catalog.js'),
    '/api/daily-rows': handler('api/daily-rows.js'),
  };

  // ── The company (invented) ────────────────────────────────────────────────
  const CO = 'DOCPOLL';
  const PEOPLE = {
    'demo.l2': { roles: { turf: 'level2' } },
    'demo.admin': { roles: { turf: 'admin' } },
    'demo.l1': { roles: { turf: 'level1' } },
  };
  const IDS = {}, TOKENS = {};
  async function cleanUp() {
    await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
    await q('DELETE FROM document_links WHERE document_id IN (SELECT id FROM project_documents WHERE company_code = $1)', [CO]);
    await q('DELETE FROM document_audit_log WHERE company_code = $1', [CO]).catch(() => {});
    await q('DELETE FROM project_documents WHERE company_code = $1', [CO]);
    await q('DELETE FROM project_folders WHERE company_code = $1', [CO]);
    await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]).catch(() => {});
    await q('DELETE FROM users WHERE company_code = $1', [CO]);
    await q('DELETE FROM companies WHERE code = $1', [CO]);
  }
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Fields Co', '{turf}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
      VALUES ($1, $2, 'x', 'level1', $3, false) RETURNING id`, [username, CO, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, companyCode: CO, role: 'level1', divisionRoles: p.roles }, process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['mp', 'nf', 'lp']);
  await blob('fct_project_mp', { id: 'mp', 'project-name': 'Sample Job 1001 Maple Park Fields', 'job-number': '10-001',
    bidItems: [{ cost_code: '02-200', sub_code: '', description: 'Stone Base' }] });
  await blob('fct_project_nf', { id: 'nf', 'project-name': 'Sample Job 1002 North Field', 'job-number': '10-002', bidItems: [] });
  // A long job: 40 cost codes, so 40 more folders in the rail (T(F)6).
  const LONG_CODES = Array.from({ length: 40 }, (_, i) => String(10 + i) + '-100');
  await blob('fct_project_lp', { id: 'lp', 'project-name': 'Sample Job 1003 Long Park', 'job-number': '10-003',
    bidItems: LONG_CODES.map(c => ({ cost_code: c, sub_code: '', description: 'Sample item ' + c })) });

  // ── The server: the repository's pages, the handlers in this process ──────
  const calls = [];
  function fakeRes() {
    return { statusCode: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; },
      status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  }
  async function callApi(method, url, body, as) {
    const u = new URL(url, 'http://x');
    const res = fakeRes();
    await HANDLERS[u.pathname]({ method, url, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
      headers: { authorization: 'Bearer ' + TOKENS[as] } }, res);
    return res;
  }
  // Another login files a file, by the three requests a Documents tab sends.
  async function fileAs(as, { projectId, folderName, filename }) {
    const scope = projectId ? '&projectId=' + projectId : '';
    const list = await callApi('GET', '/api/documents?division=turf' + scope, null, as);
    const folder = (list.body.folders || []).find(f => f.name === folderName);
    if (!folder) throw new Error('no folder ' + folderName + ' in ' + JSON.stringify((list.body.folders || []).map(f => f.name)));
    const bytes = Buffer.concat([Buffer.from('%PDF-1.4\n% stand-in ' + filename + '\n'), Buffer.alloc(2048, 0x30), Buffer.from('\n%%EOF')]);
    const t = await callApi('POST', '/api/document-upload-url?division=turf', { filename, sizeBytes: bytes.length, projectId: projectId || null }, as);
    if (t.statusCode !== 200) throw new Error('ticket: ' + t.statusCode + ' ' + JSON.stringify(t.body));
    S3.set(t.body.storageKey, bytes);
    const r = await callApi('POST', '/api/documents?division=turf' + scope, {
      documentId: t.body.documentId, filename, storageKey: t.body.storageKey, sizeBytes: bytes.length, folderId: folder.id }, as);
    if (r.statusCode !== 200 && r.statusCode !== 201) throw new Error('register: ' + r.statusCode + ' ' + JSON.stringify(r.body));
    return r.body;
  }
  async function dataApi(req, u, p, send) {
    const key = decodeURIComponent(p.slice('/api/data/'.length));
    const read = async k => (await q('SELECT value, updated_at FROM app_data WHERE key = $1', [CO + ':' + k]))[0] || null;
    if (key === '_batch') {
      const values = {};
      for (const k of String(u.searchParams.get('keys') || '').split(',').filter(Boolean)) { const r = await read(k); if (r) values[k] = r.value; }
      return send(200, { values });
    }
    if (key === '_keys') { const idx = await read('fct_projects_index'); return send(200, { ids: idx && Array.isArray(idx.value) ? idx.value : [] }); }
    if (req.method === 'GET') { const r = await read(key); return send(200, { value: r ? r.value : null, updatedAt: r ? r.updated_at : null }); }
    return send(200, { ok: true, updatedAt: new Date().toISOString() });
  }
  const readBody = req => new Promise(r => { let s = ''; req.on('data', d => { s += d; }); req.on('end', () => r(s)); req.on('error', () => r(s)); });
  const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p.startsWith('/api/')) {
      let body = {};
      if (req.method !== 'GET' && req.method !== 'HEAD') { const raw = await readBody(req); try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; } }
      const call = { method: req.method, path: p, query: Object.fromEntries(u.searchParams), status: null };
      calls.push(call);
      const send = (code, o) => { call.status = code; res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      const h = HANDLERS[p];
      if (!h && p.startsWith('/api/data/')) return dataApi(req, u, p, send);
      if (!h) return send(200, {});
      const vreq = { method: req.method, url: req.url, query: call.query, body, headers: req.headers };
      res.status = c => { res.statusCode = c; return res; };
      res.json = o => { call.status = res.statusCode; if (!res.headersSent) res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); return res; };
      try { await h(vreq, res); } catch (e) { if (!res.headersSent) { res.statusCode = 500; res.end('{"error":"threw"}'); } }
      if (call.status == null) call.status = res.statusCode;
      if (!res.writableEnded) res.end();
      return;
    }
    const f = path.join(ROOT, decodeURIComponent(p === '/' ? '/index.html' : p));
    if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(f));
  });
  const base = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

  // The folders exist before anyone opens the tab (a level 2's first open seeds them).
  await callApi('PUT', '/api/documents?division=turf&projectId=mp', { costCodes: [{ code: '02-200', label: 'Stone Base' }] }, 'demo.l2');
  await callApi('PUT', '/api/documents?division=turf', { costCodes: [] }, 'demo.l2');
  await callApi('PUT', '/api/documents?division=turf&projectId=lp', { costCodes: LONG_CODES.map(c => ({ code: c, label: 'Sample item ' + c })) }, 'demo.l2');

  const launch = { headless: true, executablePath: CHROME };
  if (process.env.CHROME_SINGLE_PROCESS === '1') launch.args = ['--single-process'];
  const browser = await chromium.launch(launch);
  const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const EXPECTED = /Failed to load resource: the server responded with a status of (400|403|404|409|429|503)/;

  // The counts requests documents.js makes, and the listing reads of the job.
  const countsAsked = since => calls.slice(since).filter(c => c.path === '/api/documents' && c.method === 'GET' && c.query.costCodeCounts);
  const listingsRead = since => calls.slice(since).filter(c => c.path === '/api/documents' && c.method === 'GET'
    && !c.query.costCodeCounts && !c.query.poCounts && !c.query.procurementCounts && !c.query.poLineCounts && !c.query.trash);
  // The folder seeds documents.js sends (PUT /api/documents).
  const seedsSent = since => calls.slice(since).filter(c => c.path === '/api/documents' && c.method === 'PUT');

  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const tr = await ctx.newPage();
    tr.setDefaultTimeout(15000);
    tr.errors = [];
    tr.on('pageerror', e => tr.errors.push('pageerror: ' + e.message));
    tr.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) tr.errors.push('console: ' + m.text()); });
    tr.on('dialog', d => d.dismiss().catch(() => {}));
    await tr.clock.install();
    await tr.addInitScript(({ token, u }) => {
      localStorage.setItem('fct_token', token);
      localStorage.setItem('fct_user', JSON.stringify(u));
      localStorage.setItem('fct_division', 'turf');
      localStorage.setItem('fct_mathis_scope_hint', 'done');
      sessionStorage.setItem('fct_mathis_nudge_turf', '1');
    }, { token: TOKENS['demo.l2'], u: { id: IDS['demo.l2'], username: 'demo.l2', name: 'Demo L2', role: 'level2', companyCode: CO,
      divisionRoles: PEOPLE['demo.l2'].roles, allowedDivisions: ['turf'] } });
    await tr.goto(base + '/tracker.html');
    await tr.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.some(p => p.id === 'mp') && !!window.FCTDocuments, null, { timeout: 45000 });
    await sleep(500);
    await tr.evaluate(() => { window.__stillHere = 'yes'; docsProjectId = 'mp'; });
    await tr.click('.tab-btn[data-tab="docs"]');
    const photos = tr.locator('#fctdoc-tree [data-folder]', { hasText: 'Photos' }).first();
    await photos.waitFor({ timeout: 15000 });
    await photos.click();
    await tr.waitForFunction(() => /Nothing filed here yet/.test((document.getElementById('fctdoc-main') || {}).textContent || ''), null, { timeout: 8000 });
    const listed = () => tr.evaluate(() => [...document.querySelectorAll('#fctdoc-main [data-doc] [data-open]')].map(a => a.textContent));
    const minute = async () => { await tr.clock.fastForward(61000); };

    // ── T(F)1 ──
    console.log('\n[T(F)1: a file filed by another login shows within the minute, with no reload]');
    await fileAs('demo.admin', { projectId: 'mp', folderName: 'Photos', filename: 'sample-site-photo.pdf' });
    await sleep(1500);
    ok('(setup) filed elsewhere: not on screen yet, before the minute is up', (await listed()).length === 0, await listed());
    let mark = calls.length;
    await minute();
    const shown = await until(async () => (await listed()).includes('sample-site-photo.pdf'), 8000);
    ok('within the minute, the open Documents tab shows the file filed by another login', shown, await listed());
    ok('  with no reload of the page', (await tr.evaluate(() => window.__stillHere)) === 'yes');
    ok('  and the folder that was open is still open', await tr.evaluate(() => /Photos/.test((document.getElementById('fctdoc-main') || {}).textContent || '')));
    ok('  it asked the counts call (with the job), then read the job once', countsAsked(mark).some(c => c.query.projectId === 'mp')
      && listingsRead(mark).filter(c => c.query.projectId === 'mp').length === 1, { counts: countsAsked(mark).map(c => c.query), listings: listingsRead(mark).map(c => c.query) });
    if (SHOTS) await tr.screenshot({ path: path.join(SHOTS, 'docs-poll-shown.png') });

    // ── steady ──
    console.log('\n[steady: once current, a minute asks only the counts]');
    mark = calls.length;
    await minute();
    await until(async () => countsAsked(mark).length >= 1, 6000);
    await sleep(800);
    ok('the next minute asks one counts request and reads no listing', countsAsked(mark).length === 1 && listingsRead(mark).length === 0,
      { counts: countsAsked(mark).length, listings: listingsRead(mark).map(c => c.query) });

    // ── T(F)5 ──
    console.log('\n[T(F)5: the busy rule]');
    await fileAs('demo.admin', { projectId: 'mp', folderName: 'Photos', filename: 'sample-gate-sketch.pdf' });
    await tr.locator('#fctdoc-newfolder').click();
    await tr.waitForSelector('[data-fctdoc-modal]', { timeout: 5000 });
    mark = calls.length;
    await minute();
    await until(async () => countsAsked(mark).length >= 1, 6000);
    await sleep(1500);
    ok('with a dialog of the tab open, the tab is not redrawn under it', (await listed()).length === 1
      && await tr.evaluate(() => document.querySelectorAll('[data-fctdoc-modal]').length === 1), await listed());
    ok('  and it was the check that found the file (a counts request went out)', countsAsked(mark).length >= 1);
    await tr.keyboard.press('Escape');
    const drawn = await until(async () => (await listed()).includes('sample-gate-sketch.pdf'), 8000);
    ok('  the tab draws the file once the dialog is closed, with no reload', drawn && (await tr.evaluate(() => window.__stillHere)) === 'yes', await listed());

    await fileAs('demo.admin', { projectId: 'mp', folderName: 'Photos', filename: 'sample-fence-plan.pdf' });
    await tr.locator('#fctdoc-search').click();
    await tr.keyboard.type('zz');
    await tr.keyboard.press('Backspace');
    await tr.keyboard.press('Backspace');
    mark = calls.length;
    await minute();
    await until(async () => countsAsked(mark).length >= 1, 6000);
    await sleep(1500);
    const held = await tr.evaluate(() => ({ focus: document.activeElement && document.activeElement.id,
      n: document.querySelectorAll('#fctdoc-main [data-doc]').length }));
    ok('with the cursor in the tab\'s search box, the tab is not redrawn under it', held.focus === 'fctdoc-search' && held.n === 2, held);
    await tr.evaluate(() => document.activeElement && document.activeElement.blur());
    const drawn2 = await until(async () => (await listed()).includes('sample-fence-plan.pdf'), 8000);
    ok('  and draws the file once the cursor leaves', drawn2, await listed());

    // ── left: another tab of the page, then the page hidden ──
    console.log('\n[left: a tab not on screen, and a hidden page, ask nothing]');
    const other = await tr.evaluate(() => {
      const b = [...document.querySelectorAll('.tab-btn[data-tab]')].find(x => x.dataset.tab !== 'docs' && x.offsetParent !== null);
      return b ? b.dataset.tab : null;
    });
    await tr.click(`.tab-btn[data-tab="${other}"]`);
    await sleep(500);
    await fileAs('demo.admin', { projectId: 'mp', folderName: 'Photos', filename: 'sample-drain-detail.pdf' });
    mark = calls.length;
    await minute();
    await sleep(1200);
    await minute();
    await sleep(1200);
    ok(`with another tab of the page chosen (${other}), the Documents tab asks nothing`, countsAsked(mark).length === 0 && listingsRead(mark).length === 0,
      { counts: countsAsked(mark).map(c => c.query), listings: listingsRead(mark).map(c => c.query) });
    await tr.click('.tab-btn[data-tab="docs"]');
    await photosAgain();
    const back = await until(async () => (await listed()).includes('sample-drain-detail.pdf'), 8000);
    ok('  coming back to the tab reads the job, the file there', back, await listed());

    await fileAs('demo.admin', { projectId: 'mp', folderName: 'Photos', filename: 'sample-bench-layout.pdf' });
    await tr.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    mark = calls.length;
    await minute();
    await sleep(1200);
    await minute();
    await sleep(1200);
    ok('with the page hidden, nothing is asked', countsAsked(mark).length === 0, countsAsked(mark).map(c => c.query));
    mark = calls.length;
    await tr.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const asked = await until(async () => countsAsked(mark).length >= 1, 6000);
    ok('  shown again after more than a minute, it asks at once', asked, countsAsked(mark).length);
    const shown3 = await until(async () => (await listed()).includes('sample-bench-layout.pdf'), 8000);
    ok('  and shows the file filed meanwhile', shown3, await listed());

    // ── T(F)1 for the General / Non-Job area ──
    console.log('\n[T(F)1: the General / Non-Job area]');
    await tr.evaluate(() => { docsProjectId = null; renderDocsTab(); });
    const general = tr.locator('#fctdoc-tree [data-folder]').first();
    await general.waitFor({ timeout: 15000 });
    const firstFolder = await general.evaluate(el => el.textContent.trim());
    await general.click();
    await sleep(500);
    const gFolder = (await callApi('GET', '/api/documents?division=turf', null, 'demo.admin')).body.folders.find(f => firstFolder.includes(f.name));
    await fileAs('demo.admin', { projectId: null, folderName: gFolder.name, filename: 'sample-yard-map.pdf' });
    await sleep(800);
    ok('(setup) not shown before the minute', !(await listed()).includes('sample-yard-map.pdf'), await listed());
    mark = calls.length;
    await minute();
    const gShown = await until(async () => (await listed()).includes('sample-yard-map.pdf'), 8000);
    ok('the General / Non-Job area shows a file filed there by another login within the minute', gShown, await listed());
    ok('  it asked the General counts (no job in the request)', countsAsked(mark).some(c => c.query.projectId === undefined), countsAsked(mark).map(c => c.query));
    ok('  with no reload of the page', (await tr.evaluate(() => window.__stillHere)) === 'yes');

    // ── T(F)6: the reader keeps their place ──
    console.log('\n[T(F)6: a redraw for a file filed elsewhere keeps the reader\'s place]');
    for (let i = 1; i <= 40; i++) {
      await fileAs('demo.admin', { projectId: 'lp', folderName: 'Photos', filename: `sample-photo-${String(i).padStart(2, '0')}.pdf` });
    }
    await tr.evaluate(() => { docsProjectId = 'lp'; renderDocsTab(); });
    await photosAgain();
    await tr.waitForFunction(() => document.querySelectorAll('#fctdoc-main [data-doc]').length >= 40, null, { timeout: 8000 });
    await sleep(300);
    const placeNow = () => tr.evaluate(() => {
      const m = document.getElementById('fctdoc-main'), t = document.getElementById('fctdoc-tree');
      const a = document.activeElement;
      return { main: m.scrollTop, tree: t.scrollTop, focus: a ? a.tagName : '', focusText: a ? a.textContent.trim().slice(0, 40) : '',
        photos: /Photos/.test(m.textContent), n: document.querySelectorAll('#fctdoc-main [data-doc]').length };
    });
    await tr.evaluate(() => {
      const m = document.getElementById('fctdoc-main'), t = document.getElementById('fctdoc-tree');
      m.scrollTop = m.scrollHeight; t.scrollTop = t.scrollHeight;
      const links = [...document.querySelectorAll('#fctdoc-main [data-doc] [data-open]')];
      links[links.length - 1].focus();
    });
    const placeBefore = await placeNow();
    ok('(setup) the listing and the folder rail are both scrolled down, the keyboard on the last file link',
      placeBefore.main > 100 && placeBefore.tree > 100 && placeBefore.focus === 'A', placeBefore);
    const lpFolders = (await callApi('GET', '/api/documents?division=turf&projectId=lp', null, 'demo.admin')).body.folders;
    const elsewhere = lpFolders.find(f => f.kind === 'fixed' && f.name !== 'Photos' && !/purchase/i.test(f.name));
    await fileAs('demo.admin', { projectId: 'lp', folderName: elsewhere.name, filename: 'sample-elsewhere.pdf' });
    mark = calls.length;
    await minute();
    await until(async () => listingsRead(mark).some(c => c.status != null), 8000);
    await sleep(1200);
    const placeAfter = await placeNow();
    ok('(setup) the minute check read the job again (the tab was redrawn)', listingsRead(mark).filter(c => c.query.projectId === 'lp').length === 1,
      listingsRead(mark).map(c => c.query));
    ok('the open folder is still open', placeAfter.photos && placeAfter.n >= 40, placeAfter);
    ok('  the listing keeps its scroll position', Math.abs(placeAfter.main - placeBefore.main) <= 5, { before: placeBefore.main, after: placeAfter.main });
    ok('  the folder rail keeps its scroll position', Math.abs(placeAfter.tree - placeBefore.tree) <= 5, { before: placeBefore.tree, after: placeAfter.tree });
    ok('  the keyboard focus stays on the same file link', placeAfter.focus === 'A' && placeAfter.focusText === placeBefore.focusText,
      { before: placeBefore.focusText, after: placeAfter });

    // ── T(F)7: a press is never lost to a waiting refresh ──
    console.log('\n[T(F)7: with a refresh waiting, a press on a search result is not lost]');
    await tr.fill('#fctdoc-search', 'sample-photo-07');
    await tr.waitForFunction(() => document.querySelectorAll('#fctdoc-main [data-open]').length === 1, null, { timeout: 8000 });
    await tr.focus('#fctdoc-search');
    await fileAs('demo.admin', { projectId: 'lp', folderName: elsewhere.name, filename: 'sample-press-race.pdf' });
    mark = calls.length;
    await minute();
    await until(async () => countsAsked(mark).some(c => c.status != null), 8000);
    await sleep(800);
    ok('(setup) the check found the change and waits for the cursor to leave the box', listingsRead(mark).length === 0
      && (await tr.evaluate(() => document.activeElement && document.activeElement.id)) === 'fctdoc-search', listingsRead(mark).map(c => c.query));
    const hit = await tr.locator('#fctdoc-main [data-open]').first().boundingBox();
    mark = calls.length;
    await tr.mouse.move(hit.x + 5, hit.y + hit.height / 2);
    await tr.mouse.down();
    // Held until a refresh started by the press would have landed (old code), or 2 s.
    await until(async () => listingsRead(mark).some(c => c.status != null), 2000);
    await sleep(300);
    const duringPress = listingsRead(mark).length + seedsSent(mark).length;
    await tr.mouse.up();
    const opened = await until(async () => tr.evaluate(() => Boolean(document.querySelector('[data-fctdoc-modal]'))), 5000);
    ok('while the button is held, the tab asks nothing and is not redrawn', duringPress === 0, { listings: listingsRead(mark).map(c => c.query), seeds: seedsSent(mark).length });
    ok('  the click lands: the result\'s preview opens', opened);
    await tr.keyboard.press('Escape');
    const caughtUp = await until(async () => listingsRead(mark).some(c => c.status != null && c.query.projectId === 'lp'), 8000);
    ok('  the waiting refresh runs once the preview is closed', caughtUp, listingsRead(mark).map(c => c.query));
    await tr.fill('#fctdoc-search', '');
    await tr.evaluate(() => document.activeElement && document.activeElement.blur());

    ok('tracker.html: no script errors', tr.errors.length === 0, tr.errors);
    await ctx.close();

    // ── seed: a view-only login is not sent a refused seed again ──
    console.log('\n[seed: a view-only login, refused the folder seed, is not sent it again by the check]');
    {
      const vctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
      const v = await vctx.newPage();
      v.setDefaultTimeout(15000);
      v.errors = [];
      v.on('pageerror', e => v.errors.push('pageerror: ' + e.message));
      v.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) v.errors.push('console: ' + m.text()); });
      v.on('dialog', d => d.dismiss().catch(() => {}));
      await v.clock.install();
      await v.addInitScript(({ token, u }) => {
        localStorage.setItem('fct_token', token);
        localStorage.setItem('fct_user', JSON.stringify(u));
        localStorage.setItem('fct_division', 'turf');
        localStorage.setItem('fct_mathis_scope_hint', 'done');
        sessionStorage.setItem('fct_mathis_nudge_turf', '1');
      }, { token: TOKENS['demo.l1'], u: { id: IDS['demo.l1'], username: 'demo.l1', name: 'Demo L1', role: 'level1', companyCode: CO,
        divisionRoles: PEOPLE['demo.l1'].roles, allowedDivisions: ['turf'] } });
      await v.goto(base + '/tracker.html');
      await v.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.some(p => p.id === 'mp') && !!window.FCTDocuments, null, { timeout: 45000 });
      await sleep(500);
      await v.evaluate(() => { docsProjectId = 'mp'; });
      mark = calls.length;
      await v.click('.tab-btn[data-tab="docs"]');
      const vph = v.locator('#fctdoc-tree [data-folder]', { hasText: 'Photos' }).first();
      await vph.waitFor({ timeout: 15000 });
      await vph.click();
      await sleep(300);
      ok('(setup) entering the tab sends the folder seed, and the server refuses a level 1 (403)',
        seedsSent(mark).length >= 1 && seedsSent(mark).every(c => c.status === 403), seedsSent(mark).map(c => c.status));
      await fileAs('demo.admin', { projectId: 'mp', folderName: 'Photos', filename: 'sample-for-level-one.pdf' });
      mark = calls.length;
      await v.clock.fastForward(61000);
      const vShown = await until(async () => (await v.evaluate(() => [...document.querySelectorAll('#fctdoc-main [data-doc] [data-open]')].map(a => a.textContent)))
        .includes('sample-for-level-one.pdf'), 8000);
      ok('a level 1\'s open tab shows a file filed elsewhere within the minute', vShown);
      ok('  and the check\'s refresh sends no folder seed (the server refused it on entry)', seedsSent(mark).length === 0, seedsSent(mark).map(c => c.status));
      ok('tracker.html (level 1): no script errors', v.errors.length === 0, v.errors);
      await vctx.close();
    }

    async function photosAgain() {
      const ph = tr.locator('#fctdoc-tree [data-folder]', { hasText: 'Photos' }).first();
      await ph.waitFor({ timeout: 15000 });
      await ph.click();
      await sleep(300);
    }
  } finally {
    await browser.close();
    server.close();
    await cleanUp().catch(() => {});
    await pool.end();
  }
  finish();
})().catch(e => { console.error(e); process.exit(1); });

function finish() {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
