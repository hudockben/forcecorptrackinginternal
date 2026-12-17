#!/usr/bin/env node
'use strict';
/**
 * The plan reader's queue and its actions, against a real Postgres:
 * api/lib/plan-queue.js (claim, hold and settle the money, retries, hand-back,
 * the sweep, one run), the reader actions in api/lib/mathis-plans.js through
 * the endpoint api/ai/mathis-library.js (plan_read, plan_pause,
 * plan_continue, plan_reread_sheet, plan_reader_set, the sheet record and
 * preview GETs), and the reader's part of neon-schema.sql.
 *
 * Run: node scripts/test-plan-queue-sql.js
 *      PG_TEST_URL (default postgres://fct_test_user:test@127.0.0.1:5432/fct_planq_test)
 *      names the database, which must exist (owned by fct_test_user); this
 *      file applies auth-schema.sql and neon-schema.sql to it itself, twice,
 *      the way every deploy does. It creates and removes two companies of its
 *      own (PQA, PQB) and refuses a database whose name lacks "test".
 *
 * Nothing here reaches a model, a browser or the network: the renderer and
 * the reader (plan-render.js, plan-read.js) are stand-ins that record what
 * they were asked, and ANTHROPIC_API_KEY is removed before anything loads.
 * The database is reached through a pool, so statements sent at once really
 * run at once (the money tests need that).
 */

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const root = p => path.resolve(__dirname, '..', p);

