'use strict';
/**
 * Invented jobs and daily entries for the one-job read suites
 * (scripts/test-mathis-one-job-reads-sql.js, scripts/test-mathis-one-job-cap-sql.js).
 *
 * Every name, number and figure here is made up. The layout is deterministic
 * (a fixed-seed generator), so two runs, and two code paths in one run, read
 * exactly the same rows.
 *
 *   build({ others })   the jobs of the four job divisions and `others`
 *                       daily entries spread over them, plus the named jobs
 *                       below with entries of their own
 *   load(q, co, fx)     writes them: each division's job index and records
 *                       (app_data) and the entries (daily_tracking)
 *
 * The named jobs, by what they exercise:
 *   SFA   "Sample Field Job A" (Turf): the job asked about. Its entries run
 *         recent and OLD — the old ones dated before every other entry, so in
 *         the daily read's order (newest first) they come after everything
 *         else, past row 25,000 on the big fixture.
 *   SFAP  "Sample Field Job A" again, in Paving: one name in two divisions.
 *   SFAB  "Sample Field Job AB" (Turf): a longer name that contains SFA's.
 *   SFC   "  sample field job c  " (Turf) and SFCK "SAMPLE FIELD JOB C"
 *         (Kiewit Pinetree): one name up to case and spaces in two divisions.
 *   DONE  "Sample Closed Job" (Mansio), status Complete.
 *   ARCH  "Sample Archived Job" (Turf), archived: on the index's archived
 *         list and marked archived, with entries of its own.
 *   LONG  a Turf job whose name runs past 120 characters.
 *   UNT1, UNT2  two Turf jobs with no name ("Untitled").
 *   NUMD  "Sample Numbered Job" (Kiewit Pinetree) whose job number is also
 *         the start of another's.
 *
 * With build({ odd: true }), entries the Labor tab leaves out or folds, on
 * top of the rest (no draw from the generator, so the others stay as they
 * are): five people's correction entries of -400 hours on another Turf job
 * (not counted: labor hours are above zero), and "Test Laborer 39" typed
 * with a trailing no-break space on SFA and on another Turf job (one person
 * with "Test Laborer 39": String.prototype.trim takes the no-break space
 * off). Both move a person's hours over every listed job, which is what
 * ranks the people on a Labor answer.
 */

const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const KEYS = {
  turf:   { index: 'fct_projects_index',        prefix: 'fct_project_' },
  paving: { index: 'fct_paving_projects_index', prefix: 'fct_paving_project_' },
  kiewit: { index: 'fct_kiewit_projects_index', prefix: 'fct_kiewit_project_' },
  mansio: { index: 'fct_mansio_projects_index', prefix: 'fct_mansio_project_' },
};
const PER_DIV = { turf: 40, paving: 30, kiewit: 24, mansio: 16 };
const STATUSES = ['In Progress', 'Awarded', 'Complete', 'Bidding', 'In Progress'];
const PEOPLE = ['Test Foreman One', 'Test Foreman Two'].concat(
  Array.from({ length: 38 }, (_, i) => `Test Laborer ${String(i + 1).padStart(2, '0')}`));
