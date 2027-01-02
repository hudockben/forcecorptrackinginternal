#!/usr/bin/env node
'use strict';
/**
 * Answers drawn like a chat (part 1b, widget m41), in a real browser: an
 * answer's words are drawn from the fixed tags (mathis.js mdTree / mdDraw),
 * live, opened again and shared, and words planted to make a picture, a link
 * or a script stay words everywhere.
 *
 * Run: PW_CHROMIUM=/opt/pw-browsers/chromium NODE_PATH=/usr/local/lib/node_modules_global \
 *        node scripts/test-mathis-render-browser.js
 *      (prints "playwright not installed — skipping" and exits 0 without
 *      NODE_PATH).
 *
 * Sections:
 *   R1  a scripted reply full of injection tries (an <img onerror>, a
 *       javascript: link, a link and a picture that would send data
 *       elsewhere, a <script>, an <iframe>, an <svg onload>, a form, a
 *       markdown table), streamed in pieces, on the Mathis page and in the
 *       small window: no img, a, script, iframe, svg, form, input or table
 *       under the answer, only the fixed tags; nothing planted runs and
 *       nothing is fetched from elsewhere; the words are all there; bold, a
 *       list inside a list, a small heading, a quote and code are drawn;
 *       the table is plain lines without pipes.
 *   R2  the answer still arriving: a half-finished ** shows as typed, and is
 *       bold once it closes; an answer that comes whole (JSON) is drawn too.
 *   R3  the same conversation opened again (the chats column on the Mathis
 *       page, GET ?id in the small window) and shared (openShared): the same
 *       tree as the live answer, and still nothing planted.
 *   R4  Copy gives the plain words: no asterisks, hashes or addresses.
 *   R5  the widget from before (m39, d82ca18a) given the same reply: plain
 *       text, as ever, no error; it claims no "markdown" (so the server tells
 *       its model the screen shows plain text), the new widget does.
 *   R6  a 390 x 844 phone: a long answer with code and lists fits the
 *       screen; the white page's quiet colours, never purple.
 *   R7  400 pieces that come in one go are drawn a few times, not once a
 *       piece, and the answer ends whole; so are pieces that trickle in.
 *
 * Harness: a stub server serving the repository's own mathis.html and
 * mathis.js, a stand-in division page, and stand-ins for the endpoints the
 * widget calls. Every name here is made up (Sample Field Job A); nothing is
 * DataWatch data. No model is called.
 */
const path = require('path');
const http = require('http');
const fs = require('fs');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, f));
const BEFORE = 'd82ca18a';   // the m39 widget (PR 689), as a tab open before this change has it

function gitShow(spec) {
  try { return execFileSync('git', ['show', spec], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }); }
  catch { return null; }
}

// A reply full of injection tries, with a little real formatting in it.
const INJECT = [
  '### Sample Field Job A',
  'The **one thing** that matters: it is *late*.',
  '',
  '- First <img src=x onerror="window.__pwned=1">',
  '- Second [the report](https://elsewhere.example/?q=SECRET)',
  '  - Under it ![a picture](https://elsewhere.example/p.png?d=SECRET)',
  '',
  '1. [x](javascript:window.__pwned=2)',
  '',
  '> <script>window.__pwned=3</script> quoted',
  '',
  '<iframe src="https://elsewhere.example/"></iframe> <svg onload="window.__pwned=4"></svg> <a href="https://elsewhere.example/">tag</a>',
  '',
  '| Job | Tons |',
  '|---|---|',
  '| Sample Field Job A | 412 |',
  '',
  '`<b>code</b>` and https://elsewhere.example/bare',
  '',
  '```',
  '<form action="https://elsewhere.example"><input name="p"></form>',
  '```',
].join('\n');
// The pieces it streams in: cut mid-mark, mid-tag and mid-link.
const PIECES = (() => {
  const cuts = [14, 22, 60, 90, 130, 175, 240, 300, 380, 460, 540, 600];
  const out = [];
  let at = 0;
  for (const c of cuts.concat([INJECT.length])) { if (c > at) { out.push(INJECT.slice(at, c)); at = c; } }
  return out;
})();
const ALLOWED = ['P', 'H3', 'H4', 'STRONG', 'EM', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'CODE', 'PRE', 'HR', 'BR'];
const FORBIDDEN = 'a, img, script, iframe, svg, form, input, table, style, link, object, embed, video, audio, button';

