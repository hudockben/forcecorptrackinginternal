#!/usr/bin/env node
'use strict';
/**
 * The Mathis page's neuron map (mathis-neurons.js), in a real browser,
 * mounted by the page itself (mathis.html) over the real widget (mathis.js).
 *
 * Run: node scripts/test-mathis-neurons-page.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *
 * What it holds the page to:
 *   - one neuron per division THIS LOGIN HOLDS, from the catalogue, and no
 *     other division named anywhere on the page; a field-only login gets no
 *     division neurons, no Documents and no scope row, and asks for neither
 *     the library nor the figures;
 *   - a click on a division narrows the next question: a chip by the prompt,
 *     and `focus` in the POST body; a fourth is refused with a sentence;
 *     "New" keeps the focus; a chip's × and Everything clear it; a division
 *     no dataset can narrow (Executive) is not a toggle;
 *   - the figures: a figure the server did not give is not drawn, a failed
 *     read (503) says "Figures could not be read" and never shows a 0, and
 *     an older server with no figures shows none and promises none;
 *   - degrading: without mathis-neurons.js the page is exactly as before;
 *     an older cached widget (no setFocus) still works, with the map and no
 *     choosing; an older server (no `narrows`) gets no chips either;
 *   - a catalogue that could not be read says so, and is read again when the
 *     page is shown again; hidden tabs read no figures; figures are read
 *     again every five minutes;
 *   - reduced motion is one still frame; the keyboard reaches the map, moves
 *     with the arrows, toggles with Enter and dismisses with Escape; typing
 *     stays responsive; no page or console errors;
 *   - found by the verifier (section 8): resizing leaves no old picture in
 *     the page; closing the sheet after a choice gives the focus back to
 *     Change; a login with nothing to pick gets no row offering a choice; a
 *     slow map file never holds the console back; a half-written question
 *     is never replaced by a figure's; the row by the prompt is not printed;
 *     no endless CSS animation runs (the loop sets the drift and breathing);
 *   - the core drawn as a brain (section 9; the owner: "where the everything
 *     neuron on, make that a brain"), read from the page's own pixels: on
 *     home at 2x and 1x and on the ring (a phone at 2x, 700 px), a filled
 *     outline far wider than a cell, folds inside it in both halves, crisp
 *     at 2x, in the map's greens only, no wire under its name; a click or a
 *     hover on it well off its middle is Everything, Enter on it clears the
 *     focus; still in reduced motion; in a conversation the core is still
 *     the Mathis mark's dot; while an answer comes its flare covers the
 *     whole brain, then rests with nothing endless running; on a short
 *     phone's faded backdrop (and one on its side) the brain sits clear of
 *     the greeting's heading.
 *
 * Harness: a stub server (exported as startStub for the preview pictures and
 * the frame-cost script) serving the repository's own page, widget and map,
 * and answering the Mathis endpoints with invented, round figures. Nothing
 * here is DataWatch data.
 */
const path = require('path');
const http = require('http');
const fs   = require('fs');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
// MATHIS_SRC=<folder> serves the page, the widget and the map from another
// folder: how each REGRESSION check below was seen to fail on the files as
// they were before its fix.
const SRC = process.env.MATHIS_SRC ? path.resolve(process.env.MATHIS_SRC) : ROOT;
const src = f => fs.readFileSync(path.join(SRC, f));

// ── Stand-in data ───────────────────────────────────────────────────────────
// The catalogue's own words per level (api/ai/mathis-module.js TIER_WORDS).
const MEANS = {
  full: 'everything, including job cost and profit, pay rates and labor cost',
  basic: 'the division\'s figures and production — no pay rates or labor cost',
  sales: 'job names and details — no contract values, job cost or profit',
};
const DIVS = {
  turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio', quarry: 'Quarry',
  dust: 'Dust Control', trucking: 'Trucking', intercompany: 'Intercompany', payroll: 'Payroll', scheduler: 'Scheduler',
  executive: 'Executive', fuel_admin: 'Fuel Administration', purchase_orders: 'Purchase Orders',
};
// In no dataset's divisions list (design 8.2): a focus there narrows nothing.
const NO_NARROW = ['executive', 'payroll', 'scheduler', 'fuel_admin'];
const PROFILES = {
  admin: { turf: 'full', paving: 'basic', kiewit: 'basic', mansio: 'sales', quarry: 'basic', trucking: 'basic', executive: 'basic', purchase_orders: 'sales' },
  sales: { kiewit: 'sales', mansio: 'sales' },
  field: null,
  // Divisions no focus narrows (design 8.2): nothing on the map to pick
  // unless the library is there.
  payonly: { payroll: 'full', scheduler: 'basic' },
  execonly: { executive: 'full' },
};
const JOB = {
  turf:   { jobs: 10, over: 3, budget: 60, behind: 2, missing: [2, 10], pos: 30 },
  paving: { jobs: 8, over: 1, budget: 50, behind: 1, missing: [1, 8], pos: 10 },
  kiewit: { jobs: 4, over: 0, budget: 70, behind: 0, missing: [0, 4], pos: 10 },
  mansio: { jobs: 2, over: 0, budget: 30, behind: 0, missing: [0, 2], pos: 5 },
};
/* Figures per level, the owner's permission rule: level 1/2 in a job
 * division gets no cost, budget, profit or variance; sales gets job counts
 * and PO counts; Executive is its level only. */
function figuresFor(key, level) {
  const F = (k, label, short, value, extra) => Object.assign({ key: k, label, short, value }, extra || {});
  const name = DIVS[key], J = JOB[key];
  if (J) {
    if (level === 'full') return [
      F('overBudget', 'Jobs trending over budget', 'over budget', J.over, { prev: J.over + 1, ask: `Which ${name} jobs are trending over budget?` }),
      F('costVsBudget', 'Cost to date vs budget', 'of budget', J.budget, { unit: '%' }),
      F('behindBid', 'Jobs behind bid production', 'behind bid', J.behind),
      F('dailiesMissing', 'Dailies missing today', 'dailies missing', J.missing[0], { of: J.missing[1] }),
    ];
    if (level === 'basic') return [
      F('activeJobs', 'Active jobs', 'active jobs', J.jobs, { ask: `List the active ${name} jobs.` }),
      F('behindBid', 'Jobs behind bid production', 'behind bid', J.behind),
      F('dailiesMissing', 'Dailies missing today', 'dailies missing', J.missing[0], { of: J.missing[1] }),
    ];
    return [
      F('activeJobs', 'Active jobs', 'active jobs', J.jobs),
      F('posAwaiting', 'POs awaiting delivery', 'POs awaiting', J.pos),
    ];
  }
  return ({
    quarry: [F('loadsWeek', 'Loads sold this week', 'loads this week', 300, { prev: 250 })],
    trucking: [F('haulsWeek', 'Hauls this week', 'hauls this week', 100)],
    purchase_orders: [F('posAwaiting', 'POs awaiting delivery', 'POs awaiting', 50)],
    executive: [],
  })[key] || [];
}
const MIN = 60 * 1000;
const ago = ms => new Date(Date.now() - ms).toISOString();
const THREADS = [
  { id: 41, title: 'Which jobs are projected to finish over budget?', questions: 3, updatedAt: ago(25 * MIN) },
  { id: 40, title: 'Hours by job this week', questions: 2, updatedAt: ago(190 * MIN) },
  { id: 38, title: '<img src=x onerror="window.__pwned=1"> crew sizes', questions: 4, updatedAt: ago(1600 * MIN) },
];
const DOCS = [
  { id: 9, title: 'Sample — Equipment rental terms', status: 'ready', kind: 'pdf', sizeBytes: 20000, mine: true, visibility: 'private', createdAt: ago(50 * MIN) },
  { id: 8, title: '<b>Sample</b> — Safety manual', status: 'ready', kind: 'pdf', sizeBytes: 90000, mine: true, visibility: 'private', createdAt: ago(1500 * MIN) },
  { id: 4, title: 'Sample — Still being read', status: 'processing', kind: 'pdf', sizeBytes: 1000, mine: true, visibility: 'private', createdAt: ago(5 * MIN) },
];

