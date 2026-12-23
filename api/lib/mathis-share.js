'use strict';
/**
 * The turn ledger: what each Mathis answer drew on (sharing, PR 2), and
 * reading it back (PR 3).
 *
 * Every turn of a conversation is written with the keys of what it read: a
 * dataset per division and level, a digest's parts, a division named, a
 * library document, a job file, and the like. Reading them back, an answer
 * is held back from its own owner once they have lost access it used (PR 3,
 * meets and judgeThread below), and later from the person it was shared
 * with, by checking each key against what that person may open now.
 *
 * Rules every key here keeps:
 *   - A key records only access the owner HAD when the turn ran. A division
 *     they held is `n:<d>`; one they did not hold (named in a question, or
 *     in a refusal) is `nn:<d>`, which the owner always meets and anyone else
 *     only by holding it. A refusal of something else the owner lacked (the
 *     library, a document they could never open) is `only:<owner>`.
 *   - When in doubt, the answer stays private: a key builder that fails, a
 *     tool that gives no keys, a tool that throws, an action, the loop's own
 *     refusals all record `only:<owner>`, which nobody else ever meets.
 *   - Building keys never changes what the model is given or what the user
 *     sees: every builder runs inside safeKeys.
 *   - Nothing here is shown to anyone. The ledger keeps keys, the fields
 *     and digest parts behind them, a query's normalised input (its filter
 *     values as the model wrote them, an amount included, so the query can
 *     run again; such an amount can be one Mathis read earlier in the turn)
 *     and a library read's chunk numbers; no figure a tool read is copied
 *     in by the ledger itself.
 *
 * Key prefixes written:
 *   q:<dataset>:<division|*>:<tier>  a query_data read (detail.fields, detail.input)
 *   dsr:<dataset>                    a dataset named in a refusal
 *   fld:<dataset>:<field>            a field named in a refusal
 *   n:<d> / nn:<d>                   a division held / not held when the turn ran
 *   tab:<d>:bid|cost                 the Bid Items view or Cost Tracking was open
 *   tier:<d>:<tier>                  the asker held division d at that tier or
 *                                    above (engine tierIn): a records area whose
 *                                    rows turn on the asker's level in a division
 *                                    other than the one it reads (the
 *                                    intercompany list: each entry's money by the
 *                                    division it came from), and the level the
 *                                    figures whose money turns on it were read
 *                                    at (LEVEL_SHAPED_FIGURES)
 *   f:<d>:<view>                     a job division's figures (detail.parts)
 *   f:executive, x:<d>:<view>        the executive roll-up and its job slices
 *   f:purchase_orders:<tier>, pod:<d> central purchasing and the divisions it read
 *   only:<userId>                    the owner only
 *   lib, doc:<id>, lfold:<id>        the library, a library document, a library folder
 *   v:<d>:<documentId>               a job file
 *   card:<kind>:<division>:<tier>    a change card, at the level it was shown
 *                                    (detail.parts: the tagged lines it showed)
 * Markers (never judged as access): inhref:<messageId> (an earlier answer
 * this one was given, ref inh) and ver:<n> (the ledger version, ref ver).
 */

const crypto = require('crypto');
const ctx  = require('./mathis-context');
const auth = require('./auth');

// The ledger version written on every tracked message, and the versions a
// reader trusts. A version found faulty later is dropped from the list.
const LEDGER_VERSION = 1;
const LEDGER_VERSIONS = Object.freeze([1]);

// Markers: kept beside the keys, never checked as access.
const MARKERS = Object.freeze({ inhref: 'inhref:', ver: 'ver:' });

// The only errors for which a tool may record no keys at all: nothing was
// read, and nothing about the company is in the sentence. Any other empty
// or missing `used` records `only:<owner>`.
const USED_EMPTY_OK = Object.freeze([
  /^There is no tool called [\s\S]{0,40}?( here)?\.$/,
  /^There is no records area called [\s\S]{0,40}\.$/,
]);

const isStr = v => typeof v === 'string' && v.length > 0;

/** A result that may go without keys: one of the USED_EMPTY_OK sentences, and nothing read. */
function emptyOk(out) {
  return Boolean(out) && typeof out === 'object' && out.error != null && !out.digest && !out.help
    && USED_EMPTY_OK.some(re => re.test(String(out.error)));
}
const isDivisionKey = d => typeof d === 'string' && auth.ALL_DIVISIONS.includes(d);

/** Whether this login held division d (by Mathis's rule) when the turn ran. */
function heldThen(authz, d) {
  if (!authz || !isDivisionKey(d)) return false;
  return ctx.resolveDivision(d, authz) === d;
}

const onlyKey = ownerId => ({ key: `only:${ownerId}` });

/**
 * A division named: `n:<d>` when the owner held it then, `nn:<d>` when they
 * did not. Anything that is not a division key is the owner's only.
 */
function divKey(d, authz, ownerId) {
  if (!isDivisionKey(d)) return onlyKey(ownerId);
  return { key: heldThen(authz, d) ? `n:${d}` : `nn:${d}` };
}
function divKeys(list, authz, ownerId) {
  return [...new Set((list || []).filter(x => x != null))].map(d => divKey(d, authz, ownerId));
}

const ownerOf = c => (c && c.authz ? c.authz.userId : undefined);

/**
 * Run one key builder. Its keys, or `only:<owner>` when it throws or gives
 * anything but a list: a failed builder makes that one call (or message)
 * the owner's only, and never changes what the model or the user sees.
 */
function safeKeys(fn, ownerId) {
  try {
    const out = fn();
    if (!Array.isArray(out)) throw new Error('a key builder gave no list');
    return out;
  } catch (err) {
    console.error('[mathis-share] key builder failed, recording owner-only:', err && err.message);
    return [onlyKey(ownerId)];
  }
}

// ── Merging ───────────────────────────────────────────────────────────────

const UNION_DETAIL = ['fields', 'parts', 'divisions', 'chunks'];

/**
 * One record per (message, ref, key): empty, NULL and non-string keys and
 * refs dropped, and the detail lists of equal records joined. Records are
 * { m: 'q'|'a', ref, key, doc?, detail? }.
 */
function mergeKeys(records) {
  const out = new Map();
  for (const r of records || []) {
    if (!r || typeof r !== 'object' || !isStr(r.key) || !isStr(r.ref) || (r.m !== 'q' && r.m !== 'a')) continue;
    const id = `${r.m}\u0000${r.ref}\u0000${r.key}`;
    const detail = r.detail && typeof r.detail === 'object' && !Array.isArray(r.detail) ? r.detail : null;
    const doc = Number.isSafeInteger(Number(r.doc)) && r.doc != null && r.doc !== '' ? Number(r.doc) : null;
    const had = out.get(id);
    if (!had) {
      out.set(id, { m: r.m, ref: r.ref, key: r.key, doc, detail: detail ? JSON.parse(JSON.stringify(detail)) : null });
      continue;
    }
    if (had.doc == null && doc != null) had.doc = doc;
    if (!detail) continue;
    if (!had.detail) { had.detail = JSON.parse(JSON.stringify(detail)); continue; }
    for (const k of UNION_DETAIL) {
      if (!Array.isArray(detail[k])) continue;
      const seen = new Set((had.detail[k] || []).map(x => JSON.stringify(x)));
      const list = Array.isArray(had.detail[k]) ? had.detail[k].slice() : [];
      for (const x of detail[k]) {
        const s = JSON.stringify(x);
        if (!seen.has(s)) { seen.add(s); list.push(x); }
      }
      had.detail[k] = list;
    }
    for (const [k, v] of Object.entries(detail)) {
      if (!UNION_DETAIL.includes(k) && !(k in had.detail)) had.detail[k] = v;
    }
  }
  return [...out.values()];
}

// ── Division names in text ────────────────────────────────────────────────

/*
 * A question or answer that names a division is hidden from people who do
 * not hold it (the plan's decision 7). Every division has an entry. Words
 * that are also tab names on every job page ("trucking", "purchase orders")
 * count only capitalised or as the division. Not matched bare: "POs",
 * "Fuel" and "Driver" (default 18).
 */
const DIVISION_WORDS = Object.freeze([
  { divisions: ['turf'],                 re: /\bturf\b/i },
  { divisions: ['dust'],                 re: /\bdust control\b/i },
  { divisions: ['dust'],                 re: /\bDust\b/ },
  { divisions: ['paving'],               re: /\bpaving\b/i },
  // A bare "Kiewit" is either of its two job pages.
  { divisions: ['kiewit', 'mansio'],     re: /\bkiewit\b(?!\s+(?:pinetree|mansio)\b)/i },
  { divisions: ['kiewit'],               re: /\b(?:kiewit\s+)?pinetree\b/i },
  { divisions: ['mansio'],               re: /\b(?:kiewit\s+)?mansio\b/i },
  { divisions: ['trucking'],             re: /\btrucking division\b/i },
  { divisions: ['trucking'],             re: /\bthe trucking page\b/i },
  { divisions: ['trucking'],             re: /\bTrucking\b/ },
  { divisions: ['quarry'],               re: /\bquarry\b/i },
  { divisions: ['quarry_sales', 'quarry'], re: /\bquarry sales\b/i },
  { divisions: ['intercompany'],         re: /\bintercompany\b/i },
  { divisions: ['intercompany'],         re: /\binterco\b/i },
  { divisions: ['executive'],            re: /\bExecutive\b/ },
  { divisions: ['scheduler'],            re: /\bScheduler\b/ },
  { divisions: ['payroll'],              re: /\bPayroll\b/ },
  { divisions: ['fuel_admin'],           re: /\bfuel administration\b/i },
  { divisions: ['fuel_admin'],           re: /\bfuel admin\b/i },
  { divisions: ['fuel'],                 re: /\bsubmit fuel\b/i },
  { divisions: ['fuel'],                 re: /\bthe fuel page\b/i },
  { divisions: ['timesheet'],            re: /\bsubmit time\b/i },
  { divisions: ['timesheet'],            re: /\bthe timesheet page\b/i },
  { divisions: ['timesheet'],            re: /\bTimesheets\b/ },
  { divisions: ['driver'],               re: /\bthe driver page\b/i },
  { divisions: ['purchase_orders'],      re: /\bcentral purchasing\b/i },
  { divisions: ['purchase_orders'],      re: /\bpurchasing division\b/i },
  { divisions: ['purchase_orders'],      re: /\bpurchase orders division\b/i },
  { divisions: ['purchase_orders'],      re: /\bPurchase Orders\b/ },
  { divisions: ['safety'],               re: /\bsafety center\b/i },
]);