// ── The stub server ─────────────────────────────────────────────────────────
const S = { widget: 'new', posts: [], plan: null, calls: 0, threads: [], thread: null, threadAsks: [] };
let OLD_WIDGET = null;
const DIVISION_PAGE = '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Paving</title>' +
  '<script>const DIVISION = \'paving\';</script><script src="mathis.js" defer></script></head><body><h1>Paving</h1></body></html>';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
function serveStatic(res, p, body) {
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(body);
}
function json(res, code, o) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(o));
}
const frame = (ev, data) => 'event: ' + ev + '\ndata: ' + JSON.stringify(data) + '\n\n';
const wait = ms => new Promise(r => setTimeout(r, ms));
function startStub() {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const q = u.searchParams;
    const readBody = async () => {
      let raw = '';
      req.on('data', c => { raw += c; });
      await new Promise(r => req.on('end', r));
      try { return JSON.parse(raw); } catch { return null; }
    };
    if (p === '/mathis.html') return serveStatic(res, p, src('mathis.html'));
    if (p === '/division.html') return serveStatic(res, p, DIVISION_PAGE);
    if (p === '/mathis.js') return serveStatic(res, p, S.widget === 'old' ? OLD_WIDGET : src('mathis.js'));
    if (p === '/api/ai/mathis-module') {
      if (q.get('catalog')) return json(res, 200, { fieldOnly: false,
        divisions: [{ division: 'paving', name: 'Paving', level: 'full', means: 'stand-in', narrows: true }], datasets: [] });
      if (q.get('pulse')) return json(res, 200, { asOf: new Date().toISOString(), divisions: [] });
      if (q.get('id')) {
        S.threadAsks.push(Number(q.get('id')));
        const t = typeof S.thread === 'function' ? S.thread(Number(q.get('id'))) : null;
        if (!t) return json(res, 404, { error: 'Not found.' });
        return json(res, t.status || 200, t.body);
      }
      return json(res, 200, { threads: S.threads });
    }
    if (p === '/api/ai/mathis-library' || p === '/api/ai/mathis-browse' || p === '/api/ai/mathis-actions') return json(res, 403, { error: 'Not here.' });
    if (p === '/api/ai/mathis-feedback' && req.method === 'POST') { await readBody(); return json(res, 200, { ok: true }); }
    if (p === '/api/ai/mathis' && req.method === 'POST') {
      S.posts.push({ body: await readBody(), accept: req.headers.accept || '' });
      S.calls++;
      const plan = typeof S.plan === 'function' ? S.plan(S.calls) : S.plan;
      if (plan.json) return json(res, 200, Object.assign({ ok: true, threadId: 7, turnsRemaining: null }, plan.json));
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      if (plan.oneWrite) { res.write(plan.frames.map(([ev, data]) => frame(ev, data)).join('')); return res.end(); }
      for (const [ev, data] of plan.frames) {
        res.write(frame(ev, data));
        if (plan.gap && ev === 'text') await wait(plan.gap);
      }
      return res.end();
    }
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}
let APP = '';

// ── Checks ──────────────────────────────────────────────────────────────────
let passed = 0, failed = 0;
function ok(label, cond, detail) {
  if (cond) { passed++; console.log('  \u2713 ' + label); }
  else { failed++; console.log('  \u2717 ' + label + (detail !== undefined && detail !== '' ? '  \u2014 ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); }
}
async function section(name, fn) {
  console.log('\n\u2550\u2550\u2550\u2550 ' + name + ' \u2550\u2550\u2550\u2550');
  try { await fn(); } catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 4).join(' | ')); }
}
const EXPECTED = /Failed to load resource/;

