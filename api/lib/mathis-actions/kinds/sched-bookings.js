'use strict';
/**
 * The crew Scheduler's bookings, site times, notes and saved crews (PR 7E G3).
 * Every write is the Scheduler's own change-one-at-a-time endpoint
 * (api/lib/scheduler-entries.js, POST /api/data/<key>), in process as the
 * confirming login, with the card's rid:
 *
 *   sched.booking.create-edit  a person or machine booked on a job and day
 *                              (op add: the page's placeOnJob, so a second
 *                              booking on the same job with a new cost code
 *                              re-tags the first), or a booking changed (op
 *                              set: half day, moved to another job). Up to
 *                              25 days of one person or machine, or up to 25
 *                              people and machines on one job and day, on one
 *                              card, all or nothing.
 *   sched.booking.delete       red, typed (the person's or machine's name):
 *                              a person's booking takes off the machines they
 *                              run in that cell, which the card names
 *   sched.booking.restore      a delete's Undo (no tool)
 *   sched.sitetimes.notes      a job's site or shop time, or one of its three
 *                              note lines, on one day
 *   sched.crews.create-edit    a saved crew made, renamed, or its members
 *                              changed
 *   sched.crews.delete         red, typed (the crew's name)
 *   sched.crews.restore        a crew delete's Undo (no tool)
 *
 * A booking card may also set a note line of its job that day: a second write
 * of its own, under the rid mathis.<card>.note.<n>.
 *
 * Who (2.13, Q6, Q19): bookings, times and notes are Scheduler level 2 and
 * up, crews level 3 and admin, each with an explicit Scheduler role (as the
 * page opens on one and the endpoint asks); a platform admin passes. Level 1,
 * sales and no access are refused and see nothing of a card. A card names
 * the day, the person or machine, the job (its name and number), the cost
 * code, a half day and the page's own time-off warning; a crew card its name
 * and members. Never a pay rate, a bid value or a contact detail.
 *
 * The rules are the page's, weighed by the endpoint: a person kept off the
 * Scheduler, or approved off that whole day, is refused with the page's
 * words, here when the card is made and again at its confirm; a part day or a
 * pending request is allowed and said on the card (Q14: time off or the crew
 * roster unread means nothing is saved). A trucking job's booking is a haul:
 * hauls are changed on the dispatch board (Q12).
 */

const crypto = require('crypto');
const policy = require('../policy');
const R = require('../resolve');
const { invoke } = require('../invoke');
const officeTime = require('../../report-schedule-time');
const JV = require('../../job-version');
const SE = require('../../scheduler-entries');
const E = require('../../blob-entries');
const LE = require('../../list-entries');
const C = require('./common');
const KM = require('./multi');

const { txt } = C;
const DIVISION = 'scheduler';
const ASSIGN_KEY = SE.ASSIGN_KEY;
const CREWS_KEY = SE.CREWS_KEY;
const DIV_TITLES = { turf: 'Turf', paving: 'Paving', kiewit: 'Pinetree', mansio: 'Mansio', dust: 'Dust Control', ees: 'EES', trucking: 'Trucking' };
const BOARD_DIVISIONS = Object.keys(DIV_TITLES);
const DIV_WORDS = { turf: ['turf'], paving: ['paving'], kiewit: ['pinetree', 'kiewit'], mansio: ['mansio'], dust: ['dust'], ees: ['ees'], trucking: ['trucking'] };
const MAX = 25;
const MAX_MEMBERS = 50;
const NOTE_MAX = 200;
const STAMPS = new Set(['_c', '_t', '_l', '_r', '_a', '_ab']);
const HAUL = 'Hauls are changed on the dispatch board.';
const UNREAD = 'The time off or the crew roster could not be read just now, so no card was made. Try again in a moment.';
const UNCHECKED = 'The time off or the crew roster could not be checked just now.';
const S = (max, description) => ({ type: 'string', maxLength: max, description });
const LIST = (max, item, description) => ({ type: 'array', maxItems: max, items: S(item, 'One name, as the user said it.'), description });

// ── The tools ───────────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'propose_sched_booking', kind: 'sched.booking.create-edit', family: 'scheduler-booking', verb: 'edit', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare booking a person or a machine on a job on the crew Scheduler, for one day or several, or several people and machines on one job and day (at most 25 on one card), for the user to confirm. Also changes a booking: its cost code, a half day, or moves it to another job that day (from_job). It may set one of the job\'s note lines that day too. Hauls (trucking jobs) are changed on the dispatch board, never here.',
    oneDescription: 'Prepare booking a person or a machine on a job on the crew Scheduler, for one day or several, for the user to confirm. Also changes a booking: its cost code, a half day, or moves it to another job that day (from_job). Hauls (trucking jobs) are changed on the dispatch board, never here.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        resource: S(120, 'The person or machine, as the user named them, or a choice\'s text from an earlier question.'),
        resources: LIST(MAX, 120, 'Several people or machines on the same job and day (at most 25), each as the user named them.'),
        crew: S(120, 'Only when the user named a saved crew to book: every member of it is booked.'),
        job: S(200, 'The job (or Dust Control or EES customer) they are booked on, by its name or number as the user said it, or a choice\'s text.'),
        division: { type: 'string', enum: BOARD_DIVISIONS, description: 'Only when the user named the board\'s section: turf, paving, kiewit (Pinetree), mansio, dust, ees.' },
        from_job: S(200, 'Only to move a booking: the job they are booked on now that day.'),
        date: S(40, 'The day, as the user said it (a date, today, tomorrow).'),
        dates: LIST(MAX, 40, 'Several days for one person or machine (at most 25), each as the user said it.'),
        from: S(40, 'The first day of a run of days the user named (with to).'),
        to: S(40, 'The last day of that run (at most 25 days).'),
        weekdays: { type: 'boolean', description: 'Only with from and to, when the user said weekdays only.' },
        cost_code: S(80, 'Only when the user named a cost code of the job.'),
        half: { type: 'boolean', description: 'Only when the user said a half day (true) or a full day (false).' },
        operator: S(120, 'Only for a machine the user said someone runs: that person (booked on the same job and cost code that day).'),
        note: S(NOTE_MAX, 'Only when the user asked for a note on the job that day: the note\'s text, in their words.'),
        note_line: { type: 'number', description: 'Which of the job\'s three note lines: 1, 2 or 3 (1 unless the user said another).' },
      },
      required: ['job'],
    }),
  },
  {
    name: 'propose_sched_booking_delete', kind: 'sched.booking.delete', family: 'scheduler-booking', verb: 'delete', danger: true, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare a DELETE of one booking on the crew Scheduler: a person or machine taken off a job on one day. A person\'s booking takes off the machines they run in that cell with them; the card names them. The user must type the person\'s or machine\'s name on the card to confirm. Hauls are changed on the dispatch board.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        resource: S(120, 'The person or machine, as the user named them, or a choice\'s text from an earlier question.'),
        job: S(200, 'Only when the user named the job, or a choice\'s text from an earlier question.'),
        date: S(40, 'The day, as the user said it.'),
        cost_code: S(80, 'Only when the user named the cost code.'),
      },
      required: ['resource', 'date'],
    }),
  },
  {
    name: 'propose_sched_time', kind: 'sched.sitetimes.notes', family: 'scheduler-booking', verb: 'edit', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare setting or clearing a job\'s site time, shop time, or one of its three note lines on the crew Scheduler for one day, for the user to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        job: S(200, 'The job, by its name or number as the user said it, or a choice\'s text.'),
        division: { type: 'string', enum: BOARD_DIVISIONS, description: 'Only when the user named the board\'s section.' },
        date: S(40, 'The day, as the user said it.'),
        what: { type: 'string', enum: ['site', 'shop', 'note'], description: 'site: the site time; shop: the shop time; note: a note line.' },
        line: { type: 'number', description: 'For a note: which line, 1, 2 or 3 (1 unless the user said another).' },
        value: S(NOTE_MAX, 'The time (for example 6:30 or 7am) or the note\'s text, as the user typed it. Leave out with clear.'),
        clear: { type: 'boolean', description: 'true to take the time or the note line off.' },
      },
      required: ['job', 'date', 'what'],
    }),
  },
  {
    name: 'propose_sched_crew', kind: 'sched.crews.create-edit', family: 'scheduler-booking', verb: 'edit', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare a NEW saved crew on the crew Scheduler (its name and members), or a change to one: renamed, or people and machines added to it or taken off it, for the user to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        crew: S(120, 'Only to change a saved crew: the crew as the user named it, or a choice\'s text.'),
        name: S(120, 'The new crew\'s name, or a crew\'s new name, exactly as the user typed it.'),
        members: LIST(MAX_MEMBERS, 120, 'A new crew\'s members, or every member a crew should have now, each as the user named them.'),
        add_members: LIST(MAX_MEMBERS, 120, 'People or machines to add to a saved crew.'),
        remove_members: LIST(MAX_MEMBERS, 120, 'People or machines to take off a saved crew.'),
      },
      required: [],
    }),
  },
  {
    name: 'propose_sched_crew_delete', kind: 'sched.crews.delete', family: 'scheduler-booking', verb: 'delete', danger: true, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare a DELETE of one saved crew on the crew Scheduler (its bookings stay). The user must type the crew\'s name on the card to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { crew: S(120, 'The crew, as the user named it, or a choice\'s text from an earlier question.') },
      required: ['crew'],
    }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

const ownRole = authz => (authz && authz.divisionRoles && typeof authz.divisionRoles === 'object' ? authz.divisionRoles[DIVISION] : null);

function levelPolicy(authz, division, may, words) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (division !== DIVISION) return { ok: false, tier: 'none', reason: 'Bookings, site times, notes and crews are the Scheduler\'s.' };
  if (authz.isPlatformAdmin) return { ok: true, tier: 'platform' };
  const l = policy.levelIn(authz, DIVISION);
  // The page opens on an explicit Scheduler role (scheduler.html hasAccess),
  // and the endpoint weighs that role alone (Q6).
  const own = ownRole(authz);
  if (!l || l === 'no_access' || !own || own === 'no_access') return { ok: false, tier: 'none', reason: 'You do not have access to the Scheduler.' };
  if (l === 'sales' || own === 'sales') return { ok: false, tier: 'sales', reason: `${words}, so a sales login cannot change them.` };
  if (!may.includes(own)) return { ok: false, tier: l, reason: `${words}, so Mathis cannot change them at your level.` };
  return { ok: true, tier: l };
}
/** Bookings, site times and notes: Scheduler level 2, level 3, admin; platform. */
const bookingPolicy = (authz, division) => levelPolicy(authz, division, ['level2', 'level3', 'admin'],
  'Bookings, site times and notes are changed by Scheduler level 2 and up');
/** Saved crews: Scheduler level 3 and admin; platform. */
const crewPolicy = (authz, division) => levelPolicy(authz, division, ['level3', 'admin'], 'Crews are changed by Scheduler level 3 and admin');

// ── Reading ─────────────────────────────────────────────────────────────────

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const rowsOf = r => (Array.isArray(r) ? r : (r && r.rows) || []);
const bare = e => (isObj(e) ? Object.keys(e).filter(k => !STAMPS.has(k)).reduce((o, k) => { o[k] = e[k]; return o; }, {}) : e);
const sameEntry = (a, b) => C.printOf(bare(a)) === C.printOf(bare(b));
const dayText = d => SE.rules.shortDate(d);
const divTitle = d => DIV_TITLES[d] || txt(d);
const jobText = j => (j ? `${R.jobLabel(j)} \u00b7 ${divTitle(j.division)}` : '');
const shown = s => txt(s).replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim();
const fold = s => shown(s).toLowerCase();
const officeToday = () => officeTime.localDate(new Date(), SE.OFFICE_TZ);
const siteKey = (d, id) => `${d}::${id}`;
const shopKey = (d, id) => `shop\u00a6${d}::${id}`;
const noteKey = (d, id, line) => `note${line > 1 ? line : ''}\u00a6${d}::${id}`;
const lineOf = v => (v === undefined || v === null || v === '' ? 1 : [1, 2, 3].includes(Number(v)) ? Number(v) : null);
const NO_LINE = 'A job has three note lines on the Scheduler: 1, 2 or 3.';
// A time as typed, in whole words ("6:30" is "6 30", "7 am" is "7am"): the
// "7" of a date's "2027" is not a typed time of 7.
const timeWords = s => R.norm(s).replace(/(\d) (am|pm)\b/g, '$1$2');
const timeKeyOf = (what, job, line) => (what === 'shop' ? shopKey(job.division, job.id) : what === 'note' ? noteKey(job.division, job.id, line) : siteKey(job.division, job.id));
const whatText = (what, line) => (what === 'shop' ? 'Shop time' : what === 'note' ? `Note line ${line}` : 'Site time');

