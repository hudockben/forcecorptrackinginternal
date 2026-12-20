#!/usr/bin/env node
'use strict';
/**
 * The sign-in page's note after a sign-out that lost a change (index.html),
 * in a real Chromium, at a desk's and a phone's size.
 *
 * Run: node scripts/test-signin-note-browser.js
 *      (CHROME_EXECUTABLE_PATH or PW_CHROMIUM names the browser; no database.)
 *
 * A job page left open since before build 5 saves its construction schedule
 * with a fetch that shows any refusal as "kept in this tab" though nothing is
 * saved, and signs out on a 401, and only on a 401. So the server answers
 * such a save 401 with the cookie fct_signout_note=old-page
 * (api/lib/page-rev.js refuseOldSchedule), the tab signs out to the sign-in
 * page, and the sign-in page says why: the page was out of date, and the
 * schedule change is to be made again. A current page that signs out holding
 * a change it could not save writes the jobs' names to
 * localStorage['fct_signout_note'] first, and the sign-in page names them.
 * Checked here (T48, the page half):
 *
 *   - the server's own answer (refuseOldSchedule, run behind a small server
 *     here) sets the cookie on a schedule save from an old tab; the sign-in
 *     page then says the page was out of date and the schedule change was
 *     not saved, once: read again, it says nothing, and the cookie is gone;
 *   - a note in localStorage names the jobs ("A, B and C"), once, and is
 *     removed; one that is not ours says a change was not saved, in plain
 *     words; one written more than a quarter of an hour ago (a sign out the
 *     page stayed through) is not said;
 *   - beside ?expired=1 each is said, the session's line first;
 *   - with a session still stored (the page goes on to the divisions), the
 *     note is kept for the next sign-in page, not removed unread;
 *   - the line is whole on a phone (390 x 844) and at a desk (1366 x 768).
 */

