'use strict';
/**
 * Payroll's paths on timesheet entries (PR 3, G4), each written by the
 * Timesheet's own handler (api/timesheet-entries.js), in-process as the
 * confirming login:
 *
 *   payroll.edit-entry     PUT  ?id=  a filed entry, whole, with expectUpdatedAt (an approver)
 *   payroll.lunch-holder   POST ?action=lunch_holder&id=  { holder_id }  which job of a day
 *                          carries the lunch break (the login's own whole-day draft, or an approver)
 *   payroll.refresh-rates  POST ?action=refresh-rates&from=&to=[&division=]  (an approver; the
 *                          card from the same call with dry=1, counts only)
 *   coding.precode         POST ?action=precode&id=  { split, travel_hours }, with expectUpdatedAt  (a coder or an approver)
 *   coding.send            POST ?action=send&id=  { to }  (a coder, a day naming him; or an approver)
 *
 * Who: auth.payrollAccess, as the handler: canApprove for an entry's edit, the
 * lunch on a filed day and the refresh; canCode for the coding, with the
 * coder's crew scope the handler asks of readCrewDays (the list a coder's
 * cards are drawn from is ?scope=crew itself). Filed under 'payroll', but a
 * login's own whole-day draft's lunch under 'timesheet'. No card carries a
 * pay rate or a labor dollar: a coder's least of all, and the refresh shows
 * counts only.
 */

const R = require('../resolve');
const { invoke } = require('../invoke');
const C = require('./common');
const T = require('./timesheet');

const H = T.helpers;
const { txt } = C;
const { OWN, PAYROLL, HANDLER, S, NUM, DATE, JOB, ENTRY } = T;
const EMPLOYEE = S(120, 'The employee whose entry it is, by name or login as typed, or a choice\'s text from an earlier question.');

const TOOLS = [
  {
    name: 'propose_payroll_entry_change',
    kind: 'payroll.edit-entry',
    family: 'payroll',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    home: PAYROLL,
    description: 'Prepare a payroll approver\'s change to an employee\'s submitted or approved timesheet entry (its times, job, lunch, drive, supervisor, notes or time off), as Payroll\'s Edit, for the user to confirm. Payroll approvers only.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { employee: EMPLOYEE, date: DATE, job: JOB, entry: ENTRY,
        set: { type: 'object', additionalProperties: false, properties: T.SET_PROPS, description: 'Only the fields the user asked to change.' }, clear: T.CLEAR },
    }),
  },
  {
    name: 'propose_lunch_break_move',
    kind: 'payroll.lunch-holder',
    family: 'timesheet',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    homes: [OWN, PAYROLL],
    description: 'Prepare moving a day\'s lunch break to another job of the same day, or taking it off the day, for the user to confirm: the user\'s own day while it is all still a draft, or (a payroll approver) an employee\'s filed day.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        employee: S(120, 'Whose day, by name or login as typed. Leave out for the user\'s own day.'),
        date: DATE,
        job: S(200, 'The job that should carry the lunch break, as the user named it.'),
        entry: ENTRY,
        none: { type: 'boolean', description: 'true: no lunch break that day at all.' },
      },
    }),
  },
  {
    name: 'propose_rate_refresh',
    kind: 'payroll.refresh-rates',
    family: 'payroll',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    home: PAYROLL,
    description: 'Prepare Payroll\'s "Refresh rates" for approved days between two dates (the cost rows re-priced from today\'s rosters and equipment rates), for the user to confirm. The card shows counts only. Payroll approvers only.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        from: S(40, 'The first day, as typed.'),
        to: S(40, 'The last day, as typed.'),
        division: S(40, 'One division only (Turf, Paving, Kiewit Pinetree, Kiewit Mansio), as typed. Leave out for every division.'),
      },
    }),
  },
  {
    name: 'propose_precode',
    kind: 'coding.precode',
    family: 'payroll',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    home: PAYROLL,
    description: 'Prepare pre-coding a submitted day (the cost codes and sub codes its hours go to, on the day\'s own job), as the Coding page does, for the user to confirm. A coder codes days on his crew; an approver any submitted day.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        employee: EMPLOYEE, date: DATE, job: JOB, entry: ENTRY,
        rows: { type: 'array', maxItems: 20, description: 'The rows, as typed: each a cost code and sub code with its hours.',
          items: { type: 'object', additionalProperties: false, properties: {
            cost_code: S(60, 'The cost code, as typed.'),
            sub_code: S(60, 'The sub code, as typed.'),
            hours: NUM('The labor hours on this row, as typed.'),
            travel: { type: 'boolean', description: 'true when this row is the drive.' },
            equipment: S(120, 'A machine on this row, as typed.'),
            equip_hours: NUM('The machine\'s hours, as typed.'),
          }, required: ['hours'] } },
        travel_hours: NUM('The drive the day is coded with, when the user gave one different from the timesheet\'s.'),
      },
    }),
  },
  {
    name: 'propose_send_for_approval',
    kind: 'coding.send',
    family: 'payroll',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    home: PAYROLL,
    description: 'Prepare sending a coded day on to the supervisor who approves it (the Coding page\'s Send), for the user to confirm. A coder sends only a day that names him.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { employee: EMPLOYEE, date: DATE, job: JOB, entry: ENTRY, to: S(120, 'The approver to send it to, by name as typed.') },
    }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

const no = reason => ({ ok: false, tier: 'none', reason });

function approverPolicy(what) {
  return (authz, division) => {
    if (!authz) return no('Your access could not be verified.');
    if (division !== PAYROLL) return no(`${H.cap(what)} is Payroll's.`);
    const t = T.payrollTier(authz);
    if (t === 'approver' || t === 'platform') return { ok: true, tier: t };
    if (t === 'coder') return no(`Only a payroll approver can change ${what}. A coder codes days and sends them on.`);
    return no('You do not have access to Payroll.');
  };
}
const editPolicy = approverPolicy('a filed timesheet entry');
const refreshPolicy = approverPolicy('the rates on approved days');
const filedLunchPolicy = approverPolicy('the lunch break on a filed day');

/** Coding (precode, send): canCode, a coder or an approver; the crew scope is the handler's and the list's. */
function coderPolicy(authz, division) {
  if (!authz) return no('Your access could not be verified.');
  if (division !== PAYROLL) return no('Coding a day is Payroll\'s.');
  const t = T.payrollTier(authz);
  if (t === 'none') return no('You do not have access to Payroll.');
  return { ok: true, tier: t };
}

