#!/usr/bin/env node
'use strict';
/**
 * Scan Receipt takes a PDF (docs8 group H), against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-receipt-scan-pdf.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * api/ai/receipt-scan.js, driven in-process through its real requireAuth
 * (the neon driver is swapped for this pool, so the accounts are real rows).
 * The model is ALWAYS a scripted fake through the handler's own seam
 * (_deps.client): the Anthropic SDK module is replaced by one that throws if
 * anything builds it for real, so no test here can reach Anthropic. The PDF
 * counter is a fake (_deps.sql) where a check is about the handler, and the
 * real statement on Postgres where it is about the count itself.
 *
 * Every PDF is made here, with the vendored vendor/pdf-lib.min.js (as
 * test-doc-text.js does), from a made-up supplier, "Acme Stone Co.", with
 * round figures. Logins are demo.*, company DEMOPDF; all of it is removed at
 * the end.
 *
 * Covers:
 *   - who may scan: level 2 or above on some purchase-order list, as the page's
 *     perm.canEdit; field-only, level 1, sales and a level 1 buyer get 403, a
 *     photo as well as a PDF; a deleted account is still 401; the 403 does not
 *     depend on the key being configured
 *   - a PDF of up to 5 pages goes to the model as the PDF itself (a document
 *     block), so a scan with a scanner's stamp or behind a typed cover page is
 *     still seen; a longer one as one fenced text block, naming its pages with
 *     no text; an encrypted one keeps going as its text; the answer says
 *     which, and its pages
 *   - the page count is checked against the page objects in the file, so a
 *     PDF that says it has fewer pages than it has is not sent whole
 *   - refusals that make no model call and count nothing: over 3 MB, over 5
 *     scanned pages, password, a long read out of time, not a PDF, the day's
 *     limit (looked at before the PDF is read), a counter that cannot be
 *     written; a sign-in that does not say who it is is signed out (401)
 *   - a photo's request is exactly what it was before PDFs (a hash taken from
 *     the code before this change), and touches no counter
 *   - a PDF the model stops on at its length limit is a 4xx (no second read)
 *   - a 3 MB PDF with 400 supplier names fits the 4.5 MB request cap
 *   - doc-text's PDF read takes a time limit and says when it ran out, part
 *     way through a long PDF as well as before anything came back
 *   - the count on Postgres: the column, added idempotently; one statement that
 *     two requests at 99 cannot both pass; Mathis's turns left alone; one
 *     person's full day leaves another's count alone
 *   - the page's file input, its 3 MB figure, its PDF test by first bytes, its
 *     file names, its sizes in KB, the 400 supplier names it sends with a PDF;
 *     vercel.json's entry for the endpoint
 *
 * The checks marked (control) pass on the code before this change too. On
 * that code there is no seam, so the SDK stub answers in the fake's place and
 * every other check runs, and fails, rather than the run stopping at the first.
 */

const path   = require('path');
const fs     = require('fs');
const vm     = require('vm');
const crypto = require('crypto');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'receipt-scan-pdf-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
delete process.env.ANTHROPIC_API_KEY;   // the handler reads its own _deps.env

const pool = new Pool({ connectionString: URL_, max: 6 });
const makeSql = c => (strings, ...values) => {
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return c.query(text, values).then(r => r.rows);
};

// The SDK as this test lets it be: building a client records its options and
// gives one whose every call fails. A real request can never leave. Run on
// the code before this change (no seam), the stub hands each call to the
// scripted fake instead, so every check below runs there too, and fails.
const sdkBuilt = [];
let BASE_MODE = false;
let SEAM = null;       // the handler's _deps, or (before this change) a stand-in
class NoAnthropic {
  constructor(opts) {
    sdkBuilt.push(opts);
    this.messages = { create: async req => {
      if (BASE_MODE) return SEAM.client().messages.create(req);
      throw new Error('the real Anthropic client was called from a test');
    } };
  }
}
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  if (request === '@anthropic-ai/sdk') return NoAnthropic;
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
const PDFLib = require(path.join(ROOT, 'vendor', 'pdf-lib.min.js'));
const { requireFn } = require('./lib/fn-source');
const docText = require(path.join(ROOT, 'api/lib/doc-text.js'));

let passed = 0, failed = 0;
const ok = (label, cond, detail) => {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ ' + label + (detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : '')); }
};
const section = t => console.log('\n[' + t + ']');
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

// ── The handler, and the fakes it is driven with ────────────────────────────
let H = null;          // the handler module, loaded once the accounts exist
let SAVED = null;      // its own _deps, put back before each case
const calls = [];      // what the fake model was asked
let answerWith = null; // what it says back
function fakeClient() {
  return {
    messages: {
      create: async req => {
        calls.push(JSON.parse(JSON.stringify(req)));
        return answerWith || { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(RECEIPT_READ) }] };
      },
    },
  };
}
const RECEIPT_READ = { vendor: 'Acme Stone Co.', date: '2026-12-01', invoice_number: 'INV-1000', description: '57 stone',
  qty: 10, unit_cost: 30, subtotal: 300, tax: 18, total: 318, confidence: 'high', notes: null };
// The PDF counter: `looks` the day's count read before the PDF is, `inserts`
// the count taken just before the model call. Modes: ok (none yet today),
// full (100 already), race (99 at the look, then another request takes the
// last one), throw (the database is down), throwInsert (it fails at the count).
const counter = { calls: 0, looks: 0, inserts: 0, mode: 'ok' };
function fakeSql() {
  return async (strings, ...values) => {
    const text = strings.join('?');
    const insert = /INSERT INTO mathis_usage/.test(text);
    counter.calls++;
    if (insert) { counter.inserts++; counter.last = { text, values }; } else counter.looks++;
    if (counter.mode === 'throw' || (insert && counter.mode === 'throwInsert')) throw new Error('Connection terminated unexpectedly');
    if (!insert) return counter.mode === 'full' ? [{ receipt_pdf_scans: 100 }] : counter.mode === 'race' ? [{ receipt_pdf_scans: 99 }] : [];
    if (counter.mode === 'full' || counter.mode === 'race') return [];
    return [{ receipt_pdf_scans: 1 }];
  };
}
// How many times the PDF reader was asked, through the seam.
let readerCalls = 0;
function reset() {
  calls.length = 0;
  answerWith = null;
  readerCalls = 0;
  counter.calls = 0; counter.looks = 0; counter.inserts = 0; counter.mode = 'ok'; counter.last = null;
  Object.assign(SEAM, SAVED, { client: fakeClient, env: { ANTHROPIC_API_KEY: 'sk-ant-test-placeholder' }, sql: fakeSql });
  if (SAVED && SAVED.extractText) SEAM.extractText = (buf, opts) => { readerCalls++; return SAVED.extractText(buf, opts); };
  if (BASE_MODE) process.env.ANTHROPIC_API_KEY = 'sk-ant-test-placeholder';
}

