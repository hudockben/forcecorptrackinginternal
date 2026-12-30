'use strict';
/**
 * Renaming the company's machines in one pass.
 *
 * Every record of a machine points at it by NAME. A daily cost row, the
 * machines named on a timesheet, a job's assigned equipment, the Projection
 * Planner, the Scheduler's bookings, an inventory entry and a quarry day all
 * hold the name as plain text, and none of them is a foreign key. So renaming
 * a machine by typing over it in Manage Lists renamed the list entry and
 * nothing else: every past hour stayed under a name that no longer existed,
 * and the machine's history split in two.
 *
 * This module is the one definition of a rename. It reads the equipment
 * register (the 2027 sheet: one row per machine, its new name, its VIN, and
 * the name each division's list calls it today), checks it against what the
 * company holds, and turns it into SQL that moves every stored name in ONE
 * transaction (api/equipment-rename.js runs it). Each change is made inside
 * the statement that writes it — a JSON blob is rewritten in SQL, not read
 * into JavaScript and written back — so a save that lands while the rename
 * runs is renamed with everything else rather than overwritten by it.
 *
 * Names are matched the way the Timesheet picker matches them
 * (api/lib/equipment.js): case and spacing do not count, so "excavator  1"
 * on an old daily row is the list's "Excavator 1".
 *
 * Divisions keep their own vocabulary. Turf's "Excavator 1" and Paving's
 * "Excavator 1" may be two machines, so every map here is per division, and a
 * record is renamed only by the map of the division it belongs to. The
 * Scheduler is the exception: it books every division's machines on one
 * board, so a booking is renamed by its job's division, and otherwise only
 * where every division that renames the name renames it the same way.
 *
 * After a rename the old names are kept as aliases (equipment_aliases). A tab
 * left open for days still holds the old names, and so does a timesheet filed
 * from a phone that loaded the picker last week; the write paths put each
 * aliased name through the translate functions below so neither can bring an
 * old name back.
 *
 * Not here yet: Dust and the Trucking division. Their vehicles are named in
 * step with each other and with intercompany billing (a dust haul's truck is
 * picked from Trucking's units and matched by name to Dust's vehicles for its
 * unit number and rate), so they are renamed together, in a pass of their
 * own. The sheet's Dust column is read and stored with each machine, and the
 * preview says those names are left as they are. The equipment figures match
 * Dust Control Tracking's vehicles by it where a vehicle's unit # does not
 * name the machine (api/lib/equipment-metrics.js readLogHours).
 */

// The divisions a rename reaches, and where each keeps its machines.
//   listKey      the app_data blob that holds the division's equipment list
//   listPaths    the arrays inside it that hold machines (turf's oldest blobs
//                used `equipmentList`, which syncLists still reads)
//   jobPrefix    the prefix of the division's job records (assigned_equipment,
//                the Projection Planner's ppSchedule)
//   jobIndex     the job index whose `_ts` stamp makes open pages read the
//                jobs and their rows again
//   inventoryKey the Inventory tab's entries (each names a machine)
//   truckingKey  the job pages' Trucking tab (truck_type), mirrored in
//                trucking_entries
//   listIds      the list's entries are { id, name } (the quarry's, mirrored
//                by id in quarry_equipment); otherwise { name, unit_cost }
//   listRates    false where the list keeps no rate
// Kiewit's operator rate: entries re-rated where a rename makes a machine a
// pickup or a pickup a machine (buildApplyStatements, the tie builders).
const operatorRate = require('./operator-rate');
const DIVISIONS = {
  turf: {
    label: 'Turf', listKey: 'fct_lists', listPaths: ['equipment', 'equipmentList'],
    jobPrefix: 'fct_project_', jobIndex: 'fct_projects_index',
    inventoryKey: 'fct_inventory', truckingKey: 'fct_trucking:turf',
  },
  paving: {
    label: 'Paving', listKey: 'fct_paving_lists', listPaths: ['equipment'],
    jobPrefix: 'fct_paving_project_', jobIndex: 'fct_paving_projects_index',
    inventoryKey: 'fct_paving_inventory', truckingKey: 'fct_trucking:paving',
  },
  kiewit: {
    label: 'Pinetree', listKey: 'fct_kiewit_lists', listPaths: ['equipment'],
    jobPrefix: 'fct_kiewit_project_', jobIndex: 'fct_kiewit_projects_index',
    inventoryKey: 'fct_kiewit_inventory', truckingKey: 'fct_trucking:kiewit',
  },
  mansio: {
    label: 'Mansio', listKey: 'fct_mansio_lists', listPaths: ['equipment'],
    jobPrefix: 'fct_mansio_project_', jobIndex: 'fct_mansio_projects_index',
    inventoryKey: 'fct_mansio_inventory', truckingKey: 'fct_trucking:mansio',
  },
  quarry: {
    label: 'Quarry', listKey: 'fct_quarry_lists', listPaths: ['equipment'],
    jobPrefix: null, jobIndex: null, inventoryKey: null, truckingKey: null,
    listIds: true, listRates: false,
  },
};
const DIVISION_KEYS = Object.keys(DIVISIONS);
const JOB_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];
// Read from the sheet and kept with each machine; not renamed by this pass.
const LATER_DIVISIONS = { dust: 'Dust' };
const SHEET_DIVISIONS = [...DIVISION_KEYS, ...Object.keys(LATER_DIVISIONS)];

const SCHEDULER_ASSIGN_KEY = 'fct_scheduler_assignments';
const SCHEDULER_CREWS_KEY = 'fct_scheduler_crews';

// The name rules other code applies to equipment names. The preview says when
// a rename would change what one of them decides.
//   A truck BY NAME (api/daily-rows.js TRUCK_NAME_RES, intercompany.html
//   jsTruckColumn): its hauls show as trucking.
const TRUCK_NAME_RES = [/low[\s-]?boy/i, /\btri[\s-]?axle/i];
const isTruckName = s => TRUCK_NAME_RES.some(re => re.test(String(s == null ? '' : s)));
//   A pickup BY NAME (timesheet.html equipIsPickup, payroll.html
//   splitEquipIsPickup, coding.html isPickup): its hours ride on the travel
//   line, not the work.
const PICKUP_RE = /\bpick\s*-?\s*ups?\b/i;
const isPickupName = s => PICKUP_RE.test(String(s == null ? '' : s));
//   'Turf Machine' is the Inventory tab's default machine in all the job
//   pages (tracker.html, paving.html, kiewit-pinetree.html, kiewit-mansio.html),
//   by that name.
const INVENTORY_DEFAULT = 'turf machine';

// Case and spacing do not count, as in api/lib/equipment.js's eqKey, which
// also folds runs of spaces here so "Cat  315" is "Cat 315".
function normName(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
}
// The same key in SQL, for a column or a JSON text expression.
const sqlNorm = expr => `lower(btrim(regexp_replace(${expr}, '\\s+', ' ', 'g')))`;

// A cell as the sheet gave it: text, trimmed, single-spaced.
function cellText(v) {
  if (v == null) return '';
  return String(v).replace(/\s+/g, ' ').trim();
}
function cellNumber(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const n = Number(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}

// The naming rule the register writes in its New Name column:
// "Make Model Type - last 4 of the VIN".
function nameFromParts(make, model, type, vin) {
  const parts = [cellText(make), cellText(model), cellText(type)];
  const v = cellText(vin).replace(/\s+/g, '');
  if (parts.some(p => !p) || !v) return '';
  return `${parts.join(' ')} - ${v.slice(-4)}`;
}

// The longest name a rename gives: a timesheet keeps 100 characters of its
// truck (api/timesheet-entries.js safeStr(truck_unit, 100)).
const MAX_NAME = 100;
const MAX_ROWS = 2000;

/**
 * One register row as the page sends it, cleaned. The page reads the sheet
 * (CSV or .xlsx) and sends each row as an object keyed by field; this decides
 * what each field may hold, so nothing the page sent is trusted as it came.
 *
 * The New Name is the sheet's own when it has one (a Sheet download carries
 * each formula's value, and someone may have settled two machines with the
 * same last 4), and otherwise is built by the same rule the sheet uses.
 */
function cleanRow(raw, index) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const current = r.current && typeof r.current === 'object' ? r.current : {};
  const make = cellText(r.make), model = cellText(r.model), type = cellText(r.type);
  const vin = cellText(r.vin).replace(/\s+/g, '').toUpperCase().slice(0, 40);
  // A new name is text. A number here is a formula the file never
  // calculated, read as 0, so the name is built instead.
  const given = typeof r.newName === 'string' ? cellText(r.newName) : '';
  const built = given || nameFromParts(make, model, type, vin);
  const out = {
    index,                                 // the row's place in the sheet, for messages
    sheetRow: Number.isInteger(r.sheetRow) && r.sheetRow > 0 ? r.sheetRow : index + 2,
    newName: built.slice(0, MAX_NAME),
    tooLong: built.length > MAX_NAME,
    make: make.slice(0, 60), model: model.slice(0, 60), type: type.slice(0, 60), vin,
    homeDivision: cellText(r.homeDivision).toLowerCase().slice(0, 40),
    moves:        /^y/i.test(cellText(r.moves)),
    year:         cellNumber(r.year),
    status:       cellText(r.status).slice(0, 60),
    ownership:    cellText(r.ownership).slice(0, 60),
    internalRate: cellNumber(r.internalRate),
    annualPayment:      cellNumber(r.annualPayment),
    annualDepreciation: cellNumber(r.annualDepreciation),
    annualInsurance:    cellNumber(r.annualInsurance),
    annualRegistration: cellNumber(r.annualRegistration),
    annualOther:        cellNumber(r.annualOther),
    inServiceDate: cellText(r.inServiceDate).slice(0, 20),
    purchasePrice: cellNumber(r.purchasePrice),
    odometerMiles: cellNumber(r.odometerMiles),
    fuelTruck:     cellText(r.fuelTruck).replace(/^#/, '').slice(0, 20),
    notes:         cellText(r.notes).slice(0, 2000),
    current: {},
  };
  for (const d of SHEET_DIVISIONS) {
    const n = cellText(current[d]).slice(0, 255);
    if (n) out.current[d] = n;
  }
  return out;
}

// A row with nothing in it (the sheet's 300 rows of room) is no machine.
function isBlankRow(r) {
  return !r.newName && !r.make && !r.model && !r.type && !r.vin
    && !Object.keys(r.current).length && !r.fuelTruck;
}

/**
 * The machines each division holds today, read once for a preview or a
 * rename: every name on its list, and every name its stored records use, with
 * how much each one carries. `holding[div]` maps a normalised name to
 * { name, onList, rows, hours, entries, jobs, planned, booked, other } — what
 * the preview shows beside each rename and what the checks below are made
 * against. `planned` counts Projection Planner days, `booked` Scheduler
 * bookings, `other` inventory, Trucking-tab and quarry-day entries.
 */
function emptyHolding() {
  const h = {};
  for (const d of DIVISION_KEYS) h[d] = new Map();
  return h;
}
function noteName(holding, div, name, field, add) {
  if (!holding[div]) return;
  const k = normName(name);
  if (!k) return;
  let e = holding[div].get(k);
  if (!e) {
    e = { name: cellText(name), onList: false, rows: 0, hours: 0, entries: 0, jobs: 0, planned: 0, booked: 0, other: 0 };
    holding[div].set(k, e);
  }
  if (field === 'onList') { e.onList = true; e.name = cellText(name); }
  else e[field] = (e[field] || 0) + (Number(add) || 0);
}
const holdsAnything = e => !!e && (e.onList || e.rows || e.entries || e.jobs || e.planned || e.booked || e.other);

/**
 * What each division holds, as schedulerMaps needs it: every name it holds
 * outside the Scheduler's own bookings (which are what is being decided), and
 * every old name it has retired (an alias) — a name one division retired and
 * another still uses cannot be told apart on a crew either.
 */
function heldForScheduler(holding, aliased) {
  const out = {};
  for (const d of DIVISION_KEYS) {
    out[d] = new Set();
    for (const [k, e] of (holding && holding[d]) || []) {
      if (e.onList || e.rows || e.entries || e.jobs || e.planned || e.other) out[d].add(k);
    }
    for (const k of (aliased && aliased[d]) || []) out[d].add(k);
  }
  return out;
}

/**
 * Check the register against what is held. Returns
 *   { rows, problems, warnings, maps, unclaimed }
 * where `maps[div]` is { normalised old name → new name } for every rename in
 * that division, and `problems` are what stop the rename: nothing moves while
 * there is one. `warnings` are said and do not stop it. A message that
 * concerns certain divisions says which (`divisions`), so a rename of one
 * division is not held up by another's.
 *
 * What stops it:
 *   - two rows giving the same new name: two machines would become one
 *   - two rows claiming the same old name in one division
 *   - two rows with the same VIN
 *   - a row with old names but no new name to give them
 *   - a new name longer than a timesheet keeps
 *   - a new name another machine in that division already carries, which
 *     this rename does not move out of the way: the two would merge
 * A row whose VIN the register already holds under another name (opts.
 * unitNames) takes that name as its current name wherever a division still
 * holds it and holds the row's own name there nowhere (`carried`): the sheet
 * is where a machine's name is changed. A row whose old name a division holds
 * nowhere, where it holds the new name, was renamed there by an earlier pass
 * (`already`): nothing to do, and nothing said.
 *
 * What is said:
 *   - an old name the division holds nowhere (a typo, most often)
 *   - a VIN that is not 17 characters (fine for an older serial plate)
 *   - a truck or a pickup by name whose new name is not one, or the reverse
 *   - renaming the Inventory tab's default machine
 *   - names in a division this pass does not rename (Dust)
 *   - machines still on a list that no row claims (`unclaimed`)
 */
function checkRegister(rawRows, holding, opts) {
  const o = opts || {};
  const problems = [];
  const warnings = [];
  if (!Array.isArray(rawRows)) {
    return { rows: [], problems: [{ message: 'No rows were sent.' }], warnings, maps: {}, unclaimed: {} };
  }
  if (rawRows.length > MAX_ROWS) {
    return { rows: [], problems: [{ message: `The sheet has more than ${MAX_ROWS} rows.` }], warnings, maps: {}, unclaimed: {} };
  }
  const rows = rawRows.map(cleanRow).filter(r => !isBlankRow(r));
  const where = r => `Row ${r.sheetRow}${r.newName ? ` (${r.newName})` : ''}`;

  // A machine renamed in the sheet since it was last applied: the register
  // knows it by its VIN, under the name that pass gave it (`unitNames`, VIN →
  // name). Where a division still holds that name and the row names nothing
  // there, that name is the row's current name, so the machine is renamed,
  // history and all, rather than put on the list a second time.
  if (o.unitNames && holding) {
    for (const r of rows) {
      const prev = r.vin ? o.unitNames.get(r.vin) : null;
      if (!prev || !r.newName || normName(prev) === normName(r.newName)) continue;
      for (const d of DIVISION_KEYS) {
        // The row's own name for it there stands, unless the division holds
        // that name nowhere (the old name the sheet still shows, long since
        // renamed to the one the register knows).
        if (r.current[d] && holdsAnything(holding[d].get(normName(r.current[d])))) continue;
        if (!holdsAnything(holding[d].get(normName(prev)))) continue;
        r.current[d] = prev;
        (r.carried || (r.carried = {}))[d] = true;
      }
    }
  }
  const divsOf = r => Object.keys(r.current).filter(d => DIVISIONS[d]);

  const byNew = new Map(), byVin = new Map();
  const byOld = {};
  for (const d of DIVISION_KEYS) byOld[d] = new Map();
  const later = {};

  for (const r of rows) {
    const olds = divsOf(r);
    for (const d of Object.keys(r.current)) if (LATER_DIVISIONS[d]) later[d] = (later[d] || 0) + 1;
    if (!r.newName) {
      if (olds.length) problems.push({ row: r.sheetRow, divisions: olds, message: `${where(r)}: no new name. Fill in Make, Model, Type and the VIN.` });
      continue;
    }
    if (r.tooLong) {
      problems.push({ row: r.sheetRow, message: `${where(r)}: the new name is longer than ${MAX_NAME} characters, more than a timesheet keeps. Shorten the Model or Type.` });
    }
    const nk = normName(r.newName);
    if (byNew.has(nk)) {
      problems.push({ row: r.sheetRow, message: `${where(r)}: the same new name as row ${byNew.get(nk).sheetRow}. Two machines would become one.` });
    } else byNew.set(nk, r);
    if (r.vin) {
      if (byVin.has(r.vin)) problems.push({ row: r.sheetRow, message: `${where(r)}: the same VIN as row ${byVin.get(r.vin).sheetRow}.` });
      else byVin.set(r.vin, r);
      if (r.vin.length !== 17) warnings.push({ row: r.sheetRow, message: `${where(r)}: the VIN is ${r.vin.length} characters, not 17. Fine if it is an older serial number.` });
    }
    for (const d of olds) {
      const ok = normName(r.current[d]);
      if (byOld[d].has(ok)) {
        problems.push({ row: r.sheetRow, divisions: [d], message: `${where(r)}: ${DIVISIONS[d].label}'s "${r.current[d]}" is also on row ${byOld[d].get(ok).sheetRow}. One machine per name.` });
      } else byOld[d].set(ok, r);
    }
  }
  for (const d of Object.keys(later)) {
    warnings.push({ message: `${later[d]} row${later[d] === 1 ? ' names' : 's name'} a ${LATER_DIVISIONS[d]} vehicle. ${LATER_DIVISIONS[d]} is not renamed by this pass yet, so those names stay as they are; they are kept with each machine's record${d === 'dust' ? ', and a Dust vehicle\'s hours go to the machine its unit # (the last four of the VIN) or that name says' : ''}.` });
  }

  // Each division's renames, and what each would collide with. A row whose
  // old name the division holds nowhere while it holds the new one was
  // renamed by an earlier pass (the sheet still shows the old name): it is
  // left out, so the same sheet applies again without calling it a merge.
  const maps = {};
  for (const d of DIVISION_KEYS) {
    const map = {};
    const held = holding ? holding[d] : new Map();
    const done = (ok, r) => normName(r.newName) !== ok && !holdsAnything(held.get(ok)) && holdsAnything(held.get(normName(r.newName)));
    for (const [ok, r] of byOld[d]) {
      if (!r.newName) continue;
      if (cellText(r.current[d]) === r.newName) continue; // already named so
      if (done(ok, r)) { (r.already || (r.already = {}))[d] = true; continue; }
      map[ok] = r.newName;
    }
    maps[d] = map;
    const L = DIVISIONS[d].label;
    for (const [ok, r] of byOld[d]) {
      if (!r.newName || (r.already && r.already[d])) continue;
      const nk = normName(r.newName);
      const from = r.current[d];
      const msg = (text, list) => list.push({ row: r.sheetRow, divisions: [d], message: `${where(r)}: ${text}` });
      // The new name taken by a machine this rename leaves where it is.
      const other = held.get(nk);
      if (nk !== ok && holdsAnything(other) && !Object.prototype.hasOwnProperty.call(map, nk)) {
        msg(`${L} already has a machine called "${other.name}" that no row renames. Renaming "${from}" to it would merge the two.`, problems);
      }
      if (!holdsAnything(held.get(ok))) {
        msg(`${L} has nothing called "${from}". Check the spelling against ${L}'s list.`, warnings);
      }
      if (isTruckName(from) && !isTruckName(r.newName)) {
        msg(`"${from}" counts as a truck by its name (Tri-Axle or Lowboy), and "${r.newName}" does not. Its hauls would stop showing as trucking. Put Tri-Axle or Lowboy in the Type.`, warnings);
      } else if (!isTruckName(from) && isTruckName(r.newName)) {
        msg(`"${r.newName}" would count as a truck by its name (Tri-Axle or Lowboy), and "${from}" did not.`, warnings);
      }
      // Kiewit's operator rate goes by the same test (api/lib/operator-rate.js).
      const opRate = operatorRate.appliesTo(d);
      if (isPickupName(from) && !isPickupName(r.newName)) {
        msg(`"${from}" counts as a pickup by its name, and "${r.newName}" does not. Its hours would move off the travel line onto the work. Put Pickup in the Type.${opRate ? ` Its ${L} entries with an employee would go to the $${operatorRate.OPERATOR_RATE} operator rate.` : ''}`, warnings);
      } else if (!isPickupName(from) && isPickupName(r.newName)) {
        msg(`"${r.newName}" would count as a pickup by its name, and "${from}" did not: its hours would ride on the travel line.${opRate ? ` Its ${L} entries at the $${operatorRate.OPERATOR_RATE} operator rate would go back to each employee's own rate.` : ''}`, warnings);
      }
      if (ok === INVENTORY_DEFAULT && JOB_DIVISIONS.includes(d)) {
        msg(`the Inventory tab starts every new entry on "Turf Machine" by that name. After the rename, pick "${r.newName}" on new inventory entries; old entries are renamed.`, warnings);
      }
    }
  }

  // What is on a list that no row claims: missed machines, most often.
  const unclaimed = {};
  for (const d of DIVISION_KEYS) {
    if (!holding) continue;
    const left = [];
    for (const [k, e] of holding[d]) {
      if (!e.onList) continue;
      if (byOld[d].has(k)) continue;
      if (byNew.has(k)) continue; // already carries its new name
      left.push(e.name);
    }
    if (left.length) unclaimed[d] = left.sort((a, b) => a.localeCompare(b));
  }

  return { rows, problems, warnings, maps, unclaimed };
}

// Only the messages that concern the divisions being renamed (and those that
// concern no division in particular).
function messagesFor(list, divisions) {
  return list.filter(m => !m.divisions || m.divisions.some(d => divisions.includes(d)));
}
// The maps cut to the divisions being renamed.
function mapsFor(maps, divisions) {
  const out = {};
  for (const d of DIVISION_KEYS) out[d] = divisions.includes(d) ? (maps[d] || {}) : {};
  return out;
}

/**
 * Turn the maps around, for an undo: each division's new name back to the
 * name it replaced. checkRegister refuses two old names becoming one new name
 * in a division, so each map is one-to-one and turns around cleanly.
 */
function invertMaps(maps, originals) {
  const out = {};
  for (const d of DIVISION_KEYS) {
    const map = (maps && maps[d]) || {};
    const orig = (originals && originals[d]) || {};
    const inv = {};
    for (const [ok, newName] of Object.entries(map)) inv[normName(newName)] = orig[ok] || ok;
    out[d] = inv;
  }
  return out;
}

const hasRenames = maps => DIVISION_KEYS.some(d => maps && maps[d] && Object.keys(maps[d]).length);

/**
 * The maps the Scheduler's board is renamed by. It books every division's
 * machines on one board: a booking carries its JOB's division, and a turf job
 * may book a paving machine; a saved crew carries no division at all. So:
 *   cross       each old name that every division renaming it renames the
 *               same way, and that no division keeps (holds but does not
 *               rename) — which machine a name meant cannot be told
 *               otherwise. Crews, and bookings of no known division, go by it.
 *   byDiv[d]    a booking on a division-d job: d's own map, and the cross
 *               names d does not hold itself (another division's machine
 *               booked on d's job).
 * `held[d]` is what division d holds (a Map or Set of normalised names): for
 * a rename, what it held before; for a save after one, what its list holds.
 */
function schedulerMaps(maps, held) {
  const has = (d, k) => !!(held && held[d] && held[d].has(k));
  const cross = {};
  const clash = new Set();
  for (const d of DIVISION_KEYS) {
    for (const [ok, to] of Object.entries((maps && maps[d]) || {})) {
      if (clash.has(ok)) continue;
      if (cross[ok] === undefined) cross[ok] = to;
      else if (cross[ok] !== to) { delete cross[ok]; clash.add(ok); }
    }
  }
  for (const ok of Object.keys(cross)) {
    if (DIVISION_KEYS.some(d => has(d, ok) && ((maps && maps[d]) || {})[ok] !== cross[ok])) delete cross[ok];
  }
  const byDiv = {};
  for (const d of DIVISION_KEYS) {
    const m = {};
    for (const [ok, to] of Object.entries(cross)) if (!has(d, ok)) m[ok] = to;
    byDiv[d] = Object.assign(m, (maps && maps[d]) || {});
  }
  return { byDiv, cross };
}

// ── Write-time translation ──────────────────────────────────────────────────
// A tab that loaded before the rename, a timesheet filed off last week's
// picker, an offline daily entry replayed from a phone: each still sends the
// old name. These put every aliased name through the alias map so the old
// name never lands again. `map` is one division's { normalised old → new }.

function translateName(name, map) {
  if (!map || typeof name !== 'string') return name;
  const to = map[normName(name)];
  return to === undefined ? name : to;
}

// An array of machines that may be strings or { name } objects, renamed. A
// pick list (dedupe) also drops an entry that now repeats an earlier one — a
// stale list holding the old name beside the new one is the same machine
// twice. Records (no dedupe) keep every element.
function translateNameArray(arr, map, opts) {
  if (!Array.isArray(arr) || !map) return arr;
  const o = opts || {};
  const f = o.field || 'name';
  let changed = false;
  const seen = new Set();
  const out = [];
  for (const el of arr) {
    let next = el, k = '';
    if (typeof el === 'string' && !o.objectsOnly) {
      next = translateName(el, map);
      k = normName(next);
    } else if (el && typeof el === 'object' && !Array.isArray(el) && typeof el[f] === 'string' && !o.stringsOnly) {
      const to = translateName(el[f], map);
      if (to !== el[f]) next = { ...el, [f]: to };
      k = normName(to);
    }
    if (o.dedupe && k) {
      if (seen.has(k)) { changed = true; continue; }
      seen.add(k);
    }
    if (next !== el) changed = true;
    out.push(next);
  }
  return changed ? out : arr;
}

// A division's pick-list blob ({ equipment: [...], employees: [...], ... }).
function translateListBlob(value, map) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !map || !Object.keys(map).length) return value;
  let out = value;
  for (const p of ['equipment', 'equipmentList']) {
    if (!Array.isArray(value[p])) continue;
    const next = translateNameArray(value[p], map, { dedupe: true });
    if (next !== value[p]) { if (out === value) out = { ...value }; out[p] = next; }
  }
  return out;
}

