#!/usr/bin/env node
'use strict';
/**
 * The Mathis page's site plan (mathis-neurons.js), in a real browser,
 * mounted by the page itself (mathis.html) over the real widget (mathis.js).
 *
 * Run: node scripts/test-mathis-neurons-page.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *
 * What it holds the page to:
 *   - one work area per division THIS LOGIN HOLDS, from the catalogue, and
 *     no other division named anywhere on the page; a field-only login gets
 *     no division work areas, no Documents and no scope row, and asks for neither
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
 *     choosing; an older server (no `narrows`) gets no chips either; the
 *     m16 and m17 widgets still cached (b5a1c2e's and 103ea23's) work under
 *     today's page and map, the m17 one under its own page too, and never
 *     claim 'multi' (cards of several records), which today's widget does;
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
 *     no endless CSS animation runs (the loop runs the trucks, and stops);
 *   - the core drawn as the site office (section 9; the owner: "i would
 *     want this to be a construction design"), read from the page's own
 *     pixels: on home at 2x and 1x and on the ring (a phone at 2x, 700 px),
 *     a fenced yard over its name, a trailer under the app's green band
 *     with the bar's hard hat, crisp at 2x, no violet, no road under its
 *     name; a click or a hover on the yard well off its middle is
 *     Everything, Enter on it clears the focus; on a 360-393 px Android
 *     ring nothing owns any point of its target, no name on another's, the
 *     rest behind "+n more", every work area on a road; still in reduced
 *     motion; in a conversation the core is the Mathis mark's hard hat;
 *     while an answer comes its frame takes in the whole yard, then rests
 *     with nothing endless running; on a short phone's faded backdrop (and
 *     one on its side) the office and its work areas sit clear of the
 *     greeting's heading.
 *   - found by the verifier (section 13, round 5): a phone on its side gets
 *     a Change sheet that is a clear map (no name on another or on another's
 *     drawing, every work area on a road) or else the tiles, beside the
 *     card; the busy frame round the bar's hard hat stays 4 px clear of
 *     "Mathis", and round the dot of a page still cached from before the
 *     site plan (b5a1c2e's) too; in forced colours the hat is drawn and no empty frame is;
 *     at 1.25, 1.5 and 2.625 the trucks are drawn at the screen's ratio on
 *     whole device pixels; the main haul road meets the spine with no
 *     notch; destroy takes its marks off the page. The phone ring's roads
 *     are walked bends and all, kept off "+n more", every work area on one,
 *     on a busier login's data and on all thirteen divisions.
 *   - polish (section 14, n9): no dashed line steps out over the bar when
 *     an answer finishes in a conversation (the yard still steps its own
 *     out on the empty console); a busier login's phone ring (390×844,
 *     393×851, 430×932; the plain figures' at 390×844 and 430×932) and
 *     Change sheet (844×390) keep their roads off Purchase Orders' figure
 *     line (the rings off every name and figure line); "Interco" stands
 *     in for "Intercompany" where the whole name lay on the margin's road
 *     (1000-1024 px, all thirteen); the bar fits an iPhone SE and a 320 px
 *     phone for every login, and a login without "Changes" keeps
 *     "Divisions" in it down to 345 px; the n8 map (73f77f9's) under
 *     today's page, and today's under the m19 and m17 pages and widgets,
 *     draw, narrow and are answered.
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
  // Turf, Paving and Quarry: a short sheet on a phone on its side, seated
  // with room to spare (round 6: Quarry's road ran back over its own pit).
  small: { turf: 'full', paving: 'basic', quarry: 'basic' },
  // All thirteen (an owner's login): the most a map has to seat.
  all: Object.fromEntries(Object.keys(DIVS).map(k => [k, k === 'turf' ? 'full' : 'basic'])),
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
/* A busier login (open({ rich: true }), the preview pictures' own data):
 * a second figure for the yard and haul divisions, a figure for every
 * division of the thirteen, each division's own rate of activity (it
 * orders the ring), five conversations and five documents. The phone
 * ring's roads are held to it (round 5: on a 390×844 ring a bend lay under
 * "50 POs awaiting" only with these figures; the plain stand-ins passed). */
function richFigures(key, level) {
  const F = (k, label, short, value, extra) => Object.assign({ key: k, label, short, value }, extra || {});
  const name = DIVS[key], J = JOB[key];
  if (J) {
    if (level === 'full') return [
      F('overBudget', 'Jobs trending over budget', 'over budget', J.over, { prev: J.over + 1, ask: `Which ${name} jobs are trending over budget?` }),
      F('costVsBudget', 'Cost to date vs bid budget', 'of budget', J.budget, { unit: '%', ask: `How does ${name} cost to date compare with the bid budget, job by job?` }),
      F('behindBid', 'Jobs behind bid production', 'behind bid', J.behind, { ask: `Which ${name} jobs are behind bid production?` }),
      F('dailiesMissing', 'Dailies missing today', 'dailies missing', J.missing[0], { of: J.missing[1], ask: `Which ${name} jobs have no daily entry today?` }),
    ];
    if (level === 'basic') return [
      F('activeJobs', 'Active jobs', 'active jobs', J.jobs, { ask: `List the active ${name} jobs.` }),
      F('behindBid', 'Jobs behind bid production', 'behind bid', J.behind, { prev: J.behind + 1, ask: `Which ${name} jobs are behind bid production?` }),
      F('dailiesMissing', 'Dailies missing today', 'dailies missing', J.missing[0], { of: J.missing[1] }),
    ];
    return [
      F('activeJobs', 'Active jobs', 'active jobs', J.jobs, { ask: `List the active ${name} jobs with their PMs.` }),
      F('posAwaiting', 'POs awaiting delivery', 'POs awaiting', J.pos),
    ];
  }
  const other = {
    quarry:          [F('loadsWeek', 'Loads sold this week', 'loads this week', 300, { prev: 250, ask: 'How many quarry loads were sold each day this week?' }), F('prodDays', 'Production days this week', 'production days', 5)],
    trucking:        [F('haulsWeek', 'Hauls this week', 'hauls this week', 100, { prev: 120, ask: 'Hauls by customer this week' }), F('trucksOnJobs', 'Trucks on jobs today', 'trucks on jobs', 10)],
    purchase_orders: [F('posAwaiting', 'POs awaiting delivery', 'POs awaiting', 50, { ask: 'Which purchase orders are still awaiting delivery?' }), F('deliveriesWeek', 'Deliveries this week', 'deliveries', 40)],
    dust:            [F('billingMonth', 'Billing entries this month', 'billing entries', 70)],
    intercompany:    [F('openBilling', 'Open intercompany billing', 'open billing', 30)],
    payroll:         [F('sheetsWeek', 'Timesheet entries this week', 'timesheet entries', 200)],
    scheduler:       [F('assignWeek', 'Assignments this week', 'assignments', 90), F('behind', 'Tasks behind schedule', 'behind schedule', 6)],
    fuel_admin:      [F('fillsWeek', 'Fill-ups this week', 'fill-ups', 110)],
    executive:       [],
  }[key] || [];
  return level === 'sales' ? other.filter(f => ['posAwaiting', 'deliveriesWeek'].includes(f.key)) : other;
}
/* The plainest login (open({ flat: true })): one figure a division, "10
 * active jobs", no document yet and two conversations, the verifier's own
 * stand-ins (round 6: Quarry's road ran back over its own pit only with
 * these). */
function flatFigures(key, level) {
  return level === 'sales' || key === 'executive' ? [] : [{ key: 'activeJobs', label: 'Active jobs', short: 'active jobs', value: 10, ask: `List the active ${DIVS[key]} jobs.` }];
}
const ACTIVITY = { turf: 0.85, paving: 0.6, kiewit: 0.45, mansio: 0.15, quarry: 0.7, trucking: 0.75, purchase_orders: 0.5,
  dust: 0.3, intercompany: 0.2, payroll: 0.65, scheduler: 0.4, fuel_admin: 0.55 };
const RICH_THREADS = THREADS.concat([
  { id: 35, title: 'Top vendors by value ordered this year', questions: 1, updatedAt: ago(4400 * MIN) },
  { id: 31, title: 'What is behind schedule right now?', questions: 5, updatedAt: ago(9000 * MIN) },
]);
const RICH_DOCS = DOCS.slice(0, 2).concat([
  { id: 7, title: 'Sample — Turf spec section', status: 'ready', kind: 'pdf', sizeBytes: 40000, mine: true, visibility: 'private', createdAt: ago(3000 * MIN) },
  { id: 6, title: 'Sample — Dust control plan', status: 'ready', kind: 'pdf', sizeBytes: 30000, mine: true, visibility: 'private', createdAt: ago(6000 * MIN) },
], DOCS.slice(2));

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

/* The m16 widget as it shipped: b5a1c2e's mathis.js (the file-preview
 * commit, the last one before the site plan). A clone without that commit
 * rebuilds it from today's widget by taking its two later changes back out
 * (the hint's words by the map's layout, body.mn-has-ring and
 * body.mn-backdrop, and the observer that redraws the row when they
 * change); when this was written the rebuild was b5a1c2e's file byte for
 * byte. Null when neither can be had: the check then fails, it never skips. */
const M16_SHA = 'b5a1c2e';
function m16Widget() {
  const real = gitShow(M16_SHA + ':mathis.js');
  if (real && /tap a neuron/.test(real)) return { src: real, from: M16_SHA };
  const cur = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  const src = cur
    .replace(/\n {12}\/\/ The hint's words follow the map's layout[\s\S]*?\.observe\(document\.body, \{ attributes: true, attributeFilter: \['class'\] \}\);\n {12}\}/, () => '')
    .replace(/\n {6}\/\/ The map's work areas can be tapped[\s\S]*?hint\.textContent = bc\.contains\('mn-has-ring'\)[^\n]*\n[^\n]*;/,
      () => "\n      hint.textContent = narrow ? '\u00b7 tap a neuron' : '\u00b7 pick a division on the map to narrow your question';");
  const rebuilt = /tap a neuron/.test(src) && !/mn-has-ring|mn-backdrop/.test(src);
  return { src: rebuilt ? src : null, from: rebuilt ? 'rebuilt from today\'s mathis.js' : null };
}

/* The m17 widget as it shipped: 103ea23's mathis.js (the site plan commit,
 * the last one before change cards of several records). It claims
 * 'preview', and 'action' and 'files' in the console only, never 'multi':
 * the server offers it one record per card, and its floating panel no
 * change tools. A clone without that commit rebuilds it from today's widget
 * by taking those claims back out ('multi', and the floating panel's claim
 * on a page that lists what it reads again); what else today's widget adds
 * is in drawing cards, which this suite never reaches. Null when neither
 * can be had: the checks then fail, they never skip. */
const M17_SHA = '103ea23';
const m17Claims = s => /mn-has-ring/.test(s) && /var RENDERS = \['query', 'library', 'open', 'preview'\];/.test(s)
  && !/'multi'\s*\]/.test(s) && /function canAct\(\) \{ return Boolean\(state\.embedded && embedHost\(\)\); \}/.test(s);
function m17Widget() {
  const real = gitShow(M17_SHA + ':mathis.js');
  if (real && m17Claims(real)) return { src: real, from: M17_SHA };
  const cur = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  const src = cur
    .replace(/, 'multi'\]/g, () => ']')
    .replace(/\['multi'\]/g, () => '[]')
    .replace('function canAct() { return inConsole() || Boolean(!state.embedded && hostListens()); }',
      () => 'function canAct() { return Boolean(state.embedded && embedHost()); }');
  const rebuilt = m17Claims(src);
  return { src: rebuilt ? src : null, from: rebuilt ? 'rebuilt from today\'s mathis.js' : null };
}

/* The page as it shipped with the site plan (103ea23's mathis.html, the
 * widget pinned at m17), still cached in browsers: the hard hat in the bar.
 * A clone without that commit rebuilds it from today's page by pinning the
 * widget back to m17. Null when neither can be had. */
const M17_PIN = /<script src="mathis\.js\?v=m17" defer><\/script>/;
function m17Page() {
  const real = gitShow(M17_SHA + ':mathis.html');
  if (real && M17_PIN.test(real) && /\.bar \.mark i/.test(real)) return { src: real, from: M17_SHA };
  const cur = fs.readFileSync(path.join(ROOT, 'mathis.html'), 'utf8');
  const src = cur.replace(/<script src="mathis\.js\?v=m\d+" defer><\/script>/, () => '<script src="mathis.js?v=m17" defer></script>');
  const rebuilt = M17_PIN.test(src) && /\.bar \.mark i/.test(src);
  return { src: rebuilt ? src : null, from: rebuilt ? 'rebuilt from today\'s mathis.html' : null };
}

/* The page as it shipped before the site plan, still cached in browsers:
 * b5a1c2e's mathis.html, whose bar mark is an 8 px round green dot. A
 * clone without that commit rebuilds it from today's page by taking out
 * the hard hat's rules (the hat and its forced-colours rule), which leaves
 * the dot's own rule as it was. Null when neither can be had: the check
 * then fails, it never skips. */
const DOT_RULE = /\.mark i \{\s*width: 8px;\s*height: 8px;\s*border-radius: 50%;\s*background: var\(--green\);\s*\}/;
function dotPage() {
  const real = gitShow(M16_SHA + ':mathis.html');
  if (real && DOT_RULE.test(real) && !/\.bar \.mark i/.test(real)) return { src: real, from: M16_SHA };
  const cur = fs.readFileSync(path.join(ROOT, 'mathis.html'), 'utf8');
  const src = cur
    .replace(/\n {4}\/\* The bar's mark is a hard hat[\s\S]*?\*\/\n {4}\.bar \.mark i \{[^}]*\}/, () => '')
    .replace(/\n {4}\/\* Windows high contrast \(forced colours\)[\s\S]*?@media \(forced-colors: active\) \{\n {6}\.bar \.mark i \{[^}]*\}\n {4}\}/, () => '');
  const rebuilt = DOT_RULE.test(src) && !/\.bar \.mark i/.test(src);
  return { src: rebuilt ? src : null, from: rebuilt ? 'rebuilt from today\'s mathis.html' : null };
}

