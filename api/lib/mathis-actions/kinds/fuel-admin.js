'use strict';
/**
 * Fuel Admin (PR 3, G5): the office's paths on everyone's fuel entries, its
 * vehicle list and its saved statement matches, each written by the page's
 * own handler, in-process as the confirming login:
 *
 *   fueladmin.approve-unapprove  POST /api/fuel-submissions?action=approve|unapprove&id=
 *   fueladmin.balance            POST ?action=balance { ids: [one], balance_status, balance_note }
 *   fueladmin.edit               PUT  ?id=  the whole entry, with expectUpdatedAt
 *   fueladmin.delete             DELETE ?id=   (red: the day and the truck typed)
 *   fuel.vehicle.create-edit     POST /api/fuel-vehicles   (with the id: an edit)
 *   fuel.vehicle.delete          DELETE ?id=   (red: the truck number typed)
 *   fuel.match.tick              PATCH /api/fuel-statement-matches?line_id=
 *   fuel.match.delete            DELETE ?id=   (red: the account and month typed)
 *
 * Who: Fuel Admin (the handlers' canAdmin: the fuel_admin division, or a
 * platform admin), as fuel-admin.html offers every one of these to anyone who
 * opens it. Filed under the division 'fuel_admin'.
 *
 * Not from chat: the bulk import and its undo, and saving a statement match
 * (a whole statement file run against the month): those stay on the page.
 * A balance mark is one entry a card; the page's bulk Balance stays the page's.
 */

const auth = require('../../auth');
const { FUEL_CARDS } = require('../../fuel-options');
const R = require('../resolve');
const { invoke } = require('../invoke');
const C = require('./common');
const TS = require('./timesheet').helpers;
const F = require('./fuel');

const { txt } = C;
const { clean, lower, isoAt, rowsOf, dayOf, dayText, needsOut } = TS;
const H = F.helpers;
const { entryOf, entryPrint, viewOf, readEntry, listEntries, entryLabel, deleteTyped, valueText, entryRows, editCard, idOf,
  STATUS_TEXT, BALANCE_TEXT, numOrNull, strOrNull, dateOnly, firstConfirmed } = H;
const HANDLER = F.HANDLER;
const DIVISION = F.ADMIN;
const LIST_DAYS = 45;
// The handler's BALANCE_KEYS: the four fields a statement is matched on.
const BALANCE_KEYS = ['work_date', 'gallons', 'truck_number', 'fuel_card'];

const S = F.S;
const NUM = F.NUM;
const WHO = S(120, 'Whose entry, by their sign-in name or the employee on it, as typed. Leave out unless the user named someone.');
const REF = { date: F.DATE, truck: F.TRUCK, employee: WHO, entry: F.ENTRY };
// G6: several entries on one card, each named as one entry is.
const ENTRIES = { type: 'array', maxItems: 25, items: { type: 'object', additionalProperties: false, properties: REF },
  description: 'Several entries given the same change, each named as one entry is (its day, truck, whose, or a choice\'s text). Instead of naming one entry on its own.' };
const MATCH = S(200, 'The saved statement match, by its fuel account and month as the user said it ("Guttman December"), or a choice\'s text from an earlier question.');
const TRUCK_NO = NUM('The truck number, as typed.');

const VEHICLE_PROPS = {
  new_truck_number: NUM('A new number for the truck, only when the user asked to renumber it.'),
  vin: S(32, 'The VIN, as typed.'),
  model_year: NUM('The model year, as typed (four digits).'),
  make: S(80, 'The make, as typed.'),
  ifta: { type: 'boolean', description: 'Whether the truck is IFTA-registered. Only when the user said so.' },
  ifta_sticker: S(60, 'The IFTA sticker, as typed.'),
  active: { type: 'boolean', description: 'false: retire the truck from the active list; true: make it active again. Only when the user said so.' },
  notes: S(500, 'Notes, the user\'s own words.'),
  account_refs: { type: 'array', maxItems: 4, description: 'What a fuel account calls this truck, as typed ("Guttman calls it 5894").',
    items: { type: 'object', additionalProperties: false, properties: { account: S(60, 'The fuel account (card) as the user said it.'), ref: S(60, 'The account\'s name for the truck, as typed; empty to clear it.') }, required: ['account'] } },
};
const VEHICLE_CLEAR = { type: 'array', maxItems: 5, items: { type: 'string', enum: ['vin', 'model_year', 'make', 'ifta_sticker', 'notes'] }, description: 'Fields the user asked to blank out.' };

const TOOLS = [
  {
    name: 'propose_fuel_approval', kind: 'fueladmin.approve-unapprove', family: 'fuel-admin', verb: 'edit', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare approving a submitted fuel entry in Fuel Admin, or un-approving an approved one (that also clears its balance mark), for the user to confirm. Several entries approved (or un-approved) together are one card: name them in entries (up to 25). Fuel Admin only.',
    oneDescription: 'Prepare approving a submitted fuel entry in Fuel Admin, or un-approving an approved one (that also clears its balance mark), for the user to confirm. One entry per card. Fuel Admin only.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: Object.assign({}, REF,
      { approve: { type: 'boolean', description: 'true: approve it; false: un-approve it (back to submitted).' }, entries: ENTRIES }), required: ['approve'] }),
  },
  {
    name: 'propose_fuel_balance', kind: 'fueladmin.balance', family: 'fuel-admin', verb: 'edit', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare marking an approved fuel entry balanced, an issue (with a note), or back to not balanced, in Fuel Admin, for the user to confirm. Several entries given the same mark are one card: name them in entries (up to 25). Fuel Admin only.',
    oneDescription: 'Prepare marking one approved fuel entry balanced, an issue (with a note), or back to not balanced, in Fuel Admin, for the user to confirm. One entry per card. Fuel Admin only.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: Object.assign({}, REF, {
      mark: { type: 'string', enum: ['balanced', 'issue', 'pending'], description: '"balanced", "issue", or "pending" (not balanced yet), as the user said.' },
      note: S(500, 'The issue\'s note, the user\'s own words. Only with an issue.'),
      entries: ENTRIES,
    }), required: ['mark'] }),
  },
  {
    name: 'propose_fuel_office_edit', kind: 'fueladmin.edit', family: 'fuel-admin', verb: 'edit', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare Fuel Admin\'s correction of a submitted or approved fuel entry (anyone\'s): any field of the form, for the user to confirm. A changed date, gallons, truck or fuel card clears the entry\'s balance mark. Fuel Admin only.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: Object.assign({}, REF, {
      set: { type: 'object', additionalProperties: false, properties: F.SET_PROPS, description: 'Only the fields the user asked to change.' }, clear: F.CLEAR }) }),
  },
  {
    name: 'propose_fuel_office_delete', kind: 'fueladmin.delete', family: 'fuel-admin', verb: 'delete', danger: true, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare DELETING a submitted or approved fuel entry for good in Fuel Admin (anyone\'s; the audit log keeps a copy). A draft is its owner\'s, on Fuel Submissions. The user must type the entry\'s day and truck to confirm. Fuel Admin only.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: REF }),
  },
  {
    name: 'propose_fuel_vehicle', kind: 'fuel.vehicle.create-edit', family: 'fuel-admin', verb: 'edit', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare adding a truck to Fuel Admin\'s vehicle list, or changing one on it (VIN, year, make, IFTA, active, notes, what a fuel account calls it), for the user to confirm. Fuel Admin only.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: Object.assign({ truck_number: TRUCK_NO }, VEHICLE_PROPS, { clear: VEHICLE_CLEAR }), required: ['truck_number'] }),
  },
  {
    name: 'propose_fuel_vehicle_delete', kind: 'fuel.vehicle.delete', family: 'fuel-admin', verb: 'delete', danger: true, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare DELETING a truck from Fuel Admin\'s vehicle list. The user must type the truck number to confirm. Fuel Admin only.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { truck_number: TRUCK_NO }, required: ['truck_number'] }),
  },
  {
    name: 'propose_fuel_match_line', kind: 'fuel.match.tick', family: 'fuel-admin', verb: 'edit', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare ticking one truck\'s line of a saved statement match as resolved (or un-ticking it), or its note, in Fuel Admin, for the user to confirm. Fuel Admin only.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      match: MATCH, truck_number: TRUCK_NO,
      resolved: { type: 'boolean', description: 'true: tick it resolved; false: un-tick it. Leave out to change only the note.' },
      note: S(500, 'The line\'s note, the user\'s own words.'),
      clear_note: { type: 'boolean', description: 'true when the user asked to blank the note.' },
    }, required: ['match', 'truck_number'] }),
  },
  {
    name: 'propose_fuel_match_delete', kind: 'fuel.match.delete', family: 'fuel-admin', verb: 'delete', danger: true, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare DELETING a saved statement match for good in Fuel Admin (its trucks stop counting it in the repeat-offender history). The user must type its account and month to confirm. Fuel Admin only.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { match: MATCH }, required: ['match'] }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

const no = reason => ({ ok: false, tier: 'none', reason });

