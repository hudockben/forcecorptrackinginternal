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
// The keys of a Cost Tracking row sent below level 3, and those of a job's
// record the sales level is not sent.
const { COST_ROW_SHOWN_KEYS, costRowShown, SALES_HIDDEN_JOB_KEYS, SALES_CARD_JOB_KEYS, SALES_COPY_MARKER,
  SALES_NET_CO_ID, SCHEDULE_PM_MARKER } = require('./money-redact');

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
// The quantity and change orders a line is weighed at in percent complete
// below level 3 (api/lib/money-redact.js weighedLine): where a save that keeps
// the money changes a priced line's quantity or change orders, the ones it
// had, so the weights do not move with what that caller sets (which would say
// what one line's price is next to another's). Kept from then on, through
// every such save; never taken from one. A level 3 or admin save sends the
// line as its page holds it, and the job pages drop it where level 3 or admin
// sets the quantity or a change order.
const BASIS_KEY = 'pctBasis';
const WEIGHED_KEYS = Object.freeze(['quantity', 'change_orders']);
function withBasis(out, storedLine) {
  delete out[BASIS_KEY];
  if (isObj(storedLine[BASIS_KEY])) out[BASIS_KEY] = storedLine[BASIS_KEY];
  else if (hasPrice(storedLine) && WEIGHED_KEYS.some(k => stable(has(out, k) ? out[k] : null) !== stable(has(storedLine, k) ? storedLine[k] : null))) {
    out[BASIS_KEY] = {
      quantity: has(storedLine, 'quantity') ? storedLine.quantity : null,
      change_orders: Array.isArray(storedLine.change_orders) ? storedLine.change_orders : [],
    };
  }
  return out;
}
/** The bid lines without a weighing basis sent with them: the same array where none has one. */
function linesWithoutBasis(lines) {
  if (!Array.isArray(lines) || !lines.some(l => isObj(l) && has(l, BASIS_KEY))) return lines;
  return lines.map(l => {
    if (!isObj(l) || !has(l, BASIS_KEY)) return l;
    const out = Object.assign({}, l);
    delete out[BASIS_KEY];
    return out;
  });
}
// A matched line, saved by a caller who may not set prices.
function keptLine(sentLine, storedLine, mayEditBid) {
  const out = withStoredPrices(sentLine, storedLine);
  if (!mayEditBid) withStored(out, storedLine, LINE_KEYS_KEPT);
  else if (hasPrice(storedLine)) withStored(out, storedLine, PRICED_LINE_KEYS);
  return withBasis(out, storedLine);
}
// A line the server did not hold, added below level 3: no price.
function unpriced(sentLine) {
  const out = Object.assign({}, sentLine);
  for (const k of PRICE_KEYS) delete out[k];
  delete out[BASIS_KEY];
  out.unit_cost = '';
  return out;
}

// ── What a bid line is read with in place of its price ──────────────────
// Below level 3 a line is to be read without its price keys, and with two
// markers in their place: `priced` (it has a price: the bid view locks it as
// it locks a priced line) and `pctWeight` (its share of the bid, for percent
// complete). They are the server's reading of the stored prices, never part
// of the job: taken off every line before a job is stored, at every level. A
// save of a job with no record yet that says a line was read priced is one
// whose prices were left out of it. And a save whose bid carries them is a
// copy read without its prices, whoever sends it (a login moved up keeps the
// copy it read, and a page saves its own copy again as it loads): its money
// is kept as stored, as for a save below level 3 (api/data/[key].js,
// api/bid-items.js), never stored without its prices.
const READ_MARKERS = Object.freeze(['priced', 'pctWeight']);
const readAsPriced = line => isObj(line) && line.priced === true;
/** Whether a bid line carries a read marker. */
const hasReadMarker = line => isObj(line) && READ_MARKERS.some(k => has(line, k));
/** Whether a job record's bid carries a read marker: a copy read without its prices. */
const carriesReadMarkers = record => isObj(record) && Array.isArray(record.bidItems) && record.bidItems.some(hasReadMarker);

