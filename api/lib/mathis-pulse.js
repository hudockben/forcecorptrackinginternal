'use strict';
/**
 * The pulse's helpers (GET /api/ai/mathis-module?pulse=1), in a library so
 * the morning list (./mathis-briefing.js) reads through exactly the same
 * bounded engine calls, the same "would this login read it" test and the same
 * cache key, and a library never requires an endpoint. Moved unchanged from
 * api/ai/mathis-module.js, which imports them back: the pulse's answer and
 * its module.exports.pulse are what they were.
 *
 *   readable          would a query of these fields be allowed? (never named otherwise)
 *   pulseRunner       one engine call, bounded: { digest } | { refused } | { failed }
 *   groupedOverJobs   a grouped read over a list of jobs, all of it, or failed
 *   countByDay        a dated dataset's rows per day
 *   figure            a figure with its label and its one-form
 *   pulseKey          the company, the office's day and every input of the engine's reach
 */

const { payrollAccess } = require('./auth');
const data = require('./mathis-data');

const PULSE = {
  TTL_MS: 60 * 1000,
  MAX_CALLS: 40,
  CALL_MS: 8000,
  DEADLINE_MS: 20000,
  CACHE_MAX: 200,
  WINDOW_DAYS: 14,        // behind-bid pace, activity and the last entry look this far back
  GROUP_LIMIT: 200,       // the engine's grouped-row ceiling
  IN_VALUES: 50,          // the engine's ceiling on one `in` filter
};

// The job pages' Active Jobs ticker (TICKER_STATUSES on all four pages).
const ACTIVE_STATUSES = ['In Progress', 'Awarded'];

// An engine answer that refuses for access, as opposed to one that failed.
const REFUSED = /not available at this user's access level|Not at this user's access level|not available to this user|None of the divisions that filter names|no dataset called/i;
const TIMED_OUT = Symbol('timed out');

const lcv = v => String(v == null ? '' : v).trim().toLowerCase();
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * Does this login read every one of `fields` of a dataset — in division d,
 * or (d null) in at least one division it reaches? The engine's own reach
 * and field tests, so this answers exactly as a query would.
 */
function readable(authz, key, d, fields) {
  const ds = data.registry.get(key);
  if (!ds) return false;
  const reach = data.engine.reachOf(ds, authz);
  const where = d == null ? [...reach.keys()] : (reach.has(d) ? [d] : []);
  return where.some(x => fields.every(f => ds.fields[f] && data.engine.fieldOpen(ds, authz, x, reach.get(x), f)));
}

/** Did a division-scoped read actually cover division d (not left out)? */
function covered(digest, key, d) {
  const ds = data.registry.get(key);
  const label = ds && ds.divisionLabel ? ds.divisionLabel(d) : d;
  return Array.isArray(digest.divisions) && digest.divisions.includes(label)
    && !(digest.excludedDivisions || []).some(e => e && e.division === label);
}

/**
 * One engine call, bounded. → { digest } | { refused: true } | { failed: true }.
 * A digest with anything unreadable, or cut at its row ceiling, is a failed
 * read here: a part-count is not the count.
 */
