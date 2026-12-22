#!/usr/bin/env node
'use strict';
/**
 * Tests for Mathis's change_orders dataset (api/lib/mathis-data/jobs.js) and
 * for Paving's contract in the jobs dataset, which its contract change
 * orders move.
 *
 * Run: node scripts/test-mathis-change-orders.js
 *
 * The owner's question (2026-12-16): "whats the info under change order #10
 * in haymker project" — Mathis could not read change orders at all. What is
 * held here:
 *
 *   1. One row per change order, read from the job blobs the pages keep:
 *      every job division's bid-line quantity change orders
 *      (bidItems[i].change_orders[] = { id, date, qty_delta, note }) and
 *      Paving's contract change orders (p['contract-cos'][] = { id, date,
 *      number, amount, note }), in the order each page lists them.
 *   2. "#10" means the change order NUMBERED 10 (co_no), however it was
 *      typed — "CO-010", "#10", "No. 10", "C.O. 10" — never the tenth in a
 *      list. A quantity change order has a number only where its note
 *      names one.
 *   3. Levels: a contract change order's amount is wherever the contract is
 *      (level 1 and up); a line's unit cost and what the change does to the
 *      bid budget are level 3 and admin only, as the bid budget is.
 *   4. Paving's contract in the jobs dataset is the page's: the original
 *      contract plus its contract change orders, not a cached revised
 *      amount that fell behind — and its profit is worked from that.
 *
 * No database: the job readers and the financial builder are swapped through
 * jobs.js's own _deps, and `sql` answers nothing.
 */

const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

const data    = require(root('api/lib/mathis-data'));
const engine  = require(root('api/lib/mathis-data/engine.js'));
const jobsMod = require(root('api/lib/mathis-data/jobs.js'));
const tools_  = require(root('api/lib/mathis-tools.js'));

const COMPANY = 'FC';

const authzOf = (divisionRoles, over = {}) => Object.assign({
  userId: 7, username: 'tester', companyCode: COMPANY, role: 'level1',
  divisionRoles, allowedDivisions: Object.keys(divisionRoles), isPlatformAdmin: false,
}, over);
const ADMIN = authzOf({}, { isPlatformAdmin: true, role: 'admin' });

// ── Fixtures ──────────────────────────────────────────────────────────────

// Twelve quantity change orders on one line, none of them numbered: the
// tenth in the list is not "#10".
const MANY = Array.from({ length: 12 }, (_, i) => ({
  id: `m${i + 1}`, date: `2026-07-${String(i + 1).padStart(2, '0')}`, qty_delta: 1, note: `field measure ${i + 1}`,
}));