/** The lunch on one's own whole-day draft (the Timesheet), or on a filed day (an approver). */
function lunchPolicy(authz, division) {
  if (division === OWN) return T.ownPolicy(authz, division);
  return filedLunchPolicy(authz, division);
}

// ── Reading ─────────────────────────────────────────────────────────────────

/** The filed entries an approver reads on Payroll (?scope=all, submitted and approved). */
function listFiled(ctx, range) {
  return H.listEntries(ctx, { scope: 'all', status: 'submitted_approved', from: range.from, to: range.to });
}

/** The submitted days a login may code: a coder's crew (?scope=crew), or every one for an approver. */
async function codingList(ctx, authz, range) {
  const coder = T.payrollTier(authz) === 'coder';
  const r = await H.listEntries(ctx, coder ? { scope: 'crew', from: range.from, to: range.to }
    : { scope: 'all', status: 'submitted', from: range.from, to: range.to });
  if (r.error) return r;
  return { coder, list: r.list.filter(e => e.status === 'submitted' && e.entry_type === 'daily' && T.AUTO_INJECT.includes(e.division) && e.job_id) };
}

/** The employee the user named, among those with entries on the list; else a question. */
function pickEmployee(b, list, text, kind) {
  const P = C.preview();
  const people = [...new Set(list.map(e => e.username).filter(Boolean))].sort().map(u => ({ username: u }));
  if (!people.length) return { out: { error: 'No entry on that day is open to you. Nothing was prepared.' } };
  if (!H.clean(text)) return { out: H.needsOut(P, kind, PAYROLL, 'employee', 'Whose entry?', people.map(p => p.username)) };
  const pick = C.pickNamed(b, people, text, { names: p => [p.username, p.username.split(/[._-]/)[0]], label: p => p.username, what: 'employee', where: 'with an entry on that day' });
  if (!pick.hit) return { out: H.needsOut(P, kind, PAYROLL, 'employee', pick.question, pick.choices.map(p => p.username)) };
  return { username: pick.hit.username };
}

const withName = e => `${e.username} ${H.entryLabel(e)}`;

// ── payroll.edit-entry ──────────────────────────────────────────────────────

async function buildPayrollEdit(b, input, preset) {
  const kind = 'payroll.edit-entry';
  const pol = editPolicy(b.authz, PAYROLL);
  if (!pol.ok) return { refused: pol.reason, kind, division: PAYROLL };
  let cur, raw, siblings = [];
  if (preset) ({ entry: cur, raw } = preset);
  else {
    const range = H.rangeOf(b, input || {});
    if (range.error) return { error: range.error };
    const all = await listFiled(b.ctx, range);
    if (all.error) return { error: all.error };
    const who = pickEmployee(b, all.list, input.employee, kind);
    if (!who.username) return who.out;
    siblings = all.list.filter(e => e.username === who.username);
    const p = H.pickEntry(b, siblings, input, { kind, division: PAYROLL, what: 'entry', label: withName });
    if (!p.entry) return p.out;
    const now = await H.readRow(b.sql, b.co, p.entry.id);
    if (!now) return { error: `${withName(p.entry)} is gone. Nothing was prepared.` };
    cur = now.entry; raw = now.raw;
  }
  if (!['submitted', 'approved'].includes(cur.status)) return { refused: `${withName(cur)} is not filed: a draft is its owner's to change.`, kind, division: PAYROLL };
  // The handler's 409: an approved day's cost rows were derived from its hours.
  if (cur.status === 'approved' && await H.injectedOf(b.sql, b.co, raw)) {
    return { refused: `${withName(cur)} is approved and has cost tracking rows posted from it. Un-approve it on Payroll first, change it, then approve it again with a fresh split.`, kind, division: PAYROLL };
  }
  const saved = `Saved on ${cur.username}'s entry, as Payroll's Edit saves it (an admin edit in the audit log); it stays ${cur.status}`;
  return H.editCard(b, { kind, division: PAYROLL, cur, raw, input, want: preset && preset.want, siblings, employee: cur.username,
    title: `Change ${cur.username}'s entry \u00b7 ${H.dayText(cur.work_date)}`,
    effects: x => payrollEffects(b, x, saved),
    afterwards: [saved, 'Undo (payroll approvers, for 24 hours, while the entry is unchanged) puts it back as it was'] });
}

/**
 * What the handler's PUT does to a filed day beside the fields the card
 * shows, worked out from the same before and after as the handler works it
 * out: a day moved to another date, job, division or type drops the codes
 * proposed for it and its send; a new supervisor drops the send; a new drive
 * drops a drive the coder proposed; the codes no longer adding up to the
 * day's hours; and the person's vacation hours for the year.
 */
async function payrollEffects(b, { cur, before, after, data }, saved) {
  const notes = [], warnings = [];
  const moved = before.entry_type !== after.entry_type || before.division !== after.division || before.job_id !== after.job_id
    || before.work_date !== after.work_date;
  const readdressed = (Number(after.supervisor_id) || null) !== (Number(before.supervisor_id) || null)
    || H.lower(after.supervisor_name) !== H.lower(before.supervisor_name);
  const coded = Array.isArray(cur.proposed_split) && cur.proposed_split.length > 0;
  const by = cur.coded_by_name ? ` ${cur.coded_by_name}` : '';
  let dropped = false;
  if (moved && coded) {
    notes.push(`The codes${by} proposed for the day are dropped: the change moves it to another day, job or division, as Payroll's Edit drops them.`);
    dropped = true;
  }
  if (cur.sent_at && (moved || readdressed)) {
    notes.push(`It is no longer marked sent to ${cur.supervisor_name || 'its supervisor'}${cur.sent_by_name ? ` (sent by ${cur.sent_by_name})` : ''}: `
      + `${moved ? 'the day it was sent as moves' : 'a new supervisor takes the day back'}, as Payroll's Edit does.`);
    dropped = true;
  }
  const travel = data && data.travel_hours != null ? Number(data.travel_hours) : null;
  const pt = cur.proposed_travel_hours;
  const ptAfter = moved ? null : (pt != null && travel !== Number(pt) ? null : pt);
  if (pt != null && ptAfter == null) {
    notes.push(`The drive${by} proposed (${H.hoursText(pt)}) is dropped, as Payroll's Edit drops it: ${moved ? 'the day moves' : 'the drive saved with this change is the day\'s'}.`);
    dropped = true;
  }
  if (coded && !moved && cur.coded_for_hours != null && after.entry_type === 'daily') {
    const comes = H.r2((Number(after.computed_hours) || 0) + (ptAfter == null ? (travel || 0) : Number(ptAfter)));
    if (Math.abs(comes - Number(cur.coded_for_hours)) > 0.001) {
      warnings.push(`The codes on the day were made for ${H.hoursText(cur.coded_for_hours)}, and after this change the day comes to ${H.hoursText(comes)}: `
        + 'they no longer add up. Redo them on Coding before the day is sent or approved.');
    }
  }
  const vac = ['submitted', 'approved'].includes(cur.status)
    ? await H.vacationEffect(b.ctx, { own: false, userId: cur.user_id, who: cur.username, changes: H.vacationChanges(before, after) })
    : { rows: [], warnings: [] };
  return {
    rows: vac.rows, warnings: vac.warnings.concat(warnings), notes,
    afterwards: [saved, dropped
      ? 'Undo (payroll approvers, for 24 hours, while the entry is unchanged) puts the entry\'s fields back, but not what this change dropped: a send is done again on Coding, codes are redone there'
      : 'Undo (payroll approvers, for 24 hours, while the entry is unchanged) puts it back as it was'],
  };
}

