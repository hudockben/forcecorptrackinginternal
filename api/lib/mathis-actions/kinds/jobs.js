'use strict';
/**
 * A job's own record (PR 4 G2): its Info fields, the year it counts in on
 * the Home tab, and a day of its Projection Planner (the Daily Production
 * Rate view). Each write is the pages' own merge into the record, as the
 * confirming login, on the version Mathis read (./job-write.js):
 *
 *   job.fields    PATCH /api/data/fct_project_<id>  { fields: { 'status': 'Complete', ... }, baseVersion }
 *   job.homeYear  PATCH …                           { fields: { 'home-year': '2025' }, baseVersion }
 *   job.planner   PATCH …                           { fields: { ppSchedule: <the stored planner, one day set> }, baseVersion }
 *
 * (fct_paving_project_, fct_kiewit_project_, fct_mansio_project_ likewise.)
 * The handler holds every Mathis merge into a job record to the per-key tier
 * table (api/lib/job-field-tiers.js, api/lib/mathis-knobs.js), which the
 * policies here read too, and moves the division's index stamp after it
 * lands, so open pages read it.
 *
 * Who (Mathis follows the documented tier, D1):
 *   job.fields    level 2 and up in all four divisions; Site on Turf only,
 *                 Field Type on Turf and Paving only
 *   job.homeYear  Turf level 3 and admin; Paving level 2 and up; Kiewit and
 *                 Mansio have no year to pick
 *   job.planner   level 2 and up; below that the Schedule is view-only
 * Never a sales login, never an archived or deleted job.
 *
 * Cards: Job and Division, then one row per change. A sales reader sees the
 * Job and Division rows only; a level 1 reader the Info fields, and of a
 * planner day the bid line only (level 1 has no Daily Production Rate
 * view); the home year only a reader whose Home tab is open. Rows carry
 * every figure; the title, record and summary name the job, never a figure
 * (align R20). Assignments are names only. Nothing here marks Cost Tracking
 * rows Complete (D6): the card says so.
 */

const policy = require('../policy');
const R = require('../resolve');
const mctx = require('../../mathis-context');
const tiers = require('../../job-field-tiers');
const { readDivisionLists } = require('../../division-lists');
const W = require('./job-write');
const C = require('./common');

const { txt } = C;
const DIVS = tiers.DIVISIONS;
const HOME_DIVS = ['turf', 'paving'];
const MAX_JOBS = 25;
const S = (max, description) => ({ type: 'string', maxLength: max, description });
const isObj = W.isObj;
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
const has = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k);
// The call a card records (the change log's): the one ./job-write.js makes, on the base it reads then.
const callOf = (key, fields) => ({ handler: 'data/[key]', method: 'PATCH', query: { key, versions: '1' }, body: { fields } });

// ── The fields a job.fields card sets (the job card's Info boxes) ───────────
// `arg` is the tool's name for it; `type` how a value is read and shown.
const STATUS = ['Bidding', 'Awarded', 'In Progress', 'Substantially Complete', 'Complete', 'On Hold'];
const CONTRACT_TYPES = ['Lump Sum', 'Unit Price', 'Cost Plus', 'Time & Material', 'GMP'];
const FIELD_LIST = [
  ['project-name', 'project_name', 'Project Name', 'text', { max: 200 }],
  ['job-number', 'job_number', 'Job Number', 'text', { max: 60 }],
  ['status', 'status', 'Project Status', 'choice', { choices: STATUS }],
  ['contract-type', 'contract_type', 'Contract Type', 'choice', { choices: CONTRACT_TYPES }],
  ['contract-value', 'contract_value', 'Contract Value', 'number', { money: true }],
  ['contract-amount', 'contract_amount', 'Original Contract Amount', 'number', { money: true }],
  ['revised-amount', 'revised_amount', 'Revised Contract Amount', 'number', { money: true }],
  ['retention', 'retention', 'Retention %', 'number', { max: 100 }],
  ['contract-days', 'contract_days', 'Contract Days', 'number', { whole: true }],
  ['sqft', 'sqft', 'Field Sq Ft', 'number', { whole: true }],
  ['start-date', 'start_date', 'Start Date', 'date', {}],
  ['end-date', 'end_date', 'Projected Completion', 'date', {}],
  ['address', 'address', 'Project Address', 'text', { max: 300 }],
  ['city-state', 'city_state', 'City / State', 'text', { max: 120 }],
  ['site', 'site', 'Site', 'text', { max: 80 }],
  // Turf's and Paving's two picks (Project Details): a value on Manage Lists'
  // Field Types (the Daily Tracking rows' list) or Scope of Work, as the
  // page's select offers it (_cardPickOptions). Neither is the job's own
  // Project Scope / Description ('scope'), which is free text.
  ['field-type', 'field_type', 'Field Type', 'listed', { list: 'field_types', title: 'Field Types',
    about: 'Field Type (Turf and Paving only): a value on the division\'s Field Types list; "" clears it.' }],
  ['scope-of-work', 'scope_of_work', 'Scope of Work', 'listed', { list: 'scope_of_work', title: 'Scope of Work',
    about: 'Scope of Work (Turf and Paving only): a value on the division\'s Scope of Work list; "" clears it. Not the Project Scope / Description.' }],
  ['scope', 'scope', 'Project Scope / Description', 'text', { max: 4000,
    about: 'Project Scope / Description: the job\'s own free text, not the Scope of Work. Exactly as the user typed it; "" clears it.' }],
  ['notes', 'notes', 'Special Conditions / Notes', 'text', { max: 4000 }],
  ['client', 'client', 'Client / Owner', 'text', { max: 200 }],
  ['gc', 'gc', 'General Contractor', 'text', { max: 200 }],
  ['pm', 'pm', 'Project Manager', 'text', { max: 200 }],
  ['super', 'superintendent', 'Superintendent', 'text', { max: 200 }],
  ['estimator', 'estimator', 'Estimator', 'text', { max: 200 }],
  ['client-contact', 'client_contact', 'Client Contact', 'text', { max: 200 }],
  ['prevailing_wage', 'prevailing_wage', 'Prevailing Wage Project', 'bool', { yes: 'Yes \u2014 Prevailing Wage Rates', no: 'No \u2014 Standard Rates' }],
  ['exclude-from-executive', 'hide_from_executive_report', 'Executive Report', 'bool', { yes: 'Hide from rollup', no: 'Include in rollup' }],
  ['exclude-from-scheduler', 'hide_from_scheduler', 'Scheduler', 'bool', { yes: 'Hide from Scheduler', no: 'Show in Scheduler' }],
  ['assigned_employees', null, 'Assigned Employees', 'names', { list: 'employees', add: 'add_employees', remove: 'remove_employees' }],
  ['assigned_equipment', null, 'Assigned Equipment', 'names', { list: 'equipment', add: 'add_equipment', remove: 'remove_equipment' }],
];
const FIELDS = {};
for (const [key, arg, label, type, o] of FIELD_LIST) FIELDS[key] = Object.assign({ key, arg, label, type }, o);
const FIELD_KEYS = FIELD_LIST.map(f => f[0]);
const BY_ARG = {};
for (const f of Object.values(FIELDS)) if (f.arg) BY_ARG[f.arg] = f;

/** The page's blank for a field (every page reads it as the field not set). */
function blankOf(key) {
  const t = (FIELDS[key] || {}).type;
  if (t === 'bool') return false;
  if (t === 'names') return [];
  return '';
}

/** A field's value as the card shows it. */
function shown(key, v) {
  const f = FIELDS[key] || {};
  if (f.type === 'bool') return v === true ? f.yes : f.no;
  if (f.type === 'names') return Array.isArray(v) && v.length ? v.map(txt).join(', ') : 'None';
  const s = txt(v).trim();
  if (!s) return 'Blank';
  if (f.type === 'number' && f.money) {
    const n = Number(s.replace(/[$,\s]/g, ''));
    return Number.isFinite(n) ? R.money(n) : s;
  }
  if (f.type === 'date') return R.shortDate(s) ? `${s.slice(5, 7)}/${s.slice(8, 10)}/${s.slice(0, 4)}` : s;
  return s.length > 300 ? `${s.slice(0, 297)}...` : s;
}

// ── Tools ───────────────────────────────────────────────────────────────────

const DIVISION_ARG = S(40, 'Only when the user named a division: Turf Management, Paving, Kiewit Pinetree or Kiewit Mansio.');
const JOB_ARG = S(160, 'The job, as the user named it (its name or job number), or a choice\'s text from an earlier question.');
const NAMES = (what) => ({ type: 'array', maxItems: 50, items: S(120, what), description: what });

function fieldsSchema() {
  const props = {};
  for (const f of Object.values(FIELDS)) {
    if (!f.arg) continue;
    if (f.type === 'bool') props[f.arg] = { type: 'boolean', description: `${f.label}: true for "${f.yes}", false for "${f.no}".` };
    else if (f.type === 'number') props[f.arg] = { type: ['string', 'number'], description: `${f.label}, as the user gave it; "" clears it.` };
    else if (f.type === 'date') props[f.arg] = S(10, `${f.label} as YYYY-MM-DD; "" clears it.`);
    else if (f.type === 'choice') props[f.arg] = S(40, `${f.label}: one of ${f.choices.join(', ')}; "" clears it.`);
    else if (f.type === 'listed') props[f.arg] = S(120, f.about);
    else props[f.arg] = S(f.max, f.about || `${f.label}, exactly as the user typed it; "" clears it.${f.key === 'site' ? ' Turf only.' : ''}`);
  }
  return { type: 'object', additionalProperties: false, properties: props, description: 'Only the fields the user asked to change, each with its new value.' };
}

const TOOLS = [
  {
    name: 'propose_job_fields', kind: 'job.fields', family: 'job', verb: 'edit', danger: false, ledger: 'only:owner', homes: DIVS.slice(),
    description: 'Prepare a change to a job\'s Info fields (its name, number, status, contract type and figures, retention, dates, square feet, address, scope, notes, the people on it, prevailing wage, whether the Executive Report and the Scheduler show it, the employees and equipment assigned to it, and on Turf its Site; on Turf and Paving its Field Type), for the user to confirm. Several jobs given the same change are one card: name them in jobs (up to 25). Level 2 and up. Not its bid lines, invoices, contract by year, daily rows or archive.',
    oneDescription: 'Prepare a change to a job\'s Info fields (its name, number, status, contract type and figures, retention, dates, square feet, address, scope, notes, the people on it, prevailing wage, whether the Executive Report and the Scheduler show it, the employees and equipment assigned to it, and on Turf its Site; on Turf and Paving its Field Type), for the user to confirm. One job per card. Level 2 and up.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: DIVISION_ARG, job: JOB_ARG,
      jobs: { type: 'array', maxItems: MAX_JOBS, items: JOB_ARG, description: 'Several jobs given the same change, each as the user named it. Instead of job.' },
      fields: fieldsSchema(),
      add_employees: NAMES('An employee to assign to the job, by name as the user said it.'),
      remove_employees: NAMES('An employee to take off the job\'s assigned employees, by name as the user said it.'),
      add_equipment: NAMES('A machine to assign to the job, by name as the user said it.'),
      remove_equipment: NAMES('A machine to take off the job\'s assigned equipment, by name as the user said it.'),
    } }),
  },
  {
    name: 'propose_job_home_year', kind: 'job.homeYear', family: 'job', verb: 'edit', danger: false, ledger: 'only:owner', homes: HOME_DIVS.slice(),
    description: 'Prepare setting the year a job counts in on the Home tab (what Set years does), or clearing it so the job counts by its dates again, for the user to confirm. Several jobs given the same year are one card: name them in jobs (up to 25). Turf: level 3 and admin; Paving: level 2 and up; Kiewit has no year to pick.',
    oneDescription: 'Prepare setting the year a job counts in on the Home tab (what Set years does), or clearing it so the job counts by its dates again, for the user to confirm. One job per card. Turf: level 3 and admin; Paving: level 2 and up.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: DIVISION_ARG, job: JOB_ARG,
      jobs: { type: 'array', maxItems: MAX_JOBS, items: JOB_ARG, description: 'Several jobs given the same year, each as the user named it. Instead of job.' },
      year: S(4, 'The year, YYYY, as the user gave it; "" clears it (the job then counts by its dates).'),
    }, required: ['year'] }),
  },
  {
    name: 'propose_planner_day', kind: 'job.planner', family: 'planner', verb: 'edit', danger: false, ledger: 'only:owner', homes: DIVS.slice(),
    description: 'Prepare a change to one day of a job\'s Projection Planner (the Daily Production Rate view) for one bid line: the employees and equipment planned on it, a half day, a no-work day and its reason, its notes, or the day cleared. For the user to confirm. One day per card. Level 2 and up. Not the Scheduler board or crew schedule.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: DIVISION_ARG, job: JOB_ARG,
      cost_code: S(60, 'The bid line\'s cost code (or its description), as the user gave it.'),
      sub_code: S(60, 'The bid line\'s sub code, as the user gave it, when they gave one.'),
      date: S(10, 'The day, YYYY-MM-DD.'),
      add_employees: NAMES('An employee to plan on the day, by name as the user said it.'),
      remove_employees: NAMES('An employee to take off the day, by name as the user said it.'),
      add_equipment: NAMES('A machine to plan on the day, by name as the user said it.'),
      remove_equipment: NAMES('A machine to take off the day, by name as the user said it.'),
      half_day: { type: 'boolean', description: 'true: a half day; false: a full day.' },
      no_work: { type: 'boolean', description: 'true: no work that day (give no_work_reason); false: a work day.' },
      no_work_reason: { type: 'string', enum: ['Rain Day', 'Holiday', 'Inspection', 'Other'], description: 'Why no work: Rain Day, Holiday, Inspection or Other.' },
      notes: S(500, 'The day\'s notes, exactly as the user typed them; "" clears them.'),
      clear: { type: 'boolean', description: 'true: clear the day (no one planned, a full work day, no notes).' },
    }, required: ['job', 'date'] }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

