#!/usr/bin/env node
'use strict';
/**
 * Tests for Mathis reading a job document (api/lib/mathis-vault.js,
 * read_job_document) and for the read gate it shares with the Download
 * button (api/lib/vault-gate.js, used by api/document-download.js).
 *
 * Run: node scripts/test-mathis-vault.js
 *      No database and no network: `sql` is an in-memory stand-in that answers
 *      the gate's own statements (and the account read behind every token),
 *      and storage, fetch, the text readers and the scan reader are stubs.
 *
 * What these hold the code to, worst first:
 *
 *   1. The Download button's answers did not move. api/document-download.js
 *      as it was at a565cff (read from git) and as it is now are run side by
 *      side over a grid of logins × divisions × document ids × purchase
 *      orders × storage on/off × a database that fails at each statement:
 *      every status, body, header, thrown error and SQL statement the same.
 *      The new one is also held to an oracle written from the rule's sentence
 *      (holds the division, else central purchasing through one linked order
 *      of that division; company and division in the WHERE; the trash for a
 *      division admin alone, never under the carve-out). Without the commit
 *      in this clone the side-by-side half is skipped, loudly.
 *   2. Mathis opens exactly what the gate opens, less the trash and the
 *      carve-out: the same grid through run(), against the same oracle. A
 *      refusal reads one of two sentences, names no division, and fetches
 *      nothing; an unheld division and one that does not exist read the same.
 *   3. The digest is read_library_document's, key for key (built by the real
 *      mathis-tools runTool over a stubbed library), plus downloadable: false
 *      and open; the server's fencing (libraryForModel) keeps every word of
 *      the file inside the OUTSIDE MATERIAL block.
 *   4. Reading: the 20 MB cap (declared and streamed), the scan path (the
 *      Library's 10-page limit, its budget, its failures), unsupported and
 *      mislabelled files, paging by page and by part, time limits, the keep
 *      (one fetch for many reads; failures that may pass are not kept).
 */

const path   = require('path');
const Module = require('module');
const { execFileSync } = require('child_process');
const root = p => path.resolve(__dirname, '..', p);

process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-mathis-vault';
// Never reaches a network: the stand-in below answers every statement.
process.env.DATABASE_URL = 'postgres://vault:test@ep-vault-test.invalid/neondb';
const S3 = {
  S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com', S3_BUCKET: 'fct-test',
  S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test',
};
const storageOn  = () => Object.assign(process.env, S3);
const storageOff = () => { for (const k of Object.keys(S3)) delete process.env[k]; };
storageOn();

let passed = 0, failed = 0, skipped = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}
const section = name => console.log(`\n${name}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Run fn with console.error quiet (the failure paths log by design). */
async function quiet(fn) {
  const realError = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = realError; }
}

// ── The driver: every handler's neon() is this stand-in ───────────────────
const realNeon = require('@neondatabase/serverless');
const neonPath = require.resolve('@neondatabase/serverless');
let currentSql = null;
require.cache[neonPath] = {
  id: neonPath, filename: neonPath, loaded: true,
  exports: { ...realNeon, neon: () => currentSql },
};

const jwt     = require('jsonwebtoken');
const auth    = require(root('api/lib/auth.js'));
const mctx    = require(root('api/lib/mathis-context.js'));
const storage = require(root('api/lib/storage.js'));
const gate    = require(root('api/lib/vault-gate.js'));
const vault   = require(root('api/lib/mathis-vault.js'));
const docTextReal = require(root('api/lib/doc-text.js'));

// A signed URL that says what it was asked for, the same on every call: the
// real one carries the clock, which would differ between two handlers.
storage.presignDownload = (key, opts) => `signed://${key}?${JSON.stringify(opts || {})}`;

// ── The company's records ─────────────────────────────────────────────────

const DELETED = '2026-12-10T12:00:00Z';
const DB = {
  users: new Map(),
  docs: [
    { id: 'd-turf',      company_code: 'FCT', division: 'turf',     filename: 'Turf contract.pdf', content_type: 'application/pdf', storage_key: 'FCT/turf/j1/d-turf/Turf contract.pdf', deleted_at: null },
    { id: 'd-turf-del',  company_code: 'FCT', division: 'turf',     filename: 'Old.pdf',           content_type: 'application/pdf', storage_key: 'FCT/turf/j1/d-turf-del/Old.pdf',       deleted_at: DELETED },
    { id: 'd-turf-po',   company_code: 'FCT', division: 'turf',     filename: 'Receipt.jpg',       content_type: 'image/jpeg',      storage_key: 'FCT/turf/j1/d-turf-po/Receipt.jpg',    deleted_at: null },
    { id: 'd-pave',      company_code: 'FCT', division: 'paving',   filename: 'CNX contract.pdf',  content_type: 'application/pdf', storage_key: 'FCT/paving/j9/d-pave/CNX contract.pdf', deleted_at: null },
    { id: 'd-pave-del',  company_code: 'FCT', division: 'paving',   filename: 'Gone.pdf',          content_type: 'application/pdf', storage_key: 'FCT/paving/j9/d-pave-del/Gone.pdf',   deleted_at: DELETED },
    { id: 'd-pave-po',   company_code: 'FCT', division: 'paving',   filename: 'Ticket.pdf',        content_type: 'application/pdf', storage_key: 'FCT/paving/j9/d-pave-po/Ticket.pdf',  deleted_at: null },
    { id: 'd-pave-podel', company_code: 'FCT', division: 'paving',  filename: 'Ticket2.pdf',       content_type: 'application/pdf', storage_key: 'FCT/paving/j9/d-pave-podel/T2.pdf',   deleted_at: DELETED },
    { id: 'd-quarry',    company_code: 'FCT', division: 'quarry',   filename: 'Permit.pdf',        content_type: 'application/pdf', storage_key: 'FCT/quarry/_/d-quarry/Permit.pdf',    deleted_at: null },
    { id: 'd-general',   company_code: 'FCT', division: 'purchase_orders', filename: 'Shop.pdf',   content_type: 'application/pdf', storage_key: 'FCT/po/_/d-general/Shop.pdf',         deleted_at: null },
    { id: 'd-kiewit',    company_code: 'FCT', division: 'kiewit',   filename: 'Kiewit.pdf',        content_type: 'application/pdf', storage_key: 'FCT/kiewit/k1/d-kiewit/Kiewit.pdf',   deleted_at: null },
    // Another company's file, under an id that is also… its own.
    { id: 'd-oth',       company_code: 'OTH', division: 'turf',     filename: 'Theirs.pdf',        content_type: 'application/pdf', storage_key: 'OTH/turf/x/d-oth/Theirs.pdf',         deleted_at: null },
  ],
  links: [
    { document_id: 'd-pave-po',    company_code: 'FCT', link_type: 'po', target_id: 'po-p1' },
    { document_id: 'd-pave-podel', company_code: 'FCT', link_type: 'po', target_id: 'po-p1' },
    { document_id: 'd-turf-po',    company_code: 'FCT', link_type: 'po', target_id: 'po-t1' },
    { document_id: 'd-general',    company_code: 'FCT', link_type: 'po', target_id: 'po-g1' },
    { document_id: 'd-pave',       company_code: 'FCT', link_type: 'folder', target_id: 'po-p2' },
    { document_id: 'd-oth',        company_code: 'OTH', link_type: 'po', target_id: 'po-p1' },
  ],
  blobs: {
    'FCT:fct_purchase_orders:paving': [{ id: 'po-p1', project_id: 'j9' }, { id: 'po-p2', project_id: null }],
    'FCT:fct_purchase_orders:turf': [{ id: 'po-t1', project_id: 'j1' }],
    'FCT:fct_purchase_orders:purchase_orders': [{ id: 'po-g1' }],
    'OTH:fct_purchase_orders:turf': [{ id: 'po-p1' }],
  },
};

// The accounts behind the tokens, as users and companies hold them.
const U = {};
function user(name, id, row) {
  U[name] = id;
  DB.users.set(id, Object.assign({
    division_roles: null, divisions: null, role: 'level1', is_platform_admin: false,
    company_code: 'FCT', allowed_divisions: null,
  }, row));
}
user('TURF_SALES',   1, { division_roles: { turf: 'sales' }, role: 'sales' });
user('TURF_L1',      2, { division_roles: { turf: 'level1' } });
user('TURF_L2',      3, { division_roles: { turf: 'level2' } });
user('TURF_L3',      4, { division_roles: { turf: 'level3' } });
user('TURF_ADMIN',   5, { division_roles: { turf: 'admin' }, role: 'admin' });
user('PAVING_ADMIN', 6, { division_roles: { paving: 'admin' } });
// users.role admin with no turf role: payload.role reads 'admin', which is
// not this login's paving level (level1).
user('PAVING_L1_ROLE_ADMIN', 7, { division_roles: { paving: 'level1' }, role: 'admin' });
user('PLATFORM',     8, { division_roles: {}, role: 'admin', is_platform_admin: true });
user('OTHER_CO',     9, { division_roles: { turf: 'admin', paving: 'admin' }, role: 'admin', company_code: 'OTH' });
user('BUYER',       10, { division_roles: { purchase_orders: 'level1' } });
user('BUYER_ADMIN', 11, { division_roles: { purchase_orders: 'admin' } });
user('BUYER_TURF_L1', 12, { division_roles: { purchase_orders: 'level3', turf: 'level1' } });
user('LEGACY',      13, { division_roles: null, divisions: ['turf', 'paving'], role: 'admin' });
user('LEGACY_NONE', 14, { division_roles: null, divisions: null, allowed_divisions: null });
user('NO_ACCESS',   15, { division_roles: { turf: 'no_access' } });
user('FIELD',       16, { division_roles: { timesheet: 'level1', fuel: 'level1' } });
user('KIEWIT',      17, { division_roles: { kiewit: 'level2', mansio: 'level1', quarry: 'level3' } });
user('CODER',       18, { division_roles: { payroll: 'level2', timesheet: 'level1' } });
// Purchasing logins whose fallback role reads admin (users.role, or the turf
// role): only the carve-out's own bar keeps them out of another division's trash.
user('BUYER_ROLE_ADMIN', 19, { division_roles: { purchase_orders: 'level1' }, role: 'admin' });
user('TURF_ADMIN_BUYER', 20, { division_roles: { turf: 'admin', purchase_orders: 'level1' }, role: 'admin' });
const companyOf = name => DB.users.get(U[name]).company_code;
const tokenFor = name => jwt.sign({ userId: U[name], companyCode: companyOf(name), username: name.toLowerCase() }, process.env.JWT_SECRET);
const LOGINS = Object.keys(U);

/**
 * A stand-in for the driver that answers the statements these handlers make,
 * and only those (anything else is a failure to look at). `failOn` makes the
 * statement it matches fail as a database outage would.
 */
function makeSql(log, failOn) {
  return function sql(strings, ...values) {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    log.push({ text, values });
    return new Promise((resolve, reject) => {
      if (failOn && failOn.test(text)) { reject(new Error('the database is down')); return; }
      if (/FROM users u JOIN companies c ON c\.code = u\.company_code WHERE u\.id = \? LIMIT 1$/.test(text)) {
        const row = DB.users.get(Number(values[0]));
        resolve(row ? [row] : []);
      } else if (text === 'SELECT value, updated_at::text AS updated_at FROM app_data WHERE key = ?') {
        const v = DB.blobs[values[0]];
        resolve(v === undefined ? [] : [{ value: v, updated_at: '2026-12-16 10:00:00.123456+00' }]);
      } else if (text === "SELECT 1 FROM document_links WHERE document_id = ? AND company_code = ? AND link_type = 'po' AND target_id = ? LIMIT 1") {
        const [id, co, target] = values;
        resolve(DB.links.some(l => l.document_id === id && l.company_code === co && l.link_type === 'po' && l.target_id === target)
          ? [{ '?column?': 1 }] : []);
      } else if (text === 'SELECT id, filename, content_type, storage_key, deleted_at FROM project_documents WHERE id = ? AND company_code = ? AND division = ?') {
        const [id, co, div] = values;
        resolve(DB.docs.filter(d => d.id === id && d.company_code === co && d.division === div)
          .map(d => ({ id: d.id, filename: d.filename, content_type: d.content_type, storage_key: d.storage_key, deleted_at: d.deleted_at ? new Date(d.deleted_at) : null })));
      } else {
        reject(new Error('unexpected statement: ' + text));
      }
    });
  };
}

function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined, ended: false,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; this.ended = true; return this; },
    end() { this.ended = true; return this; },
  };
}

