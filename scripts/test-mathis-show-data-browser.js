#!/usr/bin/env node
'use strict';
/**
 * "Show the data" (T2, widget m39), in a real browser: a read the user did
 * not ask to see is kept closed under the answer, one click away, and a
 * page opened before the change draws nothing for it.
 *
 * The owner's words (2026-12-31): "i dont want the dataset to show everytime
 * mathis works through it unless its requested".
 *
 * Run: PW_CHROMIUM=/opt/pw-browsers/chromium NODE_PATH=/usr/local/lib/node_modules_global \
 *        node scripts/test-mathis-show-data-browser.js
 *      (prints "playwright not installed — skipping" and exits 0 without
 *      NODE_PATH). SHOTS=<dir> saves the desktop and phone pictures there.
 *
 * Sections:
 *   S1  main's widget (0a984e9's mathis.js) given an 'ondemand' frame and a
 *       JSON onDemand list: draws no table and logs no error; its words and
 *       buttons as ever. (The server sends such a copy neither: it claims no
 *       'ondemand', so its reads come as figures, drawn as before —
 *       scripts/test-mathis-show-data-old-tab-browser.js, RS1.)
 *   S2  this widget, streamed: one closed "Show the data" under the words,
 *       above the actions row, full strength; opening it shows the table
 *       with copy as CSV and the summary reads "Hide the data"; a second
 *       on-request read joins the same box, in arrival order.
 *   S3  a failure note (a division not included, a part that could not be
 *       read) is in view while the box is closed, and not inside it twice.
 *   S4  the verdict sends the on-request digest; "Show the figures I used"
 *       (under More since m41) lists it under onRequest; the page's hook
 *       (onFigures) still fires.
 *   S5  a stream that breaks with nothing on screen (a kept read with
 *       nothing to draw, no words): the JSON retry shows ONE box; and one
 *       that breaks with a box on screen (a kept read whose renderer failed
 *       after it drew into the box, forced in the page: no renderer does
 *       that today, place() comes last in each): the first try's box goes,
 *       so the retry still shows ONE box, on the page and in the floating
 *       window.
 *   S6  show "table" (a 'figures' frame) is still drawn open, above the box.
 *   S7  a post() renderer's failure note (a division's figures) in view.
 *   S8  the floating panel on a division page: the same box, the same notes.
 *   S9  a 1440 px desktop and a 390x844 phone: the summary is at least 40 px
 *       high on the phone, the pictures are labelled as stand-in data.
 *   S10 the reopened-conversation note reads "Data from earlier answers
 *       isn't kept".
 *   S11 a kept read the widget has nothing to draw for (a 'restricted',
 *       'denied' or 'unsupported' digest) leaves no "Show the data" at all,
 *       never an empty one (RS2); beside a real one, one box with its table.
 *   S12 a stream cut off after a kept read and before any words (the
 *       function stopped at its time limit) is not asked again: the page
 *       says the connection ended early and offers the data, as it did when
 *       the read was drawn (the owner's question 2); on the page, desk and
 *       phone, and in the floating window; and on the JSON path, a failure
 *       after a kept read was drawn is not asked again either.
 *   S13 a note lifted beside the closed box points at nothing hidden in it:
 *       no note made to be lifted (alertNote) says "above", "below", "dash"
 *       or "table"; Dust with Other Billing unread says its revenue totals
 *       are a floor, and own fill-ups with one that has no gallons say the
 *       gallons are a floor, beside the closed link, while what a dash
 *       means stays under the table that has the dash, inside the box (page
 *       desk and phone, floating window); drawn open, both read as before.
 *
 * Harness: a stub server serving the repository's own mathis.html and
 * mathis.js (or main's for S1), a stand-in division page, and
 * /api/ai/mathis answering with frames set by each check. Every name here is
 * made up (Sample Field Job A, Sample Customer A); nothing is DataWatch data.
 */
const path = require('path');
const http = require('http');
const fs = require('fs');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, f));
const MAIN = '0a984e9b';

function gitShow(spec) {
  try { return execFileSync('git', ['show', spec], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }); }
  catch { return null; }
}

// ── Digests (stand-in) ──────────────────────────────────────────────────────
const jobsQ = o => Object.assign({
  kind: 'query', dataset: 'jobs', label: 'Jobs', query: { filters: [], limit: 50 }, divisions: ['Paving'], excludedDivisions: [],
  unreadable: [], loadCapped: false, truncated: false, matchedRows: 3, shown: 3,
  columns: [{ key: 'job', label: 'Job', type: 'text' }, { key: 'contract', label: 'Contract', type: 'money' }],
  rows: [{ job: 'Sample Field Job A', contract: 123894 }, { job: 'Sample Field Job B', contract: 88000 }, { job: 'Sample Field Job C', contract: 41250 }],
}, o || {});
const customersQ = () => jobsQ({
  dataset: 'customers', label: 'Customers', matchedRows: 1, shown: 1,
  columns: [{ key: 'customer', label: 'Customer', type: 'text' }, { key: 'jobs', label: 'Jobs', type: 'number' }],
  rows: [{ customer: 'Sample Customer A', jobs: 3 }],
});
const FAILING = () => jobsQ({
  excludedDivisions: [{ division: 'Turf', reason: 'stand-in reason' }],
  unreadable: ['Trucking'],
});
// A post() renderer (the division figures) with a part that could not be read.
const DIVISION_FIGS = {
  kind: 'jobs', division: 'paving', divisionName: 'Paving', totalProjects: 2, truncated: false,
  rows: [{ name: 'Sample Field Job A', jobNumber: 'P-1', contract: 123894, actualCost: 50000, projectedFinalCost: 100000, projectedProfit: 23894 }],
  unavailableParts: ['the purchase orders'],
};

