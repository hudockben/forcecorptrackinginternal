#!/usr/bin/env node
'use strict';
/**
 * The Executive Report's tiers: the Turf and Paving Home tabs' Completed, In
 * Progress, Awarded, Cost Booked and Invoiced vs Cost, for every division
 * that runs jobs, a row a division (executive-tiers.js, executive.html,
 * buildExecutiveTiers in api/executive/report.js).
 *
 * Run: node scripts/test-executive-tiers.js
 *      With PG_TEST_URL (defaults to postgres://fct_test_user:test@localhost/fct_test)
 *      reachable, the feed is also run against a real PostgreSQL; without it
 *      that part is skipped, and says so. Not destructive: daily_tracking and
 *      app_data are TEMP tables that shadow the real ones for this connection.
 *
 * What it pins:
 *   1. executive-tiers.js is the Home tab's code, word for word, from both
 *      pages: a change to either page's Home tab fails here until the copy
 *      is made again.
 *   2. The cards: the tiers the schedules pick by, a job's daily entries laid
 *      out again from the days the server adds up (the figures equal those of
 *      the entries one by one), rows that add up to the total, a division
 *      that could not be read, escaping.
 *   3. The server's own copies of page rules (contracts, Construction
 *      Schedule completion) and the job it sends.
 *   4. Against PostgreSQL: each day's cost and delivery flag as the page
 *      works them out from the rows /api/daily-rows sends it, the jobs a
 *      division sends and the ones it leaves out, and a schedule's completion
 *      settling a bid line's projected cost.
 */

const fs   = require('fs');
const path = require('path');
const vm   = require('vm');
const { fnSource, requireFn } = require(path.resolve(__dirname, 'lib/fn-source.js'));

const ROOT    = path.resolve(__dirname, '..');
const read    = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const TIERS   = read('executive-tiers.js');
const EXEC    = read('executive.html');
const TRACKER = read('tracker.html');
const PAVING  = read('paving.html');
const KIEWIT  = read('kiewit-pinetree.html');
const MANSIO  = read('kiewit-mansio.html');
const report  = require(path.join(ROOT, 'api/executive/report.js'));
const catalog = require(path.join(ROOT, 'api/lib/report-catalog.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined && detail !== '' ? '  — ' + detail : ''}`); }
}
const near = (a, b, eps = 0.005) => Math.abs(a - b) < eps;

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n[1. executive-tiers.js is the Home tab\'s code, word for word]');

// The helpers copied whole, each the same in paving.html and tracker.html.
const HELPERS = ['fmt', 'fmtPct', 'statusTextColor', 'projIsDone', 'gpEarnedToDate', '_localDateStr', '_dailySortDate',
  '_invAmount', '_invCents', '_invDate', '_invLines', '_invTotal', '_homeStageOf', '_homeBasisText', '_homeJobYear',
  '_homePeriodMonths', '_homeMonthDate', '_homeMonthOf', '_homeNoMonthWhy', '_homePeriodRow', '_homePeriodOrder',
  '_homePeriodLabel', '_homePeriodName', '_homeContractYears', '_homePeriodView', '_homeLateYear', '_homeAfterFinish',
  '_homeAllAfter', '_homeCostView', '_homeInvoiceView', '_homePartPickerHTML'];
for (const n of HELPERS) {
  const mine = fnSource(TIERS, n), pav = fnSource(PAVING, n), trk = fnSource(TRACKER, n);
  assert(`${n} is paving.html's and tracker.html's`, Boolean(mine) && mine === pav && mine === trk,
    !mine ? 'missing from executive-tiers.js' : mine !== pav ? 'differs from paving.html' : 'differs from tracker.html');
}

// The constants beside them, as whole lines.
const lineOf = (src, start) => {
  const a = src.indexOf(start);
  return a < 0 ? null : src.slice(a, src.indexOf('\n', a));
};
const linesFrom = (src, start, end) => {
  const a = src.indexOf(start);
  if (a < 0) return null;
  const b = src.indexOf(end, a);
  return b < 0 ? null : src.slice(a, src.indexOf('\n', b));
};
for (const [label, get] of [
  ['INV_LEGACY_ID',     s => lineOf(s, "const INV_LEGACY_ID = ")],
  ['HOME_MONTH_NAMES',  s => linesFrom(s, 'const HOME_MONTH_NAMES = [', "'August'")],
  ['_homePeriodPart',   s => lineOf(s, 'const _homePeriodPart = p =>')],
  ['HOME_OWN_DATES',    s => linesFrom(s, 'const HOME_OWN_DATES = {', "aw:   ['Start Date', 'first daily entry'] };")],
  ['STAGE_TIP_MAX',     s => lineOf(s, 'const STAGE_TIP_MAX = ')],
]) {
  const mine = get(TIERS);
  assert(`${label} is the pages' own`, Boolean(mine) && mine === get(PAVING) && mine === get(TRACKER), mine ? '' : 'missing');
}

// The parts of renderHomeTab copied, by their first and last lines there.
function renderHomeTab(src) { return requireFn(src, 'renderHomeTab'); }
function lineSpan(src, from, to) {
  const a = src.indexOf(from);
  if (a < 0) return null;
  const ls = src.lastIndexOf('\n', a) + 1;
  const b = src.indexOf(to, a);
  if (b < 0) return null;
  return src.slice(ls, src.indexOf('\n', b));
}
const SPANS = {
  'the stages':                [r => lineSpan(r, '  // ── Jobs by stage & year ──', '  addUpStages();')],
  'money0':                    [r => lineSpan(r, '  // Rounded before its sign is read', '  const posNeg = v =>')],
  'the cells, tips and STAGES':[r => lineSpan(r, '  const pctOf    = (a, b) =>', '\n  ];') ],
  'the period\'s years':       [r => lineSpan(r, '  // The period pickers: a year (every year', '    return [...ys].sort((a, b) => b.localeCompare(a));')],
  'Cost Booked\'s labels':     [r => lineSpan(r, '  // ── Cost booked: the money spent in the period ──', '  const cbSome   = o =>')],
  'Cost Booked\'s tip':         [r => lineSpan(r, '  const CB_TIP   = ', "split by the stage each job is in now.';")],
  'Cost Booked\'s tiles':       [r => lineSpan(r, '    const cbOther = costView.totals.list.some', "     .concat([{ f: 'jobs', label: CB_LABEL.jobs")],
  'Invoiced vs Cost\'s labels': [r => lineSpan(r, '  // ── Invoiced against cost: what was billed', "                          : k === 'diff' ? signed(r.diff) : k === 'margin' ? ivMargin(r) : r.jobs);")],
  'Invoiced vs Cost\'s tiles':  [r => lineSpan(r, '    const keys = [...new Set([...Object.keys(invView.rows), ...Object.keys(costView.rows)])].sort(_homePeriodOrder);',
                                    "          + (!byMonth && invView.rows[''] ? `, ${money0(invView.rows[''].amount)} with no date in it` : '') },")],
};
const rhtPav = renderHomeTab(PAVING), rhtTrk = renderHomeTab(TRACKER);
// Turf reads a job's contract off its fields where Paving adds its change
// orders up (projectContract): the copy is Paving's, and the contract the
// server sends each job is its own division's (tierContract, below).
const TURF_CONTRACT = "      const projContract = parseFloat(p['revised-amount']) || parseFloat(p['contract-amount']) || parseFloat(p['contract-value']) || 0;";
const PAV_CONTRACT  = '      const projContract = projectContract(p);';
for (const [label, [get]] of Object.entries(SPANS)) {
  const pav = get(rhtPav), trk = get(rhtTrk);
  const trkAsPav = trk && trk.split(TURF_CONTRACT).join(PAV_CONTRACT);
  assert(`renderHomeTab's ${label}: in executive-tiers.js word for word`, Boolean(pav) && TIERS.includes(pav), pav ? 'differs' : 'span not found in paving.html');
  assert(`  … and the same on the Turf page${label === 'the stages' ? ' (but its own contract line)' : ''}`,
    Boolean(trk) && trkAsPav === pav, trk ? 'tracker.html and paving.html differ here' : 'span not found in tracker.html');
}
assert('the Turf page still reads a job\'s contract as the server reads a Turf job\'s',
  rhtTrk.includes(TURF_CONTRACT) && rhtPav.includes(PAV_CONTRACT));

// The breakdown a figure opens on hover or tap, copied the same way: the
// parts of renderHomeTab it is built from, each from its first line to the
// `  };` that closes it, and the body of _homeStageTipBuild, which the copy
// holds as stageTipHTML's.
function blockTo(src, from, last) {
  const a = src.indexOf(from);
  if (a < 0) return null;
  const ls = src.lastIndexOf('\n', a) + 1;
  const b = src.indexOf('\n' + last + '\n', a);
  return b < 0 ? null : src.slice(ls, b + 1 + last.length);
}
const TIP_SPANS = {
  'andList':                     r => lineSpan(r, '  // "a, b and c"', '  const andList = xs =>'),
  'cbAway':                      r => blockTo(r, '  // Entries dated in `where` that count in the year their job is filed under,', '  };'),
  'costTipHTML':                 r => blockTo(r, "  // A cost figure's breakdown: the jobs whose entries make it, each with its", '  };'),
  'ivJobs':                      r => blockTo(r, "  // A figure's breakdown: the jobs it is made of, each with what was invoiced", '  };'),
  'invTipHTML':                  r => blockTo(r, '  const invTipHTML = (yr, field, full) => {', '  };'),
  'the breakdown\'s columns and words': r => {
    const s = lineSpan(r, '  // ── How each figure was compiled: the hover breakdown ──',
      "    return _cbEsc(j.name) + subs.map(s => `<div class=\"stage-tip-sub\">${s}</div>`).join('');");
    return s && s + '\n  };';
  },
  'the breakdown (_homeStageTipBuild\'s body)': r => {
    const s = blockTo(r, '  _homeStageTipBuild = (key, full) => {', '  };');
    return s && '  const stageTipHTML = (key, full) => {' + s.slice(s.indexOf('\n'));
  },
};
for (const [label, get] of Object.entries(TIP_SPANS)) {
  const pav = get(rhtPav), trk = get(rhtTrk);
  assert(`renderHomeTab's ${label}: in executive-tiers.js word for word`, Boolean(pav) && TIERS.includes(pav),
    pav ? 'differs' : 'span not found in paving.html');
  assert('  … and the same on the Turf page', Boolean(trk) && trk === pav, trk ? 'tracker.html and paving.html differ here' : 'span not found in tracker.html');
}

// What the copy reads off a job that the Executive is sent instead of
// working out: the same names, so the copied code calls them as it is.
const SHIMS = {
  _drHistoryIn:            'function _drHistoryIn() { return true; }',
  dailyRowCost:            'function dailyRowCost(row) { return Number(row && row.cost) || 0; }',
  _homeDeliveryRow:        'function _homeDeliveryRow(r) { return Boolean(r && r.delivery); }',
  projectContract:         'function projectContract(p) { return Number(p && p.contract) || 0; }',
  projectedCostForProject: 'function projectedCostForProject(p) { return Number(p && p.projected) || 0; }',
};
// projectContract is Paving's alone: Turf reads its contract inline (TURF_CONTRACT).
const PAVING_ONLY = new Set(['projectContract']);
for (const [n, body] of Object.entries(SHIMS)) {
  assert(`${n}: the server's figure, under the page's name`, fnSource(TIERS, n) === body
    && Boolean(fnSource(PAVING, n)) && (PAVING_ONLY.has(n) || Boolean(fnSource(TRACKER, n))));
}

assert('executive.html loads executive-tiers.js before its own script',
  /<script src="executive-tiers\.js"><\/script>/.test(EXEC)
  && EXEC.indexOf('<script src="executive-tiers.js">') < EXEC.indexOf('<script>\n'));
assert('neither sets a DIVISION for Mathis to read', !/\bconst DIVISION\b/.test(TIERS) && !/\bconst DIVISION\b/.test(EXEC));

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n[2. The cards]');

const ctx = vm.createContext({ console });
vm.runInContext(TIERS + '\nthis.__t = { EXEC_TIERS, execTierJobs, execTierModel, execTierCards, _execPeriodLabel, _homePeriodName };', ctx);
const T = ctx.__t;

assert('the tiers are the sections a schedule picks from, in order',
  JSON.stringify(T.EXEC_TIERS.map(t => [t.key, t.name])) === JSON.stringify(catalog.SCHEDULABLE.executive.sections.map(s => [s.key, s.name])),
  JSON.stringify(T.EXEC_TIERS.map(t => t.key)));
{
  const m = /const EXEC_WHOLE_FOR = (\[[^\]]*\]);/.exec(EXEC);
  assert('the page sends the whole report for the old picks the catalog says it does',
    Boolean(m) && JSON.stringify(eval(m[1])) === JSON.stringify(catalog.SCHEDULABLE.executive.wholeFor));
}

