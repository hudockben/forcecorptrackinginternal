'use strict';
/**
 * A job's invoices, Turf's combined invoices and Turf's contract by year
 * (PR 4 G3). Each write is the pages' own merge into the job record, as the
 * confirming login, on the version Mathis read (./job-write.js):
 *
 *   job.invoice         PATCH /api/data/<job key>  { fields: { invoices, invoiced }, baseVersion }
 *   job.invoice.add     the same: a line at the foot (an Undo of a delete: at its place)
 *   job.invoice.delete  the same: a line taken off (red, typed)
 *   job.combo           one PATCH per job the plan touches (api/lib/invoice-combos.js),
 *                       { fields: { invoices, invoiced, invoiceCombosGone } } as the page sends
 *   job.combo.delete    the same (red, typed; no Undo, D7)
 *   job.contractYears   { fields: { 'contract-years': next } } with the keepYears knob, or
 *                       { fields: {} } with remove: ['contract-years'] (the split ended)
 *
 * The lines are built from the stored record as the page builds them:
 * _invOwn (a job keyed in before lines takes its Invoiced to Date figure in
 * as the first line) and _invSync (Invoiced to Date follows the lines),
 * api/lib/job-invoices.js; a combined invoice through the port of the
 * page's planner (D7: its plans are pinned to the page's by
 * scripts/test-invoice-combos-parity.js); a split as cyrSplit, cyrSet,
 * cyrAddYear, cyrAddYearAt, cyrDropYear and cyrClear make it, each year's
 * bid budget the server's (keepYears), so a card never carries a bid in.
 *
 * Who (the per-key tier table, api/lib/job-field-tiers.js, which the data
 * handler holds every Mathis merge to):
 *   invoices           level 2 and up in all four divisions
 *   combined invoices  Turf level 2 and up; every job it covers active; 2 to 25 jobs
 *   contract by year   Turf level 2 and up; one active Turf job (D13: a split
 *                      starts from the years the user names)
 * Never a sales login or level 1, never an archived or deleted job.
 *
 * Cards: level 1 and up read every row (a job's contract, invoices,
 * Invoiced to Date and retention are level 1's on the Info tab); a split's
 * bid budget per year level 3 and admin only; never a cost. A sales reader
 * is not sent invoices, shares or a split, so is shown none of it: the
 * hidden card. Title, record, summary, typed text and result name the job
 * or the invoice's number, never an amount, a total or a date (align R20).
 *
 * Undo for 24 hours while the record is as the card left it: an edit set
 * back; an add's Undo is the delete card (typed); a delete's puts the line
 * back with its id at its place; a split put back with its stored year
 * bids. Where the card's write changed the record's shape (a job with no
 * invoice lines, a split started or ended) the Undo is exact: the undoAction
 * knob, which the handler applies only while the record holds what the card
 * left. A combined invoice's delete has no Undo (D7).
 */

const policy = require('../policy');
const R = require('../resolve');
const tiers = require('../../job-field-tiers');
const JI = require('../../job-invoices');
const IC = require('../../invoice-combos');
const MK = require('../../job-money-keep');
const W = require('./job-write');
const C = require('./common');
const J = require('./jobs');
const store = require('../store');

const { txt } = C;
const DIVS = tiers.DIVISIONS;
const TURF = 'turf';
const MAX_JOBS = 25;
const S = (max, description) => ({ type: 'string', maxLength: max, description });
const isObj = W.isObj;
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const has = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k);
const canon = v => (Array.isArray(v) ? v.map(canon)
  : isObj(v) ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const same = (a, b) => JSON.stringify(canon(a === undefined ? null : a)) === JSON.stringify(canon(b === undefined ? null : b));
const fold = s => txt(s).replace(/\s+/g, ' ').trim().toLowerCase();
const label = d => policy.divisionLabel(d);
// The page's uid(): a new line's and a new combined invoice's id.
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2);
// The call a card records (the change log's): the merge job-write.js makes, on the base it reads then.
const callOf = (key, fields) => ({ handler: 'data/[key]', method: 'PATCH', query: { key, versions: '1' }, body: { fields } });

// ── Policy ──────────────────────────────────────────────────────────────────

function levelHere(authz, d) {
  const l = tiers.levelOf(authz, d);
  if (l === 'sales' && !['turf', 'paving'].includes(d)) return null;
  return l;
}
function basePolicy(authz, d, what) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (!DIVS.includes(d)) return { ok: false, tier: 'none', reason: 'Jobs are kept in Turf Management, Paving, Kiewit Pinetree and Kiewit Mansio.' };
  const l = levelHere(authz, d);
  if (!l) return { ok: false, tier: 'none', reason: `You do not have access to ${label(d)}.` };
  if (l === 'sales') return { ok: false, tier: 'sales', reason: `A sales login does not change ${what}.` };
  return { ok: true, tier: l };
}
/** Invoices: level 2 and up in every job division. */
function invoicePolicy(authz, d) {
  const p = basePolicy(authz, d, 'a job\'s invoices');
  if (!p.ok) return p;
  if (!tiers.keyAllowed(authz, d, 'invoices')) return { ok: false, tier: p.tier, reason: `Your level in ${label(d)} cannot change a job's invoices from chat: that is level 2 and up.` };
  return p;
}
/** Combined invoices: Turf's, level 2 and up. */
function comboPolicy(authz, d) {
  if (d !== TURF) {
    if (authz && DIVS.includes(d) && !levelHere(authz, d)) return { ok: false, tier: 'none', reason: `You do not have access to ${label(d)}.` };
    return { ok: false, tier: 'none', reason: 'Combined invoices are Turf Management\'s (its Projects tab).' };
  }
  const p = basePolicy(authz, d, 'a combined invoice');
  if (!p.ok) return p;
  if (!tiers.keyAllowed(authz, d, 'invoices') || !tiers.keyAllowed(authz, d, 'invoiceCombosGone')) {
    return { ok: false, tier: p.tier, reason: 'Your level in Turf Management cannot change a combined invoice from chat: that is level 2 and up.' };
  }
  return p;
}
/** A job's contract by year: Turf's, level 2 and up. */
function splitPolicy(authz, d) {
  if (d !== TURF) {
    if (authz && DIVS.includes(d) && !levelHere(authz, d)) return { ok: false, tier: 'none', reason: `You do not have access to ${label(d)}.` };
    return { ok: false, tier: 'none', reason: 'A job\'s contract by year is Turf Management\'s (its Info tab).' };
  }
  const p = basePolicy(authz, d, 'a job\'s contract by year');
  if (!p.ok) return p;
  if (!tiers.keyAllowed(authz, d, 'contract-years')) return { ok: false, tier: p.tier, reason: 'Your level in Turf Management cannot change a job\'s contract by year from chat: that is level 2 and up.' };
  return p;
}
/** The card's reader tier: the reader's level in the division (none for no access). */
function jobTier(authz, d) {
  if (!authz || !DIVS.includes(d)) return 'none';
  return levelHere(authz, d) || 'none';
}

// ── Reading ─────────────────────────────────────────────────────────────────

function divisionNamed(text) {
  const n = R.norm(text);
  if (!n) return null;
  for (const d of DIVS) if (n === d || n === R.norm(label(d))) return d;
  if (/\bturf\b/.test(n)) return 'turf';
  if (/\bpaving\b/.test(n)) return 'paving';
  if (/\bmansio\b/.test(n)) return 'mansio';
  if (/\bpinetree\b|\bkiewit\b/.test(n)) return 'kiewit';
  return null;
}
/** The divisions the user's own words name, the words naming the jobs aside. */
function divisionsTyped(b, refs) {
  const P = C.preview();
  const drop = [].concat(...refs.map(r => R.tokens(r)));
  const typed = b.typed.map(t => {
    const toks = R.tokens(t);
    for (const w of drop) { const i = toks.indexOf(w); if (i >= 0) toks.splice(i, 1); }
    return toks.join(' ');
  });
  return DIVS.filter(d => P.divisionTyped({ typed }, d) || b.typed.some(t => R.norm(t) === R.norm(label(d))));
}
const withKind = (out, kind, d) => Object.assign(out || {}, { kind, division: d === undefined ? null : d });

/** The division: one the user named, else the only one this login may use, else the one holding the job, else asked. */
async function pickDivision(b, input, kind, pol, divs, refs) {
  const P = C.preview();
  const said = txt(input.division).trim();
  const typedDivs = divisionsTyped(b, refs);
  if (said) {
    const d = divisionNamed(said);
    if (!d) return { out: { refused: 'Jobs are kept in Turf Management, Paving, Kiewit Pinetree and Kiewit Mansio.', kind, division: null } };
    if (typedDivs.includes(d)) {
      const p = pol(b.authz, d);
      return p.ok ? { division: d } : { out: { refused: p.reason, kind, division: d } };
    }
  }
  const allowed = (typedDivs.length ? typedDivs : divs).filter(d => divs.includes(d) && pol(b.authz, d).ok);
  if (typedDivs.length && !allowed.length) return { out: { refused: pol(b.authz, typedDivs[0]).reason, kind, division: typedDivs[0] } };
  if (!allowed.length) {
    const held = divs.find(d => levelHere(b.authz, d)) || DIVS.find(d => levelHere(b.authz, d));
    return { out: { refused: held ? pol(b.authz, held).reason : 'You do not have access to a job division.', kind, division: held || null } };
  }
  if (allowed.length === 1) return { division: allowed[0] };
  const ref = refs.find(r => txt(r).trim());
  if (ref && b.inTyped(ref)) {
    const found = [];
    for (const d of allowed) {
      try { if (R.matchJob(await b.projects(d), ref).job) found.push(d); } catch (err) { /* asked below */ }
    }
    if (found.length === 1) return { division: found[0] };
  }
  return { out: withKind(P.needs('division', 'Which division is the job in?', P.divisionChoices(allowed)), kind, '') };
}

/** The division's archived jobs (the index's archived ids, read for their names only). */
async function archivedJobs(b, d) {
  const idx = await W.readKey(b.sql, b.co, W.indexKeyOf(d));
  const v = idx.value;
  const listed = new Set((await b.projects(d)).map(p => String(p.id)));
  const ids = [...new Set([].concat(isObj(v) && Array.isArray(v.archived) ? v.archived : [], Array.isArray(v) ? v : [],
    isObj(v) && Array.isArray(v.ids) ? v.ids : []).filter(x => typeof x === 'string' || typeof x === 'number').map(String))]
    .filter(id => !listed.has(id)).slice(0, 2000);
  if (!ids.length) return [];
  const keys = ids.map(id => `${b.co}:${W.jobKeyOf(d, id)}`);
  const r = await b.sql`
    SELECT key, value->>'id' AS id, value->>'project-name' AS name, value->>'job-number' AS job_number
      FROM app_data WHERE key = ANY(${keys}) AND value->'archived' = 'true'::jsonb`;
  const rows = Array.isArray(r) ? r : (r && r.rows) || [];
  return rows.map(x => ({ id: String(x.id || String(x.key).slice(`${b.co}:${W.jobKeyOf(d, '')}`.length)), name: x.name || 'Untitled', jobNumber: x.job_number || '' }));
}

/** The job named, read now: { job: { id, label }, read } | { out }. An archived job is refused by name. */
async function resolveJob(b, d, text, kind) {
  const P = C.preview();
  const jobText = txt(text).replace(/\s+/g, ' ').trim();
  const question = 'Which job is this for?';
  if (!jobText) return { out: withKind(P.needs('job', question, P.jobChoices(await b.projects(d))), kind, d) };
  if (!R.matchJob(await b.projects(d), jobText).job) {
    let arc = null;
    try { arc = R.matchJob(await archivedJobs(b, d), jobText).job || null; } catch (err) { arc = null; }
    if (arc && (b.inTyped(jobText) || b.inTyped(arc.name) || (arc.jobNumber && b.inTyped(arc.jobNumber)))) {
      return { out: { refused: `${R.jobLabel(arc)} is archived. Restore it first.`, kind, division: d } };
    }
  }
  const r = await P.resolveJob(b, d, jobText, { question });
  if (!r.job) return { out: withKind(r, kind, d) };
  const job = { id: String(r.job.id), label: R.jobLabel(r.job) };
  const read = await W.readJob(b.sql, b.co, d, job.id);
  if (!read.job) return { out: { refused: `${job.label} is no longer on the ${label(d)} job list.`, kind, division: d } };
  if (read.job.archived === true) return { out: { refused: `${job.label} is archived. Restore it first.`, kind, division: d } };
  return { job, read };
}
const labelOf = (v, id, fallback) => R.jobLabel({ name: txt(v && v['project-name']) || fallback || 'Untitled', jobNumber: txt(v && v['job-number']) }) || `Job ${id}`;

// ── Writes ──────────────────────────────────────────────────────────────────

/**
 * One merge into a job record on the right base (./job-write.js baseFor,
 * noteWrite: a later item of the same card goes on the card's last write),
 * with a `mathis` object of its own where the change needs a knob.
 * `fieldsOf(value)` builds the fields from the value the write goes on, or
 * returns null where what the item changes is not there any more.
 * { outcome: 'stale' } | { answer, fields, version }
 */
async function patchWith(ctx, key, pre, fieldsOf, mathis) {
  const at = await W.baseFor(ctx, key, pre);
  if (at.stale) return { outcome: 'stale' };
  const fields = fieldsOf(at.value);
  if (!fields) return { outcome: 'stale' };
  const call = Object.assign(callOf(key, fields), { body: { fields, baseVersion: at.base } });
  const answer = await C.runCall(ctx, call, mathis ? { mathis } : undefined);
  const ok = answer && answer.status === 200 && answer.body && answer.body.ok;
  const version = ok ? (answer.body.version || null) : null;
  if (ok) W.noteWrite(ctx, key, pre, at, version);
  return { answer, fields, version };
}

/**
 * The exact put-back of keys a write changed: each key as it was in `was`
 * (taken off where it was not there), while the record holds `now` (what
 * the write left). { fields, mathis: { undoAction } }
 */
