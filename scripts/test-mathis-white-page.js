#!/usr/bin/env node
'use strict';
/**
 * The white Mathis page (mathis.html over mathis.js and mathis-neurons.js),
 * in a real browser.
 *
 * Run: node scripts/test-mathis-white-page.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *
 * The owner's words (2026-12-16, of the map before the site plan, quoted
 * as written; the same holds for the site plan's drawing):
 *   - "in the prompt chat can you make the background white & the make sure
 *     the neuron are sharp and not blurry, just want to this to be as
 *     visually appearing as possible" (shown two previews, they chose the
 *     all-white page);
 *   - "make that purple ask button green to stick with out colors" (the
 *     app's green, #22c55e family);
 *   - "also add a subtle synced with time frame in the top right so user
 *     knows when the module was last caught up".
 *
 * What it holds the page to:
 *   - white: the page, the bar, the prompt, the drawers and the division
 *     card are light;
 *   - green: the Ask button is a solid green whose words pass AA, every
 *     focus ring (the bar, the prompt's buttons, the map's work areas) is the
 *     green at 3:1 or more against white, the prompt's ring once there is
 *     text is green, the card's "Ask only about…" button and the Library
 *     chip are green, links are green; no interface colour is left in the
 *     old indigo;
 *   - sharp: the map's scene is drawn at the device's pixel ratio up to 2
 *     (its canvas backing store against its CSS box: 1 at 1x, 2 at 2x, 2 at
 *     3x, 2 in a 2560×1300 window at 2x), no canvas is drawn at a fraction of its box and scaled up except
 *     the signal layer the map documents (moving dots, at CSS resolution,
 *     halved under load), and nothing is drawn into a canvas upscaled (the
 *     old blurred depth layer was a canvas a fifth the size, drawn 5x);
 *   - the synced indicator, top right: nothing before the figures first
 *     answer (never a made-up time); "Synced just now" after; its words
 *     follow the clock (a mocked one) every half minute with no endless
 *     CSS animation; the age is the server's own time of the figures (asOf
 *     against its Date header), so figures the server kept 4 minutes say so
 *     and a browser clock set hours wrong changes nothing; a failed refresh
 *     keeps the last time and turns amber; past 15 minutes it says the
 *     figures are out of date; the exact time is its tooltip, which is also
 *     its name (said once: no description repeating it); no aria-live
 *     anywhere on it, its words hidden from screen readers and its name
 *     unchanged by the clock; a click reads the figures again, at most once
 *     every 30 s; nothing for a login with no figures (no divisions, field
 *     only, an older server); up to 480 px it is a dot at the bar's end,
 *     from 481 px a few short words, from 601 px the long ones, and in every
 *     state at every width from 390 to 700 px the bar fits the screen;
 *   - small grey words (the first-visit hint, the placeholder, a table's
 *     dash, the card's footer, every visible word) pass AA on white;
 *   - the dark division pages are untouched: plain mathis.js on a dark page
 *     like a job page's is, pixel for pixel, what it was at c826f2d (the
 *     launcher, and the open panel held at its old height: m20 made the
 *     panel taller where the window has the room, and nothing else);
 *   - a phone's prompt says "Ask anything…".
 *
 * Harness: a stub server (like test-mathis-narrow-widget.js's) serving the
 * repository's own page, widget and map, answering the Mathis endpoints
 * with invented, round figures (nothing here is DataWatch data). The test
 * runs against whatever files sit beside it: copied into a worktree of an
 * older commit, it runs against that commit's page.
 */
const path = require('path');
const http = require('http');
const fs   = require('fs');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, f));
// The widget as it was before the white page, for the division-page picture.
const BASE_SHA = 'c826f2d';
function gitShow(spec) {
  try { return execFileSync('git', ['show', spec], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return null; }
}

// ── Colours ─────────────────────────────────────────────────────────────────
const lum = c => {
  const m = String(c).match(/[\d.]+/g).map(Number);
  const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]);
};
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const WHITE = 'rgb(255, 255, 255)';
const GREEN = 'rgb(21, 128, 61)';        // #15803d: the page's --accent, --ring and --link
const GREEN_SOFT = 'rgb(22, 163, 74)';   // #16a34a: the prompt's ring, the synced dot
const isGreen = c => { const m = String(c).match(/[\d.]+/g).map(Number); return m[1] > m[0] * 1.5 && m[1] > m[2] * 1.5; };
// The old interface indigo (#4f46e5, its hover #4338ca), the drawer's old
// blue ring (#8ab4ff) and the old link blue (#2563eb).
const OLD_ACCENTS = ['rgb(79, 70, 229)', 'rgb(67, 56, 202)', 'rgb(138, 180, 255)', 'rgb(37, 99, 235)'];

// ── Stand-in data ───────────────────────────────────────────────────────────
const DIVS = { turf: 'Turf Management', paving: 'Paving', quarry: 'Quarry' };
const PROFILES = {
  admin: { turf: 'full', paving: 'basic', quarry: 'basic' },
  // Holds divisions, but the figures come back with none (a login whose
  // divisions give the map nothing to show).
  nopulse: { turf: 'basic' },
  field: null,
};
const F = (key, label, short, value, extra) => Object.assign({ key, label, short, value }, extra || {});
const FIGS = {
  turf: [F('overBudget', 'Jobs trending over budget', 'over budget', 3, { ask: 'Which Turf Management jobs are trending over budget?' }),
    F('activeJobs', 'Active jobs', 'active jobs', 10)],
  paving: [F('activeJobs', 'Active jobs', 'active jobs', 8)],
  quarry: [F('loadsWeek', 'Loads sold this week', 'loads this week', 300)],
};
const DARK_PAGE = sub => '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Paving</title>' +
  // A job page's own dark look (the variables the widget reads).
  '<style>:root{--bg:#0a0a0f;--surface:#111118;--surface2:#1a1a26;--card:#111118;--border:#24242f;--text:#e4e4e7;--muted:#8b8b9a;' +
  '--green:#22c55e;--red:#ef4444;--amber:#fbbf24}body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,sans-serif}' +
  'h1{font-size:20px;padding:24px}</style>' +
  '<script>const DIVISION = \'paving\';</script><script src="' + sub + 'mathis.js" defer></script></head><body><h1>Paving</h1></body></html>';

