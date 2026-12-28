'use strict';
/**
 * The crew Scheduler's bookings, site times, notes and crews, changed one at
 * a time on the version read, and the Scheduler page's whole saves of them
 * merged by id instead of written over what others saved since (PR 7E G1).
 *
 * Two keys, three stores on the shared write engine (api/lib/blob-entries.js):
 *   <co>:fct_scheduler_assignments
 *     {version:1, assignments:{<date>:[booking]}, siteTimes:{<date>:{<key>: value}}}
 *     sched_booking  the bookings, by id, grouped by date. A booking is
 *                    {id, resource, kind, division, jobId, jobName, costCode,
 *                    half, op?, home?} (scheduler.html placeOnJob).
 *     sched_time     the site and shop times and the crew's notes, by
 *                    <date>/<key>; the key is one of five forms (TIME_KEY_RE).
 *   <co>:fct_scheduler_crews
 *     {version:1, crews:[{id, name, members:[{name, kind}]}]}
 *     sched_crew     the saved crews, by id.
 *
 * POST /api/data/<key> (handlePost), one change per request:
 *   bookings  {rid?, op:'add'|'set'|'remove'|'restore', date, id, booking | fields, expect?}
 *   times     {rid?, op:'time-set'|'time-clear', date, key, value?, expect?}
 *   notes     {rid?, op:'note-set'|'note-clear', date, key, value?, expect?}
 *   crews     {rid?, op:'add'|'set'|'remove'|'restore', id, crew | fields, expect?}
 * Bookings, times and notes: Scheduler level 2, 3 and admin; crews: level 3
 * and admin; each with an explicit Scheduler role, as the page's gate
 * (scheduler.html 382-384). A platform admin passes.
 *
 * The page's rules for a booking are held here, on these changes only: a
 * person kept off the Scheduler, or a machine whose operator is; an approved
 * whole day off; one booking of a resource on a job a day (a new cost code
 * re-tags it); no haul (those are the dispatch board's); a machine with an
 * operator goes where its operator is booked. Removing a person takes the
 * machines paired to them off in the same write, and their restore puts them
 * back. A whole save is never weighed against the rules: the page checked
 * them.
 *
 * PUT (saveWhole), after the wipe guard: the page's copy merged by id
 * (blob-entries mergeEntries, and mergeScalars for the times), so a booking
 * or crew another person added since the tab read is kept, one another
 * person deleted stays deleted, and the same login's Ctrl+Z still puts back
 * its own delete within 24 hours. Answered {ok:true} as before, with
 * `deleted` naming what was set aside.
 *
 * The board (api/scheduler/board.js) sends readGone's lists, for the page's
 * replay of an unsaved cache.
 */

const crypto = require('crypto');
const E = require('./blob-entries');
const { noStore } = require('./money-redact');
const { opsPrint, MATHIS_RID_RE } = require('./list-entries');
const { todayIn } = require('./equipment-metrics');
const { levelFor } = require('./auth');

const ASSIGN_KEY = 'fct_scheduler_assignments';
const CREWS_KEY = 'fct_scheduler_crews';
const isSchedulerKey = key => key === ASSIGN_KEY || key === CREWS_KEY;

const BOOKING = E.defineStore({
  kind: 'sched_booking', key: ASSIGN_KEY, division: 'scheduler', shape: 'map-of-arrays', path: ['assignments'], id: 'id',
});
const TIME = E.defineStore({
  kind: 'sched_time', key: ASSIGN_KEY, division: 'scheduler', shape: 'scalar-map', path: ['siteTimes'],
});
const CREW = E.defineStore({
  kind: 'sched_crew', key: CREWS_KEY, division: 'scheduler', shape: 'object-array', path: ['crews'], id: 'id',
});

