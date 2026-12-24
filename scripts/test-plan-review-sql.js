#!/usr/bin/env node
'use strict';
/**
 * A plan set's review against a real Postgres: the table, arming it from the
 * reading actions, the reader cron's review step (api/lib/plan-queue.js:
 * claim, hold and settle against the set and the day, waiting at a limit,
 * taking over a dead claim, carrying on across runs, giving up), the review's
 * search text, staleness when sheets are read again, GET ?id&review=1 and
 * POST plan_review through the endpoint (api/ai/mathis-library.js), the read
 * rule (the set's own, and no plan set for sales) and Mathis's plan tools.
 *
 * Run: node scripts/test-plan-review-sql.js
 *      PG_TEST_URL (default postgres://fct_test_user:test@127.0.0.1:5432/fct_planrev_test)
 *      names the database, which must exist (owned by fct_test_user); this
 *      file applies auth-schema.sql and neon-schema.sql to it itself, twice,
 *      the way every deploy does. It creates and removes two companies of its
 *      own (RVA, RVB) and refuses a database whose name lacks "test".
 *
 * Nothing here reaches a model, a browser or the network: the sheet reader
 * and the review's model are stand-ins (plan-queue's and plan-review's
 * _deps), and ANTHROPIC_API_KEY is removed before anything loads. Every set,
 * sheet and word is invented.
 */

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const root = p => path.resolve(__dirname, '..', p);

