'use strict';
/**
 * Construction Schedule templates and Scale of Economy entries (PR 5, G8):
 * the records a division's page keeps in one list each, changed one entry at
 * a time through the page's own endpoint, POST /api/data/<key>
 * (api/lib/list-entries.js), as the confirming login:
 *
 *   cs.template.add / .delete / .restore   (family 'schedule-template')
 *       fct_conschedule_templates, fct_kiewit_conschedule_templates,
 *       fct_mansio_conschedule_templates: a template made from a job's saved
 *       Construction Schedule (Paving has none), or one deleted
 *   soe.manual.delete / .restore   (family 'scale')
 *       fct_scale_manual, fct_paving_scale_manual, fct_kiewit_scale_manual,
 *       fct_mansio_scale_manual: an entry sent to the Scale of Economy from
 *       Cost Tracking, removed (D9: chat only removes one, with Undo)
 *
 * A template's rows are made as the page's "Save as template" makes them
 * (tracker.html _csSaveAsTemplate, after _csLoadSteps' one-time cleanups),
 * from the job's schedule as stored (job-version.js readVersioned): tasks,
 * milestones and section dividers keep their order, day counts, timing and
 * "same time as" links; dates, status and progress start fresh. The job must
 * be on the division's job list (not archived) when the card is made and
 * when it is confirmed. The template key is the only key written.
 *
 * Every write is one operation with `atomic: true` and a `rid` naming the
 * card (mathis.<card id>; a put-back mathis.<card id>.back.<seq>, 11.3 item
 * 10), so a re-sent request is answered from its receipt. A remove carries
 * the whole entry as read (2.13): a card shows fewer fields than the entry
 * holds (a template's rows only as a count), and any change to it since
 * answers Conflict.
 *
 * Who (PR4 D2, 2.12): templates at Turf level 3, admin and platform (not
 * sales, though the endpoint takes Turf sales), at Kiewit Pinetree and Kiewit
 * Mansio level 2 and up; Scale of Economy entries level 3, admin and
 * platform. Every other tier is refused and sees nothing of a card.
 */

const crypto = require('crypto');
const auth = require('../../auth');
const policy = require('../policy');
const R = require('../resolve');
const JV = require('../../job-version');
const LE = require('../../list-entries');
const C = require('./common');

const { txt } = C;
const TPL_DIVS = ['turf', 'kiewit', 'mansio'];
const SCALE_DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PREFIX = { turf: 'fct_', paving: 'fct_paving_', kiewit: 'fct_kiewit_', mansio: 'fct_mansio_' };
const tplKeyOf = d => `${PREFIX[d]}conschedule_templates`;
const scaleKeyOf = d => `${PREFIX[d]}scale_manual`;
const schedKeyOf = (d, id) => `${PREFIX[d]}conschedule_${id}`;
const jobKeyOf = (d, id) => `${PREFIX[d]}project_${id}`;
const indexKeyOf = d => `${PREFIX[d]}projects_index`;
// The one list of these keys (list-entries.js shapesFor): its name is ''.
const LIST = '';
const TPL_ELSEWHERE = 'Construction templates are kept for Turf Management, Kiewit Pinetree and Kiewit Mansio only.';
const PAVING_NONE = 'Paving has no Construction Schedule, so it has no construction templates.';
const SCALE_ELSEWHERE = 'The Scale of Economy is kept for Turf Management, Paving, Kiewit Pinetree and Kiewit Mansio only.';
const MAX_NAME = 120;

const S = (max, description) => ({ type: 'string', maxLength: max, description });

// ── Tools ───────────────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'propose_schedule_template',
    kind: 'cs.template.add',
    family: 'schedule-template',
    verb: 'create',
    danger: false,
    ledger: 'only:owner',
    homes: TPL_DIVS.slice(),
    description: 'Prepare a NEW construction schedule template (what the Construction Schedule\'s Apply template menu offers) made from a job\'s saved Construction Schedule, for the user to confirm. The template takes the schedule\'s tasks, milestones and section dividers with their day counts and "same time as" links; dates, status and progress start fresh.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        division: S(40, 'Only when the user named a division: Turf Management, Kiewit Pinetree or Kiewit Mansio.'),
        job: S(160, 'The job whose saved Construction Schedule the template is made from, as the user named it (its name or number), or a choice\'s text from an earlier question.'),
        name: S(MAX_NAME, 'The new template\'s name, exactly as the user typed it.'),
      },
      required: ['job', 'name'],
    }),
  },
  {
    name: 'propose_schedule_template_delete',
    kind: 'cs.template.delete',
    family: 'schedule-template',
    verb: 'delete',
    danger: true,
    ledger: 'only:owner',
    homes: TPL_DIVS.slice(),
    description: 'Prepare a DELETE of one saved construction schedule template (from the Construction Schedule\'s template menus). Schedules it was applied to keep their tasks. The user must type the template\'s name on the card to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        division: S(40, 'Only when the user named a division: Turf Management, Kiewit Pinetree or Kiewit Mansio.'),
        template: S(MAX_NAME + 40, 'The template, as the user named it, or a choice\'s text from an earlier question.'),
      },
      required: ['template'],
    }),
  },
  {
    name: 'propose_scale_entry_delete',
    kind: 'soe.manual.delete',
    family: 'scale',
    verb: 'delete',
    danger: true,
    ledger: 'only:owner',
    homes: SCALE_DIVS.slice(),
    description: 'Prepare a DELETE of one entry sent to the Scale of Economy from Cost Tracking (it stops counting in that cost code\'s figures). The user must type the entry\'s label, or its cost code and sub code, on the card to confirm. Unit settings are not changed from chat.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        division: S(40, 'Only when the user named a division: Turf Management, Paving, Kiewit Pinetree or Kiewit Mansio.'),
        entry: S(160, 'The entry, as the user named it (its label, or its cost code and sub code), or a choice\'s text from an earlier question.'),
      },
      required: ['entry'],
    }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

/** Templates (PR4 D2): Turf level 3, admin, platform; Kiewit and Mansio level 2 and up. */
function templatePolicy(authz, division) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (division === 'paving') return { ok: false, tier: 'none', reason: PAVING_NONE };
  if (!TPL_DIVS.includes(division)) return { ok: false, tier: 'none', reason: TPL_ELSEWHERE };
  if (authz.isPlatformAdmin) return { ok: true, tier: 'platform' };
  const label = policy.divisionLabel(division);
  const l = policy.levelIn(authz, division);
  if (!l || l === 'no_access') return { ok: false, tier: 'none', reason: `You do not have access to ${label}.` };
  const who = division === 'turf' ? 'level 3 and admin' : 'level 2, level 3 and admin';
  const may = division === 'turf' ? ['level3', 'admin'] : ['level2', 'level3', 'admin'];
  if (l === 'sales' || auth.isSalesIn(authz, division)) {
    return { ok: false, tier: 'sales', reason: `In ${label} a construction template is saved or deleted by ${who} only, so a sales login cannot change one.` };
  }
  if (!may.includes(l)) {
    return { ok: false, tier: l, reason: `In ${label} a construction template is saved or deleted by ${who} only, so Mathis cannot change one at your level.` };
  }
  return { ok: true, tier: l };
}

