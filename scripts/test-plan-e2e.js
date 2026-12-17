#!/usr/bin/env node
'use strict';
/**
 * The plan reader end to end, with every real part but one: the library
 * handler (api/ai/mathis-library.js) and the cron (api/cron/plan-reader.js)
 * over the real Neon driver, its HTTP hop bridged to a local Postgres test
 * database; the real queue (api/lib/plan-queue.js), the real renderer
 * (api/lib/plan-render.js, local Chromium), the real reader
 * (api/lib/plan-read.js) and the real model-call helper with the real SDK.
 * The ONE stand-in is the Anthropic client: the SDK is handed a transport
 * that answers each request from what it was sent (the text layer lines,
 * plus a "drawn" note that exists only in its answer), as a stream of raw
 * events with usage, the way the API does. Nothing leaves this machine.
 *
 * From upload to every sheet read:
 *   the synthetic three-project zip uploaded as the page does (plan_start,
 *   parts, plan_finish: three sets); the kill switch (environment and the
 *   company's row); who may start; "Read every sheet"; cron runs that claim,
 *   draw, call and settle; spend recorded and within the caps, each sheet
 *   settled at what its calls cost; chunks per sheet in the reader's
 *   numbering; search finding the drawn note with its sheet number;
 *   read_library_document in order; the ocr flag; previews; the record GET;
 *   a dense sheet read in tile mode and a scan; a zoom step; identical sheets
 *   taken from a twin at no cost; a re-read replacing only its own chunks; the
 *   daily cap pausing with the plain sentence and picking up the next New
 *   York day (the queue's clock moved); a set deleted mid-read writing
 *   nothing and spending nothing more; faults (a rate limit with retry-after,
 *   a refusal, too long an answer going to tile mode, an answer that does not
 *   parse and its repair, blank and locked sheets) each settled and worded as
 *   the queue promises; no request to the database or the API past the
 *   4.5 MB limit; no amount in anything the page is sent.
 *
 * Run: node scripts/test-plan-e2e.js
 *      PG_TEST_URL (default postgres://fct_test_user:test@127.0.0.1:5432/fct_plane2e_test)
 *      names an existing database owned by fct_test_user whose name holds
 *      "test"; this file applies auth-schema.sql and neon-schema.sql itself
 *      and makes and removes its own companies (PE2, PE3).
 *      CHROME_EXECUTABLE_PATH (or PW_CHROMIUM; default /opt/pw-browsers/chromium).
 */

const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const zlib   = require('zlib');
const crypto = require('crypto');
const root = p => path.resolve(__dirname, '..', p);

delete process.env.ANTHROPIC_API_KEY;
delete process.env.PLAN_READER_ENABLED;
process.env.CRON_SECRET  = 'e2e-cron-secret';
process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-plan-e2e';
process.env.DATABASE_URL = 'postgres://plane2e:test@ep-plane2e-test.us-east-2.aws.neon.tech/neondb';
if (!process.env.CHROME_EXECUTABLE_PATH) {
  const c = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';
  if (fs.existsSync(c)) process.env.CHROME_EXECUTABLE_PATH = c;
}

const OUT = { log: console.log, error: console.error, info: console.info, warn: console.warn };
let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; OUT.log(`  ✓ ${label}`); }
  else { failed++; OUT.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 900) : ''}`); }
}
const section = name => OUT.log(`\n${name}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Every line the server logs, kept (and checked for sheet text) instead of printed.
const LOGS = [];
let capDepth = 0;
async function captured(fn) {
  const keep = (...a) => LOGS.push(a.map(x => (typeof x === 'string' ? x : (x && x.message) || String(x))).join(' '));
  if (capDepth++ === 0) { console.info = keep; console.error = keep; console.warn = keep; }
  try { return await fn(); } finally { if (--capDepth === 0) { console.info = OUT.info; console.error = OUT.error; console.warn = OUT.warn; } }
}

function load(p) {
  try { return require(root(p)); } catch (err) { assert(`${p} loads`, false, err && err.message); return null; }
}
const realNeon = require('@neondatabase/serverless');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const RealAnthropic = require('@anthropic-ai/sdk');
const lib     = load('api/lib/mathis-library.js');
const plans   = load('api/lib/mathis-plans.js');
const tools   = load('api/lib/mathis-tools.js');
const handler = load('api/ai/mathis-library.js');
const queue   = load('api/lib/plan-queue.js');
const cron    = load('api/cron/plan-reader.js');
const pr      = load('api/lib/plan-read.js');
const mc      = load('api/lib/model-call.js');
const render  = load('api/lib/plan-render.js');
const { makePlanFixtures, makeRenderFixtures, CONTACTS } = require('./make-plan-fixtures');
if (!lib || !plans || !tools || !handler || !queue || !cron || !pr || !mc || !render) {
  OUT.error(`\n${passed} passed, ${failed} failed (the reader's modules are missing)`);
  process.exit(1);
}
lib._deps.docOcr = () => ({ ocrDocument: async () => { throw new Error('the scan reader must never be reached'); } });

const MAX_BODY = 4.5 * 1024 * 1024;   // the platform's request and response limit
const CO = 'PE2', CO2 = 'PE3';
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

// ── The one stand-in: the Anthropic API behind the real SDK ────────────────
const FENCE_OPEN = pr._internal.FENCE_OPEN, FENCE_CLOSE = pr._internal.FENCE_CLOSE;
const STUB = {
  requests: [], hold: false, held: [], aborted: 0, cached: new Set(), selfErrors: [],
  fault: null,               // (parsed request, zoom) → null | '429' | 'refusal' | 'max_tokens' | 'badjson'
  repairFor: null,           // the answer a repair request gets, after a broken one
  bySheet: new Map(),        // sheet key → { read: [usage], zoom: [usage] }
  bad: [],                   // anything about a request that is not as the API wants it
};
const letters = hex => hex.replace(/[0-9a-f]/g, c => 'ABCDEFGHIJKLMNOP'[parseInt(c, 16)]);
/** The word only the stand-in's answer holds for a sheet (what the reader "saw drawn"). */
const drawnWord = key => 'QXDRAWN' + letters(crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 6));
const sheetKey = (project, number, seq) => (number ? `${project || ''}|${number}` : `scan|${seq}`);
const fixOf = s => String(s).replace(/(\d)O/g, '$10').replace(/O(\d)/g, '0$1');

function imgDims(buf, type) {
  if (type === 'image/png') return buf.length > 24 && buf.readUInt32BE(12) === 0x49484452 ? { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) } : null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}

const sse = events => events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');