// Labels the coverage test does not hold to the scan (default 18).
const UNSCANNED_LABELS = Object.freeze(['POs', 'Fuel', 'Driver']);

/** The divisions a text names, by DIVISION_WORDS, each once, in ALL_DIVISIONS order. */
function divisionsNamed(text) {
  const s = String(text == null ? '' : text);
  const hit = new Set();
  if (!s) return [];
  for (const w of DIVISION_WORDS) if (w.re.test(s)) for (const d of w.divisions) hit.add(d);
  return auth.ALL_DIVISIONS.filter(d => hit.has(d));
}

/** `n:<d>` for every division the text names that the owner held then, `nn:<d>` for the rest. */
function scanDivisions(text, ownerAuthz) {
  return divisionsNamed(text).map(d => ({ key: heldThen(ownerAuthz, d) ? `n:${d}` : `nn:${d}` }));
}

// ── Digest parts ──────────────────────────────────────────────────────────

/*
 * Today's rule for each part of a job digest, read at read time (P3/P4):
 * the view (mathis-digests.js jobView) it needs in the division, the tabs
 * that must be open there, pay (canSeePay), and the divisions it exists in.
 * `any` lists alternatives, one of which is enough. Holding the division
 * comes first, always. A part not listed here is not met by anyone else.
 */
const DIGEST_PARTS = Object.freeze({
  'jobs.identity':    { view: 'sales' },
  'jobs.contract':    { view: 'basic' },
  'jobs.money':       { view: 'full', tabs: ctx.JOB_MONEY_TABS },
  'po.orders':        { view: 'sales', tabs: ['po'] },
  'docs.names':       { view: 'sales', tabs: ['docs'] },
  'crew.names':       { view: 'sales' },
  'crew.assigned':    { view: 'basic', tabs: ['info'] },
  'crew.pay':         { pay: true },
  'crew.worked':      { pay: true },
  'equip.roster':     { view: 'basic' },
  'equip.hours':      { any: [{ view: 'full' }, { view: 'basic', tabs: ['equip'] }] },
  'equip.cost':       { view: 'full' },
  'costcodes':        { view: 'full' },
  'inventory.rubber': { view: 'basic', tabs: ['inventory'], divisions: ['turf'] },
  'history':          { view: 'full' },
});
const VIEW_RANK = { sales: 1, basic: 2, full: 3 };

/** jobView, as the job digests read it (mathis-digests.js), for one login. */
function viewOf(authz, d) {
  if (auth.isSalesIn(authz, d)) return 'sales';
  return ctx.tabVisible(authz, d, ctx.JOB_MONEY_TABS) ? 'full' : 'basic';
}

/**
 * The executive roll-up's view of a job division, as rollupView in
 * mathis-digests.js works it (that file stays out of this change, default
 * 12): jobView, with level 1 and 2 lifted to full for a login holding the
 * Executive division. scripts/test-mathis-turn-sources.js checks it against
 * the slices the roll-up gives.
 */
function rollupViewOf(authz, d) {
  const view = viewOf(authz, d);
  return view === 'basic' && auth.hasDivisionAccess(authz, 'executive') ? 'full' : view;
}

/** Does this login meet one DIGEST_PARTS rule in job division d, today? */
function partRuleMet(part, authz, d) {
  const rule = DIGEST_PARTS[part];
  if (!rule || !heldThen(authz, d)) return false;
  const one = r => {
    if (r.any) return r.any.some(one);
    if (r.divisions && !r.divisions.includes(d)) return false;
    if (r.view && VIEW_RANK[viewOf(authz, d)] < VIEW_RANK[r.view]) return false;
    if (r.tabs && !ctx.tabVisible(authz, d, r.tabs)) return false;
    if (r.pay && !ctx.canSeePay(authz, d)) return false;
    return true;
  };
  return one(rule);
}

const has = (o, k) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, k);
const MONEY_ROW_KEYS = ['bid', 'actualCost', 'projectedFinalCost', 'variance', 'projectedProfit', 'gpEarnedToDate', 'percentComplete'];
const MONEY_SUMMARY_KEYS = ['actual', 'projected', 'projProfit', 'gpEarned', 'bid', 'variance'];

/**
 * The parts a job digest (kind 'jobs') or a job history carries, read off
 * the digest the model actually got. Anything it does not recognise in a
 * job digest is named 'unknown', which no rule meets.
 */
function partsOf(digest) {
  const d = digest && typeof digest === 'object' ? digest : null;
  if (!d) return [];
  const parts = new Set();
  if (d.kind === 'jobs') {
    parts.add('jobs.identity');
    const rows = Array.isArray(d.rows) ? d.rows : [];
    const s = d.summary && typeof d.summary === 'object' ? d.summary : null;
    if (rows.some(r => has(r, 'contract') || has(r, 'invoicedToDate') || has(r, 'retentionPct')) || (s && has(s, 'contract'))) parts.add('jobs.contract');
    if (rows.some(r => MONEY_ROW_KEYS.some(k => has(r, k))) || (s && MONEY_SUMMARY_KEYS.some(k => has(s, k)))) parts.add('jobs.money');
    if (has(d, 'purchaseOrders')) parts.add('po.orders');
    if (has(d, 'documents')) parts.add('docs.names');
    if (has(d, 'costCodes')) parts.add('costcodes');
    if (has(d, 'rubberInventory')) parts.add('inventory.rubber');
    if (has(d, 'employees') && d.employees) {
      const e = d.employees;
      if (has(e, 'roster')) parts.add('crew.names');
      if (has(e, 'byJob')) parts.add('crew.assigned');
      if (e.payVisible === true || (Array.isArray(e.roster) && e.roster.some(p => p && (has(p, 'prevailingRate') || has(p, 'nonPrevailingRate'))))) parts.add('crew.pay');
      if (e.worked != null) parts.add('crew.worked');
    }
    if (has(d, 'equipment') && d.equipment) {
      const e = d.equipment;
      parts.add('equip.roster');
      const hoursIn = has(e, 'usage') || (Array.isArray(e.byJob) && e.byJob.some(j => has(j, 'hours')));
      if (hoursIn) parts.add('equip.hours');
      const costIn = (has(e, 'costVisible') ? e.costVisible === true : true)
        || (Array.isArray(e.catalogue) && e.catalogue.some(x => has(x, 'unitCost')))
        || (Array.isArray(e.byJob) && e.byJob.some(j => has(j, 'cost')));
      if (costIn) parts.add('equip.cost');
    }
    return [...parts];
  }
  if (d.kind === 'history') return ['history'];
  if (d.kind === 'restricted') return [];
  return ['unknown'];
}

/** The parts of one executive slice (execSlice in mathis-digests.js). */
function slicePartsOf(slice) {
  const s = slice && typeof slice === 'object' ? slice : {};
  if (s.available === false) return [];
  const parts = ['jobs.identity'];
  if (has(s, 'contract')) parts.push('jobs.contract');
  if (['actualCost', 'projectedProfit', 'gpEarnedToDate'].some(k => has(s, k))) parts.push('jobs.money');
  return parts;
}

// ── The data engine (api/lib/mathis-data/engine.js) ───────────────────────

const dsrKeys = keys => [...new Set((keys || []).filter(isStr))].map(k => ({ key: `dsr:${k}` }));
const fieldKeys = (dsKey, fields) => [...new Set((fields || []).filter(isStr))].map(f => ({ key: `fld:${dsKey}:${f}` }));

/**
 * A query's input as normalise() accepted it, ready to run again: the
 * dataset, every filter with its value as coerced (a division by its key),
 * the date window, the grouping, the metrics, the columns (the defaults
 * filled in), the sort and the limit.
 */
function normalisedInput(ds, plan) {
  const p = plan || {};
  const out = { dataset: ds.key };
  out.filters = (p.filters || []).map(f => (f.op === 'is_empty' || f.op === 'not_empty'
    ? { field: f.field, op: f.op } : { field: f.field, op: f.op, value: f.value }));
  if (p.dateFrom) out.date_from = p.dateFrom;
  if (p.dateTo) out.date_to = p.dateTo;
  if (p.grouped) {
    out.group_by = (p.groupBy || []).map(g => (g.bucket ? `${g.field}:${g.bucket}` : g.field));
    out.metrics = (p.metrics || []).map(m => Object.assign({ fn: m.fn }, m.field ? { field: m.field } : {}, m.per ? { per: m.per } : {}));
  } else {
    out.columns = (p.columns || []).slice();
  }
  if (p.sort) out.sort = { by: p.sort.by, dir: p.sort.dir };
  if (p.limit != null) out.limit = p.limit;
  return out;
}

/*
 * The keys a dataset may give for what shaped its rows for the asker
 * (shapedBy): a division held (n:<d>), a job-page tab open
 * (tab:<d>:<tabs>), a level held in a division (tier:<d>:<tier>). Anything
 * else (a bare division name, a key of another kind, a division that is not
 * one) is recorded as `only:<owner>` in its place: nobody else ever meets
 * it, and the owner keeps the answer by its other keys, never held back by
 * a key nothing can judge.
 */