/** The bookings, times and notes as stored: { ok, all: [{ id, entry, group }], times }. */
async function readAssign(sql, co) {
  const r = await JV.readVersioned(sql, `${co}:${ASSIGN_KEY}`);
  const value = r && r.exists && isObj(r.value) ? r.value : null;
  const got = E.listEntries(SE.BOOKING, value);
  return { ok: got.ok, all: got.all.filter(x => isObj(x.entry)), times: value && isObj(value.siteTimes) ? value.siteTimes : {} };
}
const dayOf = (st, date) => st.all.filter(x => x.group === date);
const byId = (st, id) => st.all.find(x => x.id !== null && x.id === id) || null;
function timeAt(st, date, key) {
  const d = st.times[date];
  const v = isObj(d) ? d[key] : undefined;
  return typeof v === 'string' && v ? v : null;
}
/** The saved crews as stored: { ok, all: [{ id, entry }] }. */
async function readCrews(sql, co) {
  const r = await JV.readVersioned(sql, `${co}:${CREWS_KEY}`);
  const value = r && r.exists && isObj(r.value) ? r.value : null;
  const got = E.listEntries(SE.CREW, value);
  return { ok: got.ok, all: got.all.filter(x => isObj(x.entry)) };
}
const crewById = (cs, id) => cs.all.find(x => x.id !== null && x.id === id) || null;

/** The board as the Scheduler page reads it: its jobs (names, numbers and cost codes only), its people and machines, the time off. */
async function readBoard(b) {
  const today = officeToday();
  const r = await invoke('scheduler/board', { method: 'GET', query: { today }, authorization: b.ctx.authorization });
  if (r.status !== 200 || !isObj(r.body) || !Array.isArray(r.body.jobs)) return { error: C.answerWords(r.body, 'The Scheduler board could not be read just now.') };
  const body = r.body;
  const name = e => shown(isObj(e) ? e.name : e);
  const off = (Array.isArray(body.offScheduler) ? body.offScheduler : []).map(name).filter(Boolean);
  return {
    today,
    // A job's cost codes, by code alone: never its bid values or pace.
    jobs: body.jobs.filter(j => j && j.id != null && BOARD_DIVISIONS.includes(j.division)).map(j => ({
      division: j.division, id: String(j.id), name: shown(j.name), jobNumber: shown(j.jobNumber),
      codes: [...new Set((Array.isArray(j.subCodes) ? j.subCodes : []).map(s => shown(s && s.costCode)).filter(Boolean))],
    })),
    people: (Array.isArray(body.employees) ? body.employees : []).map(name).filter(Boolean),
    off,
    machines: (Array.isArray(body.equipment) ? body.equipment : []).map(name).filter(Boolean),
    facts: { timeOff: isObj(body.timeOff) ? body.timeOff : {}, offScheduler: off.map(n => ({ name: n })) },
    unread: (Array.isArray(body.unreadable) ? body.unreadable : []).some(w => SE.FACT_READS.includes(w)),
  };
}

/** The booking rules' facts at a confirm, read once for the confirm (every record of a card). */
const FACTS = new WeakMap();
function factsFor(ctx, co) {
  if (!FACTS.has(ctx)) {
    FACTS.set(ctx, (async () => {
      const f = await require('../../../scheduler/board').readBookingFacts(ctx.sql, co, officeToday());
      return Object.assign({}, f, { unread: (f.unreadable || []).some(w => SE.FACT_READS.includes(w)) });
    })());
  }
  return FACTS.get(ctx);
}

// ── Receipts and rids ───────────────────────────────────────────────────────

/** The rid of a card's request (11.3 item 10). */
function ridOf(row, item) {
  const req = (item && item.request) || {};
  if (typeof req.rid === 'string' && req.rid) return req.rid;
  return Number(item && item.seq) > 1 ? `mathis.${row.id}.item.${item.seq}` : `mathis.${row.id}`;
}
/** A booking card's note line, its second write: mathis.<card>.note.<n>, or a put-back's mathis.<card>.backnote.<n>. */
function noteRidOf(row, item) {
  const rid = ridOf(row, item);
  const back = /^(mathis\.[0-9a-f]{32})\.back\.(\d+)$/.exec(rid);
  if (back) return `${back[1]}.backnote.${back[2]}`;
  const m = /^(mathis\.[0-9a-f]{32})(?:\.item\.(\d+))?$/.exec(rid);
  if (m) return `${m[1]}.note.${m[2] || 1}`;
  return `${rid}.note`.slice(0, 80);
}
const RECEIPT = { [ASSIGN_KEY]: 'sched_booking_req', [CREWS_KEY]: 'sched_crew_req' };
const TIME_RECEIPT = 'sched_time_req';
/** A receipt of `rid` written by this login for exactly this request (the endpoint's print), or null. */
async function receiptAt(sql, co, kind, scope, rid, username, body) {
  const r = await sql`
    SELECT snapshot, deleted_by, reason FROM record_tombstones
     WHERE company_code = ${co} AND kind = ${kind} AND scope = ${scope} AND record_id = ${rid}`;
  const rec = rowsOf(r)[0] || null;
  if (!rec || rec.deleted_by !== username) return null;
  const snap = isObj(rec.snapshot) ? rec.snapshot : {};
  if (body && snap.print !== undefined && snap.print !== null && snap.print !== LE.opsPrint([body])) return null;
  return rec;
}
const isTimeOp = body => /^(?:time|note)-/.test(txt(body && body.op));
function mainReceipt(sql, row, item) {
  const req = item.request;
  const body = req.call.body;
  return receiptAt(sql, row.company_code, isTimeOp(body) ? TIME_RECEIPT : RECEIPT[req.key], req.key, ridOf(row, item), row.username, body);
}
function noteReceipt(sql, row, item) {
  const n = item.request.note;
  return n ? receiptAt(sql, row.company_code, TIME_RECEIPT, ASSIGN_KEY, noteRidOf(row, item), row.username, n.call.body) : Promise.resolve(null);
}
async function tombOf(sql, co, kind, scope, id) {
  const r = await sql`
    SELECT snapshot, deleted_by, via, reason, deleted_at FROM record_tombstones
     WHERE company_code = ${co} AND kind = ${kind} AND scope = ${scope} AND record_id = ${id}`;
  return rowsOf(r)[0] || null;
}
const tombEntry = t => (t && isObj(t.snapshot) ? (isObj(t.snapshot.entry) ? t.snapshot.entry : t.snapshot) : null);
function tombPrint(t) {
  if (!t) return null;
  const at = t.deleted_at ? new Date(t.deleted_at) : null;
  return C.printOf({ by: t.deleted_by || null, via: t.via || null, at: at && Number.isFinite(at.getTime()) ? at.toISOString() : null, entry: bare(tombEntry(t)) });
}
/** Is the delete tombstone `t` this card's own: its login, through Mathis, of the record as the card removed it, no later than the card finished? */
function ownDelete(row, item, t) {
  if (!t || t.reason !== 'deleted' || t.via !== 'mathis' || t.deleted_by !== row.username) return false;
  if (!sameEntry(tombEntry(t), item.before && item.before.entry)) return false;
  const at = new Date(t.deleted_at).getTime();
  const done = row.finished_at ? new Date(row.finished_at).getTime() : NaN;
  return Number.isFinite(at) && Number.isFinite(done) && at <= done;
}

// ── Picking what the user named ─────────────────────────────────────────────

/** The people and machines a booking or crew may name (people kept off the Scheduler are named, and refused). */
function resourcePool(board) {
  const list = board.people.map(n => ({ name: n, kind: 'emp' }));
  for (const n of board.off) if (!board.people.includes(n)) list.push({ name: n, kind: 'emp', off: true });
  for (const n of board.machines) list.push({ name: n, kind: 'equip' });
  const both = new Set(list.filter(x => x.kind === 'equip').map(x => fold(x.name)).filter(n => list.some(y => y.kind === 'emp' && fold(y.name) === n)));
  for (const x of list) x.label = both.has(fold(x.name)) ? `${x.name} (${x.kind === 'equip' ? 'machine' : 'person'})` : x.name;
  return list;
}
function pickResource(b, pool, ref, field) {
  const P = C.preview();
  const r = C.pickNamed(b, pool, ref, { names: x => [x.name], label: x => x.label, what: 'person or machine', where: 'on the Scheduler' });
  if (r.hit) return { hit: r.hit };
  return { out: Object.assign(P.needs(field, r.question, (r.choices || []).slice(0, R.MAX_CHOICES).map(x => ({ label: x.label, value: x.label }))), { kind: field === 'members' ? 'sched.crews.create-edit' : 'sched.booking.create-edit', division: DIVISION }) };
}
function jobLabels(jobs) {
  return C.uniqueLabels(jobs, j => `${j.name} \u00b7 ${divTitle(j.division)}`, j => `${j.division}::${j.id}`);
}
/** The job the user named on the board: { job } | { out }. */
function pickJob(b, board, input, ref, field, kind) {
  const P = C.preview();
  let list = board.jobs;
  const d = txt(input && input.division);
  const toks = new Set(b.typed.flatMap(t => R.tokens(t)));
  if (d && (DIV_WORDS[d] || []).some(w => toks.has(w))) list = list.filter(j => j.division === d);
  if (!list.length) return { out: { error: 'No job or customer fits that on the Scheduler board. Nothing was prepared.' } };
  const labels = jobLabels(list);
  const label = j => labels.get(`${j.division}::${j.id}`);
  const pick = C.pickNamed(b, list, ref, { names: j => [j.name, j.jobNumber], label, what: 'job', where: 'on the Scheduler board' });
  if (!pick.hit) return { out: Object.assign(P.needs(field, pick.question, pick.choices.slice(0, R.MAX_CHOICES).map(j => ({ label: label(j), value: label(j) }))), { kind, division: DIVISION }) };
  return { job: pick.hit };
}
const weekday = iso => new Date(`${iso}T12:00:00Z`).getUTCDay();
/**
 * The user's typed words as datesOf reads a day from them: the names that
 * hold a weekday ("Sunday Park Fields", "Friday Crew", "Mon Valley Turf", a
 * person or a machine, the note's own text), whole or shortened ("Sunday
 * Park"), blanked out, for a name is not a day the user said; and "1/2 day"
 * (a half day, likewise 1/4 and 3/4) blanked, for it is not Jan 2. A day
 * typed beside a name still reads.
 */
const SMALL_WORD = /^(?:the|a|an|on|at|of|in|to|for|and|by|this|next|every|each|last)$/i;
/** What of a name that holds a weekday stands for the name when typed: all of it, and its weekday with a word of the name beside it ("Sunday Park"), or alone where it is more than the weekday ("Mon-Valley"). */
function namePhrases(name) {
  const n = shown(name);
  const ANY = '2000-01-03';
  if (!n || !R.weekdaysIn(n, ANY).length) return [];
  const out = [n];
  const toks = n.split(' ');
  toks.forEach((t, i) => {
    const w = R.weekdaysIn(t, ANY);
    if (!w.length) return;
    if (!w.every(x => x.words.toLowerCase() === t.replace(/\.$/, '').toLowerCase())) out.push(t);
    if (toks[i + 1] && !SMALL_WORD.test(toks[i + 1])) out.push(`${t} ${toks[i + 1]}`);
    if (toks[i - 1] && !SMALL_WORD.test(toks[i - 1])) out.push(`${toks[i - 1]} ${t}`);
  });
  return out;
}
function dayWords(b, names) {
  const blank = x => ' '.repeat(x.length);
  const typed = b.typed.map(t => String(t == null ? '' : t)
    .replace(/(?<![\d/.])(?:1\/2|1\/4|3\/4)(?![\d/])(?=\s*-?\s*(?:days?|shifts?|hrs?|hours?)\b)/gi, blank));
  const list = [...new Set((names || []).flatMap(namePhrases))].sort((x, y) => y.length - x.length);
  if (!list.length) return typed;
  const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const re = new RegExp(`(?<![A-Za-z0-9])(?:${list.map(esc).join('|')})(?![A-Za-z0-9])`, 'gi');
  return typed.map(t => t.replace(re, blank));
}
/** The names a day is not read from: the board's jobs (names and numbers), people and machines, and the saved crews. */
async function dayNames(b, board, cs) {
  const crews = cs || await readCrews(b.sql, b.co);
  return [].concat(board && !board.error ? [].concat(board.jobs.flatMap(j => [j.name, j.jobNumber]), board.people, board.off, board.machines) : [],
    crews.all.map(x => x.entry && x.entry.name));
}
/**
 * The days the user named: { dates } | { error } | { out } (a question).
 * A weekday is read from the user's own typed words, relative to the card's
 * today (R.weekdaysIn: "Monday" is the next Monday after today); the model
 * may pass the word or the date, and a date only where it is what the user's
 * words read as. "next Monday" (two readings), a date typed with another
 * weekday beside it, and "every Monday" are asked.
 */
