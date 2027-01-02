'use strict';
/**
 * GET    /api/purchase-orders?division=turf          — all POs for a division
 * PUT    /api/purchase-orders?division=turf          — full sync: { purchaseOrders: [...] }
 * POST   /api/purchase-orders?division=turf          — upsert ONE: { purchaseOrder: {...} }
 * DELETE /api/purchase-orders?division=turf&id=X     — remove ONE
 *
 * GET and PUT are what the division tabs have always used: each page owns its
 * division's list and rewrites the whole thing.
 *
 * POST and DELETE exist for central purchasing (purchase-orders.html), which
 * writes into turf, paving, kiewit and quarry and so must never rewrite a list it does
 * not own — a full PUT from it would erase whatever that division's own tab had
 * saved since it loaded. They touch one order, under a compare-and-set, and
 * reconcile that order's job cost rows server-side. See api/lib/po-sync.js.
 *
 * Read and single-order write resolve access through canAccessPODivision, so a
 * purchasing user reaches the source divisions' lists. The full-list PUT keeps
 * the plain division check: only a division's own people may replace its list.
 *
 * The `division` query param defaults to 'turf' for backward compatibility.
 * Each division's POs are stored separately in both the normalized table
 * (purchase_orders.division column) and the blob
 * (app_data key = companyCode:fct_purchase_orders:<division>).
 *
 * Frontend PO shape:
 *   { id, po_number, date_created, project_id, cost_code, sub_code, title,
 *     supplier, status, notes, status_changed_at, status_changed_by,
 *     created_at, created_by,
 *     splits: [{ id, project_id, cost_code, sub_code }],   (a split order only)
 *     lines: [{ id, invoice_num, date, qty, unit_cost, tax, tax_pct, employee,
 *              po_row_id, split }] }
 *
 * `splits` are the jobs an order books to besides its own (project_id,
 * cost_code, sub_code), and a delivery's `split` says which of them it is for
 * — blank for the order's own. Each delivery's cost row is raised on its job,
 * under that job's codes. See "One order, several jobs" in api/lib/po-sync.js.
 *
 * `created_at` / `created_by` are who raised the order and when. Set once, the
 * first time the order is stored, and kept from then on by every write here —
 * see settleCreationStamp in api/lib/po-sync.js.
 *
 * `tax_pct` is what the user types (a percentage of qty × unit_cost); `tax` is
 * the dollar amount it works out to, kept in sync by the frontend. Only `tax`
 * is mirrored to po_deliveries — the JSON blob carries `tax_pct` and is the
 * source of truth on read, so the normalized fallback below losing it is fine:
 * the frontend re-derives the percentage from the dollar amount.
 *
 * Both writes take `editedFields`, the order-level fields the page changed —
 * a list on POST, `{ [orderId]: [...] }` on PUT — and `editedLineFields`, the
 * same for each delivery's keys: `{ lineId: [...] }` on POST,
 * `{ [orderId]: { lineId: [...] } }` on PUT. Only those are taken from the
 * page's copy; the rest keep their stored values, so a copy a minute old cannot
 * blank what someone else filled in or put back a quantity someone corrected.
 * See settleHeaderFields / settleLineFigures in api/lib/po-sync.js.
 *
 * A tab sending `editedLineFields` on PUT also sends `deletedLineIds`
 * (`{ [orderId]: [...] }`) and `deletedOrderIds`, has its save merged under a
 * compare-and-set, has what it changed written to the job rows here (it no
 * longer writes them itself), and gets back `orders`: every order that came out
 * different from what it sent.
 */
const { neon } = require('@neondatabase/serverless');
const {
  requireAuth,
  requireDivision,
  normalizeDivision,
  canAccessPODivision,
  hasDivisionAccess,
  capabilities,
  poCapabilities,
  PO_SOURCE_DIVISIONS,
  PO_JOB_DIVISIONS,
  PO_GENERAL_DIVISION,
} = require('./lib/auth');
const crypto = require('crypto');
const poSync = require('./lib/po-sync');
// An order kept below level 3: its deliveries' cost rows stay (SFX-8).
const poKept = require('./lib/po-kept-rows');
const { numeric } = require('./lib/numeric');
const { pageRev } = require('./lib/page-rev');

// The only divisions a purchase order can be stored under — the source
// divisions plus the general purchasing list. purchase_orders_division_chk is
// written to match. daily_tracking_division_chk admits only the job divisions,
// which is why po-sync clears the job on a quarry or general order.
const PO_STORABLE = PO_SOURCE_DIVISIONS.concat([PO_GENERAL_DIVISION]);

// The lists the full-list PUT may replace: the ones it always could. That PUT
// is the division tabs' save, and quarry has no Purchase Orders tab — its only
// writer is central purchasing, one order at a time through POST and DELETE.
// Letting quarry through would hand any quarry role, view-only included, a way
// to replace every order purchasing filed there in one call.
const PO_PUTTABLE = PO_JOB_DIVISIONS.concat([PO_GENERAL_DIVISION]);

// ./lib/numeric, not a bare parseFloat: these are figures somebody typed, and
// parseFloat reads '1.234,56' as 1.234.
function safeFloat(v) {
  const f = numeric(v);
  return isNaN(f) ? null : f;
}

function safeDate(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  return s.length === 10 ? s : null;
}

/**
 * Which access check this request gets.
 *
 * The full-list PUT stays on requireDivision: replacing a division's entire
 * purchase-order list is something only that division's own people may do, and
 * widening it would hand central purchasing a way to wipe paving's list in one
 * call. Everything else — reading, and the single-order writes purchasing makes
 * — goes through canAccessPODivision.
 *
 * The turf default is kept for GET and PUT because tracker.html has always
 * relied on it. A single-order write has to name its division: purchasing is
 * the only caller, and one that guessed would file the order against the wrong
 * division's jobs.
 */
async function _guardFor(req, res) {
  const guarded = await _guardDivision(req, res);
  if (!guarded) return null;
  // purchase_orders' CHECK admits only the source divisions and the general
  // list (daily_tracking's, only the job divisions — po-sync clears the job on
  // anything else), while normalizeDivision accepts all sixteen and either guard
  // above passes anyone holding a role in the one they named — so a level2 fuel
  // user reached a write for `fuel`. The INSERT that violated the constraint ran
  // AFTER the blob write had committed: the order was stored, the caller was
  // told "Database error", and every retry hit the same wall. Refuse it here,
  // before anything is written, and say why. GET is untouched: reading names no
  // row in either table.
  if (req.method !== 'GET' && !PO_STORABLE.includes(guarded.division)) {
    res.status(400).json({ error: 'Purchase orders cannot be filed under this division' });
    return null;
  }
  if (req.method === 'PUT' && !PO_PUTTABLE.includes(guarded.division)) {
    res.status(400).json({ error: 'This division\'s purchase orders are saved one at a time from Purchase Orders' });
    return null;
  }
  return guarded;
}

async function _guardDivision(req, res) {
  if (req.method === 'PUT') return await requireDivision(req, res);

  const payload = await requireAuth(req, res);
  if (!payload) return null;

  const raw = (req.query && req.query.division) || (req.body && req.body.division) || null;
  const division = normalizeDivision(raw);
  if (!division) {
    if (req.method !== 'GET') {
      res.status(400).json({ error: 'division query param is required' });
      return null;
    }
    if (!canAccessPODivision(payload, 'turf')) {
      res.status(403).json({ error: 'You do not have access to this division' });
      return null;
    }
    return { payload, division: 'turf' };
  }
  if (!canAccessPODivision(payload, division)) {
    res.status(403).json({ error: 'You do not have access to this division' });
    return null;
  }
  return { payload, division };
}

/**
 * The knobs a change confirmed from a Mathis card sets on the request
 * (`req.mathis`: expectOrder, requireUniqueNumber, rowSeed, restore, release —
 * see "req.mathis" in api/lib/po-sync.js upsertPO). The action layer calls
 * this handler in-process and sets the property on the request object itself;
 * nothing a browser sends — body, query or header — can set it, because an
 * HTTP request reaches here with no `mathis` property at all. Every knob only
 * makes a write stricter or names ids, and none of them loosens a check.
 */
function mathisKnobs(req) {
  if (!req || !Object.prototype.hasOwnProperty.call(req, 'mathis')) return null;
  const m = req.mathis;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const out = {};
  if (m.expectOrder && typeof m.expectOrder === 'object' && typeof m.expectOrder.print === 'string') {
    out.expectOrder = { projection: m.expectOrder.projection || null, print: m.expectOrder.print };
  }
  if (m.requireUniqueNumber === true || m.requireUniqueNumber === 'retired') out.requireUniqueNumber = m.requireUniqueNumber;
  if (typeof m.rowSeed === 'string' && m.rowSeed.trim() && m.rowSeed.length <= 200) out.rowSeed = m.rowSeed.trim();
  if (m.restore && typeof m.restore === 'object') {
    const lineIds = Array.isArray(m.restore.lineIds) ? m.restore.lineIds.map(String).filter(Boolean).slice(0, 500) : [];
    if (m.restore.order === true || lineIds.length) out.restore = { order: m.restore.order === true, lineIds };
  }
  if (m.release && typeof m.release === 'object' && m.release.orderId && Array.isArray(m.release.rowIds)) {
    out.release = { orderId: String(m.release.orderId), rowIds: m.release.rowIds.map(String).filter(Boolean).slice(0, 500) };
    // The order the interrupted attempt sent, so the rows it changed in place
    // are set back as the stored order has them (poSync.restoreActionRows).
    const r = m.release.restore;
    if (r && typeof r === 'object' && r.sent && typeof r.sent === 'object' && !Array.isArray(r.sent)) {
      out.release.restore = {
        sent: r.sent,
        figureLineIds: Array.isArray(r.figureLineIds) ? r.figureLineIds.map(String).filter(Boolean).slice(0, 500) : [],
      };
    }
  }
  return out;
}

// Each list's name as the Purchase Orders page shows it.
const PO_LIST_LABEL = Object.freeze({
  turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio',
  quarry: 'Quarry', purchase_orders: 'General',
});

/**
 * What a refused order delete (or restore) tells the caller, in the words a
 * page shows in its toast after "Could not delete PO-0042: ". Central
 * purchasing — it may change the order (canManage, through Purchasing) but
 * not delete it — is told that plainly, and that the order is kept.
 */
function _orderRefusal(caps, division, verb) {
  const list = PO_LIST_LABEL[division] || division;
  const where = division === PO_GENERAL_DIVISION ? 'Purchasing' : list;
  const doing = verb === 'restore' ? 'Restoring' : 'Deleting';
  const takes = `${doing} a ${list} order takes level 3 or admin in ${where}.`;
  if (caps && caps.canManage) {
    return verb === 'restore'
      ? `${takes} Your Purchasing level can change ${list} orders but not restore one.`
      : `${takes} Your Purchasing level can change the order but not delete it, so it is kept.`;
  }
  return takes;
}

/**
 * What a refused move of an order from `from` into `to` tells the caller, in
 * the words the Purchase Orders page shows after "Could not move PO-0042 to
 * Paving: ".
 *
 * Into General (level 3 or admin in `from`, for everyone): "Your Purchasing
 * level" where the login reaches that division's orders only through its
 * Purchasing role, else "Your level"; and "to General", not "out of": a move
 * to another division may still be theirs.
 *
 * Into another division: refused only to a login that reaches `from`'s orders
 * only through its Purchasing role (poCapabilities canMoveOut), so always
 * "Your Purchasing level", which can move it nowhere out of `from`.
 */
function _moveRefusalText(payload, from, to) {
  const list = PO_LIST_LABEL[from] || from;
  if (to !== PO_GENERAL_DIVISION) {
    const dest = PO_LIST_LABEL[to] || to;
    return `Moving a ${list} order to ${dest} takes level 3 or admin in ${list}. `
      + `Your Purchasing level can change the order but not move it out of ${list}.`;
  }
  // The login's own role there (capabilities alone reads the flat role for a
  // division the login holds no role in), as poCapabilities reads it.
  const own = hasDivisionAccess(payload, from) && capabilities(payload, from).canUpload;
  const who = own ? 'Your level' : 'Your Purchasing level';
  // "to General", not "out of": a move to another division is still theirs.
  return `Moving a ${list} order to General takes level 3 or admin in ${list}. `
    + `${who} can change the order but not move it to General.`;
}

