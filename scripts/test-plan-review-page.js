#!/usr/bin/env node
'use strict';
/**
 * A plan set's review in the Mathis page (mathis.html over mathis.js), in a
 * real browser, against the REAL library endpoint, the REAL reader queue
 * and the review's writer (api/lib/plan-review.js, api/lib/plan-queue.js)
 * over the real Neon driver, its HTTP hop bridged to a local Postgres test
 * database. The sheet reader and the review's model are stand-ins that
 * answer at once with invented words: nothing reaches a model.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a test database>
 *      PW_CHROMIUM=/opt/pw-browsers/chromium node scripts/test-plan-review-page.js
 *      (skips cleanly when playwright is not installed; refuses a database
 *      whose name lacks "test"). It applies auth-schema.sql and
 *      neon-schema.sql itself, and makes and removes its own company (PRV)
 *      and logins. SHOTS=<folder> also saves preview pictures there (invented
 *      data, a banner says so).
 *
 * What it checks:
 *   - before a start, the line under "Read every sheet" says a review
 *     follows (only where the button is);
 *   - a written review: "Review of the set" and "Show review" in the set's
 *     row; the report on demand, its parts a to g, every word from a sheet
 *     or the model as text (a hostile tag stays inert), a sheet opening its
 *     preview, and never an amount;
 *   - out of date: "1 sheet has changed since this review was written.",
 *     "Rewrite review" only for who may start the reading, and pressing it
 *     waits for the reader, which writes it again;
 *   - who reads it at each level, sales not at all;
 *   - the widget a browser may still hold (0cfb1082's mathis.js) under the
 *     new page: no review view, no error; its chat claims lack "plans" and
 *     so it is offered no plan tool;
 *   - the chat drawing a plans answer (the sets, the review) as plain text;
 *   - no money in any answer the page received.
 *
 * The test runs against whatever files sit beside it: copied into a
 * worktree of an older commit, it runs against that commit (and fails
 * there).
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);
delete process.env.ANTHROPIC_API_KEY;
process.env.PLAN_READER_ENABLED = '1';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-plan-review-page';
process.env.DATABASE_URL = 'postgres://prv:test@ep-plan-review-page-test.us-east-2.aws.neon.tech/neondb';

const CO = 'PRV';
const BASE_WIDGET = '0cfb1082';
const HOSTILE = '<img src=x onerror="window.__pwned=1">SAMPLE <b>BOLD</b>';
const MONEY = /\$|\b[Cc]ents?\b|[a-z_]Cents?\b|_cents?\b|\bcents?_/;
const EXPECTED = /Failed to load resource: (the server responded with a status of (400|403|404|409|503)|net::ERR_EMPTY_RESPONSE|net::ERR_CONNECTION)/;
const REVNOTE = 'When reading is done, a review of the set is written.';
const WAITING = 'The review will be written when reading is done.';
const PLAN_TOOLS = ['plan_sets', 'read_plan_sheet', 'read_plan_review'];

function gitShow(spec) {
  try { return execFileSync('git', ['show', spec], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1048576 }); }
  catch { return null; }
}

if (require.main === module) {
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
  main(chromium).then(code => process.exit(code), e => { console.error(e); process.exit(1); });
}

async function main(chromium) {
  let passed = 0, failed = 0;
  const ok = (l, c, d) => {
    if (c) { passed++; console.log('  ✓ ' + l); }
    else { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(d).slice(0, 600) : '')); }
  };
  async function section(name, fn) {
    console.log('\n' + name);
    try { await fn(); } catch (e) { ok('(section ran to the end)', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)); }
  }

  // ── The database, the real endpoint and queue ───────────────────────────
  const PGURL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_test';
  const dbName = (PGURL.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  const realNeon = require(root('node_modules/@neondatabase/serverless'));
  const { Pool } = require(root('node_modules/pg'));
  const jwt = require(root('node_modules/jsonwebtoken'));
  const pool = new Pool({ connectionString: PGURL, max: 10 });
  const q = (text, values) => pool.query(text, values).then(r => r.rows);
  const RAW = { rowMode: 'array', types: { getTypeParser: () => v => v } };
  const neonRows = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const batch = JSON.parse(init.body);
    if (Array.isArray(batch.queries)) {
      const tx = await pool.connect();
      try {
        await tx.query('BEGIN');
        const results = [];
        for (const x of batch.queries) results.push(neonRows(await tx.query({ text: x.query, values: x.params, ...RAW })));
        await tx.query('COMMIT');
        return new Response(JSON.stringify({ results }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      } catch (e) {
        await tx.query('ROLLBACK').catch(() => {});
        return new Response(JSON.stringify({ message: e.message, code: e.code }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      } finally { tx.release(); }
    }
    let body, status = 200;
    try { body = JSON.stringify(neonRows(await pool.query({ text: batch.query, values: batch.params, ...RAW }))); }
    catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };
  const sql = realNeon.neon(process.env.DATABASE_URL);
  const lib = require(root('api/lib/mathis-library.js'));
  const plans = require(root('api/lib/mathis-plans.js'));
  const queue = require(root('api/lib/plan-queue.js'));
  const realRead = require(root('api/lib/plan-read.js'));
  const mctx = require(root('api/lib/mathis-context.js'));
  const tools_ = require(root('api/lib/mathis-tools.js'));
  const handler = require(root('api/ai/mathis-library.js'));
  // New with the review: on an older checkout these are missing, and the
  // checks that need them fail.
  let R = null, planTools = null;
  try { R = require(root('api/lib/plan-review.js')); } catch { R = null; }
  try { planTools = require(root('api/lib/mathis-plan-tools.js')); } catch { planTools = null; }
  lib._deps.docOcr = () => ({ ocrDocument: async () => { throw new Error('the scan reader must never be reached'); } });
  const realLog = { info: console.info, error: console.error, warn: console.warn };
  const hush = () => { console.info = () => {}; console.error = () => {}; console.warn = () => {}; };
  const unhush = () => { Object.assign(console, realLog); };
  const quiet = async fn => { hush(); try { return await fn(); } finally { unhush(); } };

  // The sheet reader's stand-in: records in plan-read's own shape (so the
  // real recordToText reads them), invented words only.
  const recordFor = (seq, tag = 'FIRST') => ({
    sheet_kind: 'plan',
    title_block: { sheet_number: { value: `C-10${seq}` }, sheet_title: { value: `SHEET ${seq} PLAN` }, status_stamp: { value: 'ISSUED FOR BID' } },
    revisions: [{ mark: '1', date: '11/03/2026', description: 'ISSUED FOR BID' }],
    notes: [{ label: 'NOTE 1', text: `${tag} PROVIDE 4 INCH TOPSOIL AND SEED. UNIT PRICE $5,000 LUMP SUM.` }],
    stated_quantities: [{ item: 'TOPSOIL', as_written: `${seq * 100} SY` }],
    unsure: [],
  });
  const PR = {
    READ_MODEL: 'claude-opus-5-5', READ_EFFORT: 'medium', RECORD_VERSION: 1, TILE_MODE_WORDS: 2500, RECORD_SCHEMA: {},
    estimateSheet: () => ({ cents: 30, inputTokens: 9000, outputTokens: 3000 }),
    async readSheet(o) {
      return { record: recordFor(o.sheet.seq), usage: [{ model: 'claude-opus-5-5', input: 9000, output: 2000, cacheRead: 0, cacheWrite: 0 }], costCents: 12, calls: 1 };
    },
    zoomItems: () => [],
    async zoomRead() { return { fixes: [], usage: [], costCents: 0 }; },
    applyZoom: rec => rec,
    recordToText: realRead.recordToText,
    scrubRecord: realRead.scrubRecord,
    costCents: () => 0,
  };
  plans._deps.planRead = () => PR;
  let JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('stand-in preview')]);
  const RENDER_MOD = {
    async openRenderer() {
      return {
        async renderSheet() {
          return { sheetIn: { w: 36, h: 24 }, overview: {}, tiles: [], textLines: [], density: { strokes: 3000, estWords: 300 },
            inkFraction: 0.05, blank: false, imageOnly: false, preview: JPEG, ms: 3 };
        },
        async renderCrops() { return []; },
        async close() {},
      };
    },
  };
  // The review's model: a hostile tag and an amount in what it says.
  const MODEL = { calls: 0 };
  const ANSWER = {
    specs: [{ text: `${HOSTILE} synthetic turf over a 6 inch stone base, a $90,000 allowance.`, sheets: ['S1'] }],
    issues: [{ text: 'The topsoil depth differs between sheets C-101 and C-102.', kind: 'issue', sheets: ['S1', 'S2'] }],
    trades: [{ trade: 'Earthwork', items: [{ text: 'Spread topsoil and seed.', sheets: ['S2'] }] }],
  };
  if (R) {
    R._deps.modelCall = {
      async streamCall() {
        MODEL.calls++;
        return { message: { content: [{ type: 'text', text: JSON.stringify(ANSWER) }] }, stopReason: 'end_turn',
          usage: [{ model: 'claude-opus-5-5', input: 20000, output: 3000, cacheRead: 0, cacheWrite: 0 }], usageComplete: true, ms: 5 };
      },
      mapApiError: () => ({ reason: 'failed' }),
    };
  }
  const DEPS = { render: () => RENDER_MOD, read: () => PR, modelCall: () => ({ client: () => ({}) }), launch: () => undefined, random: () => 0.5 };
  const runQ = () => quiet(() => queue.runQueue(sql, { sweep: false, minCallMs: 0, deps: DEPS }));

  // The schema, as every deploy applies it.
  const statementsIn = file => fs.readFileSync(root(file), 'utf8').split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
    .split(';').map(s => s.trim()).filter(Boolean);
  for (const s of [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')]) {
    try { await pool.query(s); } catch (e) { /* reported below if anything this needs is missing */ }
  }

  await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_plan_spend WHERE company_code = $1', [CO]).catch(() => {});
  await q("DELETE FROM users WHERE username LIKE 'prv-%'");
  await q('DELETE FROM companies WHERE code = $1', [CO]);
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Plan Reviewers', '{turf,paving}')", [CO]);
  await q(`INSERT INTO mathis_plan_reader (company_code, enabled, daily_cap_cents) VALUES ($1, TRUE, 100000)
    ON CONFLICT (company_code) DO UPDATE SET enabled = TRUE, daily_cap_cents = 100000`, [CO]);
  const U = {};
  const mkUser = async (key, divisionRoles, role = 'level1') => {
    const username = 'prv-' + key;
    const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
      VALUES ($1, $2, 'x', $3, $4, FALSE) RETURNING id`, [username, CO, role, JSON.stringify(divisionRoles)]);
    const id = Number(r[0].id);
    const payload = { userId: id, username, companyCode: CO };
    U[key] = { id, username, token: jwt.sign(payload, process.env.JWT_SECRET),
      authz: mctx.authzFrom({ ...payload, role, divisionRoles, isPlatformAdmin: false }) };
  };
  await mkUser('l3', { turf: 'level3' }, 'level3');
  await mkUser('l2', { turf: 'level2' }, 'level2');
  await mkUser('l1', { turf: 'level1' }, 'level1');
  await mkUser('paving3', { paving: 'level3', turf: 'level1' }, 'level3');
  await mkUser('sales', { turf: 'sales' }, 'level1');
  const whoOf = new Map(Object.entries(U).map(([k, u]) => [u.token, k]));

  // A plan set as the upload leaves one, its chunks in the second layout.
  async function mkSet({ title, n = 3, owner = U.l3 }) {
    const d = (await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
        content_type, kind, size_bytes, part_count, status, pages)
      VALUES ($1, $2, $3, 'division', 'turf', 'basic', $4, $4, $5, 'plans', 4000, 0, 'ready', $6) RETURNING id`,
    [CO, owner.id, owner.username, title, lib.PLAN_CONTENT_TYPE, n]))[0];
    const docId = Number(d.id);
    await q(`INSERT INTO mathis_plan_sets (doc_id, company_code, stage, sheet_count, total_bytes, chunk_layout) VALUES ($1, $2, 'ready', $3, 4000, 2)`, [docId, CO, n]);
    const rows = [];
    for (let i = 1; i <= n; i++) {
      const bytes = Buffer.from(`%PDF-1.7 stand-in sheet ${docId}-${i}`);
      const text = `GENERAL NOTES SHEET ${i}. REMOVE EXISTING TURF AND REGRADE.`;
      const r = (await q(`INSERT INTO mathis_plan_sheets (doc_id, company_code, seq, source_name, size_bytes, sha256, part_count,
          width_pt, height_pt, rotation, text_words, text_layer, scan, sheet_number, sheet_title, project_title, status)
        VALUES ($1, $2, $3, $4, $5, $6, 1, 2592, 1728, 0, 40, $7, FALSE, $8, $9, $10, 'stored') RETURNING id`,
      [docId, CO, i, `Sample sheet ${i}.pdf`, bytes.length, crypto.createHash('sha256').update(bytes).digest('hex'), text,
        `C-10${i}`, `SHEET ${i} PLAN`, title]))[0];
      await q('INSERT INTO mathis_plan_sheet_parts (sheet_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [r.id, CO, bytes]);
      rows.push({ id: Number(r.id), seq: i, sheet_number: `C-10${i}`, sheet_title: `SHEET ${i} PLAN`, text_layer: text, scan: false,
        problem: null, text_cut: false, source_name: `Sample sheet ${i}.pdf`, project_title: title, record: null });
    }
    const chunks = plans._test.chunksFor(title, rows);
    for (const c of chunks) {
      await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, $4, $5)', [docId, CO, c.chunkNo, c.page, c.body]);
    }
    await q('UPDATE mathis_library_docs SET text_chars = $2 WHERE id = $1', [docId, chunks.reduce((k, c) => k + c.body.length, 0)]);
    return { id: docId, title, n };
  }
  // The endpoint called directly, as a login.
  async function act(who, { method = 'POST', query = {}, body } = {}) {
    const r = { statusCode: 200, headers: {}, body: undefined };
    r.setHeader = (k, v) => { r.headers[k] = v; };
    r.status = c => { r.statusCode = c; return r; };
    r.json = b => { r.body = b; return r; };
    r.end = () => r;
    await quiet(() => handler({ method, headers: { authorization: `Bearer ${U[who].token}` }, query, body }, r));
    return r;
  }
  const backdate = docId => q("UPDATE mathis_plan_sheets SET read_at = NOW() - interval '11 minutes' WHERE doc_id = $1", [docId]);
  const reviewRow = async docId => (await q("SELECT status, wait_reason, covered_hash FROM mathis_plan_reviews WHERE doc_id = $1 AND kind = 'review'", [docId]).catch(() => []))[0] || null;

  // ── The server: the page's files and the real endpoint ──────────────────
  const S = { log: [], widget: 'current', answer: null, chat: [] };
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
  const send = (res, code, type, body) => { if (res.destroyed) return; res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const sendJson = (res, code, body) => send(res, code, 'application/json', JSON.stringify(body));
  const readBody = async req => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    if (!chunks.length) return undefined;
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return Buffer.concat(chunks).toString('utf8'); }
  };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p === '/api/ai/mathis-module') {
      if (u.searchParams.get('catalog')) return sendJson(res, 200, { fieldOnly: false, divisions: [{ division: 'turf', name: 'Turf Management', level: 'full', means: 'stand-in', narrows: true }], datasets: [{ key: 'jobs', label: 'Jobs', bestTier: 'full' }] });
      if (u.searchParams.get('pulse')) return sendJson(res, 200, { asOf: new Date().toISOString(), divisions: [] });
      return sendJson(res, 200, { threads: [] });
    }
    // The chat: answered with the digests a check set (built by the real tools).
    if (p === '/api/ai/mathis' && req.method === 'POST') {
      const body = await readBody(req);
      S.chat.push(body);
      return sendJson(res, 200, Object.assign({ ok: true, answer: 'Here is what the review says.', threadId: 70 + S.chat.length, turnsRemaining: null }, S.answer || { digests: [] }));
    }
    if (p === '/api/ai/mathis-library') {
      const body = await readBody(req);
      const query = Object.fromEntries(u.searchParams.entries());
      const auth = String(req.headers.authorization || '');
      const who = whoOf.get(auth.replace(/^Bearer /, '')) || '?';
      const r = { statusCode: 200, headers: {}, body: undefined, raw: undefined };
      r.setHeader = (k, v) => { r.headers[k] = v; };
      r.status = c => { r.statusCode = c; return r; };
      r.json = b => { r.body = b; return r; };
      r.end = b => { r.raw = b === undefined ? null : b; return r; };
      hush();
      try { await handler({ method: req.method, headers: req.headers, query, body }, r); }
      catch (e) { r.statusCode = 500; r.body = { error: 'crash: ' + e.message }; }
      finally { unhush(); }
      const entry = { who, method: req.method, url: req.url, action: body && body.action, body, status: r.statusCode, t: Date.now() };
      if (r.body !== undefined) {
        entry.json = JSON.stringify(r.body);
        S.log.push(entry);
        return sendJson(res, r.statusCode, r.body);
      }
      entry.type = r.headers['Content-Type'];
      S.log.push(entry);
      if (res.destroyed) return;
      res.writeHead(r.statusCode, r.headers);
      return res.end(r.raw || undefined);
    }
    if (p === '/mathis.js' && S.widget === 'base') {
      // The widget a browser may still hold: the one before the review.
      const src = gitShow(BASE_WIDGET + ':mathis.js');
      if (src) return send(res, 200, types['.js'], src);
    }
    const f = path.join(ROOT, p.slice(1));
    if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return send(res, 404, 'text/plain', '');
    return send(res, 200, types[path.extname(f)] || 'application/octet-stream', fs.readFileSync(f));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;

  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  const browser = await chromium.launch(launch);
  const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

  // A real JPEG for the previews, drawn here (invented lines, nothing else).
  {
    const jp = await browser.newPage();
    const b64 = await jp.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 600; c.height = 400;
      const g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, 600, 400);
      g.strokeStyle = '#1e3a5f'; g.lineWidth = 3; g.strokeRect(16, 16, 568, 368);
      g.beginPath();
      for (let i = 0; i < 12; i++) { g.moveTo(40 + i * 40, 60); g.lineTo(80 + i * 40, 330); }
      g.stroke();
      return c.toDataURL('image/jpeg', 0.85).split(',')[1];
    });
    JPEG = Buffer.from(b64, 'base64');
    await jp.close();
  }

  // ── The browser side ────────────────────────────────────────────────────
  const opened = [];
  async function open(user, o = {}) {
    S.widget = o.widget || 'current';
    const ctx = await browser.newContext(Object.assign({ viewport: o.viewport || { width: 1280, height: 900 }, deviceScaleFactor: o.shot ? 2 : 1 },
      o.phone ? { isMobile: true, hasTouch: true } : {}));
    const p = await ctx.newPage();
    p.setDefaultTimeout(10000);
    p.errors = [];
    p.dialogs = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.on('dialog', d => { p.dialogs.push({ type: d.type(), message: d.message() }); d.accept().catch(() => {}); });
    await p.addInitScript(tok => {
      localStorage.setItem('fct_token', tok);
      localStorage.setItem('fct_user', JSON.stringify({ username: 'sample.user' }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
    }, U[user].token);
    await p.goto(base + '/mathis.html');
    await p.waitForFunction(() => window.Mathis && window.Mathis.library && typeof window.Mathis.library.list === 'function', null, { timeout: 10000 });
    if (o.drawer !== false) await openDrawer(p);
    opened.push(p);
    return p;
  }
  async function openDrawer(p) {
    const before = S.log.length;
    await p.waitForSelector('#openLibrary:not([hidden])', { state: 'attached' });
    await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(p); // the Library: at the chats column's foot, behind the menu button under 900 px
    await p.waitForFunction(() => document.body.classList.contains('library'));
    await waitFor(() => S.log.slice(before).some(e => e.method === 'GET' && e.url === '/api/ai/mathis-library'));
    await p.waitForTimeout(300);
  }
  const done = async p => { await p.context().close(); };
  const row = id => '#libList > li[data-key="d:' + id + '"]';
  const rv = id => row(id) + ' > .lib-review';
  const rpart = (id, name) => rv(id) + ' [data-rpart="' + name + '"]';
  const text = (p, sel) => p.evaluate(s => { const el = document.querySelector(s); return el ? el.textContent : null; }, sel);
  const shown = (p, sel) => p.evaluate(s => { const el = document.querySelector(s); return Boolean(el) && !el.hidden && el.getClientRects().length > 0; }, sel);
  async function waitFor(fn, ms = 8000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise(r => setTimeout(r, 40)); }
    return false;
  }
  const reviewGets = (id, since = 0) => S.log.slice(since).filter(e => e.method === 'GET' && /[?&]review=1/.test(e.url) && e.url.includes('id=' + id));
  async function shot(p, name) {
    if (!SHOTS) return;
    await p.evaluate(() => {
      if (document.getElementById('__shotBanner')) return;
      const b = document.createElement('div');
      b.id = '__shotBanner';
      b.textContent = 'PREVIEW — STAND-IN DATA, NOT DATAWATCH';
      b.style.cssText = 'position:fixed;left:50%;bottom:10px;transform:translateX(-50%);z-index:9999;background:#7c2d12;color:#fff;' +
        'font:600 12px/1 system-ui,sans-serif;letter-spacing:.04em;padding:7px 12px;border-radius:6px;pointer-events:none;white-space:nowrap';
      document.body.appendChild(b);
    });
    await p.waitForTimeout(250);
    await p.screenshot({ path: path.join(SHOTS, name) });
  }
  async function noMoney(p, label, sel = '#libDrawer') {
    const words = await p.evaluate(s => { const el = document.querySelector(s); return el ? el.textContent + ' ' + Array.from(el.querySelectorAll('[aria-label]')).map(e => e.getAttribute('aria-label')).join(' ') : ''; }, sel);
    const dialogs = p.dialogs.map(d => d.message).join(' ');
    ok(label + ': no "$", no cents, no tokens on screen or in a confirm', !/\$|\bcents?\b|\btokens?\b/i.test(words + ' ' + dialogs),
      ((words + dialogs).match(/.{0,40}(\$|\bcents?\b|\btokens?\b).{0,40}/i) || [''])[0]);
  }
  const inert = p => p.evaluate(() => window.__pwned === undefined && !document.querySelector('#libDrawer img[src="x"], #mathis-log img[src="x"]'));

  // ── The sets: one read and reviewed by the real queue, one not read ────
  let A, B;
  await section('the stand-in sets: one read by the reader, its review written after ten quiet minutes', async () => {
    A = await mkSet({ title: 'Sample Field Plans' });
    B = await mkSet({ title: 'Sample Unread Plans', n: 2 });
    const st = await act('l3', { body: { action: 'plan_read', id: A.id } });
    ok('(a level 3 started the reading)', st.statusCode === 200 && st.body.queued === 3, JSON.stringify(st.body));
    for (let i = 0; i < 6; i++) {
      const left = await q("SELECT count(*)::int AS n FROM mathis_plan_sheets WHERE doc_id = $1 AND status IN ('queued', 'reading')", [A.id]);
      if (!left[0].n) break;
      await runQ();
    }
    for (let k = 1; k <= 3; k++) {
      await q(`INSERT INTO mathis_plan_previews (sheet_id, company_code, bytes, width, height)
        SELECT id, company_code, $3, 600, 400 FROM mathis_plan_sheets WHERE doc_id = $1 AND seq = $2
        ON CONFLICT (sheet_id) DO UPDATE SET bytes = EXCLUDED.bytes`, [A.id, k, JPEG]);
    }
    await backdate(A.id);
    await runQ();
    const r = await reviewRow(A.id);
    ok('the review written by the reader\'s run, in one call to the (stand-in) model', r && r.status === 'ready' && MODEL.calls === 1, JSON.stringify({ r, calls: MODEL.calls }));
  });

  // ── Before a start ──────────────────────────────────────────────────────
  await section('before a start: the line under "Read every sheet" says a review follows', async () => {
    let p = await open('l3');
    ok('a level 3, an unread set: "' + REVNOTE + '" right under the button', (await text(p, rpart(B.id, 'revnote'))) === REVNOTE
      && await p.evaluate(([a, b]) => { const s = document.querySelector(a), n = document.querySelector(b); return Boolean(s && n) && s.closest('.lib-read').nextElementSibling === n.closest('.lib-review'); },
        [row(B.id) + ' > .lib-read [data-rpart="start"]', rpart(B.id, 'revnote')]), await text(p, row(B.id)));
    ok('  the reading block itself as before: the button alone', await p.evaluate(s => document.querySelector(s).children.length === 1, row(B.id) + ' > .lib-read'));
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
    p = await open('l1');
    ok('a level 1 (who may not start it): neither the button nor the line', !(await p.$(row(B.id) + ' [data-rpart="start"]')) && !(await p.$(row(B.id) + ' [data-rpart="revnote"]')));
    await done(p);
  });

  // ── Written ─────────────────────────────────────────────────────────────
  await section('a written review: said in the set\'s row, the report on demand, as text', async () => {
    const p = await open('l3', { shot: true });
    ok('"Review of the set" under the set\'s reading', (await text(p, rpart(A.id, 'rvhead'))) === 'Review of the set', await text(p, rv(A.id)));
    ok('  "Show review"; no "Rewrite review" while it is up to date', (await text(p, rpart(A.id, 'show'))) === 'Show review' && !(await p.$(rpart(A.id, 'write'))));
    ok('  not read until asked for', reviewGets(A.id).length === 0);
    let since = S.log.length;
    await p.click(rpart(A.id, 'show'));
    await p.waitForSelector(rpart(A.id, 'report') + ' .lib-rv-part');
    const rep = await p.evaluate(sel => {
      const el = document.querySelector(sel);
      return { heads: Array.from(el.querySelectorAll('h4')).map(h => h.textContent), text: el.textContent,
        refs: Array.from(el.querySelectorAll('button')).map(b => b.textContent), expanded: document.querySelector(sel.replace('[data-rpart="report"]', '[data-rpart="show"]')).getAttribute('aria-expanded'),
        label: (document.querySelector(sel.replace('[data-rpart="report"]', '[data-rpart="show"]')) || {}).textContent };
    }, rpart(A.id, 'report'));
    ok('pressed: read once (GET ?id&review=1), the button says "Hide review"', reviewGets(A.id, since).length === 1 && rep.label === 'Hide review' && rep.expanded === 'true', JSON.stringify(rep.label));
    const want = ['Sheet index', 'Revisions and stamps', 'Specifications that matter', 'Quantities as written', 'Possible issues and questions', 'Could not read', 'Scope by trade'];
    ok('  the seven parts, a to g, in order', rep.heads.length === 7 && want.every((w, i) => rep.heads[i].startsWith(w)), JSON.stringify(rep.heads));
    ok('  the model\'s words as written, its amount left out ("[price left out]")', rep.text.includes('synthetic turf over a 6 inch stone base, a [price left out] allowance')
      && rep.text.includes('Spread topsoil and seed.') && rep.text.includes('300 SY'), rep.text.slice(0, 400));
    ok('  a hostile tag in it stays text: shown as written, no image made, nothing run', rep.text.includes('<img src=x onerror=') && await inert(p));
    ok('  each item names its sheets, as buttons', rep.refs.includes('C-101') && rep.refs.includes('C-102'), JSON.stringify(rep.refs));
    await noMoney(p, 'the report open');
    await shot(p, 'review-1-report.png');
    // A sheet opens its preview.
    since = S.log.length;
    await p.click(rpart(A.id, 'report') + ' .lib-rv-refs button');
    const pv = await waitFor(() => S.log.slice(since).some(e => e.method === 'GET' && /[?&]preview=1/.test(e.url) && e.url.includes('id=' + A.id)), 6000);
    ok('a sheet button opens that sheet\'s preview', pv, JSON.stringify(S.log.slice(since).map(e => e.url)));
    await p.keyboard.press('Escape');
    await p.waitForTimeout(300);
    // Hidden again, then shown again: not read twice for the same state.
    if (await p.$(rpart(A.id, 'show'))) {
      await p.click(rpart(A.id, 'show'));
      await p.waitForTimeout(200);
      ok('"Hide review" folds it away', !(await p.$(rpart(A.id, 'report'))) && (await text(p, rpart(A.id, 'show'))) === 'Show review');
      since = S.log.length;
      await p.click(rpart(A.id, 'show'));
      await p.waitForSelector(rpart(A.id, 'report') + ' .lib-rv-part');
      ok('  shown again from what was read, without asking again', reviewGets(A.id, since).length === 0);
    }
    const colors = await p.evaluate(sel => Array.from(document.querySelectorAll(sel + ' *')).map(e => getComputedStyle(e).color + ' ' + getComputedStyle(e).backgroundColor).join(' '), rv(A.id));
    ok('  no purple anywhere in it', !/rgb\((1[2-9]\d|2\d\d), (\d{1,2}|1[0-1]\d), (2[0-4]\d|25[0-5])\)/.test(colors));
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('a phone (390 px): the report stays inside the drawer', async () => {
    const p = await open('l1', { viewport: { width: 390, height: 844 }, phone: true });
    await p.click(rpart(A.id, 'show'));
    await p.waitForSelector(rpart(A.id, 'report') + ' .lib-rv-part');
    const w = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
      over: Array.from(document.querySelectorAll('.lib-review *')).filter(e => e.getBoundingClientRect().right > window.innerWidth + 1).length }));
    ok('nothing runs past the screen', w.sw <= w.cw && w.over === 0, JSON.stringify(w));
    await done(p);
  });

  // ── Out of date ─────────────────────────────────────────────────────────
  await section('out of date: the stale line; "Rewrite review" only for who may start the reading', async () => {
    const sid = Number((await q('SELECT id FROM mathis_plan_sheets WHERE doc_id = $1 AND seq = 2', [A.id]))[0].id);
    await quiet(() => plans.landRecord(sql, CO, { sheetId: sid, statuses: ['read'], record: recordFor(2, 'SECOND'), version: 1, mode: 'whole', density: 300 }));
    let p = await open('l3');
    await p.waitForFunction(sel => { const el = document.querySelector(sel); return el && /^1 sheet has/.test(el.textContent); }, rpart(A.id, 'stale'), { timeout: 6000 }).catch(() => {});
    ok('a level 3: "1 sheet has changed since this review was written."', (await text(p, rpart(A.id, 'stale'))) === '1 sheet has changed since this review was written.', await text(p, rv(A.id)));
    ok('  "Show review" still there (the drawer still shows it), and "Rewrite review" in the accent',
      (await text(p, rpart(A.id, 'show'))) === 'Show review' && (await text(p, rpart(A.id, 'write'))) === 'Rewrite review'
        && await p.evaluate(s => getComputedStyle(document.querySelector(s)).backgroundColor === 'rgb(21, 128, 61)', rpart(A.id, 'write')));
    await shot(p, 'review-2-out-of-date.png');
    const since = S.log.length;
    await p.click(rpart(A.id, 'write'));
    await p.waitForFunction(sel => { const el = document.querySelector(sel); return el && el.textContent.length > 0; }, rpart(A.id, 'wait'), { timeout: 6000 }).catch(() => {});
    const posts = S.log.slice(since).filter(e => e.method === 'POST' && e.action === 'plan_review');
    ok('pressed: plan_review sent once, for this set; no confirm with an amount', posts.length === 1 && posts[0].body.id === A.id && posts[0].status === 200
      && p.dialogs.every(d => !/\$|cent/i.test(d.message)), JSON.stringify(posts.map(e => [e.status, e.json])));
    ok('  drawn in place: "' + WAITING + '", and the button gone', (await text(p, rpart(A.id, 'wait'))) === WAITING && !(await p.$(rpart(A.id, 'write'))), await text(p, rv(A.id)));
    ok('  the review waits for the reader, armed by this login', (await reviewRow(A.id)).status === 'waiting');
    await noMoney(p, 'asking for a rewrite');
    await done(p);
    await backdate(A.id);
    const calls = MODEL.calls;
    await runQ();
    ok('the reader\'s next run writes it again, in one call', (await reviewRow(A.id)).status === 'ready' && MODEL.calls === calls + 1, JSON.stringify(await reviewRow(A.id)));
    p = await open('l3');
    ok('  and the row says it is up to date: no stale line, no "Rewrite review"', !(await p.$(rpart(A.id, 'stale'))) && !(await p.$(rpart(A.id, 'write')))
      && (await text(p, rpart(A.id, 'rvhead'))) === 'Review of the set');
    await done(p);
    // Out of date again, for who may not start the reading.
    await quiet(() => plans.landRecord(sql, CO, { sheetId: sid, statuses: ['read'], record: recordFor(2, 'THIRD'), version: 1, mode: 'whole', density: 300 }));
    for (const who of ['l1', 'l2', 'paving3']) {
      p = await open(who);
      await p.waitForSelector(rpart(A.id, 'stale'), { timeout: 6000 }).catch(() => {});
      ok(`${who}: the stale line and "Show review", never "Rewrite review"`, Boolean(await p.$(rpart(A.id, 'stale'))) && Boolean(await p.$(rpart(A.id, 'show'))) && !(await p.$(rpart(A.id, 'write'))),
        await text(p, rv(A.id)));
      ok(`  no script errors (${who})`, p.errors.length === 0, p.errors.join(' | '));
      await done(p);
    }
  });

  // ── Who reads it ────────────────────────────────────────────────────────
  await section('who reads it: the set\'s own rule; sales not at all', async () => {
    const p = await open('sales');
    ok('a sales login: the set is not in its library, so no review', !(await p.$(row(A.id))));
    await done(p);
    const g = await act('sales', { method: 'GET', query: { id: String(A.id), review: '1' } });
    ok('  GET ?id&review=1 as sales: 404, like a set that is not there', g.statusCode === 404, JSON.stringify(g.body));
    const w = await act('l1', { body: { action: 'plan_review', id: A.id } });
    ok('POST plan_review as a level 1: refused (403) in the review\'s words', w.statusCode === 403 && R && w.body.error === R.PLAN_REVIEW_NEEDS, JSON.stringify(w.body));
    const g1 = await act('l1', { method: 'GET', query: { id: String(A.id), review: '1' } });
    ok('  while it reads the review itself (200)', g1.statusCode === 200 && g1.body.review && g1.body.review.state === 'ready', JSON.stringify(g1.body).slice(0, 200));
  });

  // ── The widget a browser may still hold ─────────────────────────────────
  await section('the new page with the widget a browser may still hold (' + BASE_WIDGET + '\'s mathis.js)', async () => {
    const since = S.log.length;
    const p = await open('l3', { widget: 'base' });
    ok('(the older widget was served: it has no planReview)', !(await p.evaluate(() => typeof window.Mathis.library.planReview === 'function')));
    ok('no review block, no line about a review', !(await shown(p, rv(A.id))) && !(await p.$('[data-rpart="revnote"]')));
    ok('  the review never asked for', reviewGets(A.id, since).length === 0);
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    // Its chat claims, as it sends them.
    S.chat = [];
    S.answer = { digests: [] };
    await p.evaluate(() => window.Mathis.ask('what plan sets do we have'));
    await waitFor(() => S.chat.length > 0);
    const renders = (S.chat[0] && S.chat[0].renders) || [];
    const offered = tools_.toolsFor(['turf'], 'turf', U.l3.authz, { renders: tools_.rendersFrom(renders) }).map(t => t.name).filter(n => PLAN_TOOLS.includes(n));
    ok('  its chat claims lack "plans", so it is offered no plan tool', renders.length > 0 && !renders.includes('plans') && offered.length === 0, JSON.stringify({ renders, offered }));
    await done(p);
  });

  // ── The chat ────────────────────────────────────────────────────────────
  await section('the chat: a plans answer drawn as plain text, never an amount', async () => {
    const c = { sql, companyCode: CO, authz: U.l3.authz };
    const sets = planTools ? await quiet(() => planTools.run(c, 'plan_sets', {})) : null;
    const review = planTools ? await quiet(() => planTools.run(c, 'read_plan_review', { set: A.id })) : null;
    ok('(the real plan tools gave the sets and the review)', Boolean(sets && sets.digest && review && review.digest && review.digest.review), JSON.stringify(review).slice(0, 200));
    const p = await open('l3', { drawer: false });
    S.chat = [];
    S.answer = { digests: [sets && sets.digest, review && review.digest].filter(Boolean) };
    await p.evaluate(() => window.Mathis.ask('what does the review of the field plans say'));
    await p.waitForFunction(() => window.Mathis && !window.Mathis.busy(), null, { timeout: 10000 });
    await p.waitForTimeout(300);
    ok('the console\'s claims carry "plans"', Array.isArray(S.chat[0] && S.chat[0].renders) && S.chat[0].renders.includes('plans'), JSON.stringify(S.chat[0] && S.chat[0].renders));
    const log = await p.evaluate(() => {
      const el = document.getElementById('mathis-log');
      return { text: el ? el.textContent : '', parts: el ? el.querySelectorAll('.mathis-plans-part').length : 0,
        refs: el ? Array.from(el.querySelectorAll('.mathis-plans-ref')).map(b => b.textContent) : [] };
    });
    ok('  the set named with its review, out of date ("out of date" said), the parts as text', log.parts > 0 && log.text.includes('Sample Field Plans') && /out of date/i.test(log.text), log.text.slice(0, 500));
    ok('  the hostile tag stays text', log.text.includes('<img src=x onerror=') && await inert(p));
    ok('  sheets as buttons that open their preview', log.refs.includes('C-101'), JSON.stringify(log.refs));
    ok('  never an amount, never tokens', !/\$|\bcents?\b|\btokens?\b/i.test(log.text), (log.text.match(/.{0,40}(\$|cents?|tokens?).{0,40}/i) || [''])[0]);
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await shot(p, 'review-3-chat.png');
    await done(p);
  });

  // ── Written, and waiting again ──────────────────────────────────────────
  await section('a written review stays readable while the next one waits (a sheet read again, the set\'s limit)', async () => {
    const C = await mkSet({ title: 'Sample Waiting Plans', n: 2 });
    await act('l3', { body: { action: 'plan_read', id: C.id } });
    for (let i = 0; i < 6; i++) {
      const left = await q("SELECT count(*)::int AS n FROM mathis_plan_sheets WHERE doc_id = $1 AND status IN ('queued', 'reading')", [C.id]);
      if (!left[0].n) break;
      await runQ();
    }
    await backdate(C.id);
    await runQ();
    ok('(its review written)', (await reviewRow(C.id) || {}).status === 'ready', JSON.stringify(await reviewRow(C.id)));
    const rr = await act('l3', { body: { action: 'plan_reread_sheet', id: C.id, seq: 1 } });
    await runQ();
    ok('(a sheet read again: the review waits for ten quiet minutes)', rr.statusCode === 200 && (await reviewRow(C.id)).status === 'waiting', JSON.stringify(await reviewRow(C.id)));
    let p = await open('l1');
    await p.waitForSelector(rpart(C.id, 'stale'), { timeout: 6000 }).catch(() => {});
    ok('a level 1: "Review of the set", what changed, and that the next one waits', (await text(p, rpart(C.id, 'rvhead'))) === 'Review of the set'
      && /^1 sheet has changed/.test(String(await text(p, rpart(C.id, 'stale')))) && (await text(p, rpart(C.id, 'wait'))) === WAITING, await text(p, rv(C.id)));
    ok('  "Show review" opens the review written before', (await text(p, rpart(C.id, 'show'))) === 'Show review');
    await p.click(rpart(C.id, 'show'));
    await p.waitForSelector(rpart(C.id, 'report') + ' .lib-rv-part', { timeout: 6000 }).catch(() => {});
    const heads = await p.evaluate(sel => Array.from(document.querySelectorAll(sel + ' h4')).map(h => h.textContent), rpart(C.id, 'report'));
    ok('  its seven parts; "Could not read" with nothing in it counts nothing', heads.length === 7 && heads.includes('Could not read'), JSON.stringify(heads));
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
    await q("UPDATE mathis_plan_reviews SET wait_reason = 'set_limit', waited_cap = (SELECT cap_cents FROM mathis_plan_sets WHERE doc_id = $1) WHERE doc_id = $1 AND kind = 'review'", [C.id]);
    p = await open('l1');
    ok('at the set\'s limit, a level 1: "A level 3 can write the review." and "Show review", no button to write it',
      (await text(p, rpart(C.id, 'wait'))) === 'A level 3 can write the review.' && (await text(p, rpart(C.id, 'show'))) === 'Show review' && !(await p.$(rpart(C.id, 'write'))),
      await text(p, rv(C.id)));
    await done(p);
    p = await open('l3');
    ok('  a level 3: "Show review" and "Rewrite review"', (await text(p, rpart(C.id, 'show'))) === 'Show review' && (await text(p, rpart(C.id, 'write'))) === 'Rewrite review',
      await text(p, rv(C.id)));
    await shot(p, 'review-4-waiting.png');
    await done(p);
  });

  // ── No money in anything the page was sent ─────────────────────────────
  await section('no money in any answer the page received, for any login', async () => {
    const answers = S.log.filter(e => e.json != null);
    const bad = answers.filter(e => MONEY.test(e.json) || /"(cost|tokens?|reserved|spent)\w*"\s*:/i.test(e.json));
    ok('none of ' + answers.length + ' answers holds a "$", a cents field or a cost or tokens field', answers.length > 10 && bad.length === 0,
      bad.slice(0, 3).map(e => e.who + ' ' + e.method + ' ' + e.url + ' ' + (e.json.match(/.{0,60}(\$|cent|cost|token).{0,60}/i) || [''])[0]).join(' | '));
    ok('  the review answers among them', answers.some(e => /"review":\{"state":"ready"/.test(e.json)));
  });

  for (const p of opened) await p.context().close().catch(() => {});
  await browser.close();
  server.close();
  try {
    await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
    await q('DELETE FROM mathis_plan_spend WHERE company_code = $1', [CO]);
    await q('DELETE FROM mathis_plan_reader WHERE company_code = $1', [CO]);
    await q("DELETE FROM users WHERE username LIKE 'prv-%'");
    await q('DELETE FROM companies WHERE code = $1', [CO]);
  } catch {}
  await pool.end();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  return failed ? 1 : 0;
}

module.exports = { main };
