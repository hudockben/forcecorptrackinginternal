'use strict';
/**
 * Quarry Sales — the field side of the quarry's Sales Tracking tab.
 *
 *   GET    /api/quarry-sales-submissions              my sales, newest first
 *          ?status=draft|submitted                    one stage
 *          ?from=YYYY-MM-DD&to=YYYY-MM-DD             a window
 *          ?scope=all                                 the whole company (office)
 *   POST   /api/quarry-sales-submissions              create a draft
 *   PUT    /api/quarry-sales-submissions?id=N         update my draft
 *     (optional expectUpdatedAt: the draft's updated_at as the caller read it;
 *     changed since, it answers 409 { error: 'changed', entry } and writes
 *     nothing)
 *   POST   /api/quarry-sales-submissions?action=submit&id=N
 *   POST   /api/quarry-sales-submissions?action=correct&id=N   (office only)
 *     { set: { customer_id, customer_name, … } }     change a sale that is in
 *                                                     Sales Tracking, there and
 *                                                     on the submitter's list
 *   DELETE /api/quarry-sales-submissions?id=N         throw a draft away
 *                                                     (office: remove a sale)
 *
 * Two stages, not three. Timesheet → Payroll and Fuel → Fuel Admin both park a
 * submission in an office queue and wait for someone to approve it; there is no
 * such queue here. Submitting posts the sale straight into the fct_quarry_sales
 * blob the Sales Tracking tab reads, so the office sees it in the grid it
 * already works in, and an 'approved' state would name a step nobody performs.
 *
 * What the form asks for is exactly the seven columns that grid opens with —
 * date, location, employee, customer, product, tons, payment — and every one of
 * them but the tons and the date is picked from the quarry's own Manage Lists.
 * The names are re-resolved from that list on every write, so what lands in the
 * grid is spelled the way the list spells it however the page was cached.
 *
 * The form asks what the load sold at, and the amount charged follows: tons x
 * price, to the cent. Net Sales in the grid is that same product, so the two
 * agree exactly.
 *
 * It ran the other way round first — the form asked for the amount and the
 * price was divided out of it. Multiplying is the better direction, and not
 * only because a pit thinks in prices: a division does not come back. $100
 * over 3 tons is 33.3333 a ton, and 33.3333 x 3 is 99.9999, so the price
 * stored never quite reproduced the money. There is no such gap this way
 * round.
 *
 * The office still owns the column — pricePerTon is the one field of an
 * injected row a Sales Tracking save may write, and a submitted sale is never
 * re-injected, so a price they typed is theirs for good. What a retry does
 * overwrite is a price an earlier unfinished submit of the same draft left
 * behind, which is the only way this row can already carry one.
 *
 * The rest of a submitted sale is the office's to correct too — the wrong
 * customer picked at the scale is the ordinary case — but through
 * ?action=correct here, never through the grid's own save. The grid saves its
 * whole list, so a tab opened this morning would put the old customer back
 * with its next keystroke anywhere; the guard goes on refusing those columns
 * from it, and a correction changes only the fields it names, on the row as
 * it is stored now. It writes the submission as well, so the scale house's own
 * list never says something the office's grid does not.
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth, hasDivisionAccess } = require('./lib/auth');
const { syncForKey, syncOneQuarrySale } = require('./lib/sync-normalized');
const { PAYMENT_OPTIONS } = require('./lib/quarry-sales-options');
const {
  QUARRY_SALES_BLOB, salesRowId, salesRowIdPrefix,
} = require('./lib/quarry-sales-injected');
// The sale goes into Sales Tracking through a compare-and-set and comes out by
// one locked statement with its tombstone (lib/injected-stores.js).
const { injectBlob, removeFromBlob, stampInjected, stampChanged, withWaitBudget } = require('./lib/injected-stores');

const VALID_STATUSES = ['draft', 'submitted'];

/**
 * The form, as data. Order is the order the form asks for them, which is also
 * the order the "still needed" message names them in — and the order of the
 * columns in Sales Tracking, because they are the same seven things.
 *
 * `list` names the Manage Lists bucket an answer is picked from; a field with
 * no bucket is typed in. `pair` marks the four that carry an id beside the
 * name, so one loop can resolve all of them.
 */
const FIELDS = [
  { key: 'work_date',     label: 'Date' },
  { key: 'location_name', label: 'Location', list: 'location',  pair: 'location_id' },
  { key: 'employee_name', label: 'Employee', list: 'employees', pair: 'employee_id' },
  { key: 'customer_name', label: 'Customer', list: 'customer',  pair: 'customer_id' },
  { key: 'product_name',  label: 'Product',  list: 'product',   pair: 'product_id'  },
  { key: 'tons',          label: 'Tons' },
  { key: 'price_per_ton', label: 'Price / Ton' },
  { key: 'payment',       label: 'Payment' },
];
// amount_charged is deliberately absent from FIELDS: it is not asked for and
// so can never be "missing". It is tons x price, worked out on every write.


// The heaviest load anyone has ever put across the scale in one go, with room
// over it. Not a policy — a guard against the digit typed wrong that turns 24
// tons into 240 and quietly moves a month's revenue. A real load above this is
// two loads.
const MAX_TONS = 200;