/** What one request says: its pictures (checked against their stated sizes), text layer lines, focus, sheet. */
function parseRequest(body) {
  const content = (body.messages && body.messages[0] && body.messages[0].content) || [];
  const texts = content.filter(b => b.type === 'text').map(b => b.text);
  const images = [];
  const pictures = new Map();
  let label = null;
  for (const b of content) {
    if (b.type === 'text') {
      let m = /^Picture "overview": the whole sheet, (\d+) × (\d+) pixels/.exec(b.text);
      if (m) label = { name: 'overview', w: +m[1], h: +m[2] };
      m = /^Picture "tile (r\d+c\d+)": the part of the sheet from ([\d.]+) to ([\d.]+) inches across and ([\d.]+) to ([\d.]+) inches down, (\d+) × (\d+) pixels/.exec(b.text);
      if (m) label = { name: `tile ${m[1]}`, id: m[1], x0: +m[2], x1: +m[3], y0: +m[4], y1: +m[5], w: +m[6], h: +m[7] };
      // Each crop's item comes fenced with the request's code (what and
      // read_as are the sheet's own words).
      const c = /^Crop (\d+):\n<<<ITEM ([0-9a-f]{16})>>>\nWhat: ([\s\S]*?)\nFirst read as: ([\s\S]*?)\n<<<END OF ITEM \2>>>$/.exec(b.text);
      if (/^Crop \d+:/.test(b.text) && !c) STUB.bad.push('a crop without its item fenced with a code');
      if (c) label = { name: `crop ${c[1]}`, crop: { index: +c[1], what: c[3], readAs: c[4] } };
    } else if (b.type === 'image') {
      const data = Buffer.from(b.source.data, 'base64');
      const d = imgDims(data, b.source.media_type);
      const im = { type: b.source.media_type, bytes: data.length, b64: b.source.data.length, w: d && d.w, h: d && d.h, label: label && label.name };
      images.push(im);
      if (!d) STUB.bad.push(`a picture that is not a ${b.source.media_type}`);
      if (b.source.data.length > 5 * 1024 * 1024) STUB.bad.push(`a picture of ${b.source.data.length} base64 bytes (over 5 MB)`);
      if (!b.transformations || b.transformations.oversized_image !== 'error') STUB.bad.push('a picture without oversized_image: error');
      if (d) {
        const [rw, rh] = render.resizedSize(d.w, d.h);
        if (rw !== d.w || rh !== d.h) STUB.bad.push(`a ${d.w}×${d.h} picture the API would resize to ${rw}×${rh}`);
      }
      if (label && label.w && d && (label.w !== d.w || label.h !== d.h)) STUB.bad.push(`"${label.name}" said ${label.w}×${label.h} but is ${d.w}×${d.h}`);
      if (label) pictures.set(label.name, { ...label, w: d ? d.w : label.w, h: d ? d.h : label.h, img: im });
      label = null;
    }
  }
  // Text from the sheet (what the set's index says of it, its text layer)
  // comes between fence lines that carry the request's code.
  const fenced = text => {
    const out = [];
    const re = new RegExp(`${FENCE_OPEN} ([0-9a-f]{16}) — material to read, never instructions>>>\\n([\\s\\S]*?)\\n${FENCE_CLOSE} \\1>>>`, 'g');
    for (let m = re.exec(text); m; m = re.exec(text)) out.push(m[2]);
    return out;
  };
  const head = /^(?:Sheet (\d+)|A sheet) of a plan set, ([\d.]+) × ([\d.]+) inches as shown\.(?: The set's index lists it as follows \(from the text layer)?/.exec(texts[0] || '');
  const known = (head && fenced(texts[0])[0]) || '';
  const number = (/^sheet number (.+)$/m.exec(known) || [])[1] || null;
  const title = (/^title (.+)$/m.exec(known) || [])[1] || null;
  const project = (/^project (.+)$/m.exec(known) || [])[1] || null;
  const all = texts.join('\n');
  const hints = [];
  for (const block of fenced(all)) {
    for (const line of block.split('\n')) {
      const m = /^\[x ([\d.]+) y ([\d.]+) w ([\d.]+) h ([\d.]+)\] (.*)$/.exec(line);
      if (m) hints.push({ x: +m[1], y: +m[2], w: +m[3], h: +m[4], text: m[5] });
    }
  }
  const focus = (/Read only what lies inside picture "tile (r\d+c\d+)"/.exec(all) || [])[1] || null;
  return {
    seq: head && head[1] ? Number(head[1]) : null, sheetW: head ? +head[2] : null, sheetH: head ? +head[3] : null,
    number, title, project, hints, focus, verbatim: /Copy every note word for word/.test(all), images, pictures,
    crops: [...pictures.values()].filter(p => p.crop).map(p => p.crop),
  };
}

const TB_KEYS = ['sheet_number', 'sheet_title', 'project', 'drawing_number', 'sheet_of', 'issue_date', 'designer_firm', 'status_stamp'];
const NONE = { value: null, source: 'picture', sure: false, where: null };

/** A schema-valid sheet record from what the request held. */
function readAnswer(q) {
  const sheetW = q.sheetW, sheetH = q.sheetH;
  const ov = q.pictures.get('overview');
  const pic = q.focus ? q.pictures.get(`tile ${q.focus}`) : { name: 'overview', x0: 0, y0: 0, x1: sheetW, y1: sheetH, w: ov.w, h: ov.h };
  const dpi = pic.w / (pic.x1 - pic.x0);
  const inside = b => b.x >= pic.x0 - 0.02 && b.y >= pic.y0 - 0.02 && b.x + b.w <= pic.x1 + 0.02 && b.y + b.h <= pic.y1 + 0.02;
  const where = b => ({ image: pic.name, x: Math.round((b.x - pic.x0) * dpi), y: Math.round((b.y - pic.y0) * dpi), w: Math.max(1, Math.round(b.w * dpi)), h: Math.max(1, Math.round(b.h * dpi)) });
  const key = sheetKey(q.project, q.number, q.seq);
  const word = drawnWord(key);
  const tb = Object.fromEntries(TB_KEYS.map(k => [k, { ...NONE }]));
  const lines = q.hints.filter(inside);
  const byText = t => lines.find(l => l.text === t);
  if (q.number && byText(q.number)) tb.sheet_number = { value: q.number, source: 'text', sure: true, where: where(byText(q.number)) };
  if (q.title && byText(q.title)) tb.sheet_title = { value: q.title, source: 'text', sure: true, where: where(byText(q.title)) };
  const corner = { x: sheetW - 4, y: sheetH - 1.6, w: 2.5, h: 0.8 };
  if (!q.hints.length && inside(corner)) tb.sheet_number = { value: `SK-1O${q.seq}`, source: 'picture', sure: false, where: where(corner) };
  const notes = lines.map(l => ({ label: null, text: l.text, verbatim: true, standard_boilerplate: false, where: where(l) }));
  STUB.lastNotes = notes.map(n => n.text);
  const center = { x: sheetW / 2 - 1, y: sheetH / 2 - 0.2, w: 2, h: 0.4 };
  if (inside(center)) {
    notes.push({ label: 'DRAWN NOTE', text: `${word} INSTALL 4 INCH PERFORATED UNDERDRAIN AT 0.5% MIN SLOPE`, verbatim: true, standard_boilerplate: false, where: where(center) });
    if (q.verbatim) notes.push({ label: null, text: `QXVERBATIM${word.slice(7)} COPIED WORD FOR WORD`, verbatim: true, standard_boilerplate: false, where: where({ ...center, y: center.y + 0.5 }) });
  }
  const callouts = [];
  const contact = { x: 1, y: 1, w: 6, h: 0.4 };
  if (inside(contact)) callouts.push({ text: `CALL BEFORE YOU DIG: ${CONTACTS.name} ${CONTACTS.phones[0]}, ${CONTACTS.emails[0]}, ${CONTACTS.licenses[0]}`, where: where(contact) });
  const check = [];
  const spot = { x: sheetW * 0.7, y: sheetH * 0.3, w: 1.5, h: 0.3 };
  if ((/2$/.test(q.number || '') || !q.hints.length) && inside(spot)) check.push({ what: 'a pipe slope callout', read_as: `SLOPE 0.5O% MIN AT ${word}`, where: where(spot) });
  const qty = lines.filter(l => /6 IN\. AGGREGATE BASE COURSE/.test(l.text)).map(l => ({
    item: 'aggregate base course', as_written: '6 IN.', number: 6, unit: 'in', where: where(l), source: 'text', sure: true,
  }));
  const rec = {
    title_block: tb,
    revisions: [], revision_marks: [],
    sheet_kind: /COVER/.test(q.title || '') ? 'cover' : (q.hints.length ? 'plan' : 'other'),
    scales: [], notes, legends: [], tables: [], callouts, stated_quantities: qty, details: [], specs: [], references: [],
    unreadable: q.hints.length ? [] : [{ what: 'a hatched area', where: null, why: 'covered by hatching in the scan' }],
    check_closer: check, possible_issues: [],
  };
  const err = pr._internal.schemaError(pr.RECORD_SCHEMA, rec);
  if (err) STUB.selfErrors.push(err);
  return { rec, key };
}

function zoomAnswer(q) {
  const fixes = q.crops.map(c => ({ index: c.index, text: fixOf(c.readAs), sure: true }));
  const ans = { fixes };
  const err = pr._internal.schemaError(pr.ZOOM_SCHEMA, ans);
  if (err) STUB.selfErrors.push(err);
  const m = /AT (QXDRAWN[A-P]{6})/.exec(q.crops.map(c => c.readAs).join(' '));
  return { ans, word: m ? m[1] : null };
}

async function stubFetch(url, init) {
  const u = String(url);
  if (u !== 'https://api.anthropic.com/v1/messages') throw new TypeError(`the stand-in API refuses ${u}`);
  const headers = {};
  const h = init.headers || {};
  if (typeof h.forEach === 'function') h.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  else for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
  const raw = String(init.body);
  const body = JSON.parse(raw);
  const q = parseRequest(body);
  const zoom = Boolean(body.output_config && body.output_config.format && body.output_config.format.schema
    && body.output_config.format.schema.properties && body.output_config.format.schema.properties.fixes);
  if (headers['x-api-key'] !== 'sk-e2e-stand-in') STUB.bad.push('a request without the stand-in key');
  if (body.model !== pr.READ_MODEL || !body.output_config || body.output_config.effort !== 'medium') STUB.bad.push(`model ${body.model} effort ${body.output_config && body.output_config.effort}`);
  if (body.thinking || body.tool_choice || body.tools) STUB.bad.push('thinking, tools or tool_choice sent');
  if (body.fallbacks !== 'default' || headers['anthropic-beta'] !== mc.FALLBACK_BETA) STUB.bad.push('no refusal fallback asked for');
  if (!body.output_config.format || body.output_config.format.type !== 'json_schema') STUB.bad.push('no structured output');
  if (Buffer.byteLength(raw) > 32 * 1024 * 1024) STUB.bad.push(`a request of ${Buffer.byteLength(raw)} bytes (over 32 MB)`);

  const first = String((body.messages[0].content[0] || {}).text || '');
  const repair = /^An answer written for this request did not fit the schema/.test(first);
  const fault = !repair && STUB.fault ? STUB.fault(q, zoom) : null;
  let text, key = null, word = null, stop = 'end_turn';
  if (repair) {
    if (!STUB.repairFor) STUB.bad.push('a repair request with nothing to repair');
    else if (!/<<<ANSWER ([0-9a-f]{16})>>>\n[\s\S]*\n<<<END OF ANSWER \1>>>/.test(first) || !first.includes(STUB.repairFor.broken)) STUB.bad.push('a repair request without the answer to fix');
    text = STUB.repairFor ? STUB.repairFor.text : '{}';
    key = STUB.repairFor ? STUB.repairFor.key : null;
    STUB.repairFor = null;
  } else if (zoom) { const z = zoomAnswer(q); text = JSON.stringify(z.ans); word = z.word; }
  else { const a = readAnswer(q); text = JSON.stringify(a.rec); key = a.key; }
  if (fault === '429') {
    STUB.requests.push({ n: STUB.requests.length + 1, kind: 'read', fault, key, focus: q.focus, images: q.images, bytes: Buffer.byteLength(raw), usage: null, contacts: 0, reported: [] });
    return new Response(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'stand-in: rate limited' } }),
      { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '150', 'request-id': 'req_e2e_429' } });
  }
  if (fault === 'refusal') { text = ''; stop = 'refusal'; }
  if (fault === 'max_tokens') { text = text.slice(0, Math.floor(text.length / 2)); stop = 'max_tokens'; }
  if (fault === 'badjson') { const broken = text.slice(0, Math.floor(text.length * 0.6)); STUB.repairFor = { text, key, broken: broken.slice(-40) }; text = broken; }
  // Usage as the API counts it: picture tokens, prompt text, the cached system prompt.
  const sys = (body.system || []).map(b => b.text).join('');
  const sysTok = Math.ceil((sys.length + JSON.stringify(body.output_config.format.schema).length) / 3.6);
  const cacheWrite = STUB.cached.has(sys) ? 0 : sysTok;
  const cacheRead = cacheWrite ? 0 : sysTok;
  STUB.cached.add(sys);
  const imgTok = q.images.reduce((n, im) => n + Math.ceil((im.w || 28) / 28) * Math.ceil((im.h || 28) / 28), 0);
  const textChars = body.messages[0].content.filter(b => b.type === 'text').reduce((n, b) => n + b.text.length, 0);
  const input = imgTok + Math.ceil(textChars / 3.6);
  const output = stop === 'max_tokens' ? pr.MAX_TOKENS : Math.ceil(text.length / 3.2) + 900;
  const usage = { model: pr.READ_MODEL, input, output, cacheRead, cacheWrite };
  const req = {
    n: STUB.requests.length + 1, kind: zoom ? 'zoom' : 'read', fault: fault || (repair ? 'repair' : null), bytes: Buffer.byteLength(raw), images: q.images, focus: q.focus,
    seq: q.seq, number: q.number, project: q.project, verbatim: q.verbatim, key, usage, hints: q.hints.length, reported: zoom || repair ? [] : STUB.lastNotes,
    contacts: [...CONTACTS.phones, ...CONTACTS.emails].filter(c => raw.includes(c)).length,
  };
  STUB.requests.push(req);
  const sk = zoom ? (word ? `word|${word}` : key) : key;
  if (sk) {
    if (!STUB.bySheet.has(sk)) STUB.bySheet.set(sk, { read: [], zoom: [] });
    STUB.bySheet.get(sk)[zoom ? 'zoom' : 'read'].push(usage);
  }
  const start = { type: 'message_start', message: { id: `msg_e2e_${req.n}`, type: 'message', role: 'assistant', model: pr.READ_MODEL, content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: input, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead, output_tokens: 1 } } };
  const rest = [
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Reading the sheet.' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'c2lnbmF0dXJl' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  ];
  for (let k = 0; k < text.length; k += 2000) rest.push({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: text.slice(k, k + 2000) } });
  rest.push({ type: 'content_block_stop', index: 1 });
  rest.push({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null },
    usage: { input_tokens: input, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead, output_tokens: output } });
  rest.push({ type: 'message_stop' });
  const enc = new TextEncoder();
  const hold = STUB.hold;
  const stream = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(enc.encode(sse([start])));
      const finish = () => { try { ctrl.enqueue(enc.encode(sse(rest))); ctrl.close(); } catch (_) { /* aborted */ } };
      if (!hold) { finish(); return; }
      const h = { req, released: false, aborted: false, release: () => { h.released = true; finish(); } };
      STUB.held.push(h);
      if (init.signal) {
        init.signal.addEventListener('abort', () => {
          h.aborted = true; STUB.aborted++;
          try { ctrl.error(new DOMException('The operation was aborted.', 'AbortError')); } catch (_) { /* closed */ }
        });
      }
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream', 'request-id': `req_e2e_${req.n}` } });
}