// The day rules are weighed from: the office's, never the caller's clock.
const OFFICE_TZ = 'America/New_York';
const RID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
// The mark the action layer puts on each request it makes in-process
// (api/lib/mathis-actions/invoke.js); only such a request may use a Mathis
// card's rid (list-entries.js runOps does the same).
const MATHIS_CALL = Symbol.for('fct.mathis-call');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// <input type="time">, as the page's time boxes send it.
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
// The five forms a key of siteTimes takes (scheduler.html siteKey 1091,
// shopKey 1095, noteKey 1119: line one is `note¦`, there is no `note1¦`).
const TIME_KEY_RE = /^(?:(shop|note|note2|note3)\u00a6)?([^\u00a6:\s]+)::(.+)$/;
const NOTE_MAX = 200;
const BOOKING_LEVELS = Object.freeze(['level2', 'level3', 'admin']);
const CREW_LEVELS = Object.freeze(['level3', 'admin']);
const BOOKING_OPS = Object.freeze(['add', 'set', 'remove', 'restore', 'time-set', 'time-clear', 'note-set', 'note-clear']);
const CREW_OPS = Object.freeze(['add', 'set', 'remove', 'restore']);
const BOOKING_FIELDS = Object.freeze(['id', 'resource', 'kind', 'division', 'jobId', 'jobName', 'costCode', 'half', 'op', 'home']);
const SET_FIELDS = Object.freeze(['resource', 'op', 'division', 'jobId', 'jobName', 'costCode', 'half', 'home']);
// The fields that say where a booking is: a change of any of them is a
// booking made again, and weighed against the rules as one.
const PLACE_FIELDS = Object.freeze(['resource', 'op', 'division', 'jobId', 'costCode']);
// What of readBookingFacts a rule needs read: with any of it unread, no
// booking is made on a guess.
const FACT_READS = Object.freeze(['time off', 'crew roster', 'part of the crew roster', 'the off-scheduler list']);
const HAUL_ID = '\u00a6';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const text = v => (typeof v === 'string' ? v : '');
const canon = v => (Array.isArray(v) ? v.map(canon)
  : isObj(v) ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const sameValue = (a, b) => JSON.stringify(canon(a === undefined ? null : a)) === JSON.stringify(canon(b === undefined ? null : b));

const invalid = detail => ({ status: 400, body: { error: 'Invalid', detail } });
const refused = detail => ({ status: 409, body: { error: 'Refused', detail } });
const FACTS_UNREAD = Object.freeze({
  error: 'Unavailable',
  detail: 'The time off or the crew roster could not be read, so this booking was not saved. Try again in a moment.',
});
const OTHER_DAY = 'That booking is on another day now, so nothing was saved.';

// ── The page's words and rules (scheduler.html), on the server ─────────────
// Pinned to the page by scripts/test-scheduler-rules-parity.js.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Oct 26" (shortDate 454). */
function shortDate(ds) {
  const [, m, d] = String(ds).split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}`;
}
/** 8.00 → "8", 7.50 → "7.5" (offHrsText 509). */
const offHrsText = o => Number(o.hours).toFixed(2).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
const offLabel = o => (!o ? '' : (o.partial ? `${offHrsText(o)} h off` : 'off'));
/** "Oct 26: vacation · off (approved)" (offDayText 524). */
const offDayText = (date, off) => `${shortDate(date)}: ${off.type} · ${offLabel(off)}${off.status === 'submitted' ? ' (requested)' : ' (approved)'}`;
const keptOffWhy = name => `${name} is off the Scheduler (Manage System → Scheduler)`;
const approvedOffWhy = (name, date) => `${name} is approved off ${shortDate(date)}`;
const HAUL_WORDS = 'Hauls are changed on the dispatch board';

// A name as the rules compare it: the page offers only the roster's own
// spellings, but a change sent one at a time may spell one in other capitals
// or spacing, which must not step around a rule.
const normName = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
/** keptOff 1192: a person an admin kept off the Scheduler; never a machine. */
function keptOff(facts, name, kind) {
  return kind !== 'equip' && (facts.offScheduler || []).some(e => e && normName(e.name) === normName(name));
}
/** keptOffBooking 1196: the person, or a machine whose operator is kept off. */
function keptOffBooking(facts, b) {
  return keptOff(facts, b.resource, b.kind) || (b.kind === 'equip' && !!b.op && keptOff(facts, b.op, 'emp'));
}
function offOn(facts, name, date) {
  const map = isObj(facts.timeOff) ? facts.timeOff : {};
  const byName = has(map, name) ? map[name] : null;
  if (byName && has(byName, date) && byName[date]) return byName[date];
  // Another spelling of the same name: an approved day first.
  const k = normName(name);
  const days = Object.keys(map).filter(n => n !== name && normName(n) === k && isObj(map[n]) && map[n][date]).map(n => map[n][date]);
  return days.find(o => o.status === 'approved') || days[0] || null;
}
/** isBlockedOff 515: approved and not a part day (a zero-hour day included); never a machine. */
function isBlockedOff(facts, name, kind, date) {
  if (kind === 'equip') return false;
  const o = offOn(facts, name, date);
  return !!(o && o.status === 'approved' && !o.partial);
}
/** A haul (isForeign, and the id stampHaul gives one): the dispatch board's. */
const isHaul = b => isObj(b) && (!!b.src || String(b.id || '').startsWith(`tk${HAUL_ID}`));
/**
 * The one-a-day part of placeOnJob (1020-1027): the same resource, kind and
 * operator on the same division and job that day. The same code, or no code
 * named: 'exists'. A new code: 'retagged', on the first such booking.
 */
function oneADay(day, b) {
  const cc = b.costCode || '';
  const mine = day.filter(a => isObj(a) && a.resource === b.resource && a.kind === b.kind && (a.op || '') === (b.op || '')
    && a.division === b.division && a.jobId === b.jobId);
  const same = mine.find(a => (a.costCode || '') === cc);
  if (same) return { outcome: 'exists', entry: same };
  if (mine.length) return cc ? { outcome: 'retagged', entry: mine[0] } : { outcome: 'exists', entry: mine[0] };
  return { outcome: 'added', entry: null };
}
/** The operator booked in the machine's cell (date, division, job, cost code). */
const operatorInCell = (day, b) => day.some(a => isObj(a) && (a.kind || 'emp') === 'emp' && a.resource === b.op
  && a.division === b.division && a.jobId === b.jobId && (a.costCode || '') === (b.costCode || ''));
/** removePersonAssignment 1050: the machines run by `person` in the person's cell. */
const pairedWith = (day, person) => day.filter(a => isObj(a) && a.kind === 'equip' && a.op === person.resource
  && a.division === person.division && a.jobId === person.jobId && (a.costCode || '') === (person.costCode || ''));
const machineAloneWhy = b => `${b.resource} goes on a job with ${b.op}, who is not booked on that job and cost code that day`;
// What of a person's place the machines they run there follow: the job and
// cost code (dropOnJobCell moves them with him), and the person (dropOnResCell
// hands them to the new one, as their operator).
const FOLLOW_FIELDS = Object.freeze(['division', 'jobId', 'jobName', 'costCode', 'home']);
/**
 * A person's booking moved (or handed to another person) on `date`: the
 * machines paired with them in the cell they leave go with them, in `items`
 * (scheduler.html _pairedEquip: "Machines follow the person who runs them").
 * `changed` names the fields the change made. Answers { moved: [ids], notes },
 * or { refusal } where a machine would be on that job twice that day.
 */
function follow(items, date, person, next, changed) {
  const none = { moved: [], notes: [] };
  if ((person.kind || 'emp') === 'equip') return none;
  const to = {};
  for (const f of changed) {
    if (FOLLOW_FIELDS.includes(f)) to[f] = next[f];
    else if (f === 'resource') to.op = next.resource;
  }
  if (!Object.keys(to).length) return none;
  const dayEntries = items.filter(x => x.group === date).map(x => x.entry).filter(isObj);
  const paired = pairedWith(dayEntries, person).filter(m => m !== person && !isHaul(m));
  if (!paired.length) return none;
  const rest = dayEntries.filter(a => a !== person && !paired.includes(a)).concat([next]);
  const out = { moved: [], notes: [] };
  for (const m of paired) {
    const n = Object.assign({}, m), before = {}, after = {};
    for (const [f, v] of Object.entries(to)) {
      if (sameValue(n[f], v)) continue;
      before[f] = n[f] === undefined ? null : n[f];
      after[f] = v;
      n[f] = v;
    }
    if (!Object.keys(after).length) continue;
    if (oneADay(rest, n).outcome !== 'added') return { refusal: refused(`${n.resource} is already on that job that day`) };
    n._t = E.PH;
    const at = items.findIndex(x => x.entry === m);
    items[at] = Object.assign({}, items[at], { entry: n });
    rest.push(n);
    const mid = E.idOf(BOOKING, m);
    if (mid !== null) {
      out.moved.push(String(mid));
      out.notes.push({ id: String(mid), op: 'set', before, after });
    }
  }
  return out;
}
/** cleanNote 1125: one line, trimmed, at most 200 characters (whole characters). */
const cleanNote = s => Array.from(String(s == null ? '' : s).replace(/\s+/g, ' ').trim()).slice(0, NOTE_MAX).join('');

/**
 * A booking's people as the roster spells them, and a person the roster does
 * not hold refused (the page books only from the roster). Machines, and an
 * operator nobody on the roster answers to, are left as sent: a machine's
 * operator has to be booked in its cell anyway.
 */
function rosterSpelling(facts, name) {
  const k = normName(name);
  const hit = (Array.isArray(facts.people) ? facts.people : []).concat(facts.offScheduler || [])
    .find(e => e && normName(e.name) === k);
  return hit ? hit.name : null;
}
function onRoster(facts, b) {
  if (!Array.isArray(facts.people)) return { booking: b };
  const out = Object.assign({}, b);
  if ((b.kind || 'emp') !== 'equip') {
    const name = rosterSpelling(facts, b.resource);
    if (!name) return { refusal: refused(notOnRosterWhy(b.resource)) };
    out.resource = name;
  } else if (b.op) {
    const name = rosterSpelling(facts, b.op);
    if (name) out.op = name;
  }
  return { booking: out };
}
const notOnRosterWhy = name => `${name} is not on the roster`;

/** What a booking's rules say, before the one-a-day rule: a refusal, or null. */
function ruleRefusal(facts, b, date) {
  if (keptOffBooking(facts, b)) return refused(keptOffWhy(b.kind === 'equip' ? b.op : b.resource));
  if (isBlockedOff(facts, b.resource, b.kind, date)) return refused(approvedOffWhy(b.resource, date));
  return null;
}
/** A pending request or a part day: allowed, and said. */
function softOff(facts, b, date) {
  if (b.kind === 'equip') return null;
  const o = offOn(facts, b.resource, date);
  return o && !isBlockedOff(facts, b.resource, b.kind, date) ? offDayText(date, o) : null;
}

// ── Reading a request ──────────────────────────────────────────────────────

function validDate(ds) {
  if (typeof ds !== 'string' || !DATE_RE.test(ds)) return false;
  const d = new Date(`${ds}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ds;
}
const shortText = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max;
const newId = prefix => `${prefix}${crypto.randomBytes(6).toString('hex')}`;

