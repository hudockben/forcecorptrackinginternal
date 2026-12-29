#!/usr/bin/env node
'use strict';
/**
 * "This morning" in the browser (widget m30): the Mathis page's card above
 * the starting questions, and the floating window's card on a division page.
 *
 * Run: PW_CHROMIUM=/opt/pw-browsers/chromium node scripts/test-mathis-briefing-browser.js
 *      (skips cleanly when playwright is not installed)
 *
 * What it holds the widget to:
 *   - the window: on the first open of the office's day for that division,
 *     one GET ?briefing=1&division=<d>, the card under the greeting,
 *     collapsed to one line, opened by a tap; the day remembered in
 *     localStorage by company, user, division and day, a '1' and never a
 *     figure; not drawn by itself again that day (a "This morning" button
 *     opens it), and back the next office day (23:30 Eastern is still the
 *     same day); "Hide on this device" stops it drawing by itself on this
 *     device only, and the button still opens it to turn it back on;
 *   - the Mathis page: the card above the starting questions, folded to one
 *     line ("This morning · 6 to look at · 1 could not be read", m30: the
 *     owner's choice, 2026-12-28), a tap opens it to every division and the
 *     person's own lines; "as of" and Refresh (fresh=1), which keeps it
 *     open; redrawn starting questions do not read it again;
 *   - the floating window's card is the same, element for element, as the
 *     widget before the fold drew it (b890c322), folded and opened;
 *   - an Ask button fills the prompt with the line's question and sends
 *     nothing;
 *   - every word on the card is text: a hostile name (markup in a job name)
 *     stays letters, at desk width and at 390×844, with no sideways scroll;
 *   - a reply with no `briefing` field (an older server answers ?briefing=1
 *     with the conversation list) draws nothing, sets nothing and is not
 *     asked again at every open; an older widget (cb7223c7) never calls the
 *     route at all;
 *   - "Could not be read just now" for a line that failed; "Nothing waiting
 *     on you this morning." when there is nothing;
 *   - the app's green and slate, never purple.
 *
 * Harness: a stub server serving the repository's own page and widget, the
 * Mathis endpoints answered with invented figures. All names are invented.
 */
const path = require('path');
const http = require('http');
const fs   = require('fs');
const { execSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, f));

const BASE_COMMIT = 'cb7223c70fd3521a02d914ca99021d37e54a1b1d';
let OLD_WIDGET = null;
try { OLD_WIDGET = execSync(`git show ${BASE_COMMIT}:mathis.js`, { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }).toString('utf8'); }
catch { OLD_WIDGET = null; }
// The widget just before the Mathis page's card was folded to one line (m29,
// live when the owner chose the fold): the floating window's card must be
// drawn exactly as it drew it.
const PRE_FOLD_COMMIT = 'b890c322c237d5fc76c73b0402d27765a58751c1';
let PRE_FOLD_WIDGET = null;
try { PRE_FOLD_WIDGET = execSync(`git show ${PRE_FOLD_COMMIT}:mathis.js`, { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }).toString('utf8'); }
catch { PRE_FOLD_WIDGET = null; }

const HOSTILE = '<img src=x onerror="window.__pwned=1">Sample Field Job A';
const b64u = o => Buffer.from(JSON.stringify(o)).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const TOKEN = `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u({ userId: 41, username: 'testuser41', companyCode: 'TC' })}.stand-in-signature`;

function briefing(over = {}) {
  return Object.assign({
    asOf: '2026-12-16T11:52:00.000Z',
    today: '2026-12-16', prev: '2026-12-15', prevLabel: 'Tue Dec 15', division: null,
    sections: [
      { division: 'turf', name: 'Turf Management', unreadable: [], lines: [
        { key: 'noDaily', text: 'No daily entry for Tue Dec 15 on 2 of 9 jobs in progress', ask: 'Which Turf Management jobs in progress have no daily entry for Tue Dec 15?' },
        { key: 'deadlines', text: 'Deadlines in the next 7 days: 3', ask: 'What Turf Management deadlines are due in the next 7 days?' },
        { key: 'posAwaiting', text: 'POs with no delivery logged: 6', ask: 'Which Turf Management purchase orders have no delivery logged yet?' },
      ] },
      { division: 'scheduler', name: 'Scheduler', unreadable: ['time off today'], lines: [
        { key: 'crewedToday', text: 'Jobs crewed today: 6', ask: 'Who is booked on which job today?' },
      ] },
    ],
    own: { unreadable: [], lines: [
      { key: 'timesheetDrafts', text: '1 timesheet draft not sent', ask: 'Which of my timesheet entries are still drafts?' },
      { key: 'sharedNew', text: '2 conversations newly shared with you' },
    ] },
    empty: false,
  }, over);
}
const ONE_DIVISION = () => briefing({ division: 'turf', sections: [briefing().sections[0]],
  own: { unreadable: [], lines: [briefing().own.lines[0]] } });

