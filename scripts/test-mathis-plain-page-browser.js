#!/usr/bin/env node
'use strict';
/**
 * The plain Mathis page (mathis.html over mathis.js m39), in real Chromium
 * at 1440 x 900 and on a 390 x 844 phone.
 *
 * Run: PW_CHROMIUM=/opt/pw-browsers/chromium node scripts/test-mathis-plain-page-browser.js
 *      (skips cleanly when playwright or Chromium is missing). ONLY=<words>
 *      runs the sections whose names hold them. SHOTS=<folder> also saves
 *      preview pictures there, each marked as stand-in data.
 *
 * The owner's call (2026-12-31): "the construction street design is
 * distracting". Plan A, approved from the previews: a plain white page like
 * a chat page — the conversation in one centred column, earlier chats in a
 * slim column on the left with a search and New chat, the division choice
 * as a small control in the prompt box, nothing drawn behind the page.
 *
 * What it holds the page to:
 *   - no site plan: nothing drawn, no mathis-neurons.js asked for (the stub
 *     serves it while the file exists, so the page before this change draws
 *     it and fails here), the hard hat a still mark; white, slate and the
 *     app's green, never purple;
 *   - the three jobs the map used to start run on their own (the stub
 *     holds the site plan back there, so the page before fails): the "Ask
 *     about" row in the prompt box, the synced time in the bar (amber when
 *     a read failed or the figures are over 15 minutes old; a click reads
 *     again, at most every 30 s), and the five-minute read of the figures,
 *     which also asks again for a catalogue that could not be read;
 *   - the "Ask about" menu: opened from "All divisions" and from Change (and
 *     a chip); only the divisions this login's catalogue holds, each with
 *     its access and first figure ("could not be read" for a failed read,
 *     never 0), those that cannot be chosen greyed, "Search my documents
 *     first"; at most 3, the limit said aloud; a polite line saying what the
 *     next question is about; Escape closes and the focus goes back; a
 *     failed catalogue read is one amber line; a popover on a desk, a sheet
 *     on a phone; the choice goes out with the next question (`focus`);
 *   - the chats column: New chat, a search of the listed chats' titles
 *     (instant, and it says what it searches), Pinned, Today, Yesterday,
 *     Previous 7 days, Previous 30 days, then by month, Shared with me;
 *     opening, pinning, deleting and sharing a chat, the count of chats
 *     newly shared, "could not be read" lines; the Library, Changes and
 *     "What I can read for you" at its foot. On a phone it is a drawer from
 *     the left behind the bar's menu button;
 *   - on the phone: nothing above the greeting but the bar, the morning
 *     line folded to one line, no sideways scroll;
 *   - what the site plan's own tests held that survives the map
 *     (test-mathis-neurons-page.js, retired): a field-only login gets no
 *     row and never asks for the library or the figures; an older server
 *     (no `narrows`) gets no row and sends no focus; figures a server does
 *     not give (404) are neither shown nor claimed as failed; a hidden tab
 *     reads no figures and reads them at once when shown; the row, the
 *     prompt, the column and the bar are not printed; an older widget
 *     still cached under this page, and the page before over today's
 *     widget (its site plan file gone), both still ask and are answered;
 *     and the morning card (test-mathis-greeting-room-browser.js, retired)
 *     comes folded, opens and folds by a click, Enter, Space or a tap,
 *     opened shows three lines at the least and never reaches over the
 *     prompt box, and folded again leaves the greeting where it came;
 *   - the answer-speed change (PR 689) in this layout, on a desk and a
 *     phone: "Working it out" in view between the bar and the prompt box
 *     while the words are written, and the chat box free again, the cursor
 *     in it, as soon as the answer ends;
 *   - no page errors.
 *
 * Harness: a stub server serving the repository's own page and widget,
 * answering /api/ai/mathis-module, /api/ai/mathis-library and /api/ai/mathis
 * with invented records (a login "test.foreman.one", Sample Field Job A and
 * the like; nothing here is DataWatch data). The answer is scripted (no
 * model call). It runs against whatever files sit beside it: copied into a
 * worktree of an older commit, it runs against that commit's page.
 */