/** Scale of Economy entries: level 3, admin and platform, as the Scale of Economy tab and the endpoint. */
function scalePolicy(authz, division) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (!SCALE_DIVS.includes(division)) return { ok: false, tier: 'none', reason: SCALE_ELSEWHERE };
  if (authz.isPlatformAdmin) return { ok: true, tier: 'platform' };
  const label = policy.divisionLabel(division);
  const l = policy.levelIn(authz, division);
  if (!l || l === 'no_access') return { ok: false, tier: 'none', reason: `You do not have access to ${label}.` };
  if (l === 'sales' || auth.isSalesIn(authz, division)) {
    return { ok: false, tier: 'sales', reason: `Scale of Economy entries are changed by level 3 and admin only, so a sales login cannot change them in ${label}.` };
  }
  if (!['level3', 'admin'].includes(l)) {
    return { ok: false, tier: l, reason: `Scale of Economy entries are changed by level 3 and admin only, so Mathis cannot change them at your level in ${label}.` };
  }
  return { ok: true, tier: l };
}

// ── Reading ─────────────────────────────────────────────────────────────────

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const SHAPE = { kind: 'records' };
// A name as it shows and can be typed: without the invisible format
// characters a pasted name can hold (a zero-width space, a joiner), which no
// one can type on a card's confirm.
const shownText = s => txt(s).replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim();
const foldName = s => shownText(s).toLowerCase();

/** A templates or scale key as stored, unredacted: { list, version }. */
async function readRecords(sql, co, key) {
  const r = await JV.readVersioned(sql, `${co}:${key}`);
  return { list: Array.isArray(r.value) ? r.value : [], version: r.version };
}

/** The entries as stored, each with its key (its id), position, and place among those of its id. */
function itemsOf(list) {
  const items = (Array.isArray(list) ? list : []).map((raw, i) => {
    const norm = LE.normEntry(SHAPE, raw);
    return { raw, norm, key: LE.entryKey(SHAPE, norm), pos: i + 1 };
  });
  const count = new Map();
  for (const it of items) count.set(it.key, (count.get(it.key) || 0) + 1);
  const seen = new Map();
  for (const it of items) {
    const n = (seen.get(it.key) || 0) + 1;
    seen.set(it.key, n);
    it.nth = n;
    it.of = count.get(it.key);
  }
  return items;
}
const matchOf = it => (it.of > 1 ? { key: it.key, nth: it.nth, of: it.of } : it.key);
const tombIdOf = it => (it.of > 1 ? LE.dupRecordId(it.key, it.norm) : it.key);
const predOf = (items, it) => (it && it.pos > 1 ? items[it.pos - 2].key : null);

/** F: the entry as stored, where it stands among those of its id (and, for an add or a put-back, its predecessor). */
function printFor(key, it, extra) {
  return C.printOf(Object.assign({ key, list: LIST, entryKey: it ? it.key : null, nth: it ? it.nth : 0, of: it ? it.of : 0,
    entry: it ? it.raw : null }, extra || {}));
}

/** The receipt of the card's request, where it is the card's own (written by its login, for the operations it sends). */
async function receiptOf(sql, row, item) {
  const r = await sql`
    SELECT snapshot, deleted_by FROM record_tombstones
     WHERE company_code = ${row.company_code} AND kind = 'list_req' AND scope = ${item.request.key} AND record_id = ${ridOf(row, item)}`;
  const rows = Array.isArray(r) ? r : (r && r.rows) || [];
  const rec = rows[0] || null;
  if (!rec) return null;
  const snap = isObj(rec.snapshot) ? rec.snapshot : {};
  if (rec.deleted_by !== row.username) return null;
  if (snap.ops !== undefined && snap.ops !== LE.opsPrint(item.request.call.body.ops)) return null;
  return rec;
}
async function tombOf(sql, co, scope, id) {
  const r = await sql`
    SELECT reason, moved_to, snapshot, parent_id, deleted_by, via, deleted_at FROM record_tombstones
     WHERE company_code = ${co} AND kind = 'list_entry' AND scope = ${scope} AND record_id = ${id}`;
  const rows = Array.isArray(r) ? r : (r && r.rows) || [];
  return rows[0] || null;
}
const scopeOf = key => `${key}/${LIST}`;
/**
 * A delete's tombstone as Undo found it: who wrote it, how, when, where the
 * entry stood and what it holds. Every later delete of the id writes the
 * tombstone again, so a put-back whose tombstone no longer prints the same
 * would put back someone else's copy (T3, D5).
 */
function tombPrint(t) {
  if (!t) return null;
  const at = t.deleted_at ? new Date(t.deleted_at) : null;
  return C.printOf({ by: t.deleted_by || null, via: t.via || null, at: at && Number.isFinite(at.getTime()) ? at.toISOString() : null,
    parent: t.parent_id === undefined ? null : t.parent_id, entry: LE.normEntry(SHAPE, t.snapshot) });
}

/** The page's endpoint call a card makes: one operation, all or nothing. */
function callOf(key, op) {
  return { handler: 'data/[key]', method: 'POST', query: { key }, body: { ops: [op], atomic: true } };
}
const opOf = req => req.call.body.ops[req.call.body.ops.length - 1];

/** The rid of a card's request (11.3 item 10). */
function ridOf(row, item) {
  const req = (item && item.request) || {};
  if (typeof req.rid === 'string' && req.rid) return req.rid;
  return Number(item && item.seq) > 1 ? `mathis.${row.id}.item.${item.seq}` : `mathis.${row.id}`;
}

// ── A template's rows, as the page makes them ──────────────────────────────
// tracker.html (and kiewit-pinetree.html, kiewit-mansio.html, the same code):
// _csParseDate, _csCalcDuration, _csHasBothDates, _csRowDuration, _csSchedOf,
// the row cleanups of _csLoadSteps, and the mapping of _csSaveAsTemplate.
// scripts/test-mathis-templates-kinds-sql.js runs the page's own functions
// beside these on five schedules (the parity test).

function parseDay(s) {
  if (!s) return null;
  let d;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) d = new Date(s + 'T00:00:00');
  else {
    const m = String(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    if (!m) return null;
    let y = +m[3]; if (y < 100) y += 2000;
    d = new Date(y, +m[1] - 1, +m[2]);
  }
  return isNaN(d.getTime()) ? null : d;
}
function calcDuration(start, end) {
  const a = parseDay(start), b = parseDay(end);
  if (!a || !b) return null;
  const days = Math.round((b - a) / 86400000);
  return days >= 0 ? days : null;
}
const hasBothDates = row => !!(parseDay(row.start) && parseDay(row.end));
function rowDuration(row) {
  const d = calcDuration(row.start, row.end);
  if (d != null) return String(d);
  if (hasBothDates(row)) return '';
  const est = parseFloat(row.duration);
  return isFinite(est) && est >= 0 ? String(est) : '';
}
const schedOf = r => { const v = r && r.sched; return (v === 'par' || v === 'ongoing') ? v : 'seq'; };

