'use strict';
/**
 * Local test for /api/executive/report.
 * Mocks DB and auth, runs the handler against fake-but-realistic data
 * shaped like the user's production blobs (dashed-key fields, mixed
 * statuses, change orders, invoices, a job below the roll-up's floor and one
 * hidden from it), captures every SQL string, and asserts the response: the
 * job divisions' jobs, as the Executive's tiers read them (executive-tiers.js)
 * — each with its contract, projected cost and days worked out as its page
 * works them out — and nothing of the sections the report had before.
 *
 * Run:  node scripts/test-executive-report.js
 */

const path = require('path');

const COMPANY = 'TEST_CO';
const queries = [];

// Turf project blobs — shape that tracker.html persists (dashed keys for
// the fields, bidItems with cost_code / sub_code / quantity / unit_cost).
const FAKE_TURF = [
  {
    id: 'p1',
    'project-name':    'Franklin Regional Tennis Court',
    'job-number':      '26049',
    'status':          'In Progress',
    'contract-amount': '479312.32',
    'start-date':      '2026-03-01',
    'end-date':        '2026-09-15',
    'client':          'Franklin Regional SD',
    'pm':              'George Oakes',
    prevailing_wage:   true,
    pinned:            true,
    notes:             'call the AD before mobilizing',
    // One bill on two jobs, and one of its own.
    invoices: [
      { id: 'i1', date: '2026-04-01', amount: '1000', number: 'INV-1', note: 'pay app 1', combo: { id: 'c9', jobs: ['p1', 'p3'] } },
      { id: 'i2', date: '2026-05-01', amount: '2500.50', number: 'INV-2' },
    ],
    bidItems: [
      { id: 'bi-p1-01', cost_code: '01', sub_code: '',  quantity: 1, unit_cost: 375931.05, description: 'Sitework', unit: 'LS', status: 'Active' },
    ],
  },
  {
    id: 'p2',
    'project-name': 'Hildebrand', 'job-number': '26045', 'status': 'In Progress',
    'contract-amount': '', 'start-date': '2026-02-15', 'end-date': '2026-08-01',
    // Keyed in before invoices were lines: its Invoiced to Date alone.
    invoiced: '5000',
    pinned: true, bidItems: [],
  },
  {
    id: 'p3',
    'project-name': 'Adams TWP LL', 'job-number': '26034', 'status': 'In Progress',
    'contract-amount': '190086.60', 'start-date': '2026-01-15', 'end-date': '2026-06-15',
    pinned: true,
    bidItems: [
      { id: 'bi-p3-02a', cost_code: '02', sub_code: 'a', quantity: 100, unit_cost: 1000,    description: 'Excavation', unit: 'CY', status: 'Active' },
      { id: 'bi-p3-02b', cost_code: '02', sub_code: 'b', quantity: 50,  unit_cost: 500,     description: 'Backfill',   unit: 'CY', status: 'Active' },
      { id: 'bi-p3-03',  cost_code: '03', sub_code: '',  quantity: 1,   unit_cost: 26641.89, description: 'Misc',      unit: 'LS', status: 'Active' },
    ],
  },
  {
    id: 'p4',
    'project-name': 'Empty Status Project', 'job-number': '26040', 'status': '',
    'contract-amount': '100000', 'start-date': '2026-04-01', 'end-date': '2026-12-01',
    pinned: false, bidItems: [],
  },
  {
    id: 'p5',
    'project-name': 'On Hold Project', 'job-number': '26050', 'status': 'On Hold',
    'contract-amount': '50000', 'start-date': '2026-03-01', 'end-date': '2026-07-01',
    pinned: false, bidItems: [],
  },
  {
    // Finished with spend behind it: earns its whole contract, so it adds
    // contract $200k − actual $150k = $50k to Total GP Earned to Date.
    id: 'p6',
    'project-name': 'Done Project', 'job-number': '26020', 'status': 'Complete',
    'contract-amount': '200000', 'start-date': '2025-01-01', 'end-date': '2025-12-01',
    pinned: false,
    bidItems: [
      { id: 'bi-p6-01', cost_code: '09', sub_code: '', quantity: 1, unit_cost: 160000, description: 'Build', unit: 'LS', status: 'Active' },
    ],
  },
  {
    // Won, not started: feeds Awarded Backlog. Its bid line carries a change
    // order, so its bid budget is (100 + 20) × $500 = $60,000, not $50,000.
    id: 'p7',
    'project-name': 'Juniata College Baseball', 'job-number': '26053', 'status': 'Awarded',
    'contract-amount': '75000', 'start-date': '2026-06-01', 'end-date': '2026-11-01',
    'pm': 'Allen Strick',
    pinned: false,
    bidItems: [
      {
        id: 'bi-p7-01', cost_code: '05', sub_code: '', quantity: 100, unit_cost: 500,
        description: 'Field', unit: 'SY', status: 'Active',
        change_orders: [{ id: 'co-1', date: '2026-06-15', qty_delta: 20, note: 'added infield' }],
      },
    ],
  },
  {
    // Numbered below 25019, the floor the report kept until 2026-12-15: a
    // job keyed in from the years before, counted as on the Home tab.
    id: 'p8', 'project-name': 'Old Job', 'job-number': '24-010', 'status': 'Complete',
    'contract-amount': '9000', bidItems: [],
  },
  {
    // "Hide from rollup" on its card: left out, and said so.
    id: 'p9', 'project-name': 'Hidden Job', 'job-number': '26070', 'status': 'In Progress',
    'contract-amount': '9000', 'exclude-from-executive': true, bidItems: [],
  },
  {
    // No job number yet: counted, as on the Home tab.
    id: 'p10', 'project-name': 'Unnumbered Job', 'job-number': 'TBD', 'status': 'Awarded',
    'contract-amount': '9000', bidItems: [],
  },
];