/** The bid lines without the read markers: the same array where none has one. */
function linesWithoutReadMarkers(lines) {
  if (!Array.isArray(lines) || !lines.some(hasReadMarker)) return lines;
  return lines.map(l => {
    if (!hasReadMarker(l)) return l;
    const out = Object.assign({}, l);
    for (const k of READ_MARKERS) delete out[k];
    return out;
  });
}
/** The job record without the read markers on its bid lines: the same record where none has one. */
function withoutReadMarkers(record) {
  if (!isObj(record) || !Array.isArray(record.bidItems)) return record;
  const lines = linesWithoutReadMarkers(record.bidItems);
  return lines === record.bidItems ? record : Object.assign({}, record, { bidItems: lines });
}

// ── The split by year ───────────────────────────────────────────────────
// A job's contract split by year by hand on its card (Turf):
// `contract-years`, { rest: 'YYYY', years: [{ year: 'YYYY', amount, bid }] }.
// Each year listed takes its amount, and its share of the bid budget fixed as
// the amount was set (`bid`); the rest year what is left. The page works each
// `bid` out from the bid's prices (tracker.html cyrSet, cyrAddYear), which are
// not set below level 3, and are to be read there without them: so for a
// keeper (keepBid) the server works them out, from the bid as kept, the
// way the page does over the stored prices: a stale copy of them no longer
// costs the edit. Turf's alone today; the rule does not look at the division.

// A figure to the cent, as the page reads one (parseFloat): null where none.
const cents = v => { const n = parseFloat(v); return Number.isFinite(n) ? Math.round(n * 100) : null; };
const yearOf = y => String(isObj(y) && y.year != null ? y.year : '').trim();

/** What a split divides, as the page's _cyrWhole reads it: the revised amount where there is one. */
function contractOf(record) {
  const p = isObj(record) ? record : {};
  return parseFloat(p['revised-amount']) || parseFloat(p['contract-amount']) || parseFloat(p['contract-value']) || 0;
}
/**
 * A bid line's bid budget, as the job pages work one out (_cyrWhole, and the
 * weight percent complete gives it at level 3, bidGroupPct): its quantity,
 * change orders in, at its `unit_cost`. 0 for what is not a line.
 */
function lineBudget(b) {
  if (!isObj(b)) return 0;
  const qty = (parseFloat(b.quantity) || 0)
    + (Array.isArray(b.change_orders) ? b.change_orders : []).reduce((s, co) => s + (parseFloat(isObj(co) ? co.qty_delta : undefined) || 0), 0);
  return qty * (parseFloat(b.unit_cost) || 0);
}
/** The bid budget a split divides, as _cyrWhole adds it up: each line's (lineBudget). */
function bidBudgetOf(lines) {
  return (Array.isArray(lines) ? lines : []).reduce((s, b) => s + lineBudget(b), 0);
}
/**
 * The page's _homeContractYears (tracker.html), over a split itself: each
 * year's part of `contract` and of `bid`, to the cent, the rest year what is
 * left. null where there is no split, it cannot be read, or there is no
 * contract to split. Else { rest, parts: { 'YYYY': { contract, bid } }, over }.
 */
function splitParts(s, contract, bid) {
  const c = Math.round((Number(contract) || 0) * 100);
  if (!isObj(s) || !c || !Array.isArray(s.years)) return null;
  const rest = String(s.rest == null ? '' : s.rest).trim();
  if (!/^\d{4}$/.test(rest)) return null;
  const b = Math.round((Number(bid) || 0) * 100);
  const parts = {};
  let left = c, leftBid = b;
  for (const y of s.years) {
    const year = y && typeof y === 'object' ? String(y.year == null ? '' : y.year).trim() : '';
    if (!/^\d{4}$/.test(year) || year === rest || parts[year]) return null;
    const a = cents(y.amount) || 0;
    const kept = cents(y.bid);
    const yb = kept !== null ? kept : Math.round(b * a / c);
    parts[year] = { contract: a / 100, bid: yb / 100 };
    left -= a;
    leftBid -= yb;
  }
  parts[rest] = { contract: left / 100, bid: leftBid / 100 };
  return { rest, parts, over: c > 0 ? left < 0 : left > 0 };
}

