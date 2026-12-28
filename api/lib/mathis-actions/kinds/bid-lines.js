'use strict';
/**
 * A job's bid lines (PR 4 G4): a line's fields, a line added or removed, a
 * line's change orders, and Mark Complete. Every write is the pages' own line
 * save, as the confirming login, on the version Mathis read (./job-write.js
 * baseFor and noteWrite, the chain several lines of one job share):
 *
 *   PUT /api/bid-items?id=<line>&projectId=<job>&projectKey=fct_project_<job>&versions=1
 *       { bidItem: <the stored line, the card's fields set>, baseVersion, ts }
 *   …the same with add: true (and after: <line id>, an Undo of a remove) to add one,
 *   …with the bidLine: 'remove' knob to take one out,
 *   …with the markComplete knob for Mark Complete (api/bid-items.js).
 *
 * Who (the pages' own tiers, Mathis following the documented one):
 *   bid.line, bid.line.add, bid.line.remove, bid.co.add, bid.co.delete
 *       Turf level 2 and up, cost-free below level 3 (never a price, nor the
 *       codes or unit of a line that has one, nor a priced line removed);
 *       Paving, Kiewit Pinetree and Kiewit Mansio level 3 and admin (the
 *       Bid Items view, api/lib/auth.js BID_EDIT_LEVELS)
 *   bid.complete
 *       level 2 and up in every division (the Schedule tab's Mark Complete)
 *   the quick edit (one sub code's quantity or unit cost across jobs)
 *       level 3 and admin; a job without the line is refused, never added
 * Never a sales or level 1 login, never an archived or deleted job. Not from
 * chat: a cost code rename, a line's description, a section's rename or
 * delete, Copy Bid, and the quick edit's add of a missing line (D10, D14).
 *
 * Cards. Job and Division, the line's codes, then one row per change. What a
 * reader sees follows the job page it has: sales Job and Division only (and
 * nothing of a change order card: sales is not sent change orders), level 1
 * and Paving, Kiewit and Mansio level 2 the Schedule tab's columns (the codes,
 * unit, Bid Qty with change orders, start, target, Complete), Turf level 2 the
 * Bid Items view without money, level 3 and admin the unit cost and line
 * total too. The title, record, summary, notes, Afterwards and the done
 * message name the job and the line's codes alone, never a figure or a date
 * (align R20). A remove and a change order's delete are red, each its own
 * card, typed: the sub code, else the cost code, else LINE <its place>; a
 * change order's is "<that> CO <its place on the line>".
 *
 * Deleted stays deleted: the version check (a tab holding the line meets
 * Conflict and re-applies without it), the action row's before (the line
 * itself, with its place) and the change log.
 */

const crypto = require('crypto');
const policy = require('../policy');
const R = require('../resolve');
const mctx = require('../../mathis-context');
const tiers = require('../../job-field-tiers');
const auth = require('../../auth');
const money = require('../../job-money-keep');
const W = require('./job-write');
const C = require('./common');
const J = require('./jobs');

const { txt } = C;
const DIVS = tiers.DIVISIONS;
const MAX = 25;
const S = (max, description) => ({ type: 'string', maxLength: max, description });
const isObj = W.isObj;
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const has = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k);
const LEGACY_PRICE_KEYS = money.PRICE_KEYS.filter(k => k !== 'unit_cost');

// The one call: a line PUT on the version read (the money guard pins this line).
const lineCall = (key, jobId, bidItem, baseVersion, add, after) => ({ handler: 'bid-items', method: 'PUT', query: { id: txt(bidItem && bidItem.id), projectId: jobId, projectKey: key, versions: '1' }, body: Object.assign({ bidItem, baseVersion, ts: Date.now() }, add ? { add: true } : {}, after !== undefined ? { after } : {}) });

// ── Reading a line ──────────────────────────────────────────────────────────

const linesOf = v => (isObj(v) && Array.isArray(v.bidItems) ? v.bidItems : []);
const lineAt = (v, id) => linesOf(v).find(l => isObj(l) && txt(l.id) === txt(id)) || null;
const posOf = (v, id) => linesOf(v).findIndex(l => isObj(l) && txt(l.id) === txt(id));
const numOf = v => {
  if (v === '' || v == null || typeof v === 'boolean' || typeof v === 'object') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
};
// A value as the pages and the server keep it ('10' is 10; '' and none are null).
const canon = v => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'string' && /^-?(?:\d+\.?\d*|\.\d+)$/.test(v.trim())) return Number(v.trim());
  if (Array.isArray(v)) return v.map(canon);
  if (isObj(v)) { const o = {}; for (const k of Object.keys(v).sort()) o[k] = canon(v[k]); return o; }
  return v;
};
const sameVal = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const cosOf = l => (isObj(l) && Array.isArray(l.change_orders) ? l.change_orders.filter(isObj) : []);
const effQty = l => (numOf(l && l.quantity) || 0) + cosOf(l).reduce((s, co) => s + (numOf(co.qty_delta) || 0), 0);
const codesOf = l => ({ cost_code: txt(l && l.cost_code).trim(), sub_code: txt(l && l.sub_code).trim() });
const sameCodes = (a, b) => R.norm(txt(a.cost_code)) === R.norm(txt(b.cost_code)) && R.norm(txt(a.sub_code)) === R.norm(txt(b.sub_code));

/** What a red card asks to be typed for a line: its sub code, else its cost code, else LINE <its place>. */
function identOf(line, pos) {
  const c = codesOf(line);
  return C.typeable(c.sub_code || c.cost_code || `LINE ${Number(pos) + 1}`).replace(/\s+/g, ' ').trim();
}
/** A line named on a card (identity only: its codes, never a figure). */
const lineName = (line, pos) => {
  const c = codesOf(line);
  return [c.cost_code, c.sub_code].filter(Boolean).join(' / ') || `Line ${Number(pos) + 1}`;
};

// ── Showing ─────────────────────────────────────────────────────────────────

const fmtNum = n => (Number.isFinite(n) ? (Math.round(n * 10000) / 10000).toLocaleString('en-US', { maximumFractionDigits: 4 }) : 'Blank');
const qtyShown = (v, unit) => { const n = numOf(v); return n == null ? 'Blank' : `${fmtNum(n)}${txt(unit).trim() ? ` ${txt(unit).trim()}` : ''}`; };
const deltaShown = (v, unit) => { const n = numOf(v) || 0; return `${n >= 0 ? '+' : '-'}${fmtNum(Math.abs(n))}${txt(unit).trim() ? ` ${txt(unit).trim()}` : ''}`; };
const dateShown = s => (/^\d{4}-\d{2}-\d{2}/.test(txt(s)) ? `${txt(s).slice(5, 7)}/${txt(s).slice(8, 10)}/${txt(s).slice(0, 4)}` : 'Blank');
const textShown = s => txt(s).trim() || 'Blank';
const rateValue = v => {
  // tracker.html _bidPlanRateValue: a number of 0 or more, or none (null).
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : undefined;
  const s = String(v).trim().replace(/,/g, '');
  if (!s) return null;
  if (!/^\d*\.?\d*(e[+-]?\d+)?$/i.test(s) || !/\d/.test(s)) return undefined;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};
const rateShown = v => { const n = rateValue(v); return typeof n === 'number' ? fmtNum(n) : 'Blank'; };
const moneyShown = v => { const n = numOf(v); return n == null ? 'Blank' : R.money(n); };
const totalShown = (qty, uc) => { const q = numOf(qty), u = numOf(uc); return q == null || u == null ? 'Blank' : R.money(q * u); };
const completeShown = v => (v === true ? 'Complete' : 'Not complete');

// ── Policy ──────────────────────────────────────────────────────────────────

const label = d => policy.divisionLabel(d);

/** The reader's level that counts here, with a sales setting outside Turf and Paving as none. */
function levelHere(authz, d) {
  const l = tiers.levelOf(authz, d);
  if (l === 'sales' && !['turf', 'paving'].includes(d)) return null;
  return l;
}

function basePolicy(authz, d) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (!DIVS.includes(d)) return { ok: false, tier: 'none', reason: 'Jobs are kept in Turf Management, Paving, Kiewit Pinetree and Kiewit Mansio.' };
  const l = levelHere(authz, d);
  if (!l) return { ok: false, tier: 'none', reason: `You do not have access to ${label(d)}.` };
  if (l === 'sales') return { ok: false, tier: 'sales', reason: 'A sales login does not change bid lines.' };
  return { ok: true, tier: l };
}

/** A line's fields, a line added or removed, a change order: whoever the page opens the Bid Items view for. */
function editPolicy(authz, d) {
  const p = basePolicy(authz, d);
  if (!p.ok) return p;
  if (p.tier === 'platform' || (auth.BID_EDIT_LEVELS[d] || []).includes(p.tier)) return p;
  if (p.tier === 'level1') return { ok: false, tier: p.tier, reason: `Bid lines are view-only at your level in ${label(d)}.` };
  return { ok: false, tier: p.tier, reason: `In ${label(d)}, bid lines are changed by level 3 and admin, on the Bid Items view. Mark Complete is yours to ask for.` };
}

