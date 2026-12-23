'use strict';
/**
 * A job's Construction Schedule (PR 4 G6): its rows and its header. Each
 * write is the page's own save of the whole schedule, as the confirming
 * login, with the one change on the schedule Mathis read and the version it
 * read then (D17, D21; ./job-write.js keeps the chain of a card's writes):
 *
 *   conschedule.row         PUT /api/data/fct_conschedule_<job>  { value: <the stored schedule, one row's fields set>, baseVersion }
 *   conschedule.row.add     …  one row added at the end, as the tab's + Task, + Milestone and + Divider add one
 *   conschedule.row.delete  …  one row taken out (red, typed)
 *   conschedule.header      …  the header's fields set
 *
 * (fct_kiewit_conschedule_ and fct_mansio_conschedule_ likewise; query
 * versions=1.) The data handler holds every Mathis save of a schedule to the
 * same tiers (api/lib/mathis-knobs.js scheduleRefusal) and refuses a Mathis
 * merge into one outright (schedulePatchRefusal).
 *
 * Who (D2, job-field-tiers.js CONSCHEDULE_TIERS): Turf level 3, admin and
 * platform; Kiewit Pinetree and Kiewit Mansio level 2 and up. Never sales,
 * level 1 or Turf level 2. Paving has no Construction Schedule. The job must
 * be on the job list, not archived, and its schedule saved once (the tab
 * saves it at the first change).
 *
 * What the tab does that a card mirrors (_csEdit and its listener): a status
 * set to Complete on a row at 0% (or blank) sets % Done to 100; a date set
 * that leaves both dates on a row clears its Duration, which the dates then
 * give; a new Code drops a Subcode that no longer fits it. A row is added at
 * the end with the tab's own blank row. Never what a row depends on, never
 * which task a row is timed with, never a row moved (D14), never a template
 * applied (that is done on the Construction Schedule tab), never the
 * schedule's delete.
 *
 * Cards: Job, Division and the row, then one row per change, before and
 * after. A sales reader (Turf's sales level has the tab) sees the Job and
 * Division rows only; a reader with no Construction tab (level 1, Turf level
 * 2) the hidden card. The header's Project Manager is a row, never in a
 * title, record or summary (R20). What a change does to the bid's completion
 * is said to level 3 and up only (the readers who see bid lines).
 */

const policy = require('../policy');
const R = require('../resolve');
const mctx = require('../../mathis-context');
const tiers = require('../../job-field-tiers');
const W = require('./job-write');
const C = require('./common');

const { txt } = C;
const HOMES = ['turf', 'kiewit', 'mansio'];
const JOB_DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const MAX_ROWS = 25;
const S = (max, description) => ({ type: 'string', maxLength: max, description });
const isObj = W.isObj;
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
const has = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k);
const fold = s => txt(s).replace(/\s+/g, ' ').trim().toLowerCase();
const label = d => policy.divisionLabel(d);

const PAVING_NONE = 'Paving has no Construction Schedule.';
const ELSEWHERE = 'Construction Schedules are kept in Turf Management, Kiewit Pinetree and Kiewit Mansio.';
const TEMPLATE_WORDS = 'Applying a construction template is not done from chat: do it on the Construction Schedule tab.';
const D14_WORDS = 'Moving a row, what a row depends on, and which task a row runs at the same time as are set on the Construction Schedule tab, not from chat.';
const NO_UNDO = 'Undo is not available at your level. Someone who may change the Construction Schedule can do it on its tab.';

// ── The schedule's rows, as the tab keeps them ──────────────────────────────

const STATUSES = ['Not Yet Started', 'In Progress', 'Complete', 'On Hold'];
const PRIORITIES = ['High', 'Medium', 'Low'];
const TIMINGS = ['In sequence', 'Same time as the task above', 'Ongoing'];
const KINDS_OF_ROW = ['task', 'milestone', 'divider'];
const KIND_WORD = { task: 'Task', milestone: 'Milestone', divider: 'Divider' };

// [stored field, the tool's name for it, the tab's column, how it is read, the rows that have it]
const FIELD_LIST = [
  ['description', 'description', 'Description', 'text', ['task', 'milestone', 'divider']],
  ['code', 'code', 'Code', 'code', ['task', 'milestone']],
  ['subcode', 'subcode', 'Subcode', 'subcode', ['task', 'milestone']],
  ['status', 'status', 'Status', 'status', ['task', 'milestone']],
  ['priority', 'priority', 'Priority', 'priority', ['task']],
  ['start', 'start', 'Start Date', 'date', ['task', 'milestone']],
  ['end', 'end', 'End Date', 'date', ['task']],
  ['duration', 'duration', 'Duration', 'duration', ['task']],
  ['sched', 'timing', 'Timing', 'timing', ['task']],
  ['deliverable', 'deliverable', 'Deliverable', 'text', ['task', 'milestone']],
  ['pct', 'pct', '% Done', 'pct', ['task']],
  ['offField', 'off_field', 'Off-field', 'bool', ['task']],
];
const FIELDS = {};
for (const [key, arg, lbl, type, kinds] of FIELD_LIST) FIELDS[key] = { key, arg, label: lbl, type, kinds };
const BY_ARG = {};
for (const f of Object.values(FIELDS)) BY_ARG[f.arg] = f;
const FIELD_ARGS = FIELD_LIST.map(f => f[1]);

// The header's boxes: [stored field, the tool's name for it, the tab's label].
const HEADER_LIST = [['heading', 'heading', 'Heading'], ['projectTitle', 'project_title', 'Project Title'], ['pm', 'pm', 'Project Manager'],
  ['company', 'company', 'Company Name'], ['date', 'date', 'Date']];
const HEADER_BY_ARG = {};
for (const [key, arg, lbl] of HEADER_LIST) HEADER_BY_ARG[arg] = { key, arg, label: lbl };
const HEADER_ARGS = HEADER_LIST.map(h => h[1]);

/** The tab's new rows (_csNewTask, _csNewMilestone, _csNewDivider), with an id as _csUid makes one. */
function newRow(kind) {
  const id = 'r' + Math.random().toString(36).slice(2, 10).padEnd(8, '0');
  if (kind === 'divider') return { id, kind: 'divider', description: '' };
  if (kind === 'milestone') {
    return { id, kind: 'milestone', status: 'Not Yet Started', start: '', offField: false, code: '', subcode: '', description: '', deliverable: '', deps: [] };
  }
  return { id, kind: 'task', status: 'Not Yet Started', priority: 'High', start: '', end: '', duration: '', sched: 'seq', offField: false,
    code: '', subcode: '', description: '', deliverable: '', pct: 0, deps: [] };
}

/** A date as the tab reads one (_csParseDate): YYYY-MM-DD or M/D/YY, as a UTC day; else null. */
function parseDate(s) {
  if (!s) return null;
  const v = String(s);
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const t = Date.UTC(+v.slice(0, 4), +v.slice(5, 7) - 1, +v.slice(8, 10));
    return Number.isNaN(t) ? null : t;
  }
  const m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (!m) return null;
  let y = +m[3]; if (y < 100) y += 2000;
  const t = Date.UTC(y, +m[1] - 1, +m[2]);
  return Number.isNaN(t) ? null : t;
}
/** _csHasBothDates. */
const hasBothDates = row => Boolean(parseDate(row && row.start) !== null && parseDate(row && row.end) !== null);
/** _csCalcDuration: the days from start to end, or null. */
function calcDuration(start, end) {
  const a = parseDate(start), b = parseDate(end);
  if (a === null || b === null) return null;
  const days = Math.round((b - a) / 86400000);
  return days >= 0 ? days : null;
}

/** _csRowDuration: from the dates when both are set (blank when reversed), else the estimate. */
function rowDuration(row) {
  const d = calcDuration(row.start, row.end);
  if (d !== null) return String(d);
  if (hasBothDates(row)) return '';
  const est = parseFloat(row.duration);
  return Number.isFinite(est) && est >= 0 ? String(est) : '';
}

/**
 * One field set on a row as the tab's _csEdit sets it: the value, then a
 * date that leaves both dates clears the Duration (the dates give it), and
 * Complete on a row at 0% or blank sets % Done to 100 (a number, as there).
 */
function editRow(row, field, value) {
  row[field] = value;
  if ((field === 'start' || field === 'end') && hasBothDates(row)) row.duration = '';
  if (field === 'status' && value === 'Complete' && (!row.pct || +row.pct === 0)) row.pct = 100;
  return row;
}

/** _bidCsKey. */
const bidCsKey = (cc, sc) => `${txt(cc).trim().toLowerCase()}||${txt(sc).trim().toLowerCase()}`;
/**
 * _csCompletionSet: the bid lines (_bidCsKey) whose tasks are all Complete
 * or 100%. `names` (optional, a Map) is given each key's words for a card.
 */
