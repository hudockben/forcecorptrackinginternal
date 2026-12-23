#!/usr/bin/env node
'use strict';
/**
 * A plan set linked to a job and compared with its bid, against a real
 * Postgres (plan review step 4): the schema; the job picker (GET
 * ?plan_jobs=1); linking and unlinking (POST plan_link, plan_unlink) and
 * who may; the filing rule a linked set keeps (at link, at re-file and at
 * merge, and not at a folder move, which only narrows); the reader cron
 * matching the plan's items to the bid lines (api/lib/plan-match.js through
 * api/lib/plan-queue.js) under the review's limits; GET ?id&compare=1
 * (quantities only, and only for a login whose pages show that job's bid
 * lines); a level 3's corrections (plan_match_set, plan_unmatch), kept over
 * a new match; out of date when the sheets or the bid change; a job no
 * longer listed or a list that could not be read; Mathis's plan_compare
 * tool; and no amount anywhere.
 *
 * Run: node scripts/test-plan-link-sql.js
 *      PG_TEST_URL names the database, which must exist (owned by
 *      fct_test_user) and have "test" in its name; this file applies
 *      auth-schema.sql and neon-schema.sql to it itself, twice, the way every
 *      deploy does. It makes and removes two companies of its own (LKA, LKB).
 *
 * Nothing here reaches a model or the network: the model's client is a
 * stand-in (plan-review's _deps.modelCall), the job lists are stand-ins
 * (./mathis-data/jobs _deps.jobDivision), and ANTHROPIC_API_KEY is removed
 * before anything loads. Every set, sheet, job and word is invented.
 */

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const root = p => path.resolve(__dirname, '..', p);

