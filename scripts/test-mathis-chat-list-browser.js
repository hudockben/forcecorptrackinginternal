#!/usr/bin/env node
'use strict';
/**
 * Every chat in one list, with search (Mathis, part 2): the Mathis page's
 * chats column (mathis.html) and the small window's "Full page" link
 * (mathis.js), in a real browser.
 *
 * Run: node scripts/test-mathis-chat-list-browser.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *
 * What it holds the page to:
 *   - the list it reads is the current one (?windows=1): Pinned on top, then
 *     the rest under their day headings; a chat started in a division page's
 *     small window carries that division's short name in a grey tag (none
 *     where the login no longer holds it), and it pins like any other;
 *   - "Show older" under the list while more are left: it reads the next 60
 *     (?windows=1&before=<the list's own value>) and adds them below, then
 *     goes; never shown while searching;
 *   - the search box filters the listed titles at once, as before, and a
 *     moment after typing stops asks the server (?search=) for the person's
 *     own chats whose words match: those not already listed come under
 *     "Found in your chats" with a few words around the match (text, never
 *     markup) and open on a press; nothing found says so; a search that
 *     fails says only the titles were searched; an older server (no hits)
 *     leaves it a title filter;
 *   - Rename: a pencil on each of the person's own rows; the box opens in the
 *     row with the title to edit; words the server refuses (a figure, "42k")
 *     come back underlined with why; a good title replaces the row's; on a
 *     test copy (renaming: false) the box says renaming is off there and
 *     has nothing to save; an older server's list (no `renaming`) has no
 *     pencil;
 *   - a window chat opened on the page carries on there, with no Share
 *     (sharing stays the page's own chats);
 *   - "Full page" in a division page's small window is the Mathis page with
 *     that window's chat (mathis.html?chat=<id>); the page opens it and takes
 *     ?chat out of the address; one that cannot be opened says so; reopened
 *     in the small window, a chat that went on on the Mathis page (a message
 *     with a wider division) is not replayed there: a new one starts, and
 *     says why; one that stayed in the window is replayed as before;
 *   - a phone (390 × 844): the tags, pencils and found chats fit the drawer,
 *     the pencil big enough to tap, nothing past the screen's edge;
 *   - the page still loads mathis.js?v=m41.
 *
 * Harness: a stub server serving the repository's own page and widget, and
 * answering /api/ai/mathis-module with invented chats (nothing here is
 * DataWatch data). It runs against whatever files sit beside it: copied into
 * a worktree of an older commit, it runs against that commit's page.
 */
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT = path.resolve(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, f));

const HOSTILE = '<img src=x onerror="window.__pwned=1">Sample <b>bold</b> words';
const GONE = 'This conversation isn\'t available.';
const RENAME_OFF = 'Renaming is off on this test copy.';
const NOW = Date.now();
const ago = days => new Date(NOW - days * 86400000).toISOString();

function firstPage() {
  const T = (id, title, days, o = {}) => Object.assign({ id, title, questions: 2, updatedAt: ago(days), pinned: false }, o);
  return [
    T(301, 'Sample Field Job A schedule', 0, { pinned: true }),
    T(302, 'Paving crew questions', 0.01, { window: true, division: 'paving', tag: 'Paving' }),
    T(303, 'Quarry loads question', 1, { window: true }),
    T(304, 'Which jobs start soon?', 3),
    T(305, HOSTILE, 4),
  ];
}
function olderPage() {
  const T = (id, title, days, o = {}) => Object.assign({ id, title, questions: 1, updatedAt: ago(days), pinned: false }, o);
  return [T(201, 'Stone deliveries for Sample Customer A', 45), T(202, 'Sample Supplier A orders', 50, { window: true, division: 'turf', tag: 'Turf' })];
}