function completionSet(rows, names) {
  const seen = new Map();
  for (const r of rows || []) {
    if (!r || r.kind !== 'task') continue;
    const sc = txt(r.subcode).trim();
    if (!sc) continue;
    const line = bidCsKey(r.code, sc);
    const done = r.status === 'Complete' || (parseFloat(r.pct) || 0) >= 100;
    seen.set(line, seen.has(line) ? (seen.get(line) && done) : done);
    if (names && !names.has(line)) names.set(line, [txt(r.code).trim(), sc].filter(Boolean).join(' / '));
  }
  return new Set([...seen].filter(([, v]) => v).map(([k]) => k));
}

const rowsOf = v => (isObj(v) && Array.isArray(v.rows) ? v.rows : null);
const codesOf = r => [txt(r && r.code).trim(), txt(r && r.subcode).trim()].filter(Boolean).join(' / ');
const descOf = r => txt(r && r.description).replace(/\s+/g, ' ').trim();
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);
/** What the row is called on a card: its description, else its codes, else its place. */
const rowName = (r, pos) => cut(descOf(r), 80) || codesOf(r) || `${KIND_WORD[r && r.kind] || 'Row'} ${pos ? `(row ${pos})` : ''}`.trim();
/** The Row line: its kind and place, codes and description. */
const rowShown = (r, pos) => [`${KIND_WORD[r && r.kind] || 'Task'}, row ${pos}`, codesOf(r), cut(descOf(r), 120)].filter(Boolean).join(' \u00b7 ');

/** _csSchedLabel. */
function timingShown(row, rows) {
  const v = row && row.sched;
  if (v === 'ongoing') return 'Ongoing';
  if (v !== 'par') return 'In sequence';
  const ref = row.schedRef ? (rows || []).find(r => r && r.kind === 'task' && r.id === row.schedRef && r.id !== row.id) : null;
  if (!ref) return 'Same time as the task above';
  const name = txt(ref.subcode).trim() || txt(ref.code).trim() || descOf(ref) || 'Untitled task';
  return `Same time as ${name}`;
}
/** _csRowDuration, as words. */
function durationShown(row) {
  const v = rowDuration(row);
  if (hasBothDates(row)) return v === '' ? 'None (the End Date is before the Start Date)' : `${v} day${v === '1' ? '' : 's'} (from the dates)`;
  return v === '' ? 'Blank' : `${v} day${v === '1' ? '' : 's'} (estimate)`;
}
const dateShown = v => {
  const s = txt(v).trim();
  if (!s) return 'Blank';
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s.slice(5, 7)}/${s.slice(8, 10)}/${s.slice(0, 4)}` : s;
};
/** A field of a row as the card shows it. */
function fieldShown(key, row, rows) {
  const v = row ? row[key] : undefined;
  const f = FIELDS[key];
  if (key === 'sched') return timingShown(row, rows);
  if (key === 'duration') return durationShown(row);
  if (f.type === 'date') return dateShown(v);
  if (f.type === 'bool') return v === true ? 'Yes (off-field work)' : 'No';
  if (f.type === 'pct') { const n = parseFloat(v); return Number.isFinite(n) ? `${n}%` : '0%'; }
  const s = txt(v).replace(/\s+/g, ' ').trim();
  return s ? cut(s, 300) : 'Blank';
}

// ── Tools ───────────────────────────────────────────────────────────────────

const DIVISION_ARG = S(40, 'Only when the user named a division: Turf Management, Kiewit Pinetree or Kiewit Mansio.');
const JOB_ARG = S(160, 'The job, as the user named it (its name or job number), or a choice\'s text from an earlier question.');
const ROW_ARG = S(160, 'The row, as the user named it: its description, its code (2100, or 2100 / 05), or "row 4" (its place from the top), or a choice\'s text from an earlier question.');

function fieldsSchema(what) {
  return { type: 'object', additionalProperties: false, description: what, properties: {
    description: S(300, 'The description, exactly as the user typed it; "" clears it.'),
    code: S(60, 'The Code: a cost code on the job\'s bid lines, as the user gave it; "" clears it.'),
    subcode: S(60, 'The Subcode: a sub code of that cost code on the job\'s bid lines or its daily rows, as the user gave it; "" clears it.'),
    status: { type: 'string', enum: STATUSES, description: 'The status (tasks and milestones).' },
    priority: { type: 'string', enum: PRIORITIES, description: 'The priority (tasks).' },
    start: S(10, 'The Start Date, YYYY-MM-DD; "" clears it.'),
    end: S(10, 'The End Date, YYYY-MM-DD (tasks); "" clears it.'),
    duration: { type: ['string', 'number'], description: 'The Duration in days, as the user gave it (tasks without both dates: with both, the dates give it); "" clears it.' },
    timing: { type: 'string', enum: TIMINGS, description: 'The Timing (tasks): in sequence, at the same time as the task above, or ongoing.' },
    deliverable: S(300, 'The deliverable, exactly as the user typed it; "" clears it.'),
    pct: { type: ['string', 'number'], description: 'The % Done (tasks), 0 to 100, as the user gave it.' },
    off_field: { type: 'boolean', description: 'true: off-field work (tasks); false: on the field.' },
  } };
}
function headerSchema() {
  const props = {};
  for (const [, arg, lbl] of HEADER_LIST) props[arg] = S(200, `The header's ${lbl}, exactly as the user typed it; "" clears it.`);
  return { type: 'object', additionalProperties: false, properties: props, description: 'Only the header boxes the user asked to change, each with its new text.' };
}

const WHO = 'Turf: level 3 and admin; Kiewit Pinetree and Kiewit Mansio: level 2 and up. Paving has no Construction Schedule.';
const NOT_HERE = 'Not moving a row, what a row depends on, or a row timed with one particular task, and not applying a template: those are done on the Construction Schedule tab.';