const SHAPED_KEY = /^(?:n:([a-z_]+)|tab:([a-z_]+):[a-z|-]+|tier:([a-z_]+):(?:sales|basic|full))$/;
function shapedKey(k, ownerId) {
  const key = typeof k === 'string' ? k : (k && typeof k === 'object' ? k.key : null);
  const m = typeof key === 'string' ? SHAPED_KEY.exec(key) : null;
  if (!m || !isDivisionKey(m[1] || m[2] || m[3])) return onlyKey(ownerId);
  return typeof k === 'string' ? { key } : k;
}

/**
 * `q:<dataset>:<division>:<tier>` for every division read (`*` for a
 * dataset with no divisions of its own), with the fields it touched and its
 * normalised input; plus the asker-shaped keys of a dataset that declares
 * them (SHAPED_KEY).
 */
function queryKeys(ds, s) {
  const reach = s.reach;
  const fields = s.plan && s.plan.touched ? [...s.plan.touched] : [];
  const input = s.plan ? normalisedInput(ds, s.plan) : null;
  const scope = ds.divisions ? (s.allowed || []) : ['*'];
  const out = scope.map(d => ({
    key: `q:${ds.key}:${d}:${reach && reach.get(d)}`,
    detail: Object.assign({ fields }, input ? { input } : {}),
  }));
  if (ds.askerShaped) {
    const shaped = ds.shapedBy(s.authz, ds.divisions ? (s.allowed || []) : null);
    if (!Array.isArray(shaped)) throw new Error(`${ds.key}: shapedBy gave no list`);
    for (const k of shaped) out.push(shapedKey(k, s.authz && s.authz.userId));
  }
  return out;
}

/**
 * The keys of one return of runQuery, by which return it is. `s` carries
 * what runQuery had worked out by then.
 */
function engineKeys(stage, ds, s) {
  const authz = s.authz;
  const owner = authz && authz.userId;
  switch (stage) {
    case 'no-dataset': return dsrKeys(s.offered);
    case 'kept-elsewhere': return dsrKeys([ds.key]);
    case 'below': return dsrKeys([ds.key]).concat(divKeys((s.below || []).map(b => b.division), authz, owner));
    case 'fields': return dsrKeys([ds.key]).concat(fieldKeys(ds.key, s.visibleFields));
    case 'excluded': return dsrKeys([ds.key]).concat(divKeys((s.excluded || []).map(e => e.division), authz, owner));
    case 'none-named': return dsrKeys([ds.key]).concat(divKeys(s.named || [], authz, owner));
    case 'read':  return queryKeys(ds, s);
    case 'done':  return queryKeys(ds, s).concat(divKeys((s.excluded || []).map(e => e.division), authz, owner));
    default: throw new Error(`no keys for engine stage ${stage}`);
  }
}

// ── Job files (api/lib/mathis-vault.js run) ───────────────────────────────

function vaultKeys(stage, s) {
  const authz = s.authz;
  const owner = authz && authz.userId;
  if (stage === 'division') return [divKey(s.division, authz, owner)];
  if (stage === 'before-gate') return [divKey(s.division, authz, owner)];
  if (stage === 'file') {
    if (!isDivisionKey(s.division) || !isStr(String(s.id || ''))) return [onlyKey(owner)];
    return [{ key: `v:${s.division}:${s.id}` }];
  }
  throw new Error(`no keys for vault stage ${stage}`);
}

// ── Folders and files by name (api/lib/mathis-browse.js run) ──────────────

// The library's division names (which browse prints) back to their keys.
// Read when first needed: the library loads the data engine, which loads
// this file.
let labelToKey = null;
function labelsToKeys() {
  if (!labelToKey) {
    labelToKey = new Map();
    for (const [k, v] of Object.entries(require('./mathis-library').DIVISION_NAMES || {})) labelToKey.set(v, k);
  }
  return labelToKey;
}

/**
 * The keys of one browse_files or find_files result: every division, job,
 * folder and file it names; or, for a refusal, the divisions the input
 * names or the sentence lists, with `lib` when the owner had the library
 * then (`only:<owner>` when not). Anything it does not recognise is the
 * owner's only.
 */
function browseKeys(c, name, input, opts, out) {
  const authz = c && c.authz;
  const owner = authz && authz.userId;
  const libOn = Boolean(opts && opts.library);
  const keys = [];
  const add = k => { if (k) keys.push(k); };
  const div = d => add(divKey(d, authz, owner));
  const r = out && typeof out === 'object' ? out : null;
  if (!r) return [onlyKey(owner)];
  if (r.error != null && !r.digest) {
    const text = String(r.error);
    if (emptyOk(r)) return [];
    const i = input && typeof input === 'object' ? input : {};
    if (typeof i.division === 'string' && i.division) {
      const d = auth.normalizeDivision(i.division);
      if (d) div(d); else add(onlyKey(owner));
    }
    for (const [label, d] of labelsToKeys()) if (text.includes(label)) div(d);
    add(libOn ? { key: 'lib' } : onlyKey(owner));
    return keys;
  }
  const g = r.digest;
  if (!g || g.kind !== 'browse') return [onlyKey(owner)];
  const where = g.where;
  if (where === 'library') add({ key: 'lib' });
  // A find says what is NOT there too: every tree and division it looked in.
  if (g.mode === 'find') {
    if ((where === 'everywhere' || where === 'library') && libOn) add({ key: 'lib' });
    if (where === 'everywhere' || where === 'job_documents') {
      const i = input && typeof input === 'object' ? input : {};
      const asked = typeof i.division === 'string' && i.division ? auth.normalizeDivision(i.division) : null;
      const searched = asked ? [asked] : (Array.isArray(opts && opts.held) ? opts.held : []);
      for (const d of searched) div(d);
    }
  }
  const folderKey = f => {
    if (!f || typeof f !== 'object') return add(onlyKey(owner));
    if (f.tree === 'library') { add({ key: 'lib' }); return add({ key: `lfold:${f.id}` }); }
    if (f.tree === 'job_documents' && isDivisionKey(f.division)) return div(f.division);
    return add(onlyKey(owner));
  };
  const fileKey = f => {
    if (!f || typeof f !== 'object') return add(onlyKey(owner));
    if (f.tree === 'library' && Number.isSafeInteger(Number(f.id))) {
      add({ key: 'lib' });
      return add({ key: `doc:${Number(f.id)}`, doc: Number(f.id) });
    }
    if (f.tree === 'job_documents' && isDivisionKey(f.division) && f.id != null) {
      div(f.division);
      return add({ key: `v:${f.division}:${f.id}` });
    }
    return add(onlyKey(owner));
  };
  const at = g.at && typeof g.at === 'object' ? g.at : null;
  if (at) {
    if (at.tree === 'library') {
      add({ key: 'lib' });
      if (at.folder && at.folder.id != null) add({ key: `lfold:${at.folder.id}` });
    } else if (at.tree === 'job_documents') {
      if (at.division != null) div(at.division);
    } else add(onlyKey(owner));
  }
  for (const p of Array.isArray(g.places) ? g.places : []) {
    if (p && ['division', 'job', 'general'].includes(p.type) && isDivisionKey(p.division)) div(p.division);
    else add(onlyKey(owner));
  }
  for (const f of Array.isArray(g.folders) ? g.folders : []) folderKey(f);
  for (const f of Array.isArray(g.files) ? g.files : []) fileKey(f);
  for (const label of Array.isArray(g.unreadable) ? g.unreadable : []) {
    const d = labelsToKeys().get(label);
    if (d) div(d); else add(onlyKey(owner));
  }
  if (!keys.length) add(where === 'job_documents' ? onlyKey(owner) : { key: 'lib' });
  return keys;
}

// ── The other tools (api/lib/mathis-tools.js runTool) ─────────────────────

const libraryChunks = digest => {
  const by = new Map();
  const note = (id, chunk) => {
    const n = Number(id);
    if (!Number.isSafeInteger(n)) return;
    if (!by.has(n)) by.set(n, []);
    if (Number.isSafeInteger(Number(chunk)) && chunk != null) by.get(n).push(Number(chunk));
  };
  for (const r of (digest && digest.results) || []) note(r.documentId, r.chunkNo);
  for (const r of (digest && digest.names) || []) note(r.documentId, null);
  return by;
};

/*
 * The figures whose money turns on the asker's level in their division (the
 * owner's decision 9: intercompany money is level 3 and admin only): the
 * intercompany figures (icDigest) and Dust Control's (dustDigest, which
 * below level 3 leaves out the lines billed through Intercompany). Read on
 * their own or as an executive roll-up slice, they also record the level
 * they were read at, tier:<division>:<tier>, so their owner no longer meets
 * them once they fall below it. Every other figures builder not yet audited
 * gives the same figures at every level of its division
 * (scripts/test-mathis-turn-sources.js holds each to that), so a lower level
 * there never holds such an answer back.
 */
const LEVEL_SHAPED_FIGURES = Object.freeze(['dust', 'intercompany']);
function levelKeys(authz, d) {
  if (!LEVEL_SHAPED_FIGURES.includes(d) || !heldThen(authz, d)) return [];
  const tier = require('./mathis-data/engine').tierIn(authz, d);
  return tier ? [{ key: `tier:${d}:${tier}` }] : [];
}