// A job's days, laid out again an entry a record.
{
  const jobs = T.execTierJobs({ key: 'turf', jobs: [
    { id: '7', rows: [['2026-03-02', 300, 3, 0], ['2026-03-02', 40, 1, 1], ['2026-03-03', 0, 2, 0]],
      invoices: [{ date: '2026-04-01', amount: '100', combo: { id: 'c1' } }, { date: '2026-05-01', amount: '50' }] },
    { id: '8', invoiced: '1200', rows: [] },
  ] });
  const r = jobs[0].dailyRows;
  assert('a day of three entries is three records, its cost on the first', r.length === 6
    && r.slice(0, 3).map(x => x.cost).join() === '300,0,0' && r.slice(0, 3).every(x => x.date === '2026-03-02' && !x.delivery));
  assert('… a delivery stays a delivery, and a day of nothing is still its entries',
    r[3].delivery === true && r[3].cost === 40 && r.slice(4).every(x => x.cost === 0 && x.date === '2026-03-03'));
  assert('a job\'s id and a combined invoice\'s carry the division\'s key',
    jobs[0].id === 'turf:7' && jobs[0].invoices[0].combo.id === 'turf:c1' && !jobs[0].invoices[1].combo);
  assert('a job keyed in before invoices were lines keeps its Invoiced to Date', jobs[1].invoiced === '1200' && jobs[1].invoices === undefined);
}

// The figures from the days the server adds up are the figures from the
// entries one by one: a seeded sweep of jobs, entries and periods, every card.
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
function sweepCase(seed) {
  const rand = rng(seed);
  const pick = a => a[Math.floor(rand() * a.length)];
  const STAT = ['Complete', 'Closed', 'Substantially Complete', 'In Progress', 'Awarded', 'Bidding', 'On Hold', ''];
  const day  = () => `${pick(['2024', '2025', '2026'])}-${String(1 + Math.floor(rand() * 12)).padStart(2, '0')}-${String(1 + Math.floor(rand() * 28)).padStart(2, '0')}`;
  const divisions = ['turf', 'paving', 'kiewit'].map(key => ({ key, name: key, color: '#123456', jobs: [] }));
  const entries = new Map();   // job → its entries one by one
  divisions.forEach(d => {
    const n = 1 + Math.floor(rand() * 5);
    for (let i = 0; i < n; i++) {
      const id = String(26000 + i);
      const list = [];
      const k = Math.floor(rand() * 9);
      for (let e = 0; e < k; e++) {
        // Whole dollars, some nothing, some returns: sums that are exact either way.
        list.push({ date: rand() < 0.05 ? '' : day(), cost: pick([0, 0, 100, 250, 1000, 3200, -40]), delivery: rand() < 0.25 });
      }
      const start = rand() < 0.8 ? day() : '', end = rand() < 0.7 ? day() : '';
      const job = { id, 'project-name': 'Job ' + id, status: pick(STAT), 'start-date': start, 'end-date': end,
        'home-year': rand() < 0.15 ? pick(['2024', '2025', '2026']) : '',
        contract: pick([0, 50000, 120000]), projected: pick([0, 40000, 90000]),
        bidItems: [{ quantity: '1', unit_cost: String(pick([0, 30000, 80000])), change_orders: [{ qty_delta: pick(['0', '0.5']) }] }],
        invoices: rand() < 0.7 ? [{ date: rand() < 0.1 ? '' : day(), amount: String(pick([1000, 20000])) }] : undefined };
      if (!job.invoices && rand() < 0.5) job.invoiced = '5000';
      entries.set(`${d.key}:${id}`, list);
      // The server's days: each day's entries of each kind added up, oldest first.
      const days = new Map();
      list.forEach(x => {
        const key = `${x.date}|${x.delivery ? 1 : 0}`;
        const g = days.get(key) || [x.date, 0, 0, x.delivery ? 1 : 0];
        g[1] += x.cost; g[2] += 1;
        days.set(key, g);
      });
      job.rows = [...days.values()].sort((a, b) => (a[0] + a[3]).localeCompare(b[0] + b[3]));
      d.jobs.push(job);
    }
  });
  return { divisions, entries };
}
// The same divisions with each job's entries one by one, as the page holds
// them: run through the same model by handing it records directly.
function onePerEntry(divisions, entries) {
  return divisions.map(d => ({ ...d, jobs: d.jobs.map(j => ({ ...j,
    rows: entries.get(`${d.key}:${j.id}`).map(x => [x.date, x.cost, 1, x.delivery ? 1 : 0]) })) }));
}
const PERIODS = [{ year: '', part: '' }];
['2024', '2025', '2026', '2027'].forEach(y => ['', 'Q1', 'Q2', 'Q3', 'Q4', '01', '06', '11'].forEach(part => PERIODS.push({ year: y, part })));
{
  let cases = 0, same = 0, firstBad = '';
  for (let seed = 1; seed <= 60; seed++) {
    const { divisions, entries } = sweepCase(seed);
    const each = onePerEntry(divisions, entries);
    for (const period of PERIODS) {
      cases++;
      const a = T.execTierCards(T.execTierModel(divisions, period, '2026-12-09')).join('\n');
      const b = T.execTierCards(T.execTierModel(each, period, '2026-12-09')).join('\n');
      if (a === b) same++;
      else if (!firstBad) firstBad = `seed ${seed}, ${JSON.stringify(period)}`;
    }
  }
  assert(`every card from the days added up is the card from the entries one by one (${cases} cases)`, same === cases, firstBad);
}