/** Mark Complete: whoever the Schedule tab lets mark a line (level 2 and up). */
function completePolicy(authz, d) {
  const p = basePolicy(authz, d);
  if (!p.ok) return p;
  if (tiers.L2_UP.includes(p.tier)) return p;
  return { ok: false, tier: p.tier, reason: `The Schedule is view-only at your level in ${label(d)}.` };
}

/** May this login set prices (level 3, admin, a platform admin)? */
const pricer = (authz, d) => tiers.L3_UP.includes(levelHere(authz, d));

/** The card's reader tier: a level 2 whose page has no Bid Items view reads as level 1 (the Schedule tab). */
function bidTier(authz, d) {
  if (!authz || !DIVS.includes(d)) return 'none';
  const l = levelHere(authz, d);
  if (!l) return 'none';
  if (l === 'level2' && !mctx.tabVisible(authz, d, 'bid')) return 'level1';
  return l;
}

// ── Picking the job and the line ────────────────────────────────────────────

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

/** The divisions the user's own words name, the words naming the job and line aside. */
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

/** The division: one the user named, else the only one this login may make the change in, else the one holding the job, else asked. */
async function pickDivision(b, input, kind, pol, refs) {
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
  const allowed = (typedDivs.length ? typedDivs : DIVS).filter(d => pol(b.authz, d).ok);
  if (typedDivs.length && !allowed.length) return { out: { refused: pol(b.authz, typedDivs[0]).reason, kind, division: typedDivs[0] } };
  if (!allowed.length) {
    const held = DIVS.find(d => levelHere(b.authz, d));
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

/** The division's archived jobs, read for their names only (one named is refused by name). */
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
  return rows.map(x => ({ id: String(x.id || ''), name: x.name || 'Untitled', jobNumber: x.job_number || '' }));
}

/** The job the user named, read now: { job: { id, label }, read } | { out }. */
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
  return readNamedJob(b, d, String(r.job.id), R.jobLabel(r.job), kind);
}

/** The job's record now, by id: { job, read } | { out }. */
async function readNamedJob(b, d, id, fallback, kind) {
  const read = await W.readJob(b.sql, b.co, d, id);
  const name = read.job ? R.jobLabel({ name: txt(read.job['project-name']) || fallback || 'Untitled', jobNumber: txt(read.job['job-number']) }) : (fallback || 'The job');
  if (!read.job) return { out: { error: `${name} is no longer on the ${label(d)} job list.` } };
  if (read.job.archived === true) return { out: { refused: `${name} is archived. Restore it first.`, kind, division: d } };
  return { job: { id, label: name }, read };
}

/** The line the user named on `job`: { line, pos } | { out }. `strict`: a missing line is refused (the quick edit). */
function resolveLine(b, d, job, read, input, kind, strict) {
  const P = C.preview();
  const lines = linesOf(read.job).filter(isObj);
  const cost = txt(input.cost_code).trim(), sub = txt(input.sub_code).trim();
  const missing = `${job.label} has no ${[cost, sub].filter(Boolean).join(' / ') || 'such'} line: add it first.`;
  if (!lines.length) return { out: strict ? { refused: missing, kind, division: d } : { refused: `${job.label} has no bid lines.`, kind, division: d } };
  const codes = lines.map((l, i) => ({ cost_code: txt(l.cost_code), sub_code: txt(l.sub_code), description: txt(l.description), _i: i }));
  if (strict && (cost || sub)) {
    const hits = codes.filter(c => (!cost || R.norm(c.cost_code) === R.norm(cost) || R.norm(c.description) === R.norm(cost))
      && (!sub || R.norm(c.sub_code) === R.norm(sub)));
    if (!hits.length) return { out: { refused: missing, kind, division: d } };
  }
  const m = P.resolveCodes(b, { name: job.label, codes }, cost, sub);
  if (!m.code) return { out: withKind(m, kind, d) };
  const i = m.code._i;
  return { line: lines[i], pos: linesOf(read.job).indexOf(lines[i]) };
}

/** The job and line together (the start of every one-line card). */
async function jobAndLine(b, input, kind, pol, strict) {
  const jobText = txt(input.job).replace(/\s+/g, ' ').trim();
  const pick = await pickDivision(b, input, kind, pol, [jobText, txt(input.cost_code), txt(input.sub_code)]);
  if (!pick.division) return { out: pick.out };
  const d = pick.division;
  const r = await resolveJob(b, d, jobText, kind);
  if (r.out) return { out: r.out };
  const l = resolveLine(b, d, r.job, r.read, input, kind, strict);
  if (l.out) return { out: l.out };
  return { d, job: r.job, read: r.read, line: l.line, pos: l.pos };
}

/** The same from a preset (an Undo): the job by id, the line by id. */
async function presetJobAndLine(b, preset, kind, pol) {
  const d = preset.division;
  const p = pol(b.authz, d);
  if (!p.ok) return { out: { refused: p.reason, kind, division: d } };
  const r = await readNamedJob(b, d, String(preset.id), preset.label, kind);
  if (r.out) return { out: r.out };
  if (!preset.lineId) return { d, job: r.job, read: r.read, line: null, pos: -1 };
  const pos = posOf(r.read.job, preset.lineId);
  if (pos < 0) return { out: { error: 'That bid line is no longer on the job.' } };
  return { d, job: r.job, read: r.read, line: linesOf(r.read.job)[pos], pos };
}

// D14: what the Bid Items view changes and chat does not.
const NOT_FROM_CHAT = {
  new_cost_code: 'A cost code is renamed on the Bid Items view (it renames the whole section), not from chat.',
  description: 'A bid line\'s description is changed on the Bid Items view, not from chat.',
};

// ── Fingerprints ────────────────────────────────────────────────────────────

const PRINT_KEYS = ['cost_code', 'sub_code', 'unit', 'quantity', 'start_date', 'target_date', 'planned_rate', 'change_orders', 'is_complete'];
const pickLine = l => {
  const out = {};
  for (const k of PRINT_KEYS) out[k] = has(l, k) ? canon(l[k]) : null;
  out.price = money.priceOf(l);
  return out;
};

/** What a kind compares, read from the record (null line: the line is not on it). */
function printNow(kindKey, item, read) {
  const v = read && read.exists && isObj(read.value) ? read.value : null;
  const req = item.request || {};
  const line = v ? lineAt(v, req.lineId) : null;
  if (kindKey === 'bid.line') return C.printOf({ id: req.lineId, line: line ? pickLine(line) : null, priced: money.hasPrice(line) });
  if (kindKey === 'bid.line.add') {
    if (!line) {
      const codes = req.codes || {};
      return C.printOf({ id: req.lineId, held: false, sameCodes: Boolean(v) && linesOf(v).some(l => isObj(l) && sameCodes(codesOf(l), codes)) });
    }
    const pos = posOf(v, req.lineId);
    const prev = pos > 0 && isObj(linesOf(v)[pos - 1]) ? txt(linesOf(v)[pos - 1].id) : null;
    return C.printOf({ id: req.lineId, held: true, line: pickLine(line), prev });
  }
  if (kindKey === 'bid.line.remove') return C.printOf({ id: req.lineId, line: line ? canon(line) : null, priced: money.hasPrice(line) });
  if (kindKey === 'bid.co.add' || kindKey === 'bid.co.delete') return C.printOf({ id: req.lineId, held: Boolean(line), change_orders: line ? canon(cosOf(line)) : null });
  return C.printOf({ id: req.lineId, held: Boolean(line), is_complete: line ? line.is_complete === true : null });
}

// ── bid.line ────────────────────────────────────────────────────────────────

// The fields a line's card sets: tool argument → stored key.
const EDITS = [
  ['new_sub_code', 'sub_code', 'Sub code'],
  ['unit', 'unit', 'Unit'],
  ['quantity', 'quantity', 'Quantity'],
  ['unit_cost', 'unit_cost', 'Unit cost'],
  ['start_date', 'start_date', 'Start'],
  ['target_date', 'target_date', 'Target'],
  ['planned_rate', 'planned_rate', 'Plan / Day'],
];
const QUICK_ARGS = ['quantity', 'unit_cost'];

