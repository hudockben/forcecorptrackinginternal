#!/usr/bin/env node
'use strict';
/**
 * An admin stood down while signed in loses the divisions page's Manage
 * System and Equipment buttons, in a real browser over a stub server (SF-010).
 *
 * Run: node scripts/test-admin-stood-down-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       default /opt/pw-browsers/chromium)
 *
 * The two buttons are drawn from the sign-in the page holds (fct_user's
 * role). A login with no role map that is stood down from admin changes only
 * its role, and the page's load check (permRefresh) compared everything but
 * the role, so it kept both buttons until the next sign-in. The server
 * refuses everything behind them either way; this is the buttons alone.
 *
 *   On load, the server now saying level 3      the page takes the new sign-in
 *   for a sign-in held as admin                 once and draws neither button.
 *   On load, the server still saying admin      (control) both buttons, no
 *                                               second load.
 *   A page left open: Manage System clicked     the window does not open; both
 *   once the server says level 3                buttons go and the page says
 *                                               "You are no longer an admin
 *                                               here." in amber; no reload, and
 *                                               nothing asks for one; the new
 *                                               sign-in kept for the next load.
 *   A page left open: Equipment clicked once    the page stays; both buttons
 *   the server says level 3                     go, with the same line.
 *   Still an admin (control)                    Manage System opens, Equipment
 *                                               goes to its page.
 *   The server could not be asked (control)     the sign-in held stands:
 *                                               Manage System opens.
 *   A slow server (the check answers in 2.5 s)  the button shows it is
 *                                               waiting: busy and disabled at
 *                                               once, "Checking…" soon after;
 *                                               a second click does nothing;
 *                                               put back as it was once the
 *                                               server answers, and the window
 *                                               opens once.
 *   A server that never answers                 after 5 seconds the sign-in
 *                                               held stands: Manage System
 *                                               opens, Equipment goes to its
 *                                               page, each button put back
 *                                               (before: neither ever acted).
 *
 * Fails on 70005166: the load check kept both buttons, and both buttons
 * acted on the sign-in held without asking.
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
const J = v => JSON.stringify(v);

// A company admin with no role map, as old accounts are.
const ADMIN = {
  id: 41, userId: 41, username: 'test.admin.one', name: 'Test Admin One', companyCode: 'SMPL', companyName: 'Sample Company A',
  role: 'admin', isPlatformAdmin: false, divisionRoles: null, allowedDivisions: ['turf', 'paving'],
};
const STOOD_DOWN = Object.assign({}, ADMIN, { role: 'level3' });

// `ctl.verify`: what /api/auth/verify answers now — a user, 'fail' (500), or
// 'hang' (never answers). `ctl.delay`: ms before it answers.
const hanging = [];
async function openPage(browser, ctl) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [], dialogs = [], loads = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => { dialogs.push(d.message()); d.accept().catch(() => {}); });
  page.on('framenavigated', f => { if (f === page.mainFrame()) loads.push(f.url()); });
  // The sign-in held, put in once: a reload keeps whatever the page stored.
  await page.addInitScript(user => {
    if (!sessionStorage.getItem('__seeded')) {
      localStorage.setItem('fct_token', 'x.y.z');
      localStorage.setItem('fct_user', JSON.stringify(user));
      localStorage.removeItem('fct_division');
      sessionStorage.setItem('__seeded', '1');
    }
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 30000 ? 0 : every(fn, ms, ...rest));
  }, ADMIN);
  ctl.verifies = 0;
  await page.route('**/api/**', route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/auth/verify') {
      ctl.verifies++;
      if (ctl.verify === 'hang') { hanging.push(route); return; }
      if (ctl.verify === 'fail') return json({ error: 'Unavailable' }, 500);
      const user = ctl.verify;
      if (ctl.delay) return sleep(ctl.delay).then(() => json({ ok: true, user }));
      return json({ ok: true, user });
    }
    if (p === '/api/data/_batch') return json({ values: {} });
    if (p === '/api/data/_keys') return json({ prefix: u.searchParams.get('prefix') || '', ids: [] });
    if (p.startsWith('/api/data/')) return json(m === 'GET' ? { value: null, updated_at: null } : { ok: true });
    return json({ ok: true, value: null, users: [], employees: [], jobs: [], entries: [], rows: [], groups: [], schedules: [], items: [] });
  });
  // Equipment's own page is not under test: a stand-in.
  await page.route('**/equipment-rename.html*', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Equipment</title><p id="eq">Equipment page</p>' }));
  await page.goto((await BASE) + '/divisions.html');
  await page.waitForFunction(() => document.readyState === 'complete', null, { timeout: 20000 });
  await sleep(1500);
  return { page, errors, dialogs, loads };
}