/** Fuel Admin: the handlers' canAdmin (the fuel_admin division, or a platform admin), as fuel-admin.html. */
function adminPolicy(authz, division) {
  if (!authz) return no('Your access could not be verified.');
  if (division !== DIVISION) return no('This is Fuel Admin\'s.');
  if (!auth.hasDivisionAccess(authz, DIVISION) && !authz.isPlatformAdmin) return no('Only Fuel Admin can do this.');
  return { ok: true, tier: authz.isPlatformAdmin ? 'platform' : 'admin' };
}
function adminTier(authz, division) {
  const p = adminPolicy(authz, division);
  return p.ok ? p.tier : 'none';
}

// ── Entries ─────────────────────────────────────────────────────────────────

/** The entries Fuel Admin's grid lists (GET ?scope=all), on the day named or the last weeks. */
async function officeEntries(b, input, status) {
  const d = dayOf(b, input && input.date);
  if (d.error) return { error: d.error };
  const from = d.iso || R.shiftIso(b.today, -LIST_DAYS);
  const to = d.iso || R.shiftIso(b.today, 1);
  const r = await listEntries(b.ctx, { scope: 'all', status: status || '', from, to });
  if (r.error) return r;
  let list = r.list;
  const who = clean(input && input.employee);
  if (who) {
    if (!b.inTyped(who)) return { error: `Use the user's own words for whose entry: ${who.slice(0, 60)} is not in what they typed.` };
    const words = R.tokens(who);
    list = list.filter(e => words.every(w => R.tokens(`${e.username} ${e.employee_username || ''}`).includes(w)));
  }
  return { list, day: d.iso || null };
}
const officeLabel = e => `${entryLabel(e)} (${e.employee_username || e.username})`;

/**
 * The entry the user named among Fuel Admin's: by its day (officeEntries),
 * its truck, whose it is, or a choice sent back ("12/16 truck 412
 * (casey.r)"); else a question.
 */
async function pickOffice(b, input, { kind, status, what }) {
  const P = C.preview();
  const got = await officeEntries(b, input, status);
  if (got.error) return { out: { error: got.error } };
  const list = got.list;
  if (!list.length) return { out: { refused: `There is no ${what}${got.day ? ` for ${R.shortDate(got.day)}` : ' in the last weeks'} in Fuel Admin.`, kind, division: DIVISION } };
  const labels = C.uniqueLabels(list, officeLabel, e => e.id);
  const lab = e => labels.get(e.id);
  const choice = clean(input && input.entry);
  if (choice) {
    const hit = list.filter(e => R.norm(lab(e)) === R.norm(choice));
    if (hit.length === 1 && b.typed.some(t => R.norm(t) === R.norm(lab(hit[0])))) return { entry: hit[0] };
  }
  let pool = list;
  if (input && input.truck != null && input.truck !== '') {
    const n = Number(input.truck);
    if (!R.anchoredNumber(n, b.typed)) return { out: { error: `Use the user's own truck number: ${input.truck} is not in what they typed.` } };
    pool = pool.filter(e => e.truck_number === n);
  }
  if (pool.length === 1) return { entry: pool[0] };
  return { out: needsOut(P, kind, DIVISION, 'entry', pool.length ? `Which ${what}?` : `No ${what} matches that. Which one?`, (pool.length ? pool : list).map(lab)) };
}

// ── Several entries on one card (G6) ────────────────────────────────────────

const refText = r => [clean(r && r.entry), clean(r && r.date), r && r.truck != null && r.truck !== '' ? `truck ${r.truck}` : '', clean(r && r.employee)]
  .filter(Boolean).join(' ');
/**
 * entries: the same approval, or the same balance mark, on several entries,
 * one card (./multi.js): each entry resolved and checked as its own card
 * would be, all or nothing at the confirm (execute.js).
 */
function manyEntries(one, title) {
  return async (b, input) => {
    const list = Array.isArray(input && input.entries) ? input.entries : null;
    if (!list || !list.length) return one(b, input);
    if (Object.keys(REF).some(k => input[k] != null && input[k] !== '')) return { error: 'Name the entries in entries only, not one on its own as well.' };
    const rest = Object.assign({}, input);
    delete rest.entries;
    return require('./multi').buildMany(b, list, ref => one(b, Object.assign({}, rest, ref)), {
      noun: 'fuel entries', one: 'fuel entry', which: refText, title: n => title(n, input),
    });
  };
}
const approvalMany = manyEntries((b, input) => buildApproval(b, input), (n, input) => `${input.approve ? 'Approve' : 'Un-approve'} ${n} fuel entries`);
const balanceMany = manyEntries((b, input) => buildBalance(b, input), (n, input) => `Balance ${n} fuel entries \u00b7 ${BALANCE_TEXT[input.mark] || input.mark}`);

// ── fueladmin.approve-unapprove ─────────────────────────────────────────────

async function buildApproval(b, input, preset) {
  const kind = 'fueladmin.approve-unapprove';
  const P = C.preview();
  const pol = adminPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let cur, approve, restore = null;
  if (preset) ({ entry: cur, approve, restoreBalance: restore } = preset);
  else {
    if (typeof (input && input.approve) !== 'boolean') return { error: 'Say whether to approve it or un-approve it.' };
    approve = input.approve;
    const p = await pickOffice(b, input, { kind, status: approve ? 'submitted' : 'approved', what: approve ? 'submitted entry' : 'approved entry' });
    if (!p.entry) return p.out;
    cur = p.entry;
  }
  const now = await readEntry(b.sql, b.co, cur.id);
  if (!now) return { error: `${entryLabel(cur)} is gone. Nothing was prepared.` };
  cur = now;
  if (approve && cur.status !== 'submitted') return { refused: `Only submitted entries can be approved: ${entryLabel(cur)} is ${cur.status}.`, kind, division: DIVISION };
  if (!approve && cur.status !== 'approved') return { refused: `Only approved entries can be un-approved: ${entryLabel(cur)} is ${cur.status}.`, kind, division: DIVISION };
  if (approve) {
    const missing = H.missingOf(cur);
    if (missing.length) return { refused: `${entryLabel(cur)} is missing ${missing.join(', ')}. Fill it in before approving.`, kind, division: DIVISION };
  }
  const to = approve ? 'approved' : 'submitted';
  const card = P.baseCard(b, { kind, division: DIVISION, title: `${approve ? 'Approve' : 'Un-approve'} a fuel entry \u00b7 ${dayText(cur.work_date)}`, record: entryLabel(cur),
    summary: `${cur.employee_username || cur.username} \u00b7 ${valueText('gallons', cur.gallons)} \u00b7 ${STATUS_TEXT[to]}` });
  const rows = entryRows(P, viewOf(cur), { all: true, owner: cur.username, status: { after: STATUS_TEXT[to], before: STATUS_TEXT[cur.status] } });
  const clears = !approve && cur.balance_status !== 'pending';
  const puts = approve && restore && restore.status && restore.status !== 'pending';
  if (clears) rows.push(P.row('balance', 'Balance', BALANCE_TEXT.pending, { before: BALANCE_TEXT[cur.balance_status] || cur.balance_status }));
  if (puts) rows.push(P.row('balance', 'Balance', BALANCE_TEXT[restore.status], { before: BALANCE_TEXT[cur.balance_status] }));
  if (puts && restore.note) rows.push(P.row('balance_note', 'Balance note', restore.note));
  card.blocks.push({ heading: 'Fuel entry', rows });
  if (clears) card.notes.push(`Un-approving clears its balance mark (${BALANCE_TEXT[cur.balance_status]}${cur.balance_note ? `: ${cur.balance_note}` : ''}), as the page does.`);
  P.section(card, 'afterwards', 'Afterwards', [
    approve ? 'Approved in Fuel Admin, under your name: it can be balanced against the month\'s statements' : 'Back to submitted in Fuel Admin: it leaves the approved entries and its approval is cleared',
    puts ? 'Its balance mark is put back as it was before it was un-approved' : null,
    `Undo (for 24 hours, while the entry is unchanged) ${approve ? 'un-approves it' : 'approves it again'}${clears ? ' and puts its balance mark back' : ''}`,
  ]);
  return {
    kind, verb: 'edit', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: `fuel:${cur.id}`, basePrint: entryPrint(cur),
      before: { status: cur.status, at: cur.updated_at, balance: cur.balance_status, note: cur.balance_note, label: entryLabel(cur) },
      after: { status: to }, request: { call: { handler: HANDLER, method: 'POST', query: { action: approve ? 'approve' : 'unapprove', id: cur.id }, body: {} },
        restoreBalance: puts ? { status: restore.status, note: restore.note || null } : null } }],
  };
}