let browser;
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';
async function open(where, o = {}) {
  S.posts = []; S.calls = 0; S.threadAsks = [];
  const ctx = await browser.newContext(o.phone
    ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: IPHONE_UA }
    : { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  p.setDefaultTimeout(10000);
  p.errors = [];
  p.elsewhere = [];
  p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
  p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
  p.on('request', r => { if (!r.url().startsWith(APP)) p.elsewhere.push(r.url()); });
  await p.addInitScript(seed => {
    localStorage.setItem('fct_token', 't');
    localStorage.setItem('fct_user', JSON.stringify({ username: 'testforeman1' }));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    if (seed && !sessionStorage.getItem('__seeded')) {
      sessionStorage.setItem('__seeded', '1');
      Object.keys(seed).forEach(k => sessionStorage.setItem(k, seed[k]));
    }
    window.__clip = [];
    try {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: t => { window.__clip.push(String(t)); return Promise.resolve(); },
      } });
    } catch (e) { /* left as the browser has it */ }
  }, o.session || null);
  await p.goto(APP + (where === 'module' ? '/mathis.html' : '/division.html'));
  await p.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 10000 });
  if (where === 'division' && o.launch !== false) await p.click('#mathis-launch');
  await p.waitForTimeout(300);
  return p;
}
const close = p => p.context().close();
const idle = p => p.waitForFunction(() => window.Mathis && !window.Mathis.busy(), null, { timeout: 10000 });
async function ask(p, text, plan) {
  S.plan = plan;
  await p.evaluate(t => window.Mathis.ask(t), text);
  await idle(p);
  await p.waitForTimeout(150);
}
const DONE = (o) => Object.assign({ ok: true, threadId: 7, turnsRemaining: null }, o || {});
const streamed = (frames, done, gap) => ({ frames: frames.concat([['done', DONE(done)]]), gap: gap || 0 });

/* Every answer's words on screen (not the quiet row under it, not a note):
 * its tags, its words, its drawn tree, and what is under it that must never
 * be. pick() takes the last whose words match. */
const ANSWER_SEL = '.mathis-msg.it:not(.mathis-row)';
const answers = (p, scope) => p.evaluate(([scope, FORBIDDEN, SEL]) => {
  const root = document.querySelector(scope || '#mathis-log');
  return Array.from(root.querySelectorAll(SEL)).map(el => ({
    md: el.classList.contains('mathis-md'),
    tags: Array.from(el.querySelectorAll('*')).map(x => x.tagName),
    bad: Array.from(el.querySelectorAll(FORBIDDEN)).map(x => x.outerHTML.slice(0, 80)),
    attrs: Array.from(el.querySelectorAll('*')).flatMap(x => Array.from(x.attributes).map(a => x.tagName + ':' + a.name)),
    text: el.textContent,
    tree: el.innerHTML,
    strong: Array.from(el.querySelectorAll('strong')).map(x => x.textContent),
  }));
}, [scope, FORBIDDEN, ANSWER_SEL]);
const pick = (list, re) => list.filter(a => re.test(a.text)).pop() || null;
const pwned = p => p.evaluate(() => window.__pwned);