function pulseRunner(c, deadline) {
  let calls = 0;
  const run = async input => {
    const left = deadline - Date.now();
    if (calls >= PULSE.MAX_CALLS || left <= 0) return { failed: true };
    calls++;
    let timer = null;
    try {
      const out = await Promise.race([
        Promise.resolve().then(() => data.runQuery(c, input)),
        new Promise(resolve => { timer = setTimeout(() => resolve(TIMED_OUT), Math.min(PULSE.CALL_MS, left)); }),
      ]);
      if (out === TIMED_OUT) {
        console.error(`[mathis-module] pulse read of ${input.dataset} timed out`);
        return { failed: true };
      }
      if (!out || out.error) return out && REFUSED.test(out.error) ? { refused: true } : { failed: true };
      const g = out.digest;
      if (!g || (Array.isArray(g.unreadable) && g.unreadable.length) || g.loadCapped) return { failed: true };
      return { digest: g };
    } catch (err) {
      console.error(`[mathis-module] pulse read of ${input.dataset} failed:`, err.message);
      return { failed: true };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  run.calls = () => calls;
  return run;
}

/**
 * A grouped read over a list of jobs, all of it: `job in` chunks of the
 * engine's ceiling, and a chunk whose groups run past the row ceiling split
 * in two until each fits. → { rows } | { refused } | { failed }.
 */
async function groupedOverJobs(run, base, jobs) {
  const rows = [];
  const one = async list => {
    const r = await run(Object.assign({}, base, { filters: base.filters.concat([{ field: 'job', op: 'in', value: list }]) }));
    if (!r.digest) return r;
    if (!r.digest.truncated) { rows.push(...r.digest.rows); return { ok: true }; }
    if (list.length < 2) return { failed: true };
    const mid = Math.ceil(list.length / 2);
    const a = await one(list.slice(0, mid));
    return a.ok ? one(list.slice(mid)) : a;
  };
  for (let i = 0; i < jobs.length; i += PULSE.IN_VALUES) {
    const r = await one(jobs.slice(i, i + PULSE.IN_VALUES));
    if (!r.ok) return r;
  }
  return { rows };
}

/** A dated dataset's rows counted per day over [from, to]. → { days: Map } | { refused } | { failed }. */
async function countByDay(run, key, from, to, filters) {
  const ds = data.registry.get(key);
  const f = ds.dateField;
  const r = await run({ dataset: key, filters: filters || [], date_from: from, date_to: to,
    group_by: [`${f}:day`], metrics: [{ fn: 'count' }], limit: PULSE.GROUP_LIMIT });
  if (!r.digest) return r;
  if (r.digest.truncated) return { failed: true };
  const days = new Map();
  for (const row of r.digest.rows) {
    const day = row[`${f}_day`];
    if (day) days.set(day, (days.get(day) || 0) + (Number(row.count) || 0));
  }
  return { days };
}
const sumDays = (days, a, b) => { let n = 0; for (const [k, v] of days) if (k >= a && k <= b) n += v; return n; };
const countDays = (days, a, b) => { let n = 0; for (const [k, v] of days) if (k >= a && k <= b && v > 0) n++; return n; };
const lastDay = (days, to) => { let m = null; for (const [k, v] of days) if (v > 0 && k <= to && (!m || k > m)) m = k; return m; };

const LABEL = {
  overBudget:     ['Jobs trending over budget', 'over budget'],
  costVsBudget:   ['Cost to date vs bid budget', 'of budget'],
  behindBid:      ['Jobs behind bid production', 'behind bid'],
  dailiesMissing: ['Dailies missing today', 'dailies missing'],
  activeJobs:     ['Active jobs', 'active jobs'],
  posAwaiting:    ['POs awaiting delivery', 'POs awaiting'],
};
// A count of one reads singular on the map's figure line and in its
// description: "1 PO awaiting", not "1 POs awaiting". Every count word of
// LABEL and of the department figures below has its one-form here; a figure
// that is not a count (a percent) or reads the same either way has none.
// With "of" (1/4 dailies missing) the words follow the whole.
const ONE = {
  'Jobs trending over budget':   'Job trending over budget',
  'Jobs behind bid production':  'Job behind bid production',
  'Dailies missing today':       'Daily missing today',
  'dailies missing':             'daily missing',
  'Active jobs':                 'Active job',
  'active jobs':                 'active job',
  'POs awaiting delivery':       'PO awaiting delivery',
  'POs awaiting':                'PO awaiting',
  'Loads sold this week':        'Load sold this week',
  'loads this week':             'load this week',
  'Production days this week':   'Production day this week',
  'production days':             'production day',
  'Billing entries this month':  'Billing entry this month',
  'billing entries':             'billing entry',
  'Hauls this week':             'Haul this week',
  'hauls this week':             'haul this week',
  'Trucks on jobs today':        'Truck on jobs today',
  'trucks on jobs':              'truck on jobs',
  'Deliveries this week':        'Delivery this week',
  'deliveries':                  'delivery',
  'Timesheet entries this week': 'Timesheet entry this week',
  'timesheet entries':           'timesheet entry',
  'Bookings this week':          'Booking this week',
  'bookings this week':          'booking this week',
  'Schedule tasks past their end date': 'Schedule task past its end date',
  'tasks past due':              'task past due',
  'Fill-ups this week':          'Fill-up this week',
  'fill-ups':                    'fill-up',
};
const countWords = (words, value, of) => (Number(of != null ? of : value) === 1 && ONE[words]) || words;
const figure = (key, value, extra) => Object.assign({ key, label: countWords(LABEL[key][0], value, extra && extra.of),
  short: countWords(LABEL[key][1], value, extra && extra.of), value }, extra || {});

/**
 * The cache key: the company, the office's day, and every input the engine's
 * reach is worked out from — never the user alone, so two logins share an
 * answer only when they would read exactly the same figures.
 */
function pulseKey(authz, today) {
  const dr = authz.divisionRoles && typeof authz.divisionRoles === 'object'
    ? Object.keys(authz.divisionRoles).sort().map(k => [k, String(authz.divisionRoles[k])])
    : null;
  const pay = payrollAccess(authz);
  return JSON.stringify([
    String(authz.companyCode), today, String(authz.role || ''), Boolean(authz.isPlatformAdmin), dr,
    (Array.isArray(authz.allowedDivisions) ? authz.allowedDivisions.map(String) : []).sort(),
    [pay.canCode, pay.canApprove, pay.isCoder],
  ]);
}

module.exports = {
  PULSE,
  ACTIVE_STATUSES,
  REFUSED,
  TIMED_OUT,
  lcv,
  plural,
  addDays,
  readable,
  covered,
  pulseRunner,
  groupedOverJobs,
  countByDay,
  sumDays,
  countDays,
  lastDay,
  LABEL,
  ONE,
  countWords,
  figure,
  pulseKey,
};
