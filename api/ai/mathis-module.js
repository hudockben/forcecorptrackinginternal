'use strict';
/**
 * /api/ai/mathis-module — what the Mathis page needs besides the questions.
 *
 *   GET                 the caller's own Mathis-page conversations, newest first;
 *                       each says whether the caller pinned it, and every
 *                       pinned one is listed even when older than the newest 60
 *   GET    ?windows=1[&before=]
 *                       the same list with the small window's chats in it too
 *                       (part 2; the current page asks for it, an older one
 *                       does not), each window chat with its division where
 *                       the login still holds it; `before` (the list's own
 *                       `older`) is the next 60 older ones, "Show older"
 *   GET    ?search=words
 *                       the caller's own chats whose words match: up to 20,
 *                       newest first, each with its title, date, division and
 *                       a short snippet; a held answer is never matched
 *   POST   { action: 'rename', id, title }
 *                       name one of the caller's own chats (80 characters, no
 *                       figures: ../lib/mathis-title.js renameTitle); off on
 *                       a preview deploy
 *   GET    ?id=N        one of them: the words of each turn (an answer that
 *                       used something the caller can no longer open reads
 *                       share.WITHHELD_TEXT, with withheld: true), each with
 *                       its message id and turnNo
 *   DELETE ?id=N        forget one of them
 *   POST   { action: 'pin' | 'unpin', id }
 *                       pin or unpin one of them for the caller (idempotent;
 *                       at most PIN_LIMIT pinned), a window chat of theirs
 *                       too, or one shared with them
 *
 * Sharing one of them with people in the company (../lib/mathis-share.js
 * explains who sees what; every call below answers the one NOT_AVAILABLE
 * 404 for anything the caller may not open or change):
 *   POST   { action: 'share' | 'update' | 'advance' | 'unshare', id, ... }
 *                       the owner's: share it, change who can read it,
 *                       Share the rest, stop sharing it
 *   POST   { action: 'hide' | 'seen', id[, endId] }
 *                       the reader's: remove it from their list, mark it read
 *   GET    ?shared=N    one conversation shared with the caller, as they may
 *                       see it now
 *   GET    ?shared=count
 *                       how many shared with them by name are New
 *   GET    ?people=1&q= names in the company, for the share form
 *   GET    ?shareTargets=1
 *                       where the caller may share (as the library files)
 *   GET                 also lists the conversations shared with the caller
 *                       (sharedWithMe, sharedUnseen) and, on the caller's
 *                       own shared ones, who can read them (share)
 *   GET    ?catalog=1   what this login can ask about, and at which level
 *                       (per division, and per dataset as bestTier)
 *   GET    ?pulse=1     a few live figures per division this login holds, at
 *                       its own level there, for the page's site plan — every
 *                       one read through the data engine as this login
 *   GET    ?briefing=1[&division=]
 *                       "This morning": what is waiting for this login, at its
 *                       own level (../lib/mathis-briefing.js), as { briefing }
 *
 * The questions themselves still go to /api/ai/mathis with division 'all'.
 *
 * Titles (part 2): the owner's own list shows a chat's stored title (made
 * from its first question, or given with Rename), else its first question.
 * Anything shared (the shared view, "Shared with me") never reads the
 * stored title: a chat is named there by the first question that reader may
 * see, so a title describing a later turn never reaches them.
 *
 * Every conversation read here is the caller's own. A thread id from the
 * browser is a claim, checked against (company_code, user_id) in the same
 * statement that reads it — there is no path that reads a thread first and
 * checks whose it is afterwards, so there is no window in which somebody
 * else's words are in memory on this request.
 *
 * Only the words are kept and returned. Tables are never stored: a figure
 * from last Tuesday shown as today's would be a wrong figure. The page says
 * so beside an opened conversation.
 *
 * The catalogue is the same one the model is given (mathis-data catalogFor),
 * so what the page says Mathis can read and what Mathis can actually read
 * cannot drift apart. Levels are re-read from the account on this request,
 * like every other Mathis path: a token is 30 days old at worst.
 *
 * The pulse is held to the same engine, for the same reason: every figure is
 * a query_data read made with this login's authz, so a level can never see
 * more on the map than it could ask Mathis for. A figure this level cannot
 * read is left out (it is not this login's figure); one that could not be
 * read is named in `unreadable`, never shown as 0.
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth, payrollAccess } = require('../lib/auth');
const mathis = require('../lib/mathis-context');
const tools_ = require('../lib/mathis-tools');
// An answer as plain words, for a page that draws no markdown (part 1b).
const md_    = require('../lib/mathis-md');
const data   = require('../lib/mathis-data');
// The turn ledger read back: an answer that drew on something the owner has
// since lost is held back from them (sharing, PR 3).
const share  = require('../lib/mathis-share');
// The pulse's helpers (moved, unchanged) and the morning list built on them.
const pulseLib = require('../lib/mathis-pulse');
const briefing = require('../lib/mathis-briefing');
// Chat titles: Rename's check (part 2).
const title_ = require('../lib/mathis-title');

const LIST_LIMIT     = 60;    // conversations in the sidebar
const MESSAGE_LIMIT  = 200;   // turns replayed when one is opened
const TITLE_CHARS    = 90;
const PIN_LIMIT      = 20;    // conversations one person may pin
const SEARCH_HITS    = 20;    // chats a search answers with
const SEARCH_READ    = 400;   // matching messages looked at, newest chats first
const SEARCH_CHARS   = 200;   // the longest search accepted
const SNIPPET_CHARS  = 160;
const RENAME_OFF     = 'Renaming is off on this test copy.';

// The one answer for a conversation the caller cannot open, from every call
// that names one by id apart from the two older owner calls (GET ?id and
// DELETE ?id keep "Conversation not found."). Byte-identical whether the id
// does not exist, is somebody else's, is another company's, belongs to a
// division panel rather than this page, or was forgotten: nothing in the
// answer tells those apart.
const NOT_AVAILABLE  = 'This conversation isn\'t available.';
const PIN_FULL       = `You can pin up to ${PIN_LIMIT} conversations. Unpin one first.`;

// What a level gives, in words, for a division with no job page (and the
// fallback for one). A job division's words are built from the tabs its page
// opens to the level (jobMeans): since the owner's "match the pages"
// (2026-12-16) level 1 and 2 there get no job money, which "job figures"
// said they did, and sales sees purchase-order values, which "no dollar
// figures" said it did not.
const TIER_WORDS = {
  sales: 'job names and details — no contract values, job cost or profit',
  basic: 'the division\'s figures and production — no pay rates or labor cost',
  full:  'everything, including job cost and profit, pay rates and labor cost',
};
const BEST_TIERS = Object.keys(TIER_WORDS);

const listWords = a => (a.length < 2 ? (a[0] || '') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);

/**
 * What one level gives in a job division, from the tabs that division's page
 * opens to it (mathis-context.js JOB_PAGE_TABS), so the panel says what the
 * data engine will actually read. Never names another division.
 */
function jobMeans(authz, d, tier) {
  const open = mathis.jobTabsFor(authz, d);
  if (tier === 'full' || !open) return TIER_WORDS[tier];
  const has = t => open.has(t);
  if (tier === 'sales') {
    const parts = ['job names and details'];
    if (has('crm')) parts.push('the CRM');
    if (has('schedule') || has('construction')) parts.push('the schedule');
    if (has('po')) parts.push('purchase orders');
    if (has('trucking')) parts.push('trucking');
    if (has('docs')) parts.push('documents');
    return `${listWords(parts)} — no contract values, job cost or profit`;
  }
  const parts = ['job details, contract values and invoices'];
  // The Schedule tab, open to level 1 too since the job pages changed, and
  // the Job Summary Report on the Project Dashboard: the bid lines' dates
  // and status, and the Construction Schedule's tasks where the division
  // keeps one (a line's Plan / Day is the Bid Items view's).
  if (has('schedule') || has('info')) parts.push('the schedule');
  if (has('po')) parts.push('purchase orders');
  if (has('procurement')) parts.push('Procurement');
  if (has('trucking')) parts.push('trucking');
  if (has('docs')) parts.push('documents');
  if (has('mob-entry')) parts.push('production (daily-entry quantities and hours)');
  if (has('equip')) parts.push('equipment hours');
  return `${listWords(parts)} — no projected cost or profit, bid budgets, unit costs, daily-entry costs or pay rates`;
}

/**
 * The Executive division's words. Its level opens the roll-up and the
 * company-wide equipment view over the divisions this login holds; per-person
 * pay comes only from divisions it holds at level 3 or admin (laborTierIn),
 * so pay is promised only where the labor dataset will give it.
 */
function execMeans(authz, tier) {
  if (tier !== 'full') return TIER_WORDS[tier];
  const labor = data.registry.get('labor');
  const pay = !!labor && labor.divisions.some(d => labor.tierIn(authz, d));
  return pay
    ? 'everything, including job cost and profit; pay rates and labor cost where you also hold level 3 or admin in the division'
    : 'the roll-up and equipment, job cost and profit included — no pay rates or labor cost, which need level 3 or admin in the division';
}

/** Whether the asking page draws an answer's markdown (part 1b: md=1). */
function drawsMarkdown(req) {
  return Boolean(req.query && req.query.md === '1');
}