/** One typed field's stored value: { value } | { error } | { refused }. */
function editValue(b, d, arg, raw, line) {
  if (raw === undefined || raw === null) return { skip: true };
  const s = typeof raw === 'number' ? String(raw) : txt(raw).trim();
  if (arg === 'unit_cost') {
    if (!pricer(b.authz, d)) return { refused: 'Only level 3 or admin can set a bid line\'s price.' };
    if (!s) return { value: '' };
    const n = numOf(s.replace(/^\$/, ''));
    if (n == null || n < 0) return { error: 'The unit cost is a number, 0 or more.' };
    if (!R.anchoredNumber(n, b.typed)) return { error: `The unit cost must be the user's own figure: ${n} is not in what they typed.` };
    return { value: n };
  }
  if (arg === 'quantity') {
    if (!s) return { value: '' };
    const n = numOf(s);
    if (n == null || n < 0) return { error: 'The quantity is a number, 0 or more.' };
    if (!R.anchoredNumber(n, b.typed)) return { error: `The quantity must be the user's own figure: ${n} is not in what they typed.` };
    return { value: n };
  }
  if (arg === 'planned_rate') {
    const r = rateValue(typeof raw === 'number' ? raw : s);
    if (r === undefined) return { error: 'Plan / Day is a number, 0 or more; "" clears it.' };
    if (r !== null && !R.anchoredNumber(r, b.typed)) return { error: `Plan / Day must be the user's own figure: ${r} is not in what they typed.` };
    return { value: r };
  }
  if (arg === 'start_date' || arg === 'target_date') {
    if (!s) return { value: null };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) return { error: 'A line\'s date is YYYY-MM-DD.' };
    if (!R.anchoredDate(s, b.typed, b.today)) return { error: `The date must be the one the user gave: ${s} is not in what they typed.` };
    return { value: s };
  }
  // The codes and unit of a line that has a price are level 3's (api/lib/job-money-keep.js PRICED_LINE_KEYS).
  if ((arg === 'new_sub_code' || arg === 'unit') && money.hasPrice(line) && !pricer(b.authz, d)) {
    return { refused: 'Only level 3 or admin can change a priced line\'s codes or unit.' };
  }
  if (arg === 'unit') {
    if (s.length > 20) return { error: 'A unit is at most 20 characters.' };
    if (s && !b.inTyped(s)) return { error: `Use the user's own words for the unit: "${s.slice(0, 30)}" is not in what they typed.` };
    return { value: s };
  }
  // new_sub_code
  if (!s) return { error: 'A sub code is not cleared from chat. Name the new sub code.' };
  if (s.length > 60) return { error: 'A sub code is at most 60 characters.' };
  if (!b.codeInTyped(s) && !b.inTyped(s)) return { error: `Use the user's own words for the sub code: "${s.slice(0, 30)}" is not in what they typed.` };
  return { value: s };
}

const LINE_AFTER = 'Every open job page shows it within a minute; Undo for 24 hours while no one changes this line.';
const RENAME_AFTER = 'Its Procurement rows and purchase orders on the old codes take the new ones, as a rename on the Bid Items view does.';

/**
 * One line's card. `input` names the job and line and carries the new
 * values; `preset` (an Undo): { division, id, label, lineId, fields, basis }.
 * `quick`: the quick edit (a job without the line is refused).
 */
async function buildLineOne(b, input, preset, quick) {
  const kind = 'bid.line';
  const P = C.preview();
  const pick = preset ? await presetJobAndLine(b, preset, kind, editPolicy) : await jobAndLine(b, input, kind, editPolicy, quick);
  if (pick.out) return pick.out;
  const { d, job, line, pos } = pick;
  const fields = {};
  if (preset) {
    for (const [k, x] of Object.entries(preset.fields || {})) {
      if (k === 'unit_cost' && !pricer(b.authz, d)) return { refused: 'Only level 3 or admin can set a bid line\'s price.', kind, division: d };
      if (['sub_code', 'unit'].includes(k) && money.hasPrice(line) && !pricer(b.authz, d)) {
        return { refused: 'Only level 3 or admin can change a priced line\'s codes or unit.', kind, division: d };
      }
      fields[k] = clone(x);
    }
  } else {
    for (const [arg, why] of Object.entries(NOT_FROM_CHAT)) {
      if (input[arg] !== undefined && input[arg] !== null && txt(input[arg]).trim()) return { refused: why, kind, division: d };
    }
    for (const [arg, key] of EDITS) {
      if (quick && !QUICK_ARGS.includes(arg) && input[arg] !== undefined && input[arg] !== null) {
        return { refused: 'A quick edit across jobs sets the quantity or the unit cost only. Change the rest one job at a time.', kind, division: d };
      }
      const r = editValue(b, d, arg, input[arg], line);
      if (r.skip) continue;
      if (r.error) return { error: r.error };
      if (r.refused) return { refused: r.refused, kind, division: d };
      fields[key] = r.value;
    }
    if (has(fields, 'sub_code')) {
      const other = linesOf(pick.read.job).some(l => isObj(l) && l !== line && sameCodes(codesOf(l), { cost_code: line.cost_code, sub_code: fields.sub_code }));
      if (other) return { refused: `${job.label} already has a ${lineName({ cost_code: line.cost_code, sub_code: fields.sub_code })} line.`, kind, division: d };
    }
  }
  const keys = Object.keys(fields).filter(k => !sameVal(has(line, k) ? (k === 'unit_cost' ? money.priceOf(line) : line[k]) : null, fields[k]));
  if (!keys.length && !(preset && preset.basis !== undefined)) {
    return { error: Object.keys(fields).length ? `That line on ${job.label} already reads so. Nothing was prepared.` : 'Name what to change on the line, with its new value.' };
  }
  const name = lineName(line, pos);
  const card = P.baseCard(b, { kind, division: d, title: `Change a bid line \u00b7 ${job.label}`, record: `${job.label} \u00b7 ${name}`, summary: `${job.label} \u00b7 ${label(d)}` });
  const nextLine = Object.assign({}, line, fields);
  const rows = [P.row('job', 'Job', job.label), P.row('division', 'Division', label(d)), P.row('cost_code', 'Cost code', textShown(line.cost_code))];
  const subNow = textShown(line.sub_code);
  rows.push(keys.includes('sub_code') ? P.row('sub_code', 'Sub code', textShown(fields.sub_code), { before: subNow }) : P.row('sub_code', 'Sub code', subNow));
  const unitAfter = nextLine.unit, unitBefore = line.unit;
  if (keys.includes('unit')) rows.push(P.row('unit', 'Unit', textShown(fields.unit), { before: textShown(line.unit) }));
  if (keys.includes('quantity')) {
    rows.push(P.row('quantity', 'Quantity', qtyShown(fields.quantity, unitAfter), { before: qtyShown(line.quantity, unitBefore) }));
    rows.push(P.row('eff_qty', 'Bid Qty with change orders', qtyShown(effQty(nextLine), unitAfter), { before: qtyShown(effQty(line), unitBefore) }));
  }
  if (keys.includes('unit_cost')) rows.push(P.row('unit_cost', 'Unit cost', moneyShown(fields.unit_cost), { before: moneyShown(money.priceOf(line)) }));
  if (keys.includes('quantity') || keys.includes('unit_cost')) {
    const ucAfter = has(fields, 'unit_cost') ? fields.unit_cost : money.priceOf(line);
    rows.push(P.row('line_total', 'Line total', totalShown(nextLine.quantity, ucAfter), { before: totalShown(line.quantity, money.priceOf(line)) }));
  }
  if (keys.includes('start_date')) rows.push(P.row('start', 'Start', dateShown(fields.start_date), { before: dateShown(line.start_date) }));
  if (keys.includes('target_date')) rows.push(P.row('target', 'Target', dateShown(fields.target_date), { before: dateShown(line.target_date) }));
  if (keys.includes('planned_rate')) rows.push(P.row('plan_day', 'Plan / Day', rateShown(fields.planned_rate), { before: rateShown(line.planned_rate) }));
  card.blocks.push({ heading: job.label, rows });
  P.section(card, 'afterwards', 'Afterwards', [keys.includes('sub_code') ? RENAME_AFTER : null, LINE_AFTER]);
  const key = W.jobKeyOf(d, job.id);
  const beforeFields = {};
  for (const k of keys) beforeFields[k] = k === 'unit_cost' ? money.priceOf(line) : (has(line, k) ? clone(line[k]) : null);
  const after = { fields: {} };
  for (const k of keys) after.fields[k] = clone(fields[k]);
  // An Undo at level 3 puts the line's weighing basis back as it was (pctBasis).
  if (preset && preset.basis !== undefined) after.basis = clone(preset.basis);
  const item = { kind, division: d, recordId: `${key}#line:${txt(line.id)}`, basePrint: null,
    before: { id: job.id, name: job.label, lineId: txt(line.id), line: name, fields: beforeFields,
      basis: isObj(line.pctBasis) ? clone(line.pctBasis) : null, renamed: keys.includes('sub_code') },
    after,
    request: { key, id: job.id, lineId: txt(line.id), call: lineCall(key, job.id, { id: txt(line.id) }, null) } };
  item.basePrint = printNow(kind, item, pick.read);
  return { kind, verb: 'edit', division: d, record: card.record, card, items: [item] };
}

/**
 * The card's lines: each of `lines` (its own job, codes and values, the
 * card's where it names none), else the one line the input names. Lines of
 * more than one job are the quick edit (D10): level 3 and admin, the quantity
 * or unit cost only, and a job without the line refused, never given one.
 * { refs, quick } | { error }
 */
function cardLines(input, keys) {
  const list = Array.isArray(input && input.lines) ? input.lines : null;
  const top = Object.assign({}, input || {});
  delete top.lines;
  if (!list || !list.length) return { refs: [top], quick: false };
  const refs = list.map(ref => {
    const own = isObj(ref) ? ref : { sub_code: txt(ref) };
    const out = Object.assign({}, top);
    for (const k of keys) if (own[k] !== undefined && own[k] !== null) out[k] = own[k];
    return out;
  });
  if (refs.some(r => !txt(r.job).trim())) return { error: 'Name the job each line is on.' };
  const jobs = new Set(refs.map(r => R.norm(r.job)));
  return { refs, quick: jobs.size > 1 };
}

