'use strict';
/* The plan reader's queue: sheets of plan sets read as pictures, a few at a
 * time, by the cron api/cron/plan-reader.js.
 *
 * A person presses "Read every sheet" (./mathis-plans.js startRead): the set's
 * sheets go to status 'queued'. Each cron run (every five minutes, at most
 * 270 s) claims sheets here, draws each one (./plan-render.js, one Chromium
 * per run, one sheet at a time), holds the money for its model call, reads it
 * (./plan-read.js, about six calls in flight), settles the money to what the
 * call really cost, and lands the record with its chunks
 * (./mathis-plans.js landRecord). What the model is unsure of is read once
 * more, closer, as a step of its own ('zoom'), queued like any sheet.
 *
 * The rules this holds to:
 *
 *   OFF UNLESS TURNED ON. PLAN_READER_ENABLED (exactly '1' or 'true') is read
 *   before anything else, and the run returns without a statement when it is
 *   not set. A company's sheets are claimed only while its mathis_plan_reader
 *   row is on.
 *
 *   ONE CLAIM, ONE WRITER. claim() takes sheets in one statement (FOR UPDATE
 *   SKIP LOCKED), one sheet per set per pick, the set with the fewest in
 *   flight and then the oldest first, never past IN_FLIGHT_MAX across every
 *   run, and at most one scan a run (a scan's picture is the memory hog). It
 *   stamps a token, and every later write says WHERE claim_token = that
 *   token: a worker that comes back late, or a set deleted mid-read, writes
 *   nothing. A claim older than STALE (its run died) is taken over, the money
 *   it held settled at full. While a call is out, a heartbeat keeps the
 *   claim fresh, and stops the call (an abort) once the sheet is gone.
 *
 *   MONEY IS HELD BEFORE IT IS SPENT, in two places, each in ONE statement:
 *   the company's New York day row (mathis_plan_spend) only while the day
 *   stays within its cap, then the set (spent + held + this ≤ its cap),
 *   letting go of the first when the second fails. The set holds the read's
 *   estimate; the day holds the most the read could cost (plan-read.js
 *   worstCents: every call at its full max_tokens, fallback and repair
 *   included) while it has room for that, so an estimate that was wrong
 *   cannot carry the company's day past its limit; in the day's last
 *   stretch (less room than that) it holds the estimate, as the set does, so
 *   only those last calls can pass it, by what they cost beyond their
 *   estimates. Settled after the call to what it cost (from the stream's
 *   usage); a call cut off or aborted, whose cost is not known, settles at
 *   all it held. A sheet that cannot be held for goes back to the queue and
 *   the set pauses ("today's reading limit", lifting the next New York day,
 *   or "this set's limit", lifted by a level 3's continue) — unless only the
 *   most-it-could-cost of reads still in flight fills the day: then it waits
 *   for them (no pause, no try used), and the run takes no more of that
 *   company's sheets — other companies' still. The set's limit stays a soft one
 *   (estimates). No amount is ever sent to a page.
 *
 *   RETRIES (PLAN 4.7): a time-out or an unavailable API tries again after
 *   5, then 15, then 45 minutes (at most MAX_ATTEMPTS tries in all); a rate
 *   limit backs off 2–10 minutes without using a try, and starts no more
 *   sheets this run; a whole sheet that ran out of tokens or time is read at
 *   once in tile mode; a refusal, a bad request or an answer that will not
 *   parse marks the sheet failed with a plain sentence. A sheet the clock
 *   leaves unread goes back without using a try (HANDBACK_MAX times; after
 *   that the try counts); a paid call the clock cut off counts its try.
 *   Drawing is held to the clock too: none starts once no call could follow
 *   it, and each must end in time for one. A record the database will not
 *   take fails the sheet at once (it is never left claimed, to be paid for
 *   again by a run that takes it over).
 *
 *   THE INDEX FOLLOWS THE RECORDS: after each record lands, the set's index
 *   (chunks 1..999) is written again from the sheets as they stand, once at
 *   a time per set in a run, so its "read from its pictures" marks never lag
 *   behind what was read, whatever becomes of the other sheets.
 *
 * Nothing here stores sheet text in a log line: a line names the company,
 * the set, the sheet's place, what happened and the cents.
 */

const crypto = require('crypto');
const lib    = require('./mathis-library');
const plans  = require('./mathis-plans');

// ── Limits ────────────────────────────────────────────────────────────────

const IN_FLIGHT_MAX  = 6;                  // sheets being read at once, across every run
const STALE          = '15 minutes';       // a claim this old belongs to a run that died
const MAX_ATTEMPTS   = 4;                  // a read and up to three retries
const HANDBACK_MAX   = 6;                  // clock hand-backs that use no try
const RETRY_MIN      = [5, 15, 45];        // minutes before the next try, after the 1st, 2nd, 3rd failure
const RATE_MIN_MS    = 2 * 60000;          // a rate limit: back off this long at least…
const RATE_MAX_MS    = 10 * 60000;         // …and at most
const SWEEP_AGE      = '48 hours';         // a plan set still uploading after this is swept
const ZOOM_CENTS     = 10;                 // held for a zoom read (a few crops)
const ZOOM_DPI       = 250;
const START_NEW_MS   = 150000;             // a run starts no new sheet after this
const HARD_STOP_MS   = 270000;             // …and every call it made ends by this
const CALL_MAX_MS    = 230000;             // one call's budget, at most
const MIN_CALL_MS    = 60000;              // a call is not started with less time than this left
const HEARTBEAT_MS   = 30000;
const RENDER_MAX_MS  = 90000;              // a drawing, at most (the renderer's own limit)
const RENDER_MIN_MS  = 10000;              // a drawing is not started with less time than this for it (nor than the run's least call time)
const DEFAULT_WIDTH  = 2592;               // 36 × 24 in, when the first pass could not read the page box
const DEFAULT_HEIGHT = 1728;

// What a failed sheet says, in plain words (no sheet text, no API message).
const FAIL = {
  refused:       'The reader declined this sheet. You can try it again.',
  bad_request:   'The reader could not take this sheet. You can try it again.',
  invalid_json:  'What the reader sent back for this sheet could not be used. You can try it again.',
  gave_up:       'The reader could not finish this sheet after several tries. You can try it again.',
  too_much:      'This sheet holds more than the reader could finish. You can try it again.',
  stopped:       'Reading this sheet stopped part-way too many times. You can try it again.',
  blank:         'This sheet came out blank when it was drawn for reading, so it could not be read. You can try it again.',
  encrypted:     'This sheet\'s file is locked, so it could not be drawn for reading. Print it to PDF, add that as a plan set, and read it.',
  too_large:     'This sheet is too big to be drawn for reading.',
  render_failed: 'This sheet could not be drawn for reading (its PDF may be damaged).',
  no_bytes:      'This sheet\'s file could not be found, so it could not be read.',
  too_heavy:     'This sheet has too much drawn on it to be drawn for reading.',
  renderer_stopped: 'Drawing this sheet stopped the reader several times, so it could not be read.',
  not_saved:     'What was read from this sheet could not be saved. You can try it again.',
};