const statusMessage = (e, to) => (to === 'approved' ? `Approved ${entryLabel(e)}.` : `Un-approved ${entryLabel(e)}: it is back to submitted.`);
/** An approval that was to set a balance mark back, and did not (null: it did, or had none to set). */
function markShort(e, mark) {
  if (!mark || !mark.status || !e || e.status !== 'approved') return null;
  if (e.balance_status === mark.status && (e.balance_note || null) === (mark.note || null)) return null;
  return `its balance mark (${BALANCE_TEXT[mark.status] || mark.status}${mark.note ? `: ${mark.note}` : ''}) could not be set again, so set it in Fuel Admin`;
}
const shortMessage = (msg, short) => (short ? `${msg.replace(/\.$/, '')}, but ${short}.` : msg);

const approvalRun = {
  async preflight(ctx, row, item) {
    const now = await readEntry(ctx.sql, ctx.authz.companyCode, item.record_id);
    if (!now) return { gone: true };
    if (entryPrint(now) !== item.base_print) return { stale: true, why: `${(row.card && row.card.record) || 'The entry'} changed since this card was made. Nothing was changed.` };
    return { ok: true, current: now };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (!(a.status === 200 && a.body && a.body.ok && a.body.entry)) {
      if (a.status === 404) return { outcome: 'gone', answer: a };
      return C.failure(a);
    }
    let e = entryOf(a.body.entry);
    const mark = item.request.restoreBalance;
    if (mark && mark.status && e.status === 'approved') {
      const m = await C.runCall(ctx, { handler: HANDLER, method: 'POST', query: { action: 'balance' }, body: { ids: [e.id], balance_status: mark.status, balance_note: mark.note || null } });
      if (m.status === 200 && m.body && Array.isArray(m.body.entries) && m.body.entries[0]) e = entryOf(m.body.entries[0]);
    }
    // The balance mark is part of this change (an Undo of an un-approve):
    // approved again without it is a change that landed only in part.
    const short = markShort(e, mark);
    return { outcome: 'landed', answer: a, after: { status: e.status, id: e.id, balance: e.balance_status, note: e.balance_note }, afterPrint: entryPrint(e),
      message: shortMessage(statusMessage(e, item.after.status), short), ...(short ? { short } : {}) };
  },
  async landed(sql, row, item) {
    const now = await readEntry(sql, row.company_code, item.record_id);
    if (!now || now.status !== item.after.status || now.updated_at === (item.before && item.before.at)) return { landed: false };
    const short = markShort(now, item.request && item.request.restoreBalance);
    return { landed: true, after: { status: now.status, id: now.id, balance: now.balance_status, note: now.balance_note }, afterPrint: entryPrint(now),
      message: shortMessage(statusMessage(now, item.after.status), short), ...(short ? { short } : {}) };
  },
  goneMessage() { return 'That fuel entry is gone. Nothing was changed.'; },
};

async function entryUndoCheck(ctx, row, item) {
  const now = await readEntry(ctx.sql, ctx.authz.companyCode, item.record_id);
  if (!now || entryPrint(now) !== item.after_print) return { reason: 'The entry changed since, so Undo is no longer offered.' };
  return { ok: true, current: now };
}
function approvalUndo(b, row, item, check) {
  const wasApprove = item.after && item.after.status === 'approved';
  const bf = item.before || {};
  return buildApproval(b, null, { entry: check.current, approve: !wasApprove,
    restoreBalance: !wasApprove && bf.balance && bf.balance !== 'pending' ? { status: bf.balance, note: bf.note || null } : null });
}

// ── fueladmin.balance ───────────────────────────────────────────────────────

async function buildBalance(b, input, preset) {
  const kind = 'fueladmin.balance';
  const P = C.preview();
  const pol = adminPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let cur, mark, note;
  if (preset) ({ entry: cur, mark, note } = preset);
  else {
    mark = input && input.mark;
    if (!['balanced', 'issue', 'pending'].includes(mark)) return { error: 'Say whether to mark it balanced, an issue, or not balanced yet.' };
    note = clean(input && input.note) || null;
    if (note && mark !== 'issue') return { error: 'A note goes with an issue only: a balanced entry carries none.' };
    if (note && !b.inTyped(note)) return { error: 'The note must be the user\'s own words.' };
    const p = await pickOffice(b, input, { kind, status: 'approved', what: 'approved entry' });
    if (!p.entry) return p.out;
    cur = p.entry;
  }
  const now = await readEntry(b.sql, b.co, cur.id);
  if (!now) return { error: `${entryLabel(cur)} is gone. Nothing was prepared.` };
  cur = now;
  if (cur.status !== 'approved') return { refused: `${entryLabel(cur)} is not approved yet: balancing comes after the daily review.`, kind, division: DIVISION };
  const wantNote = mark === 'issue' ? note : null;
  if (cur.balance_status === mark && (cur.balance_note || null) === wantNote) return { error: `${entryLabel(cur)} is already marked ${BALANCE_TEXT[mark].toLowerCase()}. Nothing was prepared.` };
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Balance a fuel entry \u00b7 ${dayText(cur.work_date)}`, record: entryLabel(cur),
    summary: `${cur.employee_username || cur.username} \u00b7 ${valueText('gallons', cur.gallons)} \u00b7 ${BALANCE_TEXT[mark]}` });
  const rows = entryRows(P, viewOf(cur), { owner: cur.username });
  rows.push(P.row('balance', 'Balance', BALANCE_TEXT[mark], { before: BALANCE_TEXT[cur.balance_status] || cur.balance_status }));
  if (wantNote || cur.balance_note) rows.push(P.row('balance_note', 'Balance note', wantNote || 'None', cur.balance_note !== wantNote ? { before: cur.balance_note || 'None' } : {}));
  card.blocks.push({ heading: 'Fuel entry', rows });
  P.section(card, 'afterwards', 'Afterwards', [
    mark === 'pending' ? 'Back to not balanced in Fuel Admin: who balanced it is cleared' : `Marked ${BALANCE_TEXT[mark].toLowerCase()} in Fuel Admin, under your name`,
    'Undo (for 24 hours, while the entry is unchanged) puts its balance mark back as it was',
  ]);
  return {
    kind, verb: 'edit', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: `fuel:${cur.id}`, basePrint: entryPrint(cur),
      before: { at: cur.updated_at, balance: cur.balance_status, note: cur.balance_note, label: entryLabel(cur) }, after: { balance: mark, note: wantNote },
      request: { call: { handler: HANDLER, method: 'POST', query: { action: 'balance' }, body: { ids: [cur.id], balance_status: mark, balance_note: wantNote } } } }],
  };
}

const balanceMessage = (e, mark) => (mark === 'pending' ? `${entryLabel(e)} is not balanced any more.` : `Marked ${entryLabel(e)} ${BALANCE_TEXT[mark].toLowerCase()}.`);

const balanceRun = {
  preflight: approvalRun.preflight,
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    const got = a.body && Array.isArray(a.body.entries) ? a.body.entries.map(entryOf).find(e => e.id === idOf(item.record_id)) : null;
    if (a.status === 200 && a.body && a.body.ok && got) {
      return { outcome: 'landed', answer: a, after: { balance: got.balance_status, note: got.balance_note, id: got.id }, afterPrint: entryPrint(got),
        message: balanceMessage(got, item.after.balance) };
    }
    return C.failure(a);
  },
  async landed(sql, row, item) {
    const now = await readEntry(sql, row.company_code, item.record_id);
    if (!now || now.balance_status !== item.after.balance || (now.balance_note || null) !== (item.after.note || null)
      || now.updated_at === (item.before && item.before.at)) return { landed: false };
    return { landed: true, after: { balance: now.balance_status, note: now.balance_note, id: now.id }, afterPrint: entryPrint(now), message: balanceMessage(now, item.after.balance) };
  },
  goneMessage() { return 'That fuel entry is gone. Nothing was changed.'; },
};
const balanceUndo = (b, row, item, check) => buildBalance(b, null, { entry: check.current, mark: (item.before && item.before.balance) || 'pending', note: (item.before && item.before.note) || null });

// ── fueladmin.edit ──────────────────────────────────────────────────────────

/** What else the office's save does: a moved key figure clears the balance mark (the handler's resetBalance); an Undo puts it back. */
function balanceEffects(cur, restore) {
  return ({ changed }) => {
    const P = C.preview();
    const out = { rows: [], notes: [], request: { restoreBalance: null } };
    const moves = changed.some(k => BALANCE_KEYS.includes(k));
    if (cur.balance_status !== 'pending' && moves) {
      out.rows.push(P.row('balance', 'Balance', BALANCE_TEXT.pending, { before: BALANCE_TEXT[cur.balance_status] }));
      out.notes.push(`The balance mark is cleared (it was ${BALANCE_TEXT[cur.balance_status].toLowerCase()}): the date, gallons, truck or fuel card moves, as the page's save does.`);
    }
    if (restore && restore.status && restore.status !== 'pending' && cur.status === 'approved') {
      out.rows.push(P.row('balance', 'Balance', BALANCE_TEXT[restore.status], { before: BALANCE_TEXT[cur.balance_status] }));
      if (restore.note && restore.note !== cur.balance_note) out.rows.push(P.row('balance_note', 'Balance note', restore.note, { before: cur.balance_note || 'None' }));
      out.notes.push('Its balance mark is put back as it was before the change.');
      out.request.restoreBalance = { status: restore.status, note: restore.note || null };
    }
    out.afterwards = [
      'Saved as Fuel Admin\'s correction: the audit log keeps the entry as it is now',
      'Undo (for 24 hours, while the entry is unchanged) puts it back as it was',
    ];
    return out;
  };
}