/**
 * keepYears(sent, stored, keptBid) -> the record `sent` with each year of its
 * split given the bid budget the server works out (a record with no split,
 * or one the page cannot read as a list of years, as sent). `stored`: the
 * record as stored (null where there is none); `keptBid`: the bid lines as
 * the save keeps them. For each year sent, the first that applies:
 *   1. the same year, with the same amount to the cent, as stored: its bid as
 *      stored (a year's bid is fixed when its amount is set);
 *   2. the stored rest year, now listed, with the amount the stored split
 *      leaves it over the saved contract: the bid it leaves it over the kept
 *      bid (a later year added: the year that had the rest keeps what it had);
 *   3. an amount, and a contract to divide: its share of the kept bid budget,
 *      to the cent (a year's amount keyed);
 *   4. else none (''): Home then reads the year's share of the budget.
 * The rest year and everything else as sent.
 */
function keepYears(sent, stored, keptBid) {
  if (!isObj(sent) || !has(sent, 'contract-years')) return sent;
  const split = sent['contract-years'];
  if (!isObj(split) || !Array.isArray(split.years)) return sent;
  const was = isObj(stored) && isObj(stored['contract-years']) && Array.isArray(stored['contract-years'].years)
    ? stored['contract-years'] : null;
  const contract = contractOf(sent);
  const budget = bidBudgetOf(keptBid);
  const wasParts = was ? splitParts(was, contract, budget) : null;
  const years = split.years.map(y => {
    if (!isObj(y)) return y;
    const year = yearOf(y);
    const amount = cents(y.amount);
    const out = Object.assign({}, y);
    const before = was ? was.years.find(x => isObj(x) && yearOf(x) === year) : undefined;
    if (before && cents(before.amount) === amount) {
      if (has(before, 'bid')) out.bid = before.bid; else delete out.bid;
      return out;
    }
    const restPart = wasParts && year === wasParts.rest ? wasParts.parts[year] : null;
    if (restPart && amount !== null && amount === Math.round(restPart.contract * 100)) {
      out.bid = String(restPart.bid);
      return out;
    }
    const a = parseFloat(y.amount);
    out.bid = Number.isFinite(a) && contract ? String(Math.round(budget * a / contract * 100) / 100) : '';
    return out;
  });
  return Object.assign({}, sent, { 'contract-years': Object.assign({}, split, { years }) });
}

/**
 * keepBid(sent, stored, { mayPrice, mayEditBid, costFree })
 *   -> { value, refuse, stalePrices }
 *
 * sent: the job record the save carries. stored: the record as stored (null
 * where there is none). mayPrice: the caller may set job money in the job's
 * division (mayPriceBid); mayEditBid: may change its bid lines at all (Turf
 * level 2 can, below level 3); costFree: the request said its page draws no
 * job money, or the record is a copy read without its prices (its bid
 * carries the READ_MARKERS).
 *
 * A caller who may set prices, on a page that draws them, gets `sent` back
 * untouched. Anyone else:
 *   - no stored record: the record as sent (no weighing basis on its lines),
 *     unless the caller is below level
 *     3 and its bid has prices, or a line it read as priced (`priced: true`,
 *     READ_MARKERS): refuse 'insert-priced'; whoever the caller, one with a
 *     line read as priced and sent without its price: refuse
 *     'insert-read-copy';
 *   - a record sent with no bid: the stored bid is kept;
 *   - a sent line is matched to a stored one only by an id that is not blank
 *     and that one stored line alone has. It takes the sent fields with the
 *     stored price keys, exactly as stored; on a priced line, its codes and
 *     unit as stored too (PRICED_LINE_KEYS). A caller who may not change bid
 *     lines at all takes its codes, description, unit, quantity and change
 *     orders as stored on every line (LINE_KEYS_KEPT). Its weighing basis
 *     (pctBasis, above) as stored; where it has none, is priced, and the
 *     save changes its quantity or change orders, the ones stored;
 *   - stored lines with no id, lines whose id two stored lines share, and
 *     entries that are not lines are kept whole, as stored (the sent copies of
 *     them only say where they go);
 *   - a sent line the server does not hold: added with no price (and no
 *     weighing basis) where the
 *     caller may edit the bid, not added where it may not (a line deleted
 *     since that page read the job);
 *   - a stored line the save leaves out: kept if it has a price; one without
 *     is removed only by a caller who may edit the bid. Kept lines go after
 *     the sent ones, in stored order;
 *   - refused 'price' where the request did not say its page draws no money,
 *     the caller is below level 3, and the save would change stored money;
 *     'priced-line' where such a caller, who may change bid lines (Turf level
 *     2), would move a priced line to other codes or another unit;
 *   - the split by year (`contract-years`) as sent, each year's bid budget
 *     the server's (keepYears above), worked out from the bid as kept: the
 *     prices it is worked out from are not this caller's to set, and its
 *     page's copy of them may be stale or left out.
 *
 * `stalePrices`: the money the save carries is not what is stored.
 */