// Dust with Other Billing unread (its revenue is then a floor), and a
// driver's own fill-ups with one that has no gallons on it.
const DUST_PART = () => ({
  kind: 'dust', division: 'dust', revenue: { tracking: 52000, other: null, ees: 2000, total: 54000 }, revenueYtd: 54000,
  gallonsYtd: 12000, invoices: { overdue: { amount: 1000 }, outstanding: { amount: 5000 } },
  productMargin: { ready: true, chargeBasis: 'invoice', costToMakePerGal: 1.1, chargePerGal: 2.2, profitPerGal: 1.1, marginPct: 50 },
  customers: { rows: [{ name: 'Sample Customer A', revenue: 30000, jobs: 4 }], total: 1, truncated: false },
  unavailableBooks: ['Other Billing'], unavailableRates: [], unavailableParts: [],
});
const OWN_FUEL = () => ({
  kind: 'own_fuel', division: 'fuel', window: 'the last 90 days', fillUps: 3, gallons: 80, fillUpsWithoutGallons: 1,
  rows: { rows: [
    { workDate: '2027-01-01', truck: 'Truck 7', gallons: null, status: 'draft' },
    { workDate: '2026-12-30', truck: 'Truck 7', gallons: 40, status: 'approved' },
    { workDate: '2026-12-28', truck: 'Truck 7', gallons: 40, status: 'approved' }], total: 3, truncated: false },
});

