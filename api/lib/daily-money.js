'use strict';
/**
 * Daily-row money below level 3: what a Daily Tracking row stores as its
 * labour rate, equipment rate, material price and material cost (and the two
 * imported overrides) when a "keeper" writes it (api/daily-rows.js).
 *
 * A keeper write is one from a caller below level 3 in the division (level 1,
 * level 2, sales), or a row that says its page draws no job money
 * (`costFree: true`, so an entry a level 1 or 2 tab left unsent is priced the
 * same way when it is sent under a level 3 sign-in). Pay and equipment rates
 * are level 3 and admin money: a keeper's own figures are never taken. The
 * server prices the row the way the job page's own Daily Tracking prices it,
 * from the division's lists as stored now:
 *
 *   rate             the sub code `travel` → the flat travel rate (45); a haul
 *                    field type ("Haul — …") → 0, the truck pays the driver;
 *                    in Kiewit Pinetree and Mansio, an employee (on the list
 *                    or not) who ran a machine other than a pickup → 75
 *                    (api/lib/operator-rate.js); an employee named exactly as
 *                    on the list → his prevailing or standard rate, by the
 *                    job's prevailing wage; anyone else → no rate to set
 *                    (dailyRowAutoRate / dailyRateOut on each job page)
 *   equip_unit_cost  the machine named exactly as on the list → its unit cost
 *   material_cost    units purchased × the row's material price
 *
 * New rows (a POST, or a PUT that finds no row to change), the first rule
 * that applies:
 *   1. a row the job's stored record still carries (or the job's entry in the
 *      division's old single job list): that row's money. The pages move such
 *      rows to Daily Tracking when they load the job.
 *   2. a copy. `copyOf` names a stored row of the job: its money, the material
 *      cost 0, as the page's copy. A tab from before `copyOf` sends the copy
 *      only: a stored row of the job on the same day with the same fields
 *      that set a price (twinOf: who, which machine, the field type, the
 *      codes, the job class, the material and its order) gives its money the
 *      same way — one equal in the hours, units and quantity too first; else
 *      the newest gives its prices, without the overrides. The hours may
 *      differ: the source's own edit of them can still be on its way when the
 *      copy lands. A row with labour hours takes no twin that has none (that
 *      row's rate is 0 for want of them).
 *   3. priced: the rate as above, 0 for a row with no labour hours (a truck's
 *      row from the Trucking tab, a machine's own row from the phone form);
 *      the machine's price from the list; material money as sent on a row
 *      that names a purchase order (the order's save writes it from the
 *      stored line, and order money is seen at every level), else 0; no
 *      overrides.
 *   Whichever rule applies, a truck's own row (job class Trucking, no labour
 *   hours: api/lib/trucking-keep.js isTruckRow) that a trucking entry of the
 *   same job already links takes that entry's rate as its equipment rate.
 *   One posted before its entry is saved takes it when the entry is
 *   (api/trucking.js), and api/daily-rows.js reads the link again in a write
 *   of its own once the row is in, for a save of the entry landing between.
 *
 * Rows already stored (a PUT): the money is kept, except where an input that
 * sets a price changed against the row as stored — the employee (one on the
 * list), the field type into or out of a haul, the sub code into or out of
 * travel, the machine (one on the list), the units purchased. That test runs
 * inside the write itself, against the row as it stands then (api/daily-rows.js);
 * here only the candidate prices are worked out. A truck's row (one a trucking
 * entry links) is never re-priced here: its equipment rate is the entry's,
 * read in the write (api/daily-rows.js), and pushed by api/trucking.js when
 * the entry's rate moves.
 *
 * Nothing here writes. readKeeperContext reads what the rules need, once a
 * request; the rest is pure.
 */
const { readDivisionLists } = require('./division-lists');
const { PROJECT_KEY_PREFIX } = require('./procurement-docs');
// A truck's own row, and the SQL forms of that test and of reading a rate as
// the page does (api/lib/trucking-keep.js).
const { isTruckRow, SQL_TRUCK_CLASS_RE, SQL_RATE_LEAD_RE } = require('./trucking-keep');
// Kiewit's operator rate: an employee who ran a machine other than a pickup.
const operatorRate = require('./operator-rate');