function figuresKeys(c, input, out) {
  const authz = c.authz;
  const owner = authz && authz.userId;
  const asked = input && typeof input.division === 'string' ? auth.normalizeDivision(input.division) : null;
  if (out.error != null && !out.digest) {
    const text = String(out.error);
    if (/^That division is not available to this user/.test(text)) return [asked ? divKey(asked, authz, owner) : onlyKey(owner)];
    if (asked && heldThen(authz, asked)) return [{ key: `n:${asked}` }];
    return [onlyKey(owner)];
  }
  const g = out.digest;
  if (!g || typeof g !== 'object') return [onlyKey(owner)];
  const d = asked;
  // partsOf and slicePartsOf through the exports, so a test can make them
  // fail (scripts/test-mathis-turn-sources.js).
  const self = module.exports;
  if (g.kind === 'jobs' && isDivisionKey(d) && ctx.isJobPage(d)) {
    return [{ key: `f:${d}:${viewOf(authz, d)}`, detail: { parts: self.partsOf(g) } }];
  }
  if (g.kind === 'executive') {
    const keys = [{ key: 'f:executive' }, onlyKey(owner)];
    for (const p of Array.isArray(g.divisions) ? g.divisions : []) {
      if (!p || !isDivisionKey(p.division)) { keys.push(onlyKey(owner)); continue; }
      if (ctx.isJobPage(p.division)) {
        keys.push({ key: `x:${p.division}:${rollupViewOf(authz, p.division)}`, detail: { parts: self.slicePartsOf(p.slice) } });
      } else keys.push(divKey(p.division, authz, owner), ...levelKeys(authz, p.division));
    }
    return keys;
  }
  if (g.kind === 'purchasing') {
    const tier = require('./mathis-data/engine').tierIn(authz, 'purchase_orders');
    const keys = [{ key: `f:purchase_orders:${tier}` }];
    for (const p of Array.isArray(g.divisionsCovered) ? g.divisionsCovered : []) {
      if (isDivisionKey(p)) keys.push({ key: `pod:${p}` }); else keys.push(onlyKey(owner));
    }
    return keys;
  }
  // Every other builder (fuel administration, the scheduler, the quarry,
  // dust, trucking, intercompany, payroll, the field areas): owner-only
  // until each is audited, so nobody else meets it; the division read, so
  // the owner no longer meets it once they lose that division (each of
  // these digests is gated by holding it, a payroll coder excluded); and,
  // for the intercompany and dust figures, the level they were read at
  // (LEVEL_SHAPED_FIGURES).
  return [onlyKey(owner)].concat(isDivisionKey(d) ? [divKey(d, authz, owner)] : [], levelKeys(authz, d));
}

/**
 * get_my_records: the owner's own records, owner-only. A queue beyond the
 * timesheet is read only while its division is held (runTool), so it also
 * records that division: the owner no longer meets the answer once it goes.
 */
function myRecordsKeys(c, input, out) {
  const authz = c.authz;
  const owner = authz && authz.userId;
  const area = input && typeof input.area === 'string' ? input.area : 'timesheet';
  if (out.error != null && !out.digest) return [onlyKey(owner)];
  return [onlyKey(owner)].concat(area !== 'timesheet' && isDivisionKey(area) ? [divKey(area, authz, owner)] : []);
}

// ── Change cards (api/ai/mathis.js, the action tools) ─────────────────────

// The tags a card's lines may carry (registry.tierSeesTag): the tier tags,
// and the ones each card's division decides.
const CARD_TAGS_SPECIAL = Object.freeze(['procurement', 'vendors', 'daily_money']);

/**
 * One change card's keys: the owner's only (nobody else ever sees what a
 * card said), the division it is in, and `card:<kind>:<division>:<tier>`,
 * the level the card was shown at (the card's own rule, preview.cardAllow),
 * with the tagged lines that level showed (detail.parts). The owner no
 * longer meets it once their level there shows less of such a card.
 */
function cardKeys(card, authz) {
  const owner = authz && authz.userId;
  if (!card || typeof card !== 'object') return [];
  const kind = String(card.kind || '');
  const division = String(card.division || '');
  if (!/^[a-z0-9_.-]{1,60}$/.test(kind) || !/^[a-z0-9_-]{1,40}$/.test(division)) return [onlyKey(owner)];
  const preview = require('./mathis-actions/preview');
  const registry = require('./mathis-actions/registry');
  const { tier } = preview.cardAllow({ kind, division }, authz);
  if (!/^[a-z0-9_]{1,20}$/.test(String(tier || ''))) return [onlyKey(owner)];
  const tags = [...new Set([].concat(...Object.values(registry.TAGS), CARD_TAGS_SPECIAL))]
    .filter(t => registry.tierSeesTag(authz, division, tier, t)).sort();
  const out = [onlyKey(owner)];
  if (isDivisionKey(division)) out.push(divKey(division, authz, owner));
  out.push({ key: `card:${kind}:${division}:${tier}`, detail: { parts: tags } });
  return out;
}

function historyKeys(c, input, out) {
  const authz = c.authz;
  const owner = authz && authz.userId;
  const asked = input && typeof input.division === 'string' ? auth.normalizeDivision(input.division) : null;
  if (out.error != null && !out.digest) {
    const text = String(out.error);
    if (/^That division is not available to this user/.test(text)) return [asked ? divKey(asked, authz, owner) : onlyKey(owner)];
    return [asked ? divKey(asked, authz, owner) : onlyKey(owner)];
  }
  const g = out.digest;
  if (!g || !isDivisionKey(asked)) return [onlyKey(owner)];
  if (g.kind === 'restricted') return [divKey(asked, authz, owner)];
  return [{ key: `f:${asked}:full`, detail: { parts: ['history'] } }];
}

function searchLibraryKeys(c, input, out) {
  const owner = ownerOf(c);
  if (out.error != null && !out.digest) {
    const text = String(out.error);
    if (/^search_library needs a query/.test(text)) return [{ key: 'lib' }];
    return [onlyKey(owner)];
  }
  const keys = [{ key: 'lib' }];
  for (const [id, chunks] of libraryChunks(out.digest)) keys.push({ key: `doc:${id}`, doc: id, detail: { chunks } });
  return keys;
}

function readLibraryKeys(c, input, out) {
  const owner = ownerOf(c);
  if (out.error != null && !out.digest) return [onlyKey(owner)];
  const g = out.digest || {};
  const id = Number(g.document && g.document.id);
  if (!Number.isSafeInteger(id)) return [onlyKey(owner)];
  const chunks = [Number(g.fromChunk) || 0];
  return [{ key: `doc:${id}`, doc: id, detail: { chunks, next: g.nextChunk == null ? null : Number(g.nextChunk) } }];
}

function helpKeys(c) {
  const authz = c.authz;
  const owner = authz && authz.userId;
  // On the Mathis page there is no page division: owner-only (default 5).
  return [isDivisionKey(c.division) && heldThen(authz, c.division) ? { key: `n:${c.division}` } : onlyKey(owner)];
}

function queryDataKeys(c, input, out) {
  // runQuery keys every one of its own returns. A query_data result without
  // keys is the focus refusal (mathis-tools.js focusQuery): it names the
  // divisions the person narrowed the question to.
  const owner = ownerOf(c);
  const focus = c && c.focus && Array.isArray(c.focus.divisions) ? c.focus.divisions : [];
  if (out.error != null && !out.digest && focus.length) return divKeys(focus, c.authz, owner);
  return [onlyKey(owner)];
}

// ── The plan tools (api/lib/mathis-plan-tools.js run) ─────────────────────

/*
 * A plan set is a library document (kind 'plans'), read through the
 * library's own rule with folders (readableRow), so every set a plan tool
 * shows is `doc:<id>`, as read_library_document records a document: its
 * owner no longer meets the answer once the set is re-filed beyond them (or
 * they lose level 1 everywhere, which hides every plan set), and nobody else
 * meets it without reading that set. The list of sets is `lib` beside them,
 * as a library search is. A refusal (no such set for this login, plan sets
 * not available to it) is `only:<owner>`: it names a set the owner could not
 * open, or plan sets they did not have. An input error made after the set
 * was found (no sheet named, a section that is not one) is that set's
 * `doc:<id>`: the answer tells the set is there.
 */