// The Projection Planner on a job: { "cc||sc": { date: { equipment: [names],
// crew: { employee: machine } } } }.
function translatePlanner(pp, map) {
  if (!pp || typeof pp !== 'object' || Array.isArray(pp)) return pp;
  let out = pp;
  for (const [bk, days] of Object.entries(pp)) {
    if (!days || typeof days !== 'object' || Array.isArray(days)) continue;
    let daysOut = days;
    for (const [ds, day] of Object.entries(days)) {
      if (!day || typeof day !== 'object' || Array.isArray(day)) continue;
      let dayOut = day;
      const eq = translateNameArray(day.equipment, map, { stringsOnly: true });
      if (eq !== day.equipment) dayOut = { ...dayOut, equipment: eq };
      if (day.crew && typeof day.crew === 'object' && !Array.isArray(day.crew)) {
        let crew = day.crew;
        for (const [emp, m] of Object.entries(day.crew)) {
          const to = translateName(m, map);
          if (to !== m) { if (crew === day.crew) crew = { ...day.crew }; crew[emp] = to; }
        }
        if (crew !== day.crew) dayOut = { ...dayOut, crew };
      }
      if (dayOut !== day) { if (daysOut === days) daysOut = { ...days }; daysOut[ds] = dayOut; }
    }
    if (daysOut !== days) { if (out === pp) out = { ...pp }; out[bk] = daysOut; }
  }
  return out;
}

// A job record: its assigned_equipment and its Projection Planner.
function translateJobBlob(value, map) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !map || !Object.keys(map).length) return value;
  let out = value;
  if (Array.isArray(value.assigned_equipment)) {
    const next = translateNameArray(value.assigned_equipment, map, { stringsOnly: true, dedupe: true });
    if (next !== value.assigned_equipment) out = { ...out, assigned_equipment: next };
  }
  if (value.ppSchedule && typeof value.ppSchedule === 'object') {
    const next = translatePlanner(value.ppSchedule, map);
    if (next !== value.ppSchedule) out = { ...out, ppSchedule: next };
  }
  return out;
}

// An array of records each naming one machine in `field` (the quarry's days:
// equipmentName; inventory: equipment; the Trucking tab: truck_type).
function translateRecords(value, map, field) {
  if (!Array.isArray(value) || !map || !Object.keys(map).length) return value;
  return translateNameArray(value, map, { objectsOnly: true, field });
}

// A timesheet's machines ([{ name, hours }]).
function translateEquipmentUsed(list, map) {
  return translateRecords(list, map, 'name');
}

// The Scheduler's bookings: { assignments: { date: [{ resource, kind, division, ... }] } },
// renamed by schedulerMaps' byDiv for the booking's division (cross for none).
// Two bookings of one machine in one cell that the rename makes the same are
// one (the page's own dedupeAssignmentMap key).
function translateSchedulerAssignments(value, byDiv, cross) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const a = value.assignments;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return value;
  let out = a;
  for (const [date, list] of Object.entries(a)) {
    if (!Array.isArray(list)) continue;
    let changed = false;
    const next = list.map(b => {
      if (!b || typeof b !== 'object' || b.kind !== 'equip' || typeof b.resource !== 'string') return b;
      const m = DIVISIONS[b.division] ? (byDiv && byDiv[b.division]) : cross;
      const k = normName(b.resource);
      const to = m ? m[k] : undefined;
      if (to === undefined || to === b.resource) return b;
      changed = true;
      return { ...b, resource: to };
    });
    if (!changed) continue;
    const seen = new Set();
    const kept = next.filter(b => {
      if (!b || typeof b !== 'object' || b.kind !== 'equip' || b.division === 'trucking') return true;
      const key = [b.resource, b.kind, b.op, b.division, b.jobId, b.costCode].map(x => x || '').join('¦');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (out === a) out = { ...a };
    out[date] = kept;
  }
  return out === a ? value : { ...value, assignments: out };
}

// The Scheduler's saved crews: { crews: [{ members: [{ name, kind }] }] }.
function translateSchedulerCrews(value, cross) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.crews)) return value;
  if (!cross || !Object.keys(cross).length) return value;
  let changed = false;
  const crews = value.crews.map(c => {
    if (!c || typeof c !== 'object' || !Array.isArray(c.members)) return c;
    let mc = false;
    const members = c.members.map(m => {
      if (!m || typeof m !== 'object' || m.kind !== 'equip' || typeof m.name !== 'string') return m;
      const to = translateName(m.name, cross);
      if (to === m.name) return m;
      mc = true;
      return { ...m, name: to };
    });
    if (!mc) return c;
    changed = true;
    return { ...c, members };
  });
  return changed ? { ...value, crews } : value;
}

/**
 * The alias maps of a company, by division: { div: { normalised old → new } }.
 * Read once per request by the write paths. A read that fails answers {} —
 * the save goes on as it would have before any rename, which is no worse
 * than a page that never heard of one — and says so in the log.
 */
async function loadAliasMaps(sql, companyCode) {
  const out = {};
  try {
    const rows = await sql`
      SELECT division, old_norm, new_name FROM equipment_aliases WHERE company_code = ${companyCode}
    `;
    for (const r of rows) {
      if (!out[r.division]) out[r.division] = {};
      out[r.division][r.old_norm] = r.new_name;
    }
  } catch (err) {
    console.error('[equipment-rename] alias read failed (save goes on untranslated):', err.message);
  }
  return out;
}

/**
 * The names each division's list holds now: { div: Set of normalised names }.
 * For the Scheduler's keys only, which name every division's machines.
 */
async function loadLiveNames(sql, companyCode) {
  const out = {};
  for (const d of DIVISION_KEYS) out[d] = new Set();
  const keys = DIVISION_KEYS.map(d => `${companyCode}:${DIVISIONS[d].listKey}`);
  const rows = await sql`SELECT key, value FROM app_data WHERE key = ANY(${keys})`;
  for (const row of rows) {
    const d = DIVISION_KEYS.find(x => `${companyCode}:${DIVISIONS[x].listKey}` === row.key);
    const v = row.value && typeof row.value === 'object' && !Array.isArray(row.value) ? row.value : {};
    for (const p of DIVISIONS[d].listPaths) {
      for (const el of Array.isArray(v[p]) ? v[p] : []) {
        const n = typeof el === 'string' ? el : (el && typeof el.name === 'string' ? el.name : '');
        if (n) out[d].add(normName(n));
      }
    }
  }
  return out;
}

// ── The write paths' entry points ────────────────────────────────────────────
// Each reads the aliases once and answers what it was given, renamed — or as
// it was, when nothing was renamed or the aliases could not be read. None of
// them throws: a rename must never be the reason a save fails.

/**
 * A saved app_data value (api/data/[key].js PUT, or a PATCH's fields): old
 * names renamed, and a division's equipment list kept to the register's
 * install (enforceInstall).
 */
async function renameForSave(sql, companyCode, key, value) {
  const plan = aliasPlanForKey(key);
  if (!plan || value == null || typeof value !== 'object') return value;
  let out = value;
  // A Trucking tab's hauls: a generic truck tied on a haul's job is its
  // machine (equipment_job_aliases), before the names are renamed.
  if (plan.kind === 'records' && plan.field === 'truck_type' && TIE_DIVISIONS.includes(plan.division) && Array.isArray(value)) {
    try {
      const jm = (await loadJobAliases(sql, companyCode))[plan.division];
      if (jm) out = translateRecordsByJob(out, jm, 'truck_type', { field: 'project_id' });
    } catch (err) {
      console.error('[equipment-rename] hauls left untied:', key, err.message);
    }
  }
  const tied = out;
  try {
    const aliasMaps = await loadAliasMaps(sql, companyCode);
    if (hasRenames(aliasMaps)) {
      let live = null;
      if (plan.kind === 'schedulerAssignments' || plan.kind === 'schedulerCrews') {
        try { live = await loadLiveNames(sql, companyCode); }
        catch (err) { console.error('[equipment-rename] list read failed (Scheduler renamed by division only):', err.message); }
      }
      out = translateValueForKey(key, out, aliasMaps, live);
    }
  } catch (err) {
    console.error('[equipment-rename] save left untranslated:', key, err.message);
    out = tied;
  }
  if (plan.kind === 'list') {
    try {
      const rule = (await loadInstallRules(sql, companyCode))[plan.division];
      if (rule) out = enforceInstall(out, plan.division, rule);
    } catch (err) {
      console.error('[equipment-rename] list saved as sent (install not read):', key, err.message);
    }
  }
  return out;
}

/**
 * Records naming one machine each in `field`, of one division (daily rows,
 * Trucking tab entries). `job`, where given, is the job they are on — the
 * job id of them all, or { field } the field that holds it on each — and a
 * generic name tied on that job (equipment_job_aliases) becomes its machine
 * first.
 */
async function renameRecords(sql, companyCode, division, records, field, job) {
  if (!DIVISIONS[division] || !Array.isArray(records) || !records.length) return records;
  try {
    const byJob = job != null && job !== '' && TIE_DIVISIONS.includes(division);
    const [maps, jobs] = await Promise.all([
      loadAliasMaps(sql, companyCode),
      byJob ? loadJobAliases(sql, companyCode) : null,
    ]);
    let out = records;
    if (jobs && jobs[division]) out = translateRecordsByJob(out, jobs[division], field, job);
    const map = maps[division];
    if (!map || !Object.keys(map).length) return out;
    return translateRecords(out, map, field);
  } catch (err) {
    console.error('[equipment-rename] records left untranslated:', err.message);
    return records;
  }
}

/** A timesheet entry as normalizeEntryBody gives it: its machines and its truck, by its division. Renamed in place. */
async function renameEntry(sql, companyCode, data) {
  if (!data || !DIVISIONS[data.division]) return data;
  if (!Array.isArray(data.equipment_used) && !data.truck_unit) return data;
  try {
    const byJob = TIE_DIVISIONS.includes(data.division);
    const [maps, jobs] = await Promise.all([
      loadAliasMaps(sql, companyCode),
      byJob ? loadJobAliases(sql, companyCode) : null,
    ]);
    // A generic name tied on the entry's job is its machine (equipment_job_aliases).
    const jm = jobs && jobs[data.division] && jobs[data.division][String(data.job_id == null ? '' : data.job_id)];
    if (jm) {
      if (Array.isArray(data.equipment_used)) data.equipment_used = translateEquipmentUsed(data.equipment_used, jm);
      if (data.truck_unit) data.truck_unit = translateName(data.truck_unit, jm);
    }
    const map = maps[data.division];
    if (!map || !Object.keys(map).length) return data;
    if (Array.isArray(data.equipment_used)) data.equipment_used = translateEquipmentUsed(data.equipment_used, map);
    if (data.truck_unit) data.truck_unit = translateName(data.truck_unit, map);
  } catch (err) {
    console.error('[equipment-rename] entry left untranslated:', err.message);
  }
  return data;
}