function threadIdFrom(req) {
  const raw = req.query && req.query.id;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** One line for the sidebar, from the first question asked. */
function titleOf(first) {
  const s = String(first || '').replace(/\s+/g, ' ').trim();
  if (!s) return 'New conversation';
  return s.length > TITLE_CHARS ? s.slice(0, TITLE_CHARS - 1) + '…' : s;
}

// ── Pins ─────────────────────────────────────────────────────────────────────
// A pin is one person's mark on one conversation (mathis_thread_marks): it
// changes nothing for anybody else, and no read ever deletes it. A pin on a
// conversation the caller cannot open right now is kept, but neither listed
// nor counted against the limit; it goes only by unpin, or with the
// conversation or the person (ON DELETE CASCADE).
//
// Which conversations a caller can open, for a pin: their own (company and
// user; since part 2 the page lists their window chats too, so those pin
// like the rest), or one shared with them
// whose share they are in the audience of, of which they can see a question
// and answer now (sharedWith, and share.openableShared before the statement),
// and that they have not removed from their list. The count against
// PIN_LIMIT leaves out shared ones they cannot open now or removed from
// their list (share.pinsNotCounted, read before the statement: one pinned
// meanwhile from another tab is counted). On a preview the shared half is
// off: own conversations only.

const MARK_ACTIONS = new Set(['pin', 'unpin', 'hide', 'seen', 'rename']);
const SHARE_ACTIONS = new Set(share.SHARE_ACTIONS);

/**
 * A conversation shared with the caller, as SQL over a mathis_threads alias:
 * from the Mathis page, its share row there, the caller in its audience.
 * FALSE when `on` is false.
 */
function sharedWith(authz, alias, on) {
  const { F } = share._share;
  if (!on) return F`FALSE`;
  return F`(${alias}.division = 'all' AND EXISTS (
      SELECT 1 FROM mathis_thread_shares sh
      WHERE sh.thread_id = ${alias}.id AND sh.company_code = ${alias}.company_code AND sh.owner_id = ${alias}.user_id
        AND ${share.audienceSql(authz)}))`;
}

/** A body's JSON object; {} for none; null for anything that is not one. */
function bodyOf(req) {
  let b = req.body;
  if (b == null || b === '') return {};
  if (Buffer.isBuffer(b)) b = b.toString('utf8');
  if (typeof b === 'string') {
    try { b = JSON.parse(b); } catch { return null; }
  }
  return b && typeof b === 'object' && !Array.isArray(b) ? b : null;
}

/** A thread id from a body: a whole number above 0, or its digits as a string. */
function bodyIdFrom(raw) {
  if (typeof raw === 'string' && !/^\d{1,15}$/.test(raw)) return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Pin one of the caller's conversations. → 'pinned' (also when it already
 * was), 'gone' (not one the caller can open) or 'full' (PIN_LIMIT others
 * pinned already).
 *
 * The count, the check and the write are one statement, run behind a lock on
 * this person's pins in a READ COMMITTED transaction, so the count is read
 * after the lock is held: two tabs pinning at once with PIN_LIMIT - 1 pinned
 * cannot both get in (the library's open-upload limit works the same way,
 * insertUnderLimit in api/lib/mathis-library.js). Pinning one already pinned
 * keeps its first pinned_at and does not count itself.
 */
async function pinThread(sql, authz, id, shared = false) {
  const c = authz.companyCode, u = authz.userId;
  const { F, runF } = share._share;
  const skip = share.sharingHere() ? await share.pinsNotCounted(sql, authz) : [];
  const [, rows] = await sql.transaction([
    sql`SELECT pg_advisory_xact_lock(hashtext(${`mathis-pins:${c}:${u}`})) IS NULL AS n`,
    runF(sql, F`
      WITH t AS (
        SELECT id FROM mathis_threads
        WHERE id = ${id} AND ((company_code = ${c} AND user_id = ${u})
                              OR (${sharedWith(authz, F`mathis_threads`, shared)} AND NOT EXISTS (
                                    SELECT 1 FROM mathis_thread_marks h
                                    WHERE h.thread_id = mathis_threads.id AND h.user_id = ${u} AND h.company_code = ${c}
                                      AND h.hidden_at IS NOT NULL)))
      ), n AS (
        SELECT COUNT(*)::int AS pins
        FROM mathis_thread_marks k
        JOIN mathis_threads o ON o.id = k.thread_id
        WHERE k.company_code = ${c} AND k.user_id = ${u} AND k.pinned_at IS NOT NULL
          AND k.thread_id <> ${id}
          AND ((o.company_code = ${c} AND o.user_id = ${u})
               OR (${sharedWith(authz, F`o`, share.sharingHere())} AND k.hidden_at IS NULL
                   AND NOT (k.thread_id = ANY(${skip}::bigint[]))))
      ), put AS (
        INSERT INTO mathis_thread_marks (user_id, thread_id, company_code, pinned_at)
        SELECT ${u}::int, t.id, ${c}::text, NOW() FROM t, n WHERE n.pins < ${PIN_LIMIT}::int
        ON CONFLICT (user_id, thread_id)
          DO UPDATE SET pinned_at = COALESCE(mathis_thread_marks.pinned_at, EXCLUDED.pinned_at)
        RETURNING thread_id
      )
      SELECT (SELECT COUNT(*) FROM t)::int AS found, (SELECT COUNT(*) FROM put)::int AS pinned
    `),
  ], { isolationLevel: 'ReadCommitted' });
  const r = (rows && rows[0]) || {};
  if (!Number(r.found)) return 'gone';
  return Number(r.pinned) ? 'pinned' : 'full';
}

/**
 * Unpin one of the caller's conversations. → 'unpinned' (also when it was
 * not pinned) or 'gone'. Only pinned_at is cleared: the mark row stays for
 * whatever else it will hold for this person.
 */
async function unpinThread(sql, authz, id, shared = false) {
  const c = authz.companyCode, u = authz.userId;
  const { F, runF } = share._share;
  const rows = await runF(sql, F`
    WITH t AS (
      SELECT id FROM mathis_threads
      WHERE id = ${id} AND ((company_code = ${c} AND user_id = ${u})
                            OR ${sharedWith(authz, F`mathis_threads`, shared)})
    ), off AS (
      UPDATE mathis_thread_marks k SET pinned_at = NULL
      FROM t
      WHERE k.thread_id = t.id AND k.user_id = ${u} AND k.company_code = ${c} AND k.pinned_at IS NOT NULL
      RETURNING k.thread_id
    )
    SELECT (SELECT COUNT(*) FROM t)::int AS found, (SELECT COUNT(*) FROM off)::int AS unpinned
  `);
  return Number(((rows && rows[0]) || {}).found) ? 'unpinned' : 'gone';
}

// A short name for the site plan's labels (the map has its own table too,
// for a catalogue from before this field).
const SHORT = {
  turf: 'Turf', paving: 'Paving', kiewit: 'Pinetree', mansio: 'Mansio', quarry: 'Quarry',
  dust: 'Dust', trucking: 'Trucking', intercompany: 'Intercompany', payroll: 'Payroll',
  scheduler: 'Scheduler', executive: 'Executive', fuel_admin: 'Fuel', purchase_orders: 'POs',
};

/**
 * Per-division level, for the page's "what I can read" panel. Only divisions
 * this caller holds are named; one they do not hold is never mentioned.
 *
 * `narrows` says whether choosing the division on the site plan narrows a
 * question at all for this login: true only where a dataset it reads in that
 * division can be filtered to it (mathis-tools narrows — the same test the
 * question endpoint applies to a focus, so the two cannot disagree).
 */
function levelsFor(authz, scope) {
  const out = [];
  for (const d of tools_.reachableDivisions(scope)) {
    const tier = data.engine.tierIn(authz, d);
    out.push({
      division: d,
      name: tools_.HUMAN[d] || d,
      ...(SHORT[d] ? { short: SHORT[d] } : {}),
      narrows: tools_.narrows(authz, d),
      // The engine's tier, as before: a cached page ranks starting questions
      // by it, and a level 1 or 2 job division is still 'basic' there — the
      // per-dataset bestTier is what keeps a money question off its list.
      level: tier,
      means: !tier ? null : mathis.isJobPage(d) ? jobMeans(authz, d, tier)
        : d === 'executive' ? execMeans(authz, tier) : TIER_WORDS[tier],
    });
  }
  return out;
}

/* ── The pulse: figures for the site plan (GET ?pulse=1) ───────────────────
 *
 * A few figures per division this login holds, each read through the data
 * engine (data.runQuery) with THIS login's authz — the very path a question
 * takes — so the map can never show more than Mathis would answer.
 *
 *   job divisions  full:  jobs trending over budget (projected final cost over
 *                         bid budget, as the pages' Active Jobs ticker reads
 *                         it), cost to date vs bid budget %, jobs behind bid
 *                         production, jobs in progress with no daily today
 *                  basic: behind bid, dailies missing, active jobs — counts
 *                         only, none of them built from job money
 *                  sales: active jobs, and POs awaiting delivery where the
 *                         login reads purchase orders there
 *   departments    a count or two of their own records (this week's, with
 *                  last week's to the same weekday as `prev`), counted with
 *                  NO division filter where the dataset has none: in the job
 *                  datasets `division` is the job's, so "division eq
 *                  payroll" would count nothing.
 *   executive      its level only.
 *
 * Rules, in the order they bite:
 *   - a figure is attempted only where the engine says this login reads every
 *     field it touches there (readable, from reachOf and fieldOpen); one it
 *     cannot read is left out — not 0, and never named;
 *   - a read that fails, times out, is cut at its row ceiling or comes back
 *     with any part unreadable puts the figure's label in `unreadable`;
 *   - every figure failing is a 503, never a map of empty divisions;
 *   - at most PULSE.MAX_CALLS engine calls per answer, all in parallel, each
 *     held to PULSE.CALL_MS and the whole to PULSE.DEADLINE_MS (the
 *     function has 30 s): a call past either is a failed read;
 *   - the answer is kept PULSE.TTL_MS, keyed by the company and EVERYTHING
 *     the engine's reach is worked out from (role, divisionRoles,
 *     allowedDivisions, isPlatformAdmin, the payroll grant) and the office's
 *     day — two logins share one only when they would read exactly the same.
 */

// The pulse's limits and helpers live in ../lib/mathis-pulse.js (moved
// unchanged, so the morning list reads through exactly the same ones):
// PULSE, the bounded runner, readable, the grouped and per-day reads, the
// figure labels and the cache key.
const {
  PULSE, ACTIVE_STATUSES, lcv, plural, addDays, readable, covered, pulseRunner, groupedOverJobs,
  countByDay, sumDays, countDays, lastDay, LABEL, ONE, countWords, figure, pulseKey,
} = pulseLib;

// The day the pulse counts by. Tests replace now; nothing else should.
const pulseClock = { now: () => Date.now() };

const IN_PROGRESS = 'in progress';

/** One division's answer, and what became of each figure it tried. */
function pulseEntry(d, level) {
  const e = { division: d, level, figures: [], unreadable: [], attention: [] };
  e.tally = { ok: 0, failed: 0 };
  e.add = f => { e.figures.push(f); e.tally.ok++; };
  e.fail = label => { if (!e.unreadable.includes(label)) e.unreadable.push(label); e.tally.failed++; };
  e.warn = s => { if (e.attention.length < 3) e.attention.push(s); };
  return e;
}

const JOB_FIGURES = {
  full:  ['overBudget', 'costVsBudget', 'behindBid', 'dailiesMissing'],
  basic: ['behindBid', 'dailiesMissing', 'activeJobs'],
  sales: ['activeJobs', 'posAwaiting'],
};

/** A job division's figures at this login's level there. */
async function jobPulse(run, authz, d, level, days) {
  const e = pulseEntry(d, level);
  const name = tools_.HUMAN[d] || d;
  const div = { field: 'division', op: 'eq', value: d };
  const can = {
    jobs:  readable(authz, 'jobs', d, ['division', 'status', 'job', 'job_number']),
    money: readable(authz, 'jobs', d, ['division', 'status', 'job', 'job_number', 'projected_final_cost', 'bid_budget', 'cost_to_date']),
    daily: readable(authz, 'daily_entries', d, ['division', 'date', 'job', 'job_number', 'cost_code', 'sub_code', 'quantity']),
    plan:  readable(authz, 'bid_lines', d, ['division', 'job', 'cost_code', 'sub_code', 'planned_rate', 'complete']),
    pos:   readable(authz, 'purchase_orders', d, ['division', 'status', 'deliveries']),
  };
  const opens = {
    overBudget: can.money, costVsBudget: can.money,
    behindBid: can.daily && can.plan, dailiesMissing: can.jobs && can.daily,
    activeJobs: can.jobs, posAwaiting: can.pos,
  };
  // A figure this login cannot read is not attempted and not named.
  const want = (JOB_FIGURES[level] || []).filter(k => opens[k]);
  const wants = k => want.includes(k);
  const money = wants('overBudget') || wants('costVsBudget');

  const jobsP = (wants('overBudget') || wants('costVsBudget') || wants('dailiesMissing') || wants('activeJobs'))
    ? run({ dataset: 'jobs', filters: [div, { field: 'status', op: 'in', value: ACTIVE_STATUSES }],
      group_by: ['job_number', 'job', 'status'],
      metrics: [{ fn: 'count' }].concat(money ? [
        { fn: 'sum', field: 'projected_final_cost' }, { fn: 'sum', field: 'bid_budget' }, { fn: 'sum', field: 'cost_to_date' },
      ] : []),
      limit: PULSE.GROUP_LIMIT })
    : null;
  // The last fortnight's daily entries by job: who booked today, the newest
  // entry, how busy the division is, and which jobs to look at for pace.
  const dailyP = level !== 'sales' && can.daily
    ? run({ dataset: 'daily_entries', filters: [div], date_from: days.from, date_to: days.today,
      group_by: ['job_number', 'job'], metrics: [{ fn: 'count' }, { fn: 'max', field: 'date' }],
      sort: { by: 'max_date', dir: 'desc' }, limit: PULSE.GROUP_LIMIT })
    : null;
  const postP = wants('posAwaiting')
    ? run({ dataset: 'purchase_orders', filters: [div, { field: 'status', op: 'ne', value: 'closed' }, { field: 'deliveries', op: 'eq', value: 0 }],
      metrics: [{ fn: 'count' }] })
    : null;

  const [J, D, P] = await Promise.all([jobsP, dailyP, postP]);
  const jOk = J && J.digest && covered(J.digest, 'jobs', d) ? J.digest : null;
  const dOk = D && D.digest && covered(D.digest, 'daily_entries', d) ? D.digest : null;
  const jFailed = J && !jOk && !J.refused;
  const dFailed = D && !dOk && !D.refused;

  // Behind bid: units per day over the fortnight, per job, cost code and sub
  // code, against the bid's Plan / Day for the same line (open lines with a
  // plan), as Cost Tracking sets them side by side.
  let behind = null, behindFailed = false;
  if (wants('behindBid')) {
    if (!dOk || dOk.truncated) behindFailed = dFailed || Boolean(dOk && dOk.truncated);
    else {
      const jobs = [...new Set(dOk.rows.map(r => r.job).filter(Boolean))];
      if (!jobs.length) behind = 0;
      else {
        const line = { group_by: ['job', 'cost_code', 'sub_code'], limit: PULSE.GROUP_LIMIT };
        const [pace, plan] = await Promise.all([
          groupedOverJobs(run, Object.assign({ dataset: 'daily_entries', filters: [div], date_from: days.from, date_to: days.today,
            metrics: [{ fn: 'per_day', field: 'quantity' }] }, line), jobs),
          groupedOverJobs(run, Object.assign({ dataset: 'bid_lines',
            filters: [div, { field: 'complete', op: 'eq', value: false }, { field: 'planned_rate', op: 'gt', value: 0 }],
            metrics: [{ fn: 'min', field: 'planned_rate' }] }, line), jobs),
        ]);
        if (pace.rows && plan.rows) {
          const k = r => [r.job, r.cost_code, r.sub_code].map(lcv).join('\u0001');
          const planned = new Map(plan.rows.filter(r => r.min_planned_rate > 0).map(r => [k(r), r.min_planned_rate]));
          const late = new Set();
          for (const r of pace.rows) {
            const p = planned.get(k(r));
            if (p != null && r.quantity_per_day != null && r.quantity_per_day < p) late.add(lcv(r.job));
          }
          behind = late.size;
        } else behindFailed = !(pace.refused || plan.refused);
      }
    }
  }

  const groups = jOk ? jOk.rows : [];
  const jobKey = r => `${lcv(r.job_number)}\u0001${lcv(r.job)}`;
  for (const k of want) {
    if (k === 'activeJobs') {
      if (jOk) e.add(figure(k, jOk.matchedRows, { ask: `List the ${name} jobs that are in progress or awarded.` }));
      else if (jFailed) e.fail(LABEL[k][0]);
    } else if (k === 'overBudget') {
      if (jOk && !jOk.truncated) {
        let n = 0;
        for (const g of groups) {
          const bid = g.sum_bid_budget, proj = g.sum_projected_final_cost;
          if (bid != null && bid > 0 && proj != null && proj > bid) n += Number(g.count) || 1;
        }
        e.add(figure(k, n, { ask: `Which ${name} jobs in progress or awarded are projected to finish over their bid budget?` }));
        if (n) e.warn(`${plural(n, 'job', 'jobs')} trending over budget`);
      } else if (jFailed || (jOk && jOk.truncated)) e.fail(LABEL[k][0]);
    } else if (k === 'costVsBudget') {
      if (jOk && !jOk.truncated) {
        let cost = 0, bid = 0;
        for (const g of groups) {
          if (lcv(g.status) !== IN_PROGRESS) continue;
          if (g.sum_bid_budget == null || !(g.sum_bid_budget > 0) || g.sum_cost_to_date == null) continue;
          cost += g.sum_cost_to_date; bid += g.sum_bid_budget;
        }
        // No job in progress with a budget on file: nothing to set cost against.
        if (bid > 0) e.add(figure(k, Math.round((cost / bid) * 100), { unit: '%',
          ask: `How does cost to date compare with bid budget on each ${name} job in progress?` }));
      } else if (jFailed || (jOk && jOk.truncated)) e.fail(LABEL[k][0]);
    } else if (k === 'behindBid') {
      if (behind != null) {
        e.add(figure(k, behind, { ask: `Which ${name} jobs are producing below their bid's Plan / Day over the last two weeks, by cost code and sub code?` }));
        if (behind) e.warn(`${plural(behind, 'job', 'jobs')} behind bid production`);
      } else if (behindFailed) e.fail(LABEL[k][0]);
    } else if (k === 'dailiesMissing') {
      if (jOk && !jOk.truncated && dOk && !dOk.truncated) {
        const booked = new Set(dOk.rows.filter(r => r.max_date === days.today).map(jobKey));
        let of = 0, missing = 0;
        for (const g of groups) {
          if (lcv(g.status) !== IN_PROGRESS) continue;
          const n = Number(g.count) || 1;
          of += n;
          if (!booked.has(jobKey(g))) missing += n;
        }
        // No job in progress: there is no daily to miss.
        if (of) e.add(figure(k, missing, { of, ask: `Which ${name} jobs in progress have no daily entry today?` }));
      } else if (jFailed || dFailed || (jOk && jOk.truncated) || (dOk && dOk.truncated)) e.fail(LABEL[k][0]);
    } else if (k === 'posAwaiting') {
      if (P && P.digest && covered(P.digest, 'purchase_orders', d)) {
        e.add(figure(k, Number(P.digest.totals && P.digest.totals.count) || 0,
          { ask: `Which ${name} purchase orders have no delivery logged yet?` }));
      } else if (P && !P.refused) e.fail(LABEL[k][0]);
    }
  }

  // How busy, and the newest entry — from the daily entries this level reads.
  if (dOk) {
    e.n14 = Number(dOk.totals && dOk.totals.count) || 0;
    const top = dOk.rows[0];
    if (top && top.max_date) e.last = { what: 'Daily', ...(top.job ? { where: top.job } : {}), on: top.max_date };
  }
  return e;
}

/** A department's figures: its own records, counted with no division filter. */
async function departmentPulse(run, authz, d, level, days) {
  const e = pulseEntry(d, level);
  if (d === 'executive') return e;   // its level only, for now (the owner's call)
  const sales = level === 'sales';
  const week = { from: days.monday, to: days.today, prevFrom: days.lastMonday, prevTo: addDays(days.today, -7) };
  const fig = (key, label, short, value, extra) => Object.assign({ key, label: countWords(label, value), short: countWords(short, value), value }, extra || {});

  // A count of this week's records, last week's to the same weekday as prev,
  // and the fortnight's count and newest day for the map's pace and card.
  const weekly = async (key, f, what, filters) => {
    if (!readable(authz, key, null, [data.registry.get(key).dateField])) return;
    const r = await countByDay(run, key, days.from, days.today, filters);
    if (!r.days) { if (!r.refused) e.fail(f.label); return; }
    e.add(fig(f.key, f.label, f.short, sumDays(r.days, week.from, week.to),
      Object.assign({ prev: sumDays(r.days, week.prevFrom, week.prevTo) }, f.ask ? { ask: f.ask } : {})));
    if (e.n14 == null) {
      e.n14 = sumDays(r.days, days.from, days.today);
      const on = lastDay(r.days, days.today);
      if (on && what) e.last = { what, on };
    }
  };
  const total = async (key, fields, input, f) => {
    if (!readable(authz, key, null, fields)) return null;
    const r = await run(Object.assign({ dataset: key }, input));
    if (!r.digest) { if (!r.refused) e.fail(f.label); return null; }
    return r.digest;
  };

  if (d === 'quarry' && !sales) {
    await Promise.all([
      weekly('quarry_sales', { key: 'loadsWeek', label: 'Loads sold this week', short: 'loads this week',
        ask: 'How many quarry loads were sold each day this week, by product?' }, 'Load sold'),
      (async () => {
        if (!readable(authz, 'quarry_production', null, ['date'])) return;
        const r = await countByDay(run, 'quarry_production', days.from, days.today);
        if (!r.days) { if (!r.refused) e.fail('Production days this week'); return; }
        e.add(fig('prodDays', 'Production days this week', 'production days', countDays(r.days, week.from, week.to),
          { prev: countDays(r.days, week.prevFrom, week.prevTo), ask: 'What did the quarry produce each day this week?' }));
      })(),
    ]);
  } else if (d === 'dust' && !sales) {
    if (readable(authz, 'dust_billing', null, ['date'])) {
      const month = days.today.slice(0, 8) + '01';
      const r = await countByDay(run, 'dust_billing', month < days.from ? month : days.from, days.today);
      if (!r.days) { if (!r.refused) e.fail('Billing entries this month'); }
      else {
        e.add(fig('billingMonth', 'Billing entries this month', 'billing entries', sumDays(r.days, month, days.today),
          { ask: 'What has Dust Control billed this month, by customer?' }));
        e.n14 = sumDays(r.days, days.from, days.today);
        const on = lastDay(r.days, days.today);
        if (on) e.last = { what: 'Billing entry', on };
      }
    }
  } else if (d === 'intercompany' && !sales) {
    // The pace and the card's last line only: a failed read here names no figure.
    const recent = async () => {
      if (!readable(authz, 'intercompany_billing', null, ['date'])) return;
      const r = await countByDay(run, 'intercompany_billing', days.from, days.today);
      if (!r.days) return;
      e.n14 = sumDays(r.days, days.from, days.today);
      const on = lastDay(r.days, days.today);
      if (on) e.last = { what: 'Billing entry', on };
    };
    const [open] = await Promise.all([
      total('intercompany_billing', ['ic_status', 'aged'], { group_by: ['ic_status', 'aged'], metrics: [{ fn: 'count' }], limit: PULSE.GROUP_LIMIT },
        { label: 'Open intercompany billing' }),
      recent(),
    ]);
    // Some counted entries' status was not shown at this login's level (a
    // Trucking level 3 reading entries Dust Control sent), or could not be
    // read: a count of the rest is not the whole, so neither the figure nor
    // the aged warning is shown. Not a failure: nothing failed to read.
    const partial = open && ((Array.isArray(open.heldFigures) && open.heldFigures.length)
      || (Array.isArray(open.unreadFigures) && open.unreadFigures.length));
    if (open && !partial) {
      if (open.truncated) e.fail('Open intercompany billing');
      else {
        let n = 0, aged = 0;
        for (const r of open.rows) {
          const s = lcv(r.ic_status);
          if (s === 'not invoiced' || s === 'awaiting payment') n += Number(r.count) || 0;
          if (s === 'awaiting payment' && r.aged === true) aged += Number(r.count) || 0;
        }
        e.add(fig('openBilling', 'Open intercompany billing', 'open billing', n,
          { ask: 'Which intercompany billing is not invoiced yet or awaiting payment?' }));
        if (aged) e.warn(`${plural(aged, 'intercompany invoice', 'intercompany invoices')} unpaid over 30 days`);
      }
    }
  } else if (d === 'trucking' && !sales) {
    const [, trucks] = await Promise.all([
      weekly('truck_hauls', { key: 'haulsWeek', label: 'Hauls this week', short: 'hauls this week',
        ask: 'How many hauls has Trucking logged each day this week, by customer?' }, 'Haul'),
      total('job_trucks', ['date', 'truck'], { date_from: days.today, date_to: days.today, metrics: [{ fn: 'count_distinct', field: 'truck' }] },
        { label: 'Trucks on jobs today' }),
    ]);
    if (trucks) {
      e.add(fig('trucksOnJobs', 'Trucks on jobs today', 'trucks on jobs', Number(trucks.totals && trucks.totals.count_distinct_truck) || 0,
        { ask: 'Which trucks are logged on jobs today?' }));
    }
  } else if (d === 'purchase_orders') {
    const [awaiting] = await Promise.all([
      total('purchase_orders', ['status', 'deliveries'],
        { filters: [{ field: 'status', op: 'ne', value: 'closed' }, { field: 'deliveries', op: 'eq', value: 0 }], metrics: [{ fn: 'count' }] },
        { label: 'POs awaiting delivery' }),
      sales ? null : weekly('po_deliveries', { key: 'deliveriesWeek', label: 'Deliveries this week', short: 'deliveries',
        ask: 'What deliveries were logged on purchase orders this week?' }, 'Delivery'),
    ]);
    if (awaiting) {
      e.add(fig('posAwaiting', 'POs awaiting delivery', 'POs awaiting', Number(awaiting.totals && awaiting.totals.count) || 0,
        { ask: 'Which purchase orders have no delivery logged yet?' }));
      // The orders still to come first: the map's resting line is the first figure.
      e.figures.sort((a, b) => (a.key === 'posAwaiting' ? -1 : b.key === 'posAwaiting' ? 1 : 0));
    }
  } else if (d === 'payroll' && !sales) {
    await weekly('timesheets', { key: 'sheetsWeek', label: 'Timesheet entries this week', short: 'timesheet entries',
      ask: 'How many hours were filed on timesheets this week, by job?' }, 'Timesheet');
  } else if (d === 'scheduler' && !sales) {
    const sunday = addDays(days.monday, 6);
    await Promise.all([
      (async () => {
        if (!readable(authz, 'scheduler_assignments', null, ['date'])) return;
        const r = await countByDay(run, 'scheduler_assignments', days.from, sunday);
        if (!r.days) { if (!r.refused) e.fail('Bookings this week'); return; }
        e.add(fig('bookingsWeek', 'Bookings this week', 'bookings this week', sumDays(r.days, days.monday, sunday),
          { ask: 'Who and what is booked on the Scheduler this week, by job?' }));
        e.n14 = sumDays(r.days, days.from, days.today);
      })(),
      (async () => {
        const t = await total('schedule_tasks', ['row_type', 'complete', 'end_date', 'job_status'], {
          filters: [{ field: 'row_type', op: 'eq', value: 'task' }, { field: 'complete', op: 'eq', value: false },
            { field: 'end_date', op: 'lt', value: days.today }, { field: 'job_status', op: 'in', value: ACTIVE_STATUSES }],
          metrics: [{ fn: 'count' }] }, { label: 'Schedule tasks past their end date' });
        if (!t) return;
        const n = Number(t.totals && t.totals.count) || 0;
        e.add(fig('tasksLate', 'Schedule tasks past their end date', 'tasks past due', n,
          { ask: 'Which Construction Schedule tasks on jobs in progress are past their end date and not complete?' }));
        if (n) e.warn(`${plural(n, 'schedule task', 'schedule tasks')} past ${n === 1 ? 'its' : 'their'} end date`);
      })(),
    ]);
    // The board's own count first: it is the Scheduler's.
    e.figures.sort((a, b) => (a.key === 'bookingsWeek' ? -1 : b.key === 'bookingsWeek' ? 1 : 0));
  } else if (d === 'fuel_admin' && !sales) {
    await weekly('fuel', { key: 'fillsWeek', label: 'Fill-ups this week', short: 'fill-ups',
      ask: 'How many gallons were fueled this week, by truck?' }, 'Fill-up');
  }
  return e;
}

class PulseUnreadable extends Error {}

/** Every held division's figures, as one answer. Throws PulseUnreadable when every figure failed. */
async function buildPulse(c, authz, scope, today) {
  const run = pulseRunner(c, Date.now() + PULSE.DEADLINE_MS);
  const monday = data.engine.bucketDate(today, 'week');
  const days = { today, from: addDays(today, -(PULSE.WINDOW_DAYS - 1)), monday, lastMonday: addDays(monday, -7) };
  const held = levelsFor(authz, scope);
  const entries = await Promise.all(held.map(h => {
    if (!h.level) return pulseEntry(h.division, null);
    return mathis.isJobPage(h.division)
      ? jobPulse(run, authz, h.division, h.level, days)
      : departmentPulse(run, authz, h.division, h.level, days);
  }));
  const ok = entries.reduce((n, e) => n + e.tally.ok, 0);
  const failed = entries.reduce((n, e) => n + e.tally.failed, 0);
  if (failed && !ok) throw new PulseUnreadable('every figure failed');
  // Pace on the map: each division's records over the fortnight against the
  // busiest one's — only where this level reads them, never at sales level,
  // never for Executive.
  const paced = entries.filter(e => e.n14 != null && (e.level === 'basic' || e.level === 'full') && e.division !== 'executive');
  const most = paced.reduce((m, e) => Math.max(m, e.n14), 0);
  return {
    asOf: new Date(pulseClock.now()).toISOString(),
    // The office day the figures were counted by. `last.on` is a day (no
    // dataset records a time of day), and the map says "today"/"yesterday"
    // against this, not the browser's own date.
    today,
    divisions: entries.map(e => {
      const out = { division: e.division, level: e.level, figures: e.figures, unreadable: e.unreadable, attention: e.attention };
      if (paced.includes(e)) out.activity = most > 0 ? Math.round((e.n14 / most) * 100) / 100 : 0;
      if (e.last && e.level !== 'sales' && e.division !== 'executive') out.last = e.last;
      return out;
    }),
    partial: failed > 0,
  };
}

// The answers kept, by everything the engine's reach depends on (pulseKey:
// the company, the office's day, and every input the engine's reach is
// worked out from — never the user alone).
const pulseCache = new Map();

function prunePulseCache(now) {
  for (const [k, v] of pulseCache) if (v.body && now - v.at >= PULSE.TTL_MS) pulseCache.delete(k);
  while (pulseCache.size > PULSE.CACHE_MAX) pulseCache.delete(pulseCache.keys().next().value);
}

/** This login's pulse: a kept one while it is fresh, else read now (one read per key at a time). */
function pulseFor(c, authz, scope) {
  const now = pulseClock.now();
  const today = data.engine.officeToday(new Date(now));
  const key = pulseKey(authz, today);
  const hit = pulseCache.get(key);
  if (hit && hit.body && now - hit.at < PULSE.TTL_MS) return Promise.resolve(hit.body);
  if (hit && hit.pending) return hit.pending;
  const pending = buildPulse(c, authz, scope, today).then(body => {
    const { partial, ...answer } = body;
    // A part that failed is asked again next time rather than kept.
    if (partial) pulseCache.delete(key);
    else { pulseCache.set(key, { at: pulseClock.now(), body: answer }); prunePulseCache(pulseClock.now()); }
    return answer;
  }, err => { pulseCache.delete(key); throw err; });
  pulseCache.set(key, { pending });
  return pending;
}

// ── The chat list, window chats and search (part 2) ─────────────────────────

// The grey tag on a window chat: the division's short name, for a division
// this login still holds (none for one it no longer holds, or a personal page).
const TAG = Object.assign({}, SHORT, {
  timesheet: 'Timesheet', fuel: 'Fill-ups', driver: 'Driver', quarry_sales: 'Quarry Sales', safety: 'Safety',
});

/** Where a listed chat was opened, for the page: nothing for the page's own. */
function placeOf(division, held) {
  if (division === 'all') return {};
  const d = division == null ? null : String(division);
  return d && held.has(d) ? { window: true, division: d, tag: TAG[d] || d } : { window: true };
}

// "Show older": the list's `older` is the last listed chat's place in the
// order (its updated_at in microseconds, and its id), read back exactly.
const cursorOf = r => `${String(r.updated_us)}_${Number(r.id)}`;
function cursorFrom(raw) {
  const m = /^(\d{1,18})_(\d{1,18})$/.exec(String(raw == null ? '' : raw));
  if (!m) return null;
  const id = Number(m[2]);
  return Number.isSafeInteger(id) && id > 0 ? { us: m[1], id } : null;
}

/**
 * The caller's own chats, newest first. Without `windows` it is the list an
 * older page has always had: the Mathis page's chats only (division 'all'),
 * the newest LIST_LIMIT and every pinned one. With `windows` (the current
 * page) the small window's chats are in it too, each with where it was
 * opened; `before` is the next LIST_LIMIT older than a cursor (no pins
 * added: they came with the first page), and `older` is returned while more
 * are left. One statement, the caller's company and user in every part.
 */
async function ownList(sql, authz, scope, { windows = false, before = null } = {}) {
  const { F, runF } = share._share;
  const c = authz.companyCode, u = authz.userId;
  const held = new Set(scope || []);
  // Without ?windows, the Mathis page's own chats only (literal SQL, no values).
  const pageOnly = { o: windows ? F`` : F`AND o.division = 'all'`, t: windows ? F`` : F`AND t.division = 'all'` };
  const rows = await runF(sql, F`
      WITH newest AS (
        SELECT id FROM mathis_threads
        WHERE company_code = ${c} AND user_id = ${u}
          ${windows ? F`` : F`AND division = 'all'`}
          ${before ? F`AND ((EXTRACT(EPOCH FROM updated_at) * 1000000)::bigint, id) < (${before.us}::bigint, ${before.id}::bigint)` : F``}
        ORDER BY updated_at DESC, id DESC
        LIMIT ${windows ? LIST_LIMIT + 1 : LIST_LIMIT}
      ), pins AS (
        SELECT k.thread_id AS id
        FROM mathis_thread_marks k
        JOIN mathis_threads o ON o.id = k.thread_id
        WHERE k.company_code = ${c} AND k.user_id = ${u}
          AND k.pinned_at IS NOT NULL
          AND o.company_code = ${c} AND o.user_id = ${u}
          ${pageOnly.o}
        ORDER BY k.pinned_at DESC, k.thread_id DESC
        LIMIT ${PIN_LIMIT}
      )
      SELECT t.id, t.updated_at, t.division, t.title,
             (EXTRACT(EPOCH FROM t.updated_at) * 1000000)::bigint AS updated_us,
             (p.id IS NOT NULL) AS pinned,
             (t.id IN (SELECT id FROM newest)) AS in_page,
             (SELECT m.content FROM mathis_messages m
               WHERE m.thread_id = t.id AND m.role = 'user'
               ORDER BY m.id ASC LIMIT 1) AS first_question,
             (SELECT COUNT(*) FROM mathis_messages m
               WHERE m.thread_id = t.id AND m.role = 'user') AS questions
      FROM mathis_threads t
      LEFT JOIN pins p ON p.id = t.id
      WHERE t.company_code = ${c} AND t.user_id = ${u}
        ${pageOnly.t}
        AND (t.id IN (SELECT id FROM newest)${before ? F`` : F` OR p.id IS NOT NULL`})
      ORDER BY t.updated_at DESC, t.id DESC
    `);
  let list = rows || [];
  let older = null;
  if (windows) {
    // One more than a page was read, to know whether there are older ones:
    // the extra row is dropped (kept only as a pin on the first page).
    const inPage = list.filter(r => r.in_page === true);
    if (inPage.length > LIST_LIMIT) {
      const extra = inPage[LIST_LIMIT];
      older = cursorOf(inPage[LIST_LIMIT - 1]);
      list = list.filter(r => r !== extra || (!before && r.pinned === true));
    }
  }
  const threads = list
    // A thread whose first turn failed has no words; there is nothing to
    // reopen and nothing to name it by.
    .filter(r => Number(r.questions) > 0)
    .map(r => Object.assign({
      id: Number(r.id),
      // The owner's own list only: the stored title, else the first question.
      title: (typeof r.title === 'string' && r.title.trim()) ? r.title.trim() : titleOf(r.first_question),
      questions: Number(r.questions),
      updatedAt: r.updated_at,
      // Always a boolean: its presence is how the page knows this server
      // keeps pins.
      pinned: r.pinned === true,
    }, windows && r.division !== undefined ? placeOf(r.division, held) : {}));
  return { threads, older };
}

/** The words of a search, and the tsquery made from them (letters and digits only). */
function searchOf(raw) {
  const q = typeof raw === 'string' ? raw.trim() : '';
  if (q.length < 2 || q.length > SEARCH_CHARS) return null;
  const words = [...new Set((q.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []))].slice(0, 8);
  if (!words.length) return null;
  return { words, query: words.map((w, i) => (i === words.length - 1 ? `${w}:*` : w)).join(' & ') };
}

const ATTACHED_LINE = /^\s*\[Attached: .*\]\s*$/;
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// An answer's marks as the page draws them (part 1b, mathis.js mdTree): a
// table's dash row or a rule is no words; a heading's hashes, a list's mark
// and a quote's > are not words either.
const MARK_ONLY_LINE = /^\s*(?:\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?|(?:[-*_]\s*){3,})\s*$/;
const LINE_MARKS = /^\s*(?:>\s*)*(?:#{1,6}\s+|(?:[-*+]|\d{1,9}[.)])\s+)?/;

/**
 * A message's words around the first search word in them, at most
 * SNIPPET_CHARS with its … marks: plain words, as Copy gives them (part
 * 1b), spaces folded: no attachment lines, no table, heading, list or
 * emphasis marks, and a link or a picture as its words alone, never where
 * it points.
 */
function snippetOf(content, words) {
  const text = String(content == null ? '' : content).split('\n')
    .filter(l => !ATTACHED_LINE.test(l) && !MARK_ONLY_LINE.test(l))
    .map(l => l.replace(LINE_MARKS, ''))
    .join(' ')
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
    .replace(/[*_`#>|]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length <= SNIPPET_CHARS) return text;
  let at = -1;
  for (const w of words || []) {
    // The start of the word as typed, near enough for "runways" to find "runway".
    const stem = w.length > 5 ? w.slice(0, w.length - 2) : w;
    const m = new RegExp(`(?<![\\p{L}\\p{N}])${escRe(stem)}`, 'iu').exec(text);
    if (m && (at < 0 || m.index < at)) at = m.index;
  }
  let start = at > 50 ? at - 50 : 0;
  if (start > 0) {
    const sp = text.indexOf(' ', start);
    if (sp >= 0 && sp < at) start = sp + 1;
  }
  const pre = start > 0 ? '…' : '';
  const room = SNIPPET_CHARS - pre.length;
  if (start + room >= text.length) return pre + text.slice(start);
  let body = text.slice(start, start + room - 1);
  const sp = body.lastIndexOf(' ');
  if (sp > room / 2) body = body.slice(0, sp);
  return pre + body.trimEnd() + '…';
}

/**
 * Search the caller's own chats (GET ?search=): up to SEARCH_HITS, newest
 * first. Three reads, each with the caller's company and user in its WHERE:
 *   1. the ids and roles of matching messages (never words), newest chats
 *      first, at most SEARCH_READ;
 *   2. for a chat matched only by answers, whether each such answer is
 *      shown to this login now (share.ownerVerdict, the same judgement GET
 *      ?id makes; a few chats at a time): a question always matches, an
 *      answer only when shown, so a held answer is never matched or quoted;
 *   3. the words of the one message picked per chat, for its snippet.
 * A hit says only that the chat matched, never which kind of message or why.
 * → [{ id, title, updatedAt, snippet, window?, division?, tag? }]
 */
async function searchChats(sql, authz, scope, words, query) {
  const c = authz.companyCode, u = authz.userId;
  const found = await sql`
    SELECT m.id, m.thread_id, m.role
    FROM mathis_messages m
    JOIN mathis_threads t ON t.id = m.thread_id
    WHERE t.company_code = ${c} AND t.user_id = ${u}
      AND to_tsvector('english', m.content) @@ to_tsquery('english', ${query})
    ORDER BY t.updated_at DESC, t.id DESC, m.id ASC
    LIMIT ${SEARCH_READ}
  `;
  const byThread = new Map();
  for (const r of found || []) {
    const tid = Number(r.thread_id), mid = Number(r.id);
    if (!Number.isSafeInteger(tid) || !Number.isSafeInteger(mid)) continue;
    if (!byThread.has(tid)) byThread.set(tid, []);
    byThread.get(tid).push({ id: mid, role: r.role === 'user' ? 'user' : 'assistant' });
  }
  const picked = [];   // [{ threadId, messageId }], newest chat first
  const order = [...byThread.keys()];
  const BATCH = 8;
  for (let i = 0; i < order.length && picked.length < SEARCH_HITS; i += BATCH) {
    const chunk = order.slice(i, i + BATCH);
    const verdicts = await Promise.all(chunk.map(tid => {
      const ms = byThread.get(tid);
      if (ms.some(m => m.role === 'user')) return null;
      return share.ownerVerdict(sql, authz, tid).catch(err => {
        console.error('[mathis-module] search check failed:', err.message);
        return false;
      });
    }));
    chunk.forEach((tid, j) => {
      if (picked.length >= SEARCH_HITS) return;
      const ms = byThread.get(tid);
      const q = ms.find(m => m.role === 'user');
      if (q) { picked.push({ threadId: tid, messageId: q.id }); return; }
      const v = verdicts[j];
      if (!v) return;
      const a = ms.find(m => share.answerState(v, m.id) === 'shown');
      if (a) picked.push({ threadId: tid, messageId: a.id });
    });
  }
  if (!picked.length) return [];
  const rows = await sql`
    SELECT m.id, m.thread_id, m.content, t.title, t.division, t.updated_at,
           (SELECT f.content FROM mathis_messages f
             WHERE f.thread_id = t.id AND f.role = 'user'
             ORDER BY f.id ASC LIMIT 1) AS first_question
    FROM mathis_messages m
    JOIN mathis_threads t ON t.id = m.thread_id
    WHERE m.id = ANY(${picked.map(p => p.messageId)}::bigint[])
      AND t.company_code = ${c} AND t.user_id = ${u}
  `;
  const got = new Map((rows || []).map(r => [Number(r.id), r]));
  const held = new Set(scope || []);
  const hits = [];
  for (const p of picked) {
    const r = got.get(p.messageId);
    if (!r || Number(r.thread_id) !== p.threadId) continue;
    hits.push(Object.assign({
      id: p.threadId,
      title: (typeof r.title === 'string' && r.title.trim()) ? r.title.trim() : titleOf(r.first_question),
      updatedAt: r.updated_at,
      snippet: snippetOf(r.content, words),
    }, placeOf(r.division, held)));
  }
  return hits;
}

/** A stored message's id and turn number, where they are whole numbers. */
function messageIds(m) {
  const out = {};
  const id = Number(m && m.id);
  const turn = Number(m && m.turn_no);
  if (Number.isSafeInteger(id) && id > 0) out.id = id;
  if (Number.isSafeInteger(turn) && turn > 0) out.turnNo = turn;
  return out;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'DELETE') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  // POST is the marks and sharing only. The catalog and the site plan's figures
  // are reads, GET only, as they were before pins made POST a method here.
  if (req.method === 'POST' && req.query && (req.query.pulse || req.query.catalog)) {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  // The morning list is a read too: GET only, whatever else the method could mean here.
  if (req.method !== 'GET' && req.query && req.query.briefing) {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const payload = await requireAuth(req, res);
  if (!payload) return;

  const authz = mathis.authzFrom(payload);
  if (!authz) return res.status(401).json({ error: 'Your access could not be verified — please log in again.' });

  const scope = mathis.divisionScope(authz);

  // ── What this login can ask about ─────────────────────────────────────────
  if (req.method === 'GET' && req.query && req.query.catalog) {
    const fieldOnly = !scope.length || mathis.isFieldOnly(scope);
    let datasets = [];
    if (!fieldOnly) {
      try {
        // bestTier is the highest level this login holds IN THAT DATASET's
        // reach, as the engine works it out, so the page never offers a
        // starting question this login could only be refused. Passed through
        // only when the engine gives a known one; the page falls back to the
        // login's best level anywhere when it is absent.
        datasets = data.catalogFor(authz).map(ds => Object.assign(
          { key: ds.key, label: ds.label, about: ds.about },
          BEST_TIERS.includes(ds.bestTier) ? { bestTier: ds.bestTier } : {}
        ));
      } catch (err) {
        console.error('[mathis-module] catalog failed:', err.message);
        return res.status(503).json({ error: 'Could not work out what you can see just now.' });
      }
    }
    return res.status(200).json({
      fieldOnly,
      divisions: fieldOnly ? [] : levelsFor(authz, scope),
      datasets,
    });
  }

  // ── The site plan's figures ───────────────────────────────────────────────
  // Recomputed from this login's levels (re-read above), never from anything
  // the request says; a field-only login holds no division to show.
  if (req.method === 'GET' && req.query && req.query.pulse) {
    if (!scope.length || mathis.isFieldOnly(scope)) {
      return res.status(200).json({ asOf: new Date(pulseClock.now()).toISOString(), divisions: [] });
    }
    try {
      const c = { sql: neon(process.env.DATABASE_URL), companyCode: authz.companyCode, authz, division: null };
      return res.status(200).json(await pulseFor(c, authz, scope));
    } catch (err) {
      if (!(err instanceof PulseUnreadable)) console.error('[mathis-module] pulse failed:', err.message);
      return res.status(503).json({ error: 'The figures could not be read just now.' });
    }
  }

  // ── This morning ──────────────────────────────────────────────────────────
  // What is waiting for this login, at its own level (../lib/mathis-briefing.js):
  // engine lines judged by readable() with this login's authz, digest lines
  // only through the chat's own gates, no model call. `division` is a request
  // resolved against this login's scope, never a permission. The reply has
  // its own field, `briefing`: an older server answers ?briefing=1 with the
  // conversation list, which the widget then draws nothing from.
  if (req.method === 'GET' && req.query && req.query.briefing) {
    res.setHeader('Cache-Control', 'private, no-store');
    try {
      const c = { sql: neon(process.env.DATABASE_URL), companyCode: authz.companyCode, authz, division: null };
      const out = await briefing.briefingFor(c, authz, scope, {
        division: typeof req.query.division === 'string' ? req.query.division : undefined,
        fresh: req.query.fresh === '1',
      });
      return res.status(200).json({ briefing: out });
    } catch (err) {
      console.error('[mathis-module] briefing failed:', err.message);
      return res.status(503).json({ error: 'The morning list could not be read just now.' });
    }
  }

  const sql = neon(process.env.DATABASE_URL);

  // ── Pin, unpin, remove from my list, mark read; share ─────────────────────
  // Checked when written: the caller must be able to open it at that moment.
  // Anything they cannot open is the one NOT_AVAILABLE answer.
  if (req.method === 'POST') {
    const b = bodyOf(req);
    if (!b) return res.status(400).json({ error: 'The request body must be a JSON object.' });
    if (!MARK_ACTIONS.has(b.action) && !SHARE_ACTIONS.has(b.action)) return res.status(400).json({ error: 'Unknown action.' });
    const tid = bodyIdFrom(b.id);
    if (!tid) return res.status(400).json({ error: 'id is required' });
    if (SHARE_ACTIONS.has(b.action)) {
      try {
        const out = await share.shareAction(sql, authz, b, tid);
        if (out.status === 404) return res.status(404).json({ error: NOT_AVAILABLE });
        if (out.status !== 200) return res.status(out.status).json({ error: out.error });
        return res.status(200).json(out.body);
      } catch (err) {
        console.error('[mathis-module] ' + b.action + ' failed:', err.message);
        return res.status(503).json({ error: 'Could not change sharing just now.' });
      }
    }
    // seen: up to the end the server shows them now, or the lower end the
    // page says it showed (endId, optional).
    const endId = b.action === 'seen' && b.endId != null ? bodyIdFrom(b.endId) : null;
    if (b.action === 'seen' && b.endId != null && !endId) return res.status(400).json({ error: 'endId must be a message id' });
    // Rename (part 2): the caller's own chat only, window chats too, never
    // one shared with them. Off on a preview deploy, which saves nothing new
    // to the live database. A title holding a figure is refused with the
    // words to underline (refused, indexed into typed).
    if (b.action === 'rename') {
      if (!share.tracksHere()) return res.status(403).json({ error: RENAME_OFF });
      const named = title_.renameTitle(b.title);
      if (!named.title) {
        return res.status(400).json(Object.assign({ error: named.error },
          named.refused ? { refused: named.refused, typed: named.typed } : {}));
      }
      try {
        const done = await sql`
          UPDATE mathis_threads SET title = ${named.title}, title_by = 'person'
          WHERE id = ${tid} AND company_code = ${authz.companyCode} AND user_id = ${authz.userId}
          RETURNING id
        `;
        if (!done.length) return res.status(404).json({ error: NOT_AVAILABLE });
        return res.status(200).json({ ok: true, id: tid, title: named.title });
      } catch (err) {
        console.error('[mathis-module] rename failed:', err.message);
        return res.status(503).json({ error: 'Could not rename that just now.' });
      }
    }
    try {
      if (b.action === 'hide') {
        if (!(await share.hideShared(sql, authz, tid))) return res.status(404).json({ error: NOT_AVAILABLE });
        return res.status(200).json({ ok: true, id: tid, hidden: true, pinned: false });
      }
      if (b.action === 'seen') {
        const seen = await share.markSeen(sql, authz, tid, endId);
        if (seen == null) return res.status(404).json({ error: NOT_AVAILABLE });
        return res.status(200).json({ ok: true, id: tid, seenThrough: seen });
      }
      const act = b.action === 'pin' ? pinThread : unpinThread;
      let out = await act(sql, authz, tid);
      // Not one of the caller's own: one shared with them, if they can open it now.
      if (out === 'gone' && share.sharingHere() && await share.openableShared(sql, authz, tid)) out = await act(sql, authz, tid, true);
      if (out === 'gone') return res.status(404).json({ error: NOT_AVAILABLE });
      if (out === 'full') return res.status(409).json({ error: PIN_FULL });
      return res.status(200).json({ ok: true, id: tid, pinned: out === 'pinned' });
    } catch (err) {
      console.error('[mathis-module] ' + b.action + ' failed:', err.message);
      return res.status(503).json({ error: b.action === 'pin' ? 'Could not pin that just now.'
        : b.action === 'unpin' ? 'Could not unpin that just now.' : 'Could not change that just now.' });
    }
  }

  const id = threadIdFrom(req);

  // ── Forget one conversation ───────────────────────────────────────────────
  if (req.method === 'DELETE') {
    if (!id) return res.status(400).json({ error: 'id is required' });
    try {
      // Ownership is part of the WHERE: a thread that is not theirs is
      // indistinguishable from one that does not exist. A shared one also
      // writes one audit row that its share ended (ids and counts, no
      // words), in the same statement; its share and people go with it.
      // Behind the owner's sharing lock (share.ownerLock): a Share in flight
      // finishes first, so the share it wrote is the one audited as ended.
      const [, gone] = await sql.transaction([share.ownerLock(sql, authz.companyCode, authz.userId), sql`
        WITH sh AS (
          SELECT s.id, s.thread_id, s.visibility, s.division, s.min_level, s.through_turn,
                 (SELECT COUNT(*)::int FROM mathis_thread_people p WHERE p.share_id = s.id) AS people
          FROM mathis_thread_shares s
          WHERE s.thread_id = ${id} AND s.company_code = ${authz.companyCode} AND s.owner_id = ${authz.userId}
        ), gone AS (
          DELETE FROM mathis_threads
          WHERE id = ${id} AND company_code = ${authz.companyCode} AND user_id = ${authz.userId}
          RETURNING id
        ), aud AS (
          INSERT INTO mathis_share_audit (company_code, thread_id, actor_id, action, detail)
          SELECT ${authz.companyCode}, sh.thread_id, ${authz.userId}, 'forgotten',
                 jsonb_build_object('shareId', sh.id, 'visibility', sh.visibility, 'division', sh.division,
                                    'minLevel', sh.min_level, 'throughTurn', sh.through_turn, 'people', sh.people)
          FROM sh, gone
        )
        SELECT id FROM gone
      `], { isolationLevel: 'ReadCommitted' });
      if (!gone.length) return res.status(404).json({ error: 'Conversation not found.' });
      return res.status(200).json({ ok: true, id });
    } catch (err) {
      console.error('[mathis-module] delete failed:', err.message);
      return res.status(503).json({ error: 'Could not delete that just now.' });
    }
  }

  // ── A conversation shared with the caller ─────────────────────────────────
  // Read in two phases (../lib/mathis-share.js readShared, contentFor): the
  // keys first, the words only of what this caller is cleared for now.
  if (req.method === 'GET' && req.query && req.query.shared != null && req.query.shared !== '') {
    if (req.query.shared === 'count') {
      try {
        return res.status(200).json({ conversations: share.sharingHere() ? await share.sharedCount(sql, authz) : 0 });
      } catch (err) {
        console.error('[mathis-module] shared count failed:', err.message);
        return res.status(503).json({ error: 'Could not read that just now.' });
      }
    }
    const sid = bodyIdFrom(String(req.query.shared));
    if (!sid) return res.status(400).json({ error: 'id is required' });
    try {
      const v = await share.readSharedThread(sql, authz, sid);
      if (!v) return res.status(404).json({ error: NOT_AVAILABLE });
      return res.status(200).json(Object.assign({
        thread: { id: v.threadId, title: titleOf((v.messages.find(m => m.role === 'user') || {}).content), owner: v.owner, sharedAt: v.sharedAt },
        // Each answer as written for a page that draws markdown (md=1),
        // else as plain words (part 1b).
        messages: v.messages.map(m => ({ role: m.role,
          content: m.role === 'user' || drawsMarkdown(req) ? m.content : md_.plainWords(m.content), createdAt: m.createdAt })),
        cut: v.cut,
        pinned: v.pinned,
        endId: v.endId,
      }, v.truncated ? { truncated: true } : {},
      // A follow-up may be asked under it (PR 6): the reader's own new
      // conversation, at their own level. Never on a preview, and never to
      // a login the question endpoint answers no question for at all (no
      // division it may ask about: it would refuse every one).
      share.sharingHere() && scope.length ? { followUp: true } : {}));
    } catch (err) {
      console.error('[mathis-module] shared read failed:', err.message);
      return res.status(503).json({ error: 'Could not read that conversation just now.' });
    }
  }

  // ── Names for the share form ──────────────────────────────────────────────
  if (req.method === 'GET' && req.query && req.query.people) {
    try {
      const out = await share.peopleSearch(sql, authz, req.query.q);
      return out.status === 200 ? res.status(200).json(out.body) : res.status(out.status).json({ error: out.error });
    } catch (err) {
      console.error('[mathis-module] name search failed:', err.message);
      return res.status(503).json({ error: 'Could not search names just now.' });
    }
  }

  // ── Where the caller may share ────────────────────────────────────────────
  if (req.method === 'GET' && req.query && req.query.shareTargets) {
    return res.status(200).json(Object.assign(share.shareTargets(authz), { sharing: share.sharingHere() }));
  }

  // ── Search the caller's own chats (part 2) ───────────────────────────────
  // Read-only, so on every deploy; the caller's own chats only, never one
  // shared with them.
  if (req.method === 'GET' && req.query && req.query.search != null && req.query.search !== '') {
    const want = searchOf(Array.isArray(req.query.search) ? req.query.search[0] : req.query.search);
    if (!want) return res.status(400).json({ error: `Type 2 to ${SEARCH_CHARS} characters to search your chats.` });
    try {
      return res.status(200).json({ hits: await searchChats(sql, authz, scope, want.words, want.query) });
    } catch (err) {
      console.error('[mathis-module] search failed:', err.message);
      return res.status(503).json({ error: 'Could not search your chats just now.' });
    }
  }

  // ── One conversation's words ──────────────────────────────────────────────
  if (id) {
    try {
      const own = await sql`
        SELECT id, division, created_at, updated_at FROM mathis_threads
        WHERE id = ${id} AND company_code = ${authz.companyCode} AND user_id = ${authz.userId}
        LIMIT 1
      `;
      if (!own.length) return res.status(404).json({ error: 'Conversation not found.' });
      // Joined back to the owner check rather than read by thread id alone,
      // so this statement can never return another user's words even if the
      // one above were removed.
      const msgs = await sql`
        SELECT m.id, m.role, m.content, m.created_at, m.turn_no, m.division
        FROM mathis_messages m
        JOIN mathis_threads t ON t.id = m.thread_id
        WHERE m.thread_id = ${id}
          AND t.company_code = ${authz.companyCode} AND t.user_id = ${authz.userId}
        ORDER BY m.id DESC
        LIMIT ${MESSAGE_LIMIT}
      `;
      // Each answer judged by what it drew on, against this login's access
      // now (../lib/mathis-share.js ownerVerdict): one more statement, the
      // keys of the whole conversation and never a word of it, joined back to
      // the owner check like the two above, plus the library's batched checks
      // when an answer quoted a document. Questions are always shown. A check
      // that cannot be made is the same 503 as a failed read, never "lost".
      const verdict = msgs.some(m => m.role === 'assistant') ? await share.ownerVerdict(sql, authz, id) : null;
      const states = msgs.map(m => (verdict && m.role === 'assistant' ? share.answerState(verdict, m.id) : 'shown'));
      if (states.includes('unchecked')) throw new Error('an answer was not in the keys read');
      // Its turn count (what Share sends back) and, when it is shared, who
      // can read it and how far: one more statement joined back to the owner
      // check, never a word. If it fails the conversation still opens,
      // without them, and a Share pressed then is refused and reloads.
      let mine = null;
      try {
        mine = await share.ownShareRead(sql, authz, id);
      } catch (err) {
        console.error('[mathis-module] share read failed:', err.message);
      }
      // A follow-up (PR 6) links to the conversation it follows only while
      // this reader can still open it. Left out when that cannot be read.
      let seedLink = null;
      if (mine && mine.seedThreadId) {
        try {
          if (await share.openableShared(sql, authz, mine.seedThreadId)) seedLink = { id: mine.seedThreadId };
        } catch (err) {
          console.error('[mathis-module] follow-up link failed:', err.message);
        }
      }
      const t = own[0];
      const window = msgs.slice().reverse();
      // Part 1b: answers are stored as written, markdown and all. A page
      // that draws it says so (md=1); any other (one opened before it) gets
      // each answer as the plain words Copy gives (../lib/mathis-md.js).
      const words = (role, text) => (role === 'user' || drawsMarkdown(req) ? text : md_.plainWords(text));
      return res.status(200).json(Object.assign({
        thread: { id: Number(t.id), division: t.division, createdAt: t.created_at, updatedAt: t.updated_at },
        // Each message's id and turn number (part 1a, additive: older pages
        // ignore them), the person's own conversation only, as above.
        messages: msgs.map((m, i) => Object.assign(states[i] === 'withheld'
          ? { role: 'assistant', content: share.WITHHELD_TEXT, createdAt: m.created_at, withheld: true }
          : {
            role: m.role === 'user' ? 'user' : 'assistant',
            content: words(m.role, String(m.content == null ? '' : m.content)),
            createdAt: m.created_at,
          }, messageIds(m),
          // Where each turn was asked ('all' on the Mathis page), part 2: a
          // small window does not carry on a chat that went on there.
          typeof m.division === 'string' && m.division ? { division: m.division } : {})).reverse(),
        olderNotShown: msgs.length >= MESSAGE_LIMIT,
      }, mine ? { turns: mine.turns } : {}, mine && mine.share ? {
        share: share.ownShareView(mine.share, window, mine.turns, msgs.length >= MESSAGE_LIMIT),
        pinned: mine.share.pinned === true,
      } : {}, seedLink ? { seed: seedLink } : {}));
    } catch (err) {
      console.error('[mathis-module] thread read failed:', err.message);
      return res.status(503).json({ error: 'Could not read that conversation just now.' });
    }
  }

  // ── The caller's conversations ────────────────────────────────────────────
  // Without ?windows (an older page): only 'all' threads, the list such a
  // page has always had. With it (the current page, part 2): the small
  // window's chats too, each with the division it was opened in where this
  // login still holds it. One opened here carries on with the page's reach
  // (api/ai/mathis.js says why that is safe); sharing stays the page's own.
  //
  // The newest LIST_LIMIT, and with them every one the caller pinned (at most
  // PIN_LIMIT, the most recently pinned first), however old: one list in
  // today's order, newest first. A pinned one older than the newest 60 lands
  // at the end, so a page from before pins (which ignores `pinned`) sees the
  // same list with those few added after it. The Pinned section is the page's
  // own sort; the site plan is handed this order unchanged. `older` (with
  // ?windows) is the cursor for the next LIST_LIMIT, sent back as ?before=.
  const windows = Boolean(req.query && req.query.windows);
  const beforeRaw = req.query && req.query.before;
  const before = windows && beforeRaw != null && beforeRaw !== '' ? cursorFrom(beforeRaw) : null;
  if (windows && beforeRaw != null && beforeRaw !== '' && !before) return res.status(400).json({ error: 'before must be the list\'s own older value' });
  try {
    const { threads, older } = await ownList(sql, authz, scope, { windows, before });
    // "Show older": the next page of the caller's own chats, with who can
    // read each of their shared ones; nothing shared with them.
    if (before) {
      try {
        const mine = await share.ownShares(sql, authz, threads.map(t => t.id));
        for (const t of threads) if (mine.has(t.id)) t.share = mine.get(t.id);
      } catch (err) {
        console.error('[mathis-module] sharing read failed:', err.message);
      }
      return res.status(200).json(Object.assign({ threads }, older ? { older } : {}));
    }
    // Sharing, beside the list and never in it: who can read each of the
    // caller's own shared ones (one statement, the owner's own rows), and
    // the conversations shared with them (../lib/mathis-share.js
    // sharedList). If any of it cannot be read, the list answers as it did
    // before sharing and the page shows no sharing.
    const out = { threads };
    try {
      const mine = await share.ownShares(sql, authz, threads.map(t => t.id));
      const theirs = share.sharingHere() ? await share.sharedList(sql, authz) : { list: [], unseen: 0 };
      for (const t of threads) if (mine.has(t.id)) t.share = mine.get(t.id);
      // Named by the first question the reader may see (titleOf), never by
      // the owner's stored title.
      out.sharedWithMe = theirs.list.map(x => ({
        id: x.id, title: titleOf(x.firstQuestion), owner: x.owner, sharedAt: x.sharedAt, pinned: x.pinned, isNew: x.isNew,
      }));
      out.sharedUnseen = theirs.unseen;
    } catch (err) {
      console.error('[mathis-module] sharing read failed:', err.message);
    }
    if (windows) {
      if (older) out.older = older;
      // Whether Rename saves here (false on a preview, which says so).
      out.renaming = share.tracksHere();
    }
    return res.status(200).json(out);
  } catch (err) {
    console.error('[mathis-module] list failed:', err.message);
    return res.status(503).json({ error: 'Could not read your conversations just now.' });
  }
};

module.exports.LIST_LIMIT    = LIST_LIMIT;
module.exports.MESSAGE_LIMIT = MESSAGE_LIMIT;
module.exports.PIN_LIMIT     = PIN_LIMIT;
module.exports.NOT_AVAILABLE = NOT_AVAILABLE;
module.exports.PIN_FULL      = PIN_FULL;
module.exports.titleOf       = titleOf;
module.exports.levelsFor     = levelsFor;
module.exports.TIER_WORDS    = TIER_WORDS;
module.exports.jobMeans      = jobMeans;
module.exports.FIGURE_LABEL  = LABEL;
module.exports.FIGURE_ONE    = ONE;
module.exports.SHORT         = SHORT;
module.exports.TAG           = TAG;
module.exports.SEARCH_HITS   = SEARCH_HITS;
module.exports.SNIPPET_CHARS = SNIPPET_CHARS;
module.exports.RENAME_OFF    = RENAME_OFF;
module.exports.snippetOf     = snippetOf;
module.exports.searchOf      = searchOf;
// The pulse's limits, clock and kept answers. Tests change them; nothing else should.
module.exports.pulse = { PULSE, clock: pulseClock, cache: pulseCache, keyFor: pulseKey, readable, ACTIVE_STATUSES };
// The morning list's limits, clock and kept parts. Tests change them; nothing else should.
module.exports.briefing = briefing;