const payrollEditUndoCheck = H.editUndoCheckFor(e => (['submitted', 'approved'].includes(e.status) ? null : 'The entry is no longer filed, so Undo is no longer offered.'));
function payrollEditUndo(b, row, item, check) {
  return buildPayrollEdit(b, null, { entry: check.current.entry, raw: check.current.raw, want: item.before });
}

// ── payroll.lunch-holder ────────────────────────────────────────────────────

/** What ?action=lunch_holder would rewrite, worked out as the handler does. */
function planOf(group, holderId) {
  return group.map(row => {
    const holds = holderId != null && row.id === String(holderId);
    const gross = H.spanHours(row.start_time, row.end_time);
    const hours = gross == null ? row.computed_hours : (holds ? Math.max(0, Math.round((gross - 0.5) * 100) / 100) : gross);
    return { row, holds, hours, moves: !(row.lunch_break === holds && Number(row.computed_hours) === hours) };
  });
}
const groupPrint = rows => C.printOf(rows.slice().sort((a, b) => Number(a.id) - Number(b.id))
  .map(r => [r.id, r.status, r.lunch_break, r.computed_hours, r.updated_at]));
const pieceText = e => `${H.jobName(e.job_label) || 'a job'} ${e.start_time}-${e.end_time}`;

async function readGroup(sql, co, groupId, anchorId) {
  const r = groupId
    ? await sql`SELECT * FROM timesheet_entries WHERE company_code = ${co} AND split_group_id = ${groupId} AND entry_type = 'daily' ORDER BY id`
    : await sql`SELECT * FROM timesheet_entries WHERE company_code = ${co} AND id = ${Number(anchorId)}`;
  return H.rowsOf(r).map(H.entryOf);
}

const NONE_RE = /\bno\s+lunch\b|\bwithout\b|\bclear\w*\b|\btake\w*\b|\btook\b|\boff\b|\bremov\w*\b|\bskip\w*\b|\bdrop\w*\b|\bnone\b/i;