/**
 * Split rows (validateSplit's), each naming the machine of the division it
 * posts to: its dest's, or the entry's own. A generic name tied on the job a
 * row posts to (its dest's, or `entryJob`) is its machine first.
 */
async function renameSplitRows(sql, companyCode, rows, entryDivision, entryJob) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  try {
    const [maps, jobs] = await Promise.all([loadAliasMaps(sql, companyCode), loadJobAliases(sql, companyCode)]);
    if (!hasRenames(maps) && !Object.keys(jobs).length) return rows;
    let changed = false;
    const out = rows.map(r => {
      if (!r || typeof r !== 'object' || typeof r.equipment !== 'string' || !r.equipment) return r;
      const dest = r.dest && typeof r.dest === 'object' ? r.dest : null;
      const div = (dest && dest.division) || entryDivision;
      const jobId = dest && dest.job_id != null ? dest.job_id : entryJob;
      const job = jobId == null ? '' : String(jobId);
      const tied = jobs[div] && jobs[div][job] ? translateName(r.equipment, jobs[div][job]) : r.equipment;
      const to = translateName(tied, maps[div]);
      if (to === r.equipment) return r;
      changed = true;
      return { ...r, equipment: to };
    });
    return changed ? out : rows;
  } catch (err) {
    console.error('[equipment-rename] split left untranslated:', err.message);
    return rows;
  }
}

// Which division's map a saved app_data key (without its company prefix) is
// translated by, and how.
function aliasPlanForKey(key) {
  const k = String(key || '');
  if (k === SCHEDULER_ASSIGN_KEY) return { division: null, kind: 'schedulerAssignments' };
  if (k === SCHEDULER_CREWS_KEY) return { division: null, kind: 'schedulerCrews' };
  for (const d of DIVISION_KEYS) {
    const L = DIVISIONS[d];
    if (k === L.listKey) return { division: d, kind: 'list' };
    if (L.inventoryKey && k === L.inventoryKey) return { division: d, kind: 'records', field: 'equipment' };
    if (L.truckingKey && k === L.truckingKey) return { division: d, kind: 'records', field: 'truck_type' };
    if (L.jobPrefix && k.startsWith(L.jobPrefix) && /^[a-zA-Z0-9_-]+$/.test(k.slice(L.jobPrefix.length))) {
      return { division: d, kind: 'job' };
    }
  }
  if (k === 'fct_quarry_daily') return { division: 'quarry', kind: 'records', field: 'equipmentName' };
  return null;
}

/**
 * A saved app_data value with every aliased machine name renamed. Returns the
 * value itself when nothing changed, so a caller can tell (`!==`). `live`
 * (loadLiveNames) is what each division's list holds now, for the Scheduler's
 * keys; without it they are renamed by each booking's own division only.
 */
function translateValueForKey(key, value, aliasMaps, live) {
  const plan = aliasPlanForKey(key);
  if (!plan || !aliasMaps || !hasRenames(aliasMaps)) return value;
  if (plan.kind === 'schedulerAssignments' || plan.kind === 'schedulerCrews') {
    // Without what each division holds now, a name cannot be told apart
    // across divisions: only each booking's own division's aliases apply.
    const sm = live ? schedulerMaps(aliasMaps, live) : { byDiv: aliasMaps, cross: {} };
    return plan.kind === 'schedulerAssignments'
      ? translateSchedulerAssignments(value, sm.byDiv, sm.cross)
      : translateSchedulerCrews(value, sm.cross);
  }
  const map = aliasMaps[plan.division];
  if (!map || !Object.keys(map).length) return value;
  if (plan.kind === 'list') return translateListBlob(value, map);
  if (plan.kind === 'job') return translateJobBlob(value, map);
  if (plan.kind === 'records') return translateRecords(value, map, plan.field);
  return value;
}

// ── Installing the register as each division's list ────────────────────────
// Applying the sheet to a division makes the register its equipment list:
// every machine the sheet puts in that division is on the list, under its new
// name and at its internal rate; a machine the sheet marks Sold or Retired
// comes off; and so does each old name the admin retires — a name on the list
// that no row of the sheet claims, most often a generic "Pickup" or "Lowboy"
// that several machines were entered under before each had its own. Past
// records keep the names they were entered under and their own rates (a daily
// row carries its unit cost), so retiring a name takes it off the pickers and
// changes nothing that was entered.
//
// Which divisions a machine goes on: its home division, every division where
// the sheet gives it a current name or whose list already carries its new
// name, and, when it moves between divisions, every job division.
//
// Every open page saves its whole list, and a tab open since before the
// install still holds the old one. So each division's list is kept to its
// install on every save (enforceInstall, from renameForSave): a register
// machine missing from what a page sends is put back at the register's rate,
// and a retired name is taken off. The install a division is kept to is the
// newest standing (not undone) one that reached it; the names retired are
// those of every standing install. Entries the register put on carry
// `register: true`: Manage Lists shows the name read-only (the sheet is where
// it changes) and lets the division set its own rate (registerEl).

// Register statuses that take a machine out of the fleet (equipment-metrics.js GONE).
const GONE_STATUS = /^(sold|retired)\b/i;

/** The division a Home Division cell names ("Kiewit Mansio", "Turf"), or null (Dust, Trucking). */
function homeDivisionKey(text) {
  const h = normName(text);
  if (!h) return null;
  const label = d => normName(DIVISIONS[d].label);
  const exact = DIVISION_KEYS.find(d => d === h || label(d) === h);
  if (exact) return exact;
  const words = h.split(/[^a-z0-9]+/).filter(Boolean);
  for (const test of [d => words.includes(label(d)), d => words.includes(d)]) {
    const hits = DIVISION_KEYS.filter(test);
    if (hits.length === 1) return hits[0];
  }
  return null;
}

const isGone = r => GONE_STATUS.test(String((r && r.status) || ''));

/**
 * The divisions a register row goes on, of `divisions` (the ones applied).
 * None for a row with no usable new name, or a machine sold or retired.
 */
function installTargets(r, divisions, holding) {
  if (!r || !r.newName || r.tooLong || isGone(r)) return [];
  const nk = normName(r.newName);
  const home = homeDivisionKey(r.homeDivision);
  return DIVISION_KEYS.filter(d => divisions.includes(d) && (
    d === home
    || !!r.current[d]
    || (r.moves && JOB_DIVISIONS.includes(d))
    || !!(holding && holding[d] && holding[d].get(nk) && holding[d].get(nk).onList)));
}

const elName = el => (typeof el === 'string' ? el : (el && typeof el === 'object' && !Array.isArray(el) && typeof el.name === 'string' ? el.name : ''));
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The rate a list entry carries, as a number, or null.
function elRate(el) {
  if (!el || typeof el !== 'object') return null;
  const v = el.unit_cost != null ? el.unit_cost : el.unitCost;
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  return Number.isFinite(n) ? n : null;
}

// A list entry as the register has it: its name, its rate (when the register
// gives one), marked. The entry itself when it is already so.
//
// A rate the division set on its own list (Manage Lists, list-entries.js:
// `own_rate: true`) is the division's: kept through every save and every
// later load of the sheet, with the sheet's rate beside it (`register_rate`,
// null where the sheet gives none) for the page to offer back. Set to the
// sheet's rate again, the entry follows the sheet from then on.
function registerEl(el, m, d) {
  const L = DIVISIONS[d];
  const base = el && typeof el === 'object' && !Array.isArray(el) ? el : null;
  const rates = L.listRates !== false;
  const sheet = m.rate == null ? null : m.rate;
  const own = rates && !!base && base.register === true && base.own_rate === true
    && elRate(base) != null && elRate(base) !== sheet;
  const ok = base && base.name === m.name && base.register === true
    && (own
      ? base.register_rate === sheet
      : (!rates || sheet == null || elRate(base) === sheet) && !('own_rate' in base) && !('register_rate' in base))
    && (!L.listIds || (typeof base.id === 'string' && base.id) || typeof base.id === 'number');
  if (ok) return el;
  const out = base ? { ...base } : {};
  out.name = m.name;
  if (own) out.register_rate = sheet;
  else {
    delete out.own_rate;
    delete out.register_rate;
    if (rates && sheet != null) out.unit_cost = sheet;
  }
  if (L.listIds && !out.id) out.id = m.id;
  out.register = true;
  return out;
}
// A register machine the list does not hold yet.
function newRegisterEl(m, d) {
  const L = DIVISIONS[d];
  if (L.listIds) return { id: m.id, name: m.name, register: true };
  return L.listRates === false ? { name: m.name, register: true } : { name: m.name, unit_cost: m.rate == null ? 0 : m.rate, register: true };
}
// An entry the register does not keep: as it is (its rate too), without the
// marks.
function unmarkedEl(el) {
  if (!el || typeof el !== 'object' || Array.isArray(el) || !('register' in el || 'own_rate' in el || 'register_rate' in el)) return el;
  const out = { ...el };
  delete out.register;
  delete out.own_rate;
  delete out.register_rate;
  return out;
}

// An id for a register machine on a list of { id, name }, from its VIN or name.
function registerId(unitKey, taken) {
  const base = `reg-${String(unitKey).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'unit'}`;
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
  taken.add(id);
  return id;
}

/**
 * One division's list with the sheet installed. Pure: the caller writes it.
 *   value    the list blob as stored (null when there is none)
 *   d        the division
 *   map      the division's renames (normalised old → new)
 *   machines Map(normalised name → { name, rate, id }) the register puts on it
 *   retire   Set of normalised names to take off (after renaming)
 * Answers { after, changed, record } where record is what the batch keeps:
 *   installed  [{ name, rate, id? }]  the rule later saves are kept to
 *   kept       [name]                  names no row claims that the admin
 *                                       kept on (planInstall fills it in)
 *   retired    [{ path, name, as, el }] the entries taken off (el as it was)
 *   added      [name]                   machines the list did not hold
 *   altered    [{ path, as, was, now }] entries changed in place (renamed,
 *                                       re-priced, marked), as they were and are
 */
function installList(value, d, map, machines, retire) {
  const L = DIVISIONS[d];
  const isObj = value && typeof value === 'object' && !Array.isArray(value);
  const v = isObj ? value : {};
  const after = { ...v };
  const record = { installed: [], retired: [], added: [], altered: [] };
  for (const m of machines.values()) record.installed.push(L.listIds ? { name: m.name, rate: m.rate, id: m.id } : { name: m.name, rate: m.rate });
  L.listPaths.forEach((p, pi) => {
    const primary = pi === 0;
    if (!Array.isArray(v[p]) && !primary) return;
    const arr = Array.isArray(v[p]) ? v[p] : [];
    const seen = new Set();
    const next = [];
    for (const el of arr) {
      const name = elName(el);
      if (!name) { next.push(el); continue; }
      const as = translateName(name, map);
      const k = normName(as);
      const m = machines.get(k);
      if (!m && retire.has(k)) { record.retired.push({ path: p, name, as, el }); continue; }
      if (m) {
        if (seen.has(k)) continue; // the same machine twice (an old name and its new one)
        seen.add(k);
      }
      // The old array turf's earliest lists kept (read only when there is no
      // `equipment`) is renamed and pruned, and otherwise left in its shape.
      let now = !primary ? el : m ? registerEl(el, m, d) : unmarkedEl(el);
      const to = m ? m.name : as;
      if (elName(now) !== to) now = typeof now === 'string' ? to : { ...now, name: to };
      if (!sameJson(now, el)) record.altered.push({ path: p, as: elName(now), was: el, now });
      next.push(now);
    }
    if (primary) {
      for (const [k, m] of machines) {
        if (seen.has(k)) continue;
        next.push(newRegisterEl(m, d));
        record.added.push(m.name);
      }
    }
    if (Array.isArray(v[p]) || next.length) after[p] = next;
  });
  return { after, changed: !isObj ? Object.keys(after).length > 0 : !sameJson(after, v), record };
}

/**
 * What applying the sheet does to each division's list.
 *   rows       checkRegister's rows
 *   divisions  the divisions applied
 *   holding    readHolding's holding; lists: its listValues
 *   maps       the renames, cut to the divisions applied
 *   unclaimed  checkRegister's: names on a list that no row claims
 *   keep       { div: [names] } those the admin keeps on the list; for a
 *              division it does not name, those kept the last time (`rules`)
 *   rules      readHolding's: the install each list is kept to now
 * Answers { div: { key, hash, before, after, changed, record, shown } }.
 */
function planInstall(rows, divisions, holding, lists, maps, unclaimed, keep, rules) {
  const out = {};
  const taken = new Set();
  for (const d of divisions) {
    const v = lists && lists[d] ? lists[d].value : null;
    for (const p of DIVISIONS[d].listPaths) for (const el of (v && Array.isArray(v[p]) ? v[p] : [])) if (el && el.id != null) taken.add(String(el.id));
  }
  for (const d of divisions) {
    const L = DIVISIONS[d];
    const held = (holding && holding[d]) || new Map();
    const before = lists && lists[d] ? lists[d].value : null;
    const map = (maps && maps[d]) || {};

    // The machines it carries, and the ids a list of { id, name } knows them by.
    const ids = new Map();
    for (const p of L.listPaths) for (const el of (before && Array.isArray(before[p]) ? before[p] : [])) {
      const n = elName(el);
      if (n && el && el.id != null) ids.set(normName(translateName(n, map)), el.id);
    }
    const machines = new Map();
    for (const r of rows) {
      if (!installTargets(r, [d], holding).length) continue;
      const k = normName(r.newName);
      if (machines.has(k)) continue; // a duplicate new name: a problem the check reports
      const rate = r.internalRate != null && Number.isFinite(r.internalRate) && r.internalRate >= 0 && r.internalRate < 1e7
        ? Math.round(r.internalRate * 10000) / 10000 : null;
      const m = { name: r.newName, rate, sheetRow: r.sheetRow };
      if (L.listIds) m.id = ids.get(k) || registerId(r.vin || `name-${k}`, taken);
      machines.set(k, m);
    }

    // The names it takes off: those no row claims, but the ones kept, and the
    // machines sold or retired.
    const keptBefore = rules && rules[d] && Array.isArray(rules[d].kept) ? rules[d].kept : [];
    const kept = new Set(((keep && Array.isArray(keep[d]) ? keep[d] : keptBefore) || []).map(normName));
    const retire = new Set();
    const offered = [];
    for (const name of (unclaimed && unclaimed[d]) || []) {
      const k = normName(name);
      if (k === INVENTORY_DEFAULT && JOB_DIVISIONS.includes(d)) continue;
      offered.push(name);
      if (!kept.has(k)) retire.add(k);
    }
    const gone = [];
    for (const r of rows) {
      if (!isGone(r) || !r.newName) continue;
      const k = normName(r.newName);
      if (machines.has(k)) continue;
      const on = held.get(k);
      const from = r.current[d] ? held.get(normName(r.current[d])) : null;
      if ((on && on.onList) || (from && from.onList)) gone.push(r.newName);
      retire.add(k);
    }

    const res = installList(before, d, map, machines, retire);
    res.record.kept = offered.filter(n => kept.has(normName(n)));
    const wasOn = new Set();
    for (const p of L.listPaths) for (const el of (before && Array.isArray(before[p]) ? before[p] : [])) {
      const n = elName(el);
      if (n) wasOn.add(normName(translateName(n, map)));
    }
    const priced = [];
    for (const a of res.record.altered) {
      const from = elRate(a.was), to = elRate(a.now);
      if (a.now && a.now.register && to != null && from !== to) priced.push({ name: a.as, from, to });
    }
    // Machines that keep the rate this division set on its own list (registerEl).
    const ownRates = [];
    for (const el of (res.after && Array.isArray(res.after[L.listPaths[0]]) ? res.after[L.listPaths[0]] : [])) {
      if (el && typeof el === 'object' && el.register === true && el.own_rate === true) ownRates.push({ name: el.name, rate: elRate(el), sheet: el.register_rate == null ? null : el.register_rate });
    }
    const counts = name => {
      const e = held.get(normName(name)) || {};
      return { rows: e.rows || 0, hours: Math.round((e.hours || 0) * 100) / 100, entries: e.entries || 0, jobs: e.jobs || 0, planned: (e.planned || 0) + (e.booked || 0), other: e.other || 0 };
    };
    out[d] = {
      key: L.listKey,
      hash: lists && lists[d] ? lists[d].hash : null,
      before,
      after: res.after,
      changed: res.changed,
      record: res.record,
      shown: {
        label: L.label,
        changes: res.changed,
        machines: machines.size,
        added: res.record.added,
        unpriced: [...machines.values()].filter(m => m.rate == null && L.listRates !== false).map(m => m.name),
        rates: priced,
        ownRates,
        offered: offered.map(name => ({ name, kept: kept.has(normName(name)), ...counts(name) })),
        gone,
        alreadyOn: [...machines.keys()].filter(k => wasOn.has(k)).length,
      },
    };
  }
  return out;
}

/**
 * The rule each division's list is kept to, from the `lists` of the standing
 * renames, oldest first: { div: { installed: [{ name, rate, id }], retired:
 * Set, kept: [names] } } — the newest install's machines and kept names, and
 * every standing install's retired names but those it puts back on.
 */
function rulesFromBatches(listsInOrder) {
  const rules = {};
  for (const lists of listsInOrder || []) {
    if (!lists || typeof lists !== 'object') continue;
    for (const d of DIVISION_KEYS) {
      const rec = lists[d];
      if (!rec || !Array.isArray(rec.installed)) continue;
      const rule = rules[d] || (rules[d] = { installed: [], retired: new Set(), kept: [] });
      rule.installed = rec.installed.filter(m => m && typeof m.name === 'string' && m.name);
      rule.kept = Array.isArray(rec.kept) ? rec.kept.filter(n => typeof n === 'string') : [];
      for (const x of Array.isArray(rec.retired) ? rec.retired : []) {
        if (x && typeof x.name === 'string') rule.retired.add(normName(x.name));
        if (x && typeof x.as === 'string') rule.retired.add(normName(x.as));
      }
    }
  }
  for (const d of Object.keys(rules)) for (const m of rules[d].installed) rules[d].retired.delete(normName(m.name));
  return rules;
}