function restoreOf(was, now, keys) {
  const fields = {};
  const remove = [];
  const after = {};
  for (const k of keys) {
    after[k] = has(now, k) ? clone(now[k]) : null;
    if (has(was, k)) fields[k] = clone(was[k]); else remove.push(k);
  }
  return { fields, mathis: { undoAction: { remove, after } } };
}

/** Turn a handler's answer into an outcome (the version check's words by name). */
function outcomeOf(a, name, after, afterPrint, message) {
  if (a && a.status === 200 && a.body && a.body.ok) return { outcome: 'landed', answer: a, after, afterPrint, message };
  const c = W.conflictOf(a);
  if (c === 'Deleted' || (a && a.status === 404)) return { outcome: 'gone', answer: a };
  if (c === 'Archived') return { outcome: 'stale', answer: a, why: `${name} is archived now. Restore it first. Nothing was changed.` };
  if (c === 'Conflict') return { outcome: 'stale', answer: a, why: `${name} changed since this card was made. Nothing was changed.` };
  return C.failure(a);
}

// ── Invoice lines ───────────────────────────────────────────────────────────

const LEGACY_NOTE = 'Its Invoiced to Date figure becomes an invoice line with no date.';
const COMBO_SHARE = 'That invoice is a share of a combined invoice: change it in the Combined invoice dialog on the Projects tab, or ask me to change the combined invoice.';
const linesIn = v => (isObj(v) && Array.isArray(v.invoices) ? v.invoices : null);
/** Before the record had invoice lines: its Invoiced to Date as stored (null where none), else null for "it has lines". */
const legacyOf = v => (linesIn(v) ? null : { invoiced: has(v, 'invoiced') ? v.invoiced : null });
const moneyText = v => {
  const s = txt(v).trim();
  if (!s) return 'Blank';
  const n = parseFloat(s);
  return Number.isFinite(n) ? R.money(n) : s;
};
const dateText = v => {
  const d = JI._invDate({ date: v });
  return d ? `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}` : 'No date';
};
const textOr = (v, none) => (txt(v).trim() ? txt(v).trim().slice(0, 300) : none);

/** The line `lineId` as stored (the legacy figure as its line), with its place among the job's lines (1 for the first). */
function lineAt(v, lineId) {
  const lines = JI._invLines(v);
  const i = lines.findIndex(l => String(l.id) === String(lineId));
  return i < 0 ? null : { line: lines[i], pos: i + 1 };
}
/** How a line is named: its number, else its place ("Invoice 2"). */
const lineName = (line, pos) => (txt(line && line.number).trim() ? `Invoice ${txt(line.number).trim()}` : `Invoice ${pos}`);
/** A delete's typed text (R20): the number, else INVOICE <its place>. Never an amount or a date. */
const typedOf = (line, pos) => (txt(line && line.number).trim() ? C.typeable(txt(line.number).trim()) : `INVOICE ${pos}`);

/** The invoice the user named on the job: { line, pos } | { error }. */
function findLine(b, v, text) {
  const raw = txt(text).replace(/\s+/g, ' ').trim();
  if (!raw) return { error: 'Name the invoice: its number, or its place in the job\'s list (1 for the first).' };
  if (!b.inTyped(raw)) return { error: `Use the user's own words for the invoice: "${raw.slice(0, 60)}" is not in what they typed.` };
  const lines = JI._invLines(v);
  if (!lines.length) return { error: 'That job has no invoices.' };
  const bare = raw.replace(/^(?:the\s+)?(?:invoice|inv\.?)\s*(?:#|no\.?|number)?\s*/i, '').replace(/^#\s*/, '').trim();
  const byNumber = lines.map((l, i) => ({ line: l, pos: i + 1 })).filter(x => txt(x.line.number).trim()
    && [fold(raw), fold(bare)].includes(fold(x.line.number)));
  if (byNumber.length === 1) return byNumber[0];
  if (byNumber.length > 1) return { error: `${byNumber.length} invoices on that job are numbered ${txt(byNumber[0].line.number).trim()}: name it by its place in the list (1 for the first).` };
  const m = /^(\d{1,3})$/.exec(bare);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= lines.length) return { line: lines[Number(m[1]) - 1], pos: Number(m[1]) };
  return { error: `No invoice on that job is numbered "${raw.slice(0, 60)}". Name it by its number, or by its place in the list (1 for the first).` };
}

/** The changes to a line the user asked for: { changes } | { error }. */
function lineChanges(b, input, allowBlank) {
  const out = {};
  if (input.date !== undefined && input.date !== null) {
    const s = txt(input.date).trim();
    if (s) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !JI._invDate({ date: s })) return { error: 'The date is a date, YYYY-MM-DD.' };
      if (!R.anchoredDate(s, b.typed, b.today)) return { error: `The invoice's date must be the one the user gave: ${s} is not in what they typed.` };
    }
    out.date = s ? JI._invDate({ date: s }) : '';
  }
  if (input.amount !== undefined && input.amount !== null) {
    const s = txt(typeof input.amount === 'number' ? String(input.amount) : input.amount).replace(/[$,\s]/g, '');
    if (s) {
      const n = Number(s);
      if (!Number.isFinite(n)) return { error: 'The amount is a number (below 0 for a credit).' };
      if (!R.anchoredNumber(Math.abs(n), b.typed) && !R.anchoredNumber(n, b.typed)) return { error: `The amount must be the user's own figure: ${s} is not in what they typed.` };
    }
    out.amount = s;
  }
  for (const [k, max] of [['number', 60], ['note', 300]]) {
    if (input[k] === undefined || input[k] === null) continue;
    const s = txt(input[k]).trim();
    if (s.length > max) return { error: `The invoice's ${k} is at most ${max} characters.` };
    if (s && !b.inTyped(s)) return { error: `Use the user's own words for the invoice's ${k}: "${s.slice(0, 60)}" is not in what they typed.` };
    out[k] = s;
  }
  if (!allowBlank && !Object.keys(out).length) return { error: 'Name what changes on the invoice: its date, number, amount or note.' };
  return { changes: out };
}

/** The record's invoices after `fn(list)` changes them as the page would (_invOwn, then _invSync): { invoices, invoiced } or null. */
function linesAfter(value, fn) {
  const p = clone(isObj(value) ? value : {});
  const list = JI._invOwn(p);
  if (fn(list, p) === false) return null;
  JI._invSync(p);
  return { invoices: p.invoices, invoiced: p.invoiced };
}

/** job.invoice*: the job's state, the line, and whether it had lines yet. */
function invPrint(id, read, lineId) {
  const st = W.stateOf(read);
  const v = read && read.exists && isObj(read.value) ? read.value : {};
  const at = lineAt(v, lineId);
  return C.printOf({ id: String(id), deleted: st.deleted, archived: st.archived, line: at ? at.line : null, legacy: legacyOf(v) });
}

function lineRows(P, line, before, keys) {
  const rows = [];
  const show = { date: dateText, amount: moneyText, number: v => textOr(v, 'None'), note: v => textOr(v, 'None') };
  const name = { date: 'Date', amount: 'Amount', number: 'Invoice number', note: 'Note' };
  for (const k of keys) {
    const a = show[k](line ? line[k] : '');
    if (before === undefined) rows.push(P.row(k, name[k], a));
    else rows.push(P.row(k, name[k], a, { before: show[k](before ? before[k] : '') }));
  }
  return rows;
}

const INV_AFTER = 'Every open job page shows it within a minute; Undo for 24 hours while no one changes it.';

/** A job's state, read for an invoice card (preset: an Undo or a put-back; else from the tool's input). */
async function invoiceJob(b, input, kind, preset) {
  if (preset) {
    const d = preset.division;
    const pol = invoicePolicy(b.authz, d);
    if (!pol.ok) return { out: { refused: pol.reason, kind, division: d } };
    const read = await W.readJob(b.sql, b.co, d, preset.id);
    if (!read.job) return { out: { error: 'That job is no longer on the job list.' } };
    if (read.job.archived === true) return { out: { refused: `${preset.label || 'The job'} is archived. Restore it first.`, kind, division: d } };
    return { d, read, job: { id: String(preset.id), label: labelOf(read.job, preset.id, preset.label) } };
  }
  const jobText = txt(input.job).replace(/\s+/g, ' ').trim();
  const pick = await pickDivision(b, input, kind, invoicePolicy, DIVS, [jobText]);
  if (!pick.division) return { out: pick.out };
  const r = await resolveJob(b, pick.division, jobText, kind);
  if (r.out) return { out: r.out };
  return { d: pick.division, read: r.read, job: r.job };
}

/**
 * job.invoice: one line's date, number, amount or note. `preset` (an Undo,
 * a put-back): { division, id, label, lineId, changes } set as given, or
 * { …, restore } an exact put-back of a job's first lines.
 */
async function buildEditOne(b, input, preset) {
  const kind = 'job.invoice';
  const P = C.preview();
  const j = await invoiceJob(b, input, kind, preset);
  if (j.out) return j.out;
  const { d, read, job } = j;
  const v = read.job;
  let at, changes;
  if (preset) {
    at = lineAt(v, preset.lineId);
    if (!at && !preset.restore) return { error: 'That invoice is no longer on the job.' };
    changes = preset.changes || {};
  } else {
    const f = findLine(b, v, input.invoice);
    if (f.error) return { error: f.error };
    at = f;
    const c = lineChanges(b, input, false);
    if (c.error) return { error: c.error };
    changes = c.changes;
  }
  if (at && JI._invLines(v)[at.pos - 1] && IC._invComboOf(at.line)) return { refused: COMBO_SHARE, kind, division: d };
  const lineId = preset ? preset.lineId : at.line.id;
  const fields = preset && preset.restore ? clone(preset.restore.fields)
    : linesAfter(v, list => {
      const l = list.find(x => x && typeof x === 'object' && String(x.id) === String(lineId));
      if (!l) return false;
      Object.assign(l, changes);
      return true;
    });
  if (!fields) return { error: 'That invoice is no longer on the job.' };
  const before = at ? at.line : null;
  const keys = ['number', 'date', 'amount', 'note'].filter(k => has(changes, k) && txt(before && before[k]) !== txt(changes[k]));
  if (!preset && !keys.length) return { error: `${lineName(at.line, at.pos)} on ${job.label} already reads so. Nothing was prepared.` };
  const why = preset && preset.restore ? tiers.changeRefusal(b.authz, d, fields, undefined, preset.restore.mathis.undoAction)
    : tiers.fieldsRefusal(b.authz, d, fields);
  if (why) return { refused: why, kind, division: d };
  const afterLine = Object.assign({}, before || {}, changes);
  const name = before ? lineName(before, at.pos) : 'An invoice';
  const card = P.baseCard(b, { kind, division: d, title: `Change an invoice \u00b7 ${job.label}`, record: `${name} \u00b7 ${job.label}`, summary: `${job.label} \u00b7 ${label(d)}` });
  const invBefore = JI._invTotal(v);
  const invAfter = JI._invTotal(writtenOf(v, fields, preset));
  const rows = [P.row('job', 'Job', job.label), P.row('division', 'Division', label(d)), P.row('invoice', 'Invoice', name)]
    .concat(lineRows(P, afterLine, before, keys.length ? keys : ['number', 'date', 'amount', 'note']));
  rows.push(P.row('invoiced', 'Invoiced to Date', R.money(invAfter), { before: R.money(invBefore) }));
  card.blocks.push({ heading: job.label, rows });
  const after = [INV_AFTER];
  if (legacyOf(v) && !(preset && preset.restore)) after.unshift(LEGACY_NOTE);
  P.section(card, 'afterwards', 'Afterwards', after);
  const key = W.jobKeyOf(d, job.id);
  return {
    kind, verb: 'edit', division: d, record: card.record, card,
    items: [{ kind, division: d, recordId: `${key}#inv:${lineId}`, basePrint: invPrint(job.id, read, lineId),
      before: { id: job.id, name: job.label, lineId, pos: at ? at.pos : null, line: before ? clone(before) : null, legacy: legacyOf(v),
        fields: legacyOf(v) ? keepOf(v) : null },
      after: { changes: clone(changes), line: clone(afterLine) },
      request: Object.assign({ key, id: job.id, lineId, call: callOf(key, fields) }, preset && preset.restore ? { restore: clone(preset.restore) } : {}) }],
  };
}
/**
 * The record as a card's write leaves it, for the card's own rows: `fields`
 * merged in, and an exact put-back's removed keys taken off (a job's first
 * lines undone has no invoices key, so its Invoiced to Date reads the figure).
 */
function writtenOf(v, fields, preset) {
  const out = Object.assign({}, v, fields);
  const off = preset && preset.restore && preset.restore.mathis && preset.restore.mathis.undoAction ? preset.restore.mathis.undoAction.remove : null;
  for (const k of Array.isArray(off) ? off : []) delete out[k];
  return out;
}
/** The record's invoice keys as stored (for an exact put-back of a job's first lines). */
function keepOf(v) {
  const out = {};
  for (const k of ['invoices', 'invoiced']) if (has(v, k)) out[k] = clone(v[k]);
  return out;
}

/** Several invoices of one job given the same change: one card (./multi.js). */
async function buildEdit(b, input) {
  const list = Array.isArray(input && input.invoices) ? input.invoices : null;
  if (!list || !list.length) {
    if (!txt(input && input.invoice).trim()) return { error: 'Name the invoice, or the invoices.' };
    return buildEditOne(b, input);
  }
  if (txt(input.invoice).trim()) return { error: 'Name the invoices in invoices only, not invoice as well.' };
  return require('./multi').buildMany(b, list, ref => buildEditOne(b, Object.assign({}, input, { invoice: ref, invoices: undefined })), {
    noun: 'invoices', one: 'invoice', which: ref => txt(ref).slice(0, 80), title: n => `Change ${n} invoices`,
  });
}

