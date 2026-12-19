'use strict';
/**
 * The Scheduler board's rows (PR 3, G3): which jobs and customers a section
 * of the board shows. The write is scheduler.html's own (setBoardRows), in
 * process as the confirming login:
 *
 *   sched.board-rows   PATCH /api/data/fct_scheduler_rows  { fields: { '<division>::<jobId>': 'show'|'hide' } }
 *
 * PATCH merges the one key into the stored object, so two schedulers picking
 * different rows keep both. The first pick a company ever makes has no object
 * to merge into: the Scheduler page writes it whole, and a card is refused
 * until then. A row with crew booked from today on is never taken off: the
 * board never hides a crew (dropBoardRow).
 *
 * Who: a Scheduler login (hasDivisionAccess 'scheduler', as the data
 * handler's key rule), never a sales one. Filed under the division
 * 'scheduler'. A card names the job and the division: nothing else of it.
 */

const policy = require('../policy');
const R = require('../resolve');
const { invoke } = require('../invoke');
const officeTime = require('../../report-schedule-time');
const C = require('./common');

const { txt } = C;
const rowsOf = r => (Array.isArray(r) ? r : (r && r.rows) || []);
const DIVISION = 'scheduler';
const ROWS_KEY = 'fct_scheduler_rows';
const ASSIGN_KEY = 'fct_scheduler_assignments';
// scheduler.html PICK_DIVISIONS: these sections show only what was ticked.
const PICK_DIVISIONS = new Set(['dust', 'trucking']);
const DIV_TITLES = { turf: 'Turf', paving: 'Paving', kiewit: 'Pinetree', mansio: 'Mansio', dust: 'Dust Control', ees: 'EES', trucking: 'Trucking' };
const BOARD_DIVISIONS = Object.keys(DIV_TITLES);
const DIV_WORDS = { turf: ['turf'], paving: ['paving'], kiewit: ['pinetree', 'kiewit'], mansio: ['mansio'], dust: ['dust'], ees: ['ees'], trucking: ['trucking'] };

const TOOLS = [
  {
    name: 'propose_board_row', kind: 'sched.board-rows', family: 'scheduler-board', verb: 'edit', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare putting a job (or a Dust Control or Trucking customer) on the Scheduler board, or taking it off, for the user to confirm. A row with crew booked from today on cannot be taken off.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      job: { type: 'string', maxLength: 200, description: 'The job or customer, by name as the user said it, or a choice\'s text from an earlier question.' },
      division: { type: 'string', enum: BOARD_DIVISIONS, description: 'Only when the user named the section: turf, paving, kiewit (Pinetree), mansio, dust, ees or trucking.' },
      on: { type: 'boolean', description: 'true: show it on the board; false: take it off.' },
    }, required: ['job', 'on'] }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

function boardPolicy(authz, division) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (division !== DIVISION) return { ok: false, tier: 'none', reason: 'The board\'s rows are the Scheduler\'s.' };
  if (authz.isPlatformAdmin) return { ok: true, tier: 'platform' };
  const l = policy.levelIn(authz, DIVISION);
  // The page opens on an explicit Scheduler role (scheduler.html hasAccess).
  const own = authz.divisionRoles && typeof authz.divisionRoles === 'object' ? authz.divisionRoles[DIVISION] : null;
  if (!l || l === 'no_access' || !own || own === 'no_access') return { ok: false, tier: 'none', reason: 'You do not have access to the Scheduler.' };
  if (l === 'sales') return { ok: false, tier: 'sales', reason: 'A sales login does not change the Scheduler board.' };
  return { ok: true, tier: l };
}

// ── Reading ─────────────────────────────────────────────────────────────────

const rowKey = (division, id) => `${division}::${id}`;
const divTitle = d => DIV_TITLES[d] || txt(d);