async function loadInstallRules(sql, companyCode) {
  const rows = await sql`
    SELECT lists FROM equipment_rename_batches
    WHERE  company_code = ${companyCode} AND kind = 'rename' AND undone_by IS NULL AND lists IS NOT NULL
    ORDER  BY id`;
  return rulesFromBatches(rows.map(r => r.lists));
}

/**
 * A saved list (a whole blob, or a PATCH's fields) kept to its division's
 * install: retired names off, register machines on, at the register's rates
 * and marked; the mark off anything else. Only the arrays the value holds are
 * touched, and missing machines go back on the first (`equipment`). Returns
 * the value itself when nothing changed.
 */
function enforceInstall(value, d, rule) {
  if (!rule || !DIVISIONS[d] || !value || typeof value !== 'object' || Array.isArray(value)) return value;
  const machines = new Map();
  for (const m of rule.installed) {
    const k = normName(m.name);
    if (k && !machines.has(k)) machines.set(k, { name: m.name, rate: m.rate == null || !Number.isFinite(Number(m.rate)) ? null : Number(m.rate), id: m.id });
  }
  let out = value;
  DIVISIONS[d].listPaths.forEach((p, pi) => {
    if (!Array.isArray(value[p])) return;
    const arr = value[p];
    const seen = new Set();
    const next = [];
    let changed = false;
    for (const el of arr) {
      const name = elName(el);
      if (!name) { next.push(el); continue; }
      const k = normName(name);
      const m = machines.get(k);
      if (!m && rule.retired.has(k)) { changed = true; continue; }
      if (m) {
        if (seen.has(k)) { changed = true; continue; }
        seen.add(k);
      }
      const now = pi > 0 ? el : m ? registerEl(el, m, d) : unmarkedEl(el);
      if (now !== el) changed = true;
      next.push(now);
    }
    if (pi === 0) {
      for (const [k, m] of machines) {
        if (seen.has(k)) continue;
        next.push(newRegisterEl(m.id || !DIVISIONS[d].listIds ? m : { ...m, id: `reg-${k.replace(/[^a-z0-9]+/g, '-')}` }, d));
        changed = true;
      }
    }
    if (changed) {
      if (out === value) out = { ...value };
      out[p] = next;
    }
  });
  return out;
}

/**
 * One division's list with an install taken back, from the list as it stands
 * now (edits made since are kept): the machines it added off, the entries it
 * changed as they were, the rest renamed back, and the entries it took off
 * put back. `record` is the install's (installList), `inv` the division's
 * map turned around (invertMaps). Answers { after, changed }.
 */
function uninstallList(value, d, record, inv) {
  const L = DIVISIONS[d];
  if (!value || typeof value !== 'object' || Array.isArray(value) || !record) return { after: value, changed: false };
  const added = new Set((record.added || []).map(normName));
  const altered = new Map();
  for (const a of record.altered || []) if (a && typeof a.as === 'string') altered.set(`${a.path}|${normName(a.as)}`, a);
  const after = { ...value };
  for (const p of L.listPaths) {
    const retired = (record.retired || []).filter(x => x && x.path === p);
    if (!Array.isArray(value[p]) && !retired.length) continue;
    const arr = Array.isArray(value[p]) ? value[p] : [];
    const seen = new Set();
    const next = [];
    for (const el of arr) {
      const name = elName(el);
      if (!name) { next.push(el); continue; }
      const k = normName(name);
      const a = altered.get(`${p}|${k}`);
      if (!a && added.has(k)) continue;
      let now;
      if (a) now = a.was;
      else {
        const back = translateName(name, inv);
        now = back === name ? el : (typeof el === 'string' ? back : { ...el, name: back });
      }
      const nk = normName(elName(now));
      if (nk && seen.has(nk)) continue;
      if (nk) seen.add(nk);
      next.push(now);
    }
    for (const x of retired) {
      const k = normName(elName(x.el));
      if (!k || seen.has(k)) continue;
      seen.add(k);
      next.push(x.el);
    }
    after[p] = next;
  }
  return { after, changed: !sameJson(after, value) };
}

// ── What the company holds ──────────────────────────────────────────────────

const scoped = (co, key) => `${co}:${key}`;
// A jsonb expression as an array or an object, or empty — so a set-returning
// function over it never meets the wrong type, whatever order the planner
// tests a WHERE clause in.
const asArr = e => `(CASE WHEN jsonb_typeof(${e}) = 'array' THEN ${e} ELSE '[]'::jsonb END)`;
const asObj = e => `(CASE WHEN jsonb_typeof(${e}) = 'object' THEN ${e} ELSE '{}'::jsonb END)`;

/**
 * Every machine name each division holds, with how much hangs off it. One
 * read per place; the preview shows these beside each rename and
 * checkRegister checks the sheet against them. Also the Fuel Admin trucks,
 * for the VIN check, and the newest rename (a rename applies only over the
 * state its preview saw).
 */
async function readHolding(sql, co) {
  const holding = emptyHolding();

  // The lists, kept whole (`listValues`) for the install, with a hash of
  // each as stored: the install writes a list only over the value it read.
  const listKeys = DIVISION_KEYS.map(d => scoped(co, DIVISIONS[d].listKey));
  const lists = await sql`SELECT key, value, md5(value::text) AS h FROM app_data WHERE key = ANY(${listKeys})`;
  const listValues = {};
  for (const d of DIVISION_KEYS) listValues[d] = { value: null, hash: null };
  for (const row of lists) {
    const d = DIVISION_KEYS.find(x => scoped(co, DIVISIONS[x].listKey) === row.key);
    listValues[d] = { value: row.value, hash: row.h };
    const v = row.value && typeof row.value === 'object' && !Array.isArray(row.value) ? row.value : {};
    for (const p of DIVISIONS[d].listPaths) {
      for (const el of Array.isArray(v[p]) ? v[p] : []) {
        const n = typeof el === 'string' ? el : (el && typeof el.name === 'string' ? el.name : '');
        if (n) noteName(holding, d, n, 'onList');
      }
    }
  }

  // Daily cost rows.
  const daily = await sql`
    SELECT division, equipment, COUNT(*)::int AS n, COALESCE(SUM(equip_hours), 0)::float8 AS h
    FROM   daily_tracking
    WHERE  company_code = ${co} AND division = ANY(${JOB_DIVISIONS})
      AND  COALESCE(btrim(equipment), '') <> ''
    GROUP  BY division, equipment
  `;
  for (const r of daily) { noteName(holding, r.division, r.equipment, 'rows', r.n); noteName(holding, r.division, r.equipment, 'hours', r.h); }

  // Timesheets: the machines named, and the truck.
  const named = await sql(`
    SELECT t.division, e.el ->> 'name' AS name, COUNT(*)::int AS n
    FROM   timesheet_entries t, jsonb_array_elements(${asArr('t.equipment_used')}) AS e(el)
    WHERE  t.company_code = $1 AND t.division = ANY($2::text[])
      AND  jsonb_typeof(e.el) = 'object' AND jsonb_typeof(e.el -> 'name') = 'string'
    GROUP  BY t.division, e.el ->> 'name'`, [co, DIVISION_KEYS]);
  for (const r of named) noteName(holding, r.division, r.name, 'entries', r.n);
  const trucks = await sql`
    SELECT division, truck_unit, COUNT(*)::int AS n
    FROM   timesheet_entries
    WHERE  company_code = ${co} AND division = ANY(${DIVISION_KEYS})
      AND  COALESCE(btrim(truck_unit), '') <> ''
    GROUP  BY division, truck_unit
  `;
  for (const r of trucks) noteName(holding, r.division, r.truck_unit, 'entries', r.n);

  for (const d of JOB_DIVISIONS) {
    const L = DIVISIONS[d];
    const prefix = scoped(co, L.jobPrefix);
    // Jobs that assign the machine.
    const assigned = await sql(`
      SELECT x.el #>> '{}' AS name, COUNT(*)::int AS n
      FROM   app_data a, jsonb_array_elements(${asArr(`a.value -> 'assigned_equipment'`)}) AS x(el)
      WHERE  left(a.key, length($1)) = $1 AND jsonb_typeof(x.el) = 'string'
      GROUP  BY x.el #>> '{}'`, [prefix]);
    for (const r of assigned) noteName(holding, d, r.name, 'jobs', r.n);
    // Days the Projection Planner puts it on (its equipment, and the machine
    // a crew member runs).
    const planned = await sql(`
      SELECT n.nm AS name, COUNT(*)::int AS n
      FROM   app_data a,
             jsonb_each(${asObj(`a.value -> 'ppSchedule'`)}) AS b(bk, bv),
             jsonb_each(${asObj('b.bv')}) AS d(dk, dv),
             LATERAL (
               SELECT x #>> '{}' AS nm FROM jsonb_array_elements(${asArr(`d.dv -> 'equipment'`)}) x WHERE jsonb_typeof(x) = 'string'
               UNION ALL
               SELECT c.cv #>> '{}' FROM jsonb_each(${asObj(`d.dv -> 'crew'`)}) c(ck, cv) WHERE jsonb_typeof(c.cv) = 'string'
             ) n
      WHERE  left(a.key, length($1)) = $1 AND jsonb_typeof(a.value) = 'object'
      GROUP  BY n.nm`, [prefix]);
    for (const r of planned) noteName(holding, d, r.name, 'planned', r.n);
    // Inventory entries, and the Trucking tab's.
    for (const [key, field] of [[L.inventoryKey, 'equipment'], [L.truckingKey, 'truck_type']]) {
      const recs = await sql(`
        SELECT e.el ->> $2 AS name, COUNT(*)::int AS n
        FROM   app_data a, jsonb_array_elements(${asArr('a.value')}) AS e(el)
        WHERE  a.key = $1 AND jsonb_typeof(e.el) = 'object' AND COALESCE(btrim(e.el ->> $2), '') <> ''
        GROUP  BY e.el ->> $2`, [scoped(co, key), field]);
      for (const r of recs) noteName(holding, d, r.name, 'other', r.n);
    }
  }

  // Scheduler bookings, under the booking's division.
  const booked = await sql(`
    SELECT e.el ->> 'division' AS division, e.el ->> 'resource' AS name, COUNT(*)::int AS n
    FROM   app_data a,
           jsonb_each(${asObj(`a.value -> 'assignments'`)}) AS d(dk, dv),
           jsonb_array_elements(${asArr('d.dv')}) AS e(el)
    WHERE  a.key = $1 AND jsonb_typeof(e.el) = 'object' AND e.el ->> 'kind' = 'equip'
    GROUP  BY e.el ->> 'division', e.el ->> 'resource'`, [scoped(co, SCHEDULER_ASSIGN_KEY)]);
  for (const r of booked) if (DIVISIONS[r.division]) noteName(holding, r.division, r.name, 'booked', r.n);

  // The old names each division has retired.
  const aliased = {};
  for (const d of DIVISION_KEYS) aliased[d] = new Set();
  const aliasRows = await sql`SELECT division, old_norm FROM equipment_aliases WHERE company_code = ${co}`;
  for (const r of aliasRows) if (aliased[r.division]) aliased[r.division].add(r.old_norm);

  // The quarry's days.
  const qd = await sql(`
    SELECT e.el ->> 'equipmentName' AS name, COUNT(*)::int AS n
    FROM   app_data a, jsonb_array_elements(${asArr('a.value')}) AS e(el)
    WHERE  a.key = $1 AND jsonb_typeof(e.el) = 'object' AND COALESCE(btrim(e.el ->> 'equipmentName'), '') <> ''
    GROUP  BY e.el ->> 'equipmentName'`, [scoped(co, 'fct_quarry_daily')]);
  for (const r of qd) noteName(holding, 'quarry', r.name, 'other', r.n);

  const fuel = await sql`SELECT truck_number, vin FROM fuel_vehicles WHERE company_code = ${co}`;
  const fuelTrucks = new Map(fuel.map(r => [String(r.truck_number), String(r.vin || '').trim().toUpperCase()]));

  const lastBatch = await sql`SELECT MAX(id)::text AS id FROM equipment_rename_batches WHERE company_code = ${co}`;

  // The register's machines by VIN, under the name each was last given.
  const units = await sql`SELECT unit_key, name FROM equipment_units WHERE company_code = ${co} AND vin IS NOT NULL`;
  const unitNames = new Map(units.map(u => [String(u.unit_key), String(u.name)]));

  // The install each division's list is kept to now.
  const rules = rulesFromBatches((await sql`
    SELECT lists FROM equipment_rename_batches
    WHERE  company_code = ${co} AND kind = 'rename' AND undone_by IS NULL AND lists IS NOT NULL
    ORDER  BY id`).map(r => r.lists));

  return {
    holding, aliased, fuelTrucks, listValues, unitNames, rules,
    lastBatchId: lastBatch[0] && lastBatch[0].id != null ? String(lastBatch[0].id) : null,
  };
}

/**
 * What the sheet says about the Fuel Admin trucks. A truck number the sheet
 * gives is matched to Fuel Admin's truck, and the VIN goes onto it when Fuel
 * Admin has none. A different VIN already there is left alone and said: one
 * of the two is wrong, and nothing here can tell which.
 */
function checkFuelTrucks(rows, fuelTrucks) {
  const warnings = [];
  const fills = [];
  const seen = new Map();
  for (const r of rows) {
    if (!r.fuelTruck) continue;
    const where = `Row ${r.sheetRow}${r.newName ? ` (${r.newName})` : ''}`;
    if (!/^\d{1,9}$/.test(r.fuelTruck)) {
      warnings.push({ row: r.sheetRow, message: `${where}: Fuel Admin truck numbers are whole numbers, not "${r.fuelTruck}".` });
      continue;
    }
    const t = String(Number(r.fuelTruck));
    if (seen.has(t)) {
      warnings.push({ row: r.sheetRow, message: `${where}: Fuel Admin truck #${t} is also on row ${seen.get(t)}. Its VIN is left as it is.` });
      const i = fills.findIndex(f => f.truck === t);
      if (i >= 0) fills.splice(i, 1);
      continue;
    }
    seen.set(t, r.sheetRow);
    if (!fuelTrucks.has(t)) {
      warnings.push({ row: r.sheetRow, message: `${where}: Fuel Admin has no truck #${t}.` });
      continue;
    }
    const have = fuelTrucks.get(t);
    if (!r.vin) continue;
    if (!have) fills.push({ truck: t, vin: r.vin });
    else if (have !== r.vin) warnings.push({ row: r.sheetRow, message: `${where}: Fuel Admin's truck #${t} has VIN ${have}, not ${r.vin}. Left as it is.` });
  }
  return { warnings, fills };
}

// ── The rename, as SQL ──────────────────────────────────────────────────────
// Each place is renamed by one UPDATE, entirely in SQL, which answers how many
// records it changed. Before it runs, what it is about to change is copied
// into equipment_rename_backup under the rename's batch: whole records for a
// JSON blob, the renamed columns for a table row. All of it is one
// transaction, so the copy and the change land together or not at all.
//
// The copy is what to restore from if a rename ever has to be taken back by
// hand. Undo does not use it: undo renames back (invertMaps), which keeps
// every edit made since; laying the copy back would lose them.

const N = sqlNorm;   // shorthand inside the statements below

// An expression that stops the transaction with `why` in its error. A
// non-interactive transaction cannot RAISE, so it fails a cast instead. The
// text carries clock_timestamp() because Postgres folds a constant expression
// while it plans, inside a CASE branch that never runs too: a plain
// CAST('...' AS int) failed every time.
const refuse = why => `CAST(('equipment-rename: ${why} at ' || clock_timestamp()::text) AS int)`;
const BATCH_ID = `currval(pg_get_serial_sequence('equipment_rename_batches', 'id'))`;