const label = d => policy.divisionLabel(d);

/** The reader's level that counts here (tiers.levelOf), with a sales setting outside Turf and Paving as none. */
function levelHere(authz, d) {
  const l = tiers.levelOf(authz, d);
  if (l === 'sales' && !['turf', 'paving'].includes(d)) return null;
  return l;
}

function basePolicy(authz, d, what) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (!DIVS.includes(d)) return { ok: false, tier: 'none', reason: 'Jobs are kept in Turf Management, Paving, Kiewit Pinetree and Kiewit Mansio.' };
  const l = levelHere(authz, d);
  if (!l) return { ok: false, tier: 'none', reason: `You do not have access to ${label(d)}.` };
  if (l === 'sales') return { ok: false, tier: 'sales', reason: `A sales login does not change ${what}.` };
  return { ok: true, tier: l };
}

/** job.fields: level 2 and up in every job division (D1). */
function fieldsPolicy(authz, d) {
  const p = basePolicy(authz, d, 'a job\'s fields');
  if (!p.ok) return p;
  if (!tiers.L2_UP.includes(p.tier)) return { ok: false, tier: p.tier, reason: `Your level in ${label(d)} cannot change a job's fields from chat: that is level 2 and up.` };
  return p;
}

/** job.homeYear: Turf level 3 and admin; Paving level 2 and up; Kiewit and Mansio none (access told first, as every kind does). */
function homeYearPolicy(authz, d) {
  if (d === 'kiewit' || d === 'mansio') {
    if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
    if (!levelHere(authz, d)) return { ok: false, tier: 'none', reason: `You do not have access to ${label(d)}.` };
    return { ok: false, tier: 'none', reason: `${d === 'kiewit' ? 'Kiewit' : 'Kiewit Mansio'}'s Home has no year to pick.` };
  }
  const p = basePolicy(authz, d, 'the year a job counts in');
  if (!p.ok) return p;
  if (!tiers.keyAllowed(authz, d, 'home-year')) {
    return { ok: false, tier: p.tier, reason: d === 'turf' ? 'The year a Turf job counts in is set on the Home tab, by level 3 and admin.'
      : `Your level in ${label(d)} cannot set the year a job counts in: that is level 2 and up.` };
  }
  return p;
}

/** job.planner: level 2 and up; below that the Schedule is view-only. */
function plannerPolicy(authz, d) {
  const p = basePolicy(authz, d, 'a planner day');
  if (!p.ok) return p;
  if (!tiers.keyAllowed(authz, d, 'ppSchedule')) return { ok: false, tier: p.tier, reason: 'The Schedule is view-only at your level.' };
  return p;
}

/** The card's reader tier: the reader's level in the division (none for no access). */
function jobTier(authz, d) {
  if (!authz || !DIVS.includes(d)) return 'none';
  const l = levelHere(authz, d);
  return l || 'none';
}
/** …and for the home year, identity only to a reader whose Home tab is shut ('level1' reads identity here). */
function homeTier(authz, d) {
  const t = jobTier(authz, d);
  if (['none', 'sales', 'platform'].includes(t)) return t;
  return mctx.tabVisible(authz, d, 'home') ? t : 'level1';
}
/**
 * A card's reader tier where the division may still be asked: the division
 * question (pickDivision's card, its division '') is read at the reader's
 * level (`tierOf`) in the first division where the kind's policy lets them,
 * so the login that asked sees the question and its choices, not "not
 * available at your level"; a reader the kind lets nowhere reads none (the
 * hidden card). A card with its division reads as `tierOf` there.
 */
const askedTier = (policy, tierOf = jobTier) => (authz, d) => {
  if (d) return tierOf(authz, d);
  const may = authz ? DIVS.find(x => policy(authz, x).ok) : null;
  return may ? tierOf(authz, may) : 'none';
};

// ── Reading ─────────────────────────────────────────────────────────────────

function divisionNamed(text) {
  const n = R.norm(text);
  if (!n) return null;
  for (const d of DIVS) if (n === d || n === R.norm(label(d))) return d;
  if (/\bturf\b/.test(n)) return 'turf';
  if (/\bpaving\b/.test(n)) return 'paving';
  if (/\bmansio\b/.test(n)) return 'mansio';
  if (/\bpinetree\b|\bkiewit\b/.test(n)) return 'kiewit';
  return null;
}

/** The divisions the user's own words name, the words naming the job aside. */
function divisionsTyped(b, refs) {
  const P = C.preview();
  const drop = [].concat(...refs.map(r => R.tokens(r)));
  const typed = b.typed.map(t => {
    const toks = R.tokens(t);
    for (const w of drop) { const i = toks.indexOf(w); if (i >= 0) toks.splice(i, 1); }
    return toks.join(' ');
  });
  return DIVS.filter(d => P.divisionTyped({ typed }, d) || b.typed.some(t => R.norm(t) === R.norm(label(d))));
}

const withKind = (out, kind, d) => Object.assign(out || {}, { kind, division: d === undefined ? null : d });

/**
 * The division the change is for: one the user named, else the only one this
 * login may make it in, else the only one holding the job named, else asked.
 */
async function pickDivision(b, input, kind, pol, divs, refs) {
  const P = C.preview();
  const said = txt(input.division).trim();
  const typedDivs = divisionsTyped(b, refs);
  if (said) {
    const d = divisionNamed(said);
    if (!d) return { out: { refused: 'Jobs are kept in Turf Management, Paving, Kiewit Pinetree and Kiewit Mansio.', kind, division: null } };
    if (typedDivs.includes(d)) {
      const p = pol(b.authz, d);
      return p.ok ? { division: d } : { out: { refused: p.reason, kind, division: d } };
    }
  }
  const allowed = (typedDivs.length ? typedDivs : divs).filter(d => divs.includes(d) && pol(b.authz, d).ok);
  if (typedDivs.length && !allowed.length) return { out: { refused: pol(b.authz, typedDivs[0]).reason, kind, division: typedDivs[0] } };
  if (!allowed.length) {
    const held = DIVS.find(d => levelHere(b.authz, d));
    return { out: { refused: held ? pol(b.authz, held).reason : 'You do not have access to a job division.', kind, division: held || null } };
  }
  if (allowed.length === 1) return { division: allowed[0] };
  const ref = refs.find(r => txt(r).trim());
  if (ref && b.inTyped(ref)) {
    const found = [];
    for (const d of allowed) {
      try { if (R.matchJob(await b.projects(d), ref).job) found.push(d); } catch (err) { /* asked below */ }
    }
    if (found.length === 1) return { division: found[0] };
  }
  return { out: withKind(P.needs('division', 'Which division is the job in?', P.divisionChoices(allowed)), kind, '') };
}

/** The division's archived jobs (the index's archived ids, read for their names only). */
async function archivedJobs(b, d) {
  const idx = await W.readKey(b.sql, b.co, W.indexKeyOf(d));
  const v = idx.value;
  const listed = new Set((await b.projects(d)).map(p => String(p.id)));
  const ids = [...new Set([].concat(isObj(v) && Array.isArray(v.archived) ? v.archived : [], Array.isArray(v) ? v : [],
    isObj(v) && Array.isArray(v.ids) ? v.ids : []).filter(x => typeof x === 'string' || typeof x === 'number').map(String))]
    .filter(id => !listed.has(id)).slice(0, 2000);
  if (!ids.length) return [];
  const keys = ids.map(id => `${b.co}:${W.jobKeyOf(d, id)}`);
  const r = await b.sql`
    SELECT key, value->>'id' AS id, value->>'project-name' AS name, value->>'job-number' AS job_number
      FROM app_data WHERE key = ANY(${keys}) AND value->'archived' = 'true'::jsonb`;
  const rows = Array.isArray(r) ? r : (r && r.rows) || [];
  return rows.map(x => ({ id: String(x.id || String(x.key).slice(`${b.co}:${W.jobKeyOf(d, '')}`.length)), name: x.name || 'Untitled', jobNumber: x.job_number || '' }));
}

/**
 * The job the user named, read now: { job: { id, label }, read } | { out }.
 * An archived job is refused by name; a deleted one is not on the list.
 */
async function resolveJob(b, d, text, kind) {
  const P = C.preview();
  const jobText = txt(text).replace(/\s+/g, ' ').trim();
  const question = 'Which job is this for?';
  if (!jobText) return { out: withKind(P.needs('job', question, P.jobChoices(await b.projects(d))), kind, d) };
  if (!R.matchJob(await b.projects(d), jobText).job) {
    let arc = null;
    try { arc = R.matchJob(await archivedJobs(b, d), jobText).job || null; } catch (err) { arc = null; }
    if (arc && (b.inTyped(jobText) || b.inTyped(arc.name) || (arc.jobNumber && b.inTyped(arc.jobNumber)))) {
      return { out: { refused: `${R.jobLabel(arc)} is archived. Restore it first.`, kind, division: d } };
    }
  }
  const r = await P.resolveJob(b, d, jobText, { question });
  if (!r.job) return { out: withKind(r, kind, d) };
  const job = { id: String(r.job.id), label: R.jobLabel(r.job) };
  const read = await W.readJob(b.sql, b.co, d, job.id);
  if (!read.job) return { out: { refused: `${job.label} is no longer on the ${label(d)} job list.`, kind, division: d } };
  if (read.job.archived === true) return { out: { refused: `${job.label} is archived. Restore it first.`, kind, division: d } };
  return { job, read };
}

// The lists a job card's select offers (strings; an entry kept as { value } reads as its value).
const PICK_LISTS = ['field_types', 'scope_of_work'];
/** The division's list (employees, equipment, field_types, scope_of_work), read as the page reads it. */
async function listOf(b, d, name) {
  if (!b._jobLists) b._jobLists = {};
  if (!(d in b._jobLists)) {
    try { b._jobLists[d] = await readDivisionLists(b.sql, b.co, d); } catch (err) { b._jobLists[d] = undefined; }
  }
  const lists = b._jobLists[d];
  if (lists === undefined) return null;
  const v = lists && Array.isArray(lists[name]) ? lists[name] : [];
  return PICK_LISTS.includes(name)
    ? [...new Set(v.map(x => txt(isObj(x) ? x.value : x)).filter(x => x.trim()))]
    : v.map(x => (isObj(x) ? txt(x.name) : txt(x))).filter(x => x.trim());
}

