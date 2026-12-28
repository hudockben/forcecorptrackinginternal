#!/usr/bin/env node
'use strict';
/**
 * The greeting keeps its room under the site plan's office, and the morning
 * card comes folded to one line (mathis.html over mathis.js m30 and
 * mathis-neurons.js n10), in real Chromium, on the real Mathis module
 * handler and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db with test in its name> \
 *      PW_CHROMIUM=/opt/pw-browsers/chromium node scripts/test-mathis-greeting-room-browser.js
 *      (schema applied: auth-schema.sql then neon-schema.sql; skips when
 *       playwright or Chromium is missing). ONLY=<words> runs the sections
 *      whose names hold them. The page as it was before (BASE, below) is read
 *      with git for the phones' comparison: not found is a FAILED check.
 *
 * The owner's screenshot (2026-12-28, a desk browser about 1815 x 892, a
 * level 3 login with several divisions): "What would you like to know?" and
 * the line under it sat ON the site plan's office. The office is laid out in
 * the room between the bar and the greeting's top; the morning card ("This
 * morning", read on its own after the page opens) made the greeting taller,
 * so its top moved up into the office, and nothing laid the plan out again
 * (it watched the prompt, the column and the scope row, never the greeting).
 * And the card's height was a fixed guess (100vh - 640px) that knew nothing
 * of the office, the starting questions or the prompt, so with the card
 * there first the office was squeezed to its smallest, or still met the
 * heading (1280 x 720). The owner's decision after seeing it: "Fold to one
 * line". The card comes as ONE slim line, "This morning · 9 to look at"
 * (the lines this login was served; "nothing waiting" with none; a read
 * that failed said on the line, "· 1 could not be read", never 0) with a
 * small chevron; a tap, a click, Enter or Space opens it to the full card
 * (as of, Refresh, the Ask buttons), which takes only the room left under
 * the office; tapping the line again folds it; every load starts folded.
 *
 * What it holds the page to, at desk sizes 1815x892, 1280x720, 1366x768,
 * 1440x900, 1536x864, 1920x1080, 2560x1440 and 1024x768 and on two phones
 * (390x844 and 412x915, emulated), with a card of 0 (an older server sends
 * none), 3, 8, the real 17, 20 and 40 lines, the card arriving after the
 * plan's first layout and before it, three starting questions and six:
 *   - the card comes folded to one slim line with the right words, a button
 *     with aria-expanded="false" and aria-controls naming the card's body;
 *     the line never meets the office or the prompt;
 *   - opened (by a click, Enter or Space, a tap on a phone) and folded again
 *     (by the other), at every state: aria-expanded follows; opened, it shows
 *     at least three lines (or all it has) and never meets the row by the
 *     prompt or the prompt; where all of it cannot fit under the office the
 *     greeting stands under the office and the column scrolls (said in the
 *     output, with the starting questions reached by scrolling the column);
 *   - the office and its name never come within 24 px of the heading or the
 *     line under it, folded or open;
 *   - no sideways scroll; the plan settles (no new layout for 1 s) within
 *     2 s of the card arriving, opening or folding;
 *   - the focus ring is the app green; Refresh while open keeps it open (and
 *     a Refresh that fails keeps it, open, saying so); opened, then the
 *     window made smaller and larger, it stays open and the room rules hold;
 *     a reload starts folded; New conversation and back keeps it as left;
 *   - a question typed over several lines does not lay the plan out mid-word,
 *     and while it is typed the greeting stays clear of the office as it is
 *     drawn (the plan follows once the typing stops: 0.3 s and 1.8 s after
 *     a six-line question the office is still 24 px clear of the heading);
 *     the greeting's top moves smoothly as the prompt grows or the window is
 *     made shorter (never a jump from centred to the column's foot);
 *   - two taps or clicks at the line's spot (a double tap, a tap meant to
 *     fold it again) open it and fold it again, asking nothing, though the
 *     line moved and a starting question came under the finger; a tap
 *     there 1.5 s later, or a click elsewhere at once, is its own;
 *   - on the phones the plan is laid out for the greeting as it is now (a
 *     fresh layout draws the same), the ring of work areas or the faded
 *     backdrop, and with no card the same look as the page before.
 *
 * Harness: the repository's own pages and the real /api/ai/mathis-module and
 * /api/ai/mathis-library handlers over Postgres (the Neon driver's fetch
 * hook), an invented company and level 3 login holding Turf, Paving, Kiewit
 * Pinetree and Mansio and four office areas, invented jobs, deadlines, board
 * posts and orders (the real briefing has 17 lines for it; other line counts
 * are the real reply cut short or carried on with invented lines). The chat
 * is a scripted stand-in (no model call). Nothing reaches the network.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, process.env.CHROME_EXECUTABLE_PATH, '/opt/pw-browsers/chromium'].find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }

const { Pool } = require('pg');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }
process.env.JWT_SECRET = 'mathis-greeting-room-secret';
process.env.DATABASE_URL = 'postgres://greet:test@ep-greet-test.us-east-2.aws.neon.tech/neondb';
delete process.env.ANTHROPIC_API_KEY;
global.fetch = async url => { throw new Error('no network in this test: ' + url); };

// The page as it was before this change (the live main when the owner sent
// the screenshot), for the phones' comparison.
const BASE = 'b890c322c237d5fc76c73b0402d27765a58751c1';
const baseFiles = new Map();
function baseFile(rel) {
  if (baseFiles.has(rel)) return baseFiles.get(rel);
  let out = null;
  try { out = execFileSync('git', ['-C', ROOT, 'show', `${BASE}:${rel}`], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1048576 }); }
  catch { out = null; }
  baseFiles.set(rel, out);
  return out;
}

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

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

const jwt = require('jsonwebtoken');
const HANDLERS = {
  '/api/ai/mathis-module': require(path.join(ROOT, 'api/ai/mathis-module.js')),
  '/api/ai/mathis-library': require(path.join(ROOT, 'api/ai/mathis-library.js')),
};

// ── The company (invented) ──────────────────────────────────────────────────
const CO = 'GREETRM';
const ROLES = { turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3',
  scheduler: 'level3', purchase_orders: 'level3', trucking: 'level3', safety: 'level3' };
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PREFIX = { turf: 'fct_', paving: 'fct_paving_', kiewit: 'fct_kiewit_', mansio: 'fct_mansio_' };
const LETTER = 'ABCDEFGHIJKLMNOP';
async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  for (const t of ['deadlines', 'company_board', 'purchase_orders']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]);
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]).catch(() => {});
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
let TOKEN = null;
async function setUp() {
  await cleanUp();
  await q('INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3)', [CO, 'Sample Fields Co', Object.keys(ROLES)]);
  const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                       VALUES ('sample.lead', $1, 'x', 'level3', $2, false) RETURNING id`, [CO, JSON.stringify(ROLES)]))[0].id;
  TOKEN = jwt.sign({ userId: Number(id), username: 'sample.lead', name: 'Sample Lead', companyCode: CO, role: 'level3', divisionRoles: ROLES }, process.env.JWT_SECRET);
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  const today = new Date().toISOString().slice(0, 10);
  const inDays = k => new Date(Date.now() + k * 86400000).toISOString().slice(0, 10);
  for (const [di, d] of DIVS.entries()) {
    const ids = [];
    for (let i = 0; i < 4; i++) {
      const jid = `gr${d.slice(0, 2)}${i + 1}`;
      ids.push(jid);
      await blob(`${PREFIX[d]}project_${jid}`, { id: jid, 'project-name': `Sample Field Job ${LETTER[di * 4 + i]}`, 'job-number': `9${di}-00${i + 1}`, status: 'In Progress', bidItems: [] });
    }
    await blob(`${PREFIX[d]}projects_index`, ids);
    for (let i = 0; i < 2; i++) {
      await q('INSERT INTO deadlines (company_code, message, deadline_date, project_name, author_user, division) VALUES ($1,$2,$3,$4,$5,$6)',
        [CO, `Sample submittal ${i + 1}`, inDays(i + 1), `Sample Field Job ${LETTER[di * 4]}`, 'sample.lead', d]);
      await q('INSERT INTO company_board (company_code, message, author_user, author_name, completed, division) VALUES ($1,$2,$3,$4,false,$5)',
        [CO, `Sample board note ${i + 1}`, 'sample.lead', 'Sample Lead', d]);
      await q(`INSERT INTO purchase_orders (id, company_code, project_id, po_num, supplier, material, status, division, date_created)
               VALUES ($1,$2,$3,$4,'Sample Supply','Sample Stone','Open',$5,$6)`, [`grpo-${d}-${i}`, CO, ids[0], `GR-${di}${i}`, d, today]);
    }
  }
}


// ── The morning card at a given length ──────────────────────────────────────
const countLines = b => (b.own && b.own.lines || []).length + (b.sections || []).reduce((n, s) => n + (s.lines || []).length, 0);
// What the card counts as not read: a section's unreadable and too-much
// entries, and the person's own unreadable ones (mathis.js renderBriefing).
const countNotRead = b => (b.own && b.own.unreadable || []).length
  + (b.sections || []).reduce((n, s) => n + (s.unreadable || []).length + (Array.isArray(s.tooMuch) ? s.tooMuch.length : 0), 0);
// The one line the card is folded to, for the briefing the page was sent.
function lineFor(b) {
  if (!b) return null;
  const n = countLines(b), k = countNotRead(b), bits = [];
  if (n) bits.push(n + ' to look at');
  if (k) bits.push(k + ' could not be read');
  if (!bits.length) bits.push('nothing waiting');
  return 'This morning · ' + bits.join(' · ');
}
// The real reply's sections, cut to n lines or carried on with invented ones.
function withLines(real, n) {
  const secs = (real.sections || []).map(s => Object.assign({}, s, { lines: [] }));
  if (!secs.length) secs.push({ division: 'turf', name: 'Turf Management', unreadable: [], tooMuch: [], lines: [] });
  const all = [];
  (real.sections || []).forEach((s, i) => (s.lines || []).forEach(l => all.push([i, l])));
  for (let k = 0; k < n; k++) {
    if (k < all.length) secs[all[k][0]].lines.push(all[k][1]);
    else secs[k % secs.length].lines.push({ key: 'sample' + k, text: `Sample follow-up ${k + 1}: ${k + 2}`, ask: `What is sample follow-up ${k + 1}?` });
  }
  return Object.assign({}, real, { sections: secs.filter(s => s.lines.length), own: { lines: [], unreadable: [] } });
}

// ── The server ──────────────────────────────────────────────────────────────
// lines: null = the real reply as it is; 0 = an older server's answer (no
// `briefing` field: the widget draws no card); n = cut or carried to n.
// fail: the next briefing reads answer 503. served: the briefing last sent.
const st = { lines: null, briefDelay: 0, catalogDelay: 0, briefs: [], realLines: null, posts: 0, fail: false, served: null, edit: null };
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2' };
const readBody = req => new Promise(r => { const ch = []; req.on('data', d => ch.push(d)); req.on('end', () => r(Buffer.concat(ch).toString('utf8'))); req.on('error', () => r('')); });
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  const sendJson = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (p.startsWith('/_vercel/')) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(''); }
  if (p.startsWith('/api/')) {
    const raw = req.method !== 'GET' && req.method !== 'HEAD' ? await readBody(req) : '';
    let body = {}; try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    const query = Object.fromEntries(u.searchParams);
    // The chat: a scripted stand-in, no model.
    if (p === '/api/ai/mathis' && req.method === 'POST') { st.posts++; return sendJson(200, { answer: 'Sample answer: 4 jobs in progress.' }); }
    const h = HANDLERS[p];
    if (!h) {
      if (p.startsWith('/api/data/')) return sendJson(200, p.endsWith('_batch') ? { values: {} } : p.endsWith('_keys') ? { ids: [] } : { value: null, updatedAt: null });
      return sendJson(200, {});
    }
    const isBrief = p === '/api/ai/mathis-module' && query.briefing;
    if (p === '/api/ai/mathis-module' && query.catalog && st.catalogDelay) await sleep(st.catalogDelay);
    if (isBrief && st.fail) {
      st.briefs.push({ at: Date.now(), fresh: query.fresh || null, real: null, failed: true });
      if (st.briefDelay) await sleep(st.briefDelay);
      return sendJson(503, { error: 'Sample outage' });
    }
    let out = null;
    const fake = {
      statusCode: 200, headers: {},
      setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return this.headers[k]; },
      status(c) { this.statusCode = c; return this; },
      json(o) { out = o; return this; },
      end(s) { if (out === null && s) { try { out = JSON.parse(s); } catch { out = s; } } return this; },
      send(s) { return this.end(s); },
    };
    try { await h({ method: req.method, url: req.url, query, body, headers: req.headers }, fake); }
    catch (e) { console.log('    (handler threw)', p, e.message); fake.statusCode = 500; out = { error: 'threw' }; }
    if (isBrief) {
      const real = out && out.briefing;
      if (real) st.realLines = countLines(real);
      st.briefs.push({ at: Date.now(), fresh: query.fresh || null, real: real ? countLines(real) : null });
      if (real && st.lines === 0) out = { threads: [] };
      else if (real && st.lines != null) out = { briefing: withLines(real, st.lines) };
      if (out && out.briefing && st.edit) out = { briefing: st.edit(out.briefing) };
      st.served = out && out.briefing ? out.briefing : null;
      if (st.briefDelay) await sleep(st.briefDelay);
    }
    res.writeHead(fake.statusCode, Object.assign({ 'Content-Type': 'application/json' }, fake.headers));
    return res.end(typeof out === 'string' ? out : JSON.stringify(out == null ? {} : out));
  }
  // /base/<file>: the page as it was at BASE (read with git).
  let rel = decodeURIComponent(p === '/' ? '/mathis.html' : p);
  if (rel.startsWith('/base/')) {
    const b = baseFile(rel.slice(6));
    if (b) { res.writeHead(200, { 'Content-Type': TYPES[path.extname(rel)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); return res.end(b); }
    rel = rel.slice(5);
  }
  const f = path.join(ROOT, rel);
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(fs.readFileSync(f));
});

// ── In the page ─────────────────────────────────────────────────────────────
// Every new layout of the plan (its plan object, or the office's place and
// size), and every card drawn (a new card body), with the page's clock.
const RECORDER = () => {
  const R = window.__gr = { plans: [], cards: [] };
  let last = null, lastSig = '', lastBody = null;
  setInterval(() => {
    let m = null;
    try { m = eval('map'); } catch (e) { m = null; }
    const P = m && m._debug && m._debug.state.plan;
    if (P) {
      const c = P.pos && P.pos.core;
      const sig = c ? [Math.round(c.x), Math.round(c.y), c.bw || 0].join(',') : '-';
      if (P !== last || sig !== lastSig) { R.plans.push({ t: Math.round(performance.now()), sig }); last = P; lastSig = sig; }
    }
    const b = document.querySelector('#mathis-module .mathis-hello .mathis-brief-body');
    if (b && b !== lastBody) { R.cards.push(Math.round(performance.now())); }
    lastBody = b || lastBody;
  }, 25);
};
const MEASURE = () => {
  const rr = r => r ? { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) } : null;
  const ink = el => { if (!el) return null; const g = document.createRange(); g.selectNodeContents(el); return rr(g.getBoundingClientRect()); };
  const box = sel => { const e = document.querySelector(sel); return e && !e.hidden ? rr(e.getBoundingClientRect()) : null; };
  const hello = document.querySelector('#mathis-module .mathis-hello');
  const card = hello && hello.querySelector('.mathis-brief');
  const body = card && card.querySelector('.mathis-brief-body');
  const sum = card && card.querySelector('.mathis-brief-sum');
  let m = null; try { m = eval('map'); } catch (e) { m = null; }
  const S = m && m._debug && m._debug.state, P = S && S.plan, c = P && P.pos && P.pos.core;
  let office = null;
  if (c && c.bw) {
    // The yard (mathis-neurons.js coreBox) and its button's target round it.
    const w = Math.round(c.bw / 2) * 2, h = Math.round(c.bw * 0.6 / 2) * 2, s = w / 2, hitH = Math.round(s * 1.42);
    const cx = Math.round(c.x), cy = Math.round(c.y);
    office = { l: cx - s, r: cx + s, t: Math.min(cy - h / 2, cy - hitH / 2), b: Math.max(cy + h / 2, cy + hitH / 2), bw: c.bw };
    const ne = S.core && S.core.nameEl, el = S.core && S.core.el;
    if (ne && el && !el.hidden) { const nr = ne.getBoundingClientRect(); if (nr.width) { office.name = rr(nr); office.b = Math.max(office.b, nr.bottom); } }
  }
  const log = document.getElementById('mathis-log');
  const lr = log && log.getBoundingClientRect();
  // Lines seen whole: inside the card's body and inside the column.
  let visible = 0;
  if (body && getComputedStyle(body).display !== 'none') {
    const br = body.getBoundingClientRect();
    body.querySelectorAll('li').forEach(li => {
      const r = li.getBoundingClientRect();
      if (r.top >= Math.max(br.top, lr.top) - 1 && r.bottom <= Math.min(br.bottom, lr.bottom) + 1) visible++;
    });
  }
  const sugs = hello ? [...hello.querySelectorAll('.mathis-sug')] : [];
  return {
    w: innerWidth, h: innerHeight, mode: P && P.mode, compact: Boolean(P && P.compact),
    look: document.body.classList.contains('mn-has-ring') ? 'ring' : document.body.classList.contains('mn-backdrop') ? 'backdrop' : 'desk',
    office, heading: ink(hello && hello.querySelector('h2')), sub: ink(hello && hello.querySelector('p')),
    hello: rr(hello && hello.getBoundingClientRect()),
    card: card ? rr(card.getBoundingClientRect()) : null, shut: Boolean(card && card.classList.contains('shut')),
    failedCard: Boolean(card && card.classList.contains('mathis-brief-failed')),
    head: card ? rr(card.querySelector('.mathis-brief-head').getBoundingClientRect()) : null,
    words: sum ? sum.innerText.replace(/\s+/g, ' ').trim() : null,
    sumH: sum ? Math.round(sum.getBoundingClientRect().height) : 0,
    chev: card && card.querySelector('.mathis-brief-chev') ? rr(card.querySelector('.mathis-brief-chev').getBoundingClientRect()) : null,
    expanded: sum ? sum.getAttribute('aria-expanded') : null,
    controlsOk: Boolean(sum && body && body.id && sum.getAttribute('aria-controls') === body.id && document.getElementById(body.id) === body),
    bodyShown: Boolean(body && getComputedStyle(body).display !== 'none'),
    note: card && card.querySelector('.mathis-brief-note') ? card.querySelector('.mathis-brief-note').innerText : '',
    refresh: Boolean(card && card.querySelector('.mathis-brief-link') && card.querySelector('.mathis-brief-link').offsetParent),
    asks: card ? [...card.querySelectorAll('.mathis-brief-ask')].filter(a => a.offsetParent).length : 0,
    lines: card ? card.querySelectorAll('.mathis-brief-sec li').length : 0, visible,
    bodyH: body ? body.clientHeight : 0,
    starters: sugs.length, lastSug: sugs.length ? rr(sugs[sugs.length - 1].getBoundingClientRect()) : null,
    scope: box('#mathis-focus'), foot: box('#mathis-module .mathis-foot'), prompt: box('#mathis-input'),
    log: rr(lr), hscroll: document.documentElement.scrollWidth > innerWidth + 0.5 || (log && log.scrollWidth > log.clientWidth + 0.5),
    logScrolls: log ? log.scrollHeight > log.clientHeight + 1 : false,
    plans: window.__gr.plans.slice(), cards: window.__gr.cards.slice(), now: Math.round(performance.now()),
  };
};

let browser, BASE_URL;
const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
async function section(name, fn) {
  if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
  console.log('\n══════════ ' + name + ' ══════════');
  try { await fn(); } catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 5).join(' | ')); }
}
// What the run says without a check: where the opened card cannot all fit
// under the office (the greeting stands under it and the column scrolls).
const note = s => console.log('  · ' + s);
const SIX = ['Which jobs are in progress?', 'Which POs are open?', 'Which jobs are over budget?',
  'What deadlines are due this week?', 'Who is booked today?', 'Which board posts are not done?'];
const SUM = '#mathis-module .mathis-hello .mathis-brief-sum';
const HOW = { click: 'a click', enter: 'Enter', space: 'Space', tap: 'a tap' };
// SHOTS=<folder> saves a picture of some states (for a person to look at).
const shot = async (p, name) => { if (process.env.SHOTS) await p.screenshot({ path: path.join(process.env.SHOTS, name + '.png') }).catch(() => {}); };

async function newPage(vp, phone) {
  const ctx = await browser.newContext(Object.assign({ viewport: { width: vp[0], height: vp[1] }, deviceScaleFactor: 1 }, phone ? { isMobile: true, hasTouch: true } : {}));
  await ctx.addInitScript(t => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify({ username: 'sample.lead' }));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
  }, TOKEN);
  await ctx.addInitScript(RECORDER);
  const p = await ctx.newPage();
  p.setDefaultTimeout(15000);
  p.errors = [];
  p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
  p.ctx = ctx;
  return p;
}
const firstPlan = p => p.waitForFunction(() => window.__gr && window.__gr.plans.length > 0, null, { timeout: 15000 });
// Until the plan has had no new layout for 1 s, and 1.5 s at least after t.
const settle = (p, t) => p.waitForFunction(a => {
  const P = window.__gr.plans, n = performance.now(), last = P.length ? P[P.length - 1].t : 0;
  return n >= a + 1500 && n - last >= 1000;
}, t, { polling: 100, timeout: 10000 }).catch(() => {});
// Opens the page in the given state and waits until the plan has settled
// after the card (or after its first layout, whichever came later).
async function open(vp, o) {
  st.lines = o.lines; st.briefDelay = o.order === 'late' ? 1500 : 0; st.catalogDelay = o.order === 'early' ? 1200 : 0;
  st.fail = false; st.edit = o.edit || null; st.served = null;
  const p = await newPage(vp, o.phone);
  await p.goto(BASE_URL + (o.base ? '/base/mathis.html' : '/mathis.html'));
  await firstPlan(p);
  if (o.starters === 6) await p.evaluate(qs => window.Mathis.suggest(qs), SIX);
  if (o.lines !== 0) await p.waitForFunction(() => window.__gr.cards.length > 0, null, { timeout: 15000 });
  else await p.waitForTimeout(st.briefDelay + 300);
  const anchor = await p.evaluate(() => Math.max(window.__gr.plans[0].t, window.__gr.cards[0] || 0));
  await settle(p, anchor);
  o.words = lineFor(st.served);
  return { p, anchor };
}
// The card's line opened or folded: a click, Enter or Space on it (focused
// first, as a keyboard reaches it), or a tap on a phone.
async function act(p, how) {
  const t = await p.evaluate(() => performance.now());
  if (how === 'click') await p.click(SUM);
  else if (how === 'tap') await p.tap(SUM);
  else { await p.focus(SUM); await p.keyboard.press(how === 'enter' ? 'Enter' : 'Space'); }
  await settle(p, t);
  return t;
}
// The column scrolled to its foot: the last starting question shows whole.
const reachable = p => p.evaluate(() => {
  const log = document.getElementById('mathis-log'), keep = log.scrollTop;
  log.scrollTop = log.scrollHeight;
  const s = [...document.querySelectorAll('#mathis-module .mathis-hello .mathis-sug')].pop();
  const r = s && s.getBoundingClientRect(), l = log.getBoundingClientRect();
  const seen = !s || (r.top >= l.top - 1 && r.bottom <= l.bottom + 1);
  log.scrollTop = keep;
  return seen;
});

// The checks every state is held to. what: a label; m: MEASURE; anchor: the
// time of the card, the click or the key; o: the state (o.words: the line
// the card should fold to).
function hold(what, m, anchor, o) {
  const gap = m.office && m.heading ? Math.min(m.heading.t, m.sub ? m.sub.t : 1e9) - m.office.b : null;
  if (!o.phone) {
    ok(`${what}: the office and its name stay 24 px clear of the heading and the line under it`,
      m.mode === 'home' && m.office && gap >= 24, { gap, office: m.office, heading: m.heading, sub: m.sub, mode: m.mode });
  }
  if (o.lines === 0) ok(`${what}: no card (the server sent none, as an older one does)`, !m.card, m.card);
  if (m.card && !m.failedCard) {
    const floor = Math.min(m.scope ? m.scope.t : 1e9, m.foot ? m.foot.t : 1e9, m.prompt ? m.prompt.t : 1e9);
    if (m.shut) {
      ok(`${what}: folded to one slim line, "${m.words}"`,
        m.words === o.words && m.sumH > 0 && m.sumH <= 26 && m.card.h <= 42 && !m.bodyShown && !m.refresh && m.asks === 0,
        { words: m.words, want: o.words, sumH: m.sumH, card: m.card, bodyShown: m.bodyShown, refresh: m.refresh, asks: m.asks });
      ok(`${what}:   a button with aria-expanded="false" and aria-controls naming the card's body`, m.expanded === 'false' && m.controlsOk,
        { expanded: m.expanded, controlsOk: m.controlsOk });
      ok(`${what}:   its chevron shows, inside the line`, m.chev && m.chev.w > 0 && m.chev.l >= m.card.l && m.chev.r <= m.card.r && m.chev.t >= m.card.t && m.chev.b <= m.card.b,
        { chev: m.chev, card: m.card });
      ok(`${what}:   the line never meets the office or the prompt`,
        (o.phone || !m.office || m.card.t >= m.office.b) && m.card.b <= floor && (!m.log || m.card.b <= m.log.b),
        { card: m.card, office: m.office, scope: m.scope, foot: m.foot, log: m.log });
    } else {
      const clipB = m.log ? Math.min(m.card.b, m.log.b) : m.card.b;
      ok(`${what}: open (aria-expanded="true"), the whole card: as of, Refresh, the Ask buttons`,
        m.bodyShown && m.expanded === 'true' && m.controlsOk && /as of/.test(m.words || '') && m.refresh && m.asks > 0,
        { bodyShown: m.bodyShown, expanded: m.expanded, controlsOk: m.controlsOk, words: m.words, refresh: m.refresh, asks: m.asks });
      ok(`${what}:   it never meets the row by the prompt or the prompt`, clipB <= floor, { card: m.card, log: m.log, scope: m.scope, foot: m.foot });
      ok(`${what}:   it shows at least three lines (or all it has)`, m.visible >= Math.min(3, m.lines),
        { visible: m.visible, lines: m.lines, bodyH: m.bodyH, logScrolls: m.logScrolls });
      if (!o.phone && m.logScrolls) note(`${what}: not all of it fits under the office here, so the greeting stands under the office and the column scrolls`);
    }
  }
  ok(`${what}: no sideways scroll`, !m.hscroll);
  const after = m.plans.filter(x => x.t > anchor);
  const last = m.plans.length ? m.plans[m.plans.length - 1].t : 0;
  ok(`${what}: the plan settles (no new layout for 1 s) within 2 s`, last <= anchor + 2000 && m.now - last >= 1000,
    { anchor, last, now: m.now, after: after.map(x => x.t - anchor + ':' + x.sig) });
  return gap;
}

(async () => {
  await setUp();
  BASE_URL = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ headless: true, executablePath: CHROME });

  await section('the page and its sources', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'mathis.html'), 'utf8');
    ok('the page loads the site plan as n10 (it watches the greeting and says what room its office needs)',
      html.includes('<script src="mathis-neurons.js?v=n10" async id="mathis-neurons"></script>'));
    ok('  and the widget as m31 (it keeps m30\'s card folded to one line)', html.includes('<script src="mathis.js?v=m31" defer></script>'));
    ok('  the card\'s height is the page\'s measure on a desk, the old guess only where there is none',
      /\.mathis-hello \.mathis-brief-body \{ max-height: var\(--mathis-brief-room, max\(120px, calc\(100vh - 640px\)\)\);/.test(html));
    const room = html.slice(html.indexOf('const greetRoom = '), html.indexOf('return { start, soon, now };'));
    ok('  the page never folds or opens the card itself (the person does)', room.length > 1000 && !/\.click\(\)|classList\.(add|remove|toggle)\('shut'/.test(room));
    const map = fs.readFileSync(path.join(ROOT, 'mathis-neurons.js'), 'utf8');
    ok('  the map watches the greeting and offers officeRoom()', /function watchHello\(\)/.test(map) && /officeRoom: function \(\)/.test(map));
    const widget = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
    ok('  the widget draws the page\'s card with `line`, folded unless opened in this page load',
      /line: true,\s+open: consoleBrief\.open,/.test(widget) && /var consoleBrief = \{ body: null, pending: null, gone: false, open: false \};/.test(widget));
    const r = await new Promise(res => http.get(BASE_URL + '/api/ai/mathis-module?briefing=1', { headers: { Authorization: 'Bearer ' + TOKEN } },
      x => { let s = ''; x.on('data', d => s += d); x.on('end', () => res(JSON.parse(s))); }));
    ok('the real morning list for this login has 15 to 25 lines', r.briefing && countLines(r.briefing) >= 15 && countLines(r.briefing) <= 25,
      r.briefing ? countLines(r.briefing) : r);
  });

  // ── 1. Every desk: it comes folded; opened and folded again ──────────────
  // Each state is opened one way and folded the other: a click then Space,
  // or Enter then a click, in turn.
  const DESKS = [[1815, 892], [1280, 720], [1366, 768], [1440, 900], [1536, 864], [1920, 1080], [2560, 1440], [1024, 768]];
  const STATES = [[null, 'late'], [null, 'early'], [0, 'late'], [3, 'late'], [8, 'late'], [20, 'late'], [40, 'late'], [40, 'early'], [40, 'late', 6]];
  for (const vp of DESKS) {
    await section(`desk ${vp[0]}x${vp[1]}`, async () => {
      let turn = 0;
      for (const [lines, order, starters] of STATES) {
        const o = { lines, order, starters };
        const { p, anchor } = await open(vp, o);
        const what = `${vp[0]}x${vp[1]}, ${lines == null ? 'the real ' + (st.realLines || '?') : lines} lines${starters ? ', six starting questions' : ''}, card ${order}`;
        const m0 = await p.evaluate(MEASURE);
        if (starters) ok(`${what}: all six starting questions are there`, m0.starters === 6, m0.starters);
        hold(what, m0, anchor, o);
        const pic = `${vp[0]}x${vp[1]}-${lines == null ? 'real' : lines}${starters ? '-six' : ''}-${order}`;
        await shot(p, pic + '-folded');
        if (m0.card) {
          ok(`${what}: it comes folded`, m0.shut, { shut: m0.shut });
          const [on, off] = turn++ % 2 ? ['enter', 'click'] : ['click', 'space'];
          const t1 = await act(p, on);
          const m1 = await p.evaluate(MEASURE);
          await shot(p, pic + '-open');
          ok(`${what}: ${HOW[on]} opened it`, !m1.shut && m1.expanded === 'true', { shut: m1.shut, expanded: m1.expanded });
          hold(`${what}, opened by ${HOW[on]}`, m1, t1, o);
          if (m1.logScrolls) ok(`${what}, opened:   the starting questions are reached by scrolling the column`, await reachable(p));
          if (lines === 20) ok(`${what}, opened: the office is drawn at a readable size (64 px or more)`, m1.office && m1.office.bw >= 64, m1.office);
          const t2 = await act(p, off);
          const m2 = await p.evaluate(MEASURE);
          ok(`${what}: ${HOW[off]} folded it again`, m2.shut && m2.expanded === 'false', { shut: m2.shut, expanded: m2.expanded });
          hold(`${what}, folded again by ${HOW[off]}`, m2, t2, o);
          ok(`${what}, folded again: the greeting is back where it came`, m2.hello && m0.hello && Math.abs(m2.hello.t - m0.hello.t) <= 2,
            { now: m2.hello, came: m0.hello });
        }
        ok(`${what}: no page errors`, !p.errors.length, p.errors);
        await p.ctx.close();
      }
    });
  }

  // ── 2. The keyboard, and the focus ring in the app green ────────────────
  await section('the keyboard and the focus ring', async () => {
    const o = { lines: null, order: 'late' };
    const { p } = await open([1815, 892], o);
    // Reached by the keyboard: from the line back one stop and on again.
    await p.focus(SUM);
    await p.keyboard.press('Shift+Tab');
    await p.keyboard.press('Tab');
    const ring = await p.evaluate(s => {
      const b = document.querySelector(s), cs = getComputedStyle(b);
      return { focused: document.activeElement === b, visible: b.matches(':focus-visible'), color: cs.outlineColor, style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
    }, SUM);
    await shot(p, 'keyboard-focus');
    ok('Tab reaches the line, and its focus ring is the app green (#15803d), 2 px', ring.focused && ring.visible && ring.color === 'rgb(21, 128, 61)' && ring.style === 'solid' && ring.width >= 2, ring);
    const nextIs = () => p.evaluate(() => { const a = document.activeElement; return a ? (a.className || a.tagName) : ''; });
    await p.keyboard.press('Tab');
    ok('  folded, Tab goes on past the card to the first starting question', /mathis-sug/.test(await nextIs()), await nextIs());
    await p.keyboard.press('Shift+Tab');
    const t = await p.evaluate(() => performance.now());
    await p.keyboard.press('Enter');
    await settle(p, t);
    let m = await p.evaluate(MEASURE);
    ok('Enter opens it, the focus kept on its line', !m.shut && m.expanded === 'true' && await p.evaluate(s => document.activeElement === document.querySelector(s), SUM), { shut: m.shut, expanded: m.expanded });
    await p.keyboard.press('Tab');
    ok('  opened, Tab goes on into the card (Refresh)', /mathis-brief-link/.test(await nextIs()), await nextIs());
    await p.keyboard.press('Tab');
    ok('  and on to its first Ask button', /mathis-brief-ask/.test(await nextIs()), await nextIs());
    const v0 = await p.evaluate(() => document.getElementById('mathis-input').value);
    await p.keyboard.press('Enter');
    const v1 = await p.evaluate(() => document.getElementById('mathis-input').value);
    ok('  Ask by the keyboard fills the prompt and sends nothing', v1 && v1 !== v0 && st.posts === 0, { v1, posts: st.posts });
    await p.evaluate(() => { const i = document.getElementById('mathis-input'); i.value = ''; i.dispatchEvent(new Event('input')); i.blur(); });
    await p.focus(SUM);
    const t2 = await p.evaluate(() => performance.now());
    await p.keyboard.press('Space');
    await settle(p, t2);
    m = await p.evaluate(MEASURE);
    hold('Space folds it again', m, t2, o);
    ok('no page errors', !p.errors.length, p.errors);
    await p.ctx.close();
  });

  // ── 3. What the line says ───────────────────────────────────────────────
  // A read that failed is said on the line, never "0 to look at"; with
  // nothing at all it says so.
  await section('what the line says', async () => {
    const cases = [
      ['two sections with a read that failed', b => Object.assign({}, b, { sections: b.sections.map((s, i) => i === 0 ? Object.assign({}, s, { unreadable: ['sample deadlines'] }) : s) }), /^This morning · \d+ to look at · 1 could not be read$/],
      ['nothing but a read that failed', b => Object.assign({}, b, { sections: [{ division: 'turf', name: 'Turf Management', lines: [], unreadable: ['sample deadlines', 'sample board'], tooMuch: [] }], own: { lines: [], unreadable: [] } }), /^This morning · 2 could not be read$/],
      ['nothing waiting', b => Object.assign({}, b, { sections: [], own: { lines: [], unreadable: [] }, empty: true }), /^This morning · nothing waiting$/],
    ];
    for (const [label, edit, want] of cases) {
      const o = { lines: 8, order: 'late', edit };
      const { p, anchor } = await open([1815, 892], o);
      const m = await p.evaluate(MEASURE);
      ok(`${label}: "${m.words}"`, m.shut && want.test(m.words || '') && m.words === o.words, { words: m.words, want: o.words });
      hold(label, m, anchor, o);
      await act(p, 'click');
      const m1 = await p.evaluate(MEASURE);
      const text = await p.evaluate(() => document.querySelector('#mathis-module .mathis-brief-body').innerText);
      ok(`${label}: opened, the card says it in full`, !m1.shut && (/failed/.test(label) ? /Could not be read just now: sample deadlines/.test(text) : /Nothing waiting on you this morning\./.test(text)), text.replace(/\s+/g, ' ').slice(0, 300));
      ok(`${label}: no page errors`, !p.errors.length, p.errors);
      await p.ctx.close();
    }
    // On a phone the longest line stays one line: its words cut short (…)
    // before the chevron is pushed out.
    const long = b => Object.assign({}, b, { sections: b.sections.map(s => Object.assign({}, s, { unreadable: ['sample deadlines', 'sample board posts', 'sample orders'] })) });
    for (const vp of [[390, 844], [320, 640]]) {
      const o = { lines: 40, order: 'late', phone: true, edit: long };
      const { p, anchor } = await open(vp, o);
      const m = await p.evaluate(MEASURE);
      const cut = await p.evaluate(() => { const w = document.querySelector('#mathis-module .mathis-brief-words'); return w ? { cut: w.scrollWidth > w.clientWidth, ellipsis: getComputedStyle(w).textOverflow } : null; });
      hold(`${vp[0]}x${vp[1]}, "${o.words}"`, m, anchor, o);
      await shot(p, `line-${vp[0]}x${vp[1]}`);
      note(`${vp[0]}x${vp[1]}: the words ${cut && cut.cut ? 'are cut short (…) to keep one line' : 'fit on the line whole'}`);
      ok(`${vp[0]}x${vp[1]}: the line ends in an ellipsis where it is cut`, cut && cut.ellipsis === 'ellipsis', cut);
      ok(`${vp[0]}x${vp[1]}: no page errors`, !p.errors.length, p.errors);
      await p.ctx.close();
    }
  });

  // ── 4. Refresh while open; a Refresh that fails; a reload ───────────────
  for (const vp of [[1815, 892], [1366, 768], [1280, 720]]) {
    await section(`Refresh while open, then a reload, ${vp[0]}x${vp[1]}`, async () => {
      const o = { lines: 3, order: 'late' };
      const { p } = await open(vp, o);
      const t0 = await act(p, 'click');
      hold(`${vp[0]}x${vp[1]}, three lines, opened`, await p.evaluate(MEASURE), t0, o);
      st.lines = 40; st.briefDelay = 1200;
      const n = (await p.evaluate(() => window.__gr.cards.length));
      await p.click('#mathis-module .mathis-brief-link');
      await p.waitForFunction(k => window.__gr.cards.length > k, n, { timeout: 15000 });
      const t = await p.evaluate(() => window.__gr.cards[window.__gr.cards.length - 1]);
      await settle(p, t);
      o.words = lineFor(st.served);
      let m = await p.evaluate(MEASURE);
      ok(`${vp[0]}x${vp[1]}: Refresh read afresh and drew forty lines, still open`, m.lines === 40 && !m.shut && st.briefs.some(b => b.fresh === '1'), { lines: m.lines, shut: m.shut });
      hold(`${vp[0]}x${vp[1]}, refreshed to forty lines`, m, t, o);
      // A Refresh that fails keeps the card, open, and says so.
      st.fail = true; st.briefDelay = 600;
      const n2 = (await p.evaluate(() => window.__gr.cards.length));
      await p.click('#mathis-module .mathis-brief-link');
      await p.waitForFunction(k => window.__gr.cards.length > k, n2, { timeout: 15000 });
      const t3 = await p.evaluate(() => window.__gr.cards[window.__gr.cards.length - 1]);
      await settle(p, t3);
      m = await p.evaluate(MEASURE);
      ok(`${vp[0]}x${vp[1]}: a Refresh that fails keeps the card, open, saying "Could not refresh just now"`, m.lines === 40 && !m.shut && /Could not refresh just now/.test(m.note), { lines: m.lines, shut: m.shut, note: m.note });
      hold(`${vp[0]}x${vp[1]}, a Refresh that failed`, m, t3, o);
      const t4 = await act(p, 'click');
      m = await p.evaluate(MEASURE);
      hold(`${vp[0]}x${vp[1]}, folded after it`, m, t4, o);
      ok(`${vp[0]}x${vp[1]}:   folded, the line does not carry the notice`, m.shut && !/Could not refresh/.test(m.words || ''), m.words);
      // Opened again, then the page reloaded: it comes folded.
      st.fail = false; st.briefDelay = 900;
      await act(p, 'click');
      ok(`${vp[0]}x${vp[1]}: opened again before the reload`, !(await p.evaluate(MEASURE)).shut);
      await p.reload();
      await firstPlan(p);
      await p.waitForFunction(() => window.__gr.cards.length > 0, null, { timeout: 15000 });
      const t5 = await p.evaluate(() => Math.max(window.__gr.plans[0].t, window.__gr.cards[0] || 0));
      await settle(p, t5);
      o.words = lineFor(st.served);
      m = await p.evaluate(MEASURE);
      ok(`${vp[0]}x${vp[1]}: a reload starts folded (the opened state is not remembered)`, m.shut && m.expanded === 'false', { shut: m.shut });
      hold(`${vp[0]}x${vp[1]}, reloaded`, m, t5, o);
      ok('no page errors', !p.errors.length, p.errors);
      await p.ctx.close();
    });
  }

  // ── 5. Opened, then the window made smaller and larger ───────────────────
  await section('opened, then the window changes size', async () => {
    const o = { lines: 40, order: 'late', starters: 6 };
    const { p } = await open([1920, 1080], o);
    let t = await act(p, 'click');
    hold('1920x1080, forty lines, six starting questions, opened', await p.evaluate(MEASURE), t, o);
    for (const vp of [[1100, 600], [1815, 892], [1024, 768]]) {
      t = await p.evaluate(() => performance.now());
      await p.setViewportSize({ width: vp[0], height: vp[1] });
      await settle(p, t);
      const m = await p.evaluate(MEASURE);
      ok(`  made ${vp[0]}x${vp[1]}: it stays open (never folded for want of room)`, !m.shut, { shut: m.shut });
      hold(`  made ${vp[0]}x${vp[1]}`, m, t, o);
      if (m.logScrolls) ok(`  made ${vp[0]}x${vp[1]}:   the starting questions are reached by scrolling the column`, await reachable(p));
    }
    t = await act(p, 'click');
    hold('  folded at 1024x768', await p.evaluate(MEASURE), t, o);
    for (const vp of [[1920, 1080], [1280, 720]]) {
      t = await p.evaluate(() => performance.now());
      await p.setViewportSize({ width: vp[0], height: vp[1] });
      await settle(p, t);
      const m = await p.evaluate(MEASURE);
      ok(`  made ${vp[0]}x${vp[1]}: folded, it stays folded (never opened by itself)`, m.shut, { shut: m.shut });
      hold(`  made ${vp[0]}x${vp[1]}, folded`, m, t, o);
    }
    ok('no page errors', !p.errors.length, p.errors);
    await p.ctx.close();
  });

  // ── 6. New conversation, then back to the empty console ──────────────────
  for (const vp of [[1815, 892], [1280, 720], [1440, 900]]) {
    await section(`a conversation, then New, ${vp[0]}x${vp[1]}`, async () => {
      const o = { lines: 20, order: 'late' };
      const { p } = await open(vp, o);
      await act(p, 'click');
      await p.fill('#mathis-input', 'How many jobs are in progress?');
      await p.click('#mathis-send');
      await p.waitForFunction(() => document.querySelectorAll('#mathis-log .mathis-msg.it').length > 0 && !document.querySelector('#mathis-module .mathis-hello'), null, { timeout: 15000 });
      await p.waitForTimeout(1200);
      ok(`${vp[0]}x${vp[1]}: the question was answered (a scripted stand-in) and the plan is in a conversation`, await p.evaluate(() => map.mode() === 'talk'));
      const reads = st.briefs.length;
      await p.click('#newThread');
      await p.waitForFunction(() => document.querySelector('#mathis-module .mathis-hello .mathis-brief-body'), null, { timeout: 15000 });
      const t = await p.evaluate(() => performance.now());
      await settle(p, t);
      let m = await p.evaluate(MEASURE);
      ok(`${vp[0]}x${vp[1]}: back on the empty console, the card is there again as it was left (open), not read again`, m.lines === 20 && !m.shut && st.briefs.length === reads, { lines: m.lines, shut: m.shut, reads: st.briefs.length - reads });
      hold(`${vp[0]}x${vp[1]}, after New`, m, t, o);
      // The new greeting is watched: Refresh after New still lays the plan out.
      st.lines = 40; st.briefDelay = 800;
      const n = m.cards.length;
      await p.click('#mathis-module .mathis-brief-link');
      await p.waitForFunction(k => window.__gr.cards.length > k, n, { timeout: 15000 });
      const t2 = await p.evaluate(() => window.__gr.cards[window.__gr.cards.length - 1]);
      await settle(p, t2);
      o.words = lineFor(st.served);
      hold(`${vp[0]}x${vp[1]}, after New, refreshed to forty lines`, await p.evaluate(MEASURE), t2, o);
      const t3 = await act(p, 'click');
      m = await p.evaluate(MEASURE);
      hold(`${vp[0]}x${vp[1]}, after New, folded`, m, t3, o);
      ok('no page errors', !p.errors.length, p.errors);
      await p.ctx.close();
    });
  }

  // ── 7. A question typed over several lines: the prompt grows, the card's
  // room shrinks, and the plan waits for the typing to stop ─────────────────
  // (the card opened first, but at 1366x768 where it stays folded; 1815x892
  // with no card and 1920x1060 with three lines: the greeting is centred
  // until the prompt grows, then held just under the office.)
  for (const [vp, lines, opened] of [[[1815, 892], 0, false], [[1815, 892], 3, true], [[1815, 892], 40, true], [[1366, 768], 8, false], [[1920, 1060], 3, true]]) {
    await section(`typing a long question, ${vp[0]}x${vp[1]}, ${lines} lines${opened ? ', opened' : ''}`, async () => {
      const o = { lines, order: 'late' };
      const { p } = await open(vp, o);
      if (opened) await act(p, 'click');
      const before = await p.evaluate(MEASURE);
      await p.click('#mathis-input');
      const t0 = await p.evaluate(() => performance.now());
      for (let i = 0; i < 5; i++) {
        await p.keyboard.type('Which sample jobs need a daily', { delay: 25 });
        await p.keyboard.press('Shift+Enter');
      }
      const t1 = await p.evaluate(() => performance.now());
      const grown = await p.evaluate(MEASURE);
      ok(`${vp[0]}x${vp[1]}: the prompt grew with the lines typed`, grown.prompt.h > before.prompt.h + 30, { before: before.prompt, now: grown.prompt });
      await p.waitForFunction(a => performance.now() >= a + 2500 + 3000, t1, { polling: 100, timeout: 15000 });
      const m = await p.evaluate(MEASURE);
      const during = m.plans.filter(x => x.t > t0 && x.t < t1 + 2300);
      ok(`${vp[0]}x${vp[1]}: no new layout of the plan while the question is typed`, !during.length, during.map(x => Math.round(x.t - t0) + ':' + x.sig));
      hold(`${vp[0]}x${vp[1]}, a five-line question in the prompt`, m, t1 + 2500, o);
      ok('no page errors', !p.errors.length, p.errors);
      await p.ctx.close();
    });
  }

  // ── 7b. While a long question is typed the plan waits, so the greeting
  // stays clear of the office as it is drawn ─────────────────────────────
  // (review F1: the greeting moved up at once as the prompt grew, the office
  // stayed at its earlier size until the typing stopped, and the heading sat
  // under its name for the length of the typing: -24 px at 1440x760.)
  // Measured 0.3 s and 1.8 s after the last key, inside the typing hold, and
  // again once the plan has laid itself out round the taller prompt.
  for (const [vp, lines, opened] of [[[1440, 760], null, false], [[1815, 800], null, false], [[1815, 800], null, true], [[2560, 820], 40, true], [[1280, 650], 0, false]]) {
    await section(`typing six lines, the office as drawn, ${vp[0]}x${vp[1]}, ${lines == null ? 'the real' : lines} lines${opened ? ', opened' : ''}`, async () => {
      const o = { lines, order: 'late' };
      const { p } = await open(vp, o);
      if (opened) await act(p, 'click');
      const what = `${vp[0]}x${vp[1]}, ${lines == null ? 'the real ' + (st.realLines || '?') : lines} lines${opened ? ', opened' : lines === 0 ? '' : ', folded'}`;
      await p.click('#mathis-input');
      const t0 = await p.evaluate(() => performance.now());
      for (let i = 0; i < 6; i++) {
        await p.keyboard.type('Which sample jobs need a daily entry', { delay: 6 });
        await p.keyboard.press('Shift+Enter');
      }
      const t1 = await p.evaluate(() => performance.now());
      const gapOf = x => x.office && x.heading ? Math.min(x.heading.t, x.sub ? x.sub.t : 1e9) - x.office.b : null;
      for (const at of [300, 1800]) {
        await p.waitForFunction(a => performance.now() >= a, t1 + at, { polling: 50, timeout: 10000 });
        const m = await p.evaluate(MEASURE);
        const floor = Math.min(m.scope ? m.scope.t : 1e9, m.foot ? m.foot.t : 1e9, m.prompt ? m.prompt.t : 1e9);
        ok(`${what}, ${at / 1000} s after the last key: the office as drawn stays 24 px clear of the heading and the line under it`,
          m.mode === 'home' && gapOf(m) >= 24, { gap: gapOf(m), office: m.office, heading: m.heading, hello: m.hello });
        if (m.card) ok(`${what}, ${at / 1000} s after the last key:   the card never meets the prompt`, Math.min(m.card.b, m.log.b) <= floor, { card: m.card, log: m.log, floor });
      }
      await p.waitForFunction(a => performance.now() >= a + 2500 + 3000, t1, { polling: 100, timeout: 15000 });
      const m = await p.evaluate(MEASURE);
      const during = m.plans.filter(x => x.t > t0 && x.t < t1 + 2300);
      ok(`${what}: no new layout of the plan while the question is typed`, !during.length, during.map(x => Math.round(x.t - t0) + ':' + x.sig));
      hold(`${what}, once the typing has stopped`, m, t1 + 2500, o);
      // Not left where it was held: once the typing stops the office gives
      // way and the greeting comes up over the taller prompt; the column
      // scrolls only with the office at its smallest (64 px), when even
      // that leaves too little room (1280x650 with six lines typed).
      ok(`${what}, once the typing has stopped: the greeting comes up to where it belongs (the column scrolls only with the office at its smallest)`,
        !m.logScrolls || (m.office && m.office.bw <= 64), { logScrolls: m.logScrolls, hello: m.hello, log: m.log, office: m.office });
      if (m.logScrolls) note(`${what}: with six lines typed even the smallest office leaves too little room, so the column scrolls`);
      ok('no page errors', !p.errors.length, p.errors);
      await p.ctx.close();
    });
  }

  // ── 7c. The greeting moves smoothly ──────────────────────────────────────
  // (review F3: it went from centred straight to the column's foot, 157 to
  // 171 px lower, when the prompt reached its third line at the owner's own
  // window size, and when a window 1815 wide was made 845 px tall.)
  for (const vp of [[1815, 892], [1600, 900]]) {
    await section(`the greeting moves smoothly as the prompt grows, ${vp[0]}x${vp[1]}`, async () => {
      const o = { lines: null, order: 'late' };
      const { p } = await open(vp, o);
      const tops = [(await p.evaluate(MEASURE)).hello.t];
      await p.click('#mathis-input');
      for (let i = 0; i < 6; i++) {
        await p.keyboard.type('Which sample jobs need a daily entry', { delay: 4 });
        await p.keyboard.press('Shift+Enter');
        await p.waitForTimeout(250);
        const m = await p.evaluate(MEASURE);
        tops.push(m.hello.t);
        const gap = m.office && m.heading ? Math.min(m.heading.t, m.sub.t) - m.office.b : null;
        if (gap == null || gap < 24) ok(`${vp[0]}x${vp[1]}, the prompt at line ${i + 2}: the office stays clear`, false, { gap });
      }
      const steps = tops.slice(1).map((t, i) => Math.abs(t - tops[i]));
      ok(`${vp[0]}x${vp[1]}: the greeting's top moves 30 px at the most per line of the prompt (${tops.join(', ')})`, Math.max(...steps) <= 30, tops);
      ok('no page errors', !p.errors.length, p.errors);
      await p.ctx.close();
    });
  }
  await section('the greeting moves smoothly as the window is made shorter, 1815 wide', async () => {
    const o = { lines: null, order: 'late' };
    const { p } = await open([1815, 892], o);
    const seen = [];
    for (const hh of [870, 860, 855, 850, 848, 845, 840, 830, 800]) {
      const t = await p.evaluate(() => performance.now());
      await p.setViewportSize({ width: 1815, height: hh });
      await settle(p, t);
      const m = await p.evaluate(MEASURE);
      seen.push({ h: hh, top: m.hello.t });
      hold(`made 1815x${hh}`, m, t, o);
    }
    const steps = seen.slice(1).map((x, i) => Math.abs(x.top - seen[i].top) / Math.max(1, seen[i].h - x.h));
    ok(`the greeting's top moves at most 1 px per px the window loses (${seen.map(x => x.h + ':' + x.top).join(', ')})`, Math.max(...steps) <= 1, seen);
    ok('no page errors', !p.errors.length, p.errors);
    await p.ctx.close();
  });

  // ── 7d. A second tap where the line was ──────────────────────────────────
  // (review F2: opening the line on a phone moved it far up and put the
  // first starting question under the finger, so a second tap at the same
  // spot, a double tap or a tap meant to fold it again, asked Mathis that
  // question.) Two taps or clicks at the same spot: the second acts on the
  // line (folds it), nothing is asked. Later, or elsewhere, a tap is its own.
  const spotOf = p => p.evaluate(s => { const r = document.querySelector(s).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; }, SUM);
  const after2 = p => p.evaluate(s => {
    const b = document.querySelector(s);
    return { line: Boolean(b), expanded: b && b.getAttribute('aria-expanded'), mode: map.mode(), asked: document.querySelectorAll('#mathis-log .mathis-msg').length };
  }, SUM);
  for (const [vp, gaps] of [[[390, 844], [150, 400, 900]], [[412, 915], [400]], [[360, 780], [400]], [[375, 667], [400]]]) {
    await section(`two taps at the same spot, phone ${vp[0]}x${vp[1]}`, async () => {
      for (const gap of gaps) {
        const o = { lines: null, order: 'late', phone: true };
        const { p } = await open(vp, o);
        const posts = st.posts;
        const c = await spotOf(p);
        await p.touchscreen.tap(c.x, c.y);
        await p.waitForTimeout(gap);
        const under = await p.evaluate(({ x, y }) => { const e = document.elementFromPoint(x, y); return e ? (e.closest('.mathis-brief-sum') ? 'the line' : (e.className || e.tagName) + ' "' + (e.textContent || '').trim().slice(0, 40) + '"') : null; }, c);
        await p.touchscreen.tap(c.x, c.y);
        await p.waitForTimeout(1500);
        const r = await after2(p);
        ok(`${vp[0]}x${vp[1]}, two taps ${gap} ms apart at the line's spot (then under it: ${under}): nothing is asked, the card is folded again`,
          st.posts === posts && r.mode === 'home' && r.asked === 0 && r.line && r.expanded === 'false', { posts: st.posts - posts, r, under });
        ok('no page errors', !p.errors.length, p.errors);
        await p.ctx.close();
      }
    });
  }
  await section('a tap where the line was, later, is its own (390x844)', async () => {
    const o = { lines: null, order: 'late', phone: true };
    const { p } = await open([390, 844], o);
    const posts = st.posts;
    const c = await spotOf(p);
    await p.touchscreen.tap(c.x, c.y);
    await p.waitForTimeout(1500);
    const under = await p.evaluate(({ x, y }) => { const e = document.elementFromPoint(x, y); return e ? { sug: Boolean(e.closest('.mathis-sug')), line: Boolean(e.closest('.mathis-brief-sum')) } : null; }, c);
    await p.touchscreen.tap(c.x, c.y);
    await p.waitForTimeout(1500);
    const r = await after2(p);
    if (under && under.sug) ok('1.5 s later the tap at that spot asks the starting question now under it', st.posts === posts + 1, { posts: st.posts - posts, r });
    else if (under && under.line) ok('1.5 s later the tap at that spot is on the line again and folds it', r.expanded === 'false', r);
    else ok('1.5 s later the tap at that spot lands on what is under it (the card stays open)', r.expanded === 'true' && st.posts === posts, { r, under });
    ok('no page errors', !p.errors.length, p.errors);
    await p.ctx.close();
  });
  for (const vp of [[1815, 892], [1280, 720]]) {
    await section(`two clicks at the same spot, desk ${vp[0]}x${vp[1]}`, async () => {
      for (const how of ['two clicks 150 ms apart', 'two clicks 400 ms apart', 'a double click']) {
        const o = { lines: null, order: 'late' };
        const { p } = await open(vp, o);
        const posts = st.posts;
        const c = await spotOf(p);
        if (how === 'a double click') await p.mouse.dblclick(c.x, c.y);
        else { await p.mouse.click(c.x, c.y); await p.waitForTimeout(/150/.test(how) ? 150 : 400); await p.mouse.click(c.x, c.y); }
        await p.waitForTimeout(1500);
        const r = await after2(p);
        ok(`${vp[0]}x${vp[1]}, ${how} at the line: the card is folded again, nothing asked`, r.line && r.expanded === 'false' && st.posts === posts && r.mode === 'home', { r, posts: st.posts - posts });
        ok('no page errors', !p.errors.length, p.errors);
        await p.ctx.close();
      }
      // Opened by a click, then at once a click on a starting question
      // elsewhere: that one is its own (it asks).
      const o = { lines: null, order: 'late' };
      const { p } = await open(vp, o);
      const posts = st.posts;
      const c = await spotOf(p);
      await p.mouse.click(c.x, c.y);
      await p.waitForTimeout(150);
      const s = await p.evaluate(() => { const b = [...document.querySelectorAll('#mathis-module .mathis-hello .mathis-sug')].pop(); const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; });
      await p.mouse.click(s.x, s.y);
      await p.waitForFunction(() => document.querySelectorAll('#mathis-log .mathis-msg.it').length > 0, null, { timeout: 15000 }).catch(() => {});
      ok(`${vp[0]}x${vp[1]}: opened, then at once a click on a starting question elsewhere asks it`, st.posts === posts + 1, { posts: st.posts - posts, line: c, starter: s });
      ok('no page errors', !p.errors.length, p.errors);
      await p.ctx.close();
    });
  }

  // ── 8. The phones: the plan follows the greeting, folded or open ─────────
  const baseOk = Boolean(baseFile('mathis.html') && baseFile('mathis-neurons.js') && baseFile('mathis.js'));
  // The plan as it is, and laid out afresh now: the same, if it was laid out
  // for the greeting as it is.
  const SIG = () => { const P = map._debug.state.plan, c = P.pos.core;
    return { look: document.body.classList.contains('mn-has-ring') ? 'ring' : document.body.classList.contains('mn-backdrop') ? 'backdrop' : 'desk', x: Math.round(c.x), y: Math.round(c.y) }; };
  async function fresh(p) {
    const a = await p.evaluate(SIG);
    const t = await p.evaluate(() => { map.relayout(); return performance.now(); });
    await settle(p, t);
    const b = await p.evaluate(SIG);
    return { a, b, same: a.look === b.look && Math.abs(a.x - b.x) <= 2 && Math.abs(a.y - b.y) <= 2 };
  }
  for (const vp of [[390, 844], [412, 915]]) {
    await section(`phone ${vp[0]}x${vp[1]}`, async () => {
      ok(`the page as at ${BASE.slice(0, 8)} could be read with git`, baseOk);
      const gapOf = x => x && x.office && x.heading ? x.heading.t - x.office.b : null;
      let was = null;
      if (baseOk) {
        const b = await open(vp, { lines: 0, order: 'late', phone: true, base: true });
        was = await b.p.evaluate(MEASURE);
        await b.p.ctx.close();
      }
      const guess = Math.max(120, vp[1] - 640);
      for (const [lines, order] of [[0, 'late'], [3, 'late'], [null, 'late'], [null, 'early'], [40, 'late']]) {
        const o = { lines, order, phone: true };
        const { p, anchor } = await open(vp, o);
        const what = `${vp[0]}x${vp[1]}, ${lines == null ? 'the real ' + (st.realLines || '?') : lines} lines, card ${order}`;
        const look = async (label, m) => {
          ok(`${label}: the ring of work areas or the faded backdrop`, m.compact && (m.look === 'ring' || m.look === 'backdrop'), { look: m.look, compact: m.compact });
          if (m.look === 'ring') ok(`${label}:   the ring's office stays clear of the heading`, gapOf(m) >= 0, { gap: gapOf(m), office: m.office, heading: m.heading });
          const f = await fresh(p);
          ok(`${label}:   laid out for the greeting as it is (a fresh layout draws the same)`, f.same, f);
        };
        const m0 = await p.evaluate(MEASURE);
        hold(what, m0, anchor, o);
        const pic = `${vp[0]}x${vp[1]}-${lines == null ? 'real' : lines}-${order}`;
        await shot(p, pic + '-folded');
        await look(what, m0);
        if (lines === 0 && was) {
          ok(`${what}: the same look as the page before (${was.look}, office ${gapOf(was)} px from the heading)`, m0.look === was.look && gapOf(m0) >= Math.min(gapOf(was), 24) - 1,
            { now: m0.look, gap: gapOf(m0), before: was.look, wasGap: gapOf(was) });
        }
        if (m0.card) {
          ok(`${what}: it comes folded`, m0.shut);
          const t1 = await act(p, 'tap');
          const m1 = await p.evaluate(MEASURE);
          await shot(p, pic + '-open');
          hold(`${what}, opened by a tap`, m1, t1, o);
          ok(`${what}, opened:   the card's body keeps the phone's own cap (${guess} px at the most)`, m1.bodyH <= guess + 1, { bodyH: m1.bodyH, guess });
          await look(`${what}, opened`, m1);
          const t2 = await act(p, 'tap');
          const m2 = await p.evaluate(MEASURE);
          hold(`${what}, folded again by a tap`, m2, t2, o);
          ok(`${what}, folded again: the look it came with (${m0.look})`, m2.look === m0.look, { now: m2.look, came: m0.look });
        }
        ok(`${what}: no page errors`, !p.errors.length, p.errors);
        await p.ctx.close();
      }
    });
  }

  await browser.close();
  server.close();
  await cleanUp().catch(() => {});
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