async function buildLunch(b, input, preset) {
  const kind = 'payroll.lunch-holder';
  const P = C.preview();
  const uid = Number(b.authz.userId);
  let group, holderId, anchor, division, employee;
  if (preset) {
    ({ group, holderId, anchor } = preset);
  } else {
    const inp = input || {};
    const d = H.dayOf(b, inp.date);
    if (d.none) return H.needsOut(P, kind, OWN, 'date', 'For which day?', ['Today', 'Yesterday']);
    if (d.error) return { error: d.error };
    // One's own day when no one is named or one's own login is: any other
    // name ("Pat") is looked for among one's own day and, for an approver,
    // the filed days, so a first name two people share is asked about.
    const named = H.clean(inp.employee);
    const me = H.lower(b.authz.username);
    let self = !named || H.lower(named) === me;
    const own = await H.listOwn(b.ctx, d.iso, d.iso);
    if (own.error) return { error: own.error };
    const ownDay = own.list.filter(e => e.entry_type === 'daily' && e.user_id === uid);
    let day = ownDay;
    if (!self) {
      const pol = filedLunchPolicy(b.authz, PAYROLL);
      if (!pol.ok) {
        // Not an approver: only one's own first name can mean one's own day.
        if (H.lower(named) !== H.lower(txt(b.authz.username).split(/[._-]/)[0])) return { refused: pol.reason, kind, division: PAYROLL };
        self = true;
      } else {
        const all = await listFiled(b.ctx, { from: d.iso, to: d.iso });
        if (all.error) return { error: all.error };
        const filed = all.list.filter(e => e.entry_type === 'daily' && e.user_id !== uid);
        const who = pickEmployee(b, ownDay.concat(filed), named, kind);
        if (!who.username) return who.out;
        self = H.lower(who.username) === me;
        if (!self) {
          day = filed.filter(e => e.username === who.username);
          // The whole of each split day, drafts too: the handler rewrites every
          // job of the group, so the card shows and compares every one.
          for (const gid of [...new Set(day.map(e => e.split_group_id).filter(Boolean))]) {
            for (const r of await readGroup(b.sql, b.co, gid)) if (!day.some(e => e.id === r.id)) day.push(r);
          }
          day.sort((x, y) => Number(x.id) - Number(y.id));
        }
      }
    }
    if (!day.length) return { error: `There is no work day on ${R.shortDate(d.iso)}${self ? ' on your Timesheet' : ''}. Nothing was prepared.` };
    const none = inp.none === true && H.said(b, NONE_RE);
    if (none) {
      const holding = day.filter(e => e.lunch_break === true);
      if (!holding.length) return { error: `No job on ${R.shortDate(d.iso)} carries a lunch break. Nothing was prepared.` };
      const p = holding.length === 1 ? { entry: holding[0] } : H.pickEntry(b, holding, inp, { kind, division: self ? OWN : PAYROLL, what: 'job' });
      if (!p.entry) return p.out;
      anchor = p.entry; holderId = null;
    } else {
      if (!H.clean(inp.job) && !H.clean(inp.entry)) {
        return H.needsOut(P, kind, self ? OWN : PAYROLL, 'job', 'Which job should carry the lunch break?', day.map(H.entryLabel).concat(day.length < R.MAX_CHOICES ? ['No lunch break'] : []));
      }
      const p = H.pickEntry(b, day, inp, { kind, division: self ? OWN : PAYROLL, what: 'job' });
      if (!p.entry) return p.out;
      anchor = p.entry; holderId = p.entry.id;
    }
    group = anchor.split_group_id ? day.filter(e => e.split_group_id === anchor.split_group_id) : [anchor];
  }
  // Whose day, always said: "You (pat.a)" for one's own.
  const mine = group.every(g => g.user_id === uid);
  employee = mine ? null : (anchor.username || group[0].username);
  // The handler's gate: the whole day the caller's own drafts, else payroll's.
  const ownDay = group.every(g => g.user_id === uid && g.status === 'draft');
  division = ownDay ? OWN : PAYROLL;
  const pol = lunchPolicy(b.authz, division);
  if (!pol.ok) {
    return { refused: group.some(g => g.user_id === uid) && division === PAYROLL
      ? 'This day has jobs you cannot edit: the whole day must still be your own draft.' : pol.reason, kind, division };
  }
  if (holderId != null) {
    const span = H.spanHours(anchor.start_time, anchor.end_time);
    if (span != null && span < 0.5) {
      return { refused: `That job is only ${span.toFixed(2)} h long and cannot carry a 30-minute break: the day would come out longer than it was worked. Put it on a job of at least half an hour.`, kind, division };
    }
  }
  const plan = planOf(group, holderId);
  const moving = plan.filter(p => p.moves);
  if (!moving.length) return { error: `${holderId == null ? 'No job of that day carries a lunch break' : `${pieceText(anchor)} already carries the lunch break`}. Nothing was prepared.` };
  for (const p of moving.filter(x => x.row.status === 'approved')) {
    const now = await H.readRow(b.sql, b.co, p.row.id);
    if (now && await H.injectedOf(b.sql, b.co, now.raw)) {
      return { refused: 'This day has cost tracking rows injected from approval. Un-approve it first, move the lunch break, then re-approve with a fresh split.', kind, division };
    }
  }
  const prev = group.find(g => g.lunch_break === true) || null;
  const day = group[0].work_date;
  const card = P.baseCard(b, { kind, division, title: `Lunch break \u00b7 ${H.dayText(day)}`,
    record: `${employee ? `${employee} ` : ''}${R.shortDate(day)} lunch break`,
    summary: `${prev ? pieceText(prev) : 'No lunch break'} \u2192 ${holderId == null ? 'No lunch break' : pieceText(anchor)}` });
  card.blocks.push({ heading: 'Lunch break', rows: [
    P.row('employee', 'Employee', employee || `You (${b.authz.username})`),
    P.row('date', 'Date', H.dayText(day)),
    P.row('holder', 'Carried by', holderId == null ? 'No lunch break' : pieceText(anchor), { before: prev ? pieceText(prev) : 'No lunch break' }),
  ].filter(Boolean) });
  P.section(card, 'day', 'The day', plan.map(p => `${pieceText(p.row)}${division === PAYROLL && p.row.status === 'draft' ? ' (still a draft)' : ''}: ${p.holds ? 'lunch break' : 'no lunch break'}, ${H.hoursText(p.hours)}`
    + (p.moves ? ` (was ${p.row.lunch_break === true ? 'lunch break' : 'no lunch break'}, ${H.hoursText(p.row.computed_hours)})` : '')));
  P.section(card, 'afterwards', 'Afterwards', [
    'Each job\'s hours are worked out again from its own start and end, in one save',
    `Undo (${division === OWN ? 'while the day is still your draft' : 'payroll approvers'}, for 24 hours, while the day is unchanged) puts the lunch break back`,
  ]);
  return {
    kind, verb: 'edit', division, record: card.record, card,
    items: [{ kind, division, recordId: anchor.id, basePrint: groupPrint(group),
      before: { holder: prev ? prev.id : null, group: anchor.split_group_id || null, anchor: anchor.id, user_id: anchor.user_id },
      after: { holder: holderId == null ? null : String(holderId) },
      request: { call: { handler: HANDLER, method: 'POST', query: { action: 'lunch_holder', id: anchor.id }, body: { holder_id: holderId == null ? null : Number(holderId) } } } }],
  };
}

const lunchMessage = (item, rows) => {
  const h = rows.find(r => item.after && r.id === item.after.holder);
  return h ? `The lunch break is on ${pieceText(h)} now.` : 'The day has no lunch break now.';
};

const lunchRun = {
  async preflight(ctx, row, item) {
    const rows = await readGroup(ctx.sql, ctx.authz.companyCode, item.before.group, item.before.anchor);
    if (!rows.length) return { gone: true };
    if (groupPrint(rows) !== item.base_print) return { stale: true, why: 'The day changed since this card was made. Nothing was moved.' };
    return { ok: true, current: rows };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (!(a.status === 200 && a.body && a.body.ok)) {
      if (a.status === 404) return { outcome: 'gone', answer: a };
      return C.failure(a);
    }
    const rows = await readGroup(ctx.sql, ctx.authz.companyCode, item.before.group, item.before.anchor);
    return { outcome: 'landed', answer: a, after: { holder: item.after.holder, changed: (a.body.changed || []).map(String) }, afterPrint: groupPrint(rows),
      message: lunchMessage(item, rows) };
  },
  async landed(sql, row, item) {
    const rows = await readGroup(sql, row.company_code, item.before.group, item.before.anchor);
    const holder = item.after && item.after.holder;
    if (!rows.length || groupPrint(rows) === item.base_print || !rows.every(r => r.lunch_break === (holder != null && r.id === holder))) return { landed: false };
    return { landed: true, after: { holder, changed: rows.map(r => r.id) }, afterPrint: groupPrint(rows), message: lunchMessage(item, rows) };
  },
  goneMessage() { return 'That day\'s entries are gone. Nothing was moved.'; },
};

async function lunchUndoCheck(ctx, row, item) {
  const rows = await readGroup(ctx.sql, ctx.authz.companyCode, item.before.group, item.before.anchor);
  if (!rows.length || groupPrint(rows) !== item.after_print) return { reason: 'The day changed since, so Undo is no longer offered.' };
  return { ok: true, current: rows };
}
function lunchUndo(b, row, item, check) {
  const rows = check.current;
  const holder = item.before.holder;
  const anchor = rows.find(r => r.id === String(holder)) || rows.find(r => r.lunch_break === true) || rows[0];
  return buildLunch(b, null, { group: rows, holderId: holder == null ? null : String(holder), anchor });
}

// ── payroll.refresh-rates ───────────────────────────────────────────────────

const REFRESH_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];
const refreshPrint = body => C.printOf({ updated: Number(body.updated) || 0, reclassified: (body.reclassified || []).map(Number).sort((a, b) => a - b),
  rowIds: (body.rowIds || []).map(String).sort() });