const fold = s => txt(s).replace(/\s+/g, ' ').trim().toLowerCase();

// ── Fingerprints ────────────────────────────────────────────────────────────

/** job.fields: the job's state and the fields on the card, as stored. */
function fieldsPrint(id, read, keys) {
  const st = W.stateOf(read);
  const v = read && read.exists && isObj(read.value) ? read.value : {};
  const fields = {};
  for (const k of keys) fields[k] = has(v, k) ? v[k] : null;
  return C.printOf({ id: String(id), deleted: st.deleted, archived: st.archived, archivedAt: st.archivedAt, fields });
}

/** job.homeYear: the job's state, its year and its status. */
function homePrint(id, read) {
  const st = W.stateOf(read);
  const v = read && read.exists && isObj(read.value) ? read.value : {};
  return C.printOf({ id: String(id), deleted: st.deleted, archived: st.archived, 'home-year': has(v, 'home-year') ? v['home-year'] : null, status: has(v, 'status') ? v.status : null });
}

const biKeyOf = (cost, sub) => `${txt(cost)}||${txt(sub)}`;
const linesOf = v => (isObj(v) && Array.isArray(v.bidItems) ? v.bidItems : []).filter(isObj);
const dayOf = (v, bk, ds) => {
  const s = isObj(v) && isObj(v.ppSchedule) ? v.ppSchedule : null;
  const m = s && isObj(s[bk]) ? s[bk] : null;
  return m && has(m, ds) ? m[ds] : null;
};

/** job.planner: the job, whether the line is on it, and the day as stored (null: no entry). */
function plannerPrint(id, read, bk, ds) {
  const v = read && read.exists && isObj(read.value) ? read.value : null;
  const lineExists = Boolean(v) && linesOf(v).some(l => biKeyOf(l.cost_code, l.sub_code) === bk);
  return C.printOf({ id: String(id), lineExists, day: v ? dayOf(v, bk, ds) : null });
}

// ── job.fields ──────────────────────────────────────────────────────────────

/** "Added: A, B; Removed: C" (names only). */
function namesChange(before, after) {
  const b = Array.isArray(before) ? before.map(txt) : [];
  const a = Array.isArray(after) ? after.map(txt) : [];
  const added = a.filter(x => !b.includes(x));
  const removed = b.filter(x => !a.includes(x));
  return [added.length ? `Added: ${added.join(', ')}` : '', removed.length ? `Removed: ${removed.join(', ')}` : ''].filter(Boolean).join('; ') || 'No change';
}

const numText = v => txt(v).replace(/[$,\s]/g, '').replace(/%$/, '');

/**
 * One typed field's new value, as the page stores it: { value } | { error }.
 */
async function valueFor(b, d, f, raw) {
  if (f.type === 'bool') return typeof raw === 'boolean' ? { value: raw } : { error: `${f.label} takes true or false.` };
  const s = typeof raw === 'number' ? String(raw) : txt(raw).trim();
  if (!s) return { value: '' };
  if (f.type === 'choice') {
    const hit = f.choices.find(c => fold(c) === fold(s));
    if (!hit) return { error: `${f.label} is one of ${f.choices.join(', ')}.` };
    if (!b.inTyped(hit) && !b.inTyped(s)) return { error: `The user did not say "${hit}". Use the user's own words for ${f.label}.` };
    return { value: hit };
  }
  if (f.type === 'number') {
    const n = Number(numText(s));
    if (!Number.isFinite(n) || n < 0) return { error: `${f.label} is a number, 0 or more.` };
    if (f.whole && !Number.isInteger(n)) return { error: `${f.label} is a whole number.` };
    if (f.max != null && n > f.max) return { error: `${f.label} is at most ${f.max}.` };
    if (!R.anchoredNumber(n, b.typed)) return { error: `The ${f.label} must be the user's own figure: ${numText(s)} is not in what they typed.` };
    return { value: numText(s) };
  }
  if (f.type === 'date') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) return { error: `${f.label} is a date, YYYY-MM-DD.` };
    if (!R.anchoredDate(s, b.typed, b.today)) return { error: `The ${f.label} must be the date the user gave: ${s} is not in what they typed.` };
    return { value: s };
  }
  if (f.type === 'listed') {
    const list = await listOf(b, d, f.list);
    if (list === null) return { error: `The ${f.title} list could not be read just now. Try again.` };
    // Matched as typed, any case and spacing, and kept in the list's own spelling.
    const hit = list.find(x => fold(x) === fold(s));
    if (!hit) {
      // The list's own add is its own turn and card (the lists kind, level 3
      // and up): offered in words only. Said as it stands (an error, not a
      // refusal, which the card layer would end with its own "Nothing was
      // prepared." a second time).
      const head = `"${s.slice(0, 60)}" is not on ${label(d)}'s ${f.title} list, and a job card's ${f.label} offers only a value from that list.`;
      return { error: tiers.L3_UP.includes(tiers.levelOf(b.authz, d))
        ? `${head} Nothing was prepared: it can be added to that list first (Manage Lists, ${f.title}, or ask me to add it), then set.`
        : `${head} Nothing was prepared: a level 3 or admin can add it to that list (Manage Lists, ${f.title}), then it can be set.` };
    }
    if (!b.inTyped(s) && !b.inTyped(hit)) return { error: `Use the user's own words for the ${f.label}: "${s.slice(0, 60)}" is not in what they typed.` };
    return { value: hit };
  }
  if (s.length > f.max) return { error: `${f.label} is at most ${f.max} characters.` };
  if (!b.inTyped(s)) return { error: `Use the user's own words for ${f.label}: "${s.slice(0, 60)}" is not in what they typed.` };
  return { value: s };
}

/** The assigned names after the adds and removes: { value } | { error }. */
async function namesFor(b, d, f, before, adds, removes) {
  const cur = Array.isArray(before) ? before.map(txt) : [];
  const out = cur.slice();
  const listed = await listOf(b, d, f.list);
  if (listed === null) return { error: `The ${f.list} list could not be read just now. Try again.` };
  for (const raw of removes || []) {
    const s = txt(raw).trim();
    if (!s) continue;
    if (!b.inTyped(s)) return { error: `Use the user's own words for who is taken off: "${s.slice(0, 60)}" is not in what they typed.` };
    const i = out.findIndex(x => fold(x) === fold(s));
    if (i < 0) return { error: `${s} is not on the job's ${f.label.toLowerCase()}.` };
    out.splice(i, 1);
  }
  for (const raw of adds || []) {
    const s = txt(raw).trim();
    if (!s) continue;
    if (!b.inTyped(s)) return { error: `Use the user's own words for who is added: "${s.slice(0, 60)}" is not in what they typed.` };
    const hit = listed.find(x => fold(x) === fold(s));
    if (!hit) return { error: `${s} is not on ${label(d)}'s ${f.list === 'employees' ? 'employee' : 'equipment'} list, and a job is assigned only names from it.` };
    if (!out.some(x => x === hit)) out.push(hit);
  }
  return { value: out };
}

/** What the user asked to change, as stored values: { changes } | { error | refused }. */
async function changesFromInput(b, d, value, input) {
  const changes = {};
  const given = isObj(input.fields) ? input.fields : {};
  for (const [arg, raw] of Object.entries(given)) {
    const f = BY_ARG[arg];
    if (!f) return { error: `There is no job field "${arg}".` };
    if (raw === undefined || raw === null) continue;
    if (!tiers.rowFor(f.key, d)) {
      return { refused: `${f.label} is not a box on ${label(d)}'s job card.` };
    }
    const r = await valueFor(b, d, f, raw);
    if (r.error || r.refused) return r;
    changes[f.key] = r.value;
  }
  for (const key of ['assigned_employees', 'assigned_equipment']) {
    const f = FIELDS[key];
    const adds = Array.isArray(input[f.add]) ? input[f.add] : [];
    const removes = Array.isArray(input[f.remove]) ? input[f.remove] : [];
    if (!adds.length && !removes.length) continue;
    const r = await namesFor(b, d, f, has(value, key) ? value[key] : [], adds, removes);
    if (r.error) return r;
    changes[key] = r.value;
  }
  return { changes };
}

const L3_LINE = 'Cost Tracking rows for its bid lines are not marked Complete by this: mark them in Cost Tracking.';
const L2_LINE = 'Cost Tracking rows for its bid lines are not marked Complete by this; a level 3 can mark them.';
const FIELDS_AFTER = 'Every open job page shows it within a minute; Undo for 24 hours while no one changes these fields.';
// A status change, an archive or a restore asked for a later day still
// takes effect on confirm: the card says so, without naming the day (a day
// typed can be a field's value). A later day, in the person's own words
// (never an Undo's, whose words are Mathis's): tomorrow, a weekday, next
// week, month or year, a few days, weeks or months on, a date (m/d,
// yyyy-mm-dd, a month and day, "from the 15th"); never today or tonight.
// Not a day: a job's name as the job list has it ("Sunday Park Fields"), a
// weekday that begins a name ("the Sunday League job"), a size or a lot
// ("1/2 inch stone", "the 3/4 stone", "Lot 1/2"), "may 2 weeks".
const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const LATER_DAY = new RegExp('\\b(?:(?<soon>tomm?orr?ow|tmrw|tmr|next\\s+(?:week|month|year)'
  + '|in\\s+(?:a\\s+few|a\\s+couple(?:\\s+of)?|a|an|one|two|three|four|five|six|\\d{1,2})\\s+(?:days?|weeks?|months?))'
  + '|(?<wd>(?:mon|tues|wednes|thurs|fri|satur|sun)days?)'
  + '|(?<md>\\d{1,2}\\/\\d{1,2}(?:\\/\\d{2,4})?)|\\d{4}-\\d{2}-\\d{2}'
  + `|(?<mn>${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?)`
  + '|(?:on|from|by|until|till|til|starting|after|before|through|thru)\\s+(?:the\\s+)?\\d{1,2}(?:st|nd|rd|th))\\b', 'gi');
