'use strict';
/* Mathis data — the company's own registers: equipment, people, suppliers,
 * deadlines and the board, the document vault's file list, Procurement, and
 * the Executive division's Labor tab.
 *
 * Every read here is a fixed, parameterised query scoped to the company — a
 * company_code column, or for app_data (which has none) the "CODE:" key
 * prefix readBlob uses — and to the divisions the engine has already cleared
 * for this caller. Each dataset's gate is the gate of the endpoint and page
 * that show the same rows, cited beside it; where the page hides a tab the
 * endpoint would still answer, the page's narrower line is the one drawn.
 *
 * Left out on purpose:
 *   - the `suppliers` table. Nothing reads it (no page calls /api/suppliers,
 *     whose GET selects state/address/website columns the schema never
 *     added), and it is only a name mirror of turf's list. A division's
 *     suppliers are its lists blob's entries, which is what is read here.
 *   - equipment_list, cost_items, dust_company_locations: company_code is a
 *     late nullable column on the first two and absent from the third.
 *   - document contents, notes, storage keys and URLs; the trash. A listed
 *     document's id is read only to hand the browser a link that opens it
 *     through /api/document-download (engine `link`); it is never a field.
 *   - anything from the users table.
 */

const engine = require('./engine');
const auth = require('../auth');
const ctx = require('../mathis-context');
const report = require('../../executive/report');
const jobsData = require('./jobs');
const M = require('../equipment-metrics');
const rename = require('../equipment-rename');
const L = require('../labor-metrics');

const LABEL = {
  turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio',
  quarry: 'Quarry', dust: 'Dust Control', trucking: 'Trucking', intercompany: 'Intercompany',
  purchase_orders: 'Purchase Orders', unassigned: 'No home division',
};
const divisionLabel = d => LABEL[d] || d;

const JOB_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];
// The divisions' lists blobs (Manage Lists): crews, suppliers.
const LISTS_KEY = {
  turf: 'fct_lists', paving: 'fct_paving_lists', kiewit: 'fct_kiewit_lists',
  mansio: 'fct_mansio_lists', quarry: 'fct_quarry_lists',
};
// Where the company works; its calendar days are the ones dates are cut on.
// The queries below write it as the literal 'America/New_York' (fixed text,
// never a value spliced in), which is this.
const TZ = M.TZ;

// Read ceilings. Each read asks for one row more than it keeps, so a read that
// reached its ceiling says so (loadCapped) rather than passing for the whole.
const CAP = {
  documents: 20000,
  procurement: 20000,
  contacts: 10000,
  deadlines: 5000,
  board: 5000,
  directory: 5000,
  equipmentHours: 20000,
};

// Swapped out by scripts/test-mathis-data-company.js, never at run time.
const deps = {
  today: () => M.todayIn(TZ),
  readJobLists: jobsData.readJobLists,
};

const str = v => (v == null ? '' : String(v)).trim();
const numOrNull = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const pct = v => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 10);
const blobKey = (c, key) => `${c.companyCode}:${key}`;

/** Job names for the job divisions among `divisions`: Map "<division>|<id>" → { job, job_number }. */
async function jobNames(c, divisions) {
  const jobDivs = divisions.filter(d => JOB_DIVISIONS.includes(d));
  const names = new Map();
  if (!jobDivs.length) return { names, unreadable: [] };
  const { lists, unreadable } = await deps.readJobLists(c, jobDivs);
  for (const [d, list] of lists) {
    for (const p of list) names.set(`${d}|${p.id}`, { job: report.projName(p), job_number: report.projJob(p) || null });
  }
  return { names, unreadable: unreadable.slice() };
}

/**
 * Each requested lists blob's `field` array, per division. A division whose
 * blob is not an object, or whose field is there but not a list, is
 * unreadable — never an empty list. No blob at all is a list never saved.
 */
async function readListsField(c, divisions, field) {
  const keys = divisions.map(d => blobKey(c, LISTS_KEY[d]));
  const rows = await c.sql`
    SELECT key, jsonb_typeof(value) AS kind, value -> ${field}::text AS list
      FROM app_data
     WHERE key = ANY(${keys})`;
  const out = new Map();
  const unreadable = [];
  for (const d of divisions) {
    const r = rows.find(x => x.key === blobKey(c, LISTS_KEY[d]));
    if (!r || r.kind === 'null' || r.kind == null) { out.set(d, []); continue; }
    if (r.kind !== 'object' || (r.list != null && !Array.isArray(r.list))) { unreadable.push(d); continue; }
    out.set(d, Array.isArray(r.list) ? r.list : []);
  }
  return { lists: out, unreadable };
}

// ── Equipment ──────────────────────────────────────────────────────────────

/** The division a register row's Home Division names, by key. */
function homeKey(raw) {
  const k = rename.homeDivisionKey(raw);
  if (k) return k;
  const h = str(raw).toLowerCase();
  if (/\bdust\b/.test(h)) return 'dust';
  if (/\btruck/.test(h)) return 'trucking';
  return 'unassigned';
}

const EQUIP_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio', 'quarry', 'dust', 'trucking', 'unassigned'];

// api/equipment-utilization.js:29-36, word for word.
const isCompanyAdmin = p => !!p && (p.role === 'admin' || !!p.isPlatformAdmin);
function canSeeEquipCosts(authz, focus) {
  if (isCompanyAdmin(authz)) return true;
  if (auth.hasDivisionAccess(authz, 'executive')) return true;
  const role = authz && authz.divisionRoles && typeof authz.divisionRoles === 'object' ? authz.divisionRoles[focus] : null;
  return focus !== 'all' && (role === 'admin' || role === 'level3');
}

/**
 * A caller's level in one division's machines, as api/equipment-utilization.js
 * draws it: the whole company (every home division, costs included) takes the
 * Executive division (:64-65); a division's own machines take that division
 * (:66-69) and are one of the five that log hours; the costs take
 * canSeeEquipCosts (:75). Dust and Trucking units, and machines with no home
 * division, are only ever in the whole-company view. A sales login is held
 * below the dataset's floor: it has no equipment tab and is kept off
 * operating figures.
 *
 * On a job division's page the machines are the Equipment Utilization tab,
 * which Turf hides below level 3 (and Paving and Kiewit leave open to level 1
 * and 2): a division-level login reads them only where that tab is open to it
 * (mathis-context.js JOB_PAGE_TABS). The Executive division's company-wide
 * view is its own page, so it is not held to a job page's tabs — but Mathis
 * gives an Executive holder only the divisions it holds, and none it holds
 * at sales, where that page gives every division to any Executive grant.
 */
function equipTierIn(authz, d) {
  if (!authz) return null;
  // The Executive page's company-wide view, as the rollup gives it
  // (mathis-digests rollupView): every division the login HOLDS, costs
  // included, but none it holds at sales, and none it was not granted —
  // Executive is not a key to another division. Machines with no home
  // division belong to no division, so the company-wide view has them.
  if (auth.hasDivisionAccess(authz, 'executive')) {
    if (d === 'unassigned') return 'full';
    if (ctx.resolveDivision(d, authz) === d && !auth.isSalesIn(authz, d)) return 'full';
  }
  if (!M.HOUR_DIVISIONS.includes(d)) return null;
  if (!auth.hasDivisionAccess(authz, d)) return null;
  if (auth.isSalesIn(authz, d)) return 'sales';
  if (!ctx.tabVisible(authz, d, 'equip')) return null;
  return canSeeEquipCosts(authz, d) ? 'full' : 'basic';
}

// How a division the caller holds but equipTierIn shuts out is explained
// (engine heldBelow): only a division they hold is ever named — and that
// includes the division that opens the company-wide view, which a login
// without it is told about only as "company-wide equipment access".
const equipNeedWords = d => {
  if (!M.HOUR_DIVISIONS.includes(d)) {
    return 'company-wide equipment access — the Equipment pages list these machines only in the company-wide view — rather than a level';
  }
  const t = ctx.JOB_PAGE_TABS[d];
  if (t && !t.level1.includes('equip')) {
    return 'level 3 or admin (this division\'s Equipment Utilization tab is not shown at level 1, level 2 or the sales level)';
  }
  return 'level 1 or above (the sales level has no equipment tab)';
};