/** The schedule's rows as the page holds them once read (_csLoadSteps): null where none is saved. */
function scheduleRows(saved) {
  if (!isObj(saved) || !Array.isArray(saved.rows)) return null;
  // A row that is not an object would stop the page's own read; none is kept.
  const rows = clone(saved.rows).filter(isObj);
  rows.forEach(r => {
    if (r.kind !== 'task') return;
    if (r.code === 'Task') r.code = '';
    if (r.duration && hasBothDates(r)) r.duration = '';
  });
  return rows;
}

/** _csSaveAsTemplate's rows from the schedule's rows. */
function templateRows(rows) {
  return rows.map(r => (r.kind === 'divider'
    ? { kind: 'divider', description: r.description }
    : r.kind === 'milestone'
      ? { kind: 'milestone', status: 'Not Yet Started', start: '', tid: r.id, offField: !!r.offField,
        code: r.code || '', subcode: r.subcode || '', description: r.description || '',
        deliverable: r.deliverable || '', deps: [] }
      : { kind: 'task', status: 'Not Yet Started', priority: r.priority || 'High',
        start: '', end: '', duration: rowDuration(r) || '', sched: schedOf(r),
        tid: r.id, schedRef: r.schedRef || '', offField: !!r.offField, code: r.code || '',
        subcode: r.subcode || '', description: r.description || '',
        deliverable: r.deliverable || '', pct: 0 }));
}

/** A stored schedule's template rows, as JSON keeps them (what the page sends): null where none is saved. */
function templateRowsOf(saved) {
  const rows = scheduleRows(saved);
  return rows ? clone(templateRows(rows)) : null;
}

/** A new template's id, in _csUid's form ('r' and eight letters or digits), not one already held. */
function newTemplateId(items) {
  for (;;) {
    let s = '';
    while (s.length < 8) s += crypto.randomBytes(8).readBigUInt64BE().toString(36);
    const id = 'r' + s.slice(0, 8);
    if (!items.some(it => it.key === id)) return id;
  }
}

// ── Card pieces ─────────────────────────────────────────────────────────────

const tplName = it => shownText(isObj(it.norm) ? it.norm.name : '');
const rowsCount = rows => (Array.isArray(rows) ? rows : []).reduce((n, r) => {
  const k = isObj(r) ? r.kind : '';
  if (k === 'divider') n.dividers++; else if (k === 'milestone') n.milestones++; else n.tasks++;
  return n;
}, { tasks: 0, milestones: 0, dividers: 0 });
function tasksText(rows) {
  const c = rowsCount(rows);
  return [C.plural(c.tasks, 'task', 'tasks'), c.milestones ? C.plural(c.milestones, 'milestone', 'milestones') : '',
    c.dividers ? C.plural(c.dividers, 'section divider', 'section dividers') : ''].filter(Boolean).join(', ');
}
/** What a template delete card asks to be typed: its name, else TEMPLATE and its position. */
function tplTyped(it) {
  const n = tplName(it);
  return n ? C.typeable(n) : `TEMPLATE ${it.pos}`;
}
/** A template as a card and a choice name it: one of several of a name by its number among them. */
function tplLabel(items, it) {
  const n = tplName(it);
  if (!n) return `TEMPLATE ${it.pos}`;
  const same = items.filter(x => foldName(tplName(x)) === foldName(n));
  return same.length > 1 ? `${n} #${same.indexOf(it) + 1}` : n;
}

const field = (e, k) => (isObj(e) && e[k] !== undefined && e[k] !== null ? e[k] : '');
const codeText = e => ['cost_code', 'sub_code'].map(k => shownText(field(e, k))).filter(Boolean).join(' / ');
const scaleLabel = e => shownText(field(e, 'label'));
/** The page's name of an entry (_soeEntryName): its label, with its codes after it. */
function entryName(e) {
  const code = codeText(e);
  const label = scaleLabel(e);
  return [label, code && code !== label ? `(${code})` : ''].filter(Boolean).join(' ');
}
/** What a scale entry's delete card asks to be typed: its label, else its cost code and sub code, else ENTRY and its position. */
function scaleTyped(it) {
  const label = scaleLabel(it.norm);
  if (label) return C.typeable(label);
  const code = codeText(it.norm);
  return code ? C.typeable(code) : `ENTRY ${it.pos}`;
}
function scaleChoice(items, it) {
  const n = entryName(it.norm);
  if (!n) return `ENTRY ${it.pos}`;
  const same = items.filter(x => R.norm(entryName(x.norm)) === R.norm(n));
  return same.length > 1 ? `${n} #${same.indexOf(it) + 1}` : n;
}
const num = v => (v === '' || v === null || v === undefined ? NaN : Number(v));
function dayText(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(txt(v));
  return m ? `${Number(m[2])}/${Number(m[3])}/${m[1]}` : txt(v);
}
/** The page's bid unit cost of an entry (its own where set, else total over run). */
function bidUnitCost(e) {
  const bid = num(field(e, 'bid_unit_cost'));
  if (bid > 0) return bid;
  const total = num(field(e, 'total_cost')), run = num(field(e, 'run_qty'));
  return run ? total / run : NaN;
}
function scaleRows(e) {
  const P = C.preview();
  const money = v => (Number.isFinite(num(v)) ? R.money(num(v)) : '');
  return [
    P.row('label', 'Label', scaleLabel(e) || 'Blank'),
    P.row('cost_code', 'Cost code', txt(field(e, 'cost_code')).trim() || 'Blank'),
    P.row('sub_code', 'Sub code', txt(field(e, 'sub_code')).trim() || 'Blank'),
    P.row('run_qty', 'Run qty', Number.isFinite(num(field(e, 'run_qty'))) ? R.qtyText(num(field(e, 'run_qty'))) : ''),
    P.row('total_cost', 'Total cost', money(field(e, 'total_cost'))),
    P.row('bid_unit_cost', 'Bid unit cost', Number.isFinite(bidUnitCost(e)) ? R.money(bidUnitCost(e)) : ''),
    P.row('created', 'Created', dayText(field(e, 'created_at'))),
  ].filter(r => r.after);
}

function withKind(out, kind, division) {
  return Object.assign(out || {}, { kind, division: division === undefined ? null : division });
}

function divisionNamed(text) {
  const n = R.norm(text);
  if (!n) return null;
  for (const d of SCALE_DIVS) if (n === d || n === R.norm(policy.divisionLabel(d))) return d;
  if (/\bturf\b/.test(n)) return 'turf';
  if (/\bpaving\b/.test(n)) return 'paving';
  if (/\bmansio\b/.test(n)) return 'mansio';
  if (/\bpinetree\b|\bkiewit\b/.test(n)) return 'kiewit';
  return null;
}

/**
 * The divisions the user's own words name, the words of what they named
 * aside: "delete the Turf Edge template" names no division, "delete the Turf
 * Edge template in turf" names Turf Management.
 */