const TOOLS = [
  {
    name: 'propose_conschedule_row', kind: 'conschedule.row', family: 'conschedule', verb: 'edit', danger: false, ledger: 'only:owner', homes: HOMES.slice(),
    description: `Prepare a change to rows of a job's Construction Schedule: a row's status, priority, start and end dates, duration, timing (in sequence, at the same time as the task above, or ongoing), code and subcode (from the job's bid lines), description, deliverable, % done, or whether it is off-field work. For the user to confirm. Several rows given the same change are one card: name them in rows (up to 25). ${WHO} ${NOT_HERE}`,
    oneDescription: `Prepare a change to one row of a job's Construction Schedule: its status, priority, start and end dates, duration, timing (in sequence, at the same time as the task above, or ongoing), code and subcode (from the job's bid lines), description, deliverable, % done, or whether it is off-field work. For the user to confirm. One row per card. ${WHO} ${NOT_HERE}`,
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: DIVISION_ARG, job: JOB_ARG, row: ROW_ARG,
      rows: { type: 'array', maxItems: MAX_ROWS, items: ROW_ARG, description: 'Several rows of the same schedule given the same change, each as the user named it. Instead of row.' },
      fields: fieldsSchema('Only the fields the user asked to change, each with its new value.'),
    }, required: ['job', 'fields'] }),
  },
  {
    name: 'propose_conschedule_row_add', kind: 'conschedule.row.add', family: 'conschedule', verb: 'create', danger: false, ledger: 'only:owner', homes: HOMES.slice(),
    description: `Prepare a new row at the end of a job's Construction Schedule (a task, a milestone or a divider, as the tab's + Task, + Milestone and + Divider add one), with the fields the user gave, for the user to confirm. One row per card. ${WHO} ${NOT_HERE}`,
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: DIVISION_ARG, job: JOB_ARG,
      kind: { type: 'string', enum: KINDS_OF_ROW, description: 'task (the default), milestone or divider.' },
      fields: fieldsSchema('The new row\'s fields the user gave.'),
    }, required: ['job'] }),
  },
  {
    name: 'propose_conschedule_row_delete', kind: 'conschedule.row.delete', family: 'conschedule', verb: 'delete', danger: true, ledger: 'only:owner', homes: HOMES.slice(),
    description: `Prepare deleting one row of a job's Construction Schedule, for the user to confirm by typing its description (else its code, else ROW and its place). One row per card. ${WHO} Never the whole schedule.`,
    schema: () => ({ type: 'object', additionalProperties: false, properties: { division: DIVISION_ARG, job: JOB_ARG, row: ROW_ARG }, required: ['job', 'row'] }),
  },
  {
    name: 'propose_conschedule_header', kind: 'conschedule.header', family: 'conschedule', verb: 'edit', danger: false, ledger: 'only:owner', homes: HOMES.slice(),
    description: `Prepare a change to the header of a job's Construction Schedule (its heading, project title, project manager, company name or date), for the user to confirm. ${WHO}`,
    schema: () => ({ type: 'object', additionalProperties: false, properties: { division: DIVISION_ARG, job: JOB_ARG, fields: headerSchema() }, required: ['job', 'fields'] }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

/** The reader's level that counts here (tiers.levelOf), with a sales setting outside Turf and Paving as none. */
function levelHere(authz, d) {
  const l = tiers.levelOf(authz, d);
  if (l === 'sales' && !['turf', 'paving'].includes(d)) return null;
  return l;
}

/** D2: Turf level 3, admin and platform; Kiewit and Mansio level 2 and up; Paving none. */
function conschedulePolicy(authz, d) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (d === 'paving') return { ok: false, tier: 'none', reason: PAVING_NONE };
  if (!HOMES.includes(d)) return { ok: false, tier: 'none', reason: ELSEWHERE };
  const l = levelHere(authz, d);
  if (!l) return { ok: false, tier: 'none', reason: `You do not have access to ${label(d)}.` };
  if (tiers.conscheduleAllowed(authz, d)) return { ok: true, tier: l };
  const who = d === 'turf' ? 'level 3 and admin' : 'level 2, level 3 and admin';
  if (l === 'sales') return { ok: false, tier: 'sales', reason: `In ${label(d)} a job's Construction Schedule is changed from chat by ${who} only, so a sales login cannot change one.` };
  return { ok: false, tier: l, reason: `In ${label(d)} a job's Construction Schedule is changed from chat by ${who} only, so Mathis cannot change one at your level.` };
}

/**
 * The card's reader tier: their level where the Construction tab is open to
 * them, else none (the hidden card). The division question (a card with no
 * division yet, for a login that may change a schedule in more than one)
 * reads at their tier in the first division where they may: it names the
 * divisions to pick from and nothing of a schedule.
 */
function csTier(authz, d) {
  if (authz && !d) {
    const may = HOMES.find(x => conschedulePolicy(authz, x).ok);
    return may ? csTier(authz, may) : 'none';
  }
  if (!authz || !HOMES.includes(d)) return 'none';
  const l = levelHere(authz, d);
  if (!l) return 'none';
  if (l === 'platform') return 'platform';
  return mctx.tabVisible(authz, d, 'construction') ? l : 'none';
}

// ── Reading: the division, the job, the schedule, the row ──────────────────

function divisionNamed(text) {
  const n = R.norm(text);
  if (!n) return null;
  for (const d of JOB_DIVS) if (n === d || n === R.norm(label(d))) return d;
  if (/\bturf\b/.test(n)) return 'turf';
  if (/\bpaving\b/.test(n)) return 'paving';
  if (/\bmansio\b/.test(n)) return 'mansio';
  if (/\bpinetree\b|\bkiewit\b/.test(n)) return 'kiewit';
  return null;
}

/** The divisions the user's own words name, the words naming the job and the row aside. */
function divisionsTyped(b, refs) {
  const P = C.preview();
  const drop = [].concat(...refs.map(r => R.tokens(r)));
  const typed = b.typed.map(t => {
    const toks = R.tokens(t);
    for (const w of drop) { const i = toks.indexOf(w); if (i >= 0) toks.splice(i, 1); }
    return toks.join(' ');
  });
  return JOB_DIVS.filter(d => P.divisionTyped({ typed }, d) || b.typed.some(t => R.norm(t) === R.norm(label(d))));
}

const withKind = (out, kind, d) => Object.assign(out || {}, { kind, division: d === undefined ? null : d });

/**
 * The division: one the user named (Paving refused in words), else the only
 * one this login may change a schedule in, else the only one holding the job
 * named, else asked.
 */
async function pickDivision(b, input, kind, refs) {
  const P = C.preview();
  const pol = conschedulePolicy;
  const said = txt(input.division).trim();
  const typedDivs = divisionsTyped(b, refs);
  if (said) {
    const d = divisionNamed(said);
    if (!d) return { out: { refused: ELSEWHERE, kind, division: null } };
    if (typedDivs.includes(d)) {
      const p = pol(b.authz, d);
      return p.ok ? { division: d } : { out: { refused: p.reason, kind, division: d } };
    }
  }
  const allowed = (typedDivs.length ? typedDivs : HOMES).filter(d => HOMES.includes(d) && pol(b.authz, d).ok);
  if (typedDivs.length && !allowed.length) return { out: { refused: pol(b.authz, typedDivs[0]).reason, kind, division: typedDivs[0] } };
  if (!allowed.length) {
    const held = HOMES.find(d => levelHere(b.authz, d)) || JOB_DIVS.find(d => levelHere(b.authz, d));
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

const noSchedule = jobLabel => `${jobLabel} has no saved Construction Schedule yet. Open the job's Construction Schedule once and make a change there to start it.`;

/**
 * The job the user named and its schedule, read now:
 * { d, job: { id, label }, record, sched: { value, version }, rows } | { out }.
 */
async function openSchedule(b, input, kind, refs) {
  const P = C.preview();
  const jobText = txt(input.job).replace(/\s+/g, ' ').trim();
  const pick = await pickDivision(b, input, kind, [jobText].concat(refs || []));
  if (!pick.division) return { out: pick.out };
  const d = pick.division;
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
  const sched = await W.readKey(b.sql, b.co, W.scheduleKeyOf(d, job.id));
  if (!rowsOf(sched.value)) return { out: { refused: noSchedule(job.label), kind, division: d } };
  return { d, job, record: read.job, jobRead: read, sched: { value: sched.value, version: sched.version }, rows: rowsOf(sched.value) };
}

/** The same, for an Undo or a card made again: the job and division it named, read now. */
async function presetSchedule(b, kind, preset) {
  const d = preset.division;
  const pol = conschedulePolicy(b.authz, d);
  if (!pol.ok) return { out: { refused: pol.reason, kind, division: d } };
  const read = await W.readJob(b.sql, b.co, d, preset.jobId);
  if (!read.job) return { out: { error: 'That job is no longer on the job list.' } };
  const job = { id: String(preset.jobId), label: R.jobLabel({ name: txt(read.job['project-name']) || preset.label || 'Untitled', jobNumber: txt(read.job['job-number']) }) };
  if (read.job.archived === true) return { out: { refused: `${job.label} is archived. Restore it first.`, kind, division: d } };
  const sched = await W.readKey(b.sql, b.co, W.scheduleKeyOf(d, job.id));
  if (!rowsOf(sched.value)) return { out: { error: `The Construction Schedule of ${job.label} is no longer saved.` } };
  return { d, job, record: read.job, jobRead: read, sched: { value: sched.value, version: sched.version }, rows: rowsOf(sched.value) };
}

/** Each row's choice text: its name, and its place where two read alike. */
function rowLabels(rows) {
  const base = rows.map((r, i) => rowName(r, i + 1));
  const n = new Map();
  for (const x of base) n.set(R.norm(x), (n.get(R.norm(x)) || 0) + 1);
  return base.map((x, i) => (n.get(R.norm(x)) === 1 ? x : `${x} (row ${i + 1})`));
}

/** The row the user named: { row, pos } | { out }. */
function findRow(b, s, ref, kind) {
  const P = C.preview();
  const text = txt(ref).replace(/\s+/g, ' ').trim();
  const labels = rowLabels(s.rows);
  const list = s.rows.map((r, i) => ({ r, pos: i + 1, label: labels[i] }));
  const ask = (q, choices) => ({ out: withKind(P.needs('row', q, choices.map(x => ({ label: x.label, value: x.label }))), kind, s.d) });
  if (!list.length) return { out: { refused: `The Construction Schedule of ${s.job.label} has no rows.`, kind, division: s.d } };
  const m = /^(?:row|line|#)\s*#?\s*(\d{1,4})$/i.exec(text);
  if (m) {
    const n = Number(m[1]);
    if (!R.anchoredNumber(n, b.typed)) return { out: { error: `The row must be the one the user named: row ${n} is not in what they typed.` } };
    if (n < 1 || n > list.length) return { out: { error: `The Construction Schedule of ${s.job.label} has ${C.plural(list.length, 'row', 'rows')}: there is no row ${n}.` } };
    return { row: list[n - 1].r, pos: n };
  }
  const kindWord = x => (KIND_WORD[x.r && x.r.kind] || 'Task').toLowerCase();
  const names = x => [descOf(x.r), codesOf(x.r), txt(x.r.code).trim() && descOf(x.r) ? `${txt(x.r.code).trim()} ${descOf(x.r)}` : '',
    descOf(x.r) ? `${descOf(x.r)} ${kindWord(x)}` : '', descOf(x.r) ? `${kindWord(x)} ${descOf(x.r)}` : '', `row ${x.pos}`].filter(Boolean);
  const pick = C.pickNamed(b, list, text, { names, label: x => x.label, what: 'row', where: `on the Construction Schedule of ${s.job.label}` });
  if (pick.hit) return { row: pick.hit.r, pos: pick.hit.pos };
  return ask(pick.question, pick.choices);
}

// ── What the user asked, as stored values ───────────────────────────────────

const SAID = {
  status: { 'Not Yet Started': /\bnot\s+(?:yet\s+)?started\b|\bnot\s+begun\b/i, 'In Progress': /\bin[\s-]+progress\b|\bstarted\b|\bunder\s*way\b/i,
    Complete: /\bcomplet(?:e|ed|ion)\b|\bdone\b|\bfinish(?:ed)?\b/i, 'On Hold': /\b(?:on|off)\s+hold\b|\bpaused?\b/i },
  timing: { 'In sequence': /\bin\s+sequence\b|\bsequen(?:ce|tial)\b|\bin\s+order\b|\bafter\s+the\s+(?:task|row|one)\s+above\b/i,
    'Same time as the task above': /\bsame\s+time\b|\bconcurren(?:t|tly)\b|\balongside\b|\bin\s+parallel\b|\bparallel\b/i,
    Ongoing: /\bongoing\b|\bwhole\s+job\b|\bthe\s+whole\s+time\b/i },
  offField: /\boff[\s-]*field\b|\bon[\s-]*(?:the\s+)?field\b|\bon[\s-]*field\b/i,
};
const said = (b, re) => (b.typed || []).some(t => re.test(txt(t)));
const numText = v => txt(v).replace(/[,\s]/g, '').replace(/%$/, '').replace(/\s*days?$/i, '');

// The words a card is never made for: a template applied (G8's tab work), a
// row moved, what a row depends on, a row timed with one particular task.
const TEMPLATE_SAID = /\btemplates?\b/i;
const MOVE_SAID = /\b(?:mov(?:e|es|ed|ing)|drag(?:s|ged|ging)?|re-?order(?:s|ed|ing)?|swap(?:s|ped|ping)?|shift(?:s|ed|ing)?)\b(?:[^.?!]){0,80}?\b(?:up|down|above|below|top|bottom|first|last|before|after|position|place)\b/i;
const DEP_SAID = /\bdepend(?:s|ing|ent|ency|encies)?\b|\bpredecessors?\b|\bsuccessors?\b|\bdeps\b|\blink(?:s|ed)?\s+(?:it\s+|this\s+|the\s+\w+\s+)?to\s+(?:the\s+)?(?:task|row)\b/i;
const PIN_SAID = /\bsame\s+time\s+as\s+(?!(?:the\s+)?(?:task|row|one|line)\s+(?:above|before)\b|(?:the\s+)?(?:above|previous)\b)\S/i;
const DATE_ARGS = ['start', 'end', 'duration'];

/**
 * A card made from words it is never made for: refused in words, else null.
 * The text the card would write (a description, a deliverable, a header
 * box) is taken out of what was typed first: "Template drawings" as a
 * deliverable names no template applied.
 */
function guardWords(b, kind, d, input) {
  const fields = isObj(input && input.fields) ? input.fields : {};
  const written = Object.values(fields).filter(v => typeof v === 'string' && v.trim().length > 2).map(v => v.replace(/\s+/g, ' ').trim().toLowerCase());
  const rest = (b.typed || []).map(t => {
    let x = txt(t).replace(/\s+/g, ' ');
    for (const v of written) x = x.split(new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig')).join(' ');
    return x;
  });
  const says = re => rest.some(t => re.test(t));
  if (says(TEMPLATE_SAID)) return { refused: TEMPLATE_WORDS, kind, division: d || null };
  if (says(DEP_SAID) || says(PIN_SAID)) return { refused: D14_WORDS, kind, division: d || null };
  if (says(MOVE_SAID) && !DATE_ARGS.some(a => fields[a] !== undefined && fields[a] !== null)) return { refused: D14_WORDS, kind, division: d || null };
  return null;
}

/** The sub codes the tab offers for a Code (getSubCodes): the bid lines' of that code, and its daily rows'. */
async function subCodesFor(b, d, record, code) {
  const bids = (Array.isArray(record.bidItems) ? record.bidItems : []).filter(isObj);
  const of = code ? bids.filter(l => txt(l.cost_code) === code) : bids;
  const out = of.map(l => txt(l.sub_code)).filter(Boolean);
  try {
    const r = code
      ? await b.sql`SELECT DISTINCT sub_code FROM daily_tracking WHERE company_code = ${b.co} AND division = ${d} AND project_id = ${String(record.id || '')}
                      AND cost_code = ${code} AND sub_code IS NOT NULL AND sub_code <> ''`
      : await b.sql`SELECT DISTINCT sub_code FROM daily_tracking WHERE company_code = ${b.co} AND division = ${d} AND project_id = ${String(record.id || '')}
                      AND sub_code IS NOT NULL AND sub_code <> ''`;
    for (const x of (Array.isArray(r) ? r : (r && r.rows) || [])) out.push(txt(x.sub_code));
  } catch (err) { /* the bid lines' alone */ }
  return [...new Set(out.filter(Boolean))];
}
const costCodesOf = record => [...new Set((Array.isArray(record.bidItems) ? record.bidItems : []).filter(isObj).map(l => txt(l.cost_code)).filter(Boolean))];

/** One typed field's new value: { value } (stored form) | { error }. */
async function valueFor(b, s, f, raw, rowNow) {
  if (f.type === 'bool') {
    if (typeof raw !== 'boolean') return { error: `${f.label} takes true or false.` };
    if (raw !== (rowNow.offField === true) && !said(b, SAID.offField)) return { error: 'The user did not say whether it is off-field work. Leave off_field out unless they did.' };
    return { value: raw };
  }
  const str = typeof raw === 'number' ? String(raw) : txt(raw).replace(/\s+/g, ' ').trim();
  if (f.type === 'status' || f.type === 'priority' || f.type === 'timing') {
    const list = f.type === 'status' ? STATUSES : f.type === 'priority' ? PRIORITIES : TIMINGS;
    const hit = list.find(c => fold(c) === fold(str));
    if (!hit) return { error: `${f.label} is one of ${list.join(', ')}.` };
    const re = f.type === 'status' ? SAID.status[hit] : f.type === 'timing' ? SAID.timing[hit] : null;
    if (!b.inTyped(hit) && !(re && said(b, re))) return { error: `The user did not say "${hit}". Use the user's own words for the ${f.label}.` };
    if (f.type === 'timing') return { value: hit === 'Ongoing' ? 'ongoing' : hit === 'In sequence' ? 'seq' : 'par' };
    return { value: hit };
  }
  if (!str) return { value: f.type === 'pct' ? '0' : '' };
  if (f.type === 'date') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(str) || parseDate(str) === null || Number.isNaN(Date.parse(`${str}T00:00:00Z`))) return { error: `The ${f.label} is a date, YYYY-MM-DD.` };
    if (!R.anchoredDate(str, b.typed, b.today)) return { error: `The ${f.label} must be the date the user gave: ${str} is not in what they typed.` };
    return { value: str };
  }
  if (f.type === 'duration' || f.type === 'pct') {
    const n = Number(numText(str));
    if (!Number.isFinite(n) || n < 0) return { error: `The ${f.label} is a number, 0 or more.` };
    if (f.type === 'pct' && n > 100) return { error: 'The % Done is 0 to 100.' };
    if (!R.anchoredNumber(n, b.typed)) return { error: `The ${f.label} must be the user's own figure: ${numText(str)} is not in what they typed.` };
    return { value: String(n) };
  }
  if (f.type === 'code') {
    const codes = costCodesOf(s.record);
    const hit = codes.find(c => fold(c) === fold(str));
    if (!hit) {
      return { error: codes.length ? `"${cut(str, 40)}" is not a cost code on ${s.job.label}'s bid lines (${codes.slice(0, 12).join(', ')}). A row's Code is one of those.`
        : `${s.job.label} has no bid lines, so there is no cost code to set: type the Code on the Construction Schedule tab.` };
    }
    if (!b.codeInTyped(str) && !b.inTyped(str)) return { error: `Use the user's own words for the Code: "${cut(str, 40)}" is not in what they typed.` };
    return { value: hit };
  }
  if (f.type === 'subcode') return { value: str, pending: true };
  if (str.length > 300) return { error: `The ${f.label} is at most 300 characters.` };
  if (!b.inTyped(str)) return { error: `Use the user's own words for the ${f.label}: "${cut(str, 60)}" is not in what they typed.` };
  return { value: str };
}

/**
 * The row after what the user asked, as the tab would leave it:
 * { after } | { error } | { refused }. `rowNow` is the stored row (a new
 * row's blank for an add).
 */
async function rowAfterInput(b, s, rowNow, given) {
  const after = clone(rowNow);
  const kindOf = after.kind === 'milestone' || after.kind === 'divider' ? after.kind : 'task';
  const vals = {};
  for (const [arg, raw] of Object.entries(given || {})) {
    const f = BY_ARG[arg];
    if (!f) return { error: `There is no schedule field "${arg}".` };
    if (raw === undefined || raw === null) continue;
    if (!f.kinds.includes(kindOf)) return { error: `A ${kindOf} has no ${f.label}${kindOf === 'divider' ? ': a divider has its description only' : ''}.` };
    const r = await valueFor(b, s, f, raw, rowNow);
    if (r.error) return r;
    vals[f.key] = r;
  }
  // In the order the tab's rules need: the Code before its Subcode, the
  // dates before the Duration they give, the status before an explicit % Done.
  for (const k of ['description', 'deliverable', 'priority', 'offField']) if (vals[k]) editRow(after, k, vals[k].value);
  if (vals.code) {
    editRow(after, 'code', vals.code.value);
    // The tab's listener: a Subcode the new Code does not offer is dropped.
    if (!vals.subcode && after.subcode && !(await subCodesFor(b, s.d, s.record, after.code)).includes(after.subcode)) after.subcode = '';
  }
  if (vals.subcode) {
    const want = vals.subcode.value;
    if (want) {
      const subs = await subCodesFor(b, s.d, s.record, txt(after.code));
      const hit = subs.find(x => fold(x) === fold(want));
      if (!hit) {
        return { error: `"${cut(want, 40)}" is not a sub code ${txt(after.code) ? `of ${txt(after.code)} ` : ''}on ${s.job.label}'s bid lines or daily rows${subs.length ? ` (${subs.slice(0, 12).join(', ')})` : ''}.` };
      }
      if (!b.codeInTyped(want, [txt(after.code)]) && !b.inTyped(want)) return { error: `Use the user's own words for the Subcode: "${cut(want, 40)}" is not in what they typed.` };
      editRow(after, 'subcode', hit);
    } else editRow(after, 'subcode', '');
  }
  if (vals.sched) {
    after.sched = vals.sched.value;
    after.schedRef = '';
  }
  for (const k of ['start', 'end']) if (vals[k]) editRow(after, k, vals[k].value);
  if (vals.duration) {
    if (vals.duration.value && hasBothDates(after)) {
      return { error: 'A row with both a Start Date and an End Date takes its Duration from them: change a date instead, or clear one.' };
    }
    editRow(after, 'duration', vals.duration.value);
  }
  if (vals.status) editRow(after, 'status', vals.status.value);
  if (vals.pct) editRow(after, 'pct', vals.pct.value);
  return { after };
}

/** The stored fields a change sets (in the tab's column order), and those it takes out. */
function diffRow(before, after) {
  const keys = [...new Set(Object.keys(before || {}).concat(Object.keys(after || {})))].filter(k => k !== 'id');
  const set = {};
  const unset = [];
  for (const k of keys) {
    if (same(has(before, k) ? before[k] : undefined, has(after, k) ? after[k] : undefined)) continue;
    if (has(after, k)) set[k] = clone(after[k]);
    else unset.push(k);
  }
  return { set, unset };
}
function applyDiff(row, ch) {
  for (const k of (ch && ch.unset) || []) delete row[k];
  Object.assign(row, clone((ch && ch.set) || {}));
  return row;
}

// ── Card pieces ─────────────────────────────────────────────────────────────

const ROW_AFTER = 'The job\'s Construction Schedule shows it the next time it is read; one open in this browser reads it at once, once no box there is being typed in.';
const BID_LINE = 'Bid lines whose tasks are all Complete read as complete on the bid';

/**
 * The rows that change on a row's card, before to after, in the tab's column
 * order. A new row (no before) shows what differs from the tab's blank row.
 */
function changeRows(P, before, after, rows, rowsAfter) {
  const out = [];
  const kindOfRow = after.kind === 'milestone' || after.kind === 'divider' ? after.kind : 'task';
  const blank = before ? null : Object.assign(newRow(kindOfRow), { id: after.id });
  for (const [key, arg, lbl] of FIELD_LIST) {
    if (!FIELDS[key].kinds.includes(kindOfRow)) continue;
    const a = fieldShown(key, after, rowsAfter);
    const bf = fieldShown(key, before || blank, before ? rows : rowsAfter);
    if (a === bf) continue;
    out.push(before ? P.row(arg, lbl, a, { before: bf }) : P.row(arg, lbl, a));
  }
  return out;
}

/** What a change does to the bid's completion: said to level 3 and up (the readers who see bid lines). */
function bidLines(before, after, rowsBefore, rowsAfter) {
  const isTask = r => r && r.kind === 'task';
  if (!isTask(before) && !isTask(after)) return [];
  const out = [];
  const names = new Map();
  const was = completionSet(rowsBefore, names);
  const now = completionSet(rowsAfter, names);
  const gained = [...now].filter(k => !was.has(k)).map(k => names.get(k));
  const lost = [...was].filter(k => !now.has(k)).map(k => names.get(k));
  const subB = before ? txt(before.subcode).trim() : '';
  const subA = after ? txt(after.subcode).trim() : '';
  if (before && after && isTask(after) && subA !== subB) {
    if (subA) out.push({ text: `This task now counts toward ${subA}'s completion on the bid${subB ? ` (and no longer toward ${subB}'s)` : ''}`, need: 'level3' });
    else out.push({ text: `This task no longer counts toward ${subB}'s completion on the bid`, need: 'level3' });
  }
  if (gained.length || lost.length) {
    out.push({ text: BID_LINE, need: 'level3' });
    if (gained.length) out.push({ text: `On the bid, ${gained.join(', ')} now ${gained.length === 1 ? 'reads' : 'read'} as complete`, need: 'level3' });
    if (lost.length) out.push({ text: `On the bid, ${lost.join(', ')} no longer ${lost.length === 1 ? 'reads' : 'read'} as complete`, need: 'level3' });
  }
  return out;
}

const keyFor = s => W.scheduleKeyOf(s.d, s.job.id);
const jobStateOf = read => { const st = W.stateOf(read); return { deleted: st.deleted, archived: st.archived }; };
const findById = (rows, id) => (rows || []).find(r => r && String(r.id) === String(id)) || null;
/** A row's fingerprint: the job's state and the row as stored (null: none with that id). */
const rowPrint = (key, jobRead, rows, rowId) => C.printOf({ key, job: jobStateOf(jobRead), row: findById(rows, rowId) });
/** The header's: the job's state and the header fields on the card, as stored. */
function headerPrint(key, jobRead, value, keys) {
  const h = isObj(value) && isObj(value.header) ? value.header : {};
  const fields = {};
  for (const k of keys) fields[k] = has(h, k) ? h[k] : null;
  return C.printOf({ key, job: jobStateOf(jobRead), header: fields });
}
// The call a card records (the change log's): the save, and what it changes.
const callOf = (key, what) => ({ handler: 'data/[key]', method: 'PUT', query: { key, versions: '1' }, body: { change: what } });
const baseRequest = s => ({ key: keyFor(s), jobKey: W.jobKeyOf(s.d, s.job.id), jobId: s.job.id });
const baseCard = (P, b, s, kind, title, record) => P.baseCard(b, { kind, division: s.d, title: `${title} \u00b7 ${s.job.label}`, record,
  summary: `${s.job.label} \u00b7 ${label(s.d)}` });
const idRows = (P, s) => [P.row('job', 'Job', s.job.label), P.row('division', 'Division', label(s.d))];

// ── conschedule.row ─────────────────────────────────────────────────────────

/**
 * One row's card. `preset` (an Undo, put back): { division, jobId, label,
 * rowId, change: { set, unset } } set as given, the tab's rules aside.
 */
async function buildRowOne(b, input, preset) {
  const kind = 'conschedule.row';
  const P = C.preview();
  let s, row, pos, after;
  if (preset) {
    s = await presetSchedule(b, kind, preset);
    if (s.out) return s.out;
    row = findById(s.rows, preset.rowId);
    if (!row) return { error: 'That row is no longer on the Construction Schedule.' };
    pos = s.rows.indexOf(row) + 1;
    after = applyDiff(clone(row), preset.change);
  } else {
    const g = guardWords(b, kind, null, input);
    if (g) return g;
    s = await openSchedule(b, input, kind, [txt(input.row)]);
    if (s.out) return s.out;
    const found = findRow(b, s, input.row, kind);
    if (found.out) return found.out;
    ({ row, pos } = found);
    const given = isObj(input.fields) ? input.fields : {};
    if (!Object.keys(given).some(k => given[k] !== undefined && given[k] !== null)) return { error: 'Name the fields to change, with their new values.' };
    const r = await rowAfterInput(b, s, row, given);
    if (r.error) return { error: r.error };
    if (r.refused) return { refused: r.refused, kind, division: s.d };
    after = r.after;
  }
  const change = diffRow(row, after);
  if (!Object.keys(change.set).length && !change.unset.length) return { error: `${rowName(row, pos)} on ${s.job.label} already reads so. Nothing was prepared.` };
  const rowsAfter = s.rows.map(r => (r === row ? after : r));
  const name = rowName(row, pos);
  const card = baseCard(P, b, s, kind, 'Change a schedule row', name);
  const changed = changeRows(P, row, after, s.rows, rowsAfter);
  card.blocks.push({ heading: s.job.label, rows: idRows(P, s).concat([P.row('row', 'Row', rowShown(row, pos))], changed) });
  P.section(card, 'afterwards', 'Afterwards', [ROW_AFTER].concat(bidLines(row, after, s.rows, rowsAfter),
    ['Undo for 24 hours while no one changes this row.']));
  const key = keyFor(s);
  const beforeChange = diffRow(after, row);
  return {
    kind, verb: 'edit', division: s.d, record: name, card, jobLabel: s.job.label,
    items: [{ kind, division: s.d, recordId: `${key}#row:${row.id}`, basePrint: rowPrint(key, s.jobRead, s.rows, row.id),
      before: { jobId: s.job.id, name: s.job.label, rowId: row.id, rowName: name, pos, change: beforeChange },
      after: { change, row: clone(after) },
      request: Object.assign(baseRequest(s), { rowId: row.id, call: callOf(key, { row: row.id, set: change.set, unset: change.unset }) }) }],
  };
}

/** Several rows of one schedule given the same change: one card (./multi.js). */
async function buildRow(b, input) {
  const list = Array.isArray(input && input.rows) ? input.rows : null;
  if (!list || !list.length) {
    if (!txt(input && input.row).trim()) return { error: 'Name the row, or the rows.' };
    return buildRowOne(b, input);
  }
  if (txt(input.row).trim()) return { error: 'Name the rows in rows only, not row as well.' };
  return require('./multi').buildMany(b, list, ref => buildRowOne(b, Object.assign({}, input, { row: ref, rows: undefined })), {
    noun: 'rows', one: 'row', which: ref => txt(ref).slice(0, 80),
    title: (n, outs) => `Change ${n} schedule rows \u00b7 ${txt(outs && outs[0] && outs[0].jobLabel) || 'a job'}`,
  });
}

// ── conschedule.row.add ─────────────────────────────────────────────────────

const KIND_SAID = { milestone: /\bmilestones?\b/i, divider: /\bdividers?\b|\bsection\s+(?:break|header|heading)s?\b/i };

/**
 * A new row's card. `preset` (a delete's Undo): { division, jobId, label,
 * row (as it was, its id kept), prevId, index } put back where it was.
 */
async function buildAdd(b, input, preset) {
  const kind = 'conschedule.row.add';
  const P = C.preview();
  let s, row, place;
  if (preset) {
    s = await presetSchedule(b, kind, preset);
    if (s.out) return s.out;
    row = clone(preset.row);
    if (!isObj(row) || !row.id) return { error: 'The row could not be read back.' };
    if (findById(s.rows, row.id)) return { error: 'That row is on the Construction Schedule again already.' };
    place = { prevId: preset.prevId == null ? null : String(preset.prevId), index: Number(preset.index) || 0 };
  } else {
    const g = guardWords(b, kind, null, input);
    if (g) return g;
    s = await openSchedule(b, input, kind, []);
    if (s.out) return s.out;
    const k = KINDS_OF_ROW.includes(txt(input.kind)) ? txt(input.kind) : 'task';
    if (KIND_SAID[k] && !said(b, KIND_SAID[k])) return { error: `The user did not ask for a ${k}. Leave kind out for a task.` };
    const blank = newRow(k);
    while (findById(s.rows, blank.id)) blank.id = newRow(k).id;
    const r = await rowAfterInput(b, s, blank, isObj(input.fields) ? input.fields : {});
    if (r.error) return { error: r.error };
    if (r.refused) return { refused: r.refused, kind, division: s.d };
    row = r.after;
    place = { end: true };
  }
  const rowsAfter = insertRow(s.rows, row, place);
  const pos = rowsAfter.indexOf(row) + 1;
  const name = rowName(row, pos);
  const card = baseCard(P, b, s, kind, preset ? 'Put back a schedule row' : 'Add a schedule row', name);
  card.blocks.push({ heading: s.job.label, rows: idRows(P, s).concat([P.row('row', 'Row', preset ? rowShown(row, pos) : `New ${(KIND_WORD[row.kind] || 'Task').toLowerCase()}, row ${pos} (the end of the schedule)`)],
    changeRows(P, null, row, s.rows, rowsAfter)) });
  P.section(card, 'afterwards', 'Afterwards', [
    preset ? 'It is put back where it was.' : 'It is added at the end of the schedule; it can be moved on the Construction Schedule tab.',
    ROW_AFTER,
  ].concat(bidLines(null, row, s.rows, rowsAfter), ['Undo (deleting this row again) for 24 hours while no one changes it.']));
  const key = keyFor(s);
  return {
    kind, verb: 'create', division: s.d, record: name, card,
    items: [{ kind, division: s.d, recordId: `${key}#row:${row.id}`, basePrint: rowPrint(key, s.jobRead, s.rows, row.id),
      before: { jobId: s.job.id, name: s.job.label, rowId: row.id, rowName: name, pos },
      after: { row: clone(row), place },
      request: Object.assign(baseRequest(s), { rowId: row.id, call: callOf(key, { add: row.id }) }) }],
  };
}

/** The rows with `row` put in: at the end, after the row it followed, else at its old index. */
function insertRow(rows, row, place) {
  const out = (rows || []).slice();
  if (!place || place.end) { out.push(row); return out; }
  if (place.prevId) {
    const i = out.findIndex(r => r && String(r.id) === String(place.prevId));
    if (i >= 0) { out.splice(i + 1, 0, row); return out; }
  } else if (place.prevId === null && place.index === 0) { out.unshift(row); return out; }
  out.splice(Math.max(0, Math.min(out.length, Number(place.index) || 0)), 0, row);
  return out;
}

// ── conschedule.row.delete ──────────────────────────────────────────────────

/** A delete card's typed text: the row's description, else its code, else ROW and its place. */
function typedFor(row, pos) {
  const d = C.typeable(descOf(row)).slice(0, 60).trim();
  if (d) return d;
  const c = txt(row && row.code).trim();
  return c ? C.typeable(c) : `ROW ${pos}`;
}

/** One row's delete. `preset` (an add's Undo): { division, jobId, label, rowId }. */
async function buildDelete(b, input, preset) {
  const kind = 'conschedule.row.delete';
  const P = C.preview();
  let s, row, pos;
  if (preset) {
    s = await presetSchedule(b, kind, preset);
    if (s.out) return s.out;
    row = findById(s.rows, preset.rowId);
    if (!row) return { error: 'That row is no longer on the Construction Schedule.' };
    pos = s.rows.indexOf(row) + 1;
  } else {
    s = await openSchedule(b, input, kind, [txt(input.row)]);
    if (s.out) return s.out;
    const found = findRow(b, s, input.row, kind);
    if (found.out) return found.out;
    ({ row, pos } = found);
  }
  const rowsAfter = s.rows.filter(r => r !== row);
  const name = rowName(row, pos);
  const typed = typedFor(row, pos);
  const card = baseCard(P, b, s, kind, 'Delete a schedule row', name);
  const shown = [P.row('row', 'Row', rowShown(row, pos))];
  for (const k of ['status', 'start', 'end']) {
    if (!FIELDS[k].kinds.includes(row.kind === 'milestone' || row.kind === 'divider' ? row.kind : 'task')) continue;
    const v = fieldShown(k, row, s.rows);
    if (v !== 'Blank') shown.push(P.row(FIELDS[k].arg, FIELDS[k].label, v));
  }
  card.blocks.push({ heading: s.job.label, rows: idRows(P, s).concat(shown) });
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  P.section(card, 'afterwards', 'Afterwards', [
    'The row is taken off the schedule; the other rows stay as they are.',
    ROW_AFTER,
  ].concat(bidLines(row, null, s.rows, rowsAfter), ['Undo for 24 hours: the row is put back where it was, while no row with its place is changed.']));
  const key = keyFor(s);
  const i = s.rows.indexOf(row);
  const prev = i > 0 ? s.rows[i - 1] : null;
  return {
    kind, verb: 'delete', division: s.d, record: name, card,
    items: [{ kind, division: s.d, recordId: `${key}#row:${row.id}`, basePrint: rowPrint(key, s.jobRead, s.rows, row.id),
      before: { jobId: s.job.id, name: s.job.label, rowId: row.id, rowName: name, pos, row: clone(row), prevId: prev ? String(prev.id) : null, index: i },
      after: { gone: true },
      request: Object.assign(baseRequest(s), { rowId: row.id, confirmText: typed, call: callOf(key, { delete: row.id }) }) }],
  };
}

// ── conschedule.header ──────────────────────────────────────────────────────

/** The header's card. `preset` (an Undo): { division, jobId, label, set, unset }. */
async function buildHeader(b, input, preset) {
  const kind = 'conschedule.header';
  const P = C.preview();
  let s;
  const set = {};
  let unset = [];
  if (preset) {
    s = await presetSchedule(b, kind, preset);
    if (s.out) return s.out;
    Object.assign(set, clone(preset.set || {}));
    unset = (preset.unset || []).slice();
  } else {
    const g = guardWords(b, kind, null, input);
    if (g) return g;
    s = await openSchedule(b, input, kind, []);
    if (s.out) return s.out;
    const given = isObj(input.fields) ? input.fields : {};
    for (const [arg, raw] of Object.entries(given)) {
      const h = HEADER_BY_ARG[arg];
      if (!h) return { error: `There is no schedule header box "${arg}".` };
      if (raw === undefined || raw === null) continue;
      const v = txt(raw).replace(/\s+/g, ' ').trim();
      if (v.length > 200) return { error: `The ${h.label} is at most 200 characters.` };
      if (v && !b.inTyped(v)) return { error: `Use the user's own words for the ${h.label}: "${cut(v, 60)}" is not in what they typed.` };
      set[h.key] = v;
    }
  }
  const header = isObj(s.sched.value.header) ? s.sched.value.header : {};
  const keys = HEADER_LIST.map(h => h[0]).filter(k => (has(set, k) || unset.includes(k)) && !same(has(header, k) ? header[k] : undefined, has(set, k) ? set[k] : undefined));
  if (!keys.length) return { error: preset ? 'The header already reads so.' : (Object.keys(set).length ? `The header of ${s.job.label}'s Construction Schedule already reads so. Nothing was prepared.` : 'Name the header boxes to change, with their new text.') };
  const shownH = v => (txt(v).trim() ? cut(txt(v).trim(), 200) : 'Blank');
  const card = baseCard(P, b, s, kind, 'Change the schedule header', `${s.job.label} header`);
  const rows = idRows(P, s);
  for (const [k, arg, lbl] of HEADER_LIST) {
    if (!keys.includes(k)) continue;
    rows.push(P.row(arg, lbl, shownH(has(set, k) ? set[k] : ''), { before: shownH(header[k]) }));
  }
  card.blocks.push({ heading: s.job.label, rows });
  P.section(card, 'afterwards', 'Afterwards', [ROW_AFTER, 'Undo for 24 hours while no one changes these header boxes.']);
  const key = keyFor(s);
  const fields = {};
  for (const k of keys) if (has(set, k)) fields[k] = set[k];
  const gone = keys.filter(k => !has(set, k));
  const back = {};
  const backUnset = [];
  for (const k of keys) { if (has(header, k)) back[k] = clone(header[k]); else backUnset.push(k); }
  return {
    kind, verb: 'edit', division: s.d, record: `${s.job.label} header`, card,
    items: [{ kind, division: s.d, recordId: `${key}#header`, basePrint: headerPrint(key, s.jobRead, s.sched.value, keys),
      before: { jobId: s.job.id, name: s.job.label, keys, set: back, unset: backUnset },
      after: { keys, set: fields, unset: gone },
      request: Object.assign(baseRequest(s), { keys, call: callOf(key, { header: keys }) }) }],
  };
}

// ── Execution ───────────────────────────────────────────────────────────────

const kindOf = (row, item) => (item && item.kind) || (row && row.kind);
const nameOf = item => txt(item && item.before && item.before.name) || 'the job';
const rowNameOf = item => txt(item && item.before && item.before.rowName) || (txt(item && item.kind) === 'conschedule.header' ? `${nameOf(item)} header` : 'The row');

/** The schedule with the item's change put on `value`: { value } | { stale: why }. */
function withChange(kindKey, item, value) {
  const v = clone(value);
  const rows = rowsOf(v);
  if (!rows) return { stale: `The Construction Schedule of ${nameOf(item)} is no longer saved. Nothing was changed.` };
  const id = item.request && item.request.rowId;
  if (kindKey === 'conschedule.row') {
    const r = findById(rows, id);
    if (!r) return { stale: `${rowNameOf(item)} is no longer on the Construction Schedule of ${nameOf(item)}. Nothing was changed.` };
    applyDiff(r, item.after.change);
  } else if (kindKey === 'conschedule.row.add') {
    if (findById(rows, id)) return { stale: `That row is on the Construction Schedule of ${nameOf(item)} already. Nothing was changed.` };
    v.rows = insertRow(rows, clone(item.after.row), item.after.place);
  } else if (kindKey === 'conschedule.row.delete') {
    if (!findById(rows, id)) return { stale: `${rowNameOf(item)} is no longer on the Construction Schedule of ${nameOf(item)}. Nothing was changed.` };
    v.rows = rows.filter(r => !(r && String(r.id) === String(id)));
  } else {
    const h = isObj(v.header) ? v.header : {};
    for (const k of item.after.unset || []) delete h[k];
    Object.assign(h, clone(item.after.set || {}));
    v.header = h;
  }
  return { value: v };
}

/** Does the schedule hold what the item set? */
function holds(kindKey, item, value) {
  const rows = rowsOf(value);
  if (!rows) return false;
  const id = item.request && item.request.rowId;
  if (kindKey === 'conschedule.row') {
    const r = findById(rows, id);
    const ch = item.after.change || {};
    return Boolean(r) && Object.entries(ch.set || {}).every(([k, x]) => same(r[k], x)) && (ch.unset || []).every(k => !has(r, k));
  }
  if (kindKey === 'conschedule.row.add') return same(findById(rows, id), item.after.row);
  if (kindKey === 'conschedule.row.delete') return !findById(rows, id);
  const h = isObj(value.header) ? value.header : {};
  return Object.entries(item.after.set || {}).every(([k, x]) => same(h[k], x)) && (item.after.unset || []).every(k => !has(h, k));
}

/** The item's fingerprint, read from the job and the schedule now. */
function printNow(kindKey, item, jobRead, sched) {
  const key = item.request.key;
  if (kindKey === 'conschedule.header') return headerPrint(key, jobRead, sched.value, item.request.keys || item.after.keys || []);
  return rowPrint(key, jobRead, rowsOf(sched.value) || [], item.request.rowId);
}

async function readBoth(sql, co, item) {
  const jobRead = await W.readKey(sql, co, item.request.jobKey);
  const sched = await W.readKey(sql, co, item.request.key);
  return { jobRead, sched };
}

// What a card says once done (result.message): the row's name and the job (R20).
function doneMessage(kindKey, item) {
  if (kindKey === 'conschedule.row') return `${rowNameOf(item)} is changed on the Construction Schedule of ${nameOf(item)}.`;
  if (kindKey === 'conschedule.row.add') return `${rowNameOf(item)} is ${item.after && item.after.place && !item.after.place.end ? 'put back' : 'added'} on the Construction Schedule of ${nameOf(item)}.`;
  if (kindKey === 'conschedule.row.delete') return `${rowNameOf(item)} is deleted from the Construction Schedule of ${nameOf(item)}.`;
  return `The header of ${nameOf(item)}'s Construction Schedule is changed.`;
}
const changedWhy = (kindKey, item) => (kindKey === 'conschedule.header'
  ? `The header of ${nameOf(item)}'s Construction Schedule changed since this card was made. Nothing was changed.`
  : `${rowNameOf(item)} on the Construction Schedule of ${nameOf(item)} changed since this card was made. Nothing was changed.`);
// The write's own Conflict: the schedule was saved between the confirm's
// read and the write, its row or another, so the schedule is named.
const savedMeanwhileWhy = item => `The Construction Schedule of ${nameOf(item)} changed since this card was made. Nothing was changed.`;
const wordsOf = (a, fallback) => {
  const body = (a && a.body) || {};
  return txt(body.detail || body.message || (typeof body.error === 'string' ? body.error : '') || fallback || 'The change was refused.');
};

async function preflight(ctx, row, item) {
  const kindKey = kindOf(row, item);
  const { jobRead, sched } = await readBoth(ctx.sql, ctx.authz.companyCode, item);
  const st = W.stateOf(jobRead);
  if (st.deleted) return { gone: true };
  if (st.archived) return { stale: true, why: `${nameOf(item)} is archived now. Restore it first. Nothing was changed.` };
  if (!rowsOf(sched.value)) return { stale: true, why: `The Construction Schedule of ${nameOf(item)} is no longer saved. Nothing was changed.` };
  if (printNow(kindKey, item, jobRead, sched) !== item.base_print) {
    if (['conschedule.row', 'conschedule.row.delete'].includes(kindKey) && !findById(rowsOf(sched.value), item.request.rowId)) {
      return { stale: true, why: `${rowNameOf(item)} is no longer on the Construction Schedule of ${nameOf(item)}. Nothing was changed.` };
    }
    return { stale: true, why: changedWhy(kindKey, item) };
  }
  return { ok: true, current: { value: sched.value, version: sched.version } };
}

async function run(ctx, row, item, current) {
  const kindKey = kindOf(row, item);
  const key = item.request.key;
  const at = await W.baseFor(ctx, key, current);
  if (at.stale) return { outcome: 'stale', why: `The Construction Schedule of ${nameOf(item)} changed while this card was being confirmed. Nothing more was changed.` };
  const w = withChange(kindKey, item, at.value);
  if (w.stale) return { outcome: 'stale', why: w.stale };
  // As the tab sends it (_csSend): the schedule, its job's id and the time;
  // never the read-without-PM marker (no Mathis tier reads one so).
  const value = Object.assign({}, w.value, { projectId: item.request.jobId, updatedAt: new Date().toISOString() });
  delete value.pmHidden;
  const call = { handler: 'data/[key]', method: 'PUT', query: { key, versions: '1' }, body: { value, baseVersion: at.base } };
  const a = await C.runCall(ctx, call);
  if (a && a.status === 200 && a.body && a.body.ok) {
    W.noteWrite(ctx, key, current, at, a.body.version || null);
    const both = await readBoth(ctx.sql, ctx.authz.companyCode, item);
    return { outcome: 'landed', answer: a, after: clone(item.after), afterPrint: printNow(kindKey, item, both.jobRead, both.sched), message: doneMessage(kindKey, item) };
  }
  const c = W.conflictOf(a);
  if (c === 'Deleted' || (a && a.status === 404)) return { outcome: 'gone', answer: a };
  if (c === 'Conflict' || c === 'Archived') return { outcome: 'stale', answer: a, why: savedMeanwhileWhy(item) };
  if (!a || !a.status || a.status >= 500) return { outcome: 'error', answer: a };
  return { outcome: 'refused', answer: a, message: wordsOf(a) };
}

async function landed(sql, row, item) {
  const kindKey = kindOf(row, item);
  const { jobRead, sched } = await readBoth(sql, row.company_code, item);
  if (W.stateOf(jobRead).deleted || !holds(kindKey, item, sched.value)) return { landed: false };
  return { landed: true, after: clone(item.after), afterPrint: printNow(kindKey, item, jobRead, sched), message: doneMessage(kindKey, item) };
}

const goneMessage = (row, item) => `${nameOf(item)} is no longer on the job list. Nothing was changed.`;

async function undoCheck(ctx, row, item) {
  const kindKey = kindOf(row, item);
  const { jobRead, sched } = await readBoth(ctx.sql, ctx.authz.companyCode, item);
  const st = W.stateOf(jobRead);
  if (st.deleted || st.archived) return { reason: `${nameOf(item)} is ${st.deleted ? 'no longer on the job list' : 'archived'}, so Undo is no longer offered.` };
  if (!rowsOf(sched.value)) return { reason: `The Construction Schedule of ${nameOf(item)} is no longer saved, so Undo is no longer offered.` };
  if (printNow(kindKey, item, jobRead, sched) !== item.after_print) {
    return { reason: kindKey === 'conschedule.header' ? 'The header changed since, so Undo is no longer offered.'
      : kindKey === 'conschedule.row.delete' ? 'A row with its place is back on the schedule, so Undo is no longer offered.'
        : `${rowNameOf(item)} changed since, so Undo is no longer offered.` };
  }
  return { ok: true, current: sched };
}

function buildUndo(b, row, item) {
  const d = row.division;
  const bf = item.before || {};
  const base = { division: d, jobId: txt(bf.jobId || (item.request && item.request.jobId)), label: nameOf(item) };
  if (item.kind === 'conschedule.row') return buildRowOne(b, null, Object.assign(base, { rowId: item.request.rowId, change: bf.change }));
  if (item.kind === 'conschedule.row.add') return buildDelete(b, null, Object.assign(base, { rowId: item.request.rowId }));
  if (item.kind === 'conschedule.row.delete') return buildAdd(b, null, Object.assign(base, { row: bf.row, prevId: bf.prevId, index: bf.index }));
  return buildHeader(b, null, Object.assign(base, { set: bf.set, unset: bf.unset }));
}

// ── The registry entries ────────────────────────────────────────────────────

const ID = { rows: ['job', 'division'], sections: [] };
const ROW_KEYS = ['job', 'division', 'row'].concat(FIELD_ARGS);
const SEES = { rows: ROW_KEYS.concat(HEADER_ARGS.filter(a => !ROW_KEYS.includes(a))), sections: ['afterwards'] };
// Sales has Turf's tab and reads the identity only (R13); a reader with no
// Construction tab reads the hidden card (csTier answers none for them).
const CARD = C.cardFields({ sales: ID, level1: SEES, level2: SEES, level3: SEES, admin: SEES, platform: SEES });
const INVERSE = { 'conschedule.row': 'conschedule.row', 'conschedule.row.add': 'conschedule.row.delete',
  'conschedule.row.delete': 'conschedule.row.add', 'conschedule.header': 'conschedule.header' };

function spec(key, o) {
  return Object.assign({
    key, family: 'conschedule', records: 'conschedule', verb: o.verb, danger: Boolean(o.danger), tool: o.tool,
    policy: conschedulePolicy, cardTier: csTier, cardFields: CARD,
    confirmText: o.danger ? (rec => typedFor({ description: rec && rec.description, code: rec && rec.code }, Number(rec && rec.pos) || 1)) : null,
    preflight, run, landed, goneMessage,
    touched: (row, item) => ({ kind: 'conschedule', divisions: [row.division], ids: [txt(item && item.request && item.request.jobId)].filter(Boolean) }),
    inverse: () => INVERSE[key],
    noUndoAtLevel: () => NO_UNDO,
    undoCheck, buildUndo,
    readerSees: (row, authz) => !['none', 'sales'].includes(csTier(authz, row.division)),
    label: item => rowNameOf(item),
  }, o.multi ? { multi: o.multi } : {});
}

const KINDS = {
  'conschedule.row': spec('conschedule.row', { verb: 'edit', tool: 'propose_conschedule_row',
    multi: { max: MAX_ROWS, noun: 'rows', one: 'row', list: 'rows', single: 'row', identity: ['job', 'division', 'row'] } }),
  'conschedule.row.add': spec('conschedule.row.add', { verb: 'create', tool: 'propose_conschedule_row_add' }),
  'conschedule.row.delete': spec('conschedule.row.delete', { verb: 'delete', danger: true, tool: 'propose_conschedule_row_delete' }),
  'conschedule.header': spec('conschedule.header', { verb: 'edit', tool: 'propose_conschedule_header' }),
};

const BUILDERS = {
  propose_conschedule_row: (b, input) => buildRow(b, input || {}),
  propose_conschedule_row_add: (b, input) => buildAdd(b, input || {}),
  propose_conschedule_row_delete: (b, input) => buildDelete(b, input || {}),
  propose_conschedule_header: (b, input) => buildHeader(b, input || {}),
};

module.exports = { TOOLS, KINDS, BUILDERS, HOMES, conschedulePolicy, csTier, PAVING_NONE, TEMPLATE_WORDS, D14_WORDS,
  _test: { newRow, parseDate, hasBothDates, calcDuration, rowDuration, editRow, completionSet, bidCsKey, durationShown, timingShown, rowName, rowShown, typedFor,
    diffRow, applyDiff, insertRow, withChange, holds, guardWords, FIELD_LIST, HEADER_LIST, STATUSES, TIMINGS } };