async function call(token, body) {
  const res = { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
  const headers = token ? { authorization: 'Bearer ' + token } : {};
  await H({ method: 'POST', headers, body }, res);
  return res;
}

// ── The company and its logins ──────────────────────────────────────────────
const CO = 'DEMOPDF';
const LOGINS = {
  'demo.l2':     { role: 'level2', division_roles: { turf: 'level2' } },
  'demo.l3p':    { role: 'level1', division_roles: { paving: 'level3' } },
  'demo.quarry': { role: 'level1', division_roles: { quarry: 'level2' } },
  'demo.buyer':  { role: 'level1', division_roles: { purchase_orders: 'level2' } },
  'demo.admin':  { role: 'admin',  division_roles: { turf: 'admin', purchase_orders: 'admin' } },
  'demo.l1':     { role: 'level1', division_roles: { turf: 'level1' } },
  'demo.sales':  { role: 'level1', division_roles: { turf: 'sales' } },   // users.role never holds 'sales'
  'demo.viewer': { role: 'level1', division_roles: { purchase_orders: 'level1' } },
  'demo.field':  { role: 'level2', division_roles: { turf: 'no_access', timesheet: 'level2', driver: 'level2' } },
  'demo.gone':   { role: 'level2', division_roles: { turf: 'level2' } },
};
const ID = {}, TOKEN = {};
async function cleanUp() {
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function seed() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Receipt scan PDF test', '{turf,paving,quarry,purchase_orders}')", [CO]);
  for (const [username, u] of Object.entries(LOGINS)) {
    const id = (await q("INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', $3, $4) RETURNING id",
      [username, CO, u.role, JSON.stringify(u.division_roles)]))[0].id;
    ID[username] = id;
    TOKEN[username] = jwt.sign({ userId: id, username, companyCode: CO, role: u.role, divisionRoles: u.division_roles }, process.env.JWT_SECRET);
  }
}

// ── The PDFs ────────────────────────────────────────────────────────────────
async function textPdf(lines, pages = 1) {
  const doc = await PDFLib.PDFDocument.create();
  const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  for (let p = 0; p < pages; p++) {
    const page = doc.addPage([612, 792]);
    (Array.isArray(lines[0]) ? lines[p] || [] : lines).forEach((l, i) => page.drawText(l, { x: 50, y: 740 - i * 16, size: 11, font }));
  }
  return Buffer.from(await doc.save());
}
const INVOICE = ['Acme Stone Co.', 'Invoice INV-1000', 'Date 2026-12-01', 'Bill to: Job 1001 Maple Park Fields',
  '57 stone   10 ton   @ 30.00   300.00', 'Subtotal 300.00', 'Tax 18.00', 'Total 318.00'];

/** A grey PNG, so a page can carry a picture and no text at all. */
function png(w = 200, h = 300) {
  const zlib = require('zlib');
  const crcT = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c >>> 0; }
  const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8;
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw[y * (w + 1) + 1 + x] = (y % 20 < 4) ? 40 : 230;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
/** A scanned PDF: `pages` pages, each one picture and no text layer. */
async function scanPdf(pages = 1) {
  const doc = await PDFLib.PDFDocument.create();
  const img = await doc.embedPng(png());
  for (let p = 0; p < pages; p++) doc.addPage([612, 792]).drawImage(img, { x: 50, y: 200, width: 400, height: 500 });
  return Buffer.from(await doc.save());
}
/** A scanned page that also carries one line of typed text (a scanner's stamp). */
async function stampedScanPdf() {
  const doc = await PDFLib.PDFDocument.create();
  const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawImage(await doc.embedPng(png()), { x: 50, y: 200, width: 400, height: 500 });
  page.drawText('Scanned 2026-12-01 10:30 by YARD-COPIER-1 page 1 of 1 ref 0001', { x: 50, y: 30, size: 8, font });
  return Buffer.from(await doc.save());
}
/** A typed cover note in front of `scans` scanned pages (a supplier's emailed invoice). */
async function coverAndScansPdf(scans = 2) {
  const doc = await PDFLib.PDFDocument.create();
  const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  const cover = doc.addPage([612, 792]);
  ['Northfield Builders Supply - remittance cover sheet', 'Please find the scanned delivery tickets on the following pages.',
    'Thank you for your business. Questions? Call the yard office during business hours.', 'Statement balance 1000.00']
    .forEach((l, i) => cover.drawText(l, { x: 50, y: 740 - i * 16, size: 11, font }));
  const img = await doc.embedPng(png());
  for (let k = 0; k < scans; k++) doc.addPage([612, 792]).drawImage(img, { x: 50, y: 200, width: 400, height: 500 });
  return Buffer.from(await doc.save());
}
/** Eight scanned pages whose page tree says it has one (/Count 1), with or without object streams. */
async function understatedPdf(objectStreams) {
  const doc = await PDFLib.PDFDocument.create();
  const img = await doc.embedPng(png());
  for (let p = 0; p < 8; p++) doc.addPage([612, 792]).drawImage(img, { x: 50, y: 200, width: 400, height: 500 });
  doc.catalog.Pages().set(PDFLib.PDFName.of('Count'), PDFLib.PDFNumber.of(1));
  return Buffer.from(await doc.save({ useObjectStreams: objectStreams }));
}
/** A password-protected PDF (a Standard security handler the reader cannot open without the password). */
function passwordPdf() {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    `<< /Filter /Standard /V 1 /R 2 /O <${'ab'.repeat(32)}> /U <${'cd'.repeat(32)}> /P -4 >>`];
  let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offs = [];
  objs.forEach((o, i) => { offs.push(Buffer.byteLength(out, 'latin1')); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Encrypt 4 0 R /ID [<${'01'.repeat(16)}> <${'01'.repeat(16)}>] >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
/** A real text PDF made up to about `bytes` long with an attachment of incompressible bytes. */
async function bigPdf(bytes) {
  let n = bytes - 6000;
  for (let i = 0; i < 6; i++) {
    const doc = await PDFLib.PDFDocument.create();
    const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    INVOICE.forEach((l, k) => page.drawText(l, { x: 50, y: 740 - k * 16, size: 11, font }));
    // Deterministic, incompressible filler (sha256 in counter mode).
    const blocks = [];
    for (let k = 0; k * 32 < n; k++) blocks.push(crypto.createHash('sha256').update('filler ' + k).digest());
    const fill = Buffer.concat(blocks).subarray(0, n);
    await doc.attach(fill, 'filler.bin', { mimeType: 'application/octet-stream' });
    const out = Buffer.from(await doc.save({ useObjectStreams: false }));
    if (out.length <= bytes && bytes - out.length < 4096) return out;
    n += bytes - out.length - 1024;
  }
  throw new Error('could not size the big PDF');
}

const b64 = buf => buf.toString('base64');
const VENDORS = ['Acme Stone Co.', 'Northfield Builders Supply'];
const pdfBody = (buf, extra) => Object.assign({ pdfBase64: b64(buf), mediaType: 'application/pdf', vendors: VENDORS }, extra || {});
const PHOTO_BODY = { imageBase64: 'iVBORw0KGgoAAAANSUhEUg==', mediaType: 'image/png', vendors: VENDORS };
// sha256 of JSON.stringify(the request) for PHOTO_BODY, taken from
// api/ai/receipt-scan.js as it was before PDFs (af639632) with the SDK stubbed.
const PHOTO_REQUEST_SHA = '3ea8932ea32e6518d2d6d963d470a8368d2f52652e6cc908f50258f60b928df8';
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

async function main() {
  await seed();
  H = require(path.join(ROOT, 'api/ai/receipt-scan.js'));
  ok('the endpoint has a seam for its model, environment, PDF reader and counter',
    Boolean(H._deps && typeof H._deps.client === 'function' && H._deps.env && typeof H._deps.extractText === 'function' && typeof H._deps.sql === 'function'),
    H._deps ? Object.keys(H._deps) : 'no _deps');
  BASE_MODE = !H._deps;
  if (BASE_MODE) console.log('  (no seam: the handler before this change, its model calls answered by the SDK stub)');
  SEAM = H._deps || {};
  SAVED = { ...SEAM };
  ok('  (control) and its function settings stay on the handler', H.config && H.config.maxDuration === 60, H.config);

  const L = H.limits || {};
  section('the limits are named figures (owner Q9)');
  ok('3 MB, 5 scanned pages, 100 PDFs a person a day, a 10 s read, 24,000 characters of text',
    L.PDF_MAX_BYTES === 3 * 1024 * 1024 && L.PDF_MAX_SCAN_PAGES === 5 && L.PDF_DAILY_READS === 100
      && L.SCAN_PDF_READ_MS === 10000 && L.PDF_TEXT_CHARS === 24000, L);

  const INV = await textPdf(INVOICE);
  const SCAN1 = await scanPdf(1);

  // ── who may scan ──────────────────────────────────────────────────────────
  section('who may scan: what the Purchase Orders page lets scan');
  {
    const SAYS = 'Scanning receipts takes level 2 or above on a purchase-order list.';
    for (const who of ['demo.field', 'demo.l1', 'demo.sales', 'demo.viewer']) {
      reset();
      const p = await call(TOKEN[who], PHOTO_BODY);
      const d = await call(TOKEN[who], pdfBody(INV));
      ok(`${who}: 403 for a photo and a PDF, in words, with no model call and nothing counted`,
        p.statusCode === 403 && d.statusCode === 403 && p.body.error === SAYS && d.body.error === SAYS && !calls.length && !counter.calls,
        [p.statusCode, p.body, d.statusCode, calls.length, counter.calls]);
    }
    for (const who of ['demo.l2', 'demo.l3p', 'demo.quarry', 'demo.buyer', 'demo.admin']) {
      reset();
      const p = await call(TOKEN[who], PHOTO_BODY);
      ok(`(control) ${who}: scans (level 2 or above on a list it reaches)`, p.statusCode === 200 && p.body.receipt && calls.length === 1, [p.statusCode, p.body]);
    }
    // Before the key check, so the refusal does not depend on configuration.
    reset();
    SEAM.env = {};
    if (BASE_MODE) delete process.env.ANTHROPIC_API_KEY;
    const l1 = await call(TOKEN['demo.l1'], PHOTO_BODY);
    const l2 = await call(TOKEN['demo.l2'], PHOTO_BODY);
    ok('the 403 comes before the key check: a level 1 is refused, a level 2 is told it is not configured',
      l1.statusCode === 403 && l2.statusCode === 503 && /not configured/.test(l2.body.error), [l1.statusCode, l2.statusCode, l2.body]);
    reset();
    const none = await call(null, PHOTO_BODY);
    await q('DELETE FROM users WHERE id = $1', [ID['demo.gone']]);
    const gone = await call(TOKEN['demo.gone'], PHOTO_BODY);
    ok('(control) no sign-in, and a deleted account, are still 401 (the page signs out)', none.statusCode === 401 && gone.statusCode === 401,
      [none.statusCode, gone.statusCode]);
  }

  // ── the PDF, read ─────────────────────────────────────────────────────────
  // A statement of six typed pages: longer than Scan shows the model whole.
  const STATEMENT = await textPdf(Array.from({ length: 6 }, (_, p) => p === 0 ? INVOICE
    : [`Statement page ${p + 1} of 6, Acme Stone Co.`, 'Delivery tickets for the month, 57 stone, 10 ton at 30.00 each', 'Balance carried forward 300.00']), 6);
  section('a PDF of more than 5 pages, with text, goes to the model as its text');
  {
    reset();
    const r = await call(TOKEN['demo.l2'], pdfBody(STATEMENT));
    const req = calls[0] || {};
    const content = (req.messages && req.messages[0] && req.messages[0].content) || [];
    const text = content.length === 1 && content[0].type === 'text' ? content[0].text : '';
    const fence = /<<<PDF TEXT ([0-9a-f]{16})>>>\n([\s\S]*)\n<<<END PDF TEXT \1>>>$/.exec(text);
    ok('one text block and no document', content.length === 1 && content[0].type === 'text' && !content.some(c => c.type === 'document'),
      content.map(c => c.type));
    ok('  the PDF\'s words inside a fence marked with this request\'s code', Boolean(fence) && /Acme Stone Co\./.test(fence[2]) && /Total 318\.00/.test(fence[2]),
      text.slice(-500));
    ok('  after the text rules (a PDF\'s text, the mixed-receipt rule kept) and the supplier list',
      text.startsWith('You are reading the text of a supplier receipt, delivery ticket, invoice or quote for a construction company, taken from a PDF.')
        && /For a mixed receipt leave both null/.test(text) && /- Northfield Builders Supply/.test(text) && text.indexOf('Northfield') < text.indexOf('<<<PDF TEXT'),
      text.slice(0, 300));
    ok('  the same model call as a photo: model, budget, effort', req.model === 'claude-opus-5' && req.max_tokens === 16000
      && req.output_config && req.output_config.effort === 'medium', req.model);
    ok('the answer: the figures, read "text", and its 6 pages', r.statusCode === 200 && r.body.read === 'text' && r.body.pages === 6
      && r.body.receipt.total === 318 && r.body.receipt.vendor === 'Acme Stone Co.' && r.body.receipt.vendor_matched === true && !('textless' in r.body), r.body);
    ok('  counted once, as this login in this company', counter.inserts === 1 && counter.last.values[0] === CO && counter.last.values[1] === ID['demo.l2'],
      counter.last);

    // A different code each request, and a long text cut at PDF_TEXT_CHARS.
    reset();
    await call(TOKEN['demo.l2'], pdfBody(STATEMENT));
    await call(TOKEN['demo.l2'], pdfBody(STATEMENT));
    const codes = calls.map(c => (/<<<PDF TEXT ([0-9a-f]{16})>>>/.exec(c.messages[0].content[0].text) || [])[1]);
    ok('  a new fence code for every request', codes.length === 2 && codes[0] && codes[1] && codes[0] !== codes[1], codes);
    reset();
    const LONG = await textPdf(Array.from({ length: 12 }, (_, p) => Array.from({ length: 40 }, (_, i) => `Line ${p * 40 + i} of the delivery tickets, 57 stone, 10 ton at 30.00 each`)), 12);
    await call(TOKEN['demo.l2'], pdfBody(LONG));
    const lt = calls[0] ? calls[0].messages[0].content[0].text : '';
    const inner = (/<<<PDF TEXT [0-9a-f]{16}>>>\n([\s\S]*)\n<<<END PDF TEXT/.exec(lt) || [])[1] || '';
    ok('  a long PDF\'s text is cut at 24,000 characters, and says so', inner.length <= 24000 + 60 && /left out here/.test(inner) && inner.length > 20000,
      inner.length);

    // Six typed pages and one scanned: the scanned page is not in the text.
    reset();
    const doc = await PDFLib.PDFDocument.load(STATEMENT);
    doc.addPage([612, 792]).drawImage(await doc.embedPng(png()), { x: 50, y: 200, width: 400, height: 500 });
    const MIXED = Buffer.from(await doc.save());
    const m = await call(TOKEN['demo.l2'], pdfBody(MIXED));
    const mt = calls[0] && calls[0].messages[0].content[0].type === 'text' ? calls[0].messages[0].content[0].text : '';
    ok('seven pages, the last a picture: its text, and the model is told page 7 has no text (after the fence, in the endpoint\'s words)',
      m.statusCode === 200 && m.body.read === 'text' && m.body.pages === 7
        && /<<<END PDF TEXT [0-9a-f]{16}>>>\n\nPage 7 of this PDF has little or no text \(it may be a picture\), so it is not shown here: say so in "notes"\.$/.test(mt),
      [m.statusCode, m.body, mt.slice(-240)]);
    ok('  and the answer names it (textless), so the page can say so', Array.isArray(m.body.textless) && JSON.stringify(m.body.textless) === '[7]', m.body);
  }

  section('a PDF of up to 5 pages goes to the model as the PDF itself, pictures and text');
  {
    reset();
    const r = await call(TOKEN['demo.l2'], pdfBody(SCAN1));
    const content = calls[0] ? calls[0].messages[0].content : [];
    ok('a scanned page: a document block, application/pdf, the bytes sent', content.length === 2 && content[0].type === 'document'
      && content[0].source.type === 'base64' && content[0].source.media_type === 'application/pdf' && content[0].source.data === b64(SCAN1),
      content.map(c => c.type));
    ok('  with the PDF rules (typed or scanned, every page) and the supplier list', content[1] && content[1].type === 'text'
      && content[1].text.startsWith('This PDF is a supplier receipt, delivery ticket, invoice or quote for a construction company, typed or scanned.')
      && /including any page that is a picture/.test(content[1].text) && /For a mixed receipt leave both null/.test(content[1].text)
      && /- Acme Stone Co\./.test(content[1].text), content[1] && content[1].text.slice(0, 200));
    ok('the answer says "pdf" and 1 page', r.statusCode === 200 && r.body.read === 'pdf' && r.body.pages === 1, r.body);
    reset();
    const five = await call(TOKEN['demo.l2'], pdfBody(await scanPdf(5)));
    ok('  five scanned pages are read', five.statusCode === 200 && five.body.pages === 5 && calls.length === 1, [five.statusCode, five.body]);

    // The kinds a text-or-scan guess got wrong: the model never saw the receipt.
    const whole = async (label, buf, pages) => {
      reset();
      const a = await call(TOKEN['demo.l2'], pdfBody(buf));
      const c = calls[0] ? calls[0].messages[0].content : [];
      ok(label, a.statusCode === 200 && c.length === 2 && c[0].type === 'document' && c[0].source.data === b64(buf)
        && a.body.read === 'pdf' && a.body.pages === pages && counter.inserts === 1, [a.statusCode, a.body, c.map(x => x.type)]);
    };
    await whole('a scanned page with a scanner\'s stamp line on it: the PDF itself, not the stamp\'s text', await stampedScanPdf(), 1);
    await whole('a typed cover page in front of two scanned pages: the PDF itself, so the scanned pages are seen', await coverAndScansPdf(2), 3);
    await whole('a one-page typed invoice: the PDF itself too', INV, 1);

    // An encrypted PDF the reader opened keeps going as its text: the model
    // may not open what the reader could.
    reset();
    SEAM.extractText = async () => ({ pages: [{ page: 1, text: INVOICE.join('\n') }], thin: false, pageCount: 1, warnings: [], timedOut: false });
    const enc = await call(TOKEN['demo.l2'], pdfBody(passwordPdf()));
    const ec = calls[0] ? calls[0].messages[0].content : [];
    ok('an encrypted PDF with text goes as its text, not as the PDF', enc.statusCode === 200 && enc.body.read === 'text'
      && ec.length === 1 && ec[0].type === 'text' && /Total 318\.00/.test(ec[0].text), [enc.statusCode, enc.body]);
  }

  section('the page count is checked against the file\'s own pages');
  for (const objectStreams of [false, true]) {
    reset();
    const lie = await understatedPdf(objectStreams);
    const said = await SAVED.extractText(lie, { kind: 'pdf', timeMs: 10000 });
    const r = await call(TOKEN['demo.l2'], pdfBody(lie));
    ok(`eight scanned pages whose page tree says one (${objectStreams ? 'in object streams' : 'plain objects'}): the reader says ${said.pageCount}, Scan refuses it as 8 pages`,
      said.pageCount === 1 && r.statusCode === 422 && /^This PDF has 8 pages\. Scan reads up to 5 pages/.test(r.body.error) && !calls.length && counter.inserts === 0,
      [said.pageCount, r.statusCode, r.body, calls.length]);
  }

  // ── refusals: no model call, nothing counted ──────────────────────────────
  section('a PDF Scan does not read: its own sentence, no model call, nothing counted (before the count)');
  // `counted`: how many times the count is taken (0: refused before it).
  const refused = async (label, body, status, re, setup, counted = 0) => {
    reset();
    if (setup) setup();
    const r = await call(TOKEN['demo.l2'], body);
    ok(label, r.statusCode === status && re.test(String(r.body && r.body.error)) && !calls.length && counter.inserts === counted,
      [r.statusCode, r.body, calls.length, counter.inserts]);
    return r;
  };
  {
    let r = await refused('six scanned pages: "This PDF has 6 pages. Scan reads up to 5 pages ..."', pdfBody(await scanPdf(6)), 422,
      /^This PDF has 6 pages\. Scan reads up to 5 pages: type the figures in — the PDF still attaches\.$/);
    const big = Buffer.concat([INV, Buffer.alloc(Math.round(3.5 * 1048576) - INV.length, 0x20)]);
    r = await refused('3.5 MB: 413, naming the PDF and the 3 MB limit', pdfBody(big), 413,
      /^This PDF is 3\.5 MB\. Scan reads PDFs up to 3 MB: type the figures in — the PDF still attaches\.$/);
    r = await refused('a password-protected PDF: Scan\'s own sentence, not the library\'s "upload that"', pdfBody(passwordPdf()), 422,
      /^This PDF is password-protected, so Scan cannot read it\. Type the figures in — the PDF still attaches\.$/);
    // Stopped by the clock part way: a long PDF is as long next time (a 4xx,
    // so the page offers no second read); a short one goes whole anyway.
    r = await refused('a long PDF the clock stopped part way (timedOut, 30 pages): 422 "more than Scan can read in time"', pdfBody(INV), 422,
      /^This PDF has 30 pages, more than Scan can read in time\. Type the figures in — the PDF still attaches\.$/,
      () => { SEAM.extractText = async () => ({ pages: [{ page: 1, text: 'Acme Stone Co. Total 318.00 '.repeat(5) }], thin: false, pageCount: 30, timedOut: true, warnings: [] }); });
    reset();
    SEAM.extractText = async () => ({ pages: [{ page: 1, text: 'Acme Stone Co. Total 318.00 '.repeat(5) }], thin: false, pageCount: 3, timedOut: true, warnings: [] });
    const slow = await call(TOKEN['demo.l2'], pdfBody(INV));
    ok('a short PDF the clock stopped part way (3 pages) still goes whole: the model reads it itself',
      slow.statusCode === 200 && slow.body.read === 'pdf' && slow.body.pages === 3 && calls.length === 1 && calls[0].messages[0].content[0].type === 'document',
      [slow.statusCode, slow.body]);
    r = await refused('one that gave nothing in the time (the reader\'s own error, marked timedOut): 503, worth another try', pdfBody(INV), 503,
      /in time/, () => { SEAM.extractText = async () => { throw Object.assign(new Error('This PDF takes too long to read'), { userFacing: true, timedOut: true }); }; });
    let seen = null;
    reset();
    SEAM.extractText = async (buf, opts) => { seen = opts; return SAVED.extractText(buf, opts); };
    await call(TOKEN['demo.l2'], pdfBody(INV));
    ok('the read is asked for kind pdf, inside SCAN_PDF_READ_MS', seen && seen.kind === 'pdf' && seen.timeMs === 10000, seen);
    r = await refused('bytes that are not a PDF', pdfBody(Buffer.from('<html><body>not a receipt</body></html>')), 400, /does not read as a PDF/);
    r = await refused('base64 that is not', { pdfBase64: '%%%not base64%%%', mediaType: 'application/pdf' }, 400, /not valid base64/);

    // The day's limit: looked at before the PDF is read, so a PDF past it
    // costs no read; the count just before the model call is still the gate.
    r = await refused('the 101st PDF of the day: "Scan has read 100 PDFs for you today"', pdfBody(INV), 429,
      /^Scan has read 100 PDFs for you today\. Type the figures in — the PDF still attaches\.$/, () => { counter.mode = 'full'; });
    ok('  and the PDF was not read at all (the day\'s count is looked at first)', readerCalls === 0 && counter.looks === 1, { readerCalls, looks: counter.looks });
    r = await refused('the last read taken by another request meanwhile: the count refuses it, no model call', pdfBody(INV), 429,
      /^Scan has read 100 PDFs for you today/, () => { counter.mode = 'race'; }, 1);
    r = await refused('a count that cannot be read: refused with the counter sentence, before the PDF is read', pdfBody(INV), 503,
      /could not check today's PDF count just now, so the PDF was not read/, () => { counter.mode = 'throw'; });
    ok('  and the PDF was not read', readerCalls === 0, readerCalls);
    r = await refused('a count that cannot be written: tried once, refused, the model never called', pdfBody(INV), 503,
      /could not check today's PDF count just now, so the PDF was not read/, () => { counter.mode = 'throwInsert'; }, 1);

    // A sign-in without who is asking cannot be counted: requireAuth turns
    // such a token away (currentAccess needs both), a photo as well as a PDF.
    reset();
    const bare = jwt.sign({ username: 'demo.l2', role: 'level2', divisionRoles: { turf: 'level2' } }, process.env.JWT_SECRET);
    const op = await call(bare, PHOTO_BODY);
    const od = await call(bare, pdfBody(INV));
    ok('(control) a sign-in with no user or company is signed out (401), a photo as well as a PDF, before anything is read',
      op.statusCode === 401 && od.statusCode === 401 && !calls.length && counter.calls === 0, [op.statusCode, od.statusCode]);
    ok('  (control) and the endpoint has no other sentence for it', !/Sign out and back in to scan PDFs/.test(read('api/ai/receipt-scan.js')));
  }

  // ── the photo, exactly as before ──────────────────────────────────────────
  section('a photo is read exactly as before');
  {
    reset();
    let touched = 0;
    SEAM.sql = () => { touched++; throw new Error('a photo must not touch the counter'); };
    SEAM.extractText = async () => { touched++; throw new Error('a photo must not be read as a PDF'); };
    const r = await call(TOKEN['demo.l2'], PHOTO_BODY);
    const j = calls[0] ? JSON.stringify(calls[0]) : '';
    ok('(control) the request to the model is byte for byte the one sent before PDFs', sha(j) === PHOTO_REQUEST_SHA, sha(j));
    ok('  (control) and the photo touches no counter and no PDF reader', r.statusCode === 200 && touched === 0, [r.statusCode, touched]);
    ok('  (control) and its answer carries no PDF fields', r.body && !('read' in r.body) && !('pages' in r.body), r.body);
    reset();
    const noImg = await call(TOKEN['demo.l2'], { vendors: VENDORS });
    ok('  (control) a body with neither is still "imageBase64 is required"', noImg.statusCode === 400 && noImg.body.error === 'imageBase64 is required', noImg.body);
    reset();
    answerWith = { stop_reason: 'refusal', content: [] };
    const pr = await call(TOKEN['demo.l2'], PHOTO_BODY);
    const dr = await call(TOKEN['demo.l2'], pdfBody(INV));
    ok('  the photo keeps its own sentences; a PDF\'s name the PDF', /^That photo could not be processed/.test(pr.body.error) && /^That PDF could not be processed/.test(dr.body.error),
      [pr.body, dr.body]);
    reset();
    answerWith = { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{' }] };
    const pm = await call(TOKEN['demo.l2'], PHOTO_BODY);
    const dm = await call(TOKEN['demo.l2'], pdfBody(INV));
    ok('  a PDF the model stops on at its length limit: 422, so no second read is offered (it would stop there again)',
      dm.statusCode === 422 && /^That PDF was too long to read in one go\. Type the figures in — the PDF still attaches\.$/.test(dm.body.error), [dm.statusCode, dm.body]);
    ok('  (control) and a photo keeps its 502 and its words', pm.statusCode === 502 && /^That receipt was too long to read in one go\. Photograph it in sections\.$/.test(pm.body.error),
      [pm.statusCode, pm.body]);
    reset();
    SEAM.client = () => ({ messages: { create: async () => { throw new Error('Request timed out.'); } } });
    const pt = await call(TOKEN['demo.l2'], PHOTO_BODY);
    const dt = await call(TOKEN['demo.l2'], pdfBody(INV));
    ok('  a reader that timed out: "Try the photo again" for a photo, "Try the PDF again" for a PDF',
      pt.statusCode === 503 && /Try the photo again, or type the figures in/.test(pt.body.error) && dt.statusCode === 503 && /Try the PDF again/.test(dt.body.error),
      [pt.body, dt.body]);
    // The default client: the same settings as before, built only from the seam.
    sdkBuilt.length = 0;
    const c = typeof SAVED.client === 'function' ? SAVED.client.call(null) : null;
    ok('the default client is the endpoint\'s own: 40 s, no retries', sdkBuilt.length === 1 && sdkBuilt[0].timeout === 40000 && sdkBuilt[0].maxRetries === 0
      && c && c.messages, sdkBuilt);
  }

  section('the largest PDF fits the request cap');
  {
    const names = Array.from({ length: 400 }, (_, i) => `Northfield Builders Supply Yard ${String(i).padStart(3, '0')} (Made Up Name)`);
    const MAX = 3 * 1024 * 1024;   // owner Q9 (checked against the endpoint's own figure above)
    const body = JSON.stringify({ pdfBase64: b64(Buffer.alloc(MAX, 0x41)), mediaType: 'application/pdf', vendors: names });
    ok('(control) a 3 MB PDF with 400 supplier names is under 4.5 MB as sent', Buffer.byteLength(body) < 4500000, Buffer.byteLength(body));
    const near = await bigPdf(MAX);
    reset();
    const r = await call(TOKEN['demo.l2'], pdfBody(near, { vendors: names }));
    ok('  and a real PDF of just under 3 MB is read, not refused for its size', r.statusCode === 200 && r.body.read === 'pdf' && calls.length === 1,
      [near.length, r.statusCode, r.body]);
  }

  // ── doc-text: a time limit for the read ───────────────────────────────────
  section('doc-text: a PDF read with a time limit says when the clock stopped it');
  {
    const SIX = await textPdf(Array.from({ length: 6 }, (_, p) => [`Page ${p + 1} of the Acme Stone Co. statement`, 'Total 318.00']), 6);
    const plain = await docText.extractText(SIX, { kind: 'pdf' });
    ok('without timeMs a read is as it was: every page, not timed out', plain.pageCount === 6 && plain.pages.length === 6 && plain.timedOut === false,
      { pageCount: plain.pageCount, timedOut: plain.timedOut });
    let err = null, res = null;
    try { res = await docText.extractText(SIX, { kind: 'pdf', timeMs: 1 }); } catch (e) { err = e; }
    ok('with 1 ms, the read stops on the clock and says so (timedOut on the result or the error)',
      (err && err.timedOut === true && err.userFacing) || (res && res.timedOut === true),
      err ? { message: err.message, timedOut: err.timedOut } : res && { timedOut: res.timedOut, pages: res.pages.length });

    // Stopped part way: a long PDF, read with limits from short to long until
    // one stops after some pages but before the last (how far a read gets in
    // a given time depends on the machine, so the limit is looked for).
    const doc = await PDFLib.PDFDocument.create();
    const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
    for (let p = 0; p < 4000; p++) doc.addPage([612, 792]).drawText(`Statement page ${p + 1}, Acme Stone Co., 57 stone`, { x: 40, y: 760, size: 10, font });
    const LONGEST = Buffer.from(await doc.save());
    const tries = [];
    let partial = null;
    for (const ms of [400, 1000, 2500, 6000, 15000]) {
      let r = null;
      try { r = await docText.extractText(LONGEST, { kind: 'pdf', timeMs: ms }); } catch (e) { tries.push({ ms, threw: e.timedOut === true ? 'timedOut' : e.message }); continue; }
      const withText = r.pages.filter(pg => pg.text).length;
      tries.push({ ms, pageCount: r.pageCount, withText, timedOut: r.timedOut });
      if (withText > 0 && withText < r.pageCount) { partial = { r, withText }; break; }
      if (withText === r.pageCount) break;   // read whole: a shorter limit would have been needed
    }
    ok('a read the clock stops part way through a long PDF says timedOut, with only its first pages',
      Boolean(partial) && partial.r.timedOut === true && partial.r.pageCount === 4000 && partial.withText < 4000, tries);
    ok('  and a read that finished says it did not run out', plain.timedOut === false);
  }

  // ── the count, on Postgres ────────────────────────────────────────────────
  section('the daily count on Postgres');
  {
    const SCHEMA = read('neon-schema.sql');
    const stmt = (/ALTER TABLE mathis_usage ADD COLUMN IF NOT EXISTS receipt_pdf_scans INTEGER NOT NULL DEFAULT 0/.exec(SCHEMA) || [])[0];
    ok('neon-schema.sql adds receipt_pdf_scans to mathis_usage, additively', Boolean(stmt));
    let twice = false;
    if (stmt) { try { await q(stmt); await q(stmt); twice = true; } catch (e) { twice = e.message; } }
    ok('  and the statement runs twice cleanly', twice === true, twice);
    const col = (await q("SELECT is_nullable, column_default FROM information_schema.columns WHERE table_name = 'mathis_usage' AND column_name = 'receipt_pdf_scans'"))[0];
    ok('  NOT NULL DEFAULT 0', col && col.is_nullable === 'NO' && /^0/.test(String(col.column_default)), col);
    const tableEnd = SCHEMA.indexOf('PRIMARY KEY (company_code, user_id, day)\n);');
    ok('  in its own block right after the table, with no semicolon inside its comment',
      tableEnd > 0 && SCHEMA.indexOf(stmt) > tableEnd && SCHEMA.indexOf(stmt) < SCHEMA.indexOf('MATHIS GAPS')
        && !SCHEMA.slice(tableEnd + 45, SCHEMA.indexOf(stmt)).includes(';'));

    const real = H._internal && H._internal.countPdfRead;
    const sql = typeof SAVED.sql === 'function' ? SAVED.sql() : null;
    const count = async (...a) => (real && sql ? real(...a) : null);
    const u = ID['demo.l2'];
    // Rows read and written without throwing: before this change there is no
    // column, and each check below then fails on its own.
    const rowOf = (t, v) => q(t, v).then(r => r[0] || null, () => null);
    await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]);
    const first = await count(sql, CO, u);
    const row = await rowOf('SELECT turns, receipt_pdf_scans, day = CURRENT_DATE AS today FROM mathis_usage WHERE company_code = $1 AND user_id = $2', [CO, u]);
    ok('the first PDF of the day makes the row: count 1, today, turns 0', first === true && row && row.receipt_pdf_scans === 1 && row.turns === 0 && row.today, row);
    await rowOf('UPDATE mathis_usage SET turns = 7, receipt_pdf_scans = 99 WHERE company_code = $1 AND user_id = $2', [CO, u]);
    const both = await Promise.all([count(sql, CO, u), count(sql, CO, u)]);
    const after = await rowOf('SELECT turns, receipt_pdf_scans FROM mathis_usage WHERE company_code = $1 AND user_id = $2', [CO, u]) || {};
    ok('two requests at 99 at once: exactly one passes, and the count stops at 100', both.filter(Boolean).length === 1 && after.receipt_pdf_scans === 100,
      { both, after });
    ok('  Mathis\'s turns on the same row are left alone', after.turns === 7 && after.receipt_pdf_scans === 100, after);
    const over = await count(sql, CO, u);
    ok('  the next one is refused, and the count stays 100', over === false
      && (await rowOf('SELECT receipt_pdf_scans FROM mathis_usage WHERE company_code = $1 AND user_id = $2', [CO, u]) || {}).receipt_pdf_scans === 100);
    // The limit is each person's: another login with a row of its own today
    // (5) is not held back by this one's 100.
    const other = ID['demo.buyer'];
    await rowOf("INSERT INTO mathis_usage (company_code, user_id, day, receipt_pdf_scans) VALUES ($1, $2, CURRENT_DATE, 5) ON CONFLICT (company_code, user_id, day) DO UPDATE SET receipt_pdf_scans = 5", [CO, other]);
    const theirs = await count(sql, CO, other);
    const theirRow = await rowOf('SELECT receipt_pdf_scans FROM mathis_usage WHERE company_code = $1 AND user_id = $2', [CO, other]) || {};
    ok('  another person at 5 while this one is at 100: theirs still passes, and becomes 6', theirs === true && theirRow.receipt_pdf_scans === 6, { theirs, theirRow });
    ok('  and the look before the read sees each person\'s own count', H._internal && H._internal.pdfReadsToday
      && await H._internal.pdfReadsToday(sql, CO, u) === 100 && await H._internal.pdfReadsToday(sql, CO, other) === 6
      && await H._internal.pdfReadsToday(sql, CO, ID['demo.admin']) === 0);

    // Through the handler with the real counter.
    reset();
    SEAM.sql = SAVED.sql;
    const r = await call(TOKEN['demo.l2'], pdfBody(INV));
    ok('through the handler, the 101st PDF is refused with no model call, and is not read at all', r.statusCode === 429 && !calls.length && readerCalls === 0,
      [r.statusCode, r.body, readerCalls]);
    reset();
    SEAM.sql = SAVED.sql;
    const q2 = await call(TOKEN['demo.quarry'], pdfBody(INV));
    const qrow = await rowOf('SELECT receipt_pdf_scans FROM mathis_usage WHERE company_code = $1 AND user_id = $2', [CO, ID['demo.quarry']]);
    ok('  another person\'s first PDF is read and counted for them alone', q2.statusCode === 200 && qrow && qrow.receipt_pdf_scans === 1, [q2.statusCode, qrow]);
    reset();
    SEAM.sql = SAVED.sql;
    await call(TOKEN['demo.quarry'], PHOTO_BODY);
    const qrow2 = await rowOf('SELECT receipt_pdf_scans FROM mathis_usage WHERE company_code = $1 AND user_id = $2', [CO, ID['demo.quarry']]);
    ok('  a photo is not counted', Boolean(qrow2) && qrow2.receipt_pdf_scans === 1, qrow2);
  }

  // ── the page and the deploy settings ──────────────────────────────────────
  section('the Purchase Orders page');
  {
    const PAGE = read('purchase-orders.html');
    ok('Scan Receipt\'s file input takes a PDF as well as a photo',
      /<input type="file" id="receipt-capture" accept="image\/\*,application\/pdf,\.pdf" style="display:none"/.test(PAGE));
    const pageMax = (/const SCAN_PDF_MAX_BYTES = ([^;]+);/.exec(PAGE) || [])[1];
    ok('  the page checks the same 3 MB as the endpoint before sending', pageMax && vm.runInNewContext(pageMax) === L.PDF_MAX_BYTES, pageMax);

    // The page's own two functions, run here (lifting fails, and says so, on a page without them).
    const ctx = vm.createContext({ Uint8Array, String, Array, Date, localDateStr: () => '2026-12-01' });
    let lifted = null;
    try {
      vm.runInContext('async ' + requireFn(PAGE, 'pdfBytesOf', 'purchase-orders.html'), ctx);
      vm.runInContext(requireFn(PAGE, 'scanPdfName', 'purchase-orders.html'), ctx);
    } catch (e) { lifted = e.message; }
    const { Blob } = require('buffer');
    const isPdf = async (bytes) => Boolean(await ctx.pdfBytesOf(new Blob([bytes])));
    ok('a file is a PDF only when its own first bytes are %PDF-',
      !lifted && await isPdf(INV) && !(await isPdf(Buffer.from('<html><script>alert(1)</script></html>'))) && !(await isPdf(Buffer.from(' %PDF-1.4')))
        && !(await isPdf(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))), lifted);
    const names = lifted ? [] : ['Acme Stone Invoice #1000 (final).PDF', '../../etc/passwd.pdf', '<img src=x onerror=alert(1)>.pdf', '', 'statement'].map(n => ctx.scanPdfName(n));
    ok('its name is kept to letters, digits, -, _ and ., ending .pdf, or a dated one',
      names[0] === 'Acme-Stone-Invoice-1000-final.pdf' && names[1] === 'etc-passwd.pdf' && names[2] === 'img-src-x-onerror-alert-1.pdf'
        && /^receipt-2026-12-01-[0-9a-z]+\.pdf$/.test(names[3]) && names[4] === 'statement.pdf', lifted || names);
    ok('the PDF goes on as an application/pdf blob of its bytes, opened in a new tab with noopener',
      /blob: new Blob\(\[bytes\], \{ type: 'application\/pdf' \}\)/.test(PAGE) && /target="_blank" rel="noopener">Open the PDF<\/a>/.test(PAGE));
    ok('a PDF is sent as pdfBase64 with its media type and at most 400 supplier names (what the endpoint reads)',
      /pdfBase64: await blobBase64\(held\.blob\),\s*mediaType: 'application\/pdf',\s*vendors: \(catalog\.vendors \|\| \[\]\)\.map\(v => v\.name\)\.slice\(0, SCAN_VENDOR_HINTS\)/.test(PAGE)
        && /const SCAN_VENDOR_HINTS = 400;/.test(PAGE) && /const MAX_VENDOR_HINTS = 400;/.test(read('api/ai/receipt-scan.js')));
    let size = null;
    try {
      vm.runInContext(/const scanMb = [^\n]+/.exec(PAGE)[0].replace('const ', 'var ') + '\n' + /const scanSize = [^\n]+/.exec(PAGE)[0].replace('const ', 'var '), ctx);
      size = [987, 40 * 1024, 999 * 1024, 1048575, 2.5 * 1048576].map(n => ctx.scanSize(n));
    } catch (e) { size = e.message; }
    ok('a PDF\'s size reads in KB under 1 MB, so a small invoice never shows "0.0 MB"',
      Array.isArray(size) && size.join('|') === '1 KB|40 KB|999 KB|1.0 MB|2.5 MB', size);
    ok('the waiting words no longer say the file is already saved',
      !/already saved/.test(PAGE) && /The file stays here — /.test(PAGE) && /Reading the PDF…/.test(PAGE));
    ok('(control) the PDF travels in scanState.blob and filename, so the one attach call, unchanged, carries it',
      /attachToPO\(po, shotBlob, shotName, \{ note: 'Scanned receipt', lineId: line\.id \}\)/.test(PAGE));
  }

  section('the deploy settings');
  {
    const v = JSON.parse(read('vercel.json'));
    const fn = v.functions['api/ai/receipt-scan.js'] || {};
    const pr = v.functions['api/cron/plan-reader.js'] || {};
    ok('the endpoint\'s bundle has the PDF reader (unpdf), as the plan reader\'s does', fn.includeFiles === pr.includeFiles
      && /node_modules\/unpdf\/dist\/\*\.mjs/.test(fn.includeFiles || '') && /api\/\*\*/.test(fn.includeFiles || ''), fn);
    ok('  2048 MB like every function that runs doc-text\'s reader, and still 60 s', fn.memory === 2048 && fn.maxDuration === 60, fn);
    const src = read('api/ai/receipt-scan.js');
    const readMs = Number(((/SCAN_PDF_READ_MS = ([\d_]+)/.exec(src) || [])[1] || '').replace(/_/g, ''));
    const timeout = Number(((/timeout:\s*([\d_]+)/.exec(src) || [])[1] || '').replace(/_/g, ''));
    const retries = Number((/maxRetries:\s*(\d+)/.exec(src) || [])[1]);
    ok('  the PDF read, the model call and 5 s to start the reader fit in the 60 s', readMs > 0 && readMs + timeout * (retries + 1) + 5000 < fn.maxDuration * 1000,
      { readMs, timeout, retries });
  }

  finish();
}

async function finish() {
  try { await cleanUp(); } catch (e) { console.log('cleanup:', e.message); }
  await pool.end().catch(() => {});
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(async err => {
  console.error(err && err.stack ? err.stack : err);
  failed++;
  await finish();
});
