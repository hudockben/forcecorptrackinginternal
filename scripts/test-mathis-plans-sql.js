#!/usr/bin/env node
'use strict';
/**
 * Plan sets in the Mathis Library, end to end against a real Postgres:
 * api/lib/mathis-plans.js through the endpoint api/ai/mathis-library.js, the
 * three plan tables in neon-schema.sql, and the free first pass
 * (api/lib/doc-text.js extractLayout, api/lib/mathis-plan-sheet.js) over
 * synthetic sheets made by scripts/make-plan-fixtures.js.
 *
 * Run: node scripts/test-mathis-plans-sql.js
 *      PG_TEST_URL (default postgres://fct_test_user:test@127.0.0.1:5432/fct_plans_test)
 *      names the database, which must exist (owned by fct_test_user); this
 *      file applies auth-schema.sql and neon-schema.sql to it itself, twice,
 *      the way every deploy does. It creates and removes two companies of its
 *      own (PLNA, PLNB) and refuses a database whose name lacks "test".
 *
 * Nothing here reaches a model or the network: the scan reader (doc-ocr.js)
 * is replaced by one that fails the run if it is ever called.
 */

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const root = p => path.resolve(__dirname, '..', p);

process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-mathis-plans';
process.env.DATABASE_URL = 'postgres://plans:test@ep-plans-test.us-east-2.aws.neon.tech/neondb';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const section = name => console.log(`\n${name}`);

// The real driver with only its HTTP hop answered by the local Postgres.
const realNeon = require('@neondatabase/serverless');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');

const lib     = require(root('api/lib/mathis-library.js'));
const plans   = require(root('api/lib/mathis-plans.js'));
const handler = require(root('api/ai/mathis-library.js'));
const { makePlanFixtures, CONTACTS, STROKED } = require('./make-plan-fixtures');
const PDFLib  = require(root('vendor/pdf-lib.min.js'));

const CO = 'PLNA', CO2 = 'PLNB';
const PB = lib.PART_BYTES;
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

let ocrCalls = 0;
lib._deps.docOcr = () => ({ ocrDocument: async () => { ocrCalls++; throw new Error('the scan reader must never be reached'); } });

// Quiet while the endpoint runs (its failure paths log by design). Calls may
// overlap (two finishes at once), so the real console is kept once.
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

// ── No database: the scrub and the grouping on their own ────────────────
function pureSections() {
  const ps = require(root('api/lib/mathis-plan-sheet.js'));
  section('The contact scrub, by itself');
  const cases = [
    ['Avery Placeholder, P.E.  avery.placeholder@example.com', 'Avery Placeholder, P.E.  [contact removed]'],
    ['Office (412) 555-0147 ext. 12, fax 412.555.0199', 'Office [contact removed], fax [contact removed]'],
    ['+1 412-555-0123', '[contact removed]'],
    ['Phone: 555-0147 (front desk)', '[contact removed]'],
    ['Cell: call the site lead', '[contact removed]'],
    ['E-mail: see the cover sheet', '[contact removed]'],
    ['PE 000147', '[contact removed]'],
    ['P.E. No. 000147 and License No. 000233', '[contact removed] and [contact removed]'],
    ['Seal # 0001234', '[contact removed]'],
  ];
  const bad = cases.map(([a, want]) => [a, ps.scrubContacts(a).text, want]).filter(([, got, want]) => got !== want);
  assert('emails, phones, labelled contact lines and license or seal numbers become "[contact removed]"', bad.length === 0, JSON.stringify(bad));
  const keep = ['EXAMPLE CIVIL ENGINEERING, LLC', 'PROJECT ENGINEER', 'DATE: 12/16/2026', '8" PVC SDR 35 @ 0.50%', 'PE 3408 HDPE PIPE', 'STA 12+50.00 TO STA 14+00', 'C-101', 'ELEV 1,204.50', 'PIN 123-456-789-0001'];
  const touched = keep.filter(k => ps.scrubContacts(k).text !== k);
  assert('…firm names, roles, dates, pipe specs, stations, sheet numbers, elevations and parcel numbers stay', touched.length === 0, touched.join(' | '));
  // The forms a title block really uses, every value invented: the area
  // code in brackets with a dash after it, a slash after the area code,
  // spaces alone where only a phone number can be, and Pennsylvania's license
  // numbers with the letter on the end, bare or in the seal's wording.
  const more = [
    ['Office (412)-555-0100', 'Office [contact removed]'],
    ['412/555-0100', '[contact removed]'],
    ['412 555 0100', '[contact removed]'],
    ['+1 412 555 0100', '[contact removed]'],
    ['T: 412 555 0100', 'T: [contact removed]'],
    ['SAMPLETOWN, PA 15999 412 555 0100', 'SAMPLETOWN, PA 15999 [contact removed]'],
    ['LICENSE NO. PE012345E', '[contact removed]'],
    ['Lic. No. PE012345E', '[contact removed]'],
    ['PE012345E', '[contact removed]'],
    ['PA PE012345E', 'PA [contact removed]'],
    ['P.E. PE012345E', '[contact removed]'],
    ['PE-012345-E', '[contact removed]'],
    ['PLS SU075123E', '[contact removed]'],
    ['PROFESSIONAL LAND SURVEYOR SU075123E', 'PROFESSIONAL LAND SURVEYOR [contact removed]'],
    ['LA001234E', '[contact removed]'],
    ['REGISTERED PROFESSIONAL ENGINEER No. 080123', 'REGISTERED PROFESSIONAL ENGINEER [contact removed]'],
    ['ENGINEER No. 080123', 'ENGINEER [contact removed]'],
  ];
  const missed = more.map(([a, want]) => [a, ps.scrubContacts(a).text, want]).filter(([, got, want]) => got !== want);
  assert('…and so do (412)-555-0100, 412/555-0100, a spaced number on its own or labelled, and PE012345E-style licenses bare or in a seal', missed.length === 0, JSON.stringify(missed));
  const figures = ['NORTHING 412555.0100', 'QTY 125 150 1750', 'QTY 250 300 4500', 'ROW 100 200 3000', '1 250 300 4500 12.50', 'SERIAL 7245551234',
    'TAX MAP 0412-0555-0100', '1-800 GALLON TANK', 'PE4710', 'CITY ENGINEER 2026', 'NEW ORLEANS, LA 70112', 'REV 3 05-01-26', 'PERMIT NO. PAD650123'];
  const eaten = figures.filter(k => ps.scrubContacts(k).text !== k);
  assert('…while coordinates, rows of figures, serials, tax-map numbers, resin codes, years and ZIP codes stay', eaten.length === 0, eaten.join(' | '));
  const n = ps.scrubContacts('a@example.com\nPhone: 412-555-0147\nPE 000147').count;
  assert('…and every replacement is counted', n === 3, String(n));
  // A paving company's quantities and a drawing's callouts are not
  // contacts: seal and sealer quantities, a label word that only starts
  // like one (SEALANT, LICENSED), elevations with a one-letter label
  // (T.C., F.F.) and sheet references after a role. Every value invented.
  const quantities = ['CRACK SEAL 500 LF', 'JOINT SEALANT 250 LF', 'SEALER 1500 SF', 'SEAL 1500 SY', 'CRACK SEALING 2000 LF',
    'SEALS 100 EA', 'SEALANT 1234', 'CERT. 1500 SY', 'LICENSED 125', 'T.C. 812.4500', 'F.F. 125.5000', 'C. 125-1500',
    'SEE ARCHITECT A-1001', 'SEE ENGINEER S-1001', 'SEAL NOTE 12345', 'LICENSE 125 LF', 'L.S. 4500', 'MOBILIZATION 1 LS 4500',
    'TYPE M 412 555 0100', '3 412 555 0100 12.50', '412 555 1000 1250', 'MAP 412-555-0100-01', 'S-7890', 'PG 64-22'];
  const overScrubbed = quantities.filter(k => ps.scrubContacts(k).text !== k);
  assert('…while seal and sealer quantities, elevations with a one-letter label and sheet references after a role stay', overScrubbed.length === 0, overScrubbed.join(' | '));
  // Forms a title block or seal really uses that the first scrub missed.
  const seals = [
    ['PLS 8123', '[contact removed]'], ['P.L.S. 8123', '[contact removed]'], ['LS No. 4567', '[contact removed]'],
    ['RCE 54321', '[contact removed]'], ['R.C.E. 54321', '[contact removed]'], ['No. C54321', '[contact removed]'],
    ['No. C 54321', '[contact removed]'], ['C 54321 EXP. 12-31-27', '[contact removed] EXP. 12-31-27'],
    ['N.J. P.E. LIC. NO. 24GE04567800', 'N.J. P.E. LIC. NO. [contact removed]'], ['NJ PLS LIC. NO. 24GS04321000', 'NJ PLS LIC. NO. [contact removed]'],
    ['LICENSE NO. 24GE04567800', 'LICENSE NO. [contact removed]'], ['PROFESSIONAL ENGINEER NJ LIC. 24GE04567800', 'PROFESSIONAL ENGINEER NJ LIC. [contact removed]'],
    ['AR-012345', '[contact removed]'], ['(412) 555 - 0100', '[contact removed]'], ['412 - 555 - 0100', '[contact removed]'],
    ['1 412 555 0100', '[contact removed]'], ['M 412 555 0100', 'M [contact removed]'], ['SEAL NO. 012345', '[contact removed]'],
    ['Seal: 012345', '[contact removed]'], ['REG. NO. E-78901', '[contact removed]'],
  ];
  const sealsMissed = seals.map(([a, want]) => [a, ps.scrubContacts(a).text, want]).filter(([, got, want]) => got !== want);
  assert('…and surveyor, California and New Jersey license forms, phones with spaces around the dashes and a lone number with a leading 1 or a one-letter label go',
    sealsMissed.length === 0, JSON.stringify(sealsMissed));

  // The scrub is a line-by-line regular-expression pass in the request's own
  // process: on a long run with no spaces the email pattern backtracked in
  // time that grows with the square of the run (70,000 characters took
  // seconds, 700,000 took minutes, and nothing else in the process ran).
  section('The scrub on hostile text: never slow');
  const rep = (s, len) => s.repeat(Math.ceil(len / s.length)).slice(0, len);
  const hostile = {
    letters: rep('A', 70000), digits: rep('1', 70000), dotted: rep('a.b-c_d', 70000), dashes: rep('-', 70000),
    atDots: 'a@' + rep('b.', 69998), manyAts: rep('a@', 70000), lettersThenAt: rep('A', 69990) + '@sample.com',
  };
  const slow = [];
  for (const [name, s] of Object.entries(hostile)) {
    const t0 = process.hrtime.bigint();
    ps.scrubContacts(s);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (ms > 200) slow.push(`${name} ${Math.round(ms)} ms`);
  }
  assert('a 70,000-character line with no spaces (letters, digits, dots and dashes, at signs) scrubs in under 200 ms', slow.length === 0, slow.join(', '));
  const tidy = ps.scrubContacts(`${rep('B', 69990)} sample.person@example-civil.com`).text;
  assert('…and an email at the end of such a line still goes', tidy.endsWith(' [contact removed]') && !tidy.includes('@'), tidy.slice(-60));
  // Lines are capped at 2,000 characters, but a run of blanks that long made
  // the spaced-phone look-behinds (two \s* side by side) take seconds: 9 s.
  const blanks = {
    spaces: rep(' ', 2000) + 'x', labelThenSpaces: 'T' + rep(' ', 2000) + '412 555 0100',
    zipThenBlanks: rep('\t ', 1000) + 'PA 15222' + rep(' ', 2000) + 'z', nbsp: rep('\u00a0', 2000) + '412 555 0100',
  };
  const slowBlanks = [];
  for (const [name, s] of Object.entries(blanks)) {
    const t1 = process.hrtime.bigint();
    ps.scrubContacts(s);
    const ms = Number(process.hrtime.bigint() - t1) / 1e6;
    if (ms > 200) slowBlanks.push(`${name} ${Math.round(ms)} ms`);
  }
  assert('a 2,000-character run of blanks (spaces, tabs, no-break spaces) scrubs in under 200 ms', slowBlanks.length === 0, slowBlanks.join(', '));
  const spacedKept = ['T: 412 555 0100', 'PITTSBURGH, PA 15222 412 555 0100', 'M   412 555 0100', 'Tel.   412 555 0100']
    .filter(s => ps.scrubContacts(s).text.includes('555'));
  assert('…and a spaced phone number after a label or a ZIP still goes', spacedKept.length === 0, JSON.stringify(spacedKept));
  // The title block reads only its own strips, but a crafted sheet can fill
  // them: 20,000 runs, each on a baseline of its own, every one dated.
  const crowd = [];
  for (let i = 0; i < 20000; i++) crowd.push({ str: `R${i % 50} 12/0${(i % 9) + 1}/2026 NOTE ${i}`, x: 2100 + (i % 4) * 100, y: 10 + i * 0.085, w: 80, h: 0.05, angle: 0 });
  let t0 = Date.now();
  const crowded = ps.titleBlock({ width: 2592, height: 1728, rotate: 0, items: crowd });
  const crowdMs = Date.now() - t0;
  assert('a title block strip crowded with 20,000 one-run lines is read in under 1.5 s', crowdMs < 1500 && crowded && typeof crowded === 'object', `${crowdMs} ms`);
  const runOn = [];
  for (let i = 0; i < 20000; i++) runOn.push({ str: 'A'.repeat(18), x: 100 + i * 10, y: 800, w: 10, h: 6, angle: 0 });
  t0 = Date.now();
  const layer = ps.textLayer({ width: 2592, height: 1728, rotate: 0, items: runOn });
  const longest = Math.max(...layer.text.split('\n').map(l => l.length));
  assert('runs that join into one 360,000-character baseline come back as lines of at most 2,000 characters, every character kept',
    longest <= 2000 && layer.text.replace(/\s/g, '').length === 360000 && Date.now() - t0 < 1500, JSON.stringify({ longest, ms: Date.now() - t0 }));

  section('Grouping sheets into projects, by itself');
  const sh = (number, project, cover = false, scan = false) => ({ number, project, cover, scan });
  let g = ps.groupSheets([sh('C0.0', 'A', true), sh('C1.1', 'A'), sh('C1.2', 'A'), sh('C0.0', 'B', true), sh('C1.1', 'B')]);
  assert('a cover, numbers starting over and a new project title: two groups, clear', g.clear && g.groups.map(x => x.length).join('+') === '3+2', JSON.stringify(g));
  g = ps.groupSheets([sh('C1.1', 'A'), sh('C1.2', 'A'), sh('C1.1', 'A'), sh('C1.2', 'A')]);
  assert('numbers starting over alone (a reissued sheet) is not a new project', !g.clear && g.groups.length === 1 && g.maybeSeveral, JSON.stringify(g));
  g = ps.groupSheets([sh('C1.1', 'A'), sh('C1.2', 'B'), sh('C1.3', 'A')]);
  assert('…nor is one misread project title', !g.clear && g.groups.length === 1, JSON.stringify(g));
  g = ps.groupSheets([sh('C0.0', 'A', true), sh('C1.1', 'A'), sh(null, null, false, true), sh('C0.0', 'B', true), sh('C1.1', 'B')]);
  assert('a scan beside a boundary: kept as one set (a scan says nothing about itself)', !g.clear && g.groups.length === 1, JSON.stringify(g));
  const agreed = ps.agreedProjects([{ project: 'NORTH FIELD' }, { project: 'NORTH FIELD' }, { project: 'DETAIL A', candidates: ['NORTH FIELD'] }]);
  assert('a project title only one sheet read gives way to the one the others agree on', agreed[2] === 'NORTH FIELD', JSON.stringify(agreed));
  assert('sheet numbers: C-101, L-101, S2.01 and G-001 are; R 12, D4, NO. 3 and PE 3408 are not',
    ['C-101', 'L-101', 'S2.01', 'G-001', 'C0.0'].every(x => ps.sheetNumberIn(x)) && ['R 12', 'D4', 'NO. 3', 'PE 3408', 'STA 12'].every(x => !ps.sheetNumberIn(x)));
}