async function callHandler(handler, { login, query, method = 'GET', failOn = null, token }) {
  const log = [];
  currentSql = makeSql(log, failOn);
  const t = token !== undefined ? token : (login ? tokenFor(login) : null);
  const req = { method, query: query || {}, headers: t ? { authorization: 'Bearer ' + t } : {} };
  const res = mkRes();
  let threw = null;
  await quiet(async () => {
    try { await handler(req, res); } catch (e) { threw = String(e && e.message); }
  });
  return { status: res.statusCode, body: res.body, ended: res.ended, headers: res.headers, threw, log };
}

/** The payload requireAuth builds for a login, through the same stand-in. */
async function payloadOf(login) {
  const log = [];
  currentSql = makeSql(log, null);
  const r = await auth.authenticate({ headers: { authorization: 'Bearer ' + tokenFor(login) } });
  return r.payload;
}

// ── The rule, written from its sentence, without the code under test ─────

const ALL_DIVS = ['turf', 'dust', 'paving', 'kiewit', 'mansio', 'trucking', 'quarry', 'intercompany', 'executive', 'scheduler',
  'timesheet', 'payroll', 'fuel', 'fuel_admin', 'driver', 'quarry_sales', 'purchase_orders', 'safety'];
const PO_SOURCE = ['turf', 'paving', 'kiewit', 'mansio', 'quarry'];
const VAULT_DIVS = ['turf', 'paving', 'kiewit', 'mansio', 'quarry', 'dust', 'trucking', 'intercompany', 'purchase_orders'];
const normDiv = v => {
  if (!v) return null;
  const s = String(v).toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return ALL_DIVS.includes(s) ? s : null;
};
function holds(p, d) {
  if (p.isPlatformAdmin) return true;
  if (p.divisionRoles && typeof p.divisionRoles === 'object') {
    const r = p.divisionRoles[d];
    return Boolean(r) && r !== 'no_access';
  }
  if (Array.isArray(p.allowedDivisions) && p.allowedDivisions.length) return p.allowedDivisions.includes(d);
  return d === 'turf';
}
function levelIn(p, d) {
  if (p.isPlatformAdmin) return 'admin';
  const r = p.divisionRoles && p.divisionRoles[d];
  if (r && r !== 'no_access') return r;
  return p.role || 'level1';
}

/** What the Download button answers: { status[, key] }. */
function expectDownload(p, q, configured) {
  const division = normDiv(q.division) || 'turf';
  const id = q.id ? String(q.id) : null;
  if (!id) return { status: 400 };
  if (!configured) return { status: 503 };
  let carve = false;
  if (!holds(p, division)) {
    const buyer = holds(p, 'purchase_orders') && (PO_SOURCE.includes(division) || division === 'purchase_orders');
    const po = q.poId && buyer && (DB.blobs[`${p.companyCode}:fct_purchase_orders:${division}`] || []).some(x => x.id === String(q.poId));
    if (!po) return { status: 403 };
    const linked = DB.links.some(l => l.document_id === id && l.company_code === p.companyCode && l.link_type === 'po' && l.target_id === String(q.poId));
    if (!linked) return { status: 404 };
    carve = true;
  }
  const doc = DB.docs.find(d => d.id === id && d.company_code === p.companyCode && d.division === division);
  if (!doc) return { status: 404 };
  if (doc.deleted_at && (carve || levelIn(p, division) !== 'admin')) return { status: 404 };
  return { status: 200, key: doc.storage_key };
}