const path = require('path');
const http = require('http');
const fs   = require('fs');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, f));
// The page and widget as they were before the plain page (main at
// 0a984e9b), for the mixed versions a browser can meet: a page left open, or
// an older widget still cached under the new page.
const BEFORE = '0a984e9b';
const before = f => { try { return execFileSync('git', ['show', BEFORE + ':' + f], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };

const DAY = 86400000;
const HOSTILE = '<img src=x onerror="window.__pwned=1">Sample <b>bold</b> question';
// Conversations, newest first, spread over the day groups (from the
// browser's "now": the stub's times are set when each page opens).
function freshThreads(now) {
  const at = (days, hours) => new Date(now - days * DAY - (hours || 0) * 3600000).toISOString();
  const T = (id, title, when, pinned) => ({ id, title, questions: 2, updatedAt: when, pinned: Boolean(pinned) });
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const sinceMidnight = now - today.getTime();
  return [
    T(120, 'Open POs for Sample Field Job A', new Date(now - Math.min(sinceMidnight / 2, 3600000)).toISOString()),
    T(119, 'Crew hours this week', new Date(now - Math.min(sinceMidnight * 0.8, 2 * 3600000)).toISOString()),
    T(118, 'Deliveries for Sample Field Job B', at(1, 0)),
    T(117, HOSTILE, at(3)),
    T(116, 'Which jobs start in February?', at(12)),
    T(115, 'Stone orders by supplier', at(45)),
    T(110, 'Pinned: budget on Sample Field Job A', at(20), true),
  ];
}
const THEIRS = now => [
  { id: 301, owner: 'test.foreman.two', title: 'Equipment hours on Sample Field Job C', sharedAt: new Date(now - 2 * 3600000).toISOString(), pinned: false, isNew: true },
  { id: 302, owner: 'test.foreman.three', title: 'Rubber stock left', sharedAt: new Date(now - 5 * DAY).toISOString(), pinned: false, isNew: false },
];
// The login's catalogue: only the divisions it holds (the server's own rule).
// Safety cannot be narrowed to (no dataset narrows it).
const CATALOG = {
  fieldOnly: false,
  divisions: [
    { division: 'turf',   name: 'Turf Management', short: 'Turf',   level: 'full',  means: 'stand-in', narrows: true },
    { division: 'paving', name: 'Paving',          short: 'Paving', level: 'basic', means: 'stand-in', narrows: true },
    { division: 'kiewit', name: 'Kiewit Pinetree', short: 'Kiewit', level: 'basic', means: 'stand-in', narrows: true },
    { division: 'mansio', name: 'Mansio',          short: 'Mansio', level: 'full',  means: 'stand-in', narrows: true },
    { division: 'safety', name: 'Safety Center',   short: 'Safety', level: 'full',  means: 'stand-in', narrows: false },
  ],
  datasets: [{ key: 'jobs', label: 'Jobs', bestTier: 'full' }, { key: 'purchase_orders', label: 'Purchase orders', bestTier: 'full' }],
};
// The stored roles: level 3 in Turf and Mansio, level 1 in Paving and 2 in
// Kiewit; "office" is a role this login has that the catalogue does not list
// (the server left it out): never named in the menu.
const ROLES = { turf: 'level3', paving: 'level1', kiewit: 'level2', mansio: 'level3', safety: 'level3', office: 'level3' };
function pulseBody(asOf) {
  return {
    asOf, today: asOf.slice(0, 10),
    divisions: [
      { division: 'turf', level: 'full', figures: [{ key: 'over', label: 'Jobs over budget', short: 'over budget', value: 3 }], unreadable: [] },
      { division: 'paving', level: 'basic', figures: [], unreadable: ['jobs'] },
      { division: 'kiewit', level: 'basic', figures: [{ key: 'pos', label: 'POs awaiting delivery', short: 'POs awaiting delivery', value: 2, of: 5 }], unreadable: [] },
      { division: 'mansio', level: 'full', figures: [], unreadable: [] },
      // Not in the catalogue: never listed, whatever the figures say.
      { division: 'office', level: 'full', figures: [{ key: 'x', label: 'Sample Office figure', short: 'sample office figure', value: 9 }], unreadable: [] },
    ],
  };
}
const BRIEF = asOf => ({
  asOf, today: asOf.slice(0, 10), prev: asOf.slice(0, 10), prevLabel: 'Yesterday', division: null,
  sections: [{ division: 'turf', name: 'Turf Management', unreadable: [], lines: [
    { key: 'deadlines', text: 'Deadlines in the next 7 days: 3', ask: 'What Turf Management deadlines are due in the next 7 days?' },
    { key: 'posAwaiting', text: 'POs with no delivery logged: 6', ask: 'Which Turf Management purchase orders have no delivery logged yet?' },
  ] }],
  own: { unreadable: [], lines: [{ key: 'timesheetDrafts', text: '1 timesheet draft not sent', ask: 'Which of my timesheet entries are still drafts?' }] },
  empty: false,
});

// ── The stub server ─────────────────────────────────────────────────────────
function startStub() {
  const S = {};
  const reset = (o = {}, now = o.now || Date.now()) => Object.assign(S, {
    now, calls: [], asks: [], requests: [],
    catalogFails: o.catalogFails || 0, pulse: o.pulse || 'ok', pulseAge: o.pulseAge || 0,
    listFails: Boolean(o.listFails), lib: o.lib || 'ok', noMap: Boolean(o.noMap),
    profile: o.profile || 'lead', oldServer: Boolean(o.oldServer), briefLines: o.briefLines || 0, widget: o.widget || 'now', page: o.page || 'now',
    // A held answer (set by a check): its reads' step and "Working it out",
    // then nothing until the check lets the words and the done frame go.
    hold: null, release: null,
  }, {
    // o.threads / o.theirs: other lists (a function of the stub's "now").
    threads: (o.threads || freshThreads)(now),
    theirs: (o.theirs || THEIRS)(now),
  });
  reset();
  S.reset = reset;
  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const file = (res, body, type) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const readBody = req => new Promise(r => { let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => { try { r(JSON.parse(raw)); } catch { r(null); } }); });
  const listed = () => ({
    threads: S.threads.slice().sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .map(t => ({ id: t.id, title: t.title, questions: t.questions, updatedAt: t.updatedAt, pinned: t.pinned })),
    sharedWithMe: S.theirs.map(r => ({ id: r.id, title: r.title, owner: r.owner, sharedAt: r.sharedAt, pinned: r.pinned, isNew: r.isNew })),
    sharedUnseen: S.theirs.filter(r => r.isNew).length,
  });
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname, sp = u.searchParams;
    S.requests.push(p + u.search);
    if (p === '/api/ai/mathis-module') {
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      S.calls.push({ method: req.method, url: req.url, body });
      if (sp.get('catalog')) {
        if (S.catalogFails > 0) { S.catalogFails--; return json(res, 503, { error: 'Could not read that just now.' }); }
        if (S.profile === 'field') return json(res, 200, { fieldOnly: true, divisions: [], datasets: [] });
        // An older server: no `narrows` (it would ignore a focus).
        if (S.oldServer) return json(res, 200, Object.assign({}, CATALOG, { divisions: CATALOG.divisions.map(d => { const c = Object.assign({}, d); delete c.narrows; return c; }) }));
        return json(res, 200, CATALOG);
      }
      if (sp.get('pulse')) {
        if (S.pulse === 'fail') return json(res, 503, { error: 'Could not read the figures just now.' });
        if (S.pulse === '404') return json(res, 404, { error: 'Not found.' });
        return json(res, 200, pulseBody(new Date(Date.now() - S.pulseAge).toISOString()));
      }
      if (sp.has('briefing')) {
        const b = BRIEF(new Date().toISOString());
        // A long morning (briefLines): the card scrolls inside itself.
        if (S.briefLines) b.sections[0].lines = Array.from({ length: S.briefLines }, (_, i) => ({ key: 'k' + i, text: 'Sample line ' + (i + 1) + ': ' + (i + 2), ask: 'What is sample line ' + (i + 1) + '?' }));
        return json(res, 200, { briefing: b });
      }
      if (sp.get('shared') === 'count') return json(res, 200, { conversations: S.theirs.filter(r => r.isNew).length });
      if (sp.get('shareTargets')) return json(res, 200, { targets: [{ visibility: 'division', division: 'turf', name: 'Turf Management', maxLevel: 'full' }], canShareCompany: false, sharing: true });
      if (sp.get('shared')) {
        const r = S.theirs.find(x => x.id === Number(sp.get('shared')));
        if (!r) return json(res, 404, { error: 'This conversation isn\'t available.' });
        return json(res, 200, { thread: { id: r.id, title: r.title, owner: r.owner, sharedAt: r.sharedAt },
          messages: [{ role: 'user', content: r.title, createdAt: r.sharedAt }, { role: 'assistant', content: 'Stand-in shared answer, invented.', createdAt: r.sharedAt }],
          cut: false, pinned: r.pinned, endId: 9 });
      }
      const id = Number(sp.get('id'));
      if (req.method === 'POST') {
        const b = body || {};
        if (b.action === 'pin' || b.action === 'unpin') {
          const t = S.threads.find(x => x.id === b.id) || S.theirs.find(x => x.id === b.id);
          if (!t) return json(res, 404, { error: 'This conversation isn\'t available.' });
          t.pinned = b.action === 'pin';
          return json(res, 200, { ok: true, id: t.id, pinned: t.pinned });
        }
        if (b.action === 'seen') {
          const r = S.theirs.find(x => x.id === b.id);
          if (r) r.isNew = false;
          return json(res, 200, { ok: true, id: b.id, seenThrough: b.endId });
        }
        return json(res, 400, { error: 'Unknown action.' });
      }
      if (req.method === 'DELETE') {
        if (!S.threads.some(x => x.id === id)) return json(res, 404, { error: 'Conversation not found.' });
        S.threads = S.threads.filter(x => x.id !== id);
        return json(res, 200, { ok: true, id });
      }
      if (id) {
        const t = S.threads.find(x => x.id === id);
        if (!t) return json(res, 404, { error: 'Conversation not found.' });
        return json(res, 200, { thread: { id, division: 'all', createdAt: t.updatedAt, updatedAt: t.updatedAt },
          messages: [{ role: 'user', content: 'Stand-in question ' + id, createdAt: t.updatedAt },
            { role: 'assistant', content: 'Stand-in answer ' + id + ', invented.', createdAt: t.updatedAt }],
          olderNotShown: false, turns: 1, share: null });
      }
      if (S.listFails) return json(res, 503, { error: 'Could not read your conversations just now.' });
      return json(res, 200, listed());
    }
    if (p === '/api/ai/mathis-library') {
      if (S.lib === '403') return json(res, 403, { error: 'No library for this login.' });
      return json(res, 200, { documents: [], targets: [], folders: [], tagged: [], unseen: 0 });
    }
    if (p === '/api/ai/mathis' && req.method === 'POST') {
      const body = await readBody(req);
      S.asks.push(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      const send = (e, d) => { try { res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`); } catch { /* closed */ } };
      const tid = 130 + S.asks.length;
      if (S.hold) {
        const held = S.hold;
        S.hold = null;
        send('step', { label: 'Reading jobs' });
        setTimeout(() => send('step', { label: 'Working it out' }), 30);
        held.then(() => {
          send('text', { text: 'Stand-in answer, invented for this test.' });
          send('done', { threadId: tid, turnsRemaining: null });
          res.end();
        });
        return;
      }
      setTimeout(() => send('text', { text: 'Stand-in answer, invented for this test.' }), 40);
      setTimeout(() => {
        S.threads.unshift({ id: tid, title: String((body && body.question) || (body && body.message) || 'A question'), questions: 1, updatedAt: new Date().toISOString(), pinned: false });
        send('done', { threadId: tid, turnsRemaining: null });
        res.end();
      }, 90);
      return;
    }
    if (p === '/mathis.html') return file(res, S.page === 'before' ? before('mathis.html') : src('mathis.html'), 'text/html; charset=utf-8');
    if (p === '/mathis.js') return file(res, S.widget === 'before' ? before('mathis.js') : src('mathis.js'), 'text/javascript; charset=utf-8');
    // The site plan, served as the server serves it while the file is there
    // (so a page before this change draws it), or held back (noMap: the
    // jobs it used to start must run without it). Once the file is gone,
    // asked for, it is not there.
    if (p === '/mathis-neurons.js' && !S.noMap && fs.existsSync(path.join(ROOT, 'mathis-neurons.js'))) {
      return file(res, src('mathis-neurons.js'), 'text/javascript; charset=utf-8');
    }
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, S, base: 'http://127.0.0.1:' + server.address().port })));
}
module.exports = { startStub };

if (require.main === module) {
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
  const exe = [process.env.PW_CHROMIUM, process.env.CHROME_EXECUTABLE_PATH, '/opt/pw-browsers/chromium'].find(x => x && fs.existsSync(x));
  main(chromium, exe).catch(e => { console.error(e); process.exit(1); });
}

// A colour in the purple family (hue 250-330), for "never purple".
function purple(c) {
  const m = (String(c).match(/[\d.]+/g) || []).map(Number);
  if (m.length < 3 || (m.length > 3 && m[3] === 0)) return false;
  const [r, g, b] = m.map(v => v / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (d < 0.12) return false;
  let h;
  if (max === r) h = ((g - b) / d) % 6; else if (max === g) h = (b - r) / d + 2; else h = (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  return h >= 250 && h <= 330;
}
// An amber colour (hue 25-50, saturated), for the failed reads.
function amber(c) {
  const m = (String(c).match(/[\d.]+/g) || []).map(Number);
  if (m.length < 3) return false;
  const [r, g, b] = m.map(v => v / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (d < 0.2 || max !== r) return false;
  const h = (((g - b) / d) % 6) * 60;
  return h >= 20 && h <= 50;
}

async function main(chromium, exe) {
  let passed = 0, failed = 0;
  const ok = (l, c, d) => {
    if (c) { passed++; console.log('  ✓ ' + l); }
    else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 600) : '')); }
  };
  const { server, S, base } = await startStub();
  const launch = { headless: true };
  if (exe) launch.executablePath = exe;
  const browser = await chromium.launch(launch);
  const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const EXPECTED = /Failed to load resource: the server responded with a status of (403|404|503)/;
  const DESK = { width: 1440, height: 900 };
  const PHONE = { width: 390, height: 844 };

  async function open(o = {}) {
    S.reset(o);
    const ctx = await browser.newContext(Object.assign({ viewport: o.viewport || (o.phone ? PHONE : DESK), deviceScaleFactor: 1 },
      o.phone ? { isMobile: true, hasTouch: true } : {}));
    const p = await ctx.newPage();
    p.setDefaultTimeout(6000);
    p.errors = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.on('dialog', d => d.accept().catch(() => {}));
    if (o.clock) await p.clock.install({ time: new Date(S.now) });
    await p.addInitScript(a => {
      localStorage.setItem('fct_token', 'stand-in-token');
      localStorage.setItem('fct_user', JSON.stringify({ username: 'test.foreman.one', divisionRoles: a.roles }));
      if (a.hint) localStorage.removeItem('fct_mathis_scope_hint'); else localStorage.setItem('fct_mathis_scope_hint', 'done');
      // A tab hidden and shown again, on demand.
      let hidden = false;
      Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => hidden });
      Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
      window.__setHidden = h => { hidden = h; document.dispatchEvent(new Event('visibilitychange')); };
    }, { roles: ROLES, hint: Boolean(o.hint) });
    await p.goto(base + '/mathis.html');
    await p.waitForFunction(() => window.Mathis && typeof window.Mathis.threadId === 'function'
      && document.querySelector('#mathis-module #mathis-panel'), null, { timeout: 8000 });
    // The list and the catalogue have answered.
    await p.waitForFunction(() => document.querySelectorAll('#threadLists li[data-id]').length > 0
      || !document.getElementById('threadsFailed').hidden, null, { timeout: 5000 }).catch(() => {});
    await p.waitForTimeout(o.settle != null ? o.settle : 500);
    return p;
  }
  const close = p => p.context().close();
  const calls = re => S.calls.filter(c => re.test(c.url));
  const shown = (p, sel) => p.evaluate(s => {
    const e = document.querySelector(s);
    if (!e || e.hidden) return false;
    const cs = getComputedStyle(e);
    if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
  }, sel);
  const rect = (p, sel) => p.evaluate(s => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom }; }, sel);
  const active = p => p.evaluate(() => {
    const a = document.activeElement;
    return a ? (a.id ? '#' + a.id : '') + '|' + (a.getAttribute('data-k') || '') + '|' + (a.className || '') + '|' + (a.textContent || '').trim().slice(0, 40) : '';
  });
  async function shot(p, name) {
    if (!SHOTS) return;
    await p.evaluate(() => {
      const b = document.createElement('div');
      b.id = '__standin';
      b.textContent = 'PREVIEW — STAND-IN DATA, NOT DATAWATCH';
      b.style.cssText = 'position:fixed;right:8px;top:8px;z-index:99;background:#facc15;color:#111;font:700 11px system-ui;padding:3px 8px;border-radius:4px;letter-spacing:.04em;pointer-events:none';
      document.body.appendChild(b);
    });
    await p.screenshot({ path: path.join(SHOTS, name + '-stand-in-data.png') });
    await p.evaluate(() => { const b = document.getElementById('__standin'); if (b) b.remove(); });
  }
  const opener = p => p.$('#mathis-focus .mathis-scope');
  async function openMenu(p) {
    await p.click('#mathis-focus .mathis-scope');
    await p.waitForFunction(() => { const x = document.getElementById('scopePop'); return x && !x.hidden; }, null, { timeout: 3000 });
  }
  const menuRows = p => p.$$eval('#scopePop .sc-row', rows => rows.map(r => {
    const i = r.querySelector('input');
    return { key: i.getAttribute('data-k'), type: i.type, name: r.querySelector('b').textContent,
      sub: (r.querySelector('.sc-t span') || {}).textContent || '', checked: i.checked, disabled: i.disabled,
      color: getComputedStyle(r.querySelector('b')).color, described: Boolean(i.getAttribute('aria-describedby')) };
  }));

  const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
  async function section(name, fn) {
    if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
    console.log('\n══════════ ' + name + ' ══════════');
    try { await fn(); } catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 5).join(' | ')); }
  }

  // ── 1. No site plan ───────────────────────────────────────────────────────
  await section('1440x900: a plain white page, no site plan', async () => {
    const p = await open();
    ok('mathis-neurons.js is never asked for', !S.requests.some(r => /mathis-neurons/.test(r)), S.requests.filter(r => /neurons/.test(r)).join(' '));
    const page = await p.evaluate(() => ({
      script: Boolean(document.querySelector('script[src*="mathis-neurons"]')),
      api: typeof window.MathisNeurons,
      drawn: document.querySelectorAll('canvas, .mn-layer, [class^="mn-"], [id^="mn-"]').length,
      bodyClass: document.body.className,
      bg: getComputedStyle(document.body).backgroundColor,
      widget: (document.querySelector('script[src^="mathis.js"]') || {}).getAttribute ? document.querySelector('script[src^="mathis.js"]').getAttribute('src') : '',
    }));
    ok('the page loads no site plan script, and nothing is drawn behind it', !page.script && page.api === 'undefined' && page.drawn === 0, JSON.stringify(page));
    ok('  no map classes on the body', !/has-map|mn-/.test(page.bodyClass), page.bodyClass);
    ok('  the page is white', page.bg === 'rgb(255, 255, 255)', page.bg);
    // m38: the plain page; m39: the data behind an answer kept closed under it ("Show the data");
    // m41: controls like Claude's (the quiet row, Try again, New chat in the window).
    ok('  the widget is pinned at m41', page.widget === 'mathis.js?v=m41', page.widget);
    const mark = await p.evaluate(() => {
      const i = document.querySelector('#drawer .mark i');
      if (!i) return null;
      const cs = getComputedStyle(i), r = i.getBoundingClientRect();
      return { w: r.width, h: r.height, anim: cs.animationName, bg: cs.backgroundColor, inSide: Boolean(i.closest('.side')) };
    });
    ok('the hard hat is a still mark at the head of the chats column', mark && mark.inSide && mark.w > 8 && mark.anim === 'none', JSON.stringify(mark));
    const colours = await p.evaluate(() => {
      const out = [];
      document.querySelectorAll('body *').forEach(e => {
        if (!e.getClientRects().length) return;
        const cs = getComputedStyle(e);
        [cs.color, cs.backgroundColor, cs.borderTopColor, cs.outlineColor].forEach(c => out.push(c));
      });
      return Array.from(new Set(out));
    });
    ok('no purple anywhere on the page', !colours.some(purple), colours.filter(purple).join(' '));
    // The focus ring: the app green.
    await p.focus('#chatQ');
    const ring = await p.$eval('#chatQ', e => getComputedStyle(e).borderTopColor);
    ok('  the search box\'s focus is the app green', ring === 'rgb(22, 163, 74)', ring);
    await shot(p, 'plain-desk-start');
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 2. The three jobs, on their own ───────────────────────────────────────
  await section('the row, the synced time and the five-minute read run with no map', async () => {
    const p = await open({ clock: true, noMap: true });
    const row = await p.evaluate(() => {
      const r = document.getElementById('mathis-focus');
      const b = r && r.querySelector('.mathis-scope');
      return r && { hidden: r.hidden, inBox: Boolean(r.closest('.mathis-foot')), label: (r.querySelector('.lbl') || {}).textContent,
        btn: b && b.textContent, aria: b && b.getAttribute('aria-label'), popup: b && b.getAttribute('aria-haspopup'),
        group: r.getAttribute('role') + ':' + r.getAttribute('aria-label') };
    });
    ok('the "Ask about" row shows, in the prompt box', row && !row.hidden && row.inBox, JSON.stringify(row));
    ok('  it reads "Ask about" and "All divisions", a button that opens a dialog',
      row && row.label === 'Ask about' && row.btn === 'All divisions' && row.popup === 'dialog' && /all divisions/i.test(row.aria || ''), JSON.stringify(row));
    ok('  the group keeps its name for a screen reader', row && row.group === 'group:What your next question is about', row && row.group);
    const box = await rect(p, '#mathis-input'), chip = await rect(p, '#mathis-focus .mathis-scope');
    ok('  "All divisions" sits inside the prompt box, along its foot', box && chip && chip.y > box.y + box.h / 2 && chip.b <= box.b && chip.x >= box.x && chip.r <= box.r,
      JSON.stringify({ box, chip }));
    ok('the figures were read (?pulse=1)', calls(/pulse=1/).length === 1, calls(/pulse=1/).length);
    const sy = await p.evaluate(() => { const s = document.getElementById('synced'); return { hidden: s.hidden, text: s.textContent.trim(), cls: s.className, color: getComputedStyle(s).color }; });
    ok('  the synced time shows in the bar', !sy.hidden && /Synced|just now|min/.test(sy.text) && !amber(sy.color), JSON.stringify(sy));
    // A click reads again, at most every 30 s (from the last read).
    await p.click('#synced');
    await p.waitForTimeout(150);
    ok('a click within 30 s of the last read does not read again', calls(/pulse=1/).length === 1, calls(/pulse=1/).length);
    await p.clock.fastForward(31 * 1000);
    await p.click('#synced');
    await p.waitForTimeout(200);
    ok('  30 s on, a click reads again', calls(/pulse=1/).length === 2, calls(/pulse=1/).length);
    await p.click('#synced');
    await p.waitForTimeout(150);
    ok('  and a second click at once does not', calls(/pulse=1/).length === 2, calls(/pulse=1/).length);
    await p.clock.fastForward(31 * 1000);
    await p.click('#synced');
    await p.waitForTimeout(200);
    ok('  30 s later it does again', calls(/pulse=1/).length === 3, calls(/pulse=1/).length);
    // Five minutes on: read again on its own.
    await p.clock.fastForward(5 * 60 * 1000 + 1000);
    await p.waitForTimeout(300);
    ok('five minutes on, the figures are read again on their own', calls(/pulse=1/).length >= 4, calls(/pulse=1/).length);
    // A read that fails: amber, the last time kept.
    S.pulse = 'fail';
    await p.clock.fastForward(5 * 60 * 1000 + 1000);
    await p.waitForTimeout(300);
    const bad = await p.evaluate(() => { const s = document.getElementById('synced'); return { text: s.textContent.trim(), title: s.title, color: getComputedStyle(s.querySelector('i') || s).backgroundColor, tc: getComputedStyle(s).color, cls: s.className }; });
    ok('  a read that fails turns it amber', amber(bad.tc) || amber(bad.color) || /fail|bad|warn/.test(bad.cls), JSON.stringify(bad));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);

    // Figures over 15 minutes old: amber too.
    const q = await open({ pulseAge: 20 * 60 * 1000, noMap: true });
    const old = await q.evaluate(() => { const s = document.getElementById('synced'); return { hidden: s.hidden, text: s.textContent.trim(), tc: getComputedStyle(s).color, dot: getComputedStyle(s.querySelector('i') || s).backgroundColor }; });
    ok('figures over 15 minutes old: amber', !old.hidden && (amber(old.tc) || amber(old.dot)), JSON.stringify(old));
    await close(q);

    // A catalogue that could not be read: asked for again with the figures.
    const r = await open({ clock: true, catalogFails: 1, noMap: true });
    const warnRow = await r.evaluate(() => { const x = document.getElementById('mathis-focus'); return x && !x.hidden; });
    ok('a catalogue that could not be read still shows the row (its menu says so)', warnRow);
    await openMenu(r);
    const warn = await r.evaluate(() => { const w = document.getElementById('scopeWarn'); return w && !w.hidden ? { text: w.textContent, color: getComputedStyle(w).color } : null; });
    ok('  the menu says so in one amber line, and names no division', warn && /could not be read/.test(warn.text) && amber(warn.color)
      && (await menuRows(r)).every(x => x.key.startsWith(':')), JSON.stringify(warn));
    await r.keyboard.press('Escape');
    const before = calls(/catalog=1/).length;
    await r.clock.fastForward(5 * 60 * 1000 + 1000);
    await r.waitForTimeout(400);
    ok('  five minutes on, the catalogue is asked for again', calls(/catalog=1/).length === before + 1, calls(/catalog=1/).length);
    await openMenu(r);
    ok('  and the menu then lists the divisions, with no amber line',
      (await menuRows(r)).some(x => x.key === 'turf') && !(await shown(r, '#scopeWarn')));
    ok('no page errors', r.errors.length === 0, r.errors.join(' | '));
    await close(r);
  });

  // ── 3. The "Ask about" menu ───────────────────────────────────────────────
  await section('the Ask about menu', async () => {
    const p = await open();
    await p.click('#mathis-focus .mathis-scope');
    await p.waitForTimeout(150);
    const pop = await p.evaluate(() => {
      const x = document.getElementById('scopePop');
      return x && { hidden: x.hidden, role: x.getAttribute('role'), modal: x.getAttribute('aria-modal'), head: (document.getElementById(x.getAttribute('aria-labelledby')) || {}).textContent };
    });
    ok('"All divisions" opens the menu: a dialog headed "Ask about"', pop && !pop.hidden && pop.role === 'dialog' && pop.modal === 'true' && pop.head === 'Ask about', JSON.stringify(pop));
    ok('  the opener says it is open', (await p.$eval('#mathis-focus .mathis-scope', b => b.getAttribute('aria-expanded'))) === 'true');
    const rows = await menuRows(p);
    const by = k => rows.find(x => x.key === k) || {};
    ok('it lists All divisions, then exactly the divisions this login holds',
      JSON.stringify(rows.map(x => x.key)) === JSON.stringify([':all', 'turf', 'paving', 'kiewit', 'mansio', 'safety', ':library']), JSON.stringify(rows.map(x => x.key)));
    ok('  never a division the login lacks (the office role the catalogue left out, the figures\' extra division)',
      !rows.some(x => /office/i.test(x.name + x.sub)) && !(await p.$eval('#scopePop', x => /Sample Office/.test(x.textContent))));
    ok('  All divisions is the round choice, chosen', by(':all').type === 'radio' && by(':all').checked, JSON.stringify(by(':all')));
    ok('  Turf: "level 3 · 3 over budget"', by('turf').sub === 'level 3 · 3 over budget', by('turf').sub);
    ok('  Paving, whose figures failed: "level 1 · could not be read" (never a 0)', by('paving').sub === 'level 1 · could not be read', by('paving').sub);
    ok('  Kiewit: "level 2 · 2/5 POs awaiting delivery"', by('kiewit').sub === 'level 2 · 2/5 POs awaiting delivery', by('kiewit').sub);
    ok('  Mansio, with no figure: just its level', by('mansio').sub === 'level 3', by('mansio').sub);
    ok('  Safety, which a question cannot be narrowed to: greyed and not choosable',
      by('safety').disabled && /can.t be chosen/.test(by('safety').sub), JSON.stringify(by('safety')));
    ok('  each division\'s words are read with it (aria-describedby)', rows.filter(x => !x.key.startsWith(':')).every(x => x.described));
    ok('  "Search my documents first" is there', by(':library').name === 'Search my documents first' && by(':library').type === 'checkbox');
    const foot = await p.$eval('#scopePop .sc-foot', x => x.textContent);
    ok('  its foot says "Up to 3 divisions at a time" and when the figures are from', /Up to 3 divisions at a time/.test(foot) && /Figures as of \d/.test(foot), foot);
    const first = await active(p);
    ok('the focus goes into it, on the choice as it stands', /\|:all\|/.test(first), first);
    // The polite line is there, empty, from the start (never display:none,
    // which a screen reader may take as a line put in already written).
    const live0 = await p.evaluate(() => { const l = document.getElementById('scopeLive'); window.__live0 = l; return l && { t: l.textContent, display: getComputedStyle(l).display }; });
    ok('  its polite line is there from the start, empty and not hidden away', live0 && live0.t === '' && live0.display !== 'none', JSON.stringify(live0));
    // Tick Turf, with the keyboard.
    await p.focus('#scopePop input[data-k="turf"]');
    await p.keyboard.press('Space');
    await p.waitForTimeout(100);
    const live1 = await p.$eval('#scopeLive', x => ({ t: x.textContent, live: x.getAttribute('aria-live') }));
    ok('ticking Turf says, politely, what the next question is about', live1.live === 'polite' && live1.t === 'Your next question is about Turf Management.', JSON.stringify(live1));
    const same1 = await p.evaluate(() => ({ same: window.__live0 === document.getElementById('scopeLive'), connected: Boolean(window.__live0 && window.__live0.isConnected) }));
    ok('  said in the same polite line, changed in place (not a new one put in already written, which often goes unheard)', same1.same && same1.connected, JSON.stringify(same1));
    ok('  its tick is read out as on (a checked box)', await p.$eval('#scopePop input[data-k="turf"]', i => i.checked && i === document.activeElement));
    ok('  All divisions is no longer chosen', !(await p.$eval('#scopePop input[data-k=":all"]', i => i.checked)));
    const chips = await p.$$eval('#mathis-focus .mathis-chip', cs => cs.map(c => c.textContent.replace('×', '').trim()));
    ok('  the row shows the chip', JSON.stringify(chips) === '["Turf Management"]', JSON.stringify(chips));
    await p.check('#scopePop input[data-k="paving"]');
    await p.check('#scopePop input[data-k="kiewit"]');
    await p.click('#scopePop input[data-k="mansio"]');
    await p.waitForTimeout(100);
    const live2 = await p.$eval('#scopeLive', x => ({ t: x.textContent, cls: x.className }));
    ok('a fourth is refused, and the limit is said aloud', /Up to 3 divisions at a time/.test(live2.t) && !(await p.$eval('#scopePop input[data-k="mansio"]', i => i.checked)), JSON.stringify(live2));
    ok('  still in the same polite line, through every tick', await p.evaluate(() => window.__live0 === document.getElementById('scopeLive') && window.__live0.isConnected));
    ok('  three are kept', (await p.evaluate(() => window.Mathis.getFocus().divisions.map(d => d.key).join(','))) === 'turf,paving,kiewit');
    // Escape closes; the focus goes back to the control (now Change).
    await p.keyboard.press('Escape');
    await p.waitForTimeout(100);
    const back = await active(p);
    ok('Escape closes it, and the focus goes back to the control', (await p.$eval('#scopePop', x => x.hidden)) && /mathis-scope/.test(back), back);
    ok('  which now reads Change, and says it is closed', /Change/.test(back) && (await p.$eval('#mathis-focus .mathis-scope', b => b.getAttribute('aria-expanded'))) === 'false', back);
    // From Change: opens again, with the three ticked; untick two.
    await p.keyboard.press('Enter');
    await p.waitForTimeout(100);
    ok('Change opens it too (Enter), with the choice as it stands', await p.$eval('#scopePop input[data-k="turf"]', i => i.checked && !document.getElementById('scopePop').hidden));
    await p.uncheck('#scopePop input[data-k="paving"]');
    await p.uncheck('#scopePop input[data-k="kiewit"]');
    await p.check('#scopePop input[data-k=":library"]');
    await p.waitForTimeout(80);
    ok('  the documents tick joins the choice, and is said',
      /Turf Management, with your documents searched first/.test(await p.$eval('#scopeLive', x => x.textContent)));
    // Tab stays inside.
    for (let i = 0; i < 12; i++) await p.keyboard.press('Tab');
    ok('  Tab stays inside the menu', await p.evaluate(() => document.getElementById('scopePop').contains(document.activeElement)));
    await p.click('#scopePop .sc-done');
    await p.waitForTimeout(80);
    ok('Done closes it, the focus back on Change', (await p.$eval('#scopePop', x => x.hidden)) && /Change/.test(await active(p)));
    // A chip's name opens it too.
    await p.click('#mathis-focus .mathis-chip >> text=Turf Management');
    await p.waitForTimeout(80);
    ok('a chip opens it too', !(await p.$eval('#scopePop', x => x.hidden)));
    // A click outside closes it.
    await p.mouse.click(700, 120);
    await p.waitForTimeout(80);
    ok('  a click outside closes it', await p.$eval('#scopePop', x => x.hidden));
    // The choice goes out with the next question.
    await p.fill('#mathis-input', 'How are the budgets?');
    await p.click('#mathis-send');
    await p.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 5000 });
    const sent = S.asks[S.asks.length - 1] || {};
    ok('the next question goes out about Turf, documents first', JSON.stringify(sent.focus) === '{"divisions":["turf"],"library":true}', JSON.stringify(sent.focus));
    // All divisions again.
    await openMenu(p);
    await p.check('#scopePop input[data-k=":all"]');
    await p.uncheck('#scopePop input[data-k=":library"]');
    await p.keyboard.press('Escape');
    ok('  All divisions again: the row reads "All divisions"', (await p.$eval('#mathis-focus .mathis-scope', b => b.textContent)) === 'All divisions');
    await p.fill('#mathis-input', 'And overall?');
    await p.click('#mathis-send');
    await p.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 5000 });
    ok('  and the next question goes out with no focus', S.asks.length >= 2 && S.asks[S.asks.length - 1].focus === undefined, JSON.stringify(S.asks[S.asks.length - 1].focus));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);

    // The keyboard path from the prompt: one Tab stop opens it.
    const k = await open();
    await k.focus('#mathis-input');
    let steps = 0, at = '';
    for (; steps < 6; steps++) {
      await k.keyboard.press('Tab');
      at = await active(k);
      if (/mathis-scope/.test(at)) break;
    }
    ok('from the prompt, Tab reaches "All divisions" (one stop)', /mathis-scope/.test(at), at);
    await k.keyboard.press('Enter');
    await k.waitForTimeout(100);
    ok('  Enter opens the menu', !(await k.$eval('#scopePop', x => x.hidden)));
    const place = { pop: await rect(k, '#scopePop'), btn: await rect(k, '#mathis-focus .mathis-scope') };
    ok('  on a desk a popover by the control, not a sheet', place.pop && place.pop.w <= 440 && place.pop.b <= 900 && place.pop.y >= 0 && Math.abs(place.pop.x - place.btn.x) < 40, JSON.stringify(place));
    await shot(k, 'plain-desk-menu');
    await k.keyboard.press('Escape');
    await close(k);

    // The first-visit hint names no map.
    const h = await open({ hint: true });
    const hint = await h.$eval('#mathis-focus', r => r.textContent);
    ok('the first-visit hint says "choose divisions to narrow your question", never a map', /choose divisions to narrow your question/.test(hint) && !/map|tap a work area/i.test(hint), hint);
    await close(h);
  });

  // ── 4. The chats column ───────────────────────────────────────────────────
  await section('the chats column on a desk', async () => {
    const p = await open();
    const side = await p.evaluate(() => {
      const s = document.getElementById('drawer'), r = s && s.getBoundingClientRect();
      const bar = document.querySelector('.bar').getBoundingClientRect();
      return s && { tag: s.tagName, label: s.getAttribute('aria-label'), x: r.x, w: r.width, h: r.height, vis: getComputedStyle(s).visibility, barLeft: bar.left,
        col: document.getElementById('mathis-input').getBoundingClientRect() };
    });
    ok('the chats column is always shown on the left, 260 px, a nav named Chats',
      side && side.tag === 'NAV' && side.label === 'Chats' && side.x === 0 && Math.round(side.w) === 260 && side.vis === 'visible' && side.h === 900, JSON.stringify(side));
    ok('  the conversation is beside it, centred in the rest', side && side.barLeft >= 259 && Math.abs((side.col.x + side.col.width / 2) - (260 + (1440 - 260) / 2)) < 30, JSON.stringify(side && side.col));
    ok('  the bar has no History button on a desk (the column is there)', !(await shown(p, '#openHistory')));
    const heads = await p.$$eval('#threadLists .t-sec', hs => hs.filter(h => !h.hidden && h.getClientRects().length).map(h => h.firstChild.textContent.trim()));
    const month = new Date(S.now - 45 * DAY).toLocaleDateString('en-US', new Date(S.now - 45 * DAY).getFullYear() === new Date(S.now).getFullYear() ? { month: 'long' } : { month: 'long', year: 'numeric' });
    ok('the groups: Pinned, Today, Yesterday, Previous 7 days, Previous 30 days, the month, Shared with me',
      JSON.stringify(heads) === JSON.stringify(['Pinned', 'Today', 'Yesterday', 'Previous 7 days', 'Previous 30 days', month, 'Shared with me']), JSON.stringify(heads));
    const order = await p.$$eval('#threads > li[data-id]', lis => lis.map(li => Number(li.dataset.id)));
    ok('  each in the server\'s order (newest first)', JSON.stringify(order) === '[120,119,118,117,116,115]', JSON.stringify(order));
    ok('  the pinned one under Pinned', JSON.stringify(await p.$$eval('#threadsPinned > li[data-id]', l => l.map(x => Number(x.dataset.id)))) === '[110]');
    ok('  titles are text, never markup', (await p.evaluate(() => !window.__pwned && !document.querySelector('#threadLists img'))) && await p.evaluate(t => Array.from(document.querySelectorAll('.t-open')).some(b => b.textContent === t), HOSTILE));
    ok('  at its foot: Library, and What I can read for you', await shown(p, '#openLibrary') && await shown(p, '#access summary')
      && (await rect(p, '#openLibrary')).y > (await rect(p, '#threadLists')).y);
    // The search: instant, by title, and it says what it searches.
    const ph = await p.$eval('#chatQ', i => i.placeholder + ' | ' + i.getAttribute('aria-label'));
    ok('the search box says it searches chat titles (and, with part 2, what was said in them)', /title/i.test(ph), ph);
    await p.type('#chatQ', 'sample field');
    await p.waitForTimeout(60);
    const found = await p.$$eval('#threadLists li[data-id]', l => l.map(x => Number(x.dataset.id)));
    ok('  typing filters the listed chats by title at once', JSON.stringify(found) === '[110,120,118,301]', JSON.stringify(found));
    ok('  and says how many match, politely', /3|4 chats match/.test(await p.$eval('#chatFindLive', x => x.textContent)), await p.$eval('#chatFindLive', x => x.textContent));
    await p.fill('#chatQ', 'zzz nothing');
    // Part 2: the page asks the server what was said a moment later; this
    // stub answers without hits (an older server), so it stays a title filter.
    await p.waitForFunction(() => !document.getElementById('chatNoMatch').hidden, null, { timeout: 3000 }).catch(() => {});
    const none = await p.$eval('#chatNoMatch', x => ({ hidden: x.hidden, t: x.textContent }));
    ok('  nothing found: says so, and that only the listed chats\' titles are searched',
      !none.hidden && /titles/.test(none.t) && /listed/.test(none.t) && /not what was said/.test(none.t), JSON.stringify(none));
    await p.keyboard.press('Escape');
    await p.waitForTimeout(60);
    ok('  Escape clears it, every chat back', (await p.$eval('#chatQ', i => i.value)) === '' && (await p.$$('#threadLists li[data-id]')).length === 9);
    // Open a chat.
    await p.click('#threads > li[data-id="118"] .t-open');
    await p.waitForFunction(() => window.Mathis.threadId() === 118, null, { timeout: 4000 });
    ok('opening a chat reads it (?id=118) and shows it', calls(/id=118/).length === 1 && /Stand-in answer 118/.test(await p.$eval('#mathis-log', x => x.textContent)));
    ok('  its row is marked', await p.$eval('#threads > li[data-id="118"]', li => li.classList.contains('on')));
    ok('  the bar shows its title', (await p.$eval('#barTitle', x => x.textContent)) === 'Deliveries for Sample Field Job B');
    // Share.
    ok('  Share shows in the bar for it', await shown(p, '#shareThread'));
    await p.click('#shareThread');
    await p.waitForFunction(() => !document.getElementById('sharePop').hidden, null, { timeout: 4000 });
    ok('  Share opens the share form', await shown(p, '#sharePop'));
    await p.keyboard.press('Escape');
    await p.waitForTimeout(80);
    // Pin.
    await p.hover('#threads > li[data-id="116"]');
    const pinOp = await p.$eval('#threads > li[data-id="116"] .t-pin', b => Number(getComputedStyle(b).opacity));
    ok('a row\'s pin shows under the pointer', pinOp === 1, pinOp);
    await p.click('#threads > li[data-id="116"] .t-pin');
    await p.waitForFunction(() => document.querySelector('#threadsPinned > li[data-id="116"]'), null, { timeout: 4000 });
    ok('  pinning moves it to Pinned (POST pin)', S.calls.some(c => c.method === 'POST' && c.body && c.body.action === 'pin' && c.body.id === 116));
    // Delete.
    await p.hover('#threads > li[data-id="115"]');
    await p.click('#threads > li[data-id="115"] .t-del');
    await p.waitForFunction(() => !document.querySelector('#threadLists li[data-id="115"]'), null, { timeout: 4000 });
    ok('deleting a chat takes it away (DELETE ?id=115)', S.calls.some(c => c.method === 'DELETE' && /id=115/.test(c.url)));
    // The count of chats newly shared.
    const badge = await p.evaluate(() => { const b = document.getElementById('sharedBadge'); return b && { hidden: b.hidden, t: b.textContent }; });
    ok('the count of chats newly shared shows beside Shared with me', badge && !badge.hidden && badge.t === '1', JSON.stringify(badge));
    // The menu button that says the count on a phone is hidden on a desk:
    // the heading says it to a screen reader there.
    const heard = { heading: await p.getByRole('heading', { name: 'Shared with me, 1 new', exact: true }).count(),
      list: await p.getByRole('list', { name: 'Shared with me, 1 new', exact: true }).count() };
    ok('  and a screen reader hears it: the heading, and the list it names, say "Shared with me, 1 new"', heard.heading === 1 && heard.list === 1, JSON.stringify(heard));
    const shLi = await p.$eval('#threadsShared > li[data-id="301"]', li => li.textContent);
    ok('  a shared chat says who shared it, and that it is new', /test\.foreman\.two/.test(shLi) && /New/.test(shLi), shLi);
    await p.click('#threadsShared > li[data-id="301"] .t-open');
    await p.waitForFunction(() => /Stand-in shared answer/.test(document.getElementById('mathis-log').textContent), null, { timeout: 4000 });
    ok('  opening it shows it', true);
    // New chat.
    await p.click('#newThread');
    await p.waitForTimeout(150);
    ok('New chat starts a fresh conversation, the focus in the prompt', (await p.evaluate(() => window.Mathis.threadId())) == null
      && (await active(p)).startsWith('#mathis-input') && await shown(p, '#mathis-log .mathis-hello > h2'));
    // On a desk, the column's prompt sits under the greeting, mid-page.
    const mid = await p.evaluate(() => {
      const h = document.querySelector('#mathis-log .mathis-hello > h2').getBoundingClientRect();
      const i = document.getElementById('mathis-input').getBoundingClientRect();
      return { h: h.top, hb: h.bottom, i: i.top, ib: i.bottom, vh: innerHeight };
    });
    ok('  the empty conversation: the greeting, then the prompt, in the middle', mid.i > mid.hb && mid.i < mid.vh * 0.7 && mid.h > 100, JSON.stringify(mid));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);

    // A list that could not be read.
    const f = await open({ listFails: true });
    const line = await f.$eval('#threadsFailed', x => ({ hidden: x.hidden, t: x.textContent }));
    ok('a list that could not be read says so in the column', !line.hidden && /Could not read your conversations just now/.test(line.t), JSON.stringify(line));
    ok('  and never says there is nothing yet', await f.$eval('#threadsEmpty', x => x.hidden));
    await close(f);
  });

  // ── 5. The phone ──────────────────────────────────────────────────────────
  await section('390x844: the phone', async () => {
    const p = await open({ phone: true });
    const top = await p.evaluate(() => {
      const bar = document.querySelector('.bar').getBoundingClientRect();
      const h = document.querySelector('#mathis-log .mathis-hello > h2');
      const hr = h && h.getBoundingClientRect();
      // Anything drawn between the bar and the greeting.
      const between = Array.from(document.querySelectorAll('body *')).filter(e => {
        if (!e.getClientRects().length || e.closest('.bar') || e.closest('#drawer') || e.closest('#mathis-panel') || e.id === 'mathis-module' || e.closest('.drawer') || e.closest('.scrim')) return false;
        const r = e.getBoundingClientRect(), cs = getComputedStyle(e);
        return cs.visibility !== 'hidden' && r.width > 0 && r.height > 0 && r.bottom > bar.bottom && hr && r.top < hr.top && r.left < innerWidth && r.right > 0;
      }).map(e => e.tagName + '#' + e.id + '.' + e.className);
      return { barB: bar.bottom, barH: bar.height, h: hr && hr.top, between, sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth };
    });
    ok('nothing above the greeting but the bar', top.h != null && top.h > top.barB && top.between.length === 0, JSON.stringify(top));
    ok('  no sideways scroll', top.sw <= top.cw + 1, JSON.stringify(top));
    ok('the chats are behind the menu button (the column is not shown)', await shown(p, '#openHistory') && !(await shown(p, '#drawer')));
    const btn = await p.$eval('#openHistory', b => ({ label: b.getAttribute('aria-label'), w: b.getBoundingClientRect().width, h: b.getBoundingClientRect().height }));
    ok('  the menu button is named for the chats, with the count of new ones shared, big enough to tap',
      /^Chats, 1 new shared with you/.test(btn.label) && btn.w >= 36 && btn.h >= 36, JSON.stringify(btn));
    const badge = await p.evaluate(() => { const b = document.getElementById('historyBadge'); return { hidden: b.hidden, t: b.textContent, in: Boolean(b.closest('#openHistory')) }; });
    ok('  the count sits on it', !badge.hidden && badge.t === '1' && badge.in, JSON.stringify(badge));
    const brief = await p.evaluate(() => {
      const b = document.querySelector('.mathis-hello .mathis-brief');
      const t = b && b.querySelector('.mathis-brief-toggle, summary, button');
      return b && { h: (t || b).getBoundingClientRect().height, exp: t && t.getAttribute('aria-expanded'), text: (t || b).textContent.trim().slice(0, 60) };
    });
    ok('the morning line stays folded to one line', brief && brief.exp === 'false' && brief.h < 56, JSON.stringify(brief));
    await shot(p, 'plain-phone-start');
    // The drawer.
    await p.click('#openHistory');
    await p.waitForTimeout(300);
    const dr = await rect(p, '#drawer');
    ok('the menu button opens the chats as a drawer from the left', (await p.evaluate(() => document.body.classList.contains('history'))) && dr.x === 0 && dr.w <= 340 && dr.w >= 280, JSON.stringify(dr));
    ok('  the focus on its close button', (await active(p)).startsWith('#closeHistory'));
    ok('  New chat, the search, the groups and the foot are in it', await shown(p, '#newThread') && await shown(p, '#chatQ') && await shown(p, '#threadsPinnedHead'));
    await shot(p, 'plain-phone-chats');
    await p.keyboard.press('Escape');
    await p.waitForTimeout(300);
    ok('  Escape closes it, the focus back on the menu button', !(await p.evaluate(() => document.body.classList.contains('history'))) && (await active(p)).startsWith('#openHistory'));
    // Opening a chat from it closes it.
    await p.click('#openHistory');
    await p.waitForTimeout(300);
    await p.tap('#threads > li[data-id="119"] .t-open');
    await p.waitForFunction(() => window.Mathis.threadId() === 119, null, { timeout: 4000 });
    await p.waitForTimeout(300);
    ok('opening a chat from the drawer closes it', !(await p.evaluate(() => document.body.classList.contains('history'))));
    ok('  the pins and × show at rest on a touch screen', await p.evaluate(() => {
      const b = document.querySelector('#threads > li .t-del'); return Boolean(b) && Number(getComputedStyle(b).opacity) === 1;
    }));
    // The menu: a sheet from the foot.
    await p.tap('#mathis-focus .mathis-scope');
    await p.waitForTimeout(200);
    const sheet = await rect(p, '#scopePop');
    const vw = await p.evaluate(() => ({ w: document.documentElement.clientWidth, h: innerHeight }));
    ok('the Ask about menu is a sheet from the foot on a phone', sheet && Math.abs(sheet.b - vw.h) <= 1 && sheet.x === 0 && Math.abs(sheet.w - vw.w) <= 1, JSON.stringify({ sheet, vw }));
    ok('  with its scrim', await shown(p, '#scopeScrim'));
    await shot(p, 'plain-phone-menu');
    await p.tap('#scopePop .sc-done');
    await p.waitForTimeout(100);
    ok('  Done closes it', await p.$eval('#scopePop', x => x.hidden));
    const wide = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    ok('  still no sideways scroll', wide.sw <= wide.cw + 1, JSON.stringify(wide));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 5b. Found in review (each failed on the first build) ──────────────────
  // A chat shared with this person while the page stays open: on a desk no
  // button reads the list again (History's did), so the count read does.
  await section('a chat shared while the page is open comes into the column on a desk', async () => {
    const p = await open({ clock: true, theirs: () => [] });
    const lists = () => S.calls.filter(c => c.method === 'GET' && /^\/api\/ai\/mathis-module(\?windows=1)?$/.test(c.url)).length;
    const at0 = lists();
    const head0 = await shown(p, '#threadsSharedHead');
    S.theirs.push({ id: 303, owner: 'test.foreman.two', title: 'Sample shared question', sharedAt: new Date(S.now).toISOString(), pinned: false, isNew: true });
    await p.clock.fastForward(10 * 60000 + 1000);
    await p.waitForTimeout(600);
    const row = await shown(p, '#threadsShared li[data-id="303"]');
    const badge = await p.evaluate(() => { const b = document.getElementById('sharedBadge'); return { hidden: b.hidden, t: b.textContent }; });
    ok('after the 10-minute count read, the new shared chat is listed under Shared with me, with its count',
      !head0 && row && await shown(p, '#threadsSharedHead') && !badge.hidden && badge.t === '1', JSON.stringify({ head0, row, badge }));
    ok('  the list was read once more for it', lists() === at0 + 1, (at0) + ' -> ' + lists());
    // Another, counted within 30 s of that read (coming back to the tab):
    // the list waits out the rest of the 30 s, then is read once.
    S.theirs.push({ id: 304, owner: 'test.foreman.three', title: 'Another sample shared question', sharedAt: new Date(S.now).toISOString(), pinned: false, isNew: true });
    await p.clock.fastForward(6000);
    await p.evaluate(() => { window.__setHidden(true); window.__setHidden(false); });
    await p.waitForTimeout(400);
    const soon = { lists: lists(), row: await shown(p, '#threadsShared li[data-id="304"]'), count: calls(/shared=count/).length };
    ok('  a count read sooner than 30 s after the last list read does not read the list at once', soon.lists === at0 + 1 && !soon.row && soon.count >= 2, JSON.stringify(soon));
    await p.clock.fastForward(25000);
    await p.waitForTimeout(600);
    ok('  it reads it once the 30 s are up, and the second one is listed', lists() === at0 + 2 && await shown(p, '#threadsShared li[data-id="304"]'), String(lists()));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // The headings of sections with nothing under them.
  await section('headings with nothing under them are not shown', async () => {
    const one = now => [{ id: 201, title: 'Sample question one', questions: 1, updatedAt: new Date(now - 3600000).toISOString(), pinned: false }];
    const heads = p => p.evaluate(() => ['threadsPinnedHead', 'threadsSharedHead'].map(id => {
      const e = document.getElementById(id);
      return { id, hidden: e.hidden, display: getComputedStyle(e).display };
    }));
    const p = await open({ threads: one, theirs: () => [] });
    const d = await heads(p);
    ok('a desk, no pins and nothing shared: neither Pinned nor Shared with me is shown', d.every(h => h.hidden && h.display === 'none'), JSON.stringify(d));
    ok('  and no heading without its list for a screen reader', (await p.getByRole('heading', { name: /^(Pinned|Shared with me)/ }).count()) === 0);
    await close(p);
    const q = await open({ threads: one, theirs: () => [], phone: true });
    await q.click('#openHistory');
    await q.waitForTimeout(300);
    const ph = await heads(q);
    ok('the phone\'s drawer: neither shown either', ph.every(h => h.hidden && h.display === 'none'), JSON.stringify(ph));
    await close(q);
    const r = await open();
    await r.fill('#chatQ', 'zzz nothing');
    await r.waitForTimeout(80);
    const none = await heads(r);
    ok('a search that matches nothing: the Pinned and Shared with me headings go with their rows', none.every(h => h.display === 'none'), JSON.stringify(none));
    await r.fill('#chatQ', 'crew');
    await r.waitForTimeout(80);
    const crew = await heads(r);
    ok('  a search that matches only a chat of their own: no empty Pinned or Shared with me above it', crew.every(h => h.display === 'none'), JSON.stringify(crew));
    await close(r);
  });

  // The menu for a login with five divisions and the documents, at desk sizes.
  await section('the Ask about menu fits the window, a division a line, its foot in view', async () => {
    for (const vp of [[1440, 900], [1280, 800], [1024, 768], [900, 700]]) {
      const p = await open({ viewport: { width: vp[0], height: vp[1] } });
      await openMenu(p);
      await p.waitForTimeout(100);
      const m = await p.evaluate(() => {
        const pop = document.getElementById('scopePop'), pr = pop.getBoundingClientRect();
        const inView = s => { const e = pop.querySelector(s); if (!e) return false; const r = e.getBoundingClientRect(); return r.top >= pr.top - 0.5 && r.bottom <= pr.bottom + 0.5 && r.top >= 0 && r.bottom <= innerHeight; };
        return { done: inView('.sc-done'), limit: inView('.sc-foot span'), docs: inView('input[data-k=":library"]'), scrolls: pop.scrollHeight > pop.clientHeight + 1,
          rows: Array.from(pop.querySelectorAll('.sc-row')).filter(r => r.querySelector('input[data-k]:not([data-k^=":"])')).map(r => Math.round(r.getBoundingClientRect().height)) };
      });
      ok(`${vp[0]}x${vp[1]}: the whole menu shows — Done, the limit line and "Search my documents first" — with nothing to scroll`, m.done && m.limit && m.docs && !m.scrolls, JSON.stringify(m));
      ok(`  each division on one line (name, then its level and figure in grey)`, m.rows.length === 5 && m.rows.every(h => h < 40), JSON.stringify(m.rows));
      if (vp[0] === 1440) {
        const line = await p.evaluate(() => { const r = document.querySelector('#scopePop input[data-k="turf"]').closest('.sc-row'); const b = r.querySelector('b').getBoundingClientRect(), s = r.querySelector('.sc-t span').getBoundingClientRect(); return { sameLine: Math.abs(b.top - s.top) < 6, right: s.left > b.right }; });
        ok('  the grey words on the right of the name', line.sameLine && line.right, JSON.stringify(line));
      }
      await close(p);
    }
    // A window shorter than the menu: its rows scroll, the foot stays.
    const s = await open({ viewport: { width: 1280, height: 360 } });
    await openMenu(s);
    await s.waitForTimeout(100);
    const short = await s.evaluate(() => {
      const pop = document.getElementById('scopePop'), pr = pop.getBoundingClientRect();
      const d = pop.querySelector('.sc-done').getBoundingClientRect();
      return { scrolls: pop.scrollHeight > pop.clientHeight + 1, done: d.top >= pr.top && d.bottom <= pr.bottom + 0.5 && d.bottom <= innerHeight, top: pr.top, b: pr.bottom };
    });
    ok('a window shorter than the menu: its rows scroll and Done stays in view at its foot', short.scrolls && short.done, JSON.stringify(short));
    await s.evaluate(() => { document.getElementById('scopePop').scrollTop = 10000; });
    await s.waitForTimeout(50);
    const end = await s.evaluate(() => {
      const pop = document.getElementById('scopePop'), pr = pop.getBoundingClientRect();
      const lib = pop.querySelector('input[data-k=":library"]').getBoundingClientRect(), d = pop.querySelector('.sc-done').getBoundingClientRect();
      return { libAboveFoot: lib.bottom <= pop.querySelector('.sc-end').getBoundingClientRect().top + 0.5, done: d.bottom <= pr.bottom + 0.5 };
    });
    ok('  scrolled to the end, the last tick shows above the foot', end.libAboveFoot && end.done, JSON.stringify(end));
    await close(s);
  });

  // Three chosen where the chips and Change would not fit on the row.
  await section('three divisions chosen on a narrower desk or a phone fold into one button', async () => {
    const choose3 = async (p, tap) => {
      await (tap ? p.tap('#mathis-focus .mathis-scope') : p.click('#mathis-focus .mathis-scope'));
      await p.waitForFunction(() => !document.getElementById('scopePop').hidden);
      for (const k of ['turf', 'paving', 'kiewit']) await (tap ? p.tap('#scopePop input[data-k="' + k + '"]') : p.click('#scopePop input[data-k="' + k + '"]'));
      await p.keyboard.press('Escape');
      await p.waitForTimeout(300);
    };
    const row = p => p.evaluate(() => {
      const r = document.getElementById('mathis-focus'), b = r.querySelector('.mathis-scope');
      const rr = r.getBoundingClientRect(), br = b.getBoundingClientRect();
      return { chips: r.querySelectorAll('.mathis-chip').length, text: b.textContent, name: b.getAttribute('aria-label'), sw: r.scrollWidth, cw: r.clientWidth,
        inRow: br.left >= rr.left - 0.5 && br.right <= rr.right + 0.5, focused: document.activeElement === b };
    });
    for (const w of [900, 920, 940]) {
      const p = await open({ viewport: { width: w, height: 700 } });
      await choose3(p);
      const r = await row(p);
      ok(`${w}x700: nothing cut off — one button "Turf Management +2", whole on the row`, r.text === 'Turf Management +2' && r.chips === 0 && r.inRow && r.sw <= r.cw + 1, JSON.stringify(r));
      ok('  its name says all three, and the focus came back to it', r.name === 'Ask about: Turf Management, Paving, Kiewit Pinetree. Change what your questions are about' && r.focused, JSON.stringify(r));
      if (w === 900) {
        await p.keyboard.press('Enter');
        await p.waitForTimeout(100);
        ok('  it opens the menu, the three ticked', await p.evaluate(() => !document.getElementById('scopePop').hidden && ['turf', 'paving', 'kiewit'].every(k => document.querySelector('#scopePop input[data-k="' + k + '"]').checked)));
        await p.uncheck('#scopePop input[data-k="paving"]');
        await p.uncheck('#scopePop input[data-k="kiewit"]');
        await p.keyboard.press('Escape');
        await p.waitForTimeout(300);
        const one = await row(p);
        ok('  down to one, the chip and Change come back (they fit)', one.chips === 1 && one.text === 'Change' && one.inRow, JSON.stringify(one));
      }
      await close(p);
    }
    const wide = await open();
    await choose3(wide);
    const wr = await row(wide);
    ok('1440x900: there is room, so the three chips stay, with Change', wr.chips === 3 && wr.text === 'Change' && wr.inRow, JSON.stringify(wr));
    await close(wide);
    const ph = await open({ phone: true, viewport: { width: 360, height: 740 } });
    await choose3(ph, true);
    const pr = await row(ph);
    ok('360x740: one button "Turf +2", whole on the row, nothing scrolled out of view', pr.text === 'Turf +2' && pr.chips === 0 && pr.inRow && pr.sw <= pr.cw + 1, JSON.stringify(pr));
    ok('no page errors', ph.errors.length === 0, ph.errors.join(' | '));
    await close(ph);
  });

  // Forced colours (Windows high contrast) drop box-shadows: each keyboard
  // focus must still show.
  await section('forced colours: the keyboard focus shows on the controls', async () => {
    const p = await open();
    await p.emulateMedia({ forcedColors: 'active' });
    await p.fill('#mathis-input', 'A sample question');
    await p.keyboard.press('Tab');
    const ring = sel => p.evaluate(s => {
      const e = document.querySelector(s);
      if (!e) return { sel: s, missing: true };
      e.focus();
      const cs = getComputedStyle(e);
      return { sel: s, fv: e.matches(':focus-visible'), style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) || 0 };
    }, sel);
    const got = [];
    for (const sel of ['#newThread', '#chatQ', 'a.bar-divs', '#synced', '#mathis-send']) got.push(await ring(sel));
    await p.focus('#mathis-focus .mathis-scope');
    await p.keyboard.press('Enter');
    await p.waitForTimeout(100);
    got.push(await ring('#scopePop .sc-done'));
    const bad = got.filter(g => g.missing || !g.fv || g.style === 'none' || g.width < 1);
    ok('New chat, the chat search, a bar button, the synced time, Ask and the menu\'s Done each show an outline (forced colours paint it)', bad.length === 0, JSON.stringify(bad.length ? bad : got));
    await close(p);
  });

  // ── 6. What the site plan's own tests held that survives ──────────────
  // (scripts/test-mathis-neurons-page.js, retired with the map.)
  const ask = async (p, q) => {
    const n = S.asks.length;
    await p.fill('#mathis-input', q);
    await p.click('#mathis-send');
    await p.waitForFunction(() => window.Mathis && !window.Mathis.busy(), null, { timeout: 8000 }).catch(() => {});
    await p.waitForTimeout(150);
    return S.asks.length > n ? S.asks[S.asks.length - 1] : null;
  };
  const rowShown = p => shown(p, '#mathis-focus .mathis-scope');
  await section('a field-only login, an older server, figures a server does not give', async () => {
    let p = await open({ profile: 'field', noMap: true });
    ok('a field-only login: no "Ask about" row', !(await rowShown(p)));
    // (The widget's own ?probe=1, which says whether to offer the paperclip,
    // is not a read of the library, and is left as it was.)
    ok('  the library\'s list and the figures are never asked for', !S.requests.some(r => /mathis-library(?!\?probe=1$)|pulse=1/.test(r)), S.requests.filter(r => /library|pulse/.test(r)).join(' '));
    ok('  no synced time', !(await shown(p, '#synced')));
    let sent = await ask(p, 'My hours this week');
    ok('  a question goes with no focus', sent && !('focus' in sent), JSON.stringify(sent));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);

    p = await open({ oldServer: true, noMap: true });
    ok('an older server (no `narrows` in the catalogue): no row, as the answer would ignore a focus', !(await rowShown(p)));
    sent = await ask(p, 'Anything');
    ok('  and a question carries no focus', sent && !('focus' in sent), JSON.stringify(sent));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);

    p = await open({ pulse: '404', noMap: true });
    ok('figures answered 404 (a server with none to give): no synced time, nothing claimed', !(await shown(p, '#synced')));
    await openMenu(p);
    const rows = await menuRows(p);
    const turf = rows.find(r => r.key === 'turf') || {};
    ok('  the menu gives each division its level alone, no figure and no failure', turf.sub === 'level 3' && !rows.some(r => /could not be read|\d+ /.test(r.sub.replace(/^level \d/, ''))), JSON.stringify(rows.map(r => r.sub)));
    ok('  and choosing still works', await p.$eval('#scopePop input[data-k="turf"]', i => !i.disabled));
    await p.keyboard.press('Escape');
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await section('a hidden tab reads no figures; shown again it reads them at once', async () => {
    const p = await open({ clock: true, noMap: true });
    const n0 = calls(/pulse=1/).length;
    ok('the figures are read once at the start', n0 === 1, n0);
    await p.evaluate(() => window.__setHidden(true));
    await p.clock.runFor(5 * 60 * 1000 + 1000);
    await p.waitForTimeout(200);
    ok('a hidden tab reads none at the five minutes', calls(/pulse=1/).length === n0, calls(/pulse=1/).length);
    await p.evaluate(() => window.__setHidden(false));
    await p.waitForTimeout(300);
    ok('  shown again, it reads them at once', calls(/pulse=1/).length === n0 + 1, calls(/pulse=1/).length);
    await p.clock.runFor(5 * 60 * 1000 + 1000);
    await p.waitForTimeout(300);
    ok('  and again five minutes on, while in view', calls(/pulse=1/).length === n0 + 2, calls(/pulse=1/).length);
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await section('printing a conversation', async () => {
    const p = await open({ noMap: true });
    await openMenu(p);
    await p.check('#scopePop input[data-k="turf"]');
    await p.keyboard.press('Escape');
    await ask(p, 'Something to print');
    await p.emulateMedia({ media: 'print' });
    const r = await p.evaluate(() => ({
      row: getComputedStyle(document.getElementById('mathis-focus')).display,
      foot: getComputedStyle(document.querySelector('#mathis-module .mathis-foot')).display,
      side: getComputedStyle(document.getElementById('drawer')).display,
      bar: getComputedStyle(document.querySelector('.bar')).display,
      log: getComputedStyle(document.getElementById('mathis-log')).display,
    }));
    ok('the row by the prompt, the prompt, the chats column and the bar are not printed; the conversation is',
      r.row === 'none' && r.foot === 'none' && r.side === 'none' && r.bar === 'none' && r.log !== 'none', JSON.stringify(r));
    await p.emulateMedia({ media: 'screen' });
    ok('  on screen the row is back', await rowShown(p));
    await close(p);
  });

  await section('mixed versions: an older widget under the plain page, the page before over today\'s widget', async () => {
    if (!before('mathis.js')) { ok('the page and widget before the plain page (' + BEFORE + ') could be read from git', false); return; }
    let p = await open({ widget: 'before', noMap: true });
    ok('the widget from before, still cached under the plain page: the page runs, the chats column listed',
      (await p.$$('#threadLists li[data-id]')).length > 0 && await rowShown(p));
    await p.click('#mathis-focus .mathis-scope');
    await p.waitForTimeout(200);
    ok('  its own Change button opens the page\'s menu', !(await p.$eval('#scopePop', x => x.hidden)));
    await p.check('#scopePop input[data-k="turf"]');
    await p.keyboard.press('Escape');
    let sent = await ask(p, 'Old widget question');
    ok('  a question carries the choice and is answered', sent && JSON.stringify(sent.focus) === '{"divisions":["turf"]}'
      && /Stand-in answer/.test(await p.$eval('#mathis-log', x => x.textContent)), JSON.stringify(sent && sent.focus));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);

    // A page from before, opened again from a cache after this change: its
    // site plan file is gone (404), today's widget is served.
    p = await open({ page: 'before', noMap: true });
    ok('the page from before over today\'s widget, the site plan gone: the page runs, History lists the chats',
      await p.evaluate(() => Boolean(window.Mathis && window.Mathis.threadId)) && (await p.$$('#threads > li')).length > 0);
    sent = await ask(p, 'Question on the old page');
    ok('  a question is answered', sent && /Stand-in answer/.test(await p.$eval('#mathis-log', x => x.textContent)));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // The answer-speed change (PR 689) on the plain page: once the reads are
  // done the status line says "Working it out", in view between the bar and
  // the prompt box, and the chat box is free again the moment the answer
  // ends (the server no longer holds the end of the answer for the count of
  // chats shared with this person).
  for (const phone of [false, true]) {
    await section(`"Working it out" and the chat box after an answer, ${phone ? '390x844' : '1440x900'}`, async () => {
      const p = await open(Object.assign({ noMap: true }, phone ? { phone: true } : {}));
      S.hold = new Promise(r => { S.release = r; });
      const n = S.asks.length;
      await p.fill('#mathis-input', 'Which job has the biggest contract?');
      await p.click('#mathis-send');
      await p.waitForFunction(() => [...document.querySelectorAll('#mathis-log .mathis-note')].some(x => x.textContent === 'Working it out\u2026'),
        null, { timeout: 4000 }).catch(() => {});
      const st = await p.evaluate(() => {
        const note = [...document.querySelectorAll('#mathis-log .mathis-note')].pop();
        const r = note && note.getBoundingClientRect(), cs = note && getComputedStyle(note);
        const vv = window.visualViewport || { offsetTop: 0, height: innerHeight, width: innerWidth };
        return { text: note ? note.textContent : null, t: r && r.top - vv.offsetTop, b: r && r.bottom - vv.offsetTop, h: r && r.height,
          l: r && r.left, rr: r && r.right, vis: cs && cs.visibility, op: cs && Number(cs.opacity),
          box: document.getElementById('mathis-input').getBoundingClientRect().top - vv.offsetTop,
          bar: document.querySelector('nav.bar').getBoundingClientRect().bottom - vv.offsetTop, vw: vv.width,
          busy: window.Mathis.busy(), off: document.getElementById('mathis-send').disabled };
      });
      ok('the status line reads "Working it out\u2026" once the reads are done', st.text === 'Working it out\u2026', st.text);
      ok('  in view between the bar and the prompt box, at full strength', st.h > 0 && st.t >= st.bar - 1 && st.b <= st.box + 1
        && st.l >= 0 && st.rr <= st.vw + 1 && st.vis !== 'hidden' && st.op === 1, st);
      ok('  while the words are written the chat box waits (Ask is off)', st.busy && st.off, st);
      await shot(p, 'working-it-out-' + (phone ? 'phone' : 'desk'));
      const t0 = Date.now();
      S.release();
      await p.waitForFunction(() => !window.Mathis.busy() && !document.getElementById('mathis-send').disabled, null, { timeout: 4000 }).catch(() => {});
      const took = Date.now() - t0;
      const after = await p.evaluate(() => {
        const vv = window.visualViewport || { offsetTop: 0, height: innerHeight };
        const i = document.getElementById('mathis-input').getBoundingClientRect();
        return { busy: window.Mathis.busy(), active: document.activeElement && document.activeElement.id,
          notes: [...document.querySelectorAll('#mathis-log .mathis-note')].map(x => x.textContent),
          text: document.getElementById('mathis-log').textContent,
          inView: i.top - vv.offsetTop >= 0 && i.bottom - vv.offsetTop <= vv.height + 1 };
      });
      ok('the answer ends: the chat box is free again at once, the cursor back in it, in view',
        !after.busy && after.active === 'mathis-input' && after.inView && took < 2000, JSON.stringify({ took, active: after.active, inView: after.inView }));
      ok('  the status line is gone and the answer is there', !after.notes.some(t => /Working it out|Reading jobs|Thinking/.test(t))
        && /Stand-in answer, invented for this test\./.test(after.text), after.notes);
      await p.fill('#mathis-input', 'And the smallest?');
      await p.click('#mathis-send');
      await p.waitForFunction(() => window.Mathis && !window.Mathis.busy(), null, { timeout: 6000 }).catch(() => {});
      ok('  and the next question goes out and is answered', S.asks.length === n + 2
        && (await p.$eval('#mathis-log', x => x.textContent)).split('Stand-in answer, invented for this test.').length === 3, S.asks.length - n);
      ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    });
  }

  // What the greeting-room test held of the morning card, now that no
  // office is drawn over the greeting (test-mathis-greeting-room-browser.js,
  // retired with the map): it comes folded to one line; a click, Enter,
  // Space or a tap opens it and folds it again; opened it shows three lines
  // at the least and never reaches over the prompt box; the starting
  // questions are still reached; folded again the greeting is back where it
  // came; no sideways scroll.
  const SUM = '#mathis-module .mathis-hello .mathis-brief-sum';
  const card = p => p.evaluate(s => {
    const sum = document.querySelector(s);
    if (!sum) return null;
    const c = sum.closest('.mathis-brief'), body = document.getElementById(sum.getAttribute('aria-controls') || '');
    const r = e => { const x = e.getBoundingClientRect(); return { t: x.top, b: x.bottom, l: x.left, r: x.right, h: x.height }; };
    const box = document.getElementById('mathis-input'), h2 = document.querySelector('#mathis-module .mathis-hello h2');
    const shown = body && !body.hidden && getComputedStyle(body).display !== 'none';
    const lis = shown ? [...body.querySelectorAll('li')] : [];
    const br = shown ? body.getBoundingClientRect() : null;
    const chev = sum.querySelector('.mathis-brief-chev');
    return { exp: sum.getAttribute('aria-expanded'), controls: Boolean(body), shown, card: r(c), sum: r(sum), box: r(box), h2: r(h2),
      chev: chev ? r(chev) : null, lines: lis.length,
      visible: br ? lis.filter(li => { const x = li.getBoundingClientRect(); return x.top >= br.top - 1 && x.bottom <= br.bottom + 1; }).length : 0,
      sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth };
  }, SUM);
  for (const vp of [[1440, 900], [1280, 720], [1024, 768], [390, 844]]) {
    await section(`the morning card, ${vp[0]}x${vp[1]}`, async () => {
      const phone = vp[0] < 600;
      const p = await open(Object.assign({ noMap: true, briefLines: 20 }, phone ? { phone: true } : { viewport: { width: vp[0], height: vp[1] } }));
      await p.waitForSelector(SUM, { timeout: 5000 }).catch(() => {});
      const m0 = await card(p);
      ok('it comes folded to one slim line, a button naming its body (aria-controls), its chevron inside',
        m0 && m0.exp === 'false' && m0.controls && !m0.shown && m0.card.h <= 44 && m0.chev && m0.chev.l >= m0.card.l && m0.chev.r <= m0.card.r, JSON.stringify(m0));
      const steps = phone ? [['tap', 'true'], ['tap', 'false']] : [['click', 'true'], ['space', 'false'], ['enter', 'true'], ['click', 'false']];
      for (const [how, want] of steps) {
        if (how === 'tap') await p.tap(SUM);
        else if (how === 'click') await p.click(SUM);
        else { await p.focus(SUM); await p.keyboard.press(how === 'enter' ? 'Enter' : 'Space'); }
        await p.waitForTimeout(250);
        const m = await card(p);
        if (want === 'true') {
          ok(`${how} opens it: three lines at the least in view`, m && m.exp === 'true' && m.shown && m.visible >= 3, JSON.stringify(m && { exp: m.exp, visible: m.visible, lines: m.lines }));
          ok('  it never reaches over the prompt box', m && (m.card.t >= m.box.b - 0.5 || m.card.b <= m.box.t + 0.5), JSON.stringify(m && { card: m.card, box: m.box }));
          const reach = await p.evaluate(() => {
            const log = document.getElementById('mathis-log'), keep = log.scrollTop, se = document.scrollingElement, keepDoc = se.scrollTop;
            log.scrollTop = log.scrollHeight; se.scrollTop = se.scrollHeight;
            const s = [...document.querySelectorAll('#mathis-module .mathis-hello .mathis-sug')].pop();
            const r = s && s.getBoundingClientRect();
            const seen = !s || (r.top >= -1 && r.bottom <= innerHeight + 1);
            log.scrollTop = keep; se.scrollTop = keepDoc;
            return seen;
          });
          ok('  the starting questions are still reached (scrolled to)', reach);
        } else {
          ok(`${how} folds it again, the greeting back where it came`, m && m.exp === 'false' && !m.shown && Math.abs(m.h2.t - m0.h2.t) <= 2, JSON.stringify(m && { exp: m.exp, h2: m.h2.t, was: m0.h2.t }));
        }
        ok('  no sideways scroll', m && m.sw <= m.cw + 1, JSON.stringify(m && [m.sw, m.cw]));
      }
      ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    });
  }

  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