const LINE_KEYS = ['job', 'cost_code', 'sub_code'].concat(EDITS.map(e => e[0]), Object.keys(NOT_FROM_CHAT));
const lineWhich = ref => [txt(ref.job).trim(), [ref.cost_code, ref.sub_code].map(x => txt(x).trim()).filter(Boolean).join(' / ')]
  .filter(Boolean).join(' \u00b7 ').slice(0, 80);

/** Several lines of one job, one line across jobs (the quick edit), or one line. */
async function buildLine(b, input) {
  const multi = require('./multi');
  const c = cardLines(input, LINE_KEYS);
  if (c.error) return { error: c.error };
  // D14 first, whatever else the card would say.
  for (const ref of c.refs) {
    for (const [arg, words] of Object.entries(NOT_FROM_CHAT)) {
      if (ref[arg] !== undefined && ref[arg] !== null && txt(ref[arg]).trim()) return { refused: words, kind: 'bid.line', division: null };
    }
  }
  if (c.refs.length === 1 && !c.quick) {
    if (!txt(c.refs[0].job).trim()) return { error: 'Name the job, and the line by its cost code and sub code.' };
    return buildLineOne(b, c.refs[0]);
  }
  if (c.quick) {
    // The quick edit is level 3 and admin (Cost Tracking's), in the jobs' division.
    const first = await pickDivision(b, c.refs[0], 'bid.line', editPolicy, [txt(c.refs[0].job), txt(c.refs[0].cost_code), txt(c.refs[0].sub_code)]);
    if (!first.division) return first.out;
    if (!pricer(b.authz, first.division)) {
      return { refused: 'Changing one line across several jobs is the quick edit, level 3 and admin. Change it one job at a time.', kind: 'bid.line', division: first.division };
    }
  }
  return multi.buildMany(b, c.refs, ref => buildLineOne(b, ref, null, c.quick),
    { noun: 'bid lines', one: 'bid line', which: lineWhich, title: n => (c.quick ? `Change a bid line on ${n} jobs` : `Change ${n} bid lines`) });
}

// ── bid.line.add ────────────────────────────────────────────────────────────

const newLineId = () => Date.now().toString(36) + crypto.randomBytes(5).toString('hex');

/**
 * A line added. `preset` (an Undo of a remove): { division, id, label, line,
 * after } — the line as it was, put back after the line it followed.
 */
async function buildAddOne(b, input, preset) {
  const kind = 'bid.line.add';
  const P = C.preview();
  let d, job, read, line, after;
  if (preset) {
    const pick = await presetJobAndLine(b, Object.assign({}, preset, { lineId: null }), kind, editPolicy);
    if (pick.out) return pick.out;
    ({ d, job, read } = pick);
    line = clone(preset.line);
    after = preset.after === undefined ? null : preset.after;
    if (lineAt(read.job, line.id)) return { error: 'That bid line is on the job again, so there is nothing to put back.' };
    if (money.hasPrice(line) && !pricer(b.authz, d)) return { refused: 'Only level 3 or admin can add a line with a price.', kind, division: d };
  } else {
    const jobText = txt(input.job).replace(/\s+/g, ' ').trim();
    const pk = await pickDivision(b, input, kind, editPolicy, [jobText, txt(input.cost_code), txt(input.sub_code)]);
    if (!pk.division) return pk.out;
    d = pk.division;
    const r = await resolveJob(b, d, jobText, kind);
    if (r.out) return r.out;
    ({ job, read } = r);
    const cost = txt(input.cost_code).trim(), sub = txt(input.sub_code).trim();
    if (!cost) return { error: 'Name the cost code the line goes under.' };
    if (!b.codeInTyped(cost) && !b.inTyped(cost)) return { error: `Use the user's own words for the cost code: "${cost.slice(0, 30)}" is not in what they typed.` };
    if (sub && !b.codeInTyped(sub, [cost]) && !b.inTyped(sub)) return { error: `Use the user's own words for the sub code: "${sub.slice(0, 30)}" is not in what they typed.` };
    for (const [arg, why] of Object.entries(NOT_FROM_CHAT)) {
      if (arg === 'description' && input[arg] !== undefined && input[arg] !== null && txt(input[arg]).trim()) return { refused: why, kind, division: d };
    }
    const held = linesOf(read.job).find(l => isObj(l) && sameCodes(codesOf(l), { cost_code: cost, sub_code: sub }));
    if (held) return { refused: `${job.label} already has a ${lineName({ cost_code: cost, sub_code: sub })} line.`, kind, division: d };
    // Spelled as the job spells the cost code where it has it (a new section otherwise).
    const section = linesOf(read.job).find(l => isObj(l) && R.norm(txt(l.cost_code)) === R.norm(cost));
    line = { id: newLineId(), cost_code: section ? txt(section.cost_code) : cost, sub_code: sub };
    for (const arg of ['unit', 'quantity', 'unit_cost']) {
      if (input[arg] === undefined || input[arg] === null || txt(input[arg]).trim() === '') continue;
      if (arg === 'unit_cost' && !pricer(b.authz, d)) return { refused: 'Only level 3 or admin can add a line with a price.', kind, division: d };
      const v = editValue(b, d, arg, input[arg], null);
      if (v.error) return { error: v.error };
      if (v.refused) return { refused: v.refused, kind, division: d };
      line[arg] = v.value;
    }
    after = undefined;
  }
  const lines = linesOf(read.job);
  // Where it goes: after the line it followed (an Undo), else after the last line with its cost code, else at the end.
  let at = -1;
  if (after === null) at = 0;
  else if (after !== undefined) { const a = posOf(read.job, after); if (a >= 0) at = a + 1; }
  if (at < 0) {
    const last = lines.map((l, i) => (isObj(l) && txt(l.cost_code) === txt(line.cost_code) ? i : -1)).filter(i => i >= 0).pop();
    at = last == null ? lines.length : last + 1;
  }
  const prevLine = at > 0 ? lines[at - 1] : null;
  const name = lineName(line, at);
  const card = P.baseCard(b, { kind, division: d, title: `Add a bid line \u00b7 ${job.label}`, record: `${job.label} \u00b7 ${name}`, summary: `${job.label} \u00b7 ${label(d)}` });
  const rows = [P.row('job', 'Job', job.label), P.row('division', 'Division', label(d)),
    P.row('cost_code', 'Cost code', textShown(line.cost_code)), P.row('sub_code', 'Sub code', textShown(line.sub_code)),
    P.row('unit', 'Unit', textShown(line.unit)), P.row('quantity', 'Quantity', qtyShown(line.quantity, line.unit))];
  if (preset && cosOf(line).length) rows.push(P.row('change_orders', 'Change orders', String(cosOf(line).length)));
  rows.push(P.row('eff_qty', 'Bid Qty with change orders', qtyShown(effQty(line), line.unit)));
  if (preset) {
    rows.push(P.row('start', 'Start', dateShown(line.start_date)), P.row('target', 'Target', dateShown(line.target_date)),
      P.row('plan_day', 'Plan / Day', rateShown(line.planned_rate)), P.row('complete', 'Complete', completeShown(line.is_complete === true)));
  }
  if (money.priceOf(line) != null) {
    rows.push(P.row('unit_cost', 'Unit cost', moneyShown(money.priceOf(line))), P.row('line_total', 'Line total', totalShown(line.quantity, money.priceOf(line))));
  }
  rows.push(P.row('place', 'Goes', prevLine ? `After ${lineName(prevLine, at - 1)}` : 'First on the bid'));
  card.blocks.push({ heading: job.label, rows });
  P.section(card, 'afterwards', 'Afterwards', [
    preset ? 'It is back where it was, as it was, with its change orders' : 'It shows on the Bid Items view and the Schedule tab under its cost code',
    'Every open job page shows it within a minute; Undo (a remove card) for 24 hours while no one changes it.',
  ]);
  const key = W.jobKeyOf(d, job.id);
  const item = { kind, division: d, recordId: `${key}#line:${txt(line.id)}`, basePrint: null,
    before: { id: job.id, name: job.label, lineId: txt(line.id), line: name },
    after: { line: clone(line), after: preset ? (after === undefined ? null : after) : undefined },
    request: { key, id: job.id, lineId: txt(line.id), codes: codesOf(line), call: lineCall(key, job.id, { id: txt(line.id) }, null, true, preset ? after : undefined) } };
  item.basePrint = printNow(kind, item, read);
  return { kind, verb: 'create', division: d, record: card.record, card, items: [item] };
}

// ── bid.line.remove ─────────────────────────────────────────────────────────

const REMOVE_STAYS = 'Its daily entries stay on the job, shown off-bid; its purchase orders keep their codes.';

