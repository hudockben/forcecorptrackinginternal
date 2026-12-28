#!/usr/bin/env node
'use strict';
/**
 * The plan reader's cron, end to end against a real Postgres: the handler
 * api/cron/plan-reader.js (its secret, its switch), a run of
 * api/lib/plan-queue.js reading a whole set with stand-ins for the renderer
 * and the reader, what Mathis then reads and finds (read_library_document,
 * search_library), how many calls and drawings run at once, the run's clock;
 * and the two things around it that are configuration: vercel.json (the
 * cron and its function) and the Mathis prompt's plan lines.
 *
 * Run: node scripts/test-plan-cron.js
 *      PG_TEST_URL (default postgres://fct_test_user:test@127.0.0.1:5432/fct_plancron_test)
 *      names the database, which must exist (owned by fct_test_user); this
 *      file applies auth-schema.sql and neon-schema.sql to it itself. It
 *      creates and removes a company of its own (PCA) and refuses a database
 *      whose name lacks "test".
 *
 * Nothing here reaches a model, a browser or the network.
 */

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const root = p => path.resolve(__dirname, '..', p);

delete process.env.ANTHROPIC_API_KEY;
delete process.env.PLAN_READER_ENABLED;
delete process.env.CRON_SECRET;
process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-plan-cron';
process.env.DATABASE_URL = 'postgres://plancron:test@ep-plancron-test.us-east-2.aws.neon.tech/neondb';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const section = name => console.log(`\n${name}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const REAL = { error: console.error, info: console.info };
let quietDepth = 0;
async function quiet(fn) {
  if (quietDepth++ === 0) { console.error = () => {}; console.info = () => {}; }
  try { return await fn(); } finally { if (--quietDepth === 0) { console.error = REAL.error; console.info = REAL.info; } }
}
function mkRes() {
  const res = { statusCode: null, body: null, headers: {} };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = () => res;
  return res;
}

// ── No database: the prompt and the deployment's configuration ──────────
function configSections() {
  section('The Mathis prompt: plan quantities as written, never a reading price');
  let SYSTEM = '';
  try { SYSTEM = require(root('api/ai/mathis.js')).SYSTEM || ''; } catch (err) { SYSTEM = ''; }
  assert('plan quantities are as written on the sheets, never measured; name the sheet and where on it; never add callouts from different sheets into a total',
    /Plan quantities are as written on the sheets, never measured/.test(SYSTEM) && /name the sheet \(number and title\) and where on it/.test(SYSTEM)
      && /never add callouts from different sheets into a total/.test(SYSTEM), SYSTEM.slice(SYSTEM.indexOf('OUTSIDE DOCUMENTS'), SYSTEM.indexOf('OUTSIDE DOCUMENTS') + 200));
  assert('…a sheet marked "text layer only": its drawn notes have not been read', /marked "text layer only", say its drawn notes have not been read/.test(SYSTEM));
  assert('…and never quote what reading plan sheets costs', /Never quote what reading plan sheets costs/.test(SYSTEM));
  assert('…the first step\'s "read from their text layer only so far" line is gone', !/have been read from their text layer only so far/.test(SYSTEM));

  section('vercel.json: the reader\'s cron and its function');
  const vj = JSON.parse(fs.readFileSync(root('vercel.json'), 'utf8'));
  const fn = vj.functions && vj.functions['api/cron/plan-reader.js'];
  const cron = (vj.crons || []).find(c => c.path === '/api/cron/plan-reader');
  assert('every five minutes (no self-trigger)', cron && cron.schedule === '*/5 * * * *', JSON.stringify(cron));
  assert('2 GB and 300 seconds, with api/** and unpdf\'s pdf.js files (the renderer reads them from disk) bundled',
    fn && fn.memory === 2048 && fn.maxDuration === 300 && /api\/\*\*/.test(fn.includeFiles || '') && /node_modules\/unpdf\/dist\/\*\.mjs/.test(fn.includeFiles || ''),
    JSON.stringify(fn));
  const keys = Object.keys(vj.functions || {});
  assert('…listed before the catch-all api/**/*.js entry', keys.indexOf('api/cron/plan-reader.js') >= 0 && keys.indexOf('api/cron/plan-reader.js') < keys.indexOf('api/**/*.js'), keys.join());
  const dist = path.join(root('node_modules'), 'unpdf', 'dist');
  const want = ['pdfjs.mjs', 'pdfjs-decoders.mjs', 'pdfjs-loader.mjs'];
  assert('…and the files that pattern names are there to bundle', want.every(f => fs.existsSync(path.join(dist, f))), fs.readdirSync(dist).join());
}

const realNeon = require('@neondatabase/serverless');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const lib     = require(root('api/lib/mathis-library.js'));
const plans   = require(root('api/lib/mathis-plans.js'));
const libHandler = require(root('api/ai/mathis-library.js'));
let queue = null, cron = null;
try { queue = require(root('api/lib/plan-queue.js')); } catch (err) { console.error(`  (api/lib/plan-queue.js could not be loaded: ${err.message})`); }
try { cron = require(root('api/cron/plan-reader.js')); } catch (err) { console.error(`  (api/cron/plan-reader.js could not be loaded: ${err.message})`); }
lib._deps.docOcr = () => ({ ocrDocument: async () => { throw new Error('the scan reader must never be reached'); } });

const CO = 'PCA';
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('stand-in preview')]);

// Stand-ins for the reader lane: each sheet's record carries a word found
// nowhere else (ZQXSHEET<seq>), and sheet 4 has two spots it was unsure of.
const READ = { live: 0, maxLive: 0, calls: 0, delay: 0, fn: null };
const PR = {
  READ_MODEL: 'claude-opus-5-5', READ_EFFORT: 'medium', RECORD_VERSION: 1, TILE_MODE_WORDS: 2500, RECORD_SCHEMA: {},
  estimateSheet: () => ({ cents: 30, inputTokens: 9000, outputTokens: 3000, mode: 'whole' }),
  async readSheet(o) {
    READ.calls++; READ.live++; READ.maxLive = Math.max(READ.maxLive, READ.live);
    try {
      if (READ.fn) return await READ.fn(o);
      if (READ.delay) await sleep(READ.delay);
      const unsure = o.sheet.seq === 4 ? [{ index: 0, what: 'a dimension', read_as: '1?', box: { x: 1, y: 1, w: 1, h: 1 } }, { index: 1, what: 'a note', read_as: 'S?', box: { x: 2, y: 2, w: 1, h: 1 } }] : [];
      return { record: { title_block: {}, notes: [`KEYED NOTE 1: ZQXSHEET${o.sheet.seq} INSTALL 6 INCH UNDERDRAIN.`], unsure }, usage: [], costCents: 12, calls: 1 };
    } finally { READ.live--; }
  },
  zoomItems: rec => (rec && Array.isArray(rec.unsure) ? rec.unsure : []).slice(0, 6),
  async zoomRead(o) { return { fixes: o.items.map(i => ({ index: i.index, text: `ZOOMFIX${i.index}` })), usage: [], costCents: 2 }; },
  applyZoom: (rec, fixes) => ({ ...rec, unsure: [], notes: [...rec.notes, ...fixes.map(f => f.text)] }),
  recordToText: (rec, { header }) => [header, ...((rec && rec.notes) || [])].join('\n'),
  scrubRecord: r => r,
};
plans._deps.planRead = () => PR;
const RENDER = { opened: 0, closed: 0, sheets: 0, crops: 0, live: 0, maxLive: 0 };
const RENDER_MOD = {
  async openRenderer() {
    RENDER.opened++;
    return {
      async renderSheet() {
        RENDER.sheets++; RENDER.live++; RENDER.maxLive = Math.max(RENDER.maxLive, RENDER.live);
        try {
          await sleep(5);
          return { sheetIn: { w: 36, h: 24 }, overview: {}, tiles: [], textLines: [], density: { strokes: 3000, estWords: 300 }, inkFraction: 0.05,
            blank: false, imageOnly: false, preview: JPEG, ms: 5 };
        } finally { RENDER.live--; }
      },
      async renderCrops(o) { RENDER.crops++; return o.boxes.map(() => ({ mediaType: 'image/png', data: Buffer.from('c'), width: 9, height: 9, dpi: 250, tokens: 1 })); },
      async close() { RENDER.closed++; },
    };
  },
};
const STUBS = { render: () => RENDER_MOD, read: () => PR, modelCall: () => ({ client: () => ({}) }), launch: () => undefined };

(async () => {
  configSections();
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_plancron_test';
  const dbName = (URL.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  const pool = new Pool({ connectionString: URL, max: 12 });
  const q = (text, values) => pool.query(text, values).then(r => r.rows);
  const STATS = { count: 0 };
  const RAW = { rowMode: 'array', types: { getTypeParser: () => v => v } };
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const { query, params } = JSON.parse(init.body);
    STATS.count++;
    let body, status = 200;
    try {
      const r = await pool.query({ text: query, values: params, ...RAW });
      body = JSON.stringify({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
    } catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };
  const sql = realNeon.neon(process.env.DATABASE_URL);

  async function part(name, fn) {
    section(name);
    try { await fn(); } catch (err) { assert(`${name}: ran to the end`, false, err && err.stack); }
  }
  const need = () => { if (!queue || !cron) throw new Error('the reader\'s queue or cron is missing'); };
  const runCron = async (headers = { authorization: 'Bearer cron-test-secret' }) => {
    const res = mkRes();
    await quiet(() => cron({ method: 'GET', headers, query: {} }, res));
    return res;
  };
  const libCall = async ({ method = 'GET', query = {}, body, token }) => {
    const res = mkRes();
    await quiet(() => libHandler({ method, headers: { authorization: `Bearer ${token}` }, query, body }, res));
    return res;
  };

  try {
    // The schema, as a deploy applies it.
    const statementsIn = file => fs.readFileSync(root(file), 'utf8')
      .split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
      .split(';').map(s => s.trim()).filter(Boolean);
    for (const s of [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')]) await pool.query(s);

    await q('DELETE FROM companies WHERE code = $1', [CO]);
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Cron A', '{turf}')", [CO]);
    await q("DELETE FROM users WHERE username LIKE 'pc-%'");
    const u = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ('pc-l3', $1, 'x', 'level3', $2) RETURNING id`,
      [CO, JSON.stringify({ turf: 'level3' })]))[0];
    const L3 = { id: Number(u.id), token: jwt.sign({ userId: Number(u.id), username: 'pc-l3', companyCode: CO }, process.env.JWT_SECRET) };
    const authz = { userId: L3.id, username: 'pc-l3', companyCode: CO, role: 'level3', divisionRoles: { turf: 'level3' }, allowedDivisions: ['turf'] };

    let made = 0;
    async function mkSet(n, title = `Cron set ${++made}`) {
      const d = (await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
          content_type, kind, size_bytes, part_count, status, pages)
        VALUES ($1, $2, 'Owner', 'division', 'turf', 'basic', $3, $3, $4, 'plans', 1000, 0, 'ready', $5) RETURNING id`, [CO, L3.id, title, lib.PLAN_CONTENT_TYPE, n]))[0];
      const docId = Number(d.id);
      await q('INSERT INTO mathis_plan_sets (doc_id, company_code, stage, sheet_count, total_bytes, chunk_layout) VALUES ($1, $2, \'ready\', $3, 1000, 2)', [docId, CO, n]);
      const rows = [];
      for (let i = 1; i <= n; i++) {
        const bytes = Buffer.from(`%PDF-1.7 stand-in ${docId}-${i}`);
        const text = `GENERAL NOTES SHEET ${i}. REMOVE EXISTING TURF.`;
        const r = (await q(`INSERT INTO mathis_plan_sheets (doc_id, company_code, seq, source_name, size_bytes, sha256, part_count, width_pt, height_pt,
            rotation, text_words, text_layer, sheet_number, sheet_title, status)
          VALUES ($1, $2, $3, $4, $5, $6, 1, 2592, 1728, 0, 20, $7, $8, $9, 'stored') RETURNING id`,
        [docId, CO, i, `sheet-${i}.pdf`, bytes.length, sha256(bytes), text, `L-${100 + i}`, `SHEET ${i} LAYOUT`]))[0];
        await q('INSERT INTO mathis_plan_sheet_parts (sheet_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [r.id, CO, bytes]);
        rows.push({ id: Number(r.id), seq: i, sheet_number: `L-${100 + i}`, sheet_title: `SHEET ${i} LAYOUT`, text_layer: text, scan: false, problem: null, text_cut: false, record: null });
      }
      const chunks = plans._test.chunksFor(title, rows);
      for (const c of chunks) await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, $4, $5)', [docId, CO, c.chunkNo, c.page, c.body]);
      return { id: docId, title };
    }
    const start = async id => libCall({ method: 'POST', token: L3.token, body: { action: 'plan_read', id } });
    const clean = async () => {
      await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
      await q('DELETE FROM mathis_plan_spend WHERE company_code = $1', [CO]);
      Object.assign(READ, { live: 0, maxLive: 0, calls: 0, delay: 0, fn: null });
      Object.assign(RENDER, { opened: 0, closed: 0, sheets: 0, crops: 0, live: 0, maxLive: 0 });
    };

    await part('The handler: its secret, then the switch, before the database', async () => {
      need();
      let r = await runCron();
      assert('no CRON_SECRET: 503 Not configured', r.statusCode === 503 && r.body.error === 'Not configured.', JSON.stringify(r.body));
      process.env.CRON_SECRET = 'cron-test-secret';
      r = await runCron({ authorization: 'Bearer wrong' });
      assert('the wrong bearer: 401', r.statusCode === 401, JSON.stringify(r.body));
      const before = STATS.count;
      r = await runCron();
      assert('PLAN_READER_ENABLED unset: 200 { ok, off: true } and not one statement sent', r.statusCode === 200 && r.body.ok === true && r.body.off === true && STATS.count === before,
        JSON.stringify({ body: r.body, statements: STATS.count - before }));
      process.env.PLAN_READER_ENABLED = '1';
      const url = process.env.DATABASE_URL;
      delete process.env.DATABASE_URL;
      r = await runCron();
      process.env.DATABASE_URL = url;
      assert('switched on with no database configured: 503', r.statusCode === 503, JSON.stringify(r.body));
    });

    await part('Nothing queued: one cheap query, no browser', async () => {
      need();
      await clean();
      Object.assign(queue._deps, STUBS);
      await q("INSERT INTO mathis_plan_reader (company_code, enabled) VALUES ($1, TRUE) ON CONFLICT (company_code) DO UPDATE SET enabled = TRUE, daily_cap_cents = 10000", [CO]);
      await mkSet(2);
      const before = STATS.count;
      const hourly = queue.sweepDue(Date.now());
      const r = await runCron();
      const sent = STATS.count - before;
      // The review step adds its claim; the hourly sweep its review upkeep.
      const most = 2 + (hourly || queue.sweepDue(Date.now()) ? 2 : 0);
      assert('200, nothing claimed, no browser opened, at most the claim, the review\'s claim, and an hourly sweep with the review upkeep sent',
        r.statusCode === 200 && r.body.ok === true && r.body.claimed === 0 && r.body.browsers === 0 && RENDER.opened === 0 && sent <= most,
        JSON.stringify({ body: r.body, sent, most }));
      assert('…and its answer carries no amount (the cents stay in the log)', !Object.keys(r.body).some(k => /cent|cost|spend|spent/i.test(k)), Object.keys(r.body).join());
    });

    await part('A whole set read by the cron, then what Mathis reads and finds', async () => {
      need();
      await clean();
      const S = await mkSet(5, 'Field lighting set');
      const st = await start(S.id);
      assert('(queued by "Read every sheet")', st.statusCode === 200 && st.body.queued === 5, JSON.stringify(st.body));
      const r = await runCron();
      const rows = await q('SELECT seq, status, step, zoomed, record_version, claim_token, reserved_cents FROM mathis_plan_sheets WHERE doc_id = $1 ORDER BY seq', [S.id]);
      assert('one run reads every sheet, and the zoom read sheet 4 asked for, with one browser, opened once and closed',
        r.statusCode === 200 && r.body.read === 5 && r.body.zoomed === 1 && rows.every(x => x.status === 'read' && x.step === 'read' && x.zoomed && Number(x.record_version) === 1 && !x.claim_token && Number(x.reserved_cents) === 0)
          && RENDER.opened === 1 && RENDER.closed === 1 && RENDER.sheets === 5 && RENDER.crops === 1 && r.body.browsers === 1,
        JSON.stringify({ body: r.body, rows, RENDER }));
      const ch = await q('SELECT chunk_no, page, body FROM mathis_library_chunks WHERE doc_id = $1 ORDER BY chunk_no', [S.id]);
      const idx = ch.filter(c => c.page === null);
      assert('the index is rewritten once nothing is left to read: every sheet read from its pictures',
        idx.length >= 1 && idx[0].chunk_no === 1 && /Every sheet was read from the sheet's pictures/.test(idx[0].body) && (idx[0].body.match(/read from its pictures/g) || []).length === 5,
        idx.map(c => c.body).join(' / ').slice(0, 400));
      assert('each sheet\'s chunks from its record: seq k at k×1000.., page its place, the header saying how it was read and that nothing is measured',
        [1, 2, 3, 4, 5].every(k => {
          const mine = ch.filter(c => c.page === k);
          return mine.length >= 1 && mine.every((c, j) => c.chunk_no === k * 1000 + j) && mine[0].body.includes(`ZQXSHEET${k}`)
            && mine[0].body.startsWith(`Plan set "Field lighting set", sheet L-${100 + k}`) && mine[0].body.includes('Quantities are as written on the sheet; none are measured.');
        }) && ch.filter(c => c.page === 4)[0].body.includes('ZOOMFIX1'),
        JSON.stringify(ch.map(c => [c.chunk_no, c.page, c.body.slice(0, 90)])));
      const doc = (await libCall({ token: L3.token, query: { id: String(S.id) } })).body.document;
      assert('the set\'s document: reading done, 5 read, marked read from pictures, no longer text only',
        doc.plan.reading.state === 'done' && doc.plan.reading.read === 5 && doc.ocr === true && doc.plan.textOnly === false, JSON.stringify({ reading: doc.plan.reading, ocr: doc.ocr }));
      const read = await lib.readDocument(sql, authz, S.id, { maxChars: 20000 });
      const at = k => read.text.indexOf(`[sheet ${k}]`);
      assert('read_library_document: the index first, then sheets 1 to 5 in order, each from what was read',
        read && /^Sheet index of the plan set "Field lighting set"/.test(read.text) && [1, 2, 3, 4, 5].every((k, i, a) => at(k) > 0 && (i === 0 || at(k) > at(a[i - 1])))
          && read.text.indexOf('ZQXSHEET3') > at(3) && read.text.indexOf('ZQXSHEET3') < at(4),
        read && read.text.slice(0, 600));
      const found = await lib.searchLibrary(sql, authz, 'ZQXSHEET3');
      assert('search_library finds a word only the reader saw, on the right sheet (page 3, its chunk 3000..)',
        found.results.length === 1 && found.results[0].documentId === S.id && found.results[0].page === 3 && found.results[0].chunkNo >= 3000 && found.results[0].chunkNo < 4000
          && found.results[0].downloadable === false,
        JSON.stringify(found.results));
      const pv = await q('SELECT count(*)::int AS n FROM mathis_plan_previews p JOIN mathis_plan_sheets s ON s.id = p.sheet_id WHERE s.doc_id = $1', [S.id]);
      assert('…and every sheet\'s preview was kept', pv[0].n === 5);
    });

    await part('After reading, the review: written by a later run; the cron\'s answer still has no amount', async () => {
      need();
      await clean();
      // The review is new: on an older checkout this part fails here.
      const review = require(root('api/lib/plan-review.js'));
      const asked = [];
      review._deps.modelCall = {
        async streamCall(o) {
          asked.push(o);
          return { message: { content: [{ type: 'text', text: JSON.stringify({ specs: [{ text: 'Sod over 4 inch topsoil.', sheets: ['S1'] }], issues: [], trades: [] }) }] },
            stopReason: 'end_turn', usage: [{ model: 'claude-opus-5-5', input: 4000, output: 900 }], usageComplete: true };
        },
        mapApiError: () => ({ reason: 'failed' }),
      };
      try {
        const S = await mkSet(3, 'Reviewed set');
        await start(S.id);
        let r = await runCron();
        assert('(read by the first run, the review not yet written: the set was read just now)', r.body.read === 3 && r.body.reviews === 0 && asked.length === 0, JSON.stringify(r.body));
        await q("UPDATE mathis_plan_sheets SET read_at = NOW() - interval '11 minutes' WHERE doc_id = $1", [S.id]);
        r = await runCron();
        const rv = (await q('SELECT status, cost_cents FROM mathis_plan_reviews WHERE doc_id = $1', [S.id]))[0];
        assert('ten quiet minutes later: one call, the review written', r.statusCode === 200 && r.body.reviews === 1 && asked.length === 1 && rv && rv.status === 'ready',
          JSON.stringify({ body: r.body, rv }));
        assert('…and the cron\'s answer carries no amount, nothing held or spent, no tokens', !Object.keys(r.body).some(k => /cent|cost|spend|spent|reserv|token/i.test(k))
          && !/\$/.test(JSON.stringify(r.body)), JSON.stringify(r.body));
      } finally { review._deps.modelCall = null; }
    });

    await part('About six calls at once, one drawing at a time', async () => {
      need();
      await clean();
      const S = await mkSet(9, 'Nine sheets');
      await start(S.id);
      READ.delay = 150;
      const out = await quiet(() => queue.runQueue(sql, { sweep: false }));
      const rows = await q('SELECT status FROM mathis_plan_sheets WHERE doc_id = $1', [S.id]);
      assert('all nine read; never more than six calls out at once (and more than one), never two drawings at once',
        rows.every(x => x.status === 'read') && READ.maxLive <= queue.IN_FLIGHT_MAX && READ.maxLive >= 3 && RENDER.maxLive === 1 && out.browsers === 1,
        JSON.stringify({ maxCalls: READ.maxLive, maxDrawings: RENDER.maxLive, out }));
    });

    await part('The run\'s clock: no new sheet after the start-by time, nothing left claimed', async () => {
      need();
      await clean();
      const S = await mkSet(9, 'Clocked');
      await start(S.id);
      READ.delay = 400;
      const out = await quiet(() => queue.runQueue(sql, { sweep: false, startNewMs: 250, minCallMs: 0 }));
      const rows = await q('SELECT status, attempts FROM mathis_plan_sheets WHERE doc_id = $1 ORDER BY seq', [S.id]);
      const read = rows.filter(x => x.status === 'read').length, queued = rows.filter(x => x.status === 'queued');
      assert('the sheets started in time are read; the rest wait for the next run, untried; none is left being read',
        read >= 1 && read <= queue.IN_FLIGHT_MAX && read + queued.length === 9 && queued.every(x => Number(x.attempts) === 0) && !rows.some(x => x.status === 'reading'),
        JSON.stringify({ rows, out }));
    });

    await part('Switched on, but not for this company; and no API key', async () => {
      need();
      await clean();
      const S = await mkSet(2, 'Not for us');
      await start(S.id);
      await q('UPDATE mathis_plan_reader SET enabled = FALSE WHERE company_code = $1', [CO]);
      let r = await runCron();
      assert('the company\'s reader off: nothing claimed, no browser', r.statusCode === 200 && r.body.claimed === 0 && RENDER.opened === 0, JSON.stringify(r.body));
      await q('UPDATE mathis_plan_reader SET enabled = TRUE WHERE company_code = $1', [CO]);
      queue._deps.modelCall = () => require(root('api/lib/model-call.js'));
      r = await runCron();
      queue._deps.modelCall = STUBS.modelCall;
      const rows = await q('SELECT status FROM mathis_plan_sheets WHERE doc_id = $1', [S.id]);
      assert('no ANTHROPIC_API_KEY (the real model-call.js): nothing claimed, nothing spent, the sheets still queued',
        r.statusCode === 200 && r.body.notConfigured === true && r.body.claimed === 0 && rows.every(x => x.status === 'queued') && RENDER.opened === 0, JSON.stringify(r.body));
    });
  } finally {
    await q('DELETE FROM companies WHERE code = $1', [CO]).catch(() => {});
    await q("DELETE FROM users WHERE username LIKE 'pc-%'").catch(() => {});
    await pool.end().catch(() => {});
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
