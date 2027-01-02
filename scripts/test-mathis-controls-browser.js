#!/usr/bin/env node
'use strict';
/**
 * Controls like Claude (part 1a, widget m41), in a real browser: one quiet
 * row of icons under every answer, a question that stays in the box until
 * its answer is safe, questions of up to 12,000 characters, and New chat and
 * the earlier words in the small window on the job pages.
 *
 * Run: PW_CHROMIUM=/opt/pw-browsers/chromium NODE_PATH=/usr/local/lib/node_modules_global \
 *        node scripts/test-mathis-controls-browser.js
 *      (prints "playwright not installed — skipping" and exits 0 without
 *      NODE_PATH).
 *
 * Sections:
 *   C1  the quiet row under an answer, on the Mathis page and in the small
 *       window: Copy, Good answer, Wrong or unhelpful, and More (⋯) only
 *       when it holds something; Copy puts the answer's words, as plain
 *       text, on the clipboard and says "Copied"; a table keeps its own
 *       "copy as CSV"; the stored question's and answer's ids from the done
 *       frame are on the row.
 *   C2  thumbs: up is sent at once; down opens "What went wrong?" with the
 *       five reasons, a note line and the grey line saying who may read it,
 *       word for word; Cancel sends nothing; Send sends the reasons and note
 *       as the note, the reasons' codes, what the page can draw and the
 *       answer's id; a failed send says so and can be sent again. On an
 *       answer with an id a thumb can be changed (part 8): up after down
 *       sends up, down again opens the box, Cancel gives back the thumb
 *       given; an answer without an id settles once sent, as before.
 *   C3  no answer comes: the question is back in the box, with its chip,
 *       and "Try again" (the connection, a busy server) asks it again, once,
 *       in place of the failed one; a refusal gives the question back with
 *       no "Try again"; words typed while waiting are never overwritten, and
 *       "Try again" then asks the question that failed and leaves them. A
 *       stream cut after the server named the chat it is answering in (its
 *       'turn' frame) is never asked again: the chat is kept and "Get the
 *       answer" reads the stored one (GET ?id), drawn in place of what
 *       arrived, with its row; not stored yet, it says so, with "Ask again".
 *   C4  a question of 12,000 characters goes whole; the box holds no more
 *       and says so at the limit; a paste past it is not put in the box,
 *       the line says how long it would be, and "Attach it as a text file"
 *       sends it through the paperclip's own upload as "Pasted text
 *       <date> <time>.txt", then attached to the next question.
 *   C5  the small window: New chat in its header starts a new conversation
 *       (not while an answer is arriving); opened again on a page of the
 *       same division it shows the conversation's earlier words (GET ?id)
 *       with a row under each answer; a conversation of another division,
 *       or one that cannot be read, says it is still in mind; one deleted
 *       elsewhere is let go of.
 *   C6  a reopened answer on the Mathis page: its quiet row (none for a
 *       withheld answer), thumbs that send its id, and "Ask again for
 *       today's figures" under More, which asks its question again in this
 *       conversation, without the "[Attached: …]" lines.
 *   C7  a 390 x 844 phone: the row's icons are at least 40 px, the row, the
 *       box and "What went wrong?" fit the screen, and Try again and the
 *       long-paste line are in view; the small window's header keeps each
 *       button on one line, its close button a 40 px target.
 *   C8  the widget from before (m39, d82ca18a) given the new done frame and
 *       a conversation with message ids: its answer as ever, no error.
 *
 * Harness: a stub server serving the repository's own mathis.html and
 * mathis.js, a stand-in division page, and stand-ins for the endpoints the
 * widget calls. Every name here is made up (Sample Field Job A, Sample
 * Customer A); nothing is DataWatch data. No model is called.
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

const WHO = 'Your company\'s Mathis admins, and the people who build Mathis, may read this to improve answers. ' +
  'Flagged answers keep their words even if you later delete the chat.';
const REASONS = ['Wrong number', 'Wrong job or record', 'Not what I asked', 'Too much', 'Something missing'];
const ANSWER = 'Sample Field Job A has the largest contract of the 3 jobs.';

const jobsQ = () => ({
  kind: 'query', dataset: 'jobs', label: 'Jobs', query: { filters: [], limit: 50 }, divisions: ['Paving'], excludedDivisions: [],
  unreadable: [], loadCapped: false, truncated: false, matchedRows: 2, shown: 2,
  columns: [{ key: 'job', label: 'Job', type: 'text' }, { key: 'tons', label: 'Tons', type: 'number' }],
  rows: [{ job: 'Sample Field Job A', tons: 412 }, { job: 'Sample Field Job B', tons: 96 }],
});

// ── The stub server ─────────────────────────────────────────────────────────
const S = {
  widget: 'new', posts: [], feedback: [], plan: null, calls: 0, lib: false, libCalls: [],
  threads: [], thread: null, threadAsks: [], feedbackFails: 0,
};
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
    if (p === '/api/ai/mathis-library') {
      if (!S.lib) return json(res, 403, { error: 'Not here.' });
      const body = req.method === 'GET' ? null : await readBody();
      S.libCalls.push({ method: req.method, query: Object.fromEntries(q), body });
      if (req.method === 'GET' && q.get('probe')) return json(res, 200, { library: true, limits: { maxBytes: 10485760 } });
      if (req.method === 'POST' && body && body.action === 'start') return json(res, 200, { id: 'up1', partBytes: 2097152, partCount: 1 });
      if (req.method === 'PUT') return json(res, 200, { ok: true });
      if (req.method === 'POST' && body && body.action === 'finish') {
        const start = S.libCalls.find(c => c.body && c.body.action === 'start');
        const name = start ? start.body.filename : 'Pasted text.txt';
        return json(res, 200, { document: { id: 501, title: name, filename: name, status: 'ready', kind: 'text', sizeBytes: start ? start.body.sizeBytes : 1 } });
      }
      return json(res, 403, { error: 'Not here.' });
    }
    if (p === '/api/ai/mathis-browse' || p === '/api/ai/mathis-actions') return json(res, 403, { error: 'Not here.' });
    if (p === '/api/ai/mathis-feedback' && req.method === 'POST') {
      const b = await readBody();
      if (S.feedbackFails > 0) { S.feedbackFails--; return json(res, 503, { error: 'Could not record that just now.' }); }
      S.feedback.push(b);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/ai/mathis' && req.method === 'POST') {
      S.posts.push({ body: await readBody(), accept: req.headers.accept || '' });
      S.calls++;
      const plan = typeof S.plan === 'function' ? S.plan(S.calls, req.headers.accept || '') : S.plan;
      if (plan.delay) await wait(plan.delay);
      if (plan.abort) { req.socket.destroy(); return; }
      if (plan.status) return json(res, plan.status, { error: plan.error || 'Something went wrong.' });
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
// The stand-ins refuse some endpoints (403/404), and C3 drops the connection.
const EXPECTED = /Failed to load resource/;

let browser;
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';
async function open(where, o = {}) {
  S.posts = []; S.feedback = []; S.calls = 0; S.libCalls = []; S.threadAsks = [];
  const ctx = await browser.newContext(o.phone
    ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: IPHONE_UA }
    : { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  p.setDefaultTimeout(10000);
  p.errors = [];
  p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
  p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
  await p.addInitScript(seed => {
    localStorage.setItem('fct_token', 't');
    localStorage.setItem('fct_user', JSON.stringify({ username: 'testforeman1' }));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    if (seed && !sessionStorage.getItem('__seeded')) {
      sessionStorage.setItem('__seeded', '1');
      Object.keys(seed).forEach(k => sessionStorage.setItem(k, seed[k]));
    }
    // The clipboard, as the browser would take it (headless has no desktop).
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
async function typeAndSend(p, text, plan) {
  S.plan = plan;
  await p.fill('#mathis-input', text);
  await p.click('#mathis-send');
  await idle(p);
  await p.waitForTimeout(150);
}
const DONE = (o) => Object.assign({ ok: true, threadId: 7, turnsRemaining: null }, o || {});
const streamed = (frames, done) => ({ frames: frames.concat([['done', DONE(done)]]) });

/* The last answer's quiet row, as the person sees it. */
const rowState = p => p.evaluate(() => {
  const rows = document.querySelectorAll('#mathis-log .mathis-row');
  const w = rows[rows.length - 1];
  if (!w) return null;
  const acts = w.querySelector('.mathis-acts.mathis-quiet');
  const vis = el => Boolean(el && !el.hidden && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
  const btns = Array.from(acts.querySelectorAll(':scope > button'));
  const r = acts.getBoundingClientRect();
  return {
    rows: rows.length,
    labels: btns.filter(vis).map(b => b.getAttribute('aria-label')),
    sizes: btns.filter(vis).map(b => { const x = b.getBoundingClientRect(); return [Math.round(x.width), Math.round(x.height)]; }),
    answerId: w.getAttribute('data-answer-id'), questionId: w.getAttribute('data-question-id'), turnNo: w.getAttribute('data-turn-no'),
    items: Array.from(w.querySelectorAll('.mathis-more-menu .mathis-more-item')).map(b => b.textContent),
    menuOpen: vis(w.querySelector('.mathis-more-menu')),
    why: vis(w.querySelector('.mathis-why')),
    right: Math.round(r.right), left: Math.round(r.left),
    textIcons: btns.filter(vis).every(b => !b.textContent.trim() || b.querySelector('.mathis-ico-said')),
  };
});
const logText = p => p.evaluate(() => document.getElementById('mathis-log').textContent);
const lastRow = '#mathis-log .mathis-row >> nth=-1';

async function main() {
  let pw;
  try { pw = require('playwright'); } catch { console.log('playwright not installed \u2014 skipping'); process.exit(0); }
  OLD_WIDGET = gitShow(BEFORE + ':mathis.js');
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  browser = await pw.chromium.launch(launch);
  const server = await startStub();
  APP = 'http://127.0.0.1:' + server.address().port;

  try {
    for (const where of ['module', 'division']) {
      const tag = where === 'module' ? 'page' : 'small window';
      await section('C1 [' + tag + '] the quiet row under an answer', async () => {
        const p = await open(where);
        await ask(p, 'which job has the biggest contract', streamed([['text', { text: ANSWER }]], { questionId: 9001, answerId: 9002 }));
        let r = await rowState(p);
        ok('one row under the answer: Copy, Good answer, Wrong or unhelpful, as icons',
          r && r.labels.join() === 'Copy,Good answer,Wrong or unhelpful' && r.textIcons, r);
        ok('  More (\u22ef) is hidden when it would be empty (nothing was read)', r && !r.labels.includes('More') && r.items.length === 0, r);
        ok('  the stored question\'s and answer\'s ids from the done frame are on the row',
          r && r.answerId === '9002' && r.questionId === '9001', r);
        await p.click(lastRow + ' >> button[aria-label="Copy"]');
        await p.waitForTimeout(100);
        const clip = await p.evaluate(() => window.__clip.slice());
        const said = await p.evaluate(() => { const b = document.querySelectorAll('#mathis-log .mathis-row button.mathis-copy'); return b[b.length - 1].getAttribute('aria-label'); });
        ok('Copy puts the answer\'s words on the clipboard, as plain text, and says "Copied"',
          clip.length === 1 && clip[0] === ANSWER && said === 'Copied', { clip, said });
        await p.waitForTimeout(1800);
        const back = await p.evaluate(() => { const b = document.querySelectorAll('#mathis-log .mathis-row button.mathis-copy'); return b[b.length - 1].getAttribute('aria-label'); });
        ok('  and goes back to "Copy"', back === 'Copy', back);

        await ask(p, 'list the jobs and their tons', streamed([['figures', jobsQ()], ['text', { text: 'Two jobs; the table lists them.' }]]));
        r = await rowState(p);
        const csv = await p.evaluate(() => Array.from(document.querySelectorAll('#mathis-log button')).filter(b => /copy as CSV/.test(b.textContent)).length);
        ok('a table keeps its own "copy as CSV"', csv === 1, csv);
        ok('  and More holds "Show the figures I used"', r && r.labels.includes('More') && r.items.join() === 'Show the figures I used', r);
        ok('  with no ids on the row when the done frame sent none (not stored)', r && r.answerId === null && r.questionId === null, r);
        await p.click(lastRow + ' >> button[aria-label="More"]');
        r = await rowState(p);
        ok('More opens its menu under the row', r.menuOpen, r);
        await p.keyboard.press('Escape');
        r = await rowState(p);
        ok('  Escape closes it', !r.menuOpen, r);
        await p.click(lastRow + ' >> button[aria-label="More"]');
        await p.click('#mathis-log .mathis-more-menu:not([hidden]) button:text-is("Show the figures I used")');
        const raw = await p.evaluate(() => { const r = document.querySelectorAll('#mathis-log .mathis-raw'); return r.length && !r[r.length - 1].hidden ? r[r.length - 1].textContent : ''; });
        ok('  "Show the figures I used" opens what the answer read', /Sample Field Job A/.test(raw), raw.slice(0, 120));
        await p.click(lastRow + ' >> button[aria-label="More"]');
        const items = (await rowState(p)).items;
        ok('  and then reads "Hide the figures I used"', items.join() === 'Hide the figures I used', items);
        await p.mouse.click(5, 5);
        ok('  a press elsewhere closes the menu', !(await rowState(p)).menuOpen);
        ok('no error on the page', p.errors.length === 0, p.errors);
        await close(p);
      });
    }

    await section('C2 thumbs, and "What went wrong?"', async () => {
      const p = await open('module');
      await ask(p, 'how many tons on Sample Field Job A', streamed([['text', { text: 'About 412 tons.' }]], { questionId: 9101, answerId: 9102 }));
      await p.click(lastRow + ' >> button[aria-label="Wrong or unhelpful"]');
      let box = await p.evaluate(() => {
        const b = document.querySelector('#mathis-log .mathis-why');
        return b && {
          title: b.querySelector('.mathis-why-t').textContent,
          reasons: Array.from(b.querySelectorAll('.mathis-why-r')).map(x => x.textContent),
          who: b.querySelector('.mathis-why-who').textContent,
          note: b.querySelector('.mathis-why-note').getAttribute('placeholder'),
          pressed: document.querySelector('#mathis-log .mathis-row button[aria-label="Wrong or unhelpful"]').getAttribute('aria-pressed'),
        };
      });
      ok('thumbs down opens "What went wrong?" and sends nothing yet', box && box.title === 'What went wrong?' && S.feedback.length === 0 && box.pressed === 'true', box);
      ok('  with the five one-tap reasons', box && box.reasons.join('|') === REASONS.join('|'), box && box.reasons);
      ok('  a note line', box && /Anything else/.test(box.note), box && box.note);
      ok('  and the grey line, word for word', box && box.who === WHO, box && box.who);
      const grey = await p.evaluate(() => getComputedStyle(document.querySelector('#mathis-log .mathis-why-who')).color);
      ok('  in a quiet grey, not purple', /^rgb\((\d+), (\d+), (\d+)\)$/.test(grey) && (() => { const [r, g, b] = grey.match(/\d+/g).map(Number); return Math.abs(r - g) < 40 && b - Math.max(r, g) < 40; })(), grey);
      await p.click('#mathis-log .mathis-why button:text-is("Cancel")');
      box = await p.evaluate(() => Boolean(document.querySelector('#mathis-log .mathis-why')));
      ok('Cancel closes it with nothing sent', !box && S.feedback.length === 0, S.feedback);

      await p.click(lastRow + ' >> button[aria-label="Wrong or unhelpful"]');
      await p.click('#mathis-log .mathis-why button.mathis-why-r:text-is("Wrong number")');
      await p.click('#mathis-log .mathis-why button.mathis-why-r:text-is("Something missing")');
      await p.fill('#mathis-log .mathis-why .mathis-why-note', 'It left out Sample Field Job B');
      S.feedbackFails = 1;
      await p.click('#mathis-log .mathis-why button.mathis-why-b.send');
      await p.waitForTimeout(300);
      const err = await p.evaluate(() => { const s = document.querySelector('#mathis-log .mathis-why .mathis-why-said'); return s ? { t: s.textContent, err: s.classList.contains('err') } : null; });
      ok('a send that fails says so, and the box stays to send again', err && err.err && /Could not send that just now/.test(err.t) && S.feedback.length === 0, err);
      await p.click('#mathis-log .mathis-why button.mathis-why-b.send');
      await p.waitForTimeout(300);
      const fb = S.feedback[0] || {};
      ok('Send sends the reasons and the note as the note',
        S.feedback.length === 1 && fb.verdict === 'down' && fb.note === 'What went wrong: Wrong number, Something missing. Note: It left out Sample Field Job B', fb);
      ok('  with the question, the answer, the conversation and the answer\'s id',
        fb.asked === 'how many tons on Sample Field Job A' && fb.answered === 'About 412 tons.' && fb.threadId === 7 && fb.messageId === 9102, fb);
      ok('  the reasons as codes too, for counting (part 8)', JSON.stringify(fb.reason) === JSON.stringify(['wrong_figure', 'missing']), fb.reason);
      ok('  and what the page can draw', Array.isArray(fb.renders) && fb.renders.length > 0 && fb.renders.every(r => /^[a-z][a-z0-9-]*$/.test(r)), fb.renders);
      const thumbs = () => p.evaluate(() => {
        const row = document.querySelectorAll('#mathis-log .mathis-row');
        const w = row[row.length - 1];
        const u = w.querySelector('button[aria-label="Good answer"]'), d = w.querySelector('button[aria-label="Wrong or unhelpful"]');
        return { up: u.disabled, down: d.disabled, upOn: u.getAttribute('aria-pressed') === 'true', downOn: d.getAttribute('aria-pressed') === 'true',
          why: Boolean(w.querySelector('.mathis-why')), thanks: (w.querySelector('.mathis-why-thanks') || {}).textContent || '' };
      });
      const after = await thumbs();
      ok('  then the box closes, down shows pressed, and it says "Thanks \u2014 sent."', after.downOn && !after.upOn && !after.why && /Thanks/.test(after.thanks), after);
      ok('  and, the answer having its id, both thumbs can still be pressed (part 8: a thumb can be changed)', !after.up && !after.down, after);

      await p.click(lastRow + ' >> button[aria-label="Good answer"]');
      await p.waitForTimeout(300);
      const changed = S.feedback[1] || {};
      let now = await thumbs();
      ok('up after down sends up, for the same answer, with no note or reasons', S.feedback.length === 2 && changed.verdict === 'up' && changed.messageId === 9102
        && !changed.note && !changed.reason, changed);
      ok('  and up shows pressed, down not', now.upOn && !now.downOn, now);
      await p.click(lastRow + ' >> button[aria-label="Good answer"]');
      await p.waitForTimeout(200);
      ok('  up again sends nothing more', S.feedback.length === 2, S.feedback.length);
      await p.click(lastRow + ' >> button[aria-label="Wrong or unhelpful"]');
      now = await thumbs();
      ok('down again opens "What went wrong?", sends nothing yet, and shows down pressed while it is open', now.why && now.downOn && !now.upOn && S.feedback.length === 2, now);
      await p.click('#mathis-log .mathis-why button:text-is("Cancel")');
      now = await thumbs();
      ok('  Cancel closes it with nothing sent and gives back the thumbs-up', !now.why && now.upOn && !now.downOn && S.feedback.length === 2, now);

      await ask(p, 'and on Sample Field Job B', streamed([['text', { text: 'About 96 tons.' }]]));
      await p.click(lastRow + ' >> button[aria-label="Good answer"]');
      await p.waitForTimeout(300);
      const up = S.feedback[2] || {};
      ok('thumbs up is sent at once, with no note', S.feedback.length === 3 && up.verdict === 'up' && !up.note && up.answered === 'About 96 tons.', up);
      now = await thumbs();
      ok('  and shows pressed', now.upOn, now);
      ok('  an answer without an id settles once sent, as before: both thumbs are settled', now.up && now.down && !up.messageId, { now, id: up.messageId });
      ok('no error on the page', p.errors.length === 0, p.errors);
      await close(p);
    });

    await section('C3 the question stays in the box until its answer is safe', async () => {
      for (const where of ['module', 'division']) {
        const tag = where === 'module' ? 'page' : 'small window';
        const p = await open(where);
        const Q = 'How many tons went to Sample Field Job A this week?';
        await typeAndSend(p, Q, { abort: true });
        let st = await p.evaluate(() => ({
          box: document.getElementById('mathis-input').value,
          errs: Array.from(document.querySelectorAll('#mathis-log .mathis-msg.err')).map(e => e.textContent),
          retry: document.querySelectorAll('#mathis-log button.mathis-retry').length,
          mine: Array.from(document.querySelectorAll('#mathis-log .mathis-msg.me')).map(e => e.textContent),
        }));
        ok(tag + ': the connection fails (the stream and its retry): it says so, with "Try again"',
          S.posts.length >= 2 && st.errs.length === 1 && /Could not reach Mathis/.test(st.errs[0]) && st.retry === 1, st);
        ok(tag + ':   and the question is back in the box', st.box === Q, st.box);
        S.plan = streamed([['text', { text: 'About 412 tons.' }]]);
        await p.click('#mathis-log button.mathis-retry');
        await idle(p);
        await p.waitForTimeout(150);
        st = await p.evaluate(() => ({
          box: document.getElementById('mathis-input').value,
          errs: document.querySelectorAll('#mathis-log .mathis-msg.err').length,
          retry: document.querySelectorAll('#mathis-log button.mathis-retry').length,
          mine: Array.from(document.querySelectorAll('#mathis-log .mathis-msg.me')).map(e => e.textContent),
          text: document.getElementById('mathis-log').textContent,
        }));
        ok(tag + ': Try again asks it again, in place of the failed one: the answer, the question once, no error left',
          /About 412 tons\./.test(st.text) && st.mine.length === 1 && st.mine[0] === Q && st.errs === 0 && st.retry === 0, st);
        ok(tag + ':   asked with the same words, and the box is empty', S.posts[S.posts.length - 1].body.message === Q && st.box === '', { box: st.box, last: S.posts[S.posts.length - 1].body.message });
        ok(tag + ':   no error on the page', p.errors.length === 0, p.errors);
        await close(p);
      }

      const p = await open('module');
      // A refusal: the question comes back, with no "Try again" (asking again would not help).
      await typeAndSend(p, 'What is the pay rate for Test Foreman One?', { status: 403, error: 'That is not shown at your level.' });
      let st = await p.evaluate(() => ({ box: document.getElementById('mathis-input').value, retry: document.querySelectorAll('#mathis-log button.mathis-retry').length,
        errs: Array.from(document.querySelectorAll('#mathis-log .mathis-msg.err')).map(e => e.textContent) }));
      ok('a refusal: said in its own words, the question back in the box, no "Try again"',
        st.errs.length === 1 && /not shown at your level/.test(st.errs[0]) && st.box === 'What is the pay rate for Test Foreman One?' && st.retry === 0, st);
      await p.fill('#mathis-input', '');

      // A busy server, with words typed while waiting: never overwritten.
      const Q1 = 'Which job has the most tons?';
      S.plan = { delay: 900, status: 503, error: 'Mathis is busy just now.' };
      await p.fill('#mathis-input', Q1);
      await p.click('#mathis-send');
      await p.waitForTimeout(200);
      await p.fill('#mathis-input', 'Sample draft question');
      await idle(p);
      await p.waitForTimeout(150);
      st = await p.evaluate(() => ({ box: document.getElementById('mathis-input').value, retry: document.querySelectorAll('#mathis-log button.mathis-retry').length }));
      ok('a busy server: "Try again" offered, and the words typed while waiting are left as they are', st.retry === 1 && st.box === 'Sample draft question', st);
      S.plan = streamed([['text', { text: 'Sample Field Job A, with 412.' }]]);
      await p.click('#mathis-log button.mathis-retry');
      await idle(p);
      await p.waitForTimeout(150);
      st = await p.evaluate(() => ({ box: document.getElementById('mathis-input').value, text: document.getElementById('mathis-log').textContent }));
      ok('  Try again asks the question that failed, and the typed words stay in the box',
        S.posts[S.posts.length - 1].body.message === Q1 && /Sample Field Job A, with 412\./.test(st.text) && st.box === 'Sample draft question', { box: st.box, last: S.posts[S.posts.length - 1].body.message });

      // A stream cut early after words were shown: said, with "Try again"; the words stay.
      await p.fill('#mathis-input', '');
      await typeAndSend(p, 'And Sample Field Job B?', { frames: [['text', { text: 'Sample Field Job B has' }]] });
      st = await p.evaluate(() => ({ retry: document.querySelectorAll('#mathis-log button.mathis-retry').length, text: document.getElementById('mathis-log').textContent,
        box: document.getElementById('mathis-input').value }));
      ok('a stream cut early: "The connection ended early", with "Try again", and the box holds the question',
        /The connection ended early/.test(st.text) && st.retry === 1 && st.box === 'And Sample Field Job B?' && S.posts.length >= 1, st);

      // Cut after the server named the chat it is answering in (its 'turn'
      // frame): it carries on and stores the answer, so it is not asked again.
      await p.fill('#mathis-input', '');
      const Q2 = 'And Sample Field Job C?';
      const before = S.posts.length;
      const errsBefore = await p.evaluate(() => document.querySelectorAll('#mathis-log .mathis-msg.err').length);
      await typeAndSend(p, Q2, { frames: [['turn', { threadId: 7, after: 40 }], ['text', { text: 'Sample Field Job C has' }]] });
      const lastErr = () => p.evaluate(() => {
        const e = Array.from(document.querySelectorAll('#mathis-log .mathis-msg.err')).pop();
        return { line: e ? e.firstChild.nodeValue : null, btns: e ? Array.from(e.querySelectorAll('button')).map(b => b.textContent) : [],
          errs: document.querySelectorAll('#mathis-log .mathis-msg.err').length,
          box: document.getElementById('mathis-input').value, chat: window.Mathis.threadId() };
      });
      st = await lastErr();
      ok('a stream cut after the server named its chat: "ended early", with "Get the answer"; asked once, the chat kept, the box left empty',
        /The connection ended early/.test(st.line) && JSON.stringify(st.btns) === '["Get the answer"]' && S.posts.length === before + 1 && st.chat === 7 && st.box === '', st);
      S.thread = id => ({ body: { thread: { id, division: 'all' }, messages: [
        { role: 'user', content: 'Sample earlier question', createdAt: '2027-01-01T10:00:00Z', id: 39, turnNo: 1 },
        { role: 'assistant', content: 'Sample earlier answer.', createdAt: '2027-01-01T10:00:05Z', id: 40, turnNo: 1 }] } });
      await p.click('#mathis-log .mathis-msg.err >> nth=-1 >> button:text-is("Get the answer")');
      await p.waitForFunction(() => /saved yet/.test(document.getElementById('mathis-log').textContent), null, { timeout: 4000 }).catch(() => {});
      st = await lastErr();
      ok('  pressed before it is stored: says so, with "Ask again" beside it, and asks nothing again',
        /That answer isn\u2019t saved yet/.test(st.line) && st.btns.includes('Get the answer') && st.btns.includes('Ask again')
          && S.posts.length === before + 1 && S.threadAsks.includes(7), st);
      S.thread = id => ({ body: { thread: { id, division: 'all' }, messages: [
        { role: 'user', content: 'Sample earlier question', createdAt: '2027-01-01T10:00:00Z', id: 39, turnNo: 1 },
        { role: 'assistant', content: 'Sample earlier answer.', createdAt: '2027-01-01T10:00:05Z', id: 40, turnNo: 1 },
        { role: 'user', content: Q2, createdAt: '2027-01-01T10:01:00Z', id: 41, turnNo: 2 },
        { role: 'assistant', content: 'Sample Field Job C has 38 loads.', createdAt: '2027-01-01T10:01:05Z', id: 42, turnNo: 2 }] } });
      await p.click('#mathis-log .mathis-msg.err >> nth=-1 >> button:text-is("Get the answer")');
      await p.waitForFunction(() => /has 38 loads/.test(document.getElementById('mathis-log').textContent), null, { timeout: 4000 }).catch(() => {});
      await p.waitForTimeout(150);
      st = await p.evaluate(() => {
        const its = Array.from(document.querySelectorAll('#mathis-log .mathis-msg.it:not(.mathis-note):not(.mathis-row)')).filter(e => /Sample Field Job C/.test(e.textContent));
        return { last: its.length ? its[its.length - 1].textContent : null, cut: /Sample Field Job C has$/.test(its.map(e => e.textContent).join('|')),
          errs: document.querySelectorAll('#mathis-log .mathis-msg.err').length, box: document.getElementById('mathis-input').value };
      });
      const row = await rowState(p);
      ok('  pressed once it is stored: the stored answer in place of what arrived, the line gone, nothing asked again',
        st.last === 'Sample Field Job C has 38 loads.' && !st.cut && st.errs === errsBefore && S.posts.length === before + 1, st);
      ok('  and its quiet row carries the stored answer\'s id', row && row.answerId === '42' && row.questionId === '41', row);
      ok('no error on the page', p.errors.length === 0, p.errors);
      await close(p);
      S.thread = null;

      // A chip goes back with the question.
      S.lib = true;
      const c = await open('module');
      await c.waitForFunction(() => { const b = document.getElementById('mathis-clip'); return b && !b.hidden; }, null, { timeout: 5000 }).catch(() => {});
      await c.evaluate(() => {
        const input = document.getElementById('mathis-input');
        input.focus();
        const dt = new DataTransfer();
        dt.setData('text/plain', 'Sample spec line for Sample Field Job A. '.repeat(320));
        input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      await c.click('#mathis-panel .mathis-long button:text-is("Attach it as a text file")').catch(() => {});
      await c.waitForFunction(() => document.querySelectorAll('#mathis-attach .mathis-chip').length === 1, null, { timeout: 8000 }).catch(() => {});
      await typeAndSend(c, 'Summarize the attached spec', { abort: true });
      const chips = await c.evaluate(() => ({ chips: document.querySelectorAll('#mathis-attach .mathis-chip').length, box: document.getElementById('mathis-input').value }));
      ok('a failed question with a file: the question and its chip are both back', chips.chips === 1 && chips.box === 'Summarize the attached spec', chips);
      S.plan = streamed([['text', { text: 'The spec asks for two lifts.' }]]);
      await c.click('#mathis-log button.mathis-retry');
      await idle(c);
      ok('  and Try again sends the file with it', (S.posts[S.posts.length - 1].body.attachments || []).join() === '501', S.posts[S.posts.length - 1].body);
      ok('no error on the page', c.errors.length === 0, c.errors);
      await close(c);
      S.lib = false;
    });

    await section('C4 questions of up to 12,000 characters', async () => {
      S.lib = true;
      const p = await open('module');
      const max = await p.getAttribute('#mathis-input', 'maxlength');
      ok('the box holds up to 12,000 characters', max === '12000', max);
      const long = 'Sample spec paragraph for Sample Field Job A. '.repeat(300).slice(0, 12000);
      await ask(p, long, streamed([['text', { text: 'Read it.' }]]));
      const sent = (S.posts[0] || {}).body || {};
      ok('a 12,000-character question goes whole', typeof sent.message === 'string' && sent.message.length === 12000 && sent.message === long, sent.message && sent.message.length);

      await p.fill('#mathis-input', 'x'.repeat(11999));
      await p.focus('#mathis-input');
      await p.keyboard.press('End');
      await p.keyboard.type('ab');
      let st = await p.evaluate(() => ({ n: document.getElementById('mathis-input').value.length,
        line: (document.querySelector('#mathis-panel .mathis-long') || {}).textContent || '' }));
      ok('typing stops at 12,000, and the line says so', st.n === 12000 && /A question can be up to 12,000 characters/.test(st.line), st);
      await p.keyboard.press('Backspace');
      st = await p.evaluate(() => ({ line: Boolean(document.querySelector('#mathis-panel .mathis-long')) }));
      ok('  below it, the line goes', !st.line, st);
      await p.fill('#mathis-input', 'Here it is: ');

      await p.waitForFunction(() => { const b = document.getElementById('mathis-clip'); return b && !b.hidden; }, null, { timeout: 5000 }).catch(() => {});
      const pasted = 'Sample spec line for Sample Field Job A. '.repeat(310).slice(0, 12490);
      const prevented = await p.evaluate(text => {
        const input = document.getElementById('mathis-input');
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        const e = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        input.dispatchEvent(e);
        return e.defaultPrevented;
      }, pasted);
      st = await p.evaluate(() => {
        const l = document.querySelector('#mathis-panel .mathis-long');
        return { box: document.getElementById('mathis-input').value, line: l ? l.textContent : '',
          go: l ? Array.from(l.querySelectorAll('button')).map(b => b.textContent) : [], shown: Boolean(l && l.getClientRects().length) };
      });
      ok('a paste past the limit is not put in the box (nothing cut off)', prevented && st.box === 'Here it is: ', { prevented, box: st.box.slice(0, 40) });
      ok('  the line says how long it would be, and the limit',
        st.shown && /That would make the question 12,502 characters long\. A question can be up to 12,000 characters, so it was not put in the box\./.test(st.line), st.line);
      ok('  and offers to attach it as a text file', st.go.includes('Attach it as a text file'), st.go);
      await p.click('#mathis-panel .mathis-long button:text-is("Attach it as a text file")');
      await p.waitForFunction(() => document.querySelectorAll('#mathis-attach .mathis-chip').length === 1, null, { timeout: 8000 }).catch(() => {});
      const start = (S.libCalls.find(c => c.body && c.body.action === 'start') || {}).body || {};
      const put = S.libCalls.find(c => c.method === 'PUT') || {};
      const bytes = put.body && put.body.data ? Buffer.from(put.body.data, 'base64').toString('utf8') : '';
      ok('it goes through the paperclip\'s own upload, private, as "Pasted text <date> <time>.txt"',
        /^Pasted text \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.txt$/.test(start.filename || '') && start.contentType === 'text/plain' && start.visibility === 'private' && start.sizeBytes === 12490, start);
      ok('  every character of it', bytes === pasted, bytes.length);
      const chip = await p.evaluate(() => ({ chips: Array.from(document.querySelectorAll('#mathis-attach .mathis-chip')).map(c => c.textContent), line: Boolean(document.querySelector('#mathis-panel .mathis-long')), box: document.getElementById('mathis-input').value }));
      ok('  attached as a chip, the line gone, the box as it was', chip.chips.length === 1 && /Pasted text/.test(chip.chips[0]) && !chip.line && chip.box === 'Here it is: ', chip);
      await typeAndSend(p, 'Summarize the attached spec', streamed([['text', { text: 'Two lifts of base.' }]]));
      ok('  and it goes with the next question', (S.posts[S.posts.length - 1].body.attachments || []).join() === '501', S.posts[S.posts.length - 1].body);
      ok('no error on the page', p.errors.length === 0, p.errors);
      await close(p);
      S.lib = false;

      // Without the paperclip (the library is not this login's): said, with no offer.
      const q = await open('division');
      await q.evaluate(text => {
        const input = document.getElementById('mathis-input');
        input.focus();
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, 'y'.repeat(13000));
      const l = await q.evaluate(() => { const e = document.querySelector('#mathis-panel .mathis-long'); return e ? { t: e.textContent, b: Array.from(e.querySelectorAll('button')).map(b => b.textContent) } : null; });
      ok('with no paperclip: the line says to shorten or split it, with no attach button',
        l && /13,000 characters/.test(l.t) && /shorten it, or split it into two questions/.test(l.t) && !l.b.includes('Attach it as a text file'), l);
      ok('no error on the page', q.errors.length === 0, q.errors);
      await close(q);
    });

    await section('C5 the small window: New chat and the earlier words', async () => {
      const MSGS = [
        { role: 'user', content: 'How many tons on Sample Field Job A?', createdAt: '2026-12-31T10:00:00Z', id: 301, turnNo: 1 },
        { role: 'assistant', content: 'About 412 tons.', createdAt: '2026-12-31T10:00:05Z', id: 302, turnNo: 1 },
        { role: 'user', content: 'And Sample Field Job B?', createdAt: '2026-12-31T10:01:00Z', id: 303, turnNo: 2 },
        { role: 'assistant', content: 'About 96 tons.', createdAt: '2026-12-31T10:01:05Z', id: 304, turnNo: 2 },
      ];
      S.thread = id => (id === 7 ? { body: { thread: { id: 7, division: 'paving' }, messages: MSGS, olderNotShown: false } } : null);
      const p = await open('division', { session: { fct_mathis_thread_paving: '7' } });
      await p.waitForFunction(() => /About 96 tons/.test(document.getElementById('mathis-log').textContent), null, { timeout: 5000 }).catch(() => {});
      let st = await p.evaluate(() => ({
        text: document.getElementById('mathis-log').textContent,
        rows: Array.from(document.querySelectorAll('#mathis-log .mathis-row')).map(r => [r.getAttribute('data-answer-id'), r.getAttribute('data-question-id'), r.getAttribute('data-turn-no')]),
        msgIds: Array.from(document.querySelectorAll('#mathis-log [data-message-id]')).map(e => e.getAttribute('data-message-id')),
        hi: /^Ask me about paving/.test(document.getElementById('mathis-log').textContent),
      }));
      ok('opened again in the same division: the conversation\'s earlier words, under the greeting',
        S.threadAsks.join() === '7' && st.hi && /How many tons on Sample Field Job A\?/.test(st.text) && /About 96 tons\./.test(st.text)
          && st.text.indexOf('About 412') < st.text.indexOf('About 96') && !/Picking up where we left off|Opening this chat/.test(st.text), st.text.slice(0, 300));
      ok('  each answer with its row, carrying its id, its question\'s and its turn',
        JSON.stringify(st.rows) === JSON.stringify([['302', '301', '1'], ['304', '303', '2']]), st.rows);
      ok('  and each message its id', st.msgIds.join() === '301,302,303,304', st.msgIds);
      ok('  with the note that the data of earlier answers is not kept', /Data from earlier answers isn\u2019t kept/.test(st.text));
      const newBtn = await p.evaluate(() => { const b = document.querySelector('#mathis-panel .mathis-new'); return b ? { t: b.textContent, vis: b.getClientRects().length > 0 } : null; });
      ok('New chat sits in the window\'s header', newBtn && newBtn.t === 'New chat' && newBtn.vis, newBtn);
      // Asked in this conversation: it goes on in thread 7.
      await ask(p, 'And Sample Field Job C?', streamed([['text', { text: 'About 40 tons.' }]]));
      ok('  a question now goes on in the same conversation', S.posts[S.posts.length - 1].body.threadId === 7, S.posts[S.posts.length - 1].body);
      // Not while an answer is arriving.
      S.plan = { delay: 700, frames: [['text', { text: 'Working.' }], ['done', DONE()]] };
      await p.evaluate(() => window.Mathis.ask('One more'));
      await p.waitForTimeout(150);
      const busyBtn = await p.evaluate(() => document.querySelector('#mathis-panel .mathis-new').disabled);
      await idle(p);
      const freeBtn = await p.evaluate(() => document.querySelector('#mathis-panel .mathis-new').disabled);
      ok('  New chat waits while an answer is arriving', busyBtn === true && freeBtn === false, { busyBtn, freeBtn });
      await p.click('#mathis-panel .mathis-new');
      st = await p.evaluate(() => ({ text: document.getElementById('mathis-log').textContent, kept: sessionStorage.getItem('fct_mathis_thread_paving'),
        focus: document.activeElement && document.activeElement.id }));
      ok('New chat: a new conversation, the greeting alone, the old one let go of',
        /^Ask me about paving/.test(st.text) && !/About 412|About 96/.test(st.text) && !st.kept && st.focus === 'mathis-input', st);
      await ask(p, 'A new question', streamed([['text', { text: 'A new answer.' }]], { threadId: 8 }));
      ok('  and the next question starts it (no conversation id sent)', S.posts[S.posts.length - 1].body.threadId == null, S.posts[S.posts.length - 1].body);
      ok('no error on the page', p.errors.length === 0, p.errors);
      await close(p);

      // Another division's conversation, or one that cannot be read: still in mind, as before.
      S.thread = id => ({ body: { thread: { id, division: 'turf' }, messages: MSGS } });
      let q = await open('division', { session: { fct_mathis_thread_paving: '7' } });
      await q.waitForTimeout(500);
      let t = await logText(q);
      ok('a conversation of another division: its words are not shown; it says the earlier questions are in mind',
        /Picking up where we left off/.test(t) && !/About 412/.test(t), t.slice(0, 200));
      await close(q);
      S.thread = () => ({ status: 503, body: { error: 'Could not read it just now.' } });
      q = await open('division', { session: { fct_mathis_thread_paving: '7' } });
      await q.waitForTimeout(500);
      t = await logText(q);
      const kept = await q.evaluate(() => sessionStorage.getItem('fct_mathis_thread_paving'));
      ok('one that cannot be read just now: said it is in mind, and kept', /Picking up where we left off/.test(t) && kept === '7', { t: t.slice(0, 200), kept });
      await close(q);
      S.thread = () => null;
      q = await open('division', { session: { fct_mathis_thread_paving: '7' } });
      await q.waitForTimeout(500);
      t = await logText(q);
      const gone = await q.evaluate(() => sessionStorage.getItem('fct_mathis_thread_paving'));
      ok('one deleted elsewhere (404): let go of, a new one starts, nothing said about it', !gone && !/Picking up|Opening this chat/.test(t) && /^Ask me about paving/.test(t), { t: t.slice(0, 200), gone });
      ok('no error on the pages', q.errors.length === 0, q.errors);
      await close(q);
    });

    await section('C6 a reopened answer on the Mathis page', async () => {
      const MSGS = [
        { role: 'user', content: 'How many tons on Sample Field Job A?\n[Attached: Sample haul sheet]', createdAt: '2026-12-30T10:00:00Z', id: 401, turnNo: 1 },
        { role: 'assistant', content: 'About 412 tons.', createdAt: '2026-12-30T10:00:05Z', id: 402, turnNo: 1 },
        { role: 'user', content: 'What did the crew earn?', createdAt: '2026-12-30T10:01:00Z', id: 403, turnNo: 2 },
        { role: 'assistant', content: 'This answer used information you can no longer open.', createdAt: '2026-12-30T10:01:05Z', withheld: true, id: 404, turnNo: 2 },
      ];
      S.threads = [{ id: 7, title: 'How many tons on Sample Field Job A?', updatedAt: '2026-12-30T10:01:05Z', questions: 2, pinned: false }];
      S.thread = id => (id === 7 ? { body: { thread: { id: 7, division: 'all', createdAt: '2026-12-30T10:00:00Z', updatedAt: '2026-12-30T10:01:05Z' }, messages: MSGS, olderNotShown: false, turns: 2 } } : null);
      const p = await open('module');
      await p.waitForSelector('li[data-id="7"] button.t-open', { timeout: 5000 });
      await p.evaluate(() => document.querySelector('li[data-id="7"] button.t-open').click());
      await p.waitForFunction(() => /About 412 tons/.test(document.getElementById('mathis-log').textContent), null, { timeout: 5000 });
      const st = await p.evaluate(() => ({
        rows: Array.from(document.querySelectorAll('#mathis-log .mathis-row')).map(r => ({ id: r.getAttribute('data-answer-id'), q: r.getAttribute('data-question-id'),
          labels: Array.from(r.querySelectorAll('.mathis-quiet > button')).filter(b => !b.hidden).map(b => b.getAttribute('aria-label')),
          items: Array.from(r.querySelectorAll('.mathis-more-item')).map(b => b.textContent) })),
      }));
      ok('a reopened answer has its quiet row: Copy, the thumbs, More', st.rows.length === 1 && st.rows[0].labels.join() === 'Copy,Good answer,Wrong or unhelpful,More', st.rows);
      ok('  carrying its id and its question\'s', st.rows[0] && st.rows[0].id === '402' && st.rows[0].q === '401', st.rows);
      ok('  a withheld answer has none (only the one row above)', st.rows.length === 1, st.rows.length);
      ok('  More holds "Ask again for today\u2019s figures"', st.rows[0] && st.rows[0].items.join() === 'Ask again for today\u2019s figures', st.rows[0] && st.rows[0].items);

      await p.click(lastRow + ' >> button[aria-label="Copy"]');
      await p.waitForTimeout(100);
      ok('Copy copies the reopened answer\'s words', (await p.evaluate(() => window.__clip.slice())).join() === 'About 412 tons.');

      await p.click(lastRow + ' >> button[aria-label="Wrong or unhelpful"]');
      await p.click('#mathis-log .mathis-why button.mathis-why-r:text-is("Wrong job or record")');
      await p.click('#mathis-log .mathis-why button.mathis-why-b.send');
      await p.waitForTimeout(300);
      const fb = S.feedback[0] || {};
      ok('its thumbs send its words, its conversation and its id',
        fb.verdict === 'down' && fb.note === 'What went wrong: Wrong job or record.' && fb.answered === 'About 412 tons.'
          && /^How many tons on Sample Field Job A\?/.test(fb.asked || '') && fb.threadId === 7 && fb.messageId === 402, fb);

      await p.fill('#mathis-input', 'Sample draft');
      await p.click(lastRow + ' >> button[aria-label="More"]');
      S.plan = streamed([['text', { text: 'About 415 tons today.' }]]);
      await p.click('#mathis-log .mathis-more-menu:not([hidden]) button:text-is("Ask again for today\u2019s figures")');
      await idle(p);
      await p.waitForTimeout(150);
      const last = (S.posts[S.posts.length - 1] || {}).body || {};
      const box = await p.inputValue('#mathis-input');
      ok('"Ask again for today\u2019s figures" asks its question again, in this conversation, without the attached lines',
        last.message === 'How many tons on Sample Field Job A?' && last.threadId === 7 && !last.attachments, last);
      ok('  the answer comes at the foot, and the words in the box stay', /About 415 tons today\./.test(await logText(p)) && box === 'Sample draft', box);
      ok('no error on the page', p.errors.length === 0, p.errors);
      await close(p);
      S.threads = [];
    });

    await section('C7 a 390 x 844 phone', async () => {
      S.lib = true;
      const p = await open('module', { phone: true });
      await ask(p, 'list the jobs and their tons', streamed([['figures', jobsQ()], ['text', { text: 'Two jobs; the table lists them.' }]], { questionId: 1, answerId: 2 }));
      const r = await rowState(p);
      const coarse = await p.evaluate(() => matchMedia('(pointer: coarse)').matches);
      ok('the row\'s icons are at least 40 px to tap', coarse && r.sizes.length === 4 && r.sizes.every(([w, h]) => w >= 40 && h >= 40), { coarse, sizes: r.sizes });
      ok('  and the row fits the screen', r.left >= 0 && r.right <= 390, r);
      await p.tap(lastRow + ' >> button[aria-label="Wrong or unhelpful"]');
      const why = await p.evaluate(() => { const b = document.querySelector('#mathis-log .mathis-why'); const x = b.getBoundingClientRect();
        return { left: x.left, right: x.right, over: document.documentElement.scrollWidth, reasons: Array.from(b.querySelectorAll('.mathis-why-r')).map(e => Math.round(e.getBoundingClientRect().height)) }; });
      ok('"What went wrong?" fits the screen, its reasons tall enough to tap', why.left >= 0 && why.right <= 390 && why.over <= 390 && why.reasons.every(h => h >= 36), why);
      await p.tap('#mathis-log .mathis-why button:text-is("Cancel")');
      await typeAndSend(p, 'How many tons today?', { abort: true });
      const retry = await p.evaluate(() => { const b = document.querySelector('#mathis-log button.mathis-retry'); if (!b) return null; const x = b.getBoundingClientRect();
        return { h: Math.round(x.height), right: x.right, box: document.getElementById('mathis-input').value }; });
      ok('Try again is in view, tall enough to tap, the question back in the box', retry && retry.h >= 36 && retry.right <= 390 && retry.box === 'How many tons today?', retry);
      await p.fill('#mathis-input', '');
      await p.waitForFunction(() => { const b = document.getElementById('mathis-clip'); return b && !b.hidden; }, null, { timeout: 5000 }).catch(() => {});
      await p.evaluate(text => {
        const input = document.getElementById('mathis-input');
        input.focus();
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, 'z'.repeat(12500));
      const long = await p.evaluate(() => { const l = document.querySelector('#mathis-panel .mathis-long'); if (!l) return null; const x = l.getBoundingClientRect();
        return { left: x.left, right: x.right, top: x.top, bottom: x.bottom, over: document.documentElement.scrollWidth,
          btn: Array.from(l.querySelectorAll('button')).map(b => Math.round(b.getBoundingClientRect().height)) }; });
      ok('the long-paste line is in view and fits the screen', long && long.left >= 0 && long.right <= 390 && long.top >= 0 && long.bottom <= 844 && long.over <= 390, long);
      ok('  its buttons tall enough to tap', long && long.btn.length === 2 && long.btn.every(h => h >= 36), long && long.btn);
      ok('no error on the page', p.errors.length === 0, p.errors);
      await close(p);
      S.lib = false;

      const w = await open('division', { phone: true });
      const head = await w.evaluate(() => { const b = document.querySelector('#mathis-panel .mathis-new'); if (!b) return null; const x = b.getBoundingClientRect(); return { right: x.right, h: Math.round(x.height), vis: x.width > 0 }; });
      ok('the small window on a phone: New chat in its header, in view, big enough to tap', head && head.vis && head.right <= 390 && head.h >= 24, head);
      const bar = await w.evaluate(() => {
        const h = document.querySelector('#mathis-panel .mathis-head');
        const btns = Array.from(h.querySelectorAll('.mathis-new, .mathis-full, .mathis-brief-btn')).filter(b => b.getClientRects().length);
        const lineOf = b => parseFloat(getComputedStyle(b).lineHeight) || parseFloat(getComputedStyle(b).fontSize) * 1.3;
        const x = h.querySelector('.mathis-x').getBoundingClientRect();
        return { names: btns.map(b => b.textContent.trim()),
          oneLine: btns.map(b => { const r = b.getBoundingClientRect(); const cs = getComputedStyle(b);
            return r.height - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - parseFloat(cs.borderTopWidth) - parseFloat(cs.borderBottomWidth) <= lineOf(b) * 1.5; }),
          right: Math.max(...btns.map(b => b.getBoundingClientRect().right), x.right), xw: Math.round(x.width), xh: Math.round(x.height) };
      });
      ok('  each header button on one line ("New chat", "full page"), all in view', bar.names.length >= 2 && bar.oneLine.every(Boolean) && bar.right <= 390, bar);
      ok('  and the close button a 40 px target', bar.xw >= 40 && bar.xh >= 40, bar);
      await close(w);
    });

    await section('C8 the widget from before (m39) and the new server\'s additions', async () => {
      if (!OLD_WIDGET || !/renderOnDemand/.test(OLD_WIDGET)) { ok('the m39 widget (' + BEFORE + ':mathis.js) could be read from git', false); return; }
      S.widget = 'old';
      const MSGS = [
        { role: 'user', content: 'How many tons on Sample Field Job A?', createdAt: '2026-12-31T10:00:00Z', id: 301, turnNo: 1 },
        { role: 'assistant', content: 'About 412 tons.', createdAt: '2026-12-31T10:00:05Z', id: 302, turnNo: 1 },
      ];
      S.thread = id => ({ body: { thread: { id, division: 'paving' }, messages: MSGS } });
      for (const where of ['module', 'division']) {
        const p = await open(where);
        await ask(p, 'which job has the biggest contract', streamed([['text', { text: ANSWER }]], { questionId: 9001, answerId: 9002 }));
        const t = await logText(p);
        ok('[' + where + '] a done frame with questionId and answerId: the answer as ever, its old buttons', t.includes(ANSWER) && /good answer/.test(t), t.slice(-200));
        if (where === 'module') {
          const drawn = await p.evaluate(m => window.Mathis.openThread(7, m), MSGS);
          const t2 = await logText(p);
          ok('[module]   a conversation whose messages carry id and turnNo opens as ever', drawn === true && /About 412 tons\./.test(t2), t2.slice(0, 200));
        }
        ok('[' + where + ']   no error on the page', p.errors.length === 0, p.errors);
        await close(p);
      }
      S.widget = 'new';
    });
  } finally {
    await browser.close();
    server.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
