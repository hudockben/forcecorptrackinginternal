#!/usr/bin/env node
'use strict';
/**
 * A picture dropped or picked into the Mathis chat box that is wider or
 * taller than 8,000 pixels (and under 3.75 MB, so it would go to the model as
 * itself) made the whole question fail: the model refuses any image past
 * 8,000 px a side. The owner, 2026-12-22: send such a picture as its read
 * text instead, with a plain line saying why; enforce it on the server so
 * pages opened before the change are covered too; show the line in the chat
 * box on the Mathis page and on the floating panel of the job pages.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db with test in its name> \
 *      PW_CHROMIUM=/opt/pw-browsers/chromium node scripts/test-mathis-big-picture-browser.js
 *      (schema applied: auth-schema.sql then neon-schema.sql; skips when
 *       playwright or Chromium is missing). ONLY=<words> runs the sections
 *      whose names hold them. The widget as it was before this change is
 *      read with git (see BEFORE): not found is a FAILED check, unless
 *      ALLOW_NO_OLD_WIDGET=1 (a checkout without that history);
 *      OLD_WIDGET_REVS=<rev,...> takes it from those commits only.
 *
 * What it holds the widget (mathis.js) and the server to, in Chromium,
 * against the real library, chat and module handlers on a real Postgres,
 * with the library's REAL scan reader (api/lib/doc-ocr.js, whose own
 * 8,000 px refusal marks such a picture 'too_big_to_read'):
 *   - the Mathis page: a 9,000 x 40 PNG DROPPED and a 600 x 9,000
 *     progressive JPEG PICKED are stored byte for byte under their names,
 *     never drawn or decoded on the page; each goes on as a "file only" chip
 *     with the line saying why, in plain words with its size; the question
 *     is answered (not "could not answer"), the model is handed no picture,
 *     only the note of its size; under the question "Attached: … (file
 *     only)"; several dropped together say it on that file's own line.
 *     Where the library's answer says this login may have it read again
 *     (canReread), the line points to Read again in the Library, as the
 *     floating panel's does (the owner's yes, 2026-12-26); one whose answer
 *     says canReread false, and a 9,000 x 9,000 one (past what the copies
 *     cover), keep "but cannot read it";
 *   - one exactly 8,000 px wide goes as before: a plain chip, no line, the
 *     model handed it byte for byte;
 *   - the Mathis page's Library drawer: such a picture attached from the
 *     library (Mathis.library.attach) is a "file only" chip; one the reader
 *     refused for its BYTES (3.85 MB, past the reader's 3,750,000 but under
 *     3,932,160, and 64 x 64) is a plain chip and goes to the model as a
 *     picture, byte for byte;
 *   - one that arrives damaged (a part changed on its way): no chip, and
 *     the line is the library's own words, never that it is too big;
 *   - a job page's floating panel (tracker.html), which files nothing: the
 *     same drop and pick are stored byte for byte, put no chip on, and the
 *     line says why as a refusal; a question after carries nothing. Where
 *     the library's answer says this login may have it read again
 *     (canReread: the reader refused it for its size when no smaller copies
 *     could be made), the line points to Read again in the Library on the
 *     Mathis page (the owner's "Use recommendations", 2026-12-25); a
 *     9,000 x 9,000 one (past what the copies cover, canReread false), one
 *     whose answer says canReread false, and one whose answer does not say
 *     (no canReread at all), are told to attach a smaller copy, as before.
 *     One whose sides the page cannot read (its header's check sum wrong)
 *     but the library's reader refuses for them is pointed to Read again
 *     too, in a line that names no size;
 *   - one the library could read text from (a reader that returns text):
 *     a plain chip, the line says Mathis reads its text instead, and the
 *     model is handed that text, not the picture; on the panel, and on the
 *     Mathis page with the Library drawer open (read again after the
 *     upload, which must not take that line away);
 *   - pages opened before the change (the widget as it was, served for one
 *     load): on the Mathis page the question is answered and the model gets
 *     the note, not the picture; on the panel the question is refused with
 *     the server's sentence, before the model is asked.
 *   - read from smaller copies (the owner, 2026-12-23): since that change the
 *     library's reader reads such a picture from temporary smaller copies
 *     made in the server's Chromium (api/lib/picture-pieces.js). The
 *     sections above run as when none can be made (the reader's Chromium
 *     does not start), which keeps every line they check. With Chromium:
 *     a 9,000 x 400 PNG dropped on the Mathis page and a 1,500 x 12,000 PNG
 *     picked on a job page's panel are stored byte for byte and get their
 *     text read (the reader handed only copies within its limits, four and
 *     five of them, never the picture); each is a plain chip with the line
 *     saying Mathis reads its text instead; the question hands the model
 *     that text, not the picture; nothing but the text is stored.
 *   - Read again in the Library drawer (the owner, 2026-12-23): a 1,500 x
 *     12,000 picture refused when no copies could be made is offered Read
 *     again as the real listing gives it, with the line "Too large to read
 *     as uploaded. Use Read again to read it from smaller copies. The
 *     original is kept."; Read again reads it from five copies (ready, its
 *     chip no longer "file only"); a 9,000 x 9,000 one (past what the copies
 *     cover) keeps its own sentence and no Read again. A Read again whose
 *     copies cannot be made just then says so in the drawer's line (not
 *     "Use Read again" over again), and the row keeps its Read again.
 *
 * The stand-in model answers 400, as the API does, for any picture past
 * 8,000 px a side that it is handed; it knows the pictures by fingerprint
 * from the list made here, never from the code under test.
 *
 * Harness: as scripts/test-mathis-paste-shrink-browser.js. Company BIGPIC;
 * an invented job, files and people. Every row it stores is deleted at the
 * end.
 */

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const zlib   = require('zlib');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, process.env.CHROME_EXECUTABLE_PATH, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }
// The library's reader makes a big picture's copies in the server's own
// Chromium (api/lib/pdf.js launchBrowser): the same binary.
if (!process.env.CHROME_EXECUTABLE_PATH) process.env.CHROME_EXECUTABLE_PATH = CHROME;

const { Pool } = require('pg');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-big-picture-browser-secret';
process.env.DATABASE_URL = 'postgres://bigpic:test@ep-bigpic-test.us-east-2.aws.neon.tech/neondb';
// The model is stubbed below; this placeholder only gets the handlers past
// their "configured?" checks. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
process.env.S3_ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
process.env.S3_BUCKET = 'fct-test';
process.env.S3_ACCESS_KEY_ID = 'test';
process.env.S3_SECRET_ACCESS_KEY = 'test';

const OFF_BOX = [];
global.fetch = async url => { OFF_BOX.push(String(url)); throw new Error('no network in this test: ' + url); };

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1200) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout = 6000) {
  const end = Date.now() + timeout;
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v || Date.now() > end) return v;
    await sleep(80);
  }
}

