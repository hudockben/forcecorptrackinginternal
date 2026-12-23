#!/usr/bin/env node
'use strict';
/**
 * Two revisions of a plan set compared, against a real Postgres (plan
 * review step 4): tying a newer set to the set it replaces (POST
 * plan_replaces: rights on both, never itself, never a loop), the older
 * sets offered (same job, a sheet number in common, readable), "Compare
 * revisions" (POST plan_diff, a level 3 on the newer set, both read), the
 * reader cron writing the comparison (api/lib/plan-diff.js through
 * api/lib/plan-queue.js) under the review's limits, GET ?id&diff=1 (to a
 * login who cannot read the older set: the answer for a set that replaces
 * none, the older set never named; the tie not theirs to change), out of
 * date when either set is read again, an older set deleted, search leaving
 * out a set a newer one replaces (only for logins who can read the newer
 * one; sets that replace one another in a loop hide none of it), and no
 * amount, no price written on a sheet and no name anywhere.
 *
 * Run: node scripts/test-plan-diff-sql.js
 *      PG_TEST_URL names the database, which must exist (owned by
 *      fct_test_user) and have "test" in its name; this file applies
 *      auth-schema.sql and neon-schema.sql to it itself. It makes and removes
 *      two companies of its own (DFA, DFB).
 *
 * Nothing here reaches a model or the network: the model's client is a
 * stand-in (plan-review's _deps.modelCall), the job lists are stand-ins,
 * and ANTHROPIC_API_KEY is removed before anything loads. Every set, sheet
 * and word is invented.
 */

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const root = p => path.resolve(__dirname, '..', p);

delete process.env.ANTHROPIC_API_KEY;
delete process.env.PLAN_READER_ENABLED;
process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-plan-diff';
process.env.DATABASE_URL = 'postgres://plandiff:test@ep-plandiff-test.us-east-2.aws.neon.tech/neondb';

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
let D = null;
try { D = require(root('api/lib/plan-diff.js')); } catch (err) { console.error(`  (api/lib/plan-diff.js could not be loaded: ${err.message})`); }
const needD = () => { if (!D) throw new Error('api/lib/plan-diff.js is missing'); };

const CO = 'DFA', CO2 = 'DFB';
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

const JOBS = {
  turf: [{ id: 't-100', 'project-name': 'Sample North Field', 'job-number': 'T-100', bidItems: [{ id: 'b1', cost_code: '100', description: 'TOPSOIL', unit: 'SY', quantity: 1000 }] }],
  paving: [], kiewit: [], mansio: [],
};
const realJobDivision = jobsData._deps.jobDivision;
jobsData._deps.jobDivision = d => (JOBS[d] ? { async read(sql, co) { return co === CO ? JSON.parse(JSON.stringify(JOBS[d])) : []; } } : realJobDivision(d));

// The comparison's model: one sentence per group, naming its first sheet,
// with an amount in it that must never come out.
const MODEL = { calls: [] };
const USAGE = [{ model: 'claude-opus-5-5', input: 6000, output: 500, cacheRead: 0, cacheWrite: 0 }];
R._deps.modelCall = {
  async streamCall(o) {
    MODEL.calls.push(o);
    const text = o.params.messages[0].content[0].text;
    const tag = (/\[(S\d+)\]/.exec(text) || [])[1] || 'S1';
    const answer = o.label === 'plan-diff'
      ? { summary: [{ text: 'Topsoil goes from 4 to 6 inches, with a $25,000 underdrain allowance added.', sheets: [tag, 'S999'] }] }
      : o.label === 'plan-match' ? { matches: [] } : { specs: [], issues: [], trades: [] };
    return { message: { content: [{ type: 'text', text: JSON.stringify(answer) }] }, stopReason: 'end_turn', usage: USAGE, usageComplete: true, ms: 3 };
  },
  mapApiError: err => (err && err.mapped) || { reason: 'failed' },
};
const DEPS = { render: () => ({ async openRenderer() { throw new Error('no browser here'); } }), read: () => { throw new Error('no reading here'); },
  modelCall: () => ({ client: () => ({}) }), launch: () => undefined, random: () => 0.5 };
const sqlRef = { sql: null };
const runQ = (o = {}) => quiet(() => queue.runQueue(sqlRef.sql, { sweep: false, minCallMs: 0, ...o, deps: { ...DEPS, ...(o.deps || {}) } }));
// A run takes one piece of after-reading work (a review, a match or a
// comparison); the sets linked here have matches waiting too, so a few runs.
async function drain(n = 6) {
  const sum = { reviews: 0, matches: 0, diffs: 0 };
  for (let i = 0; i < n; i++) { const o = await runQ(); for (const k of Object.keys(sum)) sum[k] += o[k] || 0; }
  return sum;
}