delete process.env.ANTHROPIC_API_KEY;
delete process.env.PLAN_READER_ENABLED;
process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-plan-review';
process.env.DATABASE_URL = 'postgres://planrev:test@ep-planrev-test.us-east-2.aws.neon.tech/neondb';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 900) : ''}`); }
}
const section = name => console.log(`\n${name}`);

const realNeon = require('@neondatabase/serverless');
const { Pool, Client } = require('pg');
const jwt = require('jsonwebtoken');

const lib     = require(root('api/lib/mathis-library.js'));
const plans   = require(root('api/lib/mathis-plans.js'));
const queue   = require(root('api/lib/plan-queue.js'));
const handler = require(root('api/ai/mathis-library.js'));
const tools_  = require(root('api/lib/mathis-tools.js'));
const mctx    = require(root('api/lib/mathis-context.js'));
// The turn ledger (sharing): missing on a checkout before it, where only
// the part that needs it fails.
let share = null;
try { share = require(root('api/lib/mathis-share.js')); } catch (err) { console.error(`  (api/lib/mathis-share.js could not be loaded: ${err.message})`); }
const realRead = require(root('api/lib/plan-read.js'));
// The review is new in this step: on an older checkout it is missing, and
// every section that needs it fails rather than the whole file.
let R = null;
try { R = require(root('api/lib/plan-review.js')); } catch (err) { console.error(`  (api/lib/plan-review.js could not be loaded: ${err.message})`); }
const needR = () => { if (!R) throw new Error('api/lib/plan-review.js is missing'); };

const CO = 'RVA', CO2 = 'RVB';
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const today = () => lib.nyDay();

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

// ── The stand-ins: the sheet reader, the review's model ──────────────────
// Records in plan-read's own shape, so the real recordToText reads them.
const recordFor = (sheet, tag) => ({
  sheet_kind: 'plan',
  title_block: { sheet_number: { value: `C-${100 + sheet.seq}` }, sheet_title: { value: `SHEET ${sheet.seq} PLAN` }, status_stamp: { value: 'ISSUED FOR BID' } },
  revisions: [{ mark: '1', date: '11/03/2026', description: 'ISSUED FOR BID' }],
  notes: [{ label: 'NOTE 1', text: `${tag}${sheet.seq} PROVIDE 4 INCH TOPSOIL AND SEED. UNIT PRICE $5,000 LUMP SUM, 1,000 USD ALLOWANCE.` }]
    .concat(READ.notes || []),
  stated_quantities: [{ item: 'TOPSOIL', as_written: `${sheet.seq * 100} SY` }].concat((typeof READ.quantities === 'function' ? READ.quantities(sheet) : READ.quantities) || []),
  unsure: [],
});
// READ.notes, READ.quantities (a list, or a sheet's list): more on every sheet read while set (a part sets and clears them).
const READ = { calls: 0, tag: 'ALPHATOKEN', notes: null, quantities: null };
const PR = {
  READ_MODEL: 'claude-opus-5-5', READ_EFFORT: 'medium', RECORD_VERSION: 1, TILE_MODE_WORDS: 2500, RECORD_SCHEMA: {},
  estimateSheet: () => ({ cents: 30, inputTokens: 9000, outputTokens: 3000 }),
  async readSheet(o) {
    READ.calls++;
    return { record: recordFor(o.sheet, READ.tag), usage: [{ model: 'claude-opus-5-5', input: 9000, output: 2000, cacheRead: 0, cacheWrite: 0 }], costCents: 12, calls: 1 };
  },
  zoomItems: () => [],
  async zoomRead() { return { fixes: [], usage: [], costCents: 0 }; },
  applyZoom: rec => rec,
  recordToText: realRead.recordToText,
  scrubRecord: realRead.scrubRecord,
  costCents: () => 0,
};
plans._deps.planRead = () => PR;
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('stand-in preview')]);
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

// The review's model: what it was asked, and what it answers.
const USAGE = [{ model: 'claude-opus-5-5', input: 20000, output: 3000, cacheRead: 0, cacheWrite: 0 }];
const ANSWER = {
  specs: [{ text: 'ZETAREVIEW synthetic turf over a stone base, $90,000 allowance.', sheets: ['S1'] }],
  issues: [{ text: 'The topsoil depth differs between sheets.', kind: 'issue', sheets: ['S1', 'S2'] }],
  trades: [{ trade: 'Earthwork', items: [{ text: 'Spread topsoil and seed.', sheets: ['S2'] }] }],
};
const MODEL = { calls: [], fn: null };
const model = {
  async streamCall(o) {
    MODEL.calls.push(o);
    if (MODEL.fn) return MODEL.fn(o, MODEL.calls.length);
    return { message: { content: [{ type: 'text', text: JSON.stringify(ANSWER) }] }, stopReason: 'end_turn', usage: USAGE, usageComplete: true, ms: 5 };
  },
  mapApiError: err => (err && err.mapped) || { reason: 'failed' },
};
if (R) R._deps.modelCall = model;
const failWith = (reason, extra = {}) => () => { const e = new Error(reason); e.mapped = { reason, ...extra }; e.usage = []; e.usageComplete = true; throw e; };
const callCents = () => realRead.costCents(USAGE);

const DEPS = { render: () => RENDER_MOD, read: () => PR, modelCall: () => ({ client: () => ({}) }), launch: () => undefined, random: () => 0.5 };
const sqlRef = { sql: null };
const runQ = (o = {}) => quiet(() => queue.runQueue(sqlRef.sql, { sweep: false, minCallMs: 0, ...o, deps: { ...DEPS, ...(o.deps || {}) } }));

// Every answer the endpoint gave and every digest a tool made, to look for money in.
const ANSWERS = [];
const MONEY_KEY = /(^|_)(cents|tokens?)(_|$)|reserv|spent|cost/i;
function moneyIn(v, at = '') {
  if (typeof v === 'string') return /\$/.test(v) ? [`${at}: ${v.slice(0, 80)}`] : [];
  if (Array.isArray(v)) return v.flatMap((x, i) => moneyIn(x, `${at}[${i}]`));
  if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => (MONEY_KEY.test(k) ? [`${at}.${k}`] : []).concat(moneyIn(x, `${at}.${k}`)));
  return [];
}

(async () => {
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_planrev_test';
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
    let ok;
    if (/^INSERT INTO mathis_library_chunks|^INSERT INTO mathis_plan_merge_chunks|^INSERT INTO mathis_plan_reviews/.test(t)) {
      ok = params.includes(EXPECT.company);
    } else {
      const hits = [...t.matchAll(/company_code\s*=\s*\$(\d+)/g)].map(m => params[Number(m[1]) - 1]);
      ok = hits.length > 0 && hits.every(x => x === EXPECT.company);
    }
    if (!ok) EXPECT.violations.push(t.slice(0, 160));
  }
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
        for (const x of batch.queries) { scopeCheck(x.query, x.params || []); results.push(neonRows(await tx.query({ text: x.query, values: x.params, ...RAW }))); }
        await tx.query('COMMIT');
        return new Response(JSON.stringify({ results }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      } catch (e) {
        await tx.query('ROLLBACK').catch(() => {});
        return new Response(JSON.stringify({ message: e.message, code: e.code }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      } finally { await tx.end().catch(() => {}); }
    }
    const { query, params } = batch;
    if (HOOK.re && HOOK.re.test(query)) { const fn = HOOK.fn; HOOK.re = null; HOOK.fn = null; await fn(); }
    scopeCheck(query, params || []);
    let body, status = 200;
    try { body = JSON.stringify(neonRows(await pool.query({ text: query, values: params, ...RAW }))); }
    catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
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

  const getReview = (token, id) => call({ token, query: { id: String(id), review: '1' } });
  const meta = async (token, id) => { const r = await call({ token, query: { id: String(id) } }); return r.body && r.body.document; };
  const reviewMeta = async (token, id) => { const d = await meta(token, id); return d && d.plan && d.plan.review; };
  const show = r => `${r.statusCode} ${JSON.stringify(r.body).slice(0, 400)}`;

  async function part(name, fn) {
    section(name);
    try { await fn(); } catch (err) { assert(`${name}: ran to the end`, false, err && err.stack); }
  }

  try {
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
      const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'mathis_plan_reviews'`)).map(r => r.column_name);
      const want = ['doc_id', 'company_code', 'kind', 'against_doc_id', 'status', 'wait_reason', 'waited_cap', 'sections', 'body', 'groups', 'covered',
        'covered_hash', 'claim_token', 'claimed_at', 'attempts', 'next_try_at', 'reserved_cents', 'reserved_day_cents', 'reserve_day', 'error', 'armed_by', 'written_at'];
      assert('mathis_plan_reviews has its columns', want.every(c => cols.includes(c)), want.filter(c => !cols.includes(c)).join());
      const idx = (await q(`SELECT indexname FROM pg_indexes WHERE tablename = 'mathis_plan_reviews'`)).map(r => r.indexname);
      assert('…one review per set and kind (unique), and the queue\'s index', idx.includes('idx_mathis_plan_reviews_one') && idx.includes('idx_mathis_plan_reviews_queue'), idx.join());
    });

    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]);
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Review A', '{turf,paving}'), ($2, 'Review B', '{turf,paving}')", [CO, CO2]);
    const mkUser = async (company, username, divisionRoles, role = 'level1') => {
      const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
        VALUES ($1, $2, 'x', $3, $4, FALSE) RETURNING id`, [username, company, role, divisionRoles ? JSON.stringify(divisionRoles) : null]);
      const id = Number(r[0].id);
      const payload = { userId: id, username, companyCode: company };
      return { id, token: jwt.sign(payload, process.env.JWT_SECRET), authz: mctx.authzFrom({ ...payload, role, divisionRoles, isPlatformAdmin: false }) };
    };
    await q("DELETE FROM users WHERE username LIKE 'rv-%'");
    const U = {
      sales:   await mkUser(CO, 'rv-sales', { turf: 'sales' }),
      l1:      await mkUser(CO, 'rv-l1', { turf: 'level1' }),
      l2:      await mkUser(CO, 'rv-l2', { turf: 'level2' }, 'level2'),
      l3:      await mkUser(CO, 'rv-l3', { turf: 'level3' }, 'level3'),
      paving1: await mkUser(CO, 'rv-paving1', { paving: 'level1' }),
      owner:   await mkUser(CO, 'rv-owner', { turf: 'level3' }, 'level3'),
      demoted: await mkUser(CO, 'rv-demoted', { turf: 'level1' }),
      other:   await mkUser(CO2, 'rv-other', { turf: 'admin', paving: 'admin' }, 'admin'),
    };

    let made = 0;
    async function mkSet({ co = CO, owner = U.l3, visibility = 'division', division = 'turf', minLevel = 'basic', title, n = 3, layout = 2, folderId = null,
      split = null, seqFrom = 1 } = {}) {
      const t = title || `Sample Field Plans ${++made}`;
      const d = (await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
          content_type, kind, size_bytes, part_count, status, pages, folder_id)
        VALUES ($1, $2, 'Owner', $3, $4, $5, $6, $6, $7, 'plans', 1000, 0, 'ready', $8, $9) RETURNING id`,
      [co, owner.id, visibility, visibility === 'division' ? division : null, minLevel, t, lib.PLAN_CONTENT_TYPE, n, folderId]))[0];
      const docId = Number(d.id);
      await q(`INSERT INTO mathis_plan_sets (doc_id, company_code, stage, sheet_count, total_bytes, chunk_layout, split_from, split_index, split_filing)
        VALUES ($1, $2, 'ready', $3, 1000, $4, $5, $6, $7)`,
      [docId, co, n, layout, split ? split.from : null, split ? split.index : null,
        split ? JSON.stringify({ visibility, division: visibility === 'division' ? division : null, minLevel, folderId }) : null]);
      const rows = [];
      for (let i = seqFrom; i < seqFrom + n; i++) {
        const bytes = Buffer.from(`%PDF-1.7 stand-in sheet ${docId}-${i}`);
        const text = `GENERAL NOTES SHEET ${i}. TEXTTOKEN${docId}X${i} REMOVE EXISTING TURF.`;
        const r = (await q(`INSERT INTO mathis_plan_sheets (doc_id, company_code, seq, source_name, size_bytes, sha256, part_count,
            width_pt, height_pt, rotation, text_words, text_layer, scan, sheet_number, sheet_title, project_title, status)
          VALUES ($1, $2, $3, $4, $5, $6, 1, 2592, 1728, 0, 40, $7, FALSE, $8, $9, $10, 'stored') RETURNING id`,
        [docId, co, i, `sheet-${i}.pdf`, bytes.length, sha256(bytes), text, `C-${100 + i}`, `SHEET ${i} PLAN`, t]))[0];
        await q('INSERT INTO mathis_plan_sheet_parts (sheet_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [r.id, co, bytes]);
        rows.push({ id: Number(r.id), seq: i, sheet_number: `C-${100 + i}`, sheet_title: `SHEET ${i} PLAN`, text_layer: text, scan: false,
          problem: null, text_cut: false, source_name: `sheet-${i}.pdf`, project_title: t });
      }
      let chunks = plans._test.chunksFor(t, rows.map(r => ({ ...r, record: null })));
      if (layout === 1) chunks = chunks.map((c, i) => ({ ...c, chunkNo: i + 1 }));
      for (const c of chunks) {
        await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, $4, $5)', [docId, co, c.chunkNo, c.page, c.body]);
      }
      await q('UPDATE mathis_library_docs SET text_chars = $2 WHERE id = $1', [docId, chunks.reduce((k, c) => k + c.body.length, 0)]);
      return { id: docId, title: t, sheets: rows };
    }
    const readerRow = (co, enabled, cap = 100000) => q(`INSERT INTO mathis_plan_reader (company_code, enabled, daily_cap_cents) VALUES ($1, $2, $3)
      ON CONFLICT (company_code) DO UPDATE SET enabled = EXCLUDED.enabled, daily_cap_cents = EXCLUDED.daily_cap_cents`, [co, enabled, cap]);
    const reviewRow = async id => (await q('SELECT * FROM mathis_plan_reviews WHERE doc_id = $1', [id]))[0] || null;
    const setRow = async id => (await q('SELECT * FROM mathis_plan_sets WHERE doc_id = $1', [id]))[0];
    const chunkNos = async id => (await q('SELECT chunk_no FROM mathis_library_chunks WHERE doc_id = $1 ORDER BY chunk_no', [id])).map(r => Number(r.chunk_no));
    const reviewChunks = async id => (await chunkNos(id)).filter(n => n >= 500 && n < 1000);
    const dayCents = async (co = CO) => Number(((await q('SELECT cents FROM mathis_plan_spend WHERE company_code = $1 AND day = $2', [co, today()]))[0] || {}).cents || 0);
    const quietNow = id => q("UPDATE mathis_plan_sheets SET read_at = NOW() - interval '11 minutes' WHERE doc_id = $1 AND read_at IS NOT NULL", [id]);
    const dueNow = id => q('UPDATE mathis_plan_reviews SET next_try_at = NOW() WHERE doc_id = $1', [id]);
    // A set read through the endpoint and the queue, as a level 3 starts it.
    async function readSet(set, who = U.l3) {
      const r = await act(who.token, 'plan_read', { id: set.id });
      if (r.statusCode !== 200) throw new Error(`plan_read: ${show(r)}`);
      for (let i = 0; i < 8; i++) {
        const left = await q("SELECT count(*)::int AS n FROM mathis_plan_sheets WHERE doc_id = $1 AND status IN ('queued', 'reading')", [set.id]);
        if (!left[0].n) break;
        await runQ();
      }
    }

    process.env.PLAN_READER_ENABLED = '1';
    await readerRow(CO, true);
    await readerRow(CO2, true);

    let A;
    await part('Arming: a level 3\'s "Read every sheet" arms the review; it waits for ten quiet minutes', async () => {
      needR();
      A = await mkSet({ title: 'Sample North Field Plans', n: 3 });
      const before = await reviewRow(A.id);
      const l1 = await act(U.l1.token, 'plan_read', { id: A.id });
      assert('a level 1 cannot start the reading, and nothing is armed', l1.statusCode === 403 && !before && !(await reviewRow(A.id)), show(l1));
      MODEL.calls = [];
      await readSet(A);
      const rv = await reviewRow(A.id);
      assert('the level 3\'s start: the review waits, armed by them', rv && rv.status === 'waiting' && Number(rv.armed_by) === U.l3.id && rv.kind === 'review', JSON.stringify(rv));
      const sheets = await q('SELECT status FROM mathis_plan_sheets WHERE doc_id = $1', [A.id]);
      assert('…every sheet read, and no review call yet (the set was read in the last ten minutes)', sheets.every(s => s.status === 'read') && MODEL.calls.length === 0,
        `${JSON.stringify(sheets)} calls ${MODEL.calls.length}`);
      await runQ();
      assert('another run inside the ten minutes: still no call', MODEL.calls.length === 0 && (await reviewRow(A.id)).status === 'waiting');
      const m = await reviewMeta(U.l3.token, A.id);
      assert('the set\'s details: the review waiting, no reason, nothing to press', m && m.state === 'waiting' && m.waitReason === null && m.canWrite === false && m.stale === false, JSON.stringify(m));
    });

    await part('The review written: held and settled against the set and the day, search text 500 and on', async () => {
      needR();
      await quietNow(A.id);
      const set0 = await setRow(A.id);
      const day0 = await dayCents();
      MODEL.calls = [];
      const out = await runQ();
      const rv = await reviewRow(A.id);
      assert('one call, the review ready', MODEL.calls.length === 1 && rv.status === 'ready' && out.reviews === 1, `${MODEL.calls.length} ${rv && rv.status} ${JSON.stringify(out)}`);
      const sent = JSON.stringify(MODEL.calls[0].params);
      assert('…the call carried no price', !/\$|5,000|1,000 USD/.test(sent), (sent.match(/.{0,40}(\$|USD).{0,40}/) || [''])[0]);
      const set1 = await setRow(A.id);
      const cost = callCents();
      assert('the set: what it cost spent, nothing left held', Number(set1.spent_cents) === Number(set0.spent_cents) + cost && Number(set1.reserved_cents) === Number(set0.reserved_cents),
        `${set0.spent_cents}->${set1.spent_cents} (+${cost}), reserved ${set1.reserved_cents}`);
      assert('the day: what it cost, the hold let go', (await dayCents()) === day0 + cost, `${day0} -> ${await dayCents()} (+${cost})`);
      assert('the review row keeps what it cost for the records, nothing held', Number(rv.cost_cents) === cost && Number(rv.reserved_cents) === 0 && Number(rv.reserved_day_cents) === 0
        && Number(rv.tokens_in) === 20000 && Number(rv.tokens_out) === 3000, JSON.stringify({ c: rv.cost_cents, r: rv.reserved_cents }));
      const sections = rv.sections;
      assert('seven parts, a to g', sections && sections.parts.map(p => p.key).join('') === 'abcdefg', JSON.stringify(sections && sections.parts.map(p => p.key)));
      assert('…no price in the review or its body', !/\$|5,000|90,000|1,000 USD/.test(JSON.stringify(sections) + rv.body), (JSON.stringify(sections).match(/.{0,40}\$.{0,40}/) || [''])[0]);
      const rc = await reviewChunks(A.id);
      assert('its search text: chunks from 500, none at 1000 or past', rc.length >= 1 && rc[0] === 500 && rc.every(n => n < 1000), rc.join());
      assert('covered: every sheet with its signature', Array.isArray(rv.covered) && rv.covered.length === 3 && rv.covered.every(c => c.sig), JSON.stringify(rv.covered));
    });

    await part('Reading it: GET ?id&review=1 and the set\'s details, exactly the set\'s own rule, never an amount', async () => {
      needR();
      const missing = await getReview(U.l1.token, 999999999);
      for (const who of ['l1', 'l2', 'l3']) {
        const r = await getReview(U[who].token, A.id);
        assert(`turf ${who}: 200, ready, current, its seven parts`, r.statusCode === 200 && r.body.review.state === 'ready' && r.body.review.stale === false
          && r.body.review.sections.parts.length === 7 && r.body.review.changedSheets.length === 0, show(r));
      }
      for (const who of ['paving1', 'sales', 'other']) {
        const r = await getReview(U[who].token, A.id);
        assert(`${who}: exactly as a set that does not exist`, r.statusCode === missing.statusCode && JSON.stringify(r.body) === JSON.stringify(missing.body)
          || (who === 'sales' && r.statusCode === 404), `${show(r)} vs ${show(missing)}`);
      }
      const m1 = await reviewMeta(U.l1.token, A.id), m3 = await reviewMeta(U.l3.token, A.id);
      assert('the details: ready and current; nothing to press for anyone (it is up to date)', m1.state === 'ready' && !m1.stale && m1.canWrite === false && m3.canWrite === false,
        JSON.stringify([m1, m3]));
      const p1 = await act(U.l1.token, 'plan_review', { id: A.id });
      const p2 = await act(U.l2.token, 'plan_review', { id: A.id });
      assert('POST plan_review from a level 1 or 2: 403 in the review\'s words', p1.statusCode === 403 && p2.statusCode === 403 && p1.body.error === R.PLAN_REVIEW_NEEDS,
        `${show(p1)} ${show(p2)}`);
      const p3 = await act(U.l3.token, 'plan_review', { id: A.id });
      assert('…from the level 3, on a review up to date: 409 "The review is up to date."', p3.statusCode === 409 && p3.body.error === 'The review is up to date.', show(p3));
    });

    await part('Search: the review is found beside the index; the index rewrite leaves it', async () => {
      needR();
      const r = await lib.searchLibrary(sql, U.l1.authz, 'ZETAREVIEW', {});
      const mine = r.results.filter(x => x.documentId === A.id);
      assert('a word only the review has: found, page none, chunk 500 and on', mine.length === 1 && mine[0].page == null && mine[0].chunkNo >= 500 && mine[0].chunkNo < 1000,
        JSON.stringify(r.results));
      const both = await lib.searchLibrary(sql, U.l1.authz, 'C-101 C-102 C-103', {});
      const at = both.results.filter(x => x.documentId === A.id).map(x => x.chunkNo);
      assert('a query matching the index and the review: both come back', at.some(n => n >= 1 && n < 500) && at.some(n => n >= 500 && n < 1000), JSON.stringify(at));
      const s = await lib.searchLibrary(sql, U.sales.authz, 'ZETAREVIEW', {});
      assert('sales: no hit', !(s.results || []).some(x => x.documentId === A.id));
      const before = await reviewChunks(A.id);
      await plans.refreshIndex(sql, CO, A.id);
      assert('the index written again (as after every record): the review\'s chunks are all still there', JSON.stringify(await reviewChunks(A.id)) === JSON.stringify(before), (await reviewChunks(A.id)).join());
    });

    await part('Staleness: a sheet read again re-arms the review; until it is written again it says what changed', async () => {
      needR();
      const r = await act(U.l3.token, 'plan_reread_sheet', { id: A.id, seq: 2 });
      assert('a level 3 reads C-102 again: the review is waiting again', r.statusCode === 200 && (await reviewRow(A.id)).status === 'waiting', show(r));
      READ.tag = 'BETATOKEN';
      await runQ();
      READ.tag = 'ALPHATOKEN';
      const g = await getReview(U.l1.token, A.id);
      assert('the sheet read again: the review is out of date, C-102 changed, its parts still shown', g.statusCode === 200 && g.body.review.stale === true
        && JSON.stringify(g.body.review.changedSheets) === '["C-102"]' && g.body.review.sections.parts.length === 7, show(g));
      const m = await reviewMeta(U.l1.token, A.id);
      assert('…the set\'s details say so', m.stale === true && m.state === 'waiting', JSON.stringify(m));
      assert('…and the out-of-date review\'s search text is gone (upkeep, no call)', (await reviewChunks(A.id)).length === 0 && MODEL.calls.length === 1,
        `${(await reviewChunks(A.id)).join()} calls ${MODEL.calls.length}`);
      const s = await lib.searchLibrary(sql, U.l1.authz, 'ZETAREVIEW', {});
      assert('…so search no longer finds it', !s.results.some(x => x.documentId === A.id));
      await quietNow(A.id);
      MODEL.calls = [];
      await runQ();
      const rv = await reviewRow(A.id);
      assert('ten quiet minutes later it is written again, current, with its search text back', rv.status === 'ready' && MODEL.calls.length === 1
        && (await getReview(U.l1.token, A.id)).body.review.stale === false && (await reviewChunks(A.id)).length > 0, `${rv.status} ${MODEL.calls.length}`);
    });

    await part('Out of date without a re-read (an older build\'s read, a merge): "Rewrite review" for a level 3, room added once', async () => {
      needR();
      await q("UPDATE mathis_plan_sheets SET read_at = read_at - interval '1 hour' WHERE doc_id = $1 AND seq = 3", [A.id]);
      const had = (await reviewChunks(A.id)).length;
      MODEL.calls = [];
      await runQ({ sweep: true });
      assert('the hourly upkeep takes an out-of-date review\'s search text out, with no call; the review itself stays', had > 0
        && (await reviewChunks(A.id)).length === 0 && MODEL.calls.length === 0 && (await reviewRow(A.id)).status === 'ready', `${had} ${MODEL.calls.length}`);
      const m = await reviewMeta(U.l3.token, A.id), m1 = await reviewMeta(U.l1.token, A.id);
      assert('ready but out of date: the level 3 may rewrite it, the level 1 may not', m.state === 'ready' && m.stale && m.canWrite === true && m1.canWrite === false, JSON.stringify([m, m1]));
      const cap0 = Number((await setRow(A.id)).cap_cents);
      const p = await act(U.l3.token, 'plan_review', { id: A.id });
      const cap1 = Number((await setRow(A.id)).cap_cents);
      const again = await act(U.l3.token, 'plan_review', { id: A.id });
      const cap2 = Number((await setRow(A.id)).cap_cents);
      assert('"Rewrite review": queued, waiting, the cap made room once; pressed again: ok, nothing more', p.statusCode === 200 && p.body.queued === true
        && again.statusCode === 200 && again.body.queued === false && cap1 > cap0 && cap2 === cap1 && (await reviewRow(A.id)).status === 'waiting',
        `${show(p)} ${show(again)} caps ${cap0} ${cap1} ${cap2}`);
      assert('…its answer carries the set as it is now, with no amount', p.body.document && p.body.document.plan.review.state === 'waiting' && moneyIn(p.body).length === 0, moneyIn(p.body).join());
      await quietNow(A.id);
      MODEL.calls = [];
      await runQ();
      assert('written again by the next run', (await reviewRow(A.id)).status === 'ready' && MODEL.calls.length === 1);
    });

    await part('Refusals of POST plan_review: no record, sheets being read, reader off, during writing', async () => {
      needR();
      const B = await mkSet({ n: 2 });
      let r = await act(U.l3.token, 'plan_review', { id: B.id });
      assert('no sheet read yet: 409 "Read the sheets first."', r.statusCode === 409 && r.body.error === 'Read the sheets first.', show(r));
      await q("UPDATE mathis_plan_sheets SET record = '{}'::jsonb, status = 'read', read_at = NOW() WHERE doc_id = $1 AND seq = 1", [B.id]);
      await q("UPDATE mathis_plan_sheets SET status = 'queued' WHERE doc_id = $1 AND seq = 2", [B.id]);
      r = await act(U.l3.token, 'plan_review', { id: B.id });
      assert('a sheet still waiting to be read: 409 "The review is written when reading is done."', r.statusCode === 409 && r.body.error === 'The review is written when reading is done.', show(r));
      await q("UPDATE mathis_plan_sheets SET status = 'stored' WHERE doc_id = $1 AND seq = 2", [B.id]);
      await readerRow(CO, false);
      r = await act(U.l3.token, 'plan_review', { id: B.id });
      await readerRow(CO, true);
      assert('the reader off: 409 with its code', r.statusCode === 409 && r.body.code === 'reader_off', show(r));
      r = await act(U.l3.token, 'plan_review', { id: B.id });
      assert('a set read before this change has no review: "Write review" queues one', r.statusCode === 200 && r.body.queued === true, show(r));
      await q("UPDATE mathis_plan_reviews SET status = 'writing', claim_token = 'tok-x', claimed_at = NOW() WHERE doc_id = $1", [B.id]);
      const cap0 = Number((await setRow(B.id)).cap_cents);
      r = await act(U.l3.token, 'plan_review', { id: B.id });
      assert('pressed while it is being written: ok, and nothing changes (no more room, still writing)', r.statusCode === 200 && r.body.queued === false
        && Number((await setRow(B.id)).cap_cents) === cap0 && (await reviewRow(B.id)).status === 'writing', show(r));
      const unknown = await act(U.l3.token, 'plan_reviewx', { id: B.id });
      assert('an unknown action still lists plan_review among the actions', unknown.statusCode === 400 && /'plan_review'/.test(unknown.body.error));
      await q('DELETE FROM mathis_library_docs WHERE id = $1', [B.id]);
      assert('the set deleted: its review row goes with it', !(await reviewRow(B.id)));
    });

    await part('Limits: the set\'s (waits until a level 3 makes room) and the day\'s (waits for tomorrow)', async () => {
      needR();
      const C = await mkSet({ n: 2 });
      await readSet(C);
      await quietNow(C.id);
      await q('UPDATE mathis_plan_sets SET cap_cents = spent_cents + reserved_cents WHERE doc_id = $1', [C.id]);
      MODEL.calls = [];
      await runQ();
      let rv = await reviewRow(C.id);
      const ps = await setRow(C.id);
      assert('no room under the set\'s cap: no call, waiting at the set\'s limit, the cap noted', MODEL.calls.length === 0 && rv.status === 'waiting'
        && rv.wait_reason === 'set_limit' && Number(rv.waited_cap) === Number(ps.cap_cents), JSON.stringify({ s: rv.status, w: rv.wait_reason, wc: rv.waited_cap, cap: ps.cap_cents }));
      const m = await reviewMeta(U.l3.token, C.id), m1 = await reviewMeta(U.l1.token, C.id);
      assert('the details: "A level 3 can write the review."; the level 3 may press, the level 1 may not', m.waitReason === 'A level 3 can write the review.' && m.canWrite === true && m1.canWrite === false,
        JSON.stringify([m, m1]));
      await dueNow(C.id);
      await runQ();
      assert('the next run skips it while the cap is as it was', MODEL.calls.length === 0 && (await reviewRow(C.id)).wait_reason === 'set_limit');
      const p = await act(U.l3.token, 'plan_review', { id: C.id });
      await runQ();
      rv = await reviewRow(C.id);
      assert('"Write review" makes room: written by the next run', p.statusCode === 200 && p.body.queued === true && rv.status === 'ready' && MODEL.calls.length === 1, `${show(p)} ${rv.status}`);

      const D = await mkSet({ n: 2 });
      await readSet(D);
      await quietNow(D.id);
      await readerRow(CO, true, (await dayCents()) + 1);
      MODEL.calls = [];
      const day0 = await dayCents();
      await runQ();
      rv = await reviewRow(D.id);
      const secs = Number((await q('SELECT extract(epoch FROM next_try_at - NOW()) AS s FROM mathis_plan_reviews WHERE doc_id = $1', [D.id]))[0].s);
      assert('no room left today: no call, nothing held, waiting for tomorrow', MODEL.calls.length === 0 && rv.status === 'waiting' && rv.wait_reason === 'day_limit'
        && secs > 60 && secs <= 86400 + 3700 && (await dayCents()) === day0, JSON.stringify({ s: rv.status, w: rv.wait_reason, secs }));
      assert('…the details say "The review waits for tomorrow\'s reading limit."', (await reviewMeta(U.l1.token, D.id)).waitReason === "The review waits for tomorrow's reading limit.");
      await readerRow(CO, true);
      await dueNow(D.id);
      await runQ();
      assert('the limit lifted: written', (await reviewRow(D.id)).status === 'ready');
    });

    await part('A run that died mid-way: its claim taken over, its hold settled at full', async () => {
      needR();
      const E = await mkSet({ n: 2 });
      await readSet(E);
      await quietNow(E.id);
      const s0 = await setRow(E.id);
      await q(`UPDATE mathis_plan_reviews SET status = 'writing', claim_token = 'tok-dead', claimed_at = NOW() - interval '20 minutes', reserved_cents = 40
        WHERE doc_id = $1`, [E.id]);
      await q('UPDATE mathis_plan_sets SET reserved_cents = reserved_cents + 40, cap_cents = cap_cents + 1000 WHERE doc_id = $1', [E.id]);
      MODEL.calls = [];
      await runQ();
      const rv = await reviewRow(E.id);
      const s1 = await setRow(E.id);
      assert('taken over and written; the dead run\'s 40 spent on the set, a try counted', rv.status === 'ready' && MODEL.calls.length === 1
        && Number(s1.spent_cents) === Number(s0.spent_cents) + 40 + callCents() && Number(s1.reserved_cents) === Number(s0.reserved_cents),
        JSON.stringify({ st: rv.status, sp: [s0.spent_cents, s1.spent_cents], r: [s0.reserved_cents, s1.reserved_cents] }));
    });

    await part('Cut off part-way: the parts already answered are not paid for again', async () => {
      needR();
      const F = await mkSet({ n: 30 });
      await readSet(F);
      await quietNow(F.id);
      MODEL.calls = [];
      MODEL.fn = (o, n) => (n === 2 ? failWith('rate_limited', { retryAfterMs: 300000 })()
        : { message: { content: [{ type: 'text', text: JSON.stringify(ANSWER) }] }, stopReason: 'end_turn', usage: USAGE, usageComplete: true });
      await runQ();
      let rv = await reviewRow(F.id);
      assert('30 sheets: two calls; the second rate limited — waiting, no try counted, the first answer kept', MODEL.calls.length === 2 && rv.status === 'waiting'
        && Number(rv.attempts) === 0 && Object.keys(rv.groups || {}).length === 1, JSON.stringify({ c: MODEL.calls.length, s: rv.status, a: rv.attempts, g: Object.keys(rv.groups || {}).length }));
      MODEL.fn = null;
      MODEL.calls = [];
      await dueNow(F.id);
      await runQ();
      rv = await reviewRow(F.id);
      assert('the next run: one call (the part left), then written', MODEL.calls.length === 1 && rv.status === 'ready' && rv.sections.parts[0].items.length === 30,
        JSON.stringify({ c: MODEL.calls.length, s: rv.status }));
    });

    await part('200 sheets across runs; a run\'s clock never starts a call it has no time for', async () => {
      needR();
      const G = await mkSet({ n: 200 });
      await q(`UPDATE mathis_plan_sheets SET status = 'read', read_at = NOW() - interval '11 minutes', record_version = 1,
        record = jsonb_build_object('title_block', jsonb_build_object('sheet_number', jsonb_build_object('value', sheet_number)),
          'notes', jsonb_build_array(jsonb_build_object('text', 'NOTE ' || seq || ' ' || repeat('PROVIDE TOPSOIL AND SEED ', 40))))
        WHERE doc_id = $1`, [G.id]);
      await act(U.l3.token, 'plan_review', { id: G.id });
      MODEL.calls = [];
      let t = 0;
      const clock = { now: () => 1e12 + t };
      MODEL.fn = () => { t += 100000; return { message: { content: [{ type: 'text', text: JSON.stringify(ANSWER) }] }, stopReason: 'end_turn', usage: USAGE, usageComplete: true }; };
      await runQ({ minCallMs: 60000, deps: clock });
      const first = MODEL.calls.length;
      let rv = await reviewRow(G.id);
      assert('the first run stops starting calls once too little time is left: waiting, its parts kept', first >= 1 && first < 9 && rv.status === 'waiting'
        && Object.keys(rv.groups || {}).length === first && Number(rv.attempts) === 0, JSON.stringify({ first, s: rv.status, g: Object.keys(rv.groups || {}).length }));
      for (let i = 0; i < 6 && rv.status !== 'ready'; i++) {
        t = 0;
        await dueNow(G.id);
        await runQ({ minCallMs: 60000, deps: clock });
        rv = await reviewRow(G.id);
      }
      const groups = Math.ceil(200 / 24);
      MODEL.fn = null;
      assert(`written across runs: ${groups} calls in all, never one twice, every sheet in the index`, rv.status === 'ready' && MODEL.calls.length === groups
        && rv.sections.parts[0].items.length === 200, JSON.stringify({ s: rv.status, calls: MODEL.calls.length }));
    });

    await part('A call that keeps failing: four tries, then failed until a level 3 asks again', async () => {
      needR();
      const H = await mkSet({ n: 2 });
      await readSet(H);
      await quietNow(H.id);
      MODEL.fn = failWith('unavailable');
      MODEL.calls = [];
      for (let i = 0; i < 6; i++) { await dueNow(H.id); await runQ(); }
      MODEL.fn = null;
      const rv = await reviewRow(H.id);
      assert('four calls, then failed in plain words', MODEL.calls.length === 4 && rv.status === 'failed' && rv.error === R.FAIL.gave_up && Number(rv.attempts) === 4,
        JSON.stringify({ c: MODEL.calls.length, s: rv.status, a: rv.attempts, e: rv.error }));
      const g = await getReview(U.l1.token, H.id);
      const m = await reviewMeta(U.l3.token, H.id);
      assert('…read as failed with that sentence; the level 3 may try again', g.body.review.state === 'failed' && g.body.review.error === R.FAIL.gave_up && m.canWrite === true, show(g));
      const p = await act(U.l3.token, 'plan_review', { id: H.id });
      await runQ();
      assert('"Write review": written', p.body.queued === true && (await reviewRow(H.id)).status === 'ready');
    });

    await part('Deleted while it is written: the day keeps what was spent, nothing is written', async () => {
      needR();
      const K = await mkSet({ n: 2 });
      await readSet(K);
      await quietNow(K.id);
      const day0 = await dayCents();
      MODEL.calls = [];
      MODEL.fn = async () => {
        await q('DELETE FROM mathis_library_docs WHERE id = $1', [K.id]);
        return { message: { content: [{ type: 'text', text: JSON.stringify(ANSWER) }] }, stopReason: 'end_turn', usage: USAGE, usageComplete: true };
      };
      await runQ();
      MODEL.fn = null;
      assert('the call made, the set gone: the day row has exactly what it cost, no chunk is left', MODEL.calls.length === 1 && (await dayCents()) === day0 + callCents()
        && (await chunkNos(K.id)).length === 0 && !(await reviewRow(K.id)), `${day0} -> ${await dayCents()} (+${callCents()})`);
    });

    await part('A merge: refused while a review is written; after it the review is out of date, nothing armed', async () => {
      needR();
      const from = 900000000 + Math.floor(Math.random() * 1000);
      const M1 = await mkSet({ n: 2, split: { from, index: 1 }, title: 'Sample Split Plans 1' });
      const M2 = await mkSet({ n: 2, split: { from, index: 2 }, title: 'Sample Split Plans 2', seqFrom: 3 });
      await readSet(M1);
      await quietNow(M1.id);
      await runQ();
      assert('the first set\'s review written', (await reviewRow(M1.id)).status === 'ready');
      await q("UPDATE mathis_plan_reviews SET status = 'writing', claim_token = 'tok-m', claimed_at = NOW() WHERE doc_id = $1", [M1.id]);
      let r = await act(U.l3.token, 'plan_merge', { id: M1.id });
      assert('Merge back while its review is written: 409, saying so (not that its sheets are being read)', r.statusCode === 409
        && r.body.error === 'A review of these plan sets is being written just now. Merge them back once it is written.', show(r));
      await q("UPDATE mathis_plan_reviews SET status = 'ready', claim_token = NULL, claimed_at = NULL WHERE doc_id = $1", [M1.id]);
      r = await act(U.l3.token, 'plan_merge', { id: M1.id });
      const rv = await reviewRow(M1.id);
      const g = await getReview(U.l1.token, M1.id);
      assert('merged: the review is still ready (nothing armed), out of date, its search text gone', r.statusCode === 200 && rv.status === 'ready'
        && g.body.review.stale === true && (await reviewChunks(M1.id)).length === 0, `${show(r)} ${show(g)}`);
    });

    await part('An old build\'s index rewrite (chunks 1..999 deleted): the current review\'s text is written back', async () => {
      needR();
      const before = await reviewChunks(A.id);
      await q('DELETE FROM mathis_library_chunks WHERE doc_id = $1 AND chunk_no >= 1 AND chunk_no < 1000', [A.id]);
      await plans.refreshIndex(sql, CO, A.id);
      MODEL.calls = [];
      await runQ();
      const notYet = (await reviewChunks(A.id)).length;
      await runQ({ sweep: true });
      assert('the next hourly run (with the sweep) writes it back from the body, no call', notYet === 0 && JSON.stringify(await reviewChunks(A.id)) === JSON.stringify(before) && MODEL.calls.length === 0,
        `${before.join()} vs ${(await reviewChunks(A.id)).join()}`);
    });

    await part('A layout-1 set with more than 500 chunks loses none; it has no review', async () => {
      needR();
      const L1 = await mkSet({ n: 2, layout: 1 });
      for (let i = 10; i <= 620; i++) await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, 1, $4)', [L1.id, CO, i, `MORE TEXT ${i}`]);
      const n0 = (await chunkNos(L1.id)).length;
      await runQ();
      const r = await act(U.l3.token, 'plan_review', { id: L1.id });
      assert('no record: 409; every chunk kept', r.statusCode === 409 && (await chunkNos(L1.id)).length === n0, `${show(r)} ${n0}`);
    });

    await part('No plan set for sales: a private set\'s owner now sales-only reads it nowhere', async () => {
      needR();
      const P1 = await mkSet({ owner: U.demoted, visibility: 'private', n: 2, title: 'Sample Private Plans' });
      await q("UPDATE mathis_plan_sheets SET record = '{}'::jsonb, status = 'read', read_at = NOW() WHERE doc_id = $1", [P1.id]);
      const ok0 = await getReview(U.demoted.token, P1.id);
      await q("UPDATE users SET division_roles = $2 WHERE id = $1", [U.demoted.id, JSON.stringify({ turf: 'sales' })]);
      const token = U.demoted.token;
      const missing = await call({ token, query: { id: '999999999' } });
      const doc = await call({ token, query: { id: String(P1.id) } });
      const sheet = await call({ token, query: { id: String(P1.id), sheet: '1' } });
      const rv = await getReview(token, P1.id);
      const authz = mctx.authzFrom({ userId: U.demoted.id, username: 'rv-demoted', companyCode: CO, role: 'level1', divisionRoles: { turf: 'sales' }, isPlatformAdmin: false });
      const found = await lib.searchLibrary(sql, authz, `TEXTTOKEN${P1.id}X1`, {});
      const list = await call({ token });
      assert('at level 1 they read its review; now sales: 404 on the set, its sheet, its review; no hit; not listed', ok0.statusCode === 200
        && doc.statusCode === 404 && sheet.statusCode === 404 && rv.statusCode === 404 && JSON.stringify(rv.body) === JSON.stringify(missing.body)
        && !(found.results || []).some(x => x.documentId === P1.id) && !((list.body && list.body.documents) || []).some(d => d.id === P1.id),
        [ok0, doc, sheet, rv, list].map(show).join(' | '));
    });

    await part('A folder narrowed past level 1: the review goes with the set', async () => {
      needR();
      const f = (await q(`INSERT INTO mathis_library_folders (company_code, owner_id, name, visibility, division, min_level)
        VALUES ($1, $2, 'Sample Folder', 'division', 'turf', 'full') RETURNING id`, [CO, U.l3.id]))[0];
      await q('UPDATE mathis_library_docs SET folder_id = $2, min_level = $3 WHERE id = $1', [A.id, f.id, 'full']);
      const r1 = await getReview(U.l1.token, A.id), r3 = await getReview(U.l3.token, A.id);
      const missing = await getReview(U.l1.token, 999999999);
      assert('turf level 1: as a missing set; turf level 3: read', r1.statusCode === 404 && JSON.stringify(r1.body) === JSON.stringify(missing.body) && r3.statusCode === 200,
        `${show(r1)} ${show(r3)}`);
      await q("UPDATE mathis_library_docs SET folder_id = NULL, min_level = 'basic' WHERE id = $1", [A.id]);
    });

    await part('Mathis\'s plan tools, through runTool with this turn\'s roles', async () => {
      needR();
      const c = who => ({ sql, companyCode: CO, authz: U[who].authz });
      const sets = await tools_.runTool(c('l1'), 'plan_sets', {});
      assert('plan_sets: the sets turf level 1 reads, each with how far its review is', sets.digest && sets.digest.kind === 'plans'
        && sets.digest.sets.some(x => x.id === A.id && x.review.state === 'ready' && x.read === 3), JSON.stringify(sets).slice(0, 600));
      const byNo = await tools_.runTool(c('l1'), 'read_plan_sheet', { set: A.id, sheet: 'c-102' });
      const byPlace = await tools_.runTool(c('l1'), 'read_plan_sheet', { set: A.id, sheet: '2' });
      assert('read_plan_sheet by number (any case) and by place: the same sheet, as "View what was read" shows it', byNo.digest.found && byNo.digest.sheet.number === 'C-102'
        && byPlace.digest.sheet.seq === byNo.digest.sheet.seq && /BETATOKEN2/.test(byNo.digest.text) && byNo.digest.read === true, JSON.stringify(byNo).slice(0, 400));
      const none = await tools_.runTool(c('l1'), 'read_plan_sheet', { set: A.id, sheet: 'Z-999' });
      assert('a sheet number the set does not have: said, never guessed', none.digest.found === false && none.digest.sheetCount === 3);
      const rv = await tools_.runTool(c('l2'), 'read_plan_review', { set: A.id, section: 'issues' });
      assert('read_plan_review, one section: only part e', rv.digest.review.state === 'ready' && rv.digest.review.sections.parts.length === 1 && rv.digest.review.sections.parts[0].key === 'e',
        JSON.stringify(rv).slice(0, 400));
      for (const who of ['paving1', 'other']) {
        const x = await tools_.runTool({ ...c(who), companyCode: who === 'other' ? CO2 : CO }, 'read_plan_review', { set: A.id });
        assert(`${who}: the set is not there for them`, x.error && /no plan set with that id/.test(x.error), JSON.stringify(x));
      }
      const s = await tools_.runTool(c('sales'), 'plan_sets', {});
      assert('sales: plan sets are not available', s.error && /not available/.test(s.error), JSON.stringify(s));
      const digests = [sets, rv, byNo].map(x => x.digest);
      assert('no amount in the sets, the review or the sheet digest (the sheet\'s "UNIT PRICE $5,000", "1,000 USD" left out of its text)',
        digests.every(d => moneyIn(d).length === 0) && !/5,000|1,000 USD/.test(byNo.digest.text) && /\[price left out\]/.test(byNo.digest.text)
          && /BETATOKEN2 PROVIDE 4 INCH TOPSOIL AND SEED/.test(byNo.digest.text),
        digests.map(d => moneyIn(d).join()).join(' | ') + ' ' + String(byNo.digest.text).slice(0, 300));
      // A sheet whose notes carry a bid form's prices with no $ sign and
      // people's names beside a title, a removed contact or a role, as the
      // reader may land them: what Mathis is handed of it has none of them.
      const PT = require(root('api/lib/mathis-plan-tools.js'));
      const was = (await q('SELECT record::text AS r FROM mathis_plan_sheets WHERE doc_id = $1 AND company_code = $2 AND seq = 1', [A.id, CO]))[0].r;
      const rec = JSON.parse(was);
      rec.notes = (rec.notes || []).concat([
        { label: 'NOTE 9', text: 'UNIT PRICE $5,000 LUMP SUM FOR TOPSOIL. CONTACT ROBIN SAMPLE, P.E. AT [contact removed].' },
        { label: 'NOTE 10', text: 'Inspector Jordan Sample will review subgrade. Project Engineer: Jane Roe, PE [contact removed]' },
        { label: 'BID FORM', text: 'MOBILIZATION 1 LS 25,000; TOPSOIL | 1,350 SY | 4.50 | 6,075.00; TOTAL BASE BID 1,234,567; topsoil is 4.50 a square yard' },
        { label: 'SEAL', text: 'PA PE [contact removed] JANE ROE' },
      ]);
      await q('UPDATE mathis_plan_sheets SET record = $3::jsonb WHERE doc_id = $1 AND company_code = $2 AND seq = 1', [A.id, CO, JSON.stringify(rec)]);
      try {
        const sh = await tools_.runTool(c('l1'), 'read_plan_sheet', { set: A.id, sheet: '1' });
        const model = (PT.plansForModel(sh.digest, 'TESTCODE') || []).map(b => b.text).join('\n');
        const left = ['$', '5,000', '25,000', '1,234,567', '4.50', '6,075.00', 'ROBIN SAMPLE', 'Jordan Sample', 'Jane Roe', 'JANE ROE'].filter(x => model.includes(x));
        assert('read_plan_sheet: what Mathis is handed of a sheet carries no price written on it ("1 LS 25,000", "| 4.50 |", "TOTAL BASE BID 1,234,567", "4.50 a square yard") and no name beside a title, a contact or a role; the quantities and the rest stay',
          sh.digest && sh.digest.found && left.length === 0 && /1 LS \[price left out\]/.test(model) && /1,350 SY/.test(model)
            && /Inspector \[name removed\] will review subgrade/.test(model) && /PROVIDE 4 INCH TOPSOIL AND SEED/.test(model),
          `left: ${JSON.stringify(left)} ${model.slice(model.indexOf('NOTE 9') - 10, model.indexOf('NOTE 9') + 700)}`);
      } finally {
        await q('UPDATE mathis_plan_sheets SET record = $3::jsonb WHERE doc_id = $1 AND company_code = $2 AND seq = 1', [A.id, CO, was]);
      }
    });

    // "View what was read", the sheet list, search and the set's text, as
    // anyone is shown them: prices, contacts and the names beside them left
    // out on the server (plan-review.js sheetWords), at every level. The
    // owner's rule (2026-12-23): no dollar amounts for plan reading anywhere
    // in the AI console. The sheet's picture is the document and stays.
    await part('A sheet\'s reading, the sheet list, search and the set\'s text leave out prices and contact names, on the server', async () => {
      needR();
      const c = who => ({ sql, companyCode: CO, authz: U[who].authz });
      const LEFT = 'Prices and contact names are left out.';
      // A run of 25 prices after a quantity and its unit (every one goes, however many).
      const RUN = Array.from({ length: 25 }, (x, i) => `${101 + i}.25`);
      const PRICES = ['$', '5,000', '1,000 USD', '25,000', '1,234,567', '4.50', '6,075.00', '450.00', '900.00', '950.00'].concat(RUN);
      const NAMES = ['ROBIN SAMPLE', 'Jordan Sample', 'Jane Roe', 'JANE ROE', 'CASEY SAMPLE', '412-555-0100'];
      const leftIn = t => PRICES.concat(NAMES).filter(x => String(t == null ? '' : t).includes(x));
      // Invented: a bid form's prices with no $ sign, a run of three figures,
      // and names beside a title, a removed contact, a role and a licence.
      const FIXTURE = [
        { label: 'NOTE 9', text: 'UNIT PRICE $5,000 LUMP SUM FOR TOPSOIL. CONTACT ROBIN SAMPLE, P.E. AT [contact removed].' },
        { label: 'BID FORM', text: 'MOBILIZATION 1 LS 25,000; TOPSOIL | 1,350 SY | 4.50 | 6,075.00; TOTAL BASE BID 1,234,567; topsoil is 4.50 a square yard' },
        { label: 'NOTE 10', text: 'Inspector Jordan Sample will review subgrade. Project Engineer: Jane Roe, PE [contact removed]' },
        { label: 'SEAL', text: 'PA PE [contact removed] JANE ROE' },
        { label: 'BID LINE', text: 'ITEM 4 | 1,350 | SY | 450.00 | 900.00 | 950.00' },
        { label: 'NOTE 11', text: 'FIELD QUESTIONS: CASEY SAMPLE 412-555-0100' },
        { label: 'RUN', text: `ITEM 5 | 1,350 | SY | ${RUN.join(' | ')}` },
      ];
      let api = null;
      try { api = require(root('api/ai/mathis.js')); } catch (err) { console.error(`  (api/ai/mathis.js could not be loaded: ${err.message})`); }
      const browser = d => (api && typeof api.clientDigest === 'function' ? JSON.stringify(api.clientDigest(d)) : null);
      const made = [];
      const chunksOf = async ids => (await q('SELECT doc_id, chunk_no, page, body, tsv::text AS tsv FROM mathis_library_chunks WHERE doc_id = ANY($1) ORDER BY doc_id, chunk_no', [ids]))
        .map(r => `${r.doc_id}|${r.chunk_no}|${r.page}|${r.body}|${r.tsv}`).join('\n');

      // 1. The sheet's reading (GET ?id&sheet), as the drawer's "View what was read" shows it.
      const was = (await q('SELECT record::text AS r, sheet_title, project_title, revision, sheet_number FROM mathis_plan_sheets WHERE doc_id = $1 AND company_code = $2 AND seq = 1',
        [A.id, CO]))[0];
      const rec = JSON.parse(was.r);
      rec.notes = (rec.notes || []).concat(FIXTURE);
      await q('UPDATE mathis_plan_sheets SET record = $3::jsonb WHERE doc_id = $1 AND company_code = $2 AND seq = 1', [A.id, CO, JSON.stringify(rec)]);
      try {
        const v1 = await call({ token: U.l1.token, query: { id: String(A.id), sheet: '1' } });
        const text = v1.body && v1.body.text;
        assert('"View what was read" (GET ?id&sheet), turf level 1: no price written on the sheet (also the third of a run of figures), no name beside a contact, title, role or licence; quantities and the rest stay',
          v1.statusCode === 200 && typeof text === 'string' && leftIn(text).length === 0 && /1 LS \[price left out\]/.test(text) && /1,350 SY/.test(text)
            && /Inspector \[name removed\] will review subgrade/.test(text) && /\| 1,350 \| SY \| \[price left out\] \| \[price left out\] \| \[price left out\]/.test(text)
            && /PROVIDE 4 INCH TOPSOIL AND SEED/.test(text) && /FIELD QUESTIONS: \[name removed\] \[contact removed\]/.test(text)
            && text.includes(`ITEM 5 | 1,350 | SY | ${Array(25).fill('[price left out]').join(' | ')}`),
          `left: ${JSON.stringify(leftIn(text))} ${String(text).slice(String(text).indexOf('NOTE 9') - 10, String(text).indexOf('NOTE 9') + 700)}`);
        assert('…it says so: leftOut is "Prices and contact names are left out." and the text ends with a blank line and that sentence (once)',
          v1.body.leftOut === LEFT && text.endsWith(`\n\n${LEFT}`) && text.indexOf(LEFT) === text.length - LEFT.length, JSON.stringify(v1.body).slice(-300));
        assert('…its first line as before (the set, then the sheet)', /^Plan set "Sample North Field Plans", sheet C-101/.test(text), text.slice(0, 120));
        const tool = await tools_.runTool(c('l1'), 'read_plan_sheet', { set: A.id, sheet: '1' });
        assert('…Mathis is handed exactly that text (read_plan_sheet)', tool.digest && tool.digest.text === text,
          tool.digest && String(tool.digest.text).slice(-300));
        const v3 = await call({ token: U.l3.token, query: { id: String(A.id), sheet: '1' } });
        assert('…the same text for a turf level 3 (no level is shown an amount read off a plan)', v3.statusCode === 200 && v3.body.text === text && v3.body.leftOut === LEFT);
        const hid = await call({ token: U.paving1.token, query: { id: String(A.id), sheet: '1' } });
        const miss = await call({ token: U.paving1.token, query: { id: '999999999', sheet: '1' } });
        assert('…a set this login cannot read still answers exactly as a missing one', hid.statusCode === 404 && JSON.stringify(hid.body) === JSON.stringify(miss.body),
          `${show(hid)} ${show(miss)}`);
        const pic = await call({ token: U.l1.token, query: { id: String(A.id), sheet: '1', preview: '1' } });
        assert('…the sheet\'s picture (the document itself) is served byte for byte as before', pic.statusCode === 200 && Buffer.isBuffer(pic.ended) && pic.ended.equals(JPEG),
          JSON.stringify({ status: pic.statusCode, headers: pic.headers }));

        // 2. The sheet list (GET ?id&sheets=1) and the record's own number and title.
        await q(`UPDATE mathis_plan_sheets SET sheet_title = 'BID FORM UNIT PRICE $5,000', project_title = 'Project Engineer: Robin Sample', revision = 'ADD 12,500.00',
            sheet_number = 'C-101 ADD 7,500.00' WHERE doc_id = $1 AND company_code = $2 AND seq = 1`, [A.id, CO]);
        const list = await call({ token: U.l1.token, query: { id: String(A.id), sheets: '1' } });
        const one = list.body && list.body.sheets && list.body.sheets.find(x => x.seq === 1);
        assert('the sheet list: a number, title, project and revision read off the sheet show "[price left out]" and "[name removed]"',
          list.statusCode === 200 && one && one.title === 'BID FORM UNIT PRICE [price left out]' && one.project === 'Project Engineer: [name removed]'
            && one.revision === 'ADD [price left out]' && one.number === 'C-101 ADD [price left out]'
            && !/\$|5,000|12,500|7,500|Robin Sample/.test(JSON.stringify(list.body.sheets)),
          JSON.stringify(one));
        const v4 = await call({ token: U.l1.token, query: { id: String(A.id), sheet: '1' } });
        assert('…and so do the record\'s sheet number and title (the view\'s heading)', v4.body.sheet && v4.body.sheet.title === 'BID FORM UNIT PRICE [price left out]'
          && v4.body.sheet.number === 'C-101 ADD [price left out]' && !/\$|5,000|12,500|7,500|Robin Sample/.test(JSON.stringify(v4.body)), JSON.stringify(v4.body.sheet));
      } finally {
        await q(`UPDATE mathis_plan_sheets SET record = $3::jsonb, sheet_title = $4, project_title = $5, revision = $6, sheet_number = $7
          WHERE doc_id = $1 AND company_code = $2 AND seq = 1`, [A.id, CO, was.r, was.sheet_title, was.project_title, was.revision, was.sheet_number]);
      }

      try {
        // 3. Search. A set whose sheets were read with the invented notes, so its passages hold them as read.
        READ.notes = FIXTURE;
        let S;
        try { S = await mkSet({ title: 'Sample South Field Plans', n: 2 }); made.push(S.id); await readSet(S); }
        finally { READ.notes = null; }
        const stored = await q('SELECT body FROM mathis_library_chunks WHERE doc_id = $1 AND page IS NOT NULL', [S.id]);
        assert('(the set\'s stored passages hold the notes exactly as read)', stored.some(r => r.body.includes('MOBILIZATION 1 LS 25,000') && r.body.includes('ROBIN SAMPLE')),
          stored.map(r => r.body.slice(0, 80)).join(' | '));
        // A plain document with a price: its snippet is as it always was.
        const memo = Number((await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename, content_type, kind,
            size_bytes, part_count, status) VALUES ($1, $2, 'Owner', 'company', NULL, 'basic', 'Sample memo', 'sample-memo.txt', 'text/plain', 'text', 10, 1, 'ready') RETURNING id`,
        [CO, U.l3.id]))[0].id);
        made.push(memo);
        await q("INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, 0, NULL, 'SAMPLE MEMO: the OMEGANOTE seed line is budgeted at $5,000 this season.')", [memo, CO]);
        const kept = made.slice();
        const before = await chunksOf(kept);

        const inside = async (token, word) => {
          const r = await call({ token, query: { q: word } });
          return { r, hit: r.body && Array.isArray(r.body.inside) ? r.body.inside.find(x => Number(x.id) === S.id) : null };
        };
        const f1 = await inside(U.l1.token, 'MOBILIZATION');
        const s1 = f1.hit && f1.hit.match && f1.hit.match.snippet;
        assert('the drawer\'s search, "Inside files" (ranked): the plan set\'s passage holds the word searched for and no price or name',
          f1.r.statusCode === 200 && typeof s1 === 'string' && s1.includes('MOBILIZATION') && leftIn(s1).length === 0, `${show(f1.r)} snippet: ${s1}`);
        const f2 = await inside(U.l1.token, 'MOBILIZATI');
        const s2 = f2.hit && f2.hit.match && f2.hit.match.snippet;
        assert('…a word still being typed (found only by the word match): the same', f2.r.statusCode === 200 && typeof s2 === 'string' && /MOBILIZATI/.test(s2)
          && leftIn(s2).length === 0, `${show(f2.r)} snippet: ${s2}`);
        const st = await tools_.runTool(c('l1'), 'search_library', { query: 'MOBILIZATION', limit: 20 });
        const mine = st.digest ? st.digest.results.filter(x => x.documentId === S.id) : [];
        assert('Mathis\'s search_library (ranked): every passage of the set has the word and no price or name; so has what the browser is sent',
          mine.length > 0 && mine.every(x => x.snippet.includes('MOBILIZATION') && leftIn(x.snippet).length === 0)
            && (browser(st.digest) == null || leftIn(JSON.parse(browser(st.digest)).results.filter(x => x.documentId === S.id).map(x => x.snippet).join(' ')).length === 0),
          JSON.stringify(mine.map(x => x.snippet)));
        const sw = await tools_.runTool(c('l1'), 'search_library', { query: 'MOBILIZATI', limit: 20 });
        const mineW = sw.digest ? sw.digest.results.filter(x => x.documentId === S.id) : [];
        assert('…by the word match too', sw.digest && sw.digest.matchedBy === 'words' && mineW.length > 0 && mineW.every(x => /MOBILIZATI/.test(x.snippet) && leftIn(x.snippet).length === 0),
          JSON.stringify(sw.digest && { m: sw.digest.matchedBy, s: mineW.map(x => x.snippet) }));
        const memoHit = await lib.searchLibrary(sql, U.l1.authz, 'OMEGANOTE', {});
        const memoInside = await call({ token: U.l1.token, query: { q: 'OMEGANOTE' } });
        assert('a document that is not a plan set keeps its snippet as it always was ("$5,000" and all)',
          memoHit.results.some(x => x.documentId === memo && x.snippet.includes('$5,000'))
            && memoInside.body.inside.some(x => Number(x.id) === memo && x.match.snippet.includes('$5,000')),
          JSON.stringify([memoHit.results, memoInside.body.inside.map(x => x.match)]));

        // 4. The whole set's text: read_library_document, an attachment, and their source snippets.
        const rd = await tools_.runTool(c('l1'), 'read_library_document', { id: S.id });
        const rt = rd.digest && rd.digest.text;
        const marks = [...String(rt).matchAll(/\[sheet (\d+)\]/g)].map(m => Number(m[1]));
        assert('read_library_document on the set: no price or name; the index first, then "[sheet 1]", "[sheet 2]" in order; the quantities stay',
          typeof rt === 'string' && leftIn(rt).length === 0 && marks.join() === '1,2' && rt.indexOf('[sheet 1]') > 0 && /1,350 SY/.test(rt) && /MOBILIZATION 1 LS \[price left out\]/.test(rt),
          `left: ${JSON.stringify(leftIn(rt))} marks ${marks.join()} ${String(rt).slice(0, 300)}`);
        const att = await tools_.loadAttachments(c('l1'), U.l1.authz, [S.id]);
        assert('the set attached to a question: its text has no price or name either', Array.isArray(att) && att.length === 1 && typeof att[0].text === 'string'
          && leftIn(att[0].text).length === 0 && /MOBILIZATION/.test(att[0].text), att && att[0] && String(att[0].text).slice(0, 300));

        // 5. Seams: passages are cut with no overlap. One cut right after an
        // invented name whose removed contact opens the next passage, one
        // right after an "@" whose figure opens the one after that; on a
        // set in each chunk numbering.
        const docText = require(root('api/lib/doc-text.js'));
        const seamSet = async layout => {
          const T = await mkSet({ title: `Sample Seam Plans ${layout}`, n: 1, layout });
          made.push(T.id);
          const where = `Plan set "${T.title}", sheet C-101 SHEET 1 PLAN (page 1)`;
          const cont = `${where}, continued — text layer only.`;
          const fill = (tag, n) => Array.from({ length: n }, (_, i) => `GENERAL NOTE ${i + 1}: PROVIDE TOPSOIL AND SEED AS SPECIFIED ${tag}${i + 1}`);
          const text = (p1, p2) => [`${where} — text layer only.`, `SEE DETAIL ${'-'.repeat(p1)}`, ...fill('FILLA', 12), 'NAMESEAMTOKEN NOTES BY THE SURVEYOR',
            'SURVEYED BY CASEY SAMPLE', '[contact removed] FOR FIELD QUESTIONS', `SEE DETAIL ${'-'.repeat(p2)}`, ...fill('FILLB', 12), 'MOBILIZATION 1 LS @',
            '45.50 PER BID FORM ATSEAMTOKEN', ...fill('FILLC', 6)].join('\n');
          const cut = (p1, p2) => docText.chunkPages([{ page: 1, text: text(p1, p2), continued: cont }], { size: lib.CHUNK_CHARS }).map(x => x.body);
          const lines = b => b.split('\n');
          let p1 = 0;
          while (p1 < 1500 && lines(cut(p1, 0)[0]).pop() !== 'SURVEYED BY CASEY SAMPLE') p1++;
          let p2 = 0;
          while (p2 < 1500 && lines(cut(p1, p2)[1] || '').pop() !== 'MOBILIZATION 1 LS @') p2++;
          const bodies = cut(p1, p2);
          const ok = bodies.length >= 3 && lines(bodies[0]).pop() === 'SURVEYED BY CASEY SAMPLE' && lines(bodies[1])[0] === cont
            && lines(bodies[1])[1] === '[contact removed] FOR FIELD QUESTIONS' && lines(bodies[1]).pop() === 'MOBILIZATION 1 LS @'
            && lines(bodies[2])[1] === '45.50 PER BID FORM ATSEAMTOKEN';
          await q('DELETE FROM mathis_library_chunks WHERE doc_id = $1 AND page IS NOT NULL', [T.id]);
          const first = layout === 1 ? Number((await q('SELECT max(chunk_no) AS m FROM mathis_library_chunks WHERE doc_id = $1', [T.id]))[0].m) + 1 : 1000;
          for (let j = 0; j < bodies.length; j++) {
            await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, 1, $4)', [T.id, CO, first + j, bodies[j]]);
          }
          return { T, ok, bodies };
        };
        const seams = [await seamSet(2), await seamSet(1)];
        assert('(the passages are cut there, as chunkPages cuts every passage: the name last, its removed contact first after the next header; "@" last, its figure first after the next)',
          seams.every(x => x.ok), JSON.stringify(seams.map(x => x.bodies.map(b => [b.split('\n')[0].slice(-30), b.split('\n')[1], b.split('\n').pop()]))));
        const seamBefore = await chunksOf(seams.map(x => x.T.id));
        for (const { T } of seams) {
          const tag = `chunk layout ${T.title.slice(-1)}`;
          const r1 = await lib.searchLibrary(sql, U.l1.authz, 'NAMESEAMTOKEN', {});
          const h1 = r1.results.filter(x => x.documentId === T.id);
          const r2 = await lib.searchLibrary(sql, U.l1.authz, 'ATSEAMTOKEN', {});
          const h2 = r2.results.filter(x => x.documentId === T.id);
          const d1 = await inside(U.l1.token, 'NAMESEAMTOKEN');
          const d2 = await inside(U.l1.token, 'ATSEAMTOKEN');
          const dd1 = (d1.r.body.inside || []).find(x => Number(x.id) === T.id);
          const dd2 = (d2.r.body.inside || []).find(x => Number(x.id) === T.id);
          const w1 = await lib.searchLibrary(sql, U.l1.authz, 'NAMESEAMTOK', {});
          const w2 = await lib.searchLibrary(sql, U.l1.authz, 'ATSEAMTOK', {});
          const ww1 = w1.results.filter(x => x.documentId === T.id);
          const ww2 = w2.results.filter(x => x.documentId === T.id);
          const snips = [...h1, ...h2, ...ww1, ...ww2].map(x => x.snippet).concat([dd1, dd2].map(x => x && x.match.snippet));
          assert(`seams (${tag}): no search snippet shows the name or the figure split from what makes them one (ranked, word match, the drawer's and Mathis's)`,
            h1.length && h2.length && ww1.length && ww2.length && dd1 && dd2 && snips.every(t => typeof t === 'string' && !/CASEY SAMPLE|45\.50/.test(t))
              && h1.every(x => x.snippet.includes('NAMESEAMTOKEN')) && h2.every(x => x.snippet.includes('ATSEAMTOKEN')),
            JSON.stringify(snips));
          const sr = await tools_.runTool(c('l1'), 'read_library_document', { id: T.id });
          const srt = sr.digest && sr.digest.text;
          assert(`…nor the set's text (${tag}); every passage's own words stay, the borrowed lines are not repeated`,
            typeof srt === 'string' && !/CASEY SAMPLE|45\.50/.test(srt) && /SURVEYED BY \[name removed\]/.test(srt) && /MOBILIZATION 1 LS @/.test(srt)
              && /\[price left out\] PER BID FORM ATSEAMTOKEN/.test(srt) && (srt.match(/\[contact removed\] FOR FIELD QUESTIONS/g) || []).length === 1
              && (srt.match(/MOBILIZATION 1 LS @/g) || []).length === 1 && /FILLC6/.test(srt) && /FILLA1\b/.test(srt),
            String(srt).slice(0, 200));
          // Read in parts (from a chunk on): the passage before is still its context.
          const third = Number((await q('SELECT chunk_no FROM mathis_library_chunks WHERE doc_id = $1 AND page = 1 ORDER BY chunk_no OFFSET 2 LIMIT 1', [T.id]))[0].chunk_no);
          const part2 = await tools_.runTool(c('l1'), 'read_library_document', { id: T.id, from_chunk: third });
          assert(`…read on from the passage the figure opens (${tag}): the figure is still left out`, part2.digest && !/45\.50/.test(part2.digest.text)
            && /\[price left out\] PER BID FORM ATSEAMTOKEN/.test(part2.digest.text), part2.digest && part2.digest.text.slice(0, 300));
        }
        assert('the stored passages and their search text are exactly as before all these reads (nothing is rewritten)',
          (await chunksOf(kept)) === before && (await chunksOf(seams.map(x => x.T.id))) === seamBefore);
      } finally {
        if (made.length) await q('DELETE FROM mathis_library_docs WHERE id = ANY($1)', [made]);
      }
    });

    // A sheet's stored passages are cut with no overlap, so a sheet is
    // cleaned as one whole before any passage of it is shown
    // (mathis-library.js planPassages): a name cut inside a long line, a
    // text layer's unit price that opens a passage, a table's rows whose
    // header is in the passage before, a seam on the edge of a read's batch.
    // The index is cleaned too. Search does not find a sheet by a price or a
    // name it leaves out (the stricter answer, put to the owner).
    await part('A plan set is cleaned sheet by sheet: no cut, table row, index line or search shows a price or a name', async () => {
      needR();
      const c = who => ({ sql, companyCode: CO, authz: U[who].authz });
      const docText = require(root('api/lib/doc-text.js'));
      let api = null;
      try { api = require(root('api/ai/mathis.js')); } catch (err) { console.error(`  (api/ai/mathis.js could not be loaded: ${err.message})`); }
      const BAD = /QUINN|ROBIN|CASEY|\$5,000|4\.70|705\.00|9[0-9]{2}\.00/;
      const badIn = t => (String(t == null ? '' : t).match(new RegExp(BAD.source, 'g')) || []);
      const made = [];
      const chunksOf = async ids => (await q('SELECT doc_id, chunk_no, page, body, tsv::text AS tsv FROM mathis_library_chunks WHERE doc_id = ANY($1) ORDER BY doc_id, chunk_no', [ids]))
        .map(r => `${r.doc_id}|${r.chunk_no}|${r.page}|${r.body}|${r.tsv}`).join('\n');
      try {
        const T = await mkSet({ title: 'Sample Cut Plans', n: 3, layout: 2 });
        made.push(T.id);
        // The index: a sheet title with a price and a name on it.
        await q(`UPDATE mathis_plan_sheets SET sheet_title = 'INDEXTOKEN BID FORM UNIT PRICE $5,000 PREPARED FOR ROBIN SAMPLE'
          WHERE doc_id = $1 AND company_code = $2 AND seq = 1`, [T.id, CO]);
        await plans.refreshIndex(sql, CO, T.id);
        await q('DELETE FROM mathis_library_chunks WHERE doc_id = $1 AND page IS NOT NULL', [T.id]);
        const where = p => `Plan set "${T.title}", sheet C-10${p} SHEET ${p} PLAN (page ${p})`;
        const cont = p => `${where(p)}, continued — text layer only.`;
        const cut = (p, text) => docText.chunkPages([{ page: p, text, continued: cont(p) }], { size: lib.CHUNK_CHARS }).map(x => x.body);
        const lines = b => b.split('\n');
        // Sheet 1: a note longer than a passage, cut between a first and a last name.
        let b1 = null;
        for (let k = 0; k < 600 && !b1; k++) {
          const b = cut(1, `${where(1)} — text layer only.\nGENERAL NOTE 1: ${'AB '.repeat(400 + k)}QUESTIONS TO CONTACT QUINN SAMPLE AT [contact removed] BEFORE WORK LONGLINETOKEN`
            + ` ${'KEEP THE FIELD CLEAN '.repeat(12)}`);
          if (b.length >= 2 && lines(b[0]).pop().endsWith('CONTACT QUINN')) b1 = b;
        }
        // Sheet 2: a text layer's bid form, each cell on its own line, cut right before a unit price.
        let b2 = null, open2 = -1;
        for (let k = 0; k < 120 && !b2; k++) {
          const v = [`SEE NOTE ${'-'.repeat(k)}`, 'ITEM', 'DESCRIPTION', 'UNIT', 'QUANTITY', 'UNIT PRICE', 'AMOUNT'];
          for (let i = 1; i <= 40; i++) v.push(String(i), `SAMPLE WORK CELLTOKEN${i}X`, 'SY', '1,350', '4.70', '705.00');
          const b = cut(2, `${where(2)} — text layer only.\n${v.join('\n')}`);
          open2 = b.findIndex((x, j) => j > 0 && lines(x)[1] === '4.70');
          if (open2 > 0) b2 = b;
        }
        // Sheet 3: a read table whose header is in its first passage and most of its rows in the next.
        const rows3 = Array.from({ length: 120 }, (x, i) => `  SAMPLE WORK ${i + 1} | ${900 + (i % 90)}.00`);
        const b3 = cut(3, `${where(3)} — read.\nTables:\n- LUMP SUM ITEMS TABLETOKEN (right)\n  ITEM | LUMP SUM\n${rows3.join('\n')}`);
        const bodies = { 1: b1, 2: b2, 3: b3 };
        assert('(the passages are cut there: inside the name, right before a unit price, inside the table)', b1 && b2 && b3.length >= 2
          && /^ {2}SAMPLE WORK/.test(lines(b3[1])[1]), JSON.stringify([b1 && lines(b1[0]).pop().slice(-30), b2 && lines(b2[open2])[1], lines(b3[1])[1]]));
        if (!b1 || !b2) return;
        for (const p of [1, 2, 3]) {
          for (let j = 0; j < bodies[p].length; j++) {
            await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, $4, $5)', [T.id, CO, p * 1000 + j, p, bodies[p][j]]);
          }
        }
        // A second set whose one sheet's passages are short, with a name alone on the last line of a read's first batch and its removed contact opening the next.
        const B = await mkSet({ title: 'Sample Batch Plans', n: 1, layout: 2 });
        made.push(B.id);
        await q('DELETE FROM mathis_library_chunks WHERE doc_id = $1 AND page IS NOT NULL', [B.id]);
        const nIdx = Number((await q('SELECT count(*)::int AS n FROM mathis_library_chunks WHERE doc_id = $1', [B.id]))[0].n);
        const batch = Math.ceil(12000 / lib.CHUNK_CHARS) + 2;            // readDocument's rows a statement at the default length
        const bw = `Plan set "${B.title}", sheet C-101 SHEET 1 PLAN (page 1)`;
        const bb = Array.from({ length: 14 }, (x, j) => `${j ? `${bw}, continued — text layer only.` : `${bw} — text layer only.`}\nGENERAL NOTE ${j + 1}: PROVIDE TOPSOIL BATCHTOKEN${j + 1}`);
        bb[batch - 1 - nIdx] += '\nCASEY SAMPLE';
        bb[batch - nIdx] = `${bw}, continued — text layer only.\n[contact removed] FOR FIELD QUESTIONS BATCHSEAM`;
        for (let j = 0; j < bb.length; j++) {
          await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, 1, $4)', [B.id, CO, 1000 + j, bb[j]]);
        }
        const memo = Number((await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename, content_type, kind,
            size_bytes, part_count, status) VALUES ($1, $2, 'Owner', 'company', NULL, 'basic', 'Sample cut memo', 'sample-cut-memo.txt', 'text/plain', 'text', 10, 1, 'ready') RETURNING id`,
        [CO, U.l3.id]))[0].id);
        made.push(memo);
        await q("INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, 0, NULL, 'SAMPLE MEMO: QUINN SAMPLE quoted 4.70 a yard for the CUTMEMOTOKEN seed.')", [memo, CO]);
        const before = await chunksOf(made);

        // The set's text, to Mathis and attached to a question.
        const rd = await lib.readDocument(c('l1'), U.l1.authz, T.id, { maxChars: 60000 });
        const rt = String(rd && rd.text);
        assert('read_library_document: no name cut inside a long line, no unit price that opens a passage, no row of a table whose header is in the passage before, no index line\'s price or name',
          rd && rd.nextChunk == null && badIn(rt).length === 0 && /LONGLINETOKEN/.test(rt) && /CELLTOKEN1X/.test(rt) && /TABLETOKEN/.test(rt) && /INDEXTOKEN/.test(rt)
            && rt.includes('[name removed] AT [contact removed] BEFORE WORK LONGLINETOKEN'),
          `left: ${JSON.stringify(badIn(rt).slice(0, 8))} next ${rd && rd.nextChunk} ${rt.slice(Math.max(0, rt.indexOf('LONGLINETOKEN') - 300), rt.indexOf('LONGLINETOKEN') + 20)}`);
        assert('…the quantities stay (every "1,350"), each table row once', (rt.match(/^1,350$/gm) || []).length === lines(b2.join('\n')).filter(l => l === '1,350').length
          && rows3.every((r, i) => rt.includes(`  SAMPLE WORK ${i + 1} | [price left out]`)), (rt.match(/^1,350$/gm) || []).length);
        const att = await tools_.loadAttachments(c('l1'), U.l1.authz, [T.id]);
        assert('the set attached to a question: the same', Array.isArray(att) && att.length === 1 && badIn(att[0].text).length === 0 && /LONGLINETOKEN/.test(att[0].text),
          JSON.stringify(badIn(att && att[0] && att[0].text).slice(0, 8)));
        for (const [p, j] of [[1, 1], [2, open2], [3, 1]]) {
          const r = await tools_.runTool(c('l1'), 'read_library_document', { id: T.id, from_chunk: p * 1000 + j });
          const snip = r.digest && r.digest.results && r.digest.results[0] && r.digest.results[0].snippet;
          const sent = api && typeof api.clientDigest === 'function' && r.digest ? JSON.stringify(api.clientDigest(r.digest)) : '';
          assert(`…read on from the passage the cut opens on sheet ${p}: still none; its source snippet (that passage's start), and what the browser is sent, show what was left out instead`,
            r.digest && badIn(r.digest.text).length === 0 && typeof snip === 'string' && badIn(snip).length === 0 && /\[(?:price left out|name removed)\]/.test(snip)
              && badIn(sent).length === 0, r.digest && `${JSON.stringify(badIn(r.digest.text).slice(0, 8))} ${snip}`);
        }
        const rb = await tools_.runTool(c('l1'), 'read_library_document', { id: B.id });
        const rbt = String(rb.digest && rb.digest.text);
        assert(`a name at the end of a read's first ${batch} passages, its removed contact opening the next: the name is left out`,
          /BATCHTOKEN\d+\n\[name removed\]\n/.test(rbt) && !/CASEY/.test(rbt) && /BATCHSEAM/.test(rbt) && /BATCHTOKEN14/.test(rbt),
          rbt.split('\n').filter(l => /CASEY|name removed|BATCHSEAM/.test(l)).join(' | '));

        // Search: found by what is shown, never by what is left out.
        const hits = async (word) => {
          const r = await lib.searchLibrary(sql, U.l1.authz, word, {});
          const d = await call({ token: U.l1.token, query: { q: word } });
          const t = await tools_.runTool(c('l1'), 'search_library', { query: word, limit: 20 });
          return {
            lib: r.results.filter(x => made.includes(x.documentId)),
            drawer: (d.body && d.body.inside || []).filter(x => made.includes(Number(x.id))),
            tool: (t.digest ? t.digest.results : []).filter(x => made.includes(x.documentId)),
          };
        };
        for (const w of ['LONGLINETOKEN', 'TABLETOKEN', 'INDEXTOKEN', 'CELLTOKEN1X']) {
          const h = await hits(w);
          const snips = h.lib.map(x => x.snippet).concat(h.drawer.map(x => x.match.snippet), h.tool.map(x => x.snippet));
          assert(`search "${w}" (ranked, the drawer's, Mathis's): the set is found, every snippet without a price or a name`,
            h.lib.some(x => x.documentId === T.id) && h.drawer.some(x => Number(x.id) === T.id) && h.tool.some(x => x.documentId === T.id)
              && snips.every(t => badIn(t).length === 0), JSON.stringify(snips).slice(0, 600));
        }
        for (const w of ['QUINN', 'ROBIN', '4.70', 'QUIN']) {
          const h = await hits(w);
          assert(`search "${w}", a name or a price written on a sheet: no plan set is found by it (ranked, word match, the drawer's, Mathis's); the memo that has it still is`,
            ![...h.lib, ...h.tool].some(x => x.documentId === T.id || x.documentId === B.id) && !h.drawer.some(x => Number(x.id) === T.id || Number(x.id) === B.id)
              && (w === 'ROBIN' || (h.lib.some(x => x.documentId === memo) && h.drawer.some(x => Number(x.id) === memo))),
            JSON.stringify(h).slice(0, 600));
        }
        assert('the stored passages and their search text are exactly as before all these reads (nothing is rewritten)', (await chunksOf(made)) === before);
      } finally {
        if (made.length) await q('DELETE FROM mathis_library_docs WHERE id = ANY($1)', [made]);
      }
    });

    // The turn ledger (./mathis-share.js): a plan tool's answer records the
    // set it showed as its library document, so it is held back from its
    // owner once the set is re-filed beyond them, and never shown to anyone
    // else who cannot read the set. Stored and judged as api/ai/mathis.js
    // does: the call's keys taken by the turn's ledger, the turn written,
    // the owner's conversation judged (ownerVerdict).
    await part('The turn ledger: a plan tool\'s answer records its set; re-filed beyond its owner, the answer is held back', async () => {
      needR();
      if (!share) throw new Error('api/lib/mathis-share.js is missing');
      const c = who => ({ sql, companyCode: CO, authz: U[who].authz });
      async function stored(who, name, input) {
        const out = await quiet(() => tools_.runTool(c(who), name, input));
        const ledger = share.newLedger({ ownerId: U[who].id, authz: U[who].authz });
        ledger.call().took(out);
        const threadId = Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, U[who].id]))[0].id);
        const w = await quiet(() => share.writeTurn(sql, { threadId, companyCode: CO, userId: U[who].id, question: 'Sample question', answer: 'Sample answer',
          division: 'all', tracked: true, records: ledger.records({ tracked: true }), accessMark: share.accessMark(U[who].authz) }));
        return { out, threadId, answerId: w.answerId };
      }
      const ownerSees = async (who, t, authz = U[who].authz) => share.answerState(await share.ownerVerdict(sql, authz, t.threadId), t.answerId);
      // Someone else reading the conversation (P4's check, owner: false).
      async function readerSees(who, t) {
        const rows = await sql`SELECT m.id, m.role, m.turn_no, m.sources_recorded, m.access_mark, s.ref, s.source_key,
            s.detail->'fields' AS fields, s.detail->'parts' AS parts
          FROM mathis_messages m LEFT JOIN mathis_turn_sources s ON s.message_id = m.id WHERE m.thread_id = ${t.threadId} ORDER BY m.id`;
        const msgs = share.groupRows(rows);
        const live = await share.liveChecks(sql, U[who].authz, msgs, { owner: false });
        return share.judgeThread(msgs, U[who].authz, { owner: false, live }).withheld.has(t.answerId) ? 'withheld' : 'shown';
      }
      const rv = await stored('l1', 'read_plan_review', { set: A.id });
      assert('read_plan_review: its keys are the set, doc:<id>, as a library document read records it',
        rv.out.digest && JSON.stringify(rv.out.used) === JSON.stringify([{ key: `doc:${A.id}`, doc: A.id }]), JSON.stringify(rv.out.used));
      const sh = await stored('l1', 'read_plan_sheet', { set: A.id, sheet: 'C-101' });
      assert('read_plan_sheet: doc:<set id>', sh.out.digest && JSON.stringify(sh.out.used) === JSON.stringify([{ key: `doc:${A.id}`, doc: A.id }]), JSON.stringify(sh.out.used));
      const ls = await stored('l1', 'plan_sets', {});
      const listed = ((ls.out.digest && ls.out.digest.sets) || []).map(x => x.id);
      assert('plan_sets: lib, and doc:<id> for every set it lists', listed.includes(A.id)
        && JSON.stringify((ls.out.used || []).map(k => k.key)) === JSON.stringify(['lib', ...listed.map(id => `doc:${id}`)]), JSON.stringify(ls.out.used));
      const no = await stored('l1', 'read_plan_review', { set: 999999999 });
      assert('a set this login cannot read: only:<owner>, never doc:<id asked>', JSON.stringify(no.out.used) === JSON.stringify([{ key: `only:${U.l1.id}` }]), JSON.stringify(no.out));
      const turns = { review: rv, sheet: sh, list: ls };
      const states = async who => Object.fromEntries(await Promise.all(Object.entries(turns).map(async ([k, t]) => [k, await ownerSees(who, t)])));
      const before = await states('l1');
      assert('its owner (turf level 1), nothing changed: every answer shown', Object.values(before).every(x => x === 'shown'), JSON.stringify(before));
      assert('someone else who reads the set (turf level 2): shown; one who cannot (paving level 1): held back',
        (await readerSees('l2', rv)) === 'shown' && (await readerSees('paving1', rv)) === 'withheld' && (await readerSees('paving1', ls)) === 'withheld');
      await q("UPDATE mathis_library_docs SET division = 'paving' WHERE id = $1", [A.id]);
      try {
        const after = await states('l1');
        assert('the set re-filed to Paving: its owner\'s review, sheet and list answers are held back', Object.values(after).every(x => x === 'withheld'), JSON.stringify(after));
        assert('…and their refusal answer (it named no set they could read) stays shown', (await ownerSees('l1', no)) === 'shown');
        assert('…and a Paving level 1 reading the conversation, who now reads the set, is shown it', (await readerSees('paving1', rv)) === 'shown');
      } finally { await q("UPDATE mathis_library_docs SET division = 'turf' WHERE id = $1", [A.id]); }
      await q("UPDATE mathis_library_docs SET min_level = 'full' WHERE id = $1", [A.id]);
      try {
        assert('filed for level 3 only: the turf level 1 owner\'s review answer held back', (await ownerSees('l1', rv)) === 'withheld');
      } finally { await q("UPDATE mathis_library_docs SET min_level = 'basic' WHERE id = $1", [A.id]); }
      const back = await states('l1');
      assert('filed back as it was: shown again', Object.values(back).every(x => x === 'shown'), JSON.stringify(back));
      const salesNow = mctx.authzFrom({ userId: U.l1.id, username: 'rv-l1', companyCode: CO, role: 'level1', divisionRoles: { turf: 'sales' }, isPlatformAdmin: false });
      assert('its owner now sales only (no plan set anywhere): held back', (await ownerSees('l1', rv, salesNow)) === 'withheld');
      await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
    });

    // Reviews due elsewhere wait while a part below runs, so its run
    // claims the reviews it set up (put back afterwards).
    async function aside(keep) {
      const rows = await q(`UPDATE mathis_plan_reviews SET next_try_at = NOW() + interval '1 day'
        WHERE status = 'waiting' AND NOT (doc_id = ANY($1::bigint[])) RETURNING id`, [keep]);
      return () => q("UPDATE mathis_plan_reviews SET next_try_at = NOW() WHERE id = ANY($1::bigint[]) AND status = 'waiting'", [rows.map(r => r.id)]);
    }
    const answerNow = () => ({ message: { content: [{ type: 'text', text: JSON.stringify(ANSWER) }] }, stopReason: 'end_turn', usage: USAGE, usageComplete: true, ms: 5 });

    await part('A review being written takes one in-flight place: other sheets are read while its call is out; two due are both written in one run', async () => {
      needR();
      const RA = await mkSet({ n: 3, title: 'Sample Slot Plans A' });
      await readSet(RA);
      await quietNow(RA.id);
      await dueNow(RA.id);
      const RB = await mkSet({ n: 3, title: 'Sample Slot Plans B' });
      const back = await aside([RA.id]);
      try {
        const r = await act(U.l3.token, 'plan_read', { id: RB.id });
        if (r.statusCode !== 200) throw new Error(show(r));
        const T = { reviewEnd: null, sheetStarts: [] };
        const t0 = Date.now();
        MODEL.calls = [];
        MODEL.fn = async () => { await new Promise(res => setTimeout(res, 2500)); T.reviewEnd = Date.now() - t0; return answerNow(); };
        const realReadSheet = PR.readSheet;
        PR.readSheet = async o => { T.sheetStarts.push(Date.now() - t0); return realReadSheet(o); };
        // A run whose window for starting new work (2 s) closes while the review's call (2.5 s) is out.
        let out;
        try { out = await runQ({ startNewMs: 2000, hardStopMs: 60000 }); } finally { PR.readSheet = realReadSheet; MODEL.fn = null; }
        assert('the review written in the run, and the other set\'s sheets read while its call was out', out.reviews === 1 && out.claimed === 3
          && T.sheetStarts.length === 3 && T.sheetStarts.every(t => t < T.reviewEnd) && (await reviewRow(RA.id)).status === 'ready',
          JSON.stringify({ out: { reviews: out.reviews, claimed: out.claimed }, starts: T.sheetStarts, end: T.reviewEnd }));
        const RC = await mkSet({ n: 2, title: 'Sample Slot Plans C' });
        const RD = await mkSet({ n: 2, title: 'Sample Slot Plans D' });
        await readSet(RC);
        await readSet(RD);
        await quietNow(RC.id); await quietNow(RD.id); await dueNow(RC.id); await dueNow(RD.id);
        MODEL.calls = [];
        const two = await runQ({ startNewMs: 60000, hardStopMs: 120000 });
        assert('two reviews due: both written by one run, one after the other', two.reviews === 2 && MODEL.calls.length === 2
          && (await reviewRow(RC.id)).status === 'ready' && (await reviewRow(RD.id)).status === 'ready', JSON.stringify({ reviews: two.reviews, calls: MODEL.calls.length }));
      } finally { await back(); }
    });

    await part('The reader switched off while a review of several parts is written: no further call; the rest once it is on again', async () => {
      needR();
      const RO = await mkSet({ n: 30, title: 'Sample Switch Plans' });
      await readSet(RO);
      await q('UPDATE mathis_plan_sets SET cap_cents = 100000 WHERE doc_id = $1', [RO.id]);
      await quietNow(RO.id);
      await dueNow(RO.id);
      const back = await aside([RO.id]);
      try {
        MODEL.calls = [];
        MODEL.fn = async (o, n) => { if (n === 1) await readerRow(CO, false); return answerNow(); };
        try { await runQ(); } finally { MODEL.fn = null; await readerRow(CO, true); }
        let rv = await reviewRow(RO.id);
        assert('two parts: switched off during the first, the second is not called; the first answer kept, waiting', MODEL.calls.length === 1
          && rv.status === 'waiting' && Object.keys(rv.groups || {}).length === 1 && Number(rv.attempts) === 0,
          JSON.stringify({ calls: MODEL.calls.length, s: rv.status, g: Object.keys(rv.groups || {}).length, a: rv.attempts }));
        MODEL.calls = [];
        await dueNow(RO.id);
        await runQ();
        rv = await reviewRow(RO.id);
        assert('switched on again: the part left, one call, then written', MODEL.calls.length === 1 && rv.status === 'ready', JSON.stringify({ calls: MODEL.calls.length, s: rv.status }));
      } finally { await back(); }
    });

    await part('A sheet read again while its review is written: that review stays waiting and is written again once the sheet is read', async () => {
      needR();
      const RR = await mkSet({ n: 3, title: 'Sample Reread Plans' });
      await readSet(RR);
      await q('UPDATE mathis_plan_sets SET cap_cents = 100000 WHERE doc_id = $1', [RR.id]);
      await quietNow(RR.id);
      await dueNow(RR.id);
      const back = await aside([RR.id]);
      try {
        MODEL.calls = [];
        let pressed = null;
        MODEL.fn = async (o, n) => { if (n === 1) pressed = await act(U.l3.token, 'plan_reread_sheet', { id: RR.id, seq: 1 }); return answerNow(); };
        READ.tag = 'BETATOKEN';
        try { for (let i = 0; i < 3; i++) await runQ(); } finally { MODEL.fn = null; READ.tag = 'ALPHATOKEN'; }
        const rv = await reviewRow(RR.id);
        const sheet = (await q('SELECT status FROM mathis_plan_sheets WHERE doc_id = $1 AND seq = 1', [RR.id]))[0];
        assert('"Read again" pressed during the call: the sheet read again, the review written from the old reading is waiting, not ready',
          pressed && pressed.statusCode === 200 && sheet.status === 'read' && rv.status === 'waiting' && MODEL.calls.length === 1,
          JSON.stringify({ p: pressed && pressed.statusCode, sheet: sheet.status, s: rv.status, calls: MODEL.calls.length }));
        await quietNow(RR.id);
        await dueNow(RR.id);
        MODEL.calls = [];
        await runQ();
        const g = await getReview(U.l1.token, RR.id);
        assert('…ten quiet minutes later it is written again, current', MODEL.calls.length === 1 && (await reviewRow(RR.id)).status === 'ready'
          && g.body.review.stale === false, `${MODEL.calls.length} ${show(g)}`);
      } finally { await back(); }
    });

    await part('Read again on a set with no review: nothing is armed (only a level 3\'s "Read every sheet" or "Write review" arms one)', async () => {
      needR();
      const RN = await mkSet({ n: 2, title: 'Sample Unarmed Plans' });
      await q("UPDATE mathis_plan_sheets SET record = '{}'::jsonb, status = 'read', read_at = NOW() - interval '1 hour' WHERE doc_id = $1", [RN.id]);
      const r = await act(U.l3.token, 'plan_reread_sheet', { id: RN.id, seq: 1 });
      assert('"Read again" accepted; still no review row', r.statusCode === 200 && !(await reviewRow(RN.id)), show(r));
      await q('DELETE FROM mathis_library_docs WHERE id = $1', [RN.id]);
    });

    await part('A review waiting at its set\'s limit never holds back another set\'s review in the same run', async () => {
      needR();
      const RL = await mkSet({ n: 2, title: 'Sample Limit Plans' });
      const RM = await mkSet({ n: 2, title: 'Sample Due Plans' });
      await readSet(RL);
      await readSet(RM);
      await quietNow(RL.id); await quietNow(RM.id);
      const cap = Number((await setRow(RL.id)).cap_cents);
      await q(`UPDATE mathis_plan_reviews SET status = 'waiting', wait_reason = 'set_limit', waited_cap = $2, next_try_at = NOW() - interval '1 hour'
        WHERE doc_id = $1`, [RL.id, cap]);
      await q('UPDATE mathis_plan_sets SET cap_cents = spent_cents + reserved_cents WHERE doc_id = $1', [RL.id]);
      await q('UPDATE mathis_plan_reviews SET waited_cap = (SELECT cap_cents FROM mathis_plan_sets WHERE doc_id = $1) WHERE doc_id = $1', [RL.id]);
      await dueNow(RM.id);
      const back = await aside([RL.id, RM.id]);
      try {
        MODEL.calls = [];
        await runQ();
        const l = await reviewRow(RL.id), m = await reviewRow(RM.id);
        assert('the one due earlier but at its limit is passed over; the other written in this run', m.status === 'ready' && MODEL.calls.length === 1
          && l.status === 'waiting' && l.wait_reason === 'set_limit', JSON.stringify({ l: [l.status, l.wait_reason], m: m.status, calls: MODEL.calls.length }));
      } finally { await back(); }
    });

    await part('Search: a review\'s passage keeps its own place beside an index that matches more strongly (statement and word match)', async () => {
      needR();
      const RS = await mkSet({ n: 2, title: 'Sample Search Plans' });
      await q(`INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES
        ($1, $2, 401, NULL, 'Sheet index. QUOKKAWORD QUOKKAWORD QUOKKAWORD sheets C-101 C-102 QUOKKAWORD.'),
        ($1, $2, 402, NULL, 'Sheet index, more. QUOKKAWORD QUOKKAWORD QUOKKAWORD QUOKKAWORD.'),
        ($1, $2, 500, NULL, $3)`, [RS.id, CO, `Review of the set. ${'Spread topsoil and seed over the field. '.repeat(12)}QUOKKAWORD once.`]);
      const got = await lib.searchLibrary(sql, U.l1.authz, 'QUOKKAWORD', {});
      const at = got.results.filter(x => x.documentId === RS.id).map(x => x.chunkNo);
      assert('by the statement: both index passages and the review\'s', got.matchedBy === 'text' && at.includes(401) && at.includes(402) && at.includes(500), JSON.stringify(at));
      await q("UPDATE mathis_library_chunks SET body = replace(body, 'QUOKKAWORD', 'QUOKKAWORDX') WHERE doc_id = $1", [RS.id]);
      const words = await lib.searchLibrary(sql, U.l1.authz, 'quokkaword', {});
      const at2 = words.results.filter(x => x.documentId === RS.id).map(x => x.chunkNo);
      assert('by its words (no whole word matched): the same three', words.matchedBy === 'words' && at2.includes(401) && at2.includes(402) && at2.includes(500),
        JSON.stringify([words.matchedBy, at2]));
      await q('DELETE FROM mathis_library_docs WHERE id = $1', [RS.id]);
    });

    await part('A set whose only row is of another kind has no review (only kind "review" is read as one)', async () => {
      needR();
      const RK = await mkSet({ n: 2, title: 'Sample Kind Plans' });
      await q("UPDATE mathis_plan_sheets SET record = '{}'::jsonb, status = 'read', read_at = NOW() - interval '1 hour' WHERE doc_id = $1", [RK.id]);
      await q(`INSERT INTO mathis_plan_reviews (doc_id, company_code, kind, status, sections, body, covered_hash, written_at)
        VALUES ($1, $2, 'match', 'ready', '{"parts":[]}'::jsonb, 'Another kind.', 'x', NOW())`, [RK.id, CO]);
      const g = await getReview(U.l1.token, RK.id);
      const m = await reviewMeta(U.l1.token, RK.id);
      assert('its review reads as none, in the review and in the set\'s details', g.statusCode === 200 && g.body.review.state === 'none' && m && m.state === 'none',
        `${show(g)} ${JSON.stringify(m)}`);
      await q('DELETE FROM mathis_library_docs WHERE id = $1', [RK.id]);
    });

    await part('A set put back to the old chunk layout while its review is written: no review text is written into it', async () => {
      needR();
      const RY = await mkSet({ n: 2, title: 'Sample Layout Plans' });
      await readSet(RY);
      await quietNow(RY.id);
      await dueNow(RY.id);
      const back = await aside([RY.id]);
      try {
        MODEL.calls = [];
        MODEL.fn = async () => { await q('UPDATE mathis_plan_sets SET chunk_layout = 1 WHERE doc_id = $1', [RY.id]); return answerNow(); };
        try { await runQ(); } finally { MODEL.fn = null; }
        assert('the call made; no chunk 500 or above, and the review not written', MODEL.calls.length === 1 && (await reviewChunks(RY.id)).length === 0
          && (await reviewRow(RY.id)).status !== 'ready', JSON.stringify({ calls: MODEL.calls.length, ch: await reviewChunks(RY.id), s: (await reviewRow(RY.id)).status }));
      } finally { await back(); await q('DELETE FROM mathis_library_docs WHERE id = $1', [RY.id]); }
    });

    // Review text (the review, the match with the bid, the comparison of
    // revisions) keeps no price written as a list or in a sentence, in what
    // each call is handed, what is stored and what is served, and a
    // contract's own number is not taken for a licence. What was answered
    // before (a group's saved answer) is not paid for again, and what is
    // written from it is cleaned the same. The owner's rule: no dollar
    // amounts for plan reading anywhere in the AI console.
    await part('Review text keeps no price written as a list or in a sentence: what each call is handed, what is stored and what is served', async () => {
      needR();
      const PT = require(root('api/lib/mathis-plan-tools.js'));
      const jobsData = require(root('api/lib/mathis-data/jobs.js'));
      const P = '[price left out]';
      const LIST = ['450.00', '900.00', '950.00', '975.00', '45.00', '52.00', '4,500', '4.50', '1.25'];
      const has = (t, f) => new RegExp(`(?<![\\d.,])${f.replace('.', '\\.')}(?![\\d]|[.,]\\d)`).test(String(t));
      const leftIn = t => LIST.filter(f => has(t, f));
      const c = who => ({ sql, companyCode: CO, authz: U[who].authz });
      const NOTES = word => [
        { label: 'NOTE 7', text: `Bid items show unit prices of 450.00, 900.00 and ${word === 'NEW' ? '975.00' : '950.00'}. ${word} TOPSOIL 1,350 SY.` },
        { label: 'NOTE 8', text: 'UNIT PRICE 45.00 EACH FOR SAMPLE BENCHES' },
        { label: 'REBAR', text: `REBAR #5 @ ${word === 'NEW' ? 18 : 12} EACH WAY` },
        { label: 'NOTE 9', text: 'CONTRACT No. C12345 SAMPLE FIELD' },
      ];
      // Sheet C-101 also states a quantity whose item ends in CELL (a contact word before a colon in the
      // comparison's text), a lump sum read as a quantity, and a spacing read as one by the new pass only;
      // and two whose item names the price while the figure is in the as-written text alone (a lump sum,
      // a unit price).
      const QTY = sheet => (sheet.seq === 1 ? [{ item: 'SAMPLE BENCH UNIT PRICE 450.00 900.00 950.00', as_written: '12 EA', where: { place: 'NORTH FIELD UNIT PRICE 45.00 52.00' } },
        { item: 'SAMPLE BIORETENTION CELL', as_written: '1,100 SF' }, { item: 'SAMPLE SHELTER', as_written: 'LUMP SUM 4,500 LS' },
        { item: 'SAMPLE FENCE', as_written: 'Fence posts at 10 FT, line posts @ 10' },
        { item: 'SAMPLE KIOSK LUMP SUM', as_written: '4,500 LS' }, { item: 'SAMPLE TABLE UNIT PRICE', as_written: '45.00 EA' }] : []);
      const LEAK = 'Unit prices (450.00, 900.00, 950.00) apply; the unit price for item 3 is 45.00 and for item 4 it is 52.00. Topsoil 1,350 SY.';
      const reply = answer => ({ message: { content: [{ type: 'text', text: JSON.stringify(answer) }] }, stopReason: 'end_turn', usage: USAGE, usageComplete: true, ms: 5 });
      const realJobDivision = jobsData._deps.jobDivision;
      const JOB = { id: 't-100', 'project-name': 'Sample North Field', 'job-number': 'T-100',
        bidItems: [{ id: 'b1', cost_code: '100', description: 'TOPSOIL', unit: 'SY', quantity: 1000 }, { id: 'b2', cost_code: '200', description: 'SAMPLE BENCH', unit: 'EA', quantity: 12 },
          { id: 'b3', cost_code: '300', description: 'SAMPLE BIORETENTION CELL', unit: 'SF', quantity: 1000 }, { id: 'b4', cost_code: '400', description: 'SAMPLE SHELTER', unit: 'LS', quantity: 1 },
          { id: 'b5', cost_code: '500', description: 'SAMPLE FENCE', unit: 'LF', quantity: 600 },
          { id: 'b6', cost_code: '600', description: 'SAMPLE KIOSK', unit: 'LS', quantity: 1 }, { id: 'b7', cost_code: '700', description: 'SAMPLE TABLE', unit: 'EA', quantity: 12 }] };
      jobsData._deps.jobDivision = d => (d === 'turf' ? { async read(s, co) { return co === CO ? [JSON.parse(JSON.stringify(JOB))] : []; } } : realJobDivision(d));
      const made = [];
      let back = null;
      try {
        READ.notes = NOTES('OLD');
        READ.quantities = QTY;
        const O = await mkSet({ n: 2, title: 'Sample Price Plans Old' });
        made.push(O.id);
        await readSet(O);
        READ.notes = NOTES('NEW');
        const N = await mkSet({ n: 2, title: 'Sample Price Plans' });
        made.push(N.id);
        await readSet(N);
        READ.notes = null;
        READ.quantities = null;
        const steps = [await act(U.l3.token, 'plan_replaces', { id: N.id, older: O.id }), await act(U.l3.token, 'plan_link', { id: N.id, job: { division: 'turf', id: 't-100' } })];
        steps.push(await act(U.l3.token, 'plan_diff', { id: N.id }), await act(U.l3.token, 'plan_match', { id: N.id }));
        assert('set up: the newer set replaces the older, linked to an invented job, its comparison and match asked for', steps.every(r => r.statusCode === 200),
          steps.map(show).join(' | '));
        await quietNow(O.id);
        await quietNow(N.id);
        // Room on both sets for every call (the limit is not what is tested here).
        await q('UPDATE mathis_plan_sets SET cap_cents = 100000 WHERE doc_id = ANY($1::bigint[])', [[O.id, N.id]]);
        back = await aside([O.id, N.id]);
        await q("UPDATE mathis_plan_reviews SET next_try_at = NOW() WHERE doc_id = ANY($1::bigint[]) AND status = 'waiting'", [[O.id, N.id]]);
        MODEL.calls = [];
        MODEL.fn = o => {
          const text = o.params.messages[0].content[0].text;
          if (o.label === 'plan-match') {
            // Sheet C-101's topsoil to the topsoil line, the bench to the bench line, the rest to none.
            return reply({ matches: [...text.matchAll(/^\[I(\d+)\] (.*)$/gm)].map(m => {
              const bid = /TOPSOIL.* sheet C-101$/.test(m[2]) ? 'B1' : /SAMPLE BENCH/.test(m[2]) ? 'B2' : /SAMPLE BIORETENTION CELL/.test(m[2]) ? 'B3'
                : /SAMPLE SHELTER/.test(m[2]) ? 'B4' : /SAMPLE FENCE/.test(m[2]) ? 'B5' : /SAMPLE KIOSK/.test(m[2]) ? 'B6' : /SAMPLE TABLE/.test(m[2]) ? 'B7' : 'none';
              return { item: `I${m[1]}`, bid, confidence: 'high', reason: 'unit price 450.00 / 900.00 / 950.00' };
            }) });
          }
          if (o.label === 'plan-diff') {
            const tag = (/\[(S\d+)\]/.exec(text) || [])[1] || 'S1';
            return reply({ summary: [{ text: `Unit prices go from 450.00, 900.00 and 950.00 to 450.00, 900.00 and 975.00. ${LEAK}`, sheets: [tag] }] });
          }
          return reply({ specs: [{ text: LEAK, sheets: ['S1'] }], issues: [{ text: 'Unit price 450.00 / 900.00 / 950.00 differs from sheet to sheet.', kind: 'issue', sheets: ['S1', 'S2'] }],
            trades: [{ trade: 'Earthwork', items: [{ text: 'UNIT PRICE: 450.00; 900.00; 950.00', sheets: ['S2'] }] },
              { trade: 'Unit prices', items: [{ text: 'Topsoil 4.50', sheets: ['S1'] }, { text: 'Seed 1.25', sheets: ['S1'] }] }] });
        };
        try { for (let i = 0; i < 10; i++) await runQ(); } finally { MODEL.fn = null; }
        const rows = async () => q(`SELECT kind, status, wait_reason, error, next_try_at::text AS next, sections::text AS s, body, groups::text AS g, covered_hash
          FROM mathis_plan_reviews WHERE doc_id = $1 ORDER BY kind`, [N.id]);
        const written = await rows();
        const kinds = written.map(r => `${r.kind}:${r.status}`).join();
        assert('the review, the match with the bid and the comparison of revisions written', ['diff:ready', 'match:ready', 'review:ready'].every(k => kinds.includes(k)),
          JSON.stringify(written.map(r => [r.kind, r.status, r.wait_reason, r.error, r.next])));
        const labels = MODEL.calls.map(o => o.label);
        const sent = MODEL.calls.map(o => JSON.stringify(o.params)).join('\n');
        assert('what each call was handed (review, match, comparison) has no price written as a list or in a sentence; quantities stay; "CONTRACT No. C12345" is not taken for a licence',
          ['plan-review', 'plan-match', 'plan-diff'].every(l => labels.includes(l)) && !leftIn(sent).length && /1,350 SY/.test(sent) && /12 EA/.test(sent)
            && /CONTRACT No\. C12345/.test(sent),
          `${labels.join()} left ${JSON.stringify(leftIn(sent))} ${(sent.match(/.{0,80}(450\.00|900\.00|950\.00|45\.00|CONTRACT).{0,80}/) || [''])[0]}`);
        const stored = async () => {
          const rv = await rows();
          const ch = await q('SELECT body FROM mathis_library_chunks WHERE doc_id = $1 AND chunk_no >= 500 AND chunk_no < 1000', [N.id]);
          const ms = await q('SELECT item_text, reason FROM mathis_plan_matches WHERE doc_id = $1', [N.id]);
          return { rv, ch, ms, text: JSON.stringify(rv) + JSON.stringify(ch) + JSON.stringify(ms) };
        };
        const st = await stored();
        assert('what is stored has none: each kind\'s sections, body and saved answers (groups), the review\'s search passages, the matches\' item text and reason',
          !leftIn(st.text).length && st.ch.length > 0 && st.ms.length > 0 && /1,350 SY/.test(st.text), `left ${JSON.stringify(leftIn(st.text))} ${(st.text.match(/.{0,80}(450\.00|900\.00|950\.00|45\.00).{0,80}/) || [''])[0]}`);
        // What is served, from what was written now and from what an older
        // build stored (the same text with each marker put back as a figure).
        const served = async () => {
          const out = {};
          out.review = await getReview(U.l1.token, N.id);
          const tool = await tools_.runTool(c('l1'), 'read_plan_review', { set: N.id });
          out.tool = tool;
          out.forModel = (PT.plansForModel(tool.digest, 'TESTCODE') || []).map(b => b.text).join('\n');
          out.search = await lib.searchLibrary(sql, U.l1.authz, 'ZETALEAKDF', {});
          // The set's text from chunk 500: the review's passages, up to the first sheet's (the sheet view, as before).
          const read = await lib.readDocument(sql, U.l1.authz, N.id, { fromChunk: 500 });
          out.read = read && String(read.text).split(/\n\n\[[A-Za-z]+ \d+\]\n/)[0];
          out.compare = await call({ token: U.l3.token, query: { id: String(N.id), compare: '1' } });
          out.compareTool = await tools_.runTool(c('l3'), 'plan_compare', { set: N.id });
          out.diff = await call({ token: U.l3.token, query: { id: String(N.id), diff: '1' } });
          return out;
        };
        const check = (what, out, orphan = false) => {
          // The trade "Unit prices" over "Topsoil 4.50" and "Seed 1.25": listed, without their figures, on the page and to Mathis.
          const under = ((out.review.body && out.review.body.review && out.review.body.review.sections && out.review.body.review.sections.parts) || [])
            .flatMap(pt => pt.items || []).filter(it => it.group === 'Unit prices').map(it => it.text);
          assert(`${what}: the review's items under the trade "Unit prices" are listed without their figures, on the page (GET ?review) and to Mathis (read_plan_review)`,
            JSON.stringify(under) === JSON.stringify([`Topsoil ${P}`, `Seed ${P}`]) && out.forModel.includes(`Unit prices:\n- Topsoil ${P} (sheet C-101)\n- Seed ${P} (sheet C-101)`),
            `${JSON.stringify(under)} ${(out.forModel.match(/Unit prices:[^]{0,120}/) || [''])[0]}`);
          const each = { 'GET review': out.review.body, 'read_plan_review': out.tool, 'what Mathis is handed of it': out.forModel,
            'search snippets': out.search, 'read_library_document': out.read, 'GET compare': out.compare.body, 'plan_compare': out.compareTool, 'GET diff': out.diff.body };
          const bad = Object.entries(each).map(([k, v]) => [k, leftIn(JSON.stringify(v))]).filter(([, l]) => l.length);
          assert(`${what}: no price in GET ?review, read_plan_review, what Mathis is handed, search, the set's text, GET ?compare (rows and corrections), plan_compare or GET ?diff`,
            !bad.length && out.review.statusCode === 200 && out.compare.statusCode === 200 && out.diff.statusCode === 200 && out.tool.digest
              && /1,350 SY/.test(JSON.stringify(out.review.body)) && /^Plan set "Sample Price Plans" \u2014 review written/.test(out.read || '')
              && (out.search.results || []).some(x => x.documentId === N.id && x.chunkNo >= 500) && /Unit prices go from/.test(JSON.stringify(out.diff.body))
              && /TOPSOIL/.test(JSON.stringify(out.compare.body)) && (!orphan || /SAMPLE ORPHAN/.test(JSON.stringify(out.compare.body) + JSON.stringify(out.compareTool))),
          JSON.stringify(bad) + ' ' + String(out.read).slice(0, 200));
        };
        await q("UPDATE mathis_library_chunks SET body = body || ' ZETALEAKDF' WHERE doc_id = $1 AND chunk_no = 500", [N.id]);
        const now = await served();
        check('written now', now);
        // The comparison's own figures, as 3ba9bef8 worked them out.
        const rowsOf = b => ((b && b.compare && b.compare.rows) || []).map(r => [r.costCode, r.bidQuantity, r.unit, r.difference, r.percent, r.check, r.statements.length].join('|'));
        // A lump sum read as a quantity ("LUMP SUM 4,500 LS" against 1 LS) gives no difference, from
        // which the price could be worked out, and neither does a spacing the cleaning as it was read
        // as no quantity ("… line posts @ 10" against 600 LF): each says check.
        assert('the bid comparison\'s rows: the same figures as before (100 SY against 1000, 12 EA against 12, 1,100 SF against 1000); a lump sum and a spacing say check',
          JSON.stringify(rowsOf(now.compare.body)) === JSON.stringify(['100|1000|SY|-900|-90|false|1', '200|12|EA|0|0|false|1', '300|1000|SF|100|10|false|1', '400|1|LS|||true|1', '500|600|LF|||true|1',
            '600|1|LS|||true|1', '700|12|EA|||true|1']),
          JSON.stringify(rowsOf(now.compare.body)));
        // The item names the price, the figure is in the as-written text alone ("SAMPLE KIOSK LUMP SUM": "4,500 LS"):
        // shown without it on the page and in plan_compare, and the row says check (no difference, from which it could be worked out).
        const said = b => ((b && b.compare && b.compare.rows) || []).filter(r => ['600', '700'].includes(r.costCode)).map(r => r.statements.map(x => `${x.item}: ${x.asWritten}`).join());
        assert('a lump sum or a unit price named by the item, its figure in the as-written text alone: shown without it (GET ?compare, plan_compare), and the row says check',
          JSON.stringify(said(now.compare.body)) === JSON.stringify([`SAMPLE KIOSK LUMP SUM: ${P} LS`, `SAMPLE TABLE UNIT PRICE: ${P} EA`])
            && JSON.stringify(said(now.compareTool.digest)) === JSON.stringify(said(now.compare.body)), `${JSON.stringify(said(now.compare.body))} ${JSON.stringify(said(now.compareTool.digest))}`);
        const cmpText = (PT.plansForModel(now.compareTool.digest, 'TESTCODE') || []).map(b => b.text).join('\n');
        const line = code => (cmpText.split('\n').find(l => l.startsWith(`- ${code} `)) || '');
        assert('what Mathis is handed of the comparison: every row, each with its own difference (a description ending in CELL included), and the bench\'s "— 12 EA"',
          /^- 100 TOPSOIL: bid 1000 SY;.*; difference -900 \(-90%\)$/.test(line('100')) && /SAMPLE BENCH UNIT PRICE \[price left out\].* — 12 EA; difference 0 \(0%\)$/.test(line('200'))
            && /^- 300 SAMPLE BIORETENTION CELL: bid 1000 SF;.*SAMPLE BIORETENTION CELL — 1,100 SF; difference \+100 \(\+10%\)$/.test(line('300'))
            && /^- 400 SAMPLE SHELTER: bid 1 LS;.*LUMP SUM \[price left out\] LS; check$/.test(line('400')) && /; check$/.test(line('500'))
            && /^- 600 SAMPLE KIOSK: bid 1 LS;.*SAMPLE KIOSK LUMP SUM \u2014 \[price left out\] LS; check$/.test(line('600'))
            && /^- 700 SAMPLE TABLE: bid 12 EA;.*SAMPLE TABLE UNIT PRICE \u2014 \[price left out\] EA; check$/.test(line('700'))
            && !/contact removed|4499|4,500|\+33 /.test(cmpText) && !leftIn(cmpText).length, cmpText);

        const leak = t => (t == null ? t : String(t).split(P).join('950.00'));
        // An older build also stored a sheet's title, with its prices, in each item's refs, and listed
        // a change whose two sides read the same once cleaned.
        const older = (kind, s) => {
          const v = JSON.parse(leak(s));
          if (kind === 'review') for (const pt of v.parts || []) for (const it of pt.items || []) for (const rf of it.refs || []) rf.title = 'SAMPLE BENCH UNIT PRICES 450.00, 900.00 AND 950.00';
          if (kind === 'diff') {
            const sh = (v.sheets || []).find(x => x.state === 'changed');
            if (sh) sh.changes = ['Note changed from "REBAR REBAR #5 @ 12 EACH WAY" to "REBAR REBAR #5 @ 18 EACH WAY".'].concat(sh.changes || []);
          }
          return JSON.stringify(v);
        };
        for (const r of st.rv) {
          await q('UPDATE mathis_plan_reviews SET sections = $3::jsonb, body = $4, groups = $5::jsonb WHERE doc_id = $1 AND kind = $2', [N.id, r.kind, older(r.kind, r.s), leak(r.body), leak(r.g)]);
        }
        await q('UPDATE mathis_library_chunks SET body = replace(body, $2, \'950.00\') WHERE doc_id = $1 AND chunk_no >= 500 AND chunk_no < 1000', [N.id, P]);
        await q('UPDATE mathis_plan_matches SET item_text = replace(item_text, $2, \'950.00\'), reason = replace(reason, $2, \'950.00\') WHERE doc_id = $1', [N.id, P]);
        await q(`INSERT INTO mathis_plan_matches (doc_id, company_code, job_division, job_id, sheet_id, item_key, item_text, bid_item_id, cost_code, sub_code, how, confidence, reason, created_by)
          VALUES ($1, $2, 'turf', 't-100', 1, 'ffffffffffffffffffffffff', 'SAMPLE ORPHAN UNIT PRICE 450.00 900.00 950.00', 'b2', '200', NULL, 'person', NULL, NULL, $3)`, [N.id, CO, U.l3.id]);
        const leaky = await stored();
        assert('(an older build\'s stored text: the figures are in the rows)', leftIn(leaky.text).length >= 3, JSON.stringify(leftIn(leaky.text)));
        const old = await served();
        check('stored by an older build (and a correction whose item is gone)', old, true);
        const refsOf = b => ((b && b.review && b.review.sections && b.review.sections.parts) || []).flatMap(pt => (pt.items || []).flatMap(it => it.refs || []));
        assert('(…the sheet titles stored in refs are served cleaned, the sheets named as they were)', refsOf(old.review.body).length > 0
          && refsOf(old.review.body).every(rf => /^SAMPLE BENCH UNIT PRICES/.test(rf.title) && !leftIn(rf.title).length && rf.sheet && rf.seq), JSON.stringify(refsOf(old.review.body).slice(0, 2)));
        const diffSheets = ((old.diff.body && old.diff.body.diff && old.diff.body.diff.sections && old.diff.body.diff.sections.sheets) || []);
        const twice = diffSheets.flatMap(x => x.changes || []).filter(t => /changed from "([^"]*)" to "\1"\./.test(t));
        assert('(…and a stored change whose two sides read the same once cleaned is left out)', diffSheets.some(x => x.state === 'changed') && !twice.length, JSON.stringify(diffSheets));

        // Written again from the saved answers (an older build's, with their
        // figures): no call is paid for again, and what is written has none.
        const m = await reviewMeta(U.l3.token, N.id);
        assert('a set reviewed before reads as current: nothing to write again', m && m.state === 'ready' && m.stale === false, JSON.stringify(m));
        await q("UPDATE mathis_plan_reviews SET status = 'waiting', covered_hash = 'older', next_try_at = NOW() WHERE doc_id = $1", [N.id]);
        MODEL.calls = [];
        for (let i = 0; i < 6; i++) await runQ();
        const again = await stored();
        assert('written again from the saved answers: no call made, every kind ready, and none of the saved figures in what is written',
          MODEL.calls.length === 0 && again.rv.every(r => r.status === 'ready') && !leftIn(JSON.stringify(again.rv.map(r => [r.s, r.body])) + JSON.stringify(again.ch)).length,
          `calls ${MODEL.calls.length} ${again.rv.map(r => `${r.kind}:${r.status}`).join()} left ${JSON.stringify(leftIn(JSON.stringify(again.rv.map(r => [r.s, r.body])) + JSON.stringify(again.ch)))}`);
      } finally {
        MODEL.fn = null;
        READ.notes = null;
        READ.quantities = null;
        jobsData._deps.jobDivision = realJobDivision;
        if (back) await back();
        if (made.length) await q('DELETE FROM mathis_library_docs WHERE id = ANY($1::bigint[])', [made]);
      }
    });

    await part('Nothing the endpoint answered holds an amount; every statement kept to the caller\'s company', async () => {
      const bad = ANSWERS.filter(a => /review/.test(a.what) || (a.body && a.body.document) || (a.body && a.body.review)).flatMap(a => moneyIn(a.body).map(x => `${a.what} ${x}`));
      assert('no money key and no "$" in any review answer or set details', bad.length === 0, bad.slice(0, 6).join(' | '));
      assert('every endpoint statement carried the caller\'s company', EXPECT.violations.length === 0, EXPECT.violations.slice(0, 4).join(' | '));
    });
  } finally {
    process.env.PLAN_READER_ENABLED = '';
    await q('DELETE FROM mathis_library_docs WHERE company_code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await q('DELETE FROM mathis_library_folders WHERE company_code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await q('DELETE FROM mathis_plan_spend WHERE company_code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await q('DELETE FROM mathis_plan_reader WHERE company_code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await q("DELETE FROM users WHERE username LIKE 'rv-%'").catch(() => {});
    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