/** A line taken out (red, typed). `preset` (the Undo of an add): { division, id, label, lineId }. */
async function buildRemoveOne(b, input, preset) {
  const kind = 'bid.line.remove';
  const P = C.preview();
  const pick = preset ? await presetJobAndLine(b, preset, kind, editPolicy) : await jobAndLine(b, input, kind, editPolicy);
  if (pick.out) return pick.out;
  const { d, job, line, pos, read } = pick;
  if (money.hasPrice(line) && !pricer(b.authz, d)) return { refused: 'This line has a price, so only level 3 or admin can remove it.', kind, division: d };
  const name = lineName(line, pos);
  const typed = identOf(line, pos);
  const card = P.baseCard(b, { kind, division: d, title: `Remove a bid line \u00b7 ${job.label}`, record: `${job.label} \u00b7 ${name}`, summary: `${job.label} \u00b7 ${label(d)}` });
  const rows = [P.row('job', 'Job', job.label), P.row('division', 'Division', label(d)),
    P.row('cost_code', 'Cost code', textShown(line.cost_code)), P.row('sub_code', 'Sub code', textShown(line.sub_code)),
    P.row('quantity', 'Quantity', qtyShown(line.quantity, line.unit)), P.row('change_orders', 'Change orders', String(cosOf(line).length)),
    P.row('eff_qty', 'Bid Qty with change orders', qtyShown(effQty(line), line.unit)), P.row('complete', 'Complete', completeShown(line.is_complete === true))];
  if (money.hasPrice(line)) rows.push(P.row('unit_cost', 'Unit cost', moneyShown(money.priceOf(line))), P.row('line_total', 'Line total', totalShown(line.quantity, money.priceOf(line))));
  card.blocks.push({ heading: job.label, rows });
  P.section(card, 'afterwards', 'Afterwards', [REMOVE_STAYS,
    'Undo for 24 hours puts it back where it was, as it was, while no line takes its place.']);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  const key = W.jobKeyOf(d, job.id);
  const lines = linesOf(read.job);
  const prev = pos > 0 && isObj(lines[pos - 1]) ? txt(lines[pos - 1].id) : null;
  const item = { kind, division: d, recordId: `${key}#line:${txt(line.id)}`, basePrint: null,
    // The line itself, with its place: what the Undo puts back (deleted stays deleted otherwise).
    before: { id: job.id, name: job.label, lineId: txt(line.id), line: clone(line), pos, prev, ident: typed },
    after: null,
    request: { key, id: job.id, lineId: txt(line.id), confirmText: typed, call: lineCall(key, job.id, { id: txt(line.id) }, null) } };
  item.basePrint = printNow(kind, item, read);
  return { kind, verb: 'delete', division: d, record: card.record, card, items: [item] };
}

// ── bid.co.add, bid.co.delete ───────────────────────────────────────────────

/**
 * A change order added. `preset` (the Undo of a delete): { division, id,
 * label, lineId, co, pos } — the change order as it was, at its place.
 */
async function buildCoAdd(b, input, preset) {
  const kind = 'bid.co.add';
  const P = C.preview();
  const pick = preset ? await presetJobAndLine(b, preset, kind, editPolicy) : await jobAndLine(b, input, kind, editPolicy);
  if (pick.out) return pick.out;
  const { d, job, line, pos, read } = pick;
  let co, at;
  if (preset) {
    co = clone(preset.co);
    if (cosOf(line).some(x => txt(x.id) === txt(co.id))) return { error: 'That change order is on the line again, so there is nothing to put back.' };
    at = Math.max(0, Math.min(Number(preset.pos) || 0, cosOf(line).length));
  } else {
    const date = txt(input.date).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return { error: 'A change order\'s date is YYYY-MM-DD.' };
    if (!R.anchoredDate(date, b.typed, b.today)) return { error: `The date must be the one the user gave: ${date} is not in what they typed.` };
    const q = numOf(input.qty_delta);
    if (q == null || q === 0) return { error: 'A change order\'s Qty Δ is a number, not 0 (negative takes scope off).' };
    if (!R.anchoredNumber(Math.abs(q), b.typed)) return { error: `The Qty Δ must be the user's own figure: ${q} is not in what they typed.` };
    const note = txt(input.note).replace(/\s+/g, ' ').trim();
    if (note.length > 300) return { error: 'A change order\'s note is at most 300 characters.' };
    if (note && !b.inTyped(note)) return { error: 'Use the user\'s own words for the note.' };
    co = { id: newLineId(), date, qty_delta: q, note };
    at = cosOf(line).length;
  }
  const next = cosOf(line).slice(0, at).concat([co], cosOf(line).slice(at));
  const nextLine = Object.assign({}, line, { change_orders: next });
  const name = lineName(line, pos);
  const card = P.baseCard(b, { kind, division: d, title: `Add a change order \u00b7 ${job.label}`, record: `${job.label} \u00b7 ${name}`, summary: `${job.label} \u00b7 ${label(d)}` });
  card.blocks.push({ heading: job.label, rows: [P.row('job', 'Job', job.label), P.row('division', 'Division', label(d)),
    P.row('cost_code', 'Cost code', textShown(line.cost_code)), P.row('sub_code', 'Sub code', textShown(line.sub_code)),
    P.row('co_date', 'Date', dateShown(co.date)), P.row('co_qty', 'Qty \u0394', deltaShown(co.qty_delta, line.unit)), P.row('co_note', 'Note', textShown(co.note)),
    P.row('eff_qty', 'Bid Qty with change orders', qtyShown(effQty(nextLine), line.unit), { before: qtyShown(effQty(line), line.unit) })] });
  P.section(card, 'afterwards', 'Afterwards', [
    preset ? 'It is back in its place on the line\'s Change Orders list' : 'It is added to the line\'s Change Orders list, after the ones it has',
    'Every open job page shows it within a minute; Undo (a delete card) for 24 hours while no one changes the line\'s change orders.',
  ]);
  const key = W.jobKeyOf(d, job.id);
  const item = { kind, division: d, recordId: `${key}#line:${txt(line.id)}`, basePrint: null,
    before: { id: job.id, name: job.label, lineId: txt(line.id), line: name },
    after: { co: clone(co), pos: at },
    request: { key, id: job.id, lineId: txt(line.id), coId: txt(co.id), call: lineCall(key, job.id, { id: txt(line.id) }, null) } };
  item.basePrint = printNow(kind, item, read);
  return { kind, verb: 'create', division: d, record: card.record, card, items: [item] };
}

