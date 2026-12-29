#!/usr/bin/env node
'use strict';
// A DATE is the axis this whole division files on, and a week that slides a
// day depending on where the server happens to run would file two copies of
// one tailgate meeting. Pin the clock east of Greenwich so the assertions
// below actually discriminate instead of passing by geography. Set before
// anything touches a Date.
process.env.TZ = 'Europe/Berlin';
/**
 * The Safety Center: api/lib/safety.js, the two endpoints, and safety.html.
 *
 * Run: node scripts/test-safety-center.js
 * No DB or server required. The neon driver is stubbed with an in-memory
 * store, the two network calls in api/lib/storage.js are stubbed and the rest
 * of that module runs for real, and the page is driven in jsdom — reading a
 * page as text cannot tell whether it works.
 *
 * Auth is NOT stubbed. Real JWTs are signed against a test secret and go in
 * through requireAuth, because every rule worth pinning here is a rule about
 * who may do what, and a stub that waves callers through would let the whole
 * file pass with no gate at all.
 *
 * Six things are worth pinning, in descending order of how quietly they would
 * break:
 *
 * 1. A SIGNATURE IS A RECORD, AND RECORDS DO NOT MOVE. Signing twice does not
 *    write a second row or restamp the first: the moment somebody signed is a
 *    fact about the past. The unique index is the backstop; the endpoint
 *    answers the second tap with the first signature rather than an error,
 *    because a second tap on a jobsite connection is the likeliest way it
 *    happens.
 *
 * 2. THE ACKNOWLEDGEMENT IS THE SIGNATURE. A row written without the box
 *    ticked would be a record that somebody opened a file, which is not what
 *    the report claims each row means. The sentence agreed to is stored beside
 *    the row so re-wording the page later cannot rewrite what people agreed to.
 *
 * 3. OUTSTANDING IS THE ROSTER MINUS WHO SIGNED — never a countdown from the
 *    roster. Somebody who signed and has since left the division is not
 *    outstanding, and counting the other way round would put them back on the
 *    list every week forever.
 *
 * 4. THE REPORT IS THE SUPERVISOR'S. A laborer's own screen carries their own
 *    state and no counts: being told "3 of 11 have signed" is being shown the
 *    report through the back door, and the crew's screen is a list of what
 *    they owe rather than a roll-call of who is behind.
 *
 * 5. THE FILE UNDER A SIGNED DOCUMENT IS NOT REPLACEABLE. The storage key is
 *    recomputed rather than trusted, and the shared upload endpoint refuses to
 *    delete or overwrite a key the Safety Center has registered — otherwise
 *    every signature already collected would quietly describe different bytes.
 *
 * 6. ACCESS IS THE ROW, NOT THE TOKEN. A token is a thirty-day snapshot of
 *    sign-in and Manage Users only ever writes the row, so somebody granted the
 *    division after they last signed in was refused everything until they
 *    signed out — while the report, which reads the row, listed them as owing
 *    a signature. Every other caller in this file carries a token signed from
 *    the same map as its row, which is the one case where it makes no
 *    difference which of the two the endpoints read; only the tests that pull
 *    the two apart can tell.
 */

const path   = require('path');
const fs     = require('fs');
const Module = require('module');
const { JSDOM } = require('jsdom');

process.env.JWT_SECRET          = 'safety-center-test-secret';
process.env.DATABASE_URL        = 'postgres://stub/stub';
// Real presigning, fake credentials. buildKey and presignDownload run for
// real — the key-mismatch test below is only worth anything if the key the
// endpoint recomputes is built by the same code that minted the original.
process.env.S3_ENDPOINT         = 'https://acct.r2.cloudflarestorage.com';
process.env.S3_BUCKET           = 'forcecorp-documents';
process.env.S3_ACCESS_KEY_ID    = 'test-key-id';
process.env.S3_SECRET_ACCESS_KEY = 'test-secret-key';

const root = f => path.resolve(__dirname, '..', f);
const read = f => fs.readFileSync(root(f), 'utf8');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

// ── The fake database ──────────────────────────────────────────────────────
// An in-memory stand-in shaped like the three tables these endpoints touch.
// Faithful enough that the assertions are about the endpoints rather than
// about the mock: every filter the real SQL applies is applied here too.
//
// It must also answer in the TYPES the real driver answers in, which is not a
// detail. @neondatabase/serverless applies the standard pg parsers, so a DATE
// column comes back as a JS Date at LOCAL midnight — never the string that was
// inserted. A mock that hands back the string leaves the only branch
// production ever takes unexecuted by every assertion in this file, which is
// exactly how a week that reads a day early shipped once already.
function pgDate(ymd) {
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d);            // local midnight, as the parser gives
}
// What Postgres actually STORES when a value is bound to a DATE column. A JS
// Date is serialised as a UTC instant, so its UTC date part is what lands —
// which is NOT the calendar day the driver read out of that same column. A
// mock that quietly round-tripped the Date could not see an edit path that
// rewinds the week a day every time it is saved.
function bindDate(v) {
  return pgDate(v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
}

// And back again the way Postgres compares them: by the calendar day, not
// through UTC.
function ymd(v) {
  if (v instanceof Date) {
    return v.getFullYear() + '-' + String(v.getMonth() + 1).padStart(2, '0')
         + '-' + String(v.getDate()).padStart(2, '0');
  }
  return String(v).slice(0, 10);
}
const DB = { docs: [], sigs: [], users: [], nextSigId: 1, calls: [], failUserRead: false };
// requireAuth's read of the caller's account (api/lib/auth.js currentAccess).
const USER_READ = /^SELECT u\.division_roles, .* FROM users u JOIN companies c ON c\.code = u\.company_code WHERE u\.id =/;

function resetDb() {
  DB.docs = []; DB.sigs = []; DB.users = []; DB.nextSigId = 1; DB.calls = [];
  DB.failUserRead = false;
}

function sql(strings, ...values) {
  const q = Array.isArray(strings) ? strings.join('?') : String(strings);
  const flat = q.replace(/\s+/g, ' ').trim();
  DB.calls.push({ q: flat, values });
  const v = values;

  // ── users ──
  // The caller's own account, which requireAuth reads on every request and
  // access is decided on. Answers only for the id asked about — a mock that
  // handed back any row would let an endpoint that read the wrong one pass.
  if (USER_READ.test(flat)) {
    if (DB.failUserRead) return Promise.reject(new Error('Connection terminated unexpectedly'));
    return Promise.resolve(DB.users
      .filter(u => u.id === v[0])
      .slice(0, 1)
      .map(u => ({
        division_roles: u.division_roles, divisions: u.divisions || null, role: u.role || 'level1',
        is_platform_admin: Boolean(u.is_platform_admin), company_code: u.company_code,
        allowed_divisions: null,
      })));
  }
  if (/^SELECT id, username, division_roles, is_platform_admin FROM users/.test(flat)) {
    const [companyCode, divKey] = v;
    return Promise.resolve(DB.users
      .filter(u => u.company_code === companyCode
                && u.division_roles
                && (u.division_roles[divKey] || 'no_access') !== 'no_access')
      .sort((a, b) => a.username.toLowerCase().localeCompare(b.username.toLowerCase()))
      .map(u => ({ id: u.id, username: u.username, division_roles: u.division_roles,
                   is_platform_admin: Boolean(u.is_platform_admin) })));
  }

  // ── safety_documents ──
  if (/^SELECT COUNT\(\*\)::int AS unsigned_by_me/.test(flat)) {
    const [companyCode, sigCompany, userId] = v;
    const n = DB.docs
      .filter(d => d.company_code === companyCode && !d.archived_at)
      .filter(d => !DB.sigs.some(sg => sg.document_id === d.id
                                    && sg.company_code === sigCompany
                                    && sg.user_id === userId))
      .length;
    return Promise.resolve([{ unsigned_by_me: n }]);
  }
  if (/^SELECT id FROM safety_documents WHERE storage_key/.test(flat)) {
    return Promise.resolve(DB.docs.filter(d => d.storage_key === v[0]).map(d => ({ id: d.id })));
  }
  if (/^SELECT id, filename, content_type, storage_key, archived_at FROM safety_documents/.test(flat)) {
    return Promise.resolve(DB.docs.filter(d => d.id === v[0] && d.company_code === v[1]));
  }
  if (/^SELECT id, title FROM safety_documents/.test(flat)) {
    return Promise.resolve(DB.docs.filter(d =>
      d.id === v[0] && d.company_code === v[1] && !d.archived_at));
  }
  if (/^SELECT \* FROM safety_documents WHERE id =/.test(flat)) {
    return Promise.resolve(DB.docs.filter(d => d.id === v[0] && d.company_code === v[1]));
  }
  if (/^SELECT \* FROM safety_documents WHERE company_code/.test(flat)) {
    const [companyCode, withArchived, from, to] = v;
    return Promise.resolve(DB.docs
      .filter(d => d.company_code === companyCode)
      .filter(d => withArchived || !d.archived_at)
      .filter(d => ymd(d.week_of) >= from && ymd(d.week_of) <= to)
      .sort((a, b) => (ymd(b.week_of).localeCompare(ymd(a.week_of))) || (b.uploaded_at - a.uploaded_at)));
  }
  if (/^INSERT INTO safety_documents/.test(flat)) {
    const [id, company_code, title, description, week_of, filename,
           content_type, size_bytes, storage_key, uploaded_by] = v;
    if (DB.docs.some(d => d.id === id)) {
      return Promise.reject(new Error('duplicate key value violates unique constraint'));
    }
    const row = {
      id, company_code, title, description, week_of: bindDate(week_of), filename, content_type,
      size_bytes, storage_key, uploaded_by,
      uploaded_at: new Date(), updated_at: new Date(), archived_at: null, archived_by: null,
    };
    DB.docs.push(row);
    return Promise.resolve([row]);
  }
  if (/^UPDATE safety_documents SET title/.test(flat)) {
    const [title, description, week_of, id, company_code] = v;
    const row = DB.docs.find(d => d.id === id && d.company_code === company_code);
    if (!row) return Promise.resolve([]);
    Object.assign(row, { title, description, week_of: bindDate(week_of), updated_at: new Date() });
    return Promise.resolve([row]);
  }
  if (/^UPDATE safety_documents SET archived_at = NOW\(\)/.test(flat)) {
    const [archived_by, id, company_code] = v;
    const row = DB.docs.find(d => d.id === id && d.company_code === company_code);
    if (!row) return Promise.resolve([]);
    Object.assign(row, { archived_at: new Date(), archived_by });
    return Promise.resolve([row]);
  }
  if (/^UPDATE safety_documents SET archived_at = NULL/.test(flat)) {
    const [id, company_code] = v;
    const row = DB.docs.find(d => d.id === id && d.company_code === company_code);
    if (!row) return Promise.resolve([]);
    Object.assign(row, { archived_at: null, archived_by: null });
    return Promise.resolve([row]);
  }
  // Left out of the sign rate. COALESCE, as the real statement does: a second
  // leave-out keeps the first time and name rather than restamping them.
  if (/^UPDATE safety_documents SET rate_excluded_at = COALESCE\(rate_excluded_at, NOW\(\)\), rate_excluded_by = COALESCE\(rate_excluded_by, \?\)/.test(flat)) {
    const [by, id, company_code] = v;
    const row = DB.docs.find(d => d.id === id && d.company_code === company_code);
    if (!row) return Promise.resolve([]);
    if (!row.rate_excluded_at) row.rate_excluded_at = new Date();
    if (!row.rate_excluded_by) row.rate_excluded_by = by;
    row.updated_at = new Date();
    return Promise.resolve([row]);
  }
  if (/^UPDATE safety_documents SET rate_excluded_at = NULL, rate_excluded_by = NULL/.test(flat)) {
    const [id, company_code] = v;
    const row = DB.docs.find(d => d.id === id && d.company_code === company_code);
    if (!row) return Promise.resolve([]);
    Object.assign(row, { rate_excluded_at: null, rate_excluded_by: null, updated_at: new Date() });
    return Promise.resolve([row]);
  }

  // ── safety_signatures ──
  if (/^SELECT document_id, full_name, signed_at FROM safety_signatures/.test(flat)) {
    return Promise.resolve(DB.sigs
      .filter(s => s.company_code === v[0] && s.user_id === v[1])
      .map(s => ({ document_id: s.document_id, full_name: s.full_name, signed_at: s.signed_at })));
  }
  if (/^SELECT document_id, COUNT\(\*\)/.test(flat)) {
    const [companyCode, rosterIds] = v;
    const tally = {};
    DB.sigs
      .filter(s => s.company_code === companyCode)
      .filter(s => !rosterIds || rosterIds.includes(s.user_id))
      .forEach(s => { tally[s.document_id] = (tally[s.document_id] || 0) + 1; });
    return Promise.resolve(Object.entries(tally).map(([document_id, signed]) => ({ document_id, signed })));
  }
  if (/^SELECT \* FROM safety_signatures WHERE document_id/.test(flat)) {
    return Promise.resolve(DB.sigs.filter(s => s.document_id === v[0] && s.user_id === v[1]));
  }
  if (/FROM safety_signatures WHERE company_code .* ANY/.test(flat)) {
    const [companyCode, ids] = v;
    const withImage = /signature_image,/.test(flat);
    return Promise.resolve(DB.sigs
      .filter(s => s.company_code === companyCode && ids.includes(s.document_id))
      .sort((a, b) => a.signed_at - b.signed_at)
      .map(s => {
        // Mirror the column list the endpoint actually asks for. A mock that
        // always returned every column could not tell a report that carries
        // 2,000 base64 PNGs from one that does not.
        const row = {
          id: s.id, document_id: s.document_id, user_id: s.user_id, username: s.username,
          full_name: s.full_name, statement: s.statement, signed_at: s.signed_at,
          has_drawn: s.signature_image != null,
        };
        if (withImage) row.signature_image = s.signature_image;
        return row;
      }));
  }
  if (/^SELECT s\.\*, d\.title, d\.week_of/.test(flat)) {
    const [companyCode, userId] = v;
    return Promise.resolve(DB.sigs
      .filter(s => s.company_code === companyCode && s.user_id === userId)
      .map(s => {
        const d = DB.docs.find(x => x.id === s.document_id) || {};
        return { ...s, title: d.title, week_of: d.week_of };
      })
      .sort((a, b) => b.signed_at - a.signed_at));
  }
  if (/^INSERT INTO safety_signatures/.test(flat)) {
    const [company_code, document_id, user_id, username, full_name,
           signature_image, statement, ip_address, user_agent] = v;
    if (DB.sigs.some(s => s.document_id === document_id && s.user_id === user_id)) {
      return Promise.reject(new Error('duplicate key value violates unique constraint "idx_safety_sig_once"'));
    }
    const row = {
      id: DB.nextSigId++, company_code, document_id, user_id, username, full_name,
      signature_image, acknowledged: true, statement, ip_address, user_agent,
      signed_at: new Date(),
    };
    DB.sigs.push(row);
    return Promise.resolve([row]);
  }

  throw new Error('unhandled query: ' + flat.slice(0, 120));
}

// ── Module wiring ──────────────────────────────────────────────────────────
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => sql };
  return origLoad.apply(this, arguments);
};

const jwt      = require('jsonwebtoken');
const storage  = require(root('api/lib/storage.js'));
const safetyLib = require(root('api/lib/safety.js'));
const docsHandler = require(root('api/safety-documents.js'));
const sigHandler  = require(root('api/safety-signatures.js'));
const uploadHandler = require(root('api/document-upload-url.js'));

// The only two things in api/lib/storage.js that touch the network. Everything
// else — key building, MIME resolution, SigV4 presigning — runs for real.
let HEAD_ANSWER = { exists: true, size: 120 * 1024, contentType: 'application/pdf' };
const DELETED_KEYS = [];
storage.headObject   = async () => HEAD_ANSWER;
storage.deleteObject = async key => { DELETED_KEYS.push(key); return true; };

// ── Callers ────────────────────────────────────────────────────────────────
const COMPANY = 'FCT';

// The document ids are real uuids because registration now insists on one —
// the id is caller-supplied, echoed back, and rendered, and the storage-key
// comparison is not a check on it (buildKey sanitises both sides, so any
// string at all produces a matching key). Fixed rather than generated so the
// assertions stay deterministic.
const DOC1 = '11111111-1111-4111-8111-111111111111';
const DOC2 = '22222222-2222-4222-8222-222222222222';
function tokenFor(user) {
  return jwt.sign({
    userId: user.id, username: user.username, companyCode: COMPANY,
    divisionRoles: user.division_roles, isPlatformAdmin: Boolean(user.isPlatformAdmin),
    // Only set by the tests that need a legacy division list on the token;
    // left undefined, it is dropped from the payload like it never existed.
    allowedDivisions: user.allowedDivisions,
    role: 'level1',
  }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

const SUPER  = { id: 1, username: 'dsimmons', division_roles: { safety: 'level3' } };
const LAB_A  = { id: 2, username: 'jhauser',  division_roles: { safety: 'level1', timesheet: 'level1' } };
const LAB_B  = { id: 3, username: 'mreyes',   division_roles: { safety: 'level1' } };
const LAB_C  = { id: 4, username: 'twhite',   division_roles: { safety: 'level1' } };
const OFFICE = { id: 5, username: 'bookkeep', division_roles: { payroll: 'level3' } };
const PLATFORM = { id: 6, username: 'root', division_roles: null, isPlatformAdmin: true };

// The platform admin has a row like anyone else — access is read from it — but
// no role map, so the roster query passes over them.
function seedUsers() {
  DB.users = [SUPER, LAB_A, LAB_B, LAB_C, OFFICE, PLATFORM].map(u => ({
    id: u.id, username: u.username, company_code: COMPANY, division_roles: u.division_roles,
    is_platform_admin: Boolean(u.isPlatformAdmin),
  }));
}

// What Manage Users has done since a caller signed in. Replaces fields on the
// row rather than editing the role map in place: seeded rows share their map
// with the caller constants, so an in-place edit would rewrite the TOKEN too
// and the test would be comparing the row with itself.
function setRow(id, fields) {
  const row = DB.users.find(u => u.id === id);
  if (!row) throw new Error('no seeded row for user ' + id);
  Object.assign(row, fields);
}

function makeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, val) { this.headers[k] = val; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    end() { return this; },
  };
}