// ── No database: a crafted sheet through the whole first pass ───────────
// A sheet whose text layer joins into one very long baseline with no spaces
// (crafted, or a badly made PDF). The first pass scrubbed the whole text
// layer before cutting it to 60,000 characters, in the request's process:
// this 197,000-character line held it for some 20 s, every other request in
// the process with it.
async function hostileSheetSection() {
  section('A crafted sheet with one 200,000-character line: the first pass stays quick');
  const doc = await PDFLib.PDFDocument.create();
  const f1 = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  const f2 = await doc.embedFont(PDFLib.StandardFonts.Courier);
  const page = doc.addPage([36 * 72, 24 * 72]);
  const run = 'A'.repeat(2000);
  // pdf.js keeps some 658 characters of each 2,000 (what falls on the page): 300 runs make 197,000.
  for (let i = 0; i < 300; i++) page.drawText(run, { x: 100, y: 800, size: 6, font: i % 2 ? f2 : f1 });
  page.drawText('C-101', { x: 2450, y: 60, size: 24, font: f1 });
  page.drawText('GRADING PLAN', { x: 2300, y: 120, size: 14, font: f1 });
  page.drawText('Office 412.555.0188', { x: 2300, y: 160, size: 8, font: f1 });
  const buf = Buffer.from(await doc.save());
  const t0 = Date.now();
  const fp = await plans._test.firstPass(buf);
  const ms = Date.now() - t0;
  assert('its first pass finishes in seconds, not tens of seconds', ms < 8000, `${ms} ms`);
  assert('…keeps 60,000 characters and says it was cut, reads the title block, and scrubs the phone',
    fp.problem === null && fp.cut === true && fp.text.length <= plans.SHEET_TEXT_MAX && fp.block && fp.block.number === 'C-101'
      && !/555/.test(JSON.stringify(fp.block)), JSON.stringify({ problem: fp.problem, cut: fp.cut, len: fp.text && fp.text.length, block: fp.block }));
}