// Turf daily_tracking actuals — only Adams TWP LL has costs; the executive
// query groups by project_id + cost_code + sub_code.
const FAKE_TURF_DAILY = [
  { project_id: 'p3', cost_code: '02', sub_code: 'a', actual:  5000, rqty: 70 },
  { project_id: 'p3', cost_code: '02', sub_code: 'b', actual:  2500, rqty: 30 },
  { project_id: 'p3', cost_code: '03', sub_code: '',  actual: 98289.27, rqty: 1 },
  { project_id: 'p6', cost_code: '09', sub_code: '',  actual: 150000, rqty: 1 },
];

// Two paving projects in app_data blob storage. pv1 active w/ bid + actual,
// pv2 marked Complete so it's filtered out.
const FAKE_PAVING = [
  {
    id: 'pv1', 'project-name': 'Main St Mill & Overlay', 'job-number': 'P-26001',
    // A revised amount AND change orders: the Paving page adds the change
    // orders to the original contract (450,000), where Turf's rule would take
    // the revised amount (400,000) — so the contract sent says whose rule ran.
    status: 'Active', 'contract-amount': '420000', 'revised-amount': '400000',
    'contract-cos': [{ amount: '30000' }],
    bidItems: [
      { id: 'bi-pv1-01', cost_code: '01', sub_code: '', quantity: 1000, bid_item_cost: 75 },
      { id: 'bi-pv1-02', cost_code: '02', sub_code: '', quantity: 500,  bid_item_cost: 50 },
    ],
  },
  {
    id: 'pv2', 'project-name': 'Closed Lot', 'job-number': 'P-26002',
    status: 'Complete', 'contract-amount': '90000', bidItems: [],
  },
];
// Paving actuals — single bid item match to verify the GROUP BY return shape.
const FAKE_PAVING_DAILY = [
  { project_id: 'pv1', cost_code: '01', sub_code: '', actual: 30000, rqty: 600 },
  { project_id: 'pv1', cost_code: '02', sub_code: '', actual: 12000, rqty: 200 },
];

