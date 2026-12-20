'use strict';
/**
 * Timesheet entries (PR 3, G4): a login's own entries, each written by the
 * Timesheet's own handler (api/timesheet-entries.js), in-process as the
 * confirming login:
 *
 *   timesheet.create            POST   /api/timesheet-entries        a draft of one's own
 *   timesheet.edit-own-draft    PUT    ?id=  the whole entry, with expectUpdatedAt
 *   timesheet.submit            POST   ?action=submit&id=
 *   timesheet.delete-own-draft  DELETE ?id=   (red: the day and the job typed)
 *
 * Who: a login with the Timesheet (the handler's canSubmit), on its own
 * entries while they are drafts, as timesheet.html offers them. Filed under
 * the division 'timesheet'. A card carries the day as the form shows it: an
 * entry carries no pay rate and no dollar figure, and neither does a card.
 *
 * Payroll's paths on the same entries (an approver's edit, the lunch break
 * moved across a day, the rate refresh, a coder's pre-code and send) are in
 * ./payroll.js, on the helpers here.
 */

const auth = require('../../auth');
const { leaveHoursOf } = require('../../payroll-metrics');
const R = require('../resolve');
const { invoke } = require('../invoke');
const C = require('./common');

const { txt } = C;
const rowsOf = r => (Array.isArray(r) ? r : (r && r.rows) || []);
const HANDLER = 'timesheet-entries';
const OWN = 'timesheet';
const PAYROLL = 'payroll';
// The handler's VALID_DIVISIONS, and the names timesheet.html gives them.
const DIVISIONS = ['turf', 'dust', 'paving', 'kiewit', 'mansio', 'trucking', 'quarry', 'safety'];
const DIVISION_NAME = { turf: 'Turf', dust: 'Dust Control', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio',
  trucking: 'Trucking', quarry: 'Quarry', safety: 'Safety Center' };
const OFF_TYPES = { vacation: 'Vacation', sick: 'Sick', jury_duty: 'Jury duty', bereavement: 'Bereavement', holiday: 'Holiday' };
const OFF_WORDS = { vacation: /\bvacation\b|\bpto\b/i, sick: /\bsick\b/i, jury_duty: /\bjury\b/i, bereavement: /\bbereavement\b|\bfuneral\b/i, holiday: /\bholiday\b/i };
const AUTO_INJECT = ['turf', 'paving', 'kiewit', 'mansio'];
const NO_HAUL = ['safety'];
const EES_JOBS = ['ees:preloading', 'ees:washing'];
const HAUL_TEXT = { '': 'Not a haul', no: 'Not a haul', on_site: 'A haul on site', off_site: 'A haul to & from' };
const LIST_DAYS = 14;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const NUM = description => ({ type: 'number', description });
const DATE = S(40, 'The day as the user gave it: "today", "yesterday", a weekday ("Tuesday", the most recent one), or a date ("12/16"). Leave out when they gave none.');
const JOB = S(200, 'The job as the user named it (its name or number). Leave out when they named none.');
const ENTRY = S(200, 'A choice\'s text from an earlier question about which entry.');
const DIVISION = S(40, 'The division as the user named it ("Turf", "Paving", "Dust Control", "Kiewit Mansio", "Safety Center"...). Leave out unless they named one.');
const SUPERVISOR = S(120, 'The supervisor, by name as typed, or a choice\'s text from an earlier question.');
const OFF_TYPE = { type: 'string', enum: Object.keys(OFF_TYPES), description: 'The kind of time off, only as the user said it.' };

/** The fields an entry's change may set (an own draft's, or payroll's on a filed day). */
const SET_PROPS = {
  date: S(40, 'A new day for the entry, as typed.'),
  job: S(200, 'A new job, as the user named it.'),
  division: DIVISION,
  start: S(20, 'A new start time as typed ("7", "7am", "6:30").'),
  end: S(20, 'A new end time as typed ("3:30pm", "15:30").'),
  lunch: { type: 'boolean', description: 'true: a 30-minute lunch break that day; false: none. Only when the user said so.' },
  travel_to_site_hours: NUM('Hours driving to the site, as typed (0 to 24).'),
  travel_to_shop_hours: NUM('Hours driving back to the shop, as typed (0 to 24).'),
  operated_equipment: { type: 'boolean', description: 'Whether they operated equipment or drove a pickup that day. Only when the user said so.' },
  supervisor: SUPERVISOR,
  notes: S(2000, 'New notes, the user\'s own words.'),
  time_off_type: OFF_TYPE,
  time_off_hours: NUM('Hours off (8 a full day, 4 a half day), as the user said.'),
};
const CLEAR = { type: 'array', maxItems: 3, items: { type: 'string', enum: ['notes', 'travel_to_site_hours', 'travel_to_shop_hours'] },
  description: 'Fields the user asked to blank out.' };