async function buildOfficeEdit(b, input, preset) {
  const kind = 'fueladmin.edit';
  const pol = adminPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let cur;
  if (preset) cur = preset.entry;
  else {
    const p = await pickOffice(b, input, { kind, status: 'submitted_approved', what: 'submitted or approved entry' });
    if (!p.entry) return p.out;
    cur = p.entry;
  }
  const now = await readEntry(b.sql, b.co, cur.id);
  if (!now) return { error: `${entryLabel(cur)} is gone. Nothing was prepared.` };
  cur = now;
  if (cur.status !== 'submitted' && cur.status !== 'approved') return { refused: `${entryLabel(cur)} is a draft: it is its owner's to change on Fuel Submissions.`, kind, division: DIVISION };
  return editCard(b, { kind, division: DIVISION, cur, input, want: preset && preset.want, owner: cur.username, complete: true,
    title: `Correct a fuel entry \u00b7 ${dayText(cur.work_date)}`, extra: balanceEffects(cur, preset && preset.restoreBalance) });
}

async function officeEditUndoCheck(ctx, row, item) {
  const c = await entryUndoCheck(ctx, row, item);
  if (!c.ok) return c;
  if (c.current.status !== 'submitted' && c.current.status !== 'approved') return { reason: 'The entry is no longer submitted or approved, so Undo is no longer offered.' };
  return c;
}
function officeEditUndo(b, row, item, check) {
  const bf = item.before || {};
  const restore = bf.balance && bf.balance !== 'pending' && check.current.balance_status === 'pending' ? { status: bf.balance, note: bf.note || null } : null;
  return buildOfficeEdit(b, null, { entry: check.current, want: viewOf(bf), restoreBalance: restore });
}

// ── fueladmin.delete ────────────────────────────────────────────────────────

/** Fuel Admin's grid lists submitted and approved entries only: someone's draft is their own unfinished work (fuel-admin.html's applyFilters). */
const draftIsOwners = e => `${entryLabel(e)} is a draft: it is its owner's to delete on Fuel Submissions.`;

async function buildOfficeDelete(b, input) {
  const kind = 'fueladmin.delete';
  const P = C.preview();
  const pol = adminPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const p = await pickOffice(b, input, { kind, status: 'submitted_approved', what: 'submitted or approved entry' });
  if (!p.entry) return p.out;
  const cur = await readEntry(b.sql, b.co, p.entry.id);
  if (!cur) return { error: `${entryLabel(p.entry)} is gone already. Nothing was prepared.` };
  if (cur.status !== 'submitted' && cur.status !== 'approved') return { refused: draftIsOwners(cur), kind, division: DIVISION };
  const typed = deleteTyped(cur);
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Delete a fuel entry \u00b7 ${dayText(cur.work_date)}`, record: entryLabel(cur),
    summary: `${cur.employee_username || cur.username} \u00b7 ${valueText('gallons', cur.gallons)} \u00b7 ${STATUS_TEXT[cur.status] || cur.status}` });
  card.blocks.push({ heading: 'Fuel entry', rows: entryRows(P, viewOf(cur), { all: true, owner: cur.username, status: { after: 'Deleted', before: STATUS_TEXT[cur.status] || cur.status } }) });
  if (cur.import_batch) card.notes.push('It came in with an import: deleting it takes it out of that import too.');
  P.section(card, 'afterwards', 'Afterwards', [
    'Deleted for good: it is permanent, and the audit log keeps a copy of the entry as it was',
    'No Undo',
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  return {
    kind, verb: 'delete', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: `fuel:${cur.id}`, basePrint: entryPrint(cur), before: cur, after: null,
      request: { call: { handler: HANDLER, method: 'DELETE', query: { id: cur.id }, body: {} }, confirmText: typed } }],
  };
}

/** The confirm of the office's delete: the entry's own checks, and never a draft (a card made before the grid's rule was kept here). */
function officeDeleteRun() {
  const base = H.deleteRunFor('fuel entry');
  return Object.assign({}, base, {
    async preflight(ctx, row, item) {
      const p = await base.preflight(ctx, row, item);
      if (p.ok && p.current.status !== 'submitted' && p.current.status !== 'approved') return { stale: true, why: `${draftIsOwners(p.current)} Nothing was deleted.` };
      return p;
    },
  });
}

// ── Vehicles ────────────────────────────────────────────────────────────────

const VEH = () => require('../../../fuel-vehicles')._test;
function vehicleOf(v) {
  return {
    id: txt(v.id), truck_number: numOrNull(v.truck_number), vin: strOrNull(v.vin), model_year: numOrNull(v.model_year), make: strOrNull(v.make),
    ifta: v.ifta === true, ifta_sticker: strOrNull(v.ifta_sticker), active: v.active !== false, notes: strOrNull(v.notes),
    account_refs: v.account_refs && typeof v.account_refs === 'object' && !Array.isArray(v.account_refs) ? Object.assign({}, v.account_refs) : {},
    created_at: isoAt(v.created_at), updated_at: isoAt(v.updated_at),
  };
}
const VKEYS = ['truck_number', 'vin', 'model_year', 'make', 'ifta', 'ifta_sticker', 'active', 'notes', 'account_refs'];
const vehicleView = v => Object.fromEntries(VKEYS.map(k => [k, k === 'account_refs' ? sortedRefs(v.account_refs) : v[k] == null ? null : v[k]]));
const sortedRefs = r => Object.fromEntries(Object.keys(r || {}).filter(k => r[k]).sort().map(k => [k, r[k]]));
const vehiclePrint = v => C.printOf(v ? { id: v.id, at: v.updated_at } : null);
const sameVehicle = (a, b) => JSON.stringify(vehicleView(a)) === JSON.stringify(vehicleView(b));

async function readVehicles(sql, co) {
  return rowsOf(await sql`SELECT * FROM fuel_vehicles WHERE company_code = ${co} ORDER BY truck_number`).map(vehicleOf);
}
async function readVehicle(sql, co, id) {
  const n = Number(idOf(id));
  if (!Number.isFinite(n)) return null;
  const r = rowsOf(await sql`SELECT * FROM fuel_vehicles WHERE company_code = ${co} AND id = ${n}`)[0];
  return r ? vehicleOf(r) : null;
}
/** The vehicle list as Fuel Admin's Vehicles tab reads it (GET ?include_inactive=1). */
async function listVehicles(ctx) {
  const r = await invoke('fuel-vehicles', { method: 'GET', query: { include_inactive: '1' }, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.vehicles)) return { error: C.answerWords(r.body, 'The vehicle list could not be read.') };
  return { list: r.body.vehicles.map(vehicleOf) };
}
const truckText = n => `Truck ${R.qtyText(n)}`;
const refsText = r => { const k = Object.keys(r || {}).filter(x => r[x]); return k.length ? k.map(x => `${x}: ${r[x]}`).join(', ') : 'None'; };
const vText = (k, v) => (k === 'ifta' ? (v ? 'Yes' : 'No') : k === 'active' ? (v ? 'Active' : 'Retired') : k === 'account_refs' ? refsText(v)
  : v == null || v === '' ? 'Blank' : k === 'truck_number' || k === 'model_year' ? String(v) : txt(v));
const VLABEL = { truck_number: 'Truck number', vin: 'VIN', model_year: 'Year', make: 'Make', ifta: 'IFTA', ifta_sticker: 'IFTA sticker', active: 'On the list',
  notes: 'Notes', account_refs: 'What the fuel accounts call it' };
const VROW = { truck_number: 'truck', vin: 'vin', model_year: 'year', make: 'make', ifta: 'ifta', ifta_sticker: 'sticker', active: 'active', notes: 'vnotes', account_refs: 'refs' };
function vehicleRows(P, after, before) {
  return VKEYS.filter(k => !before || JSON.stringify(vehicleView(before)[k]) !== JSON.stringify(vehicleView(after)[k]) || k === 'truck_number')
    .filter(k => before || k === 'truck_number' || k === 'active' || k === 'ifta' || (k === 'account_refs' ? Object.keys(after.account_refs || {}).length : after[k] != null))
    .map(k => P.row(VROW[k], VLABEL[k], vText(k, after[k]), before && JSON.stringify(vehicleView(before)[k]) !== JSON.stringify(vehicleView(after)[k]) ? { before: vText(k, before[k]) } : {}));
}
/** The body the Vehicles tab's Save sends: the whole record. */
const vehicleBody = v => ({ truck_number: v.truck_number, vin: v.vin, model_year: v.model_year, make: v.make, ifta: v.ifta, ifta_sticker: v.ifta_sticker,
  active: v.active, notes: v.notes, account_refs: sortedRefs(v.account_refs) });

function applyVehicle(b, base, input) {
  const v = Object.assign({}, base, { account_refs: Object.assign({}, base.account_refs || {}) });
  const i = input || {};
  if (i.new_truck_number != null) {
    if (!R.anchoredNumber(i.new_truck_number, b.typed)) return { error: `Use the user's own truck number: ${i.new_truck_number} is not in what they typed.` };
    v.truck_number = Number(i.new_truck_number);
  }
  for (const k of ['vin', 'make', 'ifta_sticker', 'notes']) {
    if (i[k] == null || i[k] === '') continue;
    if (!b.inTyped(i[k])) return { error: `Use the user's own words: ${clean(i[k]).slice(0, 60)} is not in what they typed.` };
    v[k] = clean(i[k]);
  }
  if (i.model_year != null) {
    if (!R.anchoredNumber(i.model_year, b.typed)) return { error: `Use the user's own year: ${i.model_year} is not in what they typed.` };
    v.model_year = Number(i.model_year);
  }
  if (typeof i.ifta === 'boolean') {
    if (!b.typed.some(t => /\bifta\b/i.test(t))) return { error: 'Use the user\'s own words: they did not mention IFTA.' };
    v.ifta = i.ifta;
  }
  if (typeof i.active === 'boolean') {
    if (!b.typed.some(t => /\b(?:active|inactive|retire[sd]?|retiring|reactivat\w*|un-?retire\w*|back\s+on|off\s+the\s+list|sold|scrapped)\b/i.test(t))) {
      return { error: 'Use the user\'s own words: they did not say to retire the truck or make it active.' };
    }
    v.active = i.active;
  }
  for (const r of Array.isArray(i.account_refs) ? i.account_refs : []) {
    const acct = FUEL_CARDS.find(c => R.tokens(c)[0] === R.tokens(r.account)[0]);
    if (!acct || acct === 'Bulk Fuel \u2013 No card') return { error: `"${clean(r.account).slice(0, 40)}" is not one of the fuel accounts.` };
    if (!b.inTyped(r.account)) return { error: `Use the user's own words for the account: ${clean(r.account).slice(0, 40)} is not in what they typed.` };
    const ref = clean(r.ref);
    if (ref && !b.inTyped(ref)) return { error: `Use the user's own words: ${ref.slice(0, 40)} is not in what they typed.` };
    if (ref) v.account_refs[acct] = ref; else delete v.account_refs[acct];
  }
  for (const k of Array.isArray(i.clear) ? i.clear : []) if (['vin', 'model_year', 'make', 'ifta_sticker', 'notes'].includes(k)) v[k] = null;
  // The handler's own normalize: a VIN in capitals without spaces, a sticker only on an IFTA truck.
  const n = VEH().normalizeVehicle(vehicleBody(v));
  if (n.error) return { error: n.error };
  return { view: Object.assign(vehicleOf(Object.assign({}, n.data, { account_refs: n.data.account_refs || {} })), { id: base.id || '' }) };
}

