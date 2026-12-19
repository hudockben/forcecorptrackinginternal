'use strict';
/**
 * A driver's haul report (PR 3, G5): what a driver reports back against one
 * of the hauls on their schedule, written by the driver page's own handler
 * (api/driver/schedule.js), in-process as the confirming login:
 *
 *   driver.report   POST /api/driver/schedule { assignment_id, tons, loads,
 *                   actual_start, actual_end, tickets, notes }
 *
 * The POST writes the whole report (a field left out is blanked), so a card
 * always sends the report as it stands with the user's changes on it, as the
 * page's form does, with the report's updated_at as it was read (null: no
 * report yet) as expectUpdatedAt, so a report changed since is never gone
 * over. A first report starts from what the page's form fills in itself: the
 * scheduled start and end.
 *
 * Who: a login with the driver page (the handler's driver or trucking
 * access), linked to a driver in Trucking's Manage Lists, on a haul of its
 * own (resolveDriver and locateAssignment, as the handler). Filed under the
 * division 'driver'. A card names the haul (its job, day and start) and the
 * report; never a rate or a total: the driver's schedule carries neither.
 */

const auth = require('../../auth');
const R = require('../resolve');
const { invoke } = require('../invoke');
const C = require('./common');
const TS = require('./timesheet').helpers;

const { txt } = C;
const { clean, isoAt, rowsOf, dayOf, dayText, needsOut, clockText, timeOf } = TS;
const HANDLER = 'driver/schedule';
const DIVISION = 'driver';
const WIDE_DAYS = 7;

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const NUM = description => ({ type: 'number', description });
const REPORT_KEYS = ['tons', 'loads', 'actual_start', 'actual_end', 'tickets', 'notes'];

const TOOLS = [{
  name: 'propose_haul_report', kind: 'driver.report', family: 'driver', verb: 'edit', danger: false, ledger: 'only:owner', home: DIVISION,
  description: 'Prepare the user\'s OWN haul report on the driver page (tons, loads, actual start and end, ticket numbers, notes) for one haul on their schedule, for them to confirm. A report already sent is updated with the changes.',
  schema: () => ({
    type: 'object', additionalProperties: false,
    properties: {
      date: S(40, 'The haul\'s day as the user gave it ("today", "yesterday", "12/16"). Leave out when they gave none.'),
      start: S(20, 'The haul\'s scheduled start as the user named it ("my 7am haul"). Leave out when they gave none.'),
      job: S(200, 'The haul\'s job, customer or material, as the user named it. Leave out when they named none.'),
      haul: S(200, 'A choice\'s text from an earlier question about which haul.'),
      tons: NUM('The tons hauled, as typed.'),
      loads: NUM('The number of loads, as typed.'),
      actual_start: S(20, 'When the user actually started, as typed ("6:45am").'),
      actual_end: S(20, 'When the user actually finished, as typed ("3:30pm").'),
      tickets: S(500, 'The ticket numbers, as typed.'),
      notes: S(500, 'Anything for the office, the user\'s own words.'),
      clear: { type: 'array', maxItems: 6, items: { type: 'string', enum: REPORT_KEYS }, description: 'Fields the user asked to blank out.' },
    },
  }),
}];

// ── Policy ──────────────────────────────────────────────────────────────────

const no = reason => ({ ok: false, tier: 'none', reason });
/** The driver page: the handler's driver or trucking access. The haul's own driver is checked on the card (resolveDriver). */
function driverPolicy(authz, division) {
  if (!authz) return no('Your access could not be verified.');
  if (division !== DIVISION) return no('A haul report is the driver page\'s.');
  if (!auth.hasDivisionAccess(authz, 'driver') && !auth.hasDivisionAccess(authz, 'trucking')) return no('You do not have access to the driver page.');
  return { ok: true, tier: authz.isPlatformAdmin ? 'platform' : 'self' };
}
function driverTier(authz, division) {
  const p = driverPolicy(authz, division);
  return p.ok ? p.tier : 'none';
}
/** Who may read a report's card in the change log beside its owner: Trucking's office, whose Scheduler shows every report. */
function readerSees(row, authz) {
  if (!row || !authz) return false;
  if (authz.isPlatformAdmin || Number(row.user_id) === Number(authz.userId)) return true;
  return auth.hasDivisionAccess(authz, 'trucking');
}

