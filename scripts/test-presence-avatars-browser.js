#!/usr/bin/env node
'use strict';
/**
 * The "Online:" avatars draw other users' presence records as text, on every
 * page that has them. In a real browser.
 *
 * Run: node scripts/test-presence-avatars-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       default /opt/pw-browsers/chromium)
 *
 * Each open page writes the signed-in user's record into fct_presence once a
 * minute, and the server stores whatever it is sent: the key is shared by the
 * whole company, so any signed-in user may write it, with no check on its
 * shape. Every page then drew each other user's name, initials and colour
 * straight into its header. One record holding markup ran its script in the
 * browser of everyone who had a page open, and a record that was not an
 * object (null) or a name that was not a string broke the online list for
 * all of them.
 *
 * Checked on all seven pages that show the list, over a stub server: each
 * record's name is the avatar's tooltip and its initials the avatar's text,
 * exactly as stored; a colour that is not a #hex falls back to grey; nothing
 * is made from a record and nothing in one runs; a null record or a numeric
 * name does not stop the others from being listed; and the page raises no
 * error.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PAGES = [
  { file: 'tracker.html',         division: 'turf' },
  { file: 'paving.html',          division: 'paving' },
  { file: 'kiewit-pinetree.html', division: 'kiewit' },
  { file: 'intercompany.html',    division: 'intercompany' },
  { file: 'dust.html',            division: 'dust' },
  { file: 'quarry.html',          division: 'quarry' },
  { file: 'trucking.html',        division: 'trucking' },
];
const DIVS = PAGES.map(p => p.division);
const ADMIN = { id: 7, userId: 7, username: 'office', role: 'admin', companyCode: 'FCT', companyName: 'Force Corp',
  isPlatformAdmin: true, allowedDivisions: DIVS, divisionRoles: Object.fromEntries(DIVS.map(d => [d, 'admin'])) };

// What other browsers (or anyone with a token) left in the shared record, in
// two rounds. A handler that ever ran adds its tag to window.__ran.
const ran = tag => `<img src=x onerror=window.__ran=(window.__ran||[]).concat(/${tag}/.source)>`;
const ROUNDS = {
  // Records holding markup.
  markup: ts => ({
    u1: { username: `"><b>x</b>${ran('name')}`, initials: ran('initials'),
          color: `red;" onmouseover="window.__ran=(window.__ran||[]).concat(/color/.source)" x="`, ts },
    u2: { username: `Pat O'Brien & "Co" <crew>`, initials: '&amp;', color: '#3498db', ts },
  }),
  // Records that are not what a page writes: one null, one with a number for a
  // name, beside an ordinary one.
  malformed: ts => ({
    u3: null,
    u4: { username: 12345, initials: 'NU', color: '#2ecc71', ts },
    u5: { username: 'Ann Lee', initials: 'AL', color: '#9b59b6', ts },
  }),
};
const SHOWN = {   // in the order the list sorts them, by name
  markup: [
    { title: `"><b>x</b>${ran('name')}`, text: ran('initials'), bg: 'rgb(85, 85, 85)' },
    { title: `Pat O'Brien & "Co" <crew>`, text: '&amp;', bg: 'rgb(52, 152, 219)' },
  ],
  malformed: [
    { title: '12345', text: 'NU', bg: 'rgb(46, 204, 113)' },
    { title: 'Ann Lee', text: 'AL', bg: 'rgb(155, 89, 182)' },
  ],
};

async function run(browser, { file, division }) {
  console.log(`\n${file}`);
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  let round = 'markup';
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ user, division }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The presence timers are kept so the test can run them now: the division
    // pages' first heartbeat reads the record before the page can reach the
    // server, so their list is first drawn by the 30-second poll.
    const every = window.setInterval;
    window.__presenceTimers = [];
    window.setInterval = (fn, ms, ...rest) => {
      if (typeof fn === 'function' && /renderOnline\(/.test(String(fn))) window.__presenceTimers.push(fn);
      return ms >= 60000 ? 0 : every(fn, ms, ...rest);
    };
  }, { user: ADMIN, division });
  await page.route('**/api/**', route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/data/fct_presence') return json(m === 'GET' ? { value: ROUNDS[round](Date.now()), updated_at: null } : { ok: true });
    if (p === '/api/data/_batch') return json({ values: {} });
    if (p === '/api/data/_keys') return json({ prefix: u.searchParams.get('prefix') || '', ids: [] });
    if (p.startsWith('/api/data/')) return json(m === 'GET' ? { value: null, updated_at: null } : { ok: true });
    if (p === '/api/daily-rows') return json(m === 'GET' ? { rows: [], hasMore: false } : { ok: true });
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    return json({ ok: true, value: null, user: null, employees: [], jobs: [], entries: [], rows: [], groups: [] });
  });

  await page.goto((await BASE) + '/' + file);
  await page.waitForFunction(() => document.readyState === 'complete' && window.__presenceTimers.length > 0, null, { timeout: 15000 });
  await sleep(1000);

  for (const name of ['markup', 'malformed']) {
    console.log(`  [${name} records]`);
    round = name;
    const before = errors.length;
    const want = SHOWN[name];
    await page.evaluate(() => Promise.all(window.__presenceTimers.map(f => Promise.resolve(f()).catch(() => {}))));
    // The old code could throw before drawing anything, so wait a while and
    // then look either way.
    await page.waitForFunction(titles => {
      const seen = [...document.querySelectorAll('#online-users .user-avatar')].map(a => a.getAttribute('title'));
      return seen.length === titles.length && titles.every((t, i) => seen[i] === t);
    }, want.map(w => w.title), { timeout: 5000 }).catch(() => {});
    await sleep(600);   // any <img src=x> a record made has failed by now

    const seen = await page.evaluate(() => [...document.querySelectorAll('#online-users .user-avatar')].map(a => ({
      title: a.getAttribute('title'), text: a.textContent, kids: a.children.length,
      attrs: a.getAttributeNames().sort().join(','), bg: getComputedStyle(a).backgroundColor,
    })));
    ok(name === 'malformed' ? 'every other user is listed, the null record skipped' : 'every other user is listed',
      seen.length === want.length, JSON.stringify(seen.map(s => s.title)));
    for (const [i, w] of want.entries()) {
      const s = seen[i] || {};
      ok(`the avatar for ${JSON.stringify(w.title).slice(0, 40)} has that name as its tooltip, as stored`,
        s.title === w.title, JSON.stringify(s.title));
      ok('  its initials as its text, as stored', s.text === w.text && s.kids === 0, JSON.stringify([s.text, s.kids]));
      ok('  no attribute but its class, style and tooltip', s.attrs === 'class,style,title', s.attrs);
      ok(`  and its colour (${w.bg === 'rgb(85, 85, 85)' ? 'grey for one that is not a #hex' : 'the stored #hex'})`,
        s.bg === w.bg, s.bg);
    }
    const left = await page.evaluate(() => ({
      ran: (window.__ran || []).slice(),
      made: [...document.querySelectorAll('#online-users *')]
        .filter(e => !e.matches('.online-users-label, .online-avatar-wrap, .user-avatar, .online-dot'))
        .map(e => e.outerHTML.slice(0, 80)),
    }));
    ok('nothing in a record ran', left.ran.length === 0, JSON.stringify(left.ran));
    ok('no element in the list comes from a record', left.made.length === 0, JSON.stringify(left.made.slice(0, 3)));
    ok('no page errors', errors.length === before, errors.slice(before, before + 3).join(' | '));
  }
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try {
    for (const p of PAGES) await run(browser, p);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