const HAS_DAY_WORD = new RegExp(LATER_DAY.source, 'i');
// After a date-like number: a size, a weight, a stone or a length of time.
const NOT_DAY_AFTER = /^[\s-]*(?:["\u201d\u2033]|''|inch(?:es)?\b|in\.|ft\b|f(?:oo|ee)t\b|yards?\b|yds?\b|miles?\b|tons?\b|lbs?\b|pounds?\b|stone\b|gravel\b|rock\b|minus\b|percent\b|%|(?:days?|weeks?|months?|years?|hours?|hrs?|minutes?|mins?)\b)/i;
// Before an m/d: a lot, a phase, a number of a place.
const NOT_DAY_BEFORE = /\b(?:lots?|phases?|units?|sections?|areas?|zones?|fields?|buildings?|bldgs?|nos?|numbers?)\.?\s*#?\s*$|#\s*$/i;
// After a weekday, in a message typed in upper and lower case: a capital
// that goes on a name ("Sunday League"), not a word of the sentence.
const NAME_AFTER = /^\s+(?!(?:And|Or|The|At|On|In|For|To|By|From|Through|Thru|Till|Until|Morning|Afternoon|Evening|Night|Please|Then|So|If|Is|It|We)\b)[A-Z][a-z]/;
const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Does `s` (the person's words, job names taken out) name a later day? */
function laterDayIn(s) {
  const mixed = /[a-z]/.test(s) && /[A-Z]/.test(s);
  for (const m of s.matchAll(LATER_DAY)) {
    const after = s.slice(m.index + m[0].length);
    const g = m.groups || {};
    if (g.wd && mixed && NAME_AFTER.test(after)) continue;
    if ((g.md || g.mn) && NOT_DAY_AFTER.test(after)) continue;
    if (g.md && NOT_DAY_BEFORE.test(s.slice(0, m.index))) continue;
    return true;
  }
  return false;
}
const AT_CONFIRM = 'This change takes effect as soon as you confirm. Mathis cannot set it for a later day.';
/**
 * The line, where the person's own words name a later day (b.ownTyped: the
 * message, and the words of this card's own tool's questions before it;
 * never another kind's question's, "book Pat Example on the Elm job on
 * Monday"). `job`: the job read; `d` its division. An Undo's card (preset)
 * never carries it. The names of the division's jobs that hold a day's word
 * are taken out of the words first.
 */
async function atConfirm(b, d, job, preset) {
  if (preset) return null;
  let listed = [];
  try { listed = await b.projects(d); } catch (err) { listed = []; }
  const names = [job && job['project-name'], job && job['job-number']].concat((listed || []).flatMap(p => [p && p.name, p && p.jobNumber]))
    .map(n => txt(n).replace(/\s+/g, ' ').trim()).filter(n => n && HAS_DAY_WORD.test(n))
    .sort((x, y) => y.length - x.length);
  const out = names.map(n => new RegExp(`(?<![\\w/-])${reEsc(n).replace(/ /g, '\\s+')}(?![\\w/-])`, 'gi'));
  return (b.ownTyped || []).some(t => laterDayIn(out.reduce((s, re) => s.replace(re, ' '), txt(t)))) ? AT_CONFIRM : null;
}

/**
 * One job's card. `preset` (an Undo, a stale card made again): { division,
 * id, changes } set as given, the list checks aside (an Undo puts back what
 * was there, a value off the list included).
 */
async function buildFieldsOne(b, input, preset) {
  const kind = 'job.fields';
  const P = C.preview();
  let d, job, read, changes;
  if (preset) {
    d = preset.division;
    const pol = fieldsPolicy(b.authz, d);
    if (!pol.ok) return { refused: pol.reason, kind, division: d };
    read = await W.readJob(b.sql, b.co, d, preset.id);
    if (!read.job) return { error: 'That job is no longer on the job list.' };
    if (read.job.archived === true) return { refused: `${preset.label || 'The job'} is archived. Restore it first.`, kind, division: d };
    job = { id: String(preset.id), label: R.jobLabel({ name: txt(read.job['project-name']) || preset.label || 'Untitled', jobNumber: txt(read.job['job-number']) }) };
    changes = preset.changes;
  } else {
    const jobText = txt(input.job).replace(/\s+/g, ' ').trim();
    const pick = await pickDivision(b, input, kind, fieldsPolicy, DIVS, [jobText]);
    if (!pick.division) return pick.out;
    d = pick.division;
    const r = await resolveJob(b, d, jobText, kind);
    if (r.out) return r.out;
    ({ job, read } = r);
    const c = await changesFromInput(b, d, read.job, input || {});
    if (c.error) return { error: c.error };
    if (c.refused) return { refused: c.refused, kind, division: d };
    changes = c.changes;
  }
  const v = read.job;
  // In the job card's order, whatever order the fields were named in.
  const keys = FIELD_KEYS.filter(k => has(changes, k) && !same(has(v, k) ? v[k] : blankOf(k), changes[k]));
  if (!keys.length) return { error: Object.keys(changes).length ? `${job.label} already reads so. Nothing was prepared.` : 'Name the fields to change, with their new values.' };
  // The handler's own table, at this login's level: never a card it would refuse.
  const fields = {};
  for (const k of keys) fields[k] = clone(changes[k]);
  const why = tiers.fieldsRefusal(b.authz, d, fields);
  if (why) return { refused: why, kind, division: d };
  const card = P.baseCard(b, { kind, division: d, title: `Change a job \u00b7 ${job.label}`, record: job.label, summary: `${job.label} \u00b7 ${label(d)}` });
  const rows = [P.row('job', 'Job', job.label), P.row('division', 'Division', label(d))];
  for (const k of keys) {
    const f = FIELDS[k];
    const before = has(v, k) ? v[k] : blankOf(k);
    if (f.type === 'names') rows.push(P.row(k, f.label, namesChange(before, fields[k]), { before: shown(k, before) }));
    else rows.push(P.row(k, f.label, shown(k, fields[k]), { before: shown(k, before) }));
  }
  card.blocks.push({ heading: job.label, rows });
  const after = [FIELDS_AFTER];
  // D6: a status set to Complete marks no Cost Tracking row (the page's own
  // box does, as the person changes it there): said by the reader's level.
  if (fields.status === 'Complete' && v.status !== 'Complete') after.push({ text: L3_LINE, need: 'level3', alt: L2_LINE });
  if (has(fields, 'status')) after.push(await atConfirm(b, d, v, preset));
  P.section(card, 'afterwards', 'Afterwards', after);
  const beforeFields = {};
  const absent = [];
  for (const k of keys) {
    if (has(v, k)) beforeFields[k] = clone(v[k]);
    else { beforeFields[k] = null; absent.push(k); }
  }
  const key = W.jobKeyOf(d, job.id);
  return {
    kind, verb: 'edit', division: d, record: job.label, card,
    items: [{ kind, division: d, recordId: key, basePrint: fieldsPrint(job.id, read, keys),
      before: { id: job.id, name: job.label, fields: beforeFields, absent }, after: { fields },
      request: { key, id: job.id, keys, call: callOf(key, fields) } }],
  };
}

/** Several jobs given the same change: one card (./multi.js). */
async function buildFields(b, input) {
  const list = Array.isArray(input && input.jobs) ? input.jobs : null;
  if (!list || !list.length) {
    if (!txt(input && input.job).trim()) return { error: 'Name the job, or the jobs.' };
    return buildFieldsOne(b, input);
  }
  if (txt(input.job).trim()) return { error: 'Name the jobs in jobs only, not job as well.' };
  return require('./multi').buildMany(b, list, ref => buildFieldsOne(b, Object.assign({}, input, { job: ref, jobs: undefined })), {
    noun: 'jobs', one: 'job', which: ref => txt(ref).slice(0, 80), title: n => `Change ${n} jobs`,
  });
}

// ── job.homeYear ────────────────────────────────────────────────────────────

const yearShown = y => (/^\d{4}$/.test(txt(y)) ? txt(y) : 'Not set (counts by its dates)');

async function buildHomeOne(b, input, preset) {
  const kind = 'job.homeYear';
  const P = C.preview();
  let d, job, read, year;
  if (preset) {
    d = preset.division;
    const pol = homeYearPolicy(b.authz, d);
    if (!pol.ok) return { refused: pol.reason, kind, division: d };
    read = await W.readJob(b.sql, b.co, d, preset.id);
    if (!read.job) return { error: 'That job is no longer on the job list.' };
    if (read.job.archived === true) return { refused: `${preset.label || 'The job'} is archived. Restore it first.`, kind, division: d };
    job = { id: String(preset.id), label: R.jobLabel({ name: txt(read.job['project-name']) || preset.label || 'Untitled', jobNumber: txt(read.job['job-number']) }) };
    year = preset.year;
  } else {
    const jobText = txt(input.job).replace(/\s+/g, ' ').trim();
    // Kiewit's and Mansio's Home have no year to pick: named, they are refused.
    const typedDivs = divisionsTyped(b, [jobText]);
    const named = divisionNamed(txt(input.division)) || typedDivs[0];
    if ((named === 'kiewit' || named === 'mansio') && (typedDivs.includes(named))) return { refused: homeYearPolicy(b.authz, named).reason, kind, division: named };
    const pick = await pickDivision(b, input, kind, homeYearPolicy, HOME_DIVS, [jobText]);
    if (!pick.division) return pick.out;
    d = pick.division;
    const y = txt(input.year).trim();
    if (y && (!/^\d{4}$/.test(y) || Number(y) < 1990 || Number(y) > 2100)) return { error: 'The year is four digits, as 2025.' };
    if (y && !R.anchoredNumber(Number(y), b.typed)) return { error: `The year must be the user's own: ${y} is not in what they typed.` };
    const r = await resolveJob(b, d, jobText, kind);
    if (r.out) return r.out;
    ({ job, read } = r);
    year = y;
  }
  const v = read.job;
  const before = has(v, 'home-year') ? txt(v['home-year']) : '';
  if (!preset && before === year) return { error: `${job.label} already counts in ${yearShown(year)}. Nothing was prepared.` };
  const why = tiers.fieldsRefusal(b.authz, d, { 'home-year': year });
  if (why) return { refused: why, kind, division: d };
  const card = P.baseCard(b, { kind, division: d, title: `Set the year a job counts in \u00b7 ${job.label}`, record: job.label, summary: `${job.label} \u00b7 ${label(d)}` });
  card.blocks.push({ heading: job.label, rows: [P.row('job', 'Job', job.label), P.row('division', 'Division', label(d)),
    P.row('home_year', 'Counts in on the Home tab', yearShown(year), { before: yearShown(before) })] });
  P.section(card, 'afterwards', 'Afterwards', [
    year ? 'The Home tab counts it in that year (a year set by hand comes before its dates)' : 'The Home tab counts it by its dates again',
    'Every open job page shows it within a minute; Undo for 24 hours while no one changes its year or status.',
  ]);
  const key = W.jobKeyOf(d, job.id);
  const fields = { 'home-year': year };
  return {
    kind, verb: 'edit', division: d, record: job.label, card,
    items: [{ kind, division: d, recordId: key, basePrint: homePrint(job.id, read),
      before: { id: job.id, name: job.label, year: before, absent: !has(v, 'home-year') }, after: { year },
      request: { key, id: job.id, call: callOf(key, fields) } }],
  };
}

async function buildHome(b, input) {
  const list = Array.isArray(input && input.jobs) ? input.jobs : null;
  if (!list || !list.length) {
    if (!txt(input && input.job).trim()) return { error: 'Name the job, or the jobs.' };
    return buildHomeOne(b, input);
  }
  if (txt(input.job).trim()) return { error: 'Name the jobs in jobs only, not job as well.' };
  return require('./multi').buildMany(b, list, ref => buildHomeOne(b, Object.assign({}, input, { job: ref, jobs: undefined })), {
    noun: 'jobs', one: 'job', which: ref => txt(ref).slice(0, 80), title: n => `Set the year ${n} jobs count in`,
  });
}

// ── job.planner ─────────────────────────────────────────────────────────────

const NW_REASONS = ['Rain Day', 'Holiday', 'Inspection', 'Other'];
/** The blank day the page's own editor starts from (_ppDayData). */
const blankDay = () => ({ employees: [], equipment: [], crew: {}, halfDay: false, noWork: false, noWorkReason: '', notes: '' });
const dayText = day => {
  if (!isObj(day)) return 'No entry';
  if (day.noWork) return `No work${day.noWorkReason ? ` \u2014 ${txt(day.noWorkReason)}` : ''}`;
  return day.halfDay ? 'Half day' : 'Full day';
};
const crewText = day => {
  if (!isObj(day)) return 'No entry';
  const crew = isObj(day.crew) ? day.crew : {};
  const list = (Array.isArray(day.employees) ? day.employees : []).map(n => (crew[n] ? `${txt(n)} (${txt(crew[n])})` : txt(n)));
  return list.length ? list.join(', ') : 'None';
};
const equipText = day => (!isObj(day) ? 'No entry' : (Array.isArray(day.equipment) && day.equipment.length ? day.equipment.map(txt).join(', ') : 'None'));
const notesText = day => (!isObj(day) ? 'No entry' : (txt(day.notes).trim() || 'None'));
const dateShown = ds => {
  const t = Date.parse(`${ds}T12:00:00Z`);
  if (Number.isNaN(t)) return ds;
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(t).getUTCDay()];
  return `${wd} ${ds.slice(5, 7)}/${ds.slice(8, 10)}/${ds.slice(0, 4)}`;
};
const lineText = l => R.codeLabel({ cost_code: txt(l.cost_code), sub_code: txt(l.sub_code), description: txt(l.description) }) || 'No codes';

/** The stored planner with one day set (null: the day's entry taken out, and the line's map with it when `dropLine`). */
function withDay(stored, bk, ds, day, dropLine) {
  const s = isObj(stored) ? clone(stored) : {};
  if (day === null) {
    if (isObj(s[bk])) {
      delete s[bk][ds];
      if (dropLine && !Object.keys(s[bk]).length) delete s[bk];
    }
    return s;
  }
  if (!isObj(s[bk])) s[bk] = {};
  s[bk][ds] = clone(day);
  return s;
}

// A half day, a full day, no work and its reason, or work again: each only
// from the user's own words, where it changes the day (the model's default of
// a flag the day already has asks for nothing).
const HALF_SAID = /\bhalf\b/i;
const FULL_SAID = /\b(?:full|whole|all)[\s-]+days?\b|\bnot\s+(?:a\s+)?half\b/i;
const NO_WORK_SAID = /\bno[\s-]+work\b|\bnon[\s-]*work(?:ing)?\b|\b(?:not|won'?t|can'?t|cannot|don'?t|doesn'?t)\s+(?:be\s+)?work(?:s|ed|ing)?\b|\bdays?\s+off\b|\boff\s+(?:that|the|this)\s+day\b|\brain(?:s|ed|y|ing)?\b|\bholiday\b|\binspection\b|\bshut[\s-]*down\b|\bclosed\b/i;
const REASON_SAID = { 'Rain Day': /\brain/i, Holiday: /\bholiday|\bchristmas|\bthanksgiving|\bnew\s+year|\bindependence\s+day|\bfourth\s+of\s+july|\bjuly\s+4(?:th)?\b|\blabou?r\s+day|\bmemorial\s+day|\bgood\s+friday/i, Inspection: /\binspect/i, Other: null };
const WORK_SAID = /\bwork(?:s|ed|ing)?\b/i;
const said = (b, re) => (b.typed || []).some(t => re.test(txt(t)));

/** The day after what the user asked: { day } | { error }. */
async function dayFromInput(b, d, cur, input) {
  if (input.clear === true) {
    const other = ['add_employees', 'remove_employees', 'add_equipment', 'remove_equipment', 'half_day', 'no_work', 'no_work_reason', 'notes']
      .some(k => input[k] !== undefined && input[k] !== null && !(Array.isArray(input[k]) && !input[k].length));
    if (other) return { error: 'Clear the day, or change it: not both on one card.' };
    return { day: blankDay() };
  }
  const day = Object.assign(blankDay(), isObj(cur) ? clone(cur) : {});
  if (!Array.isArray(day.employees)) day.employees = [];
  if (!Array.isArray(day.equipment)) day.equipment = [];
  if (!isObj(day.crew)) day.crew = {};
  const emps = await listOf(b, d, 'employees');
  const equip = await listOf(b, d, 'equipment');
  const pickName = (s, list) => (list || []).find(x => fold(x) === fold(s)) || s;
  for (const [arg, field, list, adding] of [['remove_employees', 'employees', emps, false], ['add_employees', 'employees', emps, true],
    ['remove_equipment', 'equipment', equip, false], ['add_equipment', 'equipment', equip, true]]) {
    for (const raw of (Array.isArray(input[arg]) ? input[arg] : [])) {
      const s = txt(raw).replace(/\s+/g, ' ').trim();
      if (!s) continue;
      if (!b.inTyped(s)) return { error: `Use the user's own words for the names: "${s.slice(0, 60)}" is not in what they typed.` };
      if (adding) {
        const name = pickName(s, list);
        if (!day[field].some(x => fold(x) === fold(name))) day[field].push(name);
      } else {
        const i = day[field].findIndex(x => fold(x) === fold(s));
        if (i < 0) return { error: `${s} is not planned on that day.` };
        const [gone] = day[field].splice(i, 1);
        if (field === 'employees') delete day.crew[gone];
      }
    }
  }
  if (typeof input.no_work === 'boolean') {
    if (input.no_work) {
      const reason = txt(input.no_work_reason);
      if (!NW_REASONS.includes(reason)) return { error: 'Give the no-work reason: Rain Day, Holiday, Inspection or Other.' };
      if (!(day.noWork === true && txt(day.noWorkReason) === reason)) {
        if (!said(b, NO_WORK_SAID)) return { error: 'The user did not say the day has no work. Leave no_work out unless they asked for a no-work day.' };
        if (REASON_SAID[reason] && !said(b, REASON_SAID[reason])) return { error: `The user did not give "${reason}" as the reason. Use the reason in their words, or Other.` };
      }
      day.noWork = true;
      day.noWorkReason = reason;
    } else {
      if (day.noWork === true && !said(b, WORK_SAID)) return { error: 'The user did not ask for the day to be a work day again. Leave no_work out unless they did.' };
      day.noWork = false; day.noWorkReason = '';
    }
  } else if (input.no_work_reason) {
    return { error: 'A no-work reason goes with no_work: true.' };
  }
  if (typeof input.half_day === 'boolean') {
    if (input.half_day !== (day.halfDay === true) && !said(b, input.half_day ? HALF_SAID : FULL_SAID)) {
      return { error: `The user did not ask for ${input.half_day ? 'a half day' : 'a full day'}. Leave half_day out unless they did.` };
    }
    day.halfDay = input.half_day;
  }
  if (input.notes !== undefined && input.notes !== null) {
    const n = txt(input.notes);
    if (n.trim() && !b.inTyped(n)) return { error: 'Use the user\'s own words for the notes.' };
    day.notes = n;
  }
  return { day };
}

/**
 * One planner day's card. `preset` (an Undo): { division, id, biKey, date,
 * day (null: no entry), dropLine }.
 */
async function buildPlanner(b, input, preset) {
  const kind = 'job.planner';
  const P = C.preview();
  let d, job, read, line, ds, day;
  if (preset) {
    d = preset.division;
    const pol = plannerPolicy(b.authz, d);
    if (!pol.ok) return { refused: pol.reason, kind, division: d };
    read = await W.readJob(b.sql, b.co, d, preset.id);
    if (!read.job) return { error: 'That job is no longer on the job list.' };
    if (read.job.archived === true) return { refused: `${preset.label || 'The job'} is archived. Restore it first.`, kind, division: d };
    job = { id: String(preset.id), label: R.jobLabel({ name: txt(read.job['project-name']) || preset.label || 'Untitled', jobNumber: txt(read.job['job-number']) }) };
    line = linesOf(read.job).find(l => biKeyOf(l.cost_code, l.sub_code) === preset.biKey);
    if (!line) return { error: 'That bid line is no longer on the job.' };
    ds = preset.date;
    day = preset.day;
  } else {
    const jobText = txt(input.job).replace(/\s+/g, ' ').trim();
    const pick = await pickDivision(b, input, kind, plannerPolicy, DIVS, [jobText, txt(input.cost_code), txt(input.sub_code)]);
    if (!pick.division) return pick.out;
    d = pick.division;
    ds = txt(input.date).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ds) || Number.isNaN(Date.parse(`${ds}T00:00:00Z`))) return { error: 'The day is a date, YYYY-MM-DD.' };
    if (!R.anchoredDate(ds, b.typed, b.today)) return { error: `The day must be the one the user gave: ${ds} is not in what they typed.` };
    const r = await resolveJob(b, d, jobText, kind);
    if (r.out) return r.out;
    ({ job, read } = r);
    const lines = linesOf(read.job);
    if (!lines.length) return { refused: `${job.label} has no bid lines, so its planner has no line to plan.`, kind, division: d };
    const codes = lines.map(l => ({ cost_code: txt(l.cost_code), sub_code: txt(l.sub_code), description: txt(l.description), _l: l }));
    const m = P.resolveCodes(b, { name: job.label, codes }, txt(input.cost_code), txt(input.sub_code));
    if (!m.code) return withKind(m, kind, d);
    line = m.code._l;
    const cur = dayOf(read.job, biKeyOf(line.cost_code, line.sub_code), ds);
    const dd = await dayFromInput(b, d, cur, input);
    if (dd.error) return { error: dd.error };
    day = dd.day;
  }
  const bk = biKeyOf(line.cost_code, line.sub_code);
  const v = read.job;
  const before = dayOf(v, bk, ds);
  if (!preset && same(before, day)) return { error: `That day is already planned so on ${job.label}. Nothing was prepared.` };
  const lineAbsent = !(isObj(v.ppSchedule) && isObj(v.ppSchedule[bk]));
  const stored = isObj(v.ppSchedule) ? v.ppSchedule : {};
  const fields = { ppSchedule: withDay(stored, bk, ds, day, Boolean(preset && preset.dropLine)) };
  const why = tiers.fieldsRefusal(b.authz, d, fields);
  if (why) return { refused: why, kind, division: d };
  const lt = lineText(line);
  // The summary names the job and division only (R20): the bid line and the
  // date are rows, which a sales reader (Job and Division) and a level 1 reader
  // (no date: no Daily Production Rate view) are not shown.
  const card = P.baseCard(b, { kind, division: d, title: `Plan a day \u00b7 ${job.label}`, record: job.label, summary: `${job.label} \u00b7 ${label(d)}` });
  const rows = [P.row('job', 'Job', job.label), P.row('division', 'Division', label(d)), P.row('line', 'Bid line', lt), P.row('date', 'Date', dateShown(ds))];
  const fromTo = (k, l, fn) => { const a = fn(day), bf = fn(before); rows.push(a === bf ? P.row(k, l, a) : P.row(k, l, a, { before: bf })); };
  fromTo('employees', 'Employees', crewText);
  fromTo('equipment', 'Equipment', equipText);
  fromTo('day', 'Day', dayText);
  fromTo('notes', 'Notes', notesText);
  card.blocks.push({ heading: job.label, rows });
  // A planner open on a page loaded before Mathis could plan days never reads
  // the day again, and its next save of that day is the later change (D16):
  // the card says so rather than promise every open page shows it.
  P.section(card, 'afterwards', 'Afterwards', [
    day === null ? 'The day has no entry again: the planner fills it from the crew\'s pace when it is next opened, as it fills any day with none'
      : 'The Daily Production Rate planner shows this day as set here',
    'A planner open now shows it when its page next reads the job, within a minute; one open on a page loaded before Mathis could plan days shows the day as it was until it is closed and opened again, and a change made to this day there replaces this one',
    'Undo for 24 hours while no one changes that day.',
  ]);
  const key = W.jobKeyOf(d, job.id);
  return {
    kind, verb: 'edit', division: d, record: job.label, card,
    items: [{ kind, division: d, recordId: `${key}#pp:${bk}|${ds}`, basePrint: plannerPrint(job.id, read, bk, ds),
      before: { id: job.id, name: job.label, biKey: bk, line: lt, date: ds, day: before === null ? null : clone(before), lineAbsent },
      after: { day: day === null ? null : clone(day), dropLine: Boolean(preset && preset.dropLine) },
      request: { key, id: job.id, biKey: bk, date: ds, call: callOf(key, fields) } }],
  };
}

