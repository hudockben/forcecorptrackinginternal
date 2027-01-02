#!/usr/bin/env node
'use strict';
/**
 * Pinned conversations in the Mathis page's chats column (mathis.html; a
 * drawer behind the menu button under 900 px), in a real browser.
 *
 * Run: node scripts/test-mathis-pins-page.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *      SHOTS=<folder> also saves preview pictures there, each marked as
 *      stand-in data on the picture and in its name.
 *
 * The owner's request (2026-12-17): "add the ability to pin a conversation".
 * What it holds the column to (PLAN-share §2, §8.3; the plain page, m38):
 *   - a nav named "Chats": a Pinned section on top, then the rest under
 *     their day headings, each in the server's order (newest first); with
 *     nothing pinned, no Pinned heading;
 *   - a pin button on every row: nothing at rest with a mouse (the Pinned
 *     heading says which are pinned), shown under the pointer or the
 *     keyboard, an outline, filled in the page's green when pinned; at least
 *     24 px square, and always shown on a touch screen;
 *   - pressing it pins or unpins (POST { action, id }) and moves the row; the
 *     keyboard reaches and works it, and the focus stays on that pin;
 *   - the 21st pin is refused in the server's sentence, shown above the
 *     lists; one no longer there says "This conversation isn't available."
 *     and the list is read again;
 *   - titles are text, never markup;
 *   - a phone (390 × 844): the pins shown at rest, big enough to tap,
 *     nothing past the drawer's edge;
 *   - an answer the server holds back from its owner (sharing PR 3: its
 *     words replaced, withheld: true beside it) opens as text like any
 *     other, and its conversation still pins;
 *   - both directions of an old copy: a server without pins (no `pinned`)
 *     leaves the drawer exactly as before; the page as it was before pins
 *     (2968cd7) still lists, opens and deletes against a server with them,
 *     the older pinned ones simply at the end of its list.
 *
 * Harness: a stub server serving the repository's own page and widget,
 * answering /api/ai/mathis-module per the pins contract with invented
 * conversations (nothing here is DataWatch data). It runs against whatever
 * files sit beside it: copied into a worktree of an older commit, it runs
 * against that commit's page.
 */
const path = require('path');
const http = require('http');
const fs   = require('fs');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, f));

// The page before pins, for an open tab that has not reloaded since.
const BEFORE_PINS = '2968cd7';
function gitShow(spec) {
  try { return execFileSync('git', ['show', spec], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return null; }
}

// ── Stand-in conversations (invented; newest first by updatedAt) ────────────
const HOSTILE = '<img src=x onerror="window.__pwned=1">Sample <b>bold</b> question';
const LIMIT = 20;
const FULL = 'You can pin up to 20 conversations. Unpin one first.';
const GONE = 'This conversation isn\'t available.';
const WITHHELD = 'This answer used information you can no longer open.';
function freshThreads() {
  const day = d => new Date(Date.UTC(2026, 11, d, 15, 0)).toISOString();
  const T = (id, title, d, pinned) => ({ id, title, questions: 2, updatedAt: day(d), pinned: Boolean(pinned) });
  return [
    T(108, 'PO totals for Northfield Park – Field 2', 16, true),
    T(107, 'Riverside Complex schedule', 15),
    T(106, 'Open POs with Acme Aggregates', 14),
    T(105, HOSTILE, 13, true),
    T(104, 'Crew hours on Field 2', 12),
    T(103, 'Which jobs start in January?', 9),
    // Older than the newest 60 on the real server, so last in its list.
    T(90, 'Stone deliveries, Sam T.\'s crew', 1, true),
  ];
}

const lum = c => {
  const m = String(c).match(/[\d.]+/g).map(Number);
  const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]);
};
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const WHITE = 'rgb(255, 255, 255)';
const GREEN = 'rgb(21, 128, 61)';      // #15803d, the page's --accent