function divisionsTyped(b, refs) {
  const P = C.preview();
  const drop = [].concat(...refs.map(r => R.tokens(r)));
  const typed = b.typed.map(t => {
    const toks = R.tokens(t);
    for (const w of drop) { const i = toks.indexOf(w); if (i >= 0) toks.splice(i, 1); }
    return toks.join(' ');
  });
  return SCALE_DIVS.filter(d => P.divisionTyped({ typed }, d) || b.typed.some(t => R.norm(t) === R.norm(policy.divisionLabel(d))));
}

/**
 * The division the change is for: one the user named (whether the model
 * passed it or not: a division typed is never swapped for another the login
 * may change), else the only one this login may change, else the only one
 * holding what was named (`has`), else asked. `refs` are the words naming
 * the record (a template's or a job's name), which name no division.
 */
async function pickDivision(b, input, kind, pol, divs, has, question, elsewhere, refs) {
  const P = C.preview();
  const said = txt(input.division).trim();
  const typedDivs = divisionsTyped(b, refs || []);
  if (said) {
    const d = divisionNamed(said);
    if (!d) return { out: { refused: elsewhere, kind, division: null } };
    if (typedDivs.includes(d)) {
      const p = pol(b.authz, d);
      return p.ok ? { division: d } : { out: { refused: p.reason, kind, division: d } };
    }
  }
  // Divisions typed: one of those, never another.
  const allowed = (typedDivs.length ? typedDivs : divs).filter(d => divs.includes(d) && pol(b.authz, d).ok);
  if (typedDivs.length && !allowed.length) {
    const d = typedDivs[0];
    return { out: { refused: pol(b.authz, d).reason, kind, division: d } };
  }
  if (!allowed.length) {
    // A division the login holds, by the policy's own words (Paving: no Construction Schedule).
    const held = SCALE_DIVS.find(d => { const l = policy.levelIn(b.authz, d); return l && l !== 'no_access'; });
    return { out: { refused: held ? pol(b.authz, held).reason : elsewhere, kind, division: held || null } };
  }
  if (allowed.length === 1) return { division: allowed[0] };
  if (has) {
    const found = [];
    for (const d of allowed) {
      try { if (await has(d)) found.push(d); } catch (err) { /* asked below */ }
    }
    if (found.length === 1) return { division: found[0] };
  }
  return { out: withKind(P.needs('division', question, P.divisionChoices(allowed)), kind, '') };
}

/** One record the user named: { it } | { out } (a question). */
function locate(b, items, ref, { names, label, what, where, field: f }) {
  const P = C.preview();
  const r = C.pickNamed(b, items, ref, { names, label, what, where });
  if (r.hit) return { it: r.hit };
  return { out: P.needs(f, r.question, (r.choices || []).slice(0, R.MAX_CHOICES).map(it => ({ label: label(it), value: label(it) }))) };
}

/**
 * The division's archived jobs: the ids its index lists as archived, and any
 * it lists that the job list leaves out (an index written before a page read
 * the archive), whose record says archived. A job on the job list is never
 * read again, and of a record only its name, number and id.
 */
async function archivedJobs(b, d) {
  const idx = await JV.readVersioned(b.sql, `${b.co}:${indexKeyOf(d)}`);
  const v = idx.value;
  const listed = new Set((await b.projects(d)).map(p => String(p.id)));
  const ids = [...new Set([].concat(isObj(v) && Array.isArray(v.archived) ? v.archived : [], Array.isArray(v) ? v : [],
    isObj(v) && Array.isArray(v.ids) ? v.ids : []).filter(x => typeof x === 'string' || typeof x === 'number').map(String))]
    .filter(id => !listed.has(id)).slice(0, 2000);
  if (!ids.length) return [];
  const keys = ids.map(id => `${b.co}:${jobKeyOf(d, id)}`);
  const r = await b.sql`
    SELECT key, value->>'id' AS id, value->>'project-name' AS name, value->>'job-number' AS job_number
      FROM app_data WHERE key = ANY(${keys}) AND value->'archived' = 'true'::jsonb`;
  const rows = Array.isArray(r) ? r : (r && r.rows) || [];
  return rows.map(x => ({
    id: String(x.id || String(x.key).slice(`${b.co}:${jobKeyOf(d, '')}`.length)),
    name: x.name || 'Untitled', jobNumber: x.job_number || '',
  }));
}

/** The job's record now: why it cannot give a template ('' where it can). */
async function jobProblem(sql, co, d, job) {
  const jr = await JV.readVersioned(sql, `${co}:${jobKeyOf(d, job.id)}`);
  if (!jr.exists || !isObj(jr.value)) return `${job.label} is no longer on the ${policy.divisionLabel(d)} job list`;
  if (jr.value.archived === true) return `${job.label} is archived`;
  return '';
}

/** The job's saved schedule: { rows, version } | { refused }. */
async function scheduleOf(sql, co, d, job) {
  const sr = await JV.readVersioned(sql, `${co}:${schedKeyOf(d, job.id)}`);
  const rows = sr.exists ? templateRowsOf(sr.value) : null;
  if (!rows) return { refused: `${job.label} has no saved Construction Schedule yet. Open the job's Construction Schedule once to start it.`, version: sr.version || null };
  if (!rows.length) return { refused: `The Construction Schedule of ${job.label} has no tasks yet. Add some tasks first.`, version: sr.version || null };
  return { rows, version: sr.version || null };
}

const undoWho = d => (d === 'turf' ? 'level 3 and up' : 'level 2 and up');

// ── Builders: templates ─────────────────────────────────────────────────────