delete process.env.ANTHROPIC_API_KEY;
delete process.env.PLAN_READER_ENABLED;
process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-plan-link';
process.env.DATABASE_URL = 'postgres://planlink:test@ep-planlink-test.us-east-2.aws.neon.tech/neondb';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 900) : ''}`); }
}
const section = name => console.log(`\n${name}`);

const realNeon = require('@neondatabase/serverless');
const { Pool, Client } = require('pg');
const jwt = require('jsonwebtoken');

const lib     = require(root('api/lib/mathis-library.js'));
const plans   = require(root('api/lib/mathis-plans.js'));
const queue   = require(root('api/lib/plan-queue.js'));
const handler = require(root('api/ai/mathis-library.js'));
const mctx    = require(root('api/lib/mathis-context.js'));
const R       = require(root('api/lib/plan-review.js'));
const jobsData = require(root('api/lib/mathis-data/jobs.js'));
const planTools = require(root('api/lib/mathis-plan-tools.js'));
const tools_  = require(root('api/lib/mathis-tools.js'));
// The turn ledger (sharing): missing on a checkout before it, where only
// the part that needs it fails.
let share = null;
try { share = require(root('api/lib/mathis-share.js')); } catch (err) { console.error(`  (api/lib/mathis-share.js could not be loaded: ${err.message})`); }
// New in this step: on an older checkout these are missing, and every part
// that needs them fails rather than the whole file.
let M = null;
try { M = require(root('api/lib/plan-match.js')); } catch (err) { console.error(`  (api/lib/plan-match.js could not be loaded: ${err.message})`); }
const needM = () => { if (!M) throw new Error('api/lib/plan-match.js is missing'); };

const CO = 'LKA', CO2 = 'LKB';
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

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

// ── The job lists: invented jobs, each with its bid items ────────────────
// Unit costs and change-order amounts are here so that the test can show
// they never come out.
const JOBS = {
  turf: [
    { id: 't-100', 'project-name': 'Sample North Field', 'job-number': 'T-100', contract_value: 412000,
      bidItems: [
        { id: 'b1', cost_code: '100', sub_code: '01', description: 'TOPSOIL AND SEED', unit: 'SY', quantity: 1000, unit_cost: 4.5,
          change_orders: [{ qty_delta: 200, amount: 900 }] },
        { id: 'b2', cost_code: '200', description: 'SILT FENCE', unit: 'LF', quantity: 400, unit_cost: 3 },
        { id: 'b3', cost_code: '300', description: 'SYNTHETIC TURF', unit: 'SF', quantity: 80000, unit_cost: 9.25 },
        { cost_code: '400', description: 'UNDERDRAIN', unit: 'LF', quantity: 300, unit_cost: 22 },
      ] },
    { id: 't-200', 'project-name': 'Sample South Field', 'job-number': 'T-200', bidItems: [] },
  ],
  paving: [
    { id: 'p-300', 'project-name': 'Sample Lot Paving', 'job-number': 'P-300',
      bidItems: [{ id: 'pb1', cost_code: '500', description: 'BASE COURSE', unit: 'TON', quantity: 900, unit_cost: 60 }] },
  ],
  kiewit: [
    { id: 'k-400', 'project-name': 'Sample Pinetree Yard', 'job-number': 'K-400',
      bidItems: [{ id: 'kb1', cost_code: '700', description: 'RIPRAP', unit: 'TON', quantity: 120, unit_cost: 41 }] },
  ],
  mansio: [],
};
const UNREADABLE = new Set();
const LIST_READS = { n: 0 };
const realJobDivision = jobsData._deps.jobDivision;
jobsData._deps.jobDivision = d => (JOBS[d] ? {
  async read(sql, co) {
    LIST_READS.n++;
    if (UNREADABLE.has(d)) throw new Error('the stand-in list could not be read');
    return co === CO ? JSON.parse(JSON.stringify(JOBS[d])) : [];
  },
} : realJobDivision(d));

// ── The model: matches by the first word of each item's name ──────────────
const MODEL = { calls: [], fn: null };
function matchAnswer(text) {
  const items = [...text.matchAll(/^\[I(\d+)\] (?:quantity|specification) — (.+?) — sheet /gm)].map(m => ({ ref: `I${m[1]}`, words: m[2] }));
  const lines = [...text.matchAll(/^\[B(\d+)\] [^—]*— ([A-Z][A-Z ]*)/gm)].map(m => ({ ref: `B${m[1]}`, words: m[2] }));
  return {
    matches: items.map(it => {
      const first = it.words.split(' ')[0];
      const l = lines.find(x => x.words.split(' ').includes(first));
      return { item: it.ref, bid: l ? l.ref : 'none', confidence: l ? 'high' : 'low', reason: l ? 'same work' : 'not in the bid' };
    }),
  };
}
const USAGE = [{ model: 'claude-opus-5-5', input: 8000, output: 900, cacheRead: 0, cacheWrite: 0 }];
R._deps.modelCall = {
  async streamCall(o) {
    MODEL.calls.push(o);
    if (MODEL.fn) return MODEL.fn(o, MODEL.calls.length);
    const text = o.params.messages[0].content[0].text;
    const answer = o.label === 'plan-match' ? matchAnswer(text) : { specs: [], issues: [], trades: [] };
    return { message: { content: [{ type: 'text', text: JSON.stringify(answer) }] }, stopReason: 'end_turn', usage: USAGE, usageComplete: true, ms: 3 };
  },
  mapApiError: err => (err && err.mapped) || { reason: 'failed' },
};
const DEPS = { render: () => ({ async openRenderer() { throw new Error('no browser here'); } }), read: () => { throw new Error('no reading here'); },
  modelCall: () => ({ client: () => ({}) }), launch: () => undefined, random: () => 0.5 };
const sqlRef = { sql: null };
const runQ = (o = {}) => quiet(() => queue.runQueue(sqlRef.sql, { sweep: false, minCallMs: 0, ...o, deps: { ...DEPS, ...(o.deps || {}) } }));

// Every answer the endpoint gave and every digest a tool made, to look for money in.
const ANSWERS = [];
const MONEY_KEY = /(^|_)(cents|tokens?)(_|$)|unit_?cost|budget|amount|price|contract|reserv|spent/i;
function moneyIn(v, at = '') {
  if (typeof v === 'string') return /\$/.test(v) ? [`${at}: ${v.slice(0, 80)}`] : [];
  if (Array.isArray(v)) return v.flatMap((x, i) => moneyIn(x, `${at}[${i}]`));
  if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => (MONEY_KEY.test(k) ? [`${at}.${k}`] : []).concat(moneyIn(x, `${at}.${k}`)));
  return [];
}

// What each sheet of the sample set says (plan-read's record shape).
const RECORDS = {
  1: { sheet_kind: 'plan', title_block: { sheet_number: { value: 'C-101' } },
    stated_quantities: [{ item: 'TOPSOIL', as_written: '1,350 SY', where: { place: 'note 3' } }, { item: 'SILT FENCE', as_written: '± 350 LF' }],
    specs: [{ text: 'TOPSOIL 6 INCH DEPTH, SCREENED', kind: 'material', where: { place: 'note 4' } }],
    notes: [{ label: 'NOTE 9', text: 'UNIT PRICE $5,000 LUMP SUM FOR TOPSOIL.' }] },
  2: { sheet_kind: 'plan', title_block: { sheet_number: { value: 'C-102' } },
    stated_quantities: [{ item: 'SYNTHETIC TURF', as_written: '8,900 SY' }, { item: 'UNDERDRAIN', as_written: '220 LF' }, { item: 'BENCHES', as_written: '4 EA' }] },
  3: { sheet_kind: 'plan', title_block: { sheet_number: { value: 'C-103' } },
    stated_quantities: [{ item: 'TOPSOIL', as_written: '400 SY' }] },
};

// Prices as bid tables and notes write them, with no currency sign: never
// in a comparison, a stored match item or what Mathis is handed.
const PRICED = {
  1: { sheet_kind: 'plan', title_block: { sheet_number: { value: 'C-101' } },
    stated_quantities: [{ item: 'MOBILIZATION', as_written: '1 LS @ 4,500.00' }, { item: 'SILT FENCE', as_written: '350 LF at 3.25/LF' }],
    specs: [{ text: 'TOPSOIL 6 INCH DEPTH, UNIT PRICE 45.00 PER SY', kind: 'material', where: { place: 'note 2' } }] },
};
const PRICES = /4,500|4500|45\.00|3\.25/;

(async () => {
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_planlink_test';
  const dbName = (URL.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  const pool = new Pool({ connectionString: URL, max: 14 });
  const q = (text, values) => pool.query(text, values).then(r => r.rows);

  // Every statement that touches a library or plan table during an endpoint
  // call carries the caller's company, and no other.
  const EXPECT = { company: null, violations: [] };
  // A second tab, played once just before the first statement that matches
  // HOOK.re: what another login changes between a request's read and its write.
  const HOOK = { re: null, fn: null };
  async function hookFor(text) {
    if (!HOOK.fn || !HOOK.re.test(text.replace(/\s+/g, ' ').trim())) return;
    const fn = HOOK.fn;
    HOOK.fn = null;
    await fn();
  }
  function scopeCheck(text, params) {
    if (!/mathis_library_|mathis_plan_/.test(text) || !EXPECT.company) return;
    const t = text.replace(/\s+/g, ' ').trim();
    let ok;
    if (/^INSERT INTO mathis_library_chunks|^INSERT INTO mathis_plan_merge_chunks|^INSERT INTO mathis_plan_reviews|^INSERT INTO mathis_plan_matches/.test(t)) {
      ok = params.includes(EXPECT.company);
    } else {
      const hits = [...t.matchAll(/company_code\s*=\s*\$(\d+)/g)].map(m => params[Number(m[1]) - 1]);
      ok = hits.length > 0 && hits.every(x => x === EXPECT.company);
    }
    if (!ok) EXPECT.violations.push(t.slice(0, 160));
  }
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
        for (const x of batch.queries) { scopeCheck(x.query, x.params || []); await hookFor(x.query); results.push(neonRows(await tx.query({ text: x.query, values: x.params, ...RAW }))); }
        await tx.query('COMMIT');
        return new Response(JSON.stringify({ results }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      } catch (e) {
        await tx.query('ROLLBACK').catch(() => {});
        return new Response(JSON.stringify({ message: e.message, code: e.code }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      } finally { await tx.end().catch(() => {}); }
    }
    const { query, params } = batch;
    scopeCheck(query, params || []);
    await hookFor(query);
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
  const act = (who, action, extra = {}) => call({ method: 'POST', token: who.token, body: { action, ...extra } });
  const patch = (who, id, body) => call({ method: 'PATCH', token: who.token, query: { id: String(id) }, body });
  const getCompare = (who, id) => call({ token: who.token, query: { id: String(id), compare: '1' } });
  const getJobs = (who, division) => call({ token: who.token, query: { plan_jobs: '1', division } });
  const show = r => `${r.statusCode} ${JSON.stringify(r.body).slice(0, 500)}`;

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
      const cols = t => q('SELECT column_name FROM information_schema.columns WHERE table_name = $1', [t]).then(r => r.map(x => x.column_name));
      const mc = await cols('mathis_plan_matches');
      const want = ['doc_id', 'company_code', 'job_division', 'job_id', 'sheet_id', 'item_key', 'item_text', 'bid_item_id', 'cost_code', 'sub_code', 'how', 'confidence', 'reason'];
      assert('mathis_plan_matches has its columns, and no money column', want.every(c => mc.includes(c)) && !mc.some(c => /cents|cost_?$|amount|price|tokens/.test(c) && c !== 'cost_code'),
        mc.join());
      const rc = await cols('mathis_plan_reviews');
      assert('mathis_plan_reviews names the job a match is for', rc.includes('job_division') && rc.includes('job_id'), rc.join());
      const idx = (await q("SELECT indexname FROM pg_indexes WHERE tablename = 'mathis_plan_matches'")).map(r => r.indexname);
      assert('one match per set, job, sheet and item (unique)', idx.includes('idx_mathis_plan_matches_one'), idx.join());
    });

    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]);
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Link A', '{turf,paving,kiewit}'), ($2, 'Link B', '{turf,paving}')", [CO, CO2]);
    await q("DELETE FROM users WHERE username LIKE 'lk-%'");
    const mkUser = async (company, username, divisionRoles, role = 'level1') => {
      const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
        VALUES ($1, $2, 'x', $3, $4, FALSE) RETURNING id`, [username, company, role, divisionRoles ? JSON.stringify(divisionRoles) : null]);
      const id = Number(r[0].id);
      const payload = { userId: id, username, companyCode: company };
      return { id, token: jwt.sign(payload, process.env.JWT_SECRET), authz: mctx.authzFrom({ ...payload, role, divisionRoles, isPlatformAdmin: false }) };
    };
    const U = {
      sales:   await mkUser(CO, 'lk-sales', { turf: 'sales' }),
      l1:      await mkUser(CO, 'lk-l1', { turf: 'level1' }),
      l2:      await mkUser(CO, 'lk-l2', { turf: 'level2' }, 'level2'),
      l3:      await mkUser(CO, 'lk-l3', { turf: 'level3' }, 'level3'),
      paving1: await mkUser(CO, 'lk-paving1', { paving: 'level1' }),
      kiewit1: await mkUser(CO, 'lk-kiewit1', { kiewit: 'level1' }),
      dual:    await mkUser(CO, 'lk-dual', { turf: 'level3', paving: 'level1' }, 'level3'),
      seer:    await mkUser(CO, 'lk-seer', { turf: 'level3', paving: 'sales' }, 'level3'),
      ksales:  await mkUser(CO, 'lk-ksales', { turf: 'level3', kiewit: 'level1' }, 'level3'),
      admin:   await mkUser(CO, 'lk-admin', { turf: 'admin', paving: 'admin' }, 'admin'),
      other:   await mkUser(CO2, 'lk-other', { turf: 'admin', paving: 'admin' }, 'admin'),
    };

    let made = 0;
    async function mkSet({ co = CO, owner = U.l3, visibility = 'division', division = 'turf', minLevel = 'basic', title, n = 3, split = null, seqFrom = 1 } = {}) {
      const t = title || `Sample Field Plans ${++made}`;
      const d = (await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
          content_type, kind, size_bytes, part_count, status, pages)
        VALUES ($1, $2, 'Owner', $3, $4, $5, $6, $6, $7, 'plans', 1000, 0, 'ready', $8) RETURNING id`,
      [co, owner.id, visibility, visibility === 'division' ? division : null, minLevel, t, lib.PLAN_CONTENT_TYPE, n]))[0];
      const docId = Number(d.id);
      await q(`INSERT INTO mathis_plan_sets (doc_id, company_code, stage, sheet_count, total_bytes, chunk_layout, split_from, split_index, split_filing)
        VALUES ($1, $2, 'ready', $3, 1000, 2, $4, $5, $6)`,
      [docId, co, n, split ? split.from : null, split ? split.index : null,
        split ? JSON.stringify({ visibility, division: visibility === 'division' ? division : null, minLevel, folderId: null }) : null]);
      const rows = [];
      for (let i = seqFrom; i < seqFrom + n; i++) {
        const bytes = Buffer.from(`%PDF-1.7 stand-in sheet ${docId}-${i}`);
        const text = `GENERAL NOTES SHEET ${i}. REMOVE EXISTING TURF.`;
        const r = (await q(`INSERT INTO mathis_plan_sheets (doc_id, company_code, seq, source_name, size_bytes, sha256, part_count,
            width_pt, height_pt, rotation, text_words, text_layer, scan, sheet_number, sheet_title, project_title, status)
          VALUES ($1, $2, $3, $4, $5, $6, 1, 2592, 1728, 0, 40, $7, FALSE, $8, $9, $10, 'stored') RETURNING id`,
        [docId, co, i, `sheet-${i}.pdf`, bytes.length, sha256(bytes), text, `C-${100 + i}`, `SHEET ${i} PLAN`, t]))[0];
        rows.push({ id: Number(r.id), seq: i, sheet_number: `C-${100 + i}`, sheet_title: `SHEET ${i} PLAN`, text_layer: text, scan: false,
          problem: null, text_cut: false, source_name: `sheet-${i}.pdf`, project_title: t, record: null });
      }
      const chunks = plans._test.chunksFor(t, rows);
      for (const c of chunks) {
        await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, $4, $5)', [docId, co, c.chunkNo, c.page, c.body]);
      }
      return { id: docId, title: t, sheets: rows };
    }
    // A sheet's record landed, as the reader lands one.
    const land = (set, seq, record, co = CO) => quiet(() => plans.landRecord(sql, co, {
      sheetId: set.sheets.find(x => x.seq === seq).id, statuses: ['stored', 'read'], record, version: 1, mode: 'whole', density: 300 }));
    const readAll = async (set, recs = RECORDS) => { for (const sh of set.sheets) if (recs[sh.seq]) await land(set, sh.seq, recs[sh.seq]); };
    const readerRow = (co, enabled, cap = 100000) => q(`INSERT INTO mathis_plan_reader (company_code, enabled, daily_cap_cents) VALUES ($1, $2, $3)
      ON CONFLICT (company_code) DO UPDATE SET enabled = EXCLUDED.enabled, daily_cap_cents = EXCLUDED.daily_cap_cents`, [co, enabled, cap]);
    const linkRow = async id => (await q('SELECT job_division, job_id FROM mathis_plan_sets WHERE doc_id = $1', [id]))[0];
    const matchRow = async id => (await q("SELECT * FROM mathis_plan_reviews WHERE doc_id = $1 AND kind = 'match'", [id]))[0] || null;
    const matches = id => q('SELECT * FROM mathis_plan_matches WHERE doc_id = $1 ORDER BY sheet_id, id', [id]);
    const turfJob = { division: 'turf', id: 't-100' };
    // Room under a set's own limit, so that a match is not held back by it.
    const roomy = id => q('UPDATE mathis_plan_sets SET cap_cents = 100000 WHERE doc_id = $1', [id]);

    process.env.PLAN_READER_ENABLED = '1';
    await readerRow(CO, true);
    await readerRow(CO2, true);

    // ── The picker ──────────────────────────────────────────────────────
    await part('The job picker: the jobs this login may link to, by name and number only', async () => {
      const r = await getJobs(U.l1, 'turf');
      assert('a turf level 1: the two listed turf jobs, each with id, name and number only',
        r.statusCode === 200 && r.body.jobs.length === 2 && JSON.stringify(r.body.jobs[0]) === JSON.stringify({ id: 't-100', name: 'Sample North Field', number: 'T-100' }),
        show(r));
      assert('…no bid item, no contract value, no other field', !/bidItems|contract|412000|unit_cost/.test(JSON.stringify(r.body)));
      const sales = await getJobs(U.sales, 'turf');
      assert('turf sales: 403 (a set is never filed for sales, so never linked by it)', sales.statusCode === 403 && sales.body.error === plans.LINK_NEEDS, show(sales));
      const pv = await getJobs(U.l1, 'paving');
      assert('a turf-only login asking for paving jobs: 403', pv.statusCode === 403, show(pv));
      const bad = await getJobs(U.admin, 'quarry');
      assert('a division with no jobs to link (quarry): 400', bad.statusCode === 400, show(bad));
      UNREADABLE.add('turf');
      const un = await getJobs(U.l1, 'turf');
      UNREADABLE.delete('turf');
      assert('a list that could not be read: said, never an empty list', un.statusCode === 200 && un.body.unreadable === true && !('jobs' in un.body), show(un));
      const other = await getJobs(U.other, 'turf');
      assert('another company\'s login: its own (empty) list, never ours', other.statusCode === 200 && other.body.jobs.length === 0, show(other));
    });

    // ── Linking ─────────────────────────────────────────────────────────
    let A;
    await part('Linking: who may change the set, at level 1 or above in the job\'s division; nothing paid unless a level 3 links', async () => {
      needM();
      A = await mkSet({ title: 'Sample North Field Plans' });
      await readAll(A);
      const s1 = await act(U.sales, 'plan_link', { id: A.id, job: turfJob });
      assert('turf sales: the set is not there for them (404)', s1.statusCode === 404, show(s1));
      const p1 = await act(U.paving1, 'plan_link', { id: A.id, job: turfJob });
      assert('a paving login: the set is not there for them either (404)', p1.statusCode === 404, show(p1));
      const l1 = await act(U.l1, 'plan_link', { id: A.id, job: turfJob });
      assert('a turf level 1 reads it but cannot change another\'s set: 403', l1.statusCode === 403, show(l1));
      const none = await act(U.l3, 'plan_link', { id: A.id, job: { division: 'turf', id: 't-999' } });
      assert('a job that is not listed: 404, nothing linked', none.statusCode === 404 && none.body.error === plans.NO_JOB && (await linkRow(A.id)).job_id === null, show(none));
      UNREADABLE.add('turf');
      const un = await act(U.l3, 'plan_link', { id: A.id, job: turfJob });
      UNREADABLE.delete('turf');
      assert('the list could not be read: 503, nothing linked', un.statusCode === 503 && (await linkRow(A.id)).job_id === null, show(un));
      const bad = await act(U.l3, 'plan_link', { id: A.id, job: { division: 'quarry', id: 'q1' } });
      assert('a division with no jobs: 400', bad.statusCode === 400, show(bad));
      const pv = await act(U.l3, 'plan_link', { id: A.id, job: { division: 'paving', id: 'p-300' } });
      assert('a turf level 3 linking to a paving job: 403 (no level there)', pv.statusCode === 403 && pv.body.error === plans.LINK_NEEDS, show(pv));
      await q('UPDATE mathis_plan_sets SET cap_cents = 0 WHERE doc_id = $1', [A.id]);
      MODEL.calls = [];
      const ok = await act(U.l3, 'plan_link', { id: A.id, job: turfJob });
      assert('the level 3 who owns it: linked, the job named, the match armed', ok.statusCode === 200 && ok.body.linked.name === 'Sample North Field' && ok.body.matching === true
        && JSON.stringify(await linkRow(A.id)) === JSON.stringify({ job_division: 'turf', job_id: 't-100' }), show(ok));
      const mr = await matchRow(A.id);
      assert('…a match row waiting for that job, armed by them, and no call made yet', mr && mr.status === 'waiting' && mr.job_division === 'turf' && mr.job_id === 't-100'
        && Number(mr.armed_by) === U.l3.id && MODEL.calls.length === 0, JSON.stringify(mr));
      const again = await act(U.l3, 'plan_link', { id: A.id, job: turfJob });
      assert('linked again to the same job: ok, nothing armed again', again.statusCode === 200 && again.body.matching === false, show(again));
      const set = await q('SELECT cap_cents FROM mathis_plan_sets WHERE doc_id = $1', [A.id]);
      assert('arming on a link adds no room under the set\'s cap', Number(set[0].cap_cents) === 0, JSON.stringify(set));
    });

    await part('The match armed on a link waits at the set\'s limit until a level 3 asks; then the cron matches', async () => {
      needM();
      MODEL.calls = [];
      await runQ();
      const mr = await matchRow(A.id);
      assert('no room under the cap: no call, the match waits at the set\'s limit', MODEL.calls.length === 0 && mr.status === 'waiting' && mr.wait_reason === 'set_limit', JSON.stringify(mr));
      const c1 = await getCompare(U.l3, A.id);
      assert('the comparison says why, and offers the level 3 the button', c1.statusCode === 200 && c1.body.compare.match.state === 'waiting'
        && c1.body.compare.match.waitReason === M.WAIT.set_limit && c1.body.compare.match.canStart === true, show(c1));
      const lo = [await getCompare(U.l1, A.id), await getCompare(U.l2, A.id)].map(x => x.body && x.body.compare && x.body.compare.match);
      assert('…a level 1 and a level 2 see why it waits, and are offered no button (pressing it would be refused)',
        lo.every(m => m && m.state === 'waiting' && m.waitReason === M.WAIT.set_limit && m.canStart === false), JSON.stringify(lo));
      const l2 = await act(U.l2, 'plan_match', { id: A.id });
      assert('a level 2 cannot start it: 403 in the match\'s words', l2.statusCode === 403 && l2.body.error === M.MATCH_NEEDS, show(l2));
      const go = await act(U.l3, 'plan_match', { id: A.id });
      assert('"Match to bid" from the level 3: queued, room made under the cap', go.statusCode === 200 && go.body.queued === true
        && Number((await q('SELECT cap_cents FROM mathis_plan_sets WHERE doc_id = $1', [A.id]))[0].cap_cents) > 0, show(go));
      const twice = await act(U.l3, 'plan_match', { id: A.id });
      assert('…pressed again while it waits: nothing more', twice.statusCode === 200 && twice.body.queued === false, show(twice));
      const out = await runQ();
      const after = await matchRow(A.id);
      assert('the cron: one call, the match ready, counted', MODEL.calls.length === 1 && after.status === 'ready' && out.matches === 1, `${MODEL.calls.length} ${after.status} ${JSON.stringify(out)}`);
      const sent = MODEL.calls[0].params.messages[0].content[0].text;
      assert('the call carried words and units only: no quantity as written, no bid quantity, no price',
        !/1,350|\b350\b|8,900|\b220\b|1000|1200|80000|\$|4\.5|9\.25|5,000/.test(sent) && /unit SY/.test(sent) && /TOPSOIL/.test(sent),
        (sent.match(/.{0,40}(1,350|350|8,900|220|1000|1200|80000|\$|4\.5|9\.25|5,000).{0,40}/) || [''])[0]);
      const rows = await matches(A.id);
      assert('every plan item stored for this set and job, the model\'s', rows.length === 7 && rows.every(r => r.how === 'model' && r.job_id === 't-100'),
        JSON.stringify(rows.map(r => [r.sheet_id, r.item_text, r.bid_item_id, r.cost_code])));
      assert('…the underdrain (a bid item with no id) by its codes; the benches to none',
        rows.some(r => r.item_text === 'UNDERDRAIN' && r.bid_item_id === null && r.cost_code === '400')
          && rows.some(r => r.item_text === 'BENCHES' && r.bid_item_id === null && r.cost_code === null), JSON.stringify(rows.map(r => [r.item_text, r.bid_item_id, r.cost_code])));
      const spent = await q('SELECT spent_cents, reserved_cents FROM mathis_plan_sets WHERE doc_id = $1', [A.id]);
      assert('what it cost settled on the set (for the records), nothing left held', Number(spent[0].spent_cents) > 0 && Number(spent[0].reserved_cents) === 0, JSON.stringify(spent));
    });

    // ── The comparison ──────────────────────────────────────────────────
    await part('The comparison: quantities only, every bid line, the plan beside it, never added up', async () => {
      needM();
      const r = await getCompare(U.l1, A.id);
      const c = r.body && r.body.compare;
      assert('a turf level 1: 200, linked, the job named, its bid shown', r.statusCode === 200 && c.linkState === 'linked' && c.bid === true
        && c.link.name === 'Sample North Field' && c.link.number === 'T-100' && c.link.divisionName === 'Turf Management', show(r));
      const row = d => c.rows.find(x => x.description === d) || {};
      assert('every bid line, in the bid\'s order, codes and units as the bid has them', c.rows.map(x => x.description).join() === 'TOPSOIL AND SEED,SILT FENCE,SYNTHETIC TURF,UNDERDRAIN'
        && row('TOPSOIL AND SEED').costCode === '100' && row('TOPSOIL AND SEED').subCode === '01' && row('UNDERDRAIN').unit === 'LF', JSON.stringify(c.rows.map(x => x.description)));
      assert('the bid quantity counts change orders (1,000 + 200), its parts beside it', row('TOPSOIL AND SEED').bidQuantity === 1200
        && row('TOPSOIL AND SEED').originalQuantity === 1000 && row('TOPSOIL AND SEED').changeOrderQuantity === 200, JSON.stringify(row('TOPSOIL AND SEED')));
      const top = row('TOPSOIL AND SEED');
      assert('topsoil: stated on two sheets (C-101 and C-103), each as written; "check", never added up',
        top.statements.length === 2 && top.statements.map(x => x.sheet).join() === 'C-101,C-103' && top.statements.map(x => x.asWritten).join() === '1,350 SY,400 SY'
          && top.check === true && top.difference === null, JSON.stringify(top));
      assert('…its specification beside it, with its sheet and place', top.specs.length === 1 && top.specs[0].sheet === 'C-101' && top.specs[0].place === 'note 4', JSON.stringify(top.specs));
      assert('silt fence: one statement in the bid\'s unit: the difference (350 − 400 = −50, −12.5%)', row('SILT FENCE').difference === -50 && row('SILT FENCE').percent === -12.5,
        JSON.stringify(row('SILT FENCE')));
      assert('synthetic turf: the plan in SY, the bid in SF: "check", nothing converted', row('SYNTHETIC TURF').check === true && row('SYNTHETIC TURF').difference === null,
        JSON.stringify(row('SYNTHETIC TURF')));
      assert('underdrain (no bid item id): 220 against 300 LF, −80', row('UNDERDRAIN').difference === -80, JSON.stringify(row('UNDERDRAIN')));
      assert('on the plans, not in the bid: the benches (C-102)', c.notInBid.length === 1 && c.notInBid[0].item === 'BENCHES' && c.notInBid[0].sheet === 'C-102', JSON.stringify(c.notInBid));
      assert('scope by cost code: 100, 200, 300 and 400, each with its matched items', c.scope.map(x => x.costCode).join() === '100,200,300,400'
        && c.scope[0].lines[0].items.length === 3, JSON.stringify(c.scope));
      assert('no unit cost, budget, contract value or amount anywhere in it; no "$"', moneyIn(c).length === 0 && !/4\.5|9\.25|412000|5,000/.test(JSON.stringify(c)),
        moneyIn(c).join());
      for (const who of ['l2', 'l3', 'admin']) {
        const x = await getCompare(U[who], A.id);
        assert(`turf ${who}: the same rows`, x.statusCode === 200 && JSON.stringify(x.body.compare.rows) === JSON.stringify(c.rows), show(x));
      }
      const s = await getCompare(U.sales, A.id);
      const o = await getCompare(U.other, A.id);
      const missing = await getCompare(U.l1, 999999999);
      assert('sales and another company: as a set that does not exist', s.statusCode === 404 && o.statusCode === 404 && missing.statusCode === 404
        && JSON.stringify(o.body) === JSON.stringify(missing.body), `${show(s)} ${show(o)}`);
      const l3 = await getCompare(U.l3, A.id);
      assert('the match: ready, current; nothing to start for anyone; a level 3 may correct it, a level 1 may not', l3.body.compare.match.state === 'ready'
        && l3.body.compare.match.stale === false && l3.body.compare.match.canStart === false && c.match.canStart === false
        && l3.body.compare.match.canCorrect === true && c.match.canCorrect === false, JSON.stringify([l3.body.compare.match, c.match]));
      const up = await act(U.l3, 'plan_match', { id: A.id });
      assert('"Match again" while it is up to date: 409', up.statusCode === 409 && up.body.error === M.UP_TO_DATE, show(up));
    });

    await part('A login that sees the job but not its bid lines: the job named, nothing of the bid', async () => {
      needM();
      // A private set of a login at turf level 3 and paving sales, linked
      // to a paving job when it was paving level 1.
      const P = await mkSet({ owner: U.seer, visibility: 'private', title: 'Sample Lot Plans', n: 1 });
      await readAll(P, { 1: RECORDS[1] });
      await q("UPDATE mathis_plan_sets SET job_division = 'paving', job_id = 'p-300' WHERE doc_id = $1", [P.id]);
      const r = await getCompare(U.seer, P.id);
      const c = r.body && r.body.compare;
      assert('paving sales: the job named (sales sees job identity), the plain sentence, and no bid, rows, codes or matches',
        r.statusCode === 200 && c.link && c.link.name === 'Sample Lot Paving' && c.bid === false && c.note === M.NO_BID_LINES && c.rows.length === 0
          && c.scope.length === 0 && c.notInBid.length === 0 && c.match === null && !/BASE COURSE|500|TON/.test(JSON.stringify(c)), show(r));
      const m = await act(U.seer, 'plan_match', { id: P.id });
      assert('…and "Match to bid" refused (403)', m.statusCode === 403 && m.body.error === M.NO_BID_LINES, show(m));
      const t = await quiet(() => planTools.run({ sql, companyCode: CO, authz: U.seer.authz }, 'plan_compare', { set: P.id }));
      assert('Mathis\'s plan_compare for them: the same sentence, nothing of the bid', t.digest && t.digest.compare.bid === false
        && !/BASE COURSE/.test(JSON.stringify(t)), JSON.stringify(t).slice(0, 300));
    });

    await part('A link to a job this login cannot see: never mentioned, never changed by them', async () => {
      needM();
      const H = await mkSet({ owner: U.dual, visibility: 'private', title: 'Sample Private Plans', n: 1 });
      const lk = await act(U.dual, 'plan_link', { id: H.id, job: { division: 'paving', id: 'p-300' } });
      assert('(its owner, turf 3 and paving 1, links it to the paving job)', lk.statusCode === 200, show(lk));
      await q("UPDATE users SET division_roles = '{\"turf\":\"level3\"}' WHERE id = $1", [U.dual.id]);
      const jp = await getJobs(U.dual, 'paving');
      assert('(their paving access taken away: the paving picker is 403 for them now)', jp.statusCode === 403, show(jp));
      const c = await getCompare(U.dual, H.id);
      assert('the comparison: no link, no job, not linkable (it is linked where they cannot see)', c.statusCode === 200 && c.body.compare.link === null
        && c.body.compare.linkState === 'none' && c.body.compare.canLink === false && !/Sample Lot|p-300|paving/.test(JSON.stringify(c.body)), show(c));
      const re = await act(U.dual, 'plan_link', { id: H.id, job: turfJob });
      assert('linking it to a turf job instead: 403, the link left as it is', re.statusCode === 403 && re.body.error === plans.LINK_HIDDEN
        && (await linkRow(H.id)).job_id === 'p-300', show(re));
      const un = await act(U.dual, 'plan_unlink', { id: H.id });
      assert('taking the link off (their own set): allowed, it reveals nothing', un.statusCode === 200 && (await linkRow(H.id)).job_id === null && !/p-300|Sample Lot/.test(JSON.stringify(un.body)),
        show(un));
    });

    await part('A sales setting outside Turf and Paving counts as no access: a Kiewit link is neither shown nor named', async () => {
      needM();
      const K = await mkSet({ owner: U.ksales, visibility: 'private', title: 'Sample Yard Plans', n: 1 });
      const lk = await act(U.ksales, 'plan_link', { id: K.id, job: { division: 'kiewit', id: 'k-400' } });
      const seen = await getCompare(U.ksales, K.id);
      assert('(its owner, turf 3 and Kiewit 1, links it to the Kiewit job, and sees it named)', lk.statusCode === 200 && seen.body.compare.link
        && seen.body.compare.link.name === 'Sample Pinetree Yard', `${show(lk)} ${show(seen)}`);
      await q("UPDATE users SET division_roles = '{\"turf\":\"level3\",\"kiewit\":\"sales\"}' WHERE id = $1", [U.ksales.id]);
      const ks = { ...U.ksales, authz: mctx.authzFrom({ userId: U.ksales.id, username: 'lk-ksales', companyCode: CO, role: 'level3',
        divisionRoles: { turf: 'level3', kiewit: 'sales' }, isPlatformAdmin: false }) };
      const c = await getCompare(ks, K.id);
      assert('set to sales in Kiewit: the comparison has no link, no job name or number, nothing of its bid', c.statusCode === 200 && c.body.compare.link === null
        && c.body.compare.linkState === 'none' && !/Sample Pinetree|K-400|k-400|RIPRAP|kiewit|Kiewit/.test(JSON.stringify(c.body)), show(c));
      const jp = await getJobs(ks, 'kiewit');
      assert('…the Kiewit picker: 403', jp.statusCode === 403, show(jp));
      const t = await quiet(() => planTools.run({ sql, companyCode: CO, authz: ks.authz }, 'plan_compare', { set: K.id }));
      assert('…Mathis\'s plan_compare for them: no job named either', t.digest && t.digest.compare.link === null && !/Sample Pinetree|K-400|RIPRAP/.test(JSON.stringify(t)),
        JSON.stringify(t).slice(0, 300));
      const re = await patch(ks, K.id, { visibility: 'division', division: 'turf', minLevel: 'basic' });
      assert('…re-filing it to Turf: refused (409) in words that never name the division it is linked in', re.statusCode === 409 && re.body.error === plans.FILED_HIDDEN
        && !/Kiewit|Pinetree|kiewit/.test(JSON.stringify(re.body)), show(re));
      const un = await act(ks, 'plan_unlink', { id: K.id });
      const re2 = await patch(ks, K.id, { visibility: 'division', division: 'turf', minLevel: 'basic' });
      assert('…once they unlink it (their own set): filed to Turf', un.statusCode === 200 && re2.statusCode === 200 && (await linkRow(K.id)).job_id === null, `${show(un)} ${show(re2)}`);
    });

    // ── The filing rule ─────────────────────────────────────────────────
    await part('The filing rule a linked set keeps: at re-file; never at a folder move, which only narrows', async () => {
      needM();
      const realProblem = plans.planFilingProblem;
      const realRefusal = plans.filingRefusal;
      const SPY = { n: 0 };
      plans.filingRefusal = (...a) => { SPY.n++; return realRefusal(...a); };
      try {
        const want = 'This plan set is linked to a Turf Management job. Unlink it first or file it to Turf Management.';
        const pv = await patch(U.admin, A.id, { visibility: 'division', division: 'paving', minLevel: 'basic' });
        assert('re-filed to paving: 409, in plain words', pv.statusCode === 409 && pv.body.error === want, show(pv));
        const co = await patch(U.admin, A.id, { visibility: 'company', minLevel: 'basic' });
        assert('re-filed to the whole company: 409', co.statusCode === 409 && co.body.error === want, show(co));
        const full = await patch(U.l3, A.id, { visibility: 'division', division: 'turf', minLevel: 'full' });
        assert('re-filed to turf level 3: allowed', full.statusCode === 200 && full.body.document.minLevel === 'full', show(full));
        const back = await patch(U.l3, A.id, { minLevel: 'basic' });
        assert('…and back to turf level 1: allowed', back.statusCode === 200 && back.body.document.minLevel === 'basic', show(back));
        const before = SPY.n;
        assert('(the rule was asked at each re-file)', before >= 4, String(before));
        const f = await act(U.l3, 'folder_create', { name: 'Sample Bid Sets', parentId: null, visibility: 'division', division: 'turf', minLevel: 'full' });
        assert('(a turf level 3 folder made)', f.statusCode === 201, show(f));
        const mv = await patch(U.l3, A.id, { folderId: f.body.folder.id });
        assert('moved into the folder: allowed, the rule never asked (a move only narrows who reads it), the link kept',
          mv.statusCode === 200 && SPY.n === before && (await linkRow(A.id)).job_id === 't-100', `${show(mv)} asked ${SPY.n - before}`);
        const row = (await q('SELECT visibility, division, min_level FROM mathis_library_docs WHERE id = $1', [A.id]))[0];
        assert('…and the set\'s own filing is still one the rule allows', realProblem(row, turfJob) === null, JSON.stringify(row));
        const out = await patch(U.l3, A.id, { folderId: null });
        assert('(moved back out)', out.statusCode === 200, show(out));
        const priv = await patch(U.l3, A.id, { visibility: 'private' });
        assert('made private by its owner: allowed (a private set may keep its link)', priv.statusCode === 200, show(priv));
        const turf = await patch(U.l3, A.id, { visibility: 'division', division: 'turf', minLevel: 'basic' });
        assert('…and filed back to turf level 1', turf.statusCode === 200, show(turf));
      } finally { plans.filingRefusal = realRefusal; }
      const wrong = await mkSet({ division: 'paving', owner: U.admin, title: 'Sample Paving Filed Plans', n: 1 });
      const lk = await act(U.admin, 'plan_link', { id: wrong.id, job: turfJob });
      assert('at link: a set filed to paving cannot be linked to a turf job (409)', lk.statusCode === 409 && /File it to Turf Management first/.test(lk.body.error), show(lk));
      const cw = await mkSet({ visibility: 'company', owner: U.admin, title: 'Sample Company Plans', n: 1 });
      const lk2 = await act(U.admin, 'plan_link', { id: cw.id, job: turfJob });
      assert('…nor one filed to the whole company', lk2.statusCode === 409, show(lk2));
      const pr = await mkSet({ visibility: 'private', owner: U.l1, title: 'Sample Own Plans', n: 1 });
      const lk3 = await act(U.l1, 'plan_link', { id: pr.id, job: turfJob });
      assert('a private set, by its turf level 1 owner: linked, and nothing armed (a level 1 starts nothing paid)', lk3.statusCode === 200 && lk3.body.matching === false
        && !(await matchRow(pr.id)), show(lk3));
      const pc = await getCompare(U.l1, pr.id);
      assert('…its comparison: not matched yet, and no "Match to bid" for the level 1', pc.statusCode === 200 && pc.body.compare.match.state === 'none'
        && pc.body.compare.match.canStart === false, show(pc));
    });

    await part('Two tabs at once: a link made while the set is re-filed, or a re-file while it is linked, writes nothing', async () => {
      needM();
      const R = await mkSet({ owner: U.admin, visibility: 'private', title: 'Sample Raced Refile Plans', n: 1 });
      HOOK.re = /^UPDATE mathis_library_docs d SET/;
      HOOK.fn = () => q("UPDATE mathis_plan_sets SET job_division = 'turf', job_id = 't-100' WHERE doc_id = $1", [R.id]);
      const re = await patch(U.admin, R.id, { visibility: 'division', division: 'paving', minLevel: 'basic' });
      HOOK.fn = null;
      const rr = (await q('SELECT visibility, division FROM mathis_library_docs WHERE id = $1', [R.id]))[0];
      assert('re-filed to Paving while another tab links it to a Turf job: 409, still private (never filed where its job\'s plans can\'t be)',
        re.statusCode === 409 && rr.visibility === 'private' && rr.division === null, `${show(re)} ${JSON.stringify(rr)}`);
      const W = await mkSet({ owner: U.admin, visibility: 'private', title: 'Sample Raced Link Plans', n: 1 });
      HOOK.re = /^UPDATE mathis_plan_sets ps SET job_division/;
      HOOK.fn = () => q("UPDATE mathis_library_docs SET visibility = 'division', division = 'paving', min_level = 'basic' WHERE id = $1", [W.id]);
      const lk = await act(U.admin, 'plan_link', { id: W.id, job: turfJob });
      HOOK.fn = null;
      assert('linked to a Turf job while another tab re-files it to Paving: 409, not linked', lk.statusCode === 409 && (await linkRow(W.id)).job_id === null, show(lk));
    });

    await part('Merging split sets back: only when every part has the same link', async () => {
      needM();
      const from = 900000 + Math.floor(Math.random() * 99999);
      const a = await mkSet({ owner: U.admin, title: 'Sample Split Plans A', n: 1, split: { from, index: 0 } });
      const b = await mkSet({ owner: U.admin, title: 'Sample Split Plans B', n: 1, split: { from, index: 1 }, seqFrom: 2 });
      await act(U.admin, 'plan_link', { id: a.id, job: turfJob });
      const m1 = await act(U.admin, 'plan_merge', { id: a.id });
      assert('one linked, one not: 409, in plain words', m1.statusCode === 409 && m1.body.error === plans.MERGE_LINKS, show(m1));
      await act(U.admin, 'plan_link', { id: b.id, job: { division: 'turf', id: 't-200' } });
      const m2 = await act(U.admin, 'plan_merge', { id: a.id });
      assert('linked to two different jobs: 409', m2.statusCode === 409 && m2.body.error === plans.MERGE_LINKS, show(m2));
      await act(U.admin, 'plan_link', { id: b.id, job: turfJob });
      const m3 = await act(U.admin, 'plan_merge', { id: a.id });
      assert('the same job: merged, and the merged set keeps the link', m3.statusCode === 200 && (await linkRow(a.id)).job_id === 't-100'
        && !(await q('SELECT 1 FROM mathis_library_docs WHERE id = $1', [b.id])).length, show(m3));
    });

    // ── Corrections ─────────────────────────────────────────────────────
    await part('Corrections: a level 3 changes one item\'s match; a new match never overwrites it', async () => {
      needM();
      const c0 = (await getCompare(U.l3, A.id)).body.compare;
      const bench = c0.notInBid[0];
      const l1 = await act(U.l1, 'plan_match_set', { id: A.id, sheet: bench.seq, item: bench.key, bidItem: { id: 'b2' } });
      assert('a level 1: 403 in plain words', l1.statusCode === 403 && l1.body.error === M.CORRECT_NEEDS, show(l1));
      const badItem = await act(U.l3, 'plan_match_set', { id: A.id, sheet: 1, item: bench.key, bidItem: { id: 'b2' } });
      assert('an item that is not on that sheet: 400', badItem.statusCode === 400 && badItem.body.error === M.NOT_ON_SHEET, show(badItem));
      const badLine = await act(U.l3, 'plan_match_set', { id: A.id, sheet: bench.seq, item: bench.key, bidItem: { id: 'pb1' } });
      assert('a bid item of another job: 400', badLine.statusCode === 400 && badLine.body.error === M.NOT_A_BID_ITEM, show(badLine));
      const ok = await act(U.l3, 'plan_match_set', { id: A.id, sheet: bench.seq, item: bench.key, bidItem: { id: 'b2' } });
      const twice = await act(U.l3, 'plan_match_set', { id: A.id, sheet: bench.seq, item: bench.key, bidItem: { id: 'b2' } });
      const stored = (await matches(A.id)).filter(r => r.item_key === bench.key);
      assert('the benches put on the silt fence line by hand: stored once, as the person\'s', ok.statusCode === 200 && twice.statusCode === 200 && stored.length === 1
        && stored[0].how === 'person' && stored[0].bid_item_id === 'b2', JSON.stringify(stored));
      const c1 = (await getCompare(U.l1, A.id)).body.compare;
      const silt = c1.rows.find(x => x.description === 'SILT FENCE');
      assert('the comparison: silt fence now has two statements, so "check"; the benches marked as set by hand', silt.statements.length === 2 && silt.check === true
        && silt.statements.some(x => x.item === 'BENCHES' && x.how === 'person') && c1.notInBid.length === 0, JSON.stringify(silt));
      const byCodes = await act(U.l3, 'plan_match_set', { id: A.id, sheet: bench.seq, item: bench.key, bidItem: { costCode: '400', subCode: null } });
      assert('a bid item with no id is named by its codes', byCodes.statusCode === 200 && (await matches(A.id)).find(r => r.item_key === bench.key).cost_code === '400', show(byCodes));
      const un = await act(U.l3, 'plan_unmatch', { id: A.id, sheet: bench.seq, item: bench.key });
      const c2 = (await getCompare(U.l1, A.id)).body.compare;
      assert('"Not in the bid": back on that list, as the person\'s', un.statusCode === 200 && c2.notInBid.length === 1 && c2.notInBid[0].how === 'person', JSON.stringify(c2.notInBid));
      // The bid's words change: the match is out of date, a new one is made,
      // and the person's answer stays.
      JOBS.turf[0].bidItems[1] = { ...JOBS.turf[0].bidItems[1], description: 'SILT FENCE AND BENCHES' };
      const st = (await getCompare(U.l3, A.id)).body.compare.match;
      assert('the bid line\'s words changed: the match is out of date, "Match again" offered', st.state === 'ready' && st.stale === true && st.canStart === true, JSON.stringify(st));
      const go = await act(U.l3, 'plan_match', { id: A.id });
      MODEL.calls = [];
      await runQ();
      const after = (await matches(A.id)).find(r => r.item_key === bench.key);
      assert('matched again (one call): the model would now put the benches on the silt fence, the person\'s "not in the bid" stays',
        go.statusCode === 200 && go.body.queued === true && MODEL.calls.length === 1 && after.how === 'person' && after.bid_item_id === null && after.cost_code === null,
        JSON.stringify(after));
      JOBS.turf[0].bidItems[1] = { ...JOBS.turf[0].bidItems[1], description: 'SILT FENCE' };
    });

    await part('Out of date when a sheet is read again; quantities changed in the bid alone do not re-match', async () => {
      needM();
      await act(U.l3, 'plan_match', { id: A.id });
      await runQ();
      const qty = JOBS.turf[0].bidItems[1].quantity;
      JOBS.turf[0].bidItems[1].quantity = 450;
      const c = (await getCompare(U.l1, A.id)).body.compare;
      assert('the bid quantity changed (400 to 450): the comparison shows it at once, the match still current',
        c.rows.find(x => x.description === 'SILT FENCE').difference === -100 && c.match.stale === false, JSON.stringify(c.rows.find(x => x.description === 'SILT FENCE')));
      JOBS.turf[0].bidItems[1].quantity = qty;
      await land(A, 3, { ...RECORDS[3], stated_quantities: [{ item: 'TOPSOIL', as_written: '450 SY' }] });
      const s = (await getCompare(U.l1, A.id)).body.compare;
      assert('a sheet read again: the match is out of date; the new figure shown as written', s.match.stale === true
        && s.rows.find(x => x.description === 'TOPSOIL AND SEED').statements.some(x => x.asWritten === '450 SY'), JSON.stringify(s.match));
    });

    // ── Relinking, unlisted, unreadable ─────────────────────────────────
    await part('Linked to another job and back: each job keeps its own matches; matched before means not armed again', async () => {
      needM();
      const to2 = await act(U.l3, 'plan_link', { id: A.id, job: { division: 'turf', id: 't-200' } });
      const c = (await getCompare(U.l1, A.id)).body.compare;
      assert('linked to a job with no bid lines: armed for it, the comparison empty', to2.statusCode === 200 && to2.body.matching === true && c.rows.length === 0
        && c.link.id === 't-200', show(to2));
      await runQ();
      const failedRow = await matchRow(A.id);
      assert('…the cron gives that match up in plain words (no bid lines), nothing paid', failedRow.status === 'failed' && failedRow.error === M.FAIL.no_lines, JSON.stringify(failedRow));
      const m = await act(U.l3, 'plan_match', { id: A.id });
      assert('"Match to bid" there: 409, no bid lines', m.statusCode === 409 && m.body.error === M.FAIL.no_lines, show(m));
      const back = await act(U.l3, 'plan_link', { id: A.id, job: turfJob });
      const c2 = (await getCompare(U.l1, A.id)).body.compare;
      assert('linked back to the first job: not armed again (matched before), its matches still there', back.body.matching === false
        && c2.rows.find(x => x.description === 'SILT FENCE').statements.length === 1 && c2.notInBid.length === 1, show(back));
    });

    await part('A job no longer listed, or a list that could not be read', async () => {
      needM();
      const keep = JOBS.turf[0];
      JOBS.turf = JOBS.turf.filter(j => j.id !== 't-100');
      const c = (await getCompare(U.l1, A.id)).body.compare;
      assert('no longer listed: said in plain words, counted as no link, nothing of the bid', c.linkState === 'unlisted' && c.note === M.UNLISTED && c.rows.length === 0
        && c.bid === false, JSON.stringify(c));
      const m = await act(U.l3, 'plan_match', { id: A.id });
      assert('"Match to bid": 409 in the same words', m.statusCode === 409 && m.body.error === M.UNLISTED, show(m));
      JOBS.turf.unshift(keep);
      UNREADABLE.add('turf');
      const u = (await getCompare(U.l1, A.id)).body.compare;
      const pk = await act(U.l3, 'plan_match', { id: A.id });
      UNREADABLE.delete('turf');
      assert('a list that could not be read: said, never taken as no link', u.linkState === 'unreadable' && u.note === M.LIST_UNREADABLE && u.link.division === 'turf', JSON.stringify(u));
      assert('…"Match to bid" 503', pk.statusCode === 503, show(pk));
    });

    await part('Unlinking: the link off, the matches kept for that job', async () => {
      needM();
      const l2 = await act(U.l2, 'plan_unlink', { id: A.id });
      assert('a level 2 who cannot change the set: 403', l2.statusCode === 403, show(l2));
      const un = await act(U.l3, 'plan_unlink', { id: A.id });
      const c = (await getCompare(U.l1, A.id)).body.compare;
      assert('its owner: unlinked; the comparison says no link', un.statusCode === 200 && (await linkRow(A.id)).job_id === null && c.link === null && c.rows.length === 0, show(un));
      assert('…the stored matches stay, for that job', (await matches(A.id)).length > 0);
      const m = await act(U.l3, 'plan_match', { id: A.id });
      assert('"Match to bid" with no link: 409 "Link this plan set to a job first."', m.statusCode === 409 && m.body.error === M.LINK_FIRST, show(m));
      const re = await act(U.l3, 'plan_link', { id: A.id, job: turfJob });
      assert('(linked again)', re.statusCode === 200, show(re));
    });

    await part('A link changed meanwhile (another tab): Link and Unlink carrying the link the page showed are refused, nothing changed', async () => {
      needM();
      const c0 = (await getCompare(U.l3, A.id)).body.compare;
      const shown = c0.linkTag;
      assert('the comparison carries the link it read as a short tag naming no job', typeof shown === 'string' && /^[0-9a-f]{16}$/.test(shown)
        && !/t-100|turf|North/i.test(shown) && c0.link && c0.link.id === 't-100', JSON.stringify({ shown, link: c0.link }));
      const armed = JSON.stringify(await matchRow(A.id));
      // Another tab links it to the other job.
      await q("UPDATE mathis_plan_sets SET job_id = 't-200' WHERE doc_id = $1", [A.id]);
      try {
        const un = await act(U.l3, 'plan_unlink', { id: A.id, was: shown });
        assert('Unlink from the page that showed T-100, the set now on T-200: 409 in plain words, the T-200 link kept',
          un.statusCode === 409 && un.body.error === plans.LINK_MOVED && (await linkRow(A.id)).job_id === 't-200', show(un));
        const back = await act(U.l3, 'plan_link', { id: A.id, job: turfJob, was: shown });
        assert('"Link instead" from that page: 409, the T-200 link kept, no match armed', back.statusCode === 409 && back.body.error === plans.LINK_MOVED
          && (await linkRow(A.id)).job_id === 't-200' && JSON.stringify(await matchRow(A.id)) === armed, show(back));
        // A page that showed no link, while another tab linked it.
        await q('UPDATE mathis_plan_sets SET job_id = NULL, job_division = NULL WHERE doc_id = $1', [A.id]);
        const none = (await getCompare(U.l3, A.id)).body.compare.linkTag;
        assert('(no link: the tag says "none")', none === 'none', JSON.stringify(none));
        await q("UPDATE mathis_plan_sets SET job_division = 'turf', job_id = 't-200' WHERE doc_id = $1", [A.id]);
        const lk = await act(U.l3, 'plan_link', { id: A.id, job: turfJob, was: 'none' });
        assert('"Link" from a page that showed no link, the set linked meanwhile: 409, that link kept', lk.statusCode === 409 && lk.body.error === plans.LINK_MOVED
          && (await linkRow(A.id)).job_id === 't-200', show(lk));
        const odd = await act(U.l3, 'plan_unlink', { id: A.id, was: 12 });
        assert('a tag that is not one: refused the same way', odd.statusCode === 409 && (await linkRow(A.id)).job_id === 't-200', show(odd));
        // Read again: the current tag goes through.
        const now = (await getCompare(U.l3, A.id)).body.compare.linkTag;
        const ok = await act(U.l3, 'plan_link', { id: A.id, job: turfJob, was: now });
        assert('read again, the panel\'s tag is current: linked back to T-100', now !== shown && ok.statusCode === 200 && (await linkRow(A.id)).job_id === 't-100', show(ok));
        assert('  (a caller that says nothing of the link it saw: as before, nothing checked)', (await act(U.l3, 'plan_link', { id: A.id, job: turfJob })).statusCode === 200);
        const hid = await mkSet({ owner: U.dual, visibility: 'private', title: 'Sample Tagged Hidden', n: 1 });
        await q("UPDATE mathis_plan_sets SET job_division = 'paving', job_id = 'p-300' WHERE doc_id = $1", [hid.id]);
        const hc = (await getCompare(U.dual, hid.id)).body.compare;
        assert('a link this login cannot see: no tag (and nothing of it)', hc.linkTag === null && hc.link === null && !/p-300|paving/.test(JSON.stringify(hc)), JSON.stringify(hc));
      } finally {
        await q("UPDATE mathis_plan_sets SET job_division = 'turf', job_id = 't-100' WHERE doc_id = $1", [A.id]);
      }
    });

    await part('With the company\'s reader off, "Match to bid" is not offered (it would be refused)', async () => {
      needM();
      const R = await mkSet({ title: 'Sample Reader Off', n: 1 });
      await readAll(R, { 1: RECORDS[1] });
      await readerRow(CO, false);
      let off, on;
      try {
        await act(U.l3, 'plan_link', { id: R.id, job: turfJob });
        off = (await getCompare(U.l3, R.id)).body.compare.match;
        const m = await act(U.l3, 'plan_match', { id: R.id });
        assert('reader off: no match armed on the link; "Match to bid" not offered; pressing it anyway is refused (409)',
          off && off.state === 'none' && off.canStart === false && off.canCorrect === true && m.statusCode === 409, JSON.stringify({ off, m: show(m) }));
      } finally { await readerRow(CO, true); }
      on = (await getCompare(U.l3, R.id)).body.compare.match;
      assert('  reader on again: offered', on && on.state === 'none' && on.canStart === true, JSON.stringify(on));
    });

    await part('The cron: a match whose set was unlinked while it waited is never written', async () => {
      needM();
      const B = await mkSet({ title: 'Sample Unlinked Midway', n: 1 });
      await readAll(B, { 1: RECORDS[1] });
      await act(U.l3, 'plan_link', { id: B.id, job: turfJob });
      await act(U.l3, 'plan_match', { id: B.id });
      await q('UPDATE mathis_plan_sets SET job_id = NULL, job_division = NULL WHERE doc_id = $1', [B.id]);
      MODEL.calls = [];
      await runQ();
      const mr = await matchRow(B.id);
      assert('no call made, nothing stored, the row not ready', MODEL.calls.length === 0 && (await matches(B.id)).length === 0 && mr.status !== 'ready', JSON.stringify(mr));
    });

    await part('Linked elsewhere while its match waits or is being made: nothing written for the job it was linked to before', async () => {
      needM();
      const southLines = JOBS.turf[1].bidItems;
      try {
        // Waiting: the link moved to T-200 by hand (nothing armed for it).
        const C = await mkSet({ title: 'Sample Moved While Waiting', n: 1 });
        await roomy(C.id);
        await readAll(C, { 1: RECORDS[1] });
        await act(U.l3, 'plan_link', { id: C.id, job: turfJob });
        await act(U.l3, 'plan_match', { id: C.id });
        await q("UPDATE mathis_plan_sets SET job_id = 't-200' WHERE doc_id = $1", [C.id]);
        MODEL.calls = [];
        await runQ();
        assert('while it waited for T-100: never taken, no call, nothing stored', MODEL.calls.filter(x => x.label === 'plan-match').length === 0
          && (await matches(C.id)).length === 0, JSON.stringify(await matchRow(C.id)));
        await q("UPDATE mathis_plan_sets SET job_id = 't-100' WHERE doc_id = $1", [C.id]);
        MODEL.calls = [];
        await runQ();
        assert('(linked back to T-100: taken, matched and stored as before)', MODEL.calls.filter(x => x.label === 'plan-match').length === 1
          && (await matches(C.id)).length > 0 && (await matches(C.id)).every(r => r.job_id === 't-100'), JSON.stringify(await matchRow(C.id)));

        // Being made: the link moved by hand during the call.
        const D = await mkSet({ title: 'Sample Moved While Matched', n: 1 });
        await roomy(D.id);
        await readAll(D, { 1: RECORDS[1] });
        await act(U.l3, 'plan_link', { id: D.id, job: turfJob });
        await act(U.l3, 'plan_match', { id: D.id });
        MODEL.calls = [];
        MODEL.fn = async o => {
          MODEL.fn = null;
          await q("UPDATE mathis_plan_sets SET job_id = 't-200' WHERE doc_id = $1", [D.id]);
          const answer = matchAnswer(o.params.messages[0].content[0].text);
          return { message: { content: [{ type: 'text', text: JSON.stringify(answer) }] }, stopReason: 'end_turn', usage: USAGE, usageComplete: true, ms: 3 };
        };
        await runQ();
        MODEL.fn = null;
        const dr = await matchRow(D.id);
        assert('moved during the call: the answer is not written for T-100, the row not ready', MODEL.calls.length === 1 && (await matches(D.id)).length === 0
          && dr.status !== 'ready', JSON.stringify(dr && { s: dr.status, j: dr.job_id }));

        // Being made, and a level 3 links it to T-200 (which has bid lines now): that job is matched next.
        JOBS.turf[1].bidItems = [{ id: 'b9', cost_code: '900', description: 'TOPSOIL BERM', unit: 'SY', quantity: 50 }];
        const E = await mkSet({ title: 'Sample Relinked While Matched', n: 1 });
        await roomy(E.id);
        await readAll(E, { 1: RECORDS[1] });
        await act(U.l3, 'plan_link', { id: E.id, job: turfJob });
        await act(U.l3, 'plan_match', { id: E.id });
        let relink = null;
        MODEL.calls = [];
        MODEL.fn = async o => {
          MODEL.fn = null;
          relink = await act(U.l3, 'plan_link', { id: E.id, job: { division: 'turf', id: 't-200' } });
          const answer = matchAnswer(o.params.messages[0].content[0].text);
          return { message: { content: [{ type: 'text', text: JSON.stringify(answer) }] }, stopReason: 'end_turn', usage: USAGE, usageComplete: true, ms: 3 };
        };
        await runQ();
        MODEL.fn = null;
        const er = await matchRow(E.id);
        assert('a level 3 links it to T-200 while T-100\'s match is being made: "matching" (armed for T-200)', relink && relink.statusCode === 200 && relink.body.matching === true,
          relink && show(relink));
        assert('…nothing written for T-100; the match waits for T-200 now', (await matches(E.id)).length === 0 && er.status === 'waiting' && er.job_id === 't-200',
          JSON.stringify(er && { s: er.status, j: er.job_id, w: er.wait_reason }));
        const st = (await getCompare(U.l3, E.id)).body.compare;
        assert('…the comparison for T-200 says it waits to be matched (not "not matched yet")', st.link.id === 't-200' && st.match.state === 'waiting', JSON.stringify(st.match));
        MODEL.calls = [];
        // "Match to bid" makes room under the set's limit if it waits there.
        for (let i = 0; i < 3 && (await matchRow(E.id)).status !== 'ready'; i++) { await act(U.l3, 'plan_match', { id: E.id }); await runQ(); }
        const done = await matches(E.id);
        assert('…the cron matches it to T-200', MODEL.calls.filter(x => x.label === 'plan-match').length >= 1 && done.length > 0 && done.every(r => r.job_id === 't-200')
          && (await matchRow(E.id)).status === 'ready', JSON.stringify(await matchRow(E.id)));
      } finally { MODEL.fn = null; JOBS.turf[1].bidItems = southLines; }
    });

    await part('Prices written on a sheet with no currency sign: never in the comparison, the stored matches or Mathis\'s digest', async () => {
      needM();
      const P = await mkSet({ title: 'Sample Priced Plans', n: 1 });
      await roomy(P.id);
      await readAll(P, PRICED);
      await act(U.l3, 'plan_link', { id: P.id, job: turfJob });
      await act(U.l3, 'plan_match', { id: P.id });
      MODEL.calls = [];
      await runQ();
      const sent = MODEL.calls.filter(x => x.label === 'plan-match').map(x => x.params.messages[0].content[0].text).join('\n');
      assert('(matched: one call)', sent.length > 0 && (await matchRow(P.id)).status === 'ready', JSON.stringify(await matchRow(P.id)));
      assert('what the model was sent: no price', !PRICES.test(sent), (sent.match(/.{0,40}(4,500|45\.00|3\.25).{0,40}/) || [''])[0]);
      const rows = await matches(P.id);
      assert('the stored match items: no price', rows.length > 0 && !rows.some(r => PRICES.test(String(r.item_text)) || PRICES.test(String(r.reason || ''))),
        JSON.stringify(rows.map(r => r.item_text)));
      const c = await getCompare(U.l2, P.id);
      const body = JSON.stringify(c.body);
      assert('the comparison (a level 2): the items as written, their prices left out', c.statusCode === 200 && /MOBILIZATION/.test(body) && /SILT FENCE/.test(body)
        && !PRICES.test(body), (body.match(/.{0,60}(4,500|45\.00|3\.25).{0,60}/) || [''])[0]);
      const t = await quiet(() => planTools.run({ sql, companyCode: CO, authz: U.l2.authz }, 'plan_compare', { set: P.id }));
      const handed = JSON.stringify(t.digest) + JSON.stringify(planTools.plansForModel(t.digest, 'code42'));
      assert('Mathis\'s plan_compare: neither the digest nor what the model is handed holds a price', t.digest && !PRICES.test(handed),
        (handed.match(/.{0,60}(4,500|45\.00|3\.25).{0,60}/) || [''])[0]);
    });

    // ── Mathis ──────────────────────────────────────────────────────────
    await part('Mathis\'s plan_compare: the comparison as the drawer shows it, fenced, never an amount', async () => {
      needM();
      const c = { sql, companyCode: CO, authz: U.l1.authz };
      const t = await quiet(() => planTools.run(c, 'plan_compare', { set: A.id }));
      assert('a turf level 1: a plans digest, mode compare, the rows', t.digest && t.digest.kind === 'plans' && t.digest.mode === 'compare' && t.digest.compare.rows.length === 4,
        JSON.stringify(t).slice(0, 300));
      const blocks = planTools.plansForModel(t.digest, 'code42');
      assert('for the model: facts beside, the sheets\' and the bid\'s words in one fence', blocks.length === 2 && /SILT FENCE/.test(blocks[1].text) && !/SILT FENCE/.test(blocks[0].text)
        && blocks[1].text.startsWith('<<<OUTSIDE MATERIAL code42>>>'), JSON.stringify(blocks).slice(0, 400));
      assert('no amount in the digest or in what the model is handed', moneyIn(t.digest).length === 0 && !/\$/.test(JSON.stringify(blocks)), moneyIn(t.digest).join());
      const s = await quiet(() => planTools.run({ sql, companyCode: CO, authz: U.sales.authz }, 'plan_compare', { set: A.id }));
      assert('sales: plan tools not available', Boolean(s.error) && !s.digest, JSON.stringify(s));
      const p = await quiet(() => planTools.run({ sql, companyCode: CO, authz: U.paving1.authz }, 'plan_compare', { set: A.id }));
      assert('a paving login: the set is not there for them', p.error === planTools.NOT_READABLE, JSON.stringify(p));
      ANSWERS.push({ what: 'tool plan_compare', body: t.digest });
    });

    // The turn ledger (./mathis-share.js): a comparison answer records the
    // set, the job it named and the bid lines it showed, at the level it
    // read them, so it is held back from its owner once they lose any of
    // them, and never shown to anyone else without all of them. Stored and
    // judged as api/ai/mathis.js does (the call's keys taken by the turn's
    // ledger, the turn written, ownerVerdict).
    await part('The turn ledger: a comparison answer records the set, the job and the bid lines; held back once the bid-line view is lost', async () => {
      needM();
      if (!share) throw new Error('api/lib/mathis-share.js is missing');
      const authzOf = (who, divisionRoles, role = 'level1') => mctx.authzFrom({ userId: who.id, username: 'lk-x', companyCode: CO, role, divisionRoles, isPlatformAdmin: false });
      async function stored(who, input) {
        const out = await quiet(() => tools_.runTool({ sql, companyCode: CO, authz: who.authz }, 'plan_compare', input));
        const ledger = share.newLedger({ ownerId: who.id, authz: who.authz });
        ledger.call().took(out);
        const threadId = Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, who.id]))[0].id);
        const w = await quiet(() => share.writeTurn(sql, { threadId, companyCode: CO, userId: who.id, question: 'Sample question', answer: 'Sample answer',
          division: 'all', tracked: true, records: ledger.records({ tracked: true }), accessMark: share.accessMark(who.authz) }));
        return { out, threadId, answerId: w.answerId };
      }
      const ownerSees = async (authz, t) => share.answerState(await share.ownerVerdict(sql, authz, t.threadId), t.answerId);
      const FIELDS = JSON.stringify(share.PLAN_COMPARE_FIELDS && share.PLAN_COMPARE_FIELDS.bid_lines);
      // A turf level 1 comparing the turf-filed set linked to the turf job.
      const a = await stored(U.l1, { set: A.id });
      const k = (a.out.used || []).map(x => x.key);
      const bidKey = (a.out.used || []).find(x => x.key === 'q:bid_lines:turf:basic');
      assert('plan_compare (the bid shown): the set, the job named and the bid lines, at the level read (turf level 1)', a.out.digest && a.out.digest.compare.bid === true
        && JSON.stringify(k) === JSON.stringify([`doc:${A.id}`, 'q:jobs:turf:basic', 'q:bid_lines:turf:basic'])
        && bidKey && JSON.stringify(bidKey.detail.fields) === FIELDS && !/unit_cost|budget/.test(FIELDS), JSON.stringify(a.out.used));
      assert('…its owner, nothing changed: shown', (await ownerSees(U.l1.authz, a)) === 'shown');
      // Someone else, by the keys alone: the bid lines need that view of them.
      const turfSales = authzOf({ id: U.sales.id }, { turf: 'sales' });
      assert('…someone else without the turf bid lines (turf sales) never meets the bid lines\' key; a turf level 2 does',
        bidKey && !share.meets(bidKey, turfSales, { owner: false }) && share.meets(bidKey, U.l2.authz, { owner: false }));
      // A private set of a login at level 1 in turf and paving, linked to the
      // turf job; then their turf level goes to sales. They still read their
      // own set (level 1 in paving), but no longer the turf bid lines.
      const both = await mkUser(CO, 'lk-both', { turf: 'level1', paving: 'level1' });
      const P = await mkSet({ owner: both, visibility: 'private', title: 'Sample Own Plans', n: 1 });
      await readAll(P, { 1: RECORDS[1] });
      await q("UPDATE mathis_plan_sets SET job_division = 'turf', job_id = 't-100' WHERE doc_id = $1", [P.id]);
      const t = await stored(both, { set: P.id });
      assert('(their comparison: the bid shown)', t.out.digest && t.out.digest.compare.bid === true
        && JSON.stringify((t.out.used || []).map(x => x.key)) === JSON.stringify([`doc:${P.id}`, 'q:jobs:turf:basic', 'q:bid_lines:turf:basic']), JSON.stringify(t.out.used));
      assert('…shown to them while nothing changes', (await ownerSees(both.authz, t)) === 'shown');
      const lost = authzOf(both, { turf: 'sales', paving: 'level1' });
      const now = await quiet(() => planTools.run({ sql, companyCode: CO, authz: lost }, 'plan_compare', { set: P.id }));
      assert('(turf now sales: they still read the set, and its comparison no longer shows them the bid)', now.digest && now.digest.compare.bid === false
        && now.digest.compare.note === M.NO_BID_LINES, JSON.stringify(now).slice(0, 300));
      assert('the comparison answer they got before is held back from them now', (await ownerSees(lost, t)) === 'withheld');
      const tb = (t.out.used || []).find(x => x.key === 'q:bid_lines:turf:basic');
      assert('…by the bid lines\' key, which they no longer meet as its owner', Boolean(tb) && share.meets(tb, both.authz, { owner: true }) && !share.meets(tb, lost, { owner: true }));
      assert('…while a gain (turf level 3) holds nothing back', (await ownerSees(authzOf(both, { turf: 'level3', paving: 'level1' }, 'level3'), t)) === 'shown');
      const away = authzOf(both, { paving: 'level1' });
      assert('…and with turf taken away altogether: held back', (await ownerSees(away, t)) === 'withheld');
      // A level 3's and an admin's comparison: the same as a level 1's, so it
      // records no more than a level 1's, and a drop to level 1 or 2 holds
      // nothing back (a drop to sales does).
      const modelText = out => planTools.plansForModel(out.digest, 'SAMPLECODE').map(b => b.text).join('\n');
      const t3 = await stored(U.l3, { set: A.id });
      assert('(a turf level 3\'s comparison: the bid shown, word for word what a turf level 1 is handed)', t3.out.digest && t3.out.digest.compare.bid === true
        && modelText(t3.out) === modelText(a.out), modelText(t3.out).slice(0, 300));
      assert('a turf level 3\'s comparison records the job and the bid lines at basic, as a level 1\'s does',
        JSON.stringify((t3.out.used || []).map(x => x.key)) === JSON.stringify([`doc:${A.id}`, 'q:jobs:turf:basic', 'q:bid_lines:turf:basic']), JSON.stringify(t3.out.used));
      for (const [lvl, role] of [['level2', 'level2'], ['level1', 'level1']]) {
        assert(`…after their turf level drops to ${lvl}: still shown to them`, (await ownerSees(authzOf(U.l3, { turf: lvl }, role), t3)) === 'shown');
      }
      assert('…after a drop to turf sales: held back', (await ownerSees(authzOf(U.l3, { turf: 'sales' }), t3)) === 'withheld');
      const ta = await stored(U.admin, { set: A.id });
      assert('a company admin\'s comparison, after the admin drops to turf level 1 (paving kept): still shown to them',
        (await ownerSees(authzOf(U.admin, { turf: 'level1', paving: 'level1' }), ta)) === 'shown', JSON.stringify((ta.out.used || []).map(x => x.key)));
      const reader1 = authzOf({ id: U.l1.id }, { turf: 'level1' });
      assert('…and a turf level 1 meets every key of the level 3\'s and the admin\'s comparison (nothing in it is above them)',
        [t3, ta].every(x => (x.out.used || []).filter(k => !/^doc:/.test(k.key)).every(k => share.meets(k, reader1, { owner: false }))),
        JSON.stringify([t3, ta].map(x => (x.out.used || []).map(k => k.key))));
      await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
    });

    await part('Nothing anyone was answered holds an amount; every statement kept to the caller\'s company', async () => {
      const bad = ANSWERS.flatMap(a => moneyIn(a.body).map(x => `${a.what} ${x}`));
      assert(`none of the ${ANSWERS.length} answers carries a money key or a "$"`, ANSWERS.length > 40 && bad.length === 0, bad.slice(0, 5).join(' | '));
      assert('no statement on a library or plan table went without the caller\'s company, or with another', EXPECT.violations.length === 0, EXPECT.violations.slice(0, 3).join(' | '));
    });
  } finally {
    jobsData._deps.jobDivision = realJobDivision;
    try {
      await q('DELETE FROM mathis_library_docs WHERE company_code = ANY($1)', [[CO, CO2]]);
      await q('DELETE FROM mathis_library_folders WHERE company_code = ANY($1)', [[CO, CO2]]).catch(() => {});
      await q('DELETE FROM mathis_plan_spend WHERE company_code = ANY($1)', [[CO, CO2]]);
      await q('DELETE FROM mathis_plan_reader WHERE company_code = ANY($1)', [[CO, CO2]]);
      await q("DELETE FROM users WHERE username LIKE 'lk-%'");
      await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]);
    } catch (e) { console.error('cleanup:', e.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error('\nharness error:', err); process.exit(1); });