// As each job page has them (TRAVEL_SUB_CODE / TRAVEL_RATE / HAUL_FIELD_TYPE_RE).
const TRAVEL_SUB_CODE = 'travel';
const TRAVEL_RATE = 45;
const HAUL_FIELD_TYPE_RE = /^haul\s*[—–-]\s/i;
// The same two tests in SQL, on a value as stored (untrimmed): passed in as
// parameters, never written into the sql`` text (a backslash there is not the
// one Postgres would see). The haul one is the page's test of the trimmed
// value: after the dash at least one space, and something after it.
const SQL_HAUL_RE = '^\\s*haul\\s*[—–-]\\s+\\S';
const SQL_TRAVEL_RE = '^\\s*travel\\s*$';

// Each division's old single job list (api/data/[key].js OLD_JOB_LIST_KEYS).
const OLD_JOB_LIST_KEY = Object.freeze({
  turf: 'fct_projects', paving: 'fct_paving_projects', kiewit: 'fct_kiewit_projects', mansio: 'fct_mansio_projects',
});

const MONEY_KEYS = Object.freeze(['rate', 'equip_unit_cost', 'unit_cost', 'material_cost']);

const str = v => (v == null ? '' : String(v));
function num(v) {
  if (v === '' || v === null || v === undefined) return 0;
  const f = parseFloat(v);
  return Number.isFinite(f) ? f : 0;
}
// A price the money columns (NUMERIC(14,4)) can hold; a list figure past it
// is no price, as a page's write of it would fail.
const fits = n => Math.abs(n) < 1e10;
function numOrNull(v) {
  if (v === '' || v === null || v === undefined) return null;
  const f = parseFloat(v);
  return Number.isFinite(f) ? f : null;
}

/** Is this write a keeper's? `mayPrice`: the caller may set job money in the division. */
function isKeeper(mayPrice, row) {
  return !mayPrice || Boolean(row && row.costFree === true);
}

const isHaul = fieldType => HAUL_FIELD_TYPE_RE.test(str(fieldType).trim());
const isTravel = subCode => str(subCode).trim().toLowerCase() === TRAVEL_SUB_CODE;

/**
 * The list's employee named exactly `name` (the page's
 * `lists.employees.find(e => e.name === …)`). A list entry that is a name
 * alone is read as the pages' loadLists reads it: that name, at 0 both ways.
 */
function listEmployee(lists, name) {
  const all = lists && Array.isArray(lists.employees) ? lists.employees : [];
  for (const e of all) {
    if (typeof e === 'string') {
      if (e === str(name)) return { name: e, non_prevailing_rate: 0, prevailing_rate: 0 };
    } else if (e && typeof e === 'object' && e.name === str(name)) return e;
  }
  return null;
}
/** The list's machine named exactly `name`. */
function listMachine(lists, name) {
  const all = lists && Array.isArray(lists.equipment) ? lists.equipment : [];
  return all.find(e => e && typeof e === 'object' && e.name === str(name)) || null;
}

/**
 * The page's dailyRowAutoRate: the rate a row should carry, as the list gives
 * it (a number or the list's own text), or null where there is no basis to
 * set one (an employee not on the list, none at all). In Kiewit Pinetree and
 * Mansio (`division`) an employee who ran a machine other than a pickup, on
 * the list or not, is at the operator rate (api/lib/operator-rate.js), as
 * those pages' own copy.
 */
function autoRate(row, lists, prevailing, division) {
  if (isTravel(row && row.sub_code)) return TRAVEL_RATE;
  if (isHaul(row && row.field_type)) return 0;
  if (operatorRate.appliesTo(division) && operatorRate.isOperatorRow(row)) return operatorRate.OPERATOR_RATE;
  const emp = listEmployee(lists, row && row.employee);
  if (!emp) return null;
  return prevailing ? (emp.prevailing_rate || 0) : (emp.non_prevailing_rate || 0);
}

/**
 * Whether autoRate reads `row`'s rate off the employee's list: not travel, a
 * haul or (in Kiewit Pinetree and Mansio) an operator's row, whose rates are
 * the row's own. The same three tests, in autoRate's order.
 */
function fromEmployeeList(row, division) {
  return !isTravel(row && row.sub_code) && !isHaul(row && row.field_type)
    && !(operatorRate.appliesTo(division) && operatorRate.isOperatorRow(row));
}

/**
 * The page's dailyRateOut over autoRate: what the page writes into the rate,
 * as the number the server stores — 0 on a haul, the auto rate otherwise —
 * or null where the page writes nothing (the stored rate stays).
 */