function datesOf(b, input, kind, names) {
  const P = C.preview();
  const today = txt(b.today).slice(0, 10);
  const typed = dayWords(b, names);
  const ask = (field, question, isos) => ({ out: Object.assign(P.needs(field, question,
    (isos || []).map(d => ({ label: DAY_LONG(d), value: DAY_LONG(d) }))), { kind, division: DIVISION }) });
  const twoWays = (field, r) => ask(field, `"${r.words.slice(0, 40)}" could be ${DAY_LONG(r.ask[0])} or ${DAY_LONG(r.ask[1])}. Which day?`, r.ask);
  const everyWeek = (field, r) => {
    const first = R.shiftIso(today, ((r.wd - R.weekdayOf(today) + 6) % 7) + 1);
    return ask(field, `"${r.words.slice(0, 40)}" is not one day. Which days? Name each one, for example ${DAY_LONG(first)} and ${DAY_LONG(R.shiftIso(first, 7))}.`);
  };
  // What the user's weekdays read as, for a correction to the model.
  const readings = () => {
    const ws = typed.flatMap(t => R.weekdaysIn(t, today)).filter(w => w.kind === 'day');
    return ws.length ? ` The user's ${[...new Set(ws.map(w => `"${w.words}" is ${DAY_LONG(w.iso)}`))].slice(0, 3).join(', ')}.` : '';
  };
  const one = (v, field, after) => {
    const s = txt(v).trim();
    const r = R.dayValue(s, today, { after });
    if (!r || r.unread) return { error: `"${s.slice(0, 40)}" is not a day this card can read. Ask the user which day.` };
    if (r.every) return everyWeek(field, r);
    if (r.ask) {
      const picked = R.weekdayAnswer(r.ask, typed, today);
      if (!picked) return twoWays(field, r);
      return { iso: picked };
    }
    const iso = r.iso;
    if (!R.anchoredDate(iso, typed, today, { weekdays: true, after })) {
      // A day the model worked out where the user's own words leave it open.
      const open = R.weekdayOpen(iso, typed, today);
      if (open && open.ask) return twoWays(field, open);
      if (open && open.every) return everyWeek(field, open);
      return { error: `Use the user's own day: "${s.slice(0, 40)}" is not in what they typed.${readings()} Pass the day as the user typed it.` };
    }
    // A date the user typed with another weekday beside it ("Tuesday 12/28", a Monday).
    const cf = R.weekdayConflict(iso, typed, today);
    if (cf) return ask(field, `"${cf.words.slice(0, 20)}" and ${dayText(iso)} are not the same day: ${dayText(iso)} is a ${R.WEEKDAY_NAMES[R.weekdayOf(iso)]}. Which day?`, [iso, cf.other].sort());
    return { iso };
  };
  let out = [];
  if (Array.isArray(input.dates) && input.dates.length) {
    for (const v of input.dates) { const x = one(v, 'dates'); if (!x.iso) return x; out.push(x.iso); }
  } else if (input.from || input.to) {
    const a = one(input.from, 'from');
    if (!a.iso) return a;
    // The last day of a run: a weekday is the first such day on or after the first day ("Monday to Wednesday").
    const z = one(input.to, 'to', a.iso);
    if (!z.iso) return z;
    if (z.iso < a.iso) return { error: 'The last day comes before the first. Ask the user for the days.' };
    for (let d = a.iso; d <= z.iso; d = R.shiftIso(d, 1)) {
      if (out.length > 400) break;
      if (!input.weekdays || ![0, 6].includes(weekday(d))) out.push(d);
    }
  } else if (input.date) {
    const x = one(input.date, 'date');
    if (!x.iso) return x;
    out.push(x.iso);
  } else {
    return { out: Object.assign(P.needs('date', 'Which day?', []), { kind, division: DIVISION }) };
  }
  out = [...new Set(out)].sort();
  if (out.length > MAX) return { error: `A card books at most ${MAX} days.` };
  if (!out.length) return { error: 'No day is left in that run. Ask the user which days.' };
  // The board books from today on, as the page shows it.
  const first = [today, officeToday()].filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x)).sort()[0];
  const past = out.find(d => d < first);
  if (past) return { refused: `${dayText(past)} is past: the Scheduler books from today on.`, kind, division: DIVISION };
  return { dates: out };
}
/** A cost code of the job the user named: { code } | { out } | { error }. */
function pickCode(b, job, ref, kind) {
  const P = C.preview();
  const s = shown(ref);
  if (!s) return { code: '' };
  if (!b.inTyped(s) && !b.codeInTyped(s, job.codes)) return { error: `Use the user's own cost code: "${s.slice(0, 40)}" is not in what they typed.` };
  const hit = job.codes.filter(c => R.norm(c) === R.norm(s));
  if (hit.length === 1) return { code: hit[0] };
  return { out: Object.assign(P.needs('cost_code', `${job.name} has no cost code "${s.slice(0, 40)}". Which one?`, job.codes.slice(0, R.MAX_CHOICES).map(c => ({ label: c, value: c }))), { kind, division: DIVISION }) };
}

// ── Prints ──────────────────────────────────────────────────────────────────

/**
 * F of a booking card's record: the resource's bookings that day, and the
 * machines they run that day (which a move takes with them), as stored
 * (stamps aside).
 */
const cellPrint = (st, date, resource) => C.printOf({ key: ASSIGN_KEY, date, resource,
  cell: dayOf(st, date).filter(x => x.entry.resource === resource || (x.entry.kind === 'equip' && x.entry.op === resource)).map(x => bare(x.entry)) });
/** What a landed booking left: the entry by its id where it stands (and the note line it set). */
function bookingPrint(st, id, note) {
  const x = byId(st, id);
  return C.printOf({ key: ASSIGN_KEY, id, date: x ? x.group : null, entry: x ? bare(x.entry) : null,
    note: note ? { key: note.tkey, value: timeAt(st, x ? x.group : note.date, note.tkey) } : null });
}
const timePrint = (date, tkey, value) => C.printOf({ key: ASSIGN_KEY, date, tkey, value: value || null });
const crewPrint = (cs, id) => { const x = crewById(cs, id); return C.printOf({ key: CREWS_KEY, id, entry: x ? bare(x.entry) : null }); };

// ── Card pieces ─────────────────────────────────────────────────────────────

const P_ = () => C.preview();
const call = (key, body) => ({ handler: 'data/[key]', method: 'POST', query: { key }, body });
const DAY_LONG = d => { const t = new Date(`${d}T12:00:00Z`); return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][t.getUTCDay()]} ${dayText(d)}`; };
function bookingRows(o) {
  const P = P_();
  const rows = [
    P.row('date', 'Day', DAY_LONG(o.date)),
    P.row('resource', o.rkind === 'equip' ? 'Machine' : 'Person', o.resource),
    P.row('job', 'Job', jobText(o.job), o.beforeJob ? { before: jobText(o.beforeJob) } : undefined),
    P.row('cost_code', 'Cost code', o.costCode || 'None', o.beforeCode !== undefined ? { before: o.beforeCode || 'None' } : undefined),
    P.row('half_day', 'Half day', o.half ? 'Yes' : 'No', o.beforeHalf !== undefined ? { before: o.beforeHalf ? 'Yes' : 'No' } : undefined),
  ];
  if (o.rkind === 'equip' && o.opName) rows.push(P.row('operator', 'Run by', o.opName));
  if (o.paired && o.paired.length) rows.push(P.row('machines', 'Machines taken off with them', o.paired.map(m => m.resource).join(', ')));
  if (o.moved && o.moved.length) rows.push(P.row('machines', 'Machines moved with them', o.moved.map(m => m.resource).join(', ')));
  if (o.note) rows.push(P.row('note', `Note line ${o.note.line} on the job that day`, o.note.value || 'None', { before: o.note.before || 'None' }));
  return rows;
}
const recordName = (resource, date) => `${resource} \u00b7 ${dayText(date)}`;
/**
 * The machines a person's booking takes with it when it moves to another job
 * or cost code, or to another person (the endpoint moves them, as the page's
 * drop does): { machines: [{ id, resource }] } | { refused } where one would
 * then be on that job twice that day.
 */
function movedWith(st, date, entry, now) {
  if ((entry.kind || 'emp') !== 'emp') return { machines: [] };
  const to = {};
  for (const f of ['division', 'jobId', 'jobName', 'costCode']) if ((now[f] || '') !== (entry[f] || '')) to[f] = now[f];
  if ((now.resource || '') !== (entry.resource || '')) to.op = now.resource;
  if (!['division', 'jobId', 'costCode', 'op'].some(f => has(to, f))) return { machines: [] };
  const day = dayOf(st, date).map(x => x.entry);
  const paired = SE.rules.pairedWith(day, entry).filter(m => m !== entry && !SE.rules.isHaul(m) && m.id !== undefined && m.id !== null && m.id !== '');
  const rest = day.filter(a => a !== entry && !paired.includes(a)).concat([now]);
  const machines = [];
  for (const m of paired) {
    const n = Object.assign({}, bare(m), to);
    if (SE.rules.oneADay(rest, n).outcome !== 'added') return { refused: `${shown(m.resource)} is already on that job that day.` };
    rest.push(n);
    machines.push({ id: String(m.id), resource: shown(m.resource) });
  }
  return { machines };
}
const offWarning = (resource, text) => `${resource} has time off: ${text}`;

/** The note line a booking card may set (a second write): { note } | { error }. */
function noteOf(b, st, job, date, input) {
  const raw = txt(input.note);
  if (!raw.trim()) return { note: null };
  const value = SE.rules.cleanNote(raw);
  if (!b.inTyped(value)) return { error: 'Use the user\'s own words for the note: it is not in what they typed.' };
  const line = lineOf(input.note_line);
  if (!line) return { error: NO_LINE };
  const tkey = noteKey(job.division, job.id, line);
  const before = timeAt(st, date, tkey);
  if (before === value) return { note: null, same: true };
  return { note: { tkey, line, date, before, value, call: call(ASSIGN_KEY, { op: 'note-set', date, key: tkey, value, expect: before }) } };
}

// ── Builders: bookings ──────────────────────────────────────────────────────

const newBookingId = st => { for (;;) { const id = `s${crypto.randomBytes(6).toString('hex')}`; if (!byId(st, id)) return id; } };

/**
 * One booking's card (the kind's own builder, merged by multi.js for
 * several). `o`: { date, res, job, costCode, codeNamed, half, opName, note,
 * st, facts, from, fromJob, alsoBooked } (from: the booking moved, op set;
 * alsoBooked: the bookings earlier on the same card, that day).
 */
function oneBooking(b, o) {
  const P = P_();
  const kind = 'sched.booking.create-edit';
  const { date, res, job, st } = o;
  const day = dayOf(st, date).map(x => x.entry).concat(o.alsoBooked || []);
  const no = SE.rules.ruleRefusal;
  let op, id, entry = null, fields = null, now, outcome, beforeCode, beforeHalf, beforeJob;
  if (o.from) {
    entry = o.from.entry;
    id = String(o.from.id);
    fields = {};
    const moved = entry.division !== job.division || String(entry.jobId) !== job.id;
    if (moved) Object.assign(fields, { division: job.division, jobId: job.id, jobName: job.name });
    if ((moved || o.codeNamed) && (entry.costCode || '') !== (o.costCode || '')) fields.costCode = o.costCode || '';
    if (typeof o.half === 'boolean' && Boolean(entry.half) !== o.half) fields.half = o.half;
    if (!Object.keys(fields).length) return { exists: true };
    now = Object.assign({}, bare(entry), fields);
    if (moved && SE.rules.oneADay(day.filter(a => a !== entry), now).outcome !== 'added') {
      return { refused: `${shown(entry.resource)} is already on that job that day.`, kind, division: DIVISION };
    }
    op = 'set'; outcome = 'set';
    if (moved) beforeJob = o.fromJob;
  } else {
    const proto = { resource: res.name, kind: res.kind, division: job.division, jobId: job.id, costCode: o.costCode || '' };
    if (res.kind === 'equip' && o.opName) proto.op = o.opName;
    const place = SE.rules.oneADay(day, proto);
    const halfTo = typeof o.half === 'boolean' ? o.half : null;
    if (place.outcome === 'added') {
      op = 'add'; outcome = 'added'; id = newBookingId(st);
      now = Object.assign({ id }, proto, { jobName: job.name, half: halfTo === true });
    } else {
      entry = place.entry;
      if (entry.id === undefined || entry.id === null || entry.id === '') {
        return { refused: `${res.name}'s booking on ${job.name} that day has no id, so it is changed on the board only.`, kind, division: DIVISION };
      }
      id = String(entry.id);
      fields = {};
      if (place.outcome === 'retagged') fields.costCode = proto.costCode;
      if (halfTo !== null && Boolean(entry.half) !== halfTo) fields.half = halfTo;
      if (!Object.keys(fields).length) return { exists: true };
      now = Object.assign({}, bare(entry), fields);
      // A new cost code alone is the page's placeOnJob (op add): the endpoint
      // re-tags the booking it finds. With a half day too, one set of both.
      if (place.outcome === 'retagged' && !has(fields, 'half')) { op = 'add'; outcome = 'retagged'; } else { op = 'set'; outcome = 'set'; }
    }
  }
  if (has(fields || {}, 'costCode') || outcome === 'retagged') beforeCode = entry ? entry.costCode || '' : undefined;
  if (has(fields || {}, 'half')) beforeHalf = Boolean(entry.half);
  const refusal = no(o.facts, now, date);
  if (refusal) return { refused: `${refusal.body.detail}.`, kind, division: DIVISION };
  if (now.kind === 'equip' && now.op && !SE.rules.operatorInCell(day.filter(a => a !== entry), now)) {
    return { refused: `${shown(now.resource)} goes on a job with ${now.op}, who is not booked on that job and cost code that day.`, kind, division: DIVISION };
  }
  const warn = SE.rules.softOff(o.facts, now, date);
  // The machines they run where they were go with them (a move or a re-tag).
  const mv = entry ? movedWith(st, date, entry, now) : { machines: [] };
  if (mv.refused) return { refused: mv.refused, kind, division: DIVISION };
  const resource = shown(now.resource);
  const rkind = now.kind || 'emp';
  let body;
  if (op === 'add' && outcome === 'added') {
    const booking = { id, resource, kind: rkind, division: job.division, jobId: job.id, jobName: job.name, costCode: now.costCode || '', half: Boolean(now.half) };
    if (rkind === 'equip' && now.op) booking.op = now.op;
    body = { op: 'add', date, id, booking };
  } else if (op === 'add') {
    // The re-tag: the booking as the page would drop it (no id of its own).
    const booking = { resource, kind: rkind, division: job.division, jobId: job.id, jobName: job.name, costCode: now.costCode || '', half: Boolean(entry.half) };
    if (rkind === 'equip' && now.op) booking.op = now.op;
    body = { op: 'add', date, booking };
  } else {
    body = { op: 'set', date, id, fields, expect: bare(entry) };
  }
  const record = recordName(resource, date);
  const title = outcome === 'added' ? `Book ${resource} on ${job.name}` : outcome === 'retagged' ? `Change a booking's cost code \u00b7 ${resource}` : `Change a booking \u00b7 ${resource}`;
  const card = P.baseCard(b, { kind, division: DIVISION, title, record, summary: `${job.name} \u00b7 ${DAY_LONG(date)}` });
  card.blocks.push({ heading: record, rows: bookingRows({ date, rkind, resource, job, costCode: now.costCode || '', half: Boolean(now.half),
    opName: now.op, beforeCode, beforeHalf, beforeJob, note: o.note, moved: mv.machines }) });
  if (warn) card.warnings.push(offWarning(resource, warn));
  P.section(card, 'afterwards', 'Afterwards', [
    'Every scheduler\'s board shows it, and the dispatch sheet of that day',
    outcome === 'added' ? 'Undo (Scheduler level 2 and up, for 24 hours while no one changes it) opens a card that takes it off again, to type and confirm'
      : 'Undo (Scheduler level 2 and up, for 24 hours while no one changes it) puts it back as it was',
  ]);
  const before = entry ? { entry: bare(entry), costCode: entry.costCode || '', half: Boolean(entry.half),
    fields: fields ? Object.keys(fields).reduce((x, k) => { x[k] = has(entry, k) ? entry[k] : (k === 'half' ? false : ''); return x; }, {}) : null } : null;
  return {
    kind, verb: 'edit', division: DIVISION, record, card,
    items: [{ kind, division: DIVISION, recordId: `booking:${id}`, basePrint: cellPrint(st, date, resource),
      before, after: { outcome, id, date, resource, display: record },
      request: { key: ASSIGN_KEY, op, outcome, date, id, resource, rkind, job, costCode: now.costCode || '', half: Boolean(now.half), opName: now.op || null,
        fields, note: o.note || null, moved: mv.machines, call: call(ASSIGN_KEY, body) } }],
    booked: now,
  };
}
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

