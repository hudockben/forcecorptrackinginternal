#!/usr/bin/env node
/**
 * The Mathis Library's stored text for the widget's Text view, the server
 * half, against a real Postgres: GET /api/ai/mathis-library?id=N&text=1
 * [&from=K] (textPages in api/lib/mathis-library.js), driven through the real
 * handler (api/ai/mathis-library.js) with the real Neon driver, only its HTTP
 * hop bridged to the local database.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a db named *test*> \
 *      node scripts/test-mathis-library-text-sql.js
 *      (auth-schema.sql then neon-schema.sql applied). It makes and removes
 *      its own companies (LTX, LTY) and refuses a database whose name lacks
 *      "test". No network, no AI.
 *
 * The owner's words (2026-12-18): "when a user asks for a file, that the
 * prompt will show a preview of it so the user can read it right from there
 * rather than having to download it and save it off. i still want the
 * download option". A Word, Excel or PowerPoint file is previewed as the text
 * the library read from it, so this is the one new read the preview needs.
 *
 * What it holds the server to, worst first:
 *   1. It reads no further than Download does: the text is answered exactly
 *      where ?id=N&part=0 is, with ?part's codes and sentences, for every
 *      login and every document here (an oracle, not a list of cases): 404
 *      "No such document." for a document the login may not read (private to
 *      another, a level below its minimum, a division it lacks, a folder
 *      narrowed past it, a sales login, another company), the same answer as
 *      one that does not exist; 409 while uploading or reading and for a plan
 *      set; 404 when the original is not kept. A login with no library: 403.
 *   2. The chunks are read under the read rule in the same statement: a
 *      document narrowed, or sent back to be read again, after its row was
 *      read answers no text.
 *   3. It is the text Mathis reads (read_library_document) for this login,
 *      chunk by chunk with each one's page, slide or sheet, made safe the
 *      same way (control characters out, line ends as \n).
 *   4. Paging: from a chunk on, at most READ_MAX (60,000) characters a page
 *      but always one chunk, at most 40 chunks; next is the chunk to ask for
 *      after, null at the end; walking the pages gives every chunk once, in
 *      order. from is a chunk number or refused (400) before any statement.
 *   5. A document that did not read (no_text, failed) with its original
 *      kept: 200 and no chunks.
 *   6. Every statement names this login's company; three at most a request.
 */
'use strict';

const path   = require('path');
const crypto = require('crypto');
const root = p => path.resolve(__dirname, '..', p);

delete process.env.ANTHROPIC_API_KEY;
process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-mathis-library-text';
// Never reaches a network: the bridge below answers it.
process.env.DATABASE_URL = 'postgres://lib:test@ep-library-text-test.us-east-2.aws.neon.tech/neondb';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const section = name => console.log(`\n${name}`);
async function part(name, fn) {
  try { await fn(); } catch (e) { assert(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)); }
}

// ── The driver, through a stand-in module so the endpoint uses it too ─────
const realNeon = require('@neondatabase/serverless');
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = {
  id: neonPath, filename: neonPath, loaded: true,
  exports: { ...realNeon, neon: (...a) => realNeon.neon(...a) },
};

const jwt     = require('jsonwebtoken');
const lib     = require(root('api/lib/mathis-library.js'));
const handler = require(root('api/ai/mathis-library.js'));
const mctx    = require(root('api/lib/mathis-context.js'));
const auth    = require(root('api/lib/auth.js'));

const CO = 'LTX', CO2 = 'LTY';
const REAL_ERROR = console.error;
let quietDepth = 0;
async function quiet(fn) {
  if (quietDepth++ === 0) console.error = () => {};
  try { return await fn(); } finally { if (--quietDepth === 0) console.error = REAL_ERROR; }
}

function authzOf(id, company, row) {
  return mctx.authzFrom({ userId: id, username: row.username || 'u' + id, companyCode: company, ...auth.accessFromRow(row) });
}
const USERS = {
  l3:     { division_roles: { turf: 'level3' }, role: 'level3' },
  l1:     { division_roles: { turf: 'level1' }, role: 'level1' },
  sales:  { division_roles: { turf: 'sales' }, role: 'level1' },
  pav:    { division_roles: { paving: 'level3' }, role: 'level3' },
  coAdm:  { division_roles: { paving: 'level1' }, role: 'admin' },
  field:  { division_roles: { timesheet: 'level1' }, role: 'level1' },
};