/**
 * Seams for the tests: the clock (ms), the renderer, the reader, the model
 * client (only to ask whether a key is there), the browser launch, timers
 * and chance (a rate limit's back-off), and the heartbeat's period.
 */
const _deps = {
  now: () => Date.now(),
  render: () => require('./plan-render'),
  read: () => require('./plan-read'),
  modelCall: () => require('./model-call'),
  launch: () => require('./pdf').launchBrowser,
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: t => clearTimeout(t),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: t => clearInterval(t),
  random: () => Math.random(),
  heartbeatMs: HEARTBEAT_MS,
};

const newToken = () => crypto.randomBytes(12).toString('hex');
const nyDay = ms => lib.nyDay(new Date(ms));
const int = v => { const n = Math.round(Number(v)); return Number.isFinite(n) ? n : null; };

// ── Claiming ──────────────────────────────────────────────────────────────

/**
 * Claim up to `limit` sheets in one statement: queued ones whose time has
 * come, of sets that are not paused (a daily-limit pause lifts the next New
 * York day), in companies whose reader is on and whose day is under its cap;
 * and any claim older than STALE, whatever its set (its held money settled
 * at full in the same statement; may_read says whether it may be read now,
 * else it is handed back). One sheet per set, the set with the fewest in
 * flight first, then the oldest; never past IN_FLIGHT_MAX in flight across
 * every run (soft: two runs at once may pass it by one); at most one scan
 * unless allowScan is false (then none); none of the companies in `skip`.
 * → the claimed rows.
 */
async function claim(sql, { token, limit, today, allowScan = true, skip = [] }) {
  const want = Math.max(0, Math.min(IN_FLIGHT_MAX, Math.floor(Number(limit)) || 0));
  if (!want) return [];
  // Companies this run takes no more of (their day is held by their own reads in flight).
  const skipCos = (Array.isArray(skip) ? skip : []).map(String);
  return sql`WITH live AS (
      SELECT count(*)::int AS n FROM mathis_plan_sheets
      WHERE status = 'reading' AND claimed_at > NOW() - ${STALE}::interval),
    cand AS (
      SELECT sh.id, sh.doc_id, sh.seq, sh.scan, ps.started_at, (sh.status = 'reading') AS stale, (sh.step = 'zoom') AS zoom,
             (coalesce(r.enabled, FALSE)
              AND (ps.paused_reason IS NULL OR (ps.paused_reason = 'daily_limit' AND ps.paused_day < ${today}::date))
              AND coalesce((SELECT sp.cents FROM mathis_plan_spend sp
                             WHERE sp.company_code = sh.company_code AND sp.day = ${today}::date), 0)
                  < coalesce(r.daily_cap_cents, 0)) AS may_read,
             (SELECT count(*) FROM mathis_plan_sheets o
               WHERE o.doc_id = sh.doc_id AND o.company_code = sh.company_code
                 AND o.status = 'reading' AND o.claimed_at > NOW() - ${STALE}::interval) AS set_live
      FROM mathis_plan_sheets sh
      JOIN mathis_plan_sets ps ON ps.doc_id = sh.doc_id AND ps.company_code = sh.company_code
      JOIN mathis_library_docs d ON d.id = sh.doc_id AND d.company_code = sh.company_code
      LEFT JOIN mathis_plan_reader r ON r.company_code = sh.company_code
      WHERE d.status = 'ready' AND d.kind = 'plans' AND ps.stage = 'ready'
        AND (${allowScan}::boolean OR NOT sh.scan)
        AND NOT (sh.company_code = ANY(${skipCos}::text[]))
        AND ((sh.status = 'reading' AND sh.claimed_at < NOW() - ${STALE}::interval)
          OR (sh.status = 'queued' AND (sh.next_try_at IS NULL OR sh.next_try_at <= NOW())))),
    ranked AS (
      SELECT c.*, row_number() OVER (PARTITION BY c.doc_id ORDER BY c.stale DESC, c.zoom DESC, c.seq) AS k
      FROM cand c WHERE c.may_read OR c.stale),
    firsts AS (
      SELECT r.*, row_number() OVER (PARTITION BY r.scan ORDER BY r.set_live, r.started_at NULLS LAST, r.doc_id) AS scan_nth
      FROM ranked r WHERE r.k = 1),
    pick AS (
      SELECT f.id FROM firsts f
      WHERE NOT f.scan OR f.scan_nth = 1
      ORDER BY f.set_live, f.started_at NULLS LAST, f.doc_id
      LIMIT greatest(0, least(${want}::int, ${IN_FLIGHT_MAX}::int - (SELECT n FROM live)))),
    lk AS (
      SELECT sh.id, sh.status AS was, sh.reserved_cents AS held FROM mathis_plan_sheets sh
      WHERE sh.id IN (SELECT id FROM pick)
      FOR UPDATE SKIP LOCKED),
    up AS (
      UPDATE mathis_plan_sheets sh SET status = 'reading', claim_token = ${token}, claimed_at = NOW(),
          attempts = sh.attempts + 1, reserved_cents = 0, reserved_day_cents = 0, reserve_day = NULL,
          cost_cents = CASE WHEN lk.was = 'reading' THEN coalesce(sh.cost_cents, 0) + lk.held ELSE sh.cost_cents END,
          updated_at = NOW()
      FROM lk
      WHERE sh.id = lk.id
        AND ((sh.status = 'queued' AND (sh.next_try_at IS NULL OR sh.next_try_at <= NOW()))
          OR (sh.status = 'reading' AND sh.claimed_at < NOW() - ${STALE}::interval))
      RETURNING sh.id, sh.doc_id, sh.company_code, sh.seq, sh.step, sh.mode, sh.verbatim, sh.attempts, sh.handbacks,
                sh.scan, sh.width_pt, sh.height_pt, sh.rotation, sh.text_words, sh.density, sh.part_count, sh.size_bytes,
                sh.sheet_number, sh.sheet_title, sh.project_title, lk.was, lk.held),
    settled AS (
      UPDATE mathis_plan_sets ps SET reserved_cents = greatest(0, ps.reserved_cents - x.held),
          spent_cents = ps.spent_cents + x.held, updated_at = NOW()
      FROM (SELECT doc_id, company_code, sum(held)::int AS held FROM up
             WHERE was = 'reading' AND held > 0 GROUP BY doc_id, company_code) x
      WHERE ps.doc_id = x.doc_id AND ps.company_code = x.company_code
      RETURNING ps.doc_id)
    SELECT up.*, c.may_read, (SELECT count(*) FROM settled)::int AS settled
    FROM up JOIN cand c ON c.id = up.id
    ORDER BY up.doc_id, up.seq`;
}

