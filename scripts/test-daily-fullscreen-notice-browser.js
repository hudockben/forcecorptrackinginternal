#!/usr/bin/env node
'use strict';
/**
 * Daily Tracking's full screen and the page's red lines, in a real browser,
 * on Turf, Paving, Kiewit Pinetree and Kiewit Mansio, at a desk (1400 x 900)
 * and on a phone (390 x 844).
 *
 * A daily entry's save the server refuses says why in a red line at the top
 * of the window (_drSayRefused, then _jobNotice), above everything, until it
 * is closed with its ×. Daily Tracking's full screen has its own bar at the
 * top (Back, the job's name, the save light, Reload and the rest), and the
 * line used to lie over it: Back and Reload could not be clicked, and the save
 * light could not be seen. The session banner (a 401) did the same. Now, while
 * the view is open, the view is pushed down by the messages' height, kept
 * current as lines come and go; the messages keep their place and look.
 *
 * Checked on each page, desk and phone, with a short and a long invented job
 * name. "Clear" means every part of the control the screen shows is that
 * control (nine points across it), not a message. On the phone the page is
 * wider than the screen: only what is on the screen is checked, and the bar
 * is taller there, so two refused lines are shown where the desk shows one.
 * Fail before the change: 1 (but the banner's own checks), 2's bar checks,
 * 3, 4's bar, PV Preview banner and Totals checks, 6's click on Back, and
 * 7. 8's filter list and row checks fail on the first version of the change
 * (the view moved, they did not).
 *   1  a 401 on an entry's save with no line shown yet: the session banner
 *      is in the message box, and Back, the job's name, the save light and
 *      Reload are clear of it; its Dismiss closes it, the bar back at the top
 *   2  a refused save (400 with a reason) shows its line by the page's own
 *      path, the bar starts below it, and every bar control on the screen is
 *      clear, with the save light at "Update failed", at "2 unsaved row(s) —
 *      will retry" and idle; the same with the long name
 *   3  a real click (a tap on the phone) on Reload turns it to "Loading…"
 *   4  with 1, 2 and 4 lines: the bar, the filter buttons, the Totals row and
 *      the PV Preview banner on the screen are clear; a real click on a
 *      filter button opens its list; each line's words are in view and not
 *      covered; its × closes it, and the bar moves up to the lines left (on
 *      the phone the × lies past the screen's right edge on every tab, as
 *      before: there it is pressed by its own handler)
 *   5  Manage Lists opened from the bar: its ✕ and first tabs hit what they
 *      hit with the view not pushed down (today's placement, compared), and
 *      the dialog sits exactly where it sat with no line shown
 *   6  a real click on Back closes the view; the line is still shown, at the
 *      top of the window with today's look, the view is not pushed down any
 *      more, and nothing on the page under it has moved
 *   7  opened again while lines are still shown, none added after: the bar
 *      starts below them and every bar control on the screen is clear
 *   8  a column's filter list and a row's "Are you sure?" open when a line
 *      comes or goes stay beside the button they came from (the view moves,
 *      they move with it); one in Manage Lists, which does not move, stays
 *      put
 *
 * Run: node scripts/test-daily-fullscreen-notice-browser.js
 *      (no database; skips when playwright is not installed; PW_CHROMIUM
 *      picks the browser; DAILY_FS_PAGES=tracker,paving and
 *      DAILY_FS_VIEWS=desk run only those)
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
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0, TAG = '';
const ok = (l, c, d) => {
  const label = `[${TAG}] ${l}`;
  if (c) { passed++; console.log('  ✓ ' + label); }
  else   { failed++; console.log('  ✗ ' + label + (d !== undefined && d !== '' ? '  — ' + String(d).slice(0, 600) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PAGES = [
  { file: 'tracker.html',         key: 'tracker', division: 'turf',   pre: 'fct_' },
  { file: 'paving.html',          key: 'paving',  division: 'paving', pre: 'fct_paving_' },
  { file: 'kiewit-pinetree.html', key: 'kiewit',  division: 'kiewit', pre: 'fct_kiewit_' },
  { file: 'kiewit-mansio.html',   key: 'mansio',  division: 'mansio', pre: 'fct_mansio_' },
];
const WANT = (process.env.DAILY_FS_PAGES || 'tracker,paving,kiewit,mansio').split(',').map(s => s.trim());
const VIEWS = [
  ['desk',  { viewport: { width: 1400, height: 900 } }],
  ['phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 }],
].filter(([v]) => (process.env.DAILY_FS_VIEWS || 'desk,phone').split(',').includes(v));

// Invented jobs and entries: one short name, one long.
const JOBS = {
  p1: { id: 'p1', 'project-name': 'Sample Field', 'job-number': '1001', status: 'In Progress', bidItems: [] },
  p2: { id: 'p2', 'project-name': 'Sample Township Community Park Multipurpose Field and Track Renovation',
        'job-number': '100200', status: 'In Progress', bidItems: [] },
};
const row = (id, projectId) => ({ id, _projectId: projectId, date: '2026-11-02', employee: 'Sample Worker',
  cost_code: '100', sub_code: 'Grade', labor_hours: '8', rate: '30', quantity: '100' });
const ROWS = [row('r1', 'p1'), row('r2', 'p1'), row('r3', 'p1'), row('r4', 'p1'), row('r5', 'p2'), row('r6', 'p2')];
const TOO_LARGE = { error: 'Invalid', detail: 'A number in this change is too large to store on a daily entry.' };

// In the page: whether what the screen shows of an element is that element.
function probe() {
  window.__fsProbe = {
    hit(el) {
      if (!el) return 'missing';
      const b = el.getBoundingClientRect();
      if (!b.width || !b.height) return 'hidden';
      // What the screen shows of it (on the phone the view and the messages
      // are wider than the screen), all of it: nine points across it, from
      // near its top left to near its bottom right, must each be the element.
      const s = this.screen();
      const l = Math.max(b.left, s.L), r = Math.min(b.right, s.L + s.W);
      const t = Math.max(b.top, s.T), u = Math.min(b.bottom, s.T + s.H);
      if (r - l < 2 || u - t < 2) return 'offscreen';
      for (const fy of [0.15, 0.5, 0.85]) for (const fx of [0.15, 0.5, 0.85]) {
        const at = document.elementFromPoint(l + (r - l) * fx, t + (u - t) * fy);
        if (!at || (at !== el && !el.contains(at))) return 'covered by ' + (at ? (at.id || String(at.className || '') || at.tagName) : 'nothing');
      }
      return 'clear';
    },
    // The screen: what the person sees (on the phone the page is wider than
    // the screen, and the screen starts at its left edge).
    screen() {
      const v = window.visualViewport;
      return v ? { L: v.offsetLeft, T: v.offsetTop, W: v.width, H: v.height }
        : { L: 0, T: 0, W: document.documentElement.clientWidth, H: window.innerHeight };
    },
    onScreen(x, y) { const s = this.screen(); return x >= s.L && x < s.L + s.W && y >= s.T && y < s.T + s.H; },
    view: () => document.getElementById('daily-fullscreen'),
    bar: () => document.getElementById('daily-fullscreen').firstElementChild,
    back: () => document.getElementById('daily-fullscreen').firstElementChild.querySelector('button'),
    frames: () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))),
    // On the phone the screen is panned back to the page's left edge, where
    // a person starts (a focused box or a tap may have panned it).
    async settle() { document.body.scrollIntoView({ inline: 'start', block: 'nearest' }); await this.frames(); },
    // Every control in the bar: name → hit.
    barHits() {
      const bar = this.bar();
      const els = [...bar.querySelectorAll('button, input, label, #daily-fs-title, #dr-save-indicator')];
      return els.map(el => [el.id || (el.textContent || '').trim().slice(0, 16) || el.tagName, this.hit(el)]);
    },
    lines: () => [...document.querySelectorAll('#job-notices .job-notice')].filter(l => /^dr-refused:/.test(l.dataset.key || '')),
  };
}

async function run(browser, cfg, label, opts) {
  TAG = `${cfg.key} ${label}`;
  console.log(`\n${cfg.file} — ${label}`);
  const LISTS = { equipment: [], employees: [{ name: 'Sample Worker' }], suppliers: [] };
  let putAnswer = [200, { ok: true }];
  const ctx = await browser.newContext(opts);
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, r => r.abort());
  await ctx.addInitScript(division => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'sample.user', role: 'admin',
      companyCode: 'SAMPLE', isPlatformAdmin: false, allowedDivisions: [division] }));
    localStorage.setItem('fct_division', division);
  }, cfg.division);
  await ctx.addInitScript(probe);
  await ctx.route('**/api/**', route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname, m = req.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    if (p === '/api/daily-rows') {
      if (m === 'GET') {
        const pid = u.searchParams.get('projectId');
        return json({ rows: ROWS.filter(r => !pid || r._projectId === pid).map(r => ({ ...r })), hasMore: false });
      }
      if (m === 'PUT') return json(putAnswer[1], putAnswer[0]);
      return json({ ok: true });
    }
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',');
      const values = {};
      for (const id of Object.keys(JOBS)) if (keys.includes(cfg.pre + 'project_' + id)) values[cfg.pre + 'project_' + id] = JOBS[id];
      if (keys.includes(cfg.pre + 'lists')) values[cfg.pre + 'lists'] = LISTS;
      return json({ values });
    }
    if (p === '/api/data/' + cfg.pre + 'projects_index') return json({ value: Object.keys(JOBS) });
    if (p === '/api/data/' + cfg.pre + 'lists' && m === 'GET') return json({ value: LISTS });
    if (p.startsWith('/api/data/')) return json({ value: null });
    return json({});
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  const phone = label === 'phone';
  // A real click at a desk, a tap on the phone; short, so a covered control
  // is a failed check rather than a long wait.
  const press = async loc => {
    await E(() => __fsProbe.settle());
    try { await (phone ? loc.tap({ timeout: 4000 }) : loc.click({ timeout: 4000 })); return true; }
    catch (e) { return String(e.message || e).split('\n').filter(l => /intercepts|Timeout|outside/.test(l)).slice(0, 2).join(' ').replace(/\u001b\[\d+m/g, ''); }
  };
  // A message's own button (× or Dismiss). On the phone the page is wider
  // than the screen, and the message box spans the page, so its button lies
  // past the screen's right edge on every tab, as before this change: there
  // it is pressed by its own handler, and said so; anywhere on the screen,
  // for real.
  const pressMsgButton = async loc => {
    await E(() => __fsProbe.settle());
    const off = await loc.evaluate(el => { const b = el.getBoundingClientRect(); return !__fsProbe.onScreen(b.left + b.width / 2, b.top + b.height / 2); });
    if (phone && off) { await loc.evaluate(el => el.click()); console.log('    (phone: the message\'s button is past the screen\'s right edge, as before; pressed by its handler)'); return true; }
    return press(loc);
  };
  const E = (fn, arg) => page.evaluate(fn, arg);

  await page.goto((await BASE) + '/' + cfg.file);
  await page.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.length === 2
    && projectsList.every(p => (p.dailyRows || []).length >= 2), null, { timeout: 30000 });
  await sleep(800);
  // Any line the page shows at load is closed first; only the lines this test
  // adds are counted.
  await E(() => {
    document.querySelectorAll('#job-notices .job-notice-close').forEach(x => x.click());
    const b = document.getElementById('save-error-banner'); if (b) b.style.display = 'none';
  });
  const under = () => E(() => {
    const r = el => { if (!el) return null; const b = el.getBoundingClientRect(); return [b.top, b.left, b.width, b.height].map(Math.round).join(','); };
    return { nav: r(document.querySelector('.tab-bar')), body: r(document.body), scroll: window.scrollY };
  });
  const before = await under();

  // ── 1. A 401 with no line shown yet ────────────────────────────────────
  await E(() => openDailyView('p1'));
  await page.waitForFunction(() => document.querySelectorAll('#daily-tbody-p1 tr').length >= 4, null, { timeout: 15000 });
  const hadBox = await E(() => !!document.getElementById('job-notices') && document.querySelectorAll('#job-notices .job-notice').length);
  putAnswer = [401, { error: 'Unauthorized' }];
  await E(() => { const r = getProj('p1').dailyRows.find(x => x.id === 'r1'); _drPutNow(r.id, r); });
  await page.waitForFunction(() => document.getElementById('save-error-banner').style.display !== 'none', null, { timeout: 10000 });
  await E(() => __fsProbe.settle());
  const s401 = await E(() => {
    const P = __fsProbe, banner = document.getElementById('save-error-banner');
    const reload = P.hit(document.getElementById('daily-fs-reload'));
    return { inBox: !!(banner.parentElement && banner.parentElement.id === 'job-notices'),
      back: P.hit(P.back()), title: P.hit(document.getElementById('daily-fs-title')),
      light: P.hit(document.getElementById('dr-save-indicator')), reload,
      banner: P.hit(document.getElementById('save-error-msg')) };
  });
  ok('1  a 401 with no line yet: the session banner is in the message box', s401.inBox, JSON.stringify({ hadBox, ...s401 }));
  ok('1  … and Back is clear of it', s401.back === 'clear', s401.back);
  ok('1  … and the job\'s name and the save light are clear of it', s401.title === 'clear' && s401.light === 'clear', JSON.stringify(s401));
  ok('1  … and Reload is clear of it' + (s401.reload === 'offscreen' ? ' (past the screen\'s edge here)' : ''),
    s401.reload === 'clear' || (phone && s401.reload === 'offscreen'), s401.reload);
  ok('1  … and the banner itself is in view, not covered', s401.banner === 'clear', s401.banner);
  // Dismissed: the view goes back up.
  const dismissed = await pressMsgButton(page.locator('#save-error-banner button:has-text("Dismiss")'));
  await E(() => __fsProbe.settle());
  const afterDismiss = await E(() => ({ shown: document.getElementById('save-error-banner').style.display !== 'none',
    barTop: Math.round(__fsProbe.bar().getBoundingClientRect().top) }));
  ok('1  the banner\'s Dismiss closes it, and the bar is back at the top', dismissed === true && !afterDismiss.shown && afterDismiss.barTop === 0,
    JSON.stringify({ dismissed, ...afterDismiss }));
  // Where Manage Lists sits with no line shown: section 5 holds the dialog to
  // this, a fixed mark, not only to itself with the view's padding taken off.
  const dialogAt = () => E(() => {
    const o = document.getElementById('modal-overlay'), m = o.querySelector('.modal'), b = m.getBoundingClientRect();
    return { pad: getComputedStyle(o).paddingTop, inline: o.style.paddingTop, rect: [b.left, b.top, b.width, b.height].map(Math.round).join(',') };
  });
  await E(() => openModal());
  await E(() => __fsProbe.settle());
  const dialogMark = await dialogAt();
  await E(() => closeModal());

  // ── 2. A refused save: its line, and every bar control on the screen ────
  putAnswer = [400, TOO_LARGE];
  // The lines shown are those of these entries' refused saves: any other
  // this test added is closed, each missing one is a save of that entry,
  // refused (400 with a reason), by the page's own path.
  const refuse = ids => E(async ids => {
    __fsProbe.lines().filter(l => !ids.includes(l.dataset.key.slice('dr-refused:'.length)))
      .forEach(l => l.querySelector('.job-notice-close').click());
    for (const id of ids) {
      if (__fsProbe.lines().some(l => l.dataset.key === 'dr-refused:' + id)) continue;
      const r = projectsList.flatMap(p => p.dailyRows || []).find(x => x.id === id);
      _drPutNow(r.id, r);
    }
  }, ids);
  const lineCount = () => E(() => __fsProbe.lines().length);
  const waitLines = n => page.waitForFunction(n => __fsProbe.lines().length === n, n, { timeout: 10000 }).then(() => true, () => false);
  // On the phone the bar is taller (the job's name wraps), and one line
  // reaches only its top: two are shown there.
  const FIRST = phone ? ['r1', 'r2'] : ['r1'];
  await refuse(FIRST);
  ok(`2  a refused save shows its line (the page's own path; ${FIRST.length} shown)`, await waitLines(FIRST.length), await lineCount());
  const lineText = await E(() => (__fsProbe.lines()[0] || {}).textContent || '');
  ok('2  … saying why', /was not saved: A number in this change is too large to store on a daily entry\./.test(lineText), lineText);
  // Always on the screen, desk and phone; the rest are checked where they are.
  const MUST = ['Back', 'daily-fs-title', 'dr-save-indicator'];
  async function barClear(what, sec = '2') {
    await E(() => __fsProbe.settle());
    const hits = await E(() => __fsProbe.barHits());
    const checked = hits.filter(([, h]) => h !== 'offscreen' && h !== 'hidden');
    const bad = checked.filter(([, h]) => h !== 'clear');
    const named = MUST.every(n => checked.some(([k, h]) => (k === n || k.includes(n)) && h === 'clear'));
    ok(`${sec}  ${what}: every bar control on the screen is clear (${checked.length} checked)`, !bad.length && named,
      JSON.stringify(bad.length ? bad : hits));
  }
  await barClear('save light at "Update failed"');
  await E(() => _drShowSave('error', '2 unsaved row(s) — will retry'));
  await barClear('save light at "2 unsaved row(s) — will retry"');
  await E(() => _drShowSave('idle', ''));
  await barClear('save light idle');
  const geo = () => E(() => {
    const box = document.getElementById('job-notices');
    const bh = box ? box.getBoundingClientRect() : { height: 0, bottom: 0 };
    return { boxH: Math.ceil(bh.height), boxBottom: bh.bottom, barTop: __fsProbe.bar().getBoundingClientRect().top };
  });
  let g = await geo();
  ok('2  the bar starts below the lines', g.barTop >= g.boxBottom - 0.5, JSON.stringify(g));

  // ── 3. Reload, clicked for real ────────────────────────────────────────
  await E(() => {
    const b = document.getElementById('daily-fs-reload');
    window.__sawLoading = false;
    new MutationObserver(() => { if (/Loading/.test(b.textContent)) window.__sawLoading = true; })
      .observe(b, { childList: true, characterData: true, subtree: true });
  });
  const reloaded = await press(page.locator('#daily-fs-reload'));
  const sawLoading = await E(() => window.__sawLoading || /Loading/.test(document.getElementById('daily-fs-reload').textContent));
  ok('3  a real ' + (phone ? 'tap' : 'click') + ' on Reload turns it to "Loading…"', reloaded === true && sawLoading, String(reloaded));
  await page.waitForFunction(() => !document.getElementById('daily-fs-reload').disabled, null, { timeout: 15000 }).catch(() => {});

  // ── 4 and 5. With 1, 2 and 4 lines ─────────────────────────────────────
  await E(() => { const t = document.getElementById('pv-toggle'); t.checked = true; pvPreviewToggle(true); document.getElementById('pv-rate-input').blur(); });
  for (const n of [1, 2, 4]) {
    await refuse(['r1', 'r2', 'r3', 'r4'].slice(0, n));
    ok(`4  ${n} line(s) shown`, await waitLines(n), await lineCount());
    await E(() => __fsProbe.settle());
    const s = await E(() => {
      const P = __fsProbe, view = P.view();
      const onScreen = h => h !== 'offscreen' && h !== 'hidden';
      const cfb = [...view.querySelectorAll('.cfb')].map(el => [el.dataset.f, P.hit(el)]).filter(([, h]) => onScreen(h));
      const totals = [...view.querySelectorAll('.totals-row th')].map(el => [el.id || el.className, P.hit(el)]).filter(([, h]) => onScreen(h));
      const pv = P.hit(document.getElementById('pv-banner'));
      const sc = P.screen();
      const lines = P.lines().map(l => {
        const m = l.querySelector('.job-notice-msg'), b = m.getBoundingClientRect();
        return { inView: b.top >= sc.T && b.bottom <= sc.T + sc.H && b.left >= sc.L && b.left < sc.L + sc.W, hit: P.hit(m),
          rect: [b.left, b.top, b.width, b.height].map(Math.round).join(','), sc: JSON.stringify(sc) };
      });
      const bar = P.barHits().filter(([, h]) => onScreen(h) && h !== 'clear');
      return { cfb, totals, pv, lines, bar };
    });
    const badCfb = s.cfb.filter(([, h]) => h !== 'clear');
    ok(`4  ${n} line(s): the filter buttons on the screen are clear (${s.cfb.length})`, s.cfb.length >= 3 && !badCfb.length, JSON.stringify(badCfb.length ? badCfb : s.cfb));
    const badTot = s.totals.filter(([, h]) => h !== 'clear');
    ok(`4  ${n} line(s): the Totals row on the screen is clear (${s.totals.length})`, s.totals.length >= 1 && !badTot.length, JSON.stringify(badTot.length ? badTot : s.totals));
    ok(`4  ${n} line(s): the PV Preview banner is clear`, s.pv === 'clear', s.pv);
    ok(`4  ${n} line(s): the bar is clear`, !s.bar.length, JSON.stringify(s.bar));
    ok(`4  ${n} line(s): each line's words are in view and not covered`,
      s.lines.length === n && s.lines.every(l => l.inView && l.hit === 'clear'), JSON.stringify(s.lines));
    g = await geo();
    ok(`4  ${n} line(s): the bar starts below the lines`, g.barTop >= g.boxBottom - 0.5, JSON.stringify(g));

    // A real click on a filter button opens its list.
    const f = s.cfb.length ? s.cfb[0][0] : 'date';
    const clicked = await press(page.locator(`#daily-fullscreen .cfb[data-f="${f}"]`));
    const ddOpen = await E(() => document.getElementById('daily-filter-dd').style.display === 'flex');
    ok(`4  ${n} line(s): a real ${phone ? 'tap' : 'click'} on a filter button opens its list`, clicked === true && ddOpen, String(clicked));
    await E(() => { document.getElementById('daily-filter-dd').style.display = 'none'; });

    // 5. Manage Lists from the bar, compared with the view not pushed down.
    const ml = page.locator('#daily-fullscreen button:has-text("Manage Lists")');
    const mlOn = await E(() => {
      const b = [...__fsProbe.bar().querySelectorAll('button')].find(x => /Manage Lists/.test(x.textContent));
      return b ? __fsProbe.hit(b) : 'missing';
    });
    if (mlOn === 'clear') await press(ml); else await E(() => openModal());
    await page.waitForFunction(() => document.getElementById('modal-overlay').classList.contains('open'), null, { timeout: 5000 }).catch(() => {});
    await E(() => __fsProbe.settle());
    const cmp = await E(async () => {
      const P = __fsProbe, view = P.view();
      const els = [document.getElementById('modal-close-btn'), ...[...document.querySelectorAll('#modal-tabs .modal-tab-btn')].slice(0, 3)];
      const now = els.map(el => P.hit(el));
      const kept = view.style.paddingTop;
      view.style.paddingTop = '0px';
      await P.frames();
      const today = els.map(el => P.hit(el));
      view.style.paddingTop = kept;
      await P.frames();
      return { open: document.getElementById('modal-overlay').classList.contains('open'), now, today };
    });
    ok(`5  ${n} line(s): Manage Lists' ✕ and first tabs hit what they hit with the view not pushed down`,
      cmp.open && JSON.stringify(cmp.now) === JSON.stringify(cmp.today), JSON.stringify(cmp));
    const dialogNow = await dialogAt();
    ok(`5  ${n} line(s): Manage Lists sits exactly where it sat with no line shown (today's placement)`,
      cmp.open && JSON.stringify(dialogNow) === JSON.stringify(dialogMark), JSON.stringify({ dialogMark, dialogNow }));
    await E(() => closeModal());
    await E(() => __fsProbe.settle());

    // The last line's ×, for real: closed, and the bar moves up to what is left.
    const xs = page.locator('#job-notices .job-notice[data-key^="dr-refused:"] .job-notice-close');
    const closed = await pressMsgButton(xs.nth(n - 1));
    const left = await waitLines(n - 1);
    await E(() => __fsProbe.settle());
    g = await geo();
    ok(`4  ${n} line(s): the last line's × closes it, and the bar moves up to the lines left`,
      closed === true && left && Math.abs(g.barTop - g.boxH) <= 1, JSON.stringify({ closed, left, ...g }));
  }
  await E(() => { const t = document.getElementById('pv-toggle'); t.checked = false; pvPreviewToggle(false); });

  // ── 6. Back, clicked for real, with lines shown ────────────────────────
  await refuse(FIRST);
  await waitLines(FIRST.length);
  const backed = await press(page.locator('#daily-fullscreen > div:first-child > button').first());
  const shut = await E(() => document.getElementById('daily-fullscreen').style.display === 'none');
  ok('6  a real ' + (phone ? 'tap' : 'click') + ' on Back closes the view', backed === true && shut, String(backed));
  if (!shut) await E(() => closeDailyView());
  await E(() => __fsProbe.settle());
  const closedLook = await E(() => {
    const box = document.getElementById('job-notices'), cs = getComputedStyle(box), line = __fsProbe.lines()[0];
    const view = document.getElementById('daily-fullscreen');
    return { top: Math.round(box.getBoundingClientRect().top), position: cs.position, z: cs.zIndex, left: cs.left,
      lineShown: !!line && line.getBoundingClientRect().height > 0, lineBg: line ? getComputedStyle(line).backgroundColor : '',
      msg: line ? __fsProbe.hit(line.querySelector('.job-notice-msg')) : 'missing',
      viewPad: getComputedStyle(view).paddingTop, viewPadInline: view.style.paddingTop };
  });
  ok('6  closed: the line is still shown, at the top of the window, red as before',
    closedLook.lineShown && closedLook.top === 0 && closedLook.position === 'fixed' && closedLook.z === '9999'
      && closedLook.left === '0px' && closedLook.lineBg === 'rgb(185, 28, 28)' && closedLook.msg === 'clear', JSON.stringify(closedLook));
  ok('6  closed: the view is no longer pushed down', closedLook.viewPad === '0px' && closedLook.viewPadInline === '', JSON.stringify(closedLook));
  const after = await under();
  ok('6  closed: nothing on the page under the line has moved', JSON.stringify(after) === JSON.stringify(before),
    JSON.stringify({ before, after }));

  // ── The long name: the bar wraps (on the phone), still clear ───────────
  await E(() => openDailyView('p2'));
  await page.waitForFunction(() => document.querySelectorAll('#daily-tbody-p2 tr').length >= 2, null, { timeout: 15000 });
  await refuse([...FIRST, 'r5']);
  await waitLines(FIRST.length + 1);
  await E(() => _drShowSave('error', '2 unsaved row(s) — will retry'));
  await barClear(`a long job name, ${FIRST.length + 1} lines`);
  g = await geo();
  ok('2  a long job name: the bar starts below the lines', g.barTop >= g.boxBottom - 0.5, JSON.stringify(g));
  const backed2 = await press(page.locator('#daily-fullscreen > div:first-child > button').first());
  const shut2 = await E(() => document.getElementById('daily-fullscreen').style.display === 'none');
  ok('6  a long job name: a real ' + (phone ? 'tap' : 'click') + ' on Back closes the view', backed2 === true && shut2, String(backed2));
  if (!shut2) await E(() => closeDailyView());

  // ── 7. Opened again with lines still shown, none added after ──────────
  const stillShown = await lineCount();
  await E(() => openDailyView('p1'));
  await page.waitForFunction(() => document.querySelectorAll('#daily-tbody-p1 tr').length >= 4, null, { timeout: 15000 });
  await sleep(300);
  ok(`7  opened again with ${stillShown} line(s) still shown, none added: they are the same lines`,
    stillShown >= 2 && (await lineCount()) === stillShown, `${stillShown} → ${await lineCount()}`);
  await barClear(`opened again with ${stillShown} lines already shown`, '7');
  g = await geo();
  ok('7  … and the bar starts below them', g.barTop >= g.boxBottom - 0.5 && g.boxH > 0, JSON.stringify(g));

  // ── 8. What is open from the view moves with it ────────────────────────
  // A list or a confirm, open while a line comes or goes: where it sits
  // against the button it came from, before and after. The lines come by the
  // page's own _jobNotice (as a refused save's line does) with the save light
  // left as it is, so only the lines move the view here.
  await refuse([]);
  await waitLines(0);
  await E(() => { _drShowSave('idle', ''); return __fsProbe.settle(); });
  const linesCome = n => E(n => {
    for (let i = 0; i < n; i++) _jobNotice('dr-refused:s8-' + i, 'A daily entry on Sample Field was not saved: Sample reason ' + (i + 1) + '.');
  }, n);
  const against = (popSel, btnSel) => E(([popSel, btnSel]) => {
    const pop = document.querySelector(popSel), btn = document.querySelector(btnSel);
    if (!pop || !btn || getComputedStyle(pop).display === 'none') return null;
    const p = pop.getBoundingClientRect(), b = btn.getBoundingClientRect();
    return { gap: Math.round(p.top - b.bottom), btnBottom: Math.round(b.bottom), popTop: Math.round(p.top), btnHit: __fsProbe.hit(btn) };
  }, [popSel, btnSel]);
  const near = (a, b) => !!a && !!b && Math.abs(a.gap - b.gap) <= 1;
  const settled = async n => { const w = await waitLines(n); await E(() => __fsProbe.frames()); return w; };
  // The column's filter list.
  const fcol = await E(() => {
    const on = [...document.querySelectorAll('#daily-fullscreen .cfb')].find(el => !/offscreen|hidden/.test(__fsProbe.hit(el)));
    return on ? on.dataset.f : null;
  });
  const fbtn = `#daily-fullscreen .cfb[data-f="${fcol}"]`;
  const fOpened = fcol ? await press(page.locator(fbtn)) : 'no filter button on the screen';
  const f0 = await against('#daily-filter-dd', fbtn);
  await linesCome(FIRST.length);
  const fLines = await settled(FIRST.length);
  const f1 = await against('#daily-filter-dd', fbtn);
  ok(`8  a column's filter list open as ${FIRST.length} line(s) come: it moves with the view, beside its button, which it does not cover`,
    fOpened === true && fLines && near(f0, f1) && f1.btnBottom > f0.btnBottom && f1.btnHit === 'clear', JSON.stringify({ fOpened, f0, f1 }));
  // A line can go without a click (_jobNoticeClear, as when what it was
  // about lands); a click anywhere, its × too, closes the list, as always.
  await E(() => _jobNoticeClear(__fsProbe.lines().pop().dataset.key));
  await settled(FIRST.length - 1);
  const f2 = await against('#daily-filter-dd', fbtn);
  ok('8  … and as a line goes, back up with it', near(f0, f2) && f2.btnBottom < f1.btnBottom, JSON.stringify({ f0, f1, f2 }));
  await E(() => { document.getElementById('daily-filter-dd').style.display = 'none'; });
  // A row's "Are you sure?" (never answered Yes here).
  await refuse([]);
  await settled(0);
  const xbtn = '#daily-tbody-p1 .del-btn[data-tab="daily"]';
  const xOn = await E(sel => { const b = document.querySelector(sel); const r = b.getBoundingClientRect(); return __fsProbe.onScreen(r.left + r.width / 2, r.top + r.height / 2); }, xbtn);
  if (xOn) await press(page.locator(xbtn).first());
  else { await E(sel => document.querySelector(sel).click(), xbtn); console.log('    (phone: the row\'s ✕ is past the screen\'s right edge; pressed by its handler)'); }
  const x0 = await against('.del-confirm', xbtn);
  await linesCome(FIRST.length);
  const xLines = await settled(FIRST.length);
  const x1 = await against('.del-confirm', xbtn);
  ok(`8  a row's "Are you sure?" open as ${FIRST.length} line(s) come: it moves with the view, beside the row's ✕`,
    xLines && near(x0, x1) && x1.btnBottom > x0.btnBottom, JSON.stringify({ x0, x1 }));
  await E(() => _jobNoticeClear(__fsProbe.lines().pop().dataset.key));
  await settled(FIRST.length - 1);
  const x2 = await against('.del-confirm', xbtn);
  ok('8  … and as a line goes, back up with it', near(x0, x2) && x2.btnBottom < x1.btnBottom, JSON.stringify({ x0, x1, x2 }));
  await E(() => removeDelConfirm());
  // One in Manage Lists: the dialog does not move, and neither does it.
  await refuse([]);
  await settled(0);
  await E(() => { openModal(); document.querySelector('#modal-tabs .modal-tab-btn[data-list="employees"]').click(); });
  await E(() => __fsProbe.frames());
  const lbtn = '#modal-overlay .remove-item[data-key]';
  await E(sel => document.querySelector(sel).click(), lbtn);
  const l0 = await against('.del-confirm', lbtn);
  await linesCome(FIRST.length);
  const lLines = await settled(FIRST.length);
  const l1 = await against('.del-confirm', lbtn);
  ok(`8  an entry's "Are you sure?" in Manage Lists as ${FIRST.length} line(s) come: it and the dialog stay where they were`,
    lLines && !!l0 && !!l1 && l0.popTop === l1.popTop && l0.btnBottom === l1.btnBottom, JSON.stringify({ l0, l1 }));
  await E(() => { removeDelConfirm(); closeModal(); closeDailyView(); });

  ok('no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch(fs.existsSync(CHROME) ? { executablePath: CHROME } : {});
  try {
    for (const cfg of PAGES.filter(p => WANT.includes(p.key))) {
      for (const [label, opts] of VIEWS) await run(browser, cfg, label, opts);
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