/**
 * job.invoice.add: a line at the foot of the job's list, as invAdd puts one.
 * `preset` (an Undo of a delete): { division, id, label, line, index } the
 * line put back with its id at its place; or { …, restore }.
 */
async function buildAdd(b, input, preset) {
  const kind = 'job.invoice.add';
  const P = C.preview();
  const j = await invoiceJob(b, input, kind, preset);
  if (j.out) return j.out;
  const { d, read, job } = j;
  const v = read.job;
  let line, index = null;
  if (preset) {
    line = clone(preset.line);
    index = preset.index;
    if (!preset.restore && lineAt(v, line.id)) return { error: 'That invoice is on the job already.' };
  } else {
    const c = lineChanges(b, input, true);
    if (c.error) return { error: c.error };
    if (!['date', 'amount', 'number', 'note'].some(k => txt(c.changes[k]).trim())) return { error: 'Give the invoice its amount, number, date or note.' };
    line = Object.assign({ id: uid(), date: '', amount: '', number: '', note: '' }, c.changes);
  }
  const fields = preset && preset.restore ? clone(preset.restore.fields) : linesAfter(v, list => {
    if (index === null || index === undefined) list.push(clone(line));
    else list.splice(Math.min(Math.max(0, Number(index) || 0), list.length), 0, clone(line));
  });
  const why = preset && preset.restore ? tiers.changeRefusal(b.authz, d, fields, undefined, preset.restore.mathis.undoAction)
    : tiers.fieldsRefusal(b.authz, d, fields);
  if (why) return { refused: why, kind, division: d };
  const pos = preset && preset.restore ? 1 : (JI._invLines(writtenOf(v, fields, preset)).findIndex(l => String(l.id) === String(line.id)) + 1);
  const name = lineName(line, pos || 1);
  const title = preset ? `Put an invoice back \u00b7 ${job.label}` : `Add an invoice \u00b7 ${job.label}`;
  const card = P.baseCard(b, { kind, division: d, title, record: `${name} \u00b7 ${job.label}`, summary: `${job.label} \u00b7 ${label(d)}` });
  const rows = [P.row('job', 'Job', job.label), P.row('division', 'Division', label(d)), P.row('invoice', 'Invoice', name)]
    .concat(lineRows(P, line, undefined, ['number', 'date', 'amount', 'note']));
  rows.push(P.row('invoiced', 'Invoiced to Date', R.money(JI._invTotal(writtenOf(v, fields, preset))), { before: R.money(JI._invTotal(v)) }));
  card.blocks.push({ heading: job.label, rows });
  const after = [preset ? 'It goes back in its place in the job\'s list.' : 'It goes at the foot of the job\'s list.',
    'Every open job page shows it within a minute; Undo (a delete you type the number for) for 24 hours while no one changes it.'];
  if (legacyOf(v) && !(preset && preset.restore)) after.unshift(LEGACY_NOTE);
  P.section(card, 'afterwards', 'Afterwards', after);
  const key = W.jobKeyOf(d, job.id);
  return {
    kind, verb: 'create', division: d, record: card.record, card,
    items: [{ kind, division: d, recordId: `${key}#inv:${line.id}`, basePrint: invPrint(job.id, read, line.id),
      before: { id: job.id, name: job.label, lineId: String(line.id), legacy: legacyOf(v), fields: keepOf(v) },
      after: { line: clone(line), pos },
      request: Object.assign({ key, id: job.id, lineId: String(line.id), line: clone(line), index, call: callOf(key, fields) },
        preset && preset.restore ? { restore: clone(preset.restore) } : {}) }],
  };
}

/**
 * job.invoice.delete: a line taken off, once its number (else INVOICE <its
 * place>) is typed. `preset` (an Undo of an add): { division, id, label,
 * lineId } or { …, restore }.
 */
async function buildDelete(b, input, preset) {
  const kind = 'job.invoice.delete';
  const P = C.preview();
  const j = await invoiceJob(b, input, kind, preset);
  if (j.out) return j.out;
  const { d, read, job } = j;
  const v = read.job;
  let at;
  if (preset) {
    at = lineAt(v, preset.lineId);
    if (!at) return { error: 'That invoice is no longer on the job.' };
  } else {
    const f = findLine(b, v, input.invoice);
    if (f.error) return { error: f.error };
    at = f;
  }
  if (IC._invComboOf(at.line)) return { refused: 'That invoice is a share of a combined invoice: it is deleted off every job at once, in the Combined invoice dialog on the Projects tab, or ask me to delete the combined invoice.', kind, division: d };
  const lineId = String(at.line.id);
  const raw = linesIn(v);
  const index = raw ? raw.findIndex(l => l && typeof l === 'object' && String(l.id) === lineId) : 0;
  const fields = preset && preset.restore ? clone(preset.restore.fields) : linesAfter(v, list => {
    const i = list.findIndex(l => l && typeof l === 'object' && String(l.id) === lineId);
    if (i < 0) return false;
    list.splice(i, 1);
    return true;
  });
  if (!fields) return { error: 'That invoice is no longer on the job.' };
  const why = preset && preset.restore ? tiers.changeRefusal(b.authz, d, fields, undefined, preset.restore.mathis.undoAction)
    : tiers.fieldsRefusal(b.authz, d, fields);
  if (why) return { refused: why, kind, division: d };
  const name = lineName(at.line, at.pos);
  const typed = typedOf(at.line, at.pos);
  const card = P.baseCard(b, { kind, division: d, title: `Delete an invoice \u00b7 ${job.label}`, record: `${name} \u00b7 ${job.label}`, summary: `${job.label} \u00b7 ${label(d)}` });
  card.danger = true;
  const rows = [P.row('job', 'Job', job.label), P.row('division', 'Division', label(d)), P.row('invoice', 'Invoice', name)]
    .concat(lineRows(P, at.line, undefined, ['number', 'date', 'amount', 'note']));
  rows.push(P.row('invoiced', 'Invoiced to Date', R.money(JI._invTotal(writtenOf(v, fields, preset))), { before: R.money(JI._invTotal(v)) }));
  card.blocks.push({ heading: job.label, rows });
  const after = ['The invoice comes off the job, and Invoiced to Date drops by its amount.',
    'Every open job page shows it within a minute; Undo puts it back in its place for 24 hours while no one changes the job\'s invoices.'];
  if (legacyOf(v) && !(preset && preset.restore)) after.unshift(LEGACY_NOTE);
  P.section(card, 'afterwards', 'Afterwards', after);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  const key = W.jobKeyOf(d, job.id);
  return {
    kind, verb: 'delete', division: d, record: card.record, card,
    items: [{ kind, division: d, recordId: `${key}#inv:${lineId}`, basePrint: invPrint(job.id, read, lineId),
      before: { id: job.id, name: job.label, lineId, pos: at.pos, index: index < 0 ? 0 : index, line: clone(at.line), legacy: legacyOf(v), fields: keepOf(v) },
      after: null,
      request: Object.assign({ key, id: job.id, lineId, confirmText: typed, call: callOf(key, fields) },
        preset && preset.restore ? { restore: clone(preset.restore) } : {}) }],
  };
}

// ── Execution: invoice lines ────────────────────────────────────────────────

const keyParts = item => {
  const req = item.request || {};
  return { key: txt(req.key), id: txt(req.id || (item.before && item.before.id)) };
};
const nameOf = item => txt(item.before && item.before.name) || 'The job';
const divOfKey = key => (/^fct_paving_/.test(key) ? 'paving' : /^fct_kiewit_/.test(key) ? 'kiewit' : /^fct_mansio_/.test(key) ? 'mansio' : 'turf');

/** The fields an invoice item merges, from the value its write goes on (null: its line is not there). */
function invFieldsOf(kindKey, item) {
  const req = item.request || {};
  if (req.restore) return () => clone(req.restore.fields);
  const lineId = txt(req.lineId);
  if (kindKey === 'job.invoice') {
    return value => linesAfter(value, list => {
      const l = list.find(x => x && typeof x === 'object' && String(x.id) === lineId);
      if (!l || IC._invComboOf(l)) return false;
      Object.assign(l, clone(item.after.changes));
      return true;
    });
  }
  if (kindKey === 'job.invoice.add') {
    return value => linesAfter(value, list => {
      if (list.some(x => x && typeof x === 'object' && String(x.id) === lineId)) return false;
      const idx = req.index;
      if (idx === null || idx === undefined) list.push(clone(req.line));
      else list.splice(Math.min(Math.max(0, Number(idx) || 0), list.length), 0, clone(req.line));
      return true;
    });
  }
  return value => linesAfter(value, list => {
    const i = list.findIndex(x => x && typeof x === 'object' && String(x.id) === lineId);
    if (i < 0 || IC._invComboOf(list[i])) return false;
    list.splice(i, 1);
    return true;
  });
}

/** Does the record hold what the item set? */
function invHolds(kindKey, item, v) {
  if (!isObj(v) || v.archived === true) return false;
  const req = item.request || {};
  if (req.restore) return Object.entries(req.restore.fields || {}).every(([k, x]) => same(v[k], x))
    && (req.restore.mathis.undoAction.remove || []).every(k => !has(v, k));
  const at = lineAt(v, req.lineId);
  if (kindKey === 'job.invoice.delete') return !at;
  if (!at) return false;
  if (kindKey === 'job.invoice.add') return same(Object.assign({}, at.line, { legacy: undefined }), Object.assign({}, req.line, { legacy: undefined }));
  return Object.entries(item.after.changes || {}).every(([k, x]) => txt(at.line[k]) === txt(x));
}

const invDone = (kindKey, item) => {
  if (kindKey === 'job.invoice.add') return `An invoice is added to ${nameOf(item)}.`;
  if (kindKey === 'job.invoice.delete') return `An invoice is deleted from ${nameOf(item)}.`;
  return `An invoice on ${nameOf(item)} is changed.`;
};
/** What a landed invoice item records: the line as stored now, and the job's invoice keys (an exact Undo's `after`). */
const invAfterOf = (item, v) => {
  const at = lineAt(v, (item.request || {}).lineId);
  return Object.assign({}, clone(item.after || {}), { stored: at ? at.line : null, fields: keepOf(v) });
};

function invRun(kindKey) {
  return {
    async preflight(ctx, row, item) {
      const { key, id } = keyParts(item);
      const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
      const st = W.stateOf(read);
      if (st.deleted) return { gone: true };
      if (st.archived) return { stale: true, why: `${nameOf(item)} is archived now. Restore it first. Nothing was changed.` };
      if (invPrint(id, read, txt(item.request.lineId)) !== item.base_print) return { stale: true, why: `That invoice on ${nameOf(item)} changed since this card was made. Nothing was changed.` };
      return { ok: true, current: { value: read.value, version: read.version } };
    },
    async run(ctx, row, item, current) {
      const { key, id } = keyParts(item);
      const req = item.request || {};
      const w = await patchWith(ctx, key, current, invFieldsOf(kindKey, item), req.restore ? req.restore.mathis : null);
      if (w.outcome === 'stale') return { outcome: 'stale', why: `${nameOf(item)} changed while this card was being confirmed. Nothing more was changed.` };
      if (w.answer && w.answer.status === 200 && w.answer.body && w.answer.body.ok) {
        const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
        return outcomeOf(w.answer, nameOf(item), invAfterOf(item, read.value), invPrint(id, read, txt(req.lineId)), invDone(kindKey, item));
      }
      return outcomeOf(w.answer, nameOf(item));
    },
    async landed(sql, row, item) {
      const { key, id } = keyParts(item);
      const read = await W.readKey(sql, row.company_code, key);
      if (!invHolds(kindKey, item, read.value)) return { landed: false };
      return { landed: true, after: invAfterOf(item, read.value), afterPrint: invPrint(id, read, txt(item.request.lineId)), message: invDone(kindKey, item) };
    },
    goneMessage: (row, item) => `${nameOf(item)} is no longer on the job list. Nothing was changed.`,
  };
}

async function invUndoCheck(ctx, row, item) {
  const { key, id } = keyParts(item);
  const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
  const st = W.stateOf(read);
  if (st.deleted || st.archived) return { reason: `${nameOf(item)} is ${st.deleted ? 'no longer on the job list' : 'archived'}, so Undo is no longer offered.` };
  if (invPrint(id, read, txt(item.request.lineId)) !== item.after_print) return { reason: `That invoice on ${nameOf(item)} changed since, so Undo is no longer offered.` };
  // An exact put-back sets the job's invoice keys whole: only while they are
  // as the card left them (another invoice added or changed since is kept,
  // and the Undo is no longer offered).
  if (needsExact(item)) {
    const left = item.after && isObj(item.after.fields) ? item.after.fields : null;
    if (!left || !same(keepOf(isObj(read.value) ? read.value : {}), left)) {
      return { reason: `The invoices on ${nameOf(item)} changed since, so Undo is no longer offered.` };
    }
  }
  return { ok: true, current: read };
}

/**
 * The exact put-back of a job's invoice keys, where the card's write changed
 * the record's shape: a job that had no lines (its Invoiced to Date figure
 * taken in), or an Undo that was itself exact. null where a plain inverse does.
 */
const needsExact = item => Boolean((item.before || {}).legacy || (item.request && item.request.restore));
/**
 * …held to what the card left (item.after.fields, recorded when it landed),
 * never to the record read now: the data handler then answers Conflict, and
 * writes nothing, once anyone has changed the job's invoices since.
 */
function exactUndo(item) {
  if (!needsExact(item)) return null;
  const left = item.after && isObj(item.after.fields) ? item.after.fields : null;
  if (!left) return null;
  return restoreOf((item.before || {}).fields || {}, left, ['invoices', 'invoiced']);
}