// ── Writes by the claim's token ───────────────────────────────────────────

/** Whether the sheet is still this claim's. */
async function stillMine(sql, sh) {
  const r = await sql`SELECT id FROM mathis_plan_sheets WHERE id = ${sh.id} AND company_code = ${sh.company_code}
    AND claim_token = ${sh.token}`;
  return r.length > 0;
}

/**
 * Back to the queue at once, unread, because of the clock (or a cap, or a
 * set that may not be read just now): the try is given back, HANDBACK_MAX
 * times. → whether it was still this claim's.
 */
async function handBack(sql, sh) {
  const r = await sql`UPDATE mathis_plan_sheets SET status = 'queued', claim_token = NULL, claimed_at = NULL,
      next_try_at = NOW(), handbacks = handbacks + 1,
      attempts = CASE WHEN handbacks + 1 > ${HANDBACK_MAX} THEN attempts ELSE greatest(0, attempts - 1) END,
      updated_at = NOW()
    WHERE id = ${sh.id} AND company_code = ${sh.company_code} AND claim_token = ${sh.token}
    RETURNING id`;
  return r.length > 0;
}

/**
 * Back to the queue, to be tried again after `delayMs`: giveBack returns the
 * try (a rate limit), mode sets the next read's mode ('tile'), why is a
 * plain note kept for whoever looks at the row. → whether it was still this
 * claim's.
 */
async function retryLater(sql, sh, { delayMs = 0, giveBack = false, mode = null, why = null } = {}) {
  const secs = Math.max(0, Math.round(Number(delayMs) / 1000) || 0);
  const r = await sql`UPDATE mathis_plan_sheets SET status = 'queued', claim_token = NULL, claimed_at = NULL,
      next_try_at = NOW() + make_interval(secs => ${secs}::int),
      attempts = CASE WHEN ${giveBack}::boolean THEN greatest(0, attempts - 1) ELSE attempts END,
      mode = coalesce(${mode}::text, mode), error = ${why}, updated_at = NOW()
    WHERE id = ${sh.id} AND company_code = ${sh.company_code} AND claim_token = ${sh.token}
    RETURNING id`;
  return r.length > 0;
}

/**
 * The sheet failed, with a plain sentence. A zoom read that fails only gives
 * up the zoom: the sheet keeps the record its first read landed. → whether
 * it was still this claim's.
 */
async function fail(sql, sh, message) {
  const r = sh.step === 'zoom'
    ? await sql`UPDATE mathis_plan_sheets SET status = 'read', step = 'read', zoomed = TRUE, claim_token = NULL, claimed_at = NULL,
          next_try_at = NULL, error = NULL, updated_at = NOW()
        WHERE id = ${sh.id} AND company_code = ${sh.company_code} AND claim_token = ${sh.token}
        RETURNING id`
    : await sql`UPDATE mathis_plan_sheets SET status = 'failed', claim_token = NULL, claimed_at = NULL, next_try_at = NULL,
          error = ${message}, updated_at = NOW()
        WHERE id = ${sh.id} AND company_code = ${sh.company_code} AND claim_token = ${sh.token}
        RETURNING id`;
  return r.length > 0;
}

/** Keep the claim fresh while a call is out. → whether it is still this claim's. */
async function touch(sql, sh) {
  const r = await sql`UPDATE mathis_plan_sheets SET claimed_at = NOW()
    WHERE id = ${sh.id} AND company_code = ${sh.company_code} AND claim_token = ${sh.token}
    RETURNING id`;
  return r.length > 0;
}

/** The sheet's file, put back together from its parts (null when it is gone or not this claim's). */
async function sheetBytes(sql, sh) {
  const n = Number(sh.part_count) || 0;
  const pieces = [];
  for (let k = 0; k < n; k++) {
    const r = await sql`SELECT translate(encode(p.bytes, 'base64'), chr(10), '') AS data
      FROM mathis_plan_sheet_parts p JOIN mathis_plan_sheets sh ON sh.id = p.sheet_id AND sh.company_code = p.company_code
      WHERE p.sheet_id = ${sh.id} AND p.company_code = ${sh.company_code} AND p.part_no = ${k} AND sh.claim_token = ${sh.token}`;
    if (!r[0]) return null;
    pieces.push(Buffer.from(String(r[0].data).replace(/\s+/g, ''), 'base64'));
  }
  const buf = Buffer.concat(pieces);
  return buf.length && (!sh.size_bytes || buf.length === Number(sh.size_bytes)) ? buf : null;
}