delete process.env.ANTHROPIC_API_KEY;
delete process.env.PLAN_READER_ENABLED;
process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-plan-queue';
process.env.DATABASE_URL = 'postgres://planq:test@ep-planq-test.us-east-2.aws.neon.tech/neondb';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const section = name => console.log(`\n${name}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const realNeon = require('@neondatabase/serverless');
const { Pool, Client } = require('pg');
const jwt = require('jsonwebtoken');

const lib     = require(root('api/lib/mathis-library.js'));
const plans   = require(root('api/lib/mathis-plans.js'));
const handler = require(root('api/ai/mathis-library.js'));
// The queue is new in this step: on an older checkout it is missing, and
// every section that needs it fails rather than the whole file.
let queue = null;
try { queue = require(root('api/lib/plan-queue.js')); } catch (err) { console.error(`  (api/lib/plan-queue.js could not be loaded: ${err.message})`); }

const CO = 'PQA', CO2 = 'PQB';
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const today = () => lib.nyDay ? lib.nyDay() : new Date().toISOString().slice(0, 10);

lib._deps.docOcr = () => ({ ocrDocument: async () => { throw new Error('the scan reader must never be reached'); } });

const REAL = { error: console.error, info: console.info };
let quietDepth = 0;
async function quiet(fn) {
  if (quietDepth++ === 0) { console.error = () => {}; console.info = () => {}; }
  try { return await fn(); } finally { if (--quietDepth === 0) { console.error = REAL.error; console.info = REAL.info; } }
}

function mkRes() {
  const res = { statusCode: null, body: null, headers: {}, ended: null };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = b => { res.ended = b === undefined ? null : b; return res; };
  return res;
}

// ── The stand-ins for the reader lane ────────────────────────────────────
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('stand-in preview')]);
const EST = { cents: 30 };
const recordFor = (sheet, tag, extra = {}) => ({
  title_block: { sheet_number: { value: sheet.number || `C-${100 + sheet.seq}` }, sheet_title: { value: sheet.title || `SHEET ${sheet.seq} PLAN` } },
  notes: [`NOTE 1: ${tag}${sheet.seq} PROVIDE 4 INCH TOPSOIL AND SEED.`],
  unsure: [],
  ...extra,
});
const READ = { fn: null, calls: [] };
const ZOOM = { fn: null, calls: [] };
const PR = {
  READ_MODEL: 'claude-opus-5-5', READ_EFFORT: 'medium', RECORD_VERSION: 1, TILE_MODE_WORDS: 2500, RECORD_SCHEMA: {},
  // Like the real one: a sheet dense enough to read by tiles costs more.
  estimateSheet: o => ({ cents: Number(o.estWords) > 2500 ? Math.ceil(EST.cents * 1.6) : EST.cents, inputTokens: 9000, outputTokens: 3000 }),
  async readSheet(o) {
    READ.calls.push({ seq: o.sheet.seq, mode: o.mode, verbatim: o.verbatim, budgetMs: o.budgetMs });
    if (READ.fn) return READ.fn(o);
    return { record: recordFor(o.sheet, 'ALPHATOKEN'), usage: [{ model: 'claude-opus-5-5', input: 9000, output: 2000, cacheRead: 0, cacheWrite: 0 }], costCents: 12, calls: 1 };
  },
  zoomItems: rec => (rec && Array.isArray(rec.unsure) ? rec.unsure : []).slice(0, 6),
  async zoomRead(o) {
    ZOOM.calls.push(o.items.length);
    if (ZOOM.fn) return ZOOM.fn(o);
    return { fixes: o.items.map(i => ({ index: i.index, text: `ZOOMFIX${i.index}` })), usage: [], costCents: 2 };
  },
  applyZoom: (rec, fixes) => ({ ...rec, unsure: [], notes: [...(rec.notes || []), ...fixes.map(f => f.text)] }),
  recordToText: (rec, { header }) => [header, ...((rec && rec.notes) || [])].join('\n'),
  scrubRecord: r => r,
  costCents: () => 0,
};
plans._deps.planRead = () => PR;

const RENDER = { opened: 0, closed: 0, calls: 0, live: 0, maxLive: 0, fn: null };
const RENDER_MOD = {
  async openRenderer() {
    RENDER.opened++;
    return {
      async renderSheet(o) {
        RENDER.calls++; RENDER.live++; RENDER.maxLive = Math.max(RENDER.maxLive, RENDER.live);
        try {
          await sleep(3);
          if (RENDER.fn) return await RENDER.fn(o);
          return { sheetIn: { w: 36, h: 24 }, overview: {}, tiles: [], textLines: [], density: { strokes: 3000, estWords: 300 },
            inkFraction: 0.05, blank: false, imageOnly: false, preview: JPEG, ms: 3 };
        } finally { RENDER.live--; }
      },
      async renderCrops(o) { return (o.boxes || []).map(() => ({ mediaType: 'image/png', data: Buffer.from('crop'), width: 10, height: 10, dpi: 250, tokens: 1 })); },
      async close() { RENDER.closed++; },
    };
  },
};
const DEPS = {
  render: () => RENDER_MOD, read: () => PR, modelCall: () => ({ client: () => ({}) }), launch: () => undefined,
  random: () => 0.5,
};
const runQ = (o = {}) => quiet(() => queue.runQueue(sqlRef.sql, { sweep: false, minCallMs: 0, ...o, deps: { ...DEPS, ...(o.deps || {}) } }));
const sqlRef = { sql: null };

// Every answer the endpoint gave, to look for an amount of money in.
const ANSWERS = [];

(async () => {
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_planq_test';
  const dbName = (URL.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  const pool = new Pool({ connectionString: URL, max: 14 });
  const q = (text, values) => pool.query(text, values).then(r => r.rows);

  // Every statement that touches a library or plan table during an endpoint
  // call carries the caller's company, and no other.
  const EXPECT = { company: null, violations: [] };
  function scopeCheck(text, params) {
    if (!/mathis_library_|mathis_plan_/.test(text) || !EXPECT.company) return;
    const t = text.replace(/\s+/g, ' ').trim();
    // A run of the reader going on meanwhile (a test calls the endpoint from
    // inside a stand-in read): its claim is company-wide by design.
    if (/^WITH live AS/.test(t)) return;
    // A platform admin's switch may name another company (plan_reader_set).
    if (/^INSERT INTO mathis_plan_reader /.test(t)) return;
    let ok;
    if (/^INSERT INTO mathis_library_chunks/.test(t) || /^INSERT INTO mathis_plan_merge_chunks/.test(t)) {
      ok = params.includes(EXPECT.company);
    } else {
      const hits = [...t.matchAll(/company_code\s*=\s*\$(\d+)/g)].map(m => params[Number(m[1]) - 1]);
      ok = hits.length > 0 && hits.every(x => x === EXPECT.company);
    }
    if (!ok) EXPECT.violations.push(t.slice(0, 140));
  }
  const STATS = { count: 0, log: null };
  const HOOK = { re: null, fn: null };
  const RAW = { rowMode: 'array', types: { getTypeParser: () => v => v } };
  const neonRows = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const batch = JSON.parse(init.body);
    if (Array.isArray(batch.queries)) {
      const tx = new Client({ connectionString: URL });
      await tx.connect();
      try {
        await tx.query('BEGIN');
        const results = [];
        for (const x of batch.queries) {
          STATS.count++;
          scopeCheck(x.query, x.params || []);
          results.push(neonRows(await tx.query({ text: x.query, values: x.params, ...RAW })));
        }
        await tx.query('COMMIT');
        return new Response(JSON.stringify({ results }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      } catch (e) {
        await tx.query('ROLLBACK').catch(() => {});
        return new Response(JSON.stringify({ message: e.message, code: e.code }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      } finally { await tx.end().catch(() => {}); }
    }
    const { query, params } = batch;
    STATS.count++;
    if (STATS.log) STATS.log.push(query);
    if (HOOK.re && HOOK.re.test(query)) { const fn = HOOK.fn; HOOK.re = null; HOOK.fn = null; await fn(); }
    scopeCheck(query, params || []);
    let body, status = 200;
    try {
      body = JSON.stringify(neonRows(await pool.query({ text: query, values: params, ...RAW })));
    } catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };
  const sql = realNeon.neon(process.env.DATABASE_URL);
  sqlRef.sql = sql;

  async function call({ method = 'GET', query = {}, body, token } = {}) {
    EXPECT.company = token ? String(jwt.decode(token).companyCode).toUpperCase() : null;
    const res = mkRes();
    await quiet(() => handler({ method, headers: token ? { authorization: `Bearer ${token}` } : {}, query, body }, res));
    EXPECT.company = null;
    if (res.body != null) ANSWERS.push({ what: `${method} ${body && body.action ? body.action : JSON.stringify(query)}`, body: res.body });
    return res;
  }
  const act = (token, action, extra = {}) => call({ method: 'POST', token, body: { action, ...extra } });
  const meta = async (token, id) => { const r = await call({ token, query: { id: String(id) } }); return r.body && r.body.document; };
  const reading = async (token, id) => { const d = await meta(token, id); return d && d.plan && d.plan.reading; };

  // A section that throws (an older checkout without the queue, say) fails
  // there and the file goes on.
  async function part(name, fn) {
    section(name);
    try { await fn(); } catch (err) { assert(`${name}: ran to the end`, false, err && err.stack); }
  }
  const needQueue = () => { if (!queue) throw new Error('api/lib/plan-queue.js is missing'); };

  try {
    // ── The schema ───────────────────────────────────────────────────────
    await part('The schema, applied twice the way every deploy does', async () => {
      const statementsIn = file => fs.readFileSync(root(file), 'utf8')
        .split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
        .split(';').map(s => s.trim()).filter(Boolean);
      const all = [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')];
      let error = null;
      for (let pass = 1; pass <= 2 && !error; pass++) {
        for (const s of all) {
          try { await pool.query(s); } catch (e) { error = `pass ${pass}: ${e.message} in ${s.slice(0, 80)}`; break; }
        }
      }
      assert('auth-schema.sql then neon-schema.sql apply twice, cleanly', !error, error);
      const cols = await q(`SELECT table_name, column_name FROM information_schema.columns
        WHERE table_name IN ('mathis_plan_sheets', 'mathis_plan_sets', 'mathis_plan_previews', 'mathis_plan_spend', 'mathis_plan_reader')`);
      const has = (t, c) => cols.some(x => x.table_name === t && x.column_name === c);
      assert('the reader\'s columns and tables are there: step, verbatim, zoomed, record_cut, reserved_cents, reserve_day, handbacks; chunk_layout, paused_day; previews, spend, reader',
        ['step', 'verbatim', 'zoomed', 'record_cut', 'reserved_cents', 'reserve_day', 'handbacks'].every(c => has('mathis_plan_sheets', c))
          && ['chunk_layout', 'paused_day'].every(c => has('mathis_plan_sets', c))
          && has('mathis_plan_previews', 'bytes') && has('mathis_plan_spend', 'cents') && has('mathis_plan_reader', 'daily_cap_cents'),
        JSON.stringify(cols.filter(c => /plan_(previews|spend|reader)/.test(c.table_name))));
      const def = await q(`SELECT column_default FROM information_schema.columns WHERE table_name = 'mathis_plan_reader' AND column_name IN ('enabled', 'daily_cap_cents') ORDER BY column_name`);
      assert('…a company\'s reader is off unless turned on, its daily cap $100 (10000 cents)',
        def.length === 2 && /10000/.test(def[0].column_default) && /false/i.test(def[1].column_default), JSON.stringify(def));
    });

    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]);
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Queue A', '{turf,paving}'), ($2, 'Queue B', '{turf,paving}')", [CO, CO2]);
    const mkUser = async (company, username, divisionRoles, role = 'level1', platform = false) => {
      const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
        VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`, [username, company, role, divisionRoles ? JSON.stringify(divisionRoles) : null, platform]);
      const id = Number(r[0].id);
      return { id, token: jwt.sign({ userId: id, username, companyCode: company }, process.env.JWT_SECRET) };
    };
    await q("DELETE FROM users WHERE username LIKE 'pq-%'");
    const U = {
      sales:    await mkUser(CO, 'pq-sales', { turf: 'sales' }, 'level1'),
      l1:       await mkUser(CO, 'pq-l1', { turf: 'level1' }, 'level1'),
      l2:       await mkUser(CO, 'pq-l2', { turf: 'level2' }, 'level2'),
      l3:       await mkUser(CO, 'pq-l3', { turf: 'level3' }, 'level3'),
      divAdmin: await mkUser(CO, 'pq-divadmin', { turf: 'admin' }, 'level2'),
      coAdmin:  await mkUser(CO, 'pq-coadmin', { paving: 'level1' }, 'admin'),
      platform: await mkUser(CO, 'pq-platform', { turf: 'level1' }, 'level1', true),
      paving3:  await mkUser(CO, 'pq-paving3', { paving: 'level3' }, 'level3'),
      privFull: await mkUser(CO, 'pq-privfull', { turf: 'level1', paving: 'level3' }, 'level3'),
      privBasic: await mkUser(CO, 'pq-privbasic', { turf: 'level2' }, 'level2'),
      owner:    await mkUser(CO, 'pq-owner', { turf: 'level3' }, 'level3'),
      other:    await mkUser(CO2, 'pq-other', { turf: 'admin', paving: 'admin' }, 'admin'),
    };

    // A plan set made directly in the tables, as the first step leaves one:
    // its sheets 'stored', their parts, and its chunks (the index, then each
    // sheet) — numbered the reader's way (layout 2) or the first step's (1).
    let made = 0;
    async function mkSet({ co = CO, owner = U.owner, visibility = 'division', division = 'turf', minLevel = 'basic', title, n = 3,
      layout = 2, status = 'ready', stage = 'ready', hoursAgo = 0, shas = {}, scans = [], kind = 'plans' } = {}) {
      const t = title || `Set ${++made}`;
      const d = (await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
          content_type, kind, size_bytes, part_count, status, pages, created_at)
        VALUES ($1, $2, 'Owner', $3, $4, $5, $6, $6, $11, $7, 1000, 0, $8, $9, NOW() - make_interval(hours => $10)) RETURNING id`,
      [co, owner.id, visibility, visibility === 'division' ? division : null, minLevel, t, kind, status, n, hoursAgo,
        kind === 'plans' ? lib.PLAN_CONTENT_TYPE : 'application/pdf']))[0];
      const docId = Number(d.id);
      if (kind !== 'plans') return { docId, id: docId, sheets: [] };
      await q(`INSERT INTO mathis_plan_sets (doc_id, company_code, stage, sheet_count, total_bytes, chunk_layout) VALUES ($1, $2, $3, $4, 1000, $5)`,
        [docId, co, stage, n, layout]);
      const rows = [];
      for (let i = 1; i <= n; i++) {
        const bytes = Buffer.from(`%PDF-1.7 stand-in sheet ${docId}-${i}`);
        const scan = scans.includes(i);
        const text = scan ? null : `GENERAL NOTES SHEET ${i}. TEXTTOKEN${docId}X${i} REMOVE EXISTING TURF.`;
        const r = (await q(`INSERT INTO mathis_plan_sheets (doc_id, company_code, seq, source_name, size_bytes, sha256, part_count,
            width_pt, height_pt, rotation, text_words, text_layer, scan, sheet_number, sheet_title, project_title, status)
          VALUES ($1, $2, $3, $4, $5, $6, 1, 2592, 1728, 0, 40, $7, $8, $9, $10, $11, $12) RETURNING id`,
        [docId, co, i, `sheet-${i}.pdf`, bytes.length, shas[i] || sha256(bytes), text, scan, `C-${100 + i}`, `SHEET ${i} PLAN`, t,
          stage === 'ready' ? 'stored' : 'uploading']))[0];
        await q('INSERT INTO mathis_plan_sheet_parts (sheet_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [r.id, co, bytes]);
        rows.push({ id: Number(r.id), seq: i, sheet_number: `C-${100 + i}`, sheet_title: `SHEET ${i} PLAN`, text_layer: text, scan,
          problem: null, text_cut: false, source_name: `sheet-${i}.pdf`, project_title: t, sha: shas[i] || sha256(bytes) });
      }
      if (status === 'ready') {
        let chunks = plans._test.chunksFor(t, rows.map(r => ({ ...r, record: null })));
        if (layout === 1) chunks = chunks.map((c, i) => ({ ...c, chunkNo: i + 1 }));
        for (const c of chunks) {
          await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, $4, $5)', [docId, co, c.chunkNo, c.page, c.body]);
        }
        await q('UPDATE mathis_library_docs SET text_chars = $2 WHERE id = $1', [docId, chunks.reduce((k, c) => k + c.body.length, 0)]);
      }
      return { docId, id: docId, title: t, sheets: rows };
    }
    const readerRow = (co, enabled, cap = 10000) => q(`INSERT INTO mathis_plan_reader (company_code, enabled, daily_cap_cents) VALUES ($1, $2, $3)
      ON CONFLICT (company_code) DO UPDATE SET enabled = EXCLUDED.enabled, daily_cap_cents = EXCLUDED.daily_cap_cents`, [co, enabled, cap]);
    const clean = async () => {
      await q('DELETE FROM mathis_library_docs WHERE company_code = ANY($1)', [[CO, CO2]]);
      await q('DELETE FROM mathis_plan_spend WHERE company_code = ANY($1)', [[CO, CO2]]);
      READ.fn = null; READ.calls = []; ZOOM.fn = null; ZOOM.calls = []; RENDER.fn = null; EST.cents = 30;
    };
    const sheetRows = id => q('SELECT * FROM mathis_plan_sheets WHERE doc_id = $1 ORDER BY seq', [id]);
    const setRow = async id => (await q('SELECT * FROM mathis_plan_sets WHERE doc_id = $1', [id]))[0];
    const chunksOf = id => q('SELECT chunk_no, page, body FROM mathis_library_chunks WHERE doc_id = $1 ORDER BY chunk_no', [id]);
    const dayCents = async (co = CO, day = today()) => Number(((await q('SELECT cents FROM mathis_plan_spend WHERE company_code = $1 AND day = $2', [co, day]))[0] || {}).cents || 0);
    const missingBody = async token => (await act(token, 'plan_read', { id: 999999999 })).body;
    const asSheet = (row, token) => ({ ...row, id: Number(row.id), doc_id: Number(row.doc_id), token: token || row.claim_token });
    const claimAll = async (limit = 6, allowScan = true, token = 'tok-' + crypto.randomBytes(4).toString('hex')) =>
      (await queue.claim(sql, { token, limit, today: today(), allowScan })).map(r => ({ ...r, token }));
    const secsUntil = async id => Number((await q('SELECT extract(epoch FROM next_try_at - NOW()) AS s FROM mathis_plan_sheets WHERE id = $1', [id]))[0].s);

    // ── The switch ───────────────────────────────────────────────────────
    await part('Off unless turned on: the deployment\'s switch AND the company\'s row', async () => {
      await clean();
      await q('DELETE FROM mathis_plan_reader WHERE company_code = ANY($1)', [[CO, CO2]]);
      const s = await mkSet({ title: 'Switch set' });
      let r = await act(U.l3.token, 'plan_read', { id: s.id });
      assert('PLAN_READER_ENABLED unset: plan_read answers 409 { code: \'reader_off\' } "Reading sheets as pictures isn\'t turned on yet."',
        r.statusCode === 409 && r.body.code === 'reader_off' && r.body.error === 'Reading sheets as pictures isn\'t turned on yet.', JSON.stringify(r.body));
      process.env.PLAN_READER_ENABLED = 'yes';
      await readerRow(CO, true);
      r = await act(U.l3.token, 'plan_read', { id: s.id });
      assert('…set to anything but \'1\' or \'true\' (here \'yes\'), it is still off, even with the company\'s row on',
        r.statusCode === 409 && r.body.code === 'reader_off', JSON.stringify(r.body));
      process.env.PLAN_READER_ENABLED = '1';
      await q('DELETE FROM mathis_plan_reader WHERE company_code = $1', [CO]);
      r = await act(U.l3.token, 'plan_read', { id: s.id });
      assert('…on, but the company has no reader row: still 409 reader_off', r.statusCode === 409 && r.body.code === 'reader_off', JSON.stringify(r.body));
      await readerRow(CO, false);
      r = await act(U.l3.token, 'plan_read', { id: s.id });
      const rd = await reading(U.l3.token, s.id);
      assert('…and with its row off: 409 reader_off, and the set\'s reading says readerOn false, canStart false',
        r.statusCode === 409 && r.body.code === 'reader_off' && rd && rd.readerOn === false && rd.canStart === false, JSON.stringify({ body: r.body, rd }));
      const none = await sheetRows(s.id);
      assert('…nothing was queued by any of those', none.every(x => x.status === 'stored'), none.map(x => x.status).join());

      // The run, off.
      needQueue();
      process.env.PLAN_READER_ENABLED = '0';
      await q("UPDATE mathis_plan_sheets SET status = 'queued', next_try_at = NOW() WHERE doc_id = $1", [s.id]);
      const before = STATS.count;
      const out = await runQ();
      assert('with the switch off, a run returns { off: true } before a single statement reaches the database',
        out.off === true && STATS.count === before && out.claimed === 0, JSON.stringify({ out, statements: STATS.count - before }));
      process.env.PLAN_READER_ENABLED = 'true';
      const out2 = await runQ();
      const after = await sheetRows(s.id);
      assert('…switched on (\'true\') with the company\'s row off: nothing is claimed, no browser is opened',
        out2.claimed === 0 && out2.browsers === 0 && after.every(x => x.status === 'queued'), JSON.stringify(out2));
    });

    // ── Turning a company's reader on ────────────────────────────────────
    await part('plan_reader_set: a platform admin only', async () => {
      process.env.PLAN_READER_ENABLED = '1';
      for (const who of ['l3', 'coAdmin', 'divAdmin']) {
        const r = await act(U[who].token, 'plan_reader_set', { enabled: true });
        assert(`${who}: 403 "Only a platform admin can turn the plan reader on or off."`,
          r.statusCode === 403 && r.body.error === 'Only a platform admin can turn the plan reader on or off.', JSON.stringify(r.body));
      }
      let r = await act(U.platform.token, 'plan_reader_set', { enabled: true });
      assert('a platform admin: 200 { ok, companyCode, enabled } — no cap or amount in it',
        r.statusCode === 200 && r.body.ok === true && r.body.companyCode === CO && r.body.enabled === true
          && Object.keys(r.body).sort().join() === 'companyCode,enabled,ok', JSON.stringify(r.body));
      const row = (await q('SELECT enabled, daily_cap_cents, updated_by FROM mathis_plan_reader WHERE company_code = $1', [CO]))[0];
      assert('…the row is on, its cap left as it was, and who turned it on is kept', row && row.enabled === true && Number(row.updated_by) === U.platform.id, JSON.stringify(row));
      r = await act(U.platform.token, 'plan_reader_set', { enabled: true, companyCode: CO2.toLowerCase(), dailyCapCents: 500 });
      const row2 = (await q('SELECT enabled, daily_cap_cents FROM mathis_plan_reader WHERE company_code = $1', [CO2]))[0];
      assert('…another company by its code (any case), with a daily cap', r.statusCode === 200 && r.body.companyCode === CO2 && row2 && row2.enabled && Number(row2.daily_cap_cents) === 500, JSON.stringify({ body: r.body, row2 }));
      const bad = [
        await act(U.platform.token, 'plan_reader_set', { enabled: 'yes' }),
        await act(U.platform.token, 'plan_reader_set', { enabled: true, dailyCapCents: -1 }),
        await act(U.platform.token, 'plan_reader_set', { enabled: true, dailyCapCents: 1.5 }),
        await act(U.platform.token, 'plan_reader_set', { enabled: true, companyCode: 'NO SUCH; CO' }),
      ];
      const missingCo = await act(U.platform.token, 'plan_reader_set', { enabled: true, companyCode: 'NOSUCHCO' });
      assert('…400 for a bad enabled, cap or code; 404 for a company that does not exist',
        bad.every(x => x.statusCode === 400) && missingCo.statusCode === 404, JSON.stringify([...bad, missingCo].map(x => [x.statusCode, x.body.error])));
      await act(U.platform.token, 'plan_reader_set', { enabled: false, companyCode: CO2 });
      const off2 = (await q('SELECT enabled FROM mathis_plan_reader WHERE company_code = $1', [CO2]))[0];
      assert('…and off again', off2 && off2.enabled === false);
    });

    // ── Who may start, pause, carry on, re-read ──────────────────────────
    await part('Who may start reading, pause, carry on and read a sheet again', async () => {
      await clean();
      process.env.PLAN_READER_ENABLED = '1';
      await readerRow(CO, true);
      const missing = await missingBody(U.l3.token);
      assert('(a set that does not exist answers 404 "No such document.")', missing && missing.error === 'No such document.', JSON.stringify(missing));
      const actions = [
        ['plan_read', id => ({ id })], ['plan_pause', id => ({ id })], ['plan_continue', id => ({ id })],
        ['plan_reread_sheet', id => ({ id, seq: 1 })],
      ];
      // Division set (turf, level 1 and up).
      const T = await mkSet({ title: 'Grid turf set' });
      for (const who of ['l1', 'l2']) {
        const got = [];
        for (const [a, b] of actions) got.push(await act(U[who].token, a, b(T.id)));
        assert(`${who} in turf: 403 "Reading the drawn notes needs a level 3 in the division this set is filed to." for every reader action`,
          got.every(r => r.statusCode === 403 && r.body.error === lib.PLAN_NEEDS_LEVEL3), JSON.stringify(got.map(r => [r.statusCode, r.body])));
        const rd = await reading(U[who].token, T.id);
        assert(`…but ${who} sees the set\'s reading (no start button: canStart false, canManageReading false)`,
          rd && rd.canStart === false && rd.canManageReading === false && rd.state === 'idle' && rd.toRead === 3, JSON.stringify(rd));
      }
      const sameAsMissing = async (who, id) => {
        const got = [];
        for (const [a, b] of actions) got.push(await act(U[who].token, a, b(id)));
        const miss = await missingBody(U[who].token);
        return got.every(r => r.statusCode === 404 && JSON.stringify(r.body) === JSON.stringify(miss)) ? true : JSON.stringify(got.map(r => [r.statusCode, r.body]));
      };
      let v = await sameAsMissing('sales', T.id);
      assert('sales: every reader action answers exactly as a set that does not exist (404)', v === true, v);
      v = await sameAsMissing('paving3', T.id);
      assert('a level 3 of another division, who cannot read the set: exactly as missing (404)', v === true, v);
      v = await sameAsMissing('other', T.id);
      assert('an admin of another company: exactly as missing (404)', v === true, v);
      const sm = await call({ token: U.sales.token, query: { id: String(T.id) } });
      assert('…and sales cannot see the set at all', sm.statusCode === 404, JSON.stringify(sm.body));
      let rd = await reading(U.l3.token, T.id);
      assert('a level 3 in turf sees the start button before anything is read (canStart, readerOn, 3 to read, minutes)',
        rd && rd.canStart === true && rd.readerOn === true && rd.toRead === 3 && rd.minutes && rd.minutes.low >= 5, JSON.stringify(rd));
      for (const who of ['l3', 'divAdmin', 'platform']) {
        const S = await mkSet({ title: `Grid ${who}` });
        const r = await act(U[who].token, 'plan_read', { id: S.id });
        assert(`${who}: plan_read 200, the sheets queued`, r.statusCode === 200 && r.body.ok === true && r.body.queued === 3, JSON.stringify(r.body));
        const p = await act(U[who].token, 'plan_pause', { id: S.id });
        const c = await act(U[who].token, 'plan_continue', { id: S.id });
        const rr = await act(U[who].token, 'plan_reread_sheet', { id: S.id, seq: 2, verbatim: true });
        assert(`${who}: pause, continue and re-read a sheet, 200 each`, p.statusCode === 200 && c.statusCode === 200 && rr.statusCode === 200,
          JSON.stringify([p.body, c.body, rr.body].map(x => x && (x.error || x.ok))));
      }
      // Company-wide set: company admins.
      const W = await mkSet({ title: 'Grid company set', visibility: 'company' });
      let r = await act(U.l3.token, 'plan_read', { id: W.id });
      assert('a company-wide set: a level 3 who is not a company admin gets 403', r.statusCode === 403 && r.body.error === lib.PLAN_NEEDS_LEVEL3, JSON.stringify(r.body));
      r = await act(U.coAdmin.token, 'plan_read', { id: W.id });
      assert('…a company admin starts it (200)', r.statusCode === 200 && r.body.queued === 3, JSON.stringify(r.body));
      // Private sets.
      const PF = await mkSet({ title: 'Grid private full', visibility: 'private', owner: U.privFull });
      const PB = await mkSet({ title: 'Grid private basic', visibility: 'private', owner: U.privBasic });
      r = await act(U.privBasic.token, 'plan_read', { id: PB.id });
      assert('a private set: its owner, level 3 nowhere, gets 403', r.statusCode === 403 && r.body.error === lib.PLAN_NEEDS_LEVEL3, JSON.stringify(r.body));
      v = await sameAsMissing('l3', PF.id);
      assert('…anyone else, even a level 3, answers as missing (404)', v === true, v);
      r = await act(U.privFull.token, 'plan_read', { id: PF.id });
      assert('…its owner, level 3 in another division, starts it (200)', r.statusCode === 200 && r.body.queued === 3, JSON.stringify(r.body));
      rd = await reading(U.l1.token, T.id);
      assert('(a set not started still reads idle for a level 1)', rd && rd.state === 'idle');
    });

    // ── Starting: the answer, the estimate kept on the server, the old numbering converted ──
    await part('plan_read: what it answers, what it keeps on the server, and a first-step set put into the reader\'s numbering', async () => {
      await clean();
      const L = await mkSet({ title: 'Old layout set', n: 4, layout: 1 });
      const before = await chunksOf(L.id);
      assert('(the first step\'s numbering: 1..n across every sheet)', before.every((c, i) => c.chunk_no === i + 1) && before.length >= 5, before.map(c => c.chunk_no).join());
      const r = await act(U.l3.token, 'plan_read', { id: L.id });
      assert('200 { ok, queued: 4, reused: 0, minutes: { low, high }, document } — the answer the confirm is worded from',
        r.statusCode === 200 && r.body.ok === true && r.body.queued === 4 && r.body.reused === 0 && r.body.minutes
          && r.body.minutes.low >= 5 && r.body.minutes.high > r.body.minutes.low && r.body.document && r.body.document.id === L.id,
        JSON.stringify(r.body));
      const rd = r.body.document.plan.reading;
      assert('…its document says the set is queued, 4 waiting, no start button while it is', rd && rd.state === 'queued' && rd.queued === 4 && rd.canStart === false, JSON.stringify(rd));
      const st = await setRow(L.id);
      assert('the estimate and the set\'s cap (1.5 × the estimate) are kept on the server only', Number(st.estimate_cents) === 120 && Number(st.cap_cents) === 180
        && Number(st.started_by) === U.l3.id && st.started_at && Number(st.chunk_layout) === 2, JSON.stringify(st));
      const after = await chunksOf(L.id);
      const idx = after.filter(c => c.page === null);
      const shs = await sheetRows(L.id);
      const ok = after.length === before.length
        && after.map(c => c.body).join('\u0001') === before.map(c => c.body).join('\u0001')
        && idx.every((c, i) => c.chunk_no === i + 1)
        && after.filter(c => c.page !== null).every(c => {
          const sh = shs[c.page - 1];
          const mine = after.filter(x => x.page === c.page);
          return sh && mine.every((x, j) => x.chunk_no === Number(sh.seq) * 1000 + j);
        });
      assert('the first step\'s chunks renumbered (the index at 1.., sheet seq k at k×1000..), every body unchanged and in the same order', ok,
        JSON.stringify(after.map(c => [c.chunk_no, c.page])));
      const m68 = lib.readMinutes(68);
      assert('the time is said in minutes, rounded to five: 68 sheets read in about 20–30 minutes; one sheet about 5–10',
        m68 && m68.low === 20 && m68.high === 30 && lib.readMinutes(1).low === 5 && lib.readMinutes(1).high === 10 && lib.readMinutes(0) === null,
        JSON.stringify({ m68, one: lib.readMinutes(1) }));
      const r2 = await act(U.l3.token, 'plan_read', { id: L.id });
      assert('pressed again: 200, nothing more queued', r2.statusCode === 200 && r2.body.queued === 0, JSON.stringify(r2.body));
      // The conversion is one statement, and does nothing to a set already in the new numbering.
      const L2 = await mkSet({ title: 'Old layout two', n: 2, layout: 1 });
      STATS.log = [];
      const did = await plans.convertLayout(sql, CO, L2.id);
      const sent = STATS.log; STATS.log = null;
      const again = await plans.convertLayout(sql, CO, L2.id);
      assert('converting a set is ONE statement (nothing to see half done), and a second time changes nothing',
        did === true && sent.length === 1 && again === false && Number((await setRow(L2.id)).chunk_layout) === 2, JSON.stringify({ did, sent: sent.length, again }));
      const text = await lib.readDocument(sql, { userId: U.l3.id, username: 'pq-l3', companyCode: CO, role: 'level3', divisionRoles: { turf: 'level3' }, allowedDivisions: ['turf'] }, L2.id);
      assert('…and read_library_document still reads the index first, then the sheets in order',
        text && /^Sheet index of the plan set/.test(text.text) && text.text.indexOf('[sheet 1]') > 0 && text.text.indexOf('[sheet 2]') > text.text.indexOf('[sheet 1]'),
        text && text.text.slice(0, 300));
    });

    // ── Claiming ─────────────────────────────────────────────────────────
    await part('Claiming: one sheet per set per pick, oldest set first, never past six in flight', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true);
      const A = await mkSet({ title: 'Claim A', n: 4 });
      const B = await mkSet({ title: 'Claim B', n: 4 });
      const C = await mkSet({ title: 'Claim C', n: 4 });
      for (const s of [A, B, C]) await act(U.l3.token, 'plan_read', { id: s.id });
      await q("UPDATE mathis_plan_sets SET started_at = NOW() - make_interval(mins => $2) WHERE doc_id = $1", [A.id, 3]);
      await q("UPDATE mathis_plan_sets SET started_at = NOW() - make_interval(mins => $2) WHERE doc_id = $1", [B.id, 2]);
      await q("UPDATE mathis_plan_sets SET started_at = NOW() - make_interval(mins => $2) WHERE doc_id = $1", [C.id, 1]);
      const first = await claimAll(6);
      assert('the first pick: one sheet of each set (its first), the oldest set first',
        first.length === 3 && first.map(x => Number(x.doc_id)).join() === [A.id, B.id, C.id].join() && first.every(x => Number(x.seq) === 1 && Number(x.attempts) === 1),
        JSON.stringify(first.map(x => [x.doc_id, x.seq, x.attempts])));
      const second = await claimAll(6);
      assert('…the next pick: the next sheet of each', second.length === 3 && second.every(x => Number(x.seq) === 2), JSON.stringify(second.map(x => [x.doc_id, x.seq])));
      const third = await claimAll(6);
      assert('…and then none: six are in flight across every run', third.length === 0, JSON.stringify(third.map(x => [x.doc_id, x.seq])));
      const live = Number((await q("SELECT count(*)::int AS n FROM mathis_plan_sheets WHERE status = 'reading' AND claim_token IS NOT NULL"))[0].n);
      assert('(each claimed sheet is reading, under its own claim\'s token)', live === 6 && first.every(x => x.token) && (await sheetRows(A.id))[0].claim_token === first[0].token, String(live));

      // Zoom first, paused sets skipped, a daily-limit pause lifting the next day.
      await clean();
      const Z = await mkSet({ title: 'Zoom first', n: 3 });
      await act(U.l3.token, 'plan_read', { id: Z.id });
      await q("UPDATE mathis_plan_sheets SET step = 'zoom', record = '{\"notes\":[]}'::jsonb WHERE doc_id = $1 AND seq = 3", [Z.id]);
      const z = await claimAll(1);
      assert('within a set, a zoom read waiting goes first', z.length === 1 && Number(z[0].seq) === 3 && z[0].step === 'zoom', JSON.stringify(z.map(x => [x.seq, x.step])));
      await clean();
      const P1 = await mkSet({ title: 'Paused', n: 2 });
      await act(U.l3.token, 'plan_read', { id: P1.id });
      await q("UPDATE mathis_plan_sets SET paused_reason = 'paused' WHERE doc_id = $1", [P1.id]);
      let got = await claimAll(6);
      assert('a paused set is not taken', got.length === 0, JSON.stringify(got));
      await q("UPDATE mathis_plan_sets SET paused_reason = 'set_limit' WHERE doc_id = $1", [P1.id]);
      got = await claimAll(6);
      assert('…nor one paused at its limit', got.length === 0);
      await q("UPDATE mathis_plan_sets SET paused_reason = 'daily_limit', paused_day = $2::date WHERE doc_id = $1", [P1.id, today()]);
      got = await claimAll(6);
      assert('…nor one paused by today\'s limit, today', got.length === 0);
      await q("UPDATE mathis_plan_sets SET paused_day = $2::date - 1 WHERE doc_id = $1", [P1.id, today()]);
      got = await claimAll(6);
      assert('…but one paused by yesterday\'s limit is taken again today', got.length === 1, JSON.stringify(got));
      await clean();
      const D = await mkSet({ title: 'Day cap', n: 2 });
      await act(U.l3.token, 'plan_read', { id: D.id });
      await readerRow(CO, true, 100);
      await q('INSERT INTO mathis_plan_spend (company_code, day, cents) VALUES ($1, $2, 100)', [CO, today()]);
      got = await claimAll(6);
      assert('a company that has used its day\'s cap: nothing of it is taken', got.length === 0);
      await q('DELETE FROM mathis_plan_spend WHERE company_code = $1', [CO]);
      await readerRow(CO, false);
      got = await claimAll(6);
      assert('…nor of a company whose reader is off', got.length === 0);
      await readerRow(CO, true);
      // Scans: one a run.
      await clean();
      const S1 = await mkSet({ title: 'Scans one', n: 3, scans: [1, 2, 3] });
      const S2 = await mkSet({ title: 'Scans two', n: 2, scans: [1, 2] });
      await act(U.l3.token, 'plan_read', { id: S1.id });
      await act(U.l3.token, 'plan_read', { id: S2.id });
      got = await claimAll(6);
      assert('scans (the memory hog): at most one is taken in a pick', got.length === 1 && got[0].scan === true, JSON.stringify(got.map(x => [x.doc_id, x.seq, x.scan])));
      got = await claimAll(6, false);
      assert('…and none once the run has one', got.length === 0);
      // Many runs at once: never the same sheet twice.
      await clean();
      const many = [];
      for (let i = 0; i < 5; i++) many.push(await mkSet({ title: `Race ${i}`, n: 4 }));
      for (const s of many) await act(U.l3.token, 'plan_read', { id: s.id });
      const tokens = ['ra', 'rb', 'rc', 'rd'];
      const raced = (await Promise.all(tokens.map(t => queue.claim(sql, { token: t, limit: 6, today: today() }).then(rows => rows.map(r => ({ ...r, t })))))).flat();
      const ids = raced.map(x => Number(x.id));
      const dbTokens = await q("SELECT id, claim_token FROM mathis_plan_sheets WHERE status = 'reading' AND doc_id = ANY($1)", [many.map(s => s.id)]);
      assert('four runs claiming at once: no sheet is taken twice, each under the token of the run that has it, about six in all',
        ids.length === new Set(ids).size && ids.length >= 1 && ids.length <= 9
          && raced.every(x => (dbTokens.find(d => Number(d.id) === Number(x.id)) || {}).claim_token === x.t) && dbTokens.length === ids.length,
        JSON.stringify({ claimed: ids.length, distinct: new Set(ids).size, db: dbTokens.length }));
    });

    // ── A claim taken over; a worker that comes back late ─────────────────
    await part('A claim whose run died is taken over (its held money settled at full); the late worker writes nothing', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true);
      const S = await mkSet({ title: 'Stale set', n: 2 });
      await act(U.l3.token, 'plan_read', { id: S.id });
      const [x] = await claimAll(1, true, 'tok-old');
      const held = await queue.reserve(sql, x, 30, today());
      let sh = (await sheetRows(S.id))[0], st = await setRow(S.id);
      assert('(the old run held 30 cents: on the sheet, the set and the day)', held === 'ok' && Number(sh.reserved_cents) === 30 && Number(st.reserved_cents) === 30 && await dayCents() === 30,
        JSON.stringify({ held, sheet: sh.reserved_cents, set: st.reserved_cents }));
      const chunksBefore = await chunksOf(S.id);
      await q("UPDATE mathis_plan_sheets SET claimed_at = NOW() - INTERVAL '16 minutes' WHERE id = $1", [x.id]);
      const [y] = await claimAll(1, true, 'tok-new');
      sh = (await sheetRows(S.id))[0]; st = await setRow(S.id);
      assert('a claim older than 15 minutes is taken first, a new token stamped, the try counted again',
        y && Number(y.id) === Number(x.id) && y.was === 'reading' && Number(y.attempts) === 2 && sh.claim_token === 'tok-new', JSON.stringify(y));
      assert('…what the dead run held is settled at full: off the sheet and the set\'s held, onto its cost and the set\'s spent; the day keeps it',
        Number(sh.reserved_cents) === 0 && Number(sh.cost_cents) === 30 && Number(st.reserved_cents) === 0 && Number(st.spent_cents) === 30 && await dayCents() === 30,
        JSON.stringify({ sheet: [sh.reserved_cents, sh.cost_cents], set: [st.reserved_cents, st.spent_cents] }));
      const late = await plans.landRecord(sql, CO, { sheetId: Number(x.id), token: 'tok-old', record: recordFor({ seq: 1 }, 'LATETOKEN'), version: 1, mode: 'whole' });
      await queue.settle(sql, x, { held: 30, cents: 12, day: today() });
      const results = [await queue.handBack(sql, x), await queue.fail(sql, x, 'x'), await queue.retryLater(sql, x, { delayMs: 1000 }), await queue.touch(sql, x)];
      sh = (await sheetRows(S.id))[0]; st = await setRow(S.id);
      const chunksAfter = await chunksOf(S.id);
      assert('the late worker\'s record does not land, and its chunks are not touched', late.landed === false && JSON.stringify(chunksAfter) === JSON.stringify(chunksBefore),
        JSON.stringify(late));
      assert('…its settle leaves the sheet and set alone (already settled at full); the day takes what its call really cost',
        Number(sh.cost_cents) === 30 && Number(st.spent_cents) === 30 && await dayCents() === 12, JSON.stringify({ cost: sh.cost_cents, spent: st.spent_cents, day: await dayCents() }));
      assert('…and its hand-back, fail, retry and heartbeat all find nothing: the sheet stays the new run\'s',
        results.every(v => v === false) && sh.status === 'reading' && sh.claim_token === 'tok-new', JSON.stringify(results));
      const mine = await plans.landRecord(sql, CO, { sheetId: Number(x.id), token: 'tok-new', record: recordFor({ seq: 1 }, 'NEWTOKEN'), version: 1, mode: 'whole' });
      assert('the new run\'s record lands', mine.landed === true && (await chunksOf(S.id)).some(c => /NEWTOKEN1/.test(c.body)));
    });

    // ── Hand-back ────────────────────────────────────────────────────────
    await part('Handed back unread (the clock, a cap): the try is given back, a few times', async () => {
      needQueue();
      await clean();
      const S = await mkSet({ title: 'Hand back', n: 1 });
      await act(U.l3.token, 'plan_read', { id: S.id });
      const seen = [];
      for (let i = 1; i <= queue.HANDBACK_MAX + 1; i++) {
        const [x] = await claimAll(1);
        await queue.handBack(sql, x);
        const r = (await sheetRows(S.id))[0];
        seen.push([Number(r.attempts), Number(r.handbacks), r.status]);
      }
      assert(`each of the first ${queue.HANDBACK_MAX} hand-backs keeps the try (attempts back to 0), queued at once`,
        seen.slice(0, queue.HANDBACK_MAX).every(([a, h, s], i) => a === 0 && h === i + 1 && s === 'queued'), JSON.stringify(seen));
      assert('…past that, a hand-back counts its try', seen[queue.HANDBACK_MAX][0] === 1, JSON.stringify(seen[queue.HANDBACK_MAX]));
    });

    // ── Retries ──────────────────────────────────────────────────────────
    await part('Retries by what went wrong (PLAN 4.7)', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true);
      const one = async (title, fn) => {
        const S = await mkSet({ title, n: 1 });
        await act(U.l3.token, 'plan_read', { id: S.id });
        READ.fn = fn;
        const out = await runQ();
        return { S, out, row: (await sheetRows(S.id))[0] };
      };
      const err = (reason, extra = {}) => Object.assign(new Error(`RAW-API-TEXT-${reason} must never be kept`), { reason, costCents: 0, ...extra });
      let { S, out, row } = await one('Time-outs', async () => { throw err('timeout'); });
      const waits = [await secsUntil(row.id)];
      const tries = [Number(row.attempts)];
      for (let k = 0; k < 2; k++) {
        await q('UPDATE mathis_plan_sheets SET next_try_at = NOW() WHERE id = $1', [row.id]);
        await runQ();
        row = (await sheetRows(S.id))[0];
        waits.push(await secsUntil(row.id));
        tries.push(Number(row.attempts));
      }
      assert('a time-out tries again after 5, then 15, then 45 minutes, each try counted',
        Math.abs(waits[0] - 300) < 40 && Math.abs(waits[1] - 900) < 40 && Math.abs(waits[2] - 2700) < 40 && tries.join() === '1,2,3' && row.status === 'queued',
        JSON.stringify({ waits, tries, status: row.status, out }));
      await q('UPDATE mathis_plan_sheets SET next_try_at = NOW() WHERE id = $1', [row.id]);
      await runQ();
      row = (await sheetRows(S.id))[0];
      assert('…and after the fourth it fails with a plain sentence (never the API\'s words)',
        row.status === 'failed' && Number(row.attempts) === 4 && row.error === queue.FAIL.gave_up && !/RAW-API/.test(JSON.stringify(row)), JSON.stringify({ status: row.status, error: row.error }));
      ({ row } = await one('Unavailable', async () => { throw err('unavailable'); }));
      assert('the API unavailable: the same, 5 minutes first', row.status === 'queued' && Math.abs(await secsUntil(row.id) - 300) < 40 && Number(row.attempts) === 1);
      ({ row, out } = await one('Rate limited', async () => { throw err('rate_limited'); }));
      assert('a rate limit: back off 2–10 minutes (here 6), the try given back',
        row.status === 'queued' && Math.abs(await secsUntil(row.id) - 360) < 40 && Number(row.attempts) === 0, JSON.stringify({ secs: await secsUntil(row.id), attempts: row.attempts, out }));
      ({ row } = await one('Rate limited, told when', async () => { throw err('rate_limited', { retryAfterMs: 1000 }); }));
      assert('…never sooner than 2 minutes, even when told to come back in one second', Math.abs(await secsUntil(row.id) - 120) < 40);
      let modes = [];
      ({ S, row } = await one('Too long whole', async o => { modes.push(o.mode); if (o.mode === 'whole') throw err('max_tokens'); return { record: recordFor(o.sheet, 'TILETOKEN'), usage: [], costCents: 20 }; }));
      assert('out of tokens reading it whole: queued again at once in tile mode (the try counted), so the same run reads it by tiles — its bigger hold within the room a single sheet\'s cap makes',
        modes.join() === 'whole,tile' && row.status === 'read' && row.mode === 'tile' && Number(row.attempts) === 2 && (await setRow(S.id)).paused_reason === null,
        JSON.stringify({ modes, status: row.status, mode: row.mode, attempts: row.attempts, set: await setRow(S.id) }));
      for (const reason of ['refused', 'bad_request', 'invalid_json']) {
        ({ S, row } = await one(`Fails ${reason}`, async () => { throw err(reason); }));
        const sheets = (await call({ token: U.l1.token, query: { id: String(S.id), sheets: '1' } })).body.sheets;
        assert(`${reason}: the sheet fails at once with "${queue.FAIL[reason]}", shown as its reason`,
          row.status === 'failed' && row.error === queue.FAIL[reason] && sheets[0].reading.state === 'failed' && sheets[0].reading.reason === queue.FAIL[reason]
            && !/RAW-API/.test(JSON.stringify(sheets)), JSON.stringify({ status: row.status, error: row.error, reading: sheets[0].reading }));
      }
      // Drawing it went wrong.
      READ.fn = null;
      for (const reason of ['blank', 'encrypted']) {
        RENDER.fn = async () => { throw Object.assign(new Error('x'), { reason }); };
        ({ row } = await one(`Render ${reason}`, null));
        assert(`the sheet would not draw (${reason}): it fails with "${queue.FAIL[reason]}", and nothing was spent`,
          row.status === 'failed' && row.error === queue.FAIL[reason] && Number(row.cost_cents || 0) === 0, JSON.stringify({ status: row.status, error: row.error }));
      }
      const closedBefore = RENDER.closed;
      RENDER.fn = async () => { throw new Error('the browser died'); };
      ({ row, out } = await one('Render broke', null));
      RENDER.fn = null;
      assert('the browser itself broke: the sheet goes back with its try, no more are started, the browser is closed',
        row.status === 'queued' && Number(row.attempts) === 0 && out.handedBack === 1 && RENDER.closed > closedBefore, JSON.stringify({ row: [row.status, row.attempts], out }));
      // No key: nothing claimed.
      ({ row, out } = await (async () => {
        const S2 = await mkSet({ title: 'No key', n: 1 });
        await act(U.l3.token, 'plan_read', { id: S2.id });
        const o = await runQ({ deps: { modelCall: () => ({ client: () => { throw Object.assign(new Error('no key'), { reason: 'not_configured' }); } }) } });
        return { out: o, row: (await sheetRows(S2.id))[0] };
      })());
      assert('no API key: the run claims nothing and spends nothing (notConfigured)', out.notConfigured === true && out.claimed === 0 && row.status === 'queued', JSON.stringify(out));
      let real = null;
      try { require(root('api/lib/model-call.js')); real = true; } catch { real = false; }
      if (real) {
        const o = await runQ({ deps: { modelCall: () => require(root('api/lib/model-call.js')) } });
        assert('…and so with the real model-call.js and ANTHROPIC_API_KEY unset', o.notConfigured === true && o.claimed === 0, JSON.stringify(o));
      }
    });

    // ── Money ────────────────────────────────────────────────────────────
    await part('Money: held before a call in one statement each, never past a cap, settled after', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true, 100);
      const S = await mkSet({ title: 'Ten at once', n: 10 });
      await act(U.l3.token, 'plan_read', { id: S.id });
      await q("UPDATE mathis_plan_sets SET cap_cents = 100000 WHERE doc_id = $1", [S.id]);
      await q("UPDATE mathis_plan_sheets SET status = 'reading', claim_token = 'm' || seq, claimed_at = NOW() WHERE doc_id = $1", [S.id]);
      let rows = await sheetRows(S.id);
      let got = await Promise.all(rows.map(r => queue.reserve(sql, asSheet(r), 30, today())));
      let st = await setRow(S.id);
      assert('ten calls of 30 cents held at once against a $1.00 day: exactly three are held, the day never past its cap',
        got.filter(x => x === 'ok').length === 3 && got.filter(x => x === 'daily_limit').length === 7 && await dayCents() === 90 && Number(st.reserved_cents) === 90,
        JSON.stringify({ got, day: await dayCents(), set: st.reserved_cents }));
      // The set's cap.
      await clean();
      await readerRow(CO, true, 100000);
      const T = await mkSet({ title: 'Set cap', n: 10 });
      await act(U.l3.token, 'plan_read', { id: T.id });
      await q("UPDATE mathis_plan_sets SET cap_cents = 100 WHERE doc_id = $1", [T.id]);
      await q("UPDATE mathis_plan_sheets SET status = 'reading', claim_token = 't' || seq, claimed_at = NOW() WHERE doc_id = $1", [T.id]);
      rows = await sheetRows(T.id);
      got = await Promise.all(rows.map(r => queue.reserve(sql, asSheet(r), 30, today())));
      st = await setRow(T.id);
      rows = await sheetRows(T.id);
      assert('…and against a set\'s cap of $1.00: exactly three, the day\'s hold let go for the rest',
        got.filter(x => x === 'ok').length === 3 && got.filter(x => x === 'set_limit').length === 7 && Number(st.reserved_cents) === 90 && await dayCents() === 90
          && rows.filter(r => Number(r.reserved_cents) === 30).length === 3,
        JSON.stringify({ got, day: await dayCents(), set: st.reserved_cents }));
      const held = rows.find(r => Number(r.reserved_cents) === 30);
      await queue.settle(sql, asSheet(held), { held: 30, cents: 12, day: today(), tokensIn: 9000, tokensOut: 2000 });
      const h2 = (await q('SELECT * FROM mathis_plan_sheets WHERE id = $1', [held.id]))[0];
      st = await setRow(T.id);
      assert('settled to what the call cost: the sheet\'s hold to its cost, the set\'s to its spent, the day down to match',
        Number(h2.reserved_cents) === 0 && Number(h2.cost_cents) === 12 && Number(h2.tokens_in) === 9000 && Number(st.spent_cents) === 12 && Number(st.reserved_cents) === 60 && await dayCents() === 72,
        JSON.stringify({ sheet: [h2.reserved_cents, h2.cost_cents], set: [st.reserved_cents, st.spent_cents], day: await dayCents() }));

      // Through a run: a call whose cost is not known settles at all it held.
      await clean();
      await readerRow(CO, true, 10000);
      const U1 = await mkSet({ title: 'Unknown cost', n: 1 });
      await act(U.l3.token, 'plan_read', { id: U1.id });
      READ.fn = async () => { throw Object.assign(new Error('cut'), { reason: 'timeout', costKnown: false }); };
      await runQ();
      st = await setRow(U1.id);
      assert('a call cut off mid-stream (cost not known) settles at its full hold', Number(st.spent_cents) === 30 && Number(st.reserved_cents) === 0 && await dayCents() === 30,
        JSON.stringify({ spent: st.spent_cents, day: await dayCents() }));
      // The clock: a call still out at the hard stop is aborted and settles at full.
      await clean();
      const K = await mkSet({ title: 'Clock', n: 1 });
      await act(U.l3.token, 'plan_read', { id: K.id });
      let aborted = false;
      READ.fn = o => new Promise((_, rej) => o.signal.addEventListener('abort', () => { aborted = true; rej(Object.assign(new Error('aborted'), { reason: 'failed' })); }));
      const out = await runQ({ hardStopMs: 600, startNewMs: 300 });
      const k = (await sheetRows(K.id))[0];
      st = await setRow(K.id);
      assert('a call still out at the run\'s hard stop is aborted, settles at its full hold, and goes back with its try counted',
        aborted && k.status === 'queued' && Number(k.attempts) === 1 && Number(st.spent_cents) === 30 && /clock/.test(k.error || '') && out.retried === 1,
        JSON.stringify({ aborted, status: k.status, attempts: k.attempts, spent: st.spent_cents, error: k.error, out }));

      // Today's limit, through a run: the set pauses, picks up tomorrow.
      await clean();
      // A read that takes a moment, so every sheet's money is asked for while the first call is still out.
      const slow = async o => { await sleep(200); return { record: recordFor(o.sheet, 'ALPHATOKEN'), usage: [], costCents: 12 }; };
      READ.fn = slow;
      await readerRow(CO, true, 50);
      const DL = await mkSet({ title: 'Daily limit', n: 3 });
      await act(U.l3.token, 'plan_read', { id: DL.id });
      let o = await runQ();
      let sh = await sheetRows(DL.id);
      st = await setRow(DL.id);
      let rd = await reading(U.l1.token, DL.id);
      assert('past the company\'s day: what cannot be held goes back unread, and the set pauses on today\'s limit',
        sh.filter(x => x.status === 'read').length === 1 && sh.filter(x => x.status === 'queued').length === 2 && st.paused_reason === 'daily_limit'
          && String(st.paused_day).length > 0 && await dayCents() <= 50,
        JSON.stringify({ statuses: sh.map(x => x.status), paused: [st.paused_reason, st.paused_day], day: await dayCents(), o }));
      assert('…which every reader of the set sees as "Reading paused: today\'s reading limit is reached. It picks up again tomorrow."',
        rd && rd.state === 'paused' && rd.pausedReason === 'Reading paused: today\'s reading limit is reached. It picks up again tomorrow.', JSON.stringify(rd));
      o = await runQ();
      assert('…a run later the same day takes nothing of it', o.claimed === 0, JSON.stringify(o));
      const c409 = await act(U.l3.token, 'plan_continue', { id: DL.id });
      assert('…and "continue" says it picks up tomorrow (409), with no amount', c409.statusCode === 409 && c409.body.error === 'Today\'s reading limit is reached. Reading picks up again tomorrow.', JSON.stringify(c409.body));
      const tomorrow = Date.now() + 26 * 3600 * 1000;
      await readerRow(CO, true, 10000);
      o = await runQ({ deps: { now: () => tomorrow } });
      sh = await sheetRows(DL.id);
      st = await setRow(DL.id);
      assert('the next New York day, the run takes it up again: the rest read, the pause gone',
        sh.every(x => x.status === 'read') && st.paused_reason === null && await dayCents(CO, lib.nyDay(new Date(tomorrow))) > 0,
        JSON.stringify({ statuses: sh.map(x => x.status), paused: st.paused_reason, o }));
      await q('UPDATE mathis_plan_sets SET paused_reason = $2, paused_day = $3::date - 1 WHERE doc_id = $1', [DL.id, 'daily_limit', today()]);
      rd = await reading(U.l1.token, DL.id);
      assert('(a daily-limit pause from yesterday no longer reads as paused)', rd && rd.pausedReason === null, JSON.stringify(rd));

      // The set's limit: paused; continue (level 3) makes room.
      await clean();
      await readerRow(CO, true, 10000);
      READ.fn = slow;
      const SL = await mkSet({ title: 'Set limit', n: 3 });
      await act(U.l3.token, 'plan_read', { id: SL.id });
      await q('UPDATE mathis_plan_sets SET cap_cents = 40 WHERE doc_id = $1', [SL.id]);
      await runQ();
      st = await setRow(SL.id);
      rd = await reading(U.l2.token, SL.id);
      assert('past the set\'s cap: it pauses "Reading paused at this set\'s limit. A level 3 can let it continue."',
        st.paused_reason === 'set_limit' && rd && rd.state === 'paused' && rd.pausedReason === 'Reading paused at this set\'s limit. A level 3 can let it continue.',
        JSON.stringify({ paused: st.paused_reason, rd }));
      const l2c = await act(U.l2.token, 'plan_continue', { id: SL.id });
      const l3c = await act(U.l3.token, 'plan_continue', { id: SL.id });
      const st2 = await setRow(SL.id);
      assert('…a level 2 cannot let it continue (403); a level 3 can (200), the cap raised by a step chosen on the server, the pause gone',
        l2c.statusCode === 403 && l3c.statusCode === 200 && st2.paused_reason === null
          && Number(st2.cap_cents) === Number(st2.spent_cents) + Number(st2.reserved_cents) + 50 && Number(st2.cap_cents) > 40,
        JSON.stringify({ l2: l2c.statusCode, l3: l3c.body, cap: st2.cap_cents, spent: st2.spent_cents }));
      await runQ();
      sh = await sheetRows(SL.id);
      const st3 = await setRow(SL.id);
      assert('…the run reads what fits in that room and pauses at the limit again, never past it',
        sh.filter(x => x.status === 'read').length === 2 && st3.paused_reason === 'set_limit' && Number(st3.spent_cents) + Number(st3.reserved_cents) <= Number(st3.cap_cents),
        JSON.stringify({ st: sh.map(x => x.status), set: [st3.spent_cents, st3.reserved_cents, st3.cap_cents, st3.paused_reason] }));
      await act(U.l3.token, 'plan_continue', { id: SL.id });
      await runQ();
      sh = await sheetRows(SL.id);
      assert('…continued again, it reads the rest', sh.every(x => x.status === 'read'), sh.map(x => x.status).join());
      READ.fn = null;
    });

    // ── A record the database refuses ────────────────────────────────────
    await part('A record with characters the database refuses lands cleaned; one that still cannot be saved ends the claim, never paid for again', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true, 10000);
      const S = await mkSet({ title: 'Odd characters', n: 1 });
      await act(U.l3.token, 'plan_read', { id: S.id });
      // The stand-in reader's scrub passes everything through (as a reader
      // that missed a character would).
      READ.fn = async o => ({ record: { ...recordFor(o.sheet, 'NULTOKEN'), notes: ['NULTOKEN A\u0000B', 'HALF \ud800 PAIR', 'LOW \udc00'], 'odd\u0000key': 'v\u0000' },
        usage: [], costCents: 12 });
      let out = await runQ();
      let row = (await sheetRows(S.id))[0];
      const recText = row.record ? JSON.stringify(row.record) : '';
      const ch = await chunksOf(S.id);
      assert('a record holding a NUL and halves of surrogate pairs lands, cleaned (no NUL, every string whole)',
        row.status === 'read' && out.read === 1 && recText.includes('NULTOKEN A B') && !/\\u0000|\u0000/.test(recText) && !/[\ud800-\udfff]/.test(recText.replace(/[\ud800-\udbff][\udc00-\udfff]/g, '')) && !/\\ud[89a-f]/i.test(recText)
          && ch.some(c => c.body.includes('NULTOKEN A B')), JSON.stringify({ status: row.status, out, recText: recText.slice(0, 200) }));

      // The database refuses it all the same (any reason): the sheet fails in
      // plain words at once, its cost kept, the claim ended — not left to go
      // stale and be read (and paid for) again by the run that takes it over.
      await clean();
      await readerRow(CO, true, 10000);
      const T = await mkSet({ title: 'Not saved', n: 1 });
      await act(U.l3.token, 'plan_read', { id: T.id });
      READ.fn = null;
      const keep = plans.landRecord;
      plans.landRecord = async () => { throw Object.assign(new Error('RAW-DB-TEXT NOTE 1: ALPHATOKEN1 could not be stored'), { code: '22P05' }); };
      const logs = [];
      try {
        await quiet(async () => {
          console.error = (...a) => logs.push(a.join(' '));
          console.info = (...a) => logs.push(a.join(' '));
          out = await runQ();
        });
      } finally { plans.landRecord = keep; }
      row = (await sheetRows(T.id))[0];
      assert('the sheet fails at once with "What was read from this sheet could not be saved. You can try it again."',
        row.status === 'failed' && row.error === 'What was read from this sheet could not be saved. You can try it again.' && row.claim_token === null && out.failed === 1,
        JSON.stringify({ status: row.status, error: row.error, token: row.claim_token, out }));
      assert('…the call it made is paid for once, and kept', Number(row.cost_cents) === 12 && Number((await setRow(T.id)).spent_cents) === 12 && READ.calls.length === 1,
        JSON.stringify({ cost: row.cost_cents, calls: READ.calls.length }));
      assert('…and the log names neither the database\'s words nor the sheet\'s', logs.length > 0 && !logs.some(l => /RAW-DB-TEXT|ALPHATOKEN/.test(l)), logs.join(' | '));
      await q("UPDATE mathis_plan_sheets SET claimed_at = NOW() - interval '1 hour' WHERE doc_id = $1", [T.id]);
      out = await runQ();
      assert('a run later takes nothing of it: nothing read again, nothing paid again', out.claimed === 0 && READ.calls.length === 1, JSON.stringify(out));

      // A zoom read whose fixed record cannot be saved: the zoom is given up,
      // the first record stays, the claim ends.
      await clean();
      await readerRow(CO, true, 10000);
      const Z = await mkSet({ title: 'Zoom not saved', n: 1 });
      await act(U.l3.token, 'plan_read', { id: Z.id });
      READ.fn = async o => ({ record: recordFor(o.sheet, 'FIRSTREAD', { unsure: [{ index: 0, what: 'a size', read_as: '6"', box: { x: 1, y: 1, w: 1, h: 1 } }] }), usage: [], costCents: 12 });
      plans.landRecord = async (sql2, co, o) => {
        if (JSON.stringify(o.record).includes('ZOOMFIX')) throw Object.assign(new Error('RAW-DB-TEXT'), { code: '22P05' });
        return keep(sql2, co, o);
      };
      try { out = await runQ(); } finally { plans.landRecord = keep; }
      row = (await sheetRows(Z.id))[0];
      assert('a zoom that cannot be saved is given up: the sheet stays read, with its first record, the claim ended',
        row.status === 'read' && row.zoomed === true && row.claim_token === null && JSON.stringify(row.record).includes('FIRSTREAD') && !JSON.stringify(row.record).includes('ZOOMFIX')
          && ZOOM.calls.length === 1, JSON.stringify({ status: row.status, zoomed: row.zoomed, token: row.claim_token, zooms: ZOOM.calls.length }));
      READ.fn = null;
    });

    // ── The index follows the records ────────────────────────────────────
    await part('The set\'s index follows its records: written after each record lands, whatever becomes of the other sheets', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true, 10000);
      const S = await mkSet({ title: 'Index follows', n: 3 });
      await act(U.l3.token, 'plan_read', { id: S.id });
      const index = async () => (await chunksOf(S.id)).filter(c => Number(c.chunk_no) < plans.SHEET_SPAN).map(c => c.body).join('\n');
      const marked = (text, seq) => new RegExp(`Page ${seq}: C-${100 + seq} — [^\\n]*read from its pictures`).test(text);
      // Only the first sheet may be read this run; the others wait.
      await q("UPDATE mathis_plan_sheets SET next_try_at = NOW() + interval '1 hour' WHERE doc_id = $1 AND seq > 1", [S.id]);
      await runQ();
      let ix = await index();
      assert('mid-reading (two sheets still queued), the index already marks the sheet read from its pictures',
        marked(ix, 1) && !marked(ix, 2) && /The sheets marked "read from its pictures"/.test(ix), ix);
      // The rest: sheet 2 fails for good, sheet 3 is read and its zoom is given up.
      await q("UPDATE mathis_plan_sheets SET next_try_at = NOW() WHERE doc_id = $1", [S.id]);
      READ.fn = async o => {
        if (o.sheet.seq === 2) throw Object.assign(new Error('x'), { reason: 'refused', costCents: 0 });
        return { record: recordFor(o.sheet, 'THIRDTOKEN', { unsure: [{ index: 0, what: 'a size', read_as: '6"', box: { x: 1, y: 1, w: 1, h: 1 } }] }), usage: [], costCents: 12 };
      };
      ZOOM.fn = async () => { throw Object.assign(new Error('x'), { reason: 'refused', costCents: 0 }); };
      for (let k = 0; k < 3; k++) await runQ();
      const rows = await sheetRows(S.id);
      ix = await index();
      assert('after a sheet failed for good and another\'s zoom was given up, the index marks both sheets that were read',
        rows.map(r => r.status).join() === 'read,failed,read' && marked(ix, 1) && marked(ix, 3) && !marked(ix, 2), JSON.stringify({ st: rows.map(r => r.status), ix }));
      READ.fn = null; ZOOM.fn = null;
    });

    // ── Drawing on the run's clock ───────────────────────────────────────
    await part('Drawing is held to the run\'s clock: none starts once no call could follow, each given only the time that leaves room for its call', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true, 10000);
      const S = await mkSet({ title: 'Slow drawings', n: 4 });
      await act(U.l3.token, 'plan_read', { id: S.id });
      let clock = Date.now();
      const t0 = clock;
      const seen = [];
      // Each drawing takes 85 s of the run's clock.
      RENDER.fn = async o => {
        seen.push({ at: clock - t0, timeoutMs: o.timeoutMs });
        clock += 85000;
        return { sheetIn: { w: 36, h: 24 }, overview: {}, tiles: [], textLines: [], density: { strokes: 3000, estWords: 300 }, inkFraction: 0.05, blank: false, imageOnly: false, preview: JPEG, ms: 3 };
      };
      const out = await runQ({ startNewMs: 150000, hardStopMs: 270000, minCallMs: 60000, deps: { now: () => clock } });
      const rows = await sheetRows(S.id);
      assert('no drawing starts at or past the run\'s START_NEW time (150 s)', seen.length >= 1 && seen.every(x => x.at < 150000), JSON.stringify(seen));
      assert('each is given a limit that leaves a whole call\'s time before the hard stop (≤ 270 s − 60 s − its start, ≤ 90 s)',
        seen.every(x => Number.isFinite(x.timeoutMs) && x.timeoutMs <= Math.min(queue.RENDER_MAX_MS || 90000, 270000 - 60000 - x.at)), JSON.stringify(seen));
      assert('every drawing is over by then, whatever it takes (its limit ends by 210 s)', seen.every(x => x.at + x.timeoutMs <= 270000 - 60000), JSON.stringify(seen));
      assert('the sheets not read (not drawn, or drawn too late for a call) go back to the queue, their tries given back',
        rows.filter(r => r.status === 'read').length === out.read && out.read >= 1 && out.handedBack === out.claimed - out.read
          && rows.filter(r => r.status === 'queued').every(r => Number(r.attempts) === 0) && rows.filter(r => r.status === 'queued').length === 4 - out.read,
        JSON.stringify({ st: rows.map(r => [r.status, r.attempts]), out }));
      // A drawing that runs out of a limit the clock cut short: not the
      // sheet's fault (back, its try given back); one that runs out of the
      // whole limit is (tried later, its try counted).
      await clean();
      await readerRow(CO, true, 10000);
      const T = await mkSet({ title: 'Cut short', n: 1 });
      await act(U.l3.token, 'plan_read', { id: T.id });
      clock = Date.now();
      const limits = [];
      RENDER.fn = async o => { limits.push(o.timeoutMs); throw Object.assign(new Error('x'), { reason: 'timeout' }); };
      let o2 = await runQ({ startNewMs: 150000, hardStopMs: 140000, minCallMs: 60000, deps: { now: () => clock } });
      let t = (await sheetRows(T.id))[0];
      assert('a drawing out of a limit the clock cut short (80 s): back to the queue, its try given back', limits[0] === 80000 && t.status === 'queued' && Number(t.attempts) === 0 && o2.handedBack === 1,
        JSON.stringify({ limits, st: [t.status, t.attempts], o2 }));
      await q('UPDATE mathis_plan_sheets SET next_try_at = NOW() WHERE id = $1', [t.id]);
      o2 = await runQ({ startNewMs: 150000, hardStopMs: 270000, minCallMs: 60000, deps: { now: () => clock } });
      t = (await sheetRows(T.id))[0];
      assert('…out of its whole 90 s: tried again in 5 minutes, its try counted', limits[1] === 90000 && t.status === 'queued' && Number(t.attempts) === 1 && Math.abs(await secsUntil(t.id) - 300) < 40,
        JSON.stringify({ limits, st: [t.status, t.attempts], o2 }));
      RENDER.fn = null;
    });

    // ── A browser that dies; a sheet too heavy to draw ───────────────────
    await part('A browser that dies, and a sheet with too much drawn on it', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true, 10000);
      const one = async (title, fn) => {
        await clean();
        await readerRow(CO, true, 10000);
        const S = await mkSet({ title, n: 1 });
        await act(U.l3.token, 'plan_read', { id: S.id });
        RENDER.fn = fn;
        const out = await runQ();
        RENDER.fn = null;
        return { S, out, row: (await sheetRows(S.id))[0] };
      };
      const gone = before => Object.assign(new Error('x'), { reason: 'render_failed', browserGone: true, before });
      let { out, row } = await one('Found it dead', async () => { throw gone(true); });
      assert('a browser found already dead: the sheet goes back, its try given back', row.status === 'queued' && Number(row.attempts) === 0 && out.handedBack === 1,
        JSON.stringify({ row: [row.status, row.attempts], out }));
      let S;
      ({ S, out, row } = await one('Died drawing it', async () => { throw gone(false); }));
      assert('a browser that died drawing the sheet: its try counts, tried again in 5 minutes', row.status === 'queued' && Number(row.attempts) === 1 && Math.abs(await secsUntil(row.id) - 300) < 40,
        JSON.stringify({ row: [row.status, row.attempts], out }));
      for (let k = 0; k < 3; k++) {
        await q('UPDATE mathis_plan_sheets SET next_try_at = NOW() WHERE id = $1', [row.id]);
        RENDER.fn = async () => { throw gone(false); };
        await runQ();
        RENDER.fn = null;
      }
      row = (await sheetRows(S.id))[0];
      assert('…and after its fourth it fails in plain words', row.status === 'failed' && row.error === queue.FAIL.renderer_stopped && /stopped the reader/.test(String(row.error)),
        JSON.stringify({ status: row.status, error: row.error }));
      ({ out, row } = await one('Too heavy', async () => { throw Object.assign(new Error('x'), { reason: 'too_large', heavy: { paths: 400000 } }); }));
      assert('a sheet with too much drawn on it fails with "This sheet has too much drawn on it to be drawn for reading."',
        row.status === 'failed' && row.error === 'This sheet has too much drawn on it to be drawn for reading.' && Number(row.cost_cents || 0) === 0, JSON.stringify({ status: row.status, error: row.error }));
      // A renderer that says it is dead is closed and a new one opened.
      const closed0 = RENDER.closed, opened0 = RENDER.opened;
      const keepOpen = RENDER_MOD.openRenderer;
      RENDER_MOD.openRenderer = async () => {
        const r = await keepOpen();
        let n = 0;
        const draw = r.renderSheet;
        Object.defineProperty(r, 'dead', { get: () => n > 0 });
        r.renderSheet = async o => { n++; return draw(o); };
        return r;
      };
      try {
        const D = await mkSet({ title: 'Two in one run', n: 2 });
        await act(U.l3.token, 'plan_read', { id: D.id });
        out = await runQ();
        assert('a renderer that died is replaced before the next drawing (closed, a new one opened)', out.read === 2 && RENDER.opened - opened0 === 2 && RENDER.closed - closed0 === 2,
          JSON.stringify({ out, opened: RENDER.opened - opened0, closed: RENDER.closed - closed0 }));
      } finally { RENDER_MOD.openRenderer = keepOpen; }
    });

    // ── The company's day: never past its cap ────────────────────────────
    await part('The company\'s day holds the most each call could cost while it has room: an estimate that was wrong cannot carry it far past its cap', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true, 250);
      PR.worstCents = o => (o && o.crops ? 20 : 100);
      try {
        const S = await mkSet({ title: 'Dearer than estimated', n: 6 });
        await act(U.l3.token, 'plan_read', { id: S.id });
        await q('UPDATE mathis_plan_sets SET cap_cents = 100000 WHERE doc_id = $1', [S.id]);
        const during = [];
        const heldDay = [];
        // Each read costs three times its estimate of 30 cents.
        READ.fn = async o => {
          heldDay.push(Number((await q('SELECT reserved_day_cents FROM mathis_plan_sheets WHERE doc_id = $1 AND seq = $2', [S.id, o.sheet.seq]))[0].reserved_day_cents));
          await sleep(150);
          during.push(await dayCents());
          return { record: recordFor(o.sheet, 'DEAR'), usage: [], costCents: 90 };
        };
        const outs = [];
        for (let k = 0; k < 4; k++) outs.push(await runQ());
        const rows = await sheetRows(S.id);
        const st = await setRow(S.id);
        const spent = rows.reduce((n, r) => n + Number(r.cost_cents || 0), 0);
        const read = rows.filter(r => r.status === 'read').length;
        assert('while the day has room for a read\'s most (100 cents), it holds that; in its last stretch, the estimate (30)',
          heldDay.slice(0, 2).join() === '100,100' && heldDay.slice(2).every(h => h === 30), JSON.stringify(heldDay));
        assert('the day passes its cap of 250 only by what the one call held at its estimate cost beyond it (60): never three reads\' worth',
          Math.max(...during, await dayCents()) <= 250 + 60 && read === 3, JSON.stringify({ during, day: await dayCents(), spent, read, outs }));
        assert('…what was spent is what the day shows, every read paid in full', spent === await dayCents() && rows.filter(r => r.status === 'read').every(r => Number(r.cost_cents) === 90),
          JSON.stringify({ spent, day: await dayCents() }));
        assert('…a sheet that only waited for the others\' holds went back with its try given back, the set not paused for it',
          outs[0].handedBack >= 1 && outs[0].paused === 0 && rows.filter(r => r.status === 'queued').every(r => Number(r.attempts) === 0) && rows.every(r => r.status !== 'failed'),
          JSON.stringify({ outs, st: rows.map(r => [r.status, r.attempts]), paused: st.paused_reason }));
        assert('…and nothing is left held', rows.every(r => Number(r.reserved_cents) === 0 && Number(r.reserved_day_cents) === 0), JSON.stringify(rows.map(r => [r.reserved_cents, r.reserved_day_cents])));

        // The old rule still pauses: a cap that holds two estimates and no read's most.
        await clean();
        await readerRow(CO, true, 70);
        PR.worstCents = () => 100;
        READ.fn = async o => { await sleep(150); return { record: recordFor(o.sheet, 'SMALLCAP'), usage: [], costCents: 30 }; };
        const P = await mkSet({ title: 'Small cap', n: 4 });
        await act(U.l3.token, 'plan_read', { id: P.id });
        await q('UPDATE mathis_plan_sets SET cap_cents = 100000 WHERE doc_id = $1', [P.id]);
        const po = await runQ();
        const ps = await setRow(P.id);
        assert('a cap with room for two estimates and no read\'s most: two read at their estimates, then today\'s limit pauses the set, as before',
          (await sheetRows(P.id)).filter(r => r.status === 'read').length === 2 && ps.paused_reason === 'daily_limit' && await dayCents() === 60,
          JSON.stringify({ po, paused: ps.paused_reason, day: await dayCents() }));

        // A call cut off (its cost not known) keeps the most it could have cost on the day.
        await clean();
        await readerRow(CO, true, 10000);
        PR.worstCents = () => 100;
        const U1 = await mkSet({ title: 'Cut off, worst kept', n: 1 });
        await act(U.l3.token, 'plan_read', { id: U1.id });
        READ.fn = async () => { throw Object.assign(new Error('cut'), { reason: 'timeout', costKnown: false }); };
        await runQ();
        const s1 = await setRow(U1.id);
        assert('a call cut off mid-stream keeps its whole hold: the estimate on the set, the most it could cost on the day',
          Number(s1.spent_cents) === 30 && Number(s1.reserved_cents) === 0 && await dayCents() === 100, JSON.stringify({ spent: s1.spent_cents, day: await dayCents() }));
        // reserve() and settle() as before for a caller that gives no most.
        await clean();
        await readerRow(CO, true, 10000);
        const B = await mkSet({ title: 'As before', n: 1 });
        await act(U.l3.token, 'plan_read', { id: B.id });
        const [x] = await claimAll(1);
        const r = await queue.reserve(sql, x, 30, today());
        await queue.settle(sql, x, { held: 30, cents: 12, day: today() });
        assert('reserve() and settle() with no "most" hold and settle the estimate, as before', r === 'ok' && await dayCents() === 12, JSON.stringify({ r, day: await dayCents() }));
      } finally { delete PR.worstCents; READ.fn = null; }
    });

    // REGRESSION (integration, 2026-12-17): a company whose day was held by
    // its own reads in flight ('busy') stopped the whole run, so every other
    // company's queued sheets waited for the next run too.
    await part('A company whose day is held by its own reads in flight waits; other companies\' sheets are still read in that run', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true, 250);
      await readerRow(CO2, true, 10000);
      PR.worstCents = () => 100;
      try {
        const A1 = await mkSet({ title: 'Busy A one', n: 3 });
        const A2 = await mkSet({ title: 'Busy A two', n: 3 });
        const B = await mkSet({ co: CO2, owner: U.other, title: 'Other company', n: 6 });
        await act(U.l3.token, 'plan_read', { id: A1.id });
        await act(U.l3.token, 'plan_read', { id: A2.id });
        const rb = await act(U.other.token, 'plan_read', { id: B.id });
        await q('UPDATE mathis_plan_sets SET cap_cents = 100000 WHERE doc_id = ANY($1)', [[A1.id, A2.id, B.id]]);
        // Each read costs three times its estimate of 30 cents.
        READ.fn = async o => { await sleep(150); return { record: recordFor(o.sheet, 'BUSYCO'), usage: [], costCents: 90 }; };
        const out = await runQ();
        const a = [...await sheetRows(A1.id), ...await sheetRows(A2.id)];
        const b = await sheetRows(B.id);
        const aRead = a.filter(r => r.status === 'read').length;
        assert('the first company went busy: some of its sheets went back to wait, unread and not failed, its sets not paused',
          rb.statusCode === 200 && aRead < 6 && a.every(r => ['read', 'queued'].includes(r.status))
            && a.filter(r => r.status === 'queued').every(r => Number(r.attempts) === 0)
            && !(await setRow(A1.id)).paused_reason && !(await setRow(A2.id)).paused_reason,
          JSON.stringify({ out, a: a.map(r => [r.seq, r.status, r.attempts]) }));
        assert('…its day passed its cap only by what the reads held at their estimates cost beyond it',
          await dayCents() <= 250 + 60, String(await dayCents()));
        assert('…and the other company\'s six sheets were all read in that same run',
          b.every(r => r.status === 'read'), JSON.stringify({ out, b: b.map(r => [r.seq, r.status]) }));
        assert('…nothing is left held, for either company',
          [...a, ...b].every(r => Number(r.reserved_cents) === 0 && Number(r.reserved_day_cents) === 0));
      } finally { delete PR.worstCents; READ.fn = null; await readerRow(CO2, false); }
    });

    // REGRESSION (integration, 2026-12-17): two writers of one set's index at
    // the same moment (a run's reader and "Read every sheet" taking identical
    // sheets, or two runs) clashed on the chunk number, and the loser's index
    // was not written.
    await part('The set\'s index written by several writers at once: every write lands, one index left', async () => {
      await clean();
      const S = await mkSet({ title: 'Index at once', n: 5 });
      const before = (await chunksOf(S.id)).filter(c => c.chunk_no < plans.SHEET_SPAN);
      const results = await Promise.allSettled(Array.from({ length: 8 }, () => plans.refreshIndex(sql, CO, S.id)));
      const after = (await chunksOf(S.id)).filter(c => c.chunk_no < plans.SHEET_SPAN);
      assert('eight index writes at once: none fails on a chunk number already taken',
        results.every(r => r.status === 'fulfilled' && r.value === true),
        JSON.stringify(results.filter(r => r.status === 'rejected').map(r => r.reason && (r.reason.code || r.reason.message)).slice(0, 3)));
      assert('…and the set has one index, numbered from 1 with no gap, the same as before',
        after.length === before.length && after.every((c, i) => c.chunk_no === i + 1 && c.page === null && c.body === before[i].body),
        JSON.stringify({ before: before.length, after: after.map(c => c.chunk_no) }));
      const doc = (await q('SELECT text_chars FROM mathis_library_docs WHERE id = $1', [S.id]))[0];
      const sum = (await chunksOf(S.id)).reduce((n, c) => n + c.body.length, 0);
      assert('…its character count still matches its chunks', Number(doc.text_chars) === sum, JSON.stringify({ text_chars: doc.text_chars, sum }));
    });

    // ── Pause and continue ───────────────────────────────────────────────
    await part('Pause and continue', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true, 10000);
      const S = await mkSet({ title: 'Pause me', n: 3 });
      let r = await act(U.l3.token, 'plan_pause', { id: S.id });
      assert('nothing being read: pause answers 409 "This plan set isn\'t being read just now."', r.statusCode === 409 && r.body.error === 'This plan set isn\'t being read just now.', JSON.stringify(r.body));
      await act(U.l3.token, 'plan_read', { id: S.id });
      const [x] = await claimAll(1);
      r = await act(U.l3.token, 'plan_pause', { id: S.id });
      const rd = r.body.document && r.body.document.plan.reading;
      assert('pause: 200, the set paused "Reading paused. A level 3 can let it continue."',
        r.statusCode === 200 && rd.state === 'paused' && rd.pausedReason === 'Reading paused. A level 3 can let it continue.', JSON.stringify(rd));
      const landed = await plans.landRecord(sql, CO, { sheetId: Number(x.id), token: x.token, record: recordFor({ seq: 1 }, 'PAUSEDTOKEN'), version: 1, mode: 'whole' });
      assert('…a sheet being read when it was paused still lands', landed.landed === true);
      let o = await runQ();
      assert('…and no new sheet of it is taken', o.claimed === 0 && (await sheetRows(S.id)).filter(s => s.status === 'queued').length === 2, JSON.stringify(o));
      r = await act(U.l1.token, 'plan_continue', { id: S.id });
      assert('a level 1 cannot carry it on (403)', r.statusCode === 403);
      r = await act(U.l3.token, 'plan_continue', { id: S.id });
      o = await runQ();
      assert('continue (a level 3): 200, and the run reads the rest', r.statusCode === 200 && o.read === 2 && (await sheetRows(S.id)).every(s => s.status === 'read'), JSON.stringify({ body: r.body.error, o }));
    });

    // ── Deleted while it is read ─────────────────────────────────────────
    await part('A set deleted while a sheet of it is being read', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true, 10000);
      const S = await mkSet({ title: 'Delete me', n: 1 });
      await act(U.l3.token, 'plan_read', { id: S.id });
      let aborted = false, deleted = null;
      READ.fn = async o => {
        deleted = await call({ method: 'DELETE', token: U.owner.token, query: { id: String(S.id) } });
        await new Promise(res => { if (o.signal.aborted) res(); else o.signal.addEventListener('abort', res); });
        aborted = true;
        throw Object.assign(new Error('aborted'), { reason: 'failed', costKnown: false });
      };
      const out = await runQ({ deps: { heartbeatMs: 40 } });
      const left = await q('SELECT count(*)::int AS n FROM mathis_plan_sheets WHERE doc_id = $1', [S.id]);
      const chunks = await q('SELECT count(*)::int AS n FROM mathis_library_chunks WHERE doc_id = $1', [S.id]);
      assert('deleted mid-call: the heartbeat finds the sheet gone and stops the call; nothing is written, nothing retried',
        deleted && deleted.statusCode === 200 && aborted && out.gone === 1 && left[0].n === 0 && chunks[0].n === 0 && out.retried === 0,
        JSON.stringify({ del: deleted && deleted.statusCode, aborted, out, left, chunks }));
      assert('…the day keeps what was held (the cost of a stopped call is not known)', await dayCents() === 30, String(await dayCents()));
      const o2 = await runQ();
      assert('…and the next run has nothing to do for it (no further spending)', o2.claimed === 0 && await dayCents() === 30, JSON.stringify(o2));
      // Deleted after the call came back, before the record landed.
      const S2 = await mkSet({ title: 'Delete me later', n: 1 });
      await act(U.l3.token, 'plan_read', { id: S2.id });
      READ.fn = async o => {
        await call({ method: 'DELETE', token: U.owner.token, query: { id: String(S2.id) } });
        return { record: recordFor(o.sheet, 'GONETOKEN'), usage: [], costCents: 12 };
      };
      const o3 = await runQ();
      const g = await q("SELECT count(*)::int AS n FROM mathis_library_chunks WHERE body LIKE '%GONETOKEN%'");
      assert('deleted after its call came back: the record finds no sheet and writes nothing; the day settles to the real cost',
        o3.gone === 1 && g[0].n === 0 && await dayCents() === 42, JSON.stringify({ o3, chunks: g[0].n, day: await dayCents() }));
    });

    // ── Read again ───────────────────────────────────────────────────────
    await part('One sheet read again: the old reading stays until the new one lands, and only that sheet\'s chunks change', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true, 10000);
      const S = await mkSet({ title: 'Read again', n: 3 });
      await act(U.l3.token, 'plan_read', { id: S.id });
      await runQ();
      const before = await chunksOf(S.id);
      const others = before.filter(c => c.page !== 2);
      let r = await act(U.l1.token, 'plan_reread_sheet', { id: S.id, seq: 2 });
      assert('a level 1 cannot (403)', r.statusCode === 403);
      r = await act(U.l3.token, 'plan_reread_sheet', { id: S.id, seq: 2, verbatim: true });
      let sh = (await sheetRows(S.id))[1];
      assert('a level 3: 200 { ok, sheet: { seq: 2, state: \'queued\', verbatim: true }, minutes, document }',
        r.statusCode === 200 && r.body.ok && r.body.sheet && r.body.sheet.seq === 2 && r.body.sheet.state === 'queued' && r.body.sheet.verbatim === true && r.body.minutes,
        JSON.stringify(r.body));
      assert('…queued word for word, its record and chunks still the old reading',
        sh.status === 'queued' && sh.verbatim === true && /ALPHATOKEN2/.test(JSON.stringify(sh.record)) && JSON.stringify(await chunksOf(S.id)) === JSON.stringify(before),
        JSON.stringify({ status: sh.status, verbatim: sh.verbatim }));
      READ.fn = async o => ({ record: recordFor(o.sheet, 'BETATOKEN'), usage: [], costCents: 14 });
      await q("UPDATE mathis_plan_sheets SET status = 'reading', claim_token = 'busy', claimed_at = NOW() WHERE id = $1", [sh.id]);
      r = await act(U.l3.token, 'plan_reread_sheet', { id: S.id, seq: 2 });
      assert('while it is being read: 409 "This sheet is being read just now. Try again once it is done."', r.statusCode === 409 && r.body.error === 'This sheet is being read just now. Try again once it is done.', JSON.stringify(r.body));
      await q("UPDATE mathis_plan_sheets SET status = 'queued', claim_token = NULL, claimed_at = NULL WHERE id = $1", [sh.id]);
      await runQ();
      const after = await chunksOf(S.id);
      const mine = after.filter(c => c.page === 2);
      sh = (await sheetRows(S.id))[1];
      assert('the new reading lands: that sheet\'s chunks now say BETATOKEN2, word for word, and nothing of the old one',
        sh.status === 'read' && mine.length > 0 && mine.some(c => /BETATOKEN2/.test(c.body)) && !mine.some(c => /ALPHATOKEN2/.test(c.body))
          && mine.every(c => /read from the sheet's pictures/.test(c.body)) && mine[0].body.includes('Copied word for word.')
          && mine.every((c, j) => c.chunk_no === 2000 + j),
        JSON.stringify(mine.map(c => [c.chunk_no, c.body.slice(0, 160)])));
      assert('…every other sheet\'s chunks exactly as they were', JSON.stringify(after.filter(c => c.page !== 2 && c.page !== null)) === JSON.stringify(others.filter(c => c.page !== null)));
      const missing = await missingBody(U.paving3.token);
      r = await act(U.paving3.token, 'plan_reread_sheet', { id: S.id, seq: 2 });
      assert('…and a login who cannot read the set gets exactly what a missing set answers', r.statusCode === 404 && JSON.stringify(r.body) === JSON.stringify(missing));
    });

    // ── An identical sheet already read ──────────────────────────────────
    await part('A sheet identical to one already read (same SHA-256) is taken from it, at no cost, when its twin can be read', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true, 10000);
      const X = await mkSet({ title: 'Twin source', n: 2 });
      await act(U.l3.token, 'plan_read', { id: X.id });
      await runQ();
      const xs = await sheetRows(X.id);
      const Y = await mkSet({ title: 'Twin copy', n: 2, shas: { 1: xs[0].sha256 } });
      const callsBefore = READ.calls.length;
      const r = await act(U.l3.token, 'plan_read', { id: Y.id });
      const ys = await sheetRows(Y.id);
      const yc = await chunksOf(Y.id);
      const pv = await q('SELECT count(*)::int AS n FROM mathis_plan_previews WHERE sheet_id = $1', [ys[0].id]);
      assert('plan_read: 1 reused, 1 queued; the twin\'s record copied, the sheet read',
        r.statusCode === 200 && r.body.reused === 1 && r.body.queued === 1 && ys[0].status === 'read' && JSON.stringify(ys[0].record) === JSON.stringify(xs[0].record) && ys[1].status === 'queued',
        JSON.stringify({ body: r.body, st: ys.map(s => s.status) }));
      assert('…its chunks are under this set\'s own header, its preview copied, and no call was made for it',
        yc.filter(c => c.page === 1).every(c => c.body.startsWith('Plan set "Twin copy"')) && pv[0].n === 1 && READ.calls.length === callsBefore,
        JSON.stringify(yc.filter(c => c.page === 1).map(c => c.body.slice(0, 80))));
      assert('…and only the sheet left to read was estimated', Number((await setRow(Y.id)).estimate_cents) === 30);
      const yIndex = yc.filter(c => Number(c.chunk_no) < plans.SHEET_SPAN).map(c => c.body).join('\n');
      assert('…and the set\'s index marks it read from its pictures at once, while the other sheet is still queued',
        /Page 1: C-101 — [^\n]*read from its pictures/.test(yIndex) && !/Page 2: C-102 — [^\n]*read from its pictures/.test(yIndex), yIndex);
      // Not from a set this login cannot read.
      const Z = await mkSet({ title: 'Hidden source', n: 1, visibility: 'private', owner: U.privFull });
      await act(U.privFull.token, 'plan_read', { id: Z.id });
      await runQ();
      const zs = await sheetRows(Z.id);
      const W = await mkSet({ title: 'Hidden copy', n: 1, shas: { 1: zs[0].sha256 } });
      const r2 = await act(U.l3.token, 'plan_read', { id: W.id });
      assert('…but never from a set this login cannot read: then it is queued like any sheet', r2.statusCode === 200 && r2.body.reused === 0 && r2.body.queued === 1, JSON.stringify(r2.body));
      // Not from a record of another version.
      await q('UPDATE mathis_plan_sheets SET record_version = 0 WHERE doc_id = $1', [X.id]);
      const V = await mkSet({ title: 'Old version copy', n: 1, shas: { 1: xs[1].sha256 } });
      const r3 = await act(U.l3.token, 'plan_read', { id: V.id });
      assert('…nor from a record of an older version', r3.body.reused === 0 && r3.body.queued === 1, JSON.stringify(r3.body));
    });

    // ── The sweep ────────────────────────────────────────────────────────
    await part('The sweep: plan sets left uploading for two days, in every company', async () => {
      needQueue();
      await clean();
      const old = await mkSet({ title: 'Old upload', status: 'uploading', stage: 'uploading', hoursAgo: 49 });
      const oldB = await mkSet({ co: CO2, owner: U.other, title: 'Old upload B', status: 'uploading', stage: 'uploading', hoursAgo: 49 });
      const fresh = await mkSet({ title: 'Recent upload', status: 'uploading', stage: 'uploading', hoursAgo: 47 });
      const notPlan = await mkSet({ title: 'Old ordinary upload', kind: 'pdf', status: 'uploading', hoursAgo: 49 });
      const ready = await mkSet({ title: 'Old but ready', hoursAgo: 72 });
      const n = await quiet(() => queue.sweepUploads(sql));
      const ids = (await q('SELECT id FROM mathis_library_docs WHERE id = ANY($1)', [[old.id, oldB.id, fresh.id, notPlan.id, ready.id]])).map(x => Number(x.id));
      const parts = await q('SELECT count(*)::int AS n FROM mathis_plan_sheet_parts p JOIN mathis_plan_sheets s ON s.id = p.sheet_id WHERE s.doc_id = ANY($1)', [[old.id, oldB.id]]);
      assert('49 hours old, in either company: gone with its sheets and parts; 47 hours, an ordinary upload and a finished set: kept',
        n === 2 && !ids.includes(old.id) && !ids.includes(oldB.id) && ids.includes(fresh.id) && ids.includes(notPlan.id) && ids.includes(ready.id) && parts[0].n === 0,
        JSON.stringify({ n, ids }));
      const again = await mkSet({ title: 'Old upload again', status: 'uploading', stage: 'uploading', hoursAgo: 50 });
      process.env.PLAN_READER_ENABLED = '0';
      await runQ({ sweep: true });
      const kept = await q('SELECT id FROM mathis_library_docs WHERE id = $1', [again.id]);
      process.env.PLAN_READER_ENABLED = '1';
      const o = await runQ({ sweep: true });
      const gone = await q('SELECT id FROM mathis_library_docs WHERE id = $1', [again.id]);
      assert('a run sweeps when it is due — and not at all while the reader is switched off', kept.length === 1 && gone.length === 0 && o.swept === 1, JSON.stringify(o));
      assert('(due on the first run of each hour)', queue.sweepDue(Date.UTC(2026, 11, 17, 10, 3)) === true && queue.sweepDue(Date.UTC(2026, 11, 17, 10, 7)) === false);
    });

    // ── What was read, and the preview ───────────────────────────────────
    await part('GET a sheet\'s record and its preview, under the read rule', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true, 10000);
      const S = await mkSet({ title: 'Look at it', n: 2 });
      await act(U.l3.token, 'plan_read', { id: S.id });
      READ.fn = async o => (o.sheet.seq === 2 ? Promise.reject(Object.assign(new Error('x'), { reason: 'refused' })) : { record: recordFor(o.sheet, 'SEETOKEN'), usage: [], costCents: 9 });
      await runQ();
      let r = await call({ token: U.l1.token, query: { id: String(S.id), sheet: '1' } });
      assert('GET ?id&sheet: { notice, sheet: { seq, page, number, title }, read, text, verbatim, cut, readAt }, the text as Mathis reads it',
        r.statusCode === 200 && r.body.read === true && r.body.sheet.seq === 1 && r.body.sheet.page === 1 && r.body.sheet.number === 'C-101'
          && /^Plan set "Look at it", sheet C-101/.test(r.body.text) && r.body.text.includes("read from the sheet's pictures and text layer. Quantities are as written on the sheet; none are measured.")
          && r.body.text.includes('SEETOKEN1') && r.body.cut === false && r.body.verbatim === false && r.body.readAt && r.body.notice,
        JSON.stringify(r.body).slice(0, 500));
      r = await call({ token: U.l1.token, query: { id: String(S.id), sheet: '2' } });
      assert('…a sheet not read from its pictures: read false, no text', r.statusCode === 200 && r.body.read === false && r.body.text === null, JSON.stringify(r.body));
      r = await call({ token: U.l1.token, query: { id: String(S.id), sheet: '1', preview: '1' } });
      assert('GET ?id&sheet&preview=1: the JPEG the reader drew, as image/jpeg, nosniff, sandboxed, kept privately a few minutes',
        r.statusCode === 200 && Buffer.isBuffer(r.ended) && r.ended.equals(JPEG) && r.headers['Content-Type'] === 'image/jpeg'
          && r.headers['X-Content-Type-Options'] === 'nosniff' && /sandbox/.test(r.headers['Content-Security-Policy'] || '') && /^private/.test(r.headers['Cache-Control']),
        JSON.stringify({ status: r.statusCode, headers: r.headers }));
      const sid = (await sheetRows(S.id))[0].id;
      await q("UPDATE mathis_plan_previews SET bytes = convert_to('<html><script>x</script>', 'UTF8') WHERE sheet_id = $1", [sid]);
      r = await call({ token: U.l1.token, query: { id: String(S.id), sheet: '1', preview: '1' } });
      assert('…anything stored there that is not a JPEG is never served (404)', r.statusCode === 404 && r.ended == null, JSON.stringify(r.body));
      await q('DELETE FROM mathis_plan_previews WHERE sheet_id = $1', [(await sheetRows(S.id))[1].id]);
      r = await call({ token: U.l1.token, query: { id: String(S.id), sheet: '2', preview: '1' } });
      assert('…a sheet with no preview: 404 "This sheet has no preview yet."', r.statusCode === 404 && r.body.error === 'This sheet has no preview yet.', JSON.stringify(r.body));
      const miss = await call({ token: U.paving3.token, query: { id: '999999999', sheet: '1' } });
      const hid = await call({ token: U.paving3.token, query: { id: String(S.id), sheet: '1' } });
      const hidp = await call({ token: U.paving3.token, query: { id: String(S.id), sheet: '1', preview: '1' } });
      assert('…a set this login cannot read answers both exactly as a missing one', hid.statusCode === 404 && hidp.statusCode === 404
        && JSON.stringify(hid.body) === JSON.stringify(miss.body) && JSON.stringify(hidp.body) === JSON.stringify(miss.body), JSON.stringify([hid.body, hidp.body, miss.body]));
      const sheets = (await call({ token: U.l1.token, query: { id: String(S.id), sheets: '1' } })).body.sheets;
      assert('the sheet list says, per sheet, how it was read (and textOnly only for the one not read)',
        sheets[0].reading.state === 'read' && sheets[0].textOnly === false && sheets[0].reading.preview === true && sheets[0].reading.hasRecord === true
          && sheets[1].reading.state === 'failed' && sheets[1].textOnly === true && sheets[1].reading.reason === queue.FAIL.refused,
        JSON.stringify(sheets.map(s => [s.textOnly, s.reading])));
      const doc = await meta(U.l1.token, S.id);
      assert('the set\'s document: reading done (1 read, 1 failed), marked read from pictures (ocr), no longer text only',
        doc.plan.reading.state === 'done' && doc.plan.reading.read === 1 && doc.plan.reading.failed === 1 && doc.plan.textOnly === false && doc.ocr === true,
        JSON.stringify({ reading: doc.plan.reading, textOnly: doc.plan.textOnly, ocr: doc.ocr }));
    });

    // ── Merging back after reading ───────────────────────────────────────
    await part('Split sets merged back after some sheets were read: their records are used, never the text layer again', async () => {
      needQueue();
      await clean();
      await readerRow(CO, true, 10000);
      const A = await mkSet({ title: 'Split one', n: 2 });
      const B = await mkSet({ title: 'Split two', n: 2 });
      // A split keeps the upload's order: the second set's sheets are 3 and 4.
      await q('UPDATE mathis_plan_sheets SET seq = seq + 2 WHERE doc_id = $1', [B.id]);
      const filing = JSON.stringify({ visibility: 'division', division: 'turf', minLevel: 'basic', folderId: null, title: 'Whole upload', titleGiven: false });
      await q('UPDATE mathis_plan_sets SET split_from = $1, split_index = 0, split_filing = $2::jsonb WHERE doc_id = $1', [A.id, filing]);
      await q('UPDATE mathis_plan_sets SET split_from = $1, split_index = 1, split_filing = $2::jsonb WHERE doc_id = $3', [A.id, filing, B.id]);
      await act(U.l3.token, 'plan_read', { id: A.id });
      let r = await act(U.owner.token, 'plan_merge', { id: A.id });
      assert('while a sheet of them is waiting to be read: 409 "These plan sets are being read just now. Merge them back once reading is done."',
        r.statusCode === 409 && r.body.error === 'These plan sets are being read just now. Merge them back once reading is done.', JSON.stringify(r.body));
      await runQ();
      r = await act(U.owner.token, 'plan_merge', { id: A.id });
      const ch = await chunksOf(A.id);
      const page = k => ch.filter(c => c.page === k);
      assert('merged once read: 200, one set of four sheets',
        r.statusCode === 200 && r.body.document && r.body.document.plan.sheetCount === 4 && r.body.document.ocr === true, JSON.stringify(r.body).slice(0, 300));
      assert('…the sheets that were read keep what was read (their records), the others their text layer, each at its seq × 1000, pages 1 to 4',
        page(1).some(c => /ALPHATOKEN1/.test(c.body)) && page(2).some(c => /ALPHATOKEN2/.test(c.body))
          && [1, 2].every(k => page(k).every(c => /read from the sheet's pictures/.test(c.body)) && !page(k).some(c => /text layer only/.test(c.body)))
          && [3, 4].every(k => page(k).length > 0 && page(k)[0].body.includes('text layer only'))
          && [1, 2, 3, 4].every(k => page(k).every((c, j) => c.chunk_no === k * 1000 + j)),
        JSON.stringify(ch.map(c => [c.chunk_no, c.page, c.body.slice(0, 120)])));
      assert('…and its index says which sheets were read from their pictures',
        ch[0].chunk_no === 1 && ch[0].page === null && /The sheets marked "read from its pictures"/.test(ch[0].body) && (ch[0].body.match(/read from its pictures/g) || []).length === 3,
        ch[0].body.slice(0, 500));
    });

    // ── No amounts, anywhere a page is shown ─────────────────────────────
    section('No amount of money in any answer the page is shown');
    {
      const bad = [];
      const walk = (v, where, key) => {
        if (key && /cent|cost|price|spend|spent|estimate|dollar|budget|^cap$|capCents|reserved|amount/i.test(key)) bad.push(`${where}: key ${key}`);
        if (typeof v === 'string' && /\$\s?\d|\d+\s?cents?\b|\bUSD\b/i.test(v)) bad.push(`${where}: "${v.slice(0, 80)}"`);
        if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, where, Array.isArray(v) ? null : k);
      };
      for (const a of ANSWERS) walk(a.body, a.what, null);
      assert(`none of the ${ANSWERS.length} answers carries a key or a sentence about money`, ANSWERS.length > 50 && bad.length === 0, bad.slice(0, 8).join(' | '));
    }
    section('Every statement the endpoint sent named the caller\'s company');
    assert('no statement on a library or plan table went without the caller\'s company, or with another', EXPECT.violations.length === 0, EXPECT.violations.slice(0, 5).join(' | '));
  } finally {
    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await q("DELETE FROM users WHERE username LIKE 'pq-%'").catch(() => {});
    await pool.end().catch(() => {});
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