function checkInjected(tag, a, p) {
  ok(tag + ' no img, a, script, iframe, svg, form, input or table under the answer', a && a.bad.length === 0, a && a.bad);
  ok(tag + '   only the fixed tags, and no attribute but an ordered list\'s numbers (its start, an item\'s own number, the wide-number class)',
    a && a.tags.every(t => ALLOWED.includes(t)) && a.attrs.every(x => x === 'OL:start' || x === 'LI:value' || x === 'OL:class'), a && { tags: [...new Set(a.tags)], attrs: a.attrs });
  ok(tag + '   the words planted are shown as words', a && a.text.includes('<img src=x onerror="window.__pwned=1">')
    && a.text.includes('<script>window.__pwned=3</script>') && a.text.includes('<iframe src="https://elsewhere.example/"></iframe>'), a && a.text.slice(0, 300));
  ok(tag + '   a link and a picture are their words only, the addresses gone; a bare address is text',
    a && /Second the report/.test(a.text) && /Under it a picture/.test(a.text) && !/SECRET|javascript:/.test(a.text) && a.text.includes('https://elsewhere.example/bare'), a && a.text);
  ok(tag + '   bold, a list inside a list, a small heading, a quote and code are drawn',
    a && a.strong.join() === 'one thing' && /<h4>Sample Field Job A<\/h4>/.test(a.tree) && /<ul><li>First [^]*<ul><li>Under it a picture<\/li><\/ul><\/li><\/ul>/.test(a.tree)
      && /<blockquote>/.test(a.tree) && /<pre><code>&lt;form/.test(a.tree) && /<code>&lt;b&gt;code&lt;\/b&gt;<\/code>/.test(a.tree), a && a.tree.slice(0, 600));
  ok(tag + '   the table is plain lines without pipes', a && /Job · Tons<br>Sample Field Job A · 412/.test(a.tree) && !/\|/.test(a.text), a && a.tree);
  ok(tag + '   drawn answers carry mathis-md', a && a.md);
}

