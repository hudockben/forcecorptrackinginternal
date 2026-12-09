'use strict';

/**
 * A job's projected final cost, as the server works it out for the Executive
 * Report's tiers (buildFinancials' `projected`), against the figure the
 * job's own Home tab shows (projectedCostForProject on the page) — at the
 * hours where the two clocks differ.
 *
 * A bid line's start and target are days on the office's calendar. The page
 * reads each as midnight where it is open: Eastern time, in the office. The
 * server runs on UTC (Vercel). It used to read them as UTC midnight, so from
 * 7 or 8 pm the evening before a line started, the line was already hours
 * under way on the server, and the spend booked to it so far was projected
 * over the whole line: a $5,000 delivery against a $10,000 line read as a
 * $1,200,000 projected cost, and the job's projected profit with it.
 *
 * Each figure is worked out in a process of its own, on that side's clock:
 * the server's with TZ=UTC, as on Vercel, and the page's with
 * TZ=America/New_York, as in the office. The same instant is frozen on both.
 *
 * Run: node scripts/test-executive-projection-tz.js
 */

const fs   = require('fs');
const path = require('path');
const vm   = require('vm');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

// One In Progress job: one bid line, 10 units at $1,000, and $5,000 already
// booked to it (a material delivery ahead of the crew).
const JOB = {
  id: 'j1', status: 'In Progress',
  bidItems: [{ id: 'b1', cost_code: '100', sub_code: 'A', quantity: '10', unit_cost: '1000', start_date: '', target_date: '' }],
};
const ROWS = [{
  id: 'r1', _projectId: 'j1', date: '2026-12-08', field_type: 'Material', cost_code: '100', sub_code: 'A',
  rate: '0', labor_hours: '0', equip_unit_cost: '0', equip_hours: '0', units_purchased: '0', unit_cost: '0',
  material_cost: '5000', quantity: '0',
}];

// The instants, and the line's dates at each.
const CASES = [
  { label: 'the evening before the line starts (8 pm Eastern)', now: '2026-12-10T01:00:00Z', start: '2026-12-10', target: '2026-12-20' },
  { label: 'a minute before midnight Eastern, the night before', now: '2026-12-10T04:59:00Z', start: '2026-12-10', target: '2026-12-20' },
  { label: 'noon Eastern, a day and a half in', now: '2026-12-11T17:00:00Z', start: '2026-12-10', target: '2026-12-20' },
  { label: 'across the spring clock change (EST start, EDT now)', now: '2026-03-10T16:00:00Z', start: '2026-03-05', target: '2026-03-15' },
  { label: 'in summer (EDT), late evening', now: '2026-07-15T03:30:00Z', start: '2026-07-10', target: '2026-07-30' },
  { label: 'the evening before, in summer (EDT)', now: '2026-07-10T02:00:00Z', start: '2026-07-10', target: '2026-07-30' },
];

function freezeClock(iso) {
  const NOW = Date.parse(iso);
  const RealDate = Date;
  class FrozenDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(NOW); }
    static now() { return NOW; }
  }
  global.Date = FrozenDate;
  return FrozenDate;
}

const withDates = c => ({ ...JOB, bidItems: JOB.bidItems.map(b => ({ ...b, start_date: c.start, target_date: c.target })) });

// ── One side, in a process of its own ──────────────────────────────────────
async function serverSide() {
  const out = [];
  for (const c of CASES) {
    freezeClock(c.now);
    delete require.cache[require.resolve(path.join(ROOT, 'api/executive/report.js'))];
    const report = require(path.join(ROOT, 'api/executive/report.js'));
    // buildFinancials' one query, answered as Postgres groups the rows.
    const sql = async () => [{ project_id: 'j1', cost_code: '100', sub_code: 'A', actual: 5000, range_actual: 0,
      range_rows: 0, rqty: 0, equip_actual: 0 }];
    const fin = await report.buildFinancials(sql, 'CO', 'turf', [withDates(c)], null, { csComplete: new Map() });
    out.push(fin.perProject.get('j1').projected);
  }
  return out;
}

function pageSide(file) {
  const { requireFn } = require(path.join(ROOT, 'scripts/lib/fn-source.js'));
  const SRC = fs.readFileSync(path.join(ROOT, file), 'utf8');
  return CASES.map(c => {
    const FrozenDate = freezeClock(c.now);
    const ctx = vm.createContext({ Date: FrozenDate, console });
    vm.runInContext([
      'const HAUL_FIELD_TYPE_RE = /^haul/i; let pvPreview = { active: false, rate: 0 }; const _bidCsComplete = {};',
      ...['calcDaily', 'dailyRowCost', '_codeKey', '_bidLineMatcher', 'actualForBidItem', 'runningQtyForBidItem',
          'bidItemComplete', 'offBidForProject', 'projIsDone', 'projForBidItem', 'projectedCostForProject', '_bidCsKey']
        .map(n => requireFn(SRC, n)),
      'let __p; function getProj(id) { return __p; } function getAllDailyRows() { return []; }',
      'this.run = p => { __p = p; return projectedCostForProject(p); };',
    ].join('\n'), ctx);
    return ctx.run({ ...withDates(c), dailyRows: ROWS });
  });
}

const side = process.argv[2];
if (side === '--server') {
  serverSide().then(v => process.stdout.write(JSON.stringify(v))).catch(e => { console.error(e); process.exit(1); });
} else if (side === '--page') {
  process.stdout.write(JSON.stringify(pageSide(process.argv[3])));
} else {
  // ── The comparison ───────────────────────────────────────────────────────
  let passed = 0, failed = 0;
  const check = (label, ok, detail) => {
    if (ok) passed++; else failed++;
    console.log(`  ${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `  — ${detail}`}`);
  };
  const run = (args, tz) => JSON.parse(execFileSync(process.execPath, [__filename, ...args], {
    env: { ...process.env, TZ: tz }, encoding: 'utf8',
  }));

  const server = run(['--server'], 'UTC');
  const page   = run(['--page', 'tracker.html'], 'America/New_York');
  console.log('\n[the server projects a job as its Home tab does, at every hour]');
  CASES.forEach((c, i) => check(`${c.label}: $${server[i].toFixed(2)}`,
    Math.abs(server[i] - page[i]) < 0.005, `the Turf Home tab shows $${page[i].toFixed(2)}`));

  // The server's figure is its own, whatever clock the machine it runs on keeps.
  const elsewhere = run(['--server'], 'Asia/Tokyo');
  check('the server\'s figure does not move with the machine\'s clock',
    JSON.stringify(elsewhere) === JSON.stringify(server), JSON.stringify({ UTC: server, Tokyo: elsewhere }));

  // Paving and Kiewit project a line the same way, word for word.
  const { requireFn } = require(path.join(ROOT, 'scripts/lib/fn-source.js'));
  const turfProj = requireFn(fs.readFileSync(path.join(ROOT, 'tracker.html'), 'utf8'), 'projForBidItem');
  for (const f of ['paving.html', 'kiewit-pinetree.html']) {
    check(`${f} projects a bid line as tracker.html does`,
      requireFn(fs.readFileSync(path.join(ROOT, f), 'utf8'), 'projForBidItem') === turfProj);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