function startStub() {
  const S = { calls: [], threads: firstPage(), older: olderPage(), renaming: true, oldServer: false, search: 'ok', searchDelay: 0, hits: [] };
  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const file = (res, body, type) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const readBody = req => new Promise(r => { let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => { try { r(JSON.parse(raw)); } catch { r(null); } }); });
  const all = () => S.threads.concat(S.older);
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname, sp = u.searchParams;
    if (p === '/api/ai/mathis-module') {
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      S.calls.push({ method: req.method, url: req.url, body });
      if (sp.get('catalog')) return json(res, 200, { fieldOnly: false,
        divisions: [{ division: 'turf', name: 'Turf Management', level: 'full', means: 'stand-in', narrows: true }],
        datasets: [{ key: 'jobs', label: 'Jobs', bestTier: 'full' }] });
      if (sp.get('pulse')) return json(res, 200, { asOf: new Date().toISOString(), divisions: [] });
      if (sp.get('sharedCount')) return json(res, 200, { conversations: 0 });
      if (req.method === 'POST') {
        if (body && body.action === 'rename') {
          if (S.oldServer) return json(res, 400, { error: 'Unknown action.' });
          if (!S.renaming) return json(res, 403, { error: RENAME_OFF });
          const t = all().find(x => x.id === body.id);
          if (!t) return json(res, 404, { error: GONE });
          const typed = String(body.title || '').trim();
          const m = /\d+k?/.exec(typed);
          if (m) return json(res, 400, { error: 'A title can\'t have numbers in it. Take out the underlined words.',
            refused: [{ start: m.index, end: m.index + m[0].length, text: m[0], kind: 'number' }], typed });
          t.title = typed;
          return json(res, 200, { ok: true, id: t.id, title: typed });
        }
        if (body && (body.action === 'pin' || body.action === 'unpin')) {
          const t = all().find(x => x.id === body.id);
          if (!t) return json(res, 404, { error: GONE });
          t.pinned = body.action === 'pin';
          return json(res, 200, { ok: true, id: t.id, pinned: t.pinned });
        }
        return json(res, 400, { error: 'Unknown action.' });
      }
      if (sp.has('search')) {
        if (S.oldServer) return json(res, 200, { threads: [] });
        const q = sp.get('search');
        const reply = () => (S.search === 'fail' ? json(res, 503, { error: 'Could not search your chats just now.' })
          : json(res, 200, { hits: S.hits.filter(h => !h.for || h.for === q).map(h => { const o = Object.assign({}, h); delete o.for; return o; }) }));
        if (S.searchDelay) { setTimeout(reply, S.searchDelay); return; }
        return reply();
      }
      const id = Number(sp.get('id'));
      if (id) {
        const t = all().find(x => x.id === id) || (id === 401 ? { id: 401, title: 'Runway base question', updatedAt: ago(70) }
          : id === 77 ? { id: 77, title: 'Paving window chat', updatedAt: ago(0), division: 'paving' }
          : id === 78 ? { id: 78, title: 'Paving window chat that went on on the page', updatedAt: ago(0), division: 'paving', wider: true } : null);
        if (!t) return json(res, 404, { error: 'Conversation not found.' });
        // Each message with the division it was asked in (part 2): 78 went
        // on on the Mathis page, with the page's reach ('all').
        const at = d => (t.division ? { division: d || t.division } : {});
        const msgs = [Object.assign({ role: 'user', content: 'Stand-in question ' + id, createdAt: t.updatedAt }, at()),
          Object.assign({ role: 'assistant', content: 'Stand-in answer ' + id + ' — not read from DataWatch.', createdAt: t.updatedAt }, at())];
        if (t.wider) msgs.push({ role: 'user', content: 'Stand-in page question ' + id, createdAt: t.updatedAt, division: 'all' },
          { role: 'assistant', content: 'Stand-in page answer ' + id + '.', createdAt: t.updatedAt, division: 'all' });
        return json(res, 200, { thread: { id, division: t.division || 'all', createdAt: t.updatedAt, updatedAt: t.updatedAt },
          messages: msgs, olderNotShown: false, turns: t.wider ? 2 : 1, share: null });
      }
      if (S.oldServer) return json(res, 200, { threads: S.threads.filter(t => !t.window).map(t => ({ id: t.id, title: t.title, questions: t.questions, updatedAt: t.updatedAt })) });
      if (sp.get('before')) return json(res, 200, { threads: S.older });
      const out = { threads: sp.get('windows') ? S.threads : S.threads.filter(t => !t.window).map(t => ({ id: t.id, title: t.title, questions: t.questions, updatedAt: t.updatedAt, pinned: t.pinned })),
        sharedWithMe: [], sharedUnseen: 0 };
      if (sp.get('windows')) { out.older = '1764583200000000_200'; out.renaming = S.renaming; }
      return json(res, 200, out);
    }
    if (p === '/api/ai/mathis-library') return json(res, 403, { error: 'No library for this login.' });
    if (p === '/mathis.html') return file(res, src('mathis.html'), 'text/html; charset=utf-8');
    if (p === '/division.html') return file(res, '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Paving</title>' +
      '<script>const DIVISION = \'paving\';</script><script src="mathis.js" defer></script></head><body><h1>Paving</h1></body></html>',
    'text/html; charset=utf-8');
    if (p === '/mathis.js') return file(res, src('mathis.js'), 'text/javascript; charset=utf-8');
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
    else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + (typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 700) : '')); }
  };
  const { server, S, base } = await startStub();
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  const browser = await chromium.launch(launch);
  const EXPECTED = /Failed to load resource: the server responded with a status of (400|403|404|503)/;

  async function open(o = {}) {
    S.threads = firstPage(); S.older = olderPage(); S.calls = [];
    S.renaming = o.renaming === undefined ? true : o.renaming;
    S.oldServer = Boolean(o.oldServer);
    S.search = o.search || 'ok'; S.searchDelay = o.searchDelay || 0; S.hits = o.hits || [];
    const ctx = await browser.newContext(Object.assign({ viewport: o.viewport || { width: 1280, height: 900 }, deviceScaleFactor: 1 },
      o.phone ? { isMobile: true, hasTouch: true } : {}));
    const p = await ctx.newPage();
    p.setDefaultTimeout(6000);
    p.errors = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.on('dialog', d => d.accept().catch(() => {}));
    await p.addInitScript(seed => {
      localStorage.setItem('fct_token', 'stand-in-token');
      localStorage.setItem('fct_user', JSON.stringify({ username: 'sample.user' }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
      if (seed) for (const [k, v] of Object.entries(seed)) sessionStorage.setItem(k, v);
    }, o.session || null);
    await p.goto(base + (o.path || '/mathis.html'));
    if (o.division) {
      await p.waitForFunction(() => window.Mathis && document.getElementById('mathis-launch'), null, { timeout: 8000 });
      return p;
    }
    await p.waitForFunction(() => window.Mathis && typeof window.Mathis.threadId === 'function'
      && document.querySelector('#mathis-module #mathis-panel'), null, { timeout: 8000 });
    const button = await p.$('#openHistory');
    if (button && await button.isVisible()) {
      await p.click('#openHistory');
      await p.waitForTimeout(300);
    }
    await p.waitForFunction(() => document.querySelectorAll('#threadLists li[data-id]').length > 0, null, { timeout: 6000 });
    return p;
  }
  const close = p => p.context().close();
  const ids = (p, sel) => p.$$eval(sel + ' > li[data-id]', lis => lis.map(li => Number(li.dataset.id)));
  const shown = (p, sel) => p.evaluate(s => { const e = document.querySelector(s); return Boolean(e && !e.hidden && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden'); }, sel);
  const text = (p, sel) => p.evaluate(s => { const e = document.querySelector(s); return e ? e.textContent : null; }, sel);
  const gets = re => S.calls.filter(c => c.method === 'GET' && re.test(c.url));
  const posts = () => S.calls.filter(c => c.method === 'POST').map(c => c.body);
  async function section(name, fn) {
    console.log('\n══════════ ' + name + ' ══════════');
    try { await fn(); } catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 5).join(' | ')); }
  }

  await section('the page', async () => {
    ok('mathis.html loads mathis.js?v=m41', /<script src="mathis\.js\?v=m41"/.test(String(src('mathis.html'))));
  });

  await section('the list: Pinned, the day headings, and the small window\'s chats', async () => {
    const p = await open();
    ok('the page reads the current list (?windows=1)', gets(/^\/api\/ai\/mathis-module\?windows=1$/).length >= 1, S.calls.map(c => c.url));
    ok('Pinned on top with the pinned chat', JSON.stringify(await ids(p, '#threadsPinned')) === '[301]' && await shown(p, '#threadsPinnedHead'));
    const days = await p.$$eval('#threads > li.t-day', l => l.map(x => x.textContent));
    ok('the rest under their day headings', JSON.stringify(days) === '["Today","Yesterday","Previous 7 days"]', days);
    ok('…in the server\'s order', JSON.stringify(await ids(p, '#threads')) === '[302,303,304,305]');
    const tag = await p.evaluate(() => {
      const t = document.querySelector('#threadLists li[data-id="302"] .t-div');
      if (!t) return null;
      const cs = getComputedStyle(t);
      const c = cs.color.match(/\d+/g).map(Number);
      return { text: t.textContent, spread: Math.max(...c) - Math.min(...c), afterTitle: t.previousElementSibling && t.previousElementSibling.classList.contains('t-open') };
    });
    ok('a Paving window chat carries a grey "Paving" tag after its title', tag && tag.text === 'Paving' && tag.spread < 40 && tag.afterTitle, tag);
    ok('…one whose division the login no longer holds, no tag; a page chat, none', !(await p.$('#threadLists li[data-id="303"] .t-div')) && !(await p.$('#threadLists li[data-id="301"] .t-div')));
    ok('titles are text, never markup', !(await p.evaluate(() => window.__pwned)) && !(await p.$('#threadLists img'))
      && (await text(p, '#threadLists li[data-id="305"] .t-open')) === HOSTILE);
    await p.hover('#threadLists li[data-id="302"]');
    await p.click('#threadLists li[data-id="302"] .t-pin');
    await p.waitForTimeout(150);
    ok('a window chat pins', JSON.stringify(posts().slice(-1)) === JSON.stringify([{ action: 'pin', id: 302 }]) && (await ids(p, '#threadsPinned')).includes(302));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await section('"Show older"', async () => {
    const p = await open();
    ok('under the list while more are left', await shown(p, '#threadsOlder') && (await text(p, '#threadsOlder')) === 'Show older');
    await p.click('#threadsOlder');
    await p.waitForFunction(() => document.querySelector('#threadLists li[data-id="201"]'), null, { timeout: 4000 });
    ok('it reads the next page with the list\'s own value', gets(/\?windows=1&before=1764583200000000_200$/).length === 1, S.calls.map(c => c.url));
    ok('…and adds those chats below, under their month', JSON.stringify((await ids(p, '#threads')).slice(-2)) === '[201,202]'
      && (await p.$$eval('#threads > li.t-day', l => l.map(x => x.textContent))).length >= 4);
    ok('…an older window chat with its tag too', (await text(p, '#threadLists li[data-id="202"] .t-div')) === 'Turf');
    ok('…and goes once none are left', !(await shown(p, '#threadsOlder')));
    await close(p);
    const q = await open();
    await q.fill('#chatQ', 'sample');
    await q.waitForTimeout(60);
    ok('never shown while searching', !(await shown(q, '#threadsOlder')));
    await close(q);
  });

  await section('search: titles at once, then what was said', async () => {
    const hits = [
      { id: 302, title: 'Paving crew questions', updatedAt: ago(0.01), snippet: 'Paving crew questions', window: true, division: 'paving', tag: 'Paving' },
      { id: 401, title: 'Runway base question', updatedAt: ago(70), snippet: '…the paving under the runway base goes down after the stone…', window: true, division: 'paving', tag: 'Paving' },
      { id: 402, title: 'Sample hostile hit', updatedAt: ago(80), snippet: HOSTILE },
    ];
    const p = await open({ hits, searchDelay: 500 });
    await p.fill('#chatQ', 'paving');
    await p.waitForTimeout(80);
    ok('typing filters the listed titles at once, before the server answers', JSON.stringify(await ids(p, '#threads')) === '[302]' && gets(/\?search=/).length === 0);
    await p.waitForFunction(() => document.querySelector('#threadsFound li[data-hit="401"]'), null, { timeout: 4000 });
    ok('a moment later it asks the server (?search=)', gets(/\?search=paving$/).length === 1, S.calls.map(c => c.url));
    ok('"Found in your chats": the chats not already listed', await shown(p, '#threadsFoundHead') && (await text(p, '#threadsFoundHead')) === 'Found in your chats'
      && JSON.stringify(await p.$$eval('#threadsFound > li', l => l.map(x => Number(x.dataset.hit)))) === '[401,402]');
    ok('…each with a few words around the match, and its window\'s division', (await text(p, '#threadsFound li[data-hit="401"] .t-snip')) === hits[1].snippet
      && (await text(p, '#threadsFound li[data-hit="401"] .t-div')) === 'Paving');
    ok('…text, never markup', !(await p.evaluate(() => window.__pwned)) && !(await p.$('#threadsFound img')) && (await text(p, '#threadsFound li[data-hit="402"] .t-snip')) === HOSTILE);
    ok('…and it says how many match', /3 chats match/.test(await text(p, '#chatFindLive')), await text(p, '#chatFindLive'));
    await p.click('#threadsFound li[data-hit="401"] .t-open');
    await p.waitForFunction(() => window.Mathis.threadId() === 401, null, { timeout: 4000 });
    ok('pressing one opens it', gets(/\?id=401&md=1$/).length === 1);
    S.hits = [];
    await p.fill('#chatQ', 'zzz nothing');
    await p.waitForFunction(() => !document.getElementById('chatNoMatch').hidden, null, { timeout: 4000 });
    ok('nothing found anywhere: says so', (await text(p, '#chatNoMatch')) === 'None of your chats has “zzz nothing” in its title or in what was said in it.', await text(p, '#chatNoMatch'));
    await close(p);

    const f = await open({ search: 'fail' });
    await f.fill('#chatQ', 'runway');
    await f.waitForFunction(() => /only the titles/.test(document.getElementById('chatSearchNote').textContent), null, { timeout: 4000 }).catch(() => {});
    ok('a search that fails says only the titles listed were searched', /only the titles listed were searched/.test(await text(f, '#chatSearchNote')), await text(f, '#chatSearchNote'));
    await close(f);

    const o = await open({ oldServer: true });
    await o.fill('#chatQ', 'zzz');
    await o.waitForTimeout(700);
    ok('an older server (no hits): a title filter, saying so', /not what was said in them/.test(await text(o, '#chatNoMatch')) && !(await shown(o, '#threadsFoundHead')), await text(o, '#chatNoMatch'));
    await close(o);
  });

  await section('Rename', async () => {
    const p = await open();
    await p.hover('#threadLists li[data-id="304"]');
    ok('a pencil on the person\'s own row, under the pointer', await shown(p, '#threadLists li[data-id="304"] .t-ren')
      && (await p.getAttribute('#threadLists li[data-id="304"] .t-ren', 'aria-label')) === 'Rename');
    await p.click('#threadLists li[data-id="304"] .t-ren');
    const box = await p.evaluate(() => { const i = document.querySelector('#threadLists li[data-id="304"] .t-rename-in'); return i && { value: i.value, focused: document.activeElement === i, max: i.maxLength }; });
    ok('the box opens in the row with the title to edit, focused, 80 at most', box && box.value === 'Which jobs start soon?' && box.focused && box.max === 80, box);
    await p.fill('#threadLists li[data-id="304"] .t-rename-in', 'Sample Field Job A at 42k');
    await p.keyboard.press('Enter');
    await p.waitForFunction(() => document.querySelector('#threadLists li[data-id="304"] .t-rename-typed u'), null, { timeout: 4000 });
    ok('Enter saves: POST { action: rename, id, title }', JSON.stringify(posts().slice(-1)) === JSON.stringify([{ action: 'rename', id: 304, title: 'Sample Field Job A at 42k' }]));
    const refused = await p.evaluate(() => {
      const row = document.querySelector('#threadLists li[data-id="304"]');
      const u = row.querySelector('.t-rename-typed u'), why = row.querySelector('.t-rename-why');
      return { u: u && u.textContent, all: row.querySelector('.t-rename-typed').textContent, why: why && why.textContent, role: why && why.getAttribute('role'),
        line: u && getComputedStyle(u).textDecorationLine, title: row.querySelector('.t-open').textContent };
    });
    ok('refused: the typed title with "42k" underlined, and why', refused.u === '42k' && refused.all === 'Sample Field Job A at 42k' && /underline/.test(refused.line)
      && /numbers/.test(refused.why) && refused.role === 'alert', refused);
    ok('…and the row keeps its title', refused.title === 'Which jobs start soon?');
    await p.fill('#threadLists li[data-id="304"] .t-rename-in', 'Start dates for the sample jobs');
    await p.click('#threadLists li[data-id="304"] .t-save');
    await p.waitForFunction(() => !document.querySelector('#threadLists li[data-id="304"] .t-rename'), null, { timeout: 4000 });
    ok('a good title replaces the row\'s, and the box closes', (await text(p, '#threadLists li[data-id="304"] .t-open')) === 'Start dates for the sample jobs');
    ok('…the focus back on the pencil', await p.evaluate(() => document.activeElement && document.activeElement.classList.contains('t-ren') && document.activeElement.closest('li').dataset.id === '304'));
    await p.hover('#threadLists li[data-id="302"]');
    await p.click('#threadLists li[data-id="302"] .t-ren');
    await p.keyboard.press('Escape');
    ok('Escape closes the box', !(await p.$('#threadLists li[data-id="302"] .t-rename')));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);

    const v = await open({ renaming: false });
    await v.hover('#threadLists li[data-id="304"]');
    await v.click('#threadLists li[data-id="304"] .t-ren');
    const off = await v.evaluate(() => { const b = document.querySelector('#threadLists li[data-id="304"] .t-rename'); return b && { text: b.textContent, input: Boolean(b.querySelector('input')), save: Boolean(b.querySelector('.t-save')) }; });
    ok('a test copy: the box says renaming is off there, with nothing to save', off && off.text.includes(RENAME_OFF) && !off.input && !off.save, off);
    ok('…and nothing was sent', posts().length === 0);
    await close(v);

    const o = await open({ oldServer: true });
    ok('an older server\'s list (no `renaming`): no pencil', !(await o.$('#threadLists .t-ren')));
    await close(o);
  });

  await section('a window chat on the page', async () => {
    const p = await open();
    await p.click('#threadLists li[data-id="301"] .t-open');
    await p.waitForFunction(() => window.Mathis.threadId() === 301, null, { timeout: 4000 });
    ok('a page chat opens with Share', await shown(p, '#shareThread'));
    await p.click('#threadLists li[data-id="302"] .t-open');
    await p.waitForFunction(() => window.Mathis.threadId() === 302, null, { timeout: 4000 });
    ok('a window chat opens here (it carries on with the page\'s reach), with no Share', !(await shown(p, '#shareThread')));
    await close(p);
  });

  await section('"Full page" from a division page\'s small window', async () => {
    const d = await open({ path: '/division.html', division: true });
    await d.click('#mathis-launch');
    await d.waitForTimeout(200);
    ok('with no chat yet: the Mathis page', (await d.getAttribute('.mathis-full', 'href')) === 'mathis.html'
      && /^full page$/i.test((await text(d, '.mathis-full')).trim()));
    await close(d);
    const w = await open({ path: '/division.html', division: true, session: { fct_mathis_thread_paving: '77' } });
    await w.click('#mathis-launch');
    await w.waitForTimeout(300);
    await w.waitForFunction(() => /Stand-in answer 77/.test(document.getElementById('mathis-log').textContent), null, { timeout: 4000 }).catch(() => {});
    const kept = await w.evaluate(() => ({ log: document.getElementById('mathis-log').textContent, id: window.Mathis.threadId() }));
    ok('reopened in the small window, a chat that stayed there is replayed (its words, still that chat)',
      /Stand-in question 77/.test(kept.log) && /Stand-in answer 77/.test(kept.log) && kept.id === 77, kept);
    ok('with the window\'s chat: mathis.html?chat=<its id>', (await w.getAttribute('.mathis-full', 'href')) === 'mathis.html?chat=77', await w.getAttribute('.mathis-full', 'href'));
    await w.click('.mathis-full');
    await w.waitForFunction(() => window.Mathis && typeof window.Mathis.threadId === 'function' && window.Mathis.threadId() === 77, null, { timeout: 8000 });
    ok('the Mathis page opens that chat', gets(/\?id=77&md=1$/).length >= 1);
    ok('…and takes ?chat out of the address', new URL(w.url()).pathname === '/mathis.html' && !new URL(w.url()).searchParams.has('chat'), w.url());
    ok('…a window chat, so no Share', !(await shown(w, '#shareThread')));
    await close(w);
    const v = await open({ path: '/division.html', division: true, session: { fct_mathis_thread_paving: '78' } });
    await v.click('#mathis-launch');
    await v.waitForFunction(() => /carried on on the full Mathis page/.test(document.getElementById('mathis-log').textContent), null, { timeout: 4000 }).catch(() => {});
    const wide = await v.evaluate(() => ({ log: document.getElementById('mathis-log').textContent, id: window.Mathis.threadId(),
      kept: sessionStorage.getItem('fct_mathis_thread_paving'), full: document.querySelector('.mathis-full').getAttribute('href') }));
    ok('one that went on on the Mathis page (a message asked there, division all): not replayed in the small window',
      !/Stand-in (page )?(question|answer) 78/.test(wide.log), wide.log);
    ok('…a new chat starts there, saying why, and the old one is not carried on',
      /That chat carried on on the full Mathis page, so a new one starts here\./.test(wide.log) && wide.id == null && !wide.kept && wide.full === 'mathis.html', wide);
    ok('no error on the page', v.errors.length === 0, v.errors);
    await close(v);
    const g = await open({ path: '/mathis.html?chat=999' });
    await g.waitForFunction(() => !document.getElementById('threadsNote').hidden, null, { timeout: 4000 });
    ok('one that cannot be opened says so above the list', (await text(g, '#threadsNote')) === 'That chat isn\'t available.', await text(g, '#threadsNote'));
    await close(g);
  });

  await section('a phone (390 × 844)', async () => {
    const hits = [{ id: 401, title: 'Runway base question', updatedAt: ago(70), snippet: '…the paving under the runway base goes down after the stone is placed and rolled by the crew…', window: true, division: 'paving', tag: 'Paving' }];
    const p = await open({ viewport: { width: 390, height: 844 }, phone: true, hits });
    const fit = await p.evaluate(() => {
      const side = document.querySelector('#threadLists').getBoundingClientRect();
      const bad = [...document.querySelectorAll('#threadLists li[data-id] > *')].filter(e => e.getClientRects().length && e.getBoundingClientRect().right > side.right + 1).map(e => e.className);
      const ren = document.querySelector('#threadLists li[data-id="304"] .t-ren').getBoundingClientRect();
      return { bad, renW: ren.width, renH: ren.height, renShown: Number(getComputedStyle(document.querySelector('#threadLists li[data-id="304"] .t-ren')).opacity) > 0.5,
        tag: Boolean(document.querySelector('#threadLists li[data-id="302"] .t-div')), wide: document.scrollingElement.scrollWidth };
    });
    ok('the tags and pencils fit the drawer, nothing past the screen\'s edge', fit.bad.length === 0 && fit.tag && fit.wide <= 390, fit);
    ok('…the pencil shown at rest and big enough to tap', fit.renShown && fit.renW >= 24 && fit.renH >= 24, fit);
    await p.fill('#chatQ', 'runway');
    await p.waitForFunction(() => document.querySelector('#threadsFound li[data-hit="401"]'), null, { timeout: 4000 });
    const hit = await p.evaluate(() => {
      const side = document.querySelector('#threadLists').getBoundingClientRect();
      const li = document.querySelector('#threadsFound li[data-hit="401"]');
      const sn = li.querySelector('.t-snip');
      return { right: li.getBoundingClientRect().right, side: side.right, snip: sn.getBoundingClientRect().height - parseFloat(getComputedStyle(sn).paddingTop) - parseFloat(getComputedStyle(sn).paddingBottom), line: parseFloat(getComputedStyle(sn).lineHeight),
        full: sn.scrollHeight, wide: document.scrollingElement.scrollWidth };
    });
    ok('a found chat fits too, its words kept to two lines', hit.right <= hit.side + 1 && hit.snip > 0 && hit.snip <= 2 * hit.line + 1
      && hit.full > hit.snip + 1 && hit.wide <= 390, hit);
    await p.fill('#chatQ', '');
    await p.waitForTimeout(80);
    await p.click('#threadLists li[data-id="304"] .t-ren');
    const rb = await p.evaluate(() => { const b = document.querySelector('#threadLists li[data-id="304"] .t-rename'); const s = document.querySelector('#threadLists').getBoundingClientRect(); return b && { right: b.getBoundingClientRect().right, side: s.right, wide: document.scrollingElement.scrollWidth }; });
    ok('the Rename box fits the drawer', rb && rb.right <= rb.side + 1 && rb.wide <= 390, rb);
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