/** A booking to add, as placeOnJob makes one; or { error }. */
function readBooking(raw, id) {
  if (!isObj(raw)) return { error: 'An add carries the booking.' };
  for (const k of Object.keys(raw)) {
    if (k === 'src') return { refuse: HAUL_WORDS };
    if (!BOOKING_FIELDS.includes(k)) return { error: `A booking has no field "${String(k).slice(0, 40)}".` };
  }
  if (raw.id !== undefined && raw.id !== null && raw.id !== id) return { error: 'The booking carries another id than the one named.' };
  if (!shortText(raw.resource, 120)) return { error: 'Name who or what is booked (resource).' };
  if (raw.kind !== 'emp' && raw.kind !== 'equip') return { error: 'kind is "emp" (a person) or "equip" (a machine).' };
  if (!shortText(raw.division, 40) || /[\u00a6:\s]/.test(raw.division)) return { error: 'Name the division of the job.' };
  if (!shortText(raw.jobId, 200)) return { error: 'Name the job (jobId).' };
  if (raw.jobName !== undefined && typeof raw.jobName !== 'string') return { error: 'jobName is text.' };
  if (raw.costCode !== undefined && raw.costCode !== null && (typeof raw.costCode !== 'string' || raw.costCode.length > 80)) return { error: 'costCode is text.' };
  if (raw.half !== undefined && typeof raw.half !== 'boolean') return { error: 'half is true or false.' };
  if (raw.op !== undefined && raw.op !== null && raw.op !== '') {
    if (raw.kind !== 'equip') return { error: 'Only a machine has an operator (op).' };
    if (!shortText(raw.op, 120)) return { error: 'op names the person who runs the machine.' };
  }
  if (raw.home !== undefined && raw.home !== null && raw.home !== '' && !shortText(raw.home, 40)) return { error: 'home names a division.' };
  const b = {
    id, resource: raw.resource.trim(), kind: raw.kind, division: raw.division, jobId: raw.jobId,
    jobName: text(raw.jobName).slice(0, 200), costCode: text(raw.costCode), half: raw.half === true,
  };
  if (raw.op) b.op = raw.op.trim();
  if (raw.home) b.home = raw.home;
  return { booking: b };
}

/** The fields a set changes; or { error }. */
function readFields(raw) {
  if (!isObj(raw) || !Object.keys(raw).length) return { error: 'A set carries the fields it changes.' };
  for (const k of Object.keys(raw)) {
    if (k === 'src' || k === 'id' || k === 'kind') return { error: `A booking's ${k} is not changed by a set.` };
    if (!SET_FIELDS.includes(k)) return { error: `A booking has no field "${String(k).slice(0, 40)}".` };
  }
  if (has(raw, 'resource') && !shortText(raw.resource, 120)) return { error: 'resource names who or what is booked.' };
  if (has(raw, 'division') && (!shortText(raw.division, 40) || /[\u00a6:\s]/.test(raw.division))) return { error: 'division names the division of the job.' };
  if (has(raw, 'jobId') && !shortText(raw.jobId, 200)) return { error: 'jobId names the job.' };
  for (const k of ['jobName', 'costCode', 'op', 'home']) {
    if (has(raw, k) && typeof raw[k] !== 'string') return { error: `${k} is text.` };
  }
  if (has(raw, 'costCode') && raw.costCode.length > 80) return { error: 'costCode is text.' };
  if (has(raw, 'half') && typeof raw.half !== 'boolean') return { error: 'half is true or false.' };
  return { fields: Object.assign({}, raw) };
}

/** A crew to add, or a crew's fields to set; or { error }. */
function readCrew(raw, partial) {
  if (!isObj(raw)) return { error: partial ? 'A set carries the fields it changes.' : 'An add carries the crew.' };
  for (const k of Object.keys(raw)) {
    if (!['id', 'name', 'members'].includes(k) || (partial && k === 'id')) return { error: `A crew has no field "${String(k).slice(0, 40)}" to change.` };
  }
  const out = {};
  if (!partial || has(raw, 'name')) {
    if (!shortText(raw.name, 120)) return { error: 'Give the crew a name.' };
    out.name = raw.name.trim();
  }
  if (!partial || has(raw, 'members')) {
    if (!Array.isArray(raw.members) || !raw.members.length || raw.members.length > 200) return { error: 'A crew has at least one person (members).' };
    const members = [];
    for (const m of raw.members) {
      if (!isObj(m) || !shortText(m.name, 120) || (m.kind !== undefined && m.kind !== 'emp' && m.kind !== 'equip')) {
        return { error: 'Each member is { name, kind: "emp" | "equip" }.' };
      }
      members.push({ name: m.name.trim(), kind: m.kind || 'emp' });
    }
    out.members = members;
  }
  if (partial && !Object.keys(out).length) return { error: 'A set carries the fields it changes.' };
  return { crew: out };
}