// What the person is told (the owner's call: a plain line saying why).
const LIMIT_WORDS = '8,000 pixels wide or tall at most';
const head = sides => `This picture is ${sides} pixels: too big for Mathis to look at (${LIMIT_WORDS})`;
const FILE_LINE = sides => `${head(sides)}, and no text could be read from it. Mathis can file it onto an order or into Documents, but cannot read it.`;
// The Mathis page's own line for a picture the library says this login may have read again.
const FILE_AGAIN_LINE = sides => `${head(sides)}, and no text could be read from it. Mathis can file it onto an order or into Documents. Open it in the Library and use Read again to read it.`;
const PANEL_LINE = sides => `${head(sides)}, and no text could be read from it. It is kept in your library, but it cannot go with a question. Attach a smaller copy instead.`;
// The same refusal for a picture the library says this login may have read again.
const PANEL_AGAIN_LINE = sides => `${head(sides)}, and no text could be read from it. It is kept in your library. Open it in the Library on the Mathis page and use Read again to read it.`;
// …for one whose size in pixels the page could not read.
const PANEL_AGAIN_NO_SIZE = `This picture is too big for Mathis to look at (${LIMIT_WORDS}), and no text could be read from it. It is kept in your library. Open it in the Library on the Mathis page and use Read again to read it.`;
const TEXT_LINE = sides => `${head(sides)}, so Mathis reads the text in it instead.`;
const SERVER_409 = (title, sides) => `"${title}" is ${sides} pixels: too big for Mathis to look at (${LIMIT_WORDS}), and no text could be read from it, so the question was not sent. It is still in your library. Attach a smaller copy instead.`;
const MODEL_NOTE = sides => `This picture is ${sides} pixels: too big to be shown to you (${LIMIT_WORDS})`;
const NO_ANSWER = 'Mathis could not answer that just now.';
// The widget as it was before this change, for "a page opened before it":
// mathis.js as pushed at 0bdaf401 (the very file this change started from),
// else, in this checkout's own history, mathis.js just before the commit
// that brought in its pictureSize, so an amend or a rebase of this change
// never loses it. OLD_WIDGET_REVS=<rev,...> names the only commits to take
// it from. Not found: a failed check, unless ALLOW_NO_OLD_WIDGET=1.
const BEFORE = String(process.env.OLD_WIDGET_REVS || '0bdaf4015b72de894e40e561f7577bf76d1e1e67').split(',').map(x => x.trim()).filter(Boolean);
function gitOut(args) {
  try { return execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1048576 }); }
  catch (e) { return null; }
}
function widgetBefore() {
  const revs = BEFORE.slice();
  if (!process.env.OLD_WIDGET_REVS) {
    const brought = String(gitOut(['log', '--format=%H', '-S', 'function pictureSize(', '--', 'mathis.js']) || '').trim().split('\n').filter(Boolean).pop();
    if (brought) revs.push(brought + '^');
  }
  for (const rev of revs) {
    const src = gitOut(['show', rev + ':mathis.js']);
    if (src && /Mathis/.test(src) && !/function pictureSize\(/.test(src)) return { rev, src };
  }
  return { rev: null, src: null, tried: revs };
}

// ── Postgres, through the real Neon driver ─────────────────────────────────
const pool = new Pool({ connectionString: URL_, max: 8 });
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const realNeon = require('@neondatabase/serverless');
const RAW = { rowMode: 'array', types: { getTypeParser: () => v => v } };
realNeon.neonConfig.fetchFunction = async (url, init) => {
  const batch = JSON.parse(init.body);
  const shape = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
  if (Array.isArray(batch.queries)) {
    const tx = await pool.connect();
    let out, st = 200;
    try {
      await tx.query('BEGIN');
      const results = [];
      for (const x of batch.queries) results.push(shape(await tx.query({ text: x.query, values: x.params, ...RAW })));
      await tx.query('COMMIT');
      out = JSON.stringify({ results });
    } catch (e) { await tx.query('ROLLBACK').catch(() => {}); st = 400; out = JSON.stringify({ message: e.message, code: e.code }); }
    finally { tx.release(); }
    return new Response(out, { status: st, headers: { 'Content-Type': 'application/json' } });
  }
  let body, status = 200;
  try { body = JSON.stringify(shape(await pool.query({ text: batch.query, values: batch.params, ...RAW }))); }
  catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
  return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
};

// ── The pictures (invented), and the stand-in model's list of their sizes ──
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const SIDES = new Map();             // fingerprint -> [width, height], of every picture made here
function crc32(buf) {
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    let c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
// A whole PNG, w x h of one grey (a valid picture, tiny as a file), and a
// comment that makes each one's bytes its own.
function png(w, h, salt) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  const raw = Buffer.alloc((w + 1) * h, 0xc8);
  for (let y = 0; y < h; y++) raw[y * (w + 1)] = 0;
  const b = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr),
    pngChunk('tEXt', Buffer.from('Comment\0' + salt, 'latin1')), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
  SIDES.set(sha(b), [w, h]);
  return b;
}
// The same PNG with its header's check sum (the IHDR's CRC) made wrong: the
// page's reader of a picture's sides (mathis.js pictureSize) gives no size
// for it, while the library's scan reader (doc-ocr.js imageSize) still reads
// w x h from it.
function badSumPng(w, h, salt) {
  const b = Buffer.from(png(w, h, salt));
  b[29] ^= 0xff;
  SIDES.set(sha(b), [w, h]);
  return b;
}
// A progressive JPEG's header (SOF2), w x h, and a little scan.
function jpeg(w, h, salt) {
  const seg = (m, p) => Buffer.concat([Buffer.from([0xff, m, (p.length + 2) >> 8, (p.length + 2) & 255]), Buffer.from(p)]);
  const b = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    seg(0xfe, [...Buffer.from(salt, 'latin1')]), seg(0xdb, [0].concat(Array(64).fill(4))),
    seg(0xc2, [8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]),
    seg(0xc4, [0, 0, 1].concat(Array(14).fill(0), [0])), seg(0xda, [1, 1, 0, 0, 0, 0]), Buffer.from([0x2a, 0x55, 0xff, 0x00, 0x12, 0xff, 0xd9])]);
  SIDES.set(sha(b), [w, h]);
  return b;
}
// A 64 x 64 PNG of `bytes` bytes in all (its comment made long).
function heavyPng(bytes, salt) {
  const base = png(64, 64, salt).length;
  const b = png(64, 64, salt + ' '.repeat(bytes - base));
  if (b.length !== bytes) throw new Error('heavyPng: ' + b.length);
  return b;
}
const tooBigForModel = b64 => { const s = SIDES.get(sha(Buffer.from(String(b64 || ''), 'base64'))); return Boolean(s) && (s[0] > 8000 || s[1] > 8000); };
const imagesIn = body => (body.messages || []).flatMap(m => (Array.isArray(m.content) ? m.content : [])).filter(x => x && x.type === 'image');