// One kiewit project so the third portfolio section has live numbers.
const FAKE_KIEWIT = [
  {
    id: 'kw1', 'project-name': 'Pinetree Pads 12–18', 'job-number': '26061',
    status: 'In Progress', 'contract-amount': '310000', 'pm': 'Allen Strick',
    pinned: true,
    bidItems: [
      { id: 'bi-kw1-01', cost_code: '01', sub_code: '', quantity: 18, unit_cost: 10000 },
    ],
  },
];
const FAKE_KIEWIT_DAILY = [
  { project_id: 'kw1', cost_code: '01', sub_code: '', actual: 90000, rqty: 9 },
];

// Kiewit Mansio, built as Pinetree is. Its one job has Pinetree's job's id on
// purpose, with figures of its own: each division's row has to read its own
// job record and its own daily rows, never the other's.
const FAKE_MANSIO = [
  {
    id: 'kw1', 'project-name': 'Mansio Lots 1–10', 'job-number': '26062',
    status: 'In Progress', 'contract-amount': '200000',
    bidItems: [
      { id: 'bi-mn-01', cost_code: '01', sub_code: '', quantity: 10, unit_cost: 20000 },
    ],
  },
];
const FAKE_MANSIO_DAILY = [
  { project_id: 'kw1', cost_code: '01', sub_code: '', actual: 50000, rqty: 2 },
];

// Each job's days, as the tiers' query hands them back: a row a job, day and
// kind (work, or a material delivery), its entries' cost added up.
const FAKE_DAYS = {
  turf: [
    { project_id: 'p3', day: '2026-02-02', delivery: false, cost: 5000,   entries: 3 },
    { project_id: 'p3', day: '2026-02-02', delivery: true,  cost: 1200,   entries: 1 },
    { project_id: 'p6', day: '2025-06-10', delivery: false, cost: 150000, entries: 12 },
  ],
  paving: [{ project_id: 'pv1', day: '2026-05-01', delivery: false, cost: 42000, entries: 8 }],
  kiewit: [{ project_id: 'kw1', day: '2026-04-01', delivery: false, cost: 90000, entries: 5 }],
  mansio: [{ project_id: 'kw1', day: '2026-04-02', delivery: false, cost: 50000, entries: 3 }],
};

// Adams TWP LL's Construction Schedule finishes sub code 02/b: the line
// settles at what it cost (Turf and Kiewit keep one; Paving has none).
const FAKE_CS = { [`${COMPANY}:fct_conschedule_p3`]: { rows: [{ kind: 'task', code: '02', subcode: 'b', status: 'Complete' }] } };

const DAILY_BY_DIVISION = {
  turf:   FAKE_TURF_DAILY,
  paving: FAKE_PAVING_DAILY,
  kiewit: FAKE_KIEWIT_DAILY,
  mansio: FAKE_MANSIO_DAILY,
};
const DIVISION_KEYS = ['turf', 'paving', 'kiewit', 'mansio'];

let FAIL_INDEX = null;   // a division whose job list cannot be read
const unexpected = [];