/**
 * Answer a move out of a division the caller may not make (see the POST):
 * into General without level 3 or admin in `from`, or into another division
 * by a login that reaches `from`'s orders only through Purchasing. Nothing is
 * written: the order stays in `from`, with its job cost rows.
 *
 * The Purchase Orders page since the first of these rules (it sends
 * `putBackOnRefusal`) and a Mathis card are answered 403 with the reason
 * (`detail`) and `moveRefused`: the division the order stays in, the list the
 * move was for (`to`) and the order as stored where it stays, so the page puts
 * its copy back where it is, says why, and saves anything else it owed.
 *
 * Anything else — above all a Purchase Orders page still open on a build from
 * before the rules, which still offers the move — is answered as a save of an
 * order somebody moved elsewhere meanwhile: { ok: true, moved: true, division:
 * <from> }, with `refused` and `detail` for a reader that knows them. That is
 * the one answer such a page puts the order back on: it lets its copy go and
 * reads the lists again at once, which shows the order where it is stored,
 * with no reload. A 403 would leave it showing the order in the other list
 * and retrying the move, refused again, on every poll — the reason the
 * "deleted stays deleted" answers below are given as landed too. Such a page
 * drops what it sent with the order (a title typed just before choosing the
 * division), so that is kept in the reject log, as the order gate keeps a
 * save of an order moved elsewhere meanwhile.
 */
async function _refuseMove(req, res, { sql, companyCode, payload, from, to, orderId, po, mathis }) {
  const detail = _moveRefusalText(payload, from, to);
  let stored = null;
  try { stored = await poSync.findPOInDivision(sql, companyCode, from, orderId); }
  catch (err) { console.error('[purchase-orders] could not read the order a refused move leaves in place:', err.message); }
  console.warn(`[purchase-orders] refused a move of order ${_logText(orderId, 80)} from ${from} to ${to === PO_GENERAL_DIVISION ? 'General' : to}`
    + ` by ${_logText(payload.username, 60)} (company ${_logText(companyCode, 20)})`);
  const body = req.body || {};
  if (mathis || body.putBackOnRefusal === true) {
    return res.status(403).json({
      error: to === PO_GENERAL_DIVISION
        ? 'You do not have permission to move this order to General'
        : 'You do not have permission to move this order out of its division',
      detail,
      moveRefused: { division: from, to, poNumber: stored ? (stored.po_number || null) : null, purchaseOrder: stored },
    });
  }
  // Not stored, and let go by the page: kept for whoever puts it back by
  // hand. Filed, as the order gate files its 'moved' answer, under the list
  // the save was sent to (scope: `to`), so the restore card of the division
  // the order stays in never counts it as an edit made after a delete there;
  // and under that division for its change log, whose administrators own the
  // order. logRejects never throws.
  await poSync.logRejects(sql, companyCode, [{
    kind: poSync.TOMB_PO, scope: to, record_id: orderId, division: from, answer: 'moved',
    userId: payload.userId, username: payload.username, via: 'po-save',
    payload: po && typeof po === 'object' ? JSON.parse(JSON.stringify(po)) : null,
  }]);
  return res.json({ ok: true, moved: true, division: from, poNumber: stored ? (stored.po_number || null) : null,
    refused: true, detail });
}