// ── Reading ─────────────────────────────────────────────────────────────────

const numOrNull = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const strOrNull = v => { const s = clean(v); return s || null; };
const idOf = v => txt(v).replace(/^haul:/, '');

/** A report as stored (or as the GET answers it), in one shape; null for none. */
function reportOf(r) {
  if (!r) return null;
  return { tons: numOrNull(r.tons), loads: numOrNull(r.loads), actual_start: strOrNull(r.actual_start), actual_end: strOrNull(r.actual_end),
    tickets: strOrNull(r.tickets), notes: strOrNull(r.notes), at: isoAt(r.updated_at) };
}
const reportView = r => Object.fromEntries(REPORT_KEYS.map(k => [k, r && r[k] != null ? r[k] : null]));
const sameReport = (a, b) => JSON.stringify(reportView(a)) === JSON.stringify(reportView(b));
const hauls = days => [].concat(...(days || []).map(d => (d.assignments || []).map(a => Object.assign({}, a, { date: d.date, report: reportOf(a.report) }))));
const haulPrint = h => C.printOf(h ? { id: h.id, date: h.date, report: h.report ? Object.assign(reportView(h.report), { at: h.report.at }) : null } : null);

/** The schedule the driver page answers this login (GET), or why it cannot. */
async function schedule(ctx, from, to) {
  const r = await invoke(HANDLER, { method: 'GET', query: { from, to }, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body) return { error: C.answerWords(r.body, 'Your schedule could not be read.'), status: r.status };
  if (r.body.mapped === false) return { unlinked: true };
  return { driver: clean(r.body.driver), list: hauls(r.body.days) };
}
async function readReport(sql, co, id) {
  const r = rowsOf(await sql`SELECT tons, loads, actual_start, actual_end, tickets, notes, updated_at FROM trucking_driver_reports
    WHERE company_code = ${co} AND assignment_id = ${idOf(id)}`)[0];
  return r ? reportOf(r) : null;
}
const UNLINKED = 'This login is not linked to a driver yet. Ask the office to link it in Trucking\'s Manage Lists.';

// ── Words ───────────────────────────────────────────────────────────────────

const jobOf = h => clean(h.project) || clean(h.customer) || 'a haul';
/** A haul as a choice or a card's record: "12/18 7:00 AM Oak Street". */
const haulLabel = h => `${R.shortDate(h.date)}${h.start ? ` ${clockText(h.start)}` : ''} ${jobOf(h)}`;
const tonsText = n => (n == null ? 'Blank' : `${R.qtyText(n)} ${Number(n) === 1 ? 'ton' : 'tons'}`);
const loadsText = n => (n == null ? 'Blank' : `${R.qtyText(n)} ${Number(n) === 1 ? 'load' : 'loads'}`);
const FIELD = {
  tons: ['tons', 'Tons', tonsText],
  loads: ['loads', 'Loads', loadsText],
  actual_start: ['actual_start', 'Actual start', v => (v ? clockText(v) : 'Blank')],
  actual_end: ['actual_end', 'Actual end', v => (v ? clockText(v) : 'Blank')],
  tickets: ['tickets', 'Ticket numbers', v => v || 'Blank'],
  notes: ['report_notes', 'Notes for the office', v => v || 'Blank'],
};

/** The haul the user named: its day, its start, its job, or a choice sent back; else a question. */
async function pickHaul(b, input, kind) {
  const P = C.preview();
  const d = dayOf(b, input && input.date);
  if (d.error) return { out: { error: d.error } };
  const day = d.iso || b.today;
  let got = await schedule(b.ctx, day, day);
  if (got.error) return { out: { error: got.error } };
  if (got.unlinked) return { out: { refused: UNLINKED, kind, division: DIVISION } };
  const filter = list => {
    let pool = list;
    const start = clean(input && input.start);
    if (start) {
      const t = timeOf(b, start, 'haul\'s start');
      if (t.error) return { error: t.error };
      pool = pool.filter(h => h.start === t.value);
    }
    const job = clean(input && input.job);
    if (job) {
      if (!b.inTyped(job)) return { error: `Use the user's own words for the haul: ${job.slice(0, 60)} is not in what they typed.` };
      const words = R.tokens(job);
      pool = pool.filter(h => { const have = new Set(R.tokens(`${h.project} ${h.customer} ${h.material} ${h.location} ${h.address}`)); return words.every(w => have.has(w)); });
    }
    return { pool };
  };
  const labels = list => C.uniqueLabels(list, haulLabel, h => h.id);
  const choice = clean(input && input.haul);
  const chosen = list => {
    if (!choice) return null;
    const L = labels(list);
    const hit = list.filter(h => R.norm(L.get(h.id)) === R.norm(choice));
    return hit.length === 1 && b.typed.some(t => R.norm(t) === R.norm(L.get(hit[0].id))) ? hit[0] : null;
  };
  let list = got.list;
  let f = filter(list);
  if (f.error) return { out: { error: f.error } };
  // Nothing on the day asked about (no day named: today): the week before it.
  if (!d.iso && (!f.pool.length || (choice && !chosen(list)))) {
    got = await schedule(b.ctx, R.shiftIso(b.today, -WIDE_DAYS), b.today);
    if (got.error) return { out: { error: got.error } };
    list = got.list;
    f = filter(list);
    if (f.error) return { out: { error: f.error } };
  }
  const c = chosen(list);
  if (c) return { haul: c, driver: got.driver };
  if (f.pool.length === 1) return { haul: f.pool[0], driver: got.driver };
  if (!list.length) return { out: { refused: `You have no haul on your schedule${d.iso ? ` for ${R.shortDate(d.iso)}` : ''}.`, kind, division: DIVISION } };
  const L = labels(list);
  return { out: needsOut(P, kind, DIVISION, 'haul', f.pool.length ? 'Which haul?' : 'No haul on your schedule matches that. Which haul?', (f.pool.length ? f.pool : list).map(h => L.get(h.id))) };
}

/** The report with the user's changes on it: { report } or { out }. */
function applyReport(b, base, input) {
  const r = Object.assign({}, base);
  const i = input || {};
  if (i.tons != null && i.tons !== '') {
    const n = Number(i.tons);
    if (!Number.isFinite(n) || n < 0) return { error: 'Tons must be a number, 0 or more.' };
    if (!R.anchoredNumber(n, b.typed)) return { error: `Use the user's own tons: ${i.tons} is not in what they typed.` };
    r.tons = n;
  }
  if (i.loads != null && i.loads !== '') {
    const n = Number(i.loads);
    if (!Number.isInteger(n) || n < 0) return { error: 'Loads must be a whole number, 0 or more.' };
    if (!R.anchoredNumber(n, b.typed)) return { error: `Use the user's own loads: ${i.loads} is not in what they typed.` };
    r.loads = n;
  }
  for (const k of ['actual_start', 'actual_end']) {
    if (!clean(i[k])) continue;
    const t = timeOf(b, i[k], k === 'actual_start' ? 'actual start' : 'actual end', k === 'actual_end' ? r.actual_start : undefined);
    if (t.error) return { error: t.error };
    r[k] = t.value;
  }
  for (const k of ['tickets', 'notes']) {
    if (!clean(i[k])) continue;
    if (!b.inTyped(i[k])) return { error: `Use the user's own words for the ${k === 'tickets' ? 'ticket numbers' : 'notes'}.` };
    r[k] = clean(i[k]).slice(0, 500);
  }
  for (const k of Array.isArray(i.clear) ? i.clear : []) if (REPORT_KEYS.includes(k)) r[k] = null;
  return { report: r };
}

// ── driver.report ───────────────────────────────────────────────────────────

async function buildReport(b, input, preset) {
  const kind = 'driver.report';
  const P = C.preview();
  const pol = driverPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let haul, want;
  if (preset) {
    const got = await schedule(b.ctx, preset.date, preset.date);
    if (got.error) return { error: got.error };
    if (got.unlinked) return { refused: UNLINKED, kind, division: DIVISION };
    haul = got.list.find(h => h.id === preset.id);
    if (!haul) return { refused: 'That haul is not on your schedule any more.', kind, division: DIVISION };
    want = reportView(preset.want);
  } else {
    const p = await pickHaul(b, input, kind);
    if (!p.haul) return p.out;
    haul = p.haul;
    const i = input || {};
    const given = Object.keys(i).some(k => REPORT_KEYS.includes(k) && i[k] != null && i[k] !== '') || (Array.isArray(i.clear) && i.clear.length);
    if (!given) return { error: 'Say what to report on the haul (tons, loads, start and end, ticket numbers or notes).' };
    // A first report starts as the page's form does: the scheduled start and end filled in.
    const base = haul.report ? reportView(haul.report) : Object.assign(reportView(null), { actual_start: clean(haul.start) || null, actual_end: clean(haul.end) || null });
    const r = applyReport(b, base, input);
    if (r.error) return { error: r.error };
    want = reportView(r.report);
  }
  const before = haul.report ? reportView(haul.report) : null;
  if (before && sameReport(before, want)) return { error: `Your report on ${haulLabel(haul)} already reads that way. Nothing was prepared.` };
  const card = P.baseCard(b, { kind, division: DIVISION, title: before ? `Update your haul report \u00b7 ${dayText(haul.date)}` : `Report a haul \u00b7 ${dayText(haul.date)}`,
    record: haulLabel(haul), summary: [want.loads != null ? loadsText(want.loads) : null, want.tons != null ? tonsText(want.tons) : null].filter(Boolean).join(' \u00b7 ') || 'Haul report' });
  const rows = [
    P.row('job', 'Job', jobOf(haul)),
    P.row('date', 'Day', dayText(haul.date)),
    P.row('scheduled', 'Scheduled', [haul.start ? clockText(haul.start) : null, haul.end ? clockText(haul.end) : null].filter(Boolean).join(' to ') || 'No time set'),
  ];
  if (clean(haul.material)) rows.push(P.row('material', 'Material', clean(haul.material)));
  for (const k of REPORT_KEYS) {
    const [key, label, text] = FIELD[k];
    const was = before ? before[k] : null;
    const changed = JSON.stringify(was) !== JSON.stringify(want[k]);
    if (!before && want[k] == null) continue;
    if (before && !changed && want[k] == null) continue;
    rows.push(P.row(key, label, text(want[k]), before && changed ? { before: text(was) } : {}));
  }
  card.blocks.push({ heading: 'Haul report', rows });
  if (!before && !(input && clean(input.actual_start)) && want.actual_start && want.actual_start === clean(haul.start)) {
    card.notes.push('The actual start and end are the scheduled ones, as the driver page fills them in. Say the times if they were different.');
  }
  P.section(card, 'afterwards', 'Afterwards', [
    before ? 'Your report is sent to the office again, as the driver page\'s Update report sends it' : 'Sent to the office, as the driver page\'s Send report sends it',
    before ? 'Undo (for 24 hours, while the report is unchanged) sends it back as it was' : 'No Undo for a first report: change it again on the driver page, or ask Mathis to',
  ]);
  return {
    kind, verb: 'edit', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: `haul:${haul.id}`, basePrint: haulPrint(haul),
      before: { report: before, at: haul.report ? haul.report.at : null, date: haul.date, label: haulLabel(haul) }, after: want,
      request: { call: { handler: HANDLER, method: 'POST', query: {},
        body: Object.assign({ assignment_id: haul.id }, want, { expectUpdatedAt: haul.report ? haul.report.at : null }) } } }],
  };
}