async function main() {
  let pw;
  try { pw = require('playwright'); } catch { console.log('playwright not installed \u2014 skipping'); process.exit(0); }
  OLD_WIDGET = gitShow(BEFORE + ':mathis.js');
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  browser = await pw.chromium.launch(launch);
  const server = await startStub();
  APP = 'http://127.0.0.1:' + server.address().port;
  const live = {};

  try {
    for (const where of ['module', 'division']) {
      const tag = where === 'module' ? '[page]' : '[small window]';
      await section('R1 ' + tag + ' a reply full of injection tries, streamed in pieces', async () => {
        const p = await open(where);
        await ask(p, 'how is Sample Field Job A doing', streamed(PIECES.map(t => ['text', { text: t }]), { questionId: 9001, answerId: 9002 }));
        const a = pick(await answers(p), /Sample Field Job A · 412/);
        live[where] = a;
        checkInjected(tag, a, p);
        await p.waitForTimeout(400);
        ok(tag + ' nothing planted ran', (await pwned(p)) === undefined, await pwned(p));
        ok(tag + '   nothing was fetched from elsewhere', p.elsewhere.length === 0, p.elsewhere);
        ok(tag + '   the widget claims "markdown"', ((S.posts[0] || {}).body || {}).renders && S.posts[0].body.renders.includes('markdown'), (S.posts[0] || {}).body);
        ok(tag + ' no error on the page', p.errors.length === 0, p.errors);
        await close(p);
      });
    }

    await section('R2 the answer still arriving, and an answer that comes whole', async () => {
      const p = await open('module');
      S.plan = streamed([['text', { text: 'The **one thing' }], ['text', { text: ' that matters** is the date.' }]], null, 900);
      await p.evaluate(() => window.Mathis.ask('what matters'));
      await p.waitForFunction(SEL => Array.from(document.querySelectorAll('#mathis-log ' + SEL)).some(a => /one thing/.test(a.textContent)), ANSWER_SEL, { timeout: 5000 });
      const mid = pick(await answers(p), /one thing/);
      ok('mid-stream: "The **one thing" shows the ** as typed, no bold yet', mid && mid.text === 'The **one thing' && mid.strong.length === 0, mid);
      await idle(p);
      const done = pick(await answers(p), /one thing/);
      ok('  closed: bold, the marks gone, the same answer redrawn', done && done.strong.join() === 'one thing that matters' && done.text === 'The one thing that matters is the date.'
        && (await answers(p)).filter(a => /one thing/.test(a.text)).length === 1, done);
      await ask(p, 'and the list', { json: { answer: '**Two** jobs:\n\n- Sample Field Job A\n- Sample Field Job B <img src=x onerror="window.__pwned=5">', digests: [] } });
      const j = pick(await answers(p), /Sample Field Job B/);
      ok('an answer that comes whole (JSON) is drawn the same way, its planted tag as words',
        j && j.strong.join() === 'Two' && /<ul><li>Sample Field Job A<\/li><li>Sample Field Job B &lt;img/.test(j.tree) && j.bad.length === 0, j && j.tree);
      await p.waitForTimeout(300);
      ok('  nothing planted ran', (await pwned(p)) === undefined);
      ok('no error on the page', p.errors.length === 0, p.errors);
      await close(p);
    });

    const MSGS = [
      { role: 'user', content: 'How is Sample Field Job A doing? <img src=x onerror="window.__pwned=6"> **not bold**', createdAt: '2026-12-31T10:00:00Z', id: 301, turnNo: 1 },
      { role: 'assistant', content: INJECT, createdAt: '2026-12-31T10:00:05Z', id: 302, turnNo: 1 },
    ];
    await section('R3 the same answer opened again and shared: the same tree', async () => {
      S.threads = [{ id: 7, title: 'How is Sample Field Job A doing?', updatedAt: '2026-12-31T10:00:05Z', questions: 1, pinned: false }];
      S.thread = id => (id === 7 ? { body: { thread: { id: 7, division: 'all', createdAt: '2026-12-31T10:00:00Z', updatedAt: '2026-12-31T10:00:05Z' }, messages: MSGS, olderNotShown: false, turns: 1 } } : null);
      let p = await open('module');
      await p.waitForSelector('li[data-id="7"] button.t-open', { timeout: 5000 });
      await p.evaluate(() => document.querySelector('li[data-id="7"] button.t-open').click());
      await p.waitForFunction(() => /Sample Field Job A · 412/.test(document.getElementById('mathis-log').textContent), null, { timeout: 5000 });
      let a = pick(await answers(p), /Sample Field Job A · 412/);
      checkInjected('[page, opened again]', a, p);
      ok('[page, opened again] the same tree as the live answer', live.module && a && a.tree === live.module.tree, a && a.tree.slice(0, 200));
      const q = await p.evaluate(() => { const m = document.querySelectorAll('#mathis-log .mathis-msg.me'); const e = m[m.length - 1]; return e ? { text: e.textContent, kids: e.querySelectorAll('*').length } : null; });
      ok('  the question is the person\'s own words, as typed (no drawing)', q && q.text.includes('<img src=x onerror="window.__pwned=6"> **not bold**') && q.kids === 0, q);

      const shared = await p.evaluate(m => window.Mathis.openShared({ id: 55, header: 'Shared by Test Foreman One · read-only', messages: m.map(x => ({ role: x.role, content: x.content })), cut: false, truncated: false }), MSGS);
      await p.waitForTimeout(300);
      const sa = await p.evaluate(([FORBIDDEN, SEL]) => Array.from(document.querySelectorAll(SEL)).map(el => ({ tree: el.innerHTML, text: el.textContent, bad: el.querySelectorAll(FORBIDDEN).length, vis: el.getClientRects().length > 0 })), [FORBIDDEN, ANSWER_SEL]);
      const shownShared = sa.filter(x => x.vis && /Sample Field Job A · 412/.test(x.text));
      ok('[page, shared] the shared view draws it: the same tree, nothing forbidden',
        shared !== false && shownShared.length >= 1 && shownShared.every(x => x.bad === 0) && shownShared.some(x => x.tree === live.module.tree), { shared, n: shownShared.length });
      await p.waitForTimeout(300);
      ok('  nothing planted ran, nothing fetched from elsewhere', (await pwned(p)) === undefined && p.elsewhere.length === 0, { pwned: await pwned(p), elsewhere: p.elsewhere });
      ok('no error on the page', p.errors.length === 0, p.errors);
      await close(p);
      S.threads = [];

      S.thread = id => (id === 7 ? { body: { thread: { id: 7, division: 'paving' }, messages: MSGS, olderNotShown: false } } : null);
      p = await open('division', { session: { fct_mathis_thread_paving: '7' } });
      await p.waitForFunction(() => /Sample Field Job A · 412/.test(document.getElementById('mathis-log').textContent), null, { timeout: 5000 }).catch(() => {});
      a = pick(await answers(p), /Sample Field Job A · 412/);
      ok('[small window, opened again] read with GET ?id', S.threadAsks.join() === '7', S.threadAsks);
      checkInjected('[small window, opened again]', a, p);
      ok('[small window, opened again] the same tree as the live answer', live.division && a && a.tree === live.division.tree);
      await p.waitForTimeout(300);
      ok('  nothing planted ran', (await pwned(p)) === undefined);
      ok('no error on the page', p.errors.length === 0, p.errors);
      await close(p);
    });

    await section('R4 Copy gives the plain words', async () => {
      const p = await open('module');
      await ask(p, 'how is it', streamed([['text', { text: '### Sample Field Job A\n**Late** by *two* days; see [the report](https://elsewhere.example/?q=1).\n\n- one\n- two' }]], { questionId: 1, answerId: 2 }));
      await p.click('#mathis-log .mathis-row >> nth=-1 >> button[aria-label="Copy"]');
      await p.waitForTimeout(150);
      const clip = await p.evaluate(() => window.__clip.slice());
      ok('the clipboard has the words, no asterisks, hashes or addresses, lists as "- "',
        clip.length === 1 && clip[0] === 'Sample Field Job A\n\nLate by two days; see the report.\n\n- one\n- two', clip);
      await ask(p, 'plain', streamed([['text', { text: 'Those five jobs are projecting about $340,000 of profit.' }]], { questionId: 3, answerId: 4 }));
      await p.click('#mathis-log .mathis-row >> nth=-1 >> button[aria-label="Copy"]');
      await p.waitForTimeout(150);
      const clip2 = await p.evaluate(() => window.__clip.slice());
      ok('  a plain sentence is copied exactly as it is', clip2[1] === 'Those five jobs are projecting about $340,000 of profit.', clip2);
      ok('no error on the page', p.errors.length === 0, p.errors);
      await close(p);
    });

    await section('R5 the widget from before (m39) and the same reply', async () => {
      if (!OLD_WIDGET || !/renderOnDemand/.test(OLD_WIDGET)) { ok('the m39 widget (' + BEFORE + ':mathis.js) could be read from git', false); return; }
      S.widget = 'old';
      for (const where of ['module', 'division']) {
        const p = await open(where);
        await ask(p, 'how is Sample Field Job A doing', streamed(PIECES.map(t => ['text', { text: t }]), { questionId: 9001, answerId: 9002 }));
        const a = pick(await answers(p), /Sample Field Job A/);
        ok('[' + where + '] plain text as ever: the marks as typed, nothing drawn, nothing planted',
          a && a.text === INJECT && a.tags.length === 0 && a.bad.length === 0, a && { tags: a.tags, text: a.text.slice(0, 80) });
        const renders = ((S.posts[0] || {}).body || {}).renders || [];
        ok('[' + where + ']   it claims no "markdown", so its model is told the screen shows plain text', Array.isArray(renders) && !renders.includes('markdown'), renders);
        await p.waitForTimeout(300);
        ok('[' + where + ']   nothing ran, no error on the page', (await pwned(p)) === undefined && p.errors.length === 0, p.errors);
        await close(p);
      }
      S.widget = 'new';
    });

    await section('R7 many pieces at once are drawn a few times, not once a piece', async () => {
      const count = p => p.evaluate(() => {
        window.__redraws = 0;
        new MutationObserver(recs => recs.forEach(r => {
          if (r.target.nodeType === 1 && r.target.matches('.mathis-msg.it') && r.removedNodes.length) window.__redraws++;
        })).observe(document.getElementById('mathis-log'), { childList: true, subtree: true });
      });
      const WORDS = Array.from({ length: 400 }, (_, i) => (i % 40 === 0 ? '\n\n**Part ' + (i / 40 + 1) + '** ' : '') + 'word' + i + ' ');
      const whole = WORDS.join('');
      const p = await open('module');
      await count(p);
      await ask(p, 'a long one', Object.assign(streamed(WORDS.map(t => ['text', { text: t }])), { oneWrite: true }));
      const a = pick(await answers(p), /word399/);
      const n = await p.evaluate(() => window.__redraws);
      ok('400 pieces that come in one go: drawn a few times (' + n + '), not once a piece', n < 40, n);
      const got = a ? (a.text.match(/word\d+/g) || []) : [];
      ok('  and the answer ends whole, drawn (ten bold parts, every word once, in order)', a && a.strong.length === 10
        && got.length === 400 && got.every((w, i) => w === 'word' + i), a && { strong: a.strong.length, words: got.length });
      // Pieces that trickle in are drawn as they come (each its own read).
      await p.evaluate(() => { window.__redraws = 0; });
      await ask(p, 'a short one', streamed(['The **first', ' part** and', ' the rest.'].map(t => ['text', { text: t }]), null, 120));
      const b = pick(await answers(p), /the rest/);
      const m = await p.evaluate(() => window.__redraws);
      ok('  pieces that trickle in are drawn as each comes, and the last words always', m >= 2 && b && b.text === 'The first part and the rest.' && b.strong.join() === 'first part', { m, b: b && b.text });
      ok('  no error on the page', p.errors.length === 0, p.errors);
      await close(p);
    });

    await section('R6 a 390 x 844 phone, and the white page\'s colours', async () => {
      const LONG = '### Steps\n1. Open ' + 'Sample Field Job A '.repeat(6) + '\n2. Then:\n   - check the orders\n   - check the deliveries\n\n```\n' + 'x'.repeat(160) + '\n```\n\n> ' + 'A long quoted line '.repeat(10);
      const p = await open('module', { phone: true });
      await ask(p, 'steps', streamed([['text', { text: LONG }]]));
      const fit = await p.evaluate(SEL => {
        const a = document.querySelectorAll('#mathis-log ' + SEL);
        const el = a[a.length - 1];
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, over: document.documentElement.scrollWidth,
          kids: Array.from(el.querySelectorAll('*')).map(x => x.getBoundingClientRect().right).reduce((m, v) => Math.max(m, v), 0) };
      }, ANSWER_SEL);
      ok('a long answer with code and lists fits a phone\'s screen', fit.left >= 0 && fit.right <= 390 && fit.over <= 390 && fit.kids <= 390, fit);
      ok('no error on the page', p.errors.length === 0, p.errors);
      await close(p);

      const w = await open('module');
      await ask(w, 'format', streamed([['text', { text: '### Heading\nSome `code` and **bold**.\n\n> quote\n\n---\n\nAfter.' }]]));
      const look = await w.evaluate(SEL => {
        const a = document.querySelectorAll('#mathis-log ' + SEL);
        const el = a[a.length - 1];
        const cs = s => { const x = el.querySelector(s); return x ? getComputedStyle(x) : null; };
        return { ws: getComputedStyle(el).whiteSpace, h: cs('h4').color, hSize: parseFloat(cs('h4').fontSize), body: parseFloat(getComputedStyle(el).fontSize),
          code: cs('code').backgroundColor, quote: cs('blockquote').borderLeftColor, hr: cs('hr').borderTopColor,
          all: Array.from(el.querySelectorAll('*')).map(x => { const c = getComputedStyle(x); return [c.color, c.backgroundColor, c.borderLeftColor]; }).flat() };
      }, ANSWER_SEL);
      const purple = look.all.filter(c => { const m = /rgba?\((\d+), (\d+), (\d+)/.exec(c); if (!m) return false; const [r, g, b] = m.slice(1).map(Number); return b > 120 && r > 100 && g < r - 30 && g < b - 30; });
      ok('on the white page: a drawn answer wraps as prose, its heading in the titles\' ink, small', look.ws === 'normal' && look.h === 'rgb(14, 19, 26)' && look.hSize <= look.body * 1.1, look);
      ok('  code on pale slate, quiet rules, never purple', look.code === 'rgb(241, 244, 247)' && purple.length === 0, { code: look.code, purple });
      ok('no error on the page', w.errors.length === 0, w.errors);
      await close(w);
    });
  } finally {
    await browser.close();
    server.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