const counts = body => ({ scanned: Number(body.scanned) || 0, updated: Number(body.updated) || 0,
  reclassified: Array.isArray(body.reclassified) ? body.reclassified.length : 0, unresolved: Array.isArray(body.unresolved) ? body.unresolved.length : 0,
  hitLimit: body.hitLimit === true });

function dryRun(ctx, query) {
  return invoke(HANDLER, { method: 'POST', query: Object.assign({}, query, { dry: '1' }), body: {}, authorization: ctx.authorization });
}

async function buildRefresh(b, input) {
  const kind = 'payroll.refresh-rates';
  const P = C.preview();
  const pol = refreshPolicy(b.authz, PAYROLL);
  if (!pol.ok) return { refused: pol.reason, kind, division: PAYROLL };
  const inp = input || {};
  const from = H.dayOf(b, inp.from), to = H.dayOf(b, inp.to);
  if (from.none || to.none) return H.needsOut(P, kind, PAYROLL, 'range', 'For which days? Give the first and the last (the approved days between them are re-priced).', []);
  if (from.error || to.error) return { error: from.error || to.error };
  if (from.iso > to.iso) return { error: 'The first day is after the last. Nothing was prepared.' };
  let division = null;
  if (H.clean(inp.division)) {
    division = H.divisionOf(inp.division);
    if (!division || !REFRESH_DIVISIONS.includes(division)) return { error: 'Rates are refreshed for Turf, Paving, Kiewit Pinetree or Kiewit Mansio. Nothing was prepared.' };
    if (!b.inTyped(inp.division)) return { error: `Use the user's own division: ${H.clean(inp.division).slice(0, 40)} is not in what they typed.` };
  }
  const query = Object.assign({ action: 'refresh-rates', from: from.iso, to: to.iso }, division ? { division } : {});
  const dry = await dryRun(b.ctx, query);
  if (!(dry.status === 200 && dry.body && dry.body.ok)) return { error: C.answerWords(dry.body, 'The cost rows could not be read just now.') };
  const n = counts(dry.body);
  if (!n.updated && !n.reclassified) {
    return { error: `Nothing between ${R.shortDate(from.iso)} and ${R.shortDate(to.iso)} needs re-pricing (${C.plural(n.scanned, 'cost row', 'cost rows')} read${n.unresolved ? `; ${C.plural(n.unresolved, 'name is', 'names are')} not on a roster` : ''}). Nothing was prepared.` };
  }
  const divText = division ? T.DIVISION_NAME[division] : 'Every division';
  const card = P.baseCard(b, { kind, division: PAYROLL, title: `Refresh rates \u00b7 ${R.shortDate(from.iso)} \u2013 ${R.shortDate(to.iso)}`,
    record: `${R.shortDate(from.iso)} \u2013 ${R.shortDate(to.iso)}`, summary: `${C.plural(n.updated, 'cost row', 'cost rows')} to re-price` });
  card.blocks.push({ heading: 'Refresh rates', rows: [
    P.row('range', 'Approved days', `${H.dayText(from.iso)} \u2013 ${H.dayText(to.iso)}`),
    P.row('division', 'Division', divText),
    P.row('scanned', 'Cost rows read', String(n.scanned)),
    P.row('to_update', 'Cost rows re-priced', String(n.updated)),
    P.row('reclassified', 'Entries whose prevailing hours move', String(n.reclassified)),
    P.row('unresolved', 'Names not on a roster (left as they are)', String(n.unresolved)),
    P.row('hit_limit', 'More rows than one run reads', n.hitLimit ? 'Yes: run it again for the rest' : 'No'),
  ] });
  P.section(card, 'afterwards', 'Afterwards', [
    'The cost rows of approved days in the range are re-priced from today\'s rosters and equipment rates, as Payroll\'s Refresh rates does',
    'The rates themselves are not shown here: Payroll and the job pages show them where they are kept',
    'No Undo: a re-price has nothing to put back. Run it again after a rate changes',
  ]);
  return {
    kind, verb: 'edit', division: PAYROLL, record: card.record, card,
    items: [{ kind, division: PAYROLL, recordId: `${from.iso}:${to.iso}:${division || 'all'}`, basePrint: refreshPrint(dry.body), before: n, after: null,
      request: { call: { handler: HANDLER, method: 'POST', query, body: {} } } }],
  };
}

const refreshMessage = (item, n) => `Re-priced ${C.plural(n.updated, 'cost row', 'cost rows')} from approved days ${item.request.call.query.from} to ${item.request.call.query.to}`
  + `${n.reclassified ? `; the prevailing hours of ${C.plural(n.reclassified, 'entry', 'entries')} moved` : ''}.`;

const refreshRun = {
  async preflight(ctx, row, item) {
    const dry = await dryRun(ctx, item.request.call.query);
    if (!(dry.status === 200 && dry.body && dry.body.ok)) {
      return { error: C.answerWords(dry.body, 'The cost rows could not be read.'), status: dry.status };
    }
    if (refreshPrint(dry.body) !== item.base_print) {
      // A retry after an interrupted attempt: that attempt may have re-priced
      // some or all of the rows before it stopped, so "nothing" is not said.
      const n = counts(dry.body);
      const again = Number(row.attempts) > 1;
      const left = n.updated || n.reclassified;
      return { stale: true, why: !left
        ? `Nothing in that range needs re-pricing now: ${again ? 'an earlier attempt of this card, or another refresh, re-priced it' : 'the rates were refreshed since this card was made'}. Nothing more was re-priced.`
        : again ? 'The cost rows in that range changed since this card was made, and an earlier attempt of this card may have re-priced some of them. Nothing more was re-priced by this attempt.'
          : 'The cost rows in that range changed since this card was made. Nothing was re-priced.' };
    }
    return { ok: true, current: null };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (!(a.status === 200 && a.body && a.body.ok)) return C.failure(a);
    const n = counts(a.body);
    return { outcome: 'landed', answer: { status: a.status, body: n }, after: n, afterPrint: null, message: refreshMessage(item, n) };
  },
  // Never read as landed from what is stored: the handler's audit row names
  // no range or division, so another refresh (Payroll's button, a division
  // tab's blank fill, another card) would read as this one. A re-price can be
  // run again, so a retry's dry run decides (preflight): the same rows still
  // to re-price run, anything else is stale.
  async landed() { return { landed: false }; },
};

// ── coding.precode ──────────────────────────────────────────────────────────