/* The m19 widget and page (73f77f9's, the floating panel's change cards),
 * still cached: every console opened from that push until m20 runs that
 * widget, and a page cached then (it pins mathis.js?v=m19) can load today's
 * widget. Both from git, as pushed; null when the clone lacks them (the
 * checks then fail, they never skip). */
const M19_SHA = '73f77f9';
function m19Widget() {
  const real = gitShow(M19_SHA + ':mathis.js');
  return real && /function hostListens\(\)/.test(real) && !/function fileTab\(/.test(real) ? { src: real, from: M19_SHA } : { src: null, from: null };
}
function m19Page() {
  const real = gitShow(M19_SHA + ':mathis.html');
  return real && /<script src="mathis\.js\?v=m19" defer><\/script>/.test(real) ? { src: real, from: M19_SHA } : { src: null, from: null };
}

/* The n8 map (73f77f9's, the site plan as pushed before n9), still cached:
 * a browser holding it can run it under today's page. From git, as pushed;
 * null when the clone lacks it (the checks then fail, they never skip). */
const N8_SHA = '73f77f9';
function n8Map() {
  const real = gitShow(N8_SHA + ':mathis-neurons.js');
  return real && /if \(!S\.reduced\) S\.rings\.push\(\{ t0: performance\.now\(\) \}\);/.test(real) && !/function underPlate\(/.test(real)
    ? { src: real, from: N8_SHA } : { src: null, from: null };
}

function startStub() {
  const S = {
    profile: 'admin', oldServer: false, noMeans: false, rich: false, fail: {}, widget: 'current', page: 'current', map: 'current', module: true,
    posts: [], hits: { pulse: 0, catalog: 0, library: 0, list: 0 }, answerMs: 300,
    neuronsDelay: 0, catalogDelay: 0,
  };
  const OLD = olderWidget();
  const BEFORE_HTML = gitShow(BEFORE_SHA + ':mathis.html');
  const BEFORE_JS = gitShow(BEFORE_SHA + ':mathis.js');
  S.olderWidgetReal = OLD.real;
  // The widget as cached by a page loaded just before the site plan (m16,
  // b5a1c2e's): it still writes "tap a neuron" on a phone.
  const M16W = m16Widget();
  const M16 = M16W.src;
  S.m16From = M16W.from;
  // That page itself, its bar mark the 8 px round dot.
  const DOT = dotPage();
  S.dotFrom = DOT.from;
  // The widget and page as cached by a console opened from the site plan's
  // push until cards of several records (m17, 103ea23's): no 'multi'.
  const M17W = m17Widget();
  const M17 = M17W.src;
  S.m17From = M17W.from;
  const M17P = m17Page();
  S.m17PageFrom = M17P.from;
  S.beforeAvailable = Boolean(BEFORE_HTML && BEFORE_JS);
  // The widget and page cached from the floating panel's cards (m19, 73f77f9's).
  const M19W = m19Widget();
  const M19 = M19W.src;
  S.m19From = M19W.from;
  const M19P = m19Page();
  S.m19PageFrom = M19P.from;
  // The map as pushed before n9 (n8, 73f77f9's).
  const N8 = n8Map();
  S.n8From = N8.from;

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
      // (the busier login read two minutes ago: "Synced 2m" in the bar)
      asOf: new Date(Date.now() - (S.rich ? 2 * MIN : 0)).toISOString(),
      divisions: Object.entries(p).map(([k, level]) => {
        const out = { division: k, level, figures: S.flat ? flatFigures(k, level) : (S.rich ? richFigures : figuresFor)(k, level), unreadable: [], attention: [] };
        if (level !== 'sales' && k !== 'executive') {
          out.activity = S.rich ? ACTIVITY[k] || 0.4 : 0.5;
          out.last = { what: 'Daily', where: 'Sample job ' + k, at: ago(20 * MIN) };
        }
        // One division shows the rule: a read that failed is named, never a 0.
        if (k === 'paving' && !S.flat) out.unreadable = ['POs awaiting delivery'];
        if (k === 'turf' && level === 'full' && !S.flat) out.attention = ['3 jobs trending over budget'];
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
      if (sp.get('pulse') && !S.oldServer) {
        S.hits.pulse++;
        const send = () => fail('pulse') || json(res, 200, PROFILES[S.profile] ? pulse() : { asOf: new Date().toISOString(), divisions: [] });
        if (S.pulseDelay) return void setTimeout(send, S.pulseDelay);
        return send();
      }
      if (sp.get('pulse')) S.hits.pulse++;      // an older server reads ?pulse as the plain list
      const id = Number(sp.get('id'));
      if (id) {
        const t = (S.rich ? RICH_THREADS : THREADS).find(x => x.id === id);
        if (!t) return json(res, 404, { error: 'Conversation not found.' });
        return json(res, 200, { thread: { id, division: 'all' }, messages: [
          { role: 'user', content: t.title }, { role: 'assistant', content: 'Stand-in answer — not read from DataWatch.' }] });
      }
      S.hits.list++;
      return fail('list') || json(res, 200, { threads: S.rich ? RICH_THREADS : S.flat ? THREADS.slice(0, 2) : THREADS });
    }
    if (u.pathname === '/api/ai/mathis-library') {
      if (u.searchParams.get('probe')) return PROFILES[S.profile] ? json(res, 200, { library: true, limits: {} }) : json(res, 403, { error: 'No library for this login.' });
      S.hits.library++;
      if (fail('library')) return;
      if (!PROFILES[S.profile]) return json(res, 403, { error: 'Your login has no library.' });
      return json(res, 200, { documents: S.rich ? RICH_DOCS : S.flat ? [] : DOCS, targets: [{ visibility: 'private', name: 'Only me' }], limits: {} });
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
    // page 'dot': the page as cached from before the site plan (b5a1c2e's).
    if (p === '/mathis.html' && S.page === 'dot' && DOT.src) return file(res, DOT.src, 'text/html; charset=utf-8');
    // page 'm17': the page as cached from the site plan's push (103ea23's).
    if (p === '/mathis.html' && S.page === 'm17' && M17P.src) return file(res, M17P.src, 'text/html; charset=utf-8');
    // page 'm19': the page as cached from the floating panel's cards (73f77f9's).
    if (p === '/mathis.html' && S.page === 'm19' && M19P.src) return file(res, M19P.src, 'text/html; charset=utf-8');
    // htmlEdit: [from, to] on today's page (an older page's style sheet).
    if (p === '/mathis.html') return file(res, S.htmlEdit ? src('mathis.html').toString('utf8').replace(S.htmlEdit[0], () => S.htmlEdit[1]) : src('mathis.html'), 'text/html; charset=utf-8');
    // A division page as the job pages load the widget: plain mathis.js, no
    // module slot, its own division.
    if (p === '/division.html') return file(res, '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Paving</title>' +
      '<script>const DIVISION = \'paving\';</script><script src="mathis.js" defer></script></head><body><h1>Paving</h1></body></html>',
      'text/html; charset=utf-8');
    if (p === '/mathis.js') {
      S.widgetUrl = u.pathname + u.search;
      return file(res, S.widget === 'older' ? OLD.src : S.widget === 'm16' && M16 ? M16 : S.widget === 'm17' && M17 ? M17
        : S.widget === 'm19' && M19 ? M19 : src('mathis.js'), 'text/javascript; charset=utf-8');
    }
    if (p === '/mathis-neurons.js') {
      if (!S.module) { res.writeHead(404); return res.end(); }
      S.mapUrl = u.pathname + u.search;
      // map 'n8': the map as cached from before n9 (73f77f9's).
      const mapSrc = S.map === 'n8' && N8.src ? N8.src : src('mathis-neurons.js');
      // A slow connection, or a stalled request for the map alone.
      if (S.neuronsDelay) return setTimeout(() => file(res, mapSrc, 'text/javascript; charset=utf-8'), S.neuronsDelay);
      return file(res, mapSrc, 'text/javascript; charset=utf-8');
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

/* The site office, read from a screenshot of its yard (a PNG, base64, at k
 * device px per CSS px), in the page. W: the picture's width. band: the
 * rows (CSS px) where a run of the trailer's green band (#15803d) is at
 * least 40% of the width; run: the longest such run (CSS px). hat: the
 * band's green below the band (the hard hat), in CSS px². soft: the share
 * of the band's top and bottom edge pixels, along its middle, that are a
 * blend of the green and what is round it (a blurred edge). fence: the
 * share of the top or bottom 3 px rows (the better) dark in the fence's
 * warm grey. purple: pixels of a violet hue. */
async function officePixels([b64, k]) {
  const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = 'data:image/png;base64,' + b64; });
  const W = img.width, H = img.height;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(img, 0, 0);
  const d = x.getImageData(0, 0, W, H).data;
  const px = (i, j) => { const o = (j * W + i) * 4; return [d[o], d[o + 1], d[o + 2]]; };
  const green = q => Math.abs(q[0] - 21) + Math.abs(q[1] - 128) + Math.abs(q[2] - 61) <= 40;
  const greenish = q => q[1] - q[0] >= 18 && q[1] - q[2] >= 10;
  const fence = q => Math.abs(q[0] - 68) + Math.abs(q[1] - 64) + Math.abs(q[2] - 60) <= 60;
  const purple = q => { const mx = Math.max(...q), mn = Math.min(...q); if (mx - mn < 24) return false; return q[2] === mx && q[0] > q[1] + 10; };
  let bandRows = [], run = 0, nPurple = 0, slab = 0, stack = 0, prev = [];
  const offs = [];
  for (let j = 0; j < H; j++) {
    let best = 0;
    const long = [];
    for (let i = 0; i < W; i++) {
      const q = px(i, j);
      if (purple(q)) { nPurple++; if (offs.length < 4) offs.push(q.join()); }
      if (!green(q)) continue;
      let e = i; while (e < W && green(px(e, j))) e++;
      best = Math.max(best, e - i);
      if (e - i >= 36 * k) long.push([i, e]);
      i = e - 1;
    }
    run = Math.max(run, best);
    if (best >= 0.4 * W) bandRows.push(j);
    // slab: the most rows in a row holding a 36+ px run of the green, each
    // over the last (the trailer's band is a solid bar; a field's 1 px
    // outline in Turf's green is two thin rows apart).
    stack = long.some(a => prev.some(p => a[0] < p[1] && p[0] < a[1])) ? stack + 1 : long.length ? 1 : 0;
    slab = Math.max(slab, stack); prev = long;
  }
  let hat = 0, soft = 0, edges = 0;
  if (bandRows.length) {
    const top = bandRows[0], bot = bandRows[bandRows.length - 1];
    for (let j = bot + 1; j < H; j++) for (let i = 0; i < W; i++) if (green(px(i, j))) hat++;
    for (const j of [top - 1, bot + 1]) {
      if (j < 0 || j >= H) continue;
      for (let i = Math.round(W * 0.3); i < W * 0.7; i++) { edges++; const q = px(i, j); if (greenish(q) && !green(q)) soft++; }
    }
  }
  let fenceBest = 0;
  for (const rows of [[0, 1, 2, 3], [H - 4, H - 3, H - 2, H - 1]].map(r => r.slice(0, Math.max(3, Math.round(3 * k))))) {
    let cover = 0;
    for (let i = 0; i < W; i++) if (rows.some(j => j >= 0 && j < H && fence(px(i, j)))) cover++;
    fenceBest = Math.max(fenceBest, cover / W);
  }
  return { W: W / k, band: bandRows.length / k, run: run / k, slab: +(slab / k).toFixed(1), hat: Math.round(hat / k / k), soft: +(soft / Math.max(1, edges)).toFixed(2), fence: +fenceBest.toFixed(2), purple: nPurple, offs };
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
    S.rich = Boolean(o.rich);
    S.flat = Boolean(o.flat);
    S.htmlEdit = o.htmlEdit || null;
    S.page = o.page || 'current';
    S.fail = Object.assign({}, o.fail || {});
    S.widget = o.widget || 'current';
    S.map = o.map || 'current';
    S.module = o.module !== false;
    S.posts = [];
    S.hits = { pulse: 0, catalog: 0, library: 0, list: 0 };
    S.answerMs = o.answerMs || 300;
    S.neuronsDelay = o.neuronsDelay || 0;
    S.pulseDelay = o.pulseDelay || 0;
    S.catalogDelay = o.catalogDelay || 0;
    const ctx = await browser.newContext({
      viewport: o.viewport || { width: 1440, height: 900 }, deviceScaleFactor: o.dsf || 1,
      isMobile: Boolean(o.mobile), hasTouch: Boolean(o.mobile), reducedMotion: o.reduced ? 'reduce' : 'no-preference',
      forcedColors: o.forced ? 'active' : 'none', colorScheme: o.dark ? 'dark' : 'light',
    });
    const p = await ctx.newPage();
    p.errors = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.on('dialog', d => d.accept());
    if (o.clock) await p.clock.install();
    await p.addInitScript(([hint, user]) => {
      localStorage.setItem('fct_token', 't');
      localStorage.setItem('fct_user', JSON.stringify(user));
      localStorage.setItem('fct_mathis_scope_hint', hint);
      // Headless Chromium never changes visibilityState; the tests drive it.
      let hidden = false;
      Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => hidden });
      Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
      window.__setHidden = h => { hidden = h; document.dispatchEvent(new Event('visibilitychange')); };
    }, [o.hint || 'done', o.rich ? { username: 'preview', role: 'admin', divisionRoles: { turf: 'admin' } } : { username: 'preview' }]);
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
    // n5 (a drawn core mark for Everything) since 2026-12-17; n6 (green ink, slate
    // greys, the column's white band) since 2026-12-18; n7 (a resized window
    // shows one picture, for its new size); n8 (the site plan) since
    // 2026-12-18; n9 (no dashed line over the bar in a conversation, the
    // phone's roads off a figure line, "Interco" at the edge) since
    // 2026-12-19; n10 (it watches the greeting, which the morning card makes
    // taller, and says what room its office needs) since 2026-12-28.
    const map = html.indexOf('<script src="mathis-neurons.js?v=n10" async id="mathis-neurons"></script>');
    // m6 (library folders), m7 (a folder's clear-out) since 2026-12-16, m8
    // (plan sets), m9 (reading a set's sheets as pictures), m10 (change
    // cards) since 2026-12-17, m11 (the cards' slate greys) since
    // 2026-12-18, m12 (folder upload), m13 (file cards), m14 (a "file only"
    // chip follows its document), m15 (the drawer's search and Rename), m16
    // (the file reader), m17 (the scope hint follows the site plan's layout),
    // m18 (a change card of several records), m19 (change cards in the
    // floating panel of a page that lists what it reads again), m20 (the
    // panel fits a change card; a file's own tab is noopener), m21 (folders
    // and files listed under the answer), m22 (a plan set's review), m23 (plan
    // and bid, revisions), m24 (sharing), m25 (held marks), m26 (the
    // places, an order and its file on one card, a file Mathis made, and
    // files shared with you), m27 (the library's trash), m28 (the too-large
    // line points to Read again), m29 (the morning card), m30 (that card
    // folded to one line), m31 (the open tab on every page): the pin follows
    // the widget's version.
    const widget = html.indexOf('<script src="mathis.js?v=m31" defer></script>');
    ok('the map is loaded by its own versioned URL (n10), async, never ahead of the deferred widget (m20)',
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
    ok('Everything, Documents, History, then one work area per division in the catalogue, in its order',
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
    ok('  but keeps the focus: the chip and the pressed work area stay',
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
    // A work area's name, or the text of a pill such as "Library ›": both are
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
    ok('an arrow moves to another work area', next && next !== start, start + ' → ' + next);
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
    ok('every work area is described for a screen reader', await p.$$eval('.mn-node:not([hidden])', els =>
      els.every(e => { const d = document.getElementById(e.getAttribute('aria-describedby')); return d && d.textContent.trim().length > 4; })));
    ok('no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 3. Field-only and sales logins ──────────────────────────────────────
  await section('a field-only login', async () => {
    const p = await open({ profile: 'field' });
    ok('no division work areas and no Documents: History alone', JSON.stringify(await labels(p)) === '["History"]', JSON.stringify(await labels(p)));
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
    // work areas that were never drawn.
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
      ok('  and every name on the map is on a work area in it', end.off.length === 0, JSON.stringify(end.off));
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

  // REGRESSION (round 6): Done sits inside the map's layer and had a Tab
  // listener of its own beside the layer's, so one Tab on Done moved the
  // focus twice: with the Everything card up, Tab and Shift+Tab both stayed
  // on Done; with a division's card, Tab from Done went past the work area
  // to the card. Desk and phone sheets alike, the tiles and the map.
  await section('Tab in the sheet: from Done to the work area and round', async () => {
    for (const [vp, mobile, prof, flat] of [[{ width: 900, height: 700 }, false, 'admin'], [{ width: 390, height: 844 }, true, 'admin'],
      [{ width: 640, height: 360 }, true, 'small', true], [{ width: 844, height: 390 }, true, 'admin']]) {
      const p = await open({ viewport: vp, mobile, profile: prof, flat, settle: 900 });
      const at = () => p.evaluate(() => {
        const a = document.activeElement;
        if (!a || a === document.body) return 'BODY';
        const n = a.closest('.mn-node');
        if (n) return 'area:' + ((n.querySelector('.mn-label span') || {}).textContent || '?');
        if (a.closest('.mn-sheet-head')) return 'Done';
        if (a.closest('.mn-card')) return 'card:' + a.textContent.trim().slice(0, 30);
        return a.tagName + '.' + a.className;
      });
      await p.focus('#mathis-focus .mathis-scope');
      await p.keyboard.press('Enter');
      await p.waitForTimeout(700);
      const kind = await p.evaluate(() => { const P = map._debug.state.plan; return !map._debug.state.sheet ? 'no sheet' : P.tiles ? 'tiles' : P.list ? 'list' : 'map'; });
      const where = vp.width + '×' + vp.height + (mobile ? ' phone' : '') + ', ' + kind;
      await p.focus('.mn-sheet-head button');
      const seq = [];
      for (let i = 0; i < 2; i++) { await p.keyboard.press('Tab'); seq.push(await at()); }
      ok(where + ', the Everything card: Tab from Done goes to the work area, and again back to Done', /^area:/.test(seq[0]) && seq[1] === 'Done', JSON.stringify(seq));
      await p.keyboard.press('Shift+Tab');
      const back = await at();
      ok('  and Shift+Tab from Done goes to the work area', /^area:/.test(back), back);
      // Paving's card, by the keyboard: from the work area in the tab order,
      // arrows to it, Enter
      await p.focus('.mn-layer .mn-node[tabindex="0"]');
      let on = await at();
      for (const k of ['Home', 'ArrowRight', 'ArrowDown', 'ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'End', 'ArrowUp', 'ArrowLeft', 'ArrowUp']) {
        if (on === 'area:Paving') break;
        await p.keyboard.press(k);
        on = await at();
      }
      await p.keyboard.press('Enter');
      await p.waitForTimeout(300);
      const buttons = await p.evaluate(() => { const c = document.querySelector('.mn-card.on'); return c ? [...c.querySelectorAll('button')].map(b => 'card:' + b.textContent.trim().slice(0, 30)) : []; });
      await p.focus('.mn-sheet-head button');
      const round = [];
      for (let i = 0; i < buttons.length + 2; i++) { await p.keyboard.press('Tab'); round.push(await at()); }
      ok('  with Paving\'s card, Tab from Done goes to Paving, its card\'s ' + buttons.length + ' buttons, then Done',
        on === 'area:Paving' && buttons.length >= 1 && JSON.stringify(round) === JSON.stringify(['area:Paving'].concat(buttons, ['Done'])), JSON.stringify({ on, buttons, round }));
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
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
    // With a library, Documents can be picked but no division can: the row
    // shows, and no first-visit hint offers a division, in any wording (the
    // desk's, the phone ring's "tap a work area", or an older one's).
    const NO_DIVISION_HINT = /pick a division|tap a (neuron|work area)|tap Change/;
    const q = await open({ profile: 'payonly', hint: '0' });
    const t = await q.textContent('#mathis-focus');
    ok('with a library, the row offers what can be picked (Documents)', await rowShown(q) && /Asking about\s*Everything\s*Change/.test(t), t);
    ok('  and never says to pick a division', !NO_DIVISION_HINT.test(t), t);
    await click(q, 'Documents');
    ok('  Documents is the choice', JSON.stringify(await chips(q)) === '["Documents"]', JSON.stringify(await chips(q)));
    await close(q);
    const qr = await open({ profile: 'payonly', hint: '0', viewport: { width: 390, height: 844 }, mobile: true, settle: 900 });
    const tr = await qr.textContent('#mathis-focus');
    const ring = await qr.evaluate(() => document.body.classList.contains('mn-has-ring'));
    ok('on a 390×844 phone\'s ring, with a library: the row offers Documents', ring && await rowShown(qr) && /Asking about\s*Everything\s*Change/.test(tr), JSON.stringify({ ring, t: tr }));
    ok('  and never says to pick a division or tap a work area', !NO_DIVISION_HINT.test(tr), tr);
    ok('  no page or console errors', qr.errors.length === 0, qr.errors.join(' | '));
    await close(qr);
    const a = await open({ hint: '0' });
    ok('a login with divisions to pick still gets the first-visit hint', /pick a division on the map/.test(await a.textContent('#mathis-focus')), await a.textContent('#mathis-focus'));
    await close(a);
    // REGRESSION (site plan round 2): a phone's hint said "tap a neuron" (then
    // "tap a work area") where the map was a faded backdrop nothing on which
    // can be tapped, and a longer wording ran off a 390 px screen. On the
    // ring it names the work areas; on the backdrop (a short phone, one on
    // its side) it says what the Change beside it is for; every wording is
    // shown whole. REGRESSION (round 5): it said "Change · tap Change", the
    // link's own word again; the hint never says "Change".
    for (const [vp, want] of [[{ width: 390, height: 844 }, 'tap a work area'], [{ width: 393, height: 727 }, 'tap a work area'], [{ width: 360, height: 740 }, 'tap a work area'],
      [{ width: 390, height: 664 }, 'to pick a division'], [{ width: 360, height: 640 }, 'to pick a division'], [{ width: 844, height: 390 }, 'to pick a division']]) {
      const h = await open({ viewport: vp, mobile: true, hint: '0', settle: 900 });
      const r = await h.evaluate(() => {
        const e = document.querySelector('#mathis-focus .hint'), row = document.getElementById('mathis-focus');
        if (!e) return null;
        const a = e.getBoundingClientRect(), b = row.getBoundingClientRect();
        return { t: e.textContent, right: Math.round(a.right), room: Math.round(Math.min(b.right, innerWidth)), ring: document.body.classList.contains('mn-has-ring') };
      });
      ok('the first-visit hint on a phone (' + vp.width + '×' + vp.height + '): "' + want + '", shown whole', Boolean(r) && r.t === '· ' + want && r.right <= r.room, JSON.stringify(r));
      ok('  and it never repeats the link\'s word "Change"', Boolean(r) && !/change/i.test(r.t), JSON.stringify(r && r.t));
      await close(h);
    }
  });

  // REGRESSION: a page loaded just before the site plan, with the m16
  // widget still cached, wrote "· tap a neuron" by the prompt over the site
  // plan on a phone. The map now says it in the plan's words. The m16
  // widget is b5a1c2e's, as it shipped, or rebuilt from today's where a
  // clone lacks that commit (round 5: the check skipped there); with
  // neither it fails.
  await section('the m16 widget, still cached, under the site plan', async () => {
    ok('the m16 widget to test with (' + (S.m16From || 'none') + ')', Boolean(S.m16From));
    if (!S.m16From) return;
    // REGRESSION (round 6): on a phone on its side (600 px and wider) the
    // m16 widget writes the desk's "pick a division on the map to narrow
    // your question", and the plan there is a faded backdrop with nothing
    // to tap. The desk keeps its wording. Also under the page from before
    // the site plan, as a phone that loaded it then would have it.
    for (const [vp, want, page] of [[{ width: 390, height: 844 }, 'tap a work area'], [{ width: 390, height: 664 }, 'to pick a division'],
      [{ width: 667, height: 375 }, 'to pick a division'], [{ width: 844, height: 390 }, 'to pick a division'], [{ width: 844, height: 390 }, 'to pick a division', 'dot'],
      [{ width: 1440, height: 900 }, 'pick a division on the map to narrow your question']]) {
      if (page === 'dot' && !S.dotFrom) continue;
      const desk = vp.width >= 1000;
      const h = await open({ viewport: vp, mobile: !desk, hint: '0', widget: 'm16', page, settle: 900 });
      const t = await h.evaluate(() => { const e = document.querySelector('#mathis-focus .hint'); return e ? e.textContent : null; });
      const taps = await h.evaluate(() => [...document.querySelectorAll('.mn-layer .mn-node')].filter(n => !n.hidden && n.getClientRects().length && getComputedStyle(n).pointerEvents !== 'none' && getComputedStyle(n).visibility !== 'hidden').length);
      ok('the m16 widget\'s first-visit hint ' + (desk ? 'on a desk' : 'on a phone') + ' (' + vp.width + '×' + vp.height + (page === 'dot' ? ', the page from before the site plan' : '') + '): "' + want + '"' + (taps ? '' : ' (nothing on the map to tap)'),
        t === '· ' + want && (/on the map/.test(want) ? taps > 0 : true), JSON.stringify({ t, taps }));
      ok('  no page or console errors', h.errors.length === 0, h.errors.join(' | '));
      await close(h);
    }
  });

  // The m17 widget (103ea23's, the site plan's own) is still cached by every
  // console opened before cards of several records (m18) and the floating
  // panel's cards (m19). Under today's page and map, and under the page it
  // shipped with (103ea23's, the hard hat), its hint follows the plan's
  // layout as it did then, and its questions claim what they claimed then:
  // 'preview', and 'action' and 'files' in the console, never 'multi', so
  // the server offers it one record per card (as it does the m16 widget,
  // b5a1c2e's, which claims no 'multi' either). Today's widget does claim it.
  await section('the m17 widget, still cached, under today\'s page and its own', async () => {
    ok('the m17 widget to test with (' + (S.m17From || 'none') + ')', Boolean(S.m17From));
    ok('the page it shipped with to test with (' + (S.m17PageFrom || 'none') + ')', Boolean(S.m17PageFrom));
    if (!S.m17From) return;
    for (const [vp, want, page] of [[{ width: 390, height: 844 }, 'tap a work area'], [{ width: 390, height: 844 }, 'tap a work area', 'm17'],
      [{ width: 390, height: 664 }, 'to pick a division'], [{ width: 844, height: 390 }, 'to pick a division', 'm17'],
      [{ width: 1440, height: 900 }, 'pick a division on the map to narrow your question'],
      [{ width: 1440, height: 900 }, 'pick a division on the map to narrow your question', 'm17']]) {
      if (page === 'm17' && !S.m17PageFrom) continue;
      const desk = vp.width >= 1000;
      const h = await open({ viewport: vp, mobile: !desk, hint: '0', widget: 'm17', page, settle: 900 });
      const t = await h.evaluate(() => { const e = document.querySelector('#mathis-focus .hint'); return e ? e.textContent : null; });
      const taps = await h.evaluate(() => [...document.querySelectorAll('.mn-layer .mn-node')].filter(n => !n.hidden && n.getClientRects().length && getComputedStyle(n).pointerEvents !== 'none' && getComputedStyle(n).visibility !== 'hidden').length);
      ok('the m17 widget\'s first-visit hint ' + (desk ? 'on a desk' : 'on a phone') + ' (' + vp.width + '×' + vp.height + (page === 'm17' ? ', the page it shipped with' : ', today\'s page') + '): "' + want + '"' + (taps ? '' : ' (nothing on the map to tap)'),
        t === '· ' + want && (/on the map/.test(want) ? taps > 0 : true), JSON.stringify({ t, taps }));
      ok('  no page or console errors', h.errors.length === 0, h.errors.join(' | '));
      await close(h);
    }
    const CLAIMED = ['query', 'library', 'open', 'preview', 'action', 'files'];
    for (const [widget, page] of [['m17'], ['m17', 'm17'], ['m16', 'dot'], ['current']]) {
      if ((widget === 'm16' && !S.m16From) || (page === 'dot' && !S.dotFrom) || (page === 'm17' && !S.m17PageFrom)) continue;
      const p = await open({ widget, page });
      await click(p, 'Turf Management');
      const asked = await ask(p, 'What is open on Turf?');
      const post = lastPost(), r = Array.isArray(post.renders) ? post.renders : [];
      const what = widget === 'current' ? 'today\'s widget' : 'the ' + widget + ' widget'
        + (page === 'm17' ? ' under the page it shipped with' : page === 'dot' ? ' under the page from before the site plan' : ' under today\'s page');
      ok(what + ' asks with ' + JSON.stringify(r) + (widget === 'current' ? ': cards of several records too ("multi")' : ': what it claimed when it shipped, never "multi"'),
        asked && CLAIMED.every(k => r.includes(k)) && (widget === 'current' ? r.includes('multi') : !r.includes('multi')), JSON.stringify(post));
      ok('  narrowed to Turf, and answered', JSON.stringify(post.focus) === '{"divisions":["turf"]}' && /stand-in figures/.test(await p.textContent('#mathis-log')),
        JSON.stringify(post.focus));
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
  });

  // The m19 widget (73f77f9's, the floating panel's change cards) is still
  // cached by every console opened before m20, under today's page; and a
  // page cached from then pins mathis.js?v=m19, so a browser holding that
  // page can run today's widget (m20) under it. Both ways the map draws,
  // choosing narrows the question, the question claims what it claimed in
  // m19 ('multi' among them) and is answered, with no errors, on a desk and
  // on a phone.
  await section('the m19 widget under today\'s page, and today\'s widget under the m19 page', async () => {
    ok('the m19 widget to test with (' + (S.m19From || 'none') + ')', Boolean(S.m19From));
    ok('the m19 page to test with (' + (S.m19PageFrom || 'none') + ')', Boolean(S.m19PageFrom));
    if (!S.m19From || !S.m19PageFrom) return;
    const CLAIMED = ['query', 'library', 'open', 'preview', 'action', 'files', 'multi'];
    for (const [widget, page] of [['m19'], ['current', 'm19']]) {
      const what = widget === 'm19' ? 'the m19 widget under today\'s page' : 'today\'s widget under the m19 page';
      for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        const desk = vp.width >= 1000;
        const p = await open({ widget, page, viewport: vp, mobile: !desk });
        const url = S.widgetUrl;
        const drawn = await p.evaluate(() => [...document.querySelectorAll('.mn-layer .mn-node')].filter(n => !n.hidden && n.getClientRects().length).length);
        // (a phone's ring names Turf by its short name)
        const names = await labels(p);
        ok(what + ' (' + vp.width + '\u00d7' + vp.height + ', ' + url + '): the map draws its work areas', drawn > 0 && names.includes(desk ? 'Turf Management' : 'Turf'),
          JSON.stringify({ drawn, url, names }));
        if (desk) {
          await click(p, 'Turf Management');
          const asked = await ask(p, 'What is open on Turf?');
          const post = lastPost(), r = Array.isArray(post.renders) ? post.renders : [];
          ok('  it asks with ' + JSON.stringify(r) + ', narrowed to Turf, and is answered', asked && CLAIMED.every(k => r.includes(k))
            && JSON.stringify(post.focus) === '{"divisions":["turf"]}' && /stand-in figures/.test(await p.textContent('#mathis-log')), JSON.stringify(post));
        }
        ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
        await close(p);
      }
    }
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
    // A work area's frame: none at rest on the white page (only a hovered or
    // chosen work area, and the office while an answer comes, has one).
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
    // A site plan holds still (2026-12-18): the earlier map's drift is gone;
    // the two checks under this one hold for a picture that never moves.
    ok('  and the picture holds still (a drawing does not drift)', d0 === d1, d0 + ' → ' + d1);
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

  // ── 9. The core drawn as the site office (2026-12-18) ──────────────────
  // The owner: "i would want this to be a construction design ... we are a
  // construction company for sports fields and do paving, dust control".
  // Everything is the site office: a fenced gravel yard, a white trailer
  // under the app's green band with the bar's hard hat on it, its gates on
  // the haul roads. Read from the page's own pixels in the yard's box
  // (officePixels); the plan says where the yard is (geo.core.yard).
  await section('the core drawn as the site office', async () => {
    const dec = await browser.newPage();
    const yardOf = p => p.evaluate(() => {
      const P = map._debug.state.plan, g = P.geo.core, st = document.querySelector('.mn-stage').getBoundingClientRect();
      if (!g || !g.yard) return null;
      const y = g.yard;
      return { l: st.left + y.l, t: st.top + y.t, w: y.w, h: y.h, cx: st.left + y.cx, aisle: st.top + y.t + y.h * 0.63 };
    });
    const officeAt = async (p, k) => {
      const y = await yardOf(p);
      if (!y) return { yard: null, W: 0, band: 0, run: 0, hat: 0, soft: 1, purple: 0, fence: 0 };
      const clip = { x: Math.floor(y.l) - 1, y: Math.floor(y.t) - 1, width: Math.ceil(y.w) + 3, height: Math.ceil(y.h) + 3 };
      const m = await dec.evaluate(officePixels, [(await p.screenshot({ clip })).toString('base64'), k]);
      m.yard = y;
      return m;
    };
    const say = m => JSON.stringify({ w: m.yard && m.yard.w, W: m.W, band: m.band, run: m.run, slab: m.slab, hat: m.hat, soft: m.soft, fence: m.fence, purple: m.purple, offs: m.offs });
    // Every road that ends at the office, against its name's box (2 px round it).
    const underName = p => p.evaluate(() => {
      const P = map._debug.state.plan, st = document.querySelector('.mn-stage').getBoundingClientRect();
      const e = document.querySelector('.mn-node.core:not([hidden]) .mn-label').getBoundingClientRect();
      const l = e.left - st.left - 2, r = e.right - st.left + 2, t = e.top - st.top - 2, b = e.bottom - st.top + 2;
      return P.links.filter(L => L.b === 'core' && P.paths[L.a] && P.paths[L.a].pts.some(q => q.x > l && q.x < r && q.y > t && q.y < b)).map(L => L.a);
    });
    const LAYOUTS = [
      { name: 'home on a wide desk at 2x (1834×860)', viewport: { width: 1834, height: 860 }, dsf: 2, w: 110, click: true },
      { name: 'home on a desk at 1x (1440×900)', viewport: { width: 1440, height: 900 }, dsf: 1, w: 110 },
      { name: 'the ring on a phone at 2x (390×844)', viewport: { width: 390, height: 844 }, mobile: true, dsf: 2, w: 56 },
      { name: 'the ring at 700×900', viewport: { width: 700, height: 900 }, dsf: 1, w: 56 },
    ];
    for (const L of LAYOUTS) {
      const p = await open({ viewport: L.viewport, dsf: L.dsf, mobile: L.mobile, settle: 900 });
      await away(p);
      const m = await officeAt(p, L.dsf);
      const name = await p.evaluate(() => { const e = document.querySelector('.mn-node.core:not([hidden]) .mn-label'); return e ? e.getBoundingClientRect().top : null; });
      ok(L.name + ': Everything is drawn as the site office: a fenced yard ' + L.w + '+ px across, over its name',
        Boolean(m.yard) && m.yard.w >= L.w && m.fence >= 0.8 && name != null && name >= m.yard.t + m.yard.h, say(m) + ' name ' + name);
      ok('  a trailer in it under the app\'s green band (#15803d), 3+ px deep', m.band >= 3 && m.run >= 0.4 * m.W, say(m));
      ok('  the bar\'s hard hat on the trailer, in the same green', m.hat >= 8, say(m));
      if (L.dsf === 2) ok('  crisp at 2x: the band\'s edges on whole device pixels, not a blur', m.soft <= 0.15, say(m));
      ok('  no violet or purple in it', m.purple === 0, say(m));
      const under = await underName(p);
      ok('  no road runs under its name: the roads end at its gates', under.length === 0, JSON.stringify(under));
      ok('  no halo at rest', await p.evaluate(() => Number(getComputedStyle(document.querySelector('.mn-glow.core')).opacity) < 0.02));
      if (L.click && m.yard) {
        const turf = async () => { if (JSON.stringify(await chips(p)) !== '["Turf Management"]') await click(p, 'Turf Management'); };
        // Points on the yard well off its middle, at the drive aisle: past
        // its name (60 px across), on the trailer's end and the parking.
        const dx = Math.round(0.42 * m.yard.w);
        for (const [where, sd] of [['its left end', -1], ['its right end', 1]]) {
          await turf();
          const before = JSON.stringify(await chips(p));
          await away(p);
          await p.mouse.click(m.yard.cx + sd * dx, m.yard.aisle);
          await p.waitForTimeout(150);
          ok('  a click on ' + where + ' (' + sd * dx + ' px from its middle) is a click on Everything: the focus clears',
            before === '["Turf Management"]' && (await chips(p)).length === 0 && JSON.stringify(await pressed(p)) === '["Everything"]',
            before + ' → ' + JSON.stringify(await chips(p)));
        }
        await p.evaluate(() => document.activeElement && document.activeElement.blur());
        await away(p);
        await p.waitForTimeout(300);
        await p.mouse.move(m.yard.cx + dx - 6, m.yard.aisle);
        await p.mouse.move(m.yard.cx + dx, m.yard.aisle);
        await p.waitForTimeout(300);
        ok('  hovering its end shows Everything\'s card', /^Everything/.test(await cardText(p)), (await cardText(p)).slice(0, 60));
        await turf();
        const held = JSON.stringify(await chips(p));
        await node(p, 'Everything').focus();
        await p.keyboard.press('Enter');
        await p.waitForTimeout(150);
        ok('  Enter on it clears the focus too', held === '["Turf Management"]' && (await chips(p)).length === 0 && JSON.stringify(await pressed(p)) === '["Everything"]',
          held + ' → ' + JSON.stringify(await chips(p)));
        await away(p);
        const again = await officeAt(p, L.dsf);
        ok('  and the office is still drawn after choosing and clearing', again.band >= 3 && again.hat >= 8, say(again));
        const endless = await p.evaluate(() => document.getAnimations().filter(a => a.playState === 'running' && a.effect && a.effect.getTiming().iterations === Infinity).length);
        ok('  nothing animates at rest: no endless animation, no halo', endless === 0
          && await p.evaluate(() => Number(getComputedStyle(document.querySelector('.mn-glow.core')).opacity) < 0.02), String(endless));
      }
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }

    // REGRESSION (round 2 of the site plan, 2026-12-18): on a 360-393 px
    // Android phone the ring held ten work areas in about 290 px; Docs' and
    // Turf's figure lines lay on the trailer and took a quarter to a third
    // of its target. The ring now turns, then holds fewer ("+n more"), until
    // nothing is on the office or on another marker, every work area on its
    // road.
    for (const [nm, vp] of [['Pixel 5', { width: 393, height: 727 }], ['Galaxy S8', { width: 360, height: 740 }]]) {
      const q = await open({ viewport: vp, mobile: true, dsf: 2, settle: 1200 });
      await away(q);
      const r = await q.evaluate(() => {
        const core = document.querySelector('.mn-node.core:not([hidden]) .mn-hit');
        const c = core && core.getBoundingClientRect(), taken = [];
        if (c) for (let x = c.left + 1; x < c.right; x += 2) for (let y = c.top + 1; y < c.bottom; y += 2) {
          const h = document.elementFromPoint(x, y), nb = h && h.closest('.mn-node');
          if (nb && !nb.classList.contains('core')) taken.push((nb.querySelector('.mn-label span') || {}).textContent);
        }
        const over = [];
        document.querySelectorAll('.mn-node:not([hidden])').forEach(b => {
          const nm = (b.querySelector('.mn-label span') || {}).textContent;
          for (const part of ['.mn-label span', '.mn-line']) {
            const e = b.querySelector(part); if (!e || !e.textContent) continue;
            const rg = document.createRange(); rg.selectNodeContents(e); const t = rg.getBoundingClientRect();
            for (const x of [t.left + 3, t.left + t.width / 2, t.right - 3]) {
              const h = document.elementFromPoint(x, t.top + t.height / 2), nb = h && h.closest('.mn-node');
              if (!nb || (nb.querySelector('.mn-label span') || {}).textContent !== nm) over.push(nm + ' ' + e.textContent);
            }
          }
        });
        const P = map._debug.state.plan;
        const divs = map._debug.state.nodes.filter(n => n.kind === 'div').length;
        const shownDivs = P.shown.filter(id => /^div:/.test(id)).length;
        const roadless = P.shown.filter(id => id !== 'core' && P.pos[id] && P.pos[id].pw && !P.paths[id]);
        return { ring: P.ring, hit: c ? [c.width, c.height].map(Math.round) : null, taken: [...new Set(taken)], over: [...new Set(over)], divs, shownDivs, more: P.more, roadless };
      });
      ok('the ring on a ' + nm + ' (' + vp.width + '×' + vp.height + '): no other marker owns any point of the office\'s target',
        r.ring && Boolean(r.hit) && r.taken.length === 0, JSON.stringify(r));
      ok('  every name and figure line is its own marker\'s, nothing on another\'s', r.over.length === 0, JSON.stringify(r.over));
      ok('  the divisions not shown are behind "+n more"', r.shownDivs + (r.more || 0) === r.divs && r.shownDivs >= 3, JSON.stringify(r));
      ok('  every work area drawn is on a road', r.roadless.length === 0, JSON.stringify(r.roadless));
      ok('  no page or console errors', q.errors.length === 0, q.errors.join(' | '));
      await close(q);
    }

    // REGRESSION (verifier, 2026-12-17; site plan round 2): a short phone or
    // one on its side gets the faded backdrop (no ring, no names): the
    // office and its work areas in the room between the bar and the
    // greeting's heading, never behind its words.
    for (const vp of [{ width: 390, height: 664 }, { width: 375, height: 667 }, { width: 360, height: 640 }, { width: 844, height: 390 }]) {
      const q = await open({ viewport: vp, mobile: true, settle: 900 });
      await away(q);
      const g = await q.evaluate(() => {
        const P = map._debug.state.plan, st = document.querySelector('.mn-stage').getBoundingClientRect();
        const b = P.geo.core && P.geo.core.yard;
        const h2 = document.querySelector('#mathis-module .mathis-hello h2'), rg = document.createRange();
        rg.selectNodeContents(h2);
        const ink = rg.getClientRects()[0], bar = document.querySelector('.bar').getBoundingClientRect();
        // Every other work area against the yard's box, and the lowest of them.
        let low = -Infinity;
        // (only the work areas drawn: one with no room is not drawn at all)
        const hits = !b ? [] : P.shown.filter(id => id !== 'core' && P.pos[id] && P.pos[id].pw).filter(id => {
          const p = P.pos[id], hw = (p.pw || p.r * 2) / 2, hh = (p.ph || p.r * 2) / 2;
          low = Math.max(low, st.top + p.y + hh);
          return p.x + hw > b.l && p.x - hw < b.r && p.y + hh > b.t && p.y - hh < b.b;
        });
        return { backdrop: P.compact && !P.ring && !P.sheet, office: Boolean(b), top: b ? st.top + b.t : null, bottom: b ? st.top + b.b : null, low,
          ink: ink.top, bar: bar.bottom, roads: P.links.filter(L => L.b === 'core').length, hits };
      });
      const gap = g.bottom == null ? null : +(g.ink - Math.max(g.bottom, g.low)).toFixed(1);
      ok('the faded backdrop on a phone (' + vp.width + '×' + vp.height + '): the office and its work areas clear of the heading\'s words, under the bar, on roads, none on the office',
        g.backdrop && g.office && gap >= 3 && g.top >= g.bar + 4 && g.roads >= 1 && g.hits.length === 0, JSON.stringify(Object.assign({ gap }, g)));
      ok('  no page or console errors', q.errors.length === 0, q.errors.join(' | '));
      await close(q);
    }

    // Reduced motion: the same office, in the one still frame.
    const r = await open({ reduced: true, settle: 900 });
    await away(r);
    const rm = await officeAt(r, 1);
    ok('reduced motion: the office is drawn in the still frame', rm.band >= 3 && rm.hat >= 8 && rm.purple === 0, say(rm));
    await close(r);

    // A conversation: the core is the bar's hard hat, as the dot was, and
    // no office is drawn anywhere (only the map's own canvases shown).
    const t = await open({ settle: 900 });
    await ask(t, 'How many active jobs?');
    await t.waitForTimeout(900);
    const dot = await t.evaluate(() => {
      const P = map._debug.state.plan, c = P.pos.core, st = document.querySelector('.mn-stage').getBoundingClientRect();
      const m = document.querySelector('.bar .mark').getBoundingClientRect();
      return { mode: P.mode, x: c.x + st.left, y: c.y + st.top, r: c.r, office: Boolean(P.geo.core && P.geo.core.yard), mark: { l: m.left, r: m.right, t: m.top, b: m.bottom } };
    });
    ok('in a conversation the core is the "Mathis" mark\'s hard hat, where the dot was',
      dot.mode === 'talk' && !dot.office && dot.x >= dot.mark.l - 4 && dot.x <= dot.mark.l + 12 && dot.y >= dot.mark.t && dot.y <= dot.mark.b && dot.r <= 6, JSON.stringify(dot));
    await t.addStyleTag({ content: 'body.__map-only *{visibility:hidden!important}body.__map-only .mn-stage,body.__map-only .mn-stage *{visibility:visible!important}' });
    await t.evaluate(() => document.body.classList.add('__map-only'));
    await t.waitForTimeout(100);
    const whole = await dec.evaluate(officePixels, [(await t.screenshot()).toString('base64'), 1]);
    ok('  and no office is drawn anywhere on the map: no bar of its green band 36+ px long and 3 px deep', whole.slab < 3, say(whole));
    ok('  no page or console errors', t.errors.length === 0, t.errors.join(' | '));
    await close(t);

    // While an answer comes, in the sheet over the conversation (900×700):
    // the office's frame covers its whole yard and pulses, then rests.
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
    const veil = await b.addStyleTag({ content: '.mn-glows{visibility:hidden!important}' });
    const bm = await officeAt(b, 1);
    await veil.evaluate(e => e.remove());
    await b.waitForTimeout(350);
    const g1 = await glow();
    ok('while an answer comes, the office is drawn in the sheet and its frame is up',
      g0.answering && g0.busy && g0.o > 0.3 && bm.band >= 3 && bm.hat >= 8 && bm.purple === 0, JSON.stringify(g0) + ' ' + say(bm));
    ok('  the frame takes in the whole yard', Boolean(bm.yard) && g0.l <= bm.yard.l && g0.r >= bm.yard.l + bm.yard.w && g0.t <= bm.yard.t && g0.b >= bm.yard.t + bm.yard.h,
      JSON.stringify([g0.l, g0.r, g0.t, g0.b].map(Math.round)) + ' vs ' + JSON.stringify(bm.yard));
    ok('  and pulses', g0.i !== g1.i, g0.i + ' → ' + g1.i);
    await b.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 8000 });
    await b.waitForTimeout(600);
    const g2 = await glow();
    const endless = await b.evaluate(() => document.getAnimations().filter(a => a.playState === 'running' && a.effect && a.effect.getTiming().iterations === Infinity).length);
    ok('  then rests: the frame stops, nothing endless runs', !g2.answering && !g2.busy && g2.i === '1' && endless === 0, JSON.stringify(g2) + ' endless ' + endless);
    ok('  no page or console errors', b.errors.length === 0, b.errors.join(' | '));
    await close(b);
    await dec.close();
  });

  // ── 10. Never over a conversation ─────────────────────────────────────
  // REGRESSION (build 1's preview a1, 2026-12-17): with a change card on
  // screen the empty console's core and its lines lay over "Here is the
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
  // the empty console, site office and all, back without a reload.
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
        const office = await p.evaluate(() => { const b = map._debug.state.plan.pos.core; return Boolean(b && b.bw); });
        ok('  and the site office is back at its centre', office);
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
  // REGRESSION: the green console still drew two divisions in purple
  // (Quarry #7c3aed and Purchase Orders #4f46e5: their drawing, its pale
  // fill, outline, frame and the dot by the name). The owner's rule is "accents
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
    // (The effects canvas hidden too: a moving truck of one colour over a
    // work area of another mixes, for a frame, into any hue at all.)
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
  // picture had faded in over it, so for about 0.6 s its lines stopped
  // sharp at the band's edge and its drawings lay beside the new ones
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
    const back = await p.evaluate(() => { const S = map._debug.state, c = S.base.cv; return { o: Number(getComputedStyle(c).opacity), attached: c.isConnected, mode: S.plan.mode, office: Boolean(S.plan.pos.core && S.plan.pos.core.bw) }; });
    ok('  to a conversation and straight back: the empty console\'s picture is shown again', back.o === 1 && back.attached && back.mode === 'home' && back.office, JSON.stringify(back));
    ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 12. The site plan's roads and the words beside them (2026-12-18) ──
  // A haul road and a name or figure line are kept apart: a plate's edge
  // never lies along a road (within 2 px of its curb, neither clear of it nor
  // over the whole road), and no road runs under the page's bar. Each road is
  // read from the plan (its centreline) at the width the module draws it.
  // A "+n more" chip is a button: no road may run on it at all. noroad: the
  // work areas drawn with no road to them.
  // Every road-and-plate walk measures the map at rest (round 6: under load
  // the 1366×768 check caught Quarry's figure line mid-slide, its plate
  // still easing into place (.6 s) after .mn-ready, on a road it ends up
  // clear of; a fixed 900 ms was not always enough). At rest: the figures
  // in, no work area's button or chip moving, and the plan, every button's
  // place and every name's and figure line's box the same across 300 ms,
  // longer than a relayout waits to be laid out (120 ms and a frame).
  async function atRest(p, timeout = 8000) {
    const snap = () => p.evaluate(() => {
      const S = map._debug.state, same = window.__restPlan === S.plan;
      window.__restPlan = S.plan;
      const els = [...document.querySelectorAll('.mn-layer .mn-node, .mn-layer .mn-sub, .mn-layer .mn-label, .mn-layer .mn-line')];
      const box = e => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(v => Math.round(v * 4)).join(','); };
      return { figures: Boolean(S.pulseAt || S.pulseError || S.pulseNone), moving: els.filter(e => e.getAnimations().length).length,
        same, where: els.map(box).join(';') };
    });
    const end = Date.now() + timeout;
    let last = null, s = null;
    while (Date.now() < end) {
      s = await snap();
      const still = s.figures && !s.moving;
      if (still && last && s.same && last.where === s.where) return { rest: true };
      last = still ? s : null;
      await p.waitForTimeout(300);
    }
    return { rest: false, figures: s && s.figures, moving: s && s.moving, samePlan: s && s.same };
  }
  async function roadsAndPlates(p) {
    const r = await atRest(p);
    if (!r.rest) ok('  the map came to rest before its roads were measured', false, JSON.stringify(r));
    return p.evaluate(() => {
      const P = map._debug.state.plan;
      const o = P.compact || P.slim ? 9 : P.mode === 'talk' ? 11 : 13;
      const roads = (P.roads || []).map(r => ({ half: (r.wide ? o + 4 : o) / 2, pts: r.path.pts.map(q => [q.x, q.y]) }));
      const plates = [];
      document.querySelectorAll('.mn-layer .mn-node:not([hidden])').forEach(b => {
        if (getComputedStyle(b).visibility === 'hidden') return;
        const name = (b.querySelector('.mn-label span') || {}).textContent || '?';
        b.querySelectorAll('.mn-label, .mn-line').forEach(e => {
          const r = e.getBoundingClientRect();
          if (!r.width || !r.height || !e.textContent.trim() || getComputedStyle(e).visibility === 'hidden') return;
          plates.push({ what: name + (e.classList.contains('mn-line') ? ' (figure line)' : ''), chip: /^\+\d+ more$/.test(name), l: r.left, t: r.top, r: r.right, b: r.bottom });
        });
      });
      const noroad = (P.shown || []).filter(id => id !== 'core' && id !== 'more' && P.pos[id] && P.pos[id].pw && !(P.routes || {})[id]);
      const bar = document.querySelector('.bar').getBoundingClientRect();
      const y = P.geo && P.geo.core && P.geo.core.yard;
      return { mode: P.mode, compact: Boolean(P.compact), ring: Boolean(P.ring), more: P.more || 0, barBottom: bar.bottom, roads, plates, noroad,
        yard: y ? { l: y.l, t: y.t, r: y.r, b: y.b } : null };
    });
  }
  // Each road walked a pixel at a time, bends and all (round 5: the check
  // passed over the bends, and one lay under "50 POs awaiting" on a 390×844
  // ring): its cross-section there (its width and 2 px either side, square
  // to the road) against each plate. Partly in a plate: the plate's edge
  // lies along the road ("touch"); wholly in it: the road runs under the
  // plate ("over"); any of it in a "+n more" chip: "chip".
  function alongRoads(g) {
    const touch = [], over = [], chip = [];
    const add = (list, w) => { if (!list.includes(w)) list.push(w); };
    let belowBar = Infinity;
    // the part of the line from (x, y) along (dx, dy), t in [0, 1], inside
    // the plate's open box (Liang-Barsky)
    const clip = (x, y, dx, dy, pl) => {
      let t0 = 0, t1 = 1;
      for (const [p, q] of [[-dx, x - pl.l], [dx, pl.r - x], [-dy, y - pl.t], [dy, pl.b - y]]) {
        if (Math.abs(p) < 1e-9) { if (q <= 0) return null; continue; }
        const t = q / p;
        if (p < 0) { if (t > t0) t0 = t; } else if (t < t1) t1 = t;
        if (t0 >= t1) return null;
      }
      return [t0, t1];
    };
    g.roads.forEach(r => {
      const P = r.pts;
      P.forEach(([, y]) => { belowBar = Math.min(belowBar, y - r.half - g.barBottom); });
      for (let i = 0; i + 1 < P.length; i++) {
        const [x0, y0] = P[i], [x1, y1] = P[i + 1], L = Math.hypot(x1 - x0, y1 - y0);
        if (L < 1e-6) continue;
        const nx = -(y1 - y0) / L, ny = (x1 - x0) / L, h = r.half + 2, n = Math.max(1, Math.ceil(L * 2));
        for (let k = 0; k <= n; k++) {
          const x = x0 + (x1 - x0) * k / n, y = y0 + (y1 - y0) * k / n;
          g.plates.forEach(pl => {
            const c = clip(x - nx * h, y - ny * h, 2 * nx * h, 2 * ny * h, pl);
            if (!c || c[1] - c[0] < 1e-6) return;
            if (pl.chip) add(chip, pl.what);
            else add(c[0] <= 1e-6 && c[1] >= 1 - 1e-6 ? over : touch, pl.what);
          });
        }
      }
    });
    return { touch, over, chip, belowBar: Math.round(belowBar * 10) / 10 };
  }
  // Points of a road's centreline inside the office's yard (a road comes in
  // at a gate, its end 1.5 px in from the fence; round 5: one ran across
  // the yard, over the trailer, to the far gate at 360×740).
  const acrossYard = g => !g.yard ? 0 : g.roads.reduce((n, r) => n + r.pts.filter(([x, y]) => x > g.yard.l + 4 && x < g.yard.r - 4 && y > g.yard.t + 2 && y < g.yard.b - 2).length, 0);
  // Each work area's own road (a ring's, a sheet's), walked from the side it
  // leaves by: once out of its pad (the pad and the road's half-width,
  // 2 px given for the rounding), never in it again, and never in the pad
  // of the work area it runs to before its drive in (round 6: on a 640×360
  // sheet Quarry's road left its pad, turned up and ran back along the
  // pad's top, over the pit, to the office's gate).
  const acrossOwnPads = p => p.evaluate(() => {
    const P = map._debug.state.plan, half = (P.compact || P.slim ? 9 : P.mode === 'talk' ? 11 : 13) / 2;
    const box = id => { const q = id !== 'core' && P.pos[id]; return q && q.pw ? { l: q.x - q.pw / 2 - half + 2, r: q.x + q.pw / 2 + half - 2, t: q.y - q.ph / 2 - half + 2, b: q.y + q.ph / 2 + half - 2 } : null; };
    const inB = (q, B) => Boolean(B) && q.x > B.l && q.x < B.r && q.y > B.t && q.y < B.b;
    const across = [];
    let roads = 0;
    (P.links || []).forEach(L => {
      const path = (P.paths || {})[L.a];
      if (!path || !path.pts || path.pts.length < 2) return;
      roads++;
      const pts = path.pts, own = box(L.a), far = box(L.b);
      let i = 0, j = pts.length - 1;
      while (i < pts.length && inB(pts[i], own)) i++;          // the drive out
      while (j >= i && inB(pts[j], far)) j--;                   // the drive in
      const mid = pts.slice(i, j + 1);
      const o = mid.filter(q => inB(q, own)), f = mid.filter(q => inB(q, far));
      if (o.length) across.push(L.a + ' over its own drawing (' + o.length + ' points, from ' + Math.round(o[0].x) + ',' + Math.round(o[0].y) + ')');
      if (f.length) across.push(L.a + ' over ' + L.b + '\'s drawing (' + f.length + ' points)');
    });
    return { roads, across };
  });

  // REGRESSION: on a phone's ring a road ran along the edge of a name or a
  // figure line, half under its plate: "50 POs awaiting" on a 390×844
  // iPhone, "Executive" at 390×800, "3 conversations" at 360×740. A ring's
  // road now takes the way that passes clear of a plate or wholly under it.
  // REGRESSION (round 5): with a busier login's figures (rich) a bend lay
  // under "50 POs awaiting" (390×844, 412×839), a road ran along "300 loads
  // this week" (360×740, 353×745, 360×732) and over "+4 more", and along
  // Paving's line (412×915); holding all thirteen, a road ran over "+6
  // more" (390×844). Each seating is now tried until one has no plate on a
  // road, bends and all, and the "+n more" chip is kept clear like a name.
  // A road wholly under a plate ("over") is allowed, as a map's label sits
  // across its road (round 3's rule: better than a plate's end on it), but
  // a seating with none is taken where there is one (n9: at 390×844 the
  // seating with no edge on a bend had "50 POs awaiting" across the left
  // road; section 14 holds it clear).
  await section('a phone ring: no name or figure line along a haul road', async () => {
    const cases = [[390, 844], [390, 800], [360, 740]].map(([w, h]) => [w, h, {}])
      .concat([[390, 844], [412, 839], [393, 851], [412, 915], [360, 740], [353, 745], [360, 732], [393, 727]].map(([w, h]) => [w, h, { rich: true }]))
      .concat([[390, 844, { rich: true, profile: 'all' }], [412, 915, { rich: true, profile: 'all' }]]);
    for (const [w, h, o] of cases) {
      // (a phone's own ratio: the plan snaps to device pixels)
      const p = await open(Object.assign({ viewport: { width: w, height: h }, mobile: true, dsf: w === 412 ? 2.625 : 3, settle: 900 }, o));
      const g = await roadsAndPlates(p), a = alongRoads(g);
      const who = o.profile === 'all' ? ', all thirteen' : o.rich ? ', a busier login' : '';
      ok(w + '×' + h + who + ': a ring of roads, and no name or figure line\'s edge along one, bends and all',
        g.compact && g.ring && g.roads.length >= 4 && g.plates.length >= 8 && a.touch.length === 0, JSON.stringify({ touch: a.touch, over: a.over, roads: g.roads.length }));
      ok('  no road on "+n more"' + (g.more ? ' (+' + g.more + ')' : ''), a.chip.length === 0, JSON.stringify(a.chip));
      ok('  every work area drawn has its road', g.noroad.length === 0, JSON.stringify(g.noroad));
      ok('  no road across the office\'s yard', Boolean(g.yard) && acrossYard(g) === 0, JSON.stringify({ yard: g.yard, inside: acrossYard(g) }));
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
  });

  // REGRESSION: at 1280×720 the haul road along the top of the plan ran
  // 2 px under the page's bar (5 px at 1280×660): the plan now starts low
  // enough for the road to clear the bar.
  await section('a short desk: the haul roads stay clear of the bar', async () => {
    for (const vp of [{ width: 1280, height: 720 }, { width: 1280, height: 660 }, { width: 1366, height: 768 }]) {
      const p = await open({ viewport: vp, settle: 900 });
      const g = await roadsAndPlates(p), a = alongRoads(g);
      ok(vp.width + '×' + vp.height + ': every road at least 8 px below the bar',
        g.mode === 'home' && !g.compact && g.roads.length >= 4 && a.belowBar >= 8, JSON.stringify({ belowBar: a.belowBar, roads: g.roads.length }));
      ok('  and no name or figure line along a road', a.touch.length === 0 && a.over.length === 0, JSON.stringify(a));
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
  });

  // REGRESSION (round 6): figures read after the plan was first drawn (a
  // slow read of the figures; the 1366×768 check under load) were laid out
  // again, but the picture already drawn for the same places was used, with
  // its roads laid for names with no figure line: the road ran along the
  // end of Quarry's "300 loads this week" until the next layout. The
  // figures here come 1.5 s after everything else.
  await section('figures read after the plan is drawn: the roads laid again', async () => {
    for (const [vp, o] of [[{ width: 1366, height: 768 }, {}], [{ width: 1280, height: 720 }, {}], [{ width: 1440, height: 900 }, {}], [{ width: 1100, height: 800 }, {}],
      [{ width: 390, height: 844 }, { mobile: true, dsf: 3, rich: true }]]) {
      const p = await open(Object.assign({ viewport: vp, pulseDelay: 1500, settle: 1 }, o));
      const first = await p.evaluate(() => ({ figures: Boolean(map._debug.state.pulse), drawn: Boolean(map._debug.state.plan && map._debug.state.plan.roads && map._debug.state.plan.roads.length) }));
      await p.waitForFunction(() => Boolean(map._debug.state.pulse), null, { timeout: 6000 }).catch(() => {});
      const g = await roadsAndPlates(p), a = alongRoads(g);
      const lines = g.plates.filter(x => / \(figure line\)$/.test(x.what) && !/^(Documents|History|Docs)/.test(x.what)).length;
      const where = vp.width + '×' + vp.height + (o.mobile ? ' phone' : '');
      ok(where + ': the plan drawn before the figures came, then their lines shown', first.drawn && !first.figures && lines >= 4, JSON.stringify({ first, lines }));
      // (a phone's ring may take a road wholly under a plate, never along its edge)
      ok('  and no name or figure line along a road once they are' + (g.ring ? ' (a ring: none with its edge on one)' : ''),
        g.roads.length >= 4 && a.touch.length === 0 && (g.ring || a.over.length === 0) && a.chip.length === 0, JSON.stringify(a));
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
  });

  // REGRESSION: on a 1000-1100 px desk the margin's spine ran along the
  // ends of the longer names and figure lines ("300 loads this week",
  // "Kiewit Pinetree"), on the empty console and beside a conversation. A
  // margin under 180 px now takes the narrower road, keeps a lane for it,
  // and breaks a figure line too wide for the rest onto two lines.
  await section('a narrow desk: the spine clear of the names and figure lines', async () => {
    for (const w of [1000, 1024, 1080, 1100]) {
      for (const talk of [false, true]) {
        const p = await open({ viewport: { width: w, height: 800 }, settle: 900 });
        if (talk) { await ask(p, 'How many active jobs?'); await p.waitForTimeout(1200); }
        await away(p);
        const g = await roadsAndPlates(p), a = alongRoads(g);
        ok(w + '×800' + (talk ? ', a conversation' : '') + ': no name or figure line along a road',
          g.mode === (talk ? 'talk' : 'home') && !g.compact && g.roads.length >= 4 && g.plates.length >= 8 && a.touch.length === 0 && a.over.length === 0, JSON.stringify(a));
        ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
        await close(p);
      }
    }
  });

  // ── 13. Found by the verifier (site plan round 5, 2026-12-19) ────────
  // REGRESSION: on a phone on its side the Change sheet's map laid names
  // on names and on other work areas' drawings, and left work areas with no
  // road (640×360, 667×375, 750×342; an admin login and all thirteen). The
  // wide sheet is now seated like the ring, only clear (no plate on
  // another, none on another's drawing, every work area with its road),
  // else it is the tiles, the card docked beside them. A sheet's map is
  // walked for roads along a plate like the ring (960×600, all thirteen:
  // the sheet's names show at 11.5 px but were reckoned at 12.5, and a
  // road the plan thought under "Kiewit Pinetree" ran along its end).
  await section('a phone on its side: the Change sheet', async () => {
    for (const [w, h, prof, plain] of [[640, 360, 'admin'], [667, 375, 'admin'], [750, 342, 'admin'], [640, 360, 'all'], [667, 375, 'all'], [750, 342, 'all'], [844, 390, 'admin'], [844, 390, 'all'],
      [896, 414, 'all'], [960, 600, 'all'], [640, 360, 'small'], [700, 360, 'small'], [640, 360, 'small', 'plain'], [700, 360, 'small', 'plain']]) {
      const p = await open({ viewport: { width: w, height: h }, mobile: true, profile: prof, rich: !plain, flat: Boolean(plain), settle: 900 });
      await p.locator('#mathis-focus .mathis-scope').tap();
      await p.waitForTimeout(900);
      const r = await p.evaluate(() => {
        const S = map._debug.state, P = S.plan, st = document.querySelector('.mn-stage').getBoundingClientRect();
        const R = e => e.getBoundingClientRect();
        const vis = e => e && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none' && R(e).width > 0;
        const plates = [], tiles = [], names = [];
        S.nodes.forEach(n => {
          if (!n.el || n.el.hidden) return;
          const t = R(n.el);
          names.push(n.name || '');
          tiles.push({ id: n.id, l: t.left, t: t.top, r: t.right, b: t.bottom });
          ['.mn-label', '.mn-line'].forEach(s => { const e = n.el.querySelector(s); if (vis(e)) { const b = R(e); plates.push({ id: n.id, s, l: b.left, t: b.top, r: b.right, b: b.bottom }); } });
        });
        const pads = (P.shown || []).filter(id => P.pos[id] && P.pos[id].pw).map(id => { const q = P.pos[id]; return { id, l: st.left + q.x - q.pw / 2, r: st.left + q.x + q.pw / 2, t: st.top + q.y - q.ph / 2, b: st.top + q.y + q.ph / 2 }; });
        const ov = (a, b) => Math.max(0, Math.min(a.r, b.r) - Math.max(a.l, b.l)) * Math.max(0, Math.min(a.b, b.b) - Math.max(a.t, b.t));
        const out = [];
        for (let i = 0; i < plates.length; i++) for (let j = i + 1; j < plates.length; j++) {
          const a = plates[i], b = plates[j];
          if (a.id !== b.id && ov(a, b) > 4) out.push(a.id + a.s + ' on ' + b.id + b.s);
        }
        plates.forEach(a => pads.forEach(d => { if (d.id !== a.id && ov(a, d) > 4) out.push(a.id + a.s + ' on the drawing of ' + d.id); }));
        const noroad = P.tiles ? [] : (P.shown || []).filter(id => id !== 'core' && id !== 'more' && P.pos[id] && P.pos[id].pw && !(P.routes || {})[id]);
        const card = document.querySelector('.mn-card.on'), cb = card ? R(card) : null;
        const under = !P.tiles || !cb ? [] : tiles.filter(t => t.r > cb.left && t.l < cb.right && t.b > cb.top && t.t < cb.bottom).map(t => t.id);
        return { sheet: Boolean(P.sheet), tiles: Boolean(P.tiles), side: document.querySelector('.mn-layer').classList.contains('mn-side'), more: P.more || 0, names, overlaps: out, noroad, under, card: Boolean(cb) };
      });
      const held = Object.keys(PROFILES[prof]).map(k => DIVS[k]);
      const all = held.every(n => r.names.includes(n));
      const who = (prof === 'all' ? ', all thirteen' : prof === 'small' ? ', Turf, Paving and Quarry' : '') + (plain ? ' (one figure each, no documents)' : '');
      ok(w + '×' + h + who + ': the sheet is a clear map or the tiles' + (r.tiles ? ' (tiles)' : ' (map)'),
        r.sheet && (r.tiles ? r.side && r.card && r.under.length === 0 : r.overlaps.length === 0 && r.noroad.length === 0),
        JSON.stringify({ tiles: r.tiles, side: r.side, card: r.card, under: r.under, overlaps: r.overlaps.slice(0, 6), noroad: r.noroad }));
      ok('  every division there to pick, none behind "+n more"', all && r.more === 0, JSON.stringify({ more: r.more, names: r.names }));
      if (!r.tiles) {
        const g = await roadsAndPlates(p), a = alongRoads(g);
        ok('  and no name or figure line\'s edge along a road, bends and all', g.roads.length >= 4 && a.touch.length === 0 && a.chip.length === 0, JSON.stringify({ touch: a.touch, chip: a.chip, over: a.over }));
        const own = await acrossOwnPads(p);
        ok('  and no road across its own work area\'s drawing past the drive out, or the one it drives into', own.roads >= 3 && own.across.length === 0, JSON.stringify(own));
      }
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
  });

  // REGRESSION: while an answer came, the map's frame round the bar's hard
  // hat (x 11-37 at 1440) touched the "M" of "Mathis" (from x 36.8): the hat
  // took 8 px of the bar for its 16 px. It takes 11 now, and the frame is
  // 4 px clear of the word. A page still cached from before the site plan
  // (b5a1c2e's mathis.html, its mark the 8 px round dot) gets the frame round
  // the dot, 4 px clear of the word too (with the frame 5 px round the mark,
  // as it was, it came within 4 px of the M there). That page is served with
  // the m16 widget it shipped with and with today's, both under today's map.
  // The page as the site plan shipped (103ea23's, the hat) with its m17
  // widget, and the m17 widget under today's page, get the frame round the
  // hat as today's widget does.
  await section('the busy frame beside "Mathis" in the bar', async () => {
    ok('the page from before the site plan to test with (' + (S.dotFrom || 'none') + ')', Boolean(S.dotFrom));
    for (const [vp, dsf, page, widget] of [[{ width: 1440, height: 900 }, 1], [{ width: 1440, height: 900 }, 2], [{ width: 1024, height: 768 }, 1],
      [{ width: 1440, height: 900 }, 1, 'dot', 'm16'], [{ width: 1440, height: 900 }, 2, 'dot'], [{ width: 1024, height: 768 }, 1, 'dot', 'm16'],
      [{ width: 1440, height: 900 }, 1, 'm17', 'm17'], [{ width: 1024, height: 768 }, 1, undefined, 'm17']]) {
      if (page === 'dot' && !S.dotFrom) continue;
      if ((page === 'm17' && !S.m17PageFrom) || (widget === 'm17' && !S.m17From)) continue;
      const p = await open({ viewport: vp, dsf, page, widget, answerMs: 3200, settle: 800 });
      await p.click('#mathis-input');
      await p.fill('#mathis-input', 'While it answers');
      await p.keyboard.press('Enter');
      await p.waitForTimeout(900);
      await away(p);
      const r = await p.evaluate(() => {
        const g = document.querySelector('.mn-glow.core'), fr = g.firstElementChild.getBoundingClientRect();
        const mark = document.querySelector('.bar .mark'), i = mark.querySelector('i'), hat = i.getBoundingClientRect(), cs = getComputedStyle(i);
        let t = null;
        const tw = document.createTreeWalker(mark, NodeFilter.SHOW_TEXT);
        for (let n; (n = tw.nextNode());) if (n.textContent.trim()) t = n;
        const rg = document.createRange(); rg.selectNodeContents(t);
        const word = rg.getBoundingClientRect();
        return { busy: g.classList.contains('busy') && map._debug.state.busy === true, mode: map.mode(), o: Number(getComputedStyle(g).opacity),
          dot: hat.width === 8 && hat.height === 8 && cs.borderTopLeftRadius === '50%' && /none/.test(cs.maskImage || cs.webkitMaskImage || 'none'),
          frame: [fr.left, fr.top, fr.right, fr.bottom].map(v => +v.toFixed(1)), hat: [hat.left, hat.top, hat.right, hat.bottom].map(v => +v.toFixed(1)), word: +word.left.toFixed(1) };
      });
      const gap = +(r.word - r.frame[2]).toFixed(1);
      const what = page === 'dot' ? ', the page from before the site plan (its 8 px round dot), ' + (widget === 'm16' ? 'the m16 widget' : 'today\'s widget')
        : page === 'm17' ? ', the page as the site plan shipped (m17), the m17 widget' : widget === 'm17' ? ', today\'s page, the m17 widget' : '';
      if (page === 'dot') ok(vp.width + '×' + vp.height + ' at ' + dsf + 'x' + what + ': its mark is the round dot', r.dot, JSON.stringify(r));
      ok(vp.width + '×' + vp.height + ' at ' + dsf + 'x' + what + ': while an answer comes the frame is up round the ' + (page === 'dot' ? 'dot' : 'hat') + ', ' + gap + ' px clear of "Mathis"',
        r.busy && r.mode === 'talk' && r.o > 0.3 && gap >= 4 && r.frame[0] <= r.hat[0] + 1 && r.frame[2] >= r.hat[2] - 4 && r.frame[1] <= r.hat[1] && r.frame[3] >= r.hat[3], JSON.stringify(Object.assign({ gap }, r)));
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await p.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 8000 });
      await close(p);
    }
  });

  // REGRESSION: in forced colours (Windows high contrast) the bar's hat, a
  // mask over its background, was painted in the system's Canvas colour and
  // vanished, and the map's frame round it while an answer came was an
  // empty box beside the word. The hat keeps the system's text colour; the
  // frame is not drawn there.
  await section('forced colours: the bar\'s hat and the busy frame', async () => {
    const dec = await browser.newPage();
    for (const dark of [true, false]) {
      const p = await open({ forced: true, dark, answerMs: 3200, settle: 800 });
      const box = await p.evaluate(() => { const b = document.querySelector('.bar .mark i').getBoundingClientRect(); return { x: b.left, y: b.top, width: b.width, height: b.height }; });
      const png = await p.screenshot({ clip: box });
      const ink = await dec.evaluate(async b64 => {
        const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = 'data:image/png;base64,' + b64; });
        const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
        const x = c.getContext('2d'); x.drawImage(img, 0, 0);
        const d = x.getImageData(0, 0, c.width, c.height).data, bg = [d[0], d[1], d[2]];
        let n = 0;
        for (let o = 0; o < d.length; o += 4) if (Math.abs(d[o] - bg[0]) + Math.abs(d[o + 1] - bg[1]) + Math.abs(d[o + 2] - bg[2]) > 150) n++;
        return n;
      }, png.toString('base64'));
      ok('forced colours (' + (dark ? 'dark' : 'light') + '): the bar\'s hat is drawn (' + ink + ' px in the text colour)', ink >= 40, String(ink));
      await p.click('#mathis-input');
      await p.fill('#mathis-input', 'While it answers');
      await p.keyboard.press('Enter');
      await p.waitForTimeout(900);
      const g = await p.evaluate(() => { const e = document.querySelector('.mn-glow.core'); return { busy: map._debug.state.busy === true, display: getComputedStyle(e).display }; });
      ok('  while an answer comes, no empty frame beside the word', g.busy && g.display === 'none', JSON.stringify(g));
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await p.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 8000 });
      await close(p);
    }
    await dec.close();
  });

  // REGRESSION: at a fractional device ratio (125 % and 150 % on Windows,
  // 2.625 on many Android phones) the trucks were soft: the effects canvas
  // was drawn at one CSS pixel and the browser smoothed it up. It is now
  // drawn at the screen's own ratio, on whole device pixels, its box on
  // whole device pixels too, and a truck's every pixel is solid.
  await section('trucks at a fractional device ratio', async () => {
    for (const [vp, dsf, mobile] of [[{ width: 1440, height: 900 }, 1.25], [{ width: 1440, height: 900 }, 1.5], [{ width: 412, height: 915 }, 2.625, true]]) {
      const p = await open({ viewport: vp, dsf, mobile, settle: 900 });
      await away(p);
      let r = null;
      for (let i = 0; i < 40 && !(r && r.ink); i++) {
        await p.waitForTimeout(150);
        r = await p.evaluate(() => {
          const fx = document.querySelector('.mn-fx'), k = devicePixelRatio;
          const cw = parseFloat(fx.style.width), ch = parseFloat(fx.style.height), l = parseFloat(fx.style.left) || 0, t = parseFloat(fx.style.top) || 0;
          const st = document.querySelector('.mn-stage').getBoundingClientRect();
          const whole = v => Math.abs(v - Math.round(v)) < 0.01;
          const x = fx.getContext('2d'), d = x.getImageData(0, 0, fx.width, fx.height).data, W = fx.width, H = fx.height;
          // solid: every pixel a truck covers shares its alpha with a
          // neighbour (a smoothed edge is a lone step of alpha)
          let ink = 0, lone = 0;
          const A = (i, j) => (i < 0 || j < 0 || i >= W || j >= H) ? -1 : d[(j * W + i) * 4 + 3];
          for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
            const a = A(i, j);
            if (!a) continue;
            ink++;
            if (![A(i - 1, j), A(i + 1, j), A(i, j - 1), A(i, j + 1)].some(b => Math.abs(b - a) <= 2)) lone++;
          }
          return { k, backing: +(fx.width / cw).toFixed(3), aligned: whole(fx.width) && whole(cw * k) && whole((st.left + l) * k) && whole((st.top + t) * k) && whole(ch * k), ink, lone };
        });
      }
      ok(vp.width + '×' + vp.height + ' at ' + dsf + 'x: the trucks\' canvas at the screen\'s ratio (' + (r && r.backing) + '), on whole device pixels',
        Boolean(r) && Math.abs(r.backing - dsf) < 0.01 && r.aligned, JSON.stringify(r));
      ok('  trucks drawn, every pixel of them solid', Boolean(r) && r.ink > 0 && r.lone <= r.ink * 0.02, JSON.stringify(r));
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
  });

  // REGRESSION: on the empty console the main haul road began 14 px along
  // the spine's bend, a lane wider than the spine (2 px a side), so where
  // the spine's rounded corner met it the curb stepped out: a 2 px notch.
  // Read from the plan: where a wide road begins on another road, each
  // corner of its start (1 px back) lies on a road's surface: the curb runs
  // on from the narrower road's, or its step is inside a spur's junction.
  await section('the main haul road meets the spine with no notch', async () => {
    for (const [vp, talk] of [[{ width: 1440, height: 900 }], [{ width: 1280, height: 720 }], [{ width: 1920, height: 1080 }], [{ width: 1024, height: 768 }], [{ width: 1440, height: 900 }, true]]) {
      const p = await open({ viewport: vp, settle: 900 });
      if (talk) { await ask(p, 'How many active jobs?'); await p.waitForTimeout(1200); }
      const g = await p.evaluate(() => {
        const P = map._debug.state.plan, ii = P.compact || P.slim ? 7 : P.mode === 'talk' ? 9 : 11;
        return { mode: P.mode, roads: (P.roads || []).map(r => ({ half: (r.wide ? ii + 4 : ii) / 2, wide: Boolean(r.wide), pts: r.path.pts.map(q => [q.x, q.y]) })) };
      });
      // on a road's surface: within its half width of a leg, not past its
      // butt ends
      const on = (x, y, r) => {
        const P = r.pts;
        for (let i = 0; i + 1 < P.length; i++) {
          const [ax, ay] = P[i], [bx, by] = P[i + 1], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
          if (L2 < 1e-9) continue;
          let t = ((x - ax) * dx + (y - ay) * dy) / L2;
          if ((i === 0 && t < 0) || (i === P.length - 2 && t > 1)) continue;
          t = Math.max(0, Math.min(1, t));
          if (Math.hypot(x - ax - t * dx, y - ay - t * dy) <= r.half + 0.25) return true;
        }
        return false;
      };
      const notches = [];
      let starts = 0;
      g.roads.forEach((A, ai) => {
        if (!A.wide || A.pts.length < 2) return;
        const [sx, sy] = A.pts[0], j = A.pts.findIndex(q => Math.hypot(q[0] - sx, q[1] - sy) > 0.5);
        if (j < 0) return;
        const L = Math.hypot(A.pts[j][0] - sx, A.pts[j][1] - sy), dx = (A.pts[j][0] - sx) / L, dy = (A.pts[j][1] - sy) / L;
        const others = g.roads.filter((r, k) => k !== ai);
        if (!others.some(r => on(sx - dx, sy - dy, r))) return;     // a free end (at the office's gate, say)
        starts++;
        for (const s of [-1, 1]) {
          const x = sx - dx + s * -dy * (A.half - 0.5), y = sy - dy + s * dx * (A.half - 0.5);
          if (!others.some(r => on(x, y, r))) notches.push([Math.round(x), Math.round(y)]);
        }
      });
      ok(vp.width + '×' + vp.height + (talk ? ', a conversation' : '') + ': every wide road begun on another, with no notch at its start (' + starts + ')',
        g.mode === (talk ? 'talk' : 'home') && notches.length === 0, JSON.stringify({ starts, notches }));
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
  });

  // REGRESSION: taking the map away (destroy) left body.mn-backdrop on a
  // short phone, so the widget's hint still spoke of the backdrop.
  await section('destroy leaves nothing on the page', async () => {
    const p = await open({ viewport: { width: 390, height: 664 }, mobile: true, settle: 900 });
    const before = await p.evaluate(() => document.body.className);
    await p.evaluate(() => map.destroy());
    const after = await p.evaluate(() => ({ cls: document.body.className, left: document.querySelectorAll('.mn-stage,.mn-layer,.mn-card').length }));
    ok('on a short phone the map marks its backdrop on the page', /\bmn-backdrop\b/.test(before), before);
    ok('  destroy takes the mark and the map away', !/\bmn-(backdrop|has-ring)\b/.test(after.cls) && after.left === 0, JSON.stringify(after));
    ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 14. Polish (n9, 2026-12-19) ──────────────────────────────────────
  // REGRESSION (n8): when an answer finished in a conversation a dashed
  // line stepped out once from the yard, but a conversation has no yard:
  // the core is the bar's hard hat, so the line stepped out over the bar,
  // a faint grey dashed box (about 75 × 79 px) at the top left of the
  // console. It steps out only from the office's yard now. Each frame from
  // the question to 1.6 s after the answer is watched: the map's list of
  // those lines, and any ink of its effects over the bar once the answer is
  // in (while it comes the busy frame is round the hat, as it should be).
  const watchFx = p => p.evaluate(() => {
    const w = window.__fx = { rings: 0, ink: 0, frames: 0, inkOn: false, stop: false };
    const fx = document.querySelector('.mn-fx'), c = fx && fx.getContext('2d');
    (function f() {
      const st = map && map._debug && map._debug.state;
      if (st) w.rings = Math.max(w.rings, st.rings.length);
      if (c && w.inkOn) {
        const bar = document.querySelector('.bar').getBoundingClientRect(), r = fx.getBoundingClientRect(), k = fx.width / (r.width || 1);
        const x0 = Math.max(0, bar.left - r.left), y0 = Math.max(0, bar.top - r.top), x1 = Math.min(r.width, bar.right - r.left), y1 = Math.min(r.height, bar.bottom - r.top);
        if (x1 > x0 && y1 > y0) {
          const d = c.getImageData(Math.floor(x0 * k), Math.floor(y0 * k), Math.max(1, Math.ceil((x1 - x0) * k)), Math.max(1, Math.ceil((y1 - y0) * k))).data;
          for (let i = 3; i < d.length; i += 4) if (d[i] > 8) w.ink++;
        }
      }
      w.frames++;
      if (!w.stop) requestAnimationFrame(f);
    })();
  });
  await section('n9: no dashed line over the bar when an answer finishes in a conversation', async () => {
    for (const [vp, o] of [[{ width: 1440, height: 900 }, {}], [{ width: 1440, height: 900 }, { dsf: 2 }], [{ width: 1024, height: 768 }, {}],
      [{ width: 390, height: 844 }, { mobile: true, dsf: 3 }]]) {
      const p = await open(Object.assign({ viewport: vp, settle: 800 }, o));
      await watchFx(p);
      await ask(p, 'How many active jobs?');
      await p.evaluate(() => { window.__fx.inkOn = true; });
      await p.waitForTimeout(1600);
      const w = await p.evaluate(() => { window.__fx.stop = true; return Object.assign({ mode: map.mode() }, window.__fx); });
      const where = vp.width + '×' + vp.height + (o.dsf ? ' at ' + o.dsf + 'x' : '') + (o.mobile ? ' phone' : '');
      ok(where + ': the answer finished in a conversation, and no line stepped out (none over the bar)',
        w.mode === 'talk' && w.frames > 20 && w.rings === 0 && w.ink === 0, JSON.stringify(w));
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
    // The office's yard still steps its line out: an answer that finishes
    // once New has taken the conversation away (the empty console's plan).
    const p = await open({ settle: 800 });
    await watchFx(p);
    await p.evaluate(() => { map.ask(); map.setMode('home'); });
    await p.waitForTimeout(900);
    await p.evaluate(() => map.done());
    await p.waitForTimeout(300);
    const w = await p.evaluate(() => { window.__fx.stop = true; return Object.assign({ mode: map.mode(), yard: Boolean(map._debug.state.plan.geo && map._debug.state.plan.geo.core) }, window.__fx); });
    ok('on the empty console the yard steps its line out once when an answer finishes', w.mode === 'home' && w.rings === 1, JSON.stringify(w));
    ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // REGRESSION (n8): on a 390×844 iPhone with a busier login's figures the
  // road round the left of the ring ran under Purchase Orders' "50 POs
  // awaiting", and on a phone on its side (844×390) the Change sheet's road
  // ran under it too: allowed then (a road wholly under a plate), but the
  // figure line read as struck through. A seating with no road under a name
  // or a figure line is taken where there is one; at 390×844 there is.
  // REGRESSION (n9 as first made): only names and figure lines moved 5 px
  // in from the screen's sides were tried, so on a 430×932 iPhone the road
  // round the left still ran under "50 POs awaiting" for both logins, and at
  // 393×851 one ran under Docs' "4 documents". They are tried 10 and 15 px
  // in too, then with that figure line on two lines. (At 375×812, and at
  // 393×851 with the plain figures, no seating with every work area is
  // clear: one road stays under "50 POs awaiting" there, not checked here.)
  await section('n9: a phone\'s roads off the Purchase Orders figure line', async () => {
    for (const [w, h, o] of [[390, 844, {}], [844, 390, { sheet: true }], [390, 844, { plain: true }], [430, 932, {}], [430, 932, { plain: true }], [393, 851, {}]]) {
      const p = await open({ viewport: { width: w, height: h }, mobile: true, dsf: 3, rich: !o.plain, settle: 900 });
      if (o.sheet) { await p.locator('#mathis-focus .mathis-scope').tap(); await p.waitForTimeout(900); }
      const g = await roadsAndPlates(p), a = alongRoads(g);
      const po = [...a.over, ...a.touch].filter(x => /^(Purchase Orders|POs|Purchasing)/.test(x));
      const where = w + '×' + h + (o.plain ? ', the plain figures' : ', a busier login') + (o.sheet ? ', the Change sheet' : ', the ring');
      ok(where + ': no road under or along Purchase Orders\' name or figure line', g.roads.length >= 4 && po.length === 0 && a.touch.length === 0 && a.chip.length === 0,
        JSON.stringify({ po, over: a.over, touch: a.touch }));
      if (!o.sheet) {
        ok('  and no road under any name or figure line', g.ring && a.over.length === 0, JSON.stringify(a.over));
        const plan = await p.evaluate(() => { const P = map._debug.state.plan; return { shown: (P.shown || []).length, more: P.more || 0 }; });
        ok('  with every work area on the ring (none to "+n more")', plan.more === 0, JSON.stringify(plan));
      }
      ok('  every work area drawn has its road', g.noroad.length === 0, JSON.stringify(g.noroad));
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
  });

  // REGRESSION (n8): at 1000-1024 px holding all thirteen divisions,
  // "Intercompany" in the right margin lay on the margin's road at the
  // screen's edge (887-997 at 1000 px, the road's centre at 991.5). Where a
  // name would lie on that road a shorter one takes its place on the map
  // alone ("Interco"; the chip by the prompt and a screen reader keep
  // "Intercompany"); at 1100 the whole name fits.
  await section('n9: "Intercompany" clear of the margin\'s road on a narrow desk with all thirteen', async () => {
    for (const w of [1000, 1024, 1100]) {
      for (const talk of [false, true]) {
        const p = await open({ viewport: { width: w, height: 800 }, profile: 'all', settle: 900 });
        if (talk) { await ask(p, 'How many active jobs?'); await p.waitForTimeout(1200); }
        await away(p);
        const g = await roadsAndPlates(p), a = alongRoads(g);
        const ic = [...a.over, ...a.touch].filter(x => /^Interco/.test(x));
        const lab = await p.evaluate(() => {
          const n = [...document.querySelectorAll('.mn-layer .mn-node:not([hidden])')].find(b => /^Interco/.test((b.querySelector('.mn-label span') || {}).textContent || ''));
          if (!n) return null;
          const r = n.querySelector('.mn-label').getBoundingClientRect();
          return { text: n.querySelector('.mn-label span').textContent, aria: n.getAttribute('aria-label') || '', l: Math.round(r.left), r: Math.round(r.right), vw: innerWidth };
        });
        const where = w + '×800, all thirteen' + (talk ? ', a conversation' : '');
        ok(where + ': "' + (lab && lab.text) + '" clear of every road', g.mode === (talk ? 'talk' : 'home') && Boolean(lab) && ic.length === 0 && lab.r <= lab.vw,
          JSON.stringify({ lab, ic }));
        ok('  ' + (w >= 1100 ? 'the whole name' : 'the shorter name on the map, the whole one for a screen reader'),
          Boolean(lab) && (w >= 1100 ? lab.text === 'Intercompany' && !lab.aria : lab.text === 'Interco' && /Intercompany/.test(lab.aria)), JSON.stringify(lab));
        if (w === 1000 && !talk && lab) {
          await click(p, lab.text);
          ok('  chosen, the chip by the prompt names "Intercompany"', JSON.stringify(await chips(p)) === '["Intercompany"]', JSON.stringify(await chips(p)));
        }
        ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
        await close(p);
      }
    }
  });

  // REGRESSION (the page with n8): on an iPhone SE (375 × 667) the bar ran
  // 5 px past the screen for a login without "Changes" (New, Library,
  // History, Divisions and the synced dot): the page was 380 px wide and
  // the dot cut off at the edge. At 320 px no login's bar fitted. Every
  // login's bar is a little tighter on a phone now, and under 375 px the
  // mark ("Back to divisions") stands in for "Divisions" in a bar with
  // "Changes".
  // REGRESSION (n9 as first made): the mark stood in for "Divisions" under
  // 375 px for every login, so on a 360 px Android phone a login without
  // "Changes" lost "Divisions" though its bar had about 38 px to spare. It
  // keeps it down to 345 px (it needs about 322).
  await section('n9 page: the bar on an iPhone SE and a 320 px phone', async () => {
    for (const [w, h, rich] of [[375, 667, false], [375, 667, true], [320, 568, false], [320, 568, true], [360, 740, true], [360, 740, false], [345, 740, false], [344, 740, false]]) {
      const p = await open({ viewport: { width: w, height: h }, mobile: true, dsf: 2, rich, settle: 900 });
      await p.waitForFunction(() => !document.getElementById('synced').hidden, null, { timeout: 5000 }).catch(() => {});
      const b = await p.evaluate(() => {
        const bar = document.querySelector('.bar');
        const kids = [...bar.children].filter(el => el.getClientRects().length && getComputedStyle(el).display !== 'none');
        const rs = kids.map(el => { const r = el.getBoundingClientRect(); return { what: el.id || el.textContent.trim() || el.className, l: r.left, r: r.right, mid: (r.top + r.bottom) / 2 }; }).sort((x, y) => x.l - y.l);
        const edge = window.visualViewport ? visualViewport.width : innerWidth;
        const div = [...bar.querySelectorAll('a.btn')].find(a => a.textContent.trim() === 'Divisions');
        const mark = bar.querySelector('.mark');
        return {
          vw: innerWidth, layout: document.documentElement.clientWidth, bar: bar.scrollWidth + '/' + bar.clientWidth,
          barOver: bar.scrollWidth > bar.clientWidth + 1, docOver: document.documentElement.scrollWidth > edge + 1,
          inside: rs.every(r => r.l >= -0.5 && r.r <= edge + 0.5), apart: rs.every((r, i) => !i || r.l >= rs[i - 1].r - 0.5),
          oneLine: rs.every(r => Math.abs(r.mid - rs[0].mid) < 3), items: rs.map(r => r.what + ' ' + Math.round(r.l) + '..' + Math.round(r.r)),
          divisions: Boolean(div && div.getClientRects().length && getComputedStyle(div).display !== 'none'),
          markTo: mark && mark.getAttribute('href'), changes: !document.getElementById('openLog').hidden,
          synced: !document.getElementById('synced').hidden,
        };
      });
      const who = rich ? 'an admin (Changes)' : 'a login without Changes';
      ok(w + '×' + h + ', ' + who + ': the bar on one line, on the screen, the page no wider than the phone',
        !b.barOver && !b.docOver && b.vw === w && b.layout === w && b.inside && b.apart && b.oneLine && b.synced && b.changes === rich, JSON.stringify(b));
      const shown = w >= (rich ? 375 : 345);
      ok('  ' + (shown ? '"Divisions" in the bar' : 'no "Divisions" in the bar; the mark goes to the divisions'),
        shown ? b.divisions : !b.divisions && b.markTo === 'divisions.html', JSON.stringify({ divisions: b.divisions, markTo: b.markTo }));
      ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    }
  });

  // The n8 map (73f77f9's) is still cached by browsers that loaded the page
  // before n9, and a page cached then pins mathis-neurons.js?v=n8, which a
  // browser without it in its cache fetches as today's map (n9). The n8
  // map under today's page and widget, and today's map under the m19 and
  // m17 pages with the widgets they shipped with, draw, narrow the next
  // question when a work area is chosen, and are answered, with no errors.
  await section('n9: the n8 map under today\'s page, and today\'s map under the m19 and m17 pages', async () => {
    ok('the n8 map to test with (' + (S.n8From || 'none') + ')', Boolean(S.n8From));
    if (!S.n8From) return;
    for (const [map, widget, page] of [['n8'], ['current', 'm19', 'm19'], ['current', 'm17', 'm17']]) {
      if ((page === 'm19' && !S.m19PageFrom) || (page === 'm17' && !S.m17PageFrom)) { ok('the ' + page + ' page and widget to test with', false); continue; }
      const what = map === 'n8' ? 'the n8 map under today\'s page' : 'today\'s map under the ' + page + ' page and widget';
      for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        const desk = vp.width >= 1000;
        const p = await open({ map, widget, page, viewport: vp, mobile: !desk, dsf: desk ? 1 : 3 });
        const url = S.mapUrl;
        const names = await labels(p);
        ok(what + ' (' + vp.width + '\u00d7' + vp.height + ', ' + url + '): the map draws its work areas', names.includes(desk ? 'Turf Management' : 'Turf'),
          JSON.stringify({ url, names }));
        await click(p, desk ? 'Turf Management' : 'Turf');
        const asked = await ask(p, 'What is open on Turf?');
        const post = lastPost();
        ok('  choosing Turf narrows the question, and it is answered', asked && JSON.stringify(post.focus) === '{"divisions":["turf"]}'
          && /stand-in figures/.test(await p.textContent('#mathis-log')), JSON.stringify(post.focus));
        ok('  no page or console errors', p.errors.length === 0, p.errors.join(' | '));
        await close(p);
      }
    }
  });

  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