const equipmentRegister = {
  key: 'equipment_register',
  label: 'Equipment register',
  about: 'every machine on the equipment register by its home division — name, VIN, make, model, type, year, status, ownership, in-service date, odometer; for those who see equipment costs also its internal hourly rate and yearly ownership costs',
  divisions: EQUIP_DIVISIONS,
  divisionLabel,
  tierIn: equipTierIn,
  needWords: equipNeedWords,
  minTier: 'basic',
  // The job pages' tab is checked in equipTierIn, which the Executive
  // division's company-wide view passes by its own page.
  tabs: 'any',
  dateField: 'in_service_date',
  fields: {
    division:        { type: 'text', label: 'Home division' },
    machine:         { type: 'text', label: 'Machine' },
    vin:             { type: 'text', label: 'VIN' },
    make:            { type: 'text', label: 'Make' },
    model:           { type: 'text', label: 'Model' },
    type:            { type: 'text', label: 'Type' },
    model_year:      { type: 'number', label: 'Year' },
    status:          { type: 'text', label: 'Status' },
    ownership:       { type: 'text', label: 'Ownership' },
    in_fleet:        { type: 'bool', label: 'In fleet' },
    moves_between_divisions: { type: 'bool', label: 'Moves between divisions' },
    in_service_date: { type: 'date', label: 'In service' },
    odometer_miles:  { type: 'number', label: 'Odometer (mi)',
      noSum: 'an odometer is the reading on one machine\'s clock as of odometer_as_of, not miles in any period, so readings of different machines do not add.' },
    odometer_as_of:  { type: 'date', label: 'Odometer as of' },
    internal_rate:        { type: 'price', need: 'full', label: 'Internal rate ($/hr)',
      noSum: 'internal_rate is the hourly rate a machine charges to jobs, and rates do not add. avg is only the plain average of the machines\' rates.' },
    annual_payment:       { type: 'money', need: 'full', label: 'Payment / lease (yr)' },
    annual_depreciation:  { type: 'money', need: 'full', label: 'Depreciation (yr)' },
    annual_insurance:     { type: 'money', need: 'full', label: 'Insurance (yr)' },
    annual_registration:  { type: 'money', need: 'full', label: 'Registration (yr)' },
    annual_other:         { type: 'money', need: 'full', label: 'Other (yr)' },
    annual_ownership_cost: { type: 'money', need: 'full', label: 'Ownership cost (yr)' },
    break_even_hours_year: { type: 'number', need: 'full', label: 'Break-even hours (yr)' },
  },
  defaultColumns: ['division', 'machine', 'type', 'make', 'model', 'model_year', 'status', 'ownership', 'internal_rate', 'annual_ownership_cost'],
  limits: [
    'This is the register (the equipment register sheet as loaded), one row per machine, filed under its HOME division. A machine that also works for other divisions is still listed once, under its home. It carries no hours: hours and utilization are equipment_utilization (per machine per year) and equipment_hours (by division and month).',
    'annual_ownership_cost is payment or lease + depreciation + insurance + registration + other, a year; null when none of the five is on the register (unknown, not free). break_even_hours_year is that cost over the internal rate: the hours a year the machine must charge to jobs to pay for owning it.',
    'internal_rate is the hourly rate charged to jobs. Rates and ownership costs are only for company admins, logins with company-wide equipment access, and a division\'s level 3 and admin, as on the Equipment pages.',
    'in_fleet is false for a machine whose status is sold or retired. Machines whose home division logs no machine hours, and machines with no home division, are listed only in the company-wide view.',
    'date_from/date_to select machines by in_service_date; a machine with no in-service date on the register falls outside any window.',
  ],
  async load(c, scope) {
    const units = await M.readRegister(c.sql, c.companyCode);
    const rows = [];
    for (const u of units) {
      const division = homeKey(u.home_division);
      if (!scope.divisions.includes(division)) continue;
      const cost = M.annualCost(u);
      const rate = numOrNull(u.internal_rate);
      rows.push({
        division,
        machine: u.name,
        vin: u.vin || null,
        make: u.make || null,
        model: u.model || null,
        type: u.type || null,
        model_year: numOrNull(u.model_year),
        status: u.status || null,
        ownership: u.ownership || null,
        in_fleet: !/^(sold|retired)\b/i.test(str(u.status)),
        moves_between_divisions: !!u.moves_between_divisions,
        in_service_date: /^\d{4}-\d{2}-\d{2}$/.test(str(u.in_service_date)) ? str(u.in_service_date) : null,
        odometer_miles: numOrNull(u.odometer_miles),
        // When the register row was last written: the office's day of that
        // moment, not UTC's (an evening update is still that day here).
        odometer_as_of: u.odometer_miles != null && u.updated_at ? engine.officeDayOf(u.updated_at instanceof Date ? u.updated_at : String(u.updated_at)) : null,
        internal_rate: rate,
        annual_payment: numOrNull(u.annual_payment),
        annual_depreciation: numOrNull(u.annual_depreciation),
        annual_insurance: numOrNull(u.annual_insurance),
        annual_registration: numOrNull(u.annual_registration),
        annual_other: numOrNull(u.annual_other),
        annual_ownership_cost: cost,
        break_even_hours_year: cost != null && rate > 0 ? Math.round((cost / rate) * 10) / 10 : null,
      });
    }
    return { rows };
  },
};

const USE_STATE = {
  idle: 'idle', gone: 'sold or retired', 'not-in-service': 'not in service yet',
  unregistered: 'not on the register', covering: 'used', short: 'used', 'no-cost': 'used', used: 'used',
};
const RECOVERY_STATE = { covering: 'covering its cost', short: 'below break-even', 'no-cost': 'no cost on the register', idle: 'idle' };