const r2 = n => Math.round(Number(n) * 100) / 100;
const travelOf = e => (e.travel_hours == null ? 0 : Number(e.travel_hours));
const splitLine = r => `${[txt(r.cost_code), txt(r.sub_code)].filter(Boolean).join(' / ')} \u00b7 ${H.hoursText(r.labor_hours)}${r.is_travel ? ' (travel)' : ''}`
  + `${txt(r.equipment) ? ` \u00b7 ${txt(r.equipment)}${Number(r.equip_hours) ? ` ${H.hoursText(r.equip_hours)}` : ''}` : ''}`;
const splitKey = split => C.printOf((Array.isArray(split) ? split : []).map(r => [txt(r.cost_code), txt(r.sub_code), r2(r.labor_hours), r.is_travel === true]));
const TRAVEL_RE = /\btravel\b|\bdriv(?:e|ing)\b/i;

/** The day the user named, among the days this login may code (and, to send, may send). */
async function pickCodingDay(b, input, kind, { send }) {
  const range = H.rangeOf(b, input || {});
  if (range.error) return { out: { error: range.error } };
  const all = await codingList(b.ctx, b.authz, range);
  if (all.error) return { out: { error: all.error } };
  let list = all.list;
  // A coder's day once sent is the approver's (the handler refuses him).
  if (all.coder) list = list.filter(e => !e.sent_at);
  if (!list.length) {
    return { out: { refused: all.coder ? `No submitted day${range.day ? ` on ${R.shortDate(range.day)}` : ''} is yours to ${send ? 'send' : 'code'}: a day names you as its supervisor, or is on a job you worked yourself.`
      : `No submitted day${range.day ? ` on ${R.shortDate(range.day)}` : ''} is waiting to be coded.`, kind, division: PAYROLL } };
  }
  const who = pickEmployee(b, list, input && input.employee, kind);
  if (!who.username) return who;
  const p = H.pickEntry(b, list.filter(e => e.username === who.username), input, { kind, division: PAYROLL, what: 'day', label: withName });
  if (!p.entry) return p;
  return { entry: p.entry, coder: all.coder };
}

async function buildPrecode(b, input, preset) {
  const kind = 'coding.precode';
  const P = C.preview();
  const pol = coderPolicy(b.authz, PAYROLL);
  if (!pol.ok) return { refused: pol.reason, kind, division: PAYROLL };
  let cur, split, named = null;
  if (preset) {
    cur = preset.entry;
    split = preset.split;
    named = preset.travel == null || Math.abs(Number(preset.travel) - travelOf(cur)) < 0.001 ? null : Number(preset.travel);
  } else {
    const inp = input || {};
    const day = await pickCodingDay(b, inp, kind, { send: false });
    if (!day.entry) return day.out;
    const now = await H.readRow(b.sql, b.co, day.entry.id);
    if (!now) return { error: `${withName(day.entry)} is gone. Nothing was prepared.` };
    cur = Object.assign(now.entry, { names_me: day.entry.names_me });
    if (inp.travel_hours != null && inp.travel_hours !== '') {
      const t = H.hoursOf(b, inp.travel_hours, 'the drive');
      if (t.error) return { error: t.error };
      named = t.value;
    }
    const total = r2((cur.computed_hours || 0) + (named == null ? travelOf(cur) : named));
    const rows = Array.isArray(inp.rows) ? inp.rows : [];
    if (!rows.length) {
      return H.needsOut(P, kind, PAYROLL, 'rows', `Which cost codes and sub codes for ${withName(cur)}, with the hours on each? It comes to ${H.hoursText(total)}`
        + ` (${H.hoursText(cur.computed_hours)} worked${(named == null ? travelOf(cur) : named) ? ` and ${H.hoursText(named == null ? travelOf(cur) : named)} of travel` : ''}).`, []);
    }
    split = [];
    for (const r of rows) {
      const cost = H.clean(r.cost_code), sub = H.clean(r.sub_code);
      if (!cost || !sub) return { error: 'Every row needs a cost code and a sub code (which part of the cost code the hours belong to). Ask the user for the missing one.' };
      if (!(b.codeInTyped(cost) || b.codeInTyped(`${cost}-${sub}`))) return { error: `Use the user's own cost code: ${cost.slice(0, 30)} is not in what they typed.` };
      if (!b.codeInTyped(sub, [cost])) return { error: `Use the user's own sub code: ${sub.slice(0, 30)} is not in what they typed.` };
      const h = H.hoursOf(b, r.hours, `the hours on ${cost} / ${sub}`);
      if (h.error) return { error: h.error };
      if (!(h.value > 0)) return { error: `The row ${cost} / ${sub} needs its hours.` };
      const equipment = H.clean(r.equipment);
      if (equipment && !b.inTyped(equipment)) return { error: `Use the user's own words for the machine: ${equipment.slice(0, 60)} is not in what they typed.` };
      const eh = H.hoursOf(b, r.equip_hours, `the hours on ${equipment || 'the machine'}`);
      if (eh.error) return { error: eh.error };
      if (r.travel === true && !H.said(b, TRAVEL_RE)) return { error: 'Use the user\'s own words: they did not say a row is the drive.' };
      split.push({ cost_code: cost, sub_code: sub, labor_hours: h.value, equipment: equipment || '', equip_hours: eh.value || 0, is_travel: r.travel === true });
    }
    const sum = r2(split.reduce((s, r) => s + r.labor_hours, 0));
    if (Math.abs(sum - total) > 0.001) {
      return { error: `Those rows add up to ${H.hoursText(sum)}, and ${withName(cur)} comes to ${H.hoursText(total)} (${H.hoursText(cur.computed_hours)} worked`
        + `${(named == null ? travelOf(cur) : named) ? ` and ${H.hoursText(named == null ? travelOf(cur) : named)} of travel` : ''}). Nothing was prepared.` };
    }
  }
  if (cur.status !== 'submitted') return { refused: `${withName(cur)} is ${cur.status}: only a submitted day is coded.`, kind, division: PAYROLL };
  if (T.payrollTier(b.authz) === 'coder' && cur.sent_at) return { refused: `${withName(cur)} was already sent to ${cur.supervisor_name || 'its supervisor'}: they can change the codes when they approve it.`, kind, division: PAYROLL };
  // The handler's own validation and balance (validateSplit), against the drive this proposal names.
  const v = require('../../../timesheet-entries')._test.validateSplit(split, { computed_hours: cur.computed_hours, travel_hours: cur.travel_hours }, named);
  if (v.error) return { error: `${H.cap(v.error)}. Nothing was prepared.` };
  const total = r2((cur.computed_hours || 0) + (named == null ? travelOf(cur) : named));
  const card = P.baseCard(b, { kind, division: PAYROLL, title: `Pre-code ${cur.username}'s day \u00b7 ${H.dayText(cur.work_date)}`, record: withName(cur),
    summary: `${C.plural(split.length, 'row', 'rows')} \u00b7 ${H.hoursText(total)}` });
  card.blocks.push({ heading: 'The day', rows: [
    P.row('employee', 'Employee', cur.username),
    P.row('date', 'Date', H.dayText(cur.work_date)),
    P.row('job', 'Job', cur.job_label || 'None'),
    P.row('hours', 'Hours to code', `${H.hoursText(total)} (${H.hoursText(cur.computed_hours)} worked${(named == null ? travelOf(cur) : named) ? ` + ${H.hoursText(named == null ? travelOf(cur) : named)} travel` : ''})`),
    named == null ? null : P.row('travel', 'Drive proposed', H.hoursText(named), { before: H.hoursText(travelOf(cur)) }),
    P.row('supervisor', 'Supervisor', cur.supervisor_name || 'None'),
  ].filter(Boolean) });
  P.section(card, 'codes', 'Codes', split.map(splitLine));
  if (cur.proposed_split && cur.proposed_split.length) P.section(card, 'before', 'Codes on the day now', cur.proposed_split.map(splitLine));
  P.section(card, 'afterwards', 'Afterwards', [
    'The codes wait on the day for its approver, who sees them filled in and can change any of them; nothing is approved and no cost row is posted',
    named == null ? null : 'The drive proposed sits beside the codes: the day still pays the drive it was filed with until the approver accepts it',
    cur.proposed_split && cur.proposed_split.length ? 'Undo (for 24 hours, while the day is unchanged and not sent) puts the codes back as they were'
      : 'No Undo: the day had no codes before. Change them on Coding, or the approver changes them',
  ]);
  return {
    kind, verb: 'edit', division: PAYROLL, record: card.record, card,
    items: [{ kind, division: PAYROLL, recordId: cur.id, basePrint: H.codedPrint(cur),
      before: { split: cur.proposed_split, travel: cur.proposed_travel_hours, at: cur.updated_at }, after: { split },
      request: { call: { handler: HANDLER, method: 'POST', query: { action: 'precode', id: cur.id },
        body: Object.assign({ split }, named == null ? {} : { travel_hours: named }, { expectUpdatedAt: cur.updated_at }) } } }],
  };
}