/** Text for a log line: one line, capped. */
function _logText(v, max) {
  return String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').slice(0, max);
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const guard = await _guardFor(req, res);
  if (!guard) return;
  const { payload, division } = guard;

  const { companyCode } = payload;
  const blobKey  = `${companyCode}:fct_purchase_orders:${division}`;
  const sql = neon(process.env.DATABASE_URL);

  try {
    // ── GET ──────────────────────────────────────────────────────────────
    if (req.method === 'GET') {
      // The JSON blob is the source of truth (PUT always awaits a write to it).
      const blobRows = await sql`
        SELECT value, updated_at FROM app_data WHERE key = ${blobKey}
      `;
      const blob = blobRows.length ? blobRows[0].value : null;
      const list = Array.isArray(blob) ? blob : [];
      // The version this list came from. A client that sends it back on PUT
      // gets its full-list save merged rather than clobbering anything written
      // in between — see the PUT arm.
      const updatedAt = blobRows.length ? blobRows[0].updated_at : null;
      // The PO numbers the division must not hand out again — its deleted and
      // moved-out orders', and those its Daily Tracking rows carry — for a page
      // minting the next number (purchase-orders.html nextPONumber). Asked for
      // (?retired=1), not sent on every poll: the job-row half reads the
      // division's rows. Only those above the highest number on the list
      // answered: a minter can reach no other. Advisory: a failed read
      // answers what it has.
      // A page re-reading them says where its own copy of the list ends
      // (?above=): it can be a poll behind this one.
      const pageHighest = req.query && /^\d{1,15}$/.test(String(req.query.above || '')) ? Number(req.query.above) : null;
      // retiredThrough, when set: every number up to it is taken (a run longer
      // than one read); a minter starts past it.
      const retiredFor = async l => {
        if (!(req.query && req.query.retired === '1')) return {};
        const highest = poSync.highestPONumber(l);
        const r = await poSync.retiredNumbers(sql, companyCode, division,
          { above: pageHighest == null ? highest : Math.min(pageHighest, highest) });
        return { retiredNumbers: r.numbers, ...(r.through ? { retiredThrough: r.through } : {}) };
      };

      if (list.length > 0) {
        return res.json({ purchaseOrders: list, updatedAt, ...(await retiredFor(list)) });
      }

      // ── Fallback: read from normalized table filtered by division ─────
      const poRows = await sql`
        SELECT * FROM purchase_orders
        WHERE  company_code = ${companyCode} AND division = ${division}
        ORDER  BY created_at ASC
      `;

      if (poRows.length === 0) {
        return res.json({ purchaseOrders: [], updatedAt, ...(await retiredFor([])) });
      }

      const poIds = poRows.map(r => r.id);
      // This company's deliveries only: an order id is one key across
      // companies, so another company's delivery rows can carry one of these.
      const dlRows = await sql`
        SELECT * FROM po_deliveries
        WHERE  po_id = ANY(${poIds}) AND company_code = ${companyCode}
        ORDER  BY po_id, created_at ASC
      `;

      const linesByPO = {};
      for (const d of dlRows) {
        if (!linesByPO[d.po_id]) linesByPO[d.po_id] = [];
        linesByPO[d.po_id].push({
          id:          d.line_id      || String(d.id),
          invoice_num: d.invoice_num  || '',
          date:        safeDate(d.delivery_date) || '',
          qty:         d.units_delivered != null ? String(d.units_delivered) : '',
          unit_cost:   d.unit_cost       != null ? String(d.unit_cost)       : '',
          tax:         d.tax             != null ? String(d.tax)             : '',
          employee:    d.employee        || '',
          po_row_id:   d.po_row_id       || null,
          // Which of a split order's jobs it is for; none for the order's own.
          ...(d.split_id ? { split: String(d.split_id) } : {}),
        });
      }

      const purchaseOrders = poRows.map(r => ({
        id:                r.id,
        po_number:         r.po_num          || '',
        date_created:      safeDate(r.date_created) || '',
        project_id:        r.project_id      || '',
        cost_code:         r.cost_code       || '',
        sub_code:          r.sub_code        || '',
        title:             r.title           || '',
        supplier:          r.supplier        || '',
        status:            r.status          || 'pending',
        notes:             r.notes           || '',
        origin:            r.origin          || undefined,
        status_changed_at: r.status_changed_at ? String(r.status_changed_at) : undefined,
        status_changed_by: r.status_changed_by || undefined,
        // The row's created_at is only the ORDER's creation time when the order
        // was stamped; for one raised before that it is when the row was first
        // written. created_by is what tells the two apart.
        created_at:        r.created_by && r.created_at ? new Date(r.created_at).toISOString() : undefined,
        created_by:        r.created_by      || undefined,
        // The order's other jobs, when it is split (see the column's note in
        // neon-schema.sql).
        ...(Array.isArray(r.splits) && r.splits.length ? { splits: r.splits } : {}),
        lines:             linesByPO[r.id]   || [],
      }));

      return res.json({ purchaseOrders, updatedAt, ...(await retiredFor(purchaseOrders)) });
    }

    // ── PUT (full sync) ───────────────────────────────────────────────────
    if (req.method === 'PUT') {
      // Writing the list takes a role in THIS division that may change orders —
      // the one the tabs check (perm.canEdit) before offering an edit. A
      // view-only or sales account got through on division access alone: its
      // copy was stored as sent, and the cost rows its links named were
      // reconciled against it — re-pointed, re-coded, or swept away with an
      // order it left out. The purchasing role does not count here: it is
      // what single-order saves from Purchase Orders go on (POST), and a
      // division viewer who also clerks for purchasing has no edit on the tab.
      // For the general list the division IS purchasing.
      if (!capabilities(payload, division).canUpload) {
        return res.status(403).json({ error: 'You do not have permission to change purchase orders' });
      }
      // Taking an order OFF the list is deleting it, and that takes level 3 or
      // admin in this division (canManage): the job pages draw the order's ✕
      // behind perm.canDeleteProject, which is the same rule. Level 2 changes
      // orders and deletes none, so its save keeps every stored order it
      // leaves out or names in deletedOrderIds, forced or not: the order stays
      // stored, goes back to the tab in `orders` (it draws it again) and is
      // named in `keptOrders`. That covers a tab still open on a build from
      // before the ✕ was hidden at level 2, whose ✕ deleted through this save,
      // and a hand-made request. As the gate above, it is the division's own
      // role that counts — the same rule as the DELETE below (canDeleteOrder):
      // central purchasing deletes no division's orders, and deletes General
      // orders on the Purchase Orders page, one at a time.
      const mayRemoveOrders = capabilities(payload, division).canManage === true;
      const body = req.body || {};
      const { purchaseOrders } = body;
      if (!Array.isArray(purchaseOrders)) {
        return res.status(400).json({ error: 'purchaseOrders array required' });
      }

      // Bulk-wipe protection: empty incoming list against an existing
      // non-trivial blob is almost always a client bug. Single-row deletes
      // still work. Override with ?force=1 for genuine wipes.
      // A tab that says what it deleted is judged on the merged result instead,
      // below: an empty list with every stored order named as deleted is a
      // deliberate delete, and one that merges back to orders is no wipe.
      const saysDeleted = Boolean(body.editedLineFields && typeof body.editedLineFields === 'object'
                                  && !Array.isArray(body.editedLineFields));
      if (purchaseOrders.length === 0 && req.query.force !== '1' && !saysDeleted) {
        const existing = await sql`SELECT value FROM app_data WHERE key = ${blobKey}`;
        const existingArr = Array.isArray(existing[0]?.value) ? existing[0].value : null;
        if (existingArr && existingArr.length > 1) {
          console.warn(`[purchase-orders] refused empty PUT: would have wiped ${existingArr.length} POs for ${blobKey}`);
          return res.status(409).json({
            error: 'Refusing to wipe purchase orders',
            detail: `Cannot replace ${existingArr.length} POs with an empty list. Pass ?force=1 to override.`,
          });
        }
      }

      // ── Merge anything written since the client read this list ──────────
      //
      // This arm REPLACES the division's whole list, which was safe while that
      // division's own tab was the only writer. Central purchasing writes here
      // too now, so a tab whose 60-second refresh happened to be skipped — it
      // skips while the user is typing — could save its stale list and erase an
      // order raised in the meantime, deleting the mirror row with it and
      // leaving the job charged for a purchase order that no longer exists
      // anywhere.
      //
      // A client that sends back the `updatedAt` it read gets the safe path:
      // when the stored list has moved on, an order that is in it but NOT in
      // what the client sent is one the client never saw, so it is kept. An
      // order the client did see and deliberately deleted is absent from BOTH
      // and stays deleted. `?force=1` still means exactly what it says.
      //
      // The one imprecision is a delete racing an edit of the same order: the
      // order comes back. That is the safe direction, and it is recoverable —
      // the other way round is not. A tab that says what it deleted
      // (deletedOrderIds / deletedLineIds) does not have even that.
      const baseUpdatedAt = body.baseUpdatedAt || null;
      const baseTs = baseUpdatedAt ? Date.parse(baseUpdatedAt) : NaN;

      // What the tab says it changed: the orders' own fields, and per key, the
      // deliveries'. `editedLineFields` is what a tab sends from this version
      // on, on every save, `{}` when nothing — its presence is what says the
      // tab tracks its edits per key, its deletions, and takes the merged
      // orders back (below). A tab still running older code sends none of it
      // and is handled exactly as before.
      const headerEditsByOrder = poSync.editedFieldsByOrder(body.editedFields);
      const lineEditsByOrder   = poSync.editedLineFieldsByOrder(body.editedLineFields);
      const newProtocol = lineEditsByOrder !== null;
      const NO_LINES = new Map();
      const lineEditsFor   = id => (lineEditsByOrder && lineEditsByOrder.get(String(id))) || NO_LINES;
      const headerEditsFor = id => (headerEditsByOrder && headerEditsByOrder.get(String(id))) || new Set();
      const askedDeleted = new Set(newProtocol && Array.isArray(body.deletedOrderIds)
        ? body.deletedOrderIds.slice(0, 5000).map(String) : []);
      // Below level 3 none of them is taken (mayRemoveOrders).
      const deletedOrders = mayRemoveOrders ? askedDeleted : new Set();
      const deletedLines = new Map();
      if (newProtocol && body.deletedLineIds && typeof body.deletedLineIds === 'object' && !Array.isArray(body.deletedLineIds)) {
        for (const [id, ids] of Object.entries(body.deletedLineIds).slice(0, 5000)) {
          if (Array.isArray(ids)) deletedLines.set(String(id), new Set(ids.slice(0, 2000).map(String)));
        }
      }
      const deletedLinesFor = id => deletedLines.get(String(id)) || new Set();

      // Every save but a forced one merges, under the compare-and-set below. A
      // current tab merges even with no version to send — it read the list
      // before there was one — so an order purchasing raised since is kept.
      // A tab from before the protocol (no editedLineFields) did not: with no
      // version it stored its list as sent, and _syncPOs then deleted the cost
      // rows and mirror row of every order it had never seen — one purchasing,
      // or a Mathis card, had just raised on that job. It merges now too: with
      // no version `moved` reads true, so what it never saw is kept. That
      // refuses it nothing; the worst for it is a delete that does not stick.
      // Forced only for a login that may delete: a forced save is stored as
      // sent, and so drops whatever it leaves out (mayRemoveOrders).
      const forced = req.query.force === '1' && mayRemoveOrders;
      const mergePath = !forced;
      if (!newProtocol) {
        // So the tabs still on a build from before the protocol can be found,
        // as page-rev logs old job pages: the account, and which browser.
        try {
          console.warn(`[po-put] pre-protocol save of ${division} purchase orders`
            + ` — user ${_logText(payload.username || payload.userId, 80) || 'unknown'} (${_logText(companyCode, 40)})`
            + `, ${isNaN(baseTs) ? 'no version' : 'with a version'}${forced ? ', forced' : ''}`
            + `, page build ${pageRev(req)}`
            + `, browser ${_logText((req.headers || {})['user-agent'], 160) || 'not named'}`);
        } catch { /* a log line */ }
      }
      // Who the tombstones and reject log name for what this save removes.
      const putVia = forced ? 'po-put-forced' : 'job-page-put';

      // The orders exactly as the tab sent them — every attempt below merges a
      // fresh copy, since the merge changes lines in place, and what the tab is
      // sent back is whatever came out different.
      const sentText = JSON.stringify(purchaseOrders);
      const sentById = new Map(purchaseOrders.filter(p => p && p.id).map(p => [String(p.id), JSON.stringify(p)]));
      // An order as the tab sent it — the jobs and links ITS copy had.
      const sentParsed = new Map();
      const sentOrder = id => {
        const k = String(id);
        if (!sentById.has(k)) return null;
        if (!sentParsed.has(k)) sentParsed.set(k, JSON.parse(sentById.get(k)));
        return sentParsed.get(k);
      };
      // A split order in any copy: the only orders whose deliveries can be on
      // more than one job, and so the only ones the link check below reads.
      const isSplitOrder = (...copies) => copies.some(c => c && (poSync.poSplits(c).length
        || (Array.isArray(c.lines) && c.lines.some(l => l && l.split))));

      /**
       * Deleted stays deleted (see the section of that name in po-sync.js).
       * An order the tab sends that `stored` does not have, or a delivery the
       * stored order does not have, may be one somebody deleted — or, for an
       * order, moved to another division — after the tab read it. Those are
       * looked up, and the ones whose tombstone stands (or, for an order moved
       * before there were tombstones, whose mirror row is in another
       * division) are dropped from `list` before the merge sees them: the tab
       * cannot store them again. Only what no stored copy has is looked up, so
       * a save that brings nothing new reads nothing more. Run on every attempt,
       * after that attempt's read; the forced save too — only a restore brings
       * an order back.
       *
       * Returns the list to merge, what was dropped (for the answer and the
       * reject log), and the cost rows the dropped deliveries name: those were
       * removed with them, or minted since by the tab on a copy that no longer
       * exists, and go the way a stale copy's duplicate rows go (dropRows).
       */
      async function gateSent(list, stored) {
        const storedById = new Map(stored.filter(p => p && p.id).map(p => [String(p.id), p]));
        const absent = list.filter(p => p && p.id && !storedById.has(String(p.id)));
        const lineAsks = [];
        for (const p of list) {
          const was = p && p.id ? storedById.get(String(p.id)) : null;
          if (!was || !Array.isArray(p.lines)) continue;
          const have = new Set((Array.isArray(was.lines) ? was.lines : [])
            .filter(l => l && l.id != null).map(l => String(l.id)));
          for (const l of p.lines) {
            // Never a Daily Tracking line: those are re-derived from their rows.
            if (l && l.id != null && !poSync.isDailyLine(l) && !have.has(String(l.id))) lineAsks.push({ po: p, line: l });
          }
        }
        const out = { list, orders: [], lines: [], rows: [] };
        if (!absent.length && !lineAsks.length) return out;
        const found = await poSync.readTombstones(sql, companyCode,
          absent.map(p => ({ kind: poSync.TOMB_PO, scope: division, record_id: String(p.id) }))
            .concat(lineAsks.map(a => ({ kind: poSync.TOMB_LINE, scope: '', record_id: poSync.lineTombId(a.po.id, a.line.id) }))));
        // Where each absent order's mirror row is, when that is another division.
        let elsewhere = new Map();
        if (absent.length) {
          try {
            const at = await sql`
              SELECT id, division, po_num FROM purchase_orders
              WHERE company_code = ${companyCode} AND id = ANY(${absent.map(p => String(p.id))}) AND division <> ${division}
            `;
            elsewhere = new Map((Array.isArray(at) ? at : []).map(r => [String(r.id), r]));
          } catch (err) {
            console.error('[purchase-orders] could not read where orders\' mirror rows are:', err.message);
          }
        }
        const rowsOf = (po, lines) => lines.forEach(l => {
          if (!l || poSync.isDailyLine(l) || !l.po_row_id || poSync.isInjectedRowId(l.po_row_id)) return;
          out.rows.push({ rowId: String(l.po_row_id), projectId: poSync.lineJob(po, l).project_id, poNum: String(po.po_number || '') });
        });
        const dropIds = new Set();
        for (const p of absent) {
          const t = found.get(poSync.tombKey(poSync.TOMB_PO, division, String(p.id))) || null;
          const m = elsewhere.get(String(p.id)) || null;
          let answer = t ? poSync.tombstoneAnswer(t) : null;
          // Deleted here but live in another division (the leftover of a move,
          // cleared), or moved before there were markers: where it lives.
          if (m && (!answer || answer.deleted)) answer = { moved: true, division: String(m.division), poNumber: m.po_num || null };
          if (!answer) continue;
          dropIds.add(String(p.id));
          out.orders.push({ id: String(p.id), po_number: p.po_number || '', ...answer, sent: p });
          rowsOf(p, Array.isArray(p.lines) ? p.lines : []);
        }
        const goneLines = new Map();   // order id → Set of line ids
        for (const a of lineAsks) {
          if (dropIds.has(String(a.po.id))) continue;
          const t = found.get(poSync.tombKey(poSync.TOMB_LINE, '', poSync.lineTombId(a.po.id, a.line.id)));
          if (!t) continue;
          const k = String(a.po.id);
          if (!goneLines.has(k)) goneLines.set(k, new Set());
          goneLines.get(k).add(String(a.line.id));
          out.lines.push({ orderId: k, lineId: String(a.line.id), po_number: a.po.po_number || '', line: a.line,
                           job: poSync.lineJob(a.po, a.line), deletedBy: t.deleted_by || null });
          rowsOf(a.po, [a.line]);
        }
        if (!dropIds.size && !goneLines.size) return out;
        out.list = list.filter(p => !(p && p.id && dropIds.has(String(p.id)))).map(p => {
          const gone = p && p.id ? goneLines.get(String(p.id)) : null;
          if (!gone) return p;
          return { ...p, lines: p.lines.filter(l => !(l && l.id != null && gone.has(String(l.id)))) };
        });
        return out;
      }

      /**
       * One pass of the merge, over `list` (the tab's copy) against `stored`
       * (the list as just read). Reads, but writes nothing, so the
       * compare-and-set below can run it again over a newer list.
       *
       * `gone` (gateSent): the cost rows of what the tombstone check dropped,
       * removed once the list is stored, like a stale copy's duplicates.
       */
      async function mergeInto(list, stored, moved, gone) {
        let toWrite = list;
        // Everything the merge arm put back, at any level. The response
        // reports the SUM, because an older tab withholds the new version
        // whenever this is non-zero — and a merge it is not told about is worse
        // than no merge at all: the client adopts the post-merge version, its
        // next save matches the compare-and-set, the merge does not fire, and
        // what was just recovered is written straight back out.
        let mergedLines = 0;        // deliveries the client had not seen
        let mergedLinks = 0;        // po_row_ids restored onto lines it had
        let mergedFields = 0;       // order fields kept over a copy that had not changed them
        let mergedLineFigures = 0;  // deliveries whose figures were kept the same way
        // Cost rows a stale copy minted over a stored one — and those of what
        // the tombstone check dropped.
        const supersededRows = (gone && Array.isArray(gone.rows) ? gone.rows : []).map(r => ({ ...r }));
        const jobMovedIds = new Set();
        // Deliveries this save raises a row for itself: order id → Set of line ids.
        const mintedRows = new Map();
        const noteMint = (orderId, lineId) => {
          const k = String(orderId);
          if (!mintedRows.has(k)) mintedRows.set(k, new Set());
          mintedRows.get(k).add(String(lineId));
        };
        // Every job an order books to in any of the copies at hand.
        const jobsOf = (...copies) => [...new Set(copies.flatMap(c => (c ? poSync.poProjectIds(c) : [])))];
        const storedById = new Map(stored.filter(p => p && p.id).map(p => [p.id, p]));

        // Below level 3 an order left out is kept whether or not the list moved
        // (mayRemoveOrders): that save deletes none. `refusedDeletes`: the ones
        // it set out to delete — named in deletedOrderIds, or left out of a
        // list nobody else had changed — for the answer and the log.
        let refusedDeletes = [];
        if ((moved || !mayRemoveOrders) && stored.length) {
          const sent = new Set(list.map(p => p && p.id).filter(Boolean));
          const unseen = stored.filter(p => p && p.id && !sent.has(p.id) && !deletedOrders.has(String(p.id)));
          if (!mayRemoveOrders) refusedDeletes = unseen.filter(p => !moved || askedDeleted.has(String(p.id)));
          if (unseen.length) {
            if (unseen.length > refusedDeletes.length) {
              console.warn(`[purchase-orders] merged ${unseen.length - refusedDeletes.length} order(s) the client had not seen for ${blobKey}`);
            }
            toWrite = list.concat(unseen);
          }
        }

        // ...and the orders' own fields. The tab sends every order it holds,
        // each as old as its last refresh, and storing them whole put back
        // whatever purchasing had changed since on orders the tab never
        // touched: a Turf foreman approving PO-0364 reverted PO-0365's title,
        // supplier, code and status to the blank copy the tab loaded. A tab
        // that says which fields it changed has only those taken from it —
        // see settleHeaderFields. An order the map does not name is one it
        // changed nothing on.
        //
        // Before the link checks below: they compare the job, and a stale
        // copy's old job read as the tab having MOVED the order — which
        // swept the cost rows purchasing had put on the new one.
        //
        // A current tab gets it on every save, not only when the list moved:
        // its copy can still differ where it took on a row write's echo or a
        // poll mid-save, and anything it did not mark is not its edit.
        if (headerEditsByOrder && stored.length && (moved || newProtocol)) {
          toWrite = toWrite.map(po => {
            const was = po && po.id ? storedById.get(po.id) : null;
            if (!was || po === was) return po;
            const copy = { ...po };
            const kept = poSync.settleHeaderFields(copy, was, headerEditsFor(po.id));
            // ...and the order's other jobs, job by job — see settleSplits.
            const splitsKept = poSync.settleSplits(copy, was, headerEditsFor(po.id)) ? 1 : 0;
            if (!kept.length && !splitsKept) return po;
            mergedFields += kept.length + splitsKept;
            return copy;
          });
          if (mergedFields) {
            console.warn(`[purchase-orders] kept ${mergedFields} stored order field(s) a stale copy had not changed for ${blobKey}`);
          }
        }

        // An order split between jobs ("One order, several jobs" in
        // api/lib/po-sync.js): its splits in shape, and none at all on the
        // general list, which has no jobs to split between.
        toWrite = toWrite.map(po => {
          if (!po || typeof po !== 'object' || (!('splits' in po) && PO_JOB_DIVISIONS.includes(division))) return po;
          const copy = { ...po };
          poSync.sanitizeSplits(copy, division);
          return copy;
        });

        // ...and the deliveries' figures, key by key — see settleLineFigures.
        // Not on a delivery whose job the tab just moved — the order's own job,
        // or the split the delivery is on, or the delivery to another split:
        // the tab re-minted that row from its own figures, and the order must
        // match it. Which job a delivery is on is settled first, to tell.
        const movedById = new Map();   // order id → ids of its deliveries the tab moved job
        if (newProtocol && stored.length) {
          toWrite = toWrite.map(po => {
            const was = po && po.id ? storedById.get(po.id) : null;
            if (!was || po === was) return po;
            const copy = { ...po };
            const edits = lineEditsFor(po.id);
            const keptSplit = poSync.settleLineFigures(copy, was, edits, { keys: ['split'] });
            // A split this copy dropped while a delivery is still on it stays —
            // the stored one, or the one the tab's copy had (a job somebody else
            // took off the order after the tab put a delivery on it).
            if (PO_JOB_DIVISIONS.includes(division)) poSync.keepSplitsInUse(copy, [was, sentOrder(po.id)]);
            // ...and a delivery the tab moved to another of the same job's sub
            // codes by replacing its row (a page from before one job could be
            // on an order under several codes): its new row is the tab's on
            // purpose too, the old one goes (remintedLineIds).
            const movedLines = poSync.movedLineIds(copy, was);
            poSync.remintedLineIds(copy, was, edits).forEach(id => movedLines.add(id));
            if (movedLines.size) movedById.set(String(po.id), movedLines);
            if (String(po.project_id || '') !== String(was.project_id || '')) jobMovedIds.add(String(po.id));
            const kept = poSync.settleLineFigures(copy, was, edits, { skip: movedLines });
            const n = new Set(keptSplit.concat(kept)).size;
            if (!n && copy.splits === po.splits) return po;
            mergedLineFigures += n;
            return copy;
          });
          if (mergedLineFigures) {
            console.warn(`[purchase-orders] kept the stored figures of ${mergedLineFigures} delivery line(s) a stale copy had not changed for ${blobKey}`);
          }
        }
        const movedLinesFor = id => movedById.get(String(id)) || new Set();

        // A delivery the tab deleted goes with the row the STORED order links it
        // to. The tab removes the row its own copy names, but a row purchasing
        // raised after the tab loaded is one it never knew: left behind, the
        // job stayed charged, and the same save's derivation then recorded it
        // on the order as a Daily Tracking delivery the PO tab cannot remove.
        const goneRowIds = new Set();
        if (newProtocol && deletedLines.size && stored.length) {
          for (const po of toWrite) {
            const was = po && po.id ? storedById.get(po.id) : null;
            if (!was || !Array.isArray(was.lines)) continue;
            const gone = deletedLinesFor(po.id);
            if (!gone.size) continue;
            const have = new Set((Array.isArray(po.lines) ? po.lines : []).filter(l => l && l.id != null).map(l => String(l.id)));
            for (const l of was.lines) {
              if (!l || l.id == null || !gone.has(String(l.id)) || have.has(String(l.id))) continue;
              if (poSync.isDailyLine(l) || !l.po_row_id || /^ts\d+-/.test(String(l.po_row_id))) continue;
              goneRowIds.add(String(l.po_row_id));
              supersededRows.push({
                rowId:     String(l.po_row_id),
                // The job the row is on: the delivery's, as stored — the
                // order's own, or its split's.
                projectId: poSync.lineJob(was, l).project_id,
                poNum:     String(was.po_number  || ''),
              });
            }
          }
        }

        if (moved && stored.length) {
          // ...and the same one level down. An order this client DID send may
          // still be missing deliveries added to it since — central purchasing
          // records them against this division's orders all day. Replacing the
          // order wholesale dropped those, and _syncPOs' orphan sweep then took
          // the job cost rows behind them.
          //
          // Only on a detected race, and only for deliveries absent from what
          // the client sent. A client that is up to date replaces its own
          // orders exactly as before, so removing a delivery still removes it.

          // A stored link is only worth restoring if the row it names is still
          // there. A null from the client means one of two opposite things and
          // the payload cannot tell them apart: the tab never had the link
          // (stale copy — restore it), or the user deleted that cost row on the
          // job's own daily tab and _detachLinkedRows cleared the link on
          // purpose (deliberate — leave it). Restoring the second points the
          // line at a row that no longer exists, and _ensurePOLineRow then never
          // mints a replacement because the link reads as present, so the job is
          // silently UNDER-charged. Whether the row still exists is exactly the
          // distinction, so ask.
          // The deliveries whose job the tab moved, per order — worked out with
          // the settle above for a tab that says what it changed, here for one
          // that does not. A moved delivery's link is the tab's own on purpose.
          const movedFor = (po, was) => (movedById.has(String(po.id))
            ? movedLinesFor(po.id) : poSync.movedLineIds(po, was));
          const candidateRows = [];
          for (const po of toWrite) {
            const was = po && po.id ? storedById.get(po.id) : null;
            if (!was || !Array.isArray(was.lines)) continue;
            const movedHere = movedFor(po, was);
            const mineIds = new Set((Array.isArray(po.lines) ? po.lines : [])
              .map(l => l && l.id).filter(Boolean).map(String));
            for (const l of was.lines) {
              if (l && l.id && l.po_row_id && mineIds.has(String(l.id)) && !poSync.isDailyLine(l)
                  && !movedHere.has(String(l.id))) {
                candidateRows.push(String(l.po_row_id));
              }
            }
          }
          // Advisory: it only decides whether a link is worth restoring. Its two
          // siblings in this handler are wrapped and this was not, so a dropped
          // connection on a lookup that changes nothing turned a save that used
          // to succeed into a 500 with the blob unwritten — and the division
          // tabs do not retry a non-409. On failure nothing is restored and
          // nothing is deleted for this request; the next save reads it again.
          let liveRows = new Set();
          let liveKnown = true;
          if (candidateRows.length) {
            try {
              const found = await sql`
                SELECT row_id FROM daily_tracking
                WHERE company_code = ${companyCode} AND row_id = ANY(${candidateRows})
              `;
              liveRows = new Set(found.map(r => String(r.row_id)));
            } catch (err) {
              liveKnown = false;
              console.error('[purchase-orders] could not check cost rows, skipping relink:', err.message);
            }
          }

          toWrite = toWrite.map(po => {
            const was = po && po.id ? storedById.get(po.id) : null;
            if (!was || !Array.isArray(was.lines) || !was.lines.length) return po;
            const wasById = new Map(was.lines.filter(l => l && l.id).map(l => [l.id, l]));
            const mine = Array.isArray(po.lines) ? po.lines : [];
            const have = new Set(mine.map(l => l && l.id).filter(Boolean));
            const gone = deletedLinesFor(po.id);

            // A delivery the client HAS but whose cost-row link is not the
            // stored one. Central purchasing creates those rows server-side, so
            // a tab that loaded the order beforehand carries the line either
            // with no link or — once the user touches it — with a fresh one the
            // tab minted and POSTed to /api/daily-rows itself. Both end the same
            // way if they are written: the job is charged TWICE for the one
            // delivery, and the server's original row is orphaned, because the
            // stored order then names only the tab's.
            //
            // Judging only the linkless case missed the one that matters, since
            // _ensurePOLineRow always mints before savePurchaseOrders runs. A
            // differing link is always the stale copy's: the tabs only ever
            // write po_row_id null -> new, or -> null, never one non-null value
            // over a different one.
            //
            // Unless the delivery's JOB moved — the order's own job, the split
            // it is on, or the delivery to another split. Then the tab deleted
            // its row and nulled its link deliberately, and restoring one would
            // point the line at a row that no longer exists — after which
            // _ensurePOLineRow never mints a replacement, because the link reads
            // as present, and the job is silently UNDER-charged instead.
            const movedHere = movedFor(po, was);
            let relinked = 0;
            const superseded = [];
            const kept = !liveKnown ? mine : mine.map(l => {
              if (!l || !l.id) return l;
              // A Daily Tracking line's link is its row, fixed for life, and
              // the derivation below decides whether the line stays at all.
              if (poSync.isDailyLine(l)) return l;
              if (movedHere.has(String(l.id))) return l;
              const before = wasById.get(l.id);
              if (!before || !before.po_row_id) return l;
              if (String(l.po_row_id || '') === String(before.po_row_id)) return l;
              // Gone from daily_tracking means somebody removed it deliberately.
              if (!liveRows.has(String(before.po_row_id))) return l;
              // The row the tab minted from its stale copy. Nothing references
              // it once the stored link is back, and it would charge the job on
              // its own, so it goes with the merge.
              //
              // Carried with the ORDER's project and PO number, because the id
              // itself comes from the request body and daily_tracking.row_id is
              // unique across the whole company. Deleting on the id alone let a
              // caller with a role in one division name any cost row in the
              // tenant — paving's labour, kiewit's equipment — and have it
              // destroyed by a save that answered 200. The row has to prove it
              // is this order's before it can be removed. Same reasoning as
              // ownsRow in po-sync.js, which the POST path has had all along.
              if (l.po_row_id) {
                superseded.push({
                  rowId:     String(l.po_row_id),
                  // The job the tab's row is on: the delivery's (it did not move)
                  // — or, on a split order, whichever of its jobs the tab minted it
                  // on, read at the DELETE (`jobs`): its copy may have had the
                  // delivery on another job than the order says now.
                  projectId: poSync.lineJob(po, l).project_id,
                  poNum:     String((sentOrder(po.id) || po).po_number || ''),
                  ...(isSplitOrder(po, was, sentOrder(po.id)) ? { jobs: jobsOf(po, was, sentOrder(po.id)) } : {}),
                });
              }
              relinked++;
              return { ...l, po_row_id: before.po_row_id };
            });
            if (superseded.length) supersededRows.push(...superseded);

            // The tab moved a delivery's job and removed the row its copy
            // named. A row purchasing raised for that delivery after the tab
            // loaded is one the tab never knew, so it stayed on the old job with
            // nothing naming it — the old job charged for a delivery that now
            // sits on another. It goes the way the tab's own did.
            if (movedHere.size && newProtocol) {
              for (const l of mine) {
                if (!l || !l.id || poSync.isDailyLine(l) || !movedHere.has(String(l.id))) continue;
                const before = wasById.get(l.id);
                if (!before || !before.po_row_id || poSync.isDailyLine(before)) continue;
                if (String(l.po_row_id || '') === String(before.po_row_id)) continue;
                if (/^ts\d+-/.test(String(before.po_row_id))) continue;
                supersededRows.push({
                  rowId:     String(before.po_row_id),
                  projectId: poSync.lineJob(was, before).project_id,
                  poNum:     String(was.po_number  || po.po_number || ''),
                });
              }
            }

            mergedLinks += relinked;

            // A delivery this client never saw. When its JOB moved it cannot
            // keep its link either: that row is on the old job, and because the
            // link reads as present _ensurePOLineRow never mints a replacement
            // on the new one — so the new job is never charged for the
            // delivery while the old job still is. The guard above covered the
            // relinked lines and this arm of the same block was left out.
            //
            // Not one the tab says it deleted: it removed the row with it, and
            // putting the delivery back left money on the order the job no
            // longer had — which the next purchasing save then charged again.
            const unseen = was.lines.filter(l => l && l.id && !have.has(l.id) && !gone.has(String(l.id)));
            // The split each is on stays on the order (keepSplitsInUse) — before
            // deciding whether it moved, which reads it. A tab that never saw
            // the delivery could not have seen that its split was still in use.
            let base = po;
            if (unseen.length && PO_JOB_DIVISIONS.includes(division)) {
              const probe = { splits: po.splits, lines: unseen };
              if (poSync.keepSplitsInUse(probe, [was])) base = { ...po, splits: probe.splits };
            }
            const missing = unseen.map(l => {
                // A Daily Tracking line comes back as it was stored; the
                // derivation below keeps it only while its row still names this
                // order, and its row is the field's — never swept with a move.
                if (poSync.isDailyLine(l)) return l;
                const from = poSync.lineJob(was, l).project_id;
                if (from === poSync.lineJob(base, l).project_id || !l.po_row_id) return l;
                // Removed with the move, the way the tab removes the rows for
                // the lines it did hold. Matched against the OLD job, which is
                // where the row actually sits.
                if (!/^ts\d+-/.test(String(l.po_row_id))) {
                  supersededRows.push({
                    rowId:     String(l.po_row_id),
                    projectId: from,
                    poNum:     String(was.po_number  || po.po_number || ''),
                  });
                }
                // On a split order the tab moved this delivery's job without
                // knowing of the delivery, so nothing on the tab will raise its
                // row on the new job: this save does (writeTabRows, mintLineIds).
                const to = poSync.lineJob(base, l).project_id;
                if (isSplitOrder(base, was) && to && poSync.lineHasCost(l)) {
                  noteMint(po.id, l.id);
                  return { ...l, po_row_id: crypto.randomUUID() };
                }
                return { ...l, po_row_id: null };
              });
            if (!missing.length && !relinked) return po;
            mergedLines += missing.length;
            return { ...base, lines: kept.concat(missing) };
          });
          if (mergedLines) {
            console.warn(`[purchase-orders] merged ${mergedLines} delivery line(s) the client had not seen for ${blobKey}`);
          }
          if (mergedLinks) {
            console.warn(`[purchase-orders] restored ${mergedLinks} cost-row link(s) a stale copy had dropped for ${blobKey}`);
          }
        }

        // ── A split order: every link names a row on its delivery's job ────
        // A delivery's job comes from two fields with different owners: its own
        // `split` (the tab's, when it changed it) and the job that split points
        // at (the stored one, unless the tab changed it). So the row a tab minted
        // for a delivery it moved or added can be on a job the merged order does
        // not put the delivery on — the tab moved it onto a split somebody had
        // pointed elsewhere meanwhile, or moved the order's own job while
        // somebody moved the delivery onto a split, or is a page from before
        // splits that minted every delivery's row on the order's own job. Kept,
        // the order would name a row on the wrong job, and the next save would
        // raise a second one on the right job. So the link's row is read: one on
        // another job goes (from the job it is on, when that is one of this
        // order's), and the delivery takes its stored row back if that is on the
        // right job, else a row of its own that this save raises there.
        // Only split orders are read — on any other the job is the order's own.
        if (newProtocol && PO_JOB_DIVISIONS.includes(division)) {
          const checks = [];
          for (const po of toWrite) {
            if (!po || !po.id || !sentById.has(String(po.id))) continue;
            const was = storedById.get(po.id) || null;
            const sent = sentOrder(po.id);
            if (!isSplitOrder(po, was, sent)) continue;
            const wasById = new Map(((was && Array.isArray(was.lines)) ? was.lines : [])
              .filter(l => l && l.id != null).map(l => [String(l.id), l]));
            (Array.isArray(po.lines) ? po.lines : []).forEach((l, at) => {
              if (!l || l.id == null || poSync.isDailyLine(l) || !l.po_row_id) return;
              const link = String(l.po_row_id);
              if (/^ts\d+-/.test(link)) return;
              const w = wasById.get(String(l.id)) || null;
              const storedLink = w && !poSync.isDailyLine(w) && w.po_row_id ? String(w.po_row_id) : '';
              const want = poSync.lineJob(po, l).project_id;
              const wasJob = w ? poSync.lineJob(was, w).project_id : null;
              // A link the stored order already had, on a delivery whose job did
              // not change, is the stored order's word: nothing to check. Its
              // row being gone is no reason to raise it again from here — that
              // is nearly always a row removed on purpose (the delivery deleted,
              // the order moved on, the field's own delete), which a stale copy
              // carried back; a purchasing save of the order raises a row it
              // still names, as it always has.
              if (link === storedLink && (wasJob === null || wasJob === want)) return;
              checks.push({ po, at, link, storedLink, want, was, sent });
            });
          }
          if (checks.length) {
            const ids = [...new Set(checks.flatMap(c => [c.link, c.storedLink].filter(Boolean)))];
            let where = null;
            try {
              const found = await sql`
                SELECT row_id, project_id FROM daily_tracking
                WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ANY(${ids})
              `;
              where = new Map(found.map(r => [String(r.row_id), String(r.project_id || '')]));
            } catch (err) {
              // Advisory, like the liveness read above: on a failure the links
              // stand as they came, and the next save reads them again.
              console.error('[purchase-orders] could not read where split deliveries\' rows are:', err.message);
            }
            if (where) {
              for (const c of checks) {
                const on = where.get(c.link);
                if (on === c.want) continue;
                if (on === undefined) {
                  // Not written yet — when somebody is writing it: this save, for a
                  // delivery whose figures or job it marked or whose row it mints;
                  // or the tab itself, for one its copy had on this very job (that
                  // row's write rides beside the save). Otherwise nobody is: the
                  // tab held the link from before purchasing replaced the row —
                  // moving the delivery onto a job the tab has just re-pointed —
                  // and kept, it named a row that is gone, the delivery charged to
                  // no job and every later save taking the link as the stored one.
                  const line = c.po.lines[c.at];
                  const marks = lineEditsFor(c.po.id).get(String(line.id));
                  const writes = Boolean(marks && poSync.LINE_ROW_KEYS.some(k => marks.has(k)))
                    || Boolean(mintedRows.get(String(c.po.id)) && mintedRows.get(String(c.po.id)).has(String(line.id)));
                  const sentLine = c.sent && Array.isArray(c.sent.lines)
                    ? c.sent.lines.find(x => x && String(x.id) === String(line.id)) : null;
                  if (writes || (sentLine && poSync.lineJob(c.sent, sentLine).project_id === c.want)) continue;
                }
                const jobs = jobsOf(c.po, c.was, c.sent);
                if (on !== undefined && jobs.includes(on)) {
                  supersededRows.push({ rowId: c.link, projectId: on, poNum: String((c.sent || c.po).po_number || '') });
                }
                const line = c.po.lines[c.at];
                let next;
                if (c.storedLink && c.storedLink !== c.link && where.get(c.storedLink) === c.want) {
                  next = c.storedLink;
                  mergedLinks++;
                } else if (c.want && poSync.lineHasCost(line)) {
                  next = crypto.randomUUID();
                  noteMint(c.po.id, line.id);
                } else {
                  next = null;
                }
                // A copy of the line: it may be the stored order's own object.
                c.po.lines = c.po.lines.slice();
                c.po.lines[c.at] = { ...line, po_row_id: next };
              }
            }
          }
        }

        // A delivery's row kept for this login after its old tab's refused
        // order delete (api/lib/po-kept-rows.js), that this save moves the
        // delivery off: to another job, or onto another row. The page deletes
        // the old row beside this save, and a delete of it kept there left it
        // on the old job with nothing naming it, charged there and on the new
        // job both. It goes with this save's superseded rows instead.
        {
          const keptFor = poKept.keptLogin(payload, division);
          if (keptFor && stored.length) {
            const have = new Set(supersededRows.map(r => r && String(r.rowId)));
            for (const r of await poKept.keptRowsLeft(sql, { companyCode, division, username: keptFor, stored, toWrite })) {
              if (!have.has(r.rowId)) { supersededRows.push(r); have.add(r.rowId); }
            }
          }
        }

        // Every order's Daily Tracking lines are re-derived from the job rows
        // before anything is stored — see "Deliveries recorded from Daily
        // Tracking" in api/lib/po-sync.js. A tab's copy is often a minute behind:
        // left to itself it would put back a line whose row has since moved to
        // another order or been deleted (the merge above restores any stored line
        // the copy lacks), or drop one a row sync added. The rows decide instead,
        // so what this save stores is right whatever the tab held. A failed read
        // stores the lines as they came, less any copy of a raised line's row.
        //
        // A tab that says what it changed keeps those keys of its Daily
        // Tracking lines: they are written to the rows below, which no longer
        // happens from the tab itself. And a renumbered order still owns rows
        // carrying its old number until that write lands.
        let derived = 0;
        let linkRows = [];
        if (PO_JOB_DIVISIONS.includes(division)) {
          try {
            linkRows = await poSync.fetchLinkRows(sql, companyCode, division, poSync.linkScope(toWrite));
            const opts = {};
            if (newProtocol) {
              // The rows of deliveries deleted in this save are on their way
              // out — never a Daily Tracking delivery of their own. Nor is a
              // row a stale copy minted that the relink above just replaced:
              // it is deleted once this is stored, and recorded here first it
              // showed on the order as a delivery whose row no longer exists.
              opts.raisedRowIds = [...new Set([...goneRowIds, ...supersededRows.map(r => r.rowId)])];
              opts.editedLineFields = po => lineEditsFor(po.id);
              opts.aliases = new Map(toWrite.filter(po => po && po.id).map(po => {
                const was = storedById.get(po.id);
                const old = was && was.po_number && was.po_number !== po.po_number ? [was.po_number] : [];
                return [po.id, old];
              }));
            }
            // ...nor a row of something the tombstone check dropped: it goes.
            if (gone && Array.isArray(gone.rows) && gone.rows.length) {
              opts.raisedRowIds = [...new Set([...(opts.raisedRowIds || []), ...gone.rows.map(r => r.rowId)])];
            }
            derived = poSync.deriveDailyLines(toWrite, linkRows, opts).size;
          } catch (err) {
            console.error('[purchase-orders] could not read the job rows behind Daily Tracking lines:', err.message);
            for (const po of toWrite) poSync.dropShadowedDailyLines(po);
          }
        }

        // Who raised each order, and when. A tab saves its whole list every time,
        // so without this a copy that lacked an order's stamp — or said something
        // else — would replace it. Settled against the stored list, on ?force=1
        // too: forcing is about which orders survive, not about rewriting who
        // raised them.
        poSync.settleCreationStamps(toWrite, stored, { username: payload.username });

        return {
          toWrite, stored, derived, linkRows, jobMovedIds, supersededRows, mintedRows,
          mergedLines, mergedLinks, mergedFields, mergedLineFigures, refusedDeletes,
        };
      }

      // Every merged save gets a compare-and-set: the merge is worked out
      // against the list it actually replaces, and run again if anything —
      // purchasing, a row sync, another tab — wrote in between. A tab from
      // before the protocol included: it kept the plain write until a delete's
      // tombstone had to be checked against the list it writes over. Only a
      // forced save writes plainly.
      const useCas = mergePath;
      let result = null;
      let written = null;
      let gated = null;
      for (let attempt = 0; attempt < (useCas ? poSync.CAS_ATTEMPTS : 1); attempt++) {
        let stored = [];
        let moved = false;
        let exists = false;
        let curText = null;
        if (mergePath) {
          const cur = useCas
            ? await sql`SELECT value, updated_at, updated_at::text AS updated_at_text FROM app_data WHERE key = ${blobKey}`
            : await sql`SELECT value, updated_at FROM app_data WHERE key = ${blobKey}`;
          exists  = cur.length > 0;
          stored  = exists && Array.isArray(cur[0].value) ? cur[0].value : [];
          curText = exists ? cur[0].updated_at_text : null;
          // Compare instants, not strings — the driver hands back a Date and the
          // client always sends the ISO form, so the two never match textually.
          // Comparing them as text made `moved` true on EVERY save: a deleted
          // order looked like one the client had never seen and was written
          // straight back, so no division tab could delete a purchase order at
          // all. api/data/[key].js carries the same warning over its own guard.
          const curTs = exists && cur[0].updated_at ? new Date(cur[0].updated_at).getTime() : null;
          moved = curTs !== null && (isNaN(baseTs) || curTs !== baseTs);
        } else {
          const cur = await sql`SELECT value FROM app_data WHERE key = ${blobKey}`;
          stored = cur.length && Array.isArray(cur[0].value) ? cur[0].value : [];
        }

        gated = await gateSent(JSON.parse(sentText), stored);
        result = await mergeInto(gated.list, stored, moved, gated);
        if (saysDeleted && req.query.force !== '1' && !result.toWrite.length) {
          const unexplained = stored.filter(p => p && p.id && !deletedOrders.has(String(p.id)));
          if (unexplained.length > 1) {
            console.warn(`[purchase-orders] refused empty PUT: would have wiped ${unexplained.length} POs for ${blobKey}`);
            return res.status(409).json({
              error: 'Refusing to wipe purchase orders',
              detail: `Cannot replace ${unexplained.length} POs with an empty list. Pass ?force=1 to override.`,
            });
          }
        }
        const json = JSON.stringify(result.toWrite);

        // What this save takes out of the list — orders, and deliveries of the
        // orders it keeps — tombstoned in the statement that writes it, so a
        // tab still holding them cannot store them again (writePOList). A
        // Daily Tracking line never (removedLineTombs).
        const nowById = new Map(result.toWrite.filter(p => p && p.id).map(p => [String(p.id), p]));
        const put = [];
        for (const was of stored) {
          if (!was || !was.id) continue;
          const now = nowById.get(String(was.id));
          if (!now) put.push(poSync.orderTomb(was, { division, by: payload.username, via: putVia }));
          else put.push(...poSync.removedLineTombs(was, now, { division, by: payload.username, via: putVia }));
        }
        const marks = put.length ? { companyCode, put } : null;

        if (!useCas) {
          // Always write to the division-specific JSON blob first — source of truth.
          written = (marks && await poSync.writePOList(sql, { blobKey, json, base: null, marks })) || await sql`
            INSERT INTO app_data (key, value, updated_at)
            VALUES (${blobKey}, ${json}::jsonb, NOW())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
            RETURNING updated_at
          `;
          break;
        }
        // clock_timestamp(), as casWritePOBlob: NOW() is the transaction's
        // start, and two writes could stamp the same version. With marks, the
        // same compare-and-set with the tombstones beside it ([] when it lost).
        const marked = marks
          ? await poSync.writePOList(sql, { blobKey, json, base: { exists: Boolean(exists && curText), updatedAt: curText }, marks })
          : null;
        written = marked || (exists && curText
          ? await sql`
              UPDATE app_data SET value = ${json}::jsonb, updated_at = clock_timestamp()
              WHERE key = ${blobKey} AND updated_at = ${curText}::timestamptz
              RETURNING updated_at
            `
          : await sql`
              INSERT INTO app_data (key, value, updated_at)
              VALUES (${blobKey}, ${json}::jsonb, clock_timestamp())
              ON CONFLICT (key) DO NOTHING
              RETURNING updated_at
            `);
        if (written.length) break;
        written = null;
      }
      // What the tombstone check dropped is kept, with what the tab sent for
      // it, for the restore card and the division's change log — whether or
      // not the save then landed: it was sent, and it is not stored.
      if (gated && (gated.orders.length || gated.lines.length)) {
        await poSync.logRejects(sql, companyCode, gated.orders.map(o => ({
          kind: poSync.TOMB_PO, scope: division, record_id: o.id, division,
          answer: o.moved ? 'moved' : 'deleted', userId: payload.userId, username: payload.username, via: putVia,
          payload: o.sent,
        })).concat(gated.lines.map(l => ({
          kind: poSync.TOMB_LINE, scope: '', record_id: poSync.lineTombId(l.orderId, l.lineId), division,
          answer: 'deleted', userId: payload.userId, username: payload.username, via: putVia,
          payload: { order: { id: l.orderId, po_number: l.po_number }, line: l.line },
        }))));
      }
      if (!written) {
        return res.status(409).json({
          error: 'Purchase orders not saved',
          detail: 'Someone else saved this division\'s purchase orders at the same moment. Try again.',
        });
      }
      const { toWrite, derived, supersededRows,
              mergedLines, mergedLinks, mergedFields, mergedLineFigures, refusedDeletes } = result;
      // A delete below level 3, not taken (mayRemoveOrders): logged as the
      // pre-protocol saves are, so the tabs still offering it can be found.
      if (refusedDeletes.length) {
        try {
          console.warn(`[po-put] kept ${refusedDeletes.length} ${division} purchase order(s) a save below level 3 left out or named as deleted`
            + ` — user ${_logText(payload.username || payload.userId, 80) || 'unknown'} (${_logText(companyCode, 40)})`
            + `, page build ${pageRev(req)}`);
        } catch { /* a log line */ }
      }
      // The tab that sent it may be one still drawing the order's ✕ at level
      // 2 (opened before it was hidden), whose delete also sends a DELETE of
      // each delivery's cost row, at the same moment as this save. Those rows
      // stay on the job: each is marked kept for this login now, so a row
      // delete landing after this is not done, and one that landed before is
      // put back below (api/lib/po-kept-rows.js). Only orders the save named
      // as deleted (every page build since November names them), not one it
      // merely left out.
      const namedKept = refusedDeletes.filter(p => askedDeleted.has(String(p.id)));
      const keptBy = namedKept.length ? poKept.keptLogin(payload, division) : null;
      if (keptBy) {
        const keptNow = new Map(toWrite.filter(p => p && p.id).map(p => [String(p.id), p]));
        await poKept.markKept(sql, { companyCode, division, username: keptBy,
          orders: namedKept.map(p => keptNow.get(String(p.id))).filter(Boolean) });
      }

      // What the tab changed, written to the job rows from the order as stored
      // — see writeTabRows. The tab no longer PUTs those rows whole from its
      // own copy of the job, which is what used to put a stale quantity back
      // on the job whenever someone approved or retitled an order there.
      // Straight after the blob — the order is the record — and before the
      // mirror rewrite, which loops over the whole division: a supervisor's
      // row edit landing in a longer window would be overwritten from this
      // save's copy. Also on an order whose job the tab just moved: it minted
      // the new job's rows from the figures it had then, and an edit made since
      // in the same save has to reach them. A failure is the save's: the order
      // is stored, but the job is not, and the tab keeps its marks and sends
      // them again.
      let rowsFailed = 0;
      const tabRowIds = [];
      if (newProtocol && PO_JOB_DIVISIONS.includes(division)) {
        const rowsById = new Map((result.linkRows || []).map(r => [String(r.row_id), r]));
        // The orders as stored before this save: a split's codes reach its rows
        // only when this save changed them (writeTabRows).
        const prevById = new Map((result.stored || []).filter(p => p && p.id).map(p => [String(p.id), p]));
        for (const po of toWrite) {
          if (!po || !po.id || !sentById.has(String(po.id))) continue;
          const headerEdits = headerEditsFor(po.id);
          const lineEdits = lineEditsFor(po.id);
          const mintLineIds = (result.mintedRows && result.mintedRows.get(String(po.id))) || null;
          if (!headerEdits.size && !lineEdits.size && !(mintLineIds && mintLineIds.size)) continue;
          try {
            await poSync.writeTabRows(sql, {
              companyCode, division, po, prevPO: prevById.get(String(po.id)) || null,
              headerEdits, lineEdits, rowsById, mintLineIds,
            });
          } catch (err) {
            rowsFailed++;
            console.error('[purchase-orders] could not write an order\'s changes to its cost rows:', err.message);
          }
          // The rows that write may have raised (an upsert: a delivery whose
          // figures it wrote, or one given a row of its own) — the only ones
          // it could have put back.
          const mayRaise = new Set([...poSync.rowEditedLineIds(lineEdits)].map(String)
            .concat(mintLineIds ? [...mintLineIds].map(String) : []));
          tabRowIds.push(...(Array.isArray(po.lines) ? po.lines : [])
            .filter(l => l && l.id != null && mayRaise.has(String(l.id)) && !poSync.isDailyLine(l) && l.po_row_id)
            .map(l => String(l.po_row_id)));
        }
      }
      // A row written above whose tombstone stands — deleted with its order or
      // delivery between this save's check and its write — is deleted again.
      // The tab is told (removedRowIds), so it drops its own copy.
      const swept = tabRowIds.length ? await poSync.sweepTombstonedRows(sql, companyCode, tabRowIds) : new Set();

      // Only once the blob naming the STORED links has landed: until then the
      // tab's row is the only one anything references, and deleting it first
      // would lose the delivery's cost outright if the write then failed.
      // Payroll-injected rows are never ours to remove, the same exclusion
      // _syncPOs' orphan sweep makes.
      // A split order's row (`jobs` set) is deleted from whichever of the
      // order's jobs it is actually on — the tab may have minted it on a job
      // its copy had the delivery on, not the one the order says now. Read
      // here; a row on none of the order's jobs is not this order's to delete.
      const loose = supersededRows.filter(r => r && r.rowId && Array.isArray(r.jobs));
      if (loose.length) {
        try {
          const found = await sql`
            SELECT row_id, project_id FROM daily_tracking
            WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ANY(${loose.map(r => r.rowId)})
          `;
          const on = new Map(found.map(x => [String(x.row_id), String(x.project_id || '')]));
          loose.forEach(r => { const at = on.get(r.rowId); if (at && r.jobs.includes(at)) r.projectId = at; });
        } catch (err) {
          console.error('[purchase-orders] could not read where superseded rows are:', err.message);
        }
      }
      const dropRows = supersededRows.filter(r =>
        r && r.rowId && r.projectId && !/^ts\d+-/.test(r.rowId));
      // The rows this actually removed, for the tab to drop its own copies of
      // (removedRowIds). Only those: a row that failed the checks below is
      // still on the job, and a tab that dropped it on the strength of the
      // link alone hid a row the job was still charged for.
      let removedRowIds = [...swept];
      if (dropRows.length) {
        try {
          // Every column is checked, not just the id: the division this request
          // was authorised for, the ORDER's own project and PO number, a
          // material row, and no timesheet behind it. A row that fails any of
          // them is not this order's duplicate, whatever the request called it.
          // Each row removed is tombstoned in the same statement, so the tab's
          // queued write of it cannot put it back (/api/daily-rows answers
          // 409 removed, and the tab drops it).
          const removed = await _deleteDropRows(sql, { companyCode, division, dropRows, by: payload.username, via: putVia });
          removedRowIds = removedRowIds.concat((Array.isArray(removed) ? removed : []).map(r => String(r.row_id))
            .filter(id => !swept.has(id)));
          console.warn(`[purchase-orders] removed ${removedRowIds.length} of ${dropRows.length} duplicate cost row(s) a stale copy minted for ${blobKey}`);
        } catch (err) {
          console.error('[purchase-orders] could not remove duplicate cost rows:', err.message);
        }
      }

      // Mirror to normalized table (awaited so serverless doesn't kill it).
      try { await _syncPOs(sql, companyCode, division, toWrite, { by: payload.username, via: putVia }); }
      catch (err) { console.error('[purchase-orders] normalize failed:', err.message); }

      // The kept orders' cost rows this login's row deletes took before the
      // marks above: put back, each linked to its delivery again (see
      // api/lib/po-kept-rows.js for when). Written after this save, so the
      // list the tab is sent and its version are the ones that wrote them.
      const kept = keptBy
        ? await poKept.settleKept(sql, { companyCode, division, username: keptBy, orderIds: namedKept.map(p => String(p.id)) })
        : null;
      const finalList = kept && kept.list ? kept.list : toWrite;

      if (rowsFailed) {
        return res.status(500).json({
          error: 'Saved, but the job\'s cost rows were not updated. It will be retried.',
          stored: true,
        });
      }

      // The new version, so the next save from this client takes the fast path
      // instead of re-merging against a base it already knows is stale.
      // `merged` is every level summed, not just whole orders. An older tab
      // reads it as "did the server have to put anything back" and withholds
      // the new version when it did, so a delivery or a link merged back has
      // to count too — reporting 0 for those let the next save erase them again.
      //
      // A current tab gets the orders themselves instead: every one that came
      // out different from what it sent — merged, settled, derived, stamped.
      // It takes them on wherever it has no newer edit of its own, after which
      // it does hold the stored list, and can adopt this version.
      //
      // What the tombstone check dropped counts as merged too: the tab's list
      // is behind what is stored, so an older tab must not take this version
      // (it re-reads, and its next poll drops them), and `dropped` says what
      // and why, for a page that shows it.
      const droppedOrders = gated ? gated.orders.length : 0;
      const droppedLines = gated ? gated.lines.length : 0;
      const mergedOrders = toWrite.length - (purchaseOrders.length - droppedOrders);
      const orders = newProtocol
        ? finalList.filter(po => po && po.id && sentById.get(String(po.id)) !== JSON.stringify(po))
        : undefined;
      return res.json({
        ok: true,
        updatedAt: kept && kept.list && kept.updatedAt ? kept.updatedAt : (written.length ? written[0].updated_at : null),
        // Kept fields count too: a tab told nothing was merged adopts this
        // version, its next save skips the merge, and its stale copy of those
        // fields goes straight back out.
        merged: mergedOrders + mergedLines + mergedLinks + mergedFields + mergedLineFigures + droppedOrders + droppedLines,
        mergedOrders, mergedLines, mergedLinks, mergedFields, mergedLineFigures,
        ...(droppedOrders || droppedLines ? { dropped: {
          orders: gated.orders.map(o => ({ id: o.id, po_number: o.po_number,
            // A whole-list save carries every order: whether it carried an
            // edit of this one (only then was a change of the user's lost).
            edited: headerEditsFor(o.id).size > 0 || lineEditsFor(o.id).size > 0 || deletedLinesFor(o.id).size > 0,
            ...(o.moved ? { moved: true, division: o.division } : { deleted: true, deletedBy: o.deletedBy || null }) })),
          // As the purchasing POST names one (droppedLineOf): its date,
          // invoice and job row, so the page can name it without the copy
          // its adopt has just let go; and whether this save carried an edit
          // of it — only then was a change of the user's not kept.
          lines: gated.lines.map(l => ({ orderId: l.orderId, lineId: l.lineId, po_number: l.po_number,
            date: (l.line && l.line.date) || null, invoice_num: (l.line && l.line.invoice_num) || null,
            project_id: (l.job && l.job.project_id) || null, cost_code: (l.job && l.job.cost_code) || '',
            sub_code: (l.job && l.job.sub_code) || '',
            edited: lineEditsFor(l.orderId).has(String(l.lineId)),
            deleted: true, deletedBy: l.deletedBy || null })),
        } } : {}),
        // Orders whose Daily Tracking lines the job rows changed from what the
        // tab sent: its copy is behind, and it re-reads the list.
        derived,
        ...(orders ? { orders } : {}),
        ...(removedRowIds.length ? { removedRowIds } : {}),
        // Orders this save set out to delete and did not (mayRemoveOrders):
        // still stored, and in `orders` for the tab to draw again.
        ...(refusedDeletes.length ? { keptOrders: refusedDeletes.map(p => ({
          id: String(p.id), po_number: p.po_number || '',
          reason: 'Deleting an order takes level 3 or admin in this division.',
        })) } : {}),
        // Their cost rows put back on the job (above): an open page takes
        // them back with its next read of the rows.
        ...(kept && kept.restoredRowIds.length ? { restoredRowIds: kept.restoredRowIds } : {}),
      });
    }

    // ── POST (upsert one) ─────────────────────────────────────────────────
    // What central purchasing saves with. One order, merged into this
    // division's list under a compare-and-set, with its job cost rows
    // reconciled in the same call.
    if (req.method === 'POST') {
      // Reaching a division's orders and being allowed to WRITE them are
      // different questions. A purchasing clerk given view-only rights must not
      // be able to raise an order against a paving job, and the answer has to
      // come from their purchasing level — payload.role is their TURF role and
      // would answer about the wrong division entirely.
      if (!poCapabilities(payload, division).canUpload) {
        return res.status(403).json({ error: 'You do not have permission to change purchase orders' });
      }

      // ── POST ?reconcile=1 — record the job rows that name an order ──────
      // The division pages ask once per load: every job row that names one of
      // its job's orders and is not on it yet — entered before Daily Tracking
      // fed the orders, or by a path that has not — is recorded, and every
      // Daily Tracking line whose row has moved on is dropped. The server
      // reads the rows itself, all of them, rather than trusting what a page
      // happened to hold. Answers with the list so the page can take it on.
      if (req.query.reconcile === '1' || (req.body || {}).reconcile === true) {
        const result = await poSync.reconcileDailyLines(sql, { companyCode, division });
        if (!result.ok) {
          return res.status(409).json({
            error: 'Purchase orders not reconciled',
            detail: 'Someone else is editing this division\'s purchase orders right now. Try again.',
          });
        }
        const at = await sql`SELECT updated_at FROM app_data WHERE key = ${blobKey}`;
        return res.json({
          ok: true,
          changed: result.changed.length,
          purchaseOrders: result.list || [],
          updatedAt: at.length ? at[0].updated_at : null,
        });
      }
      // ── req.mathis.release — the clean-up of an interrupted card ─────────
      // The cost rows a create confirmed from a card raised under its own
      // derived ids (rowSeed) and never stored an order for: deleted in this
      // division when no stored order names them, each tombstoned. And the
      // rows the stored order owns that the attempt changed in place (an edit
      // re-coded or re-figured them before its list write died): set back as
      // the stored order has them. Only ever in-process (mathisKnobs); a page
      // cannot ask for it.
      const knobs = mathisKnobs(req);
      if (knobs && knobs.release) {
        const out = knobs.release.rowIds.length ? await poSync.releaseActionRows(sql, {
          companyCode, division, orderId: knobs.release.orderId, rowIds: knobs.release.rowIds,
          username: payload.username, via: 'mathis-release',
        }) : { released: 0, rowIds: [] };
        const back = knobs.release.restore ? await poSync.restoreActionRows(sql, {
          companyCode, division, orderId: knobs.release.orderId,
          sent: knobs.release.restore.sent, figureLineIds: knobs.release.restore.figureLineIds,
        }) : { restored: 0, rowIds: [] };
        return res.json({ ok: true, released: out.released || 0, rowIds: out.rowIds || [],
          restored: back.restored || 0, restoredIds: back.rowIds || [] });
      }

      const po = (req.body || {}).purchaseOrder;
      if (!po || typeof po !== 'object' || Array.isArray(po)) {
        return res.status(400).json({ error: 'purchaseOrder object required' });
      }
      if (!po.id) {
        return res.status(400).json({ error: 'purchaseOrder.id is required' });
      }
      if (po.lines != null && !Array.isArray(po.lines)) {
        return res.status(400).json({ error: 'purchaseOrder.lines must be an array' });
      }
      // Deliveries the caller deliberately removed. Everything else the stored
      // order carries but this request omits is a delivery the caller never saw
      // — somebody else added it — and is kept rather than dropped.
      const deletedLineIds = Array.isArray((req.body || {}).deletedLineIds)
        ? (req.body || {}).deletedLineIds.map(String).slice(0, 500)
        : [];
      // Deliveries the caller deliberately EDITED. For a line recorded from a
      // Daily Tracking row the row is the truth, so a figure it carries is only
      // taken — and written to the row — when the caller says it changed it.
      // Anything else is a re-sent copy, and the row's own figures stand.
      const editedLineIds = Array.isArray((req.body || {}).editedLineIds)
        ? (req.body || {}).editedLineIds.map(String).slice(0, 500)
        : [];
      // The order's own fields the caller changed — title, status, code and the
      // rest. Every other field keeps its stored value, so a screen holding an
      // older copy cannot blank what somebody else filled in by approving it.
      // Absent — a page still running older code — and the order is stored
      // whole, as it always was. See settleHeaderFields in api/lib/po-sync.js.
      const editedFields = Array.isArray((req.body || {}).editedFields)
        ? (req.body || {}).editedFields.map(String).slice(0, 50)
        : null;
      // ...and its deliveries' keys, `{ lineId: [key, ...] }`. Every other key
      // of a delivery the stored order also has keeps its stored value, and
      // only a delivery whose figures changed has them written to its job row.
      // Absent and deliveries are stored whole, as before. See
      // settleLineFigures in api/lib/po-sync.js.
      const rawLineFields = (req.body || {}).editedLineFields;
      const editedLineFields = rawLineFields && typeof rawLineFields === 'object' && !Array.isArray(rawLineFields)
        ? rawLineFields : null;

      // The division the order was stored under before this save. Purchasing
      // sends it when someone re-ties an order to a different division, so the
      // order moves lists instead of existing in two at once.
      const from = normalizeDivision(req.query.from);
      if (req.query.from && !from) {
        return res.status(400).json({ error: 'Unknown `from` division' });
      }
      if (from && from !== division && !canAccessPODivision(payload, from)) {
        return res.status(403).json({ error: 'You do not have access to the division this order is moving from' });
      }
      // A move takes the order, and the cost rows behind it, out of the list it
      // leaves: that takes the right to change that division's orders, as the
      // central page asks before it offers the move. Read access let an account
      // that may edit one division pull another's orders out of it.
      if (from && from !== division && !poCapabilities(payload, from).canUpload) {
        return res.status(403).json({ error: 'You do not have permission to change the purchase orders of the division this order is moving from' });
      }
      // A move OUT of a division INTO General takes the order off that
      // division's list, and its job cost rows with it, into purchasing's own
      // list, where Purchasing level 3 and admin delete it. So it takes what
      // deleting the order where it is takes (canDeleteOrder): level 3 or admin
      // in that division itself — the owner's call (2027-01-01): central
      // purchasing cannot take a division's order away, whether by a delete or
      // by a move to General and a delete there. Moves between two divisions
      // are checked below; out of General into a division keeps the rule
      // above. Nothing is written; see _refuseMove for what the caller is
      // answered.
      if (from && from !== division && division === PO_GENERAL_DIVISION && from !== PO_GENERAL_DIVISION) {
        const srcCaps = poCapabilities(payload, from);
        if (!srcCaps.canDeleteOrder) {
          return _refuseMove(req, res, { sql, companyCode, payload, from, to: division, orderId: String(po.id), po, mathis: Boolean(knobs) });
        }
      }
      // A move OUT of a division INTO ANOTHER division takes the order off
      // that division's list the same way, and lands it where a level 3 or
      // admin of that list deletes it. So a login that reaches the division's
      // orders only through its Purchasing role (central purchasing, at any
      // Purchasing level) needs level 3 or admin in that division itself, as
      // deleting the order there does; one whose own role there changes orders
      // (level 2 and up) moves them as before (poCapabilities canMoveOut). The
      // owner's call (2027-01-01): central purchasing cannot take a division's
      // order away by moving it into a division where it deletes orders and
      // deleting it there, and a Purchasing level 2 move no longer takes the
      // job's cost rows off. Out of General into a division keeps the rule
      // above. Nothing is written; answered as the move to General is.
      if (from && from !== division && division !== PO_GENERAL_DIVISION && from !== PO_GENERAL_DIVISION
          && !poCapabilities(payload, from).canMoveOut) {
        return _refuseMove(req, res, { sql, companyCode, payload, from, to: division, orderId: String(po.id), po, mathis: Boolean(knobs) });
      }

      // Restoring a deleted order takes the right to delete one (the DELETE's
      // canDeleteOrder, below), whoever deleted it; a delivery, the right to
      // change the order, which this POST already checked.
      if (knobs && knobs.restore && knobs.restore.order) {
        const resCaps = poCapabilities(payload, division);
        if (!resCaps.canDeleteOrder) {
          return res.status(403).json({ error: 'You do not have permission to restore purchase orders',
            detail: _orderRefusal(resCaps, division, 'restore') });
        }
      }

      const result = await poSync.upsertPO(sql, {
        companyCode,
        division,
        po: { ...po, lines: Array.isArray(po.lines) ? po.lines : [] },
        from,
        deletedLineIds,
        editedLineIds,
        editedFields,
        editedLineFields,
        // Stamped as who raised the order only if it is new and the page sent
        // no stamp of its own — and named on the tombstones and reject log.
        username: payload.username,
        userId: payload.userId,
        ...(knobs ? { via: 'mathis' } : {}),
        ...(knobs && knobs.expectOrder ? { expectOrder: knobs.expectOrder } : {}),
        ...(knobs && knobs.requireUniqueNumber ? { requireUniqueNumber: knobs.requireUniqueNumber } : {}),
        ...(knobs && knobs.rowSeed ? { rowSeed: knobs.rowSeed } : {}),
        ...(knobs && knobs.restore ? { restore: knobs.restore } : {}),
      });
      // Deleted stays deleted: a save of an order somebody deleted, or moved to
      // another division, since this tab read it. Answered as landed — the PO
      // page then drops it from what it still owes, and its next poll takes the
      // list without it, where a refusal would have it retried with an error on
      // every poll — and nothing is written: what it carried is in the reject
      // log, for the restore card. No `purchaseOrder`: there is none stored.
      if (result.ok && (result.deleted || result.moved)) {
        return res.json(result.moved
          ? { ok: true, moved: true, division: result.division, poNumber: result.poNumber || null }
          : { ok: true, deleted: true, poNumber: result.poNumber || null,
              deletedBy: result.deletedBy || null, deletedAt: result.deletedAt || null });
      }
      // A change confirmed from a card that the order no longer matches
      // (expectOrder), or whose number is taken, or a restore of an order that
      // lives on in another division ('elsewhere', naming it): nothing written.
      if (result.aborted) {
        return res.status(409).json({ error: 'Changed', reason: result.reason || 'stale',
          ...(result.reason === 'elsewhere' && result.division ? { division: result.division } : {}) });
      }
      if (!result.ok) {
        return res.status(409).json({
          error: 'Purchase order not saved',
          detail: 'Someone else is editing this division\'s purchase orders right now. Try again.',
        });
      }
      // The saved order goes back because syncPOCostRows mints po_row_id on any
      // line that did not have one. A client that kept its own copy instead
      // would create a second cost row for that line on the next save.
      //
      // staleCopy means the order saved but the division it moved FROM still
      // lists it. The client keeps its record of where the order was last
      // stored so the next save repeats the move — see savePO in
      // purchase-orders.html.
      return res.json({
        ok: true,
        purchaseOrder: result.purchaseOrder,
        rows: result.rows,
        staleCopy: Boolean(result.staleCopy),
        mergedLines: result.mergedLines || 0,
        // Deliveries it carried that somebody deleted since that copy was read
        // ({ lines: [{ orderId, lineId, po_number, date, deleted, deletedBy }] },
        // as the whole-list PUT's): not stored, kept in the reject log, and
        // named here so the page can say the change was not kept. A page from
        // before this ignores it.
        ...(result.dropped ? { dropped: result.dropped } : {}),
      });
    }

    // ── DELETE (one) ──────────────────────────────────────────────────────
    if (req.method === 'DELETE') {
      // Deleting an order removes the job's cost rows with it. It takes level 3
      // or admin in the division the order is in (canDeleteOrder): central
      // purchasing's level changes a division's orders but no longer deletes
      // them (the owner's call, 2026-12-30), and Purchasing's own level 3 and
      // admin still delete General orders. A page still open on a build that
      // drew the ✕ for central purchasing gets this refusal, says so in its
      // toast (`detail`) and keeps the order on screen.
      const delCaps = poCapabilities(payload, division);
      if (!delCaps.canDeleteOrder) {
        return res.status(403).json({ error: 'You do not have permission to delete purchase orders',
          detail: _orderRefusal(delCaps, division, 'delete') });
      }
      const id = String(req.query.id || '').trim();
      if (!id) return res.status(400).json({ error: 'id query param is required' });

      const knobs = mathisKnobs(req);
      const result = await poSync.removePO(sql, {
        companyCode, division, poId: id,
        // Named on the order's tombstone and its rows'.
        username: payload.username,
        ...(knobs ? { via: 'mathis' } : {}),
        ...(knobs && knobs.expectOrder ? { expectOrder: knobs.expectOrder } : {}),
      });
      // A delete confirmed from a card the order no longer matches.
      if (result.aborted) {
        return res.status(409).json({ error: 'Changed', reason: result.reason || 'stale' });
      }
      if (!result.ok) {
        return res.status(409).json({
          error: 'Purchase order not deleted',
          detail: 'Someone else is editing this division\'s purchase orders right now. Try again.',
        });
      }
      return res.json({ ok: true, found: result.found, rowsRemoved: result.rowsRemoved });
    }

    return res.status(405).json({ error: 'Method not allowed' });

  } catch (err) {
    // Logged in full, never echoed: the driver's message carries constraint,
    // table and column names, and the client has nothing to do with them.
    console.error('[purchase-orders]', err.message);
    // One handler covers every method, so it cannot say "save" for all of them —
    // a failed GET told the user their save had not landed when they had not
    // saved anything, and a failed DELETE told them the same about a delete.
    const doing = req.method === 'GET'    ? 'load the purchase orders'
                : req.method === 'DELETE' ? 'delete the purchase order'
                : 'save the purchase order';
    return res.status(500).json({ error: `Could not ${doing}. Try again.` });
  }
};