const TOOLS = [
  {
    name: 'propose_timesheet_entry',
    kind: 'timesheet.create',
    family: 'timesheet',
    verb: 'create',
    danger: false,
    ledger: 'only:owner',
    home: OWN,
    description: 'Prepare a new entry on the user\'s OWN Timesheet (a draft: a day worked on a job, or time off) for them to confirm. Only for the user\'s own time, never someone else\'s. Asks for what the Timesheet form needs and the user did not say (the times, lunch, equipment, supervisor). The draft goes to payroll only when they submit it.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['work', 'time_off'], description: '"work" for a day on a job, "time_off" for vacation, sick, jury duty, bereavement or a holiday.' },
        date: DATE,
        division: DIVISION,
        job: JOB,
        start: S(20, 'The start time as typed ("7", "7am", "6:30").'),
        end: S(20, 'The end time as typed ("3:30pm", "15:30").'),
        hours: NUM('The hours worked as typed, when they gave a start and hours but no end.'),
        lunch: { type: 'boolean', description: 'true: a 30-minute lunch break; false: none. Only when the user said so.' },
        operated_equipment: { type: 'boolean', description: 'Whether they operated equipment or drove a pickup. Only when the user said so.' },
        equipment: { type: 'array', maxItems: 10, description: 'The machines they ran and the hours on each, as typed.',
          items: { type: 'object', additionalProperties: false, properties: { name: S(120, 'A machine or truck, as typed.'), hours: NUM('Hours on it, as typed.') }, required: ['name'] } },
        haul: { type: 'string', enum: ['no', 'on_site', 'off_site'], description: 'For a driver: not a haul, a haul on site, or a haul to and from the site. Only as the user said.' },
        truck_unit: S(100, 'The truck\'s unit number, as typed.'),
        truck_description: S(500, 'What the truck hauled, as typed (Trucking and Dust Control customer jobs).'),
        travel_to_site_hours: NUM('Hours driving to the site, as typed.'),
        travel_to_shop_hours: NUM('Hours driving back to the shop, as typed.'),
        supervisor: SUPERVISOR,
        notes: S(2000, 'Notes, the user\'s own words.'),
        time_off_type: OFF_TYPE,
        time_off_hours: NUM('Hours off (8 a full day, 4 a half day), as the user said.'),
      },
      required: ['kind'],
    }),
  },
  {
    name: 'propose_timesheet_entry_change',
    kind: 'timesheet.edit-own-draft',
    family: 'timesheet',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    home: OWN,
    description: 'Prepare a change to one of the user\'s OWN Timesheet drafts (not yet submitted): its times, job, lunch, drive, supervisor, notes or time off, for them to confirm. A submitted day is payroll\'s.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { date: DATE, job: JOB, entry: ENTRY,
        set: { type: 'object', additionalProperties: false, properties: SET_PROPS, description: 'Only the fields the user asked to change.' }, clear: CLEAR },
    }),
  },
  {
    name: 'propose_timesheet_submit',
    kind: 'timesheet.submit',
    family: 'timesheet',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    home: OWN,
    description: 'Prepare submitting one of the user\'s OWN Timesheet drafts to payroll for approval, for them to confirm. One entry per card.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { date: DATE, job: JOB, entry: ENTRY } }),
  },
  {
    name: 'propose_timesheet_entry_delete',
    kind: 'timesheet.delete-own-draft',
    family: 'timesheet',
    verb: 'delete',
    danger: true,
    ledger: 'only:owner',
    home: OWN,
    description: 'Prepare deleting one of the user\'s OWN Timesheet drafts. The user must type the entry\'s day and job (as the card shows them) to confirm. Only a draft.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { date: DATE, job: JOB, entry: ENTRY } }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

const no = reason => ({ ok: false, tier: 'none', reason });

/** A login's own entries: the Timesheet (the handler's canSubmit, and timesheet.html). */
function ownPolicy(authz, division) {
  if (!authz) return no('Your access could not be verified.');
  if (division !== OWN) return no('Your own entries are kept on the Timesheet.');
  if (!auth.hasDivisionAccess(authz, 'timesheet')) return no('You do not have access to the Timesheet.');
  return { ok: true, tier: authz.isPlatformAdmin ? 'platform' : 'self' };
}

/** Payroll's two grants (auth.payrollAccess): an approver, a coder, or neither. */
function payrollTier(authz) {
  if (!authz) return 'none';
  const pa = auth.payrollAccess(authz);
  if (!pa.canCode) return 'none';
  if (authz.isPlatformAdmin) return 'platform';
  return pa.canApprove ? 'approver' : 'coder';
}

/** The card tier: the reader's on their own Timesheet, or their payroll grant. */
function tierOf(authz, division) {
  if (division === OWN) { const p = ownPolicy(authz, division); return p.ok ? p.tier : 'none'; }
  if (division === PAYROLL) return payrollTier(authz);
  return 'none';
}

/**
 * Who may read a card in the change log beside its owner: a payroll approver
 * (payroll.html shows them every filed day), never another field login.
 */
function readerSees(row, authz) {
  if (!row || !authz) return false;
  if (authz.isPlatformAdmin || Number(row.user_id) === Number(authz.userId)) return true;
  return auth.payrollAccess(authz).canApprove;
}

// ── Reading ─────────────────────────────────────────────────────────────────

const clean = v => txt(v).trim();
const lower = v => clean(v).toLowerCase();
function isoAt(v) {
  if (!v) return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
function dateOnly(v) {
  if (!v) return '';
  if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  return txt(v).slice(0, 10);
}
const numOrNull = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const boolOrNull = v => (v === true ? true : v === false ? false : null);
const hhmm = v => { const s = clean(v); return /^\d{2}:\d{2}/.test(s) ? s.slice(0, 5) : s; };

/** An entry as the handler answers it (dbToEntry), or a raw row, in one shape. */
function entryOf(e) {
  const equip = Array.isArray(e.equipment_used) ? e.equipment_used.filter(x => x && clean(x.name))
    .map(x => ({ name: clean(x.name), hours: numOrNull(x.hours) })) : [];
  return {
    id: txt(e.id), user_id: Number(e.user_id), username: clean(e.username),
    entry_type: e.entry_type === 'time_off' ? 'time_off' : 'daily', work_date: dateOnly(e.work_date), status: clean(e.status),
    division: clean(e.division), job_id: clean(e.job_id), job_label: clean(e.job_label),
    start_time: hhmm(e.start_time), end_time: hhmm(e.end_time), computed_hours: numOrNull(e.computed_hours),
    travel_to_site_hours: numOrNull(e.travel_to_site_hours), travel_to_shop_hours: numOrNull(e.travel_to_shop_hours),
    travel_hours: numOrNull(e.travel_hours), lunch_break: boolOrNull(e.lunch_break), operated_equipment: boolOrNull(e.operated_equipment),
    equipment_used: equip, haul_type: clean(e.haul_type), truck_unit: clean(e.truck_unit), truck_description: clean(e.truck_description),
    ees_unit: clean(e.ees_unit), ees_customer: clean(e.ees_customer), ees_location: clean(e.ees_location), ees_name: clean(e.ees_name),
    ees_job_number: clean(e.ees_job_number), ees_billing: clean(e.ees_billing),
    supervisor_id: e.supervisor_id == null || e.supervisor_id === '' ? null : Number(e.supervisor_id), supervisor_name: clean(e.supervisor_name),
    notes: txt(e.notes), time_off_type: clean(e.time_off_type), time_off_hours: numOrNull(e.time_off_hours),
    split_group_id: clean(e.split_group_id), split_index: numOrNull(e.split_index), split_count: numOrNull(e.split_count),
    proposed_split: Array.isArray(e.proposed_split) ? e.proposed_split : null, proposed_travel_hours: numOrNull(e.proposed_travel_hours),
    coded_for_hours: numOrNull(e.coded_for_hours), coded_by_name: clean(e.coded_by_name),
    sent_at: isoAt(e.sent_at), sent_by_name: clean(e.sent_by_name), names_me: e.names_me === true,
    created_at: isoAt(e.created_at), updated_at: isoAt(e.updated_at),
  };
}

/** An entry's fingerprint: which entry, in which state, last written when (updated_at, to the millisecond). */
const entryPrint = e => C.printOf(e ? { id: e.id, status: e.status, at: e.updated_at } : null);
/** …and for the coding kinds, the proposal and its send too. */
const codedPrint = e => C.printOf(e ? { id: e.id, status: e.status, at: e.updated_at, split: e.proposed_split || null, sent: e.sent_at || null } : null);

/** The entries the Timesheet's own list answers this login (GET, as the page asks). */
async function listEntries(ctx, query) {
  const r = await invoke(HANDLER, { method: 'GET', query, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.entries)) {
    return { error: C.answerWords(r.body, 'The timesheet entries could not be read.'), status: r.status };
  }
  return { list: r.body.entries.map(entryOf) };
}
const listOwn = (ctx, from, to) => listEntries(ctx, { from, to });

/** One entry as stored now (the confirm's re-read): null when it is gone. */
async function readRow(sql, co, id) {
  const n = Number(id);
  if (!Number.isFinite(n)) return null;
  const r = rowsOf(await sql`SELECT * FROM timesheet_entries WHERE company_code = ${co} AND id = ${n}`)[0];
  return r ? { entry: entryOf(r), raw: r } : null;
}

/** Cost-tracking rows the entry has posted, or split destinations it names (the handler's own count). */
async function injectedOf(sql, co, raw) {
  const dests = raw && raw.split_destinations;
  const named = Array.isArray(dests) ? dests.length : (dests && typeof dests === 'object' ? Object.keys(dests).length : 0);
  if (named) return named;
  return require('../../../timesheet-entries').injectedRowCount(sql, co, raw);
}

async function jobsOf(ctx, division) {
  const r = await invoke('timesheet-jobs', { method: 'GET', query: { division }, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.jobs)) return { error: C.answerWords(r.body, 'The job list could not be read.'), status: r.status };
  return { list: r.body.jobs.filter(j => j && clean(j.id) && clean(j.label)).map(j => ({ id: clean(j.id), label: clean(j.label), division })) };
}

async function supervisorsOf(ctx) {
  const r = await invoke('timesheet-supervisors', { method: 'GET', query: {}, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.supervisors)) return { error: C.answerWords(r.body, 'The supervisors could not be read.'), status: r.status };
  return { list: r.body.supervisors.filter(s => s && clean(s.name)).map(s => ({ id: Number(s.id), name: clean(s.name) })), isDriver: r.body.is_driver === true };
}

// ── Words: days, clocks, jobs ───────────────────────────────────────────────

const said = (b, re) => b.typed.some(t => re.test(String(t)));
const cap = s => (s ? s[0].toUpperCase() + s.slice(1) : s);
const jobName = label => clean(label).split(' \u00b7 ')[0];
const jobNumber = label => clean(clean(label).split(' \u00b7 ')[1]);
function dayText(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(txt(iso));
  if (!m) return txt(iso);
  const dow = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
  return `${DAY_SHORT[dow]} ${Number(m[2])}/${Number(m[3])}/${m[1]}`;
}
function clockText(t) {
  const m = /^(\d{2}):(\d{2})$/.exec(txt(t));
  if (!m) return txt(t) || 'None';
  const h = Number(m[1]);
  return `${h % 12 === 0 ? 12 : h % 12}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
}
const hoursText = h => (h == null ? 'None' : `${R.qtyText(h)} ${Number(h) === 1 ? 'hour' : 'hours'}`);
const offText = e => OFF_TYPES[e.time_off_type] || 'Time off';
const offHoursText = h => (h == null ? 'A full day' : hoursText(h));

/** An entry as a choice or a card's record: "12/16 Oak Street 07:00-15:30". */
function entryLabel(e) {
  const day = R.shortDate(e.work_date);
  if (e.entry_type === 'time_off') return `${day} ${offText(e)}`;
  return `${day} ${jobName(e.job_label) || 'a job'} ${e.start_time}-${e.end_time}`;
}

/** The text a delete card asks to be typed: the day and the job as shown ("12/16 Oak Street"); an entry has no number. */
function deleteTyped(e) {
  if (!e) return '';
  const day = R.shortDate(e.work_date);
  return C.typeable(e.entry_type === 'time_off' ? `${day} ${offText(e)}` : `${day} ${jobName(e.job_label) || 'entry'}`);
}

/**
 * The day the user named: a date ("12/16", "Dec 16"), today or yesterday, or
 * a weekday (the most recent one, today included). It must be in what they typed.
 */
function dayOf(b, raw) {
  const s = lower(raw);
  if (!s) return { none: true };
  const iso = R.dateValue(s, b.today);
  if (iso) {
    if (!R.anchoredDate(iso, b.typed, b.today)) return { error: `Use the user's own day: ${clean(raw).slice(0, 40)} is not in what they typed.` };
    return { iso };
  }
  const w = WEEKDAYS.findIndex(d => new RegExp(`\\b${d}\\b`).test(s));
  if (w < 0 || !/^\d{4}-\d{2}-\d{2}$/.test(txt(b.today))) return { error: `"${clean(raw).slice(0, 40)}" is not a day the Timesheet can file. Give a date like 12/16.` };
  if (!said(b, new RegExp(`\\b${WEEKDAYS[w]}\\b`, 'i'))) return { error: `Use the user's own day: ${WEEKDAYS[w]} is not in what they typed.` };
  const [y, m, d] = b.today.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return { iso: R.shiftIso(b.today, -((dow - w + 7) % 7)) };
}

/** A clock as typed: "7", "7am", "6:30", "15:30", "3:30 pm", "noon". */
function clockOf(raw) {
  const s = lower(raw).replace(/\s+/g, '').replace(/\./g, '');
  if (!s) return null;
  if (s === 'noon') return { h: 12, m: 0, mer: 'pm', n: 12 };
  const m = /^(\d{1,2})(?::?(\d{2}))?(a|am|p|pm)?$/.exec(s);
  if (!m) return null;
  let h = Number(m[1]);
  const mi = m[2] ? Number(m[2]) : 0;
  const mer = m[3] ? (m[3][0] === 'a' ? 'am' : 'pm') : null;
  if (mi > 59 || h > 23 || (mer && (h < 1 || h > 12))) return null;
  if (mer === 'pm' && h < 12) h += 12;
  if (mer === 'am' && h === 12) h = 0;
  return { h, m: mi, mer, n: Number(m[1]) };
}
const clockHHMM = c => `${String(c.h).padStart(2, '0')}:${String(c.m).padStart(2, '0')}`;
const minutesOf = t => { const m = /^(\d{2}):(\d{2})$/.exec(txt(t)); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
/** The handler's computeHours: an end before the start runs past midnight. */
function spanHours(start, end) {
  const s = minutesOf(start), e = minutesOf(end);
  if (s == null || e == null) return null;
  let mins = e - s;
  if (mins < 0) mins += 24 * 60;
  return Math.round((Math.min(mins, 24 * 60) / 60) * 100) / 100;
}

/** A start or end clock the user typed, as "HH:MM"; an end without am/pm before the start reads as the afternoon. */
function timeOf(b, raw, what, startHHMM) {
  const c = clockOf(raw);
  if (!c) return { error: `"${clean(raw).slice(0, 20)}" is not a time. Give the ${what} like 7am or 3:30pm.` };
  if (!R.anchoredNumber(c.n, b.typed)) return { error: `Use the user's own ${what}: ${clean(raw).slice(0, 20)} is not in what they typed.` };
  if (!c.mer && startHHMM && c.h < 12) {
    const st = minutesOf(startHHMM);
    if (st != null && c.h * 60 + c.m <= st && (c.h + 12) * 60 + c.m > st) c.h += 12;
  }
  return { value: clockHHMM(c) };
}

/** An hours figure the user typed (0 to 24), or null when not given. */
function hoursOf(b, raw, what) {
  if (raw == null || raw === '') return { value: null };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 24) return { error: `${cap(what)} must be from 0 to 24 hours.` };
  if (!R.anchoredNumber(n, b.typed)) return { error: `Use the user's own number: ${String(raw).slice(0, 10)} for ${what} is not in what they typed.` };
  return { value: Math.round(n * 100) / 100 };
}

function divisionOf(text) {
  const t = R.norm(text);
  if (!t) return null;
  if (/\bmansio\b/.test(t)) return 'mansio';
  if (/\b(?:kiewit|pinetree)\b/.test(t)) return 'kiewit';
  if (/\bdust\b/.test(t)) return 'dust';
  if (/\bsafety\b/.test(t)) return 'safety';
  return DIVISIONS.find(d => t === d || t.split(' ').includes(d)) || null;
}

function needsOut(P, kind, division, field, question, choices) {
  return Object.assign(P.needs(field, question, (choices || []).slice(0, R.MAX_CHOICES).map(c => (typeof c === 'string' ? { label: c, value: c } : c))),
    { kind, division });
}

/** The job the user named, on the division they named or on any the Timesheet lists. */
async function pickJob(b, { job, division }, kind, cardDivision, preferDivision) {
  const P = C.preview();
  let divs = DIVISIONS;
  if (clean(division)) {
    const d = divisionOf(division);
    if (!d) return { out: { error: `"${clean(division).slice(0, 40)}" is not a division the Timesheet lists.` } };
    if (!b.inTyped(division)) return { out: { error: `Use the user's own division: ${clean(division).slice(0, 40)} is not in what they typed.` } };
    divs = [d];
  } else if (preferDivision) divs = [preferDivision].concat(DIVISIONS.filter(d => d !== preferDivision));
  const lists = await Promise.all(divs.map(d => jobsOf(b.ctx, d)));
  const all = lists.flatMap(l => l.list || []);
  if (!all.length) return { out: { error: (lists.find(l => l.error) || {}).error || 'No job is on the Timesheet\'s lists.' } };
  const labels = C.uniqueLabels(all, j => `${j.label} (${DIVISION_NAME[j.division]})`, j => `${j.division}:${j.id}`);
  const label = j => labels.get(`${j.division}:${j.id}`);
  if (!clean(job)) {
    const pool = preferDivision ? all.filter(j => j.division === preferDivision) : all;
    return { out: needsOut(P, kind, cardDivision, 'job', 'Which job?', (pool.length ? pool : all).map(label)) };
  }
  const pick = C.pickNamed(b, all, job, { names: j => [j.label, jobName(j.label), jobNumber(j.label)].filter(Boolean), label, what: 'job', where: 'on the Timesheet\'s job lists' });
  if (!pick.hit) return { out: needsOut(P, kind, cardDivision, 'job', pick.question, pick.choices.map(label)) };
  return { job: pick.hit };
}

async function pickSupervisor(b, list, text, kind, cardDivision, recent) {
  const P = C.preview();
  if (!list.length) return { out: { error: 'No supervisor is set up for the Timesheet yet (Manage System, Roles).' } };
  if (!clean(text)) {
    const first = list.filter(s => recent && lower(s.name) === lower(recent));
    return { out: needsOut(P, kind, cardDivision, 'supervisor', 'Who was your supervisor?', first.concat(list.filter(s => !first.includes(s))).map(s => s.name)) };
  }
  const pick = C.pickNamed(b, list, text, { names: s => [s.name, s.name.split(/[._\s]/)[0]], label: s => s.name, what: 'supervisor', where: 'on the Timesheet' });
  if (!pick.hit) return { out: needsOut(P, kind, cardDivision, 'supervisor', pick.question, pick.choices.map(s => s.name)) };
  return { supervisor: pick.hit };
}

// ── The entry as the form sends it ──────────────────────────────────────────

/**
 * The whole entry as the Timesheet's form sends it on a Save (PUT): every
 * field the form owns, and none of those the PUT keeps when they are absent
 * (equipment_used, haul_type, the truck, the EES fields, the split tag).
 */
function bodyOf(e) {
  const hrs = v => (v == null ? '' : v);
  const sup = { supervisor_id: e.supervisor_id == null ? '' : String(e.supervisor_id), supervisor_name: e.supervisor_name, notes: txt(e.notes) };
  if (e.entry_type === 'time_off') {
    return Object.assign({ entry_type: 'time_off', work_date: e.work_date, time_off_type: e.time_off_type, time_off_hours: hrs(e.time_off_hours) }, sup);
  }
  return Object.assign({
    entry_type: 'daily', work_date: e.work_date, division: e.division, job_id: e.job_id, job_label: e.job_label,
    start_time: e.start_time, end_time: e.end_time, travel_to_site_hours: hrs(e.travel_to_site_hours), travel_to_shop_hours: hrs(e.travel_to_shop_hours),
    lunch_break: e.lunch_break, operated_equipment: e.operated_equipment,
  }, sup);
}

/** …and on a create, everything the entry held (an Undo saves a deleted draft again as it was). */
function fullBodyOf(e) {
  const b = bodyOf(e);
  if (e.entry_type === 'time_off') return b;
  return Object.assign(b, {
    equipment_used: e.operated_equipment === true ? (e.equipment_used || []) : [], haul_type: e.haul_type || '',
    truck_unit: e.truck_unit || '', truck_description: e.truck_description || '',
    ees_unit: e.ees_unit || '', ees_customer: e.ees_customer || '', ees_location: e.ees_location || '', ees_name: e.ees_name || '',
    ees_job_number: e.ees_job_number || '', ees_billing: e.ees_billing || '',
  });
}

/** The fields a card shows and compares, from an entry or the handler's normalized body. */
const FIELDS = ['entry_type', 'work_date', 'division', 'job_id', 'job_label', 'start_time', 'end_time', 'computed_hours', 'travel_to_site_hours',
  'travel_to_shop_hours', 'lunch_break', 'operated_equipment', 'supervisor_id', 'supervisor_name', 'notes', 'time_off_type', 'time_off_hours'];
function viewOf(x) {
  const out = {};
  for (const f of FIELDS) {
    const v = x[f];
    if (['computed_hours', 'travel_to_site_hours', 'travel_to_shop_hours', 'time_off_hours', 'supervisor_id'].includes(f)) out[f] = numOrNull(v);
    else if (['lunch_break', 'operated_equipment'].includes(f)) out[f] = boolOrNull(v);
    else if (f === 'start_time' || f === 'end_time') out[f] = hhmm(v);
    else if (f === 'work_date') out[f] = dateOnly(v);
    else out[f] = txt(v == null ? '' : v).trim();
  }
  if (out.entry_type !== 'time_off') out.entry_type = 'daily';
  return out;
}
/** The handler's own reading of a body (normalizeEntryBody), as a card's view. */
function normalized(body, existing) {
  const norm = require('../../../timesheet-entries')._test.normalizeEntryBody(body, existing || null);
  if (norm.error) return { error: `${cap(norm.error)}. Nothing was prepared.` };
  return { view: viewOf(norm.data), data: norm.data };
}
const sameField = (f, a, b) => (f === 'supervisor_name' ? lower(a) === lower(b) : JSON.stringify(a == null ? null : a) === JSON.stringify(b == null ? null : b));
const changedFields = (before, after) => FIELDS.filter(f => !sameField(f, before[f], after[f]));
// What a landed write is told by (the job's label can be renamed on the way in).
const LANDED_FIELDS = FIELDS.filter(f => f !== 'job_label' && f !== 'supervisor_name');
const sameView = (a, b) => LANDED_FIELDS.every(f => sameField(f, a[f], b[f]));
/** What a card's summary calls a changed field: the words its rows use, never a column's name. */
const FIELD_SAID = { work_date: 'date', division: 'division', job_id: 'job', job_label: 'job', start_time: 'start time', end_time: 'end time',
  computed_hours: 'hours worked', travel_to_site_hours: 'drive to the site', travel_to_shop_hours: 'drive back to the shop', lunch_break: 'lunch break',
  operated_equipment: 'equipment', supervisor_id: 'supervisor', supervisor_name: 'supervisor', notes: 'notes', time_off_type: 'time off',
  time_off_hours: 'hours off' };
const changedSaid = fields => [...new Set(fields.map(f => FIELD_SAID[f]).filter(Boolean))].join(', ');

/** A card's rows for an entry: every field, with the value before where it changed. */
function entryRows(P, v, opts) {
  const o = opts || {};
  const before = o.before || null;
  const changed = new Set(before ? changedFields(before, v) : []);
  const row = (key, label, field, fmt, always) => {
    const f = Array.isArray(field) ? field : [field];
    const moved = f.some(x => changed.has(x));
    if (before && o.onlyChanged && !moved && !always) return null;
    return P.row(key, label, fmt(v), moved ? { before: fmt(before) } : {});
  };
  const off = v.entry_type === 'time_off';
  const rows = [
    o.employee ? P.row('employee', 'Employee', o.employee) : null,
    row('date', 'Date', 'work_date', x => dayText(x.work_date), true),
    off ? null : row('division', 'Division', 'division', x => DIVISION_NAME[x.division] || x.division || 'None'),
    off ? null : row('job', 'Job', ['job_id', 'job_label'], x => x.job_label || 'None', true),
    off ? row('off_type', 'Time off', 'time_off_type', x => OFF_TYPES[x.time_off_type] || 'Time off', true) : null,
    off ? row('off_hours', 'Hours off', 'time_off_hours', x => offHoursText(x.time_off_hours)) : null,
    off ? null : row('start', 'Start', 'start_time', x => clockText(x.start_time)),
    off ? null : row('end', 'End', 'end_time', x => clockText(x.end_time)),
    off ? null : row('lunch', 'Lunch break', 'lunch_break', x => (x.lunch_break === true ? 'Yes (30 minutes)' : x.lunch_break === false ? 'No' : 'Not answered')),
    off ? null : row('hours', 'Hours worked', 'computed_hours', x => hoursText(x.computed_hours)),
    off ? null : row('travel_site', 'Drive to the site', 'travel_to_site_hours', x => hoursText(x.travel_to_site_hours)),
    off ? null : row('travel_shop', 'Drive back to the shop', 'travel_to_shop_hours', x => hoursText(x.travel_to_shop_hours)),
    off ? null : row('equipment', 'Operated equipment', 'operated_equipment', x => (x.operated_equipment === true
      ? ['Yes'].concat((o.equipment || []).map(m => `${m.name}${m.hours != null ? ` ${hoursText(m.hours)}` : ''}`)).join(' \u00b7 ')
      : x.operated_equipment === false ? 'No' : 'Not answered')),
    off || o.haul == null ? null : P.row('haul', 'Haul', HAUL_TEXT[o.haul] || 'Not a haul'),
    off || !o.truck ? null : P.row('truck', 'Truck', o.truck),
    row('supervisor', 'Supervisor', ['supervisor_id', 'supervisor_name'], x => x.supervisor_name || 'None'),
    row('notes', 'Notes', 'notes', x => x.notes || 'None'),
    o.status ? P.row('status', 'Status', o.status.after, o.status.before ? { before: o.status.before } : {}) : null,
  ];
  return rows.filter(Boolean);
}

/** Own entries with the same day and job and the same clock (or the same time off): a second copy of the day. */
function nearOf(list, body) {
  return list.filter(e => e.work_date === body.work_date && (body.entry_type === 'time_off'
    ? e.entry_type === 'time_off' && e.time_off_type === body.time_off_type
    : e.entry_type === 'daily' && e.job_id === clean(body.job_id) && e.start_time === hhmm(body.start_time) && e.end_time === hhmm(body.end_time)));
}

/** One of `list` the user named by its day and job, or a choice sent back; else a question. */
function pickEntry(b, list, input, { kind, division, what, label }) {
  const P = C.preview();
  const lab = label || entryLabel;
  const choice = clean(input && input.entry);
  if (choice) {
    const hit = list.filter(e => R.norm(lab(e)) === R.norm(choice));
    if (hit.length === 1 && b.typed.some(t => R.norm(t) === R.norm(lab(hit[0])))) return { entry: hit[0] };
  }
  let pool = list;
  const job = clean(input && input.job);
  if (job) {
    if (!b.inTyped(job)) return { out: { error: `Use the user's own words for the job: ${job.slice(0, 60)} is not in what they typed.` } };
    const words = R.tokens(job);
    pool = pool.filter(e => {
      const have = new Set(R.tokens(`${e.job_label} ${e.entry_type === 'time_off' ? `${offText(e)} time off` : ''}`));
      return words.every(w => have.has(w));
    });
  }
  if (pool.length === 1) return { entry: pool[0] };
  if (!list.length) return { out: { error: `There is no ${what} to choose from. Nothing was prepared.` } };
  return { out: needsOut(P, kind, division, 'entry', pool.length ? `Which ${what}?` : `No ${what} matches "${job.slice(0, 60)}". Which one?`,
    (pool.length ? pool : list).map(lab)) };
}

/** The entries a reference reaches: the day named, or the last two weeks and the week ahead. */
function rangeOf(b, input) {
  const d = dayOf(b, input && input.date);
  if (d.error) return { error: d.error };
  if (d.iso) return { from: d.iso, to: d.iso, day: d.iso };
  return { from: R.shiftIso(b.today, -LIST_DAYS), to: R.shiftIso(b.today, 7), day: null };
}

// ── Vacation hours (api/vacation.js) ────────────────────────────────────────

const r2 = n => Math.round(Number(n) * 100) / 100;
const yearOf = iso => Number(txt(iso).slice(0, 4)) || null;
/** The hours a vacation request counts against its year once filed (api/vacation.js, leaveHoursOf); 0 for anything else. */
function vacationTake(e) {
  if (!e || e.entry_type !== 'time_off' || e.time_off_type !== 'vacation') return 0;
  return leaveHoursOf({ entry_type: 'time_off', time_off_hours: e.time_off_hours });
}

/**
 * What a change does to a login's vacation for a year, read as the pages
 * read it: one's own (GET /api/vacation?mine=1, the Timesheet's hint), or a
 * payroll approver's view of someone's (?view=payroll, Payroll's flag).
 * `changes`: [{ year, take }], take the hours the change adds to what the
 * year counts (negative gives hours back). A year that is not tracked, or a
 * read that fails, says nothing. Returns the card's rows and warnings.
 */
async function vacationEffect(ctx, { own, userId, who, changes }) {
  const P = C.preview();
  const out = { rows: [], warnings: [] };
  for (const { year, take } of changes || []) {
    if (!year || !take) continue;
    const r = await invoke('vacation', { method: 'GET', query: own ? { mine: '1', years: String(year) } : { year: String(year), view: 'payroll' },
      authorization: ctx.authorization });
    if (r.status !== 200 || !r.body || !r.body.ok) continue;
    const bal = (r.body.balances || {})[own ? year : userId];
    if (!bal || bal.tracked === false || bal.hours == null || bal.left == null) continue;
    const left = r2(bal.left), after = r2(left - take);
    out.rows.push(P.row('vacation', `Vacation left (${year})`, `${R.qtyText(after)} h`, { before: `${R.qtyText(left)} h` }));
    if (take > 0 && after < 0) {
      out.warnings.push(own
        ? `This puts you ${R.qtyText(-after)} h over your vacation for ${year} (${R.qtyText(Math.max(left, 0))} h left, this takes ${R.qtyText(take)} h). You can still send it: the office will see it.`
        : `This puts ${who} ${R.qtyText(-after)} h over their vacation for ${year} (${R.qtyText(Math.max(left, 0))} h left, this takes ${R.qtyText(take)} h).`);
    }
  }
  return out;
}
/** The years a filed entry's change moves vacation hours in: what it counted before, and what it counts after. */
function vacationChanges(before, after) {
  const out = new Map();
  const add = (iso, h) => { const y = yearOf(iso); if (y && h) out.set(y, r2((out.get(y) || 0) + h)); };
  add(before.work_date, -vacationTake(before));
  add(after.work_date, vacationTake(after));
  return [...out].map(([year, take]) => ({ year, take })).filter(x => x.take);
}

// ── Split days ──────────────────────────────────────────────────────────────

const pieceOf = e => `${jobName(e.job_label) || 'a job'} ${e.start_time}-${e.end_time}`;
const bySplit = (a, b) => (a.split_index == null ? 99 : a.split_index) - (b.split_index == null ? 99 : b.split_index) || Number(a.id) - Number(b.id);
/**
 * A list's drafts as the Timesheet's form opens them: a split day's drafts
 * are one day (the form loads the whole group and its Submit sends every
 * job), any other draft is itself. A day of several jobs carries them in
 * `jobs`, and its job_label names every job so a job named finds the day.
 */
function draftDays(drafts) {
  const out = [];
  const seen = new Set();
  for (const e of drafts) {
    if (!e.split_group_id) { out.push(e); continue; }
    if (seen.has(e.split_group_id)) continue;
    seen.add(e.split_group_id);
    const jobs = drafts.filter(x => x.split_group_id === e.split_group_id && x.user_id === e.user_id).sort(bySplit);
    out.push(jobs.length > 1 ? Object.assign({}, jobs[0], { job_label: jobs.map(x => x.job_label).join(' + '), jobs }) : e);
  }
  return out;
}
/** A day as a choice: "12/8 Oak Street 07:00-11:00 + Pine Ridge Lot 11:00-15:30", or the entry's own label. */
const dayLabel = d => (d.jobs ? `${R.shortDate(d.work_date)} ${d.jobs.map(pieceOf).join(' + ')}` : entryLabel(d));

// ── timesheet.create ────────────────────────────────────────────────────────

const LUNCH_RE = /\blunch\b|\bbreak\b/i;
const EQUIP_RE = /\bequipment\b|\bmachines?\b|\boperat\w*|\bpickup\b|\bexcavator\b|\bloader\b|\bskid\b|\broller\b|\bpaver\b|\bdozer\b|\bbackhoe\b|\bmower\b|\btractor\b|\bran\b|\bdrove\b/i;
const HAUL_RE = /\bhaul/i;

/** The body a create sends, from what the user typed; or a question, or a refusal. */
async function createBody(b, input, kind) {
  const P = C.preview();
  const ask = (field, q, choices) => ({ out: needsOut(P, kind, OWN, field, q, choices) });
  const d = dayOf(b, input.date);
  if (d.none) return ask('date', 'For which day?', ['Today', 'Yesterday']);
  if (d.error) return { out: { error: d.error } };
  const sups = await supervisorsOf(b.ctx);
  if (sups.error) return { out: { error: sups.error } };
  const own = await listOwn(b.ctx, R.shiftIso(b.today, -30), R.shiftIso(b.today, 7));
  const recent = own.list && own.list[0] ? own.list[0].supervisor_name : '';
  const notes = clean(input.notes);
  if (notes && !b.inTyped(notes)) return { out: { error: 'Notes must be the user\'s own words. Leave them out or ask.' } };

  if (input.kind === 'time_off') {
    const type = input.time_off_type;
    if (!type || !OFF_TYPES[type] || !said(b, OFF_WORDS[type])) return ask('time_off_type', 'What kind of time off?', Object.values(OFF_TYPES));
    let hours = input.time_off_hours;
    if (hours == null || hours === '') return ask('time_off_hours', 'A full day or a half day?', ['A full day (8 hours)', 'A half day (4 hours)']);
    hours = Number(hours);
    const typedHours = R.anchoredNumber(hours, b.typed) || (hours === 8 && said(b, /\b(?:full|whole|all)\s+day\b/i)) || (hours === 4 && said(b, /\bhalf\b/i));
    if (!Number.isFinite(hours) || hours < 0 || hours > 24) return { out: { error: 'Hours off must be from 0 to 24.' } };
    if (!typedHours) return { out: { error: `Use the user's own hours off: ${hours} is not in what they typed.` } };
    const s = await pickSupervisor(b, sups.list, input.supervisor, kind, OWN, recent);
    if (!s.supervisor) return s;
    return { body: { entry_type: 'time_off', work_date: d.iso, time_off_type: type, time_off_hours: hours,
      supervisor_id: String(s.supervisor.id), supervisor_name: s.supervisor.name, notes } };
  }

  const j = await pickJob(b, { job: input.job, division: input.division }, kind, OWN);
  if (!j.job) return j;
  const job = j.job;
  if (job.division === 'dust' && EES_JOBS.includes(job.id)) {
    return { out: { refused: 'An EES day carries the unit, customer and location the Timesheet form asks for: file it on the Timesheet page.', kind, division: OWN } };
  }
  if (!clean(input.start)) return ask('start', 'What time did you start?', []);
  const st = timeOf(b, input.start, 'start time');
  if (st.error) return { out: { error: st.error } };
  const lunch = typeof input.lunch === 'boolean' && said(b, LUNCH_RE) ? input.lunch : null;
  if (lunch == null) return ask('lunch', 'Did you take a lunch break?', ['Yes, a lunch break', 'No lunch break']);
  let end;
  if (clean(input.end)) {
    const en = timeOf(b, input.end, 'end time', st.value);
    if (en.error) return { out: { error: en.error } };
    end = en.value;
  } else if (input.hours != null && input.hours !== '') {
    const h = hoursOf(b, input.hours, 'the hours worked');
    if (h.error) return { out: { error: h.error } };
    if (!(h.value > 0)) return { out: { error: 'The hours worked must be more than 0.' } };
    const mins = (minutesOf(st.value) + Math.round(h.value * 60) + (lunch ? 30 : 0)) % (24 * 60);
    end = `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
  } else return ask('end', 'What time did you finish?', []);
  const op = typeof input.operated_equipment === 'boolean' && said(b, EQUIP_RE) ? input.operated_equipment : null;
  if (op == null) return ask('operated_equipment', 'Did you operate equipment or drive a pickup truck?', ['Operated equipment', 'No equipment']);
  const equipment = [];
  for (const m of (op && Array.isArray(input.equipment) ? input.equipment : [])) {
    const name = clean(m && m.name);
    if (!name) continue;
    if (!b.inTyped(name)) return { out: { error: `Use the user's own words for the machine: ${name.slice(0, 60)} is not in what they typed.` } };
    const h = hoursOf(b, m.hours, `the hours on ${name}`);
    if (h.error) return { out: { error: h.error } };
    equipment.push({ name, hours: h.value });
  }
  const s = await pickSupervisor(b, sups.list, input.supervisor, kind, OWN, recent);
  if (!s.supervisor) return s;
  // A flagged driver answers the haul question, off the Safety Center (timesheet.html blockAsksHaul).
  const asksHaul = sups.isDriver && !NO_HAUL.includes(job.division);
  let haul = '';
  if (asksHaul) {
    if (!input.haul || !said(b, HAUL_RE)) return ask('haul', 'Was this a haul?', ['Not a haul', 'A haul on site', 'A haul to & from']);
    haul = input.haul === 'no' ? '' : input.haul;
  }
  const truckJob = job.division === 'trucking' || (job.division === 'dust' && !EES_JOBS.includes(job.id));
  const unit = clean(input.truck_unit);
  if (unit && !b.inTyped(unit)) return { out: { error: `Use the user's own truck: ${unit.slice(0, 40)} is not in what they typed.` } };
  const desc = clean(input.truck_description);
  if (desc && !b.inTyped(desc)) return { out: { error: 'The truck\'s description must be the user\'s own words.' } };
  const tSite = hoursOf(b, input.travel_to_site_hours, 'the drive to the site');
  const tShop = hoursOf(b, input.travel_to_shop_hours, 'the drive back to the shop');
  if (tSite.error || tShop.error) return { out: { error: tSite.error || tShop.error } };
  const haulUnit = asksHaul && haul && AUTO_INJECT.includes(job.division);
  return { body: Object.assign({
    entry_type: 'daily', work_date: d.iso, division: job.division, job_id: job.id, job_label: job.label,
    start_time: st.value, end_time: end, travel_to_site_hours: tSite.value == null ? '' : tSite.value,
    travel_to_shop_hours: tShop.value == null ? '' : tShop.value, lunch_break: lunch, operated_equipment: op,
    equipment_used: op ? equipment : [], supervisor_id: String(s.supervisor.id), supervisor_name: s.supervisor.name, notes,
    truck_unit: truckJob || haulUnit ? unit : '', truck_description: truckJob ? desc : '',
  }, { haul_type: asksHaul ? haul : '' }) };
}

async function buildCreate(b, input, preset) {
  const kind = 'timesheet.create';
  const P = C.preview();
  const pol = ownPolicy(b.authz, OWN);
  if (!pol.ok) return { refused: pol.reason, kind, division: OWN };
  let body;
  if (preset) body = preset.body;
  else {
    const r = await createBody(b, input || {}, kind);
    if (!r.body) return r.out;
    body = r.body;
  }
  const n = normalized(body);
  if (n.error) return { error: n.error };
  const v = n.view;
  const own = await listOwn(b.ctx, body.work_date, body.work_date);
  if (own.error) return { error: own.error };
  const near = nearOf(own.list, body);
  const off = v.entry_type === 'time_off';
  const name = off ? (OFF_TYPES[v.time_off_type] || 'Time off') : jobName(v.job_label);
  const card = P.baseCard(b, { kind, division: OWN, title: off ? `Time off \u00b7 ${dayText(v.work_date)}` : `New timesheet entry \u00b7 ${dayText(v.work_date)}`,
    record: `${R.shortDate(v.work_date)} ${name}`, summary: off ? `${name} \u00b7 ${offHoursText(v.time_off_hours)}` : `${name} \u00b7 ${hoursText(v.computed_hours)}` });
  const equipment = Array.isArray(body.equipment_used) ? body.equipment_used.filter(x => x && clean(x.name)).map(x => ({ name: clean(x.name), hours: numOrNull(x.hours) })) : [];
  const truck = [clean(body.truck_unit), clean(body.truck_description)].filter(Boolean).join(' \u00b7 ');
  card.blocks.push({ heading: 'Timesheet entry', rows: entryRows(P, v, { equipment, truck,
    haul: off ? null : body.haul_type ? body.haul_type : (!preset && said(b, HAUL_RE) ? '' : null),
    status: { after: 'Draft' } }) });
  near.forEach(e => card.warnings.push(`You already have ${e.status === 'draft' ? 'a draft' : `a ${e.status} entry`} for ${entryLabel(e)}. This would be a second one.`));
  P.section(card, 'afterwards', 'Afterwards', [
    'Saved as a draft on your Timesheet: you can still change it there, and it goes to payroll when you submit it',
    preset ? 'It is a new draft: the entry deleted before is not brought back as it was filed' : null,
    'Undo (for 24 hours, while the draft is unchanged) deletes it, with its day and job typed',
  ]);
  return {
    kind, verb: 'create', division: OWN, record: card.record, card,
    items: [{ kind, division: OWN, recordId: body.work_date, basePrint: C.printOf(near.map(e => e.id).sort()), before: { near: near.map(e => e.id).sort() },
      after: v, request: { call: { handler: HANDLER, method: 'POST', query: {}, body } } }],
  };
}

const createdMessage = e => `Saved a draft on your Timesheet: ${entryLabel(e)}${e.entry_type === 'time_off' ? '' : ` (${hoursText(e.computed_hours)})`}.`;
const sameDay = (e, body) => (body.entry_type === 'time_off' ? e.entry_type === 'time_off' && e.time_off_type === body.time_off_type
  : e.entry_type === 'daily' && e.job_id === clean(body.job_id) && e.start_time === hhmm(body.start_time) && e.end_time === hhmm(body.end_time));

const createRun = {
  async preflight(ctx, row, item) {
    const body = item.request.call.body;
    const own = await listOwn(ctx, body.work_date, body.work_date);
    if (own.error) return own;
    if (C.printOf(nearOf(own.list, body).map(e => e.id).sort()) !== item.base_print) {
      return { stale: true, why: `Your Timesheet for ${R.shortDate(body.work_date)} changed since this card was made (an entry like this one was saved or deleted). Nothing was saved.` };
    }
    return { ok: true, current: null };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (!(a.status === 200 && a.body && a.body.ok && a.body.entry)) return C.failure(a);
    const e = entryOf(a.body.entry);
    return { outcome: 'landed', answer: a, after: e, afterPrint: entryPrint(e), message: createdMessage(e) };
  },
  /**
   * After an interrupted attempt: one new entry exactly as the card showed
   * it (every field the card compares, notes and supervisor included), filed
   * since this card was first confirmed. It cannot be told from one saved on
   * the page with the same fields, so it is marked adopted and no Undo (a
   * delete) is offered for it.
   */
  async landed(sql, row, item) {
    const body = item.request.call.body;
    const near = new Set(((item.before && item.before.near) || []).map(String));
    const since = await firstConfirmed(sql, row);
    if (!since || !item.after) return { landed: false };
    const r = await sql`SELECT * FROM timesheet_entries WHERE company_code = ${row.company_code} AND user_id = ${Number(row.user_id)}
      AND work_date = ${body.work_date}::date AND entry_type = ${body.entry_type} AND created_at >= ${since}::timestamptz ORDER BY id`;
    const hits = rowsOf(r).map(entryOf).filter(e => !near.has(e.id) && e.status === 'draft' && sameView(viewOf(e), item.after));
    if (hits.length !== 1) return { landed: false };
    const hit = hits[0];
    return { landed: true, after: Object.assign({}, hit, { adopted: true }), afterPrint: entryPrint(hit), message: createdMessage(hit) };
  },
};

/** When this card was first confirmed (its log's first 'confirmed'), as reports.js reads it. */
async function firstConfirmed(sql, row) {
  const f = await sql`SELECT MIN(created_at) AS at FROM mathis_action_log WHERE company_code = ${row.company_code} AND action_id = ${row.id} AND event = 'confirmed'`;
  const at = (rowsOf(f)[0] || {}).at;
  return at ? new Date(at).toISOString() : null;
}
const ADOPTED_NOTE = 'No Undo: this draft was found on your Timesheet after an interrupted attempt, and it cannot be told from one saved on the page. Delete it there if it is not wanted.';

async function createUndoCheck(ctx, row, item) {
  const id = item.after && item.after.id;
  const now = id ? await readRow(ctx.sql, ctx.authz.companyCode, id) : null;
  if (!now || now.entry.status !== 'draft' || entryPrint(now.entry) !== item.after_print) {
    return { reason: 'The draft changed since (it was edited, submitted or deleted), so Undo is no longer offered.' };
  }
  return { ok: true, current: now };
}
function createUndo(b, row, item, check) {
  return buildDelete(b, null, { entry: check.current.entry, raw: check.current.raw });
}

// ── timesheet.edit-own-draft (and payroll.edit-entry, ./payroll.js) ──────────

const DAY_LEVEL = ['date', 'supervisor', 'notes', 'lunch', 'travel_to_shop_hours'];

/**
 * The entry with the user's changes applied: the whole body the PUT sends, or
 * a question or a refusal. One job of a split day takes only its own fields:
 * the day's date, supervisor, notes, drive home and lunch are the whole day's.
 */
async function applySet(b, cur, input, { kind, division, siblings }) {
  const set = Object.assign({}, (input && input.set) || {});
  const clear = new Set(Array.isArray(input && input.clear) ? input.clear : []);
  const body = bodyOf(cur);
  const off = cur.entry_type === 'time_off';
  const keys = Object.keys(set).filter(k => set[k] != null && set[k] !== '');
  if (!keys.length && !clear.size) return { out: { error: 'Say what to change on the entry (its times, job, lunch, drive, supervisor, notes or hours off).' } };
  if (cur.split_group_id && !off) {
    const day = keys.filter(k => DAY_LEVEL.includes(k)).concat([...clear].filter(k => DAY_LEVEL.includes(k)));
    if (day.length) {
      return { out: { refused: `${entryLabel(cur)} is one job of a split day: its ${day.map(k => k.replace(/_/g, ' ')).join(', ')} ${day.length === 1 ? 'is' : 'are'} the whole day's. Change ${day.length === 1 ? 'it' : 'them'} on the Timesheet page${day.includes('lunch') ? ', or ask to move the lunch break' : ''}.`, kind, division } };
    }
  }
  const dailyOnly = ['job', 'division', 'start', 'end', 'lunch', 'travel_to_site_hours', 'travel_to_shop_hours', 'operated_equipment'];
  if (off && keys.some(k => dailyOnly.includes(k))) return { out: { error: 'That entry is time off: it has no job, clock, lunch or drive.' } };
  if (!off && keys.some(k => k === 'time_off_type' || k === 'time_off_hours')) return { out: { error: 'That entry is a work day, not time off.' } };
  if (set.date) {
    const d = dayOf(b, set.date);
    if (d.error) return { out: { error: d.error } };
    body.work_date = d.iso;
  }
  if (set.job || set.division) {
    const j = await pickJob(b, { job: set.job || cur.job_label, division: set.division }, kind, division, set.division ? null : cur.division);
    if (!j.job) return j;
    if (j.job.division === 'dust' && EES_JOBS.includes(j.job.id)) {
      return { out: { refused: 'An EES day carries the unit, customer and location the Timesheet form asks for: change it on the Timesheet page.', kind, division } };
    }
    body.division = j.job.division; body.job_id = j.job.id; body.job_label = j.job.label;
  }
  if (set.start) {
    const st = timeOf(b, set.start, 'start time');
    if (st.error) return { out: { error: st.error } };
    body.start_time = st.value;
  }
  if (set.end) {
    const en = timeOf(b, set.end, 'end time', body.start_time);
    if (en.error) return { out: { error: en.error } };
    body.end_time = en.value;
  }
  if (typeof set.lunch === 'boolean') {
    if (!said(b, LUNCH_RE)) return { out: { error: 'Use the user\'s own words: they did not mention the lunch break.' } };
    body.lunch_break = set.lunch;
  }
  if (typeof set.operated_equipment === 'boolean') {
    if (!said(b, EQUIP_RE)) return { out: { error: 'Use the user\'s own words: they did not mention equipment.' } };
    body.operated_equipment = set.operated_equipment;
  }
  for (const f of ['travel_to_site_hours', 'travel_to_shop_hours']) {
    if (set[f] != null && set[f] !== '') {
      const h = hoursOf(b, set[f], f === 'travel_to_site_hours' ? 'the drive to the site' : 'the drive back to the shop');
      if (h.error) return { out: { error: h.error } };
      body[f] = h.value;
    }
    if (clear.has(f)) body[f] = '';
  }
  if (set.supervisor) {
    const sups = await supervisorsOf(b.ctx);
    if (sups.error) return { out: { error: sups.error } };
    const s = await pickSupervisor(b, sups.list, set.supervisor, kind, division);
    if (!s.supervisor) return s;
    body.supervisor_id = String(s.supervisor.id); body.supervisor_name = s.supervisor.name;
  }
  if (set.notes) {
    if (!b.inTyped(set.notes)) return { out: { error: 'Notes must be the user\'s own words.' } };
    body.notes = clean(set.notes);
  }
  if (clear.has('notes')) body.notes = '';
  if (set.time_off_type) {
    if (!said(b, OFF_WORDS[set.time_off_type])) return { out: { error: 'Use the user\'s own words for the kind of time off.' } };
    body.time_off_type = set.time_off_type;
  }
  if (set.time_off_hours != null && set.time_off_hours !== '') {
    const h = Number(set.time_off_hours);
    const typed = R.anchoredNumber(h, b.typed) || (h === 8 && said(b, /\b(?:full|whole|all)\s+day\b/i)) || (h === 4 && said(b, /\bhalf\b/i));
    if (!Number.isFinite(h) || h < 0 || h > 24) return { out: { error: 'Hours off must be from 0 to 24.' } };
    if (!typed) return { out: { error: `Use the user's own hours off: ${h} is not in what they typed.` } };
    body.time_off_hours = h;
  }
  // Two jobs of one day cannot cover the same moment (timesheet.html overlappingBlocks).
  if (cur.split_group_id && !off && (set.start || set.end)) {
    const span = x => { const s = minutesOf(x.start_time), e = minutesOf(x.end_time); return s == null || e == null ? null : { s, e: e > s ? e : e + 24 * 60 }; };
    const mine = span(body);
    for (const o of (siblings || []).filter(x => x.id !== cur.id && x.split_group_id === cur.split_group_id)) {
      const it = span(o);
      if (mine && it && mine.s < it.e && it.s < mine.e) {
        return { out: { refused: `That would cover the same time as ${entryLabel(o)} on the same day. Check the start and end times.`, kind, division } };
      }
    }
  }
  return { body };
}

/**
 * The card for an entry's change, the own draft's or payroll's: the PUT of the
 * whole entry with the changes, and the entry's updated_at as the compare
 * (expectUpdatedAt). `want` (an Undo): the fields to put back as they were.
 */
async function editCard(b, { kind, division, cur, raw, input, want, siblings, employee, title, afterwards, notes, effects }) {
  const P = C.preview();
  let body;
  if (want) {
    body = bodyOf(Object.assign({}, cur, want));
  } else {
    const r = await applySet(b, cur, input, { kind, division, siblings });
    if (!r.body) return r.out;
    body = r.body;
  }
  const n = normalized(body, raw || { job_id: cur.job_id, job_label: cur.job_label });
  if (n.error) return { error: n.error };
  const before = viewOf(cur);
  const after = n.view;
  const changed = changedFields(before, after);
  if (!changed.length) return { error: `${entryLabel(cur)} already reads that way. Nothing was prepared.` };
  // What else the handler's PUT does to the entry (payroll's: a dropped
  // send or codes, the codes left out of step, vacation hours), worked out
  // from the same before and after.
  const fx = effects ? await effects({ cur, before, after, data: n.data }) : null;
  const card = P.baseCard(b, { kind, division, title, record: entryLabel(cur), summary: changedSaid(changed) });
  card.blocks.push({ heading: 'Timesheet entry', rows: entryRows(P, after, { before, onlyChanged: true, employee }).concat((fx && fx.rows) || []) });
  ((fx && fx.warnings) || []).forEach(x => card.warnings.push(x));
  if (cur.split_group_id && after.lunch_break === true && before.lunch_break !== true) {
    const other = (siblings || []).find(x => x.id !== cur.id && x.split_group_id === cur.split_group_id && x.lunch_break === true);
    if (other) card.notes.push(`The lunch break moves off ${entryLabel(other)}: a day carries one.`);
  }
  (notes || []).concat((fx && fx.notes) || []).forEach(x => card.notes.push(x));
  P.section(card, 'afterwards', 'Afterwards', (fx && fx.afterwards) || afterwards);
  return {
    kind, verb: 'edit', division, record: card.record, card,
    items: [{ kind, division, recordId: cur.id, basePrint: entryPrint(cur), before, after,
      request: { call: { handler: HANDLER, method: 'PUT', query: { id: cur.id }, body: Object.assign({}, body, { expectUpdatedAt: cur.updated_at }) } } }],
  };
}

async function buildEdit(b, input, preset) {
  const kind = 'timesheet.edit-own-draft';
  const pol = ownPolicy(b.authz, OWN);
  if (!pol.ok) return { refused: pol.reason, kind, division: OWN };
  let cur, raw, siblings = [];
  if (preset) ({ entry: cur, raw } = preset);
  else {
    const range = rangeOf(b, input);
    if (range.error) return { error: range.error };
    const own = await listOwn(b.ctx, range.from, range.to);
    if (own.error) return { error: own.error };
    const drafts = own.list.filter(e => e.status === 'draft' && e.user_id === Number(b.authz.userId));
    if (!drafts.length) {
      const filed = own.list.filter(e => e.status !== 'draft');
      return { refused: filed.length ? `Your entries${range.day ? ` for ${R.shortDate(range.day)}` : ''} are submitted: a submitted day is payroll's to change.`
        : `You have no draft${range.day ? ` for ${R.shortDate(range.day)}` : ''} on your Timesheet.`, kind, division: OWN };
    }
    const p = pickEntry(b, drafts, input, { kind, division: OWN, what: 'draft' });
    if (!p.entry) return p.out;
    cur = p.entry;
    siblings = own.list;
  }
  if (cur.split_group_id && !preset) {
    const day = await listOwn(b.ctx, cur.work_date, cur.work_date);
    siblings = day.list || siblings;
  }
  return editCard(b, { kind, division: OWN, cur, raw, input, want: preset && preset.want, siblings,
    title: `Change your timesheet entry \u00b7 ${dayText(cur.work_date)}`, afterwards: [
      'Saved on your Timesheet as a draft, as the form saves it',
      'Undo (for 24 hours, while the draft is unchanged) puts the entry back as it was',
    ] });
}

const editedMessage = (item, e) => `Saved ${entryLabel(e || item.after)}${item.kind === 'payroll.edit-entry' && e ? ` for ${e.username}` : ''}.`;

/** The confirm of an entry's change: re-read, the handler's own compare, and what landed. */
function editRunFor(kind) {
  return {
    async preflight(ctx, row, item) {
      const now = await readRow(ctx.sql, ctx.authz.companyCode, item.record_id);
      if (!now) return { gone: true };
      if (entryPrint(now.entry) !== item.base_print) return { stale: true, why: `${row.card && row.card.record || 'The entry'} changed since this card was made. Nothing was saved.` };
      return { ok: true, current: now };
    },
    async run(ctx, row, item) {
      const a = await C.runCall(ctx, item.request.call);
      if (a.status === 200 && a.body && a.body.ok && a.body.entry) {
        const e = entryOf(a.body.entry);
        return { outcome: 'landed', answer: a, after: viewOf(e), afterPrint: entryPrint(e), message: editedMessage({ kind, after: item.after }, e) };
      }
      if (a.status === 409 && a.body && a.body.error === 'changed') return { outcome: 'stale', answer: a, why: C.answerWords(a.body) };
      if (a.status === 404) return { outcome: 'gone', answer: a };
      return C.failure(a);
    },
    async landed(sql, row, item) {
      const now = await readRow(sql, row.company_code, item.record_id);
      const base = item.request.call.body.expectUpdatedAt;
      if (!now || now.entry.updated_at === base || !sameView(viewOf(now.entry), item.after || {})) return { landed: false };
      return { landed: true, after: viewOf(now.entry), afterPrint: entryPrint(now.entry), message: editedMessage({ kind, after: item.after }, now.entry) };
    },
    goneMessage() { return 'That entry is gone. Nothing was changed.'; },
  };
}

function editUndoCheckFor(mayStill) {
  return async (ctx, row, item) => {
    const now = await readRow(ctx.sql, ctx.authz.companyCode, item.record_id);
    if (!now || entryPrint(now.entry) !== item.after_print) return { reason: 'The entry changed since, so Undo is no longer offered.' };
    const why = mayStill(now.entry, ctx.authz);
    if (why) return { reason: why };
    return { ok: true, current: now };
  };
}
const ownEditUndoCheck = editUndoCheckFor((e, authz) => (e.status !== 'draft' || e.user_id !== Number(authz.userId) ? 'The entry is no longer your draft, so Undo is no longer offered.' : null));
function ownEditUndo(b, row, item, check) {
  return buildEdit(b, null, { entry: check.current.entry, raw: check.current.raw, want: item.before });
}

// ── timesheet.submit ────────────────────────────────────────────────────────

/**
 * A draft submitted, or a split day's drafts all together: the Timesheet's
 * form opens a split day whole and its Submit sends every job of it, so a
 * card never leaves one job of the day behind as a draft.
 */
async function buildSubmit(b, input) {
  const kind = 'timesheet.submit';
  const P = C.preview();
  const pol = ownPolicy(b.authz, OWN);
  if (!pol.ok) return { refused: pol.reason, kind, division: OWN };
  const range = rangeOf(b, input);
  if (range.error) return { error: range.error };
  const own = await listOwn(b.ctx, range.from, range.to);
  if (own.error) return { error: own.error };
  const drafts = own.list.filter(e => e.status === 'draft' && e.user_id === Number(b.authz.userId));
  if (!drafts.length) return { refused: `You have no draft${range.day ? ` for ${R.shortDate(range.day)}` : ''} to submit.`, kind, division: OWN };
  const p = pickEntry(b, draftDays(drafts), input, { kind, division: OWN, what: 'draft', label: dayLabel });
  if (!p.entry) return p.out;
  const jobs = p.entry.jobs || [p.entry];
  const cur = jobs[0];
  // The handler's double-submit rule (?action=submit): one filed copy of a day.
  for (const j of jobs) {
    const dupe = own.list.find(e => e.id !== j.id && e.status !== 'draft' && sameDay(e, j));
    if (dupe) {
      return { refused: `You already have a ${dupe.status} entry for ${entryLabel(dupe)}. Delete this draft instead of submitting it again.`, kind, division: OWN };
    }
  }
  const split = jobs.length > 1;
  const record = split ? dayLabel(p.entry) : entryLabel(cur);
  const total = r2(jobs.reduce((t, j) => t + (Number(j.computed_hours) || 0), 0));
  const card = P.baseCard(b, { kind, division: OWN, title: `Submit to payroll \u00b7 ${dayText(cur.work_date)}`, record,
    summary: cur.entry_type === 'time_off' ? `${offText(cur)} \u00b7 sent to payroll`
      : split ? `${C.plural(jobs.length, 'job', 'jobs')} \u00b7 ${hoursText(total)} \u00b7 sent to payroll`
        : `${jobName(cur.job_label)} \u00b7 ${hoursText(cur.computed_hours)} \u00b7 sent to payroll` });
  const status = { after: 'Submitted (sent to payroll)', before: 'Draft' };
  if (split) {
    card.blocks.push({ heading: 'Timesheet entry', rows: [
      P.row('date', 'Date', dayText(cur.work_date)),
      P.row('hours', 'Hours worked', hoursText(total)),
      P.row('supervisor', 'Supervisor', cur.supervisor_name || 'None'),
      P.row('status', 'Status', status.after, { before: status.before }),
    ] });
    P.section(card, 'jobs', 'The day\'s jobs', jobs.map(j => `${pieceOf(j)} \u00b7 ${hoursText(j.computed_hours)}${j.lunch_break === true ? ' \u00b7 lunch break' : ''}`));
    card.notes.push(`A split day is submitted whole, every job of it, as the Timesheet's Submit sends it.`);
  } else {
    card.blocks.push({ heading: 'Timesheet entry', rows: entryRows(P, viewOf(cur), { status }) });
  }
  const filed = cur.split_group_id ? own.list.filter(e => e.split_group_id === cur.split_group_id && e.status !== 'draft') : [];
  if (filed.length) card.notes.push(`Already filed on that day: ${filed.map(e => `${pieceOf(e)} (${e.status})`).join(', ')}.`);
  // Vacation comes off the year's hours once it is sent (api/vacation.js), and the page says so first.
  const vac = await vacationEffect(b.ctx, { own: true, changes: [{ year: yearOf(cur.work_date), take: vacationTake(cur) }] });
  vac.rows.forEach(r => card.blocks[0].rows.push(r));
  vac.warnings.forEach(w => card.warnings.push(w));
  P.section(card, 'afterwards', 'Afterwards', [
    `Sent to payroll for approval, under ${cur.supervisor_name || 'its supervisor'}: it leaves your drafts and you can no longer change it`,
    'No Undo: there is no un-submit. Payroll can correct a submitted day',
  ]);
  const ids = jobs.map(j => j.id);
  return {
    kind, verb: 'edit', division: OWN, record: card.record, card,
    items: [{ kind, division: OWN, recordId: cur.id, basePrint: submitPrint(jobs),
      before: { status: 'draft', at: cur.updated_at, ids, ats: jobs.map(j => j.updated_at), group: split ? cur.split_group_id : null },
      after: { status: 'submitted' },
      request: { call: { handler: HANDLER, method: 'POST', query: { action: 'submit', id: cur.id }, body: {} }, ids } }],
  };
}

const submitPrint = rows => C.printOf(rows.slice().sort((a, b) => Number(a.id) - Number(b.id)).map(e => [e.id, e.status, e.updated_at]));
const submitIds = item => ((item.request && item.request.ids) || [item.record_id]).map(String);
async function submitRows(sql, co, item) {
  const ids = submitIds(item).map(Number).filter(Number.isFinite);
  const r = await sql`SELECT * FROM timesheet_entries WHERE company_code = ${co} AND id = ANY(${ids}::bigint[]) ORDER BY id`;
  return rowsOf(r).map(entryOf);
}
const submittedMessage = rows => (rows.length > 1
  ? `Submitted ${R.shortDate(rows[0].work_date)} to payroll: ${rows.slice().sort(bySplit).map(pieceOf).join(' and ')}.`
  : `Submitted ${entryLabel(rows[0])} to payroll.`);

const submitRun = {
  async preflight(ctx, row, item) {
    const rows = await submitRows(ctx.sql, ctx.authz.companyCode, item);
    if (!rows.length) return { gone: true };
    const again = Number(row.attempts) > 1;
    const what = row.card && row.card.record || 'The draft';
    if (rows.length !== submitIds(item).length || submitPrint(rows) !== item.base_print) {
      return { stale: true, why: again ? `${what} changed since this card was made (an earlier attempt may have submitted part of it). Nothing more was submitted.`
        : `${what} changed since this card was made. Nothing was submitted.` };
    }
    // A job added to the day on the page since: the day is no longer what the card shows.
    if (item.before && item.before.group) {
      const r = await ctx.sql`SELECT * FROM timesheet_entries WHERE company_code = ${ctx.authz.companyCode} AND split_group_id = ${item.before.group}
        AND user_id = ${Number(row.user_id)} AND status = 'draft'`;
      const ids = new Set(submitIds(item));
      if (rowsOf(r).some(x => !ids.has(String(x.id)))) return { stale: true, why: `${what} has another job on it since this card was made. Nothing was submitted.` };
    }
    return { ok: true, current: rows };
  },
  async run(ctx, row, item) {
    const done = [];
    for (const id of submitIds(item)) {
      const a = await C.runCall(ctx, { handler: HANDLER, method: 'POST', query: { action: 'submit', id }, body: {} });
      if (!(a.status === 200 && a.body && a.body.ok && a.body.entry)) {
        if (a.status === 404 && !done.length) return { outcome: 'gone', answer: a };
        return C.failure(a);
      }
      done.push(entryOf(a.body.entry));
    }
    const ids = done.map(e => e.id);
    return { outcome: 'landed', answer: { status: 200, body: { ok: true, ids } }, after: { status: 'submitted', changed: ids }, afterPrint: submitPrint(done),
      message: submittedMessage(done) };
  },
  async landed(sql, row, item) {
    const rows = await submitRows(sql, row.company_code, item);
    const ats = (item.before && item.before.ats) || [item.before && item.before.at];
    const ids = submitIds(item);
    if (rows.length !== ids.length || !rows.every(e => e.status === 'submitted' && !ats.includes(e.updated_at))) return { landed: false };
    return { landed: true, after: { status: 'submitted', changed: rows.map(e => e.id) }, afterPrint: submitPrint(rows), message: submittedMessage(rows) };
  },
  goneMessage() { return 'That draft is gone. Nothing was submitted.'; },
};

// ── timesheet.delete-own-draft ──────────────────────────────────────────────

const injectedWhy = e => `${entryLabel(e)} has cost rows posted from it: deleting it would rewrite the job's cost tracking. Delete it on the Timesheet page, or ask payroll.`;

async function buildDelete(b, input, preset) {
  const kind = 'timesheet.delete-own-draft';
  const P = C.preview();
  const pol = ownPolicy(b.authz, OWN);
  if (!pol.ok) return { refused: pol.reason, kind, division: OWN };
  let cur;
  if (preset) cur = preset.entry;
  else {
    const range = rangeOf(b, input);
    if (range.error) return { error: range.error };
    const own = await listOwn(b.ctx, range.from, range.to);
    if (own.error) return { error: own.error };
    const drafts = own.list.filter(e => e.status === 'draft' && e.user_id === Number(b.authz.userId));
    if (!drafts.length) return { refused: `You have no draft${range.day ? ` for ${R.shortDate(range.day)}` : ''} to delete: a submitted day is payroll's.`, kind, division: OWN };
    const p = pickEntry(b, draftDays(drafts), input, { kind, division: OWN, what: 'draft', label: dayLabel });
    if (!p.entry) return p.out;
    cur = p.entry.jobs ? p.entry.jobs[0] : p.entry;
  }
  const now = await readRow(b.sql, b.co, cur.id);
  if (!now) return { error: `${entryLabel(cur)} is gone already. Nothing was prepared.` };
  cur = now.entry;
  if (cur.status !== 'draft' || cur.user_id !== Number(b.authz.userId)) return { refused: `${entryLabel(cur)} is not your draft: a submitted day is payroll's.`, kind, division: OWN };
  // One job of a split day: the page takes it off (Remove job, then Save) and
  // tags the rest of the day again, or deletes the whole day (Delete Draft).
  // A card would leave the other jobs tagged as part of a day that no longer
  // has it, and an Undo could not put it back into the day.
  if (cur.split_group_id) {
    const r = await b.sql`SELECT * FROM timesheet_entries WHERE company_code = ${b.co} AND split_group_id = ${cur.split_group_id}
      AND user_id = ${cur.user_id} AND id <> ${Number(cur.id)} ORDER BY id`;
    const others = rowsOf(r).map(entryOf);
    if (others.length) {
      return { refused: `${R.shortDate(cur.work_date)} is a split day (${[cur].concat(others).sort(bySplit).map(pieceOf).join(', ')}). Delete it on the Timesheet page: open the day and Remove job, then Save, to take one job off (the rest of the day is put back together), or Delete Draft for the whole day.`, kind, division: OWN };
    }
  }
  // The delete would write the job blobs with no compare-and-set of its own.
  if (await injectedOf(b.sql, b.co, now.raw)) return { refused: injectedWhy(cur), kind, division: OWN };
  const typed = deleteTyped(cur);
  const card = P.baseCard(b, { kind, division: OWN, title: `Delete a timesheet draft \u00b7 ${dayText(cur.work_date)}`, record: entryLabel(cur),
    summary: cur.entry_type === 'time_off' ? offText(cur) : `${jobName(cur.job_label)} \u00b7 ${hoursText(cur.computed_hours)}` });
  card.blocks.push({ heading: 'Timesheet entry', rows: entryRows(P, viewOf(cur), { status: { after: 'Deleted', before: 'Draft' } }) });
  P.section(card, 'afterwards', 'Afterwards', [
    'The draft is deleted from your Timesheet',
    'Undo (for 24 hours) saves it again as a new draft, as it was',
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  return {
    kind, verb: 'delete', division: OWN, record: card.record, card,
    items: [{ kind, division: OWN, recordId: cur.id, basePrint: entryPrint(cur), before: cur, after: null,
      request: { call: { handler: HANDLER, method: 'DELETE', query: { id: cur.id }, body: {} }, confirmText: typed } }],
  };
}

const deleteRun = {
  async preflight(ctx, row, item) {
    const now = await readRow(ctx.sql, ctx.authz.companyCode, item.record_id);
    if (!now) return { gone: true };
    if (entryPrint(now.entry) !== item.base_print) return { stale: true, why: `${row.card && row.card.record || 'The draft'} changed since this card was made. Nothing was deleted.` };
    if (await injectedOf(ctx.sql, ctx.authz.companyCode, now.raw)) return { stale: true, why: injectedWhy(now.entry) };
    return { ok: true, current: now };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (a.status === 200 && a.body && a.body.ok) return { outcome: 'landed', answer: a, after: null, afterPrint: null, message: `Deleted the draft ${entryLabel(item.before)}.` };
    if (a.status === 404) return { outcome: 'gone', answer: a };
    return C.failure(a);
  },
  async landed(sql, row, item) {
    if (await readRow(sql, row.company_code, item.record_id)) return { landed: false };
    return { landed: true, after: null, afterPrint: null, message: `Deleted the draft ${entryLabel(item.before)}.` };
  },
  goneMessage() { return 'That draft was already gone. Nothing more was deleted.'; },
};

async function deleteUndoCheck(ctx, row, item) {
  if (await readRow(ctx.sql, ctx.authz.companyCode, item.record_id)) return { reason: 'The entry is back, so Undo is no longer offered.' };
  if (!item.before || !item.before.work_date) return { reason: 'There is nothing to save again.' };
  return { ok: true, current: item.before };
}
function deleteUndo(b, row, item, check) {
  return buildCreate(b, null, { body: fullBodyOf(check.current) });
}

// ── The registry entries ────────────────────────────────────────────────────

const noUndo = () => ({ reason: 'No Undo for this change.' });
/** cardFields for the standard tiers (none but platform) and the Timesheet's own (self, approver, coder). */
function fields(seeing) {
  const out = C.cardFields(seeing);
  for (const t of ['self', 'approver', 'coder']) {
    const s = seeing[t];
    out[t] = { rows: s ? s.rows.slice() : [], sections: s ? s.sections.slice() : [], tags: [] };
  }
  return out;
}
const ENTRY_ROWS = ['employee', 'date', 'division', 'job', 'off_type', 'off_hours', 'start', 'end', 'lunch', 'hours', 'travel_site', 'travel_shop',
  'equipment', 'haul', 'truck', 'supervisor', 'notes', 'status', 'vacation'];
const OWN_FIELDS = fields({ self: { rows: ENTRY_ROWS, sections: ['jobs', 'afterwards'] }, platform: { rows: ENTRY_ROWS, sections: ['jobs', 'afterwards'] } });

function spec(key, o) {
  return Object.assign({
    key, family: o.family || 'timesheet', records: 'timesheet', verb: o.verb, danger: Boolean(o.danger), tool: o.tool || null,
    policy: o.policy, cardTier: tierOf, cardFields: o.fields, readerSees,
    inverse: o.inverse,
    noUndoAtLevel: o.noUndoAtLevel || (() => 'Undo is not available at your level now.'),
    noUndoNote: o.noUndoNote,
    confirmText: o.danger ? o.confirmText : null,
    touched: o.touched || timesheetTouched,
    undoCheck: o.undoCheck || noUndo, buildUndo: o.buildUndo || (() => ({ error: 'No Undo for this change.' })),
  }, o.run);
}

/** The records message: the entries changed, for the Timesheet's list or Payroll's grid. */
function timesheetTouched(row, item, after) {
  const ids = [];
  if (after && after.id) ids.push(String(after.id));
  else if (after && Array.isArray(after.changed)) after.changed.forEach(x => ids.push(String(x)));
  else if (item && item.record_id && /^\d+$/.test(String(item.record_id))) ids.push(String(item.record_id));
  return { kind: 'timesheet', divisions: [row.division], ids };
}

const KINDS = {
  'timesheet.create': spec('timesheet.create', { verb: 'create', tool: 'propose_timesheet_entry', policy: ownPolicy, fields: OWN_FIELDS,
    inverse: item => (item && item.after && item.after.adopted ? null : 'timesheet.delete-own-draft'),
    noUndoNote: item => (item && item.after && item.after.adopted ? ADOPTED_NOTE : 'No Undo for this change.'),
    undoCheck: createUndoCheck, buildUndo: createUndo, run: createRun }),
  'timesheet.edit-own-draft': spec('timesheet.edit-own-draft', { verb: 'edit', tool: 'propose_timesheet_entry_change', policy: ownPolicy, fields: OWN_FIELDS,
    inverse: () => 'timesheet.edit-own-draft', undoCheck: ownEditUndoCheck, buildUndo: ownEditUndo, run: editRunFor('timesheet.edit-own-draft') }),
  'timesheet.submit': spec('timesheet.submit', { verb: 'edit', tool: 'propose_timesheet_submit', policy: ownPolicy, fields: OWN_FIELDS,
    inverse: () => null, noUndoNote: () => 'No Undo: there is no un-submit. Payroll can correct a submitted day.', run: submitRun }),
  'timesheet.delete-own-draft': spec('timesheet.delete-own-draft', { verb: 'delete', danger: true, tool: 'propose_timesheet_entry_delete', policy: ownPolicy,
    fields: OWN_FIELDS, inverse: () => 'timesheet.create', confirmText: rec => deleteTyped(rec && rec.work_date ? rec : null),
    undoCheck: deleteUndoCheck, buildUndo: deleteUndo, run: deleteRun }),
};

const BUILDERS = {
  propose_timesheet_entry: buildCreate,
  propose_timesheet_entry_change: buildEdit,
  propose_timesheet_submit: buildSubmit,
  propose_timesheet_entry_delete: buildDelete,
};

module.exports = {
  OWN, PAYROLL, HANDLER, DIVISIONS, DIVISION_NAME, OFF_TYPES, AUTO_INJECT, EES_JOBS, S, NUM, DATE, JOB, ENTRY, SUPERVISOR, SET_PROPS, CLEAR,
  TOOLS, KINDS, BUILDERS, ownPolicy, payrollTier, tierOf, readerSees, fields, spec, timesheetTouched, ENTRY_ROWS,
  // Shared with ./payroll.js.
  helpers: { clean, lower, isoAt, entryOf, entryPrint, codedPrint, listEntries, listOwn, readRow, injectedOf, jobsOf, supervisorsOf, said, cap,
    jobName, dayText, clockText, hoursText, offText, entryLabel, dayOf, timeOf, hoursOf, needsOut, pickJob, pickSupervisor, bodyOf, viewOf,
    normalized, changedFields, sameView, entryRows, pickEntry, rangeOf, applySet, editCard, editRunFor, editUndoCheckFor, spanHours, minutesOf,
    injectedWhy, noUndo, rowsOf, divisionOf, sameDay, LUNCH_RE, HAUL_TEXT, vacationEffect, vacationChanges, vacationTake, r2, pieceOf },
  _test: { dayOf, clockOf, timeOf, deleteTyped, entryLabel, bodyOf, fullBodyOf, viewOf, nearOf, divisionOf, spanHours, tierOf, entryPrint, codedPrint,
    changedSaid, draftDays, dayLabel, vacationChanges, vacationTake },
};
