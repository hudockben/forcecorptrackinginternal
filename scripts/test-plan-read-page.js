#!/usr/bin/env node
'use strict';
/**
 * Reading a plan set's sheets as pictures, in the Mathis page's Library
 * drawer (mathis.html over mathis.js, widget m9), in a real browser, against
 * the REAL library endpoint (api/ai/mathis-library.js and the reader's
 * actions in api/lib/mathis-plans.js) over the real Neon driver, its HTTP hop
 * bridged to a local Postgres test database.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a test database>
 *      PW_CHROMIUM=/opt/pw-browsers/chromium node scripts/test-plan-read-page.js
 *      (skips cleanly when playwright is not installed; refuses a database
 *      whose name lacks "test"). It applies auth-schema.sql and
 *      neon-schema.sql itself, and makes and removes its own company (PRP)
 *      and logins. SHOTS=<folder> also saves preview pictures there (invented
 *      data, a banner says so).
 *
 * Nothing here reaches a model or the network: the reader never runs. A
 * sheet's state (waiting, being read, could not be read) is set in the
 * tables, and a sheet read lands through the server's own landRecord with
 * an invented record; ANTHROPIC_API_KEY is removed before anything loads.
 *
 * The owner's words (2026-12-17): "i dont want it will cost $15 to read 15
 * pages anymore in the ai console". What it holds the drawer to:
 *   - "Read every sheet" only where the reader is on and this login may
 *     start it; its confirm in sheets and time ("Read all 5 sheets? It takes
 *     about 5–10 minutes."), never money; dismissed, nothing is sent;
 *   - reader off (the deployment's switch or the company's row): a muted
 *     "Reading sheets as pictures isn’t turned on yet." and no button; the
 *     server refusing because it was turned off meanwhile, said, and drawn;
 *   - a login who can see but not start: "Reading the drawn notes needs a
 *     level 3 in Turf Management." (a set filed for the whole company: a
 *     company admin; a private set: its own level 3 owner); sales sees no set;
 *   - progress "Reading sheets: 2 of 5" with what is being read, waiting or
 *     getting a closer look; the pause's sentence as the server gives it;
 *     Pause and Continue for whoever may manage it (no Continue while
 *     today's limit holds); sheets that could not be read with their reason
 *     and "Read again"; "Read the 2 sheets left";
 *   - the sheet list: a small preview per sheet (fetched with the login's
 *     header, only once in view or within 160 px below the drawer list's
 *     foot, with alt text; nothing where there is none),
 *     "read" in green beside "text only" and "not read", "Read again" with a
 *     "word for word" choice, "View what was read" as plain text in a box
 *     that scrolls (markup in it stays text);
 *   - the progress poll: GET ?id=N every 20 s while a set shown is queued or
 *     being read and the tab is visible; none while hidden (one at once on
 *     coming back, but not at every quick switch: none within 5 s of the
 *     last), none once done or paused, none with the drawer closed; a read
 *     asked before Pause (or while it waits) never drawn over its answer;
 *   - a refusal said once on screen: where the row drawn again already says
 *     it (the reader off, the level lowered), not a second time under it;
 *     "Read again" refused at a sheet (being read just now) stays there
 *     after the form goes, until the sheet can be read again;
 *   - a preview whose bytes do not draw: no broken image, no frame;
 *   - the focus kept on its button over a poll, put where it makes sense
 *     after each action; a live region that says what happened once, never
 *     at every poll; all of it at 390 px, the small links 24 px tall;
 *   - no "$" and no "cent" anywhere in the drawer's text or in any answer
 *     the page received, for every login;
 *   - the widget a browser may still hold (m8: none of the m9 calls) shows
 *     the progress and offers nothing it cannot do; a tab left open on the
 *     step-1 page (0dc3c19) keeps working against this server.
 *
 * The test runs against whatever files sit beside it: copied into a
 * worktree of an older commit, it runs against that commit's page, widget
 * and endpoint (and fails there).
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);
delete process.env.ANTHROPIC_API_KEY;
delete process.env.PLAN_READER_ENABLED;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-plan-read-page';
process.env.DATABASE_URL = 'postgres://prp:test@ep-plan-read-page-test.us-east-2.aws.neon.tech/neondb';

const CO = 'PRP';
const HOSTILE = '<img src=x onerror="window.__pwned=1">SAMPLE <b>BOLD</b> PLAN';
const READER_OFF = 'Reading sheets as pictures isn’t turned on yet.';
const PAUSED = 'Reading paused. A level 3 can let it continue.';
const DAY_LIMIT = 'Reading paused: today\'s reading limit is reached. It picks up again tomorrow.';
const SET_LIMIT = 'Reading paused at this set\'s limit. A level 3 can let it continue.';
const GREEN_TAG = 'rgb(22, 101, 52)';
// Money: a dollar sign, the word cent(s), or a field named for cents
// (estimateCents, cap_cents). Not "Safety Center", a division's name.
const MONEY = /\$|\b[Cc]ents?\b|[a-z_]Cents?\b|_cents?\b|\bcents?_/;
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

  // ── The database, the real endpoint ──────────────────────────────────────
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
  const handler = require(root('api/ai/mathis-library.js'));
  lib._deps.docOcr = () => ({ ocrDocument: async () => { throw new Error('the scan reader must never be reached'); } });
  const quiet = { info: console.info, error: console.error };

  // The schema, as every deploy applies it.
  const statementsIn = file => fs.readFileSync(root(file), 'utf8').split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
    .split(';').map(s => s.trim()).filter(Boolean);
  for (const s of [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')]) {
    try { await pool.query(s); } catch (e) { /* reported below if anything this needs is missing */ }
  }

  await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]).catch(() => {});
  await q("DELETE FROM users WHERE username LIKE 'prp-%'");
  await q('DELETE FROM companies WHERE code = $1', [CO]);
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Plan Readers', '{turf,paving}')", [CO]);
  const U = {};
  const mkUser = async (key, divisionRoles, role = 'level1', platform = false) => {
    const username = 'prp-' + key;
    const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
      VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`, [username, CO, role, divisionRoles ? JSON.stringify(divisionRoles) : null, platform]);
    const id = Number(r[0].id);
    U[key] = { id, username, token: jwt.sign({ userId: id, username, companyCode: CO }, process.env.JWT_SECRET) };
  };
  await mkUser('l3', { turf: 'level3' }, 'level3');
  await mkUser('l1', { turf: 'level1' }, 'level1');
  await mkUser('l2', { turf: 'level2' }, 'level2');
  await mkUser('paving3', { paving: 'level3', turf: 'level1' }, 'level3');
  // A company admin: the account-wide role is the turf role where there is one, so none here.
  await mkUser('coAdmin', { paving: 'level1' }, 'admin');
  await mkUser('platform', { turf: 'level1' }, 'level1', true);
  await mkUser('privFull', { turf: 'level1', paving: 'level3' }, 'level3');
  await mkUser('privBasic', { turf: 'level2' }, 'level2');
  await mkUser('sales', { turf: 'sales' }, 'level1');
  // A level 3 whose level the test lowers while the drawer is open.
  await mkUser('down3', { turf: 'level3' }, 'level3');
  const whoOf = new Map(Object.entries(U).map(([k, u]) => [u.token, k]));

  // A plan set as the first step leaves one: its sheets 'stored', their
  // parts, its chunks numbered the first step's way (1..n).
  let made = 0;
  async function mkSet({ title, n = 5, visibility = 'division', division = 'turf', minLevel = 'basic', owner = U.l3, titles = {} }) {
    made++;
    const d = (await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
        content_type, kind, size_bytes, part_count, status, pages)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, 'plans', 4000, 0, 'ready', $9) RETURNING id`,
    [CO, owner.id, owner.username, visibility, visibility === 'division' ? division : null, minLevel, title, lib.PLAN_CONTENT_TYPE, n]))[0];
    const docId = Number(d.id);
    await q(`INSERT INTO mathis_plan_sets (doc_id, company_code, stage, sheet_count, total_bytes, chunk_layout) VALUES ($1, $2, 'ready', $3, 4000, 1)`, [docId, CO, n]);
    const rows = [];
    for (let i = 1; i <= n; i++) {
      const bytes = Buffer.from(`%PDF-1.7 stand-in sheet ${made}-${i}`);
      const text = `GENERAL NOTES SHEET ${i}. REMOVE EXISTING TURF AND REGRADE.`;
      const r = (await q(`INSERT INTO mathis_plan_sheets (doc_id, company_code, seq, source_name, size_bytes, sha256, part_count,
          width_pt, height_pt, rotation, text_words, text_layer, scan, sheet_number, sheet_title, project_title, status, title_block)
        VALUES ($1, $2, $3, $4, $5, $6, 1, 2592, 1728, 0, 40, $7, FALSE, $8, $9, $10, 'stored', $11) RETURNING id`,
      [docId, CO, i, `Sample sheet ${i}.pdf`, bytes.length, crypto.createHash('sha256').update(bytes).digest('hex'), text,
        `C-${made}0${i}`, titles[i] || `SHEET ${i} PLAN`, title, JSON.stringify({ number: `C-${made}0${i}`, title: titles[i] || `SHEET ${i} PLAN` })]))[0];
      await q('INSERT INTO mathis_plan_sheet_parts (sheet_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [r.id, CO, bytes]);
      rows.push({ id: Number(r.id), seq: i, sheet_number: `C-${made}0${i}`, sheet_title: titles[i] || `SHEET ${i} PLAN`, text_layer: text, scan: false,
        problem: null, text_cut: false, source_name: `Sample sheet ${i}.pdf`, project_title: title, record: null });
    }
    const chunks = plans._test.chunksFor(title, rows).map((c, i) => ({ ...c, chunkNo: i + 1 }));
    for (const c of chunks) {
      await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, $4, $5)', [docId, CO, c.chunkNo, c.page, c.body]);
    }
    await q('UPDATE mathis_library_docs SET text_chars = $2 WHERE id = $1', [docId, chunks.reduce((k, c) => k + c.body.length, 0)]);
    return { id: docId, title, n, sheets: rows };
  }
  const sheetId = async (docId, seq) => Number((await q('SELECT id FROM mathis_plan_sheets WHERE doc_id = $1 AND seq = $2', [docId, seq]))[0].id);
  // What the reader sends back, invented: a long set of notes (so what was
  // read scrolls), a quantity, and a callout with markup in it.
  const recordFor = seq => ({
    sheet_kind: 'civil site plan',
    title_block: { sheet_number: { value: `C-X0${seq}`, source: 'text', sure: true } },
    notes: Array.from({ length: 40 }, (x, i) => ({ label: `${i + 1}.`, text: `PROVIDE 4 INCH TOPSOIL AND SEED ALL DISTURBED AREAS, ITEM ${i + 1} OF SHEET ${seq}.`,
      verbatim: true, standard_boilerplate: false, where: { x: 30, y: 2 + i * 0.2, w: 5, h: 0.2, place: 'upper right' } })),
    stated_quantities: [{ item: 'TOPSOIL', as_written: '1,200 SY', where: { x: 10, y: 12, w: 2, h: 0.3, place: 'middle' }, sure: true }],
    callouts: [{ text: HOSTILE, where: { x: 18, y: 9, w: 3, h: 0.3, place: 'middle' } },
      { text: 'BID ITEM 7 @ 4,500.00, CONTACT CASEY SAMPLE AT [contact removed]', where: { x: 20, y: 9, w: 3, h: 0.3, place: 'middle' } }],
  });
  let JPEG = null;
  async function land(docId, seq, { preview = true, zoomNext = false, verbatim = false, jpeg = null } = {}) {
    const id = await sheetId(docId, seq);
    const out = await plans.landRecord(sql, CO, { sheetId: id, statuses: ['stored', 'queued', 'reading', 'failed', 'read'], record: recordFor(seq),
      version: 1, mode: 'whole', density: 300, verbatim, zoomNext });
    if (preview) {
      await q(`INSERT INTO mathis_plan_previews (sheet_id, company_code, bytes, width, height) VALUES ($1, $2, $3, 600, 400)
        ON CONFLICT (sheet_id) DO UPDATE SET bytes = EXCLUDED.bytes`, [id, CO, jpeg || JPEG]);
    }
    return out.landed;
  }
  const setStatus = (docId, seqs, status, extra = {}) => q(`UPDATE mathis_plan_sheets SET status = $3, step = $4, error = $5,
      claim_token = CASE WHEN $3 = 'reading' THEN 'tok-page' ELSE NULL END, claimed_at = CASE WHEN $3 = 'reading' THEN NOW() ELSE NULL END
    WHERE doc_id = $1 AND seq = ANY($2::int[])`, [docId, seqs, status, extra.step || 'read', extra.error || null]);
  const sheetRows = docId => q('SELECT seq, status, step, verbatim, error FROM mathis_plan_sheets WHERE doc_id = $1 ORDER BY seq', [docId]);
  const readerRow = enabled => q(`INSERT INTO mathis_plan_reader (company_code, enabled) VALUES ($1, $2)
    ON CONFLICT (company_code) DO UPDATE SET enabled = EXCLUDED.enabled`, [CO, enabled]);
  const nyToday = () => (lib.nyDay ? lib.nyDay() : new Date().toISOString().slice(0, 10));

  // ── The server: the page's files and the real endpoint ──────────────────
  // faults: { when(request), then one of status + json (answered so,
  // without the endpoint), or holdAfter: ms (the endpoint runs, `handled`
  // is set, and its answer is held that long) }; each used once.
  const S = { log: [], widget: 'current', pvLive: 0, pvMax: 0, faults: [] };
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
  const send = (res, code, type, body) => { if (res.destroyed) return; res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const sendJson = (res, code, body) => send(res, code, 'application/json', JSON.stringify(body));
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p === '/api/ai/mathis-module') {
      if (u.searchParams.get('catalog')) return sendJson(res, 200, { fieldOnly: false, divisions: [{ division: 'turf', name: 'Turf Management', level: 'full', means: 'stand-in', narrows: true }], datasets: [{ key: 'jobs', label: 'Jobs', bestTier: 'full' }] });
      if (u.searchParams.get('pulse')) return sendJson(res, 200, { asOf: new Date().toISOString(), divisions: [] });
      return sendJson(res, 200, { threads: [] });
    }
    if (p === '/api/ai/mathis-library') {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      let body;
      if (chunks.length) { try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = Buffer.concat(chunks).toString('utf8'); } }
      const query = Object.fromEntries(u.searchParams.entries());
      const auth = String(req.headers.authorization || '');
      const who = whoOf.get(auth.replace(/^Bearer /, '')) || '?';
      const isPv = /[?&]preview=1/.test(req.url);
      const fault = S.faults.find(f => f.when({ who, method: req.method, url: req.url, action: body && body.action, body }));
      if (fault) S.faults.splice(S.faults.indexOf(fault), 1);
      if (fault && fault.status) {
        S.log.push({ who, method: req.method, url: req.url, action: body && body.action, body, status: fault.status, auth: /^Bearer \S+/.test(auth), t: Date.now(), fault: true, json: JSON.stringify(fault.json) });
        return sendJson(res, fault.status, fault.json);
      }
      if (isPv) { S.pvLive++; S.pvMax = Math.max(S.pvMax, S.pvLive); }
      const r = { statusCode: 200, headers: {}, body: undefined, raw: undefined };
      r.setHeader = (k, v) => { r.headers[k] = v; };
      r.status = c => { r.statusCode = c; return r; };
      r.json = b => { r.body = b; return r; };
      r.end = b => { r.raw = b === undefined ? null : b; return r; };
      console.info = () => {};
      console.error = () => {};
      try { await handler({ method: req.method, headers: req.headers, query, body }, r); }
      catch (e) { r.statusCode = 500; r.body = { error: 'crash: ' + e.message }; }
      finally { console.info = quiet.info; console.error = quiet.error; if (isPv) setTimeout(() => { S.pvLive--; }, 0); }
      if (fault && fault.holdAfter) { fault.handled = true; await new Promise(r => setTimeout(r, fault.holdAfter)); }
      const entry = { who, method: req.method, url: req.url, action: body && body.action, body, status: r.statusCode, auth: /^Bearer \S+/.test(auth), t: Date.now() };
      if (r.body !== undefined) {
        entry.json = JSON.stringify(r.body);
        S.log.push(entry);
        return sendJson(res, r.statusCode, r.body);
      }
      entry.type = r.headers['Content-Type'];
      entry.bytes = r.raw ? r.raw.length : 0;
      S.log.push(entry);
      if (res.destroyed) return;
      res.writeHead(r.statusCode, r.headers);
      return res.end(r.raw || undefined);
    }
    if (p === '/mathis.js' && S.widget === 'm8') {
      // The widget a browser may still hold: none of m9's calls.
      const src = fs.readFileSync(root('mathis.js'), 'utf8')
        .replace(/\b(get|planRead|planPause|planContinue|planRereadSheet|planSheetRecord|planSheetPreview): function/g, (m, k) => '_no_' + k + ': function');
      return send(res, 200, types['.js'], src);
    }
    // A tab left open on the step-1 page (0dc3c19, widget m8).
    if (p.startsWith('/old/')) {
      const rel = p.slice(5);
      const src = rel === 'mathis.html' || rel === 'mathis.js' ? gitShow('0dc3c19:' + rel) : null;
      if (src) return send(res, 200, types[path.extname(rel)], src);
      const f = path.join(ROOT, rel);
      if (f.startsWith(ROOT) && fs.existsSync(f) && fs.statSync(f).isFile()) return send(res, 200, types[path.extname(f)] || 'application/octet-stream', fs.readFileSync(f));
      return send(res, 404, 'text/plain', '');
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
      for (let i = 0; i < 14; i++) { g.moveTo(40 + i * 36, 60); g.lineTo(70 + i * 36, 330); }
      g.stroke();
      g.strokeRect(430, 300, 140, 70);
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
    p.who = user;
    p.setDefaultTimeout(10000);
    p.errors = [];
    p.dialogs = [];
    p.dialogPlan = 'accept';
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.on('dialog', d => { p.dialogs.push({ type: d.type(), message: d.message() }); (p.dialogPlan === 'dismiss' ? d.dismiss() : d.accept()).catch(() => {}); });
    await p.clock.install();
    await p.addInitScript(tok => {
      localStorage.setItem('fct_token', tok);
      localStorage.setItem('fct_user', JSON.stringify({ username: 'sample.user' }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
      // This container's headless Chromium never hides a tab: the test does.
      let hidden = false;
      Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get() { return hidden ? 'hidden' : 'visible'; } });
      Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get() { return hidden; } });
      window.__setHidden = h => { hidden = h; document.dispatchEvent(new Event('visibilitychange')); };
      // Every announcement of the reading's live region, in order.
      window.__said = [];
      document.addEventListener('DOMContentLoaded', () => {
        const el = document.getElementById('libReadLive');
        if (el) new MutationObserver(() => { if (el.textContent) window.__said.push(el.textContent); }).observe(el, { childList: true, characterData: true, subtree: true });
      });
    }, U[user].token);
    await p.goto(base + (o.old ? '/old/mathis.html' : '/mathis.html'));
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
    // The listing answered and was drawn (a login with no library has no rows).
    await waitFor(() => S.log.slice(before).some(e => e.method === 'GET' && e.url === '/api/ai/mathis-library'));
    await p.waitForTimeout(250);
  }
  const done = async p => { await p.context().close(); };
  const row = id => '#libList > li[data-key="d:' + id + '"]';
  const text = (p, sel) => p.evaluate(s => { const el = document.querySelector(s); return el ? el.textContent : null; }, sel);
  const visible = (p, sel) => p.evaluate(s => { const el = document.querySelector(s); return Boolean(el) && !el.hidden && el.getClientRects().length > 0; }, sel);
  const block = id => row(id) + ' > .lib-read';
  const part = (id, name) => block(id) + ' [data-rpart="' + name + '"]';
  const focusIs = (p, sel) => p.evaluate(s => document.activeElement === document.querySelector(s), sel);
  async function waitFor(fn, ms = 8000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise(r => setTimeout(r, 40)); }
    return false;
  }
  const getsOf = (id, since = 0) => S.log.slice(since).filter(e => e.method === 'GET' && e.url === '/api/ai/mathis-library?id=' + id);
  const posts = (action, since = 0) => S.log.slice(since).filter(e => e.method === 'POST' && e.action === action);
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
  // One poll: the clock moved past the 20 s, the GET answered and drawn.
  async function poll(p, id, { expect = true } = {}) {
    const since = S.log.length;
    await p.clock.fastForward(20100);
    const got = await waitFor(() => getsOf(id, since).length > 0, expect ? 6000 : 1200);
    await p.waitForTimeout(250);
    return got;
  }
  // No money: the drawer's words now, every confirm so far.
  async function noMoney(p, label) {
    const words = await p.evaluate(() => document.getElementById('libDrawer').textContent + ' ' + Array.from(document.querySelectorAll('#libDrawer [aria-label], #libDrawer img')).map(e => (e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('alt') || '')).join(' '));
    const said = await p.evaluate(() => (window.__said || []).join(' '));
    const dialogs = p.dialogs.map(d => d.message).join(' ');
    ok(label + ': no "$" and no cents in the drawer, its announcements or its confirms', !/\$|\bcents?\b/i.test(words + ' ' + said + ' ' + dialogs),
      ((words + said + dialogs).match(/.{0,40}(\$|\bcents?\b).{0,40}/i) || [''])[0]);
  }

  let A, B, C, D, E;
  try {
    A = await mkSet({ title: 'Sample Ballfield Plans', n: 5, titles: { 2: HOSTILE } });
    B = await mkSet({ title: 'Sample Company Plans', n: 3, visibility: 'company', owner: U.coAdmin });
    C = await mkSet({ title: 'Sample Private Plans', n: 2, visibility: 'private', minLevel: 'basic', owner: U.privFull });
    D = await mkSet({ title: 'Sample Private Set Two', n: 2, visibility: 'private', minLevel: 'basic', owner: U.privBasic });
    E = await mkSet({ title: 'Sample Long Plans', n: 24 });
  } catch (e) {
    ok('the stand-in plan sets are made in the tables', false, e && e.message);
  }

  // ── Off by default ──────────────────────────────────────────────────────
  await section('off by default: the switch, then the company\'s own row', async () => {
    let p = await open('l3');
    ok('a set read from its text layer only: "Plan set · 5 sheets · text only"', (await text(p, row(A.id) + ' .lib-m')).startsWith('Plan set · 5 sheets · text only · '), await text(p, row(A.id) + ' .lib-m'));
    ok('the deployment\'s switch off: the muted line, and no "Read every sheet"', (await text(p, part(A.id, 'off'))) === READER_OFF
      && !(await p.$(part(A.id, 'start'))) && await p.evaluate(s => getComputedStyle(document.querySelector(s)).color === 'rgb(91, 101, 114)', part(A.id, 'off')));
    await done(p);
    process.env.PLAN_READER_ENABLED = '1';
    await readerRow(false);
    p = await open('l3');
    ok('the switch on, the company\'s row off: still the muted line, no button', (await text(p, part(A.id, 'off'))) === READER_OFF && !(await p.$(part(A.id, 'start'))));
    ok('  nothing is read in the background: no progress reads', await (async () => { const since = S.log.length; await p.clock.fastForward(61000); await p.waitForTimeout(300); return getsOf(A.id, since).length === 0; })());
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
    await readerRow(true);
  });

  // ── Starting ────────────────────────────────────────────────────────────
  let p3;
  await section('a level 3: "Read every sheet", a confirm in sheets and time, never money', async () => {
    p3 = await open('l3', { shot: true });
    ok('"Read every sheet", in the accent, under the set\'s row', (await text(p3, part(A.id, 'start'))) === 'Read every sheet'
      && await p3.evaluate(s => getComputedStyle(document.querySelector(s)).backgroundColor === 'rgb(21, 128, 61)', part(A.id, 'start')));
    ok('  nothing else in the block: no line, no progress', await p3.evaluate(s => document.querySelector(s).children.length === 1, block(A.id)));
    ok('  the set\'s other actions as before (Sheets first)', (await p3.evaluate(r => document.querySelector(r + ' .lib-acts .btn').textContent, row(A.id))) === 'Sheets');
    // The keyboard reaches it.
    await p3.evaluate(s => { const b = document.querySelector(s); const prev = b.closest('li').querySelector('.lib-t'); prev.tabIndex = -1; prev.focus(); }, part(A.id, 'start'));
    await p3.keyboard.press('Tab');
    const ring = await p3.evaluate(() => ({ t: document.activeElement.textContent, s: getComputedStyle(document.activeElement).boxShadow, o: getComputedStyle(document.activeElement).outlineColor }));
    ok('  Tab reaches it, with the green ring', ring.t === 'Read every sheet' && (ring.s.includes('21, 128, 61') || ring.o === 'rgb(21, 128, 61)'), JSON.stringify(ring));
    await shot(p3, '1-read-every-sheet.png');
    // Dismissed: nothing is sent.
    p3.dialogPlan = 'dismiss';
    const since = S.log.length;
    await p3.keyboard.press('Enter');
    await p3.waitForTimeout(300);
    const d0 = p3.dialogs[p3.dialogs.length - 1] || {};
    ok('Enter asks first, in sheets and time: "Read all 5 sheets? It takes about 5–10 minutes."', d0.type === 'confirm' && d0.message === 'Read all 5 sheets? It takes about 5–10 minutes.', JSON.stringify(d0));
    ok('  no amount in it', !/\$|\bcents?\b|\d+\.\d\d/.test(d0.message || ''));
    ok('  dismissed: nothing sent, the focus stays on the button', posts('plan_read', since).length === 0 && await focusIs(p3, part(A.id, 'start')));
    // Accepted.
    p3.dialogPlan = 'accept';
    await p3.keyboard.press('Enter');
    await p3.waitForSelector(part(A.id, 'progress'));
    const after = await p3.evaluate(id => {
      const b = document.querySelector('#libList > li[data-key="d:' + id + '"] > .lib-read');
      return { head: b.querySelector('[data-rpart="progress"]').textContent, now: (b.querySelector('[data-rpart="now"]') || {}).textContent,
        btns: Array.from(b.querySelectorAll('button')).map(x => x.textContent), focus: document.activeElement.textContent,
        said: window.__said.slice(), bar: Boolean(b.querySelector('.lib-bar[aria-hidden="true"]')) };
    }, A.id);
    ok('confirmed: plan_read sent once, for this set', posts('plan_read', since).length === 1 && posts('plan_read', since)[0].body.id === A.id);
    ok('  "Reading sheets: 0 of 5", "5 waiting", a bar the words already say (hidden from readers)', after.head === 'Reading sheets: 0 of 5' && after.now === '5 waiting' && after.bar, JSON.stringify(after));
    ok('  Pause in place of the button, and the focus on it', JSON.stringify(after.btns) === '["Pause"]' && after.focus === 'Pause', JSON.stringify(after));
    ok('  said once: "Reading started: 5 sheets waiting to be read. It takes about 5–10 minutes."', after.said.length === 1 && after.said[0] === 'Reading started: 5 sheets waiting to be read. It takes about 5–10 minutes.', JSON.stringify(after.said));
    ok('  every sheet queued in the tables', (await sheetRows(A.id)).every(r => r.status === 'queued'));
    ok('  drawn in place: the list was not read again for it', S.log.slice(since).filter(e => e.method === 'GET' && e.url === '/api/ai/mathis-library').length === 0);
    await noMoney(p3, 'starting');
    await shot(p3, '2-reading-started.png');
  });

  // ── The progress poll ──────────────────────────────────────────────────
  await section('the progress: read again every 20 s while being read and the tab is visible', async () => {
    const p = p3;
    let since = S.log.length;
    await p.clock.fastForward(15000);
    await p.waitForTimeout(400);
    ok('not before 20 s', getsOf(A.id, since).length === 0);
    await land(A.id, 1);
    await land(A.id, 2, { preview: false });
    await setStatus(A.id, [3], 'reading');
    const pauseEl = await p.$(part(A.id, 'pause'));
    await p.focus(part(A.id, 'pause'));
    since = S.log.length;
    await p.clock.fastForward(5100);
    ok('at 20 s: GET ?id=N for the set, with the login\'s header', await waitFor(() => getsOf(A.id, since).length === 1) && getsOf(A.id, since)[0].auth);
    await p.waitForFunction(s => /2 of 5/.test((document.querySelector(s) || {}).textContent || ''), part(A.id, 'progress'));
    const st = await p.evaluate(id => {
      const li = document.querySelector('#libList > li[data-key="d:' + id + '"]');
      const b = li.querySelector('.lib-read');
      return { head: b.querySelector('[data-rpart="progress"]').textContent, now: b.querySelector('[data-rpart="now"]').textContent,
        meta: li.querySelector('.lib-m').textContent, ocr: (li.querySelector('.lib-ocr') || {}).textContent,
        bar: b.querySelector('.lib-bar span').style.width, said: window.__said.length };
    }, A.id);
    ok('  "Reading sheets: 2 of 5", "1 being read now · 2 waiting"', st.head === 'Reading sheets: 2 of 5' && st.now === '1 being read now · 2 waiting', JSON.stringify(st));
    ok('  the row\'s line: "Plan set · 5 sheets · 2 read", and the pictures\' warning', st.meta.startsWith('Plan set · 5 sheets · 2 read · ') && st.ocr === 'Notes read from the sheets’ pictures — figures can be misread.', JSON.stringify(st));
    ok('  the bar moved (40%)', st.bar === '40%', st.bar);
    ok('  the focus is still on the same Pause button (kept, not drawn anew)', await p.evaluate(el => document.activeElement === el, pauseEl));
    ok('  nothing said for a count that moved', st.said === 1, String(st.said));
    // A sheet getting a closer look.
    await land(A.id, 3, { zoomNext: true });
    ok('the next poll 20 s later', await poll(p, A.id));
    ok('  a sheet read, with a closer look to come: counted read, and said beside', (await text(p, part(A.id, 'progress'))) === 'Reading sheets: 3 of 5'
      && (await text(p, part(A.id, 'now'))) === '2 waiting · a closer look at 1 read sheet', await text(p, part(A.id, 'now')));
    // Hidden: no reads; back, one at once.
    await p.evaluate(() => window.__setHidden(true));
    since = S.log.length;
    await p.clock.fastForward(65000);
    await p.waitForTimeout(400);
    ok('a hidden tab: no progress reads (65 s)', getsOf(A.id, since).length === 0);
    await p.evaluate(() => window.__setHidden(false));
    ok('  back on the tab: read at once', await waitFor(() => getsOf(A.id, since).length === 1, 3000));
    await p.waitForTimeout(200);
    since = S.log.length;
    await p.clock.fastForward(20100);
    ok('  then every 20 s again', await waitFor(() => getsOf(A.id, since).length === 1));
    // The drawer closed: none.
    await p.waitForTimeout(200);
    await p.click('#closeLibrary');
    since = S.log.length;
    await p.clock.fastForward(65000);
    await p.waitForTimeout(400);
    ok('the drawer closed: no progress reads', getsOf(A.id, since).length === 0, JSON.stringify(getsOf(A.id, since).map(e => e.url)));
    await openDrawer(p);
    since = S.log.length;
    ok('  opened again: they carry on', await poll(p, A.id));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
  });

  // ── The sheet list ─────────────────────────────────────────────────────
  await section('the sheet list while it is read: previews, "read", what was read', async () => {
    const p = p3;
    const since = S.log.length;
    await p.click(row(A.id) + ' [data-part="sheets"]');
    await p.waitForFunction(r => document.querySelectorAll(r + ' .lib-sheets li').length === 5, row(A.id));
    await p.waitForFunction(r => ['1', '3'].every(k => { const i = document.querySelector(r + ' .lib-sheets li[data-seq="' + k + '"] img'); return i && i.complete && i.naturalWidth > 0; }), row(A.id));
    const L = await p.evaluate(r => {
      const box = document.querySelector(r + ' .lib-sheetsf');
      const items = Array.from(box.querySelectorAll('.lib-sheets > li')).map(li => ({
        seq: li.dataset.seq, tag: li.querySelector('.lib-tag').textContent, color: getComputedStyle(li.querySelector('.lib-tag')).color,
        img: li.querySelector('.lib-sh-img img') ? { alt: li.querySelector('.lib-sh-img img').alt, w: li.querySelector('.lib-sh-img img').naturalWidth, src: li.querySelector('.lib-sh-img img').src } : null,
        frame: Boolean(li.querySelector('.lib-sh-img')), btns: Array.from(li.querySelectorAll('.lib-sh-acts button')).map(b => b.textContent),
        title: li.querySelector('.lib-sh-t').textContent,
      }));
      return { head: box.querySelector('.lib-sheets-h').textContent, items, injected: document.querySelectorAll(r + ' .lib-sheets b, ' + r + ' .lib-sheets img:not(.lib-sh-img img)').length, pwned: window.__pwned === 1 };
    }, row(A.id));
    const I = Object.fromEntries(L.items.map(x => [x.seq, x]));
    ok('the heading counts what was read from the pictures, as the set\'s progress does', L.head === '5 sheets. 3 read from their pictures.', L.head);
    ok('a sheet read: "read" in green, its preview drawn, with alt text naming it', I[1].tag === 'read' && I[1].color === GREEN_TAG && I[1].img && I[1].img.w === 600
      && I[1].img.alt === 'Preview of sheet C-101, SHEET 1 PLAN' && /^blob:/.test(I[1].img.src), JSON.stringify(I[1]));
    ok('  "View what was read" and "Read again" (this login may)', JSON.stringify(I[1].btns) === '["View what was read","Read again"]', JSON.stringify(I[1].btns));
    ok('a sheet read with no preview: no picture, no empty frame', I[2].tag === 'read' && !I[2].frame, JSON.stringify(I[2]));
    ok('  its title, markup and all, as text', I[2].title === HOSTILE && L.injected === 0 && !L.pwned);
    ok('a sheet getting a closer look: "read", what was read viewable, but not read again until it is done', I[3].tag === 'read' && JSON.stringify(I[3].btns) === '["View what was read","Read again"]', JSON.stringify(I[3]));
    ok('waiting: "waiting to be read", in a cool grey, no buttons', I[4].tag === 'waiting to be read' && I[4].color !== GREEN_TAG && I[4].btns.length === 0 && !I[4].frame, JSON.stringify(I[4]));
    const prev = S.log.slice(since).filter(e => /&preview=1$/.test(e.url));
    ok('the previews: fetched with the login\'s header, as JPEGs this server drew, only for sheets that have one', prev.length === 2 && prev.every(e => e.auth && e.status === 200 && e.type === 'image/jpeg'),
      JSON.stringify(prev.map(e => [e.url, e.status, e.type])));
    // What was read.
    await p.focus(row(A.id) + ' .lib-sheets li[data-seq="1"] [data-spart="view"]');
    await p.keyboard.press('Enter');
    await p.waitForFunction(r => /PROVIDE 4 INCH TOPSOIL/.test((document.querySelector(r + ' .lib-sheets li[data-seq="1"] .lib-rec-t') || {}).textContent || ''), row(A.id));
    const R = await p.evaluate(r => {
      const li = document.querySelector(r + ' .lib-sheets li[data-seq="1"]');
      const t = li.querySelector('.lib-rec-t');
      const v = li.querySelector('[data-spart="view"]');
      return { head: li.querySelector('.lib-rec-h').textContent, focus: document.activeElement === li.querySelector('.lib-rec-h'),
        text: t.textContent, kids: t.children.length, scrolls: t.scrollHeight > t.clientHeight + 20, tab: t.tabIndex, role: t.getAttribute('role'),
        named: t.getAttribute('aria-labelledby') === li.querySelector('.lib-rec-h').id, exp: v.getAttribute('aria-expanded'), ctl: v.getAttribute('aria-controls') === li.querySelector('.lib-rec').id,
        note: li.querySelector('.lib-rec .lib-s').textContent, pwned: window.__pwned === 1, ws: getComputedStyle(t).whiteSpace };
    }, row(A.id));
    ok('"View what was read": the panel opens, the focus on its heading', R.head === 'What was read from sheet C-101' && R.focus && R.exp === 'true' && R.ctl, JSON.stringify(R));
    ok('  the sheet\'s reading as Mathis reads it: the header, the notes, the quantity as written', /Plan set "Sample Ballfield Plans", sheet C-101/.test(R.text)
      && /PROVIDE 4 INCH TOPSOIL AND SEED ALL DISTURBED AREAS, ITEM 40 OF SHEET 1\./.test(R.text) && /TOPSOIL: 1,200 SY/.test(R.text), R.text.slice(0, 300));
    ok('  as text, never markup (the callout\'s <img> stays words)', R.kids === 0 && R.text.includes(HOSTILE) && !R.pwned && R.ws === 'pre-wrap');
    ok('  in a box that scrolls, reached by the keyboard, named by its heading', R.scrolls && R.tab === 0 && R.role === 'region' && R.named, JSON.stringify(R));
    ok('  when it was read', /^Read [A-Z][a-z]{2} \d{1,2}, \d{4}/.test(R.note), R.note);
    ok('  prices and contact names left out by the server, and said once, last in the note (not again at the end of the text)',
      /Prices and contact names are left out\.$/.test(R.note) && !R.text.includes('Prices and contact names are left out.') && !/4,500\.00|CASEY SAMPLE/.test(R.text)
        && R.text.includes('BID ITEM 7 @ [price left out], CONTACT [name removed] AT [contact removed]'),
      JSON.stringify({ note: R.note, at: R.text.slice(R.text.indexOf('BID ITEM 7') - 5, R.text.indexOf('BID ITEM 7') + 90), tail: R.text.slice(-80) }));
    // A poll with the panel open keeps it and the focus.
    await p.focus(row(A.id) + ' .lib-sheets li[data-seq="1"] .lib-rec-t');
    await land(A.id, 4);
    ok('a poll with the panel open', await poll(p, A.id));
    await p.waitForFunction(r => (document.querySelector(r + ' .lib-sheets li[data-seq="4"] .lib-tag') || {}).textContent === 'read', row(A.id));
    ok('  the list follows in place (sheet 4 now "read"); the panel stays open, the focus in it', await p.evaluate(r => {
      const li = document.querySelector(r + ' .lib-sheets li[data-seq="1"]');
      return Boolean(li.querySelector('.lib-rec')) && document.activeElement === li.querySelector('.lib-rec-t');
    }, row(A.id)));
    await shot(p, '3-sheet-list-and-what-was-read.png');
    await p.keyboard.press('Escape');
    ok('Escape closes the panel (not the list, not the drawer), the focus back on "View what was read"', await p.evaluate(r => {
      const li = document.querySelector(r + ' .lib-sheets li[data-seq="1"]');
      const v = li.querySelector('[data-spart="view"]');
      return !li.querySelector('.lib-rec') && document.activeElement === v && v.getAttribute('aria-expanded') === 'false'
        && !document.querySelector(r + ' .lib-sheetsf').hidden && document.body.classList.contains('library');
    }, row(A.id)));
    // An older server's answer (no leftOut): today's note, the text as sent.
    const OLDER = 'AN OLDER SERVER\'S READING, SHOWN AS SENT';
    S.faults.push({ when: e => e.method === 'GET' && /[?&]sheet=1(&|$)/.test(e.url) && !/preview=1/.test(e.url), status: 200,
      json: { notice: 'stand-in', sheet: { seq: 1, page: 1, number: 'C-101', title: null }, read: true, text: OLDER, verbatim: false, cut: false, readAt: '2026-12-01T15:00:00.000Z' } });
    await p.focus(row(A.id) + ' .lib-sheets li[data-seq="1"] [data-spart="view"]');
    await p.keyboard.press('Enter');
    await p.waitForFunction(([r, t]) => ((document.querySelector(r + ' .lib-sheets li[data-seq="1"] .lib-rec-t') || {}).textContent || '') === t, [row(A.id), OLDER]);
    const O = await p.evaluate(r => ({ note: document.querySelector(r + ' .lib-sheets li[data-seq="1"] .lib-rec .lib-s').textContent,
      text: document.querySelector(r + ' .lib-sheets li[data-seq="1"] .lib-rec-t').textContent }), row(A.id));
    ok('  an answer without leftOut (an older server): the note as before, the text as sent', /^Read Dec 1, 2026/.test(O.note) && !/left out/.test(O.note) && O.text === OLDER,
      JSON.stringify(O));
    await p.keyboard.press('Escape');
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
  });

  await section('"Read again", word for word', async () => {
    const p = p3;
    const sel = row(A.id) + ' .lib-sheets li[data-seq="1"]';
    await p.focus(sel + ' [data-spart="again"]');
    await p.keyboard.press('Enter');
    const F = await p.evaluate(s => {
      const li = document.querySelector(s);
      const f = li.querySelector('.lib-sh-again');
      return { open: f && !f.hidden, focus: document.activeElement === f.querySelector('input[type=checkbox]'), label: f.querySelector('label').textContent,
        go: f.querySelector('[data-spart="again-go"]').textContent, exp: li.querySelector('[data-spart="again"]').getAttribute('aria-expanded'), group: f.getAttribute('aria-label') };
    }, sel);
    ok('"Read again" opens its choice, the focus on "Word for word"', F.open && F.focus && F.exp === 'true' && F.group === 'Read sheet C-101 again', JSON.stringify(F));
    ok('  "Word for word: every note copied exactly as written, standard notes too", then "Read this sheet again"',
      F.label === 'Word for word: every note copied exactly as written, standard notes too' && F.go === 'Read this sheet again', JSON.stringify(F));
    await p.keyboard.press('Escape');
    ok('  Escape closes it, the focus back on "Read again"', await p.evaluate(s => {
      const li = document.querySelector(s);
      return li.querySelector('.lib-sh-again').hidden && document.activeElement === li.querySelector('[data-spart="again"]');
    }, sel));
    await p.keyboard.press('Enter');
    await p.keyboard.press('Space');
    const since = S.log.length;
    const said0 = await p.evaluate(() => window.__said.length);
    await p.click(sel + ' [data-spart="again-go"]');
    await p.waitForFunction(s => (document.querySelector(s + ' .lib-tag') || {}).textContent === 'read, waiting to be read again', sel);
    const sent = posts('plan_reread_sheet', since);
    ok('sent: plan_reread_sheet for that sheet, word for word', sent.length === 1 && sent[0].body.id === A.id && sent[0].body.seq === 1 && sent[0].body.verbatim === true, JSON.stringify(sent.map(e => e.body)));
    ok('  in the tables: queued again, word for word, its old reading kept meanwhile', await (async () => {
      const r = (await q('SELECT status, verbatim, record IS NOT NULL AS kept FROM mathis_plan_sheets WHERE doc_id = $1 AND seq = 1', [A.id]))[0];
      return r.status === 'queued' && r.verbatim === true && r.kept === true;
    })());
    const G = await p.evaluate(s => {
      const li = document.querySelector(s);
      return { focus: document.activeElement === li.querySelector('.lib-tag'), btns: Array.from(li.querySelectorAll('.lib-sh-acts button')).map(b => b.textContent),
        form: Boolean(li.querySelector('.lib-sh-again:not([hidden])')), said: window.__said.slice() };
    }, sel);
    ok('  the sheet says so, the focus on what it is now; what was read can still be viewed; no "Read again" while it waits',
      G.focus && JSON.stringify(G.btns) === '["View what was read"]' && !G.form, JSON.stringify(G));
    ok('  said once: "Sheet C-101 will be read again, word for word."', G.said.length === said0 + 1 && G.said[G.said.length - 1] === 'Sheet C-101 will be read again, word for word.', JSON.stringify(G.said));
    ok('  the set\'s progress follows: "Reading sheets: 3 of 5"', (await text(p, part(A.id, 'progress'))) === 'Reading sheets: 3 of 5', await text(p, part(A.id, 'progress')));
    await noMoney(p, 'reading again');
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
  });

  await section('Pause and Continue; why it paused, in the server\'s words', async () => {
    const p = p3;
    // Sheets closed, so the block is near the top.
    await p.click(row(A.id) + ' [data-part="sheets"]');
    await p.focus(part(A.id, 'pause'));
    let since = S.log.length;
    await p.keyboard.press('Enter');
    await p.waitForSelector(part(A.id, 'continue'));
    const P = await p.evaluate(id => {
      const b = document.querySelector('#libList > li[data-key="d:' + id + '"] > .lib-read');
      return { why: (b.querySelector('[data-rpart="paused"]') || {}).textContent, focus: document.activeElement.textContent,
        btns: Array.from(b.querySelectorAll('button')).map(x => x.textContent), said: window.__said[window.__said.length - 1],
        amber: getComputedStyle(b.querySelector('[data-rpart="paused"]')).color };
    }, A.id);
    ok('Pause: plan_pause sent; the server\'s sentence; Continue, with the focus on it', posts('plan_pause', since).length === 1 && P.why === PAUSED
      && JSON.stringify(P.btns) === '["Continue"]' && P.focus === 'Continue', JSON.stringify(P));
    ok('  in the drawer\'s amber; said: "Reading paused. A sheet being read now still finishes."', P.amber === 'rgb(180, 83, 9)' && P.said === 'Reading paused. A sheet being read now still finishes.', JSON.stringify(P));
    since = S.log.length;
    await p.clock.fastForward(65000);
    await p.waitForTimeout(400);
    ok('  paused: no progress reads', getsOf(A.id, since).length === 0);
    since = S.log.length;
    await p.keyboard.press('Enter');
    await p.waitForSelector(part(A.id, 'pause'));
    ok('Continue: plan_continue sent, no amount anywhere; Pause back, the focus on it; said "Reading carries on."', posts('plan_continue', since).length === 1
      && !MONEY.test(JSON.stringify(posts('plan_continue', since)[0].json)) && await focusIs(p, part(A.id, 'pause'))
      && (await p.evaluate(() => window.__said[window.__said.length - 1])) === 'Reading carries on.' && !(await p.$(part(A.id, 'paused'))));
    ok('  and the progress reads again', await poll(p, A.id));
    // Paused by the server at the set's limit, found by the poll: said once.
    await q('UPDATE mathis_plan_sets SET paused_reason = \'set_limit\', paused_day = NULL WHERE doc_id = $1', [A.id]);
    const said0 = await p.evaluate(() => window.__said.length);
    ok('the set\'s limit reached meanwhile: the poll finds it', await poll(p, A.id));
    await p.waitForSelector(part(A.id, 'continue'));
    const Q = await p.evaluate(id => ({ why: document.querySelector('#libList > li[data-key="d:' + id + '"] [data-rpart="paused"]').textContent, said: window.__said.slice() }), A.id);
    ok('  "Reading paused at this set\'s limit. A level 3 can let it continue." with Continue (no amount)', Q.why === SET_LIMIT, JSON.stringify(Q));
    ok('  said once, with the set\'s name', Q.said.length === said0 + 1 && Q.said[Q.said.length - 1] === '“Sample Ballfield Plans”: ' + SET_LIMIT, JSON.stringify(Q.said.slice(said0)));
    ok('  the focus, which was on Pause, is on the progress now (Pause has gone)', await focusIs(p, part(A.id, 'progress')));
    const since2 = S.log.length;
    await p.clock.fastForward(45000);
    await p.waitForTimeout(300);
    ok('  and the reads stop', getsOf(A.id, since2).length === 0);
    // Today's limit: no Continue (it would be refused until tomorrow).
    await q('UPDATE mathis_plan_sets SET paused_reason = \'daily_limit\', paused_day = $2::date WHERE doc_id = $1', [A.id, nyToday()]);
    await p.click('#closeLibrary');
    await openDrawer(p);
    ok('today\'s limit: "Reading paused: today\'s reading limit is reached. It picks up again tomorrow." and no Continue',
      (await text(p, part(A.id, 'paused'))) === DAY_LIMIT && !(await p.$(part(A.id, 'continue'))) && !(await p.$(part(A.id, 'pause'))));
    await noMoney(p, 'paused');
    await shot(p, '4-paused-for-today.png');
    await q('UPDATE mathis_plan_sets SET paused_reason = NULL, paused_day = NULL WHERE doc_id = $1', [A.id]);
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
  });

  await section('sheets that could not be read; reading the rest; done', async () => {
    const p = p3;
    await setStatus(A.id, [4], 'failed', { error: 'This sheet could not be drawn for reading (its PDF may be damaged).' });
    await setStatus(A.id, [5], 'failed', { error: 'This sheet came out blank when it was drawn for reading, so it could not be read. You can try it again.' });
    await land(A.id, 1, { verbatim: true });
    await land(A.id, 3);
    // Sheet 4 had been read before: its old reading stays (could not be read again).
    await p.click('#closeLibrary');
    await openDrawer(p);
    await p.waitForSelector(block(A.id) + ' .lib-read-failed li');
    const F = await p.evaluate(id => {
      const b = document.querySelector('#libList > li[data-key="d:' + id + '"] > .lib-read');
      return { sum: (b.querySelector('[data-rpart="sum"]') || {}).textContent,
        items: Array.from(b.querySelectorAll('.lib-read-failed li')).map(li => ({ t: li.textContent, b: (li.querySelector('button') || {}).textContent, aria: (li.querySelector('button') || { getAttribute: () => null }).getAttribute('aria-label') })),
        start: (b.querySelector('[data-rpart="start"]') || {}).textContent, label: b.querySelector('.lib-read-failed ul').getAttribute('aria-label') };
    }, A.id);
    ok('done with two not read: "3 of 5 sheets read from their pictures; 2 could not be read."', F.sum === '3 of 5 sheets read from their pictures; 2 could not be read.', JSON.stringify(F));
    ok('  each with its reason and "Read again" (named for the sheet)', F.items.length === 2
      && F.items[0].t === 'C-104SHEET 4 PLANThis sheet could not be drawn for reading (its PDF may be damaged).Read again' && F.items[0].aria === 'Read sheet C-104 again'
      && /^C-105SHEET 5 PLANThis sheet came out blank/.test(F.items[1].t) && F.label === 'Sheets that could not be read', JSON.stringify(F.items));
    ok('  and "Read the 2 sheets left"', F.start === 'Read the 2 sheets left', F.start);
    await shot(p, '5-could-not-be-read.png');
    // "Read again" on one of them.
    let since = S.log.length;
    await p.focus(block(A.id) + ' .lib-read-failed button[data-seq="4"]');
    await p.keyboard.press('Enter');
    await p.waitForSelector(part(A.id, 'progress'));
    const sent = posts('plan_reread_sheet', since);
    ok('"Read again" there: that sheet, not word for word', sent.length === 1 && sent[0].body.seq === 4 && sent[0].body.verbatim === false, JSON.stringify(sent.map(e => e.body)));
    ok('  the progress back ("Reading sheets: 3 of 5"), the focus on it; said "Sheet C-104 will be read again."', (await text(p, part(A.id, 'progress'))) === 'Reading sheets: 3 of 5'
      && await focusIs(p, part(A.id, 'progress')) && (await p.evaluate(() => window.__said[window.__said.length - 1])) === 'Sheet C-104 will be read again.');
    await p.waitForFunction(s => document.querySelectorAll(s + ' .lib-read-failed li').length === 1, block(A.id));
    ok('  the one left still listed', (await p.evaluate(s => document.querySelector(s + ' .lib-read-failed li').textContent, block(A.id))).startsWith('C-105'));
    // Done: said once, the reads stop.
    await land(A.id, 4);
    await land(A.id, 5);
    const said0 = await p.evaluate(() => window.__said.length);
    await p.focus(part(A.id, 'pause'));
    ok('every sheet read: the poll finds it', await poll(p, A.id));
    await p.waitForSelector(part(A.id, 'sum'));
    const Z = await p.evaluate(id => ({ sum: document.querySelector('#libList > li[data-key="d:' + id + '"] [data-rpart="sum"]').textContent,
      meta: document.querySelector('#libList > li[data-key="d:' + id + '"] .lib-m').textContent, said: window.__said.slice(), focus: document.activeElement.dataset.rpart,
      btns: document.querySelectorAll('#libList > li[data-key="d:' + id + '"] > .lib-read button').length }), A.id);
    ok('  "All 5 sheets read from their pictures."; the row "Plan set · 5 sheets · all read"; no buttons', Z.sum === 'All 5 sheets read from their pictures.' && Z.meta.startsWith('Plan set · 5 sheets · all read · ') && Z.btns === 0, JSON.stringify(Z));
    ok('  said once: "Reading “Sample Ballfield Plans” is done. All 5 sheets read from their pictures."', Z.said.length === said0 + 1
      && Z.said[Z.said.length - 1] === 'Reading “Sample Ballfield Plans” is done. All 5 sheets read from their pictures.', JSON.stringify(Z.said.slice(said0)));
    ok('  the focus (on Pause, now gone) on the summary', Z.focus === 'sum', Z.focus);
    since = S.log.length;
    await p.clock.fastForward(65000);
    await p.waitForTimeout(400);
    ok('  no more progress reads', getsOf(A.id, since).length === 0);
    await noMoney(p, 'done');
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
  });

  await section('the reader turned off meanwhile: the server\'s refusal, said and drawn', async () => {
    const p = p3;
    ok('set B (company-wide) has no button for a level 3: a company admin starts it', (await text(p, part(B.id, 'need'))) === 'Reading the drawn notes of a set filed for the whole company needs a company admin.'
      && !(await p.$(part(B.id, 'start'))));
    await done(p3);
    const pa = await open('coAdmin');
    ok('the company admin: "Read every sheet" on the company-wide set', (await text(pa, part(B.id, 'start'))) === 'Read every sheet',
      (await text(pa, block(B.id))) + ' ' + ((S.log.filter(e => e.who === 'coAdmin' && e.url === '/api/ai/mathis-library').pop() || {}).json || '').match(/"id":\d+,"title":"Sample Company Plans"[\s\S]{0,900}/));
    process.env.PLAN_READER_ENABLED = '';
    const since = S.log.length;
    try {
      await pa.click(part(B.id, 'start'));
      await pa.waitForSelector(part(B.id, 'off'));
    } finally { process.env.PLAN_READER_ENABLED = '1'; }
    const R = await pa.evaluate(id => {
      const b = document.querySelector('#libList > li[data-key="d:' + id + '"] > .lib-read');
      return { note: (b.querySelector('[data-rpart="note"]') || {}).textContent, off: b.querySelector('[data-rpart="off"]').textContent,
        offLines: Array.from(b.querySelectorAll('[data-rpart]')).filter(e => /turned on yet/.test(e.textContent)).length,
        start: Boolean(b.querySelector('[data-rpart="start"]')), focus: document.activeElement.dataset.rpart, said: window.__said[window.__said.length - 1] };
    }, B.id);
    const refused = posts('plan_read', since)[0] || {};
    ok('refused (409 reader_off), said in the server\'s words', refused.status === 409 && /"code":"reader_off"/.test(refused.json || '')
      && R.said === 'Reading sheets as pictures isn\'t turned on yet.', JSON.stringify(R));
    ok('  drawn as it is now, said once on screen: the muted line (not the server\'s sentence again under it), no button, the focus on that line',
      R.off === READER_OFF && R.note === undefined && R.offLines === 1 && !R.start && R.focus === 'off', JSON.stringify(R));
    ok('  nothing was queued', (await sheetRows(B.id)).every(r => r.status === 'stored'));
    ok('no script errors', pa.errors.length === 0, pa.errors.join(' | '));
    await done(pa);
  });

  // ── Who sees what ──────────────────────────────────────────────────────
  await section('who may start it, and what everyone else sees', async () => {
    // A set being read for the others to watch.
    await setStatus(E.id, [1, 2, 3], 'queued');
    for (let i = 4; i <= 24; i++) await land(E.id, i);
    await q("UPDATE mathis_plan_sets SET started_at = NOW() WHERE doc_id = $1", [E.id]);
    let p = await open('l1');
    ok('level 1: the progress, no Pause', (await text(p, part(E.id, 'progress'))) === 'Reading sheets: 21 of 24' && !(await p.$(block(E.id) + ' button')));
    ok('  a set not read: "Reading the drawn notes needs a level 3 in Turf Management.", no button', (await text(p, part(C.id, 'need'))) === null
      && (await p.evaluate(s => document.querySelector(s) ? document.querySelector(s).textContent : null, part(A.id, 'sum'))) === 'All 5 sheets read from their pictures.');
    await setStatus(A.id, [5], 'stored');
    await q("UPDATE mathis_plan_sheets SET record = NULL, read_at = NULL WHERE doc_id = $1 AND seq = 5", [A.id]);
    await p.click('#closeLibrary');
    await openDrawer(p);
    ok('  a set with a sheet left: "Reading the drawn notes needs a level 3 in Turf Management."', (await text(p, part(A.id, 'need'))) === 'Reading the drawn notes needs a level 3 in Turf Management.' && !(await p.$(part(A.id, 'start'))));
    await p.click(row(A.id) + ' [data-part="sheets"]');
    await p.waitForFunction(r => document.querySelectorAll(r + ' .lib-sheets li').length === 5, row(A.id));
    const btns = await p.evaluate(r => Array.from(document.querySelectorAll(r + ' .lib-sheets .lib-sh-acts button')).map(b => b.textContent), row(A.id));
    ok('  in the list: "View what was read", never "Read again"', btns.length === 4 && btns.every(b => b === 'View what was read'), JSON.stringify(btns));
    const head = await text(p, row(A.id) + ' .lib-sheets-h');
    ok('  its heading: "5 sheets. 4 read from their pictures; 1 from their text layer only, so notes drawn as lines on it haven’t been read yet."',
      head === '5 sheets. 4 read from their pictures; 1 from their text layer only, so notes drawn as lines on it haven’t been read yet.', head);
    ok('  sheet 5 "text only" in grey beside "read" in green', await p.evaluate(r => {
      const t = s => document.querySelector(r + ' .lib-sheets li[data-seq="' + s + '"] .lib-tag');
      return t(5).textContent === 'text only' && getComputedStyle(t(5)).color === 'rgb(68, 77, 90)' && t(4).textContent === 'read' && getComputedStyle(t(4)).color === 'rgb(22, 101, 52)';
    }, row(A.id)));
    ok('  the progress poll runs for them too', await poll(p, E.id));
    await noMoney(p, 'level 1');
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
    p = await open('l2');
    ok('level 2: the same line, no button', (await text(p, part(A.id, 'need'))) === 'Reading the drawn notes needs a level 3 in Turf Management.' && !(await p.$(block(E.id) + ' button')));
    await noMoney(p, 'level 2');
    await done(p);
    p = await open('paving3');
    ok('a level 3 of another division: the line names the set\'s division', (await text(p, part(A.id, 'need'))) === 'Reading the drawn notes needs a level 3 in Turf Management.');
    await done(p);
    p = await open('l3');
    ok('the level 3: "Read the sheet left"', (await text(p, part(A.id, 'start'))) === 'Read the sheet left');
    p.dialogPlan = 'dismiss';
    await p.click(part(A.id, 'start'));
    await p.waitForTimeout(200);
    ok('  its confirm: "Read the sheet not read yet? It takes about 5–10 minutes."', (p.dialogs[0] || {}).message === 'Read the sheet not read yet? It takes about 5–10 minutes.', JSON.stringify(p.dialogs));
    ok('  Pause on the set being read', (await text(p, part(E.id, 'pause'))) === 'Pause');
    await done(p);
    p = await open('platform');
    ok('a platform admin: "Read every sheet" on the turf set not read, Pause on the one being read', (await text(p, part(A.id, 'start'))) === 'Read the sheet left' && (await text(p, part(E.id, 'pause'))) === 'Pause');
    await noMoney(p, 'platform admin');
    await done(p);
    p = await open('privFull');
    ok('a private set\'s owner, level 3 elsewhere: "Read every sheet"', (await text(p, part(C.id, 'start'))) === 'Read every sheet');
    p.dialogPlan = 'dismiss';
    await p.click(part(C.id, 'start'));
    await p.waitForTimeout(200);
    ok('  "Read all 2 sheets? It takes about 5–10 minutes."', (p.dialogs[0] || {}).message === 'Read all 2 sheets? It takes about 5–10 minutes.', JSON.stringify(p.dialogs));
    ok('  another\'s private set is not there at all', !(await p.$(row(D.id))));
    await done(p);
    p = await open('privBasic');
    ok('a private set\'s owner with no level 3 anywhere: "Reading the drawn notes needs a level 3."', (await text(p, part(D.id, 'need'))) === 'Reading the drawn notes needs a level 3.' && !(await p.$(part(D.id, 'start'))));
    await done(p);
    p = await open('sales');
    ok('sales: no plan set in the drawer at all', await p.evaluate(() => !document.querySelector('#libList .lib-read') && !/Plan set ·/.test(document.getElementById('libList').textContent)));
    await done(p);
  });

  await section('previews load only as they come into view', async () => {
    const p = await open('l3', { viewport: { width: 1280, height: 700 } });
    const since = S.log.length;
    await p.click(row(E.id) + ' [data-part="sheets"]');
    await p.waitForFunction(r => document.querySelectorAll(r + ' .lib-sheets li').length === 24, row(E.id));
    await p.waitForTimeout(700);
    const first = S.log.slice(since).filter(e => e.url.startsWith('/api/ai/mathis-library?id=' + E.id + '&sheet=') && /preview=1/.test(e.url)).length;
    ok('opening a list of 21 sheets with previews fetches only those near the screen', first > 0 && first < 21, String(first));
    // REGRESSION (537020c, the drawer's search box): the 160 px ahead were
    // reckoned beside the screen, but the drawer's list (it scrolls) cut a
    // frame below its foot off first, so a preview just below the fold was
    // fetched only once scrolled to (sheet 3's, 35 px below, at 1280 × 900:
    // "the sheet list while it is read" timed out waiting for it).
    const ahead = await p.evaluate(r => {
      const L = document.getElementById('libList').getBoundingClientRect();
      return Array.from(document.querySelectorAll(r + ' .lib-sheets .lib-sh-img')).filter(f => { const b = f.getBoundingClientRect(); return b.top >= L.bottom && b.top < L.bottom + 140; })
        .map(f => ({ seq: f.dataset.seq, asked: Boolean(f._asked) || !f.dataset.pv, top: Math.round(f.getBoundingClientRect().top - L.bottom) }));
    }, row(E.id));
    ok('  those just below the list\'s foot (within 160 px) fetched before a scroll reaches them', ahead.length > 0 && ahead.every(x => x.asked), JSON.stringify(ahead));
    for (let k = 1; k <= 24; k += 3) {
      await p.evaluate(([r, k]) => document.querySelector(r + ' .lib-sheets li[data-seq="' + k + '"]').scrollIntoView({ block: 'center' }), [row(E.id), k]);
      await p.waitForTimeout(120);
    }
    await waitFor(async () => S.log.slice(since).filter(e => /preview=1/.test(e.url) && e.url.includes('id=' + E.id + '&')).length >= 21, 8000);
    const all = S.log.slice(since).filter(e => /preview=1/.test(e.url) && e.url.includes('id=' + E.id + '&'));
    ok('  the rest as they are scrolled to, each once', all.length === 21 && new Set(all.map(e => e.url)).size === 21, String(all.length));
    ok('  all came back as JPEGs, never more than three asked at once', all.every(e => e.status === 200 && e.type === 'image/jpeg') && S.pvMax <= 3, String(S.pvMax));
    ok('  each drawn with its alt text', await p.evaluate(r => Array.from(document.querySelectorAll(r + ' .lib-sheets .lib-sh-img img')).filter(i => /^Preview of sheet C-\d+, SHEET \d+ PLAN$/.test(i.alt) && i.naturalWidth > 0).length === 21, row(E.id)));
    ok('  sheets waiting have none, and no empty frame', await p.evaluate(r => ['1', '2', '3'].every(s => !document.querySelector(r + ' .lib-sheets li[data-seq="' + s + '"] .lib-sh-img')), row(E.id)));
    await done(p);
  });

  // ── At 390 px ──────────────────────────────────────────────────────────
  await section('a phone (390 px): nothing runs past the drawer, all of it reachable', async () => {
    await setStatus(A.id, [2], 'failed', { error: 'This sheet could not be drawn for reading (its PDF may be damaged).' });
    const p = await open('l3', { viewport: { width: 390, height: 844 }, phone: true, shot: true });
    await p.click(row(A.id) + ' [data-part="sheets"]');
    await p.waitForSelector(row(A.id) + ' .lib-sheets li[data-seq="1"]');
    await p.evaluate(r => document.querySelector(r + ' .lib-sheets li[data-seq="1"]').scrollIntoView({ block: 'center' }), row(A.id));
    await p.waitForFunction(r => { const i = document.querySelector(r + ' .lib-sheets li[data-seq="1"] img'); return i && i.naturalWidth > 0; }, row(A.id));
    await p.click(row(A.id) + ' .lib-sheets li[data-seq="1"] [data-spart="view"]');
    await p.waitForFunction(r => /TOPSOIL/.test((document.querySelector(r + ' .lib-rec-t') || {}).textContent || ''), row(A.id));
    const W = await p.evaluate(r => {
      const dr = document.getElementById('libDrawer').getBoundingClientRect();
      const li = document.querySelector(r);
      const over = [];
      li.querySelectorAll('*').forEach(el => {
        const b = el.getBoundingClientRect();
        if (b.width && (b.right > dr.right + 1 || b.left < dr.left - 1)) over.push(el.className || el.tagName);
      });
      const list = document.getElementById('libList');
      return { over, scroll: list.scrollWidth <= list.clientWidth + 1, drawer: dr.width };
    }, row(A.id));
    ok('the set\'s row, its reading, the failed sheet, the sheet list, a preview and what was read all inside the drawer', W.over.length === 0 && W.scroll, JSON.stringify(W));
    const tap = await p.evaluate(s => { const b = document.querySelector(s); const r = b.getBoundingClientRect(); return { h: r.height, w: r.width }; }, part(A.id, 'start'));
    ok('  "Read the 2 sheets left" is a real target (24 px tall or more)', tap.h >= 24, JSON.stringify(tap));
    // The small links too: "View what was read" and "Read again" in the
    // sheet list, "Read again" under a sheet that could not be read.
    const links = await p.evaluate(r => Array.from(document.querySelectorAll(r + ' .lib-sh-acts button')).filter(b => b.getClientRects().length)
      .map(b => ({ t: b.textContent, h: Math.round(b.getBoundingClientRect().height * 10) / 10, failed: Boolean(b.closest('.lib-read-failed')) })), row(A.id));
    ok('  so are the small links beside each sheet ("View what was read", "Read again"), 24 px tall or more',
      links.length >= 3 && links.some(x => x.failed) && links.some(x => x.t === 'View what was read') && links.every(x => x.h >= 24), JSON.stringify(links));
    await shot(p, '6-phone.png');
    await p.tap(part(A.id, 'start'));
    await p.waitForSelector(part(A.id, 'pause'));
    ok('  tapped: confirmed in sheets and time, then reading', (p.dialogs[0] || {}).message === 'Read the 2 sheets not read yet? It takes about 5–10 minutes.', JSON.stringify(p.dialogs));
    await noMoney(p, 'phone');
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  // ── Older code against this server ─────────────────────────────────────
  await section('the widget a browser may still hold (m8): progress shown, nothing it cannot do', async () => {
    const p = await open('l3', { widget: 'm8' });
    ok('the widget has none of m9\'s calls', await p.evaluate(() => typeof window.Mathis.library.planRead !== 'function' && typeof window.Mathis.library.get !== 'function'));
    ok('  the progress shows; no Pause, no "Read every sheet"', (await text(p, part(A.id, 'progress'))) === 'Reading sheets: 3 of 5' && !(await p.$(block(A.id) + ' button')));
    await p.click(row(A.id) + ' [data-part="sheets"]');
    await p.waitForFunction(r => document.querySelectorAll(r + ' .lib-sheets li').length === 5, row(A.id));
    ok('  the list: the tags, no preview, no "View what was read", no "Read again"', await p.evaluate(r => !document.querySelector(r + ' .lib-sh-img, ' + r + ' .lib-sh-acts')
      && document.querySelector(r + ' .lib-sheets li[data-seq="4"] .lib-tag').textContent === 'read', row(A.id)));
    const since = S.log.length;
    await p.clock.fastForward(65000);
    await p.waitForTimeout(300);
    ok('  no progress reads (it has no way to ask)', getsOf(A.id, since).length === 0);
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('a tab left open on the step-1 page (0dc3c19, widget m8) against this server', async () => {
    if (!gitShow('0dc3c19:mathis.html')) { ok('(0dc3c19 is not in this clone: skipped)', true); return; }
    const p = await open('l3', { old: true });
    // That page's own words (it predates the widget's): "PLANS".
    ok('its rows still draw: "PLANS · 5 sheets"', (await text(p, row(A.id) + ' .lib-m') || '').startsWith('PLANS · 5 sheets'), await text(p, row(A.id) + ' .lib-m'));
    await p.click(row(A.id) + ' [data-part="sheets"]');
    await p.waitForFunction(r => document.querySelectorAll(r + ' .lib-sheets li').length === 5, row(A.id));
    ok('  its Sheets list opens', true);
    ok('  no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  // ── Answers that cross ─────────────────────────────────────────────────
  // A progress read and a reading action on the same set can cross: the
  // answer that was asked first must not be drawn over the newer one.
  const blockState = (p, id) => p.evaluate(i => {
    const b = document.querySelector('#libList > li[data-key="d:' + i + '"] > .lib-read');
    const pa = b.querySelector('[data-rpart="pause"]');
    return { paused: (b.querySelector('[data-rpart="paused"]') || {}).textContent || null, btns: Array.from(b.querySelectorAll('button')).map(x => x.textContent),
      focus: b.contains(document.activeElement) ? document.activeElement.dataset.rpart || document.activeElement.textContent : null,
      waiting: pa ? pa.getAttribute('aria-disabled') === 'true' : null, said: window.__said.slice() };
  }, id);
  await section('a progress read asked before Pause and answered after it is not drawn over it', async () => {
    const F = await mkSet({ title: 'Sample Race Plans', n: 4 });
    const p = await open('l3');
    await p.click(part(F.id, 'start'));
    await p.waitForSelector(part(F.id, 'pause'));
    // The next progress read of this set: read on the server now, its answer held 4 s.
    const held = { when: e => e.method === 'GET' && e.url === '/api/ai/mathis-library?id=' + F.id, holdAfter: 4000 };
    S.faults.push(held);
    let since = S.log.length;
    await p.clock.fastForward(20100);
    ok('the progress read is asked and read on the server (the set being read)', await waitFor(() => held.handled === true, 6000));
    const said0 = await p.evaluate(() => window.__said.length);
    await p.click(part(F.id, 'pause'));
    await p.waitForSelector(part(F.id, 'continue'));
    const T1 = await blockState(p, F.id);
    ok('  Pause, answered first: the paused sentence, Continue, the focus on it', T1.paused === PAUSED && JSON.stringify(T1.btns) === '["Continue"]' && T1.focus === 'continue', JSON.stringify(T1));
    ok('  then the older read answers', await waitFor(() => getsOf(F.id, since).length === 1, 6000));
    await p.waitForTimeout(400);
    const T2 = await blockState(p, F.id);
    ok('  not drawn over Pause: still paused, Continue and no Pause, the focus still on Continue', T2.paused === PAUSED && JSON.stringify(T2.btns) === '["Continue"]' && T2.focus === 'continue', JSON.stringify(T2));
    ok('  said once: "Reading paused. A sheet being read now still finishes."', T2.said.length === said0 + 1 && T2.said[said0] === 'Reading paused. A sheet being read now still finishes.', JSON.stringify(T2.said.slice(said0)));
    since = S.log.length;
    await p.clock.fastForward(45000);
    await p.waitForTimeout(400);
    const T3 = await blockState(p, F.id);
    ok('  paused, so no more progress reads for it, and nothing said again', getsOf(F.id, since).length === 0 && T3.said.length === said0 + 1,
      getsOf(F.id, since).length + ' reads; said ' + JSON.stringify(T3.said.slice(said0)));
    // Pause held on the server this time: a progress read asked while it
    // waits answers first, with the set already paused there.
    await p.click(part(F.id, 'continue'));
    await p.waitForSelector(part(F.id, 'pause'));
    const holdPause = { when: e => e.method === 'POST' && e.action === 'plan_pause', holdAfter: 4000 };
    S.faults.push(holdPause);
    const said1 = await p.evaluate(() => window.__said.length);
    since = S.log.length;
    await p.click(part(F.id, 'pause'));
    ok('Pause sent again, held on the server once done there', await waitFor(() => holdPause.handled === true, 6000));
    await p.clock.fastForward(20100);
    ok('  a progress read asked while Pause waits answers first', await waitFor(() => getsOf(F.id, since).length === 1, 6000) && posts('plan_pause', since).length === 0);
    await p.waitForTimeout(300);
    const T4 = await blockState(p, F.id);
    ok('  not drawn while Pause waits: Pause still there, shown waiting, nothing said', JSON.stringify(T4.btns) === '["Pause"]' && T4.waiting === true && T4.said.length === said1,
      JSON.stringify(Object.assign(T4, { said: T4.said.slice(said1) })));
    await p.waitForSelector(part(F.id, 'continue'));
    const T5 = await blockState(p, F.id);
    ok('  Pause answered: paused, Continue with the focus, said once', T5.paused === PAUSED && T5.focus === 'continue' && T5.said.length === said1 + 1
      && T5.said[said1] === 'Reading paused. A sheet being read now still finishes.', JSON.stringify(Object.assign(T5, { said: T5.said.slice(said1) })));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('"Read again" refused at a sheet: the sentence stays at that sheet', async () => {
    const G = await mkSet({ title: 'Sample Turnout Plans', n: 3 });
    for (const k of [1, 2, 3]) await land(G.id, k, { preview: false });
    const p = await open('l3');
    await p.click(row(G.id) + ' [data-part="sheets"]');
    const li = k => row(G.id) + ' .lib-sheets li[data-seq="' + k + '"]';
    await p.waitForSelector(li(2) + ' [data-spart="again"]');
    const sheetState = k => p.evaluate(s => {
      const x = document.querySelector(s);
      return { tag: x.querySelector('.lib-tag').textContent, note: (x.querySelector('[data-spart="note"]') || {}).textContent || null,
        form: Boolean(x.querySelector('.lib-sh-again:not([hidden])')), formErr: (x.querySelector('.lib-sh-again .err') || {}).textContent || '',
        again: Boolean(x.querySelector('[data-spart="again"]')), focusIn: x.contains(document.activeElement), focus: document.activeElement.dataset.spart || '',
        said: window.__said.slice() };
    }, li(k));
    // Refused but still offered (the library out of reach): the open form says it, once.
    const OUT = 'The library could not be reached just now. Please try again.';
    S.faults.push({ when: e => e.method === 'POST' && e.action === 'plan_reread_sheet', status: 503, json: { error: OUT } });
    await p.click(li(2) + ' [data-spart="again"]');
    await p.click(li(2) + ' [data-spart="again-go"]');
    await p.waitForFunction(s => /reached/.test((document.querySelector(s + ' .lib-sh-again .err') || {}).textContent || ''), li(2));
    const A1 = await sheetState(2);
    ok('a refusal that leaves "Read again" offered (503): the sentence in the form, still open, and nowhere else', A1.form && A1.formErr === OUT && A1.note === null && A1.focusIn, JSON.stringify(A1));
    // Someone else had it read again and the reader took it meanwhile: 409.
    await setStatus(G.id, [2], 'reading');
    const said0 = A1.said.length;
    const since = S.log.length;
    await p.click(li(2) + ' [data-spart="again-go"]');
    await p.waitForFunction(s => (document.querySelector(s + ' .lib-tag') || {}).textContent === 'read, being read again', li(2));
    await p.waitForTimeout(200);
    const A2 = await sheetState(2);
    const busy = posts('plan_reread_sheet', since)[0] || {};
    ok('refused (409): the sheet drawn as it is now, being read, the form gone', busy.status === 409 && A2.tag === 'read, being read again' && !A2.form && !A2.again, JSON.stringify(A2));
    ok('  the server\'s sentence stays on screen at that sheet: "This sheet is being read just now. Try again once it is done."',
      A2.note === 'This sheet is being read just now. Try again once it is done.', JSON.stringify(A2));
    ok('  said once; the focus kept at the sheet (on what it is now)', A2.said.length === said0 + 1 && A2.said[said0] === A2.note && A2.focusIn && A2.focus === 'state', JSON.stringify(A2));
    // Read: the sentence goes, "Read again" is back.
    await land(G.id, 2, { preview: false });
    ok('the sheet read: the poll finds it', await poll(p, G.id));
    await p.waitForFunction(s => Boolean(document.querySelector(s + ' [data-spart="again"]')), li(2));
    const A3 = await sheetState(2);
    ok('  its sentence gone, "Read again" back', A3.note === null && A3.again && A3.tag === 'read', JSON.stringify(A3));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('a refusal the row drawn again already says is not said twice on screen (level lowered meanwhile)', async () => {
    const H = await mkSet({ title: 'Sample Infield Plans', n: 2 });
    const p = await open('down3');
    ok('a level 3: "Read every sheet"', (await text(p, part(H.id, 'start'))) === 'Read every sheet');
    await q("UPDATE users SET division_roles = $2, role = 'level1' WHERE id = $1", [U.down3.id, JSON.stringify({ turf: 'level1' })]);
    const since = S.log.length;
    try {
      await p.click(part(H.id, 'start'));
      await p.waitForSelector(part(H.id, 'need'));
    } finally {
      await q("UPDATE users SET division_roles = $2, role = 'level3' WHERE id = $1", [U.down3.id, JSON.stringify({ turf: 'level3' })]);
    }
    await p.waitForTimeout(200);
    const refused = posts('plan_read', since)[0] || {};
    const told = (() => { try { return JSON.parse(refused.json).error; } catch { return null; } })();
    const R = await p.evaluate(id => {
      const b = document.querySelector('#libList > li[data-key="d:' + id + '"] > .lib-read');
      return { parts: Array.from(b.querySelectorAll('[data-rpart]')).map(e => e.dataset.rpart + '=' + e.textContent), start: Boolean(b.querySelector('[data-rpart="start"]')),
        focusIn: b.contains(document.activeElement), said: window.__said[window.__said.length - 1] };
    }, H.id);
    ok('refused (403): said in the server\'s words', refused.status === 403 && typeof told === 'string' && told.length > 0 && R.said === told, JSON.stringify({ told, R }));
    ok('  the row as it is now says it once: "Reading the drawn notes needs a level 3 in Turf Management.", no second line, no button, the focus in the block',
      JSON.stringify(R.parts) === JSON.stringify(['need=Reading the drawn notes needs a level 3 in Turf Management.']) && !R.start && R.focusIn, JSON.stringify(R.parts));
    ok('  nothing was queued', (await sheetRows(H.id)).every(r => r.status === 'stored'));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('a preview that does not draw as a picture: no broken image, no frame', async () => {
    const W = await mkSet({ title: 'Sample Bullpen Plans', n: 2 });
    // Starts as a JPEG does, then is not one.
    const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('not a picture at all '.repeat(24))]);
    await land(W.id, 1);
    await land(W.id, 2, { jpeg: broken });
    const p = await open('l3');
    const since = S.log.length;
    await p.click(row(W.id) + ' [data-part="sheets"]');
    await p.waitForFunction(r => { const i = document.querySelector(r + ' .lib-sheets li[data-seq="1"] img'); return i && i.complete && i.naturalWidth > 0; }, row(W.id));
    ok('the server sent both as JPEGs', await waitFor(() => S.log.slice(since).filter(e => /preview=1$/.test(e.url) && e.url.includes('id=' + W.id + '&') && e.type === 'image/jpeg').length === 2));
    await p.waitForTimeout(500);
    const P = await p.evaluate(r => ['1', '2'].map(k => {
      const li = document.querySelector(r + ' .lib-sheets li[data-seq="' + k + '"]');
      const img = li.querySelector('.lib-sh-img img');
      return { k, frame: Boolean(li.querySelector('.lib-sh-img')), pv: li.classList.contains('pv'), w: img ? img.naturalWidth : null };
    }), row(W.id));
    ok('  the good one drawn', P[0].frame && P[0].w > 0, JSON.stringify(P[0]));
    ok('  the one that does not draw: no broken picture, no empty frame, laid out as a sheet with none', !P[1].frame && !P[1].pv, JSON.stringify(P[1]));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('switching quickly between tabs asks once, not at every switch', async () => {
    const p = await open('l3');
    ok('a set being read in the drawer: a progress read answered just now', await poll(p, E.id));
    // The page's clock held still meanwhile, so a slow machine can't make
    // the switches more than 5 s apart from that read.
    await p.clock.pauseAt(await p.evaluate(() => Date.now()) + 50);
    let since = S.log.length;
    for (let i = 0; i < 6; i++) {
      await p.evaluate(() => window.__setHidden(true));
      await p.waitForTimeout(150);
      await p.evaluate(() => window.__setHidden(false));
      await p.waitForTimeout(150);
    }
    await p.waitForTimeout(400);
    ok('six switches away and back within 5 s of that read: none asked', getsOf(E.id, since).length === 0, String(getsOf(E.id, since).length));
    await p.clock.resume();
    since = S.log.length;
    await p.clock.fastForward(20100);
    ok('  the next one 20 s on', await waitFor(() => getsOf(E.id, since).length >= 1));
    await p.waitForTimeout(500);
    ok('  once', getsOf(E.id, since).length === 1, String(getsOf(E.id, since).length));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  // ── No money in anything the page was sent ─────────────────────────────
  await section('no money in any answer the page received, for any login', async () => {
    const answers = S.log.filter(e => e.json != null);
    const whos = new Set(answers.map(e => e.who));
    ok('answers were read by every login (' + [...whos].sort().join(', ') + ')', ['l3', 'l1', 'l2', 'paving3', 'coAdmin', 'platform', 'privFull', 'privBasic', 'sales'].every(k => whos.has(k)));
    const bad = answers.filter(e => MONEY.test(e.json));
    ok('none of ' + answers.length + ' answers holds a "$" or the word cent', bad.length === 0,
      bad.slice(0, 3).map(e => e.who + ' ' + e.method + ' ' + e.url + ' ' + (e.json.match(/.{0,60}(\$|cent).{0,60}/i) || [''])[0]).join(' | '));
    ok('  the reading the page was given carried counts and sentences only', answers.filter(e => /"reading":\{/.test(e.json)).length > 10
      && answers.every(e => !/estimate|spent|reserved|cap_?cents|daily_?cap/i.test(e.json)));
  });

  for (const p of opened) await p.context().close().catch(() => {});
  await browser.close();
  server.close();
  try {
    await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
    await q("DELETE FROM users WHERE username LIKE 'prp-%'");
    await q('DELETE FROM companies WHERE code = $1', [CO]);
  } catch {}
  await pool.end();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  return failed ? 1 : 0;
}

module.exports = { main };