const codedMessage = e => `Pre-coded ${withName(e)}: ${C.plural((e.proposed_split || []).length, 'row', 'rows')}.`;

function codingRun(what, done, isDone) {
  return {
    async preflight(ctx, row, item) {
      const now = await H.readRow(ctx.sql, ctx.authz.companyCode, item.record_id);
      if (!now) return { gone: true };
      if (H.codedPrint(now.entry) !== item.base_print) return { stale: true, why: `${row.card && row.card.record || 'The day'} changed since this card was made. Nothing was ${what}.` };
      return { ok: true, current: now };
    },
    async run(ctx, row, item) {
      const a = await C.runCall(ctx, item.request.call);
      if (a.status === 200 && a.body && a.body.ok && a.body.entry) {
        const e = H.entryOf(a.body.entry);
        return { outcome: 'landed', answer: a, after: done(e), afterPrint: H.codedPrint(e), message: done(e).message };
      }
      if (a.status === 404) return { outcome: 'gone', answer: a };
      return C.failure(a);
    },
    async landed(sql, row, item) {
      const now = await H.readRow(sql, row.company_code, item.record_id);
      if (!now || now.entry.updated_at === (item.before && item.before.at) || !isDone(now.entry, item)) return { landed: false };
      return { landed: true, after: done(now.entry), afterPrint: H.codedPrint(now.entry), message: done(now.entry).message };
    },
    goneMessage() { return 'That day is gone. Nothing was changed.'; },
  };
}

const precodeRun = codingRun('coded', e => ({ id: e.id, split: e.proposed_split, travel: e.proposed_travel_hours, message: codedMessage(e) }),
  (e, item) => splitKey(e.proposed_split) === splitKey(item.request.call.body.split));

async function precodeUndoCheck(ctx, row, item) {
  const now = await H.readRow(ctx.sql, ctx.authz.companyCode, item.record_id);
  if (!now || H.codedPrint(now.entry) !== item.after_print) return { reason: 'The day changed since, so Undo is no longer offered.' };
  if (now.entry.status !== 'submitted' || now.entry.sent_at) return { reason: 'The day was sent on or approved since, so Undo is no longer offered.' };
  return { ok: true, current: now };
}
function precodeUndo(b, row, item, check) {
  return buildPrecode(b, null, { entry: check.current.entry, split: item.before.split, travel: item.before.travel });
}

// ── coding.send ─────────────────────────────────────────────────────────────