const equipmentUtilization = {
  key: 'equipment_utilization',
  label: 'Equipment utilization',
  about: 'each machine\'s utilization for the current year to date and for last year, as the Equipment tabs work it out — hours charged to jobs in every division, days used, jobs, available hours and utilization %; for those who see equipment costs also what jobs were charged, ownership cost to date, break-even hours, recovery % and shortfall',
  divisions: EQUIP_DIVISIONS,
  divisionLabel,
  tierIn: equipTierIn,
  needWords: equipNeedWords,
  minTier: 'basic',
  // The job pages' tab is checked in equipTierIn, which the Executive
  // division's company-wide view passes by its own page.
  tabs: 'any',
  fields: {
    year:            { type: 'number', label: 'Year' },
    through:         { type: 'date', label: 'Figures through' },
    division:        { type: 'text', label: 'Home division' },
    machine:         { type: 'text', label: 'Machine' },
    on_register:     { type: 'bool', label: 'On register' },
    type:            { type: 'text', label: 'Type' },
    make:            { type: 'text', label: 'Make' },
    model:           { type: 'text', label: 'Model' },
    status:          { type: 'text', label: 'Status' },
    ownership:       { type: 'text', label: 'Ownership' },
    in_fleet:        { type: 'bool', label: 'In fleet' },
    use_state:       { type: 'text', label: 'Use' },
    hours:           { type: 'number', label: 'Hours' },
    days_used:       { type: 'number', label: 'Days used' },
    jobs:            { type: 'number', label: 'Jobs' },
    last_used:       { type: 'date', label: 'Last used' },
    available_hours: { type: 'number', label: 'Available hours' },
    utilization_pct: { type: 'number', label: 'Utilization %',
      noSum: 'utilization_pct is one machine\'s share of its own available hours, so percents of different machines do not add; avg is only the plain average of the machines\' percents.' },
    charged:              { type: 'money', need: 'full', label: 'Charged to jobs' },
    internal_rate:        { type: 'price', need: 'full', label: 'Internal rate ($/hr)',
      noSum: 'internal_rate is the hourly rate a machine charges to jobs, and rates do not add. avg is only the plain average of the machines\' rates.' },
    annual_ownership_cost: { type: 'money', need: 'full', label: 'Ownership cost (yr)' },
    ownership_cost_to_date: { type: 'money', need: 'full', label: 'Ownership cost to date' },
    break_even_hours_year:    { type: 'number', need: 'full', label: 'Break-even hours (yr)' },
    break_even_hours_to_date: { type: 'number', need: 'full', label: 'Break-even hours to date' },
    earned:          { type: 'money', need: 'full', label: 'Earned (hours × rate)' },
    recovery_pct:    { type: 'number', need: 'full', label: 'Recovery %',
      noSum: 'recovery_pct is one machine\'s earned over its ownership cost, so percents of different machines do not add. A fleet\'s recovery is metric ratio earned per annual_ownership_cost (×100) where both are on the rows; avg is only the plain average of the machines\' percents.' },
    shortfall:       { type: 'money', need: 'full', label: 'Shortfall' },
    recovery_state:  { type: 'text', need: 'full', label: 'Cost recovery' },
  },
  defaultColumns: ['year', 'division', 'machine', 'hours', 'available_hours', 'utilization_pct', 'use_state', 'recovery_pct', 'shortfall'],
  limits: [
    'There is one row per machine PER YEAR: the current year to date and last year in full. ALWAYS filter year (eq) or group by year — a total across both years counts every machine twice. No other year is available here, and date_from/date_to are not accepted: the figures are by calendar year.',
    'hours are every hour the machine worked in ANY division (every division\'s daily entries, the job Trucking tabs, the haul log\'s hauls and the pad-visit log\'s vehicles, both matched to the machine by unit number), filed under the machine\'s HOME division. For hours by the division that used the machine, or by month, use equipment_hours.',
    'available_hours are the work days of the year so far (Monday to Friday less six holidays, from the in-service date if later) times the company\'s hours per work day. Utilization of a group is sum(hours) over sum(available_hours) — metric ratio hours per available_hours, ×100 — never the average of utilization_pct.',
    'The Equipment tab\'s fleet totals count only machines on the register (on_register true), in the fleet (in_fleet true) and in service (use_state not "not in service yet"); filter the same way to match them. Rows with on_register false are names that charged hours but match no register machine.',
    'recovery_pct is hours over break-even hours to date: 100 means the machine has paid for owning it so far this year. shortfall is ownership cost to date less what its hours earned at its rate (never below 0). A machine with no ownership cost or no rate on the register has null recovery — unknown, not 0%.',
    'charged is what jobs were charged for the machine (each daily row\'s equipment total), already part of those jobs\' cost. Every cost field here is only for company admins, logins with company-wide equipment access, and a division\'s level 3 and admin.',
  ],
  async load(c, scope) {
    const today = deps.today();
    const thisYear = Number(today.slice(0, 4));
    const [settings, units] = await Promise.all([M.readSettings(c.sql, c.companyCode), M.readRegister(c.sql, c.companyCode)]);
    const rows = [];
    for (const year of [thisYear, thisYear - 1]) {
      const per = M.periodFor(year, today);
      const { hours } = await M.readAllHours(c.sql, c.companyCode, per, units);
      const rep = M.buildReport({ units, hours, per, hoursPerDay: settings.hoursPerDay, focus: 'all', costs: true });
      for (const m of rep.machines) {
        const division = m.onRegister ? homeKey(m.homeDivision) : m.homeDivision;
        if (!scope.divisions.includes(division)) continue;
        rows.push({
          year,
          through: per.to,
          division,
          machine: m.name,
          on_register: m.onRegister,
          type: m.type || null,
          make: m.make || null,
          model: m.model || null,
          status: m.status || null,
          ownership: m.ownership || null,
          in_fleet: m.inFleet,
          use_state: USE_STATE[m.state] || m.state,
          hours: m.hours,
          days_used: m.days,
          jobs: m.jobs,
          last_used: m.lastUsed,
          available_hours: m.availableHours,
          utilization_pct: pct(m.utilization),
          charged: m.charged,
          internal_rate: m.rate,
          annual_ownership_cost: m.annualCost,
          ownership_cost_to_date: m.costToDate,
          break_even_hours_year: m.breakEvenYear,
          break_even_hours_to_date: m.breakEvenToDate,
          earned: m.earned,
          recovery_pct: pct(m.recovery),
          shortfall: m.shortfall,
          recovery_state: m.onRegister ? (RECOVERY_STATE[m.state] || null) : null,
        });
      }
    }
    return { rows };
  },
};

const equipmentHours = {
  key: 'equipment_hours',
  label: 'Equipment hours',
  about: 'hours each machine charged to jobs, by the division that used it and by month — every source of machine hours the Equipment tabs count, under the register\'s machine name',
  divisions: M.FOCUS_DIVISIONS,
  divisionLabel,
  tierIn: equipTierIn,
  needWords: equipNeedWords,
  minTier: 'basic',
  // The job pages' tab is checked in equipTierIn, which the Executive
  // division's company-wide view passes by its own page.
  tabs: 'any',
  dateField: 'month',
  fields: {
    month:         { type: 'date', label: 'Month' },
    division:      { type: 'text', label: 'Division (used by)' },
    machine:       { type: 'text', label: 'Machine' },
    on_register:   { type: 'bool', label: 'On register' },
    home_division: { type: 'text', label: 'Home division' },
    hours:         { type: 'number', label: 'Hours' },
    days:          { type: 'number', label: 'Days used' },
  },
  defaultColumns: ['month', 'division', 'machine', 'home_division', 'hours', 'days'],
  limits: [
    'One row per machine, per division that used it, per month. `month` is the first day of the month, or date_from when the window starts later in that month; group by month:month, month:quarter or month:year for periods.',
    'With no date_from these are ALL the hours on record; with one, only hours on or after it, and so on for date_to. Nothing after today is counted.',
    'A machine is matched to the register by its name in the app or the name its division\'s list had before the rename; on_register false means the name matches no register machine (often a generic name like "Pickup", which may be several machines). home_division is the register\'s, as a division key; null off the register.',
    'Hauls from the haul log, and vehicles on the pad-visit log, are matched by their unit number to the register machine whose VIN ends in it; a unit no machine answers to is listed under its own name ("Unit <number>", or the vehicle and its unit), on_register false. A machine logged on the same day in more than one place counts its longest record once: the hours logged by hand on a job, then the pad-visit log\'s beyond those, then the haul log\'s beyond both.',
    'days counts the distinct dates the machine has hours in that division and month; days across divisions can overlap, so do not add them up across divisions for a machine.',
    'Hours only — no available hours or cost here. Utilization and cost recovery are in equipment_utilization; what each entry charged is daily_entries.equip_cost.',
  ],
  async load(c, scope) {
    const today = deps.today();
    const from = scope.from || '1990-01-01';
    const to = scope.to && scope.to < today ? scope.to : today;
    if (from > to) return { rows: [] };
    const per = { from, to, started: true };
    const units = await M.readRegister(c.sql, c.companyCode);
    const { hours } = await M.readAllHours(c.sql, c.companyCode, per, units);
    // The register's names as buildReport matches them (api/lib/equipment-metrics.js).
    const byName = new Map(), byOld = new Map();
    for (const u of units) {
      byName.set(rename.normName(u.name), u);
      const names = u.app_names && typeof u.app_names === 'object' ? u.app_names : {};
      for (const [d, n] of Object.entries(names)) if (rename.normName(n)) byOld.set(`${d}|${rename.normName(n)}`, u);
    }
    const acc = new Map();
    for (const [k, e] of hours) {
      if (!scope.divisions.includes(e.division)) continue;
      const u = e.loose ? null : byName.get(e.norm) || byOld.get(k) || null;
      const id = u ? `u:${u.unit_key}` : `n:${e.norm}`;
      for (const [mo, h] of Object.entries(e.slot.months)) {
        const key = `${e.division}|${id}|${mo}`;
        let a = acc.get(key);
        if (!a) {
          const first = `${mo}-01`;
          acc.set(key, (a = {
            month: first < from ? from : first,
            division: e.division,
            machine: u ? u.name : e.name,
            on_register: !!u,
            home_division: u ? homeKey(u.home_division) : null,
            hours: 0,
            dates: new Set(),
          }));
        }
        a.hours += h;
        for (const d of e.slot.dates) if (String(d).startsWith(mo)) a.dates.add(String(d));
      }
    }
    const all = [...acc.values()].map(a => ({
      month: a.month, division: a.division, machine: a.machine, on_register: a.on_register,
      home_division: a.home_division, hours: Math.round(a.hours * 100) / 100, days: a.dates.size,
    }));
    const capped = all.length > CAP.equipmentHours;
    return { rows: capped ? all.slice(0, CAP.equipmentHours) : all, capped };
  },
};

// ── People ─────────────────────────────────────────────────────────────────

const rateOf = (o, ...names) => {
  for (const n of names) if (o && o[n] != null && o[n] !== '') return numOrNull(o[n]);
  return null;
};