const fs   = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [
  process.env.CHROME_EXECUTABLE_PATH,
  process.env.PW_CHROMIUM,
  '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }
process.env.CHROME_EXECUTABLE_PATH = CHROME;

const { launchBrowser } = require(path.join(ROOT, 'api/lib/pdf.js'));
const pageRev = require(path.join(ROOT, 'api/lib/page-rev.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 400) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const OLD_PAGE_LINE = 'You were signed out because your page was out of date. Your last change to a construction schedule was not saved: make it again.';
const EXPIRED_LINE = 'Your session expired. Please sign in again.';

// The site: the repository's files as they are served, and the one API
// answer this checks, made by the server's own function. Every other API
// request is answered 404.
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) {
    if (req.method === 'PUT' && /^\/api\/data\/fct_(?:kiewit_|mansio_)?conschedule_/.test(u.pathname)) {
      // What api/data/[key].js answers a schedule save from a page of an
      // older build: refuseOldSchedule, with an Express-like answer.
      const shim = {
        setHeader: (k, v) => res.setHeader(k, v),
        status(c) { res.statusCode = c; return this; },
        json(o) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); return this; },
      };
      const warn = console.warn;
      console.warn = () => {};
      try { pageRev.refuseOldSchedule(shim, { headers: req.headers }, { username: 'tester' }, 'a save of ' + u.pathname.slice(10)); }
      finally { console.warn = warn; }
      return;
    }
    res.statusCode = 404; res.setHeader('Content-Type', 'application/json'); res.end('{"error":"Not found"}');
    return;
  }
  const file = path.join(ROOT, decodeURIComponent(u.pathname === '/' ? '/index.html' : u.pathname));
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.statusCode = 404; res.end(); return; }
  res.setHeader('Content-Type', TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream');
  fs.createReadStream(file).pipe(res);
});

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser();
  const errors = [];
  try {
    for (const [size, viewport] of [['desk', { width: 1366, height: 768 }], ['phone', { width: 390, height: 844 }]]) {
      console.log(`\n[${size}, ${viewport.width} x ${viewport.height}]`);
      const ctx = await browser.createBrowserContext();
      const page = await ctx.newPage();
      await page.setViewport(viewport);
      page.on('pageerror', e => errors.push(`${size}: ${e.message}`));
      // The divisions page stands in blank: a stored session sends the
      // sign-in page there.
      await page.setRequestInterception(true);
      page.on('request', r => {
        (/\/divisions\.html/.test(r.url()) ? r.respond({ status: 200, contentType: 'text/html', body: '<!DOCTYPE html><p>Divisions</p>' }) : r.continue()).catch(() => {});
      });
      const shown = () => page.$eval('#errorMsg', el => ({
        text: el.textContent, visible: el.classList.contains('visible') && el.getBoundingClientRect().height > 0,
        box: (r => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom }))(el.getBoundingClientRect()),
        scrollW: el.scrollWidth, clientW: el.clientWidth,
      }));
      const open = async query => { await page.goto(base + '/index.html' + (query || ''), { waitUntil: 'domcontentloaded' }); await sleep(250); return shown(); };
      const cookies = async () => (await page.cookies(base)).filter(c => c.name === 'fct_signout_note');
      const stored = () => page.evaluate(() => localStorage.getItem('fct_signout_note'));
      const whole = s => s.visible && s.box.left >= 0 && s.box.right <= viewport.width && s.scrollW <= s.clientW + 1;

      // An old tab's schedule save, as builds 2-4 send it: no build named.
      await page.goto(base + '/index.html', { waitUntil: 'domcontentloaded' });
      const answer = await page.evaluate(async () => {
        const r = await fetch('/api/data/fct_conschedule_j1', { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
          body: JSON.stringify({ value: { rows: [] } }) });
        return { status: r.status, body: await r.json() };
      });
      assert(`${size}: an old tab's schedule save is answered 401 with the reload line`, answer.status === 401
        && answer.body.error === 'Reload' && answer.body.detail === pageRev.RELOAD.detail, JSON.stringify(answer));
      const set = await cookies();
      assert(`${size}:   and the browser keeps the note's cookie: old-page, Path /, SameSite Lax, Secure, about 15 minutes`,
        set.length === 1 && set[0].value === 'old-page' && set[0].path === '/' && set[0].sameSite === 'Lax' && set[0].secure === true
        && set[0].expires * 1000 - Date.now() > 14 * 60000 && set[0].expires * 1000 - Date.now() <= 15 * 60000 + 5000, JSON.stringify(set));

      let s = await open();
      assert(`${size}: the sign-in page says the page was out of date and the schedule change was not saved`,
        s.visible && s.text === OLD_PAGE_LINE, JSON.stringify(s));
      assert(`${size}:   the whole line, on the screen`, whole(s), JSON.stringify(s));
      assert(`${size}:   and the cookie is gone`, (await cookies()).length === 0, JSON.stringify(await cookies()));
      s = await open();
      assert(`${size}: read again, it says nothing (once)`, !s.visible && s.text === '', JSON.stringify(s));

      // A current page's note, naming the jobs.
      await page.evaluate(() => localStorage.setItem('fct_signout_note',
        JSON.stringify({ jobs: ['Main Street Park', 'Elm Field', 'North High Stadium'], at: Date.now() })));
      s = await open();
      assert(`${size}: a note in localStorage names the jobs: "A, B and C"`, s.visible
        && s.text === 'You were signed out. Your change to Main Street Park, Elm Field and North High Stadium was not saved: make it again.', JSON.stringify(s));
      assert(`${size}:   the whole line, on the screen`, whole(s), JSON.stringify(s));
      assert(`${size}:   and it is removed`, (await stored()) === null, await stored());
      s = await open();
      assert(`${size}: read again, nothing`, !s.visible, JSON.stringify(s));
      await page.evaluate(() => localStorage.setItem('fct_signout_note', JSON.stringify({ jobs: ['Main Street Park'], at: Date.now() })));
      s = await open();
      assert(`${size}: one job named alone`, s.text === 'You were signed out. Your change to Main Street Park was not saved: make it again.', JSON.stringify(s));
      // A note from a sign out the page stayed through (Stay at a leave
      // prompt), read long after: that page may have saved the change since.
      await page.evaluate(() => localStorage.setItem('fct_signout_note', JSON.stringify({ jobs: ['Main Street Park'], at: Date.now() - 16 * 60000 })));
      s = await open();
      assert(`${size}: a note written more than a quarter of an hour ago is not said, and is removed (regression: before, it was said)`,
        !s.visible && s.text === '' && (await stored()) === null, JSON.stringify(s) + ' ' + await stored());
      await page.evaluate(() => localStorage.setItem('fct_signout_note', JSON.stringify({ jobs: ['Main Street Park'], at: Date.now() - 10 * 60000 })));
      s = await open();
      assert(`${size}:   one ten minutes old is (guard)`, s.text === 'You were signed out. Your change to Main Street Park was not saved: make it again.', JSON.stringify(s));
      await page.evaluate(() => localStorage.setItem('fct_signout_note', '{not json'));
      s = await open();
      assert(`${size}: a note that is not ours: a change was not saved, in plain words, once`,
        s.text === 'You were signed out. Your last change was not saved: make it again.' && (await stored()) === null, JSON.stringify(s));

      // Beside ?expired=1, and with the cookie too.
      await page.evaluate(() => localStorage.setItem('fct_signout_note', JSON.stringify({ jobs: ['Elm Field'], at: Date.now() })));
      await page.evaluate(() => fetch('/api/data/fct_kiewit_conschedule_k1', { method: 'PUT', body: '{}' }));
      s = await open('?expired=1');
      assert(`${size}: with ?expired=1, the session's line first, then each note`, s.visible && s.text === EXPIRED_LINE
        + ' You were signed out. Your change to Elm Field was not saved: make it again. ' + OLD_PAGE_LINE, JSON.stringify(s));
      assert(`${size}:   the whole of it on the screen`, whole(s), JSON.stringify(s));
      s = await open('?expired=1');
      assert(`${size}:   read again: the session's line alone (guard: as before)`, s.text === EXPIRED_LINE, JSON.stringify(s));
      s = await open();
      assert(`${size}: and without it, nothing (guard)`, !s.visible, JSON.stringify(s));

      // A session still stored: the page goes on to the divisions, and the
      // note waits for the next sign-in page.
      const token = 'x.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64') + '.y';
      await page.evaluate(t => {
        localStorage.setItem('fct_token', t);
        localStorage.setItem('fct_signout_note', JSON.stringify({ jobs: ['Elm Field'], at: Date.now() }));
      }, token);
      await page.evaluate(() => fetch('/api/data/fct_conschedule_j2', { method: 'PUT', body: '{}' }));
      await page.goto(base + '/index.html', { waitUntil: 'domcontentloaded' }).catch(() => {});
      await sleep(400);
      assert(`${size}: with a session stored, the page goes on to the divisions, and neither note is removed unread`,
        /\/divisions\.html$/.test(page.url()) && (await stored()) !== null && (await cookies()).length === 1,
        `${page.url()} ${await stored()} ${JSON.stringify(await cookies())}`);
      await page.evaluate(() => localStorage.removeItem('fct_token'));
      s = await open();
      assert(`${size}:   the next sign-in page says both`, s.text === 'You were signed out. Your change to Elm Field was not saved: make it again. ' + OLD_PAGE_LINE,
        JSON.stringify(s));
      await ctx.close();
    }
    assert('no page error', errors.length === 0, errors.join(' | '));
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