function invBuildUndo(b, row, item, check) {
  const d = row.division || divOfKey(keyParts(item).key);
  const id = keyParts(item).id;
  const lbl = nameOf(item);
  const bf = item.before || {};
  const exact = exactUndo(item);
  if (needsExact(item) && !exact) return { error: `The invoices on ${lbl} could not be put back as they were.` };
  const lineId = txt(item.request.lineId);
  if (item.kind === 'job.invoice') {
    if (exact) return buildEditOne(b, null, { division: d, id, label: lbl, lineId, restore: exact });
    const changes = {};
    for (const k of Object.keys((item.after && item.after.changes) || {})) changes[k] = txt(bf.line && bf.line[k]);
    return buildEditOne(b, null, { division: d, id, label: lbl, lineId, changes });
  }
  if (item.kind === 'job.invoice.add') return buildDelete(b, null, { division: d, id, label: lbl, lineId, restore: exact || undefined });
  return buildAdd(b, null, { division: d, id, label: lbl, line: clone(bf.line), index: bf.index, restore: exact || undefined });
}

// ── Combined invoices (Turf) ────────────────────────────────────────────────

const COMBO_AFTER = 'Each job\'s Invoiced to Date changes by its share; all or nothing.';
const COMBO_ARCHIVED = 'It covers an archived job: change it in its dialog on the Projects tab.';
const STOPS = {
  gone: 'A job it covers is no longer on the job list.',
  deleted: 'That combined invoice was deleted since.',
  changed: 'That combined invoice changed since it was read.',
  behind: 'That combined invoice covers a job this card did not read.',
  one: 'A combined invoice covers two jobs or more.',
  'source-gone': 'The invoice it is split from is no longer on the job.',
  'source-changed': 'The invoice it is split from changed since it was read.',
  'source-split': 'The invoice it is split from is already split.',
  nothing: 'Nothing to change.',
};

/** The Turf jobs carrying a share of combined invoice `cid`, or a mark of its delete: their ids. */
async function comboHolders(sql, co, cid) {
  const prefix = `${co}:${W.jobKeyOf(TURF, '')}`;
  const r = await sql`
    SELECT key FROM app_data
     WHERE starts_with(key, ${prefix}) AND jsonb_typeof(value) = 'object'
       AND (value->'invoices' @> ${JSON.stringify([{ combo: { id: String(cid) } }])}::jsonb
            OR (jsonb_typeof(value->'invoiceCombosGone') = 'object' AND value->'invoiceCombosGone' ? ${String(cid)}))`;
  const rows = Array.isArray(r) ? r : (r && r.rows) || [];
  return rows.map(x => String(x.key).slice(prefix.length)).filter(Boolean);
}

/** Each job of `ids` read now, in that order: Map id -> { exists, value, version }. */
async function readJobs(sql, co, ids) {
  const out = new Map();
  for (const id of ids) out.set(String(id), await W.readKey(sql, co, W.jobKeyOf(TURF, id)));
  return out;
}
const dedupe = ids => [...new Set(ids.filter(id => id != null && id !== '').map(String))];
const activeCopies = reads => new Map([...reads].filter(([, r]) => r.exists && isObj(r.value)).map(([id, r]) => [id, clone(r.value)]));

/** The combined invoice's state on the jobs carrying it now: { cid, state, reads } | { error }. */
async function comboNow(sql, co, cid, also) {
  const holders = await comboHolders(sql, co, cid);
  const first = await readJobs(sql, co, dedupe(holders.concat(also || [])));
  const copies = activeCopies(first);
  const find = id => copies.get(String(id)) || null;
  const state = IC._invComboState(cid, [...copies.values()], find);
  return { state, reads: first, around: state ? IC._invComboAround(cid, [...copies.values()], find) : [] };
}

/** One job as a combined invoice's card compares it: its state, its share of `cid`, the copy, the delete mark. */
function comboJobPrint(id, read, cid) {
  const st = W.stateOf(read);
  const v = read && read.exists && isObj(read.value) ? read.value : {};
  const shares = (Array.isArray(v.invoices) ? v.invoices : []).filter(l => { const c = IC._invComboOf(l); return c && String(c.id) === String(cid); });
  const gone = isObj(v.invoiceCombosGone) && v.invoiceCombosGone[cid] ? v.invoiceCombosGone[cid] : null;
  return { id: String(id), deleted: st.deleted, archived: st.archived, shares, gone, legacy: legacyOf(v) };
}
const comboPrint = (ids, reads, cid) => C.printOf(ids.map(id => comboJobPrint(id, reads.get(String(id)), cid)));
/** Each job's own print as the card read it: an attempt that reached some jobs is finished only while the others are as read. */
const jobPrints = (ids, reads, cid) => Object.fromEntries(ids.map(id => [String(id), C.printOf(comboJobPrint(id, reads.get(String(id)), cid))]));

/** The jobs named, each resolved and read, active: { jobs: [{ id, label, read }] } | { out }. */
async function resolveJobs(b, refs, kind) {
  const out = [];
  for (const ref of refs) {
    const r = await resolveJob(b, TURF, ref, kind);
    if (r.out) return { out: r.out.refused && /archived/.test(r.out.refused) ? Object.assign({}, r.out, { refused: `${r.out.refused} ${COMBO_ARCHIVED}` }) : r.out };
    if (out.some(x => x.id === r.job.id)) return { out: { error: `${r.job.label} is named twice. Name each job once.` } };
    out.push({ id: r.job.id, label: r.job.label, read: r.read });
  }
  return { jobs: out };
}