async function call(handler, user, { method = 'GET', query = {}, body = undefined, headers = {} } = {}) {
  const res = makeRes();
  await handler({
    method, query, body,
    headers: { authorization: 'Bearer ' + tokenFor(user), ...headers },
  }, res);
  return res;
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. The pure helpers
// ═══════════════════════════════════════════════════════════════════════════
function helperTests() {
  console.log('\n[two levels, one division]');
  const caps = u => safetyLib.safetyCapabilities({
    divisionRoles: u.division_roles, isPlatformAdmin: Boolean(u.isPlatformAdmin),
  });

  assert('a laborer may view and sign',       caps(LAB_A).canView && !caps(LAB_A).canManage);
  assert('a supervisor may run the division', caps(SUPER).canManage && caps(SUPER).canView);
  assert('  and is a signer too, not just a reader of the report',
    caps(SUPER).canView, 'the supervisor conducts the meeting and signs it');
  assert('an admin runs it as well',
    caps({ division_roles: { safety: 'admin' } }).canManage);
  // level2 is not on the user form but a role map can still carry it. Guessing
  // at it in each endpoint is how one of them would guess "supervisor".
  assert('level2 reads as a signer, never a supervisor',
    caps({ division_roles: { safety: 'level2' } }).canView &&
    !caps({ division_roles: { safety: 'level2' } }).canManage);
  assert('somebody without the division gets nothing',
    !caps(OFFICE).canView && !caps(OFFICE).canManage);
  assert('no_access is not access',
    !caps({ division_roles: { safety: 'no_access' } }).canView);
  assert('a platform admin with no safety role set runs it', caps(PLATFORM).canManage);

  // The bug this pins: a platform admin explicitly set to "Read & sign" was
  // resolved as 'admin' anyway, because levelFor() in api/lib/auth.js answers
  // for the flag before it looks at the roles. The account had been told it
  // was crew and was handed the upload form and the whole sign-off report.
  {
    const named = { division_roles: { safety: 'level1' }, isPlatformAdmin: true };
    assert('an EXPLICIT grant beats the platform-admin default',
      caps(named).canManage === false && caps(named).level === 'level1',
      JSON.stringify(caps(named)));
    assert('  and they can still read and sign, which is what they were given',
      caps(named).canView === true);
    const sup = { division_roles: { safety: 'level3' }, isPlatformAdmin: true };
    assert('  an explicit supervisor grant still runs the division',
      caps(sup).canManage === true && caps(sup).level === 'level3');
    const silent = { division_roles: { turf: 'admin' }, isPlatformAdmin: true };
    assert('  and saying nothing about safety still leaves them in charge of it',
      caps(silent).canManage === true,
      'nobody should be locked out of a division they administer');
    // The rule narrows one account rather than widening any, so it cannot hand
    // somebody access they did not have.
    assert('  while no ordinary account gains anything from the rule',
      caps({ division_roles: { safety: 'level1' } }).canManage === false
      && caps({ division_roles: { safety: 'no_access' } }).canView === false);
  }

  // The page decides what to DRAW with its own copy of that rule. The two
  // disagreeing means a screen that offers what the server refuses.
  {
    const src = read('safety.html');
    const m = /const myLevel = \(\(\) => \{([\s\S]*?)\}\)\(\);/.exec(src);
    assert('the page carries the same rule', !!m);
    if (m) {
      const pageLevel = new Function('user', 'DIVISION',
        `const myLevel = (() => {${m[1]}})(); return myLevel;`);
      const table = [
        [{ divisionRoles: { safety: 'level1' }, isPlatformAdmin: true },  'level1'],
        [{ divisionRoles: { safety: 'level3' }, isPlatformAdmin: true },  'level3'],
        [{ divisionRoles: { turf: 'admin' },    isPlatformAdmin: true },  'admin'],
        [{ divisionRoles: { safety: 'level1' }, isPlatformAdmin: false }, 'level1'],
        [{ divisionRoles: null,                 isPlatformAdmin: true },  'admin'],
      ];
      const off = table.filter(([u, want]) => pageLevel(u, 'safety') !== want);
      assert('  and resolves every account the same way the server does',
        off.length === 0,
        off.map(([u, want]) => `${JSON.stringify(u)} page=${pageLevel(u, 'safety')} want=${want}`).join('; '));
    }
  }

  console.log('\n[a week means one date]');
  const M = safetyLib.mondayOf;
  assert('a Monday is already the Monday',      M('2026-09-14') === '2026-09-14', M('2026-09-14'));
  assert('a Wednesday files to that Monday',    M('2026-09-16') === '2026-09-14', M('2026-09-16'));
  assert('a Friday files to the same Monday',   M('2026-09-18') === '2026-09-14', M('2026-09-18'));
  // Sunday is the trap: every naive "subtract getDay()" lands it on the Monday
  // AFTER the week that was actually worked, filing Sunday's paperwork a week
  // ahead of the meeting it came from.
  assert('a Sunday belongs to the week just ended',
    M('2026-09-20') === '2026-09-14', M('2026-09-20'));
  assert('  and the Monday after it starts the next one',
    M('2026-09-21') === '2026-09-21', M('2026-09-21'));
  assert('it survives a year boundary',         M('2027-01-01') === '2026-12-28', M('2027-01-01'));
  assert('nonsense is refused rather than guessed', M('not-a-date') === null);
  assert('a blank is refused',                  M('') === null && M(null) === null);
  assert('a timestamp is taken by its date',    M('2026-09-16T23:30:00Z') === '2026-09-14');

  console.log('\n[who is expected to sign]');
  resetDb(); seedUsers();
  return safetyLib.requiredSigners(sql, COMPANY).then(roster => {
    const names = roster.map(r => r.username).join(',');
    assert('everyone granted the division is on the roster',
      names === 'dsimmons,jhauser,mreyes,twhite', names);
    assert('  and somebody without it is not', !names.includes('bookkeep'));
    assert('  listed in a stable order a supervisor can read down',
      names === roster.map(r => r.username).sort().join(','));
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. Posting a document
// ═══════════════════════════════════════════════════════════════════════════
const GOOD_FILE = 'tailgate-trenching.pdf';
function keyFor(id, filename = GOOD_FILE) {
  return storage.buildKey({
    companyCode: COMPANY, division: 'safety', projectId: null, documentId: id, filename,
  });
}
function postBody(id, over = {}) {
  return {
    documentId: id, filename: GOOD_FILE, storageKey: keyFor(id),
    title: 'Tailgate — Trenching & Excavation', weekOf: '2026-09-16', ...over,
  };
}

async function uploadTests() {
  console.log('\n[only a supervisor posts, and only a document]');
  resetDb(); seedUsers();
  HEAD_ANSWER = { exists: true, size: 120 * 1024, contentType: 'application/pdf' };

  {
    const r = await call(docsHandler, LAB_A, { method: 'POST', body: postBody(DOC1) });
    assert('a laborer cannot post a document', r.statusCode === 403, String(r.statusCode));
    assert('  and nothing was written', DB.docs.length === 0);
  }
  {
    const r = await call(docsHandler, OFFICE, { method: 'POST', body: postBody(DOC1) });
    assert('somebody outside the division cannot even look', r.statusCode === 403, String(r.statusCode));
  }
  {
    const r = await call(docsHandler, SUPER, { method: 'POST', body: postBody(DOC1, { title: '   ' }) });
    assert('an untitled document is refused', r.statusCode === 400, String(r.statusCode));
  }
  {
    const r = await call(docsHandler, SUPER, { method: 'POST', body: postBody(DOC1, { weekOf: 'whenever' }) });
    assert('a document with no week is refused', r.statusCode === 400, String(r.statusCode));
  }
  {
    // The storage allowlist would take a .docx happily. This division will not:
    // the crew signs that they read THE DOCUMENT, and a spreadsheet that opens
    // in a download prompt is not a document anyone read on their phone.
    const r = await call(docsHandler, SUPER, {
      method: 'POST',
      body: postBody(DOC1, { filename: 'tailgate.docx', storageKey: keyFor(DOC1, 'tailgate.docx') }),
    });
    assert('a Word file is refused even though storage would take it',
      r.statusCode === 400 && /PDF/.test(r.body.error), JSON.stringify(r.body));
  }
  {
    // A prefix test would admit this. The key is recomputed instead, so a
    // hand-crafted one cannot aim the registration at another company's prefix.
    const r = await call(docsHandler, SUPER, {
      method: 'POST',
      body: postBody(DOC1, { storageKey: `${COMPANY}/safety/../../OTH/safety/d1/${GOOD_FILE}` }),
    });
    assert('a hand-crafted storage key is refused',
      r.statusCode === 400 && /storageKey/.test(r.body.error), JSON.stringify(r.body));
  }
  {
    HEAD_ANSWER = { exists: false, size: 0, contentType: null };
    const r = await call(docsHandler, SUPER, { method: 'POST', body: postBody(DOC1) });
    assert('a registration with no file behind it is refused',
      r.statusCode === 409, String(r.statusCode));
    HEAD_ANSWER = { exists: true, size: 120 * 1024, contentType: 'application/pdf' };
  }
  {
    // The declared size is not evidence of anything: the presigned PUT signs
    // only `host`, so the store takes a body of any length. What is stored is
    // what the store says it holds.
    HEAD_ANSWER = { exists: true, size: 600 * 1024 * 1024, contentType: 'application/pdf' };
    DELETED_KEYS.length = 0;
    const r = await call(docsHandler, SUPER, { method: 'POST', body: postBody(DOC1) });
    assert('a file over the ceiling is refused whatever the caller declared',
      r.statusCode === 413, String(r.statusCode));
    assert('  and the oversized bytes are dropped rather than left unreferenced',
      DELETED_KEYS.includes(keyFor(DOC1)), DELETED_KEYS.join(','));
    HEAD_ANSWER = { exists: true, size: 120 * 1024, contentType: 'application/pdf' };
  }
  {
    // The id is caller-supplied, stored, and rendered back into every crew
    // member's page. The storage-key comparison below is NOT a check on it:
    // buildKey() sanitises the id on both sides, so any string at all produces
    // a matching key. It is only ever the uuid the upload ticket minted.
    const evil = `x');alert(1);//`;
    const r = await call(docsHandler, SUPER, {
      method: 'POST',
      body: postBody(evil, { documentId: evil, storageKey: keyFor(evil) }),
    });
    assert('a documentId that is not the uuid the ticket minted is refused',
      r.statusCode === 400 && /upload id/.test(r.body.error), JSON.stringify(r.body));
    assert('  even though its storage key matches, because the key is sanitised',
      keyFor(evil) === storage.buildKey({
        companyCode: COMPANY, division: 'safety', projectId: null,
        documentId: evil, filename: GOOD_FILE,
      }));
    assert('  and nothing was written', DB.docs.length === 0, String(DB.docs.length));
  }
  {
    const r = await call(docsHandler, SUPER, { method: 'POST', body: postBody(DOC1) });
    assert('a supervisor posts the week\'s form', r.statusCode === 201, JSON.stringify(r.body));
    const doc = r.body.document;
    assert('  filed to the Monday of the week they picked',
      doc.weekOf === '2026-09-14', doc.weekOf);
    assert('  with the size the STORE reports, not the one the browser claimed',
      DB.docs[0].size_bytes === 120 * 1024, String(DB.docs[0].size_bytes));
    assert('  and stamped with who posted it',
      doc.uploadedBy === 'dsimmons', String(doc.uploadedBy));
  }
  {
    const r = await call(docsHandler, SUPER, { method: 'POST', body: postBody(DOC1) });
    assert('the same document cannot be registered twice', r.statusCode === 409, String(r.statusCode));
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. Signing
// ═══════════════════════════════════════════════════════════════════════════
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

async function seedTwoDocs() {
  resetDb(); seedUsers();
  HEAD_ANSWER = { exists: true, size: 120 * 1024, contentType: 'application/pdf' };
  await call(docsHandler, SUPER, { method: 'POST', body: postBody(DOC1) });
  await call(docsHandler, SUPER, {
    method: 'POST',
    body: postBody(DOC2, { title: 'Tailgate — Heat Illness', weekOf: '2026-09-21' }),
  });
}

// A form posted to try the Safety Center out, and signed by whoever was trying
// it, sits in the sign rate for good: archiving does not take it out, because
// a form archived WITH signatures is a week closed out. So a supervisor can
// leave one out by name — on the record, and touching nothing else.
async function rateExclusionTests() {
  console.log('\n[a form can be left out of the sign rate — by a supervisor, on the record]');
  await seedTwoDocs();
  await call(sigHandler, LAB_A, { method: 'POST', body: { documentId: DOC1, fullName: 'Jesse Hauser', acknowledged: true } });
  const row = () => DB.docs.find(d => d.id === DOC1);
  const put = (user, body, id = DOC1) => call(docsHandler, user, { method: 'PUT', query: { id }, body });
  const before = { title: row().title, week: ymd(row().week_of) };

  {
    const r = await put(LAB_A, { excludeFromRate: true });
    assert('a laborer cannot leave a form out of the sign rate', r.statusCode === 403, String(r.statusCode));
    assert('  and nothing is written', !row().rate_excluded_at);
  }
  {
    const codes = [];
    for (const bad of ['yes', 1, null, 'false']) codes.push((await put(SUPER, { excludeFromRate: bad })).statusCode);
    assert('anything but true or false is refused, not guessed at',
      codes.every(c => c === 400) && !row().rate_excluded_at, codes.join());
  }
  {
    const r = await put(SUPER, { excludeFromRate: true });
    assert('a supervisor can leave one out',
      r.statusCode === 200 && r.body.document.excludedFromRate === true, JSON.stringify(r.body).slice(0, 200));
    assert('  on the record: who, and when',
      row().rate_excluded_by === 'dsimmons' && row().rate_excluded_at instanceof Date
      && r.body.document.rateExcludedBy === 'dsimmons' && !!r.body.document.rateExcludedAt);
    assert('  and nothing else about the form changes',
      row().title === before.title && ymd(row().week_of) === before.week && !row().archived_at);
  }
  {
    const first = row().rate_excluded_at;
    DB.users.push({ id: 7, username: 'kboss', company_code: COMPANY, division_roles: { safety: 'admin' }, is_platform_admin: false });
    await new Promise(r => setTimeout(r, 5));
    await put({ id: 7, username: 'kboss', division_roles: { safety: 'admin' } }, { excludeFromRate: true });
    assert('leaving it out a second time keeps who first did it, and when',
      row().rate_excluded_by === 'dsimmons' && row().rate_excluded_at === first, row().rate_excluded_by);
    // Off the roster again, or the counts below would have a fifth signer.
    DB.users = DB.users.filter(u => u.id !== 7);
  }
  {
    await put(SUPER, { title: 'Tailgate — Trenching (rev)' });
    assert('retitling a form leaves it out still', !!row().rate_excluded_at && row().title === 'Tailgate — Trenching (rev)');
  }
  {
    const rep = (await call(sigHandler, SUPER, { query: { scope: 'report' } })).body.documents;
    const g1 = rep.find(g => g.document.id === DOC1), g2 = rep.find(g => g.document.id === DOC2);
    assert('the report read carries it, form by form',
      g1.document.excludedFromRate === true && g1.document.rateExcludedBy === 'dsimmons'
      && !!g1.document.rateExcludedAt && g2.document.excludedFromRate === false);
    assert('  and the sign-off report itself is just as it was',
      g1.signedCount === 1 && g1.signed.length === 1 && g1.outstandingCount === 3, JSON.stringify(g1).slice(0, 160));
    const card = (await call(docsHandler, SUPER, {})).body.documents.find(d => d.id === DOC1);
    assert('  the documents list carries it too', card.excludedFromRate === true && card.signedCount === 1);
  }
  {
    DB.docs.push({ ...row(), id: 'other-company-doc', company_code: 'OTH', storage_key: 'k-other', rate_excluded_at: null, rate_excluded_by: null });
    const r = await put(SUPER, { excludeFromRate: true }, 'other-company-doc');
    assert('another company\'s form is not found, and not touched',
      r.statusCode === 404 && !DB.docs.find(d => d.id === 'other-company-doc').rate_excluded_at, String(r.statusCode));
  }
  {
    const r = await put(SUPER, { excludeFromRate: false });
    assert('counting it again clears who and when together',
      r.statusCode === 200 && r.body.document.excludedFromRate === false
      && row().rate_excluded_at === null && row().rate_excluded_by === null);
  }
  {
    const schema = read('neon-schema.sql');
    assert('the columns are in the schema, added so an existing database picks them up',
      /ALTER TABLE safety_documents ADD COLUMN IF NOT EXISTS rate_excluded_at TIMESTAMPTZ;/.test(schema)
      && /ALTER TABLE safety_documents ADD COLUMN IF NOT EXISTS rate_excluded_by TEXT;/.test(schema));
  }
}

async function signTests() {
  console.log('\n[the acknowledgement is the signature]');
  await seedTwoDocs();

  {
    const r = await call(sigHandler, LAB_A, {
      method: 'POST', body: { documentId: DOC1, fullName: 'Jesse Hauser', acknowledged: false },
    });
    assert('an unticked box does not sign anything', r.statusCode === 400, String(r.statusCode));
    assert('  and no row was written', DB.sigs.length === 0);
  }
  {
    const r = await call(sigHandler, LAB_A, {
      method: 'POST', body: { documentId: DOC1, fullName: 'J', acknowledged: true },
    });
    assert('a name too short to be one is refused', r.statusCode === 400, String(r.statusCode));
  }
  {
    // This string is rendered back into an <img> on the report. Anything but a
    // PNG data URL is refused HERE rather than at the point it is displayed,
    // where one missed template would be an injection.
    for (const bad of [
      'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      'javascript:alert(1)',
      'https://example.test/sig.png',
      'data:image/png;base64,<script>alert(1)</script>',
    ]) {
      const r = await call(sigHandler, LAB_A, {
        method: 'POST',
        body: { documentId: DOC1, fullName: 'Jesse Hauser', acknowledged: true, signatureImage: bad },
      });
      assert(`a signature image that is not a PNG data URL is refused (${bad.slice(0, 24)}…)`,
        r.statusCode === 400, String(r.statusCode));
    }
  }
  {
    const r = await call(sigHandler, LAB_A, {
      method: 'POST',
      body: { documentId: DOC1, fullName: '  Jesse   Hauser ', acknowledged: true, signatureImage: PNG },
    });
    assert('a laborer signs', r.statusCode === 201, JSON.stringify(r.body));
    assert('  with their name tidied rather than rejected',
      r.body.signature.fullName === 'Jesse Hauser', r.body.signature.fullName);
    const row = DB.sigs[0];
    assert('  and the sentence they agreed to is stored beside the row',
      typeof row.statement === 'string' && /read this document in full/.test(row.statement),
      String(row.statement));
    assert('  which is the same sentence the page is told to show',
      row.statement === sigHandler._test.STATEMENT);
    assert('  the drawn mark is kept', row.signature_image === PNG);
    assert('  and the time is the server\'s, not the browser\'s',
      row.signed_at instanceof Date);
  }
  {
    const before = DB.sigs[0].signed_at;
    const r = await call(sigHandler, LAB_A, {
      method: 'POST', body: { documentId: DOC1, fullName: 'Jesse Hauser', acknowledged: true },
    });
    assert('signing twice is not an error', r.statusCode === 200, String(r.statusCode));
    assert('  it answers with the signature already on file',
      r.body.alreadySigned === true, JSON.stringify(r.body));
    assert('  no second row is written', DB.sigs.length === 1, String(DB.sigs.length));
    assert('  and the first timestamp does not move',
      DB.sigs[0].signed_at === before, 'a record of the past does not get restamped');
  }
  {
    const r = await call(sigHandler, OFFICE, {
      method: 'POST', body: { documentId: DOC1, fullName: 'Book Keeper', acknowledged: true },
    });
    assert('somebody without the division cannot sign', r.statusCode === 403, String(r.statusCode));
  }
  {
    const r = await call(sigHandler, LAB_B, {
      method: 'POST', body: { documentId: 'nope', fullName: 'Marco Reyes', acknowledged: true },
    });
    assert('a document that does not exist cannot be signed', r.statusCode === 404, String(r.statusCode));
  }
  {
    await call(docsHandler, SUPER, { method: 'DELETE', query: { id: DOC2 } });
    const r = await call(sigHandler, LAB_B, {
      method: 'POST', body: { documentId: DOC2, fullName: 'Marco Reyes', acknowledged: true },
    });
    assert('an archived document cannot be signed', r.statusCode === 404, String(r.statusCode));
    await call(docsHandler, SUPER, { method: 'DELETE', query: { id: DOC2, restore: '1' } });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. The two screens: what each side is shown
// ═══════════════════════════════════════════════════════════════════════════
async function listAndReportTests() {
  console.log('\n[the crew see what they owe; the supervisor sees who owes it]');
  await seedTwoDocs();
  await call(sigHandler, LAB_A, { method: 'POST', body: { documentId: DOC1, fullName: 'Jesse Hauser', acknowledged: true } });
  await call(sigHandler, LAB_B, { method: 'POST', body: { documentId: DOC1, fullName: 'Marco Reyes', acknowledged: true } });

  {
    const r = await call(docsHandler, LAB_A, {});
    const byId = Object.fromEntries(r.body.documents.map(d => [d.id, d]));
    assert('a laborer sees every live document', r.body.documents.length === 2, String(r.body.documents.length));
    assert('  the one they signed is marked signed', byId[DOC1].signedByMe === true);
    assert('  with the name and time they signed under',
      byId[DOC1].mySignature && byId[DOC1].mySignature.fullName === 'Jesse Hauser');
    assert('  and the one they have not is not', byId[DOC2].signedByMe === false);
    // Being told "2 of 4 have signed" is the report through the back door.
    assert('  no count of anyone else reaches them',
      byId[DOC1].signedCount === undefined && byId[DOC1].expectedCount === undefined,
      JSON.stringify(byId[DOC1]));
    assert('  and they are told plainly they may not manage',
      r.body.permissions.canManage === false && r.body.permissions.canSign === true);
  }
  {
    const r = await call(docsHandler, SUPER, {});
    const d1 = r.body.documents.find(d => d.id === DOC1);
    assert('a supervisor gets the counts on the card',
      d1.signedCount === 2 && d1.expectedCount === 4 && d1.outstandingCount === 2,
      JSON.stringify(d1));
  }
  {
    const r = await call(sigHandler, LAB_A, { query: { scope: 'report' } });
    assert('a laborer cannot read the sign-off report', r.statusCode === 403, String(r.statusCode));
  }
  {
    const r = await call(sigHandler, LAB_A, { query: { documentId: DOC1 } });
    assert('  nor one document\'s worth of it', r.statusCode === 403, String(r.statusCode));
  }
  {
    const r = await call(sigHandler, LAB_A, {});
    assert('what a laborer CAN read is their own signatures',
      r.statusCode === 200 && r.body.signatures.length === 1, JSON.stringify(r.body));
    assert('  carried with the document they belong to',
      r.body.signatures[0].title === 'Tailgate — Trenching & Excavation',
      r.body.signatures[0].title);
  }
  {
    const r = await call(sigHandler, SUPER, { query: { scope: 'report' } });
    assert('the report comes back grouped by document', r.statusCode === 200 && r.body.documents.length === 2);
    const g = r.body.documents.find(x => x.document.id === DOC1);
    assert('  each group carrying the document\'s own title',
      g.document.title === 'Tailgate — Trenching & Excavation', g.document.title);
    const signed = g.signed.map(s => s.username).sort().join(',');
    assert('  who signed, with a timestamp each',
      signed === 'jhauser,mreyes' && g.signed.every(s => s.signedAt), signed);
    const out = g.outstanding.map(o => o.username).sort().join(',');
    assert('  and who has not', out === 'dsimmons,twhite', out);
    assert('  the two adding up to the roster',
      g.signedCount + g.outstandingCount === g.expectedCount,
      `${g.signedCount}+${g.outstandingCount} vs ${g.expectedCount}`);
    const g2 = r.body.documents.find(x => x.document.id === DOC2);
    assert('  a document nobody has signed shows the whole roster outstanding',
      g2.signedCount === 0 && g2.outstandingCount === 4, JSON.stringify(g2));
    assert('  newest week first, which is where a supervisor looks',
      r.body.documents[0].document.id === DOC2, r.body.documents[0].document.id);
  }
  {
    // The direction this is computed in is the whole point. Somebody who signed
    // and has since left the division is NOT outstanding — counting down from
    // today's roster instead of subtracting the signers would put them back on
    // the list every week forever.
    DB.users = DB.users.filter(u => u.username !== 'mreyes');
    const r = await call(sigHandler, SUPER, { query: { scope: 'report' } });
    const g = r.body.documents.find(x => x.document.id === DOC1);
    assert('somebody who signed and then left the division is not outstanding',
      !g.outstanding.some(o => o.username === 'mreyes'),
      g.outstanding.map(o => o.username).join(','));
    assert('  their signature is still on the record',
      g.signed.some(s => s.username === 'mreyes'));
    assert('  and the percentage cannot run over 100',
      g.percentSigned <= 100, String(g.percentSigned));
    seedUsers();
  }
  {
    const r = await call(sigHandler, SUPER, { query: { scope: 'report', from: '2026-09-21', to: '2026-09-25' } });
    assert('the report can be narrowed to a week',
      r.body.documents.length === 1 && r.body.documents[0].document.id === DOC2,
      String(r.body.documents.length));
  }
  {
    await call(docsHandler, SUPER, { method: 'DELETE', query: { id: DOC2 } });
    const crew = await call(docsHandler, LAB_C, {});
    assert('an archived document comes off the crew\'s list',
      crew.body.documents.length === 1, String(crew.body.documents.length));
    const rep = await call(sigHandler, SUPER, { query: { scope: 'report' } });
    assert('  and out of the default report',
      rep.body.documents.length === 1, String(rep.body.documents.length));
    const all = await call(sigHandler, SUPER, { query: { scope: 'report', include: 'archived' } });
    assert('  but a supervisor can still produce what was signed',
      all.body.documents.length === 2, String(all.body.documents.length));
    const crewArchived = await call(docsHandler, LAB_C, { query: { include: 'archived' } });
    assert('  and a laborer asking for archived ones simply gets the live list',
      crewArchived.body.documents.length === 1, String(crewArchived.body.documents.length));
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 4b. The badge and the report are the same claim, so they must be the same
//     number — and the record has to survive the people in it
// ═══════════════════════════════════════════════════════════════════════════
async function agreementTests() {
  console.log('\n[the card badge and the report cannot disagree]');
  await seedTwoDocs();

  // Everyone on the roster signs d1 EXCEPT twhite, and a platform admin — who
  // is never on the roster — signs it too.
  for (const u of [SUPER, LAB_A, LAB_B]) {
    await call(sigHandler, u, { method: 'POST', body: { documentId: DOC1, fullName: u.username + ' name', acknowledged: true } });
  }
  await call(sigHandler, PLATFORM, { method: 'POST', body: { documentId: DOC1, fullName: 'Root Admin', acknowledged: true } });

  {
    const card = (await call(docsHandler, SUPER, {})).body.documents.find(d => d.id === DOC1);
    const rep  = (await call(sigHandler, SUPER, { query: { scope: 'report' } }))
      .body.documents.find(g => g.document.id === DOC1);

    // A bare COUNT(*) here is 4 against a roster of 4, so the badge went green
    // and said the tailgate was signed off while the report still named twhite.
    assert('a signature from somebody off the roster does not inflate the badge',
      card.signedCount === 3, `signedCount=${card.signedCount}`);
    assert('  so the badge still shows the one person outstanding',
      card.outstandingCount === 1, `outstanding=${card.outstandingCount}`);
    assert('  and the badge agrees with the report, number for number',
      card.signedCount === rep.signedCount
      && card.outstandingCount === rep.outstandingCount
      && card.expectedCount === rep.expectedCount,
      `card=${card.signedCount}/${card.outstandingCount}/${card.expectedCount} `
      + `report=${rep.signedCount}/${rep.outstandingCount}/${rep.expectedCount}`);
    assert('  and the report\'s own three numbers add up',
      rep.signedCount + rep.outstandingCount === rep.expectedCount,
      `${rep.signedCount}+${rep.outstandingCount} vs ${rep.expectedCount}`);
  }
  {
    // The other way the two used to diverge: somebody signs, then loses the
    // division. They are not outstanding, and they no longer count as covered.
    DB.users = DB.users.filter(u => u.username !== 'mreyes');
    const card = (await call(docsHandler, SUPER, {})).body.documents.find(d => d.id === DOC1);
    const rep  = (await call(sigHandler, SUPER, { query: { scope: 'report' } }))
      .body.documents.find(g => g.document.id === DOC1);
    assert('a signer who has left the division drops out of both counts together',
      card.signedCount === rep.signedCount && card.outstandingCount === rep.outstandingCount,
      `card=${card.signedCount}/${card.outstandingCount} report=${rep.signedCount}/${rep.outstandingCount}`);
    assert('  and their signature is still on the record',
      rep.signed.some(x => x.username === 'mreyes'));
    seedUsers();
  }

  console.log('\n[the drawn mark is retrievable, but not on every read]');
  await seedTwoDocs();
  await call(sigHandler, LAB_A, {
    method: 'POST',
    body: { documentId: DOC1, fullName: 'Jesse Hauser', acknowledged: true, signatureImage: PNG },
  });

  {
    // The all-documents report reads every signature the company has ever
    // recorded. Carrying a 128 KB base64 PNG on each one eventually stops the
    // report loading at all, to compute a boolean.
    const all = await call(sigHandler, SUPER, { query: { scope: 'report' } });
    const sig = all.body.documents.find(g => g.document.id === DOC1).signed[0];
    assert('the all-documents report does not carry the images',
      sig.signatureImage === undefined, JSON.stringify(sig).slice(0, 120));
    assert('  but still says which signatures have one', sig.hasDrawnSignature === true);
    const asked = DB.calls.filter(c => /FROM safety_signatures WHERE company_code .* ANY/.test(c.q));
    assert('  because the query does not ask for the column',
      asked.length > 0 && asked.every(c => !/signature_image,/.test(c.q)),
      asked.map(c => c.q.slice(0, 60)).join(' | '));
  }
  {
    // ...and it has to be reachable somewhere, or asking the crew to draw it
    // was asking for something nobody can ever produce.
    const one = await call(sigHandler, SUPER, { query: { documentId: DOC1 } });
    const sig = one.body.documents[0].signed[0];
    assert('reading ONE document does return the mark', sig.signatureImage === PNG, String(sig.signatureImage));
  }
  {
    const mine = await call(sigHandler, LAB_A, {});
    assert('and a laborer can see the mark they drew',
      mine.body.signatures[0].signatureImage === PNG);
  }
  {
    const echoed = await call(sigHandler, LAB_B, {
      method: 'POST',
      body: { documentId: DOC1, fullName: 'Marco Reyes', acknowledged: true, signatureImage: PNG },
    });
    assert('signing does not echo the image straight back',
      echoed.body.signature.signatureImage === undefined);
    assert('  though it confirms one was recorded',
      echoed.body.signature.hasDrawnSignature === true);
  }

  console.log('\n[a signature image has to actually be an image]');
  await seedTwoDocs();
  {
    // The data-URL regex proves only the SHAPE. Without a look at the bytes
    // this is 128 KB of padding stored against a name, once per document per
    // person, and it used to be accepted.
    const padding = 'data:image/png;base64,' + 'A'.repeat(4096);
    const r = await call(sigHandler, LAB_A, {
      method: 'POST',
      body: { documentId: DOC1, fullName: 'Jesse Hauser', acknowledged: true, signatureImage: padding },
    });
    assert('base64 padding shaped like a PNG data URL is refused',
      r.statusCode === 400, String(r.statusCode));
    assert('  and nothing was written', DB.sigs.length === 0, String(DB.sigs.length));
  }
  {
    const r = await call(sigHandler, LAB_A, {
      method: 'POST',
      body: { documentId: DOC1, fullName: 'Jesse Hauser', acknowledged: true, signatureImage: PNG },
    });
    assert('a real PNG header is accepted', r.statusCode === 201, JSON.stringify(r.body).slice(0, 120));
  }
  {
    const huge = 'data:image/png;base64,' + 'A'.repeat(200 * 1024);
    const r = await call(sigHandler, LAB_B, {
      method: 'POST',
      body: { documentId: DOC1, fullName: 'Marco Reyes', acknowledged: true, signatureImage: huge },
    });
    assert('and an oversized one is refused on size before anything else',
      r.statusCode === 413, String(r.statusCode));
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 4c. Access is what Manage Users says now, not what the token said at sign-in
// ═══════════════════════════════════════════════════════════════════════════
const DOC3 = '33333333-3333-4333-8333-333333333333';
const ticketFor = user => call(uploadHandler, user, {
  method: 'POST', query: { division: 'safety' }, body: { filename: GOOD_FILE },
});

async function currentAccessTests() {
  console.log('\n[access is what Manage Users says now, not what the token said at sign-in]');
  await seedTwoDocs();

  {
    // The baseline the rest departs from: token and row agree.
    const t = await ticketFor(SUPER);
    assert('a supervisor is handed an upload ticket',
      t.statusCode === 200 && typeof t.body.uploadUrl === 'string',
      `${t.statusCode} ${JSON.stringify(t.body).slice(0, 120)}`);
    const L2 = { ...LAB_A, division_roles: { safety: 'level2' } };
    setRow(LAB_A.id, { division_roles: { safety: 'level2' } });
    const l2 = await ticketFor(L2);
    assert('  and a level2 signer is not, though the generic scale would upload',
      l2.statusCode === 403, String(l2.statusCode));
    seedUsers();
  }

  // Signed in when their only grant was timesheet, and given the Safety Center
  // since. Their phone still presents that sign-in's token, which says
  // timesheet and nothing else, while the row says they are crew. Signing in
  // as them anywhere else mints a token that agrees with the row — which is
  // why this worked for whoever tried it on their behalf.
  const LATE = { id: 7, username: 'kbarlow', division_roles: { timesheet: 'level1' } };
  const seedLate = () => DB.users.push({
    id: LATE.id, username: LATE.username, company_code: COMPANY,
    division_roles: { timesheet: 'level1', safety: 'level1' }, is_platform_admin: false,
  });
  seedLate();
  {
    const list = await call(docsHandler, LATE, {});
    assert('somebody granted the division after signing in sees the documents',
      list.statusCode === 200 && list.body.documents.length === 2,
      `${list.statusCode} ${JSON.stringify(list.body).slice(0, 120)}`);
    assert('  as crew, which is what they were granted',
      !!list.body.permissions && list.body.permissions.canSign === true
      && list.body.permissions.canManage === false,
      JSON.stringify(list.body.permissions));
    const count = await call(docsHandler, LATE, { query: { action: 'count' } });
    assert('  the tile counts what they owe',
      count.statusCode === 200 && count.body.unsignedByMe === 2, JSON.stringify(count.body));
    const open = await call(docsHandler, LATE, { query: { action: 'open', id: DOC1 } });
    assert('  they can open one',
      open.statusCode === 200 && /X-Amz-Signature=/.test(open.body.url || ''), String(open.statusCode));
    const sign = await call(sigHandler, LATE, {
      method: 'POST', body: { documentId: DOC1, fullName: 'Kyle Barlow', acknowledged: true },
    });
    assert('  and sign it, without signing out first',
      sign.statusCode === 201, `${sign.statusCode} ${JSON.stringify(sign.body)}`);

    // The report has always read its roster from the row. This is where the
    // two halves disagreed: listed as owing a signature they were refused.
    const rep = await call(sigHandler, SUPER, { query: { scope: 'report' } });
    const g = rep.body.documents.find(x => x.document.id === DOC1);
    assert('  so the report has them signed, not outstanding',
      g.signed.some(s => s.username === LATE.username && s.onRoster === true)
      && !g.outstanding.some(o => o.username === LATE.username),
      JSON.stringify({ signed: g.signed.map(s => s.username), outstanding: g.outstanding.map(o => o.username) }));
  }
  {
    DB.calls.length = 0;
    await call(docsHandler, LATE, {});
    const reads = DB.calls.filter(c => USER_READ.test(c.q));
    assert('one read of the row per request, keyed on whose token it is',
      reads.length === 1 && reads[0].values[0] === LATE.id,
      JSON.stringify(reads.map(r => r.values)));
  }

  {
    // Set back to Read & sign since signing in; the token still says level3.
    setRow(SUPER.id, { division_roles: { safety: 'level1' } });
    const list = await call(docsHandler, SUPER, {});
    assert('a supervisor set back to Read & sign is crew from the next request',
      list.statusCode === 200 && list.body.permissions.canManage === false
      && list.body.documents.every(d => d.signedCount === undefined),
      JSON.stringify(list.body.permissions));
    const rep = await call(sigHandler, SUPER, { query: { scope: 'report' } });
    assert('  the report is closed to them', rep.statusCode === 403, String(rep.statusCode));
    const arch = await call(docsHandler, SUPER, { method: 'DELETE', query: { id: DOC1 } });
    assert('  they cannot archive', arch.statusCode === 403, String(arch.statusCode));
    const t = await ticketFor(SUPER);
    assert('  or get an upload ticket', t.statusCode === 403, String(t.statusCode));
    const post = await call(docsHandler, SUPER, { method: 'POST', body: postBody(DOC3) });
    assert('  or register a document', post.statusCode === 403 && !DB.docs.some(d => d.id === DOC3),
      String(post.statusCode));
    const sign = await call(sigHandler, SUPER, {
      method: 'POST', body: { documentId: DOC1, fullName: 'Dan Simmons', acknowledged: true },
    });
    assert('  but can still sign, which is what they were left with',
      sign.statusCode === 201, `${sign.statusCode} ${JSON.stringify(sign.body)}`);
    seedUsers(); seedLate();
  }

  {
    // Signed in as crew and made the supervisor since. The page draws them the
    // upload form from the refreshed user, so every step behind it must agree.
    setRow(LAB_C.id, { division_roles: { safety: 'level3' } });
    const list = await call(docsHandler, LAB_C, {});
    assert('a supervisor appointed after signing in is told they may manage',
      list.statusCode === 200 && list.body.permissions.canManage === true,
      JSON.stringify(list.body.permissions));
    assert('  with the counts on each card',
      list.body.documents.length > 0 && list.body.documents.every(d => d.expectedCount !== undefined));
    const rep = await call(sigHandler, LAB_C, { query: { scope: 'report' } });
    assert('  can read the report', rep.statusCode === 200, String(rep.statusCode));
    const t = await ticketFor(LAB_C);
    assert('  is handed an upload ticket',
      t.statusCode === 200 && typeof t.body.uploadUrl === 'string',
      `${t.statusCode} ${JSON.stringify(t.body).slice(0, 120)}`);
    const post = await call(docsHandler, LAB_C, {
      method: 'POST', body: postBody(DOC3, { title: 'Tailgate — Ladders', weekOf: '2026-09-28' }),
    });
    assert('  and can post the week\'s form',
      post.statusCode === 201, `${post.statusCode} ${JSON.stringify(post.body).slice(0, 120)}`);
    seedUsers(); seedLate();
  }

  {
    // Still holding a token that says safety:level1; Manage Users has since
    // taken it away.
    setRow(LAB_B.id, { division_roles: { safety: 'no_access' } });
    const rs = [
      await call(docsHandler, LAB_B, {}),
      await call(docsHandler, LAB_B, { query: { action: 'count' } }),
      await call(docsHandler, LAB_B, { query: { action: 'open', id: DOC1 } }),
      await call(sigHandler, LAB_B, {
        method: 'POST', body: { documentId: DOC1, fullName: 'Marco Reyes', acknowledged: true },
      }),
    ];
    assert('access removed since signing in is gone from the next request',
      rs.every(r => r.statusCode === 403), rs.map(r => r.statusCode).join(','));
    assert('  and nothing was signed on the old token', !DB.sigs.some(s => s.user_id === LAB_B.id));
    setRow(LAB_B.id, { division_roles: { timesheet: 'level1' } });
    const dropped = await call(docsHandler, LAB_B, {});
    assert('  whether it was set to no access or dropped from the map',
      dropped.statusCode === 403, String(dropped.statusCode));

    DB.users = DB.users.filter(u => u.id !== LAB_B.id);
    const gone = [
      await call(docsHandler, LAB_B, {}),
      await call(sigHandler, LAB_B, {
        method: 'POST', body: { documentId: DOC1, fullName: 'Marco Reyes', acknowledged: true },
      }),
    ];
    // 401, not 403: the pages sign out on it, so the device stops presenting
    // the token at all rather than being refused one call at a time.
    assert('a deleted account is signed out, however long its token has left',
      gone.every(r => r.statusCode === 401), gone.map(r => r.statusCode).join(','));
    seedUsers(); seedLate();
  }

  {
    setRow(LAB_A.id, { company_code: 'OTH' });
    const other = await call(docsHandler, LAB_A, {});
    assert('a row belonging to another company is signed out here',
      other.statusCode === 401, String(other.statusCode));
    // login.js uppercases the code it signs; the row need not have been.
    setRow(LAB_A.id, { company_code: COMPANY.toLowerCase() });
    const cased = await call(docsHandler, LAB_A, {});
    assert('  though the same company spelled in another case is the same company',
      cased.statusCode === 200, String(cased.statusCode));
    seedUsers(); seedLate();
  }

  {
    // A token from when the map said safety — login.js lists every granted key
    // in allowedDivisions as well — against a row whose map has since been
    // cleared. With no map, hasDivisionAccess falls back to allowedDivisions,
    // so carrying the token's list over would hand the division straight back.
    setRow(LAB_A.id, { division_roles: null });
    const r = await call(docsHandler, { ...LAB_A, allowedDivisions: ['safety', 'timesheet'] }, {});
    assert('a cleared role map is not refilled from the token\'s old division list',
      r.statusCode === 403, String(r.statusCode));
    seedUsers(); seedLate();
  }

  {
    setRow(PLATFORM.id, { is_platform_admin: false });
    const was = await call(docsHandler, PLATFORM, {});
    assert('a platform admin flag removed since signing in takes the division with it',
      was.statusCode === 403, String(was.statusCode));
    seedUsers(); seedLate();
    // Office staff with payroll only, made a platform admin since. No safety
    // role is named, so the platform-admin default applies: the supervisor side.
    setRow(OFFICE.id, { is_platform_admin: true });
    const now = await call(docsHandler, OFFICE, {});
    assert('  and one granted since reaches it, on the supervisor side as ever',
      now.statusCode === 200 && now.body.permissions.canManage === true,
      `${now.statusCode} ${JSON.stringify(now.body.permissions)}`);
    seedUsers(); seedLate();
  }

  {
    // Nothing after the read could have been served either, so this is an
    // error — never a quiet fall back to what the token claims. The endpoints
    // log what failed; kept off the console of an otherwise silent suite, and
    // asserted on only after the console is back, so a failure is still heard.
    const before = DB.sigs.length;
    const quiet = console.error;
    console.error = () => {};
    DB.failUserRead = true;
    let rs;
    try {
      rs = [
        await call(docsHandler, LAB_A, {}),
        await call(sigHandler, LAB_A, {
          method: 'POST', body: { documentId: DOC2, fullName: 'Jesse Hauser', acknowledged: true },
        }),
        await ticketFor(SUPER),
      ];
    } finally {
      DB.failUserRead = false;
      console.error = quiet;
    }
    assert('a failed read of the row is a 503, never a fall back to the token',
      rs.every(r => r.statusCode === 503), rs.map(r => r.statusCode).join(','));
    assert('  so nothing is signed', DB.sigs.length === before, `${before} → ${DB.sigs.length}`);
    assert('  and no writable URL is handed out', !rs[2].body.uploadUrl);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 5. Opening the file, and the file staying put underneath a signature
// ═══════════════════════════════════════════════════════════════════════════
async function fileTests() {
  console.log('\n[the file under a signature does not move]');
  await seedTwoDocs();

  {
    const r = await call(docsHandler, LAB_A, { query: { action: 'open', id: DOC1 } });
    assert('a laborer gets a signed URL to read it', r.statusCode === 200 && /X-Amz-Signature=/.test(r.body.url));
    assert('  which expires in minutes', r.body.expiresIn <= 900 && r.body.expiresIn > 0, String(r.body.expiresIn));
    assert('  is served inline so it opens rather than downloads',
      /response-content-disposition=inline/.test(r.body.url));
    // Without this the object replays whatever Content-Type the unsigned PUT
    // sent, so a file registered as a PDF could come back as text/html and
    // render in the viewer frame.
    assert('  and the type is pinned to what the database believes',
      /response-content-type=application%2Fpdf/.test(r.body.url), r.body.url);
    assert('  and the bucket credentials are never in it',
      !r.body.url.includes(process.env.S3_SECRET_ACCESS_KEY));
  }
  {
    const r = await call(docsHandler, OFFICE, { query: { action: 'open', id: DOC1 } });
    assert('somebody outside the division cannot open it', r.statusCode === 403, String(r.statusCode));
  }
  {
    await call(docsHandler, SUPER, { method: 'DELETE', query: { id: DOC2 } });
    const crew = await call(docsHandler, LAB_A, { query: { action: 'open', id: DOC2 } });
    assert('an archived document is not found for the crew', crew.statusCode === 404, String(crew.statusCode));
    const sup = await call(docsHandler, SUPER, { query: { action: 'open', id: DOC2 } });
    assert('  but the supervisor can still produce it', sup.statusCode === 200, String(sup.statusCode));
  }
  {
    // The shared upload endpoint refuses a key project_documents claims. Safety
    // documents live in their own table, so without the second read a key it
    // owns looks unclaimed — and the file under a signed document could be
    // deleted or written over.
    const claimed = await safetyLib.safetyKeyClaimed(sql, keyFor(DOC1));
    const free    = await safetyLib.safetyKeyClaimed(sql, keyFor('never-registered'));
    assert('a registered safety key reads as claimed', claimed === true);
    assert('  and an unregistered one does not', free === false);

    const upload = read('api/document-upload-url.js');
    assert('the shared upload endpoint asks that question on DELETE',
      /claimed\.length \|\| await safetyKeyClaimed\(sql, key\)[\s\S]{0,200}was not removed/.test(upload));
    assert('  and on the relay PUT, where the damage would be an overwrite',
      /claimed\.length \|\| await safetyKeyClaimed\(sql, key\)[\s\S]{0,200}already belongs to a document/.test(upload));
  }
  {
    // A revised form is a new document. Editing one may fix its title, its
    // week or its note — never the bytes people already signed for.
    const r = await call(docsHandler, SUPER, {
      method: 'PUT', query: { id: DOC1 },
      body: { title: 'Tailgate — Trenching (rev B)', storageKey: keyFor('other'), filename: 'other.pdf' },
    });
    assert('an edit may retitle a document', r.statusCode === 200 && r.body.document.title === 'Tailgate — Trenching (rev B)');
    // The week is read out of the row as a Date and, on a title-only edit, put
    // straight back. Bound to a DATE column a Date serialises as a UTC instant,
    // so east of Greenwich each save stored the day before the last one and the
    // week walked backwards until the document fell out of its own filter.
    assert('  and does not move the week it is filed under',
      r.body.document.weekOf === '2026-09-14', r.body.document.weekOf);
    const again = await call(docsHandler, SUPER, {
      method: 'PUT', query: { id: DOC1 }, body: { description: 'and a note' },
    });
    assert('  however many times it is saved',
      again.body.document.weekOf === '2026-09-14', again.body.document.weekOf);
    assert('  and cannot repoint it at other bytes',
      DB.docs.find(d => d.id === DOC1).storage_key === keyFor(DOC1),
      DB.docs.find(d => d.id === DOC1).storage_key);
    const lab = await call(docsHandler, LAB_A, { method: 'PUT', query: { id: DOC1 }, body: { title: 'nope' } });
    assert('  and a laborer cannot edit at all', lab.statusCode === 403, String(lab.statusCode));
  }
  {
    const lab = await call(docsHandler, LAB_A, { method: 'DELETE', query: { id: DOC1 } });
    assert('a laborer cannot archive a document', lab.statusCode === 403, String(lab.statusCode));
  }
  {
    const r = await call(docsHandler, LAB_A, { method: 'POST', query: {}, body: {} });
    assert('an unauthenticated caller gets nowhere', r.statusCode === 403 || r.statusCode === 400);
    const res = makeRes();
    await docsHandler({ method: 'GET', query: {}, headers: {} }, res);
    assert('  and a request with no token at all is 401', res.statusCode === 401, String(res.statusCode));
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 6. The page
// ═══════════════════════════════════════════════════════════════════════════
function pageTests() {
  console.log('\n[the page shows each side its own half]');
  const page = read('safety.html');

  // The page's own copy of the week rule. It exists so the form shows the week
  // it is actually going to file under; the two disagreeing would mean a
  // supervisor posting "this Wednesday" and hunting for it under a date the
  // report does not have.
  const pageMonday = (() => {
    const start = page.indexOf('function mondayOf(');
    if (start < 0) return null;
    let depth = 0;
    for (let j = page.indexOf('{', start); j < page.length; j++) {
      if (page[j] === '{') depth++;
      else if (page[j] === '}' && --depth === 0) {
        const src = page.slice(start, j + 1);
        const helpers = `
          const pad = n => String(n).padStart(2, '0');
          const dstr = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());`;
        return new Function(`${helpers}\n${src}\nreturn mondayOf;`)();
      }
    }
    return null;
  })();
  assert('the page carries its own copy of the week rule', !!pageMonday);
  if (pageMonday) {
    const cases = ['2026-09-14', '2026-09-16', '2026-09-18', '2026-09-20', '2026-09-21', '2027-01-01'];
    const off = cases.filter(d => pageMonday(d) !== safetyLib.mondayOf(d));
    assert(`  and agrees with the server on all ${cases.length} weeks`, off.length === 0,
      off.map(d => `${d}: page=${pageMonday(d)} server=${safetyLib.mondayOf(d)}`).join('; '));
  }

  // The page shows the server's sentence, and carries a literal only for a
  // list read that somehow carried none. The two drifting would mean people
  // ticking a box beside one sentence and having a different one recorded.
  assert('the page takes the acknowledgement wording from the server',
    /if \(data\.statement\) state\.statement = data\.statement/.test(page));
  {
    const fallback = /state\.statement \|\| '([^']+)'/.exec(page);
    assert('  and its fallback is word for word the sentence that gets stored',
      !!fallback && fallback[1] === safetyLib.SIGNATURE_STATEMENT,
      fallback ? fallback[1] : 'no fallback found');
  }
  assert('the documents list hands that wording out',
    /statement: SIGNATURE_STATEMENT/.test(read('api/safety-documents.js')));

  // An inline onclick's body is JAVASCRIPT, and the HTML parser decodes
  // entities in an attribute value BEFORE that source is compiled — so esc()'s
  // &#39; becomes a real quote and closes the string literal the value sits in.
  // A value that reaches a page must never be interpolated into handler source.
  {
    // Scanned with the comments stripped. An assertion about what the code does
    // must not be satisfied — or, as here, broken — by a comment explaining it:
    // the page carries a note naming the exact pattern it no longer uses.
    const code = page.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const handlers = [...code.matchAll(/on[a-z]+="([^"]*)"/g)].map(m => m[1]);
    const interpolated = handlers.filter(h => /\$\{/.test(h));
    assert('nothing is interpolated into an inline event handler',
      interpolated.length === 0, interpolated.join(' | ').slice(0, 300));
    assert('  the ids ride on data attributes instead',
      /data-doc-id="\$\{esc\(d\.id\)\}"/.test(code));
    assert('  read back through a delegated listener, not a compiler',
      /addEventListener\('click'/.test(code) && /getAttribute\('data-doc-id'\)/.test(code));
  }

  // The acknowledgement checkbox rendered pixel-for-pixel identical checked and
  // unchecked, because the shared `input, textarea, select` reset applies
  // appearance:none — which on a checkbox removes the native box AND its tick,
  // and makes accent-color a no-op. It toggled correctly and showed nothing, so
  // it read as a dead control: tap, no change, tap again, now it is off again.
  //
  // jsdom has no layout, so this cannot compare pixels. It pins the two things
  // that caused it instead: the reset must not reach a checkbox, and the
  // checked state must declare something visible of its own.
  {
    const reset = /\n\s*(input[^{]*?),\s*textarea,\s*select\s*\{/.exec(page);
    assert('the shared input reset does not reach checkboxes',
      !!reset && /:not\(\[type=checkbox\]\)/.test(reset[1]),
      reset ? reset[1].trim() : 'reset rule not found');
    assert('  nor radios, which would break the same way',
      !!reset && /:not\(\[type=radio\]\)/.test(reset[1]));

    const checked = /\.ack input\[type=checkbox\]:checked\s*\{([^}]*)\}/.exec(page);
    assert('the checked state paints something of its own', !!checked);
    if (checked) {
      assert('  a tick, not just a colour swap',
        /background[^;]*svg/i.test(checked[1]),
        'a filled box with no mark is a state, not a confirmation');
      assert('  and a border that changes with it',
        /border-color/.test(checked[1]));
    }
    assert('the box is big enough for a gloved finger',
      /\.ack input\[type=checkbox\]\s*\{[^}]*width:\s*30px/.test(page));
  }

  assert('the page names its division so Mathis resolves it',
    /const DIVISION = 'safety'/.test(page));
  assert('  and loads the widget like every other division page',
    /<script src="mathis\.js"/.test(page));
  assert('it reads its own token out of localStorage',
    /localStorage\.getItem\('fct_token'\)/.test(page));
  assert('the PDF is opened through a short-lived signed URL the server mints',
    /safety-documents\?action=open/.test(page)
    && /<iframe class="pdf-frame" id="pdfFrame" src="\$\{esc\(url\)\}"/.test(page));
  assert('  and the token never travels in a query string, where it would be logged',
    !/[?&]token=/.test(page) && /'Authorization': 'Bearer '/.test(page));
  assert('uploads go to storage directly, with the API only minting the ticket',
    /document-upload-url\?division=safety/.test(page) && /ticket\.uploadUrl/.test(page));
  assert('  and an upload whose registration fails cleans up after itself',
    /DELETE', '\/document-upload-url\?division=safety&storageKey=/.test(page));

  // ── Driven in jsdom ────────────────────────────────────────────────────
  // jsdom does not fetch <script src>, and the printout opens through
  // dwReportTab() from report-tab.js and is written through dwWrite() from
  // report-branding.js — so the real files are inlined where the page loads
  // them, and every sheet below goes through the code it ships with. jsdom has
  // no BroadcastChannel, so dwReportTab opens the window the old way here and
  // the stand-in pop-ups below record what is written into it.
  const brandingTag = '<script src="report-branding.js" defer></script>';
  const reportTabTag = '<script src="report-tab.js" defer></script>';
  // A function, not a string: a string replacement reads `$&` and friends in
  // the inlined source as patterns.
  const pageWithBranding = page
    .replace(brandingTag, () => `<script>${read('report-branding.js')}</script>`)
    .replace(reportTabTag, () => `<script>${read('report-tab.js')}</script>`);

  function boot(user, docs, report, opts = {}) {
    const calls = [];
    const dom = new JSDOM(pageWithBranding, {
      url: 'http://localhost/safety.html',
      runScripts: 'dangerously',
      beforeParse(win) {
        // jsdom has no matchMedia, and the page branches on it: a coarse
        // pointer means the PDF cannot be drawn in the page and has to open in
        // the phone's own viewer. Stubbed so BOTH sides can be driven.
        const coarse = Boolean(opts.coarse);
        win.matchMedia = q => ({
          matches: /pointer:\s*coarse/.test(q) ? coarse : false,
          media: q, addListener() {}, removeListener() {},
          addEventListener() {}, removeEventListener() {},
        });
        if (opts.width) {
          Object.defineProperty(win, 'innerWidth', { value: opts.width, configurable: true });
        }
        win.localStorage.setItem('fct_token', 'test-token');
        win.localStorage.setItem('fct_user', JSON.stringify(user));
        win.confirm = () => true;
        // A canvas in jsdom has no 2d context, and the signature pad is the
        // only thing on this page that wants one.
        win.HTMLCanvasElement.prototype.getContext = () => ({
          scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, clearRect() {},
        });
        win.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,AAAA';
        win.fetch = (url, init) => {
          calls.push({ url: String(url), opts: init });
          if (opts.fail && opts.fail(String(url))) {
            return Promise.resolve({
              ok: false, status: 500, json: () => Promise.resolve({ error: 'Server error' }),
            });
          }
          // One document's read — the only one that carries the drawn marks.
          const detail = opts.detail && /[?&]documentId=/.test(String(url)) ? opts.detail(String(url)) : undefined;
          const body = detail !== undefined ? detail
            : String(url).includes('safety-signatures')
            ? (String(url).includes('scope=report') ? report : { signatures: [], statement: 'S' })
            : docs;
          return Promise.resolve({
            ok: true, status: 200, json: () => Promise.resolve(body),
          });
        };
      },
    });
    return { win: dom.window, doc: dom.window.document, calls };
  }

  const DOCS_CREW = {
    storageConfigured: true,
    permissions: { level: 'level1', canManage: false, canSign: true },
    documents: [
      { id: DOC1, title: 'Tailgate — Trenching', weekOf: '2026-09-14', filename: 'a.pdf',
        sizeBytes: 12345, uploadedBy: 'dsimmons', uploadedAt: '2026-09-14T12:00:00Z',
        archivedAt: null, signedByMe: false, mySignature: null },
      { id: DOC2, title: 'Tailgate — Heat Illness', weekOf: '2026-09-07', filename: 'b.pdf',
        sizeBytes: 999, uploadedBy: 'dsimmons', uploadedAt: '2026-09-07T12:00:00Z',
        archivedAt: null, signedByMe: true,
        mySignature: { fullName: 'Jesse Hauser', signedAt: '2026-09-08T13:05:00Z' } },
    ],
  };
  const DOCS_SUPER = {
    storageConfigured: true,
    permissions: { level: 'level3', canManage: true, canSign: true },
    documents: DOCS_CREW.documents.map(d => ({ ...d, signedCount: 2, expectedCount: 4, outstandingCount: 2 })),
  };
  const REPORT = {
    statement: 'I have read this document in full…',
    documents: [{
      document: { id: DOC1, title: 'Tailgate — Trenching', weekOf: '2026-09-14',
                  uploadedBy: 'dsimmons', uploadedAt: '2026-09-14T12:00:00Z', archivedAt: null },
      expectedCount: 4, signedCount: 2, outstandingCount: 2, percentSigned: 50,
      signed: [
        { userId: 2, username: 'jhauser', fullName: 'Jesse Hauser', signedAt: '2026-09-15T13:00:00Z' },
        { userId: 3, username: 'mreyes',  fullName: 'Marco Reyes',  signedAt: '2026-09-15T14:00:00Z' },
      ],
      outstanding: [
        { userId: 1, username: 'dsimmons', level: 'level3' },
        { userId: 4, username: 'twhite',   level: 'level1' },
      ],
    }],
  };

  const done = [];

  // A laborer's screen.
  {
    const { win, doc } = boot(
      { username: 'jhauser', divisionRoles: { safety: 'level1' }, isPlatformAdmin: false },
      DOCS_CREW, REPORT);
    done.push(new Promise(resolve => setTimeout(async () => {
      const panel = doc.getElementById('panelDocs').innerHTML;
      assert('a laborer is not offered the report tab',
        doc.getElementById('tabReport').style.display === 'none');
      assert('  nor the upload form', !/Post this week's form/.test(panel));
      assert('  and is told which documents still want a signature',
        /Signature needed/.test(panel) && /1 document waiting for your signature/.test(panel), panel.slice(0, 200));
      assert('  while the one they signed says when',
        /Signed/.test(panel) && /Sep 8, 2026/.test(panel));
      assert('  and the badge says what they are here as',
        doc.getElementById('levelBadge').textContent === 'Crew');

      // The cards are wired by delegation now rather than by an inline onclick,
      // so prove a tap still reaches the viewer — a silent no-op here would be
      // a page where nothing opens at all.
      {
        const card = doc.querySelector('[data-act="open"]');
        assert('a card carries its id as data, not as handler source',
          !!card && card.getAttribute('data-doc-id') === DOCS_CREW.documents[0].id,
          card && card.getAttribute('data-doc-id'));
        card.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        assert('  and tapping it opens the viewer',
          doc.getElementById('viewer').classList.contains('open'));
        win.closeViewer();
      }

      // The viewer is where signing happens, and the button stays dead until
      // both the box and the name are filled in — the page refusing before the
      // server has to.
      win.renderViewer(DOCS_CREW.documents[0], 'https://store.test/x.pdf?sig');
      const btn = doc.getElementById('signBtn');
      assert('the sign button starts disabled', btn.disabled === true);
      doc.getElementById('sigName').value = 'Jesse Hauser';
      win.updateSignButton();
      assert('  a name alone is not enough', btn.disabled === true);
      doc.getElementById('ackBox').checked = true;
      win.onAckChange();
      assert('  the box alone would not be either, but both together are',
        btn.disabled === false);
      assert('  and the sentence on screen is the one being agreed to',
        /read this document in full/.test(doc.getElementById('ackText').textContent));
      // A document already signed offers no second signature.
      win.renderViewer(DOCS_CREW.documents[1], 'https://store.test/y.pdf?sig');
      assert('a document already signed shows the record instead of the form',
        !doc.getElementById('signBtn') && /You signed this on/.test(doc.getElementById('vBody').innerHTML));

      // A slow open must not repaint a viewer the reader has moved on from.
      // The answer for document A landing after they closed it and opened B
      // painted A's PDF and A's sign panel under B's header — and
      // submitSignature posts state.viewing, so they would read one form and
      // sign another. For a legal acknowledgement that is the worst outcome
      // this page has.
      {
        const A = DOCS_CREW.documents[0];
        const B = { ...DOCS_CREW.documents[1], id: 'other', signedByMe: false, mySignature: null };
        // `state` is a top-level const, so it lives in the script's lexical
        // scope rather than on window. win.eval runs global code in the same
        // realm, which can see it; the page's functions are reachable directly
        // because function declarations DO land on the global object.
        win.eval(`state.docs = ${JSON.stringify([A, B])}`);

        let resolveA;
        const realFetch = win.fetch;
        win.fetch = (url, opts) => String(url).includes('action=open')
          ? new Promise(res => { resolveA = () => res({
              ok: true, status: 200, json: () => Promise.resolve({ url: 'https://store.test/A.pdf' }),
            }); })
          : realFetch(url, opts);

        const opening = win.openViewer(A.id);       // never answers yet
        win.closeViewer();                          // the reader backs out
        win.fetch = realFetch;
        await win.openViewer(B.id);                 // and opens another
        resolveA();                                 // A's answer finally lands
        await opening;
        await new Promise(r => setTimeout(r, 5));

        assert('a late answer does not repaint a viewer the reader moved on from',
          win.eval('state.viewing && state.viewing.id') === B.id,
          String(win.eval('state.viewing && state.viewing.id')));
        const frame = doc.getElementById('pdfFrame');
        assert('  so the PDF on screen is the one whose header is above it',
          !frame || !/A\.pdf/.test(frame.getAttribute('src') || ''),
          frame && frame.getAttribute('src'));
        win.eval(`state.docs = ${JSON.stringify(DOCS_CREW.documents)}`);
      }

      // An archived one the server will never accept used to render the whole
      // form — box, name, pad, enabled button — and answer the submit with
      // "Document not found" under the thing they had just read.
      win.renderViewer(
        { ...DOCS_CREW.documents[0], archivedAt: '2026-09-19T10:00:00Z' },
        'https://store.test/z.pdf?sig');
      assert('an archived document offers no signature it could not record',
        !doc.getElementById('signBtn') && !doc.getElementById('ackBox')
        && /has been archived/.test(doc.getElementById('vBody').innerHTML),
        doc.getElementById('vBody').innerHTML.slice(-260));
      assert('  but it is still readable, which is why it was kept',
        /pdf-frame/.test(doc.getElementById('vBody').innerHTML));
      resolve();
    }, 30)));
  }

  // A phone. This is the side of the page that matters most — the crew sign
  // on phones, outdoors, in gloves — and it is a genuinely different screen:
  // iOS Safari paints only the first page of a PDF in an iframe and Android
  // Chrome will not render one at all, so the document opens in the phone's
  // own viewer and the acknowledgement waits until it has been.
  {
    const { win, doc } = boot(
      { username: 'jhauser', divisionRoles: { safety: 'level1' }, isPlatformAdmin: false },
      DOCS_CREW, REPORT, { coarse: true, width: 390 });
    done.push(new Promise(resolve => setTimeout(() => {
      // openViewer sets state.viewing before it paints; renderViewer alone does
      // not, and the open-tracking listener is keyed on it.
      win.eval(`state.viewing = ${JSON.stringify(DOCS_CREW.documents[0])}`);
      win.renderViewer(DOCS_CREW.documents[0], 'https://store.test/x.pdf?sig');
      const body = doc.getElementById('vBody');

      assert('on a phone the PDF is not drawn into the page at all',
        !doc.getElementById('pdfFrame'),
        'a frame that shows page 1 of 4, or nothing, is worse than no frame');
      const open = body.querySelector('[data-act="opened"]');
      assert('  it is opened in the phone\'s own viewer instead',
        !!open && open.getAttribute('target') === '_blank'
        && open.getAttribute('href') === 'https://store.test/x.pdf?sig',
        open && open.outerHTML.slice(0, 120));
      assert('  as the primary action on the screen, not a hyperlink',
        !!open && /btn-primary/.test(open.className), open && open.className);
      assert('  and the link is not leaked to a new browsing context',
        /rel="noopener"/.test(body.innerHTML));

      // The page cannot know they read it. It can refuse to record that they
      // did when it never showed them anything.
      doc.getElementById('sigName').value = 'Jesse Hauser';
      doc.getElementById('ackBox').checked = true;
      win.onAckChange();
      assert('the box and the name are not enough on their own here',
        doc.getElementById('signBtn').disabled === true,
        'nothing has been put in front of them yet');
      assert('  and the page says what is missing',
        /Open the form above/.test(doc.getElementById('signMsg').textContent),
        doc.getElementById('signMsg').textContent);

      open.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
      assert('opening the form is what releases the signature',
        doc.getElementById('signBtn').disabled === false);

      win.closeViewer();
      resolve();
    }, 30)));
  }

  // The same screen on a desktop keeps the inline frame, which renders there.
  {
    const { win, doc } = boot(
      { username: 'jhauser', divisionRoles: { safety: 'level1' }, isPlatformAdmin: false },
      DOCS_CREW, REPORT, { coarse: false, width: 1280 });
    done.push(new Promise(resolve => setTimeout(() => {
      win.renderViewer(DOCS_CREW.documents[0], 'https://store.test/x.pdf?sig');
      assert('on a desktop the document is still shown in the page',
        !!doc.getElementById('pdfFrame'));
      doc.getElementById('sigName').value = 'Jesse Hauser';
      doc.getElementById('ackBox').checked = true;
      win.onAckChange();
      assert('  and nothing extra is asked of them, because they can see it',
        doc.getElementById('signBtn').disabled === false);
      resolve();
    }, 30)));
  }

  // A supervisor's screen.
  {
    const { win, doc, calls } = boot(
      { username: 'dsimmons', divisionRoles: { safety: 'level3' }, isPlatformAdmin: false },
      DOCS_SUPER, REPORT);
    done.push(new Promise(resolve => setTimeout(async () => {
      assert('a supervisor gets the report tab', doc.getElementById('tabReport').style.display !== 'none');
      const panel = doc.getElementById('panelDocs').innerHTML;
      assert('  and the upload form', /Post this week's form/.test(panel) && /id="upFile"/.test(panel));
      {
        // Matching \d{4}-\d{2}-\d{2} accepted every calendar date, so it proved
        // a date was prefilled and not the one property its label names — the
        // property this whole division files on.
        const m = /id="upWeek" type="date" value="(\d{4}-\d{2}-\d{2})"/.exec(panel);
        assert('  with the week pre-filled to a Monday',
          !!m && safetyLib.mondayOf(m[1]) === m[1], m ? m[1] : 'no date prefilled');
      }
      assert('  and the counts on each card', /2 \/ 4 signed/.test(panel), panel.slice(0, 300));

      // Archive sits INSIDE the card. Under delegation it has to win over the
      // card's own open handler, which the old inline version did with
      // stopPropagation — otherwise archiving also opens the PDF.
      {
        const before = calls.length;
        const btn = doc.querySelector('[data-act="archive"]');
        assert('the archive button carries its own action', !!btn);
        btn.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        await new Promise(r => setTimeout(r, 10));
        const fired = calls.slice(before).map(c => c.url);
        assert('  clicking it archives rather than opening the document',
          fired.some(u => /safety-documents\?id=/.test(u)) && !fired.some(u => /action=open/.test(u)),
          fired.join(' | '));
        assert('  and the viewer stays shut',
          !doc.getElementById('viewer').classList.contains('open'));
      }

      win.switchTab('report');
      await new Promise(r => setTimeout(r, 20));
      const rep = doc.getElementById('panelReport').innerHTML;
      assert('the report groups by document, titled',
        /Tailgate — Trenching/.test(rep) && /rep-group/.test(rep));
      assert('  showing how far along each one is', /2 \/ 4/.test(rep));
      assert('  and saying plainly that something is outstanding',
        /still short of signatures/.test(rep));

      // Collapsed until asked: a supervisor scanning the weeks wants the
      // headline, and the names when they pick one.
      assert('a group starts collapsed', !/rep-group open/.test(rep));
      win.toggleGroup(DOC1);
      const open = doc.getElementById('panelReport').innerHTML;
      assert('  and expanding it names who signed, with the time',
        /Jesse Hauser/.test(open) && /jhauser/.test(open) && /Sep 15, 2026/.test(open));
      assert('  and who still has to', /Still to sign \(2\)/.test(open) && /twhite/.test(open));

      // The export is the whole picture, not a list of who is in trouble.
      let csv = null;
      win.Blob = function (parts) { csv = String(parts[0]); };
      win.URL.createObjectURL = () => 'blob:x';
      win.URL.revokeObjectURL = () => {};
      win.exportReportCsv();
      assert('the CSV carries the signers', csv && /Jesse Hauser/.test(csv) && /Signed/.test(csv), String(csv));
      assert('  and the ones who have not signed', csv && /twhite,,Not signed/.test(csv), String(csv));
      resolve();
    }, 30)));
  }

  // ── Print / PDF ────────────────────────────────────────────────────────
  // The sheet the safety supervisor uploads to ISNetworld. It has to carry the
  // drawn marks, which the report deliberately does not, so it is built from a
  // fresh read of each document — and it prints who signed and then, in a
  // section of its own, who has not.
  {
    assert('the page loads the branding its printout is written through',
      page.includes(brandingTag));

    const STATEMENT = safetyLib.SIGNATURE_STATEMENT;
    // A real 1x1 PNG, so it passes the same shape check the server applies.
    const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const DOC3 = '33333333-3333-4333-8333-333333333333';
    const docMeta = (id, title, weekOf) => ({
      id, title, weekOf, filename: 'form.pdf',
      uploadedBy: 'dsimmons', uploadedAt: weekOf + 'T12:00:00Z', archivedAt: null,
    });
    const JESSE = { userId: 2, username: 'jhauser', fullName: 'Jesse Hauser', signedAt: '2026-09-15T13:00:00.000Z',
                    statement: STATEMENT, hasDrawnSignature: true,  onRoster: true };
    const MARCO = { userId: 3, username: 'mreyes',  fullName: 'Marco Reyes',  signedAt: '2026-09-15T14:00:00.000Z',
                    statement: STATEMENT, hasDrawnSignature: false, onRoster: true };
    const TOM   = { userId: 4, username: 'twhite',  fullName: 'Tom White',    signedAt: '2026-09-08T12:00:00.000Z',
                    statement: STATEMENT, hasDrawnSignature: true,  onRoster: true };
    const grp = (doc, signed, outstanding) => ({
      document: doc, expectedCount: 4, signedCount: signed.length, outstandingCount: outstanding.length,
      percentSigned: Math.round((signed.length / 4) * 100), signed,
      outstanding: outstanding.map((u, i) => ({ userId: 50 + i, username: u, level: 'level1' })),
    });
    const D1 = docMeta(DOC1, 'Tailgate — Trenching',    '2026-09-14');
    const D2 = docMeta(DOC2, 'Tailgate — Heat Illness', '2026-09-07');
    const D3 = docMeta(DOC3, 'Tailgate — Silica',       '2026-08-31');
    // What the report hands out: no marks, only whether one was drawn.
    const REPORT_P = { statement: STATEMENT, documents: [
      grp(D1, [JESSE, MARCO], ['dsimmons', 'twhite']),
      grp(D2, [TOM],          ['dsimmons', 'jhauser', 'mreyes']),
      grp(D3, [],             ['dsimmons', 'jhauser', 'mreyes', 'twhite']),
    ] };
    // What one document's own read hands out: the same rows, marks included.
    const DETAIL_P = {
      [DOC1]: grp(D1, [{ ...JESSE, signatureImage: PNG }, MARCO], ['dsimmons', 'twhite']),
      [DOC2]: grp(D2, [{ ...TOM, signatureImage: PNG }],          ['dsimmons', 'jhauser', 'mreyes']),
      [DOC3]: grp(D3, [],                                         ['dsimmons', 'jhauser', 'mreyes', 'twhite']),
    };
    const detailFrom = table => url => {
      const id = decodeURIComponent(/[?&]documentId=([^&]+)/.exec(url)[1]);
      return { documents: table[id] ? [table[id]] : [], statement: STATEMENT };
    };
    const SUPERVISOR = {
      username: 'dsimmons', companyName: 'Force Corp',
      divisionRoles: { safety: 'level3' }, isPlatformAdmin: false,
    };
    const settle = (ms = 20) => new Promise(r => setTimeout(r, ms));
    const detailReads = calls => calls
      .filter(c => /safety-signatures\?documentId=/.test(c.url))
      .map(c => decodeURIComponent(/documentId=([^&]+)/.exec(c.url)[1]));
    const titleOf = html => (/<title>([^<]*)<\/title>/.exec(html) || [])[1];

    // A stand-in for the pop-up that records what is written into it.
    function popupsOn(win) {
      const opened = [];
      win.open = () => {
        const p = {
          closed: false, writes: [],
          get html() { return this.writes.join(''); },
          document: {
            open() { p.writes = []; },
            write(...chunks) { p.writes.push(chunks.join('')); },
            close() {},
            getElementById: () => null,
          },
          focus() {}, print() {}, close() { p.closed = true; },
        };
        opened.push(p);
        return p;
      };
      return opened;
    }

    // One document's sheet.
    {
      const { win, doc, calls } = boot(SUPERVISOR, DOCS_SUPER, REPORT_P, { detail: detailFrom(DETAIL_P) });
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('report');
        await settle();
        const popups = popupsOn(win);

        assert('the report offers a print of everything it lists',
          !!doc.querySelector('button[onclick="printReport()"]'));
        const btn = doc.querySelector(`[data-act="print"][data-doc-id="${DOC1}"]`);
        assert('  and each document carries a Print / PDF of its own', !!btn);

        const before = calls.length;
        btn.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        await settle();
        assert('printing a document does not also expand it',
          win.eval(`state.reportOpen.has(${JSON.stringify(DOC1)})`) === false);
        assert('  it opens one print window', popups.length === 1, String(popups.length));
        assert('  filled from a FRESH read of that document, which is where the marks are',
          detailReads(calls.slice(before)).join() === DOC1, detailReads(calls.slice(before)).join());

        const html = popups[0] ? popups[0].html : '';
        assert('the sheet is a whole document, titled for the file it will be saved as',
          /^<!DOCTYPE html>/i.test(html.trim())
          && titleOf(html) === 'Tailgate — Trenching — sign-off sheet — week of 2026-09-14', titleOf(html));
        assert('  written through dwWrite, so it carries the DataWatch band', /data-dw-brand/.test(html));
        assert('  under the company\'s own name', />Force Corp</.test(html));
        assert('  naming the document and its week',
          /<h1>Tailgate — Trenching<\/h1>/.test(html) && /Week of Sep 14, 2026/.test(html));
        assert('  and the sentence each of them agreed to', html.includes(STATEMENT));
        assert('every signer is on it, by typed name and by login',
          /Jesse Hauser/.test(html) && /jhauser/.test(html) && /Marco Reyes/.test(html) && /mreyes/.test(html));
        assert('  with the mark they drew', html.includes(`src="${PNG}"`));
        assert('  and a signer who drew nothing is said so, rather than left blank',
          /Signed by typed name — no mark drawn/.test(html));
        {
          const table = (/<table>[\s\S]*?<\/table>/.exec(html) || [''])[0];
          const names = [...((/<ul class="names">([\s\S]*?)<\/ul>/.exec(html) || [])[1] || '')
            .matchAll(/<li>([^<]*)<\/li>/g)].map(m => m[1]);
          assert('who has NOT signed is on the sheet too, in a section of its own',
            /<h2 class="sec">Not signed \(2\)/.test(html) && names.join() === 'dsimmons,twhite',
            names.join());
          assert('  kept apart from the signers rather than mixed into their table',
            !/twhite|dsimmons/.test(table) && !names.includes('jhauser') && !names.includes('mreyes'));
          assert('  headed by its count, as the signers are by theirs',
            /<h2 class="sec">Signed \(2\)<\/h2>/.test(html)
            && /<span class="k">Signatures<\/span><span class="v">2<\/span>/.test(html)
            && /<span class="k">Not signed<\/span><span class="v">2<\/span>/.test(html));
          assert('  and saying whose list it is and when it was taken',
            /on the Safety Center roster who had not signed this document when it was printed/.test(html));
          assert('the agreed sentence is claimed for the signers, not for everyone listed below it',
            /Each signer below signed to confirm/.test(html) && !/Each person below/.test(html));
        }
        assert('the print dialog opens once the sheet has loaded',
          /window\.onload = function \(\) \{ window\.print\(\); \};/.test(html));
        assert('  with a button to open it again that stays off the paper',
          /class="bar no-print"/.test(html) && /\.no-print \{ display: none !important; \}/.test(html));
        resolve();
      }, 30)));
    }

    // One person's acknowledgement.
    {
      const { win, doc } = boot(SUPERVISOR, DOCS_SUPER, REPORT_P, { detail: detailFrom(DETAIL_P) });
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('report');
        await settle();
        win.toggleGroup(DOC1);
        await settle();
        const popups = popupsOn(win);
        const one = doc.querySelector('[data-act="print-sig"][data-username="jhauser"]');
        assert('each signature carries a Print / PDF of its own',
          !!one && one.getAttribute('data-doc-id') === DOC1
          && one.getAttribute('data-signed-at') === JESSE.signedAt);
        one.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        await settle();
        const html = popups[0] ? popups[0].html : '';
        assert('  which prints that one person\'s acknowledgement',
          /Safety acknowledgement record/.test(html) && /<h1>Jesse Hauser<\/h1>/.test(html)
          && html.includes(`src="${PNG}"`) && html.includes(STATEMENT));
        assert('  and nobody else\'s', !/Marco Reyes/.test(html));
        assert('  saved under their name and the document',
          titleOf(html) === 'Jesse Hauser — Tailgate — Trenching — signed 2026-09-15', titleOf(html));
        assert('  without collapsing the group it was pressed in',
          win.eval(`state.reportOpen.has(${JSON.stringify(DOC1)})`) === true);
        resolve();
      }, 30)));
    }

    // Whatever is in a name or a title is printed as text. The pop-up shares
    // this origin, so markup in it would run with the supervisor's session.
    {
      const nasty = { ...JESSE, fullName: 'Jesse <img src=x onerror=alert(1)> Hauser' };
      const odd   = { ...MARCO, hasDrawnSignature: true };
      const title = { ...D1, title: 'Trench <script>alert(1)</script>' };
      const login = 'rook<img src=y onerror=alert(2)>';
      const table = { [DOC1]: grp(title, [{ ...nasty, signatureImage: PNG }, { ...odd, signatureImage: 'javascript:alert(1)' }], [login]) };
      const report = { statement: STATEMENT, documents: [grp(D1, [nasty, odd], [])] };
      const { win } = boot(SUPERVISOR, DOCS_SUPER, report, { detail: detailFrom(table) });
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('report');
        await settle();
        const popups = popupsOn(win);
        win.printDocument(DOC1);
        await settle();
        const html = popups[0] ? popups[0].html : '';
        assert('a name on the sheet is text, never markup',
          html.includes('Jesse &lt;img src=x onerror=alert(1)&gt; Hauser') && !/<img src=x/.test(html));
        assert('  and so is a title', html.includes('Trench &lt;script&gt;') && !/<script>alert\(1\)/.test(html));
        assert('  and so is a login on the not-signed list',
          html.includes('<li>rook&lt;img src=y onerror=alert(2)&gt;</li>') && !/<img src=y/.test(html));
        assert('only a PNG mark ever reaches an src',
          !/javascript:alert/.test(html) && /Drawn signature on file — could not be shown here/.test(html));
        resolve();
      }, 30)));
    }

    // Signers who agreed to different wording.
    {
      const { win } = boot(SUPERVISOR, DOCS_SUPER, REPORT_P, { detail: detailFrom(DETAIL_P) });
      done.push(new Promise(resolve => setTimeout(() => {
        const OLD = 'I have read and understood this form.';
        const info = { at: '2026-09-20T12:00:00Z', by: 'dsimmons', company: 'Force Corp' };
        const html = win.sheetHTML(grp(D1, [JESSE, { ...MARCO, statement: OLD }], []), info);
        assert('signers who agreed to different wording see each wording, numbered',
          html.includes(STATEMENT) && html.includes(OLD) && /<ol>/.test(html));
        assert('  with the number beside each name',
          /Jesse Hauser<\/b><sup>1<\/sup>/.test(html) && /Marco Reyes<\/b><sup>2<\/sup>/.test(html));
        const same = win.sheetHTML(grp(D1, [JESSE, MARCO], []), info);
        assert('  while one wording is stated once, unnumbered', !/<sup>/.test(same) && !/<ol>/.test(same));
        resolve();
      }, 30)));
    }

    // An empty not-signed list is said in words. On a sheet that goes to an
    // auditor "nobody is outstanding" is a finding, and a blank would read as
    // a section that failed to print.
    {
      const { win } = boot(SUPERVISOR, DOCS_SUPER, REPORT_P, { detail: detailFrom(DETAIL_P) });
      done.push(new Promise(resolve => setTimeout(() => {
        const info = { at: '2026-09-20T12:00:00Z', by: 'dsimmons', company: 'Force Corp' };
        const all = win.sheetHTML(grp(D1, [JESSE, MARCO, TOM], []), info);
        assert('a sheet everybody has signed says so under Not signed',
          /<h2 class="sec">Not signed \(0\)/.test(all)
          && /everyone on the Safety Center roster has signed this document/.test(all)
          && !/<ul class="names">/.test(all));
        const none = win.sheetHTML({ ...grp(D1, [JESSE], []), expectedCount: 0 }, info);
        assert('  while with nobody on the roster it does not claim that everyone has',
          /Nobody is on the Safety Center roster to sign this document/.test(none)
          && !/everyone on the Safety Center roster has signed/.test(none));
        resolve();
      }, 30)));
    }

    // Print all.
    {
      const { win, doc, calls } = boot(SUPERVISOR, DOCS_SUPER, REPORT_P, { detail: detailFrom(DETAIL_P) });
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('report');
        await settle();
        const popups = popupsOn(win);
        const before = calls.length;
        doc.querySelector('button[onclick="printReport()"]').click();
        await settle(40);
        const html = popups[0] ? popups[0].html : '';
        const reads = detailReads(calls.slice(before));
        assert('Print all reads every document afresh',
          reads.slice().sort().join() === [DOC1, DOC2, DOC3].sort().join(), reads.join());
        assert('  the one nobody has signed included, since the whole roster still owes it',
          reads.includes(DOC3) && !/not included/.test(html));
        {
          const contents = (/<section class="sheet">[\s\S]*?<\/section>/.exec(html) || [''])[0];
          const rows = [...contents.matchAll(
            /<td>([^<]*)<\/td>\s*<td class="num">(\d+)<\/td>\s*<td class="num">(\d+)<\/td>/g)]
            .map(m => `${m[1]} ${m[2]}/${m[3]}`);
          assert('  behind a contents page counting who signed each one and who has not',
            /Safety sign-off report/.test(contents) && /<th class="num">Not signed<\/th>/.test(contents)
            && rows.join(' | ') === 'Tailgate — Silica 0/4 | Tailgate — Heat Illness 1/3 | Tailgate — Trenching 2/2',
            rows.join(' | '));
        }
        const h1s = [...html.matchAll(/<h1>([^<]*)<\/h1>/g)].map(m => m[1]);
        assert('  then a sheet for each, oldest week first',
          h1s.join(' | ') === 'Weeks of Aug 31, 2026 – Sep 14, 2026 | Tailgate — Silica | Tailgate — Heat Illness | Tailgate — Trenching',
          h1s.join(' | '));
        assert('  carrying every signature in the range',
          /Jesse Hauser/.test(html) && /Marco Reyes/.test(html) && /Tom White/.test(html));
        assert('  and on each sheet, the names still owed',
          ['Not signed (4)', 'Not signed (3)', 'Not signed (2)'].every(t => html.includes(`<h2 class="sec">${t}`)));
        assert('  saved under the range it covers',
          titleOf(html) === 'Safety sign-offs — 2026-08-31 to 2026-09-14', titleOf(html));
        resolve();
      }, 30)));
    }

    // A year of weekly forms is a year of small reads, a few at a time — never
    // every document's marks in flight at once.
    {
      const many = [];
      const table = {};
      for (let i = 0; i < 9; i++) {
        const id = `4444444${i}-4444-4444-8444-444444444444`;
        const d = docMeta(id, `Week ${i + 1}`, `2026-0${i < 8 ? 7 : 8}-${String(1 + (i % 8) * 3).padStart(2, '0')}`);
        many.push(grp(d, [TOM], []));
        table[id] = grp(d, [{ ...TOM, signatureImage: PNG }], []);
      }
      const { win } = boot(SUPERVISOR, DOCS_SUPER, { statement: STATEMENT, documents: many }, { detail: detailFrom(table) });
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('report');
        await settle();
        const popups = popupsOn(win);
        let inFlight = 0, peak = 0, total = 0;
        const realFetch = win.fetch;
        win.fetch = (url, init) => {
          if (!/documentId=/.test(String(url))) return realFetch(url, init);
          inFlight++; total++; peak = Math.max(peak, inFlight);
          return new Promise(r => setTimeout(r, 5)).then(() => { inFlight--; return realFetch(url, init); });
        };
        win.printReport();
        await settle(120);
        assert('Print all reads at most four documents at once', peak > 1 && peak <= 4, `peak ${peak}`);
        assert('  and still reads every one of them', total === 9, String(total));
        assert('  into one printout', popups.length === 1
          && (popups[0].html.match(/<section class="sheet">/g) || []).length === 10);
        win.fetch = realFetch;
        resolve();
      }, 30)));
    }

    // The ways it can go wrong, each of which must say so.
    {
      const { win, doc, calls } = boot(SUPERVISOR, DOCS_SUPER, REPORT_P, {
        detail: detailFrom(DETAIL_P), fail: url => url.includes('documentId=' + DOC2),
      });
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('report');
        await settle();
        const toastText = () => doc.getElementById('toast').textContent;

        win.open = () => null;
        const before = calls.length;
        win.printDocument(DOC1);
        await settle();
        assert('a blocked pop-up says so, rather than doing nothing',
          /blocked the print window/.test(toastText()), toastText());
        assert('  and reads nothing it has nowhere to put', detailReads(calls.slice(before)).length === 0);

        const popups = popupsOn(win);
        win.printDocument(DOC2);
        await settle();
        assert('a failed read closes the window rather than printing an empty sheet',
          popups.length === 1 && popups[0].closed && !/class="sheet"/.test(popups[0].html));
        assert('  and says what went wrong', /Could not build the printout/.test(toastText()), toastText());

        win.printReport();
        await settle(40);
        assert('Print all never prints a report with a document silently missing from it',
          popups.length === 2 && popups[1].closed && !/class="sheet"/.test(popups[1].html));
        resolve();
      }, 30)));
    }

    // A document nobody has signed yet still prints: who owes it is then the
    // whole of what there is to know about it.
    {
      const { win, calls } = boot(SUPERVISOR, DOCS_SUPER, REPORT_P, { detail: detailFrom(DETAIL_P) });
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('report');
        await settle();
        const popups = popupsOn(win);
        const before = calls.length;
        win.printDocument(DOC3);
        await settle();
        const html  = popups[0] ? popups[0].html : '';
        const names = [...((/<ul class="names">([\s\S]*?)<\/ul>/.exec(html) || [])[1] || '')
          .matchAll(/<li>([^<]*)<\/li>/g)].map(m => m[1]);
        assert('a document nobody has signed still prints, from a fresh read',
          popups.length === 1 && detailReads(calls.slice(before)).join() === DOC3,
          `${popups.length} window(s), read ${detailReads(calls.slice(before)).join()}`);
        assert('  saying nobody has signed it, rather than drawing an empty table of signers',
          /<h2 class="sec">Signed \(0\)<\/h2>/.test(html)
          && /Nobody has signed this document\./.test(html) && !/<table>/.test(html));
        assert('  then listing the whole roster as not signed',
          /<h2 class="sec">Not signed \(4\)/.test(html) && names.join() === 'dsimmons,jhauser,mreyes,twhite',
          names.join());
        assert('  and claiming nobody agreed to the statement', !html.includes(STATEMENT));
        resolve();
      }, 30)));
    }

    // With nobody on the roster, a document nobody has signed has nothing on
    // either side of its sheet — the one case still left with nothing to print.
    {
      const bare   = (d, signed) => ({ ...grp(d, signed, []), expectedCount: 0 });
      const report = { statement: STATEMENT, documents: [bare(D1, [JESSE]), bare(D2, [TOM]), bare(D3, [])] };
      const table  = { [DOC1]: bare(D1, [JESSE]), [DOC2]: bare(D2, [TOM]), [DOC3]: bare(D3, []) };
      const { win, doc, calls } = boot(SUPERVISOR, DOCS_SUPER, report, { detail: detailFrom(table) });
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('report');
        await settle();
        const toastEl = doc.getElementById('toast');
        const popups  = popupsOn(win);

        toastEl.textContent = '';
        win.printDocument(DOC3);
        await settle();
        assert('a document with nobody on either side opens no window', popups.length === 0, String(popups.length));
        assert('  and says why', /nothing to print/.test(toastEl.textContent), toastEl.textContent);

        const before = calls.length;
        win.printReport();
        await settle(40);
        const html = popups[0] ? popups[0].html : '';
        assert('Print all leaves such a document out',
          popups.length === 1 && !detailReads(calls.slice(before)).includes(DOC3) && !/Tailgate — Silica/.test(html),
          detailReads(calls.slice(before)).join());
        assert('  and its contents page says so',
          /1 document in this range\s+has no signatures and nobody on the roster to sign it,\s+so it is not included/.test(html),
          (/<p class="none">[\s\S]*?<\/p>/.exec(html) || ['no note'])[0]);

        win.eval('state.report = state.report.filter(g => !g.signed.length)');
        toastEl.textContent = '';
        win.printReport();
        await settle(40);
        assert('a range with nothing on either side opens no window', popups.length === 1, String(popups.length));
        assert('  and says why', /nothing to print/.test(toastEl.textContent), toastEl.textContent);
        resolve();
      }, 30)));
    }
  }

  // ── Sign rate ──────────────────────────────────────────────────────────
  // The sign-off report turned on its side: a person a row, a form a column,
  // green or red where they meet. It is built in the page from the report's
  // own read, and most of what is worth pinning is that the two cannot
  // disagree about a count — plus the two rules that decide what counts at
  // all: an archived form that was signed is in, one archived before anyone
  // signed it is out.
  //
  // Run once everything above has settled, not alongside it. "Print all reads
  // at most four documents at once" counts reads inside a fixed window, and a
  // dozen more pages booting and drawing grids in that window starved it of a
  // read every time. Nothing below waits on the clock that way: every stubbed
  // read answers in microtasks, ahead of any timer.
  function signRateTests() {
    const done = [];
    const STATEMENT = safetyLib.SIGNATURE_STATEMENT;
    const SUPERVISOR = {
      username: 'dsimmons', companyName: 'Force Corp',
      divisionRoles: { safety: 'level3' }, isPlatformAdmin: false,
    };
    const settle = (ms = 20) => new Promise(r => setTimeout(r, ms));
    const DOC3 = '33333333-3333-4333-8333-333333333333';
    const DOC4 = '44444444-4444-4444-8444-444444444444';
    const meta = (id, title, weekOf, archivedAt = null) => ({
      id, title, weekOf, filename: 'form.pdf', uploadedBy: 'dsimmons',
      uploadedAt: weekOf + 'T12:00:00Z', archivedAt,
    });
    // The roster in its own order — by login, as requiredSigners reads it.
    const ROSTER = [
      { userId: 1, username: 'dsimmons', level: 'level3' },
      { userId: 2, username: 'jhauser',  level: 'level1' },
      { userId: 3, username: 'mreyes',   level: 'level1' },
      { userId: 4, username: 'twhite',   level: 'level1' },
    ];
    const sig = (userId, fullName, signedAt) => ({
      userId, username: (ROSTER.find(r => r.userId === userId) || {}).username || 'gone',
      fullName, signedAt, statement: STATEMENT, hasDrawnSignature: false, onRoster: true,
    });
    // Shaped the way api/safety-signatures.js answers: signedCount counts only
    // roster members, and outstanding is the roster minus who signed.
    const grp = (doc, signed) => {
      const by = new Set(signed.map(s => s.userId));
      const covered = signed.filter(s => ROSTER.some(r => r.userId === s.userId)).length;
      return {
        document: doc, expectedCount: ROSTER.length, signedCount: covered,
        outstandingCount: ROSTER.length - covered, percentSigned: Math.round(covered / ROSTER.length * 100),
        signed, outstanding: ROSTER.filter(r => !by.has(r.userId)).map(r => ({ ...r })),
      };
    };
    // Newest first, the order the server sends.
    const RATE = { statement: STATEMENT, roster: ROSTER, documents: [
      grp(meta(DOC1, 'Tailgate — Trenching', '2026-09-14'),
        [sig(2, 'Jesse Hauser', '2026-09-15T13:00:00.000Z'), sig(3, 'Marco Reyes', '2026-09-15T14:00:00.000Z')]),
      // Archived once it was signed: a week closed out, and counted.
      grp(meta(DOC2, 'Tailgate — Heat Illness', '2026-09-07', '2026-09-12T10:00:00Z'),
        [sig(1, 'Dan Simmons', '2026-09-08T11:00:00.000Z'), sig(2, 'J. Hauser', '2026-09-08T13:00:00.000Z')]),
      // Archived before anybody signed it: taken down, never counted.
      grp(meta(DOC3, 'Posted in error', '2026-09-07', '2026-09-07T15:00:00Z'), []),
      // Signed by one person on the roster and by a login since removed, whose
      // row has no user id left to match anybody on today's roster.
      grp(meta(DOC4, 'Tailgate — Silica', '2026-08-31'),
        [sig(2, 'Jesse Hauser', '2026-09-01T09:00:00.000Z'),
         { ...sig(9, 'Gone Person', '2026-09-01T10:00:00.000Z'), userId: null, username: 'gone', onRoster: false }]),
    ] };
    // What that works out to:
    //   columns   Silica (Aug 31), Heat Illness (Sep 7), Trenching (Sep 14)
    //   dsimmons  no  yes no   1/3  33%
    //   jhauser   yes yes yes  3/3 100%
    //   mreyes    no  no  yes  1/3  33%
    //   twhite    no  no  no   0/3   0%
    //   per form  1/4 2/4 2/4  → 25% 50% 50%;  overall 5 of 12 → 42%

    const rowOf  = (doc, login) => [...doc.querySelectorAll('.rate-grid tbody tr')]
      .find(tr => (tr.querySelector('.emp .u') || {}).textContent === login);
    const marks  = tr => [...tr.querySelectorAll('td.c .sq')].map(s => (s.classList.contains('yes') ? 'Y' : 'N')).join('');
    const logins = doc => [...doc.querySelectorAll('.rate-grid tbody .emp .u')].map(e => e.textContent);
    const titleOf = html => (/<title>([^<]*)<\/title>/.exec(html) || [])[1];

    function popupsOn(win) {
      const opened = [];
      win.open = () => {
        const p = {
          closed: false, writes: [],
          get html() { return this.writes.join(''); },
          document: {
            open() { p.writes = []; }, write(...chunks) { p.writes.push(chunks.join('')); },
            close() {}, getElementById: () => null,
          },
          focus() {}, print() {}, close() { p.closed = true; },
        };
        opened.push(p);
        return p;
      };
      return opened;
    }

    // What the download hands the browser: the Blob's bytes and the anchor's
    // file name, caught before jsdom tries to navigate to a blob: URL.
    function downloadsOn(win) {
      const got = [];
      win.Blob = function (parts, opts) {
        this.parts = parts; this.type = opts && opts.type;
        got.push(this);
      };
      win.URL.createObjectURL = () => 'blob:test';
      win.URL.revokeObjectURL = () => {};
      win.HTMLAnchorElement.prototype.click = function () { got.name = this.download; };
      return got;
    }
    const bytesOf = blob => Buffer.concat(blob.parts.map(p => Buffer.from(Array.from(p))));

    // A stored zip read back the way a spreadsheet reader would: each entry
    // by its local header, its CRC checked against its bytes.
    const CRC = (() => {
      const t = [];
      for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        t.push(c >>> 0);
      }
      return t;
    })();
    const crc32 = buf => {
      let c = 0xFFFFFFFF;
      for (const b of buf) c = CRC[(c ^ b) & 0xFF] ^ (c >>> 8);
      return (c ^ 0xFFFFFFFF) >>> 0;
    };
    function unzip(buf) {
      const files = {};
      let off = 0;
      while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
        const size = buf.readUInt32LE(off + 18), nameLen = buf.readUInt16LE(off + 26), extra = buf.readUInt16LE(off + 28);
        const name = buf.slice(off + 30, off + 30 + nameLen).toString('utf8');
        const data = buf.slice(off + 30 + nameLen + extra, off + 30 + nameLen + extra + size);
        files[name] = { data, text: data.toString('utf8'), crcOk: crc32(data) === buf.readUInt32LE(off + 14) };
        off += 30 + nameLen + extra + size;
      }
      const eocd = buf.length - 22;
      files.__entries = buf.readUInt32LE(eocd) === 0x06054b50 ? buf.readUInt16LE(eocd + 10) : -1;
      return files;
    }
    const wellFormed = xml => {
      const d = new (new JSDOM('').window.DOMParser)().parseFromString(xml, 'application/xml');
      return d.getElementsByTagName('parsererror').length === 0;
    };
    // The cells of one sheet row as { ref: { s, v, f, t } }.
    function cellsOf(sheetXml, r) {
      const row = (new RegExp(`<row r="${r}"[^>]*>([\\s\\S]*?)</row>`).exec(sheetXml) || [])[1] || '';
      const out = {};
      for (const m of row.matchAll(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = m[2], body = m[3] || '';
        out[m[1].replace(/\d+$/, '')] = {
          s: (/ s="(\d+)"/.exec(attrs) || [])[1],
          t: (/ t="(\w+)"/.exec(attrs) || [])[1],
          f: ((/<f>([\s\S]*?)<\/f>/.exec(body) || [])[1] || '').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&'),
          v: ((/<v>([\s\S]*?)<\/v>/.exec(body) || /<t[^>]*>([\s\S]*?)<\/t>/.exec(body) || [])[1] || '')
            .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&'),
        };
      }
      return out;
    }

    // Who sees it.
    {
      const crew = boot({ username: 'jhauser', divisionRoles: { safety: 'level1' }, isPlatformAdmin: false }, DOCS_CREW, RATE);
      const sup  = boot(SUPERVISOR, DOCS_SUPER, RATE);
      done.push(new Promise(resolve => setTimeout(() => {
        assert('a laborer is not offered the sign rate tab',
          crew.doc.getElementById('tabRate').style.display === 'none');
        assert('  a supervisor is', sup.doc.getElementById('tabRate').style.display !== 'none');
        crew.win.switchTab('rate');
        assert('  and a laborer who reaches the panel anyway is told whose it is',
          /for safety supervisors/.test(crew.doc.getElementById('panelRate').textContent));
        resolve();
      }, 30)));
    }

    // The grid itself.
    {
      const { win, doc, calls } = boot(SUPERVISOR, DOCS_SUPER, RATE);
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('rate');
        await settle();
        const reads = calls.map(c => c.url).filter(u => /safety-signatures/.test(u));
        assert('the sign rate reads the sign-off report, archived forms included',
          reads.some(u => /scope=report/.test(u) && /include=archived/.test(u)), reads.join(' | '));
        assert('  and opens on the tab it was asked for',
          doc.getElementById('tabRate').classList.contains('active')
          && doc.getElementById('panelRate').classList.contains('active')
          && !doc.getElementById('panelReport').classList.contains('active'));

        const heads = [...doc.querySelectorAll('.rate-grid thead th.doc')]
          .map(th => th.querySelector('.dt').textContent + ' ' + th.querySelector('.dw').textContent);
        assert('a column per form, oldest week first, each headed by its title and week',
          heads.join(' | ') === 'Tailgate — Silica Week of Aug 31, 2026 | Tailgate — Heat Illness Week of Sep 7, 2026 | Tailgate — Trenching Week of Sep 14, 2026',
          heads.join(' | '));
        assert('  the form archived once signed among them, and the one archived unsigned left out',
          heads.some(h => /Heat Illness/.test(h)) && !heads.some(h => /Posted in error/.test(h)));
        assert('a row per person on the roster, by login',
          logins(doc).join() === 'dsimmons,jhauser,mreyes,twhite', logins(doc).join());
        assert('  and nobody else — not the removed login that signed a form',
          !/Gone Person|>gone</.test(doc.getElementById('panelRate').innerHTML));

        const grid = ['dsimmons', 'jhauser', 'mreyes', 'twhite'].map(u => u + ':' + marks(rowOf(doc, u))).join(' ');
        assert('a square where each person meets each form, green where they signed it',
          grid === 'dsimmons:NYN jhauser:YYY mreyes:NNY twhite:NNN', grid);
        {
          const sq = doc.querySelector('.rate-grid tbody td.c .sq');
          assert('  each saying so in words as well as colour',
            sq.getAttribute('role') === 'img' && /^(Signed|Not signed)$/.test(sq.getAttribute('aria-label')));
          const css = page.replace(/\/\*[\s\S]*?\*\//g, '');
          assert('  and in a glyph, not colour alone: a tick on green, a cross on red',
            /\.sq\.yes\s*\{[^}]*polyline/.test(css) && /\.sq\.no\s*\{[^}]*path d=/.test(css));
        }

        const pctCell = u => {
          const td = rowOf(doc, u).querySelector('td.pct');
          return td.querySelector('.n').textContent + ' ' + td.querySelector('.p').textContent;
        };
        assert('beside each name, their sign rate and the count behind it',
          pctCell('jhauser') === '3/3 100%' && pctCell('dsimmons') === '1/3 33%' && pctCell('twhite') === '0/3 0%',
          ['dsimmons', 'jhauser', 'twhite'].map(pctCell).join(' | '));
        assert('  with the name they last typed under the login',
          rowOf(doc, 'jhauser').querySelector('.emp .f').textContent === 'Jesse Hauser'
          && !rowOf(doc, 'twhite').querySelector('.emp .f'));
        // jsdom has no layout, so this pins the cause instead: a table column
        // ignores max-width and grows to its longest line, and a long login
        // would push the names out from under the rate column pinned beside
        // them. The lines carry a width of their own so they end in an ellipsis.
        assert('  a long login ends in an ellipsis rather than widening the pinned names column',
          /\.rate-grid tbody \.emp \.u,\s*\.rate-grid tbody \.emp \.f \{[^}]*width:calc\(var\(--emp-w\)[^}]*text-overflow:ellipsis/
            .test(page.replace(/\/\*[\s\S]*?\*\//g, '')));

        const hero = doc.querySelector('.rate-hero');
        assert('the overall sign rate sits above the grid',
          !!hero && hero.querySelector('.v').textContent === '42%'
          && doc.querySelector('.rate-sum').compareDocumentPosition(doc.querySelector('.rate-grid')) === win.Node.DOCUMENT_POSITION_FOLLOWING,
          hero && hero.textContent.replace(/\s+/g, ' '));
        assert('  as signatures collected over signatures expected',
          /5 of 12 signatures/.test(hero.textContent) && /4 employees × 3 forms/.test(hero.textContent.replace(/\s+/g, ' ')));
        {
          const stats = [...doc.querySelectorAll('.rate-stat')]
            .map(s => ['.k', '.v', '.s'].map(q => s.querySelector(q).textContent.trim()).join(' '));
          assert('  beside who signed every form, and who signed none',
            stats.some(t => /^Signed every form 1 of 4 employees/.test(t)) && stats.some(t => /^Signed none 1 of 4 employees/.test(t)),
            stats.join(' | '));
          assert('  and how many forms that is, the one archived unsigned owned up to',
            stats.some(t => /^Forms 3 Weeks of Aug 31, 2026 – Sep 14, 2026 · 1 form archived unsigned, not counted/.test(t)),
            stats.join(' | '));
        }

        // The two tabs cannot disagree: a column has exactly the green squares
        // the sign-off report counts against that form.
        {
          const cols = [...doc.querySelectorAll('.rate-grid thead th.doc')].map((th, c) => {
            const col = [...doc.querySelectorAll(`.rate-grid tbody td.c[data-c="${c}"] .sq`)];
            return { title: th.querySelector('.dt').textContent, yes: col.filter(s => s.classList.contains('yes')).length, no: col.filter(s => s.classList.contains('no')).length };
          });
          const off = cols.filter(c => {
            const g = RATE.documents.find(x => x.document.title === c.title);
            return !g || g.signedCount !== c.yes || g.outstandingCount !== c.no;
          });
          assert('every column agrees with the sign-off report: green for its signed, red for its still to sign',
            cols.length === 3 && off.length === 0, JSON.stringify(off));
        }
        const foot = [...doc.querySelectorAll('.rate-grid tfoot td')].map(td => td.textContent.trim());
        assert('the foot of each column is that form\'s rate, beside the overall one',
          foot.join(' ') === '42% 25% 50% 50%', foot.join(' '));

        // Never more than it is.
        assert('a rate is never rounded up to 100 while anyone is still to sign',
          win.pctOf(199, 200) === 99 && win.pctOf(5, 5) === 100);
        assert('  nor down to 0 once anyone has signed',
          win.pctOf(1, 300) === 1 && win.pctOf(0, 5) === 0);
        assert('  and is a dash, not 0%, with nothing to count', win.pctOf(0, 0) === null && win.eval('pctText(null)') === '—');

        // Sorting: lowest first, then flipped, then back to names.
        const rateBtn = () => doc.querySelector('[data-act="rate-sort"][data-sort="rate"]');
        rateBtn().dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        assert('sorting by rate puts who to chase first',
          logins(doc).join() === 'twhite,dsimmons,mreyes,jhauser', logins(doc).join());
        assert('  and says so where a screen reader looks',
          doc.querySelector('.rate-grid thead th.pct').getAttribute('aria-sort') === 'ascending');
        rateBtn().dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        assert('  a second press flips it',
          logins(doc).join() === 'jhauser,dsimmons,mreyes,twhite'
          && doc.querySelector('.rate-grid thead th.pct').getAttribute('aria-sort') === 'descending', logins(doc).join());
        doc.querySelector('[data-act="rate-sort"][data-sort="name"]').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        assert('  and Employee puts the names back in order',
          logins(doc).join() === 'dsimmons,jhauser,mreyes,twhite', logins(doc).join());
        assert('  every row still holding its own squares after all that',
          marks(rowOf(doc, 'jhauser')) === 'YYY' && marks(rowOf(doc, 'twhite')) === 'NNN');

        // The tooltip: a tap on a phone, a hover on a mouse.
        {
          const tip = doc.getElementById('rateTip');
          const cell = (u, c) => rowOf(doc, u).querySelector(`td.c[data-c="${c}"]`);
          cell('twhite', 2).dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
          assert('a square tells who, which form, and that it is not signed',
            !tip.hidden && /^Not signed/.test(tip.textContent) && /twhite/.test(tip.textContent)
            && /Tailgate — Trenching/.test(tip.textContent) && /Week of Sep 14, 2026/.test(tip.textContent),
            tip.textContent);
          cell('jhauser', 1).dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
          assert('  or when it was signed, and as whom',
            /^Signed Sep 8, 2026/.test(tip.textContent) && /signed as J\. Hauser/.test(tip.textContent)
            && /archived/.test(tip.textContent), tip.textContent);
          doc.querySelector('.rate-grid tfoot td.fr[data-c="0"]').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
          assert('  and a form\'s rate, its count', /^1 of 4 signed · 25%/.test(tip.textContent), tip.textContent);
          win.switchTab('report');
          assert('  gone the moment the tab is left', tip.hidden);
          win.switchTab('rate');
        }
        resolve();
      }, 30)));
    }

    // Whatever is in a title, a login or a typed name is shown as text — on
    // the grid, in the tooltip, on paper and in the workbook.
    {
      const nasty = 'Trench <img src=x onerror=alert(1)> & "co"';
      const login = 'rook<img src=y onerror=alert(2)>';
      const evil  = { statement: STATEMENT,
        roster: [{ userId: 7, username: login, level: 'level1' }],
        documents: [{
          document: meta(DOC1, nasty, '2026-09-14'), expectedCount: 1, signedCount: 1, outstandingCount: 0,
          signed: [{ ...sig(7, 'Name <script>alert(3)</script>', '2026-09-15T13:00:00Z'), username: login }], outstanding: [],
        }] };
      const { win, doc } = boot(SUPERVISOR, DOCS_SUPER, evil);
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('rate');
        await settle();
        const panel = doc.getElementById('panelRate');
        assert('a title, a login and a typed name on the grid are text, never markup',
          !panel.querySelector('img, script') && panel.textContent.includes(nasty)
          && panel.textContent.includes(login) && panel.textContent.includes('Name <script>alert(3)</script>'));
        panel.querySelector('td.c').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        const tip = doc.getElementById('rateTip');
        assert('  and in the tooltip', !tip.querySelector('img, script') && tip.textContent.includes(nasty));

        const popups = popupsOn(win);
        win.printRate();
        const html = popups[0] ? popups[0].html : '';
        assert('  and on paper',
          html.includes('Trench &lt;img src=x onerror=alert(1)&gt; &amp; &quot;co&quot;')
          && !/<img src=[xy]/.test(html) && !/<script>alert/.test(html));

        const got = downloadsOn(win);
        win.downloadRateXlsx();
        const files = got[0] ? unzip(bytesOf(got[0])) : {};
        const parts = Object.keys(files).filter(k => k.endsWith('.xml') || k.endsWith('.rels'));
        assert('  and in the workbook, every part of which is well-formed XML',
          parts.length === 7 && parts.every(k => wellFormed(files[k].text))
          && /Trench &lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;co&quot;/.test(files['xl/worksheets/sheet1.xml'].text),
          parts.filter(k => !wellFormed(files[k].text)).join());
        resolve();
      }, 30)));
    }

    // Print / PDF.
    {
      const { win } = boot(SUPERVISOR, DOCS_SUPER, RATE);
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('rate');
        await settle();
        const popups = popupsOn(win);
        win.printRate();
        const html = popups[0] ? popups[0].html : '';
        assert('Print / PDF opens one window, titled for the file it will be saved as',
          popups.length === 1 && titleOf(html) === 'Employee sign rate — 2026-08-31 to 2026-09-14', titleOf(html));
        assert('  on landscape pages, written through dwWrite under the company\'s name',
          /@page \{ size: landscape;/.test(html) && /data-dw-brand/.test(html) && />Force Corp</.test(html));
        assert('  leading with the overall sign rate',
          /<span class="big">42%<\/span>/.test(html) && /5 of 12 signatures/.test(html));
        assert('  over the same grid: every person, a square each per form',
          ['dsimmons', 'jhauser', 'mreyes', 'twhite'].every(u => html.includes(`<b>${u}</b>`))
          && (html.match(/<td class="c"><i class="sq yes"><\/i>/g) || []).length === 5
          && (html.match(/<td class="c"><i class="sq no"><\/i>/g) || []).length === 7);
        assert('  headed by each form\'s title and week',
          /<b>Tailgate — Silica<\/b><span>Week of Aug 31, 2026<\/span>/.test(html));
        assert('  each person\'s rate beside their name, and each form\'s at the foot',
          /<small>3\/3<\/small><b>100%<\/b>/.test(html)
          && /Form sign rate<\/td><td class="pct">42%<\/td>\s*<td class="fr">25%<\/td><td class="fr">50%<\/td><td class="fr">50%<\/td>/.test(html));
        assert('  saying what was counted, and what was left out',
          /archived forms included — 1 form archived before anyone signed it is left out/.test(html.replace(/\s+/g, ' ')));
        assert('  and when the figures were read', /Figures as of/.test(html));
        resolve();
      }, 30)));
    }

    // More forms than a page holds across continue on further pages, each
    // with the names down its side again.
    {
      const many = [];
      for (let i = 0; i < 30; i++) {
        const wk = new Date(Date.UTC(2026, 0, 5 + 7 * i)).toISOString().slice(0, 10);
        many.push(grp(meta(`5555555${String(i).padStart(2, '0')}-5555-4555-8555-555555555555`, `Week ${i + 1}`, wk),
          i % 2 ? [sig(2, 'Jesse Hauser', wk + 'T13:00:00Z')] : []));
      }
      const { win } = boot(SUPERVISOR, DOCS_SUPER, { statement: STATEMENT, roster: ROSTER, documents: many });
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('rate');
        await settle();
        const popups = popupsOn(win);
        win.printRate();
        const html = popups[0] ? popups[0].html : '';
        const sheets = html.split('<section class="sheet">').slice(1);
        assert('thirty forms print as two runs of columns',
          sheets.length === 2 && (sheets[0].match(/<th class="doc">/g) || []).length === 28
          && (sheets[1].match(/<th class="doc">/g) || []).length === 2, String(sheets.length));
        assert('  the second saying which forms it carries',
          /Employee sign rate — continued/.test(sheets[1]) && /Forms 29–30 of 30/.test(sheets[1]));
        assert('  and both naming every person, so no square on paper is without one',
          sheets.every(s => ['dsimmons', 'jhauser', 'mreyes', 'twhite'].every(u => s.includes(`<b>${u}</b>`))));
        assert('  the overall rate stated once, on the first',
          /class="big"/.test(sheets[0]) && !/class="big"/.test(sheets[1]));
        resolve();
      }, 30)));
    }

    // Excel.
    {
      const { win } = boot(SUPERVISOR, DOCS_SUPER, RATE);
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('rate');
        await settle();
        const got = downloadsOn(win);
        win.downloadRateXlsx();
        assert('Download Excel hands over one workbook, named for the weeks it covers',
          got.length === 1 && got.name === 'safety-sign-rate-2026-08-31_to_2026-09-14.xlsx'
          && got[0].type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', String(got.name));
        const files = got[0] ? unzip(bytesOf(got[0])) : {};
        const names = Object.keys(files).filter(k => k !== '__entries');
        assert('  a sound zip: every part where its directory says, each matching its checksum',
          names.length === 7 && files.__entries === 7 && names.every(k => files[k].crcOk), names.join());
        const book = (files['xl/workbook.xml'] || {}).text || '';
        const s1 = (files['xl/worksheets/sheet1.xml'] || {}).text || '';
        const s2 = (files['xl/worksheets/sheet2.xml'] || {}).text || '';
        const styles = (files['xl/styles.xml'] || {}).text || '';
        assert('  two sheets: the grid, and the forms in full',
          /<sheet name="Sign Rate"/.test(book) && /<sheet name="Forms"/.test(book));
        assert('  recalculated on open, with the filters LibreOffice needs a name for',
          /fullCalcOnLoad="1"/.test(book) && /_xlnm\._FilterDatabase/.test(book) && /_xlnm\.Print_Titles/.test(book));

        const head = cellsOf(s1, 8);
        assert('the grid\'s heading row: the person, their rate, then a column per form, oldest first',
          head.A.v === 'Employee' && head.C.v === 'Sign rate'
          && head.F.v === 'Tailgate — Silica\nWeek of Aug 31, 2026' && head.H.v === 'Tailgate — Trenching\nWeek of Sep 14, 2026'
          && !head.I, JSON.stringify(head));
        assert('  frozen so the names and the headings stay on screen', /<pane xSplit="3" ySplit="8"/.test(s1));

        // Rows follow the screen's order: by login.
        const row = r => cellsOf(s1, r);
        const jh = row(10), tw = row(12);
        assert('each person\'s squares are Yes and No, in Excel\'s own Good and Bad',
          jh.A.v === 'jhauser' && ['F', 'G', 'H'].every(c => jh[c].v === 'Yes' && jh[c].s === '10')
          && tw.A.v === 'twhite' && ['F', 'G', 'H'].every(c => tw[c].v === 'No' && tw[c].s === '11'),
          JSON.stringify({ jh, tw }));
        assert('  styled green and red, and a percent that never rounds up to 100',
          /<fgColor rgb="FFC6EFCE"\/>/.test(styles) && /<fgColor rgb="FFFFC7CE"\/>/.test(styles)
          && styles.includes('formatCode="[=1]0%;[&gt;=0.99]&quot;99%&quot;;0%"'));
        assert('their rate is a formula over those squares, carrying what it works out to',
          jh.C.f === 'IF(E10,D10/E10,"")' && Number(jh.C.v) === 1
          && jh.D.f === 'COUNTIF(F10:H10,"Yes")' && jh.D.v === '3' && jh.E.f === 'COUNTA(F10:H10)' && jh.E.v === '3'
          && row(9).A.v === 'dsimmons' && Math.abs(Number(row(9).C.v) - 1 / 3) < 1e-6,
          JSON.stringify(jh));
        const tot = row(13);
        assert('the foot is each form\'s rate, and the overall one',
          tot.A.v === 'Form sign rate' && tot.D.f === 'SUM(D9:D12)' && tot.D.v === '5' && tot.E.v === '12'
          && Math.abs(Number(tot.C.v) - 5 / 12) < 1e-6
          && tot.F.f === 'IF(COUNTA(F9:F12),COUNTIF(F9:F12,"Yes")/COUNTA(F9:F12),"")' && Number(tot.F.v) === 0.25,
          JSON.stringify(tot));
        const top = row(4);
        assert('the overall sign rate leads the sheet, worked off that foot',
          top.A.v === 'Overall sign rate' && top.B.f === 'C13' && Math.abs(Number(top.B.v) - 5 / 12) < 1e-6
          && top.C.v === '5 of 12', JSON.stringify(top));

        const f6 = cellsOf(s2, 6), f7 = cellsOf(s2, 7);
        assert('the Forms sheet lists each form with its week as a real date',
          f6.B.v === 'Tailgate — Silica' && f6.A.v === String(Math.round(Date.UTC(2026, 7, 31) / 86400000) + 25569)
          && f7.B.v === 'Tailgate — Heat Illness' && f7.D.v !== '', JSON.stringify(f6));
        assert('  counted off the grid, so a square cleared there carries through',
          f6.E.f === `COUNTIF('Sign Rate'!$F$9:$F$12,"Yes")` && f6.E.v === '1' && f6.F.v === '4', JSON.stringify(f6));
        assert('  and owning up to the form left out',
          /1 form archived before anyone signed it is left out/.test(s2));
        resolve();
      }, 30)));
    }

    // Nothing to count: say so, and hand out nothing.
    {
      const { win, doc } = boot(SUPERVISOR, DOCS_SUPER, { statement: STATEMENT, roster: ROSTER, documents: [] });
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('rate');
        await settle();
        assert('a range with no forms says so', /No forms in that range/.test(doc.getElementById('panelRate').textContent));
        const popups = popupsOn(win), got = downloadsOn(win);
        win.printRate();
        win.downloadRateXlsx();
        assert('  and neither prints nor downloads an empty grid',
          popups.length === 0 && got.length === 0 && /Nothing to export yet/.test(doc.getElementById('toast').textContent));
        resolve();
      }, 30)));
    }
    {
      const { win, doc } = boot(SUPERVISOR, DOCS_SUPER, RATE, { fail: url => /scope=report/.test(url) });
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('rate');
        await settle();
        assert('a failed read says so, with a way to try again',
          /Could not load the sign rate/.test(doc.getElementById('panelRate').textContent)
          && !!doc.querySelector('#rateBody button[onclick="loadRate()"]'));
        const got = downloadsOn(win);
        win.downloadRateXlsx();
        assert('  and leaves nothing behind to export', got.length === 0);
        resolve();
      }, 30)));
    }

    // The weeks typed in are the weeks read — and a slow read of one range
    // landing after the read of the next does not paint the old one back.
    {
      const { win, doc } = boot(SUPERVISOR, DOCS_SUPER, RATE);
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('rate');
        await settle();
        const urls = [];
        const pending = [];
        win.fetch = url => {
          urls.push(String(url));
          return new Promise(res => pending.push(body => res({ ok: true, status: 200, json: () => Promise.resolve(body) })));
        };
        doc.getElementById('rateFrom').value = '2026-09-07';
        doc.getElementById('rateTo').value = '2026-09-14';
        win.loadRate();                        // the first range — answers last
        doc.getElementById('rateFrom').value = '2026-08-31';
        win.loadRate();                        // the second — answers first
        assert('the weeks typed in go to the server',
          /from=2026-09-07/.test(urls[0]) && /to=2026-09-14/.test(urls[0]) && /from=2026-08-31/.test(urls[1]), urls.join(' | '));
        assert('  and the grid stays up, dimmed, while the new range loads',
          doc.getElementById('rateBody').classList.contains('stale') && !!doc.querySelector('.rate-grid'));
        pending[1]({ ...RATE, documents: RATE.documents.slice(0, 1) });
        await settle();
        pending[0](RATE);
        await settle();
        const heads = [...doc.querySelectorAll('.rate-grid thead th.doc .dt')].map(e => e.textContent);
        assert('a slow answer for an older range does not paint over the newer one',
          heads.join() === 'Tailgate — Trenching' && !doc.getElementById('rateBody').classList.contains('stale'), heads.join());
        assert('  and the weeks somebody typed survive the redraw',
          doc.getElementById('rateFrom').value === '2026-08-31' && doc.getElementById('rateTo').value === '2026-09-14');
        resolve();
      }, 30)));
    }

    // Forms counted: leaving a form out, and putting it back. The form left
    // out here was posted to try the Safety Center out — archived, but signed
    // by whoever was trying it, so the archive rule alone keeps it in.
    const TEST = '66666666-6666-4666-8666-666666666666';
    const testDoc = {
      ...meta(TEST, 'Testing <b>1</b>', '2026-08-24', '2026-08-25T10:00:00Z'),
      excludedFromRate: true, rateExcludedAt: '2026-10-14T12:00:00Z', rateExcludedBy: 'dsimmons<i>',
    };
    const WITH_TEST = { ...RATE, documents: [...RATE.documents, grp(testDoc, [sig(1, 'Dan Simmons', '2026-08-24T15:00:00.000Z')])] };
    // The server's answer to a leave-out, recorded; or a failure, on demand.
    function putsOn(win) {
      const puts = [];
      const realFetch = win.fetch;
      win.fetch = (url, init) => {
        if (/\/safety-documents\?id=/.test(String(url)) && init && init.method === 'PUT') {
          const body = JSON.parse(init.body);
          puts.push({ id: decodeURIComponent(/id=([^&]+)/.exec(String(url))[1]), body });
          if (puts.fail) return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: 'Server error' }) });
          const out = body.excludeFromRate;
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, document: {
            id: puts[puts.length - 1].id, excludedFromRate: out,
            rateExcludedAt: out ? '2026-10-14T12:00:00Z' : null, rateExcludedBy: out ? 'dsimmons' : null,
          } }) });
        }
        return realFetch(url, init);
      };
      return puts;
    }
    const docHeads = doc => [...doc.querySelectorAll('.rate-grid thead th.doc .dt')].map(e => e.textContent);
    const formRows = doc => [...doc.querySelectorAll('.rate-forms-list li')].map(li => ({
      title: li.querySelector('.ft').textContent, on: li.querySelector('input').checked,
      note: li.querySelector('.fc').textContent, id: li.querySelector('input').getAttribute('data-doc-id'),
    }));
    {
      const { win, doc, calls } = boot(SUPERVISOR, DOCS_SUPER, WITH_TEST);
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('rate');
        await settle();
        assert('a form left out is not a column, and the rate is as if it were never posted',
          docHeads(doc).join() === 'Tailgate — Silica,Tailgate — Heat Illness,Tailgate — Trenching'
          && doc.querySelector('.rate-hero .v').textContent === '42%', docHeads(doc).join());
        assert('  while the line above the grid says one is left out, even with the list shut',
          doc.querySelector('.rate-forms-head .v').textContent.replace(/\s+/g, ' ') === '3 of 4 · 1 left out'
          && !doc.querySelector('.rate-forms-list'), doc.querySelector('.rate-forms-head .v').textContent);

        doc.querySelector('[data-act="rate-forms"]').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        const rows = formRows(doc);
        assert('opening it lists every form, oldest first, a box ticked for each one counted',
          rows.map(r => `${r.on ? '☑' : '☐'} ${r.title}`).join(' | ')
            === '☐ Testing <b>1</b> | ☑ Tailgate — Silica | ☑ Tailgate — Heat Illness | ☑ Tailgate — Trenching',
          rows.map(r => `${r.on ? '☑' : '☐'} ${r.title}`).join(' | '));
        assert('  the one left out saying who left it out, and when',
          rows[0].note === 'Left out by dsimmons<i>, Oct 14, 2026', rows[0].note);
        assert('  the rest how far along each is', rows[1].note === '1/4 signed' && rows[2].note === '2/4 signed');
        assert('  every title and name in it shown as text',
          !doc.querySelector('.rate-forms-list b, .rate-forms-list i'));
        assert('  the form archived unsigned still nowhere to be seen', !rows.some(r => /Posted in error/.test(r.title)));

        // Leave Silica out.
        const puts = putsOn(win);
        const reads = () => calls.filter(c => /scope=report/.test(c.url)).length;
        const readsBefore = reads();
        const box = id => doc.querySelector(`input[data-act="rate-count"][data-doc-id="${id}"]`);
        box(DOC4).checked = false;
        box(DOC4).dispatchEvent(new win.Event('change', { bubbles: true }));
        await settle();
        assert('unticking a form saves it as left out',
          puts.length === 1 && puts[0].id === DOC4 && puts[0].body.excludeFromRate === true, JSON.stringify(puts));
        assert('  and the grid redraws without it, rate and all',
          docHeads(doc).join() === 'Tailgate — Heat Illness,Tailgate — Trenching'
          && doc.querySelector('.rate-hero .v').textContent === '50%'
          && /4 of 8 signatures/.test(doc.querySelector('.rate-hero').textContent), docHeads(doc).join());
        assert('  without reading every signature again', reads() === readsBefore, `${reads()} reads`);
        assert('  with the list still open, saying so',
          !!doc.querySelector('.rate-forms-list')
          && doc.querySelector('.rate-forms-head .v').textContent.replace(/\s+/g, ' ') === '2 of 4 · 2 left out'
          && /Left out of the sign rate/.test(doc.getElementById('toast').textContent));

        // Put the test form back.
        box(TEST).checked = true;
        box(TEST).dispatchEvent(new win.Event('change', { bubbles: true }));
        await settle();
        assert('ticking one counts it again',
          puts.length === 2 && puts[1].id === TEST && puts[1].body.excludeFromRate === false
          && docHeads(doc).join() === 'Testing <b>1</b>,Tailgate — Heat Illness,Tailgate — Trenching', docHeads(doc).join());
        assert('  its squares back in the grid', marks(rowOf(doc, 'dsimmons')) === 'YYN', marks(rowOf(doc, 'dsimmons')));

        // A save that fails puts the box back.
        puts.fail = true;
        box(DOC1).checked = false;
        box(DOC1).dispatchEvent(new win.Event('change', { bubbles: true }));
        await settle();
        assert('a save that fails puts the box back, says so, and leaves the grid alone',
          box(DOC1).checked === true && !box(DOC1).disabled
          && /Server error/.test(doc.getElementById('toast').textContent)
          && docHeads(doc).includes('Tailgate — Trenching'));
        resolve();
      }, 30)));
    }

    // The printout and the workbook name what was left out, so a sheet with
    // weeks taken out of it never passes for one without.
    {
      const { win } = boot(SUPERVISOR, DOCS_SUPER, WITH_TEST);
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('rate');
        await settle();
        const popups = popupsOn(win);
        win.printRate();
        const html = popups[0] ? popups[0].html : '';
        assert('the printout leaves the form out of the grid, and says so by name',
          !/<th class="doc"><div class="dh"><b>Testing/.test(html)
          && /Left out of the rate by a safety supervisor: Testing &lt;b&gt;1&lt;\/b&gt; \(Week of Aug 24, 2026\)\./.test(html.replace(/\s+/g, ' ')));
        const got = downloadsOn(win);
        win.downloadRateXlsx();
        const files = got[0] ? unzip(bytesOf(got[0])) : {};
        const s1 = (files['xl/worksheets/sheet1.xml'] || {}).text || '';
        const s2 = (files['xl/worksheets/sheet2.xml'] || {}).text || '';
        assert('  and so does the workbook: no column for it, a line for it on Forms',
          !/Testing/.test(s1) && /Left out of the sign rate by a safety supervisor/.test(s2)
          && /Testing &lt;b&gt;1&lt;\/b&gt;/.test(s2) && /dsimmons&lt;i&gt;/.test(s2) && wellFormed(s2));
        resolve();
      }, 30)));
    }

    // Every form left out: nothing to rate, and the list held open — it is
    // the only way back.
    {
      const allOut = { ...RATE, documents: RATE.documents.map(g => ({ ...g, document: { ...g.document, excludedFromRate: true } })) };
      const { win, doc } = boot(SUPERVISOR, DOCS_SUPER, allOut);
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('rate');
        await settle();
        assert('with every form left out it says so, and shows the list to put one back',
          /Every form in this range is\s+left out of the sign rate/.test(doc.getElementById('panelRate').textContent)
          && formRows(doc).length === 3 && !doc.querySelector('.rate-grid')
          && doc.querySelector('[data-act="rate-forms"]').disabled === true);
        resolve();
      }, 30)));
    }

    // Anything that changes a count makes the grid read again next time.
    {
      const { win } = boot(SUPERVISOR, DOCS_SUPER, RATE);
      done.push(new Promise(resolve => setTimeout(async () => {
        win.switchTab('rate');
        await settle();
        assert('the grid is held once read', win.eval('state.rate !== null'));
        await win.archiveDoc(DOC1, false);
        assert('  and let go the moment a form is archived', win.eval('state.rate === null'));
        resolve();
      }, 30)));
    }
    assert('posting and signing let it go too',
      /state\.report = null;\s+\/\/ the report is stale the moment a form lands\s+state\.rate\s+= null;/.test(page)
      && /toast\(out\.alreadySigned[^\n]*\n\s*state\.report = null;\s*\n\s*state\.rate\s+= null;/.test(page));
    return Promise.all(done);
  }

  return Promise.all(done).then(signRateTests);
}