// ── Execution ───────────────────────────────────────────────────────────────

const keyParts = item => {
  const req = item.request || {};
  return { key: txt(req.key), id: txt(req.id || (item.before && item.before.id)) };
};
const nameOf = item => txt(item.before && item.before.name) || 'The job';
const divOfKey = key => (/^fct_paving_/.test(key) ? 'paving' : /^fct_kiewit_/.test(key) ? 'kiewit' : /^fct_mansio_/.test(key) ? 'mansio' : 'turf');

/** The print of what the item's kind compares, read from a record. */
function printNow(kindKey, item, read) {
  const { id } = keyParts(item);
  if (kindKey === 'job.fields') return fieldsPrint(id, read, Object.keys((item.after && item.after.fields) || {}));
  if (kindKey === 'job.homeYear') return homePrint(id, read);
  return plannerPrint(id, read, item.request.biKey, item.request.date);
}

/** Does the record hold what the item set? */
function holds(kindKey, item, read) {
  const v = read && read.exists && isObj(read.value) ? read.value : null;
  if (!v || v.archived === true) return false;
  if (kindKey === 'job.fields') return Object.entries(item.after.fields || {}).every(([k, x]) => same(has(v, k) ? v[k] : undefined, x));
  if (kindKey === 'job.homeYear') return same(has(v, 'home-year') ? txt(v['home-year']) : undefined, txt(item.after.year));
  const day = dayOf(v, item.request.biKey, item.request.date);
  return same(day, item.after.day === undefined ? null : item.after.day);
}