async function buildBooking(b, input) {
  const kind = 'sched.booking.create-edit';
  const P = P_();
  const pol = bookingPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const board = await readBoard(b);
  if (board.error) return { error: board.error };
  if (board.unread) return { error: UNREAD };
  // The job.
  const pj = pickJob(b, board, input, input.job, 'job', kind);
  if (!pj.job) return pj.out;
  const job = pj.job;
  if (job.division === 'trucking') return { refused: HAUL, kind, division: DIVISION };
  // Who.
  const pool = resourcePool(board);
  const named = [];
  let cs = null;
  if (txt(input.crew).trim()) {
    cs = await readCrews(b.sql, b.co);
    const crews = cs.all.filter(x => x.id !== null);
    const pick = C.pickNamed(b, crews, input.crew, { names: x => [shown(x.entry.name)], label: x => shown(x.entry.name), what: 'saved crew', where: 'on the Scheduler' });
    if (!pick.hit) return Object.assign(P.needs('crew', pick.question, pick.choices.slice(0, R.MAX_CHOICES).map(x => ({ label: shown(x.entry.name), value: shown(x.entry.name) }))), { kind, division: DIVISION });
    for (const m of (Array.isArray(pick.hit.entry.members) ? pick.hit.entry.members : [])) {
      const hit = pool.find(x => x.name === shown(m && m.name) && x.kind === ((m && m.kind) || 'emp'));
      if (!hit) return { refused: `${shown(m && m.name) || 'A member'} of ${shown(pick.hit.entry.name)} is not on the Scheduler's people or machines now.`, kind, division: DIVISION };
      named.push(hit);
    }
  }
  const refs = Array.isArray(input.resources) && input.resources.length ? input.resources : input.resource ? [input.resource] : [];
  for (const ref of refs) {
    const r = pickResource(b, pool, ref, 'resource');
    if (!r.hit) return r.out;
    named.push(r.hit);
  }
  if (!named.length) return Object.assign(P.needs('resource', 'Who or which machine?', []), { kind, division: DIVISION });
  const seen = new Set();
  for (const x of named) {
    const k = `${x.kind}:${x.name}`;
    if (seen.has(k)) return { error: `${x.name} is named twice. Name each one once.` };
    seen.add(k);
  }
  for (const x of named) if (x.off) return { refused: `${x.name} is off the Scheduler (Manage System \u2192 Scheduler).`, kind, division: DIVISION };
  // When.
  const dd = datesOf(b, input, kind, (await dayNames(b, board, cs)).concat([input.note]));
  if (!dd.dates) return dd.out || dd;
  if (named.length > 1 && dd.dates.length > 1) return { error: 'One card books one person or machine across several days, or several on one job and one day. Make one card at a time.' };
  if (named.length * dd.dates.length > MAX) return { error: `A card makes at most ${MAX} bookings.` };
  // The cost code, a half day, the operator.
  const pc = pickCode(b, job, input.cost_code, kind);
  if (pc.out) return pc.out;
  if (pc.error) return pc;
  let opName = '';
  if (txt(input.operator).trim()) {
    if (named.length !== 1 || named[0].kind !== 'equip') return { error: 'An operator goes with one machine. Book the person, then the machine they run.' };
    const r = pickResource(b, pool.filter(x => x.kind === 'emp'), input.operator, 'operator');
    if (!r.hit) return r.out;
    if (r.hit.off) return { refused: `${r.hit.name} is off the Scheduler (Manage System \u2192 Scheduler).`, kind, division: DIVISION };
    opName = r.hit.name;
  }
  const half = typeof input.half === 'boolean' ? input.half : undefined;
  const st = await readAssign(b.sql, b.co);
  if (!st.ok) return { error: 'The Scheduler\'s bookings are stored in a form this card cannot read. Change them on the board.' };
  // A move: the booking on the job they are on now.
  let from = null, fromJob = null;
  if (txt(input.from_job).trim()) {
    if (named.length !== 1 || dd.dates.length !== 1) return { error: 'A move is one booking on one day.' };
    const pf = pickJob(b, board, {}, input.from_job, 'from_job', kind);
    if (!pf.job) return pf.out;
    fromJob = pf.job;
    const mine = dayOf(st, dd.dates[0]).filter(x => x.entry.resource === named[0].name && x.entry.division === fromJob.division && x.entry.jobId === fromJob.id);
    if (mine.some(x => SE.rules.isHaul(x.entry))) return { refused: HAUL, kind, division: DIVISION };
    if (!mine.length) return { error: `${named[0].name} is not booked on ${fromJob.name} on ${dayText(dd.dates[0])}.` };
    if (mine.length > 1) return { error: `${named[0].name} has more than one booking on ${fromJob.name} that day. Change it on the board.` };
    if (mine[0].id === null) return { refused: `That booking has no id, so it is changed on the board only.`, kind, division: DIVISION };
    from = mine[0];
  }
  // The note line, on a card of one booking.
  let note = null;
  if (txt(input.note).trim()) {
    if (named.length * dd.dates.length !== 1) return { error: 'A note goes on a card of one booking. Set it on its own card (propose_sched_time).' };
    const n = noteOf(b, st, job, dd.dates[0], input);
    if (n.error) return n;
    note = n.note;
  }
  const outs = [];
  const already = [];
  const alsoBooked = [];
  for (const res of named) {
    for (const date of dd.dates) {
      const out = oneBooking(b, { date, res, job, costCode: pc.code, codeNamed: Boolean(pc.code), half, opName, note, st, facts: board.facts, from, fromJob,
        alsoBooked: alsoBooked.filter(a => a._date === date) });
      if (out.refused || out.error) return out;
      if (out.exists) { already.push(recordName(res.name, date)); continue; }
      outs.push(out);
      alsoBooked.push(Object.assign({}, out.booked, { _date: date }));
    }
  }
  if (!outs.length) {
    return { error: `${already.join(', ')} ${already.length === 1 ? 'is' : 'are'} already booked as asked on ${job.name}. Nothing was prepared.${note ? ' Set the note on its own card (propose_sched_time).' : ''}` };
  }
  let out = outs.length === 1 ? outs[0] : KM.merge(b, outs, { noun: 'bookings', one: 'booking',
    title: n => (named.length > 1 ? `Book ${n} on ${job.name} \u00b7 ${DAY_LONG(dd.dates[0])}` : `Book ${named[0].name} on ${job.name} \u00b7 ${n} days`) });
  if (out.error) return out;
  if (already.length) out.card.notes.push(`Already booked as asked, so not on this card: ${already.join(', ')}.`);
  return out;
}