function fakeSql(strings, ...values) {
  let q = strings[0];
  values.forEach((v, i) => { q += `$${i + 1}` + strings[i + 1]; });
  const compact = q.replace(/\s+/g, ' ').trim();
  queries.push({ sql: compact, values });
  const lower = compact.toLowerCase();

  // app_data SELECT value WHERE key = $1: a division's job list.
  if (lower.startsWith('select value from app_data where key =')) {
    const key = values[0];
    if (FAIL_INDEX && key === `${COMPANY}:${FAIL_INDEX}`) return Promise.reject(new Error('connection reset'));
    if (key === `${COMPANY}:fct_projects_index`) {
      return Promise.resolve([{ value: { ids: FAKE_TURF.map(p => p.id) } }]);
    }
    if (key === `${COMPANY}:fct_paving_projects_index`) {
      return Promise.resolve([{ value: { ids: FAKE_PAVING.map(p => p.id) } }]);
    }
    if (key === `${COMPANY}:fct_kiewit_projects_index`) {
      return Promise.resolve([{ value: { ids: FAKE_KIEWIT.map(p => p.id) } }]);
    }
    if (key === `${COMPANY}:fct_mansio_projects_index`) {
      return Promise.resolve([{ value: { ids: FAKE_MANSIO.map(p => p.id) } }]);
    }
    return Promise.resolve([]);
  }

  // app_data batch fetch: the jobs, by their division's prefix, and their
  // Construction Schedules.
  if (lower.startsWith('select key, value from app_data where key = any')) {
    const keys = values[0];
    const rows = [];
    for (const k of (Array.isArray(keys) ? keys : [])) {
      if (k in FAKE_CS) { rows.push({ key: k, value: FAKE_CS[k] }); continue; }
      let m = String(k).match(/^[^:]+:fct_project_(.+)$/);
      if (m) {
        const proj = FAKE_TURF.find(p => p.id === m[1]);
        if (proj) { rows.push({ key: k, value: proj }); continue; }
      }
      m = String(k).match(/^[^:]+:fct_paving_project_(.+)$/);
      if (m) {
        const proj = FAKE_PAVING.find(p => p.id === m[1]);
        if (proj) { rows.push({ key: k, value: proj }); continue; }
      }
      m = String(k).match(/^[^:]+:fct_kiewit_project_(.+)$/);
      if (m) {
        const proj = FAKE_KIEWIT.find(p => p.id === m[1]);
        if (proj) { rows.push({ key: k, value: proj }); continue; }
      }
      m = String(k).match(/^[^:]+:fct_mansio_project_(.+)$/);
      if (m) {
        const proj = FAKE_MANSIO.find(p => p.id === m[1]);
        if (proj) rows.push({ key: k, value: proj });
      }
    }
    return Promise.resolve(rows);
  }

  // The tiers' days (readTierDays): a row a job, day and kind.
  if (lower.includes('from daily_tracking') && lower.includes('group by project_id, day, delivery')) {
    const division = values.find(v => DIVISION_KEYS.includes(v));
    const ids = new Set(values.find(Array.isArray) || []);
    return Promise.resolve((FAKE_DAYS[division] || []).filter(d => ids.has(d.project_id)).map(d => ({ ...d })));
  }

  // daily_tracking aggregate by project_id/cost_code/sub_code, scoped by
  // division (buildFinancials, for the projected cost). Its first three
  // parameters are the company, the division and the jobs.
  if (lower.includes('from daily_tracking')
      && lower.includes('group by project_id, cost_code')) {
    const division = values[1];
    const ids = Array.isArray(values[2]) ? new Set(values[2]) : new Set();
    const src = DAILY_BY_DIVISION[division] || [];
    return Promise.resolve(src.filter(d => ids.has(d.project_id)));
  }

  unexpected.push(compact.slice(0, 160));
  return Promise.resolve([]);
}

// ── Inject mocks via require.cache before requiring the handler ──
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = {
  id: neonPath, filename: neonPath, loaded: true,
  exports: { neon: () => fakeSql },
};
let ACCESS = true;
const authPath = path.resolve(__dirname, '../api/lib/auth.js');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    requireAuth: () => ({ companyCode: COMPANY, isPlatformAdmin: ACCESS }),
    // report.js also gates on mapOnlyHeld(payload, 'executive') (the Executive
    // page's own rule); mirror the real "platform admins always pass" rule for
    // the mocked admin payload.
    hasDivisionAccess: (payload) => Boolean(payload && payload.isPlatformAdmin),
    mapOnlyHeld: (payload) => Boolean(payload && payload.isPlatformAdmin),
  },
};