// ── The stub server ─────────────────────────────────────────────────────────
// Old copies, for the checks that hold the page to what it was before: the
// page and widget as committed at 1108e4c (widget m3, no setFocus). A shallow
// clone may not have that commit; the older widget is then made from today's
// by taking its focus API away, and the "exactly as before" picture is skipped.
function gitShow(spec) {
  try { return execFileSync('git', ['show', spec], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return null; }
}
const BEFORE_SHA = '1108e4c';
function olderWidget() {
  const real = gitShow(BEFORE_SHA + ':mathis.js');
  if (real && !/setFocus/.test(real)) return { src: real, real: true };
  // Today's widget with no focus API: no setFocus/getFocus and no hooks, as m3.
  const cur = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  const src = cur
    .replace(/      onFocus: null,\n      onAsk: null,\n      onFigures: null,\n      onOpenScope: null,\n/, () => '')
    .replace('      setFocus: function (f) {', () => '      _noSetFocus: function (f) {')
    .replace('      getFocus: function () { return focusCopy(); },', () => '');
  return { src, real: false };
}

function startStub() {
  const S = {
    profile: 'admin', oldServer: false, noMeans: false, fail: {}, widget: 'current', module: true,
    posts: [], hits: { pulse: 0, catalog: 0, library: 0, list: 0 }, answerMs: 300,
    neuronsDelay: 0, catalogDelay: 0,
  };
  const OLD = olderWidget();
  const BEFORE_HTML = gitShow(BEFORE_SHA + ':mathis.html');
  const BEFORE_JS = gitShow(BEFORE_SHA + ':mathis.js');
  S.olderWidgetReal = OLD.real;
  S.beforeAvailable = Boolean(BEFORE_HTML && BEFORE_JS);

  function catalog() {
    const p = PROFILES[S.profile];
    if (!p) return { fieldOnly: true, divisions: [], datasets: [] };
    return {
      fieldOnly: false,
      divisions: Object.entries(p).map(([k, level]) => Object.assign(
        S.noMeans ? { division: k, name: DIVS[k], level } : { division: k, name: DIVS[k], level, means: MEANS[level] },
        S.oldServer ? {} : { narrows: !NO_NARROW.includes(k) })),
      datasets: [{ key: 'jobs', label: 'Jobs', bestTier: 'full' }, { key: 'daily_entries', label: 'Daily entries', bestTier: 'full' },
        { key: 'purchase_orders', label: 'Purchase orders', bestTier: 'basic' }, { key: 'bid_lines', label: 'Bid lines', bestTier: 'full' },
        { key: 'timesheets', label: 'Timesheets', bestTier: 'full' }],
    };
  }
  function pulse() {
    const p = PROFILES[S.profile] || {};
    return {
      asOf: new Date().toISOString(),
      divisions: Object.entries(p).map(([k, level]) => {
        const out = { division: k, level, figures: figuresFor(k, level), unreadable: [], attention: [] };
        if (level !== 'sales' && k !== 'executive') {
          out.activity = 0.5;
          out.last = { what: 'Daily', where: 'Sample job ' + k, at: ago(20 * MIN) };
        }
        // One division shows the rule: a read that failed is named, never a 0.
        if (k === 'paving') out.unreadable = ['POs awaiting delivery'];
        if (k === 'turf' && level === 'full') out.attention = ['3 jobs trending over budget'];
        return out;
      }),
    };
  }
  const JOB_DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
  function digestFor(focus) {
    const p = PROFILES[S.profile] || {};
    const asked = (focus && Array.isArray(focus.divisions) ? focus.divisions : []).filter(k => p[k]);
    const injected = asked.filter(k => JOB_DIVS.includes(k));
    const divs = injected.length ? injected : Object.keys(p).filter(k => JOB_DIVS.includes(k));
    const rows = divs.map(k => ({ division: DIVS[k], count: JOB[k].jobs }));
    return {
      kind: 'query', dataset: 'jobs', label: 'Active jobs (stand-in figures, not DataWatch)',
      query: { group_by: ['division'], metrics: ['count'], filters: injected.length ? [{ field: 'division', op: 'in', value: injected }] : [], limit: 50 },
      divisions: divs.map(k => DIVS[k]), focus: injected.map(k => DIVS[k]), excludedDivisions: [], unreadable: [],
      columns: [{ key: 'division', label: 'Division', type: 'text' }, { key: 'count', label: 'Active jobs', type: 'number' }],
      rows, matchedRows: 24, groupCount: divs.length, totals: { count: rows.reduce((s, r) => s + r.count, 0) },
      shown: divs.length, truncated: false, loadCapped: false, limits: [],
    };
  }

  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const file = (res, body, type) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const fail = key => S.fail[key] ? (json(res, S.fail[key], { error: 'stand-in failure ' + S.fail[key] }), true) : false;
    if (u.pathname === '/api/ai/mathis-module') {
      if (req.method === 'DELETE') return json(res, 200, { ok: true });
      const sp = u.searchParams;
      if (sp.get('catalog')) {
        S.hits.catalog++;
        if (S.catalogDelay) return setTimeout(() => fail('catalog') || json(res, 200, catalog()), S.catalogDelay);
        return fail('catalog') || json(res, 200, catalog());
      }
      if (sp.get('pulse') && !S.oldServer) { S.hits.pulse++; return fail('pulse') || json(res, 200, PROFILES[S.profile] ? pulse() : { asOf: new Date().toISOString(), divisions: [] }); }
      if (sp.get('pulse')) S.hits.pulse++;      // an older server reads ?pulse as the plain list
      const id = Number(sp.get('id'));
      if (id) {
        const t = THREADS.find(x => x.id === id);
        if (!t) return json(res, 404, { error: 'Conversation not found.' });
        return json(res, 200, { thread: { id, division: 'all' }, messages: [
          { role: 'user', content: t.title }, { role: 'assistant', content: 'Stand-in answer — not read from DataWatch.' }] });
      }
      S.hits.list++;
      return fail('list') || json(res, 200, { threads: THREADS });
    }
    if (u.pathname === '/api/ai/mathis-library') {
      if (u.searchParams.get('probe')) return PROFILES[S.profile] ? json(res, 200, { library: true, limits: {} }) : json(res, 403, { error: 'No library for this login.' });
      S.hits.library++;
      if (fail('library')) return;
      if (!PROFILES[S.profile]) return json(res, 403, { error: 'Your login has no library.' });
      return json(res, 200, { documents: DOCS, targets: [{ visibility: 'private', name: 'Only me' }], limits: {} });
    }
    if (u.pathname === '/api/ai/mathis' && req.method === 'POST') {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch {}
        S.posts.push(body);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        const send = (e, d) => res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`);
        const d = digestFor(body.focus);
        send('step', { label: 'Reading ' + d.divisions.join(', ') });
        setTimeout(() => send('figures', d), S.answerMs * 0.3);
        setTimeout(() => send('text', { text: (d.focus.length ? 'Narrowed to ' + d.focus.join(', ') + '. ' : '') +
          'These are stand-in figures — invented, not read from DataWatch.' }), S.answerMs * 0.7);
        setTimeout(() => { send('done', { threadId: 42, turnsRemaining: null }); res.end(); }, S.answerMs);
      });
      return;
    }
    const p = u.pathname;
    if (p === '/before/mathis.html' && BEFORE_HTML) return file(res, BEFORE_HTML, 'text/html; charset=utf-8');
    if (p === '/before/mathis.js' && BEFORE_JS) return file(res, BEFORE_JS, 'text/javascript; charset=utf-8');
    // The same page before the map, dressed in today's style sheet (the
    // white page): its own markup and script, only the <style> swapped.
    if (p === '/before-white/mathis.html' && BEFORE_HTML) {
      const now = (src('mathis.html').toString('utf8').match(/<style>[\s\S]*?<\/style>/) || [''])[0];
      return file(res, BEFORE_HTML.replace(/<style>[\s\S]*?<\/style>/, () => now), 'text/html; charset=utf-8');
    }
    if (p === '/before-white/mathis.js' && BEFORE_JS) return file(res, BEFORE_JS, 'text/javascript; charset=utf-8');
    if (p === '/mathis.html') return file(res, src('mathis.html'), 'text/html; charset=utf-8');
    // A division page as the job pages load the widget: plain mathis.js, no
    // module slot, its own division.
    if (p === '/division.html') return file(res, '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Paving</title>' +
      '<script>const DIVISION = \'paving\';</script><script src="mathis.js" defer></script></head><body><h1>Paving</h1></body></html>',
      'text/html; charset=utf-8');
    if (p === '/mathis.js') return file(res, S.widget === 'older' ? OLD.src : src('mathis.js'), 'text/javascript; charset=utf-8');
    if (p === '/mathis-neurons.js') {
      if (!S.module) { res.writeHead(404); return res.end(); }
      // A slow connection, or a stalled request for the map alone.
      if (S.neuronsDelay) return setTimeout(() => file(res, src('mathis-neurons.js'), 'text/javascript; charset=utf-8'), S.neuronsDelay);
      return file(res, src('mathis-neurons.js'), 'text/javascript; charset=utf-8');
    }
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, S, base: 'http://127.0.0.1:' + server.address().port })));
}
module.exports = { startStub, DIVS, PROFILES };

if (require.main === module) {
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
  main(chromium).catch(e => { console.error(e); process.exit(1); });
}

/* The core's picture, read from a screenshot (a PNG, base64, at k device px
 * per CSS px), in the page. Its silhouette is, row by row, the longest run of
 * pixels painted 2 px all round (inside a shape, never on a line) at least
 * half of them the pale fill: w its widest, h the rows at least half that.
 * Folds are runs of ink inside a row's silhouette with fill on both sides.
 * sharp: the share of edges, on the middle rows, with full ink within 1.5 px.
 * off: painted pixels in the silhouette in no shade of the map's green ink
 * (green since 2026-12-18, the owner: "Make them green"; it was violet).
 * box: round the silhouette's rows, its outline (2 px) included. Sizes in
 * CSS px. */
async function brainPixels([b64, k]) {
  const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = 'data:image/png;base64,' + b64; });
  const W = img.width, H = img.height;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(img, 0, 0);
  const d = x.getImageData(0, 0, W, H).data;
  const px = (i, j) => { const o = (j * W + i) * 4; return [d[o], d[o + 1], d[o + 2]]; };
  const white = q => Math.min(q[0], q[1], q[2]) >= 250;
  const pale = q => !white(q) && q[0] >= 215 && q[2] >= 215 && q[1] >= 235 && q[1] - q[0] >= 4;
  // The dendrite green (#15803d at .9) and its edges, but not the wires'
  // lighter green (#22c55e at .7, the fine creases at .95): at a given red
  // the dendrite ink carries far less green, so a brain whose deep folds
  // were drawn as fine creases fails the fold checks.
  const ink = q => q[0] <= 150 && q[1] - 0.4 * q[0] <= 149;
  const full = q => Math.abs(q[0] - 21) + Math.abs(q[1] - 128) + Math.abs(q[2] - 61) <= 36;   // #15803d
  const at = (i, j) => i >= 0 && j >= 0 && i < W && j < H && !white(px(i, j));
  const solid = (i, j) => at(i, j) && at(i - 2 * k, j) && at(i + 2 * k, j) && at(i, j - 2 * k) && at(i, j + 2 * k);
  const span = [];
  let area = 0;
  for (let j = 0; j < H; j++) {
    let best = null;
    for (let i = 0; i < W; i++) {
      if (!solid(i, j)) continue;
      let e = i, n = 0;
      while (e < W && solid(e, j)) { if (pale(px(e, j))) n++; e++; }
      area += n;
      if (n * 2 >= e - i && (!best || e - i > best[1] - best[0])) best = [i, e - 1];
      i = e - 1;
    }
    span.push(best);
  }
  const len = s => (s ? s[1] - s[0] + 1 : 0);
  const wMax = Math.max(0, ...span.map(len));
  if (!wMax) return { w: 0, h: 0, area: 0, foldRows: 0, foldL: 0, foldR: 0, inkL: 0, inkR: 0, sharp: 0, off: 0, offs: [] };
  const rows = [];
  span.forEach((s, j) => { if (len(s) >= wMax * 0.5) rows.push(j); });
  const widest = span.findIndex(s => len(s) === wMax), mid = (span[widest][0] + span[widest][1]) / 2;
  let inkL = 0, inkR = 0, foldRows = 0, foldL = 0, foldR = 0, sharp = 0, edges = 0, off = 0;
  const offs = [];
  rows.forEach((j, n) => {
    const [s, e] = span[j];
    let folds = 0;
    for (let i = s + k; i <= e - k; i++) {
      if (!ink(px(i, j))) continue;
      let f = i;
      while (f + 1 <= e && ink(px(f + 1, j))) f++;
      let before = false, after = false;
      for (let t = 1; t <= 3 * k && !before; t++) if (pale(px(i - t, j))) before = true;
      for (let t = 1; t <= 3 * k && !after; t++) if (f + t <= e && pale(px(f + t, j))) after = true;
      if (before && after) { folds++; if ((i + f) / 2 < mid) foldL++; else foldR++; }
      i = f;
    }
    if (folds >= 2) foldRows++;
    for (let i = s; i <= e; i++) {
      const q = px(i, j), mx = Math.max(...q), mn = Math.min(...q);
      if (ink(q)) { if (i < mid) inkL++; else inkR++; }
      // A near-neutral pixel must be near white; any other is a shade of the
      // green (the pale green fill, [232,242,236], is only 10 apart).
      if (mx - mn <= 6 ? mn < 235 : (q[1] !== mx || q[1] - q[0] < 4)) { off++; if (offs.length < 4) offs.push(q.join()); }
    }
    if (n > rows.length * 0.25 && n < rows.length * 0.75) {
      for (const [i0, dir] of [[s, -1], [e, 1]]) {
        edges++;
        for (let t = 0; t <= 3 * k; t++) if (full(px(i0 + t * dir, j))) { sharp++; break; }
      }
    }
  });
  const bl = Math.min(...rows.map(j => span[j][0])) - 2 * k, br = Math.max(...rows.map(j => span[j][1])) + 1 + 2 * k;
  const box = { l: bl / k, r: br / k, t: (rows[0] - 2 * k) / k, b: (rows[rows.length - 1] + 1 + 2 * k) / k };
  return { w: wMax / k, h: rows.length / k, area: Math.round(area / k / k), foldRows: +(foldRows / rows.length).toFixed(2), foldL, foldR,
    inkL: Math.round(inkL / k / k), inkR: Math.round(inkR / k / k), sharp: +(sharp / Math.max(1, edges)).toFixed(2), off, offs,
    row: { y: (widest + 0.5) / k, l: span[widest][0] / k, r: (span[widest][1] + 1) / k }, box };
}

async function main(chromium) {
  let passed = 0, failed = 0;
  const ok = (l, c, d) => {
    if (c) { passed++; console.log('  ✓ ' + l); }
    else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
  };
  const { server, S, base } = await startStub();
  const browser = await chromium.launch();

  // Expected console noise: the stub's own refusals (a 503 on a read, the
  // map's 404 when it is left out). Anything else is an error in the page.
  const EXPECTED = /Failed to load resource: the server responded with a status of (404|503|403)/;
  async function open(o = {}) {
    S.profile = o.profile || 'admin';
    S.oldServer = Boolean(o.oldServer);
    S.noMeans = Boolean(o.noMeans);
    S.fail = Object.assign({}, o.fail || {});
    S.widget = o.widget || 'current';
    S.module = o.module !== false;
    S.posts = [];
    S.hits = { pulse: 0, catalog: 0, library: 0, list: 0 };
    S.answerMs = o.answerMs || 300;
    S.neuronsDelay = o.neuronsDelay || 0;
    S.catalogDelay = o.catalogDelay || 0;
    const ctx = await browser.newContext({
      viewport: o.viewport || { width: 1440, height: 900 }, deviceScaleFactor: o.dsf || 1,
      isMobile: Boolean(o.mobile), hasTouch: Boolean(o.mobile), reducedMotion: o.reduced ? 'reduce' : 'no-preference',
    });
    const p = await ctx.newPage();
    p.errors = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.on('dialog', d => d.accept());
    if (o.clock) await p.clock.install();
    await p.addInitScript(hint => {
      localStorage.setItem('fct_token', 't');
      localStorage.setItem('fct_user', JSON.stringify({ username: 'preview' }));
      localStorage.setItem('fct_mathis_scope_hint', hint);
      // Headless Chromium never changes visibilityState; the tests drive it.
      let hidden = false;
      Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => hidden });
      Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
      window.__setHidden = h => { hidden = h; document.dispatchEvent(new Event('visibilitychange')); };
    }, o.hint || 'done');
    if (o.noWait) { await p.goto(base + (o.path || '/mathis.html'), { waitUntil: 'commit' }); return p; }
    await p.goto(base + (o.path || '/mathis.html'));
    if (o.module === false || o.path) await p.waitForTimeout(900);
    else await p.waitForSelector('.mn-layer.mn-ready', { timeout: 6000 }).catch(() => {});
    await p.waitForTimeout(o.settle || 500);
    return p;
  }
  const close = p => p.context().close();
  const node = (p, name) => p.locator(`.mn-node:not([hidden]):has(.mn-label span:text-is("${name}"))`).first();
  const labels = p => p.$$eval('.mn-node:not([hidden]) .mn-label span', els => els.map(e => e.textContent));
  const pressed = p => p.$$eval('.mn-node[aria-pressed=true] .mn-label span', els => els.map(e => e.textContent));
  const chips = p => p.$$eval('#mathis-focus .mathis-chip:not(.all)', els => els.map(e => e.firstChild && e.childNodes[1] ? e.childNodes[1].textContent : e.textContent));
  const rowShown = p => p.evaluate(() => { const r = document.getElementById('mathis-focus'); return Boolean(r && !r.hidden && r.offsetParent !== null); });
  const away = async p => { const v = p.viewportSize(); await p.mouse.move(2, v.height - 2); await p.waitForTimeout(260); };
  const click = async (p, name) => { await away(p); await node(p, name).click(); await p.waitForTimeout(120); };
  const hover = async (p, name) => { await away(p); await node(p, name).hover(); await p.waitForTimeout(260); };
  const cardText = p => p.evaluate(() => { const c = document.querySelector('.mn-card.on'); return c ? c.textContent : ''; });
  const lastPost = () => S.posts[S.posts.length - 1] || {};
  async function ask(p, q) {
    const before = S.posts.length;
    await p.click('#mathis-input');
    await p.fill('#mathis-input', q);
    await p.keyboard.press('Enter');
    await p.waitForFunction(() => window.Mathis && !window.Mathis.busy(), null, { timeout: 8000 });
    await p.waitForTimeout(150);
    return S.posts.length > before;
  }
  // ONLY=keyboard,phone runs the sections whose names hold those words.
  const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
  async function section(name, fn) {
    if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
    console.log('\n══════════ ' + name + ' ══════════');
    try { await fn(); } catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); }
  }

  // ── 0. The page, as written ─────────────────────────────────────────────
  await section('the page, as written', async () => {
    const html = src('mathis.html').toString('utf8');
    // REGRESSION (verify-page, 2026-12-16). The map was a deferred script
    // ahead of the widget, so the console waited for all of it: a map file
    // 6 s late held the prompt back 6 s. It is async now, mounted by the
    // catalogue's answer or its own load event, whichever comes second
    // (the timing is checked in "a slow map file" below).
    // n3 (the white page's line art) since 2026-12-16: a browser holding the
    // dark n2 map must fetch the new one; n4 (its small grey words at AA);
    // n5 (the core drawn as a brain) since 2026-12-17; n6 (green ink, slate
    // greys, the column's white band) since 2026-12-18; n7 (a resized window
    // shows one picture, for its new size).
    const map = html.indexOf('<script src="mathis-neurons.js?v=n7" async id="mathis-neurons"></script>');
    // m6 (library folders), m7 (a folder's clear-out) since 2026-12-16, m8
    // (plan sets), m9 (reading a set's sheets as pictures), m10 (change
    // cards) since 2026-12-17, m11 (the cards' slate greys) since
    // 2026-12-18, m12 (folder upload), m13 (file cards), m14 (a "file only"
    // chip follows its document), m15 (the drawer's search and Rename), m16
    // (the file reader): the pin follows the widget's version.
    const widget = html.indexOf('<script src="mathis.js?v=m16" defer></script>');
    ok('the map is loaded by its own versioned URL (n7), async, never ahead of the deferred widget (m16)',
      map > 0 && widget > 0 && !/<script src="mathis-neurons\.js[^"]*"[^>]*\bdefer\b/.test(html));
    ok('the page\'s rules for the map apply only once a map is mounted (body.has-map)',
      /body\.has-map \.bar, body\.has-map #mathis-module \{ position: relative; z-index: 1; \}/.test(html)
        && !/^\s*\.bar, #mathis-module \{ position: relative/m.test(html));
    ok('the map is mounted only where the module defines it, and its calls are guarded',
      /typeof window\.MathisNeurons\.mount !== 'function'/.test(html) && /function toMap\(fn\)/.test(html));
    ok('the page asks the library through the widget, never by a fetch of its own',
      !/fetch\(\s*'\/api\/ai\/mathis-library/.test(html));
    const mod = src('mathis-neurons.js').toString('utf8');
    const code = mod.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    ok('the map writes names and titles as text: no markup written anywhere in it',
      !/\.(innerHTML|outerHTML)\s*\+?=|insertAdjacentHTML\s*\(|document\.write\s*\(/.test(code));
    ok('  and never tells a level "no dollar figures" (sales logins see purchase-order money)',
      !/'[^'\n]*no dollar figures[^'\n]*'/.test(code));
  });

  // ── 1. An admin-like login on a desktop ─────────────────────────────────
  await section('a login holding eight divisions, desktop 1440×900', async () => {
    const p = await open();
    const held = Object.keys(PROFILES.admin).map(k => DIVS[k]);
    ok('Everything, Documents, History, then one neuron per division in the catalogue, in its order',
      JSON.stringify(await labels(p)) === JSON.stringify(['Everything', 'Documents', 'History', ...held]), JSON.stringify(await labels(p)));
    const others = Object.keys(DIVS).filter(k => !PROFILES.admin[k]).map(k => DIVS[k]);
    const named = await p.evaluate(names => names.filter(n => document.body.textContent.includes(n)), others);
    ok('no division this login does not hold is drawn or named anywhere on the page (descriptions included)', named.length === 0, named.join());
    ok('the scope row says "Asking about Everything" and offers Change',
      await rowShown(p) && /Asking about\s*Everything\s*Change/.test(await p.textContent('#mathis-focus')), await p.textContent('#mathis-focus'));
    ok('the core is the Everything button, pressed while nothing is narrowed', JSON.stringify(await pressed(p)) === '["Everything"]');
    ok('the map is behind the page: the stage is hidden from assistive tech and the bar paints over it',
      await p.getAttribute('.mn-stage', 'aria-hidden') === 'true'
        && await p.evaluate(() => getComputedStyle(document.querySelector('.bar')).zIndex === '1'));

    // Figures, at this login's level, from the server's answer only.
    await hover(p, 'Turf Management');
    let t = await cardText(p);
    ok('Turf\'s card says this login\'s access there, in the catalogue\'s words', t.includes('Your access: ' + MEANS.full), t);
    ok('  shows the figures the server gave, with the change vs last week', /3\s*▼1 vs last wk\s*Jobs trending over budget/.test(t) && /60%/.test(t), t);
    ok('  the attention line, the last entry and when the figures were read',
      /3 jobs trending over budget/.test(t) && /Last daily: Sample job turf, 20 min ago/.test(t) && /Figures as of \d/.test(t), t);
    await hover(p, 'Paving');
    t = await cardText(p);
    ok('Paving (level 1/2) shows only what its level reads: no budget or cost figure',
      /Active jobs/.test(t) && !/budget|Cost to date/i.test(t), t);
    ok('  and a figure whose read failed is named as unreadable, never drawn as 0',
      /POs awaiting delivery could not be read just now/.test(t) && !/\b0\s*POs/.test(t), t);
    // Every division's card, at 1440×900 home: shown on hover, and clear of
    // the greeting's words and starting questions, the prompt, the scope row
    // and the bar.
    const covered = [];
    for (const name of held) {
      await hover(p, name);
      const r = await p.evaluate(() => {
        const c = document.querySelector('.mn-card.on');
        if (!c) return null;
        const a = c.getBoundingClientRect();
        const boxes = [];
        const hello = document.querySelector('#mathis-module .mathis-hello');
        if (hello) [...hello.children].forEach(ch => {
          if (ch.children.length) boxes.push(['starting questions', ch.getBoundingClientRect()]);
          else { const rg = document.createRange(); rg.selectNodeContents(ch); boxes.push(['greeting', rg.getBoundingClientRect()]); }
        });
        [['prompt', '#mathis-module .mathis-foot'], ['scope row', '#mathis-focus'], ['bar', '.bar']]
          .forEach(([k, sel]) => { const e = document.querySelector(sel); if (e) boxes.push([k, e.getBoundingClientRect()]); });
        return boxes.filter(([, b]) => b.width && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top).map(([k]) => k);
      });
      if (r === null) covered.push(name + ': no card');
      else if (r.length) covered.push(name + ': over ' + r.join(', '));
    }
    ok('every division\'s card shows on hover, covering none of the greeting\'s words, the prompt, the scope row or the bar',
      covered.length === 0, covered.join('; '));

    await hover(p, 'Executive');
    t = await cardText(p);
    ok('Executive shows its level only: no figure tiles', await p.locator('.mn-card.on .mn-fig').count() === 0
      && /No figures for this division on the map/.test(t), t);
    ok('  and is not a toggle (no dataset narrows to it)', await node(p, 'Executive').getAttribute('aria-pressed') === null);
    await click(p, 'Executive');
    ok('  so clicking it narrows nothing', (await chips(p)).length === 0 && JSON.stringify(await pressed(p)) === '["Everything"]');

    // Narrowing.
    await click(p, 'Turf Management');
    ok('clicking a division presses it and puts its chip by the prompt',
      JSON.stringify(await pressed(p)) === '["Turf Management"]' && JSON.stringify(await chips(p)) === '["Turf Management"]',
      JSON.stringify([await pressed(p), await chips(p)]));
    ok('  and the prompt says so', await p.getAttribute('#mathis-input', 'placeholder') === 'Ask about Turf Management…');
    ok('the next question carries the focus in its body', await ask(p, 'How many active jobs?')
      && JSON.stringify(lastPost().focus) === '{"divisions":["turf"]}' && lastPost().division === 'all', JSON.stringify(lastPost()));
    ok('  the map stepped back for the conversation and finished its signal',
      await p.evaluate(() => map.mode() === 'talk' && !map._debug.state.busy));
    ok('  and the answer says what it was narrowed to', /Narrowed to Turf Management/.test(await p.textContent('#mathis-log')));

    await p.click('#newThread');
    await p.waitForTimeout(300);
    ok('"New" starts a fresh conversation and the map comes home',
      await p.locator('#mathis-module .mathis-hello').count() === 1 && await p.evaluate(() => map.mode() === 'home'));
    ok('  but keeps the focus: the chip and the pressed neuron stay',
      JSON.stringify(await chips(p)) === '["Turf Management"]' && JSON.stringify(await pressed(p)) === '["Turf Management"]');
    await ask(p, 'And now?');
    ok('  and the next question is still narrowed', JSON.stringify(lastPost().focus) === '{"divisions":["turf"]}', JSON.stringify(lastPost().focus));
    await p.click('#newThread');
    await p.waitForTimeout(300);

    await click(p, 'Paving');
    await click(p, 'Kiewit Pinetree');
    ok('up to three divisions at once', (await chips(p)).length === 3);
    await click(p, 'Kiewit Mansio');
    ok('a fourth is refused, not swapped for the oldest',
      JSON.stringify(await chips(p)) === '["Turf Management","Paving","Kiewit Pinetree"]'
        && await node(p, 'Kiewit Mansio').getAttribute('aria-pressed') === 'false', JSON.stringify(await chips(p)));
    ok('  with a sentence said aloud', /Up to 3 divisions at a time\. Clear one first\./.test(await p.evaluate(() =>
      [...document.querySelectorAll('.mn-sr')].map(e => e.textContent).join(' '))));
    await hover(p, 'Kiewit Mansio');
    ok('  and on its card', /Up to 3 at a time — clear one first\./.test(await cardText(p)), await cardText(p));

    await p.click('#mathis-focus .mathis-chip:has-text("Paving") button');      // Paving's ×
    await p.waitForTimeout(200);
    ok('a chip\'s × clears that division on the map too',
      JSON.stringify(await chips(p)) === '["Turf Management","Kiewit Pinetree"]'
        && await node(p, 'Paving').getAttribute('aria-pressed') === 'false', JSON.stringify(await chips(p)));
    await ask(p, 'Two divisions');
    ok('  and the question carries what is left', JSON.stringify(lastPost().focus) === '{"divisions":["turf","kiewit"]}', JSON.stringify(lastPost().focus));
    await p.click('#newThread');
    await p.waitForTimeout(300);

    await click(p, 'Everything');
    ok('Everything clears the focus', (await chips(p)).length === 0 && JSON.stringify(await pressed(p)) === '["Everything"]');
    await ask(p, 'Everything again');
    ok('  and the question goes with no focus at all', !('focus' in lastPost()), JSON.stringify(lastPost()));
    await p.click('#newThread');
    await p.waitForTimeout(300);

    await click(p, 'Documents');
    ok('Documents narrows to the library first', JSON.stringify(await chips(p)) === '["Documents"]');
    await ask(p, 'What does the rental say?');
    ok('  and says so in the question', JSON.stringify(lastPost().focus) === '{"library":true}', JSON.stringify(lastPost().focus));
    await p.click('#newThread');
    await p.waitForTimeout(300);
    await click(p, 'Everything');

    // Documents and History open the page's own drawers.
    await hover(p, 'Documents');
    t = await cardText(p);
    ok('the Documents card lists only documents Mathis can read, titles as text',
      /2 in the library you can read/.test(t) && t.includes('<b>Sample</b> — Safety manual') && !/Still being read/.test(t)
        && await p.locator('.mn-card b').count() === 0, t);
    await p.locator('.mn-card.on .mn-card-act', { hasText: 'Open the Library' }).click();
    await p.waitForTimeout(300);
    ok('  and "Open the Library" opens the existing Library drawer', await p.evaluate(() => document.body.classList.contains('library')));
    await p.keyboard.press('Escape');
    await p.waitForTimeout(250);
    await click(p, 'History');
    ok('History opens the conversations drawer', await p.evaluate(() => document.body.classList.contains('history')));
    await p.keyboard.press('Escape');
    await p.waitForTimeout(250);
    ok('a conversation title with markup stays text on the map', !(await p.evaluate(() => window.__pwned)) && await p.locator('.mn-layer img, .mn-card img').count() === 0);
    ok('no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 2. Keyboard ─────────────────────────────────────────────────────────
  await section('the keyboard', async () => {
    const p = await open();
    await p.click('#mathis-input');
    let reached = null;
    for (let i = 0; i < 40 && !reached; i++) {
      await p.keyboard.press('Tab');
      reached = await p.evaluate(() => (document.activeElement && document.activeElement.classList.contains('mn-node') ? document.activeElement.textContent : null));
    }
    ok('Tab reaches the map from the prompt', Boolean(reached), String(reached));
    ok('  as one tab stop', await p.locator('.mn-node[tabindex="0"]').count() === 1);
    // A neuron's name, or the text of a pill such as "Library ›": both are
    // stops in the map's one roving group.
    const at = () => p.evaluate(() => {
      const a = document.activeElement;
      if (!a || !a.closest('.mn-layer')) return null;
      const l = a.querySelector('.mn-label span');
      return l ? l.textContent : a.textContent;
    });
    const start = await at();
    await p.keyboard.press('ArrowDown');
    await p.waitForTimeout(150);
    const next = await at();
    ok('an arrow moves to another neuron', next && next !== start, start + ' → ' + next);
    // Walk to Turf Management with the arrows.
    let name = next;
    for (let i = 0; i < 24 && name !== 'Turf Management'; i++) {
      await p.keyboard.press(i < 12 ? 'ArrowDown' : 'ArrowRight');
      await p.waitForTimeout(80);
      name = await at();
      if (i === 11 && name !== 'Turf Management') { await p.keyboard.press('Home'); }
    }
    if (name !== 'Turf Management') await node(p, 'Turf Management').focus();
    await p.waitForTimeout(250);
    ok('keyboard focus on a division shows its card', /Your access:/.test(await cardText(p)));
    await p.keyboard.press('Enter');
    await p.waitForTimeout(200);
    ok('Enter toggles it: pressed, and its chip by the prompt',
      await node(p, 'Turf Management').getAttribute('aria-pressed') === 'true' && JSON.stringify(await chips(p)) === '["Turf Management"]');
    await p.keyboard.press('Escape');
    await p.waitForTimeout(200);
    ok('Escape dismisses the card and leaves the focus where it was',
      await p.locator('.mn-card.on').count() === 0 && (await at()) === 'Turf Management');
    await p.keyboard.press('Enter');
    await p.waitForTimeout(200);
    ok('Enter again clears it', (await chips(p)).length === 0);
    ok('every neuron is described for a screen reader', await p.$$eval('.mn-node:not([hidden])', els =>
      els.every(e => { const d = document.getElementById(e.getAttribute('aria-describedby')); return d && d.textContent.trim().length > 4; })));
    ok('no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 3. Field-only and sales logins ──────────────────────────────────────
  await section('a field-only login', async () => {
    const p = await open({ profile: 'field' });
    ok('no division neurons and no Documents: History alone', JSON.stringify(await labels(p)) === '["History"]', JSON.stringify(await labels(p)));
    ok('no scope row by the prompt', !(await rowShown(p)));
    ok('the library and the figures are never asked for', S.hits.library === 0 && S.hits.pulse === 0, JSON.stringify(S.hits));
    await ask(p, 'My hours this week');
    ok('a question goes with no focus', !('focus' in lastPost()));
    ok('no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });
  await section('a sales login', async () => {
    const p = await open({ profile: 'sales' });
    ok('its two divisions only', JSON.stringify(await labels(p)) === '["Everything","Documents","History","Kiewit Pinetree","Kiewit Mansio"]', JSON.stringify(await labels(p)));
    await hover(p, 'Kiewit Pinetree');
    const t = await cardText(p);
    ok('counts only, in the catalogue\'s words for sales', t.includes('Your access: ' + MEANS.sales) && /Active jobs/.test(t)
      && !/budget|cost to date|Last daily/i.test(t), t);
    ok('no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
    // A catalogue entry with no words of its own: the map's fallback is the
    // server's words for that level, never "no dollar figures".
    const q = await open({ profile: 'sales', noMeans: true });
    await hover(q, 'Kiewit Pinetree');
    const u = await cardText(q);
    ok('with no words from the catalogue, the map says the server\'s words for sales, never "no dollar figures"',
      u.includes('Your access: ' + MEANS.sales) && !/no dollar figures/.test(u), u);
    await close(q);
  });

  // ── 4. Figures that could not be read, and a server with none ──────────
  await section('the figures could not be read (503)', async () => {
    const p = await open({ fail: { pulse: 503 } });
    await hover(p, 'Turf Management');
    const t = await cardText(p);
    ok('a division\'s card says "Figures could not be read just now."', /Figures could not be read just now\./.test(t), t);
    ok('  with no figure tile', await p.locator('.mn-card.on .mn-fig').count() === 0);
    const lines = await p.$$eval('.mn-node.div .mn-line', els => els.map(e => e.textContent));
    ok('no division shows a figure under its name — never a 0', lines.every(l => !/\d/.test(l)), JSON.stringify(lines));
    const desc = await p.$$eval('.mn-node.div', els => els.map(e => document.getElementById(e.getAttribute('aria-describedby')).textContent));
    ok('  and the screen-reader descriptions say it too', desc.every(d => /could not be read/.test(d) && !/\b0\b/.test(d)), desc[0]);
    await click(p, 'Paving');
    ok('choosing still works', JSON.stringify(await chips(p)) === '["Paving"]');
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });
  await section('an older server: no narrows in the catalogue, ?pulse=1 read as the list', async () => {
    const p = await open({ oldServer: true });
    ok('the map shows this login\'s divisions', (await labels(p)).includes('Turf Management'));
    ok('  but no division is a toggle and there is no scope row: the answer would ignore a focus',
      await p.locator('.mn-node.div[aria-pressed]').count() === 0 && !(await rowShown(p)));
    await hover(p, 'Turf Management');
    const t = await cardText(p);
    ok('  its card promises no figures and claims no failure', !/Reading this division|could not be read|Figures as of/.test(t) && /Your access:/.test(t), t);
    await click(p, 'Turf Management');
    await ask(p, 'Anything');
    ok('  and a question carries no focus', !('focus' in lastPost()), JSON.stringify(lastPost()));
    ok('no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });
  await section('figures answered 404', async () => {
    const p = await open({ fail: { pulse: 404 } });
    await hover(p, 'Turf Management');
    const t = await cardText(p);
    ok('a server with no figures to give: none shown, none promised, no failure claimed',
      !/Reading this division|could not be read|Figures as of/.test(t), t);
    ok('  and choosing still works (the catalogue says what narrows)', await node(p, 'Turf Management').getAttribute('aria-pressed') === 'false');
    await close(p);
  });

  // ── 5. Without the map, and with an older cached widget ─────────────────
  await section('no mathis-neurons.js', async () => {
    const p = await open({ module: false });
    ok('no map, no scope row', await p.locator('.mn-stage, .mn-layer').count() === 0 && !(await rowShown(p)));
    ok('  and none of the map\'s rules apply', await p.evaluate(() => !document.body.classList.contains('has-map')
      && getComputedStyle(document.querySelector('.bar')).position === 'static'
      && getComputedStyle(document.getElementById('mathis-module')).position === 'static'));
    ok('the console works as before', await ask(p, 'Hello') && !('focus' in lastPost())
      && /stand-in figures/.test(await p.textContent('#mathis-log')));
    ok('no page errors (the missing file is the only console line)', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
    if (!S.beforeAvailable) {
      console.log('  ~ the picture against the page before this change (skipped: ' + BEFORE_SHA + ' is not in this clone)');
    } else {
      // The same page before this change, and this one without the map,
      // pixel for pixel: the greeting, the starting questions, the prompt.
      // Since the white page (2026-12-16) the page before the map is pictured
      // in today's style sheet (/before-white/: its own markup and script, the
      // <style> swapped), so what is compared is still everything the page's
      // script does without a map. The phone's placeholder is left out of
      // both pictures: the white page shortens it to "Ask anything…" under
      // 600 px on purpose (checked in test-mathis-white-page.js).
      // REGRESSION (verify-page, 2026-12-16): this compared the two PNG files
      // byte for byte, a picture taken 400 ms after open. It failed about 1
      // run in 3 with nothing wrong: the paperclip shows once the library's
      // probe has answered, and the anti-aliased corners of the prompt's
      // border come out one shade apart from run to run on the same page
      // (15 pixels, each channel within 1). Both pages are now pictured once
      // the paperclip has settled, and compared pixel by pixel, where a
      // pixel counts as different when a channel is more than 2 apart.
      const settled = q => q.waitForFunction(() => {
        const c = document.getElementById('mathis-clip');
        return document.readyState === 'complete' && c && !c.hidden && document.fonts.status === 'loaded';
      }, null, { timeout: 5000 }).catch(() => {});
      const shotOf = async (o) => {
        const q = await open(o);
        if (o.css) await q.addStyleTag({ content: o.css });
        await settled(q);
        await q.waitForTimeout(200);
        const b = await q.screenshot({ animations: 'disabled', caret: 'hide' });
        const e = q.errors.slice();
        await close(q);
        return { b, e };
      };
      const cmp = await browser.newPage();
      const pixDiff = (a, b) => cmp.evaluate(async ([a, b]) => {
        const load = s => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = 'data:image/png;base64,' + s; });
        const [A, B] = await Promise.all([load(a), load(b)]);
        if (A.width !== B.width || A.height !== B.height) return { size: A.width + 'x' + A.height + ' vs ' + B.width + 'x' + B.height, n: -1 };
        const c = document.createElement('canvas'); c.width = A.width; c.height = A.height;
        const x = c.getContext('2d', { willReadFrequently: true });
        x.drawImage(A, 0, 0); const da = x.getImageData(0, 0, c.width, c.height).data;
        x.clearRect(0, 0, c.width, c.height); x.drawImage(B, 0, 0); const db = x.getImageData(0, 0, c.width, c.height).data;
        let n = 0, shade = 0, l = 1e9, t = 1e9, r = -1, bo = -1;
        for (let i = 0; i < da.length; i += 4) {
          const d = Math.max(Math.abs(da[i] - db[i]), Math.abs(da[i + 1] - db[i + 1]), Math.abs(da[i + 2] - db[i + 2]), Math.abs(da[i + 3] - db[i + 3]));
          if (!d) continue;
          if (d <= 2) { shade++; continue; }
          const q = i / 4, X = q % c.width, Y = (q / c.width) | 0;
          n++; l = Math.min(l, X); r = Math.max(r, X); t = Math.min(t, Y); bo = Math.max(bo, Y);
        }
        return { n, shade, box: n ? [l, t, r, bo].join(',') : '' };
      }, [a.toString('base64'), b.toString('base64')]);
      const now = await shotOf({ module: false });
      const before = await shotOf({ module: false, path: '/before-white/mathis.html' });
      const d1 = await pixDiff(now.b, before.b);
      ok('without the map the page is exactly as it was before this change (in today\'s white style sheet), pixel for pixel (1440×900)', d1.n === 0, JSON.stringify(d1));
      ok('  (and it is the white page: the background is white)', await (async () => {
        const q = await open({ module: false });
        const bg = await q.evaluate(() => getComputedStyle(document.body).backgroundColor);
        await close(q);
        return bg === 'rgb(255, 255, 255)';
      })());
      const PH = '#mathis-module #mathis-input::placeholder{color:transparent!important}';
      const nowP = await shotOf({ module: false, viewport: { width: 390, height: 844 }, mobile: true, css: PH });
      const beforeP = await shotOf({ module: false, viewport: { width: 390, height: 844 }, mobile: true, path: '/before-white/mathis.html', css: PH });
      const d2 = await pixDiff(nowP.b, beforeP.b);
      ok('  and on a phone (390×844)', d2.n === 0, JSON.stringify(d2));
      // The comparison itself: a real change on the page is caught.
      const moved = await shotOf({ module: false, path: '/before-white/mathis.html', css: '#mathis-module .mathis-hello{position:relative;top:1px}' });
      const d3 = await pixDiff(moved.b, before.b);
      ok('  (the comparison does catch a real change: the greeting 1 px lower)', d3.n > 100, JSON.stringify(d3));
      await cmp.close();
    }
  });
  await section('an older cached widget (no setFocus) under the new page', async () => {
    const p = await open({ widget: 'older' });
    console.log('    (' + (S.olderWidgetReal ? 'the real m3 widget from ' + BEFORE_SHA : 'today\'s widget with its focus API removed') + ')');
    ok('the map mounts with this login\'s divisions', (await labels(p)).includes('Turf Management') && await p.evaluate(() => document.body.classList.contains('has-map')));
    ok('  but no division is a toggle and no scope row shows', await p.locator('.mn-node.div[aria-pressed]').count() === 0 && !(await rowShown(p)));
    await click(p, 'Turf Management');
    ok('  a click shows the division\'s card instead', /Your access:/.test(await cardText(p)));
    await away(p);
    S.answerMs = 900;
    await p.click('#mathis-input');
    await p.fill('#mathis-input', 'Old widget question');
    await p.keyboard.press('Enter');
    await p.waitForTimeout(250);
    ok('a question still reaches the map through the log (its signal runs)', await p.evaluate(() => map._debug.state.busy === true && map.mode() === 'talk'));
    await p.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 8000 });
    await p.waitForTimeout(200);
    ok('  and ends when the answer has come', await p.evaluate(() => map._debug.state.busy === false));
    ok('  the question carries no focus and is answered', !('focus' in lastPost()) && /stand-in figures/.test(await p.textContent('#mathis-log')));
    ok('the Library drawer still opens from the map', await (async () => {
      await p.click('#newThread'); await p.waitForTimeout(300);
      await hover(p, 'Documents');
      await p.locator('.mn-card.on .mn-card-act', { hasText: 'Open the Library' }).click();
      await p.waitForTimeout(250);
      return p.evaluate(() => document.body.classList.contains('library'));
    })());
    ok('no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await section('a division page (plain mathis.js, no module slot)', async () => {
    const p = await open({ path: '/division.html' });
    ok('no scope row is built there', await p.locator('#mathis-focus').count() === 0);
    ok('  and setFocus does nothing off the module page', await p.evaluate(() =>
      window.Mathis.setFocus({ divisions: [{ key: 'turf', name: 'Turf Management' }] }) === false));
    await p.click('#mathis-launch');
    await p.waitForTimeout(200);
    ok('the panel still answers there, with no focus in the question',
      await ask(p, 'Paving question') && lastPost().division === 'paving' && !('focus' in lastPost()), JSON.stringify(lastPost()));
    ok('no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 6. The catalogue read again; hidden tabs; the five-minute refresh ──
  await section('a catalogue that could not be read', async () => {
    const p = await open({ fail: { catalog: 503 } });
    ok('the core says the divisions are unavailable; no division is drawn',
      /divisions unavailable/.test(await p.textContent('.mn-node.core')) && await p.locator('.mn-node.div').count() === 0);
    ok('  and there is nothing to choose: no scope row', !(await rowShown(p)));
    S.fail = {};
    await p.evaluate(() => { window.__setHidden(true); window.__setHidden(false); });
    await p.waitForTimeout(1200);
    ok('shown again, the page reads the catalogue again and the divisions appear', (await labels(p)).includes('Turf Management') && S.hits.catalog === 2, JSON.stringify(S.hits));
    ok('  with choosing and the scope row now that the server says what narrows',
      await rowShown(p) && await node(p, 'Turf Management').getAttribute('aria-pressed') === 'false');
    await click(p, 'Turf Management');
    await ask(p, 'After the retry');
    ok('  and the next question carries the focus', JSON.stringify(lastPost().focus) === '{"divisions":["turf"]}', JSON.stringify(lastPost().focus));
    ok('"What I can read" is filled in from the new answer', /Turf Management/.test(await p.textContent('#accessBody')));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });
  await section('hidden tabs and the five-minute refresh', async () => {
    const p = await open({ clock: true });
    const first = S.hits.pulse;
    ok('the figures are read once at the start', first === 1, String(first));
    await p.evaluate(() => window.__setHidden(true));
    await p.clock.runFor(5 * 60 * 1000 + 1000);
    await p.waitForTimeout(200);
    ok('a hidden tab reads no figures', S.hits.pulse === first, String(S.hits.pulse));
    await p.evaluate(() => window.__setHidden(false));
    await p.waitForTimeout(300);
    ok('shown again, it reads them at once', S.hits.pulse === first + 1, String(S.hits.pulse));
    await p.clock.runFor(5 * 60 * 1000 + 1000);
    await p.waitForTimeout(300);
    ok('and again every five minutes while it is in view', S.hits.pulse === first + 2, String(S.hits.pulse));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 7. Motion, typing, the phone ────────────────────────────────────────
  await section('reduced motion', async () => {
    const p = await open({ reduced: true, settle: 900 });
    ok('the map shows', (await labels(p)).includes('Turf Management'));
    const a = await p.evaluate(() => ({ s: map.stats(), motion: document.querySelector('.mn-stage').classList.contains('mn-motion') }));
    for (let i = 0; i < 6; i++) { await p.mouse.move(100 + i * 20, 300); await p.waitForTimeout(200); }
    const b = await p.evaluate(() => map.stats());
    ok('one still frame: no drift or breathing, no drawing loop, nothing drawn as the pointer moves',
      !a.motion && !a.s.running && !b.running && b.frames === a.s.frames, JSON.stringify([a, b.frames]));
    await click(p, 'Turf Management');
    ok('  and choosing still works', JSON.stringify(await chips(p)) === '["Turf Management"]');
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });
  await section('typing beside the map', async () => {
    const p = await open();
    await p.evaluate(() => {
      window.__ev = [];
      new PerformanceObserver(l => l.getEntries().forEach(e => window.__ev.push({ n: e.name, d: e.duration })))
        .observe({ type: 'event', buffered: false, durationThreshold: 16 });
    });
    await p.click('#mathis-input');
    const text = 'which jobs are behind on production this week';
    await p.keyboard.type(text, { delay: 40 });
    const typingHeld = await p.evaluate(() => document.querySelector('.mn-stage').classList.contains('mn-typing'));
    await p.waitForTimeout(200);
    const ev = await p.evaluate(() => window.__ev.filter(e => /key|input/.test(e.n)).map(e => e.d).sort((a, b) => a - b));
    ok('every character arrives', await p.inputValue('#mathis-input') === text);
    ok('the map holds still while someone types', typingHeld);
    ok('no key or input event takes longer than 200 ms', !ev.length || ev[ev.length - 1] <= 200, JSON.stringify(ev.slice(-5)));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });
  await section('typing on a phone until the prompt wraps', async () => {
    const p = await open({ viewport: { width: 390, height: 844 }, mobile: true, settle: 1200 });
    await p.click('#mathis-input');
    await p.waitForTimeout(400);
    const h0 = await p.evaluate(() => document.getElementById('mathis-input').offsetHeight);
    const r0 = await p.evaluate(() => map.stats().renders);
    await p.keyboard.type('which turf jobs are behind on production against the bid this week', { delay: 30 });
    await p.waitForTimeout(300);
    const h1 = await p.evaluate(() => document.getElementById('mathis-input').offsetHeight);
    const r1 = await p.evaluate(() => map.stats().renders);
    ok('the prompt grew by a line', h1 > h0, h0 + ' → ' + h1);
    ok('  and the map drew no new scene while the typing went on', r1 === r0, r0 + ' → ' + r1);
    await p.waitForTimeout(3200);
    const after = await p.evaluate(() => {
      const foot = document.querySelector('#mathis-module .mathis-foot').getBoundingClientRect();
      const S = map._debug.state;
      return { renders: map.stats().renders, footTop: Math.round(foot.top), planFoot: S.plan && S.plan.R ? Math.round(S.plan.R.footTop) : null };
    });
    ok('once it stops, the map lays itself out round the taller prompt', after.renders > r1 || after.planFoot === after.footTop, JSON.stringify(after));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });
  await section('a phone, 390×844', async () => {
    const p = await open({ viewport: { width: 390, height: 844 }, mobile: true, settle: 900 });
    ok('the map shows this login\'s divisions on a phone', (await labels(p)).length >= 4, JSON.stringify(await labels(p)));
    const turf = node(p, 'Turf');
    if (await turf.count()) {
      await turf.tap();
      await p.waitForTimeout(400);
      ok('a tap shows the division\'s card without choosing it', /Your access:/.test(await p.textContent('.mn-card')) && (await chips(p)).length === 0);
      const askOnly = p.locator('.mn-card .mn-card-act', { hasText: 'Ask only about' });
      await askOnly.tap();
      await p.waitForTimeout(300);
      ok('  its "Ask only about" chooses it', JSON.stringify(await chips(p)) === '["Turf"]', JSON.stringify(await chips(p)));
      const done = p.locator('.mn-sheet-head button');
      if (await done.isVisible()) { await done.tap(); await p.waitForTimeout(300); }
      await ask(p, 'On a phone');
      ok('  and the question carries it', JSON.stringify(lastPost().focus) === '{"divisions":["turf"]}', JSON.stringify(lastPost().focus));
    } else ok('Turf is on the phone map', false, JSON.stringify(await labels(p)));
    ok('no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 8. Found by the verifier (verify-page, 2026-12-16) ─────────────────
  await section('resizing leaves no earlier picture in the page', async () => {
    // REGRESSION: show() kept one removal timer for every old picture, so a
    // second picture within the fade dropped the first one's removal, and
    // that canvas stayed in the page with all its pixels, hidden under the
    // new one (81 MB after twelve resizes on a 2x screen).
    const p = await open({ settle: 900 });
    for (let i = 0; i < 8; i++) {
      await p.setViewportSize(i % 2 ? { width: 1440, height: 900 } : { width: 1280, height: 800 });
      await p.waitForTimeout(i % 3 === 2 ? 300 : 900);
    }
    for (let i = 0; i < 2; i++) { await ask(p, 'After resizing ' + i); await p.click('#newThread'); await p.waitForTimeout(300); }
    await p.waitForTimeout(1500);
    const r = await p.evaluate(() => {
      const S = map._debug.state;
      const cv = [...document.querySelectorAll('canvas.mn-base')];
      const kept = new Set(Object.keys(S.scenes).map(k => S.scenes[k].cv));
      const left = cv.filter(c => !(S.base && c === S.base.cv));
      return { inPage: cv.length, shown: cv.length - left.length, leftMB: Math.round(left.reduce((n, c) => n + c.width * c.height * 4, 0) / 1048576),
        leftKept: left.filter(c => kept.has(c)).length };
    });
    ok('after eight resizes and two questions, the only picture in the page is the one shown', r.inPage === 1 && r.shown === 1, JSON.stringify(r));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await section('a window resized mid-conversation shows one picture, for the new size', async () => {
    // REGRESSION (n7, the file cards' preview pictures f8/f9, 2026-12-18):
    // the page's ResizeObserver fired before the window's own pass had
    // measured the new size, so a scene was drawn for the OLD window and
    // faded in over the old picture: for about 0.7 s both were shown, the
    // names already where the new one put them. With the prompt focused
    // (as it is after every question) the height-only change was taken for
    // an on-screen keyboard and that scene was kept: a desk window made
    // taller showed a picture cut off at the old height, names under it on
    // neurons that were never drawn.
    const shown = p => p.evaluate(() => {
      const S = map._debug.state;
      const cv = [...document.querySelectorAll('canvas.mn-base')].filter(c => c.isConnected && c.width > 0 && getComputedStyle(c).opacity !== '0');
      const pic = S.base && S.base.cv;
      const H = pic ? parseFloat(pic.style.height) - 8 : 0, W = pic ? parseFloat(pic.style.width) - 8 : 0;
      const off = S.nodes.filter(n => n.el && !n.el.hidden && n.kind !== 'core' && !(n.y <= H && n.x <= W)).map(n => n.id);
      return { visible: cv.length, w: W, h: H, win: [innerWidth, innerHeight], off };
    });
    // REGRESSION (file cards follow-ups, 2026-12-18): two of the fix's three
    // parts had no check that failed without them.
    //  - A picture that no longer covers the window is drawn again even
    //    while the prompt has the focus. In the first three cases the
    //    page's ResizeObserver gets there first and redraws whatever
    //    resize() keeps, but it waits while someone is typing (2.5 s after
    //    the last key). Then the window's own pass, resize(), alone
    //    decides, and without that test it kept the old picture, cut off at
    //    the old height, until the typing stopped, then faded the new one
    //    in over it.
    //  - With no fade, the old picture leaves in the very step the new one
    //    arrives. On a 0 ms timer both were in the page between two steps,
    //    where a frame can show them; sampling from outside misses a gap
    //    that short, so a MutationObserver in the page counts the pictures
    //    after every change to the page.
    for (const [what, from, to, o] of [
      ['made taller, the prompt focused', { width: 1440, height: 700 }, { width: 1440, height: 1400 }, { focused: true }],
      ['made taller, the focus elsewhere', { width: 1440, height: 700 }, { width: 1440, height: 1400 }, { focused: false }],
      ['made wider and shorter, the prompt focused', { width: 1280, height: 1000 }, { width: 1600, height: 800 }, { focused: true }],
      ['made taller while typing in the prompt', { width: 1440, height: 700 }, { width: 1440, height: 1400 }, { focused: true, typing: true }],
    ]) {
      const p = await open({ viewport: from, settle: 900 });
      await ask(p, 'Before resizing');
      // Past the typing hold (2.5 s), as for anyone reading the answer.
      await p.waitForTimeout(3000);
      if (o.focused) await p.focus('#mathis-input'); else await p.evaluate(() => document.activeElement && document.activeElement.blur());
      // A letter typed: the typing hold (2.5 s) starts now.
      if (o.typing) { await p.keyboard.type('a'); await p.waitForTimeout(50); }
      await p.evaluate(() => {
        const count = () => [...document.querySelectorAll('canvas.mn-base')]
          .filter(c => c.isConnected && c.width > 0 && c.style.opacity !== '0').length;
        window.__pics = { max: count(), at: [] };
        window.__picsMO = new MutationObserver(() => {
          const n = count();
          if (n > window.__pics.max) window.__pics.at.push(Math.round(performance.now()));
          window.__pics.max = Math.max(window.__pics.max, n);
        });
        window.__picsMO.observe(document.documentElement, { childList: true, subtree: true });
      });
      const t0 = Date.now();
      await p.setViewportSize(to);
      let two = null, mid = null;
      while (Date.now() - t0 < 1400) {
        const s = await shown(p);
        if (s.visible > 1 && two == null) two = Date.now() - t0;
        // Within the typing hold, and well past the window's own pass (150 ms).
        if (mid == null && Date.now() - t0 >= 1000) mid = s;
        await p.waitForTimeout(20);
      }
      await p.waitForTimeout(1500);
      const end = await shown(p);
      const pics = await p.evaluate(() => { window.__picsMO.disconnect(); return window.__pics; });
      ok(`${what}: never two pictures at once`, two == null, two == null ? '' : `two shown ${two} ms after the resize`);
      ok('  not even between two steps: after every change to the page, one picture in it', pics.max <= 1, JSON.stringify(pics));
      ok(`  a second after the resize, the picture is drawn for the new window (${to.width}×${to.height})`,
        mid && mid.visible === 1 && mid.w === to.width && mid.h === to.height, JSON.stringify(mid));
      ok(`  then one picture, drawn for the new window (${to.width}×${to.height})`, end.visible === 1 && end.w === to.width && end.h === to.height, JSON.stringify(end));
      ok('  and every name on the map is on a neuron in it', end.off.length === 0, JSON.stringify(end.off));
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
  });

  await section('the keyboard in the sheet (900×700, a compact map)', async () => {
    // REGRESSION: choosing in the sheet redrew the row by the prompt, which
    // replaced the Change button the sheet had opened from, so closing it
    // dropped the keyboard focus on <body>.
    const p = await open({ viewport: { width: 900, height: 700 }, settle: 1000 });
    const active = () => p.evaluate(() => {
      const a = document.activeElement;
      if (!a || a === document.body) return 'BODY';
      return (a.classList.contains('mathis-scope') ? 'Change' : (a.className || a.tagName)) + (a.isConnected ? '' : ' (gone)');
    });
    const choose = async name => {
      await p.focus('#mathis-focus .mathis-scope');
      await p.keyboard.press('Enter');
      await p.waitForTimeout(400);
      let at = '';
      for (let i = 0; i < 16 && at !== name; i++) {
        await p.keyboard.press('ArrowRight');
        await p.waitForTimeout(60);
        at = await p.evaluate(() => { const a = document.activeElement; const l = a && a.querySelector && a.querySelector('.mn-label span'); return l ? l.textContent : ''; });
      }
      if (at !== name) await node(p, name).focus();
      await p.waitForTimeout(200);
      const act = p.locator('.mn-card .mn-card-act', { hasText: 'Ask only about ' + name });
      await act.focus();
      await p.keyboard.press('Enter');
      await p.waitForTimeout(300);
    };
    ok('Change opens the sheet', await (async () => { await p.focus('#mathis-focus .mathis-scope'); await p.keyboard.press('Enter'); await p.waitForTimeout(400);
      const open1 = await p.evaluate(() => map._debug.state.sheet === true); await p.keyboard.press('Escape'); await p.waitForTimeout(300); return open1; })());
    ok('  and Escape with nothing chosen gives the focus back to Change', await active() === 'Change', await active());
    await choose('Paving');
    ok('"Ask only about Paving" from the keyboard chooses it', JSON.stringify(await chips(p)) === '["Paving"]', JSON.stringify(await chips(p)));
    await p.keyboard.press('Escape');
    await p.waitForTimeout(300);
    ok('  and Escape gives the focus back to Change, not to the page', await active() === 'Change', await active());
    await choose('Kiewit Pinetree');
    await p.focus('.mn-sheet-head button');
    await p.keyboard.press('Enter');
    await p.waitForTimeout(300);
    ok('Done after a choice gives the focus back to Change too',
      await active() === 'Change' && JSON.stringify(await chips(p)) === '["Paving","Kiewit Pinetree"]', await active() + ' ' + JSON.stringify(await chips(p)));
    // The row is drawn afresh on a resize as well.
    await p.focus('#mathis-focus .mathis-scope');
    await p.setViewportSize({ width: 960, height: 720 });
    await p.waitForTimeout(500);
    ok('a resize while on Change keeps the focus on it', await active() === 'Change', await active());
    await p.focus('#mathis-focus .mathis-chip:has-text("Paving") button');
    await p.setViewportSize({ width: 900, height: 700 });
    await p.waitForTimeout(500);
    ok('  and on a chip\'s ×, keeps it on that chip\'s ×', await p.evaluate(() => {
      const a = document.activeElement;
      return Boolean(a && a.closest('.mathis-chip') && /Paving/.test(a.closest('.mathis-chip').textContent));
    }));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await section('a login with nothing on the map to pick', async () => {
    // REGRESSION: the row by the prompt showed whenever the server said what
    // narrows at all, so a login whose divisions none narrows (Payroll and
    // Scheduler, Executive only) with no library was offered "Change · pick
    // a division on the map", with nothing on the map to pick.
    for (const prof of ['payonly', 'execonly']) {
      const p = await open({ profile: prof, fail: { library: 403 }, hint: '0' });
      ok(prof + ', no library: no row offering a choice by the prompt', !(await rowShown(p)), await p.textContent('#mathis-focus'));
      ok('  and nothing on the map is a toggle', await p.locator('.mn-node:not([hidden])[aria-pressed]').count() === 0);
      ok('  its divisions are still drawn', (await labels(p)).length >= 2, JSON.stringify(await labels(p)));
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
    const q = await open({ profile: 'payonly', hint: '0' });
    const t = await q.textContent('#mathis-focus');
    ok('with a library, the row offers what can be picked (Documents)', await rowShown(q) && /Asking about\s*Everything\s*Change/.test(t), t);
    ok('  and never says to pick a division', !/pick a division|tap a neuron/.test(t), t);
    await click(q, 'Documents');
    ok('  Documents is the choice', JSON.stringify(await chips(q)) === '["Documents"]', JSON.stringify(await chips(q)));
    await close(q);
    const a = await open({ hint: '0' });
    ok('a login with divisions to pick still gets the first-visit hint', /pick a division on the map/.test(await a.textContent('#mathis-focus')), await a.textContent('#mathis-focus'));
    await close(a);
  });

  await section('a slow map file', async () => {
    // REGRESSION: a deferred map ahead of the widget held the whole console
    // until all of it had come (6 s late: the prompt after 6.4 s).
    const p = await open({ neuronsDelay: 3000, noWait: true });
    await p.waitForFunction(() => window.Mathis && document.querySelector('#mathis-module .mathis-hello .mathis-sug'), null, { timeout: 9000 });
    const readyAt = await p.evaluate(() => Math.round(performance.now()));
    ok('the console and its starting questions are there long before a map file 3 s late', readyAt < 1800, readyAt + ' ms');
    ok('  with no map yet', await p.locator('.mn-stage').count() === 0);
    await p.waitForSelector('.mn-layer.mn-ready', { timeout: 9000 });
    await p.waitForTimeout(500);
    ok('once it comes, the map mounts with this login\'s divisions and the row by the prompt',
      (await labels(p)).includes('Turf Management') && await rowShown(p), JSON.stringify(await labels(p)));
    await click(p, 'Turf Management');
    await ask(p, 'After a slow map');
    ok('  and choosing narrows the next question', JSON.stringify(lastPost().focus) === '{"divisions":["turf"]}', JSON.stringify(lastPost().focus));
    ok('  one map only', await p.locator('.mn-stage').count() === 1);
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
    const q = await open({ catalogDelay: 1500, noWait: true });
    await q.waitForSelector('.mn-layer.mn-ready', { timeout: 9000 });
    await q.waitForTimeout(500);
    ok('a map file here before the catalogue mounts once the catalogue answers, once',
      (await labels(q)).includes('Turf Management') && await q.locator('.mn-stage').count() === 1 && await rowShown(q), JSON.stringify(await labels(q)));
    ok('no page errors', q.errors.length === 0, q.errors.join(' | '));
    await close(q);
  });

  await section('a figure on a card and a half-written question', async () => {
    // REGRESSION: a figure's question replaced whatever was in the prompt,
    // and Ctrl+Z could not bring a half-written question back.
    const p = await open();
    const tileOf = async (name, label) => { await hover(p, name); return p.locator('.mn-card.on button.mn-fig', { hasText: label }); };
    await (await tileOf('Turf Management', 'Jobs trending over budget')).click();
    await p.waitForTimeout(200);
    ok('an empty prompt takes the figure\'s question', await p.inputValue('#mathis-input') === 'Which Turf Management jobs are trending over budget?', await p.inputValue('#mathis-input'));
    ok('  and the question is narrowed to its division', JSON.stringify(await chips(p)) === '["Turf Management"]');
    await (await tileOf('Paving', 'Active jobs')).click();
    await p.waitForTimeout(200);
    ok('another figure replaces a question a figure put there, untouched', await p.inputValue('#mathis-input') === 'List the active Paving jobs.', await p.inputValue('#mathis-input'));
    await click(p, 'Everything');
    const draft = 'my half-written question about crew sizes on the';
    await p.fill('#mathis-input', '');
    await p.click('#mathis-input');
    await p.keyboard.type(draft);
    await p.waitForTimeout(2700);       // past the map's typing hold
    await (await tileOf('Turf Management', 'Jobs trending over budget')).click();
    await p.waitForTimeout(200);
    ok('a half-written question of the person\'s own is kept as it is', await p.inputValue('#mathis-input') === draft, await p.inputValue('#mathis-input'));
    ok('  the click still narrows it to the division', JSON.stringify(await chips(p)) === '["Turf Management"]', JSON.stringify(await chips(p)));
    ok('  and the prompt has the focus', await p.evaluate(() => document.activeElement && document.activeElement.id === 'mathis-input'));
    await p.fill('#mathis-input', 'Which Turf Management jobs are trending over budget? and why');
    await (await tileOf('Paving', 'Active jobs')).click();
    await p.waitForTimeout(200);
    ok('a figure\'s question the person went on to edit is theirs: kept too',
      await p.inputValue('#mathis-input') === 'Which Turf Management jobs are trending over budget? and why', await p.inputValue('#mathis-input'));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await section('printing a conversation', async () => {
    // REGRESSION: the print rule hid the prompt and the answer actions but
    // not the row by the prompt, so a printed conversation ended with
    // "Asking about Turf Management × Change".
    const p = await open();
    await click(p, 'Turf Management');
    await ask(p, 'Something to print');
    await p.emulateMedia({ media: 'print' });
    const r = await p.evaluate(() => ({
      row: getComputedStyle(document.getElementById('mathis-focus')).display,
      foot: getComputedStyle(document.querySelector('#mathis-module .mathis-foot')).display,
      map: getComputedStyle(document.querySelector('.mn-stage')).display,
      log: getComputedStyle(document.getElementById('mathis-log')).display,
    }));
    ok('the row by the prompt is not printed', r.row === 'none', JSON.stringify(r));
    ok('  nor the prompt or the map, while the conversation is', r.foot === 'none' && r.map === 'none' && r.log !== 'none', JSON.stringify(r));
    await p.emulateMedia({ media: 'screen' });
    ok('  and on screen the row is back', await rowShown(p));
    await close(p);
  });

  await section('motion: the map\'s own loop, never an endless CSS animation', async () => {
    // REGRESSION: the drift (the whole full-screen picture moved ±2 px over
    // 46 s) and every glow's breathing were endless CSS animations, so the
    // compositor redrew the whole screen at every frame while the map was
    // awake or answering: 87-96% of a core where it composites in software
    // (a blocklisted GPU, a VM, a remote desktop), against the 15 frames a
    // second the map draws. Both are now set on the loop's own frames.
    const p = await open({ settle: 900 });
    const endless = () => p.evaluate(() => document.getAnimations().filter(a => {
      const t = a.effect && a.effect.getTiming ? a.effect.getTiming() : {};
      return a.playState === 'running' && t.iterations === Infinity;
    }).map(a => a.animationName || a.id || 'animation'));
    const light = () => p.evaluate(() => [...document.querySelectorAll('.mn-glow:not(.core)>i')].map(i => getComputedStyle(i).opacity).join(','));
    // A cell's halo: none at rest on the white page (only a hovered or chosen
    // cell, and the core while an answer comes, has one).
    const halos = () => p.evaluate(() => [...document.querySelectorAll('.mn-glow:not(.core)')].map(g => getComputedStyle(g).opacity).join(','));
    const drift = () => p.evaluate(() => getComputedStyle(document.querySelector('.mn-drifter')).transform);
    await p.mouse.move(700, 450);
    await p.waitForTimeout(300);
    const e0 = await endless();
    ok('awake on the empty console, no endless animation runs', e0.length === 0, JSON.stringify(e0));
    const l0 = await light(), d0 = await drift(), h0 = await halos();
    // REGRESSION (white page, 2026-12-16): sampled 2.4 s apart, before the
    // drift (in whole device pixels since the white page) had crossed one
    // pixel; it crosses its first about 6 s after the page opens. Sampled
    // over 6.8 s now, the pointer kept moving so the map stays awake.
    for (let i = 0; i < 8; i++) { await p.mouse.move(700 + i * 7, 450); await p.waitForTimeout(850); }
    const l1 = await light(), d1 = await drift(), h1 = await halos();
    // The white page has no halo at rest (round 2 of its design): none shows,
    // and none breathes. The core's pulse while an answer comes is below.
    ok('  and no glow at rest shows or breathes', l0 !== '' && l0 === l1 && /^0(,0)*$/.test(h0) && h0 === h1,
      h0.slice(0, 40) + ' | ' + l0.slice(0, 40) + ' | ' + l1.slice(0, 40));
    ok('  and the picture still drifts', d0 !== d1 && d1 !== 'none', d0 + ' → ' + d1);
    ok('  in whole device pixels only (never a fraction that resamples the picture)', await p.evaluate(() => {
      const m = new DOMMatrix(getComputedStyle(document.querySelector('.mn-drifter')).transform);
      const k = window.devicePixelRatio || 1;
      return Number.isInteger(Math.round(m.e * k * 1000) / 1000) && Number.isInteger(Math.round(m.f * k * 1000) / 1000);
    }));
    ok('  within the design\'s ±2 px', await p.evaluate(() => { const m = new DOMMatrix(getComputedStyle(document.querySelector('.mn-drifter')).transform); return Math.abs(m.e) <= 2.01 && Math.abs(m.f) <= 2.01; }));
    await p.click('#mathis-input');
    await p.keyboard.type('held', { delay: 60 });
    const t0 = await light();
    await p.keyboard.type(' still', { delay: 200 });
    ok('typing holds the glows where they are', await light() === t0);
    await p.fill('#mathis-input', '');
    S.answerMs = 1600;
    await p.fill('#mathis-input', 'While it answers');
    await p.keyboard.press('Enter');
    await p.waitForTimeout(500);
    const e1 = await endless();
    const c0 = await p.evaluate(() => getComputedStyle(document.querySelector('.mn-glow.core>i')).opacity);
    await p.waitForTimeout(400);
    const c1 = await p.evaluate(() => getComputedStyle(document.querySelector('.mn-glow.core>i')).opacity);
    ok('while an answer arrives, no endless animation either', e1.length === 0, JSON.stringify(e1));
    ok('  and the core still pulses', c0 !== c1, c0 + ' → ' + c1);
    await p.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 8000 });
    await p.waitForTimeout(400);
    ok('  then rests', await p.evaluate(() => getComputedStyle(document.querySelector('.mn-glow.core>i')).opacity) === '1');
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 9. The core drawn as a brain (2026-12-17) ──────────────────────────
  // The owner, circling the Everything neuron on the home screen: "where the
  // everything neuron on, make that a brain". Held in the page's own pixels,
  // in a screenshot of the core's place above its name (brainPixels): the
  // cell it was is a body 30-45 px across, nothing drawn in it but its
  // nucleus, with branches.
  await section('the core drawn as a brain', async () => {
    const dec = await browser.newPage();
    const nameAt = p => p.evaluate(() => {
      const e = document.querySelector('.mn-node.core:not([hidden]) .mn-label');
      if (!e) return null;
      const r = e.getBoundingClientRect();
      return { x: r.left + r.width / 2, t: r.top };
    });
    // Measured over `up` px above the name and `reach` px either side of it.
    const brainAt = async (p, k, reach, up) => {
      const name = await nameAt(p);
      if (!name) return { w: 0, h: 0, area: 0, name: null };
      const clip = { x: Math.round(name.x - reach), y: Math.round(name.t - up), width: 2 * reach, height: up - 2 };
      const m = await dec.evaluate(brainPixels, [(await p.screenshot({ clip })).toString('base64'), k]);
      if (m.row) { m.row.y += clip.y; m.row.l += clip.x; m.row.r += clip.x; }
      if (m.box) { m.box.l += clip.x; m.box.r += clip.x; m.box.t += clip.y; m.box.b += clip.y; }
      m.name = name;
      return m;
    };
    const say = m => JSON.stringify({ w: m.w, h: m.h, area: m.area, folds: m.foldRows, inL: m.foldL, inR: m.foldR, inkL: m.inkL, inkR: m.inkR, sharp: m.sharp, off: m.off, offs: m.offs });
    // Every wire that ends on the core, against the name's box (2 px round it).
    const underName = p => p.evaluate(() => {
      const P = map._debug.state.plan, st = document.querySelector('.mn-stage').getBoundingClientRect();
      const e = document.querySelector('.mn-node.core:not([hidden]) .mn-label').getBoundingClientRect();
      const l = e.left - st.left - 2, r = e.right - st.left + 2, t = e.top - st.top - 2, b = e.bottom - st.top + 2;
      return P.links.filter(L => L.b === 'core' && P.paths[L.a] && P.paths[L.a].pts.some(q => q.x > l && q.x < r && q.y > t && q.y < b)).map(L => L.a);
    });
    const LAYOUTS = [
      { name: 'home on a wide desk at 2x (1834×860)', viewport: { width: 1834, height: 860 }, dsf: 2, reach: 110, up: 190, w: 100, h: 45, area: 3000, click: true },
      { name: 'home on a desk at 1x (1440×900)', viewport: { width: 1440, height: 900 }, dsf: 1, reach: 95, up: 160, w: 100, h: 45, area: 3000 },
      { name: 'the ring on a phone at 2x (390×844)', viewport: { width: 390, height: 844 }, mobile: true, dsf: 2, reach: 55, up: 80, w: 46, h: 24, area: 900 },
      { name: 'the ring at 700×900', viewport: { width: 700, height: 900 }, dsf: 1, reach: 60, up: 95, w: 46, h: 24, area: 900 },
    ];
    for (const L of LAYOUTS) {
      const p = await open({ viewport: L.viewport, dsf: L.dsf, mobile: L.mobile, settle: 900 });
      await away(p);
      const m = await brainAt(p, L.dsf, L.reach, L.up);
      ok(L.name + ': Everything is drawn as a brain, not a cell: a filled outline ' + L.w + '+ px across, ' + L.h + '+ deep, over its name',
        m.w >= L.w && m.h >= L.h && m.area >= L.area, say(m));
      ok('  its folds drawn inside the outline, in the front half and the back (a cell holds only its nucleus)',
        m.foldRows >= 0.5 && m.foldL >= 8 && m.foldR >= 8, say(m));
      ok('  its ink in both halves', Math.min(m.inkL, m.inkR) >= 0.3 * (m.inkL + m.inkR) && m.inkL + m.inkR > 0, say(m));
      if (L.dsf === 2) ok('  crisp at 2x: its outline is full ink within 1.5 px of its edge, not a blur', m.sharp >= 0.8, say(m));
      ok('  in the map\'s greens only (ink, wires and a pale fill of the same hue; no violet, no new colour)', m.off === 0 && m.w > 0, say(m));
      const under = await underName(p);
      ok('  no wire runs under its name: the wires end on the brain', under.length === 0, JSON.stringify(under));
      ok('  no halo at rest', await p.evaluate(() => Number(getComputedStyle(document.querySelector('.mn-glow.core')).opacity) < 0.02));
      if (L.click && m.row) {
        const turf = async () => { if (JSON.stringify(await chips(p)) !== '["Turf Management"]') await click(p, 'Turf Management'); };
        // Points on the brain well off its middle (60 px), on its frontal lobe
        // and on its back: past the cell's button, which reached only as far
        // as its name (40 px either side).
        for (const [where, dx] of [['its frontal lobe', -1], ['its back', 1]]) {
          await turf();
          const before = JSON.stringify(await chips(p));
          await away(p);
          await p.mouse.click(m.name.x + dx * 0.6 * L.w, m.row.y);
          await p.waitForTimeout(150);
          ok('  a click on ' + where + ' (' + Math.round(dx * 0.6 * L.w) + ' px from its middle) is a click on Everything: the focus clears',
            before === '["Turf Management"]' && (await chips(p)).length === 0 && JSON.stringify(await pressed(p)) === '["Everything"]',
            before + ' → ' + JSON.stringify(await chips(p)));
        }
        await p.evaluate(() => document.activeElement && document.activeElement.blur());
        await away(p);
        await p.waitForTimeout(300);
        await p.mouse.move(m.name.x + 0.6 * L.w - 6, m.row.y);
        await p.mouse.move(m.name.x + 0.6 * L.w, m.row.y);
        await p.waitForTimeout(300);
        ok('  hovering its back shows Everything\'s card', /^Everything/.test(await cardText(p)), (await cardText(p)).slice(0, 60));
        await turf();
        const held = JSON.stringify(await chips(p));
        await node(p, 'Everything').focus();
        await p.keyboard.press('Enter');
        await p.waitForTimeout(150);
        ok('  Enter on it clears the focus too', held === '["Turf Management"]' && (await chips(p)).length === 0 && JSON.stringify(await pressed(p)) === '["Everything"]',
          held + ' → ' + JSON.stringify(await chips(p)));
        await away(p);
        const again = await brainAt(p, L.dsf, L.reach, L.up);
        ok('  and the brain is still drawn after choosing and clearing', again.w >= L.w && again.foldRows >= 0.5, say(again));
        const endless = await p.evaluate(() => document.getAnimations().filter(a => a.playState === 'running' && a.effect && a.effect.getTiming().iterations === Infinity).length);
        ok('  nothing animates at rest: no endless animation, no halo', endless === 0
          && await p.evaluate(() => Number(getComputedStyle(document.querySelector('.mn-glow.core')).opacity) < 0.02), String(endless));
      }
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }

    // REGRESSION (found by the verifier, 2026-12-17): a short phone or one on
    // its side gets the faded backdrop (no ring, no names), centred on the
    // room above the greeting. The brain, deeper than the cell it replaced,
    // sat 3 px into the heading at 390×664, 11-18 px on smaller phones and
    // wholly under it on its side (49 px). It now rises clear of the
    // heading's words, under the bar, the neurons kept clear of it.
    for (const vp of [{ width: 390, height: 664 }, { width: 375, height: 667 }, { width: 360, height: 640 }, { width: 844, height: 390 }]) {
      const q = await open({ viewport: vp, mobile: true, settle: 900 });
      await away(q);
      const g = await q.evaluate(() => {
        const P = map._debug.state.plan, st = document.querySelector('.mn-stage').getBoundingClientRect();
        const b = P.geo.core && P.geo.core.brain;
        const h2 = document.querySelector('#mathis-module .mathis-hello h2'), rg = document.createRange();
        rg.selectNodeContents(h2);
        const ink = rg.getClientRects()[0], bar = document.querySelector('.bar').getBoundingClientRect();
        // Every other neuron's cell against the brain's box.
        const hits = !b ? [] : P.shown.filter(id => id !== 'core' && P.pos[id]).filter(id => {
          const p = P.pos[id];
          return p.x + p.r > b.cx - b.s && p.x - p.r < b.cx + b.s && p.y + p.r > b.cy - b.h / 2 && p.y - p.r < b.cy + b.h / 2;
        });
        return { backdrop: P.compact && !P.ring && !P.sheet, brain: Boolean(b), top: b ? st.top + b.cy - b.h / 2 : null, bottom: b ? st.top + b.cy + b.h / 2 : null,
          ink: ink.top, bar: bar.bottom, wires: P.links.filter(L => L.b === 'core').length, hits };
      });
      const gap = g.bottom == null ? null : +(g.ink - g.bottom).toFixed(1);
      ok('the faded backdrop on a phone (' + vp.width + '×' + vp.height + '): the brain clear of the heading\'s words, under the bar, wired, no neuron on it',
        g.backdrop && g.brain && gap >= 3 && g.top >= g.bar + 4 && g.wires >= 1 && g.hits.length === 0, JSON.stringify(Object.assign({ gap }, g)));
      ok('  no page or console errors', q.errors.length === 0, q.errors.join(' | '));
      await close(q);
    }

    // Reduced motion: the same brain, in the one still frame.
    const r = await open({ reduced: true, settle: 900 });
    await away(r);
    const rm = await brainAt(r, 1, 95, 160);
    ok('reduced motion: the brain is drawn in the still frame', rm.w >= 100 && rm.foldRows >= 0.5 && rm.off === 0, say(rm));
    await close(r);

    // A conversation: the core is the dot of the "● Mathis" mark, as before,
    // and no brain is drawn anywhere (only the map's own canvases shown).
    const t = await open({ settle: 900 });
    await ask(t, 'How many active jobs?');
    await t.waitForTimeout(900);
    const dot = await t.evaluate(() => {
      const P = map._debug.state.plan, c = P.pos.core, st = document.querySelector('.mn-stage').getBoundingClientRect();
      const m = document.querySelector('.bar .mark').getBoundingClientRect();
      return { mode: P.mode, x: c.x + st.left, y: c.y + st.top, r: c.r, mark: { l: m.left, r: m.right, t: m.top, b: m.bottom } };
    });
    ok('in a conversation the core is the dot of the "● Mathis" mark, still a dot',
      dot.mode === 'talk' && dot.x >= dot.mark.l && dot.x <= dot.mark.l + 12 && dot.y >= dot.mark.t && dot.y <= dot.mark.b && dot.r <= 6, JSON.stringify(dot));
    await t.addStyleTag({ content: 'body.__map-only *{visibility:hidden!important}body.__map-only .mn-stage,body.__map-only .mn-stage *{visibility:visible!important}' });
    await t.evaluate(() => document.body.classList.add('__map-only'));
    await t.waitForTimeout(100);
    const whole = await dec.evaluate(brainPixels, [(await t.screenshot()).toString('base64'), 1]);
    ok('  and no brain is drawn anywhere on the map: nothing filled wider than a cell\'s body', whole.w > 0 && whole.w < 46, say(whole));
    ok('  no page or console errors', t.errors.length === 0, t.errors.join(' | '));
    await close(t);

    // While an answer comes, in the sheet over the conversation (900×700):
    // the core's flare spreads over the whole brain, then rests.
    const b = await open({ viewport: { width: 900, height: 700 }, answerMs: 3200, settle: 900 });
    await b.click('#mathis-input');
    await b.fill('#mathis-input', 'While it answers');
    await b.keyboard.press('Enter');
    await b.waitForTimeout(500);
    await b.evaluate(() => map.openSheet());
    await b.waitForTimeout(700);
    await b.evaluate(() => document.activeElement && document.activeElement.blur());
    await away(b);
    const glow = () => b.evaluate(() => {
      const g = document.querySelector('.mn-glow.core'), r = g.getBoundingClientRect();
      return { busy: g.classList.contains('busy'), o: Number(getComputedStyle(g).opacity), i: getComputedStyle(g.firstElementChild).opacity,
        l: r.left, r: r.right, t: r.top, b: r.bottom, answering: map._debug.state.busy === true };
    });
    const g0 = await glow();
    // The brain under the flare: read with the halos hidden for the shot.
    const veil = await b.addStyleTag({ content: '.mn-glows{visibility:hidden!important}' });
    const bm = await brainAt(b, 1, 60, 90);
    await veil.evaluate(e => e.remove());
    await b.waitForTimeout(350);
    const g1 = await glow();
    ok('while an answer comes, the brain is drawn in the sheet and flares',
      g0.answering && g0.busy && g0.o > 0.3 && bm.w >= 46 && bm.h >= 24 && bm.foldRows >= 0.5 && bm.off === 0, JSON.stringify(g0) + ' ' + say(bm));
    ok('  the flare spreads over the whole brain (its outline inside the flare)', Boolean(bm.box) && g0.l <= bm.box.l && g0.r >= bm.box.r && g0.t <= bm.box.t && g0.b >= bm.box.b,
      JSON.stringify([g0.l, g0.r, g0.t, g0.b].map(Math.round)) + ' vs ' + JSON.stringify(bm.box));
    ok('  and pulses', g0.i !== g1.i, g0.i + ' → ' + g1.i);
    await b.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 8000 });
    await b.waitForTimeout(600);
    const g2 = await glow();
    const endless = await b.evaluate(() => document.getAnimations().filter(a => a.playState === 'running' && a.effect && a.effect.getTiming().iterations === Infinity).length);
    ok('  then rests: the flare stops, nothing endless runs', !g2.answering && !g2.busy && g2.i === '1' && endless === 0, JSON.stringify(g2) + ' endless ' + endless);
    ok('  no page or console errors', b.errors.length === 0, b.errors.join(' | '));
    await close(b);
    await dec.close();
  });

  // ── 10. Never over a conversation ─────────────────────────────────────
  // REGRESSION (build 1's preview a1, 2026-12-17): with a change card on
  // screen the empty console's brain and its wires lay over "Here is the
  // change. Nothing is saved until you confirm." and across the card. The
  // empty console's picture stayed under the conversation's while that one
  // faded in (and while it was first drawn), and nothing kept it from the
  // column. Since n6 the stage lays a white band over the column and its
  // gutter the moment a conversation opens, the empty console's picture and
  // "Everything" go at once, and the names over the page are cut off 4 px
  // from the column while they glide to their new places.
  // Read from the page's own pixels: the page's content hidden, what the map
  // alone paints inside every message, card, table, the row by the prompt
  // and the prompt must be white, at the moment of asking, while the answer
  // arrives, after it, scrolled, and on opening a conversation from
  // History; on 1280, 1440 and 1920 px desks and a 390 px phone. New brings
  // the empty console, brain and all, back without a reload.
  await section('the map never draws over a conversation', async () => {
    const CHAT = '#mathis-log .mathis-msg, #mathis-log .mathis-card, #mathis-log .mathis-needs, #mathis-log .mathis-wrap, #mathis-focus, #mathis-input, #mathis-send';
    // (Hidden at once: a drawer that is sliding shut has a visibility
    // transition of its own, which would keep it, and its shadow, showing.)
    const HIDE = 'body.__no-page > :not(.mn-stage):not(.mn-layer):not(.mn-card):not(.mn-tipcard),' +
      'body.__no-page > :not(.mn-stage):not(.mn-layer):not(.mn-card):not(.mn-tipcard) *{visibility:hidden!important;transition:none!important}';
    // What the map paints inside the chat's boxes, everything frozen for the
    // moment of the shot (the canvases' fade is a CSS transition).
    async function overChat(p, what) {
      await p.evaluate(() => document.getAnimations().forEach(a => a.pause()));
      const boxes = await p.evaluate(sel => {
        const log = document.getElementById('mathis-log'), lr = log.getBoundingClientRect();
        const W = innerWidth, H = innerHeight;
        return [...document.querySelectorAll(sel)].map(e => {
          const r = e.getBoundingClientRect(), inLog = log.contains(e);
          const l = Math.max(0, r.left, inLog ? lr.left : 0), t = Math.max(0, r.top, inLog ? lr.top : 0);
          const rr = Math.min(W, r.right, inLog ? lr.right : W), b = Math.min(H, r.bottom, inLog ? lr.bottom : H);
          return rr - l >= 2 && b - t >= 2 && getComputedStyle(e).visibility !== 'hidden' ? { l, t, r: rr, b, c: e.className || e.id } : null;
        }).filter(Boolean);
      }, CHAT);
      const tag = await p.addStyleTag({ content: HIDE });
      await p.evaluate(() => document.body.classList.add('__no-page'));
      const shot = (await p.screenshot()).toString('base64');
      await p.evaluate(() => document.body.classList.remove('__no-page'));
      await tag.evaluate(e => e.remove());
      const res = await p.evaluate(async ([b64, boxes]) => {
        const img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = 'data:image/png;base64,' + b64; });
        const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
        const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
        const k = img.width / innerWidth, d = x.getImageData(0, 0, img.width, img.height).data;
        let painted = 0, where = '';
        boxes.forEach(bx => {
          for (let j = Math.ceil(bx.t * k); j < Math.floor(bx.b * k); j++) for (let i = Math.ceil(bx.l * k); i < Math.floor(bx.r * k); i++) {
            const o = (j * img.width + i) * 4;
            if (Math.min(d[o], d[o + 1], d[o + 2]) < 245) { painted++; if (!where) where = bx.c + ' @' + Math.round(i / k) + ',' + Math.round(j / k) + ' ' + [d[o], d[o + 1], d[o + 2]].join(); }
          }
        });
        return { painted, where, boxes: boxes.length };
      }, [shot, boxes]);
      await p.evaluate(() => document.getAnimations().forEach(a => a.play()));
      return res;
    }
    const VIEWS = [
      { name: '1280×900', viewport: { width: 1280, height: 900 } },
      { name: '1440×900', viewport: { width: 1440, height: 900 } },
      { name: '1920×1080', viewport: { width: 1920, height: 1080 } },
      { name: 'a 390×844 phone', viewport: { width: 390, height: 844 }, mobile: true },
    ];
    const Q = 'Make a turf PO to Acme Aggregates for 40 tons of riprap on Riverside Complex under Stone Base, delivered 12/22 at $30 a ton';
    for (const V of VIEWS) {
      // Asked as soon as the console is up: the conversation's picture has
      // not been drawn ahead yet, so it is drawn (a long task) and faded in.
      const p = await open({ viewport: V.viewport, mobile: V.mobile, answerMs: 2600, settle: 150 });
      await p.click('#mathis-input');
      await p.fill('#mathis-input', Q);
      await p.keyboard.press('Enter');
      await p.waitForSelector('#mathis-log .mathis-msg.me');
      const at = [];
      at.push(['as it is asked', await overChat(p)]);
      await p.waitForTimeout(250);
      at.push(['a quarter second on', await overChat(p)]);
      await p.waitForTimeout(450);
      at.push(['while the answer arrives', await overChat(p)]);
      await p.waitForFunction(() => window.Mathis && !window.Mathis.busy(), null, { timeout: 8000 });
      await p.waitForTimeout(900);
      at.push(['once it has come', await overChat(p)]);
      S.answerMs = 300;
      for (const q of ['Which jobs are over budget?', 'And the ones behind on production?', 'How many active jobs?']) await ask(p, q);
      await p.waitForTimeout(700);
      await p.evaluate(() => { const l = document.getElementById('mathis-log'); l.scrollTop = Math.round((l.scrollHeight - l.clientHeight) * 0.4); });
      await p.waitForTimeout(150);
      at.push(['a long conversation, scrolled', await overChat(p)]);
      await p.mouse.move(V.viewport.width / 2, V.viewport.height / 2);
      await p.mouse.wheel(0, 260);
      await p.waitForTimeout(60);
      at.push(['  and while it scrolls', await overChat(p)]);
      for (const [when, r] of at) ok(V.name + ': nothing of the map over the chat ' + when, r.boxes > 0 && r.painted === 0, JSON.stringify(r));
      const band = await p.evaluate(() => {
        const b = document.querySelector('.mn-stage .mn-band'), r = b && b.getBoundingClientRect(), cs = b && getComputedStyle(b);
        const col = document.getElementById('mathis-input').getBoundingClientRect();
        return b ? { shown: cs.display !== 'none', bg: cs.backgroundColor, l: r.left, r: r.right, colL: col.left, colR: col.right, last: b === b.parentNode.lastElementChild } : null;
      });
      ok('  the column\'s white band is over the whole picture, the column and its gutter inside it', band && band.shown && band.bg === 'rgb(255, 255, 255)' && band.last
        && band.l <= Math.max(0, band.colL - 10) && band.r >= Math.min(V.viewport.width, band.colR + 10), JSON.stringify(band));
      // History: a conversation opened from the drawer.
      await p.click('#mathis-input');
      await p.evaluate(() => window.Mathis.newThread());
      await p.waitForTimeout(900);
      const home = await p.evaluate(() => ({ talk: document.querySelector('.mn-stage').classList.contains('mn-talk'),
        band: getComputedStyle(document.querySelector('.mn-band')).display, mode: map.mode(), core: map._debug.state.plan && map._debug.state.plan.mode }));
      ok('  New: the empty console again, no band, without a reload', !home.talk && home.band === 'none' && home.mode === 'home' && home.core === 'home', JSON.stringify(home));
      if (!V.mobile) {
        const brain = await p.evaluate(() => { const b = map._debug.state.plan.pos.core; return Boolean(b && b.bw); });
        ok('  and the brain is back at its centre', brain);
      }
      await p.click('#openHistory');
      await p.waitForSelector('.t-open');
      await p.locator('.t-open').first().click();
      await p.waitForSelector('#mathis-log .mathis-msg.me');
      const opened = await overChat(p);
      await p.waitForTimeout(900);
      const settled = await overChat(p);
      ok('  a conversation opened from History: nothing over it, at once and after', opened.boxes > 0 && opened.painted === 0 && settled.painted === 0,
        JSON.stringify([opened, settled]));
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
  });

  // ── 11. Found by the verifier (console-green, 2026-12-18) ──────────────
  // REGRESSION: the green console still drew two division cells in purple
  // (Quarry #7c3aed and Purchase Orders #4f46e5: their nucleus, pale cell,
  // outline, halo and the dot by the name). The owner's rule is "accents
  // are green, never purple". Read from the map's own pixels (the page
  // hidden) and from every colour its names carry, for a login that holds
  // both, on the empty console and in a conversation.
  const PURPLE = (r, g, b) => {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (d < 24 || mn > 235) return false;
    let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
    const l = (mx + mn) / 510, sat = d / 255 / (1 - Math.abs(2 * l - 1));
    return h >= 235 && h <= 300 && sat >= 0.25;
  };
  await section('no purple anywhere on the map', async () => {
    // (The effects canvas hidden too: a moving spark of one colour over a
    // cell of another mixes, for a frame, into any hue at all.)
    const mapOnly = 'body.__map-only *{visibility:hidden!important}' +
      'body.__map-only .mn-stage,body.__map-only .mn-stage *,body.__map-only .mn-layer,body.__map-only .mn-layer *{visibility:visible!important}' +
      'body.__map-only .mn-stage canvas.mn-fx{visibility:hidden!important}';
    const purplePx = async p => {
      const tag = await p.addStyleTag({ content: mapOnly });
      await p.evaluate(() => document.body.classList.add('__map-only'));
      const b64 = (await p.screenshot()).toString('base64');
      await p.evaluate(() => document.body.classList.remove('__map-only'));
      await tag.evaluate(e => e.remove());
      return p.evaluate(async ([b64, fn]) => {
        const isPurple = new Function('return ' + fn)();
        const img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = 'data:image/png;base64,' + b64; });
        const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
        const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
        const d = x.getImageData(0, 0, c.width, c.height).data;
        let n = 0, at = '';
        for (let o = 0; o < d.length; o += 4) if (isPurple(d[o], d[o + 1], d[o + 2])) { n++; if (!at) at = ((o / 4) % c.width) + ',' + Math.floor(o / 4 / c.width) + ' ' + [d[o], d[o + 1], d[o + 2]].join(); }
        return { n, at };
      }, [b64, PURPLE.toString()]);
    };
    const tints = p => p.evaluate(fn => {
      const isPurple = new Function('return ' + fn)();
      const out = [];
      map._debug.state.nodes.forEach(n => { if (n.hue && isPurple(n.hue[0], n.hue[1], n.hue[2])) out.push(n.name + ' ' + n.hue.join()); });
      document.querySelectorAll('.mn-label i').forEach(i => {
        const m = getComputedStyle(i).backgroundColor.match(/\d+/g).map(Number);
        if (isPurple(m[0], m[1], m[2])) out.push(i.parentNode.textContent + ' ' + m.join());
      });
      return out;
    }, PURPLE.toString());
    const p = await open({ viewport: { width: 1440, height: 900 }, settle: 900 });
    await away(p);
    const held = await labels(p);
    ok('(the login holds Quarry and Purchase Orders, both on the map)', held.includes('Quarry') && held.includes('Purchase Orders'), JSON.stringify(held));
    const homeT = await tints(p), homePx = await purplePx(p);
    ok('the empty console: no division, hub or name dot is purple', homeT.length === 0, homeT.join(' | '));
    ok('  and the map paints no purple pixel', homePx.n === 0, JSON.stringify(homePx));
    await hover(p, 'Quarry');
    const hovered = await purplePx(p);
    ok('  nor with Quarry hovered (its halo and card)', hovered.n === 0 && (await cardText(p)).startsWith('Quarry'), JSON.stringify(hovered));
    await ask(p, 'How many active jobs?');
    await p.waitForTimeout(900);
    await away(p);
    const talkPx = await purplePx(p);
    ok('in a conversation: no purple pixel either', talkPx.n === 0, JSON.stringify(talkPx));
    ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // REGRESSION: in a conversation on a 1000-1010 px desk a figure line wider
  // than its margin was centred between its bounds, which put its left end
  // 6-8 px into the column's strip, and the layer's clip cut "300 loads this
  // week" through its first digit. Since then the layer is cut off 4 px from
  // the column (LABEL_GAP), and a line wider than its margin goes to the
  // screen's edge and into the gutter only as far as it must.
  await section('names and figure lines beside a conversation on a narrow desk', async () => {
    for (const w of [1000, 1008, 1024, 1100]) {
      const p = await open({ viewport: { width: w, height: 800 }, settle: 700 });
      await ask(p, 'How many active jobs?');
      await p.waitForTimeout(1200);
      const r = await p.evaluate(() => {
        const band = document.querySelector('.mn-band').getBoundingClientRect();
        // Where the layer is cut off, read from its own clip-path.
        const cp = getComputedStyle(document.querySelector('.mn-layer')).clipPath, half = Number((cp.match(/50% - ([\d.]+)px/) || [])[1]);
        const cut = { left: innerWidth / 2 - half, right: innerWidth / 2 + half };
        const out = [], off = [], gutter = [];
        let n = 0;
        document.querySelectorAll('.mn-layer .mn-node:not([hidden]) .mn-label, .mn-layer .mn-node:not([hidden]) .mn-line').forEach(q => {
          const node = q.closest('.mn-node');
          if (getComputedStyle(node).visibility === 'hidden' || !q.textContent.trim()) return;
          const b = q.getBoundingClientRect();
          if (!b.width) return;
          n++;
          const into = Math.min(b.right, cut.right) - Math.max(b.left, cut.left);
          if (into > 0.5) out.push(q.textContent.trim() + ' ' + into.toFixed(1) + ' px into the clipped strip');
          // One that fits its margin beside the gutter stays out of it.
          const fits = b.width <= band.left - 8 + 0.5;
          if (fits && Math.min(b.right, band.right) - Math.max(b.left, band.left) > 0.5) gutter.push(q.textContent.trim());
          // Its words (not its padding) on the screen.
          const rg = document.createRange(); rg.selectNodeContents(q);
          const t = rg.getBoundingClientRect();
          if (t.left < -0.5 || t.right > innerWidth + 0.5) off.push(q.textContent.trim() + ' ' + Math.round(t.left) + '..' + Math.round(t.right));
        });
        return { mode: map._debug.state.plan.mode, compact: map._debug.state.plan.compact, n, band: [band.left, band.right], cut: [cut.left, cut.right], out, off, gutter };
      });
      ok(w + '×800, a conversation: no name or figure line reaches the strip the layer is cut at, so none is cut',
        r.mode === 'talk' && !r.compact && r.n >= 8 && r.cut[0] > 0 && r.cut[0] >= r.band[0] - 0.5 && r.out.length === 0, JSON.stringify(r));
      ok('  and every one\'s words are on the screen', r.off.length === 0, JSON.stringify(r.off));
      ok('  one that fits beside the gutter stays out of it', r.gutter.length === 0, JSON.stringify(r.gutter));
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
  });

  // REGRESSION: the hover card was kept 12 px from the column (the band's
  // gutter) instead of the 6 px it had kept, so at 1440 in a conversation
  // Turf Management's card found no place and hovering it showed nothing.
  // The card is not part of the picture: no band under it, not clipped.
  await section('a division\'s card beside a conversation at 1440', async () => {
    const p = await open({ viewport: { width: 1440, height: 820 }, settle: 800 });
    await ask(p, 'How many active jobs?');
    await p.waitForTimeout(1200);
    await hover(p, 'Turf Management');
    const r = await p.evaluate(() => {
      const c = document.querySelector('.mn-card.on'), m = (innerWidth - 760) / 2;
      if (!c) return null;
      const b = c.getBoundingClientRect();
      return { l: b.left, r: b.right, t: b.top, b: b.bottom, colL: m, colR: innerWidth - m, text: c.textContent.slice(0, 30) };
    });
    ok('hovering Turf Management shows its card', Boolean(r) && /^Turf Management/.test(r.text), JSON.stringify(r));
    ok('  clear of the column', Boolean(r) && (r.r <= r.colL - 6 || r.l >= r.colR + 6) && r.l >= 6 && r.r <= 1434, JSON.stringify(r));
    ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // REGRESSION: on the first question the empty console's picture stayed
  // up, at full strength, under the column's band until the conversation's
  // picture had faded in over it, so for about 0.6 s its wires stopped
  // sharp at the band's edge and its cells lay beside the new ones
  // (after-6-asking). It now goes at once, with the band.
  await section('the empty console\'s picture goes on the first question', async () => {
    const p = await open({ viewport: { width: 1280, height: 900 }, settle: 900 });
    await p.evaluate(() => { window.__homeCv = map._debug.state.base && map._debug.state.base.cv; });
    await p.click('#mathis-input');
    await p.fill('#mathis-input', 'How many active jobs?');
    await p.keyboard.press('Enter');
    await p.waitForSelector('#mathis-log .mathis-msg.me');
    const r = await p.evaluate(() => {
      const c = window.__homeCv;
      return { had: Boolean(c), attached: Boolean(c && c.isConnected), opacity: c ? Number(getComputedStyle(c).opacity) : null, mode: map.mode(),
        band: getComputedStyle(document.querySelector('.mn-band')).display };
    });
    ok('as the question appears, the empty console\'s picture is gone, with the band up', r.had && r.mode === 'talk' && r.band === 'block' && (!r.attached || r.opacity === 0), JSON.stringify(r));
    await p.waitForFunction(() => window.Mathis && !window.Mathis.busy(), null, { timeout: 8000 });
    await p.waitForTimeout(900);
    const shown = await p.evaluate(() => { const c = map._debug.state.base.cv; return { o: Number(getComputedStyle(c).opacity), attached: c.isConnected, mode: map._debug.state.plan.mode }; });
    ok('  and the conversation\'s picture is up, at full strength', shown.o === 1 && shown.attached && shown.mode === 'talk', JSON.stringify(shown));
    // New, then a conversation and straight back before its picture is up:
    // the empty console's picture, faded out, comes back.
    await p.evaluate(() => window.Mathis.newThread());
    await p.waitForTimeout(900);
    await p.evaluate(() => { map.setMode('talk'); map.setMode('home'); });
    await p.waitForTimeout(900);
    const back = await p.evaluate(() => { const S = map._debug.state, c = S.base.cv; return { o: Number(getComputedStyle(c).opacity), attached: c.isConnected, mode: S.plan.mode, brain: Boolean(S.plan.pos.core && S.plan.pos.core.bw) }; });
    ok('  to a conversation and straight back: the empty console\'s picture is shown again', back.o === 1 && back.attached && back.mode === 'home' && back.brain, JSON.stringify(back));
    ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