async function buildBookingDelete(b, input, preset) {
  const kind = 'sched.booking.delete';
  const P = P_();
  const pol = bookingPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const st = await readAssign(b.sql, b.co);
  if (!st.ok) return { error: 'The Scheduler\'s bookings are stored in a form this card cannot read. Change them on the board.' };
  let x;
  if (preset) {
    x = byId(st, preset.id);
    if (!x) return { error: 'That booking is no longer on the board.' };
  } else {
    // The names on the board and on every stored booking: a board that cannot be read just now leaves the stored ones.
    const names = (await dayNames(b, await readBoard(b).catch(() => null))).concat(st.all.flatMap(y => [y.entry.resource, y.entry.jobName, y.entry.op]));
    const dd = datesOf(b, { date: input.date }, kind, names);
    if (!dd.dates) return dd.out || dd;
    const date = dd.dates[0];
    const day = dayOf(st, date);
    const ref = shown(input.resource);
    const people = [...new Set(day.map(y => shown(y.entry.resource)).filter(Boolean))].map(n => ({ name: n }));
    if (!people.length) return { error: `No one is booked on ${dayText(date)}. Nothing was prepared.` };
    const pr = C.pickNamed(b, people, ref, { names: y => [y.name], label: y => y.name, what: 'person or machine', where: `booked on ${dayText(date)}` });
    if (!pr.hit) return Object.assign(P.needs('resource', pr.question, pr.choices.slice(0, R.MAX_CHOICES).map(y => ({ label: y.name, value: y.name }))), { kind, division: DIVISION });
    let mine = day.filter(y => shown(y.entry.resource) === pr.hit.name);
    if (mine.every(y => SE.rules.isHaul(y.entry))) return { refused: HAUL, kind, division: DIVISION };
    mine = mine.filter(y => !SE.rules.isHaul(y.entry));
    const lab = y => [shown(y.entry.jobName) || 'Job', y.entry.costCode ? y.entry.costCode : ''].filter(Boolean).join(' \u00b7 ');
    if (txt(input.job).trim()) {
      const jr = shown(input.job);
      if (!b.inTyped(jr) && !mine.some(y => R.norm(lab(y)) === R.norm(jr))) return { error: `Use the user's own words for the job: "${jr.slice(0, 60)}" is not in what they typed.` };
      const hits = mine.filter(y => R.norm(lab(y)) === R.norm(jr) || R.tokens(jr).every(w => R.tokens(`${lab(y)} ${divTitle(y.entry.division)}`).includes(w)));
      mine = hits.length ? hits : [];
      if (!mine.length) return { error: `${pr.hit.name} is not booked on "${jr.slice(0, 60)}" on ${dayText(date)}.` };
    }
    if (txt(input.cost_code).trim()) {
      const c = shown(input.cost_code);
      const hits = mine.filter(y => R.norm(y.entry.costCode) === R.norm(c));
      if (hits.length) mine = hits;
    }
    if (mine.length > 1) {
      return Object.assign(P.needs('job', `${pr.hit.name} has ${mine.length} bookings on ${dayText(date)}. Which one?`, mine.slice(0, R.MAX_CHOICES).map(y => ({ label: lab(y), value: lab(y) }))), { kind, division: DIVISION });
    }
    x = mine[0];
  }
  if (!x || x.id === null) return { refused: 'That booking has no id, so it is taken off on the board only.', kind, division: DIVISION };
  if (SE.rules.isHaul(x.entry)) return { refused: HAUL, kind, division: DIVISION };
  const e = x.entry;
  const date = x.group;
  const person = (e.kind || 'emp') === 'emp';
  const paired = person ? SE.rules.pairedWith(dayOf(st, date).map(y => y.entry), e).filter(m => m !== e && m.id) : [];
  const resource = shown(e.resource);
  const record = recordName(resource, date);
  const typed = resource ? C.typeable(resource) : `BOOKING ${date}`;
  const job = { division: e.division, id: e.jobId, name: shown(e.jobName) || 'Job', jobNumber: '' };
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Take a booking off \u00b7 ${record}`, record, summary: `${job.name} \u00b7 ${DAY_LONG(date)}` });
  const note = preset && preset.note ? preset.note : null;
  card.blocks.push({ heading: record, rows: bookingRows({ date, rkind: e.kind, resource, job, costCode: e.costCode || '', half: Boolean(e.half), opName: e.op,
    paired: paired.map(m => ({ id: String(m.id), resource: shown(m.resource) })), note }) });
  P.section(card, 'afterwards', 'Afterwards', [
    `Every scheduler's board leaves ${resource} off ${job.name} that day${paired.length ? `, and the ${paired.length === 1 ? 'machine' : 'machines'} they run there with them` : ''}`,
    'Undo (the same login, for 24 hours while no one books it again) puts it back as it was',
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  const pairedBare = paired.map(m => bare(m));
  return {
    kind, verb: 'delete', division: DIVISION, record, card,
    items: [{ kind, division: DIVISION, recordId: `booking:${x.id}`, basePrint: C.printOf({ key: ASSIGN_KEY, date, id: x.id, entry: bare(e), paired: pairedBare }),
      before: { entry: bare(e), date, display: record, paired: pairedBare }, after: null,
      request: { key: ASSIGN_KEY, op: 'remove', date, id: x.id, resource, rkind: e.kind || 'emp', job, costCode: e.costCode || '',
        paired: paired.map(m => ({ id: String(m.id), resource: shown(m.resource) })), note, confirmText: typed,
        call: call(ASSIGN_KEY, { op: 'remove', date, id: x.id, expect: bare(e) }) } }],
  };
}

/**
 * A booking delete's Undo: put back from its tombstone, with the machines
 * that went with it. Put back is booked again: refused where the page would
 * refuse the booking now (`g.facts`, `g.st` the board as read), and a day off
 * asked for or a part day said, as on a booking's card.
 */
function buildBookingRestore(b, g) {
  const kind = 'sched.booking.restore';
  const P = P_();
  const pol = bookingPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const e = g.entry;
  const no = restoreRefusal(g.facts, g.st, e, g.date);
  if (no) return { refused: no, kind, division: DIVISION };
  const warn = SE.rules.softOff(g.facts, e, g.date);
  const resource = shown(e.resource);
  const record = recordName(resource, g.date);
  const job = { division: e.division, id: e.jobId, name: shown(e.jobName) || 'Job', jobNumber: '' };
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Put a booking back \u00b7 ${record}`, record, summary: `${job.name} \u00b7 ${DAY_LONG(g.date)}` });
  card.blocks.push({ heading: record, rows: bookingRows({ date: g.date, rkind: e.kind, resource, job, costCode: e.costCode || '', half: Boolean(e.half), opName: e.op, note: g.note || null })
    .concat(g.paired.length ? [P.row('machines', 'Machines put back with them', g.paired.map(m => m.resource).join(', '))] : []) });
  card.notes.push('Put back as it was when it was taken off.');
  if (warn) card.warnings.push(offWarning(resource, warn));
  return {
    kind, verb: 'restore', division: DIVISION, record, card,
    items: [{ kind, division: DIVISION, recordId: `booking:${g.id}`, basePrint: C.printOf({ restore: g.id, tomb: g.tombPrint }),
      before: { entry: e, date: g.date, display: record }, after: { outcome: 'restored', id: g.id, date: g.date, display: record },
      request: { key: ASSIGN_KEY, op: 'restore', date: g.date, id: g.id, resource, rkind: e.kind || 'emp', job, paired: g.paired, tombPrint: g.tombPrint,
        note: g.note || null, call: call(ASSIGN_KEY, { op: 'restore', id: g.id }) } }],
  };
}

/** A set of a booking's fields (an Undo of a re-tag or a change): `g` { id, fields, note }. */
function buildBookingSet(b, st, g) {
  const kind = 'sched.booking.create-edit';
  const P = P_();
  const x = byId(st, g.id);
  if (!x) return { error: 'That booking is no longer on the board.' };
  const e = x.entry;
  const date = x.group;
  const resource = shown(e.resource);
  const record = recordName(resource, date);
  const now = Object.assign({}, bare(e), g.fields);
  const job = { division: now.division, id: now.jobId, name: shown(now.jobName) || 'Job', jobNumber: '' };
  const beforeJob = (g.fields.jobId !== undefined && g.fields.jobId !== e.jobId) ? { division: e.division, id: e.jobId, name: shown(e.jobName) || 'Job', jobNumber: '' } : undefined;
  const mv = movedWith(st, date, e, now);
  if (mv.refused) return { refused: mv.refused, kind, division: DIVISION };
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Change a booking back \u00b7 ${resource}`, record, summary: `${job.name} \u00b7 ${DAY_LONG(date)}` });
  card.blocks.push({ heading: record, rows: bookingRows({ date, rkind: e.kind, resource, job, costCode: now.costCode || '', half: Boolean(now.half), opName: now.op,
    beforeCode: has(g.fields, 'costCode') ? e.costCode || '' : undefined, beforeHalf: has(g.fields, 'half') ? Boolean(e.half) : undefined, beforeJob, note: g.note || null,
    moved: mv.machines }) });
  P.section(card, 'afterwards', 'Afterwards', ['Every scheduler\'s board shows the booking as it was before the change']);
  const fields = Object.assign({}, g.fields);
  return {
    kind, verb: 'edit', division: DIVISION, record, card,
    items: [{ kind, division: DIVISION, recordId: `booking:${g.id}`, basePrint: cellPrint(st, date, e.resource),
      before: { entry: bare(e), fields: Object.keys(fields).reduce((o, k) => { o[k] = has(e, k) ? e[k] : (k === 'half' ? false : ''); return o; }, {}) },
      after: { outcome: 'set', id: g.id, date, resource, display: record },
      request: { key: ASSIGN_KEY, op: 'set', outcome: 'set', date, id: g.id, resource, rkind: e.kind || 'emp', job, costCode: now.costCode || '', half: Boolean(now.half),
        opName: now.op || null, fields, note: g.note || null, moved: mv.machines, call: call(ASSIGN_KEY, { op: 'set', date, id: g.id, fields, expect: bare(e) }) } }],
  };
}

/** Why a booking put back now would be refused (the page's words), or null. */
function restoreRefusal(facts, st, entry, date) {
  const no = SE.rules.ruleRefusal(facts, entry, date);
  if (no) return `${no.body.detail}.`;
  if (entry.kind === 'equip' && entry.op && st && !SE.rules.operatorInCell(dayOf(st, date).map(x => x.entry), entry)) {
    return `${shown(entry.resource)} goes on a job with ${entry.op}, who is not booked on that job and cost code that day.`;
  }
  return null;
}

// ── Builders: site times and notes ──────────────────────────────────────────