const state = page => page.evaluate(() => {
  const shown = id => { const el = document.getElementById(id); return Boolean(el && el.style.display !== 'none' && el.offsetParent !== null); };
  const note = document.getElementById('adminGoneNote');
  const back = document.getElementById('userModalBackdrop');
  let held = null;
  try { held = JSON.parse(localStorage.getItem('fct_user')); } catch {}
  return {
    path: location.pathname,
    manage: shown('addUserBtn'), equipment: shown('eqRenameBtn'),
    note: note && !note.hidden && note.offsetParent !== null ? note.textContent.trim() : null,
    noteColour: note ? getComputedStyle(note).color : null,
    modal: Boolean(back && back.classList.contains('open')),
    role: held && held.role,
    text: document.body.innerText,
  };
});

async function onLoad(browser) {
  console.log('\n[on load: the server now says level 3 for a sign-in held as admin]');
  const ctl = { verify: STOOD_DOWN };
  const { page, errors, loads } = await openPage(browser, ctl);
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('fct_user') || '{}').role === 'level3', null, { timeout: 5000 }).catch(() => {});
  await sleep(1500);
  const s = await state(page);
  ok('the page takes the new sign-in (role level3 kept) and loads once more with it (regression: the role was not compared)',
    s.role === 'level3' && loads.length === 2, J({ role: s.role, loads: loads.length }));
  ok('…neither Manage System nor Equipment drawn', !s.manage && !s.equipment, J({ manage: s.manage, equipment: s.equipment }));
  ok('…and it stops there: no third load', (await sleep(1200), loads.length === 2), loads.length);
  ok('…no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.close();

  console.log('\n[on load: the server still says admin (control)]');
  const ctl2 = { verify: ADMIN };
  const o = await openPage(browser, ctl2);
  const s2 = await state(o.page);
  ok('(control) both buttons drawn, no second load, no line', s2.manage && s2.equipment && o.loads.length === 1 && s2.note === null,
    J({ manage: s2.manage, equipment: s2.equipment, loads: o.loads.length, note: s2.note }));
  await o.page.close();
}

async function leftOpen(browser) {
  console.log('\n[a page left open: Manage System clicked once the server says level 3]');
  let ctl = { verify: ADMIN };
  let o = await openPage(browser, ctl);
  let s = await state(o.page);
  ok('(setup) both buttons drawn while the server says admin', s.manage && s.equipment, J(s));
  ctl.verify = STOOD_DOWN;
  const v0 = ctl.verifies;
  await o.page.click('#addUserBtn');
  await sleep(1200);
  s = await state(o.page);
  ok('Manage System asks the server first, and the window does not open (regression: it opened on the sign-in held)',
    ctl.verifies === v0 + 1 && !s.modal, J({ asked: ctl.verifies - v0, modal: s.modal }));
  ok('…both buttons go', !s.manage && !s.equipment, J({ manage: s.manage, equipment: s.equipment }));
  ok('…the page says "You are no longer an admin here." in amber', s.note === 'You are no longer an admin here.' && s.noteColour === 'rgb(251, 191, 36)',
    J({ note: s.note, colour: s.noteColour }));
  ok('…no reload, and nothing asks for one', o.loads.length === 1 && !/reload/i.test(s.text) && o.dialogs.length === 0,
    J({ loads: o.loads.length, dialogs: o.dialogs }));
  ok('…the new sign-in kept for the next load and the other pages', s.role === 'level3', s.role);
  ok('…no page errors', o.errors.length === 0, o.errors.slice(0, 3).join(' | '));
  await o.page.close();

  console.log('\n[a page left open: Equipment clicked once the server says level 3]');
  ctl = { verify: ADMIN };
  o = await openPage(browser, ctl);
  ctl.verify = STOOD_DOWN;
  await o.page.click('#eqRenameBtn');
  await sleep(1500);
  s = await state(o.page);
  ok('the page stays where it is (regression: it went to the Equipment page)', /\/divisions\.html$/.test(s.path) && o.loads.length === 1,
    J({ path: s.path, loads: o.loads }));
  ok('…both buttons go, with the same line', !s.manage && !s.equipment && s.note === 'You are no longer an admin here.', J({ manage: s.manage, equipment: s.equipment, note: s.note }));
  ok('…no page errors', o.errors.length === 0, o.errors.slice(0, 3).join(' | '));
  await o.page.close();

  console.log('\n[still an admin, and a server that could not be asked (controls)]');
  ctl = { verify: ADMIN };
  o = await openPage(browser, ctl);
  await o.page.click('#addUserBtn');
  await o.page.waitForFunction(() => document.getElementById('userModalBackdrop').classList.contains('open'), null, { timeout: 5000 }).catch(() => {});
  s = await state(o.page);
  ok('(control) still an admin: Manage System opens, the buttons stay, no line', s.modal && s.manage && s.note === null, J({ modal: s.modal, manage: s.manage, note: s.note }));
  await o.page.close();
  ctl = { verify: ADMIN };
  o = await openPage(browser, ctl);
  await Promise.all([o.page.waitForURL(/equipment-rename\.html/, { timeout: 8000 }).catch(() => {}), o.page.click('#eqRenameBtn')]);
  ok('(control) still an admin: Equipment goes to its page', /equipment-rename\.html/.test(o.page.url()), o.page.url());
  await o.page.close();
  ctl = { verify: ADMIN };
  o = await openPage(browser, ctl);
  ctl.verify = 'fail';
  await o.page.click('#addUserBtn');
  await o.page.waitForFunction(() => document.getElementById('userModalBackdrop').classList.contains('open'), null, { timeout: 5000 }).catch(() => {});
  s = await state(o.page);
  ok('(control) the server could not be asked: the sign-in held stands, Manage System opens', s.modal && s.manage && s.note === null,
    J({ modal: s.modal, manage: s.manage, note: s.note }));
  await o.page.close();
}