const ANSWERS = [];
const MONEY_KEY = /(^|_)(cents|tokens?)(_|$)|cost|budget|amount|price|reserv|spent/i;
function moneyIn(v, at = '') {
  if (typeof v === 'string') return /\$/.test(v) ? [`${at}: ${v.slice(0, 80)}`] : [];
  if (Array.isArray(v)) return v.flatMap((x, i) => moneyIn(x, `${at}[${i}]`));
  if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => (MONEY_KEY.test(k) ? [`${at}.${k}`] : []).concat(moneyIn(x, `${at}.${k}`)));
  return [];
}

const tb = n => ({ sheet_number: { value: n } });
const OLD_RECS = {
  1: { sheet_kind: 'plan', title_block: tb('C-101'), notes: [{ label: 'NOTE 1', text: 'PROVIDE 4 INCH TOPSOIL AND SEED ALL DISTURBED AREAS.' },
    { label: 'NOTE 2', text: 'COMMONWORDDF ZEBRAOLDDF FIELD LAYOUT.' }],
    stated_quantities: [{ item: 'TOPSOIL', as_written: '1,000 SY', where: { place: 'note 3' } }],
    revisions: [{ mark: '1', date: '01/05/2026', description: 'ISSUED FOR BID' }] },
  2: { sheet_kind: 'plan', title_block: tb('C-102'), notes: [{ text: 'SAME NOTE ON BOTH REVISIONS.' }] },
  3: { sheet_kind: 'plan', title_block: tb('C-103'), notes: [{ text: 'A SHEET LATER TAKEN OUT.' }] },
};
const NEW_RECS = {
  1: { sheet_kind: 'plan', title_block: tb('C-101'),
    notes: [{ label: 'NOTE 1', text: 'PROVIDE 6 INCH TOPSOIL AND SEED ALL DISTURBED AREAS.' }, { label: 'NOTE 2', text: 'COMMONWORDDF ZEBRANEWDF FIELD LAYOUT.' },
      { text: 'NEW ALLOWANCE OF $25,000 FOR UNDERDRAIN.' }],
    stated_quantities: [{ item: 'TOPSOIL', as_written: '1,350 SY', where: { place: 'note 3' } }],
    revisions: [{ mark: '1', date: '01/05/2026', description: 'ISSUED FOR BID' }, { mark: '2', date: '02/09/2026', description: 'ADDENDUM 1' }] },
  2: { sheet_kind: 'plan', title_block: tb('C-102'), notes: [{ text: 'SAME NOTE ON BOTH REVISIONS.' }] },
  3: { sheet_kind: 'plan', title_block: tb('C-104'), notes: [{ text: 'A NEW SHEET.' }] },
};