async function _syncPOs(sql, companyCode, division, list, tomb) {
  const incomingIds = list.map(p => p && p.id).filter(Boolean);

  // Defense in depth: even if an empty list slips past the upstream guard,
  // refuse to wipe the mirror table — leaves a recovery option intact.
  if (incomingIds.length === 0) return;

  // Remove POs for this division that are no longer in the list.
  //
  // The job cost rows they created go first. A division tab deleting its own
  // order removes them client-side as it goes, so this is normally a no-op —
  // but it is not for an order that tab never held, and a dropped order whose
  // rows survive leaves the job charged for material with no purchase order
  // anywhere behind it. Cheap, and it makes the invariant hold whatever the
  // client did or failed to do.
  //
  // Not a Daily Tracking line's row (line id 'dr-<row>'): that is the field's
  // entry on its job, and it outlives the order it named.
  const goneRows = await sql`
    SELECT d.po_row_id
    FROM   po_deliveries d
    JOIN   purchase_orders p ON p.id = d.po_id
    WHERE  d.company_code = ${companyCode}
      AND  p.company_code = ${companyCode}
      AND  p.division = ${division}
      AND  p.id <> ALL(${incomingIds})
      AND  d.po_row_id IS NOT NULL
      AND  COALESCE(d.line_id, '') NOT LIKE 'dr-%'
  `;
  const orphanIds = goneRows
    .map(r => r.po_row_id)
    .filter(id => id && !/^ts\d+-/.test(String(id)));   // never a payroll-injected row
  if (orphanIds.length) {
    // Each tombstoned in the same statement (`tomb`: who, and which save), so
    // a job page's queued write of one cannot put it back.
    let done = false;
    if (tomb) {
      try {
        await sql`
          WITH d AS (
            DELETE FROM daily_tracking
            WHERE company_code = ${companyCode} AND row_id = ANY(${orphanIds})
              AND division = ${division} AND timesheet_entry_id IS NULL
            RETURNING row_id, division, po_num, to_jsonb(daily_tracking.*) AS snap
          ), t AS (
            INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason,
                                           po_number, snapshot, deleted_by, via)
            SELECT ${companyCode}::text, 'daily_row', d.division, d.row_id, d.division, 'deleted',
                   d.po_num, d.snap, ${tomb.by || null}::text, ${tomb.via || null}::text
            FROM d
            ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
              deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
              po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id,
              deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
            RETURNING record_tombstones.record_id
          )
          SELECT row_id FROM d
        `;
        done = true;
      } catch (err) {
        if (!_tombMissing(err)) throw err;
      }
    }
    if (!done) {
      await sql`
        DELETE FROM daily_tracking
        WHERE company_code = ${companyCode} AND row_id = ANY(${orphanIds})
          AND division = ${division} AND timesheet_entry_id IS NULL
      `;
    }
  }

  await sql`
    DELETE FROM purchase_orders
    WHERE company_code = ${companyCode} AND division = ${division}
      AND id <> ALL(${incomingIds})
  `;

  for (const po of list) {
    if (!po || !po.id) continue;

    // As in mirrorOnePO: the order's creation stamp where it has one, and the
    // row's own first-written time where it does not.
    const createdAt = poSync.safeTimestamp(po.created_at);
    const mirrored = await sql`
      INSERT INTO purchase_orders (
        id, company_code, division, po_num, title, supplier, project_id,
        cost_code, sub_code, status, notes, origin,
        date_created, status_changed_at, status_changed_by, updated_at,
        created_at, created_by, splits
      ) VALUES (
        ${po.id}, ${companyCode}, ${division},
        ${po.po_number      || ''},
        ${po.title          || null},
        ${po.supplier       || null},
        ${po.project_id     || null},
        ${po.cost_code      || null},
        ${po.sub_code       || null},
        ${po.status         || 'pending'},
        ${po.notes          || null},
        ${po.origin         || null},
        ${safeDate(po.date_created)},
        ${po.status_changed_at || null},
        ${po.status_changed_by || null},
        NOW(),
        COALESCE(${createdAt}::timestamptz, NOW()),
        ${po.created_by     || null},
        ${poSync.splitsJson(po)}::jsonb
      )
      ON CONFLICT (id) DO UPDATE SET
        division           = EXCLUDED.division,
        po_num             = EXCLUDED.po_num,
        title              = EXCLUDED.title,
        supplier           = EXCLUDED.supplier,
        project_id         = EXCLUDED.project_id,
        cost_code          = EXCLUDED.cost_code,
        sub_code           = EXCLUDED.sub_code,
        status             = EXCLUDED.status,
        notes              = EXCLUDED.notes,
        origin             = EXCLUDED.origin,
        date_created       = EXCLUDED.date_created,
        status_changed_at  = EXCLUDED.status_changed_at,
        status_changed_by  = EXCLUDED.status_changed_by,
        updated_at         = NOW(),
        created_at         = COALESCE(${createdAt}::timestamptz, purchase_orders.created_at),
        created_by         = EXCLUDED.created_by,
        splits             = EXCLUDED.splits
      -- The key is the order id alone, across companies: another company's
      -- order with this id is never written over (it took this list's values,
      -- division included, and kept its company). As in po-sync's mirrorOnePO.
      WHERE purchase_orders.company_code = EXCLUDED.company_code
      RETURNING id
    `;
    // Another company's order: this company's deliveries do not go under its
    // id either. The order is in this division's list, which is what the
    // page reads.
    if (Array.isArray(mirrored) && !mirrored.length
        && ((await sql`SELECT 1 FROM purchase_orders WHERE id = ${po.id} AND company_code <> ${companyCode} LIMIT 1`) || []).length) {
      console.warn(`[purchase-orders] left order ${po.id} out of ${companyCode}'s mirror: another company's order holds that id`);
      continue;
    }

    // Bulk-wipe protection for delivery records: only wipe-and-reinsert
    // when we actually have lines to write back. If lines is empty against
    // a PO with multiple existing deliveries, that's almost always a bug
    // (PO was edited without loading its full lines) and would silently
    // destroy the user's delivery history. The count==1 case still wipes
    // so a genuine "delete last delivery" still works.
    const lines = Array.isArray(po.lines) ? po.lines : [];
    if (lines.length > 0) {
      await sql`DELETE FROM po_deliveries WHERE po_id = ${po.id} AND company_code = ${companyCode}`;
    } else {
      const [{ count }] = await sql`
        SELECT COUNT(*)::int AS count FROM po_deliveries
        WHERE po_id = ${po.id} AND company_code = ${companyCode}
      `;
      if (count > 1) {
        console.warn(`[purchase-orders] refused empty lines for PO ${po.id}: ${count} deliveries would have been wiped`);
      } else if (count === 1) {
        await sql`DELETE FROM po_deliveries WHERE po_id = ${po.id} AND company_code = ${companyCode}`;
      }
    }
    for (const line of lines) {
      if (!line) continue;
      const qty = safeFloat(line.qty)       ?? 0;
      const uc  = safeFloat(line.unit_cost) ?? 0;
      const tax = safeFloat(line.tax)       ?? 0;
      await sql`
        INSERT INTO po_deliveries (
          po_id, company_code,
          line_id, invoice_num, delivery_date,
          units_delivered, unit_cost, delivery_cost,
          tax, employee, po_row_id, split_id
        ) VALUES (
          ${po.id}, ${companyCode},
          ${line.id          || null},
          ${line.invoice_num || null},
          ${safeDate(line.date)},
          ${qty}, ${uc}, ${qty * uc},
          ${tax},
          ${line.employee    || null},
          ${line.po_row_id   || null},
          ${poSync.lineJob(po, line).split || null}
        )
      `;
    }
  }
}