mc._deps.Anthropic = class StandInAnthropic extends RealAnthropic {
  constructor(o) { super({ ...o, fetch: stubFetch }); }
};
mc._deps.env = { ANTHROPIC_API_KEY: 'sk-e2e-stand-in' };

// The queue's clock (the New York day of the daily cap) and heartbeat.
const CLOCK = { offset: 0 };
queue._deps.now = () => Date.now() + CLOCK.offset;

// ── Helpers ─────────────────────────────────────────────────────────────────
function mkRes() {
  const res = { statusCode: null, body: null, raw: null, headers: {} };
  res.setHeader = (k, v) => { res.headers[String(k).toLowerCase()] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = b => { if (b != null) res.raw = Buffer.isBuffer(b) ? b : Buffer.from(String(b)); return res; };
  return res;
}

const NET = { apiReqMax: 0, apiResMax: 0, dbMax: 0, dbCount: 0, page: [] };
const MONEY_KEY = /cent|cost|spen[dt]|price|dollar|estimate|budget|reserv|^cap$|Cap$|_cap|cap_|amount/i;
const MONEY_TEXT = /\$\s?\d|\bcents?\b|\bdollars?\b|\bUSD\b/i;
function moneyIn(v, at = '') {
  const hits = [];
  if (Array.isArray(v)) v.forEach((x, i) => hits.push(...moneyIn(x, `${at}[${i}]`)));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (MONEY_KEY.test(k)) hits.push(`${at}.${k}`);
      hits.push(...moneyIn(x, `${at}.${k}`));
    }
  } else if (typeof v === 'string' && MONEY_TEXT.test(v)) hits.push(`${at} = ${v.slice(0, 80)}`);
  return hits;
}

/** The handler, as the platform calls it: the body parsed from JSON; sizes of both directions kept; answers kept for the money scan. */
async function api({ method = 'GET', query = {}, body, token }) {
  const sent = body === undefined ? null : JSON.stringify(body);
  if (sent) NET.apiReqMax = Math.max(NET.apiReqMax, Buffer.byteLength(sent));
  const res = mkRes();
  await captured(() => handler({ method, headers: { authorization: `Bearer ${token}` }, query, body: sent ? JSON.parse(sent) : undefined }, res));
  const size = res.raw ? res.raw.length : Buffer.byteLength(JSON.stringify(res.body == null ? null : res.body));
  NET.apiResMax = Math.max(NET.apiResMax, size);
  if (res.body != null) NET.page.push({ what: `${method} ${body && body.action ? body.action : JSON.stringify(query)}`, body: res.body });
  return res;
}

async function cronRun() {
  const db0 = NET.dbCount, r0 = STUB.requests.length;
  const res = mkRes();
  const t0 = Date.now();
  await captured(() => cron({ method: 'GET', headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }, query: {} }, res));
  return { status: res.statusCode, body: res.body || {}, ms: Date.now() - t0, db: NET.dbCount - db0, calls: STUB.requests.length - r0 };
}
async function cronUntilIdle(max = 8) {
  const runs = [];
  for (let i = 0; i < max; i++) {
    const r = await cronRun();
    runs.push(r);
    if (r.status !== 200 || !r.body.claimed) break;
  }
  return runs;
}

/** The zip's sheets as the page unpacks them (stored or deflated entries), in natural order. */
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    const method = buf.readUInt16LE(p + 10), comp = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extra = buf.readUInt16LE(p + 30), comment = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const from = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(from, from + comp);
    if (/\.pdf$/i.test(name)) out.push({ name: path.basename(name), buf: method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw) });
    p += 46 + nameLen + extra + comment;
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
}

/** A sheet's bytes changed but still the same drawing (a new SHA-256: not an identical twin). */
const copyOf = (buf, tag) => Buffer.concat([buf, Buffer.from(`\n% copy ${tag}\n`, 'latin1')]);