// ── The stand-in model: Mathis's chat (create) and the library's reader (stream)
const sdkPath = require.resolve('@anthropic-ai/sdk');
const sent = [];                     // every chat request
const read = [];                     // every request of the scan reader
function* eventsFor(text) {
  yield { type: 'message_start', message: {} };
  yield { type: 'content_block_start', index: 0, content_block: { type: 'text' } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
  yield { type: 'content_block_stop', index: 0 };
  yield { type: 'message_delta', delta: { stop_reason: 'end_turn' } };
  yield { type: 'message_stop' };
}
const refused = () => { const e = new Error('400 invalid_request_error: image dimensions exceed max allowed size: 8000 pixels'); e.status = 400; return e; };
function FakeAnthropic() {
  this.messages = {
    create: (body) => {
      sent.push(body);
      if (imagesIn(body).some(i => tooBigForModel(i.source && i.source.data))) return Promise.reject(refused());
      const gen = eventsFor('That is a sample picture.');
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
    stream: (body) => {
      read.push(body);
      if (imagesIn(body).some(i => tooBigForModel(i.source && i.source.data))) throw refused();
      return { abort() {}, finalMessage: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sample picture words zqlpictok.' }] }) };
    },
  };
}
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const jwt = require('jsonwebtoken');
const handler = rel => { try { return require(path.join(ROOT, rel)); } catch (e) { console.log('    (no ' + rel + ': ' + e.message + ')'); return null; } };
const HANDLERS = {
  '/api/ai/mathis':         handler('api/ai/mathis.js'),
  '/api/ai/mathis-library': handler('api/ai/mathis-library.js'),
  '/api/ai/mathis-module':  handler('api/ai/mathis-module.js'),
};
// The library reads a picture with its REAL scan reader (the stand-in model
// above behind it), whose own limits refuse one past 8,000 px a side. With
// READER.text on, a reader that returns text for any picture: a picture
// whose text could be read.
const LIB = require(path.join(ROOT, 'api/lib/mathis-library.js'));
const OCR = require(path.join(ROOT, 'api/lib/doc-ocr.js'));
OCR._deps.Anthropic = FakeAnthropic;
OCR._deps.env = { ANTHROPIC_API_KEY: 'sk-ant-test-stub' };
const READER = { text: false };
const TEXT_READER = { ocrDocument: async () => ({ pages: [{ page: 1, text: 'Sample gate ticket zqlbigtok, 18 tons.' }] }) };
LIB._deps.docOcr = () => (READER.text ? TEXT_READER : OCR);
// Whether the reader can make a big picture's smaller copies: not in the
// sections written before they could be made (its Chromium does not start,
// so it refuses such a picture as it always did); yes in "Read from smaller
// copies" (the server's real Chromium).
const NO_CHROME = async () => { throw new Error('the reader\'s Chromium does not start in this section'); };
OCR._deps.launch = NO_CHROME;

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'BIGPIC';
const PEOPLE = { 'pat.s': { name: 'Pat S.', role: 'admin', roles: { turf: 'admin', paving: 'admin' } } };
const IDS = {}, TOKENS = {};
const JOB = { id: 'bp1', 'project-name': 'Sample Field 3', 'job-number': '99-003', status: 'In Progress',
  bidItems: [{ id: 'b1', cost_code: '02-200', sub_code: '10', description: 'Sample Base', unit: 'TON', quantity: '100' }] };

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Fields Co', '{turf,paving}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, false) RETURNING id`, [username, CO, p.role, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = Number(id);
    TOKENS[username] = jwt.sign({ userId: Number(id), username, name: p.name, companyCode: CO, role: p.role, divisionRoles: p.roles }, process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['bp1']);
  await blob('fct_project_bp1', JOB);
  await blob('fct_lists', { suppliers: [{ name: 'Sample Supply', state: '', address: '', phone: '', website: '' }], employees: [{ name: 'Pat S.' }],
    equipment: [], _crm_lists_seeded: true });
}
const docByName = async filename => (await q(`SELECT id, filename, title, status, error, error_code, content_type, size_bytes, sha256
  FROM mathis_library_docs WHERE company_code = $1 AND filename = $2 ORDER BY id DESC`, [CO, filename]))[0] || null;
async function storedBytes(id) {
  const parts = await q('SELECT part_no, bytes FROM mathis_library_parts WHERE doc_id = $1 ORDER BY part_no', [id]);
  return Buffer.concat(parts.map(p => p.bytes));
}
async function stored(filename) {
  const doc = await docByName(filename);
  if (!doc) return null;
  const bytes = await storedBytes(doc.id);
  return { doc, bytes, sha: sha(bytes) };
}

// ── The server ──────────────────────────────────────────────────────────────
const st = { calls: [], oldWidget: null, damage: false, noReread: false, rereadUnsaid: false };
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.mjs': 'text/javascript' };
function readBody(req) {
  return new Promise(resolve => {
    const ch = [];
    req.on('data', d => ch.push(d));
    req.on('end', () => resolve(Buffer.concat(ch).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}
const userOf = req => { try { return jwt.verify(String(req.headers.authorization || '').replace(/^Bearer /, ''), process.env.JWT_SECRET).username; } catch { return null; } };
async function dataApi(req, u, p, send) {
  const key = decodeURIComponent(p.slice('/api/data/'.length));
  const readKey = async k => { const r = await q('SELECT value, updated_at FROM app_data WHERE key = $1', [CO + ':' + k]); return r[0] || null; };
  if (key === '_batch') {
    const values = {};
    for (const k of String(u.searchParams.get('keys') || '').split(',').filter(Boolean)) { const r = await readKey(k); if (r) values[k] = r.value; }
    return send(200, { values });
  }
  if (key === '_keys') { const idx = await readKey('fct_projects_index'); return send(200, { ids: idx && Array.isArray(idx.value) ? idx.value : [] }); }
  if (req.method === 'GET') { const r = await readKey(key); return send(200, { value: r ? r.value : null, updatedAt: r ? r.updated_at : null }); }
  return send(200, { ok: true, updatedAt: new Date().toISOString() });
}
function stub(p) {
  if (p === '/api/purchase-orders') return { purchaseOrders: [], updatedAt: '2026-12-01T00:00:00.000Z', retiredNumbers: [] };
  if (p === '/api/daily-rows') return { rows: [], hasMore: false };
  if (p === '/api/deadlines') return { deadlines: [] };
  return {};
}
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (p.startsWith('/_vercel/')) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(''); }
  if (p.startsWith('/api/')) {
    const raw = req.method !== 'GET' && req.method !== 'HEAD' ? await readBody(req) : '';
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    const kept = body && typeof body.data === 'string' ? Object.assign({}, body, { data: '(' + body.data.length + ')' }) : body;
    const call = { method: req.method, path: p, query: Object.fromEntries(u.searchParams), body: kept, user: userOf(req), at: Date.now(), status: null };
    st.calls.push(call);
    const send = (code, o) => { call.status = code; res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    // A part damaged on its way (st.damage, once): one character of it
    // changed, the same length, so the library finds the fingerprint wrong.
    if (st.damage && p === '/api/ai/mathis-library' && req.method === 'PUT' && typeof body.data === 'string' && body.data.length > 8) {
      st.damage = false;
      body = Object.assign({}, body, { data: (body.data[0] === 'A' ? 'B' : 'A') + body.data.slice(1) });
    }
    const h = HANDLERS[p];
    if (!h && p.startsWith('/api/data/')) return dataApi(req, u, p, send);
    if (!h) return send(200, stub(p));
    res.status = c => { res.statusCode = c; return res; };
    res.json = o => {
      // A finish answer that says this login may not have it read again
      // (st.noReread), whatever the library found: the line must follow it.
      if (st.noReread && p === '/api/ai/mathis-library' && body && body.action === 'finish' && o && o.document) {
        o = Object.assign({}, o, { document: Object.assign({}, o.document, { canReread: false }) });
      }
      // A finish answer that does not say (no canReread at all, st.rereadUnsaid):
      // only an answer that says yes may point to Read again.
      if (st.rereadUnsaid && p === '/api/ai/mathis-library' && body && body.action === 'finish' && o && o.document) {
        const doc = Object.assign({}, o.document);
        call.unsaid = 'canReread' in doc;
        delete doc.canReread;
        o = Object.assign({}, o, { document: doc });
      }
      call.status = res.statusCode;
      if (!res.headersSent) res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(o));
      return res;
    };
    try { await h({ method: req.method, url: req.url, query: call.query, body, headers: req.headers }, res); }
    catch (e) {
      console.log('    (handler threw)', p, e.message);
      if (!res.headersSent) { res.statusCode = 500; res.end('{"error":"threw"}'); }
    }
    if (call.status == null) call.status = res.statusCode;
    if (!res.writableEnded) res.end();
    return;
  }
  // A page opened before the change: the widget as it was, for this load.
  if (p === '/mathis.js' && st.oldWidget) {
    res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
    return res.end(st.oldWidget);
  }
  const f = path.join(ROOT, decodeURIComponent(p === '/' ? '/index.html' : p));
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

const starts = () => st.calls.filter(c => c.path === '/api/ai/mathis-library' && c.method === 'POST' && c.body && c.body.action === 'start');
const asks = () => st.calls.filter(c => c.path === '/api/ai/mathis' && c.method === 'POST');
// Every read of the library's list (the Library drawer's, among them).
const libLists = () => st.calls.filter(c => c.path === '/api/ai/mathis-library' && c.method === 'GET' && !c.query.id && !c.query.probe);

// ── Browser helpers ─────────────────────────────────────────────────────────
const ONLY = process.env.ONLY ? String(process.env.ONLY).toLowerCase() : '';
let browser;
async function newContext() {
  return browser.newContext({ viewport: { width: 1440, height: 900 }, timezoneId: 'America/Chicago', locale: 'en-US' });
}
function userFor(name) {
  const p = PEOPLE[name];
  return { id: IDS[name], username: name, name: p.name, role: p.role, companyCode: CO, divisionRoles: p.roles, allowedDivisions: Object.keys(p.roles) };
}
// In every page: files made from bytes handed in, dropped or picked as the
// browser hands them over, and a count of every attempt to draw or decode a
// picture (an Image loading a blob, createImageBitmap, a picture drawn on a
// canvas, a JPEG made of one) while kit.watch is on.
const PAGE_KIT = () => {
  const kit = window.__bp = { files: {}, watch: false, decodes: [] };
  // (The Mathis page's background draws canvases onto canvases all the
  // while: only a picture drawn, or a JPEG made, counts.)
  const di = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (img) {
    if (kit.watch && (img instanceof HTMLImageElement || (typeof ImageBitmap === 'function' && img instanceof ImageBitmap))) kit.decodes.push('drawImage');
    return di.apply(this, arguments);
  };
  const tb = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = function (cb, type, qq) {
    if (kit.watch && /jpeg/.test(String(type))) kit.decodes.push('toBlob ' + type);
    return tb.call(this, cb, type, qq);
  };
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  Object.defineProperty(HTMLImageElement.prototype, 'src', {
    configurable: true, enumerable: src.enumerable,
    get() { return src.get.call(this); },
    set(v) { if (kit.watch && /^blob:/.test(String(v))) kit.decodes.push('image ' + String(v).slice(0, 40)); src.set.call(this, v); },
  });
  if (typeof window.createImageBitmap === 'function') {
    const cib = window.createImageBitmap;
    window.createImageBitmap = function () { if (kit.watch) kit.decodes.push('createImageBitmap'); return cib.apply(this, arguments); };
  }
  kit.make = (key, b64, name, type) => {
    const b = atob(b64); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
    kit.files[key] = new File([u], name, { type });
    return u.length;
  };
  kit.drop = (sel, keys) => {
    const el = document.querySelector(sel);
    const dt = new DataTransfer();
    keys.forEach(k => dt.items.add(kit.files[k]));
    Object.defineProperty(dt, 'effectAllowed', { configurable: true, get: () => 'all', set() {} });
    const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, composed: true });
    el.dispatchEvent(ev);
    return { prevented: ev.defaultPrevented };
  };
  // As a browser hands over a picture off the clipboard (made as the paste is read).
  kit.paste = (sel, keys) => {
    const el = document.querySelector(sel);
    const dt = new DataTransfer();
    keys.forEach(k => { const f = kit.files[k]; dt.items.add(new File([f], f.name, { type: f.type })); });
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
    el.dispatchEvent(ev);
    return { prevented: ev.defaultPrevented };
  };
  kit.pick = key => {
    const input = document.getElementById('mathis-file');
    const dt = new DataTransfer();
    dt.items.add(kit.files[key]);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
};
async function newPage(ctx, user, o = {}) {
  const page = await ctx.newPage();
  page.setDefaultTimeout(20000);
  page.errors = [];
  page.on('pageerror', e => page.errors.push('pageerror: ' + e.message + ' @ ' + String(e.stack || '').split('\n').slice(1, 3).join(' ')));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ token, u, division }) => {
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    ['turf', 'paving'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    if (division) localStorage.setItem('fct_division', division);
  }, { token: TOKENS[user], u: userFor(user), division: o.division || null });
  await page.addInitScript(PAGE_KIT);
  return page;
}
const widgetErrors = page => page.errors.filter(e => /mathis\.js/.test(e));
async function openTracker(ctx, user) {
  const page = await newPage(ctx, user, { division: 'turf' });
  await page.goto((await BASE) + '/tracker.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function' && typeof projectsList !== 'undefined'
    && projectsList.some(p => p.id === 'bp1'), null, { timeout: 45000 });
  await sleep(500);
  await page.evaluate(() => document.getElementById('mathis-launch').click());
  await page.waitForSelector('#mathis-clip:not([hidden])', { timeout: 10000 });
  return page;
}
async function openConsole(ctx, user) {
  const page = await newPage(ctx, user);
  await page.goto((await BASE) + '/mathis.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 20000 });
  await sleep(400);
  await page.waitForSelector('#mathis-clip:not([hidden])', { timeout: 10000 });
  return page;
}
const chipInfo = page => page.evaluate(() => [...document.querySelectorAll('#mathis-attach .mathis-chip')].map(c => ({
  title: c.querySelector('span') ? c.querySelector('span').textContent : '',
  tags: [...c.querySelectorAll('em')].map(e => e.textContent),
})));
const line = page => page.evaluate(() => { const l = document.querySelector('#mathis-attach .mathis-up'); return l ? { text: l.textContent, err: l.classList.contains('err') } : null; });
const settled = page => page.waitForFunction(() => !(window.Mathis && window.Mathis.library && window.Mathis.library.uploading()), null, { timeout: 90000 });
const clearChips = page => page.evaluate(() => { document.querySelectorAll('#mathis-attach .mathis-chip button').forEach(b => b.click()); });
async function make(page, key, bytes, name, type) {
  return page.evaluate(([k, b, n, t]) => window.__bp.make(k, b, n, t), [key, bytes.toString('base64'), name, type]);
}
// Drop or pick one file made here; resolves once its upload is over, with
// what was uploaded, the chips, the line, and every draw or decode meanwhile.
async function put(page, how, key) {
  const s = starts().length;
  await page.evaluate(() => { window.__bp.decodes = []; window.__bp.watch = true; });
  const r = how === 'drop' ? await page.evaluate(k => window.__bp.drop('#mathis-input', [k]), key)
    : how === 'paste' ? await page.evaluate(k => window.__bp.paste('#mathis-input', [k]), key)
      : await page.evaluate(k => { window.__bp.pick(k); return { prevented: true }; }, key);
  await sleep(150);
  await until(async () => starts().length > s, 15000);
  await settled(page);
  await sleep(200);
  const decodes = await page.evaluate(() => { window.__bp.watch = false; return window.__bp.decodes.slice(); });
  return { r, up: starts().slice(s).map(c => c.body), chips: await chipInfo(page), line: await line(page), decodes };
}
async function ask(page, text) {
  const a0 = asks().length, m0 = sent.length;
  const errs0 = await page.evaluate(() => document.querySelectorAll('#mathis-log .mathis-msg.err').length);
  const took = await page.evaluate(t => window.Mathis.ask(t), text);
  if (!took) throw new Error('the widget did not take the question: ' + text);
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 30000 });
  await sleep(250);
  const call = asks().slice(a0)[0] || null;
  const errs = await page.evaluate(n => [...document.querySelectorAll('#mathis-log .mathis-msg.err')].slice(n).map(e => e.textContent), errs0);
  const note = await page.evaluate(() => { const n = [...document.querySelectorAll('#mathis-log .mathis-attached')].pop(); return n ? n.textContent : null; });
  const bodies = sent.slice(m0);
  return { call, status: call && call.status, attachments: call && call.body && call.body.attachments, errs, note, bodies,
    images: bodies.flatMap(imagesIn), words: JSON.stringify(bodies.map(b => b.messages)) };
}

// ── Sections ────────────────────────────────────────────────────────────────
async function sectionConsole() {
  const ctx = await newContext();
  const page = await openConsole(ctx, 'pat.s');

  // (control) A screenshot pasted off the clipboard is looked at by the
  // browser (fitPicture loads it to read its size): the count sees that.
  await make(page, 'shot', png(120, 80, 'console shot'), 'image.png', 'image/png');
  const c = await put(page, 'paste', 'shot');
  ok('(control) a small screenshot pasted is loaded by the browser to be measured, and the count sees it; it goes on with no line',
    c.r.prevented && c.up.length === 1 && c.decodes.some(x => /^image blob:/.test(x)) && c.chips.length === 1 && c.line === null, [c.decodes, c.chips, c.line]);
  await clearChips(page);

  // DROPPED: a 9,000 x 40 PNG.
  const gate = png(9000, 40, 'console gate');
  await make(page, 'gate', gate, 'Sample gate photo.png', 'image/png');
  const d = await put(page, 'drop', 'gate');
  const sd = await stored('Sample gate photo.png');
  ok('(setup) a 9,000 x 40 PNG under the byte limit is DROPPED on the Mathis page, and uploaded once', d.r.prevented && d.up.length === 1 && gate.length < 3932160, d.up);
  ok('  stored byte for byte under its own name, never changed; the library\'s reader refused it for its size',
    sd && sd.sha === sha(gate) && sd.doc.status === 'no_text' && sd.doc.error_code === 'too_big_to_read', sd && sd.doc);
  ok('  never drawn or decoded on the page (its size is read from its bytes)', d.decodes.length === 0, d.decodes);
  ok('  it goes on as a "file only" chip', d.chips.length === 1 && d.chips[0].title === 'Sample gate photo' && d.chips[0].tags.join() === 'file only', d.chips);
  // What the library says of it to this login now (its own answer, as the page reads it).
  const offered = id => page.evaluate(i => window.Mathis.library.get(i).then(x => x.canReread), id).catch(e => 'threw: ' + e.message);
  ok('  (setup) no smaller copies could be made, and the library offers this login Read again (canReread)',
    sd && (await offered(sd.doc.id)) === true, sd && sd.doc);
  ok('* and the line says why, in plain words with its size (not as a refusal), and points to Read again in the Library',
    d.line && !d.line.err && d.line.text === FILE_AGAIN_LINE('9,000 \u00d7 40'), d.line);
  const a = await ask(page, 'What does this sample gate photo show?');
  ok('the question is answered (not "' + NO_ANSWER + '")', a.status === 200 && a.errs.length === 0 && a.attachments && a.attachments.length === 1
    && Number(a.attachments[0]) === Number(sd && sd.doc.id), [a.status, a.errs, a.attachments]);
  ok('  the model is handed no picture, only the note of its size and that it is to be filed only', a.bodies.length >= 1 && a.images.length === 0
    && a.words.includes(MODEL_NOTE('9,000 \u00d7 40')) && a.words.includes('attached to be filed only'), [a.images.length, a.words.slice(0, 300)]);
  ok('  under the question: "Attached: Sample gate photo (file only)"', a.note === 'Attached: Sample gate photo (file only)', a.note);

  // PICKED with the paperclip: a progressive JPEG, 600 x 9,000.
  const tall = jpeg(600, 9000, 'console tall');
  await make(page, 'tall', tall, 'Sample tall photo.jpg', 'image/jpeg');
  const p = await put(page, 'pick', 'tall');
  const sp = await stored('Sample tall photo.jpg');
  ok('a 600 x 9,000 progressive JPEG PICKED with the paperclip: stored byte for byte, never decoded here',
    p.up.length === 1 && sp && sp.sha === sha(tall) && sp.doc.error_code === 'too_big_to_read' && p.decodes.length === 0, [p.up, sp && sp.doc, p.decodes]);
  ok('* a "file only" chip, and the line with its size, pointing to Read again', p.chips.length === 1 && p.chips[0].tags.join() === 'file only'
    && p.line && !p.line.err && p.line.text === FILE_AGAIN_LINE('600 \u00d7 9,000'), [p.chips, p.line]);
  const a2 = await ask(page, 'Read this sample photo.');
  ok('  the question is answered; no picture to the model, the note of its size', a2.status === 200 && a2.errs.length === 0 && a2.images.length === 0
    && a2.words.includes(MODEL_NOTE('600 \u00d7 9,000')) && a2.note === 'Attached: Sample tall photo (file only)', [a2.status, a2.errs, a2.note]);

  // Exactly 8,000 wide: as before.
  const edge = png(8000, 1, 'console edge');
  await make(page, 'edge', edge, 'Sample edge photo.png', 'image/png');
  const e = await put(page, 'drop', 'edge');
  const se = await stored('Sample edge photo.png');
  ok('one exactly 8,000 x 1 (the limit itself): a plain chip and no line', e.chips.length === 1 && e.chips[0].tags.length === 0 && e.line === null
    && se && se.doc.status === 'ready', [e.chips, e.line, se && se.doc.status]);
  const a3 = await ask(page, 'What is this sample strip?');
  ok('  and the model is handed it as a picture, byte for byte the stored file', a3.status === 200 && a3.images.length === 1
    && a3.images[0].source.data === edge.toString('base64'), [a3.status, a3.images.length]);

  // Several dropped together: said on that file's own line.
  const batch = png(9000, 40, 'console batch');
  await make(page, 'batch', batch, 'Sample batch photo.png', 'image/png');
  await make(page, 'note', Buffer.from('Sample note about the gate.'), 'Sample gate note.txt', 'text/plain');
  const s0 = starts().length;
  await page.evaluate(() => window.__bp.drop('#mathis-input', ['batch', 'note']));
  await until(async () => starts().length >= s0 + 2 && !(await page.evaluate(() => window.Mathis.library.uploading())), 30000);
  await sleep(400);
  const bc = await chipInfo(page), bl = await line(page);
  ok('* dropped together with a note: both go on, the picture "file only", and its own line names it and says why, pointing to Read again',
    bc.length === 2 && bc.some(c => c.title === 'Sample batch photo' && c.tags.join() === 'file only') && bc.some(c => c.title === 'Sample gate note' && !c.tags.length)
      && bl && !bl.err && bl.text === '\u201cSample batch photo.png\u201d: ' + FILE_AGAIN_LINE('9,000 \u00d7 40'), [bc, bl]);
  await clearChips(page);

  // The library's answer decides it, never the page: the same kind of
  // picture whose finish answer says canReread false keeps the line it had.
  st.noReread = true;
  let n;
  try {
    const gate2 = png(9000, 40, 'console gate no reread');
    await make(page, 'gate2', gate2, 'Sample gate photo two.png', 'image/png');
    n = await put(page, 'drop', 'gate2');
  } finally { st.noReread = false; }
  const sn = await stored('Sample gate photo two.png');
  ok('a 9,000 x 40 PNG whose finish answer says canReread false: a "file only" chip, and the line says Mathis cannot read it, never Read again',
    sn && sn.doc.error_code === 'too_big_to_read' && n.chips.length === 1 && n.chips[0].tags.join() === 'file only'
      && n.line && !n.line.err && n.line.text === FILE_LINE('9,000 \u00d7 40') && !/Read again/.test(n.line.text), [n.chips, n.line]);
  await clearChips(page);

  // Past the reader's byte limit (3,750,000) but under the one for going as
  // itself (3,932,160), and 64 x 64: the reader refuses it for its bytes,
  // and it still goes to Mathis as a picture.
  const heavy = heavyPng(3850000, 'console heavy');
  await make(page, 'heavy', heavy, 'Sample heavy photo.png', 'image/png');
  const hv = await put(page, 'drop', 'heavy');
  const sh = await stored('Sample heavy photo.png');
  ok('a 64 x 64 picture of 3.85 MB DROPPED (past the reader\'s 3,750,000 bytes, under 3,932,160): the reader refused it for its bytes; a plain chip, no line',
    heavy.length > 3750000 && heavy.length < 3932160 && sh && sh.sha === sha(heavy) && sh.doc.error_code === 'too_big_to_read'
      && hv.chips.length === 1 && hv.chips[0].tags.length === 0 && hv.line === null, [heavy.length, sh && sh.doc, hv.chips, hv.line]);
  await clearChips(page);

  // Damaged on its way up (a part changed): the library keeps none of it,
  // and the line is its own words, never that it is too big (though its
  // size was read here as 9,000 x 40).
  const dmg = png(9000, 40, 'console damaged');
  await make(page, 'dmg', dmg, 'Sample damaged photo.png', 'image/png');
  st.damage = true;
  const dg = await put(page, 'drop', 'dmg');
  st.damage = false;
  const sdg = await docByName('Sample damaged photo.png');
  ok('a 9,000 x 40 picture that arrives damaged: no chip, and the line is the library\'s own words, not that it is too big',
    sdg && sdg.status === 'failed' && sdg.error_code === 'damaged' && dg.chips.length === 0 && dg.line && dg.line.err
      && dg.line.text.indexOf(String(sdg.error)) === 0 && !/too big/.test(dg.line.text), [sdg, dg.chips, dg.line]);
  await clearChips(page);
  ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
  await ctx.close();

  // The Library drawer: attached from the library (a page that never saw it uploaded).
  const ctx2 = await newContext();
  const page2 = await openConsole(ctx2, 'pat.s');
  const doc = await page2.evaluate(id => fetch('/api/ai/mathis-library?id=' + id, { headers: { Authorization: 'Bearer ' + localStorage.getItem('fct_token') } })
    .then(r => r.json()).then(j => j.document), Number(sd && sd.doc.id));
  const took = await page2.evaluate(dd => window.Mathis.library.attach(dd), doc);
  const lc = await chipInfo(page2);
  ok('the Library drawer: a picture the reader refused for its size (under 3.75 MB), attached from the library, is a "file only" chip',
    doc && doc.errorCode === 'too_big_to_read' && Number(doc.sizeBytes) <= 2097152 && took === true && lc.length === 1 && lc[0].tags.join() === 'file only',
    [doc && { status: doc.status, errorCode: doc.errorCode, sizeBytes: doc.sizeBytes }, took, lc]);
  const a4 = await ask(page2, 'And this sample one?');
  ok('  the question is answered, with no picture to the model', a4.status === 200 && a4.errs.length === 0 && a4.images.length === 0
    && a4.note === 'Attached: Sample gate photo (file only)', [a4.status, a4.errs, a4.note]);
  await clearChips(page2);

  // Refused by the reader for its BYTES, not its sides: as itself.
  const hdoc = await page2.evaluate(id => fetch('/api/ai/mathis-library?id=' + id, { headers: { Authorization: 'Bearer ' + localStorage.getItem('fct_token') } })
    .then(r => r.json()).then(j => j.document), Number(sh && sh.doc.id));
  const took2 = await page2.evaluate(dd => window.Mathis.library.attach(dd), hdoc);
  const hc = await chipInfo(page2);
  ok('the Library drawer: a picture the reader refused for its BYTES (3.85 MB, 64 x 64), attached from the library, is a plain chip',
    hdoc && hdoc.errorCode === 'too_big_to_read' && Number(hdoc.sizeBytes) > 3750000 && Number(hdoc.sizeBytes) <= 3932160 && took2 === true
      && hc.length === 1 && hc[0].tags.length === 0, [hdoc && { status: hdoc.status, errorCode: hdoc.errorCode, sizeBytes: hdoc.sizeBytes }, took2, hc]);
  const a5 = await ask(page2, 'What is in this sample heavy photo?');
  ok('  and the model is handed it as a picture, byte for byte the stored file', a5.status === 200 && a5.errs.length === 0
    && a5.images.length === 1 && a5.images[0].source.data === heavy.toString('base64') && a5.note === 'Attached: Sample heavy photo',
    [a5.status, a5.errs, a5.images.length, a5.note]);
  await clearChips(page2);

  // One whose text could be read, dropped with the Library drawer open: the
  // drawer is read again after the upload, and the line saying Mathis reads
  // the text instead stays (it is no "file only" line to take away).
  await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(page2); // the Library: at the chats column's foot, behind the menu button under 900 px
  await page2.waitForFunction(() => document.body.classList.contains('library') && document.getElementById('libList').getAttribute('aria-busy') === 'false');
  READER.text = true;
  try {
    const tk = png(9000, 40, 'console ticket');
    await make(page2, 'ticket', tk, 'Sample console ticket.png', 'image/png');
    const l0 = libLists().length;
    const t = await put(page2, 'drop', 'ticket');
    const reread = await until(async () => libLists().slice(l0).some(c => c.status === 200)
      && await page2.evaluate(() => /Sample console ticket/.test(document.getElementById('libList').textContent)), 15000);
    await sleep(400);
    const stk = await stored('Sample console ticket.png');
    const tc = await chipInfo(page2), tl = await line(page2);
    ok('the Mathis page, its Library drawer open: a 9,000 x 40 picture whose text could be read is a plain chip, and after the drawer is read again the line still says Mathis reads its text instead',
      t.up.length === 1 && stk && stk.doc.status === 'ready' && reread && tc.length === 1 && tc[0].tags.length === 0
        && tl && !tl.err && tl.text === TEXT_LINE('9,000 \u00d7 40'), [stk && stk.doc.status, reread, tc, tl]);
    const at = await ask(page2, 'What does this sample console ticket say?');
    ok('  the question is answered, and the model is handed the picture\'s text, not the picture',
      at.status === 200 && at.errs.length === 0 && at.images.length === 0 && at.words.includes('zqlbigtok')
        && at.words.includes('so the text read from it is here instead') && at.note === 'Attached: Sample console ticket', [at.status, at.errs, at.images.length, at.note]);
  } finally { READER.text = false; }
  ok('no error from the widget on the page', widgetErrors(page2).length === 0, widgetErrors(page2));
  await ctx2.close();
}

async function sectionPanel() {
  const ctx = await newContext();
  const page = await openTracker(ctx, 'pat.s');

  const gate = png(9000, 40, 'panel gate');
  await make(page, 'gate', gate, 'Sample panel gate.png', 'image/png');
  const d = await put(page, 'drop', 'gate');
  const sd = await stored('Sample panel gate.png');
  ok('a job page\'s floating panel: a 9,000 x 40 PNG DROPPED is stored byte for byte, never decoded here',
    d.r.prevented && d.up.length === 1 && sd && sd.sha === sha(gate) && d.decodes.length === 0, [d.up, d.decodes]);
  // What the library says of it to this login now (its own answer, as the page reads it).
  const offered = id => page.evaluate(i => window.Mathis.library.get(i).then(x => x.canReread), id).catch(e => 'threw: ' + e.message);
  ok('  (setup) refused for its size when no smaller copies could be made, and the library offers this login Read again (canReread)',
    sd && sd.doc.status === 'no_text' && sd.doc.error_code === 'too_big_to_read' && (await offered(sd.doc.id)) === true, sd && sd.doc);
  ok('* no chip (the panel files nothing), and the line says why, as a refusal, and points to Read again in the Library on the Mathis page',
    d.chips.length === 0 && d.line && d.line.err && d.line.text === PANEL_AGAIN_LINE('9,000 \u00d7 40'), [d.chips, d.line]);

  const tall = jpeg(600, 9000, 'panel tall');
  await make(page, 'tall', tall, 'Sample panel tall.jpg', 'image/jpeg');
  const p = await put(page, 'pick', 'tall');
  const sp = await stored('Sample panel tall.jpg');
  ok('* a 600 x 9,000 JPEG PICKED: stored byte for byte, no chip, the line with its size, pointing to Read again', p.up.length === 1 && sp && sp.sha === sha(tall)
    && p.decodes.length === 0 && p.chips.length === 0 && p.line && p.line.err && p.line.text === PANEL_AGAIN_LINE('600 \u00d7 9,000'), [p.chips, p.line]);

  // Past what the smaller copies cover (81 million pixels): the library
  // offers no Read again, so the line says to attach a smaller copy.
  const huge = png(9000, 9000, 'panel huge');
  await make(page, 'huge', huge, 'Sample panel aerial.png', 'image/png');
  const h = await put(page, 'drop', 'huge');
  const sh = await stored('Sample panel aerial.png');
  ok('a 9,000 x 9,000 PNG DROPPED on the panel (past what smaller copies cover): stored byte for byte, refused for its size, never offered Read again',
    h.up.length === 1 && sh && sh.sha === sha(huge) && sh.doc.status === 'no_text' && sh.doc.error_code === 'too_big_to_read' && (await offered(sh.doc.id)) === false,
    sh && sh.doc);
  ok('  no chip, and the line says to attach a smaller copy, never Read again', h.chips.length === 0 && h.line && h.line.err
    && h.line.text === PANEL_LINE('9,000 \u00d7 9,000') && !/Read again/.test(h.line.text), [h.chips, h.line]);
  // The library's answer decides it, never the page: the same kind of
  // picture whose finish answer says canReread false is told to attach a
  // smaller copy.
  st.noReread = true;
  let n;
  try {
    const gate2 = png(9000, 40, 'panel gate no reread');
    await make(page, 'gate2', gate2, 'Sample panel gate two.png', 'image/png');
    n = await put(page, 'drop', 'gate2');
  } finally { st.noReread = false; }
  const sn = await stored('Sample panel gate two.png');
  ok('a 9,000 x 40 PNG whose finish answer says canReread false: the line says to attach a smaller copy, never Read again',
    sn && sn.doc.error_code === 'too_big_to_read' && n.chips.length === 0 && n.line && n.line.err
      && n.line.text === PANEL_LINE('9,000 \u00d7 40') && !/Read again/.test(n.line.text), [n.chips, n.line]);
  // A finish answer that does not say whether this login may have it read
  // again (no canReread at all): told to attach a smaller copy. Only a yes
  // points to Read again.
  st.rereadUnsaid = true;
  let un;
  const unsaidAt = st.calls.length;
  try {
    const gate3 = png(9000, 40, 'panel gate unsaid');
    await make(page, 'gate3', gate3, 'Sample panel gate three.png', 'image/png');
    un = await put(page, 'drop', 'gate3');
  } finally { st.rereadUnsaid = false; }
  const su = await stored('Sample panel gate three.png');
  ok('  (setup) its finish answer went without canReread (the library itself would offer Read again)',
    st.calls.slice(unsaidAt).some(c => c.unsaid === true) && su && su.doc.error_code === 'too_big_to_read' && (await offered(su.doc.id)) === true,
    su && su.doc);
  ok('* a 9,000 x 40 PNG whose finish answer does not say (no canReread): the line says to attach a smaller copy, never Read again',
    un.chips.length === 0 && un.line && un.line.err && un.line.text === PANEL_LINE('9,000 \u00d7 40') && !/Read again/.test(un.line.text), [un.chips, un.line]);
  // One whose sides the page cannot read (its header's check sum wrong), that
  // the library's reader reads as 9,000 x 40 and refuses for them: the line
  // names no size, and points to Read again where the library offers it.
  const blind = badSumPng(9000, 40, 'panel gate blind');
  await make(page, 'blind', blind, 'Sample panel gate four.png', 'image/png');
  const bl = await put(page, 'drop', 'blind');
  const sb = await stored('Sample panel gate four.png');
  ok('  (setup) a 9,000 x 40 PNG whose header\'s check sum is wrong: stored byte for byte, refused for its sides (the reader read them), and the library offers Read again',
    bl.up.length === 1 && sb && sb.sha === sha(blind) && sb.doc.status === 'no_text' && sb.doc.error_code === 'too_big_to_read'
      && /\b9000 \u00d7 40 pixels\b/.test(String(sb.doc.error)) && (await offered(sb.doc.id)) === true, sb && sb.doc);
  ok('* its size unknown to the page: no chip, and the line says it is too big, with no size, and points to Read again',
    bl.chips.length === 0 && bl.decodes.length === 0 && bl.line && bl.line.err && bl.line.text === PANEL_AGAIN_NO_SIZE, [bl.chips, bl.line]);
  const a = await ask(page, 'How many sample jobs are in progress?');
  ok('  a question asked after carries nothing, and is answered', a.status === 200 && !(Array.isArray(a.attachments) && a.attachments.length)
    && a.errs.length === 0 && a.images.length === 0, [a.status, a.attachments, a.errs]);

  // One the library could read text from: it goes as its text.
  READER.text = true;
  try {
    const tk = png(9000, 40, 'panel ticket');
    await make(page, 'ticket', tk, 'Sample gate ticket.png', 'image/png');
    const t = await put(page, 'drop', 'ticket');
    const stk = await stored('Sample gate ticket.png');
    ok('a 9,000 x 40 picture whose text could be read: a plain chip, and the line says Mathis reads its text instead (not a refusal)',
      stk && stk.doc.status === 'ready' && t.chips.length === 1 && t.chips[0].tags.length === 0 && t.line && !t.line.err
        && t.line.text === TEXT_LINE('9,000 \u00d7 40'), [stk && stk.doc.status, t.chips, t.line]);
    const at = await ask(page, 'What does this sample ticket say?');
    ok('  the question is answered, and the model is handed the picture\'s text, not the picture',
      at.status === 200 && at.errs.length === 0 && at.images.length === 0 && at.words.includes('zqlbigtok')
        && at.words.includes('so the text read from it is here instead'), [at.status, at.errs, at.images.length]);
  } finally { READER.text = false; }
  ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
  await ctx.close();
}

// What the reader handed the model since read[] held n requests: each
// request's pictures, by their sizes read from their own bytes.
const PICS = require(path.join(ROOT, 'api/lib/picture-size.js'));
const { resizedSize } = require(path.join(ROOT, 'api/lib/plan-render.js'));
const readSince = n => read.slice(n).map(b => imagesIn(b).map(i => ({ data: i.source.data, size: PICS.pictureSize(Buffer.from(i.source.data, 'base64')) })));
const keptSharp = sz => Boolean(sz) && sz.width <= 8000 && sz.height <= 8000 && resizedSize(sz.width, sz.height).join() === [sz.width, sz.height].join();
const chunksOf = async id => (await q('SELECT body FROM mathis_library_chunks WHERE doc_id = $1 ORDER BY chunk_no', [id])).map(r => r.body);

async function sectionCopies() {
  OCR._deps.launch = null;   // the server's real Chromium
  try {
    // The Mathis page: a 9,000 x 400 PNG DROPPED.
    const ctx = await newContext();
    const page = await openConsole(ctx, 'pat.s');
    const docs0 = Number((await q('SELECT count(*)::int AS n FROM mathis_library_docs WHERE company_code = $1', [CO]))[0].n);
    const yard = png(9000, 400, 'copies yard');
    await make(page, 'yard', yard, 'Sample yard ticket.png', 'image/png');
    const r0 = read.length;
    const d = await put(page, 'drop', 'yard');
    const sd = await stored('Sample yard ticket.png');
    const got = readSince(r0);
    ok('the Mathis page: a 9,000 x 400 PNG DROPPED is stored byte for byte, and its text is read (ready, read from a scan)',
      d.r.prevented && d.up.length === 1 && sd && sd.sha === sha(yard) && sd.doc.status === 'ready' && !sd.doc.error_code, [d.up.length, sd && sd.doc]);
    ok('  the reader was handed four copies, each within its limits, never the picture itself',
      got.length === 1 && got[0].length === 4 && got[0].every(x => keptSharp(x.size) && x.data !== yard.toString('base64')), got.map(g => g.map(x => x.size)));
    ok('  never drawn or decoded on the page', d.decodes.length === 0, d.decodes);
    ok('  a plain chip, and the line says Mathis reads the text in it instead (not a refusal)',
      d.chips.length === 1 && d.chips[0].title === 'Sample yard ticket' && d.chips[0].tags.length === 0 && d.line && !d.line.err
        && d.line.text === TEXT_LINE('9,000 \u00d7 400'), [d.chips, d.line]);
    const a = await ask(page, 'What does this sample yard ticket say?');
    ok('  the question is answered, and the model is handed the text read from it, not the picture',
      a.status === 200 && a.errs.length === 0 && a.images.length === 0 && a.words.includes('zqlpictok')
        && a.words.includes(MODEL_NOTE('9,000 \u00d7 400') + ', so the text read from it is here instead') && a.note === 'Attached: Sample yard ticket',
      [a.status, a.errs, a.images.length, a.note]);
    const ch = sd ? await chunksOf(sd.doc.id) : [];
    const docs1 = Number((await q('SELECT count(*)::int AS n FROM mathis_library_docs WHERE company_code = $1', [CO]))[0].n);
    ok('  only its text is stored: its one document, its text, and no copy kept anywhere',
      docs1 === docs0 + 1 && ch.length >= 1 && ch.join('\n').includes('zqlpictok') && ch.every(b => !/[A-Za-z0-9+/]{200,}/.test(b)), [docs0, docs1, ch.length]);
    ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
    await ctx.close();

    // A job page's floating panel: a 1,500 x 12,000 PNG PICKED (a long screenshot).
    const ctx2 = await newContext();
    const page2 = await openTracker(ctx2, 'pat.s');
    const long = png(1500, 12000, 'copies long');
    await make(page2, 'long', long, 'Sample long screenshot.png', 'image/png');
    const r1 = read.length;
    const p = await put(page2, 'pick', 'long');
    const sp = await stored('Sample long screenshot.png');
    const got2 = readSince(r1);
    ok('a job page\'s panel: a 1,500 x 12,000 PNG PICKED is stored byte for byte, and its text is read',
      p.up.length === 1 && sp && sp.sha === sha(long) && sp.doc.status === 'ready', [p.up.length, sp && sp.doc]);
    ok('  the reader was handed five copies top to bottom, each within its limits, never the picture itself',
      got2.length === 1 && got2[0].length === 5 && got2[0].every(x => keptSharp(x.size) && x.size.width === 1500 && x.data !== long.toString('base64')), got2.map(g => g.map(x => x.size)));
    ok('  a plain chip, and the line says Mathis reads the text in it instead (not a refusal)',
      p.chips.length === 1 && p.chips[0].tags.length === 0 && p.line && !p.line.err && p.line.text === TEXT_LINE('1,500 \u00d7 12,000'), [p.chips, p.line]);
    const a2 = await ask(page2, 'What does this sample screenshot say?');
    ok('  the question is answered, and the model is handed the text read from it, not the picture',
      a2.status === 200 && a2.errs.length === 0 && a2.images.length === 0 && a2.words.includes('zqlpictok')
        && a2.words.includes(MODEL_NOTE('1,500 \u00d7 12,000') + ', so the text read from it is here instead'), [a2.status, a2.errs, a2.images.length]);
    ok('no error from the widget on the page', widgetErrors(page2).length === 0, widgetErrors(page2));
    await ctx2.close();
  } finally { OCR._deps.launch = NO_CHROME; }
}

// Read again in the Library drawer (the owner's "use recommendations",
// 2026-12-23): a picture refused as too large to read because its smaller
// copies could not be made then is offered Read again, as the real listing
// gives it, with a line saying so; Read again then reads it from smaller
// copies. One past what the copies cover is not offered.
const AGAIN_LINE = 'Too large to read as uploaded. Use Read again to read it from smaller copies. The original is kept.';
async function sectionReadAgain() {
  const ctx = await newContext();
  const page = await openConsole(ctx, 'pat.s');
  try {
    await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(page); // the Library: at the chats column's foot, behind the menu button under 900 px
    await page.waitForFunction(() => document.body.classList.contains('library') && document.getElementById('libList').getAttribute('aria-busy') === 'false');
    // Dropped while the reader's Chromium does not start: no copies, refused for its size.
    const shot = png(1500, 12000, 'again long');
    await make(page, 'again', shot, 'Sample site screenshot.png', 'image/png');
    const past = png(9000, 9000, 'again past');
    await make(page, 'past', past, 'Sample site aerial.png', 'image/png');
    const l0 = libLists().length;
    const d = await put(page, 'drop', 'again');
    const pl = (await put(page, 'drop', 'past')).line;
    const sa = await stored('Sample site screenshot.png'), sp = await stored('Sample site aerial.png');
    ok('(setup) a 1,500 x 12,000 and a 9,000 x 9,000 PNG dropped while no smaller copies could be made: both refused as too large to read, stored byte for byte',
      sa && sa.sha === sha(shot) && sa.doc.status === 'no_text' && sa.doc.error_code === 'too_big_to_read'
        && sp && sp.sha === sha(past) && sp.doc.status === 'no_text' && sp.doc.error_code === 'too_big_to_read', [sa && sa.doc, sp && sp.doc]);
    ok('  the screenshot is a "file only" chip', d.chips.some(c => c.title === 'Sample site screenshot' && c.tags.join() === 'file only'), d.chips);
    ok('* and the chat box\'s line points to Read again in the Library (the library offers it)',
      d.line && !d.line.err && d.line.text === FILE_AGAIN_LINE('1,500 \u00d7 12,000'), d.line);
    ok('  the 9,000 x 9,000 one\'s line (past what the copies cover) says Mathis cannot read it, never Read again',
      pl && !pl.err && pl.text === FILE_LINE('9,000 \u00d7 9,000') && !/Read again/.test(pl.text), pl);
    const rowOf = title => page.evaluate(t => {
      const li = Array.from(document.querySelectorAll('#libList > li.lib-i')).find(x => x.querySelector('.lib-t') && x.querySelector('.lib-t').textContent === t);
      if (!li) return null;
      // Its status line (the row's own message line, empty here, has the same class).
      const st = Array.from(li.querySelectorAll('.lib-s.err')).map(e => e.textContent).filter(Boolean)[0] || null;
      return { again: Array.from(li.querySelectorAll('.lib-acts .btn')).some(b => b.textContent === 'Read again'), status: st };
    }, title);
    await until(async () => libLists().length > l0 && (await rowOf('Sample site screenshot')) && (await rowOf('Sample site aerial')), 15000);
    const ra = await rowOf('Sample site screenshot'), rp = await rowOf('Sample site aerial');
    ok('the Library drawer offers Read again for the screenshot (within what smaller copies cover), with the line "' + AGAIN_LINE + '"',
      ra && ra.again === true && ra.status === AGAIN_LINE, ra);
    ok('  not for the 9,000 x 9,000 picture (81 million pixels, past what the copies cover): its own sentence, no Read again',
      rp && rp.again === false && rp.status === sp.doc.error && /9000 \u00d7 9000 pixels/.test(rp.status || ''), rp);
    // Read again while the reader's Chromium still does not start: the
    // drawer's line says the copies could not be made just now, not "Use
    // Read again" over again; the row keeps its line and its Read again.
    await page.evaluate(() => { document.getElementById('libLine').textContent = ''; });
    await page.click('#libList > li.lib-i:has(.lib-t:text-is("Sample site screenshot")) .lib-acts .btn:text-is("Read again")');
    await page.waitForFunction(() => document.getElementById('libLine').textContent.length > 0, null, { timeout: 90000 });
    const failedLine = await page.evaluate(() => ({ text: document.getElementById('libLine').textContent, cls: document.getElementById('libLine').className }));
    await until(async () => { const r = await rowOf('Sample site screenshot'); return r && r.again; }, 15000);
    const still = await rowOf('Sample site screenshot');
    const sf = await stored('Sample site screenshot.png');
    ok('* a Read again whose smaller copies cannot be made just then: the drawer\'s line says so (not "Use Read again" again), the original kept',
      failedLine.text === '\u201cSample site screenshot\u201d: Its smaller copies could not be made just now, so it was not read. Try Read again later. The original is kept.'
        && /\berr\b/.test(failedLine.cls), failedLine);
    ok('  the row keeps its line and its Read again; the document as it was',
      still && still.again === true && still.status === AGAIN_LINE && sf && sf.doc.status === 'no_text' && sf.doc.error_code === 'too_big_to_read' && sf.sha === sha(shot),
      [still, sf && sf.doc]);
    await page.evaluate(() => { document.getElementById('libLine').textContent = ''; });
    // Read again, now that the reader's Chromium starts: read from smaller copies.
    OCR._deps.launch = null;
    const r0 = read.length;
    await page.click('#libList > li.lib-i:has(.lib-t:text-is("Sample site screenshot")) .lib-acts .btn:text-is("Read again")');
    await page.waitForFunction(() => /again\./.test(document.getElementById('libLine').textContent), null, { timeout: 90000 });
    await until(async () => { const r = await rowOf('Sample site screenshot'); return r && !r.again && r.status === null; }, 15000);
    const after = await stored('Sample site screenshot.png');
    const got = readSince(r0);
    const ch = after ? await chunksOf(after.doc.id) : [];
    const rr = await rowOf('Sample site screenshot');
    ok('  Read again reads it from smaller copies: ready, its text kept, the original unchanged; the row has no Read again now',
      after && after.doc.status === 'ready' && !after.doc.error_code && after.sha === sha(shot) && ch.join('\n').includes('zqlpictok') && rr && !rr.again && rr.status === null,
      [after && after.doc, rr, ch.length]);
    ok('  the reader was handed five copies, each within its limits, never the picture itself',
      got.length === 1 && got[0].length === 5 && got[0].every(x => keptSharp(x.size) && x.data !== shot.toString('base64')), got.map(g => g.map(x => x.size)));
    await sleep(300);
    const chips = await chipInfo(page);
    ok('  and its chip in the chat box is no longer "file only"', chips.some(c => c.title === 'Sample site screenshot' && c.tags.length === 0), chips);
    const drawer = await page.evaluate(() => document.getElementById('libList').textContent);
    ok('  no amount of money in the drawer', !/\$\s?\d/.test(drawer));
    ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
  } finally {
    OCR._deps.launch = NO_CHROME;
    await ctx.close();
  }
}

async function sectionOldTabs() {
  const before = widgetBefore();
  const old = before.src;
  if (!old && process.env.ALLOW_NO_OLD_WIDGET === '1') {
    console.log('  (skipped, ALLOW_NO_OLD_WIDGET=1: the widget as it was is not in this checkout; tried ' + before.tried.join(', ') + ')');
    return;
  }
  // Never passed by in silence: these are the only checks of pages opened before the change.
  ok('(setup) the widget as it was before this change is in this checkout (mathis.js at ' + String(before.rev || 'none').slice(0, 12)
    + '), and knows nothing of a picture\'s size in pixels', Boolean(old) && !/function pictureSize\(/.test(old),
    'not found; tried ' + (before.tried || []).join(', ') + ' (ALLOW_NO_OLD_WIDGET=1 to run without it)');
  if (!old) return;
  st.oldWidget = old;
  try {
    // The Mathis page, opened before the change.
    const ctx = await newContext();
    const page = await openConsole(ctx, 'pat.s');
    const gate = png(9000, 40, 'old console gate');
    await make(page, 'gate', gate, 'Sample old gate photo.png', 'image/png');
    const d = await put(page, 'drop', 'gate');
    ok('a Mathis page opened before the change: the 9,000 x 40 picture goes on as a plain chip, as it always did',
      d.up.length === 1 && d.chips.length === 1 && d.chips[0].tags.length === 0, [d.up, d.chips]);
    const a = await ask(page, 'What does this old sample photo show?');
    ok('  yet the question is answered (the server read its size), and the model gets the note, not the picture',
      a.status === 200 && a.errs.length === 0 && a.images.length === 0 && a.words.includes(MODEL_NOTE('9,000 \u00d7 40')), [a.status, a.errs, a.images.length]);
    await ctx.close();

    // A job page's panel, opened before the change.
    const ctx2 = await newContext();
    const page2 = await openTracker(ctx2, 'pat.s');
    const pg = png(9000, 40, 'old panel gate');
    await make(page2, 'gate', pg, 'Sample old panel photo.png', 'image/png');
    const d2 = await put(page2, 'drop', 'gate');
    const s2 = await stored('Sample old panel photo.png');
    ok('a job page\'s panel opened before the change: a plain chip, as it always did', d2.chips.length === 1 && d2.chips[0].tags.length === 0, d2.chips);
    const m0 = sent.length;
    const a2 = await ask(page2, 'What does this old sample photo show?');
    ok('  the question is refused with the server\'s sentence saying why, and the model is never asked',
      a2.status === 409 && a2.errs.length === 1 && a2.errs[0] === SERVER_409(s2 ? s2.doc.title : 'Sample old panel photo', '9,000 \u00d7 40') && sent.length === m0,
      [a2.status, a2.errs, sent.length - m0]);
    await ctx2.close();
  } finally { st.oldWidget = null; }
}

// ── Run ─────────────────────────────────────────────────────────────────────
(async () => {
  const have = await q(`SELECT to_regclass('mathis_library_docs') AS d`);
  if (!have[0].d) throw new Error('the database has no library tables: apply auth-schema.sql and neon-schema.sql first');
  await setUp();
  browser = await chromium.launch(Object.assign({ executablePath: CHROME, headless: true },
    process.env.CHROME_SINGLE_PROCESS === '1' ? { args: ['--single-process'] } : {}));
  const sections = [
    ['The Mathis page, and its Library drawer', sectionConsole],
    ['A job page\'s floating panel', sectionPanel],
    ['Pages opened before the change', sectionOldTabs],
    ['Read from smaller copies', sectionCopies],
    ['Read again in the Library drawer', sectionReadAgain],
  ];
  for (const [name, fn] of sections) {
    if (ONLY && !name.toLowerCase().includes(ONLY)) continue;
    console.log('\n[' + name + ']');
    try { await fn(); }
    catch (e) { ok(name + ': ran to the end', false, (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e))); }
  }
  ok('the library\'s reader never handed the model a picture past 8,000 px a side', read.every(b => !imagesIn(b).some(i => tooBigForModel(i.source && i.source.data))), read.length);
  ok('nothing was sent off this machine', OFF_BOX.length === 0, OFF_BOX);
  await browser.close();
  server.close();
  await cleanUp();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async e => {
  console.log('  ✗ the run  — ' + (e && e.stack || e));
  try { if (browser) await browser.close(); } catch {}
  try { await cleanUp(); } catch {}
  console.log(`\n${passed} passed, ${failed + 1} failed`);
  process.exit(1);
});