// Jobs in every stage of every division, with entries and invoices in 2026:
// every card has its table.
function fullCase() {
  return [['turf', 'Turf', '#22c55e'], ['paving', 'Paving', '#60a5fa'], ['kiewit', 'Kiewit', '#f59e0b']].map(([key, name, color], di) => ({
    key, name, color,
    jobs: ['Complete', 'In Progress', 'Awarded'].map((status, si) => ({
      id: String(26000 + si), 'project-name': `Job ${si}`, status, 'start-date': '2026-02-01', 'end-date': status === 'Complete' ? '2026-06-30' : '',
      contract: 100000 * (si + 1), projected: 80000 * (si + 1),
      bidItems: [{ quantity: '1', unit_cost: String(80000 * (si + 1)) }],
      rows: [['2026-03-02', 1000 * (di + 1), 2, 0], ['2026-03-03', 500, 1, 1]],
      invoices: [{ date: '2026-04-01', amount: String(20000 * (si + 1)) }],
    })),
  }));
}

// Rows that add up, and the total under them.
{
  const { divisions } = sweepCase(7);
  const m = T.execTierModel(divisions, { year: '', part: '' }, '2026-12-09');
  const sum = (f) => m.each.reduce((s, { v }) => s + f(v), 0);
  const ok = ['done', 'ip', 'aw'].every(st => ['jobs', 'contract', 'bid', 'actual', 'invoiced'].every(k =>
    near(m.all.homeView[st].totals[k], sum(v => v.homeView[st].totals[k]))));
  assert('a stage\'s every division together is its divisions added up', ok);
  assert('… and Cost Booked\'s, and Invoiced vs Cost\'s',
    ['total', 'done', 'ip', 'aw', 'jobs', 'entries'].every(k => near(m.all.costView.totals[k], sum(v => v.costView.totals[k])))
    && near(m.all.fig.ivFig('*').amount, sum(v => v.fig.ivFig('*').amount)));
}
{
  const m = T.execTierModel(fullCase(), { year: '2026', part: '' }, '2026-12-09');
  const cards = T.execTierCards(m);
  assert('five cards, each a row a division and a total', cards.length === 5
    && cards.every(c => (c.match(/class="tier-row"/g) || []).length === 3 && /<tr class="tier-total"><td data-sb="(done|ip|aw|cost|inv)\|\*\|year">All divisions<\/td>/.test(c)),
    cards.map(c => (c.match(/class="tier-row"/g) || []).length).join());
  assert('… each row its own division\'s, in its colour',
    cards.every(c => ['turf', 'paving', 'kiewit'].every(k => c.includes(`data-division="${k}"`)) && c.includes('border-left:3px solid #60a5fa')));
  assert('each card is a picker\'s section, with its tier and its own PDF button',
    T.EXEC_TIERS.every((t, i) => cards[i].includes(`id="tier-${t.key}"`) && cards[i].includes(`data-tier="${t.key}"`)
      && cards[i].includes(`onclick="printSection('tier-${t.key}')"`) && cards[i].includes('class="section tier-card"')));
}

// The figures the cards PRINT, worked out by hand. A division's row is its
// own jobs; the strip, and the All divisions row under the rows, are every
// division's; and all of them follow the period. Every other check here sets
// cards against cards or the model against itself, so a strip that read one
// division's totals, rows that read the total, or a view that ignored the
// period would pass them all.
// Three divisions, the second at twice the first's figures, the third three
// times: a job finished in 2025, one in 2026, one in progress since 2026 and
// one awarded to start in 2027. Each worked job has a cost in the year it was
// booked and an invoice in the year it was billed; a bid is 80% of its
// contract. Stand-in round figures.
function handCase() {
  return [['turf', 'Turf Management'], ['paving', 'Paving'], ['kiewit', 'Kiewit Pinetree']].map(([key, name], i) => {
    const k = i + 1;
    const job = (id, status, start, end, contract, cost, costDay, inv, invDay) => ({
      id, 'project-name': 'Job ' + id, status, 'start-date': start, 'end-date': end,
      contract: contract * k, projected: contract * k * 0.8,
      bidItems: [{ quantity: '1', unit_cost: String(contract * k * 0.8) }],
      rows: cost ? [[costDay, cost * k, 1, 0]] : [],
      invoices: inv ? [{ date: invDay, amount: String(inv * k) }] : [],
    });
    return { key, name, color: '#22c55e', jobs: [
      job('25001', 'Complete',    '2025-03-02', '2025-08-29', 100000, 60000, '2025-04-01', 100000, '2025-09-01'),
      job('26001', 'Complete',    '2026-03-02', '2026-06-30',  10000,  6000, '2026-04-01',  10000, '2026-07-01'),
      job('26002', 'In Progress', '2026-05-04', '',            50000, 20000, '2026-06-01',  15000, '2026-08-03'),
      job('26003', 'Awarded',     '2027-04-05', '',            30000,     0, '',                0, ''),
    ] };
  });
}
// What each card prints: its tiles by figure, and its rows by column, the
// All divisions row as `all`.
function printedCards(cards) {
  let JSDOM;
  try { ({ JSDOM } = require('jsdom')); } catch { ({ JSDOM } = require(path.join(ROOT, 'node_modules/jsdom'))); }
  const doc = new JSDOM(`<body>${cards.join('')}</body>`).window.document;
  const out = {};
  doc.querySelectorAll('.tier-card').forEach(card => {
    const head = [...card.querySelectorAll('thead th')].map(th => th.textContent.trim());
    const rows = {};
    card.querySelectorAll('tbody tr, tfoot tr').forEach(tr => {
      const cells = [...tr.children].map(td => td.textContent.trim());
      rows[tr.dataset.division || (tr.classList.contains('tier-total') ? 'all' : cells[0])] = Object.fromEntries(head.map((h, i) => [h, cells[i]]));
    });
    out[card.dataset.tier] = {
      tiles: Object.fromEntries([...card.querySelectorAll('.home-metric-item')]
        .map(x => [x.dataset.f, x.querySelector('.home-metric-value').textContent.trim()])),
      rows, empty: Boolean(card.querySelector('.stage-empty')),
    };
  });
  return out;
}
{
  // [tier, the tiles' figures, the columns read, turf's, paving's, kiewit's, All divisions'].
  const DIVS = ['turf', 'paving', 'kiewit', 'all'];
  const WANT = {
    'All years': [
      ['completed',        { jobs: '6', contract: '$660,000' }, ['Jobs', 'Contract'],
        ['2', '$110,000'], ['2', '$220,000'], ['2', '$330,000'], ['6', '$660,000']],
      ['in_progress',      { jobs: '3', contract: '$300,000' }, ['Jobs', 'Contract'],
        ['1', '$50,000'], ['1', '$100,000'], ['1', '$150,000'], ['3', '$300,000']],
      ['awarded',          { jobs: '3', contract: '$180,000' }, ['Jobs', 'Contract'],
        ['1', '$30,000'], ['1', '$60,000'], ['1', '$90,000'], ['3', '$180,000']],
      ['cost_booked',      { total: '$516,000', done: '$396,000', ip: '$120,000' }, ['Completed', 'In Progress', 'Total'],
        ['$66,000', '$20,000', '$86,000'], ['$132,000', '$40,000', '$172,000'], ['$198,000', '$60,000', '$258,000'], ['$396,000', '$120,000', '$516,000']],
      ['invoiced_vs_cost', { amount: '$750,000', cost: '$516,000', diff: '$234,000' }, ['Invoiced', 'Cost Booked', 'Invoiced Less Cost'],
        ['$125,000', '$86,000', '$39,000'], ['$250,000', '$172,000', '$78,000'], ['$375,000', '$258,000', '$117,000'], ['$750,000', '$516,000', '$234,000']],
    ],
    // 2026 alone: the 2025 job, its cost and its invoice drop out of every
    // figure, and nothing is awarded to start that year.
    '2026': [
      ['completed',        { jobs: '3', contract: '$60,000' }, ['Jobs', 'Contract'],
        ['1', '$10,000'], ['1', '$20,000'], ['1', '$30,000'], ['3', '$60,000']],
      ['in_progress',      { jobs: '3', contract: '$300,000' }, ['Jobs', 'Contract'],
        ['1', '$50,000'], ['1', '$100,000'], ['1', '$150,000'], ['3', '$300,000']],
      ['awarded',          null],
      ['cost_booked',      { total: '$156,000', done: '$36,000', ip: '$120,000' }, ['Completed', 'In Progress', 'Total'],
        ['$6,000', '$20,000', '$26,000'], ['$12,000', '$40,000', '$52,000'], ['$18,000', '$60,000', '$78,000'], ['$36,000', '$120,000', '$156,000']],
      ['invoiced_vs_cost', { amount: '$150,000', cost: '$156,000', diff: '-$6,000' }, ['Invoiced', 'Cost Booked', 'Invoiced Less Cost'],
        ['$25,000', '$26,000', '-$1,000'], ['$50,000', '$52,000', '-$2,000'], ['$75,000', '$78,000', '-$3,000'], ['$150,000', '$156,000', '-$6,000']],
    ],
  };
  for (const [label, tiers] of Object.entries(WANT)) {
    const period = { year: label === 'All years' ? '' : label, part: '' };
    const got = printedCards(T.execTierCards(T.execTierModel(handCase(), period, '2026-12-09')));
    for (const [tier, tiles, cols, ...rows] of tiers) {
      const card = got[tier];
      if (!tiles) {
        assert(`${label} · ${tier}: nothing in the period, so no figures`, card && card.empty && !Object.keys(card.tiles).length,
          JSON.stringify(card && card.tiles));
        continue;
      }
      const tilesGot = card ? Object.fromEntries(Object.keys(tiles).map(f => [f, card.tiles[f]])) : null;
      assert(`${label} · ${tier}: the strip prints every division's figures`, JSON.stringify(tilesGot) === JSON.stringify(tiles),
        `${JSON.stringify(tilesGot)} (expected ${JSON.stringify(tiles)})`);
      const rowsGot = card ? DIVS.map(d => cols.map(c => card.rows[d] && card.rows[d][c])) : null;
      assert(`${label} · ${tier}: each division's row its own, All divisions every one's`, JSON.stringify(rowsGot) === JSON.stringify(rows),
        `${JSON.stringify(rowsGot)} (expected ${JSON.stringify(rows)})`);
    }
  }
}