/** The site time or note key named, by its form; or null. */
function timeKeyForm(key) {
  if (typeof key !== 'string' || key.length > 300) return null;
  const m = TIME_KEY_RE.exec(key);
  if (!m) return null;
  return m[1] && m[1].startsWith('note') ? 'note' : 'time';
}
const escSeg = s => String(s).replace(/~/g, '~0').replace(/\//g, '~1');
const unescSeg = s => s.replace(/~1/g, '/').replace(/~0/g, '~');
const timePath = (date, key) => `${date}/${escSeg(key)}`;

// ── Who ────────────────────────────────────────────────────────────────────

/** Why this login may not make the change one at a time, or null (2.13, Q6). */
function levelRefusal(payload, what) {
  if (payload && payload.isPlatformAdmin) return null;
  const dr = payload && isObj(payload.divisionRoles) ? payload.divisionRoles : null;
  const role = dr ? dr.scheduler : null;
  if (what === 'crew') {
    return role && CREW_LEVELS.includes(role) ? null
      : 'Crews are changed one at a time by Scheduler level 3 and admin, so this was not saved.';
  }
  return role && BOOKING_LEVELS.includes(role) ? null
    : 'Bookings, times and notes are changed one at a time by Scheduler level 2 and up, so this was not saved.';
}

// ── The booking ops ────────────────────────────────────────────────────────

const dayOf = (got, date) => got.all.filter(x => x.group === date).map(x => x.entry).filter(isObj);

/** The facts, read once for the request when a rule needs them; a failed read is a 503. */
function factsReader(sql, co, deps) {
  let facts = null;
  return async () => {
    if (!facts) {
      const read = deps.readBookingFacts || require('../scheduler/board').readBookingFacts;
      facts = await read(sql, co, todayIn(OFFICE_TZ, deps.now ? deps.now() : new Date()));
    }
    const unread = (facts.unreadable || []).filter(w => FACT_READS.includes(w));
    if (unread.length) {
      console.warn(`[scheduler-entries] ${co}: not weighed, unread: ${unread.join(', ')}`);
      return { status: 503, body: FACTS_UNREAD };
    }
    return facts;
  };
}

function addMutate(req, ctxOpts, getFacts) {
  const { date } = req;
  return async (value, ctx) => {
    const got = E.listEntries(BOOKING, value);
    if (!got.ok) return { status: 409, body: E.UNREADABLE_SHAPE };
    const day = dayOf(got, date);
    const facts = await getFacts();
    if (facts.status) return facts;
    const named = onRoster(facts, req.booking);
    if (named.refusal) return named.refusal;
    const b = named.booking;
    const no = ruleRefusal(facts, b, date);
    if (no) return no;
    const place = oneADay(day, b);
    if (place.outcome === 'exists') {
      return { write: false, answer: { op: 'add', id: place.entry.id === undefined ? null : place.entry.id, outcome: 'exists' } };
    }
    const result = place.outcome === 'retagged' ? Object.assign({}, place.entry, { costCode: b.costCode }) : b;
    if (result.kind === 'equip' && result.op && !operatorInCell(day.filter(a => a !== place.entry), result)) {
      return refused(machineAloneWhy(result));
    }
    const warning = softOff(facts, b, date);
    const said = warning ? { warning } : {};
    if (place.outcome === 'retagged') {
      const id = place.entry.id;
      if (id === undefined || id === null || id === '') return { write: false, answer: { op: 'add', id: null, outcome: 'exists' } };
      const items = got.all.map(x => ({ entry: x.entry, group: x.group }));
      const at = items.findIndex(x => x.entry === place.entry);
      const before = { costCode: place.entry.costCode === undefined ? null : place.entry.costCode };
      const entry = Object.assign({}, place.entry, { costCode: b.costCode, _t: E.PH });
      // The machines they run on the old code go to the new one with them.
      const f = follow(items, date, place.entry, entry, ['costCode']);
      if (f.refusal) return f.refusal;
      items[at] = { entry, group: items[at].group };
      return {
        value: E.rebuild(BOOKING, value, items),
        notes: [{ id: String(id), op: 'set', before, after: { costCode: b.costCode } }].concat(f.notes),
        answer: Object.assign({ op: 'add', id, outcome: 'retagged', before, entry }, f.moved.length ? { moved: f.moved } : {}, said),
      };
    }
    const out = E.entryOpMutate(BOOKING, { op: 'add', id: b.id, entry: b, group: date }, ctxOpts)(value, ctx);
    if (out.status) return out;
    out.answer = Object.assign({ op: 'add', id: b.id, outcome: 'added', entry: out.answer.entry }, said);
    return out;
  };
}

function expectMiss(cur, expect, tier) {
  if (expect === undefined) return null;
  if (!cur) return { status: 409, body: E.GONE };
  if (E.printOf(BOOKING, cur.entry, tier) !== E.printOf(BOOKING, expect, tier)) {
    return { status: 409, body: { error: 'Conflict', detail: 'That entry was changed by someone else since it was read, so nothing was saved.', entry: cur.entry } };
  }
  return null;
}

function setMutate(req, ctxOpts, getFacts) {
  const { date, id } = req;
  return async (value) => {
    const got = E.listEntries(BOOKING, value);
    if (!got.ok) return { status: 409, body: E.UNREADABLE_SHAPE };
    const items = got.all.map(x => ({ id: x.id, entry: x.entry, group: x.group }));
    const at = items.findIndex(x => x.id === id);
    const cur = at >= 0 ? items[at] : null;
    const miss = expectMiss(cur, req.expect, ctxOpts.tier);
    if (miss) return miss;
    if (!cur) return { status: 409, body: E.GONE };
    if (cur.group !== date) return { status: 409, body: { error: 'Conflict', detail: OTHER_DAY, entry: cur.entry } };
    if (isHaul(cur.entry)) return refused(HAUL_WORDS);
    let fields = req.fields;
    if (has(fields, 'op') && fields.op && (cur.entry.kind || 'emp') !== 'equip') return invalid('Only a machine has an operator (op).');
    if (has(fields, 'division') && fields.division === 'trucking') return refused(HAUL_WORDS);
    let facts = null;
    if (PLACE_FIELDS.some(f => has(fields, f))) {
      facts = await getFacts();
      if (facts.status) return facts;
      // The roster's spelling, and a person the roster does not hold refused.
      fields = Object.assign({}, fields);
      if (has(fields, 'resource') && (cur.entry.kind || 'emp') !== 'equip' && Array.isArray(facts.people)) {
        const name = rosterSpelling(facts, fields.resource);
        if (!name) return refused(notOnRosterWhy(fields.resource));
        fields.resource = name;
      }
      if (has(fields, 'op') && fields.op) fields.op = rosterSpelling(facts, fields.op) || fields.op;
    }
    const next = Object.assign({}, cur.entry);
    const before = {}, after = {};
    for (const f of Object.keys(fields)) {
      if (sameValue(next[f], fields[f])) continue;
      before[f] = next[f] === undefined ? null : next[f];
      after[f] = fields[f];
      next[f] = fields[f];
    }
    if (!Object.keys(after).length) return { write: false, answer: { op: 'set', id, entry: cur.entry } };
    let said = {};
    const notes = [{ id, op: 'set', before, after }];
    let moved = [];
    if (PLACE_FIELDS.some(f => has(after, f))) {
      // Booked again, somewhere new: weighed as an add is (dropOnJobCell,
      // dropOnResCell), except that a second booking is refused, not merged.
      if (next.division === 'trucking') return refused(HAUL_WORDS);
      const no = ruleRefusal(facts, next, date);
      if (no) return no;
      const day = dayOf(got, date).filter(a => a !== cur.entry);
      if (['resource', 'op', 'division', 'jobId'].some(f => has(after, f)) && oneADay(day, next).outcome !== 'added') {
        return refused(`${next.resource} is already on that job that day`);
      }
      if (next.kind === 'equip' && next.op && !operatorInCell(day, next)) return refused(machineAloneWhy(next));
      const warning = has(after, 'resource') ? softOff(facts, next, date) : null;
      if (warning) said = { warning };
      // The machines the person runs there go with them, never left behind
      // with an operator who is not booked there.
      const f = follow(items, date, cur.entry, next, Object.keys(after));
      if (f.refusal) return f.refusal;
      moved = f.moved;
      notes.push(...f.notes);
    }
    next._t = E.PH;
    items[at] = { id, entry: next, group: cur.group };
    return {
      value: E.rebuild(BOOKING, value, items.map(x => ({ entry: x.entry, group: x.group }))),
      notes,
      answer: Object.assign({ op: 'set', id, entry: next }, moved.length ? { moved } : {}, said),
    };
  };
}

function removeMutate(req, ctxOpts) {
  const { date, id } = req;
  return async (value) => {
    const got = E.listEntries(BOOKING, value);
    if (!got.ok) return { status: 409, body: E.UNREADABLE_SHAPE };
    const items = got.all.map(x => ({ id: x.id, entry: x.entry, group: x.group }));
    const at = items.findIndex(x => x.id === id);
    const cur = at >= 0 ? items[at] : null;
    const miss = expectMiss(cur, req.expect, ctxOpts.tier);
    if (miss) return miss;
    if (!cur) return { status: 409, body: E.GONE };
    if (cur.group !== date) return { status: 409, body: { error: 'Conflict', detail: OTHER_DAY, entry: cur.entry } };
    if (isHaul(cur.entry)) return refused(HAUL_WORDS);
    const person = (cur.entry.kind || 'emp') === 'emp';
    // A machine never dangles with no operator after its driver is taken off
    // (removePersonAssignment): each paired one goes in the same write, with a
    // tombstone of its own that names the person it went with.
    const paired = person
      ? pairedWith(dayOf(got, date), cur.entry).filter(m => m !== cur.entry && E.idOf(BOOKING, m) !== null)
      : [];
    const pairedIds = paired.map(m => String(m.id));
    const gone = new Set([cur.entry].concat(paired));
    const tombs = [{ id, snapshot: Object.assign({ entry: cur.entry, group: cur.group }, person ? { paired: pairedIds } : {}), reason: 'deleted' }];
    for (const m of paired) tombs.push({ id: String(m.id), snapshot: { entry: m, group: cur.group, with: id }, reason: 'deleted' });
    return {
      value: E.rebuild(BOOKING, value, items.filter(x => !gone.has(x.entry)).map(x => ({ entry: x.entry, group: x.group }))),
      tombs,
      answer: Object.assign({ op: 'remove', id }, person ? { paired: pairedIds } : {}),
    };
  };
}

function restoreMutate(req, ctxOpts, askedIds, getFacts) {
  const { id } = req;
  const who = ctxOpts.who;
  return async (value, ctx) => {
    const got = E.listEntries(BOOKING, value);
    if (!got.ok) return { status: 409, body: E.UNREADABLE_SHAPE };
    const items = got.all.map(x => ({ id: x.id, entry: x.entry, group: x.group }));
    const live = new Set(items.map(x => x.id).filter(x => x !== null));
    if (live.has(id)) return { status: 409, body: E.ALREADY_THERE };
    const tomb = ctx.tombs.get(id);
    if (!tomb) return { status: 409, body: E.GONE };
    if (tomb.by !== who || !(Number(tomb.age_ms) < E.UNDO_HOURS * 3600 * 1000)) return { status: 409, body: E.NOT_YOURS };
    const snap = isObj(tomb.snapshot) && has(tomb.snapshot, 'entry') ? tomb.snapshot : { entry: tomb.snapshot, group: null };
    if (!isObj(snap.entry) || typeof snap.group !== 'string' || !validDate(snap.group)) return { status: 409, body: E.REFUSED };
    if (isHaul(snap.entry)) return refused(HAUL_WORDS);
    const paired = Array.isArray(snap.paired) ? snap.paired.map(String) : [];
    // Its tombstone changed since this request read it (another remove):
    // nothing is put back half-way.
    if (paired.some(p => !askedIds.includes(p))) return { status: 409, body: E.REFUSED };
    // Booked on that job that day again since: one a day still holds.
    const day = items.filter(x => x.group === snap.group).map(x => x.entry).filter(isObj);
    if (oneADay(day, snap.entry).outcome !== 'added') return refused(`${snap.entry.resource} is already on that job that day`);
    // Put back is booked again: not for someone kept off the Scheduler or
    // approved off that whole day since, and a machine only where its
    // operator is booked now (a page's Ctrl+Z is a whole save, never weighed).
    const facts = await getFacts();
    if (facts.status) return facts;
    const no = ruleRefusal(facts, snap.entry, snap.group);
    if (no) return no;
    if (snap.entry.kind === 'equip' && snap.entry.op && !operatorInCell(day, snap.entry)) return refused(machineAloneWhy(snap.entry));
    const entry = Object.assign({}, snap.entry, { _r: E.PH, _t: E.PH });
    const back = [{ entry, group: snap.group }];
    const lifts = [id];
    const withIt = [];
    for (const p of paired) {
      const t = ctx.tombs.get(p);
      if (!t || live.has(p)) continue;
      const s = t.snapshot;
      if (!isObj(s) || s.with !== id || !isObj(s.entry) || s.group !== snap.group) continue;
      if (oneADay(day.concat(back.map(x => x.entry)), s.entry).outcome !== 'added') continue;
      if (ruleRefusal(facts, s.entry, s.group)) continue;
      back.push({ entry: Object.assign({}, s.entry, { _r: E.PH, _t: E.PH }), group: s.group });
      lifts.push(p);
      withIt.push(p);
    }
    const answer = { op: 'restore', id, entry };
    if (has(snap, 'paired')) answer.paired = withIt;
    const warning = softOff(facts, snap.entry, snap.group);
    if (warning) answer.warning = warning;
    return {
      value: E.rebuild(BOOKING, value, items.map(x => ({ entry: x.entry, group: x.group })).concat(back)),
      lifts,
      answer,
    };
  };
}

async function bookingOp(sql, scopedKey, body, opts, deps) {
  const { co } = opts;
  const op = body.op;
  if (op !== 'restore' && !validDate(body.date)) return invalid('Name the day (date, YYYY-MM-DD).');
  if (op === 'restore' && body.date !== undefined && !validDate(body.date)) return invalid('date is YYYY-MM-DD.');
  const ctxOpts = { who: opts.who, tier: opts.tier, via: opts.via };
  const run = (mutate, ids) => E.casBlob(sql, scopedKey, mutate, {
    store: BOOKING, mode: 'op', rid: opts.rid, print: opts.print, who: opts.who, userId: opts.userId, tier: opts.tier, ids,
  });
  const getFacts = factsReader(sql, co, deps);
  if (op === 'add') {
    const given = body.id !== undefined && body.id !== null && body.id !== '' ? body.id
      : isObj(body.booking) && body.booking.id ? body.booking.id : null;
    if (typeof given === 'string' && given.startsWith(`tk${HAUL_ID}`)) return refused(HAUL_WORDS);
    if (given !== null && (typeof given !== 'string' || !ID_RE.test(given))) return invalid('id is up to 80 letters, digits and . _ : -');
    const id = given || newId('s');
    const read = readBooking(body.booking, id);
    if (read.refuse) return refused(read.refuse);
    if (read.error) return invalid(read.error);
    // A booking on a trucking job is a haul on the page (stampHaul): the
    // dispatch board's (Q12).
    if (read.booking.division === 'trucking') return refused(HAUL_WORDS);
    return run(addMutate({ date: body.date, booking: read.booking }, ctxOpts, getFacts), [id]);
  }
  if (typeof body.id !== 'string' || !body.id || body.id.length > 200) return invalid('Name the booking (id).');
  if (body.expect !== undefined && !isObj(body.expect)) return invalid('expect is the booking as it was read.');
  if (op === 'set') {
    const read = readFields(body.fields);
    if (read.error) return invalid(read.error);
    return run(setMutate({ date: body.date, id: body.id, fields: read.fields, expect: body.expect }, ctxOpts, getFacts), [body.id]);
  }
  if (op === 'remove') return run(removeMutate({ date: body.date, id: body.id, expect: body.expect }, ctxOpts), [body.id]);
  // A restore: the machines that went with a person come back with them, so
  // their tombstones are read too.
  const [row] = await sql`
    SELECT snapshot FROM record_tombstones
     WHERE company_code = ${co} AND kind = ${BOOKING.kind} AND scope = ${ASSIGN_KEY} AND record_id = ${body.id}`;
  const snap = row && isObj(row.snapshot) ? row.snapshot : {};
  const paired = Array.isArray(snap.paired) ? snap.paired.map(String).slice(0, 200) : [];
  const ids = [body.id].concat(paired);
  return run(restoreMutate({ id: body.id }, ctxOpts, ids, getFacts), ids);
}

/** `_l` on every booking of the value, as the bookings' own writes put it (blob-entries stampLatest). */
function stampBookings(value) {
  const got = E.listEntries(BOOKING, value);
  if (!got.ok || !isObj(value.assignments)) return value;
  return E.rebuild(BOOKING, value, got.all.map(x => ({ entry: isObj(x.entry) ? Object.assign({}, x.entry, { _l: E.PH }) : x.entry, group: x.group })));
}

async function timeOp(sql, scopedKey, body, opts) {
  const op = body.op;
  if (!validDate(body.date)) return invalid('Name the day (date, YYYY-MM-DD).');
  const form = timeKeyForm(body.key);
  const isNote = op.startsWith('note-');
  if (!form) return invalid('key is a site time (division::jobId), a shop time (shop¦division::jobId) or a note line (note¦, note2¦ or note3¦ before division::jobId).');
  if (isNote !== (form === 'note')) return invalid(isNote ? 'A note is set on a note line\'s key (note¦, note2¦ or note3¦).' : 'A time is set on a site or shop time\'s key.');
  if (body.expect !== undefined && body.expect !== null && typeof body.expect !== 'string') return invalid('expect is the value as it was read.');
  const setting = op.endsWith('-set');
  let value;
  if (setting) {
    if (isNote) {
      value = cleanNote(body.value);
      if (!value) return invalid('A note-set carries the line\'s text; take a line off with note-clear.');
    } else {
      if (typeof body.value !== 'string' || !TIME_RE.test(body.value)) return invalid('A time is HH:MM.');
      value = body.value;
    }
  }
  const req = { op: setting ? 'set' : 'clear', path: timePath(body.date, body.key), value };
  if (body.expect !== undefined) req.expect = body.expect === '' ? null : body.expect;
  // The engine's op on the times, and `_l` moved on every booking as any
  // write of the value moves it: a copy holding them read this write.
  const op1 = E.scalarOpMutate(TIME, req, { who: opts.who, tier: opts.tier });
  const mutate = async (value, ctx) => {
    const out = await op1(value, ctx);
    if (out && !out.status && out.write !== false && isObj(out.value)) out.value = stampBookings(out.value);
    return out;
  };
  const out = await E.casBlob(sql, scopedKey, mutate, {
    store: TIME, mode: 'op', ids: [], rid: opts.rid, print: opts.print === undefined ? opsPrint([req]) : opts.print,
    who: opts.who, userId: opts.userId, tier: opts.tier,
  });
  if (out.status === 200 && isObj(out.body)) out.body = Object.assign({}, out.body, { op, date: body.date, key: body.key });
  return out;
}

async function crewOp(sql, scopedKey, body, opts) {
  const op = body.op;
  const runOpts = { rid: opts.rid, print: opts.print, who: opts.who, userId: opts.userId, tier: opts.tier };
  if (body.expect !== undefined && !isObj(body.expect)) return invalid('expect is the crew as it was read.');
  if (op === 'add') {
    const given = body.id !== undefined && body.id !== null && body.id !== '' ? body.id
      : isObj(body.crew) && body.crew.id ? body.crew.id : null;
    if (given !== null && (typeof given !== 'string' || !ID_RE.test(given))) return invalid('id is up to 80 letters, digits and . _ : -');
    if (isObj(body.crew) && body.crew.id && given !== body.crew.id) return invalid('The crew carries another id than the one named.');
    const read = readCrew(body.crew, false);
    if (read.error) return invalid(read.error);
    const id = given || newId('c');
    return E.runOp(sql, scopedKey, CREW, { op: 'add', id, entry: Object.assign({ id }, read.crew) }, runOpts);
  }
  if (typeof body.id !== 'string' || !body.id || body.id.length > 200) return invalid('Name the crew (id).');
  if (op === 'set') {
    const read = readCrew(body.fields, true);
    if (read.error) return invalid(read.error);
    return E.runOp(sql, scopedKey, CREW, { op: 'set', id: body.id, fields: read.crew, expect: body.expect }, runOpts);
  }
  return E.runOp(sql, scopedKey, CREW, { op, id: body.id, expect: op === 'remove' ? body.expect : undefined }, runOpts);
}

/**
 * POST /api/data/fct_scheduler_assignments and /fct_scheduler_crews: one
 * change, on the version read. `deps` (tests): { readBookingFacts, now }.
 */
async function handlePost(sql, req, res, payload, key, scopedKey, deps = {}) {
  noStore(res);
  const body = req && req.body;
  const isCrew = key === CREWS_KEY;
  if (!isObj(body)) return res.status(400).json(invalid('Send one change: an object with its op.').body);
  const ops = isCrew ? CREW_OPS : BOOKING_OPS;
  if (!ops.includes(body.op)) return res.status(400).json(invalid(`op is one of ${ops.join(', ')}.`).body);
  const words = levelRefusal(payload, isCrew ? 'crew' : 'booking');
  if (words) {
    console.warn(`[scheduler-entries] refused ${body.op} on ${key}: user ${payload && (payload.username || payload.userId)}`);
    return res.status(403).json({ error: 'Refused', detail: words });
  }
  const rid = body.rid === undefined || body.rid === null || body.rid === '' ? null : body.rid;
  if (rid !== null && (typeof rid !== 'string' || !RID_RE.test(rid))) return res.status(400).json(invalid('rid is up to 80 letters, digits and . _ : -').body);
  // A card's rid is the card's own: from a page it would file the page's
  // write as the card's (N6).
  if (rid !== null && MATHIS_RID_RE.test(rid) && !(req && req[MATHIS_CALL] === true)) {
    console.warn(`[scheduler-entries] refused ${key}: a Mathis card's rid sent by a page (user ${payload && (payload.username || payload.userId)})`);
    return res.status(400).json(invalid('rid must not begin "mathis.": those are a Mathis card\'s own.').body);
  }
  const asked = Object.assign({}, body);
  delete asked.rid;
  const opts = {
    co: payload.companyCode, rid, print: opsPrint([asked]),
    who: String((payload && payload.username) || '') || null,
    userId: payload && Number.isInteger(payload.userId) ? payload.userId : null,
    tier: levelFor(payload, 'scheduler'),
  };
  try {
    const out = isCrew ? await crewOp(sql, scopedKey, body, opts)
      : body.op.startsWith('time-') || body.op.startsWith('note-') ? await timeOp(sql, scopedKey, body, opts)
        : await bookingOp(sql, scopedKey, body, opts, deps);
    return res.status(out.status).json(out.body);
  } catch (err) {
    console.error('[scheduler-entries] POST', key, err.message);
    return res.status(503).json(E.UNAVAILABLE);
  }
}

// ── The page's whole saves ─────────────────────────────────────────────────

/** The site time and note changes made one at a time in the last 48 hours (sched_time_was). */
async function readTimeNotes(sql, co) {
  const prefix = `${ASSIGN_KEY}@`;
  const rows = await sql`
    SELECT record_id AS id, via, snapshot FROM record_tombstones
     WHERE company_code = ${co} AND kind = ${TIME.wasKind}
       AND left(scope, char_length(${prefix}::text)) = ${prefix}::text
       AND deleted_at > clock_timestamp() - interval '48 hours'
     ORDER BY deleted_at, record_id`;
  return rows.map(r => ({ id: r.id, via: r.via, snapshot: r.snapshot }));
}

const assignShapeOk = v => isObj(v) && E.listEntries(BOOKING, v).ok && (v.siteTimes === undefined || v.siteTimes === null || isObj(v.siteTimes));
const crewsShapeOk = v => isObj(v) && E.listEntries(CREW, v).ok;

/**
 * How a whole save's copy is weighed: the version the page says it read
 * (`read`: a version stored at that time or before, never a later one), and
 * an entry the copy holds because this login added it is no proof of a
 * read (blob-entries markerOf).
 */
const wholeCtx = (opts, ctx) => ({
  who: opts.who, tier: opts.tier, tombs: ctx.tombs, notes: ctx.notes, horizon: ctx.horizon, readVersion: ctx.version,
  read: opts.read && ctx.version && !E.later(opts.read, ctx.version) ? opts.read : null, ownAddsUnread: true,
});
/**
 * The site time and note changes made one at a time that a copy has not
 * read: those since its read (all of the last 48 hours where it names none).
 * From a page that does not say what it read (build 0), a clear of a path
 * the stored value still lacks stands whatever its bookings' stamps say:
 * such a page puts its cached times back over what it reads, so its copy
 * can hold a cleared time it never saw cleared. Build 1 says what it read
 * and drops the cleared ones from its cache (goneTimes): a time it sets
 * there after reading the clear is its own.
 */
function unreadTimeNotes(notes, marker, stored, readSent) {
  if (marker.kind === 'none') return notes;
  const flat = E.flatten(isObj(stored) && isObj(stored.siteTimes) ? stored.siteTimes : {});
  return notes.filter(n => {
    const snap = isObj(n.snapshot) ? n.snapshot : {};
    if (E.later(snap.version, marker.at)) return true;
    if (readSent) return false;
    const cleared = snap.after === null || snap.after === undefined || snap.after === '';
    return cleared && !has(flat, n.id);
  });
}

/** The bookings by id and the times by path, in one write under the sched_booking kinds (N4, N5). */
function assignWholeMutate(sql, co, copy, opts) {
  return async (value, ctx) => {
    if (value !== null && !assignShapeOk(value)) {
      // Stored in a form the merge cannot read: the save is taken as it
      // always was, rather than the board being locked out of saving.
      console.warn(`[scheduler-entries] ${co}:${ASSIGN_KEY} stored unreadable; the save is taken whole`);
      return { value: copy, answer: {} };
    }
    const mb = E.mergeEntries(BOOKING, value, copy, wholeCtx(opts, ctx));
    // A time or note the page changed after reading an op's change of it is
    // the page's: only what it has not read is weighed against it.
    const mt = E.mergeScalars(TIME, value, copy, { notes: unreadTimeNotes(await readTimeNotes(sql, co), mb.marker, value, !!wholeCtx(opts, ctx).read) });
    const merged = Object.assign({}, mb.value);
    const times = isObj(mt.value) && isObj(mt.value.siteTimes) ? mt.value.siteTimes : {};
    if (has(copy, 'siteTimes') || Object.keys(times).length) merged.siteTimes = times;
    else delete merged.siteTimes;
    const answer = mb.deleted.length ? { deleted: mb.deleted } : {};
    const tombs = mb.tombs, lifts = mb.lifts;
    const notes = mb.notes.concat(mt.notes), rejects = mb.rejects.concat(mt.rejects);
    // The engine's flags do not see entries without an id, which follow the
    // copy (N8): what is written is weighed whole as well.
    if (!mb.changed && !mt.changed && sameValue(value, merged) && !tombs.length && !lifts.length && !notes.length && !rejects.length) {
      return { write: false, answer };
    }
    return { value: merged, tombs, lifts, notes, rejects, answer };
  };
}

function crewsWholeMutate(co, copy, opts) {
  return (value, ctx) => {
    if (value !== null && !crewsShapeOk(value)) {
      console.warn(`[scheduler-entries] ${co}:${CREWS_KEY} stored unreadable; the save is taken whole`);
      return { value: copy, answer: {} };
    }
    const m = E.mergeEntries(CREW, value, copy, wholeCtx(opts, ctx));
    const answer = m.deleted.length ? { deleted: m.deleted } : {};
    if (!m.changed && sameValue(value, m.value) && !m.tombs.length && !m.lifts.length && !m.notes.length && !m.rejects.length) {
      return { write: false, answer };
    }
    return { value: m.value, tombs: m.tombs, lifts: m.lifts, notes: m.notes, rejects: m.rejects, answer };
  };
}

/**
 * PUT of either key, after the wipe guard ([key].js): the page's copy merged
 * onto what is stored, under the engine as a whole save (never Busy).
 * Answered {ok:true}, plus `deleted` (the ids set aside) where any was.
 */
async function saveWhole(sql, req, res, payload, key, scopedKey, value) {
  const isCrew = key === CREWS_KEY;
  if (!(isCrew ? crewsShapeOk(value) : assignShapeOk(value))) {
    return res.status(400).json({ error: 'Invalid', detail: `This save is not of the shape of ${isCrew ? 'the Scheduler\'s crews' : 'the Scheduler\'s bookings'}, so nothing was saved.` });
  }
  const co = payload.companyCode;
  // The version the page read (the `updated_at` of its last read of the key,
  // beside the value; build 1 sends it). Anything else is no read.
  const sent = req && isObj(req.body) ? req.body.read : undefined;
  const opts = {
    who: String((payload && payload.username) || '') || null,
    userId: payload && Number.isInteger(payload.userId) ? payload.userId : null,
    tier: levelFor(payload, 'scheduler'),
    read: E.canonVersion(sent),
  };
  const store = isCrew ? CREW : BOOKING;
  const ids = E.listEntries(store, value).list.map(x => x.id);
  const mutate = isCrew ? crewsWholeMutate(co, value, opts) : assignWholeMutate(sql, co, value, opts);
  const out = await E.casBlob(sql, scopedKey, mutate, { store, mode: 'whole', ids, notes: true, who: opts.who, userId: opts.userId, tier: opts.tier });
  if (out.status !== 200) return res.status(out.status).json(out.body);
  const deleted = out.body && Array.isArray(out.body.deleted) && out.body.deleted.length ? { deleted: out.body.deleted } : {};
  return res.json(Object.assign({ ok: true }, deleted));
}

/**
 * What a reader of either key is sent: the bookings and crews as stored, less
 * the stamps that say who added an entry and when (_c _t _r _a _ab), which no
 * page shows. `_l`, the version the entry was read at, stays: a page that
 * keeps it hands it back with its next save, for the merge.
 */
const HIDDEN_STAMPS = Object.freeze(['_c', '_t', '_r', '_a', '_ab']);
function forReader(key, value) {
  const store = key === CREWS_KEY ? CREW : key === ASSIGN_KEY ? BOOKING : null;
  if (!store || !isObj(value)) return value;
  const got = E.listEntries(store, value);
  if (!got.ok) return value;
  const shown = e => {
    if (!isObj(e) || !HIDDEN_STAMPS.some(k => has(e, k))) return e;
    const o = Object.assign({}, e);
    for (const k of HIDDEN_STAMPS) delete o[k];
    return o;
  };
  return E.rebuild(store, value, got.all.map(x => ({ entry: shown(x.entry), group: x.group })));
}

/** A partial update of either key: refused (Q13); the page never sends one. */
function refusePatch(res) {
  return res.status(400).json({ error: 'The crew Scheduler\'s bookings and crews are saved whole or changed one at a time, not by a partial update.' });
}

// ── What was deleted, for the board ────────────────────────────────────────

/**
 * The board's lists of what was deleted (api/scheduler/board.js): the
 * bookings and crews deleted in the last 30 days, by any writer, and the
 * site times and notes whose last change one at a time, in the last 48
 * hours, cleared them. Throws on a failed read (the board fails soft).
 */
async function readGone(sql, co) {
  const prefix = `${ASSIGN_KEY}@`;
  const rows = await sql`
    SELECT kind, record_id, via, snapshot FROM record_tombstones
     WHERE company_code = ${co}
       AND ((kind = ${BOOKING.kind} AND scope = ${ASSIGN_KEY} AND deleted_at > clock_timestamp() - interval '30 days')
         OR (kind = ${CREW.kind} AND scope = ${CREWS_KEY} AND deleted_at > clock_timestamp() - interval '30 days')
         OR (kind = ${TIME.wasKind} AND left(scope, char_length(${prefix}::text)) = ${prefix}::text
             AND deleted_at > clock_timestamp() - interval '48 hours'))
     ORDER BY deleted_at, record_id`;
  const goneBookings = [], goneCrews = [];
  const lastTime = new Map();
  for (const r of rows) {
    if (r.kind === BOOKING.kind) goneBookings.push(r.record_id);
    else if (r.kind === CREW.kind) goneCrews.push(r.record_id);
    else lastTime.set(r.record_id, r);
  }
  const goneTimes = [];
  for (const [path, r] of lastTime) {
    const after = isObj(r.snapshot) ? r.snapshot.after : null;
    if (!(after === null || after === undefined || after === '')) continue;
    if (r.via !== E.VIA.op && r.via !== E.VIA.mathis) continue;
    const cut = path.indexOf('/');
    if (cut <= 0) continue;
    goneTimes.push({ date: path.slice(0, cut), key: unescSeg(path.slice(cut + 1)) });
  }
  return { goneBookings, goneCrews, goneTimes };
}

module.exports = {
  ASSIGN_KEY, CREWS_KEY, isSchedulerKey, BOOKING, TIME, CREW, OFFICE_TZ, FACT_READS,
  handlePost, saveWhole, refusePatch, readGone, levelRefusal, forReader,
  // The page's rules, for scripts/test-scheduler-rules-parity.js.
  rules: { shortDate, offDayText, keptOff, keptOffBooking, isBlockedOff, isHaul, oneADay, operatorInCell, pairedWith, cleanNote, timeKeyForm, ruleRefusal, softOff },
};