// ── The endpoint, called as the platform calls it ──────────────────────────
function mkRes() {
  const res = { statusCode: null, body: null, headers: {} };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = () => res;
  return res;
}
let onCall = null;
async function call({ method = 'GET', query = {}, body, token } = {}) {
  if (onCall) onCall(token);
  const res = mkRes();
  await quiet(() => handler({ method, headers: token ? { authorization: `Bearer ${token}` } : {}, query, body }, res));
  return res;
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body).slice(0, 400)}`;
const text = (u, id, from) => call({ token: u.token, query: from === undefined ? { id: String(id), text: '1' } : { id: String(id), text: '1', from } });
const part0 = (u, id) => call({ token: u.token, query: { id: String(id), part: '0' } });
const SHAPE = ['id', 'status', 'label', 'ocr', 'from', 'next', 'chunks'];
const shaped = b => Boolean(b) && JSON.stringify(Object.keys(b)) === JSON.stringify(SHAPE) && Array.isArray(b.chunks);

/** The chunks as read_library_document strings them together (its page markers). */
function asMathisReads(label, chunks) {
  let out = '';
  let last;
  for (const c of chunks) {
    const marker = c.page != null && c.page !== last ? `${out ? '\n\n' : ''}[${label} ${c.page}]\n` : (out ? '\n\n' : '');
    out += marker + c.text;
    last = c.page;
  }
  return out;
}

// ═════════════════════════════════════════════════════════════════════════
(async () => {
  section('Before any database (no statement at all)');
  await part('no database', async () => {
    assert('the library has textPages, at most 40 chunks a page', typeof lib.textPages === 'function' && lib.TEXT_PAGE_CHUNKS === 40,
      typeof lib.textPages);
    let calls = 0;
    const counting = () => { calls++; return Promise.resolve([]); };
    const a = authzOf(901, CO, USERS.l1);
    const refusal = async (authz, id, from) => {
      try { await lib.textPages(counting, authz, id, from); return null; } catch (e) { return e; }
    };
    let e = await refusal(authzOf(902, CO, USERS.field), '5', undefined);
    assert('a field-only login has no library: 403 in the library\'s words, before any statement',
      e && e.status === 403 && e.message === lib.NO_LIBRARY && calls === 0, e && `${e.status} ${e.message} (${calls} statements)`);
    for (const from of ['-1', 'abc', '1e309', '123456', '1.5', '0x1', ' ', '+3', ['1', '2']]) {
      e = await refusal(a, '5', from);
      assert(`from ${JSON.stringify(from)}: 400 "from must be a chunk number.", before any statement`,
        e && e.status === 400 && e.message === 'from must be a chunk number.' && calls === 0, e ? `${e.status} ${e.message} (${calls})` : 'answered');
    }
    for (const id of ['abc', '0', '-3', '1.5', '']) {
      e = await refusal(a, id, '0');
      assert(`id ${JSON.stringify(id)}: 400 "id is required." (?part's words), before any statement`,
        e && e.status === 400 && e.message === 'id is required.' && calls === 0, e ? `${e.status} ${e.message}` : 'answered');
    }
  });

  const { Pool } = require('pg');
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_library_text_test';
  const dbName = (URL.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  const pool = new Pool({ connectionString: URL, max: 6 });
  try { await pool.query('SELECT 1'); }
  catch (err) { throw new Error(`could not connect to ${dbName} (${err.message}). Start Postgres and create the database (see the top of this file).`); }
  const q = (sqlText, values) => pool.query(sqlText, values).then(r => r.rows);

  // Every statement the library sends: counted, and checked for its company.
  // before(text) runs (and is awaited) just before a statement it returns a
  // promise for: a change made "between" two statements of one request.
  const EXPECT = { company: null, violations: [], lib: 0, before: null };
  function scopeCheck(t0, params) {
    if (!/mathis_library_|mathis_plan_/.test(t0)) return;
    EXPECT.lib++;
    if (!EXPECT.company) return;
    const t = t0.replace(/\s+/g, ' ').trim();
    const hits = [...t.matchAll(/company_code\s*=\s*\$(\d+)/g)].map(m => params[Number(m[1]) - 1]);
    if (!hits.length || !hits.every(x => x === EXPECT.company)) EXPECT.violations.push(t.slice(0, 140));
  }
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const batch = JSON.parse(init.body);
    const shape = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
    if (Array.isArray(batch.queries)) {
      for (const x of batch.queries) scopeCheck(x.query, x.params || []);
      const tx = await pool.connect();
      let out, st = 200;
      try {
        await tx.query('BEGIN');
        const results = [];
        for (const x of batch.queries) results.push(shape(await tx.query({ text: x.query, values: x.params, rowMode: 'array', types: { getTypeParser: () => v => v } })));
        await tx.query('COMMIT');
        out = JSON.stringify({ results });
      } catch (e) { await tx.query('ROLLBACK').catch(() => {}); st = 400; out = JSON.stringify({ message: e.message, code: e.code }); }
      finally { tx.release(); }
      return new Response(out, { status: st, headers: { 'Content-Type': 'application/json' } });
    }
    scopeCheck(batch.query, batch.params || []);
    if (EXPECT.before) { const p = EXPECT.before(batch.query); if (p) { EXPECT.before = null; await p; } }
    let body, status = 200;
    try {
      const r = await pool.query({ text: batch.query, values: batch.params, rowMode: 'array', types: { getTypeParser: () => v => v } });
      body = JSON.stringify(shape(r));
    } catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };

  const have = await q(`SELECT to_regclass('mathis_library_docs') AS d, to_regclass('mathis_library_chunks') AS c, to_regclass('mathis_plan_sets') AS p`);
  if (!have[0].d || !have[0].c || !have[0].p) throw new Error('the database has no library tables: apply auth-schema.sql and neon-schema.sql first');

  async function clearCompanies() {
    for (const co of [CO, CO2]) {
      await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [co]);
      await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [co]);
      await q('DELETE FROM users WHERE company_code = $1', [co]);
      await q('DELETE FROM companies WHERE code = $1', [co]);
    }
  }
  await clearCompanies();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Text A', '{turf,paving}'), ($2, 'Text B', '{turf}')", [CO, CO2]);
  const U = {};
  const mkUser = async (key, company, row) => {
    const username = `lt-${key}-${company.toLowerCase()}`;
    const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
      VALUES ($1, $2, 'x', $3, $4, false) RETURNING id`, [username, company, row.role, JSON.stringify(row.division_roles)]);
    const id = Number(r[0].id);
    return { id, key, authz: authzOf(id, company, { ...row, username }), token: jwt.sign({ userId: id, username, companyCode: company }, process.env.JWT_SECRET) };
  };
  for (const [k, row] of Object.entries(USERS)) U[k] = await mkUser(k, CO, row);
  U.other = await mkUser('other', CO2, { division_roles: { turf: 'level3' }, role: 'admin' });
  onCall = token => { EXPECT.company = token ? String(jwt.decode(token).companyCode).toUpperCase() : null; };

  // ── The library (invented) ──────────────────────────────────────────────
  const TYPES = {
    pdf:  'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    txt:  'text/plain',
    plans: 'application/x-plan-set',
  };
  const putFolder = async o => Number((await q(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
      VALUES ($1, NULL, $2, 'folder owner', $3, $4, $5, $6) RETURNING id`,
    [o.company || CO, o.owner, o.name, o.visibility, o.division || null, o.min_level || 'basic']))[0].id);
  const ALL = [];
  const putDoc = async o => {
    const company = o.company || CO;
    const kind = o.kind || 'pdf';
    const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
        content_type, kind, size_bytes, sha256, part_count, status, folder_id, ocr)
      VALUES ($1, $2, 'doc owner', $3, $4, $5, $6, $7, $8, $9, 4, $10, 1, $11, $12, $13) RETURNING id`,
      [company, o.owner, o.visibility, o.division || null, o.min_level || 'basic', o.title, o.title + '.' + (kind === 'plans' ? 'pdf' : kind),
       TYPES[kind], kind, crypto.randomBytes(8).toString('hex'), o.status || 'ready', o.folder == null ? null : o.folder, Boolean(o.ocr)]);
    const id = Number(r[0].id);
    if (kind === 'plans') await q('INSERT INTO mathis_plan_sets (doc_id, company_code, stage, sheet_count) VALUES ($1, $2, $3, $4)', [id, company, 'ready', 2]);
    else if (o.original !== false) await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, company, Buffer.from('grid')]);
    const bodies = o.bodies || [];
    for (let i = 0; i < bodies.length; i++) {
      await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, $4, $5)',
        [id, company, o.chunkNos ? o.chunkNos[i] : i, o.pages ? o.pages[i] : null, bodies[i]]);
    }
    ALL.push({ id, title: o.title });
    return id;
  };
  const L3 = U.l3.id, L1 = U.l1.id, PAV = U.pav.id, ADM = U.coAdm.id;

  const fNarrow = await putFolder({ owner: L3, name: 'Narrow box', visibility: 'division', division: 'turf', min_level: 'full' });
  const fOther  = await putFolder({ company: CO2, owner: U.other.id, name: 'Other box', visibility: 'company', min_level: 'sales' });

  const HOSTILE = 'Scope: <img src=x onerror="window.__pwned=1"> & "quotes" stay as text.';
  const dPdf  = await putDoc({ owner: L3, visibility: 'division', division: 'turf', title: 'Culvert spec qz4', kind: 'pdf',
    bodies: ['Cover sheet for the culvert job.', 'Line one\r\nline two\u0007 bell, then a tab\there.', HOSTILE], pages: [1, 2, 3] });
  const dDocx = await putDoc({ owner: ADM, visibility: 'company', title: 'Site memo qz4', kind: 'docx',
    bodies: ['Memo to the crew about the north lot.', 'Second chunk of the memo.'], pages: [null, null] });
  const dXlsx = await putDoc({ owner: ADM, visibility: 'company', title: 'Bid tab qz4', kind: 'xlsx',
    bodies: ['Sheet: Bid\nItem | Qty | Unit\nTopsoil | 120 | CY', 'Sheet: Bid (continued)\nSeed | 40 | LB', 'Sheet: Notes\nPrices hold 30 days.'], pages: [1, 1, 2] });
  const dPptx = await putDoc({ owner: ADM, visibility: 'company', title: 'Kickoff deck qz4', kind: 'pptx',
    bodies: ['Slide one: schedule.', 'Slide two: safety.'], pages: [1, 2] });
  const dOcr  = await putDoc({ owner: L3, visibility: 'division', division: 'turf', title: 'Scanned ticket qz4', kind: 'pdf', ocr: true,
    bodies: ['Ticket 8812, 14.2 tons.'], pages: [1] });
  const dGaps = await putDoc({ owner: ADM, visibility: 'company', title: 'Gappy notes qz4', kind: 'txt',
    bodies: ['zero', 'three', 'seven', 'twelve'], chunkNos: [0, 3, 7, 12] });
  // Long: 100 chunks of exactly 1,800 characters, ten to a page.
  const dLong = await putDoc({ owner: ADM, visibility: 'company', title: 'Long report qz4', kind: 'pdf' });
  await q(`INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body)
    SELECT $1, $2, g, g / 10 + 1, lpad(g::text, 5, '0') || repeat('x', 1795) FROM generate_series(0, 99) g`, [dLong, CO]);
  // Many short chunks: the 40-chunk cap stops a page before 60,000 characters.
  const dShort = await putDoc({ owner: ADM, visibility: 'company', title: 'Punch list qz4', kind: 'txt' });
  await q(`INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body)
    SELECT $1, $2, g, NULL, 'Punch item ' || g FROM generate_series(0, 49) g`, [dShort, CO]);
  // Exactly 60,000 characters in three chunks, then one more; and one chunk longer than a page.
  const dEdge = await putDoc({ owner: ADM, visibility: 'company', title: 'Edge sizes qz4', kind: 'txt',
    bodies: ['a'.repeat(20000), 'b'.repeat(20000), 'c'.repeat(20000), 'd', 'e'.repeat(70000), 'f'] });

  // What some logins may not read.
  const dPrivate = await putDoc({ owner: L3, visibility: 'private', title: 'Private draft qz4', bodies: ['zz9private words.'], pages: [1] });
  const dFull    = await putDoc({ owner: L3, visibility: 'division', division: 'turf', min_level: 'full', title: 'Level three only qz4', bodies: ['zz9full words.'], pages: [1] });
  const dNarrow  = await putDoc({ owner: L3, folder: fNarrow, visibility: 'company', min_level: 'sales', title: 'Open file in a narrow box qz4', bodies: ['zz9narrow words.'], pages: [1] });
  const dPav     = await putDoc({ owner: PAV, visibility: 'division', division: 'paving', title: 'Paving bid qz4', bodies: ['zz9pav words.'], pages: [1] });
  const dSalesOk = await putDoc({ owner: ADM, visibility: 'company', min_level: 'sales', title: 'Price sheet qz4', bodies: ['Price sheet text.'], pages: [1] });
  const dOther   = await putDoc({ company: CO2, owner: U.other.id, folder: fOther, visibility: 'company', min_level: 'sales', title: 'Other company file qz4', bodies: ['zz9other words.'], pages: [1] });

  // Not finished, a plan set, the original not kept, did not read.
  const dPlan     = await putDoc({ owner: L3, visibility: 'company', kind: 'plans', title: 'Site plans qz4', bodies: ['Sheet C-1 grading.'], pages: [1] });
  const dUpload   = await putDoc({ owner: L1, visibility: 'company', title: 'Half uploaded qz4', status: 'uploading' });
  const dReading  = await putDoc({ owner: L1, visibility: 'company', title: 'Being read qz4', status: 'processing' });
  const dNoOrig   = await putDoc({ owner: ADM, visibility: 'company', title: 'No original qz4', original: false, bodies: ['zz9noorig words.'], pages: [1] });
  const dNoText   = await putDoc({ owner: ADM, visibility: 'company', title: 'Blank scan qz4', status: 'no_text' });
  const dFailed   = await putDoc({ owner: ADM, visibility: 'company', title: 'Broken file qz4', status: 'failed', bodies: ['zz9stray chunk.'], pages: [1] });
  const dFailedNo = await putDoc({ owner: ADM, visibility: 'company', title: 'Broken and gone qz4', status: 'failed', original: false });

  // ── T1: a ready document's chunks, with page and label, in order ────────
  section('T1: a ready document answers its chunks, with each one\'s page and the label');
  await part('T1', async () => {
    let r = await text(U.l1, dPdf);
    assert('a PDF: 200 in the Text view\'s shape', r.statusCode === 200 && shaped(r.body), show(r));
    assert('…id, status ready, label "page", not a scan, from 0, next null', r.body.id === dPdf && r.body.status === 'ready' && r.body.label === 'page'
      && r.body.ocr === false && r.body.from === 0 && r.body.next === null, show(r));
    assert('…its three chunks in order, each with its number and page', JSON.stringify(r.body.chunks.map(c => [c.no, c.page])) === JSON.stringify([[0, 1], [1, 2], [2, 3]]), show(r));
    assert('…made safe as Mathis reads it: \\r\\n is \\n, a control character a space, a tab kept',
      r.body.chunks[1].text === 'Line one\nline two  bell, then a tab\there.', JSON.stringify(r.body.chunks[1]));
    assert('…markup in the text is plain characters, returned as they are (the widget shows them as text)', r.body.chunks[2].text === HOSTILE, JSON.stringify(r.body.chunks[2]));
    r = await text(U.l1, dDocx);
    assert('a Word file: label "page", chunks with no page (null)', r.statusCode === 200 && r.body.label === 'page'
      && JSON.stringify(r.body.chunks.map(c => [c.no, c.page, c.text])) === JSON.stringify([[0, null, 'Memo to the crew about the north lot.'], [1, null, 'Second chunk of the memo.']]), show(r));
    r = await text(U.l1, dXlsx);
    assert('an Excel file: label "sheet", each chunk with its sheet, the "Sheet:" heads kept', r.statusCode === 200 && r.body.label === 'sheet'
      && JSON.stringify(r.body.chunks.map(c => c.page)) === '[1,1,2]' && r.body.chunks[0].text.startsWith('Sheet: Bid\nItem | Qty | Unit'), show(r));
    r = await text(U.l1, dPptx);
    assert('a PowerPoint file: label "slide"', r.statusCode === 200 && r.body.label === 'slide' && r.body.chunks.length === 2, show(r));
    r = await text(U.l1, dOcr);
    assert('a scanned document says so (ocr: true), for the "read from a scan" line', r.statusCode === 200 && r.body.ocr === true, show(r));
    r = await text(U.l3, dPrivate);
    assert('its owner reads their own private document', r.statusCode === 200 && r.body.chunks.length === 1 && r.body.chunks[0].text === 'zz9private words.', show(r));
    r = await text(U.sales, dSalesOk);
    assert('a sales login reads what is filed for sales', r.statusCode === 200 && r.body.chunks.length === 1, show(r));
    r = await text(U.l1, dPdf, '');
    assert('an empty from is from 0', r.statusCode === 200 && r.body.from === 0 && r.body.chunks.length === 3, show(r));
  });

  // ── T2: from / next paging and the 60,000-character cap ────────────────
  section('T2: from/next paging, the 60,000 cap, the 40-chunk cap; a bad from is refused');
  await part('T2', async () => {
    const walk = async (u, id) => {
      const pages = [];
      let from = undefined;
      for (let i = 0; i < 20; i++) {
        const r = await text(u, id, from);
        if (r.statusCode !== 200) { pages.push({ error: show(r) }); break; }
        pages.push(r.body);
        if (r.body.next == null) break;
        from = String(r.body.next);
      }
      return pages;
    };
    let pages = await walk(U.l1, dLong);
    const sizes = pages.map(p => (p.chunks || []).length);
    const chars = pages.map(p => (p.chunks || []).reduce((n, c) => n + c.text.length, 0));
    assert('100 chunks of 1,800 characters: pages of 33, 33, 33 and 1 (the 34th would pass 60,000)', JSON.stringify(sizes) === '[33,33,33,1]', JSON.stringify(sizes));
    assert('…each page within 60,000 characters', chars.every(n => n <= 60000), JSON.stringify(chars));
    assert('…next is the first chunk left out (33, 66, 99), then null; from echoes the ask', JSON.stringify(pages.map(p => p.next)) === '[33,66,99,null]'
      && JSON.stringify(pages.map(p => p.from)) === '[0,33,66,99]', JSON.stringify(pages.map(p => [p.from, p.next])));
    const all = [].concat(...pages.map(p => p.chunks || []));
    assert('…walking the pages gives every chunk once, in order, with its page', all.length === 100 && all.every((c, i) => c.no === i && c.page === Math.floor(i / 10) + 1
      && c.text.startsWith(String(i).padStart(5, '0')) && c.text.length === 1800), all.length);
    pages = await walk(U.l1, dShort);
    assert('50 short chunks: 40 on the first page (the chunk cap), then 10; next 40 then null',
      JSON.stringify(pages.map(p => (p.chunks || []).length)) === '[40,10]' && JSON.stringify(pages.map(p => p.next)) === '[40,null]', JSON.stringify(pages.map(p => [p.from, p.next, (p.chunks || []).length])));
    pages = await walk(U.l1, dEdge);
    assert('exactly 60,000 characters fit one page; the next chunk starts the next',
      pages[0].chunks && pages[0].chunks.length === 3 && pages[0].next === 3, JSON.stringify(pages.map(p => [p.from, p.next, (p.chunks || []).map(c => c.text.length)])));
    assert('…a chunk longer than a page still comes alone, so paging always moves on', pages.length === 4
      && JSON.stringify(pages[1].chunks.map(c => c.text.length)) === '[1]' && pages[1].next === 4
      && JSON.stringify(pages[2].chunks.map(c => c.text.length)) === '[70000]' && pages[2].next === 5
      && JSON.stringify(pages[3].chunks.map(c => c.text.length)) === '[1]' && pages[3].next === null,
      JSON.stringify(pages.map(p => [p.from, p.next, (p.chunks || []).map(c => c.text.length)])));
    let r = await text(U.l1, dGaps, '4');
    assert('from between chunk numbers starts at the next one there; numbers kept as stored',
      r.statusCode === 200 && JSON.stringify(r.body.chunks.map(c => [c.no, c.text])) === '[[7,"seven"],[12,"twelve"]]' && r.body.next === null, show(r));
    r = await text(U.l1, dGaps, '00003');
    assert('from with leading zeros is that number', r.statusCode === 200 && r.body.from === 3 && r.body.chunks[0].no === 3, show(r));
    r = await text(U.l1, dGaps, '99999');
    assert('from past the end: 200, no chunks, next null', r.statusCode === 200 && r.body.chunks.length === 0 && r.body.next === null, show(r));
    for (const from of ['-1', 'abc', '1e309', '123456']) {
      r = await text(U.l1, dPdf, from);
      assert(`from ${from}: 400 "from must be a chunk number."`, r.statusCode === 400 && JSON.stringify(r.body) === JSON.stringify({ error: 'from must be a chunk number.' }), show(r));
    }
  });

  // ── T3: what the login may not read answers as if it did not exist ──────
  section('T3: a document the login may not read: 404 "No such document.", as one that does not exist');
  await part('T3', async () => {
    const missing = await text(U.l1, 99999999);
    assert('a document that does not exist: 404 "No such document."', missing.statusCode === 404 && JSON.stringify(missing.body) === JSON.stringify({ error: 'No such document.' }), show(missing));
    const cases = [
      ['another login\'s private document', U.l1, dPrivate],
      ['a division document below the login\'s level', U.l1, dFull],
      ['a document in a folder the login cannot read (filed for everyone itself)', U.l1, dNarrow],
      ['a division the login lacks', U.l1, dPav],
      ['a sales login, a document filed above sales', U.sales, dDocx],
      ['a sales login, a plan set', U.sales, dPlan],
      ['somebody else\'s unfinished upload', U.l3, dUpload],
      ['another company\'s document', U.l1, dOther],
      ['…and the other company, this one\'s', U.other, dDocx],
    ];
    for (const [label, u, id] of cases) {
      const r = await text(u, id);
      const meta = await call({ token: u.token, query: { id: String(id) } });
      assert(`${label}: 404, the same answer as a missing one and as ?id=N`, r.statusCode === 404 && JSON.stringify(r.body) === JSON.stringify(missing.body)
        && meta.statusCode === 404 && JSON.stringify(meta.body) === JSON.stringify(r.body), `${show(r)} / ?id ${show(meta)}`);
      assert(`${label}: no word of it in the answer`, !/zz9|qz4/.test(JSON.stringify(r.body)), show(r));
    }
  });

  // ── T4: not finished, and plan sets ─────────────────────────────────────
  section('T4: being uploaded or read, and plan sets: 409 in ?part\'s words');
  await part('T4', async () => {
    let r = await text(U.l1, dPlan);
    assert('a plan set: 409 "A plan set has no single original…"', r.statusCode === 409
      && r.body.error === 'A plan set has no single original to download; its sheets are kept one by one.', show(r));
    r = await text(U.l1, dUpload);
    assert('its owner\'s own upload in progress: 409 "This document is still being uploaded or read."', r.statusCode === 409
      && r.body.error === 'This document is still being uploaded or read.', show(r));
    r = await text(U.l3, dReading);
    assert('a document being read: 409, the same sentence', r.statusCode === 409 && r.body.error === 'This document is still being uploaded or read.', show(r));
  });

  // ── T5: the original not kept ───────────────────────────────────────────
  section('T5: the original not kept: 404 in ?part\'s words, and no text');
  await part('T5', async () => {
    const r = await text(U.l1, dNoOrig);
    assert('404 "The original of this document is not kept."', r.statusCode === 404
      && JSON.stringify(r.body) === JSON.stringify({ error: 'The original of this document is not kept.' }), show(r));
    const r2 = await text(U.l1, dFailedNo);
    assert('…a failed one with no original too', r2.statusCode === 404 && r2.body.error === 'The original of this document is not kept.', show(r2));
  });

  // ── T6: did not read, original kept ─────────────────────────────────────
  section('T6: no_text and failed with the original kept: 200 and no chunks');
  await part('T6', async () => {
    let r = await text(U.l1, dNoText);
    assert('no_text: 200 in the shape, status no_text, no chunks, next null', r.statusCode === 200 && shaped(r.body)
      && r.body.status === 'no_text' && r.body.chunks.length === 0 && r.body.next === null && r.body.label === 'page', show(r));
    r = await text(U.l1, dFailed);
    assert('failed: 200, no chunks, even with a chunk row left behind', r.statusCode === 200 && r.body.status === 'failed'
      && r.body.chunks.length === 0 && !/zz9stray/.test(JSON.stringify(r.body)), show(r));
  });

  // ── T7: no library ──────────────────────────────────────────────────────
  section('T7: a login with no library: 403');
  await part('T7', async () => {
    EXPECT.lib = 0;
    const r = await text(U.field, dDocx);
    assert('a field-only login: 403 in the library\'s words, no library statement', r.statusCode === 403
      && r.body.error === lib.NO_LIBRARY && EXPECT.lib === 0, `${show(r)} (${EXPECT.lib})`);
    const none = await call({ query: { id: String(dDocx), text: '1' } });
    assert('no sign-in: 401, nothing read', none.statusCode === 401 && !/Memo/.test(JSON.stringify(none.body)), show(none));
  });

  // ── T8: narrowed between the row and the chunks ─────────────────────────
  section('T8: a document made unreadable after its row was read answers no text');
  await part('T8', async () => {
    const dMoving = await putDoc({ owner: L3, visibility: 'company', title: 'Moving file qz4', bodies: ['zz9moving words.'], pages: [1] });
    let r = await text(U.l1, dMoving);
    assert('before: l1 reads it', r.statusCode === 200 && r.body.chunks.length === 1, show(r));
    EXPECT.before = t => (/FROM mathis_library_chunks/.test(t)
      ? q("UPDATE mathis_library_docs SET visibility = 'private', division = NULL WHERE id = $1", [dMoving]) : null);
    r = await text(U.l1, dMoving);
    assert('made private to its owner between the two statements: no chunks, no word of it', EXPECT.before === null && r.statusCode === 200
      && r.body.chunks.length === 0 && r.body.next === null && !/zz9moving/.test(JSON.stringify(r.body)), show(r));
    await q("UPDATE mathis_library_docs SET visibility = 'company' WHERE id = $1", [dMoving]);
    EXPECT.before = t => (/FROM mathis_library_chunks/.test(t)
      ? q("UPDATE mathis_library_docs SET status = 'processing' WHERE id = $1", [dMoving]) : null);
    r = await text(U.l1, dMoving);
    assert('sent back to be read again between the two statements: no chunks', EXPECT.before === null && r.statusCode === 200
      && r.body.chunks.length === 0 && !/zz9moving/.test(JSON.stringify(r.body)), show(r));
    r = await text(U.l1, dMoving);
    assert('…and after: 409 while it is read', r.statusCode === 409, show(r));
    EXPECT.before = null;
  });

  // ── 1. Exactly where part 0 is: every login, every document ─────────────
  section('Exactly where ?part=0 is answered: every login × every document');
  await part('oracle', async () => {
    const logins = ['l3', 'l1', 'sales', 'pav', 'coAdm', 'other'].map(k => U[k]);
    let pairs = 0;
    const off = [];
    for (const u of logins) {
      for (const d of ALL) {
        const t = await text(u, d.id);
        const p = await part0(u, d.id);
        pairs++;
        const same = t.statusCode === p.statusCode && (t.statusCode === 200 ? shaped(t.body) && typeof p.body.data === 'string'
          : JSON.stringify(t.body) === JSON.stringify(p.body));
        if (!same) off.push(`${u.key} × ${d.title}: text ${show(t)} / part ${show(p)}`);
      }
    }
    assert(`?text=1 answers (code and words) exactly where ?part=0 does, ${pairs} pairs`, off.length === 0 && pairs === logins.length * ALL.length, off.slice(0, 4).join(' | '));
  });

  // ── 2. The text Mathis reads ────────────────────────────────────────────
  section('The text read_library_document gives Mathis for the same login');
  await part('same text', async () => {
    const sql = realNeon.neon(process.env.DATABASE_URL);
    for (const [label, id] of [['a PDF', dPdf], ['an Excel file', dXlsx], ['a Word file', dDocx], ['a scan', dOcr]]) {
      const r = await text(U.l1, id);
      EXPECT.company = CO;
      const m = await lib.readDocument(sql, U.l1.authz, id, { fromChunk: 0, maxChars: 60000 });
      assert(`${label}: the chunks, strung with Mathis's page markers, are its read word for word`, r.statusCode === 200 && m && m.nextChunk === null
        && asMathisReads(r.body.label, r.body.chunks) === m.text, m ? JSON.stringify([asMathisReads(r.body.label, r.body.chunks), m.text]) : 'no read');
    }
  });

  // ── 3. Statements ───────────────────────────────────────────────────────
  section('Statements: this login\'s company in every one; three at most');
  await part('statements', async () => {
    EXPECT.lib = 0;
    const r = await text(U.l1, dLong, '33');
    assert('one page of text: three library statements (folders, the row, the chunks)', r.statusCode === 200 && EXPECT.lib === 3, `${EXPECT.lib} statements`);
    EXPECT.lib = 0;
    await text(U.l1, dPrivate);
    assert('a refused document: two (no chunk read)', EXPECT.lib === 2, `${EXPECT.lib}`);
    EXPECT.lib = 0;
    await text(U.l1, dPdf, 'abc');
    assert('a bad from: none', EXPECT.lib === 0, `${EXPECT.lib}`);
    assert('every library statement named the asking login\'s company', EXPECT.violations.length === 0, EXPECT.violations.slice(0, 3).join(' | '));
  });

  await clearCompanies();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); console.log(`\n${passed} passed, ${failed + 1} failed`); process.exit(1); });