// A division that could not be read: said so on its rows, in no total.
{
  const divisions = fullCase();
  const FAIL = 'the jobs could not be read just now';
  const broken = divisions.map(d => (d.key === 'paving' ? { key: 'paving', name: 'Paving', color: '#60a5fa', jobs: [], failed: FAIL } : d));
  const m = T.execTierModel(broken, { year: '', part: '' }, '2026-12-09');
  const without = T.execTierModel(divisions.filter(d => d.key !== 'paving'), { year: '', part: '' }, '2026-12-09');
  const cards = T.execTierCards(m);
  assert('a division not read says so across its row on every card',
    cards.every(c => c.includes('tier-row-failed') && c.includes(`Could not be read: ${FAIL}`)));
  assert('… and is counted in no total', JSON.stringify(m.all.stageTotals.ip.contract) === JSON.stringify(without.all.stageTotals.ip.contract)
    && m.all.costView.totals.total === without.all.costView.totals.total && m.all.costView.totals.total > 0);
  // A card with nothing in it still says the division was not read: its
  // "no jobs" is only the others'.
  const onlyIp = divisions.map(d => (d.key === 'paving' ? { key: 'paving', name: 'Paving', color: '#60a5fa', jobs: [], failed: FAIL }
    : { ...d, jobs: d.jobs.filter(j => j.status === 'In Progress') }));
  const c2 = T.execTierCards(T.execTierModel(onlyIp, { year: '', part: '' }, '2026-12-09'));
  const aw = c2[T.EXEC_TIERS.findIndex(t => t.key === 'awarded')];
  assert('… and an empty card names it too', !aw.includes('<table') && aw.includes('class="stage-empty"')
    && aw.includes(`<span class="tier-unread">Paving could not be read: ${FAIL}.</span>`));
  const full = T.execTierCards(T.execTierModel(divisions, { year: '', part: '' }, '2026-12-09'));
  assert('… and a card with every division read has no such note', full.every(c => !c.includes('tier-unread') && !c.includes('tier-row-failed')));
}

// What the server sends is text: a name is escaped, a colour taken only as one.
{
  const [turf] = fullCase();
  const m = T.execTierModel([{ ...turf, key: 'turf"><b>k</b>', name: '<img src=x onerror=alert(1)>', color: 'red;background:url(x)' },
    { key: 'x"y', name: 'Fine & <i>dandy</i>', color: '#22c55e', failed: '<b>bad</b>' }], { year: '', part: '' }, '2026-12-09');
  const cards = T.execTierCards(m), html = cards.join('');
  assert('a division\'s name, key and failure are escaped', cards.every(c => c.includes('&lt;img src=x onerror=alert(1)&gt;'))
    && !html.includes('<img src=x') && !html.includes('<b>') && !html.includes('<i>dandy') && html.includes('Fine &amp; &lt;i&gt;dandy&lt;/i&gt;')
    && html.includes('data-division="turf&quot;&gt;&lt;b&gt;k&lt;/b&gt;"') && html.includes('&lt;b&gt;bad&lt;/b&gt;'));
  assert('a colour that is not a colour is grey', !html.includes('url(x)') && cards.every(c => c.includes('background:#666')));
}

assert('the period names each card', T._execPeriodLabel({ year: '', part: '' }) === 'All years'
  && T._execPeriodLabel({ year: '2026', part: '' }) === '2026' && T._execPeriodLabel({ year: '2026', part: 'Q1' }) === 'Q1 2026'
  && T._execPeriodLabel({ year: '2026', part: '03' }) === 'March 2026');

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n[2b. What a figure opens: the Home tab\'s breakdown]');