const employees = {
  key: 'employees',
  label: 'Employees (division crew lists)',
  about: 'each division\'s crew list as its Manage Lists holds it — name and job class; at level 3 and admin also the prevailing and non-prevailing pay rates, or the single rate a list keeps',
  divisions: ['turf', 'paving', 'kiewit', 'mansio', 'quarry'],
  divisionLabel,
  minTier: 'sales',
  // Names are on the job card (Assigned Employees), the Schedule tab's crew
  // and Daily Entry's picker; the rates are Manage Lists', below level 3 nowhere.
  tabs: ['info', 'schedule', 'mob-entry'],
  fields: {
    division:            { type: 'text', need: 'sales', label: 'Division' },
    name:                { type: 'text', need: 'sales', label: 'Name' },
    job_class:           { type: 'text', need: 'sales', label: 'Job class' },
    prevailing_rate:     { type: 'price', need: 'full', label: 'Prevailing rate',
      noSum: 'a pay rate is dollars per hour for one person, and rates do not add; avg is only the plain average of the people\'s rates.' },
    non_prevailing_rate: { type: 'price', need: 'full', label: 'Non-prevailing rate',
      noSum: 'a pay rate is dollars per hour for one person, and rates do not add; avg is only the plain average of the people\'s rates.' },
    rate:                { type: 'price', need: 'full', label: 'Rate',
      noSum: 'a pay rate is dollars per hour for one person, and rates do not add; avg is only the plain average of the people\'s rates.' },
  },
  defaultColumns: ['division', 'name', 'job_class', 'prevailing_rate', 'non_prevailing_rate', 'rate'],
  limits: [
    'One row per person per division list: someone on two divisions\' lists is two rows. To count people across divisions use count_distinct on name.',
    'Which rate a job pays is the JOB\'s prevailing-wage flag, not the person\'s: give both rates rather than calling one of them "their rate". `rate` is a list\'s single rate, for a list that keeps one rate rather than two; null where the list has none.',
    'Pay rates are level 3 and admin only, in each division, as on the pages (Manage Lists). If a division is in excludedDivisions for a rate question, say rates are not available at the user\'s level there — never that there are none on file, and never estimate one.',
    'This is the list of who CAN be put on a job, not who worked: hours worked are daily_entries (labor_hours, employee). Phone numbers and supervisors are employee_directory.',
  ],
  async load(c, scope) {
    const { lists, unreadable } = await readListsField(c, scope.divisions, 'employees');
    const rows = [];
    for (const d of scope.divisions) {
      const seen = new Set();
      for (const e of lists.get(d) || []) {
        const o = e && typeof e === 'object' ? e : null;
        const name = str(typeof e === 'string' ? e : (o && o.name));
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        rows.push({
          division: d,
          name,
          job_class: o ? (str(o.job_class || o.jobClass) || null) : null,
          prevailing_rate: rateOf(o, 'prevailing_rate', 'pw_rate', 'pwRate'),
          non_prevailing_rate: rateOf(o, 'non_prevailing_rate', 'non_pw_rate', 'nonPwRate'),
          rate: rateOf(o, 'rate'),
        });
      }
    }
    return { rows, unreadable };
  },
};

/**
 * The Team Directory: GET /api/employees (the GET branch of api/employees.js,
 * requireAuth only; api/lib/roster.js readEmployeeRoster) and divisions.html's
 * Team Directory, open to every login. Held here to callers with a division
 * that is not field-side only: Mathis answers a field-only user about their
 * own rows (mathis-context.js FIELD_ONLY), and a colleague's cell number is
 * not one.
 */
function directoryAccess(authz) {
  if (!authz || !authz.userId || !authz.companyCode) return null;
  const scope = ctx.divisionScope(authz);
  if (!scope.length || ctx.isFieldOnly(scope)) return null;
  return 'basic';
}

const ROSTER_LISTS = [['paving', 'Paving'], ['kiewit', 'Kiewit Pinetree'], ['mansio', 'Kiewit Mansio']];
// A crew list in a division the caller does not hold is never named: the
// person is still listed (the Team Directory is open to every login), with
// this in place of the list's name, and a list that could not be read is
// "a division crew list".
const OTHER_ROSTER = 'Another crew list';
const OTHER_UNREADABLE = 'a division crew list';