// ═══════════════════════════════════════════════════════════════════════════
// 7. Wiring — a division that exists in only some of the lists is worse than
//    one that does not exist at all
// ═══════════════════════════════════════════════════════════════════════════
function wiringTests() {
  console.log('\n[the division is wired into every list that decides access]');

  const { ALL_DIVISIONS } = require(root('api/lib/auth.js'));
  assert('safety is a real division', ALL_DIVISIONS.includes('safety'));

  {
    const src = read('api/company/users.js');
    const list = /ALL_DIVISIONS\s*=\s*\[([^\]]*)\]/.exec(src);
    assert('api/company/users.js knows about it', !!list && /'safety'/.test(list[1]));
  }
  // Restricted: a company-wide legacy grant must never hand somebody the
  // Safety Center by accident, because the roster IS the grant — an implicit
  // one would put every login in the company on the outstanding list. The
  // rule lives once, in api/lib/auth.js: sign-in signs it, the session refresh
  // reports it, and requireAuth applies it to every request.
  {
    const authLib = require(root('api/lib/auth.js'));
    assert('it is never granted implicitly', authLib.RESTRICTED_DIVISIONS.has('safety'));
    const legacy = authLib.accessFromRow({
      role: 'level1', division_roles: null,
      divisions: ['turf', 'safety'], allowed_divisions: ['turf', 'safety'],
    });
    assert('  not even by a legacy account whose own list names it',
      !legacy.allowedDivisions.includes('safety')
      && !authLib.hasDivisionAccess({ ...legacy }, 'safety'),
      JSON.stringify(legacy.allowedDivisions));
    const login = read('api/auth/login.js');
    const verify = read('api/auth/verify.js');
    assert('  and sign-in and the session refresh apply that rule rather than their own',
      /accessFromRow\(/.test(login) && !/RESTRICTED_DIVISIONS/.test(login)
      && /requireAuth\(/.test(verify) && !/RESTRICTED_DIVISIONS/.test(verify));
  }

  const divs = read('divisions.html');
  assert('the launcher has a card for it',
    /safety: \{[\s\S]{0,400}href:\s*'safety\.html'/.test(divs));
  assert('  marked built, or the card is a dead end',
    /safety: \{[\s\S]{0,400}built: true/.test(divs));
  assert('  and it is in both of the launcher\'s key lists',
    (divs.match(/const (ALL_DIVISIONS|DIV_KEYS) = \[[^\]]*'safety'\]/g) || []).length === 2);
  // "Set all to Admin" has nothing sensible to set a two-level division to.
  assert('  but out of the five-level "set all"',
    !/DIV_KEYS_FULL_SCALE = \[[^\]]*'safety'/.test(divs));

  const sel = /<select id="mu-role-safety">([\s\S]*?)<\/select>/.exec(divs);
  assert('Manage Users offers the division', !!sel);
  if (sel) {
    const opts = [...sel[1].matchAll(/value="([a-z_0-9]+)"/g)].map(m => m[1]).join(',');
    assert('  with exactly the two levels this division has, and no access',
      opts === 'no_access,level1,level3', opts);
  }
  // The user table's header row is static markup walked in DIV_KEYS order, so
  // a missing column silently shifts every role badge one division to the left.
  {
    const keys = /const DIV_KEYS = \[([^\]]*)\]/.exec(divs);
    const n = keys ? keys[1].split(',').length : 0;
    const head = /<thead>[\s\S]*?<\/thead>/.exec(divs);
    const cols = head ? (head[0].match(/<th scope="col" title=/g) || []).length : 0;
    assert('the user table has a column per division key', cols === n, `${cols} columns vs ${n} keys`);
    assert('  including this one', /title="Safety Center[^"]*">Safety</.test(divs));
  }

  {
    // level2 is not offered by the user form but the API accepts it, and in
    // this division it means a signer. Under the generic canUpload scale it
    // was minted a writable presigned PUT into the company's safety prefix
    // that no registration could ever claim — and nothing sweeps those bytes
    // up, because the purge sweep only walks project_documents.
    const upload = read('api/document-upload-url.js');
    assert('an upload ticket for this division follows ITS levels, not the generic scale',
      /division === SAFETY_DIVISION[\s\S]{0,120}canUpload = safetyCapabilities\(payload\)\.canManage/.test(upload));
    const level2 = safetyLib.safetyCapabilities({ divisionRoles: { safety: 'level2' } });
    assert('  so a level2 signer cannot mint one', level2.canManage === false);
    assert('  while a supervisor still can',
      safetyLib.safetyCapabilities({ divisionRoles: { safety: 'level3' } }).canManage === true);
  }

  const dev = read('scripts/dev-server.js');
  assert('both endpoints are routed for local development',
    /api\/safety-documents/.test(dev) && /api\/safety-signatures/.test(dev));

  // Mathis answers for every division or says so before a question is spent.
  const tools = require(root('api/lib/mathis-tools.js'));
  assert('Mathis treats it as a personal queue, not a division of figures',
    tools.PERSONAL_AREAS.includes('safety') && !tools.SUPPORTED.includes('safety'));
  // A supervisor's Safety Center is a division page (step 6, PR 6.3): the
  // server decides from safetyCapabilities, the widget from the Sign-Off
  // Report tab the page draws only for canManage.
  assert('  for the crew; a supervisor\'s page is a division page (isPersonalPage, safetyCapabilities)',
    tools.isPersonalPage({ divisionRoles: { safety: 'level2' } }, 'safety') === true
      && tools.isPersonalPage({ divisionRoles: { safety: 'level3' } }, 'safety') === false
      && tools.isPersonalPage({ divisionRoles: { safety: 'level1' }, isPlatformAdmin: true }, 'safety') === true);
  // A platform admin with no Safety Center grant is a supervisor there (the
  // platform-admin default fills in where the map says nothing); an account
  // with no role map never holds the Safety Center (accessFromRow grants the
  // restricted divisions only through a role map), so it is crew.
  const legacy = Object.assign({ userId: 9 }, require(root('api/lib/auth.js')).accessFromRow({ role: 'level3', divisions: ['safety', 'turf'], division_roles: null }));
  assert('  a platform admin with no Safety Center grant is a supervisor (with a map or none); an account with no role map is crew',
    tools.isPersonalPage({ divisionRoles: { turf: 'admin' }, isPlatformAdmin: true }, 'safety') === false
      && tools.isPersonalPage({ divisionRoles: null, isPlatformAdmin: true }, 'safety') === false
      && tools.isPersonalPage(legacy, 'safety') === true);
  const page = read('safety.html');
  assert('  the page still draws the Sign-Off Report tab for canManage alone, at boot and from the server\'s answer (the widget reads it)',
    (page.match(/document\.getElementById\('tabReport'\)\.style\.display = canManage \? '' : 'none';/g) || []).length === 2
      && /id="tabReport" style="display:none"/.test(page));
  const widget = read('mathis.js');
  assert('  and the widget reads that tab, not a copy of the rule',
    /function safetySupervisor\(\) \{[\s\S]{0,200}document\.getElementById\('tabReport'\)[\s\S]{0,80}t\.style\.display !== 'none'/.test(widget)
      && /if \(d === 'safety' && safetySupervisor\(\)\) return false;/.test(widget));
  assert('  the widget maps the page to it', /'safety\.html':\s*'safety'/.test(widget));
  assert('  and renders that digest rather than dropping it',
    /own_safety:\s*renderOwnSafety/.test(widget) && /function renderOwnSafety/.test(widget));

  // The schema the whole thing rests on.
  const schema = read('neon-schema.sql');
  assert('the tables are in the schema',
    /CREATE TABLE IF NOT EXISTS safety_documents/.test(schema) &&
    /CREATE TABLE IF NOT EXISTS safety_signatures/.test(schema));
  assert('  one signature per person per document, enforced by the database',
    /CREATE UNIQUE INDEX IF NOT EXISTS idx_safety_sig_once[\s\S]{0,80}\(document_id, user_id\)/.test(schema));
  assert('  a signature outlives the document being archived, not deleted',
    /document_id .* REFERENCES safety_documents\(id\) ON DELETE CASCADE/.test(schema) &&
    /archived_at   TIMESTAMPTZ/.test(schema));
  // Removing a user through Manage Users is a plain DELETE FROM users. Under a
  // cascade that silently destroyed every acknowledgement that person had ever
  // made — at offboarding, which is exactly when producing one is most likely
  // to be asked for.
  {
    // Scoped to this table's own CREATE block: other tables in this schema do
    // cascade from users, and asking the whole file would pass on theirs.
    const block = (/CREATE TABLE IF NOT EXISTS safety_signatures \(([\s\S]*?)\n\);/.exec(schema) || [])[1] || '';
    assert('  and outlives the SIGNER: deleting a user must not cascade',
      /user_id\s+INTEGER\s+REFERENCES users\(id\) ON DELETE SET NULL/.test(block)
      && !/ON DELETE CASCADE/.test(block.split('\n').filter(l => /user_id/.test(l)).join('\n')),
      block.split('\n').filter(l => /user_id/.test(l)).join(' / '));
  }
  assert('  with a migration, since the table shipped with the cascade',
    /ALTER TABLE safety_signatures ALTER COLUMN user_id DROP NOT NULL/.test(schema)
    && /safety_signatures_user_id_fkey[\s\S]{0,160}ON DELETE SET NULL/.test(schema));
  assert('  and the name is denormalised, so the row still reads without the login',
    /full_name       TEXT        NOT NULL/.test(schema) && /username        TEXT        NOT NULL/.test(schema));
  assert('  and what was agreed to is stored per row',
    /statement       TEXT/.test(schema));
}

// ═══════════════════════════════════════════════════════════════════════════
// 7. The count behind the tile badge
// ═══════════════════════════════════════════════════════════════════════════
async function tileCountTests() {
  console.log('\n[the tile says what the Safety Center would say]');
  await seedTwoDocs();

  const countFor = async user =>
    (await call(docsHandler, user, { query: { action: 'count' } })).body.unsignedByMe;

  // The property that matters: the number on the tile and the number the crew's
  // own list works out have to be the same number, or a man is told he owes two
  // and finds one waiting. They are separate queries, so nothing but a test
  // holds them together.
  const listCount = async user => {
    const docs = (await call(docsHandler, user, {})).body.documents;
    return docs.filter(d => !d.signedByMe && !d.archivedAt).length;
  };

  assert('a laborer who has signed nothing owes both documents',
    await countFor(LAB_A) === 2, String(await countFor(LAB_A)));

  await call(sigHandler, LAB_A, {
    method: 'POST', body: { documentId: DOC1, fullName: 'J Hauser', acknowledged: true },
  });
  assert('  signing one takes it off the count', await countFor(LAB_A) === 1);
  assert('  and the count matches the Safety Center\'s own notice',
    await countFor(LAB_A) === await listCount(LAB_A));

  await call(sigHandler, LAB_A, {
    method: 'POST', body: { documentId: DOC2, fullName: 'J Hauser', acknowledged: true },
  });
  assert('  signing the rest clears it, so no badge is drawn', await countFor(LAB_A) === 0);

  // One man's count is his own. The bug this guards is the obvious one — a
  // WHERE that lost the user and started counting everybody's unsigned work.
  assert('another laborer still owes both', await countFor(LAB_B) === 2);

  // Archiving is how a supervisor takes a form off the crew's list. A tile that
  // kept counting it would send a man in to sign something that is not there.
  await call(docsHandler, SUPER, { method: 'DELETE', query: { id: DOC1 } });
  assert('an archived document stops being owed', await countFor(LAB_B) === 1);
  assert('  and the two still agree', await countFor(LAB_B) === await listCount(LAB_B));

  // Supervisors sign the tailgate they ran, so they are counted like anyone
  // else rather than being handed the report's numbers here.
  assert('a supervisor is counted as a signer, not shown the roster',
    await countFor(SUPER) === 1,
    JSON.stringify((await call(docsHandler, SUPER, { query: { action: 'count' } })).body));

  {
    const r = await call(docsHandler, SUPER, { query: { action: 'count' } });
    assert('  and the answer carries nothing but the number',
      Object.keys(r.body).join(',') === 'unsignedByMe', Object.keys(r.body).join(','));
  }

  // Asked on every division-picker load, so it must not quietly become the list
  // read: no document rows, no signature rows, no roster tally. The one other
  // read is the caller's own row, which is what access is decided on.
  {
    DB.calls.length = 0;
    await call(docsHandler, SUPER, { query: { action: 'count' } });
    const qs = DB.calls.map(c => c.q);
    assert('  in one count after the caller\'s own row, since every sign-in pays for it',
      qs.length === 2
      && USER_READ.test(qs[0])
      && /^SELECT COUNT\(\*\)::int AS unsigned_by_me/.test(qs[1]),
      `${qs.length} queries: ${qs.map(q => q.slice(0, 50)).join(' | ')}`);
  }

  {
    const r = await call(docsHandler, OFFICE, { query: { action: 'count' } });
    assert('somebody with no Safety Center gets no count either', r.statusCode === 403);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 8. The division picker
// ═══════════════════════════════════════════════════════════════════════════
function pickerTests() {
  console.log('\n[the tile carries the count out to where people look]');
  const page = read('divisions.html');

  // Two divisions, because a single-division account is sent straight into it
  // and never sees the picker at all.
  function openPicker({ unsignedByMe = 0, countOk = true } = {}) {
    const user = {
      username: 'jhauser', companyCode: COMPANY, companyName: 'Force Corp',
      divisionRoles: { safety: 'level1', timesheet: 'level1' }, isPlatformAdmin: false,
    };
    const calls = [];
    const dom = new JSDOM(page, {
      url: 'http://localhost/divisions.html',
      runScripts: 'dangerously',
      beforeParse(win) {
        win.localStorage.setItem('fct_token', 'test-token');
        win.localStorage.setItem('fct_user', JSON.stringify(user));
        win.fetch = url => {
          const u = String(url);
          calls.push(u);
          if (u.includes('action=count')) {
            return Promise.resolve({
              ok: countOk, status: countOk ? 200 : 500,
              json: () => Promise.resolve({ unsignedByMe }),
            });
          }
          // Answer verify with exactly the permissions already stored, so the
          // page does not decide they changed and reload out from under us.
          return Promise.resolve({
            ok: true, status: 200,
            json: () => Promise.resolve({ ok: true, user }),
          });
        };
      },
    });
    return { win: dom.window, doc: dom.window.document, calls };
  }

  // The badge is painted a couple of promise hops after the page is parsed —
  // the fetch, then reading the body. Drained as MICROTASKS rather than with a
  // setTimeout: a macrotask tick would also run the timers still pending in the
  // safety.html documents above, and one of those navigates, which puts a jsdom
  // warning on the console of a suite that is otherwise silent.
  const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

  const safetyCard = doc => [...doc.querySelectorAll('.card')]
    .find(c => (c.querySelector('.card-name') || {}).textContent === 'Safety Center');

  return (async () => {
    {
      const { doc, calls } = openPicker({ unsignedByMe: 3 });
      await settle();
      assert('the picker asks how many documents are waiting',
        calls.some(u => u.includes('/api/safety-documents?action=count')), calls.join(' | '));
      const card = safetyCard(doc);
      assert('  and the Safety tile is the one that gets the badge', !!card);
      const alert = card && card.querySelector('.card-alert');
      assert('  which says how many are waiting',
        !!alert && alert.textContent === '3 documents to sign',
        alert ? alert.textContent : 'no badge');
      // Above the CTA rather than after it: the last thing read before "Enter
      // System" should be the reason to.
      assert('  and sits above the way in',
        !!alert && alert.nextElementSibling
        && alert.nextElementSibling.classList.contains('card-cta'));
      const others = [...doc.querySelectorAll('.card')]
        .filter(c => c !== card && c.querySelector('.card-alert'));
      assert('  and no other division is badged', others.length === 0);
    }

    {
      const { doc } = openPicker({ unsignedByMe: 1 });
      await settle();
      const alert = safetyCard(doc).querySelector('.card-alert');
      assert('one document is a document, not 1 documents',
        !!alert && alert.textContent === '1 document to sign',
        alert ? alert.textContent : 'no badge');
    }

    {
      // Nothing owed is the normal state, and a tile that said "0 documents to
      // sign" would train people to ignore the one that matters.
      const { doc } = openPicker({ unsignedByMe: 0 });
      await settle();
      assert('a man who is up to date sees no badge at all',
        !safetyCard(doc).querySelector('.card-alert'));
    }

    {
      // The picker is how people get into every other division. A Safety
      // Center that is down must not take the whole page with it.
      const { doc } = openPicker({ unsignedByMe: 3, countOk: false });
      await settle();
      const card = safetyCard(doc);
      assert('a failed count leaves the tile working and unbadged',
        !!card && !card.querySelector('.card-alert')
        && !!card.querySelector('.card-cta'));
    }
  })();
}

// ═══════════════════════════════════════════════════════════════════════════
(async () => {
  await helperTests();
  await uploadTests();
  await signTests();
  await listAndReportTests();
  await agreementTests();
  await rateExclusionTests();
  await currentAccessTests();
  await fileTests();
  await pageTests();
  await tileCountTests();
  await pickerTests();
  wiringTests();

  Module._load = origLoad;
  console.log(`\n${'─'.repeat(40)}\n  ${passed} passed, ${failed} failed\n${'─'.repeat(40)}`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
