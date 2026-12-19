'use strict';
/**
 * Job money that a save below level 3 does not change.
 *
 * Two kinds of stored job money travel back whole from the job pages, at every
 * level: a job's bid lines carry their prices (a whole-job save, and a bid
 * line's own save, send the line as the page read it), and Cost Tracking's
 * rows carry their bid figures (a level 1 or 2 who sets a job Complete saves
 * every row from the page's copy). Setting job money is admin and level 3
 * (mayPriceBid in api/lib/auth.js). So a save from anyone else, or from a page
 * that says it draws no job money (the request body's `costFree: true`), keeps
 * the money as stored; and a save below level 3 that does not say so — a tab
 * opened before the pages drew no money, a login moved down since its page
 * loaded, a script — is refused where it would change stored money, never
 * stored with the money silently dropped (api/data/[key].js, api/bid-items.js).
 *
 * Pure functions: no database. api/data/[key].js runs them under a
 * compare-and-set, so the stored copy they are handed is the one written over.
 */

const { stable } = require('./wipe-guard');
// The keys of a Cost Tracking row sent below level 3.
const { COST_ROW_SHOWN_KEYS, costRowShown } = require('./money-redact');

// A bid line's price, under every name the pages have kept it by: the pages
// read and write `unit_cost`; Mathis (api/lib/mathis-data/jobs.js) and the
// bid mirror (api/lib/sync-normalized.js) read the older ones too.
const PRICE_KEYS = Object.freeze(['unit_cost', 'unitCost', 'bid_item_cost', 'bidItemCost']);

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// A price as a number, as Mathis reads one ("$1,250.00" is 1250); blank,
// null, junk and 0 are all no price.
function amount(v) {
  if (v === undefined || v === null || v === '' || typeof v === 'boolean' || typeof v === 'object') return 0;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

/** The line's price: the first of its price keys that holds one, as a number (junk is 0); null where none does. */
function priceOf(line) {
  if (!isObj(line)) return null;
  for (const k of PRICE_KEYS) {
    const v = line[k];
    if (v === undefined || v === null || v === '') continue;
    return amount(v);
  }
  return null;
}

// Each price key's amount, in PRICE_KEYS order: two lines carry the same money
// when these match ("5.00" is 5, and 0 is blank).
const priceVector = line => PRICE_KEYS.map(k => (isObj(line) ? amount(line[k]) : 0));
const samePrice = (a, b) => {
  const x = priceVector(a), y = priceVector(b);
  return x.every((v, i) => Math.abs(v - y[i]) <= 1e-9);
};
const hasPrice = line => priceVector(line).some(v => Math.abs(v) > 1e-9);
const priceSig = line => priceVector(line).map(v => String(Math.round(v * 1e6) / 1e6)).join('|');

/** The price keys a line holds, exactly as it holds them. */
function pricesOf(line) {
  const out = {};
  if (isObj(line)) for (const k of PRICE_KEYS) if (has(line, k)) out[k] = line[k];
  return out;
}

// A line's id, where it has one that can name it: not blank.
const idOf = line => (isObj(line) && line.id !== undefined && line.id !== null && String(line.id) !== '') ? String(line.id) : null;

// The sent line with the stored line's price keys, exactly as stored: any
// price key the sent line carries goes, a tampered alias with it.
function withStoredPrices(sentLine, storedLine) {
  const out = Object.assign({}, sentLine);
  for (const k of PRICE_KEYS) delete out[k];
  return Object.assign(out, pricesOf(storedLine));
}

// What a price is the price of: the codes it is for, and the unit it is per.
// Moving a priced line to other codes, or to another unit, moves its price
// with it — swap the codes of two priced lines and each code is priced as the
// other was — so on a priced line they are set where prices are: admin and
// level 3. Turf level 2 names and measures the lines it adds, which have none.
const PRICED_LINE_KEYS = Object.freeze(['cost_code', 'sub_code', 'unit']);
// What a caller who may not change bid lines at all (mayEditBid: Paving,
// Kiewit and Mansio below level 3, Turf level 1 and sales) does not change on
// a line its whole save sends back: no page of theirs edits these, so a
// difference is a copy older than the stored line, or a script. A line's
// completion (the Schedule's Mark Complete) and its dates are theirs to send.
const LINE_KEYS_KEPT = Object.freeze(['cost_code', 'sub_code', 'description', 'unit', 'quantity', 'change_orders']);

const sameText = (a, b) => String(a ?? '') === String(b ?? '');
/** Whether `sent` names a priced `stored` line's codes or unit otherwise ("" and none are the same). */
function movesPricedLine(sent, stored) {
  return hasPrice(stored) && PRICED_LINE_KEYS.some(k => !sameText(isObj(sent) ? sent[k] : undefined, stored[k]));
}
// `keys` of the line exactly as stored: held where it holds them, gone where it does not.
function withStored(line, storedLine, keys) {
  for (const k of keys) { if (has(storedLine, k)) line[k] = storedLine[k]; else delete line[k]; }
  return line;
}
// A matched line, saved by a caller who may not set prices.
function keptLine(sentLine, storedLine, mayEditBid) {
  const out = withStoredPrices(sentLine, storedLine);
  if (!mayEditBid) return withStored(out, storedLine, LINE_KEYS_KEPT);
  return hasPrice(storedLine) ? withStored(out, storedLine, PRICED_LINE_KEYS) : out;
}
// A line the server did not hold, added below level 3: no price.
function unpriced(sentLine) {
  const out = Object.assign({}, sentLine);
  for (const k of PRICE_KEYS) delete out[k];
  out.unit_cost = '';
  return out;
}

/**
 * keepBid(sent, stored, { mayPrice, mayEditBid, costFree })
 *   -> { value, refuse, stalePrices }
 *
 * sent: the job record the save carries. stored: the record as stored (null
 * where there is none). mayPrice: the caller may set job money in the job's
 * division (mayPriceBid); mayEditBid: may change its bid lines at all (Turf
 * level 2 can, below level 3); costFree: the request said its page draws no
 * job money.
 *
 * A caller who may set prices, on a page that draws them, gets `sent` back
 * untouched. Anyone else:
 *   - no stored record: the record as sent, unless the caller is below level
 *     3 and its bid has prices (refuse 'insert-priced');
 *   - a record sent with no bid: the stored bid is kept;
 *   - a record sent with no bid, over a priced one, that changes the split by
 *     year: refused 'stale-years' (the prices it was worked out from cannot
 *     be checked);
 *   - a sent line is matched to a stored one only by an id that is not blank
 *     and that one stored line alone has. It takes the sent fields with the
 *     stored price keys, exactly as stored; on a priced line, its codes and
 *     unit as stored too (PRICED_LINE_KEYS). A caller who may not change bid
 *     lines at all takes its codes, description, unit, quantity and change
 *     orders as stored on every line (LINE_KEYS_KEPT);
 *   - stored lines with no id, lines whose id two stored lines share, and
 *     entries that are not lines are kept whole, as stored (the sent copies of
 *     them only say where they go);
 *   - a sent line the server does not hold: added with no price where the
 *     caller may edit the bid, not added where it may not (a line deleted
 *     since that page read the job);
 *   - a stored line the save leaves out: kept if it has a price; one without
 *     is removed only by a caller who may edit the bid. Kept lines go after
 *     the sent ones, in stored order;
 *   - refused 'price' where the request did not say its page draws no money,
 *     the caller is below level 3, and the save would change stored money;
 *     'priced-line' where such a caller, who may change bid lines (Turf level
 *     2), would move a priced line to other codes or another unit;
 *   - refused 'stale-years' where the page's copy of the prices is not what is
 *     stored and the save changes the split by year, worked out from them.
 *
 * `stalePrices`: the money the save carries is not what is stored.
 */
function keepBid(sent, stored, opts) {
  const { mayPrice, mayEditBid, costFree } = opts || {};
  if (!costFree && mayPrice) return { value: sent, refuse: null, stalePrices: false };

  // No record: a caller below level 3 does not create a job whose bid has
  // prices.
  if (!isObj(stored)) {
    const lines = isObj(sent) && Array.isArray(sent.bidItems) ? sent.bidItems : [];
    if (!mayPrice && lines.some(hasPrice)) return { value: null, refuse: 'insert-priced', stalePrices: false };
    return { value: sent, refuse: null, stalePrices: false };
  }
  const sb = Array.isArray(stored.bidItems) ? stored.bidItems : [];

  // Not a record at all: nothing of the stored bid could be kept in it.
  if (!isObj(sent)) {
    return sb.some(hasPrice)
      ? { value: null, refuse: 'price', stalePrices: true }
      : { value: sent, refuse: null, stalePrices: false };
  }
  // A record with no bid keeps the stored one. Its split by year is worked
  // out from prices it does not carry, so where the stored bid has prices a
  // change to the split is refused, as one from a stale copy of them is.
  if (!Array.isArray(sent.bidItems)) {
    if (sb.some(hasPrice) && stable(sent['contract-years'] ?? null) !== stable(stored['contract-years'] ?? null)) {
      return { value: null, refuse: 'stale-years', stalePrices: true };
    }
    return { value: Array.isArray(stored.bidItems) ? Object.assign({}, sent, { bidItems: stored.bidItems }) : sent, refuse: null, stalePrices: false };
  }
  const sentBid = sent.bidItems;

  // Stored lines an id names alone.
  const count = new Map();
  sb.forEach(t => { const id = idOf(t); if (id !== null) count.set(id, (count.get(id) || 0) + 1); });
  const byId = new Map();
  sb.forEach((t, i) => { const id = idOf(t); if (id !== null && count.get(id) === 1) byId.set(id, i); });
  const unmatchable = [];   // stored indexes kept whole
  sb.forEach((t, i) => { const id = idOf(t); if (id === null || count.get(id) > 1) unmatchable.push(i); });

  // What the save does to each sent line, and whether the money it carries
  // differs from what is stored.
  let moneyDiffers = false;
  let movesPriced = false;  // a priced line sent with other codes or another unit
  const plan = [];          // { kind: 'match', s, i } | { kind: 'new', s } | { kind: 'slot' }
  const seen = new Set();   // ids taken, matched or new
  const sentUnmatchable = [];
  sentBid.forEach(s => {
    const id = idOf(s);
    if (id === null || (count.get(id) || 0) > 1) {
      plan.push({ kind: 'slot' });
      sentUnmatchable.push(s);
      return;
    }
    if (seen.has(id)) {
      // A second sent line with an id already taken: not stored twice.
      if (hasPrice(s)) moneyDiffers = true;
      return;
    }
    seen.add(id);
    if (byId.has(id)) {
      const i = byId.get(id);
      if (!samePrice(s, sb[i])) moneyDiffers = true;
      if (mayEditBid && movesPricedLine(s, sb[i])) movesPriced = true;
      plan.push({ kind: 'match', s, i });
    } else {
      if (hasPrice(s)) moneyDiffers = true;
      plan.push({ kind: 'new', s });
    }
  });
  // A stored priced line the save leaves out.
  byId.forEach((i, id) => { if (!seen.has(id) && hasPrice(sb[i])) moneyDiffers = true; });
  // Lines kept whole: the money of the sent copies against the stored.
  const priced = lines => lines.filter(hasPrice).map(priceSig).sort().join(',');
  if (priced(sentUnmatchable) !== priced(unmatchable.map(i => sb[i]))) moneyDiffers = true;

  if (!mayPrice && !costFree && moneyDiffers) return { value: null, refuse: 'price', stalePrices: true };
  if (!mayPrice && !costFree && movesPriced) return { value: null, refuse: 'priced-line', stalePrices: false };
  if (moneyDiffers && stable(sent['contract-years'] ?? null) !== stable(stored['contract-years'] ?? null)) {
    return { value: null, refuse: 'stale-years', stalePrices: true };
  }

  const out = [];
  const placed = new Set();
  let next = 0;
  plan.forEach(p => {
    if (p.kind === 'match') { out.push(keptLine(p.s, sb[p.i], mayEditBid)); placed.add(p.i); }
    else if (p.kind === 'new') { if (mayEditBid) out.push(unpriced(p.s)); }
    else if (next < unmatchable.length) { const i = unmatchable[next++]; out.push(sb[i]); placed.add(i); }
  });
  sb.forEach((t, i) => {
    if (placed.has(i)) return;
    const id = idOf(t);
    if (id === null || count.get(id) > 1) { out.push(t); return; }   // kept whole, as stored
    if (seen.has(id)) return;
    if (hasPrice(t) || !mayEditBid) out.push(t);                      // left out: kept
    // else: an unpriced line removed by a caller who may edit the bid
  });
  return { value: Object.assign({}, sent, { bidItems: out }), refuse: null, stalePrices: moneyDiffers };
}

// ── Daily Tracking rows a job record still carries ───────────────────────
// Before each Daily Tracking row was stored as a row of its own, a job's rows
// lived in its record (`dailyRows`). A page moves them out when it loads the
// job: it posts them, and saves the record without them. The server prices
// such a row from the record it is in (api/lib/daily-money.js, rule 1), so
// those rows carry the money they were entered with, which below level 3 is
// not the caller's to set. A save below level 3 keeps the rows the stored
// record carries, exactly as stored, where the record it sends still lists
// them (by id), and adds none: a record sent without them lets them go, as
// the move does.

/** The record `sent` with `dailyRows` as kept from `stored` (null where there is none). */
function keepCarriedRows(sent, stored) {
  if (!isObj(sent) || !has(sent, 'dailyRows')) return sent;
  const listed = new Set((Array.isArray(sent.dailyRows) ? sent.dailyRows : [])
    .map(r => (isObj(r) && r.id !== undefined && r.id !== null ? String(r.id) : null)).filter(id => id !== null));
  const was = isObj(stored) && Array.isArray(stored.dailyRows) ? stored.dailyRows : [];
  const kept = was.filter(r => isObj(r) && r.id !== undefined && r.id !== null && listed.has(String(r.id)));
  return Object.assign({}, sent, { dailyRows: kept });
}

// ── Cost Tracking's rows (fct_*cost_rows) ───────────────────────────────
// Below level 3 a save of them changes only a row's `status` (a job set
// Complete completes its rows): every other field, every row the save leaves
// out and the row order are kept as stored, and a row the server does not
// hold is not added.

const withoutStatus = r => {
  if (!isObj(r)) return r;
  const { status, ...rest } = r;   // eslint-disable-line no-unused-vars
  return rest;
};
function indexRows(rows) {
  const n = new Map();
  rows.forEach(r => { const id = idOf(r); if (id !== null) n.set(id, (n.get(id) || 0) + 1); });
  const byId = new Map();
  const rest = [];
  rows.forEach(r => { const id = idOf(r); if (id !== null && n.get(id) === 1) byId.set(id, r); else rest.push(r); });
  return { byId, rest };
}

/** Whether a save of the rows changes anything but their status: rows matched by id, in any order. */
function changesBeyondStatus(sent, stored) {
  if (!Array.isArray(sent) || !Array.isArray(stored)) return stable(sent ?? null) !== stable(stored ?? null);
  const a = indexRows(sent), b = indexRows(stored);
  if (a.byId.size !== b.byId.size) return true;
  for (const [id, row] of b.byId) {
    if (!a.byId.has(id)) return true;
    if (stable(withoutStatus(a.byId.get(id))) !== stable(withoutStatus(row))) return true;
  }
  const rest = list => list.map(r => stable(withoutStatus(r))).sort().join('\u0001');
  return rest(a.rest) !== rest(b.rest);
}

// A row as a caller below level 3 is sent it (api/lib/money-redact.js
// costRowShown): its id, codes and status, and no other key. Saved back, it
// is matched by those, since what it was bid at is not on it.
const isShownRow = r => isObj(r) && Object.keys(r).every(k => COST_ROW_SHOWN_KEYS.includes(k));

/**
 * The stored rows, in stored order, each with the status the save gives it:
 * the sent row of its id; or, for a row no id names alone (none, or one two
 * stored rows share), the sent row holding the same apart from its status,
 * where the save holds as many rows with that content as are stored (paired
 * in order). A level 1 or 2 who sets a job Complete completes those rows too.
 * A sent row as below level 3 reads it (isShownRow) holds the same as a
 * stored row whose id and codes it holds.
 */
function keepCostRows(sent, stored) {
  if (!Array.isArray(stored)) return sent;
  const sentRows = Array.isArray(sent) ? sent : [];
  const a = indexRows(sentRows);
  const b = indexRows(stored);
  const content = r => 'all ' + stable(withoutStatus(r) ?? null);
  const shown = r => 'shown ' + stable(withoutStatus(costRowShown(r)) ?? null);
  const byIdAlone = r => { const id = idOf(r); return id !== null && b.byId.has(id); };
  // The rows left to match by content: the sent ones in order, the stored
  // counted, under both what they hold and what is shown of them.
  const sentLeft = new Map(), storedLeft = new Map(), taken = new Map();
  sentRows.forEach(r => {
    if (byIdAlone(r)) return;
    const k = isShownRow(r) ? shown(r) : content(r);
    if (!sentLeft.has(k)) sentLeft.set(k, []);
    sentLeft.get(k).push(r);
  });
  stored.forEach(t => {
    if (byIdAlone(t)) return;
    for (const k of new Set([content(t), shown(t)])) storedLeft.set(k, (storedLeft.get(k) || 0) + 1);
  });
  return stored.map(t => {
    let s;
    if (byIdAlone(t)) s = a.byId.get(idOf(t));
    else {
      for (const k of [content(t), shown(t)]) {
        const list = sentLeft.get(k);
        if (list && list.length === storedLeft.get(k)) { const n = taken.get(k) || 0; s = list[n]; taken.set(k, n + 1); break; }
      }
    }
    if (!isObj(t) || !isObj(s) || !has(s, 'status') || s.status === t.status) return t;
    return Object.assign({}, t, { status: s.status });
  });
}

// ── What the caller is told ─────────────────────────────────────────────
// 'Reload' is what the pages show as not kept (apiPut, _doBidItemPut), so the
// banner says to make the change again; 'Refused' as kept on the page.
const REFUSALS = Object.freeze({
  price: Object.freeze({
    status: 409, error: 'Reload',
    detail: 'This save would change or remove a bid price, which only level 3 and admin can do, so nothing was saved. '
      + 'If you changed no price, the job changed since this page read it. Reload the page, then make the change again.',
  }),
  'priced-line': Object.freeze({
    status: 409, error: 'Reload',
    detail: 'This save would change the cost code, sub code or unit of a line that has a price, which only level 3 and admin can do, so nothing was saved. '
      + 'If you changed none of them, the job changed since this page read it. Reload the page, then make the change again.',
  }),
  'stale-years': Object.freeze({
    status: 409, error: 'Reload',
    detail: 'Bid prices on this job changed since this page read it, and the split by year is worked out from them, '
      + 'so nothing was saved. Reload the page, then make the change again.',
  }),
  'insert-priced': Object.freeze({
    status: 409, error: 'Refused',
    detail: 'This job has no record on the server yet, and only level 3 or admin can save a job whose bid has prices, '
      + 'so it was not saved.',
  }),
  'cost-rows': Object.freeze({
    status: 409, error: 'Reload',
    detail: 'This save would change Cost Tracking\'s bid figures, which only level 3 and admin can do, so nothing was saved. '
      + 'If you changed none, the cost rows changed since this page read them. Reload the page, then make the change again.',
  }),
  // The banner adds that the edits are kept on the page: a whole save sends
  // them again with the next change.
  busy: Object.freeze({
    status: 503, error: 'Unavailable',
    detail: 'Others were saving this job at the same moment, so this change was not saved yet. It goes with your next change to the job.',
  }),
  // Not so for the cost rows: below level 3 they are saved only when a job is
  // set Complete, and the page then holds its rows Complete, so nothing would
  // send the change again. It has to be made again.
  'busy-rows': Object.freeze({
    status: 409, error: 'Reload',
    detail: 'Others were saving the cost rows at the same moment, so this change was not saved. Reload the page, then make the change again.',
  }),
});

const logText = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, max);

/** Answer a refusal (`kind`, one of REFUSALS) for `what` (a key, a line), logged with who sent it. */
function refuseMoney(res, kind, who, what) {
  const r = REFUSALS[kind];
  try {
    const user = who && (who.username || who.userId);
    console.warn(`[job-money] refused ${kind}: ${logText(what, 160)} — user ${logText(user, 80) || 'unknown'}`
      + `${who && who.companyCode ? ` (${logText(who.companyCode, 40)})` : ''}`);
  } catch { /* the log is not what the caller waits for */ }
  return res.status(r.status).json({ error: r.error, detail: r.detail });
}

module.exports = {
  PRICE_KEYS, priceOf, pricesOf, hasPrice, samePrice,
  PRICED_LINE_KEYS, LINE_KEYS_KEPT, movesPricedLine,
  keepBid, keepCarriedRows, keepCostRows, changesBeyondStatus,
  REFUSALS, refuseMoney,
};