/** The sheet's preview picture, kept while the claim is this one's. */
async function savePreview(sql, sh, jpeg) {
  if (!Buffer.isBuffer(jpeg) || jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return false;
  const r = await sql`INSERT INTO mathis_plan_previews (sheet_id, company_code, bytes)
    SELECT sh.id, sh.company_code, decode(${jpeg.toString('base64')}, 'base64') FROM mathis_plan_sheets sh
    WHERE sh.id = ${sh.id} AND sh.company_code = ${sh.company_code} AND sh.claim_token = ${sh.token}
    ON CONFLICT (sheet_id) DO UPDATE SET bytes = EXCLUDED.bytes, created_at = NOW()
    RETURNING sheet_id`;
  return r.length > 0;
}

/** The record a zoom read starts from (null when gone or not this claim's). */
async function recordOf(sql, sh) {
  const r = await sql`SELECT record::text AS record_json FROM mathis_plan_sheets
    WHERE id = ${sh.id} AND company_code = ${sh.company_code} AND claim_token = ${sh.token} AND record IS NOT NULL`;
  if (!r[0]) return null;
  try { return JSON.parse(r[0].record_json); } catch { return null; }
}

// ── Money ─────────────────────────────────────────────────────────────────

/**
 * Hold `cents` for one call: first the company's day row, in one statement
 * that adds them only while the day stays within the company's cap; then
 * the set (and the sheet, which remembers what it holds and on which day),
 * in one statement that adds them only while spent + held + this stays
 * within the set's cap — letting go of the day's when that fails.
 * `dayCents` (at least `cents`): the most the call could cost, which the
 * day holds instead while it has room for that; in the day's last stretch
 * (or when it is more than the whole cap) it holds `cents`, as before. So the day passes its cap only by what calls held there at their
 * estimate cost beyond it.
 * → 'ok' | 'daily_limit' | 'set_limit' | 'gone' | 'busy' (not even `cents`
 * fits, but would were the company's reads in flight held at their
 * estimates: it waits for them to settle, no pause) — holdFor() also says
 * what the day holds.
 */
async function reserve(sql, sh, cents, day, dayCents) {
  const r = await holdFor(sql, sh, cents, day, dayCents);
  return r.held;
}

/** reserve(), with what the day row holds: → { held, dayHeld }. */
async function holdFor(sql, sh, cents, day, dayCents) {
  const c = Math.max(1, Math.ceil(Number(cents)) || 1);
  const w = Math.max(c, Math.ceil(Number(dayCents)) || 0);
  const co = sh.company_code;
  // The day row: the most the call could cost while the day has room for
  // that; in the day's last stretch (or when that is more than the whole
  // cap), the estimate, as when nothing more is known. Each in one statement
  // that adds it only while the day stays within the company's cap.
  const dayHold = async h => (await sql`INSERT INTO mathis_plan_spend (company_code, day, cents, updated_at)
    SELECT ${co}, ${day}::date, ${h}::int, NOW()
    WHERE ${h}::int <= coalesce((SELECT daily_cap_cents FROM mathis_plan_reader WHERE company_code = ${co}), 0)
    ON CONFLICT (company_code, day) DO UPDATE SET cents = mathis_plan_spend.cents + EXCLUDED.cents, updated_at = NOW()
      WHERE mathis_plan_spend.cents + EXCLUDED.cents
            <= coalesce((SELECT r.daily_cap_cents FROM mathis_plan_reader r WHERE r.company_code = EXCLUDED.company_code), 0)
    RETURNING cents`).length ? h : 0;
  let dayHeld = w > c ? await dayHold(w) : 0;
  if (!dayHeld) dayHeld = await dayHold(c);
  if (!dayHeld) {
    if (!(await stillMine(sql, sh))) return { held: 'gone', dayHeld: 0 };
    // Not even the estimate fits. Were the company's reads in flight held at
    // their estimates too, would it? Then what fills the day is their
    // margins, which they give back as they settle: this one waits ('busy',
    // no pause). Else the day's limit, as ever.
    const r = await sql`SELECT
        coalesce((SELECT sp.cents FROM mathis_plan_spend sp WHERE sp.company_code = ${co} AND sp.day = ${day}::date), 0)
        - coalesce((SELECT sum(greatest(0, o.reserved_day_cents - o.reserved_cents)) FROM mathis_plan_sheets o
            WHERE o.company_code = ${co} AND o.reserve_day = ${day}::date AND o.reserved_day_cents > 0 AND o.status = 'reading'
              AND o.claimed_at > NOW() - ${STALE}::interval), 0)
        + ${c} <= coalesce((SELECT daily_cap_cents FROM mathis_plan_reader WHERE company_code = ${co}), 0) AS wait,
      EXISTS (SELECT 1 FROM mathis_plan_sheets o
            WHERE o.company_code = ${co} AND o.reserve_day = ${day}::date AND o.reserved_day_cents > o.reserved_cents
              AND o.status = 'reading' AND o.claimed_at > NOW() - ${STALE}::interval) AS margins`;
    return { held: r[0] && r[0].wait && r[0].margins ? 'busy' : 'daily_limit', dayHeld: 0 };
  }

  const held = await sql`WITH st AS (
      UPDATE mathis_plan_sets ps SET reserved_cents = ps.reserved_cents + ${c},
          paused_day = CASE WHEN ps.paused_reason = 'daily_limit' THEN NULL ELSE ps.paused_day END,
          paused_reason = CASE WHEN ps.paused_reason = 'daily_limit' THEN NULL ELSE ps.paused_reason END,
          updated_at = NOW()
      WHERE ps.company_code = ${co}
        AND ps.doc_id = (SELECT x.doc_id FROM mathis_plan_sheets x
                          WHERE x.id = ${sh.id} AND x.company_code = ${co} AND x.claim_token = ${sh.token})
        AND ps.spent_cents + ps.reserved_cents + ${c} <= coalesce(ps.cap_cents, 0)
      RETURNING ps.doc_id),
    me AS (
      UPDATE mathis_plan_sheets x SET reserved_cents = x.reserved_cents + ${c}, reserved_day_cents = x.reserved_day_cents + ${dayHeld},
          reserve_day = ${day}::date, updated_at = NOW()
      WHERE x.id = ${sh.id} AND x.company_code = ${co} AND x.claim_token = ${sh.token} AND EXISTS (SELECT 1 FROM st)
      RETURNING x.id)
    SELECT (SELECT count(*) FROM st)::int AS st, (SELECT count(*) FROM me)::int AS me`;
  const st = Number(held[0] && held[0].st), me = Number(held[0] && held[0].me);
  if (st && me) return { held: 'ok', dayHeld };
  await releaseDay(sql, co, day, dayHeld);
  if (st) {
    // The set's was held but the sheet slipped away in between: let it go too.
    await sql`UPDATE mathis_plan_sets SET reserved_cents = greatest(0, reserved_cents - ${c}), updated_at = NOW()
      WHERE company_code = ${co} AND doc_id = ${sh.doc_id}`;
    return { held: 'gone', dayHeld: 0 };
  }
  return { held: (await stillMine(sql, sh)) ? 'set_limit' : 'gone', dayHeld: 0 };
}

async function releaseDay(sql, co, day, cents) {
  await sql`UPDATE mathis_plan_spend SET cents = greatest(0, cents - ${cents}), updated_at = NOW()
    WHERE company_code = ${co} AND day = ${day}::date`;
}

/**
 * Settle what one call held (`held` cents on the set, `heldDay` on the day
 * row of `day`, `held` when not given) to what it cost (`cents`; for a call
 * whose cost is not known pass `held`, and `centsDay` = `heldDay` so the day
 * keeps all it held; `centsDay` is `cents` when not given). The day row
 * always takes the difference — the
 * money is real whatever became of the sheet. The set and the sheet do only
 * while the claim is still this one's (a claim taken over was settled at
 * full then). tokensIn/Out are added to the sheet's counts.
 */
async function settle(sql, sh, { held, heldDay, cents, centsDay, day, tokensIn = 0, tokensOut = 0 }) {
  const h = Math.max(0, Math.ceil(Number(held)) || 0);
  const c = Math.max(0, Math.ceil(Number(cents)) || 0);
  const hd = heldDay == null ? h : Math.max(0, Math.ceil(Number(heldDay)) || 0);
  const cd = centsDay == null ? c : Math.max(0, Math.ceil(Number(centsDay)) || 0);
  const co = sh.company_code;
  await sql`WITH me AS (
      UPDATE mathis_plan_sheets x SET reserved_cents = greatest(0, x.reserved_cents - ${h}),
          reserved_day_cents = greatest(0, x.reserved_day_cents - ${hd}),
          cost_cents = coalesce(x.cost_cents, 0) + ${c},
          tokens_in = coalesce(x.tokens_in, 0) + ${Math.max(0, int(tokensIn) || 0)},
          tokens_out = coalesce(x.tokens_out, 0) + ${Math.max(0, int(tokensOut) || 0)},
          updated_at = NOW()
      WHERE x.id = ${sh.id} AND x.company_code = ${co} AND x.claim_token = ${sh.token} AND x.reserved_cents >= ${h}
      RETURNING x.doc_id),
    st AS (
      UPDATE mathis_plan_sets ps SET reserved_cents = greatest(0, ps.reserved_cents - ${h}),
          spent_cents = ps.spent_cents + ${c}, updated_at = NOW()
      FROM me WHERE ps.doc_id = me.doc_id AND ps.company_code = ${co}
      RETURNING ps.doc_id)
    UPDATE mathis_plan_spend sp SET cents = greatest(0, sp.cents + ${cd} - ${hd}), updated_at = NOW()
    WHERE sp.company_code = ${co} AND sp.day = ${day}::date AND (SELECT count(*) FROM st) >= 0
    RETURNING sp.cents`;
}

/** Pause the sheet's set: 'daily_limit' (on `day`) or 'set_limit'. */
async function pauseSet(sql, sh, reason, day) {
  await sql`UPDATE mathis_plan_sets ps SET paused_reason = ${reason},
      paused_day = ${reason === 'daily_limit' ? day : null}::date, updated_at = NOW()
    WHERE ps.company_code = ${sh.company_code} AND ps.doc_id = ${sh.doc_id}
      AND (ps.paused_reason IS NULL OR ps.paused_reason <> 'paused')`;
}

// ── Housekeeping ──────────────────────────────────────────────────────────

/**
 * Every company's plan sets still 'uploading' SWEEP_AGE after they were
 * started (nobody came back to finish them): deleted with their sheets and
 * bytes (everything cascades). → how many.
 */
async function sweepUploads(sql) {
  const r = await sql`DELETE FROM mathis_library_docs
    WHERE kind = 'plans' AND status = 'uploading' AND created_at < NOW() - ${SWEEP_AGE}::interval
    RETURNING id, company_code`;
  if (r.length) console.info(`[plan-reader] swept ${r.length} plan set upload(s) left unfinished for two days.`);
  return r.length;
}

/** Whether a run at `ms` sweeps (the first run of each hour). */
const sweepDue = ms => new Date(ms).getUTCMinutes() < 5;

/**
 * The set's index written again from its sheets as they stand (which were
 * read from their pictures), after a record of it landed. One at a time per
 * set in a run: a call while one is being written makes that one go round
 * once more when it is done, so the last write always follows the last
 * record. A failure is logged; the next record writes it again.
 */
function reindex(run, sh) {
  const key = `${sh.company_code} ${Number(sh.doc_id)}`;
  const busy = run.reindex.get(key);
  if (busy) { busy.again = true; return busy.done; }
  const job = { again: false, done: null };
  job.done = (async () => {
    try {
      do {
        job.again = false;
        try { await plans.refreshIndex(run.sql, sh.company_code, Number(sh.doc_id)); }
        catch (err) { console.error('[plan-reader] index not rewritten for set', String(sh.doc_id), (err && err.code) || ''); }
      } while (job.again);
    } finally { run.reindex.delete(key); }
  })();
  run.reindex.set(key, job);
  return job.done;
}

// ── One run ───────────────────────────────────────────────────────────────

/** Whether the reader has a key to call with (a missing one pauses all reading, spending nothing). */
function readerReady(d) {
  try { d.modelCall().client(); return true; }
  catch (err) { if (err && err.reason === 'not_configured') return false; throw err; }
}

const sumUsage = (usage, f) => (Array.isArray(usage) ? usage : []).reduce((n, u) => n + (Number(u && u[f]) || 0), 0);
const tokensOf = usage => ({
  tokensIn: sumUsage(usage, 'input') + sumUsage(usage, 'cacheRead') + sumUsage(usage, 'cacheWrite'),
  tokensOut: sumUsage(usage, 'output'),
});

function log(sh, what) {
  console.info(`[plan-reader] company ${sh.company_code}, set ${String(sh.doc_id)}, sheet ${Number(sh.seq)}: ${what}`);
}

/** Why a drawing was not started: too late in the run for a call to follow it. */
function lateError() {
  const e = new Error('too late in the run to draw');
  e.late = true;
  return e;
}

/**
 * One render at a time in this run, on the run's one browser (opened at the
 * first, and again should it die). A drawing costs nothing but time, and is
 * held to the run's clock: none starts once no paid call could follow it
 * (lateForCall), and each is given only the time that leaves room for the
 * call (timeoutMs, at most RENDER_MAX_MS) — else it throws err.late, as it
 * does when a drawing runs out of a limit the clock cut short (the sheet is
 * not to blame). fn gets (renderer, timeoutMs).
 */
function renderOne(run, fn) {
  const go = run.renderTail.then(async () => {
    if (lateForCall(run)) throw lateError();
    const timeoutMs = Math.min(RENDER_MAX_MS, run.stopAt - run.d.now() - run.minCallMs);
    if (!(timeoutMs > 0) || timeoutMs < Math.min(RENDER_MIN_MS, run.minCallMs)) throw lateError();
    if (run.renderer && run.renderer.dead) {
      const old = run.renderer;
      run.renderer = null;
      try { await old.close(); } catch { /* already gone */ }
    }
    if (!run.renderer) {
      const launch = run.d.launch ? run.d.launch() : undefined;
      run.renderer = await run.d.render().openRenderer(launch ? { launch } : {});
      run.out.browsers++;
    }
    try { return await fn(run.renderer, timeoutMs); }
    catch (err) {
      if (err && err.reason === 'timeout' && timeoutMs < RENDER_MAX_MS) throw lateError();
      throw err;
    }
  });
  run.renderTail = go.then(() => {}, () => {});
  return go;
}

/** A sheet not drawn because the run's time is up: back to the queue, its try given back. */
async function tooLate(run, sh) {
  run.stopNew = true;
  await handBack(run.sql, sh);
  run.out.handedBack++;
}

const RENDER_FAILS = new Set(['blank', 'encrypted', 'too_large', 'render_failed']);

/** A drawing that went wrong: a sheet's own problem fails it; a time-out tries later; anything else is ours (hand back, stop). */
async function renderFailed(run, sh, err) {
  const reason = err && err.reason;
  if (err && err.late) return tooLate(run, sh);
  if (err && err.browserGone) {
    // Chromium died. Start no more this run; the next drawing opens a new
    // browser. A sheet that found it already gone is not to blame (back to
    // the queue, its try given back); the sheet being drawn when it died
    // most likely is (its memory): its try counts, and after the last it
    // fails in plain words.
    run.stopNew = true;
    if (err.before) {
      await handBack(run.sql, sh);
      run.out.handedBack++;
      log(sh, 'the renderer had stopped before it was drawn: handed back');
      return;
    }
    return backoff(run, sh, 'the renderer stopped while it was drawn', FAIL.renderer_stopped);
  }
  if (RENDER_FAILS.has(reason)) {
    await fail(run.sql, sh, reason === 'too_large' && err.heavy ? FAIL.too_heavy : FAIL[reason]);
    run.out.failed++;
    log(sh, `could not be drawn (${reason})`);
    return;
  }
  if (reason === 'timeout') return backoff(run, sh, 'drawing it timed out');
  // The browser itself: not the sheet's fault. Give the try back, start no
  // more this run, and open a fresh browser next time.
  console.error('[plan-reader] the renderer failed:', (err && err.message) || String(err));
  run.stopNew = true;
  if (run.renderer) { const r = run.renderer; run.renderer = null; try { await r.close(); } catch { /* gone */ } }
  await handBack(run.sql, sh);
  run.out.handedBack++;
}

/** Try again after RETRY_MIN, or fail once MAX_ATTEMPTS tries are used. */
async function backoff(run, sh, why, failWith = FAIL.gave_up) {
  const n = Number(sh.attempts) || 1;
  if (n >= MAX_ATTEMPTS) {
    await fail(run.sql, sh, failWith);
    run.out.failed++;
    log(sh, `failed after ${n} tries (${why})`);
    return;
  }
  const min = RETRY_MIN[Math.min(RETRY_MIN.length - 1, Math.max(0, n - 1))];
  await retryLater(run.sql, sh, { delayMs: min * 60000, why });
  run.out.retried++;
  log(sh, `${why}; trying again in ${min} minutes`);
}

/** Back to the queue at once, the try counted (a paid call the clock cut off, or tile mode next). */
async function again(run, sh, why, mode = null, failWith = FAIL.gave_up) {
  if ((Number(sh.attempts) || 1) >= MAX_ATTEMPTS) {
    await fail(run.sql, sh, failWith);
    run.out.failed++;
    log(sh, `failed (${why})`);
    return;
  }
  await retryLater(run.sql, sh, { delayMs: 0, mode, why });
  run.out.retried++;
  log(sh, `${why}; queued again${mode ? ` in ${mode} mode` : ''}`);
}

/**
 * Hold the money, make the call under a heartbeat and the run's clock, and
 * settle. → { result } | { error, why } | { held: 'daily_limit'|'set_limit'|'gone' }.
 */
async function paidCall(run, sh, cents, call, dayCents = cents) {
  const { sql, d } = run;
  const day = nyDay(d.now());
  const { held, dayHeld } = await holdFor(sql, sh, cents, day, dayCents);
  if (held !== 'ok') return { held };
  const ac = new AbortController();
  let why = null;
  const hb = d.setInterval(() => {
    touch(sql, sh).then(mine => { if (!mine && !why) { why = 'gone'; ac.abort(); } }, () => {});
  }, d.heartbeatMs);
  const clock = d.setTimeout(() => { if (!why) { why = 'clock'; ac.abort(); } }, Math.max(0, run.stopAt - d.now()));
  const budgetMs = Math.max(1000, Math.min(CALL_MAX_MS, run.stopAt - d.now()));
  let result = null, error = null;
  try { result = await call({ budgetMs, signal: ac.signal }); }
  catch (err) { error = err || new Error('failed'); }
  finally { d.clearInterval(hb); d.clearTimeout(clock); }
  // What it cost: from the stream's usage; a call cut off settles at all it held.
  let cost;
  if (result) cost = result.costKnown === false ? NaN : Number(result.costCents);
  else if (why || error.costKnown === false) cost = NaN;
  else cost = Number(error.costCents);
  const known = Number.isFinite(cost) && cost >= 0;
  const usage = result ? result.usage : error && error.usage;
  await settle(sql, sh, {
    held: cents, heldDay: dayHeld, cents: known ? cost : cents, centsDay: known ? cost : dayHeld, day, ...tokensOf(usage),
  });
  run.out.cents += known ? Math.ceil(cost) : cents;
  return { result, error, why, budgetMs, cents: known ? Math.ceil(cost) : cents };
}

/** What a failed call means for the sheet (PLAN 4.7's table). */
async function callFailed(run, sh, r, mode) {
  const err = r.error || {};
  const reason = err.reason || 'failed';
  if (r.why === 'gone') { run.out.gone++; log(sh, 'gone while it was read (deleted, or taken over); nothing written'); return; }
  if (r.why === 'clock') { run.stopNew = true; return again(run, sh, 'cut off by the run\'s clock'); }
  switch (reason) {
    case 'rate_limited': {
      run.stopNew = true;
      const wait = Number(err.retryAfterMs) > 0 ? Number(err.retryAfterMs) : RATE_MIN_MS + run.d.random() * (RATE_MAX_MS - RATE_MIN_MS);
      const delayMs = Math.min(RATE_MAX_MS, Math.max(RATE_MIN_MS, wait));
      await retryLater(run.sql, sh, { delayMs, giveBack: true, why: 'rate limited' });
      run.out.retried++;
      log(sh, `rate limited; trying again in ${Math.round(delayMs / 60000)} minutes`);
      return;
    }
    case 'not_configured':
      run.stopNew = true;
      await handBack(run.sql, sh);
      run.out.handedBack++;
      log(sh, 'no API key: handed back');
      return;
    case 'max_tokens':
    case 'time_budget':
      if (reason === 'time_budget' && r.budgetMs < CALL_MAX_MS) return again(run, sh, 'the run\'s time ran out', null, FAIL.too_much);
      if (mode === 'whole') return again(run, sh, `${reason === 'max_tokens' ? 'too long an answer' : 'out of time'} reading it whole`, 'tile', FAIL.too_much);
      return backoff(run, sh, `${reason} in tile mode`, FAIL.too_much);
    case 'refused':
    case 'bad_request':
    case 'invalid_json':
      await fail(run.sql, sh, FAIL[reason]);
      run.out.failed++;
      log(sh, `failed (${reason})`);
      return;
    default:
      return backoff(run, sh, reason === 'timeout' ? 'timed out' : `${reason}`);
  }
}

/** A cap that held nothing: the sheet back to the queue, its set paused (or, 'busy', only waiting). */
async function capped(run, sh, held) {
  if (held === 'gone') { run.out.gone++; log(sh, 'gone before its call; nothing spent'); return; }
  if (held === 'busy') {
    // The company's reads in flight hold the rest of today's limit: take no
    // more of this company's sheets this run (they settle as they end); the
    // set is not paused, and other companies' sheets are still taken.
    run.busy.add(String(sh.company_code));
    await handBack(run.sql, sh);
    run.out.handedBack++;
    log(sh, 'waiting: the company\'s reads in flight hold the rest of today\'s limit');
    return;
  }
  await handBack(run.sql, sh);
  await pauseSet(run.sql, sh, held, nyDay(run.d.now()));
  run.out.handedBack++;
  run.out.paused++;
  log(sh, held === 'daily_limit' ? 'paused: the company\'s daily limit' : 'paused: the set\'s limit');
}

/** Too late in the run to start a paid call (past START_NEW_MS, under MIN_CALL_MS left, or told to stop). */
const lateForCall = run => run.stopNew || run.d.now() >= run.startBy || run.stopAt - run.d.now() < run.minCallMs;

/** Read one claimed sheet (its first read, or again). */
async function readOne(run, sh) {
  const { sql, d } = run;
  const pr = d.read();
  const pdf = await sheetBytes(sql, sh);
  if (!pdf) {
    if (!(await stillMine(sql, sh))) { run.out.gone++; return; }
    await fail(sql, sh, FAIL.no_bytes);
    run.out.failed++;
    return;
  }
  const widthPt = Number(sh.width_pt) || DEFAULT_WIDTH, heightPt = Number(sh.height_pt) || DEFAULT_HEIGHT;
  let render;
  try {
    render = await renderOne(run, (r, timeoutMs) => r.renderSheet({ pdf, rotation: Number(sh.rotation) || 0, widthPt, heightPt, timeoutMs }));
    run.out.rendered++;
  } catch (err) { return renderFailed(run, sh, err); }
  if (render && render.preview) await savePreview(sql, sh, render.preview).catch(() => false);
  if (render && render.blank) {
    await fail(sql, sh, FAIL.blank);
    run.out.failed++;
    return;
  }
  const estWords = render && render.density ? Number(render.density.estWords) : NaN;
  const density = Number.isFinite(estWords) ? Math.round(estWords) : null;
  const scan = Boolean(sh.scan || (render && render.imageOnly));
  // Whole or a quarter at a time, as the reader's own estimate decides from
  // the sheet's words and drawn density (scans and dense sheets by tiles); a
  // whole read that ran out of tokens is read by tiles. The money held is
  // that read's estimate.
  const row = { width_pt: widthPt, height_pt: heightPt, text_words: sh.text_words, density, scan };
  const auto = plans.estimateFull(pr, row);
  const words = (Number(sh.text_words) || 0) + (density || 0);
  const mode = sh.mode === 'tile' ? 'tile' : (auto.mode || (scan || words > Number(pr.TILE_MODE_WORDS || 2500) ? 'tile' : 'whole'));
  const cents = Math.max(1, mode === 'tile' && auto.mode !== 'tile' ? plans.estimateOf(pr, row, { tile: true }) : auto.cents);
  // What the company's day holds for it: the most this read could cost.
  const worst = worstOf(pr, { render, mode });
  // No paid call starts past START_NEW_MS (the drawing, which costs nothing, is let go).
  if (lateForCall(run)) {
    run.stopNew = true;
    await handBack(sql, sh);
    run.out.handedBack++;
    return;
  }
  const r = await paidCall(run, sh, cents, ({ budgetMs, signal }) => pr.readSheet({
    render,
    sheet: { seq: Number(sh.seq), number: sh.sheet_number || null, title: sh.sheet_title || null, project: sh.project_title || null },
    mode, verbatim: Boolean(sh.verbatim), budgetMs, signal,
  }), Math.max(cents, worst));
  render = null;
  if (r.held) return capped(run, sh, r.held);
  if (!r.result) return callFailed(run, sh, r, mode);
  if (r.why === 'gone') { run.out.gone++; return; }
  const record = typeof pr.scrubRecord === 'function' ? pr.scrubRecord(r.result.record) : r.result.record;
  let zoomNext = false;
  try { zoomNext = (pr.zoomItems(record) || []).length > 0; } catch { zoomNext = false; }
  let landed;
  try {
    landed = await plans.landRecord(sql, sh.company_code, {
      sheetId: Number(sh.id), token: sh.token, record, version: pr.RECORD_VERSION, mode, density,
      verbatim: Boolean(sh.verbatim), zoomNext,
    });
  } catch (err) { return notSaved(run, sh, err); }
  if (!landed.landed) { run.out.gone++; log(sh, 'gone or taken over before its record landed; nothing written'); return; }
  run.out.read++;
  log(sh, `read (${mode}${sh.verbatim ? ', word for word' : ''}) for ${r.cents} cents${zoomNext ? '; a zoom read follows' : ''}`);
  await reindex(run, sh);
}

/** The most a read (or, with crops, a zoom read) could cost, from the reader; the estimate when it cannot say. */
function worstOf(pr, o) {
  try {
    const w = typeof pr.worstCents === 'function' ? Math.ceil(Number(pr.worstCents(o))) : NaN;
    return Number.isFinite(w) && w > 0 ? w : 0;
  } catch { return 0; }
}

/**
 * A record the database would not take (paid for, but not saved): the claim
 * is ended here, never left to go stale and be read — and paid for — again
 * by the run that takes it over. A first read fails in plain words (a person
 * can read it again); a zoom is given up and the record it started from
 * stays. The error's own text is not logged (it can quote the record).
 */
async function notSaved(run, sh, err) {
  console.error(`[plan-reader] company ${sh.company_code}, set ${String(sh.doc_id)}, sheet ${Number(sh.seq)}: its record could not be saved`
    + ` (${(err && err.code) || 'error'})`);
  await fail(run.sql, sh, FAIL.not_saved);
  if (sh.step !== 'zoom') run.out.failed++;
}

/** The small second read of a sheet's unsure spots, from crops of them. */
async function zoomOne(run, sh) {
  const { sql, d } = run;
  const pr = d.read();
  const record = await recordOf(sql, sh);
  if (!record) {
    if (await stillMine(sql, sh)) await fail(sql, sh, null);
    else run.out.gone++;
    return;
  }
  let items = [];
  try { items = pr.zoomItems(record) || []; } catch { items = []; }
  const land = async rec => {
    let landed;
    try {
      landed = await plans.landRecord(sql, sh.company_code, {
        sheetId: Number(sh.id), token: sh.token, record: rec, version: pr.RECORD_VERSION, mode: sh.mode || null,
        density: sh.density == null ? null : Number(sh.density), verbatim: Boolean(sh.verbatim), zoomNext: false,
      });
    } catch (err) { await notSaved(run, sh, err); await reindex(run, sh); return false; }
    if (!landed.landed) { run.out.gone++; return false; }
    await reindex(run, sh);
    return true;
  };
  if (!items.length) { await land(record); return; }
  const pdf = await sheetBytes(sql, sh);
  if (!pdf) { if (await stillMine(sql, sh)) await fail(sql, sh, null); else run.out.gone++; return; }
  let crops;
  try {
    crops = await renderOne(run, (r, timeoutMs) => r.renderCrops({
      pdf, rotation: Number(sh.rotation) || 0, boxes: items.map(i => i.box), dpi: ZOOM_DPI, timeoutMs,
    }));
  } catch (err) {
    if (err && (err.late || err.browserGone)) return renderFailed(run, sh, err);
    if (err && (RENDER_FAILS.has(err.reason) || err.reason === 'timeout')) { await fail(sql, sh, null); await reindex(run, sh); return; }
    return renderFailed(run, sh, err);
  }
  if (lateForCall(run)) { run.stopNew = true; await handBack(sql, sh); run.out.handedBack++; return; }
  const r = await paidCall(run, sh, ZOOM_CENTS, ({ budgetMs, signal }) => pr.zoomRead({ crops, items, budgetMs, signal }),
    Math.max(ZOOM_CENTS, worstOf(pr, { crops })));
  if (r.held) return capped(run, sh, r.held);
  if (!r.result) {
    const reason = r.error && r.error.reason;
    if (r.why === 'gone') { run.out.gone++; return; }
    if (r.why === 'clock' || reason === 'rate_limited' || reason === 'not_configured') return callFailed(run, sh, r, 'zoom');
    if (['timeout', 'unavailable', 'truncated', 'failed'].includes(reason || 'failed')) return backoff(run, sh, `zoom ${reason || 'failed'}`);
    await fail(sql, sh, null);   // the zoom is given up; the record stays
    log(sh, `zoom read given up (${reason})`);
    await reindex(run, sh);
    return;
  }
  const fixed = pr.applyZoom(record, (r.result && r.result.fixes) || []);
  const clean = typeof pr.scrubRecord === 'function' ? pr.scrubRecord(fixed) : fixed;
  if (await land(clean)) { run.out.zoomed++; log(sh, `zoom read for ${r.cents} cents`); }
}

/** One claimed sheet, whatever it needs. Never throws: what goes wrong of ours leaves the claim to go stale. */
async function processSheet(run, sh) {
  try {
    if (!sh.may_read) {
      // A claim taken over whose set may not be read just now (paused, the
      // reader off, the day's limit): back to the queue, unread.
      await handBack(run.sql, sh);
      run.out.handedBack++;
      return;
    }
    if (Number(sh.attempts) > MAX_ATTEMPTS) {
      await fail(run.sql, sh, FAIL.stopped);
      run.out.failed++;
      return;
    }
    if (run.d.now() >= run.startBy || run.d.now() >= run.stopAt) {
      run.stopNew = true;
      await handBack(run.sql, sh);
      run.out.handedBack++;
      return;
    }
    if (sh.step === 'zoom') await zoomOne(run, sh);
    else await readOne(run, sh);
  } catch (err) {
    run.out.errors++;
    console.error(`[plan-reader] company ${sh.company_code}, set ${String(sh.doc_id)}, sheet ${Number(sh.seq)} stopped:`,
      (err && err.message) || String(err));
  }
}

/**
 * One run of the reader: the switch first (nothing at all when it is off),
 * the hourly sweep, then sheets claimed and read until START_NEW_MS, every
 * call ending by HARD_STOP_MS. A run that finds nothing queued opens no
 * browser. → what it did (counts, and cents for the log only).
 * opts (for tests): deps, sweep (force it on or off), startNewMs, hardStopMs,
 * minCallMs.
 */
async function runQueue(sql, opts = {}) {
  const d = { ..._deps, ...(opts.deps || {}) };
  const out = {
    off: false, notConfigured: false, claimed: 0, read: 0, zoomed: 0, failed: 0, retried: 0, handedBack: 0,
    paused: 0, gone: 0, swept: 0, rendered: 0, browsers: 0, errors: 0, cents: 0,
  };
  if (!lib.planReaderEnvOn()) return { ...out, off: true };
  const t0 = d.now();
  if (opts.sweep != null ? opts.sweep : sweepDue(t0)) {
    try { out.swept = await sweepUploads(sql); }
    catch (err) { console.error('[plan-reader] sweep failed:', (err && err.message) || ''); }
  }
  if (!readerReady(d)) {
    console.error('[plan-reader] no API key is set for the reader: nothing was read.');
    return { ...out, notConfigured: true };
  }
  const run = {
    sql, d, out, t0, startBy: t0 + (opts.startNewMs || START_NEW_MS), stopAt: t0 + (opts.hardStopMs || HARD_STOP_MS),
    minCallMs: opts.minCallMs != null ? Number(opts.minCallMs) : MIN_CALL_MS,
    stopNew: false, scanTaken: false, renderer: null, renderTail: Promise.resolve(), reindex: new Map(), busy: new Set(),
  };
  const inFlight = new Set();
  try {
    for (;;) {
      const room = IN_FLIGHT_MAX - inFlight.size;
      let got = 0;
      if (!run.stopNew && d.now() < run.startBy && d.now() < run.stopAt && room > 0) {
        const tok = newToken();
        let rows = [];
        try {
          rows = await claim(sql, { token: tok, limit: room, today: nyDay(d.now()), allowScan: !run.scanTaken, skip: [...run.busy] });
        } catch (err) {
          // The database hiccupped: take nothing more, but see the sheets in flight through.
          console.error('[plan-reader] could not claim sheets:', (err && err.message) || '');
          out.errors++;
          run.stopNew = true;
        }
        got = rows.length;
        for (const row of rows) {
          if (row.scan) run.scanTaken = true;
          out.claimed++;
          const p = processSheet(run, { ...row, token: tok }).finally(() => inFlight.delete(p));
          inFlight.add(p);
        }
      }
      if (!inFlight.size) break;
      if (!got || inFlight.size >= IN_FLIGHT_MAX || run.stopNew || d.now() >= run.startBy) await Promise.race(inFlight);
    }
  } finally {
    if (run.renderer) { try { await run.renderer.close(); } catch { /* already gone */ } }
  }
  return out;
}

module.exports = {
  runQueue, claim, reserve, holdFor, settle, handBack, retryLater, fail, touch, pauseSet, sweepUploads, sweepDue,
  sheetBytes, savePreview, recordOf, stillMine, newToken,
  IN_FLIGHT_MAX, STALE, MAX_ATTEMPTS, HANDBACK_MAX, RETRY_MIN, RATE_MIN_MS, RATE_MAX_MS, SWEEP_AGE, ZOOM_CENTS,
  START_NEW_MS, HARD_STOP_MS, CALL_MAX_MS, MIN_CALL_MS, RENDER_MAX_MS, RENDER_MIN_MS, FAIL,
  _deps,
};