/** The combined invoice named on a job: its id, or { out }. */
function comboOn(b, v, text, jobLabel) {
  const raw = txt(text).replace(/\s+/g, ' ').trim();
  const shares = (Array.isArray(v.invoices) ? v.invoices : []).filter(l => IC._invComboOf(l));
  if (!shares.length) return { error: `${jobLabel} carries no share of a combined invoice.` };
  if (!raw) {
    if (shares.length === 1) return { cid: String(shares[0].combo.id), line: shares[0] };
    return { error: `${jobLabel} carries shares of ${shares.length} combined invoices: name it by its number.` };
  }
  if (!b.inTyped(raw)) return { error: `Use the user's own words for the invoice: "${raw.slice(0, 60)}" is not in what they typed.` };
  const bare = raw.replace(/^(?:the\s+)?(?:combined\s+)?(?:invoice|inv\.?)\s*(?:#|no\.?|number)?\s*/i, '').trim();
  const hit = shares.filter(l => txt(l.number).trim() && [fold(raw), fold(bare)].includes(fold(l.number)));
  if (hit.length === 1) return { cid: String(hit[0].combo.id), line: hit[0] };
  if (hit.length > 1) return { error: `${jobLabel} carries ${hit.length} combined invoices numbered ${txt(hit[0].number).trim()}.` };
  return { error: `${jobLabel} carries no combined invoice numbered "${raw.slice(0, 60)}".` };
}

/** The plan's deps on the server: nothing in hand but what was read now; no job held archived (Mathis refuses one). */
const planDeps = (copies, ids) => ({ uid: ids.uid || uid, now: () => ids.now || new Date().toISOString(),
  inHand: id => copies.has(String(id)) && !(copies.get(String(id)) || {}).archived, archivedAs: () => '' });

/**
 * job.combo: a combined invoice made, or one changed (its total, how it is
 * shared, its jobs, number, date or note). `preset` (an Undo of an edit):
 * { cid, parts, fields } set as given.
 */
async function buildCombo(b, input, preset) {
  const kind = 'job.combo';
  const P = C.preview();
  const said = txt(input && input.division).trim();
  const d = said ? divisionNamed(said) : TURF;
  const typedDivs = divisionsTyped(b, [].concat(input && input.jobs || [], input && input.job || []).map(txt));
  if ((d && d !== TURF) || typedDivs.some(x => x !== TURF)) return { refused: comboPolicy(b.authz, d && d !== TURF ? d : typedDivs.find(x => x !== TURF)).reason, kind, division: d || null };
  const pol = comboPolicy(b.authz, TURF);
  if (!pol.ok) return { refused: pol.reason, kind, division: TURF };
  let mode = 'new', cid = null, base = null, goneBase = null, prior = null, priorLine = null, refs = [];
  const editing = preset || txt(input.invoice).trim() || (txt(input.job).trim() && !(Array.isArray(input.jobs) && input.jobs.length));
  if (editing) {
    mode = 'edit';
    if (preset) cid = preset.cid;
    else {
      const r = await resolveJob(b, TURF, input.job || (input.jobs || [])[0], kind);
      if (r.out) return r.out;
      const c = comboOn(b, r.read.job, input.invoice, r.job.label);
      if (c.error) return { error: c.error };
      cid = c.cid;
    }
  }
  // The jobs given shares, resolved and read.
  let jobs = null;
  const named = Array.isArray(input && input.jobs) ? input.jobs.map(txt).filter(x => x.trim()) : [];
  if (named.length) {
    if (named.length > MAX_JOBS) return { error: `A combined invoice covers at most ${MAX_JOBS} jobs.` };
    const r = await resolveJobs(b, named, kind);
    if (r.out) return r.out;
    jobs = r.jobs;
  }
  let now = null;
  if (mode === 'edit') {
    now = await comboNow(b.sql, b.co, cid, []);
    if (!now.state) return { error: 'That combined invoice is no longer on any job.' };
    if (now.state.deleted) return { refused: 'That combined invoice was deleted. Nothing was prepared.', kind, division: TURF };
    prior = now.state.combo; priorLine = now.state.line;
    base = { rev: prior.rev, at: prior.at };
    goneBase = now.state.gone || null;
    if (preset) refs = preset.parts.map(x => x.id);
    else if (!jobs) refs = (prior.jobs || []).map(j => String(j.id));
    if (!jobs) {
      jobs = [];
      for (const id of refs) {
        const r = now.reads.get(String(id)) || await W.readKey(b.sql, b.co, W.jobKeyOf(TURF, id));
        if (!r.exists || !isObj(r.value)) return { refused: 'A job it covers is no longer on the job list: change it in its dialog on the Projects tab.', kind, division: TURF };
        if (r.value.archived === true) return { refused: COMBO_ARCHIVED, kind, division: TURF };
        jobs.push({ id: String(id), label: labelOf(r.value, id), read: r });
      }
    }
    for (const j of (prior.jobs || [])) {
      const r = now.reads.get(String(j.id));
      if (r && r.exists && isObj(r.value) && r.value.archived === true) return { refused: COMBO_ARCHIVED, kind, division: TURF };
    }
  }
  if (!jobs || jobs.length < 2) return { error: 'A combined invoice covers two jobs or more: name them.' };
  if (jobs.length > MAX_JOBS) return { error: `A combined invoice covers at most ${MAX_JOBS} jobs.` };
  // Its total, how it is shared, and its words.
  const f = preset ? clone(preset.fields) : {};
  if (!preset) {
    const tot = input.total !== undefined && input.total !== null ? txt(typeof input.total === 'number' ? String(input.total) : input.total).replace(/[$,\s]/g, '') : '';
    if (tot) {
      if (!Number.isFinite(Number(tot))) return { error: 'The total is a number (below 0 for a credit).' };
      if (!R.anchoredNumber(Math.abs(Number(tot)), b.typed) && !R.anchoredNumber(Number(tot), b.typed)) return { error: `The total must be the user's own figure: ${tot} is not in what they typed.` };
      f.total = tot;
    } else if (prior) f.total = txt(prior.total);
    else return { error: 'Give the combined invoice its total.' };
    const by = txt(input.by).trim();
    f.by = by === 'hand' || by === 'contract' ? by : (prior ? (prior.by === 'hand' ? 'hand' : 'contract') : (Array.isArray(input.amounts) && input.amounts.length ? 'hand' : 'contract'));
    const c = lineChanges(b, { date: input.date, number: input.number, note: input.note }, true);
    if (c.error) return { error: c.error };
    for (const k of ['date', 'number', 'note']) f[k] = has(c.changes, k) ? c.changes[k] : (priorLine ? txt(k === 'date' ? JI._invDate(priorLine) : priorLine[k]) : '');
  }
  // The shares: by each job's contract (_invComboShares), or as typed.
  let parts;
  if (preset) parts = clone(preset.parts);
  else if (f.by === 'contract') {
    const shares = IC._invComboShares(f.total, jobs.map(j => IC._invComboContract(j.read.value)));
    if (!shares) return { error: 'None of these jobs has a contract figure to share by: give each job\'s amount by hand.' };
    parts = jobs.map((j, i) => ({ id: j.id, amount: String(shares[i]) }));
  } else {
    const amounts = Array.isArray(input.amounts) ? input.amounts : [];
    parts = [];
    for (const j of jobs) {
      const hit = amounts.find(a => isObj(a) && (R.matchJob([{ id: j.id, name: j.read.value['project-name'] || '', jobNumber: j.read.value['job-number'] || '' }], txt(a.job)).job));
      const s = hit ? txt(typeof hit.amount === 'number' ? String(hit.amount) : hit.amount).replace(/[$,\s]/g, '') : '';
      if (!s || !Number.isFinite(Number(s))) return { error: `Give ${j.label}'s amount (shared by hand), or share it by contract.` };
      if (!R.anchoredNumber(Math.abs(Number(s)), b.typed) && !R.anchoredNumber(Number(s), b.typed)) return { error: `${j.label}'s amount must be the user's own figure: ${s} is not in what they typed.` };
      parts.push({ id: j.id, amount: s });
    }
    const sum = parts.reduce((s, x) => s + Math.round(Number(x.amount) * 100), 0);
    if (sum !== Math.round(Number(f.total) * 100)) return { error: `The amounts add up to ${R.money(sum / 100)}, not the total of ${R.money(Number(f.total))}.` };
  }
  // The plan, on the jobs read now, as the dialog's Save makes it.
  const st = { mode, projId: jobs[0].id };
  if (mode === 'edit') Object.assign(st, { cid, base, goneBase });
  else st.newId = uid();
  const aroundIds = mode === 'edit' ? now.around : [];
  const ids = dedupe(parts.map(x => x.id).concat(st.projId, aroundIds));
  const reads = await readJobs(b.sql, b.co, ids);
  for (const id of ids) {
    const r = reads.get(id);
    if (r.exists && isObj(r.value) && r.value.archived === true) return { refused: COMBO_ARCHIVED, kind, division: TURF };
  }
  const copies = activeCopies(reads);
  const seen = { read: new Set(ids), deleted: new Set(ids.filter(id => !copies.has(id))) };
  const was = new Map([...copies].map(([id, v]) => [id, clone(v)]));
  const plan = IC.planSave(clone(st), parts, f, copies, seen, planDeps(copies, {}));
  if (plan.stop) return { refused: `${STOPS[plan.stop] || 'It cannot be saved as it stands.'} Nothing was prepared.`, kind, division: TURF };
  // Fields the card shows (and the tier table holds it to): every job's.
  for (const id of plan.touched) {
    const send = IC._invComboSend(IC._invComboFields(was.get(id)), IC._invComboFields(copies.get(id)));
    if (!Object.keys(send).length) continue;
    const why = tiers.fieldsRefusal(b.authz, TURF, send);
    if (why) return { refused: why, kind, division: TURF };
  }
  const number = txt(f.number).trim();
  const record = number ? `Combined invoice ${number}` : 'A combined invoice';
  const title = mode === 'edit' ? `Change a combined invoice${number ? ` \u00b7 ${number}` : ''}` : `Make a combined invoice${number ? ` \u00b7 ${number}` : ''}`;
  const card = P.baseCard(b, { kind, division: TURF, title, record, summary: `${C.plural(parts.length, 'job', 'jobs')} \u00b7 ${label(TURF)}` });
  const head = [P.row('invoice', 'Invoice number', textOr(f.number, 'None'), prior ? { before: textOr(priorLine && priorLine.number, 'None') } : undefined),
    P.row('date', 'Date', dateText(f.date), prior ? { before: dateText(priorLine && priorLine.date) } : undefined),
    P.row('total', 'Total', moneyText(f.total), prior ? { before: moneyText(prior.total) } : undefined),
    P.row('by', 'Shared by', f.by === 'hand' ? 'By hand' : 'Contract', prior ? { before: prior.by === 'hand' ? 'By hand' : 'Contract' } : undefined)];
  if (txt(f.note).trim() || (priorLine && txt(priorLine.note).trim())) head.push(P.row('note', 'Note', textOr(f.note, 'None'), prior ? { before: textOr(priorLine && priorLine.note, 'None') } : undefined));
  card.blocks.push({ heading: record, rows: head.map(r => (r.before !== undefined && r.before === r.after ? P.row(r.key, r.label, r.after) : r)) });
  const shareOf = (v, id) => {
    const l = (Array.isArray(v && v.invoices) ? v.invoices : []).find(x => { const c = IC._invComboOf(x); return c && String(c.id) === String(plan.cid || st.cid || st.newId); });
    return l ? moneyText(l.amount) : 'None';
  };
  for (const id of plan.touched) {
    const v0 = was.get(id), v1 = copies.get(id);
    const rows = [P.row('job', 'Job', labelOf(v0, id)), P.row('share', 'Share', shareOf(v1, id), { before: shareOf(v0, id) })];
    if (f.by === 'contract' && parts.some(x => x.id === id)) rows.push(P.row('contract', 'Contract', R.money(IC._invComboContract(v0))));
    rows.push(P.row('invoiced', 'Invoiced to Date', R.money(JI._invTotal(v1)), { before: R.money(JI._invTotal(v0)) }));
    card.blocks.push({ heading: labelOf(v0, id), rows });
  }
  P.section(card, 'afterwards', 'Afterwards', [COMBO_AFTER, 'Every open job page shows it within a minute; Undo for 24 hours while no one changes it.']);
  const key = W.jobKeyOf(TURF, st.projId);
  const theCid = st.cid || st.newId;
  return {
    kind, verb: 'edit', division: TURF, record, card,
    items: [{ kind, division: TURF, recordId: `${key}#combo:${theCid}`, basePrint: comboPrint(ids, reads, theCid),
      before: { id: st.projId, name: record, cid: theCid, mode, prior: prior ? { combo: clone(prior), line: { number: txt(priorLine.number), date: JI._invDate(priorLine), note: txt(priorLine.note) } } : null },
      after: { cid: theCid, parts: clone(parts), fields: clone(f), touched: plan.touched.slice() },
      request: { key, id: st.projId, cid: theCid, st, parts, fields: f, ids, prints: jobPrints(ids, reads, theCid), call: callOf(key, {}) } }],
  };
}

/** job.combo.delete: the combined invoice off every job, once its number (else INVOICE) is typed. No Undo (D7). */
async function buildComboDelete(b, input) {
  const kind = 'job.combo.delete';
  const said = txt(input && input.division).trim();
  const d = said ? divisionNamed(said) : TURF;
  if (d && d !== TURF) return { refused: comboPolicy(b.authz, d).reason, kind, division: d };
  const pol = comboPolicy(b.authz, TURF);
  if (!pol.ok) return { refused: pol.reason, kind, division: TURF };
  const r = await resolveJob(b, TURF, input.job, kind);
  if (r.out) return r.out.refused && /archived/.test(r.out.refused) ? Object.assign({}, r.out, { refused: `${r.out.refused} ${COMBO_ARCHIVED}` }) : r.out;
  const c = comboOn(b, r.read.job, input.invoice, r.job.label);
  if (c.error) return { error: c.error };
  return comboDeleteCard(b, c.cid, r.job.id);
}

/** The delete card of combined invoice `cid`, read from the job `jobId` (an Undo of a new one names it so). */
async function comboDeleteCard(b, cid, jobId) {
  const kind = 'job.combo.delete';
  const P = C.preview();
  const pol = comboPolicy(b.authz, TURF);
  if (!pol.ok) return { refused: pol.reason, kind, division: TURF };
  const c = { cid: String(cid) };
  const r = { job: { id: String(jobId) } };
  const now = await comboNow(b.sql, b.co, c.cid, [r.job.id]);
  if (!now.state) return { error: 'That combined invoice is no longer on any job.' };
  if (now.state.deleted) return { refused: 'That combined invoice was deleted. Nothing was prepared.', kind, division: TURF };
  const ids = dedupe([r.job.id].concat(now.around));
  const reads = await readJobs(b.sql, b.co, ids);
  for (const id of ids) {
    const x = reads.get(id);
    if (x.exists && isObj(x.value) && x.value.archived === true) return { refused: COMBO_ARCHIVED, kind, division: TURF };
  }
  const copies = activeCopies(reads);
  const was = new Map([...copies].map(([id, v]) => [id, clone(v)]));
  const st = { cid: c.cid, projId: r.job.id, base: { rev: now.state.combo.rev, at: now.state.combo.at } };
  const plan = IC.planDelete(clone(st), copies, { read: new Set(ids), deleted: new Set(ids.filter(id => !copies.has(id))) }, planDeps(copies, {}));
  if (plan.stop) return { refused: `${STOPS[plan.stop] || 'It cannot be deleted as it stands.'} Nothing was prepared.`, kind, division: TURF };
  const combo = now.state.combo;
  const number = txt(now.state.line.number).trim();
  const typed = number ? C.typeable(number) : 'INVOICE';
  const record = number ? `Combined invoice ${number}` : 'A combined invoice';
  const card = P.baseCard(b, { kind, division: TURF, title: `Delete a combined invoice${number ? ` \u00b7 ${number}` : ''}`, record,
    summary: `${C.plural((combo.jobs || []).length, 'job', 'jobs')} \u00b7 ${label(TURF)}` });
  card.danger = true;
  card.blocks.push({ heading: record, rows: [P.row('invoice', 'Invoice number', textOr(number, 'None')), P.row('date', 'Date', dateText(now.state.line.date)),
    P.row('total', 'Total', moneyText(combo.total)), P.row('by', 'Shared by', combo.by === 'hand' ? 'By hand' : 'Contract')] });
  const shares = [];
  for (const id of plan.touched) {
    const v0 = was.get(id), v1 = copies.get(id);
    const piece = (Array.isArray(v0.invoices) ? v0.invoices : []).find(l => { const x = IC._invComboOf(l); return x && String(x.id) === String(c.cid); });
    if (piece) shares.push({ id, name: labelOf(v0, id), line: Object.assign({}, piece, { combo: undefined }) });
    if (!piece && same(JI._invTotal(v0), JI._invTotal(v1))) continue;
    card.blocks.push({ heading: labelOf(v0, id), rows: [P.row('job', 'Job', labelOf(v0, id)), P.row('share', 'Share', 'None', { before: piece ? moneyText(piece.amount) : 'None' }),
      P.row('invoiced', 'Invoiced to Date', R.money(JI._invTotal(v1)), { before: R.money(JI._invTotal(v0)) })] });
  }
  P.section(card, 'afterwards', 'Afterwards', ['It comes off every job it covers, and each job\'s Invoiced to Date drops by its share; all or nothing.',
    'It is marked deleted on each job, so an older copy of a job putting a share back reads as a leftover.',
    'No Undo: make it again in the Combined invoice dialog on the Projects tab.']);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  const key = W.jobKeyOf(TURF, r.job.id);
  return {
    kind, verb: 'delete', division: TURF, record, card,
    items: [{ kind, division: TURF, recordId: `${key}#combo:${c.cid}`, basePrint: comboPrint(ids, reads, c.cid),
      // Every share as it stood, and the copy it was (D5: deleted stays deleted, by the version check, this and the log).
      before: { id: r.job.id, name: record, cid: c.cid, combo: clone(combo), number, shares },
      after: null,
      request: { key, id: r.job.id, cid: c.cid, st, ids, prints: jobPrints(ids, reads, c.cid), confirmText: typed, call: callOf(key, {}) } }],
  };
}

// ── Execution: combined invoices ────────────────────────────────────────────

// What a confirm's attempt leaves with the card (the item's after): `tries`,
// the stamp ({ rev, at }) of the copy (a save) or of the delete mark (a
// delete) each attempt puts on the jobs, kept before its first write; `left`,
// the jobs an attempt wrote and could not put back, with what it sent them.
// From them a confirm again, a cancel and the sweep tell the jobs an attempt
// reached (a run cut off by the time limit included), so none of them says
// nothing was changed while a job carries it, and none builds a new card
// (for a new one, a second invoice) beside the shares already written.
const triesOf = item => (isObj(item && item.after) && Array.isArray(item.after.tries) ? item.after.tries.filter(isObj) : []);
const leftOf = item => (isObj(item && item.after) && isObj(item.after.left) ? item.after.left : {});

/** The jobs of `reads` carrying an attempt of this card: its copy of the invoice (its delete mark), or a write not put back, as sent. */
function heldBy(item, reads, cid, del) {
  const tries = triesOf(item);
  const left = leftOf(item);
  const ours = c => isObj(c) && tries.some(t => IC._invComboSame(c, t));
  const out = [];
  for (const [id, r] of reads) {
    if (!r || !r.exists || !isObj(r.value)) continue;
    const v = r.value;
    const stamped = del
      ? ours(isObj(v.invoiceCombosGone) ? v.invoiceCombosGone[cid] : null)
      : (Array.isArray(v.invoices) ? v.invoices : []).some(l => { const c = IC._invComboOf(l); return c && String(c.id) === String(cid) && ours(c); });
    const sent = left[String(id)];
    const now = IC._invComboFields(v);
    const asSent = isObj(sent) && Object.keys(sent).length > 0 && Object.keys(sent).every(k => same(now[k], sent[k]));
    if (stamped || asSent) out.push(String(id));
  }
  return out;
}

const andList = names => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
const comboWords = item => {
  const n = txt(item && item.before && item.before.name).trim();
  return /^Combined invoice /.test(n) ? `combined invoice ${n.slice('Combined invoice '.length)}` : 'the combined invoice';
};
/** Where an attempt stands on the jobs it reached, in plain words. */
function heldWords(item, reads, held, del) {
  const names = held.map(id => labelOf(reads.get(id) && reads.get(id).value, id));
  const one = names.length === 1;
  const what = comboWords(item);
  if (del) return `${what.charAt(0).toUpperCase()}${what.slice(1)} is already deleted on ${andList(names)}.`;
  if (item && item.before && item.before.mode === 'edit') return `${andList(names)} already ${one ? 'carries' : 'carry'} the change to ${what}.`;
  return `${andList(names)} already ${one ? 'carries its share' : 'carry their shares'} of ${what}.`;
}
const DIALOG_SAVE = 'Put it right in the Combined invoice dialog on the Projects tab: Edit, then Save, finishes it on every job; Delete takes it off.';
const DIALOG_DEL = 'Put it right in the Combined invoice dialog on the Projects tab: Delete takes it off the rest.';
const AGAIN = 'Confirm again to finish it on every job, or cancel and put it right in the Combined invoice dialog on the Projects tab.';

/**
 * Every job the card read, read again and compared; a job given a share
 * since, unread then, stales it too. An earlier attempt that reached some
 * jobs is finished (run), not built again: only while the jobs it did not
 * reach are as the card read them; else it is refused with where it stands.
 */
async function comboPreflight(ctx, row, item, del) {
  const req = item.request || {};
  const ids = (req.ids || []).map(String);
  const reads = await readJobs(ctx.sql, ctx.authz.companyCode, ids);
  const held = heldBy(item, reads, req.cid, del);
  if (held.length) {
    const stop = why => ({ ok: true, current: { reads, held, stop: `${why} ${heldWords(item, reads, held, del)} Nothing more was changed. ${del ? DIALOG_DEL : DIALOG_SAVE}` } });
    for (const id of ids) {
      const r = reads.get(id);
      if (r.exists && isObj(r.value) && r.value.archived === true) return stop(`${labelOf(r.value, id)} is archived now.`);
    }
    const prints = isObj(req.prints) ? req.prints : {};
    for (const id of ids) {
      if (held.includes(id) || prints[id] === undefined) continue;
      const r = reads.get(id);
      if (C.printOf(comboJobPrint(id, r, req.cid)) !== prints[id]) return stop(`${labelOf(r && r.value, id)} changed since this card was made.`);
    }
    const holders = await comboHolders(ctx.sql, ctx.authz.companyCode, req.cid);
    if (holders.some(id => !ids.includes(String(id)))) return stop('That combined invoice is on a job this card did not read.');
    return { ok: true, current: { reads, held } };
  }
  for (const id of ids) {
    const r = reads.get(id);
    if (r.exists && isObj(r.value) && r.value.archived === true) return { stale: true, why: `${COMBO_ARCHIVED} Nothing was changed.` };
  }
  if (comboPrint(ids, reads, req.cid) !== item.base_print) return { stale: true, why: 'A job of that combined invoice changed since this card was made. Nothing was changed.' };
  const holders = await comboHolders(ctx.sql, ctx.authz.companyCode, req.cid);
  if (holders.some(id => !ids.includes(String(id)))) return { stale: true, why: 'That combined invoice is on a job this card did not read. Nothing was changed.' };
  return { ok: true, current: { reads, held: [] } };
}

const okAnswer = a => Boolean(a && a.status === 200 && a.body && a.body.ok);

/**
 * The plan on the jobs as the preflight read them, each touched job written
 * on that version (the jobs carrying the invoice first, as the page writes
 * them). The attempt's stamp is kept with the card before the first write.
 * The first write that fails (refused, a Conflict, no answer, or one that
 * threw) puts back what this attempt wrote, each only while it is exactly as
 * the attempt left it, on the version it has then (D17: never retried). Where
 * a job still carries it, the card says which, and Confirm again finishes it
 * (the page's planner, the attempts as its own Saves: st.wrote).
 */
async function comboRun(ctx, row, item, current, del) {
  const req = item.request || {};
  const name = txt(item.before && item.before.name) || 'That combined invoice';
  if (current.stop) return { outcome: 'refused', answer: { status: 409, body: { error: current.stop } }, message: current.stop };
  const reads = current.reads;
  const heldBefore = Array.isArray(current.held) ? current.held : [];
  const ids = (req.ids || []).map(String);
  const copies = activeCopies(reads);
  const was = new Map([...copies].map(([id, v]) => [id, clone(v)]));
  const seen = { read: new Set(ids), deleted: new Set(ids.filter(id => !copies.has(id))) };
  const prior = triesOf(item);
  const st = clone(req.st) || {};
  if (prior.length) st.wrote = prior.map(t => ({ rev: t.rev, at: t.at }));
  const deps = planDeps(copies, { now: new Date().toISOString() });
  const plan = del ? IC.planDelete(st, copies, seen, deps) : IC.planSave(st, clone(req.parts), clone(req.fields), copies, seen, deps);
  if (plan.stop) {
    const why = STOPS[plan.stop] || 'It changed since this card was made.';
    if (heldBefore.length) {
      const msg = `${why} ${heldWords(item, reads, heldBefore, del)} Nothing more was changed. ${del ? DIALOG_DEL : DIALOG_SAVE}`;
      return { outcome: 'refused', answer: { status: 409, body: { error: msg } }, message: msg };
    }
    return { outcome: 'stale', why: `${why} Nothing was changed.` };
  }
  const touched = dedupe(plan.touched || []).filter(id => copies.has(id));
  const carry = del ? touched : touched.filter(id => (plan.carry || []).some(c => String(c) === id));
  const order = carry.concat(touched.filter(id => !carry.includes(id)));
  const sends = order.map(id => [id, IC._invComboSend(IC._invComboFields(was.get(id)), IC._invComboFields(copies.get(id)))])
    .filter(([, send]) => Object.keys(send).length);
  // The stamp this attempt puts on the jobs, kept with the card first.
  let stamp = null;
  if (del) {
    for (const id of touched) { const g = isObj(copies.get(id).invoiceCombosGone) ? copies.get(id).invoiceCombosGone[req.cid] : null; if (isObj(g)) { stamp = { rev: g.rev, at: g.at }; break; } }
  } else if (Array.isArray(st.wrote) && st.wrote.length) stamp = { rev: st.wrote[st.wrote.length - 1].rev, at: st.wrote[st.wrote.length - 1].at };
  const kept = Object.assign({}, isObj(item.after) ? item.after : {});
  delete kept.tries; delete kept.left;
  const attempt = Object.assign({}, kept, { tries: prior.concat(stamp ? [stamp] : []), left: leftOf(item) });
  if (sends.length) await store.setItem(ctx.sql, row.id, item.seq, { status: item.status || 'proposed', after: attempt });
  const written = [];
  let fail = null;
  for (const [id, send] of sends) {
    const key = W.jobKeyOf(TURF, id);
    const call = Object.assign(callOf(key, send), { body: { fields: send, baseVersion: reads.get(id).version } });
    let a = null, threw = false;
    try { a = await C.runCall(ctx, call); } catch (err) { threw = true; console.error('[mathis-actions] combined invoice write threw:', err && err.message); }
    if (!threw && okAnswer(a)) { written.push({ id, key, send }); continue; }
    fail = { id, key, send, answer: a, threw };
    break;
  }
  if (!fail) {
    const after = del ? { cid: req.cid, touched } : Object.assign(kept, { touched, written: written.map(w => w.id) });
    const readsNow = await readJobs(ctx.sql, ctx.authz.companyCode, ids);
    return { outcome: 'landed', answer: { status: 200, body: { ok: true } }, after, afterPrint: comboPrint(ids, readsNow, req.cid),
      message: del ? `${name} is deleted from its jobs.` : `${name} is saved on its jobs.` };
  }
  // Put back what this attempt wrote, last first, and the job whose write
  // got no answer (it may have landed): each only while it is exactly as
  // this attempt left it (undoAction), on the version it has now.
  const unsure = fail.threw || !fail.answer || !fail.answer.status || fail.answer.status >= 500;
  const left = Object.assign({}, attempt.left);
  for (const w of written.slice().reverse().concat(unsure ? [fail] : [])) {
    let r = null;
    try { r = await W.readKey(ctx.sql, ctx.authz.companyCode, w.key); } catch { r = null; }
    if (!r) { left[w.id] = w.send; continue; }
    if (!r.exists || !isObj(r.value)) continue;
    const now = IC._invComboFields(r.value);
    if (!Object.keys(w.send).every(k => same(now[k], w.send[k]))) continue;
    const back = restoreOf(IC._invComboFields(was.get(w.id)), w.send, Object.keys(w.send));
    const call = Object.assign(callOf(w.key, back.fields), { body: { fields: back.fields, baseVersion: r.version } });
    let a = null;
    try { a = await C.runCall(ctx, call, { mathis: back.mathis }); } catch { a = null; }
    if (okAnswer(a)) delete left[w.id]; else left[w.id] = w.send;
  }
  const after = Object.assign({}, attempt, { left });
  if (Object.keys(left).length || Object.keys(attempt.left).length) await store.setItem(ctx.sql, row.id, item.seq, { status: item.status || 'proposed', after });
  let readsNow = null;
  try { readsNow = await readJobs(ctx.sql, ctx.authz.companyCode, ids); } catch { readsNow = null; }
  // Unread, every job this attempt reached is taken to carry it.
  const held = readsNow ? heldBy(Object.assign({}, item, { after }), readsNow, req.cid, del) : dedupe(written.map(w => w.id).concat(unsure ? [fail.id] : []));
  const shown = readsNow || reads;
  const jobName = labelOf(was.get(fail.id), fail.id);
  const c = fail.threw ? null : W.conflictOf(fail.answer);
  const conflict = c === 'Conflict' || c === 'Deleted' || c === 'Archived' || Boolean(fail.answer && fail.answer.status === 404);
  const f = unsure ? { outcome: 'error' } : C.failure(fail.answer);
  const answer = fail.answer || { status: 500, body: { error: 'The change did not finish.' } };
  if (!held.length) {
    const tail = written.length ? ' The jobs already written were put back.' : '';
    if (conflict) return { outcome: 'stale', answer, why: `${jobName} changed since this card was made.${tail} Nothing was changed.` };
    if (f.outcome === 'refused') return Object.assign({}, f, { message: `${f.message}${tail} Nothing was changed.` });
    return { outcome: 'error', answer, message: `The change did not finish on ${jobName}.${tail} Nothing was changed. Confirm again, or cancel.` };
  }
  const what = conflict ? `${jobName} changed since this card was made, so it was not ${del ? 'deleted' : 'saved'} there.`
    : f.outcome === 'refused' ? `${jobName}: ${f.message}` : `The change did not finish on ${jobName}.`;
  return { outcome: 'error', answer, message: `${what} ${heldWords(item, shown, held, del)} ${AGAIN}` };
}

/** A cancel of a card an attempt reached some jobs of: which, and where to put it right. */
async function comboCancelMessage(sql, row, item, del) {
  const req = item.request || {};
  const reads = await readJobs(sql, row.company_code, (req.ids || []).map(String));
  const held = heldBy(item, reads, req.cid, del);
  return held.length ? `Cancelled. ${heldWords(item, reads, held, del)} ${del ? DIALOG_DEL : DIALOG_SAVE}` : null;
}

/** Did an interrupted attempt land? The invoice's copy on its jobs as the plan writes it (or, a delete, off every job and marked). */
async function comboLanded(sql, row, item, del) {
  const req = item.request || {};
  const ids = (req.ids || []).map(String);
  const reads = await readJobs(sql, row.company_code, ids);
  const copies = activeCopies(reads);
  const find = id => copies.get(String(id)) || null;
  const state = IC._invComboState(req.cid, [...copies.values()], find);
  const name = txt(item.before && item.before.name) || 'That combined invoice';
  if (del) {
    // Off every job: a delete that reached some jobs only leaves shares on the rest.
    const gone = IC._invComboGone(req.cid, [...copies.values()]);
    const ok = !IC._invComboPieces(req.cid, [...copies.values()]).length && gone && Number(gone.rev) > Number(req.st && req.st.base && req.st.base.rev);
    return ok ? { landed: true, after: { cid: req.cid }, afterPrint: comboPrint(ids, reads, req.cid), message: `${name} is deleted from its jobs.` } : { landed: false };
  }
  const rev = req.st && req.st.mode === 'edit' ? null : 1;
  const ok = state && !state.deleted && !state.problems.length && (rev === null ? Number(state.combo.rev) > Number(req.st.base && req.st.base.rev) : true)
    && same((state.combo.jobs || []).map(j => [String(j.id), txt(j.amount)]), (req.parts || []).map(p => [String(p.id), txt(p.amount)]))
    && txt(state.combo.total) === txt(req.fields && req.fields.total);
  const after = Object.assign({}, isObj(item.after) ? item.after : {});
  delete after.tries; delete after.left;
  return ok ? { landed: true, after, afterPrint: comboPrint(ids, reads, req.cid), message: `${name} is saved on its jobs.` } : { landed: false };
}

async function comboUndoCheck(ctx, row, item) {
  const req = item.request || {};
  const ids = (req.ids || []).map(String);
  const reads = await readJobs(ctx.sql, ctx.authz.companyCode, ids);
  if (comboPrint(ids, reads, req.cid) !== item.after_print) return { reason: 'A job of that combined invoice changed since, so Undo is no longer offered.' };
  return { ok: true, current: reads };
}

function comboBuildUndo(b, row, item) {
  const bf = item.before || {};
  const req = item.request || {};
  // A new one's Undo is its delete (typed, red); a change's, the copy before it set again (a new revision).
  if (bf.mode !== 'edit') return comboDeleteCard(b, req.cid, req.id);
  const prior = bf.prior || {};
  const combo = prior.combo || {};
  return buildCombo(b, {}, { cid: req.cid, parts: (combo.jobs || []).map(j => ({ id: String(j.id), amount: txt(j.amount) })),
    fields: { total: txt(combo.total), by: combo.by === 'hand' ? 'hand' : 'contract', date: txt(prior.line && prior.line.date), number: txt(prior.line && prior.line.number), note: txt(prior.line && prior.line.note) } });
}

// ── Contract by year (Turf) ─────────────────────────────────────────────────

/** The split kept on the job, as the page reads it (_cyrOf), or null. */
function cyrOf(p) {
  const s = p && p['contract-years'];
  return s && typeof s === 'object' && !Array.isArray(s) && Array.isArray(s.years) && /^\d{4}$/.test(String(s.rest == null ? '' : s.rest).trim()) ? s : null;
}
const yearOfRow = y => String(isObj(y) && y.year != null ? y.year : '').trim();
/** A split without its bids (a level 3's bid budget change alone does not stale a card). */
const noBids = s => (isObj(s) ? Object.assign({}, s, { years: Array.isArray(s.years) ? s.years.map(y => (isObj(y) ? Object.assign({}, y, { bid: undefined }) : y)) : s.years }) : s === undefined ? null : s);
function splitPrint(id, read) {
  const st = W.stateOf(read);
  const v = read && read.exists && isObj(read.value) ? read.value : {};
  return C.printOf({ id: String(id), deleted: st.deleted, archived: st.archived, cy: has(v, 'contract-years') ? noBids(v['contract-years']) : null,
    contract: [v['revised-amount'] == null ? null : txt(v['revised-amount']), v['contract-amount'] == null ? null : txt(v['contract-amount']), v['contract-value'] == null ? null : txt(v['contract-value'])] });
}
const stripBids = s => Object.assign({}, s, { years: s.years.map(y => { if (!isObj(y)) return y; const o = Object.assign({}, y); delete o.bid; return o; }) });
const pct = (part, whole) => (whole ? `${(Math.round(part / whole * 1000) / 10).toFixed(1)}%` : '');
const yearsTyped = (b, ys) => ys.every(y => R.anchoredNumber(Number(y), b.typed));

/**
 * The split the user asked for, from the stored one: { next } (null: the key
 * taken off), with the words a drop says. Each year's bid is the server's.
 */
function splitNext(b, v, input) {
  const action = txt(input.action);
  const stored = has(v, 'contract-years') ? v['contract-years'] : undefined;
  const s = cyrOf(v);
  const contract = MK.contractOf(v);
  const bid = MK.bidBudgetOf(v.bidItems);
  const readable = Boolean(s) && Boolean(MK.splitParts(s, contract, bid));
  if (action === 'clear') {
    if (stored === undefined) return { error: 'This job\'s contract is not split by year.' };
    return { next: null, cleared: true };
  }
  if (!contract) return { error: 'This job has no contract figure to split (its revised amount, contract amount or contract value).' };
  if (action === 'start') {
    if (stored !== undefined) return { error: 'This job\'s contract is split by year already: change a year, add or drop one, or put it all in one year.' };
    const given = (Array.isArray(input.years) ? input.years : []).filter(isObj);
    const ys = given.map(y => txt(y.year).trim());
    if (ys.some(y => !/^\d{4}$/.test(y))) return { error: 'Each year is four digits, as 2025.' };
    const restSaid = txt(input.rest).trim();
    const all = [...new Set(ys.concat(restSaid ? [restSaid] : []))];
    if (all.length < 2) return { error: 'A split names two years or more: the years the user named.' };
    if (!yearsTyped(b, all)) return { error: 'The years must be the ones the user named.' };
    const rest = restSaid || ys[ys.length - 1];
    if (!/^\d{4}$/.test(rest)) return { error: 'The year that takes the rest is four digits, as 2026.' };
    const years = [];
    for (const y of all.filter(x => x !== rest).sort()) {
      const g = given.find(x => txt(x.year).trim() === y) || {};
      const a = g.amount === undefined || g.amount === null ? '' : txt(typeof g.amount === 'number' ? String(g.amount) : g.amount).replace(/[$,\s]/g, '');
      if (a && (!Number.isFinite(Number(a)) || !R.anchoredNumber(Math.abs(Number(a)), b.typed))) return { error: `${y}'s part must be the user's own figure: ${a} is not in what they typed.` };
      years.push({ year: y, amount: a });
    }
    return { next: { rest, years } };
  }
  if (!readable) return { error: 'This job\'s contract by year cannot be read as a split: only putting it all in one year again is offered.' };
  const rest = String(s.rest).trim();
  const listed = s.years.map(yearOfRow);
  const next = { rest, years: s.years.map(y => (isObj(y) ? Object.assign({}, y) : y)) };
  const y = txt(input.year).trim();
  if (action === 'set') {
    if (!listed.includes(y)) return { error: y === rest ? `${rest} takes the rest of the contract: set another year's part.` : `${y || 'That year'} is not in the split.` };
    const a = input.amount === undefined || input.amount === null ? '' : txt(typeof input.amount === 'number' ? String(input.amount) : input.amount).replace(/[$,\s]/g, '');
    if (a && (!Number.isFinite(Number(a)) || !R.anchoredNumber(Math.abs(Number(a)), b.typed))) return { error: `The part must be the user's own figure: ${a} is not in what they typed.` };
    const row = next.years.find(x => yearOfRow(x) === y);
    if (txt(row.amount) === a) return { error: `${y}'s part already reads so. Nothing was prepared.` };
    row.amount = a;
    delete row.bid;
    return { next };
  }
  const nums = [...listed.map(Number), Number(rest)].filter(Number.isFinite);
  if (action === 'add_later') {
    const parts = MK.splitParts(s, contract, bid);
    const pt = parts.parts[rest] || { contract: 0 };
    next.years.push({ year: rest, amount: String(pt.contract) });
    next.rest = String(Math.max(...nums) + 1);
    return { next };
  }
  if (action === 'add_earlier') {
    next.years.unshift({ year: String(Math.min(...nums) - 1), amount: '' });
    return { next };
  }
  if (action === 'add_year') {
    if (!/^\d{4}$/.test(y) || y === rest || listed.includes(y)) return { error: `${y || 'That year'} is in the split already, or is not a year.` };
    if (!yearsTyped(b, [y])) return { error: `The year must be the one the user named: ${y} is not in what they typed.` };
    next.years.push({ year: y, amount: '' });
    next.years.sort((a2, b2) => yearOfRow(a2).localeCompare(yearOfRow(b2)));
    return { next };
  }
  if (action === 'drop') {
    if (!listed.includes(y)) return { error: y === rest ? `${rest} takes the rest of the contract: it is not dropped (put it all in one year, or add a later year first).` : `${y || 'That year'} is not in the split.` };
    const kept = s.years.find(x => yearOfRow(x) === y);
    const a = parseFloat(kept.amount);
    next.years = next.years.filter(x => yearOfRow(x) !== y);
    const moves = Number.isFinite(a) && Math.abs(a) >= 0.005 ? `Its part, ${R.money(a)}, goes to ${rest}, which takes the rest.` : `${rest} takes the rest.`;
    if (!next.years.length) return { next: null, ended: `It was the only year besides ${rest}: the split ends, and all of the contract counts in the year Home counts the job in.` };
    return { next, moves };
  }
  return { error: 'Say what to do with the split: start it, set a year\'s part, add a year, drop one, or put it all in one year.' };
}

/** The year rows of a split (its parts, its rest year): { year: { contract, bid } }, or null. */
const partsOf = (s, v) => (s ? MK.splitParts(s, MK.contractOf(v), MK.bidBudgetOf(v.bidItems)) : null);

/**
 * job.contractYears. `preset` (an Undo): { division, id, label, restore }
 * the split put back exactly as stored before (its year bids too).
 */
async function buildSplit(b, input, preset) {
  const kind = 'job.contractYears';
  const P = C.preview();
  let job, read;
  if (preset) {
    const pol = splitPolicy(b.authz, TURF);
    if (!pol.ok) return { refused: pol.reason, kind, division: TURF };
    read = await W.readJob(b.sql, b.co, TURF, preset.id);
    if (!read.job) return { error: 'That job is no longer on the job list.' };
    if (read.job.archived === true) return { refused: `${preset.label || 'The job'} is archived. Restore it first.`, kind, division: TURF };
    job = { id: String(preset.id), label: labelOf(read.job, preset.id, preset.label) };
  } else {
    const jobText = txt(input.job).replace(/\s+/g, ' ').trim();
    const said = txt(input.division).trim();
    const named = said ? divisionNamed(said) : null;
    const typedDivs = divisionsTyped(b, [jobText]);
    const other = (named && named !== TURF) ? named : typedDivs.find(x => x !== TURF);
    if (other) return { refused: splitPolicy(b.authz, other).reason, kind, division: other };
    const pol = splitPolicy(b.authz, TURF);
    if (!pol.ok) return { refused: pol.reason, kind, division: TURF };
    const r = await resolveJob(b, TURF, jobText, kind);
    if (r.out) return r.out;
    ({ job, read } = r);
  }
  const v = read.job;
  let next, notes = [], restore = null;
  if (preset) {
    restore = clone(preset.restore);
    next = has(restore.fields, 'contract-years') ? restore.fields['contract-years'] : null;
  } else {
    const n = splitNext(b, v, input || {});
    if (n.error) return { error: n.error };
    next = n.next;
    if (n.moves) notes.push(n.moves);
    if (n.ended) notes.push(n.ended);
    if (n.cleared) notes.push('All of the contract counts in the year Home counts the job in again.');
  }
  // The split as it will be stored: the server's year bids (keepYears), shown as it will work them out.
  const stored = has(v, 'contract-years') ? v['contract-years'] : undefined;
  const merged = Object.assign({}, v);
  if (next === null) delete merged['contract-years']; else merged['contract-years'] = next;
  if (next !== null && !restore) merged['contract-years'] = stripBids(next);
  const kept = next === null ? null : (restore ? next : MK.keepYears(merged, v, v.bidItems)['contract-years']);
  // Sent without a bid (the server's, keepYears); an Undo's split as it was stored.
  const fields = next === null ? {} : { 'contract-years': restore ? clone(next) : stripBids(next) };
  const remove = next === null && !restore ? ['contract-years'] : undefined;
  const mathis = restore ? restore.mathis : (next === null ? { remove } : { keepYears: true });
  const why = restore ? tiers.changeRefusal(b.authz, TURF, fields, undefined, restore.mathis.undoAction)
    : next === null ? tiers.changeRefusal(b.authz, TURF, fields, remove, undefined) : tiers.fieldsRefusal(b.authz, TURF, fields);
  if (why) return { refused: why, kind, division: TURF };
  const card = P.baseCard(b, { kind, division: TURF, title: `${preset ? 'Put back' : 'Change'} a job's contract by year \u00b7 ${job.label}`, record: job.label, summary: `${job.label} \u00b7 ${label(TURF)}` });
  const contract = MK.contractOf(v);
  const pb = partsOf(cyrOf(v), v), pa = kept ? partsOf(cyrOf(Object.assign({}, v, { 'contract-years': kept })), v) : null;
  const rows = [P.row('job', 'Job', job.label), P.row('division', 'Division', label(TURF))];
  const years = [...new Set([].concat(pb ? Object.keys(pb.parts) : [], pa ? Object.keys(pa.parts) : []))].sort();
  const partText = p => (p ? `${R.money(p.contract)} \u00b7 ${pct(p.contract, contract)}` : 'Not in the split');
  for (const y of years) {
    const a = pa && pa.parts[y], bf = pb && pb.parts[y];
    rows.push(P.row('part', y, partText(a), { before: partText(bf) }));
  }
  const restText = p => (p ? `${p.rest} takes the rest` : 'No split (all in one year)');
  rows.push(P.row('rest', 'Takes the rest', restText(pa), { before: restText(pb) }));
  // Level 3 and admin: each year's bid budget, as the server works it out.
  for (const y of years) {
    const a = pa && pa.parts[y], bf = pb && pb.parts[y];
    rows.push(P.row('bid', `${y} bid budget`, a ? R.money(a.bid) : 'None', { before: bf ? R.money(bf.bid) : 'None' }));
  }
  if (stored !== undefined && !cyrOf(v)) rows.push(P.row('rest', 'Takes the rest', 'The stored split cannot be read'));
  card.blocks.push({ heading: job.label, rows });
  P.section(card, 'afterwards', 'Afterwards', notes.concat(['Home counts the parts in their years once the job is in progress.',
    'Every open job page shows it within a minute; Undo for 24 hours while no one changes the split or the contract.']));
  const key = W.jobKeyOf(TURF, job.id);
  return {
    kind, verb: 'edit', division: TURF, record: job.label, card,
    items: [{ kind, division: TURF, recordId: `${key}#cy`, basePrint: splitPrint(job.id, read),
      before: { id: job.id, name: job.label, cy: stored === undefined ? null : clone(stored), had: stored !== undefined },
      after: { cy: kept === null ? null : clone(kept) },
      request: { key, id: job.id, fields: clone(fields), mathis: clone(mathis), call: callOf(key, fields) } }],
  };
}

const splitDone = item => `${nameOf(item)}'s contract by year is changed.`;
const splitRun = {
  async preflight(ctx, row, item) {
    const { key, id } = keyParts(item);
    const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
    const st = W.stateOf(read);
    if (st.deleted) return { gone: true };
    if (st.archived) return { stale: true, why: `${nameOf(item)} is archived now. Restore it first. Nothing was changed.` };
    if (splitPrint(id, read) !== item.base_print) return { stale: true, why: `${nameOf(item)}'s contract or its split changed since this card was made. Nothing was changed.` };
    return { ok: true, current: { value: read.value, version: read.version } };
  },
  async run(ctx, row, item, current) {
    const { key, id } = keyParts(item);
    const req = item.request || {};
    const w = await patchWith(ctx, key, current, () => clone(req.fields), clone(req.mathis));
    if (w.outcome === 'stale') return { outcome: 'stale', why: `${nameOf(item)} changed while this card was being confirmed. Nothing more was changed.` };
    if (w.answer && w.answer.status === 200 && w.answer.body && w.answer.body.ok) {
      const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
      const v = isObj(read.value) ? read.value : {};
      return outcomeOf(w.answer, nameOf(item), { cy: has(v, 'contract-years') ? clone(v['contract-years']) : null }, splitPrint(id, read), splitDone(item));
    }
    return outcomeOf(w.answer, nameOf(item));
  },
  async landed(sql, row, item) {
    const { key, id } = keyParts(item);
    const read = await W.readKey(sql, row.company_code, key);
    const v = isObj(read.value) ? read.value : null;
    if (!v || v.archived === true) return { landed: false };
    const want = item.after && item.after.cy;
    const now = has(v, 'contract-years') ? v['contract-years'] : null;
    if (!same(noBids(now), noBids(want))) return { landed: false };
    return { landed: true, after: { cy: clone(now) }, afterPrint: splitPrint(id, read), message: splitDone(item) };
  },
  goneMessage: (row, item) => `${nameOf(item)} is no longer on the job list. Nothing was changed.`,
};
async function splitUndoCheck(ctx, row, item) {
  const { key, id } = keyParts(item);
  const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
  const st = W.stateOf(read);
  if (st.deleted || st.archived) return { reason: `${nameOf(item)} is ${st.deleted ? 'no longer on the job list' : 'archived'}, so Undo is no longer offered.` };
  if (splitPrint(id, read) !== item.after_print) return { reason: `${nameOf(item)}'s contract or its split changed since, so Undo is no longer offered.` };
  return { ok: true, current: read };
}
/** The split put back exactly (its year bids as stored before), while the record holds what the card left. */
function splitBuildUndo(b, row, item, check) {
  const bf = item.before || {};
  const now = check && check.current && isObj(check.current.value) ? check.current.value : {};
  const was = bf.had ? { 'contract-years': clone(bf.cy) } : {};
  return buildSplit(b, null, { id: keyParts(item).id, label: nameOf(item), restore: restoreOf(was, now, ['contract-years']) });
}

// ── Tools ───────────────────────────────────────────────────────────────────

const DIVISION_ARG = S(40, 'Only when the user named a division: Turf Management, Paving, Kiewit Pinetree or Kiewit Mansio.');
const JOB_ARG = S(160, 'The job, as the user named it (its name or job number), or a choice\'s text from an earlier question.');
const INVOICE_ARG = S(80, 'The invoice as the user named it: its number, or its place in the job\'s list ("2" for the second) where it has none.');
const AMOUNT = what => ({ type: ['string', 'number'], description: what });
const LINE_PROPS = () => ({
  date: S(10, 'The invoice\'s date, YYYY-MM-DD, as the user gave it; "" clears it.'),
  amount: AMOUNT('The invoice\'s amount, as the user gave it (below 0 for a credit); "" clears it.'),
  number: S(60, 'The invoice\'s number, exactly as the user typed it; "" clears it.'),
  note: S(300, 'The invoice\'s note, exactly as the user typed it; "" clears it.'),
});

const TOOLS = [
  {
    name: 'propose_job_invoice_change', kind: 'job.invoice', family: 'invoice', verb: 'edit', danger: false, ledger: 'only:owner', homes: DIVS.slice(),
    description: 'Prepare a change to an invoice on a job\'s Invoices list (Contract & Financials): its date, number, amount or note, for the user to confirm. Several invoices of one job given the same change are one card: name them in invoices (up to 25). Level 2 and up. Not a share of a combined invoice (propose_combined_invoice), and not a supplier\'s invoice on a purchase order.',
    oneDescription: 'Prepare a change to an invoice on a job\'s Invoices list (Contract & Financials): its date, number, amount or note, for the user to confirm. One invoice per card. Level 2 and up. Not a share of a combined invoice, and not a supplier\'s invoice on a purchase order.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: Object.assign({
      division: DIVISION_ARG, job: JOB_ARG, invoice: INVOICE_ARG,
      invoices: { type: 'array', maxItems: MAX_JOBS, items: INVOICE_ARG, description: 'Several invoices of the job given the same change, each as the user named it. Instead of invoice.' },
    }, LINE_PROPS()), required: ['job'] }),
  },
  {
    name: 'propose_job_invoice', kind: 'job.invoice.add', family: 'invoice', verb: 'create', danger: false, ledger: 'only:owner', homes: DIVS.slice(),
    description: 'Prepare a new invoice at the foot of a job\'s Invoices list (its amount, number, date and note, as the user gave them), for the user to confirm. One invoice per card. Level 2 and up. Not a supplier\'s invoice on a purchase order.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: Object.assign({ division: DIVISION_ARG, job: JOB_ARG }, LINE_PROPS()), required: ['job'] }),
  },
  {
    name: 'propose_job_invoice_delete', kind: 'job.invoice.delete', family: 'invoice', verb: 'delete', danger: true, ledger: 'only:owner', homes: DIVS.slice(),
    description: 'Prepare deleting an invoice from a job\'s Invoices list, for the user to confirm by typing its number. One per card. Level 2 and up. A share of a combined invoice is deleted with the combined invoice (propose_combined_invoice_delete).',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { division: DIVISION_ARG, job: JOB_ARG, invoice: INVOICE_ARG }, required: ['job', 'invoice'] }),
  },
  {
    name: 'propose_combined_invoice', kind: 'job.combo', family: 'invoice', verb: 'edit', danger: false, ledger: 'only:owner', homes: [TURF],
    description: 'Prepare a Turf combined invoice (one invoice shared between 2 to 25 active jobs, each job\'s share an invoice line of its own), or a change to one (name a job carrying it, and its number in invoice), for the user to confirm. Shared by each job\'s contract, or by hand (amounts). Turf level 2 and up.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: DIVISION_ARG,
      jobs: { type: 'array', maxItems: MAX_JOBS, items: JOB_ARG, description: 'The jobs it covers, each as the user named it (2 to 25). For a change, only when the user changed which jobs it covers.' },
      job: S(160, 'Only to change one made already: a job carrying it, as the user named it.'),
      invoice: S(80, 'Only to change one made already: its number, as the user named it.'),
      total: AMOUNT('Its total, as the user gave it (below 0 for a credit).'),
      by: { type: 'string', enum: ['contract', 'hand'], description: 'contract: shared by each job\'s contract; hand: by the amounts the user gave.' },
      amounts: { type: 'array', maxItems: MAX_JOBS, description: 'By hand: each job\'s share, as the user gave it.',
        items: { type: 'object', additionalProperties: false, properties: { job: JOB_ARG, amount: AMOUNT('That job\'s share.') }, required: ['job', 'amount'] } },
      date: S(10, 'Its date, YYYY-MM-DD, as the user gave it.'),
      number: S(60, 'Its invoice number, exactly as the user typed it.'),
      note: S(300, 'Its note, exactly as the user typed it.'),
    } }),
  },
  {
    name: 'propose_combined_invoice_delete', kind: 'job.combo.delete', family: 'invoice', verb: 'delete', danger: true, ledger: 'only:owner', homes: [TURF],
    description: 'Prepare deleting a Turf combined invoice off every job it covers, for the user to confirm by typing its number. No Undo. Turf level 2 and up.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { division: DIVISION_ARG, job: JOB_ARG, invoice: S(80, 'Its number, as the user named it.') }, required: ['job'] }),
  },
  {
    name: 'propose_contract_split', kind: 'job.contractYears', family: 'contract-split', verb: 'edit', danger: false, ledger: 'only:owner', homes: [TURF],
    description: 'Prepare a change to a Turf job\'s contract by year (its split, on the Info tab), for the user to confirm: start a split from the years the user names (each year\'s part as typed, or blank; the year named to take the rest, else the last named), set a year\'s part, add an earlier, a later or a given year, drop a year, or put it all in one year again. Each year\'s bid budget is worked out by the server. Turf level 2 and up. Not "split by cost".',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: DIVISION_ARG, job: JOB_ARG,
      action: { type: 'string', enum: ['start', 'set', 'add_earlier', 'add_later', 'add_year', 'drop', 'clear'], description: 'start a split; set a year\'s part; add an earlier or a later year, or a given year (add_year); drop a year; clear: all in one year again.' },
      years: { type: 'array', maxItems: 12, description: 'start: the years the user named, each with its part as typed (leave amount out where none was given).',
        items: { type: 'object', additionalProperties: false, properties: { year: S(4, 'YYYY'), amount: AMOUNT('Its part of the contract, as the user gave it.') }, required: ['year'] } },
      rest: S(4, 'start: the year the user named to take the rest, when they named one.'),
      year: S(4, 'set, add_year, drop: the year, YYYY.'),
      amount: AMOUNT('set: the year\'s part, as the user gave it; "" clears it.'),
    }, required: ['job', 'action'] }),
  },
];

