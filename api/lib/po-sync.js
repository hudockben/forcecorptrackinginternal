'use strict';
/**
 * Single-purchase-order writes, for central purchasing.
 *
 * The division pages (tracker / paving / kiewit) save purchase orders by
 * PUTting their whole list back. That is fine while one division's own tab is
 * the only writer: whoever saves last wins, and they were both editing the same
 * screen. Central purchasing breaks that assumption — purchase-orders.html
 * writes into turf, paving, kiewit and quarry, so a full-list PUT from it would erase
 * whatever that division's own tab had saved in the meantime.
 *
 * So purchasing never PUTs a list. It upserts ONE order at a time through
 * upsertPO / removePO below, which read-modify-write the division's blob under
 * a compare-and-set on app_data.updated_at and retry when they lose the race.
 * Two writers can then both land: the loser re-reads the winner's list and
 * merges onto it.
 *
 * The order is stored in the blob of the division it is tied to, not in a list
 * of purchasing's own. That is what makes "an order raised against paving shows
 * up in paving's Purchase Orders tab" true with no sync step and no second copy
 * — paving's page reads the same key it always did. Orders tied to no division
 * are the exception and live under PO_GENERAL_DIVISION.
 */

const crypto = require('crypto');
const { PO_GENERAL_DIVISION, PO_JOB_DIVISIONS, PO_SOURCE_DIVISIONS } = require('./auth');
const { numeric } = require('./numeric');

// How many times a losing writer re-reads and retries before giving up. Each
// attempt is one round trip; a genuine pile-up on one division's list resolves
// well inside this, and the 409 that follows is honest rather than silent.
const CAS_ATTEMPTS = 6;

// Rows auto-injected by a payroll approval carry a server-minted row_id of the
// form "ts<entryId>-…". Only payroll may create or remove them — see the note
// in api/daily-rows.js. Nothing here should ever touch one, but a PO line whose
// po_row_id had been corrupted into pointing at one would otherwise delete a
// timesheet row on the next save.
function isInjectedRowId(id) {
  return /^ts\d+-/.test(String(id == null ? '' : id));
}

// Quantities and costs arrive as strings typed on a phone or read off a
// photograph, so both go through the shared reading in ./numeric first — a bare
// parseFloat stops at a comma and drops the cents from '360,82'.
function safeFloat(v) {
  const f = numeric(v);
  return isNaN(f) ? null : f;
}

function floatOrZero(v) {
  const f = numeric(v);
  return isNaN(f) ? 0 : f;
}

function safeDate(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  return s.length === 10 ? s : null;
}

function blobKeyFor(companyCode, division) {
  return `${companyCode}:fct_purchase_orders:${division}`;
}

/** Mirrors the frontend's _lineAmt: quantity × unit cost, blanks reading as 0. */
function lineAmt(line) {
  return floatOrZero(line && line.qty) * floatOrZero(line && line.unit_cost);
}

/**
 * Tax on a delivery line, in dollars.
 *
 * Tax is entered as a PERCENTAGE of the line amount and the frontend mirrors
 * the resulting dollars into `tax` so every downstream reader still sees an
 * amount. Three cases, and they are the three the division tabs distinguish
 * between (_lineTax and _recalcLineTax in tracker.html):
 *
 *   tax_pct absent   a line saved before the percentage field existed. Its
 *                    stored dollar figure is all there is, so use it.
 *   tax_pct blank    the user cleared the field, which means no tax. NOT a
 *                    fall back to `tax`: that still holds whatever the
 *                    percentage last wrote there, so falling back would revive
 *                    a tax that was just removed — and charge the job for it.
 *   tax_pct set      a percentage of the line amount.
 *
 * The blank case is why this is not simply `pct ?? dollars`. The frontend keeps
 * `tax` in step as the user types, but a job's costs should not depend on a
 * client having done that.
 */
function lineTax(line) {
  if (!line) return 0;
  if (line.tax_pct == null) return floatOrZero(line.tax);
  const pct = safeFloat(line.tax_pct);
  if (pct === null) return 0;
  return lineAmt(line) * pct / 100;
}

/**
 * What one unit of a delivery actually costs the job once tax is on it.
 *
 * The cost row's material_cost includes the tax, so its unit_cost has to as
 * well — a row reading 63.82 t at $16.00 but $1,082.39 doesn't add up, and the
 * job's cost tab re-derives material cost as units × unit cost the moment
 * anyone touches either, which silently dropped the tax off the job. With the
 * tax folded in here, units × unit cost comes back to the line total.
 *
 * Spreads the line's tax over its quantity, so a legacy flat-dollar tax lands
 * the same way a percentage does. With no quantity there is nothing to spread
 * over; the percentage, if any, is applied straight to the price.
 *
 * Rounded to four places, which is what daily_tracking.unit_cost stores.
 */
function lineUnitCostWithTax(line) {
  if (!line) return 0;
  const uc  = floatOrZero(line.unit_cost);
  const qty = floatOrZero(line.qty);
  let out;
  if (qty) out = uc + lineTax(line) / qty;
  else {
    const pct = safeFloat(line.tax_pct);
    out = uc * (1 + (pct || 0) / 100);
  }
  return Math.round(out * 1e4) / 1e4;
}

/**
 * Does this delivery line cost the job? The frontend creates a daily row the
 * moment a line has a quantity or a unit cost, and not before — an empty line
 * someone added and never filled in should not show up on the job's cost tab.
 */
function lineHasCost(line) {
  return Boolean(line && (line.qty || line.unit_cost));
}

// ── One order, several jobs ─────────────────────────────────────────────────
// An order books to its own job — project_id, cost_code, sub_code — and, when
// it is split, to the jobs in `splits` as well: the silt sock for all four
// Hempfield fields is one order to one supplier under one number, and each
// field still carries its own share of the cost under its own sub code.
//
//   po.splits   [{ id, project_id, cost_code, sub_code }] — the order's other
//               jobs. Absent or empty on an order that is not split.
//   line.split  the id of the split a delivery is for; blank (or absent) for
//               the order's own job.
//
// A delivery is still ONE job row: its row is raised on its job, under that
// job's codes. An invoice that covers several jobs is entered as a delivery
// per job, each with that job's own quantity, so every field's running
// quantity and unit cost stay true. Nothing splits a delivery's money behind
// anyone's back.
//
// A delivery naming a split the order no longer has, or one with no job
// picked yet, is on the order's own job. keepSplitsInUse stops a save from
// dropping a split a delivery is still on, so that fallback is only ever for
// a malformed request, never a race.
//
// Mirrored in the division pages (_poLineJob and friends — "Keep identical in
// tracker.html, paving.html and kiewit-pinetree.html"), purchase-orders.html
// and procurement.js.

const MAX_SPLITS = 50;

const _txt = v => (v == null ? '' : String(v));

/** The order's splits, cleaned up: objects with an id, each id once, all text. */
function poSplits(po) {
  if (!po || !Array.isArray(po.splits)) return [];
  const out = [], seen = new Set();
  for (const s of po.splits) {
    if (!s || typeof s !== 'object') continue;
    const id = _txt(s.id).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, project_id: _txt(s.project_id), cost_code: _txt(s.cost_code), sub_code: _txt(s.sub_code) });
    if (out.length >= MAX_SPLITS) break;
  }
  return out;
}

/** The job a delivery books to: its split's, else the order's own. */
function lineJob(po, line) {
  const id = _txt(line && line.split).trim();
  if (id) {
    const s = poSplits(po).find(x => x.id === id);
    if (s && s.project_id) return { split: s.id, project_id: s.project_id, cost_code: s.cost_code, sub_code: s.sub_code };
  }
  return {
    split: '',
    project_id: _txt(po && po.project_id),
    cost_code:  _txt(po && po.cost_code),
    sub_code:   _txt(po && po.sub_code),
  };
}

/** Every job the order books to — its own first — each once. */
function poProjectIds(po) {
  const out = [];
  const add = v => { const s = _txt(v); if (s && !out.includes(s)) out.push(s); };
  add(po && po.project_id);
  poSplits(po).forEach(s => add(s.project_id));
  return out;
}

function poHasProject(po, projectId) {
  const want = _txt(projectId);
  return Boolean(want) && poProjectIds(po).includes(want);
}

/** A code as two codes are compared: case and the spaces round it aside. */
const _codeKey = v => _txt(v).trim().toLowerCase();

/**
 * Do two of an order's jobs name the same job under the same codes? An order
 * can book to one job under several sub codes — the concrete supplier's one
 * invoice shared out to Flatwork, Curb and Walls on the same job — but never
 * twice under the same pair.
 */
function sameJobCodes(a, b) {
  return Boolean(a && b) && _txt(a.project_id) === _txt(b.project_id) && _txt(a.project_id) !== ''
    && _codeKey(a.cost_code) === _codeKey(b.cost_code) && _codeKey(a.sub_code) === _codeKey(b.sub_code);
}

/**
 * The order's jobs on `projectId` — the order's own (id '') first, then its
 * splits there, in order — each with its codes. Several when the order books
 * that job under several sub codes.
 */
function jobEntriesOn(po, projectId) {
  const want = _txt(projectId);
  if (!want || !po) return [];
  const out = [];
  if (_txt(po.project_id) === want) out.push({ id: '', project_id: want, cost_code: _txt(po.cost_code), sub_code: _txt(po.sub_code) });
  poSplits(po).forEach(s => { if (s.project_id === want) out.push(s); });
  return out;
}

/**
 * Which of the order's jobs a job row on `projectId` is under: '' for the
 * order's own, a split's id, or null when the order does not book there.
 * Where the order books that job under several sub codes, the one under the
 * row's codes (`codes`), else `prefer` (the one a line is already on) while it
 * is still on that job, else the first — the order's own first.
 */
function splitForProject(po, projectId, codes, prefer) {
  const on = jobEntriesOn(po, projectId);
  if (!on.length) return null;
  if (on.length > 1 && codes) {
    const cc = _codeKey(codes.cost_code), sc = _codeKey(codes.sub_code);
    const hit = on.find(x => _codeKey(x.cost_code) === cc && _codeKey(x.sub_code) === sc);
    if (hit) return hit.id;
  }
  if (prefer != null) {
    const kept = on.find(x => x.id === _txt(prefer).trim());
    if (kept) return kept.id;
  }
  return on[0].id;
}

/** Set a delivery's split, leaving no empty key behind. Returns true when it changed. */
function setLineSplit(line, splitId) {
  if (!line) return false;
  const want = _txt(splitId);
  if (_txt(line.split) === want) return false;
  if (want) line.split = want; else delete line.split;
  return true;
}

/**
 * Bring an order's splits into shape, in place. A division with no job ledger
 * (quarry, the general list) has nothing to split between, so its orders carry
 * none — the same rule that clears project_id there. An order with no splits
 * keeps no empty key: every order a save returns is compared with what the
 * page sent, and a key added to all of them would mark every one as changed.
 */
function sanitizeSplits(po, division) {
  if (!po || typeof po !== 'object') return;
  const noJobs = division && !PO_JOB_DIVISIONS.includes(division);
  if (noJobs) {
    if ('splits' in po) delete po.splits;
    (Array.isArray(po.lines) ? po.lines : []).forEach(l => { if (l && 'split' in l) delete l.split; });
    return;
  }
  if (!('splits' in po)) return;
  const clean = poSplits(po);
  if (clean.length) po.splits = clean; else delete po.splits;
}

/**
 * Put back any split a delivery of `po` is on that `po` no longer lists,
 * taken from the first of `copies` that has it — and the job of one `po`
 * still lists with its job cleared, from the first copy that has it on a job.
 * Mutates `po`; returns how many came back.
 *
 * A page removes a split, or clears its job, only once nothing is on it. But
 * its copy can be a minute behind: a delivery somebody else put on that job
 * meanwhile is merged back (unseenLines), and without its split — or with a
 * split that has no job — it would fall onto the order's own job, moving
 * that field's cost onto another field with nobody asking.
 */
function keepSplitsInUse(po, copies) {
  if (!po || !Array.isArray(po.lines)) return 0;
  const listed = poSplits(po);
  const have = new Set(listed.map(s => s.id));
  const jobless = new Set(listed.filter(s => !s.project_id).map(s => s.id));
  const want = [];    // on a delivery, not on the order
  const rejob = [];   // on a delivery, on the order without a job
  for (const l of po.lines) {
    const id = _txt(l && l.split).trim();
    if (!id) continue;
    if (!have.has(id)) { if (!want.includes(id)) want.push(id); }
    else if (jobless.has(id) && !rejob.includes(id)) rejob.push(id);
  }
  if (!want.length && !rejob.length) return 0;
  const findIn = (id, onAJob) => {
    for (const c of (copies || [])) {
      const s = poSplits(c).find(x => x.id === id && (!onAJob || x.project_id));
      if (s) return s;
    }
    return null;
  };
  let next = listed;
  let count = 0;
  for (const id of rejob) {
    const s = findIn(id, true);
    if (!s) continue;
    next = next.map(x => (x.id === id ? { ...x, project_id: s.project_id, cost_code: s.cost_code, sub_code: s.sub_code } : x));
    count++;
  }
  const back = [];
  for (const id of want) {
    const s = findIn(id, false);
    if (s) { back.push(s); count++; }
  }
  if (!count) return 0;
  po.splits = next.concat(back);
  return count;
}

/**
 * The deliveries whose job a save changes: on both copies, on a different job
 * in `po` than in `was`. Their rows sit on the old job and cannot follow it —
 * every write to a row is pinned to its job — so each is removed and raised
 * again on the new one, the way moving the whole order always has worked.
 */
function movedLineIds(po, was) {
  const out = new Set();
  if (!po || !was || !Array.isArray(po.lines) || !Array.isArray(was.lines)) return out;
  const before = new Map(was.lines.filter(l => l && l.id != null).map(l => [String(l.id), l]));
  for (const l of po.lines) {
    if (!l || l.id == null) continue;
    const b = before.get(String(l.id));
    if (b && lineJob(was, b).project_id !== lineJob(po, l).project_id) out.add(String(l.id));
  }
  return out;
}

/**
 * The deliveries a page moved to another of the SAME job's rows — another of
 * the sub codes the order books that job under — by deleting their cost row
 * and raising a new one. A page from before an order could book one job under
 * several sub codes does that for any change of a delivery's Job (its
 * _poMoveLine), and such tabs stay open for days. movedLineIds sees no move
 * (the job is the same), so the new row read as one minted from a stale copy:
 * the stored link was put back, the page's row removed — and the page's own
 * DELETE of the old row, a moment later, left the delivery on no row at all,
 * the job silently under-charged. Only a delivery the page says it moved
 * ('split' among its edits) and whose row it replaced: a current page keeps
 * the row on such a move, and its link is unchanged.
 */
function remintedLineIds(po, was, edits) {
  const out = new Set();
  if (!po || !was || !edits || typeof edits.get !== 'function'
      || !Array.isArray(po.lines) || !Array.isArray(was.lines)) return out;
  const before = new Map(was.lines.filter(l => l && l.id != null).map(l => [String(l.id), l]));
  for (const l of po.lines) {
    if (!l || l.id == null || isDailyLine(l)) continue;
    const keys = edits.get(String(l.id));
    if (!keys || !keys.has('split')) continue;
    const b = before.get(String(l.id));
    if (!b || isDailyLine(b)) continue;
    const from = lineJob(was, b), to = lineJob(po, l);
    // A move to another job is movedLineIds'.
    if (from.project_id !== to.project_id || from.split === to.split) continue;
    if (!l.po_row_id || !b.po_row_id || String(l.po_row_id) === String(b.po_row_id)) continue;
    out.add(String(l.id));
  }
  return out;
}

/**
 * The cost rows the copy of an order about to be written over names for its
 * own deliveries, that the copy replacing it does not — rows nothing will name
 * once it is stored. A save writes its rows from the order as it read it, and
 * another save can land in between: one that moved a delivery to another of
 * the order's jobs deletes the delivery's row and raises it on the new job,
 * then this save puts the row back on the old job and stores the delivery
 * there. The new job's row is then charged with nothing behind it — not a
 * later save, not deleting the order would find it — and, on a job the order
 * still books to, the next save records it as a Daily Tracking delivery beside
 * the one this save stored: the delivery counted twice.
 *
 * Never a Daily Tracking delivery's row (the field's, not the order's), nor a
 * payroll-injected one — nor one on a job neither `next` nor `start` (the copy
 * this save began from) books to: that is a job somebody else moved the order
 * or a delivery onto while this save ran, and whether their rows should go is
 * the question of a move made under a save, which this does not settle. A job
 * `start` had and `next` does not is one THIS save moved away from, and the
 * rows left there go. (Most such rows never get here: a delivery somebody
 * moved or gave a row in the window keeps THEIR link — see upsertPO.)
 */