async function buildVehicle(b, input, preset) {
  const kind = 'fuel.vehicle.create-edit';
  const P = C.preview();
  const pol = adminPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const vs = await listVehicles(b.ctx);
  if (vs.error) return { error: vs.error };
  let cur = null, after;
  if (preset && preset.create) {
    after = vehicleOf(preset.create);
  } else if (preset) {
    cur = preset.vehicle;
    after = Object.assign(vehicleOf(Object.assign({}, cur, preset.want)), { id: cur.id });
  } else {
    const n = Number(input && input.truck_number);
    if (!Number.isFinite(n) || !R.anchoredNumber(n, b.typed)) return { error: `Use the user's own truck number: ${input && input.truck_number} is not in what they typed.` };
    cur = vs.list.find(v => v.truck_number === n) || null;
    const r = applyVehicle(b, cur || vehicleOf({ truck_number: n, active: true, ifta: false }), input);
    if (r.error) return { error: r.error };
    after = r.view;
  }
  if (cur && sameVehicle(cur, after)) return { error: `${truckText(cur.truck_number)} already reads that way. Nothing was prepared.` };
  const clash = vs.list.find(v => v.truck_number === after.truck_number && (!cur || v.id !== cur.id));
  if (clash && cur) return { refused: `${truckText(after.truck_number)} is already on the list. Change that one instead of moving this one onto its number.`, kind, division: DIVISION };
  if (clash && !cur) return { error: `${truckText(after.truck_number)} is on the list now. Ask again to change it.` };
  const create = !cur;
  const card = P.baseCard(b, { kind, division: DIVISION, title: create ? `Add ${truckText(after.truck_number)} to the vehicle list` : `Change ${truckText(cur.truck_number)} on the vehicle list`,
    record: truckText(cur ? cur.truck_number : after.truck_number), summary: create ? 'A new vehicle' : VKEYS.filter(k => JSON.stringify(vehicleView(cur)[k]) !== JSON.stringify(vehicleView(after)[k])).map(k => VLABEL[k]).join(', ') });
  card.blocks.push({ heading: 'Vehicle', rows: vehicleRows(P, after, cur) });
  if (cur && cur.truck_number !== after.truck_number) card.notes.push('The fuel entries that name the old number keep it: only the vehicle list changes.');
  P.section(card, 'afterwards', 'Afterwards', [
    create ? 'On Fuel Admin\'s vehicle list, as the Vehicles tab adds it' : 'Saved on Fuel Admin\'s vehicle list, as the Vehicles tab saves it',
    create ? (preset ? 'It is added again as it was before it was deleted' : null) : null,
    create ? 'Undo (for 24 hours, while it is unchanged) deletes it, with its truck number typed' : 'Undo (for 24 hours, while it is unchanged) puts it back as it was',
  ]);
  const body = vehicleBody(after);
  return {
    kind, verb: 'edit', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: create ? `vehicle:new:${after.truck_number}` : `vehicle:${cur.id}`,
      basePrint: create ? C.printOf({ truck: after.truck_number, none: true }) : vehiclePrint(cur),
      before: cur ? Object.assign(vehicleView(cur), { id: cur.id, at: cur.updated_at }) : null, after: vehicleView(after),
      request: { mode: create ? 'create' : 'edit', call: { handler: 'fuel-vehicles', method: 'POST', query: {},
        body: create ? body : Object.assign({ id: cur.id }, body, { expectUpdatedAt: cur.updated_at }) } } }],
  };
}

const vehicleMessage = (item, v) => `${item.request.mode === 'create' ? 'Added' : 'Saved'} ${truckText(v.truck_number)} on the vehicle list.`;
const vehicleRun = {
  async preflight(ctx, row, item) {
    const co = ctx.authz.companyCode;
    if (item.request.mode === 'create') {
      const taken = (await readVehicles(ctx.sql, co)).find(v => v.truck_number === item.after.truck_number);
      if (taken) return { stale: true, why: `${truckText(item.after.truck_number)} was added to the vehicle list since this card was made. Nothing was saved.` };
      return { ok: true, current: null };
    }
    const now = await readVehicle(ctx.sql, co, item.record_id);
    if (!now) return { gone: true };
    if (vehiclePrint(now) !== item.base_print) return { stale: true, why: `${(row.card && row.card.record) || 'The vehicle'} changed since this card was made. Nothing was saved.` };
    return { ok: true, current: now };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (a.status === 200 && a.body && a.body.ok && a.body.vehicle) {
      const v = vehicleOf(a.body.vehicle);
      return { outcome: 'landed', answer: a, after: Object.assign(vehicleView(v), { id: v.id }), afterPrint: vehiclePrint(v), message: vehicleMessage(item, v) };
    }
    // The handler's compare (expectUpdatedAt): the truck changed since the card read it.
    if (a.status === 409 && a.body && a.body.error === 'changed') return { outcome: 'stale', answer: a, why: C.answerWords(a.body) };
    if (a.status === 404) return { outcome: 'gone', answer: a };
    return C.failure(a);
  },
  /** After an interrupted attempt: the truck as the card showed it, written since this card was first confirmed (an add found so is adopted: no Undo). */
  async landed(sql, row, item) {
    const since = await firstConfirmed(sql, row);
    if (!since || !item.after) return { landed: false };
    if (item.request.mode === 'create') {
      const hit = (await readVehicles(sql, row.company_code)).find(v => v.truck_number === item.after.truck_number);
      if (!hit || Date.parse(hit.created_at) < Date.parse(since) || !sameVehicle(hit, item.after)) return { landed: false };
      return { landed: true, after: Object.assign(vehicleView(hit), { id: hit.id, adopted: true }), afterPrint: vehiclePrint(hit), message: vehicleMessage(item, hit) };
    }
    const now = await readVehicle(sql, row.company_code, item.record_id);
    if (!now || now.updated_at === (item.before && item.before.at) || !sameVehicle(now, item.after)) return { landed: false };
    return { landed: true, after: Object.assign(vehicleView(now), { id: now.id }), afterPrint: vehiclePrint(now), message: vehicleMessage(item, now) };
  },
  goneMessage() { return 'That vehicle is gone from the list. Nothing was changed.'; },
};
async function vehicleUndoCheck(ctx, row, item) {
  const id = item.after && item.after.id;
  const now = id ? await readVehicle(ctx.sql, ctx.authz.companyCode, id) : null;
  if (!now || vehiclePrint(now) !== item.after_print) return { reason: 'The vehicle changed since, so Undo is no longer offered.' };
  return { ok: true, current: now };
}
function vehicleUndo(b, row, item, check) {
  if (item.request && item.request.mode === 'create') return buildVehicleDelete(b, null, { vehicle: check.current });
  const want = Object.assign({}, item.before);
  delete want.id; delete want.at;
  return buildVehicle(b, null, { vehicle: check.current, want });
}

