#!/usr/bin/env node
'use strict';
/**
 * The signed-in user's name is drawn as text in each page's header, and the
 * operator's admin page draws every company's users and names as text. In a
 * real browser.
 *
 * Run: node scripts/test-header-user-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       default /opt/pw-browsers/chromium)
 *
 * A company admin sets a username to whatever they type: the server trims it
 * and stores it. Tracker, paving, kiewit-pinetree, intercompany, quarry and
 * the divisions page put the user's username, name and company name straight
 * into their header's markup, so a name holding markup ran its script there,
 * and trucking escaped only <, so an & in a name was read as an entity. On
 * admin.html, where the operator works with the platform's admin secret in the
 * page, every company's usernames were drawn as markup, and each Remove button
 * held its username in its handler's text: one admin's crafted username ran
 * its script in the operator's page, and a quote in one broke the button.
 *
 * Checked over a stub server, with a user whose username, name and company
 * name hold markup, quotes and an &: each header shows them exactly as stored
 * and makes nothing of them; on admin.html, each list shows its names exactly
 * as stored, and Remove asks about the right user and removes that one; and
 * nothing in any name runs. Dust and purchase-orders already escaped theirs,
 * and are checked so they stay that way.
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

// A handler that ever ran adds its tag to window.__ran.
const ran = tag => `<img src=x onerror=window.__ran=(window.__ran||[]).concat(/${tag}/.source)>`;

const DIVS = ['turf', 'paving', 'kiewit', 'intercompany', 'quarry', 'trucking', 'dust', 'purchase_orders'];
const USER = {
  id: 7, userId: 7, role: 'admin', companyCode: 'FCT', isPlatformAdmin: true,
  username:    `${ran('username')} O'Neil & "Sons" &amp;`,
  name:        `${ran('name')} Pat "Q" O'Neil`,
  companyName: `Force & Co ${ran('company')}`,
  allowedDivisions: DIVS, divisionRoles: Object.fromEntries(DIVS.map(d => [d, 'admin'])),
};
// The avatar's letters, worked out as the badge pages work them out.
const initials = (() => {
  const parts = USER.name.trim().split(/\s+/);
  return parts.length >= 2 ? (parts[0][0] + parts[parts.length - 1][0]).toUpperCase() : USER.name.slice(0, 2).toUpperCase();
})();

// Where each page draws the user. `badge`: the avatar bubble and a
// "company · username" label; `info`: <strong>username</strong> · company.
const PAGES = [
  { file: 'tracker.html',         division: 'turf',            kind: 'badge', title: true },
  { file: 'paving.html',          division: 'paving',          kind: 'badge', title: true },
  { file: 'kiewit-pinetree.html', division: 'kiewit',          kind: 'badge', title: true },
  { file: 'purchase-orders.html', division: 'purchase_orders', kind: 'badge', title: false },
  { file: 'intercompany.html',    division: 'intercompany',    kind: 'info',  sel: '#userInfo' },
  { file: 'quarry.html',          division: 'quarry',          kind: 'info',  sel: '#userInfo' },
  { file: 'trucking.html',        division: 'trucking',        kind: 'info',  sel: '#userInfo' },
  { file: 'dust.html',            division: 'dust',            kind: 'info',  sel: '#userInfo' },
  { file: 'divisions.html',       division: null,              kind: 'info',  sel: '#userLabel' },
];

async function openPage(browser, file, division, routes) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [], dialogs = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => { dialogs.push(d.message()); d.accept().catch(() => {}); });
  await page.addInitScript(({ user, division }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    if (division) localStorage.setItem('fct_division', division);
    else localStorage.removeItem('fct_division');
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 30000 ? 0 : every(fn, ms, ...rest));
  }, { user: USER, division });
  await page.route('**/api/**', route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (routes) { const r = routes(p, m, req); if (r !== undefined) return json(r); }
    if (p === '/api/auth/verify') return json({ ok: true, user: null });
    if (p === '/api/data/_batch') return json({ values: {} });
    if (p === '/api/data/_keys') return json({ prefix: u.searchParams.get('prefix') || '', ids: [] });
    if (p.startsWith('/api/data/')) return json(m === 'GET' ? { value: null, updated_at: null } : { ok: true });
    if (p === '/api/daily-rows') return json(m === 'GET' ? { rows: [], hasMore: false } : { ok: true });
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    return json({ ok: true, value: null, user: null, users: [], employees: [], jobs: [], entries: [], rows: [], groups: [] });
  });
  await page.goto((await BASE) + '/' + file);
  await page.waitForFunction(() => document.readyState === 'complete', null, { timeout: 20000 });
  await sleep(1200);   // the boot settles, and any <img src=x> a name made has failed
  return { page, errors, dialogs };
}

async function header(browser, { file, division, kind, title, sel }) {
  console.log(`\n${file}`);
  const { page, errors } = await openPage(browser, file, division);
  if (kind === 'badge') {
    const b = await page.evaluate(() => {
      const el = document.getElementById('user-badge');
      const av = el && el.querySelector('.user-avatar');
      const spans = el ? [...el.children] : [];
      return {
        title: av && av.getAttribute('title'),
        letters: av && av.textContent,
        label: spans[1] ? spans[1].textContent.trim() : null,
        tags: el ? [...el.querySelectorAll('*')].map(e => e.tagName.toLowerCase()) : null,
      };
    });
    if (title) ok('the avatar\'s tooltip is the user\'s name, as stored', b.title === USER.name, JSON.stringify(b.title));
    ok('the avatar\'s letters are the name\'s, as text', b.letters === initials, JSON.stringify(b.letters));
    ok('the label reads "company · username", as stored',
      b.label === `${USER.companyName} · ${USER.username}`, JSON.stringify(b.label));
    ok('nothing in the badge is made from a name', JSON.stringify(b.tags) === '["span","span"]', JSON.stringify(b.tags));
  } else {
    const i = await page.evaluate(sel => {
      const el = document.querySelector(sel);
      return el && {
        strong: el.querySelector('strong') && el.querySelector('strong').textContent,
        text: el.textContent,
        tags: [...el.querySelectorAll('*')].map(e => e.tagName.toLowerCase()),
      };
    }, sel);
    ok('the header shows the username in bold, as stored', !!i && i.strong === USER.username, JSON.stringify(i && i.strong));
    ok('  then the company name, as stored', !!i && i.text === `${USER.username} · ${USER.companyName}`,
      JSON.stringify(i && i.text));
    ok('  and nothing in it is made from a name', !!i && JSON.stringify(i.tags) === '["strong"]', JSON.stringify(i && i.tags));
  }
  const left = await page.evaluate(() => (window.__ran || []).slice());
  ok('nothing in a name ran', left.length === 0, JSON.stringify(left));
  ok('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.close();
}

// ── admin.html ───────────────────────────────────────────────────────────────
const COMPANIES = [
  { code: 'FCT', name: `Force & Co ${ran('co-name')}` },
  { code: `X"><b>Y</b>${ran('co-code')}`, name: 'Plain Co' },
];
const USERS = [
  { id: 11, username: `${ran('u-name')} O'Neil`, role: 'admin', company_code: 'FCT' },
  { id: 12, username: `x');window.__ran=(window.__ran||[]).concat(/handler/.source);('`, role: `<i>${ran('role')}</i>`,
    company_code: `<b>${ran('cc')}</b>` },
];

async function admin(browser) {
  console.log('\nadmin.html');
  const deletes = [];
  const { page, errors, dialogs } = await openPage(browser, 'admin.html', null, (p, m, req) => {
    if (p === '/api/admin/companies' && m === 'GET') return { companies: COMPANIES };
    if (p === '/api/admin/users' && m === 'GET') return { users: USERS };
    if (p === '/api/admin/users' && m === 'DELETE') {
      try { deletes.push(JSON.parse(req.postData() || '{}').id); } catch { deletes.push('(unreadable)'); }
      return { ok: true };
    }
    return undefined;
  });
  await page.fill('#secret-input', 'operator-secret');
  await page.click('#auth-btn');
  await page.waitForFunction(() => document.querySelectorAll('#users-list .list-item').length === 2, null, { timeout: 5000 }).catch(() => {});
  await sleep(600);

  const lists = await page.evaluate(() => ({
    companies: [...document.querySelectorAll('#companies-list .list-item')].map(it => ({
      name: it.querySelector(':scope > div > div').textContent, code: it.querySelector('.meta strong') && it.querySelector('.meta strong').textContent })),
    users: [...document.querySelectorAll('#users-list .list-item')].map(it => ({
      head: it.querySelector(':scope > div > div').textContent.trim(), meta: it.querySelector('.meta').textContent })),
    made: [...document.querySelectorAll('#companies-list *, #users-list *')]
      .filter(e => !e.matches('.list-item, .list-item > div, .list-item > div > div, .meta, .meta > strong, .badge, button'))
      .map(e => e.outerHTML.slice(0, 60)),
  }));
  ok('each company\'s name and code are shown as stored',
    lists.companies.length === 2 && lists.companies.every((c, i) => c.name === COMPANIES[i].name && c.code === COMPANIES[i].code),
    JSON.stringify(lists.companies));
  const label = r => ({ admin: 'Admin', level3: 'Level 3', level2: 'Level 2', level1: 'Level 1' }[r] || r);
  ok('each user\'s name, level and company are shown as stored',
    lists.users.length === 2 && lists.users.every((u, i) =>
      u.head === `${USERS[i].username} ${label(USERS[i].role)}` && u.meta === USERS[i].company_code),
    JSON.stringify(lists.users));
  ok('no element in either list is made from a name', lists.made.length === 0, JSON.stringify(lists.made.slice(0, 3)));

  for (const u of USERS) {
    const d0 = dialogs.length, x0 = deletes.length;
    await page.evaluate(id => {
      const b = [...document.querySelectorAll('#users-list button')]
        .find(b => b.closest('.list-item').querySelector(':scope > div > div').textContent.startsWith(id));
      if (b) b.click();
    }, u.username);
    await sleep(500);
    ok(`Remove beside ${JSON.stringify(u.username).slice(0, 34)}… asks about that user, by name`,
      dialogs[d0] === `Remove user "${u.username}"?`, JSON.stringify(dialogs.slice(d0)));
    ok('  and removes that user', deletes.length === x0 + 1 && deletes[x0] === u.id, JSON.stringify(deletes.slice(x0)));
  }
  const left = await page.evaluate(() => (window.__ran || []).slice());
  ok('nothing in a name ran', left.length === 0, JSON.stringify(left));
  ok('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try {
    for (const p of PAGES) await header(browser, p);
    await admin(browser);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