function keepBid(sent, stored, opts) {
  const { mayPrice, mayEditBid, costFree } = opts || {};
  if (!costFree && mayPrice) return { value: sent, refuse: null, stalePrices: false };

  // No record: a caller below level 3 does not create a job whose bid has
  // prices, and no one creates one with a line read priced and sent without
  // its price.
  if (!isObj(stored)) {
    const lines = isObj(sent) && Array.isArray(sent.bidItems) ? sent.bidItems : [];
    if (!mayPrice && lines.some(l => hasPrice(l) || readAsPriced(l))) return { value: null, refuse: 'insert-priced', stalePrices: false };
    if (lines.some(l => readAsPriced(l) && !hasPrice(l))) return { value: null, refuse: 'insert-read-copy', stalePrices: false };
    const made = Array.isArray(sent && sent.bidItems) && linesWithoutBasis(lines) !== lines
      ? Object.assign({}, sent, { bidItems: linesWithoutBasis(lines) }) : sent;
    return { value: keepYears(made, null, lines), refuse: null, stalePrices: false };
  }
  const sb = Array.isArray(stored.bidItems) ? stored.bidItems : [];

  // Not a record at all: nothing of the stored bid could be kept in it.
  if (!isObj(sent)) {
    return sb.some(hasPrice)
      ? { value: null, refuse: 'price', stalePrices: true }
      : { value: sent, refuse: null, stalePrices: false };
  }
  // A record with no bid keeps the stored one, and its split by year is
  // worked out from it.
  if (!Array.isArray(sent.bidItems)) {
    const value = Array.isArray(stored.bidItems) ? Object.assign({}, sent, { bidItems: stored.bidItems }) : sent;
    return { value: keepYears(value, stored, sb), refuse: null, stalePrices: false };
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
  return { value: keepYears(Object.assign({}, sent, { bidItems: out }), stored, out), refuse: null, stalePrices: moneyDiffers };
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

// ── A job's contract and invoices, saved by the sales level ─────────────
// The sales level is sent a job's record without its contract, change
// orders, invoices and retention (money-redact.js salesJobShown), and a page
// saves back the whole record it holds: the record it loads, moving out the
// Daily Tracking rows it still carries, or putting back one it found missing.
// So a sales save takes none of them from what it sends: each is kept exactly
// as stored, whether the save leaves it out, sends it blank or 0, or sends a
// copy read before this rule (an older tab's). Never refused for it: such a
// save is the page's own, and its other changes land. And so is a save of a
// copy read by the sales level (it carries SALES_COPY_MARKER), whoever sends
// it: a tab opened as sales, its login moved up since, saves its own copy
// again as it loads, and keeps it in the browser's storage. The marker is
// never stored (withoutSalesMarker).
// Where a sales login's save sent one of them (salesKeysChanged), the answer
// names it whatever its value, and the job pages say so: a tab opened at level
// 1 or 2, its login moved down to sales since, still offers the job card, and
// a change made there is not stored.
// A job with no record is not made by the sales level, nor from such a copy
// by anyone: refused 'insert-sales'. The copy holds the job without them,
// and the server may still hold them in the division's old single job list
// (a job on it is given its record by the first page that loads it); made
// from the copy, the job had none of them on any page. A sales save that
// carried them would set money that is not the sales level's to set. Level 1
// and up make the record as they load the jobs.

/** Whether a job record is a copy read by the sales level. */
const readAsSales = record => isObj(record) && record[SALES_COPY_MARKER] === true;
/** The job record without the sales level's read marker: the same record where it has none. */
function withoutSalesMarker(record) {
  if (!isObj(record) || !has(record, SALES_COPY_MARKER)) return record;
  const out = Object.assign({}, record);
  delete out[SALES_COPY_MARKER];
  return out;
}

/**
 * The record `sent` with each key of SALES_HIDDEN_JOB_KEYS as `stored` holds
 * it: there where stored has it, absent where stored does not. With no stored
 * record (or nothing that is a record sent), `sent` as it is.
 */
function keepSalesHidden(sent, stored) {
  if (!isObj(sent) || !isObj(stored)) return sent;
  const out = Object.assign({}, sent);
  for (const k of SALES_HIDDEN_JOB_KEYS) {
    if (has(stored, k)) out[k] = stored[k];
    else delete out[k];
  }
  return out;
}

// Each of them is named whatever its value, by what was sent alone, never by
// the stored one. Weighed against the stored one, the answer would tell a
// sales login whether a value it guessed is the job's, one save a guess: a
// job's Field Type and Scope of Work (it reads Manage Lists' Field Types and
// Scope of Work), and the card's few-valued boxes, contract type, prevailing
// wage, site and the exclude boxes (owner's call, 2026-12-29: a sales save is
// answered the same whatever it sends of them). The answer and the record
// stored are the same whatever the value.
// Every one sent is named, whichever copy sent it, but the Field Type and
// Scope of Work (KEPT_WHEN_SENT) on the sales level's own copy (readAsSales):
//   - a copy other than the sales level's own: a tab opened at level 1 or 2
//     whose login is sales since sends them on every save, and is told each
//     time that they were kept: true, nothing is lost.
//   - the sales level's own copy is read without them, so one it sends was
//     put on it: the person's change put back on a copy read again after a
//     Conflict (the job pages' re-apply, which shows the grey line from this
//     answer and would otherwise drop the change without a word), or a save
//     made by hand.
//   - but the Field Type and Scope of Work on that copy are kept without a
//     word, as since F0: the job pages tell the person theirs was not saved
//     themselves (_JOB_KEPT_QUIET).
const KEPT_WHEN_SENT = Object.freeze(['field-type', 'scope-of-work']);
/**
 * The keys of SALES_HIDDEN_JOB_KEYS that `sent` carries, in that list's
 * order (of a copy read by the sales level, readAsSales, all but
 * KEPT_WHEN_SENT's): what a sales save sent of them, which keepSalesHidden
 * keeps as stored. By what was sent alone, never by the stored value. None
 * where either is not a record.
 */
function salesKeysChanged(sent, stored) {
  if (!isObj(sent) || !isObj(stored)) return [];
  const own = readAsSales(sent);
  return SALES_HIDDEN_JOB_KEYS.filter(k => has(sent, k) && !(own && KEPT_WHEN_SENT.includes(k)));
}

// ── A bid line read by the sales level ──────────────────────────────────
// Its change orders come to the sales level as one net entry
// (money-redact.js salesChangeOrders): a line carrying it is a copy read so,
// whose change orders are not to be stored. A whole save keeps the stored
// ones (keptLine, api/data/[key].js); a line's own save, and a partial update
// of the bid, are refused.
/** Whether a bid line carries the sales level's net change-order entry. */
const hasNetChangeOrder = line => isObj(line) && Array.isArray(line.change_orders)
  && line.change_orders.some(co => isObj(co) && (co.net === true || co.id === SALES_NET_CO_ID));

// ── A construction schedule's PM, saved by the sales level ──────────────
// The sales level is sent a job's construction schedule without its
// header's PM, marked pmHidden (money-redact.js scheduleShownToSales). Its
// save, and a save of a copy so marked by anyone (a tab opened as sales, its
// login moved up since), keeps the PM as stored: there where it is stored,
// absent where it is not, whatever the save sends. The marker is never
// stored.
/** Whether a schedule is a copy read by the sales level. */
const readsPmHidden = v => isObj(v) && v[SCHEDULE_PM_MARKER] === true;
/**
 * The schedule `sent` with its header's PM as `stored` holds it (null: none
 * stored, so no PM), and without the marker. Anything that is not a record
 * as it is.
 */
function keepSchedulePm(sent, stored) {
  if (!isObj(sent)) return sent;
  const out = Object.assign({}, sent);
  delete out[SCHEDULE_PM_MARKER];
  const sh = isObj(stored) && isObj(stored.header) ? stored.header : null;
  if (sh && has(sh, 'pm')) out.header = Object.assign({}, isObj(sent.header) ? sent.header : {}, { pm: sh.pm });
  else if (isObj(sent.header)) {
    out.header = Object.assign({}, sent.header);
    delete out.header.pm;
  }
  return out;
}
/** The schedule without the sales level's read marker: the same value where it has none. */
function withoutPmMarker(v) {
  if (!isObj(v) || !has(v, SCHEDULE_PM_MARKER)) return v;
  const out = Object.assign({}, v);
  delete out[SCHEDULE_PM_MARKER];
  return out;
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
// A sales save that sent a job's contract or invoices (salesKeysChanged):
// saved, the answer naming them (`kept`) with this line, which the job pages
// show in the save banner. No reload asked of anyone: the stored values are
// kept on the server.
const SALES_KEPT_DETAIL = 'Your level in this division cannot change a job\'s contract or invoices, so they were kept as they were. '
  + 'Your other changes were saved.';
// The same of the job card's details (money-redact.js SALES_CARD_JOB_KEYS),
// and of both.
const SALES_KEPT_CARD_DETAIL = 'Your level in this division cannot change a job\'s card (its people, terms, crew and details), so it was kept as it was. '
  + 'Your other changes were saved.';
const SALES_KEPT_BOTH_DETAIL = 'Your level in this division cannot change a job\'s contract, invoices or card, so they were kept as they were. '
  + 'Your other changes were saved.';
/** The line for a sales save whose `kept` (salesKeysChanged) it names. */
function salesKeptDetail(kept) {
  const card = (kept || []).filter(k => SALES_CARD_JOB_KEYS.includes(k)).length;
  if (!card) return SALES_KEPT_DETAIL;
  return card === kept.length ? SALES_KEPT_CARD_DETAIL : SALES_KEPT_BOTH_DETAIL;
}

// ── A job's Field Type and Scope of Work below level 2 ─────────────────
// Owner's answer of 2026-12-25: level 2, level 3 and admin change them, on
// the job card (perm.canEdit, Turf and Paving) and through the server; level
// 1 reads them and changes neither. A whole save of a stored record by a
// login below level 2 (not the sales level, nor a copy read by it: those keep
// them by keepSalesHidden above) keeps both as stored, whatever it sends, and
// the rest of it lands: never refused as a whole, so a tab opened before the
// page drew the boxes read-only keeps saving. A box it sent other than as
// stored is named in the answer (`kept`), with picksKeptDetail's line, which
// the job pages show as a notice, and its stored value handed back
// (cardPicksStored), which the pages put back in place of the pick. Level 1
// reads both, so naming them tells it nothing it is not shown. A job with no
// record is made as sent (a level 1 page gives a job it loads without one its
// record, from its own copy). A stored record that is not one (the old merge
// fault's list, read as no job) holds neither. A partial update naming either
// below level 2 is refused (PICKS_MERGE_REFUSAL).
const CARD_PICK_KEYS = Object.freeze(['field-type', 'scope-of-work']);
// The stored record as one that holds the boxes: anything else holds neither.
const picksOf = stored => (isObj(stored) ? stored : {});
/** The record `sent` with CARD_PICK_KEYS as `stored` holds them (absent where it does not, or where it is not a record); `sent` as it is where it is not a record. */
function keepCardPicks(sent, stored) {
  if (!isObj(sent)) return sent;
  const from = picksOf(stored);
  const out = Object.assign({}, sent);
  for (const k of CARD_PICK_KEYS) {
    if (has(from, k)) out[k] = from[k];
    else delete out[k];
  }
  return out;
}
/** The keys of CARD_PICK_KEYS `sent` carries other than as `stored` holds them (blank, null and absent the same). */
function cardPicksChanged(sent, stored) {
  if (!isObj(sent)) return [];
  const from = picksOf(stored);
  const norm = v => (v === undefined || v === null || v === '' ? null : v);
  return CARD_PICK_KEYS.filter(k => has(sent, k) && stable(norm(sent[k])) !== stable(norm(from[k])));
}
/** The stored values of the boxes `named` (those cardPicksChanged named), where the record holds them: what the page puts back. */
function cardPicksStored(stored, named) {
  const from = picksOf(stored), out = {};
  for (const k of named) if (CARD_PICK_KEYS.includes(k) && has(from, k)) out[k] = from[k];
  return out;
}
/** The line a save is told with: the boxes it named, and that anything else in it was saved. */
function picksKeptDetail(named) {
  const ft = named.includes('field-type'), sw = named.includes('scope-of-work');
  const what = ft && sw ? 'Field Type or Scope of Work, so they were kept as they were'
    : sw ? 'Scope of Work, so it was kept as it was' : 'Field Type, so it was kept as it was';
  return `Your level in this division cannot change a job's ${what}. Anything else you changed was saved.`;
}
const PICKS_KEPT_DETAIL = picksKeptDetail(CARD_PICK_KEYS);
const PICKS_MERGE_REFUSAL = 'Your level in this division cannot change a job\'s Field Type or Scope of Work.';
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
  'insert-priced': Object.freeze({
    status: 409, error: 'Refused',
    detail: 'This job has no record on the server yet, and only level 3 or admin can save a job whose bid has prices, '
      + 'so it was not saved.',
  }),
  'insert-read-copy': Object.freeze({
    status: 409, error: 'Refused',
    detail: 'This job has no record on the server yet, and this page holds it without its bid prices, so it was not saved. '
      + 'Reload the page.',
  }),
  'insert-sales': Object.freeze({
    status: 409, error: 'Refused',
    detail: 'This job has no record on the server yet, and only a page that shows its contract and invoices can save it, '
      + 'so it was not saved. Level 1 and up see them.',
  }),
  'cost-rows': Object.freeze({
    status: 409, error: 'Reload',
    detail: 'This save would change Cost Tracking\'s bid figures, which only level 3 and admin can do, so nothing was saved. '
      + 'If you changed none, the cost rows changed since this page read them. Reload the page, then make the change again.',
  }),
  // Saved by others between each read and write, every time. Nothing was
  // stored, and nothing sends the change again: the page's next read of the
  // job puts the server's copy over its own. It has to be made again.
  busy: Object.freeze({
    status: 503, error: 'Unavailable',
    detail: 'Others were saving this job at the same moment, so this change was not saved. Make the change again in a moment.',
  }),
  // The cost rows the same, but after a reload: below level 3 they are saved
  // only when a job is set Complete, and the page then holds its rows
  // Complete.
  'busy-rows': Object.freeze({
    status: 409, error: 'Reload',
    detail: 'Others were saving the cost rows at the same moment, so this change was not saved. Reload the page, then make the change again.',
  }),
  // A bid line added (api/bid-items.js `add`, which Mathis sends) with a price
  // by a login that may not price lines: refused, never added without it.
  // ('insert-priced' speaks of a job with no record.)
  'add-priced': Object.freeze({
    status: 403, error: 'Refused',
    detail: 'Only level 3 or admin can add a line with a price, so it was not added.',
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
  READ_MARKERS, hasReadMarker, carriesReadMarkers, withoutReadMarkers, linesWithoutReadMarkers,
  BASIS_KEY, linesWithoutBasis,
  contractOf, lineBudget, bidBudgetOf, splitParts, keepYears,
  keepBid, keepCarriedRows, keepCostRows, changesBeyondStatus,
  keepSalesHidden, salesKeysChanged, readAsSales, withoutSalesMarker,
  hasNetChangeOrder, readsPmHidden, keepSchedulePm, withoutPmMarker,
  SALES_KEPT_DETAIL, SALES_KEPT_CARD_DETAIL, SALES_KEPT_BOTH_DETAIL, salesKeptDetail, REFUSALS, refuseMoney,
  CARD_PICK_KEYS, keepCardPicks, cardPicksChanged, cardPicksStored, picksKeptDetail, PICKS_KEPT_DETAIL, PICKS_MERGE_REFUSAL,
};