// ── The registry entries ────────────────────────────────────────────────────

const NONE = { rows: [], sections: [] };
const INV_SEES = { rows: ['job', 'division', 'invoice', 'number', 'date', 'amount', 'note', 'invoiced'], sections: ['afterwards'] };
const COMBO_SEES = { rows: ['invoice', 'date', 'total', 'by', 'note', 'job', 'share', 'contract', 'invoiced'], sections: ['afterwards'] };
const SPLIT_L1 = { rows: ['job', 'division', 'part', 'rest'], sections: ['afterwards'] };
const SPLIT_L3 = { rows: ['job', 'division', 'part', 'rest', 'bid'], sections: ['afterwards'] };
// A sales reader is not sent a job's invoices, shares or split: the hidden card (align R20).
const INV_CARD = C.cardFields({ sales: NONE, level1: INV_SEES, level2: INV_SEES, level3: INV_SEES, admin: INV_SEES, platform: INV_SEES });
const COMBO_CARD = C.cardFields({ sales: NONE, level1: COMBO_SEES, level2: COMBO_SEES, level3: COMBO_SEES, admin: COMBO_SEES, platform: COMBO_SEES });
const SPLIT_CARD = C.cardFields({ sales: NONE, level1: SPLIT_L1, level2: SPLIT_L1, level3: SPLIT_L3, admin: SPLIT_L3, platform: SPLIT_L3 });
const NO_UNDO_L = 'Undo is not available at your level. Someone at level 2 or up can change it on the job card.';