/** A change order taken off its line (red, typed "<line> CO <n>"). `preset` (the Undo of an add): { division, id, label, lineId, coId }. */
async function buildCoDelete(b, input, preset) {
  const kind = 'bid.co.delete';
  const P = C.preview();
  const pick = preset ? await presetJobAndLine(b, preset, kind, editPolicy) : await jobAndLine(b, input, kind, editPolicy);
  if (pick.out) return pick.out;
  const { d, job, line, pos, read } = pick;
  const cos = cosOf(line);
  const ident = identOf(line, pos);
  let at = -1;
  if (preset) {
    at = cos.findIndex(x => txt(x.id) === txt(preset.coId));
    if (at < 0) return { error: 'That change order is no longer on the line.' };
  } else {
    if (!cos.length) return { refused: `That line on ${job.label} has no change orders.`, kind, division: d };
    const n = numOf(input.number);
    const date = txt(input.date).trim();
    const q = numOf(input.qty_delta);
    let hits = cos.map((x, i) => i);
    if (n != null) {
      if (!Number.isInteger(n) || n < 1 || n > cos.length) return { error: `The line has ${cos.length} change order${cos.length === 1 ? '' : 's'}: number 1 is the first.` };
      if (!R.anchoredNumber(n, b.typed)) return { error: `The change order's number must be the user's own: ${n} is not in what they typed.` };
      hits = [n - 1];
    }
    if (date) {
      if (!R.anchoredDate(date, b.typed, b.today)) return { error: `The date must be the one the user gave: ${date} is not in what they typed.` };
      hits = hits.filter(i => txt(cos[i].date).slice(0, 10) === date);
    }
    if (q != null) {
      if (!R.anchoredNumber(Math.abs(q), b.typed)) return { error: `The Qty Δ must be the user's own figure: ${q} is not in what they typed.` };
      hits = hits.filter(i => sameVal(cos[i].qty_delta, q));
    }
    if (n == null && !date && q == null) hits = cos.length === 1 ? [0] : [];
    if (hits.length !== 1) {
      return withKind(P.needs('change_order', `Which change order on ${lineName(line, pos)}? They are numbered as its Change Orders list shows them, oldest first.`,
        (hits.length ? hits : cos.map((x, i) => i)).map(i => ({ label: `${ident} CO ${i + 1}`, value: `${ident} CO ${i + 1}` }))), kind, d);
    }
    at = hits[0];
  }
  const co = cos[at];
  const typed = `${ident} CO ${at + 1}`;
  const nextLine = Object.assign({}, line, { change_orders: cos.filter((x, i) => i !== at) });
  const name = lineName(line, pos);
  const card = P.baseCard(b, { kind, division: d, title: `Delete a change order \u00b7 ${job.label}`, record: `${job.label} \u00b7 ${name}`, summary: `${job.label} \u00b7 ${label(d)}` });
  card.blocks.push({ heading: job.label, rows: [P.row('job', 'Job', job.label), P.row('division', 'Division', label(d)),
    P.row('cost_code', 'Cost code', textShown(line.cost_code)), P.row('sub_code', 'Sub code', textShown(line.sub_code)),
    P.row('co_date', 'Date', dateShown(co.date)), P.row('co_qty', 'Qty \u0394', deltaShown(co.qty_delta, line.unit)), P.row('co_note', 'Note', textShown(co.note)),
    P.row('eff_qty', 'Bid Qty with change orders', qtyShown(effQty(nextLine), line.unit), { before: qtyShown(effQty(line), line.unit) })] });
  P.section(card, 'afterwards', 'Afterwards', [
    'It comes off the line\'s Change Orders list',
    'Undo for 24 hours puts it back in its place, while no one changes the line\'s change orders.',
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  const key = W.jobKeyOf(d, job.id);
  const item = { kind, division: d, recordId: `${key}#line:${txt(line.id)}`, basePrint: null,
    // The change order itself, with its place: what the Undo puts back.
    before: { id: job.id, name: job.label, lineId: txt(line.id), line: name, co: clone(co), pos: at },
    after: null,
    request: { key, id: job.id, lineId: txt(line.id), coId: txt(co.id), confirmText: typed, call: lineCall(key, job.id, { id: txt(line.id) }, null) } };
  item.basePrint = printNow(kind, item, read);
  return { kind, verb: 'delete', division: d, record: card.record, card, items: [item] };
}

// ── bid.complete ────────────────────────────────────────────────────────────

const COMPLETE_L3 = 'Its projected cost becomes what it cost';
const COMPLETE_L2 = 'Marked complete on the Schedule tab';

/** A line marked complete, or not. `preset` (an Undo): { division, id, label, lineId, complete }. */
async function buildCompleteOne(b, input, preset, strict) {
  const kind = 'bid.complete';
  const P = C.preview();
  const pick = preset ? await presetJobAndLine(b, preset, kind, completePolicy) : await jobAndLine(b, input, kind, completePolicy, strict);
  if (pick.out) return pick.out;
  const { d, job, line, pos, read } = pick;
  const want = preset ? preset.complete === true : input.complete !== false;
  const was = line.is_complete === true;
  if (!preset && want === was) return { error: `That line on ${job.label} is already ${want ? 'complete' : 'not complete'}. Nothing was prepared.` };
  const name = lineName(line, pos);
  const card = P.baseCard(b, { kind, division: d, title: `${want ? 'Mark a bid line complete' : 'Mark a bid line not complete'} \u00b7 ${job.label}`,
    record: `${job.label} \u00b7 ${name}`, summary: `${job.label} \u00b7 ${label(d)}` });
  card.blocks.push({ heading: job.label, rows: [P.row('job', 'Job', job.label), P.row('division', 'Division', label(d)),
    P.row('cost_code', 'Cost code', textShown(line.cost_code)), P.row('sub_code', 'Sub code', textShown(line.sub_code)),
    P.row('complete', 'Complete', completeShown(want), { before: completeShown(was) })] });
  P.section(card, 'afterwards', 'Afterwards', [
    // What a line marked complete does, said by the reader's level (registry.tierSeesTag).
    want ? { text: COMPLETE_L3, need: 'level3', alt: COMPLETE_L2 } : 'Shown as not complete on the Schedule tab',
    'Every open job page shows it within a minute; Undo for 24 hours while no one changes it.',
  ]);
  const key = W.jobKeyOf(d, job.id);
  const item = { kind, division: d, recordId: `${key}#line:${txt(line.id)}`, basePrint: null,
    before: { id: job.id, name: job.label, lineId: txt(line.id), line: name, complete: was },
    after: { complete: want },
    request: { key, id: job.id, lineId: txt(line.id), call: lineCall(key, job.id, { id: txt(line.id) }, null) } };
  item.basePrint = printNow(kind, item, read);
  return { kind, verb: 'edit', division: d, record: card.record, card, items: [item] };
}

async function buildComplete(b, input) {
  const multi = require('./multi');
  const c = cardLines(input, ['job', 'cost_code', 'sub_code']);
  if (c.error) return { error: c.error };
  if (c.refs.length === 1) {
    if (!txt(c.refs[0].job).trim()) return { error: 'Name the job, and the line by its cost code and sub code.' };
    return buildCompleteOne(b, c.refs[0]);
  }
  // Across jobs, a job without the line is refused, never given one.
  return multi.buildMany(b, c.refs, ref => buildCompleteOne(b, ref, null, c.quick),
    { noun: 'bid lines', one: 'bid line', which: lineWhich, title: n => `Mark ${n} bid lines` });
}

// ── Execution ───────────────────────────────────────────────────────────────

const keyParts = item => {
  const req = item.request || {};
  return { key: txt(req.key), id: txt(req.id || (item.before && item.before.id)) };
};
const nameOf = item => txt(item.before && item.before.name) || 'The job';
const divOfKey = key => (/^fct_paving_/.test(key) ? 'paving' : /^fct_kiewit_/.test(key) ? 'kiewit' : /^fct_mansio_/.test(key) ? 'mansio' : 'turf');

/**
 * The line as it goes: the stored line with the card's change set. Where the
 * confirming login sets prices, the price goes under unit_cost (the server
 * keeps only that key), and the quantity or change orders changed take the
 * weighing basis off (the page's updateBidItem and _addCO); below level 3
 * the stored line goes as stored, the server keeping its price and basis.
 */
function priced(out, stored, set) {
  if (!set.unitCost) {
    const p = money.priceOf(stored);
    if (p != null) out.unit_cost = p;
  }
  for (const k of LEGACY_PRICE_KEYS) delete out[k];
  if (set.weigh && !set.keepBasis) delete out.pctBasis;
  return out;
}

/** What one item sends: { bidItem, add, after, mathis } | { stale } (the line not as the card read it). */
function planWrite(kindKey, item, value, mayPrice) {
  const req = item.request || {};
  const stored = lineAt(value, req.lineId);
  if (kindKey === 'bid.line.add') {
    if (stored) return { stale: true };
    const line = clone(item.after.line);
    if (mayPrice) priced(line, line, {});
    return { bidItem: line, add: true, after: item.after.after === undefined ? undefined : item.after.after };
  }
  if (!stored) return { stale: true };
  const line = clone(stored);
  if (kindKey === 'bid.line.remove') return { bidItem: line, mathis: { bidLine: 'remove' } };
  if (kindKey === 'bid.complete') {
    line.is_complete = item.after.complete === true;
    if (mayPrice) priced(line, stored, {});
    // Mark Complete: the Schedule tab's, where the Bid Items view is shut (api/bid-items.js).
    return { bidItem: line, mathis: { markComplete: true } };
  }
  if (kindKey === 'bid.co.add') {
    const cos = cosOf(stored);
    const at = Math.max(0, Math.min(Number(item.after.pos) || 0, cos.length));
    line.change_orders = cos.slice(0, at).concat([clone(item.after.co)], cos.slice(at));
    if (mayPrice) priced(line, stored, { weigh: true });
    return { bidItem: line };
  }
  if (kindKey === 'bid.co.delete') {
    line.change_orders = cosOf(stored).filter(x => txt(x.id) !== txt(req.coId));
    if (mayPrice) priced(line, stored, { weigh: true });
    return { bidItem: line };
  }
  // bid.line
  const fields = item.after.fields || {};
  Object.assign(line, clone(fields));
  if (mayPrice) {
    const weigh = has(fields, 'quantity') && !sameVal(stored.quantity, fields.quantity);
    priced(line, stored, { unitCost: has(fields, 'unit_cost'), weigh, keepBasis: has(item.after, 'basis') });
    // An Undo puts the basis back exactly as it was (none, or the one it had).
    if (has(item.after, 'basis')) { if (isObj(item.after.basis)) line.pctBasis = clone(item.after.basis); else delete line.pctBasis; }
  }
  return { bidItem: line };
}

/** Does the record hold what the item set? */
function holds(kindKey, item, read) {
  const v = read && read.exists && isObj(read.value) ? read.value : null;
  if (!v || v.archived === true) return false;
  const req = item.request || {};
  const line = lineAt(v, req.lineId);
  if (kindKey === 'bid.line.remove') return !line;
  if (!line) return false;
  if (kindKey === 'bid.line.add') return true;
  if (kindKey === 'bid.co.add') return cosOf(line).some(x => txt(x.id) === txt(req.coId));
  if (kindKey === 'bid.co.delete') return !cosOf(line).some(x => txt(x.id) === txt(req.coId));
  if (kindKey === 'bid.complete') return (line.is_complete === true) === (item.after.complete === true);
  return Object.entries(item.after.fields || {}).every(([k, x]) => sameVal(k === 'unit_cost' ? money.priceOf(line) : line[k], x));
}

// What a card says once done (and the model's status line): the job and the
// line's codes alone, as the title (R20).
const DONE = {
  'bid.line': item => `A bid line on ${nameOf(item)} is changed.`,
  'bid.line.add': item => `A bid line is added to ${nameOf(item)}.`,
  'bid.line.remove': item => `A bid line is removed from ${nameOf(item)}.`,
  'bid.co.add': item => `A change order is added on ${nameOf(item)}.`,
  'bid.co.delete': item => `A change order is deleted on ${nameOf(item)}.`,
  'bid.complete': item => `A bid line on ${nameOf(item)} is marked.`,
};
const STALE = item => `That bid line on ${nameOf(item)} changed since this card was made. Nothing was changed.`;

/** A refusal in the handler's own words: its detail first ('add-priced', the price keep's). */
function refusedWith(a) {
  if (!a || a.status >= 500 || !a.status) return { outcome: 'error', answer: a };
  const body = a.body || {};
  const words = txt(body.detail).trim() || C.answerWords(body);
  return { outcome: 'refused', answer: a, message: words };
}

function runFor(kindKey) {
  return {
    async preflight(ctx, row, item) {
      const { key } = keyParts(item);
      const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
      const st = W.stateOf(read);
      if (st.deleted) return { gone: true };
      if (st.archived) return { stale: true, why: `${nameOf(item)} is archived now. Restore it first. Nothing was changed.` };
      if (printNow(kindKey, item, read) !== item.base_print) return { stale: true, why: STALE(item) };
      return { ok: true, current: { value: read.value, version: read.version } };
    },
    async run(ctx, row, item, current) {
      const { key, id } = keyParts(item);
      const at = await W.baseFor(ctx, key, current);
      if (at.stale) return { outcome: 'stale', why: `${nameOf(item)} changed while this card was being confirmed. Nothing more was changed.` };
      const plan = planWrite(kindKey, item, at.value, pricer(ctx.authz, row.division || divOfKey(key)));
      if (plan.stale) return { outcome: 'stale', why: STALE(item) };
      const call = lineCall(key, id, plan.bidItem, at.base, plan.add, plan.after);
      const a = await C.runCall(ctx, call, plan.mathis ? { mathis: plan.mathis } : undefined);
      if (a && a.status === 200 && a.body && a.body.ok) {
        W.noteWrite(ctx, key, current, at, a.body.version || null);
        const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
        return { outcome: 'landed', answer: a, after: clone(item.after), afterPrint: printNow(kindKey, item, read), message: DONE[kindKey](item) };
      }
      const c = W.conflictOf(a);
      if (c === 'Deleted' || (a && a.status === 404)) return { outcome: 'gone', answer: a };
      if (c === 'Archived') return { outcome: 'stale', answer: a, why: `${nameOf(item)} is archived now. Restore it first. Nothing was changed.` };
      if (c === 'Conflict' || (a && a.status === 409 && a.body && a.body.error === 'Exists')) return { outcome: 'stale', answer: a, why: STALE(item) };
      return refusedWith(a);
    },
    async landed(sql, row, item) {
      const { key } = keyParts(item);
      const read = await W.readKey(sql, row.company_code, key);
      if (!holds(kindKey, item, read)) return { landed: false };
      return { landed: true, after: clone(item.after), afterPrint: printNow(kindKey, item, read), message: DONE[kindKey](item) };
    },
    goneMessage: (row, item) => `${nameOf(item)} is no longer on the job list. Nothing was changed.`,
  };
}

async function undoCheck(ctx, row, item) {
  const kindKey = item.kind || row.kind;
  const { key } = keyParts(item);
  const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
  const st = W.stateOf(read);
  if (st.deleted || st.archived) return { reason: `${nameOf(item)} is ${st.deleted ? 'no longer on the job list' : 'archived'}, so Undo is no longer offered.` };
  if (printNow(kindKey, item, read) !== item.after_print) return { reason: `That bid line on ${nameOf(item)} changed since, so Undo is no longer offered.` };
  return { ok: true, current: read };
}

function buildUndo(b, row, item) {
  const d = row.division;
  const { id } = keyParts(item);
  const lbl = nameOf(item);
  const bf = item.before || {};
  const req = item.request || {};
  const base = { division: d, id, label: lbl, lineId: req.lineId };
  if (item.kind === 'bid.line') {
    // Set back at the confirming login's own tier; at level 3 the weighing basis too.
    const preset = Object.assign({}, base, { fields: clone(bf.fields || {}) });
    if (pricer(b.authz, d)) preset.basis = bf.basis === undefined ? null : clone(bf.basis);
    return buildLineOne(b, null, preset);
  }
  if (item.kind === 'bid.line.add') return buildRemoveOne(b, null, base);
  if (item.kind === 'bid.line.remove') return buildAddOne(b, null, Object.assign({}, base, { lineId: null, line: clone(bf.line), after: bf.prev === undefined ? null : bf.prev }));
  if (item.kind === 'bid.co.add') return buildCoDelete(b, null, Object.assign({}, base, { coId: req.coId }));
  if (item.kind === 'bid.co.delete') return buildCoAdd(b, null, Object.assign({}, base, { co: clone(bf.co), pos: bf.pos }));
  return buildCompleteOne(b, null, Object.assign({}, base, { complete: bf.complete === true }));
}

// ── Tools ───────────────────────────────────────────────────────────────────

const DIVISION_ARG = S(40, 'Only when the user named a division: Turf Management, Paving, Kiewit Pinetree or Kiewit Mansio.');
const JOB_ARG = S(160, 'The job, as the user named it (its name or job number), or a choice\'s text from an earlier question.');
const COST_ARG = S(60, 'The line\'s cost code (or its section\'s description), as the user gave it.');
const SUB_ARG = S(60, 'The line\'s sub code, as the user gave it, when they gave one.');
const NUM = what => ({ type: ['string', 'number'], description: what });
const EDIT_PROPS = () => ({
  new_sub_code: S(60, 'The line\'s new sub code, as the user typed it (a rename of the line).'),
  unit: S(20, 'The line\'s unit, as the user typed it; "" clears it.'),
  quantity: NUM('The line\'s quantity (its base quantity, before change orders), as the user gave it.'),
  unit_cost: NUM('The line\'s unit cost, as the user gave it. Level 3 and admin only.'),
  start_date: S(10, 'The line\'s start date, YYYY-MM-DD; "" clears it.'),
  target_date: S(10, 'The line\'s target date, YYYY-MM-DD; "" clears it.'),
  planned_rate: NUM('Plan / Day: what the crew plans to put in a working day, in the line\'s unit; "" clears it.'),
});
const LINE_REF = (extra) => ({ type: 'object', additionalProperties: false,
  properties: Object.assign({ job: S(160, 'The job this line is on, when not the card\'s job.'), cost_code: COST_ARG, sub_code: SUB_ARG }, extra || {}) });
const DIVS_ALL = DIVS.slice();

const TOOLS = [
  {
    name: 'propose_bid_line_change', kind: 'bid.line', family: 'bid-line', verb: 'edit', danger: false, ledger: 'only:owner', homes: DIVS_ALL,
    description: 'Prepare a change to a job\'s bid line (the Bid Items view), for the user to confirm: its sub code, unit, quantity, unit cost, start and target dates, or Plan / Day. Name the line by its cost code and sub code. Several lines are one card: name them in lines (up to 25), each with its own values, or the card\'s. Lines of several jobs are the quick edit (level 3 and admin, quantity or unit cost only): each names its job; a job without that line is refused, never given one. Turf: level 2 and up, and below level 3 never a price, nor the codes or unit of a line that has one. Paving, Kiewit Pinetree and Kiewit Mansio: level 3 and admin. Not a cost code rename, a description, a section\'s rename or delete, or Copy Bid (the Bid Items view does those).',
    oneDescription: 'Prepare a change to a job\'s bid line (the Bid Items view), for the user to confirm: its sub code, unit, quantity, unit cost, start and target dates, or Plan / Day. Name the line by its cost code and sub code. One line per card. Turf: level 2 and up, and below level 3 never a price, nor the codes or unit of a line that has one. Paving, Kiewit Pinetree and Kiewit Mansio: level 3 and admin. Not a cost code rename, a description, a section\'s rename or delete, or Copy Bid.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: Object.assign({
      division: DIVISION_ARG, job: JOB_ARG, cost_code: COST_ARG, sub_code: SUB_ARG,
      lines: { type: 'array', maxItems: MAX, items: LINE_REF(EDIT_PROPS()), description: 'Several lines on one card, each by its codes (and its job, when not the card\'s), with its own new values or the card\'s. Instead of cost_code and sub_code.' },
    }, EDIT_PROPS(), {
      new_cost_code: S(60, 'Only if the user asked to rename a cost code: it is refused (the Bid Items view renames a section).'),
      description: S(200, 'Only if the user asked to change a line\'s description: it is refused (the Bid Items view does it).'),
    }) }),
  },
  {
    name: 'propose_bid_line_add', kind: 'bid.line.add', family: 'bid-line', verb: 'create', danger: false, ledger: 'only:owner', homes: DIVS_ALL,
    description: 'Prepare adding a bid line to a job, for the user to confirm: under a cost code (after its last line; a new cost code starts a new section at the end), with its sub code, unit, quantity and, at level 3 and admin, its unit cost. One line per card. Turf: level 2 and up, never with a price below level 3. Paving, Kiewit Pinetree and Kiewit Mansio: level 3 and admin.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: DIVISION_ARG, job: JOB_ARG, cost_code: S(60, 'The cost code the line goes under, as the user gave it.'), sub_code: SUB_ARG,
      unit: S(20, 'The line\'s unit, as the user typed it.'), quantity: NUM('The line\'s quantity, as the user gave it.'),
      unit_cost: NUM('The line\'s unit cost, as the user gave it. Level 3 and admin only.'),
    }, required: ['job', 'cost_code'] }),
  },
  {
    name: 'propose_bid_line_remove', kind: 'bid.line.remove', family: 'bid-line', verb: 'delete', danger: true, ledger: 'only:owner', homes: DIVS_ALL,
    description: 'Prepare removing a bid line from a job, for the user to confirm by typing its sub code (else its cost code). One line per card. Its daily entries stay on the job, shown off-bid; its purchase orders keep their codes. Turf: level 2 and up (a line with a price: level 3 and admin). Paving, Kiewit Pinetree and Kiewit Mansio: level 3 and admin.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { division: DIVISION_ARG, job: JOB_ARG, cost_code: COST_ARG, sub_code: SUB_ARG },
      required: ['job'] }),
  },
  {
    name: 'propose_bid_change_order', kind: 'bid.co.add', family: 'bid-line', verb: 'create', danger: false, ledger: 'only:owner', homes: DIVS_ALL,
    description: 'Prepare adding a change order to a job\'s bid line (its Change Orders list), for the user to confirm: its date, its Qty \u0394 (negative takes scope off) and a note. One change order per card. Turf: level 2 and up. Paving, Kiewit Pinetree and Kiewit Mansio: level 3 and admin.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: DIVISION_ARG, job: JOB_ARG, cost_code: COST_ARG, sub_code: SUB_ARG,
      date: S(10, 'The change order\'s date, YYYY-MM-DD.'), qty_delta: NUM('The change in quantity, as the user gave it (negative takes scope off).'),
      note: S(300, 'The change order\'s note, exactly as the user typed it.'),
    }, required: ['job', 'date', 'qty_delta'] }),
  },
  {
    name: 'propose_bid_change_order_delete', kind: 'bid.co.delete', family: 'bid-line', verb: 'delete', danger: true, ledger: 'only:owner', homes: DIVS_ALL,
    description: 'Prepare deleting a change order from a job\'s bid line, for the user to confirm by typing the line\'s sub code and its number ("05 CO 2"). Name it by its number on the line\'s Change Orders list (1 is the oldest), or its date and Qty \u0394. One per card. Turf: level 2 and up. Paving, Kiewit Pinetree and Kiewit Mansio: level 3 and admin.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: DIVISION_ARG, job: JOB_ARG, cost_code: COST_ARG, sub_code: SUB_ARG,
      number: NUM('Its number on the line\'s Change Orders list, 1 for the oldest, when the user gave one.'),
      date: S(10, 'Its date, YYYY-MM-DD, when the user gave it.'), qty_delta: NUM('Its Qty \u0394, when the user gave it.'),
    }, required: ['job'] }),
  },
  {
    name: 'propose_bid_line_complete', kind: 'bid.complete', family: 'bid-line', verb: 'edit', danger: false, ledger: 'only:owner', homes: DIVS_ALL,
    description: 'Prepare marking a job\'s bid line complete (the Schedule tab\'s Mark Complete), or not complete, for the user to confirm. Several lines on one card: name them in lines (up to 25), each by its codes and, on another job, its job; a job without the line is refused, never given one. Level 2 and up in every division.',
    oneDescription: 'Prepare marking a job\'s bid line complete (the Schedule tab\'s Mark Complete), or not complete, for the user to confirm. One line per card. Level 2 and up in every division.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: DIVISION_ARG, job: JOB_ARG, cost_code: COST_ARG, sub_code: SUB_ARG,
      lines: { type: 'array', maxItems: MAX, items: LINE_REF(), description: 'Several lines on one card, each by its codes (and its job, when not the card\'s). Instead of cost_code and sub_code.' },
      complete: { type: 'boolean', description: 'true (the default): complete; false: not complete.' },
    } }),
  },
];