// The renamed element in SQL, or NULL when the map does not rename it.
//   el      the element (jsonb)
//   M       the map (a jsonb expression)
//   field   for objects: the field that holds the name
function renamedEl(el, M, opts) {
  const o = opts || {};
  const f = o.field || 'name';
  const parts = [];
  if (!o.objectsOnly) {
    parts.push(`WHEN jsonb_typeof(${el}) = 'string' AND ${M} ? ${N(`${el} #>> '{}'`)}
        THEN to_jsonb(${M} ->> ${N(`${el} #>> '{}'`)})`);
  }
  if (!o.stringsOnly) {
    parts.push(`WHEN jsonb_typeof(${el}) = 'object' AND jsonb_typeof(${el} -> '${f}') = 'string'
             ${o.objectWhen ? `AND ${o.objectWhen(el)}` : ''} AND ${M} ? ${N(`${el} ->> '${f}'`)}
        THEN jsonb_set(${el}, '{${f}}', to_jsonb(${M} ->> ${N(`${el} ->> '${f}'`)}))`);
  }
  return `CASE ${parts.join('\n      ')} END`;
}
// The array at `arr` with each element the map names renamed; order kept.
function renamedArray(arr, M, opts) {
  return `(SELECT COALESCE(jsonb_agg(COALESCE(${renamedEl('e.el', M, opts)}, e.el) ORDER BY e.ord), '[]'::jsonb)
    FROM jsonb_array_elements(${asArr(arr)}) WITH ORDINALITY AS e(el, ord))`;
}
// Whether any element of the array at `arr` would be renamed.
function arrayHasName(arr, M, opts) {
  return `EXISTS (SELECT 1 FROM jsonb_array_elements(${asArr(arr)}) AS x(el) WHERE ${renamedEl('x.el', M, opts)} IS NOT NULL)`;
}

/**
 * One place renamed: its backup, then its UPDATE.
 *   table, alias  the table updated
 *   source        what the backup rows are filed under
 *   rowKey        the record's key in SQL (copied as text)
 *   before        what is copied, as a jsonb expression over the record
 *   set, where    the UPDATE's SET and WHERE (alias in scope)
 *   withMap       join m(k, v): the map in parameter `mapParam`, as rows
 *   params        the statement's parameters; the company code and source
 *                 are added after them for the backup
 */
function placeStatements(co, s) {
  const p = s.params;
  const coP = `$${p.length + 1}`;
  const srcP = `$${p.length + 2}`;
  // `withSql`: the CTEs the statement reads (an `m` of its own making, say);
  // `from`: what the UPDATE joins (`m`, a backup table...).
  const withM = s.withSql || (s.withMap ? `m AS (SELECT key AS k, value AS v FROM jsonb_each_text(${s.mapParam}::jsonb))` : '');
  const from = s.from || (s.withMap ? 'm' : '');
  return [
    {
      label: `${s.label}.backup`,
      text: `
        ${withM ? `WITH ${withM}` : ''}
        INSERT INTO equipment_rename_backup (batch_id, company_code, source, row_key, before)
        SELECT ${BATCH_ID}, ${coP}::text, ${srcP}::text, (${s.rowKey})::text, ${s.before}
        FROM   ${s.table} ${s.alias}${from ? `, ${from}` : ''}
        WHERE  ${s.where}
        ON CONFLICT (batch_id, source, row_key) DO NOTHING`,
      params: [...p, co, s.source],
    },
    {
      label: s.label,
      text: `
        WITH ${withM ? `${withM},` : ''}
        u AS (UPDATE ${s.table} ${s.alias} SET ${s.set}${from ? ` FROM ${from}` : ''} WHERE ${s.where} RETURNING 1)
        SELECT COUNT(*)::int AS n FROM u`,
      params: p,
    },
  ];
}

// A JSON blob in app_data with the array at value -> path renamed (no path:
// the value is the array). `prefix` renames every record whose key starts
// with `key`. The backup copies the whole value.
function blobStatements(co, label, key, path, map, opts) {
  const o = opts || {};
  const arr = path ? `a.value -> '${path}'` : 'a.value';
  const renamed = renamedArray(arr, '$2::jsonb', o);
  return placeStatements(co, {
    label, table: 'app_data', alias: 'a', source: 'app_data', rowKey: 'a.key', before: 'a.value',
    set: path ? `value = jsonb_set(a.value, '{${path}}', ${renamed}), updated_at = NOW()`
              : `value = ${renamed}, updated_at = NOW()`,
    where: `${o.prefix ? 'left(a.key, length($1)) = $1' : 'a.key = $1'}
            AND jsonb_typeof(a.value) = '${path ? 'object' : 'array'}'
            ${path ? `AND jsonb_typeof(${arr}) = 'array'` : ''}
            AND ${arrayHasName(arr, '$2::jsonb', o)}`,
    params: [key, JSON.stringify(map)],
  });
}

// The Projection Planner of every job record of a division, renamed.
function plannerStatements(co, d, map) {
  const M = '$2::jsonb';
  const crewRenamed = dv => `(SELECT COALESCE(jsonb_object_agg(c.ck, CASE
        WHEN jsonb_typeof(c.cv) = 'string' AND ${M} ? ${N(`c.cv #>> '{}'`)} THEN to_jsonb(${M} ->> ${N(`c.cv #>> '{}'`)})
        ELSE c.cv END), '{}'::jsonb)
      FROM jsonb_each(${asObj(`${dv} -> 'crew'`)}) AS c(ck, cv))`;
  const dayRenamed = dv => `CASE WHEN jsonb_typeof(${dv}) <> 'object' THEN ${dv} ELSE ${dv}
      || CASE WHEN jsonb_typeof(${dv} -> 'equipment') = 'array'
              THEN jsonb_build_object('equipment', ${renamedArray(`${dv} -> 'equipment'`, M, { stringsOnly: true })})
              ELSE '{}'::jsonb END
      || CASE WHEN jsonb_typeof(${dv} -> 'crew') = 'object'
              THEN jsonb_build_object('crew', ${crewRenamed(dv)}) ELSE '{}'::jsonb END
    END`;
  const planRenamed = `(SELECT COALESCE(jsonb_object_agg(b.bk, CASE WHEN jsonb_typeof(b.bv) <> 'object' THEN b.bv ELSE
        (SELECT COALESCE(jsonb_object_agg(dd.dk, ${dayRenamed('dd.dv')}), '{}'::jsonb) FROM jsonb_each(b.bv) AS dd(dk, dv))
      END), '{}'::jsonb)
    FROM jsonb_each(${asObj(`a.value -> 'ppSchedule'`)}) AS b(bk, bv))`;
  const mentions = `EXISTS (
      SELECT 1
      FROM   jsonb_each(${asObj(`a.value -> 'ppSchedule'`)}) AS b(bk, bv),
             jsonb_each(${asObj('b.bv')}) AS dd(dk, dv),
             LATERAL (
               SELECT x #>> '{}' AS nm FROM jsonb_array_elements(${asArr(`dd.dv -> 'equipment'`)}) x WHERE jsonb_typeof(x) = 'string'
               UNION ALL
               SELECT c.cv #>> '{}' FROM jsonb_each(${asObj(`dd.dv -> 'crew'`)}) c(ck, cv) WHERE jsonb_typeof(c.cv) = 'string'
             ) n
      WHERE  ${M} ? ${N('n.nm')})`;
  return placeStatements(co, {
    label: `${d}.planner`, table: 'app_data', alias: 'a', source: 'app_data', rowKey: 'a.key', before: 'a.value',
    set: `value = jsonb_set(a.value, '{ppSchedule}', ${planRenamed}), updated_at = NOW()`,
    where: `left(a.key, length($1)) = $1 AND jsonb_typeof(a.value) = 'object'
            AND jsonb_typeof(a.value -> 'ppSchedule') = 'object' AND ${mentions}`,
    params: [scoped(co, DIVISIONS[d].jobPrefix), JSON.stringify(map)],
  });
}

// The Scheduler's bookings and saved crews, by schedulerMaps.
function schedulerStatements(co, maps, held) {
  const { byDiv, cross } = schedulerMaps(maps, held);
  const to = el => `(CASE WHEN $2::jsonb ? (${el} ->> 'division')
                          THEN $2::jsonb -> (${el} ->> 'division') ->> ${N(`${el} ->> 'resource'`)}
                          ELSE $3::jsonb ->> ${N(`${el} ->> 'resource'`)} END)`;
  const isEquip = el => `jsonb_typeof(${el}) = 'object' AND ${el} ->> 'kind' = 'equip' AND jsonb_typeof(${el} -> 'resource') = 'string'`;
  const bookings = `(SELECT COALESCE(jsonb_object_agg(d.dk, CASE WHEN jsonb_typeof(d.dv) <> 'array' THEN d.dv ELSE
        (SELECT COALESCE(jsonb_agg(CASE WHEN ${isEquip('e.el')} AND ${to('e.el')} IS NOT NULL
                 THEN jsonb_set(e.el, '{resource}', to_jsonb(${to('e.el')})) ELSE e.el END ORDER BY e.ord), '[]'::jsonb)
         FROM jsonb_array_elements(d.dv) WITH ORDINALITY AS e(el, ord))
      END), '{}'::jsonb)
    FROM jsonb_each(${asObj(`a.value -> 'assignments'`)}) AS d(dk, dv))`;
  const out = [];
  out.push(...placeStatements(co, {
    label: 'scheduler.bookings', table: 'app_data', alias: 'a', source: 'app_data', rowKey: 'a.key', before: 'a.value',
    set: `value = jsonb_set(a.value, '{assignments}', ${bookings}), updated_at = NOW()`,
    where: `a.key = $1 AND jsonb_typeof(a.value) = 'object' AND jsonb_typeof(a.value -> 'assignments') = 'object'
            AND EXISTS (SELECT 1 FROM jsonb_each(${asObj(`a.value -> 'assignments'`)}) AS d(dk, dv),
                                      jsonb_array_elements(${asArr('d.dv')}) AS e(el)
                        WHERE ${isEquip('e.el')} AND ${to('e.el')} IS NOT NULL AND ${to('e.el')} <> (e.el ->> 'resource'))`,
    params: [scoped(co, SCHEDULER_ASSIGN_KEY), JSON.stringify(byDiv), JSON.stringify(cross)],
  }));
  if (Object.keys(cross).length) {
    const member = `CASE WHEN jsonb_typeof(m.el) = 'object' AND m.el ->> 'kind' = 'equip' AND jsonb_typeof(m.el -> 'name') = 'string'
                          AND $2::jsonb ? ${N(`m.el ->> 'name'`)}
                     THEN jsonb_set(m.el, '{name}', to_jsonb($2::jsonb ->> ${N(`m.el ->> 'name'`)})) ELSE m.el END`;
    const crews = `(SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(c.el) = 'object' AND jsonb_typeof(c.el -> 'members') = 'array'
          THEN jsonb_set(c.el, '{members}', (SELECT COALESCE(jsonb_agg(${member} ORDER BY m.ord), '[]'::jsonb)
                                             FROM jsonb_array_elements(c.el -> 'members') WITH ORDINALITY AS m(el, ord)))
          ELSE c.el END ORDER BY c.ord), '[]'::jsonb)
      FROM jsonb_array_elements(${asArr(`a.value -> 'crews'`)}) WITH ORDINALITY AS c(el, ord))`;
    out.push(...placeStatements(co, {
      label: 'scheduler.crews', table: 'app_data', alias: 'a', source: 'app_data', rowKey: 'a.key', before: 'a.value',
      set: `value = jsonb_set(a.value, '{crews}', ${crews}), updated_at = NOW()`,
      where: `a.key = $1 AND jsonb_typeof(a.value) = 'object' AND jsonb_typeof(a.value -> 'crews') = 'array'
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(${asArr(`a.value -> 'crews'`)}) AS c(el),
                                        jsonb_array_elements(${asArr(`c.el -> 'members'`)}) AS m(el)
                          WHERE jsonb_typeof(m.el) = 'object' AND m.el ->> 'kind' = 'equip'
                            AND jsonb_typeof(m.el -> 'name') = 'string' AND $2::jsonb ? ${N(`m.el ->> 'name'`)})`,
      params: [scoped(co, SCHEDULER_CREWS_KEY), JSON.stringify(cross)],
    }));
  }
  return out;
}

// A division's list written whole, as the install (or its undo) worked it
// out, over the value it was worked out from: `hash` is md5 of the stored
// text when it was read (null: there was none). A save that landed in between
// stops the whole pass, to be checked again.
function listWriteStatements(co, d, w) {
  const key = scoped(co, DIVISIONS[d].listKey);
  const changedSince = refuse('a list changed since it was checked');
  const out = [{
    label: `${d}.list.backup`,
    text: `
      INSERT INTO equipment_rename_backup (batch_id, company_code, source, row_key, before)
      SELECT ${BATCH_ID}, $2::text, 'app_data', a.key, a.value FROM app_data a WHERE a.key = $1
      ON CONFLICT (batch_id, source, row_key) DO NOTHING`,
    params: [key, co],
  }];
  out.push(w.hash == null ? {
    label: `${d}.list`,
    text: `
      WITH u AS (INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
                 ON CONFLICT (key) DO NOTHING RETURNING 1)
      SELECT CASE WHEN COUNT(*) = 1 THEN 1 ELSE ${changedSince} END AS n FROM u`,
    params: [key, JSON.stringify(w.after)],
  } : {
    label: `${d}.list`,
    text: `
      WITH u AS (UPDATE app_data SET value = $2::jsonb, updated_at = NOW()
                 WHERE key = $1 AND md5(value::text) = $3 RETURNING 1)
      SELECT CASE WHEN COUNT(*) = 1 THEN 1 ELSE ${changedSince} END AS n FROM u`,
    params: [key, JSON.stringify(w.after), w.hash],
  });
  return out;
}

// The tables that mirror a list, made to follow the list just written, as a
// save of it would (sync-normalized.js): Turf's equipment_list, which the
// Timesheet picker reads (syncLists), and quarry_equipment (syncQuarryLists).
// Every row is copied first.
function mirrorStatements(co, d, after) {
  const v = after && typeof after === 'object' && !Array.isArray(after) ? after : {};
  if (d === 'turf') {
    const arr = Array.isArray(v.equipment) ? v.equipment : (Array.isArray(v.equipmentList) ? v.equipmentList : []);
    const items = [];
    const seen = new Set();
    arr.forEach((el, i) => {
      const name = elName(el);
      if (!name || seen.has(name)) return;
      seen.add(name);
      const uc = elRate(el);
      items.push({ name, uc: uc == null ? 0 : uc, ord: i });
    });
    const out = [{
      label: 'turf.equipment_list.backup',
      text: `
        INSERT INTO equipment_rename_backup (batch_id, company_code, source, row_key, before)
        SELECT ${BATCH_ID}, $1::text, 'equipment_list', l.id::text,
               jsonb_build_object('name', l.name, 'active', l.active, 'unit_cost', l.unit_cost, 'sort_order', l.sort_order)
        FROM   equipment_list l WHERE l.company_code = $1
        ON CONFLICT (batch_id, source, row_key) DO NOTHING`,
      params: [co],
    }];
    if (!items.length) return out;
    if (Array.isArray(v.equipment)) {
      out.push({
        label: 'turf.equipment_list.off',
        text: `
          WITH u AS (UPDATE equipment_list SET active = FALSE, updated_at = NOW()
                     WHERE company_code = $1 AND active AND NOT (name = ANY($2::text[])) RETURNING 1)
          SELECT COUNT(*)::int AS n FROM u`,
        params: [co, items.map(x => x.name)],
      });
    }
    out.push({
      label: 'turf.equipment_list.on',
      text: `
        WITH s AS (SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(name text, uc numeric, ord int)),
        u AS (
          INSERT INTO equipment_list (company_code, name, unit_cost, sort_order, active, updated_at)
          SELECT $1, name, uc, ord, TRUE, NOW() FROM s
          ON CONFLICT (company_code, name) WHERE company_code IS NOT NULL DO UPDATE SET
            unit_cost = EXCLUDED.unit_cost, sort_order = EXCLUDED.sort_order, active = TRUE, updated_at = NOW()
          WHERE equipment_list.unit_cost IS DISTINCT FROM EXCLUDED.unit_cost
             OR equipment_list.sort_order IS DISTINCT FROM EXCLUDED.sort_order
             OR NOT equipment_list.active
          RETURNING 1)
        SELECT COUNT(*)::int AS n FROM u`,
      params: [co, JSON.stringify(items)],
    });
    return out;
  }
  if (DIVISIONS[d] && DIVISIONS[d].listIds && d === 'quarry') {
    const items = [];
    const seen = new Set();
    (Array.isArray(v.equipment) ? v.equipment : []).forEach((el, i) => {
      if (!el || typeof el !== 'object' || el.id == null || el.id === '' || !elName(el)) return;
      const id = String(el.id);
      if (seen.has(id)) return;
      seen.add(id);
      items.push({ id, name: elName(el), ord: i });
    });
    const out = [{
      label: 'quarry.equipment_table.backup',
      text: `
        INSERT INTO equipment_rename_backup (batch_id, company_code, source, row_key, before)
        SELECT ${BATCH_ID}, $1::text, 'quarry_equipment', q.id,
               jsonb_build_object('id', q.id, 'name', q.name, 'sort_order', q.sort_order)
        FROM   quarry_equipment q WHERE q.company_code = $1
        ON CONFLICT (batch_id, source, row_key) DO NOTHING`,
      params: [co],
    }];
    if (!items.length) return out;
    out.push({
      label: 'quarry.equipment_table.off',
      text: `
        WITH u AS (DELETE FROM quarry_equipment WHERE company_code = $1 AND id <> ALL($2::text[]) RETURNING 1)
        SELECT COUNT(*)::int AS n FROM u`,
      params: [co, items.map(x => x.id)],
    });
    out.push({
      label: 'quarry.equipment_table.on',
      text: `
        WITH s AS (SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(id text, name text, ord int)),
        u AS (
          INSERT INTO quarry_equipment (id, company_code, name, sort_order, updated_at)
          SELECT id, $1, name, ord, NOW() FROM s
          ON CONFLICT (company_code, id) DO UPDATE SET name = EXCLUDED.name, sort_order = EXCLUDED.sort_order, updated_at = NOW()
          WHERE quarry_equipment.name IS DISTINCT FROM EXCLUDED.name OR quarry_equipment.sort_order IS DISTINCT FROM EXCLUDED.sort_order
          RETURNING 1)
        SELECT COUNT(*)::int AS n FROM u`,
      params: [co, JSON.stringify(items)],
    });
    return out;
  }
  return [];
}

/**
 * Every statement of one rename, in order. `maps` is checkRegister's, cut to
 * the divisions being renamed (mapsFor); opts:
 *   kind, undoes        'rename', or 'undo' with the batch it takes back
 *   divisions           the divisions renamed, for the record
 *   originals           the old names as the sheet spelled them
 *   expectLastBatchId   the newest batch the preview saw (null for none)
 *   appliedBy           who, for the record
 *   units               the register rows to store (unitsFromRows)
 *   fuelFills           [{ truck, vin }] for Fuel Admin trucks with no VIN
 *   now                 the stamp open job pages see
 *   held                what each division held before (heldForScheduler),
 *                       for the Scheduler (schedulerMaps)
 *   listWrites          { div: { hash, after, changed } } each division's list
 *                       as the install (or its undo) worked it out; written
 *                       whole in place of renaming it, with the tables that
 *                       mirror it
 *   listRecords         { div: installList's record } kept with the batch: the
 *                       rule later saves of each list are kept to
 * The statement labelled 'batch' answers the new batch's id.
 */
function buildApplyStatements(co, maps, opts) {
  const o = opts || {};
  const stmts = [];
  const mapJson = d => JSON.stringify(maps[d] || {});
  const has = d => !!(maps[d] && Object.keys(maps[d]).length);

  // One rename at a time per company, and none over a rename that landed
  // after the sheet was checked: the checks were made against what it saw.
  stmts.push(...lockStatements(co, o.expectLastBatchId));
  stmts.push({
    label: 'batch',
    text: `INSERT INTO equipment_rename_batches (company_code, kind, divisions, maps, originals, undoes, applied_by, lists)
           VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6::bigint, $7, $8::jsonb) RETURNING id::text AS n`,
    params: [co, o.kind || 'rename', JSON.stringify(o.divisions || DIVISION_KEYS.filter(has)),
             JSON.stringify(maps), JSON.stringify(o.originals || {}),
             o.undoes == null ? null : String(o.undoes), o.appliedBy || null,
             o.listRecords && Object.keys(o.listRecords).length ? JSON.stringify(o.listRecords) : null],
  });

  // The lists the install reaches, written whole, and what mirrors them.
  const writes = o.listWrites || {};
  const installed = d => Object.prototype.hasOwnProperty.call(writes, d);
  for (const d of DIVISION_KEYS) {
    if (!installed(d)) continue;
    if (writes[d].changed) stmts.push(...listWriteStatements(co, d, writes[d]));
    stmts.push(...mirrorStatements(co, d, writes[d].after));
  }

  for (const d of JOB_DIVISIONS) {
    if (!has(d)) continue;
    const L = DIVISIONS[d];
    if (!installed(d)) for (const p of L.listPaths) stmts.push(...blobStatements(co, `${d}.list.${p}`, scoped(co, L.listKey), p, maps[d]));

    if (d === 'turf' && !installed(d)) {
      // The Timesheet picker reads turf's machines from equipment_list. The
      // old names go off it and the new ones come on, priced from the list
      // just renamed. Names, not ids: nothing keeps an equipment_list id.
      stmts.push(...placeStatements(co, {
        label: 'turf.equipment_list.off', table: 'equipment_list', alias: 'l', source: 'equipment_list',
        rowKey: 'l.id', before: `jsonb_build_object('name', l.name, 'active', l.active)`,
        set: 'active = FALSE, updated_at = NOW()',
        where: `l.company_code = $1 AND l.active AND ${N('l.name')} = ANY($2::text[])
                AND NOT EXISTS (
                  SELECT 1 FROM app_data a2, jsonb_array_elements(${asArr(`a2.value -> 'equipment'`)}) e(el)
                  WHERE a2.key = $3
                    AND ${N(`CASE WHEN jsonb_typeof(e.el) = 'string' THEN e.el #>> '{}' ELSE e.el ->> 'name' END`)} = ${N('l.name')})`,
        params: [co, Object.keys(maps[d]), scoped(co, L.listKey)],
      }));
      stmts.push({
        label: 'turf.equipment_list.on',
        text: `
          WITH s AS (
            SELECT DISTINCT ON (${N('nm')}) nm, uc, ord FROM (
              SELECT btrim(CASE WHEN jsonb_typeof(e.el) = 'string' THEN e.el #>> '{}' ELSE e.el ->> 'name' END) AS nm,
                     CASE WHEN jsonb_typeof(e.el) = 'object'
                           AND COALESCE(e.el ->> 'unit_cost', e.el ->> 'unitCost') ~ '^\\s*-?[0-9]{1,10}(\\.[0-9]{1,6})?\\s*$'
                          THEN btrim(COALESCE(e.el ->> 'unit_cost', e.el ->> 'unitCost'))::numeric ELSE 0 END AS uc,
                     (e.ord - 1)::int AS ord
              FROM   app_data a, jsonb_array_elements(${asArr(`a.value -> 'equipment'`)}) WITH ORDINALITY AS e(el, ord)
              WHERE  a.key = $2
            ) x
            WHERE nm IS NOT NULL AND nm <> '' AND ${N('nm')} = ANY($3::text[])
            ORDER BY ${N('nm')}, ord),
          u AS (
            INSERT INTO equipment_list (company_code, name, unit_cost, sort_order, active, updated_at)
            SELECT $1, nm, uc, ord, TRUE, NOW() FROM s
            ON CONFLICT (company_code, name) WHERE company_code IS NOT NULL DO UPDATE SET
              unit_cost = EXCLUDED.unit_cost, sort_order = EXCLUDED.sort_order, active = TRUE, updated_at = NOW()
            RETURNING 1)
          SELECT COUNT(*)::int AS n FROM u`,
        params: [co, scoped(co, L.listKey), Object.values(maps[d]).map(normName)],
      });
    }
    if (d === 'turf') {
      // The projects mirror holds Turf's jobs only (syncProjects).
      stmts.push(...placeStatements(co, {
        label: 'turf.projects', table: 'projects', alias: 'p', source: 'projects.assigned_equipment',
        rowKey: 'p.id', before: `jsonb_build_object('assigned_equipment', p.assigned_equipment)`,
        set: `assigned_equipment = ${renamedArray('p.assigned_equipment', '$2::jsonb', { stringsOnly: true })}`,
        where: `p.company_code = $1 AND jsonb_typeof(p.assigned_equipment) = 'array'
                AND ${arrayHasName('p.assigned_equipment', '$2::jsonb', { stringsOnly: true })}`,
        params: [co, mapJson(d)],
      }));
    }

    stmts.push(...placeStatements(co, {
      label: `${d}.daily_rows`, table: 'daily_tracking', alias: 't', source: 'daily_tracking.equipment',
      rowKey: 't.id', before: `jsonb_build_object('equipment', t.equipment)`,
      set: 'equipment = m.v, updated_at = NOW()',
      where: `t.company_code = $1 AND t.division = $2 AND ${N('t.equipment')} = m.k`,
      withMap: true, mapParam: '$3', params: [co, d, mapJson(d)],
    }));

    // Jobs: their assigned equipment and their Projection Planner.
    stmts.push(...blobStatements(co, `${d}.jobs`, scoped(co, L.jobPrefix), 'assigned_equipment', maps[d],
      { stringsOnly: true, prefix: true }));
    stmts.push(...plannerStatements(co, d, maps[d]));

    // The Inventory tab, and the Trucking tab with its mirror table.
    stmts.push(...blobStatements(co, `${d}.inventory`, scoped(co, L.inventoryKey), null, maps[d],
      { objectsOnly: true, field: 'equipment' }));
    stmts.push(...blobStatements(co, `${d}.trucking_tab`, scoped(co, L.truckingKey), null, maps[d],
      { objectsOnly: true, field: 'truck_type' }));
    stmts.push(...placeStatements(co, {
      label: `${d}.trucking_table`, table: 'trucking_entries', alias: 't', source: 'trucking_entries.truck_type',
      rowKey: 't.id', before: `jsonb_build_object('truck_type', t.truck_type)`,
      set: 'truck_type = m.v, updated_at = NOW()',
      where: `t.company_code = $1 AND t.division = $2 AND ${N('t.truck_type')} = m.k`,
      withMap: true, mapParam: '$3', params: [co, d, mapJson(d)],
    }));
  }

  // Timesheets, in every division the rename reaches: the machines named on
  // the entry, its truck, and the split rows payroll keeps on it.
  for (const d of DIVISION_KEYS) {
    if (!has(d)) continue;
    stmts.push(...placeStatements(co, {
      label: `${d}.timesheet_machines`, table: 'timesheet_entries', alias: 't', source: 'timesheet_entries.equipment_used',
      rowKey: 't.id', before: `jsonb_build_object('equipment_used', t.equipment_used)`,
      set: `equipment_used = ${renamedArray('t.equipment_used', '$3::jsonb', { objectsOnly: true })}`,
      where: `t.company_code = $1 AND t.division = $2 AND jsonb_typeof(t.equipment_used) = 'array'
              AND ${arrayHasName('t.equipment_used', '$3::jsonb', { objectsOnly: true })}`,
      params: [co, d, mapJson(d)],
    }));
    stmts.push(...placeStatements(co, {
      label: `${d}.timesheet_truck`, table: 'timesheet_entries', alias: 't', source: 'timesheet_entries.truck_unit',
      rowKey: 't.id', before: `jsonb_build_object('truck_unit', t.truck_unit)`,
      set: 'truck_unit = m.v',
      where: `t.company_code = $1 AND t.division = $2 AND ${N('t.truck_unit')} = m.k`,
      withMap: true, mapParam: '$3', params: [co, d, mapJson(d)],
    }));
    // The split rows payroll stored on the entry, which the next approval
    // posts again. A row sent to another division (dest) names that
    // division's machine; the rest name the entry's own.
    const splitOpts = { objectsOnly: true, field: 'equipment', objectWhen: el => `COALESCE(${el} -> 'dest' ->> 'division', t.division) = $2` };
    stmts.push(...placeStatements(co, {
      label: `${d}.timesheet_splits`, table: 'timesheet_entries', alias: 't', source: 'timesheet_entries.proposed_split',
      rowKey: 't.id', before: `jsonb_build_object('proposed_split', t.proposed_split)`,
      set: `proposed_split = ${renamedArray('t.proposed_split', '$3::jsonb', splitOpts)}`,
      where: `t.company_code = $1 AND jsonb_typeof(t.proposed_split) = 'array'
              AND ${arrayHasName('t.proposed_split', '$3::jsonb', splitOpts)}`,
      params: [co, d, mapJson(d)],
    }));
    // Rows sent to a blob tab, kept so Edit Split can reopen them; their
    // machines came off the entry's own division's picker.
    const sentOpts = { objectsOnly: true, field: 'equipment' };
    stmts.push(...placeStatements(co, {
      label: `${d}.timesheet_sent_rows`, table: 'timesheet_entries', alias: 't', source: 'timesheet_entries.split_destinations',
      rowKey: 't.id', before: `jsonb_build_object('split_destinations', t.split_destinations)`,
      set: `split_destinations = ${renamedArray('t.split_destinations', '$3::jsonb', sentOpts)}`,
      where: `t.company_code = $1 AND t.division = $2 AND jsonb_typeof(t.split_destinations) = 'array'
              AND ${arrayHasName('t.split_destinations', '$3::jsonb', sentOpts)}`,
      params: [co, d, mapJson(d)],
    }));
  }

  if (has('quarry')) {
    if (!installed('quarry')) {
      stmts.push(...blobStatements(co, 'quarry.list.equipment', scoped(co, DIVISIONS.quarry.listKey), 'equipment', maps.quarry));
      stmts.push(...placeStatements(co, {
        label: 'quarry.equipment_table', table: 'quarry_equipment', alias: 'q', source: 'quarry_equipment.name',
        rowKey: 'q.id', before: `jsonb_build_object('name', q.name)`,
        set: 'name = m.v, updated_at = NOW()',
        where: `q.company_code = $1 AND ${N('q.name')} = m.k`,
        withMap: true, mapParam: '$2', params: [co, mapJson('quarry')],
      }));
    }
    stmts.push(...blobStatements(co, 'quarry.days', scoped(co, 'fct_quarry_daily'), null, maps.quarry,
      { objectsOnly: true, field: 'equipmentName' }));
    stmts.push(...placeStatements(co, {
      label: 'quarry.day_table', table: 'quarry_daily_entries', alias: 'q', source: 'quarry_daily_entries.equipment_name',
      rowKey: 'q.id', before: `jsonb_build_object('equipment_name', q.equipment_name)`,
      set: 'equipment_name = m.v, updated_at = NOW()',
      where: `q.company_code = $1 AND ${N('q.equipment_name')} = m.k`,
      withMap: true, mapParam: '$2', params: [co, mapJson('quarry')],
    }));
  }

  if (hasRenames(maps)) stmts.push(...schedulerStatements(co, maps, o.held));

  // Fuel Admin trucks that had no VIN get the sheet's.
  for (const f of o.fuelFills || []) {
    stmts.push({
      label: `fuel.vin.${f.truck}`,
      text: `
        WITH u AS (UPDATE fuel_vehicles SET vin = $3, updated_at = NOW()
                   WHERE company_code = $1 AND truck_number = $2::int AND COALESCE(btrim(vin), '') = ''
                   RETURNING 1)
        SELECT COUNT(*)::int AS n FROM u`,
      params: [co, String(f.truck), f.vin],
    });
  }

  // The register: one row per machine, keyed by its VIN.
  if (Array.isArray(o.units) && o.units.length) {
    stmts.push({
      label: 'register',
      text: `
        WITH s AS (
          SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(
            unit_key text, name text, vin text, make text, model text, type text, model_year int,
            home_division text, moves_between_divisions boolean, status text, ownership text,
            internal_rate numeric, annual_payment numeric, annual_depreciation numeric,
            annual_insurance numeric, annual_registration numeric, annual_other numeric,
            in_service_date text, purchase_price numeric, odometer_miles numeric, fuel_truck_number text,
            app_names jsonb, notes text)),
        u AS (
          INSERT INTO equipment_units (company_code, unit_key, name, vin, make, model, type, model_year,
                 home_division, moves_between_divisions, status, ownership, internal_rate,
                 annual_payment, annual_depreciation, annual_insurance, annual_registration, annual_other,
                 in_service_date, purchase_price, odometer_miles, fuel_truck_number, app_names, notes, updated_by, updated_at)
          SELECT $1, unit_key, name, vin, make, model, type, model_year, home_division,
                 COALESCE(moves_between_divisions, FALSE), status, ownership, internal_rate,
                 annual_payment, annual_depreciation, annual_insurance, annual_registration, annual_other,
                 in_service_date, purchase_price, odometer_miles, fuel_truck_number, COALESCE(app_names, '{}'::jsonb), notes, $3, NOW()
          FROM s
          ON CONFLICT (company_code, unit_key) DO UPDATE SET
            name = EXCLUDED.name, vin = EXCLUDED.vin, make = EXCLUDED.make, model = EXCLUDED.model,
            type = EXCLUDED.type, model_year = EXCLUDED.model_year, home_division = EXCLUDED.home_division,
            moves_between_divisions = EXCLUDED.moves_between_divisions, status = EXCLUDED.status,
            ownership = EXCLUDED.ownership, internal_rate = EXCLUDED.internal_rate,
            annual_payment = EXCLUDED.annual_payment, annual_depreciation = EXCLUDED.annual_depreciation,
            annual_insurance = EXCLUDED.annual_insurance, annual_registration = EXCLUDED.annual_registration,
            annual_other = EXCLUDED.annual_other, in_service_date = EXCLUDED.in_service_date,
            purchase_price = EXCLUDED.purchase_price, odometer_miles = EXCLUDED.odometer_miles,
            fuel_truck_number = EXCLUDED.fuel_truck_number,
            app_names = equipment_units.app_names || EXCLUDED.app_names, notes = EXCLUDED.notes,
            updated_by = EXCLUDED.updated_by, updated_at = NOW()
          RETURNING 1)
        SELECT COUNT(*)::int AS n FROM u`,
      params: [co, JSON.stringify(o.units), o.appliedBy || null],
    });
  }

  // The old names, kept so an old tab or timesheet cannot bring one back.
  //   1. an alias that pointed at a name renamed now points at the new name
  //   2. a name that is live again (an undo, a swap) is nobody's alias
  //   3. each old name points at its new name — unless that old name is also
  //      a new name in this rename (a swap), where it would mean two machines
  for (const d of DIVISION_KEYS) {
    if (!has(d)) continue;
    const newNorms = Object.values(maps[d]).map(normName);
    const orig = (o.originals && o.originals[d]) || {};
    const aliasRows = Object.entries(maps[d])
      .filter(([ok]) => !newNorms.includes(ok))
      .map(([ok, nn]) => ({ old_norm: ok, old_name: orig[ok] || ok, new_name: nn }));
    stmts.push({
      label: `${d}.aliases.repoint`,
      text: `
        WITH m AS (SELECT key AS k, value AS v FROM jsonb_each_text($3::jsonb)),
        u AS (UPDATE equipment_aliases a SET new_name = m.v FROM m
              WHERE a.company_code = $1 AND a.division = $2 AND ${N('a.new_name')} = m.k RETURNING 1)
        SELECT COUNT(*)::int AS n FROM u`,
      params: [co, d, mapJson(d)],
    });
    // A job tied to a machine, and a pick of one, follow the machine's rename.
    if (TIE_DIVISIONS.includes(d)) {
      for (const [label, table, col] of [['job_aliases', 'equipment_job_aliases', 'new_name'], ['tie_picks', 'equipment_tie_picks', 'to_name']]) {
        stmts.push({
          label: `${d}.${label}.repoint`,
          text: `
            WITH m AS (SELECT key AS k, value AS v FROM jsonb_each_text($3::jsonb)),
            u AS (UPDATE ${table} a SET ${col} = m.v FROM m
                  WHERE a.company_code = $1 AND a.division = $2 AND ${N(`a.${col}`)} = m.k RETURNING 1)
            SELECT COUNT(*)::int AS n FROM u`,
          params: [co, d, mapJson(d)],
        });
      }
    }
    stmts.push({
      label: `${d}.aliases.live`,
      text: `
        WITH u AS (DELETE FROM equipment_aliases
                   WHERE company_code = $1 AND division = $2 AND (old_norm = ANY($3::text[]) OR old_norm = ${N('new_name')})
                   RETURNING 1)
        SELECT COUNT(*)::int AS n FROM u`,
      params: [co, d, newNorms],
    });
    if (aliasRows.length) {
      stmts.push({
        label: `${d}.aliases.add`,
        text: `
          WITH s AS (SELECT * FROM jsonb_to_recordset($3::jsonb) AS x(old_norm text, old_name text, new_name text)),
          u AS (
            INSERT INTO equipment_aliases (company_code, division, old_norm, old_name, new_name, batch_id, created_at)
            SELECT $1, $2, old_norm, old_name, new_name, ${BATCH_ID}, NOW() FROM s
            ON CONFLICT (company_code, division, old_norm) DO UPDATE SET
              old_name = EXCLUDED.old_name, new_name = EXCLUDED.new_name, batch_id = EXCLUDED.batch_id, created_at = NOW()
            RETURNING 1)
          SELECT COUNT(*)::int AS n FROM u`,
        params: [co, d, JSON.stringify(aliasRows)],
      });
    }
  }

  // An undo marks the rename it took back — once.
  if (o.undoes != null) {
    stmts.push({
      label: 'undone',
      text: `WITH u AS (UPDATE equipment_rename_batches SET undone_by = ${BATCH_ID}
                        WHERE company_code = $1 AND id = $2::bigint AND undone_by IS NULL RETURNING 1)
             SELECT CASE WHEN COUNT(*) = 1 THEN 1 ELSE ${refuse('that rename was already undone')} END AS n FROM u`,
      params: [co, String(o.undoes)],
    });
  }

  // Kiewit's operator rate follows a machine renamed into or out of being a
  // pickup: the Pinetree and Mansio entries this batch renamed are re-rated
  // (api/lib/operator-rate.js renameStatements).
  if (has('kiewit') || has('mansio')) stmts.push(...operatorRate.renameStatements(co, BATCH_ID));

  // Every open job page reads its jobs and their rows again on the next
  // stamp it sees, and so takes the new names without a reload.
  stmts.push(...stampStatements(co, JOB_DIVISIONS.filter(has), o.now));

  return stmts;
}

/**
 * The register rows a rename stores (equipment_units), from the checked rows.
 */
function unitsFromRows(rows) {
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    if (!r.newName || r.tooLong) continue;
    const key = r.vin ? r.vin : `name:${normName(r.newName)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const year = Number.isInteger(r.year) && r.year > 1900 && r.year < 2200 ? r.year : null;
    const money = v => (v != null && Number.isFinite(v) && Math.abs(v) < 1e12 ? v : null);
    out.push({
      unit_key: key,
      name: r.newName, vin: r.vin || null,
      make: r.make || null, model: r.model || null, type: r.type || null, model_year: year,
      home_division: r.homeDivision || null,
      moves_between_divisions: r.moves,
      status: r.status || null, ownership: r.ownership || null,
      internal_rate: money(r.internalRate), annual_payment: money(r.annualPayment),
      annual_depreciation: money(r.annualDepreciation), annual_insurance: money(r.annualInsurance),
      annual_registration: money(r.annualRegistration), annual_other: money(r.annualOther),
      in_service_date: r.inServiceDate || null, purchase_price: money(r.purchasePrice),
      odometer_miles: r.odometerMiles != null && Number.isFinite(r.odometerMiles) && r.odometerMiles >= 0 && r.odometerMiles < 1e9
        ? Math.round(r.odometerMiles * 10) / 10 : null,
      fuel_truck_number: r.fuelTruck || null, app_names: { ...r.current }, notes: r.notes || null,
    });
  }
  return out;
}