const CLASSES = ['Foreman', 'Operator', 'Laborer', 'Driver'];
const FIELD_TYPES = ['Labor', 'Labor', 'Labor', 'Equipment', 'Material', 'Haul — On Site'];
const MACHINES = ['Sample Excavator - 0101', 'Sample Loader - 0202', 'Sample Roller - 0303', 'Sample Pickup - 0404'];

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
function dayAfter(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function build(opts = {}) {
  const others = opts.others == null ? 30000 : opts.others;
  const sfaRecent = opts.sfaRecent == null ? 300 : opts.sfaRecent;
  const sfaOld = opts.sfaOld == null ? 1200 : opts.sfaOld;
  const rand = rng(opts.seed || 20270101);
  const jobs = { turf: [], paving: [], kiewit: [], mansio: [] };
  const named = {};
  let num = 25000;
  const add = (d, id, name, extra) => {
    const p = Object.assign({ id, 'project-name': name, 'job-number': String(++num), status: 'In Progress' }, extra || {});
    jobs[d].push(p);
    return p;
  };
  for (const d of DIVS) {
    for (let i = 1; i <= PER_DIV[d]; i++) {
      add(d, `${d.slice(0, 2)}${String(i).padStart(3, '0')}`,
        `Sample ${d === 'turf' ? 'Field' : d === 'paving' ? 'Lot' : 'Site'} ${String(i).padStart(3, '0')}`,
        { status: STATUSES[i % STATUSES.length] });
    }
  }
  named.SFA  = add('turf',   'sfa',  'Sample Field Job A');
  named.SFAP = add('paving', 'sfap', 'Sample Field Job A');
  named.SFAB = add('turf',   'sfab', 'Sample Field Job AB');
  named.SFC  = add('turf',   'sfc',  '  sample field job c  ');
  named.SFCK = add('kiewit', 'sfck', 'SAMPLE FIELD JOB C');
  named.DONE = add('mansio', 'done', 'Sample Closed Job', { status: 'Complete' });
  named.ARCH = add('turf',   'arch', 'Sample Archived Job', { archived: true });
  named.LONG = add('turf',   'long', `Sample Long Named Job ${'with a very long description '.repeat(5)}end`);
  named.UNT1 = add('turf',   'unt1', '');
  named.UNT2 = add('turf',   'unt2', '');
  named.NUMD = add('kiewit', 'numd', 'Sample Numbered Job', { 'job-number': '7001' });
  // A job number that starts with NUMD's.
  jobs.kiewit[0]['job-number'] = '70015';

  const listed = d => jobs[d].filter(p => p.archived !== true);
  const everyJob = [];
  for (const d of DIVS) for (const p of listed(d)) if (p.id !== 'sfa') everyJob.push([d, p.id]);
  // ARCH is off the list but keeps its entries.
  everyJob.push(['turf', 'arch']);

  const rows = [];
  let n = 0;
  const entry = (d, pid, date) => {
    const r = rand();
    const ft = FIELD_TYPES[Math.floor(rand() * FIELD_TYPES.length)];
    const labor = ft === 'Labor' || ft.startsWith('Haul');
    const hours = labor ? Math.round((2 + rand() * 8) * 4) / 4 : 0;
    const rate = labor ? 20 + Math.floor(rand() * 40) + 0.25 * Math.floor(rand() * 4) : 0;
    rows.push({
      row_id: `oj-${String(++n).padStart(6, '0')}`,
      division: d, project_id: pid, date,
      field_type: ft,
      employee: labor ? PEOPLE[Math.floor(rand() * PEOPLE.length)] : (r < 0.1 ? ' ' : null),
      job_class: labor ? CLASSES[Math.floor(rand() * CLASSES.length)] : null,
      cost_code: String(100 + 10 * Math.floor(rand() * 8)),
      sub_code: 'ABCD'[Math.floor(rand() * 4)],
      labor_hours: hours,
      rate,
      num_laborers: labor ? 1 + Math.floor(rand() * 5) : 0,
      equipment: ft === 'Equipment' ? MACHINES[Math.floor(rand() * MACHINES.length)] : null,
      equip_hours: ft === 'Equipment' ? Math.round(rand() * 10 * 2) / 2 : 0,
      equip_unit_cost: ft === 'Equipment' ? 50 + Math.floor(rand() * 100) : 0,
      material: ft === 'Material' ? 'Sample Stone' : null,
      material_cost: ft === 'Material' ? Math.round(rand() * 200000) / 100 : 0,
      quantity: ft === 'Labor' && rand() < 0.5 ? Math.round(rand() * 500) : 0,
    });
  };
  // The others: 2025-06-01 on, a few a day.
  for (let i = 0; i < others; i++) {
    const [d, pid] = everyJob[Math.floor(rand() * everyJob.length)];
    entry(d, pid, dayAfter('2025-06-01', Math.floor(rand() * 580)));
  }
  // SFA: recent, then old — dated 2024, before every other entry.
  for (let i = 0; i < sfaRecent; i++) entry('turf', 'sfa', dayAfter('2026-10-01', Math.floor(rand() * 90)));
  for (let i = 0; i < sfaOld; i++) entry('turf', 'sfa', dayAfter('2024-01-02', Math.floor(rand() * 360)));
  if (opts.odd) {
    const odd = (pid, employee, hours, date) => rows.push({
      row_id: `oj-odd-${String(++n).padStart(6, '0')}`, division: 'turf', project_id: pid, date, field_type: 'Labor',
      employee, job_class: 'Laborer', cost_code: '110', sub_code: 'A', labor_hours: hours, rate: 30, num_laborers: 1,
      equipment: null, equip_hours: 0, equip_unit_cost: 0, material: null, material_cost: 0, quantity: 0,
    });
    for (let i = 1; i <= 5; i++) odd('tu001', PEOPLE[i + 1], -400, '2025-07-01');
    odd('sfa', 'Test Laborer 39\u00a0', 30, '2026-12-20');
    odd('tu002', 'Test Laborer 39\u00a0', 900, '2025-08-01');
  }
  return { jobs, named, rows, listed };
}

async function load(q, co, fx) {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [co]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${co}:%`]);
  for (const d of DIVS) {
    const k = KEYS[d];
    const listed = fx.jobs[d].filter(p => p.archived !== true).map(p => p.id);
    const archived = fx.jobs[d].filter(p => p.archived === true).map(p => p.id);
    const idx = archived.length ? { ids: listed, archived } : listed;
    await q(`INSERT INTO app_data (key, value) VALUES ($1, $2)`, [`${co}:${k.index}`, JSON.stringify(idx)]);
    for (const p of fx.jobs[d]) {
      await q(`INSERT INTO app_data (key, value) VALUES ($1, $2)`, [`${co}:${k.prefix}${p.id}`, JSON.stringify(p)]);
    }
  }
  const cols = ['row_id', 'division', 'project_id', 'date', 'field_type', 'employee', 'job_class', 'cost_code', 'sub_code',
    'labor_hours', 'rate', 'num_laborers', 'equipment', 'equip_hours', 'equip_unit_cost', 'material', 'material_cost', 'quantity'];
  const types = ['text', 'text', 'text', 'date', 'text', 'text', 'text', 'text', 'text',
    'numeric', 'numeric', 'numeric', 'text', 'numeric', 'numeric', 'text', 'numeric', 'numeric'];
  for (let i = 0; i < fx.rows.length; i += 5000) {
    const part = fx.rows.slice(i, i + 5000);
    const arrays = cols.map(c => part.map(r => r[c]));
    await q(`INSERT INTO daily_tracking (company_code, ${cols.join(', ')})
             SELECT $1, * FROM unnest(${types.map((t, j) => `$${j + 2}::${t}[]`).join(', ')})`, [co].concat(arrays));
  }
  await q(`ANALYZE daily_tracking`);
}

module.exports = { build, load, DIVS, KEYS, PEOPLE };
