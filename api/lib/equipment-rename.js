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
 * preview says those names are left as they are.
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
 * What is said:
 *   - an old name the division holds nowhere (a typo, most often)
 *   - a VIN that is not 17 characters (fine for an older serial plate)
 *   - a truck or a pickup by name whose new name is not one, or the reverse
 *   - renaming the Inventory tab's default machine
 *   - names in a division this pass does not rename (Dust)
 *   - machines still on a list that no row claims (`unclaimed`)
 */
function checkRegister(rawRows, holding) {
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
    warnings.push({ message: `${later[d]} row${later[d] === 1 ? ' names' : 's name'} a ${LATER_DIVISIONS[d]} vehicle. ${LATER_DIVISIONS[d]} is not renamed by this pass yet, so those names stay as they are; they are kept with each machine's record.` });
  }

  // Each division's renames, and what each would collide with.
  const maps = {};
  for (const d of DIVISION_KEYS) {
    const map = {};
    for (const [ok, r] of byOld[d]) {
      if (!r.newName) continue;
      if (cellText(r.current[d]) === r.newName) continue; // already named so
      map[ok] = r.newName;
    }
    maps[d] = map;
    const held = holding ? holding[d] : new Map();
    const L = DIVISIONS[d].label;
    for (const [ok, r] of byOld[d]) {
      if (!r.newName) continue;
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
      if (isPickupName(from) && !isPickupName(r.newName)) {
        msg(`"${from}" counts as a pickup by its name, and "${r.newName}" does not. Its hours would move off the travel line onto the work. Put Pickup in the Type.`, warnings);
      } else if (!isPickupName(from) && isPickupName(r.newName)) {
        msg(`"${r.newName}" would count as a pickup by its name, and "${from}" did not: its hours would ride on the travel line.`, warnings);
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

/** A saved app_data value (api/data/[key].js PUT, or a PATCH's fields). */
async function renameForSave(sql, companyCode, key, value) {
  const plan = aliasPlanForKey(key);
  if (!plan || value == null || typeof value !== 'object') return value;
  try {
    const aliasMaps = await loadAliasMaps(sql, companyCode);
    if (!hasRenames(aliasMaps)) return value;
    let live = null;
    if (plan.kind === 'schedulerAssignments' || plan.kind === 'schedulerCrews') {
      try { live = await loadLiveNames(sql, companyCode); }
      catch (err) { console.error('[equipment-rename] list read failed (Scheduler renamed by division only):', err.message); }
    }
    return translateValueForKey(key, value, aliasMaps, live);
  } catch (err) {
    console.error('[equipment-rename] save left untranslated:', key, err.message);
    return value;
  }
}

/** Records naming one machine each in `field`, of one division (daily rows, Trucking tab entries). */
async function renameRecords(sql, companyCode, division, records, field) {
  if (!DIVISIONS[division] || !Array.isArray(records) || !records.length) return records;
  try {
    const map = (await loadAliasMaps(sql, companyCode))[division];
    if (!map || !Object.keys(map).length) return records;
    return translateRecords(records, map, field);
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
    const map = (await loadAliasMaps(sql, companyCode))[data.division];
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
 * posts to: its dest's, or the entry's own.
 */
async function renameSplitRows(sql, companyCode, rows, entryDivision) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  try {
    const maps = await loadAliasMaps(sql, companyCode);
    if (!hasRenames(maps)) return rows;
    let changed = false;
    const out = rows.map(r => {
      if (!r || typeof r !== 'object' || typeof r.equipment !== 'string' || !r.equipment) return r;
      const div = (r.dest && typeof r.dest === 'object' && r.dest.division) || entryDivision;
      const to = translateName(r.equipment, maps[div]);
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

  // The lists.
  const listKeys = DIVISION_KEYS.map(d => scoped(co, DIVISIONS[d].listKey));
  const lists = await sql`SELECT key, value FROM app_data WHERE key = ANY(${listKeys})`;
  for (const row of lists) {
    const d = DIVISION_KEYS.find(x => scoped(co, DIVISIONS[x].listKey) === row.key);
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

  return { holding, aliased, fuelTrucks, lastBatchId: lastBatch[0] && lastBatch[0].id != null ? String(lastBatch[0].id) : null };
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
  const withM = s.withMap ? `m AS (SELECT key AS k, value AS v FROM jsonb_each_text(${s.mapParam}::jsonb))` : '';
  return [
    {
      label: `${s.label}.backup`,
      text: `
        ${withM ? `WITH ${withM}` : ''}
        INSERT INTO equipment_rename_backup (batch_id, company_code, source, row_key, before)
        SELECT ${BATCH_ID}, ${coP}::text, ${srcP}::text, (${s.rowKey})::text, ${s.before}
        FROM   ${s.table} ${s.alias}${s.withMap ? ', m' : ''}
        WHERE  ${s.where}
        ON CONFLICT (batch_id, source, row_key) DO NOTHING`,
      params: [...p, co, s.source],
    },
    {
      label: s.label,
      text: `
        WITH ${withM ? `${withM},` : ''}
        u AS (UPDATE ${s.table} ${s.alias} SET ${s.set}${s.withMap ? ' FROM m' : ''} WHERE ${s.where} RETURNING 1)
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
 * The statement labelled 'batch' answers the new batch's id.
 */
function buildApplyStatements(co, maps, opts) {
  const o = opts || {};
  const stmts = [];
  const mapJson = d => JSON.stringify(maps[d] || {});
  const has = d => !!(maps[d] && Object.keys(maps[d]).length);

  // One rename at a time per company, and none over a rename that landed
  // after the sheet was checked: the checks were made against what it saw.
  stmts.push({ label: 'lock', text: `SELECT pg_advisory_xact_lock(hashtext('equipment-rename:' || $1::text)) IS NULL AS n`, params: [co] });
  stmts.push({
    label: 'unchanged',
    text: `SELECT CASE WHEN (SELECT MAX(id)::text FROM equipment_rename_batches WHERE company_code = $1) IS DISTINCT FROM $2::text
                       THEN ${refuse('another rename landed since this one was checked')} ELSE 0 END AS n`,
    params: [co, o.expectLastBatchId == null ? null : String(o.expectLastBatchId)],
  });
  stmts.push({
    label: 'batch',
    text: `INSERT INTO equipment_rename_batches (company_code, kind, divisions, maps, originals, undoes, applied_by)
           VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6::bigint, $7) RETURNING id::text AS n`,
    params: [co, o.kind || 'rename', JSON.stringify(o.divisions || DIVISION_KEYS.filter(has)),
             JSON.stringify(maps), JSON.stringify(o.originals || {}),
             o.undoes == null ? null : String(o.undoes), o.appliedBy || null],
  });

  for (const d of JOB_DIVISIONS) {
    if (!has(d)) continue;
    const L = DIVISIONS[d];
    for (const p of L.listPaths) stmts.push(...blobStatements(co, `${d}.list.${p}`, scoped(co, L.listKey), p, maps[d]));

    if (d === 'turf') {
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
    stmts.push(...blobStatements(co, 'quarry.list.equipment', scoped(co, DIVISIONS.quarry.listKey), 'equipment', maps.quarry));
    stmts.push(...placeStatements(co, {
      label: 'quarry.equipment_table', table: 'quarry_equipment', alias: 'q', source: 'quarry_equipment.name',
      rowKey: 'q.id', before: `jsonb_build_object('name', q.name)`,
      set: 'name = m.v, updated_at = NOW()',
      where: `q.company_code = $1 AND ${N('q.name')} = m.k`,
      withMap: true, mapParam: '$2', params: [co, mapJson('quarry')],
    }));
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
            in_service_date text, purchase_price numeric, fuel_truck_number text,
            app_names jsonb, notes text)),
        u AS (
          INSERT INTO equipment_units (company_code, unit_key, name, vin, make, model, type, model_year,
                 home_division, moves_between_divisions, status, ownership, internal_rate,
                 annual_payment, annual_depreciation, annual_insurance, annual_registration, annual_other,
                 in_service_date, purchase_price, fuel_truck_number, app_names, notes, updated_by, updated_at)
          SELECT $1, unit_key, name, vin, make, model, type, model_year, home_division,
                 COALESCE(moves_between_divisions, FALSE), status, ownership, internal_rate,
                 annual_payment, annual_depreciation, annual_insurance, annual_registration, annual_other,
                 in_service_date, purchase_price, fuel_truck_number, COALESCE(app_names, '{}'::jsonb), notes, $3, NOW()
          FROM s
          ON CONFLICT (company_code, unit_key) DO UPDATE SET
            name = EXCLUDED.name, vin = EXCLUDED.vin, make = EXCLUDED.make, model = EXCLUDED.model,
            type = EXCLUDED.type, model_year = EXCLUDED.model_year, home_division = EXCLUDED.home_division,
            moves_between_divisions = EXCLUDED.moves_between_divisions, status = EXCLUDED.status,
            ownership = EXCLUDED.ownership, internal_rate = EXCLUDED.internal_rate,
            annual_payment = EXCLUDED.annual_payment, annual_depreciation = EXCLUDED.annual_depreciation,
            annual_insurance = EXCLUDED.annual_insurance, annual_registration = EXCLUDED.annual_registration,
            annual_other = EXCLUDED.annual_other, in_service_date = EXCLUDED.in_service_date,
            purchase_price = EXCLUDED.purchase_price, fuel_truck_number = EXCLUDED.fuel_truck_number,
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

  // Every open job page reads its jobs and their rows again on the next
  // stamp it sees, and so takes the new names without a reload.
  const stamp = Number.isFinite(o.now) ? Math.trunc(o.now) : Date.now();
  for (const d of JOB_DIVISIONS) {
    if (!has(d)) continue;
    stmts.push({
      label: `${d}.job_index_stamp`,
      text: `
        WITH u AS (UPDATE app_data SET value = jsonb_set(value, '{_ts}', to_jsonb($2::bigint)), updated_at = NOW()
                   WHERE key = $1 AND jsonb_typeof(value) = 'object' RETURNING 1)
        SELECT COUNT(*)::int AS n FROM u`,
      params: [scoped(co, DIVISIONS[d].jobIndex), String(stamp)],
    });
  }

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
};