(async () => {
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_plandiff_test';
  const dbName = (URL.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  const pool = new Pool({ connectionString: URL, max: 14 });
  const q = (text, values) => pool.query(text, values).then(r => r.rows);

  const EXPECT = { company: null, violations: [] };
  function scopeCheck(text, params) {
    if (!/mathis_library_|mathis_plan_/.test(text) || !EXPECT.company) return;
    const t = text.replace(/\s+/g, ' ').trim();
    let ok;
    if (/^INSERT INTO mathis_library_chunks|^INSERT INTO mathis_plan_merge_chunks|^INSERT INTO mathis_plan_reviews|^WITH rv AS \( INSERT INTO mathis_plan_reviews/.test(t)) {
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
        for (const x of batch.queries) { scopeCheck(x.query, x.params || []); results.push(neonRows(await tx.query({ text: x.query, values: x.params, ...RAW }))); }
        await tx.query('COMMIT');
        return new Response(JSON.stringify({ results }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      } catch (e) {
        await tx.query('ROLLBACK').catch(() => {});
        return new Response(JSON.stringify({ message: e.message, code: e.code }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      } finally { await tx.end().catch(() => {}); }
    }
    const { query, params } = batch;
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
  const act = (who, action, extra = {}) => call({ method: 'POST', token: who.token, body: { action, ...extra } });
  const getDiff = (who, id) => call({ token: who.token, query: { id: String(id), diff: '1' } });
  const show = r => `${r.statusCode} ${JSON.stringify(r.body).slice(0, 500)}`;
  async function part(name, fn) {
    section(name);
    try { await fn(); } catch (err) { assert(`${name}: ran to the end`, false, err && err.stack); }
  }

  try {
    {
      const statementsIn = file => fs.readFileSync(root(file), 'utf8').split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
        .split(';').map(s => s.trim()).filter(Boolean);
      for (const s of [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')]) { try { await pool.query(s); } catch { /* reported by the checks */ } }
    }
    await q('DELETE FROM mathis_library_docs WHERE company_code = ANY($1)', [[CO, CO2]]);
    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]);
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Diff A', '{turf,paving}'), ($2, 'Diff B', '{turf,paving}')", [CO, CO2]);
    await q("DELETE FROM users WHERE username LIKE 'df-%'");
    const mkUser = async (company, username, divisionRoles, role = 'level1') => {
      const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
        VALUES ($1, $2, 'x', $3, $4, FALSE) RETURNING id`, [username, company, role, JSON.stringify(divisionRoles)]);
      const id = Number(r[0].id);
      const payload = { userId: id, username, companyCode: company };
      return { id, token: jwt.sign(payload, process.env.JWT_SECRET), authz: mctx.authzFrom({ ...payload, role, divisionRoles, isPlatformAdmin: false }) };
    };
    const U = {
      sales: await mkUser(CO, 'df-sales', { turf: 'sales' }),
      l1:    await mkUser(CO, 'df-l1', { turf: 'level1' }),
      l3:    await mkUser(CO, 'df-l3', { turf: 'level3' }, 'level3'),
      pav3:  await mkUser(CO, 'df-pav3', { paving: 'level3' }, 'level3'),
      l3b:   await mkUser(CO, 'df-l3b', { turf: 'level3' }, 'level3'),
      t3p1:  await mkUser(CO, 'df-t3p1', { turf: 'level3', paving: 'level1' }, 'level3'),
      other: await mkUser(CO2, 'df-other', { turf: 'admin' }, 'admin'),
    };

    async function mkSet({ owner = U.l3, visibility = 'division', division = 'turf', minLevel = 'basic', title, n = 3, word }) {
      const d = (await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
          content_type, kind, size_bytes, part_count, status, pages)
        VALUES ($1, $2, 'Owner', $3, $4, $5, $6, $6, $7, 'plans', 1000, 0, 'ready', $8) RETURNING id`,
      [CO, owner.id, visibility, visibility === 'division' ? division : null, minLevel, title, lib.PLAN_CONTENT_TYPE, n]))[0];
      const docId = Number(d.id);
      await q(`INSERT INTO mathis_plan_sets (doc_id, company_code, stage, sheet_count, total_bytes, chunk_layout, cap_cents) VALUES ($1, $2, 'ready', $3, 1000, 2, 0)`,
        [docId, CO, n]);
      const rows = [];
      for (let i = 1; i <= n; i++) {
        const bytes = Buffer.from(`%PDF-1.7 stand-in sheet ${docId}-${i}`);
        const text = `GENERAL NOTES SHEET ${i}. ${word} COMMONWORDDF REMOVE EXISTING TURF.`;
        const r = (await q(`INSERT INTO mathis_plan_sheets (doc_id, company_code, seq, source_name, size_bytes, sha256, part_count,
            width_pt, height_pt, rotation, text_words, text_layer, scan, sheet_number, sheet_title, project_title, status)
          VALUES ($1, $2, $3, $4, $5, $6, 1, 2592, 1728, 0, 40, $7, FALSE, $8, $9, $10, 'stored') RETURNING id`,
        [docId, CO, i, `sheet-${i}.pdf`, bytes.length, sha256(bytes), text, `C-${100 + i}`, `SHEET ${i} PLAN`, title]))[0];
        rows.push({ id: Number(r.id), seq: i, sheet_number: `C-${100 + i}`, sheet_title: `SHEET ${i} PLAN`, text_layer: text, scan: false,
          problem: null, text_cut: false, source_name: `sheet-${i}.pdf`, project_title: title, record: null });
      }
      for (const c of plans._test.chunksFor(title, rows)) {
        await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, $4, $5)', [docId, CO, c.chunkNo, c.page, c.body]);
      }
      return { id: docId, title, sheets: rows };
    }
    const land = (set, seq, record) => quiet(() => plans.landRecord(sql, CO, {
      sheetId: set.sheets.find(x => x.seq === seq).id, statuses: ['stored', 'read'], record, version: 1, mode: 'whole', density: 300 }));
    const readAll = async (set, recs) => { for (const sh of set.sheets) if (recs[sh.seq]) await land(set, sh.seq, recs[sh.seq]); };
    const diffRow = async (id, older) => (await q("SELECT * FROM mathis_plan_reviews WHERE doc_id = $1 AND kind = 'diff' AND against_doc_id = $2", [id, older]))[0] || null;
    const replaces = async id => { const r = (await q('SELECT replaces_doc_id FROM mathis_plan_sets WHERE doc_id = $1', [id]))[0]; return r.replaces_doc_id == null ? null : Number(r.replaces_doc_id); };
    const searchIds = async (who, words) => (await lib.searchLibrary(sql, who.authz, words, {})).results.map(x => x.documentId);

    process.env.PLAN_READER_ENABLED = '1';
    await q(`INSERT INTO mathis_plan_reader (company_code, enabled, daily_cap_cents) VALUES ($1, TRUE, 100000)
      ON CONFLICT (company_code) DO UPDATE SET enabled = TRUE, daily_cap_cents = 100000`, [CO]);

    let OLD, NEW, ELSE;
    await part('The older sets offered: linked to the same job, a sheet number in common, readable', async () => {
      needD();
      OLD = await mkSet({ title: 'Sample Field Plans Rev 1', word: 'ZEBRAOLDDF' });
      NEW = await mkSet({ title: 'Sample Field Plans Rev 2', word: 'ZEBRANEWDF' });
      ELSE = await mkSet({ title: 'Sample Other Plans', word: 'ZEBRAELSEDF', n: 1 });
      await q("UPDATE mathis_plan_sheets SET sheet_number = 'L-900' WHERE doc_id = $1", [ELSE.id]);
      const none = await getDiff(U.l3, NEW.id);
      assert('no link yet: nothing offered, nothing chosen, the level 3 may choose', none.statusCode === 200 && none.body.diff.replaces === null
        && none.body.diff.suggestions.length === 0 && none.body.diff.canChoose === true, show(none));
      for (const s of [OLD, NEW, ELSE]) await act(U.l3, 'plan_link', { id: s.id, job: { division: 'turf', id: 't-100' } });
      const g = await getDiff(U.l3, NEW.id);
      assert('all three linked to one job: the set sharing sheet numbers offered, the other not', g.body.diff.suggestions.map(x => x.id).join() === String(OLD.id),
        JSON.stringify(g.body.diff.suggestions));
      const l1 = await getDiff(U.l1, NEW.id);
      assert('a level 1 (who cannot change the set): nothing offered, cannot choose', l1.statusCode === 200 && l1.body.diff.suggestions.length === 0 && l1.body.diff.canChoose === false,
        show(l1));
    });

    await part('Tying the newer set to the one it replaces: rights on both, never itself, never a loop', async () => {
      needD();
      const l1 = await act(U.l1, 'plan_replaces', { id: NEW.id, older: OLD.id });
      assert('a level 1: 403', l1.statusCode === 403 && l1.body.error === D.BOTH_NEEDED, show(l1));
      const self = await act(U.l3, 'plan_replaces', { id: NEW.id, older: NEW.id });
      assert('itself: 400', self.statusCode === 400 && self.body.error === D.NOT_ITSELF, show(self));
      const pv = await mkSet({ owner: U.pav3, division: 'paving', title: 'Sample Paving Plans', word: 'ZEBRAPAVDF', n: 1 });
      const hid = await act(U.l3, 'plan_replaces', { id: NEW.id, older: pv.id });
      const missing = await act(U.l3, 'plan_replaces', { id: NEW.id, older: 999999999 });
      assert('a set they cannot read: exactly as one that does not exist', hid.statusCode === 404 && JSON.stringify(hid.body) === JSON.stringify(missing.body), `${show(hid)} ${show(missing)}`);
      const ok = await act(U.l3, 'plan_replaces', { id: NEW.id, older: OLD.id });
      assert('the level 3: tied, the older set named', ok.statusCode === 200 && ok.body.replaces.id === OLD.id && (await replaces(NEW.id)) === OLD.id, show(ok));
      const loop = await act(U.l3, 'plan_replaces', { id: OLD.id, older: NEW.id });
      assert('the older set replacing the newer one: 409, a loop', loop.statusCode === 409 && loop.body.error === D.LOOP && (await replaces(OLD.id)) === null, show(loop));
      const g = await getDiff(U.l1, NEW.id);
      assert('the newer set\'s revisions: replaces the older one, not compared yet', g.statusCode === 200 && g.body.diff.replaces.id === OLD.id && g.body.diff.state === 'none', show(g));
    });

    await part('"Compare revisions": a level 3, both sets read, nothing being read', async () => {
      needD();
      const l1 = await act(U.l1, 'plan_diff', { id: NEW.id });
      assert('a level 1: 403 in the comparison\'s words', l1.statusCode === 403 && l1.body.error === D.DIFF_NEEDS, show(l1));
      const unread = await act(U.l3, 'plan_diff', { id: NEW.id });
      assert('neither read yet: 409 "Read the sheets of both sets first."', unread.statusCode === 409 && unread.body.error === D.READ_BOTH, show(unread));
      const notTied = await act(U.l3, 'plan_diff', { id: ELSE.id });
      assert('a set tied to no older one: 409', notTied.statusCode === 409 && notTied.body.error === D.CHOOSE_OLDER, show(notTied));
      await q("UPDATE mathis_plan_sheets SET sheet_number = 'C-104', sheet_title = 'BLEACHER PLAN' WHERE doc_id = $1 AND seq = 3", [NEW.id]);
      await readAll(OLD, OLD_RECS);
      await readAll(NEW, NEW_RECS);
      await q("UPDATE mathis_plan_sheets SET status = 'queued' WHERE doc_id = $1 AND seq = 2", [OLD.id]);
      const busy = await act(U.l3, 'plan_diff', { id: NEW.id });
      await q("UPDATE mathis_plan_sheets SET status = 'read' WHERE doc_id = $1 AND seq = 2", [OLD.id]);
      assert('a sheet of the older set waiting to be read: 409', busy.statusCode === 409 && busy.body.error === D.WHEN_DONE, show(busy));
      const go = await act(U.l3, 'plan_diff', { id: NEW.id });
      const rv = await diffRow(NEW.id, OLD.id);
      assert('queued: one comparison row for the pair, waiting, armed by them; room made under the newer set\'s cap', go.statusCode === 200 && go.body.queued === true
        && rv && rv.status === 'waiting' && Number(rv.armed_by) === U.l3.id
        && Number((await q('SELECT cap_cents FROM mathis_plan_sets WHERE doc_id = $1', [NEW.id]))[0].cap_cents) > 0, show(go));
      const again = await act(U.l3, 'plan_diff', { id: NEW.id });
      assert('pressed again while it waits: nothing more', again.statusCode === 200 && again.body.queued === false, show(again));
    });

    await part('The cron writes it: the differences in code, one call for the sentences, never an amount', async () => {
      needD();
      MODEL.calls = [];
      const out = await drain();
      const rv = await diffRow(NEW.id, OLD.id);
      assert('one call, the comparison ready, counted', MODEL.calls.filter(c => c.label === 'plan-diff').length === 1 && rv.status === 'ready' && out.diffs === 1,
        `${MODEL.calls.map(c => c.label)} ${rv && rv.status} ${JSON.stringify(out)}`);
      const sent = MODEL.calls.find(c => c.label === 'plan-diff').params.messages[0].content[0].text;
      assert('what the model was sent: the changed sheet only, fenced, no amount', /\[S1\] sheet C-101/.test(sent) && !/\[S2\]/.test(sent) && !/\$|25,000/.test(sent)
        && /<<<OUTSIDE MATERIAL [a-z0-9]+>>>/.test(sent), sent.slice(0, 400));
      const g = await getDiff(U.l1, NEW.id);
      const v = g.body && g.body.diff;
      assert('a level 1 reads it: ready, current, the counts', g.statusCode === 200 && v.state === 'ready' && v.stale === false
        && Object.entries({ compared: 2, unchanged: 0, changed: 1, same: 1, added: 1, removed: 1, notRead: 0 }).every(([k, n]) => v.sections.counts[k] === n), show(g));
      const c101 = v.sections.sheets.find(x => x.number === 'C-101');
      assert('C-101: the note 4 to 6 inch, the quantity 1,000 to 1,350 SY, the new revision row',
        c101 && c101.state === 'changed' && c101.changes.some(t => /4 INCH.*6 INCH/.test(t)) && c101.changes.some(t => /1,000 SY to 1,350 SY/.test(t))
          && c101.changes.some(t => /ADDENDUM 1/.test(t)), JSON.stringify(c101));
      assert('C-104 added, C-103 no longer in the set', v.sections.sheets.some(x => x.number === 'C-104' && x.state === 'added')
        && v.sections.sheets.some(x => x.number === 'C-103' && x.state === 'removed'));
      assert('the model\'s sentence kept with its sheet (a tag it was not given dropped), its amount left out', v.sections.summary.length === 1
        && v.sections.summary[0].refs.map(r => r.sheet).join() === 'C-101' && !/\$|25,000/.test(v.sections.summary[0].text), JSON.stringify(v.sections.summary));
      assert('no money key, no "$" anywhere in the answer', moneyIn(g.body).length === 0, moneyIn(g.body).join());
      const up = await act(U.l3, 'plan_diff', { id: NEW.id });
      assert('"Compare again" while it is up to date: 409', up.statusCode === 409 && up.body.error === D.UP_TO_DATE, show(up));
    });

    await part('Who reads it: the newer set\'s readers who can read the older set too', async () => {
      needD();
      for (const who of ['sales', 'other', 'pav3']) {
        const r = await getDiff(U[who], NEW.id);
        assert(`${who}: as a set that does not exist`, r.statusCode === 404, show(r));
      }
      await q("UPDATE mathis_library_docs SET min_level = 'full' WHERE id = $1", [OLD.id]);
      const l1 = await getDiff(U.l1, NEW.id);
      const l1none = await getDiff(U.l1, ELSE.id);
      assert('the older set filed for level 3 only: a level 1 who reads the newer one gets, word for word, the answer for a set that replaces none (the older set never named, its being there never said)',
        l1.statusCode === 200 && l1none.statusCode === 200 && l1.body.diff.replaces === null && JSON.stringify(l1.body) === JSON.stringify(l1none.body),
        `${show(l1)} | ${show(l1none)}`);
      const l3 = await getDiff(U.l3, NEW.id);
      assert('…the level 3 still reads it', l3.statusCode === 200 && l3.body.diff.state === 'ready', show(l3));
      await q("UPDATE mathis_library_docs SET min_level = 'basic' WHERE id = $1", [OLD.id]);
    });

    await part('An older set this login cannot open: never named; the tie to it is not theirs to change or undo', async () => {
      needD();
      const HO = await mkSet({ visibility: 'private', title: 'Sample Hidden Plans Rev 1', word: 'ZEBRAHODF', n: 1 });
      const HN = await mkSet({ title: 'Sample Hidden Plans Rev 2', word: 'ZEBRAHNDF', n: 1 });
      const tie = await act(U.l3, 'plan_replaces', { id: HN.id, older: HO.id });
      assert('(its owner ties the newer set, filed to Turf, to their own private older one)', tie.statusCode === 200 && (await replaces(HN.id)) === HO.id, show(tie));
      const g = await getDiff(U.l3b, HN.id);
      const v = g.body && g.body.diff;
      assert('another Turf level 3: 200, no older set named, nothing to choose, nothing to start', g.statusCode === 200 && v.replaces === null && v.canChoose === false
        && v.suggestions.length === 0 && v.canStart === false && v.state === 'none' && !/Hidden Plans Rev 1/.test(JSON.stringify(g.body)), show(g));
      const untie = await act(U.l3b, 'plan_replaces', { id: HN.id, older: null });
      const retie = await act(U.l3b, 'plan_replaces', { id: HN.id, older: ELSE.id });
      assert('…untying it, or tying the set to another: 403, as for a set they cannot change; the tie stays', untie.statusCode === 403 && untie.body.error === D.BOTH_NEEDED
        && retie.statusCode === 403 && retie.body.error === D.BOTH_NEEDED && (await replaces(HN.id)) === HO.id, `${show(untie)} ${show(retie)}`);
      const cmp = await act(U.l3b, 'plan_diff', { id: HN.id });
      assert('…"Compare revisions": 409 "choose the older set", as for a set that replaces none; nothing queued', cmp.statusCode === 409 && cmp.body.error === D.CHOOSE_OLDER
        && !(await diffRow(HN.id, HO.id)), show(cmp));
      const PV1 = await mkSet({ owner: U.pav3, division: 'paving', title: 'Sample Paving Plans Rev 1', word: 'ZEBRAPV1DF', n: 1 });
      const both = await act(U.t3p1, 'plan_replaces', { id: ELSE.id, older: PV1.id });
      assert('a level 3 of the newer set who only reads the older one (Paving level 1): 403, rights on both are needed; nothing tied',
        both.statusCode === 403 && both.body.error === D.BOTH_NEEDED && (await replaces(ELSE.id)) === null, show(both));
    });

    await part('Prices written with no currency sign, and names on the sheets: never in the comparison', async () => {
      needD();
      const PO = await mkSet({ title: 'Sample Priced Plans Rev 1', word: 'ZEBRAPODF', n: 1 });
      const PN = await mkSet({ title: 'Sample Priced Plans Rev 2', word: 'ZEBRAPNDF', n: 1 });
      await land(PO, 1, { sheet_kind: 'plan', title_block: tb('C-101'),
        notes: [{ label: 'NOTE 1', text: 'MOBILIZATION 1 LS @ 4,500.00 PER BID FORM.' }, { label: 'NOTE 2', text: 'CHECKED BY AVERY PLACEHOLDER, P.E.' }],
        stated_quantities: [{ item: 'MOBILIZATION', as_written: '1 LS @ 4,500.00' }, { item: 'SILT FENCE', as_written: '350 LF at 3.25/LF' }] });
      await land(PN, 1, { sheet_kind: 'plan', title_block: tb('C-101'),
        notes: [{ label: 'NOTE 1', text: 'MOBILIZATION 1 LS @ 5,500.00 PER BID FORM.' }, { label: 'NOTE 2', text: 'CHECKED BY JORDAN SAMPLETON, P.E.' }],
        stated_quantities: [{ item: 'MOBILIZATION', as_written: '1 LS @ 5,500.00' }, { item: 'TOPSOIL', as_written: '1,000 SY' }] });
      const tie = await act(U.l3, 'plan_replaces', { id: PN.id, older: PO.id });
      const go = await act(U.l3, 'plan_diff', { id: PN.id });
      MODEL.calls = [];
      await drain();
      const g = await getDiff(U.l1, PN.id);
      const v = g.body && g.body.diff;
      const c101 = v && v.sections && v.sections.sheets.find(x => x.number === 'C-101');
      assert('(tied, compared and written: C-101 changed, the silt fence no longer stated)', tie.statusCode === 200 && go.statusCode === 200 && v.state === 'ready'
        && c101 && c101.state === 'changed' && c101.changes.some(t => /SILT FENCE/.test(t)), show(g));
      const PRICE = /4,500|5,500|4500|5500|3\.25/;
      const NAME = /AVERY|PLACEHOLDER|JORDAN|SAMPLETON/i;
      const text = JSON.stringify(g.body);
      assert('the answer: no price written on the sheets, no name', !PRICE.test(text) && !NAME.test(text), (text.match(/.{0,60}(4,500|5,500|3\.25|AVERY|JORDAN).{0,60}/i) || [''])[0]);
      const sent = MODEL.calls.filter(x => x.label === 'plan-diff').map(x => x.params.messages[0].content[0].text).join('\n');
      assert('what the model was sent: neither', sent.length > 0 && !PRICE.test(sent) && !NAME.test(sent), (sent.match(/.{0,60}(4,500|5,500|3\.25|AVERY|JORDAN).{0,60}/i) || [''])[0]);
      const stored = JSON.stringify((await diffRow(PN.id, PO.id)) || {});
      assert('what is stored: neither', !PRICE.test(stored) && !NAME.test(stored), (stored.match(/.{0,60}(4,500|5,500|3\.25|AVERY|JORDAN).{0,60}/i) || [''])[0]);
    });

    await part('Out of date when either set is read again', async () => {
      needD();
      await land(OLD, 2, { ...OLD_RECS[2], notes: [{ text: 'A NOTE ADDED ON THE OLDER SET.' }] });
      const g = await getDiff(U.l1, NEW.id);
      assert('a sheet of the older set read again: out of date', g.body.diff.state === 'ready' && g.body.diff.stale === true, show(g));
      // "Compare again" offered to a level 3 only while the company's reader
      // is on (with it off, pressing it is refused).
      const on1 = (await getDiff(U.l3, NEW.id)).body.diff.canStart;
      await q('UPDATE mathis_plan_reader SET enabled = FALSE WHERE company_code = $1', [CO]);
      let off, refused;
      try {
        off = (await getDiff(U.l3, NEW.id)).body.diff.canStart;
        refused = await act(U.l3, 'plan_diff', { id: NEW.id });
      } finally { await q('UPDATE mathis_plan_reader SET enabled = TRUE WHERE company_code = $1', [CO]); }
      assert('the reader off: "Compare again" not offered to the level 3 (pressing it is refused, 409); on: offered',
        on1 === true && off === false && refused.statusCode === 409 && (await getDiff(U.l3, NEW.id)).body.diff.canStart === true, JSON.stringify({ on1, off, refused: show(refused) }));
      const go = await act(U.l3, 'plan_diff', { id: NEW.id });
      assert('"Compare again": queued', go.statusCode === 200 && go.body.queued === true, show(go));
      await drain();
      const g2 = await getDiff(U.l1, NEW.id);
      assert('written again: current', g2.body.diff.state === 'ready' && g2.body.diff.stale === false, show(g2));
    });

    await part('Search leaves out a set that a newer one replaces, for whoever can read the newer one', async () => {
      needD();
      const both = await searchIds(U.l3, 'COMMONWORDDF');
      assert('a word on both sets: only the newer set found', both.includes(NEW.id) && !both.includes(OLD.id), JSON.stringify(both));
      const only = await searchIds(U.l3, 'ZEBRAOLDDF');
      assert('a word only the older set has: not found either (the newer set says what it said)', !only.includes(OLD.id), JSON.stringify(only));
      await q("UPDATE mathis_library_docs SET min_level = 'full' WHERE id = $1", [NEW.id]);
      const l1 = await searchIds(U.l1, 'ZEBRAOLDDF');
      assert('a login who cannot read the newer set: the older one is found', l1.includes(OLD.id), JSON.stringify(l1));
      await q("UPDATE mathis_library_docs SET min_level = 'basic' WHERE id = $1", [NEW.id]);
      await q("UPDATE mathis_plan_sets SET stage = 'uploading' WHERE doc_id = $1", [NEW.id]);
      const unfinished = await searchIds(U.l3, 'ZEBRAOLDDF');
      await q("UPDATE mathis_plan_sets SET stage = 'ready' WHERE doc_id = $1", [NEW.id]);
      assert('a newer set not finished: hides nothing', unfinished.includes(OLD.id), JSON.stringify(unfinished));
      await q('UPDATE mathis_plan_sets SET replaces_doc_id = $1 WHERE doc_id = $2', [NEW.id, OLD.id]);
      const cyc = await searchIds(U.l3, 'COMMONWORDDF');
      await q('UPDATE mathis_plan_sets SET replaces_doc_id = NULL WHERE doc_id = $1', [OLD.id]);
      assert('two sets naming each other (never made by the endpoint): neither hidden', cyc.includes(NEW.id) && cyc.includes(OLD.id), JSON.stringify(cyc));
      // Two people tying revisions at the same moment can close a longer loop.
      await q('UPDATE mathis_plan_sets SET replaces_doc_id = $1 WHERE doc_id = $2', [ELSE.id, OLD.id]);
      await q('UPDATE mathis_plan_sets SET replaces_doc_id = $1 WHERE doc_id = $2', [NEW.id, ELSE.id]);
      const ring = await searchIds(U.l3, 'COMMONWORDDF');
      await q('UPDATE mathis_plan_sets SET replaces_doc_id = NULL WHERE doc_id = ANY($1)', [[OLD.id, ELSE.id]]);
      assert('three sets replacing one another in a ring: none of the three hidden', [NEW.id, OLD.id, ELSE.id].every(x => ring.includes(x)), JSON.stringify(ring));
      const other = await lib.searchLibrary(sql, U.other.authz, 'COMMONWORDDF', {});
      assert('another company: nothing of ours', !(other.results || []).some(x => [OLD.id, NEW.id].includes(x.documentId)));
    });

    await part('Untied, and an older set deleted: counted as none, never a dead end', async () => {
      needD();
      const clear = await act(U.l3, 'plan_replaces', { id: NEW.id, older: null });
      assert('untied by the level 3: no older set, the older set found by search again', clear.statusCode === 200 && (await replaces(NEW.id)) === null
        && (await searchIds(U.l3, 'ZEBRAOLDDF')).includes(OLD.id), show(clear));
      await act(U.l3, 'plan_replaces', { id: NEW.id, older: OLD.id });
      await land(NEW, 2, { ...NEW_RECS[2], notes: [{ text: 'CHANGED ONCE MORE.' }] });
      const go = await act(U.l3, 'plan_diff', { id: NEW.id });
      assert('(asked to compare again, and it waits)', go.statusCode === 200 && go.body.queued === true, show(go));
      const del = await call({ method: 'DELETE', token: U.l3.token, query: { id: String(OLD.id) } });
      assert('(the older set deleted by the level 3)', del.statusCode === 200, show(del));
      const g = await getDiff(U.l1, NEW.id);
      assert('the newer set\'s revisions: no older set, 200 (never a 404 for the set that is still there)', g.statusCode === 200 && g.body.diff.replaces === null, show(g));
      MODEL.calls = [];
      await drain();
      const rv = await diffRow(NEW.id, OLD.id);
      assert('the comparison that waited on it: failed in plain words when the cron took it, no call made', rv && rv.status === 'failed' && rv.error === D.FAIL.older_gone
        && !MODEL.calls.some(c => c.label === 'plan-diff'), JSON.stringify(rv && { s: rv.status, e: rv.error }));
      await drain(2);
      assert('…and not taken again', (await diffRow(NEW.id, OLD.id)).status === 'failed');
    });

    await part('Nothing anyone was answered holds an amount; every statement kept to the caller\'s company', async () => {
      const bad = ANSWERS.flatMap(a => moneyIn(a.body).map(x => `${a.what} ${x}`));
      assert(`none of the ${ANSWERS.length} answers carries a money key or a "$"`, ANSWERS.length > 20 && bad.length === 0, bad.slice(0, 5).join(' | '));
      assert('no statement on a library or plan table went without the caller\'s company, or with another', EXPECT.violations.length === 0, EXPECT.violations.slice(0, 3).join(' | '));
    });
  } finally {
    jobsData._deps.jobDivision = realJobDivision;
    try {
      await q('DELETE FROM mathis_library_docs WHERE company_code = ANY($1)', [[CO, CO2]]);
      await q('DELETE FROM mathis_plan_spend WHERE company_code = ANY($1)', [[CO, CO2]]);
      await q('DELETE FROM mathis_plan_reader WHERE company_code = ANY($1)', [[CO, CO2]]);
      await q("DELETE FROM users WHERE username LIKE 'df-%'");
      await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]);
    } catch (e) { console.error('cleanup:', e.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error('\nharness error:', err); process.exit(1); });
