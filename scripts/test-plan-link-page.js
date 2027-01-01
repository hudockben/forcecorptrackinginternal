#!/usr/bin/env node
'use strict';
/**
 * A plan set linked to a job and compared with its bid, and two revisions
 * compared, in the Mathis page (mathis.html over mathis.js), in a real
 * browser, against the REAL library endpoint, the REAL reader queue and the
 * match and comparison writers (api/lib/plan-match.js, api/lib/plan-diff.js)
 * over the real Neon driver, its HTTP hop bridged to a local Postgres test
 * database. The job lists and the model are stand-ins that answer at once
 * with invented words: nothing reaches a model.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a test database>
 *      PW_CHROMIUM=/opt/pw-browsers/chromium node scripts/test-plan-link-page.js
 *      (skips cleanly when playwright is not installed; refuses a database
 *      whose name lacks "test"). It applies auth-schema.sql and
 *      neon-schema.sql itself, and makes and removes its own company (PLK)
 *      and logins. SHOTS=<folder> also saves preview pictures there (invented
 *      data, a banner says so).
 *
 * What it checks:
 *   - "Job and bid" in a read set's row: the picker lists only the jobs of
 *     the divisions this login may link in, by name and number; Link and
 *     Unlink; the match armed, then written by the reader;
 *   - the comparison: every bid line with plan quantities beside it, the
 *     difference or "check", "On the plans, not in the bid", by cost code,
 *     a sheet opening its preview; a level 3's "Change"; never an amount,
 *     and a hostile tag stays text;
 *   - a level 1 sees the comparison and changes nothing; sales has no row;
 *   - "Revisions": the older set chosen, "Compare revisions", the reader
 *     writing it, the counts and the changes as text;
 *   - the widget a browser may still hold (0cfb1082's mathis.js, from
 *     before plan reviews: what a page left open holds when this ships
 *     with them) under the new page: no panels, no error;
 *   - not while a set's sheets are being read;
 *   - a phone: the panels stay inside the drawer; no purple;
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-plan-link-page';
process.env.DATABASE_URL = 'postgres://plk:test@ep-plan-link-page-test.us-east-2.aws.neon.tech/neondb';

const CO = 'PLK';
const BASE_WIDGET = '0cfb1082';
const HOSTILE = '<img src=x onerror="window.__pwned=1">BLEACHER PADS';
// "costCode" is the bid line's cost code, not an amount.
const LONG_WORD = 'GEOTEXTILEFABRICUNDERLAYMENTTYPEII';
const MONEY = /\$|\b[Cc]ents?\b|[a-z_]Cents?\b|_cents?\b|\bcents?_/;
const MONEY_KEY = /"(cost(?!Code")|tokens?|reserved|spent|unit_?cost|budget|amount|price|contract)\w*"\s*:/i;
const EXPECTED = /Failed to load resource: (the server responded with a status of (400|403|404|409|503)|net::ERR_EMPTY_RESPONSE|net::ERR_CONNECTION)/;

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
  const mctx = require(root('api/lib/mathis-context.js'));
  const handler = require(root('api/ai/mathis-library.js'));
  const jobsData = require(root('api/lib/mathis-data/jobs.js'));
  let R = null;
  try { R = require(root('api/lib/plan-review.js')); } catch { R = null; }
  lib._deps.docOcr = () => ({ ocrDocument: async () => { throw new Error('the scan reader must never be reached'); } });
  const realLog = { info: console.info, error: console.error, warn: console.warn };
  const hush = () => { console.info = () => {}; console.error = () => {}; console.warn = () => {}; };
  const unhush = () => { Object.assign(console, realLog); };
  const quiet = async fn => { hush(); try { return await fn(); } finally { unhush(); } };

  // The job lists: invented jobs; unit costs here so that the test can show
  // they never come out.
  const JOBS = {
    turf: [
      { id: 't-100', 'project-name': 'Sample North Field', 'job-number': 'T-100', contract_value: 412000,
        bidItems: [
          { id: 'b1', cost_code: '100', sub_code: '01', description: 'TOPSOIL AND SEED', unit: 'SY', quantity: 1000, unit_cost: 4.5, change_orders: [{ qty_delta: 200, amount: 900 }] },
          { id: 'b2', cost_code: '200', description: 'SILT FENCE', unit: 'LF', quantity: 400, unit_cost: 3 },
          { id: 'b3', cost_code: '300', description: 'SYNTHETIC TURF', unit: 'SF', quantity: 80000, unit_cost: 9.25 },
          // A six-digit quantity with decimals, whose figures must never
          // break, and one long unbroken word, which wraps in its own cell.
          { id: 'b4', cost_code: '400', description: LONG_WORD, unit: 'SY', quantity: 123456.78 },
        ] },
      { id: 't-200', 'project-name': 'Sample South Field', 'job-number': 'T-200', bidItems: [] },
    ],
    paving: [{ id: 'p-300', 'project-name': 'Sample Lot Paving', 'job-number': 'P-300', bidItems: [{ id: 'pb1', cost_code: '500', description: 'BASE COURSE', unit: 'TON', quantity: 900 }] }],
    kiewit: [], mansio: [],
  };
  const realJobDivision = jobsData._deps.jobDivision;
  // A division in UNREADABLE: its job list could not be read just now.
  const UNREADABLE = new Set();
  jobsData._deps.jobDivision = d => (JOBS[d] ? { async read(s, co) {
    if (UNREADABLE.has(d)) throw new Error('the stand-in list could not be read');
    return co === CO ? JSON.parse(JSON.stringify(JOBS[d])) : [];
  } } : realJobDivision(d));

  // The model: matches by the first word of an item's name; a comparison's
  // sentence with an amount in it.
  const MODEL = { calls: [] };
  function matchAnswer(text) {
    const items = [...text.matchAll(/^\[I(\d+)\] (?:quantity|specification) — (.+?) — sheet /gm)].map(m => ({ ref: `I${m[1]}`, words: m[2] }));
    const lines = [...text.matchAll(/^\[B(\d+)\] [^—]*— ([A-Z][A-Z ]*)/gm)].map(m => ({ ref: `B${m[1]}`, words: m[2] }));
    return { matches: items.map(it => {
      const l = lines.find(x => x.words.split(' ').includes(it.words.split(' ')[0]));
      return { item: it.ref, bid: l ? l.ref : 'none', confidence: l ? 'high' : 'low', reason: l ? 'same work' : 'not in the bid' };
    }) };
  }
  if (R) {
    R._deps.modelCall = {
      async streamCall(o) {
        MODEL.calls.push(o.label);
        const text = o.params.messages[0].content[0].text;
        const answer = o.label === 'plan-match' ? matchAnswer(text)
          : o.label === 'plan-diff' ? { summary: [{ text: 'Topsoil goes from 4 to 6 inches, with a $25,000 allowance added.', sheets: [(/\[(S\d+)\]/.exec(text) || [])[1] || 'S1'] }] }
            : { specs: [], issues: [], trades: [] };
        return { message: { content: [{ type: 'text', text: JSON.stringify(answer) }] }, stopReason: 'end_turn',
          usage: [{ model: 'claude-opus-5-5', input: 8000, output: 900, cacheRead: 0, cacheWrite: 0 }], usageComplete: true, ms: 3 };
      },
      mapApiError: () => ({ reason: 'failed' }),
    };
  }
  const DEPS = { render: () => ({ async openRenderer() { throw new Error('no browser here'); } }), read: () => { throw new Error('no reading here'); },
    modelCall: () => ({ client: () => ({}) }), launch: () => undefined, random: () => 0.5 };
  // A run takes one piece of after-reading work: a few runs.
  const drain = async (n = 4) => { for (let i = 0; i < n; i++) await quiet(() => queue.runQueue(sql, { sweep: false, minCallMs: 0, deps: DEPS })); };

  const statementsIn = file => fs.readFileSync(root(file), 'utf8').split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
    .split(';').map(s => s.trim()).filter(Boolean);
  for (const s of [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')]) {
    try { await pool.query(s); } catch (e) { /* reported below if anything this needs is missing */ }
  }
  await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_plan_spend WHERE company_code = $1', [CO]).catch(() => {});
  await q("DELETE FROM users WHERE username LIKE 'plk-%'");
  await q('DELETE FROM companies WHERE code = $1', [CO]);
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Plan Linkers', '{turf,paving}')", [CO]);
  await q(`INSERT INTO mathis_plan_reader (company_code, enabled, daily_cap_cents) VALUES ($1, TRUE, 100000)
    ON CONFLICT (company_code) DO UPDATE SET enabled = TRUE, daily_cap_cents = 100000`, [CO]);
  const U = {};
  const mkUser = async (key, divisionRoles, role = 'level1') => {
    const username = 'plk-' + key;
    const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
      VALUES ($1, $2, 'x', $3, $4, FALSE) RETURNING id`, [username, CO, role, JSON.stringify(divisionRoles)]);
    const id = Number(r[0].id);
    const payload = { userId: id, username, companyCode: CO };
    U[key] = { id, username, token: jwt.sign(payload, process.env.JWT_SECRET), authz: mctx.authzFrom({ ...payload, role, divisionRoles, isPlatformAdmin: false }) };
  };
  await mkUser('l3', { turf: 'level3' }, 'level3');
  await mkUser('l1', { turf: 'level1' }, 'level1');
  await mkUser('sales', { turf: 'sales' }, 'level1');
  const whoOf = new Map(Object.entries(U).map(([k, u]) => [u.token, k]));

  const tb = n => ({ sheet_number: { value: n } });
  const RECS = {
    1: { sheet_kind: 'plan', title_block: tb('C-101'), notes: [{ label: 'NOTE 1', text: 'PROVIDE 6 INCH TOPSOIL AND SEED. UNIT PRICE $5,000 LUMP SUM.' }],
      stated_quantities: [{ item: 'TOPSOIL', as_written: '1,350 SY', where: { place: 'note 3' } }, { item: 'SILT FENCE', as_written: '350 LF' }],
      revisions: [{ mark: '1', date: '01/05/2026', description: 'ISSUED FOR BID' }, { mark: '2', date: '02/09/2026', description: 'ADDENDUM 1' }] },
    2: { sheet_kind: 'plan', title_block: tb('C-102'), stated_quantities: [{ item: 'SYNTHETIC TURF', as_written: '8,900 SY' }, { item: HOSTILE, as_written: '4 EA' },
      { item: LONG_WORD, as_written: '98,765.25 SY' }, { item: 'TURF INFILL', as_written: '120 TON' }] },
  };
  const OLD_RECS = {
    1: { sheet_kind: 'plan', title_block: tb('C-101'), notes: [{ label: 'NOTE 1', text: 'PROVIDE 4 INCH TOPSOIL AND SEED.' }],
      stated_quantities: [{ item: 'TOPSOIL', as_written: '1,000 SY', where: { place: 'note 3' } }, { item: 'SILT FENCE', as_written: '350 LF' }],
      revisions: [{ mark: '1', date: '01/05/2026', description: 'ISSUED FOR BID' }] },
    2: RECS[2],
  };
  async function mkSet({ title, recs, owner = U.l3 }) {
    const n = Object.keys(recs).length;
    const d = (await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
        content_type, kind, size_bytes, part_count, status, pages)
      VALUES ($1, $2, $3, 'division', 'turf', 'basic', $4, $4, $5, 'plans', 4000, 0, 'ready', $6) RETURNING id`,
    [CO, owner.id, owner.username, title, lib.PLAN_CONTENT_TYPE, n]))[0];
    const docId = Number(d.id);
    await q(`INSERT INTO mathis_plan_sets (doc_id, company_code, stage, sheet_count, total_bytes, chunk_layout) VALUES ($1, $2, 'ready', $3, 4000, 2)`, [docId, CO, n]);
    const rows = [];
    for (let i = 1; i <= n; i++) {
      const bytes = Buffer.from(`%PDF-1.7 stand-in sheet ${docId}-${i}`);
      const text = `GENERAL NOTES SHEET ${i}.`;
      const r = (await q(`INSERT INTO mathis_plan_sheets (doc_id, company_code, seq, source_name, size_bytes, sha256, part_count,
          width_pt, height_pt, rotation, text_words, text_layer, scan, sheet_number, sheet_title, project_title, status)
        VALUES ($1, $2, $3, $4, $5, $6, 1, 2592, 1728, 0, 40, $7, FALSE, $8, $9, $10, 'stored') RETURNING id`,
      [docId, CO, i, `Sample sheet ${i}.pdf`, bytes.length, crypto.createHash('sha256').update(bytes).digest('hex'), text, `C-10${i}`, `SHEET ${i} PLAN`, title]))[0];
      await q('INSERT INTO mathis_plan_sheet_parts (sheet_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [r.id, CO, bytes]);
      rows.push({ id: Number(r.id), seq: i, sheet_number: `C-10${i}`, sheet_title: `SHEET ${i} PLAN`, text_layer: text, scan: false,
        problem: null, text_cut: false, source_name: `Sample sheet ${i}.pdf`, project_title: title, record: null });
    }
    for (const c of plans._test.chunksFor(title, rows)) {
      await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, $4, $5)', [docId, CO, c.chunkNo, c.page, c.body]);
    }
    for (const r of rows) {
      await quiet(() => plans.landRecord(sql, CO, { sheetId: r.id, statuses: ['stored', 'read'], record: recs[r.seq], version: 1, mode: 'whole', density: 300 }));
    }
    return { id: docId, title, rows };
  }

  // ── The server: the page's files and the real endpoint ──────────────────
  const S = { log: [], widget: 'current' };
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
    if (p === '/api/ai/mathis-library') {
      const body = await readBody(req);
      const query = Object.fromEntries(u.searchParams.entries());
      const who = whoOf.get(String(req.headers.authorization || '').replace(/^Bearer /, '')) || '?';
      const r = { statusCode: 200, headers: {}, body: undefined, raw: undefined };
      r.setHeader = (k, v) => { r.headers[k] = v; };
      r.status = c => { r.statusCode = c; return r; };
      r.json = b => { r.body = b; return r; };
      r.end = b => { r.raw = b === undefined ? null : b; return r; };
      hush();
      try { await handler({ method: req.method, headers: req.headers, query, body }, r); }
      catch (e) { r.statusCode = 500; r.body = { error: 'crash: ' + e.message }; }
      finally { unhush(); }
      const entry = { who, method: req.method, url: req.url, action: body && body.action, body, status: r.statusCode };
      if (r.body !== undefined) {
        entry.json = JSON.stringify(r.body);
        S.log.push(entry);
        return sendJson(res, r.statusCode, r.body);
      }
      S.log.push(entry);
      if (res.destroyed) return;
      res.writeHead(r.statusCode, r.headers);
      return res.end(r.raw || undefined);
    }
    if (p === '/mathis.js' && S.widget === 'base') {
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
    const before = S.log.length;
    await p.waitForSelector('#openLibrary:not([hidden])', { state: 'attached' });
    await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(p); // the Library: at the chats column's foot, behind the menu button under 900 px
    await p.waitForFunction(() => document.body.classList.contains('library'));
    await waitFor(() => S.log.slice(before).some(e => e.method === 'GET' && e.url === '/api/ai/mathis-library'));
    await p.waitForTimeout(300);
    opened.push(p);
    return p;
  }
  const done = async p => { await p.context().close(); };
  const row = id => '#libList > li[data-key="d:' + id + '"]';
  const bid = id => row(id) + ' > .lib-bid';
  const bpart = (id, name) => bid(id) + ' [data-bpart="' + name + '"]';
  const panel = (id, name) => bid(id) + ' [data-bpanel="' + name + '"]';
  const text = (p, sel) => p.evaluate(s => { const el = document.querySelector(s); return el ? el.textContent : null; }, sel);
  async function waitFor(fn, ms = 8000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise(r => setTimeout(r, 40)); }
    return false;
  }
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
  async function noMoney(p, label) {
    const words = await p.evaluate(() => { const el = document.querySelector('#libDrawer'); return el ? el.textContent + ' ' + Array.from(el.querySelectorAll('[aria-label]')).map(e => e.getAttribute('aria-label')).join(' ') : ''; });
    const dialogs = p.dialogs.map(d => d.message).join(' ');
    ok(label + ': no "$", no cents, no tokens on screen or in a confirm', !/\$|\bcents?\b|\btokens?\b|4\.5\b|9\.25|412,?000/i.test(words + ' ' + dialogs),
      ((words + dialogs).match(/.{0,40}(\$|\bcents?\b|\btokens?\b|4\.5|9\.25|412,?000).{0,40}/i) || [''])[0]);
  }
  const inert = p => p.evaluate(() => window.__pwned === undefined && !document.querySelector('#libDrawer img[src="x"]'));
  const noPurple = async (p, sel) => {
    const colors = await p.evaluate(s => Array.from(document.querySelectorAll(s + ', ' + s + ' *')).map(e => getComputedStyle(e).color + ' ' + getComputedStyle(e).backgroundColor + ' ' + getComputedStyle(e).borderColor).join(' '), sel);
    return !/rgb\((1[2-9]\d|2\d\d), (\d{1,2}|1[0-1]\d), (2[0-4]\d|25[0-5])\)/.test(colors);
  };
  // Every figure in the comparison's cells (1,200 / 123,456.78 / -24,691.53 /
  // +12.5%) as line boxes on the screen: a figure split across two lines
  // reads as two numbers.
  const splitFigures = (p, sel) => p.evaluate(s => {
    const out = [];
    const re = /[-+\u2212]?\d[\d,]*(?:\.\d+)?%?/g;
    for (const cell of document.querySelectorAll(s + ' .lib-cmp td')) {
      const w = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      const nodes = [];
      let t;
      while ((t = w.nextNode())) nodes.push(t);
      // A figure may sit in pieces in neighbouring text nodes: walk the
      // cell's text as one string, mapping back to nodes.
      const text = nodes.map(n => n.textContent).join('');
      let m;
      while ((m = re.exec(text))) {
        const at = i => { let k = i; for (const n of nodes) { if (k <= n.textContent.length) return [n, k]; k -= n.textContent.length; } return [nodes[nodes.length - 1], nodes[nodes.length - 1].textContent.length]; };
        const r = document.createRange();
        const [a, ai] = at(m.index);
        const [b, bi] = at(m.index + m[0].length);
        r.setStart(a, ai);
        r.setEnd(b, bi);
        const tops = new Set(Array.from(r.getClientRects()).filter(x => x.width > 0).map(x => Math.round(x.top)));
        if (tops.size > 1) out.push(m[0]);
      }
    }
    return out;
  }, sel);
  async function openPanel(p, id, part) {
    await p.waitForSelector(bpart(id, part));
    await p.click(bpart(id, part));
    await p.waitForSelector(panel(id, part));
    await p.waitForFunction(s => { const el = document.querySelector(s); return el && !/^Reading the/.test(el.textContent); }, panel(id, part), { timeout: 8000 }).catch(() => {});
  }

  let A, OLD;
  await section('the stand-in sets: two revisions, both read', async () => {
    OLD = await mkSet({ title: 'Sample North Field Plans Rev 1', recs: OLD_RECS });
    A = await mkSet({ title: 'Sample North Field Plans Rev 2', recs: RECS });
    for (const k of [1, 2]) {
      await q(`INSERT INTO mathis_plan_previews (sheet_id, company_code, bytes, width, height)
        SELECT id, company_code, $3, 600, 400 FROM mathis_plan_sheets WHERE doc_id = $1 AND seq = $2
        ON CONFLICT (sheet_id) DO UPDATE SET bytes = EXCLUDED.bytes`, [A.id, k, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])]).catch(() => {});
    }
    const n = await q("SELECT count(*)::int AS n FROM mathis_plan_sheets WHERE company_code = $1 AND record IS NOT NULL", [CO]);
    ok('(four sheets read)', n[0].n === 4, JSON.stringify(n));
  });

  await section('"Job and bid": the picker lists only the jobs this login may link to; Link', async () => {
    const p = await open('l3', { shot: true });
    ok('a read set\'s row: "Job and bid" and "Revisions", folded', (await text(p, bpart(A.id, 'bid'))) === 'Job and bid' && (await text(p, bpart(A.id, 'diff'))) === 'Revisions'
      && !(await p.$(panel(A.id, 'bid'))), await text(p, bid(A.id)));
    let since = S.log.length;
    ok('  nothing read until asked for', !S.log.some(e => /compare=1|plan_jobs=1|diff=1/.test(e.url)));
    await openPanel(p, A.id, 'bid');
    ok('opened: "Not linked to a job.", the button now "Hide job and bid"', /Not linked to a job\./.test(await text(p, panel(A.id, 'bid')))
      && (await text(p, bpart(A.id, 'bid'))) === 'Hide job and bid', await text(p, panel(A.id, 'bid')));
    await p.waitForFunction(s => { const el = document.querySelector(s); return el && el.options.length > 1; }, bpart(A.id, 'job'), { timeout: 8000 }).catch(() => {});
    const opts = await p.evaluate(s => Array.from(document.querySelector(s).options).map(o => o.textContent), bpart(A.id, 'job'));
    ok('  the job picker: the turf jobs by name and number, no paving job, nothing else', JSON.stringify(opts) === JSON.stringify(['Choose a job', 'Sample North Field (#T-100)', 'Sample South Field (#T-200)']),
      JSON.stringify(opts));
    ok('  (one division: no division picker shown)', await p.evaluate(s => { const sel = document.querySelector(s); return Boolean(sel) && sel.hidden; }, panel(A.id, 'bid') + ' select[aria-label="Division"]'));
    ok('  the jobs read once (GET ?plan_jobs=1&division=turf)', S.log.slice(since).filter(e => /plan_jobs=1/.test(e.url)).length === 1);
    ok('  "Link" waits for a job', await p.evaluate(s => document.querySelector(s).disabled, bpart(A.id, 'link')));
    await p.selectOption(bpart(A.id, 'job'), 't-100');
    since = S.log.length;
    await p.click(bpart(A.id, 'link'));
    await p.waitForFunction(s => { const el = document.querySelector(s); return el && /Linked to Sample North Field/.test(el.textContent); }, panel(A.id, 'bid'), { timeout: 8000 }).catch(() => {});
    const posts = S.log.slice(since).filter(e => e.method === 'POST' && e.action === 'plan_link');
    ok('Link: plan_link sent once, for this job; no confirm with an amount', posts.length === 1 && posts[0].status === 200 && posts[0].body.job.id === 't-100'
      && p.dialogs.every(d => !/\$|cent/i.test(d.message)), JSON.stringify(posts.map(e => [e.status, e.json])));
    const t = await text(p, panel(A.id, 'bid'));
    ok('  drawn in place: "Linked to Sample North Field (#T-100), Turf Management.", the match waiting for the reader',
      t.includes('Linked to Sample North Field (#T-100), Turf Management.') && /matched|Waiting|waiting/.test(t), t);
    ok('  "Link instead" and "Unlink" offered', Boolean(await p.$(bpart(A.id, 'unlink'))) && (await text(p, bpart(A.id, 'link'))) === 'Link instead');
    // "Link instead" with the linked job chosen would link it to itself: it
    // waits until another job is chosen.
    await p.waitForFunction(s => { const el = document.querySelector(s); return el && el.value === 't-100'; }, bpart(A.id, 'job'), { timeout: 8000 }).catch(() => {});
    const goOff = () => p.evaluate(s => { const b = document.querySelector(s); return Boolean(b) && b.disabled; }, bpart(A.id, 'link'));
    const onLinked = await goOff();
    await p.selectOption(bpart(A.id, 'job'), 't-200');
    const onOther = await goOff();
    await p.selectOption(bpart(A.id, 'job'), 't-100');
    const onLinkedAgain = await goOff();
    ok('  "Link instead" is off while the job it is linked to is the one chosen; on for another job; off again when it is chosen back',
      onLinked === true && onOther === false && onLinkedAgain === true, JSON.stringify({ onLinked, onOther, onLinkedAgain }));
    await noMoney(p, 'linking');
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('the job list could not be read: "Try again" reads it again in place, no reload, the panel kept', async () => {
    const p = await open('l3');
    await openPanel(p, OLD.id, 'bid');
    UNREADABLE.add('turf');
    let since = S.log.length;
    try {
      await p.selectOption(bpart(OLD.id, 'job'), 't-200').catch(() => {});
      await p.click(bpart(OLD.id, 'link')).catch(() => {});
      await waitFor(() => S.log.slice(since).some(e => e.action === 'plan_link'));
      await p.waitForFunction(s => { const el = document.querySelector(s); return el && !el.hidden; }, bpart(OLD.id, 'jobretry'), { timeout: 8000 }).catch(() => {});
      ok('Link while the list cannot be read: refused (503), nothing linked; the picker says so and offers "Try again"',
        S.log.slice(since).some(e => e.action === 'plan_link' && e.status === 503) && /could not be read/.test(await text(p, panel(OLD.id, 'bid')))
          && (await p.evaluate(s => { const b = document.querySelector(s); return Boolean(b) && !b.hidden && b.textContent === 'Try again'; }, bpart(OLD.id, 'jobretry'))),
        await text(p, panel(OLD.id, 'bid')));
    } finally { UNREADABLE.delete('turf'); }
    since = S.log.length;
    await p.click(bpart(OLD.id, 'jobretry'));
    await p.waitForFunction(s => { const el = document.querySelector(s); return el && el.options.length > 1; }, bpart(OLD.id, 'job'), { timeout: 8000 }).catch(() => {});
    const opts = await p.evaluate(s => Array.from(document.querySelector(s).options).map(o => o.textContent), bpart(OLD.id, 'job'));
    ok('"Try again" once the list reads: the jobs listed again, "Try again" gone; no page load', JSON.stringify(opts) === JSON.stringify(['Choose a job', 'Sample North Field (#T-100)', 'Sample South Field (#T-200)'])
      && (await p.evaluate(s => { const b = document.querySelector(s); return !b || b.hidden; }, bpart(OLD.id, 'jobretry')))
      && S.log.slice(since).filter(e => /plan_jobs=1/.test(e.url)).length === 1 && !S.log.slice(since).some(e => e.url === '/mathis.html'), JSON.stringify(opts));
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('"Match to bid": the match armed by the link waits at the set\'s limit until a level 3 presses it', async () => {
    await drain();
    const p = await open('l3');
    await openPanel(p, A.id, 'bid');
    await p.waitForSelector(bpart(A.id, 'match')).catch(() => {});
    ok('the reader left it waiting: "A level 3 can match this plan to the bid." and "Match to bid", no model called',
      /A level 3 can match this plan to the bid\./.test(await text(p, panel(A.id, 'bid'))) && (await text(p, bpart(A.id, 'match'))) === 'Match to bid'
        && !MODEL.calls.includes('plan-match'), await text(p, panel(A.id, 'bid')));
    const since = S.log.length;
    await p.click(bpart(A.id, 'match'));
    await waitFor(() => S.log.slice(since).some(e => e.action === 'plan_match'));
    await p.waitForTimeout(300);
    ok('  pressed: plan_match sent once; no confirm with an amount; the button gone while it waits',
      S.log.slice(since).filter(e => e.action === 'plan_match' && e.status === 200).length === 1 && p.dialogs.every(d => !/\$|cent/i.test(d.message))
        && !(await p.$(bpart(A.id, 'match'))), await text(p, panel(A.id, 'bid')));
    await done(p);
    await drain();
    const st = await q("SELECT status FROM mathis_plan_reviews WHERE doc_id = $1 AND kind = 'match'", [A.id]);
    ok('(the reader matched the plan to the bid)', st[0] && st[0].status === 'ready' && MODEL.calls.includes('plan-match'), JSON.stringify({ st, calls: MODEL.calls }));
  });

  await section('the comparison: bid lines and the plans beside them, quantities only', async () => {
    const p = await open('l3', { shot: true });
    await openPanel(p, A.id, 'bid');
    await p.waitForSelector(panel(A.id, 'bid') + ' .lib-cmp table');
    // Each cell as it reads on the screen (a line break between its lines).
    const tbl = await p.evaluate(s => Array.from(document.querySelectorAll(s + ' .lib-cmp tr')).map(tr => Array.from(tr.children).map(c => c.innerText.trim())), panel(A.id, 'bid'));
    ok('the table: Bid line, Bid qty, On the plans, Difference', JSON.stringify(tbl[0]) === JSON.stringify(['Bid line', 'Bid qty', 'On the plans', 'Difference']), JSON.stringify(tbl[0]));
    const line = d => tbl.find(r => r[0] === d || String(r[0]).endsWith('\n' + d)) || [];
    ok('  topsoil: its code above it, 1,200 SY in the bid (change order counted), the plans\' 1,350 SY on C-101, +150 with (+12.5%) below',
      line('TOPSOIL AND SEED')[0] === '100 / 01\nTOPSOIL AND SEED' && line('TOPSOIL AND SEED')[1] === '1,200 SY' && /^1,350 SY C-101\b/.test(line('TOPSOIL AND SEED')[2])
        && line('TOPSOIL AND SEED')[3] === '+150\n(+12.5%)', JSON.stringify(line('TOPSOIL AND SEED')));
    ok('  "On the plans" beside a bid line: the figure and its sheet, the item\'s name not said again where the bid line holds it (the name is its title)',
      tbl.slice(1).every(r => !/TOPSOIL|SILT|GEOTEXTILE|SYNTHETIC/.test(r[2] || ''))
        && await p.evaluate(s => { const it = document.querySelector(s + ' .lib-cmp td:nth-child(3) .lib-cmp-it'); return Boolean(it) && /^[A-Z]/.test(it.title); }, panel(A.id, 'bid')),
      JSON.stringify(tbl.slice(1).map(r => r[2])));
    // A phone shows no title: an item whose name the bid line's words do not
    // hold shows it, above its figure.
    ok('  an item the bid line does not name (TURF INFILL beside SYNTHETIC TURF): its name shown above its figure, on the screen',
      /\bTURF INFILL\n120 TON C-102\b/.test(line('SYNTHETIC TURF')[2] || '')
        && await p.evaluate(s => Array.from(document.querySelectorAll(s + ' .lib-cmp td:nth-child(3) .lib-cmp-it')).some(it => {
          const n = it.querySelector('.lib-cmp-name');
          return n && n.textContent === 'TURF INFILL' && n.getBoundingClientRect().height > 0;
        }), panel(A.id, 'bid')), JSON.stringify(line('SYNTHETIC TURF')));
    ok('  a six-digit figure with decimals: 123,456.78 SY in the bid, -24,691.53 (-20%); the long word as its bid line',
      /^123,456\.78\s+SY$/.test(line(LONG_WORD)[1] || '') && line(LONG_WORD)[3] === '-24,691.53\n(-20%)', JSON.stringify(line(LONG_WORD)));
    const split = await splitFigures(p, panel(A.id, 'bid'));
    ok('  in the 400 px drawer every figure stays on one line (none broken between its digits)', split.length === 0, JSON.stringify(split));
    ok('  silt fence: −50 (−12.5%)', line('SILT FENCE')[3] === '-50\n(-12.5%)', JSON.stringify(line('SILT FENCE')));
    ok('  synthetic turf: SY on the plans, SF in the bid: "check"', line('SYNTHETIC TURF')[3] === 'check', JSON.stringify(line('SYNTHETIC TURF')));
    // The drawer is 400 px here (a 1280 px window): every column reads in it,
    // the Difference column whole, nothing to scroll sideways.
    const fit = await p.evaluate(s => {
      const box = document.querySelector(s + ' .lib-cmp');
      const dr = document.getElementById('libDrawer').getBoundingClientRect();
      const b = box.getBoundingClientRect();
      const right = Math.min(b.right, dr.right);
      const last = Array.from(box.querySelectorAll('tr > :last-child'));
      const cells = Array.from(box.querySelectorAll('th, td'));
      return { drawer: Math.round(dr.width), boxScroll: box.scrollWidth, boxWidth: box.clientWidth, table: Math.round(box.querySelector('table').getBoundingClientRect().right - right),
        lastOut: last.filter(c => c.getBoundingClientRect().right > right + 0.5).map(c => c.innerText.trim()),
        spill: cells.filter(c => c.scrollWidth > c.clientWidth + 1).map(c => c.innerText.trim()),
        drawerScroll: document.getElementById('libDrawer').scrollWidth - document.getElementById('libDrawer').clientWidth };
    }, panel(A.id, 'bid'));
    ok('  in the 400 px drawer: the Difference column wholly inside it, nothing scrolls sideways, no cell runs past its own edge',
      fit.drawer === 400 && fit.lastOut.length === 0 && fit.table <= 0 && fit.boxScroll <= fit.boxWidth && fit.spill.length === 0 && fit.drawerScroll <= 0, JSON.stringify(fit));
    const all = await text(p, panel(A.id, 'bid'));
    ok('"On the plans, not in the bid (1)": the hostile item, as text', /On the plans, not in the bid \(1\)/.test(all) && all.includes('<img src=x onerror=') && await inert(p), all.slice(-300));
    ok('  by cost code, folded', /By cost code \(4\)/.test(all) && !(await p.evaluate(s => document.querySelector(s + ' details').open, panel(A.id, 'bid'))));
    ok('  up to date: no "Match again"; "Change" beside each item for the level 3', !(await p.$(bpart(A.id, 'match')))
      && (await p.$$(panel(A.id, 'bid') + ' button[aria-label^="Change the bid line"]')).length >= 4);
    await noMoney(p, 'the comparison');
    ok('  no purple in it', await noPurple(p, bid(A.id)));
    await shot(p, 'link-1-compare.png');
    // A sheet opens its preview.
    let since = S.log.length;
    await p.click(panel(A.id, 'bid') + ' .lib-cmp button[aria-label="Preview sheet C-101"]');
    const pv = await waitFor(() => S.log.slice(since).some(e => e.method === 'GET' && /[?&]preview=1/.test(e.url) && e.url.includes('id=' + A.id)), 6000);
    ok('a sheet opens its preview', pv, JSON.stringify(S.log.slice(since).map(e => e.url)));
    await p.keyboard.press('Escape');
    await p.waitForTimeout(300);
    // "Change": the silt fence item put down as not in the bid.
    await p.click(panel(A.id, 'bid') + ' button[aria-label="Change the bid line for SILT FENCE"]');
    await p.waitForSelector(bpart(A.id, 'fix'));
    const choices = await p.evaluate(s => Array.from(document.querySelector(s).options).map(o => o.textContent), bpart(A.id, 'fix'));
    ok('"Change": the bid lines to choose from, and "Not in the bid", no quantity or price in them', choices[0] === 'Not in the bid' && choices.includes('200 SILT FENCE')
      && !choices.some(c => /\d\s*(SY|LF|SF)\b|\$/.test(c)), JSON.stringify(choices));
    // It opens on the line the item is matched to now, and Save waits until
    // another is chosen: pressing Save at once changes nothing.
    const opened = await p.evaluate(([s, save]) => {
      const sel = document.querySelector(s);
      const form = sel.closest('.lib-bid-form');
      const name = form && form.querySelector('.lib-cmp-name');
      return { chosen: sel.options[sel.selectedIndex].textContent, saveOff: document.querySelector(save).disabled,
        name: name && name.getBoundingClientRect().height > 0 ? name.textContent : null };
    }, [bpart(A.id, 'fix'), bpart(A.id, 'fixsave')]);
    // The picker open in its cell leaves the table as it was: the Difference
    // column still inside the drawer, nothing to scroll sideways.
    const openFit = await p.evaluate(s => {
      const box = document.querySelector(s + ' .lib-cmp');
      const dr = document.getElementById('libDrawer').getBoundingClientRect();
      const right = Math.min(box.getBoundingClientRect().right, dr.right);
      return { boxScroll: box.scrollWidth, boxWidth: box.clientWidth,
        lastOut: Array.from(box.querySelectorAll('tr > :last-child')).filter(c => c.getBoundingClientRect().right > right + 0.5).map(c => c.innerText.trim()),
        formOut: Array.from(box.querySelectorAll('.lib-bid-form, .lib-bid-form *')).filter(e => e.getBoundingClientRect().right > right + 0.5).length };
    }, panel(A.id, 'bid'));
    ok('  the picker open in its cell: the Difference column still inside the drawer, the picker inside its cell, nothing scrolls sideways',
      openFit.boxScroll <= openFit.boxWidth && openFit.lastOut.length === 0 && openFit.formOut === 0, JSON.stringify(openFit));
    since = S.log.length;
    await p.evaluate(s => document.querySelector(s).click(), bpart(A.id, 'fixsave'));
    await p.waitForTimeout(400);
    ok('  it opens on the line the item is matched to (200 SILT FENCE), the item named on the screen; Save off until another is chosen, and pressing it sends nothing',
      opened.chosen === '200 SILT FENCE' && opened.saveOff === true && opened.name === 'SILT FENCE:' && !S.log.slice(since).some(e => /plan_(un)?match/.test(e.action || ''))
        && Boolean(await p.$(bpart(A.id, 'fix'))), JSON.stringify(opened));
    await p.selectOption(bpart(A.id, 'fix'), '');
    ok('  another chosen ("Not in the bid"): Save on', await p.evaluate(s => !document.querySelector(s).disabled, bpart(A.id, 'fixsave')));
    since = S.log.length;
    await p.click(bpart(A.id, 'fixsave'));
    await waitFor(() => S.log.slice(since).some(e => e.action === 'plan_unmatch'));
    await p.waitForFunction(s => { const el = document.querySelector(s); return el && /not in the bid \(2\)/.test(el.textContent); }, panel(A.id, 'bid'), { timeout: 8000 }).catch(() => {});
    const after = await text(p, panel(A.id, 'bid'));
    ok('  saved (plan_unmatch): the silt fence now "On the plans, not in the bid", set by hand', /not in the bid \(2\)/.test(after) && /SILT FENCE: 350 LF C-101 \(set by hand\)/.test(after),
      after.slice(-400));
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('a level 1 sees the comparison and changes nothing; sales has no row', async () => {
    let p = await open('l1');
    await openPanel(p, A.id, 'bid');
    await p.waitForSelector(panel(A.id, 'bid') + ' .lib-cmp table').catch(() => {});
    ok('a level 1: the job named and the table', /Linked to Sample North Field/.test(await text(p, panel(A.id, 'bid'))) && Boolean(await p.$(panel(A.id, 'bid') + ' .lib-cmp table')));
    ok('  no job picker, no Unlink, no "Match again", no "Change"', !(await p.$(bpart(A.id, 'job'))) && !(await p.$(bpart(A.id, 'unlink'))) && !(await p.$(bpart(A.id, 'match')))
      && !(await p.$(panel(A.id, 'bid') + ' button[aria-label^="Change the bid line"]')));
    await noMoney(p, 'a level 1');
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
    p = await open('sales');
    ok('sales: the set is not in its library, so no panels', !(await p.$(row(A.id))) && !(await p.$('.lib-bid')));
    await done(p);
  });

  await section('"Revisions": the older set chosen, compared by the reader, the changes as text', async () => {
    const p = await open('l3', { shot: true });
    await openPanel(p, A.id, 'diff');
    ok('opened: "No older revision chosen."', /No older revision chosen\./.test(await text(p, panel(A.id, 'diff'))), await text(p, panel(A.id, 'diff')));
    const groups = await p.evaluate(s => Array.from(document.querySelector(s).querySelectorAll('optgroup')).map(g => g.label + ': ' + Array.from(g.children).map(o => o.textContent).join('|')), bpart(A.id, 'older'));
    ok('  the older set offered among the other plan sets', groups.some(g => g.includes('Sample North Field Plans Rev 1')) && !groups.some(g => g.includes('Rev 2')), JSON.stringify(groups));
    await p.selectOption(bpart(A.id, 'older'), String(OLD.id));
    let since = S.log.length;
    await p.click(bpart(A.id, 'choose'));
    await p.waitForSelector(bpart(A.id, 'diffgo')).catch(() => {});
    ok('Choose: plan_replaces sent; "Replaces “Sample North Field Plans Rev 1”." and "Compare revisions"',
      S.log.slice(since).some(e => e.action === 'plan_replaces' && e.status === 200) && (await text(p, panel(A.id, 'diff'))).includes('Replaces “Sample North Field Plans Rev 1”.')
        && (await text(p, bpart(A.id, 'diffgo'))) === 'Compare revisions', await text(p, panel(A.id, 'diff')));
    since = S.log.length;
    await p.click(bpart(A.id, 'diffgo'));
    await waitFor(() => S.log.slice(since).some(e => e.action === 'plan_diff'));
    await p.waitForTimeout(300);
    ok('"Compare revisions": plan_diff sent once; the button gone while it waits', S.log.slice(since).filter(e => e.action === 'plan_diff' && e.status === 200).length === 1
      && !(await p.$(bpart(A.id, 'diffgo'))), await text(p, panel(A.id, 'diff')));
    await done(p);
    await drain();
    const q2 = await open('l1');
    await openPanel(q2, A.id, 'diff');
    await q2.waitForFunction(s => { const el = document.querySelector(s); return el && /sheets compared/.test(el.textContent); }, panel(A.id, 'diff'), { timeout: 8000 }).catch(() => {});
    const t = await text(q2, panel(A.id, 'diff'));
    ok('a level 1 reads it: "2 sheets compared: 1 changed, 1 unchanged, 0 added, 0 removed."', t.includes('2 sheets compared: 1 changed, 1 unchanged, 0 added, 0 removed.'), t);
    ok('  C-101\'s changes as text: the note 4 to 6 inch, 1,000 SY to 1,350 SY, the new revision row', /C-101 — SHEET 1 PLAN: changed/.test(t) && /4 INCH/.test(t) && /6 INCH/.test(t)
      && /1,000 SY to 1,350 SY/.test(t) && /ADDENDUM 1/.test(t), t);
    ok('  the model\'s sentence, its amount left out', t.includes('Topsoil goes from 4 to 6 inches') && !/25,000/.test(t), t);
    ok('  no "Choose", no "Clear", no "Compare again" for a level 1', !(await q2.$(bpart(A.id, 'choose'))) && !(await q2.$(bpart(A.id, 'clear'))) && !(await q2.$(bpart(A.id, 'diffgo'))));
    await noMoney(q2, 'the revisions');
    ok('  no purple; no script errors', await noPurple(q2, bid(A.id)) && q2.errors.length === 0, q2.errors.join(' | '));
    await shot(q2, 'link-2-revisions.png');
    await done(q2);
  });

  await section('"Revisions" for a login who cannot open the older set: a plain line, the older set never named', async () => {
    await q("UPDATE mathis_library_docs SET min_level = 'full' WHERE id = $1", [OLD.id]);
    try {
      const p = await open('l1');
      await openPanel(p, A.id, 'diff');
      const t = await text(p, panel(A.id, 'diff'));
      ok('a level 1 (the older set filed for level 3 only): "No older revision to show." (as for a set that replaces none), no error, no title of it',
        /No older revision to show\./.test(t) && !/No such document|could not be read|Rev 1/.test(t)
          && !(await p.$(panel(A.id, 'diff') + ' .err')), t);
      ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
      await done(p);
    } finally { await q("UPDATE mathis_library_docs SET min_level = 'basic' WHERE id = $1", [OLD.id]); }
  });

  await section('a phone (390 px): the panels stay inside the drawer', async () => {
    const p = await open('l3', { viewport: { width: 390, height: 844 }, phone: true });
    await openPanel(p, A.id, 'bid');
    await p.waitForSelector(panel(A.id, 'bid') + ' .lib-cmp table').catch(() => {});
    await openPanel(p, A.id, 'diff');
    const w = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
      over: Array.from(document.querySelectorAll('.lib-bid *')).filter(e => e.getBoundingClientRect().right > window.innerWidth + 1).length,
      table: Array.from(document.querySelectorAll('.lib-cmp')).every(e => e.getBoundingClientRect().right <= window.innerWidth + 1 && e.scrollWidth <= e.clientWidth),
      cols: Array.from(document.querySelectorAll('.lib-cmp th')).map(c => c.innerText.trim()),
      spill: Array.from(document.querySelectorAll('.lib-cmp th, .lib-cmp td')).filter(c => c.scrollWidth > c.clientWidth + 1).map(c => c.innerText.trim()) }));
    ok('nothing runs past the screen; the table\'s four columns read in it, no sideways scroll', w.sw <= w.cw && w.over === 0 && w.table && w.cols.length === 4 && w.spill.length === 0, JSON.stringify(w));
    const split = await splitFigures(p, panel(A.id, 'bid'));
    ok('  every figure on one line here too (123,456.78 and -24,691.53 among them)', split.length === 0, JSON.stringify(split));
    await shot(p, 'link-3-phone.png');
    await done(p);
  });

  await section('a link changed in another tab: Unlink and "Link instead" from the stale panel are refused, and the panel read again', async () => {
    const p = await open('l3');
    await openPanel(p, A.id, 'bid');
    await p.waitForSelector(bpart(A.id, 'unlink'));
    ok('(the panel shows the North Field link)', /Linked to Sample North Field \(#T-100\)/.test(await text(p, panel(A.id, 'bid'))));
    // Another tab links the set to the South Field.
    await q("UPDATE mathis_plan_sets SET job_id = 't-200' WHERE doc_id = $1", [A.id]);
    try {
      let since = S.log.length;
      await p.click(bpart(A.id, 'unlink'));
      await waitFor(() => S.log.slice(since).some(e => e.action === 'plan_unlink'));
      await p.waitForFunction(s => { const el = document.querySelector(s); return el && /Linked to Sample South Field/.test(el.textContent); }, panel(A.id, 'bid'), { timeout: 8000 }).catch(() => {});
      const un = S.log.slice(since).filter(e => e.action === 'plan_unlink');
      const t = await text(p, panel(A.id, 'bid'));
      const stored = (await q('SELECT job_id FROM mathis_plan_sets WHERE doc_id = $1', [A.id]))[0].job_id;
      ok('Unlink: refused (409), the other tab\'s link kept; the panel says why and shows the link as it is now, never "Unlinked."',
        un.length === 1 && un[0].status === 409 && stored === 't-200' && /changed meanwhile/.test(t) && /Linked to Sample South Field \(#T-200\)/.test(t)
          && !/Not linked to a job\./.test(t), JSON.stringify({ un: un.map(e => [e.status, e.json]), stored, t: t.slice(0, 300) }));
      // Another tab links it back to the North Field; this panel still shows
      // the South Field and offers "Link instead" for the North Field.
      await q("UPDATE mathis_plan_sets SET job_id = 't-100' WHERE doc_id = $1", [A.id]);
      await p.waitForFunction(s => { const el = document.querySelector(s); return el && el.options.length > 1; }, bpart(A.id, 'job'), { timeout: 8000 }).catch(() => {});
      await p.selectOption(bpart(A.id, 'job'), 't-100');
      since = S.log.length;
      await p.click(bpart(A.id, 'link'));
      await waitFor(() => S.log.slice(since).some(e => e.action === 'plan_link'));
      await p.waitForFunction(s => { const el = document.querySelector(s); return el && /Linked to Sample North Field/.test(el.textContent); }, panel(A.id, 'bid'), { timeout: 8000 }).catch(() => {});
      const lk = S.log.slice(since).filter(e => e.action === 'plan_link');
      ok('"Link instead" from the panel that showed the South Field: refused (409), nothing armed; the panel read again shows the North Field',
        lk.length === 1 && lk[0].status === 409 && /Linked to Sample North Field \(#T-100\)/.test(await text(p, panel(A.id, 'bid'))), JSON.stringify(lk.map(e => [e.status, e.json])));
      ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    } finally { await q("UPDATE mathis_plan_sets SET job_division = 'turf', job_id = 't-100' WHERE doc_id = $1", [A.id]); }
    await done(p);
  });

  await section('Unlink: the panel says so at once', async () => {
    const p = await open('l3');
    await openPanel(p, A.id, 'bid');
    await p.waitForSelector(bpart(A.id, 'unlink'));
    const since = S.log.length;
    await p.click(bpart(A.id, 'unlink'));
    await p.waitForFunction(s => { const el = document.querySelector(s); return el && /Not linked to a job\./.test(el.textContent); }, panel(A.id, 'bid'), { timeout: 8000 }).catch(() => {});
    ok('plan_unlink sent; "Not linked to a job.", the table gone', S.log.slice(since).some(e => e.action === 'plan_unlink' && e.status === 200)
      && /Not linked to a job\./.test(await text(p, panel(A.id, 'bid'))) && !(await p.$(panel(A.id, 'bid') + ' .lib-cmp')));
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('while a set\'s sheets are being read: no "Job and bid", no "Revisions" in its row', async () => {
    await q("UPDATE mathis_plan_sheets SET status = 'queued' WHERE doc_id = $1 AND seq = 2", [OLD.id]);
    try {
      const p = await open('l3');
      ok('a sheet of the older set waiting to be read: its row has no panels; the other set\'s row keeps them',
        Boolean(await p.$(row(OLD.id))) && !(await p.$(bid(OLD.id))) && Boolean(await p.$(bid(A.id))));
      ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
      await done(p);
    } finally { await q("UPDATE mathis_plan_sheets SET status = 'read' WHERE doc_id = $1 AND seq = 2", [OLD.id]); }
  });

  await section('the new page with the widget a browser may still hold (' + BASE_WIDGET + '\'s mathis.js)', async () => {
    const since = S.log.length;
    let ancestor = false;
    try { execFileSync('git', ['merge-base', '--is-ancestor', BASE_WIDGET, 'HEAD'], { cwd: ROOT, stdio: 'ignore' }); ancestor = true; } catch { ancestor = false; }
    ok('(the older widget comes from a commit this branch is built on, so any clone of it has it)', ancestor, BASE_WIDGET);
    const p = await open('l3', { widget: 'base' });
    ok('(the older widget was served: it has no planCompare)', !(await p.evaluate(() => typeof window.Mathis.library.planCompare === 'function')));
    ok('no "Job and bid", no "Revisions"; the set\'s row as before', Boolean(await p.$(row(A.id))) && !(await p.$('.lib-bid')));
    ok('  nothing of the new endpoints asked for', !S.log.slice(since).some(e => /compare=1|plan_jobs=1|diff=1/.test(e.url)));
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('"Revisions" after another tab deleted the older set: the refusal reads the library again, so the deleted set is no longer offered', async () => {
    // The comparison out of date (a sheet read again), so "Compare again" shows.
    await q("UPDATE mathis_plan_reviews SET covered_hash = 'stand-in-old' WHERE doc_id = $1 AND kind = 'diff'", [A.id]);
    const p = await open('l3');
    await openPanel(p, A.id, 'diff');
    await p.waitForSelector(bpart(A.id, 'diffgo')).catch(() => {});
    ok('(the newer set replaces Rev 1; "Compare again" offered)', (await text(p, panel(A.id, 'diff'))).includes('Replaces “Sample North Field Plans Rev 1”.') && Boolean(await p.$(bpart(A.id, 'diffgo'))),
      await text(p, panel(A.id, 'diff')));
    // Another tab deletes Rev 1.
    await q('DELETE FROM mathis_library_docs WHERE id = $1', [OLD.id]);
    const since = S.log.length;
    await p.click(bpart(A.id, 'diffgo'));
    await waitFor(() => S.log.slice(since).some(e => e.action === 'plan_diff'));
    await waitFor(() => S.log.slice(since).some(e => e.method === 'GET' && e.url === '/api/ai/mathis-library'), 4000);
    await p.waitForTimeout(600);
    const refused = S.log.slice(since).filter(e => e.action === 'plan_diff');
    const groups = await p.evaluate(s => { const el = document.querySelector(s); return el ? Array.from(el.querySelectorAll('option')).map(o => o.textContent) : null; }, bpart(A.id, 'older'));
    ok('"Compare again": refused (409); the library read again; Rev 1 no longer offered among the other plan sets',
      refused.length === 1 && refused[0].status === 409 && S.log.slice(since).some(e => e.method === 'GET' && e.url === '/api/ai/mathis-library')
        && !(groups || []).some(g => /Rev 1/.test(g)), JSON.stringify({ refused: refused.map(e => [e.status, e.json]), groups, t: (await text(p, panel(A.id, 'diff'))).slice(0, 200) }));
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('no money in any answer the page received, for any login', async () => {
    const answers = S.log.filter(e => e.json != null);
    const bad = answers.filter(e => MONEY.test(e.json) || MONEY_KEY.test(e.json) || /4\.5\b|9\.25|412000/.test(e.json));
    ok('none of ' + answers.length + ' answers holds a "$", a cents, cost, price or tokens field, or a unit cost', answers.length > 15 && bad.length === 0,
      bad.slice(0, 3).map(e => e.who + ' ' + e.method + ' ' + e.url + ' ' + (e.json.match(/.{0,60}(\$|cent|cost|token|price|amount|4\.5|9\.25|412000).{0,60}/i) || [''])[0]).join(' | '));
    ok('  the comparison answers among them', answers.some(e => /"compare":\{/.test(e.json) && /"bidQuantity":1200/.test(e.json)));
  });

  for (const p of opened) await p.context().close().catch(() => {});
  await browser.close();
  server.close();
  jobsData._deps.jobDivision = realJobDivision;
  try {
    await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
    await q('DELETE FROM mathis_plan_spend WHERE company_code = $1', [CO]);
    await q('DELETE FROM mathis_plan_reader WHERE company_code = $1', [CO]);
    await q("DELETE FROM users WHERE username LIKE 'plk-%'");
    await q('DELETE FROM companies WHERE code = $1', [CO]);
  } catch {}
  await pool.end();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  return failed ? 1 : 0;
}

module.exports = { main };