const PROJECTS = {
  turf: [
    { id: 't1', 'project-name': 'Haymaker Park', 'job-number': 'T-10', status: 'In Progress', 'contract-value': 400000,
      // A Turf job never keeps contract change orders; one that somehow
      // carries the key is not read (its page neither shows nor counts it).
      'contract-cos': [{ id: 'x', date: '2026-08-01', number: 'CO 99', amount: 99999, note: 'not a turf record' }],
      bidItems: [
        { id: 'b1', cost_code: '02', sub_code: '02-100', description: 'Sod', unit: 'SF', quantity: 50000, unit_cost: 0.8,
          change_orders: [
            { id: 'c1', date: '2026-09-02', qty_delta: 2500, note: 'Change Order 10 — added sod at the dugouts' },
            { id: 'c2', date: '2026-09-20', qty_delta: -400, note: 'field measure' },
            null,
          ] },
        { id: 'b2', cost_code: '03', sub_code: '03-200', description: 'Infill', unit: 'TON', quantity: 300, unit_cost: '42.50',
          change_orders: [{ id: 'c3', date: '2026-10-05', qty_delta: 25, note: 'CO #11 extra infill' }] },
        { id: 'b3', cost_code: '04', sub_code: '', description: 'Unpriced', unit: 'LF', quantity: 10,
          change_orders: [{ id: 'c4', date: '2026-10-06', qty_delta: 5, note: '#10 more edging' }] },
      ] },
    { id: 't2', 'project-name': 'Hempfield Baseball', 'job-number': 'T-11', status: 'In Progress', 'contract-value': 90000,
      bidItems: [{ id: 'h1', cost_code: '05', sub_code: '05-1', description: 'Clay', unit: 'TON', quantity: 100, unit_cost: 50,
        change_orders: MANY }] },
  ],
  paving: [
    // The page's contract: original 200,000 + CO-010 15,000 − #2 5,000 =
    // 210,000. revised-amount is a cached copy that fell behind.
    { id: 'p1', 'project-name': 'CNX Trees Mills 3rd Round', 'job-number': 'P-3', status: 'In Progress',
      'contract-amount': '200000', 'revised-amount': '200000',
      'contract-cos': [
        { id: 'cc1', date: '2026-10-01', number: 'CO-010', amount: 15000, note: 'Added parking lot lights' },
        { id: 'cc2', date: '2026-11-01', number: '#2', amount: -5000, note: 'Deduct curb' },
        { id: 'cc3', date: '2026-11-15', number: '', amount: 1200, note: 'Owner add per C.O. 3' },
      ],
      bidItems: [{ id: 'pb1', cost_code: '30', sub_code: '30-1', description: 'Mill', unit: 'SY', quantity: 5000, unit_cost: 3,
        change_orders: [{ id: 'pc1', date: '2026-10-02', qty_delta: 500, note: 'per CO-010 lights trenching' }] }] },
    // No change orders: its contract is the page's legacy chain.
    { id: 'p2', 'project-name': 'Route 22', 'job-number': 'P-4', status: 'In Progress', 'revised-amount': '75000',
      'contract-amount': '70000', bidItems: [] },
  ],
  kiewit: [
    { id: 'k1', 'project-name': 'Pinetree Yard', 'job-number': 'K-1', status: 'In Progress', 'contract-value': 900000,
      bidItems: [{ id: 'kb1', cost_code: '10', sub_code: '10-1', description: 'Stone', unit: 'TON', quantity: 1000, unit_cost: 20,
        change_orders: [{ id: 'kc1', date: '2026-11-11', qty_delta: 100, note: 'CO 4' }] }] },
  ],
  mansio: [],
};

// ── Stubs ─────────────────────────────────────────────────────────────────

let readThrows = new Set();
const realDeps = Object.assign({}, jobsMod._deps);
jobsMod._deps.jobDivision = key => {
  const real = realDeps.jobDivision(key);
  if (!real) return null;
  return {
    key: real.key, name: real.name,
    read: async (s, co) => {
      if (readThrows.has(key)) throw new Error('blob store unavailable');
      return co === COMPANY ? JSON.parse(JSON.stringify(PROJECTS[key] || [])) : [];
    },
  };
};
jobsMod._deps.readCsComplete = async () => new Map();
// bid, actual, projected per job.
const FIN = { t1: [43900, 10000, 44000], t2: [5000, 0, 5000], p1: [16500, 9000, 16000], p2: [0, 0, 0], k1: [22000, 1000, 22000] };
jobsMod._deps.buildFinancials = async (s, co, d, projects) => {
  const perProject = new Map();
  for (const p of projects) {
    const f = FIN[p.id];
    if (f) perProject.set(p.id, { bid: f[0], actual: f[1], projected: f[2] });
  }
  return { perProject };
};
const sql = () => Promise.resolve([]);
const ctx = authz => ({ sql, companyCode: authz.companyCode, authz, division: null });
async function q(authz, input, opts = {}) {
  readThrows = new Set(opts.readThrows || []);
  const realError = console.error;
  console.error = () => {};
  try { return await data.runQuery(ctx(authz), input); }
  finally { console.error = realError; }
}
const rowsOf = r => (r.digest ? r.digest.rows : []);