const vmTip = vm.createContext({ console });
vm.runInContext(TIERS + '\nthis.__t = { execTierModel, execTierCards, execTierTipHTML, STAGE_TIP_MAX };', vmTip);
const TT = vmTip.__t;
let JSDOM_;
try { ({ JSDOM: JSDOM_ } = require('jsdom')); } catch { ({ JSDOM: JSDOM_ } = require(path.join(ROOT, 'node_modules/jsdom'))); }
const frag = html => new JSDOM_(`<body>${html}</body>`).window.document;
// A breakdown as read: its head, its figure, its job names (the first cell of
// each body row, without the lines under it), its rows and its total's cells.
function readTip(html) {
  const doc = frag(html);
  const tip = doc.body;
  return {
    head:  (tip.querySelector('.stage-tip-head span') || {}).textContent || '',
    fig:   ((tip.querySelector('.stage-tip-fig strong') || {}).textContent || '').trim(),
    names: [...tip.querySelectorAll('.stage-tip-table tbody tr')].map(tr => [...tr.children[0].childNodes]
      .filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim()),
    rows:  tip.querySelectorAll('.stage-tip-table tbody tr').length,
    more:  ((tip.querySelector('.stage-tip-more') || {}).textContent || '').trim(),
    how:   ((tip.querySelector('.stage-tip-how') || {}).textContent || '').trim(),
    text:  tip.textContent,
    hasClose: Boolean(tip.querySelector('.stage-tip-close')),
  };
}
// Every figure a card draws, with the breakdown it opens: [card, division
// (null for the strip and the All divisions row), key, the figure printed].
function figuresOf(cards) {
  const doc = frag(cards.join(''));
  const out = [];
  doc.querySelectorAll('.tier-card').forEach(card => {
    card.querySelectorAll('[data-sb]').forEach(el => {
      const tr = el.closest('tr');
      const division = tr && tr.dataset.division !== undefined ? tr.dataset.division : null;
      const key = el.dataset.sb;
      // A division's name, or All divisions, lists its jobs as its Jobs cell
      // counts them (Invoiced vs Cost: what its Invoiced cell reads).
      const [sk, , field] = key.split('|');
      let shown;
      if (field === 'year') {
        const want = sk === 'inv' ? 'inv|*|amount' : `${sk}|*|jobs`;
        shown = [...tr.children].find(td => td.dataset.sb === want).textContent.trim();
      } else {
        shown = (el.classList.contains('home-metric-item') ? el.querySelector('.home-metric-value') : el).textContent.trim();
      }
      out.push({ tier: card.dataset.tier, division, key, shown, tile: el.classList.contains('home-metric-item') });
    });
  });
  return { out, doc };
}
{
  // The hand-worked case: every figure, every period, its breakdown shows
  // the number on the card.
  for (const period of [{ year: '', part: '' }, { year: '2026', part: '' }, { year: '2025', part: 'Q3' }, { year: '2026', part: '04' }]) {
    const m = TT.execTierModel(handCase(), period, '2026-12-09');
    const { out, doc } = figuresOf(TT.execTierCards(m));
    const label = period.year ? `${period.part || ''} ${period.year}`.trim() : 'all years';
    const cells = doc.querySelectorAll('.tier-card td').length - doc.querySelectorAll('.tier-card td[data-sb]').length;
    assert(`${label}: every figure on every card opens a breakdown (${out.length} figures)`, out.length > 0 && cells === 0,
      `${cells} cells carry no key`);
    let same = 0, opened = 0, firstBad = '';
    for (const f of out) {
      const html = TT.execTierTipHTML(m, f.division, f.key, true);
      if (!html) continue;   // a division with nothing in the card: nothing to list
      opened++;
      const tip = readTip(html);
      if (tip.fig === f.shown) same++;
      else if (!firstBad) firstBad = `${f.tier} ${f.division || 'all'} ${f.key}: card ${f.shown}, breakdown ${tip.fig}`;
    }
    assert(`${label}: each breakdown shows the figure the card prints (${opened} opened)`, opened > 0 && same === opened, firstBad);
  }
  // The strip and the All divisions row open every division's jobs, each
  // named with its division; a division's row its own, under their own names.
  const m = TT.execTierModel(handCase(), { year: '', part: '' }, '2026-12-09');
  const all = readTip(TT.execTierTipHTML(m, null, 'done|*|contract', true));
  assert('the strip\'s breakdown lists every division\'s jobs, each named with its division',
    all.names.length === 6 && ['Turf Management', 'Paving', 'Kiewit Pinetree'].every(n => all.names.filter(x => x.endsWith(' · ' + n)).length === 2),
    JSON.stringify(all.names));
  assert('… and its head says whose it is', /^All divisions · Completed · all years$/.test(all.head), all.head);
  const pav = readTip(TT.execTierTipHTML(m, 'paving', 'done|*|contract', true));
  assert('a division\'s row lists its own jobs alone, under their own names',
    JSON.stringify(pav.names) === JSON.stringify(['Job 25001', 'Job 26001']) && pav.fig === '$220,000' && /^Paving · Completed · all years$/.test(pav.head),
    JSON.stringify(pav));
  const cost = readTip(TT.execTierTipHTML(m, 'kiewit', 'cost|*|ip', true));
  assert('… on Cost Booked too', JSON.stringify(cost.names) === JSON.stringify(['Job 26002']) && cost.fig === '$60,000'
    && /^Kiewit Pinetree · Cost booked · all years$/.test(cost.head), JSON.stringify(cost));
  const inv = readTip(TT.execTierTipHTML(m, 'turf', 'inv|*|diff', true));
  assert('… and on Invoiced vs Cost', inv.fig === '$39,000' && /^Turf Management · Invoiced vs cost · all years$/.test(inv.head)
    && inv.names.length === 3, JSON.stringify(inv));
  // Words of the Home tab's that mean its year rows are put as this page has them.
  const act = readTip(TT.execTierTipHTML(m, null, 'done|*|actual', true));
  const every = ['done', 'ip', 'aw', 'cost', 'inv'].flatMap(sk => ['jobs', 'contract', 'bid', 'actual', 'profit', 'gp', 'invoiced', 'total', 'amount', 'diff']
    .map(f => TT.execTierTipHTML(m, null, `${sk}|*|${f}`, true))).join('');
  assert('"In the rows" (the Home tab\'s year rows) reads "With a year picked above" here',
    !every.includes('In the rows') && act.how.includes('With a year picked above, each entry counts in the year it is dated'), act.how);
  // Pinned (full), a breakdown has its ✕; a hover preview has none.
  assert('a pinned breakdown has its ✕, a hover preview none',
    readTip(TT.execTierTipHTML(m, null, 'ip|*|gp', true)).hasClose && !readTip(TT.execTierTipHTML(m, null, 'ip|*|gp', false)).hasClose);
  // Set years is on each division's Home tab, not here.
  assert('no breakdown offers Set years', !every.includes('openHomeYears') && !every.includes('stage-tip-act'));
  assert('a key no figure carries opens nothing', TT.execTierTipHTML(m, null, 'nope|*|jobs', true) === ''
    && TT.execTierTipHTML(m, 'nowhere', 'done|*|jobs', true) === '' && TT.execTierTipHTML(null, null, 'done|*|jobs', true) === '');
}
// The seeded sweep's jobs over every period: costs over several years,
// jobs with no dates, filed by hand, billed with no date, contracts of none.
{
  const tipFig = html => {
    const m = /<div class="stage-tip-fig"><span>[^<]*<\/span><strong>([\s\S]*?)<\/strong>/.exec(html);
    return m ? m[1].replace(/<[^>]+>/g, '').trim() : null;
  };
  let cases = 0, opened = 0, same = 0, firstBad = '';
  for (let seed = 1; seed <= 6; seed++) {
    const { divisions } = sweepCase(seed);
    for (const period of PERIODS) {
      cases++;
      const m = TT.execTierModel(divisions, period, '2026-12-09');
      for (const f of figuresOf(TT.execTierCards(m)).out) {
        const html = TT.execTierTipHTML(m, f.division, f.key, false);
        if (!html) continue;
        opened++;
        if (tipFig(html) === f.shown) same++;
        else if (!firstBad) firstBad = `seed ${seed} ${JSON.stringify(period)} ${f.division || 'all'} ${f.key}: card ${f.shown}, breakdown ${tipFig(html)}`;
      }
    }
  }
  assert(`over ${cases} sweeps, every breakdown shows the figure its card prints (${opened} opened)`, opened > 0 && same === opened, firstBad);
}
// A division with nothing in a card opens nothing on it; one with no
// invoices says so; one that could not be read draws no key on its row.
{
  const divisions = fullCase().map(d => (d.key === 'kiewit' ? { ...d, jobs: d.jobs.filter(j => j.status === 'Awarded').map(j => ({ ...j, rows: [], invoices: [] })) } : d));
  divisions.push({ key: 'quarry', name: 'Quarry', color: '#888888', jobs: [], failed: 'the jobs could not be read just now' });
  const m = TT.execTierModel(divisions, { year: '', part: '' }, '2026-12-09');
  assert('a division with no job in a stage opens nothing on that stage\'s row',
    ['jobs', 'contract', 'actual', 'year'].every(f => TT.execTierTipHTML(m, 'kiewit', `done|*|${f}`, false) === ''));
  assert('… nor on Cost Booked with no entry', ['total', 'jobs', 'year'].every(f => TT.execTierTipHTML(m, 'kiewit', `cost|*|${f}`, false) === ''));
  const kInv = readTip(TT.execTierTipHTML(m, 'kiewit', 'inv|*|amount', false));
  assert('… and Invoiced vs Cost says it has no invoice', kInv.fig === '$0' && /No invoice in every year\./.test(kInv.text), kInv.text);
  assert('… while its awarded job opens as it does on the Home tab', readTip(TT.execTierTipHTML(m, 'kiewit', 'aw|*|contract', false)).names.length === 1);
  const cards = TT.execTierCards(m).join('');
  const failedRow = frag(cards).querySelectorAll('tr.tier-row-failed');
  assert('a division that could not be read has no figure to open on its rows',
    failedRow.length === 5 && [...failedRow].every(tr => !tr.querySelector('[data-sb]')));
  assert('… and opens nothing if asked', TT.execTierTipHTML(m, 'quarry', 'done|*|jobs', true) === '');
}
// A hover preview lists a dozen jobs at most and says how many more; pinned,
// it lists them all.
{
  const [turf, paving] = fullCase();
  const many = { ...turf, jobs: Array.from({ length: 17 }, (_, i) => ({ ...turf.jobs[0], id: String(24000 + i), 'project-name': `Archive Field ${String(i + 1).padStart(2, '0')}` })) };
  const m = TT.execTierModel([many, paving], { year: '', part: '' }, '2026-12-09');
  const hover = readTip(TT.execTierTipHTML(m, 'turf', 'done|*|contract', false));
  const pinned = readTip(TT.execTierTipHTML(m, 'turf', 'done|*|contract', true));
  assert(`a hover preview lists ${TT.STAGE_TIP_MAX} jobs and says how many more`, hover.rows === TT.STAGE_TIP_MAX
    && hover.more === '…and 5 more. Click the figure to see them all.', `${hover.rows} rows, "${hover.more}"`);
  assert('… pinned, every one', pinned.rows === 17 && pinned.more === '');
  const strip = readTip(TT.execTierTipHTML(m, null, 'done|*|jobs', true));
  assert('… and the strip\'s, every division\'s', strip.rows === 18 && strip.fig === '18', `${strip.rows} rows, figure ${strip.fig}`);
}
// A name is text: a job's and a division's, in the breakdown and its head.
// A "$" in one is kept as written.
{
  const [turf] = fullCase();
  const name = '<img src=x onerror=alert(1)> $& Sons $\'';
  const divisions = [{ ...turf, name: 'Turf <b>&</b> $1 $& $\'', jobs: turf.jobs.map(j => ({ ...j, 'project-name': name })) },
    { key: 'paving', name: 'Paving', color: '#60a5fa', jobs: [] }];
  const m = TT.execTierModel(divisions, { year: '', part: '' }, '2026-12-09');
  const own = TT.execTierTipHTML(m, 'turf', 'done|*|contract', true);
  const all = TT.execTierTipHTML(m, null, 'cost|*|total', true);
  assert('a job\'s name and a division\'s are escaped in the breakdown', !/<img|<b>/.test(own + all)
    && own.includes('&lt;img src=x onerror=alert(1)&gt; $&amp; Sons $&#39;') && all.includes('Turf &lt;b&gt;&amp;&lt;/b&gt; $1 $&amp; $&#39;'));
  assert('… and read back as written', readTip(own).names[0] === name && readTip(own).head === 'Turf <b>&</b> $1 $& $\' · Completed · all years'
    && readTip(all).names.every(n => n === `${name} · Turf <b>&</b> $1 $& $'`), JSON.stringify([readTip(own).head, readTip(all).names]));
}

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n[3. The server\'s copies of the pages\' rules, and the job it sends]');