function startStub() {
  const S = { brief: briefing(), oldServer: false, oldWidget: false, briefs: [], posts: [], status: 200, delay: 0 };
  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const file = (res, body, type) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p === '/api/ai/mathis-module') {
      const sp = u.searchParams;
      if (sp.get('catalog')) return json(res, 200, { fieldOnly: false,
        divisions: [{ division: 'turf', name: 'Turf Management', level: 'basic', means: 'stand-in', narrows: true }],
        datasets: [{ key: 'jobs', label: 'Jobs', bestTier: 'basic' }] });
      if (sp.get('pulse')) return json(res, 200, { asOf: new Date().toISOString(), divisions: [] });
      if (sp.has('briefing')) {
        S.briefs.push({ division: sp.get('division'), fresh: sp.get('fresh'), auth: req.headers.authorization || '' });
        // Answered as things stand when the reply goes (S.delay ms on).
        const answer = () => {
          if (S.oldServer) return json(res, 200, { threads: [] });
          return json(res, S.status, S.status === 200 ? { briefing: typeof S.brief === 'function' ? S.brief(sp) : S.brief } : { error: 'x' });
        };
        return S.delay ? setTimeout(answer, S.delay) : answer();
      }
      return json(res, 200, { threads: [] });
    }
    if (p === '/api/ai/mathis-library') return json(res, 403, { error: 'No library for this login.' });
    if (p === '/api/ai/mathis' && req.method === 'POST') { S.posts.push(req.url); return json(res, 200, { answer: 'stand-in' }); }
    if (p === '/mathis.html') return file(res, src('mathis.html'), 'text/html; charset=utf-8');
    if (p === '/division.html') return file(res, '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Turf</title><script>const DIVISION = \'turf\';</script><script src="mathis.js" defer></script></head>' +
      '<body style="margin:0;background:#0f1115;color:#e6e6e6;font-family:system-ui"><h1 style="padding:16px">Turf</h1></body></html>',
      'text/html; charset=utf-8');
    if (p === '/mathis.js') return file(res, S.oldWidget === 'prefold' ? PRE_FOLD_WIDGET : S.oldWidget ? OLD_WIDGET : src('mathis.js'), 'text/javascript; charset=utf-8');
    if (p === '/mathis-neurons.js') return file(res, src('mathis-neurons.js'), 'text/javascript; charset=utf-8');
    // A real field page (timesheet.html), with what it asks of the server
    // answered empty: its own styles are what the card has to hold up under.
    if (p === '/timesheet.html') return file(res, src('timesheet.html'), 'text/html; charset=utf-8');
    if (p.startsWith('/_vercel/')) return file(res, '', 'text/javascript');
    if (p.startsWith('/api/data/')) {
      const k = p.slice(10);
      if (k === '_batch') return json(res, 200, { values: {} });
      if (k === '_keys') return json(res, 200, { ids: [] });
      return json(res, 200, { value: null, updatedAt: null });
    }
    if (p.startsWith('/api/')) return json(res, 200, {});
    const TYPES = { '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
    const f = path.join(ROOT, decodeURIComponent(p));
    if (TYPES[path.extname(f)] && f.startsWith(ROOT + path.sep) && fs.existsSync(f) && fs.statSync(f).isFile()) return file(res, fs.readFileSync(f), TYPES[path.extname(f)]);
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, S, base: 'http://127.0.0.1:' + server.address().port })));
}

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }

(async () => {
  let passed = 0, failed = 0;
  const ok = (l, c, d) => {
    if (c) { passed++; console.log('  ✓ ' + l); }
    else { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + (typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 600) : '')); }
  };
  const { server, S, base } = await startStub();
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  const browser = await chromium.launch(launch);
  const EXPECTED = /Failed to load resource: the server responded with a status of (403|404|500|503)/;
  const DAY1 = Date.parse('2026-12-16T15:00:00Z');      // Wednesday, 10:00 Eastern
  const DAY1_LATE = Date.parse('2026-12-17T04:30:00Z'); // 23:30 Eastern, still the 16th; the 17th in UTC
  const DAY2 = Date.parse('2026-12-17T15:00:00Z');
  const DAY3 = Date.parse('2026-12-18T15:00:00Z');

  async function newContext(viewport) {
    const ctx = await browser.newContext({ viewport: viewport || { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    await ctx.addInitScript(t => {
      if (!localStorage.getItem('fct_token')) localStorage.setItem('fct_token', t);
      localStorage.setItem('fct_user', JSON.stringify({ username: 'testuser41' }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
    }, TOKEN);
    return ctx;
  }
  async function openPage(ctx, where, at) {
    const p = await ctx.newPage();
    p.setDefaultTimeout(8000);
    p.errors = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    // The page's clock, stopped at `at` (and running on from there).
    await p.addInitScript(t => {
      const R = Date, off = t - R.now();
      class D extends R { constructor(...a) { if (a.length) super(...a); else super(R.now() + off); } static now() { return R.now() + off; } }
      window.Date = D;
    }, at || DAY1);
    await p.goto(base + (where === 'module' ? '/mathis.html' : '/division.html'));
    await p.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 8000 });
    return p;
  }
  const openPanel = async p => {
    await p.click('#mathis-launch');
    await p.waitForTimeout(400);
  };
  const closePanel = async p => { await p.click('#mathis-panel .mathis-x'); await p.waitForTimeout(150); };
  const briefKeys = p => p.evaluate(() => Object.keys(localStorage).filter(k => k.indexOf('fct_mathis_brief') === 0)
    .map(k => [k, localStorage.getItem(k)]));
  const cardState = p => p.evaluate(() => {
    const c = document.querySelector('.mathis-brief');
    if (!c) return null;
    const btn = document.querySelector('#mathis-panel .mathis-brief-btn');
    return { shut: c.classList.contains('shut'), text: c.textContent, lines: c.querySelectorAll('.mathis-brief-sec li').length,
      bodyShown: getComputedStyle(c.querySelector('.mathis-brief-body')).display !== 'none',
      inLog: Boolean(c.closest('#mathis-log')), afterGreeting: Boolean(c.previousElementSibling && c.previousElementSibling.classList.contains('mathis-msg')),
      button: btn ? !btn.hidden : false };
  });
  // SHOTS=<folder> saves a picture of each card (for a person to look at).
  const shot = async (p, name) => { if (process.env.SHOTS) await p.screenshot({ path: path.join(process.env.SHOTS, name + '.png') }).catch(() => {}); };
  const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
  async function section(name, fn) {
    if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
    console.log('\n══════════ ' + name + ' ══════════');
    try { await fn(); } catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 5).join(' | ')); }
  }

  // ── 1. The floating window ──────────────────────────────────────────────
  await section('the floating window: the first open of the day', async () => {
    S.brief = ONE_DIVISION(); S.briefs = []; S.posts = []; S.oldServer = false;
    const ctx = await newContext();
    const p = await openPage(ctx, 'division', DAY1);
    await p.waitForTimeout(300);
    ok('nothing is read before the window is opened', S.briefs.length === 0, S.briefs);
    await openPanel(p);
    ok('the first open asks once for this division (?briefing=1&division=turf), with the login\'s token',
      S.briefs.length === 1 && S.briefs[0].division === 'turf' && !S.briefs[0].fresh && S.briefs[0].auth === 'Bearer ' + TOKEN, S.briefs);
    let st = await cardState(p);
    ok('the card is drawn in the window, under the greeting', st && st.inLog && st.afterGreeting, st);
    ok('  collapsed to one line ("This morning · as of 6:52 · tap to see what is waiting")',
      st && st.shut && !st.bodyShown && /This morning/.test(st.text) && /as of 6:52/.test(st.text) && /tap to see/.test(st.text), st);
    await p.click('.mathis-brief-sum');
    st = await cardState(p);
    ok('  a tap opens it: the division and the person\'s own lines', st && !st.shut && st.bodyShown && st.lines === 4
      && /Turf Management/.test(st.text) && /No daily entry for Tue Dec 15 on 2 of 9 jobs in progress/.test(st.text) && /Yours/.test(st.text), st);
    await shot(p, 'window-open');
    const keys = await briefKeys(p);
    ok('localStorage remembers the day by company, user, division and office day — a 1, never a figure',
      keys.length === 1 && keys[0][0] === 'fct_mathis_brief_TC_41_turf_2026-12-16' && keys[0][1] === '1', keys);
    ok('  and the "This morning" button is in the window\'s head', st.button);

    // Ask fills the prompt, sends nothing.
    await p.click('.mathis-brief-sec li:first-child .mathis-brief-ask');
    const filled = await p.evaluate(() => ({ v: document.getElementById('mathis-input').value, focus: document.activeElement && document.activeElement.id }));
    ok('Ask fills the prompt with the line\'s question and focuses it', filled.v === 'Which Turf Management jobs in progress have no daily entry for Tue Dec 15?'
      && filled.focus === 'mathis-input', filled);
    await p.waitForTimeout(200);
    ok('  and sends nothing', S.posts.length === 0, S.posts);

    // Close and open again: nothing read, the card stays.
    await closePanel(p);
    await openPanel(p);
    ok('closed and opened again the same day: not read again', S.briefs.length === 1, S.briefs);

    // A new page the same day: no card by itself; the button opens it.
    const p2 = await openPage(ctx, 'division', DAY1 + 3 * 3600 * 1000);
    await openPanel(p2);
    ok('another page later that day: no card by itself and no read', S.briefs.length === 1 && !(await cardState(p2)), S.briefs);
    const btnShown = await p2.evaluate(() => { const b = document.querySelector('#mathis-panel .mathis-brief-btn'); return b && !b.hidden && b.textContent; });
    ok('  a small "This morning" button instead', btnShown === 'This morning', String(btnShown));
    await p2.click('#mathis-panel .mathis-brief-btn');
    await p2.waitForTimeout(300);
    st = await cardState(p2);
    ok('  which reads it and opens the card, not collapsed', S.briefs.length === 2 && st && !st.shut, { briefs: S.briefs, st });

    // 23:30 Eastern is still the 16th.
    const p3 = await openPage(ctx, 'division', DAY1_LATE);
    await openPanel(p3);
    ok('23:30 Eastern (the 17th in UTC): still the same office day, no card by itself', S.briefs.length === 2 && !(await cardState(p3)), S.briefs);

    // The next day: back.
    const p4 = await openPage(ctx, 'division', DAY2);
    await openPanel(p4);
    st = await cardState(p4);
    ok('the next office day: read again and drawn, collapsed', S.briefs.length === 3 && st && st.shut, { briefs: S.briefs.length, st });
    const keys2 = await briefKeys(p4);
    ok('  the day before\'s mark is taken away', keys2.length === 1 && keys2[0][0] === 'fct_mathis_brief_TC_41_turf_2026-12-17', keys2);

    // Hide on this device.
    await p4.click('.mathis-brief-sum');
    await p4.check('.mathis-brief-off input');
    const off = await briefKeys(p4);
    ok('"Hide on this device" is kept by company and user', off.some(([k, v]) => k === 'fct_mathis_brief_off_TC_41' && v === '1'), off);
    const p5 = await openPage(ctx, 'division', DAY3);
    await openPanel(p5);
    ok('  the next day on this device: no card by itself and no read', S.briefs.length === 3 && !(await cardState(p5)), S.briefs.length);
    await p5.click('#mathis-panel .mathis-brief-btn');
    await p5.waitForTimeout(300);
    const boxed = await p5.evaluate(() => { const b = document.querySelector('.mathis-brief-off input'); return b && b.checked; });
    ok('  the button still opens it, with the switch on, to turn it back off', S.briefs.length === 4 && boxed === true, { n: S.briefs.length, boxed });
    await p5.uncheck('.mathis-brief-off input');
    ok('  unticked: the switch is gone from this device', !(await briefKeys(p5)).some(([k]) => k === 'fct_mathis_brief_off_TC_41'));
    await p5.check('.mathis-brief-off input');

    // Another device (another browser profile): its own switch.
    const other = await newContext();
    const q = await openPage(other, 'division', DAY3);
    await openPanel(q);
    ok('on another device the switch does not hold: the card draws there', S.briefs.length === 5 && Boolean(await cardState(q)), S.briefs.length);
    const errs = [p, p2, p3, p4, p5, q].reduce((a, x) => a.concat(x.errors), []);
    ok('no page errors', !errs.length, errs);
    await ctx.close(); await other.close();
  });

  // ── 2. The Mathis page ──────────────────────────────────────────────────
  await section('the Mathis page: the card above the starting questions', async () => {
    S.brief = briefing(); S.briefs = []; S.posts = []; S.oldServer = false;
    const ctx = await newContext();
    const p = await openPage(ctx, 'module', DAY1);
    await p.waitForSelector('#mathis-module .mathis-hello .mathis-brief', { timeout: 6000 }).catch(() => {});
    await p.evaluate(() => window.Mathis.suggest(['What jobs are in progress?', 'Which POs are open?']));
    await p.waitForTimeout(200);
    const line = await p.evaluate(() => {
      const card = document.querySelector('#mathis-module .mathis-hello .mathis-brief');
      const sum = card && card.querySelector('.mathis-brief-sum'), body = card && card.querySelector('.mathis-brief-body');
      return card && { shut: card.classList.contains('shut'), words: sum.innerText.replace(/\s+/g, ' ').trim(),
        expanded: sum.getAttribute('aria-expanded'), controls: Boolean(body.id) && sum.getAttribute('aria-controls') === body.id,
        bodyShown: getComputedStyle(body).display !== 'none', h: Math.round(sum.getBoundingClientRect().height) };
    });
    await shot(p, 'console-folded');
    ok('the card comes folded to one line: "This morning · 6 to look at · 1 could not be read"',
      line && line.shut && !line.bodyShown && line.words === 'This morning · 6 to look at · 1 could not be read' && line.h <= 26, line);
    ok('  a button with aria-expanded="false" and aria-controls naming the card\'s body', line && line.expanded === 'false' && line.controls, line);
    await p.click('#mathis-module .mathis-brief-sum');
    const st = await p.evaluate(() => {
      const hello = document.querySelector('#mathis-module .mathis-hello');
      const card = hello && hello.querySelector('.mathis-brief');
      const sugs = hello && hello.querySelector('.mathis-sugs');
      return card && { text: card.innerText, shut: card.classList.contains('shut'),
        expanded: card.querySelector('.mathis-brief-sum').getAttribute('aria-expanded'),
        above: Boolean(sugs) && Boolean(card.compareDocumentPosition(sugs) & Node.DOCUMENT_POSITION_FOLLOWING),
        sections: [...card.querySelectorAll('.mathis-brief-sec h3')].map(h => h.textContent),
        asks: card.querySelectorAll('.mathis-brief-ask').length };
    });
    await shot(p, 'console');
    ok('a tap opens it, in the empty conversation, above the starting questions', st && st.above && !st.shut && st.expanded === 'true', st);
    ok('  every division and the person\'s own lines', st && JSON.stringify(st.sections) === JSON.stringify(['Turf Management', 'Scheduler', 'Yours']), st && st.sections);
    ok('  read once, for every division (no division asked)', S.briefs.length === 1 && S.briefs[0].division === null, S.briefs);
    ok('  "as of 6:52" and Refresh', /as of 6:52/.test(st.text) && /Refresh/.test(st.text), st && st.text);
    ok('  "Could not be read just now: time off today."', /Could not be read just now: time off today\./.test(st.text), st && st.text);
    ok('  a line with nothing to ask has no Ask button (4 lines, 3 Asks... plus one)', st.asks === 5, String(st.asks));
    ok('redrawn starting questions did not read it again', S.briefs.length === 1, S.briefs.length);
    await p.click('#mathis-module .mathis-brief-sec li:first-child .mathis-brief-ask');
    const v = await p.evaluate(() => document.getElementById('mathis-input').value);
    ok('Ask fills the prompt, and sends nothing', v === 'Which Turf Management jobs in progress have no daily entry for Tue Dec 15?' && S.posts.length === 0, v);
    S.brief = briefing({ asOf: '2026-12-16T12:10:00.000Z' });
    await p.click('#mathis-module .mathis-brief-link');
    await p.waitForTimeout(400);
    const after = await p.evaluate(() => document.querySelector('#mathis-module .mathis-brief').innerText);
    ok('Refresh reads afresh (fresh=1) and redraws with the new time, still open', S.briefs.length === 2 && S.briefs[1].fresh === '1' && /as of 7:10/.test(after)
      && await p.evaluate(() => !document.querySelector('#mathis-module .mathis-brief').classList.contains('shut')),
      { briefs: S.briefs, after: after.slice(0, 80) });
    S.status = 500;
    await p.click('#mathis-module .mathis-brief-link');
    await p.waitForTimeout(400);
    const kept = await p.evaluate(() => document.querySelector('#mathis-module .mathis-brief') && document.querySelector('#mathis-module .mathis-brief').textContent);
    S.status = 200;
    ok('  a Refresh that fails keeps the card that was drawn', kept && /as of 7:10/.test(kept), kept);
    // Colours: green and slate, never purple.
    const colours = await p.evaluate(() => {
      const rgb = el => (getComputedStyle(el).color.match(/\d+/g) || []).slice(0, 3).map(Number);
      const c = document.querySelector('#mathis-module .mathis-brief');
      return { ask: rgb(c.querySelector('.mathis-brief-ask')), link: rgb(c.querySelector('.mathis-brief-link')),
        head: rgb(c.querySelector('.mathis-brief-head b')), h3: rgb(c.querySelector('.mathis-brief-sec h3')),
        count: rgb(c.querySelector('.mathis-brief-count')),
        chevron: (getComputedStyle(c.querySelector('.mathis-brief-chev')).borderRightColor.match(/\d+/g) || []).slice(0, 3).map(Number),
        border: (getComputedStyle(c).borderTopColor.match(/\d+/g) || []).slice(0, 3).map(Number),
        bg: (getComputedStyle(c).backgroundColor.match(/\d+/g) || []).slice(0, 3).map(Number) };
    });
    const purple = ([r, g, b]) => b > g + 20 && r > g + 20;
    const green = ([r, g, b]) => g > r + 40 && g > b + 20;
    ok('Ask and Refresh in the app\'s green on white (#15803d)', JSON.stringify(colours.ask) === '[21,128,61]' && JSON.stringify(colours.link) === '[21,128,61]', colours);
    ok('  the folded line: white, its chevron the app green (#15803d), its count slate', JSON.stringify(colours.bg) === '[255,255,255]'
      && JSON.stringify(colours.chevron) === '[21,128,61]' && !green(colours.count) && !purple(colours.count), colours);
    ok('  nothing on the card purple', !Object.values(colours).some(purple), colours);
    ok('  the words slate', !green(colours.head) && !green(colours.h3), colours);
    ok('no page errors', !p.errors.length, p.errors);
    await ctx.close();
  });

  // ── 3. A hostile name, at both widths ───────────────────────────────────
  for (const [label, viewport] of [['desk width', { width: 1440, height: 900 }], ['390×844', { width: 390, height: 844 }]]) {
    await section('a hostile name stays text, ' + label, async () => {
      const hostile = briefing({ sections: [{ division: 'turf', name: HOSTILE, unreadable: [HOSTILE], lines: [
        { key: 'noDaily', text: 'No daily entry for Tue Dec 15 on ' + HOSTILE, ask: 'Which jobs? ' + HOSTILE },
        { key: 'deadlines', text: 'Deadlines in the next 7 days: 3 ' + 'W'.repeat(120), ask: 'What deadlines?' },
      ] }] });
      for (const where of ['module', 'division']) {
        S.brief = where === 'module' ? hostile : Object.assign({}, hostile, { division: 'turf' });
        S.briefs = [];
        const ctx = await newContext(viewport);
        const p = await openPage(ctx, where, DAY1);
        if (where === 'division') { await openPanel(p); await p.click('.mathis-brief-sum').catch(() => {}); }
        await p.waitForSelector('.mathis-brief', { timeout: 6000 }).catch(() => {});
        await p.waitForTimeout(300);
        // The Mathis page's card comes folded: opened, as the person would.
        if (where === 'module') { await p.click('#mathis-module .mathis-brief-sum').catch(() => {}); await p.waitForTimeout(200); }
        const r = await p.evaluate(() => {
          const c = document.querySelector('.mathis-brief');
          const box = c && c.getBoundingClientRect();
          return c && { pwned: window.__pwned === 1, imgs: c.querySelectorAll('img').length, text: c.textContent,
            right: box.right, width: window.innerWidth, scroll: document.scrollingElement.scrollWidth,
            askTitle: (c.querySelector('.mathis-brief-ask') || {}).title || '' };
        });
        const W = where === 'module' ? '[Mathis page] ' : '[window] ';
        await shot(p, 'hostile-' + where + '-' + viewport.width);
        ok(W + 'markup in a name, a line, an Ask and an unreadable entry is shown as letters, never run',
          r && !r.pwned && r.imgs === 0 && r.text.includes('<img src=x onerror="window.__pwned=1">Sample Field Job A') && r.askTitle.includes('<img'), r);
        ok(W + '  the card stays inside the screen, no sideways scroll', r && r.right <= r.width + 0.5 && r.scroll <= r.width, r && { right: r.right, width: r.width, scroll: r.scroll });
        if (where === 'division') {
          await p.click('.mathis-brief-sec li:first-child .mathis-brief-ask');
          const v = await p.evaluate(() => document.getElementById('mathis-input').value);
          ok(W + '  its Ask puts the letters in the prompt', v === 'Which jobs? ' + HOSTILE, v);
        }
        ok(W + '  no page errors', !p.errors.length, p.errors);
        await ctx.close();
      }
    });
  }

  // ── 4. An older server, an older widget ─────────────────────────────────
  await section('an older server and an older widget', async () => {
    S.oldServer = true; S.briefs = [];
    const ctx = await newContext();
    const m = await openPage(ctx, 'module', DAY1);
    await m.waitForTimeout(800);
    ok('[Mathis page] an older server\'s reply (the conversation list) draws no card', S.briefs.length === 1 && !(await m.$('.mathis-brief')), S.briefs.length);
    await m.evaluate(() => window.Mathis.suggest(['Anything?']));
    await m.waitForTimeout(200);
    ok('  and is not asked again when the starting questions redraw', S.briefs.length === 1, S.briefs.length);
    const d = await openPage(ctx, 'division', DAY1);
    await openPanel(d);
    ok('[window] an older server\'s reply: no card, no button', S.briefs.length === 2 && !(await cardState(d))
      && !(await d.evaluate(() => { const b = document.querySelector('.mathis-brief-btn'); return b && !b.hidden; })), S.briefs.length);
    ok('  and nothing remembered', !(await briefKeys(d)).length, await briefKeys(d));
    await closePanel(d); await openPanel(d);
    ok('  not asked again at every open', S.briefs.length === 2, S.briefs.length);
    ok('  no page errors', !m.errors.length && !d.errors.length, m.errors.concat(d.errors));
    await ctx.close();
    S.oldServer = false;

    if (!OLD_WIDGET) { ok('(the base commit\'s widget could not be read from git — skipped)', true); return; }
    S.oldWidget = true; S.briefs = [];
    const c2 = await newContext();
    const om = await openPage(c2, 'module', DAY1);
    await om.waitForTimeout(800);
    const od = await openPage(c2, 'division', DAY1);
    await openPanel(od);
    await od.waitForTimeout(300);
    ok('a tab on the older widget (cb7223c7) never calls the route, on the page or in the window', S.briefs.length === 0 && !(await om.$('.mathis-brief')), S.briefs);
    S.oldWidget = false;
    await c2.close();
  });

  // ── 5. Nothing waiting ──────────────────────────────────────────────────
  await section('nothing waiting', async () => {
    S.brief = briefing({ sections: [], own: { lines: [], unreadable: [] }, empty: true }); S.briefs = [];
    const ctx = await newContext();
    const m = await openPage(ctx, 'module', DAY1);
    await m.waitForSelector('.mathis-brief', { timeout: 6000 }).catch(() => {});
    const w = await m.evaluate(() => { const s = document.querySelector('#mathis-module .mathis-brief-sum'); return s ? s.innerText.replace(/\s+/g, ' ').trim() : ''; });
    ok('[Mathis page] folded, the line says "This morning · nothing waiting"', w === 'This morning · nothing waiting', w);
    await m.click('#mathis-module .mathis-brief-sum');
    const t = await m.evaluate(() => (document.querySelector('.mathis-brief') || {}).innerText || '');
    ok('  opened: "Nothing waiting on you this morning."', /Nothing waiting on you this morning\./.test(t), t);
    const d = await openPage(ctx, 'division', DAY1);
    await openPanel(d);
    const st = await cardState(d);
    ok('[window] collapsed, it says nothing is waiting', st && st.shut && /nothing waiting/.test(st.text), st);
    await ctx.close();
  });

  // ── 6. The window: a reply that comes back after it was shut (M2) ────────
  await section('the window: closed before the reply came back', async () => {
    S.brief = ONE_DIVISION(); S.briefs = []; S.status = 200; S.delay = 1200; S.oldServer = false;
    const ctx = await newContext();
    const p = await openPage(ctx, 'division', DAY1);
    await openPanel(p);
    await closePanel(p);
    await p.waitForTimeout(1600);
    S.delay = 0;
    ok('one read, and nothing remembered while the window was shut', S.briefs.length === 1 && !(await briefKeys(p)).length, { n: S.briefs.length, keys: await briefKeys(p) });
    await openPanel(p);
    let st = await cardState(p);
    ok('opened again: the reply that came back is drawn, collapsed, with no second read', S.briefs.length === 1 && st && st.shut && st.inLog, { n: S.briefs.length, st });
    ok('  the day is remembered and the "This morning" button is there', st && st.button
      && JSON.stringify(await briefKeys(p)) === JSON.stringify([['fct_mathis_brief_TC_41_turf_2026-12-16', '1']]), await briefKeys(p));
    await closePanel(p); await openPanel(p);
    ok('  a third open: no read, the button still there', S.briefs.length === 1 && (await p.evaluate(() => { const b = document.querySelector('#mathis-panel .mathis-brief-btn'); return b && !b.hidden; })));
    // A reply kept past five minutes is asked for again rather than drawn stale.
    const q = await openPage(ctx, 'division', DAY2);
    S.delay = 900; S.briefs = [];
    await openPanel(q); await closePanel(q);
    await q.waitForTimeout(1200);
    S.delay = 0;
    await q.evaluate(() => { const R = Date, n = R.now() + 6 * 60 * 1000; window.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(n); } static now() { return n; } }; });
    await openPanel(q);
    await q.waitForTimeout(300);
    st = await cardState(q);
    ok('  kept more than five minutes: asked again at the next open and drawn', S.briefs.length === 2 && st && st.shut, { n: S.briefs.length, st });
    ok('no page errors', !p.errors.length && !q.errors.length, p.errors.concat(q.errors));
    await ctx.close();
  });

  // ── 7. The window: a first read that fails (M2) ──────────────────────────
  await section('the window: a first read that fails, then the server answers', async () => {
    S.brief = ONE_DIVISION(); S.briefs = []; S.status = 503; S.delay = 0; S.oldServer = false;
    const ctx = await newContext();
    const p = await openPage(ctx, 'division', DAY1);
    await openPanel(p);
    await p.waitForTimeout(600);
    ok('a 503: no card, no button, nothing remembered', S.briefs.length === 1 && !(await cardState(p)) && !(await briefKeys(p)).length, S.briefs.length);
    ok('  and not asked again by itself (no loop)', S.briefs.length === 1, S.briefs.length);
    await closePanel(p);
    S.status = 200;
    await openPanel(p);
    const st = await cardState(p);
    ok('the server back, the window opened again: asked again and drawn, collapsed', S.briefs.length === 2 && st && st.shut, { n: S.briefs.length, st });
    ok('  the day remembered from then on', (await briefKeys(p)).length === 1, await briefKeys(p));
    S.status = 200; S.briefs = [];
    S.oldServer = true;
    const o = await openPage(ctx, 'division', DAY2);
    await openPanel(o); await closePanel(o); await openPanel(o);
    S.oldServer = false;
    ok('an older server (a 200 with no briefing) is still asked once only', S.briefs.length === 1 && !(await cardState(o)), S.briefs.length);
    ok('no page errors', !p.errors.length && !o.errors.length, p.errors.concat(o.errors));
    await ctx.close();
  });

  // ── 8. The Mathis page: a first read that fails (M2) ─────────────────────
  await section('the Mathis page: a first read that fails', async () => {
    S.brief = briefing(); S.briefs = []; S.status = 503; S.delay = 0; S.oldServer = false;
    const ctx = await newContext();
    const p = await openPage(ctx, 'module', DAY1);
    await p.waitForSelector('#mathis-module .mathis-brief', { timeout: 6000 }).catch(() => {});
    await p.waitForTimeout(800);
    const n0 = S.briefs.length;
    await p.waitForTimeout(1200);
    let t = await p.evaluate(() => { const c = document.querySelector('#mathis-module .mathis-brief'); return c && c.textContent; });
    await shot(p, 'console-first-read-failed');
    ok('a 503: "This morning · Could not be read just now." with Try again', /This morning/.test(t || '') && /Could not be read just now\./.test(t || '') && /Try again/.test(t || ''), t);
    ok(`  not asked again by itself (${n0} read(s) at load, none after)`, n0 >= 1 && n0 <= 2 && S.briefs.length === n0, { n0, n: S.briefs.length });
    S.status = 200;
    await p.click('#mathis-module .mathis-brief-failed .mathis-brief-link');
    await p.waitForTimeout(500);
    t = await p.evaluate(() => { const c = document.querySelector('#mathis-module .mathis-brief'); return c && c.textContent; });
    ok('Try again: read again and the card drawn', S.briefs.length === n0 + 1 && /No daily entry for Tue Dec 15/.test(t || '') && !/Could not be read just now\./.test(t || ''), { n: S.briefs.length, t: (t || '').slice(0, 80) });
    await ctx.close();

    S.briefs = []; S.status = 503;
    const c2 = await newContext();
    const q = await openPage(c2, 'module', DAY1);
    await q.waitForTimeout(1200);
    const n1 = S.briefs.length;
    S.status = 200;
    await q.evaluate(() => window.Mathis.suggest(['What jobs are in progress?']));
    await q.waitForTimeout(500);
    const has = await q.evaluate(() => { const c = document.querySelector('#mathis-module .mathis-hello .mathis-brief'); return c && c.textContent; });
    ok('a failed first read, then the starting questions redrawn: asked again and drawn', S.briefs.length === n1 + 1 && /No daily entry/.test(has || ''), { n1, n: S.briefs.length, has: (has || '').slice(0, 60) });
    await q.evaluate(() => window.Mathis.suggest(['Anything else?']));
    await q.waitForTimeout(300);
    ok('  once drawn, redraws do not read it again', S.briefs.length === n1 + 1, S.briefs.length);
    ok('no page errors', !p.errors.length && !q.errors.length, p.errors.concat(q.errors));
    await c2.close();
  });

  // ── 9. A Refresh, or the button, that fails says so (m1) ─────────────────
  await section('a Refresh or a button read that fails says so', async () => {
    S.brief = briefing(); S.briefs = []; S.status = 200; S.delay = 0; S.oldServer = false;
    const ctx = await newContext();
    const m = await openPage(ctx, 'module', DAY1);
    await m.waitForSelector('#mathis-module .mathis-brief', { timeout: 6000 }).catch(() => {});
    await m.click('#mathis-module .mathis-brief-sum');
    S.status = 503;
    await m.click('#mathis-module .mathis-brief-link');
    await m.waitForTimeout(400);
    let t = await m.evaluate(() => document.querySelector('#mathis-module .mathis-brief').textContent);
    await shot(m, 'console-refresh-failed');
    ok('[Mathis page] Refresh against a 503: the card kept, "Could not refresh just now" beside Refresh', /as of 6:52/.test(t) && /Could not refresh just now/.test(t)
      && /Refresh/.test(t) && /No daily entry/.test(t), t.slice(0, 120));
    S.status = 200; S.brief = briefing({ asOf: '2026-12-16T12:10:00.000Z' });
    await m.click('#mathis-module .mathis-brief-link');
    await m.waitForTimeout(400);
    t = await m.evaluate(() => document.querySelector('#mathis-module .mathis-brief').textContent);
    ok('  Refresh again with the server back: the new time, and the notice gone', /as of 7:10/.test(t) && !/Could not refresh/.test(t), t.slice(0, 120));

    S.brief = ONE_DIVISION(); S.status = 200;
    const d = await openPage(ctx, 'division', DAY1);
    await openPanel(d);
    await d.click('.mathis-brief-sum');
    S.status = 503;
    await d.click('#mathis-panel .mathis-brief-link');
    await d.waitForTimeout(400);
    t = await d.evaluate(() => document.querySelector('#mathis-panel .mathis-brief').textContent);
    ok('[window] Refresh against a 503: the card kept, "Could not refresh just now"', /Could not refresh just now/.test(t) && /No daily entry/.test(t), t.slice(0, 120));

    // The button on a page where nothing was drawn yet today, the read failing.
    const b = await openPage(ctx, 'division', DAY1 + 3600 * 1000);
    await openPanel(b);
    S.briefs = [];
    await b.click('#mathis-panel .mathis-brief-btn');
    await b.waitForTimeout(400);
    t = await b.evaluate(() => { const c = document.querySelector('#mathis-panel .mathis-brief'); return c && c.textContent; });
    await shot(b, 'window-button-failed');
    ok('[window] the "This morning" button against a 503: "Could not be read just now." with Try again', S.briefs.length === 1
      && /Could not be read just now\./.test(t || '') && /Try again/.test(t || ''), { n: S.briefs.length, t });
    S.status = 200;
    await b.click('#mathis-panel .mathis-brief-failed .mathis-brief-link');
    await b.waitForTimeout(400);
    t = await b.evaluate(() => { const c = document.querySelector('#mathis-panel .mathis-brief'); return c && c.textContent; });
    ok('  Try again with the server back: the card, open', S.briefs.length === 2 && /No daily entry/.test(t || '') && !/Could not be read just now/.test(t || ''), { n: S.briefs.length, t: (t || '').slice(0, 80) });
    ok('no page errors', !m.errors.length && !d.errors.length && !b.errors.length, m.errors.concat(d.errors, b.errors));
    await ctx.close();
  });

  // ── 10. "Hide on this device" on a field page (M4) ───────────────────────
  for (const [label, viewport] of [['desk width', { width: 1440, height: 900 }], ['390×844', { width: 390, height: 844 }]]) {
    await section('"Hide on this device" on the timesheet page, ' + label, async () => {
      S.brief = briefing({ division: 'timesheet', sections: [], own: { unreadable: [], lines: [briefing().own.lines[0]] } });
      S.briefs = []; S.status = 200; S.delay = 0; S.oldServer = false;
      const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
      await ctx.addInitScript(t => {
        localStorage.setItem('fct_token', t);
        localStorage.setItem('fct_user', JSON.stringify({ username: 'testuser41', role: 'level1', divisionRoles: { timesheet: 'level1' }, allowedDivisions: ['timesheet'] }));
        localStorage.setItem('fct_mathis_scope_hint', 'done');
        sessionStorage.setItem('fct_mathis_nudge_timesheet', '1');
      }, TOKEN);
      const p = await ctx.newPage();
      p.errors = [];
      p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
      await p.addInitScript(t => {
        const R = Date, off = t - R.now();
        class D extends R { constructor(...a) { if (a.length) super(...a); else super(R.now() + off); } static now() { return R.now() + off; } }
        window.Date = D;
      }, DAY1);
      await p.goto(base + '/timesheet.html');
      await p.waitForFunction(() => window.Mathis && document.getElementById('mathis-launch'), null, { timeout: 30000 });
      await p.evaluate(() => document.getElementById('mathis-launch').click());
      await p.waitForSelector('#mathis-panel .mathis-brief', { timeout: 6000 });
      await p.click('#mathis-panel .mathis-brief-sum');
      const look = () => p.evaluate(() => {
        const lb = document.querySelector('#mathis-panel .mathis-brief-off');
        const cb = lb && lb.querySelector('input[type=checkbox]');
        if (!cb) return null;
        const r = cb.getBoundingClientRect(), cs = getComputedStyle(cb), ls = getComputedStyle(lb);
        return { w: Math.round(r.width), h: Math.round(r.height), appearance: cs.appearance || cs.webkitAppearance,
          tt: ls.textTransform, spacing: ls.letterSpacing, text: lb.textContent, labelH: Math.round(lb.getBoundingClientRect().height), checked: cb.checked };
      });
      const st = await look();
      await shot(p, 'switch-timesheet-' + viewport.width);
      ok('the switch is a checkbox, not the page\'s 48 px text box', st && st.w <= 20 && st.h <= 20 && st.appearance !== 'none', st);
      ok('  its words as written, not in capitals ("Hide on this device")', st && st.tt === 'none' && st.spacing === 'normal' && st.text === 'Hide on this device', st);
      const box = await p.$('#mathis-panel .mathis-brief-off input[type=checkbox]');
      const before = await box.screenshot();
      await box.check();
      const after = await box.screenshot();
      const ticked = await look();
      ok('  ticked looks different from unticked, and is kept on this device', ticked.checked && !before.equals(after)
        && (await briefKeys(p)).some(([k, v]) => k === 'fct_mathis_brief_off_TC_41' && v === '1'), { checked: ticked.checked, same: before.equals(after) });
      ok('no page errors from the widget', !p.errors.filter(e => /mathis/i.test(e)).length, p.errors);
      await ctx.close();
    });
  }

  // ── 11. A long card on the Mathis page keeps the greeting's room ─────────
  // A level 3 login with several divisions has twenty lines and more. The
  // card scrolls inside itself, so the greeting stays low enough for the site
  // plan's office above it (mathis-neurons.js planDesk: the office shrinks
  // into the room between the bar and the greeting, and with too little it
  // was drawn over the title). Every line can still be scrolled to.
  // Since 2026-12-28 the page sets the card's height from the room actually
  // left under the office (mathis.html greetRoom over mathis-neurons.js n10
  // officeRoom), down to about three lines, so "a few lines" is counted in
  // lines (at 1280x720 that is 110 px). This section answers the card at
  // once with one division in the catalogue, and checked only the
  // greeting's top: it never saw the card arrive after the plan's layout,
  // as on the live site, nor the office's box against the heading. That is
  // scripts/test-mathis-greeting-room-browser.js now. Since m30 the card
  // comes folded to one line: opened here first, as the person would.
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1280, height: 720 }]) {
    await section(`a long card on the Mathis page, ${viewport.width}×${viewport.height}`, async () => {
      const lines = (d, n) => Array.from({ length: n }, (_, i) => ({ key: 'k' + i, text: `${d} line ${i + 1}: ${i + 2}`, ask: `What is ${d} line ${i + 1}?` }));
      S.brief = briefing({ sections: [
        { division: 'turf', name: 'Turf Management', unreadable: [], lines: lines('Turf', 10) },
        { division: 'paving', name: 'Paving', unreadable: [], lines: lines('Paving', 7) },
        { division: 'trucking', name: 'Trucking', unreadable: [], lines: lines('Trucking', 2) },
      ], own: { unreadable: [], lines: lines('Own', 3) } });
      S.briefs = []; S.oldServer = false; S.status = 200;
      const ctx = await newContext(viewport);
      const p = await openPage(ctx, 'module', DAY1);
      await p.waitForSelector('#mathis-module .mathis-hello .mathis-brief .mathis-brief-sec', { timeout: 6000 }).catch(() => {});
      await p.evaluate(() => window.Mathis.suggest(['What jobs are in progress?', 'Which POs are open?', 'Which jobs are over budget?']));
      await p.waitForTimeout(300);
      // It comes folded to one line (m30): opened, as the person would.
      await p.click('#mathis-module .mathis-brief-sum');
      await p.waitForTimeout(600);
      const m = await p.evaluate(() => {
        const hello = document.querySelector('#mathis-module .mathis-hello');
        const body = hello && hello.querySelector('.mathis-brief-body');
        if (!body) return null;
        const br = body.getBoundingClientRect();
        const shown = [...body.querySelectorAll('li')].filter(li => { const r = li.getBoundingClientRect(); return r.top >= br.top - 1 && r.bottom <= br.bottom + 1; }).length;
        return { helloTop: Math.round(hello.getBoundingClientRect().top),
          client: body.clientHeight, scroll: body.scrollHeight, overflow: getComputedStyle(body).overflowY, shown };
      });
      await shot(p, 'long-module-' + viewport.width);
      ok('the card scrolls inside itself (twenty-two lines)', m && m.scroll > m.client + 20 && /auto|scroll/.test(m.overflow), m);
      ok('  it still shows a few lines at once (three at the least)', m && m.shown >= 3 && m.client >= 100, m);
      ok('  the greeting keeps room for the site plan\'s office above it (at least 130 px from the top)', m && m.helloTop >= 130, m);
      const last = await p.evaluate(() => {
        const body = document.querySelector('#mathis-module .mathis-hello .mathis-brief-body');
        body.scrollTop = body.scrollHeight;
        const li = [...body.querySelectorAll('li')].pop();
        const a = li.getBoundingClientRect(), b = body.getBoundingClientRect();
        return { text: li.textContent, inside: a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5 };
      });
      ok('  scrolled down, the last line of your own items shows in the card', last.inside && /Own line 3/.test(last.text), last);
      ok('no page errors', !p.errors.length, p.errors);
      await ctx.close();
    });
  }

  // ── 12. The floating window's card, exactly as before the fold ───────────
  // The Mathis page's card is folded to one line since m30; the window's card
  // must not change at all: element for element (classes, attributes, words)
  // and in size, folded as it comes and opened by a tap, beside the widget
  // that was live when the owner chose the fold (b890c322).
  await section('the window\'s card is as it was before the fold', async () => {
    if (!PRE_FOLD_WIDGET) { ok('the widget before the fold (b890c322) could be read from git', false); return; }
    const draw = async which => {
      S.oldWidget = which === 'before' ? 'prefold' : false;
      S.brief = ONE_DIVISION(); S.briefs = []; S.status = 200; S.delay = 0; S.oldServer = false;
      const ctx = await newContext();
      const p = await openPage(ctx, 'division', DAY1);
      await openPanel(p);
      await p.waitForSelector('#mathis-panel .mathis-brief', { timeout: 6000 });
      const read = () => p.evaluate(() => {
        const c = document.querySelector('#mathis-panel .mathis-brief'), r = c.getBoundingClientRect();
        return { html: c.outerHTML, w: Math.round(r.width), h: Math.round(r.height) };
      });
      const folded = await read();
      await p.click('#mathis-panel .mathis-brief-sum');
      const opened = await read();
      const errors = p.errors.slice();
      await ctx.close();
      S.oldWidget = false;
      return { folded, opened, errors };
    };
    const was = await draw('before'), now = await draw('now');
    ok('folded as it comes: the same elements, attributes and words as before', now.folded.html === was.folded.html,
      { now: now.folded.html.slice(0, 300), was: was.folded.html.slice(0, 300) });
    ok('  and the same size', now.folded.w === was.folded.w && now.folded.h === was.folded.h, { now: [now.folded.w, now.folded.h], was: [was.folded.w, was.folded.h] });
    ok('opened by a tap: the same as before', now.opened.html === was.opened.html && now.opened.h === was.opened.h,
      { now: now.opened.h, was: was.opened.h });
    ok('  no chevron, no count, no aria-controls in the window (those are the Mathis page\'s)', !/mathis-brief-chev|mathis-brief-count|aria-controls/.test(now.opened.html));
    ok('no page errors', !now.errors.length && !was.errors.length, now.errors.concat(was.errors));
  });

  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