function rateOut(row, lists, prevailing, division) {
  const a = autoRate(row, lists, prevailing, division);
  if (a == null) return null;
  const out = isHaul(row && row.field_type) ? 0 : num(a || '');
  return fits(out) ? out : null;
}

/** The list's unit cost for the machine named `name`, or null: not on the list (or past what a row holds). */
function machinePrice(lists, name) {
  const machine = listMachine(lists, name);
  const price = machine ? num(machine.unit_cost) : null;
  return price != null && fits(price) ? price : null;
}

/** The money of a new row by rule 3: priced as the page prices it. */
function priced(row, ctx) {
  const labour = num(row.labor_hours) > 0;
  const machine = machinePrice(ctx.lists, row.equipment);
  const po = str(row.po_num).trim() !== '';
  return {
    rate:                 labour ? (rateOut(row, ctx.lists, ctx.prevailing, ctx.division) ?? 0) : 0,
    equip_unit_cost:      machine ?? 0,
    unit_cost:            po ? num(row.unit_cost) : 0,
    material_cost:        po ? num(row.material_cost) : 0,
    equip_total_override: null,
    total_cost:           null,
  };
}

/** The money a stored row (as daily_tracking holds it) passes to a copy: the material cost 0. */
function copiedMoney(src) {
  return {
    rate:                 num(src.rate),
    equip_unit_cost:      num(src.equip_unit_cost),
    unit_cost:            num(src.unit_cost),
    material_cost:        0,
    equip_total_override: numOrNull(src.equip_total_override),
    total_cost:           numOrNull(src.total_cost_override),
  };
}

/** The money of a row a job record carries (the page's own shape). */
function embeddedMoney(r) {
  return {
    rate:                 num(r.rate),
    equip_unit_cost:      num(r.equip_unit_cost),
    unit_cost:            num(r.unit_cost),
    material_cost:        num(r.material_cost),
    equip_total_override: numOrNull(r.equip_total_override),
    total_cost:           numOrNull(r.total_cost),
  };
}

// ── Copies from a tab that does not say what it copied ─────────────────────
// The fields copyDailyRow carries over that set a row's price, compared as
// the insert stores them: text as sent or null for a blank, the date as
// stored. Not the hours, units or quantity: an edit of those on the source,
// typed just before Copy, may still be on its way when the copy lands (its
// write is held a moment, and two writes are answered in any order), and the
// copy would be priced from the lists over a level 3's figures. Those numbers,
// to the column's 4 places, pick an exact twin first, which alone passes on
// the overrides as well. A row with no labour hours is priced at a rate of 0,
// so a labour row (hours above 0) takes no twin that has none: it is never
// priced from a machine's own row (the phone form's row for an operator's
// second machine) at that row's 0.
const TWIN_TEXT = ['field_type', 'employee', 'cost_code', 'sub_code', 'job_class', 'equipment', 'material', 'supplier', 'po_num'];
const TWIN_NUM = ['labor_hours', 'equip_hours', 'units_purchased', 'quantity'];
const sameText = (sent, stored) => (sent || null) === (stored == null ? null : String(stored));
const sameNum = (sent, stored) => Math.abs(num(sent) - num(stored)) <= 0.00005;
function isoDate(v) {
  if (!v) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}
const dateOrToday = v => (v && String(v).trim()) || new Date().toISOString().slice(0, 10);

/** Is stored row `s` a source a copy sent as `row` may be of: the same day, the same fields that set a price? */
function twinOf(row, s) {
  if (String(dateOrToday(row.date)).slice(0, 10) !== isoDate(s.date)) return false;
  if (num(row.labor_hours) > 0 && !(num(s.labor_hours) > 0)) return false;
  return TWIN_TEXT.every(k => sameText(row[k], s[k]));
}
/** …and the same hours, units and quantity too: what a copy of it would be, as stored now. */
function exactTwinOf(row, s) {
  return twinOf(row, s) && TWIN_NUM.every(k => sameNum(row[k], s[k]));
}

/**
 * The money to store with a keeper's new row, by the rules above.
 *
 *   ctx  readKeeperContext's answer: { lists, prevailing, embedded, sources, twins, links }
 *
 * Returns { rate, equip_unit_cost, unit_cost, material_cost, equip_total_override, total_cost }.
 */