const REPORT_SRC = read('api/executive/report.js');
for (const [n, pages] of [['_bidCsKey', [['tracker.html', TRACKER], ['kiewit-pinetree.html', KIEWIT], ['kiewit-mansio.html', MANSIO]]],
                          ['_csCompletionSet', [['tracker.html', TRACKER], ['kiewit-pinetree.html', KIEWIT], ['kiewit-mansio.html', MANSIO]]]]) {
  const mine = fnSource(REPORT_SRC, n);
  for (const [f, src] of pages) assert(`${n} is ${f}'s`, Boolean(mine) && mine === fnSource(src, n));
}
for (const n of ['contractCOs', 'contractCOTotal', 'originalContract', 'revisedContract', 'projectContract']) {
  assert(`${n} is paving.html's`, fnSource(REPORT_SRC, n) === fnSource(PAVING, n));
}
assert('the schedule keys are the pages\' own (_csKey)',
  /const _csKey = id => 'fct_conschedule_' \+ id;|_csKey\s*=\s*id\s*=>\s*'fct_conschedule_'/.test(TRACKER) ? true : TRACKER.includes("'fct_conschedule_'"));
assert('… and Kiewit\'s', KIEWIT.includes("'fct_kiewit_conschedule_'")
  && report.TIER_DIVISIONS.find(d => d.key === 'kiewit').cs === 'fct_kiewit_conschedule_'
  && report.TIER_DIVISIONS.find(d => d.key === 'turf').cs === 'fct_conschedule_'
  && report.TIER_DIVISIONS.find(d => d.key === 'paving').cs === null);
assert('… and Kiewit Mansio\'s, its own and not Pinetree\'s', MANSIO.includes("'fct_mansio_conschedule_'")
  && !MANSIO.includes('fct_kiewit_conschedule_')
  && report.TIER_DIVISIONS.find(d => d.key === 'mansio').cs === 'fct_mansio_conschedule_');

// A Turf or Kiewit job's contract, as their Home tabs read it, on what a
// number input can hold and what an import can leave.
{
  const turfReads = new Function('p', 'return ' + TURF_CONTRACT.replace(/^\s*const projContract = /, '').replace(/;$/, ''));
  const kiewitLine = /const projContract = (parseFloat\(p\['revised-amount'\]\)[^;]*);/.exec(requireFn(KIEWIT, 'renderHomeTab'));
  const kiewitReads = kiewitLine ? new Function('p', 'return ' + kiewitLine[1]) : null;
  const mansioLine = /const projContract = (parseFloat\(p\['revised-amount'\]\)[^;]*);/.exec(requireFn(MANSIO, 'renderHomeTab'));
  const mansioReads = mansioLine ? new Function('p', 'return ' + mansioLine[1]) : null;
  const CASES = [{}, { 'revised-amount': '0', 'contract-amount': '5000' }, { 'revised-amount': ' ', 'contract-value': '7' },
    { 'revised-amount': 'n/a', 'contract-amount': '12' }, { 'contract-amount': '1,200' }, { 'contract-amount': '$5,000', 'contract-value': '9' },
    { 'revised-amount': 1500.5 }, { 'revised-amount': '-30', 'contract-amount': '40' }, { 'contract-value': '2e3' }];
  assert('a Turf job\'s contract is the Turf page\'s', CASES.every(p => report.tierContract('turf', p) === turfReads(p)));
  assert('a Kiewit job\'s contract is the Kiewit page\'s', Boolean(kiewitReads) && CASES.every(p => report.tierContract('kiewit', p) === kiewitReads(p)));
  assert('a Kiewit Mansio job\'s contract is the Mansio page\'s', Boolean(mansioReads) && CASES.every(p => report.tierContract('mansio', p) === mansioReads(p)));
  const pavCtx = vm.createContext({});
  vm.runInContext(['contractCOs', 'contractCOTotal', 'originalContract', 'revisedContract', 'projectContract'].map(n => requireFn(PAVING, n)).join('\n')
    + '\nthis.f = projectContract;', pavCtx);
  const PAV = CASES.concat([{ 'contract-amount': '1000', 'contract-cos': [{ amount: '250.5' }, { amount: 'x' }] },
    { 'revised-amount': '9', 'contract-cos': [] }, { 'contract-cos': [{ amount: '10' }] }]);
  assert('a Paving job\'s contract is the Paving page\'s, change orders added up', PAV.every(p => report.tierContract('paving', p) === pavCtx.f(p)));
}