// What a card says once done (result.message, and the model's status line):
// the job alone, as the title (R20). The year, the bid line and the date are
// rows, which a reader below their tier is not shown, the card's owner moved
// down since included.
const doneMessage = (kindKey, item) => {
  if (kindKey === 'job.fields') return `${nameOf(item)} is changed.`;
  if (kindKey === 'job.homeYear') return `The year ${nameOf(item)} counts in on the Home tab is changed.`;
  return `A planner day on ${nameOf(item)} is changed.`;
};

/** The fields one item merges, built from the value its write goes on. */
function fieldsOf(kindKey, item) {
  if (kindKey === 'job.fields') return () => clone(item.after.fields);
  if (kindKey === 'job.homeYear') return () => ({ 'home-year': txt(item.after.year) });
  return value => ({ ppSchedule: withDay(isObj(value) ? value.ppSchedule : null, item.request.biKey, item.request.date,
    item.after.day === undefined ? null : item.after.day, Boolean(item.after.dropLine)) });
}

function runFor(kindKey) {
  return {
    async preflight(ctx, row, item) {
      const { key } = keyParts(item);
      const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
      const st = W.stateOf(read);
      if (st.deleted) return { gone: true };
      if (st.archived) return { stale: true, why: `${nameOf(item)} is archived now. Restore it first. Nothing was changed.` };
      if (printNow(kindKey, item, read) !== item.base_print) {
        return { stale: true, why: kindKey === 'job.planner' ? `That planner day on ${nameOf(item)} changed since this card was made. Nothing was changed.`
          : `${nameOf(item)} changed since this card was made. Nothing was changed.` };
      }
      return { ok: true, current: { value: read.value, version: read.version } };
    },
    async run(ctx, row, item, current) {
      const { key } = keyParts(item);
      const w = await W.patchJob(ctx, key, current, fieldsOf(kindKey, item));
      if (w.outcome === 'stale') return { outcome: 'stale', why: `${nameOf(item)} changed while this card was being confirmed. Nothing more was changed.` };
      const a = w.answer;
      if (a && a.status === 200 && a.body && a.body.ok) {
        const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
        return { outcome: 'landed', answer: a, after: clone(item.after), afterPrint: printNow(kindKey, item, read), message: doneMessage(kindKey, item) };
      }
      const c = W.conflictOf(a);
      if (c === 'Deleted' || (a && a.status === 404)) return { outcome: 'gone', answer: a };
      if (c === 'Archived') return { outcome: 'stale', answer: a, why: `${nameOf(item)} is archived now. Restore it first. Nothing was changed.` };
      if (c === 'Conflict') return { outcome: 'stale', answer: a, why: `${nameOf(item)} changed since this card was made. Nothing was changed.` };
      return C.failure(a);
    },
    async landed(sql, row, item) {
      const { key } = keyParts(item);
      const read = await W.readKey(sql, row.company_code, key);
      if (!holds(kindKey, item, read)) return { landed: false };
      return { landed: true, after: clone(item.after), afterPrint: printNow(kindKey, item, read), message: doneMessage(kindKey, item) };
    },
    goneMessage: (row, item) => `${nameOf(item)} is no longer on the job list. Nothing was changed.`,
  };
}

async function undoCheck(ctx, row, item) {
  const kindKey = item.kind || row.kind;
  const { key } = keyParts(item);
  const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
  const st = W.stateOf(read);
  if (st.deleted || st.archived) return { reason: `${nameOf(item)} is ${st.deleted ? 'no longer on the job list' : 'archived'}, so Undo is no longer offered.` };
  if (printNow(kindKey, item, read) !== item.after_print) {
    return { reason: kindKey === 'job.planner' ? 'That planner day changed since, so Undo is no longer offered.' : `${nameOf(item)} changed since, so Undo is no longer offered.` };
  }
  return { ok: true, current: read };
}

function buildUndo(b, row, item) {
  const d = row.division;
  const id = keyParts(item).id;
  const lbl = nameOf(item);
  if (item.kind === 'job.fields') {
    const changes = {};
    for (const [k, x] of Object.entries((item.before && item.before.fields) || {})) {
      changes[k] = (item.before.absent || []).includes(k) ? blankOf(k) : clone(x);
    }
    return buildFieldsOne(b, null, { division: d, id, label: lbl, changes });
  }
  if (item.kind === 'job.homeYear') return buildHomeOne(b, null, { division: d, id, label: lbl, year: txt(item.before && item.before.year) });
  const bf = item.before || {};
  return buildPlanner(b, null, { division: d, id, label: lbl, biKey: bf.biKey, date: bf.date, day: bf.day === undefined ? null : bf.day,
    dropLine: bf.day == null && Boolean(bf.lineAbsent) });
}

// ── The registry entries ────────────────────────────────────────────────────

const ID = { rows: ['job', 'division'], sections: [] };
const FIELD_SEES = { rows: ['job', 'division'].concat(FIELD_KEYS), sections: ['afterwards'] };
const HOME_SEES = { rows: ['job', 'division', 'home_year'], sections: ['afterwards'] };
const PLAN_SEES = { rows: ['job', 'division', 'line', 'date', 'employees', 'equipment', 'day', 'notes'], sections: ['afterwards'] };
const PLAN_L1 = { rows: ['job', 'division', 'line'], sections: [] };
const FIELDS_CARD = C.cardFields({ sales: ID, level1: FIELD_SEES, level2: FIELD_SEES, level3: FIELD_SEES, admin: FIELD_SEES, platform: FIELD_SEES });
// A reader whose Home tab is shut reads a home year card as level 1 (homeTier): identity only.
const HOME_CARD = C.cardFields({ sales: ID, level1: ID, level2: HOME_SEES, level3: HOME_SEES, admin: HOME_SEES, platform: HOME_SEES });
const PLAN_CARD = C.cardFields({ sales: ID, level1: PLAN_L1, level2: PLAN_SEES, level3: PLAN_SEES, admin: PLAN_SEES, platform: PLAN_SEES });

function spec(kindKey, o) {
  const r = runFor(kindKey);
  return Object.assign({
    key: kindKey, family: o.family, records: 'job', verb: 'edit', danger: false, tool: o.tool,
    policy: o.policy, cardTier: o.cardTier, cardFields: o.cardFields, confirmText: null,
    touched: (row, item) => ({ kind: 'job', divisions: [row.division], ids: [keyParts(item).id].filter(Boolean) }),
    inverse: () => kindKey,
    noUndoAtLevel: () => o.noUndo,
    undoCheck, buildUndo,
    readerSees: (row, authz) => {
      const t = o.cardTier(authz, row.division);
      return !['none', 'sales'].includes(t) && (!o.tab || mctx.tabVisible(authz, row.division, o.tab));
    },
    label: item => nameOf(item),
  }, r, o.multi ? { multi: o.multi } : {});
}

const KINDS = {
  'job.fields': spec('job.fields', { family: 'job', tool: 'propose_job_fields', policy: fieldsPolicy, cardTier: askedTier(fieldsPolicy), cardFields: FIELDS_CARD, tab: 'info',
    noUndo: 'Undo is not available at your level. Someone at level 2 or up can change it on the job card.',
    multi: { max: MAX_JOBS, noun: 'jobs', one: 'job', list: 'jobs', single: 'job' } }),
  'job.homeYear': spec('job.homeYear', { family: 'job', tool: 'propose_job_home_year', policy: homeYearPolicy, cardTier: askedTier(homeYearPolicy, homeTier), cardFields: HOME_CARD, tab: 'home',
    noUndo: 'Undo is not available at your level. It can be set again with Set years on the Home tab.',
    multi: { max: MAX_JOBS, noun: 'jobs', one: 'job', list: 'jobs', single: 'job' } }),
  'job.planner': spec('job.planner', { family: 'planner', tool: 'propose_planner_day', policy: plannerPolicy, cardTier: askedTier(plannerPolicy), cardFields: PLAN_CARD,
    noUndo: 'Undo is not available at your level. Someone at level 2 or up can change the day in the Daily Production Rate planner.' }),
};

const BUILDERS = {
  propose_job_fields: buildFields,
  propose_job_home_year: buildHome,
  propose_planner_day: buildPlanner,
};

module.exports = { TOOLS, KINDS, BUILDERS, FIELDS, FIELD_KEYS, fieldsPolicy, homeYearPolicy, plannerPolicy, jobTier, homeTier, askedTier,
  _test: { blankOf, shown, namesChange, fieldsPrint, homePrint, plannerPrint, withDay, blankDay, dayOf, biKeyOf, divOfKey, L3_LINE, L2_LINE, FIELDS_AFTER } };

// ── PR 4 G5: a new job; a Turf job archived, or brought back ─────────────────
// Appended after G2's kinds, which read nothing of it.
//
//   job.create   PUT /api/data/fct_project_<new id>  { value }, with the
//                create knob (api/lib/mathis-knobs.js createJob): the record
//                "+ Add Project" makes (addProject's blank boxes) with the
//                card's fields, made and listed in its division's index in
//                one statement
//   job.archive  PUT /api/data/fct_project_<id>  { value: the record as
//                read, archived, with archivedAt and archivedBy; baseVersion }
//   job.restore  the same, not archived, with restoredAt and restoredBy
//                (tracker.html archiveProject and restoreProject)
//
// Who: a new job, level 3 and admin in all four divisions (the Projects
// tab's "+ Add Project": perm.canDeleteProject); an archive or a restore,
// Turf level 3 and admin (Archive Job and Restore are Turf's alone). Never
// the sales level, level 1 or level 2. An archive or a restore is refused
// while the job carries a share of a combined invoice or the marks of
// combined invoices deleted: the page's archive dialog says what becomes of
// them, and carries the marks to the jobs left (_invComboCarryMarks).
//
// Cards: a new job's Job and Division rows, then one row per field it is
// given (level 1 and up; the sales level the Job and Division rows); its
// Afterwards, to level 3 and admin, says how it is taken off again: no Undo
// for a new job (D8). An archive's or a restore's Job, Division and State,
// its Afterwards to level 3 and admin. Undo: an archive's is its restore and
// a restore's its archive, for 24 hours while no one archives or restores it
// again. Neither takes a Field Type or a Scope of Work: a new job has
// neither (addProject's blanks), and an archive keeps both as stored.

const crypto = require('crypto');

// The fields a new job's card takes, in the job card's order.
const CREATE_KEYS = ['project-name', 'job-number', 'status', 'contract-type', 'client', 'gc', 'pm', 'super', 'estimator',
  'start-date', 'end-date', 'contract-value'];
// The record "+ Add Project" makes (addProject on the four job pages), as it
// is stored (_projBlob: no dailyRows, which are Daily Tracking's own).
const NEW_JOB_BLANKS = Object.freeze({
  bidItems: [],
  'project-name': '', 'job-number': '', status: '', 'contract-type': '',
  client: '', gc: '', pm: '', super: '', estimator: '', 'client-contact': '',
  address: '', 'city-state': '', 'start-date': '', 'end-date': '', 'contract-days': '',
  'contract-amount': '', 'revised-amount': '', retention: '', scope: '', notes: '',
  sqft: '', invoiced: '',
  prevailing_wage: false, assigned_employees: [], assigned_equipment: [],
});
/** A new job's record: its id, addProject's blanks, the card's fields. */
const newJobRecord = (id, fields) => Object.assign({ id }, clone(NEW_JOB_BLANKS), clone(fields || {}));
/** A new job's id, as the pages make one (letters and digits, time first). */
const newJobId = () => Date.now().toString(36) + crypto.randomBytes(6).toString('hex');

function createSchema() {
  const props = { division: S(40, 'The division the new job is in, as the user named it: Turf Management, Paving, Kiewit Pinetree or Kiewit Mansio.') };
  for (const k of CREATE_KEYS) {
    const f = FIELDS[k];
    if (f.type === 'number') props[f.arg] = { type: ['string', 'number'], description: `${f.label}, as the user gave it.` };
    else if (f.type === 'date') props[f.arg] = S(10, `${f.label} as YYYY-MM-DD.`);
    else if (f.type === 'choice') props[f.arg] = S(40, `${f.label}: one of ${f.choices.join(', ')}.`);
    else props[f.arg] = S(f.max, `${f.label}, exactly as the user typed it.`);
  }
  return { type: 'object', additionalProperties: false, properties: props, required: ['project_name'] };
}