/** "7", "7am", "6:30 pm", "06:30", "18:30" as HH:MM; null where it is none. */
function timeValue(s) {
  const m = /^\s*(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?\s*$/i.exec(txt(s));
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] === undefined ? 0 : Number(m[2]);
  const ap = m[3] ? m[3][0].toLowerCase() : '';
  if (min > 59 || h > 23 || (ap && (h < 1 || h > 12))) return null;
  if (ap === 'p' && h < 12) h += 12;
  if (ap === 'a' && h === 12) h = 0;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

async function buildTime(b, input, preset) {
  const kind = 'sched.sitetimes.notes';
  const P = P_();
  const pol = bookingPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let job, date, what, line, value;
  const st = await readAssign(b.sql, b.co);
  if (!st.ok) return { error: 'The Scheduler\'s times and notes are stored in a form this card cannot read. Change them on the board.' };
  if (preset) {
    ({ job, date, what, line } = preset);
    value = preset.value || null;
  } else {
    const board = await readBoard(b);
    if (board.error) return { error: board.error };
    const pj = pickJob(b, board, input, input.job, 'job', kind);
    if (!pj.job) return pj.out;
    job = pj.job;
    if (job.division === 'trucking') return { refused: HAUL, kind, division: DIVISION };
    const dd = datesOf(b, { date: input.date }, kind, (await dayNames(b, board)).concat([input.what === 'note' ? input.value : null]));
    if (!dd.dates) return dd.out || dd;
    date = dd.dates[0];
    what = ['site', 'shop', 'note'].includes(input.what) ? input.what : 'site';
    line = what === 'note' ? lineOf(input.line) : 1;
    if (!line) return { error: NO_LINE };
    if (input.clear === true) value = null;
    else if (what === 'note') {
      value = SE.rules.cleanNote(input.value);
      if (!value) return Object.assign(P.needs('value', 'What should the note say?', []), { kind, division: DIVISION });
      if (!b.inTyped(value)) return { error: 'Use the user\'s own words for the note: it is not in what they typed.' };
    } else {
      const raw = txt(input.value).trim();
      if (!raw) return Object.assign(P.needs('value', `What ${what === 'shop' ? 'shop' : 'site'} time?`, []), { kind, division: DIVISION });
      value = timeValue(raw);
      if (!value) return { error: `"${raw.slice(0, 20)}" is not a time this card can read (for example 6:30 or 7am).` };
      if (!b.typed.some(t => ` ${timeWords(t)} `.includes(` ${timeWords(raw)} `))) return { error: `Use the user's own time: "${raw.slice(0, 20)}" is not in what they typed.` };
    }
  }
  const tkey = timeKeyOf(what, job, line);
  const before = timeAt(st, date, tkey);
  if ((before || null) === (value || null)) return { error: `${whatText(what, line)} of ${job.name} on ${dayText(date)} is already ${value ? `"${value}"` : 'clear'}. Nothing was prepared.` };
  const label = whatText(what, line);
  const record = `${job.name} \u00b7 ${label} \u00b7 ${dayText(date)}`;
  const card = P.baseCard(b, { kind, division: DIVISION, title: `${value ? 'Set' : 'Clear'} ${what === 'note' ? 'a note line' : `the ${label.toLowerCase()}`} \u00b7 ${job.name}`, record,
    summary: `${job.name} \u00b7 ${DAY_LONG(date)}` });
  card.blocks.push({ heading: record, rows: [P.row('date', 'Day', DAY_LONG(date)), P.row('job', 'Job', jobText(job)),
    P.row('value', label, value || 'None', { before: before || 'None' })] });
  P.section(card, 'afterwards', 'Afterwards', [
    `Every scheduler's board and the dispatch sheet show it${value ? '' : ' cleared'}`,
    'Undo (Scheduler level 2 and up, for 24 hours while no one changes it) puts it back as it was',
  ]);
  const op = `${what === 'note' ? 'note' : 'time'}-${value ? 'set' : 'clear'}`;
  const body = Object.assign({ op, date, key: tkey }, value ? { value } : {}, { expect: before });
  return {
    kind, verb: 'edit', division: DIVISION, record, card,
    items: [{ kind, division: DIVISION, recordId: `time:${date}/${tkey}`, basePrint: timePrint(date, tkey, before),
      before: { value: before }, after: { value, display: record },
      request: { key: ASSIGN_KEY, date, tkey, what, line, job, value, before, call: call(ASSIGN_KEY, body) } }],
  };
}

// ── Builders: crews ─────────────────────────────────────────────────────────

const membersText = list => (Array.isArray(list) && list.length ? list.map(m => shown(m && m.name) + ((m && m.kind) === 'equip' ? ' (machine)' : '')).join(', ') : 'None');
const crewName = x => shown(x && x.entry && x.entry.name);
function crewRows(name, members, before) {
  const P = P_();
  return [
    P.row('crew', 'Crew', name, before && before.name !== undefined && before.name !== name ? { before: before.name } : undefined),
    P.row('members', 'Members', membersText(members), before && before.members && membersText(before.members) !== membersText(members) ? { before: membersText(before.members) } : undefined),
  ];
}
function pickCrew(b, cs, ref, kind) {
  const P = P_();
  const all = cs.all;
  const pick = C.pickNamed(b, all, ref, { names: x => [crewName(x)], label: x => crewName(x) || 'A crew with no name', what: 'saved crew', where: 'on the Scheduler' });
  if (!pick.hit) return { out: Object.assign(P.needs('crew', pick.question, pick.choices.slice(0, R.MAX_CHOICES).map(x => ({ label: crewName(x), value: crewName(x) }))), { kind, division: DIVISION }) };
  // Q18: a crew saved before crews had ids cannot be named in a change.
  if (pick.hit.id === null) return { out: { refused: `${crewName(pick.hit) || 'That crew'} has no id, so it is changed in the crews window only.`, kind, division: DIVISION } };
  return { hit: pick.hit };
}

async function buildCrew(b, input, preset) {
  const kind = 'sched.crews.create-edit';
  const P = P_();
  const pol = crewPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const cs = await readCrews(b.sql, b.co);
  if (!cs.ok) return { error: 'The saved crews are stored in a form this card cannot read. Change them in the crews window.' };
  let hit = null, name, members;
  if (preset) {
    hit = crewById(cs, preset.id);
    if (!hit) return { error: 'That crew is no longer saved.' };
    name = preset.fields.name !== undefined ? preset.fields.name : shown(hit.entry.name);
    members = preset.fields.members !== undefined ? preset.fields.members : hit.entry.members;
  } else {
    let pool = null;
    const resolve = async list => {
      if (!pool) {
        const board = await readBoard(b);
        if (board.error) return { error: board.error };
        pool = resourcePool(board).filter(x => !x.off);
      }
      const out = [];
      for (const ref of list) {
        const r = pickResource(b, pool, ref, 'members');
        if (!r.hit) return { out: Object.assign(r.out, { kind }) };
        if (!out.some(m => m.name === r.hit.name && m.kind === r.hit.kind)) out.push({ name: r.hit.name, kind: r.hit.kind });
      }
      return { members: out };
    };
    if (txt(input.crew).trim()) {
      const pc = pickCrew(b, cs, input.crew, kind);
      if (!pc.hit) return pc.out;
      hit = pc.hit;
    }
    const newName = shown(input.name);
    if (newName) {
      if (!b.inTyped(newName)) return { error: `Use the user's own words for the crew's name: "${newName.slice(0, 60)}" is not in what they typed.` };
      if (newName.length > 120) return { error: 'A crew\'s name is at most 120 characters.' };
      const taken = cs.all.find(x => x !== hit && fold(crewName(x)) === fold(newName));
      if (taken) return { refused: `A crew named "${crewName(taken)}" is already saved. Name it differently, or change that one.`, kind, division: DIVISION };
    }
    if (!hit && !newName) return Object.assign(P.needs('name', txt(input.crew).trim() ? 'Which crew?' : 'What should the new crew be called?', []), { kind, division: DIVISION });
    name = newName || shown(hit.entry.name);
    members = hit ? (Array.isArray(hit.entry.members) ? hit.entry.members.map(m => ({ name: shown(m && m.name), kind: (m && m.kind) || 'emp' })) : []) : [];
    if (Array.isArray(input.members) && input.members.length) {
      const r = await resolve(input.members);
      if (r.error || r.out) return r.error ? r : r.out;
      members = r.members;
    }
    if (Array.isArray(input.add_members) && input.add_members.length) {
      const r = await resolve(input.add_members);
      if (r.error || r.out) return r.error ? r : r.out;
      for (const m of r.members) if (!members.some(x => x.name === m.name && x.kind === m.kind)) members.push(m);
    }
    if (Array.isArray(input.remove_members) && input.remove_members.length) {
      for (const ref of input.remove_members) {
        const pick = C.pickNamed(b, members, ref, { names: m => [m.name], label: m => m.name, what: 'member', where: `of ${name}` });
        if (!pick.hit) return Object.assign(P.needs('remove_members', pick.question, pick.choices.slice(0, R.MAX_CHOICES).map(m => ({ label: m.name, value: m.name }))), { kind, division: DIVISION });
        members = members.filter(m => m !== pick.hit);
      }
    }
    if (!members.length) return hit ? { error: 'A crew keeps at least one person. To take the crew away, delete it (propose_sched_crew_delete).' }
      : Object.assign(P.needs('members', `Who is on ${name}?`, []), { kind, division: DIVISION });
    if (members.length > MAX_MEMBERS) return { error: `A crew has at most ${MAX_MEMBERS} members here.` };
  }
  if (!hit) {
    const id = (() => { for (;;) { const x = `c${crypto.randomBytes(6).toString('hex')}`; if (!crewById(cs, x)) return x; } })();
    const entry = { id, name, members };
    const card = P.baseCard(b, { kind, division: DIVISION, title: `New crew \u00b7 ${name}`, record: name, summary: `${name} \u00b7 ${C.plural(members.length, 'member', 'members')}` });
    card.blocks.push({ heading: name, rows: crewRows(name, members) });
    P.section(card, 'afterwards', 'Afterwards', ['Every scheduler\'s crews window lists it, to drop on the board',
      'Undo (Scheduler level 3 and admin, for 24 hours while no one changes it) opens a card that deletes it again, to type and confirm']);
    return {
      kind, verb: 'edit', division: DIVISION, record: name, card,
      items: [{ kind, division: DIVISION, recordId: `crew:${id}`, basePrint: C.printOf({ key: CREWS_KEY, add: id, name: fold(name) }),
        before: null, after: { outcome: 'added', id, entry, display: name },
        request: { key: CREWS_KEY, op: 'add', id, name, call: call(CREWS_KEY, { op: 'add', id, crew: entry }) } }],
    };
  }
  const was = { name: shown(hit.entry.name), members: Array.isArray(hit.entry.members) ? hit.entry.members : [] };
  const fields = {};
  if (name !== was.name) fields.name = name;
  if (C.printOf(members) !== C.printOf(was.members)) fields.members = members;
  if (!Object.keys(fields).length) return { error: `${was.name} is already as asked. Nothing was prepared.` };
  const card = P.baseCard(b, { kind, division: DIVISION, title: preset ? `Change a crew back \u00b7 ${was.name}` : `Change a crew \u00b7 ${was.name}`, record: was.name,
    summary: `${name} \u00b7 ${C.plural(members.length, 'member', 'members')}` });
  card.blocks.push({ heading: was.name, rows: crewRows(name, members, was) });
  P.section(card, 'afterwards', 'Afterwards', ['Every scheduler\'s crews window shows it as changed; bookings already made stay as they are',
    'Undo (Scheduler level 3 and admin, for 24 hours while no one changes it) puts it back as it was']);
  return {
    kind, verb: 'edit', division: DIVISION, record: was.name, card,
    items: [{ kind, division: DIVISION, recordId: `crew:${hit.id}`, basePrint: crewPrint(cs, hit.id),
      before: { entry: bare(hit.entry), fields: Object.keys(fields).reduce((o, k) => { o[k] = k === 'name' ? was.name : was.members; return o; }, {}) },
      after: { outcome: 'set', id: hit.id, display: name },
      request: { key: CREWS_KEY, op: 'set', id: hit.id, name, fields, call: call(CREWS_KEY, { op: 'set', id: hit.id, fields, expect: bare(hit.entry) }) } }],
  };
}

async function buildCrewDelete(b, input, preset) {
  const kind = 'sched.crews.delete';
  const P = P_();
  const pol = crewPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const cs = await readCrews(b.sql, b.co);
  if (!cs.ok) return { error: 'The saved crews are stored in a form this card cannot read. Change them in the crews window.' };
  let hit;
  if (preset) {
    hit = crewById(cs, preset.id);
    if (!hit) return { error: 'That crew is no longer saved.' };
  } else {
    if (!cs.all.length) return { refused: 'No crew is saved on the Scheduler.', kind, division: DIVISION };
    const pc = pickCrew(b, cs, input.crew, kind);
    if (!pc.hit) return pc.out;
    hit = pc.hit;
  }
  const name = crewName(hit) || 'A crew';
  const typed = crewName(hit) ? C.typeable(crewName(hit)) : 'CREW';
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Delete a crew \u00b7 ${name}`, record: name, summary: name });
  card.blocks.push({ heading: name, rows: crewRows(name, hit.entry.members) });
  P.section(card, 'afterwards', 'Afterwards', ['The crews window no longer lists it; bookings made with it stay on the board',
    'Undo (the same login, for 24 hours while no one adds it again) puts it back with its members']);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  return {
    kind, verb: 'delete', division: DIVISION, record: name, card,
    items: [{ kind, division: DIVISION, recordId: `crew:${hit.id}`, basePrint: crewPrint(cs, hit.id),
      before: { entry: bare(hit.entry), display: name }, after: null,
      request: { key: CREWS_KEY, op: 'remove', id: hit.id, name, confirmText: typed, call: call(CREWS_KEY, { op: 'remove', id: hit.id, expect: bare(hit.entry) }) } }],
  };
}

function buildCrewRestore(b, g) {
  const kind = 'sched.crews.restore';
  const P = P_();
  const pol = crewPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const name = shown(g.entry.name) || 'A crew';
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Put a crew back \u00b7 ${name}`, record: name, summary: name });
  card.blocks.push({ heading: name, rows: crewRows(name, g.entry.members) });
  card.notes.push('Put back with the members it had when it was deleted.');
  return {
    kind, verb: 'restore', division: DIVISION, record: name, card,
    items: [{ kind, division: DIVISION, recordId: `crew:${g.id}`, basePrint: C.printOf({ restore: g.id, tomb: g.tombPrint }),
      before: { entry: g.entry, display: name }, after: { outcome: 'restored', id: g.id, display: name },
      request: { key: CREWS_KEY, op: 'restore', id: g.id, name, tombPrint: g.tombPrint, call: call(CREWS_KEY, { op: 'restore', id: g.id }) } }],
  };
}

// ── The confirm ─────────────────────────────────────────────────────────────

const recName = (row, item) => txt((row.card && row.card.record) || (item.after && item.after.display) || (item.before && item.before.display)) || 'It';
const opOf = item => txt(item.request && item.request.call && item.request.call.body && item.request.call.body.op);
const isCrewItem = item => item.request && item.request.key === CREWS_KEY;

/** The endpoint's answer when it is not a success. */
function failOf(a) {
  const body = (a && a.body) || {};
  if (!a || !a.status || a.status >= 500) return { outcome: 'error', answer: a, message: body.detail ? `${txt(body.detail)}` : undefined };
  if (a.status === 409 && body.error === 'Busy') return { outcome: 'error', answer: a, message: 'Someone else was saving the Scheduler at that moment, so this was not saved. Confirm again.' };
  if (a.status === 409 && body.error === 'Gone') return { outcome: 'gone', answer: a };
  if (a.status === 409 && body.error === 'Conflict') return { outcome: 'stale', answer: a };
  return { outcome: 'refused', answer: a, message: txt(body.detail) || C.answerWords(body, 'The change was refused.') };
}