(async () => {
  pureSections();
  await hostileSheetSection();
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_plans_test';
  const dbName = (URL.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  const pgc = new Client({ connectionString: URL });
  await pgc.connect();
  const q = (text, values) => pgc.query(text, values).then(r => r.rows);

  // Every statement that touches a library or plan table carries the
  // caller's company, and no other.
  const EXPECT = { company: null, violations: [], count: 0 };
  function scopeCheck(text) {
    return params => {
      if (!/mathis_library_|mathis_plan_/.test(text) || !EXPECT.company) return;
      EXPECT.count++;
      const t = text.replace(/\s+/g, ' ').trim();
      let ok;
      if (/^INSERT INTO mathis_library_chunks/.test(t)) {
        const m = /SELECT \$\d+, \$(\d+), t\.n/.exec(t);
        ok = Boolean(m) && params[Number(m[1]) - 1] === EXPECT.company;
      } else if (/^INSERT INTO mathis_plan_merge_chunks/.test(t)) {
        const m = /SELECT \$\d+, \$(\d+), \$\d+, t\.n/.exec(t);
        ok = Boolean(m) && params[Number(m[1]) - 1] === EXPECT.company;
      } else {
        const hits = [...t.matchAll(/company_code\s*=\s*\$(\d+)/g)].map(m => params[Number(m[1]) - 1]);
        ok = hits.length > 0 && hits.every(x => x === EXPECT.company);
      }
      if (!ok) EXPECT.violations.push(t.slice(0, 120));
    };
  }
  let largestBody = 0;
  // While WATCH.on: the biggest single statement (or batch) sent, the
  // biggest answer read back, and the most sheets' text layers in one answer.
  const WATCH = { on: false, sent: 0, read: 0, texts: 0 };
  const textRowsOf = r => {
    const at = (r.fields || []).findIndex(f => f.name === 'text_layer');
    return at < 0 ? 0 : (r.rows || []).filter(row => row[at] != null && row[at] !== '').length;
  };
  // A network blip on the way to the database: the next `left` statements
  // matching `re` never arrive (as a dropped connection does).
  const FAULT = { re: null, left: 0 };
  // Something another request does just before the next statement matching
  // `re` reaches the database (once).
  const HOOK = { re: null, fn: null };
  // A transaction runs at the level the driver asks for (its
  // Neon-Batch-Isolation-Level header), else at TX.fallback — the database's
  // default, READ COMMITTED unless a test plays a database set otherwise.
  const TX = { fallback: null, seen: [] };
  const LEVELS = { ReadUncommitted: 'READ UNCOMMITTED', ReadCommitted: 'READ COMMITTED', RepeatableRead: 'REPEATABLE READ', Serializable: 'SERIALIZABLE' };
  const neonRows = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
  const RAW = { rowMode: 'array', types: { getTypeParser: () => v => v } };
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const batch = JSON.parse(init.body);
    largestBody = Math.max(largestBody, Buffer.byteLength(init.body));
    if (WATCH.on) WATCH.sent = Math.max(WATCH.sent, Buffer.byteLength(init.body));
    // sql.transaction: the driver sends { queries }, run in one transaction
    // on a connection of its own (READ COMMITTED, as Neon runs it).
    if (Array.isArray(batch.queries)) {
      for (const x of batch.queries) {
        if (FAULT.re && FAULT.left > 0 && FAULT.re.test(x.query)) { FAULT.left--; throw new TypeError('fetch failed'); }
        scopeCheck(x.query)(x.params || []);
      }
      const hd = init.headers || {};
      const asked = typeof hd.get === 'function' ? hd.get('Neon-Batch-Isolation-Level') : hd['Neon-Batch-Isolation-Level'];
      TX.seen.push(asked || null);
      const level = LEVELS[asked] || TX.fallback;
      const tx = new Client({ connectionString: URL });
      await tx.connect();
      try {
        await tx.query(level ? `BEGIN ISOLATION LEVEL ${level}` : 'BEGIN');
        const results = [];
        for (const x of batch.queries) {
          const res = await tx.query({ text: x.query, values: x.params, ...RAW });
          if (WATCH.on) WATCH.texts = Math.max(WATCH.texts, textRowsOf(res));
          results.push(neonRows(res));
        }
        await tx.query('COMMIT');
        const out = JSON.stringify({ results });
        if (WATCH.on) WATCH.read = Math.max(WATCH.read, Buffer.byteLength(out));
        return new Response(out, { status: 200, headers: { 'Content-Type': 'application/json' } });
      } catch (e) {
        await tx.query('ROLLBACK').catch(() => {});
        return new Response(JSON.stringify({ message: e.message, code: e.code }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      } finally { await tx.end().catch(() => {}); }
    }
    const { query, params } = batch;
    if (FAULT.re && FAULT.left > 0 && FAULT.re.test(query)) { FAULT.left--; throw new TypeError('fetch failed'); }
    if (HOOK.re && HOOK.re.test(query)) { const fn = HOOK.fn; HOOK.re = null; HOOK.fn = null; await fn(); }
    scopeCheck(query)(params || []);
    let body, status = 200;
    try {
      const r = await pgc.query({ text: query, values: params, rowMode: 'array', types: { getTypeParser: () => v => v } });
      if (WATCH.on) WATCH.texts = Math.max(WATCH.texts, textRowsOf(r));
      body = JSON.stringify({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
    } catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    if (WATCH.on) WATCH.read = Math.max(WATCH.read, Buffer.byteLength(body));
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };
  const sql = realNeon.neon(process.env.DATABASE_URL);

  async function call({ method = 'GET', query = {}, body, token } = {}) {
    EXPECT.company = token ? String(jwt.decode(token).companyCode).toUpperCase() : null;
    const res = mkRes();
    await quiet(() => handler({ method, headers: token ? { authorization: `Bearer ${token}` } : {}, query, body }, res));
    return res;
  }

  const fx = await makePlanFixtures();
  try {
    // ── The schema ───────────────────────────────────────────────────────
    section('The schema, the way every deploy applies it');
    {
      const statementsIn = file => fs.readFileSync(root(file), 'utf8')
        .split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
        .split(';').map(s => s.trim()).filter(Boolean);
      const all = [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')];
      const mine = all.filter(s => /mathis_plan_/.test(s));
      // Step 1's 8 statements, then the reader's (step 2): 2 ALTER TABLE …
      // ADD COLUMN IF NOT EXISTS (nothing else an ALTER may do) and 3 tables,
      // then the review's (PR 3): its table, its one-per-set unique index and
      // its queue index (scripts/test-plan-review-sql.js), then step 4's: the
      // reviews' job columns (an ALTER), the matches table and its unique
      // index (scripts/test-plan-link-sql.js).
      const addOnly = s => /^ALTER TABLE mathis_plan_\w+\s+ADD COLUMN IF NOT EXISTS /.test(s)
        && s.replace(/^ALTER TABLE mathis_plan_\w+\s+/, '').split(/,\s*(?=ADD\b)/).every(p => /^ADD COLUMN IF NOT EXISTS \w+\s+[A-Z]/.test(p.trim()));
      const alters = mine.filter(s => /^ALTER\b/.test(s));
      assert('the plan section: 19 statements, every one CREATE … IF NOT EXISTS or ALTER TABLE … ADD COLUMN IF NOT EXISTS',
        mine.length === 19 && alters.length === 3 && alters.every(addOnly)
          && mine.filter(s => !/^ALTER\b/.test(s)).every(s => /^CREATE (TABLE|(UNIQUE )?INDEX) IF NOT EXISTS/.test(s)), mine.map(s => s.slice(0, 50)).join(' | '));
      assert('…no CHECK, no DO block, no $$, no DROP, no ALTER but adding a column, no RENAME, no comment inside a statement',
        mine.every(s => !/\bCHECK\b|\$\$|^\s*DO\b|\bDROP\b|\bRENAME\b|\bTYPE\b|--/i.test(s) && (!/\bALTER\b/i.test(s) || addOnly(s))));
      assert('…the reader\'s new tables cascade: previews from their sheet, the spend and reader rows from their company',
        /sheet_id\s+BIGINT\s+PRIMARY KEY REFERENCES mathis_plan_sheets\(id\) ON DELETE CASCADE/.test(mine.find(s => /TABLE IF NOT EXISTS mathis_plan_previews /.test(s)) || '')
        && /company_code\s+TEXT\s+NOT NULL REFERENCES companies\(code\) ON DELETE CASCADE/.test(mine.find(s => /TABLE IF NOT EXISTS mathis_plan_spend /.test(s)) || '')
        && /company_code\s+TEXT\s+PRIMARY KEY REFERENCES companies\(code\) ON DELETE CASCADE/.test(mine.find(s => /TABLE IF NOT EXISTS mathis_plan_reader /.test(s)) || ''));
      assert('…every key cascades from the documents (sets, sheets) and sheets cascade to their parts',
        /doc_id\s+BIGINT\s+PRIMARY KEY REFERENCES mathis_library_docs\(id\) ON DELETE CASCADE/.test(mine[0])
        && /doc_id\s+BIGINT\s+NOT NULL REFERENCES mathis_library_docs\(id\) ON DELETE CASCADE/.test(mine.find(s => /TABLE IF NOT EXISTS mathis_plan_sheets /.test(s)) || '')
        && /sheet_id\s+BIGINT\s+NOT NULL REFERENCES mathis_plan_sheets\(id\) ON DELETE CASCADE/.test(mine.find(s => /mathis_plan_sheet_parts/.test(s)) || '')
        && /doc_id\s+BIGINT\s+NOT NULL REFERENCES mathis_library_docs\(id\) ON DELETE CASCADE/.test(mine.find(s => /TABLE IF NOT EXISTS mathis_plan_merge_chunks /.test(s)) || ''));
      const reader = mine.find(s => /TABLE IF NOT EXISTS mathis_plan_sheets /.test(s)) || '';
      assert('…the reader\'s columns are there now (no ALTER needed later)',
        ['attempts', 'next_try_at', 'claim_token', 'record', 'record_version', 'density', 'tokens_in', 'tokens_out', 'cost_cents', 'read_at', 'mode'].every(c => new RegExp(`\\b${c}\\b`).test(reader)));
      assert('…and it sits before the folders section, so that stays last',
        all.indexOf(mine[mine.length - 1]) < all.findIndex(s => /CREATE TABLE IF NOT EXISTS mathis_library_folders/.test(s)));
      let error = null;
      for (let pass = 1; pass <= 2 && !error; pass++) {
        for (const s of all) {
          try { await pgc.query(s); } catch (e) { error = `pass ${pass}: ${e.message} in ${s.slice(0, 80)}`; break; }
        }
      }
      assert('auth-schema.sql then neon-schema.sql apply twice, cleanly', !error, error);
    }

    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]);
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Plans A', '{turf}'), ($2, 'Plans B', '{turf}')", [CO, CO2]);
    const mkUser = async (company, username, divisionRoles, role = 'level1') => {
      const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
        VALUES ($1, $2, 'x', $3, $4) RETURNING id`, [username, company, role, divisionRoles ? JSON.stringify(divisionRoles) : null]);
      const id = Number(r[0].id);
      return { id, token: jwt.sign({ userId: id, username, companyCode: company }, process.env.JWT_SECRET) };
    };
    const U = {
      owner:  await mkUser(CO, 'pl-owner', { turf: 'level2', paving: 'level3' }, 'level2'),
      twin:   await mkUser(CO, 'pl-twin', { turf: 'level2', paving: 'level3' }, 'level2'),
      turfL1: await mkUser(CO, 'pl-turf1', { turf: 'level1' }),
      turfL3: await mkUser(CO, 'pl-turf3', { turf: 'level3' }, 'level3'),
      sales:  await mkUser(CO, 'pl-sales', { turf: 'sales' }),
      paving: await mkUser(CO, 'pl-paving', { paving: 'level1' }),
      admin:  await mkUser(CO, 'pl-admin', { paving: 'level1' }, 'admin'),
      other:  await mkUser(CO2, 'pl-other', { turf: 'admin', paving: 'level3' }, 'admin'),
      busy:   await mkUser(CO, 'pl-busy', { turf: 'level1' }),
      racer:  await mkUser(CO, 'pl-racer', { turf: 'level1' }),
    };

    const decl = files => files.map((f, i) => {
      const b = Buffer.isBuffer(f) ? f : fs.readFileSync(f);
      return { seq: i + 1, name: Buffer.isBuffer(f) ? `sheet-${i + 1}.pdf` : path.basename(f), sizeBytes: b.length, sha256: sha256(b) };
    });
    const bytesOf = f => (Buffer.isBuffer(f) ? f : fs.readFileSync(f));
    const start = (token, files, over = {}) => call({ method: 'POST', token, body: { action: 'plan_start', visibility: 'division', division: 'turf', minLevel: 'basic', sheets: decl(files), ...over } });
    const putSheet = async (token, id, seq, buf, onlyParts) => {
      const n = Math.ceil(buf.length / PB);
      let r;
      for (let k = 0; k < n; k++) {
        if (onlyParts && !onlyParts.includes(k)) continue;
        r = await call({ method: 'PUT', token, query: { id: String(id), sheet: String(seq), part: String(k) }, body: { data: buf.subarray(k * PB, (k + 1) * PB).toString('base64') } });
        if (r.statusCode !== 200) return r;
      }
      return r;
    };
    const uploadAll = async (token, id, files) => {
      let r;
      for (const [i, f] of files.entries()) { r = await putSheet(token, id, i + 1, bytesOf(f)); if (r.statusCode !== 200) return r; }
      return r;
    };
    const finish = (token, id) => call({ method: 'POST', token, body: { action: 'plan_finish', id } });
    const counts = async (company = CO) => (await q(`SELECT
        (SELECT count(*) FROM mathis_library_docs WHERE company_code = $1)::int AS docs,
        (SELECT count(*) FROM mathis_plan_sets WHERE company_code = $1)::int AS sets,
        (SELECT count(*) FROM mathis_plan_sheets WHERE company_code = $1)::int AS sheets,
        (SELECT count(*) FROM mathis_plan_sheet_parts WHERE company_code = $1)::int AS parts,
        (SELECT count(*) FROM mathis_library_chunks WHERE company_code = $1)::int AS chunks`, [company]))[0];

    // A sheet of more than two parts: a real drawing with a big attachment.
    const bigSheet = await (async () => {
      const doc = await PDFLib.PDFDocument.load(fs.readFileSync(fx.threeProject[1]));
      await doc.attach(crypto.randomBytes(Math.floor(4.5 * 1024 * 1024)), 'survey-points.bin', { mimeType: 'application/octet-stream' });
      return Buffer.from(await doc.save({ useObjectStreams: false }));
    })();
    // A sheet whose text layer runs past 60,000 characters.
    const denseSheet = await (async () => {
      const doc = await PDFLib.PDFDocument.create();
      const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
      const page = doc.addPage([36 * 72, 24 * 72]);
      for (let i = 0; i < 900; i++) {
        page.drawText(`${i} DENSE SCHEDULE ROW ${i}: PIPE RUN ${i} OF EIGHT INCH PERFORATED DRAIN PIPE`, { x: 40 + (i % 3) * 700, y: 1700 - Math.floor(i / 3) * 5.6, size: 4, font });
      }
      return Buffer.from(await doc.save({ useObjectStreams: false }));
    })();

    // ── Who may start one ────────────────────────────────────────────────
    section('Starting a plan set: who, how big, filed where');
    let r = await start(U.sales.token, fx.threeProject.slice(0, 2), { visibility: 'private' });
    assert('a sales login is refused (403) with the sentence', r.statusCode === 403 && r.body.error === "Sales logins can't add plan sets.", JSON.stringify(r.body));
    r = await start(U.owner.token, fx.threeProject.slice(0, 2), { minLevel: 'sales' });
    assert('filed for sales: 400 "A plan set can\'t be filed for sales."', r.statusCode === 400 && r.body.error === "A plan set can't be filed for sales.", JSON.stringify(r.body));
    r = await start(U.turfL1.token, fx.threeProject.slice(0, 2), { division: 'paving' });
    assert('a division the login does not hold: 403, as for any upload', r.statusCode === 403, JSON.stringify(r.body));
    r = await call({ method: 'POST', token: U.owner.token, body: { action: 'plan_start', visibility: 'private', sheets: decl(fx.threeProject.slice(0, 2)).map((x, i) => ({ ...x, seq: i ? 3 : 1 })) } });
    assert('seq must run 1..n with none missing (400)', r.statusCode === 400 && /1, 2, 3/.test(r.body.error), JSON.stringify(r.body));
    const fake = n => Array.from({ length: n }, (_, i) => ({ seq: i + 1, name: `s${i + 1}.pdf`, sizeBytes: 1000, sha256: 'a'.repeat(64) }));
    r = await call({ method: 'POST', token: U.owner.token, body: { action: 'plan_start', visibility: 'private', sheets: fake(201) } });
    assert('201 sheets: 413 with a sentence', r.statusCode === 413 && /200 sheets/.test(r.body.error), JSON.stringify(r.body));
    r = await call({ method: 'POST', token: U.owner.token, body: { action: 'plan_start', visibility: 'private', sheets: [{ seq: 1, name: 'huge.pdf', sizeBytes: lib.PLAN_MAX_SHEET_BYTES + 1, sha256: 'a'.repeat(64) }] } });
    assert('a sheet over 20 MB: 413 naming it', r.statusCode === 413 && /Sheet 1 \(huge\.pdf\)/.test(r.body.error) && /20 MB/.test(r.body.error), JSON.stringify(r.body));
    r = await call({ method: 'POST', token: U.owner.token, body: { action: 'plan_start', visibility: 'private', sheets: Array.from({ length: 16 }, (_, i) => ({ seq: i + 1, name: `b${i}.pdf`, sizeBytes: 19 * 1048576 + 1, sha256: 'a'.repeat(64) })) } });
    assert('a set over 300 MB: 413', r.statusCode === 413 && /300 MB/.test(r.body.error), JSON.stringify(r.body));
    r = await call({ method: 'POST', token: U.owner.token, body: { action: 'plan_start', visibility: 'private', sheets: [{ seq: 1, name: 'zero.pdf', sizeBytes: 0, sha256: 'a'.repeat(64) }] } });
    assert('an empty sheet: 400', r.statusCode === 400 && /empty/.test(r.body.error), JSON.stringify(r.body));
    r = await call({ method: 'POST', token: U.owner.token, body: { action: 'plan_start', visibility: 'private', sheets: fake(200) } });
    assert('exactly 200 sheets of 1,000 bytes is taken (200), each one part', r.statusCode === 200 && r.body.sheets.length === 200 && r.body.sheets.every(s => s.partCount === 1 && !s.done), JSON.stringify(r.body).slice(0, 200));
    await call({ method: 'DELETE', token: U.owner.token, query: { id: String(r.body.id) } });
    const c0 = await counts();
    assert('nothing at all is kept from a refused start', c0.docs === 0 && c0.sets === 0 && c0.sheets === 0, JSON.stringify(c0));

    // Folders: as any upload.
    const fr = await call({ method: 'POST', token: U.turfL3.token, body: { action: 'folder_create', name: 'Turf drawings', visibility: 'division', division: 'turf', minLevel: 'full' } });
    const folderFull = fr.body.folder && fr.body.folder.id;
    r = await start(U.owner.token, fx.threeProject.slice(0, 2), { folderId: folderFull });
    assert('a folder this login cannot read answers as no folder (404)', r.statusCode === 404 && r.body.error === 'No such folder.', JSON.stringify(r.body));
    r = await start(U.turfL3.token, fx.threeProject.slice(0, 2), { folderId: folderFull, minLevel: 'basic' });
    assert('filed more openly than its folder: 400, as for any upload', r.statusCode === 400, JSON.stringify(r.body));
    r = await start(U.turfL3.token, fx.threeProject.slice(0, 2), { folderId: folderFull, minLevel: 'full' });
    assert('into a folder it may use, filed within it: 200', r.statusCode === 200 && !r.body.resumed, JSON.stringify(r.body));
    const inFolder = r.body.id;
    const fRow = (await q('SELECT folder_id, kind, content_type, part_count, status FROM mathis_library_docs WHERE id = $1', [inFolder]))[0];
    assert('…the document is kind plans, application/x-plan-set, no parts of its own, uploading, in the folder',
      fRow && Number(fRow.folder_id) === folderFull && fRow.kind === 'plans' && fRow.content_type === 'application/x-plan-set' && fRow.part_count === 0 && fRow.status === 'uploading', JSON.stringify(fRow));
    await call({ method: 'DELETE', token: U.turfL3.token, query: { id: String(inFolder) } });

    // ── Parts, the check, the first pass ─────────────────────────────────
    section('Sheets arrive in parts; each is checked and read when its last part lands');
    const files = [...fx.threeProject.slice(0, 2), bigSheet, fx.threeProject[2]];
    r = await start(U.owner.token, files);
    assert('start: 200 { id, partBytes, resumed: false, sheets }', r.statusCode === 200 && r.body.partBytes === PB && r.body.resumed === false
      && r.body.sheets.map(s => s.partCount).join(',') === `1,1,${Math.ceil(bigSheet.length / PB)},1`, JSON.stringify(r.body));
    const idA = r.body.id;
    r = await call({ method: 'GET', token: U.turfL3.token, query: { id: String(idA) } });
    assert('an unfinished set is invisible to a colleague (404)', r.statusCode === 404);
    r = await call({ method: 'GET', token: U.owner.token, query: { id: String(idA) } });
    assert('…its owner sees it uploading, with plan meta, no download', r.statusCode === 200 && r.body.document.status === 'uploading' && r.body.document.plan && r.body.document.plan.stage === 'uploading' && r.body.document.downloadable === false, JSON.stringify(r.body));
    r = await putSheet(U.turfL3.token, idA, 1, bytesOf(files[0]));
    assert('somebody else\'s set answers as no upload (404)', r.statusCode === 404 && r.body.error === 'No such upload.', JSON.stringify(r.body));
    r = await call({ method: 'PUT', token: U.owner.token, query: { id: String(idA), sheet: '9', part: '0' }, body: { data: 'AAAA' } });
    assert('a sheet the set does not have: 400', r.statusCode === 400 && /sheet must be 1 to 4/.test(r.body.error), JSON.stringify(r.body));
    r = await call({ method: 'PUT', token: U.owner.token, query: { id: String(idA), sheet: '1', part: '0' }, body: { data: 'AAAA' } });
    assert('a part of the wrong length: 400 saying the length', r.statusCode === 400 && /should be \d+ bytes; it was 3/.test(r.body.error), JSON.stringify(r.body));
    r = await call({ method: 'PUT', token: U.owner.token, query: { id: String(idA), part: '0' }, body: { data: 'AAAA' } });
    assert('a part sent without a sheet number: 400', r.statusCode === 400 && /plan set/.test(r.body.error), JSON.stringify(r.body));

    r = await putSheet(U.owner.token, idA, 1, bytesOf(files[0]));
    assert('sheet 1 in one part: 200 { ok, sheet, part, sheetDone, sheetsDone, sheetCount }',
      r.statusCode === 200 && r.body.ok === true && r.body.sheet === 1 && r.body.part === 0 && r.body.sheetDone === true && r.body.sheetsDone === 1 && r.body.sheetCount === 4, JSON.stringify(r.body));
    // The big sheet: first part twice (it replaces), then a damaged last part.
    const nBig = Math.ceil(bigSheet.length / PB);
    r = await putSheet(U.owner.token, idA, 3, bigSheet, [0]);
    r = await putSheet(U.owner.token, idA, 3, bigSheet, [0]);
    assert('a part sent again replaces it (one row)', r.statusCode === 200 && r.body.sheetDone === false
      && (await q('SELECT count(*)::int AS n FROM mathis_plan_sheet_parts p JOIN mathis_plan_sheets s ON s.id = p.sheet_id WHERE s.doc_id = $1 AND s.seq = 3', [idA]))[0].n === 1, JSON.stringify(r.body));
    const damaged = Buffer.from(bigSheet);
    damaged[damaged.length - 10] ^= 0xff;
    // A check whose claim was taken over while it read (it went stale and a
    // part sent again took the sheet over): finding the bytes bad, it must
    // not clear the parts the newer check is reading.
    HOOK.re = /DELETE FROM mathis_plan_sheet_parts/;
    HOOK.fn = () => q("UPDATE mathis_plan_sheets SET status = 'checking', claim_token = 'taken-over', claimed_at = NOW() WHERE doc_id = $1 AND seq = 3", [idA]);
    r = await putSheet(U.owner.token, idA, 3, damaged, Array.from({ length: nBig - 1 }, (_, k) => k + 1));
    const tk = (await q("SELECT s.status, s.claim_token, (SELECT count(*)::int FROM mathis_plan_sheet_parts p WHERE p.sheet_id = s.id) AS parts FROM mathis_plan_sheets s WHERE s.doc_id = $1 AND s.seq = 3", [idA]))[0];
    assert('a damaged sheet whose check was taken over meanwhile: its parts and the newer claim are left alone (200, not done)',
      !HOOK.re && r.statusCode === 200 && r.body.sheetDone === false && tk.parts === nBig && tk.status === 'checking' && tk.claim_token === 'taken-over', JSON.stringify([r.statusCode, r.body, tk]));
    HOOK.re = null; HOOK.fn = null;
    await q("UPDATE mathis_plan_sheets SET status = 'uploading', claim_token = NULL, claimed_at = NULL WHERE doc_id = $1 AND seq = 3", [idA]);
    r = await putSheet(U.owner.token, idA, 3, damaged, Array.from({ length: nBig - 1 }, (_, k) => k + 1));
    assert('the last part of a damaged sheet: 422 "Sheet 3 didn\'t arrive intact. Send it again."', r.statusCode === 422 && r.body.error === "Sheet 3 didn't arrive intact. Send it again.", JSON.stringify(r.body));
    const s3 = (await q("SELECT s.status, (SELECT count(*)::int FROM mathis_plan_sheet_parts p WHERE p.sheet_id = s.id) AS parts FROM mathis_plan_sheets s WHERE s.doc_id = $1 AND s.seq = 3", [idA]))[0];
    assert('…and that sheet\'s parts are cleared, so it is simply sent again', s3.status === 'uploading' && s3.parts === 0, JSON.stringify(s3));
    r = await finish(U.owner.token, idA);
    assert('finishing with a sheet missing: 409 "Sheet 2 hasn\'t arrived yet."', r.statusCode === 409 && r.body.error === "Sheet 2 hasn't arrived yet.", JSON.stringify(r.body));
    r = await putSheet(U.owner.token, idA, 3, bigSheet);
    assert('sent again whole: stored', r.statusCode === 200 && r.body.sheetDone === true && r.body.sheetsDone === 2, JSON.stringify(r.body));

    // Resume: the same login, the same sheets and filing, within a day.
    r = await start(U.owner.token, files);
    assert('starting the same set again resumes it: same id, resumed, done for the sheets in',
      r.statusCode === 200 && r.body.id === idA && r.body.resumed === true && r.body.sheets.map(s => s.done).join(',') === 'true,false,true,false', JSON.stringify(r.body));
    r = await start(U.twin.token, files);
    assert('…another login with the same rights starting the same sheets gets a set of its own', r.statusCode === 200 && r.body.id !== idA && r.body.resumed === false, JSON.stringify(r.body));
    await call({ method: 'DELETE', token: U.twin.token, query: { id: String(r.body.id) } });
    r = await start(U.owner.token, files, { visibility: 'private' });
    assert('…filed differently, it is a new set', r.statusCode === 200 && r.body.id !== idA && r.body.resumed === false, JSON.stringify(r.body));
    await call({ method: 'DELETE', token: U.owner.token, query: { id: String(r.body.id) } });
    r = await start(U.owner.token, files.slice().reverse());
    assert('…the same sheets in another order, a new set', r.statusCode === 200 && r.body.id !== idA, JSON.stringify(r.body));
    await call({ method: 'DELETE', token: U.owner.token, query: { id: String(r.body.id) } });

    r = await uploadAll(U.owner.token, idA, files);
    assert('every sheet in', r.statusCode === 200 && r.body.sheetsDone === 4 && r.body.sheetCount === 4, JSON.stringify(r.body));
    const sh = await q('SELECT seq, status, sheet_number, sheet_title, project_title, revision, revision_date, width_pt, height_pt, rotation, scan, text_words, first_pass_ms FROM mathis_plan_sheets WHERE doc_id = $1 ORDER BY seq', [idA]);
    assert('the first pass read each sheet\'s number, title, project and latest revision from its title block',
      sh.length === 4 && sh.map(x => x.sheet_number).join(',') === 'G-001,C-101,C-101,C-102'
        && sh[1].sheet_title === 'EXISTING CONDITIONS PLAN' && sh.every(x => x.project_title === 'NORTH FIELD TURF REPLACEMENT')
        && sh.every(x => x.revision === '2' && x.revision_date === '12/01/2026') && sh.every(x => x.status === 'stored'), JSON.stringify(sh.map(x => [x.sheet_number, x.sheet_title, x.project_title, x.revision])));
    assert('…and its size: 36 × 24 in, not turned, not a scan, with words', sh.every(x => Math.round(x.width_pt) === 2592 && Math.round(x.height_pt) === 1728 && x.rotation === 0 && !x.scan && x.text_words > 50));

    // ── Rotated, 11 × 17, 30 × 42, a scan, a damaged file, too much text ──
    section('Every shape of sheet: turned, 11 × 17, 30 × 42, a scan, unreadable, too much text');
    const garbage = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(3000)]);
    const notPdf = Buffer.from('PK\u0003\u0004 this is a zip, not a sheet');
    const odd = [fx.rotated, fx.tabloid, fx.sheet30x42, fx.scan, garbage, notPdf, denseSheet];
    r = await start(U.owner.token, odd, { visibility: 'private', title: 'Odd sheets' });
    const idOdd = r.body.id;
    r = await uploadAll(U.owner.token, idOdd, odd);
    assert('a sheet that will not read never fails its upload (every PUT 200)', r.statusCode === 200 && r.body.sheetsDone === odd.length, JSON.stringify(r.body));
    const os2 = await q('SELECT seq, sheet_number, sheet_title, width_pt, height_pt, rotation, scan, problem, text_cut, length(text_layer) AS chars FROM mathis_plan_sheets WHERE doc_id = $1 ORDER BY seq', [idOdd]);
    const bySeq = n => os2.find(x => x.seq === n) || {};
    assert('a sheet stored turned (/Rotate 90) reads as shown: 36 × 24, its title block found', Math.round(bySeq(1).width_pt) === 2592 && bySeq(1).rotation === 90 && bySeq(1).sheet_number === 'C-301' && bySeq(1).sheet_title === 'GRADING PLAN', JSON.stringify(bySeq(1)));
    assert('an 11 × 17 drawing reads too', Math.round(bySeq(2).width_pt) === 1224 && bySeq(2).sheet_number === 'A-101' && bySeq(2).sheet_title === 'FIELD HOUSE FLOOR PLAN', JSON.stringify(bySeq(2)));
    assert('…and a 30 × 42', Math.round(bySeq(3).width_pt) === 3024 && bySeq(3).sheet_number === 'C-401' && bySeq(3).sheet_title === 'UTILITY PLAN', JSON.stringify(bySeq(3)));
    assert('a picture with no text layer is marked a scan', bySeq(4).scan === true && !bySeq(4).sheet_number, JSON.stringify(bySeq(4)));
    assert('a damaged PDF is kept with no text and a plain reason', !bySeq(5).chars && bySeq(5).problem && !/Error|undefined|Exception/.test(bySeq(5).problem), JSON.stringify(bySeq(5)));
    assert('…as is a file that is not a PDF', !bySeq(6).chars && /not a PDF/.test(bySeq(6).problem || ''), JSON.stringify(bySeq(6)));
    assert('a sheet with more than 60,000 characters of text keeps 60,000 and says so', bySeq(7).text_cut === true && bySeq(7).chars === 60000, JSON.stringify(bySeq(7)));
    assert('the scan reader was never reached', ocrCalls === 0);

    // A real scan of a 36 × 24 sheet at 300 ppi grey (the setting the owner is
    // advised to use) is one 10,800 × 7,200 picture. Its first pass must not
    // unpack it: three sheets go up at once, and their readers share 400 MB.
    const { bigScanPdf } = require('./make-plan-fixtures');
    const bigScan = await bigScanPdf();
    const ocrScan = await bigScanPdf({ ocrText: 'INVENTED FIELD HOUSE SCHEDULE\nROOM 101 STORAGE CLOSET NORTH\nROOM 102 OFFICE AND FIRST AID' });
    r = await start(U.owner.token, [bigScan, ocrScan], { visibility: 'private', title: 'Scanned sheets' });
    const idScan = r.body.id;
    r = await uploadAll(U.owner.token, idScan, [bigScan, ocrScan]);
    const scans = await q('SELECT seq, scan, problem, text_words, width_pt FROM mathis_plan_sheets WHERE doc_id = $1 ORDER BY seq', [idScan]);
    assert('a 36 × 24 sheet scanned at 300 ppi grey is stored as a scan, with no problem', r.statusCode === 200 && scans[0] && scans[0].scan === true && scans[0].problem === null && Math.round(scans[0].width_pt) === 2592, JSON.stringify(scans[0]));
    assert('…and a scanner-read copy (its words invisible over the picture) is a scan too: the picture decides', scans[1] && scans[1].scan === true && scans[1].problem === null && scans[1].text_words > 0, JSON.stringify(scans[1]));
    await call({ method: 'DELETE', token: U.owner.token, query: { id: String(idScan) } });
    const three = await Promise.all([bigScan, ocrScan, bigScan].map(b => plans._test.firstPass(Buffer.from(b))));
    assert('three scanned sheets\' first passes at once: every one a scan, none "too large to read"', three.every(x => x.scan === true && x.problem === null), JSON.stringify(three.map(x => [x.scan, x.problem])));

    // ── A check that fails part-way never leaves a sheet stuck ────────────
    section('A sheet whose check fails part-way can be sent again');
    {
      const pair = fx.threeProject.slice(0, 2).map(bytesOf);
      r = await start(U.owner.token, pair, { visibility: 'private', title: 'Blip' });
      const idBlip = r.body.id;
      await putSheet(U.owner.token, idBlip, 1, pair[0]);
      // The database out of reach for one statement while sheet 2 is checked.
      FAULT.re = /SELECT translate\(encode\(bytes, 'base64'\)/; FAULT.left = 1;
      r = await putSheet(U.owner.token, idBlip, 2, pair[1]);
      FAULT.re = null;
      const st = async () => (await q('SELECT status, claim_token FROM mathis_plan_sheets WHERE doc_id = $1 AND seq = 2', [idBlip]))[0];
      let row = await st();
      assert('a blip during the check: 503, which the page tries again — and the sheet is let go, not left "checking"',
        r.statusCode === 503 && row.status === 'uploading' && row.claim_token === null, JSON.stringify({ r: r.statusCode, row }));
      r = await putSheet(U.owner.token, idBlip, 2, pair[1]);
      assert('…the part sent again is checked and stored', r.statusCode === 200 && r.body.sheetDone === true && r.body.sheetsDone === 2, JSON.stringify(r.body));

      // A check whose request died without a word (claimed, never finished).
      await q("UPDATE mathis_plan_sheets SET status = 'checking', claim_token = 'gone', claimed_at = NOW() - INTERVAL '1 minute' WHERE doc_id = $1 AND seq = 2", [idBlip]);
      r = await putSheet(U.owner.token, idBlip, 2, pair[1]);
      assert('a check under way (claimed a minute ago): a part sent now waits its turn (409, code "checking", which the page waits on)',
        r.statusCode === 409 && /being checked just now/.test(r.body.error) && r.body.code === 'checking', JSON.stringify(r.body));
      await q("UPDATE mathis_plan_sheets SET claimed_at = NOW() - INTERVAL '30 minutes' WHERE doc_id = $1 AND seq = 2", [idBlip]);
      r = await start(U.owner.token, pair, { visibility: 'private', title: 'Blip' });
      row = await st();
      assert('…claimed half an hour ago and never finished: starting the same sheets again resumes, sheet 2 not done and let go',
        r.statusCode === 200 && r.body.id === idBlip && r.body.resumed === true && r.body.sheets[1].done === false && row.status === 'uploading' && row.claim_token === null, JSON.stringify({ b: r.body, row }));
      await q("UPDATE mathis_plan_sheets SET status = 'checking', claim_token = 'gone', claimed_at = NOW() - INTERVAL '30 minutes' WHERE doc_id = $1 AND seq = 2", [idBlip]);
      r = await putSheet(U.owner.token, idBlip, 2, pair[1]);
      assert('…and a part sent for it is taken over and checked', r.statusCode === 200 && r.body.sheetDone === true, JSON.stringify(r.body));
      r = await finish(U.owner.token, idBlip);
      assert('…so the set finishes', r.statusCode === 200 && r.body.sets.length === 1 && r.body.sets[0].sheetCount === 2, JSON.stringify(r.body));
      await call({ method: 'DELETE', token: U.owner.token, query: { id: String(idBlip) } });
    }

    // ── First passes one at a time; a reader stopped for memory ─────────
    // The readers of one process share one memory allowance (doc-text.js
    // PDF_MEMORY_BYTES): a big drawing's reader takes most of it, so two at
    // once had the biggest stopped and a good sheet stored unread. Plan reads
    // go one at a time here; a read stopped beside another reader in the
    // process (an ordinary upload's) is retried alone inside doc-text.js, and
    // what comes out of it is one of two answers: stopped beside others
    // still (err.shared: the server is busy, the page sends the part again)
    // or stopped alone (the sheet needs more memory than there is: kept with
    // a plain reason). The stand-in reader here gives either, on demand.
    section('First passes one at a time in a process; a reader stopped for memory');
    {
      const realDocText = lib._deps.docText;
      const real = realDocText();
      const budget0 = plans._deps.putBudgetMs;
      let running = 0, most = 0, mode = 'read', delay = 60;
      const seen = [];
      const memoryStop = shared => Object.assign(new Error(shared
        ? 'This PDF could not be read just now: the server was busy reading other large files at the same time. Try it again in a minute.'
        : 'This PDF is too large to read: its contents unpack to more than 400 MB. Split it into smaller files (or print it to a new PDF) and upload those.'), { userFacing: true, memory: true, shared });
      lib._deps.docText = () => Object.assign(Object.create(real), {
        extractLayout: async (buf, o) => {
          running++; most = Math.max(most, running);
          seen.push(o && o.timeMs);
          try {
            await new Promise(res => setTimeout(res, delay));
            if (mode === 'alone') throw memoryStop(false);
            if (mode === 'shared') throw memoryStop(true);
            return await real.extractLayout(buf, o);
          } finally { running--; }
        },
      });
      const trio = fx.threeProject.slice(3, 6).map(bytesOf);
      const sheetRows = async id => q('SELECT seq, status, claim_token, sheet_number, problem, text_words FROM mathis_plan_sheets WHERE doc_id = $1 ORDER BY seq', [id]);
      const timed = async fn => { const t0 = Date.now(); const res = await fn(); res.ms = Date.now() - t0; return res; };
      try {
        r = await start(U.owner.token, trio, { visibility: 'private', title: 'Three at once' });
        let idT = r.body.id;
        const puts = await Promise.all(trio.map((b, i) => putSheet(U.owner.token, idT, i + 1, b)));
        let rows = await sheetRows(idT);
        assert('three sheets\' last parts at once: every PUT 200, and their first passes ran one at a time',
          puts.every(x => x.statusCode === 200) && most === 1, JSON.stringify({ codes: puts.map(x => x.statusCode), most }));
        assert('…so every one was read: its number, its words, no problem (none stored "too large to read")',
          rows.length === 3 && rows.every(x => x.status === 'stored' && x.sheet_number && x.text_words > 0 && x.problem === null), JSON.stringify(rows));
        assert('…each read given the time the first pass may take, no more', seen.length === 3 && seen.every(x => x > 0 && x <= 60000), JSON.stringify(seen));
        await call({ method: 'DELETE', token: U.owner.token, query: { id: String(idT) } });

        // Stopped beside another reader in the process even when tried alone
        // (doc-text.js says so: err.shared): the server was busy, the sheet
        // was not too big. 503, the sheet let go; sent again, it is read.
        mode = 'shared';
        r = await start(U.owner.token, trio.slice(0, 1), { visibility: 'private', title: 'Beside an ordinary read' });
        idT = r.body.id;
        r = await putSheet(U.owner.token, idT, 1, trio[0]);
        rows = await sheetRows(idT);
        assert('a read stopped for memory beside other readers: 503 "busy", the sheet let go to be sent again, nothing stored "too large"',
          r.statusCode === 503 && r.body.error === 'The library is busy reading other sheets just now. Please try again.'
            && rows[0].status === 'uploading' && rows[0].claim_token === null && rows[0].problem === null, JSON.stringify({ c: r.statusCode, b: r.body, row: rows[0] }));
        mode = 'read';
        r = await putSheet(U.owner.token, idT, 1, trio[0]);
        rows = await sheetRows(idT);
        assert('…and its part sent again once the others are done is read and stored', r.statusCode === 200 && r.body.sheetDone === true
          && rows[0].status === 'stored' && rows[0].problem === null && rows[0].text_words > 0, JSON.stringify({ b: r.body, row: rows[0] }));
        await call({ method: 'DELETE', token: U.owner.token, query: { id: String(idT) } });

        // Stopped for memory reading alone: kept, with a sentence for a sheet
        // (a one-page sheet cannot be "split into smaller files").
        mode = 'alone';
        r = await start(U.owner.token, trio.slice(1, 2), { visibility: 'private', title: 'Too big for the reader' });
        idT = r.body.id;
        r = await putSheet(U.owner.token, idT, 1, trio[1]);
        rows = await sheetRows(idT);
        assert('a sheet stopped for memory reading alone: its upload still succeeds, the sheet kept with a plain reason',
          r.statusCode === 200 && rows[0].status === 'stored' && rows[0].problem === plans._test.SHEET_MEMORY, JSON.stringify({ b: r.body, row: rows[0] }));
        assert('…that never tells anyone to split a one-page sheet into smaller files', !/split/i.test(rows[0].problem || ''), rows[0].problem);
        r = await call({ method: 'GET', token: U.owner.token, query: { id: String(idT), sheets: '1' } });
        assert('…and the sheet list says so: no words, the reason', r.statusCode === 200 && r.body.sheets[0].words === 0 && r.body.sheets[0].scan === false && r.body.sheets[0].problem === plans._test.SHEET_MEMORY, JSON.stringify(r.body));
        r = await call({ method: 'GET', token: U.owner.token, query: { id: String(idT) } });
        assert('…and the set\'s meta counts it as not read (unread: 1), not as a scan', r.statusCode === 200 && r.body.document.plan.unread === 1 && r.body.document.plan.scans === 0, JSON.stringify(r.body.document && r.body.document.plan));
        await call({ method: 'DELETE', token: U.owner.token, query: { id: String(idT) } });

        // A long queue: a sheet that waits past the limit gives way (503,
        // which the page sends again) when the limit runs out — not when its
        // turn finally comes — and is let go, never left claimed.
        mode = 'read';
        delay = 2500;
        plans._deps.readQueueMs = 200;
        r = await start(U.owner.token, trio, { visibility: 'private', title: 'A long queue' });
        idT = r.body.id;
        const q3 = await Promise.all(trio.map((b, i) => timed(() => putSheet(U.owner.token, idT, i + 1, b))));
        rows = await sheetRows(idT);
        const busy = q3.filter(x => x.statusCode === 503);
        assert('three at once behind a slow read: the first is read, the ones that waited too long answer 503 in a sentence',
          q3.filter(x => x.statusCode === 200).length === 1 && busy.length === 2 && busy.every(x => x.body.error === 'The library is busy reading other sheets just now. Please try again.'),
          JSON.stringify(q3.map(x => [x.statusCode, x.body && x.body.error])));
        assert('…and they answer when the wait runs out, long before the slow read ahead of them is done', busy.length === 2 && busy.every(x => x.ms < 1500),
          JSON.stringify(q3.map(x => [x.statusCode, x.ms])));
        assert('…and those sheets are let go (uploading, no claim), not left being checked', rows.filter(x => x.status === 'stored').length === 1
          && rows.filter(x => x.status === 'uploading' && x.claim_token === null).length === 2, JSON.stringify(rows));
        plans._deps.readQueueMs = 150000;
        delay = 60;
        for (const x of rows.filter(y => y.status !== 'stored')) r = await putSheet(U.owner.token, idT, x.seq, trio[x.seq - 1]);
        rows = await sheetRows(idT);
        assert('…so their last parts sent again are read and stored', rows.every(x => x.status === 'stored' && x.problem === null && x.text_words > 0), JSON.stringify(rows));
        await call({ method: 'DELETE', token: U.owner.token, query: { id: String(idT) } });

        // The request's own time: a sheet's PUT has the function's 300 s in
        // all. With little of it left the queue is not waited on past the
        // point where a whole read would still fit, and a read is given only
        // the time that is left.
        delay = 2500;
        plans._deps.putBudgetMs = 60000 + 300;
        seen.length = 0;
        r = await start(U.owner.token, trio.slice(0, 2), { visibility: 'private', title: 'Little time left' });
        idT = r.body.id;
        const q2 = await Promise.all(trio.slice(0, 2).map((b, i) => timed(() => putSheet(U.owner.token, idT, i + 1, b))));
        assert('a request near the end of its time gives way in the queue (503) while a whole read would still fit, not after',
          q2.filter(x => x.statusCode === 200).length === 1 && q2.filter(x => x.statusCode === 503 && x.ms < 1500).length === 1, JSON.stringify(q2.map(x => [x.statusCode, x.ms])));
        assert('…and the read that ran was given no more than the time left', seen.length === 1 && seen[0] <= 60300, JSON.stringify(seen));
        delay = 60;
        plans._deps.putBudgetMs = 40000;
        seen.length = 0;
        rows = await sheetRows(idT);
        for (const x of rows.filter(y => y.status !== 'stored')) r = await putSheet(U.owner.token, idT, x.seq, trio[x.seq - 1]);
        assert('…a read started with 40 s left is given under 40 s', r.statusCode === 200 && seen.length === 1 && seen[0] < 40000 && seen[0] > 30000, JSON.stringify({ c: r.statusCode, seen }));
        await call({ method: 'DELETE', token: U.owner.token, query: { id: String(idT) } });
      } finally {
        lib._deps.docText = realDocText;
        plans._deps.readQueueMs = 150000;
        plans._deps.putBudgetMs = budget0;
      }
    }

    // ── Finishing one set that is not split ──────────────────────────────
    section('Finishing: chunks, honest headers, no contacts');
    r = await finish(U.owner.token, idOdd);
    assert('finish: 200 { sets: [one], split: false }, titled as given', r.statusCode === 200 && r.body.split === false && r.body.sets.length === 1 && r.body.sets[0].id === idOdd && r.body.sets[0].title === 'Odd sheets' && r.body.sets[0].sheetCount === 7, JSON.stringify(r.body));
    const ch = await q('SELECT chunk_no, page, body FROM mathis_library_chunks WHERE doc_id = $1 ORDER BY chunk_no', [idOdd]);
    assert('chunk 1 is the sheet index (no page): number, title, revision and date of every sheet',
      ch[0].chunk_no === 1 && ch[0].page === null && /Sheet index of the plan set "Odd sheets" \(7 sheets\)/.test(ch[0].body)
        && /Page 1: C-301 — GRADING PLAN, revision 2, dated 12\/01\/2026/.test(ch[0].body) && /Page 4: \(no number\) — \(no title read\), scan, not read yet/.test(ch[0].body), ch[0].body);
    const sheetChunks = ch.filter(x => x.page != null);
    assert('every sheet chunk names the set, the sheet and its page, and says text layer only',
      sheetChunks.filter(x => x.page === 1).every(x => x.body.startsWith('Plan set "Odd sheets", sheet C-301 — GRADING PLAN (page 1)') && x.body.includes('text layer only: notes and callouts drawn as lines on this sheet have not been read yet')), sheetChunks[0] && sheetChunks[0].body.slice(0, 300));
    assert('…a scan\'s says it has no text layer and nothing on it has been read', sheetChunks.filter(x => x.page === 4).length === 1 && /no text layer \(it is a scan\): nothing on this sheet has been read yet/.test(sheetChunks.find(x => x.page === 4).body), JSON.stringify(sheetChunks.filter(x => x.page === 4)));
    assert('…an unreadable sheet\'s says so, plainly', /its text could not be read/.test((sheetChunks.find(x => x.page === 5) || {}).body || '') && /not a PDF/.test((sheetChunks.find(x => x.page === 6) || {}).body || ''));
    assert('…a cut sheet\'s says only the first 60,000 characters were kept', /Only the first 60,000 characters of its text layer were kept/.test((sheetChunks.find(x => x.page === 7) || {}).body || ''));
    assert('…and its continuation chunks still name the sheet', sheetChunks.filter(x => x.page === 7).length > 10 && sheetChunks.filter(x => x.page === 7).every(x => x.body.startsWith('Plan set "Odd sheets"')));
    assert('notes drawn as lines are never in the text (they were not read)', !ch.some(x => STROKED.some(w => x.body.includes(w))));
    r = await call({ method: 'GET', token: U.owner.token, query: { id: String(idOdd) } });
    assert('its meta counts the scan (scans: 1) and the two sheets whose text could not be read (unread: 2)',
      r.statusCode === 200 && r.body.document.plan.scans === 1 && r.body.document.plan.unread === 2, JSON.stringify(r.body.document && r.body.document.plan));
    const docOdd = (await q('SELECT status, pages, text_chars, note FROM mathis_library_docs WHERE id = $1', [idOdd]))[0];
    assert('the set is ready, its pages the sheet count, its characters counted', docOdd.status === 'ready' && docOdd.pages === 7 && docOdd.text_chars === ch.reduce((n, x) => n + x.body.length, 0), JSON.stringify(docOdd));

    // ── The three-project upload: grouped, split ─────────────────────────
    section('Three projects in one upload: grouped and split');
    r = await start(U.owner.token, fx.threeProject, { title: 'Athletic fields bid set' });
    const id3 = r.body.id;
    r = await uploadAll(U.owner.token, id3, fx.threeProject);
    assert('twelve sheets in', r.statusCode === 200 && r.body.sheetsDone === 12, JSON.stringify(r.body));
    const before = await counts();
    const texts3 = (await q("SELECT count(*) FILTER (WHERE text_layer <> '')::int AS sheets, coalesce(sum(octet_length(text_layer)), 0)::int AS n FROM mathis_plan_sheets WHERE doc_id = $1", [id3]))[0];
    const knobs3 = { ...plans._deps };
    plans._deps.textBatchBytes = 1;
    Object.assign(WATCH, { on: true, sent: 0, read: 0, texts: 0 });
    let f1, f2;
    try {
      [f1, f2] = await Promise.all([finish(U.owner.token, id3), finish(U.owner.token, id3)]);
    } finally { WATCH.on = false; Object.assign(plans._deps, knobs3); }
    assert('finishing reads the sheets\' text a batch at a time (with the batch made one sheet, no answer holds two sheets\' text)',
      WATCH.texts === 1, JSON.stringify({ texts: WATCH.texts, read: WATCH.read, texts3 }));
    assert('two finishes at once: both 200, the same answer', f1.statusCode === 200 && f2.statusCode === 200 && JSON.stringify(f1.body) === JSON.stringify(f2.body), JSON.stringify([f1.body, f2.body]));
    const sets = f1.body.sets || [];
    assert('split into three sets of 5, 4 and 3 sheets, titled from each cover\'s project',
      f1.body.split === true && sets.length === 3 && sets.map(x => x.sheetCount).join('+') === '5+4+3'
        && sets.map(x => x.title).join(' | ') === fx.projects.join(' | ') && sets[0].id === id3, JSON.stringify(f1.body));
    const after = await counts();
    assert('…two new documents and sets, the twelve sheets moved, not copied', after.docs === before.docs + 2 && after.sets === before.sets + 2 && after.sheets === before.sheets, JSON.stringify({ before, after }));
    const split = await q('SELECT d.id, d.status, d.visibility, d.division, d.min_level, d.folder_id, d.title, ps.split_from, ps.split_index, ps.stage, (SELECT count(*)::int FROM mathis_plan_sheets s WHERE s.doc_id = d.id) AS n FROM mathis_library_docs d JOIN mathis_plan_sets ps ON ps.doc_id = d.id WHERE ps.split_from = $1 ORDER BY ps.split_index', [id3]);
    assert('…each filed as the upload was, ready, linked by split_from', split.length === 3 && split.every(x => x.status === 'ready' && x.stage === 'ready' && x.visibility === 'division' && x.division === 'turf' && x.min_level === 'basic' && Number(x.split_from) === id3), JSON.stringify(split));
    const again = await finish(U.owner.token, sets[1].id);
    const after2 = await counts();
    assert('finishing again (by any of the three ids) answers the same and writes nothing', again.statusCode === 200 && JSON.stringify(again.body) === JSON.stringify(f1.body) && JSON.stringify(after2) === JSON.stringify(after), JSON.stringify(again.body));
    const c2 = await q('SELECT page, body FROM mathis_library_chunks WHERE doc_id = $1 ORDER BY chunk_no', [sets[1].id]);
    assert('the second set\'s chunks number its sheets from page 1 and name it', c2[0].page === null && /"EAST TENNIS COURTS RESURFACING" \(4 sheets\)/.test(c2[0].body)
      && c2.filter(x => x.page != null).every(x => x.page >= 1 && x.page <= 4) && c2.some(x => x.body.startsWith('Plan set "EAST TENNIS COURTS RESURFACING", sheet L-101 — FENCING AND NET POST DETAILS (page 4)')), c2.map(x => x.body.slice(0, 90)).join('\n'));

    // ── Contacts never kept ──────────────────────────────────────────────
    section('Contacts removed before anything is stored or chunked');
    const allText = (await q(`SELECT string_agg(coalesce(text_layer, '') || ' ' || coalesce(title_block::text, '') || ' ' || coalesce(sheet_title, '') || ' ' || coalesce(project_title, ''), ' ') AS t FROM mathis_plan_sheets WHERE company_code = $1`, [CO]))[0].t;
    const allChunks = (await q("SELECT string_agg(body, ' ') AS t FROM mathis_library_chunks WHERE company_code = $1", [CO]))[0].t;
    const leaks = s => [...CONTACTS.phones, ...CONTACTS.emails, ...CONTACTS.licenses, '555-01', '000147', '000233', '@example.com'].filter(x => s.includes(x));
    assert('no invented phone, email or license number survives in any stored text layer or title block', leaks(allText).length === 0, leaks(allText).join(', '));
    assert('…nor in any chunk', leaks(allChunks).length === 0, leaks(allChunks).join(', '));
    assert('…they became "[contact removed]", and a labelled contact line went whole', allChunks.includes('[contact removed]') && !/Phone:/.test(allChunks) && !/mobile \d/.test(allChunks));
    assert('firm names and roles stay', allChunks.includes(CONTACTS.firm) && allText.includes(CONTACTS.firm));
    const scrubbed = await q('SELECT min(scrubbed)::int AS lo FROM mathis_plan_sheets WHERE doc_id = ANY($1::bigint[])', [sets.map(x => x.id)]);
    assert('every sheet counted its replacements', scrubbed[0].lo >= 5, JSON.stringify(scrubbed));

    // ── The list, meta and the sheet list under the read rule ────────────
    section('What the page sees: meta, limits, the sheet list');
    r = await call({ method: 'GET', token: U.turfL1.token });
    const listed = (r.body.documents || []).filter(d => d.kind === 'plans');
    const m0 = listed.find(d => d.id === sets[0].id);
    assert('a colleague who may read them sees the three sets, each with plan meta and no download',
      listed.length === 3 && m0 && m0.plan && m0.plan.stage === 'ready' && m0.plan.sheetCount === 5 && m0.plan.scans === 0 && m0.plan.unread === 0 && m0.plan.splitFrom === id3
        && m0.plan.textOnly === true && m0.plan.splitSiblings.join(',') === [sets[1].id, sets[2].id].join(',') && m0.downloadable === false && m0.partCount === 0, JSON.stringify(m0));
    assert('…documents that are not plan sets carry plan: null', (r.body.documents || []).filter(d => d.kind !== 'plans').every(d => d.plan === null));
    assert('the limits say what a plan set may be, and that this login may add one', r.body.limits && r.body.limits.plans && r.body.limits.plans.maxSheets === 200 && r.body.limits.plans.maxSheetBytes === 20971520 && r.body.limits.plans.maxSetBytes === 314572800 && r.body.limits.plans.canAdd === true, JSON.stringify(r.body.limits && r.body.limits.plans));
    r = await call({ method: 'GET', token: U.sales.token });
    assert('…a sales login may not', r.statusCode === 200 && r.body.limits.plans.canAdd === false && !(r.body.documents || []).some(d => d.kind === 'plans'), JSON.stringify(r.body.limits && r.body.limits.plans));
    r = await call({ method: 'GET', token: U.sales.token, query: { probe: '1' } });
    assert('…and the probe says the same', r.statusCode === 200 && r.body.limits.plans.canAdd === false);
    r = await call({ method: 'GET', token: U.turfL1.token, query: { id: String(sets[1].id), sheets: '1' } });
    const shs = r.body.sheets || [];
    assert('GET ?id&sheets=1: every sheet with its number, title, revision, project, words, size, text only',
      r.statusCode === 200 && shs.length === 4 && shs.map(x => x.page).join(',') === '1,2,3,4' && shs[3].number === 'L-101' && shs[3].title === 'FENCING AND NET POST DETAILS'
        && shs.every(x => x.revision === '2' && x.revisionDate === '12/01/2026' && x.project === 'EAST TENNIS COURTS RESURFACING' && x.words > 50 && x.sizeBytes > 1000 && x.scan === false && x.textOnly === true && x.problem === null), JSON.stringify(shs[3]));
    assert('…and the file each sheet came from, as the upload named it (the page shows it for a sheet with no number or title read)',
      shs.map(x => x.name).join(',') === '06-east-G-001.pdf,07-east-C-101.pdf,08-east-C-102.pdf,09-east-L-101.pdf', JSON.stringify(shs.map(x => x.name)));
    r = await call({ method: 'GET', token: U.paving.token, query: { id: String(sets[1].id), sheets: '1' } });
    const r404 = await call({ method: 'GET', token: U.paving.token, query: { id: '987654321', sheets: '1' } });
    assert('a login that may not read the set gets 404, exactly as for no set', r.statusCode === 404 && r404.statusCode === 404 && r.body.error === r404.body.error, JSON.stringify([r.body, r404.body]));
    r = await call({ method: 'GET', token: U.other.token, query: { id: String(sets[1].id), sheets: '1' } });
    assert('…as does another company, whatever its rights', r.statusCode === 404);

    // ── Mathis: search and read ──────────────────────────────────────────
    section('Mathis reaches plan text: capped per set and per sheet, no download');
    const authzOf = async u => { const row = (await q('SELECT id, username, company_code, role, division_roles FROM users WHERE id = $1', [u.id]))[0]; return { userId: Number(row.id), username: row.username, companyCode: row.company_code, role: row.role, divisionRoles: row.division_roles, allowedDivisions: [], isPlatformAdmin: false }; };
    const a1 = await authzOf(U.turfL1);
    EXPECT.company = CO;
    const found = await lib.searchLibrary(sql, a1, 'contractor verify existing conditions', { limit: 25 });
    const per = new Map(), perSheet = new Map();
    for (const x of found.results) { per.set(x.documentId, (per.get(x.documentId) || 0) + 1); perSheet.set(`${x.documentId}:${x.page}`, (perSheet.get(`${x.documentId}:${x.page}`) || 0) + 1); }
    assert('a phrase on every sheet: results from each set, at most 4 per set and 2 per sheet',
      found.results.length > 0 && per.size === 3 && [...per.values()].every(n => n <= 4) && [...perSheet.values()].every(n => n <= 2), JSON.stringify([...per.entries()]));
    assert('…every plan result says downloadable: false and pageLabel sheet', found.results.every(x => x.downloadable === false && x.pageLabel === 'sheet' && x.kind === 'plans'));
    const words = await lib.searchLibrary(sql, a1, 'zzqx contractor', { limit: 25 });
    assert('…and the fallback word match keeps the same caps', words.results.length > 0 && words.matchedBy === 'words' && (() => { const m = new Map(); for (const x of words.results) m.set(x.documentId, (m.get(x.documentId) || 0) + 1); return [...m.values()].every(n => n <= 4); })(), JSON.stringify(words.results.map(x => x.documentId)));
    const read = await lib.readDocument(sql, a1, sets[0].id, { maxChars: 30000 });
    assert('reading a set gives the index first, then the sheets with their headers', read && read.text.startsWith('Sheet index of the plan set "NORTH FIELD TURF REPLACEMENT" (5 sheets)')
      && read.text.includes('[sheet 1]\nPlan set "NORTH FIELD TURF REPLACEMENT", sheet G-001 — COVER SHEET (page 1) — text layer only') && read.document.plan && read.document.downloadable === false, read && read.text.slice(0, 400));
    // An ordinary document beside them: its results are as they always were.
    const txt = Buffer.from('Memo: the contractor shall verify existing conditions at the north field before mobilizing.');
    r = await call({ method: 'POST', token: U.owner.token, body: { action: 'start', filename: 'memo.txt', sizeBytes: txt.length, sha256: sha256(txt), visibility: 'division', division: 'turf', minLevel: 'basic' } });
    await call({ method: 'PUT', token: U.owner.token, query: { id: String(r.body.id), part: '0' }, body: { data: txt.toString('base64') } });
    const memo = await call({ method: 'POST', token: U.owner.token, body: { action: 'finish', id: r.body.id } });
    const tools = require(root('api/lib/mathis-tools.js'));
    EXPECT.company = CO;
    const dig = await tools.runTool({ sql, authz: a1 }, 'search_library', { query: 'contractor verify existing conditions', limit: 25 });
    const res = (dig.digest && dig.digest.results) || [];
    const memoHit = res.find(x => x.documentId === (memo.body.document && memo.body.document.id));
    assert('search_library\'s digest: plan results say downloadable: false, an ordinary document\'s result has no such key',
      memoHit && !('downloadable' in memoHit) && res.filter(x => x.kind === 'plans').length > 0 && res.filter(x => x.kind === 'plans').every(x => x.downloadable === false), JSON.stringify(res.map(x => [x.documentId, x.kind, x.downloadable])));
    await call({ method: 'DELETE', token: U.owner.token, query: { id: String(memo.body.document && memo.body.document.id) } });

    // ── Refusals of the ordinary paths ───────────────────────────────────
    section('The ordinary paths refuse a plan set, and re-filing keeps it off sales');
    r = await call({ method: 'POST', token: U.owner.token, body: { action: 'finish', id: sets[0].id } });
    assert('finish (the ordinary one) on a plan set: 409 "Plan sets are read by the plan reader."', r.statusCode === 409 && r.body.error === 'Plan sets are read by the plan reader.', JSON.stringify(r.body));
    r = await call({ method: 'POST', token: U.owner.token, body: { action: 'reread', id: sets[0].id } });
    assert('reread on a plan set: the same 409', r.statusCode === 409 && r.body.error === 'Plan sets are read by the plan reader.', JSON.stringify(r.body));
    r = await call({ method: 'GET', token: U.owner.token, query: { id: String(sets[0].id), part: '0' } });
    assert('no download of a plan set (409)', r.statusCode === 409, JSON.stringify(r.body));
    r = await call({ method: 'PATCH', token: U.owner.token, query: { id: String(sets[2].id) }, body: { minLevel: 'sales' } });
    assert('re-filed for sales: 400 "A plan set can\'t be filed for sales."', r.statusCode === 400 && r.body.error === "A plan set can't be filed for sales.", JSON.stringify(r.body));
    // The first set re-filed out of a colleague's reach: the other
    // sets' plan meta must not hand them its id, as splitFrom or a sibling.
    r = await call({ method: 'PATCH', token: U.owner.token, query: { id: String(sets[0].id) }, body: { visibility: 'private' } });
    assert('(the first set re-filed as private)', r.statusCode === 200, JSON.stringify(r.body));
    r = await call({ method: 'GET', token: U.turfL1.token, query: { id: String(sets[0].id) } });
    const hid = r.statusCode;
    r = await call({ method: 'GET', token: U.turfL1.token, query: { id: String(sets[1].id) } });
    const pm = r.body.document && r.body.document.plan;
    assert('a colleague cannot read it (404), and set 2\'s plan meta names neither it nor its id',
      hid === 404 && r.statusCode === 200 && pm && pm.splitFrom === null && pm.splitSiblings.join(',') === String(sets[2].id), JSON.stringify(pm));
    r = await call({ method: 'GET', token: U.owner.token, query: { id: String(sets[1].id) } });
    assert('…while a login who may read it still sees splitFrom', r.body.document && r.body.document.plan && r.body.document.plan.splitFrom === id3, JSON.stringify(r.body.document && r.body.document.plan));
    r = await call({ method: 'PATCH', token: U.owner.token, query: { id: String(sets[0].id) }, body: { visibility: 'division', division: 'turf', minLevel: 'basic' } });
    assert('(filed back as it was)', r.statusCode === 200, JSON.stringify(r.body));

    // ── Merge back ───────────────────────────────────────────────────────
    section('Merging the split sets back into one');
    r = await call({ method: 'POST', token: U.turfL1.token, body: { action: 'plan_merge', id: sets[1].id } });
    assert('a login who can read but not change them all: 403', r.statusCode === 403, JSON.stringify(r.body));
    r = await call({ method: 'PATCH', token: U.owner.token, query: { id: String(sets[2].id) }, body: { visibility: 'private' } });
    assert('(one set re-filed after the split)', r.statusCode === 200, JSON.stringify(r.body));
    r = await call({ method: 'POST', token: U.owner.token, body: { action: 'plan_merge', id: sets[1].id } });
    assert('merging with one re-filed since the split: 409 with a sentence naming it', r.statusCode === 409 && /WEST TRACK RENOVATION" was re-filed or moved/.test(r.body.error), JSON.stringify(r.body));
    r = await call({ method: 'PATCH', token: U.owner.token, query: { id: String(sets[2].id) }, body: { visibility: 'division', division: 'turf', minLevel: 'basic' } });
    assert('(filed back as it was)', r.statusCode === 200, JSON.stringify(r.body));
    const preMerge = await counts();
    // Watched with the batches made small (a sheet's text a read, two chunks
    // a write): no statement carries every chunk, no answer every sheet's text.
    const knobs = { ...plans._deps };
    Object.assign(plans._deps, { textBatchBytes: 1, mergeBatchChunks: 2 });
    Object.assign(WATCH, { on: true, sent: 0, read: 0, texts: 0 });
    try {
      r = await call({ method: 'POST', token: U.owner.token, body: { action: 'plan_merge', id: sets[2].id } });
    } finally { WATCH.on = false; Object.assign(plans._deps, knobs); }
    const merged = r.body.document;
    const chunkBytes = (await q('SELECT coalesce(sum(octet_length(body)), 0)::int AS n FROM mathis_library_chunks WHERE doc_id = $1', [id3]))[0].n;
    const staged = (await q('SELECT count(*)::int AS n FROM mathis_plan_merge_chunks').catch(e => [{ n: e.message }]))[0].n;
    assert('the merge writes its chunks a batch at a time and reads the sheets\' text a batch at a time (no statement or answer holds them all), leaving nothing staged',
      r.statusCode === 200 && WATCH.sent < chunkBytes / 2 && WATCH.texts === 1 && staged === 0, JSON.stringify({ sent: WATCH.sent, chunkBytes, texts: WATCH.texts, read: WATCH.read, staged }));
    assert('filed back as it was, any of the three merges them: 200 { document }, one set of twelve sheets',
      r.statusCode === 200 && merged && merged.id === id3 && merged.plan && merged.plan.sheetCount === 12 && merged.plan.splitFrom === null && merged.plan.splitSiblings.length === 0 && merged.title === 'Athletic fields bid set', JSON.stringify(merged));
    const postMerge = await counts();
    assert('…the other two documents are gone, the sheets kept', postMerge.docs === preMerge.docs - 2 && postMerge.sets === preMerge.sets - 2 && postMerge.sheets === preMerge.sheets, JSON.stringify({ preMerge, postMerge }));
    const cm = await q('SELECT chunk_no, page, body FROM mathis_library_chunks WHERE doc_id = $1 ORDER BY chunk_no', [id3]);
    // The reader's numbering (step 2): the index at 1.. with no page, sheet
    // seq k at k*1000 + 0, 1, 2 … with no gap, every page 1 to 12 in order.
    const seqOfPage = new Map((await q('SELECT seq, row_number() OVER (ORDER BY seq)::int AS page FROM mathis_plan_sheets WHERE doc_id = $1', [id3])).map(x => [Number(x.page), Number(x.seq)]));
    const idx = cm.filter(x => x.page === null), body = cm.filter(x => x.page !== null);
    const numberedBySheet = body.every(x => {
      const k = seqOfPage.get(Number(x.page));
      const mine = body.filter(y => y.page === x.page);
      return k != null && x.chunk_no >= k * 1000 && x.chunk_no < (k + 1) * 1000 && mine.every((y, j) => y.chunk_no === k * 1000 + j);
    });
    assert('…its chunks rebuilt: one index of twelve, pages 1 to 12, the index numbered from 1 with no gap and each sheet from its seq × 1000 with no gap',
      cm[0].chunk_no === 1 && /\(12 sheets\)/.test(cm[0].body) && Math.max(...cm.map(x => x.page || 0)) === 12
        && idx.length > 0 && idx.every((x, i) => x.chunk_no === i + 1) && cm.slice(0, idx.length).every(x => x.page === null)
        && numberedBySheet && new Set(body.map(x => x.page)).size === 12
        && body.every((x, i) => i === 0 || x.page >= body[i - 1].page),
      cm.slice(0, 2).map(x => x.body.slice(0, 80)).join(' / ') + ' ' + JSON.stringify(cm.map(x => [x.chunk_no, x.page])));
    Object.assign(WATCH, { on: true, sent: 0, read: 0, texts: 0 });
    try {
      r = await call({ method: 'GET', token: U.owner.token, query: { id: String(id3), sheets: '1' } });
    } finally { WATCH.on = false; }
    assert('the sheet list reads no sheet\'s text', r.statusCode === 200 && r.body.sheets.length === 12 && WATCH.texts === 0, JSON.stringify({ texts: WATCH.texts, n: r.body.sheets && r.body.sheets.length }));
    r = await call({ method: 'POST', token: U.owner.token, body: { action: 'plan_merge', id: id3 } });
    assert('merging a set that is not split: 409', r.statusCode === 409, JSON.stringify(r.body));
    r = await finish(U.owner.token, id3);
    assert('finish after the merge answers the merged set', r.statusCode === 200 && r.body.split === false && r.body.sets.length === 1 && r.body.sets[0].sheetCount === 12, JSON.stringify(r.body));

    // ── Merge back: only what the login can see, titled from it ──────────
    section('Merging back leaves out a set the login cannot see, and is titled from the sets it merges');
    const splitAgain = async () => {
      let x = await start(U.owner.token, fx.threeProject);   // no title given
      const id = x.body.id;
      await uploadAll(U.owner.token, id, fx.threeProject);
      x = await finish(U.owner.token, id);
      return x.statusCode === 200 && x.body.split === true && x.body.sets.length === 3 ? x.body.sets : null;
    };
    const setsD = await splitAgain();
    assert('(another upload of the three projects, no title given, split into three)', Boolean(setsD), JSON.stringify(setsD));
    r = await call({ method: 'DELETE', token: U.owner.token, query: { id: String(setsD[2].id) } });
    r = await call({ method: 'POST', token: U.owner.token, body: { action: 'plan_merge', id: setsD[0].id } });
    const md = r.body.document;
    const mdIndex = md ? (await q('SELECT body FROM mathis_library_chunks WHERE doc_id = $1 AND chunk_no = 1', [md.id]))[0] : null;
    assert('one set deleted, the other two merged: titled from those two, not naming the deleted one',
      r.statusCode === 200 && md && md.plan.sheetCount === 9 && md.title === `${fx.projects[0]} / ${fx.projects[1]}`
        && mdIndex && !mdIndex.body.includes(fx.projects[2]) && mdIndex.body.includes('(9 sheets)'), JSON.stringify([r.statusCode, md && md.title, mdIndex && mdIndex.body.slice(0, 160)]));
    const setsH = await splitAgain();
    assert('(and again)', Boolean(setsH), JSON.stringify(setsH));
    r = await call({ method: 'PATCH', token: U.owner.token, query: { id: String(setsH[0].id) }, body: { visibility: 'private' } });
    const hiddenH = (await call({ method: 'GET', token: U.turfL3.token, query: { id: String(setsH[0].id) } })).statusCode;
    r = await call({ method: 'POST', token: U.turfL3.token, body: { action: 'plan_merge', id: setsH[1].id } });
    const mh = r.body.document;
    assert('a login who can change two of the sets and cannot see the third merges those two (200), as if the third were not there',
      hiddenH === 404 && r.statusCode === 200 && mh && mh.id === setsH[1].id && mh.plan.sheetCount === 7 && mh.plan.splitFrom === null && mh.plan.splitSiblings.length === 0
        && mh.title === `${fx.projects[1]} / ${fx.projects[2]}`, JSON.stringify([hiddenH, r.statusCode, r.body.error, mh && mh.title, mh && mh.plan]));
    const leftH = await q('SELECT d.title, d.visibility, (SELECT count(*)::int FROM mathis_plan_sheets s WHERE s.doc_id = d.id) AS n FROM mathis_library_docs d WHERE d.id = $1', [setsH[0].id]);
    assert('…the set it could not see is left as it was', leftH.length === 1 && leftH[0].n === 5 && leftH[0].title === fx.projects[0] && leftH[0].visibility === 'private', JSON.stringify(leftH));
    r = await call({ method: 'POST', token: U.owner.token, body: { action: 'plan_merge', id: setsH[0].id } });
    assert('…and merging that one now finds nothing to merge with: 409, the "gone" sentence', r.statusCode === 409 && /are gone, so there is nothing to merge back/.test(r.body.error), JSON.stringify(r.body));

    // ── Unclear grouping: kept as one ────────────────────────────────────
    section('A grouping that is not clear keeps one set');
    const unclear = [fx.threeProject[0], fx.threeProject[1], fx.threeProject[5]];   // a lone sheet after the second cover
    r = await start(U.owner.token, unclear, { visibility: 'private' });
    const idU = r.body.id;
    await uploadAll(U.owner.token, idU, unclear);
    r = await finish(U.owner.token, idU);
    const noteU = (await q('SELECT note FROM mathis_library_docs WHERE id = $1', [idU]))[0].note || '';
    assert('a group of one sheet is not split; the set says it may hold more than one project', r.statusCode === 200 && r.body.split === false && r.body.sets.length === 1 && /\(Library\) This upload may hold more than one project/.test(noteU), JSON.stringify([r.body, noteU]));

    // ── Open uploads, the sweep, delete ──────────────────────────────────
    section('Open uploads, the 24-hour sweep and delete all cascade');
    for (let i = 0; i < 7; i++) {
      const b = Buffer.from(`note ${i}`);
      await call({ method: 'POST', token: U.busy.token, body: { action: 'start', filename: `n${i}.txt`, sizeBytes: b.length, sha256: sha256(b), visibility: 'private' } });
    }
    r = await start(U.busy.token, fx.threeProject.slice(0, 2), { visibility: 'private' });
    assert('a plan set counts as one of the 8 open uploads (7 files + this set: 200)', r.statusCode === 200, JSON.stringify(r.body));
    const idBusy = r.body.id;
    await putSheet(U.busy.token, idBusy, 1, bytesOf(fx.threeProject[0]));
    r = await start(U.busy.token, fx.threeProject.slice(2, 4), { visibility: 'private' });
    const b9 = Buffer.from('ninth');
    const r9 = await call({ method: 'POST', token: U.busy.token, body: { action: 'start', filename: 'n9.txt', sizeBytes: b9.length, sha256: sha256(b9), visibility: 'private' } });
    assert('…so a ninth upload of either kind is refused (429)', r.statusCode === 429 && r9.statusCode === 429, JSON.stringify([r.body, r9.body]));
    r = await start(U.busy.token, fx.threeProject.slice(0, 2), { visibility: 'private' });
    assert('…but resuming the open set is not a new upload (200, resumed)', r.statusCode === 200 && r.body.resumed === true && r.body.id === idBusy, JSON.stringify(r.body));
    await q("UPDATE mathis_library_docs SET created_at = NOW() - INTERVAL '25 hours' WHERE company_code = $1 AND owner_id = $2", [CO, U.busy.id]);
    const preSweep = await counts();
    r = await start(U.busy.token, fx.threeProject.slice(0, 2), { visibility: 'private' });
    const left = await q('SELECT (SELECT count(*)::int FROM mathis_plan_sets WHERE doc_id = $1) AS sets, (SELECT count(*)::int FROM mathis_plan_sheets WHERE doc_id = $1) AS sheets, (SELECT count(*)::int FROM mathis_plan_sheet_parts p JOIN mathis_plan_sheets s ON s.id = p.sheet_id WHERE s.doc_id = $1) AS parts', [idBusy]);
    assert('a day on, the next start sweeps the old set with its sheets and parts (and does not resume it)',
      r.statusCode === 200 && r.body.id !== idBusy && r.body.resumed === false && left[0].sets === 0 && left[0].sheets === 0, JSON.stringify([r.body.id, left, preSweep]));
    const sweptParts = (await q('SELECT count(*)::int AS n FROM mathis_plan_sheet_parts WHERE company_code = $1', [CO]))[0].n;
    assert('…no part is left behind without its sheet', sweptParts === (await q('SELECT count(*)::int AS n FROM mathis_plan_sheet_parts p JOIN mathis_plan_sheets s ON s.id = p.sheet_id WHERE p.company_code = $1', [CO]))[0].n);

    // Starts sent at once: the limit holds for all of them together (a set
    // can be 300 MB; each start past the limit must be refused, not raced).
    // Played against a database whose default isolation is REPEATABLE READ:
    // the limit's transaction asks for READ COMMITTED itself, so its count
    // is taken after the lock, whatever the default.
    TX.fallback = 'REPEATABLE READ';
    TX.seen.length = 0;
    try {
      const MAX = lib.MAX_OPEN_UPLOADS;
      const openOf = async () => (await q("SELECT count(*)::int AS n FROM mathis_library_docs WHERE company_code = $1 AND owner_id = $2 AND status = 'uploading'", [CO, U.racer.id]))[0].n;
      const racers = await Promise.all(Array.from({ length: 16 }, (_, i) => start(U.racer.token, [Buffer.from(`%PDF-1.4 racer sheet ${i}`)], { visibility: 'private' })));
      const took = racers.filter(x => x.statusCode === 200).length, refused = racers.filter(x => x.statusCode === 429).length;
      const openSets = await openOf();
      assert(`16 plan sets started at once by one login: ${MAX} taken, the other 8 refused (429), never more than ${MAX} open`,
        took === MAX && refused === 16 - MAX && openSets === MAX, JSON.stringify({ took, refused, openSets, codes: racers.map(x => x.statusCode) }));
      await q('DELETE FROM mathis_library_docs WHERE company_code = $1 AND owner_id = $2', [CO, U.racer.id]);
      const files = await Promise.all(Array.from({ length: 16 }, (_, i) => {
        const b = Buffer.from(`racer note ${i}`);
        return call({ method: 'POST', token: U.racer.token, body: { action: 'start', filename: `r${i}.txt`, sizeBytes: b.length, sha256: sha256(b), visibility: 'private' } });
      }));
      const tookF = files.filter(x => x.statusCode === 201).length, openFiles = await openOf();
      assert(`…and 16 ordinary uploads started at once: ${MAX} taken, the rest refused (429)`,
        tookF === MAX && files.filter(x => x.statusCode === 429).length === 16 - MAX && openFiles === MAX, JSON.stringify({ tookF, openFiles, codes: files.map(x => x.statusCode) }));
      assert('…every one of those 32 starts ran its limit transaction at READ COMMITTED, as it asked',
        TX.seen.length >= 32 && TX.seen.every(x => x === 'ReadCommitted'), JSON.stringify([TX.seen.length, [...new Set(TX.seen)]]));
      await q('DELETE FROM mathis_library_docs WHERE company_code = $1 AND owner_id = $2', [CO, U.racer.id]);
    } finally { TX.fallback = null; }

    const preDel = await counts();
    const delSheets = (await q('SELECT count(*)::int AS n FROM mathis_plan_sheets WHERE doc_id = $1', [id3]))[0].n;
    const delParts = (await q('SELECT count(*)::int AS n FROM mathis_plan_sheet_parts p JOIN mathis_plan_sheets s ON s.id = p.sheet_id WHERE s.doc_id = $1', [id3]))[0].n;
    const delChunks = (await q('SELECT count(*)::int AS n FROM mathis_library_chunks WHERE doc_id = $1', [id3]))[0].n;
    r = await call({ method: 'DELETE', token: U.owner.token, query: { id: String(id3) } });
    const postDel = await counts();
    assert('deleting a set removes it with every sheet, part and chunk under it',
      r.statusCode === 200 && postDel.docs === preDel.docs - 1 && postDel.sets === preDel.sets - 1 && postDel.sheets === preDel.sheets - delSheets
        && postDel.parts === preDel.parts - delParts && postDel.chunks === preDel.chunks - delChunks && delSheets === 12 && delParts >= 12, JSON.stringify({ preDel, postDel, delSheets, delParts, delChunks }));

    // ── The company on every statement ───────────────────────────────────
    section('Scoping');
    assert(`every one of the ${EXPECT.count} statements on a library or plan table carried the caller's company and no other`, EXPECT.count > 200 && EXPECT.violations.length === 0, EXPECT.violations.slice(0, 3).join(' | '));
    assert('no request to the database passed the platform\'s 4.5 MB body limit', largestBody < 4.5 * 1024 * 1024, String(largestBody));
    assert('the scan reader was never reached, by any path', ocrCalls === 0);
  } finally {
    fx.cleanup();
    await q('DELETE FROM mathis_library_docs WHERE company_code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await q('DELETE FROM mathis_library_folders WHERE company_code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await q('DELETE FROM users WHERE company_code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await pgc.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error('CRASH', err && err.stack); process.exit(1); });
