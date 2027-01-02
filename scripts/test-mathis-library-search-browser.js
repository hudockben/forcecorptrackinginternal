#!/usr/bin/env node
'use strict';
/**
 * The library drawer's search box and Rename (m15), in Chromium, end to end:
 * the page (mathis.html) and the widget (mathis.js) against the real library
 * handler (api/ai/mathis-library.js) over the real Neon driver, its HTTP hop
 * bridged to a local Postgres test database. Nothing leaves this machine; no
 * AI is called (ANTHROPIC_API_KEY is removed).
 *
 * What it holds the drawer to:
 *   - the box: labelled, its placeholder, a × to clear it; one character
 *     asks nothing; typing settles (one request for a word typed letter by
 *     letter); a newer search stops the older, whose answer is never drawn;
 *   - the results in sections (Folders, Files, Inside files), each row the
 *     drawer's own with its actions and where it is ("in Jobs 2026 ›
 *     Receipts", "at the top"); the passage that matched as plain text with
 *     its page or sheet; nothing this login may not read; the way back and
 *     the upload controls step aside; a polite live line with the count;
 *   - searching, nothing found, failed (Try again), more than shown;
 *   - a folder opened from a result clears the search; the folder of a file
 *     result is a way there, the focus on the file;
 *   - Escape in the box, or its ×, goes back to the folder that was open,
 *     the focus in the box;
 *   - Rename on a file, in a folder and from a result (Enter saves, Escape
 *     closes, an empty name is refused, the endpoint's refusal in the row);
 *     a folder renamed, a file moved, deleted, attached from a result, the
 *     results read again after each;
 *   - back in the box after an action on a result, every key typed stays in
 *     the box (the focus held for the results read again never takes it);
 *     the library read again during the typing wait still searches the
 *     words in the box;
 *   - a plan set being sent stays in view over results (progress, Stop, how
 *     it was filed, its polite line);
 *   - no box before the first read says there is a library, none for a 403;
 *   - an old widget (m14, no library.search or rename): no box, no Rename;
 *   - a phone, 360 px wide: no sideways scroll, 40 px to tap.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db with test in its name> \
 *      PW_CHROMIUM=/opt/pw-browsers/chromium node scripts/test-mathis-library-search-browser.js
 *      The database must have auth-schema.sql and neon-schema.sql applied.
 *      This file makes and removes its own company (LSW).
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);

delete process.env.ANTHROPIC_API_KEY;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-library-search';
process.env.DATABASE_URL = 'postgres://lsw:test@ep-lsw-test.us-east-2.aws.neon.tech/neondb';

const OUT = { log: console.log, error: console.error, info: console.info, warn: console.warn };
let passed = 0, failed = 0;
function ok(label, cond, detail) {
  if (cond) { passed++; OUT.log('  \u2713 ' + label); }
  else { failed++; OUT.log('  \u2717 ' + label + (detail !== undefined ? '  \u2014 ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const LOGS = [];
async function captured(fn) {
  const keep = (...a) => LOGS.push(a.map(x => (typeof x === 'string' ? x : (x && x.message) || String(x))).join(' '));
  console.info = keep; console.error = keep; console.warn = keep;
  try { return await fn(); } finally { console.info = OUT.info; console.error = OUT.error; console.warn = OUT.warn; }
}

let handler, realNeon, Pool, jwt;
try {
  handler = require(root('api/ai/mathis-library.js'));
  realNeon = require('@neondatabase/serverless');
  ({ Pool } = require('pg'));
  jwt = require('jsonwebtoken');
} catch (err) {
  OUT.log('  \u2717 the library and its drivers load  \u2014 ' + (err && err.message));
  OUT.log('\n0 passed, 1 failed');
  process.exit(1);
}

// The widget as it was before the search box (m14): what a page cached
// before this change would still be running against.
let OLD_WIDGET = null;
try { OLD_WIDGET = execFileSync('git', ['-C', ROOT, 'show', '3394bb4:mathis.js'], { maxBuffer: 16 * 1048576 }); } catch { OLD_WIDGET = null; }

// ── The server the page talks to ────────────────────────────────────────────
const GATE = { fn: null, held: [] };
const INJECT = { fn: null };
const SERVE = { oldWidget: false };
const CALLS = [];
const releaseAll = () => { const h = GATE.held.splice(0); GATE.fn = null; h.forEach(f => f()); };
const searches = () => CALLS.filter(c => c.method === 'GET' && Object.prototype.hasOwnProperty.call(c.query, 'q'));

function mkRes() {
  const res = { statusCode: 200, body: undefined, raw: null, headers: {} };
  res.setHeader = (k, v) => { res.headers[String(k).toLowerCase()] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = b => { if (b != null) res.raw = Buffer.isBuffer(b) ? b : Buffer.from(String(b)); return res; };
  return res;
}
async function callHandler(method, query, body, auth) {
  const res = mkRes();
  await captured(() => handler({ method, headers: { authorization: auth || '' }, query, body }, res));
  const payload = res.raw != null ? res.raw : Buffer.from(JSON.stringify(res.body === undefined ? null : res.body));
  return { status: res.statusCode, body: res.body, payload };
}
const readRaw = req => new Promise(r => { const ch = []; req.on('data', c => ch.push(c)); req.on('end', () => r(Buffer.concat(ch))); req.on('error', () => r(Buffer.alloc(0))); });

function startServer() {
  const file = (res, body, type) => {
    if (body == null) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body);
  };
  const src = f => { try { return fs.readFileSync(root(f)); } catch { return null; } };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p === '/api/ai/mathis-library') {
      const raw = await readRaw(req);
      const query = Object.fromEntries(u.searchParams.entries());
      let body;
      if (raw.length) { try { body = JSON.parse(raw.toString('utf8')); } catch { body = raw.toString('utf8'); } }
      const call = { method: req.method, query, body: body && typeof body === 'object' ? body : {}, at: Date.now() };
      CALLS.push(call);
      if (GATE.fn && GATE.fn(call)) await new Promise(r => GATE.held.push(r));
      const inj = INJECT.fn ? INJECT.fn(call) : null;
      if (inj && inj.status) {
        call.status = inj.status;
        res.writeHead(inj.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(inj.body));
        return;
      }
      const out = await callHandler(req.method, query, body, String(req.headers.authorization || ''));
      call.status = out.status;
      call.answer = out.body;
      if (res.destroyed || req.socket.destroyed) return;
      res.writeHead(out.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(out.payload);
      return;
    }
    if (p === '/api/ai/mathis-module') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      const sp = u.searchParams;
      if (sp.get('catalog')) return res.end(JSON.stringify({ fieldOnly: false, divisions: [{ division: 'turf', name: 'Turf', level: 'level3', means: 'stand-in', narrows: true }], datasets: [] }));
      if (sp.get('pulse')) return res.end(JSON.stringify({ asOf: new Date().toISOString(), divisions: [] }));
      return res.end(JSON.stringify({ threads: [] }));
    }
    if (p === '/mathis.html') return file(res, src('mathis.html'), 'text/html; charset=utf-8');
    if (p === '/mathis.js') return file(res, SERVE.oldWidget ? OLD_WIDGET : src('mathis.js'), 'text/javascript; charset=utf-8');
    if (p === '/folder-upload.js') return file(res, src('folder-upload.js'), 'text/javascript; charset=utf-8');
    if (p === '/plan-upload.js') return file(res, src('plan-upload.js'), 'text/javascript; charset=utf-8');
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, base: 'http://127.0.0.1:' + server.address().port })));
}

(async () => {
  const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_lib_search_test';
  const dbName = (URL_.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { OUT.log('playwright not installed \u2014 skipping'); process.exit(0); }
  const pool = new Pool({ connectionString: URL_, max: 8 });
  const q = (text, values) => pool.query(text, values).then(r => r.rows);
  const RAW = { rowMode: 'array', types: { getTypeParser: () => v => v } };
  const CO = 'LSW';

  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const batch = JSON.parse(init.body);
    const shape = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
    if (Array.isArray(batch.queries)) {
      const tx = await pool.connect();
      let out, st = 200;
      try {
        await tx.query('BEGIN');
        const results = [];
        for (const x of batch.queries) results.push(shape(await tx.query({ text: x.query, values: x.params, ...RAW })));
        await tx.query('COMMIT');
        out = JSON.stringify({ results });
      } catch (e) { await tx.query('ROLLBACK').catch(() => {}); st = 400; out = JSON.stringify({ message: e.message, code: e.code }); }
      finally { tx.release(); }
      return new Response(out, { status: st, headers: { 'Content-Type': 'application/json' } });
    }
    let body, status = 200;
    try { body = JSON.stringify(shape(await pool.query({ text: batch.query, values: batch.params, ...RAW }))); }
    catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };

  const have = await q(`SELECT to_regclass('mathis_library_docs') AS d, to_regclass('mathis_library_folders') AS f, to_regclass('mathis_plan_sets') AS p`);
  if (!have[0].d || !have[0].f || !have[0].p) throw new Error('the database has no library tables: apply auth-schema.sql and neon-schema.sql first');

  async function clearCompany() {
    await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
    await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [CO]);
    await q('DELETE FROM users WHERE company_code = $1', [CO]);
    await q('DELETE FROM companies WHERE code = $1', [CO]);
  }
  await clearCompany();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Search Page Co', '{turf,paving}')", [CO]);
  const mkUser = async (username, dr, role) => {
    const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
      VALUES ($1, $2, 'x', $3, $4, false) RETURNING id`, [username, CO, role, JSON.stringify(dr)]);
    const id = Number(r[0].id);
    return { id, username, token: jwt.sign({ userId: id, username, companyCode: CO }, process.env.JWT_SECRET) };
  };
  const OWN = await mkUser('sample.owner', { turf: 'level3' }, 'level3');
  const OTHER = await mkUser('sample.other', { turf: 'level3' }, 'level3');

  // ── The library (invented) ──────────────────────────────────────────────
  const putFolder = async o => Number((await q(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
      VALUES ($1, $2, $3, 'sample owner', $4, $5, $6, $7) RETURNING id`,
    [CO, o.parent == null ? null : o.parent, o.owner || OWN.id, o.name, o.visibility || 'company', o.division || null, o.min_level || 'basic']))[0].id);
  let seqTime = Date.parse('2026-11-01T12:00:00Z');
  const putDoc = async o => {
    const kind = o.kind || 'pdf';
    const ct = kind === 'plans' ? 'application/x-plan-set' : kind === 'text' ? 'text/plain' : 'application/pdf';
    seqTime += 60000;
    const id = Number((await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
        content_type, kind, size_bytes, sha256, part_count, status, folder_id, created_at, updated_at)
      VALUES ($1, $2, 'sample owner', $3, $4, $5, $6, $7, $8, $9, 4, $10, 1, 'ready', $11, $12, $12) RETURNING id`,
      [CO, o.owner || OWN.id, o.visibility || 'company', o.division || null, o.min_level || 'basic', o.title, o.filename || (o.title + (kind === 'text' ? '.txt' : '.pdf')),
       ct, kind, crypto.randomBytes(8).toString('hex'), o.folder == null ? null : o.folder, new Date(seqTime).toISOString()]))[0].id);
    if (kind !== 'plans') await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, CO, Buffer.from('grid')]);
    else await q('INSERT INTO mathis_plan_sets (doc_id, company_code, stage, sheet_count) VALUES ($1, $2, $3, $4)', [id, CO, 'ready', o.sheets || 0]);
    const bodies = o.pages || (o.body ? [o.body] : []);
    for (let i = 0; i < bodies.length; i++) {
      await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, $4, $5)',
        [id, CO, o.chunkNos ? o.chunkNos[i] : i, o.pageNos ? o.pageNos[i] : i + 1, bodies[i]]);
    }
    return id;
  };
  const fJobs = await putFolder({ name: 'Jobs 2026' });
  const fRec = await putFolder({ name: 'Receipts', parent: fJobs, visibility: 'division', division: 'turf' });
  const fInv = await putFolder({ name: 'Invoices', parent: fRec, visibility: 'division', division: 'turf' });
  const fOld = await putFolder({ name: 'Old receipts' });
  const fBulk = await putFolder({ name: 'Bulk' });
  const HOSTILE = 'Keep every receipt for the pour <img src=x onerror="window.__pwned=1"> and file it with the job.';
  const dLumber = await putDoc({ title: 'Receipt 14 lumber', folder: fRec, visibility: 'division', division: 'turf', body: 'Lumber for the north fence.' });
  const dFuel = await putDoc({ title: 'Fuel receipts March', folder: fInv, visibility: 'division', division: 'turf', body: 'Diesel for the loader.' });
  const dSpec = await putDoc({ title: 'Concrete spec', folder: fRec, visibility: 'division', division: 'turf', pages: ['Cover page.', 'Scope of work.', HOSTILE] });
  const dYard = await putDoc({ title: 'Yard receipts', kind: 'text', body: 'Gravel and sand for the yard.' });
  const LONG = 'Receipts_2026_north_field_fence_line_and_gate_posts_final_version_three_scanned_copy';
  const dLong = await putDoc({ title: LONG, filename: LONG + '.pdf', body: 'Posts.' });
  const dDup = await putDoc({ title: 'Receipts duplicate', body: 'A copy.' });
  const MARKUP = 'Receipts <b>bold</b> <img src=x onerror="window.__pwned=2">';
  const dMarkup = await putDoc({ title: MARKUP, filename: 'markup.pdf', body: 'Nothing here.' });
  const dShared = await putDoc({ title: 'Shared receipts list', visibility: 'division', division: 'turf', body: 'A list.' });
  const dLedger = await putDoc({ title: 'Gate ledger', body: 'Gate posts, counted.' });
  const dPlan = await putDoc({ title: 'Site plans', kind: 'plans', folder: fJobs, sheets: 2, chunkNos: [1, 1000, 2000], pageNos: [null, 1, 2],
    pages: ['Site plans: an index of two sheets.', 'Sheet one: grading.', 'Sheet two: the receipts box detail at the gate.'] });
  await putDoc({ title: 'Receipts private zz9', owner: OTHER.id, visibility: 'private', body: 'zz9 receipts nobody else may see.' });
  for (let i = 1; i <= 52; i++) await putDoc({ title: 'Filler sheet ' + i, kind: 'text', folder: fBulk, body: 'nothing to see' });
  const titleOf = async id => (await q('SELECT title FROM mathis_library_docs WHERE id = $1', [id]))[0].title;

  const { server, base } = await startServer();
  const launch = { headless: true };
  const exe = process.env.PW_CHROMIUM || process.env.CHROME_EXECUTABLE_PATH;
  if (exe && fs.existsSync(exe)) launch.executablePath = exe;
  if (process.env.CHROME_SINGLE_PROCESS === '1') launch.args = ['--single-process'];
  const browser = await chromium.launch(launch);
  const EXPECTED = /Failed to load resource: (the server responded with a status of (400|403|404|409|500|503)|net::ERR_)/;

  async function open(token, ctxOpts) {
    const ctx = await browser.newContext(ctxOpts || { viewport: { width: 1440, height: 900 } });
    const p = await ctx.newPage();
    p.setDefaultTimeout(15000);
    p.errors = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.on('dialog', d => d.accept().catch(() => {}));
    await p.addInitScript(tok => {
      localStorage.setItem('fct_token', tok);
      localStorage.setItem('fct_user', JSON.stringify({ username: 'sample.owner' }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
    }, token);
    await p.goto(base + '/mathis.html');
    await p.waitForFunction(() => window.Mathis && window.Mathis.library && typeof window.Mathis.library.list === 'function');
    await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(p); // the Library: at the chats column's foot, behind the menu button under 900 px
    await p.waitForFunction(() => document.querySelectorAll('#libList > li').length > 0);
    return p;
  }
  // What the list shows: headings, notes and rows (a row's name, place, passage and buttons).
  const shown = p => p.evaluate(() => Array.from(document.querySelectorAll('#libList > li')).map(li => {
    if (li.classList.contains('lib-sec')) return { h: li.textContent };
    if (li.classList.contains('lib-more')) return { more: li.textContent };
    const name = li.querySelector('.lib-t, .lib-fname');
    const place = li.querySelector(':scope > .lib-place');
    const snip = li.querySelector(':scope > .lib-snip');
    return {
      key: li.dataset.key,
      name: name ? name.textContent : '',
      place: place ? place.textContent : null,
      snip: snip ? snip.textContent : null,
      acts: Array.from(li.querySelectorAll(':scope > .lib-acts > button')).map(b => b.textContent),
    };
  }));
  const rowOf = (rows, key) => rows.find(r => r.key === key) || {};
  const live = p => p.evaluate(() => document.getElementById('libFindLive').textContent);
  const line = p => p.evaluate(() => document.getElementById('libLine').textContent);
  const finding = p => p.evaluate(() => document.getElementById('libDrawer').classList.contains('finding'));
  const here = p => p.evaluate(() => { const h = document.querySelector('#libCrumbs:not([hidden]) .lib-here'); return h ? h.textContent : null; });
  const focusIs = (p, sel) => p.evaluate(s => document.activeElement === document.querySelector(s), sel);
  const focusIn = (p, sel) => p.evaluate(s => { const el = document.querySelector(s); return Boolean(el && el.contains(document.activeElement)); }, sel);
  // The answer to the search for `text` drawn (the list no longer busy, the live line said).
  const settled = (p, text) => p.waitForFunction(t => {
    const L = document.getElementById('libList');
    return L.getAttribute('aria-busy') === 'false' && document.getElementById('libDrawer').classList.contains('finding')
      && document.getElementById('libFindLive').textContent.indexOf('\u201c' + t + '\u201d') >= 0;
  }, text).catch(async err => {
    const st = await p.evaluate(() => ({ busy: document.getElementById('libList').getAttribute('aria-busy'), finding: document.getElementById('libDrawer').classList.contains('finding'),
      live: document.getElementById('libFindLive').textContent, state: document.getElementById('libFindText').textContent, q: document.getElementById('libQ').value,
      open: document.body.classList.contains('library') })).catch(() => null);
    throw new Error('the search for "' + text + '" did not settle: ' + JSON.stringify(st) + ' (asked: ' + JSON.stringify(searches().slice(-4).map(c => [c.query.q, c.status])) + ')');
  });
  async function search(p, text) {
    const n0 = searches().length;
    await p.fill('#libQ', text);
    await settled(p, text);
    return searches().length - n0;
  }
  const openRow = async (p, key) => { await p.click('#libList > li[data-key="' + key + '"] .lib-main'); };
  const act = (p, key, label) => p.click(`#libList > li[data-key="${key}"] > .lib-acts > button:text-is("${label}")`);
  async function part(name, fn) {
    OUT.log('\n' + name);
    try { await fn(); } catch (err) { ok(name + ': ran to the end', false, err && err.stack ? err.stack.split('\n').slice(0, 5).join(' | ') : String(err)); }
  }

  let p = null;
  try {
    await part('The box, typing, and what it finds', async () => {
      p = await open(OWN.token);
      const box = await p.evaluate(() => {
        const f = document.getElementById('libFind');
        const qq = document.getElementById('libQ');
        const lab = document.querySelector('label[for="libQ"]');
        return { shown: !f.hidden && f.getBoundingClientRect().height > 0, role: f.getAttribute('role'), label: lab && lab.textContent,
          ph: qq.placeholder, type: qq.type, x: document.getElementById('libQClear').hidden, xLabel: document.getElementById('libQClear').getAttribute('aria-label'),
          polite: document.getElementById('libFindLive').getAttribute('aria-live') };
      });
      ok('a search box under the drawer\u2019s head, labelled "Search files and folders", with that placeholder',
        box.shown && box.role === 'search' && box.label === 'Search files and folders' && box.ph === 'Search files and folders' && box.type === 'search', box);
      ok('its \u00d7 ("Clear the search") shows only once something is typed; the count is said politely', box.x === true && box.xLabel === 'Clear the search' && box.polite === 'polite', box);
      await openRow(p, 'f:' + fJobs);
      await p.waitForFunction(() => { const h = document.querySelector('#libCrumbs:not([hidden]) .lib-here'); return h && h.textContent === 'Jobs 2026'; });
      const inJobs = await shown(p);
      const n0 = searches().length;
      await p.click('#libQ');
      await p.keyboard.type('r');
      await sleep(500);
      ok('one character asks nothing, and the folder stays', searches().length === n0 && !(await finding(p)) && JSON.stringify(await shown(p)) === JSON.stringify(inJobs));
      ok('\u2026and the \u00d7 shows', await p.evaluate(() => !document.getElementById('libQClear').hidden));
      await p.keyboard.type('eceipts', { delay: 45 });
      await settled(p, 'receipts');
      const asked = searches().slice(n0);
      ok('typed letter by letter: ONE search, once the typing settled, for the whole word', asked.length === 1 && asked[0].query.q === 'receipts', asked.map(c => c.query.q));
      const rows = await shown(p);
      const heads = rows.filter(r => r.h).map(r => r.h);
      const secOf = key => { let s = null; for (const r of rows) { if (r.h) s = r.h.split(' (')[0]; if (r.key === key) return s; } return null; };
      const count = sec => { let s = null, n = 0; for (const r of rows) { if (r.h) s = r.h.split(' (')[0]; else if (r.key && s === sec) n++; } return n; };
      ok('three sections, in order, each heading with how many it shows', heads.length === 3 && heads[0] === 'Folders (' + count('Folders') + ')'
        && heads[1] === 'Files (' + count('Files') + ')' && heads[2] === 'Inside files (' + count('Inside files') + ')', heads);
      ok('Folders: "Receipts" in Jobs 2026, "Old receipts" at the top', secOf('f:' + fRec) === 'Folders' && rowOf(rows, 'f:' + fRec).place === 'in Jobs 2026'
        && secOf('f:' + fOld) === 'Folders' && rowOf(rows, 'f:' + fOld).place === 'at the top', rows.filter(r => r.key && r.key[0] === 'f'));
      ok('Files: by name, each with where it is (from the top) or "at the top"', secOf('d:' + dFuel) === 'Files' && rowOf(rows, 'd:' + dFuel).place === 'in Jobs 2026 \u203a Receipts \u203a Invoices'
        && rowOf(rows, 'd:' + dYard).place === 'at the top' && rowOf(rows, 'd:' + dLong).name === LONG && secOf('d:' + dShared) === 'Files', rows.filter(r => r.key && r.key[0] === 'd'));
      const spec = rowOf(rows, 'd:' + dSpec);
      ok('Inside files: the spec, at page 3, the passage as plain text', secOf('d:' + dSpec) === 'Inside files' && spec.place === 'in Jobs 2026 \u203a Receipts'
        && /^Page 3Keep every receipt for the pour/.test(spec.snip || ''), spec);
      ok('a name holding markup is shown as typed, as text', rowOf(rows, 'd:' + dMarkup).name === MARKUP, rowOf(rows, 'd:' + dMarkup));
      ok('\u2026nothing in the results runs or draws (no tag, no image, no handler)', await p.evaluate(() => !document.querySelector('#libList img, #libList b') && window.__pwned === undefined));
      const plan = rowOf(rows, 'd:' + dPlan);
      ok('a plan set: one result, at its sheet ("Sheet 2")', secOf('d:' + dPlan) === 'Inside files' && /^Sheet 2/.test(plan.snip || '') && plan.place === 'in Jobs 2026'
        && rows.filter(r => r.key === 'd:' + dPlan).length === 1, plan);
      ok('a file found is the drawer\u2019s own row, with its actions (Rename among them, Preview first since m16)', JSON.stringify(rowOf(rows, 'd:' + dFuel).acts) === JSON.stringify(['Preview', 'Download', 'Attach to next question', 'Rename', 'Re-file', 'Move\u2026', 'Delete']), rowOf(rows, 'd:' + dFuel).acts);
      ok('a folder found has its own actions', JSON.stringify(rowOf(rows, 'f:' + fOld).acts) === JSON.stringify(['Rename', 'Who can read', 'Move\u2026', 'Delete']), rowOf(rows, 'f:' + fOld).acts);
      ok('nothing it may not read (another\u2019s private file) anywhere in the drawer', await p.evaluate(() => !document.getElementById('libDrawer').textContent.includes('zz9')));
      const n = rows.filter(r => r.key).length;
      ok('the live line: "' + n + ' results for \u201creceipts\u201d."', (await live(p)) === n + ' results for \u201creceipts\u201d.', await live(p));
      const aside = await p.evaluate(() => ['libCrumbs', 'libUp'].map(id => getComputedStyle(document.getElementById(id)).display));
      ok('while it shows results, the way back and the upload controls step aside', aside.every(x => x === 'none'), aside);
      ok('no Searching line once the answer is in', await p.evaluate(() => document.getElementById('libFindState').hidden));
    });

    await part('Escape and \u00d7: back to the folder that was open, the focus in the box', async () => {
      await p.focus('#libQ');
      await p.keyboard.press('Escape');
      await p.waitForFunction(() => !document.getElementById('libDrawer').classList.contains('finding'));
      ok('Escape: the box empty, the folder (Jobs 2026) back with its way back', (await p.inputValue('#libQ')) === '' && (await here(p)) === 'Jobs 2026'
        && (await shown(p)).some(r => r.key === 'f:' + fRec) && !(await shown(p)).some(r => r.h), await shown(p));
      ok('\u2026the focus in the box, the \u00d7 hidden, the live line cleared', (await focusIs(p, '#libQ')) && await p.evaluate(() => document.getElementById('libQClear').hidden) && (await live(p)) === '');
      ok('\u2026and the drawer still open', await p.evaluate(() => document.body.classList.contains('library')));
      await search(p, 'receipts');
      await p.click('#libQClear');
      await p.waitForFunction(() => !document.getElementById('libDrawer').classList.contains('finding'));
      ok('\u00d7: the same, the focus in the box', (await p.inputValue('#libQ')) === '' && (await here(p)) === 'Jobs 2026' && await focusIs(p, '#libQ'));
      const n0 = searches().length;
      await p.fill('#libQ', 're');
      await settled(p, 're');
      await p.fill('#libQ', 'r');
      await p.waitForFunction(() => !document.getElementById('libDrawer').classList.contains('finding'));
      ok('cut back to one character: the folder again, nothing more asked', searches().length - n0 === 1 && (await here(p)) === 'Jobs 2026');
      await p.fill('#libQ', '');
    });

    await part('A newer search stops the older; the older\u2019s answer is never drawn', async () => {
      GATE.fn = c => c.method === 'GET' && c.query.q === 'lumber';
      const n0 = searches().length;
      await p.fill('#libQ', 'lumber');
      await p.waitForFunction(() => document.getElementById('libFindText').textContent === 'Searching\u2026');
      ok('while the first answer is awaited: "Searching\u2026", the list busy', await p.evaluate(() => document.getElementById('libList').getAttribute('aria-busy') === 'true'));
      while (!GATE.held.length) await sleep(20);
      GATE.fn = null;
      await p.fill('#libQ', 'fuel');
      await settled(p, 'fuel');
      releaseAll();
      await sleep(600);
      const rows = await shown(p);
      ok('the newer one\u2019s results stay; the held older answer, once in, is not drawn', rows.some(r => r.key === 'd:' + dFuel) && !rows.some(r => r.key === 'd:' + dLumber)
        && (await live(p)).includes('\u201cfuel\u201d'), rows.map(r => r.key || r.h));
      ok('one request each', JSON.stringify(searches().slice(n0).map(c => c.query.q)) === JSON.stringify(['lumber', 'fuel']), searches().slice(n0).map(c => c.query.q));
    });

    await part('From a result to its folder', async () => {
      await search(p, 'invoices');
      await openRow(p, 'f:' + fInv);
      await p.waitForFunction(() => { const h = document.querySelector('#libCrumbs:not([hidden]) .lib-here'); return h && h.textContent === 'Invoices'; });
      ok('a folder opened from the results: the search cleared, the folder open, its way back shown', (await p.inputValue('#libQ')) === '' && !(await finding(p))
        && (await shown(p)).some(r => r.key === 'd:' + dFuel) && await p.evaluate(() => getComputedStyle(document.getElementById('libCrumbs')).display !== 'none'));
      ok('\u2026the focus on where the drawer now is', await focusIs(p, '#libCrumbs .lib-here'));
      await search(p, 'lumber');
      const place = await p.evaluate(k => { const b = document.querySelector('#libList > li[data-key="' + k + '"] > .lib-place button'); return b ? b.textContent : null; }, 'd:' + dLumber);
      ok('a file\u2019s folder is a way there ("Jobs 2026 \u203a Receipts")', place === 'Jobs 2026 \u203a Receipts', place);
      await p.click('#libList > li[data-key="d:' + dLumber + '"] > .lib-place button');
      await p.waitForFunction(() => { const h = document.querySelector('#libCrumbs:not([hidden]) .lib-here'); return h && h.textContent === 'Receipts'; });
      ok('\u2026which opens it, the search cleared, the focus on that file', (await p.inputValue('#libQ')) === '' && !(await finding(p)) && await focusIn(p, '#libList > li[data-key="d:' + dLumber + '"]'));
    });

    await part('Rename a file in its folder', async () => {
      const k = 'd:' + dLumber;
      ok('its row has Rename', (await shown(p)).find(r => r.key === k).acts.includes('Rename'));
      await act(p, k, 'Rename');
      const f = await p.evaluate(k => {
        const li = document.querySelector('#libList > li[data-key="' + k + '"]');
        const input = li.querySelector('.lib-form:not([hidden]) input');
        const save = li.querySelector('.lib-form:not([hidden]) button');
        return input && { value: input.value, focused: document.activeElement === input, all: input.selectionStart === 0 && input.selectionEnd === input.value.length,
          max: input.maxLength, label: input.getAttribute('aria-label'), save: save && save.textContent,
          expanded: li.querySelector('[data-part="rename"]').getAttribute('aria-expanded') };
      }, k);
      ok('Rename opens its name in a box, selected, with "Save name" (200 characters at most)', f && f.value === 'Receipt 14 lumber' && f.focused && f.all && f.max === 200
        && f.label === 'Name' && f.save === 'Save name' && f.expanded === 'true', f);
      await p.keyboard.press('Escape');
      ok('Escape closes it, the focus back on Rename, the drawer still open', await p.evaluate(k => {
        const li = document.querySelector('#libList > li[data-key="' + k + '"]');
        return !li.querySelector('.lib-form:not([hidden]) input') && document.activeElement === li.querySelector('[data-part="rename"]') && document.body.classList.contains('library');
      }, k));
      const p0 = CALLS.filter(c => c.method === 'PATCH').length;
      await act(p, k, 'Rename');
      const input = '#libList > li[data-key="' + k + '"] .lib-form:not([hidden]) input';
      await p.fill(input, '   ');
      await p.click('#libList > li[data-key="' + k + '"] .lib-form:not([hidden]) button:text-is("Save name")');
      ok('an empty name: "A name is required.", nothing sent', (await p.evaluate(k => document.querySelector('#libList > li[data-key="' + k + '"] > .lib-s.err').textContent, k)) === 'A name is required.'
        && CALLS.filter(c => c.method === 'PATCH').length === p0);
      await p.fill(input, '  Receipt 14   lumber and nails ');
      await p.press(input, 'Enter');
      await p.waitForFunction(() => document.getElementById('libLine').textContent.startsWith('Renamed'));
      await p.waitForFunction(k => { const t = document.querySelector('#libList > li[data-key="' + k + '"] .lib-t'); return t && t.textContent === 'Receipt 14 lumber and nails'; }, k);
      ok('Enter saves: "Renamed to \u201cReceipt 14 lumber and nails\u201d." (one clean line)', (await line(p)) === 'Renamed to \u201cReceipt 14 lumber and nails\u201d.', await line(p));
      const sent = CALLS.filter(c => c.method === 'PATCH').slice(p0);
      ok('one PATCH ?id with only the title; saved', sent.length === 1 && Number(sent[0].query.id) === dLumber && JSON.stringify(Object.keys(sent[0].body)) === '["title"]'
        && (await titleOf(dLumber)) === 'Receipt 14 lumber and nails', sent.map(c => [c.query, c.body]));
      ok('the list read again, the focus back on its Rename', await p.evaluate(k => document.activeElement === document.querySelector('#libList > li[data-key="' + k + '"] [data-part="rename"]'), k));
    });

    await part('Actions on results: the results read again after each', async () => {
      // Rename from a result.
      await search(p, 'fuel');
      const k = 'd:' + dFuel;
      await act(p, k, 'Rename');
      const input = '#libList > li[data-key="' + k + '"] .lib-form:not([hidden]) input';
      await p.fill(input, 'Fuel receipts April');
      const n0 = searches().length;
      await p.press(input, 'Enter');
      await p.waitForFunction(k => { const t = document.querySelector('#libList > li[data-key="' + k + '"] .lib-t'); return t && t.textContent === 'Fuel receipts April'; }, k);
      ok('Rename from a result: "Renamed to \u201cFuel receipts April\u201d.", saved', (await line(p)) === 'Renamed to \u201cFuel receipts April\u201d.' && (await titleOf(dFuel)) === 'Fuel receipts April', await line(p));
      ok('\u2026the search read again, the results still showing under the same words', searches().length - n0 === 1 && searches()[searches().length - 1].query.q === 'fuel'
        && (await finding(p)) && (await p.inputValue('#libQ')) === 'fuel');
      await p.waitForFunction(k => document.activeElement === document.querySelector('#libList > li[data-key="' + k + '"] [data-part="rename"]'), k).catch(() => {});
      ok('\u2026the focus back on its Rename', await p.evaluate(k => document.activeElement === document.querySelector('#libList > li[data-key="' + k + '"] [data-part="rename"]'), k));

      // A folder renamed from a result.
      await search(p, 'old receipts');
      const fk = 'f:' + fOld;
      await act(p, fk, 'Rename');
      const fin = '#libList > li[data-key="' + fk + '"] .lib-form:not([hidden]) input';
      await p.fill(fin, 'Old receipts 2025');
      await p.press(fin, 'Enter');
      await p.waitForFunction(k => { const t = document.querySelector('#libList > li[data-key="' + k + '"] .lib-fname'); return t && t.textContent === 'Old receipts 2025'; }, fk);
      ok('a folder renamed from a result: its line, its new name in the results', (await line(p)) === 'Renamed the folder to \u201cOld receipts 2025\u201d.', await line(p));

      // A refusal, in the endpoint's words, in the row.
      await search(p, 'shared receipts');
      const sk = 'd:' + dShared;
      await act(p, sk, 'Rename');
      // Meanwhile it is made company-wide by someone else: this login may read it, not change it.
      await q("UPDATE mathis_library_docs SET visibility = 'company', division = NULL, owner_id = $2 WHERE id = $1", [dShared, OTHER.id]);
      const sin = '#libList > li[data-key="' + sk + '"] .lib-form:not([hidden]) input';
      await p.fill(sin, 'Shared receipts list v2');
      await p.press(sin, 'Enter');
      await p.waitForFunction(k => { const m = document.querySelector('#libList > li[data-key="' + k + '"] > .lib-s.err'); return m && m.textContent.length > 0; }, sk);
      ok('refused: "You can read this document but not change it." in the row, nothing changed',
        (await p.evaluate(k => document.querySelector('#libList > li[data-key="' + k + '"] > .lib-s.err').textContent, sk)) === 'You can read this document but not change it.'
        && (await titleOf(dShared)) === 'Shared receipts list');

      // Moved from a result: still found, in its new place, the focus on it.
      await search(p, 'yard');
      const yk = 'd:' + dYard;
      await act(p, yk, 'Move\u2026');
      await p.selectOption('#libList > li[data-key="' + yk + '"] .lib-form:not([hidden]) select', String(fJobs));
      await p.click('#libList > li[data-key="' + yk + '"] .lib-form:not([hidden]) button:text-is("Move here")');
      await p.waitForFunction(k => { const pl = document.querySelector('#libList > li[data-key="' + k + '"] > .lib-place'); return pl && pl.textContent === 'in Jobs 2026'; }, yk);
      ok('moved from a result: "Moved \u201cYard receipts\u201d to \u201cJobs 2026\u201d.", its place now "in Jobs 2026"', (await line(p)) === 'Moved \u201cYard receipts\u201d to \u201cJobs 2026\u201d.', await line(p));
      await p.waitForFunction(k => { const li = document.querySelector('#libList > li[data-key="' + k + '"]'); return li && li.contains(document.activeElement); }, yk).catch(() => {});
      ok('\u2026the focus on it, where it still is', await focusIn(p, '#libList > li[data-key="' + yk + '"]'));

      // Deleted from a result: gone from the results.
      await search(p, 'duplicate');
      await act(p, 'd:' + dDup, 'Delete');
      await p.waitForFunction(() => document.getElementById('libFindText').textContent === 'Nothing in the library matches \u201cduplicate\u201d.');
      // Lane D0: a finished file deleted goes to the trash (its row kept, read by nobody).
      ok('deleted from a result: gone (to the trash), "Nothing in the library matches \u201cduplicate\u201d.", the focus in the box', !(await shown(p)).some(r => r.key === 'd:' + dDup)
        && (await q('SELECT 1 FROM mathis_library_docs WHERE id = $1 AND deleted_at IS NOT NULL', [dDup])).length === 1 && await focusIs(p, '#libQ')
        && (await line(p)) === 'Moved to the trash. It is kept for 30 days.', await line(p));

      // Attached from a result: the drawer closes as from a folder; opened again, the search is still there.
      await search(p, 'concrete');
      await act(p, 'd:' + dSpec, 'Attach to next question');
      await p.waitForFunction(() => !document.body.classList.contains('library'));
      ok('"Attach to next question" from a result closes the drawer, the file attached', await p.evaluate(() => document.body.textContent.includes('Concrete spec')));
      const n1 = searches().length;
      await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(p); // the Library: at the chats column's foot, behind the menu button under 900 px
      for (let i = 0; i < 200 && searches().length === n1; i++) await sleep(25);
      await p.waitForFunction(() => document.body.classList.contains('library') && document.getElementById('libList').getAttribute('aria-busy') === 'false' && document.querySelector('#libList > li.lib-sec'));
      await sleep(200);
      ok('opened again: the same words in the box, their results read again', (await p.inputValue('#libQ')) === 'concrete' && searches().length - n1 === 1
        && (await shown(p)).some(r => r.key === 'd:' + dSpec));
    });

    await part('Words typed while the library is read again are still searched', async () => {
      await search(p, 'receipts');
      const n0 = searches().length;
      const list = CALLS.slice().reverse().find(c => c.method === 'GET' && !Object.keys(c.query).length && c.status === 200 && c.answer);
      // The list answers at once, well inside the typing wait, as a chat
      // upload finishing reads it again (window.Mathis.onLibrary).
      INJECT.fn = c => (c.method === 'GET' && !Object.keys(c.query).length ? { status: 200, body: list.answer } : null);
      try {
        await p.evaluate(() => {
          const box = document.getElementById('libQ');
          box.value = 'receipts lumber';
          box.dispatchEvent(new Event('input', { bubbles: true }));
          window.Mathis.onLibrary();
        });
        await p.waitForFunction(() => document.getElementById('libList').getAttribute('aria-busy') === 'false'
          && document.getElementById('libFindLive').textContent.indexOf('\u201creceipts lumber\u201d') >= 0, null, { timeout: 4000 }).catch(() => {});
      } finally { INJECT.fn = null; }
      const asked = searches().slice(n0).map(c => c.query.q);
      ok('read again during the typing wait: the words in the box are still searched, and said', asked.includes('receipts lumber')
        && (await live(p)).includes('\u201creceipts lumber\u201d'), { asked, live: await live(p) });
      ok('\u2026the box keeps them', (await p.inputValue('#libQ')) === 'receipts lumber');
    });

    await part('Back in the box after an action: what is typed stays in the box', async () => {
      await search(p, 'ledger');
      const k = 'd:' + dLedger;
      await act(p, k, 'Rename');
      const input = '#libList > li[data-key="' + k + '"] .lib-form:not([hidden]) input';
      await p.fill(input, 'Gate ledger two');
      // The results read again after the rename are held: meanwhile the
      // person goes back to the box, selects what is there and types over it.
      GATE.fn = c => c.method === 'GET' && c.query.q === 'ledger';
      const p0 = CALLS.filter(c => c.method === 'PATCH').length;
      const state = () => p.evaluate(() => ({ focus: document.activeElement ? document.activeElement.id || document.activeElement.textContent : null,
        value: document.getElementById('libQ').value, forms: document.querySelectorAll('#libList .lib-form:not([hidden])').length,
        open: document.body.classList.contains('library') }));
      try {
        await p.press(input, 'Enter');
        for (let i = 0; i < 200 && !GATE.held.length; i++) await sleep(25);
        await p.click('#libQ');
        await p.keyboard.press('Control+A');
        await p.keyboard.type('gate ledger', { delay: 40 });
        const mid = await state();
        ok('every key lands in the box (nothing opened in a row, the drawer still open)', mid.focus === 'libQ' && mid.value === 'gate ledger' && mid.forms === 0 && mid.open, mid);
      } finally { GATE.fn = null; releaseAll(); }
      await settled(p, 'gate ledger');
      await sleep(400);
      const after = await state();
      ok('\u2026and once every answer is in, the focus is still in the box', after.focus === 'libQ' && after.value === 'gate ledger' && after.forms === 0, after);
      ok('\u2026the file renamed once, as saved, never again by what was typed', (await titleOf(dLedger)) === 'Gate ledger two'
        && CALLS.filter(c => c.method === 'PATCH').length === p0 + 1);
    });

    await part('A plan set being sent stays in view over a search\u2019s results', async () => {
      const { sheetPdf } = require('./test-plan-upload-browser.js');
      const sheets = [await sheetPdf({ number: 'C1.0', title: 'SAMPLE SHEET ONE' }), await sheetPdf({ number: 'C2.0', title: 'SAMPLE SHEET TWO' })];
      await p.focus('#libQ');
      await p.keyboard.press('Escape');
      await p.waitForFunction(() => !document.getElementById('libDrawer').classList.contains('finding'));
      await p.click('#libPlanAdd');
      GATE.fn = c => c.method === 'POST';
      const seen = id => p.evaluate(i => document.getElementById(i).getClientRects().length > 0, id);
      try {
        await p.setInputFiles('#libPlanFile', sheets.map((b, i) => ({ name: 'Sample C' + (i + 1) + '.pdf', mimeType: 'application/pdf', buffer: b })));
        for (let i = 0; i < 400 && !GATE.held.length; i++) await sleep(25);
        await p.waitForFunction(() => !document.getElementById('libPlanProg').hidden);
        await search(p, 'receipts');
        const v = { prog: await seen('libPlanProg'), stop: await seen('libPlanStop'), pick: await seen('libPick'), choice: await seen('libTarget'), drop: await seen('libPlanDrop') };
        ok('searching while it is sent: its progress and Stop stay in view; the pickers and the choice above step aside', v.prog && v.stop && !v.pick && !v.choice && !v.drop, v);
      } finally { GATE.fn = null; releaseAll(); }
      await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 30000 });
      const d = await p.evaluate(() => ({ finding: document.getElementById('libDrawer').classList.contains('finding'),
        done: document.getElementById('libPlanDone').getClientRects().length > 0, text: document.getElementById('libPlanDone').textContent,
        live: document.getElementById('libPlanLive').getClientRects().length > 0, said: document.getElementById('libPlanLive').textContent }));
      ok('once filed, the results still showing: how it was filed is in view, and said politely', d.finding && d.done && /^Filed as one plan set/.test(d.text)
        && d.live && d.said === 'Filed as one plan set.', d);
      await p.focus('#libQ');
      await p.keyboard.press('Escape');
      await p.waitForFunction(() => !document.getElementById('libDrawer').classList.contains('finding'));
      ok('the search cleared: the upload controls back', await seen('libPick'));
    });

    await part('Searching, nothing found, failed (Try again), more than shown', async () => {
      await search(p, 'zzqx qqzv');
      ok('nothing found: "Nothing in the library matches \u201czzqx qqzv\u201d." above an empty list, and said',
        (await p.evaluate(() => document.getElementById('libFindText').textContent)) === 'Nothing in the library matches \u201czzqx qqzv\u201d.'
        && (await live(p)) === 'Nothing in the library matches \u201czzqx qqzv\u201d.' && (await shown(p)).length === 0);
      INJECT.fn = c => (c.method === 'GET' && c.query.q === 'gravel' ? { status: 500, body: { error: 'The library could not be read just now.' } } : null);
      await p.fill('#libQ', 'gravel');
      await p.waitForFunction(() => !document.getElementById('libFindRetry').hidden);
      const st = await p.evaluate(() => ({ t: document.getElementById('libFindText').textContent, err: document.getElementById('libFindState').classList.contains('err') }));
      ok('failed: its sentence, in red, with Try again; no stale results under it', st.t === 'The search did not finish. The library could not be read just now.' && st.err
        && (await shown(p)).length === 0, st);
      ok('\u2026and said', (await live(p)) === 'The search did not finish. The library could not be read just now.', await live(p));
      INJECT.fn = null;
      await p.click('#libFindRetry');
      await settled(p, 'gravel');
      ok('Try again: the results ("Yard receipts", by what is in it), the focus in the box', (await shown(p)).some(r => r.key === 'd:' + dYard && r.snip !== null)
        && await focusIs(p, '#libQ') && await p.evaluate(() => document.getElementById('libFindState').hidden));
      await search(p, 'filler');
      const rows = await shown(p);
      ok('more than shown: "Files (50+)", 50 rows, and a line to narrow it down', rows.some(r => r.h === 'Files (50+)') && rows.filter(r => r.key).length === 50
        && rows.some(r => r.more === 'Only the first 50 files whose names match are shown. Add a word to narrow it down.'), rows.filter(r => r.h || r.more));
      ok('\u2026said too', (await live(p)) === '50 results for \u201cfiller\u201d. More match than are shown.', await live(p));
      ok('no page errors', p.errors.length === 0, p.errors);
      await p.context().close();
      p = null;
    });

    await part('An old widget (m14, cached): no box, no Rename; the drawer as before', async () => {
      if (!OLD_WIDGET) { ok('the m14 widget could be read from git', false); return; }
      ok('the old widget really is without search and rename', !/\bsearch: function/.test(OLD_WIDGET.toString()) && !/\brename: function/.test(OLD_WIDGET.toString()));
      SERVE.oldWidget = true;
      const n0 = searches().length;
      let o;
      try { o = await open(OWN.token); } finally { SERVE.oldWidget = false; }
      ok('no search box', await o.evaluate(() => document.getElementById('libFind').hidden && getComputedStyle(document.getElementById('libFind')).display === 'none'));
      await openRow(o, 'f:' + fJobs);
      await o.waitForFunction(() => { const h = document.querySelector('#libCrumbs:not([hidden]) .lib-here'); return h && h.textContent === 'Jobs 2026'; });
      await openRow(o, 'f:' + fRec);
      await o.waitForFunction(() => { const h = document.querySelector('#libCrumbs:not([hidden]) .lib-here'); return h && h.textContent === 'Receipts'; });
      const r = rowOf(await shown(o), 'd:' + dSpec);
      ok('a file\u2019s actions without Rename (the widget cannot ask)', r.acts && !r.acts.includes('Rename') && r.acts.includes('Re-file'), r.acts);
      ok('folders still open and their crumbs show; no search was asked', searches().length === n0);
      ok('no page errors', o.errors.length === 0, o.errors);
      await o.context().close();
    });

    await part('No box before the first read says there is a library', async () => {
      const NOLIB = 'The Mathis Library is not available to this login.';
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const n = await ctx.newPage();
      n.setDefaultTimeout(15000);
      await n.addInitScript(tok => {
        localStorage.setItem('fct_token', tok);
        localStorage.setItem('fct_user', JSON.stringify({ username: 'sample.owner' }));
        localStorage.setItem('fct_mathis_scope_hint', 'done');
      }, OWN.token);
      const n0 = searches().length;
      const boxOut = () => n.evaluate(() => { const f = document.getElementById('libFind'); return !f.hidden && getComputedStyle(f).display !== 'none'; });
      GATE.fn = c => c.method === 'GET' && !Object.keys(c.query).length;
      try {
        await n.goto(base + '/mathis.html');
        await n.waitForFunction(() => window.Mathis && window.Mathis.library && typeof window.Mathis.library.search === 'function');
        await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(n); // the Library: at the chats column's foot, behind the menu button under 900 px
        for (let i = 0; i < 200 && !GATE.held.length; i++) await sleep(25);
        await sleep(150);
        ok('while the first read of the library is out: no search box yet', GATE.held.length > 0 && !(await boxOut()), GATE.held.length);
        // The answer: this login has no library.
        INJECT.fn = c => (c.method === 'GET' && !Object.keys(c.query).length ? { status: 403, body: { error: NOLIB } } : null);
        GATE.fn = null;
        releaseAll();
        await n.waitForFunction(t => document.getElementById('libFailedText').textContent === t, NOLIB);
        ok('a login with no library (403): its own sentence, never a box, no search asked', !(await boxOut()) && searches().length === n0);
      } finally { GATE.fn = null; INJECT.fn = null; releaseAll(); await ctx.close().catch(() => {}); }
    });

    await part('A phone, 360 px wide', async () => {
      const m = await open(OWN.token, { viewport: { width: 360, height: 740 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      const fits = () => m.evaluate(() => {
        const d = document.getElementById('libDrawer');
        const over = Array.from(d.querySelectorAll('*')).filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > window.innerWidth + 0.5; })
          .map(el => el.id || el.className || el.tagName).slice(0, 5);
        return { doc: document.documentElement.scrollWidth, drawer: d.scrollWidth - d.clientWidth, over };
      });
      await m.fill('#libQ', 'receipts');
      await m.waitForFunction(() => document.getElementById('libList').getAttribute('aria-busy') === 'false' && document.querySelector('#libList > li.lib-sec'));
      const f1 = await fits();
      ok('the results (a 90-character name with no spaces among them): no sideways scroll', f1.doc <= 360 && f1.drawer <= 0 && f1.over.length === 0, f1);
      const sizes = await m.evaluate(() => {
        const h = el => el.getBoundingClientRect();
        const acts = Array.from(document.querySelectorAll('#libList .lib-acts .btn')).map(b => h(b).height);
        const places = Array.from(document.querySelectorAll('#libList .lib-place button')).map(b => h(b).height);
        return { coarse: matchMedia('(pointer: coarse)').matches, box: h(document.getElementById('libQ')).height,
          x: [h(document.getElementById('libQClear')).width, h(document.getElementById('libQClear')).height], acts: Math.min(...acts), places: places.length ? Math.min(...places) : 99 };
      });
      ok('40 px to tap: the box, its \u00d7, every row\u2019s buttons, the way to a file\u2019s folder', sizes.coarse && sizes.box >= 40 && sizes.x[0] >= 40 && sizes.x[1] >= 40 && sizes.acts >= 40 && sizes.places >= 40, sizes);
      await m.click('#libList > li[data-key="d:' + dLong + '"] > .lib-acts > button:text-is("Rename")');
      const f2 = await fits();
      ok('the Rename box open on the long name: still no sideways scroll', f2.doc <= 360 && f2.drawer <= 0 && f2.over.length === 0, f2);
      ok('no page errors', m.errors.length === 0, m.errors);
      await m.context().close();
    });
  } finally {
    releaseAll();
    if (p) await p.context().close().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    try { await clearCompany(); } catch (e) { OUT.log('  (clean-up: ' + e.message + ')'); }
    await pool.end().catch(() => {});
  }
  OUT.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(err => {
  OUT.log('  \u2717 the suite ran to the end  \u2014 ' + (err && err.stack ? err.stack : err));
  OUT.log('\n' + passed + ' passed, ' + (failed + 1) + ' failed');
  process.exit(1);
});