const sentMessage = item => `Sent your report on ${item.before.label}.`;
const reportRun = {
  async preflight(ctx, row, item) {
    const got = await schedule(ctx, item.before.date, item.before.date);
    if (got.error) return { error: got.error, status: got.status };
    if (got.unlinked) return { error: UNLINKED, status: 403 };
    const h = got.list.find(x => x.id === idOf(item.record_id));
    if (!h) return { stale: true, why: `${item.before.label} is not on your schedule any more. Nothing was sent.` };
    if (haulPrint(h) !== item.base_print) return { stale: true, why: `Your report on ${item.before.label} changed since this card was made. Nothing was sent.` };
    return { ok: true, current: h };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (a.status === 200 && a.body && a.body.ok) {
      const r = await readReport(ctx.sql, ctx.authz.companyCode, item.record_id);
      return { outcome: 'landed', answer: a, after: Object.assign(reportView(r), { id: idOf(item.record_id) }), afterPrint: C.printOf(r), message: sentMessage(item) };
    }
    if (a.status === 404) return { outcome: 'stale', answer: a, why: `${item.before.label} is not on your schedule any more. Nothing was sent.` };
    // The handler's compare (expectUpdatedAt): the report changed since the card read it.
    if (a.status === 409 && a.body && a.body.error === 'changed') return { outcome: 'stale', answer: a, why: `Your report on ${item.before.label} changed since this card was made. Nothing was sent.` };
    return C.failure(a);
  },
  async landed(sql, row, item) {
    const r = await readReport(sql, row.company_code, item.record_id);
    if (!r || r.at === item.before.at || !sameReport(r, item.after)) return { landed: false };
    return { landed: true, after: Object.assign(reportView(r), { id: idOf(item.record_id) }), afterPrint: C.printOf(r), message: sentMessage(item) };
  },
};