function base(key, o) {
  return Object.assign({
    key, family: o.family, records: 'job', verb: o.verb, danger: Boolean(o.danger), tool: o.tool,
    // The division question (pickDivision's card, its division '') is read at
    // the asker's level where this kind lets them (G2's askedTier), never
    // "not available at your level"; a card with its division reads jobTier.
    policy: o.policy, cardTier: J.askedTier(o.policy, jobTier), cardFields: o.cardFields,
    confirmText: o.danger ? (rec => {
      const r = rec || {};
      if (r.confirmText) return txt(r.confirmText);
      const n = txt(r.number).trim();
      return n ? C.typeable(n) : (key === 'job.combo.delete' ? 'INVOICE' : `INVOICE ${Number(r.pos) || 1}`);
    }) : null,
    noUndoAtLevel: () => o.noUndo || NO_UNDO_L,
    readerSees: (row, authz) => !['none', 'sales'].includes(jobTier(authz, row.division)),
    label: item => nameOf(item),
  }, o.more || {});
}

const invSpec = (key, o) => base(key, Object.assign({ family: 'invoice', policy: invoicePolicy, cardFields: INV_CARD }, o, { more: Object.assign({
  touched: (row, item) => ({ kind: 'job', divisions: [row.division], ids: [keyParts(item).id].filter(Boolean) }),
  undoCheck: invUndoCheck, buildUndo: invBuildUndo,
}, invRun(key), o.more || {}) }));