// The old names as the sheet spelled them, per division, for the batch record
// and the aliases (and an undo's way back).
function originalsFromRows(rows) {
  const out = {};
  for (const d of DIVISION_KEYS) out[d] = {};
  for (const r of rows) for (const d of Object.keys(r.current)) if (out[d]) out[d][normName(r.current[d])] = r.current[d];
  return out;
}

// ── Tying past hours of a generic name to machines, job by job ──────────────
// Before the register, several machines were entered under one generic name
// ("Pickup", "Lowboy", "Tri Axle Dump"), so their past hours cannot be renamed
// as one machine. A foreman knows which machine was on which job: the admin
// picks, for each job a generic name was logged on, the register machine it
// was (equipment_tie_picks, saved pick by pick while the calls are made), and
// applying the picks moves that job's entries under the name onto the
// machine: its daily rows, its Trucking-tab hauls (the tab and its table) and
// its timesheets. A job left unpicked keeps the generic name. Costs do not
// change: each row keeps its own rate, but for Kiewit's operator rate, which
// follows a generic name tied to a pickup or a pickup's to a machine
// (api/lib/operator-rate.js renameStatements).
//
// A tie is a batch (kind 'tie') like a rename, undone newest first from what
// it backed up; it leaves a job-scoped alias (equipment_job_aliases) so a tab
// still open with the generic name on that job saves the machine instead.