process.env.DATABASE_URL = 'postgres://user:pass@localhost/db';

const handler = require('../api/executive/report.js');

async function call(method = 'GET', query = {}) {
  const out = { statusCode: 200, payload: null };
  const res = {
    setHeader() {},
    status(c) { out.statusCode = c; return this; },
    json(b)   { out.payload = b;   return this; },
    end()     { return this; },
  };
  await handler({ method, headers: { authorization: 'Bearer fake' }, query }, res);
  return out;
}

(async () => {
  const { statusCode, payload } = await call();

  console.log('\n──── SQL queries emitted (' + queries.length + ') ────');
  queries.forEach((q, i) => {
    console.log(`\n[${i + 1}] ${q.sql.slice(0, 220)}${q.sql.length > 220 ? '…' : ''}`);
    if (q.values.length) console.log('    values:', q.values.map(v => Array.isArray(v) ? `[${v.length}]${JSON.stringify(v)}` : v));
  });

  console.log('\n──── RESPONSE ────  status=' + statusCode);
  if (!payload) { console.error('NO PAYLOAD'); process.exit(1); }

  // Opt-in dump so the executive front end can be rendered against a real
  // payload: EXEC_REPORT_JSON=/tmp/report.json node scripts/test-executive-report.js
  if (process.env.EXEC_REPORT_JSON) {
    require('fs').writeFileSync(process.env.EXEC_REPORT_JSON, JSON.stringify(payload, null, 2));
    console.log('wrote payload to ' + process.env.EXEC_REPORT_JSON);
  }
  for (const d of (payload.divisions || [])) {
    console.log(`\n  ${d.name} (${d.key}) — ${(d.jobs || []).length} jobs${d.failed ? ', FAILED: ' + d.failed : ''}, left ${JSON.stringify(d.left)}`);
    for (const j of (d.jobs || [])) {
      console.log(`     · ${String(j['project-name']).padEnd(30)} ${String(j.status).padEnd(12)} contract=${j.contract} projected=${j.projected} days=${JSON.stringify(j.rows)}`);
    }
  }

  console.log('\n──── ASSERTIONS ────');
  let failed = 0;
  const check = (m, cond, detail) => {
    if (cond) console.log('  OK:   ' + m);
    else { console.error('  FAIL: ' + m + (detail !== undefined ? '  — ' + detail : '')); failed++; }
  };
  const pass = m => check(m, true);
  const fail = m => check(m, false);
  const near = (a, b) => Math.abs(a - b) < 0.005;

  // ── The payload: the job divisions, and nothing of the old sections ──
  check('200 with ok and the time it was built', statusCode === 200 && payload.ok === true
    && !Number.isNaN(Date.parse(payload.generatedAt)));
  check('the payload is the divisions alone — no snapshot, portfolio, quarry, dust, trucking, intercompany, payroll, safety or inventory',
    JSON.stringify(Object.keys(payload).sort()) === '["divisions","generatedAt","ok"]', JSON.stringify(Object.keys(payload)));
  const divs = payload.divisions || [];
  check('Turf, Paving, Kiewit Pinetree and Kiewit Mansio, in the report\'s order, named and coloured as the Divisions page does',
    JSON.stringify(divs.map(d => [d.key, d.name, d.color])) === JSON.stringify(handler.TIER_DIVISIONS.map(d => [d.key, d.name, d.color]))
      && JSON.stringify(divs.map(d => d.key)) === '["turf","paving","kiewit","mansio"]', JSON.stringify(divs.map(d => d.key)));
  // The names and colours are the Divisions page's own cards'.
  {
    const cat = require('fs').readFileSync(path.resolve(__dirname, '..', 'divisions.html'), 'utf8');
    const card = key => {
      const m = cat.match(new RegExp('\\n\\s*' + key + ':\\s*\\{[\\s\\S]{0,1200}?name:\\s*\'([^\']+)\'[\\s\\S]{0,1200}?color:\\s*\'([^\']+)\''));
      return m ? [m[1], m[2].toUpperCase()] : null;
    };
    const bad = handler.TIER_DIVISIONS.filter(d => d.key === 'kiewit' || d.key === 'mansio')
      .filter(d => JSON.stringify(card(d.key)) !== JSON.stringify([d.name, d.color.toUpperCase()]));
    check('…Kiewit Pinetree and Kiewit Mansio by the names and colours of their cards on the Divisions page',
      bad.length === 0, JSON.stringify(bad.map(d => [d.key, card(d.key)])));
  }
  const byKey = k => divs.find(d => d.key === k) || { jobs: [] };
  const job = (k, id) => byKey(k).jobs.find(j => j.id === id);

  // ── The jobs a division sends ──
  const turf = byKey('turf');
  check('Turf sends every job its page lists, in its order, less the one set to Hide from rollup — an old job number or none at all counts, as on the Home tab',
    JSON.stringify(turf.jobs.map(j => j.id)) === '["p1","p2","p3","p4","p5","p6","p7","p8","p10"]', JSON.stringify(turf.jobs.map(j => j.id)));
  check('…and says how many it left out: the hidden one, and nothing about job numbers',
    JSON.stringify(turf.left) === JSON.stringify({ hidden: 1 }), JSON.stringify(turf.left));
  check('a job is what the tiers read, and none of its notes, crew, client, PM, pins or wage flag',
    turf.jobs.every(j => JSON.stringify(Object.keys(j).filter(k => k !== 'invoices' && k !== 'invoiced'))
      === '["id","project-name","status","start-date","end-date","home-year","contract-years","bidItems","contract","projected","rows"]'),
    JSON.stringify(Object.keys(job('turf', 'p1') || {})));
  const p1 = job('turf', 'p1'), p2 = job('turf', 'p2');
  check('a contract is the Turf page\'s: the revised amount, else the contract amount, else the value',
    p1 && p1.contract === 479312.32 && p2 && p2.contract === 0);
  check('an invoice carries its date, its amount and the combined bill it is a share of — not its number or note',
    p1 && JSON.stringify(p1.invoices) === JSON.stringify([{ date: '2026-04-01', amount: '1000', combo: { id: 'c9' } }, { date: '2026-05-01', amount: '2500.50' }]),
    JSON.stringify(p1 && p1.invoices));
  check('a job keyed in before invoices were lines sends its Invoiced to Date',
    p2 && p2.invoiced === '5000' && !('invoices' in p2));
  const p7 = job('turf', 'p7');
  check('a bid line carries its quantity, unit cost, status and change orders\' quantities',
    p7 && JSON.stringify(p7.bidItems) === JSON.stringify([{ quantity: 100, unit_cost: 500, status: 'Active', change_orders: [{ qty_delta: 20 }] }]),
    JSON.stringify(p7 && p7.bidItems));
  check('an awarded job not started is projected at its bid, change orders in: (100 + 20) × $500',
    p7 && near(p7.projected, 60000), p7 && p7.projected);
  const p6 = job('turf', 'p6');
  check('a complete job is projected at what it cost', p6 && near(p6.projected, 150000), p6 && p6.projected);
  const p3 = job('turf', 'p3');
  check('a job\'s days come as [day, cost, entries, delivery], a delivery apart from the day\'s work',
    p3 && JSON.stringify(p3.rows) === JSON.stringify([['2026-02-02', 5000, 3, 0], ['2026-02-02', 1200, 1, 1]]), JSON.stringify(p3 && p3.rows));
  check('…and a job with no entries has none', p2 && Array.isArray(p2.rows) && p2.rows.length === 0);
  // Adams TWP LL: 02/a spent 5,000 of 70 of 100 → 7,142.86; 02/b, finished on
  // its Construction Schedule, settles at its 2,500 (not 2,500 / 30 × 50);
  // 03 spent 98,289.27 of its 26,641.89 bid on 1 of 1 → 98,289.27.
  check('a line its Construction Schedule finished settles at what it cost, as on the Turf page',
    p3 && near(p3.projected, 5000 / 70 * 100 + 2500 + 98289.27), p3 && p3.projected);

  const pv1 = job('paving', 'pv1');
  check('Paving sends its jobs, its contract its page\'s: the change orders on the original, not Turf\'s revised amount',
    pv1 && pv1.contract === 450000
    && JSON.stringify(byKey('paving').jobs.map(j => j.id)) === '["pv1","pv2"]');
  check('…projected from its lines\' burn: 30,000 of 600 of 1,000 and 12,000 of 200 of 500',
    pv1 && near(pv1.projected, 50000 + 30000), pv1 && pv1.projected);
  const kw1 = job('kiewit', 'kw1');
  check('Kiewit sends its jobs, contract and projection: 90,000 of 9 of 18',
    kw1 && kw1.contract === 310000 && near(kw1.projected, 180000) && JSON.stringify(kw1.rows) === '[["2026-04-01",90000,5,0]]',
    JSON.stringify(kw1));
  const mn1 = job('mansio', 'kw1');
  check('Kiewit Mansio sends its own job, under the same id as Pinetree\'s: 50,000 of 2 of 10, on its own contract',
    mn1 && mn1['project-name'] === 'Mansio Lots 1–10' && mn1.contract === 200000 && near(mn1.projected, 250000)
      && JSON.stringify(mn1.rows) === '[["2026-04-02",50000,3,0]]',
    JSON.stringify(mn1));
  check('…and each Kiewit division sends one job, its own',
    byKey('kiewit').jobs.length === 1 && byKey('mansio').jobs.length === 1
      && byKey('kiewit').jobs[0]['project-name'] === 'Pinetree Pads 12–18',
    JSON.stringify([byKey('kiewit').jobs.map(j => j['project-name']), byKey('mansio').jobs.map(j => j['project-name'])]));

  // ── What it reads ──
  // The company in the query, or in every key it reads.
  const ours = v => v === COMPANY || (typeof v === 'string' && v.startsWith(COMPANY + ':'))
    || (Array.isArray(v) && v.length > 0 && v.every(k => String(k).startsWith(COMPANY + ':')));
  const scoped = q => q.values.includes(COMPANY) || (q.values.length > 0 && ours(q.values[0]) && q.values[0] !== COMPANY);
  check('every query is the company\'s own', queries.length > 0 && queries.every(scoped),
    queries.filter(q => !scoped(q)).map(q => q.sql.slice(0, 80)).join(' | '));
  check('and it reads nothing but the jobs, their schedules and their daily entries', unexpected.length === 0, unexpected.join(' | '));
  const csKeys = queries.filter(q => q.sql.toLowerCase().startsWith('select key, value from app_data where key = any'))
    .flatMap(q => q.values[0]).filter(k => /conschedule/.test(k));
  check('a Construction Schedule is read for Turf and Kiewit jobs, never Paving',
    csKeys.some(k => k === `${COMPANY}:fct_conschedule_p3`) && csKeys.some(k => k === `${COMPANY}:fct_kiewit_conschedule_kw1`)
      && csKeys.some(k => k === `${COMPANY}:fct_mansio_conschedule_kw1`)
      && !csKeys.some(k => /paving/.test(k)), JSON.stringify(csKeys));
  check('and only for the jobs it sends: the old-numbered and unnumbered ones too, never the hidden one',
    !csKeys.some(k => /_p9$/.test(k)) && csKeys.includes(`${COMPANY}:fct_conschedule_p8`) && csKeys.includes(`${COMPANY}:fct_conschedule_p10`),
    JSON.stringify(csKeys));

  // ── A division that cannot be read ──
  queries.length = 0;
  FAIL_INDEX = 'fct_paving_projects_index';
  const broken = await call();
  FAIL_INDEX = null;
  const bp = (broken.payload.divisions || []).find(d => d.key === 'paving');
  check('a division that cannot be read is sent marked so, with no jobs', broken.statusCode === 200 && bp
    && bp.failed === 'the jobs could not be read just now' && Array.isArray(bp.jobs) && bp.jobs.length === 0);
  check('…and the others as read', (broken.payload.divisions || []).filter(d => d.key !== 'paving')
    .every(d => !d.failed && d.jobs.length > 0));

  // ── Without a database, the divisions with no jobs ──
  const url = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  queries.length = 0;
  const bare = await call();
  process.env.DATABASE_URL = url;
  check('with no database it sends the divisions with no jobs, and asks nothing',
    bare.statusCode === 200 && bare.payload.ok === true && queries.length === 0
      && JSON.stringify(bare.payload.divisions) === JSON.stringify(handler.TIER_DIVISIONS.map(d => ({ key: d.key, name: d.name, color: d.color, jobs: [] }))));

  // ── Who may ask ──
  ACCESS = false;
  const denied = await call();
  ACCESS = true;
  check('a user without the Executive Division is refused', denied.statusCode === 403);
  check('a POST is refused', (await call('POST')).statusCode === 405);

  // A job list that is there and empty is a job list: the division has no
  // job, every one deleted. The old single list, from before each job had a
  // blob of its own, is read only when there is no list at all, as the pages
  // read it (loadProjects). Read for an empty one, a deleted job's old copy
  // was in the executive report, Mathis's digests and the nightly snapshot,
  // while the page showed no job.
  {
    const OLD = [{ id: 'old1', 'project-name': 'Hempfield (2024 single-list copy)', status: 'In Progress' }];
    const store = new Map();
    const stub = (strings, ...values) => {
      const q = strings.join('?').toLowerCase().replace(/\s+/g, ' ').trim();
      if (q.startsWith('select value from app_data where key =')) {
        return Promise.resolve(store.has(values[0]) ? [{ value: store.get(values[0]) }] : []);
      }
      if (q.startsWith('select key, value from app_data where key = any')) {
        return Promise.resolve(values[0].filter(k => store.has(k)).map(k => ({ key: k, value: store.get(k) })));
      }
      return Promise.resolve([]);
    };
    for (const [div, read] of [['turf', handler.readTurfProjects], ['paving', handler.readPavingProjects], ['kiewit', handler.readKiewitProjects], ['mansio', handler.readMansioProjects]]) {
      const K = handler.PROJECT_KEYS[div];
      store.clear();
      store.set(`${COMPANY}:${K.legacy}`, OLD);
      store.set(`${COMPANY}:${K.index}`, { ids: [], _ts: 5000 });
      const empty = await read(stub, COMPANY), emptyFive = await read(stub, COMPANY, { limit: 5 });
      if (empty.length || emptyFive.length) {
        fail(`${div}: an empty job list read the old single list: ${JSON.stringify(empty.concat(emptyFive).map(p => p['project-name']))}`);
      } else pass(`${div}: an empty job list is no job — the old single list is not read for it`);
      store.delete(`${COMPANY}:${K.index}`);
      const none = await read(stub, COMPANY);
      if (none.length !== 1 || none[0].id !== 'old1') fail(`${div}: with no job list at all, the old single list was not read: ${JSON.stringify(none)}`);
      else pass(`${div}: with no job list at all, the old single list still is (a company from before per-job storage)`);
    }
  }

  if (failed) {
    console.error('\n❌ ' + failed + ' assertion(s) failed');
    process.exit(1);
  }
  console.log('\n✅ all assertions passed');
})().catch(err => { console.error('\nThrew:', err); process.exit(1); });