// ── The stub server ─────────────────────────────────────────────────────────
function startStub() {
  const S = { threads: freshThreads(), calls: [], oldServer: false, extraPinned: 0, vanish: new Set(), holdList: false, held: [], withheld: new Set() };
  const OLD_PAGE = gitShow(BEFORE_PINS + ':mathis.html');
  S.oldPageAvailable = Boolean(OLD_PAGE && !/t-pin/.test(OLD_PAGE));
  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const file = (res, body, type) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const readBody = req => new Promise(r => { let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => { try { r(JSON.parse(raw)); } catch { r(null); } }); });
  const listed = () => S.threads.filter(t => !S.vanish.has(t.id)).map(t => {
    const o = { id: t.id, title: t.title, questions: t.questions, updatedAt: t.updatedAt };
    if (!S.oldServer) o.pinned = t.pinned;
    return o;
  });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname, sp = u.searchParams;
    if (p === '/api/ai/mathis-module') {
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      S.calls.push({ method: req.method, url: req.url, body, auth: req.headers.authorization || '', type: req.headers['content-type'] || '' });
      if (sp.get('catalog')) return json(res, 200, {
        fieldOnly: false,
        divisions: [{ division: 'turf', name: 'Turf Management', level: 'full', means: 'stand-in', narrows: true }],
        datasets: [{ key: 'jobs', label: 'Jobs', bestTier: 'full' }],
      });
      if (sp.get('pulse')) return json(res, 200, { asOf: new Date().toISOString(), divisions: [] });
      const id = Number(sp.get('id'));
      if (req.method === 'POST') {
        if (S.oldServer) return json(res, 405, { error: 'Method not allowed' });
        if (!body || (body.action !== 'pin' && body.action !== 'unpin')) return json(res, 400, { error: 'Unknown action.' });
        const t = S.threads.find(x => x.id === body.id && !S.vanish.has(x.id));
        if (!t) return json(res, 404, { error: GONE });
        if (body.action === 'pin' && !t.pinned) {
          const others = S.threads.filter(x => x.pinned).length + S.extraPinned;
          if (others >= LIMIT) return json(res, 409, { error: FULL });
        }
        t.pinned = body.action === 'pin';
        return json(res, 200, { ok: true, id: t.id, pinned: t.pinned });
      }
      if (req.method === 'DELETE') {
        if (!S.threads.some(x => x.id === id)) return json(res, 404, { error: 'Conversation not found.' });
        S.threads = S.threads.filter(x => x.id !== id);
        return json(res, 200, { ok: true, id });
      }
      if (id) {
        const t = S.threads.find(x => x.id === id);
        if (!t) return json(res, 404, { error: 'Conversation not found.' });
        // An answer its owner can no longer open comes as the server sends
        // it since sharing PR 3: its words replaced, withheld: true beside it.
        const answer = S.withheld.has(id)
          ? { role: 'assistant', content: WITHHELD, createdAt: t.updatedAt, withheld: true }
          : { role: 'assistant', content: 'Stand-in answer ' + id + ' — not read from DataWatch.', createdAt: t.updatedAt };
        return json(res, 200, { thread: { id, division: 'all', createdAt: t.updatedAt, updatedAt: t.updatedAt },
          messages: [{ role: 'user', content: 'Stand-in question ' + id, createdAt: t.updatedAt }, answer],
          olderNotShown: false });
      }
      // Held: answered later, with the list as it was when asked.
      const out = { threads: listed() };
      if (S.holdList) { S.holdList = false; S.held.push(() => json(res, 200, out)); return; }
      return json(res, 200, out);
    }
    if (p === '/api/ai/mathis-library') return json(res, 403, { error: 'No library for this login.' });
    if (p === '/mathis.html') return file(res, src('mathis.html'), 'text/html; charset=utf-8');
    if (p === '/old/mathis.html' && S.oldPageAvailable) return file(res, OLD_PAGE, 'text/html; charset=utf-8');
    if (p === '/mathis.js' || p === '/old/mathis.js') return file(res, src('mathis.js'), 'text/javascript; charset=utf-8');
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, S, base: 'http://127.0.0.1:' + server.address().port })));
}
module.exports = { startStub };