// Not a price anyone charges for a ton of aggregate — a decimal point missed,
// so 15.75 typed as 1575. Set far above this quarry's own prices (their
// tickets run $9 to $27) rather than tuned to them, because a threshold tight
// enough to catch every typo would refuse a specialty product nobody told this
// file about. The real guard is the amount showing on the form as the price is
// typed, where the person writing the ticket can see it is wrong.
const MAX_PRICE = 1000;

const MIN_YEAR = 2000;
const MAX_YEAR = 2100;

// ── Field parsing ──────────────────────────────────────────────────────────
// Every one of these tolerates a blank: a DRAFT is allowed to be half-filled,
// and missingFields() below is what decides whether it is complete enough to
// send in. What they refuse is a value that is present and wrong.

function safeDate(v) {
  if (!v) return null;
  // A DATE read back from the driver arrives as a Date object; toISOString()
  // on one would shift the day across a timezone, so take the local parts.
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return null;
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${v.getFullYear()}-${m}-${d}`;
  }
  const s = String(v).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, mo, d] = s.split('-').map(Number);
  if (y < MIN_YEAR || y > MAX_YEAR) return null;
  // Shaped like a date is not the same as being one. The 30th of February
  // gets past the pattern and past a 1-31 range check, and is then refused by
  // the DATE column instead — which surfaces as a 500 carrying a driver's
  // error message rather than the 400 that tells the scale house to fix the
  // date. Same guard, and the same reason, as api/fuel-submissions.js.
  //
  // Date.UTC maps a year of 0–99 onto 1900–1999, so the round-trip has to be
  // told the year separately; the MIN_YEAR band above makes that unreachable
  // here, but a check that is right only because of another check is one
  // rewrite away from being wrong.
  const dt = new Date(Date.UTC(2000, mo - 1, d));
  dt.setUTCFullYear(y);
  const real = dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === mo && dt.getUTCDate() === d;
  return real ? s : null;
}

function safeInt(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function safeStr(v, max = 200) {
  if (v === null || v === undefined) return '';
  const s = String(v).trim();
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * Tons as typed. Blank stays blank so a draft can be saved before the ticket
 * is off the printer; anything present has to be a real, positive weight.
 * Returns { value } or { error }.
 */
function parseTons(v) {
  if (v === null || v === undefined || String(v).trim() === '') return { value: null };
  const n = Number(v);
  if (!Number.isFinite(n))  return { error: 'Tons must be a number.' };
  if (n <= 0)               return { error: 'Tons must be more than zero.' };
  if (n > MAX_TONS)         return { error: `Tons looks wrong — ${n} is over the ${MAX_TONS}-ton limit for one load. Split it into two sales.` };
  return { value: Math.round(n * 10000) / 10000 };
}

/**
 * What the load sold at, per ton. Blank stays blank so a draft can be saved
 * before the ticket is written up; anything present has to be money.
 *
 * Kept to four decimal places rather than two, matching the NUMERIC(14,4) it
 * lands in. Nobody types four, but a sale recorded before the form asked for a
 * price carries one divided back out of its amount, and rounding those to the
 * cent on the first edit would quietly move the money.
 */
function parsePrice(v) {
  if (v === null || v === undefined || String(v).trim() === '') return { value: null };
  const n = Number(v);
  if (!Number.isFinite(n)) return { error: 'Price per ton must be a number.' };
  if (n <= 0)              return { error: 'Price per ton must be more than zero.' };
  if (n > MAX_PRICE)       return { error: `Price per ton looks wrong — $${n} is over the $${MAX_PRICE.toLocaleString('en-US')} a ton limit. Check the decimal point.` };
  return { value: Math.round(n * 10000) / 10000 };
}

/**
 * What the load comes to: tons x price, to the cent. Null when either half is
 * missing, so a half-finished draft is charged nothing.
 *
 * Two places, and exactly reproducible — this is the figure the customer is
 * billed, and Net Sales in the grid is the same multiplication of the same two
 * numbers.
 */
function amountFrom(tons, price) {
  const t = Number(tons), p = Number(price);
  if (!Number.isFinite(t) || !Number.isFinite(p)) return null;
  if (t <= 0 || p <= 0) return null;
  return Math.round(t * p * 100) / 100;
}

/**
 * Everything on the form, blanks included. Never refuses an incomplete body —
 * only a value that is present and unusable. Returns { data } or { error }.
 */
function normalizeBody(body) {
  const b = (body && typeof body === 'object') ? body : {};

  const work_date = safeDate(b.work_date);
  if (b.work_date && !work_date) return { error: 'Date must be a real calendar date (YYYY-MM-DD).' };

  const tons = parseTons(b.tons);
  if (tons.error) return { error: tons.error };

  const price = parsePrice(b.price_per_ton);
  if (price.error) return { error: price.error };

  const payment = safeStr(b.payment, 20);
  if (payment && !PAYMENT_OPTIONS.includes(payment)) {
    return { error: `Payment must be one of: ${PAYMENT_OPTIONS.join(', ')}.` };
  }

  return {
    data: {
      work_date,
      location_id:   safeStr(b.location_id, 80),
      location_name: safeStr(b.location_name),
      employee_id:   safeStr(b.employee_id, 80),
      employee_name: safeStr(b.employee_name),
      customer_id:   safeStr(b.customer_id, 80),
      customer_name: safeStr(b.customer_name),
      product_id:    safeStr(b.product_id, 80),
      product_name:  safeStr(b.product_name),
      tons: tons.value,
      price_per_ton: price.value,
      // Derived, never taken from the body. A client that posted its own
      // figure could bill a customer something other than tons x price, and
      // the grid — which multiplies the two itself — would disagree with the
      // record without either side being able to say which was right.
      amount_charged: amountFrom(tons.value, price.value),
      payment,
    },
  };
}

/**
 * Re-spell the four picked answers the way Manage Lists spells them.
 *
 * The whole reason those four are pickers is that "Homer City" and "Homer city"
 * are the same pit and the grid groups, filters and reports on the name. A page
 * cached last week can post an id whose name has since been corrected, so the
 * id is what is trusted and the name is taken from the list.
 *
 * An id that resolves to nothing keeps the name that was posted: a customer
 * deleted from the list between draft and submit is still who bought the
 * material, and refusing the sale over it would strand the load.
 *
 * Mutates and returns `data`. Non-fatal — a failed read leaves the posted
 * names alone rather than losing the sale.
 */
async function resolveListNames(sql, companyCode, data) {
  const anyId = FIELDS.some(f => f.pair && data[f.pair]);
  if (!anyId) return data;
  let lists = null;
  try {
    const rows = await sql`SELECT value FROM app_data WHERE key = ${`${companyCode}:fct_quarry_lists`}`;
    lists = rows.length ? rows[0].value : null;
  } catch (err) {
    console.error('[quarry-sales] list lookup failed:', err.message);
    return data;
  }
  if (!lists || typeof lists !== 'object') return data;

  for (const f of FIELDS) {
    if (!f.pair || !data[f.pair]) continue;
    const bucket = Array.isArray(lists[f.list]) ? lists[f.list] : [];
    const item = bucket.find(it => it && String(it.id) === String(data[f.pair]));
    if (item && String(item.name || '').trim()) data[f.key] = String(item.name).trim();
  }
  return data;
}

/**
 * The fields still empty, in form order. Reads a DB row or a normalized body —
 * both carry the same keys.
 *
 * Tons is checked against null rather than truthiness: a sale of 0 tons is
 * refused by parseTons, so a 0 here can only be a column that was never filled
 * in, and either way the answer is the same. The four picked fields are checked
 * on their NAME, not their id: a name with no id is a list item that has since
 * been deleted, which is still an answer.
 */
function missingFields(row) {
  return FIELDS.filter(f => {
    const v = row[f.key];
    if (f.key === 'tons' || f.key === 'price_per_ton') {
      return v === null || v === undefined || v === '';
    }
    return !String(v == null ? '' : v).trim();
  }).map(f => f.label);
}

// One DB row as the API hands it back. Numerics come off the driver as
// strings; the form and the list both want numbers.
function dbToEntry(r) {
  return {
    id:            String(r.id),
    status:        r.status,
    username:      r.username,
    user_id:       r.user_id,
    work_date:     safeDate(r.work_date),
    location_id:   r.location_id   || '',
    location_name: r.location_name || '',
    employee_id:   r.employee_id   || '',
    employee_name: r.employee_name || '',
    customer_id:   r.customer_id   || '',
    customer_name: r.customer_name || '',
    product_id:    r.product_id    || '',
    product_name:  r.product_name  || '',
    tons:          r.tons === null || r.tons === undefined ? null : Number(r.tons),
    price_per_ton: r.price_per_ton === null || r.price_per_ton === undefined
      ? null : Number(r.price_per_ton),
    payment:       r.payment || '',
    // What the two of them come to, so the total is always the product of the
    // two figures beside it.
    //
    // Falls back to the stored column when there is no price to multiply. A
    // sale recorded before the form asked for a price has one divided back out
    // of its amount by the migration, but not if that quotient came out above
    // MAX_PRICE — those keep a NULL price, and they were still charged what
    // they were charged. Returning null for them would blank a real figure out
    // of the submitter's own list, and the UPDATE above coalesces so a write
    // cannot blank it out of the row either.
    amount_charged: amountFrom(r.tons, r.price_per_ton) ??
      (r.amount_charged === null || r.amount_charged === undefined
        ? null : Number(r.amount_charged)),
    row_id:        r.row_id || null,
    submitted_at:  r.submitted_at || null,
    created_at:    r.created_at || null,
    updated_at:    r.updated_at || null,
  };
}

// ── The Sales Tracking blob ────────────────────────────────────────────────
// Injection is a compare-and-set on fct_quarry_sales — the same shape
// api/timesheet-entries.js uses for the Daily and Crushing blobs: the change
// is redone on each fresh read, so an office save that lands in between is
// kept (lib/injected-stores.js).

/**
 * Post a submitted sale into Sales Tracking, and mirror it to the normalized
 * table the reports read.
 *
 * Idempotent: any row this submission already owns is dropped first, so a
 * retried submit corrects the sale rather than posting it twice.
 *
 * The price is the one the form was given, every time, so a draft corrected
 * after a half-finished submit is corrected whole.
 * See priced() for why nothing invoiced is at risk in that window.
 */
/**
 * The price to write on the row: the one the form was given, and only if the
 * form has none, whatever is already there.
 *
 * The submission wins, and it has to. A row can only be re-injected while its
 * submission is still a DRAFT — submit refuses anything already sent — so the
 * only price this can be standing on is one an earlier, unfinished submit of
 * this same draft put there. Keeping it meant a submitter who caught a
 * mistyped total, corrected the draft and sent it again got every column
 * corrected except the money: a load charged $441 went on billing $4,410, with
 * amount_charged reading 441 and nothing on the row to say the two disagreed.
 *
 * Nothing invoiced is at risk in that window, because a draft has not reached
 * the office as a sale at all. Where the office's price IS protected is the
 * two places it can actually be typed: a submitted sale is never re-injected,
 * and pricePerTon is the one column the blob guard lets a Sales Tracking save
 * write on an injected row (SALES_TAB_FIELDS).
 *
 * The fallback is defence rather than a path anyone walks — submit checks
 * completeness first, so the price is present by the time this runs. It is
 * here so that a caller
 * injecting an incomplete sale leaves a hand-typed price alone instead of
 * blanking it. '' counts as blank, because that is what an untouched cell
 * holds in the grid.
 */
function priced(prior, sub) {
  const asked = Number(sub.price_per_ton);
  if (Number.isFinite(asked) && asked > 0) return asked;
  const held = prior ? prior.pricePerTon : undefined;
  return (held === undefined || held === null) ? '' : held;
}

async function injectSalesRow(sql, companyCode, sub) {
  const prefix = salesRowIdPrefix(sub.id);
  const isMine = r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix);

  let row;
  const done = await injectBlob(sql, companyCode, QUARRY_SALES_BLOB, arr => {
    const prior = arr.find(isMine);

    row = {
      id:            salesRowId(sub.id),
      date:          safeDate(sub.work_date) || '',
      locationId:    sub.location_id   || '',
      locationName:  sub.location_name || '',
      employeeId:    sub.employee_id   || '',
      employeeName:  sub.employee_name || '',
      customerId:    sub.customer_id   || '',
      customerName:  sub.customer_name || '',
      productId:     sub.product_id    || '',
      productName:   sub.product_name  || '',
      tons:          sub.tons === null || sub.tons === undefined ? '' : Number(sub.tons),
      payment:       sub.payment || '',
      pricePerTon:   priced(prior, sub),
    };

    const next = arr.filter(r => !isMine(r));
    // Newest first, matching what "+ Add Row" does in the tab. Sales Tracking
    // sorts on the date now so this no longer decides where the row appears,
    // but a stored list whose order contradicts the tab's is a trap for the
    // next thing to read it.
    next.unshift(stampInjected(row));
    return { value: next, lifts: [row.id] };
  });
  await syncForKey(sql, companyCode, QUARRY_SALES_BLOB, done.value, done.version);
  // The full sync above does nothing once a later write has moved the list
  // on, and since Sales Tracking saves one line at a time no page save mirrors
  // the whole list afterwards. So the sale's own row is mirrored by itself,
  // tied to the row as this write made it (its `_t`): a later change of it is
  // mirrored by the write that made that change.
  const written = done.landed && Array.isArray(done.value) ? done.value.find(isMine) : null;
  if (written) {
    try { await syncOneQuarrySale(sql, companyCode, written); }
    catch (err) { console.error('[quarry-sales] mirror of a submitted sale failed:', err.message); }
  }
  return row;
}

// What each answer on the form is called on its Sales Tracking row.
const GRID_KEYS = {
  work_date:   'date',
  location_id: 'locationId', location_name: 'locationName',
  employee_id: 'employeeId', employee_name: 'employeeName',
  customer_id: 'customerId', customer_name: 'customerName',
  product_id:  'productId',  product_name:  'productName',
  tons: 'tons', payment: 'payment',
};

/**
 * The fields an office correction names, held to the form's own rules (a real
 * date, a weight one load can have, a payment the list offers). Only what was
 * sent comes back, so a correction never touches a field nobody changed.
 * Returns { set } or { error }.
 *
 * The price is not one of them: the grid saves it itself (SALES_TAB_FIELDS).
 */
function correctionOf(body) {
  const sent = body && typeof body === 'object' ? body.set : null;
  if (!sent || typeof sent !== 'object' || Array.isArray(sent)) return { error: 'Nothing to change.' };
  const has = k => Object.prototype.hasOwnProperty.call(sent, k);
  const { data, error } = normalizeBody(sent);
  if (error) return { error };
  const set = {};
  for (const f of FIELDS) {
    if (!GRID_KEYS[f.key] || !(has(f.key) || (f.pair && has(f.pair)))) continue;
    set[f.key] = data[f.key];
    if (f.pair) set[f.pair] = data[f.pair];
  }
  return Object.keys(set).length ? { set } : { error: 'Nothing to change.' };
}

/**
 * Change a submitted sale's row in Sales Tracking: the fields in `set` (form
 * keys), on the row as stored when the write lands, everything else — the
 * office's price among it — left as it is. Returns the row, or null when the
 * grid no longer holds the sale (nothing is written).
 */
async function correctSalesRow(sql, companyCode, submissionId, set, opts = {}) {
  const prefix = salesRowIdPrefix(submissionId);
  const isMine = r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix);
  const patch = {};
  for (const [k, v] of Object.entries(set)) patch[GRID_KEYS[k]] = v;

  const done = await injectBlob(sql, companyCode, QUARRY_SALES_BLOB, arr => {
    // A Mathis card's correction (mathisExpectRow): only on the row as the
    // card read it, else nothing is written and opts.changed says why.
    opts.changed = false;
    const cur = arr.find(isMine);
    if (!cur) return { write: false };
    if (opts.expect && rowPrint(cur) !== rowPrint(opts.expect)) { opts.changed = true; return { write: false }; }
    return { value: arr.map(r => (isMine(r) ? stampChanged(Object.assign({}, r, patch)) : r)) };
  });
  const row = done.landed ? done.value.find(isMine) : null;
  if (!row) return null;
  opts.version = done.version || null;
  // The one row, not the list: syncForKey rewrites a mirror row per sale ever
  // made, which is a long time to wait on a changed customer. A failure here
  // is logged and no more, as after the grid's own save — the correction is
  // made, and the next save of the grid mirrors the whole list.
  try { await syncOneQuarrySale(sql, companyCode, row); }
  catch (err) { console.error('[quarry-sales] mirror of a corrected sale failed:', err.message); }
  return row;
}

/**
 * A Mathis card's correction (api/lib/mathis-actions/kinds/quarry-lines.js)
 * names the grid's row as the card read it: `req.mathis.expectRow`, an own
 * property set on the request in-process only (lib/mathis-actions/invoke.js),
 * never read from the body, a header or the query. It only makes the
 * correction stricter: the row must still read so (the server's stamps
 * aside) when the write lands, else nothing is written (409). The answer then
 * also carries the row as written and its version, for the card's Undo.
 */
function mathisExpectRow(req) {
  if (!req || !Object.prototype.hasOwnProperty.call(req, 'mathis')) return null;
  const m = req.mathis;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const e = m.expectRow;
  return e && typeof e === 'object' && !Array.isArray(e) ? e : null;
}
const rowPrint = r => require('./lib/blob-entries').printOf(require('./lib/injected-stores').QUARRY_SALE, r, 'admin');
const bareRow = r => Object.fromEntries(Object.entries(r).filter(([k]) => !require('./lib/blob-entries').STAMPS.includes(k)));

/**
 * Take a submission's sale back out of Sales Tracking. Returns how many rows
 * went.
 *
 * syncForKey short-circuits on an empty array — it will not delete the last
 * mirror row — so the removed ids are deleted from the normalized table
 * explicitly, the same way removeQuarryRows does on the timesheet side.
 */
async function removeSalesRow(sql, companyCode, submissionId, tomb) {
  const prefix = salesRowIdPrefix(submissionId);

  // One statement: the rows are found in, and taken out of, the blob as it is
  // locked, with a quarry_sale tombstone each when the caller names a reason.
  const { removed, version, value } = await removeFromBlob(sql, companyCode, QUARRY_SALES_BLOB, { prefix, tomb });
  if (!removed.length) return 0;

  const remaining = Array.isArray(value) ? value : [];
  // Only the ids the blob as stored now no longer holds.
  const scoped = `${companyCode}:${QUARRY_SALES_BLOB}`;
  await sql`
    DELETE FROM quarry_sales_entries
    WHERE company_code = ${companyCode} AND id = ANY(${removed.map(r => String(r.id))})
      AND NOT EXISTS (SELECT 1 FROM app_data a, jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) AS t
                       WHERE a.key = ${scoped} AND t->>'id' = quarry_sales_entries.id)
  `;
  if (remaining.length) await syncForKey(sql, companyCode, QUARRY_SALES_BLOB, remaining, version);
  return removed.length;
}

const handleSales = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const payload = await requireAuth(req, res);
  if (!payload) return;

  const { companyCode, userId } = payload;
  const canSubmit = hasDivisionAccess(payload, 'quarry_sales');
  // The office side is the quarry division itself — Sales Tracking is where
  // these land, so whoever works that grid is who may see and unpick them.
  const canOffice = hasDivisionAccess(payload, 'quarry') || payload.isPlatformAdmin;

  if (!canSubmit && !canOffice) {
    return res.status(403).json({ error: 'You do not have access to Quarry Sales' });
  }

  const sql = neon(process.env.DATABASE_URL);
  const q   = req.query || {};

  try {
    // ── GET (list) ────────────────────────────────────────────────────────
    if (req.method === 'GET') {
      const statusF = VALID_STATUSES.includes(q.status) ? q.status : '';
      const fromF   = safeDate(q.from) || '1900-01-01';
      const toF     = safeDate(q.to)   || '9999-12-31';

      // Whose rows come back. The default is ALWAYS the caller's own, for
      // every caller including the office — company-wide is an explicit
      // opt-in, never something a request falls into by omission. A field user
      // asking for it is quietly scoped to themselves rather than refused:
      // there is nothing to reveal, so there is nothing to deny.
      const companyWide = canOffice && q.scope === 'all';

      let userF = null;
      if (!companyWide) {
        userF = safeInt(userId);
        // A token carrying no user id owns no rows, and a null filter falling
        // through here would hand back the whole company. Fail closed.
        if (userF == null) return res.status(401).json({ error: 'Unauthorized — please log in' });
      }

      let rows;
      if (userF != null) {
        rows = await sql`
          SELECT * FROM quarry_sales_submissions
          WHERE company_code = ${companyCode}
            AND user_id      = ${userF}
            AND (${statusF} = '' OR status = ${statusF})
            AND work_date >= ${fromF}::date
            AND work_date <= ${toF}::date
          ORDER BY work_date DESC, created_at DESC
        `;
      } else {
        rows = await sql`
          SELECT * FROM quarry_sales_submissions
          WHERE company_code = ${companyCode}
            AND (${statusF} = '' OR status = ${statusF})
            AND work_date >= ${fromF}::date
            AND work_date <= ${toF}::date
          ORDER BY work_date DESC, created_at DESC
        `;
      }

      return res.json({ entries: rows.map(dbToEntry) });
    }

    // ── POST (create draft) ───────────────────────────────────────────────
    if (req.method === 'POST' && !q.action) {
      if (!canSubmit) {
        return res.status(403).json({ error: 'Quarry Sales access is required to record a sale' });
      }
      const { data, error } = normalizeBody(req.body || {});
      if (error) return res.status(400).json({ error });
      // The date is the one thing a row cannot exist without — it is the
      // table's only NOT NULL answer, and the grid files sales by it.
      if (!data.work_date) return res.status(400).json({ error: 'Pick a date before saving.' });
      await resolveListNames(sql, companyCode, data);

      const [inserted] = await sql`
        INSERT INTO quarry_sales_submissions (
          company_code, user_id, username, status, work_date,
          location_id, location_name, employee_id, employee_name,
          customer_id, customer_name, product_id, product_name,
          tons, price_per_ton, amount_charged, payment
        ) VALUES (
          ${companyCode}, ${userId}, ${payload.username}, 'draft', ${data.work_date},
          ${data.location_id}, ${data.location_name},
          ${data.employee_id}, ${data.employee_name},
          ${data.customer_id}, ${data.customer_name},
          ${data.product_id},  ${data.product_name},
          ${data.tons}, ${data.price_per_ton}, ${data.amount_charged}, ${data.payment}
        )
        RETURNING *
      `;
      return res.json({ ok: true, entry: dbToEntry(inserted) });
    }

    // ── PUT (update draft) ────────────────────────────────────────────────
    if (req.method === 'PUT') {
      const id = safeInt(q.id);
      if (!id) return res.status(400).json({ error: 'id is required' });

      // An optional compare-and-set: the draft's updated_at as the caller read
      // it. The form sends it, and so does a Mathis change card, so a copy
      // opened before a change elsewhere never saves over it. Without it (an
      // older open copy of the form) this PUT writes exactly as it always
      // has. Compared to the millisecond: a timestamp read into JS keeps no
      // microseconds.
      const rawExpect = req.body && req.body.expectUpdatedAt;
      let expectAt = null;
      if (rawExpect != null && rawExpect !== '') {
        const t = Date.parse(String(rawExpect));
        if (!Number.isFinite(t)) return res.status(400).json({ error: 'expectUpdatedAt must be a timestamp' });
        expectAt = new Date(t).toISOString();
      }

      const [existing] = await sql`
        SELECT * FROM quarry_sales_submissions WHERE id = ${id} AND company_code = ${companyCode}
      `;
      if (!existing) return res.status(404).json({ error: 'Sale not found' });
      if (existing.user_id !== userId) {
        return res.status(403).json({ error: 'You can only edit your own sales' });
      }
      // Submitting posts the sale into Sales Tracking, where the office prices
      // it. Editing it here afterwards would silently rewrite a row they may
      // already have invoiced, so the answer is no — and the office can correct
      // the sale in the grid, or delete it from there, if it was wrong.
      if (existing.status !== 'draft') {
        return res.status(409).json({ error: 'This sale has been submitted — ask the quarry office to correct it or remove it in Sales Tracking if it was wrong.' });
      }
      if (!canSubmit) return res.status(403).json({ error: 'Quarry Sales access is required' });

      // Changed since the caller read it: nothing is written, and the draft as
      // it stands now comes back so the caller can show it.
      const changedSince = row => res.status(409).json({
        error: 'changed',
        message: 'This sale draft changed since it was read. Nothing was saved.',
        entry: dbToEntry(row),
      });
      if (expectAt && new Date(existing.updated_at).getTime() !== Date.parse(expectAt)) return changedSince(existing);

      const { data, error } = normalizeBody(req.body || {});
      if (error) return res.status(400).json({ error });
      if (!data.work_date) return res.status(400).json({ error: 'Pick a date before saving.' });
      await resolveListNames(sql, companyCode, data);

      // amount_charged coalesces rather than assigning. It is derived, so it
      // comes back NULL whenever there is no tonnage and price to multiply —
      // and writing that NULL would erase the recorded total of a sale taken
      // before this form asked for a price, on the first ordinary Save Draft,
      // with the figure never having appeared on screen to be missed. Nothing
      // else could restore it. A row that HAS both figures overwrites as
      // normal, so this only ever holds a total that is no longer derivable;
      // it cannot keep a stale one alongside a live price.
      const [updated] = await sql`
        UPDATE quarry_sales_submissions SET
          work_date     = ${data.work_date},
          location_id   = ${data.location_id},   location_name = ${data.location_name},
          employee_id   = ${data.employee_id},   employee_name = ${data.employee_name},
          customer_id   = ${data.customer_id},   customer_name = ${data.customer_name},
          product_id    = ${data.product_id},    product_name  = ${data.product_name},
          tons          = ${data.tons},          payment       = ${data.payment},
          price_per_ton  = ${data.price_per_ton},
          amount_charged = COALESCE(${data.amount_charged}::numeric, amount_charged),
          updated_at    = NOW()
        WHERE id = ${id} AND company_code = ${companyCode}
          AND (${expectAt}::timestamptz IS NULL
               OR date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', ${expectAt}::timestamptz))
        RETURNING *
      `;
      // The compare-and-set in the WHERE (when the caller sent expectAt): a
      // write landing between the read above and the UPDATE is not
      // overwritten, and no row comes back.
      if (!updated) {
        const [now] = await sql`
          SELECT * FROM quarry_sales_submissions WHERE id = ${id} AND company_code = ${companyCode}
        `;
        if (!now) return res.status(404).json({ error: 'Sale not found' });
        return changedSince(now);
      }
      return res.json({ ok: true, entry: dbToEntry(updated) });
    }

    // ── POST ?action=submit — draft → submitted, and into the grid ────────
    if (req.method === 'POST' && q.action === 'submit') {
      const id = safeInt(q.id);
      if (!id) return res.status(400).json({ error: 'id is required' });

      const [existing] = await sql`
        SELECT * FROM quarry_sales_submissions WHERE id = ${id} AND company_code = ${companyCode}
      `;
      if (!existing) return res.status(404).json({ error: 'Sale not found' });
      if (existing.user_id !== userId) {
        return res.status(403).json({ error: 'You can only submit your own sales' });
      }
      if (existing.status !== 'draft') {
        return res.status(409).json({ error: 'This sale has already been submitted.' });
      }
      if (!canSubmit) return res.status(403).json({ error: 'Quarry Sales access is required' });

      // Submit is the gate into Sales Tracking, so this is where completeness
      // stops being optional. A draft may be half-filled; a row in the office's
      // grid may not.
      const entryNow = dbToEntry(existing);
      const missing  = missingFields(entryNow);
      if (missing.length) {
        return res.status(400).json({
          error: `Fill in every field before submitting — still needed: ${missing.join(', ')}.`,
          missing_fields: missing,
        });
      }

      // The same load sent twice. A retry that lost track of its draft posts a
      // second sale instead of reusing the first, and once both are in the grid
      // nothing tells them apart — same pit, same day, same customer, same
      // material, same weight, same money, twice.
      //
      // Asked, not refused. Unlike a fill-up, an identical load IS ordinary: a
      // customer taking four truckloads of the same stone in a morning writes
      // four tickets that agree on every column, and a check that turned those
      // into one sale would lose three loads a day at a busy pit. So the
      // second one comes back as a question the form puts to the submitter,
      // who is the only person who knows whether they pressed the button twice
      // or sold the stone twice — and ?confirm_duplicate=1 is their answer.
      //
      // Matched in SQL against the row being submitted so no DATE round-trips
      // through JS and across a timezone on the way.
      const [dupe] = q.confirm_duplicate === '1' ? [null] : await sql`
        SELECT b.id FROM quarry_sales_submissions a
        JOIN quarry_sales_submissions b
          ON  b.company_code  = a.company_code
          AND b.work_date     = a.work_date
          AND b.location_name IS NOT DISTINCT FROM a.location_name
          AND b.customer_name IS NOT DISTINCT FROM a.customer_name
          AND b.product_name  IS NOT DISTINCT FROM a.product_name
          AND b.tons          IS NOT DISTINCT FROM a.tons
          AND b.amount_charged IS NOT DISTINCT FROM a.amount_charged
          AND b.payment       IS NOT DISTINCT FROM a.payment
          AND b.id           <> a.id
          AND b.status        = 'submitted'
        WHERE a.id = ${id} AND a.company_code = ${companyCode}
        LIMIT 1
      `;
      if (dupe) {
        return res.status(409).json({
          error: 'A sale already submitted today matches this one exactly — same pit, customer, product, tonnage and amount. Was this a second load?',
          // The form keys off this rather than the wording, so it can offer to
          // send it anyway instead of leaving the submitter stuck at a refusal.
          code: 'duplicate',
          duplicate_of: String(dupe.id),
        });
      }

      // The grid first, the status second. A crash between them leaves a draft
      // with a row already posted, which the next submit corrects in place —
      // whereas flipping the status first and then failing would leave a sale
      // marked sent that never reached the office.
      await injectSalesRow(sql, companyCode, entryNow);

      const [updated] = await sql`
        UPDATE quarry_sales_submissions
        SET status = 'submitted', submitted_at = NOW(),
            row_id = ${salesRowId(id)}, updated_at = NOW()
        WHERE id = ${id} AND company_code = ${companyCode}
        RETURNING *
      `;
      return res.json({ ok: true, entry: dbToEntry(updated) });
    }

    // ── POST ?action=correct — the office changes a sale in the grid ──────
    if (req.method === 'POST' && q.action === 'correct') {
      const id = safeInt(q.id);
      if (!id) return res.status(400).json({ error: 'id is required' });
      if (!canOffice) {
        return res.status(403).json({ error: 'This sale is in Sales Tracking — only the quarry office can change it.' });
      }

      const { set, error } = correctionOf(req.body);
      if (error) return res.status(400).json({ error });
      await resolveListNames(sql, companyCode, set);
      // Submit let nothing blank into the grid, and a correction may not
      // leave it blank there either.
      const blank = FIELDS.find(f => Object.prototype.hasOwnProperty.call(set, f.key)
        && (set[f.key] === null || String(set[f.key]).trim() === ''));
      if (blank) return res.status(400).json({ error: `${blank.label} can't be left blank on a submitted sale.` });

      // The grid first: it is the office's book, and the one write here that
      // can be refused (somebody saving it for the whole wait) — which then
      // leaves both sides as they were.
      const expectRow = mathisExpectRow(req);
      const opts = expectRow ? { expect: expectRow } : {};
      const row = await correctSalesRow(sql, companyCode, id, set, opts);
      if (!row && opts.changed) {
        return res.status(409).json({ error: 'Changed', detail: 'That sale changed in Sales Tracking since it was read, so nothing was changed.' });
      }
      if (!row) return res.status(404).json({ error: 'That sale is no longer in Sales Tracking — it may have been removed.' });

      // Then the submission, so the scale house's list says the same. Only the
      // fields named (NULL keeps a column), so two corrections made at once
      // each keep the other's. None is left when the login that sent the sale
      // has since been deleted: the grid's row stands on its own.
      const v = k => (Object.prototype.hasOwnProperty.call(set, k) ? set[k] : null);
      const [existing] = await sql`
        SELECT * FROM quarry_sales_submissions WHERE id = ${id} AND company_code = ${companyCode}
      `;
      const amount = existing && v('tons') !== null ? amountFrom(v('tons'), existing.price_per_ton) : null;
      const [updated] = existing ? await sql`
        UPDATE quarry_sales_submissions SET
          work_date     = COALESCE(${v('work_date')}::date, work_date),
          location_id   = COALESCE(${v('location_id')}::text, location_id),
          location_name = COALESCE(${v('location_name')}::text, location_name),
          employee_id   = COALESCE(${v('employee_id')}::text, employee_id),
          employee_name = COALESCE(${v('employee_name')}::text, employee_name),
          customer_id   = COALESCE(${v('customer_id')}::text, customer_id),
          customer_name = COALESCE(${v('customer_name')}::text, customer_name),
          product_id    = COALESCE(${v('product_id')}::text, product_id),
          product_name  = COALESCE(${v('product_name')}::text, product_name),
          tons          = COALESCE(${v('tons')}::numeric, tons),
          payment       = COALESCE(${v('payment')}::text, payment),
          amount_charged = COALESCE(${amount}::numeric, amount_charged),
          updated_at    = NOW()
        WHERE id = ${id} AND company_code = ${companyCode}
        RETURNING *
      ` : [];
      const mine = expectRow ? { row: bareRow(row), version: opts.version || null } : {};
      return res.json(Object.assign({ ok: true, entry: updated ? dbToEntry(updated) : null }, mine));
    }

    // ── DELETE ────────────────────────────────────────────────────────────
    // A draft is the submitter's to throw away. A submitted sale is a row in
    // the office's grid, so removing it is the office's call — and it takes
    // the Sales Tracking row with it, because nothing else can: the blob guard
    // restores an injected row that a tab save omitted.
    if (req.method === 'DELETE') {
      const id = safeInt(q.id);
      if (!id) return res.status(400).json({ error: 'id is required' });

      const [existing] = await sql`
        SELECT * FROM quarry_sales_submissions WHERE id = ${id} AND company_code = ${companyCode}
      `;
      if (!existing) return res.status(404).json({ error: 'Sale not found' });

      if (existing.status === 'draft') {
        if (existing.user_id !== userId && !canOffice) {
          return res.status(403).json({ error: 'You can only delete your own drafts' });
        }
      } else if (!canOffice) {
        return res.status(403).json({ error: 'This sale is in Sales Tracking — only the quarry office can remove it.' });
      }

      const removed = await removeSalesRow(sql, companyCode, id, { reason: 'qsales-deleted', via: 'qsales-delete', by: payload.username || null });
      await sql`DELETE FROM quarry_sales_submissions WHERE id = ${id} AND company_code = ${companyCode}`;
      return res.json({ ok: true, removed_rows: removed });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    // Sales Tracking's list held by another writer for the whole wait:
    // nothing was changed, said in plain words.
    if (err && (err.code === 'BLOB_BUSY' || err.code === 'BLOB_NOT_SAVED')) {
      console.warn('[quarry-sales-submissions] Sales Tracking stayed busy:', err.message);
      return res.status(503).json({ error: 'Nothing was changed: someone was saving Sales Tracking. Try again in a moment.', detail: err.message });
    }
    console.error('[quarry-sales-submissions]', err.message);
    return res.status(500).json({ error: 'Database error', detail: err.message });
  }
};

// One wait budget (eight seconds) for the request's write into Sales
// Tracking, as payroll has (lib/injected-stores.js withWaitBudget).
module.exports = (req, res) => withWaitBudget(() => handleSales(req, res));

// Exposed for scripts/test-quarry-sales-submissions.js, which exercises the
// parsing and completeness rules directly rather than through a fake request.
// A Mathis card checks a correction before it is shown, with the words the
// correction answers (api/lib/mathis-actions/kinds/quarry-lines.js).
module.exports.correctionOf = correctionOf;

module.exports._test = {
  FIELDS, MAX_TONS, MAX_PRICE, VALID_STATUSES,
  safeDate, safeInt, safeStr, parseTons, parsePrice, amountFrom, priced,
  normalizeBody, missingFields,
  dbToEntry, resolveListNames, injectSalesRow, removeSalesRow, correctionOf, correctSalesRow,
};