function priceNewRow(row, ctx) {
  const id = str(row.id);
  const out = firstRule(row, id, ctx);
  // A truck's own row a trucking entry links carries its entry's rate,
  // whatever rule gave the rest: the entry is where that rate is set.
  const link = ctx.links ? ctx.links.get(id) : undefined;
  if (link !== undefined && isTruckRow(row)) out.equip_unit_cost = link;
  return out;
}
function firstRule(row, id, ctx) {
  if (ctx.embedded && ctx.embedded.has(id)) return embeddedMoney(ctx.embedded.get(id));
  if (row.copyOf != null && ctx.sources) {
    const src = ctx.sources.get(str(row.copyOf));
    if (src) return copiedMoney(src);
  }
  const twins = (ctx.twins || []).filter(s => str(s.row_id) !== id && twinOf(row, s));
  const exact = twins.find(s => exactTwinOf(row, s));
  if (exact) return copiedMoney(exact);
  // One whose hours, units or quantity differ gives its prices, not the two
  // overrides: those fix a total for the source's own hours and units.
  if (twins.length) return Object.assign(copiedMoney(twins[0]), { equip_total_override: null, total_cost: null });
  return priced(row, ctx);
}

/**
 * What a keeper's change of a stored row may re-price it to (api/daily-rows.js
 * decides inside the write whether the input changed):
 *
 *   candRate   rateOut of the row as sent: the rate to take where the
 *              employee (one on the list), a haul or travel changed; null
 *              where the page sets none (the stored rate stays)
 *   empOnList  the employee sent is on the list
 *   eqOnList   the machine sent is on the list, and eqPrice its unit cost
 */
function putCandidates(row, ctx) {
  const machine = machinePrice(ctx.lists, row.equipment);
  return {
    candRate:  rateOut(row, ctx.lists, ctx.prevailing, ctx.division),
    empOnList: Boolean(listEmployee(ctx.lists, row.employee)),
    eqOnList:  machine != null,
    eqPrice:   machine ?? 0,
  };
}

/** A trucking entry's rate as the page reads it onto its row (parseFloat(rate) || 0), or undefined for none usable. */
function entryRate(v) {
  const f = num(v);
  return fits(f) ? f : undefined;
}

/**
 * What the keeper rules need, read once for the request. A read that fails
 * throws: the caller refuses the write rather than price it from nothing.
 *
 *   projectId  the job the rows are of (for a stored row, the job it is
 *              stored under)
 *   rows       the keeper's rows (their ids, dates and `copyOf`)
 *   newRows    whether the rows may be new (POST, or a PUT of a row not
 *              stored): only then are the job's carried rows, the copies'
 *              sources and the twins read
 *
 * Returns { lists, prevailing, embedded: Map id → row, sources: Map id → stored
 * row, twins: [stored rows, newest first], links: Map id → the rate of the
 * entry of this job that links it }.
 */