async function reportUndoCheck(ctx, row, item) {
  const r = await readReport(ctx.sql, ctx.authz.companyCode, item.record_id);
  if (!r || C.printOf(r) !== item.after_print) return { reason: 'The report changed since, so Undo is no longer offered.' };
  if (!item.before || !item.before.report) return { reason: 'No Undo for a first report.' };
  return { ok: true, current: r };
}
const reportUndo = (b, row, item) => buildReport(b, null, { id: idOf(item.record_id), date: item.before.date, want: item.before.report });

// ── The registry entry ──────────────────────────────────────────────────────

const ROWS = ['job', 'date', 'scheduled', 'material', 'tons', 'loads', 'actual_start', 'actual_end', 'tickets', 'report_notes'];
const FIELDS = (() => {
  const out = C.cardFields({ platform: { rows: ROWS, sections: ['afterwards'] } });
  out.self = { rows: ROWS.slice(), sections: ['afterwards'], tags: [] };
  return out;
})();

const KINDS = {
  'driver.report': Object.assign({
    key: 'driver.report', family: 'driver', records: 'driver', verb: 'edit', danger: false, tool: 'propose_haul_report',
    policy: driverPolicy, cardTier: driverTier, cardFields: FIELDS, readerSees,
    inverse: item => (item && item.before && item.before.report ? 'driver.report' : null),
    noUndoAtLevel: () => 'Undo is not available at your level now.',
    noUndoNote: () => 'No Undo for a first report: change it again on the driver page, or ask Mathis to.',
    confirmText: null,
    touched: (row, item) => ({ kind: 'driver', divisions: [DIVISION], ids: [idOf(item && item.record_id)].filter(Boolean) }),
    undoCheck: reportUndoCheck, buildUndo: reportUndo,
    goneMessage() { return 'That haul is not on your schedule any more. Nothing was sent.'; },
  }, reportRun),
};

const BUILDERS = { propose_haul_report: buildReport };

module.exports = { DIVISION, TOOLS, KINDS, BUILDERS, driverPolicy, readerSees, _test: { haulLabel, reportOf, reportView, haulPrint, applyReport } };