async function buildTemplateAdd(b, input) {
  const kind = 'cs.template.add';
  const P = C.preview();
  const jobText = txt(input.job).replace(/\s+/g, ' ').trim();
  const has = jobText && b.inTyped(jobText) ? async d => Boolean(R.matchJob(await b.projects(d), jobText).job) : null;
  const pick = await pickDivision(b, input, kind, templatePolicy, TPL_DIVS, has, 'Which division\'s Construction Schedule?', TPL_ELSEWHERE, [jobText, txt(input.name)]);
  if (!pick.division) return pick.out;
  const d = pick.division;
  const name = txt(input.name).trim();
  if (!name) return withKind(P.needs('name', 'What should the new template be called?', []), kind, d);
  if (!b.inTyped(name)) return { error: `Use the user's own words for the template's name: "${name.slice(0, 60)}" is not in what they typed.` };
  if (name.length > MAX_NAME) return { error: `A template's name is at most ${MAX_NAME} characters.` };
  const question = 'Which job\'s Construction Schedule should the template be made from?';
  if (!jobText) return withKind(P.needs('job', question, P.jobChoices(await b.projects(d))), kind, d);
  // A job off the list because it is archived is refused by name.
  if (!R.matchJob(await b.projects(d), jobText).job) {
    let arc = null;
    try { arc = R.matchJob(await archivedJobs(b, d), jobText).job || null; } catch (err) { arc = null; }
    if (arc && (b.inTyped(jobText) || b.inTyped(arc.name) || (arc.jobNumber && b.inTyped(arc.jobNumber)))) {
      return { refused: `${R.jobLabel(arc)} is archived, so no template is made from its schedule. Restore it from Archived jobs first, or name a job on the job list.`, kind, division: d };
    }
  }
  const r = await P.resolveJob(b, d, jobText, { question });
  if (!r.job) return withKind(r, kind, d);
  const job = { id: String(r.job.id), label: R.jobLabel(r.job) };
  const why = await jobProblem(b.sql, b.co, d, job);
  if (why) return { refused: `${why}, so no template is made from its schedule.`, kind, division: d };
  const sched = await scheduleOf(b.sql, b.co, d, job);
  if (sched.refused) return { refused: sched.refused, kind, division: d };
  const key = tplKeyOf(d);
  const items = itemsOf((await readRecords(b.sql, b.co, key)).list);
  const taken = items.find(it => foldName(tplName(it)) === foldName(name));
  if (taken) return { refused: `A construction template named "${tplName(taken)}" is already saved in ${policy.divisionLabel(d)}. Name the new one differently, or delete that one first.`, kind, division: d };
  const id = newTemplateId(items);
  const entry = { id, name, rows: sched.rows };
  const card = P.baseCard(b, { kind, division: d, title: `Save as a construction template · ${name}`, record: name, summary: `${job.label} \u00b7 ${name}` });
  card.blocks.push({ heading: 'New template', rows: [
    P.row('template', 'Template', name, { badge: 'new' }),
    P.row('tasks', 'Tasks', tasksText(sched.rows)),
    P.row('from_job', 'From job', job.label),
  ] });
  P.section(card, 'afterwards', 'Afterwards', [
    `The Apply template and Delete template menus of the Construction Schedule in ${policy.divisionLabel(d)} list it`,
    'Its tasks keep their order, day counts, timing and "same time as" links; dates, status and progress start fresh when it is applied',
    `Undo (${undoWho(d)}, for 24 hours while no one changes it) deletes it again`,
  ]);
  // F: the job schedule's version, and no template of the name or the id.
  const basePrint = C.printOf({ add: id, key, name: foldName(name), schedule: schedKeyOf(d, job.id), version: sched.version });
  return {
    kind, verb: 'create', division: d, record: name, card,
    items: [{ kind, division: d, recordId: `template:${id}`, basePrint,
      before: null, after: { key: id, entry, display: name },
      request: { key, list: LIST, entryKey: id, name, job, schedKey: schedKeyOf(d, job.id), schedVersion: sched.version,
        call: callOf(key, { op: 'add', list: LIST, entry }) } }],
  };
}