/** What Mathis answers: 'ok' | 'division' | 'missing'. */
function expectVault(p, division, id) {
  if (typeof division !== 'string' || !VAULT_DIVS.includes(division) || !holds(p, division)) return 'division';
  const doc = DB.docs.find(d => d.id === id && d.company_code === String(p.companyCode).toUpperCase() && d.division === division);
  if (!doc || doc.deleted_at) return 'missing';
  return 'ok';
}

// ── Stubs for reading ─────────────────────────────────────────────────────

// What object storage holds, by storage key.
const STORE = new Map();
const io = { fetches: 0, presigns: [], pulled: 0, storageConfigured: true };
const FETCH_DEFAULT = (url, { signal } = {}) => {
  io.fetches++;
  const key = decodeURIComponent(String(url).replace(/^https:\/\/store\.test\//, '').split('?')[0]);
  const obj = STORE.get(key);
  if (!obj) return Promise.resolve({ ok: false, status: 404, headers: { get: () => null } });
  if (obj.hang) {
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  }
  if (obj.status) return Promise.resolve({ ok: false, status: obj.status, headers: { get: () => null } });
  const bytes = obj.bytes;
  let at = 0;
  const CH = 1024 * 1024;
  const body = new ReadableStream({
    pull(ctrl) {
      if (signal && signal.aborted) { ctrl.error(new Error('aborted')); return; }
      if (at >= bytes.length) { ctrl.close(); return; }
      const piece = bytes.subarray(at, Math.min(bytes.length, at + CH));
      at += piece.length;
      io.pulled += piece.length;
      ctrl.enqueue(new Uint8Array(piece.buffer, piece.byteOffset, piece.byteLength));
    },
  }, { highWaterMark: 0 });   // nothing is pulled until the reader asks
  const length = obj.declare != null ? obj.declare : (obj.noLength ? null : bytes.length);
  return Promise.resolve({ ok: true, status: 200, headers: { get: h => (/^content-length$/i.test(h) && length != null ? String(length) : null) }, body });
};
vault._deps.fetch = FETCH_DEFAULT;
vault._deps.storage = () => ({
  isConfigured: () => io.storageConfigured,
  presignDownload: (key, opts) => { io.presigns.push({ key, opts }); return `https://store.test/${encodeURIComponent(key)}?X-Amz-Expires=${opts && opts.expiresIn}`; },
});

// The text readers. A file's bytes are "FILE:<name>"; FILES says how each reads.
const FILES = new Map();
const readerLog = { extract: 0, ocr: [] };
const fileBytes = name => Buffer.from('FILE:' + name);
const nameOf = buf => String(Buffer.isBuffer(buf) ? buf.subarray(0, 300).toString('latin1') : '').replace(/^FILE:/, '').split(/[\s\0]/)[0];
const stubDocText = {
  typeFromName: docTextReal.typeFromName,
  detectType(buf, filename) {
    const f = FILES.get(nameOf(buf));
    if (f && f.detect) return f.detect;
    return docTextReal.typeFromName(filename);
  },
  async extractText(buf, opts) {
    readerLog.extract++;
    const f = FILES.get(nameOf(buf));
    if (!f) throw new Error('no such stub file: ' + nameOf(buf));
    if (f.extractDelay) await sleep(f.extractDelay);
    if (f.extractError) throw f.extractError;
    return JSON.parse(JSON.stringify(f.extract));
  },
};
let ocrImpl = null;
const stubDocOcr = {
  async ocrDocument(args) {
    readerLog.ocr.push({ kind: args.kind, contentType: args.contentType, budgetMs: args.budgetMs, pages: (args.pages || []).length, bytes: args.buffer && args.buffer.length });
    if (!ocrImpl) throw new Error('no OCR stub');
    return ocrImpl(args);
  },
};
vault._deps.docText = () => stubDocText;
vault._deps.docOcr = () => stubDocOcr;

/** Put a file in the vault (the records) and in storage, readable as `read`. */
let nextId = 1;
function addFile(filename, read = {}, { division = 'turf', company = 'FCT', id, storeAs } = {}) {
  const docId = id || `v-${nextId++}`;
  const key = `${company}/${division}/j/${docId}/${filename}`;
  DB.docs.push({ id: docId, company_code: company, division, filename, content_type: storage.mimeFor(filename), storage_key: key, deleted_at: null });
  const bytes = storeAs || fileBytes(docId);
  STORE.set(key, Object.assign({ bytes }, read.store || {}));
  FILES.set(docId, read);
  return { id: docId, key };
}
const pdfPages = (n, f) => ({ pages: Array.from({ length: n }, (_, i) => ({ page: i + 1, text: f(i + 1) })), thin: false, warnings: [], pageCount: n });

async function runAs(login, input, extra = {}) {
  const p = await payloadOf(login);
  const authz = mctx.authzFrom(p);
  const log = [];
  const sql = makeSql(log, extra.failOn || null);
  const out = await quiet(() => vault.run(Object.assign({ sql, companyCode: authz.companyCode, authz, division: null }, extra.c || {}), input));
  return Object.assign({ log }, out);
}

// ── 1. The Download button's answers did not move ─────────────────────────

(async () => {
  const newHandler = require(root('api/document-download.js'));

  section('1. api/document-download.js: the oracle, and the old file side by side');

  let oldHandler = null;
  try {
    const src = execFileSync('git', ['-C', root('.'), 'show', 'a565cff:api/document-download.js'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const filename = root('api/document-download.js');
    const m = new Module(filename, module);
    m.filename = filename;
    m.paths = Module._nodeModulePaths(path.dirname(filename));
    m._compile(src, filename);
    oldHandler = m.exports;
    assert('the old file (a565cff) is the one with the gate written inline', /resolvePODocScope\(sql/.test(src) && !/vault-gate/.test(src));
  } catch (e) {
    skipped++;
    console.log(`  ⚠ SKIPPED the side-by-side half: commit a565cff is not in this clone (${String(e.message).split('\n')[0]}).`
      + ' Fetch more history (git fetch --deepen=300 origin <branch>) to run it.');
  }

  const divisions = ['turf', 'paving', 'quarry', 'purchase_orders', 'kiewit', 'TURF ', 'bogus', undefined];
  const ids = ['d-turf', 'd-turf-del', 'd-turf-po', 'd-pave', 'd-pave-del', 'd-pave-po', 'd-pave-podel', 'd-quarry', 'd-general', 'd-kiewit', 'd-oth', 'nope', undefined];
  const pos = [undefined, 'po-p1', 'po-p2', 'po-t1', 'po-g1', 'po-x'];
  let cases = 0, oracleMiss = [], diffs = [], statuses = {};
  for (const login of LOGINS) {
    const p = await payloadOf(login);
    for (const division of divisions) {
      for (const id of ids) {
        for (const poId of pos) {
          for (const inline of [undefined, '1']) {
            const query = { division, id, poId, inline };
            for (const k of Object.keys(query)) if (query[k] === undefined) delete query[k];
            const got = await callHandler(newHandler, { login, query });
            cases++;
            const want = expectDownload(p, query, true);
            statuses[got.status] = (statuses[got.status] || 0) + 1;
            const okKey = want.status !== 200 || (got.body && String(got.body.url).startsWith(`signed://${want.key}?`));
            if (got.status !== want.status || !okKey || got.threw) {
              if (oracleMiss.length < 5) oracleMiss.push(`${login} ${JSON.stringify(query)} → ${got.status} ${JSON.stringify(got.body)} (want ${want.status})`);
              else oracleMiss.push('…');
            }
            if (oldHandler) {
              const was = await callHandler(oldHandler, { login, query });
              const a = JSON.stringify([was.status, was.body, was.ended, was.headers, was.threw, was.log]);
              const b = JSON.stringify([got.status, got.body, got.ended, got.headers, got.threw, got.log]);
              if (a !== b && diffs.length < 5) diffs.push(`${login} ${JSON.stringify(query)}\n      old ${a.slice(0, 400)}\n      new ${b.slice(0, 400)}`);
            }
          }
        }
      }
    }
  }
  assert(`the new handler answers as the rule says, over ${cases} requests (statuses ${JSON.stringify(statuses)})`,
    !oracleMiss.length, oracleMiss.slice(0, 5).join('\n      '));
  assert('the grid reaches every answer: 200, 400, 403, 404', [200, 400, 403, 404].every(s => statuses[s] > 0), JSON.stringify(statuses));
  if (oldHandler) {
    assert(`…and exactly as the old file did, status, body, headers and every SQL statement (${cases} requests)`,
      !diffs.length, diffs.join('\n    '));
  }

  // The answers that matter most, spelled out.
  const one = async (login, query) => (await callHandler(newHandler, { login, query })).status;
  assert('a paving admin opens a file in paving\'s trash', await one('PAVING_ADMIN', { division: 'paving', id: 'd-pave-del' }) === 200);
  assert('a paving level 1 whose users.role reads admin does not', await one('PAVING_L1_ROLE_ADMIN', { division: 'paving', id: 'd-pave-del' }) === 404);
  assert('a turf admin cannot open paving\'s trash (no paving role: 403)', await one('TURF_ADMIN', { division: 'paving', id: 'd-pave-del' }) === 403);
  assert('central purchasing opens a file on its order in paving', await one('BUYER', { division: 'paving', id: 'd-pave-po', poId: 'po-p1' }) === 200);
  assert('…not one in the trash, even a purchasing admin', await one('BUYER_ADMIN', { division: 'paving', id: 'd-pave-podel', poId: 'po-p1' }) === 404);
  assert('…nor a purchasing login whose fallback role reads admin', await one('BUYER_ROLE_ADMIN', { division: 'paving', id: 'd-pave-podel', poId: 'po-p1' }) === 404
    && await one('TURF_ADMIN_BUYER', { division: 'paving', id: 'd-pave-podel', poId: 'po-p1' }) === 404);
  assert('…not a file the order does not hold (404)', await one('BUYER', { division: 'paving', id: 'd-pave', poId: 'po-p1' }) === 404);
  assert('…nothing without naming an order (403)', await one('BUYER', { division: 'paving', id: 'd-pave-po' }) === 403);
  assert('…nor through an order of another division (403)', await one('BUYER', { division: 'paving', id: 'd-pave-po', poId: 'po-t1' }) === 403);
  assert('another company never reaches FCT\'s file', await one('OTHER_CO', { division: 'paving', id: 'd-pave' }) === 404);
  assert('sales opens a live turf file', await one('TURF_SALES', { division: 'turf', id: 'd-turf' }) === 200);

  // Storage off, a bad token, and a database that fails at each statement.
  storageOff();
  const off = await callHandler(newHandler, { login: 'TURF_L1', query: { division: 'turf', id: 'd-turf' } });
  assert('storage not set up: 503, before any division check', off.status === 503 && off.log.length === 1, JSON.stringify(off));
  if (oldHandler) {
    const offOld = await callHandler(oldHandler, { login: 'TURF_L1', query: { division: 'turf', id: 'd-turf' } });
    assert('…as before', JSON.stringify(offOld) === JSON.stringify(off));
  }
  storageOn();
  const failCases = [
    ['the account read', /FROM users u/], ['the purchase-order list', /FROM app_data/],
    ['the order\'s link', /FROM document_links/], ['the document', /FROM project_documents/],
  ];
  const failQueries = [
    ['TURF_L1', { division: 'turf', id: 'd-turf' }],
    ['BUYER', { division: 'paving', id: 'd-pave-po', poId: 'po-p1' }],
    ['PAVING_ADMIN', { division: 'paving', id: 'd-pave-del' }],
  ];
  let failDiffs = [];
  const failShapes = {};
  for (const [what, failOn] of failCases) {
    for (const [login, query] of failQueries) {
      const got = await callHandler(newHandler, { login, query, failOn });
      failShapes[`${what}|${login}`] = `${got.status}${got.threw ? ' threw' : ''}`;
      if (oldHandler) {
        const was = await callHandler(oldHandler, { login, query, failOn });
        if (JSON.stringify(was) !== JSON.stringify(got)) failDiffs.push(`${what} ${login}: old ${JSON.stringify([was.status, was.body, was.threw])} new ${JSON.stringify([got.status, got.body, got.threw])}`);
      }
    }
  }
  assert('a failed account read is 503; a failed document read is a 500 JSON answer',
    failShapes['the account read|TURF_L1'] === '503' && failShapes['the document|TURF_L1'] === '500', JSON.stringify(failShapes));
  assert('a failed order-list or link read throws out of the handler, as the division stage always has',
    failShapes['the purchase-order list|BUYER'] === '200 threw' && failShapes['the order\'s link|BUYER'] === '200 threw', JSON.stringify(failShapes));
  if (oldHandler) assert('…every failure answered exactly as the old file answered it', !failDiffs.length, failDiffs.join('\n    '));
  const noTok = await callHandler(newHandler, { login: null, query: { division: 'turf', id: 'd-turf' }, token: null });
  assert('no token: 401', noTok.status === 401 && noTok.body && /log in/.test(noTok.body.error));
  const opt = await callHandler(newHandler, { login: 'TURF_L1', method: 'OPTIONS', query: {} });
  const post = await callHandler(newHandler, { login: 'TURF_L1', method: 'POST', query: {} });
  assert('OPTIONS 200 and POST 405, unchanged', opt.status === 200 && opt.ended && post.status === 405);

  // ── 2. Mathis opens what the gate opens ─────────────────────────────────

  section('2. read_job_document: who may open what');

  // Every file reads as one page of plain text.
  for (const d of DB.docs) {
    STORE.set(d.storage_key, { bytes: fileBytes(d.id) });
    FILES.set(d.id, { extract: pdfPages(1, () => `The text of ${d.id}.`) });
  }
  const NAMES = Object.values(mctx.JOB_PAGE_NAME).concat(['Quarry', 'Dust', 'Trucking', 'Intercompany', 'Purchase Orders', 'Payroll', 'Kiewit', 'Mansio']);
  const namesDivision = s => ALL_DIVS.some(d => new RegExp(`\\b${d}\\b`, 'i').test(s)) || NAMES.some(n => s.toLowerCase().includes(n.toLowerCase()));
  const vDivisions = VAULT_DIVS.concat(['payroll', 'timesheet', 'Turf', 'bogus', '', 7, null]);
  const vIds = ['d-turf', 'd-turf-del', 'd-turf-po', 'd-pave', 'd-pave-del', 'd-pave-po', 'd-quarry', 'd-general', 'd-kiewit', 'd-oth', 'nope', '', '../d-turf', 'x'.repeat(200), 42, null];
  let vCases = 0, vMiss = [], vNamed = [], vFetchedOnRefusal = [], vAnswers = {};
  for (const login of LOGINS) {
    const p = await payloadOf(login);
    const authz = mctx.authzFrom(p);
    for (const division of vDivisions) {
      for (const id of vIds) {
        vault._test.clearCache();
        const before = io.fetches;
        const out = await runAs(login, { division, document_id: id });
        vCases++;
        const want = expectVault(authz, division, typeof id === 'string' ? id : String(id));
        const got = out.digest ? 'ok' : out.error === vault._test.NO_DIVISION ? 'division' : out.error === vault._test.NOT_FOUND ? 'missing' : 'other';
        vAnswers[got] = (vAnswers[got] || 0) + 1;
        if (got !== want) vMiss.push(`${login} ${JSON.stringify(division)} ${JSON.stringify(id)} → ${got} ${out.error || ''} (want ${want})`);
        if (out.error && namesDivision(out.error)) vNamed.push(`${login} ${division}: ${out.error}`);
        if (out.error && io.fetches !== before) vFetchedOnRefusal.push(`${login} ${division} ${id}`);
        if (out.digest && (out.digest.open.division !== division || out.digest.open.id !== id)) vMiss.push(`${login} ${division} ${id}: open ${JSON.stringify(out.digest.open)}`);
      }
    }
  }
  assert(`run() opens exactly what the rule opens, less the trash and the carve-out (${vCases} reads, ${JSON.stringify(vAnswers)})`,
    !vMiss.length, vMiss.slice(0, 6).join('\n      '));
  assert('every answer the grid can give is reached', ['ok', 'division', 'missing'].every(k => vAnswers[k] > 0) && !vAnswers.other, JSON.stringify(vAnswers));
  assert('no refusal names a division', !vNamed.length, vNamed.slice(0, 3).join('\n      '));
  assert('a refusal fetches nothing from storage', !vFetchedOnRefusal.length, vFetchedOnRefusal.slice(0, 3).join(', '));

  const msg = async (login, division, id) => (await runAs(login, { division, document_id: id })).error;
  const unheld = await msg('TURF_L1', 'paving', 'd-pave');
  const unknown = await msg('TURF_L1', 'bogus', 'd-pave');
  const unvaulted = await msg('TURF_L1', 'payroll', 'd-pave');
  assert('a division the login does not hold, one that does not exist and one with no vault read the same',
    unheld === unknown && unknown === unvaulted && unheld === vault._test.NO_DIVISION, JSON.stringify([unheld, unknown, unvaulted]));
  assert('another division\'s file, another company\'s, the trash and a made-up id read the same',
    new Set([await msg('TURF_L1', 'turf', 'd-pave'), await msg('TURF_L1', 'turf', 'd-oth'), await msg('TURF_L1', 'turf', 'd-turf-del'), await msg('TURF_L1', 'turf', 'nope')]).size === 1);
  assert('the trash stays shut to Mathis even for that division\'s admin and a platform admin',
    (await msg('PAVING_ADMIN', 'paving', 'd-pave-del')) === vault._test.NOT_FOUND
      && (await msg('PLATFORM', 'turf', 'd-turf-del')) === vault._test.NOT_FOUND);
  assert('central purchasing gets no whole-vault read through its carve-out', (await msg('BUYER', 'paving', 'd-pave-po')) === vault._test.NO_DIVISION);
  assert('…but reads the General / Non-Job area of the division it holds', Boolean((await runAs('BUYER', { division: 'purchase_orders', document_id: 'd-general' })).digest));
  assert('sales reads a live file in its division', Boolean((await runAs('TURF_SALES', { division: 'turf', document_id: 'd-turf' })).digest));
  const mixed = await runAs('TURF_L1', { division: 'Turf', document_id: 'd-turf' });
  assert('a division as the enum does not spell it is refused, not guessed', mixed.error === vault._test.NO_DIVISION);
  const p8 = await payloadOf('PLATFORM');
  assert('divisionsFor: each vault division a login holds, in the order asked, each once',
    JSON.stringify(vault.divisionsFor(mctx.authzFrom(await payloadOf('KIEWIT')), VAULT_DIVS)) === '["kiewit","mansio","quarry"]'
      && JSON.stringify(vault.divisionsFor(mctx.authzFrom(await payloadOf('TURF_SALES')), ['paving', 'turf', 'turf', 'payroll'])) === '["turf"]'
      && JSON.stringify(vault.divisionsFor(mctx.authzFrom(p8), ['payroll', 'timesheet', 'turf'])) === '["turf"]'
      && JSON.stringify(vault.divisionsFor(mctx.authzFrom(await payloadOf('BUYER')))) === '["purchase_orders"]'
      && vault.divisionsFor(mctx.authzFrom(await payloadOf('FIELD')), VAULT_DIVS).length === 0
      && vault.divisionsFor(null, VAULT_DIVS).length === 0);
  assert('divisionsFor agrees with run() for every login and division',
    await (async () => {
      for (const login of LOGINS) {
        const a = mctx.authzFrom(await payloadOf(login));
        const offered = vault.divisionsFor(a, VAULT_DIVS);
        for (const d of VAULT_DIVS) {
          if (offered.includes(d) !== (expectVault(a, d, 'x') !== 'division')) return false;
        }
      }
      return true;
    })());
  const failRead = await runAs('TURF_L1', { division: 'turf', document_id: 'd-turf' }, { failOn: /FROM project_documents/ }).catch(e => ({ threw: e.message }));
  assert('a database failure in the gate is thrown for the server to answer (never read as "no file")', Boolean(failRead.threw), JSON.stringify(failRead));

  // ── 3. The digest is read_library_document's ────────────────────────────

  section('3. The digest: read_library_document\'s keys, plus downloadable and open');

  const library = require(root('api/lib/mathis-library.js'));
  const tools = require(root('api/lib/mathis-tools.js'));
  const realUpload = library.uploadTargets, realRead = library.readDocument;
  library.uploadTargets = () => [{ visibility: 'private' }];
  const libReads = {
    ready: { notice: library.NOTICE, document: { id: 7, title: 'Spec', kind: 'pdf', pages: 3, ocr: false, status: 'ready', contentType: 'application/pdf', downloadable: true }, fromChunk: 0, text: '[page 1]\nHello there', nextChunk: 3 },
    unavailable: { notice: library.NOTICE, document: { id: 8, title: 'Scan', kind: 'pdf', pages: 30, ocr: false, status: 'no_text', contentType: 'application/pdf', downloadable: true }, fromChunk: 0, text: '', nextChunk: null, unavailable: 'No text.' },
  };
  const libDigest = async which => {
    library.readDocument = async () => libReads[which];
    return (await tools.runTool({ sql: () => [], authz: mctx.authzFrom(await payloadOf('TURF_L1')) }, 'read_library_document', { id: 7 })).digest;
  };
  const libReady = await libDigest('ready');
  const libUnavailable = await libDigest('unavailable');
  library.uploadTargets = realUpload; library.readDocument = realRead;

  vault._test.clearCache();
  const CANARY = 'ZQX-CANARY';
  const canaryDoc = addFile(`${CANARY} contract.pdf`, { extract: { ...pdfPages(2, n => `Page ${n} says ${CANARY}-${n}.`), warnings: [`Sheet “${CANARY}-sheet” is long.`] } });
  const vReady = (await runAs('TURF_L1', { division: 'turf', document_id: canaryDoc.id })).digest;
  const scan30 = addFile('Scan.pdf', { extract: { ...pdfPages(30, () => ''), thin: true } });
  const vUnavailable = (await runAs('TURF_L1', { division: 'turf', document_id: scan30.id })).digest;

  const keys = o => Object.keys(o || {}).sort().join(',');
  const shape = d => ({ top: keys(Object.fromEntries(Object.entries(d).filter(([k]) => k !== 'downloadable' && k !== 'open'))), document: keys(d.document), result: keys(d.results && d.results[0]), results: (d.results || []).length });
  assert('a read: the same keys as read_library_document\'s, at the top, on its document and on its one result',
    JSON.stringify(shape(vReady)) === JSON.stringify(shape(libReady)), `\n      vault ${JSON.stringify(shape(vReady))}\n      lib   ${JSON.stringify(shape(libReady))}`);
  assert('a file that would not read: the same keys as the library\'s unavailable read',
    JSON.stringify(shape(vUnavailable)) === JSON.stringify(shape(libUnavailable)), `\n      vault ${JSON.stringify(shape(vUnavailable))}\n      lib   ${JSON.stringify(shape(libUnavailable))}`);
  assert('…and the same order of keys at the top',
    Object.keys(vReady).filter(k => k !== 'downloadable' && k !== 'open').join() === Object.keys(libReady).join(), Object.keys(vReady).join());
  assert('kind library, mode read, a notice',
    vReady.kind === 'library' && vReady.mode === 'read' && /outside material/i.test(vReady.notice));
  assert('the two keys added: downloadable false, and open { kind: vault, division, id }',
    vReady.downloadable === false && JSON.stringify(vReady.open) === JSON.stringify({ kind: 'vault', division: 'turf', id: canaryDoc.id }));
  assert('downloadable false on its document and its result too, where an older widget looks',
    vReady.document.downloadable === false && vReady.results[0].downloadable === false);
  assert('an older widget\'s Download button needs a numeric id and downloadable: it gets neither',
    !(isFinite(Number(vReady.results[0].documentId)) && Number(vReady.results[0].documentId) > 0) && vReady.results[0].downloadable === false);
  assert('title is the file name; page-marked text; snippet without the marker',
    vReady.document.title === `${CANARY} contract.pdf` && vReady.text.startsWith('[page 1]\nPage 1 says')
      && /\n\n\[page 2\]\nPage 2 says/.test(vReady.text) && vReady.results[0].snippet.startsWith('Page 1 says') && vReady.results[0].page === 1,
    JSON.stringify(vReady.results[0]));
  assert('limits and covers carry nothing from the file (no name, no text, no reader note)',
    !JSON.stringify([vReady.limits, vReady.covers, vReady.notice]).includes(CANARY));
  assert('reader notes, which may quote the file, travel with the text',
    vReady.text.includes(`[Reading notes: Sheet “${CANARY}-sheet” is long.]`));

  // The server's fencing, as the server will apply it.
  const code = 'c0ffee0123456789';
  const blocks = tools.libraryForModel(vReady, code);
  assert('libraryForModel: facts first, with no word of the file; everything from the file inside the fence',
    blocks.length === 2 && !blocks[0].text.includes(CANARY) && JSON.parse(blocks[0].text).document.id === canaryDoc.id
      && blocks[1].text.startsWith(`<<<OUTSIDE MATERIAL ${code}>>>`) && blocks[1].text.includes(`${CANARY}-2`)
      && blocks[1].text.includes(`${CANARY} contract.pdf`) && blocks[1].text.trim().endsWith(`<<<END OUTSIDE MATERIAL ${code}>>>`),
    JSON.stringify(blocks).slice(0, 600));
  const ublocks = tools.libraryForModel(vUnavailable, code);
  assert('…and for a file that would not read, the reason goes inside the fence',
    JSON.parse(ublocks[0].text).unavailable && ublocks[1].text.includes('up to 10 pages'));
  // What the browser is sent (api/ai/mathis.js clientDigest): no limits, no text; open kept.
  const { limits: _l, ...browser } = vReady; delete browser.text;
  assert('the browser copy keeps open and loses the text', browser.open && !('text' in browser) && !('limits' in browser));

  const def = vault.definition(['turf', 'paving', 'payroll', 'turf']);
  assert('definition: read_job_document, division enum from what it is given (vault divisions only, once), document_id, optional pages',
    def.name === 'read_job_document' && vault.TOOL_NAME === def.name
      && JSON.stringify(def.input_schema.properties.division.enum) === '["turf","paving"]'
      && def.input_schema.properties.document_id.type === 'string' && def.input_schema.properties.pages.type === 'string'
      && JSON.stringify(def.input_schema.required) === '["division","document_id"]');
  assert('definition: says when to use it, page markers, outside material — and to list rather than read when the user only wants the files',
    /SAYS/.test(def.description) && /\[page 3\]/.test(def.description) && /OUTSIDE MATERIAL/.test(def.description) && /only wants to see or open files/.test(def.description));
  assert('definition: names only the divisions it is given', !/kiewit|quarry|Pinetree/i.test(JSON.stringify(def)));

  // ── 4. Reading ──────────────────────────────────────────────────────────

  section('4. Reading the file');

  const read = async (docId, extra = {}, login = 'TURF_L1', division = 'turf') =>
    runAs(login, Object.assign({ division, document_id: docId }, extra.input || {}), extra);

  // The signed GET.
  vault._test.clearCache();
  io.presigns.length = 0;
  const signed = addFile('Signed.pdf', { extract: pdfPages(1, () => 'x') });
  await read(signed.id);
  assert('the bytes come through a short signed GET of the document\'s own storage key',
    io.presigns.length === 1 && io.presigns[0].key === signed.key && io.presigns[0].opts.expiresIn <= 300, JSON.stringify(io.presigns));

  // Size.
  vault._test.clearCache();
  const big = addFile('Big.pdf', { extract: pdfPages(1, () => 'x'), store: { declare: 25 * 1024 * 1024 } });
  io.pulled = 0;
  const bigOut = await read(big.id);
  assert('a file declared over 20 MB: a digest saying so, and its body never read',
    bigOut.digest && bigOut.digest.document.status === 'failed' && /25\.0 MB/.test(bigOut.digest.unavailable)
      && /20\.0 MB/.test(bigOut.digest.unavailable) && io.pulled === 0 && bigOut.digest.open, JSON.stringify(bigOut.digest && bigOut.digest.unavailable));
  const huge = addFile('Huge.pdf', { extract: pdfPages(1, () => 'x'), store: { noLength: true } }, { storeAs: Buffer.alloc(21 * 1024 * 1024 + 5, 0x41) });
  io.pulled = 0;
  const hugeOut = await read(huge.id);
  assert('a file with no declared size stops being read past 20 MB',
    hugeOut.digest && /larger than 20\.0 MB/.test(hugeOut.digest.unavailable) && io.pulled <= 22 * 1024 * 1024 && io.pulled > 20 * 1024 * 1024, `${io.pulled} ${JSON.stringify(hugeOut.digest && hugeOut.digest.unavailable)}`);
  const exact = addFile('Exact.pdf', { extract: pdfPages(1, () => 'exactly at the cap') }, { storeAs: Buffer.concat([fileBytes('v-exact'), Buffer.alloc(vault.MAX_BYTES - fileBytes('v-exact').length, 0x20)]) });
  FILES.set('v-exact', FILES.get(exact.id));
  const exactOut = await read(exact.id);
  assert('a file of exactly 20 MB reads', exactOut.digest && exactOut.digest.document.status === 'ready', JSON.stringify(exactOut.error || exactOut.digest.unavailable));

  // Types.
  vault._test.clearCache();
  const fetchesBefore = io.fetches;
  const outs = {};
  for (const name of ['Old.doc', 'Plan.dwg', 'Photo.heic', 'Mail.msg', 'Pack.zip', 'Sheet.xls']) {
    const f = addFile(name, { extract: pdfPages(1, () => 'x') });
    outs[name] = (await read(f.id)).digest;
  }
  assert('a type Mathis cannot read: a digest saying so, naming what it can read — and nothing fetched',
    Object.values(outs).every(d => d && d.document.status === 'failed' && /cannot read the text of \.\w+ files/.test(d.unavailable) && /PDF/.test(d.unavailable) && d.open)
      && io.fetches === fetchesBefore, JSON.stringify(Object.values(outs).map(d => d && d.unavailable)));
  const liar = addFile('Liar.pdf', { detect: { error: '“Liar.pdf” is named .pdf but it is really a Word document.' }, extract: pdfPages(1, () => 'x') });
  const liarOut = await read(liar.id);
  assert('bytes that are not what the name says: the reader\'s sentence, no text',
    liarOut.digest && liarOut.digest.document.status === 'failed' && /really a Word document/.test(liarOut.digest.unavailable) && liarOut.digest.text === '');
  const broken = addFile('Broken.pdf', { extractError: Object.assign(new Error('This PDF is password-protected. Open it…'), { userFacing: true }) });
  const fBroken = io.fetches, xBroken = readerLog.extract;
  const brokenOut = await read(broken.id);
  const broken2 = await read(broken.id);
  assert('a file the reader refuses: its plain sentence — and not kept, so the next read tries again',
    brokenOut.digest && brokenOut.digest.document.status === 'failed' && /password-protected/.test(brokenOut.digest.unavailable)
      && broken2.digest && io.fetches === fBroken + 2 && readerLog.extract === xBroken + 2, `${io.fetches - fBroken} ${readerLog.extract - xBroken}`);
  const internal = addFile('Internal.pdf', { extractError: new Error('TypeError: x is undefined at pdf.js:123') });
  const internalOut = await read(internal.id);
  assert('a reader\'s internal error is never echoed', internalOut.digest && !/TypeError|pdf\.js/.test(JSON.stringify(internalOut.digest)) && /could not be read/.test(internalOut.digest.unavailable));
  const empty = addFile('Empty.pdf', { extract: pdfPages(2, () => '   ') });
  const emptyOut = await read(empty.id);
  assert('a file with no text at all: no_text, said plainly', emptyOut.digest && emptyOut.digest.document.status === 'no_text' && /No text was found/.test(emptyOut.digest.unavailable));

  // The real reader, for a plain text file.
  vault._deps.docText = () => docTextReal;
  // (Long enough that one stray control byte is under the sniffer's 1%.)
  const realTxt = addFile('Notes.txt', {}, { storeAs: Buffer.from('Change order 10:\r\nAdd 40 LF of curb.\u0007\n\n' + 'Signed and dated by both parties. '.repeat(10).trim()) });
  const realOut = await read(realTxt.id);
  vault._deps.docText = () => stubDocText;
  assert('the real reader on a .txt: its text, no page markers, control characters gone',
    realOut.digest && realOut.digest.document.status === 'ready' && realOut.digest.document.kind === 'txt'
      && realOut.digest.text.startsWith('Change order 10:\nAdd 40 LF of curb.') && !/\u0007|\r/.test(realOut.digest.text)
      && realOut.digest.document.pages === null && realOut.digest.nextChunk === null, JSON.stringify(realOut.digest || realOut.error));

  // Scans.
  section('4b. Scans');
  vault._test.clearCache();
  readerLog.ocr.length = 0;
  ocrImpl = async args => ({ pages: Array.from({ length: args.pages.length }, (_, i) => ({ page: i + 1, text: `Scanned page ${i + 1}: total $1,234.00` })) });
  const scan4 = addFile('Signed contract.pdf', { extract: { ...pdfPages(4, () => ''), thin: true } });
  const scanOut = await read(scan4.id);
  assert('a scanned PDF of 4 pages is transcribed: ocr true, page-marked',
    scanOut.digest && scanOut.digest.document.ocr === true && scanOut.digest.results[0].ocr === true
      && /^\[page 1\]\nScanned page 1/.test(scanOut.digest.text) && scanOut.digest.document.pages === 4, JSON.stringify(scanOut.digest || scanOut.error));
  assert('…the scan reader got the bytes, the PDF kind, the page list and a budget',
    readerLog.ocr.length === 1 && readerLog.ocr[0].kind === 'pdf' && readerLog.ocr[0].pages === 4 && readerLog.ocr[0].budgetMs >= 15000 && readerLog.ocr[0].budgetMs <= 100000,
    JSON.stringify(readerLog.ocr));
  assert('…and the model is told it came from a scan', scanOut.digest.limits.some(l => /^This text was read from a scan/.test(l)));
  const again = await read(scan4.id, { input: { pages: '3-4' } });
  assert('reading on does not transcribe it again', readerLog.ocr.length === 1 && again.digest && /^\[page 3\]/.test(again.digest.text));
  readerLog.ocr.length = 0;
  const scan12 = addFile('Long scan.pdf', { extract: { ...pdfPages(12, () => ''), thin: true } });
  const s12 = await read(scan12.id);
  assert('a scanned PDF of 12 pages is not sent to the scan reader: the Library\'s 10-page limit, said',
    readerLog.ocr.length === 0 && s12.digest.document.status === 'no_text' && /has 12 pages/.test(s12.digest.unavailable) && /up to 10 pages/.test(s12.digest.unavailable));
  const pic = addFile('Ticket photo.jpg', { detect: { kind: 'image', contentType: 'image/jpeg' }, extract: { pages: [], pageCount: null, thin: true, warnings: [] } });
  ocrImpl = async () => ({ pages: [{ page: null, text: 'TICKET 4471\n22.5 TONS' }] });
  const picOut = await read(pic.id);
  assert('a picture is transcribed; it has no pages, so no markers, and one page counted',
    picOut.digest && picOut.digest.text === 'TICKET 4471\n22.5 TONS' && picOut.digest.document.pages === 1 && picOut.digest.results[0].page === null && picOut.digest.document.ocr);
  ocrImpl = async () => { throw Object.assign(new Error('The scan reader is busy or could not be reached just now. Try again in a few minutes.'), { userFacing: true, reason: 'unavailable' }); };
  const busy = addFile('Busy scan.pdf', { extract: { ...pdfPages(2, () => ''), thin: true } });
  readerLog.ocr.length = 0;
  const busyOut = await read(busy.id);
  const busyOut2 = await read(busy.id);
  assert('a scan reader that is busy: its sentence, and not kept — the next read tries again',
    busyOut.digest && busyOut.digest.document.status === 'no_text' && /busy/.test(busyOut.digest.unavailable) && readerLog.ocr.length === 2 && busyOut2.digest);
  ocrImpl = async () => { throw new Error('401 {"type":"error","error":{"type":"authentication_error"}}'); };
  const keyFail = addFile('Key scan.pdf', { extract: { ...pdfPages(1, () => ''), thin: true } });
  const keyOut = await read(keyFail.id);
  assert('a scan reader error not meant for people is not echoed', keyOut.digest && !/authentication_error|401/.test(JSON.stringify(keyOut.digest)) && /could not be read/.test(keyOut.digest.unavailable));
  ocrImpl = async () => ({ pages: [{ page: 1, text: '  ' }] });
  const blank = addFile('Blank scan.pdf', { extract: { ...pdfPages(1, () => ''), thin: true } });
  const blankOut = await read(blank.id);
  assert('a scan with nothing on it: "No readable text was found in this scan."', blankOut.digest && /No readable text was found in this scan/.test(blankOut.digest.unavailable));
  readerLog.ocr.length = 0;
  ocrImpl = async args => ({ pages: [{ page: 1, text: 'late' }] });
  const late = addFile('Late scan.pdf', { extract: { ...pdfPages(1, () => ''), thin: true } });
  const lateOut = await read(late.id, { c: { deadlineAt: Date.now() + 15000 } });
  assert('too little time left for a scan: not started, said, and not kept',
    readerLog.ocr.length === 0 && lateOut.digest && /not enough time left/.test(lateOut.digest.unavailable));
  const lateOut2 = await read(late.id);
  assert('…so asking again reads it', readerLog.ocr.length === 1 && lateOut2.digest && lateOut2.digest.text.includes('late'));

  // Paging.
  section('4c. Paging');
  vault._test.clearCache();
  const fetches0 = io.fetches;
  const longPdf = addFile('Long contract.pdf', { extract: pdfPages(30, n => `Page ${n}. ` + 'word '.repeat(1800)) });
  const r1 = await read(longPdf.id);
  const shown1 = (r1.digest.text.match(/\[page \d+\]/g) || []).length;
  assert('a long file is read a part at a time: from page 1, nextChunk the next page, the text under the cap',
    r1.digest.fromChunk === 1 && r1.digest.nextChunk === shown1 + 1 && r1.digest.text.length <= vault.READ_CHARS && shown1 >= 2 && shown1 < 30,
    `${r1.digest.fromChunk} ${r1.digest.nextChunk} ${shown1} ${r1.digest.text.length}`);
  assert('…and the model is told which pages it has and how to read on',
    r1.digest.limits.some(l => l.includes(`pages 1–${shown1} of 30 pages`) && l.includes(`pages "${shown1 + 1}-"`)), JSON.stringify(r1.digest.limits.slice(-2)));
  const r2 = await read(longPdf.id, { input: { pages: `${r1.digest.nextChunk}-` } });
  assert('reading on starts where the last read stopped', r2.digest.text.startsWith(`[page ${shown1 + 1}]`) && r2.digest.fromChunk === shown1 + 1);
  const r3 = await read(longPdf.id, { input: { pages: '29-30' } });
  assert('the last pages: nextChunk null, and the model told nothing after has text',
    r3.digest.nextChunk === null && /\[page 29\][\s\S]*\[page 30\]/.test(r3.digest.text) && r3.digest.limits.some(l => /Nothing after page 30/.test(l)));
  const r4 = await read(longPdf.id, { input: { pages: '7' } });
  assert('one page asked for: that page, and where the next is', r4.digest.text.startsWith('[page 7]') && !/\[page 8\]/.test(r4.digest.text) && r4.digest.nextChunk === 8);
  assert('four reads of one file fetched it once', io.fetches === fetches0 + 1, `${io.fetches - fetches0}`);
  const beyond = await read(longPdf.id, { input: { pages: '31-40' } });
  assert('a page past the end: told how many there are', /has 30 pages; ask for pages from 1 to 30/.test(beyond.error || ''), beyond.error);
  const bad = await read(longPdf.id, { input: { pages: 'the end' } });
  const rev = await read(longPdf.id, { input: { pages: '5-2' } });
  assert('a range that is not one: a sentence, no read', /pages must be/.test(bad.error) && /pages must count from 1/.test(rev.error));
  const gaps = addFile('Gaps.pdf', { extract: pdfPages(6, n => (n % 2 ? `Odd ${n}` : '')) });
  const g1 = await read(gaps.id, { input: { pages: '2' } });
  const g2 = await read(gaps.id, { input: { pages: '1-3' } });
  assert('blank pages are skipped, and nextChunk is the next page with text',
    g1.digest.text === '' && g1.digest.limits.some(l => /No page in the range asked for has any text/.test(l)) && g1.digest.nextChunk === 3
      && g2.digest.text === '[page 1]\nOdd 1\n\n[page 3]\nOdd 3' && g2.digest.nextChunk === 5, JSON.stringify([g1.digest.nextChunk, g2.digest.text, g2.digest.nextChunk]));
  const slides = addFile('Deck.pptx', { detect: { kind: 'pptx', contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }, extract: pdfPages(3, n => `Slide text ${n}`) });
  const sOut = await read(slides.id);
  assert('a deck is marked by slide', sOut.digest.text.startsWith('[slide 1]') && sOut.digest.document.pageLabel === 'slide' && sOut.digest.results[0].pageLabel === 'slide');
  const bigPage = addFile('One huge sheet.xlsx', { detect: { kind: 'xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }, extract: pdfPages(2, n => `Row ${n} `.repeat(9000)) });
  const bp = await read(bigPage.id);
  assert('a sheet longer than one read: its start, said, and the next sheet next',
    bp.digest.text.length === vault.READ_CHARS && bp.digest.text.startsWith('[sheet 1]') && bp.digest.nextChunk === 2
      && bp.digest.limits.some(l => /Sheet 1 is longer than one read/.test(l)), `${bp.digest.text.length} ${bp.digest.nextChunk}`);
  const word = addFile('Specs.docx', { detect: { kind: 'docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }, extract: { pages: [{ page: null, text: 'para '.repeat(20000) }], thin: false, warnings: [], pageCount: null } });
  const w1 = await read(word.id);
  const w3 = await read(word.id, { input: { pages: '3' } });
  assert('a file with no pages is read in numbered parts: part 1 of 3, then the last',
    w1.digest.fromChunk === 1 && w1.digest.nextChunk === 2 && w1.digest.text.length === vault.READ_CHARS
      && w1.digest.limits.some(l => /part 1 of 3/.test(l) && /pages "2"/.test(l))
      && w3.digest.fromChunk === 3 && w3.digest.nextChunk === null && w3.digest.text.length === 'para '.repeat(20000).trim().length - 2 * vault.READ_CHARS,
    JSON.stringify([w1.digest.fromChunk, w1.digest.nextChunk, w3.digest.text.length, w1.digest.limits.slice(-1)]));

  // Time, storage and the keep.
  section('4d. Time, storage and what is kept');
  vault._test.clearCache();
  const slow = addFile('Slow.pdf', { extractDelay: 3000, extract: pdfPages(1, () => 'Finally read.') });
  const t0 = Date.now();
  const slowOut = await read(slow.id, { c: { deadlineAt: Date.now() + 2100 } });
  const took = Date.now() - t0;
  assert('a read that runs past the question\'s deadline answers at the deadline, saying so',
    /took longer than this question allows/.test(slowOut.error || '') && took < 2900, `${took} ms ${slowOut.error}`);
  await sleep(1200);
  const fetchesSlow = io.fetches;
  const slowAgain = await read(slow.id);
  assert('…the read goes on and is kept: asking again answers at once, with no second fetch',
    slowAgain.digest && slowAgain.digest.text.includes('Finally read.') && io.fetches === fetchesSlow);
  const shared = addFile('Shared.pdf', { extractDelay: 300, extract: pdfPages(1, () => 'once') });
  const fShared = io.fetches;
  const [sa, sb] = await Promise.all([read(shared.id), read(shared.id, { input: { pages: '1' } })]);
  assert('two reads of one file at once fetch it once', sa.digest && sb.digest && io.fetches === fShared + 1);
  const tight = await read(signed.id, { c: { deadlineAt: Date.now() + 500 } });
  assert('no time left at all: said, nothing read', /no time left/.test(tight.error || ''));
  const hang = addFile('Hang.pdf', { extract: pdfPages(1, () => 'x'), store: { hang: true } });
  const hangOut = await read(hang.id, { c: { deadlineAt: Date.now() + 2100 } });
  assert('storage that never answers: an error for the model, within the deadline', /could not be fetched|took longer/.test(hangOut.error || ''), hangOut.error);
  await sleep(200);
  const missing = addFile('Missing.pdf', { extract: pdfPages(1, () => 'x') });
  STORE.delete(missing.key);
  const missOut = await read(missing.id);
  assert('a file missing from storage: an error for the model, not "no text"', /could not be fetched from document storage/.test(missOut.error || ''), JSON.stringify(missOut));
  STORE.set(missing.key, { bytes: fileBytes(missing.id) });
  const missAgain = await read(missing.id);
  assert('…and not kept: once it is there it reads', missAgain.digest && missAgain.digest.text.includes('x'));
  io.storageConfigured = false;
  const noStore = await read(addFile('NoStore.pdf', { extract: pdfPages(1, () => 'x') }).id);
  io.storageConfigured = true;
  assert('storage not set up: an error for the model', /document storage is not set up/.test(noStore.error || ''));
  // The keep is keyed by company, document and storage key, and the gate is
  // asked first every time.
  vault._test.clearCache();
  const kept = addFile('Kept.pdf', { extract: pdfPages(1, () => 'first bytes') });
  await read(kept.id);
  const row = DB.docs.find(d => d.id === kept.id);
  row.deleted_at = DELETED;
  const afterDelete = await read(kept.id);
  assert('a kept file deleted since: refused, the keep never consulted first', afterDelete.error === vault._test.NOT_FOUND);
  row.deleted_at = null;
  const fk = io.fetches;
  row.storage_key = kept.key + '.v2';
  STORE.set(row.storage_key, { bytes: fileBytes('v-kept2') });
  FILES.set('v-kept2', { extract: pdfPages(1, () => 'second bytes') });
  const rekeyed = await read(kept.id);
  assert('a different storage key is a different file: fetched again', rekeyed.digest && rekeyed.digest.text.includes('second bytes') && io.fetches === fk + 1);
  const otherCo = addFile('Theirs too.pdf', { extract: pdfPages(1, () => 'other company') }, { company: 'OTH', id: kept.id + '-oth' });
  const crossCo = await read(otherCo.id);
  assert('another company\'s file, read or not, never opens for this login', crossCo.error === vault._test.NOT_FOUND);
  const theirs = await read(otherCo.id, {}, 'OTHER_CO');
  assert('…and opens for its own company', theirs.digest && theirs.digest.text.includes('other company'));

  console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} section skipped` : ''}`);
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error('\nCrashed:', err && err.stack);
  process.exit(1);
});