/** The card's note line, its second write (after the booking's): { done, why }. */
async function writeNote(ctx, row, item) {
  const n = item.request.note;
  if (!n) return { done: false };
  const a = await C.runCall(ctx, n.call, { body: Object.assign({ rid: noteRidOf(row, item) }, n.call.body) });
  if (a.status === 200 && a.body && a.body.ok) return { done: true };
  const f = failOf(a);
  return { done: false, why: f.outcome === 'stale' ? 'someone changed that note line since this card was made' : txt(f.message || 'it could not be saved').replace(/[.\s]+$/, '') };
}
/** The note owed by a landed booking card: sent on a Confirm again (ctx), read back otherwise. */
async function noteOwed(sql, row, item, st, ctx) {
  const n = item.request.note;
  if (!n) return { done: false };
  const rec = await noteReceipt(sql, row, item);
  if (rec && rec.reason === 'applied') return { done: true };
  if (timeAt(st, n.date, n.tkey) === (n.value || null)) return { done: true };
  if (!ctx) return { done: false, why: 'it was not saved before the attempt stopped' };
  return writeNote(ctx, row, item);
}

function bookingMessage(item, outcome, noteOut) {
  const req = item.request;
  const day = dayText(req.date);
  let m;
  if (outcome === 'removed') m = `Took ${req.resource} off ${req.job.name} on ${day}.`;
  else if (outcome === 'restored') m = `Put ${req.resource} back on ${req.job.name} on ${day}.`;
  else if (outcome === 'retagged') m = `${req.resource}'s booking on ${req.job.name} on ${day} is now on cost code ${req.costCode || 'none'}.`;
  else if (outcome === 'set') m = `Changed ${req.resource}'s booking on ${day}.`;
  else m = `Booked ${req.resource} on ${req.job.name} on ${day}.`;
  if ((outcome === 'set' || outcome === 'retagged') && Array.isArray(req.moved) && req.moved.length) {
    m += ` ${req.moved.map(x => x.resource).join(', ')} went with them.`;
  }
  if (req.note) m += noteOut && noteOut.done ? ` Note line ${req.note.line} ${req.note.value ? 'set' : 'cleared'}.` : ` The note line was not set: ${(noteOut && noteOut.why) || 'it could not be saved'}.`;
  return m;
}
function afterOfBooking(item, st, answer, noteOut) {
  const req = item.request;
  const op = opOf(item);
  const id = String((answer && answer.id) || req.id);
  const outcome = op === 'remove' ? 'removed' : op === 'restore' ? 'restored' : op === 'set' ? 'set' : (answer && answer.outcome) || req.outcome;
  const x = byId(st, id);
  const note = req.note && noteOut && noteOut.done ? { tkey: req.note.tkey, date: req.date, value: req.note.value, before: req.note.before } : null;
  const after = { outcome, id, date: req.date, resource: req.resource, display: recordName(req.resource, req.date), note };
  if (outcome === 'retagged') after.beforeCode = answer && answer.before ? txt(answer.before.costCode) : txt(item.before && item.before.costCode);
  if (op === 'remove') after.paired = Array.isArray(answer && answer.paired) ? answer.paired.map(String) : [];
  if (op === 'restore') after.paired = Array.isArray(answer && answer.paired) ? answer.paired.map(String) : [];
  if (x) after.entry = bare(x.entry);
  return { after, afterPrint: op === 'remove' ? null : bookingPrint(st, id, note) };
}

// Bookings, times and notes: one preflight, run and landed for all four kinds.

async function preflight(ctx, row, item) {
  const req = item.request;
  const co = row.company_code;
  if (await mainReceipt(ctx.sql, row, item)) return { ok: true, current: null, replay: true };
  const op = opOf(item);
  if (isCrewItem(item)) {
    const cs = await readCrews(ctx.sql, co);
    if (!cs.ok) return { error: 'The saved crews could not be read.', status: 409 };
    const now = crewById(cs, req.id);
    if (op === 'add') {
      if (now) return { stale: true, why: 'A crew with this card\'s id was saved since this card was made. Nothing was changed.' };
      if (cs.all.some(x => fold(crewName(x)) === fold(req.name))) return { stale: true, why: `A crew named "${req.name}" was saved since this card was made. Nothing was changed.` };
      return { ok: true, current: null };
    }
    if (op === 'restore') {
      if (now) return { stale: true, why: `${req.name} is back since this card was made. Nothing was changed.` };
      const t = await tombOf(ctx.sql, co, SE.CREW.kind, CREWS_KEY, req.id);
      if (!t || t.reason !== 'deleted' || tombPrint(t) !== req.tombPrint) return { stale: true, why: `${req.name} was put back or deleted again since this card was made. Nothing was changed.` };
      return { ok: true, current: null };
    }
    if (!now) return { gone: true };
    if (crewPrint(cs, req.id) !== item.base_print) return { stale: true, why: `${recName(row, item)} changed since this card was made. Nothing was changed.` };
    return { ok: true, current: now };
  }
  const st = await readAssign(ctx.sql, co);
  if (!st.ok) return { error: 'The Scheduler\'s bookings could not be read.', status: 409 };
  if (isTimeOp(req.call.body)) {
    if (timePrint(req.date, req.tkey, timeAt(st, req.date, req.tkey)) !== item.base_print) {
      return { stale: true, why: `${recName(row, item)} changed since this card was made. Nothing was changed.` };
    }
    return { ok: true, current: null };
  }
  if (req.note && timeAt(st, req.note.date, req.note.tkey) !== (req.note.before || null)) {
    return { stale: true, why: `Note line ${req.note.line} of ${req.job.name} on ${dayText(req.date)} changed since this card was made. Nothing was changed.` };
  }
  if (op === 'restore') {
    if (byId(st, req.id)) return { stale: true, why: `${recName(row, item)} is back on the board since this card was made. Nothing was changed.` };
    const t = await tombOf(ctx.sql, co, SE.BOOKING.kind, ASSIGN_KEY, req.id);
    if (!t || t.reason !== 'deleted' || tombPrint(t) !== req.tombPrint) return { stale: true, why: `${recName(row, item)} was put back or taken off again since this card was made. Nothing was changed.` };
    // Put back is booked again: the page's rules, as for an add.
    const facts = await factsFor(ctx, co);
    if (facts.unread) return { error: UNCHECKED, status: 503 };
    const no = restoreRefusal(facts, st, tombEntry(t), (isObj(t.snapshot) && t.snapshot.group) || req.date);
    if (no) return { error: no, status: 403 };
    return { ok: true, current: null };
  }
  if (op === 'remove') {
    const x = byId(st, req.id);
    if (!x) return { gone: true };
    const paired = SE.rules.pairedWith(dayOf(st, x.group).map(y => y.entry), x.entry).filter(m => m !== x.entry && m.id).map(bare);
    if (x.group !== req.date || C.printOf({ key: ASSIGN_KEY, date: x.group, id: req.id, entry: bare(x.entry), paired }) !== item.base_print) {
      return { stale: true, why: `${recName(row, item)} changed since this card was made. Nothing was changed.` };
    }
    return { ok: true, current: x };
  }
  // An add or a set: the rules first (a person kept off, or approved off the
  // whole day, is refused in the page's words), then the record as read.
  const facts = await factsFor(ctx, co);
  if (facts.unread) return { error: UNCHECKED, status: 503 };
  const x = op === 'set' ? byId(st, req.id) : null;
  if (op === 'set' && !x) return { gone: true };
  const placeMoved = op === 'add' || ['resource', 'op', 'division', 'jobId', 'costCode'].some(f => req.fields && has(req.fields, f));
  if (placeMoved) {
    const proto = op === 'add' ? req.call.body.booking : Object.assign({}, bare(x.entry), req.fields);
    const no = SE.rules.ruleRefusal(facts, proto, req.date);
    if (no) return { error: `${no.body.detail}.`, status: 403 };
  }
  if (cellPrint(st, req.date, req.resource) !== item.base_print) {
    return { stale: true, why: `${req.resource}'s bookings on ${dayText(req.date)} changed since this card was made. Nothing was changed.` };
  }
  return { ok: true, current: x };
}

async function run(ctx, row, item) {
  const req = item.request;
  const a = await C.runCall(ctx, req.call, { body: Object.assign({ rid: ridOf(row, item) }, req.call.body) });
  const body = (a && a.body) || {};
  if (!(a.status === 200 && body.ok)) return failOf(a);
  const co = row.company_code;
  if (isCrewItem(item)) {
    const cs = await readCrews(ctx.sql, co);
    return Object.assign({ outcome: 'landed', answer: a }, crewAfter(item, cs), { message: crewMessage(item) });
  }
  if (isTimeOp(req.call.body)) {
    const st = await readAssign(ctx.sql, co);
    const now = timeAt(st, req.date, req.tkey);
    return { outcome: 'landed', answer: a, after: { value: now, display: item.after && item.after.display }, afterPrint: timePrint(req.date, req.tkey, now), message: timeMessage(item) };
  }
  if (opOf(item) === 'add' && body.outcome === 'exists') {
    // Someone booked it so since the card was made: nothing of this card is
    // saved, the note line included (its own card sets it), and no Undo.
    const id = txt(body.id) || req.id || null;
    return { outcome: 'noop', answer: a, after: { outcome: 'exists', id, date: req.date, resource: req.resource, display: item.after && item.after.display },
      message: `${req.resource} is already on ${req.job.name} on ${dayText(req.date)}. Nothing was changed${req.note ? ', the note line included: set it on its own card' : ''}.` };
  }
  const noteOut = await writeNote(ctx, row, item);
  const st = await readAssign(ctx.sql, co);
  const at = afterOfBooking(item, st, body, noteOut);
  const lines = body.warning ? [offWarning(req.resource, txt(body.warning))] : [];
  return { outcome: 'landed', answer: a, after: at.after, afterPrint: at.afterPrint, lines, message: bookingMessage(item, at.after.outcome, noteOut) };
}

/** Did an interrupted attempt land? Its receipt says so; else the record as the card left it. */
async function landed(sql, row, item, ctx) {
  const req = item.request;
  const co = row.company_code;
  const rec = await mainReceipt(sql, row, item);
  if (rec && rec.reason !== 'applied') return { landed: false };
  const answer = rec && isObj(rec.snapshot) && isObj(rec.snapshot.answer) ? rec.snapshot.answer : null;
  const op = opOf(item);
  if (isCrewItem(item)) {
    const cs = await readCrews(sql, co);
    const now = crewById(cs, req.id);
    if (!rec) {
      if (op === 'remove') {
        const t = await tombOf(sql, co, SE.CREW.kind, CREWS_KEY, req.id);
        if (now || !t || t.via !== 'mathis' || t.deleted_by !== row.username) return { landed: false };
      } else if (!now) return { landed: false };
      else if (op === 'set' && Object.keys(req.fields).some(k => C.printOf(now.entry[k]) !== C.printOf(req.fields[k]))) return { landed: false };
      else if (op === 'add' && fold(crewName(now)) !== fold(req.name)) return { landed: false };
    }
    return Object.assign({ landed: true }, crewAfter(item, cs), { message: crewMessage(item) });
  }
  const st = await readAssign(sql, co);
  if (isTimeOp(req.call.body)) {
    const now = timeAt(st, req.date, req.tkey);
    if (!rec && now !== (req.value || null)) return { landed: false };
    return { landed: true, after: { value: now, display: item.after && item.after.display }, afterPrint: timePrint(req.date, req.tkey, now), message: timeMessage(item) };
  }
  if (!rec) {
    const x = byId(st, req.id);
    if (op === 'remove') {
      const t = await tombOf(sql, co, SE.BOOKING.kind, ASSIGN_KEY, req.id);
      if (x || !t || t.via !== 'mathis' || t.deleted_by !== row.username) return { landed: false };
    } else if (op === 'restore') {
      if (!x) return { landed: false };
    } else if (op === 'set') {
      if (!x || Object.keys(req.fields).some(k => C.printOf(x.entry[k] === undefined ? (k === 'half' ? false : '') : x.entry[k]) !== C.printOf(req.fields[k]))) return { landed: false };
    } else if (req.outcome === 'retagged') {
      if (!x || (x.entry.costCode || '') !== (req.costCode || '')) return { landed: false };
    } else if (!x) return { landed: false };
  }
  if (answer && answer.outcome === 'exists') return { landed: true, after: null, afterPrint: null, message: `${req.resource} is already on ${req.job.name} on ${dayText(req.date)}.` };
  const noteOut = await noteOwed(sql, row, item, st, ctx);
  const st2 = noteOut.done && ctx ? await readAssign(sql, co) : st;
  const at = afterOfBooking(item, st2, answer || { id: req.id, outcome: req.outcome }, noteOut);
  return { landed: true, after: at.after, afterPrint: at.afterPrint, message: bookingMessage(item, at.after.outcome, noteOut) };
}