// ── The stub server ─────────────────────────────────────────────────────────
function startStub() {
  const S = { profile: 'admin', pulse: 'ok', pulseDelay: 0, asOfAge: 0, oldServer: false, hits: { pulse: 0 }, lastAsOf: null };
  const BASE_JS = gitShow(BASE_SHA + ':mathis.js');
  S.baseAvailable = Boolean(BASE_JS);
  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const file = (res, body, type) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname, sp = u.searchParams;
    if (p === '/api/ai/mathis-module') {
      const prof = PROFILES[S.profile];
      if (sp.get('catalog')) {
        if (!prof) return json(res, 200, { fieldOnly: true, divisions: [], datasets: [] });
        return json(res, 200, {
          fieldOnly: false,
          divisions: Object.entries(prof).map(([k, level]) => ({ division: k, name: DIVS[k], level, means: 'stand-in', narrows: true })),
          datasets: [{ key: 'jobs', label: 'Jobs', bestTier: 'full' }, { key: 'daily_entries', label: 'Daily entries', bestTier: 'full' }],
        });
      }
      if (sp.get('pulse')) {
        S.hits.pulse++;
        const answer = () => {
          if (S.oldServer) return json(res, 404, { error: 'Not found.' });
          if (S.pulse === 'fail') return json(res, 503, { error: 'The figures could not be read just now.' });
          // The figures as the server kept them: asOfAge ms ago, by its clock.
          const asOf = new Date(Date.now() - S.asOfAge).toISOString();
          S.lastAsOf = asOf;
          if (!prof || S.profile === 'nopulse') return json(res, 200, { asOf, divisions: [] });
          return json(res, 200, {
            asOf, today: asOf.slice(0, 10),
            divisions: Object.entries(prof).map(([k, level]) => ({ division: k, level, figures: FIGS[k] || [], unreadable: [], attention: [] })),
          });
        };
        return S.pulseDelay ? setTimeout(answer, S.pulseDelay) : answer();
      }
      return json(res, 200, { threads: [] });
    }
    if (p === '/api/ai/mathis-library') {
      if (sp.get('probe')) return json(res, 200, { library: true, limits: {} });
      return json(res, 200, { documents: [{ id: 9, title: 'Sample — Equipment rental terms', status: 'ready', kind: 'pdf', sizeBytes: 20000,
        mine: true, visibility: 'private', downloadable: true, canManage: true, createdAt: new Date().toISOString() }],
      targets: [{ visibility: 'private', name: 'Only me' }], limits: {} });
    }
    if (p === '/api/ai/mathis' && req.method === 'POST') {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        const send = (e, d) => { try { res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`); } catch { /* closed */ } };
        setTimeout(() => send('text', { text: 'Stand-in answer — not read from DataWatch.' }), 60);
        setTimeout(() => { send('done', { threadId: 42, turnsRemaining: null }); res.end(); }, 200);
      });
      return;
    }
    if (p === '/mathis.html') return file(res, src('mathis.html'), 'text/html; charset=utf-8');
    if (p === '/mathis.js') return file(res, src('mathis.js'), 'text/javascript; charset=utf-8');
    if (p === '/mathis-neurons.js') return file(res, src('mathis-neurons.js'), 'text/javascript; charset=utf-8');
    // A dark division page, as the job pages load the widget: plain
    // mathis.js, no module slot. /base/ is the same page over the widget as
    // it was at BASE_SHA.
    if (p === '/division.html') return file(res, DARK_PAGE(''), 'text/html; charset=utf-8');
    if (p === '/base/division.html' && BASE_JS) return file(res, DARK_PAGE(''), 'text/html; charset=utf-8');
    if (p === '/base/mathis.js' && BASE_JS) return file(res, BASE_JS, 'text/javascript; charset=utf-8');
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
  const EXPECTED = /Failed to load resource: the server responded with a status of (404|503|403)/;

  async function open(o = {}) {
    S.profile = o.profile || 'admin';
    S.pulse = o.pulse || 'ok';
    S.pulseDelay = o.pulseDelay || 0;
    S.asOfAge = o.asOfAge || 0;
    S.oldServer = Boolean(o.oldServer);
    S.hits = { pulse: 0 };
    const ctx = await browser.newContext({
      viewport: o.viewport || { width: 1440, height: 900 }, deviceScaleFactor: o.dsf || 1,
      isMobile: Boolean(o.mobile), hasTouch: Boolean(o.mobile),
    });
    const p = await ctx.newPage();
    p.setDefaultTimeout(8000);
    p.errors = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    if (o.clock) await p.clock.install(o.clockAt ? { time: o.clockAt } : undefined);
    await p.addInitScript(firstVisit => {
      localStorage.setItem('fct_token', 't');
      localStorage.setItem('fct_user', JSON.stringify({ username: 'preview' }));
      // o.firstVisit: the first-visit hint by the prompt is shown.
      if (firstVisit) localStorage.removeItem('fct_mathis_scope_hint');
      else localStorage.setItem('fct_mathis_scope_hint', 'done');
      let hidden = false;
      Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => hidden });
      Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
      window.__setHidden = h => { hidden = h; document.dispatchEvent(new Event('visibilitychange')); };
      // Every image drawn into a 2D canvas larger than it is (in device
      // pixels): an upscaled layer is a blurred one.
      window.__upscaled = [];
      const wrap = proto => {
        if (!proto || !proto.drawImage) return;
        const orig = proto.drawImage;
        proto.drawImage = function (img, ...a) {
          try {
            const isPic = (typeof HTMLCanvasElement !== 'undefined' && img instanceof HTMLCanvasElement)
              || (typeof OffscreenCanvas !== 'undefined' && img instanceof OffscreenCanvas)
              || (typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap);
            if (isPic) {
              const sw = a.length >= 8 ? a[2] : img.width, sh = a.length >= 8 ? a[3] : img.height;
              const dw = a.length >= 8 ? a[6] : a.length >= 4 ? a[2] : img.width, dh = a.length >= 8 ? a[7] : a.length >= 4 ? a[3] : img.height;
              const t = this.getTransform();
              const kx = Math.hypot(t.a, t.b), ky = Math.hypot(t.c, t.d);
              if (sw > 0 && sh > 0 && (dw * kx / sw > 1.25 || dh * ky / sh > 1.25)) {
                window.__upscaled.push(Math.round(sw) + 'x' + Math.round(sh) + '→' + Math.round(dw * kx) + 'x' + Math.round(dh * ky));
              }
            }
          } catch { /* measuring only */ }
          return orig.call(this, img, ...a);
        };
      };
      wrap(window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype);
      wrap(window.OffscreenCanvasRenderingContext2D && OffscreenCanvasRenderingContext2D.prototype);
    }, Boolean(o.firstVisit));
    await p.goto(base + (o.path || '/mathis.html'));
    if (o.noWait) return p;
    if (!o.path) await p.waitForSelector('.mn-layer.mn-ready', { timeout: 6000 }).catch(() => {});
    await p.waitForTimeout(o.settle || 400);
    return p;
  }
  const close = p => p.context().close();
  const css = (p, sel, prop) => p.$eval(sel, (el, pr) => getComputedStyle(el)[pr], prop);
  const synced = p => p.evaluate(() => {
    const b = document.getElementById('synced');
    if (!b) return null;
    const st = getComputedStyle(b);
    const shown = !b.hidden && st.display !== 'none' && st.visibility !== 'hidden';
    const vis = el => el && getComputedStyle(el).display !== 'none';
    const long = b.querySelector('.s-long'), short = b.querySelector('.s-short');
    return { shown, text: shown ? [long, short].filter(vis).map(e => e.textContent).join('') : '',
      long: long ? long.textContent : '', short: short ? short.textContent : '', title: b.title,
      // Its accessible name: the words are aria-hidden, so an aria-label, else the title.
      label: b.getAttribute('aria-label') || b.title || '',
      warn: b.classList.contains('warn'), color: st.color, dot: getComputedStyle(b.querySelector('i')).backgroundColor };
  });
  const untilText = (p, re, timeout) => p.waitForFunction(r => {
    const b = document.getElementById('synced');
    return b && !b.hidden && new RegExp(r).test(b.querySelector('.s-long').textContent);
  }, re.source, { timeout: timeout || 4000 });
  const pulsed = (p, n) => p.waitForFunction(() => true).then(async () => {
    const t0 = Date.now();
    while (S.hits.pulse < n && Date.now() - t0 < 5000) await new Promise(r => setTimeout(r, 25));
  });

  const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
  async function section(name, fn) {
    if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
    console.log('\n══════════ ' + name + ' ══════════');
    try { await fn(); } catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 5).join(' | ')); }
  }

  // ── 1. White ─────────────────────────────────────────────────────────────
  await section('the page is white: background, bar, prompt, drawers, the division card', async () => {
    const p = await open();
    ok('the page\'s background is white', (await css(p, 'body', 'backgroundColor')) === WHITE);
    const bar = await css(p, '.bar', 'backgroundColor');
    ok('  the bar is white or clear over it', bar === WHITE || bar === 'rgba(0, 0, 0, 0)', bar);
    ok('  the prompt is a white card', (await css(p, '#mathis-input', 'backgroundColor')) === WHITE);
    ok('  its words are dark (AA and more)', contrast(await css(p, '#mathis-input', 'color'), WHITE) >= 7);
    await p.click('#openHistory');
    await p.waitForTimeout(300);
    ok('the History drawer is white', (await css(p, '#drawer', 'backgroundColor')) === WHITE);
    await p.keyboard.press('Escape');
    await p.click('#openLibrary');
    await p.waitForTimeout(300);
    ok('  and the Library drawer', (await css(p, '#libDrawer', 'backgroundColor')) === WHITE);
    await p.keyboard.press('Escape');
    await p.waitForTimeout(250);
    await p.locator('.mn-node.div:not([hidden]) .mn-hit').first().hover();
    await p.waitForSelector('.mn-card.on', { timeout: 3000 }).catch(() => {});
    const card = await p.evaluate(() => { const c = document.querySelector('.mn-card.on'); return c ? getComputedStyle(c).backgroundColor : ''; });
    ok('a division\'s card is white', card === WHITE, card);
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 2. Green ─────────────────────────────────────────────────────────────
  await section('the accents are the app\'s green, at AA contrast; nothing left in indigo', async () => {
    const p = await open();
    await p.fill('#mathis-input', 'Which jobs are over budget?');
    const ask = await p.$eval('#mathis-send', b => ({ bg: getComputedStyle(b).backgroundColor, fg: getComputedStyle(b).color, op: getComputedStyle(b).opacity, d: b.disabled }));
    ok('the Ask button is a solid green', ask.bg === GREEN && ask.op === '1' && !ask.d, JSON.stringify(ask));
    ok('  its white words pass AA (4.5:1)', ask.fg === WHITE && contrast(ask.bg, ask.fg) >= 4.5, ask.bg + ' / ' + ask.fg + ' ' + contrast(ask.bg, ask.fg).toFixed(2));
    ok('  and it stands out from the white page (3:1)', contrast(ask.bg, WHITE) >= 3);
    const prompt = await p.$eval('#mathis-input', i => ({ b: getComputedStyle(i).borderTopColor, s: getComputedStyle(i).boxShadow }));
    ok('the prompt, focused with words in it, has a green border and ring', prompt.b === GREEN_SOFT && /rgba\(22, 163, 74/.test(prompt.s)
      && contrast(prompt.b, WHITE) >= 3, JSON.stringify(prompt));
    await p.focus('#mathis-input');
    await p.keyboard.press('Tab');
    const ring = await p.evaluate(() => ({ id: document.activeElement.id, s: getComputedStyle(document.activeElement).boxShadow }));
    ok('Tab to Ask: its focus ring is the green', ring.id === 'mathis-send' && ring.s.includes(GREEN), JSON.stringify(ring));
    ok('  at 3:1 or more against white', contrast(GREEN, WHITE) >= 3);
    await p.focus('#mathis-input');
    await p.keyboard.press('Shift+Tab');
    const clip = await p.evaluate(() => ({ id: document.activeElement.id, s: getComputedStyle(document.activeElement).boxShadow, o: getComputedStyle(document.activeElement).outlineColor }));
    ok('  the paperclip\'s ring too', clip.id === 'mathis-clip' && (clip.s.includes(GREEN) || clip.o === GREEN), JSON.stringify(clip));
    await p.focus('#openHistory');
    await p.keyboard.press('Shift+Tab');
    await p.keyboard.press('Tab');
    const nav = await p.evaluate(() => ({ id: document.activeElement.id, s: getComputedStyle(document.activeElement).boxShadow }));
    ok('  a bar button\'s ring too', nav.id === 'openHistory' && nav.s.includes(GREEN), JSON.stringify(nav));
    // A work area, from the keyboard: Tab from the prompt reaches the map's
    // one stop, the arrows walk it to a division.
    await p.fill('#mathis-input', '');
    await p.click('#mathis-input');
    let reached = false;
    for (let i = 0; i < 40 && !reached; i++) {
      await p.keyboard.press('Tab');
      reached = await p.evaluate(() => Boolean(document.activeElement && document.activeElement.classList.contains('mn-node')));
    }
    for (let i = 0; i < 12 && reached && !(await p.evaluate(() => document.activeElement.classList.contains('div'))); i++) {
      await p.keyboard.press('ArrowDown');
      await p.waitForTimeout(60);
    }
    await p.waitForTimeout(250);
    const nr = await p.evaluate(() => {
      const a = document.activeElement;
      const hit = a && a.querySelector && a.querySelector('.mn-hit');
      return { node: Boolean(a && a.classList.contains('mn-node')), s: hit ? getComputedStyle(hit).boxShadow : '' };
    });
    ok('  a work area\'s focus ring too (Tab into the map)', reached && nr.node && nr.s.includes(GREEN), JSON.stringify(nr));
    await p.keyboard.press('Escape');
    await p.evaluate(() => document.activeElement && document.activeElement.blur());
    await p.mouse.move(2, 880);
    await p.waitForTimeout(250);
    const sub = await p.evaluate(() => { const s = document.querySelector('.mn-sub'); return s ? { c: getComputedStyle(s).color, bg: getComputedStyle(s).backgroundColor } : null; });
    ok('the Library chip on the map is green at rest, legible on white (AA)', sub && sub.c === GREEN && contrast(sub.c, WHITE) >= 4.5, JSON.stringify(sub));
    await p.locator('.mn-node.div:not([hidden]) .mn-hit').first().hover();
    await p.waitForSelector('.mn-card.on .mn-card-act', { timeout: 3000 }).catch(() => {});
    const act = await p.evaluate(() => { const b = document.querySelector('.mn-card.on .mn-card-act:not(.quiet)'); return b ? { t: b.textContent, bg: getComputedStyle(b).backgroundColor, fg: getComputedStyle(b).color } : null; });
    ok('the card\'s "Ask only about…" button is the green, its words AA', act && /^Ask only about /.test(act.t) && act.bg === GREEN
      && contrast(act.bg, act.fg) >= 4.5, JSON.stringify(act));
    const link = await p.evaluate(() => {
      const b = document.createElement('button');
      b.className = 'mathis-link';
      b.textContent = 'x';
      document.getElementById('mathis-log').appendChild(b);
      const c = getComputedStyle(b).color;
      b.remove();
      return c;
    });
    ok('links in an answer are green, legible on white (AA)', link === GREEN && contrast(link, WHITE) >= 4.5, link);
    // A division's own colour is the site plan's ink, not the interface's
    // (Paving is #2563eb): set on an element itself (the card's dot), or
    // through the --h its work area or card carries. Those values are left out.
    const all = await p.evaluate(() => [...document.querySelectorAll('body, body *')].filter(el => el.getClientRects().length
      && !(el.style && (el.style.background || el.style.backgroundColor || el.style.color)))
      .map(el => {
        const st = getComputedStyle(el);
        const h = (el.closest('[style*="--h"]') || { style: { getPropertyValue: () => '' } }).style.getPropertyValue('--h').trim();
        const tint = h ? 'rgb(' + h.split(',').map(x => x.trim()).join(', ') + ')' : null;
        return [st.color, st.backgroundColor, st.borderTopColor, st.outlineColor, st.boxShadow].filter(v => v !== tint).join(';');
      }).join('|'));
    const left = OLD_ACCENTS.filter(c => all.includes(c));
    ok('no interface colour on the page is the old indigo or blue (card open)', left.length === 0, left.join(' '));
    ok('the work areas keep their own ink: the map is still drawn (a canvas with pixels)', await p.evaluate(() => {
      const c = document.querySelector('.mn-stage canvas.mn-base');
      return Boolean(c && c.width > 0 && c.height > 0);
    }));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 3. Sharp ─────────────────────────────────────────────────────────────
  const canvases = p => p.evaluate(() => [...document.querySelectorAll('.mn-stage canvas, .mn-layer canvas')].map(c => {
    const r = c.getBoundingClientRect();
    return { cls: c.className, w: c.width, h: c.height, cw: r.width, ch: r.height, kx: r.width ? c.width / r.width : 0, ky: r.height ? c.height / r.height : 0,
      shown: getComputedStyle(c).display !== 'none' && getComputedStyle(c).visibility !== 'hidden' && r.width > 0 };
  }));
  for (const t of [
    { name: 'a desk at 2x (1440×900)', viewport: { width: 1440, height: 900 }, dsf: 2, want: 2 },
    { name: 'a desk at 1x (1440×900)', viewport: { width: 1440, height: 900 }, dsf: 1, want: 1 },
    { name: 'a phone at 3x (390×844), capped at 2', viewport: { width: 390, height: 844 }, dsf: 3, want: 2, mobile: true },
    // REGRESSION (verify-page, 2026-12-17). MAX_PX was 8.4e6, so a window
    // bigger than about 1920×1080 at 2x stepped down (an iMac 24"'s
    // 2240×1150 drew at 1.81x, a 5K screen's 2560×1300 at 1.59x) and the
    // compositor scaled the scene up: soft lines, which the owner asked
    // never to see.
    { name: 'an iMac 24" window at 2x (2240×1150)', viewport: { width: 2240, height: 1150 }, dsf: 2, want: 2 },
    { name: 'a 5K screen\'s window at 2x (2560×1300)', viewport: { width: 2560, height: 1300 }, dsf: 2, want: 2 },
  ]) {
    await section('a sharp site plan: ' + t.name, async () => {
      const p = await open({ viewport: t.viewport, dsf: t.dsf, mobile: t.mobile, settle: 900 });
      const cs = await canvases(p);
      const base = cs.filter(c => /\bmn-base\b/.test(c.cls) && c.shown && c.w > 0);
      ok('the scene is drawn at the device\'s ratio, up to 2: ' + t.want + ' backing pixels per CSS pixel',
        base.length > 0 && base.every(c => Math.abs(c.kx - t.want) < 0.02 && Math.abs(c.ky - t.want) < 0.02), JSON.stringify(base));
      const soft = cs.filter(c => c.shown && c.w > 0 && !/\bmn-fx\b/.test(c.cls) && (c.kx < 0.99 || c.ky < 0.99));
      ok('  no canvas is drawn at a fraction of its box and scaled up (the signal layer aside)', soft.length === 0, JSON.stringify(soft));
      const fx = cs.filter(c => /\bmn-fx\b/.test(c.cls) && c.w > 0);
      ok('  the signal layer (moving dots) at CSS resolution, or half under load, as documented',
        fx.every(c => c.kx >= 0.49 && c.ky >= 0.49), JSON.stringify(fx));
      const up = await p.evaluate(() => window.__upscaled.slice(0, 5));
      ok('  nothing is drawn into a canvas upscaled (no blurred depth layer)', up.length === 0, JSON.stringify(up));
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    });
  }
  await section('a sharp site plan: in a conversation, at 2x', async () => {
    const p = await open({ dsf: 2 });
    await p.fill('#mathis-input', 'hello');
    await p.click('#mathis-send');
    await p.waitForFunction(() => window.Mathis && !window.Mathis.busy(), null, { timeout: 8000 });
    await p.waitForTimeout(1200);
    const cs = await canvases(p);
    const base = cs.filter(c => /\bmn-base\b/.test(c.cls) && c.shown && c.w > 0);
    ok('the conversation\'s scene is at 2x too', base.length > 0 && base.every(c => Math.abs(c.kx - 2) < 0.02), JSON.stringify(base));
    const soft = cs.filter(c => c.shown && c.w > 0 && !/\bmn-fx\b/.test(c.cls) && c.kx < 0.99);
    ok('  no canvas scaled up', soft.length === 0, JSON.stringify(soft));
    ok('  nothing drawn upscaled', (await p.evaluate(() => window.__upscaled.length)) === 0, JSON.stringify(await p.evaluate(() => window.__upscaled.slice(0, 5))));
    await close(p);
  });

  // ── 4. The synced indicator ──────────────────────────────────────────────
  await section('synced: nothing before the figures answer, "Synced just now" after, the exact time in its tooltip', async () => {
    const p = await open({ pulseDelay: 1500, noWait: true });
    await p.waitForSelector('#mathis-panel', { timeout: 6000 }).catch(() => {});
    await p.waitForFunction(() => document.querySelector('.mn-stage'), null, { timeout: 6000 }).catch(() => {});
    await pulsed(p, 1);
    let s = await synced(p);
    ok('while the figures are being read: nothing shown, no time', s && !s.shown && s.long === '' && s.title === '', JSON.stringify(s));
    await untilText(p, /^Synced just now$/, 5000).catch(() => {});
    s = await synced(p);
    ok('once they answer: "Synced just now", with a green dot', s && s.shown && s.long === 'Synced just now' && isGreen(s.dot) && !s.warn, JSON.stringify(s));
    const t = await p.evaluate(asOf => new Date(asOf).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }), S.lastAsOf);
    ok('  its tooltip has the exact time of the figures: "Synced — figures as of ' + t + '"', s && s.title.startsWith('Synced — figures as of ' + t + '.'), s && s.title);
    ok('  quiet: small grey words, legible on white (AA)', s && contrast(s.color, WHITE) >= 4.5
      && parseFloat(await css(p, '#synced', 'fontSize')) <= 12.5, s && s.color);
    const pos = await p.evaluate(() => {
      const b = document.getElementById('synced').getBoundingClientRect(), n = document.getElementById('newThread').getBoundingClientRect();
      const bar = document.querySelector('.bar').getBoundingClientRect();
      return { right: b.left > window.innerWidth / 2, before: b.right <= n.left, inBar: b.top >= bar.top && b.bottom <= bar.bottom };
    });
    ok('  top right, in the bar, beside the nav', pos.right && pos.before && pos.inBar, JSON.stringify(pos));
    const live = await p.evaluate(() => {
      const out = [];
      for (let el = document.getElementById('synced'); el; el = el.parentElement) {
        if (el.hasAttribute('aria-live') || /^(status|alert|log|marquee|timer)$/.test(el.getAttribute('role') || '')) out.push(el.tagName + '#' + el.id);
      }
      document.querySelectorAll('#synced [aria-live], #synced [role]').forEach(el => out.push('inside: ' + el.tagName));
      const words = [...document.querySelectorAll('#synced .s-long, #synced .s-short')].every(e => e.getAttribute('aria-hidden') === 'true');
      return { out, words };
    });
    ok('no aria-live on it or around it (screen readers are not told every half minute)', live.out.length === 0, JSON.stringify(live.out));
    ok('  its changing words are hidden from screen readers; its name says the time', live.words && /^Synced — figures as of /.test(s.label), s && s.label);
    ok('  no endless CSS animation on the page', await p.evaluate(() => document.getAnimations().filter(a => {
      const tm = a.effect && a.effect.getTiming ? a.effect.getTiming() : {};
      return a.playState === 'running' && tm.iterations === Infinity;
    }).length === 0));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await section('synced: the words follow a mocked clock; a failed refresh turns amber; stale past 15 min; a click refreshes, rate-limited', async () => {
    const p = await open({ clock: true, settle: 600 });
    await untilText(p, /^Synced just now$/).catch(() => {});
    let s = await synced(p);
    ok('"Synced just now"', s && s.long === 'Synced just now', JSON.stringify(s));
    const label0 = s.label, title0 = s.title;
    const hits0 = S.hits.pulse;
    await p.locator('#synced').click();
    await p.waitForTimeout(300);
    ok('a click right after a sync reads nothing again (at most every 30 s)', S.hits.pulse === hits0, S.hits.pulse + ' vs ' + hits0);
    await p.clock.fastForward('02:10');
    await untilText(p, /^Synced 2 min ago$/).catch(() => {});
    s = await synced(p);
    ok('2 minutes on (the half-minute timer, no CSS animation): "Synced 2 min ago"', s && s.long === 'Synced 2 min ago', s && s.long);
    ok('  its name and tooltip did not change with the clock', s && s.label === label0 && s.title === title0, s && s.label);
    ok('  no figures were read in between', S.hits.pulse === hits0);
    // The five-minute read fails.
    S.pulse = 'fail';
    await p.clock.fastForward('03:00');
    await untilText(p, /^Couldn’t sync/).catch(() => {});
    s = await synced(p);
    ok('the five-minute read fails: "Couldn’t sync · last 5 min ago", the last time kept', s && s.long === 'Couldn’t sync · last 5 min ago', s && s.long);
    ok('  in amber, legible on white (AA)', s && s.warn && contrast(s.color, WHITE) >= 4.5 && !isGreen(s.dot), JSON.stringify([s && s.color, s && s.dot]));
    ok('  its tooltip keeps the exact time and says it could not sync', s && /^Couldn’t sync — figures as of .+\. Click to try again\.$/.test(s.title)
      && /^Couldn’t sync — figures as of /.test(s.label), s && s.title + ' | ' + s.label);
    await p.clock.fastForward('11:00');
    await untilText(p, /last 16 min ago/).catch(() => {});
    s = await synced(p);
    ok('  still failing 16 minutes on: "Couldn’t sync · last 16 min ago"', s && s.long === 'Couldn’t sync · last 16 min ago', s && s.long);
    // A click tries again: "Syncing…" while it reads, then caught up.
    S.pulse = 'ok';
    S.pulseDelay = 700;
    await p.clock.fastForward('00:06');      // a failed read may be tried again after 5 s
    const h1 = S.hits.pulse;
    await p.locator('#synced').click();
    await untilText(p, /^Syncing…$/, 2000).catch(() => {});
    s = await synced(p);
    ok('a click reads the figures again: "Syncing…" meanwhile', s && s.long === 'Syncing…' && S.hits.pulse === h1 + 1, JSON.stringify([s && s.long, S.hits.pulse, h1]));
    await untilText(p, /^Synced just now$/).catch(() => {});
    s = await synced(p);
    ok('  then "Synced just now", green again', s && s.long === 'Synced just now' && !s.warn && isGreen(s.dot), JSON.stringify(s));
    S.pulseDelay = 0;
    // Hidden: no reads, and the figures grow old.
    const h2 = S.hits.pulse;
    await p.evaluate(() => window.__setHidden(true));
    await p.clock.fastForward('16:00');
    await untilText(p, /^Out of date/).catch(() => {});
    s = await synced(p);
    ok('past 15 minutes with no new figures (the tab hidden): "Out of date · synced 16 min ago"', s && s.long === 'Out of date · synced 16 min ago', s && s.long);
    ok('  in amber', s && s.warn && !isGreen(s.dot));
    ok('  (a hidden tab read nothing)', S.hits.pulse === h2, S.hits.pulse + ' vs ' + h2);
    await p.evaluate(() => window.__setHidden(false));
    await untilText(p, /^Synced just now$/).catch(() => {});
    ok('shown again, it reads the figures and is caught up', (await synced(p)).long === 'Synced just now' && S.hits.pulse === h2 + 1);
    await p.clock.fastForward('00:31');
    const h3 = S.hits.pulse;
    await p.locator('#synced').click();
    await pulsed(p, h3 + 1);
    await untilText(p, /^Synced just now$/).catch(() => {});
    ok('31 s after a read a click reads again, once', S.hits.pulse === h3 + 1, S.hits.pulse + ' vs ' + h3);
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await section('synced: the server\'s time of the figures, not the browser\'s', async () => {
    let p = await open({ asOfAge: 4 * 60 * 1000 + 20000 });
    await untilText(p, /^Synced/).catch(() => {});
    let s = await synced(p);
    ok('figures the server kept 4 minutes: "Synced 4 min ago", not "just now"', s && s.long === 'Synced 4 min ago', s && s.long);
    await close(p);
    p = await open({ clock: true, clockAt: Date.now() + 3 * 3600 * 1000 });
    await untilText(p, /^Synced/).catch(() => {});
    s = await synced(p);
    ok('a browser clock 3 hours fast changes nothing: "Synced just now"', s && s.long === 'Synced just now', s && s.long);
    await close(p);
  });

  await section('synced: nothing for a login with no figures', async () => {
    for (const t of [
      { name: 'a login whose figures come back with no divisions', o: { profile: 'nopulse' } },
      { name: 'a field-only login (no figures asked for)', o: { profile: 'field' } },
      { name: 'an older server (no figures: 404)', o: { oldServer: true } },
    ]) {
      const p = await open(Object.assign({ settle: 900 }, t.o));
      const s = await synced(p);
      ok(t.name + ': nothing shown', s && !s.shown && s.title === '', JSON.stringify(s));
      await close(p);
    }
    // REGRESSION (integration, 2026-12-17). A login whose figures had come
    // back with no divisions (or an older server's 404) showed nothing, as
    // asked, until a later five-minute read failed: then an amber "Couldn’t
    // sync" appeared for figures that login never had, and stayed until the
    // next read.
    for (const t of [
      { name: 'a login whose figures come back with no divisions', o: { profile: 'nopulse' } },
      { name: 'an older server (404)', o: { oldServer: true } },
    ]) {
      const p = await open(Object.assign({ settle: 900, clock: true }, t.o));
      const before = await synced(p);
      S.oldServer = false;
      S.pulse = 'fail';
      const h = S.hits.pulse;
      await p.clock.fastForward('05:10');
      await pulsed(p, h + 1);
      await p.waitForTimeout(400);
      const s = await synced(p);
      ok('  ' + t.name + ', its next read failing: still nothing (no amber "Couldn’t sync")',
        before && !before.shown && S.hits.pulse === h + 1 && s && !s.shown && s.title === '', JSON.stringify([before, S.hits.pulse - h, s]));
      await close(p);
    }
  });

  await section('synced: at 390 px a dot at the bar\'s end, the bar not crowded; at 560 px short words', async () => {
    let p = await open({ viewport: { width: 390, height: 844 }, dsf: 3, mobile: true, settle: 900 });
    await p.waitForFunction(() => !document.getElementById('synced').hidden, null, { timeout: 5000 }).catch(() => {});
    const fit = await p.evaluate(() => {
      const bar = document.querySelector('.bar');
      const kids = [...bar.children].filter(el => el.getClientRects().length && getComputedStyle(el).display !== 'none');
      const rs = kids.map(el => el.getBoundingClientRect());
      const b = document.getElementById('synced'), br = b.getBoundingClientRect();
      const words = [...b.querySelectorAll('span')].filter(e => getComputedStyle(e).display !== 'none').map(e => e.textContent).join('');
      return {
        overflow: bar.scrollWidth > bar.clientWidth + 1 || document.documentElement.scrollWidth > window.innerWidth + 1,
        oneLine: rs.every(r => Math.abs((r.top + r.bottom) / 2 - (rs[0].top + rs[0].bottom) / 2) < 3),
        inside: rs.every(r => r.left >= -0.5 && r.right <= window.innerWidth + 0.5),
        last: kids[kids.length - 1] === b || kids.slice().sort((x, y) => x.getBoundingClientRect().left - y.getBoundingClientRect().left).pop() === b,
        shown: !b.hidden && br.width > 0, w: Math.round(br.width), h: Math.round(br.height), words, title: b.title, vw: window.innerWidth,
      };
    });
    ok('the bar fits on one line, nothing past the screen', !fit.overflow && fit.oneLine && fit.inside && fit.vw === 390, JSON.stringify(fit));
    ok('  the indicator is just its dot, at the bar\'s end, the exact time in its tooltip', fit.shown && fit.words === '' && fit.last
      && /^Synced — figures as of /.test(fit.title), JSON.stringify(fit));
    ok('  a target big enough to tap (24 px or more)', fit.w >= 24 && fit.h >= 24, fit.w + '×' + fit.h);
    ok('a phone\'s prompt says "Ask anything…"', (await p.$eval('#mathis-input', i => i.placeholder)) === 'Ask anything…');
    await close(p);
    p = await open({ viewport: { width: 560, height: 800 }, settle: 900 });
    await untilText(p, /^Synced/).catch(() => {});
    const s = await synced(p);
    const over = await p.evaluate(() => document.querySelector('.bar').scrollWidth > document.querySelector('.bar').clientWidth + 1);
    ok('at 560 px: the short words, "Synced now"', s && s.shown && s.text === 'Synced now' && !over, JSON.stringify([s && s.text, over]));
    await close(p);
  });

  // REGRESSION (verify-page, 2026-12-17). Up to 420 px the indicator was
  // just its dot; from 421 px it showed its short words, which need about
  // 460 px beside the nav. On the big phones (iPhone Plus / Pro Max, 428–440
  // px) the bar ran past the screen and "Divisions" was cut off, in every
  // state ("Synced now", "Synced 11m", "Out of date", "Couldn't sync"). Each
  // width is a phone at 3x; each state follows a mocked clock in one page.
  const barFit = p => p.evaluate(() => {
    const bar = document.querySelector('.bar');
    const kids = [...bar.children].filter(el => el.getClientRects().length && getComputedStyle(el).display !== 'none');
    const b = document.getElementById('synced');
    const spans = [...b.querySelectorAll('span')].filter(e => getComputedStyle(e).display !== 'none');
    const div = [...bar.querySelectorAll('a.btn')].find(a => a.textContent.trim() === 'Divisions');
    const dr = div.getBoundingClientRect();
    const ordered = kids.slice().sort((x, y) => x.getBoundingClientRect().left - y.getBoundingClientRect().left);
    // The screen's edge: a phone widens its layout to what overflows it
    // (innerWidth grows past the screen), the visual viewport does not.
    const edge = window.visualViewport ? visualViewport.width : innerWidth;
    const words = document.createRange(); words.selectNodeContents(div);
    return {
      short: b.querySelector('.s-short').textContent,
      words: spans.map(e => e.textContent).join(''),
      whole: spans.every(e => e.scrollWidth <= e.clientWidth + 0.5),
      bar: bar.scrollWidth + '/' + bar.clientWidth,
      barOver: bar.scrollWidth > bar.clientWidth + 1,
      layout: document.documentElement.clientWidth, vw: window.innerWidth,
      docOver: document.documentElement.scrollWidth > edge + 1,
      inside: kids.every(el => { const r = el.getBoundingClientRect(); return r.left >= -0.5 && r.right <= edge + 0.5; }),
      divisions: dr.width > 0 && dr.right <= edge + 0.5 && words.getBoundingClientRect().right <= edge + 0.5,
      last: ordered[ordered.length - 1] === b,
      shown: !b.hidden && b.getBoundingClientRect().width >= 24,
    };
  });
  const untilShort = (p, re) => p.waitForFunction(r => {
    const b = document.getElementById('synced');
    return b && !b.hidden && new RegExp(r).test(b.querySelector('.s-short').textContent);
  }, re.source, { timeout: 4000 });
  const STATES = [
    { name: 'fresh', short: /^Synced now$/ },
    { name: 'minutes', short: /^Synced 12m$/, go: async p => { await p.evaluate(() => window.__setHidden(true)); await p.clock.fastForward('12:00'); } },
    { name: 'stale', short: /^Out of date$/, go: async p => { await p.clock.fastForward('04:00'); } },
    { name: 'failed', short: /^Couldn’t sync$/, go: async p => { S.pulse = 'fail'; await p.evaluate(() => window.__setHidden(false)); } },
  ];
  for (const w of [421, 428, 430, 440, 460, 480, 481, 520, 600]) {
    await section('synced: a ' + w + ' px phone, every state: the bar never runs past the screen', async () => {
      const p = await open({ viewport: { width: w, height: 900 }, dsf: 3, mobile: true, clock: true, settle: 900 });
      const rows = [];
      for (const st of STATES) {
        if (st.go) await st.go(p);
        await untilShort(p, st.short).catch(() => {});
        await p.waitForTimeout(60);
        rows.push(Object.assign({ state: st.name, reached: st.short.test((await barFit(p)).short) }, await barFit(p)));
      }
      const bad = rows.filter(r => !r.reached || !r.shown || r.barOver || r.docOver || r.layout !== w || r.vw !== w || !r.inside || !r.divisions);
      ok('fresh, minutes, out of date and couldn’t sync: the bar fits, "Divisions" whole on the screen, the page not wider than the phone',
        bad.length === 0, JSON.stringify(bad.length ? bad : rows));
      if (w <= 480) {
        ok('  ' + w + ' px: just the dot, at the bar\'s end (the words in its tooltip)',
          rows.every(r => r.words === '' && r.last), JSON.stringify(rows.map(r => [r.state, r.words, r.last])));
      } else {
        ok('  ' + w + ' px: the short words, whole', rows.every(r => r.words === r.short && r.whole),
          JSON.stringify(rows.map(r => [r.state, r.words, r.whole])));
      }
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    });
  }
  // From 601 px the long words, in every state, whole beside the nav.
  for (const w of [601, 700]) {
    await section('synced: ' + w + ' px, every state: the long words whole beside the nav', async () => {
      const p = await open({ viewport: { width: w, height: 900 }, clock: true, settle: 900 });
      const rows = [];
      for (const st of STATES) {
        if (st.go) await st.go(p);
        await untilShort(p, st.short).catch(() => {});
        await p.waitForTimeout(60);
        rows.push(Object.assign({ state: st.name }, await barFit(p)));
      }
      ok('the bar fits and every state\'s words are shown whole', rows.every(r => !r.barOver && !r.docOver && r.inside && r.divisions
        && r.whole && /^(Synced|Out of date|Couldn’t sync)/.test(r.words) && r.words !== r.short),
      JSON.stringify(rows.map(r => [r.state, r.words, r.whole, r.bar])));
      await close(p);
    });
  }

  // REGRESSION (verify-page, 2026-12-17). The button's title differed from
  // its name ("Figures as of …" against "Synced — figures as of …"), so
  // Chrome exposed the title as a description and a screen reader read the
  // time twice on focus.
  await section('synced: a screen reader hears its name once (no title read again after it)', async () => {
    const p = await open({ clock: true });
    await untilText(p, /^Synced just now$/).catch(() => {});
    const ax = async () => {
      const cdp = await p.context().newCDPSession(p);
      const { nodes } = await cdp.send('Accessibility.getFullAXTree');
      await cdp.detach();
      const n = nodes.find(x => x.role && x.role.value === 'button' && x.name && /figures as of/i.test(x.name.value || ''));
      return n ? { name: n.name.value, description: (n.description && n.description.value) || '' } : null;
    };
    let a = await ax();
    ok('its name says the state and the time', a && /^Synced — figures as of .+\. Click to sync now\.$/.test(a.name), JSON.stringify(a));
    ok('  and nothing is read after it as a description', a && a.description === '', JSON.stringify(a));
    const s = await synced(p);
    ok('  the tooltip is that name, the exact time in it', s && a && s.title === a.name && / figures as of \d/.test(s.title), s && s.title);
    S.pulse = 'fail';
    await p.clock.fastForward('05:10');
    await untilText(p, /^Couldn’t sync/).catch(() => {});
    a = await ax();
    ok('failed: "Couldn’t sync — figures as of …", once', a && /^Couldn’t sync — figures as of /.test(a.name) && a.description === '', JSON.stringify(a));
    await close(p);
  });

  // ── 4b. Small grey words, AA on white ────────────────────────────────────
  // REGRESSION (verify-page, 2026-12-17). Four greys were under 4.5:1 on
  // white: the card's "Figures as of …" (#7a788e, 4.28), the first-visit
  // hint by the prompt (#77768c, 4.42), the prompt's placeholder and a
  // table's dash for unknown (#8b8aa0, 3.36).
  const RGBA = c => { const m = String(c).match(/[\d.]+/g).map(Number); return [m[0], m[1], m[2], m.length > 3 ? m[3] : 1]; };
  const over = (fg, bg) => { const [r, g, b, a] = RGBA(fg), [R, G, B] = RGBA(bg); return 'rgb(' + [r * a + R * (1 - a), g * a + G * (1 - a), b * a + B * (1 - a)].join(', ') + ')'; };
  // Every visible word on the page: its colour (through any opacity) over
  // the backgrounds under it, down to the white page.
  const allWords = p => p.evaluate(() => {
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      const el = t.parentElement;
      if (!el || seen.has(el) || !t.textContent.trim()) continue;
      seen.add(el);
      if (el.closest('script, style, [disabled], [aria-disabled="true"]')) continue;
      const st = getComputedStyle(el);
      const range = document.createRange(); range.selectNodeContents(t);
      const r = range.getBoundingClientRect();
      if (!r.width || !r.height || st.visibility !== 'visible') continue;
      if (r.right < 0 || r.bottom < 0 || r.left > innerWidth || r.top > innerHeight) continue;
      // Each background with the opacity it is painted at (its own and its
      // ancestors'), nearest first; the word's own opacity is the element's.
      const chain = [];
      let hiddenAway = false;
      for (let a = el; a; a = a.parentElement) {
        const s = getComputedStyle(a);
        if (s.display === 'none') { hiddenAway = true; break; }
        chain.push({ bg: s.backgroundColor, o: Number(s.opacity) });
      }
      if (hiddenAway) continue;
      let op = 1; const bgs = [];
      for (let i = chain.length - 1; i >= 0; i--) { op *= chain[i].o; bgs.unshift({ c: chain[i].bg, op }); }
      if (op < 0.05) continue;
      out.push({ text: t.textContent.trim().slice(0, 40), sel: el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''),
        color: st.color, op, bgs, size: parseFloat(st.fontSize), bold: Number(st.fontWeight) >= 700 });
    }
    return out;
  });
  const lowWords = words => words.map(w => {
    let bg = WHITE;
    for (let i = w.bgs.length - 1; i >= 0; i--) {
      const [r, g, b, a] = RGBA(w.bgs[i].c);
      bg = over('rgba(' + [r, g, b, a * w.bgs[i].op].join(', ') + ')', bg);
    }
    const [r, g, b, a] = RGBA(w.color);
    const fg = over('rgba(' + [r, g, b, a * w.op].join(', ') + ')', bg);
    const need = w.size >= 24 || (w.bold && w.size >= 18.66) ? 3 : 4.5;
    return Object.assign({ ratio: Math.round(contrast(fg, bg) * 100) / 100, need, fg, bg }, w);
  }).filter(w => w.ratio < w.need).map(w => w.sel + ' "' + w.text + '" ' + w.color + ' ' + w.ratio + ':1');
  // Words fading in are read once they are in.
  const settled = p => p.waitForFunction(() => document.getAnimations().every(a => {
    const tm = a.effect && a.effect.getTiming ? a.effect.getTiming() : {};
    return a.playState !== 'running' || tm.iterations === Infinity;
  }), null, { timeout: 3000 }).catch(() => {});
  await section('small grey words pass AA on white: the hint, the placeholder, a table\'s dash, the card\'s footer, every word', async () => {
    const p = await open({ firstVisit: true, settle: 900 });
    await p.waitForSelector('#mathis-module .mathis-focus .hint', { timeout: 4000 }).catch(() => {});
    const hint = await p.evaluate(() => { const h = document.querySelector('#mathis-module .mathis-focus .hint'); return h ? { t: h.textContent, c: getComputedStyle(h).color } : null; });
    ok('the first-visit hint by the prompt, 4.5:1 or more', hint && /pick a division/.test(hint.t) && contrast(hint.c, WHITE) >= 4.5,
      hint && hint.c + ' ' + contrast(hint.c, WHITE).toFixed(2));
    const ph = await p.$eval('#mathis-input', i => ({ t: i.placeholder, c: getComputedStyle(i, '::placeholder').color }));
    ok('the prompt\'s placeholder, 4.5:1 or more', ph.t && contrast(ph.c, WHITE) >= 4.5, ph.c + ' ' + contrast(ph.c, WHITE).toFixed(2));
    const unk = await p.evaluate(() => {
      const w = document.createElement('div');
      w.className = 'mathis-wrap';
      w.innerHTML = '<table class="mathis-tbl"><tbody><tr><td>Sample job</td><td class="unk">—</td></tr></tbody></table>';
      document.getElementById('mathis-log').appendChild(w);
      const c = getComputedStyle(w.querySelector('.unk')).color;
      w.remove();
      return c;
    });
    ok('a table\'s dash for unknown, 4.5:1 or more (and on a hovered row\'s tint)', contrast(unk, WHITE) >= 4.5 && contrast(unk, 'rgb(247, 250, 254)') >= 4.5,
      unk + ' ' + contrast(unk, WHITE).toFixed(2));
    await settled(p);
    let low = lowWords(await allWords(p));
    ok('every word on the page as it opens, AA', low.length === 0, low.join(' | '));
    await p.locator('.mn-node.div:not([hidden]) .mn-hit').first().hover();
    await p.waitForSelector('.mn-card.on .mn-card-foot', { timeout: 3000 }).catch(() => {});
    const foot = await p.evaluate(() => { const f = document.querySelector('.mn-card.on .mn-card-foot'); return f ? { t: f.textContent, c: getComputedStyle(f).color } : null; });
    ok('the card\'s "Figures as of …", 4.5:1 or more', foot && /^Figures as of /.test(foot.t) && contrast(foot.c, WHITE) >= 4.5,
      foot && foot.c + ' ' + contrast(foot.c, WHITE).toFixed(2));
    await settled(p);
    low = lowWords(await allWords(p));
    ok('every word on the page with a division\'s card open, AA', low.length === 0, low.join(' | '));
    ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 5. The dark division pages ───────────────────────────────────────────
  await section('the dark division pages: plain mathis.js is what it was at ' + BASE_SHA + ', pixel for pixel', async () => {
    if (!S.baseAvailable) { console.log('  ~ skipped: ' + BASE_SHA + ' is not in this clone'); return; }
    const cmp = await browser.newPage();
    const pixDiff = (a, b) => cmp.evaluate(async ([a, b]) => {
      const load = s => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = 'data:image/png;base64,' + s; });
      const [A, B] = await Promise.all([load(a), load(b)]);
      if (A.width !== B.width || A.height !== B.height) return { n: -1, size: A.width + 'x' + A.height + ' vs ' + B.width + 'x' + B.height };
      const c = document.createElement('canvas'); c.width = A.width; c.height = A.height;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(A, 0, 0); const da = x.getImageData(0, 0, c.width, c.height).data;
      x.clearRect(0, 0, c.width, c.height); x.drawImage(B, 0, 0); const db = x.getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < da.length; i += 4) {
        const d = Math.max(Math.abs(da[i] - db[i]), Math.abs(da[i + 1] - db[i + 1]), Math.abs(da[i + 2] - db[i + 2]));
        if (d > 2) n++;
      }
      return { n };
    }, [a.toString('base64'), b.toString('base64')]);
    const shots = async (pathName) => {
      const p = await open({ path: pathName, viewport: { width: 1280, height: 800 }, settle: 900 });
      await p.waitForSelector('#mathis-launch', { timeout: 6000 });
      // The launcher's greeting comes 1.1 s after the load (NUDGE_DELAY) and
      // fades in: wait for it on both pages, or the shot races it (one shot
      // with the bubble, the other without, about one run in three).
      await p.waitForSelector('#mathis-nudge.on', { timeout: 4000 }).catch(() => {});
      await p.mouse.move(2, 2);
      await p.waitForTimeout(500);
      const closed = await p.screenshot({ animations: 'disabled', caret: 'hide' });
      await p.click('#mathis-launch');
      await p.waitForSelector('#mathis-panel', { state: 'visible', timeout: 4000 }).catch(() => {});
      await p.waitForTimeout(700);
      await p.mouse.move(2, 2);
      // The panel's own height (m20: min(900px, the window less 120px); it
      // was 560px), then the panel held at the old 560px for the picture: the
      // height is the one thing meant to change on these pages.
      const tall = await p.evaluate(() => { const el = document.getElementById('mathis-panel'); return el ? Math.round(el.getBoundingClientRect().height) : 0; });
      await p.addStyleTag({ content: '#mathis-panel:not(.mathis-embed){height:560px!important}' });
      await p.waitForTimeout(200);
      const open_ = await p.screenshot({ animations: 'disabled', caret: 'hide' });
      const panelBg = await p.evaluate(() => { const el = document.getElementById('mathis-panel'); return el ? getComputedStyle(el).backgroundColor : ''; });
      const errs = p.errors.slice();
      await close(p);
      return { closed, open: open_, panelBg, errs, tall };
    };
    const now = await shots('/division.html');
    const was = await shots('/base/division.html');
    const d1 = await pixDiff(now.closed, was.closed);
    ok('the launcher on a dark division page, as it was', d1.n === 0, JSON.stringify(d1));
    const d2 = await pixDiff(now.open, was.open);
    ok('  the open panel, as it was (held at its old 560px)', d2.n === 0, JSON.stringify(d2));
    // (with its 1 px border each side: 682 and 562)
    ok('  but taller where the window has the room: 680px at 1280x800 (it was 560px)', now.tall === 682 && was.tall === 562, JSON.stringify([now.tall, was.tall]));
    ok('  (still dark: the panel is not white)', now.panelBg !== '' && lum(now.panelBg) < 0.1, now.panelBg);
    ok('  (the comparison sees a real change: the panel opened differs from closed)', (await pixDiff(now.open, now.closed)).n > 100);
    ok('  no page errors', now.errs.length === 0, now.errs.join(' | '));
    await cmp.close();
  });

  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
