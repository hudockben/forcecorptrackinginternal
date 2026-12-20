#!/usr/bin/env node
'use strict';
/**
 * Smoke test for /api/bid-items.
 *
 * Run: node scripts/test-bid-items-endpoint.js
 *
 * Asserts the per-bid-item PUT endpoint:
 *  - rejects invalid auth, query params, and body shapes
 *  - enforces division access per projectKey prefix
 *  - normalises field types correctly
 *  - issues the expected SQL (jsonb_agg replace OR || append, then index
 *    _ts bump, then the mirror upsert)
 *  - returns 404 when the project blob doesn't exist
 *  - tolerates a normalised-mirror failure without surfacing it
 *
 * No DB required — the neon driver is mocked and queries are captured
 * as strings so we can pattern-match the SQL shape.
 */

const path = require('path');
const Module = require('module');
// The build a current job page names on every request: the server takes a
// job's save from no older one (api/lib/page-rev.js).
const PAGE_REV = String(require('../api/lib/page-rev').MIN_PAGE_REV);
// The version of the job's record a line was read at: every line names one
// (api/lib/job-version.js; 400 without), and this stand-in's record is at it.
const BASE = '2026-12-01T00:00:00.000000Z';
// The real level rule, so the handler's level check is the real one (who may
// change a bid line at all is scripts/test-server-tier-gaps-sql.js).
const { mayEditBid: realMayEditBid, BID_PRICE_LEVELS, levelFor } = require('../api/lib/auth');

let passed = 0;
let failed = 0;