async function buildVehicleDelete(b, input, preset) {
  const kind = 'fuel.vehicle.delete';
  const P = C.preview();
  const pol = adminPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let cur;
  if (preset) cur = preset.vehicle;
  else {
    const n = Number(input && input.truck_number);
    if (!Number.isFinite(n) || !R.anchoredNumber(n, b.typed)) return { error: `Use the user's own truck number: ${input && input.truck_number} is not in what they typed.` };
    const vs = await listVehicles(b.ctx);
    if (vs.error) return { error: vs.error };
    cur = vs.list.find(v => v.truck_number === n);
    if (!cur) return { refused: `${truckText(n)} is not on Fuel Admin's vehicle list.`, kind, division: DIVISION };
  }
  const typed = C.typeable(String(cur.truck_number));
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Delete ${truckText(cur.truck_number)} from the vehicle list`, record: truckText(cur.truck_number),
    summary: [cur.make, cur.model_year].filter(Boolean).join(' ') || 'A vehicle' });
  card.blocks.push({ heading: 'Vehicle', rows: vehicleRows(P, cur, null) });
  P.section(card, 'afterwards', 'Afterwards', [
    'It comes off Fuel Admin\'s vehicle list; the fuel entries that name the truck are not changed',
    cur.active ? 'Retiring it instead (inactive) keeps it, and what the fuel accounts call it' : null,
    'Undo (for 24 hours, while its number is free) adds it back as it was',
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  return {
    kind, verb: 'delete', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: `vehicle:${cur.id}`, basePrint: vehiclePrint(cur), before: Object.assign(vehicleView(cur), { id: cur.id }), after: null,
      request: { call: { handler: 'fuel-vehicles', method: 'DELETE', query: { id: cur.id }, body: {} }, confirmText: typed } }],
  };
}
const vehicleDeleteRun = {
  async preflight(ctx, row, item) {
    const now = await readVehicle(ctx.sql, ctx.authz.companyCode, item.record_id);
    if (!now) return { gone: true };
    if (vehiclePrint(now) !== item.base_print) return { stale: true, why: `${(row.card && row.card.record) || 'The vehicle'} changed since this card was made. Nothing was deleted.` };
    return { ok: true, current: now };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (a.status === 200 && a.body && a.body.ok) return { outcome: 'landed', answer: a, after: null, afterPrint: null, message: `Deleted ${truckText(item.before.truck_number)} from the vehicle list.` };
    if (a.status === 404) return { outcome: 'gone', answer: a };
    return C.failure(a);
  },
  async landed(sql, row, item) {
    if (await readVehicle(sql, row.company_code, item.record_id)) return { landed: false };
    return { landed: true, after: null, afterPrint: null, message: `Deleted ${truckText(item.before.truck_number)} from the vehicle list.` };
  },
  goneMessage() { return 'That vehicle was already off the list. Nothing more was deleted.'; },
};
async function vehicleDeleteUndoCheck(ctx, row, item) {
  const bf = item.before;
  if (!bf || bf.truck_number == null) return { reason: 'There is nothing to add back.' };
  if ((await readVehicles(ctx.sql, ctx.authz.companyCode)).some(v => v.truck_number === bf.truck_number)) {
    return { reason: `${truckText(bf.truck_number)} is on the list again, so Undo is no longer offered.` };
  }
  return { ok: true, current: bf };
}
const vehicleDeleteUndo = (b, row, item, check) => buildVehicle(b, null, { create: check.current });

// ── Saved statement matches ─────────────────────────────────────────────────

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function periodText(m) {
  const pm = /^(\d{4})-(\d{2})$/.exec(txt(m.period_month));
  if (pm) return `${MONTHS[Number(pm[2]) - 1]} ${pm[1]}`;
  return `${R.shortDate(m.period_start)}-${R.shortDate(m.period_end)}/${txt(m.period_end).slice(0, 4)}`;
}
const matchLabel = m => `${m.account || 'No account'} ${periodText(m)}`;
const matchOf = m => ({ id: txt(m.id), account: clean(m.account), period_start: dateOnly(m.period_start), period_end: dateOnly(m.period_end),
  period_month: m.period_month || null, truck_count: numOrNull(m.truck_count), variance_count: numOrNull(m.variance_count),
  not_in_ours_count: numOrNull(m.not_in_ours_count), not_on_statement_count: numOrNull(m.not_on_statement_count), matched_count: numOrNull(m.matched_count),
  ours_total: numOrNull(m.ours_total), statement_total: numOrNull(m.statement_total), difference: numOrNull(m.difference), updated_at: isoAt(m.updated_at) });
const lineOf = l => ({ id: txt(l.id), match_id: txt(l.match_id), truck_number: numOrNull(l.truck_number), ours: numOrNull(l.ours), statement: numOrNull(l.statement),
  difference: numOrNull(l.difference), fills: numOrNull(l.fills), verdict: clean(l.verdict), resolved: l.resolved === true,
  resolution_note: strOrNull(l.resolution_note), resolved_at: isoAt(l.resolved_at), resolved_by_name: strOrNull(l.resolved_by_name) });
const linePrint = l => C.printOf(l ? { id: l.id, resolved: l.resolved, note: l.resolution_note, at: l.resolved_at } : null);
const VERDICT = { match: 'Agrees', variance: 'Variance', 'not-in-ours': 'On the statement, not in ours', 'not-on-statement': 'In ours, not on the statement' };
const gal = n => (n == null ? 'None' : `${Number(n).toFixed(2)} gal`);

async function readMatch(sql, co, id) {
  const n = Number(idOf(id));
  if (!Number.isFinite(n)) return null;
  const m = rowsOf(await sql`SELECT * FROM fuel_statement_matches WHERE company_code = ${co} AND id = ${n}`)[0];
  if (!m) return null;
  const lines = rowsOf(await sql`SELECT * FROM fuel_statement_lines WHERE company_code = ${co} AND match_id = ${n} ORDER BY id`).map(lineOf);
  return { match: matchOf(m), lines };
}
async function readLine(sql, co, id) {
  const n = Number(idOf(id));
  if (!Number.isFinite(n)) return null;
  const l = rowsOf(await sql`SELECT * FROM fuel_statement_lines WHERE company_code = ${co} AND id = ${n}`)[0];
  return l ? lineOf(l) : null;
}
const matchPrint = d => C.printOf(d ? { id: d.match.id, at: d.match.updated_at, lines: d.lines.map(l => [l.id, l.resolved, l.resolution_note]) } : null);

/** The saved match the user named, from the list the Balancing tab reads (GET). */
async function pickMatch(b, input, kind) {
  const P = C.preview();
  const r = await invoke('fuel-statement-matches', { method: 'GET', query: { limit: '200' }, authorization: b.ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.matches)) return { out: { error: C.answerWords(r.body, 'The saved matches could not be read.') } };
  const list = r.body.matches.map(matchOf);
  if (!list.length) return { out: { refused: 'Fuel Admin has no saved statement match.', kind, division: DIVISION } };
  const labels = C.uniqueLabels(list, matchLabel, m => m.id);
  const pick = C.pickNamed(b, list, input && input.match, { names: m => [matchLabel(m), `${m.account} ${periodText(m).split(' ')[0]}`], label: m => labels.get(m.id),
    what: 'saved match', where: 'in Fuel Admin' });
  if (!pick.hit) {
    return { out: Object.assign(P.needs('match', pick.question, pick.choices.slice(0, R.MAX_CHOICES).map(m => ({ label: labels.get(m.id), value: labels.get(m.id) }))),
      { kind, division: DIVISION }) };
  }
  const full = await readMatch(b.sql, b.co, pick.hit.id);
  if (!full) return { out: { error: `${matchLabel(pick.hit)} is gone. Nothing was prepared.` } };
  return { full };
}

async function buildTick(b, input, preset) {
  const kind = 'fuel.match.tick';
  const P = C.preview();
  const pol = adminPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let match, line, resolved, note;
  if (preset) ({ match, line, resolved, note } = preset);
  else {
    const m = await pickMatch(b, input, kind);
    if (!m.full) return m.out;
    match = m.full.match;
    const n = Number(input && input.truck_number);
    if (!Number.isFinite(n) || !R.anchoredNumber(n, b.typed)) return { error: `Use the user's own truck number: ${input && input.truck_number} is not in what they typed.` };
    line = m.full.lines.find(l => l.truck_number === n);
    if (!line) return { refused: `${matchLabel(match)} has no line for ${truckText(n)}.`, kind, division: DIVISION };
    resolved = typeof input.resolved === 'boolean' ? input.resolved : line.resolved;
    note = line.resolution_note;
    if (clean(input.note)) {
      if (!b.inTyped(input.note)) return { error: 'The note must be the user\'s own words.' };
      note = clean(input.note);
    } else if (input.clear_note === true) note = null;
  }
  if (resolved === line.resolved && (note || null) === (line.resolution_note || null)) return { error: `${truckText(line.truck_number)} on ${matchLabel(match)} already reads that way. Nothing was prepared.` };
  const rec = `${matchLabel(match)} ${truckText(line.truck_number)}`;
  const card = P.baseCard(b, { kind, division: DIVISION, title: resolved && !line.resolved ? 'Tick a statement line resolved' : !resolved && line.resolved ? 'Un-tick a statement line' : 'Change a statement line\'s note',
    record: rec, summary: `${VERDICT[line.verdict] || line.verdict} \u00b7 ${resolved ? 'Resolved' : 'Open'}` });
  const rows = [
    P.row('match', 'Saved match', matchLabel(match)),
    P.row('truck', 'Truck', truckText(line.truck_number)),
    P.row('verdict', 'Verdict', VERDICT[line.verdict] || line.verdict),
    P.row('ours', 'Ours', gal(line.ours)),
    P.row('statement', 'Statement', gal(line.statement)),
    P.row('difference', 'Difference', gal(line.difference)),
    P.row('resolved', 'Resolved', resolved ? 'Resolved' : 'Open', resolved !== line.resolved ? { before: line.resolved ? 'Resolved' : 'Open' } : {}),
  ];
  if (note || line.resolution_note) rows.push(P.row('line_note', 'Note', note || 'None', (note || null) !== (line.resolution_note || null) ? { before: line.resolution_note || 'None' } : {}));
  // The page's PATCH stamps the tick with whoever saves and when, whenever the
  // line ends up resolved: a note saved on a ticked line moves the tick to you.
  const restamp = resolved && line.resolved;
  const tickedBy = `${clean(b.authz.username) || 'you'} (today)`;
  const tickedWas = `${line.resolved_by_name || 'Unknown'}${line.resolved_at ? ` (${R.shortDate(line.resolved_at.slice(0, 10))})` : ''}`;
  if (restamp && tickedWas !== `${clean(b.authz.username)} (${R.shortDate(b.today)})`) rows.push(P.row('ticked_by', 'Ticked by', tickedBy, { before: tickedWas }));
  card.blocks.push({ heading: 'Statement line', rows });
  if (restamp) card.notes.push('The tick is put under your name and dated today, as the page\'s note save does.');
  P.section(card, 'afterwards', 'Afterwards', [
    resolved && !line.resolved ? 'Ticked resolved under your name: the repeat-offender history counts it as sorted' : !resolved && line.resolved ? 'Open again: who ticked it is cleared' : restamp ? 'The note is saved on the line, and the tick is under your name, dated today' : 'The note is saved on the line',
    restamp ? 'Undo (for 24 hours, while the line is unchanged) puts the note back as it was; the tick stays under your name' : 'Undo (for 24 hours, while the line is unchanged) puts it back as it was',
  ]);
  const body = { resolved };
  if ((note || null) !== (line.resolution_note || null)) body.resolution_note = note || '';
  return {
    kind, verb: 'edit', division: DIVISION, record: rec, card,
    items: [{ kind, division: DIVISION, recordId: `line:${line.id}`, basePrint: linePrint(line),
      before: { resolved: line.resolved, note: line.resolution_note, match_id: match.id, label: rec }, after: { resolved, note: note || null },
      request: { call: { handler: 'fuel-statement-matches', method: 'PATCH', query: { line_id: line.id }, body } } }],
  };
}
const tickMessage = (item, l) => `${item.before.label}: ${l.resolved ? 'resolved' : 'open'}${l.resolution_note ? `, noted "${l.resolution_note}"` : ''}.`;
const tickRun = {
  async preflight(ctx, row, item) {
    const now = await readLine(ctx.sql, ctx.authz.companyCode, item.record_id);
    // A match saved again re-writes its lines under new ids: the line the card read is no longer there.
    if (!now) return { stale: true, why: `${(row.card && row.card.record) || 'The line'} is not there any more (the match was saved again, or deleted). Nothing was changed.` };
    if (linePrint(now) !== item.base_print) return { stale: true, why: `${(row.card && row.card.record) || 'The line'} changed since this card was made. Nothing was changed.` };
    return { ok: true, current: now };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (a.status === 200 && a.body && a.body.ok && a.body.line) {
      const l = lineOf(a.body.line);
      return { outcome: 'landed', answer: a, after: { resolved: l.resolved, note: l.resolution_note, id: l.id, match_id: l.match_id }, afterPrint: linePrint(l), message: tickMessage(item, l) };
    }
    if (a.status === 404) return { outcome: 'stale', answer: a, why: `${(row.card && row.card.record) || 'The line'} is not there any more. Nothing was changed.` };
    return C.failure(a);
  },
  async landed(sql, row, item) {
    const now = await readLine(sql, row.company_code, item.record_id);
    if (!now || now.resolved !== item.after.resolved || (now.resolution_note || null) !== (item.after.note || null) || linePrint(now) === item.base_print) return { landed: false };
    return { landed: true, after: { resolved: now.resolved, note: now.resolution_note, id: now.id, match_id: now.match_id }, afterPrint: linePrint(now), message: tickMessage(item, now) };
  },
};
async function tickUndoCheck(ctx, row, item) {
  const now = await readLine(ctx.sql, ctx.authz.companyCode, item.record_id);
  if (!now || linePrint(now) !== item.after_print) return { reason: 'The line changed since, so Undo is no longer offered.' };
  const m = await readMatch(ctx.sql, ctx.authz.companyCode, now.match_id);
  if (!m) return { reason: 'The match is gone, so Undo is no longer offered.' };
  return { ok: true, current: { line: now, match: m.match } };
}
const tickUndo = (b, row, item, check) => buildTick(b, null, { match: check.current.match, line: check.current.line, resolved: Boolean(item.before.resolved), note: item.before.note || null });