async function buildTemplateDelete(b, input, preset) {
  const kind = 'cs.template.delete';
  const P = C.preview();
  let d, key, it, items;
  if (preset) {
    ({ division: d, key, it, items } = preset);
    const pol = templatePolicy(b.authz, d);
    if (!pol.ok) return { refused: pol.reason, kind, division: d };
  } else {
    const ref = txt(input.template).replace(/\s+/g, ' ').trim();
    const has = ref ? async x => itemsOf((await readRecords(b.sql, b.co, tplKeyOf(x))).list).some(t => foldName(tplName(t)) === foldName(ref)) : null;
    const pick = await pickDivision(b, input, kind, templatePolicy, TPL_DIVS, has, 'Which division\'s construction templates?', TPL_ELSEWHERE, [ref]);
    if (!pick.division) return pick.out;
    d = pick.division;
    key = tplKeyOf(d);
    items = itemsOf((await readRecords(b.sql, b.co, key)).list);
    if (!items.length) return { refused: `No construction template is saved in ${policy.divisionLabel(d)}.`, kind, division: d };
    const loc = locate(b, items, ref, { names: x => [tplName(x)].filter(Boolean), label: x => tplLabel(items, x), what: 'template',
      where: `among the construction templates in ${policy.divisionLabel(d)}`, field: 'template' });
    if (!loc.it) return withKind(loc.out, kind, d);
    it = loc.it;
  }
  if (!it.key) return { refused: 'That template has no id, so it can only be deleted on the page, from the Delete template menu.', kind, division: d };
  const name = tplLabel(items || [it], it);
  const typed = tplTyped(it);
  const dup = it.of > 1;
  const card = P.baseCard(b, { kind, division: d, title: `Delete a construction template · ${name}`, record: name, summary: name });
  card.blocks.push({ heading: name, rows: [P.row('template', 'Template', tplName(it) || 'Blank'), P.row('tasks', 'Tasks', tasksText(it.norm.rows))] });
  if (dup) card.notes.push(`Two or more saved templates share this one's id. Its delete has no Undo: the other one keeps the id, so this one could not be put back.`);
  P.section(card, 'afterwards', 'Afterwards', [
    `The Construction Schedule's template menus in ${policy.divisionLabel(d)} no longer list it; schedules it was applied to keep their tasks`,
    dup ? 'No Undo for this delete (see above)' : `Undo (${undoWho(d)}, for 24 hours while no one adds it again) puts it back where it was, as it was`,
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  const op = { op: 'remove', list: LIST, match: matchOf(it), expect: it.raw };
  return {
    kind, verb: 'delete', division: d, record: name, card,
    items: [{ kind, division: d, recordId: `template:${it.key}`, basePrint: printFor(key, it),
      before: { key: it.key, entry: it.raw, display: tplName(it), pos: it.pos }, after: null,
      request: { key, list: LIST, entryKey: it.key, nth: it.nth, of: it.of, call: callOf(key, op), confirmText: typed, tombId: tombIdOf(it), dup } }],
  };
}

/** A template delete's Undo: put back from its tombstone, where it was. */
async function buildTemplateRestore(b, g) {
  const kind = 'cs.template.restore';
  const P = C.preview();
  const pol = templatePolicy(b.authz, g.division);
  if (!pol.ok) return { refused: pol.reason, kind, division: g.division };
  const norm = LE.normEntry(SHAPE, g.entry);
  const name = shownText(isObj(norm) ? norm.name : '') || 'the template';
  const card = P.baseCard(b, { kind, division: g.division, title: `Put a construction template back · ${name}`, record: name, summary: name });
  card.blocks.push({ heading: name, rows: [P.row('template', 'Template', name), P.row('tasks', 'Tasks', tasksText(isObj(norm) ? norm.rows : []))] });
  card.notes.push('Put back where it was among the templates, with the tasks it had when it was deleted.');
  const entryKey = LE.entryKey(SHAPE, norm);
  return {
    kind, verb: 'restore', division: g.division, record: name, card,
    items: [{ kind, division: g.division, recordId: `template:${entryKey}`, basePrint: C.printOf({ restore: g.tombId, key: g.key, list: LIST, tomb: g.tombPrint }),
      before: { key: entryKey, entry: g.entry, display: name }, after: { key: entryKey, entry: g.entry, display: name },
      request: { key: g.key, list: LIST, entryKey, tombId: g.tombId, tombPrint: g.tombPrint, call: callOf(g.key, { op: 'restore', list: LIST, recordId: g.tombId }) } }],
  };
}

// ── Builders: Scale of Economy entries ──────────────────────────────────────

/** Does an entry go by the name the user gave (its label, its codes, or the page's name of it)? */
const scaleNames = e => [scaleLabel(e), codeText(e), entryName(e)].filter(Boolean);

async function buildScaleDelete(b, input, preset) {
  const kind = 'soe.manual.delete';
  const P = C.preview();
  let d, key, it, items;
  if (preset) {
    ({ division: d, key, it, items } = preset);
    const pol = scalePolicy(b.authz, d);
    if (!pol.ok) return { refused: pol.reason, kind, division: d };
  } else {
    const ref = txt(input.entry).replace(/\s+/g, ' ').trim();
    const has = ref ? async x => itemsOf((await readRecords(b.sql, b.co, scaleKeyOf(x))).list)
      .some(e => scaleNames(e.norm).some(n => R.norm(n) === R.norm(ref))) : null;
    const pick = await pickDivision(b, input, kind, scalePolicy, SCALE_DIVS, has, 'Which division\'s Scale of Economy?', SCALE_ELSEWHERE, [ref]);
    if (!pick.division) return pick.out;
    d = pick.division;
    key = scaleKeyOf(d);
    items = itemsOf((await readRecords(b.sql, b.co, key)).list);
    if (!items.length) return { refused: `No entry has been sent to the Scale of Economy in ${policy.divisionLabel(d)}.`, kind, division: d };
    const loc = locate(b, items, ref, { names: x => scaleNames(x.norm), label: x => scaleChoice(items, x), what: 'Scale of Economy entry',
      where: `in ${policy.divisionLabel(d)}`, field: 'entry' });
    if (!loc.it) return withKind(loc.out, kind, d);
    it = loc.it;
  }
  if (!it.key) return { refused: 'That entry has no id, so it can only be removed on the Scale of Economy tab.', kind, division: d };
  const name = scaleChoice(items || [it], it);
  const typed = scaleTyped(it);
  const dup = it.of > 1;
  const card = P.baseCard(b, { kind, division: d, title: `Delete a Scale of Economy entry · ${name}`, record: name, summary: name });
  card.blocks.push({ heading: name, rows: scaleRows(it.norm) });
  if (dup) card.notes.push('Two or more entries share this one\'s id. Its delete has no Undo: the other one keeps the id, so this one could not be put back.');
  P.section(card, 'afterwards', 'Afterwards', [
    `The Scale of Economy in ${policy.divisionLabel(d)} no longer counts it in its cost code's figures`,
    dup ? 'No Undo for this delete (see above)' : 'Undo (level 3 and up, for 24 hours while no one adds it again) puts it back as it was',
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  const op = { op: 'remove', list: LIST, match: matchOf(it), expect: it.raw };
  return {
    kind, verb: 'delete', division: d, record: name, card,
    items: [{ kind, division: d, recordId: `scale:${it.key}`, basePrint: printFor(key, it),
      before: { key: it.key, entry: it.raw, display: entryName(it.norm), pos: it.pos }, after: null,
      request: { key, list: LIST, entryKey: it.key, nth: it.nth, of: it.of, call: callOf(key, op), confirmText: typed, tombId: tombIdOf(it), dup } }],
  };
}

async function buildScaleRestore(b, g) {
  const kind = 'soe.manual.restore';
  const P = C.preview();
  const pol = scalePolicy(b.authz, g.division);
  if (!pol.ok) return { refused: pol.reason, kind, division: g.division };
  const norm = LE.normEntry(SHAPE, g.entry);
  const name = entryName(norm) || 'the entry';
  const card = P.baseCard(b, { kind, division: g.division, title: `Put a Scale of Economy entry back · ${name}`, record: name, summary: name });
  card.blocks.push({ heading: name, rows: scaleRows(norm) });
  card.notes.push('Put back as it was when it was deleted.');
  const entryKey = LE.entryKey(SHAPE, norm);
  return {
    kind, verb: 'restore', division: g.division, record: name, card,
    items: [{ kind, division: g.division, recordId: `scale:${entryKey}`, basePrint: C.printOf({ restore: g.tombId, key: g.key, list: LIST, tomb: g.tombPrint }),
      before: { key: entryKey, entry: g.entry, display: name }, after: { key: entryKey, entry: g.entry, display: name },
      request: { key: g.key, list: LIST, entryKey, tombId: g.tombId, tombPrint: g.tombPrint, call: callOf(g.key, { op: 'restore', list: LIST, recordId: g.tombId }) } }],
  };
}

// ── The confirm ─────────────────────────────────────────────────────────────

const isTpl = item => /conschedule_templates$/.test(txt(item && item.request && item.request.key));
const recName = item => txt(item && ((item.before && item.before.display) || (item.after && item.after.display))) || (isTpl(item) ? 'The template' : 'The entry');
const placeOf = (row, item) => (isTpl(item) ? `the construction templates in ${policy.divisionLabel(row.division)}`
  : `the Scale of Economy in ${policy.divisionLabel(row.division)}`);

async function readNow(sql, co, item) {
  return itemsOf((await readRecords(sql, co, item.request.key)).list);
}

/** The state a landed change left, and its print (what Undo compares). */
function afterOf(item, items) {
  const req = item.request;
  const op = opOf(req).op;
  if (op === 'remove') return { after: null, afterPrint: null };
  const it = items.find(x => x.key === req.entryKey) || null;
  if (!it) return { after: null, afterPrint: null, missing: true };
  return {
    after: { key: it.key, nth: it.nth, entry: it.raw, display: isTpl(item) ? tplName(it) : entryName(it.norm) },
    afterPrint: printFor(req.key, it, { predecessor: predOf(items, it) }),
  };
}

function doneMessage(row, item) {
  const name = recName(item);
  switch (opOf(item.request).op) {
    case 'add': return `Saved ${name} to ${placeOf(row, item)}, from the Construction Schedule of ${txt(item.request.job && item.request.job.label)}.`;
    case 'remove': return `Deleted ${name} from ${placeOf(row, item)}.`;
    case 'restore': return `Put ${name} back in ${placeOf(row, item)}.`;
    default: return 'Done.';
  }
}

function staleWhy(row, item, r) {
  const name = recName(item);
  if (r && r.status === 'exists') {
    if (opOf(item.request).op === 'restore') return `${name} is back in ${placeOf(row, item)} since this card was made. Nothing was changed.`;
    return `A template with this card's id was saved since this card was made. Nothing was changed.`;
  }
  return null;
}

/** The endpoint's answer as the confirm's outcome. */
async function outcomeOf(ctx, row, item, a) {
  const body = (a && a.body) || {};
  const r = (Array.isArray(body.results) ? body.results[body.results.length - 1] : null) || {};
  if (a.status === 200 && body.ok) {
    if (r.status === 'ok') {
      let items = null;
      try { items = await readNow(ctx.sql, row.company_code, item); } catch (err) { items = null; }
      const st = items ? afterOf(item, items) : { after: null, afterPrint: null };
      return { outcome: 'landed', answer: a, after: st.after, afterPrint: st.afterPrint, message: doneMessage(row, item) };
    }
    if (r.status === 'alreadyGone' || r.status === 'Deleted') return { outcome: 'gone', answer: a };
    if (r.status === 'refused') return { outcome: 'refused', answer: a, message: txt(r.detail) || 'The change was refused.' };
    return { outcome: 'stale', answer: a, why: staleWhy(row, item, r) };
  }
  if (a.status === 409 && body.error === 'Conflict') {
    if (r.status === 'Deleted' || r.status === 'alreadyGone') return { outcome: 'gone', answer: a };
    if (r.status === 'refused') return { outcome: 'refused', answer: a, message: txt(r.detail) || 'The change was refused.' };
    return { outcome: 'stale', answer: a, why: staleWhy(row, item, r) };
  }
  if (!a.status || a.status >= 500) return { outcome: 'error', answer: a };
  return { outcome: 'refused', answer: a, message: txt(body.detail) || C.answerWords(body, 'The change was refused.') };
}

async function preflight(ctx, row, item) {
  const req = item.request;
  // Sent before and applied (an interrupted attempt): sent again, it is answered from its receipt.
  const rec = await receiptOf(ctx.sql, row, item);
  if (rec) return { ok: true, current: null, replay: true };
  const items = await readNow(ctx.sql, row.company_code, item);
  const op = opOf(req).op;
  if (op === 'add') {
    // The job still on the list, its schedule as the card read it, and no
    // template of the name or the id.
    const d = row.division;
    const why = await jobProblem(ctx.sql, row.company_code, d, req.job);
    if (why) return { error: `${why} since this card was made, so no template was saved from its schedule.`, status: 403 };
    if (items.some(x => x.key === req.entryKey)) return { stale: true, why: 'A template with this card\'s id was saved since this card was made. Nothing was changed.' };
    const taken = items.find(x => foldName(tplName(x)) === foldName(req.name));
    if (taken) return { stale: true, why: `A construction template named "${tplName(taken)}" was saved in ${policy.divisionLabel(d)} since this card was made. Nothing was changed.` };
    const sr = await JV.readVersioned(ctx.sql, `${row.company_code}:${req.schedKey}`);
    const print = C.printOf({ add: req.entryKey, key: req.key, name: foldName(req.name), schedule: req.schedKey, version: sr.version || null });
    if (print !== item.base_print) return { stale: true, why: `The Construction Schedule of ${txt(req.job.label)} changed since this card was made. Nothing was saved.` };
    return { ok: true, current: null };
  }
  if (op === 'restore') {
    if (items.some(x => x.key === req.entryKey)) return { stale: true, why: `${recName(item)} is back in ${placeOf(row, item)} since this card was made. Nothing was changed.` };
    const t = await tombOf(ctx.sql, row.company_code, scopeOf(req.key), req.tombId);
    if (!t || t.reason !== 'deleted') return { stale: true, why: `${recName(item)} is no longer kept to be put back. Nothing was changed.` };
    // Only the delete Undo found is put back: a copy of the id someone added
    // and deleted since writes the tombstone again, and is never put back in
    // its place (T3, D5: their delete stands).
    if (!req.tombPrint || tombPrint(t) !== req.tombPrint) {
      return { stale: true, why: `${recName(item)} was added again and deleted since this card was made, so it is not put back. Nothing was changed.` };
    }
    return { ok: true, current: null };
  }
  const hits = items.filter(x => x.key === req.entryKey);
  if (!hits.length) return { gone: true };
  const it = hits[(req.nth || 1) - 1];
  if (!it || hits.length !== (req.of || 1)) return { stale: true };
  if (printFor(req.key, it) !== item.base_print) return { stale: true };
  return { ok: true, current: it };
}

async function run(ctx, row, item) {
  const call = item.request.call;
  // The card's own rid (11.3 item 10), added as it is sent: a request sent
  // again under it is answered from its receipt.
  const a = await C.runCall(ctx, call, { body: Object.assign({ rid: ridOf(row, item) }, call.body) });
  return outcomeOf(ctx, row, item, a);
}

/** Did an interrupted attempt land? Its receipt says so; else the entry as the card left it. */
async function landed(sql, row, item) {
  const req = item.request;
  const rec = await receiptOf(sql, row, item);
  const items = await readNow(sql, row.company_code, item);
  if (rec) {
    const res = rec.snapshot && Array.isArray(rec.snapshot.results) ? rec.snapshot.results : [];
    const r = res[res.length - 1] || {};
    if (r.status !== 'ok' && r.status !== 'alreadyGone') return { landed: false };
    const st = afterOf(item, items);
    return { landed: true, after: st.after, afterPrint: st.afterPrint, message: doneMessage(row, item) };
  }
  const op = opOf(req).op;
  if (op === 'remove') {
    const t = await tombOf(sql, row.company_code, scopeOf(req.key), req.tombId);
    const left = items.filter(x => x.key === req.entryKey).length;
    if (!t || t.reason !== 'deleted' || left >= (req.of || 1)) return { landed: false };
    return { landed: true, after: null, afterPrint: null, message: doneMessage(row, item) };
  }
  const st = afterOf(item, items);
  if (!st.after) return { landed: false };
  const want = op === 'add' ? opOf(req).entry : item.after && item.after.entry;
  if (!LE.sameEntry(LE.normEntry(SHAPE, st.after.entry), LE.normEntry(SHAPE, want))) return { landed: false };
  return { landed: true, after: st.after, afterPrint: st.afterPrint, message: doneMessage(row, item) };
}

function goneMessage(row, item) {
  const name = recName(item);
  if (opOf(item.request).op === 'remove') return `${name} was already deleted from ${placeOf(row, item)}. Nothing more was deleted.`;
  return `${name} is not in ${placeOf(row, item)} any more: someone deleted it since this card was made. Nothing was changed.`;
}

// ── Undo ────────────────────────────────────────────────────────────────────

function inverse(kind, item) {
  const req = (item && item.request) || {};
  switch (kind) {
    case 'cs.template.add': case 'cs.template.restore': return 'cs.template.delete';
    case 'cs.template.delete': return req.dup ? null : 'cs.template.restore';
    case 'soe.manual.restore': return 'soe.manual.delete';
    case 'soe.manual.delete': return req.dup ? null : 'soe.manual.restore';
    default: return null;
  }
}

function noUndoNote(item) {
  const req = (item && item.request) || {};
  if (req.dup) return 'No Undo: another entry keeps the same id, so this one could not be put back.';
  return 'No Undo for this change.';
}

/** Is the delete tombstone `t` the one this card's delete wrote: by its login, through Mathis, of the entry as the card removed it, no later than the card finished? */
function ownDelete(row, item, t) {
  if (t.via !== 'mathis' || t.deleted_by !== row.username) return false;
  if (!LE.sameEntry(LE.normEntry(SHAPE, t.snapshot), LE.normEntry(SHAPE, item.before && item.before.entry))) return false;
  const at = new Date(t.deleted_at).getTime();
  const done = row.finished_at ? new Date(row.finished_at).getTime() : NaN;
  return Number.isFinite(at) && Number.isFinite(done) && at <= done;
}

async function undoCheck(ctx, row, item) {
  const req = item.request;
  const rec = (row.card && row.card.record) || recName(item);
  let items;
  try { items = await readNow(ctx.sql, row.company_code, item); } catch (err) { return { reason: 'The list could not be read just now.', status: 503 }; }
  const changed = `${rec} changed since, so Undo is no longer offered. Ask for the change you want instead.`;
  if (opOf(req).op === 'remove') {
    if (items.some(x => x.key === req.entryKey)) return { reason: `${rec} is there again, so there is nothing to undo.` };
    const t = await tombOf(ctx.sql, row.company_code, scopeOf(req.key), req.tombId);
    if (!t || t.reason !== 'deleted') return { reason: `${rec} is no longer kept to be put back, so Undo is no longer offered.` };
    // Only this card's own delete is put back, never a copy someone added and deleted since (T6, D5).
    if (!ownDelete(row, item, t)) return { reason: changed };
    return { ok: true, current: { tombId: req.tombId, entry: t.snapshot, tombPrint: tombPrint(t) } };
  }
  const k = item.after && typeof item.after.key === 'string' ? item.after.key : req.entryKey;
  const hits = items.filter(x => x.key === k);
  const it = hits.length === 1 ? hits[0] : null;
  if (!it) return { reason: `${rec} is not there as the change left it any more, so there is nothing to undo.` };
  if (printFor(req.key, it, { predecessor: predOf(items, it) }) !== item.after_print) return { reason: changed };
  return { ok: true, current: it, items };
}

async function buildUndo(b, row, item, check) {
  const inv = inverse(row.kind, item);
  const req = item.request;
  const d = row.division;
  let out = null;
  if (inv === 'cs.template.delete') {
    out = await buildTemplateDelete(b, null, { division: d, key: req.key, it: check.current, items: check.items });
  } else if (inv === 'cs.template.restore') {
    out = await buildTemplateRestore(b, { division: d, key: req.key, tombId: check.current.tombId, entry: check.current.entry, tombPrint: check.current.tombPrint });
  } else if (inv === 'soe.manual.delete') {
    out = await buildScaleDelete(b, null, { division: d, key: req.key, it: check.current, items: check.items });
  } else if (inv === 'soe.manual.restore') {
    out = await buildScaleRestore(b, { division: d, key: req.key, tombId: check.current.tombId, entry: check.current.entry, tombPrint: check.current.tombPrint });
  }
  if (!out) return { error: 'An undo card could not be made.' };
  // A put-back (Retry undo) is the card's own request: its own rid.
  if (Array.isArray(out.items) && out.items.length === 1 && b.ctx.actionId === row.id) out.items[0].request.rid = `mathis.${row.id}.back.${item.seq}`;
  return out;
}

// ── The registry entries ────────────────────────────────────────────────────

const TPL_SEES = { rows: ['template', 'tasks', 'from_job'], sections: ['afterwards'] };
const SCALE_SEES = { rows: ['label', 'cost_code', 'sub_code', 'run_qty', 'total_cost', 'bid_unit_cost', 'created'], sections: ['afterwards'] };
// Kiewit and Mansio level 2 see a template card; a Turf level 2 is refused,
// and its card tier is none (cardTier), so it sees nothing of one.
const TPL_FIELDS = C.cardFields({ level2: TPL_SEES, level3: TPL_SEES, admin: TPL_SEES, platform: TPL_SEES });
const SCALE_FIELDS = C.cardFields({ level3: SCALE_SEES, admin: SCALE_SEES, platform: SCALE_SEES });

/** The card's reader tier: their level in its division where they may make the change there, else none. */
function cardTierFor(pol, divs) {
  return function (authz, division) {
    if (!authz) return 'none';
    const d = division || divs.find(x => pol(authz, x).ok);
    if (!d || !pol(authz, d).ok) return 'none';
    return policy.rowTier(authz, d);
  };
}

function spec(key, o) {
  const tpl = key.startsWith('cs.');
  const pol = tpl ? templatePolicy : scalePolicy;
  return {
    key, family: tpl ? 'schedule-template' : 'scale', records: tpl ? 'cs-template' : 'scale', verb: o.verb, danger: Boolean(o.danger), tool: o.tool || null,
    policy: pol, cardTier: cardTierFor(pol, tpl ? TPL_DIVS : SCALE_DIVS), cardFields: tpl ? TPL_FIELDS : SCALE_FIELDS,
    confirmText: o.danger ? (rec => {
      const r = rec || {};
      const name = shownText(r.display !== undefined ? r.display : r.name !== undefined ? r.name : r.label);
      return name ? C.typeable(name) : `${tpl ? 'TEMPLATE' : 'ENTRY'} ${Number(r.pos) || 1}`;
    }) : null,
    preflight, run, landed, goneMessage,
    touched: (row, item) => ({ kind: tpl ? 'cs-template' : 'scale', divisions: [row.division], ids: [txt(item.request && item.request.entryKey)].filter(Boolean) }),
    inverse: item => inverse(key, item),
    noUndoNote,
    noUndoAtLevel: () => (tpl ? 'Undo is not available at your level. Someone who may change the templates can do it on the Construction Schedule.'
      : 'Undo is not available at your level. An admin or level 3 can change it on the Scale of Economy tab.'),
    undoCheck, buildUndo,
    readerSees: (row, authz) => pol(authz, row.division).ok,
  };
}

const KINDS = {
  'cs.template.add': spec('cs.template.add', { verb: 'create', tool: 'propose_schedule_template' }),
  'cs.template.delete': spec('cs.template.delete', { verb: 'delete', danger: true, tool: 'propose_schedule_template_delete' }),
  'cs.template.restore': spec('cs.template.restore', { verb: 'restore' }),
  'soe.manual.delete': spec('soe.manual.delete', { verb: 'delete', danger: true, tool: 'propose_scale_entry_delete' }),
  'soe.manual.restore': spec('soe.manual.restore', { verb: 'restore' }),
};

const BUILDERS = {
  propose_schedule_template: buildTemplateAdd,
  propose_schedule_template_delete: buildTemplateDelete,
  propose_scale_entry_delete: buildScaleDelete,
};

module.exports = { TPL_DIVS, SCALE_DIVS, TOOLS, KINDS, BUILDERS, templatePolicy, scalePolicy,
  tplKeyOf, scaleKeyOf, schedKeyOf,
  _test: { itemsOf, tplTyped, tplLabel, scaleTyped, scaleChoice, entryName, printFor, ridOf, inverse, matchOf, tombIdOf,
    scheduleRows, templateRows, templateRowsOf, rowDuration, newTemplateId, tasksText, bidUnitCost, tombPrint, divisionsTyped, shownText } };