const KINDS = {
  'job.invoice': invSpec('job.invoice', { verb: 'edit', tool: 'propose_job_invoice_change',
    more: { inverse: () => 'job.invoice',
      multi: { max: MAX_JOBS, noun: 'invoices', one: 'invoice', list: 'invoices', single: 'invoice', identity: ['job', 'division', 'invoice'],
        // A job with no invoice lines yet takes its figure in with the first change: one invoice per card there.
        itemProblem: it => (it && it.before && it.before.legacy ? 'This job keeps one Invoiced to Date figure, not invoice lines yet: its first change is one invoice per card.' : null) } } }),
  'job.invoice.add': invSpec('job.invoice.add', { verb: 'create', tool: 'propose_job_invoice', more: { inverse: () => 'job.invoice.delete' } }),
  'job.invoice.delete': invSpec('job.invoice.delete', { verb: 'delete', danger: true, tool: 'propose_job_invoice_delete', more: { inverse: () => 'job.invoice.add' } }),
  'job.combo': base('job.combo', { family: 'invoice', verb: 'edit', tool: 'propose_combined_invoice', policy: comboPolicy, cardFields: COMBO_CARD,
    noUndo: 'Undo is not available at your level. Someone at Turf level 2 or up can change it in the Combined invoice dialog.',
    more: {
      preflight: (ctx, row, item) => comboPreflight(ctx, row, item, false),
      run: (ctx, row, item, current) => comboRun(ctx, row, item, current, false),
      landed: (sql, row, item) => comboLanded(sql, row, item, false),
      cancelMessage: (sql, row, item) => comboCancelMessage(sql, row, item, false),
      goneMessage: () => 'A job of that combined invoice is no longer on the job list. Nothing was changed.',
      touched: (row, item, after) => ({ kind: 'job', divisions: [TURF], ids: dedupe([].concat((item.request || {}).ids || [], (after && after.touched) || [])) }),
      inverse: item => (item && item.before && item.before.mode === 'edit' ? 'job.combo' : 'job.combo.delete'),
      undoCheck: comboUndoCheck,
      buildUndo: comboBuildUndo,
    } }),
  'job.combo.delete': base('job.combo.delete', { family: 'invoice', verb: 'delete', danger: true, tool: 'propose_combined_invoice_delete', policy: comboPolicy, cardFields: COMBO_CARD,
    more: {
      preflight: (ctx, row, item) => comboPreflight(ctx, row, item, true),
      run: (ctx, row, item, current) => comboRun(ctx, row, item, current, true),
      landed: (sql, row, item) => comboLanded(sql, row, item, true),
      cancelMessage: (sql, row, item) => comboCancelMessage(sql, row, item, true),
      goneMessage: () => 'A job of that combined invoice is no longer on the job list. Nothing was changed.',
      touched: (row, item, after) => ({ kind: 'job', divisions: [TURF], ids: dedupe([].concat((item.request || {}).ids || [], (after && after.touched) || [])) }),
      inverse: () => null,
      noUndoNote: () => 'No Undo: make it again in the Combined invoice dialog on the Projects tab.',
      undoCheck: async () => ({ reason: 'A combined invoice\'s delete has no Undo: make it again in the Combined invoice dialog.' }),
      buildUndo: async () => ({ error: 'A combined invoice\'s delete has no Undo: make it again in the Combined invoice dialog.' }),
    } }),
  'job.contractYears': base('job.contractYears', { family: 'contract-split', verb: 'edit', tool: 'propose_contract_split', policy: splitPolicy, cardFields: SPLIT_CARD,
    noUndo: 'Undo is not available at your level. Someone at Turf level 2 or up can change the split on the Info tab.',
    more: Object.assign({
      touched: (row, item) => ({ kind: 'job', divisions: [TURF], ids: [keyParts(item).id].filter(Boolean) }),
      inverse: () => 'job.contractYears',
      undoCheck: splitUndoCheck,
      buildUndo: splitBuildUndo,
    }, splitRun) }),
};

const BUILDERS = {
  propose_job_invoice_change: (b, input) => buildEdit(b, input || {}),
  propose_job_invoice: (b, input) => buildAdd(b, input || {}),
  propose_job_invoice_delete: (b, input) => buildDelete(b, input || {}),
  propose_combined_invoice: (b, input) => buildCombo(b, input || {}),
  propose_combined_invoice_delete: (b, input) => buildComboDelete(b, input || {}),
  propose_contract_split: (b, input) => buildSplit(b, input || {}),
};

module.exports = { TOOLS, KINDS, BUILDERS, invoicePolicy, comboPolicy, splitPolicy, jobTier,
  _test: { findLine, lineChanges, linesAfter, invPrint, comboPrint, splitPrint, splitNext, restoreOf, typedOf, lineName, cyrOf, noBids, comboHolders } };