async function buildMatchDelete(b, input) {
  const kind = 'fuel.match.delete';
  const P = C.preview();
  const pol = adminPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const m = await pickMatch(b, input, kind);
  if (!m.full) return m.out;
  const { match, lines } = m.full;
  const worked = lines.filter(l => l.resolved || l.resolution_note);
  const typed = C.typeable(matchLabel(match));
  const card = P.baseCard(b, { kind, division: DIVISION, title: 'Delete a saved statement match', record: matchLabel(match),
    summary: `${C.plural(lines.length, 'truck', 'trucks')} \u00b7 ${C.plural(worked.length, 'line worked', 'lines worked')}` });
  card.blocks.push({ heading: 'Saved match', rows: [
    P.row('account', 'Fuel account', match.account || 'None'),
    P.row('period', 'Period', periodText(match)),
    P.row('trucks', 'Trucks', String(lines.length)),
    P.row('variances', 'Variances', String((match.variance_count || 0) + (match.not_in_ours_count || 0) + (match.not_on_statement_count || 0))),
    P.row('worked', 'Lines ticked or noted', String(worked.length)),
  ] });
  P.section(card, 'afterwards', 'Afterwards', [
    'Deleted for good: it is permanent, and the trucks stop counting it in the repeat-offender history',
    worked.length ? `Its ${C.plural(worked.length, 'ticked or noted line goes', 'ticked or noted lines go')} with it; the audit log keeps a copy` : 'The audit log keeps a copy',
    'No Undo',
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  return {
    kind, verb: 'delete', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: `match:${match.id}`, basePrint: matchPrint(m.full), before: Object.assign({}, match, { label: matchLabel(match), lines: lines.length }), after: null,
      request: { call: { handler: 'fuel-statement-matches', method: 'DELETE', query: { id: match.id }, body: {} }, confirmText: typed } }],
  };
}
const matchDeleteRun = {
  async preflight(ctx, row, item) {
    const now = await readMatch(ctx.sql, ctx.authz.companyCode, item.record_id);
    if (!now) return { gone: true };
    if (matchPrint(now) !== item.base_print) return { stale: true, why: `${(row.card && row.card.record) || 'The match'} changed since this card was made (saved again, or a line ticked). Nothing was deleted.` };
    return { ok: true, current: now };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (a.status === 200 && a.body && a.body.ok) return { outcome: 'landed', answer: a, after: null, afterPrint: null, message: `Deleted the saved match ${item.before.label}.` };
    if (a.status === 404) return { outcome: 'gone', answer: a };
    return C.failure(a);
  },
  async landed(sql, row, item) {
    if (await readMatch(sql, row.company_code, item.record_id)) return { landed: false };
    return { landed: true, after: null, afterPrint: null, message: `Deleted the saved match ${item.before.label}.` };
  },
  goneMessage() { return 'That saved match was already gone. Nothing more was deleted.'; },
};