// The job as the tiers read it, and nothing else of the record.
{
  const p = { id: 26001, 'project-name': 'A', status: 'In Progress', 'start-date': '2026-01-02', 'end-date': '', 'home-year': '2025',
    'contract-years': { 2025: 10 }, 'revised-amount': '100', notes: 'secret', crew: ['x'], documents: [{ url: 'u' }],
    bidItems: [{ quantity: '2', unit_cost: '5', status: 'At Risk', cost_code: 'X', change_orders: [{ qty_delta: '1', note: 'n' }, null] }, null, 'x'],
    invoices: [{ id: 'i1', date: '2026-02-01', amount: '40', number: 'INV-9', note: 'n', combo: { id: 'c', jobs: ['26001'] } }, null] };
  const j = report.tierJob('turf', p, [['2026-01-05', 10, 1, 0]], { projected: 77 });
  assert('a job is its id, name, status, dates, years, bid lines, contract, projected cost and days',
    JSON.stringify(Object.keys(j)) === JSON.stringify(['id', 'project-name', 'status', 'start-date', 'end-date', 'home-year',
      'contract-years', 'bidItems', 'contract', 'projected', 'rows', 'invoices'])
    && j.id === '26001' && j.contract === 100 && j.projected === 77 && j.rows.length === 1);
  assert('… a bid line its quantity, unit cost, status and change orders\' quantities',
    j.bidItems.length === 1 && JSON.stringify(j.bidItems[0]) === JSON.stringify({ quantity: '2', unit_cost: '5', status: 'At Risk', change_orders: [{ qty_delta: '1' }] }));
  assert('… an invoice its date, amount and combined invoice', JSON.stringify(j.invoices) === JSON.stringify([{ date: '2026-02-01', amount: '40', combo: { id: 'c' } }]));
  assert('… and none of the job\'s notes, crew or documents', !('notes' in j) && !('crew' in j) && !('documents' in j));
  const legacy = report.tierJob('paving', { id: 'P-1', invoiced: '900' }, null, null);
  assert('a job keyed in before invoices were lines sends its Invoiced to Date', legacy.invoiced === '900' && !('invoices' in legacy)
    && legacy.projected === 0 && Array.isArray(legacy.rows) && !legacy.rows.length);
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Against PostgreSQL.
const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';

// The page's own: an entry's cost and whether it is a delivery, from the row
// as /api/daily-rows hands it over (dbRowToFrontend there).
const page = (() => {
  // The host's Date: pg hands a DATE column over as one, and _isoDate asks
  // `instanceof Date` (in a context of its own, a Date from here is not).
  const c = vm.createContext({ Date });
  const DR = read('api/daily-rows.js');
  vm.runInContext([
    lineOf(TRACKER, 'const HAUL_FIELD_TYPE_RE ='),
    'let pvPreview = { active: false, rate: 0 };',
    requireFn(TRACKER, 'calcDaily'), requireFn(TRACKER, 'dailyRowCost'), requireFn(TRACKER, '_homeDeliveryRow'),
    requireFn(DR, '_isoDate'), requireFn(DR, 'dbRowToFrontend'),
    'this.f = { dailyRowCost, _homeDeliveryRow, dbRowToFrontend };',
  ].join('\n'), c);
  return c.f;
})();
// The same rules on the Paving page, word for word.
assert('the Paving page costs an entry and tells a delivery as the Turf page does',
  ['calcDaily', 'dailyRowCost', '_homeDeliveryRow'].every(n => fnSource(PAVING, n) === fnSource(TRACKER, n)));

async function dbChecks() {
  let Client;
  try { ({ Client } = require('pg')); } catch { console.log('\n[4. PostgreSQL — skipped: the pg module is not installed]'); return; }
  const c = new Client({ connectionString: URL });
  try { await c.connect(); }
  catch (err) { console.log(`\n[4. PostgreSQL — skipped: ${err.message}]`); return; }
  console.log('\n[4. Against PostgreSQL: the days, the jobs, the schedules]');
  try {
    await c.query('DROP TABLE IF EXISTS pg_temp.daily_tracking');
    await c.query('DROP TABLE IF EXISTS pg_temp.app_data');
    await c.query(`CREATE TEMP TABLE daily_tracking (
      id SERIAL PRIMARY KEY, row_id TEXT, date DATE NOT NULL, field_type VARCHAR(255), employee VARCHAR(255),
      cost_code VARCHAR(255), sub_code VARCHAR(255), job_class VARCHAR(255),
      rate NUMERIC(14,4) NOT NULL DEFAULT 0, labor_hours NUMERIC(14,4) NOT NULL DEFAULT 0,
      equipment VARCHAR(255), equip_unit_cost NUMERIC(14,4) NOT NULL DEFAULT 0,
      equip_hours NUMERIC(14,4) NOT NULL DEFAULT 0, po_num VARCHAR(255), units_purchased NUMERIC(14,4) NOT NULL DEFAULT 0,
      unit_cost NUMERIC(14,4) NOT NULL DEFAULT 0, material VARCHAR(255), supplier VARCHAR(255),
      material_cost NUMERIC(14,4) NOT NULL DEFAULT 0, quantity NUMERIC(14,4) NOT NULL DEFAULT 0,
      project_id TEXT NOT NULL, company_code TEXT NOT NULL, division TEXT NOT NULL,
      equip_total_override NUMERIC(14,4), total_cost_override NUMERIC(14,4), num_laborers NUMERIC(14,4),
      timesheet_entry_id BIGINT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await c.query(`CREATE TEMP TABLE app_data (key TEXT PRIMARY KEY, value JSONB NOT NULL DEFAULT 'null',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    const sql = async (strings, ...values) => {
      let text = strings[0];
      values.forEach((v, i) => { text += '$' + (i + 1) + strings[i + 1]; });
      return (await c.query(text, values)).rows;
    };
    const CO = 'TIERS_CO';
    const COLS = ['row_id', 'date', 'field_type', 'rate', 'labor_hours', 'equip_unit_cost', 'equip_hours', 'units_purchased',
      'unit_cost', 'material_cost', 'quantity', 'equip_total_override', 'total_cost_override', 'cost_code', 'sub_code'];
    let rowSeq = 0;
    async function insert(division, projectId, r) {
      const vals = COLS.map(k => (k === 'row_id' ? 'r' + (++rowSeq) : r[k] === undefined ? (/override/.test(k) ? null : k === 'field_type' || k === 'cost_code' || k === 'sub_code' ? null : 0) : r[k]));
      await c.query(`INSERT INTO daily_tracking (project_id, company_code, division, ${COLS.join(', ')})
        VALUES ($1, $2, $3, ${COLS.map((_, i) => '$' + (i + 4)).join(', ')})`, [projectId, CO, division, ...vals]);
    }

    // Every way an entry can be costed and told a delivery, on a few days.
    const ROWS = [
      { date: '2026-03-02', rate: 40, labor_hours: 8 },
      { date: '2026-03-02', rate: 40, labor_hours: 8, total_cost_override: 500 },
      { date: '2026-03-02', rate: 40, labor_hours: 8, total_cost_override: -75 },     // a negative import: costed, as the page does
      { date: '2026-03-02', rate: 40, labor_hours: 8, total_cost_override: 0 },
      { date: '2026-03-03', equip_unit_cost: 95.5, equip_hours: 3, equip_total_override: 0 },
      { date: '2026-03-03', equip_unit_cost: 95.5, equip_hours: 3, equip_total_override: -20 },
      { date: '2026-03-03', equip_unit_cost: 95.5, equip_hours: 3, equip_total_override: 310.25 },
      { date: '2026-03-04', field_type: 'Material', material_cost: 1200 },
      { date: '2026-03-04', field_type: '  material\t', units_purchased: 0, unit_cost: 0 },
      { date: '2026-03-04', field_type: 'MATERIAL', labor_hours: 1, rate: 30 },          // hours: not a delivery
      { date: '2026-03-04', field_type: 'Materials', material_cost: 0 },                 // not the word
      { date: '2026-03-04', field_type: 'Labor', units_purchased: 4, unit_cost: 12.5 },  // bought at a price
      { date: '2026-03-04', field_type: 'Labor', units_purchased: -4, unit_cost: -12.5 },
      { date: '2026-03-04', field_type: 'Labor', units_purchased: 4, unit_cost: -12.5, material_cost: -50 },
      { date: '2026-03-04', field_type: '\u00a0Material\u3000' },                       // the page's trim() takes these off
      { date: '2026-03-04', field_type: '\ufeffmaterial\u2028' },
      { date: '2026-03-05', field_type: null, labor_hours: 0, equip_hours: 0 },
      { date: '2026-03-05', field_type: 'Material', equip_hours: 0.5, equip_unit_cost: 10 },
      { date: '2025-12-31', rate: 33.3333, labor_hours: 7.25, material_cost: 0.1 },
      { date: '2026-01-01', rate: 33.3333, labor_hours: 7.25, material_cost: 0.2, total_cost_override: 0.004 },
    ];
    for (const r of ROWS) await insert('turf', '26001', r);
    await insert('turf', '26002', { date: '2026-03-02', rate: 10, labor_hours: 1 });
    await insert('paving', '26001', { date: '2026-03-02', rate: 999, labor_hours: 1 });      // another division's job of the same number
    await c.query(`INSERT INTO daily_tracking (project_id, company_code, division, date, rate, labor_hours) VALUES ('26001', 'OTHER_CO', 'turf', '2026-03-02', 999, 1)`);

    // The page's figures, from the rows as the page gets them.
    const got = await report.readTierDays(sql, CO, 'turf', ['26001', '26002', '99999']);
    const fe = (await c.query(`SELECT * FROM daily_tracking WHERE company_code = $1 AND division = 'turf' ORDER BY id`, [CO])).rows.map(page.dbRowToFrontend);
    const want = new Map();
    fe.forEach(r => {
      const k = `${r._projectId}|${r.date}|${page._homeDeliveryRow(r) ? 1 : 0}`;
      const g = want.get(k) || { cost: 0, n: 0 };
      g.cost += page.dailyRowCost(r); g.n++;
      want.set(k, g);
    });
    const seen = new Map();
    for (const [pid, list] of got) list.forEach(([d, cost, n, del]) => seen.set(`${pid}|${d}|${del}`, { cost, n }));
    const bad = [...want].filter(([k, w]) => { const s = seen.get(k); return !s || s.n !== w.n || !near(s.cost, w.cost, 1e-6); });
    assert('every day\'s cost and entries, each kind apart, are the page\'s from the same rows', bad.length === 0 && seen.size === want.size,
      bad.slice(0, 3).map(([k, w]) => `${k}: page ${w.cost}/${w.n}, sent ${JSON.stringify(seen.get(k))}`).join('; ') || `${seen.size} vs ${want.size} groups`);
    assert('… a negative imported total is costed from its hours, as on the page',
      page.dailyRowCost(fe[2]) === 320 && seen.get('26001|2026-03-02|0').n === 4);
    assert('… oldest first, and only the asked-for jobs of the company\'s division', got.get('26001')[0][0] === '2025-12-31'
      && !got.has('99999') && got.get('26002').length === 1 && got.get('26002')[0][1] === 10);
    assert('… a day\'s deliveries apart from its work: a Material field type round any space the page trims, or bought at a price',
      JSON.stringify(got.get('26001').filter(x => x[0] === '2026-03-04').map(x => [x[2], x[3]])) === JSON.stringify([[3, 0], [6, 1]]),
      JSON.stringify(got.get('26001').filter(x => x[0] === '2026-03-04')));
    assert('no jobs, no query', (await report.readTierDays(sql, CO, 'turf', [])).size === 0);
    // The actual cost a job's projected cost is worked out from is the page's
    // too: every entry costed by dailyRowCost, a negative imported total from
    // its hours (buildFinancials, which the projected cost sent comes from).
    const finA = await report.buildFinancials(sql, CO, 'turf', [{ id: '26001', bidItems: [] }, { id: '26002', bidItems: [] }], null);
    const pageActual = id => fe.filter(r => r._projectId === id).reduce((s, r) => s + page.dailyRowCost(r), 0);
    assert('a job\'s actual cost, its projected cost\'s footing, is the page\'s from the same rows',
      ['26001', '26002'].every(id => near(finA.perProject.get(id).actual, pageActual(id), 1e-6)),
      ['26001', '26002'].map(id => `${id}: sent ${finA.perProject.get(id).actual}, page ${pageActual(id)}`).join('; '));

    // A division's jobs: every one its page lists (archived jobs it does not),
    // less those set to Hide from rollup — as its Home tab counts them, an old
    // job number or none at all included.
    const put = (k, v) => c.query('INSERT INTO app_data (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [`${CO}:${k}`, JSON.stringify(v)]);
    await put('fct_projects_index', { ids: ['26001', '26002', '26003', '24010', '26009', 'tbd1'], archived: [] });
    await put('fct_project_26001', { id: '26001', 'job-number': '26001', 'project-name': 'Field', status: 'In Progress', 'start-date': '2026-03-01',
      'revised-amount': '100000', bidItems: [
        { cost_code: '100', sub_code: 'A', quantity: '10', unit_cost: '1000', is_complete: false },
        { cost_code: '200', sub_code: 'B', quantity: '1', unit_cost: '5000', is_complete: false }],
      invoices: [{ id: 'i', date: '2026-03-10', amount: '25000' }] });
    await put('fct_project_26002', { id: '26002', 'job-number': '26002', 'project-name': 'Hidden', status: 'Complete', 'exclude-from-executive': true });
    await put('fct_project_26003', { id: '26003', 'job-number': '26003', 'project-name': 'Archived', status: 'Complete', archived: true });
    await put('fct_project_24010', { id: '24010', 'job-number': '24-010', 'project-name': 'Old', status: 'Complete' });
    await put('fct_project_26009', { id: '26009', 'job-number': '26009', 'project-name': 'Awarded', status: 'Awarded', 'contract-amount': '5000' });
    // Not numbered yet: counted, as on the Home tab.
    await put('fct_project_tbd1', { id: 'tbd1', 'job-number': '', 'project-name': 'Awarded, no number yet', status: 'Awarded', 'contract-amount': '7000' });
    // The schedule finishes sub code B of 26001: its line is settled at what it cost.
    await insert('turf', '26001', { date: '2026-03-06', cost_code: '200', sub_code: 'B', rate: 50, labor_hours: 10 });
    const div = report.TIER_DIVISIONS.find(d => d.key === 'turf');
    const before = await report.buildTierDivision(sql, CO, div);
    await put('fct_conschedule_26001', { rows: [{ kind: 'task', code: '200', subcode: 'B', status: 'Complete' }] });
    const after = await report.buildTierDivision(sql, CO, div);
    assert('a division sends every job its page lists, in its order, less the one set to Hide from rollup',
      JSON.stringify(after.jobs.map(j => j.id)) === JSON.stringify(['26001', '24010', '26009', 'tbd1']), JSON.stringify(after.jobs.map(j => j.id)));
    assert('… a job numbered below 25019 (24-010) and one with no number yet among them, as on the Home tab',
      after.jobs.some(j => j.id === '24010' && j['project-name'] === 'Old') && after.jobs.some(j => j.id === 'tbd1' && j.contract === 7000));
    assert('… and says how many it left out: the hidden one, and nothing about job numbers', JSON.stringify(after.left) === JSON.stringify({ hidden: 1 }),
      JSON.stringify(after.left));
    const j1b = before.jobs.find(j => j.id === '26001'), j1 = after.jobs.find(j => j.id === '26001');
    assert('a job\'s days, contract and invoices come with it', j1.rows.length > 0 && j1.contract === 100000
      && j1.invoices.length === 1 && j1.invoices[0].amount === '25000');
    assert('a line the Construction Schedule finished is projected at what it cost, as on the Turf page',
      j1b.projected !== j1.projected && near(j1b.projected - j1.projected, 5000 - 500), `before ${j1b.projected}, after ${j1.projected}`);
    // Kiewit Pinetree and Kiewit Mansio keep their jobs apart, even under the
    // same id: each division sends its own job, contract and days, and only
    // its own Construction Schedule settles its lines.
    const bid = [{ cost_code: '300', sub_code: 'C', quantity: '1', unit_cost: '9000', is_complete: false }];
    await put('fct_kiewit_projects_index', { ids: ['k1'], archived: [] });
    await put('fct_kiewit_project_k1', { id: 'k1', 'job-number': '26301', 'project-name': 'Pinetree Lots', status: 'In Progress', 'revised-amount': '300000', bidItems: bid });
    await put('fct_mansio_projects_index', { ids: ['k1'], archived: [] });
    await put('fct_mansio_project_k1', { id: 'k1', 'job-number': '26401', 'project-name': 'Mansio Lots', status: 'In Progress', 'revised-amount': '200000', bidItems: bid });
    await insert('kiewit', 'k1', { date: '2026-04-01', cost_code: '300', sub_code: 'C', rate: 50, labor_hours: 10 });
    await insert('mansio', 'k1', { date: '2026-04-02', cost_code: '300', sub_code: 'C', rate: 60, labor_hours: 5 });
    await insert('mansio', 'k1', { date: '2026-04-03', rate: 60, labor_hours: 1 });
    const tierOf = async key => (await report.buildTierDivision(sql, CO, report.TIER_DIVISIONS.find(d => d.key === key))).jobs;
    let pine = await tierOf('kiewit'), man = await tierOf('mansio');
    assert('Kiewit Pinetree and Kiewit Mansio each send their own job under the same id: its name, contract and days',
      pine.length === 1 && man.length === 1 && pine[0]['project-name'] === 'Pinetree Lots' && man[0]['project-name'] === 'Mansio Lots'
      && pine[0].contract === 300000 && man[0].contract === 200000
      && JSON.stringify(pine[0].rows.map(r => [r[0], r[1]])) === '[["2026-04-01",500]]'
      && JSON.stringify(man[0].rows.map(r => [r[0], r[1]])) === '[["2026-04-02",300],["2026-04-03",60]]',
      JSON.stringify({ pine: pine.map(j => [j['project-name'], j.contract, j.rows]), man: man.map(j => [j['project-name'], j.contract, j.rows]) }));
    const was = { pine: pine[0].projected, man: man[0].projected };
    await put('fct_kiewit_conschedule_k1', { rows: [{ kind: 'task', code: '300', subcode: 'C', status: 'Complete' }] });
    pine = await tierOf('kiewit'); man = await tierOf('mansio');
    assert('Pinetree\'s schedule settles Pinetree\'s line at what it cost, and not Mansio\'s job of the same id',
      near(was.pine - pine[0].projected, 9000 - 500, 1e-6) && man[0].projected === was.man, JSON.stringify({ was, now: [pine[0].projected, man[0].projected] }));
    await put('fct_mansio_conschedule_k1', { rows: [{ kind: 'task', code: '300', subcode: 'C', status: 'Complete' }] });
    const pineNow = pine[0].projected;
    pine = await tierOf('kiewit'); man = await tierOf('mansio');
    assert('…and Mansio\'s own schedule settles Mansio\'s', near(was.man - man[0].projected, 9000 - 300, 1e-6) && pine[0].projected === pineNow,
      JSON.stringify({ was, now: [pine[0].projected, man[0].projected] }));
    // A division that cannot be read leaves the others standing.
    const realRead = div.read;
    div.read = async () => { throw new Error('boom'); };
    let all;
    try { all = await report.buildExecutiveTiers(sql, CO); } finally { div.read = realRead; }
    assert('a division that cannot be read is sent marked so, the others as read',
      JSON.stringify(all.map(d => d.key)) === '["turf","paving","kiewit","mansio"]'
      && all[0].failed === 'the jobs could not be read just now' && all[0].jobs.length === 0
      && all.slice(1).every(d => !d.failed && Array.isArray(d.jobs)) && all[3].jobs.length === 1, JSON.stringify(all.map(d => [d.key, d.failed, d.jobs.length])));
    const mDiv = report.TIER_DIVISIONS.find(d => d.key === 'mansio');
    const realMansio = mDiv.read;
    mDiv.read = async () => { throw new Error('boom'); };
    try { all = await report.buildExecutiveTiers(sql, CO); } finally { mDiv.read = realMansio; }
    assert('…and Kiewit Mansio failing leaves Kiewit Pinetree standing, with its job',
      all[3].failed && all[3].jobs.length === 0 && !all[2].failed && all[2].jobs.length === 1 && all[2].jobs[0]['project-name'] === 'Pinetree Lots',
      JSON.stringify(all.map(d => [d.key, d.failed, d.jobs.length])));
  } finally {
    await c.end().catch(() => {});
  }
}

dbChecks().catch(err => { failed++; console.error('  ✗ PostgreSQL checks threw: ' + (err && err.stack || err)); })
  .then(() => {
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