const employeeDirectory = {
  key: 'employee_directory',
  label: 'Employee directory',
  about: 'the company\'s people as the Team Directory lists them — name, job class, supervisor and driver flags, cell number, email, who they report to, and which rosters name them; no pay',
  access: directoryAccess,
  minTier: 'basic',
  // A crew list is named only for a division the asker holds (rosterName
  // below), so the rows turn on those holdings: recorded with the answer as
  // the roster divisions held then (../mathis-share.js).
  askerShaped: true,
  shapedBy: authz => {
    const held = new Set(ctx.divisionScope(authz));
    return ROSTER_LISTS.map(([d]) => d).concat(['quarry']).filter(d => held.has(d)).map(d => ({ key: `n:${d}` }));
  },
  fields: {
    name:       { type: 'text', label: 'Name' },
    job_class:  { type: 'text', label: 'Job class' },
    supervisor: { type: 'bool', label: 'Supervisor' },
    driver:     { type: 'bool', label: 'Driver' },
    phone:      { type: 'text', label: 'Cell' },
    email:      { type: 'text', label: 'Email' },
    reports_to: { type: 'text', label: 'Reports to' },
    rosters:    { type: 'text', label: 'Rosters' },
  },
  defaultColumns: ['name', 'job_class', 'supervisor', 'driver', 'phone', 'email', 'reports_to', 'rosters'],
  limits: [
    'One row per name across the company roster (the employees table) and the divisions\' own crew lists, matched without case. `rosters` names the company roster and the crew lists of divisions this user holds; "Another crew list" is a list in a division they do not hold — the person is on it, but which list is not theirs to be told.',
    'Supervisor and driver flags, cell, email and reports_to live only on the company roster; a person only on a division list has none yet — say not recorded, not that they have none.',
    'A one-word lower-case name (like "smithj") is a login\'s role row on the company roster, not a separate person.',
    'There is no pay here. Rates are in the employees dataset, level 3 and admin only.',
  ],
  async load(c) {
    const cap = CAP.directory + 1;
    const [table, lists, quarry] = await Promise.allSettled([
      c.sql`
        SELECT name, job_class, is_supervisor, is_driver, phone, email, supervisor_name
          FROM employees
         WHERE company_code = ${c.companyCode} AND active = TRUE
         ORDER BY sort_order ASC, name ASC
         LIMIT ${cap}`,
      readListsField(c, ROSTER_LISTS.map(([d]) => d), 'employees'),
      c.sql`SELECT name FROM quarry_employees WHERE company_code = ${c.companyCode} ORDER BY sort_order, name LIMIT ${cap}`,
    ]);
    // The company roster is the directory: without it there is nothing to say.
    if (table.status === 'rejected') throw table.reason;
    // The divisions this caller holds: only their crew lists are named.
    const held = new Set(ctx.divisionScope(c.authz));
    const rosterName = (d, label) => (held.has(d) ? label : OTHER_ROSTER);
    const unreadable = [];
    const cannotRead = (d, label) => {
      const what = held.has(d) ? `${label} crew list` : OTHER_UNREADABLE;
      if (!unreadable.includes(what)) unreadable.push(what);
    };
    const byName = new Map();
    // A name is one person, matched without case; the first source to name
    // them gives their details (the company roster is read first), as
    // readEmployeeRoster in api/lib/roster.js does.
    const add = (rawName, roster, fields) => {
      const name = str(rawName);
      if (!name) return;
      const k = name.toLowerCase();
      let p = byName.get(k);
      if (!p) {
        byName.set(k, (p = { name, job_class: null, supervisor: null, driver: null, phone: null, email: null, reports_to: null, rosters: [] }));
        Object.assign(p, fields || {});
      }
      if (!p.rosters.includes(roster)) p.rosters.push(roster);
    };
    const rows = table.value.length > CAP.directory ? table.value.slice(0, CAP.directory) : table.value;
    let capped = table.value.length > CAP.directory;
    for (const r of rows) {
      add(r.name, 'Company roster', {
        job_class: str(r.job_class) || null,
        supervisor: r.is_supervisor === true,
        driver: r.is_driver === true,
        phone: str(r.phone) || null,
        email: str(r.email) || null,
        reports_to: str(r.supervisor_name) || null,
      });
    }
    if (lists.status === 'rejected') {
      for (const [d, label] of ROSTER_LISTS) cannotRead(d, label);
    } else {
      for (const d of lists.value.unreadable) cannotRead(d, divisionLabel(d));
      for (const [d, label] of ROSTER_LISTS) {
        for (const e of lists.value.lists.get(d) || []) {
          const o = e && typeof e === 'object' ? e : null;
          add(o ? o.name : e, rosterName(d, label), { job_class: o ? (str(o.job_class) || null) : null });
        }
      }
    }
    if (quarry.status === 'rejected') cannotRead('quarry', 'Quarry');
    else {
      if (quarry.value.length > CAP.directory) capped = true;
      for (const r of quarry.value.slice(0, CAP.directory)) add(r.name, rosterName('quarry', 'Quarry'), null);
    }
    // A list named for a held division, or the company roster, says where
    // the person is; "Another crew list" only stands when nothing else does.
    const rostersOf = list => {
      const named = list.filter(r => r !== OTHER_ROSTER);
      return named.length ? named.join(', ') : OTHER_ROSTER;
    };
    const out = [...byName.values()]
      .map(p => ({ ...p, rosters: rostersOf(p.rosters) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { rows: out, unreadable, capped };
  },
};

// ── Suppliers ──────────────────────────────────────────────────────────────

// The page's supplier key (api/supplier-contacts.js supKey): spacing folded, case ignored.
const supKey = v => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().toLowerCase();

// api/supplier-contacts.js and api/procurement.js: the division's own role,
// any level but sales, in the four job divisions (outside Turf, level 3 and
// up only; each dataset's tabs ask the same). The engine's tierIn gives a
// sales login 'sales', below these datasets' floor.
const SUPPLIER_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];

const suppliers = {
  key: 'suppliers',
  label: 'Suppliers',
  about: 'each job division\'s supplier list (Admin → Suppliers, level 3 and admin) — name, state, address, phone, website, and how many contacts are saved for the supplier',
  divisions: SUPPLIER_DIVISIONS,
  divisionLabel,
  minTier: 'basic',
  // Admin → Suppliers, which every job page hides below level 3. The names a
  // level 1 or 2 sees are on purchase orders and Procurement lines.
  tabs: ['supplier'],
  fields: {
    division: { type: 'text', label: 'Division' },
    supplier: { type: 'text', label: 'Supplier' },
    state:    { type: 'text', label: 'State' },
    address:  { type: 'text', label: 'Address' },
    phone:    { type: 'text', label: 'Phone' },
    website:  { type: 'text', label: 'Website' },
    contacts: { type: 'number', label: 'Contacts saved' },
  },
  defaultColumns: ['division', 'supplier', 'state', 'phone', 'website', 'contacts'],
  limits: [
    'Each division keeps its own supplier list, so one supplier can be a row in several divisions. Count suppliers across divisions with count_distinct on supplier.',
    'This is who the division buys from, not what was spent: spend with a supplier is the purchase orders and daily_entries.material_cost by supplier.',
    'The people at each supplier are in supplier_contacts.',
  ],
  async load(c, scope) {
    const [{ lists, unreadable }, counts] = await Promise.all([
      readListsField(c, scope.divisions, 'suppliers'),
      c.sql`
        SELECT division, supplier_name, COUNT(*)::int AS n
          FROM supplier_contacts
         WHERE company_code = ${c.companyCode} AND division = ANY(${scope.divisions}) AND deleted_at IS NULL
         GROUP BY division, supplier_name`,
    ]);
    const n = new Map();
    for (const r of counts) {
      const k = `${r.division}|${supKey(r.supplier_name)}`;
      n.set(k, (n.get(k) || 0) + Number(r.n || 0));
    }
    const rows = [];
    for (const d of scope.divisions) {
      const seen = new Set();
      for (const s of lists.get(d) || []) {
        const o = s && typeof s === 'object' ? s : {};
        const name = str(typeof s === 'string' ? s : o.name);
        const k = supKey(name);
        if (!name || seen.has(k)) continue;
        seen.add(k);
        rows.push({
          division: d, supplier: name,
          state: str(o.state) || null, address: str(o.address) || null,
          phone: str(o.phone) || null, website: str(o.website) || null,
          contacts: n.get(`${d}|${k}`) || 0,
        });
      }
    }
    return { rows, unreadable };
  },
};

const supplierContacts = {
  key: 'supplier_contacts',
  label: 'Supplier contacts',
  about: 'the people saved at each supplier a job division buys from (Procurement and Admin → Suppliers) — supplier, name, email, phone, when added',
  divisions: SUPPLIER_DIVISIONS,
  divisionLabel,
  minTier: 'basic',
  tabs: ['procurement', 'supplier'],
  dateField: 'added',
  fields: {
    division: { type: 'text', label: 'Division' },
    supplier: { type: 'text', label: 'Supplier' },
    name:     { type: 'text', label: 'Name' },
    email:    { type: 'text', label: 'Email' },
    phone:    { type: 'text', label: 'Phone' },
    added:    { type: 'date', label: 'Added' },
    updated:  { type: 'date', label: 'Last changed' },
  },
  defaultColumns: ['division', 'supplier', 'name', 'email', 'phone'],
  limits: [
    'A contact belongs to a supplier by the supplier\'s NAME within one division. The email column is kept as typed and sometimes holds a phone number.',
    'date_from/date_to select contacts by when they were added.',
  ],
  async load(c, scope) {
    const from = scope.from || null, to = scope.to || null;
    const cap = CAP.contacts + 1;
    const raw = await c.sql`
      SELECT division, supplier_name, name, email, phone,
             (created_at AT TIME ZONE 'America/New_York')::date::text AS added,
             (updated_at AT TIME ZONE 'America/New_York')::date::text AS updated
        FROM supplier_contacts
       WHERE company_code = ${c.companyCode} AND division = ANY(${scope.divisions}) AND deleted_at IS NULL
         AND (${from}::date IS NULL OR (created_at AT TIME ZONE 'America/New_York')::date >= ${from}::date)
         AND (${to}::date IS NULL OR (created_at AT TIME ZONE 'America/New_York')::date <= ${to}::date)
       ORDER BY lower(supplier_name), lower(name), id
       LIMIT ${cap}`;
    const capped = raw.length > CAP.contacts;
    const rows = (capped ? raw.slice(0, CAP.contacts) : raw).map(r => ({
      division: r.division, supplier: r.supplier_name, name: r.name || null,
      email: r.email || null, phone: r.phone || null, added: r.added, updated: r.updated,
    }));
    return { rows, capped };
  },
};

// ── Deadlines and the board ────────────────────────────────────────────────

/*
 * Both tables are per DIVISION, not company-wide: each row carries a division
 * (neon-schema.sql "company_board: add division column so each division has
 * its own board", the same for deadlines), and api/deadlines.js and
 * api/board.js read only `division = ${division}` after requireDivision
 * (api/lib/auth.js requireDivision: hasDivisionAccess on the named division).
 * So no division holder reads another division's rows.
 *
 * The endpoint lets any level of the division read; the pages draw a
 * narrower line, and that is the one kept here. Deadlines are on the Home
 * and Schedule tabs, which level 1 is shown on none of the four pages
 * (tracker.html:5255, paving.html:4653, kiewit-pinetree.html:4470,
 * kiewit-mansio.html:4465) and a sales login sees through Schedule (turf,
 * paving). The board is on the Home tab only: turf shows it to level 3 and
 * admin, the other three to level 2 as well.
 */
const BOARD_DIVISIONS = JOB_DIVISIONS;
const BOARD_LEVELS = {
  turf: ['admin', 'level3'],
  paving: ['admin', 'level3', 'level2'],
  kiewit: ['admin', 'level3', 'level2'],
  mansio: ['admin', 'level3', 'level2'],
};

// Both read the job pages' own tab sets (mathis-context.js JOB_PAGE_TABS), so
// this line and the pages' cannot drift; BOARD_LEVELS says the same thing in
// levels, for the reason a refusal gives.
function deadlineTierIn(authz, d) {
  const t = engine.tierIn(authz, d);
  return t && ctx.tabVisible(authz, d, ['home', 'schedule']) ? t : null;
}

function boardTierIn(authz, d) {
  const t = engine.tierIn(authz, d);
  if (!t || t === 'sales') return null;
  return ctx.tabVisible(authz, d, 'home') ? t : null;
}

const deadlines = {
  key: 'deadlines',
  label: 'Deadlines',
  about: 'the deadlines posted on each job division\'s Home tab — the date, what is due, the job it names, who posted it and when',
  divisions: BOARD_DIVISIONS,
  divisionLabel,
  tierIn: deadlineTierIn,
  // The Schedule tab shows deadlines, and every level of the four job pages
  // opens it: level 1 (to look at) since the job pages changed, sales on Turf
  // and Paving, and Kiewit reads a sales grant as level 1. So nobody holding
  // one of these divisions is shut out, and this answers null (heldBelow
  // names nothing). It is worked out from the pages' tab sets, so it can
  // never tell a level it lacks a tab its page shows it.
  needWords: d => {
    const t = ctx.JOB_PAGE_TABS[d] || {};
    const shut = l => !(t[l] || []).some(x => x === 'home' || x === 'schedule');
    if (shut('level1') && shut('sales')) {
      return 'level 2 or above (the Home and Schedule tabs are not shown at level 1 or the sales level)';
    }
    if (shut('level1')) return 'any level but level 1 (the Home and Schedule tabs are not shown at level 1)';
    if (shut('sales')) return 'level 1 or above (the Home and Schedule tabs are not shown at the sales level)';
    return null;
  },
  minTier: 'sales',
  tabs: ['home', 'schedule'],
  dateField: 'deadline_date',
  fields: {
    division:      { type: 'text', need: 'sales', label: 'Division' },
    deadline_date: { type: 'date', need: 'sales', label: 'Due' },
    message:       { type: 'text', need: 'sales', label: 'Deadline' },
    job:           { type: 'text', need: 'sales', label: 'Job', jobName: true },
    posted_by:     { type: 'text', need: 'sales', label: 'Posted by' },
    posted:        { type: 'date', need: 'sales', label: 'Posted' },
  },
  defaultColumns: ['division', 'deadline_date', 'message', 'job', 'posted_by'],
  limits: [
    'date_from/date_to select deadlines by their DUE date; a deadline posted with no date falls outside any window (query with no window to see those).',
    'job is the job name as typed on the deadline, not a link to the job list, so it may be spelt differently from the job. A deadline is a note somebody posted; it is not tracked to done — there is no completed flag.',
    'Long messages are shortened; the page has the whole text.',
  ],
  async load(c, scope) {
    const from = scope.from || null, to = scope.to || null;
    const cap = CAP.deadlines + 1;
    const raw = await c.sql`
      SELECT division, deadline_date::text AS deadline_date, message, project_name, author_user,
             (created_at AT TIME ZONE 'America/New_York')::date::text AS posted
        FROM deadlines
       WHERE company_code = ${c.companyCode} AND division = ANY(${scope.divisions})
         AND (${from}::date IS NULL OR deadline_date >= ${from}::date)
         AND (${to}::date IS NULL OR deadline_date <= ${to}::date)
       ORDER BY deadline_date ASC NULLS LAST, created_at DESC
       LIMIT ${cap}`;
    const capped = raw.length > CAP.deadlines;
    const rows = (capped ? raw.slice(0, CAP.deadlines) : raw).map(r => ({
      division: r.division, deadline_date: r.deadline_date, message: r.message,
      job: str(r.project_name) || null, posted_by: str(r.author_user) || null, posted: r.posted,
    }));
    return { rows, capped };
  },
};

const companyBoard = {
  key: 'company_board',
  label: 'Company board',
  about: 'the posts on each job division\'s Home-tab board — the message, who posted it, when, and whether it is marked done',
  divisions: BOARD_DIVISIONS,
  divisionLabel,
  tierIn: boardTierIn,
  needWords: d => ((BOARD_LEVELS[d] || []).includes('level2')
    ? 'level 2 or above (the Home-tab board is not shown at level 1 or the sales level)'
    : 'level 3 or admin (this division shows its Home-tab board to those only)'),
  minTier: 'basic',
  tabs: ['home'],
  dateField: 'posted',
  fields: {
    division:  { type: 'text', label: 'Division' },
    posted:    { type: 'date', label: 'Posted' },
    message:   { type: 'text', label: 'Message' },
    posted_by: { type: 'text', label: 'Posted by' },
    completed: { type: 'bool', label: 'Done' },
  },
  defaultColumns: ['division', 'posted', 'message', 'posted_by', 'completed'],
  limits: [
    'The Home tab shows only a division\'s five latest posts; this holds older ones too. date_from/date_to select posts by the day they were posted.',
    'completed is the tick an administrator puts on a post. Long messages are shortened; the page has the whole text.',
  ],
  async load(c, scope) {
    const from = scope.from || null, to = scope.to || null;
    const cap = CAP.board + 1;
    const raw = await c.sql`
      SELECT division, message, author_user, author_name, completed,
             (created_at AT TIME ZONE 'America/New_York')::date::text AS posted
        FROM company_board
       WHERE company_code = ${c.companyCode} AND division = ANY(${scope.divisions})
         AND (${from}::date IS NULL OR (created_at AT TIME ZONE 'America/New_York')::date >= ${from}::date)
         AND (${to}::date IS NULL OR (created_at AT TIME ZONE 'America/New_York')::date <= ${to}::date)
       ORDER BY created_at DESC
       LIMIT ${cap}`;
    const capped = raw.length > CAP.board;
    const rows = (capped ? raw.slice(0, CAP.board) : raw).map(r => ({
      division: r.division, posted: r.posted, message: r.message,
      posted_by: str(r.author_name) || str(r.author_user) || null, completed: r.completed === true,
    }));
    return { rows, capped };
  },
};

// ── Documents ──────────────────────────────────────────────────────────────

// project_documents_division_chk. GET /api/documents (api/documents.js:441-448)
// lists a division's live files to anyone holding the division, sales
// included (the Documents tab is in every level's visibleTabs); the trash is
// admin-only (:696-703) and never read here. Central purchasing's one-order
// carve-out (:442-445) is not extended to this whole-vault read.
const DOC_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio', 'quarry', 'dust', 'trucking', 'intercompany', 'purchase_orders'];

const documents = {
  key: 'documents',
  label: 'Documents',
  about: 'the job document vault\'s file list — file name, the job and folders it is filed in, file type and size, who uploaded it and when, and whether it hangs off a purchase order; never what a file says',
  divisions: DOC_DIVISIONS,
  divisionLabel,
  minTier: 'sales',
  tabs: ['docs'],
  dateField: 'uploaded',
  fields: {
    division:    { type: 'text', need: 'sales', label: 'Division' },
    job:         { type: 'text', need: 'sales', label: 'Job', jobName: true },
    job_number:  { type: 'text', need: 'sales', label: 'Job #' },
    folders:     { type: 'text', need: 'sales', label: 'Folders' },
    filename:    { type: 'text', need: 'sales', label: 'File' },
    file_type:   { type: 'text', need: 'sales', label: 'Type' },
    size_mb:     { type: 'number', need: 'sales', label: 'Size (MB)' },
    uploaded_by: { type: 'text', need: 'sales', label: 'Uploaded by' },
    uploaded:    { type: 'date', need: 'sales', label: 'Uploaded' },
    on_purchase_order: { type: 'bool', need: 'sales', label: 'On a PO' },
  },
  defaultColumns: ['division', 'job', 'folders', 'filename', 'uploaded_by', 'uploaded'],
  // A listed file opens from its name: the browser is handed the vault
  // document's division and id beside the row (engine `link`), never as a
  // column, and opens it through /api/document-download, whose own division
  // gate decides again. The model's copy carries no link.
  link: {
    column: 'filename',
    // sizeBytes: for the preview's "small enough to show without a tap"
    // only; an unknown size is never shown without one.
    of: r => (r.doc_id ? { kind: 'vault', division: r.division, id: String(r.doc_id),
      ...(Number.isFinite(Number(r.size_bytes)) && Number(r.size_bytes) > 0 ? { sizeBytes: Math.round(Number(r.size_bytes)) } : {}) } : null),
  },
  limits: [
    'File NAMES and their filing only — this list never says what a file contains. Where read_job_document is offered, read a file\'s text with it (each row\'s document_id) when the user asks what a file says; where it is not, say the file\'s contents cannot be read here.',
    'To give someone files, list just those files — filter on the job, and on the folder or the file name — as a plain list (no group_by, no metrics) with filename among the columns, and nothing else. No storage path or web address of a file is in this record: never write one out.',
    'Deleted files are left out, including those still in the 30-day trash. "No documents" for a job means none on file now.',
    'job "General (no job)" is the division\'s General / Non-Job area. A null job is a job that is not on the division\'s job list now (archived or deleted), or a file in a division with no job list.',
    'folders lists every folder the file is filed in; one file can sit in several (a delivery ticket in its cost-code folder and under its PO) and is still one row.',
    'date_from/date_to select files by the day they were uploaded.',
  ],
  async load(c, scope) {
    const from = scope.from || null, to = scope.to || null;
    const cap = CAP.documents + 1;
    const [jn, raw] = await Promise.all([
      jobNames(c, scope.divisions),
      c.sql`
        SELECT d.id AS doc_id, d.division, d.project_id, d.filename, d.content_type,
               d.size_bytes::float8 AS size_bytes, d.uploaded_by,
               (d.uploaded_at AT TIME ZONE 'America/New_York')::date::text AS uploaded,
               (SELECT string_agg(DISTINCT f.name, ', ')
                  FROM document_links l
                  JOIN project_folders f ON f.id = l.target_id AND f.company_code = d.company_code
                 WHERE l.document_id = d.id AND l.company_code = d.company_code
                   AND l.link_type = 'folder') AS folders,
               EXISTS (SELECT 1 FROM document_links l
                        WHERE l.document_id = d.id AND l.company_code = d.company_code
                          AND l.link_type = 'po') AS on_po
          FROM project_documents d
         WHERE d.company_code = ${c.companyCode} AND d.division = ANY(${scope.divisions})
           AND d.deleted_at IS NULL
           AND (${from}::date IS NULL OR (d.uploaded_at AT TIME ZONE 'America/New_York')::date >= ${from}::date)
           AND (${to}::date IS NULL OR (d.uploaded_at AT TIME ZONE 'America/New_York')::date <= ${to}::date)
         ORDER BY d.uploaded_at DESC, d.id
         LIMIT ${cap}`,
    ]);
    // A job division whose job list could not be read cannot say which job a
    // file is on; its files are left out and it is named as unreadable.
    const skip = new Set(jn.unreadable);
    const capped = raw.length > CAP.documents;
    const rows = [];
    for (const r of capped ? raw.slice(0, CAP.documents) : raw) {
      if (skip.has(r.division)) continue;
      const pid = str(r.project_id);
      const j = pid ? (jn.names.get(`${r.division}|${pid}`) || null) : null;
      rows.push({
        // The vault document's id: read only by the dataset's link, never a field.
        doc_id: r.doc_id == null ? null : String(r.doc_id),
        // Its size in bytes, likewise only for the link (the field is size_mb).
        size_bytes: r.size_bytes == null ? null : Number(r.size_bytes),
        division: r.division,
        job: pid ? (j ? j.job : null) : 'General (no job)',
        job_number: j ? j.job_number : null,
        folders: r.folders || null,
        filename: r.filename,
        file_type: r.content_type || null,
        size_mb: r.size_bytes == null ? null : Math.round((Number(r.size_bytes) / 1048576) * 100) / 100,
        uploaded_by: r.uploaded_by || null,
        uploaded: r.uploaded,
        on_purchase_order: r.on_po === true,
      });
    }
    return { rows, capped, unreadable: jn.unreadable, jobNames: [...jn.names.values()].map(v => v.job) };
  },
};

// ── Procurement ────────────────────────────────────────────────────────────

const procurement = {
  key: 'procurement',
  label: 'Procurement',
  about: 'every line on the job divisions\' Procurement (material buy-out) sheets — job, cost and sub code, material, quantity and unit, SCA status, date needed, lead time, date ordered and delivered, vendor, quote, contact, and whether a PO is tied to it',
  divisions: SUPPLIER_DIVISIONS,
  divisionLabel,
  minTier: 'basic',
  // Turf's Procurement tab, open to its level 1 and 2. Paving's and Kiewit's
  // pages have no Procurement tab, so below level 3 there it is not given.
  tabs: ['procurement'],
  dateField: 'date_needed',
  fields: {
    division:       { type: 'text', label: 'Division' },
    job:            { type: 'text', label: 'Job', jobName: true },
    job_number:     { type: 'text', label: 'Job #' },
    source:         { type: 'text', label: 'From' },
    cost_code:      { type: 'text', label: 'Cost code' },
    sub_code:       { type: 'text', label: 'Sub code' },
    material:       { type: 'text', label: 'Material' },
    quantity:       { type: 'number', label: 'Qty' },
    unit:           { type: 'text', label: 'Unit' },
    sca_status:     { type: 'text', label: 'SCA' },
    date_needed:    { type: 'date', label: 'Needed' },
    lead_time_days: { type: 'number', label: 'Lead time (days)' },
    date_ordered:   { type: 'date', label: 'Ordered' },
    date_delivered: { type: 'date', label: 'Delivered' },
    vendor:         { type: 'text', label: 'Vendor' },
    quote_number:   { type: 'text', label: 'Quote #' },
    contact:        { type: 'text', label: 'Contact' },
    email:          { type: 'text', label: 'Email' },
    has_po:         { type: 'bool', label: 'PO tied' },
    // What the bid line said when it was sent to Procurement (or last
    // acknowledged), and the line's paperclip count.
    bid_qty_at_send:  { type: 'number', label: 'Bid qty at send' },
    bid_unit_at_send: { type: 'text', label: 'Bid unit at send' },
    attachments:      { type: 'number', label: 'Attachments' },
  },
  defaultColumns: ['division', 'job', 'cost_code', 'sub_code', 'material', 'quantity', 'unit', 'date_needed', 'date_ordered', 'date_delivered', 'vendor'],
  limits: [
    'A line is something a job has to BUY: not yet ordered when date_ordered is empty, not yet on site when date_delivered is empty. "Late" is date_needed before today with date_delivered empty — filter for it rather than guessing.',
    'material blank means the sub code\'s own name. One bid line can be bought as several materials, each a line. source "bid" came from Send to Procurement, "manual" was added by hand.',
    'Quantities are in each line\'s own unit; never add quantities across different units or materials.',
    'There are no prices here. What was ordered and spent is the purchase orders and the jobs\' cost.',
    'date_from/date_to select lines by date_needed; a line with no date needed falls outside any window.',
    'bid_qty_at_send and bid_unit_at_send are what the bid line said when it was sent to Procurement (or last acknowledged): blank on a line added by hand. Where they differ from the bid line now, the sheet says "bid changed"; quantity is the takeoff quantity on the sheet, which may have been typed over.',
    'attachments is how many files are attached to the line (its paperclip\'s count, files in the trash left out).',
  ],
  async load(c, scope) {
    const from = scope.from || null, to = scope.to || null;
    const cap = CAP.procurement + 1;
    // attachments is the line's paperclip count, as api/documents.js
    // ?procurementCounts works it: live files linked to the line, on its job.
    const [jn, raw] = await Promise.all([
      jobNames(c, scope.divisions),
      c.sql`
        SELECT division, project_id, source, cost_code, sub_code, description,
               quantity::float8 AS quantity, unit, sca_status,
               date_needed::text AS date_needed, lead_time_days,
               date_ordered::text AS date_ordered, date_delivered::text AS date_delivered,
               vendor, quote_number, contact, email,
               (po_id IS NOT NULL AND po_id <> '') AS has_po,
               bid_qty_at_send::float8 AS bid_qty_at_send, bid_unit_at_send,
               (SELECT COUNT(DISTINCT d.id)::int
                  FROM document_links l
                  JOIN project_documents d ON d.id = l.document_id
                 WHERE l.company_code = p.company_code
                   AND l.link_type    = 'procurement'
                   AND l.target_id    = p.id
                   AND d.company_code = p.company_code
                   AND d.division     = p.division
                   AND COALESCE(d.project_id, '') = COALESCE(p.project_id, '')
                   AND d.deleted_at IS NULL) AS attachments
          FROM procurement_items p
         WHERE p.company_code = ${c.companyCode} AND p.division = ANY(${scope.divisions})
           AND p.deleted_at IS NULL
           AND (${from}::date IS NULL OR p.date_needed >= ${from}::date)
           AND (${to}::date IS NULL OR p.date_needed <= ${to}::date)
         ORDER BY p.date_needed ASC NULLS LAST, p.created_at, p.id
         LIMIT ${cap}`,
    ]);
    const skip = new Set(jn.unreadable);
    const capped = raw.length > CAP.procurement;
    const rows = [];
    for (const r of capped ? raw.slice(0, CAP.procurement) : raw) {
      if (skip.has(r.division)) continue;
      const j = jn.names.get(`${r.division}|${str(r.project_id)}`) || null;
      rows.push({
        division: r.division,
        job: j ? j.job : null,
        job_number: j ? j.job_number : null,
        source: r.source || null,
        cost_code: str(r.cost_code) || null,
        sub_code: str(r.sub_code) || null,
        material: str(r.description) || null,
        quantity: r.quantity,
        unit: str(r.unit) || null,
        sca_status: r.sca_status || null,
        date_needed: r.date_needed,
        lead_time_days: r.lead_time_days,
        date_ordered: r.date_ordered,
        date_delivered: r.date_delivered,
        vendor: str(r.vendor) || null,
        quote_number: str(r.quote_number) || null,
        contact: str(r.contact) || null,
        email: str(r.email) || null,
        has_po: r.has_po === true,
        bid_qty_at_send: r.bid_qty_at_send == null ? null : r.bid_qty_at_send,
        bid_unit_at_send: str(r.bid_unit_at_send) || null,
        attachments: r.attachments == null ? null : r.attachments,
      });
    }
    return { rows, capped, unreadable: jn.unreadable, jobNames: [...jn.names.values()].map(v => v.job) };
  },
};

// ── Labor (the Executive division's Labor tab) ─────────────────────────────

// api/labor-analytics.js:28 — Executive access only, because every row
// carries what people are paid. The Executive page opens it to any Executive
// grant, in every division; Mathis is tighter, as the owner's rules are:
// pay is level 3, admin and platform admin only, division by division
// (ctx.canSeePay), and holding Executive is not a key to a division the
// login was not granted (the rollup and executiveDigest hold the same line).
// So a division's rows come only where the login holds Executive AND holds
// that division at level 3 or admin.
const laborTierIn = (authz, d) => (auth.hasDivisionAccess(authz, 'executive')
  && ctx.resolveDivision(d, authz) === d && ctx.canSeePay(authz, d) ? 'full' : null);
// Only a login that holds Executive is told what labor needs: to any other,
// the Executive division is not theirs to be told about, and the refusal
// names nothing (heldBelow skips a division with no words).
const laborNeedWords = (d, authz) => (auth.hasDivisionAccess(authz, 'executive')
  ? 'level 3 or admin (every row carries what people are paid)' : null);

const labor = {
  key: 'labor',
  label: 'Labor (Executive)',
  about: 'labor by employee and job across the job divisions, as the Executive Labor tab works it out — hours, labor cost, average/lowest/highest rate, days worked, first and last day worked, over any dates',
  divisions: L.LABOR_DIVISIONS.map(d => d.key),
  divisionLabel,
  tierIn: laborTierIn,
  needWords: laborNeedWords,
  minTier: 'full',
  // The Executive division's own Labor tab; no job page's tab is involved.
  tabs: 'any',
  dateField: 'last_worked',
  // A row's job and job number are its job's on the Labor tab's list (load),
  // so a filter on them narrows the read (engine.js jobsWantedFor).
  jobFields: ['job', 'job_number'],
  fields: {
    division:     { type: 'text', need: 'full', label: 'Division' },
    employee:     { type: 'text', need: 'full', label: 'Employee' },
    job:          { type: 'text', need: 'full', label: 'Job', jobName: true },
    job_number:   { type: 'text', need: 'full', label: 'Job #' },
    hours:        { type: 'number', need: 'full', label: 'Hours' },
    labor_cost:   { type: 'money', need: 'full', label: 'Labor cost' },
    avg_rate:     { type: 'price', need: 'full', label: 'Avg rate',
      noSum: 'avg_rate is a dollars-per-hour figure, and rates do not add. Labor spent is sum of labor_cost; a rate weighted by hours over a group is metric ratio labor_cost per hours.' },
    min_rate:     { type: 'price', need: 'full', label: 'Lowest rate',
      noSum: 'min_rate is a dollars-per-hour figure, and rates do not add; the lowest over a group is metric min of min_rate.' },
    max_rate:     { type: 'price', need: 'full', label: 'Highest rate',
      noSum: 'max_rate is a dollars-per-hour figure, and rates do not add; the highest over a group is metric max of max_rate.' },
    days:         { type: 'number', need: 'full', label: 'Days worked' },
    first_worked: { type: 'date', need: 'full', label: 'First worked' },
    last_worked:  { type: 'date', need: 'full', label: 'Last worked' },
  },
  defaultColumns: ['division', 'employee', 'job', 'hours', 'labor_cost', 'avg_rate', 'days', 'last_worked'],
  limits: [
    'One row per employee per job per division, over the entries dated in date_from/date_to (all time with neither). first_worked and last_worked are the first and last entry INSIDE that window; do not bucket by them — for hours by week or month use daily_entries.',
    'An entry is a daily row naming an employee with labor hours above zero, on a job the division lists (archived Turf jobs and deleted jobs are not counted), as the division\'s Labor Analytics tab counts it. labor_cost is hours × the rate stored on each row.',
    'avg_rate is the plain average of the entries\' rates above zero, not weighted by hours. For a rate weighted by hours use metric ratio labor_cost per hours.',
    'One person is matched across divisions by name with case and spacing folded; a person who worked in two divisions is rows in both.',
    'Executive division only, as the Labor tab is, and only in the divisions this login holds at level 3 or admin: it carries pay rates. A division left out for that is named in excludedDivisions; say their level does not include pay there, never that nobody worked.',
  ],
  async load(c, scope) {
    const { jobs, failed } = await L.readJobs(c.sql, c.companyCode, scope.divisions);
    const unreadable = failed.map(f => f.key);
    const ok = new Map([...jobs].filter(([d]) => !unreadable.includes(d)));
    // Every job the Labor tab lists, for the engine's job-name check.
    const jobNames = [];
    for (const [d, m] of ok) if (scope.divisions.includes(d)) for (const j of m.values()) jobNames.push(j.name);
    const per = { from: scope.from || null, to: scope.to || null };
    // One-job reads (engine.js jobsWantedFor): only the jobs whose own name
    // and number pass the query's job filters are read, each as a row here
    // carries them. A job's rows are its own figures whatever else is read,
    // but buildReport lists a division's people by their hours on EVERY
    // listed job: so those hours are read too, in the same statement
    // (readJobFigures, one snapshot), and the rows come in the order the
    // whole read gives them.
    const wanted = typeof scope.jobsWanted === 'function' ? scope.jobsWanted(jobNames) : null;
    let figures;
    if (!wanted) {
      figures = await L.readFigures(c.sql, c.companyCode, ok, per);
    } else {
      const keep = new Map([...ok].map(([d, m]) => [d, new Map([...m].filter(([, j]) => wanted({ job: j.name, job_number: j.number || null })))]));
      figures = await L.readJobFigures(c.sql, c.companyCode, keep, ok, per);
    }
    const rep = L.buildReport(figures, ok, failed);
    const rows = [];
    for (const div of rep.divisions) {
      if (!scope.divisions.includes(div.key) || unreadable.includes(div.key)) continue;
      for (const p of div.people) {
        for (const j of p.jobList) {
          rows.push({
            division: div.key, employee: p.name, job: j.name, job_number: j.number || null,
            hours: j.hours, labor_cost: j.cost, avg_rate: j.avgRate, min_rate: j.minRate, max_rate: j.maxRate,
            days: j.days, first_worked: j.first, last_worked: j.last,
          });
        }
      }
    }
    return { rows, unreadable, jobNames };
  },
};

module.exports = {
  datasets: [
    equipmentRegister, equipmentUtilization, equipmentHours,
    employees, employeeDirectory,
    suppliers, supplierContacts,
    deadlines, companyBoard,
    documents,
    procurement,
    labor,
  ],
  divisionLabel,
  homeKey,
  equipTierIn,
  deadlineTierIn,
  boardTierIn,
  directoryAccess,
  laborTierIn,
  // The job divisions' job names, as the documents dataset names a file's
  // job: Mathis's browse_files and find_files (api/lib/mathis-browse.js)
  // name a job's place in the Documents tabs with it.
  jobNames,
  DOC_DIVISIONS,
  CAP,
  _deps: deps,
};