const busyOf = (page, id) => page.evaluate(id => {
  const b = document.getElementById(id);
  if (!b) return { missing: location.pathname };
  return { busy: b.getAttribute('aria-busy'), disabled: b.disabled === true, label: b.textContent.trim() };
}, id);

async function slowServer(browser) {
  console.log('\n[a slow server: the check answers in 2.5 seconds]');
  let ctl = { verify: ADMIN };
  let o = await openPage(browser, ctl);
  ctl.delay = 2500;
  const v0 = ctl.verifies;
  await o.page.click('#addUserBtn');
  await sleep(100);
  let b = await busyOf(o.page, 'addUserBtn');
  ok('Manage System shows it is waiting at once: busy and disabled (regression: it looked unchanged)', b.busy === 'true' && b.disabled, J(b));
  await sleep(700);
  b = await busyOf(o.page, 'addUserBtn');
  ok('…and says "Checking…" while the wait goes on', b.label === 'Checking…' && b.busy === 'true', J(b));
  await o.page.evaluate(() => document.getElementById('addUserBtn').click());
  await o.page.waitForFunction(() => document.getElementById('userModalBackdrop').classList.contains('open'), null, { timeout: 8000 }).catch(() => {});
  await sleep(300);
  b = await busyOf(o.page, 'addUserBtn');
  let s = await state(o.page);
  ok('…the window opens once the server answers, asked once though clicked twice', s.modal && ctl.verifies === v0 + 1, J({ modal: s.modal, asked: ctl.verifies - v0 }));
  ok('…and the button is put back as it was', b.label === '+ Manage System' && b.busy === null && !b.disabled, J(b));
  ok('…no page errors', o.errors.length === 0, o.errors.slice(0, 3).join(' | '));
  await o.page.close();

  console.log('\n[a server that never answers]');
  ctl = { verify: ADMIN };
  o = await openPage(browser, ctl);
  ctl.verify = 'hang';
  const t0 = Date.now();
  await o.page.click('#addUserBtn');
  await sleep(800);
  b = await busyOf(o.page, 'addUserBtn');
  ok('Manage System says "Checking…" while it waits', b.label === 'Checking…' && b.busy === 'true' && b.disabled, J(b));
  await o.page.waitForFunction(() => document.getElementById('userModalBackdrop').classList.contains('open'), null, { timeout: 9000 }).catch(() => {});
  const took = Date.now() - t0;
  s = await state(o.page);
  b = await busyOf(o.page, 'addUserBtn');
  ok('…after about 5 seconds the sign-in held stands and the window opens (regression: it never opened)', s.modal && took >= 4500 && took < 9000,
    J({ modal: s.modal, took }));
  ok('…the button put back, the buttons kept, no line', b.label === '+ Manage System' && b.busy === null && !b.disabled && s.manage && s.note === null,
    J({ b, manage: s.manage, note: s.note }));
  ok('…no page errors', o.errors.length === 0, o.errors.slice(0, 3).join(' | '));
  await o.page.close();
  ctl = { verify: ADMIN };
  o = await openPage(browser, ctl);
  ctl.verify = 'hang';
  await o.page.click('#eqRenameBtn');
  await sleep(800);
  b = await busyOf(o.page, 'eqRenameBtn');
  ok('Equipment says "Checking…" while it waits', b.label === 'Checking…' && b.busy === 'true', J(b));
  await o.page.waitForURL(/equipment-rename\.html/, { timeout: 9000 }).catch(() => {});
  ok('…and after about 5 seconds goes to its page (regression: it never went)', /equipment-rename\.html/.test(o.page.url()), o.page.url());
  await o.page.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try {
    for (const part of [onLoad, leftOpen, slowServer]) {
      try { await part(browser); }
      catch (err) { failed++; console.log(`  ✗ ${part.name} threw: ${err && err.stack || err}`); }
    }
  } finally {
    for (const r of hanging.splice(0)) await r.abort().catch(() => {});
    await browser.close();
    server.close();
  }
  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