function assert(label, cond, detail) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`);
  }
}

// ─────────────────────────────────────────────────────────────────────
// Mock neon driver — captures each tagged-template SQL call so the
// tests can pattern-match the issued SQL. Each call returns an array
// (the postgres-driver shape used by the rest of the codebase).
// ─────────────────────────────────────────────────────────────────────
// lineBefore: what the blob UPDATE hands back as the line before the write;
// bidAfter: the bid a later read of the blob finds. poThrows: reading the
// job's purchase-order list fails. keyHolds: what the job's key holds, read
// when the UPDATE found no job there (undefined: no row at all).
// preRead: what the read of the line's stored copies finds, for a save below
// level 3 (rows of { kind, archived, lines }); lineAfter: the line as stored
// after the write; bidWritten: the whole bid as stored after it (handed back
// to a save that keeps prices, for the lines' weights).
function makeMockSql({ projectBlobExists = true, mirrorThrows = false, lineBefore, bidAfter, poThrows = false, keyHolds, preRead, lineAfter, bidWritten } = {}) {
  const calls = [];
  let mirrorCallSeen = false;
  function sql(strings, ...vals) {
    // Reconstruct the SQL string with $-style placeholders for capture.
    let str = '';
    strings.forEach((s, i) => {
      str += s;
      if (i < vals.length) str += `$${i + 1}`;
    });
    calls.push({ sql: str.trim(), values: vals });

    // Project blob UPDATE ... RETURNING 1
    if (/UPDATE app_data[\s\S]+RETURNING 1/i.test(str)) {
      if (!projectBlobExists) return Promise.resolve([]);
      const row = lineBefore === undefined ? { '?column?': 1 } : { found: 1, line_before: lineBefore };
      if (lineAfter !== undefined) row.line_after = lineAfter;
      if (bidWritten !== undefined) row.bid_after = bidWritten;
      return Promise.resolve([row]);
    }
    // The line's stored copies, read before a save below level 3, with the
    // record's version (the one the line names, unless a row says another)
    if (/SELECT jsonb_typeof\(a\.value\) AS kind/i.test(str)) {
      return Promise.resolve((preRead || []).map(r => Object.assign({ version: BASE }, r)));
    }
    // What the job's key holds, read after an UPDATE that found no job, with
    // its version (api/lib/job-version.js missAnswer)
    if (/^SELECT value(, to_char\(updated_at[^\n]*AS version)?\s+FROM app_data WHERE key = \$1$/i.test(str.trim())) {
      return Promise.resolve(keyHolds === undefined ? [] : [{ value: keyHolds, version: BASE }]);
    }
    // The bid as stored, read for a rename (step 6)
    if (/SELECT value->'bidItems' AS bid FROM app_data/i.test(str)) {
      return Promise.resolve([{ bid: bidAfter || [] }]);
    }
    // The division's purchase-order list (api/lib/bid-po-codes.js, step 6)
    if (vals.some(v => typeof v === 'string' && v.includes(':fct_purchase_orders:'))) {
      if (poThrows) return Promise.reject(new Error('connection reset'));
      return Promise.resolve([]);
    }
    // Index _ts UPDATE (no RETURNING)
    if (/jsonb_set\(\s*COALESCE\(value,\s*'\{"ids":\s*\[\]\}/i.test(str)) {
      return Promise.resolve([]);
    }
    // Mirror INSERT ... ON CONFLICT
    if (/INSERT INTO bid_items/i.test(str)) {
      mirrorCallSeen = true;
      if (mirrorThrows) return Promise.reject(new Error('mirror table missing column'));
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  }
  Object.defineProperty(sql, '_calls', { get: () => calls });
  Object.defineProperty(sql, '_mirrorSeen', { get: () => mirrorCallSeen });
  return sql;
}

// ─────────────────────────────────────────────────────────────────────
// Loader that swaps the endpoint's dependencies with our mocks. We use
// Module._resolveFilename to short-circuit the @neondatabase/serverless
// require so the endpoint never touches a real DB.
// ─────────────────────────────────────────────────────────────────────
function loadEndpoint({ sql, authPayload, divisionAllowed = true }) {
  // Clear the require cache for the endpoint and its deps so each test
  // gets a fresh module with our mocks injected.
  const endpointPath = path.resolve(__dirname, '../api/bid-items.js');
  const authPath     = path.resolve(__dirname, '../api/lib/auth.js');
  delete require.cache[endpointPath];
  delete require.cache[authPath];

  // Inject a fake auth module that returns the chosen payload.
  require.cache[authPath] = {
    id: authPath,
    filename: authPath,
    loaded: true,
    exports: {
      requireAuth: (req, res) => {
        if (authPayload === null) {
          res.status(401).json({ error: 'Unauthorized' });
          return null;
        }
        return authPayload;
      },
      hasDivisionAccess: () => divisionAllowed,
      divisionForKey: (key) => key && key.startsWith('fct_paving_') ? 'paving' : null,
      mayEditBid: realMayEditBid,
      // The real level rule over this stand-in's division access.
      mayPriceBid: (p, d) => divisionAllowed && (BID_PRICE_LEVELS[d] || []).includes(levelFor(p, d)),
    },
  };

  // Inject a fake neon module.
  const neonPath = require.resolve('@neondatabase/serverless');
  delete require.cache[neonPath];
  require.cache[neonPath] = {
    id: neonPath,
    filename: neonPath,
    loaded: true,
    exports: { neon: () => sql },
  };

  return require(endpointPath);
}

// ─────────────────────────────────────────────────────────────────────
// Minimal req/res mocks.
// ─────────────────────────────────────────────────────────────────────
function makeReq({ method = 'PUT', query = {}, body = {}, headers = {} } = {}) {
  // Each line names the version it was read at, as the pages send it.
  return { method, query, body: { baseVersion: BASE, ...body }, headers: { 'x-fct-page-rev': PAGE_REV, ...headers } };
}
function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(obj)   { this.body = obj; return this; },
    end()       { return this; },
  };
  return res;
}

// An admin in every division (an account with no per-division map is read by
// its account-wide role).
const goodAuth = { companyCode: 'forcecorp', userId: 'u1', role: 'admin' };

// ─────────────────────────────────────────────────────────────────────
// TESTS
// ─────────────────────────────────────────────────────────────────────

async function run() {
  console.log('\n[validation — auth / query / body]');

  // 1. Missing auth → 401
  {
    const sql = makeMockSql();
    const handler = loadEndpoint({ sql, authPayload: null });
    const req = makeReq({ query: { id: 'b1', projectId: 'p1', projectKey: 'fct_project_p1' } });
    const res = makeRes();
    await handler(req, res);
    assert('missing auth → 401', res.statusCode === 401);
  }

  // 2. Wrong method → 405 with Allow header
  {
    const sql = makeMockSql();
    const handler = loadEndpoint({ sql, authPayload: goodAuth });
    const req = makeReq({ method: 'POST', query: { id: 'b1', projectId: 'p1', projectKey: 'fct_project_p1' } });
    const res = makeRes();
    await handler(req, res);
    assert('POST → 405',                  res.statusCode === 405);
    assert('POST sets Allow: PUT header', res.headers['Allow'] === 'PUT');
  }

  // 3. OPTIONS preflight → 200 with CORS headers
  {
    const sql = makeMockSql();
    const handler = loadEndpoint({ sql, authPayload: null }); // OPTIONS short-circuits before auth
    const req = makeReq({ method: 'OPTIONS' });
    const res = makeRes();
    await handler(req, res);
    assert('OPTIONS → 200',                  res.statusCode === 200);
    assert('OPTIONS sets CORS Allow-Methods', /PUT/.test(res.headers['Access-Control-Allow-Methods'] || ''));
  }

  // 4. Missing query params → 400
  for (const missing of ['id', 'projectId', 'projectKey']) {
    const sql = makeMockSql();
    const handler = loadEndpoint({ sql, authPayload: goodAuth });
    const query = { id: 'b1', projectId: 'p1', projectKey: 'fct_project_p1' };
    delete query[missing];
    const res = makeRes();
    await handler(makeReq({ query, body: { bidItem: { id: 'b1' } } }), res);
    assert(`missing query.${missing} → 400`, res.statusCode === 400);
  }

  // 5. Probe-style projectKey → 400 (security: can't be used to write arbitrary blobs)
  {
    const probes = [
      'fct_intercompany_billing_entries',
      'fct_lists',
      'fct_projects_index',
      'fct_trend_x',
      '../etc/passwd',
      'fct_project_',                 // empty id
      'fct_project_../sneak',
    ];
    for (const projectKey of probes) {
      const sql = makeMockSql();
      const handler = loadEndpoint({ sql, authPayload: goodAuth });
      const req = makeReq({ query: { id: 'b1', projectId: 'p1', projectKey }, body: { bidItem: { id: 'b1' } } });
      const res = makeRes();
      await handler(req, res);
      assert(`reject projectKey "${projectKey}" → 400`, res.statusCode === 400);
      assert(`  no SQL issued for "${projectKey}"`,     sql._calls.length === 0);
    }
  }

  // 6. Body missing bidItem → 400
  {
    const sql = makeMockSql();
    const handler = loadEndpoint({ sql, authPayload: goodAuth });
    const res = makeRes();
    await handler(makeReq({ query: { id: 'b1', projectId: 'p1', projectKey: 'fct_project_p1' }, body: {} }), res);
    assert('missing body.bidItem → 400', res.statusCode === 400);
  }

  // 7. bidItem.id mismatch → 400
  {
    const sql = makeMockSql();
    const handler = loadEndpoint({ sql, authPayload: goodAuth });
    const res = makeRes();
    await handler(makeReq({
      query: { id: 'b1', projectId: 'p1', projectKey: 'fct_project_p1' },
      body:  { bidItem: { id: 'b2' } },
    }), res);
    assert('bidItem.id mismatch → 400', res.statusCode === 400);
  }

  // 8. Cross-division: paving key requires paving access
  {
    const sql = makeMockSql();
    const handler = loadEndpoint({ sql, authPayload: goodAuth, divisionAllowed: false });
    const req = makeReq({
      query: { id: 'b1', projectId: 'p1', projectKey: 'fct_paving_project_p1' },
      body:  { bidItem: { id: 'b1' } },
    });
    const res = makeRes();
    await handler(req, res);
    assert('division access denied → 403', res.statusCode === 403);
    assert('  no SQL issued',              sql._calls.length === 0);
  }

  console.log('\n[happy path — turf project]');
  {
    const sql = makeMockSql({ projectBlobExists: true });
    const handler = loadEndpoint({ sql, authPayload: goodAuth });
    const bidItem = {
      id: 'b1', cost_code: 'Tennis Paving', sub_code: 'Court Surface',
      description: 'Asphalt subbase', quantity: '3521', unit: 'SY',
      unit_cost: '20.53', status: 'Active',
      start_date: '2026-05-15', target_date: '2026-05-18',
      is_complete: false, change_orders: [],
    };
    const res = makeRes();
    await handler(makeReq({
      query: { id: 'b1', projectId: 'p1', projectKey: 'fct_project_p1' },
      body:  { bidItem, ts: 1747300000000 },
    }), res);
    assert('happy path → 200',           res.statusCode === 200);
    assert('returns ok:true',            res.body && res.body.ok === true);
    assert('issued 4 SQL statements',    sql._calls.length === 4,
           `actual count=${sql._calls.length}`);
    // 1st: project blob jsonb_set
    assert('1st SQL updates app_data project blob', /UPDATE app_data[\s\S]+jsonb_set/i.test(sql._calls[0].sql));
    assert('  uses jsonb_agg replace path',          /jsonb_agg\(/i.test(sql._calls[0].sql));
    assert('  uses || append fallback',              /COALESCE\(value->'bidItems'/i.test(sql._calls[0].sql) && /\|\|/.test(sql._calls[0].sql));
    assert('  RETURNING 1 for existence check',      /RETURNING 1/i.test(sql._calls[0].sql));
    assert('  scoped key forcecorp:fct_project_p1',  sql._calls[0].values.includes('forcecorp:fct_project_p1'));
    // 2nd: index _ts bump using client ts
    assert('2nd SQL bumps projects-index _ts',       /jsonb_set\(\s*COALESCE\(value,\s*'\{"ids":\s*\[\]\}/i.test(sql._calls[1].sql));
    assert('  uses client-supplied ts',              sql._calls[1].values.includes(1747300000000));
    assert('  scoped index key turf',                sql._calls[1].values.includes('forcecorp:fct_projects_index'));
    // 3rd: mirror upsert
    assert('3rd SQL upserts bid_items table',        /INSERT INTO bid_items/i.test(sql._calls[2].sql));
    assert('  ON CONFLICT DO UPDATE',                /ON CONFLICT \(id\) DO UPDATE/i.test(sql._calls[2].sql));
    // Number coercion
    assert('quantity coerced from "3521" to 3521',   sql._calls[2].values.includes(3521));
    assert('unit_cost coerced from "20.53" to 20.53', sql._calls[2].values.includes(20.53));
    // 4th: the Procurement rows tied to the line take its codes
    // (scripts/test-procurement-sql.js runs it against a real Postgres).
    assert('4th SQL copies the line\'s codes onto its Procurement rows', /UPDATE procurement_items/i.test(sql._calls[3].sql)
      && /bid_item_id = \$\d+/.test(sql._calls[3].sql));
    assert('  scoped to the company, division, job and line', ['forcecorp', 'turf', 'p1', 'b1'].every(v => sql._calls[3].values.includes(v)));
  }

  console.log('\n[happy path — paving project routes to paving index]');
  {
    const sql = makeMockSql({ projectBlobExists: true });
    const handler = loadEndpoint({ sql, authPayload: goodAuth });
    const res = makeRes();
    await handler(makeReq({
      query: { id: 'b1', projectId: 'p1', projectKey: 'fct_paving_project_p1' },
      body:  { bidItem: { id: 'b1', cost_code: 'X' } },
    }), res);
    assert('paving project → 200',                   res.statusCode === 200);
    assert('  paving index ts bumped (not turf)',    sql._calls[1].values.includes('forcecorp:fct_paving_projects_index'));
    assert('  paving blob scoped',                   sql._calls[0].values.includes('forcecorp:fct_paving_project_p1'));
  }

  console.log('\n[404 — project blob does not exist]');
  {
    const sql = makeMockSql({ projectBlobExists: false });
    const handler = loadEndpoint({ sql, authPayload: goodAuth });
    const res = makeRes();
    await handler(makeReq({
      query: { id: 'b1', projectId: 'p1', projectKey: 'fct_project_p1' },
      body:  { bidItem: { id: 'b1' } },
    }), res);
    assert('missing blob → 404',                     res.statusCode === 404);
    // The one read after it: what the key holds, which tells a deleted or an
    // archived job from one never saved (the cases below).
    assert('  stops after blob UPDATE attempt and a read of what the key holds',
      sql._calls.length === 2 && /^SELECT value(, to_char\(updated_at[^\n]*AS version)?\s+FROM app_data WHERE key = \$1$/i.test(sql._calls[1].sql)
      && sql._calls[1].values[0] === 'forcecorp:fct_project_p1');
    assert('  does NOT bump index ts',               !sql._calls.some(c => /COALESCE\(value,\s*'\{"ids"/.test(c.sql)));
    assert('  does NOT touch mirror table',          !sql._mirrorSeen);
  }

  // A job deleted (its record JSON null) or archived since the page read it:
  // the UPDATE leaves both as they are, and the answer says which, for the
  // page's banner (scripts/test-job-archive-sql.js runs it on Postgres).
  for (const [what, keyHolds, error] of [['deleted', null, 'Deleted'], ['archived', { id: 'p1', archived: true }, 'Archived']]) {
    console.log(`\n[409 — the job was ${what}]`);
    const sql = makeMockSql({ projectBlobExists: false, keyHolds });
    const handler = loadEndpoint({ sql, authPayload: goodAuth });
    const res = makeRes();
    await handler(makeReq({
      query: { id: 'b1', projectId: 'p1', projectKey: 'fct_project_p1' },
      body:  { bidItem: { id: 'b1' } },
    }), res);
    assert(`${what} job → 409 ${error}, saying why`, res.statusCode === 409 && res.body && res.body.error === error
      && new RegExp(`This job was ${what}, so it was not saved`).test(res.body.detail || ''));
    assert('  does NOT bump index ts',               !sql._calls.some(c => /COALESCE\(value,\s*'\{"ids"/.test(c.sql)));
    assert('  does NOT touch mirror table',          !sql._mirrorSeen);
  }

  console.log('\n[mirror failure is non-fatal]');
  {
    const sql = makeMockSql({ projectBlobExists: true, mirrorThrows: true });
    const handler = loadEndpoint({ sql, authPayload: goodAuth });
    const res = makeRes();
    // Silence the [bid-items] warn for cleaner output
    const origWarn = console.warn;
    console.warn = () => {};
    await handler(makeReq({
      query: { id: 'b1', projectId: 'p1', projectKey: 'fct_project_p1' },
      body:  { bidItem: { id: 'b1' } },
    }), res);
    console.warn = origWarn;
    assert('mirror throws but → 200',                res.statusCode === 200);
    assert('  body still ok:true',                   res.body && res.body.ok === true);
  }

  console.log('\n[ts coercion]');
  {
    // Missing / invalid ts should fall back to Date.now() without crashing
    for (const badTs of [undefined, null, 'not-a-number', NaN, {}]) {
      const sql = makeMockSql({ projectBlobExists: true });
      const handler = loadEndpoint({ sql, authPayload: goodAuth });
      const res = makeRes();
      await handler(makeReq({
        query: { id: 'b1', projectId: 'p1', projectKey: 'fct_project_p1' },
        body:  { bidItem: { id: 'b1' }, ts: badTs },
      }), res);
      assert(`ts=${JSON.stringify(badTs)} still → 200`, res.statusCode === 200);
      // Index ts call should have a finite number as the ts value
      const tsValues = sql._calls[1].values.filter(v => typeof v === 'number' && Number.isFinite(v));
      assert('  index ts call used a finite number',  tsValues.length > 0);
    }
  }

  console.log('\n[normalisation — null vs empty vs invalid]');
  {
    const sql = makeMockSql({ projectBlobExists: true });
    const handler = loadEndpoint({ sql, authPayload: goodAuth });
    const res = makeRes();
    const bidItem = {
      id: 'b1',
      cost_code: undefined,        // → ''
      sub_code: '',                 // → null
      description: '',              // → null
      quantity: 'not-a-number',     // → 0 (safeFloat ?? 0)
      unit: null,                   // → null
      unit_cost: undefined,         // → 0
      status: 'Bogus Status',       // → 'Active'
      start_date: 'invalid-date',   // → null
      target_date: '2026-13-99',    // → null (length OK but invalid; safeDate just slices)
      is_complete: 'yes',           // → false (strict ===)
      change_orders: 'not-an-array', // → []
    };
    await handler(makeReq({
      query: { id: 'b1', projectId: 'p1', projectKey: 'fct_project_p1' },
      body:  { bidItem },
    }), res);
    assert('happy → 200',                         res.statusCode === 200);
    const mirrorCall = sql._calls[2];
    // Each normalised value should appear in the values array passed to the mirror insert
    assert('  cost_code normalised to ""',        mirrorCall.values.includes(''));
    assert('  status fell back to "Active"',      mirrorCall.values.includes('Active'));
    assert('  quantity coerced to 0',             mirrorCall.values.includes(0));
    assert('  start_date coerced to null',        mirrorCall.values.indexOf(null) >= 0);
    assert('  is_complete strict-false (not "yes")', mirrorCall.values.includes(false));
    assert('  change_orders empty-array JSON',    mirrorCall.values.includes('[]'));
  }

  console.log('\n[planned_rate — Plan / Day survives a single-field edit]');
  {
    // The item written into the project blob is the 1st statement's itemJson.
    const blobItem = sql => JSON.parse(sql._calls[0].values.find(v => typeof v === 'string' && v.startsWith('{"id"')));
    const putItem = async (bidItem, projectKey = 'fct_paving_project_p1') => {
      const sql = makeMockSql({ projectBlobExists: true });
      const handler = loadEndpoint({ sql, authPayload: goodAuth });
      const res = makeRes();
      await handler(makeReq({ query: { id: bidItem.id, projectId: 'p1', projectKey }, body: { bidItem } }), res);
      return { res, sql, item: res.statusCode === 200 ? blobItem(sql) : null };
    };
    let t = await putItem({ id: 'b1', cost_code: 'Paving', unit: 'TON', quantity: 1500, planned_rate: 250 });
    assert('a planned_rate is kept in the blob item (200)', t.res.statusCode === 200 && t.item.planned_rate === 250, JSON.stringify(t.item));
    t = await putItem({ id: 'b1', planned_rate: '187.5' });
    assert('  typed text "187.5" → 187.5', t.item.planned_rate === 187.5, JSON.stringify(t.item));
    t = await putItem({ id: 'b1', planned_rate: 0 });
    assert('  0 is a plan of zero, kept', t.item.planned_rate === 0, JSON.stringify(t.item));
    for (const [v, what] of [['', 'blank'], [null, 'null'], [undefined, 'missing'], ['abc', 'junk'], [-5, 'negative'], ['Infinity', 'infinite']]) {
      t = await putItem({ id: 'b1', planned_rate: v });
      assert(`  ${what} → null (no plan)`, t.res.statusCode === 200 && t.item.planned_rate === null, JSON.stringify(t.item));
    }
    t = await putItem({ id: 'b1', start_date: '2026-11-02', target_date: '2026-11-13', planned_rate: 120 });
    assert('  dates and the rate travel together', t.item.start_date === '2026-11-02' && t.item.target_date === '2026-11-13' && t.item.planned_rate === 120);
    t = await putItem({ id: 'b1', cost_code: 'Turf', planned_rate: 4000 }, 'fct_project_p1');
    const mirror = t.sql._calls.find(c => /INSERT INTO bid_items/i.test(c.sql));
    assert('  turf: the blob item has it…', t.item.planned_rate === 4000);
    assert('  …and the bid_items mirror ignores it cleanly (no column, value not passed)',
      mirror && !/planned_rate/i.test(mirror.sql) && !mirror.values.includes(4000), mirror && mirror.sql.slice(0, 200));
  }

  console.log('\n[a code renamed on the bid reaches the job\'s purchase orders (step 6)]');
  {
    // scripts/test-procurement-sql.js runs the rename itself against a real
    // Postgres; here, only when the order list is read at all.
    const run1 = async (opts, projectKey = 'fct_project_p1', item = { id: 'b1', cost_code: 'Stormwater', sub_code: 'Geofabric 8oz' }) => {
      const sql = makeMockSql({ projectBlobExists: true, ...opts });
      const handler = loadEndpoint({ sql, authPayload: goodAuth });
      const res = makeRes();
      const origWarn = console.warn;
      console.warn = () => {};
      try {
        await handler(makeReq({ query: { id: item.id, projectId: 'p1', projectKey }, body: { bidItem: item } }), res);
      } finally { console.warn = origWarn; }
      return { res, sql, poCalls: sql._calls.filter(c => c.values.some(v => typeof v === 'string' && v.includes(':fct_purchase_orders:'))) };
    };
    const was = { id: 'b1', cost_code: 'Stormwater', sub_code: 'Geofabric' };
    let t = await run1({ lineBefore: was, bidAfter: [{ ...was, quantity: 5 }] }, 'fct_project_p1', { ...was, quantity: 5 });
    assert('a line saved with its codes unchanged reads neither the bid again nor the order list', t.res.statusCode === 200
      && t.poCalls.length === 0 && t.sql._calls.length === 4, `calls=${t.sql._calls.length}`);
    t = await run1({ lineBefore: null, bidAfter: [was] }, 'fct_project_p1', was);
    assert('…nor does a line new to the bid', t.res.statusCode === 200 && t.poCalls.length === 0);
    t = await run1({ lineBefore: was, bidAfter: [{ ...was, sub_code: 'Geofabric 8oz' }] });
    assert('a sub code renamed: the turf job\'s order list is read to carry it', t.res.statusCode === 200
      && t.poCalls.length > 0 && t.poCalls.every(c => c.values.includes('forcecorp:fct_purchase_orders:turf')), JSON.stringify(t.poCalls.map(c => c.values)));
    t = await run1({ lineBefore: was, bidAfter: [{ ...was, sub_code: 'Geofabric 8oz' }] }, 'fct_paving_project_p1');
    assert('…on a paving job, paving\'s list', t.res.statusCode === 200 && t.poCalls.length > 0
      && t.poCalls.every(c => c.values.includes('forcecorp:fct_purchase_orders:paving')));
    t = await run1({ lineBefore: was, bidAfter: [{ ...was, sub_code: '' }] }, 'fct_project_p1', { ...was, sub_code: '' });
    assert('a sub code blanked half way through a rename reads no order list', t.res.statusCode === 200 && t.poCalls.length === 0
      && t.sql._calls.length === 4);
    t = await run1({ lineBefore: was, bidAfter: [{ ...was, sub_code: 'Geofabric 8oz' }, { ...was, id: 'b2' }] });
    assert('a line renamed while another line of the bid still has its old codes reads no order list', t.res.statusCode === 200
      && t.poCalls.length === 0);
    t = await run1({ lineBefore: was, bidAfter: [{ ...was, sub_code: 'Geofabric 8oz' }], poThrows: true });
    assert('the order list failing to read never fails the bid edit (200)', t.res.statusCode === 200 && t.res.body && t.res.body.ok === true
      && t.poCalls.length > 0);
  }

  console.log('\n[a line saved below level 3 keeps its stored price]');
  {
    // Turf level 2 opens the Bid Items view (mayEditBid) but does not set a
    // price (mayPriceBid). scripts/test-job-money-keep-sql.js runs the same
    // saves against a real Postgres.
    const l2 = { companyCode: 'forcecorp', userId: 'u2', role: 'level2', divisionRoles: { turf: 'level2' } };
    const put = async (opts, body, auth = l2) => {
      const sql = makeMockSql({ projectBlobExists: true, ...opts });
      const handler = loadEndpoint({ sql, authPayload: auth });
      const res = makeRes();
      const origWarn = console.warn;
      console.warn = () => {};
      try {
        await handler(makeReq({ query: { id: 'b1', projectId: 'p1', projectKey: 'fct_project_p1' }, body }), res);
      } finally { console.warn = origWarn; }
      const upd = sql._calls.find(c => /UPDATE app_data[\s\S]+jsonb_agg/i.test(c.sql));
      const mirror = sql._calls.find(c => /INSERT INTO bid_items/i.test(c.sql));
      return { res, sql, upd, mirror };
    };
    const stored = { id: 'b1', cost_code: 'Sod', quantity: 10, unit_cost: 5 };
    const found = [{ kind: 'object', archived: false, lines: [stored] }];

    // From a page that says it draws no money: no read first, the price kept in the statement.
    let t = await put({ lineAfter: { ...stored, quantity: 12 }, bidWritten: [{ ...stored, quantity: 12 }, { id: 'b2', quantity: 4, unit_cost: 7 }, { id: 'b3', quantity: 2 }] },
      { bidItem: { id: 'b1', cost_code: 'Sod', quantity: 12, unit_cost: 99 }, costFree: true });
    assert('level 2, costFree: 200', t.res.statusCode === 200, JSON.stringify(t.res.body));
    assert('  no read of the stored line first (the statement keeps the price)', !t.sql._calls.some(c => /AS kind/.test(c.sql)));
    assert('  the statement is told to keep the price (true), and names every price key',
      t.upd && t.upd.values.includes(true) && t.upd.values.some(v => Array.isArray(v) && ['unit_cost', 'unitCost', 'bid_item_cost', 'bidItemCost'].every(k => v.includes(k))),
      t.upd && JSON.stringify(t.upd.values.filter(v => typeof v !== 'string')));
    assert('  the statement keeps the stored line\'s price keys (jsonb_each of the line it replaces)', t.upd && /jsonb_each\(e\)/.test(t.upd.sql) && /- 'unit_cost'/.test(t.upd.sql));
    assert('  a line the bid does not hold would be added with no price ("")', t.upd && t.upd.values.some(v => typeof v === 'string' && v.startsWith('{"id"') && JSON.parse(v).unit_cost === ''));
    assert('  the mirror takes the stored price (5), not the sent 99', t.mirror && t.mirror.values.includes(5) && !t.mirror.values.includes(99), t.mirror && JSON.stringify(t.mirror.values));
    // The weights: 12 x 5 = 60 and 4 x 7 = 28 of 88, in tenths of a percent; a line with no price 0.001.
    assert('  the answer says the price was kept and that the line has one, never what it is, with each line\'s weight in the bid',
      JSON.stringify(t.res.body) === JSON.stringify({ ok: true, pricesKept: true, priced: true, weights: { b1: 68.2, b2: 31.8, b3: 0.001 } }), JSON.stringify(t.res.body));

    // From a page that does not say so: its price is checked against the stored one.
    t = await put({ preRead: found, lineAfter: stored }, { bidItem: { id: 'b1', cost_code: 'Sod', quantity: 12, unit_cost: 99 } });
    assert('level 2, no costFree, a new price: 409 Reload, saying why', t.res.statusCode === 409 && t.res.body.error === 'Reload'
      && /only level 3 and admin/.test(t.res.body.detail), JSON.stringify(t.res.body));
    assert('  nothing written', !t.upd && !t.mirror && t.sql._calls.length === 1, `calls=${t.sql._calls.length}`);
    t = await put({ preRead: found, lineAfter: { ...stored, quantity: 12 } }, { bidItem: { id: 'b1', cost_code: 'Sod', quantity: 12, unit_cost: '5.00' } });
    assert('level 2, no costFree, the price as stored ("5.00" = 5): 200', t.res.statusCode === 200 && t.res.body.pricesKept === true, JSON.stringify(t.res.body));
    assert('  read first, then written keeping the price', t.sql._calls.length >= 2 && /AS kind/.test(t.sql._calls[0].sql) && t.upd && t.upd.values.includes(true));
    t = await put({ preRead: [{ kind: 'object', archived: false, lines: [] }] }, { bidItem: { id: 'b1', cost_code: 'Sod', quantity: 1, unit_cost: 7 } });
    assert('level 2, no costFree, a new line with a price: 409 Reload', t.res.statusCode === 409 && t.res.body.error === 'Reload');
    t = await put({ preRead: [{ kind: 'object', archived: false, lines: [] }], lineAfter: { id: 'b1', unit_cost: '' } }, { bidItem: { id: 'b1', cost_code: 'Sod', quantity: 1 } });
    assert('level 2, no costFree, a new line with no price: 200, added with "", the answer saying it has none', t.res.statusCode === 200
      && JSON.stringify(t.res.body) === JSON.stringify({ ok: true, pricesKept: true, priced: false, weights: {} }) && t.mirror && t.mirror.values.includes(0), JSON.stringify(t.res.body));
    t = await put({ preRead: [{ kind: 'object', archived: false, lines: [{ ...stored }, { ...stored, unit_cost: 9 }] }] }, { bidItem: { id: 'b1', cost_code: 'Sod', quantity: 12, unit_cost: 5 } });
    assert('level 2, no costFree, two stored lines of the id at 5 and 9, sending 5: 409 (it differs from one)', t.res.statusCode === 409);
    t = await put({ preRead: [{ kind: 'object', archived: false, lines: [{ id: 'b1', unitCost: 7 }] }], lineAfter: { id: 'b1', quantity: 3, unitCost: 7 } },
      { bidItem: { id: 'b1', quantity: 3, unitCost: 7 } });
    assert('level 2, no costFree, a line priced only by unitCost sent as read: 200, the answer says it has a price, without it',
      t.res.statusCode === 200 && JSON.stringify(t.res.body) === JSON.stringify({ ok: true, pricesKept: true, priced: true, weights: {} }) && t.mirror && t.mirror.values.includes(7), JSON.stringify(t.res.body));
    for (const [what, row] of [['deleted', { kind: 'null', archived: null, lines: [] }], ['archived', { kind: 'object', archived: true, lines: [stored] }]]) {
      t = await put({ preRead: [row], projectBlobExists: false, keyHolds: what === 'deleted' ? null : { archived: true } },
        { bidItem: { id: 'b1', cost_code: 'Sod', quantity: 12, unit_cost: 99 } });
      assert(`level 2, no costFree, a ${what} job: answered as before (409 ${what === 'deleted' ? 'Deleted' : 'Archived'})`,
        t.res.statusCode === 409 && t.res.body.error === (what === 'deleted' ? 'Deleted' : 'Archived'), JSON.stringify(t.res.body));
    }
    t = await put({ preRead: [], projectBlobExists: false }, { bidItem: { id: 'b1', cost_code: 'Sod', quantity: 12, unit_cost: 99 } });
    assert('level 2, no costFree, a job with no record: 404 as before (the page then saves the job whole)', t.res.statusCode === 404);

    // A priced line keeps its codes and unit: its price would go with new ones.
    const pricedLine = { id: 'b1', cost_code: 'Sod', sub_code: 'S1', unit: 'SY', quantity: 10, unit_cost: 5 };
    t = await put({ lineAfter: { ...pricedLine, quantity: 12 } }, { bidItem: { ...pricedLine, sub_code: 'S2', unit: 'AC', quantity: 12 }, costFree: true });
    assert('level 2, costFree, a priced line sent with another sub code and unit: 200', t.res.statusCode === 200, JSON.stringify(t.res.body));
    assert('  the statement is told which keys a priced line keeps (its codes and unit)', t.upd
      && t.upd.values.some(v => Array.isArray(v) && JSON.stringify(v) === JSON.stringify(['cost_code', 'sub_code', 'unit'])), t.upd && JSON.stringify(t.upd.values.filter(v => typeof v !== 'string')));
    assert('  the mirror takes the line as stored after: sub code S1 and unit SY, not the sent S2 and AC', t.mirror
      && t.mirror.values.includes('S1') && t.mirror.values.includes('SY') && !t.mirror.values.includes('S2') && !t.mirror.values.includes('AC'),
      t.mirror && JSON.stringify(t.mirror.values));
    t = await put({ preRead: [{ kind: 'object', archived: false, lines: [pricedLine] }] }, { bidItem: { ...pricedLine, sub_code: 'S2' } });
    assert('level 2, no costFree, a priced line renamed: 409 Reload, saying why', t.res.statusCode === 409 && t.res.body.error === 'Reload'
      && /cost code, sub code or unit of a line that has a price/.test(t.res.body.detail), JSON.stringify(t.res.body));
    assert('  nothing written', !t.upd && !t.mirror && t.sql._calls.length === 1, `calls=${t.sql._calls.length}`);
    t = await put({ preRead: [{ kind: 'object', archived: false, lines: [{ ...pricedLine, unit_cost: '' }] }], lineAfter: { ...pricedLine, sub_code: 'S2', unit_cost: '' } },
      { bidItem: { ...pricedLine, sub_code: 'S2', unit_cost: '' } });
    assert('level 2, no costFree, a line with no price renamed: 200', t.res.statusCode === 200 && t.mirror && t.mirror.values.includes('S2'), JSON.stringify(t.res.body));
    t = await put({ lineAfter: { id: 'b1', cost_code: 'Sod', quantity: 3, unit_cost: '', unitCost: 7 } }, { bidItem: { id: 'b1', cost_code: 'Sod', quantity: 3 }, costFree: true });
    assert('level 2, costFree, a line stored with unit_cost "" and unitCost 7: the mirror reads it as a whole save\'s does (0)', t.mirror
      && t.mirror.values.includes(0) && !t.mirror.values.includes(7), t.mirror && JSON.stringify(t.mirror.values));

    // Admin and level 3: as before — no read, the statement told not to keep, the sent price mirrored.
    for (const auth of [goodAuth, { companyCode: 'forcecorp', userId: 'u3', role: 'level3', divisionRoles: { turf: 'level3' } }]) {
      t = await put({}, { bidItem: { id: 'b1', cost_code: 'Sod', quantity: 12, unit_cost: 99 } }, auth);
      assert(`${auth.role}: 200 with { ok: true } alone`, t.res.statusCode === 200 && JSON.stringify(t.res.body) === '{"ok":true}', JSON.stringify(t.res.body));
      assert(`  ${auth.role}: 4 statements, no read first, the price as sent`, t.sql._calls.length === 4 && t.upd.values.includes(false)
        && !t.upd.values.includes(true) && t.mirror.values.includes(99));
    }
  }

  console.log('\n[SQL safety — no obvious injection vectors]');
  {
    // The endpoint uses parameterised tagged templates only. Verify the
    // user-controlled id ends up as a $-placeholder value, not inlined.
    const sql = makeMockSql({ projectBlobExists: true });
    const handler = loadEndpoint({ sql, authPayload: goodAuth });
    const res = makeRes();
    const badId = "b1'; DROP TABLE bid_items;--";
    // Endpoint enforces bidItem.id === query.id, so the query.id has to
    // match. Match the validator regex on projectKey (alphanumerics
    // + _ -) so it doesn't 400 us before we reach the SQL stage.
    await handler(makeReq({
      query: { id: badId, projectId: 'p1', projectKey: 'fct_project_p1' },
      body:  { bidItem: { id: badId } },
    }), res);
    // We expect 200 (treated as a normal id; PG params escape it)
    assert('SQLi-shaped id still → 200 via params', res.statusCode === 200);
    assert('  bad id appears as a parameter value', sql._calls[0].values.includes(badId));
    assert('  SQL text does NOT contain raw quotes', !/DROP TABLE/i.test(sql._calls[0].sql));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

run().catch(err => {
  console.error('Test runner error:', err);
  process.exit(2);
});