// ── The registry entries ────────────────────────────────────────────────────

const ID = { rows: ['job', 'division'], sections: [] };
// The Schedule tab's columns (level 1, and a level 2 with no Bid Items view).
const SCHEDULE = { rows: ['job', 'division', 'cost_code', 'sub_code', 'unit', 'eff_qty', 'start', 'target', 'complete'], sections: ['afterwards'] };
// Turf level 2's cost-free Bid Items view.
const BID_VIEW = { rows: SCHEDULE.rows.concat(['quantity', 'plan_day', 'change_orders', 'co_date', 'co_qty', 'co_note', 'place']), sections: ['afterwards'] };
const WITH_MONEY = { rows: BID_VIEW.rows.concat(['unit_cost', 'line_total']), sections: ['afterwards'] };
const LINE_CARD = C.cardFields({ sales: ID, level1: SCHEDULE, level2: BID_VIEW, level3: WITH_MONEY, admin: WITH_MONEY, platform: WITH_MONEY });
// Sales is not sent change orders: nothing of a change order card (the hidden card).
const CO_CARD = C.cardFields({ level1: SCHEDULE, level2: BID_VIEW, level3: WITH_MONEY, admin: WITH_MONEY, platform: WITH_MONEY });

const INVERSE = {
  'bid.line': 'bid.line', 'bid.line.add': 'bid.line.remove', 'bid.line.remove': 'bid.line.add',
  'bid.co.add': 'bid.co.delete', 'bid.co.delete': 'bid.co.add', 'bid.complete': 'bid.complete',
};