const G5_TOOLS = [
  {
    name: 'propose_job_create', kind: 'job.create', family: 'job', verb: 'create', danger: false, ledger: 'only:owner', homes: DIVS.slice(),
    description: 'Prepare a new job (what "+ Add Project" on the Projects tab does), with its name and, where the user gave them, its job number, status, contract type, client, general contractor, project manager, superintendent, estimator, start date, projected completion and contract value, for the user to confirm. One job per card. Level 3 and admin. Its other boxes (bid lines, Field Type, Scope of Work, the people assigned) are set afterwards. No Undo: a job made by mistake is deleted on the Projects tab.',
    schema: () => createSchema(),
  },
  {
    name: 'propose_job_archive', kind: 'job.archive', family: 'job', verb: 'archive', danger: false, ledger: 'only:owner', homes: ['turf'],
    description: 'Prepare archiving a Turf job (Archive Job on its card): it comes off the job list, Home, Financials, the schedules and the job pickers, and its bid and daily entries are kept, so its production rates still count in Cost Tracking. Not a delete. For the user to confirm. One job per card. Turf only; level 3 and admin.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { division: DIVISION_ARG, job: JOB_ARG }, required: ['job'] }),
  },
  {
    name: 'propose_job_restore', kind: 'job.restore', family: 'job', verb: 'restore', danger: false, ledger: 'only:owner', homes: ['turf'],
    description: 'Prepare bringing an archived Turf job back on the job list (Restore, under Archived jobs), with its bid and daily entries, for the user to confirm. One job per card. Turf only; level 3 and admin. A deleted job is not brought back.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { division: DIVISION_ARG, job: S(160, 'The archived job, as the user named it (its name or job number), or a choice\'s text from an earlier question.') }, required: ['job'] }),
  },
];

/** job.create: level 3 and admin in every job division (the Projects tab's "+ Add Project"). */
function createPolicy(authz, d) {
  const p = basePolicy(authz, d, 'the job list');
  if (!p.ok) return p;
  if (!tiers.L3_UP.includes(p.tier)) return { ok: false, tier: p.tier, reason: `Your level in ${label(d)} cannot add a job: that is level 3 and admin.` };
  return p;
}

/** job.archive and job.restore: Turf level 3 and admin (Archive Job and Restore are Turf's alone). */
function archivePolicy(authz, d) {
  const p = basePolicy(authz, d, 'a job\'s archive');
  if (!p.ok && p.tier === 'none') return p;
  if (d !== 'turf') return { ok: false, tier: p.tier, reason: `Only Turf jobs are archived: ${label(d)}'s job cards have no Archive Job.` };
  if (!p.ok) return p;
  if (!tiers.L3_UP.includes(p.tier)) return { ok: false, tier: p.tier, reason: 'A Turf job is archived or restored by level 3 and admin.' };
  return p;
}

/**
 * The name of a job in the division (listed, archived, any record) whose
 * number is `num`, other than `exceptId`; null for none, undefined where the
 * read failed. Best-effort: two new jobs of one number at the same moment
 * can both land, as two pages' "+ Add Project" can.
 */
async function numberHeld(sql, co, d, num, exceptId) {
  const prefix = `${co}:${W.jobKeyOf(d, '')}`;
  try {
    const r = await sql`
      SELECT value->>'project-name' AS name FROM app_data
      WHERE left(key, ${prefix.length}::int) = ${prefix} AND jsonb_typeof(value) = 'object'
        AND lower(btrim(COALESCE(value->>'job-number', ''))) = lower(btrim(${txt(num)}::text))
        AND key <> ${prefix + txt(exceptId)}
      LIMIT 1`;
    const rows = Array.isArray(r) ? r : (r && r.rows) || [];
    return rows.length ? (txt(rows[0].name).trim() || 'Untitled') : null;
  } catch (err) {
    console.error('[mathis-actions] job numbers unread:', err.message);
    return undefined;
  }
}

const CREATE_AFTER = 'Listed on every job page within a minute. Its other boxes are blank until set on the job card.';
const CREATE_PICKS = 'Field Type and Scope of Work can be set on the job card or through Mathis (level 2 and up).';
const NO_UNDO_CREATE = 'No Undo for a new job: to take it off again, delete it on the Projects tab (its name typed to confirm).';

async function buildCreate(b, input) {
  const kind = 'job.create';
  const P = C.preview();
  const given = input || {};
  const pick = await pickDivision(b, given, kind, createPolicy, DIVS, []);
  if (!pick.division) return pick.out;
  const d = pick.division;
  const fields = {};
  for (const k of CREATE_KEYS) {
    const f = FIELDS[k];
    const raw = given[f.arg];
    if (raw === undefined || raw === null) continue;
    const r = await valueFor(b, d, f, raw);
    if (r.error) return { error: r.error };
    if (r.value !== '') fields[k] = r.value;
  }
  const name = txt(fields['project-name']).trim();
  if (!name) return { error: 'Name the new job, in the user\'s words.' };
  const num = txt(fields['job-number']).trim();
  if (num) {
    const held = await numberHeld(b.sql, b.co, d, num, null);
    if (held === undefined) return { error: 'The job list could not be read just now. Try again.' };
    if (held) return { refused: `Job ${num} already exists: ${held}.`, kind, division: d };
  }
  const job = { id: newJobId() };
  const id = job.id;
  const lbl = R.jobLabel({ name, jobNumber: num });
  const card = P.baseCard(b, { kind, division: d, title: `New job \u00b7 ${lbl}`, record: lbl, summary: `${lbl} \u00b7 ${label(d)}` });
  const rows = [P.row('job', 'Job', lbl), P.row('division', 'Division', label(d))];
  for (const k of CREATE_KEYS) {
    if (k === 'project-name' || k === 'job-number' || !has(fields, k)) continue;
    rows.push(P.row(k, FIELDS[k].label, shown(k, fields[k])));
  }
  card.blocks.push({ heading: lbl, rows });
  P.section(card, 'afterwards', 'Afterwards', [CREATE_AFTER, HOME_DIVS.includes(d) ? CREATE_PICKS : null, NO_UNDO_CREATE]);
  const key = W.jobKeyOf(d, job.id);
  const value = newJobRecord(id, fields);
  return {
    kind, verb: 'create', division: d, record: lbl, card,
    items: [{ kind, division: d, recordId: key, basePrint: createPrint(id, false, null),
      before: { id, name: lbl }, after: { fields },
      request: { key, id, number: num, call: { handler: 'data/[key]', method: 'PUT', query: { key, versions: '1' }, body: { value } } } }],
  };
}

/** job.create: whether its key holds anything yet, and the job holding its number. */
const createPrint = (id, exists, holder) => C.printOf({ id: String(id), exists: Boolean(exists), holder: holder || null });

// ── job.archive and job.restore ─────────────────────────────────────────────

/** Does a job carry a share of a combined invoice, or the marks of combined invoices deleted? (tracker.html _invComboOf, invoiceCombosGone) */
function combosOf(v) {
  if (!isObj(v)) return false;
  const shares = (Array.isArray(v.invoices) ? v.invoices : []).some(l => isObj(l) && isObj(l.combo) && l.combo.id != null && String(l.combo.id) !== '');
  const gone = isObj(v.invoiceCombosGone) && Object.keys(v.invoiceCombosGone).length > 0;
  return shares || gone;
}

/** job.archive and job.restore: the job's state and what it carries of combined invoices. */
function archivePrint(id, read) {
  const st = W.stateOf(read);
  const v = read && read.exists && isObj(read.value) ? read.value : null;
  return C.printOf({ id: String(id), deleted: st.deleted, archived: st.archived, archivedAt: st.archivedAt,
    restoredAt: v && v.restoredAt != null ? v.restoredAt : null, combos: combosOf(v) });
}

/** A listed Turf job the user named, read now: { job, read } | { out }. One archived already is said so. */
async function resolveListed(b, text, kind) {
  const d = 'turf';
  const jobText = txt(text).replace(/\s+/g, ' ').trim();
  if (jobText && !R.matchJob(await b.projects(d), jobText).job) {
    let arc = null;
    try { arc = R.matchJob(await archivedJobs(b, d), jobText).job || null; } catch (err) { arc = null; }
    if (arc && (b.inTyped(jobText) || b.inTyped(arc.name) || (arc.jobNumber && b.inTyped(arc.jobNumber)))) {
      return { out: { refused: `${R.jobLabel(arc)} is archived already.`, kind, division: d } };
    }
  }
  return resolveJob(b, d, jobText, kind);
}

/** An archived Turf job the user named, read now: { job, read } | { out }. */
async function resolveArchived(b, text, kind) {
  const P = C.preview();
  const d = 'turf';
  const jobText = txt(text).replace(/\s+/g, ' ').trim();
  let list;
  try { list = await archivedJobs(b, d); } catch (err) { return { out: { error: 'The archived jobs could not be read just now. Try again.' } }; }
  const none = { out: { refused: 'There are no archived jobs in Turf Management.', kind, division: d } };
  const question = 'Which archived job is this for?';
  if (!jobText) return list.length ? { out: withKind(P.needs('job', question, P.jobChoices(list)), kind, d) } : none;
  const m = R.matchJob(list, jobText);
  if (!m.job) {
    const listed = R.matchJob(await b.projects(d), jobText).job;
    if (listed && (b.inTyped(jobText) || b.inTyped(listed.name))) return { out: { refused: `${R.jobLabel(listed)} is on the job list, not archived.`, kind, division: d } };
    if (!list.length) return none;
    const q = m.choices && m.choices.length && !m.none ? `"${jobText.slice(0, 60)}" matches more than one archived job. Which one?`
      : `No archived Turf job matches "${jobText.slice(0, 60)}". Which one?`;
    return { out: withKind(P.needs('job', q, P.jobChoices(m.choices && m.choices.length ? m.choices : list)), kind, d) };
  }
  if (!b.inTyped(jobText) && !b.inTyped(m.job.name) && !(m.job.jobNumber && b.inTyped(m.job.jobNumber))) {
    return { out: withKind(P.needs('job', question, P.jobChoices([m.job])), kind, d) };
  }
  const read = await W.readJob(b.sql, b.co, d, m.job.id);
  if (!read.job) return { out: { refused: `${R.jobLabel(m.job)} is no longer in the archive.`, kind, division: d } };
  return { job: { id: String(m.job.id), label: R.jobLabel(m.job) }, read };
}

const ARCHIVE_AFTER = 'Off every job list; its rates still count in Cost Tracking. Its bid, daily entries, documents and Procurement rows are kept.';
const RESTORE_AFTER = 'Back on every job list within a minute, with its bid and daily entries.';
const stateText = archived => (archived ? 'Archived' : 'On the job list');

/**
 * An archive's card (restoring false) or a restore's. `preset` (an Undo, a
 * stale card made again): { id, label }.
 */