if (require.main === module) {
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
  main(chromium).catch(e => { console.error(e); process.exit(1); });
}

async function main(chromium) {
  let passed = 0, failed = 0;
  const ok = (l, c, d) => {
    if (c) { passed++; console.log('  ✓ ' + l); }
    else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
  };
  const { server, S, base } = await startStub();
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  const browser = await chromium.launch(launch);
  const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const EXPECTED = /Failed to load resource: the server responded with a status of (400|403|404|405|409|503)/;

  async function open(o = {}) {
    S.threads = freshThreads();
    if (o.setup) o.setup(S.threads);
    S.calls = [];
    S.oldServer = Boolean(o.oldServer);
    S.extraPinned = o.extraPinned || 0;
    S.vanish = new Set();
    S.withheld = new Set(o.withheld || []);
    S.holdList = false; S.held = [];
    const ctx = await browser.newContext(Object.assign({ viewport: o.viewport || { width: 1280, height: 900 }, deviceScaleFactor: 1 },
      o.phone ? { isMobile: true, hasTouch: true } : {}));
    const p = await ctx.newPage();
    p.setDefaultTimeout(5000);
    p.errors = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.on('dialog', d => d.accept().catch(() => {}));
    await p.addInitScript(() => {
      localStorage.setItem('fct_token', 'stand-in-token');
      localStorage.setItem('fct_user', JSON.stringify({ username: 'sample.user' }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
    });
    await p.goto(base + (o.page === 'old' ? '/old/mathis.html' : '/mathis.html'));
    await p.waitForFunction(() => window.Mathis && typeof window.Mathis.threadId === 'function'
      && document.querySelector('#mathis-module #mathis-panel'), null, { timeout: 8000 });
    if (o.drawer !== false) await openDrawer(p);
    return p;
  }
  const close = p => p.context().close();
  // From 900 px wide the column is always shown (no menu button); under
  // that it is a drawer opened from the bar (the page before pins: History).
  async function openDrawer(p) {
    const button = await p.$('#openHistory');
    if (button && await button.isVisible()) {
      await p.click('#openHistory');
      await p.waitForFunction(() => document.body.classList.contains('history') && document.querySelectorAll('#threads > li').length > 0, null, { timeout: 5000 });
      await p.waitForTimeout(250);   // the slide
    } else {
      await p.waitForFunction(() => document.querySelectorAll('#threads > li').length > 0, null, { timeout: 5000 });
    }
  }
  async function closeDrawer(p) {
    if (await p.evaluate(() => document.body.classList.contains('history'))) { await p.click('#closeHistory'); await p.waitForTimeout(250); }
  }
  const ids = (p, sel) => p.$$eval(sel + ' > li[data-id]', lis => lis.map(li => Number(li.dataset.id || 0)));
  const titles = (p, sel) => p.$$eval(sel + ' > li[data-id] .t-open', bs => bs.map(b => b.textContent));
  const TABLET = { width: 820, height: 900 };
  const shown = (p, id) => p.evaluate(i => { const e = document.getElementById(i); return Boolean(e && !e.hidden && e.getClientRects().length); }, id);
  const pin = (p, id) => p.locator(`#threadLists li[data-id="${id}"] .t-pin`);
  const pinState = (p, id) => p.evaluate(i => {
    const b = document.querySelector(`#threadLists li[data-id="${i}"] .t-pin`);
    if (!b) return null;
    const cs = getComputedStyle(b), svg = getComputedStyle(b.querySelector('svg')), r = b.getBoundingClientRect();
    return { pressed: b.getAttribute('aria-pressed'), on: b.classList.contains('on'), opacity: Number(cs.opacity), color: cs.color,
      fill: svg.fill, stroke: svg.stroke, w: r.width, h: r.height, label: b.getAttribute('aria-label'), title: b.title };
  }, id);
  const posts = () => S.calls.filter(c => c.method === 'POST').map(c => c.body);
  const listReads = () => S.calls.filter(c => c.method === 'GET' && /^\/api\/ai\/mathis-module(\?windows=1)?$/.test(c.url)).length;
  async function settle(p, n) {
    const t0 = Date.now();
    while (n != null && posts().length < n && Date.now() - t0 < 3000) await p.waitForTimeout(20);
    await p.waitForTimeout(120);
  }
  // A picture over stand-in data says so on the picture.
  async function shot(p, name) {
    if (!SHOTS) return;
    await p.evaluate(() => {
      const b = document.createElement('div');
      b.textContent = 'PREVIEW — STAND-IN DATA, NOT DATAWATCH';
      b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99;background:#facc15;color:#111;font:700 13px system-ui;text-align:center;padding:6px;letter-spacing:.04em';
      document.body.appendChild(b);
    });
    await p.screenshot({ path: path.join(SHOTS, name + '-stand-in-data.png') });
    await p.evaluate(() => document.body.lastChild.remove());
  }

  const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
  async function section(name, fn) {
    if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
    console.log('\n══════════ ' + name + ' ══════════');
    try { await fn(); } catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 5).join(' | ')); }
  }

  // ── 1. The sections ──────────────────────────────────────────────────────
  await section('the column: Pinned on top, then the rest by day', async () => {
    const p = await open();
    ok('the column is a nav named "Chats", always shown at 1280 px', (await p.getAttribute('#drawer', 'aria-label')) === 'Chats'
      && (await p.evaluate(() => document.getElementById('drawer').tagName)) === 'NAV' && await shown(p, 'drawer'));
    ok('a "Pinned" heading, then the pinned ones in the server\'s order',
      await shown(p, 'threadsPinnedHead') && (await p.textContent('#threadsPinnedHead')) === 'Pinned'
        && JSON.stringify(await ids(p, '#threadsPinned')) === '[108,105,90]', JSON.stringify(await ids(p, '#threadsPinned')));
    const dayHeads = await p.$$eval('#threads > li.t-day .t-sec', hs => hs.map(h => h.textContent));
    ok('…then the rest under their day headings, in the server\'s order',
      dayHeads.length >= 1 && JSON.stringify(await ids(p, '#threads')) === '[107,106,104,103]', JSON.stringify([dayHeads, await ids(p, '#threads')]));
    const order = await p.evaluate(() => {
      const at = el => el.getBoundingClientRect().top;
      return [at(document.getElementById('threadsPinnedHead')), at(document.getElementById('threadsPinned')), at(document.querySelector('#threads > li.t-day')), at(document.querySelector('#threads > li[data-id]'))];
    });
    ok('…drawn in that order, top to bottom', order.every((y, i) => i === 0 || y > order[i - 1]), JSON.stringify(order));
    ok('a title is text, never markup, in either section',
      (await titles(p, '#threadsPinned'))[1] === HOSTILE && !(await p.$('#threadLists img')) && !(await p.evaluate(() => window.__pwned)));
    const pinned = await pinState(p, 108), plain = await pinState(p, 107);
    ok('a pinned one\'s pin: pressed, filled in the page\'s green (shown under the pointer; the Pinned heading says it at rest)',
      pinned.pressed === 'true' && pinned.on && pinned.color === GREEN && pinned.fill === GREEN, JSON.stringify(pinned));
    await p.hover('#threadLists li[data-id="108"] .t-open');
    await p.waitForTimeout(60);
    ok('…shown under the pointer', (await pinState(p, 108)).opacity === 1, JSON.stringify(await pinState(p, 108)));
    ok('…and the green reads on white (at least 3:1 for an icon)', contrast(pinned.color, WHITE) >= 3, contrast(pinned.color, WHITE).toFixed(2));
    ok('an unpinned one\'s pin: not pressed, and nothing at rest', plain.pressed === 'false' && !plain.on && plain.opacity === 0, JSON.stringify(plain));
    ok('…at least 24 px square (28 here)', plain.w >= 24 && plain.h >= 24 && pinned.w >= 24, JSON.stringify([plain.w, plain.h]));
    ok('…named for a screen reader as a toggle: "Pin", pressed or not', plain.label === 'Pin' && pinned.label === 'Pin' && plain.title === 'Pin' && pinned.title === 'Unpin');
    await p.hover('#threadLists li[data-id="107"] .t-open');
    await p.waitForTimeout(60);
    const hovered = await pinState(p, 107);
    ok('under the pointer the row shows its pin as an outline (no fill)', hovered.opacity === 1 && hovered.fill === 'none' && hovered.stroke !== 'none',
      JSON.stringify(hovered));
    const heads = await p.evaluate(() => { const h = getComputedStyle(document.querySelector('#threads > li.t-day .t-sec')); const bg = getComputedStyle(document.getElementById('drawer')).backgroundColor; return { c: h.color, s: parseFloat(h.fontSize), bg }; });
    ok('the headings are small and quiet, readable on the column', heads.s < 13 && contrast(heads.c, heads.bg) >= 4.5, JSON.stringify(heads));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await shot(p, 'pins-column-1280');
    await close(p);
  });

  // ── 2. Pressing a pin ────────────────────────────────────────────────────
  await section('pressing a pin pins and unpins', async () => {
    // Under 900 px: the drawer, read again each time it is opened.
    const p = await open({ viewport: TABLET });
    await pin(p, 106).click();
    await settle(p, 1);
    const c = S.calls.find(x => x.method === 'POST');
    ok('a press sends { action: "pin", id } as JSON, with the sign-in',
      c && JSON.stringify(c.body) === JSON.stringify({ action: 'pin', id: 106 }) && c.auth === 'Bearer stand-in-token' && /application\/json/.test(c.type),
      JSON.stringify(c));
    ok('…its row moves into Pinned, in the server\'s order', JSON.stringify(await ids(p, '#threadsPinned')) === '[108,106,105,90]'
      && JSON.stringify(await ids(p, '#threads')) === '[107,104,103]', JSON.stringify([await ids(p, '#threadsPinned'), await ids(p, '#threads')]));
    const st = await pinState(p, 106);
    ok('…pressed and filled green', st.pressed === 'true' && st.on && st.fill === GREEN && st.opacity === 1, JSON.stringify(st));
    await pin(p, 106).click();
    await settle(p, 2);
    ok('pressing it again unpins it ({ action: "unpin" }) and it goes back among the days',
      JSON.stringify(posts()[1]) === JSON.stringify({ action: 'unpin', id: 106 }) && JSON.stringify(await ids(p, '#threads')) === '[107,106,104,103]'
        && (await pinState(p, 106)).pressed === 'false', JSON.stringify(posts()));
    // A double click: the second press waits for the first.
    const before = posts().length;
    await pin(p, 104).dblclick();
    await settle(p, before + 1);
    await p.waitForTimeout(200);
    ok('a double click sends one request: the second press waits for the first', posts().length === before + 1 && (await pinState(p, 104)).pressed === 'true',
      JSON.stringify(posts().slice(before)));
    // Unpin every one: the headings go, one list again.
    for (const id of [108, 105, 90, 104]) { const n = posts().length; await pin(p, id).click(); await settle(p, n + 1); }
    // A read of the list sent before a pin lands, answered after it, from
    // before it: the row stays where the pin put it.
    S.holdList = true;
    await p.click('#closeHistory');
    await p.waitForTimeout(250);
    await p.click('#openHistory');
    const t0 = Date.now();
    while (!S.held.length && Date.now() - t0 < 3000) await p.waitForTimeout(20);
    const n0 = posts().length;
    await pin(p, 103).click();
    await settle(p, n0 + 1);
    S.held.splice(0).forEach(f => f());
    await p.waitForTimeout(200);
    ok('a list read sent before a pin landed, answered after it, does not undo it on screen',
      (await ids(p, '#threadsPinned')).includes(103) && (await pinState(p, 103)).pressed === 'true', JSON.stringify(await ids(p, '#threadsPinned')));
    await p.click('#closeHistory');
    await p.waitForTimeout(250);
    await openDrawer(p);
    ok('…and the next read is the server\'s word again (still pinned there)', (await ids(p, '#threadsPinned')).includes(103));
    { const n = posts().length; await pin(p, 103).click(); await settle(p, n + 1); }
    ok('with nothing pinned the Pinned heading goes and every row is among the days, pins still offered',
      !(await shown(p, 'threadsPinnedHead')) && !(await shown(p, 'threadsPinned'))
        && (await ids(p, '#threads')).length === 7 && (await p.$$('#threads .t-pin')).length === 7);
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 3. The keyboard ──────────────────────────────────────────────────────
  await section('the keyboard reaches and works the pin', async () => {
    const p = await open({ viewport: TABLET });
    // From the drawer's search box, Tab walks the rows: open, pin, delete.
    await p.focus('#chatQ');
    let seen = [];
    for (let i = 0; i < 12; i++) {
      await p.keyboard.press('Tab');
      const a = await p.evaluate(() => { const e = document.activeElement; const li = e && e.closest('#threadLists li'); return li ? li.dataset.id + ':' + e.className : e && e.id; });
      seen.push(a);
      if (a === '107:t-pin') break;
    }
    ok('Tab reaches a row\'s pin, between its title and its delete', seen.includes('108:t-open') && seen.indexOf('108:t-pin on') === seen.indexOf('108:t-open') + 1
      && seen[seen.length - 1] === '107:t-pin', JSON.stringify(seen));
    const st = await pinState(p, 107);
    const ring = await p.evaluate(() => { const cs = getComputedStyle(document.activeElement); return { style: cs.outlineStyle, color: cs.outlineColor, w: parseFloat(cs.outlineWidth) }; });
    ok('…shown while it has the focus, with the page\'s green focus ring', st.opacity === 1 && ring.style === 'solid' && ring.color === GREEN && ring.w >= 2,
      JSON.stringify([st.opacity, ring]));
    await p.keyboard.press('Space');
    await settle(p, 1);
    ok('Space pins it', JSON.stringify(posts()[0]) === JSON.stringify({ action: 'pin', id: 107 }) && (await ids(p, '#threadsPinned')).includes(107));
    const focus = await p.evaluate(() => { const e = document.activeElement; const li = e && e.closest('#threadLists li'); return li && li.parentNode.id + ':' + li.dataset.id + ':' + e.classList.contains('t-pin') + ':' + e.getAttribute('aria-pressed'); });
    ok('…and the focus stays on its pin, now in Pinned and pressed', focus === 'threadsPinned:107:true:true', focus);
    await p.keyboard.press('Enter');
    await settle(p, 2);
    const back = await p.evaluate(() => { const e = document.activeElement; const li = e && e.closest('#threadLists li'); return li && li.parentNode.id + ':' + li.dataset.id + ':' + e.getAttribute('aria-pressed'); });
    ok('Enter unpins it, and the focus follows it back among the days', JSON.stringify(posts()[1]) === JSON.stringify({ action: 'unpin', id: 107 }) && back === 'threads:107:false', back);
    await p.keyboard.press('Escape');
    await p.waitForTimeout(250);
    ok('Escape still closes the drawer', !(await p.evaluate(() => document.body.classList.contains('history'))));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 4. Refusals ──────────────────────────────────────────────────────────
  await section('refusals: the 20-pin limit, and one no longer there', async () => {
    // Three pinned here, seventeen more elsewhere (older than any listed).
    const p = await open({ extraPinned: 17, viewport: TABLET });
    await pin(p, 107).click();
    await settle(p, 1);
    const note = await p.evaluate(() => { const n = document.getElementById('threadsNote'); const cs = getComputedStyle(n);
      return { shown: !n.hidden && n.getClientRects().length > 0, text: n.textContent, role: n.getAttribute('role'), color: cs.color,
        above: n.getBoundingClientRect().bottom <= document.getElementById('threadLists').getBoundingClientRect().top + 1 }; });
    ok('the 21st pin: "You can pin up to 20 conversations. Unpin one first." above the lists',
      note.shown && note.text === FULL && note.role === 'status' && note.above, JSON.stringify(note));
    ok('…readable on white', contrast(note.color, WHITE) >= 4.5, contrast(note.color, WHITE).toFixed(2));
    ok('…and the row stays among the days, unpressed', (await ids(p, '#threads')).includes(107) && (await pinState(p, 107)).pressed === 'false');
    await pin(p, 108).click();
    await settle(p, 2);
    ok('unpinning one clears the line', !(await shown(p, 'threadsNote')));
    await pin(p, 107).click();
    await settle(p, 3);
    ok('…and then the pin goes in', (await ids(p, '#threadsPinned')).includes(107));
    S.vanish.add(104);   // forgotten in another tab
    const reads = listReads();
    await pin(p, 104).click();
    await settle(p, 4);
    await p.waitForTimeout(150);
    ok('one forgotten elsewhere: "This conversation isn\'t available."', (await p.textContent('#threadsNote')) === GONE && await shown(p, 'threadsNote'));
    ok('…the list is read again and it is gone from the drawer', listReads() === reads + 1 && !(await ids(p, '#threads')).includes(104),
      JSON.stringify([reads, listReads(), await ids(p, '#threads')]));
    await p.click('#closeHistory');
    await p.waitForTimeout(250);
    await openDrawer(p);
    ok('opening the drawer again starts with no line', !(await shown(p, 'threadsNote')));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 5. Phone ─────────────────────────────────────────────────────────────
  await section('a phone: 390 × 844', async () => {
    const p = await open({ viewport: { width: 390, height: 844 }, phone: true });
    const all = await p.$$eval('#threadLists .t-pin', bs => bs.map(b => { const r = b.getBoundingClientRect(); return { o: Number(getComputedStyle(b).opacity), w: r.width, h: r.height }; }));
    ok('every row\'s pin is shown at rest (no hover on a touch screen)', all.length === 7 && all.every(x => x.o === 1), JSON.stringify(all.map(x => x.o)));
    ok('…each at least 24 px square to tap (32 here)', all.every(x => x.w >= 24 && x.h >= 24) && all.every(x => x.w >= 32), JSON.stringify(all[0]));
    const fit = await p.evaluate(() => {
      const d = document.getElementById('drawer').getBoundingClientRect();
      const vw = window.visualViewport ? window.visualViewport.width : window.innerWidth;
      const rows = [...document.querySelectorAll('#threadLists li')].map(li => {
        const r = li.getBoundingClientRect();
        // (a part not drawn, such as the time the day heading already says, has no box)
        const kids = [...li.children].filter(k => k.getClientRects().length).map(k => k.getBoundingClientRect());
        return { inside: r.left >= d.left - 0.5 && r.right <= d.right + 0.5 && kids.every(k => k.right <= r.right + 0.5 && k.left >= r.left - 0.5) };
      });
      const lists = document.getElementById('threadLists');
      return { d: { l: d.left, r: d.right }, vw, rows: rows.every(x => x.inside), sideways: lists.scrollWidth <= lists.clientWidth + 1 };
    });
    ok('nothing runs past the drawer: rows and their buttons inside it, no sideways scroll', fit.rows && fit.sideways && fit.d.r <= fit.vw + 1, JSON.stringify(fit));
    const box = await pin(p, 107).boundingBox();
    await p.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await settle(p, 1);
    ok('a tap pins', JSON.stringify(posts()[0]) === JSON.stringify({ action: 'pin', id: 107 }) && (await ids(p, '#threadsPinned')).includes(107));
    const del = await p.$$eval('#threadLists .t-del', bs => bs.every(b => Number(getComputedStyle(b).opacity) === 1));
    ok('…the delete × beside it still shown, as before', del);
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await shot(p, 'pins-drawer-390');
    await close(p);
  });

  // ── 6. A withheld answer (sharing PR 3) ─────────────────────────────────
  await section('a withheld answer opens as text, and its conversation still pins', async () => {
    const p = await open({ withheld: [107] });
    await p.click('#threadLists li[data-id="107"] .t-open');
    await p.waitForFunction(w => ((document.getElementById('mathis-log') || {}).textContent || '').includes(w), WITHHELD, { timeout: 4000 });
    const log = await p.textContent('#mathis-log');
    ok('the question and the withheld words are shown as they came', log.includes('Stand-in question 107') && log.includes(WITHHELD)
      && !log.includes('Stand-in answer 107'), log.slice(0, 300));
    await openDrawer(p);
    await pin(p, 107).click();
    await settle(p, 1);
    ok('its conversation still pins', JSON.stringify(posts()) === JSON.stringify([{ action: 'pin', id: 107 }])
      && JSON.stringify(await ids(p, '#threadsPinned')) === '[108,107,105,90]', JSON.stringify([posts(), await ids(p, '#threadsPinned')]));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 7. Old copies ────────────────────────────────────────────────────────
  await section('a server without pins: the drawer as before', async () => {
    const p = await open({ oldServer: true });
    ok('no pin buttons and no Pinned heading', !(await p.$('.t-pin')) && !(await shown(p, 'threadsPinnedHead'))
      && !(await shown(p, 'threadsPinned')));
    ok('one list, in the server\'s order', JSON.stringify(await ids(p, '#threads')) === '[108,107,106,105,104,103,90]', JSON.stringify(await ids(p, '#threads')));
    ok('nothing was sent but reads', !S.calls.some(c => c.method === 'POST'));
    await p.click('#threadLists li[data-id="107"] .t-open');
    await p.waitForFunction(() => /Stand-in answer 107/.test((document.getElementById('mathis-log') || {}).textContent || ''), null, { timeout: 4000 });
    ok('a conversation still opens', true);
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await section('the page from before pins, against a server with them', async () => {
    if (!S.oldPageAvailable) { console.log('  ~ skipped: ' + BEFORE_PINS + ' is not in this clone'); return; }
    const p = await open({ page: 'old' });
    const got = await p.$$eval('#threads > li .t-open', bs => bs.map(b => b.textContent));
    ok('it lists every conversation, in the server\'s order — the older pinned one at the end',
      got.length === 7 && got[0] === 'PO totals for Northfield Park – Field 2' && got[6] === 'Stone deliveries, Sam T.\'s crew', JSON.stringify(got));
    ok('…with no pin of its own, and the hostile title as text', !(await p.$('.t-pin')) && got[3] === HOSTILE && !(await p.evaluate(() => window.__pwned)));
    await p.click('#threads > li:nth-child(2) .t-open');
    await p.waitForFunction(() => /Stand-in answer 107/.test((document.getElementById('mathis-log') || {}).textContent || ''), null, { timeout: 4000 });
    ok('it opens one', true);
    await p.click('#openHistory');
    await p.waitForTimeout(250);
    await p.hover('#threads > li:nth-child(7)');
    await p.click('#threads > li:nth-child(7) .t-del');
    await p.waitForTimeout(250);
    ok('…and deletes one (the older pinned one)', S.calls.some(c => c.method === 'DELETE' && /id=90/.test(c.url)) && (await p.$$('#threads > li')).length === 6);
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