async function readValue(sql, co, key) {
  const r = await sql`SELECT value FROM app_data WHERE key = ${`${co}:${key}`}`;
  const v = (rowsOf(r)[0] || {}).value;
  return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

/** The board's jobs and the trucking hauls it books, as the Scheduler page reads them. */
async function readBoard(ctx, today) {
  const r = await invoke('scheduler/board', { method: 'GET', query: { today }, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.jobs)) return { error: C.answerWords(r.body, 'The Scheduler board could not be read.'), status: r.status };
  return {
    jobs: r.body.jobs.filter(j => j && j.id != null && BOARD_DIVISIONS.includes(j.division))
      .map(j => ({ division: j.division, id: String(j.id), name: txt(j.name).trim(), jobNumber: txt(j.jobNumber).trim() })),
    hauls: r.body.truckingAssignments && typeof r.body.truckingAssignments === 'object' ? r.body.truckingAssignments : {},
  };
}

/** Days from `today` on with anyone booked on the row (stored bookings, and trucking's hauls). */
function bookedFrom(today, job, maps) {
  const days = new Set();
  for (const m of maps) {
    for (const [date, list] of Object.entries(m || {})) {
      if (date < today || !Array.isArray(list)) continue;
      if (list.some(a => a && a.division === job.division && String(a.jobId) === job.id)) days.add(date);
    }
  }
  return [...days].sort();
}

const effective = (rows, job) => {
  const c = rows ? rows[rowKey(job.division, job.id)] : undefined;
  if (c === 'show') return true;
  if (c === 'hide') return false;
  return !PICK_DIVISIONS.has(job.division);
};
const rowPrint = (rows, key) => C.printOf({ key, value: rows && Object.prototype.hasOwnProperty.call(rows, key) ? rows[key] : null, stored: Boolean(rows) });
const boardText = on => (on ? 'On the board' : 'Off the board');

// ── Building the card ───────────────────────────────────────────────────────

async function buildRow(b, input, preset) {
  const kind = 'sched.board-rows';
  const P = C.preview();
  const pol = boardPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const today = txt(b.today).slice(0, 10);
  const board = await readBoard(b.ctx, today);
  if (board.error) return { error: board.error };
  let job, on;
  if (preset) {
    job = board.jobs.find(j => j.division === preset.division && j.id === preset.id);
    if (!job) return { error: 'That row is no longer on the Scheduler board.' };
    on = preset.on;
  } else {
    let list = board.jobs;
    const d = txt(input && input.division);
    const toks = new Set(b.typed.flatMap(t => R.tokens(t)));
    if (d && (DIV_WORDS[d] || []).some(w => toks.has(w))) list = list.filter(j => j.division === d);
    if (!list.length) return { error: 'No job or customer fits that on the Scheduler board. Nothing was prepared.' };
    const labels = C.uniqueLabels(list, j => `${j.name} · ${divTitle(j.division)}`, j => rowKey(j.division, j.id));
    const label = j => labels.get(rowKey(j.division, j.id));
    const pick = C.pickNamed(b, list, input && input.job, { names: j => [j.name, j.jobNumber], label, what: 'job or customer', where: 'on the Scheduler board' });
    if (!pick.hit) {
      return Object.assign(P.needs('job', pick.question, pick.choices.slice(0, R.MAX_CHOICES).map(j => ({ label: label(j), value: label(j) }))), { kind, division: DIVISION });
    }
    job = pick.hit;
    if (typeof input.on !== 'boolean') return { error: 'Say whether to put it on the board or take it off.' };
    on = input.on;
  }
  const rows = await readValue(b.sql, b.co, ROWS_KEY);
  if (!rows) return { refused: 'The Scheduler board has no saved rows yet: pick it once on the Scheduler page (+ Jobs or + Customers), then ask again.', kind, division: DIVISION };
  const key = rowKey(job.division, job.id);
  const now = effective(rows, job);
  if (now === on) return { error: `${job.name} is already ${on ? 'on' : 'off'} the board. Nothing was prepared.` };
  if (!on) {
    const assigned = await readValue(b.sql, b.co, ASSIGN_KEY);
    const days = bookedFrom(today, job, [assigned && assigned.assignments, board.hauls]);
    if (days.length) return { refused: `${job.name} has crew booked (from ${days[0]}): take them off it first. The board never hides a crew.`, kind, division: DIVISION };
  }
  const card = P.baseCard(b, { kind, division: DIVISION, title: on ? 'Put a row on the Scheduler board' : 'Take a row off the Scheduler board',
    record: job.name, summary: `${divTitle(job.division)} · ${boardText(now)} \u2192 ${boardText(on)}` });
  card.blocks.push({ heading: 'Scheduler board', rows: [P.row('job', PICK_DIVISIONS.has(job.division) ? 'Customer' : 'Job', job.name),
    P.row('division', 'Section', divTitle(job.division)), P.row('board', 'Board', boardText(on), { before: boardText(now) })] });
  P.section(card, 'afterwards', 'Afterwards', [
    `Every scheduler's board ${on ? 'shows it' : 'leaves it out'}; a row with crew booked on the days shown is drawn whatever is picked`,
    'Undo (for 24 hours while no one picks it again) puts it back as it was',
  ]);
  const choice = on ? 'show' : 'hide';
  const before = Object.prototype.hasOwnProperty.call(rows, key) ? rows[key] : null;
  return {
    kind, verb: 'edit', division: DIVISION, record: job.name, card,
    items: [{ kind, division: DIVISION, recordId: key, basePrint: rowPrint(rows, key),
      before: { division: job.division, id: job.id, name: job.name, value: before, on: now }, after: { value: choice, on },
      request: { call: { handler: 'data/[key]', method: 'PATCH', query: { key: ROWS_KEY }, body: { fields: { [key]: choice } } }, today } }],
  };
}

// ── Execution ───────────────────────────────────────────────────────────────

const done = item => `${item.before.name} is ${item.after.on ? 'on' : 'off'} the Scheduler board.`;

const run = {
  async preflight(ctx, row, item) {
    const rows = await readValue(ctx.sql, ctx.authz.companyCode, ROWS_KEY);
    if (rowPrint(rows, item.record_id) !== item.base_print) return { stale: true, why: `${item.before.name}'s place on the board changed since this card was made. Nothing was changed.` };
    if (!item.after.on) {
      // Booked since the card was made, by the crew bookings or by trucking's
      // hauls, as the card's own check reads them; from the earlier of the
      // card's day and the office's day now.
      const officeNow = officeTime.localDate(new Date(), officeTime.DEFAULT_TZ);
      const asked = txt(item.request && item.request.today).slice(0, 10);
      const today = /^\d{4}-\d{2}-\d{2}$/.test(asked) && asked < officeNow ? asked : officeNow;
      const assigned = await readValue(ctx.sql, ctx.authz.companyCode, ASSIGN_KEY);
      const board = await readBoard(ctx, today);
      if (board.error) return { error: board.error, status: board.status >= 500 || !board.status ? 503 : board.status };
      if (bookedFrom(today, { division: item.before.division, id: String(item.before.id) }, [assigned && assigned.assignments, board.hauls]).length) {
        return { stale: true, why: `${item.before.name} has crew booked now. Nothing was changed.` };
      }
    }
    return { ok: true, current: rows };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (a.status === 200 && a.body && a.body.ok) {
      const rows = await readValue(ctx.sql, ctx.authz.companyCode, ROWS_KEY);
      return { outcome: 'landed', answer: a, after: Object.assign({}, item.after), afterPrint: rowPrint(rows, item.record_id), message: done(item) };
    }
    if (a.status === 404) return { outcome: 'refused', answer: a, message: 'The Scheduler board has no saved rows: pick it once on the Scheduler page. Nothing was changed.' };
    return C.failure(a);
  },
  async landed(sql, row, item) {
    const rows = await readValue(sql, row.company_code, ROWS_KEY);
    if (!rows || rows[item.record_id] !== item.after.value) return { landed: false };
    return { landed: true, after: Object.assign({}, item.after), afterPrint: rowPrint(rows, item.record_id), message: done(item) };
  },
};

async function undoCheck(ctx, row, item) {
  const rows = await readValue(ctx.sql, ctx.authz.companyCode, ROWS_KEY);
  if (rowPrint(rows, item.record_id) !== item.after_print) return { reason: `${item.before.name}'s place on the board changed since, so Undo is no longer offered.` };
  return { ok: true, current: rows };
}

function buildUndo(b, row, item) {
  return buildRow(b, null, { division: item.before.division, id: String(item.before.id), on: Boolean(item.before.on) });
}

// ── The registry entry ──────────────────────────────────────────────────────

const SEES = { rows: ['job', 'division', 'board'], sections: ['afterwards'] };
const FIELDS = C.cardFields({ level1: SEES, level2: SEES, level3: SEES, admin: SEES, platform: SEES });

const KINDS = {
  'sched.board-rows': Object.assign({
    key: 'sched.board-rows', family: 'scheduler-board', records: 'sched-rows', verb: 'edit', danger: false, tool: 'propose_board_row',
    policy: boardPolicy, cardFields: FIELDS,
    cardTier: (authz) => (boardPolicy(authz, DIVISION).ok ? policy.rowTier(authz, DIVISION) : 'none'),
    inverse: () => 'sched.board-rows',
    noUndoAtLevel: () => 'Undo is not available at your level. A scheduler can change it on the Scheduler board.',
    confirmText: null,
    touched: (row, item) => ({ kind: 'sched-rows', divisions: [DIVISION], ids: [String(item.record_id)] }),
    undoCheck, buildUndo,
  }, run),
};

const BUILDERS = { propose_board_row: buildRow };

module.exports = { DIVISION, TOOLS, KINDS, BUILDERS, boardPolicy, PICK_DIVISIONS, _test: { bookedFrom, effective, rowPrint, rowKey } };