(async () => {

// ── 1. The dataset ────────────────────────────────────────────────────────
console.log('\n══════════ the dataset ══════════');
{
  const ds = data.registry.get('change_orders');
  assert('change_orders is registered beside the job datasets', !!ds && jobsMod.datasets.includes(ds));
  let why = null;
  try { engine.checkDataset(ds); } catch (e) { why = e.message; }
  assert('  and passes its own definition check', why === null, why);
  assert('  its job is a job name, so a mistyped one is corrected', ds && ds.fields.job.jobName === true);
  assert('  its default columns are the agreed ones',
    ds && ds.defaultColumns.join() === 'job,kind,number,date,cost_code,sub_code,description,qty_change,unit,amount', ds && ds.defaultColumns.join());

  const all = await q(ADMIN, { dataset: 'change_orders', columns: ['division', 'job', 'kind', 'number', 'co_no', 'seq', 'date', 'qty_change', 'amount'], limit: 100 });
  const rows = rowsOf(all);
  // Turf: 2 + 1 + 1 on Haymaker (the null entry skipped), 12 on Hempfield;
  // Paving: 3 contract + 1 quantity; Kiewit: 1.
  assert('one row per change order, on every job division', rows.length === 4 + 12 + 4 + 1, `${rows.length} rows` + (all.error ? ` ${all.error}` : ''));
  assert('  contract change orders only where the page keeps them: a Turf blob\'s stray contract-cos is not read',
    !rows.some(r => r.division === 'turf' && r.kind === 'Contract') && !rows.some(r => r.amount === 99999), JSON.stringify(rows.filter(r => r.kind === 'Contract')));
  const contract = rows.filter(r => r.kind === 'Contract');
  assert('  Paving\'s contract change orders, each with its number as typed and its amount',
    contract.length === 3 && contract.every(r => r.division === 'paving' && r.qty_change === null)
      && contract.map(r => r.amount).sort((a, b) => a - b).join() === '-5000,1200,15000', JSON.stringify(contract));
}

// ── 2. Numbers: "#10" is the change order numbered 10 ─────────────────────
console.log('\n══════════ numbers ══════════');
{
  for (const [typed, want] of [['CO-010', '10'], ['#10', '10'], ['No. 10', '10'], ['C.O. 10', '10'], ['10', '10'], ['CO 10A', '10A'], ['Owner add', null], ['', null]]) {
    assert(`  "${typed}" is co_no ${want === null ? 'null' : `"${want}"`}`, jobsMod.coNumber(typed) === want, String(jobsMod.coNumber(typed)));
  }
  assert('a note names a number only with an explicit marker',
    jobsMod.coMarkerIn('Change Order 10 — added sod') === '10' && jobsMod.coMarkerIn('CO #11 extra') === '11'
      && jobsMod.coMarkerIn('per CO-010 trenching') === '10' && jobsMod.coMarkerIn('#10 more edging') === null
      && jobsMod.coMarkerIn('field measure 10') === null && jobsMod.coMarkerIn('CO2 tank') === null);

  // REGRESSION (verifier, data-vault lane): "Co." / "Co" after a company's
  // name is not a change order — "Per Smith Co. 5 extra loads" was read as
  // CO #5, so "change order #5" brought that quantity row back.
  for (const [note, want] of [
    ['Per Smith Co. 5 extra loads', null], ['ABC Co 12 tons extra', null], ['Delivered by Haul Co. 3 trucks', null],
    ['Acme Paving Co. 2 days', null], ['Stone Co 4 loads 57s', null], ['co-op 3 site', null], ['TCO 5 issued', null],
    ['No. 10 stone', null], ['10 tons', null],
    // …while every real marker still counts, a lower-case "co" with "#", "-" or "no.".
    ['per CO 10 of 3/2', '10'], ['CO#10', '10'], ['co #10 extra', '10'], ['co-10 extra', '10'], ['co no. 10 extra', '10'],
    ['Change Order No. 10', '10'], ['change order #7 - deduct', '7'], ['C.O. 12', '12'], ['C.O.#12', '12'], ['c.o. 12', '12'],
    ['PCO-4', '4'], ['PCO 3', '3'], ['CO-010', '10'],
    // A company's "Co." does not hide a real marker after it.
    ['Smith Co. 5 loads per CO #9', '9'],
  ]) {
    assert(`  note "${note}" gives co_no ${want === null ? 'null' : `"${want}"`}`, jobsMod.coMarkerIn(note) === want, String(jobsMod.coMarkerIn(note)));
  }
  const line = PROJECTS.turf[1].bidItems[0];
  const savedCos = line.change_orders;
  line.change_orders = [{ id: 'sm1', date: '2026-08-03', qty_delta: 5, note: 'Per Smith Co. 5 extra loads' }];
  try {
    const five = await q(ADMIN, { dataset: 'change_orders', filters: [{ field: 'job', op: 'eq', value: 'Hempfield Baseball' }, { field: 'co_no', op: 'eq', value: '5' }] });
    assert('  so "change order #5" on that job is none, not the Smith Co. delivery',
      !!five.digest && rowsOf(five).length === 0 && !five.error, five.error || JSON.stringify(rowsOf(five)));
  } finally { line.change_orders = savedCos; }

  const pv = await q(ADMIN, { dataset: 'change_orders', filters: [{ field: 'job', op: 'eq', value: 'CNX Trees Mills 3rd Round' }, { field: 'kind', op: 'eq', value: 'Contract' }],
    columns: ['number', 'co_no', 'seq', 'amount', 'description'], sort: { by: 'seq', dir: 'asc' } });
  assert('contract change orders keep the number as typed, normalised in co_no, in the page\'s order',
    JSON.stringify(rowsOf(pv).map(r => [r.number, r.co_no, r.seq])) === JSON.stringify([['CO-010', '10', 1], ['#2', '2', 2], [null, '3', 3]]),
    JSON.stringify(rowsOf(pv)));

  const hay = await q(ADMIN, { dataset: 'change_orders', filters: [{ field: 'job', op: 'eq', value: 'Haymaker Park' }],
    columns: ['cost_code', 'co_no', 'seq', 'description', 'number'], sort: { by: 'date', dir: 'asc' } });
  const h = rowsOf(hay);
  assert('quantity change orders carry no number as typed, a co_no only from an explicit marker, and their place on the line',
    JSON.stringify(h.map(r => [r.cost_code, r.co_no, r.seq, r.number])) === JSON.stringify([['02', '10', 1, null], ['02', null, 2, null], ['03', '11', 1, null], ['04', null, 1, null]]),
    JSON.stringify(h));

  // The question as asked: "change order #10 in haymker project".
  const typo = await q(ADMIN, { dataset: 'change_orders', filters: [{ field: 'job', op: 'eq', value: 'haymker' }, { field: 'co_no', op: 'eq', value: '10' }] });
  assert('REGRESSION: "#10 in haymker": the mistyped job is said, with the job it may mean',
    typo.error === 'No job matches "haymker". The closest job names this user can read: "Haymaker Park". Ask again with job eq the name you mean, and say in your answer which job you used.',
    typo.error || JSON.stringify(rowsOf(typo)));
  const ten = await q(ADMIN, { dataset: 'change_orders', filters: [{ field: 'job', op: 'eq', value: 'Haymaker Park' }, { field: 'co_no', op: 'eq', value: '10' }],
    columns: ['date', 'cost_code', 'sub_code', 'line_description', 'qty_change', 'unit', 'description'] });
  assert('  asked again, it is exactly change order 10, in the columns asked for and nothing else',
    JSON.stringify(rowsOf(ten)) === JSON.stringify([{ date: '2026-09-02', cost_code: '02', sub_code: '02-100', line_description: 'Sod',
      qty_change: 2500, unit: 'SF', description: 'Change Order 10 — added sod at the dugouts' }]), ten.error || JSON.stringify(rowsOf(ten)));

  const nth = await q(ADMIN, { dataset: 'change_orders', filters: [{ field: 'job', op: 'eq', value: 'Hempfield Baseball' }, { field: 'co_no', op: 'eq', value: '10' }] });
  assert('the tenth change order in a list is never "#10": a job with none numbered 10 answers none',
    !!nth.digest && rowsOf(nth).length === 0 && !nth.error, nth.error || JSON.stringify(rowsOf(nth)));
  const tenth = await q(ADMIN, { dataset: 'change_orders', filters: [{ field: 'job', op: 'eq', value: 'Hempfield Baseball' }, { field: 'seq', op: 'eq', value: 10 }], columns: ['seq', 'co_no', 'date'] });
  assert('  while its tenth (seq 10) is there, with no number', JSON.stringify(rowsOf(tenth)) === JSON.stringify([{ seq: 10, co_no: null, date: '2026-07-10' }]), JSON.stringify(rowsOf(tenth)));
  const lim = (nth.digest && nth.digest.limits) || [];
  assert('  and the limits say both: co_no for "#N", never seq; where none has it, say so and list the job\'s by date',
    lim.some(l => /"Change order #10" means co_no eq "10"/.test(l) && /Never take the tenth/.test(l) && /list the job's change orders by date/.test(l)), lim.join(' | ').slice(0, 300));
  const sumSeq = await q(ADMIN, { dataset: 'change_orders', metrics: [{ fn: 'sum', field: 'seq' }] });
  assert('  seq is a place, so it cannot be summed', !!sumSeq.error && /refused/.test(sumSeq.error), sumSeq.error);
}

// ── 3. Money and levels ───────────────────────────────────────────────────
console.log('\n══════════ money and levels ══════════');
{
  const adm = await q(ADMIN, { dataset: 'change_orders', filters: [{ field: 'job', op: 'eq', value: 'Haymaker Park' }],
    columns: ['cost_code', 'qty_change', 'line_unit_cost', 'bid_cost_change'], sort: { by: 'date', dir: 'asc' } });
  assert('at level 3 and admin a quantity change order carries its line\'s unit cost and its effect on the bid budget',
    JSON.stringify(rowsOf(adm).map(r => [r.line_unit_cost, r.bid_cost_change])) === JSON.stringify([[0.8, 2000], [0.8, -320], [42.5, 1062.5], [null, null]]),
    adm.error || JSON.stringify(rowsOf(adm)));

  for (const level of ['level1', 'level2']) {
    const who = authzOf({ paving: level }, { role: level });
    const r = await q(who, { dataset: 'change_orders', filters: [{ field: 'kind', op: 'eq', value: 'Contract' }], columns: ['number', 'amount'] });
    assert(`paving ${level} reads a contract change order's amount (the contract is theirs to see)`,
      !!r.digest && rowsOf(r).length === 3 && rowsOf(r).some(x => x.amount === 15000), r.error || JSON.stringify(rowsOf(r)));
    const plain = await q(who, { dataset: 'change_orders' });
    const cols = plain.digest ? plain.digest.columns.map(c => c.key) : [];
    // A quantity change order's own figures are the Bid Items view's, which
    // Paving opens at level 3 and up: the plain list is the contract ones.
    assert(`  ${level}'s plain list shows the default columns it may see, never a unit cost, budget change or quantity change`,
      cols.join() === 'job,kind,number,date,description,amount', plain.error || cols.join());
    assert(`  and no Quantity rows at all (the Bid Items view is level 3 on Paving)`,
      !!plain.digest && rowsOf(plain).length > 0 && rowsOf(plain).every(r => r.kind === 'Contract'), JSON.stringify(rowsOf(plain)));
    const money = await q(who, { dataset: 'change_orders', columns: ['job', 'bid_cost_change'] });
    assert(`  ${level} asking for what a change does to the bid budget is refused by its tabs`,
      !!money.error && /Cost Tracking and Financials/.test(money.error), money.error || JSON.stringify(rowsOf(money)));
    const unit = await q(who, { dataset: 'change_orders', metrics: [{ fn: 'max', field: 'line_unit_cost' }] });
    assert(`  and so is a line's unit cost`, !!unit.error && /Cost Tracking and Financials/.test(unit.error), unit.error);
  }
  const sales = data.catalogFor(authzOf({ turf: 'sales', paving: 'sales' }, { role: 'sales' })).map(e => e.key);
  assert('a sales login is not offered change orders', !sales.includes('change_orders'), sales.join(', '));
  const salesQ = await q(authzOf({ turf: 'sales' }, { role: 'sales' }), { dataset: 'change_orders' });
  assert('  and is refused one if it asks', !!salesQ.error && /not available/.test(salesQ.error), salesQ.error);

  const mixed = await q(authzOf({ turf: 'level3', paving: 'level1' }), { dataset: 'change_orders', columns: ['job', 'bid_cost_change'] });
  assert('turf level 3 + paving level 1: budget changes from Turf only, Paving named as left out with its reason',
    !!mixed.digest && mixed.digest.divisions.join() === 'Turf Management'
      && mixed.digest.excludedDivisions.length === 1 && mixed.digest.excludedDivisions[0].division === 'Paving',
    mixed.error || JSON.stringify(mixed.digest && mixed.digest.excludedDivisions));
  const unheld = await q(authzOf({ turf: 'level3' }), { dataset: 'change_orders', filters: [{ field: 'job', op: 'eq', value: 'cnx trees mils' }] });
  assert('  a job of a division the login does not hold is never offered as a correction',
    !!unheld.digest && rowsOf(unheld).length === 0 && !/CNX/.test(JSON.stringify(unheld)), unheld.error || JSON.stringify(unheld.digest.rows));
}

// ── 3b. A job in a division the query left out is not "corrected" ────────
// REGRESSION (verifier, data-vault lane). Turf holds "Haymaker Park" and
// Paving "Haymaker Park II". A login whose Turf level does not reach the
// fields asked for (or the dataset at all) reads Paving only; the name it
// asked for was once "corrected" to Paving's job, so the model would answer
// about the wrong job. The answer is the empty one, naming Turf as left out
// and why.
console.log('\n══════════ a held division left out is not corrected ══════════');
{
  const II = { id: 'p9', 'project-name': 'Haymaker Park II', 'job-number': 'P-9', status: 'In Progress', 'contract-amount': '5000',
    bidItems: [{ id: 'p9b', cost_code: '30', sub_code: '30-1', description: 'Mill', unit: 'SY', quantity: 10, unit_cost: 3,
      change_orders: [{ id: 'p9c', date: '2026-09-02', qty_delta: 1, note: 'CO #10 mill' }] }] };
  PROJECTS.paving.push(II);
  FIN.p9 = [30, 0, 40];
  try {
    const t1p3 = authzOf({ turf: 'level1', paving: 'level3' });
    const tsp1 = authzOf({ turf: 'sales', paving: 'level1' });
    const HAY = { field: 'job', op: 'eq', value: 'Haymaker Park' };
    for (const [label, who, input, reason] of [
      ['turf L1 + paving L3: a line\'s unit cost on Haymaker Park\'s change orders', t1p3,
        { dataset: 'change_orders', columns: ['job', 'co_no', 'line_unit_cost'], filters: [HAY] }, /Cost Tracking and Financials/],
      ['turf sales + paving L1: change order #10 on Haymaker Park', tsp1,
        { dataset: 'change_orders', filters: [HAY, { field: 'co_no', op: 'eq', value: '10' }] }, /./],
      ['turf L1 + paving L3: how far Haymaker Park is projected over budget', t1p3,
        { dataset: 'jobs', columns: ['job', 'projected_overrun'], filters: [HAY] }, /Cost Tracking and Financials/],
      ['turf L1 + paving L3: Haymaker Park\'s projected final cost', t1p3,
        { dataset: 'jobs', columns: ['job', 'projected_final_cost'], filters: [HAY] }, /Cost Tracking and Financials/],
    ]) {
      const r = await q(who, input);
      const ex = (r.digest && r.digest.excludedDivisions) || [];
      const turf = ex.find(e => e.division === 'Turf Management');
      assert(`REGRESSION: ${label} is the empty answer naming Turf as left out, never Paving's "Haymaker Park II"`,
        !r.error && !!r.digest && rowsOf(r).length === 0 && !!turf && reason.test(turf.reason || '')
          && !/Haymaker Park II/.test(JSON.stringify(r)),
        r.error || JSON.stringify(r.digest && { rows: r.digest.rows, excludedDivisions: r.digest.excludedDivisions }));
    }
    // Controls: where Turf is read, the job is found; where both are read
    // and the name is mistyped, the correction still comes.
    const lines = await q(t1p3, { dataset: 'bid_lines', filters: [HAY] });
    assert('  (control: bid lines, open to Turf level 1, find Turf\'s Haymaker Park itself)',
      !!lines.digest && rowsOf(lines).length > 0 && rowsOf(lines).every(r => r.job === 'Haymaker Park'), lines.error || JSON.stringify(rowsOf(lines)));
    const both = await q(authzOf({ turf: 'level3', paving: 'level3' }), { dataset: 'jobs', columns: ['job', 'projected_overrun'],
      filters: [{ field: 'job', op: 'eq', value: 'haymker park' }] });
    assert('  (control: with every held division read, a mistyped name is still corrected)',
      !!both.error && /^No job matches "haymker park"\. The closest job names this user can read: "Haymaker Park"/.test(both.error), both.error || JSON.stringify(rowsOf(both)));
  } finally {
    PROJECTS.paving.pop();
    delete FIN.p9;
  }
}

// ── 4. Unknown is not zero; what the model is told ────────────────────────
console.log('\n══════════ unknown is not zero ══════════');
{
  const part = await q(ADMIN, { dataset: 'change_orders', metrics: [{ fn: 'count' }], group_by: ['division'] }, { readThrows: ['kiewit'] });
  assert('a division whose jobs could not be read is named as unreadable, not counted as no change orders',
    !!part.digest && part.digest.unreadable.includes('Kiewit Pinetree') && !rowsOf(part).some(r => r.division === 'kiewit'),
    part.error || JSON.stringify(part.digest));
  const win = await q(ADMIN, { dataset: 'change_orders', date_from: '2026-11-01', date_to: '2026-11-30', columns: ['job', 'date'] });
  assert('a date window selects change orders by their own date',
    !!win.digest && rowsOf(win).length === 3 && rowsOf(win).every(r => r.date >= '2026-11-01' && r.date <= '2026-11-30'), JSON.stringify(rowsOf(win)));
  const told = JSON.stringify(Object.assign({}, (await q(authzOf({ kiewit: 'level2' }), { dataset: 'change_orders' })).digest, { rows: undefined }));
  assert('what a Kiewit login is told about change orders names no other division',
    !/\bturf\b|\bpaving\b|\bmansio\b/i.test(told), (told.match(/.{40}\b(turf|paving|mansio)\b.{40}/i) || [''])[0]);
  const lim = JSON.parse(told).limits.join(' | ');
  assert('  and says amount and qty_change are already in the contract and the line\'s quantity, never to be added again',
    /already inside the job's contract/.test(lim) && /Never add either/.test(lim), lim.slice(0, 300));
  assert('  that no status or approval is kept, and that no Contract rows does not mean none',
    /No status, approval or author/.test(lim) && /keeps no contract change orders/.test(lim));
  const qd = tools_.toolsFor(['paving'], 'paving', authzOf({ paving: 'level3' }), { renders: ['query'] }).find(t => t.name === 'query_data');
  assert('the query_data tool offers change_orders to a login that can read it',
    !!qd && qd.input_schema.properties.dataset.enum.includes('change_orders'), qd && JSON.stringify(qd.input_schema.properties.dataset.enum));
}

// ── 5. Paving's contract is the page's ────────────────────────────────────
console.log('\n══════════ Paving\'s contract ══════════');
{
  assert('contractOf reads Paving\'s page: original + contract change orders',
    jobsMod.contractOf('paving', PROJECTS.paving[0]) === 210000 + 1200, String(jobsMod.contractOf('paving', PROJECTS.paving[0])));
  const j = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'CNX Trees Mills 3rd Round' }],
    columns: ['contract', 'projected_final_cost', 'projected_profit', 'projected_margin_pct', 'gp_earned_to_date', 'percent_complete'] });
  const r = rowsOf(j)[0] || {};
  assert('REGRESSION: the jobs dataset quotes Paving\'s contract as the page does, change orders in (not the stale revised amount)',
    r.contract === 211200, j.error || JSON.stringify(r));
  assert('  and works its profit and margin from it', r.projected_profit === 211200 - 16000 && r.projected_margin_pct === 92.4, JSON.stringify(r));
  // GP earned: contract × (actual / projected) − actual = 211200 × 9000/16000 − 9000.
  assert('  and its GP earned to date', Math.abs(r.gp_earned_to_date - (211200 * 9000 / 16000 - 9000)) < 0.01 && r.percent_complete === 56.3, JSON.stringify(r));
  const l1 = await q(authzOf({ paving: 'level1' }), { dataset: 'jobs', columns: ['job', 'contract'], sort: { by: 'job', dir: 'asc' } });
  assert('  level 1, which reads the contract off the job, reads the same figure',
    JSON.stringify(rowsOf(l1)) === JSON.stringify([{ job: 'CNX Trees Mills 3rd Round', contract: 211200 }, { job: 'Route 22', contract: 75000 }]),
    l1.error || JSON.stringify(rowsOf(l1)));
  const t = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Haymaker Park' }], columns: ['contract', 'projected_profit'] });
  assert('a Turf job\'s contract is its own (a stray contract-cos key moves nothing)',
    JSON.stringify(rowsOf(t)) === JSON.stringify([{ contract: 400000, projected_profit: 356000 }]), JSON.stringify(rowsOf(t)));

  // REGRESSION (verifier, data-vault lane): one Paving job whose contract
  // change orders hold a null once threw inside the jobs read, and every
  // division's jobs answered "could not be read". The null is skipped — as
  // the change_orders dataset skips it — and the rest are counted.
  const ODD = { id: 'p8', 'project-name': 'Odd CO List', 'job-number': 'P-8', status: 'In Progress',
    'contract-amount': '100', 'contract-cos': [null, { id: 'o1', date: '2026-11-02', number: 'CO 1', amount: 5 }, 'junk'], bidItems: [] };
  PROJECTS.paving.push(ODD);
  try {
    const both = await q(authzOf({ turf: 'level1', paving: 'level1' }), { dataset: 'jobs', columns: ['division', 'job', 'contract'], sort: { by: 'job', dir: 'asc' } });
    const odd = rowsOf(both).find(r => r.job === 'Odd CO List');
    assert('REGRESSION: a null among a Paving job\'s contract change orders does not sink the jobs read',
      !both.error && !!both.digest && rowsOf(both).some(r => r.division === 'turf') && !!odd, both.error || JSON.stringify(rowsOf(both)));
    assert('  and that job\'s contract is the original plus its real change orders (100 + 5)', odd && odd.contract === 105, JSON.stringify(odd));
    const cos = await q(ADMIN, { dataset: 'change_orders', filters: [{ field: 'job', op: 'eq', value: 'Odd CO List' }], columns: ['number', 'amount'] });
    assert('  agreeing with the change orders listed for it', JSON.stringify(rowsOf(cos)) === JSON.stringify([{ number: 'CO 1', amount: 5 }]), cos.error || JSON.stringify(rowsOf(cos)));
  } finally { PROJECTS.paving.pop(); }

  // What any other reader of rowsFor rows (Mathis's division figures) uses
  // to quote the same contract: contractOf and withContract, exported.
  const stale = { contract: 200000, bid: 16500, actual: 9000, projected: 16000, profit: 184000 };
  const fixed = typeof jobsMod.withContract === 'function'
    ? jobsMod.withContract(stale, jobsMod.contractOf('paving', PROJECTS.paving[0])) : null;
  assert('withContract over a stale rowsFor row gives the jobs dataset\'s contract and profit',
    !!fixed && fixed.contract === 211200 && fixed.profit === 211200 - 16000 && fixed.contract === r.contract && fixed.profit === r.projected_profit,
    JSON.stringify(fixed));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