async function buildArchive(b, input, preset, restoring) {
  const kind = restoring ? 'job.restore' : 'job.archive';
  const P = C.preview();
  const d = 'turf';
  let job, read;
  if (preset) {
    const pol = archivePolicy(b.authz, d);
    if (!pol.ok) return { refused: pol.reason, kind, division: d };
    read = await W.readJob(b.sql, b.co, d, preset.id);
    if (!read.job) return { error: 'That job is no longer on the job list or in the archive.' };
    job = { id: String(preset.id), label: R.jobLabel({ name: txt(read.job['project-name']) || preset.label || 'Untitled', jobNumber: txt(read.job['job-number']) }) };
  } else {
    const given = input || {};
    const jobText = txt(given.job).replace(/\s+/g, ' ').trim();
    const pick = await pickDivision(b, given, kind, archivePolicy, [d], [jobText]);
    if (!pick.division) return pick.out;
    const r = restoring ? await resolveArchived(b, jobText, kind) : await resolveListed(b, jobText, kind);
    if (r.out) return r.out;
    ({ job, read } = r);
  }
  const v = read.job;
  if (restoring && v.archived !== true) return { refused: `${job.label} is on the job list, not archived.`, kind, division: d };
  if (!restoring && v.archived === true) return { refused: `${job.label} is archived already.`, kind, division: d };
  if (combosOf(v)) {
    return { refused: restoring ? `${job.label} carries combined invoices. Restore it from Archived jobs on the Projects tab.`
      : `${job.label} carries combined invoices. Archive it on the Projects tab: its combined invoices need the archive dialog.`, kind, division: d };
  }
  const card = P.baseCard(b, { kind, division: d, title: `${restoring ? 'Restore' : 'Archive'} a job \u00b7 ${job.label}`, record: job.label, summary: `${job.label} \u00b7 ${label(d)}` });
  card.blocks.push({ heading: job.label, rows: [P.row('job', 'Job', job.label), P.row('division', 'Division', label(d)),
    P.row('state', 'State', stateText(!restoring), { before: stateText(restoring) })] });
  P.section(card, 'afterwards', 'Afterwards', [restoring ? RESTORE_AFTER : ARCHIVE_AFTER,
    'Undo for 24 hours, while no one archives or restores it again.', await atConfirm(b, d, v, preset)]);
  const key = W.jobKeyOf(d, job.id);
  return {
    kind, verb: restoring ? 'restore' : 'archive', division: d, record: job.label, card,
    items: [{ kind, division: d, recordId: key, basePrint: archivePrint(job.id, read),
      before: { id: job.id, name: job.label, archived: v.archived === true, archivedAt: v.archivedAt == null ? null : txt(v.archivedAt),
        restoredAt: v.restoredAt == null ? null : txt(v.restoredAt) },
      after: { archived: !restoring },
      // The change log's call: the record goes whole, as read, with only these set.
      request: { key, id: job.id, call: { handler: 'data/[key]', method: 'PUT', query: { key, versions: '1' },
        body: { value: restoring ? { archived: false, restoredAt: '(at confirm)', restoredBy: '(the confirming login)' }
          : { archived: true, archivedAt: '(at confirm)', archivedBy: '(the confirming login)' } } },
        // The name the write sets (the login that may confirm it, only:owner),
        // so a confirm whose answer was lost is told from a page's archive or
        // restore made meanwhile (archiveHolds).
        by: who({ authz: b.authz }) } }],
  };
}

// ── Execution (G5) ──────────────────────────────────────────────────────────

const who = ctx => txt(ctx && ctx.authz && (ctx.authz.name || ctx.authz.username));

/** Does the record hold the new job the item made? */
function createHolds(item, read) {
  const v = read && read.exists && isObj(read.value) ? read.value : null;
  const f = (item.after && item.after.fields) || {};
  return Boolean(v) && String(v.id) === keyParts(item).id && txt(v['project-name']) === txt(f['project-name'])
    && txt(v['job-number']) === txt(f['job-number']);
}

/**
 * Does the record show the archive (or the restore) the item made? A new
 * archive (or restore) stamp, under the confirming login's name where the
 * card kept it: one a page made meanwhile under another name is not this
 * card's.
 */
function archiveHolds(item, read) {
  const v = read && read.exists && isObj(read.value) ? read.value : null;
  if (!v) return false;
  const bf = item.before || {};
  const by = txt(item.request && item.request.by);
  if (item.kind === 'job.archive') return v.archived === true && txt(v.archivedAt) !== txt(bf.archivedAt) && (!by || txt(v.archivedBy) === by);
  return v.archived !== true && txt(v.restoredAt) !== txt(bf.restoredAt) && (!by || txt(v.restoredBy) === by);
}

const createRun = {
  async preflight(ctx, row, item) {
    const { key, id } = keyParts(item);
    const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
    if (read.exists) return { stale: true, why: 'A record under this new job\'s id appeared meanwhile. Nothing was made.' };
    const num = txt(item.request && item.request.number);
    if (num) {
      const held = await numberHeld(ctx.sql, ctx.authz.companyCode, row.division, num, id);
      if (held === undefined) return { error: 'The job list could not be read just now.', status: 500 };
      if (held) return { error: `Job ${num} already exists: ${held}. Nothing was made.`, status: 403 };
    }
    return { ok: true, current: null };
  },
  async run(ctx, row, item) {
    const call = item.request.call;
    const a = await C.runCall(ctx, call, { mathis: { create: true } });
    const { key } = keyParts(item);
    if (a && a.status === 200 && a.body && a.body.ok) {
      return { outcome: 'landed', answer: a, after: clone(item.after), afterPrint: createPrint(keyParts(item).id, true, null), message: `${nameOf(item)} is added.` };
    }
    // Made by an earlier attempt whose answer was lost: its record is there.
    if (a && a.status === 409 && a.body && a.body.error === 'Exists') {
      const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
      if (createHolds(item, read)) return { outcome: 'landed', answer: a, after: clone(item.after), afterPrint: createPrint(keyParts(item).id, true, null), message: `${nameOf(item)} is added.` };
      return { outcome: 'refused', answer: a, message: 'A record under this new job\'s id is there already, so nothing was made.' };
    }
    return C.failure(a);
  },
  async landed(sql, row, item) {
    const read = await W.readKey(sql, row.company_code, keyParts(item).key);
    if (!createHolds(item, read)) return { landed: false };
    return { landed: true, after: clone(item.after), afterPrint: createPrint(keyParts(item).id, true, null), message: `${nameOf(item)} is added.` };
  },
  goneMessage: () => 'Nothing was made.',
};

function archiveRun(restoring) {
  const kindKey = restoring ? 'job.restore' : 'job.archive';
  const done = item => (restoring ? `${nameOf(item)} is back on the job list.` : `${nameOf(item)} is archived.`);
  return {
    async preflight(ctx, row, item) {
      const { key, id } = keyParts(item);
      const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
      if (W.stateOf(read).deleted) return { gone: true };
      if (archivePrint(id, read) !== item.base_print) {
        return { stale: true, why: `${nameOf(item)} was archived, restored or given combined invoices since this card was made. Nothing was changed.` };
      }
      return { ok: true, current: { value: read.value, version: read.version } };
    },
    async run(ctx, row, item, current) {
      const { key, id } = keyParts(item);
      const at = await W.baseFor(ctx, key, current);
      if (at.stale || !isObj(at.value)) return { outcome: 'stale', why: `${nameOf(item)} changed while this card was being confirmed. Nothing more was changed.` };
      const stamp = new Date().toISOString();
      const value = restoring ? Object.assign({}, at.value, { archived: false, restoredAt: stamp, restoredBy: who(ctx) })
        : Object.assign({}, at.value, { archived: true, archivedAt: stamp, archivedBy: who(ctx) });
      const call = { handler: 'data/[key]', method: 'PUT', query: { key, versions: '1' }, body: { value, baseVersion: at.base } };
      const a = await C.runCall(ctx, call);
      if (a && a.status === 200 && a.body && a.body.ok) {
        W.noteWrite(ctx, key, current, at, a.body.version || null);
        const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
        return { outcome: 'landed', answer: a, after: clone(item.after), afterPrint: archivePrint(id, read), message: done(item) };
      }
      const c = W.conflictOf(a);
      if (c === 'Deleted' || (a && a.status === 404)) return { outcome: 'gone', answer: a };
      if (c === 'Archived' || c === 'Conflict') return { outcome: 'stale', answer: a, why: `${nameOf(item)} changed since this card was made. Nothing was changed.` };
      return C.failure(a);
    },
    async landed(sql, row, item) {
      const { key, id } = keyParts(item);
      const read = await W.readKey(sql, row.company_code, key);
      if (!archiveHolds(Object.assign({ kind: kindKey }, item), read)) return { landed: false };
      return { landed: true, after: clone(item.after), afterPrint: archivePrint(id, read), message: done(item) };
    },
    goneMessage: (row, item) => `${nameOf(item)} is no longer on the job list or in the archive. Nothing was changed.`,
  };
}

async function archiveUndoCheck(ctx, row, item) {
  const { key, id } = keyParts(item);
  const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
  if (W.stateOf(read).deleted) return { reason: `${nameOf(item)} is no longer on the job list, so Undo is no longer offered.` };
  if (archivePrint(id, read) !== item.after_print) return { reason: `${nameOf(item)} was archived or restored again since, so Undo is no longer offered.` };
  return { ok: true, current: read };
}

// A G5 card's reader tier (job.create, job.archive, job.restore, and
// fin.bonus by way of the export) is G2's askedTier: the division question
// is read at the asker's level in the first division where the kind lets
// them; a reader the kind lets nowhere reads the hidden card.

const ARCHIVE_SEES = { rows: ['job', 'division', 'state'], sections: [] };
const ARCHIVE_L3 = { rows: ['job', 'division', 'state'], sections: ['afterwards'] };
const ARCHIVE_CARD = C.cardFields({ sales: ID, level1: ARCHIVE_SEES, level2: ARCHIVE_SEES, level3: ARCHIVE_L3, admin: ARCHIVE_L3, platform: ARCHIVE_L3 });
const CREATE_ROWS = ['job', 'division'].concat(CREATE_KEYS.filter(k => k !== 'project-name' && k !== 'job-number'));
const CREATE_SEES = { rows: CREATE_ROWS, sections: [] };
const CREATE_L3 = { rows: CREATE_ROWS, sections: ['afterwards'] };
const CREATE_CARD = C.cardFields({ sales: ID, level1: CREATE_SEES, level2: CREATE_SEES, level3: CREATE_L3, admin: CREATE_L3, platform: CREATE_L3 });

function g5Spec(kindKey, o) {
  return Object.assign({
    key: kindKey, family: 'job', records: 'job', verb: o.verb, danger: false, tool: o.tool,
    policy: o.policy, cardTier: askedTier(o.policy), cardFields: o.cardFields, confirmText: null,
    touched: (row, item) => ({ kind: 'job', divisions: [row.division], ids: [keyParts(item).id].filter(Boolean) }),
    inverse: () => o.inverse || null,
    noUndoAtLevel: () => o.noUndo,
    undoCheck: o.inverse ? archiveUndoCheck : async () => ({ reason: NO_UNDO_CREATE }),
    buildUndo: o.inverse ? (b, row, item) => buildArchive(b, null, { id: keyParts(item).id, label: nameOf(item) }, o.inverse === 'job.restore')
      : async () => ({ error: NO_UNDO_CREATE }),
    readerSees: (row, authz) => !['none', 'sales'].includes(jobTier(authz, row.division)),
    label: item => nameOf(item),
  }, o.inverse ? {} : { noUndoNote: () => NO_UNDO_CREATE }, o.run);
}

TOOLS.push(...G5_TOOLS);
Object.assign(KINDS, {
  'job.create': g5Spec('job.create', { verb: 'create', tool: 'propose_job_create', policy: createPolicy, cardFields: CREATE_CARD, run: createRun,
    noUndo: NO_UNDO_CREATE }),
  'job.archive': g5Spec('job.archive', { verb: 'archive', tool: 'propose_job_archive', policy: archivePolicy, cardFields: ARCHIVE_CARD,
    run: archiveRun(false), inverse: 'job.restore',
    noUndo: 'Undo is not available at your level. A level 3 or admin can restore it from Archived jobs on the Projects tab.' }),
  'job.restore': g5Spec('job.restore', { verb: 'restore', tool: 'propose_job_restore', policy: archivePolicy, cardFields: ARCHIVE_CARD,
    run: archiveRun(true), inverse: 'job.archive',
    noUndo: 'Undo is not available at your level. A level 3 or admin can archive it again with Archive Job on its card.' }),
});
Object.assign(BUILDERS, {
  propose_job_create: buildCreate,
  propose_job_archive: (b, input) => buildArchive(b, input, null, false),
  propose_job_restore: (b, input) => buildArchive(b, input, null, true),
});
Object.assign(module.exports, { createPolicy, archivePolicy, pickDivision,
  _g5: { NEW_JOB_BLANKS, CREATE_KEYS, newJobRecord, combosOf, archivePrint, createPrint, numberHeld,
    NO_UNDO_CREATE, CREATE_AFTER, CREATE_PICKS, ARCHIVE_AFTER, RESTORE_AFTER } });