function timeMessage(item) {
  const req = item.request;
  return `${whatText(req.what, req.line)} of ${req.job.name} on ${dayText(req.date)} ${req.value ? `set to "${req.value}"` : 'cleared'}.`;
}
function crewMessage(item) {
  const req = item.request;
  const op = opOf(item);
  return op === 'add' ? `Saved the crew ${req.name}.` : op === 'remove' ? `Deleted the crew ${req.name}.` : op === 'restore' ? `Put the crew ${req.name} back.` : `Changed the crew ${req.name}.`;
}
function crewAfter(item, cs) {
  const req = item.request;
  const now = crewById(cs, req.id);
  const op = opOf(item);
  if (op === 'remove') return { after: null, afterPrint: null };
  return { after: { outcome: op === 'add' ? 'added' : op === 'restore' ? 'restored' : 'set', id: req.id, entry: now ? bare(now.entry) : null, display: req.name },
    afterPrint: crewPrint(cs, req.id) };
}

function goneMessage(row, item) {
  const op = opOf(item);
  if (op === 'remove') return `${recName(row, item)} was already taken off. Nothing more was changed.`;
  return `${recName(row, item)} is not there any more: someone took it off since this card was made. Nothing was changed.`;
}

// ── Undo ────────────────────────────────────────────────────────────────────

function inverse(kind, item) {
  const after = (item && item.after) || {};
  switch (kind) {
    case 'sched.booking.create-edit':
      if (after.outcome === 'exists') return null;
      return after.outcome === 'added' ? 'sched.booking.delete' : 'sched.booking.create-edit';
    case 'sched.booking.delete': return 'sched.booking.restore';
    case 'sched.booking.restore': return 'sched.booking.delete';
    case 'sched.sitetimes.notes': return 'sched.sitetimes.notes';
    case 'sched.crews.create-edit': return after.outcome === 'added' ? 'sched.crews.delete' : 'sched.crews.create-edit';
    case 'sched.crews.delete': return 'sched.crews.restore';
    case 'sched.crews.restore': return 'sched.crews.delete';
    default: return null;
  }
}

async function undoCheck(ctx, row, item) {
  const req = item.request;
  const co = row.company_code;
  const rec = recName(row, item);
  const changed = `${rec} changed since, so Undo is no longer offered. Ask for the change you want instead.`;
  const op = opOf(item);
  try {
    if (isCrewItem(item)) {
      const cs = await readCrews(ctx.sql, co);
      if (op === 'remove') {
        if (crewById(cs, req.id)) return { reason: `${rec} is there again, so there is nothing to undo.` };
        const t = await tombOf(ctx.sql, co, SE.CREW.kind, CREWS_KEY, req.id);
        if (!t || t.reason !== 'deleted') return { reason: `${rec} is no longer kept to be put back, so Undo is no longer offered.` };
        if (!ownDelete(row, item, t)) return { reason: changed };
        return { ok: true, current: { entry: tombEntry(t), tombPrint: tombPrint(t) } };
      }
      if (!crewById(cs, req.id)) return { reason: `${rec} is not there as the change left it any more, so there is nothing to undo.` };
      if (crewPrint(cs, req.id) !== item.after_print) return { reason: changed };
      return { ok: true, current: null };
    }
    const st = await readAssign(ctx.sql, co);
    if (isTimeOp(req.call.body)) {
      if (timePrint(req.date, req.tkey, timeAt(st, req.date, req.tkey)) !== item.after_print) return { reason: changed };
      return { ok: true, current: null };
    }
    if (op === 'remove') {
      if (byId(st, req.id)) return { reason: `${rec} is on the board again, so there is nothing to undo.` };
      const t = await tombOf(ctx.sql, co, SE.BOOKING.kind, ASSIGN_KEY, req.id);
      if (!t || t.reason !== 'deleted') return { reason: `${rec} is no longer kept to be put back, so Undo is no longer offered.` };
      if (!ownDelete(row, item, t)) return { reason: changed };
      if (req.note && timeAt(st, req.date, req.note.tkey) !== (req.note.value || null)) return { reason: changed };
      const paired = [];
      for (const id of (Array.isArray(t.snapshot && t.snapshot.paired) ? t.snapshot.paired : [])) {
        const pt = await tombOf(ctx.sql, co, SE.BOOKING.kind, ASSIGN_KEY, String(id));
        const pe = tombEntry(pt);
        if (pt && pt.reason === 'deleted' && pe && !byId(st, String(id))) paired.push({ id: String(id), resource: shown(pe.resource) });
      }
      return { ok: true, current: { entry: bare(tombEntry(t)), date: t.snapshot.group || req.date, tombPrint: tombPrint(t), paired } };
    }
    const id = (item.after && item.after.id) || req.id;
    if (!byId(st, id)) return { reason: `${rec} is not on the board as the change left it any more, so there is nothing to undo.` };
    if (bookingPrint(st, id, item.after && item.after.note) !== item.after_print) return { reason: changed };
    return { ok: true, current: st };
  } catch (err) {
    return { reason: 'The Scheduler could not be read just now.', status: 503 };
  }
}

/** The note a booking's Undo sets back (what the card set it from), when the card set one. */
const noteBack = item => {
  const n = item.after && item.after.note;
  if (!n) return null;
  return { tkey: n.tkey, line: item.request.note.line, date: n.date, before: n.value, value: n.before || null,
    call: call(ASSIGN_KEY, Object.assign({ op: n.before ? 'note-set' : 'note-clear', date: n.date, key: n.tkey }, n.before ? { value: n.before } : {}, { expect: n.value })) };
};

async function buildUndo(b, row, item, check) {
  const inv = inverse(row.kind, item);
  const req = item.request;
  let out = null;
  if (inv === 'sched.booking.delete') {
    const id = (item.after && item.after.id) || req.id;
    out = await buildBookingDelete(b, null, { id, note: row.kind === 'sched.booking.create-edit' ? noteBack(item) : null });
  } else if (inv === 'sched.booking.restore') {
    const c = check.current;
    const facts = await require('../../../scheduler/board').readBookingFacts(b.sql, b.co, officeToday());
    if ((facts.unreadable || []).some(w => SE.FACT_READS.includes(w))) return { error: UNCHECKED };
    const st = await readAssign(b.sql, b.co);
    out = buildBookingRestore(b, { id: req.id, date: c.date, entry: c.entry, tombPrint: c.tombPrint, paired: c.paired, note: noteBack(item), facts, st: st.ok ? st : null });
  } else if (inv === 'sched.booking.create-edit') {
    const st = check.current;
    const id = (item.after && item.after.id) || req.id;
    const fields = item.after && item.after.outcome === 'retagged' ? { costCode: txt(item.after.beforeCode) }
      : Object.assign({}, (item.before && item.before.fields) || {});
    out = buildBookingSet(b, st, { id, fields, note: noteBack(item) });
  } else if (inv === 'sched.sitetimes.notes') {
    out = await buildTime(b, null, { job: req.job, date: req.date, what: req.what, line: req.line, value: item.before && item.before.value });
  } else if (inv === 'sched.crews.delete') {
    out = await buildCrewDelete(b, null, { id: req.id });
  } else if (inv === 'sched.crews.restore') {
    out = buildCrewRestore(b, { id: req.id, entry: check.current.entry, tombPrint: check.current.tombPrint });
  } else if (inv === 'sched.crews.create-edit') {
    out = await buildCrew(b, null, { id: req.id, fields: (item.before && item.before.fields) || {} });
  }
  if (!out || out.error || out.refused) return out || { error: 'An undo card could not be made.' };
  // A put-back (Retry undo) is the card's own request: its own rid.
  if (Array.isArray(out.items) && out.items.length === 1 && b.ctx.actionId === row.id) out.items[0].request.rid = `mathis.${row.id}.back.${item.seq}`;
  return out;
}

// ── The registry entries ────────────────────────────────────────────────────

const BOOK_SEES = { rows: ['date', 'resource', 'job', 'cost_code', 'half_day', 'operator', 'machines', 'note', 'value'], sections: ['afterwards'] };
const CREW_SEES = { rows: ['crew', 'members'], sections: ['afterwards'] };
const BOOK_FIELDS = C.cardFields({ level2: BOOK_SEES, level3: BOOK_SEES, admin: BOOK_SEES, platform: BOOK_SEES });
const CREW_FIELDS = C.cardFields({ level3: CREW_SEES, admin: CREW_SEES, platform: CREW_SEES });

const bookingLabel = item => {
  const req = (item && item.request) || {};
  return req.resource && req.date ? recordName(req.resource, req.date) : txt(item && item.record_id);
};

function spec(key, o) {
  const crew = key.startsWith('sched.crews.');
  const pol = crew ? crewPolicy : bookingPolicy;
  return {
    key, family: 'scheduler-booking', records: crew ? 'crew' : 'sched-booking', verb: o.verb, danger: Boolean(o.danger), tool: o.tool || null,
    policy: pol,
    cardTier: authz => (pol(authz, DIVISION).ok ? policy.rowTier(authz, DIVISION) : 'none'),
    cardFields: crew ? CREW_FIELDS : BOOK_FIELDS,
    confirmText: o.danger ? (rec => {
      const r = rec || {};
      const name = shown(crew ? (r.name !== undefined ? r.name : r.display) : (r.resource !== undefined ? r.resource : r.entry && r.entry.resource));
      return name ? C.typeable(name) : crew ? 'CREW' : `BOOKING ${txt(r.date)}`;
    }) : null,
    preflight, run, landed, goneMessage,
    touched: (row, item, after) => {
      const req = item.request || {};
      const a = after || item.after || {};
      const ids = crew ? [txt(req.id)] : isTimeOp(req.call && req.call.body) ? [`${req.date}/${req.tkey}`]
        : [txt(a.id || req.id)].concat(Array.isArray(a.paired) ? a.paired : []);
      return { kind: crew ? 'crew' : 'sched-booking', divisions: [DIVISION], ids: ids.filter(Boolean) };
    },
    inverse: item => inverse(key, item),
    noUndoNote: () => 'No Undo for this change.',
    noUndoAtLevel: () => (crew ? 'Undo is not available at your level. A Scheduler level 3 or admin can change it in the crews window.'
      : 'Undo is not available at your level. A Scheduler level 2 or up can change it on the board.'),
    undoCheck, buildUndo,
    readerSees: (row, authz) => pol(authz, row.division).ok,
  };
}

const KINDS = {
  'sched.booking.create-edit': Object.assign(spec('sched.booking.create-edit', { verb: 'edit', tool: 'propose_sched_booking' }), {
    multi: { max: MAX, noun: 'bookings', one: 'booking', list: 'resources', identity: ['date', 'resource', 'job'] },
    label: bookingLabel,
  }),
  'sched.booking.delete': spec('sched.booking.delete', { verb: 'delete', danger: true, tool: 'propose_sched_booking_delete' }),
  'sched.booking.restore': spec('sched.booking.restore', { verb: 'restore' }),
  'sched.sitetimes.notes': spec('sched.sitetimes.notes', { verb: 'edit', tool: 'propose_sched_time' }),
  'sched.crews.create-edit': spec('sched.crews.create-edit', { verb: 'edit', tool: 'propose_sched_crew' }),
  'sched.crews.delete': spec('sched.crews.delete', { verb: 'delete', danger: true, tool: 'propose_sched_crew_delete' }),
  'sched.crews.restore': spec('sched.crews.restore', { verb: 'restore' }),
};

const BUILDERS = {
  propose_sched_booking: buildBooking,
  propose_sched_booking_delete: buildBookingDelete,
  propose_sched_time: buildTime,
  propose_sched_crew: buildCrew,
  propose_sched_crew_delete: buildCrewDelete,
};

module.exports = { DIVISION, TOOLS, KINDS, BUILDERS, bookingPolicy, crewPolicy,
  _test: { ridOf, noteRidOf, timeValue, inverse, resourcePool, cellPrint, bookingPrint, siteKey, shopKey, noteKey, failOf } };