const TIE_DIVISIONS = JOB_DIVISIONS;
const MAX_JOB_ID = 200;

// m: one division's ties — k: the old name normalised, j: the job, v: the
// machine, name: the old name as entered.
const tieWith = param => `m AS (SELECT x ->> 'k' AS k, x ->> 'j' AS j, x ->> 'v' AS v, x ->> 'name' AS name
                               FROM jsonb_array_elements(${param}::jsonb) AS x)`;
// The machine a name on a job is tied to, or NULL.
const tieLook = (nameExpr, jobExpr) => `(SELECT m.v FROM m WHERE m.k = ${sqlNorm(nameExpr)} AND m.j = COALESCE(${jobExpr}, '') LIMIT 1)`;

/**
 * What can be tied, for the divisions given (job divisions only): each name
 * the daily rows and Trucking tabs carry that is not a register machine, job
 * by job — its dates, days, rows, hours, hauls and who logged it — with the
 * pick made for each job and the jobs tied already. `machines` are the
 * register's, to pick from.
 */
async function readTieCandidates(sql, co, divisions) {
  const divs = (divisions || []).filter(d => TIE_DIVISIONS.includes(d));
  const units = await sql`
    SELECT name, type, make, model, home_division, status FROM equipment_units
    WHERE company_code = ${co} ORDER BY name`;
  const register = new Set(units.map(u => normName(u.name)));
  const out = { machines: units.map(u => ({ name: u.name, type: u.type || '', make: u.make || '', model: u.model || '',
    home: u.home_division || '', gone: GONE_STATUS.test(u.status || '') })), divisions: {} };
  if (!divs.length) return out;

  const daily = await sql(`
    SELECT division, ${sqlNorm('equipment')} AS k, MIN(equipment) AS name, COALESCE(project_id, '') AS j,
           MIN(date)::text AS first, MAX(date)::text AS last, COUNT(DISTINCT date)::int AS days,
           COUNT(*)::int AS rows, COALESCE(SUM(equip_hours), 0)::float8 AS hours,
           (array_agg(DISTINCT btrim(employee)) FILTER (WHERE btrim(COALESCE(employee, '')) <> ''))[1:8] AS people
    FROM   daily_tracking
    WHERE  company_code = $1 AND division = ANY($2::text[]) AND btrim(COALESCE(equipment, '')) <> ''
    GROUP  BY 1, 2, 4`, [co, divs]);
  const hauls = await sql(`
    SELECT division, ${sqlNorm('truck_type')} AS k, MIN(truck_type) AS name, COALESCE(project_id, '') AS j,
           MIN(date)::text AS first, MAX(date)::text AS last, COUNT(DISTINCT date)::int AS days,
           COUNT(*)::int AS hauls, COALESCE(SUM(loads), 0)::float8 AS loads, COALESCE(SUM(hours), 0)::float8 AS hours,
           (array_agg(DISTINCT btrim(driver)) FILTER (WHERE btrim(COALESCE(driver, '')) <> ''))[1:8] AS people
    FROM   trucking_entries
    WHERE  company_code = $1 AND division = ANY($2::text[]) AND btrim(COALESCE(truck_type, '')) <> ''
    GROUP  BY 1, 2, 4`, [co, divs]);
  const tied = await sql`
    SELECT division, job_id, old_norm, old_name, new_name, batch_id::text AS batch_id
    FROM   equipment_job_aliases WHERE company_code = ${co} AND division = ANY(${divs})`;
  const picks = await sql`
    SELECT division, old_norm, job_id, old_name, to_name FROM equipment_tie_picks
    WHERE  company_code = ${co} AND division = ANY(${divs})`;

  const by = {};
  for (const d of divs) by[d] = new Map();
  const group = (d, k, name) => {
    let g = by[d].get(k);
    if (!g) { g = { k, name, rows: 0, hours: 0, hauls: 0, loads: 0, jobs: new Map() }; by[d].set(k, g); }
    return g;
  };
  const job = (g, j) => {
    let e = g.jobs.get(j);
    if (!e) {
      e = { job: j, label: '', first: null, last: null, days: 0, rows: 0, hours: 0, hauls: 0, loads: 0, truckHours: 0,
        people: [], pick: null, tied: null, tiedBatch: null };
      g.jobs.set(j, e);
    }
    return e;
  };
  const span = (e, r) => {
    if (r.first && (!e.first || r.first < e.first)) e.first = r.first;
    if (r.last && (!e.last || r.last > e.last)) e.last = r.last;
    e.days = Math.max(e.days, r.days || 0);
    for (const p of r.people || []) if (p && !e.people.includes(p) && e.people.length < 8) e.people.push(p);
  };
  for (const r of daily) {
    if (!by[r.division] || !r.k || register.has(r.k)) continue;
    const g = group(r.division, r.k, r.name);
    const e = job(g, r.j);
    e.rows += r.rows; e.hours += Number(r.hours) || 0;
    g.rows += r.rows; g.hours += Number(r.hours) || 0;
    span(e, r);
  }
  for (const r of hauls) {
    if (!by[r.division] || !r.k || register.has(r.k)) continue;
    const g = group(r.division, r.k, r.name);
    const e = job(g, r.j);
    e.hauls += r.hauls; e.loads += Number(r.loads) || 0; e.truckHours += Number(r.hours) || 0;
    g.hauls += r.hauls; g.loads += Number(r.loads) || 0;
    span(e, r);
  }
  for (const t of tied) {
    const g = group(t.division, t.old_norm, t.old_name);
    const e = job(g, t.job_id);
    e.tied = t.new_name; e.tiedBatch = t.batch_id;
  }
  for (const p of picks) {
    const g = group(p.division, p.old_norm, p.old_name);
    job(g, p.job_id).pick = p.to_name;
  }

  // The jobs' names, from their records.
  const ids = {};
  for (const d of divs) ids[d] = new Set([...by[d].values()].flatMap(g => [...g.jobs.keys()]).filter(Boolean));
  const keys = divs.flatMap(d => [...ids[d]].map(j => scoped(co, DIVISIONS[d].jobPrefix + j)));
  const labels = new Map();
  if (keys.length) {
    const recs = await sql`
      SELECT key, value ->> 'project-name' AS pn, value ->> 'name' AS nm,
             COALESCE(value ->> 'job-number', value ->> 'job_number') AS num
      FROM   app_data WHERE key = ANY(${keys}) AND jsonb_typeof(value) = 'object'`;
    for (const r of recs) {
      const name = String(r.pn || r.nm || '').trim();
      const num = String(r.num || '').trim();
      labels.set(r.key, name ? (num ? `${name} · ${num}` : name) : (num || ''));
    }
  }
  const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
  for (const d of divs) {
    out.divisions[d] = [...by[d].values()].map(g => ({
      k: g.k, name: g.name, rows: g.rows, hours: r2(g.hours), hauls: g.hauls, loads: r2(g.loads),
      jobs: [...g.jobs.values()].map(e => ({
        ...e, hours: r2(e.hours), loads: r2(e.loads), truckHours: r2(e.truckHours),
        label: e.job ? (labels.get(scoped(co, DIVISIONS[d].jobPrefix + e.job)) || '') : '',
      })).sort((a, b) => (b.hours + b.truckHours) - (a.hours + a.truckHours) || String(a.first || '').localeCompare(String(b.first || ''))),
    })).sort((a, b) => (b.hours - a.hours) || a.name.localeCompare(b.name));
  }
  return out;
}

/**
 * One pick saved (or cleared, with no `to`): the machine `name` on `job` was,
 * in `division`. Answers { ok, pick } or { ok: false, error }.
 */
async function saveTiePick(sql, co, p, by) {
  const d = p && p.division;
  if (!TIE_DIVISIONS.includes(d)) return { ok: false, error: 'Pick a job division.' };
  const name = cellText(p.name);
  // The key the read grouped the entries by (sqlNorm), as it gave it: a key
  // worked out again here could fold a space Postgres does not, and land the
  // pick on another group.
  const k = typeof p.k === 'string' && p.k ? p.k : normName(name);
  if (!k || k.length > 300 || name.length > 255) return { ok: false, error: 'Which name?' };
  // The job id exactly as the entries hold it.
  const job = typeof p.job === 'string' ? p.job : '';
  if (job.length > MAX_JOB_ID) return { ok: false, error: 'Which job?' };
  const to = cellText(p.to);
  if (to.length > MAX_NAME) return { ok: false, error: 'That machine name is too long.' };
  if (!to) {
    await sql`DELETE FROM equipment_tie_picks WHERE company_code = ${co} AND division = ${d} AND old_norm = ${k} AND job_id = ${job}`;
    return { ok: true, pick: { division: d, k, job, to: null } };
  }
  await sql`
    INSERT INTO equipment_tie_picks (company_code, division, old_norm, job_id, old_name, to_name, updated_by, updated_at)
    VALUES (${co}, ${d}, ${k}, ${job}, ${name}, ${to}, ${by || null}, NOW())
    ON CONFLICT (company_code, division, old_norm, job_id)
    DO UPDATE SET to_name = EXCLUDED.to_name, old_name = EXCLUDED.old_name, updated_by = EXCLUDED.updated_by, updated_at = NOW()`;
  return { ok: true, pick: { division: d, k, job, to } };
}

/**
 * The picks of `divisions` that can be applied now, by division
 * ({ d: [{ k, j, v, name }] }), and those that cannot, with why: a machine
 * not in the register yet, a job tied already, a name picked for itself.
 */
async function planTies(sql, co, divisions) {
  const divs = (divisions || []).filter(d => TIE_DIVISIONS.includes(d));
  const ties = {}, skipped = [];
  if (!divs.length) return { ties, skipped, saved: [] };
  const units = await sql`SELECT name FROM equipment_units WHERE company_code = ${co}`;
  const register = new Map(units.map(u => [normName(u.name), u.name]));
  const picks = await sql`
    SELECT division, old_norm, job_id, old_name, to_name FROM equipment_tie_picks
    WHERE  company_code = ${co} AND division = ANY(${divs})
    ORDER  BY division, old_norm, job_id`;
  const tied = await sql`
    SELECT division, job_id, old_norm, new_name FROM equipment_job_aliases
    WHERE  company_code = ${co} AND division = ANY(${divs})`;
  const done = new Map(tied.map(t => [`${t.division}|${t.old_norm}|${t.job_id}`, t.new_name]));
  for (const p of picks) {
    const why = msg => skipped.push({ division: p.division, name: p.old_name, job: p.job_id, to: p.to_name, why: msg });
    const v = register.get(normName(p.to_name));
    const was = done.get(`${p.division}|${p.old_norm}|${p.job_id}`);
    if (was != null) { why(`already tied to ${was}. Undo that tie in History to change it.`); continue; }
    if (!v) { why(`${p.to_name} is not in the register yet. Apply the sheet first.`); continue; }
    if (normName(v) === p.old_norm) { why('that is the same name.'); continue; }
    // A register machine's own entries are never moved onto another machine.
    if (register.has(p.old_norm)) { why(`${register.get(p.old_norm)} is a machine in the register. Change its name in the sheet.`); continue; }
    (ties[p.division] || (ties[p.division] = [])).push({ k: p.old_norm, j: p.job_id, v, name: p.old_name });
  }
  // Every pick saved, as a page that shows them sends them back (samePicks).
  const saved = picks.map(p => ({ division: p.division, k: p.old_norm, job: p.job_id, to: p.to_name }));
  return { ties, skipped, saved };
}

// The lock, and the check that no batch landed since the page read.
function lockStatements(co, expectLastBatchId) {
  return [
    { label: 'lock', text: `SELECT pg_advisory_xact_lock(hashtext('equipment-rename:' || $1::text)) IS NULL AS n`, params: [co] },
    {
      label: 'unchanged',
      text: `SELECT CASE WHEN (SELECT MAX(id)::text FROM equipment_rename_batches WHERE company_code = $1) IS DISTINCT FROM $2::text
                         THEN ${refuse('another rename landed since this one was checked')} ELSE 0 END AS n`,
      params: [co, expectLastBatchId == null ? null : String(expectLastBatchId)],
    },
  ];
}

// Every open job page of the divisions reads its jobs and rows again.
function stampStatements(co, divisions, now) {
  const stamp = Number.isFinite(now) ? Math.trunc(now) : Date.now();
  return divisions.filter(d => DIVISIONS[d] && DIVISIONS[d].jobIndex).map(d => ({
    label: `${d}.job_index_stamp`,
    text: `
      WITH u AS (UPDATE app_data SET value = jsonb_set(value, '{_ts}', to_jsonb($2::bigint)), updated_at = NOW()
                 WHERE key = $1 AND jsonb_typeof(value) = 'object' RETURNING 1)
      SELECT COUNT(*)::int AS n FROM u`,
    params: [scoped(co, DIVISIONS[d].jobIndex), String(stamp)],
  }));
}

/**
 * Whether the picks a page shows (`sent`: [{ division, k, job, to }]) are the
 * picks saved now: another admin's picks are not applied unseen.
 */
function samePicks(sent, saved) {
  const key = p => `${p.division}\u0000${p.k}\u0000${p.job == null ? '' : p.job}\u0000${normName(p.to)}`;
  if (!Array.isArray(sent) || sent.length !== saved.length) return false;
  const have = new Set(saved.map(key));
  return sent.every(p => p && typeof p === 'object' && have.has(key(p)));
}

/**
 * The statements that apply `ties` ({ d: [{ k, j, v, name }] }) as one batch:
 * the job's entries under the name moved onto the machine, the job aliases
 * left, the picks applied cleared. The statement labelled 'batch' answers the
 * batch's id.
 */