/** The tombstone tables not in this database yet (see po-sync's _tombTableMissing). */
function _tombMissing(err) {
  const msg = String((err && err.message) || '');
  return Boolean(err) && (err.code === '42P01' || /relation "record_tombstone/i.test(msg));
}

/**
 * The full-list PUT's delete of a stale copy's duplicate rows — and of the
 * rows of what its tombstone check dropped — held to being this order's rows
 * (the division, the order's project and number, a material row with no
 * timesheet behind it), each removed row tombstoned in the same statement.
 * Without the tombstone tables, the plain delete it always was.
 */
async function _deleteDropRows(sql, { companyCode, division, dropRows, by, via }) {
  const ids = dropRows.map(r => r.rowId);
  const jobs = dropRows.map(r => r.projectId);
  const nums = dropRows.map(r => r.poNum);
  try {
    return await sql`
      WITH gone AS (
        DELETE FROM daily_tracking d
        USING  unnest(${ids}::text[], ${jobs}::text[], ${nums}::text[]) AS t(row_id, project_id, po_num)
        WHERE  d.company_code = ${companyCode}
          AND  d.division     = ${division}
          AND  d.row_id       = t.row_id
          AND  d.project_id   = t.project_id
          AND  COALESCE(d.po_num, '') = t.po_num
          AND  d.field_type   = 'Material'
          AND  d.timesheet_entry_id IS NULL
        RETURNING d.row_id, d.division, d.po_num, to_jsonb(d.*) AS snap
      ), tb AS (
        INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason,
                                       po_number, snapshot, deleted_by, via)
        SELECT ${companyCode}::text, 'daily_row', gone.division, gone.row_id, gone.division, 'deleted',
               gone.po_num, gone.snap, ${by || null}::text, ${via || null}::text
        FROM gone
        ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
          deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
          po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id,
          deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
        RETURNING record_tombstones.record_id
      )
      SELECT row_id FROM gone
    `;
  } catch (err) {
    if (!_tombMissing(err)) throw err;
  }
  return sql`
    DELETE FROM daily_tracking d
    USING  unnest(${ids}::text[], ${jobs}::text[], ${nums}::text[]) AS t(row_id, project_id, po_num)
    WHERE  d.company_code = ${companyCode}
      AND  d.division     = ${division}
      AND  d.row_id       = t.row_id
      AND  d.project_id   = t.project_id
      AND  COALESCE(d.po_num, '') = t.po_num
      AND  d.field_type   = 'Material'
      AND  d.timesheet_entry_id IS NULL
    RETURNING d.row_id
  `;
}