function spec(kindKey, o) {
  const r = runFor(kindKey);
  return Object.assign({
    key: kindKey, family: 'bid-line', records: 'job', verb: o.verb, danger: Boolean(o.danger), tool: o.tool,
    // The division question (pickDivision's card, its division '') is read at
    // the asker's level where this kind lets them (G2's askedTier), never
    // "not available at your level"; a card with its division reads bidTier.
    policy: o.policy, cardTier: J.askedTier(o.policy, bidTier), cardFields: o.cardFields,
    confirmText: o.danger ? (rec => {
      const x = rec || {};
      if (kindKey === 'bid.co.delete') return `${identOf(x.line || x, x.pos || 0)} CO ${(Number(x.coPos) || 0) + 1}`;
      return identOf(x.line || x, x.pos || 0);
    }) : null,
    touched: (row, item) => {
      const t = { kind: 'job', divisions: [row.division], ids: [keyParts(item).id].filter(Boolean) };
      // A sub code renamed: the job's Procurement rows (Turf's) and purchase orders took the new codes too.
      if (kindKey === 'bid.line' && item.before && item.before.renamed) {
        t.also = [].concat(row.division === 'turf' ? [{ kind: 'procurement', divisions: [row.division], ids: [] }] : [],
          [{ kind: 'po', divisions: [row.division], ids: [] }]);
      }
      return t;
    },
    inverse: () => INVERSE[kindKey],
    noUndoAtLevel: () => o.noUndo,
    undoCheck, buildUndo,
    // Another reader in the change log: level 1 and up (sales reads job identity only).
    readerSees: (row, authz) => !['none', 'sales'].includes(bidTier(authz, row.division)),
    label: item => nameOf(item),
  }, r, o.multi ? { multi: o.multi } : {});
}

const EDIT_NO_UNDO = 'Undo is not available at your level. Someone who may change bid lines in this division can set it back on the Bid Items view.';
const KINDS = {
  'bid.line': spec('bid.line', { verb: 'edit', tool: 'propose_bid_line_change', policy: editPolicy, cardFields: LINE_CARD, noUndo: EDIT_NO_UNDO,
    multi: { max: MAX, noun: 'bid lines', one: 'bid line', list: 'lines', single: 'job', identity: ['job', 'cost_code', 'sub_code'] } }),
  'bid.line.add': spec('bid.line.add', { verb: 'create', tool: 'propose_bid_line_add', policy: editPolicy, cardFields: LINE_CARD, noUndo: EDIT_NO_UNDO }),
  'bid.line.remove': spec('bid.line.remove', { verb: 'delete', danger: true, tool: 'propose_bid_line_remove', policy: editPolicy, cardFields: LINE_CARD, noUndo: EDIT_NO_UNDO }),
  'bid.co.add': spec('bid.co.add', { verb: 'create', tool: 'propose_bid_change_order', policy: editPolicy, cardFields: CO_CARD, noUndo: EDIT_NO_UNDO }),
  'bid.co.delete': spec('bid.co.delete', { verb: 'delete', danger: true, tool: 'propose_bid_change_order_delete', policy: editPolicy, cardFields: CO_CARD, noUndo: EDIT_NO_UNDO }),
  'bid.complete': spec('bid.complete', { verb: 'edit', tool: 'propose_bid_line_complete', policy: completePolicy, cardFields: LINE_CARD,
    noUndo: 'Undo is not available at your level. Someone at level 2 or up can mark it on the Schedule tab.',
    multi: { max: MAX, noun: 'bid lines', one: 'bid line', list: 'lines', single: 'job', identity: ['job', 'cost_code', 'sub_code'] } }),
};

const BUILDERS = {
  propose_bid_line_change: buildLine,
  propose_bid_line_add: (b, input) => buildAddOne(b, input || {}),
  propose_bid_line_remove: (b, input) => buildRemoveOne(b, input || {}),
  propose_bid_change_order: (b, input) => buildCoAdd(b, input || {}),
  propose_bid_change_order_delete: (b, input) => buildCoDelete(b, input || {}),
  propose_bid_line_complete: buildComplete,
};

module.exports = { TOOLS, KINDS, BUILDERS, editPolicy, completePolicy, bidTier, pricer,
  _test: { identOf, lineName, effQty, canon, sameVal, planWrite, printNow, holds, rateValue, LEGACY_PRICE_KEYS, REMOVE_STAYS, COMPLETE_L3, COMPLETE_L2, lineCall } };