async function readKeeperContext(sql, { companyCode, division, projectId, rows, newRows }) {
  const ids = [...new Set((rows || []).map(r => str(r && r.id)).filter(Boolean))];
  const job = str(projectId);
  const ctx = { lists: null, prevailing: false, division, embedded: new Map(), sources: new Map(), twins: [], links: new Map() };
  ctx.lists = await readDivisionLists(sql, companyCode, division);

  // The job: its prevailing wage, read truthy as the page reads it, and the
  // rows its record still carries. A job with no record at all is the old
  // single list's, as the page recovers it.
  const prefix = PROJECT_KEY_PREFIX[division];
  if (prefix && job) {
    const rec = await sql`
      SELECT jsonb_typeof(a.value) AS kind, a.value->'prevailing_wage' AS pw,
             COALESCE((SELECT jsonb_agg(r) FROM jsonb_array_elements(
                         CASE WHEN jsonb_typeof(a.value->'dailyRows') = 'array' THEN a.value->'dailyRows' ELSE '[]'::jsonb END) r
                       WHERE jsonb_typeof(r) = 'object' AND r->>'id' = ANY(${ids})), '[]'::jsonb) AS carried
      FROM app_data a WHERE a.key = ${companyCode + ':' + prefix + job}
    `;
    const found = Array.isArray(rec) && rec.length ? rec[0] : null;
    if (found && found.kind === 'object') {
      ctx.prevailing = Boolean(found.pw);
      if (newRows) for (const r of Array.isArray(found.carried) ? found.carried : []) if (!ctx.embedded.has(str(r.id))) ctx.embedded.set(str(r.id), r);
    }
    const oldKey = OLD_JOB_LIST_KEY[division];
    if (oldKey && (!found || newRows)) {
      const old = await sql`
        SELECT j->'prevailing_wage' AS pw,
               COALESCE((SELECT jsonb_agg(r) FROM jsonb_array_elements(
                           CASE WHEN jsonb_typeof(j->'dailyRows') = 'array' THEN j->'dailyRows' ELSE '[]'::jsonb END) r
                         WHERE jsonb_typeof(r) = 'object' AND r->>'id' = ANY(${ids})), '[]'::jsonb) AS carried
        FROM app_data a,
             jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) j
        WHERE a.key = ${companyCode + ':' + oldKey} AND jsonb_typeof(j) = 'object' AND j->>'id' = ${job}
        LIMIT 1
      `;
      const hit = Array.isArray(old) && old.length ? old[0] : null;
      if (hit) {
        if (!found) ctx.prevailing = Boolean(hit.pw);
        if (newRows) for (const r of Array.isArray(hit.carried) ? hit.carried : []) if (!ctx.embedded.has(str(r.id))) ctx.embedded.set(str(r.id), r);
      }
    }
  }
  if (!ids.length || !job) return ctx;

  // Trucks' rows: the entries of this job that link them, from the stored
  // list (the source of truth), else the table the list is mirrored to.
  const linked = await sql`
    SELECT e->>'tr_row_id' AS row_id, e->>'rate' AS rate, 0 AS pref
    FROM app_data a,
         jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) e
    WHERE a.key = ${companyCode + ':fct_trucking:' + division} AND jsonb_typeof(e) = 'object'
      AND e->>'tr_row_id' = ANY(${ids}) AND e->>'project_id' = ${job}
    UNION ALL
    SELECT tr_row_id AS row_id, rate::text AS rate, 1 AS pref
    FROM trucking_entries
    WHERE company_code = ${companyCode} AND division = ${division} AND tr_row_id = ANY(${ids}) AND project_id = ${job}
    ORDER BY pref
  `;
  for (const l of Array.isArray(linked) ? linked : []) {
    const id = str(l.row_id), rate = entryRate(l.rate);
    if (id && rate !== undefined && !ctx.links.has(id)) ctx.links.set(id, rate);
  }

  if (!newRows) return ctx;
  const pending = (rows || []).filter(r => r && !ctx.embedded.has(str(r.id)));
  if (!pending.length) return ctx;
  const sourceIds = [...new Set(pending.map(r => (r.copyOf == null ? '' : str(r.copyOf))).filter(Boolean))];
  if (sourceIds.length) {
    const src = await sql`
      SELECT row_id, rate, equip_unit_cost, unit_cost, equip_total_override, total_cost_override
      FROM daily_tracking
      WHERE company_code = ${companyCode} AND division = ${division} AND project_id = ${job}
        AND row_id = ANY(${sourceIds})
    `;
    for (const s of Array.isArray(src) ? src : []) ctx.sources.set(str(s.row_id), s);
  }
  const dates = [...new Set(pending.filter(r => !(r.copyOf != null && ctx.sources.has(str(r.copyOf))))
    .map(r => String(dateOrToday(r.date)).slice(0, 10)).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)))];
  if (dates.length) {
    const twins = await sql`
      SELECT row_id, date, field_type, employee, cost_code, sub_code, job_class, labor_hours, equipment,
             equip_hours, material, supplier, po_num, units_purchased, quantity,
             rate, equip_unit_cost, unit_cost, equip_total_override, total_cost_override
      FROM daily_tracking
      WHERE company_code = ${companyCode} AND division = ${division} AND project_id = ${job}
        AND date = ANY(${dates}::date[]) AND timesheet_entry_id IS NULL
        AND row_id <> ALL(${ids})
      ORDER BY created_at DESC, id DESC
    `;
    ctx.twins = Array.isArray(twins) ? twins : [];
  }
  return ctx;
}

module.exports = {
  TRAVEL_RATE, SQL_HAUL_RE, SQL_TRAVEL_RE, SQL_TRUCK_CLASS_RE, SQL_RATE_LEAD_RE, MONEY_KEYS, OLD_JOB_LIST_KEY,
  isKeeper, isHaul, isTruckRow, autoRate, rateOut, priceNewRow, putCandidates, readKeeperContext, twinOf, exactTwinOf,
  listEmployee, fromEmployeeList,
};