// ── The stub server ─────────────────────────────────────────────────────────
const S = { widget: 'new', posts: [], feedback: [], plan: null, calls: 0 };
let OLD_WIDGET = null;
const DIVISION_PAGE = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Paving</title>' +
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
function startStub() {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const q = u.searchParams;
    if (p === '/mathis.html') return serveStatic(res, p, src('mathis.html'));
    if (p === '/division.html') return serveStatic(res, p, DIVISION_PAGE);
    if (p === '/mathis.js') return serveStatic(res, p, S.widget === 'old' ? OLD_WIDGET : src('mathis.js'));
    if (p === '/api/ai/mathis-module') {
      if (q.get('catalog')) return json(res, 200, { fieldOnly: false,
        divisions: [{ division: 'paving', name: 'Paving', level: 'full', means: 'stand-in', narrows: true }], datasets: [] });
      if (q.get('pulse')) return json(res, 200, { asOf: new Date().toISOString(), divisions: [] });
      if (q.get('id')) return json(res, 200, { id: Number(q.get('id')), title: 'Earlier', messages: [
        { role: 'user', content: 'how many jobs', createdAt: '2026-12-30T12:00:00Z' },
        { role: 'assistant', content: 'Three jobs.', createdAt: '2026-12-30T12:00:05Z' }] });
      return json(res, 200, { threads: [] });
    }
    if (p === '/api/ai/mathis-library' || p === '/api/ai/mathis-browse' || p === '/api/ai/mathis-actions') return json(res, 403, { error: 'Not here.' });
    const readBody = async () => {
      let raw = '';
      req.on('data', c => { raw += c; });
      await new Promise(r => req.on('end', r));
      try { return JSON.parse(raw); } catch { return null; }
    };
    if (p === '/api/ai/mathis-feedback' && req.method === 'POST') { S.feedback.push(await readBody()); return json(res, 200, { ok: true }); }
    if (p === '/api/ai/mathis' && req.method === 'POST') {
      S.posts.push({ body: await readBody(), accept: req.headers.accept || '' });
      S.calls++;
      const plan = typeof S.plan === 'function' ? S.plan(S.calls, req.headers.accept || '') : S.plan;
      if (plan.json) return json(res, 200, Object.assign({ ok: true, threadId: 7, turnsRemaining: null }, plan.json));
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      for (const [ev, data] of plan.frames) res.write(frame(ev, data));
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
const EXPECTED = /Failed to load resource: the server responded with a status of (403|404)/;

let browser;
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';
async function open(where, o = {}) {
  S.posts = []; S.feedback = []; S.calls = 0;
  const ctx = await browser.newContext(o.phone
    ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: IPHONE_UA }
    : { viewport: { width: o.width || 1440, height: 900 }, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  p.setDefaultTimeout(10000);
  p.errors = [];
  p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
  p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
  await p.addInitScript(() => {
    localStorage.setItem('fct_token', 't');
    localStorage.setItem('fct_user', JSON.stringify({ username: 'testforeman1' }));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    window.__figs = [];
  });
  await p.goto(APP + (where === 'module' ? '/mathis.html' : '/division.html'));
  await p.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 10000 });
  await p.waitForTimeout(300);
  return p;
}
const close = p => p.context().close();
async function ask(p, text, plan) {
  S.plan = plan;
  await p.evaluate(t => window.Mathis.ask(t), text);
  await p.waitForFunction(() => window.Mathis && !window.Mathis.busy(), null, { timeout: 10000 });
  await p.waitForTimeout(200);
}
const DONE = { ok: true, threadId: 7, turnsRemaining: null };
const streamed = (frames) => ({ frames: frames.concat([['done', DONE]]) });

/* What the latest answer looks like: its words, its drawn tables, its box. */
const answerState = p => p.evaluate(() => {
  const log = document.getElementById('mathis-log');
  const figs = log.querySelectorAll('.mathis-figs');
  const f = figs[figs.length - 1] || null;
  const box = f ? f.querySelector('.mathis-data-wrap') : null;
  const det = box ? box.querySelector('details.mathis-data') : null;
  const sum = det ? det.querySelector('summary') : null;
  const kids = f ? Array.from(f.children) : [];
  const words = f && f.previousElementSibling;
  const acts = f && f.nextElementSibling;
  // checkVisibility: the content of a closed <details> is laid out but not
  // rendered (content-visibility), which getClientRects alone does not say.
  const vis = el => Boolean(el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden'
    && (typeof el.checkVisibility !== 'function' || el.checkVisibility({ contentVisibilityAuto: true, visibilityProperty: true })));
  const drawnTables = kids.filter(k => !k.classList.contains('mathis-data-wrap')).reduce((n, k) => n + k.querySelectorAll('table.mathis-tbl').length, 0);
  return {
    boxes: log.querySelectorAll('.mathis-data-wrap').length,
    inFigs: Boolean(box),
    last: Boolean(box && kids[kids.length - 1] === box),
    open: Boolean(det && det.open),
    summary: sum ? sum.textContent : null,
    summaryVisible: vis(sum),
    summaryOpacity: sum ? Number(getComputedStyle(sum).opacity) * Number(getComputedStyle(box).opacity) : null,
    summaryH: sum ? Math.round(sum.getBoundingClientRect().height) : null,
    bodyTables: det ? det.querySelectorAll('.mathis-data-body table.mathis-tbl').length : 0,
    bodyTablesVisible: det ? Array.from(det.querySelectorAll('.mathis-data-body table.mathis-tbl')).filter(vis).length : 0,
    bodyText: det ? det.querySelector('.mathis-data-body').textContent : '',
    csv: det ? Array.from(det.querySelectorAll('button')).filter(b => /copy as CSV/.test(b.textContent)).filter(vis).length : 0,
    alerts: box ? Array.from(box.querySelectorAll('.mathis-data-alerts .mathis-q-warn')).map(a => ({ t: a.textContent, v: vis(a) })) : [],
    drawnTables,
    words: words ? words.textContent : null,
    actsAfter: Boolean(acts && acts.querySelector && acts.querySelector('.mathis-acts')),
    tables: log.querySelectorAll('table.mathis-tbl').length,
    visibleTables: Array.from(log.querySelectorAll('table.mathis-tbl')).filter(vis).length,
    logText: log.textContent,
  };
});

async function main() {
  let pw;
  try { pw = require('playwright'); } catch { console.log('playwright not installed \u2014 skipping'); process.exit(0); }
  OLD_WIDGET = gitShow(MAIN + ':mathis.js');
  if (!OLD_WIDGET || /renderOnDemand/.test(OLD_WIDGET)) {
    console.error('main\'s widget (' + MAIN + ':mathis.js) could not be read from git: S1 needs it.');
    process.exit(1);
  }
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  browser = await pw.chromium.launch(launch);
  const server = await startStub();
  APP = 'http://127.0.0.1:' + server.address().port;
  const SHOTS = process.env.SHOTS || '';
  const ANSWER = 'Sample Field Job A has the largest contract, $123,894, of the 3 jobs.';

  try {
    await section('S1 main\'s widget under an on-request read', async () => {
      S.widget = 'old';
      const p = await open('module');
      await ask(p, 'which job has the biggest contract', streamed([['step', { label: 'Reading jobs' }], ['ondemand', jobsQ()], ['text', { text: ANSWER }]]));
      let a = await answerState(p);
      ok('streamed: no table drawn, no box, the words as ever', a.tables === 0 && a.boxes === 0 && a.logText.includes(ANSWER), a);
      ok('  and its buttons under the words (show the figures I used is not offered: nothing was drawn)',
        /good answer/.test(a.logText) && !/show the figures I used/.test(a.logText), a.logText.slice(-200));
      await ask(p, 'and by JSON', { json: { answer: ANSWER, digests: [], digest: null, onDemand: [jobsQ()] } });
      a = await answerState(p);
      ok('JSON: no table drawn for onDemand either', a.tables === 0 && a.boxes === 0, a);
      ok('  no error logged on the page', p.errors.length === 0, p.errors);
      await close(p);
      S.widget = 'new';
    });

    await section('S2 this widget: one closed "Show the data" under the words', async () => {
      const p = await open('module');
      await ask(p, 'which job has the biggest contract', streamed([['step', { label: 'Reading jobs' }], ['ondemand', jobsQ()], ['text', { text: ANSWER }]]));
      let a = await answerState(p);
      ok('one box, inside the answer\'s figures, closed, reading "Show the data"', a.boxes === 1 && a.inFigs && !a.open && a.summary === 'Show the data', a);
      ok('  under the words, above the actions row', a.words === ANSWER && a.actsAfter, a);
      ok('  at full strength (not the faint actions row)', a.summaryVisible && a.summaryOpacity === 1, a.summaryOpacity);
      ok('  its table is in it, and not in view while closed', a.bodyTables === 1 && a.bodyTablesVisible === 0 && a.visibleTables === 0, a);
      await p.click('#mathis-log details.mathis-data > summary');
      await p.waitForTimeout(100);
      a = await answerState(p);
      ok('opened: the table is in view, with copy as CSV, and the summary reads "Hide the data"',
        a.open && a.bodyTablesVisible === 1 && a.csv === 1 && a.summary === 'Hide the data' && /Sample Field Job A/.test(a.bodyText), a);
      await p.click('#mathis-log details.mathis-data > summary');
      await p.waitForTimeout(100);
      a = await answerState(p);
      ok('closed again: "Show the data"', !a.open && a.summary === 'Show the data', a);
      await ask(p, 'which customer has the most jobs', streamed([['ondemand', jobsQ()], ['ondemand', customersQ()], ['text', { text: 'Sample Customer A, with 3.' }]]));
      a = await answerState(p);
      const order = await p.evaluate(() => {
        const all = document.querySelectorAll('#mathis-log .mathis-data-wrap');
        const last = all[all.length - 1];
        return Array.from(last.querySelectorAll('.mathis-data-body table.mathis-tbl thead th:first-child')).map(t => t.textContent.replace(/\s+/g, ' ').trim());
      });
      ok('two on-request reads in one answer: one box, both tables, in arrival order', a.boxes === 2 && a.bodyTables === 2 && /^Job/.test(order[0] || '') && /^Customer/.test(order[1] || ''), { boxes: a.boxes, order });
      ok('no error logged on the page', p.errors.length === 0, p.errors);
      await close(p);
    });

    await section('S3 failure notes stay in view while the box is closed', async () => {
      const p = await open('module');
      await ask(p, 'jobs everywhere', streamed([['ondemand', FAILING()], ['text', { text: 'Three jobs.' }]]));
      const a = await answerState(p);
      const txt = a.alerts.map(x => x.t).join(' ');
      ok('"Not included: Turf" and "Could not be read just now: Trucking" in view beside the closed link',
        !a.open && a.alerts.length >= 1 && a.alerts.every(x => x.v) && /Not included: Turf/.test(txt) && /Could not be read just now: Trucking/.test(txt), a.alerts);
      ok('  and said once, not again inside the box', !/Not included: Turf/.test(a.bodyText), a.bodyText.slice(0, 200));
      await close(p);
    });

    await section('S4 the verdict, the figures I used and the page\'s hook carry the on-request read', async () => {
      const p = await open('module');
      // The page's hook, wrapped as the page set it.
      await p.evaluate(() => {
        const prev = window.Mathis.onFigures;
        window.Mathis.onFigures = d => { window.__figs.push(d && d.kind); if (typeof prev === 'function') prev(d); };
      });
      await ask(p, 'which job has the biggest contract', streamed([['ondemand', jobsQ()], ['lookup', { kind: 'query', dataset: 'jobs', rows: [] }], ['text', { text: ANSWER }]]));
      await p.click('#mathis-log .mathis-quiet button[aria-label="Good answer"] >> nth=-1');
      await p.waitForTimeout(300);
      const fb = S.feedback[0] || {};
      ok('the verdict POST sends the on-request digest among its digests', Array.isArray(fb.digests) && fb.digests.some(d => d.dataset === 'jobs' && d.rows.length === 3), fb);
      // m41: under More (⋯) on the answer's quiet row.
      await p.click('#mathis-log .mathis-quiet button.mathis-more >> nth=-1');
      await p.click('#mathis-log .mathis-more-menu:not([hidden]) button:text-is("Show the figures I used")');
      await p.waitForTimeout(100);
      const raw = await p.evaluate(() => { const r = document.querySelectorAll('#mathis-log .mathis-raw'); return r.length ? r[r.length - 1].textContent : ''; });
      let j = null;
      try { j = JSON.parse(raw); } catch { j = null; }
      ok('"Show the figures I used" lists it as {shown, onRequest, checked}',
        j && Array.isArray(j.shown) && j.shown.length === 0 && Array.isArray(j.onRequest) && j.onRequest.length === 1 && Array.isArray(j.checked) && j.checked.length === 1, raw.slice(0, 200));
      const figs = await p.evaluate(() => window.__figs.slice());
      ok('the page\'s hook (onFigures) still fired for it', figs.includes('query'), figs);
      await close(p);
    });

    await section('S5 a broken stream retried as JSON shows one box', async () => {
      const p = await open('module');
      // Nothing on screen when it broke: a kept read with nothing to draw
      // (S11), no words, no done. (A kept read that drew its box is on
      // screen, and is not asked again: S12.)
      await ask(p, 'which job has the biggest contract', (n, accept) => n === 1
        ? { frames: [['ondemand', { kind: 'restricted', division: 'paving' }]] }
        : { json: { answer: ANSWER, digests: [], digest: null, onDemand: [jobsQ()] } });
      const a = await answerState(p);
      ok('two requests (the stream, then JSON)', S.posts.length === 2 && /event-stream/.test(S.posts[0].accept) && !/event-stream/.test(S.posts[1].accept), S.posts.map(x => x.accept));
      ok('  one box, one table in it, the words once', a.boxes === 1 && a.bodyTables === 1 && a.logText.split(ANSWER).length === 2, a);
      await p.click('#mathis-log .mathis-quiet button[aria-label="Good answer"] >> nth=-1');
      await p.waitForTimeout(300);
      const fb = S.feedback[0] || {};
      ok('  and the verdict carries it once', Array.isArray(fb.digests) && fb.digests.length === 1, fb.digests && fb.digests.length);
      await close(p);
      // A box on screen when the stream broke: a kept read whose renderer
      // failed after it drew into the box (so it never counted as shown).
      // No renderer does that today (place() comes last in each), so the
      // failure is forced in the page, once, just after the table went into
      // the box. The retry starts from nothing on screen: the first try's
      // box goes with what it kept, and the JSON answer's box is the only one.
      for (const where of ['module', 'division']) {
        const tag = where === 'module' ? 'page' : 'floating window';
        const f = await open(where);
        if (where === 'division') await f.evaluate(() => { const b = document.getElementById('mathis-launch'); if (b) b.click(); });
        await f.evaluate(() => {
          const qsa = Element.prototype.querySelectorAll;
          window.__forced = null;
          Element.prototype.querySelectorAll = function (sel) {
            if (window.__forced === null && sel === '.mathis-q-warn' && this.closest && this.closest('.mathis-data-body')) {
              // (document's own querySelectorAll, which this does not wrap)
              window.__forced = {
                boxes: document.querySelectorAll('#mathis-log .mathis-data-wrap').length,
                tables: document.querySelectorAll('#mathis-log .mathis-data-body table.mathis-tbl').length,
              };
              throw new Error('stand-in: a renderer failed after it drew into the box');
            }
            return qsa.call(this, sel);
          };
        });
        await ask(f, 'which job has the biggest contract', n => (n === 1
          ? streamed([['step', { label: 'Reading jobs' }], ['ondemand', jobsQ()], ['text', { text: ANSWER }]])
          : { json: { answer: ANSWER, digests: [], digest: null, onDemand: [jobsQ()] } }));
        const forced = await f.evaluate(() => window.__forced);
        const b = await answerState(f);
        ok(tag + ': the first try\'s renderer failed after it drew its box (one box, its table in it)',
          Boolean(forced) && forced.boxes === 1 && forced.tables === 1, forced);
        ok(tag + ':   two requests (the stream, then JSON)',
          S.posts.length === 2 && /event-stream/.test(S.posts[0].accept) && !/event-stream/.test(S.posts[1].accept), S.posts.map(x => x.accept));
        ok(tag + ':   one box after the retry, one table in it, the words once',
          b.boxes === 1 && b.bodyTables === 1 && b.logText.split(ANSWER).length === 2, { boxes: b.boxes, tables: b.bodyTables });
        ok(tag + ':   no error logged on the page', f.errors.length === 0, f.errors);
        await close(f);
      }
    });

    await section('S6 show "table" is still drawn open', async () => {
      const p = await open('module');
      await ask(p, 'list the jobs and their contracts', streamed([['figures', jobsQ()], ['text', { text: 'Three jobs; the table lists them.' }]]));
      let a = await answerState(p);
      ok('a figures frame: the table in view, no box', a.boxes === 0 && a.visibleTables === 1 && a.drawnTables === 1, a);
      await ask(p, 'list them and tell me the customers', streamed([['figures', jobsQ()], ['ondemand', customersQ()], ['text', { text: 'Here.' }]]));
      a = await answerState(p);
      ok('drawn plus on request: the drawn table in view, the box after it, last in the answer', a.drawnTables === 1 && a.last && !a.open && a.bodyTables === 1, a);
      await close(p);
    });

    await section('S7 a post() renderer\'s failure note stays in view', async () => {
      const p = await open('module');
      await ask(p, 'how is paving doing', streamed([['ondemand', DIVISION_FIGS], ['text', { text: 'Paving has 2 jobs.' }]]));
      const a = await answerState(p);
      const txt = a.alerts.map(x => x.t).join(' ');
      ok('"Could not read the purchase orders" beside the closed link', !a.open && /Could not read the purchase orders just now/.test(txt) && a.alerts.every(x => x.v), a.alerts);
      ok('  not repeated inside', !/Could not read the purchase orders/.test(a.bodyText), a.bodyText.slice(-300));
      ok('  the jobs table inside', a.bodyTables >= 1 && /Sample Field Job A/.test(a.bodyText), a.bodyTables);
      await close(p);
    });

    await section('S8 the floating panel on a division page', async () => {
      const p = await open('division');
      await p.evaluate(() => { const b = document.getElementById('mathis-launch'); if (b) b.click(); });
      await ask(p, 'jobs everywhere', streamed([['ondemand', FAILING()], ['text', { text: 'Three jobs.' }]]));
      let a = await answerState(p);
      ok('one closed "Show the data", the failure note in view, no table in view', a.boxes === 1 && !a.open && a.visibleTables === 0 && a.alerts.length >= 1 && a.alerts.every(x => x.v), a);
      await p.click('#mathis-log details.mathis-data > summary');
      await p.waitForTimeout(100);
      a = await answerState(p);
      ok('  opens to the table', a.open && a.bodyTablesVisible === 1 && a.summary === 'Hide the data', a);
      ok('  no error logged on the page', p.errors.length === 0, p.errors);
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'show-data-panel-1280.png') });
      await close(p);
    });

    await section('S9 a 1440 px desktop and a 390x844 phone', async () => {
      const label = async p => p.evaluate(() => {
        const d = document.createElement('div');
        d.textContent = 'Drawn over stand-in data (Sample Field Job A) \u2014 not DataWatch records';
        d.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:#fef3c7;color:#713f12;font:600 12px system-ui;padding:4px 8px;text-align:center';
        document.body.appendChild(d);
      });
      const p = await open('module');
      await ask(p, 'which job has the biggest contract', streamed([['ondemand', FAILING()], ['text', { text: ANSWER }]]));
      await label(p);
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'show-data-desktop-1440-closed.png') });
      await p.click('#mathis-log details.mathis-data > summary');
      await p.waitForTimeout(100);
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'show-data-desktop-1440-open.png') });
      ok('desktop: drawn and opened without an error', p.errors.length === 0, p.errors);
      await close(p);
      const f = await open('module', { phone: true });
      await ask(f, 'which job has the biggest contract', streamed([['ondemand', FAILING()], ['text', { text: ANSWER }]]));
      const a = await answerState(f);
      ok('phone: the summary is at least 40 px high (a thumb\'s target)', a.summaryH >= 40, a.summaryH);
      await label(f);
      if (SHOTS) await f.screenshot({ path: path.join(SHOTS, 'show-data-phone-390.png') });
      await f.tap('#mathis-log details.mathis-data > summary');
      await f.waitForTimeout(100);
      const b = await answerState(f);
      ok('  a tap opens it', b.open && b.bodyTablesVisible === 1, b);
      if (SHOTS) await f.screenshot({ path: path.join(SHOTS, 'show-data-phone-390-open.png') });
      await close(f);
    });

    await section('S10 a reopened conversation says its data is not kept', async () => {
      const p = await open('module');
      const opened = await p.evaluate(() => window.Mathis && typeof window.Mathis.openThread === 'function'
        ? Promise.resolve(window.Mathis.openThread(42, [
          { role: 'user', content: 'how many jobs', createdAt: '2026-12-30T12:00:00Z' },
          { role: 'assistant', content: 'Three jobs.', createdAt: '2026-12-30T12:00:05Z' }])).then(() => true) : false);
      await p.waitForTimeout(400);
      const t = await p.evaluate(() => document.getElementById('mathis-log').textContent);
      ok('"Data from earlier answers isn\u2019t kept \u2014 ask again for current figures."', opened && /Data from earlier answers isn\u2019t kept \u2014 ask again for current figures\./.test(t), t.slice(0, 300));
      ok('  and never the old "Tables from earlier answers"', !/Tables from earlier answers/.test(t));
      await close(p);
    });

    await section('S11 a kept read with nothing to draw leaves no "Show the data"', async () => {
      for (const where of ['module', 'division']) {
        for (const phone of [false, true]) {
          const p = await open(where, { phone });
          const tag = where + (phone ? ' phone' : ' desk');
          const held = [['restricted', { kind: 'restricted', division: 'paving' }], ['denied', { kind: 'denied', division: 'paving' }],
            ['unsupported', { kind: 'unsupported', division: 'paving' }]];
          for (const [kind, d] of held) {
            await ask(p, 'how is it going ' + kind, streamed([['step', { label: 'Reading' }], ['ondemand', d], ['text', { text: 'Stand-in words.' }]]));
            const a = await answerState(p);
            ok(tag + ': a kept "' + kind + '" read: no box, no link, the words as ever',
              a.boxes === 0 && !/Show the data/.test(a.logText) && a.logText.includes('Stand-in words.'), { boxes: a.boxes, summary: a.summary });
          }
          await ask(p, 'and by JSON', { json: { answer: 'Stand-in words.', digests: [], digest: null, onDemand: [{ kind: 'restricted', division: 'paving' }] } });
          let a = await answerState(p);
          ok(tag + ':   the same by JSON', a.boxes === 0, a.boxes);
          await ask(p, 'which job has the biggest contract', streamed([['ondemand', { kind: 'restricted', division: 'paving' }], ['ondemand', jobsQ()], ['text', { text: ANSWER }]]));
          a = await answerState(p);
          ok(tag + ': beside a real kept read: one box, closed, holding that read\'s table', a.boxes === 1 && !a.open && a.bodyTables === 1, { boxes: a.boxes, tables: a.bodyTables });
          ok(tag + ':   no error on the page', p.errors.length === 0, p.errors);
          await close(p);
        }
      }
    });

    await section('S12 a stream cut off after a kept read, before its words, is not asked again', async () => {
      // The owner's question 2 (2026-12-31): the function stopped at its
      // time limit after its reads, before any words (no done frame). The
      // read had been kept closed, so the page saw nothing on screen and
      // asked the whole question again: a second full, charged run. When
      // that read was drawn, the page said the connection ended early. A
      // kept read counts as shown the same way now.
      const CUT = [['step', { label: 'Reading jobs' }], ['ondemand', jobsQ()], ['step', { label: 'Working it out' }]];
      const AGAIN = { json: { answer: ANSWER, digests: [], digest: null, onDemand: [jobsQ()] } };
      for (const [where, phone] of [['module', false], ['module', true], ['division', false]]) {
        const tag = where === 'module' ? (phone ? 'page, 390x844 phone' : 'page, 1440 desk') : 'floating window';
        const p = await open(where, { phone });
        if (where === 'division') await p.evaluate(() => { const b = document.getElementById('mathis-launch'); if (b) b.click(); });
        await ask(p, 'which job has the biggest contract', n => (n === 1 ? { frames: CUT } : AGAIN));
        let a = await answerState(p);
        const notes = await p.evaluate(() => Array.from(document.querySelectorAll('#mathis-log .mathis-note')).map(n => n.textContent));
        ok(tag + ': asked once, never a second full run of the question', S.posts.length === 1, S.posts.map(x => x.accept));
        ok(tag + ':   says "The connection ended early \u2014 that answer may be incomplete."',
          /The connection ended early \u2014 that answer may be incomplete\./.test(a.logText), a.logText.slice(-300));
        ok(tag + ':   and offers the data it read: one closed "Show the data" holding its table',
          a.boxes === 1 && !a.open && a.bodyTables === 1 && a.summary === 'Show the data', { boxes: a.boxes, open: a.open, tables: a.bodyTables, summary: a.summary });
        ok(tag + ':   "Show the figures I used" offered (under More); the status line gone; the chat box free again',
          /Show the figures I used/.test(a.logText) && !notes.some(t => /Working it out|Reading jobs|Thinking/.test(t))
            && await p.evaluate(() => !window.Mathis.busy()), notes);
        if (phone) await p.tap('#mathis-log details.mathis-data > summary');
        else await p.click('#mathis-log details.mathis-data > summary');
        await p.waitForTimeout(100);
        a = await answerState(p);
        ok(tag + ':   it opens to the table', a.open && a.bodyTablesVisible === 1 && /Sample Field Job A/.test(a.bodyText), { open: a.open, visible: a.bodyTablesVisible });
        ok(tag + ':   no error logged on the page', p.errors.length === 0, p.errors);
        await close(p);
      }
      // The JSON path: a kept read drawn from a JSON answer counts too, so a
      // failure after it (here the next read's renderer throws on a broken
      // digest) is not asked again either.
      const BROKEN = { kind: 'query', dataset: 'jobs', label: 'Jobs', rows: 5 };
      const p = await open('module');
      await ask(p, 'which job has the biggest contract', n => (n === 1
        ? { json: { answer: '', digests: [], digest: null, onDemand: [jobsQ(), BROKEN] } } : AGAIN));
      const a = await answerState(p);
      ok('JSON: a failure after a kept read was drawn is not asked again', S.posts.length === 1, S.posts.length);
      ok('  the data it read stays offered, closed', a.boxes === 1 && !a.open && a.bodyTables === 1, { boxes: a.boxes, tables: a.bodyTables });
      await close(p);
    });

    await section('S13 a note lifted beside the closed box points at nothing hidden in it', async () => {
      // With the box closed, the answer's words are all that is above the
      // note, and no table, row or dash is in view.
      const PLACE = /\b(above|below|dash|table)\b/i;
      // Every note made to be lifted (alertNote), from the source: the
      // string literals inside each call.
      const W = src('mathis.js').toString();
      const lifted = [];
      for (let i = W.indexOf('alertNote('); i >= 0; i = W.indexOf('alertNote(', i + 1)) {
        if (W.slice(Math.max(0, i - 9), i) === 'function ') continue;
        let j = i + 'alertNote('.length, depth = 1, words = '';
        while (j < W.length && depth > 0) {
          const c = W[j];
          if (c === "'" || c === '"') {
            let k = j + 1;
            while (k < W.length && W[k] !== c) { if (W[k] === '\\') { words += W[k + 1]; k += 2; } else words += W[k++]; }
            words += ' ';
            j = k + 1;
            continue;
          }
          if (c === '(') depth++;
          else if (c === ')') depth--;
          j++;
        }
        lifted.push(words.replace(/\s+/g, ' ').trim());
      }
      const bad = lifted.filter(t => PLACE.test(t));
      ok('no note made to be lifted (' + lifted.length + ' alertNote calls) says "above", "below", "dash" or "table"',
        lifted.length >= 20 && bad.length === 0, bad);

      for (const [where, phone] of [['module', false], ['module', true], ['division', false]]) {
        const tag = where === 'module' ? (phone ? 'page, 390x844 phone' : 'page, 1440 desk') : 'floating window';
        const p = await open(where, { phone });
        if (where === 'division') await p.evaluate(() => { const b = document.getElementById('mathis-launch'); if (b) b.click(); });
        await ask(p, 'how much has dust brought in this year', streamed([['step', { label: 'Reading Dust' }], ['ondemand', DUST_PART()],
          ['text', { text: 'Dust has brought in at least $54,000 this year; Other Billing could not be read.' }]]));
        let a = await answerState(p);
        let txt = a.alerts.map(x => x.t).join(' ');
        ok(tag + ': Dust with Other Billing unread: closed, no table in view, "its revenue totals are a floor" beside the link',
          a.boxes === 1 && !a.open && a.visibleTables === 0 && a.alerts.length >= 1 && a.alerts.every(x => x.v)
            && /Could not read: Other Billing\./.test(txt) && /The revenue totals are a floor, not the division's earnings\./.test(txt), { open: a.open, alerts: a.alerts });
        ok(tag + ':   and it points at nothing hidden in the closed box', !PLACE.test(txt), txt);
        await ask(p, 'how much fuel did I put in', streamed([['step', { label: 'Reading your fill-ups' }], ['ondemand', OWN_FUEL()],
          ['text', { text: 'At least 80 gallons over 3 fill-ups; one has no gallons entered.' }]]));
        a = await answerState(p);
        txt = a.alerts.map(x => x.t).join(' ');
        ok(tag + ': own fill-ups with one that has no gallons: closed, no table in view, the gallons called a floor beside the link',
          !a.open && a.visibleTables === 0 && a.alerts.length >= 1 && a.alerts.every(x => x.v)
            && /Gallons leave out the fill-ups with no gallons on them, so they are a floor\./.test(txt), { open: a.open, alerts: a.alerts });
        ok(tag + ':   and it speaks of no dash, which is only in the closed box', !PLACE.test(txt), txt);
        const sum = p.locator('#mathis-log details.mathis-data > summary').last();
        if (phone) await sum.tap(); else await sum.click();
        await p.waitForTimeout(100);
        a = await answerState(p);
        const dashNote = 'A dash in the Gallons column is gallons not yet entered, not zero.';
        ok(tag + ':   opened: what a dash means is under the table that has the dash, inside the box, once',
          a.open && a.bodyTablesVisible >= 1 && a.bodyText.includes('\u2014') && a.bodyText.split(dashNote).length === 2
            && !a.alerts.some(x => x.t.includes(dashNote)), { open: a.open, body: a.bodyText.slice(-300) });
        ok(tag + ':   no error logged on the page', p.errors.length === 0, p.errors);
        await close(p);
      }
      // Asked to see (show "table"): drawn open, every note under its table
      // as before, the floor and the dash both said.
      const p = await open('module');
      await ask(p, 'list my fill-ups', streamed([['figures', OWN_FUEL()], ['text', { text: 'Your fill-ups are listed.' }]]));
      let a = await answerState(p);
      ok('drawn open: own fill-ups say the gallons are a floor and what a dash means, under the table',
        a.boxes === 0 && a.visibleTables >= 1 && a.logText.includes('Gallons leave out the fill-ups with no gallons on them, so they are a floor.')
          && a.logText.includes('A dash in the Gallons column is gallons not yet entered, not zero.'), a.logText.slice(-400));
      await ask(p, 'show dust revenue as a table', streamed([['figures', DUST_PART()], ['text', { text: 'Dust revenue is listed.' }]]));
      a = await answerState(p);
      ok('drawn open: Dust says its revenue totals are a floor, under the table',
        a.boxes === 0 && a.visibleTables >= 1 && /Could not read: Other Billing\. The revenue totals are a floor/.test(a.logText), a.logText.slice(-400));
      await close(p);
    });
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