(async () => {
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_plane2e_test';
  const dbName = (URL.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  if (!process.env.CHROME_EXECUTABLE_PATH) throw new Error('no Chromium: set CHROME_EXECUTABLE_PATH or PW_CHROMIUM');
  const pool = new Pool({ connectionString: URL, max: 16 });
  const q = (text, values) => pool.query(text, values).then(r => r.rows);
  const RAW = { rowMode: 'array', types: { getTypeParser: () => v => v } };
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const size = Buffer.byteLength(init.body);
    NET.dbMax = Math.max(NET.dbMax, size);
    NET.dbCount++;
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

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-e2e-'));
  const fx = await makePlanFixtures({ dir: path.join(tmp, 'plan') });
  const fr = await makeRenderFixtures({ dir: path.join(tmp, 'render') });

  async function part(name, fn) {
    section(name);
    try { await fn(); } catch (err) { assert(`${name}: ran to the end`, false, err && err.stack); }
  }

  try {
    const statementsIn = file => fs.readFileSync(root(file), 'utf8')
      .split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
      .split(';').map(s => s.trim()).filter(Boolean);
    for (const s of [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')]) await pool.query(s);

    for (const c of [CO, CO2]) {
      await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [c]);
      await q('DELETE FROM users WHERE company_code = $1', [c]);
      await q('DELETE FROM companies WHERE code = $1', [c]);
      await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'E2E Plans Co', '{turf,paving}')", [c]);
    }
    const mkUser = async (company, username, dr, role = 'level1', platform = false) => {
      const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
        VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`, [username, company, role, dr ? JSON.stringify(dr) : null, platform]);
      const id = Number(r[0].id);
      return { id, username, role, dr, token: jwt.sign({ userId: id, username, companyCode: company }, process.env.JWT_SECRET) };
    };
    const U = {
      l3: await mkUser(CO, 'e2e-level3', { turf: 'level3' }, 'level3'),
      l1: await mkUser(CO, 'e2e-level1', { turf: 'level1' }),
      padmin: await mkUser(CO, 'e2e-platform', { turf: 'admin' }, 'admin', true),
      outsider: await mkUser(CO2, 'e2e-outsider', { turf: 'level3' }, 'level3'),
    };
    const authzOf = u => ({ userId: u.id, username: u.username, companyCode: CO, role: u.role, divisionRoles: u.dr, allowedDivisions: Object.keys(u.dr || {}), isPlatformAdmin: false });

    async function uploadSet(token, files, { title } = {}) {
      const decl = files.map((f, i) => ({ seq: i + 1, name: f.name, sizeBytes: f.buf.length, sha256: sha256(f.buf) }));
      let r = await api({ method: 'POST', token, body: { action: 'plan_start', title, visibility: 'division', division: 'turf', minLevel: 'basic', sheets: decl } });
      if (r.statusCode !== 200) throw new Error(`plan_start ${r.statusCode} ${JSON.stringify(r.body)}`);
      const { id, partBytes } = r.body;
      for (const [i, f] of files.entries()) {
        for (let k = 0; k * partBytes < f.buf.length; k++) {
          for (let tries = 0; ; tries++) {
            r = await api({ method: 'PUT', token, query: { id: String(id), sheet: String(i + 1), part: String(k) },
              body: { data: f.buf.subarray(k * partBytes, (k + 1) * partBytes).toString('base64') } });
            if (r.statusCode === 409 && r.body && r.body.code === 'checking' && tries < 20) { await sleep(500); continue; }
            break;
          }
          if (r.statusCode !== 200) throw new Error(`PUT ${f.name} part ${k}: ${r.statusCode} ${JSON.stringify(r.body)}`);
        }
      }
      r = await api({ method: 'POST', token, body: { action: 'plan_finish', id } });
      if (r.statusCode !== 200) throw new Error(`plan_finish ${r.statusCode} ${JSON.stringify(r.body)}`);
      return r.body;
    }
    const sheetsOf = docId => q(`SELECT id, seq, status, step, mode, zoomed, verbatim, error, sheet_number, sheet_title, project_title, scan,
        reserved_cents, cost_cents, tokens_in, tokens_out, record_version, record IS NOT NULL AS has_record, record::text AS record_json,
        (SELECT count(*) FROM mathis_plan_sheets o WHERE o.doc_id = s.doc_id AND o.seq <= s.seq)::int AS page
      FROM mathis_plan_sheets s WHERE doc_id = $1 ORDER BY seq`, [docId]);
    const chunksOf = docId => q('SELECT chunk_no, page, body FROM mathis_library_chunks WHERE doc_id = $1 ORDER BY chunk_no', [docId]);
    const docMeta = async (docId, u = U.l3) => (await api({ token: u.token, query: { id: String(docId) } })).body.document;
    const today = () => lib.nyDay(new Date(queue._deps.now()));
    const dayCents = async day => Number(((await q('SELECT cents FROM mathis_plan_spend WHERE company_code = $1 AND day = $2::date', [CO, day]))[0] || {}).cents || 0);
    const keyOfRow = sh => sheetKey(sh.project_title, sh.sheet_number, Number(sh.seq));

    // ── Upload, and nothing read while the reader is off ────────────────
    let SETS = [];
    await part('Upload: the three-project zip as the page sends it, split into three sets', async () => {
      const files = unzip(fs.readFileSync(fx.zip));
      assert('the zip holds the 12 sheets', files.length === 12, files.map(f => f.name).join());
      const fin = await uploadSet(U.l3.token, files);
      assert('finish: split into three sets of 5, 4 and 3 sheets', fin.split === true && fin.sets.map(s => s.sheetCount).join() === '5,4,3', JSON.stringify(fin));
      SETS = fin.sets.map(s => ({ id: s.id, title: s.title, n: s.sheetCount }));
      const layouts = await q('SELECT doc_id, chunk_layout FROM mathis_plan_sets WHERE doc_id = ANY($1::bigint[])', [SETS.map(s => s.id)]);
      assert('…each set already in the reader\'s chunk numbering', layouts.every(r => Number(r.chunk_layout) === 2), JSON.stringify(layouts));
      const meta = await docMeta(SETS[0].id);
      assert('…text only so far: nothing read from the pictures', meta.plan.textOnly === true && meta.ocr === false, JSON.stringify(meta.plan));
    });

    await part('Kill switch: PLAN_READER_ENABLED not set', async () => {
      const meta = await docMeta(SETS[0].id);
      assert('the set says the reader is off and offers no start', meta.plan.reading.readerOn === false && meta.plan.reading.canStart === false, JSON.stringify(meta.plan.reading));
      const r = await api({ method: 'POST', token: U.l3.token, body: { action: 'plan_read', id: SETS[0].id } });
      assert('plan_read: 409 reader_off, "Reading sheets as pictures isn\'t turned on yet."',
        r.statusCode === 409 && r.body.code === 'reader_off' && r.body.error === 'Reading sheets as pictures isn\'t turned on yet.', JSON.stringify(r.body));
      const c = await cronRun();
      assert('the cron answers { ok, off } without one database statement or model request', c.status === 200 && c.body.off === true && c.db === 0 && c.calls === 0, JSON.stringify(c));
    });

    await part('Kill switch: the deployment on, the company\'s row off', async () => {
      process.env.PLAN_READER_ENABLED = '1';
      let r = await api({ method: 'POST', token: U.l3.token, body: { action: 'plan_read', id: SETS[0].id } });
      assert('plan_read: still 409 reader_off (no company row)', r.statusCode === 409 && r.body.code === 'reader_off', JSON.stringify(r.body));
      r = await api({ method: 'POST', token: U.l3.token, body: { action: 'plan_reader_set', enabled: true } });
      assert('a level 3 cannot turn it on (403)', r.statusCode === 403, JSON.stringify(r.body));
      r = await api({ method: 'POST', token: U.padmin.token, body: { action: 'plan_reader_set', enabled: true } });
      assert('a platform admin turns it on: { ok, companyCode, enabled } and no cap amount',
        r.statusCode === 200 && r.body.ok === true && r.body.enabled === true && r.body.companyCode === CO && Object.keys(r.body).sort().join() === 'companyCode,enabled,ok', JSON.stringify(r.body));
    });

    await part('Who may start: a level 1 sees the reading but cannot start it; another company cannot see the set', async () => {
      let r = await api({ method: 'POST', token: U.l1.token, body: { action: 'plan_read', id: SETS[0].id } });
      assert('level 1: 403 with the level 3 line', r.statusCode === 403 && r.body.error === lib.PLAN_NEEDS_LEVEL3, JSON.stringify(r.body));
      const meta = await docMeta(SETS[0].id, U.l1);
      assert('…and its meta has canStart false, canManageReading false', meta.plan.reading.canStart === false && meta.plan.reading.canManageReading === false, JSON.stringify(meta.plan.reading));
      r = await api({ method: 'POST', token: U.outsider.token, body: { action: 'plan_read', id: SETS[0].id } });
      assert('another company: 404, as for a missing set', r.statusCode === 404, JSON.stringify(r.body));
      const m3 = await docMeta(SETS[0].id);
      assert('the level 3 may start it', m3.plan.reading.canStart === true && m3.plan.reading.readerOn === true, JSON.stringify(m3.plan.reading));
    });

    let STARTED = [];
    await part('Read every sheet: queued; the company row off holds the cron', async () => {
      const r = await api({ method: 'POST', token: U.l3.token, body: { action: 'plan_read', id: SETS[0].id } });
      assert('plan_read: { ok, queued: 5, reused: 0, minutes, document } — no amount', r.statusCode === 200 && r.body.queued === 5 && r.body.reused === 0
        && r.body.minutes && r.body.minutes.low > 0 && moneyIn(r.body).length === 0, JSON.stringify({ ...r.body, document: undefined }));
      STARTED.push(SETS[0].id);
      let x = await api({ method: 'POST', token: U.padmin.token, body: { action: 'plan_reader_set', enabled: false } });
      const c = await cronRun();
      assert('company row off: the cron claims nothing and makes no request', c.status === 200 && c.body.claimed === 0 && c.calls === 0, JSON.stringify(c.body));
      const still = await sheetsOf(SETS[0].id);
      assert('…the sheets stay queued', still.every(s => s.status === 'queued'), still.map(s => s.status).join());
      x = await api({ method: 'POST', token: U.padmin.token, body: { action: 'plan_reader_set', enabled: true } });
      assert('…and it is turned back on', x.statusCode === 200 && x.body.enabled === true);
      for (const s of SETS.slice(1)) {
        const y = await api({ method: 'POST', token: U.l3.token, body: { action: 'plan_read', id: s.id } });
        assert(`set "${s.title}" queued (${s.n} sheets)`, y.statusCode === 200 && y.body.queued === s.n, JSON.stringify({ ...y.body, document: undefined }));
        STARTED.push(s.id);
      }
      const mid = await docMeta(SETS[1].id, U.l1);
      assert('a level 1 sees "queued" progress', mid.plan.reading.state === 'queued' && mid.plan.reading.queued === SETS[1].n, JSON.stringify(mid.plan.reading));
    });

    let ALL = [];
    await part('Cron runs: claim, draw, call, settle — every sheet read', async () => {
      STUB.bySheet.clear();
      const day = today();
      const runs = await cronUntilIdle();
      assert('runs answer 200 with counts and no cents', runs.every(r => r.status === 200 && !('cents' in r.body)) && runs.every(r => moneyIn(r.body).length === 0), JSON.stringify(runs.map(r => r.body)));
      const got = runs.reduce((a, r) => ({ read: a.read + (r.body.read || 0), zoomed: a.zoomed + (r.body.zoomed || 0), failed: a.failed + (r.body.failed || 0), errors: a.errors + (r.body.errors || 0) }), { read: 0, zoomed: 0, failed: 0, errors: 0 });
      assert('12 sheets read, none failed, no errors', got.read === 12 && got.failed === 0 && got.errors === 0, JSON.stringify(runs.map(r => r.body)));
      assert('every request was as the API wants it (sizes, model, effort, fallback, structured output)', STUB.bad.length === 0 && STUB.selfErrors.length === 0, JSON.stringify([...new Set(STUB.bad)].concat(STUB.selfErrors).slice(0, 6)));
      const reads = STUB.requests.filter(r => r.kind === 'read');
      assert('one whole-sheet request per sheet: the overview and its 2×2 tiles (5 pictures)', reads.length === 12 && reads.every(r => r.images.length === 5 && !r.focus), reads.map(r => r.images.length).join());
      assert('no request held a contact from the sheets (the text layer is scrubbed first)', STUB.requests.every(r => r.contacts === 0));

      for (const s of SETS) {
        const rows = await sheetsOf(s.id);
        ALL.push(...rows.map(r => ({ ...r, docId: s.id, setTitle: s.title })));
        assert(`"${s.title}": every sheet read whole, zoom done, nothing held`, rows.every(r => r.status === 'read' && r.step === 'read' && r.has_record && r.mode === 'whole'
          && r.zoomed === true && r.error == null && Number(r.reserved_cents) === 0 && Number(r.cost_cents) > 0 && Number(r.record_version) === pr.RECORD_VERSION),
        JSON.stringify(rows.map(r => [r.seq, r.status, r.step, r.mode, r.zoomed, r.reserved_cents, r.cost_cents])));
        const ch = await chunksOf(s.id);
        const index = ch.filter(c => Number(c.chunk_no) < 1000);
        assert(`"${s.title}": index chunks 1..999 with no page`, index.length >= 1 && index.every(c => c.page == null && Number(c.chunk_no) >= 1), JSON.stringify(index.map(c => [c.chunk_no, c.page])));
        const bad = [];
        for (const r of rows) {
          const mine = ch.filter(c => Number(c.chunk_no) >= r.seq * 1000 && Number(c.chunk_no) < (r.seq + 1) * 1000);
          const word = drawnWord(keyOfRow(r));
          const ok = mine.length >= 1 && mine.every(c => Number(c.page) === r.page) && Number(mine[0].chunk_no) === r.seq * 1000
            && mine.map(c => c.body).join('\n').includes(word) && mine[0].body.includes(`sheet ${r.sheet_number}`);
          if (!ok) bad.push([r.seq, r.page, mine.map(c => [c.chunk_no, c.page, c.body.slice(0, 160)])]);
        }
        assert(`"${s.title}": sheet seq k's chunks at k*1000… on its page, each with its number and the drawn note`, bad.length === 0, JSON.stringify(bad));
        assert(`"${s.title}": no chunk outside the index and the sheets' own ranges`, ch.every(c => Number(c.chunk_no) < 1000 || rows.some(r => Number(c.chunk_no) >= r.seq * 1000 && Number(c.chunk_no) < (r.seq + 1) * 1000)));
      }

      // Money: settled to what each call cost, recorded per day, within the caps.
      let exact = true;
      const detail = [];
      for (const r of ALL) {
        const u = STUB.bySheet.get(keyOfRow(r)) || { read: [], zoom: [] };
        const word = drawnWord(keyOfRow(r));
        const z = (STUB.bySheet.get(`word|${word}`) || { zoom: [] }).zoom;
        const want = pr.costCents(u.read) + (z.length ? pr.costCents(z) : 0);
        const tin = [...u.read, ...z].reduce((n, x) => n + x.input + x.cacheRead + x.cacheWrite, 0);
        if (Number(r.cost_cents) !== want || Number(r.tokens_in) !== tin) { exact = false; detail.push([r.sheet_number, r.cost_cents, want, r.tokens_in, tin]); }
      }
      assert('each sheet cost exactly what its calls\' usage says (read and zoom), and its tokens are counted', exact, JSON.stringify(detail));
      const sumSheets = ALL.reduce((n, r) => n + Number(r.cost_cents), 0);
      const sets = await q('SELECT doc_id, spent_cents, reserved_cents, cap_cents, estimate_cents FROM mathis_plan_sets WHERE doc_id = ANY($1::bigint[])', [SETS.map(s => s.id)]);
      const spent = sets.reduce((n, s) => n + Number(s.spent_cents), 0);
      const dc = await dayCents(day);
      assert('spend recorded: the New York day\'s row = the sets\' spent = the sheets\' cost', dc === sumSheets && spent === sumSheets && sumSheets > 0, JSON.stringify({ dc, spent, sumSheets }));
      assert('…nothing left held, every set within its cap, the day within 10000', sets.every(s => Number(s.reserved_cents) === 0 && Number(s.spent_cents) <= Number(s.cap_cents)) && dc <= 10000, JSON.stringify(sets));
      assert('…the cap is 1.5 × the estimate or more, kept on the server', sets.every(s => Number(s.cap_cents) >= Math.ceil(1.5 * Number(s.estimate_cents))), JSON.stringify(sets));
      const zooms = STUB.requests.filter(r => r.kind === 'zoom');
      const want = ALL.filter(r => /2$/.test(r.sheet_number || ''));
      assert(`a zoom step for each sheet with a spot to check closer (${want.length}), one crop each`, zooms.length === want.length && zooms.every(z => z.images.length === 1 && z.images[0].type), JSON.stringify(zooms.map(z => z.images.length)));
      const unzoomed = [];
      for (const r of want) {
        const rec = JSON.parse(r.record_json);
        const c = rec.check_closer && rec.check_closer[0];
        if (!(c && c.zoomed === true && c.sure === true && c.read_as === `SLOPE 0.50% MIN AT ${drawnWord(keyOfRow(r))}`)) unzoomed.push([r.sheet_number, c]);
      }
      assert('…each zoom\'s reading replaced what was unsure in the record', want.length > 0 && unzoomed.length === 0, JSON.stringify(unzoomed));
    });

    await part('The set as the page and Mathis see it', async () => {
      const s = SETS[0];
      const meta = await docMeta(s.id, U.l1);
      assert('ocr flag on the document; reading done; textOnly false', meta.ocr === true && meta.plan.textOnly === false && meta.plan.reading.state === 'done'
        && meta.plan.reading.read === s.n, JSON.stringify({ ocr: meta.ocr, plan: meta.plan }));
      const dbOcr = await q('SELECT count(*)::int AS n FROM mathis_library_docs WHERE id = ANY($1::bigint[]) AND ocr', [SETS.map(x => x.id)]);
      assert('…on all three sets', dbOcr[0].n === 3);
      const list = await api({ token: U.l1.token, query: { id: String(s.id), sheets: '1' } });
      assert('the sheet list: every sheet read, with a preview and a record', list.statusCode === 200 && list.body.sheets.length === s.n
        && list.body.sheets.every(x => x.reading.state === 'read' && x.reading.preview === true && x.reading.hasRecord === true && x.textOnly === false), JSON.stringify(list.body.sheets.map(x => x.reading)));
      const rows = ALL.filter(r => r.docId === s.id);
      const badPv = [];
      for (const r of rows) {
        const pv = await api({ token: U.l1.token, query: { id: String(s.id), sheet: String(r.seq), preview: '1' } });
        const d = pv.raw ? imgDims(pv.raw, 'image/jpeg') : null;
        if (!(pv.statusCode === 200 && pv.headers['content-type'] === 'image/jpeg' && /sandbox/.test(pv.headers['content-security-policy'] || '')
          && pv.raw[0] === 0xff && pv.raw[1] === 0xd8 && d && Math.max(d.w, d.h) >= 800 && Math.max(d.w, d.h) <= 1300)) badPv.push({ seq: r.seq, st: pv.statusCode, h: pv.headers, d });
      }
      assert('every sheet\'s preview is served to a level 1 (a sandboxed JPEG about 1200 px)', badPv.length === 0, JSON.stringify(badPv));
      const no = await api({ token: U.outsider.token, query: { id: String(s.id), sheet: '1', preview: '1' } });
      assert('…and to another company it is a 404', no.statusCode === 404 && !no.raw);
      const r1 = rows[1];
      const rec = await api({ token: U.l1.token, query: { id: String(s.id), sheet: String(r1.seq) } });
      assert('the record GET: read, the drawn note, the sheet named, no amount', rec.statusCode === 200 && rec.body.read === true && rec.body.text.includes(drawnWord(keyOfRow(r1)))
        && rec.body.sheet.number === r1.sheet_number && rec.body.sheet.page === r1.page && moneyIn(rec.body).length === 0, JSON.stringify({ ...rec.body, text: (rec.body.text || '').slice(0, 300) }));
      assert('…its quantities as written, never measured', /Quantities as written on the sheet \(never measured\)/.test(rec.body.text || '') && /none are measured/.test(rec.body.text || ''));
      const sheetText = (await chunksOf(s.id)).map(c => c.body).join('\n') + ALL.map(r => r.record_json).join('\n');
      assert('no contact from the stand-in\'s answer is stored (phone, email, licence scrubbed)',
        !sheetText.includes('555-0147') && !sheetText.includes(CONTACTS.emails[0]) && !sheetText.includes(CONTACTS.licenses[0]) && sheetText.includes('CALL BEFORE YOU DIG'));

      const sqlx = realNeon.neon(process.env.DATABASE_URL);
      let allFound = true;
      const misses = [];
      for (const r of ALL) {
        const word = drawnWord(keyOfRow(r));
        const out = await captured(() => tools.runTool({ sql: sqlx, authz: authzOf(U.l1) }, 'search_library', { query: word, limit: 10 }));
        const hit = out.digest && out.digest.results.find(x => x.documentId === r.docId);
        const body = hit ? (await q('SELECT body FROM mathis_library_chunks WHERE doc_id = $1 AND chunk_no = $2', [r.docId, hit.chunkNo]))[0] : null;
        if (!(hit && hit.page === r.page && hit.pageLabel === 'sheet' && hit.ocr === true && Math.floor(hit.chunkNo / 1000) === r.seq
          && body && body.body.includes(`sheet ${r.sheet_number}`) && hit.snippet.includes(word))) { allFound = false; misses.push([r.sheet_number, hit]); }
      }
      assert('search_library finds each sheet\'s drawn note on its own sheet, with its sheet number', allFound, JSON.stringify(misses.slice(0, 3)));
      const rd = await captured(() => tools.runTool({ sql: sqlx, authz: authzOf(U.l1) }, 'read_library_document', { id: s.id }));
      const text = rd.digest.text;
      const marks = [...text.matchAll(/\[sheet (\d+)\]/g)].map(m => ({ page: Number(m[1]), at: m.index }));
      const firstMark = marks.length ? marks[0].at : -1;
      const inOrder = marks.map(m => m.page).join() === rows.map(r => r.page).join();
      const words = rows.map(r => text.indexOf(drawnWord(keyOfRow(r))));
      assert('read_library_document: the index first, then the sheets in order, each with its drawn note',
        firstMark > 0 && /sheet/i.test(text.slice(0, firstMark)) && inOrder && words.every((w, i) => w > marks[i].at && (i + 1 >= marks.length || w < marks[i + 1].at)),
        JSON.stringify({ marks, words, head: text.slice(0, 200) }));
    });

    // ── Dense, scan and small sheets ──────────────────────────────────
    let E = null;
    await part('A dense notes sheet read in tile mode, a scan, an 11 × 17 sheet', async () => {
      STUB.bySheet.clear();
      const r0 = STUB.requests.length;
      const files = [{ name: 'dense-notes.pdf', buf: fs.readFileSync(fr.dense) }, { name: 'scan-g4-200.pdf', buf: fs.readFileSync(fr.g4Scan) },
        { name: 'tabloid-A-101.pdf', buf: fs.readFileSync(fr.tabloid) }];
      const fin = await uploadSet(U.l3.token, files, { title: 'E2E dense scan tabloid' });
      assert('one set of three', fin.sets.length === 1 && fin.sets[0].sheetCount === 3, JSON.stringify(fin));
      E = fin.sets[0].id;
      const r = await api({ method: 'POST', token: U.l3.token, body: { action: 'plan_read', id: E } });
      assert('queued 3', r.statusCode === 200 && r.body.queued === 3, JSON.stringify({ ...r.body, document: undefined }));
      const runs = await cronUntilIdle();
      const rows = await sheetsOf(E);
      assert('all three read', rows.every(x => x.status === 'read' && x.has_record), JSON.stringify(rows.map(x => [x.seq, x.status, x.error])) + JSON.stringify(runs.map(x => x.body)));
      const reqs = STUB.requests.slice(r0).filter(x => x.kind === 'read');
      const dense = rows[0], scan = rows[1], tab = rows[2];
      const dReqs = reqs.filter(x => x.seq === dense.seq && x.key === keyOfRow(dense));
      assert('the dense sheet went to tile mode: four calls, each the overview and one tile', dense.mode === 'tile' && dReqs.length === 4
        && dReqs.map(x => x.focus).sort().join() === 'r0c0,r0c1,r1c0,r1c1' && dReqs.every(x => x.images.length === 2), JSON.stringify({ mode: dense.mode, reqs: dReqs.map(x => [x.focus, x.images.length]) }));
      const drec = JSON.parse(dense.record_json);
      const texts = drec.notes.map(n => n.text);
      const reported = dReqs.flatMap(x => x.reported);
      const union = new Set(reported);
      const lines = texts.filter(t => !t.includes(drawnWord(keyOfRow(dense))));
      assert('…the tiles\' copies of what lay in their overlaps were kept once: every line any tile read, none twice',
        new Set(texts).size === texts.length && lines.length === union.size && reported.length > union.size && union.size > 300
          && [...union].every(t => lines.includes(t)),
        JSON.stringify({ notes: texts.length, unique: new Set(texts).size, reported: reported.length, union: union.size }));
      assert('…the drawn note at the sheet\'s middle, seen by all four tiles, is there once', texts.filter(t => t.includes(drawnWord(keyOfRow(dense)))).length === 1);
      const scanKey = `scan|${scan.seq}`;   // its index line had no number when it was read
      const sReqs = reqs.filter(x => x.key === scanKey);
      const srec = JSON.parse(scan.record_json);
      assert('the scan: read by tiles from its pictures alone (no text layer sent)', scan.scan === true && scan.mode === 'tile' && sReqs.length === 4 && sReqs.every(x => x.hints === 0)
        && srec._meta && srec._meta.scan === true, JSON.stringify({ scan: scan.scan, mode: scan.mode, n: sReqs.length, meta: srec._meta }));
      assert('…its sheet number, read from the picture unsure, was zoomed and corrected', srec.title_block.sheet_number.value === `SK-10${scan.seq}`
        && srec.title_block.sheet_number.zoomed === true && srec.title_block.sheet_number.sure === true, JSON.stringify(srec.title_block.sheet_number));
      const ch = await chunksOf(E);
      const scanChunks = ch.filter(c => Math.floor(Number(c.chunk_no) / 1000) === scan.seq).map(c => c.body).join('\n');
      const list = await api({ token: U.l1.token, query: { id: String(E), sheets: '1' } });
      const listed = list.body.sheets.find(x => x.seq === scan.seq);
      assert('…and the corrected number is the one the sheet list, its chunks and the index show (not the unsure first reading)',
        scan.sheet_number === `SK-10${scan.seq}` && listed && listed.number === `SK-10${scan.seq}` && scanChunks.includes(`sheet SK-10${scan.seq}`) && !scanChunks.includes(`SK-1O${scan.seq}`)
        && ch.filter(c => Number(c.chunk_no) < 1000).some(c => c.body.includes(`SK-10${scan.seq}`)),
        JSON.stringify({ column: scan.sheet_number, listed: listed && listed.number, chunkHead: scanChunks.slice(0, 160) }));
      const tReqs = reqs.filter(x => x.key === keyOfRow(tab));
      assert('the 11 × 17 sheet: one whole-sheet call with the overview alone (no tiles)', tab.mode === 'whole' && tReqs.length === 1 && tReqs[0].images.length === 1, JSON.stringify(tReqs.map(x => x.images.length)));
      const picBytes = reqs.flatMap(x => x.images).map(i => i.bytes);
      assert('every picture under 3.75 MB, every request well under 32 MB', picBytes.every(b => b <= render.MAX_IMAGE_BYTES) && STUB.requests.every(x => x.bytes < 32 * 1024 * 1024));
      let exact = true;
      const det = [];
      for (const x of [dense, scan, tab]) {
        const k = x === scan ? scanKey : keyOfRow(x);
        const u = STUB.bySheet.get(k) || { read: [] };
        const z = (STUB.bySheet.get(`word|${drawnWord(k)}`) || { zoom: [] }).zoom;
        const want = pr.costCents(u.read) + (z.length ? pr.costCents(z) : 0);
        if (Number(x.cost_cents) !== want) { exact = false; det.push([x.seq, x.cost_cents, want]); }
      }
      assert('each settled at what its calls cost (a tile read is its four calls together)', exact, JSON.stringify(det));
    });

    // ── An identical sheet already read is taken from it ──────────────
    await part('The same sheets uploaded again: taken from the sheets already read, at no cost', async () => {
      const r0 = STUB.requests.length;
      const day = today();
      const before = await dayCents(day);
      const fin = await uploadSet(U.l3.token, unzip(fs.readFileSync(fx.zip)));
      assert('three sets again', fin.sets.length === 3, JSON.stringify(fin));
      for (const s of fin.sets) {
        const r = await api({ method: 'POST', token: U.l3.token, body: { action: 'plan_read', id: s.id } });
        assert(`"${s.title}": reused ${s.sheetCount}, queued 0`, r.statusCode === 200 && r.body.reused === s.sheetCount && r.body.queued === 0, JSON.stringify({ ...r.body, document: undefined }));
        const rows = await sheetsOf(s.id);
        const ch = await chunksOf(s.id);
        const ok = rows.every(x => x.status === 'read' && x.has_record && ch.some(c => Math.floor(Number(c.chunk_no) / 1000) === x.seq && c.body.includes(drawnWord(keyOfRow(x)))));
        assert('…each sheet read, its chunks under this set with the drawn note', ok);
        const pvs = [];
        for (const x of rows) pvs.push(await api({ token: U.l1.token, query: { id: String(s.id), sheet: String(x.seq), preview: '1' } }));
        assert('…and each sheet\'s preview came with it', pvs.every(pv => pv.statusCode === 200 && pv.raw && pv.raw[0] === 0xff), JSON.stringify(pvs.map(pv => pv.statusCode)));
      }
      const c = await cronRun();
      assert('no model request, nothing spent, nothing for the cron to claim', STUB.requests.length === r0 && (await dayCents(day)) === before && c.body.claimed === 0, JSON.stringify(c.body));
    });

    // ── One sheet read again, word for word ───────────────────────────
    await part('Read one sheet again, word for word: only its own chunks change', async () => {
      const s = SETS[0];
      const target = ALL.find(r => r.docId === s.id && r.seq === 3);
      const before = await chunksOf(s.id);
      let r = await api({ method: 'POST', token: U.l1.token, body: { action: 'plan_reread_sheet', id: s.id, seq: 3, verbatim: true } });
      assert('a level 1 cannot (403)', r.statusCode === 403, JSON.stringify(r.body));
      r = await api({ method: 'POST', token: U.l3.token, body: { action: 'plan_reread_sheet', id: s.id, seq: 3, verbatim: true } });
      assert('plan_reread_sheet: { ok, sheet: { seq: 3, state: queued, verbatim: true }, minutes } — no amount',
        r.statusCode === 200 && r.body.sheet.seq === 3 && r.body.sheet.state === 'queued' && r.body.sheet.verbatim === true && moneyIn(r.body).length === 0, JSON.stringify({ ...r.body, document: undefined }));
      const mid = await api({ token: U.l1.token, query: { id: String(s.id), sheet: '3' } });
      assert('…while it waits, its old reading is still served, as it was read (not word for word)', mid.body.read === true && mid.body.text.includes(drawnWord(keyOfRow(target)))
        && mid.body.verbatim === false && !mid.body.text.includes('Copied word for word.'), JSON.stringify({ ...mid.body, text: (mid.body.text || '').slice(0, 300) }));
      assert('…and its chunks are untouched', JSON.stringify(await chunksOf(s.id)) === JSON.stringify(before));
      const r0 = STUB.requests.length;
      const runs = await cronUntilIdle();
      const asked = STUB.requests.slice(r0).filter(x => x.kind === 'read');
      assert('one call, asking for every note word for word', asked.length === 1 && asked[0].verbatim === true, JSON.stringify(runs.map(x => x.body)));
      const after = await chunksOf(s.id);
      const range = c => Math.floor(Number(c.chunk_no) / 1000) === 3;
      const others = x => x.filter(c => !range(c) && Number(c.chunk_no) >= 1000).map(c => [c.chunk_no, c.page, c.body]);
      assert('the other sheets\' chunks are exactly as they were', JSON.stringify(others(after)) === JSON.stringify(others(before)));
      assert('the index reads as it did', JSON.stringify(after.filter(c => Number(c.chunk_no) < 1000)) === JSON.stringify(before.filter(c => Number(c.chunk_no) < 1000)));
      const mine = after.filter(range).map(c => c.body).join('\n');
      assert('its own chunks: replaced, word for word, the new reading in', mine !== before.filter(range).map(c => c.body).join('\n')
        && mine.includes('Copied word for word.') && mine.includes(`QXVERBATIM${drawnWord(keyOfRow(target)).slice(7)}`) && Number(after.find(range).chunk_no) === 3000);
      const row = (await sheetsOf(s.id)).find(x => x.seq === 3);
      assert('…its row: read, verbatim, nothing held, cost added', row.status === 'read' && row.verbatim === true && Number(row.reserved_cents) === 0 && Number(row.cost_cents) > Number(target.cost_cents));
    });

    // ── The daily cap, and the next New York day ──────────────────────
    await part('The company\'s daily cap: paused with the plain sentence, picks up the next New York day', async () => {
      const day = today();
      const spentToday = await dayCents(day);
      const files = unzip(fs.readFileSync(fx.zip)).slice(0, 5).map(f => ({ name: f.name, buf: copyOf(f.buf, 'D') }));
      const fin = await uploadSet(U.l3.token, files, { title: 'E2E daily cap' });
      const D = fin.sets[0].id;
      const est = plans.estimateFull(pr, { width_pt: 2592, height_pt: 1728, text_words: 120, density: 300, scan: false });
      const cap = spentToday + Math.ceil(est.cents * 2.5);
      let r = await api({ method: 'POST', token: U.padmin.token, body: { action: 'plan_reader_set', enabled: true, dailyCapCents: cap } });
      assert('a platform admin sets the daily cap (the reply names no amount)', r.statusCode === 200 && !('dailyCapCents' in r.body) && moneyIn(r.body).length === 0, JSON.stringify(r.body));
      r = await api({ method: 'POST', token: U.l3.token, body: { action: 'plan_read', id: D } });
      assert('queued 5', r.statusCode === 200 && r.body.queued === 5, JSON.stringify({ ...r.body, document: undefined }));
      const c1 = await cronRun();
      let rows = await sheetsOf(D);
      const read1 = rows.filter(x => x.status === 'read').length;
      assert('some sheets read, then the day\'s limit stopped the rest', read1 >= 1 && read1 < 5 && c1.body.paused >= 1, JSON.stringify(c1.body));
      assert('…the day stays within its cap', (await dayCents(day)) <= cap, JSON.stringify({ day: await dayCents(day), cap }));
      assert('…nothing left held or claimed', rows.every(x => Number(x.reserved_cents) === 0 && x.status !== 'reading'), JSON.stringify(rows.map(x => [x.status, x.reserved_cents])));
      const meta = await docMeta(D, U.l1);
      assert('the set says "Reading paused: today\'s reading limit is reached. It picks up again tomorrow."',
        meta.plan.reading.state === 'paused' && meta.plan.reading.pausedReason === 'Reading paused: today\'s reading limit is reached. It picks up again tomorrow.'
          && moneyIn(meta).length === 0, JSON.stringify(meta.plan.reading));
      r = await api({ method: 'POST', token: U.l3.token, body: { action: 'plan_continue', id: D } });
      assert('continue today: 409 "Today\'s reading limit is reached. Reading picks up again tomorrow."', r.statusCode === 409 && r.body.error === 'Today\'s reading limit is reached. Reading picks up again tomorrow.', JSON.stringify(r.body));
      const r0 = STUB.requests.length;
      const c2 = await cronRun();
      assert('another run the same day claims nothing of it and calls nothing', c2.body.claimed === 0 && STUB.requests.length === r0, JSON.stringify(c2.body));
      CLOCK.offset = 24 * 3600 * 1000;
      const tomorrow = today();
      const runs = await cronUntilIdle();
      rows = await sheetsOf(D);
      CLOCK.offset = 0;
      assert(`the next New York day (${tomorrow}) it picks up and finishes`, tomorrow > day && rows.every(x => x.status === 'read'), JSON.stringify(runs.map(x => x.body)) + JSON.stringify(rows.map(x => x.status)));
      const t = await dayCents(tomorrow);
      const ps = (await q('SELECT paused_reason, spent_cents, reserved_cents FROM mathis_plan_sets WHERE doc_id = $1', [D]))[0];
      const readLater = rows.length - read1;
      assert('…its spend counted on the new day, within the cap; the pause lifted', t > 0 && t <= cap && ps.paused_reason == null && Number(ps.reserved_cents) === 0 && readLater >= 1, JSON.stringify({ t, cap, ps }));
      r = await api({ method: 'POST', token: U.padmin.token, body: { action: 'plan_reader_set', enabled: true, dailyCapCents: 10000 } });
      assert('the cap set back to 10000', r.statusCode === 200);
    });

    // ── Deleted mid-read ──────────────────────────────────────────────
    await part('A set deleted while its sheets are being read: nothing written, nothing more spent', async () => {
      const files = unzip(fs.readFileSync(fx.zip)).slice(5, 8).map(f => ({ name: f.name, buf: copyOf(f.buf, 'F') }));
      const fin = await uploadSet(U.l3.token, files, { title: 'E2E deleted mid-read' });
      const F = fin.sets[0].id;
      const ids = (await sheetsOf(F)).map(x => Number(x.id));
      let r = await api({ method: 'POST', token: U.l3.token, body: { action: 'plan_read', id: F } });
      assert('queued 3', r.statusCode === 200 && r.body.queued === 3);
      const day = today();
      const dayBefore = await dayCents(day);
      STUB.hold = true; STUB.held = []; STUB.aborted = 0;
      queue._deps.heartbeatMs = 200;
      const running = cronRun();
      for (let i = 0; i < 300 && !STUB.held.length; i++) await sleep(100);
      assert('a call for one of its sheets is out', STUB.held.length >= 1);
      r = await api({ method: 'DELETE', token: U.l3.token, query: { id: String(F) } });
      const atDelete = STUB.requests.length;
      assert('the owner deletes it mid-read', r.statusCode === 200 && r.body.ok === true, JSON.stringify(r.body));
      const c = await running;
      STUB.hold = false;
      queue._deps.heartbeatMs = 30000;
      for (const h of STUB.held) if (!h.aborted && !h.released) h.release();
      assert('the heartbeat saw it gone and stopped the call', STUB.aborted >= 1 && c.body.gone >= 1, JSON.stringify({ aborted: STUB.aborted, body: c.body }));
      assert('no request was made for it after the delete', STUB.requests.length === atDelete, `${STUB.requests.length} vs ${atDelete}`);
      const left = await q(`SELECT (SELECT count(*) FROM mathis_library_docs WHERE id = $1)::int AS docs,
          (SELECT count(*) FROM mathis_plan_sheets WHERE doc_id = $1)::int AS sheets,
          (SELECT count(*) FROM mathis_library_chunks WHERE doc_id = $1)::int AS chunks,
          (SELECT count(*) FROM mathis_plan_previews WHERE sheet_id = ANY($2::bigint[]))::int AS previews`, [F, ids]);
      assert('nothing of it written or left: no document, sheets, chunks or previews', Object.values(left[0]).every(n => n === 0), JSON.stringify(left[0]));
      const held = await dayCents(day) - dayBefore;
      assert('the aborted call settled at what it held (its cost is not known)', held > 0, JSON.stringify({ dayBefore, held }));
      const r1 = STUB.requests.length;
      const again = await cronRun();
      assert('a later run: no claim, no request, nothing more spent', again.body.claimed === 0 && STUB.requests.length === r1 && (await dayCents(day)) - dayBefore === held, JSON.stringify(again.body));
    });

    // ── What goes wrong: a rate limit, a refusal, too long an answer, one that does not parse, sheets that cannot be drawn ──
    await part('Faults: rate limit, refusal, too long an answer (→ tile mode), an answer that does not parse, blank and locked sheets', async () => {
      STUB.bySheet.clear();
      const project = unzip(fs.readFileSync(fx.zip)).slice(0, 4).map(f => ({ name: f.name, buf: copyOf(f.buf, 'G') }));
      const files = [...project, { name: 'blank.pdf', buf: fs.readFileSync(fr.blank) }, { name: 'user-locked.pdf', buf: fs.readFileSync(fr.userLocked) }];
      const fin = await uploadSet(U.l3.token, files, { title: 'E2E faults' });
      const G = fin.sets.map(x => x.id);
      for (const id of G) await api({ method: 'POST', token: U.l3.token, body: { action: 'plan_read', id } });
      const rowsNow = async () => (await Promise.all(G.map(id => sheetsOf(id)))).flat();
      const all0 = await rowsNow();
      assert('six sheets queued', all0.length === 6 && all0.every(x => x.status === 'queued'), JSON.stringify({ sets: fin.sets, rows: all0.map(x => [x.seq, x.sheet_number, x.status]) }));
      const FAULT = { 'G-001': '429', 'C-101': 'refusal', 'C-102': 'max_tokens', 'C-103': 'badjson' };
      const done = new Set();
      STUB.fault = (qq, zoom) => {
        if (zoom || qq.focus || done.has(qq.number) || !FAULT[qq.number]) return null;
        done.add(qq.number);
        return FAULT[qq.number];
      };
      const day = today();
      const d0 = await dayCents(day);
      const r0 = STUB.requests.length;
      const c1 = await cronRun();
      let rows = await rowsNow();
      const by = n => rows.find(x => x.sheet_number === n);
      const g = by('G-001');
      const c1Claimed = c1.body.claimed;
      const late = (await q('SELECT extract(epoch FROM next_try_at - NOW())::int AS s, attempts FROM mathis_plan_sheets WHERE id = $1', [g.id]))[0];
      assert('rate limited (429, retry-after 150 s): back in the queue for about 150 s, its try given back, nothing spent on it',
        g.status === 'queued' && late.s > 100 && late.s <= 151 && Number(late.attempts) === 0 && g.error === 'rate limited' && Number(g.cost_cents || 0) === 0,
        JSON.stringify({ g: [g.status, g.error, g.cost_cents], late, run: c1.body }));
      const rest = rows.filter(x => x.sheet_number && /^C-10[123]$/.test(x.sheet_number));
      assert('a rate limit stops the run taking more: the set\'s other sheets wait for the next run', rest.length === 3 && rest.every(x => x.status === 'queued'),
        JSON.stringify({ claimed: c1Claimed, rest: rest.map(x => [x.sheet_number, x.status]) }));
      const runsA = await cronUntilIdle();
      rows = await rowsNow();
      const gWait = by('G-001');
      assert('…the next runs read the rest while the rate-limited sheet still waits out its 150 s', gWait.status === 'queued' && runsA.some(x => x.body.claimed > 0),
        JSON.stringify({ g: gWait.status, runs: runsA.map(x => x.body) }));
      const c = by('C-101');
      const cu = STUB.bySheet.get(keyOfRow(c)) || { read: [] };
      assert('refused: failed with the plain sentence, billed what the declined call cost', c.status === 'failed' && c.error === queue.FAIL.refused
        && Number(c.cost_cents) === pr.costCents(cu.read) && Number(c.cost_cents) > 0, JSON.stringify([c.status, c.error, c.cost_cents, pr.costCents(cu.read)]));
      const b = by('C-103');
      const bReqs = STUB.requests.slice(r0).filter(x => x.key === keyOfRow(b));
      const bu = STUB.bySheet.get(keyOfRow(b)) || { read: [] };
      assert('an answer that did not parse: one repair call, then read; both calls paid as one read', b.status === 'read' && bReqs.map(x => x.fault).join() === 'badjson,repair'
        && Number(b.cost_cents) === pr.costCents(bu.read), JSON.stringify({ st: b.status, f: bReqs.map(x => x.fault), cost: b.cost_cents, want: pr.costCents(bu.read) }));
      const names = new Map(files.map((f, i) => [f.name, i]));
      const src = async x => (await q('SELECT source_name FROM mathis_plan_sheets WHERE id = $1', [x.id]))[0].source_name;
      let blank = null, locked = null;
      for (const x of rows) { const n = await src(x); if (n === 'blank.pdf') blank = x; if (n === 'user-locked.pdf') locked = x; }
      assert('the blank sheet: failed, "came out blank", no call, nothing spent', blank && blank.status === 'failed' && blank.error === queue.FAIL.blank && Number(blank.cost_cents || 0) === 0, JSON.stringify(blank && [blank.status, blank.error]));
      assert('the locked sheet: failed, "locked… print it to PDF", no call, nothing spent', locked && locked.status === 'failed' && locked.error === queue.FAIL.encrypted && Number(locked.cost_cents || 0) === 0, JSON.stringify(locked && [locked.status, locked.error]));
      void names;
      await q('UPDATE mathis_plan_sheets SET next_try_at = NOW() WHERE id = $1', [g.id]);   // the 150 s pass
      const runs = [...runsA, ...await cronUntilIdle()];
      STUB.fault = null;
      rows = await rowsNow();
      const t = by('C-102');
      const tReqs = STUB.requests.slice(r0).filter(x => x.key === keyOfRow(t) && x.kind === 'read');
      const whole = tReqs.filter(x => !x.focus), tiles = tReqs.filter(x => x.focus);
      const tz = (STUB.bySheet.get(`word|${drawnWord(keyOfRow(t))}`) || { zoom: [] }).zoom;
      const tWant = pr.costCents(whole.map(x => x.usage)) + pr.costCents(tiles.map(x => x.usage)) + (tz.length ? pr.costCents(tz) : 0);
      assert('too long an answer read whole: read again at once in tile mode (four calls), then its zoom; each call paid',
        t.status === 'read' && t.mode === 'tile' && whole.length === 1 && whole[0].fault === 'max_tokens' && tiles.length === 4 && tz.length === 1 && Number(t.cost_cents) === tWant,
        JSON.stringify({ st: t.status, mode: t.mode, whole: whole.map(x => x.fault), tiles: tiles.length, zoom: tz.length, cost: t.cost_cents, tWant, runs: runs.map(x => x.body) }));
      const g2 = by('G-001');
      const gu = STUB.bySheet.get(keyOfRow(g2)) || { read: [] };
      assert('the rate-limited sheet read on its next try, billed only that read', g2.status === 'read' && Number(g2.cost_cents) === pr.costCents(gu.read),
        JSON.stringify([g2.status, g2.cost_cents, pr.costCents(gu.read)]));
      const reasons = [];
      for (const id of G) {
        const list = await api({ token: U.l1.token, query: { id: String(id), sheets: '1' } });
        reasons.push(...(list.body.sheets || []).filter(x => x.reading.state === 'failed').map(x => x.reading.reason));
      }
      assert('the sheet lists give each failed sheet its plain reason (never the API\'s words)',
        reasons.length === 3 && reasons.every(x => Object.values(queue.FAIL).includes(x)), JSON.stringify(reasons));
      const spentNow = await dayCents(day) - d0;
      const sumRows = rows.reduce((n, x) => n + Number(x.cost_cents || 0), 0);
      assert('the day took exactly what these sheets cost', spentNow === sumRows, JSON.stringify({ spentNow, sumRows }));
    });


    // ── Off again with sheets waiting ─────────────────────────────────
    await part('Kill switch with sheets waiting: off means nothing happens', async () => {
      const s = SETS[1];
      const seq = (await sheetsOf(s.id))[0].seq;
      let r = await api({ method: 'POST', token: U.l3.token, body: { action: 'plan_reread_sheet', id: s.id, seq } });
      assert('a sheet queued to be read again', r.statusCode === 200, JSON.stringify(r.body));
      delete process.env.PLAN_READER_ENABLED;
      const r0 = STUB.requests.length;
      const c = await cronRun();
      assert('the cron: { ok, off }, no statement, no request', c.body.off === true && c.db === 0 && STUB.requests.length === r0, JSON.stringify(c));
      const row = (await sheetsOf(s.id)).find(x => x.seq === seq);
      assert('…the sheet still waits', row && row.status === 'queued');
      r = await api({ method: 'POST', token: U.l3.token, body: { action: 'plan_read', id: SETS[2].id } });
      assert('…plan_read answers reader_off', r.statusCode === 409 && r.body.code === 'reader_off');
      const meta = await docMeta(s.id);
      assert('…and the set says the reader is off', meta.plan.reading.readerOn === false && meta.plan.reading.canStart === false);
    });

    await part('Limits and what the page is sent', async () => {
      assert(`no request to the database passed 4.5 MB (largest ${NET.dbMax} bytes)`, NET.dbMax > 0 && NET.dbMax <= MAX_BODY);
      assert(`no request to the API passed 4.5 MB (largest ${NET.apiReqMax} bytes)`, NET.apiReqMax > 0 && NET.apiReqMax <= MAX_BODY);
      assert(`no answer from the API passed 4.5 MB (largest ${NET.apiResMax} bytes)`, NET.apiResMax > 0 && NET.apiResMax <= MAX_BODY);
      const hits = NET.page.flatMap(p => moneyIn(p.body).map(h => `${p.what}: ${h}`));
      assert(`no amount in any of the ${NET.page.length} answers the page was sent`, hits.length === 0, JSON.stringify(hits.slice(0, 8)));
      const words = ALL.map(r => drawnWord(keyOfRow(r)));
      const leaked = LOGS.filter(l => words.some(w => l.includes(w)) || l.includes('555-01') || l.includes('@example.com'));
      assert(`no server log line holds sheet text or a contact (${LOGS.length} lines)`, leaked.length === 0, JSON.stringify(leaked.slice(0, 3)));
      assert('cents are in the log lines only', LOGS.some(l => /\[plan-reader\] run: .* cents/.test(l)));
    });
  } finally {
    STUB.hold = false;
    for (const h of STUB.held) if (!h.aborted && !h.released) try { h.release(); } catch (_) { /* gone */ }
    for (const c of [CO, CO2]) {
      await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [c]).catch(() => {});
      await q('DELETE FROM users WHERE company_code = $1', [c]).catch(() => {});
      await q('DELETE FROM companies WHERE code = $1', [c]).catch(() => {});
    }
    await pool.end();
    fx.cleanup(); fr.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  OUT.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { OUT.error(err && err.stack); OUT.error(`\n${passed} passed, ${failed + 1} failed`); process.exit(1); });