function supersededRowIds(stored, next, start) {
  const kept = new Set(((next && Array.isArray(next.lines)) ? next.lines : [])
    .map(l => l && l.po_row_id).filter(Boolean).map(String));
  const out = [];
  for (const l of ((stored && Array.isArray(stored.lines)) ? stored.lines : [])) {
    if (!l || isDailyLine(l) || !l.po_row_id || isInjectedRowId(l.po_row_id)) continue;
    const job = lineJob(stored, l).project_id;
    if (!poHasProject(next, job) && !(start && poHasProject(start, job))) continue;
    const id = String(l.po_row_id);
    if (!kept.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

// ── Deliveries recorded from Daily Tracking ─────────────────────────────────
// A job row that names one of its job's purchase orders and carries material
// IS a delivery on that order. Before, only the other direction existed — a
// line typed on an order minted its job row — so a foreman could pick PO-0003
// on a Daily Tracking row, key in 20 t at $16.00 under 02-100 / 0420, and the
// job was charged while PO-0003, on the division's tab and on central
// purchasing, still read "no deliveries".
//
// Those deliveries are lines tagged source:'daily' (id 'dr-<row id>',
// po_row_id = the row), and the SERVER is their only author. It derives them
// from daily_tracking, which is the truth for them, at three points:
//
//   syncRowsToOrders     after a job row is written or deleted (daily-rows.js)
//   deriveDailyLines     on every save of an order — the division tabs' list
//                        PUT and purchasing's single-order POST — so a copy
//                        from a tab that is a minute behind can neither put
//                        back a line whose row moved or went, nor drop one
//   reconcileDailyLines  once per page load, for rows entered before this
//
// One invariant follows: a Daily Tracking line exists exactly while its row
// exists in this division and names that order (on the order's job). No page
// adds or removes one, so a stale page has nothing to resurrect.
//
// The row is the field's. Nothing done to an order deletes it or re-codes it:
// deleting the order, moving its job or division, or emptying the line leaves
// the row on its job (its PO # then names an order that is not there, which
// the PO tab lists). Purchasing may still correct a delivery's quantity, unit
// cost, date or receiver — those reach the row — but only on a line it says it
// edited (`editedLineIds`), never from a copy it merely re-sent.

const DAILY_SOURCE = 'daily';

/** Was this delivery line recorded from a Daily Tracking row? */
// A delivery line's own figures — what a page types into it. po_row_id is the
// link to its job row and has rules of its own; a Daily Tracking line's codes
// come from its row.
// `split` is which of the order's jobs the delivery is for (see "One order,
// several jobs") — a key like the rest, so a stale copy cannot move a delivery
// back to the job it was on.
const LINE_KEYS = ['invoice_num', 'date', 'qty', 'unit_cost', 'tax_pct', 'tax', 'employee', 'split'];
// The ones a job row carries. The invoice # is the order's alone; the split
// decides which job the row is on and under which codes.
const LINE_ROW_KEYS = ['date', 'qty', 'unit_cost', 'tax_pct', 'tax', 'employee', 'split'];
// The ones a line's money is made of. Tax follows the other three wherever a
// percentage is set.
const LINE_MONEY_KEYS = ['qty', 'unit_cost', 'tax_pct', 'tax'];

function isDailyLine(line) {
  return Boolean(line && line.source === DAILY_SOURCE);
}

/** The line id a Daily Tracking row is recorded under: one per row, always. */
function dailyLineId(rowId) {
  return 'dr-' + String(rowId);
}

function normPONum(v) {
  return String(v == null ? '' : v).trim().toLowerCase();
}

/**
 * A job row's material, or null when it records no delivery: nothing bought,
 * or units × unit cost the row has not charged (a freshly copied row, whose
 * material cost the page blanks until it is next edited) — recording that
 * would put money on the order the job does not have.
 */
function rowMaterial(row) {
  if (!row) return null;
  const qty = floatOrZero(row.units_purchased);
  const uc  = floatOrZero(row.unit_cost);
  const mat = floatOrZero(row.material_cost);
  if (!qty && !uc && !mat) return null;
  if (!mat && Math.abs(qty * uc) >= 0.005) return null;
  return { qty, uc, mat };
}

/** Can this job row be a delivery? Payroll's rows are payroll's. */
function rowIsDelivery(row) {
  if (!row || row.row_id == null) return false;
  if (row.timesheet_entry_id != null) return false;
  if (isInjectedRowId(row.row_id)) return false;
  return rowMaterial(row) !== null;
}

// The pre-tax unit cost behind a unit cost that carries the line's tax — the
// inverse of lineUnitCostWithTax. A line with no tax_pct key is a legacy flat
// dollar tax, spread over the quantity.
function unitPreTax(ucWithTax, qty, line) {
  if (!line || line.tax_pct == null) {
    const t = line ? floatOrZero(line.tax) : 0;
    return qty ? ucWithTax - t / qty : ucWithTax;
  }
  const pct = safeFloat(line.tax_pct);
  return pct === null ? ucWithTax : ucWithTax / (1 + pct / 100);
}

// The pre-tax amount behind a total that carries the line's tax.
function amountPreTax(money, line) {
  if (!line || line.tax_pct == null) return money - (line ? floatOrZero(line.tax) : 0);
  const pct = safeFloat(line.tax_pct);
  return pct === null ? money : money / (1 + pct / 100);
}

// Four places, like daily_tracking.unit_cost — unless four would move the
// line's money by half a cent or more (a large quantity behind an imported
// total), when it keeps enough places to come to the row's money exactly.
function unitCostText(uc, qty) {
  if (!uc) return '';
  const r4 = Math.round(uc * 1e4) / 1e4;
  if (!qty || Math.abs((r4 - uc) * qty) < 0.005) return String(r4);
  return String(Math.round(uc * 1e8) / 1e8);
}

/**
 * The quantity and pre-tax unit cost a line needs to record `row`'s material,
 * given the line's own tax. The row's material cost is what the job is
 * charged, so the line comes to that money: a row whose unit cost built it is
 * taken at that unit cost, an imported total at whatever unit cost reaches it,
 * and a lump sum with no quantity as one unit. Null when the row records none.
 */
function lineFiguresFromRow(row, line) {
  const m = rowMaterial(row);
  if (!m) return null;
  let qty = m.qty, uc;
  if (m.mat) {
    if (!qty) { qty = 1; uc = amountPreTax(m.mat, line); }
    else if (Math.abs(qty * m.uc - m.mat) < 0.005) uc = unitPreTax(m.uc, qty, line);
    else uc = amountPreTax(m.mat, line) / qty;
  } else {
    uc = m.uc ? unitPreTax(m.uc, qty, line) : 0;
  }
  return {
    qty:       qty ? String(Math.round(qty * 1e6) / 1e6) : '',
    unit_cost: unitCostText(uc, qty),
  };
}

/**
 * Bring a line to its row. Returns true when the line changed.
 *
 * Quantity and unit cost move only when the row's actually differ from what
 * the line already charges — rewriting an unchanged figure would nudge it by
 * the rounding on every save. A percentage tax is re-taken on the new amount;
 * a legacy flat tax stays flat. A Daily Tracking line also carries the row's
 * cost / sub code, which is what the PO tab shows under it: the order's header
 * code is the order's own and can differ.
 */
function applyRowToLine(line, row, daily, keep) {
  if (!line || !row) return false;
  // `keep`: the keys a page changed on this line in the save being stored. They
  // stand; the row supplies the rest. Money moves as one — a quantity typed
  // against the row's price is still that row's price — so any money key kept
  // keeps all of it, and the save writes it to the row (writeDailyRows).
  const kept = keep || new Set();
  const keepMoney = LINE_MONEY_KEYS.some(k => kept.has(k));
  let changed = false;
  const set = (k, v) => {
    if (kept.has(k)) return;
    const now = line[k] == null ? '' : String(line[k]);
    const to  = v == null ? '' : String(v);
    if (now !== to) { line[k] = v; changed = true; }
  };
  const f = keepMoney ? null : lineFiguresFromRow(row, line);
  if (f) {
    const m = rowMaterial(row);
    const sameQty = Math.abs(floatOrZero(line.qty) - floatOrZero(f.qty)) < 1e-9;
    const sameMoney = m.mat
      ? Math.abs(lineAmt(line) + lineTax(line) - m.mat) < 0.005
      : Math.abs(floatOrZero(line.unit_cost) - floatOrZero(f.unit_cost)) < 5e-5;
    if (!sameQty) set('qty', f.qty);
    if (!sameQty || !sameMoney) set('unit_cost', f.unit_cost);
    if (line.tax_pct != null) {
      const pct = safeFloat(line.tax_pct);
      const t = pct === null ? 0 : lineAmt(line) * pct / 100;
      const now = floatOrZero(line.tax);
      if (Math.abs(now - t) >= 1e-9) set('tax', t ? String(t) : '');
    }
  }
  const d = safeDate(row.date);
  if (d) set('date', d);
  set('employee', row.employee || '');
  if (daily) {
    set('cost_code', row.cost_code || '');
    set('sub_code',  row.sub_code  || '');
  }
  return changed;
}

function newDailyLine(rowId) {
  return {
    id: dailyLineId(rowId), source: DAILY_SOURCE,
    invoice_num: '', date: '', qty: '', unit_cost: '', tax: '', tax_pct: '', employee: '',
    cost_code: '', sub_code: '', po_row_id: String(rowId),
  };
}

/**
 * The order a row's PO # names: that number, booking to the row's own job —
 * the order's job, or one of its splits'.
 */
function orderForRow(list, row, aliases) {
  const want = normPONum(row && row.po_num);
  if (!want || !row.project_id) return null;
  return (list || []).find(po => po && poHasProject(po, row.project_id)
    && (normPONum(po.po_number) === want
        || ((aliases && aliases.get(po.id)) || []).some(a => normPONum(a) === want))) || null;
}

/**
 * A Daily Tracking delivery is on the job its row is on: the order's own, or
 * the split for that job — and, where the order books that job under several
 * sub codes, the one under the row's codes (else where the line already was).
 * Returns true when the line changed.
 */
function placeDailyLine(po, line, row) {
  const split = splitForProject(po, row && row.project_id,
    row ? { cost_code: row.cost_code, sub_code: row.sub_code } : null, line ? _txt(line.split) : '');
  return setLineSplit(line, split == null ? '' : split);
}

function raisedRowIdsOf(list) {
  const out = new Set();
  (list || []).forEach(po => ((po && Array.isArray(po.lines)) ? po.lines : []).forEach(l => {
    if (l && !isDailyLine(l) && l.po_row_id) out.add(String(l.po_row_id));
  }));
  return out;
}

/**
 * Make the Daily Tracking lines of `list` exactly what `rows` say. Mutates the
 * orders in place; returns the ids of those it changed.
 *
 * `rows` must hold every row any of the scoped orders' Daily Tracking lines
 * names, and every row on those orders' jobs that carries a PO # — see
 * linkScope / fetchLinkRows. A named row missing from it is gone.
 *
 * opts.scope           order ids to derive (default: every order in `list`)
 * opts.aliases         order id → other numbers it answers to (a renumbered
 *                      order's rows still carry the old one until written)
 * opts.raisedRowIds    rows a line raised on an order outside `list` owns
 * opts.editedLineIds   lines a page edited, whole: all their figures stand
 * opts.editedLineFields  the same per key — line id → Set of keys — for a page
 *                      that says which it changed; the row supplies the rest.
 *                      Wins over editedLineIds. A Map, or a function taking
 *                      the order and returning one (the full-list save, where
 *                      every order carries its own).
 */
function deriveDailyLines(list, rows, opts) {
  opts = opts || {};
  const changed = new Set();
  const scoped = po => po && (!opts.scope || opts.scope.has(po.id));
  // A row a raised line names is that line's delivery, wherever it sits.
  const raised = raisedRowIdsOf(list);
  (opts.raisedRowIds || []).forEach(id => raised.add(String(id)));
  const edited = opts.editedLineIds || new Set();
  const fieldsFor = po => typeof opts.editedLineFields === 'function'
    ? opts.editedLineFields(po) : opts.editedLineFields;
  const ALL = null;   // keep every key: the line is the page's, whole
  const keepFor = (po, line) => {
    const byLine = fieldsFor(po);
    if (byLine) return byLine.get(String(line.id)) || new Set();
    return edited.has(String(line.id)) ? ALL : new Set();
  };

  const want = new Map();   // order id → rows it should carry
  for (const row of rows || []) {
    const rid = String(row.row_id);
    if (raised.has(rid) || !rowIsDelivery(row)) continue;
    const target = orderForRow(list, row, opts.aliases);
    if (!target || !scoped(target)) continue;
    if (!want.has(target.id)) want.set(target.id, []);
    want.get(target.id).push(row);
  }

  for (const po of list || []) {
    if (!scoped(po)) continue;
    const lines = Array.isArray(po.lines) ? po.lines : [];
    const wanted = want.get(po.id) || [];
    const wantedIds = new Set(wanted.map(r => String(r.row_id)));
    const seen = new Set();
    const kept = lines.filter(l => {
      if (!isDailyLine(l)) return true;
      const rid = l.po_row_id != null ? String(l.po_row_id) : '';
      if (!rid || !wantedIds.has(rid) || seen.has(rid)) return false;
      seen.add(rid);
      return true;
    });
    if (kept.length !== lines.length || !Array.isArray(po.lines)) { po.lines = kept; changed.add(po.id); }
    for (const row of wanted) {
      const rid = String(row.row_id);
      let line = po.lines.find(l => isDailyLine(l) && String(l.po_row_id) === rid);
      if (!line) {
        // An unlinked leftover under the same id would read as a second copy.
        po.lines = po.lines.filter(l => !(l && l.id === dailyLineId(rid)));
        line = newDailyLine(rid);
        po.lines.push(line);
        changed.add(po.id);
      }
      // Which of the order's jobs it is under is the row's, whatever a page
      // kept: the row is on one job, and that is where the delivery is.
      if (placeDailyLine(po, line, row)) changed.add(po.id);
      const keep = keepFor(po, line);
      if (keep === ALL) continue;
      if (applyRowToLine(line, row, true, keep)) changed.add(po.id);
    }
  }
  return changed;
}

/**
 * Carry written or deleted job rows to the orders, in place. Returns the ids
 * of the orders changed. Every row id in `rowIds` is decided; one absent from
 * `rowsById` is gone from this division.
 *
 *  - a row a line raised on an order names: that line follows the row's
 *    figures, and is detached if the row was deleted (`deleted`). Its order
 *    owns its number, so the row's PO # is not consulted. Any Daily Tracking
 *    copy of it goes.
 *  - any other row: recorded on the order its PO # names on its job, once,
 *    and on no other — moved there with its invoice # and tax if it was on
 *    another, removed when it names none or stops carrying material.
 *
 * opts.removeDeliveries  a raised line naming a deleted row is REMOVED from
 *                        its order rather than detached: the delete
 *                        composite (removeRowDeliveries below) takes the
 *                        delivery with its row. Off, as every other caller.
 */
function applyRowsToOrders(list, rowsById, rowIds, opts) {
  const deleted = (opts && opts.deleted) || new Set();
  const removeDeliveries = Boolean(opts && opts.removeDeliveries);
  const changed = new Set();
  const take = (po, line) => {
    po.lines = (po.lines || []).filter(l => l !== line);
    changed.add(po.id);
  };
  for (const rid of [...new Set((rowIds || []).map(String))]) {
    const row = rowsById.get(rid) || null;
    const raised = [], daily = [];
    (list || []).forEach(po => ((po && Array.isArray(po.lines)) ? po.lines : []).forEach(l => {
      if (l && l.po_row_id != null && String(l.po_row_id) === rid) (isDailyLine(l) ? daily : raised).push({ po, line: l });
    }));

    if (raised.length) {
      daily.forEach(d => take(d.po, d.line));
      if (!row) {
        if (deleted.has(rid) && removeDeliveries) raised.forEach(r => take(r.po, r.line));
        else if (deleted.has(rid)) raised.forEach(r => { r.line.po_row_id = null; changed.add(r.po.id); });
        continue;
      }
      raised.forEach(r => { if (applyRowToLine(r.line, row, false)) changed.add(r.po.id); });
      continue;
    }

    const target = row && rowIsDelivery(row) ? orderForRow(list, row) : null;
    const keep = target ? (daily.find(d => d.po === target) || daily[0] || null) : null;
    daily.forEach(d => { if (d !== keep) take(d.po, d.line); });
    if (!target) continue;
    let line;
    if (keep && keep.po === target) line = keep.line;
    else if (keep) { take(keep.po, keep.line); line = keep.line; target.lines = (target.lines || []).concat([line]); changed.add(target.id); }
    else {
      (list || []).forEach(po => {
        if (po && Array.isArray(po.lines) && po.lines.some(l => l && l.id === dailyLineId(rid))) {
          po.lines = po.lines.filter(l => !(l && l.id === dailyLineId(rid)));
          changed.add(po.id);
        }
      });
      line = newDailyLine(rid);
      target.lines = (Array.isArray(target.lines) ? target.lines : []).concat([line]);
      changed.add(target.id);
    }
    if (placeDailyLine(target, line, row)) changed.add(target.id);
    if (applyRowToLine(line, row, true)) changed.add(target.id);
  }
  return changed;
}

/**
 * Drop a Daily Tracking line that names a job row a line raised on the same
 * order already names. Mutates `po`; returns how many went. One row is one
 * delivery: purchasing writes a row a moment before the order linking it, and
 * a row synced in that moment is recorded a second time. The raised line is
 * the original. deriveDailyLines makes the same call across a whole list.
 */
function dropShadowedDailyLines(po) {
  if (!po || !Array.isArray(po.lines)) return 0;
  const raised = raisedRowIdsOf([po]);
  if (!raised.size) return 0;
  const before = po.lines.length;
  po.lines = po.lines.filter(l => !(isDailyLine(l) && l.po_row_id && raised.has(String(l.po_row_id))));
  return before - po.lines.length;
}

/** What fetchLinkRows has to read to derive `list`'s Daily Tracking lines. */
function linkScope(list) {
  const rowIds = new Set(), projectIds = new Set();
  (list || []).forEach(po => {
    if (!po) return;
    // Every job the order books to: a row on any of them can name it.
    poProjectIds(po).forEach(id => projectIds.add(id));
    ((Array.isArray(po.lines) ? po.lines : [])).forEach(l => {
      if (isDailyLine(l) && l.po_row_id) rowIds.add(String(l.po_row_id));
    });
  });
  return { rowIds: [...rowIds], projectIds: [...projectIds] };
}

/**
 * The job rows a derivation needs: the ones named by id, and every row on the
 * named jobs that carries a PO #. Scoped to this company and division, so a row
 * in another division reads as gone — which it is, for this division's orders.
 */
async function fetchLinkRows(sql, companyCode, division, scope) {
  if (!PO_JOB_DIVISIONS.includes(division)) return [];
  const ids      = [...new Set(((scope && scope.rowIds) || []).map(String).filter(Boolean))];
  const projects = [...new Set(((scope && scope.projectIds) || []).map(String).filter(Boolean))];
  if (!ids.length && !projects.length) return [];
  return sql`
    SELECT row_id, project_id, date, employee, cost_code, sub_code, po_num,
           units_purchased, unit_cost, material_cost, timesheet_entry_id
    FROM daily_tracking
    WHERE company_code = ${companyCode} AND division = ${division}
      AND (row_id = ANY(${ids})
           OR (project_id = ANY(${projects}) AND COALESCE(TRIM(po_num), '') <> ''))
  `;
}

/**
 * After job rows are written or deleted: bring the division's orders into line
 * with them, under the compare-and-set. Returns { ok, orders, updatedAt } — the
 * orders it changed, for the page that wrote the rows to take on at once, and
 * the version of the list they are from. The answer can reach the page after
 * the answer to a save of the list that landed later, and a page that took it
 * on then put the older copy back over the newer one (see _drAdoptPO).
 *
 * Only rows that could matter are worth the read: the caller passes those that
 * carry a PO # before or after the write, and every deleted one.
 *
 * `removeDeliveries` (the delete composite, api/lib/daily-row-ops.js; no
 * other caller): see removeRowDeliveries. Without it, as it always was.
 */
async function syncRowsToOrders(sql, { companyCode, division, rowIds, deletedIds, removeDeliveries, lines, by, via }) {
  if (!PO_JOB_DIVISIONS.includes(division)) return { ok: true, orders: [] };
  if (removeDeliveries) return removeRowDeliveries(sql, { companyCode, division, rowIds, deletedIds, lines, by, via });
  const ids = [...new Set((rowIds || []).concat(deletedIds || []).map(String)
    .filter(id => id && !isInjectedRowId(id)))];
  if (!ids.length) return { ok: true, orders: [] };
  const rows = await fetchLinkRows(sql, companyCode, division, { rowIds: ids });
  const byId = new Map(rows.map(r => [String(r.row_id), r]));
  const deleted = new Set((deletedIds || []).map(String));
  let changedOrders = [];
  const res = await mutatePOBlob(sql, blobKeyFor(companyCode, division), list => {
    const next = JSON.parse(JSON.stringify(list));
    const changed = applyRowsToOrders(next, byId, ids, { deleted });
    if (!changed.size) { changedOrders = []; return null; }
    changedOrders = next.filter(po => po && changed.has(po.id));
    return next;
  });
  if (!res.ok) return { ok: false, orders: [] };
  for (const po of changedOrders) {
    try { await mirrorOnePO(sql, companyCode, division, po); }
    catch (err) { console.error('[po-sync] could not mirror an order after a row sync:', err.message); }
  }
  return { ok: true, orders: changedOrders, updatedAt: res.changed ? (res.updatedAt || null) : null };
}

/**
 * A deleted job row's deliveries go WITH it (the delete composite,
 * api/lib/daily-row-ops.js): where a row is deleted on its own (DELETE ?id) a
 * delivery an order raised for it is only detached, since the delivery still
 * happened; a delete that says the delivery goes too (Daily Tracking's ✕:
 * "This also removes the delivery from PO-…") removes it here, under the
 * order's compare-and-set, with the delivery's po_line tombstone in the same
 * statement (removedLineTombs), so Mathis's delivery restore can bring it
 * back and a tab still holding it cannot store it again.
 *
 *  - every raised line naming one of `deletedIds` is removed, and any Daily
 *    Tracking line of those rows goes, as on any delete;
 *  - every line named in `lines` ([{ orderId, lineId }]: the deliveries the
 *    row had when it was deleted) is removed WHATEVER row it names by now: a
 *    save of the order between a first attempt that could not finish and this
 *    one moves the delivery off the deleted row (its sweep lets go of it) and
 *    the next save raises a new row for it, so a match by row id would leave
 *    the delivery, and its cost, on the job. A row such a line names that is
 *    not one of `deletedIds` is deleted with its daily_row tombstone
 *    (deletePORows, parent the order) once the order is stored.
 *
 * Then each order changed is mirrored (mirrorOnePO). Answers { ok, orders,
 * updatedAt, rowsRemoved }; ok false where the compare-and-set lost
 * CAS_ATTEMPTS times (nothing written: the caller sends it again).
 */
async function removeRowDeliveries(sql, { companyCode, division, rowIds, deletedIds, lines, by, via }) {
  const ids = [...new Set((rowIds || []).concat(deletedIds || []).map(String)
    .filter(id => id && !isInjectedRowId(id)))];
  const named = [];
  const seenNamed = new Set();
  for (const l of (Array.isArray(lines) ? lines : [])) {
    if (!l || l.orderId == null || l.lineId == null || String(l.orderId) === '' || String(l.lineId) === '') continue;
    const k = `${l.orderId}\u0000${l.lineId}`;
    if (seenNamed.has(k)) continue;
    seenNamed.add(k);
    named.push({ orderId: String(l.orderId), lineId: String(l.lineId) });
  }
  if (!ids.length && !named.length) return { ok: true, orders: [], rowsRemoved: 0 };
  const rows = ids.length ? await fetchLinkRows(sql, companyCode, division, { rowIds: ids }) : [];
  const byId = new Map(rows.map(r => [String(r.row_id), r]));
  const deleted = new Set((deletedIds || []).map(String));
  let changedOrders = [];
  let strays = [];
  const res = await mutatePOBlob(sql, blobKeyFor(companyCode, division), list => {
    const next = JSON.parse(JSON.stringify(list));
    const changed = applyRowsToOrders(next, byId, ids, { deleted, removeDeliveries: true });
    strays = [];
    for (const n of named) {
      const po = next.find(p => p && String(p.id) === n.orderId);
      const line = po && Array.isArray(po.lines)
        ? po.lines.find(l => l && l.id != null && String(l.id) === n.lineId && !isDailyLine(l)) : null;
      if (!line) continue;
      po.lines = po.lines.filter(l => l !== line);
      changed.add(po.id);
      const rid = line.po_row_id != null ? String(line.po_row_id) : '';
      if (rid && !deleted.has(rid) && !isInjectedRowId(rid)) strays.push({ rowId: rid, orderId: String(po.id) });
    }
    if (!changed.size) { changedOrders = []; return null; }
    changedOrders = next.filter(po => po && changed.has(po.id));
    const before = new Map((list || []).filter(p => p && changed.has(p.id)).map(p => [p.id, p]));
    const put = [];
    changedOrders.forEach(po => put.push(...removedLineTombs(before.get(po.id), po, { division, by, via })));
    return put.length ? withTombstones(next, { companyCode, put }) : next;
  });
  if (!res.ok) return { ok: false, orders: [], rowsRemoved: 0 };
  let rowsRemoved = 0;
  const byOrder = new Map();
  strays.forEach(s => { if (!byOrder.has(s.orderId)) byOrder.set(s.orderId, []); byOrder.get(s.orderId).push(s.rowId); });
  for (const [orderId, rowIdsOf] of byOrder) {
    try {
      rowsRemoved += await deletePORows(sql, companyCode, rowIdsOf, [division],
        { by: by || null, via: via || null, parentId: orderId });
    } catch (err) { console.error('[po-sync] could not remove the row a removed delivery had moved to:', err.message); }
  }
  for (const po of changedOrders) {
    try { await mirrorOnePO(sql, companyCode, division, po); }
    catch (err) { console.error('[po-sync] could not mirror an order after a delivery removal:', err.message); }
  }
  return { ok: true, orders: changedOrders, updatedAt: res.changed ? (res.updatedAt || null) : null, rowsRemoved };
}

/**
 * Derive every order's Daily Tracking lines from the job rows — the catch-up a
 * division page asks for once per load, which records rows entered before
 * this existed. The rows are re-read on every attempt, so an order raised
 * between attempts is derived against its own job's rows.
 */
async function reconcileDailyLines(sql, { companyCode, division }) {
  const key = blobKeyFor(companyCode, division);
  if (!PO_JOB_DIVISIONS.includes(division)) {
    return { ok: true, changed: [], list: (await readPOBlob(sql, key)).list };
  }
  let changedOrders = [];
  const res = await mutatePOBlob(sql, key, async list => {
    const rows = await fetchLinkRows(sql, companyCode, division, linkScope(list));
    const next = JSON.parse(JSON.stringify(list));
    const changed = deriveDailyLines(next, rows);
    if (!changed.size) { changedOrders = []; return null; }
    changedOrders = next.filter(po => po && changed.has(po.id));
    return next;
  });
  if (!res.ok) return { ok: false, changed: [], list: null };
  for (const po of changedOrders) {
    try { await mirrorOnePO(sql, companyCode, division, po); }
    catch (err) { console.error('[po-sync] could not mirror an order after a reconcile:', err.message); }
  }
  return { ok: true, changed: changedOrders.map(po => po.id), list: res.list };
}

/**
 * Write to the job rows what purchasing changed on Daily Tracking lines: the
 * figures of a line it edited, and the order's number where a row still
 * carries an old one. Only ever an UPDATE — a row that is gone stays gone —
 * scoped to the order's job and this division, and never a payroll row.
 */
async function writeDailyRows(sql, { companyCode, division, po, editedLineIds, rowsById }) {
  if (!po || !poProjectIds(po).length || !PO_JOB_DIVISIONS.includes(division)) return 0;
  const edited = new Set((editedLineIds || []).map(String));
  let n = 0;
  for (const line of (Array.isArray(po.lines) ? po.lines : [])) {
    if (!isDailyLine(line) || !line.po_row_id) continue;
    // The job the row is on — the order's own, or a split's (the derivation
    // placed the line there from the row itself).
    const projectId = lineJob(po, line).project_id;
    if (!projectId) continue;
    const row = rowsById && rowsById.get(String(line.po_row_id));
    const renumber = row && String(row.po_num || '') !== String(po.po_number || '');
    if (edited.has(String(line.id))) {
      await sql`
        UPDATE daily_tracking SET
          units_purchased = ${floatOrZero(line.qty)},
          unit_cost       = ${lineUnitCostWithTax(line)},
          material_cost   = ${lineAmt(line) + lineTax(line)},
          date            = COALESCE(${safeDate(line.date)}::date, daily_tracking.date),
          employee        = ${line.employee || null},
          po_num          = ${po.po_number || null},
          updated_at      = NOW()
        WHERE company_code = ${companyCode} AND division = ${division}
          AND project_id = ${projectId} AND row_id = ${String(line.po_row_id)}
          AND timesheet_entry_id IS NULL
      `;
      n++;
    } else if (renumber) {
      await sql`
        UPDATE daily_tracking SET po_num = ${po.po_number || null}, updated_at = NOW()
        WHERE company_code = ${companyCode} AND division = ${division}
          AND project_id = ${projectId} AND row_id = ${String(line.po_row_id)}
          AND timesheet_entry_id IS NULL
      `;
      n++;
    }
  }
  return n;
}

/**
 * Write to the job rows what a division tab's save changed on one order.
 *
 * The tabs used to do this themselves, PUTting each row whole from their own
 * copy of the job — which nothing refreshes when purchasing or a row sync
 * changes a row on the server. So approving an order on a tab, or retitling
 * it, put back every linked row's quantity and cost as the tab had last read
 * them; the row sync then carried those onto the order. A tab now only says
 * what it changed, and this writes exactly that, from the order as stored:
 *
 *  - a delivery whose figures it changed: the row's figures, from the settled
 *    line — the tab's keys and the stored rest. Created if absent, like
 *    writeRow, and scoped like it to this job and division and never a payroll
 *    row. A line emptied of quantity and cost leaves its row at zero, as the
 *    tab's own write did.
 *  - the order's title, supplier or number: those columns on every row the
 *    order raised, and its codes only when the codes are what changed — a
 *    supervisor's re-coding on the job stands otherwise. Only ever an UPDATE.
 *  - a Daily Tracking delivery: writeDailyRows, as on a purchasing save.
 *
 * Each delivery's row is on ITS job — the order's own, or its split's — under
 * that job's codes (see "One order, several jobs"). A split's codes reach its
 * rows only when this save changed them, or put the delivery on that split;
 * `prevPO`, the order as stored before the save, is what says so.
 *
 * Never on an order whose job the tab just moved: the tab re-minted those rows
 * from its own figures, and they are the job's now.
 */
async function writeTabRows(sql, { companyCode, division, po, prevPO, headerEdits, lineEdits, rowsById, mintLineIds }) {
  if (!po || !poProjectIds(po).length || !PO_JOB_DIVISIONS.includes(division)) return 0;
  const h = headerEdits || new Set();
  const ownCodes = h.has('cost_code') || h.has('sub_code');
  const named = h.has('title') || h.has('supplier') || h.has('po_number');
  const figures = rowEditedLineIds(lineEdits);
  // Deliveries the merge gave a row of the save's own (`mintLineIds`): their
  // row is raised here, whole, on their job — see the link check in
  // api/purchase-orders.js.
  const minted = new Set(((mintLineIds && [...mintLineIds]) || []).map(String));
  minted.forEach(id => figures.add(id));
  const prevById = new Map(((prevPO && Array.isArray(prevPO.lines)) ? prevPO.lines : [])
    .filter(l => l && l.id != null).map(l => [String(l.id), l]));
  // Whether a delivery's row takes its job's codes in this save.
  const codesFor = (line, job) => {
    const keys = lineEdits && lineEdits.get(String(line.id));
    if (minted.has(String(line.id))) return true; // a row raised by this save
    if (keys && keys.has('split')) return true;   // put on this job in this save
    if (!job.split) return ownCodes;              // the order's own job, as always
    if (!h.has('splits') && !h.has(`split:${job.split}:codes`) && !h.has(`split:${job.split}:job`)
        && !h.has(`split:${job.split}:add`)) return false;
    if (!prevPO) return true;
    const was = lineJob(prevPO, prevById.get(String(line.id)) || line);
    return was.split !== job.split || was.cost_code !== job.cost_code || was.sub_code !== job.sub_code;
  };
  let n = 0;
  for (const line of (Array.isArray(po.lines) ? po.lines : [])) {
    if (!line || !line.po_row_id || isDailyLine(line) || isInjectedRowId(line.po_row_id)) continue;
    const job = lineJob(po, line);
    const projectId = job.project_id;
    if (!projectId) continue;
    const codes = codesFor(line, job);
    const header = codes || named;
    const rowId = String(line.po_row_id);
    if (figures.has(String(line.id)) && lineHasCost(line)) {
      const date = safeDate(line.date) || safeDate(po.date_created) || new Date().toISOString().slice(0, 10);
      await sql`
        INSERT INTO daily_tracking (
          row_id, project_id, company_code, division,
          date, field_type, employee, cost_code, sub_code,
          material, supplier, po_num,
          units_purchased, unit_cost, material_cost
        ) VALUES (
          ${rowId}, ${projectId}, ${companyCode}, ${division},
          ${date}, 'Material', ${line.employee || null},
          ${job.cost_code || null}, ${job.sub_code || null},
          ${po.title || null}, ${po.supplier || null}, ${po.po_number || null},
          ${floatOrZero(line.qty)}, ${lineUnitCostWithTax(line)}, ${lineAmt(line) + lineTax(line)}
        )
        ON CONFLICT (row_id) DO UPDATE SET
          cost_code       = CASE WHEN ${codes} THEN EXCLUDED.cost_code ELSE daily_tracking.cost_code END,
          sub_code        = CASE WHEN ${codes} THEN EXCLUDED.sub_code  ELSE daily_tracking.sub_code  END,
          material        = EXCLUDED.material,
          supplier        = EXCLUDED.supplier,
          po_num          = EXCLUDED.po_num,
          date            = EXCLUDED.date,
          employee        = EXCLUDED.employee,
          units_purchased = EXCLUDED.units_purchased,
          unit_cost       = EXCLUDED.unit_cost,
          material_cost   = EXCLUDED.material_cost,
          updated_at      = NOW()
        WHERE daily_tracking.company_code = ${companyCode}
          AND daily_tracking.division   = ${division}
          AND daily_tracking.project_id = ${projectId}
          AND daily_tracking.timesheet_entry_id IS NULL
      `;
      n++;
    } else if (figures.has(String(line.id))) {
      await sql`
        UPDATE daily_tracking SET
          units_purchased = 0, unit_cost = 0, material_cost = 0,
          date            = COALESCE(${safeDate(line.date)}::date, daily_tracking.date),
          employee        = ${line.employee || null},
          updated_at      = NOW()
        WHERE company_code = ${companyCode} AND division = ${division}
          AND project_id = ${projectId} AND row_id = ${rowId}
          AND timesheet_entry_id IS NULL
      `;
      n++;
    } else if (header) {
      await sql`
        UPDATE daily_tracking SET
          material   = ${po.title || null},
          supplier   = ${po.supplier || null},
          po_num     = ${po.po_number || null},
          cost_code  = CASE WHEN ${codes} THEN ${job.cost_code || null} ELSE cost_code END,
          sub_code   = CASE WHEN ${codes} THEN ${job.sub_code || null}  ELSE sub_code  END,
          updated_at = NOW()
        WHERE company_code = ${companyCode} AND division = ${division}
          AND project_id = ${projectId} AND row_id = ${rowId}
          AND timesheet_entry_id IS NULL
      `;
      n++;
    }
  }
  // A renumbered order's Daily Tracking deliveries carry its number on their
  // rows, which is how they are matched back to it. Renumbered here by id,
  // whatever the save managed to read of them: left to writeDailyRows alone,
  // a failed read left the rows on the old number, and the next save — no
  // longer seeing two numbers — dropped those deliveries from the order.
  // One statement per job: a split order's rows are on several.
  if (h.has('po_number')) {
    const byJob = new Map();
    for (const l of (Array.isArray(po.lines) ? po.lines : [])) {
      if (!l || !isDailyLine(l) || !l.po_row_id || isInjectedRowId(l.po_row_id)) continue;
      const pid = lineJob(po, l).project_id;
      if (!pid) continue;
      if (!byJob.has(pid)) byJob.set(pid, []);
      byJob.get(pid).push(String(l.po_row_id));
    }
    for (const [projectId, dailyRowIds] of byJob) {
      await sql`
        UPDATE daily_tracking SET po_num = ${po.po_number || null}, updated_at = NOW()
        WHERE company_code = ${companyCode} AND division = ${division}
          AND project_id = ${projectId} AND row_id = ANY(${dailyRowIds})
          AND timesheet_entry_id IS NULL
          AND COALESCE(po_num, '') <> ${po.po_number || ''}
      `;
      n++;
    }
  }
  n += await writeDailyRows(sql, { companyCode, division, po, editedLineIds: [...figures], rowsById });
  return n;
}

// ── Who raised an order, and when ───────────────────────────────────────────
// created_at / created_by sit beside status_changed_at / status_changed_by and
// are shown in the same place, under the order's status. The page that raises
// an order stamps them, the same way a status change is stamped, so the line is
// on screen at once. What the server adds is that the stamp is written ONCE:
// every save carries the order whole, and a copy that lacked the stamp or said
// something else would otherwise overwrite who raised it.

/** An ISO timestamp for `v`, or null when it does not read as a time. */
function safeTimestamp(v) {
  if (v == null || v === '') return null;
  const t = Date.parse(String(v));
  return isNaN(t) ? null : new Date(t).toISOString();
}

const CREATION_KEYS = ['created_at', 'created_by'];

/**
 * Settle `po`'s creation stamp before it is stored. Mutates and returns `po`.
 *
 * `stored` is the copy of this order the server already holds, or null when
 * this save is the one that brings the order into being.
 *
 *  - Already stored: the stored stamp stands, whatever the request says — and
 *    an order stored without one (anything raised before the stamp existed)
 *    stays without one. Saving an order can neither rewrite who raised it nor
 *    claim an old one.
 *  - New: the page's own stamp is kept, so the order reads the same stored as
 *    it did on screen, and an order a stale tab puts back after a delete keeps
 *    the stamp it was raised with. A page that sent none — a tab still running
 *    the code from before this change — gets the signed-in user and the
 *    server's clock instead of no stamp at all.
 *
 * The page's word is taken for a new order's stamp exactly as it is for the
 * status byline beside it.
 */
function settleCreationStamp(po, stored, { username } = {}) {
  if (!po || typeof po !== 'object') return po;
  if (stored) {
    for (const k of CREATION_KEYS) {
      const v = stored[k];
      if (v != null && v !== '') { if (po[k] !== v) po[k] = v; }
      else if (k in po) delete po[k];
    }
    return po;
  }
  const at = safeTimestamp(po.created_at) || new Date().toISOString();
  if (po.created_at !== at) po.created_at = at;
  const sent = typeof po.created_by === 'string' ? po.created_by.trim().slice(0, 200) : '';
  const by = sent || String(username || '').trim();
  if (by) { if (po.created_by !== by) po.created_by = by; }
  else if ('created_by' in po) delete po.created_by;
  return po;
}

/**
 * The same for every order in a list about to replace `storedList` — the
 * division tabs' full-list save. Orders are matched to their stored copies by
 * id, and an order carried over from the stored list unchanged comes out as it
 * went in.
 */
function settleCreationStamps(list, storedList, ctx) {
  const byId = new Map();
  for (const p of (Array.isArray(storedList) ? storedList : [])) {
    if (p && p.id != null && !byId.has(String(p.id))) byId.set(String(p.id), p);
  }
  for (const po of (Array.isArray(list) ? list : [])) {
    if (!po || po.id == null) continue;
    settleCreationStamp(po, byId.get(String(po.id)) || null, ctx);
  }
  return list;
}

// ── The order's own fields: only what the page changed ──────────────────────
//
// Every save carries the order whole — central purchasing one order at a time,
// a division tab its entire list — as that page last saw it. The page's copy is
// often minutes old: each one refreshes every 60 seconds, but skips while a
// field has focus, which on a screen somebody is working in is most of the
// time. Storing that copy whole put back every field as the page had it, so:
//
//  - approving an order on a screen that loaded it before someone filled in
//    its title, supplier and code stored it approved and BLANK; and
//  - a Turf tab editing one order wrote its stale copy of every other order in
//    the list back over purchasing's changes to them, status included.
//
// A page that says which fields it changed — `editedFields` — has only those
// taken from its copy. Every other field keeps the value stored. A page that
// says nothing (one still running the code from before this) is stored whole,
// as it always was.

/**
 * The order-level fields a page edits. Lines and the creation stamp have rules
 * of their own, and so do the order's other jobs (`splits` — settleSplits).
 */
const HEADER_KEYS = [
  'po_number', 'date_created', 'project_id', 'cost_code', 'sub_code',
  'title', 'supplier', 'status', 'notes',
];
// Who set the status and when. They travel with the status they describe:
// taken from the page only when the page changed the status.
const STATUS_STAMP_KEYS = ['status_changed_at', 'status_changed_by'];

/** A request's edited-field list as a Set, or null when it sent none. */
function editedFieldSet(v) {
  if (!Array.isArray(v)) return null;
  // Room for a split order's per-job marks ('split:<id>:job' and the rest —
  // settleSplits) beside the order's own fields.
  return new Set(v.slice(0, 400).map(String));
}

/**
 * The full-list form: `{ [orderId]: [field, ...] }` → Map of id → Set, or null
 * when the request sent none. An order the map does not mention is one the page
 * changed nothing on.
 */
function editedFieldsByOrder(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = new Map();
  for (const [id, fields] of Object.entries(v).slice(0, 5000)) {
    const set = editedFieldSet(fields);
    if (set) out.set(String(id), set);
  }
  return out;
}

const _headerText = v => (v == null ? '' : String(v));

/**
 * Put back the stored value of every order-level field `edited` does not name.
 * Mutates `po`; returns the fields it took from `stored`.
 *
 * No `stored` copy — the order is new — or no `edited` set — the page did not
 * say — leaves `po` as sent.
 */
function settleHeaderFields(po, stored, edited, keys) {
  if (!po || typeof po !== 'object' || !stored || !edited) return [];
  const scope = keys || HEADER_KEYS;
  const kept = [];
  const keep = k => {
    if (_headerText(po[k]) === _headerText(stored[k])) return;
    if (stored[k] === undefined) delete po[k]; else po[k] = stored[k];
    kept.push(k);
  };
  for (const k of scope) if (!edited.has(k)) keep(k);
  if (scope.includes('status') && !edited.has('status')) STATUS_STAMP_KEYS.forEach(keep);
  return kept;
}

/**
 * The order's other jobs, settled job by job and key by key — the way the
 * order's own job and codes are settled field by field (settleHeaderFields).
 * Mutates `po`; returns whether its splits changed.
 *
 * A page marks what it changed on a split, among the order's edited fields:
 *   'split:<id>:add'     it added the job (every key of it is the page's)
 *   'split:<id>:job'     it pointed the job at another project
 *   'split:<id>:codes'   it re-coded it (cost and sub code, as one)
 *   'split:<id>:remove'  it took the job off the order
 * Every split, and every key of one, the page did not mark keeps its stored
 * value. Taking the list whole let a page re-coding one job put its
 * minutes-old copy of every OTHER job back: a job somebody had pointed
 * elsewhere since went back, and the rows of its deliveries were swept off the
 * job they had just moved to. A split the stored order has and the page's copy
 * lacks stays unless the page removed it (somebody added it since); one the
 * page's copy has and the stored order lacks stays off unless the page added
 * it (somebody removed it since). A split a delivery is still on is put back
 * afterwards whatever happened here (keepSplitsInUse).
 *
 * No stored copy — a new order — or no edited set — a page that did not say —
 * leaves `po` as sent, as settleHeaderFields does. So does the bare mark
 * 'splits': a caller saying it replaced the whole list.
 */
function settleSplits(po, stored, edited) {
  if (!po || typeof po !== 'object' || !stored || !edited || edited.has('splits')) return false;
  const before = JSON.stringify(poSplits(po));
  const mine = new Map(poSplits(po).map(s => [s.id, s]));
  const marked = (id, what) => edited.has(`split:${id}:${what}`);
  const out = [];
  for (const s of poSplits(stored)) {
    if (marked(s.id, 'remove')) continue;
    const page = mine.get(s.id);
    const next = { ...s };
    if (page && (marked(s.id, 'job') || marked(s.id, 'add'))) next.project_id = page.project_id;
    if (page && (marked(s.id, 'codes') || marked(s.id, 'add'))) {
      next.cost_code = page.cost_code;
      next.sub_code  = page.sub_code;
    }
    out.push(next);
  }
  const have = new Set(out.map(s => s.id));
  // A job the order already books to under the same codes — its own, or
  // another of its jobs as stored — is not taken a second time. Each page
  // checks its own copy, and two pages adding the site's other jobs a moment
  // apart both marked theirs: the order listed each job twice, and the job's
  // cost was split between two entries nobody could tell apart. The same job
  // under OTHER codes is a job and sub code of its own (one invoice shared out
  // to a job's Flatwork and Curb) and stays. A page's job a delivery of that
  // page is already on stays (taking it away would leave the delivery on no
  // split).
  const onIt = id => (Array.isArray(po.lines) ? po.lines : []).some(l => l && _txt(l.split).trim() === id);
  const own = { project_id: _txt(po.project_id), cost_code: _txt(po.cost_code), sub_code: _txt(po.sub_code) };
  const taken = (s, exceptId) => sameJobCodes(s, own) || out.some(x => x.id !== exceptId && sameJobCodes(x, s));
  for (const s of poSplits(po)) {
    if (have.has(s.id) || !marked(s.id, 'add') || marked(s.id, 'remove')) continue;
    if (taken(s, s.id) && !onIt(s.id)) continue;
    out.push({ ...s });
    have.add(s.id);
  }
  // ...nor pointed at one: a re-point onto a job and codes the order already
  // has keeps the job and codes the split had. A re-CODE is taken as sent,
  // even onto codes another row has: the page has already re-coded its copy
  // of the job's rows, and a tab from before one job could have several codes
  // on an order does not check. Refused here, the tab's next edit of those
  // rows wrote the refused code back to the job while the order kept the old
  // one — the order and the job's cost apart, and nobody had chosen that. Two
  // rows under the same codes book to the same code and cost nothing wrong;
  // the pages refuse it before it is sent.
  for (const s of out) {
    if (!marked(s.id, 'job')) continue;
    if (!taken(s, s.id)) continue;
    const was = poSplits(stored).find(x => x.id === s.id);
    if (was) { s.project_id = was.project_id; s.cost_code = was.cost_code; s.sub_code = was.sub_code; }
  }
  if (out.length) po.splits = out; else delete po.splits;
  return JSON.stringify(out) !== before;
}

// The order's fields no job row carries. Safe to settle again at the moment
// of the write, after the rows were reconciled against the earlier read —
// the job, codes, number, title, supplier and date all reach the rows.
const ROWLESS_HEADER_KEYS = ['status', 'notes'];

// ── A delivery's own figures: only what the page changed ────────────────────
//
// The same staleness, one level down. A page's copy of a delivery is as old as
// its last refresh, and storing it whole put back a quantity purchasing had
// corrected, a unit cost a supervisor re-figured on the job's own row, an
// invoice # somebody else typed. Worse, the purchasing save then wrote those
// figures to the job's cost row.
//
// Per KEY, not per line: typing the invoice # on a stale line must not carry
// that line's old quantity with it. A page that says which keys of which lines
// it changed — `editedLineFields` — has only those taken; every other key of a
// line the stored order also has keeps its stored value. A line the stored
// order does not have is new and comes as sent. A page that says nothing is
// stored whole, as it always was.

/** `{ lineId: [key, ...] }` as a Map of id → Set, or null when the request sent none. */
function editedLineFieldMap(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = new Map();
  for (const [id, keys] of Object.entries(v).slice(0, 2000)) {
    if (Array.isArray(keys)) out.set(String(id), new Set(keys.slice(0, 20).map(String)));
  }
  return out;
}

/** The full-list form, `{ orderId: { lineId: [key, ...] } }`, or null. */
function editedLineFieldsByOrder(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = new Map();
  for (const [id, lines] of Object.entries(v).slice(0, 5000)) {
    const m = editedLineFieldMap(lines);
    if (m) out.set(String(id), m);
  }
  return out;
}

/** The lines whose edits reach their job row — anything but the invoice # alone. */
function rowEditedLineIds(edits) {
  const out = new Set();
  (edits || new Map()).forEach((keys, id) => {
    if (LINE_ROW_KEYS.some(k => keys.has(k))) out.add(String(id));
  });
  return out;
}

/** A percentage tax re-taken on the line's amount, as the pages do it (recalcLineTax). */
function recalcLineTax(line) {
  if (!line || line.tax_pct == null) return;
  const pct = safeFloat(line.tax_pct);
  const t = pct === null ? 0 : lineAmt(line) * pct / 100;
  if (Math.abs(floatOrZero(line.tax) - t) >= 1e-9) line.tax = t ? String(t) : '';
}

const _NO_KEYS = new Set();

/**
 * Did the page convert this line's legacy tax? A line stored before tax was a
 * percentage has a flat dollar tax and no tax_pct. The pages convert it on
 * load (migratePO / _migratePOs) without calling it an edit, so a percentage
 * the page sends that reproduces the stored tax on the stored amount — the
 * conversion's own test — is the page's, kept, and the tax re-taken on the
 * amount. Settling it away kept the old tax dollars after a quantity change
 * that the screen had taxed in full.
 */
function legacyTaxConverted(stored, pctText) {
  if (!stored || stored.tax_pct != null || pctText == null) return false;
  const t = floatOrZero(stored.tax);
  if (t <= 0) return _headerText(pctText) === '';
  const amt = lineAmt(stored);
  const pct = safeFloat(pctText);
  if (amt <= 0 || pct === null) return false;
  return Math.abs(amt * pct / 100 - t) < 0.005;
}

/**
 * Put back the stored value of every key `edits` does not name, on every line
 * of `po` that `stored` also has. Lines are replaced, never mutated — the
 * request's objects may be shared. Returns the ids of the lines it changed.
 *
 * Tax is not a key anyone types: it follows qty × unit cost × tax %. Where
 * those came from different copies it is worked out again from the result,
 * and a legacy flat dollar tax (no tax_pct at all) is kept like any figure.
 *
 * opts.raisedOnly leaves Daily Tracking lines alone — for a settle made after
 * they were derived from their rows, which are newer than any stored copy.
 * opts.skip: line ids to leave exactly as they are.
 * opts.keys: settle only these keys (default: all of LINE_KEYS) — the full-list
 * save settles `split` first, to learn which deliveries moved job.
 */
function settleLineFigures(po, stored, edits, opts) {
  if (!po || !stored || !edits || !Array.isArray(po.lines) || !Array.isArray(stored.lines)) return [];
  const before = new Map(stored.lines.filter(l => l && l.id != null).map(l => [String(l.id), l]));
  const kept = [];
  po.lines = po.lines.map(l => {
    if (!l || l.id == null) return l;
    const was = before.get(String(l.id));
    if (!was || isDailyLine(was) !== isDailyLine(l)) return l;
    if (opts && opts.raisedOnly && isDailyLine(l)) return l;
    if (opts && opts.skip && opts.skip.has(String(l.id))) return l;
    const mine = edits.get(String(l.id)) || _NO_KEYS;
    const converted = legacyTaxConverted(was, l.tax_pct);
    let out = null;
    const take = k => {
      if (mine.has(k) || (k === 'tax_pct' && converted)) return;
      if (_headerText(l[k]) === _headerText(was[k])) return;
      out = out || { ...l };
      if (was[k] === undefined) delete out[k]; else out[k] = was[k];
    };
    const scope = (opts && opts.keys) || LINE_KEYS;
    scope.forEach(k => { if (k !== 'tax') take(k); });
    if (scope.includes('tax') && !mine.has('tax')) {
      if ((out || l).tax_pct == null) take('tax');
      else if (out) recalcLineTax(out);
    }
    if (!out) return l;
    kept.push(String(l.id));
    return out;
  });
  return kept;
}

/**
 * Read a division's purchase-order list along with the timestamp to compare
 * against when writing it back. `exists` distinguishes an absent row from one
 * holding an empty list — they need different SQL to write.
 */
async function readPOBlob(sql, blobKey) {
  // updated_at comes back as TEXT on purpose. app_data.updated_at is a
  // microsecond-precision timestamptz, and the driver parses a timestamptz into
  // a JS Date, which only holds milliseconds — so the microseconds were thrown
  // away on the way out and the value re-bound in casWritePOBlob's WHERE could
  // never equal the stored one. Every compare-and-set lost, all six attempts,
  // and every save and delete central purchasing made answered 409. Text
  // survives the round trip exactly, and Postgres infers timestamptz for the
  // parameter from the comparison.
  const rows = await sql`SELECT value, updated_at::text AS updated_at FROM app_data WHERE key = ${blobKey}`;
  if (!rows.length) return { list: [], updatedAt: null, exists: false };
  const value = rows[0].value;
  return {
    list:      Array.isArray(value) ? value : [],
    updatedAt: rows[0].updated_at,
    exists:    true,
  };
}

/**
 * The version a write stamped, as the ISO time the list PUT answers with, so a
 * page can put the answers of different writes in order. '' when the driver
 * gave none.
 */
function versionText(v) {
  if (v == null || v === '') return '';
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return isNaN(t) ? '' : new Date(t).toISOString();
}

/**
 * Write `list` back to `blobKey`, but only if nobody else has written since
 * `base`. Returns null when the compare-and-set loses, so the caller re-reads;
 * otherwise the version written (versionText — '' when there is none to give).
 *
 * clock_timestamp() rather than NOW(): NOW() is the transaction's start time,
 * so two writes could in principle stamp the same value and leave a third
 * writer's base indistinguishable from the version before it.
 *
 * `marks` ({ companyCode, put, lift } — see withTombstones) are tombstones
 * written, and lifted, in the SAME statement as the list: there is never a
 * moment with the order gone from the list and no tombstone saying so, or a
 * restored order back with its tombstone still standing. A lost
 * compare-and-set writes neither.
 */
async function casWritePOBlob(sql, blobKey, list, base, marks) {
  const json = JSON.stringify(list);
  const m = _marksFor(marks);
  if (m) {
    try {
      const rows = await _writeListMarked(sql, blobKey, json, base, m);
      return rows.length > 0 ? versionText(rows[0].updated_at) : null;
    } catch (err) {
      // The tombstone tables not there yet (a schema that did not apply):
      // the save goes ahead without them, as every save did before them.
      if (!_tombTableMissing(err)) throw err;
    }
  }
  if (base.exists) {
    const updated = await sql`
      UPDATE app_data
      SET    value = ${json}::jsonb, updated_at = clock_timestamp()
      WHERE  key = ${blobKey} AND updated_at = ${base.updatedAt}::timestamptz
      RETURNING key, updated_at
    `;
    return updated.length > 0 ? versionText(updated[0].updated_at) : null;
  }
  // No row yet. DO NOTHING rather than DO UPDATE so a writer that created the
  // row a moment ago is not clobbered by one that read before it existed —
  // that writer loses here and retries against the row it can now see.
  const inserted = await sql`
    INSERT INTO app_data (key, value, updated_at)
    VALUES (${blobKey}, ${json}::jsonb, clock_timestamp())
    ON CONFLICT (key) DO NOTHING
    RETURNING key, updated_at
  `;
  return inserted.length > 0 ? versionText(inserted[0].updated_at) : null;
}

/**
 * Apply `mutate` to a division's purchase-order list and save it, retrying
 * from a fresh read whenever another writer got there first.
 *
 * `mutate(list)` must return the new list, or null to abandon the write (used
 * when a delete finds nothing to delete). It may be called more than once, so
 * it has to derive everything from the list it is handed. It may be async —
 * reconcileDailyLines reads the job rows for the list it is handed.
 *
 * It may also return withTombstones(list, marks) — the new list and the
 * tombstones that go with it, written in the same statement — or
 * abort(reason): a REFUSAL. null cannot say that: it reads as "nothing to
 * write", and upsertPO then went on to delete superseded rows, mirror the
 * order and write its Daily Tracking rows as if the save had landed. An abort
 * writes nothing and answers { ok: false, aborted: true, reason }, and the
 * caller undoes what it wrote before the compare-and-set (see upsertPO).
 */
async function mutatePOBlob(sql, blobKey, mutate) {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const base = await readPOBlob(sql, blobKey);
    let next = await mutate(base.list);
    if (next === null) return { ok: true, changed: false, list: base.list };
    if (isAbort(next)) {
      return { ok: false, aborted: true, reason: next.reason, detail: next.detail || null, changed: false, list: base.list };
    }
    let marks = null;
    if (next && next[MARKED]) { marks = next.marks; next = next.list; }
    const at = await casWritePOBlob(sql, blobKey, next, base, marks);
    if (at !== null) {
      return { ok: true, changed: true, list: next, updatedAt: at || null };
    }
  }
  return { ok: false, changed: false, list: null };
}

// ── Deleted stays deleted: tombstones ───────────────────────────────────────
// A delete, or a move to another division, used to last only until the next
// save from a tab opened before it. The PO page re-sends an order it still
// holds (and retries a failed save every poll), the job pages re-send their
// whole list, and the job pages replay a week of their own cost-row writes —
// so a deleted order, delivery or cost row came back, and a moved order was
// stored in the old division again with its job charged twice.
//
// record_tombstones (neon-schema.sql) remembers what went, keyed by
// (company, kind, scope, record id):
//   po        an order, scope = the division whose list it left. A half-landed
//             move leaves the order in two lists on purpose (removePO), and
//             deleting the leftover must not touch the live copy.
//   po_line   a delivery, scope '', id '<orderId>:<lineId>'. Never a Daily
//             Tracking line ('dr-<row>'): those are re-derived from their rows,
//             so a tombstone on one would do nothing while its row stands.
//   daily_row a job cost row, scope = its division.
//
// Each is written in the SAME statement as the removal — beside the list's
// compare-and-set (casWritePOBlob), or on the row DELETE ... RETURNING — and
// every write that could bring the record back reads it inside its own
// compare-and-set attempt, after that attempt's read. A save that read the
// list before the delete and writes after it loses its compare-and-set, since
// the delete moved the version in the same statement that wrote the
// tombstone; its retry reads the tombstone. Only an order (or delivery) no
// stored copy carries can be one that was deleted, so only those are looked
// up: a save that brings nothing new reads nothing more.
//
// A save that brings one back is answered as having landed — 200
// { deleted: true } or { moved: true, division } — and writes nothing, and
// what it carried is kept in record_tombstone_rejects for the restore card and
// the division's change log. A refusal would be worse for the tabs it reaches:
// the PO page retries a failed save on every poll, with an error each time,
// and a job page gives up on everything it still owed.

const TOMB_PO = 'po';
const TOMB_LINE = 'po_line';
const TOMB_ROW = 'daily_row';
const TOMB_REASONS = ['deleted', 'moved'];
const REJECT_PAYLOAD_MAX = 65536;

/** The record id of a delivery's tombstone. */
function lineTombId(orderId, lineId) {
  return `${orderId}:${lineId}`;
}
const tombKey = (kind, scope, id) => `${kind}\u0000${scope == null ? '' : scope}\u0000${id}`;

const MARKED = Symbol('po-sync tombstones');
const ABORTED = Symbol('po-sync abort');

/**
 * What a mutator returns to write `list` and, in the same statement, the
 * tombstones in `marks`: { companyCode, put: [tombstone, ...], lift: [{ kind,
 * scope, record_id }, ...] }. `put` ones are written (a later one for the same
 * record replaces the earlier); `lift` ones removed.
 */
function withTombstones(list, marks) {
  return { [MARKED]: true, list, marks };
}

/** What a mutator returns to REFUSE: nothing is written. See mutatePOBlob. */
function abort(reason, detail) {
  return { [ABORTED]: true, reason: String(reason || 'aborted'), ...(detail ? { detail } : {}) };
}
function isAbort(v) {
  return Boolean(v && typeof v === 'object' && v[ABORTED]);
}

// The tombstone tables are new. A database the schema has not reached yet
// answers "relation does not exist": reads then find nothing, and writes go
// ahead without them, as every save did before — once, in the log.
let _tombMissingSaid = false;
function _tombTableMissing(err) {
  const msg = String((err && err.message) || '');
  const missing = Boolean(err) && (err.code === '42P01' || /relation "record_tombstone/i.test(msg));
  if (missing && !_tombMissingSaid) {
    _tombMissingSaid = true;
    console.error('[po-sync] record_tombstones is not in this database yet — deletes are not remembered until the schema is applied');
  }
  return missing;
}

function _tombRow(t) {
  const txt = v => (v == null || v === '' ? null : String(v));
  return {
    kind: String(t.kind),
    scope: t.scope == null ? '' : String(t.scope),
    record_id: String(t.record_id),
    division: txt(t.division),
    parent_id: txt(t.parent_id),
    reason: TOMB_REASONS.includes(t.reason) ? t.reason : 'deleted',
    moved_to: txt(t.moved_to),
    po_number: txt(t.po_number),
    snapshot: t.snapshot === undefined ? null : t.snapshot,
    deleted_by: txt(t.deleted_by),
    via: txt(t.via),
  };
}

/** The marks as the statement takes them, or null when there are none. */
function _marksFor(marks) {
  if (!marks || !marks.companyCode) return null;
  const put = new Map();
  for (const t of (Array.isArray(marks.put) ? marks.put : [])) {
    if (!t || !t.kind || t.record_id == null || t.record_id === '') continue;
    const row = _tombRow(t);
    put.set(tombKey(row.kind, row.scope, row.record_id), row);
  }
  const lift = new Map();
  for (const t of (Array.isArray(marks.lift) ? marks.lift : [])) {
    if (!t || !t.kind || t.record_id == null || t.record_id === '') continue;
    const k = tombKey(t.kind, t.scope, t.record_id);
    // One statement may not both write and remove the same row.
    if (put.has(k)) continue;
    lift.set(k, { kind: String(t.kind), scope: t.scope == null ? '' : String(t.scope), record_id: String(t.record_id) });
  }
  if (!put.size && !lift.size) return null;
  return { companyCode: String(marks.companyCode), put: [...put.values()], lift: [...lift.values()] };
}

/**
 * The list write with its tombstones, as one statement: the list's write (a
 * compare-and-set on `base`, or — base null — the plain upsert the full-list
 * PUT makes under ?force=1), and beside it the tombstones it puts and lifts,
 * which select FROM the write — so a write that does not land writes none.
 * Returns the write's rows ([{ key, updated_at }] or []).
 */
async function _writeListMarked(sql, blobKey, json, base, m) {
  const co = m.companyCode;
  const put = JSON.stringify(m.put);
  const lift = JSON.stringify(m.lift);
  if (base === null) {
    return sql`
      WITH w AS (
        INSERT INTO app_data (key, value, updated_at)
        VALUES (${blobKey}, ${json}::jsonb, NOW())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
        RETURNING key, updated_at
      ), l AS (
        DELETE FROM record_tombstones r
        USING w, jsonb_to_recordset(${lift}::jsonb) AS y(kind text, scope text, record_id text)
        WHERE r.company_code = ${co}::text AND r.kind = y.kind AND r.scope = y.scope AND r.record_id = y.record_id
        RETURNING r.record_id
      ), t AS (
        INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, parent_id, reason,
                                       moved_to, po_number, snapshot, deleted_by, via)
        SELECT ${co}::text, x.kind, x.scope, x.record_id, x.division, x.parent_id, x.reason,
               x.moved_to, x.po_number, x.snapshot, x.deleted_by, x.via
        FROM w, jsonb_to_recordset(${put}::jsonb) AS x(kind text, scope text, record_id text, division text,
               parent_id text, reason text, moved_to text, po_number text, snapshot jsonb, deleted_by text, via text)
        ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
          division = EXCLUDED.division, parent_id = EXCLUDED.parent_id, reason = EXCLUDED.reason,
          moved_to = EXCLUDED.moved_to, po_number = EXCLUDED.po_number, snapshot = EXCLUDED.snapshot,
          deleted_at = NOW(), deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
        RETURNING record_tombstones.record_id
      )
      SELECT key, updated_at, (SELECT COUNT(*) FROM t) AS tombstoned, (SELECT COUNT(*) FROM l) AS lifted FROM w
    `;
  }
  if (base.exists) {
    return sql`
      WITH w AS (
        UPDATE app_data
        SET    value = ${json}::jsonb, updated_at = clock_timestamp()
        WHERE  key = ${blobKey} AND updated_at = ${base.updatedAt}::timestamptz
        RETURNING key, updated_at
      ), l AS (
        DELETE FROM record_tombstones r
        USING w, jsonb_to_recordset(${lift}::jsonb) AS y(kind text, scope text, record_id text)
        WHERE r.company_code = ${co}::text AND r.kind = y.kind AND r.scope = y.scope AND r.record_id = y.record_id
        RETURNING r.record_id
      ), t AS (
        INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, parent_id, reason,
                                       moved_to, po_number, snapshot, deleted_by, via)
        SELECT ${co}::text, x.kind, x.scope, x.record_id, x.division, x.parent_id, x.reason,
               x.moved_to, x.po_number, x.snapshot, x.deleted_by, x.via
        FROM w, jsonb_to_recordset(${put}::jsonb) AS x(kind text, scope text, record_id text, division text,
               parent_id text, reason text, moved_to text, po_number text, snapshot jsonb, deleted_by text, via text)
        ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
          division = EXCLUDED.division, parent_id = EXCLUDED.parent_id, reason = EXCLUDED.reason,
          moved_to = EXCLUDED.moved_to, po_number = EXCLUDED.po_number, snapshot = EXCLUDED.snapshot,
          deleted_at = NOW(), deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
        RETURNING record_tombstones.record_id
      )
      SELECT key, updated_at, (SELECT COUNT(*) FROM t) AS tombstoned, (SELECT COUNT(*) FROM l) AS lifted FROM w
    `;
  }
  return sql`
    WITH w AS (
      INSERT INTO app_data (key, value, updated_at)
      VALUES (${blobKey}, ${json}::jsonb, clock_timestamp())
      ON CONFLICT (key) DO NOTHING
      RETURNING key, updated_at
    ), l AS (
      DELETE FROM record_tombstones r
      USING w, jsonb_to_recordset(${lift}::jsonb) AS y(kind text, scope text, record_id text)
      WHERE r.company_code = ${co}::text AND r.kind = y.kind AND r.scope = y.scope AND r.record_id = y.record_id
      RETURNING r.record_id
    ), t AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, parent_id, reason,
                                     moved_to, po_number, snapshot, deleted_by, via)
      SELECT ${co}::text, x.kind, x.scope, x.record_id, x.division, x.parent_id, x.reason,
             x.moved_to, x.po_number, x.snapshot, x.deleted_by, x.via
      FROM w, jsonb_to_recordset(${put}::jsonb) AS x(kind text, scope text, record_id text, division text,
             parent_id text, reason text, moved_to text, po_number text, snapshot jsonb, deleted_by text, via text)
      ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
        division = EXCLUDED.division, parent_id = EXCLUDED.parent_id, reason = EXCLUDED.reason,
        moved_to = EXCLUDED.moved_to, po_number = EXCLUDED.po_number, snapshot = EXCLUDED.snapshot,
        deleted_at = NOW(), deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
      RETURNING record_tombstones.record_id
    )
    SELECT key, updated_at, (SELECT COUNT(*) FROM t) AS tombstoned, (SELECT COUNT(*) FROM l) AS lifted FROM w
  `;
}

/**
 * The full-list PUT's write of its list: a compare-and-set on `base`
 * ({ exists, updatedAt } as text), or the plain upsert when `base` is null
 * (?force=1), with `marks` written in the same statement. Answers the write's
 * rows, as the PUT's own statements do: [{ updated_at }], or [] when the
 * compare-and-set lost.
 */
async function writePOList(sql, { blobKey, json, base, marks }) {
  const m = _marksFor(marks);
  if (!m) return null;
  try {
    return await _writeListMarked(sql, blobKey, json, base, m);
  } catch (err) {
    if (!_tombTableMissing(err)) throw err;
    return null;   // the caller writes it the way it always did
  }
}

/**
 * The tombstones standing for `keys` ([{ kind, scope, record_id }]), as a Map
 * from tombKey to the row. Empty when the table is not there yet.
 */
async function readTombstones(sql, companyCode, keys) {
  const seen = new Map();
  for (const k of (keys || [])) {
    if (!k || !k.kind || k.record_id == null || k.record_id === '') continue;
    const scope = k.scope == null ? '' : String(k.scope);
    seen.set(tombKey(k.kind, scope, k.record_id), [String(k.kind), scope, String(k.record_id)]);
  }
  if (!seen.size) return new Map();
  const all = [...seen.values()];
  try {
    const rows = await sql`
      SELECT t.kind, t.scope, t.record_id, t.division, t.parent_id, t.reason, t.moved_to,
             t.po_number, t.deleted_at, t.deleted_by, t.via
      FROM   record_tombstones t
      JOIN   unnest(${all.map(a => a[0])}::text[], ${all.map(a => a[1])}::text[], ${all.map(a => a[2])}::text[])
               AS k(kind, scope, record_id)
        ON   t.kind = k.kind AND t.scope = k.scope AND t.record_id = k.record_id
      WHERE  t.company_code = ${companyCode}
    `;
    return new Map((Array.isArray(rows) ? rows : []).map(r => [tombKey(r.kind, r.scope, r.record_id), r]));
  } catch (err) {
    if (_tombTableMissing(err)) return new Map();
    throw err;
  }
}

/**
 * The PO numbers a division must not hand out again, as the minters read them
 * (PO-####): the numbers of its deleted and moved-out orders, and the numbers
 * its Daily Tracking rows carry (a row naming PO-0043 on its job is recorded on
 * whichever order carries that number — a new order given it would take the
 * old one's deliveries). A minter (purchase-orders.html nextPONumber, Mathis's
 * mintNumber) takes the lowest number above the highest of its list that is
 * not among these, so one mistyped number on a job row ("PO-00430") is skipped
 * rather than moving all later numbering past it — and the only numbers it can
 * reach lie above that highest. So only those are answered: above `above` (the
 * highest number on the list the caller holds), lowest first, at most
 * RETIRED_CAP from each source.
 *
 * { numbers, through }: `through`, when set, says every number from `above`
 * up to it is taken — a run longer than one read (job rows carrying thousands
 * of numbers from before the list, say). A minter starts past it; `numbers`
 * are then the ones above it. Advisory: a failed read answers what it has.
 */
const RETIRED_CAP = 5000;
async function retiredNumbers(sql, companyCode, division, opts) {
  const numOf = n => { const m = /^PO-(\d+)$/i.exec(String(n == null ? '' : n).trim()); return m ? Number(m[1]) : null; };
  let from = Math.max(0, Math.floor(Number(opts && opts.above) || 0));
  let through = null;
  // Each round reads the lowest numbers above `from`. A source that filled
  // its read is only known up to the last number it gave (`top`). A walk
  // from `from` that stops at or below `top` is answered; one that runs past
  // it found every number up to `top` taken, and the next round starts there.
  for (let round = 0; round < 20; round++) {
    const out = new Map();
    let top = Infinity;
    const take = (list, field) => {
      const got = (Array.isArray(list) ? list : []).map(r => String(r[field] == null ? '' : r[field]).trim())
        .filter(t => { const v = numOf(t); return v != null && v > from; });
      got.forEach(t => out.set(t, numOf(t)));
      if (got.length >= RETIRED_CAP) top = Math.min(top, Math.max(...got.map(numOf)));
    };
    try {
      take(await sql`
        SELECT n.po_number FROM (
          SELECT DISTINCT TRIM(po_number) AS po_number FROM record_tombstones
          WHERE company_code = ${companyCode} AND kind = 'po' AND division = ${division}
            AND TRIM(po_number) ~* '^PO-[0-9]+$'
        ) n
        WHERE SUBSTRING(n.po_number FROM '[0-9]+$')::numeric > ${from}
        ORDER BY SUBSTRING(n.po_number FROM '[0-9]+$')::numeric, n.po_number
        LIMIT ${RETIRED_CAP}
      `, 'po_number');
    } catch (err) {
      if (!_tombTableMissing(err)) console.error('[po-sync] could not read retired PO numbers:', err.message);
    }
    if (PO_JOB_DIVISIONS.includes(division)) {
      try {
        take(await sql`
          SELECT n.po_num FROM (
            SELECT DISTINCT TRIM(po_num) AS po_num FROM daily_tracking
            WHERE company_code = ${companyCode} AND division = ${division}
              AND TRIM(po_num) ~* '^PO-[0-9]+$'
          ) n
          WHERE SUBSTRING(n.po_num FROM '[0-9]+$')::numeric > ${from}
          ORDER BY SUBSTRING(n.po_num FROM '[0-9]+$')::numeric, n.po_num
          LIMIT ${RETIRED_CAP}
        `, 'po_num');
      } catch (err) {
        console.error('[po-sync] could not read the PO numbers on job rows:', err.message);
      }
    }
    const taken = new Set(out.values());
    let next = from + 1;
    while (taken.has(next)) next++;
    if (next <= top) {
      const numbers = [...out].filter(e => e[1] <= top)
        .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(e => e[0]);
      return { numbers, through };
    }
    through = top;
    from = top;
  }
  return { numbers: [], through };
}

/** The highest PO-#### number on a list of orders, as the minters read it (0 for none). */
function highestPONumber(list) {
  let max = 0;
  (Array.isArray(list) ? list : []).forEach(po => {
    const m = /^PO-(\d+)$/i.exec(String(po && po.po_number != null ? po.po_number : '').trim());
    if (m && Number(m[1]) > max) max = Number(m[1]);
  });
  return max;
}

/** What a save that would bring back a tombstoned order is answered. */
function tombstoneAnswer(t) {
  if (!t) return null;
  if (t.reason === 'moved' && t.moved_to) {
    return { moved: true, division: String(t.moved_to), poNumber: t.po_number || null };
  }
  return {
    deleted: true,
    poNumber: t.po_number || null,
    deletedBy: t.deleted_by || null,
    deletedAt: t.deleted_at ? new Date(t.deleted_at).toISOString() : null,
  };
}

/**
 * Where an order lives on outside `division`, or null: another division's list
 * holding its id, or its mirror row filed under another division. A restore
 * of a copy deleted here — the cleared leftover of a half-landed move — must
 * not put it back while it lives on there: it would sit in two lists, with its
 * deliveries charged on both divisions' jobs (the double charge the moved
 * marker exists to stop). { division, poNumber }.
 */
async function livesElsewhere(sql, companyCode, division, orderId) {
  const id = String(orderId);
  const others = PO_SOURCE_DIVISIONS.concat([PO_GENERAL_DIVISION]).filter(d => d !== division);
  const keys = others.map(d => blobKeyFor(companyCode, d));
  const hit = await sql`
    SELECT a.key, o->>'po_number' AS po_number
    FROM app_data a,
         jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) o
    WHERE a.key = ANY(${keys}) AND o->>'id' = ${id}
    LIMIT 1
  `;
  if (hit.length) {
    const d = others.find(x => blobKeyFor(companyCode, x) === hit[0].key) || '';
    return { division: d, poNumber: hit[0].po_number || null };
  }
  const m = await sql`SELECT division, po_num FROM purchase_orders WHERE company_code = ${companyCode} AND id = ${id}`;
  const at = m.length ? String(m[0].division || '') : '';
  if (at && at !== String(division)) return { division: at, poNumber: m[0].po_num || null };
  return null;
}

/**
 * May an order absent from `division`'s list be saved there? Null when it
 * may; otherwise the answer (tombstoneAnswer) for a save of one somebody
 * deleted or moved out of it.
 *
 *  - its tombstone in this division, unless the save is a deliberate move
 *    back (`sourceHolds`: `from` names a list still holding the order — the
 *    move's own statement lifts it);
 *  - for a move (`prevDivision`) whose source no longer holds it: the source's
 *    tombstone — a delete there, or a move to somewhere other than here (a
 *    move TO here is this same move finishing);
 *  - an order moved before there were tombstones has no marker: when its
 *    mirror row says it lives in a third division, the save is answered as a
 *    move there (`mirror`).
 */
async function orderGate(sql, { companyCode, division, prevDivision, orderId, sourceHolds, mirror }) {
  const keys = [{ kind: TOMB_PO, scope: division, record_id: orderId }];
  const askSource = Boolean(prevDivision) && !sourceHolds;
  if (askSource) keys.push({ kind: TOMB_PO, scope: prevDivision, record_id: orderId });
  const found = await readTombstones(sql, companyCode, keys);
  const here = found.get(tombKey(TOMB_PO, division, orderId)) || null;
  const there = askSource ? (found.get(tombKey(TOMB_PO, prevDivision, orderId)) || null) : null;
  // Where the order lives now, by its mirror row — '' when nowhere else.
  const elsewhere = async () => {
    try {
      const m = await sql`
        SELECT division, po_num FROM purchase_orders WHERE company_code = ${companyCode} AND id = ${orderId}
      `;
      const at = m && m.length ? String(m[0].division || '') : '';
      if (at && at !== String(division) && at !== String(prevDivision || '')) {
        return { moved: true, division: at, poNumber: m[0].po_num || null };
      }
    } catch (err) {
      console.error('[po-sync] could not read where an order\'s mirror row is:', err.message);
    }
    return null;
  };
  let answer = null;
  if (here && !sourceHolds) answer = tombstoneAnswer(here);
  else if (there && !(there.reason === 'moved' && String(there.moved_to || '') === String(division))) answer = tombstoneAnswer(there);
  // A copy deleted here that lives on in another division — the leftover of a
  // half-landed move, cleared — is answered with where it lives.
  if (answer && answer.deleted && mirror) return (await elsewhere()) || answer;
  if (answer) return answer;
  if (mirror && !here && (!prevDivision || !sourceHolds)) return elsewhere();
  return null;
}

/**
 * The deliveries of `lines` that were deleted from order `orderId`: ids of
 * those no copy in `storedCopies` carries whose tombstone stands. Never a
 * Daily Tracking line (see above), nor one being restored.
 */
async function goneLineIds(sql, companyCode, orderId, lines, storedCopies, restoring) {
  const copies = (storedCopies || []).filter(Boolean);
  if (!copies.length) return new Set();
  const have = new Set();
  copies.forEach(c => ((Array.isArray(c.lines) ? c.lines : [])).forEach(l => {
    if (l && l.id != null) have.add(String(l.id));
  }));
  const ask = (Array.isArray(lines) ? lines : []).filter(l => l && l.id != null && !isDailyLine(l)
    && !have.has(String(l.id)) && !(restoring && restoring.has(String(l.id))));
  if (!ask.length) return new Set();
  const found = await readTombstones(sql, companyCode,
    ask.map(l => ({ kind: TOMB_LINE, scope: '', record_id: lineTombId(orderId, l.id) })));
  const hit = ask.filter(l => found.has(tombKey(TOMB_LINE, '', lineTombId(orderId, l.id))));
  const out = new Set(hit.map(l => String(l.id)));
  // Each one's tombstone (who deleted it, when), for the save's answer.
  out.tombs = new Map(hit.map(l => [String(l.id), found.get(tombKey(TOMB_LINE, '', lineTombId(orderId, l.id)))]));
  return out;
}

/**
 * A delivery a save carried that somebody deleted since that copy was read,
 * as the save's answer names it (`dropped.lines`, as the whole-list PUT's): so
 * the page that sent it can say who deleted which delivery — and, where the
 * save carried an edit of it (`edited`), that the change was not kept —
 * rather than the delivery just vanishing from it.
 */
function droppedLineOf(po, line, tomb, edited) {
  const j = lineJob(po, line);
  return {
    orderId: String(po.id), lineId: String(line.id), po_number: po.po_number || null,
    date: line.date || null, invoice_num: line.invoice_num || null,
    // The job row it was on in the copy the page sent, so the page can name
    // it (two 12/8 deliveries of one invoice, on Flatwork and on Curb), and
    // whether this save carried an edit of it: only then was a change of the
    // user's not kept.
    project_id: j.project_id || null, cost_code: j.cost_code || '', sub_code: j.sub_code || '',
    edited: Boolean(edited),
    deleted: true, deletedBy: (tomb && tomb.deleted_by) || null,
  };
}

/**
 * The deliveries tombstones for what a save takes off an order: every raised
 * delivery `before` carries that `after` does not. Daily Tracking lines never.
 * Each snapshot is the delivery as it was, with `charged_to`: the job and
 * codes of the order's row it was on then — where a restore puts it back,
 * whatever that row has become since (re-coded, pointed at another job).
 */
function removedLineTombs(before, after, { division, by, via } = {}) {
  if (!before || !Array.isArray(before.lines)) return [];
  const kept = new Set(((after && Array.isArray(after.lines)) ? after.lines : [])
    .filter(l => l && l.id != null).map(l => String(l.id)));
  return before.lines
    .filter(l => l && l.id != null && !isDailyLine(l) && !kept.has(String(l.id)))
    .map(l => {
      const j = lineJob(before, l);
      return {
        kind: TOMB_LINE, scope: '', record_id: lineTombId(before.id, l.id), division: division || null,
        parent_id: String(before.id), reason: 'deleted', po_number: before.po_number || null,
        snapshot: Object.assign({}, l, { charged_to: { project_id: j.project_id, cost_code: j.cost_code, sub_code: j.sub_code } }),
        deleted_by: by || null, via: via || null,
      };
    });
}

/** An order's own tombstone, for a delete (or a move: reason 'moved'). */
function orderTomb(order, { division, by, via, reason, movedTo, snapshot } = {}) {
  return {
    kind: TOMB_PO, scope: division, record_id: String(order.id), division,
    reason: reason || 'deleted', moved_to: movedTo || null, po_number: order.po_number || null,
    snapshot: snapshot === undefined ? order : snapshot, deleted_by: by || null, via: via || null,
  };
}

function _capPayload(p) {
  const v = p === undefined ? null : p;
  let text;
  try { text = JSON.stringify(v); } catch { return { unreadable: true }; }
  if (text === undefined) return null;
  if (text.length <= REJECT_PAYLOAD_MAX) return v;
  return { truncated: true, size: text.length, head: text.slice(0, REJECT_PAYLOAD_MAX - 4096) };
}

/**
 * Keep what a save from an open tab carried for a record somebody deleted or
 * moved — answered as landed, but not stored. One row per distinct payload per
 * person and record: a tab re-sends its whole list on every save. Never throws:
 * the save it describes has already been answered.
 */
async function logRejects(sql, companyCode, rejects) {
  const seen = new Set();
  const rows = [];
  for (const r of (rejects || [])) {
    if (!r || !r.kind || r.record_id == null || r.record_id === '') continue;
    const userId = Number.isInteger(Number(r.userId)) && r.userId !== null && r.userId !== '' ? Number(r.userId) : null;
    const row = {
      kind: String(r.kind), scope: r.scope == null ? '' : String(r.scope), record_id: String(r.record_id),
      division: r.division == null ? null : String(r.division),
      answer: ['moved', 'stale'].includes(r.answer) ? r.answer : 'deleted',
      user_id: userId, username: r.username == null ? null : String(r.username),
      via: r.via == null ? null : String(r.via), payload: _capPayload(r.payload),
    };
    const k = JSON.stringify([row.kind, row.scope, row.record_id, row.user_id, row.payload]);
    if (seen.has(k)) continue;
    seen.add(k);
    rows.push(row);
  }
  if (!rows.length) return 0;
  try {
    const out = await sql`
      INSERT INTO record_tombstone_rejects (company_code, kind, scope, record_id, division, answer,
                                            user_id, username, via, payload)
      SELECT ${companyCode}::text, x.kind, x.scope, x.record_id, x.division, x.answer,
             x.user_id, x.username, x.via, x.payload
      FROM   jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(kind text, scope text, record_id text,
               division text, answer text, user_id integer, username text, via text, payload jsonb)
      WHERE  NOT EXISTS (
        SELECT 1 FROM record_tombstone_rejects r
        WHERE  r.company_code = ${companyCode}::text AND r.kind = x.kind AND r.scope = x.scope
          AND  r.record_id = x.record_id AND r.user_id IS NOT DISTINCT FROM x.user_id
          AND  r.payload IS NOT DISTINCT FROM x.payload)
      RETURNING id
    `;
    return Array.isArray(out) ? out.length : 0;
  } catch (err) {
    if (!_tombTableMissing(err)) console.error('[po-sync] could not keep what an open tab sent for a deleted record:', err.message);
    return 0;
  }
}

/**
 * Delete, again, every row of `rowIds` whose daily_row tombstone stands — the
 * sweep a writer runs straight after writing rows by id, which closes the
 * moment between its own check and a delete committing. Returns the ids it
 * removed.
 */
async function sweepTombstonedRows(sql, companyCode, rowIds) {
  const ids = [...new Set((rowIds || []).map(String).filter(id => id && !isInjectedRowId(id)))];
  if (!ids.length) return new Set();
  try {
    // Each tombstone of a row deleted again is dated now, in the statement:
    // the row was back for a moment, and whoever read it then learns it is
    // gone again.
    const gone = await sql`
      WITH gone AS (
        DELETE FROM daily_tracking d
        WHERE  d.company_code = ${companyCode} AND d.row_id = ANY(${ids}) AND d.timesheet_entry_id IS NULL
          AND  EXISTS (SELECT 1 FROM record_tombstones t
                       WHERE t.company_code = d.company_code AND t.kind = 'daily_row'
                         AND t.scope = d.division AND t.record_id = d.row_id)
        RETURNING d.row_id, d.division
      ), moved AS (
        UPDATE record_tombstones rt SET deleted_at = NOW()
        FROM   gone
        WHERE  rt.company_code = ${companyCode} AND rt.kind = 'daily_row'
          AND  rt.scope = gone.division AND rt.record_id = gone.row_id
        RETURNING rt.record_id
      )
      SELECT row_id FROM gone
    `;
    return new Set((Array.isArray(gone) ? gone : []).map(r => String(r.row_id)));
  } catch (err) {
    if (_tombTableMissing(err)) return new Set();
    console.error('[po-sync] could not sweep removed cost rows:', err.message);
    return new Set();
  }
}

// ── Fingerprints, for a change made from a card (Mathis) ────────────────────
// A card shows a record as it was read; the confirm must not write over a
// record that changed since. orderFingerprint is what the card stores and
// what the write compares (req.mathis.expectOrder): a hash of the projection
// of the order onto what the card shows and what decides which cost rows
// move — never a time stamp, so a row sync that only re-derives a Daily
// Tracking line does not stale a card about the order's header.

const FP_HEADER = ['po_number', 'date_created', 'project_id', 'cost_code', 'sub_code', 'title', 'supplier', 'status', 'notes'];

function _canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(_canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + _canonical(v[k])).join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}

/**
 * SHA-256 (hex) of `order` projected onto `projection`:
 *   fields     header keys (default: the order's own fields, FP_HEADER)
 *   splits     false to leave out the order's other jobs (default: in)
 *   lines      'raised' (every delivery not from Daily Tracking), or an array
 *              of delivery ids (those, Daily Tracking ones included, and which
 *              of them are missing); default: none
 *   lineKeys   the keys of each delivery (default: LINE_KEYS and po_row_id)
 *   dailyCount true to count the Daily Tracking deliveries
 * A missing order (null) has a fingerprint of its own — the base of a create,
 * "must not exist".
 */
function orderFingerprint(order, projection) {
  const p = projection || {};
  let view;
  if (!order || typeof order !== 'object') {
    view = { absent: true };
  } else {
    view = { fields: {} };
    (Array.isArray(p.fields) ? p.fields : FP_HEADER).forEach(k => { view.fields[String(k)] = _txt(order[k]); });
    if (p.splits !== false) {
      view.splits = poSplits(order).map(s => ({
        id: _txt(s.id), project_id: _txt(s.project_id), cost_code: _txt(s.cost_code), sub_code: _txt(s.sub_code),
      })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    const lines = (Array.isArray(order.lines) ? order.lines : []).filter(l => l && l.id != null);
    let pick = null;
    if (p.lines === 'raised' || p.lines === true) pick = lines.filter(l => !isDailyLine(l));
    else if (Array.isArray(p.lines)) {
      const want = new Set(p.lines.map(String));
      pick = lines.filter(l => want.has(String(l.id)));
      view.missing = [...want].filter(id => !pick.some(l => String(l.id) === id)).sort();
    }
    if (pick) {
      const keys = Array.isArray(p.lineKeys) ? p.lineKeys : LINE_KEYS.concat(['po_row_id']);
      view.lines = pick.map(l => {
        const o = { id: _txt(l.id), source: isDailyLine(l) ? DAILY_SOURCE : '' };
        keys.forEach(k => { o[String(k)] = _txt(l[k]); });
        return o;
      }).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    if (p.dailyCount) view.dailyCount = lines.filter(isDailyLine).length;
  }
  return crypto.createHash('sha256').update(_canonical(view)).digest('hex');
}

/**
 * The id of the cost row a change made from a card raises for delivery
 * `lineId` of order `orderId`: a UUID derived from the action's own id
 * (`seed`, req.mathis.rowSeed), so running the same change twice — the confirm
 * re-run after an interrupted attempt — writes the same rows instead of a
 * second set. The seed is the action's random id, so nobody can aim one at a
 * row that already exists.
 */
function derivedRowId(seed, orderId, lineId) {
  const h = crypto.createHash('sha256').update(`fct-po-row\u0000${seed}\u0000${orderId}\u0000${lineId}`).digest();
  h[6] = (h[6] & 0x0f) | 0x80;   // version 8: custom
  h[8] = (h[8] & 0x3f) | 0x80;   // RFC 4122 variant
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

// ── Normalized mirror ───────────────────────────────────────────────────────
// The blob is the source of truth on read; these tables back the reporting
// queries and the recovery fallback in api/purchase-orders.js. A single-order
// write mirrors only its own row, never the division-wide delete-and-reinsert
// the full-list PUT does — that would wipe every order purchasing did not send.

/** The order's splits as JSON text for the mirror's jsonb column, or null. */
function splitsJson(po) {
  const s = poSplits(po);
  return s.length ? JSON.stringify(s) : null;
}

async function mirrorOnePO(sql, companyCode, division, po) {
  // The row's created_at is the order's own creation stamp when it has one. An
  // order raised before the stamp existed keeps the time its row was first
  // written, and created_by stays empty — see the fallback in
  // api/purchase-orders.js, which reports the one only alongside the other.
  const createdAt = safeTimestamp(po.created_at);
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
      ${splitsJson(po)}::jsonb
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
    WHERE purchase_orders.company_code = ${companyCode}
    RETURNING id
  `;
  // Another company's order holds this id (the key is the id alone): its row
  // is left as it was above, and this company's deliveries do not go under
  // its id either, where that company's fallback read listed them.
  if (Array.isArray(mirrored) && !mirrored.length
      && ((await sql`SELECT 1 FROM purchase_orders WHERE id = ${po.id} AND company_code <> ${companyCode} LIMIT 1`) || []).length) {
    console.warn(`[po-sync] left order ${po.id} out of ${companyCode}'s mirror: another company's order holds that id`);
    return;
  }

  // Deliveries are rewritten wholesale for this one order. Unlike the
  // division-wide sync there is no bulk-wipe hazard here: the caller always
  // sends the order's complete line list, because that is what it just saved
  // to the blob.
  await sql`DELETE FROM po_deliveries WHERE po_id = ${po.id} AND company_code = ${companyCode}`;
  for (const line of (Array.isArray(po.lines) ? po.lines : [])) {
    if (!line) continue;
    const qty = safeFloat(line.qty)       ?? 0;
    const uc  = safeFloat(line.unit_cost) ?? 0;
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
        ${lineTax(line)},
        ${line.employee    || null},
        ${line.po_row_id   || null},
        ${lineJob(po, line).split || null}
      )
    `;
  }
  // A delete landing between the save's list write and this mirror write has
  // removed the order, its mirror row and its tombstone already: the row just
  // written goes again, or the GET fallback (read when the list is empty)
  // would list the deleted order to every tab.
  await sweepTombstonedMirror(sql, companyCode, division, po.id);
}

/**
 * Remove this division's mirror row of an order (and its delivery rows) when
 * the order's tombstone stands in that division, in one statement. A restore
 * or a deliberate move back lifts the tombstone in the statement that stores
 * the order, so a live order's row is never taken.
 */
async function sweepTombstonedMirror(sql, companyCode, division, poId) {
  try {
    await sql`
      WITH gone AS (
        DELETE FROM purchase_orders p
        WHERE p.company_code = ${companyCode} AND p.id = ${String(poId)} AND p.division = ${division}
          AND EXISTS (SELECT 1 FROM record_tombstones t
                      WHERE t.company_code = ${companyCode} AND t.kind = 'po' AND t.scope = ${division}
                        AND t.record_id = ${String(poId)})
        RETURNING p.id
      )
      DELETE FROM po_deliveries d USING gone WHERE d.po_id = gone.id AND d.company_code = ${companyCode}
    `;
  } catch (err) {
    if (!_tombTableMissing(err)) console.error('[po-sync] could not sweep a deleted order\'s mirror row:', err.message);
  }
}

async function unmirrorPO(sql, companyCode, poId) {
  await sql`DELETE FROM po_deliveries  WHERE po_id = ${poId} AND company_code = ${companyCode}`;
  await sql`DELETE FROM purchase_orders WHERE id   = ${poId} AND company_code = ${companyCode}`;
}

// ── Job cost rows ───────────────────────────────────────────────────────────
// Reconciles the daily_tracking rows a purchase order's deliveries create on
// its project. The division pages do this client-side one edit at a time
// (_ensurePOLineRow / _syncPOLineToRow / _syncPOHeaderToLines); purchasing does
// not hold that division's project in memory, so the server reconciles the
// whole order instead. Same end state, and idempotent: re-saving an unchanged
// order rewrites the same values.

/**
 * Delete the cost rows `rowIds` (never a payroll row) where the order's rows
 * can be. With `tomb` ({ by, via, parentId }) each row actually deleted gets
 * its daily_row tombstone in the same statement, so a job page's queued write
 * of it cannot put it back (api/daily-rows.js). Without — a rollback of rows
 * the same call just created, which a re-run may write again under the same
 * ids — none.
 */
async function deletePORows(sql, companyCode, rowIds, divisions, tomb) {
  const ids = (rowIds || []).map(String).filter(id => id && !isInjectedRowId(id));
  if (!ids.length) return 0;
  // Only where the order's rows can be: its division (and, for a move, the one
  // it left). A link is an id, and an id named on an order — planted there, or
  // gone stale — must not reach another division's rows, or a timesheet's.
  const divs = (Array.isArray(divisions) ? divisions : [divisions]).filter(Boolean).map(String);
  if (!divs.length) return 0;
  if (tomb) {
    try {
      const gone = await sql`
        WITH d AS (
          DELETE FROM daily_tracking
          WHERE company_code = ${companyCode} AND row_id = ANY(${ids})
            AND division = ANY(${divs}) AND timesheet_entry_id IS NULL
          RETURNING row_id, division, po_num, to_jsonb(daily_tracking.*) AS snap
        ), t AS (
          INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, parent_id, reason,
                                         po_number, snapshot, deleted_by, via)
          SELECT ${companyCode}::text, 'daily_row', d.division, d.row_id, d.division, ${tomb.parentId || null}::text,
                 'deleted', d.po_num, d.snap, ${tomb.by || null}::text, ${tomb.via || null}::text
          FROM d
          ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
            deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
            po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id,
            deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
          RETURNING record_tombstones.record_id
        )
        SELECT row_id FROM d
      `;
      return gone.length;
    } catch (err) {
      if (!_tombTableMissing(err)) throw err;
    }
  }
  const gone = await sql`
    DELETE FROM daily_tracking
    WHERE company_code = ${companyCode} AND row_id = ANY(${ids})
      AND division = ANY(${divs}) AND timesheet_entry_id IS NULL
    RETURNING row_id
  `;
  return gone.length;
}

/**
 * Remove rows a save found another save's copy of the order naming, that
 * proved to be this order's: this division, on one of `jobs`, carrying one of
 * the order's numbers, a material row with no timesheet behind it — the
 * predicate the full-list PUT holds its superseded rows to. Anything else is
 * not this order's to delete, whatever a stored link called it. Each row
 * removed is tombstoned (`tomb`, as deletePORows).
 */
async function deleteOrderRows(sql, { companyCode, division, rowIds, jobs, poNums, tomb }) {
  const ids = [...new Set((rowIds || []).map(String).filter(id => id && !isInjectedRowId(id)))];
  const js = [...new Set((jobs || []).filter(Boolean).map(String))];
  const nums = [...new Set((poNums || []).map(n => _txt(n)))];
  if (!ids.length || !js.length || !nums.length) return 0;
  if (tomb) {
    try {
      const gone = await sql`
        WITH d AS (
          DELETE FROM daily_tracking
          WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ANY(${ids})
            AND project_id = ANY(${js}) AND COALESCE(po_num, '') = ANY(${nums})
            AND field_type = 'Material' AND timesheet_entry_id IS NULL
          RETURNING row_id, division, po_num, to_jsonb(daily_tracking.*) AS snap
        ), t AS (
          INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, parent_id, reason,
                                         po_number, snapshot, deleted_by, via)
          SELECT ${companyCode}::text, 'daily_row', d.division, d.row_id, d.division, ${tomb.parentId || null}::text,
                 'deleted', d.po_num, d.snap, ${tomb.by || null}::text, ${tomb.via || null}::text
          FROM d
          ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
            deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
            po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id,
            deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
          RETURNING record_tombstones.record_id
        )
        SELECT row_id FROM d
      `;
      return gone.length;
    } catch (err) {
      if (!_tombTableMissing(err)) throw err;
    }
  }
  const gone = await sql`
    DELETE FROM daily_tracking
    WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ANY(${ids})
      AND project_id = ANY(${js}) AND COALESCE(po_num, '') = ANY(${nums})
      AND field_type = 'Material' AND timesheet_entry_id IS NULL
    RETURNING row_id
  `;
  return gone.length;
}

/**
 * Let go of the cost rows a change made from a card (Mathis) raised for an
 * order that never got stored — an attempt that died between writing its rows
 * and writing the order, then cancelled or left an hour (the action sweep).
 * Only rows of `rowIds` (the ids derivedRowId gives for that action) in this
 * division, material rows with no timesheet, that NO order in the division's
 * list names — checked in the DELETE itself — and each is tombstoned.
 * req.mathis.release on the PO handler, and the sweep, call this.
 */
async function releaseActionRows(sql, { companyCode, division, orderId, rowIds, username, via }) {
  const ids = [...new Set((rowIds || []).map(String).filter(id => id && !isInjectedRowId(id)))];
  if (!ids.length || !PO_JOB_DIVISIONS.includes(division)) return { ok: true, released: 0 };
  const key = blobKeyFor(companyCode, division);
  const run = withTomb => (withTomb
    ? sql`
        WITH d AS (
          DELETE FROM daily_tracking dt
          WHERE dt.company_code = ${companyCode} AND dt.division = ${division} AND dt.row_id = ANY(${ids})
            AND dt.field_type = 'Material' AND dt.timesheet_entry_id IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM app_data a,
                   jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) o,
                   jsonb_array_elements(CASE WHEN jsonb_typeof(o->'lines') = 'array' THEN o->'lines' ELSE '[]'::jsonb END) l
              WHERE a.key = ${key} AND l->>'po_row_id' = dt.row_id)
          RETURNING dt.row_id, dt.division, dt.po_num, to_jsonb(dt.*) AS snap
        ), t AS (
          INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, parent_id, reason,
                                         po_number, snapshot, deleted_by, via)
          SELECT ${companyCode}::text, 'daily_row', d.division, d.row_id, d.division, ${orderId || null}::text,
                 'deleted', d.po_num, d.snap, ${username || null}::text, ${via || 'mathis-release'}::text
          FROM d
          ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
            deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
            po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id,
            deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
          RETURNING record_tombstones.record_id
        )
        SELECT row_id FROM d
      `
    : sql`
        DELETE FROM daily_tracking dt
        WHERE dt.company_code = ${companyCode} AND dt.division = ${division} AND dt.row_id = ANY(${ids})
          AND dt.field_type = 'Material' AND dt.timesheet_entry_id IS NULL
          AND NOT EXISTS (
            SELECT 1
            FROM app_data a,
                 jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) o,
                 jsonb_array_elements(CASE WHEN jsonb_typeof(o->'lines') = 'array' THEN o->'lines' ELSE '[]'::jsonb END) l
            WHERE a.key = ${key} AND l->>'po_row_id' = dt.row_id)
        RETURNING dt.row_id
      `);
  let gone;
  try { gone = await run(true); }
  catch (err) {
    if (!_tombTableMissing(err)) throw err;
    gone = await run(false);
  }
  return { ok: true, released: gone.length, rowIds: gone.map(r => String(r.row_id)) };
}

/**
 * Put back what an interrupted card's attempt wrote onto cost rows the stored
 * order already owns — the rows releaseActionRows leaves alone, because the
 * order names them. Before its list write died, the attempt may have re-coded
 * such a row (a delivery moved to another of its job's sub codes, a split's or
 * the order's own codes changed), cut its figures (a delivery divided, a
 * figure changed) or written the order's new fields onto it. The stored order
 * still says what it said, and no later save writes those back (each compares
 * the stored copy with itself), so the job stayed charged the attempt's way.
 *
 * Each row is written back to what the order as stored NOW says, aspect by
 * aspect — codes, figures, the order's fields — and only where the row still
 * shows exactly what the attempt wrote: a supervisor's re-code or re-figure on
 * the job's cost tab since stands. Only rows the stored order names, on the
 * job it books them to; a delivery the attempt moved to another job got a new
 * row there (releaseActionRows takes it) and its old row was never touched.
 *
 * `sent` is the order the card's attempt sent, `figureLineIds` the deliveries
 * whose figures it changed. The cancel (req.mathis.release) and the action
 * sweep call this beside releaseActionRows.
 */
async function restoreActionRows(sql, { companyCode, division, orderId, sent, figureLineIds }) {
  const none = { restored: 0, rowIds: [] };
  if (!PO_JOB_DIVISIONS.includes(division) || !sent || typeof sent !== 'object' || !orderId) return none;
  const { list } = await readPOBlob(sql, blobKeyFor(companyCode, division));
  const stored = list.find(p => p && String(p.id) === String(orderId)) || null;
  if (!stored || !Array.isArray(stored.lines)) return none;
  const sentById = new Map((Array.isArray(sent.lines) ? sent.lines : []).filter(l => l && l.id != null).map(l => [String(l.id), l]));
  const figs = new Set((figureLineIds || []).map(String));
  const cands = [];
  for (const l of stored.lines) {
    if (!l || l.id == null || isDailyLine(l) || !l.po_row_id || isInjectedRowId(l.po_row_id) || !lineHasCost(l)) continue;
    // A delivery the card did not send was merged into the attempt as stored.
    const a = sentById.get(String(l.id)) || l;
    const now = lineJob(stored, l), att = lineJob(sent, a);
    if (!now.project_id || now.project_id !== att.project_id) continue;
    cands.push({ l, a, now, att });
  }
  if (!cands.length) return none;
  const rows = await sql`
    SELECT row_id, project_id, cost_code, sub_code, units_purchased, unit_cost, material_cost, material, supplier, po_num
    FROM daily_tracking
    WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ANY(${cands.map(c => String(c.l.po_row_id))})
      AND field_type = 'Material' AND timesheet_entry_id IS NULL
  `;
  const byId = new Map(rows.map(r => [String(r.row_id), r]));
  const near = (x, y) => Math.abs(floatOrZero(x) - floatOrZero(y)) < 0.00006;
  const figuresOf = l => ({ qty: floatOrZero(l.qty), uc: lineUnitCostWithTax(l), cost: lineAmt(l) + lineTax(l) });
  const restored = new Set();
  for (const { l, a, now, att } of cands) {
    const rowId = String(l.po_row_id);
    const r = byId.get(rowId);
    if (!r || _txt(r.project_id) !== now.project_id) continue;
    // Its codes: where the attempt's differ from the order's, and the row
    // still carries the attempt's.
    if ((_codeKey(att.cost_code) !== _codeKey(now.cost_code) || _codeKey(att.sub_code) !== _codeKey(now.sub_code))
        && _codeKey(r.cost_code) === _codeKey(att.cost_code) && _codeKey(r.sub_code) === _codeKey(att.sub_code)) {
      const out = await sql`
        UPDATE daily_tracking SET cost_code = ${now.cost_code || null}, sub_code = ${now.sub_code || null}, updated_at = NOW()
        WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ${rowId}
          AND project_id = ${now.project_id} AND timesheet_entry_id IS NULL
          AND LOWER(TRIM(COALESCE(cost_code, ''))) = ${_codeKey(att.cost_code)}
          AND LOWER(TRIM(COALESCE(sub_code, ''))) = ${_codeKey(att.sub_code)}
        RETURNING row_id
      `;
      if (out.length) restored.add(rowId);
    }
    // Its figures — quantity, unit cost, cost, and the date and receiver the
    // same write sets: a delivery whose figures the card changed, where the
    // row still carries the attempt's.
    const fa = figuresOf(a), fn = figuresOf(l);
    const dateA = safeDate(a.date) || safeDate(sent.date_created);
    const dateN = safeDate(l.date) || safeDate(stored.date_created);
    const sameFigures = near(fa.qty, fn.qty) && near(fa.uc, fn.uc) && near(fa.cost, fn.cost)
      && (dateA || '') === (dateN || '') && _txt(a.employee) === _txt(l.employee);
    if (figs.has(String(l.id)) && !sameFigures
        && near(r.units_purchased, fa.qty) && near(r.unit_cost, fa.uc) && near(r.material_cost, fa.cost)) {
      const out = await sql`
        UPDATE daily_tracking
           SET units_purchased = ${fn.qty}, unit_cost = ${fn.uc}, material_cost = ${fn.cost},
               date = COALESCE(${dateN}::date, date), employee = ${l.employee || null}, updated_at = NOW()
        WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ${rowId}
          AND project_id = ${now.project_id} AND timesheet_entry_id IS NULL
          AND ABS(units_purchased - ${fa.qty}) < 0.00006 AND ABS(unit_cost - ${fa.uc}) < 0.00006
          AND ABS(material_cost - ${fa.cost}) < 0.00006
          AND date = COALESCE(${dateA}::date, date) AND COALESCE(employee, '') = ${_txt(a.employee)}
        RETURNING row_id
      `;
      if (out.length) restored.add(rowId);
    }
    // The order's own fields, as every save writes them onto its rows.
    const fieldsNow = [_txt(stored.title), _txt(stored.supplier), _txt(stored.po_number)];
    const fieldsAtt = [_txt(sent.title), _txt(sent.supplier), _txt(sent.po_number)];
    if (fieldsNow.join('\u0000') !== fieldsAtt.join('\u0000')
        && [_txt(r.material), _txt(r.supplier), _txt(r.po_num)].join('\u0000') === fieldsAtt.join('\u0000')) {
      const out = await sql`
        UPDATE daily_tracking SET material = ${stored.title || null}, supplier = ${stored.supplier || null},
               po_num = ${stored.po_number || null}, updated_at = NOW()
        WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ${rowId}
          AND project_id = ${now.project_id} AND timesheet_entry_id IS NULL
          AND COALESCE(material, '') = ${fieldsAtt[0]} AND COALESCE(supplier, '') = ${fieldsAtt[1]} AND COALESCE(po_num, '') = ${fieldsAtt[2]}
        RETURNING row_id
      `;
      if (out.length) restored.add(rowId);
    }
  }
  return { restored: restored.size, rowIds: [...restored] };
}

/**
 * Bring the cost rows for one purchase order into line with its deliveries.
 *
 * Mutates `po` in place, filling in `po_row_id` on any line that did not have
 * one — the caller must save the order AFTER this runs, or the link is lost
 * and the next save orphans the row it just created.
 *
 * `prevPO` is the order as it was stored before this save, and is what lets a
 * re-tied order clean up after itself: when the project or the division moves,
 * every row the old project carried is removed before the new ones are written.
 *
 * `rowSeed` (req.mathis.rowSeed, a change made from a card) makes each row it
 * raises take the id derivedRowId gives, rather than a random one, so the same
 * change run twice writes the same rows. Never reachable from a request body.
 *
 * Straight after its writes it sweeps any row it wrote whose daily_row
 * tombstone stands (sweepTombstonedRows): a delete that committed between the
 * stored copy this was handed and its write. That delivery's link is let go
 * with it.
 */
async function syncPOCostRows(sql, { companyCode, division, po, prevPO, prevDivision, priorCopies, figureLineIds, rowSeed }) {
  const lines = Array.isArray(po.lines) ? po.lines : [];
  // Only turf, paving, kiewit and mansio keep a job ledger a purchase order can charge.
  // An order filed anywhere else carries no job: the general list by design,
  // quarry because it has no projects to charge, and every other division
  // because normalizeDivision accepts all sixteen and daily_tracking's own
  // CHECK admits six — so the INSERT would 500 with the raw constraint name,
  // after the DELETE above had already removed the rows for the old job. The
  // page clears the job when the division changes, but that is client-side: a
  // stale tab, a replayed request or any non-browser client with the same
  // token still sends one. Its splits go the same way (sanitizeSplits).
  if (!PO_JOB_DIVISIONS.includes(division) && po.project_id) po.project_id = '';
  sanitizeSplits(po, division);

  const prevLines   = (prevPO && Array.isArray(prevPO.lines)) ? prevPO.lines : [];
  const movedDiv    = Boolean(prevDivision) && prevDivision !== division;

  // Each delivery's job — the order's own, or its split's (see "One order,
  // several jobs") — now, and as stored before this save. A delivery whose job
  // changed is MOVED: its row sits on the old job, and writeRow's conflict arm
  // pins project_id, so the row cannot follow. It goes, and the delivery gets a
  // fresh row on its new job. Moving the order's own job moves every delivery
  // on it; a delivery on a split stays where it is. Moving the division moves
  // them all.
  const jobOf = line => lineJob(po, line);
  const prevJobById = new Map();
  if (prevPO) {
    for (const l of prevLines) if (l && l.id != null) prevJobById.set(String(l.id), lineJob(prevPO, l));
  }
  const movedIds = new Set();
  for (const line of lines) {
    if (!line || line.id == null) continue;
    const was = prevJobById.get(String(line.id));
    if (was && was.project_id !== jobOf(line).project_id) movedIds.add(String(line.id));
  }
  const isMoved = line => movedDiv || Boolean(line && line.id != null && movedIds.has(String(line.id)));

  // The link from a delivery to its cost row is minted here and travels back in
  // the response, so a client that never saw that response sends the line with
  // no link at all — a dropped connection, a second tab that loaded before the
  // first filled in a quantity, a save that raced another. Minting a fresh row
  // for a delivery the STORED order already has one for would charge the job
  // twice and orphan the first row past the reach of even deleting the order,
  // since nothing would name it any more. So the stored list is what the link
  // is read from; the client's copy only adds to it.
  //
  // Not consulted for a delivery that MOVED: its row is being deleted, so
  // reusing its id would resurrect the id the move just retired and undo the
  // reset a few lines below (the loop skips moved deliveries).
  const storedRowIdFor = new Map();
  if (!movedDiv) {
    for (const l of prevLines) {
      if (l && l.id && l.po_row_id) storedRowIdFor.set(l.id, l.po_row_id);
    }
  }

  // The cost rows this order actually owns — taken from what is STORED, never
  // from the request.
  //
  // po_row_id arrives in the body, and daily_tracking.row_id is unique across
  // the whole company, so a request naming a row id it did not create could
  // otherwise reach any job-cost row in the tenant: emptying a line's quantity
  // deleted whatever id the line pointed at, and a line carrying a live id
  // rewrote that row's job, division and cost. Neither needed a role in the
  // division that owned it. An id the stored order does not name is simply not
  // this order's to touch, so it is ignored and the delivery gets a row of its
  // own instead.
  // Every stored copy counts, not just the previous one. A move that half
  // landed leaves the order in both lists — the new one already naming the rows
  // this call's first attempt wrote, the old one still naming the ones it
  // replaced — and the retry has to recognise both as its own. Treating only
  // the old copy as authoritative made the retry mint a third set and orphan
  // the second.
  const ownedRowIds = new Set();
  for (const copy of (Array.isArray(priorCopies) && priorCopies.length ? priorCopies : [prevPO])) {
    for (const l of ((copy && Array.isArray(copy.lines)) ? copy.lines : [])) {
      if (l && l.po_row_id) ownedRowIds.add(String(l.po_row_id));
    }
  }
  const ownsRow = id => Boolean(id) && ownedRowIds.has(String(id));

  // Whether the codes of a delivery's JOB changed in this save — the order's own
  // codes for a delivery on the order's job, its split's for one on a split. A
  // PO-generated material row is fully editable on the job's own cost tab, and
  // re-coding one is a real workflow — so purchasing flipping a status or fixing
  // a typo must not drag it back. Only a change to the job's codes carries
  // through, which is exactly the `syncCodes` distinction _syncPOHeaderToLines
  // draws in tracker.html. A brand-new row takes its job's codes regardless:
  // there is no supervisor decision on it yet to preserve.
  const codesChangedFor = (line, job) => {
    if (!prevPO || isMoved(line)) return true;
    // The delivery's job as it stood: its own, or — a delivery new to the order
    // — the same split (or the order's own job) as stored.
    const was = prevJobById.get(String(line.id)) || lineJob(prevPO, line);
    return was.project_id !== job.project_id
      || (was.cost_code || '') !== (job.cost_code || '')
      || (was.sub_code  || '') !== (job.sub_code  || '');
  };

  // Rows that must go: those of deliveries that moved (all of them when the
  // division moved), and of lines that were deleted or emptied out.
  const liveLineIds = new Set(lines.filter(lineHasCost).map(l => l.id));
  const stale = prevLines
    .filter(l => l && l.po_row_id)
    .filter(l => movedDiv || !liveLineIds.has(l.id) || movedIds.has(String(l.id)))
    .map(l => l.po_row_id);

  // When a delivery moved, the row its INCOMING line points at goes too.
  // Normally that is the same id prevLines carries — but not after a move that
  // only half landed: the caller retries with lines already pointing at rows on
  // the NEW job, while the stored copy still names the old ones. Without this
  // the retry re-creates every row and leaves the first attempt's behind, and
  // the job is charged for the delivery twice.
  for (const line of lines) if (line && isMoved(line) && ownsRow(line.po_row_id)) stale.push(line.po_row_id);

  // A line the caller sent with a po_row_id but no cost left on it — the user
  // cleared the quantity. Its row goes too, and the stale link with it. Only
  // when the row is one this order owns: otherwise the link is dropped and
  // somebody else's row is left alone.
  for (const line of lines) {
    if (line && line.po_row_id && !lineHasCost(line)) {
      if (ownsRow(line.po_row_id)) stale.push(line.po_row_id);
      line.po_row_id = null;
    }
  }
  for (const line of lines) if (line && isMoved(line)) line.po_row_id = null;

  // The stale rows are named here but deleted by the CALLER, once the order is
  // actually stored. Deleting them now loses them outright when the write then
  // fails — the save is reported as a conflict while the job has quietly lost
  // a cost row. Nothing can collide in the gap: a cleared line has its link
  // nulled just above and is skipped by lineHasCost, and a moved delivery is
  // nulled and takes a fresh id.
  const staleIds = stale;

  // An order with no job has no cost rows at all — that is the general-purchase
  // case, and it is a first-class state rather than an incomplete order. Nor
  // does a delivery on a split with no job picked yet, which books to the
  // order's own job (lineJob) — none, here.
  //
  // Nor can it gain a link to one here. A po_row_id the stored order does not
  // already name came from the request, and returning before writeRow would
  // store it — after which it counts as owned, and emptying the line deletes
  // that row by id wherever it lives. The job path below never keeps such a
  // link; this is the same rule for an order with no job, which every quarry
  // order is.
  const dropForeignLink = line => {
    if (line && line.po_row_id && !ownsRow(line.po_row_id)) line.po_row_id = null;
  };
  if (!poProjectIds(po).length) {
    for (const line of lines) dropForeignLink(line);
    return { staleIds, written: 0, writtenIds: [], createdIds: [], figuresWritten: new Set() };
  }

  /**
   * Write one delivery's cost row under `rowId`, and say whether it landed.
   *
   * One statement for both the create and the update. The INSERT arm matches
   * defaultDailyRow()'s material shape; the UPDATE arm sets only the columns a
   * purchase order owns, so a supervisor's re-categorisation on the job's own
   * cost tab survives — cost and sub code included, unless the codes of the
   * delivery's job are what changed.
   *
   * The row goes on the delivery's JOB (`job`, from lineJob): the order's own,
   * or its split's, under that job's codes.
   *
   * The conflict arm is scoped to this company, the mirror of the DELETE above.
   * daily_tracking.row_id is globally unique, and po_row_id arrives in the
   * request body, so without it a crafted or stale id could rewrite a row
   * belonging to another order, another division or another tenant. RETURNING
   * is what makes that safe to act on: a row the WHERE excludes comes back
   * empty instead of silently doing nothing.
   */
  async function writeRow(rowId, line, withFigures, job, codesChanged) {
    const projectId = job.project_id;
    const cost = lineAmt(line) + lineTax(line);
    const date = safeDate(line.date) || safeDate(po.date_created) || new Date().toISOString().slice(0, 10);
    const out = await sql`
      INSERT INTO daily_tracking (
        row_id, project_id, company_code, division,
        date, field_type, employee, cost_code, sub_code,
        material, supplier, po_num,
        units_purchased, unit_cost, material_cost
      ) VALUES (
        ${rowId}, ${projectId}, ${companyCode}, ${division},
        ${date}, 'Material', ${line.employee || null},
        ${job.cost_code || null}, ${job.sub_code || null},
        ${po.title || null}, ${po.supplier || null}, ${po.po_number || null},
        ${floatOrZero(line.qty)}, ${lineUnitCostWithTax(line)}, ${cost}
      )
      ON CONFLICT (row_id) DO UPDATE SET
        project_id      = EXCLUDED.project_id,
        division        = EXCLUDED.division,
        cost_code       = CASE WHEN ${codesChanged} THEN EXCLUDED.cost_code ELSE daily_tracking.cost_code END,
        sub_code        = CASE WHEN ${codesChanged} THEN EXCLUDED.sub_code  ELSE daily_tracking.sub_code  END,
        material        = EXCLUDED.material,
        supplier        = EXCLUDED.supplier,
        po_num          = EXCLUDED.po_num,
        date            = CASE WHEN ${withFigures} THEN EXCLUDED.date            ELSE daily_tracking.date            END,
        employee        = CASE WHEN ${withFigures} THEN EXCLUDED.employee        ELSE daily_tracking.employee        END,
        units_purchased = CASE WHEN ${withFigures} THEN EXCLUDED.units_purchased ELSE daily_tracking.units_purchased END,
        unit_cost       = CASE WHEN ${withFigures} THEN EXCLUDED.unit_cost       ELSE daily_tracking.unit_cost       END,
        material_cost   = CASE WHEN ${withFigures} THEN EXCLUDED.material_cost   ELSE daily_tracking.material_cost   END,
        updated_at      = NOW()
      WHERE daily_tracking.company_code = ${companyCode}
        AND daily_tracking.division   = ${division}
        AND daily_tracking.project_id = ${projectId}
        AND daily_tracking.timesheet_entry_id IS NULL
      RETURNING row_id
    `;
    return out.length > 0;
  }

  let written = 0;
  const writtenIds = [];
  // Ids MINTED by this call. A reused id names a row the stored order already
  // owns and that was only UPDATED here, so rolling it back would delete a live
  // cost row the order still points at — which is what a routine second save
  // was doing to the job every time.
  const createdIds = [];
  // Deliveries whose row this call wrote the figures of — edited, new, or the
  // whole order on a move. The order has to be stored with exactly those.
  const figuresWritten = new Set();
  for (const line of lines) {
    if (!line || !lineHasCost(line)) continue;

    // The job this delivery's row goes on. None — a delivery on the order's
    // own job when that is blank — means no row, as for an order with no job.
    const job = jobOf(line);
    if (!job.project_id) { dropForeignLink(line); continue; }

    // The stored order is the authority on which row a delivery already owns —
    // an id the request supplied is honoured only when the stored order names
    // it too, so a crafted one falls through to a fresh row of its own. A
    // delivery that moved job has had its link cleared above, and takes no
    // stored one either: that row is on the old job and is on its way out.
    const linked = (ownsRow(line.po_row_id) && line.po_row_id)
      || (!isMoved(line) && storedRowIdFor.get(line.id))
      || null;
    // Nothing here may touch a payroll-injected row, however a link came to
    // point at one. Only payroll creates and removes those.
    if (linked && isInjectedRowId(linked)) continue;

    // The figures a row already carries are rewritten only by a save that
    // changed them. A purchasing save that touched something else — the status,
    // the title, another delivery — used to rewrite every row's quantity and
    // cost from its own copy, putting back whatever a supervisor had re-figured
    // on the job since that copy was read. `figureLineIds` is null for a page
    // that does not say which deliveries it changed: as before, all of them.
    const withFigures = !figureLineIds || isMoved(line) || figureLineIds.has(String(line.id));
    const codesChanged = codesChangedFor(line, job);
    const minted = linked ? null : (rowSeed ? derivedRowId(rowSeed, po.id, line.id) : crypto.randomUUID());
    let rowId = linked || minted;
    let ok = await writeRow(rowId, line, withFigures, job, codesChanged);
    // A derived id that names a row this write may not touch — the conflict
    // arm is scoped as for any id — falls back to a random one the same way.
    if (!ok && (linked || rowSeed)) {
      // The id named a row this caller has no claim to — another tenant's, or
      // one payroll owns. Give the delivery a row of its own rather than
      // dropping it: a fresh uuid cannot collide, so this write always lands,
      // and the job gets charged exactly once either way.
      rowId = crypto.randomUUID();
      ok = await writeRow(rowId, line, true, job, true);
    }
    if (!ok) continue;

    line.po_row_id = rowId;
    writtenIds.push(rowId);
    if (rowId !== linked) createdIds.push(rowId);
    if (withFigures || rowId !== linked) figuresWritten.add(String(line.id));
    written++;
  }

  // A row deleted — and tombstoned — between the read this was handed and the
  // write above came back with it. It goes again, and the delivery lets go of
  // it: the order is about to be stored, and must not name a row that is gone.
  if (writtenIds.length) {
    const swept = await sweepTombstonedRows(sql, companyCode, writtenIds);
    if (swept.size) {
      for (const line of lines) {
        if (line && line.po_row_id && swept.has(String(line.po_row_id))) {
          line.po_row_id = null;
          figuresWritten.delete(String(line.id));
        }
      }
      const keep = id => !swept.has(String(id));
      const w = writtenIds.filter(keep), c = createdIds.filter(keep);
      written -= writtenIds.length - w.length;
      writtenIds.length = 0; writtenIds.push(...w);
      createdIds.length = 0; createdIds.push(...c);
    }
  }

  return { staleIds, written, writtenIds, createdIds, figuresWritten };
}

/**
 * Deliveries the stored order has that the incoming one does not mention.
 *
 * A save replaces the stored order outright, which is fine for its own fields
 * but wrong for its deliveries: this page regularly holds a copy that is a
 * minute out of date, and the division's own tab is adding deliveries to the
 * same order the whole time. Replacing wholesale dropped the ones it had not
 * heard about — and syncPOCostRows then read their absence as a deletion and
 * removed the job cost rows behind them too. A supervisor's delivery and the
 * money it put on the job both vanished, with nothing on either screen to say
 * so.
 *
 * "Absent" alone cannot tell a delivery the caller DELETED from one it never
 * saw, so the caller says which it deleted. Anything else the stored order
 * carries is kept.
 */
function unseenLines(po, priorCopies, deletedLineIds) {
  const sent    = new Set((Array.isArray(po.lines) ? po.lines : []).map(l => l && l.id).filter(Boolean).map(String));
  const deleted = new Set((Array.isArray(deletedLineIds) ? deletedLineIds : []).map(String));
  const keep = [], seen = new Set();
  for (const copy of (priorCopies || [])) {
    for (const l of ((copy && Array.isArray(copy.lines)) ? copy.lines : [])) {
      if (!l || !l.id) continue;
      const id = String(l.id);
      if (sent.has(id) || deleted.has(id) || seen.has(id)) continue;
      seen.add(id);
      keep.push(l);
    }
  }
  return keep;
}

/**
 * Save one purchase order into `division`'s list.
 *
 * Order of operations matters: the cost rows are reconciled FIRST, because
 * doing so mints the po_row_id links that then have to be part of what gets
 * stored. Writing the blob first would save an order whose lines point at
 * nothing, and the next save would create a second set of rows.
 *
 * `from` names the division the order was stored under before this save, when
 * purchasing re-tied it to a different one. The order is removed from that list
 * in the same call, so it can never exist in two divisions at once — and the
 * statement that removes it there writes a 'moved' tombstone, so a tab still
 * showing it there cannot store it again.
 *
 * Deleted stays deleted (see "Deleted stays deleted: tombstones"): a save of an
 * order deleted from this list, or moved out of it, is answered
 * { ok: true, deleted: true } / { ok: true, moved: true, division } and writes
 * nothing — checked at the top, and again inside the compare-and-set on every
 * attempt — and what it carried goes to the reject log. A delivery deleted
 * from the order is dropped from what is written the same way. Deliveries this
 * save takes off the order are tombstoned in the statement that stores it.
 *
 * The rest is for a change made from a card (req.mathis on the handler, never
 * a request body):
 *   expectOrder         { projection, print }: the order (in the list it is
 *                       leaving, for a move) must still have this
 *                       orderFingerprint — checked at the top, before any row
 *                       is written, and again inside the compare-and-set.
 *                       Refused: { ok: false, aborted: true, reason: 'stale' }.
 *   requireUniqueNumber true: no other order in the list carries the number;
 *                       'retired': nor any deleted one of this division.
 *                       Refused: reason 'number-taken'.
 *   rowSeed             the action's id: rows raised take derivedRowId ids.
 *   restore             { order: true } and/or { lineIds: [...] }: the order
 *                       (or those deliveries) come back from their snapshot,
 *                       their tombstones lifted in the statement that stores
 *                       them, their cost rows raised again as new rows.
 * A refusal after the rows were written undoes them (see the abort below).
 */
async function upsertPO(sql, { companyCode, division, po, from, deletedLineIds, editedLineIds, editedFields, editedLineFields, username,
                               userId, via, expectOrder, requireUniqueNumber, rowSeed, restore }) {
  const prevDivision = from && from !== division ? from : null;
  // What the page says it changed: the order's own fields, and — per key — its
  // deliveries'. Null where it did not say (a page from before), which keeps
  // that part stored whole, as it always was.
  const headerEdits = editedFieldSet(editedFields);
  const lineEdits   = editedLineFieldMap(editedLineFields);

  // Every list this order might already be stored in. The target's copy matters
  // as much as the source's after a move that half landed, when the order is in
  // both — see the ownership note in syncPOCostRows.
  const targetList = (await readPOBlob(sql, blobKeyFor(companyCode, division))).list;
  const targetCopy = targetList.find(p => p && p.id === po.id) || null;

  let prevPO = targetCopy;
  const priorCopies = [];
  if (targetCopy) priorCopies.push(targetCopy);
  let sourceCopy = null;
  if (prevDivision) {
    const old = await readPOBlob(sql, blobKeyFor(companyCode, prevDivision));
    sourceCopy = old.list.find(p => p && p.id === po.id) || null;
    // `prevPO` is what this order looked like BEFORE the save, which after a
    // move is the copy in the list it is leaving.
    prevPO = sourceCopy;
    if (sourceCopy) priorCopies.push(sourceCopy);
  }

  // ── Deleted stays deleted ─────────────────────────────────────────────
  // Who is saving, for the tombstones this save writes and the reject log.
  const tombVia = via || 'po-save';
  const restoreOrder = Boolean(restore && restore.order);
  const restoreLines = new Set(restore && Array.isArray(restore.lineIds) ? restore.lineIds.map(String) : []);
  // A deliberate move back: `from` names a list still holding the order. Its
  // write lifts this division's marker (a move out, or the delete of a
  // half-landed move's leftover) in the same statement.
  const sourceHolds = Boolean(prevDivision && sourceCopy);
  // The order as the page sent it, for the reject log.
  const sent = JSON.parse(JSON.stringify(po));
  const rejects = [];
  // The deliveries it carried that were deleted since (droppedLineOf).
  const droppedLines = [];
  // Did this save carry an edit of that delivery? Per field where the page
  // says (editedLineFields), else whole (editedLineIds).
  const savedLineEdit = id => (lineEdits ? lineEdits.has(String(id))
    : (Array.isArray(editedLineIds) && editedLineIds.map(String).includes(String(id))));
  const reject = (kind, recordId, answer, payload, scope) => rejects.push({
    kind, scope: scope === undefined ? (kind === TOMB_PO ? division : '') : scope, record_id: recordId,
    division, answer, userId, username, via: tombVia, payload,
  });
  // Checked here first, so a save of a deleted order writes no rows at all;
  // and again inside the compare-and-set below, after each attempt's read.
  if (!targetCopy && !restoreOrder) {
    const gate = await orderGate(sql, { companyCode, division, prevDivision, orderId: po.id, sourceHolds, mirror: true });
    if (gate) {
      reject(TOMB_PO, String(po.id), gate.moved ? 'moved' : 'deleted', sent);
      await logRejects(sql, companyCode, rejects);
      return { ok: true, ...gate };
    }
  }
  // A restore skips that gate (it is what lifts the tombstone), but never
  // puts back a copy of an order that lives on in another division: the
  // cleared leftover of a half-landed move. Checked again inside the write.
  if (!targetCopy && restoreOrder) {
    const away = await livesElsewhere(sql, companyCode, division, po.id);
    if (away) return { ok: false, aborted: true, reason: 'elsewhere', division: away.division, poNumber: away.poNumber };
  }
  // ...and the deliveries deleted from it since this copy was read.
  {
    const gone = await goneLineIds(sql, companyCode, po.id, po.lines, priorCopies, restoreLines);
    if (gone.size && Array.isArray(po.lines)) {
      po.lines.filter(l => l && gone.has(String(l.id))).forEach(l => {
        reject(TOMB_LINE, lineTombId(po.id, l.id), 'deleted', { order: { id: po.id, po_number: po.po_number }, line: l }, '');
        droppedLines.push(droppedLineOf(po, l, gone.tombs && gone.tombs.get(String(l.id)), savedLineEdit(l.id)));
      });
      po.lines = po.lines.filter(l => !(l && gone.has(String(l.id))));
    }
  }
  // A restored delivery's row was deleted with it: it is raised again as a
  // new row, never pointed back at the old id.
  if ((restoreOrder || restoreLines.size) && Array.isArray(po.lines)) {
    po.lines.forEach(l => {
      if (l && !isDailyLine(l) && (restoreOrder || restoreLines.has(String(l.id)))) l.po_row_id = null;
    });
  }
  // A change made from a card: the order must be as the card showed it, and
  // its number free — before any row is written.
  const numberTaken = list => {
    const n = normPONum(po.po_number);
    return Boolean(n) && list.some(p => p && p.id !== po.id && normPONum(p.po_number) === n);
  };
  const retiredTaken = async () => {
    if (requireUniqueNumber !== 'retired' || !normPONum(po.po_number)) return false;
    try {
      const r = await sql`
        SELECT 1 AS hit FROM record_tombstones
        WHERE company_code = ${companyCode} AND kind = 'po' AND division = ${division}
          AND LOWER(TRIM(COALESCE(po_number, ''))) = ${normPONum(po.po_number)} AND record_id <> ${String(po.id)}
        LIMIT 1
      `;
      return r.length > 0;
    } catch (err) {
      if (_tombTableMissing(err)) return false;
      throw err;
    }
  };
  if (expectOrder && orderFingerprint(prevDivision ? (sourceCopy || targetCopy) : targetCopy, expectOrder.projection) !== expectOrder.print) {
    return { ok: false, aborted: true, reason: 'stale' };
  }
  if (requireUniqueNumber && (numberTaken(targetList) || await retiredTaken())) {
    return { ok: false, aborted: true, reason: 'number-taken' };
  }

  // Who raised it and when, from whichever copy is already stored — a move
  // carries the stamp with it. Only an order stored nowhere is new.
  settleCreationStamp(po, priorCopies.find(c => c.created_at) || priorCopies[0] || null, { username });

  // The order's own fields: the ones the page changed, and the stored value of
  // the rest — see settleHeaderFields. Before anything below reads them: the
  // job and codes decide which rows are reconciled and whether their codes
  // follow, and a stale copy's old code would otherwise be pushed back onto
  // the job's rows as a re-code.
  //
  // Settled against the copy in THIS list where there is one. After a move
  // that half landed it is the newer of the two — the one the move already
  // wrote — and the page, whose edits that save confirmed, no longer names the
  // job or number it changed; settling against the old list's copy would
  // quietly move the order back.
  settleHeaderFields(po, targetCopy || prevPO, headerEdits);
  // ...the order's other jobs, job by job (settleSplits) — the page's own copy
  // of them kept first: a job the page just put a delivery on, that somebody
  // took off the order meanwhile, comes back from it (keepSplitsInUse below).
  const sentSplits = poSplits(po);
  settleSplits(po, targetCopy || prevPO, headerEdits);
  // ...and every delivery's, key by key, for the same reason: the rows below
  // are written from these figures. See settleLineFigures.
  if (lineEdits) settleLineFigures(po, targetCopy || prevPO, lineEdits);
  // An order moving to another division leaves its other jobs behind: they
  // were jobs of the division it is leaving, and kept — from the copy there, by
  // the settles above — their deliveries' rows would be raised under the new
  // division on the old one's job ids. The page clears them when it moves an
  // order; a copy from before the order was split never had them to clear.
  // Only those, though: the page goes on sending the move (from=) until one
  // lands, and the jobs the clerk added in the NEW division meanwhile — the
  // page's own adds, or ones an earlier attempt stored there — ride with it.
  if (prevDivision) {
    const fromOld = new Set(poSplits(prevPO).map(s => s.id));
    const inTarget = new Set(poSplits(targetCopy).map(s => s.id));
    const keep = poSplits(po).filter(s => !fromOld.has(s.id)
      && (inTarget.has(s.id) || (headerEdits && headerEdits.has(`split:${s.id}:add`))));
    if (keep.length) po.splits = keep; else delete po.splits;
    const kept = new Set(keep.map(s => s.id));
    (Array.isArray(po.lines) ? po.lines : []).forEach(l => {
      if (l && 'split' in l && !kept.has(_txt(l.split).trim())) delete l.split;
    });
  }

  // syncPOCostRows makes the same call; made here first because the Daily
  // Tracking lines below are derived against the job the order is saved with.
  if (!PO_JOB_DIVISIONS.includes(division) && po.project_id) po.project_id = '';
  sanitizeSplits(po, division);

  // Deliveries somebody else added while this caller was holding a stale copy.
  // Merged back BEFORE the cost rows are reconciled, so their rows are not read
  // as belonging to deleted lines and swept away.
  const recovered = unseenLines(po, priorCopies, deletedLineIds);
  if (recovered.length) po.lines = (Array.isArray(po.lines) ? po.lines : []).concat(recovered);
  // ...and the split each delivery is on, for one this copy dropped while
  // somebody else still had a delivery on it. Only from the copy in THIS
  // division's list: a split names a job of its division, and an order moving
  // in from another division must not bring that division's jobs with it.
  if (PO_JOB_DIVISIONS.includes(division)) {
    keepSplitsInUse(po, [targetCopy, prevDivision || !sentSplits.length ? null : { splits: sentSplits }].filter(Boolean));
  }

  // The order's Daily Tracking lines are whatever its job's rows say — never
  // what this copy happened to carry. A purchasing tab a minute behind still
  // holds a line whose row has since moved to another order or been deleted;
  // sending it back used to re-attach the delivery here and, the stored order
  // no longer naming the row, mint the job a second one. A line purchasing says
  // it edited keeps its figures; those are written to the row once the order is
  // stored (writeDailyRows). A failed read leaves the lines as they came and the
  // save goes ahead: nothing below writes a Daily Tracking row's money from them.
  const edited = new Set((Array.isArray(editedLineIds) ? editedLineIds : []).map(String));
  const priorDailyIds = new Set();
  priorCopies.concat([po]).forEach(c => ((c && Array.isArray(c.lines)) ? c.lines : [])
    .forEach(l => { if (isDailyLine(l) && l.id) priorDailyIds.add(String(l.id)); }));
  let dailyRowsById = new Map();
  try {
    const rows = await fetchLinkRows(sql, companyCode, division, linkScope([po].concat(priorCopies)));
    dailyRowsById = new Map(rows.map(r => [String(r.row_id), r]));
    const aliases = new Map([[po.id, priorCopies.map(c => c && c.po_number).filter(Boolean)]]);
    deriveDailyLines([po], rows, {
      aliases,
      editedLineIds: edited,
      editedLineFields: lineEdits,
      raisedRowIds: raisedRowIdsOf(targetList.filter(p => p && p.id !== po.id)),
    });
  } catch (err) {
    console.error('[po-sync] could not read the job rows behind Daily Tracking lines:', err.message);
    dropShadowedDailyLines(po);
  }

  // The job cost rows are the order's own deliveries' business. A Daily
  // Tracking line's row is the field's: it is never minted, re-pointed or
  // swept here — not when a line goes, not when the order moves job — so the
  // reconciliation sees the order without those lines. The line objects are
  // shared, so the links it mints land on the order itself.
  const raisedOnly = o => (o ? { ...o, lines: (Array.isArray(o.lines) ? o.lines : []).filter(l => !isDailyLine(l)) } : o);
  const raisedView = raisedOnly(po);
  // The deliveries whose figures this save changed — the only rows whose
  // quantity and cost it rewrites (null: a page that did not say, so all).
  const figureLineIds = lineEdits ? rowEditedLineIds(lineEdits) : null;
  const rows = await syncPOCostRows(sql, {
    companyCode, division, po: raisedView, prevPO: raisedOnly(prevPO), prevDivision,
    priorCopies: priorCopies.map(raisedOnly), figureLineIds, rowSeed: rowSeed || null,
  });
  po.project_id = raisedView.project_id;
  if (Array.isArray(raisedView.splits)) po.splits = raisedView.splits; else delete po.splits;

  // The new list is written FIRST, and only then is the old one emptied.
  // The reverse order has a window where the order is in neither list, and a
  // compare-and-set that runs out of attempts in that window loses it outright.
  // This way the worst case is a duplicate, which is visible, harmless to the
  // job's costs (the rows were already moved) and cleaned up by the retry.
  // The merge above ran against the list as it was at the TOP of this call, and
  // several round trips have happened since — syncPOCostRows alone is a handful,
  // and on a lost compare-and-set this mutator runs again over the winner's
  // list. A delivery recorded by somebody else inside that window is not in
  // `priorCopies`, so it was not merged, and replacing the order wholesale drops
  // it: the delivery is gone from the stored order, gone from po_deliveries, and
  // its daily_tracking row survives with nothing naming it — not even deleting
  // the order finds it, because removePO reads the row ids off the stored lines.
  // So merge again here, from the list actually being written over.
  let lateMerged = 0;
  const lateStale = [];
  // Rows the copy being written over names that this one does not
  // (supersededRowIds). Worked out again on each attempt — a lost
  // compare-and-set writes over a different copy.
  let superseded = [];
  // Each raised delivery's link and job as this call wrote its rows — put back
  // at the start of every attempt, before that attempt decides whose stand.
  const ownLinks = new Map((Array.isArray(po.lines) ? po.lines : [])
    .filter(l => l && l.id != null && !isDailyLine(l))
    .map(l => [String(l.id), { po_row_id: l.po_row_id, split: l.split }]));
  // This call's own rows for deliveries whose link it gave up to another
  // writer's: deleted once the order is stored. Worked out on each attempt.
  let ceded = [];
  // Deliveries that kept another writer's row: { rowId, line, theirs } — the
  // row was written from THEIR copy of the order, so this save's own fields
  // are written to it once the order is stored.
  let adopted = [];
  // The jobs and numbers of the copy being written over: a superseded row was
  // raised under them.
  let supersededJobs = [], supersededNums = [];
  // The division move syncPOCostRows tests for, recomputed here because it is
  // local to that function. A move of a JOB is judged per delivery below, the
  // same way: the order's own job moving moves the deliveries on it, a split's
  // moves the deliveries on that split.
  const movedDivision = Boolean(prevDivision) && prevDivision !== division;
  // The order's other jobs as this call settled them, put back at the start of
  // every attempt: an attempt can take on a job somebody added meanwhile (with
  // a delivery of theirs on it — below), and a retry over another winner
  // decides that afresh.
  const ownSplits = 'splits' in po ? JSON.parse(JSON.stringify(po.splits)) : undefined;
  // What the checks inside the compare-and-set decided: the answer for an
  // order gone from this list since the top (deleted, or moved out), or the
  // stored copy a card's check refused against.
  let gateAnswer = null;
  let abortCopy = null;
  // Where a restored order turned out to live on (livesElsewhere), if it did.
  let elsewhereAnswer = null;
  // Deliveries found deleted inside the compare-and-set, and the rows this
  // call wrote for them — those go once the order is stored.
  const lateGoneIds = new Set();
  const lateGoneRows = new Set();
  // Tombstones this save lifts, in the statement that stores it: a restore's,
  // and this division's marker on a deliberate move back.
  const lifts = [];
  if (restoreOrder || sourceHolds) lifts.push({ kind: TOMB_PO, scope: division, record_id: String(po.id) });
  restoreLines.forEach(id => lifts.push({ kind: TOMB_LINE, scope: '', record_id: lineTombId(po.id, id) }));
  const withMarks = (next, put) => withTombstones(next, { companyCode, put: put || [], lift: lifts });
  const saved = await mutatePOBlob(sql, blobKeyFor(companyCode, division), async list => {
    if (ownSplits === undefined) delete po.splits; else po.splits = JSON.parse(JSON.stringify(ownSplits));
    const idx = list.findIndex(p => p && p.id === po.id);
    // Deleted from this list, or moved out of it, since the read at the top —
    // or by a delete landing between this attempt's read and its write, which
    // then loses the compare-and-set: the next attempt reads its tombstone here.
    if (idx === -1 && !restoreOrder) {
      const gate = await orderGate(sql, { companyCode, division, prevDivision, orderId: po.id, sourceHolds, mirror: true });
      if (gate) { gateAnswer = gate; return abort(gate.moved ? 'moved' : 'deleted'); }
    }
    if (idx === -1 && restoreOrder) {
      const away = await livesElsewhere(sql, companyCode, division, po.id);
      if (away) { elsewhereAnswer = away; return abort('elsewhere'); }
    }
    // A change made from a card: the order still as the card showed it (in the
    // list it is leaving, for a move), and its number still free.
    if (expectOrder) {
      let subject = idx === -1 ? null : list[idx];
      if (prevDivision) {
        const src = (await readPOBlob(sql, blobKeyFor(companyCode, prevDivision))).list.find(p => p && p.id === po.id) || null;
        subject = src || subject;
      }
      if (orderFingerprint(subject, expectOrder.projection) !== expectOrder.print) {
        abortCopy = idx === -1 ? null : list[idx];
        return abort('stale');
      }
    }
    if (requireUniqueNumber && (numberTaken(list) || await retiredTaken())) {
      abortCopy = idx === -1 ? null : list[idx];
      return abort('number-taken');
    }
    if (idx === -1) return withMarks([...list, po]);

    // Stored since the read at the top — the same new order's first save, from
    // another request, landing first. The stamp it was stored with stands.
    if (list[idx].created_at) settleCreationStamp(po, list[idx]);

    // What this save did not change, settled again against the list actually
    // being written over. A supervisor re-figuring a delivery's row while this
    // call was reconciling moves the stored line (syncRowsToOrders); the row
    // above was not rewritten for a delivery this save did not touch, so taking
    // the stored figures here keeps order and row together. The order's own
    // fields only where no row carries them — the rest were already written to
    // the rows from the earlier read, and must match them.
    // Not a Daily Tracking line: it was derived from its row a moment ago. Nor
    // a delivery whose row this call just wrote the figures of: the order has
    // to say what the row says, and taking a figure somebody changed since
    // would leave the job charged one amount and the order showing another.
    // Not `split`: it decides which job a delivery's row is on, and the rows
    // were written from the earlier read — taking a split somebody changed
    // since would leave the order naming a row on the job it no longer says.
    if (lineEdits) settleLineFigures(po, list[idx], lineEdits, { raisedOnly: true, skip: rows.figuresWritten,
      keys: LINE_KEYS.filter(k => k !== 'split') });
    if (headerEdits) settleHeaderFields(po, list[idx], headerEdits, ROWLESS_HEADER_KEYS);

    // Idempotent across retries: unseenLines skips any id already in po.lines.
    // A Daily Tracking line the copies read at the top already carried was
    // decided by the derivation above — dropped, if its row no longer names
    // this order — and does not come back through here. Only one a row sync
    // added since is new.
    const late = unseenLines(po, [list[idx]], deletedLineIds)
      .filter(l => !(isDailyLine(l) && priorDailyIds.has(String(l.id))));
    if (late.length) {
      lateMerged += late.length;
      // The split a late delivery is on stays on the order, as at the top
      // (keepSplitsInUse) — before deciding whether it moved, which reads it.
      if (PO_JOB_DIVISIONS.includes(division)) {
        const probe = { splits: po.splits, lines: late };
        if (keepSplitsInUse(probe, [list[idx]])) po.splits = probe.splits;
      }
      // Normally the other writer's po_row_id is kept: that row is live and
      // correct for this delivery, and syncPOCostRows has already run, so
      // nothing here would reconcile a fresh one.
      //
      // Not when this save MOVED the delivery's job (or the order's division).
      // writeRow's ON CONFLICT predicate pins project_id and division, so a row
      // sitting on the old job can never be re-pointed at the new one — the
      // UPDATE matches nothing, RETURNING comes back empty, and the next save
      // mints a SECOND row instead. Both jobs then carry the delivery. So the
      // link is cleared, and the row it named goes out with the rest of the
      // move's stale rows.
      //
      // A Daily Tracking line that arrived in the window was derived from its
      // row a moment ago and is kept as it is — unless the order no longer
      // books to the job its row is on, when the row no longer names it. Its
      // row is never swept.
      const add = [];
      for (const l of late) {
        const was = lineJob(list[idx], l).project_id;
        if (isDailyLine(l)) {
          if (!movedDivision && poHasProject(po, was)) add.push(l);
          continue;
        }
        if (!movedDivision && was === lineJob(po, l).project_id) { add.push(l); continue; }
        if (l && l.po_row_id && !isInjectedRowId(l.po_row_id)) lateStale.push(String(l.po_row_id));
        add.push({ ...l, po_row_id: null });
      }
      po.lines = (Array.isArray(po.lines) ? po.lines : []).concat(add);
      dropShadowedDailyLines(po);
    }

    // A delivery deleted from the order since the read at the top: not stored
    // again, and the row this call wrote for it goes once the order is.
    const goneNow = await goneLineIds(sql, companyCode, po.id, po.lines, [list[idx]], restoreLines);
    if (goneNow.size) {
      po.lines.filter(l => l && goneNow.has(String(l.id))).forEach(l => {
        if (!lateGoneIds.has(String(l.id))) {
          lateGoneIds.add(String(l.id));
          reject(TOMB_LINE, lineTombId(po.id, l.id), 'deleted', { order: { id: po.id, po_number: po.po_number }, line: l }, '');
          droppedLines.push(droppedLineOf(po, l, goneNow.tombs && goneNow.tombs.get(String(l.id)), savedLineEdit(l.id)));
        }
        const own = ownLinks.get(String(l.id));
        if (own && own.po_row_id && rows.writtenIds.map(String).includes(String(own.po_row_id))) lateGoneRows.add(String(own.po_row_id));
      });
      po.lines = po.lines.filter(l => !(l && goneNow.has(String(l.id))));
    }

    // A delivery whose link somebody else changed while this call was writing
    // its rows from the earlier read — its first row raised as its quantity
    // was typed, or a move to another of the order's jobs — keeps THEIR link
    // and job, when this save neither moved it nor wrote its figures, and its
    // job here is the one they put it on. Storing this call's link over theirs
    // left the delivery naming the row they had replaced, or none, and their
    // new row read as a stray. This call's own row for it goes instead.
    ceded = [];
    adopted = [];
    (Array.isArray(po.lines) ? po.lines : []).forEach(l => {
      const own = l && l.id != null && ownLinks.get(String(l.id));
      if (!own) return;
      l.po_row_id = own.po_row_id;
      if (own.split === undefined) delete l.split; else l.split = own.split;
    });
    if (lineEdits && !movedDivision) {
      const topById = new Map(((targetCopy || prevPO) && Array.isArray((targetCopy || prevPO).lines) ? (targetCopy || prevPO).lines : [])
        .filter(l => l && l.id != null).map(l => [String(l.id), l]));
      const nowById = new Map((Array.isArray(list[idx].lines) ? list[idx].lines : [])
        .filter(l => l && l.id != null).map(l => [String(l.id), l]));
      const written = rows.figuresWritten || new Set();
      // Any key the job row carries that this save changed — a quantity it
      // cleared included, which writes no row and so never reads as written.
      const marked = rowEditedLineIds(lineEdits);
      for (const l of (Array.isArray(po.lines) ? po.lines : [])) {
        if (!l || l.id == null || isDailyLine(l) || !ownLinks.has(String(l.id))) continue;
        const id = String(l.id);
        const now = nowById.get(id);
        if (!now || isDailyLine(now) || !now.po_row_id || isInjectedRowId(now.po_row_id)) continue;
        const theirs = String(now.po_row_id);
        const top = topById.get(id);
        if (theirs === String((top && top.po_row_id) || '') || theirs === String(l.po_row_id || '')) continue;
        if (marked.has(id) || written.has(id)) continue;
        const probe = { ...l };
        if (now.split) probe.split = now.split; else delete probe.split;
        // Moved onto a job somebody added to the order in the window (and this
        // save did not take off): the job comes with it.
        const added = now.split && !poSplits(po).some(x => x.id === _txt(now.split).trim())
          && !(headerEdits && headerEdits.has(`split:${_txt(now.split).trim()}:remove`))
          ? poSplits(list[idx]).find(x => x.id === _txt(now.split).trim()) || null : null;
        const withJob = added ? { ...po, splits: poSplits(po).concat([added]) } : po;
        if (lineJob(withJob, probe).project_id !== lineJob(list[idx], now).project_id) continue;
        if (added) po.splits = withJob.splits;
        if (l.po_row_id && !isInjectedRowId(l.po_row_id) && String(l.po_row_id) !== theirs) ceded.push(String(l.po_row_id));
        l.po_row_id = theirs;
        if (now.split) l.split = now.split; else delete l.split;
        adopted.push({ rowId: theirs, line: l, theirs: list[idx] });
      }
    }
    // What is left: a row the copy being written over names that this one
    // does not, on one of the order's jobs — another save's row for a delivery
    // this save moved or re-figured itself. It goes once this is stored.
    superseded = supersededRowIds(list[idx], po, targetCopy || prevPO);
    supersededJobs = poProjectIds(list[idx]).concat(poProjectIds(targetCopy || prevPO));
    supersededNums = [list[idx].po_number];

    // Replaced in place. The purchase-order tables sort by the time in the
    // order's id now, but an order whose id carries no time still falls back
    // to its place in the list, and moving it would churn every open tab's
    // poll comparison for nothing.
    const next = list.slice();
    next[idx] = po;
    // The deliveries this save takes off the order, tombstoned in the same
    // statement: a tab still holding one cannot store it again.
    return withMarks(next, removedLineTombs(list[idx], po, { division, by: username, via: tombVia }));
  });
  if (saved.aborted) {
    if (gateAnswer) {
      // The order went — deleted, or moved out of this list — between the read
      // at the top and the write. Every row this call wrote belongs to an
      // order that is not here: rows it raised, and old ids it put back after
      // the delete had removed them.
      try {
        await deletePORows(sql, companyCode, rows.writtenIds, [division],
          { by: username || null, via: 'po-cascade', parentId: String(po.id) });
      } catch (err) { console.error('[po-sync] could not remove the rows of a save that lost to a delete:', err.message); }
      reject(TOMB_PO, String(po.id), gateAnswer.moved ? 'moved' : 'deleted', sent);
      await logRejects(sql, companyCode, rejects);
      return { ok: true, ...gateAnswer };
    }
    // A card's check refused it after the rows were written: the rows this
    // call created go, and those it only updated are written back as the
    // stored order has them.
    await _undoRowWrites(sql, { companyCode, division, rows, po, stored: abortCopy });
    return { ok: false, aborted: true, reason: saved.reason,
      ...(elsewhereAnswer ? { division: elsewhereAnswer.division, poNumber: elsewhereAnswer.poNumber } : {}) };
  }
  if (!saved.ok) {
    // The cost rows were reconciled before this, because reconciling is what
    // mints the po_row_id links the order has to be stored WITH. With the order
    // unstored, nothing anywhere names the rows this call CREATED — no later
    // save, no project change and not even deleting the order would find them,
    // and the retry would write a second set on top. So those go back.
    //
    // Only those go. A row this call merely updated is one the stored order
    // still names and the job still needs; deleting it turned a failed save
    // into a job quietly losing its material cost, every time. But it is
    // written back as the stored order has it (_undoRowWrites, as for a card's
    // refusal): this call may have re-coded it or cut its figures, and no later
    // save puts that right — each compares the stored copy with itself.
    let storedNow = null;
    try { storedNow = (await readPOBlob(sql, blobKeyFor(companyCode, division))).list.find(p => p && p.id === po.id) || null; }
    catch (err) { console.error('[po-sync] could not re-read the order after a lost save:', err.message); }
    if (storedNow) await _undoRowWrites(sql, { companyCode, division, rows, po, stored: storedNow });
    else if (rows.createdIds && rows.createdIds.length) {
      try { await deletePORows(sql, companyCode, rows.createdIds, [division]); }
      catch (err) { console.error('[po-sync] could not roll back cost rows:', err.message); }
    }
    return { ok: false, reason: 'conflict' };
  }

  // The order is stored, so the rows its old deliveries left behind can go.
  // Each tombstoned, so a job page's queued write cannot put one back.
  const rowTomb = { by: username || null, via: tombVia, parentId: String(po.id) };
  let removed = 0;
  try { removed = await deletePORows(sql, companyCode, (rows.staleIds || []).concat(lateStale, [...lateGoneRows]), [division, prevDivision], rowTomb); }
  catch (err) { console.error('[po-sync] could not clear replaced cost rows:', err.message); }
  // A row adopted from another writer carries the order's fields as THEY had
  // them: this save's title, supplier and number reach it, and its job's
  // codes when this save changed them — as they reached this save's own rows.
  for (const a of adopted) {
    try {
      const job = lineJob(po, a.line);
      const was = lineJob(a.theirs, a.line);
      const codes = job.cost_code !== was.cost_code || job.sub_code !== was.sub_code;
      await sql`
        UPDATE daily_tracking
           SET material = ${po.title || null}, supplier = ${po.supplier || null}, po_num = ${po.po_number || null},
               cost_code = CASE WHEN ${codes} THEN ${job.cost_code || null} ELSE cost_code END,
               sub_code  = CASE WHEN ${codes} THEN ${job.sub_code || null} ELSE sub_code END,
               updated_at = NOW()
         WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ${a.rowId}
           AND project_id = ${job.project_id} AND timesheet_entry_id IS NULL`;
    } catch (err) {
      console.error('[po-sync] could not write the order onto an adopted cost row:', err.message);
    }
  }

  // Another save's rows this one superseded (supersededRowIds), and its own
  // rows for deliveries it gave up to another save's link: ids read off a
  // stored copy, so held to being this order's rows before they go.
  try {
    removed += await deleteOrderRows(sql, { companyCode, division, rowIds: superseded.concat(ceded),
      jobs: poProjectIds(po).concat(supersededJobs), poNums: [po.po_number].concat(supersededNums), tomb: rowTomb });
  } catch (err) { console.error('[po-sync] could not clear superseded cost rows:', err.message); }

  await mirrorOnePO(sql, companyCode, division, po);

  // What purchasing changed on Daily Tracking deliveries reaches their rows.
  try {
    await writeDailyRows(sql, { companyCode, division, po, rowsById: dailyRowsById,
      editedLineIds: lineEdits ? [...rowEditedLineIds(lineEdits)] : [...edited] });
  } catch (err) {
    console.error('[po-sync] could not write Daily Tracking deliveries to their rows:', err.message);
  }

  let staleCopy = false;
  if (prevDivision) {
    // The old list is re-read here, long after the copy this call merged from
    // was taken at the top — syncPOCostRows' round trips, the target write and
    // mirrorOnePO all happened in between, and that division's own tab still
    // shows the order for all of it, because this is what removes it. A
    // delivery recorded in that window is on the copy about to be filtered out
    // and on nothing else: it would go from the blob, and from po_deliveries
    // too, since mirrorOnePO has already re-inserted only the lines the new
    // list carries. Its cost row would then sit on the old job with nothing
    // naming it — no later save finds it, and neither does deleting the order.
    //
    // So look before dropping. Something unaccounted for means the move is not
    // finished: leave the copy where it is and report it, which is the same
    // answer a half-landed move already gives. The caller keeps its note, the
    // next save repeats the move, and by then the delivery is in priorCopies
    // and reconciled like any other.
    let leftBehind = 0;
    const dropped = await mutatePOBlob(sql, blobKeyFor(companyCode, prevDivision), list => {
      const hit = list.find(p => p && p.id === po.id) || null;
      if (!hit) return null;
      // Daily Tracking lines are derived from their rows, not carried: a move
      // leaves them behind on purpose, so they are never "unaccounted".
      const unaccounted = unseenLines(po, [hit], deletedLineIds).filter(l => !isDailyLine(l));
      if (unaccounted.length) { leftBehind = unaccounted.length; return null; }
      // Moved stays moved: the statement that takes it out of this list says
      // where it went, so a tab still showing it here cannot store it again.
      return withTombstones(list.filter(p => !p || p.id !== po.id), {
        companyCode,
        put: [orderTomb(hit, { division: prevDivision, by: username, via: via ? `${via}-move` : 'po-move',
          reason: 'moved', movedTo: division, snapshot: null })],
      });
    });
    // Saved, but the old division still shows a copy. The caller is told so it
    // can leave its "this order was last stored under X" note alone — the next
    // save then repeats the move and clears the copy. Reporting this as a
    // failure would be worse: the order IS saved, and a caller that retried
    // from scratch would raise a second one.
    staleCopy = !dropped.ok || leftBehind > 0;
    if (leftBehind) {
      console.warn(`[po-sync] ${leftBehind} delivery(s) reached ${po.id} in ${prevDivision} during its move; leaving the copy for the next save`);
    }
  }

  await logRejects(sql, companyCode, rejects);

  return {
    ok: true, purchaseOrder: po, staleCopy,
    ...(droppedLines.length ? { dropped: { lines: droppedLines } } : {}),
    // So the caller can show what it had not heard about, instead of silently
    // carrying on with a list it now knows is short.
    mergedLines: recovered.length + lateMerged,
    rows: { removed, written: rows.written, writtenIds: rows.writtenIds },
  };
}

/**
 * Undo the row writes of a save a card's check refused (expectOrder,
 * requireUniqueNumber) after syncPOCostRows had run: the rows it CREATED go,
 * as on a lost compare-and-set; the rows it only UPDATED are written back from
 * `stored`, the copy the refusing attempt read (figures, codes and the order's
 * fields), so the job's rows match the stored order again. A row it updated
 * that the stored order no longer names went with whatever changed the order,
 * and goes again.
 */
async function _undoRowWrites(sql, { companyCode, division, rows, po, stored }) {
  const created = new Set((rows.createdIds || []).map(String));
  const updated = new Set((rows.writtenIds || []).map(String).filter(id => !created.has(id)));
  if (created.size) {
    try { await deletePORows(sql, companyCode, [...created], [division]); }
    catch (err) { console.error('[po-sync] could not roll back cost rows:', err.message); }
  }
  if (!updated.size) return;
  const named = new Set();
  ((stored && Array.isArray(stored.lines)) ? stored.lines : []).forEach(l => {
    if (l && !isDailyLine(l) && l.po_row_id) named.add(String(l.po_row_id));
  });
  const orphaned = [...updated].filter(id => !named.has(id));
  if (orphaned.length) {
    try { await deletePORows(sql, companyCode, orphaned, [division]); }
    catch (err) { console.error('[po-sync] could not remove rows a refused save put back:', err.message); }
  }
  if (!stored) return;
  const pick = o => JSON.parse(JSON.stringify({ ...o, lines: (Array.isArray(o.lines) ? o.lines : [])
    .filter(l => l && !isDailyLine(l) && l.po_row_id && updated.has(String(l.po_row_id)) && named.has(String(l.po_row_id))) }));
  const back = pick(stored);
  if (!back.lines.length) return;
  try {
    await syncPOCostRows(sql, {
      companyCode, division, po: back, prevPO: pick(po), priorCopies: [stored],
      figureLineIds: new Set(back.lines.map(l => String(l.id))),
    });
  } catch (err) {
    console.error('[po-sync] could not write refused rows back:', err.message);
  }
}

/**
 * Remove one purchase order, its deliveries, and the cost rows it created.
 *
 * The statement that takes it out of the list writes its tombstone — keyed by
 * THIS division, with the order as it was removed (the restore's snapshot) —
 * and each cost row deleted gets its own, so neither a tab still holding the
 * order nor a job page's queued row write can put them back.
 *
 * `expectOrder` (req.mathis, a delete confirmed from a card): the order must
 * still have that fingerprint, or nothing is written —
 * { ok: false, aborted: true, reason: 'stale' }.
 */
async function removePO(sql, { companyCode, division, poId, username, via, expectOrder }) {
  // The copy the compare-and-set actually removed, captured inside the mutator.
  // Reading it from a snapshot taken beforehand meant a delivery recorded in
  // between — mutatePOBlob re-reads on every attempt, so the window is at least
  // one round trip and unbounded across retries — was not in the list whose row
  // ids get deleted here. Its daily_tracking row then survived the order that
  // named it, charging the job with nothing anywhere pointing at it: the exact
  // orphan this function exists to prevent.
  let existing = null;
  const tombVia = via || 'po-delete';
  const removed = await mutatePOBlob(sql, blobKeyFor(companyCode, division), list => {
    const hit = list.find(p => p && p.id === poId) || null;
    if (!hit) { existing = null; return null; }
    if (expectOrder && orderFingerprint(hit, expectOrder.projection) !== expectOrder.print) {
      existing = null;
      return abort('stale');
    }
    existing = hit;
    return withTombstones(list.filter(p => !p || p.id !== poId), {
      companyCode, put: [orderTomb(hit, { division, by: username, via: tombVia })],
    });
  });
  if (removed.aborted) return { ok: false, aborted: true, reason: removed.reason };
  if (!removed.ok) return { ok: false, reason: 'conflict' };

  // Nothing was in this division's list, so there is nothing of this
  // division's to clean up. unmirrorPO scopes on id and company alone, so
  // running it anyway deleted the order's mirror row and every one of its
  // delivery rows wherever they actually lived — a stale tab deleting an order
  // another tab had already moved would destroy the recovery copy the GET
  // fallback reads, in a division the caller may hold no role in.
  if (!existing) return { ok: true, found: false, rowsRemoved: 0 };

  // The rows the order's own deliveries made. A Daily Tracking line's row is
  // the field's entry on its job and stays there; its PO # then names an order
  // that is gone, which the division's PO tab lists.
  const rowIds = existing.lines && Array.isArray(existing.lines)
    ? existing.lines.filter(l => l && l.po_row_id && !isDailyLine(l)).map(l => l.po_row_id)
    : [];
  const gone = await deletePORows(sql, companyCode, rowIds, [division],
    { by: username || null, via: tombVia, parentId: String(poId) });

  // ...and the mirror only when it is THIS division's copy being removed. A
  // half-landed move leaves the order in both lists on purpose, so `existing`
  // is truthy for the leftover copy too — and unmirrorPO scopes on id and
  // company alone, so clearing the leftover wiped the mirror of the order that
  // is live in the other division, taking its delivery rows with it.
  const mirror = await sql`
    SELECT division FROM purchase_orders
    WHERE id = ${poId} AND company_code = ${companyCode}
  `;
  if (!mirror.length || String(mirror[0].division) === String(division)) {
    await unmirrorPO(sql, companyCode, poId);
  }

  return { ok: true, found: true, rowsRemoved: gone };
}

// ── Receipt paperwork ───────────────────────────────────────────────────────
// A receipt photographed against a purchase order has to end up filed in the
// SAME division as the order, or the division's own tab shows an order whose
// paperclip is empty. Central purchasing has no document role in turf, paving
// or kiewit, so the document endpoints need a way to admit it — one that opens
// nothing but the order in question.

/** The order with this id in `division`'s list, or null. */
async function findPOInDivision(sql, companyCode, division, poId) {
  if (!poId) return null;
  const { list } = await readPOBlob(sql, blobKeyFor(companyCode, division));
  return list.find(p => p && p.id === String(poId)) || null;
}

/**
 * May this caller act on `division`'s documents solely because they are central
 * purchasing working on one of its orders?
 *
 * Returns { poId, projectId } when so, and null otherwise — including for a
 * caller who already holds a role in the division, who needs no carve-out and
 * should be judged on that role instead.
 *
 * Two things keep this narrow. The request must name a purchase order, and that
 * order must actually be in this division's list — an id the caller invented
 * resolves to nothing and the carve-out does not apply. And the project it
 * answers with is the ORDER's project, not the one the request asked for, so a
 * caller cannot reach another job's folders by naming it alongside a real order.
 */
async function resolvePODocScope(sql, { payload, division, poId, companyCode, canAccessPODivision }) {
  if (!poId) return null;
  if (!canAccessPODivision(payload, division)) return null;
  // Holding a role in this division does NOT disqualify a caller. It used to:
  // a purchasing administrator who had also been given read-only rights in
  // paving came out worse than one with no paving rights at all — the division
  // role answered "view only", and the carve-out that would have let them
  // attach a receipt was skipped for the sole reason that they had a role.
  // What keeps this safe is not the absence of a role, it is the bound: the
  // scope is a single order that really is in this division's list, and the
  // callers resolve it only once the caller's own role has come up short.

  const po = await findPOInDivision(sql, companyCode, division, poId);
  if (!po) return null;

  return { poId: String(poId), projectId: po.project_id ? String(po.project_id) : null, po };
}

module.exports = {
  CAS_ATTEMPTS,
  safeTimestamp,
  settleCreationStamp,
  settleCreationStamps,
  HEADER_KEYS,
  editedFieldSet,
  editedFieldsByOrder,
  settleHeaderFields,
  settleSplits,
  LINE_KEYS,
  LINE_ROW_KEYS,
  editedLineFieldMap,
  editedLineFieldsByOrder,
  rowEditedLineIds,
  settleLineFigures,
  writeTabRows,
  unseenLines,
  findPOInDivision,
  resolvePODocScope,
  blobKeyFor,
  lineAmt,
  lineTax,
  lineUnitCostWithTax,
  lineHasCost,
  poSplits,
  lineJob,
  poProjectIds,
  poHasProject,
  splitForProject,
  jobEntriesOn,
  sameJobCodes,
  setLineSplit,
  sanitizeSplits,
  keepSplitsInUse,
  movedLineIds,
  remintedLineIds,
  supersededRowIds,
  deleteOrderRows,
  splitsJson,
  isInjectedRowId,
  isDailyLine,
  dailyLineId,
  rowMaterial,
  rowIsDelivery,
  lineFiguresFromRow,
  applyRowToLine,
  deriveDailyLines,
  applyRowsToOrders,
  dropShadowedDailyLines,
  linkScope,
  fetchLinkRows,
  syncRowsToOrders,
  reconcileDailyLines,
  writeDailyRows,
  readPOBlob,
  mutatePOBlob,
  syncPOCostRows,
  mirrorOnePO,
  unmirrorPO,
  upsertPO,
  removePO,
  // Deleted stays deleted (see the section of that name).
  TOMB_PO,
  TOMB_LINE,
  TOMB_ROW,
  lineTombId,
  tombKey,
  abort,
  isAbort,
  withTombstones,
  writePOList,
  readTombstones,
  tombstoneAnswer,
  orderGate,
  livesElsewhere,
  goneLineIds,
  removedLineTombs,
  orderTomb,
  logRejects,
  sweepTombstonedRows,
  releaseActionRows,
  restoreActionRows,
  retiredNumbers,
  highestPONumber,
  // A change made from a card.
  orderFingerprint,
  derivedRowId,
};