// ── The registry entries ────────────────────────────────────────────────────

const noUndo = () => ({ reason: 'No Undo for this change.' });
const ENTRY_FIELDS = C.cardFields({ admin: { rows: F.ENTRY_ROWS, sections: ['afterwards'] }, platform: { rows: F.ENTRY_ROWS, sections: ['afterwards'] } });
const VEHICLE_ROWS = Object.values(VROW);
const VEHICLE_FIELDS = C.cardFields({ admin: { rows: VEHICLE_ROWS, sections: ['afterwards'] }, platform: { rows: VEHICLE_ROWS, sections: ['afterwards'] } });
const MATCH_ROWS = ['match', 'truck', 'verdict', 'ours', 'statement', 'difference', 'resolved', 'line_note', 'ticked_by', 'account', 'period', 'trucks', 'variances', 'worked'];
const MATCH_FIELDS = C.cardFields({ admin: { rows: MATCH_ROWS, sections: ['afterwards'] }, platform: { rows: MATCH_ROWS, sections: ['afterwards'] } });

const vehicleTouched = (row, item, after) => {
  const id = (after && after.id) || (item && item.before && item.before.id) || '';
  return { kind: 'fuel-vehicle', divisions: [DIVISION], ids: id ? [String(id)] : [] };
};
const matchTouched = (row, item, after) => {
  const id = (after && after.match_id) || (item && item.before && (item.before.match_id || item.before.id)) || '';
  return { kind: 'fuel-match', divisions: [DIVISION], ids: id ? [String(id)] : [] };
};

const ADOPTED_NOTE = 'No Undo: this truck was found on the vehicle list after an interrupted attempt, and it cannot be told from one added on the page.';
function spec(key, o) {
  return F.spec(key, Object.assign({ family: 'fuel-admin', policy: adminPolicy, cardTier: adminTier, readerSees: undefined, fields: ENTRY_FIELDS,
    noUndoAtLevel: () => 'Undo is not available at your level now: it is Fuel Admin\'s.' }, o));
}

const KINDS = {
  'fueladmin.approve-unapprove': spec('fueladmin.approve-unapprove', { verb: 'edit', tool: 'propose_fuel_approval',
    inverse: () => 'fueladmin.approve-unapprove', undoCheck: entryUndoCheck, buildUndo: approvalUndo, run: approvalRun }),
  'fueladmin.balance': spec('fueladmin.balance', { verb: 'edit', tool: 'propose_fuel_balance',
    inverse: () => 'fueladmin.balance', undoCheck: entryUndoCheck, buildUndo: balanceUndo, run: balanceRun }),
  'fueladmin.edit': spec('fueladmin.edit', { verb: 'edit', tool: 'propose_fuel_office_edit',
    inverse: () => 'fueladmin.edit', undoCheck: officeEditUndoCheck, buildUndo: officeEditUndo, run: H.editRunFor() }),
  'fueladmin.delete': spec('fueladmin.delete', { verb: 'delete', danger: true, tool: 'propose_fuel_office_delete',
    inverse: () => null, noUndoNote: () => 'No Undo: the delete is permanent. The audit log keeps a copy of the entry.',
    confirmText: rec => deleteTyped(rec && rec.work_date ? rec : null), run: officeDeleteRun() }),
  'fuel.vehicle.create-edit': spec('fuel.vehicle.create-edit', { verb: 'edit', tool: 'propose_fuel_vehicle', records: 'fuel-vehicle', fields: VEHICLE_FIELDS,
    inverse: item => (item && item.after && item.after.adopted ? null : item && item.request && item.request.mode === 'create' ? 'fuel.vehicle.delete' : 'fuel.vehicle.create-edit'),
    noUndoNote: item => (item && item.after && item.after.adopted ? ADOPTED_NOTE : 'No Undo for this change.'),
    touched: vehicleTouched, undoCheck: vehicleUndoCheck, buildUndo: vehicleUndo, run: vehicleRun }),
  'fuel.vehicle.delete': spec('fuel.vehicle.delete', { verb: 'delete', danger: true, tool: 'propose_fuel_vehicle_delete', records: 'fuel-vehicle', fields: VEHICLE_FIELDS,
    inverse: () => 'fuel.vehicle.create-edit', confirmText: rec => C.typeable(String(rec && rec.truck_number != null ? rec.truck_number : '')),
    touched: vehicleTouched, undoCheck: vehicleDeleteUndoCheck, buildUndo: vehicleDeleteUndo, run: vehicleDeleteRun }),
  'fuel.match.tick': spec('fuel.match.tick', { verb: 'edit', tool: 'propose_fuel_match_line', records: 'fuel-match', fields: MATCH_FIELDS,
    inverse: () => 'fuel.match.tick', touched: matchTouched, undoCheck: tickUndoCheck, buildUndo: tickUndo, run: tickRun }),
  'fuel.match.delete': spec('fuel.match.delete', { verb: 'delete', danger: true, tool: 'propose_fuel_match_delete', records: 'fuel-match', fields: MATCH_FIELDS,
    inverse: () => null, noUndoNote: () => 'No Undo: the delete is permanent. The audit log keeps a copy of the match.',
    confirmText: rec => C.typeable(rec && rec.account !== undefined ? matchLabel(rec) : txt(rec)), touched: matchTouched, run: matchDeleteRun }),
};

// G6: approvals and balance marks may be several entries on one card. Each
// entry is named by its day and truck (its block's heading), who submitted
// it, for whom and its gallons; the rest of the entry is not repeated. The
// lines every entry's card carries are said once, of them all.
const ENTRY_IDENTITY = ['owner', 'employee', 'gallons', 'balance_note'];
const ENTRIES_PLURAL = [
  [/^Approved in Fuel Admin, under your name: it can be balanced/, 'Approved in Fuel Admin, under your name: they can be balanced'],
  [/^Back to submitted in Fuel Admin: it leaves the approved entries and its approval is cleared$/, 'Back to submitted in Fuel Admin: they leave the approved entries and their approvals are cleared'],
  [/^Its balance mark is put back as it was before it was un-approved$/, 'Their balance marks are put back as they were before they were un-approved'],
  [/^Back to not balanced in Fuel Admin: who balanced it is cleared$/, 'Back to not balanced in Fuel Admin: who balanced them is cleared'],
  [/^Un-approving clears its balance mark \((.*)\), as the page does\.$/, 'Un-approving clears their balance marks ($1), as the page does.'],
  [/^Undo \(for 24 hours, while the entry is unchanged\) /, 'Undo (for 24 hours, while the entries are unchanged) '],
  [/ un-approves it$/, ' un-approves them'],
  [/ approves it again( and puts its balance mark back)?$/, (m, back) => ` approves them again${back ? ' and puts their balance marks back' : ''}`],
  [/ puts its balance mark back as it was$/, ' puts their balance marks back as they were'],
];
const entriesPlural = t => ENTRIES_PLURAL.reduce((s, [re, to]) => s.replace(re, to), String(t));
for (const k of ['fueladmin.approve-unapprove', 'fueladmin.balance']) {
  Object.assign(KINDS[k], { multi: { max: 25, noun: 'fuel entries', one: 'fuel entry', list: 'entries', identity: ENTRY_IDENTITY, plural: entriesPlural },
    label: item => txt(item && item.before && item.before.label) || 'a fuel entry' });
}
// An un-approval clears an entry's balance mark, and its put-back is two
// saves (approve, then the mark again) that cannot be checked as one: an
// entry that is balanced or marked an issue is un-approved on a card of its
// own, as a change with no exact Undo would be.
KINDS['fueladmin.approve-unapprove'].multi.itemProblem = item => {
  const bf = (item && item.before) || {};
  const req = (item && item.request) || {};
  const clears = item && item.after && item.after.status === 'submitted' && bf.balance && bf.balance !== 'pending';
  if (!clears && !(req.restoreBalance && req.restoreBalance.status)) return null;
  return `${txt(bf.label) || 'That entry'} is ${clears ? (BALANCE_TEXT[bf.balance] || bf.balance).toLowerCase() : 'to get its balance mark back'}: un-approving it clears that mark, and putting it back takes two saves, so it is its own card.`;
};

const BUILDERS = {
  propose_fuel_approval: approvalMany,
  propose_fuel_balance: balanceMany,
  propose_fuel_office_edit: buildOfficeEdit,
  propose_fuel_office_delete: buildOfficeDelete,
  propose_fuel_vehicle: buildVehicle,
  propose_fuel_vehicle_delete: buildVehicleDelete,
  propose_fuel_match_line: buildTick,
  propose_fuel_match_delete: buildMatchDelete,
};

module.exports = {
  DIVISION, TOOLS, KINDS, BUILDERS, adminPolicy, adminTier, BALANCE_KEYS,
  _test: { matchLabel, periodText, vehicleView, vehicleBody, applyVehicle, linePrint, matchPrint, vehiclePrint, officeLabel, noUndo, lower, needsOut },
};