function buildTieStatements(co, ties, opts) {
  const o = opts || {};
  const divs = TIE_DIVISIONS.filter(d => ties[d] && ties[d].length);
  const stmts = [...lockStatements(co, o.expectLastBatchId)];
  stmts.push({
    label: 'batch',
    text: `INSERT INTO equipment_rename_batches (company_code, kind, divisions, maps, ties, applied_by)
           VALUES ($1, 'tie', $2::jsonb, '{}'::jsonb, $3::jsonb, $4) RETURNING id::text AS n`,
    params: [co, JSON.stringify(divs), JSON.stringify(ties), o.appliedBy || null],
  });
  for (const d of divs) {
    const T = JSON.stringify(ties[d].map(t => ({ k: t.k, j: t.j, v: t.v, name: t.name })));
    const L = DIVISIONS[d];
    stmts.push(...placeStatements(co, {
      label: `${d}.tie.daily_rows`, table: 'daily_tracking', alias: 't', source: 'daily_tracking.equipment',
      rowKey: 't.id', before: `jsonb_build_object('equipment', t.equipment)`,
      withSql: tieWith('$3'), from: 'm',
      set: 'equipment = m.v, updated_at = NOW()',
      where: `t.company_code = $1 AND t.division = $2 AND ${N('t.equipment')} = m.k AND COALESCE(t.project_id, '') = m.j`,
      params: [co, d, T],
    }));
    stmts.push(...placeStatements(co, {
      label: `${d}.tie.trucking_table`, table: 'trucking_entries', alias: 't', source: 'trucking_entries.truck_type',
      rowKey: 't.id', before: `jsonb_build_object('truck_type', t.truck_type)`,
      withSql: tieWith('$3'), from: 'm',
      set: 'truck_type = m.v, updated_at = NOW()',
      where: `t.company_code = $1 AND t.division = $2 AND ${N('t.truck_type')} = m.k AND COALESCE(t.project_id, '') = m.j`,
      params: [co, d, T],
    }));
    // An entry with no id is left alone: an undo finds each entry by its id.
    const hit = e => `CASE WHEN jsonb_typeof(${e}) = 'object' AND ${e} ? 'id' THEN ${tieLook(`${e} ->> 'truck_type'`, `${e} ->> 'project_id'`)} END`;
    stmts.push(...placeStatements(co, {
      label: `${d}.tie.trucking_tab`, table: 'app_data', alias: 'a', source: 'app_data', rowKey: 'a.key', before: 'a.value',
      withSql: tieWith('$2'),
      set: `value = (SELECT jsonb_agg(CASE WHEN ${hit('x.e')} IS NULL THEN x.e ELSE jsonb_set(x.e, '{truck_type}', to_jsonb(${hit('x.e')})) END ORDER BY x.o)
                     FROM jsonb_array_elements(a.value) WITH ORDINALITY AS x(e, o)), updated_at = NOW()`,
      where: `a.key = $1 AND jsonb_typeof(a.value) = 'array'
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(a.value) AS y(e) WHERE ${hit('y.e')} IS NOT NULL)`,
      params: [scoped(co, L.truckingKey), T],
    }));
    // Timesheets: the machines and the truck of an entry on the job, and the
    // split rows posting to the job (a row's own dest, or the entry's).
    const usedHit = e => `CASE WHEN jsonb_typeof(${e}) = 'object' THEN ${tieLook(`${e} ->> 'name'`, 't.job_id')} END`;
    stmts.push(...placeStatements(co, {
      label: `${d}.tie.timesheet_machines`, table: 'timesheet_entries', alias: 't', source: 'timesheet_entries.equipment_used',
      rowKey: 't.id', before: `jsonb_build_object('equipment_used', t.equipment_used)`,
      withSql: tieWith('$3'),
      set: `equipment_used = (SELECT jsonb_agg(CASE WHEN ${usedHit('x.e')} IS NULL THEN x.e ELSE jsonb_set(x.e, '{name}', to_jsonb(${usedHit('x.e')})) END ORDER BY x.o)
                              FROM jsonb_array_elements(t.equipment_used) WITH ORDINALITY AS x(e, o))`,
      where: `t.company_code = $1 AND t.division = $2 AND jsonb_typeof(t.equipment_used) = 'array'
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.equipment_used) AS y(e) WHERE ${usedHit('y.e')} IS NOT NULL)`,
      params: [co, d, T],
    }));
    stmts.push(...placeStatements(co, {
      label: `${d}.tie.timesheet_truck`, table: 'timesheet_entries', alias: 't', source: 'timesheet_entries.truck_unit',
      rowKey: 't.id', before: `jsonb_build_object('truck_unit', t.truck_unit)`,
      withSql: tieWith('$3'),
      set: `truck_unit = ${tieLook('t.truck_unit', 't.job_id')}`,
      where: `t.company_code = $1 AND t.division = $2 AND t.truck_unit IS NOT NULL AND ${tieLook('t.truck_unit', 't.job_id')} IS NOT NULL`,
      params: [co, d, T],
    }));
    const splitHit = e => `CASE WHEN jsonb_typeof(${e}) = 'object' AND COALESCE(${e} -> 'dest' ->> 'division', t.division) = $2
                                THEN ${tieLook(`${e} ->> 'equipment'`, `COALESCE(${e} -> 'dest' ->> 'job_id', t.job_id)`)} END`;
    stmts.push(...placeStatements(co, {
      label: `${d}.tie.timesheet_splits`, table: 'timesheet_entries', alias: 't', source: 'timesheet_entries.proposed_split',
      rowKey: 't.id', before: `jsonb_build_object('proposed_split', t.proposed_split)`,
      withSql: tieWith('$3'),
      set: `proposed_split = (SELECT jsonb_agg(CASE WHEN ${splitHit('x.e')} IS NULL THEN x.e ELSE jsonb_set(x.e, '{equipment}', to_jsonb(${splitHit('x.e')})) END ORDER BY x.o)
                              FROM jsonb_array_elements(t.proposed_split) WITH ORDINALITY AS x(e, o))`,
      where: `t.company_code = $1 AND jsonb_typeof(t.proposed_split) = 'array'
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.proposed_split) AS y(e) WHERE ${splitHit('y.e')} IS NOT NULL)`,
      params: [co, d, T],
    }));
    stmts.push({
      label: `${d}.tie.aliases`,
      text: `
        WITH u AS (
          INSERT INTO equipment_job_aliases (company_code, division, job_id, old_norm, old_name, new_name, batch_id)
          SELECT $1, $2, x ->> 'j', x ->> 'k', x ->> 'name', x ->> 'v', ${BATCH_ID}
          FROM   jsonb_array_elements($3::jsonb) AS x
          ON CONFLICT (company_code, division, job_id, old_norm)
          DO UPDATE SET old_name = EXCLUDED.old_name, new_name = EXCLUDED.new_name, batch_id = EXCLUDED.batch_id, created_at = NOW()
          RETURNING 1)
        SELECT COUNT(*)::int AS n FROM u`,
      params: [co, d, T],
    });
    stmts.push({
      label: `${d}.tie.picks_applied`,
      text: `
        WITH u AS (DELETE FROM equipment_tie_picks p USING jsonb_array_elements($3::jsonb) AS x
                   WHERE p.company_code = $1 AND p.division = $2 AND p.old_norm = x ->> 'k' AND p.job_id = x ->> 'j'
                     AND ${N('p.to_name')} = ${N(`x ->> 'v'`)} RETURNING 1)
        SELECT COUNT(*)::int AS n FROM u`,
      params: [co, d, T],
    });
  }
  // Kiewit's operator rate, as a rename's (buildApplyStatements).
  if (divs.some(operatorRate.appliesTo)) stmts.push(...operatorRate.renameStatements(co, BATCH_ID));
  stmts.push(...stampStatements(co, divs, o.now));
  return stmts;
}

/**
 * The statements that take tie batch `b` ({ id, ties }) back: each entry it
 * moved, and that still names the machine, goes back to the generic name; its
 * job aliases go; its picks come back to be changed. Edits made since are
 * kept. Recorded as an undo batch.
 */
function buildTieUndoStatements(co, b, opts) {
  const o = opts || {};
  const ties = (b && b.ties) || {};
  const divs = TIE_DIVISIONS.filter(d => Array.isArray(ties[d]) && ties[d].length);
  const X = String(b.id);
  const stmts = [...lockStatements(co, o.expectLastBatchId)];
  stmts.push({
    label: 'batch',
    text: `INSERT INTO equipment_rename_batches (company_code, kind, divisions, maps, ties, undoes, applied_by)
           VALUES ($1, 'undo', $2::jsonb, '{}'::jsonb, $3::jsonb, $4::bigint, $5) RETURNING id::text AS n`,
    params: [co, JSON.stringify(divs), JSON.stringify(ties), X, o.appliedBy || null],
  });
  const bk = (source, p) => `bk.batch_id = ${p}::bigint AND bk.company_code = t.company_code AND bk.source = '${source}' AND bk.row_key = t.id::text`;
  for (const d of divs) {
    const T = JSON.stringify(ties[d].map(t => ({ k: t.k, j: t.j, v: t.v, name: t.name })));
    const L = DIVISIONS[d];
    stmts.push(...placeStatements(co, {
      label: `${d}.untie.daily_rows`, table: 'daily_tracking', alias: 't', source: 'daily_tracking.equipment',
      rowKey: 't.id', before: `jsonb_build_object('equipment', t.equipment)`,
      withSql: tieWith('$3'), from: 'equipment_rename_backup bk, m',
      set: `equipment = bk.before ->> 'equipment', updated_at = NOW()`,
      where: `t.company_code = $1 AND t.division = $2 AND ${bk('daily_tracking.equipment', '$4')}
              AND m.k = ${N(`bk.before ->> 'equipment'`)} AND m.j = COALESCE(t.project_id, '') AND ${N('t.equipment')} = ${N('m.v')}`,
      params: [co, d, T, X],
    }));
    stmts.push(...placeStatements(co, {
      label: `${d}.untie.trucking_table`, table: 'trucking_entries', alias: 't', source: 'trucking_entries.truck_type',
      rowKey: 't.id', before: `jsonb_build_object('truck_type', t.truck_type)`,
      withSql: tieWith('$3'), from: 'equipment_rename_backup bk, m',
      set: `truck_type = bk.before ->> 'truck_type', updated_at = NOW()`,
      where: `t.company_code = $1 AND t.division = $2 AND ${bk('trucking_entries.truck_type', '$4')}
              AND m.k = ${N(`bk.before ->> 'truck_type'`)} AND m.j = COALESCE(t.project_id, '') AND ${N('t.truck_type')} = ${N('m.v')}`,
      params: [co, d, T, X],
    }));
    // The tab: each entry by its id, back to the name the backup holds for
    // it, while it still names the machine its tie gave it.
    const back = e => `(SELECT bt.tt FROM bt, m WHERE jsonb_typeof(${e}) = 'object' AND bt.id = ${e} ->> 'id'
                          AND m.k = ${N('bt.tt')} AND m.j = bt.pj AND ${N(`${e} ->> 'truck_type'`)} = ${N('m.v')} LIMIT 1)`;
    stmts.push(...placeStatements(co, {
      label: `${d}.untie.trucking_tab`, table: 'app_data', alias: 'a', source: 'app_data', rowKey: 'a.key', before: 'a.value',
      withSql: `${tieWith('$2')},
        bt AS (SELECT be ->> 'id' AS id, be ->> 'truck_type' AS tt, COALESCE(be ->> 'project_id', '') AS pj
               FROM   equipment_rename_backup bk0,
                      jsonb_array_elements(CASE WHEN jsonb_typeof(bk0.before) = 'array' THEN bk0.before ELSE '[]'::jsonb END) AS be
               WHERE  bk0.batch_id = $3::bigint AND bk0.source = 'app_data' AND bk0.row_key = $1 AND jsonb_typeof(be) = 'object')`,
      set: `value = (SELECT jsonb_agg(CASE WHEN ${back('x.e')} IS NULL THEN x.e ELSE jsonb_set(x.e, '{truck_type}', to_jsonb(${back('x.e')})) END ORDER BY x.o)
                     FROM jsonb_array_elements(a.value) WITH ORDINALITY AS x(e, o)), updated_at = NOW()`,
      where: `a.key = $1 AND jsonb_typeof(a.value) = 'array'
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(a.value) AS y(e) WHERE ${back('y.e')} IS NOT NULL)`,
      params: [scoped(co, L.truckingKey), T, X],
    }));
    // Timesheets: an element that names the tie's machine goes back to the
    // generic name where the backup holds that element as it was: the
    // generic name, and every other field (hours, job, codes) the same. A line
    // added or changed since keeps the machine.
    const was = (col, field, e) => `(SELECT b ->> '${field}'
        FROM m, jsonb_array_elements(${asArr(`bk.before -> '${col}'`)}) AS b
        WHERE jsonb_typeof(${e}) = 'object' AND ${N(`${e} ->> '${field}'`)} = ${N('m.v')}
          AND jsonb_typeof(b) = 'object' AND ${N(`b ->> '${field}'`)} = m.k AND (b - '${field}') = (${e} - '${field}')`;
    const usedBack = e => `${was('equipment_used', 'name', e)} AND m.j = COALESCE(t.job_id, '') LIMIT 1)`;
    stmts.push(...placeStatements(co, {
      label: `${d}.untie.timesheet_machines`, table: 'timesheet_entries', alias: 't', source: 'timesheet_entries.equipment_used',
      rowKey: 't.id', before: `jsonb_build_object('equipment_used', t.equipment_used)`,
      withSql: tieWith('$3'), from: 'equipment_rename_backup bk',
      set: `equipment_used = (SELECT jsonb_agg(CASE WHEN ${usedBack('x.e')} IS NULL THEN x.e
                                                    ELSE jsonb_set(x.e, '{name}', to_jsonb(${usedBack('x.e')})) END ORDER BY x.o)
                              FROM jsonb_array_elements(t.equipment_used) WITH ORDINALITY AS x(e, o))`,
      where: `t.company_code = $1 AND t.division = $2 AND ${bk('timesheet_entries.equipment_used', '$4')} AND jsonb_typeof(t.equipment_used) = 'array'
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.equipment_used) AS y(e) WHERE ${usedBack('y.e')} IS NOT NULL)`,
      params: [co, d, T, X],
    }));
    const truckBack = `(SELECT bk.before ->> 'truck_unit' FROM m WHERE m.j = COALESCE(t.job_id, '') AND ${N('t.truck_unit')} = ${N('m.v')}
                          AND m.k = ${N(`bk.before ->> 'truck_unit'`)} LIMIT 1)`;
    stmts.push(...placeStatements(co, {
      label: `${d}.untie.timesheet_truck`, table: 'timesheet_entries', alias: 't', source: 'timesheet_entries.truck_unit',
      rowKey: 't.id', before: `jsonb_build_object('truck_unit', t.truck_unit)`,
      withSql: tieWith('$3'), from: 'equipment_rename_backup bk',
      set: `truck_unit = ${truckBack}`,
      where: `t.company_code = $1 AND t.division = $2 AND ${bk('timesheet_entries.truck_unit', '$4')} AND ${truckBack} IS NOT NULL`,
      params: [co, d, T, X],
    }));
    const splitBack = e => `${was('proposed_split', 'equipment', e)}
          AND COALESCE(${e} -> 'dest' ->> 'division', t.division) = $2 AND m.j = COALESCE(${e} -> 'dest' ->> 'job_id', t.job_id, '') LIMIT 1)`;
    stmts.push(...placeStatements(co, {
      label: `${d}.untie.timesheet_splits`, table: 'timesheet_entries', alias: 't', source: 'timesheet_entries.proposed_split',
      rowKey: 't.id', before: `jsonb_build_object('proposed_split', t.proposed_split)`,
      withSql: tieWith('$3'), from: 'equipment_rename_backup bk',
      set: `proposed_split = (SELECT jsonb_agg(CASE WHEN ${splitBack('x.e')} IS NULL THEN x.e
                                                    ELSE jsonb_set(x.e, '{equipment}', to_jsonb(${splitBack('x.e')})) END ORDER BY x.o)
                              FROM jsonb_array_elements(t.proposed_split) WITH ORDINALITY AS x(e, o))`,
      where: `t.company_code = $1 AND ${bk('timesheet_entries.proposed_split', '$4')} AND jsonb_typeof(t.proposed_split) = 'array'
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.proposed_split) AS y(e) WHERE ${splitBack('y.e')} IS NOT NULL)`,
      params: [co, d, T, X],
    }));
    stmts.push({
      label: `${d}.untie.aliases`,
      text: `WITH u AS (DELETE FROM equipment_job_aliases WHERE company_code = $1 AND division = $2 AND batch_id = $3::bigint RETURNING 1)
             SELECT COUNT(*)::int AS n FROM u`,
      params: [co, d, X],
    });
    stmts.push({
      label: `${d}.untie.picks_back`,
      text: `
        WITH u AS (
          INSERT INTO equipment_tie_picks (company_code, division, old_norm, job_id, old_name, to_name, updated_by, updated_at)
          SELECT $1, $2, x ->> 'k', x ->> 'j', x ->> 'name', x ->> 'v', $4, NOW() FROM jsonb_array_elements($3::jsonb) AS x
          ON CONFLICT (company_code, division, old_norm, job_id) DO NOTHING
          RETURNING 1)
        SELECT COUNT(*)::int AS n FROM u`,
      params: [co, d, T, o.appliedBy || null],
    });
  }
  stmts.push({
    label: 'undone',
    text: `WITH u AS (UPDATE equipment_rename_batches SET undone_by = ${BATCH_ID}
                      WHERE company_code = $1 AND id = $2::bigint AND undone_by IS NULL RETURNING 1)
           SELECT CASE WHEN COUNT(*) = 1 THEN 1 ELSE ${refuse('that rename was already undone')} END AS n FROM u`,
    params: [co, X],
  });
  // Kiewit's operator rate, as a rename's (buildApplyStatements).
  if (divs.some(operatorRate.appliesTo)) stmts.push(...operatorRate.renameStatements(co, BATCH_ID));
  stmts.push(...stampStatements(co, divs, o.now));
  return stmts;
}

/**
 * The job aliases of a company: { div: { job: { old name normalised → machine } } }.
 * A read that fails answers {} and says so in the log: the save goes on.
 */
async function loadJobAliases(sql, companyCode) {
  const out = {};
  try {
    const rows = await sql`
      SELECT division, job_id, old_norm, new_name FROM equipment_job_aliases WHERE company_code = ${companyCode}
    `;
    for (const r of rows) {
      const dm = out[r.division] || (out[r.division] = {});
      const jm = dm[r.job_id] || (dm[r.job_id] = {});
      jm[r.old_norm] = r.new_name;
    }
  } catch (err) {
    console.error('[equipment-rename] job alias read failed (save goes on untranslated):', err.message);
  }
  return out;
}

// Records each naming one machine in `field`, renamed by the job each is on:
// `job` is the job id of them all, or { field } the job's field on each.
function translateRecordsByJob(records, jobMaps, field, job) {
  if (!Array.isArray(records) || !jobMaps || !Object.keys(jobMaps).length) return records;
  let changed = false;
  const out = records.map(r => {
    if (!r || typeof r !== 'object' || typeof r[field] !== 'string' || !r[field]) return r;
    const j = typeof job === 'string' ? job : String((job && r[job.field]) || '');
    const to = jobMaps[j] ? jobMaps[j][normName(r[field])] : undefined;
    if (to === undefined || to === r[field]) return r;
    changed = true;
    return { ...r, [field]: to };
  });
  return changed ? out : records;
}

module.exports = {
  DIVISIONS, DIVISION_KEYS, JOB_DIVISIONS, LATER_DIVISIONS, SHEET_DIVISIONS, TRUCK_NAME_RES, PICKUP_RE, MAX_NAME,
  SCHEDULER_ASSIGN_KEY, SCHEDULER_CREWS_KEY,
  isTruckName, isPickupName, normName, sqlNorm, cellText, cellNumber, nameFromParts,
  cleanRow, isBlankRow, emptyHolding, noteName, checkRegister, messagesFor, mapsFor,
  invertMaps, hasRenames, schedulerMaps, heldForScheduler,
  translateName, translateNameArray, translateListBlob, translatePlanner, translateJobBlob,
  translateRecords, translateEquipmentUsed, translateSchedulerAssignments, translateSchedulerCrews,
  loadAliasMaps, loadLiveNames, aliasPlanForKey, translateValueForKey,
  renameForSave, renameRecords, renameEntry, renameSplitRows,
  readHolding, checkFuelTrucks, buildApplyStatements, unitsFromRows, originalsFromRows,
  GONE_STATUS, homeDivisionKey, installTargets, installList, planInstall, rulesFromBatches, loadInstallRules,
  enforceInstall, uninstallList,
  TIE_DIVISIONS, readTieCandidates, saveTiePick, planTies, samePicks, buildTieStatements, buildTieUndoStatements,
  loadJobAliases, translateRecordsByJob,
};