async function buildSend(b, input) {
  const kind = 'coding.send';
  const P = C.preview();
  const pol = coderPolicy(b.authz, PAYROLL);
  if (!pol.ok) return { refused: pol.reason, kind, division: PAYROLL };
  const inp = input || {};
  const day = await pickCodingDay(b, inp, kind, { send: true });
  if (!day.entry) return day.out;
  const now = await H.readRow(b.sql, b.co, day.entry.id);
  if (!now) return { error: `${withName(day.entry)} is gone. Nothing was prepared.` };
  const cur = now.entry;
  // A coder sends only a day that names him: one whose crew named an approver is already on its way.
  if (day.coder && !day.entry.names_me) {
    return { refused: `${cur.username} named ${cur.supervisor_name || 'another supervisor'} as supervisor, so the day already goes to them: your codes will be on it when they approve it.`, kind, division: PAYROLL };
  }
  if (!cur.proposed_split || !cur.proposed_split.length) return { refused: `Code ${withName(cur)} before you send it.`, kind, division: PAYROLL };
  const expected = r2((cur.computed_hours || 0) + (cur.proposed_travel_hours == null ? travelOf(cur) : cur.proposed_travel_hours));
  if (cur.coded_for_hours != null && Math.abs(cur.coded_for_hours - expected) > 0.001) {
    return { refused: 'This day\'s hours changed after it was coded: redo the codes, then send it.', kind, division: PAYROLL };
  }
  const t = await invoke(HANDLER, { method: 'GET', query: { action: 'send_targets' }, authorization: b.ctx.authorization });
  if (t.status !== 200 || !t.body || !Array.isArray(t.body.targets)) return { error: C.answerWords(t.body, 'The approvers could not be read.') };
  const targets = t.body.targets.map(x => ({ id: Number(x.id), name: H.clean(x.name) })).filter(x => x.name);
  if (!targets.length) return { refused: 'No supervisor who approves payroll is set up to send it to.', kind, division: PAYROLL };
  if (!H.clean(inp.to)) return H.needsOut(P, kind, PAYROLL, 'to', 'Send it to which approver?', targets.map(x => x.name));
  const pick = C.pickNamed(b, targets, inp.to, { names: x => [x.name, x.name.split(/[._-]/)[0]], label: x => x.name, what: 'approver', where: 'who approves payroll' });
  if (!pick.hit) return H.needsOut(P, kind, PAYROLL, 'to', pick.question, pick.choices.map(x => x.name));
  const to = pick.hit;
  const card = P.baseCard(b, { kind, division: PAYROLL, title: `Send for approval \u00b7 ${H.dayText(cur.work_date)}`, record: withName(cur),
    summary: `${cur.username} \u00b7 to ${to.name}` });
  card.blocks.push({ heading: 'The day', rows: [
    P.row('employee', 'Employee', cur.username),
    P.row('date', 'Date', H.dayText(cur.work_date)),
    P.row('job', 'Job', cur.job_label || 'None'),
    P.row('to', 'Sent to', to.name, { before: cur.supervisor_name || 'None' }),
  ] });
  P.section(card, 'codes', 'Codes', cur.proposed_split.map(splitLine));
  P.section(card, 'afterwards', 'Afterwards', [
    `The day moves to ${to.name}'s Pending Review on Payroll with the codes on it: it is not approved`,
    'No Undo: once sent, the day is the approver\'s, who can change the codes when approving it',
  ]);
  return {
    kind, verb: 'edit', division: PAYROLL, record: card.record, card,
    items: [{ kind, division: PAYROLL, recordId: cur.id, basePrint: H.codedPrint(cur),
      before: { supervisor_id: cur.supervisor_id, supervisor_name: cur.supervisor_name, at: cur.updated_at }, after: { to: to.id, name: to.name },
      request: { call: { handler: HANDLER, method: 'POST', query: { action: 'send', id: cur.id }, body: { to: to.id } } } }],
  };
}

const sendRun = codingRun('sent', e => ({ id: e.id, supervisor_name: e.supervisor_name, sent_at: e.sent_at, message: `Sent ${withName(e)} to ${e.supervisor_name}.` }),
  (e, item) => Boolean(e.sent_at) && Number(e.supervisor_id) === Number(item.after && item.after.to));

// ── The registry entries ────────────────────────────────────────────────────

const PAY_FIELDS = T.fields({ approver: { rows: T.ENTRY_ROWS, sections: ['afterwards'] }, platform: { rows: T.ENTRY_ROWS, sections: ['afterwards'] } });
const LUNCH = { rows: ['employee', 'date', 'holder'], sections: ['day', 'afterwards'] };
const LUNCH_FIELDS = T.fields({ self: LUNCH, approver: LUNCH, platform: LUNCH });
const REFRESH = { rows: ['range', 'division', 'scanned', 'to_update', 'reclassified', 'unresolved', 'hit_limit'], sections: ['afterwards'] };
const REFRESH_FIELDS = T.fields({ approver: REFRESH, platform: REFRESH });
// The coder's card: the day, the codes and the approver. No rate, no labor dollar.
const CODE = { rows: ['employee', 'date', 'job', 'hours', 'travel', 'supervisor', 'to'], sections: ['codes', 'before', 'afterwards'] };
const CODE_FIELDS = T.fields({ coder: CODE, approver: CODE, platform: CODE });

const noUndoNote = text => () => text;

const KINDS = {
  'payroll.edit-entry': T.spec('payroll.edit-entry', { family: 'payroll', verb: 'edit', tool: 'propose_payroll_entry_change', policy: editPolicy, fields: PAY_FIELDS,
    inverse: () => 'payroll.edit-entry', noUndoAtLevel: () => 'Undo is for payroll approvers. Payroll\'s Edit can change it.',
    undoCheck: payrollEditUndoCheck, buildUndo: payrollEditUndo, run: H.editRunFor('payroll.edit-entry') }),
  'payroll.lunch-holder': T.spec('payroll.lunch-holder', { family: 'timesheet', verb: 'edit', tool: 'propose_lunch_break_move', policy: lunchPolicy, fields: LUNCH_FIELDS,
    inverse: () => 'payroll.lunch-holder', noUndoAtLevel: () => 'Undo is not available at your level now. Payroll can move the lunch break.',
    undoCheck: lunchUndoCheck, buildUndo: lunchUndo, run: lunchRun }),
  'payroll.refresh-rates': T.spec('payroll.refresh-rates', { family: 'payroll', verb: 'edit', tool: 'propose_rate_refresh', policy: refreshPolicy, fields: REFRESH_FIELDS,
    inverse: () => null, noUndoNote: noUndoNote('No Undo: a re-price has nothing to put back. Run it again after a rate changes.'),
    touched: row => ({ kind: 'timesheet', divisions: [row.division], ids: [] }), run: refreshRun }),
  'coding.precode': T.spec('coding.precode', { family: 'payroll', verb: 'edit', tool: 'propose_precode', policy: coderPolicy, fields: CODE_FIELDS,
    inverse: item => (item && item.before && Array.isArray(item.before.split) && item.before.split.length ? 'coding.precode' : null),
    noUndoNote: noUndoNote('No Undo: the day had no codes before. Change them on Coding, or the approver changes them.'),
    undoCheck: precodeUndoCheck, buildUndo: precodeUndo, run: precodeRun }),
  'coding.send': T.spec('coding.send', { family: 'payroll', verb: 'edit', tool: 'propose_send_for_approval', policy: coderPolicy, fields: CODE_FIELDS,
    inverse: () => null, noUndoNote: noUndoNote('No Undo: once sent, the day is the approver\'s.'), run: sendRun }),
};

const BUILDERS = {
  propose_payroll_entry_change: buildPayrollEdit,
  propose_lunch_break_move: buildLunch,
  propose_rate_refresh: buildRefresh,
  propose_precode: buildPrecode,
  propose_send_for_approval: buildSend,
};

module.exports = { TOOLS, KINDS, BUILDERS, editPolicy, refreshPolicy, coderPolicy, lunchPolicy,
  _test: { planOf, groupPrint, refreshPrint, counts, splitKey, splitLine } };