const PLAN_INPUT_ERRORS = Object.freeze([/^read_plan_sheet needs sheet\b/, /^section must be one of\b/]);
const planDoc = id => ({ key: `doc:${id}`, doc: id });
const planIdOf = v => {
  const s = String(v == null ? '' : v).trim();
  const n = /^[0-9]{1,15}$/.test(s) ? Number(s) : 0;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

/** plan_sets: `lib`, and `doc:<id>` for each set listed. */
function planSetsKeys(c, input, out) {
  const owner = ownerOf(c);
  const g = out.digest;
  if (out.error != null && !g) return [onlyKey(owner)];
  if (!g || g.kind !== 'plans' || g.mode !== 'sets' || !Array.isArray(g.sets)) return [onlyKey(owner)];
  const keys = [{ key: 'lib' }];
  for (const s of g.sets) {
    const id = planIdOf(s && s.id);
    keys.push(id ? planDoc(id) : onlyKey(owner));
  }
  return keys;
}

/** read_plan_sheet, read_plan_review: the set read, `doc:<id>`. */
function planReadKeys(c, input, out) {
  const owner = ownerOf(c);
  const g = out.digest;
  if (out.error != null && !g) {
    const id = planIdOf(input && input.set);
    return id && PLAN_INPUT_ERRORS.some(re => re.test(String(out.error))) ? [planDoc(id)] : [onlyKey(owner)];
  }
  const id = planIdOf(g && g.set && g.set.id);
  if (!g || g.kind !== 'plans' || !id) return [onlyKey(owner)];
  return [planDoc(id)];
}

/*
 * plan_compare: the set, `doc:<id>`, and what it showed of the job it is
 * linked to, as query_data records the same reads, at the asker's reach in
 * that division (engine reachOf), but never above 'basic': the comparison
 * is the same from level 1 up (quantities only, ./plan-match.js
 * compareFor), so a level 3's or an admin's answer needs no more than a
 * level 1's and stays shown after a drop to level 1 or 2. The job named
 * (its division, name and number) is `q:jobs:<d>:<tier>`; the bid lines
 * shown (codes, description, unit and the quantities, never a price) are
 * `q:bid_lines:<d>:<tier>`. So the answer is held back from its owner once
 * they lose the set, the job list there or that view of the bid lines, and
 * nobody else meets it without all three. A link the asker
 * cannot see is never mentioned, so it records nothing of the job; "Your
 * level doesn't include this job's bid lines" names the job and its
 * division (`n:<d>` beside the job's key). Anything it cannot place is the
 * owner's only.
 */
// The most a comparison records: what it shows is the same from level 1 up.
const PLAN_COMPARE_TIER = 'basic';
const PLAN_COMPARE_FIELDS = Object.freeze({
  jobs: Object.freeze(['division', 'job', 'job_number']),
  bid_lines: Object.freeze(['cost_code', 'sub_code', 'description', 'unit', 'original_quantity', 'change_order_quantity', 'quantity']),
});
function planCompareKeys(c, input, out) {
  const authz = c.authz;
  const owner = ownerOf(c);
  const keys = planReadKeys(c, input, out);
  if (out.error != null && !out.digest) return keys;
  const cmp = out.digest && out.digest.compare;
  if (!cmp || typeof cmp !== 'object') return [onlyKey(owner)];
  const link = cmp.link && typeof cmp.link === 'object' ? cmp.link : null;
  if (!link) return cmp.bid === true ? keys.concat(onlyKey(owner)) : keys;
  const d = link.division;
  if (!isDivisionKey(d)) return keys.concat(onlyKey(owner));
  const reachIn = dsKey => {
    const ds = datasets().get(dsKey);
    const t = ds ? engineOf().reachOf(ds, authz).get(d) : null;
    if (!TIERS[t]) return null;
    return TIERS[t] > TIERS[PLAN_COMPARE_TIER] ? PLAN_COMPARE_TIER : t;
  };
  const jobs = reachIn('jobs');
  keys.push(jobs
    ? { key: `q:jobs:${d}:${jobs}`, detail: { fields: link.name != null ? PLAN_COMPARE_FIELDS.jobs.slice() : ['division'] } }
    : onlyKey(owner));
  if (cmp.bid === true) {
    const lines = reachIn('bid_lines');
    keys.push(lines ? { key: `q:bid_lines:${d}:${lines}`, detail: { fields: PLAN_COMPARE_FIELDS.bid_lines.slice() } } : onlyKey(owner));
  } else if (cmp.linkState === 'linked') {
    keys.push(divKey(d, authz, owner));
  }
  return keys;
}

const ownerOnly = c => [onlyKey(ownerOf(c))];

/**
 * Every tool runTool dispatches, with how its keys are made. 'engine',
 * 'vault' and 'browse' key their own returns; for them, keysFor is only the
 * fallback. A tool missing here records nothing (and so is the owner's
 * only); scripts/test-mathis-turn-sources.js fails until it is declared.
 */
const TOOL_KEYS = Object.freeze({
  query_data:            queryDataKeys,
  read_job_document:     ownerOnly,
  browse_files:          ownerOnly,
  find_files:            ownerOnly,
  search_library:        searchLibraryKeys,
  read_library_document: readLibraryKeys,
  get_help:              helpKeys,
  get_my_records:        myRecordsKeys,
  get_job_history:       historyKeys,
  get_division_figures:  figuresKeys,
  plan_sets:             planSetsKeys,
  read_plan_sheet:       planReadKeys,
  read_plan_review:      planReadKeys,
  plan_compare:          planCompareKeys,
});

/** Whether a tool name has keys declared (an action tool always has: owner-only). */
function declares(name) {
  if (Object.prototype.hasOwnProperty.call(TOOL_KEYS, name)) return true;
  try { return require('./mathis-actions/registry').isActionTool(name); } catch { return false; }
}

/**
 * The keys for one runTool result whose tool did not key it itself. null
 * for a tool with no keys declared (the caller then records none, and the
 * call is the owner's only).
 */
function keysFor(name, input, out, c) {
  const fn = Object.prototype.hasOwnProperty.call(TOOL_KEYS, name) ? TOOL_KEYS[name] : null;
  if (!fn) return null;
  const r = out && typeof out === 'object' ? out : {};
  if (emptyOk(r)) return [];
  return fn(c || {}, input && typeof input === 'object' ? input : {}, r);
}

/**
 * A tool call's keys as the ledger takes them: `used` when it is a list of
 * keys. An empty list only for a USED_EMPTY_OK error; anything else, or no
 * `used` at all, is the owner's only.
 */
function acceptUsed(out, ownerId) {
  const r = out && typeof out === 'object' ? out : null;
  if (!r || !Array.isArray(r.used)) return [onlyKey(ownerId)];
  const used = r.used.map(k => (typeof k === 'string' ? { key: k } : k)).filter(k => k && isStr(k.key));
  if (used.length) return used;
  return emptyOk(r) ? [] : [onlyKey(ownerId)];
}

// ── One turn's ledger (api/ai/mathis.js) ──────────────────────────────────

/**
 * Where this server writes: false on a preview deploy (VERCEL_ENV set to
 * anything but 'production'), whose turns are kept untracked, so code in
 * review never writes keys anyone will trust.
 */
function tracksHere() {
  const env = process.env.VERCEL_ENV;
  return !env || env === 'production';
}

/**
 * The keys of one turn, as it runs. Every method is safe: a builder that
 * fails records `only:<owner>` for that call or message, and nothing here
 * ever throws into the turn.
 */
function newLedger({ ownerId, authz } = {}) {
  const recs = [];
  let calls = 0;
  const self = module.exports;
  const push = (m, ref, list) => {
    for (const x of list || []) recs.push(Object.assign({ m, ref }, typeof x === 'string' ? { key: x } : x));
  };
  const guarded = (m, ref, fn) => {
    let list;
    try { list = self.safeKeys(fn, ownerId); } catch { list = [onlyKey(ownerId)]; }
    push(m, ref, list);
  };
  return {
    /** The next tool call: ref d1, d2, … in the order the calls were made, errors included. */
    call() {
      const ref = `d${++calls}`;
      return {
        ref,
        ownerOnly() { push('a', ref, [onlyKey(ownerId)]); },
        /** The change card an action tool made (or asked about): its keys beside only:<owner>. */
        card(card) { if (card) guarded('a', ref, () => self.cardKeys(card, authz)); },
        none() { /* nothing was read: no keys */ },
        took(out) { guarded('a', ref, () => self.acceptUsed(out, ownerId)); },
      };
    },
    /** The question's attachments, ref a: each a library document. */
    attachments(list) {
      if (!Array.isArray(list) || !list.length) return;
      guarded('q', 'a', () => list.map(a => {
        const id = Number(a && a.id);
        if (!Number.isSafeInteger(id)) throw new Error('an attachment without an id');
        return { key: `doc:${id}`, doc: id };
      }));
    },
    /** Division names in the stored question ('q') or the answer ('a'), ref scan. */
    scan(m, text) { guarded(m, 'scan', () => self.scanDivisions(text, authz)); },
    /**
     * The change cards' status lines or the open question were in the
     * context: owner-only, and each card's own keys (cardKeys), so an answer
     * built on what a card said follows that card's level.
     */
    act(sent, cards) {
      if (!sent) return;
      push('a', 'act', [onlyKey(ownerId)]);
      for (const card of Array.isArray(cards) ? cards : []) guarded('a', 'act', () => self.cardKeys(card, authz));
    },
    /** The focus divisions and the page's job's division, ref ctx. */
    context({ focusDivisions, pageDivision } = {}) {
      guarded('a', 'ctx', () => {
        const out = divKeys(Array.isArray(focusDivisions) ? focusDivisions : [], authz, ownerId);
        if (pageDivision && heldThen(authz, pageDivision)) out.push({ key: `n:${pageDivision}` });
        return out;
      });
    },
    /** The earlier answers sent to the model in full, ref inh: by reference. */
    inherit(ids) {
      guarded('a', 'inh', () => (ids || []).map(id => ({ key: `${MARKERS.inhref}${Number(id)}` })));
    },
    /** Every record, merged, for writeTurn: none for an untracked turn. */
    records({ tracked } = {}) {
      if (!tracked) return [];
      const ver = [{ m: 'q', ref: 'ver', key: `${MARKERS.ver}${LEDGER_VERSION}` }, { m: 'a', ref: 'ver', key: `${MARKERS.ver}${LEDGER_VERSION}` }];
      try {
        return self.mergeKeys(recs.concat(ver));
      } catch (err) {
        // Merging failed: every record kept as it is (one per message, ref
        // and key), and both messages made the owner's only.
        console.error('[mathis-share] key merge failed, recording owner-only:', err && err.message);
        const seen = new Set();
        const out = [];
        const all = recs.concat(ver, [{ m: 'q', ref: 'err', key: `only:${ownerId}` }, { m: 'a', ref: 'err', key: `only:${ownerId}` }]);
        for (const r of all) {
          if (!r || !isStr(r.key) || !isStr(r.ref) || (r.m !== 'q' && r.m !== 'a')) continue;
          const id = `${r.m}\u0000${r.ref}\u0000${r.key}`;
          if (seen.has(id)) continue;
          seen.add(id);
          out.push({ m: r.m, ref: r.ref, key: r.key, doc: Number.isSafeInteger(r.doc) ? r.doc : null, detail: null });
        }
        return out;
      }
    },
    _records: () => recs.slice(),
  };
}

// ── The write ─────────────────────────────────────────────────────────────

const _test = { breakKeys: false, aliases: null };

/*
 * The owner's access when a message was written, as one short mark: the
 * account role, each division's level, the divisions it opens and the
 * platform-admin flag, which is everything Mathis's checks read. It is
 * stored on both messages of every turn (mathis_messages.access_mark), so a
 * message written without its keys (a preview, the one fallback write) can
 * still be held back from its owner once their access has changed since.
 * A mark of another version never matches.
 */
const ACCESS_MARK_VERSION = 'm1';
function accessMark(authz) {
  if (!authz || typeof authz !== 'object') return null;
  const roles = authz.divisionRoles && typeof authz.divisionRoles === 'object' ? authz.divisionRoles : {};
  const canon = {
    r: String(authz.role || ''),
    d: Object.keys(roles).filter(k => roles[k] && roles[k] !== 'no_access').sort().map(k => [k, String(roles[k])]),
    a: [...new Set((Array.isArray(authz.allowedDivisions) ? authz.allowedDivisions : []).map(String))].sort(),
    p: Boolean(authz.isPlatformAdmin),
  };
  return `${ACCESS_MARK_VERSION}:${crypto.createHash('sha256').update(JSON.stringify(canon)).digest('hex').slice(0, 32)}`;
}

/*
 * Text the database's JSON refuses (a NUL, half of a surrogate pair) made
 * readable: a filter value the model wrote must never make the keys
 * unwritable, which would store the turn untracked. Every string in a
 * record, keys and detail alike, the names of detail's fields included.
 */
const BAD_TEXT = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
function cleanText(v, depth = 0) {
  if (typeof v === 'string') return v.replace(BAD_TEXT, '\uFFFD');
  if (depth > 20 || v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(x => cleanText(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[cleanText(k)] = cleanText(x, depth + 1);
  return out;
}

/*
 * Whether the database itself refused a statement (it answered with an
 * SQLSTATE), so none of it was stored. A dropped connection, a timeout or a
 * gateway error says nothing of the kind: the statement may have been
 * stored before the reply was lost, so it is never written a second time.
 * Class 08 (connection exception) is read the same way.
 */
function refusedByDatabase(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  return /^[0-9A-Z]{5}$/.test(code) && !code.startsWith('E') && !code.startsWith('08');
}

/**
 * Store one turn: the question, the answer and their keys, in ONE statement
 * that also counts the turn on its conversation (turns, turn_no). Only the
 * owner's own conversation in their company is written. The statement never
 * reads mathis_messages.
 *
 * If the database refuses it, one more statement stores the question and
 * the answer alone, untracked (sources_recorded FALSE, no keys): the pair
 * stays in history, and nobody else is ever shown it. Both failures are
 * logged. If both fail, nothing is stored, as a failed write always was; the
 * answer was already shown. A failure that is not the database's refusal (a
 * lost reply) is logged and not written again: the turn may already be
 * stored, and a second write would store it twice.
 *
 * Both messages carry the owner's access mark (accessMark, o.accessMark).
 *
 * → { stored, questionId, answerId, tracked, fallback }
 */
async function writeTurn(sql, o) {
  const att = Array.isArray(o.attachmentIds) && o.attachmentIds.length ? JSON.stringify(o.attachmentIds) : null;
  const tracked = Boolean(o.tracked);
  const recs = tracked && Array.isArray(o.records) ? o.records.slice() : [];
  if (_test.breakKeys) recs.push({ m: 'a', ref: null, key: 'broken' });
  const keys = JSON.stringify(recs.map(r => cleanText({ m: r.m, ref: r.ref, key: r.key, doc: r.doc == null ? null : r.doc, detail: r.detail == null ? null : r.detail })));
  const mark = typeof o.accessMark === 'string' && o.accessMark ? o.accessMark : null;
  const ids = rows => {
    const r = Array.isArray(rows) ? rows[0] : null;
    const q = r && r.question_id != null ? Number(r.question_id) : null;
    const a = r && r.answer_id != null ? Number(r.answer_id) : null;
    return { stored: q != null && a != null, questionId: q, answerId: a };
  };
  try {
    const rows = await sql`
      WITH t AS (
        UPDATE mathis_threads SET turns = turns + 1, updated_at = NOW()
         WHERE id = ${o.threadId} AND company_code = ${o.companyCode} AND user_id = ${o.userId}
        RETURNING id, turns
      ), q AS (
        INSERT INTO mathis_messages (thread_id, role, content, division, attachment_ids, turn_no, sources_recorded, access_mark)
        SELECT t.id, 'user', ${o.question}, ${o.division}, ${att}::jsonb, t.turns, ${tracked}, ${mark} FROM t
        RETURNING id
      ), a AS (
        INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded, access_mark)
        SELECT t.id, 'assistant', ${o.answer}, ${o.division}, t.turns, ${tracked}, ${mark} FROM t, q
        RETURNING id
      ), k AS (
        INSERT INTO mathis_turn_sources (message_id, thread_id, company_code, ref, source_key, source_doc_id, detail)
        SELECT CASE WHEN r.m = 'q' THEN q.id ELSE a.id END, t.id, ${o.companyCode}, r.ref, r.key, r.doc, r.detail
          FROM t, q, a, jsonb_to_recordset(${keys}::jsonb) AS r(m text, ref text, key text, doc bigint, detail jsonb)
        ON CONFLICT (message_id, ref, source_key) DO NOTHING
      )
      SELECT (SELECT id FROM q) AS question_id, (SELECT id FROM a) AS answer_id`;
    return Object.assign(ids(rows), { tracked, fallback: false });
  } catch (err) {
    if (!refusedByDatabase(err)) {
      console.error('[mathis] turn write failed with no answer from the database, so it is not written again (it may be stored):', err && err.message);
      return { stored: false, questionId: null, answerId: null, tracked: false, fallback: false, unknown: true };
    }
    console.error('[mathis] turn write failed, keeping the turn untracked:', err && err.message);
  }
  try {
    const rows = await sql`
      WITH t AS (
        UPDATE mathis_threads SET turns = turns + 1, updated_at = NOW()
         WHERE id = ${o.threadId} AND company_code = ${o.companyCode} AND user_id = ${o.userId}
        RETURNING id, turns
      ), q AS (
        INSERT INTO mathis_messages (thread_id, role, content, division, attachment_ids, turn_no, sources_recorded, access_mark)
        SELECT t.id, 'user', ${o.question}, ${o.division}, ${att}::jsonb, t.turns, FALSE, ${mark} FROM t
        RETURNING id
      ), a AS (
        INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded, access_mark)
        SELECT t.id, 'assistant', ${o.answer}, ${o.division}, t.turns, FALSE, ${mark} FROM t, q
        RETURNING id
      )
      SELECT (SELECT id FROM q) AS question_id, (SELECT id FROM a) AS answer_id`;
    return Object.assign(ids(rows), { tracked: false, fallback: true });
  } catch (err) {
    console.error('[mathis] history write failed:', err && err.message);
    return { stored: false, questionId: null, answerId: null, tracked: false, fallback: true };
  }
}

// ── Reading the ledger back: the owner's own conversations (PR 3) ─────────

/*
 * An answer is held back from its own owner once they have lost something
 * it drew on: a division, a level, a tab, a records area's own gate, the
 * Executive division, central purchasing, a library document or folder
 * re-filed beyond them, a job division's files. Their questions always stay.
 * Deleted sources do not count (the plan's decision 11), and a renamed
 * records area, field or digest part is read under its new name (ALIASES).
 * Everything here judges keys as one reader, now; P4 uses the same `meets`
 * for the people a conversation is shared with (owner: false).
 */

// What a withheld answer reads, in the conversation and in the replay, and
// what a replayed answer reads while its check cannot be made. The words
// never say what was lost.
const WITHHELD_TEXT = 'This answer used information you can no longer open.';
const REPLAY_WITHHELD = '(An earlier answer here used data you can no longer open.)';
const REPLAY_UNCHECKED = '(An earlier answer here could not be checked just now.)';

/*
 * Old names of records areas (datasets), their fields and digest parts,
 * mapped to the names they have now, so a rename never holds back an
 * owner's answers. Looked up before a name counts as gone.
 * scripts/test-mathis-owner-withhold.js keeps a snapshot of every name and
 * fails when one disappears without an entry here.
 *   datasets: { oldKey: newKey }
 *   fields:   { currentDatasetKey: { oldField: newField } }
 *   parts:    { oldPart: newPart }
 */
const ALIASES = Object.freeze({
  datasets: Object.freeze({}),
  fields: Object.freeze({}),
  parts: Object.freeze({}),
});

/*
 * The documented sales tier is job identity only, though Mathis gives the
 * sales level each division's crew roster by name today. So anyone but the
 * owner needs level 1 for a roster an answer carried: the job digest's crew
 * names and the employees records area at the sales level (default 22).
 * Never applied to the owner.
 */
const SHARE_FLOOR = Object.freeze({
  parts: Object.freeze({ 'crew.names': 'basic' }),
  datasets: Object.freeze({ employees: 'basic' }),
});

// The parts of an executive slice of a job division, and the roll-up view
// each needs (execSlice in mathis-digests.js). A slice at the sales view
// carries no figures at all (jobTotals reads none for sales), whatever keys
// it has, so there every part needs only the sales view.
const SLICE_PARTS = Object.freeze({ 'jobs.identity': 'sales', 'jobs.contract': 'basic', 'jobs.money': 'full' });

const TIERS = { sales: 1, basic: 2, full: 3 };
const tierAtLeast = (have, need) => Boolean(have) && Boolean(TIERS[need]) && TIERS[have] >= TIERS[need];
const higher = (a, b) => (TIERS[b] > TIERS[a] ? b : a);

// Read when first needed: these load the data engine, which loads this file.
const lazy = {};
const engineOf  = () => lazy.engine  || (lazy.engine  = require('./mathis-data/engine'));
const datasets  = () => lazy.data    || (lazy.data    = require('./mathis-data').registry);
const libraryOf = () => lazy.library || (lazy.library = require('./mathis-library'));
const vaultOf   = () => lazy.vault   || (lazy.vault   = require('./mathis-vault'));
const digestsOf = () => lazy.digests || (lazy.digests = require('./mathis-digests'));
const cardRuleOf = () => lazy.cards   || (lazy.cards   = require('./mathis-actions/preview'));
const cardTagsOf = () => lazy.tags    || (lazy.tags    = require('./mathis-actions/registry'));

/** A name through ALIASES, following a chain of renames (a bounded walk). */
function aliasOf(map, name) {
  let cur = name;
  for (let i = 0; i < 8 && map && Object.prototype.hasOwnProperty.call(map, cur); i++) cur = map[cur];
  return cur;
}
// The table in use: ALIASES, or a test's own (scripts/test-mathis-owner-withhold.js).
const aliases = () => _test.aliases || ALIASES;
/** The records area a key names, under its current name, or null when it is gone. */
function datasetOf(key) {
  return datasets().get(aliasOf(aliases().datasets, key)) || null;
}
const fieldOf = (ds, f) => aliasOf((aliases().fields || {})[ds.key], f);
const partOf = p => aliasOf(aliases().parts, p);
const listOf = v => (Array.isArray(v) ? v.filter(isStr) : []);

/** Holds division d now, by Mathis's rule (a payroll coder, a sales setting outside Turf and Paving: no). */
const holds = (R, d) => heldThen(R, d);
/** Holds division d now at the recorded tier or above (engine tierIn). */
const holdsAt = (R, d, tier) => isDivisionKey(d) && tierAtLeast(engineOf().tierIn(R, d), tier);

/**
 * q:<dataset>:<division|*>:<tier> — met through the records area's own gate
 * (engine reachOf: holding for most; central purchasing's orders and the
 * Executive division's machines through their own), at the recorded tier or
 * above, with every field it touched open there today, level and tab.
 */
function metQuery(dsKey, d, tier, detail, R, owner) {
  if (!TIERS[tier]) return false;
  const ds = datasetOf(dsKey);
  // Gone, with no alias: the owner keeps it only by still holding the
  // division at that tier; a company-wide area has no division to check.
  if (!ds) return owner && d !== '*' && holdsAt(R, d, tier);
  const engine = engineOf();
  const have = engine.reachOf(ds, R).get(d);
  const need = owner ? tier : higher(tier, SHARE_FLOOR.datasets[ds.key] || 'sales');
  if (!tierAtLeast(have, need)) return false;
  for (const f of listOf(detail && detail.fields)) {
    const name = fieldOf(ds, f);
    if (ds.fields[name]) {
      if (!engine.fieldOpen(ds, R, d, have, name)) return false;
    } else if (!(owner && d !== '*' && holdsAt(R, d, tier))) return false;
  }
  return true;
}

/**
 * f:<division>:<view> — a job division's figures: holding the division
 * first, then its view (jobView) at the recorded one or above, then every
 * digest part under today's DIGEST_PARTS rule (the share floor too, for
 * anyone but the owner). A part no rule knows is met only by the owner.
 */
function metFigures(d, view, detail, R, owner) {
  if (!VIEW_RANK[view] || !holds(R, d)) return false;
  if (VIEW_RANK[viewOf(R, d)] < VIEW_RANK[view]) return false;
  for (const p of listOf(detail && detail.parts)) {
    const part = partOf(p);
    if (!DIGEST_PARTS[part]) { if (owner) continue; return false; }
    if (!partRuleMet(part, R, d)) return false;
    const floor = owner ? null : SHARE_FLOOR.parts[part];
    if (floor && VIEW_RANK[viewOf(R, d)] < VIEW_RANK[floor]) return false;
  }
  return true;
}

/**
 * x:<division>:<view> — one job division's slice of the executive roll-up:
 * the division in the reader's own roll-up (held, and in EXEC_DIVISIONS),
 * its roll-up view at the recorded one or above, and every slice part.
 */
function metSlice(d, view, detail, R, owner) {
  if (!VIEW_RANK[view] || !holds(R, d) || !digestsOf().EXEC_DIVISIONS.includes(d)) return false;
  const have = rollupViewOf(R, d);
  if (VIEW_RANK[have] < VIEW_RANK[view]) return false;
  for (const p of listOf(detail && detail.parts)) {
    const part = partOf(p);
    if (!SLICE_PARTS[part]) { if (owner) continue; return false; }
    const need = view === 'sales' ? 'sales' : SLICE_PARTS[part];
    if (VIEW_RANK[have] < VIEW_RANK[need]) return false;
  }
  return true;
}

const idOf = s => (/^\d{1,18}$/.test(String(s)) ? Number(s) : null);
const inSet = (set, x) => Boolean(set) && typeof set.has === 'function' && set.has(x);

/**
 * Does reader R meet one key, now? `rec` is a key string or { key, detail }.
 * `owner`: R owns the conversation (the exemptions apply, the share floor
 * does not). `live`: the batched checks (liveChecks) for library documents
 * and folders; without them those keys are not met. An unknown prefix, a
 * marker, a malformed key: not met. A check that cannot be made throws, and
 * the caller says so rather than calling it lost access. The company is not
 * judged here, nor in judgeThread: the owner's reads are scoped to their own
 * conversations, and a reader other than the owner (sharing, a later step)
 * must be checked to be in the conversation's company first.
 */
function meets(rec, R, { owner = false, live = null } = {}) {
  const key = typeof rec === 'string' ? rec : rec && rec.key;
  const detail = rec && typeof rec === 'object' && rec.detail && typeof rec.detail === 'object' ? rec.detail : {};
  if (!isStr(key) || !R || typeof R !== 'object') return false;
  const p = key.split(':');
  switch (p[0]) {
    case 'q':
      return p.length === 4 && metQuery(p[1], p[2], p[3], detail, R, owner);
    case 'n':
      return p.length === 2 && holds(R, p[1]);
    case 'nn':
      // Not held when the turn ran, so the answer cannot carry its data: the
      // owner always; anyone else by holding it.
      return p.length === 2 && isDivisionKey(p[1]) && (owner || holds(R, p[1]));
    case 'dsr': {
      // A records area named in a list or a refusal: a name, never figures.
      // Anyone else needs it in their own catalogue; the owner keeps it
      // while it exists ("not at your level" names an area they could not
      // open, and the figures are under q: keys). Gone: held back.
      if (p.length !== 2) return false;
      const ds = datasetOf(p[1]);
      return Boolean(ds) && (owner || engineOf().reachOf(ds, R).size > 0);
    }
    case 'fld': {
      // A field named in a refusal: open to R, level and tab, in some
      // division of the area R reaches. Gone: held back.
      if (p.length !== 3) return false;
      const ds = datasetOf(p[1]);
      if (!ds) return false;
      const f = fieldOf(ds, p[2]);
      if (!ds.fields[f]) return false;
      const engine = engineOf();
      for (const [d, t] of engine.reachOf(ds, R)) if (engine.fieldOpen(ds, R, d, t, f)) return true;
      return false;
    }
    case 'tab':
      return p.length === 3 && holds(R, p[1]) && ctx.tabVisible(R, p[1], p[2].split('|').filter(Boolean));
    case 'tier':
      // A level held in a division when the turn ran (a records area whose
      // rows turned on it: the intercompany list, each entry's money by the
      // division it came from; the level the intercompany and dust figures
      // were read at): R holds that division at that tier or above now
      // (engine tierIn), owner or not. A sales setting outside Turf and
      // Paving, a lower level or the division gone: not met.
      return p.length === 3 && Boolean(TIERS[p[2]]) && holdsAt(R, p[1], p[2]);
    case 'f':
      if (p[1] === 'executive') return p.length === 2 && holds(R, 'executive');
      if (p[1] === 'purchase_orders') return p.length === 3 && holds(R, 'purchase_orders')
        && tierAtLeast(engineOf().tierIn(R, 'purchase_orders'), p[2]);
      return p.length === 3 && metFigures(p[1], p[2], detail, R, owner);
    case 'x':
      return p.length === 3 && metSlice(p[1], p[2], detail, R, owner);
    case 'pod':
      return p.length === 2 && isDivisionKey(p[1]) && auth.canAccessPODivision(R, p[1]);
    case 'card': {
      // A change card at the level it was shown (cardKeys). Met while the
      // card's own rule (preview.cardAllow) still gives R every row, section
      // and tag that level gave, and R still sees each tagged line it showed
      // (detail.parts). Off the card's kind, or seeing less: not met.
      if (p.length !== 4) return false;
      const registry = cardTagsOf();
      const then = (registry.CARD_FIELDS[p[1]] || {})[p[3]];
      if (!then) return false;
      const { tier, allow } = cardRuleOf().cardAllow({ kind: p[1], division: p[2] }, R);
      if (!tier || tier === 'none' || !allow) return false;
      for (const part of ['rows', 'sections', 'tags']) {
        const now = new Set(allow[part] || []);
        if ((then[part] || []).some(x => !now.has(x))) return false;
      }
      return listOf(detail.parts).every(tag => registry.tierSeesTag(R, p[2], tier, tag));
    }
    case 'only':
      return p.length === 2 && idOf(p[1]) != null && R.userId != null && String(R.userId) === p[1];
    case 'lib':
      return p.length === 1 && Boolean(libraryOf().libraryScope(R));
    case 'doc': {
      const id = p.length === 2 ? idOf(p[1]) : null;
      if (id == null || !live || !live.docs) return false;
      return inSet(live.docs.readable, id) || (owner && inSet(live.docs.gone, id));
    }
    case 'lfold': {
      const id = p.length === 2 ? idOf(p[1]) : null;
      if (id == null || !live || !live.folders) return false;
      return inSet(live.folders.readable, id) || (owner && inSet(live.folders.gone, id));
    }
    case 'v': {
      // A job file. Its owner: while they hold the division (the vault's
      // gate is holding it, and inside it a file is readable, gone or in the
      // trash, and gone counts as met). Anyone else: also the file still
      // there and not in the trash, which only P4's check gives.
      // A job file's id is text and may itself hold a colon.
      const fileId = p.slice(2).join(':');
      if (p.length < 3 || !isDivisionKey(p[1]) || !fileId) return false;
      if (!vaultOf().divisionsFor(R, [p[1]]).length) return false;
      return owner || inSet(live && live.files, `${p[1]}:${fileId}`);
    }
    default:
      // thr:, seed:, file: (written later), the markers, anything unknown.
      return false;
  }
}

/** Whether a message's key list makes it tracked: sources_recorded, and a ledger version on LEDGER_VERSIONS. */
function isTracked(m) {
  if (!m || m.sourcesRecorded !== true) return false;
  return (m.keys || []).some(k => k && k.ref === 'ver' && /^ver:\d{1,6}$/.test(k.key)
    && LEDGER_VERSIONS.includes(Number(k.key.slice(MARKERS.ver.length))));
}
const isMarker = key => key.startsWith(MARKERS.inhref) || key.startsWith(MARKERS.ver);

/**
 * The keys statement's rows (one per message and key, a message with no key
 * once with a NULL key) as messages in id order: { id, role, turnNo,
 * sourcesRecorded, accessMark, keys: [{ ref, key, detail: { fields, parts } }] }.
 * A row without a whole-number id is skipped.
 */
function groupRows(rows) {
  const by = new Map();
  for (const r of rows || []) {
    const id = r && r.id != null ? idOf(r.id) : null;
    if (id == null) continue;
    if (!by.has(id)) {
      const turn = r.turn_no == null ? null : Number(r.turn_no);
      by.set(id, { id, role: r.role === 'user' ? 'user' : r.role === 'assistant' ? 'assistant' : String(r.role || ''),
        turnNo: Number.isSafeInteger(turn) ? turn : null, sourcesRecorded: r.sources_recorded === true,
        accessMark: isStr(r.access_mark) ? r.access_mark : null, keys: [] });
    }
    if (isStr(r.source_key) && isStr(r.ref)) {
      const detail = {};
      for (const k of ['fields', 'parts']) {
        let v = r[k];
        if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
        if (Array.isArray(v)) detail[k] = v;
      }
      by.get(id).keys.push({ ref: r.ref, key: r.source_key, detail });
    }
  }
  return [...by.values()].sort((a, b) => a.id - b.id);
}

/**
 * The walk over a whole conversation, in id order, as one reader now:
 *   - questions are never withheld from their owner;
 *   - a tracked answer is withheld when one of its own keys, or one of its
 *     question's attachments (ref a), is not met; or when an earlier answer
 *     it was given (inhref:) is withheld or is not there;
 *   - an untracked answer is withheld when any answer before it is: it may
 *     repeat anything it was given (one from before the ledger, before any
 *     answer is withheld, is shown);
 *   - for its owner, an untracked answer that carries an access mark (a
 *     preview, the one fallback write, a version no longer trusted) is also
 *     withheld unless the owner's access mark now (`checks.mark`) is the
 *     same as then: it may hold anything that access gave, and the mark
 *     cannot tell a loss from a gain;
 *   - for anyone else, an untracked answer is always withheld.
 * `checks`: { owner, live, mark } for meets and the marks. Throws when a
 * check cannot be made.
 * → { withheld: Set, ids: Set, tracked }
 */
function judgeThread(messages, R, checks = {}) {
  const msgs = (messages || []).slice().sort((a, b) => a.id - b.id);
  const opts = { owner: Boolean(checks.owner), live: checks.live || null };
  const ids = new Set(msgs.map(m => m.id));
  const withheld = new Set();
  const firstTracked = msgs.findIndex(isTracked);
  const answers = new Set(msgs.filter(m => m.role === 'assistant').map(m => m.id));
  const questionByTurn = new Map();
  for (const m of msgs) if (m.role === 'user' && m.turnNo != null && !questionByTurn.has(m.turnNo)) questionByTurn.set(m.turnNo, m);
  let anyWithheld = false;
  let lastQuestion = null;
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === 'user') { lastQuestion = m; continue; }
    if (m.role !== 'assistant') continue;
    let out = false;
    if (!isTracked(m)) {
      if (!opts.owner) out = true;
      else if (m.accessMark != null) out = anyWithheld || !isStr(checks.mark) || m.accessMark !== checks.mark;
      else out = anyWithheld;
    } else {
      const q = (m.turnNo != null && questionByTurn.get(m.turnNo)) || lastQuestion;
      const own = m.keys.filter(k => !isMarker(k.key));
      const attached = q && isTracked(q) ? q.keys.filter(k => k.ref === 'a' && !isMarker(k.key)) : [];
      const refs = m.keys.filter(k => k.key.startsWith(MARKERS.inhref)).map(k => idOf(k.key.slice(MARKERS.inhref.length)));
      out = refs.some(id => id == null || id >= m.id || !answers.has(id) || withheld.has(id))
        || own.some(k => !meets(k, R, opts))
        || attached.some(k => !meets(k, R, opts));
    }
    if (out) { withheld.add(m.id); anyWithheld = true; }
  }
  return { withheld, ids, tracked: firstTracked >= 0 || msgs.some(m => m.accessMark != null) };
}

/**
 * The live checks a set of messages needs, batched: one statement for the
 * library's folders, one for its documents, one for which of them are gone
 * (the owner's exemption). None at all when no key names a library document
 * or folder. Job files need no statement for the owner (meets, v:).
 * → { docs: { readable, gone }, folders: { readable, gone } }
 */
async function liveChecks(sql, R, messages, { owner = false } = {}) {
  const docs = new Set(), folders = new Set();
  for (const m of messages || []) {
    if (!isTracked(m)) continue;
    for (const k of m.keys) {
      const p = k.key.split(':');
      if (p.length !== 2) continue;
      const id = idOf(p[1]);
      if (id == null) continue;
      if (p[0] === 'doc') docs.add(id);
      else if (p[0] === 'lfold') folders.add(id);
    }
  }
  const out = { docs: { readable: new Set(), gone: new Set() }, folders: { readable: new Set(), gone: new Set() } };
  if (!docs.size && !folders.size) return out;
  const library = libraryOf();
  const s0 = library.libraryScope(R);
  if (s0) {
    const s = await library.withFolders(sql, s0);
    for (const id of folders) if (s.folders.readable.has(id)) out.folders.readable.add(id);
    if (docs.size) for (const row of await library.readableRows(sql, s, [...docs])) out.docs.readable.add(Number(row.id));
  }
  if (owner) {
    const ask = { docs: [...docs].filter(id => !out.docs.readable.has(id)), folders: [...folders].filter(id => !out.folders.readable.has(id)) };
    if (ask.docs.length || ask.folders.length) {
      // A login with no library now still learns which of its ids are gone.
      const gone = await library.goneIds(sql, s0 || { companyCode: String(R.companyCode || '').toUpperCase() }, ask);
      for (const id of gone.docs) out.docs.gone.add(id);
      for (const id of gone.folders) out.folders.gone.add(id);
    }
  }
  return out;
}

/**
 * One owner's conversation, judged as they are now: ONE statement reads the
 * keys and access mark of every message (never a word of content), joined
 * back to the owner check, then the batched live checks (none when no key
 * names the library), then the walk, with the owner's access mark now.
 * Throws when any of it cannot be done; the caller says the conversation
 * could not be checked, never that access was lost.
 * → { withheld: Set, ids: Set, tracked }
 */
async function ownerVerdict(sql, authz, threadId) {
  const rows = await sql`
    SELECT m.id, m.role, m.turn_no, m.sources_recorded, m.access_mark,
           s.ref, s.source_key, s.detail->'fields' AS fields, s.detail->'parts' AS parts
    FROM mathis_messages m
    JOIN mathis_threads t ON t.id = m.thread_id
    LEFT JOIN mathis_turn_sources s ON s.message_id = m.id
    WHERE m.thread_id = ${threadId}
      AND t.company_code = ${authz.companyCode} AND t.user_id = ${authz.userId}
    ORDER BY m.id, s.ref, s.source_key
  `;
  const messages = groupRows(rows);
  const live = await liveChecks(sql, authz, messages, { owner: true });
  return judgeThread(messages, authz, { owner: true, live, mark: accessMark(authz) });
}

/**
 * How one answer of a judged conversation is shown to its owner:
 * 'withheld', 'shown', or 'unchecked': an answer the keys statement did not
 * see (stored or removed between the two reads), never shown unjudged.
 * Only an answer with no id at all (none was read) follows the
 * conversation: unchecked once it has tracked messages.
 */
function answerState(verdict, id) {
  const n = idOf(id);
  if (n != null && verdict.withheld.has(n)) return 'withheld';
  if (n != null && verdict.ids.has(n)) return 'shown';
  if (n != null) return 'unchecked';
  return verdict.tracked ? 'unchecked' : 'shown';
}

module.exports = {
  LEDGER_VERSION,
  LEDGER_VERSIONS,
  MARKERS,
  USED_EMPTY_OK,
  DIVISION_WORDS,
  UNSCANNED_LABELS,
  DIGEST_PARTS,
  TOOL_KEYS,
  LEVEL_SHAPED_FIGURES,
  emptyOk,
  heldThen,
  divKey,
  divKeys,
  onlyKey,
  safeKeys,
  mergeKeys,
  divisionsNamed,
  scanDivisions,
  partsOf,
  slicePartsOf,
  partRuleMet,
  viewOf,
  rollupViewOf,
  normalisedInput,
  queryKeys,
  engineKeys,
  vaultKeys,
  browseKeys,
  keysFor,
  declares,
  acceptUsed,
  tracksHere,
  newLedger,
  accessMark,
  cleanText,
  refusedByDatabase,
  cardKeys,
  planSetsKeys,
  planReadKeys,
  PLAN_COMPARE_FIELDS,
  planCompareKeys,
  writeTurn,
  // reading it back (PR 3)
  WITHHELD_TEXT,
  REPLAY_WITHHELD,
  REPLAY_UNCHECKED,
  ALIASES,
  SHARE_FLOOR,
  SLICE_PARTS,
  meets,
  isTracked,
  groupRows,
  judgeThread,
  liveChecks,
  ownerVerdict,
  answerState,
  _test,
};
