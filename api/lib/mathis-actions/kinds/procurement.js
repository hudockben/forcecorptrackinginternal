'use strict';
/**
 * Turf Procurement rows, and "Create PO from selected" (PR 3, G1).
 *
 * Procurement runs on tracker.html alone (Turf's job page), so every kind here
 * is Turf only, even where the server lets level 3 and admin write another
 * division's rows. The writes are the sheet's own, run in-process as the
 * confirming login (../invoke.js):
 *   procurement.row.create   POST   /api/procurement?division=turf  { item }
 *   procurement.row.edit     PATCH  ?id=  { fields, expect }  (the handler's own compare)
 *   procurement.delete       DELETE ?id=&expect_version=       (soft; red card, typed description)
 *   procurement.restore      POST   ?action=send { project_id, restore_ids }  (the delete's Undo)
 *   po.create.from-procurement   the order (PR 1's create path), then each row's
 *                            link PATCH { po_id, po_auto:true } expecting what was
 *                            decided — the page's createPOFromSelectedNow and linkToPO
 *   po.from-procurement.undo     the rows set back, then the order deleted
 *
 * Who: Turf admin, level 3 and level 2 (procurement.js canEdit); level 1 sees
 * the sheet read-only, a sales login has no Procurement. The order also takes
 * PR 1's po.create (canUpload in Turf); its Undo deletes an order, so it takes
 * level 3 (canManage). No card carries money: the sheet's fields have none,
 * and a bid line is named by its description only.
 */

const auth = require('../../auth');
const poSync = require('../../po-sync');
const procDocs = require('../../procurement-docs');
const policy = require('../policy');
const store = require('../store');
const R = require('../resolve');
const { invoke } = require('../invoke');
const C = require('./common');

const { txt } = C;
const DIVISION = 'turf';
const EDIT_LEVELS = ['admin', 'level3', 'level2'];
const TURF_ONLY = 'Procurement is on the Turf job page only, so Mathis changes Procurement rows in Turf Management only.';
const SCA = ['Pending', 'Needed', 'Not Needed', 'Executed'];

// The fields a card may set: the sheet's editable cells. Never the PO link
// (po_id, po_auto: "Create PO from selected" and the PO # picker own it), the
// bid line or what was sent from the bid.
const SET_KEYS = ['description', 'quantity', 'unit', 'sca_status', 'date_needed', 'lead_time_days', 'date_ordered',
  'date_delivered', 'vendor', 'quote_number', 'contact', 'email', 'cost_code', 'sub_code'];
const CLEARABLE = SET_KEYS.filter(k => !['sca_status', 'cost_code', 'sub_code'].includes(k));
const LABEL = {
  description: 'Material', quantity: 'Quantity', unit: 'Unit', sca_status: 'SCA status', date_needed: 'Date needed',
  lead_time_days: 'Lead time (days)', date_ordered: 'Date ordered', date_delivered: 'Date delivered', vendor: 'Vendor',
  quote_number: 'Quote #', contact: 'Contact', email: 'Email', cost_code: 'Cost code', sub_code: 'Sub code',
};
const DATE_KEYS = ['date_needed', 'date_ordered', 'date_delivered'];
const CLEAR_WORDS = /\b(?:clear|clears|clearing|blank|empty|erase|remove|delete|take\s+(?:off|out)|no\s+longer|unset)\b/i;

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const N = description => ({ type: ['number', 'string'], description });
const DIVISION_PROP = S(40, 'Only when the user named a division. Procurement is kept for Turf Management only.');
const SET_PROPS = {
  description:    S(500, 'The material, as the user said it.'),
  quantity:       N('Quantity, as given.'),
  unit:           S(20, 'Unit (TON, LF, EA...), as given.'),
  sca_status:     S(40, 'Sub-Contractor Agreement status: Pending, Needed, Not Needed or Executed.'),
  date_needed:    S(40, 'Date needed, as the user gave it (1/15, Jan 15, today).'),
  lead_time_days: N('Lead time in whole days, as given.'),
  date_ordered:   S(40, 'Date ordered, as given.'),
  date_delivered: S(40, 'Date delivered, as given.'),
  vendor:         S(120, 'Vendor, as the user said it.'),
  quote_number:   S(120, 'Quote number, as given.'),
  contact:        S(120, 'The vendor contact\'s name, as given.'),
  email:          S(200, 'The vendor contact\'s email or phone, as given.'),
  cost_code:      S(60, 'Cost code or its description, as the user said it.'),
  sub_code:       S(60, 'Sub code, as the user said it.'),
};
const SET_SCHEMA = { type: 'object', additionalProperties: false, properties: SET_PROPS };
const ROW_REF = S(500, 'The row, by its Material (description) as the user named it, or a choice\'s text from an earlier question.');

const TOOLS = [
  {
    name: 'propose_procurement_row',
    kind: 'procurement.row.create',
    family: 'procurement',
    verb: 'create',
    danger: false,
    ledger: 'only:owner',
    home: DIVISION,
    description: 'Prepare a NEW row on a Turf job\'s Procurement sheet (added by hand, as "+ Material" adds one) for the user to confirm. Give only the values the user typed; the server resolves the job and codes and may ask a question back.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { division: DIVISION_PROP, job: S(120, 'The job, by its name or number as the user said it.'), set: SET_SCHEMA },
      required: ['job', 'set'],
    }),
  },
  {
    name: 'propose_procurement_row_change',
    kind: 'procurement.row.edit',
    family: 'procurement',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    home: DIVISION,
    description: 'Prepare a change to a row of a Turf job\'s Procurement sheet (its material, quantity, unit, SCA status, dates, lead time, vendor, quote, contact, codes) for the user to confirm. The same change to several rows of the one job is one card: name them in rows (up to 25), not row. Not the PO link: that is "Create PO from selected" or the PO # picker.',
    // G6: an older console (no 'multi') is offered the one-row form, and these words with it.
    oneDescription: 'Prepare a change to one row of a Turf job\'s Procurement sheet (its material, quantity, unit, SCA status, dates, lead time, vendor, quote, contact, codes) for the user to confirm. One row per card. Not the PO link: that is "Create PO from selected" or the PO # picker.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        division: DIVISION_PROP,
        job: S(120, 'The job, by its name or number as the user said it.'),
        row: ROW_REF,
        rows: { type: 'array', maxItems: 25, items: ROW_REF, description: 'Several rows of the job given the same change, each by its Material as the user named it. Instead of row.' },
        set: SET_SCHEMA,
        clear: { type: 'array', maxItems: CLEARABLE.length, items: { type: 'string', enum: CLEARABLE }, description: 'Fields the user asked to clear (leave blank).' },
      },
      required: ['job'],
    }),
  },
  {
    name: 'propose_procurement_row_delete',
    kind: 'procurement.delete',
    family: 'procurement',
    verb: 'delete',
    danger: true,
    ledger: 'only:owner',
    home: DIVISION,
    description: 'Prepare a DELETE of one row from a Turf job\'s Procurement sheet. The user must type the row\'s material on the card to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { division: DIVISION_PROP, job: S(120, 'The job, by its name or number as the user said it.'), row: ROW_REF },
      required: ['job', 'row'],
    }),
  },
  {
    name: 'propose_purchase_order_from_procurement',
    kind: 'po.create.from-procurement',
    family: 'po-from-procurement',
    verb: 'create',
    danger: false,
    ledger: 'only:owner',
    home: DIVISION,
    description: 'Prepare ONE new Turf purchase order for rows of a job\'s Procurement sheet ("Create PO from selected"), linking those rows to it. Rows are named by their Material, or as all of one vendor\'s rows. The server asks the page\'s questions (rows already on a PO, several sub codes) and the user confirms the card.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        division: DIVISION_PROP,
        job: S(120, 'The job, by its name or number as the user said it.'),
        rows: { type: 'array', maxItems: 25, items: ROW_REF, description: 'The rows, each by its Material as the user named it.' },
        vendor: S(120, 'When the user picked the rows as all of one vendor\'s rows: that vendor, as they said it.'),
      },
      required: ['job'],
    }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

/** The sheet's own rule (api/procurement.js canEdit, Turf): admin, level 3, level 2. */
function editPolicy(authz, division) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (division !== DIVISION) return { ok: false, tier: 'none', reason: TURF_ONLY };
  if (authz.isPlatformAdmin) return { ok: true, tier: 'platform' };
  const l = policy.levelIn(authz, DIVISION);
  if (!l || l === 'no_access') return { ok: false, tier: 'none', reason: 'You do not have access to Turf Management.' };
  if (l === 'sales' || auth.isSalesIn(authz, DIVISION)) return { ok: false, tier: 'sales', reason: 'Procurement is not available to a sales login.' };
  if (!EDIT_LEVELS.includes(l)) return { ok: false, tier: l, reason: 'Only admin, level 3 and level 2 users can change Procurement. Level 1 sees the sheet without changing it.' };
  return { ok: true, tier: l };
}

/** Raising an order from rows: the sheet's rule, and PR 1's po.create in Turf. */
function fromProcurementPolicy(authz, division) {
  const p = editPolicy(authz, division);
  if (!p.ok) return p;
  const po = policy.allowed(authz, 'po.create', DIVISION);
  if (!po.ok) return { ok: false, tier: p.tier, reason: po.reason };
  return p;
}

/** Its Undo deletes the order: level 3 and up in Turf itself (PR 1's po.delete, canDeleteOrder: never through central purchasing). */
function fromProcurementUndoPolicy(authz, division) {
  const p = editPolicy(authz, division);
  if (!p.ok) return p;
  const del = policy.allowed(authz, 'po.delete', DIVISION);
  // `central` carried, so its Undo note names the reason (execute.js noUndoAtLevelFor).
  if (!del.ok) return { ok: false, tier: p.tier, reason: del.reason, ...(del.central ? { central: true } : {}) };
  return p;
}

// ── Reading the sheet ───────────────────────────────────────────────────────

/** A job's rows through the sheet's own GET (deleted ones too when asked). */
async function jobRows(ctx, projectId, { deleted } = {}) {
  const r = await invoke('procurement', { method: 'GET', authorization: ctx.authorization,
    query: Object.assign({ division: DIVISION, project_id: String(projectId) }, deleted ? { include_deleted: '1' } : {}) });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.items)) {
    return { error: C.answerWords(r.body, 'The Procurement sheet could not be read.'), status: r.status };
  }
  return { rows: r.body.items };
}

/** One row as the sheet reads it now: { row } (live or deleted, as asked), { row: null }, or { error }. */
async function readRow(ctx, projectId, id, { deleted } = {}) {
  const r = await jobRows(ctx, projectId, { deleted: true });
  if (r.error) return r;
  const row = r.rows.find(x => String(x.id) === String(id)) || null;
  if (!row) return { row: null };
  if (Boolean(row.deleted_at) !== Boolean(deleted)) return { row: null, other: row };
  return { row };
}

/** A row read directly (the sweep and the stuck check hold no sign-in). */
async function rowDirect(sql, co, id) {
  const r = await sql`SELECT * FROM procurement_items WHERE company_code = ${co} AND division = ${DIVISION} AND id = ${String(id)}`;
  return (Array.isArray(r) ? r : (r && r.rows) || [])[0] || null;
}

/** The fingerprint of one row: its version, live or deleted. Every write moves the version. */
function rowPrint(r) {
  return C.printOf(r ? { v: Number(r.version), d: Boolean(r.deleted_at) } : null);
}

function rowName(r) {
  return txt(r && r.description).trim() || [r && r.cost_code, r && r.sub_code].filter(Boolean).join(' / ') || 'the row with no material';
}

function rowLabel(r) {
  const bits = [rowName(r)];
  const codes = [r.cost_code, r.sub_code].filter(Boolean).join(' / ');
  if (codes && txt(r.description).trim()) bits.push(codes);
  if (r.vendor) bits.push(txt(r.vendor));
  if (r.quantity != null) bits.push(`${R.qtyText(r.quantity)}${r.unit ? ' ' + r.unit : ''}`);
  return bits.join(' \u00b7 ');
}

/** The row a name means among the job's live rows: { row } | { choices } | { none }. */
function matchRow(rows, text) {
  const want = R.norm(text);
  if (!want) return { none: true, choices: [] };
  const byLabel = rows.filter(r => R.norm(rowLabel(r)) === want);
  if (byLabel.length === 1) return { row: byLabel[0] };
  const byName = rows.filter(r => R.norm(rowName(r)) === want);
  if (byName.length === 1) return { row: byName[0] };
  if (byName.length > 1) return { choices: byName };
  const words = R.tokens(text);
  const partial = rows.filter(r => {
    const have = new Set(R.tokens(rowLabel(r)));
    return words.length && words.every(w => have.has(w));
  });
  if (partial.length === 1) return { row: partial[0] };
  if (partial.length) return { choices: partial };
  return { none: true, choices: [] };
}

function dateText(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(txt(iso));
  return m ? `${Number(m[2])}/${Number(m[3])}/${m[1]}` : txt(iso);
}

/** A field's value as the card shows it. */
function shown(k, v) {
  if (v == null || v === '') return '';
  if (DATE_KEYS.includes(k)) return dateText(v);
  if (k === 'quantity') return R.qtyText(v);
  return txt(v);
}

/** Codes compared the sheet's way: case, spacing, dashes and quotes do not make two codes different. */
const ck = v => procDocs.codeKey(v);

/**
 * The job's bid lines (id and codes), read where the job page keeps them:
 * [] when the job has none, null when the read failed.
 */
async function bidLinesOf(sql, co, projectId) {
  const prefix = procDocs.bidKeyPrefix(co, DIVISION);
  if (!prefix || !projectId) return [];
  try {
    const r = await sql`SELECT value->'bidItems' AS items FROM app_data WHERE key = ${prefix + String(projectId)}`;
    const got = (Array.isArray(r) ? r : (r && r.rows) || [])[0];
    const items = got && Array.isArray(got.items) ? got.items : [];
    return items.filter(l => l && l.id != null).map(l => ({ id: String(l.id), cost_code: txt(l.cost_code), sub_code: txt(l.sub_code) }));
  } catch (err) {
    console.error('[mathis-actions] bid lines not read:', err.message);
    return null;
  }
}

/** The codes a row books to: its bid line's current ones, else its stored copy (the sheet's liveCodes). */
function liveCodes(row, lines) {
  const line = row && row.bid_item_id != null ? (lines || []).find(l => l.id === String(row.bid_item_id)) || null : null;
  if (line) return { cost_code: line.cost_code, sub_code: line.sub_code, line };
  return { cost_code: txt(row && row.cost_code), sub_code: txt(row && row.sub_code), line: null };
}

/**
 * How many live files attached to the row are filed in its job (what the
 * sheet's save re-files when the row's cost code changes): a number, or null
 * when they could not be counted.
 */
async function attachedFiles(sql, co, rowId, projectId) {
  try {
    const r = await sql`
      SELECT count(DISTINCT d.id)::int AS n
        FROM document_links l JOIN project_documents d ON d.id = l.document_id
       WHERE l.company_code = ${co} AND l.link_type = 'procurement' AND l.target_id = ${String(rowId)}
         AND d.company_code = ${co} AND d.division = ${DIVISION} AND d.deleted_at IS NULL
         AND COALESCE(d.project_id, '') = ${String(projectId)}`;
    return Number(((Array.isArray(r) ? r : (r && r.rows) || [])[0] || {}).n) || 0;
  } catch (err) {
    console.error('[mathis-actions] attached files not counted:', err.message);
    return null;
  }
}

/** What a cost code change does to the row's files (api/procurement.js refileAfter), for the card's "also". */
// What happens to a card whose row changed before the confirm; a card of
// several rows says it once, in the plural (multi.plural, ./multi.js merge).
const STALE_NOTE = 'If someone changes this row before you confirm, nothing is saved and a new card shows the row as it is then.';
const STALE_NOTE_MANY = 'If someone changes one of these rows before you confirm, nothing is saved and a new card shows the rows as they are then.';
// What Undo does after an edit: the same cells set back, on a change card.
const EDIT_UNDO = 'Undo (level 2 and up, for 24 hours while no one changes the row) opens a change card that puts these cells back as they were';
const EDIT_UNDO_MANY = 'Undo (level 2 and up, for 24 hours while no one changes these rows) opens one change card that puts these cells back as they were';

function refileText(n, from, to) {
  const files = n == null ? 'Files attached to this row, if any,' : n === 1 ? 'The file attached to this row' : `The ${n} files attached to this row`;
  const one = n === 1;
  if (!ck(to)) {
    return `${files} ${one ? 'leaves' : 'leave'} the ${from} folder in the job's Documents, unless that is the only folder ${one ? 'it is' : 'they are'} in or another row there has ${one ? 'it' : 'them'} too`;
  }
  return `${files} ${one ? 'is' : 'are'} filed in the ${to} folder in the job's Documents (the folder is made if it is missing)`
    + (ck(from) ? `, and ${one ? 'leaves' : 'leave'} the ${from} folder unless another row there has ${one ? 'it' : 'them'} too` : '');
}

// ── Building cards ──────────────────────────────────────────────────────────

/** Turf only: a division the user named that is not Turf is refused, never guessed. */
function divisionProblem(input) {
  const d = R.norm(input && input.division);
  if (!d || ['turf', 'turf management'].includes(d)) return null;
  return TURF_ONLY;
}

async function jobOf(b, input) {
  const P = C.preview();
  if (!txt(input.job).trim()) return { out: P.needs('job', 'Which job\'s Procurement sheet? Type its name or number.', []) };
  const j = await P.resolveJob(b, DIVISION, input.job, { question: 'Which job\'s Procurement sheet is this?' });
  if (!j.job) return { out: j };
  return { job: j.job };
}

async function poNumberOf(b, id) {
  if (!id) return '';
  const l = await b.list(DIVISION);
  if (l.error) return '';
  const o = l.list.find(x => x && String(x.id) === String(id));
  return o ? txt(o.po_number) || 'an order with no number' : 'a deleted order';
}

/**
 * The values the card sets, read the sheet's way (api/procurement.js
 * readFields), each one the user's own: text in their words, numbers and
 * dates as they typed them. { fields } | { error } | { needs }.
 */
function readSet(b, job, set, current) {
  const P = C.preview();
  const proc = require('../../../procurement')._test;
  const s = set && typeof set === 'object' ? set : {};
  const fields = {};
  for (const k of SET_KEYS) {
    if (s[k] === undefined || s[k] === null || k === 'cost_code' || k === 'sub_code') continue;
    const raw = typeof s[k] === 'number' ? String(s[k]) : txt(s[k]).trim();
    const label = LABEL[k];
    if (raw === '') continue;
    if (k === 'quantity' || k === 'lead_time_days') {
      const n = R.num(raw);
      if (n == null) return { error: `The ${label.toLowerCase()} "${raw.slice(0, 40)}" is not a number.` };
      if (!R.anchoredNumber(n, b.typed)) return { error: `The ${label.toLowerCase()} ${raw.slice(0, 40)} is not in what the user typed. Use their figure, or ask.` };
      fields[k] = n;
    } else if (DATE_KEYS.includes(k)) {
      const iso = R.dateValue(raw, b.today);
      if (!iso) return { error: `Give the ${label.toLowerCase()} as a date the user typed (for example 1/15).` };
      const word = /^(today|tomorrow|yesterday)$/i.test(raw) && b.inTyped(raw);
      if (!word && !R.anchoredDate(iso, b.typed, b.today)) return { error: `The ${label.toLowerCase()} ${raw.slice(0, 40)} is not in what the user typed.` };
      fields[k] = iso;
    } else if (k === 'sca_status') {
      const hit = SCA.find(x => R.norm(x) === R.norm(raw));
      if (!hit) return { error: `The SCA status is one of ${SCA.join(', ')}.` };
      if (!b.inTyped(hit)) return { error: `The SCA status ${hit} is not in what the user typed.` };
      fields[k] = hit;
    } else {
      if (!b.inTyped(raw)) return { error: `Use the user's own words for the ${label.toLowerCase()}: "${raw.slice(0, 60)}" is not in what they typed.` };
      fields[k] = raw;
    }
  }
  if (s.cost_code || s.sub_code) {
    if (current && current.bid_item_id) return { error: 'This row\'s codes come from its bid line. Change them on the bid, not on the row.' };
    const c = P.resolveCodes(b, job, s.cost_code, s.sub_code);
    if (!c.code) return { needs: c };
    fields.cost_code = txt(c.code.cost_code);
    fields.sub_code = txt(c.code.sub_code);
  }
  const check = proc.readFields(fields);
  if (Object.keys(fields).length && check.error) return { error: check.error };
  return { fields: Object.keys(fields).length ? check.value : {} };
}

function fieldRows(fields, before) {
  const P = C.preview();
  const out = [];
  for (const k of SET_KEYS) {
    if (!(k in fields)) continue;
    if (k === 'sub_code' && 'cost_code' in fields) continue;
    if (k === 'cost_code') {
      const now = [fields.cost_code, fields.sub_code].filter(Boolean).join(' / ');
      const was = before ? [before.cost_code, before.sub_code].filter(Boolean).join(' / ') : undefined;
      out.push(P.row('codes', 'Cost / Sub code', now || 'None', before ? { before: was || 'None' } : {}));
      continue;
    }
    if (k === 'unit' && 'quantity' in fields) continue;
    if (k === 'quantity') {
      const unit = 'unit' in fields ? fields.unit : before ? before.unit : '';
      const now = `${shown(k, fields[k]) || 'None'}${unit ? ' ' + unit : ''}`;
      const was = before ? `${shown(k, before.quantity) || 'None'}${before.unit ? ' ' + before.unit : ''}` : undefined;
      out.push(P.row('quantity', 'Quantity', now, before ? { before: was } : {}));
      continue;
    }
    out.push(P.row(k, LABEL[k], shown(k, fields[k]) || 'Blank', before ? { before: shown(k, before[k]) || 'Blank' } : {}));
  }
  return out;
}

async function rowBlock(b, job, r) {
  const P = C.preview();
  const rows = [P.row('job', 'Job', R.jobLabel(job))];
  rows.push(P.row('description', 'Material', rowName(r)));
  if (r.quantity != null || r.unit) rows.push(P.row('quantity', 'Quantity', `${shown('quantity', r.quantity) || 'None'}${r.unit ? ' ' + r.unit : ''}`));
  const codes = [r.cost_code, r.sub_code].filter(Boolean).join(' / ');
  if (codes) rows.push(P.row('codes', 'Cost / Sub code', codes));
  if (r.vendor) rows.push(P.row('vendor', 'Vendor', r.vendor));
  if (r.po_id) rows.push(P.row('po', 'PO #', await poNumberOf(b, r.po_id)));
  return rows;
}

/** The live rows of the job and the one the user named: { job, row, rows } | { out }. */
async function locateRow(b, input) {
  const P = C.preview();
  const j = await jobOf(b, input);
  if (!j.job) return { out: j.out };
  const all = await jobRows(b.ctx, j.job.id);
  if (all.error) return { out: { error: all.error } };
  const live = all.rows.filter(r => !r.deleted_at);
  if (!live.length) return { out: { error: `${R.jobLabel(j.job)} has no rows on its Procurement sheet.` } };
  const m = matchRow(live, input.row);
  if (m.row) {
    if (!b.inTyped(input.row) && !b.inTyped(rowName(m.row)) && !b.inTyped(rowLabel(m.row))) {
      return { out: P.needs('row', `Which row of ${R.jobLabel(j.job)}?`, [{ label: rowLabel(m.row), value: rowLabel(m.row) }]) };
    }
    return { job: j.job, row: m.row, rows: live };
  }
  const choices = (m.choices && m.choices.length ? m.choices : live).slice(0, R.MAX_CHOICES)
    .map(r => ({ label: rowLabel(r), value: rowLabel(r) }));
  return { out: P.needs('row', m.choices && m.choices.length
    ? `More than one row of ${R.jobLabel(j.job)} fits "${txt(input.row).slice(0, 60)}". Which one?`
    : `No row of ${R.jobLabel(j.job)} matches "${txt(input.row).slice(0, 60)}". Which row?`, choices) };
}

function withKind(out, kind) {
  return Object.assign(out || {}, { kind, division: DIVISION });
}

async function buildRowCreate(b, input) {
  const kind = 'procurement.row.create';
  const P = C.preview();
  const bad = divisionProblem(input);
  if (bad) return { refused: bad, kind, division: input.division || null };
  const pol = editPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const j = await jobOf(b, input);
  if (!j.job) return withKind(j.out, kind);
  const job = j.job;
  const set = readSet(b, job, input.set, null);
  if (set.needs) return withKind(set.needs, kind);
  if (set.error) return { error: set.error };
  const fields = set.fields;
  if (!txt(fields.description).trim() && !fields.cost_code && !fields.sub_code) {
    return withKind(P.needs('description', `What is the material on the new row for ${R.jobLabel(job)}?`, []), kind);
  }
  const id = store.newRecordId();
  const name = rowName(fields);
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Add a Procurement row · ${R.jobLabel(job)}`, record: name,
    summary: `${R.jobLabel(job)} \u00b7 ${name}` });
  card.blocks.push({ heading: 'New Procurement row', rows: [P.row('job', 'Job', R.jobLabel(job))].concat(fieldRows(fields, null)) });
  if (!('sca_status' in fields)) card.notes.push('SCA status starts at Pending, as on the sheet.');
  card.notes.push('Added by hand, as "+ Material" adds a row: it is not tied to a bid line.');
  P.section(card, 'afterwards', 'Afterwards', ['Undo (level 2 and up, for 24 hours while no one changes the row) opens a delete card for it']);
  const after = Object.assign({ id, project_id: String(job.id) }, fields);
  return {
    kind, verb: 'create', division: DIVISION, record: name, card,
    items: [{
      kind, division: DIVISION, recordId: id, basePrint: rowPrint(null), before: null, after,
      request: {
        call: { handler: 'procurement', method: 'POST', query: { division: DIVISION }, body: { item: after } },
        projectId: String(job.id), jobLabel: R.jobLabel(job),
      },
    }],
  };
}

/**
 * propose_procurement_row_change: one row, or the same change to several rows
 * of the job (G6, rows): one card, every row its own PATCH with its own
 * expect, all or nothing (./multi.js, execute.js).
 */
async function buildRowChange(b, input) {
  const rows = Array.isArray(input && input.rows) ? input.rows : null;
  if (!rows || !rows.length) {
    if (rows && input.row === undefined) return { error: 'Name the row, or the rows.' };
    return buildRowEdit(b, input);
  }
  if (input.row !== undefined && input.row !== null && input.row !== '') return { error: 'Name the rows in rows only, not row as well.' };
  const one = rows.length === 1;
  return M().buildMany(b, rows, ref => buildRowEdit(b, Object.assign({}, input, { row: ref, rows: undefined })), {
    noun: 'rows', one: 'row', which: ref => txt(ref).slice(0, 80),
    title: (n, outs) => `Edit ${n} Procurement rows \u00b7 ${outs[0].items[0].request.jobLabel}`,
  }).then(out => (one || !out || !out.card ? out : withJob(out)));
}
const M = () => require('./multi');
/** A multi card says its job once, above the rows. */
function withJob(out) {
  out.card.summary = `${out.items[0].request.jobLabel} \u00b7 ${out.card.summary || ''}`.replace(/ \u00b7 $/, '');
  return out;
}

async function buildRowEdit(b, input, preset) {
  const kind = 'procurement.row.edit';
  const P = C.preview();
  const bad = divisionProblem(input || {});
  if (bad) return { refused: bad, kind, division: (input && input.division) || null };
  const pol = editPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let job, cur, fields, rows = null;
  if (preset) {
    ({ job, row: cur, fields } = preset);
  } else {
    const loc = await locateRow(b, input);
    if (!loc.row) return withKind(loc.out, kind);
    job = loc.job; cur = loc.row; rows = loc.rows;
    const set = readSet(b, job, input.set, cur);
    if (set.needs) return withKind(set.needs, kind);
    if (set.error) return { error: set.error };
    fields = set.fields;
    const clear = Array.isArray(input.clear) ? input.clear.filter(k => CLEARABLE.includes(k)) : [];
    if (clear.length && !b.typed.some(t => CLEAR_WORDS.test(t))) return { error: 'Clear a field only when the user asked to clear it.' };
    for (const k of clear) {
      if (k in fields) continue;
      fields[k] = ['quantity', 'lead_time_days'].concat(DATE_KEYS).includes(k) ? null : '';
    }
  }
  // Only what changes: a value the row already holds is left out.
  for (const k of Object.keys(fields)) {
    const was = cur[k] == null ? '' : cur[k];
    const now = fields[k] == null ? '' : fields[k];
    if (k === 'quantity' || k === 'lead_time_days' ? (was === '' ? now === '' : Number(was) === Number(now)) : txt(was) === txt(now)) delete fields[k];
  }
  if (!Object.keys(fields).length) return { error: 'Nothing would change: the row already holds that.' };
  const name = rowName(cur);
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Edit a Procurement row · ${R.jobLabel(job)}`, record: name,
    summary: `${R.jobLabel(job)} \u00b7 ${rowLabel(cur)}` });
  // Which row, in the block's rows: the console draws one block without its
  // heading. Its codes and vendor too where another row has its material
  // (an Undo card has not read the other rows, so it says them always).
  const ident = [];
  if (!('description' in fields)) ident.push(P.row('description', 'Material', txt(cur.description).trim() || 'None'));
  const twin = !rows || rows.some(r => String(r.id) !== String(cur.id) && R.norm(rowName(r)) === R.norm(rowName(cur)));
  const codesNow = [cur.cost_code, cur.sub_code].filter(Boolean).join(' / ');
  if (!('cost_code' in fields) && codesNow && (twin || !txt(cur.description).trim())) ident.push(P.row('codes', 'Cost / Sub code', codesNow));
  if (!('vendor' in fields) && txt(cur.vendor).trim() && twin) ident.push(P.row('vendor', 'Vendor', cur.vendor));
  card.blocks.push({ heading: name, rows: [P.row('job', 'Job', R.jobLabel(job))].concat(ident, fieldRows(fields, cur)) });
  // A new cost code moves the row's files between the job's cost-code folders
  // (the sheet's save does it, api/procurement.js refileAfter).
  const codeMoves = 'cost_code' in fields && ck(fields.cost_code) !== ck(cur.cost_code);
  const files = codeMoves ? await attachedFiles(b.sql, b.co, cur.id, cur.project_id) : 0;
  if (codeMoves && files !== 0) P.section(card, 'also', 'Also', [refileText(files, txt(cur.cost_code), txt(fields.cost_code))]);
  if (!(codeMoves && files !== 0)) card.notes.push('Only these cells change.');
  card.notes.push(STALE_NOTE);
  P.section(card, 'afterwards', 'Afterwards', [EDIT_UNDO]);
  const expect = {};
  for (const k of Object.keys(fields)) expect[k] = cur[k] == null ? null : cur[k];
  return {
    kind, verb: 'edit', division: DIVISION, record: name, card,
    items: [{
      kind, division: DIVISION, recordId: String(cur.id), basePrint: rowPrint(cur), before: C.clone(cur), after: Object.assign({}, C.clone(cur), fields),
      request: {
        call: { handler: 'procurement', method: 'PATCH', query: { division: DIVISION, id: String(cur.id) }, body: { fields, expect } },
        projectId: String(cur.project_id), jobLabel: R.jobLabel(job),
      },
    }],
  };
}

async function buildDelete(b, input, preset) {
  const kind = 'procurement.delete';
  const P = C.preview();
  const bad = divisionProblem(input || {});
  if (bad) return { refused: bad, kind, division: (input && input.division) || null };
  const pol = editPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let job, cur;
  if (preset) ({ job, row: cur } = preset);
  else {
    const loc = await locateRow(b, input);
    if (!loc.row) return withKind(loc.out, kind);
    job = loc.job; cur = loc.row;
  }
  const name = rowName(cur);
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Delete a Procurement row · ${R.jobLabel(job)}`, record: name,
    summary: `${R.jobLabel(job)} \u00b7 ${rowLabel(cur)}` });
  card.blocks.push({ heading: name, rows: await rowBlock(b, job, cur) });
  const stays = [];
  if (cur.po_id) stays.push(`The purchase order ${await poNumberOf(b, cur.po_id)} and its deliveries`);
  // Its files only where it has any (a count that could not be read says "if any").
  const files = await attachedFiles(b.sql, b.co, cur.id, cur.project_id);
  if (files !== 0) {
    stays.push(files == null ? 'Files attached to the row, if any, stay in Documents'
      : files === 1 ? 'The file attached to the row stays in Documents' : `The ${files} files attached to the row stay in Documents`);
  }
  P.section(card, 'stays', 'Stays', stays);
  P.section(card, 'afterwards', 'Afterwards', [
    'Undo (level 2 and up, for 24 hours while no one changes it) brings the row back as it was',
    cur.bid_item_id ? 'It comes back only while its bid line is still on the job\'s bid' : null,
  ]);
  card.confirm = { label: 'Delete', typed: name, prompt: `Type ${name} to delete` };
  return {
    kind, verb: 'delete', division: DIVISION, record: name, card,
    items: [{
      kind, division: DIVISION, recordId: String(cur.id), basePrint: rowPrint(cur), before: C.clone(cur), after: null,
      request: {
        call: { handler: 'procurement', method: 'DELETE', query: { division: DIVISION, id: String(cur.id), expect_version: String(cur.version) }, body: {} },
        projectId: String(cur.project_id), jobLabel: R.jobLabel(job), confirmText: name,
      },
    }],
  };
}

/** The delete's Undo: the same row back, through the sheet's own restore (Send to Procurement's "removed earlier"). */
async function buildRestore(b, row, job) {
  const kind = 'procurement.restore';
  const P = C.preview();
  const pol = editPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const name = rowName(row);
  const label = job ? R.jobLabel(job) : await b.jobName(DIVISION, row.project_id);
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Bring back a Procurement row · ${label}`, record: name,
    summary: `${label} \u00b7 ${rowLabel(row)}` });
  card.blocks.push({ heading: name, rows: await rowBlock(b, job || { id: row.project_id, name: label }, row) });
  card.notes.push('The same row comes back, with everything that was typed on it.');
  if (row.bid_item_id) card.notes.push('It is refused if its bid line has left the job\'s bid since.');
  // Brought back, its files are filed in its code's folder again (the sheet's
  // restore, api/procurement.js refileAfter restored).
  const lines = await bidLinesOf(b.sql, b.co, row.project_id);
  const code = liveCodes(row, lines || []).cost_code;
  if (ck(code)) {
    const n = await attachedFiles(b.sql, b.co, row.id, row.project_id);
    if (n !== 0) {
      const files = n == null ? 'Files attached to the row, if any,' : n === 1 ? 'The file attached to the row' : `The ${n} files attached to the row`;
      P.section(card, 'also', 'Also', [`${files} ${n === 1 ? 'is' : 'are'} filed in its ${code} folder in the job's Documents again (the folder is made if it is missing)`
        + (ck(code) !== ck(row.cost_code) && ck(row.cost_code) ? `, and ${n === 1 ? 'leaves' : 'leave'} the ${row.cost_code} folder unless another row there has ${n === 1 ? 'it' : 'them'} too` : '')]);
    }
  }
  return {
    kind, verb: 'restore', division: DIVISION, record: name, card,
    items: [{
      kind, division: DIVISION, recordId: String(row.id), basePrint: rowPrint(row), before: C.clone(row), after: null,
      request: {
        call: { handler: 'procurement', method: 'POST', query: { division: DIVISION, action: 'send' },
          body: { project_id: String(row.project_id), restore_ids: [String(row.id)] } },
        projectId: String(row.project_id), jobLabel: label,
      },
    }],
  };
}

// ── "Create PO from selected" ───────────────────────────────────────────────

const lcText = v => txt(v).trim().toLowerCase().replace(/\s+/g, ' ');

/** Every pair of codes the order books job `pid` under, each once (the sheet's poCodesOn). */
function poCodesOn(po, pid) {
  const out = [];
  for (const j of poSync.jobEntriesOn(po, pid)) {
    if (!out.some(o => lcText(o.cost_code) === lcText(j.cost_code) && lcText(o.sub_code) === lcText(j.sub_code))) out.push(j);
  }
  return out;
}

/**
 * Is the order linked from a row of the job under these codes, and so that
 * row's, not the other rows' (the sheet's linkedUnder)? An order booking the
 * job under several sub codes is each code's.
 */
function linkedUnder(po, pid, codes, ctx) {
  const linking = (ctx.rows || []).filter(r => r && r.po_id && !r.deleted_at && String(r.po_id) === String(po.id)
    && String(r.project_id || '') === pid);
  if (!linking.length) return false;
  const on = poCodesOn(po, pid);
  if (on.length <= 1) return true;
  const keyOf = c => ck(c.cost_code) + '\u0000' + ck(c.sub_code);
  const theirs = new Set(on.map(keyOf));
  const mine = codes.cc + '\u0000' + codes.sc;
  return linking.some(r => { const rk = keyOf(liveCodes(r, ctx.lines)); return rk === mine || !theirs.has(rk); });
}

/**
 * Is the row on an order now? The sheet's effectivePO: linked (to an order
 * still on its job), or matched by its LIVE codes (its bid line's) to one
 * order on the job with a vendor it takes. ctx = { lines, rows } (the job's
 * bid lines and its live rows).
 */
function onOrder(row, list, ctx) {
  const pid = String(row.project_id || '');
  if (row.po_id) {
    const po = list.find(o => o && String(o.id) === String(row.po_id));
    if (!po) return { kind: 'removed' };
    if (pid && !poSync.jobEntriesOn(po, pid).length) return { kind: 'moved', po };
    return { kind: 'linked', po };
  }
  if (row.po_auto === false) return { kind: 'nopo' };
  const live = liveCodes(row, ctx.lines);
  const codes = { cc: ck(live.cost_code), sc: ck(live.sub_code) };
  // No codes match no order; nor does a row with a cost code alone and no bid
  // line (a section's "+ Add Row": a cost code names no material).
  if (!codes.cc && !codes.sc) return { kind: 'none' };
  if (!live.line && !codes.sc) return { kind: 'none' };
  const vendorOk = o => !lcText(row.vendor) || !lcText(o.supplier) || lcText(row.vendor) === lcText(o.supplier);
  const cands = list.filter(o => o && poCodesOn(o, pid).some(j => ck(j.cost_code) === codes.cc && ck(j.sub_code) === codes.sc)
    && !linkedUnder(o, pid, codes, ctx) && vendorOk(o));
  if (cands.length === 1) return { kind: 'auto', po: cands[0] };
  if (cands.length > 1) return { kind: 'multiple' };
  return { kind: 'none' };
}

/** The page's poTitle: one row's material, several rows of one material, else the vendor's materials. */
function poTitle(g, vendor) {
  const one = g.rows.length === 1 ? g.rows[0] : null;
  const own = r => txt(r.description).trim();
  if (one && (own(one) || g.sub_code || g.cost_code)) return own(one) || g.sub_code || g.cost_code;
  const names = g.rows.map(own);
  if (names.length > 1 && names[0] && names.every(n => n.toLowerCase() === names[0].toLowerCase())) return names[0];
  return vendor ? `${vendor} materials` : (g.sub_code || g.cost_code || 'Materials');
}

/** A choice the user typed: one whose words are all in what they typed (a button sends its value). */
function typedChoice(b, choices) {
  return choices.find(c => R.norm(c.value) && b.typed.some(t => R.norm(t) === R.norm(c.value))) || null;
}

/**
 * What the order is fingerprinted on: the rows' identity, seed and liveness,
 * and the codes they book to now (their bid line's), which code the order
 * (their PO link is the link PATCH's own expect).
 */
function seedPrint(rows, lines) {
  return C.printOf(rows.map(r => {
    if (!r) return null;
    const live = liveCodes(r, lines);
    return { id: r.id, project_id: r.project_id, description: r.description, vendor: r.vendor,
      cost_code: r.cost_code, sub_code: r.sub_code, live_cost: live.cost_code, live_sub: live.sub_code, quote_number: r.quote_number, live: !r.deleted_at };
  }));
}

async function buildFromProcurement(b, input) {
  const kind = 'po.create.from-procurement';
  const P = C.preview();
  const bad = divisionProblem(input);
  if (bad) return { refused: bad, kind, division: input.division || null };
  const pol = fromProcurementPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const j = await jobOf(b, input);
  if (!j.job) return withKind(j.out, kind);
  const job = j.job;
  const all = await jobRows(b.ctx, job.id);
  if (all.error) return { error: all.error };
  const live = all.rows.filter(r => !r.deleted_at);
  // The codes each row books to are its bid line's, as the sheet shows them.
  const lines = await bidLinesOf(b.sql, b.co, job.id);
  if (!lines) return { error: `The bid of ${R.jobLabel(job)} could not be read just now, so its rows' codes are not known. Try again.` };
  // The rows: each named by its material, or all of one vendor's.
  let rows = [];
  const names = Array.isArray(input.rows) ? input.rows.filter(x => txt(x).trim()) : [];
  if (names.length) {
    for (const n of names) {
      const m = matchRow(live, n);
      if (!m.row || (!b.inTyped(n) && !b.inTyped(rowName(m.row)) && !b.inTyped(rowLabel(m.row)))) {
        const choices = (m.row ? [m.row] : (m.choices && m.choices.length ? m.choices : live)).slice(0, R.MAX_CHOICES)
          .map(r => ({ label: rowLabel(r), value: rowLabel(r) }));
        return withKind(P.needs('rows', `Which row of ${R.jobLabel(job)} is "${txt(n).slice(0, 60)}"?`, choices), kind);
      }
      if (!rows.includes(m.row)) rows.push(m.row);
    }
  } else if (txt(input.vendor).trim()) {
    const v = txt(input.vendor).trim();
    if (!b.inTyped(v)) return { error: `The vendor "${v.slice(0, 60)}" is not in what the user typed.` };
    rows = live.filter(r => R.norm(r.vendor) === R.norm(v));
    if (!rows.length) return { error: `No row of ${R.jobLabel(job)} has the vendor ${v}.` };
  } else {
    return withKind(P.needs('rows', `Which rows of ${R.jobLabel(job)} go on the order? Name them by their material, or say all of one vendor's rows.`, []), kind);
  }
  if (rows.length > 25) return { error: 'A card can link at most 25 rows. Name fewer rows.' };

  const l = await b.list(DIVISION);
  if (l.error) return { error: l.error };
  // Rows already on an order: asked, never done quietly (the page's question).
  const eps = new Map(rows.map(r => [r.id, onOrder(r, l.list, { lines, rows: live })]));
  const onPO = rows.filter(r => ['linked', 'auto', 'multiple'].includes(eps.get(r.id).kind));
  if (onPO.length) {
    const free = rows.filter(r => !onPO.includes(r));
    const choices = [];
    if (free.length) choices.push({ label: `Only the ${C.plural(free.length, 'row', 'rows')} with no PO`, value: 'Only the rows with no PO' });
    choices.push({ label: `Create a new PO anyway, for all ${C.plural(rows.length, 'row', 'rows')}`, value: 'Create a new PO anyway' });
    const pick = typedChoice(b, choices);
    if (!pick) {
      const nums = [...new Set(onPO.map(r => { const e = eps.get(r.id); return e.po ? txt(e.po.po_number) || '(no number)' : 'several orders'; }))];
      return withKind(P.needs('on_po', `${onPO.length} of the ${C.plural(rows.length, 'row', 'rows')} ${onPO.length === 1 ? 'is' : 'are'} already on ${nums.slice(0, 4).join(', ')}${nums.length > 4 ? ` and ${nums.length - 4} more` : ''}. A second PO for ${onPO.length === 1 ? 'it' : 'them'} is a duplicate order. Which rows go on the new one?`, choices), kind);
    }
    if (pick.value === 'Only the rows with no PO') rows = free;
  }
  // One vendor (the page refuses mixed vendors, and a mix of set and blank).
  const vendors = [...new Map(rows.filter(r => txt(r.vendor).trim()).map(r => [txt(r.vendor).trim().toLowerCase(), txt(r.vendor).trim()])).values()];
  if (vendors.length > 1) {
    return { refused: `The rows have ${vendors.length} different vendors (${vendors.slice(0, 3).join(', ')}${vendors.length > 3 ? '...' : ''}). A PO has one supplier: name one vendor's rows.`, kind, division: DIVISION };
  }
  if (vendors.length === 1 && rows.some(r => !txt(r.vendor).trim())) {
    return { refused: `Some of the rows have no vendor yet. Set it to ${vendors[0]} (or leave every row blank) first.`, kind, division: DIVISION };
  }
  const vendor = vendors[0] || '';
  // By sub code: one code is the order's own; several are asked.
  const groups = new Map();
  for (const r of rows) {
    const c = liveCodes(r, lines);
    const key = `${ck(c.cost_code)}||${ck(c.sub_code)}`;
    if (!groups.has(key)) groups.set(key, { project_id: String(job.id), cost_code: c.cost_code, sub_code: c.sub_code, rows: [] });
    groups.get(key).rows.push(r);
  }
  let plan = [...groups.values()];
  const top = plan.slice().sort((a, c) => c.rows.length - a.rows.length)[0];
  let splits = [];
  if (plan.length > 1) {
    const name = [top.cost_code, top.sub_code].filter(Boolean).join(' / ') || 'no code';
    const choices = [
      { label: `One PO, each sub code charged separately (recommended): a row for each of the ${plan.length} sub codes`, value: 'Each sub code charged separately' },
      { label: `One PO for all, coded to ${name}`, value: `One PO coded to ${name}` },
    ];
    const pick = typedChoice(b, choices);
    if (!pick) {
      return withKind(P.needs('split', `The ${C.plural(rows.length, 'row', 'rows')} span ${plan.length} sub codes on ${R.jobLabel(job)}. How should the order be coded? (One PO per sub code is made one card at a time: name each code's rows in turn.)`, choices), kind);
    }
    if (pick === choices[0]) splits = plan.filter(g => g !== top).map(g => ({ id: store.newRecordId(), project_id: g.project_id, cost_code: g.cost_code, sub_code: g.sub_code }));
  }
  const g = { rows, cost_code: top.cost_code, sub_code: top.sub_code };
  const quotes = [...new Set(rows.map(r => txt(r.quote_number).trim()).filter(Boolean))];
  const orderId = await freshOrderId(b, l.list);
  if (!orderId) return { error: 'A new order id could not be made just now. Try again.' };
  const order = {
    id: orderId, po_number: '', title: poTitle(g, vendor), supplier: vendor, status: 'pending', date_created: b.today,
    project_id: String(job.id), cost_code: top.cost_code, sub_code: top.sub_code,
    notes: quotes.length === 1 ? `Quote ${quotes[0]}` : '', origin: 'mathis', created_at: new Date().toISOString(),
    created_by: b.username || '', lines: [],
  };
  if (splits.length) order.splits = splits;

  const card = P.baseCard(b, { kind, division: DIVISION, title: `Create purchase order from Procurement · ${R.jobLabel(job)}`,
    record: 'the new order', summary: `${R.jobLabel(job)} \u00b7 ${vendor || 'no vendor'} \u00b7 ${order.title}` });
  const head = [
    P.row('po_number', 'PO #', 'Assigned on confirm', { badge: 'new' }),
    P.row('job', 'Job', R.jobLabel(job)),
  ];
  const codes = [order.cost_code, order.sub_code].filter(Boolean).join(' / ');
  if (codes) head.push(P.row('codes', 'Cost / Sub code', codes));
  head.push(P.row('supplier', 'Vendor', vendor || 'None'));
  head.push(P.row('title', 'Description', order.title));
  head.push(P.row('status', 'Status', 'Pending'));
  if (order.notes) head.push(P.row('notes', 'Notes', order.notes));
  for (const s of splits) head.push(P.row('split', 'Also books to', `${R.jobLabel(job)} under ${[s.cost_code, s.sub_code].filter(Boolean).join(' / ') || 'no code'}`));
  card.blocks.push({ heading: 'Purchase order', rows: head });
  const linkRows = [];
  for (const r of rows) {
    const e = eps.get(r.id);
    const now = e.kind === 'linked' || e.kind === 'auto' ? `now on ${txt(e.po.po_number) || 'an order'}` : e.kind === 'multiple' ? 'now matches several orders'
      : e.kind === 'removed' ? 'on no PO now (its order was deleted)' : e.kind === 'moved' ? `on no PO now (${txt(e.po.po_number) || 'its order'} moved to another job)` : 'on no PO now';
    linkRows.push(P.row('row', rowName(r), `${r.quantity != null ? `${R.qtyText(r.quantity)}${r.unit ? ' ' + r.unit : ''} \u00b7 ` : ''}${now}`));
  }
  card.blocks.push({ heading: `Rows linked to it (${rows.length})`, rows: linkRows });
  P.section(card, 'race', 'If someone links a row first', [
    'A row someone puts on another order before you confirm stays on that order, and is listed when this is done',
  ]);
  P.section(card, 'afterwards', 'Afterwards', [
    'The number is the next free Turf number when you confirm, skipping retired numbers',
    'Undo (level 3 and up, for 24 hours while no one changes the order or the rows) takes the rows off it and deletes it',
  ]);
  const decided = {};
  rows.forEach(r => { decided[r.id] = { po_id: r.po_id == null || r.po_id === '' ? null : String(r.po_id), po_auto: r.po_auto !== false }; });
  return {
    kind, verb: 'create', division: DIVISION, record: 'the new order', card,
    items: [{
      kind, division: DIVISION, recordId: orderId, basePrint: seedPrint(rows, lines), before: { rows: C.clone(rows) }, after: { order },
      request: { order, rowIds: rows.map(r => String(r.id)), decided, projectId: String(job.id), jobLabel: R.jobLabel(job) },
    }],
  };
}

async function freshOrderId(b, list) {
  const taken = new Set(list.map(o => String(o && o.id)));
  for (let tries = 0; tries < 5; tries++) {
    const cand = store.newRecordId();
    if (taken.has(cand)) continue;
    const tomb = await poSync.readTombstones(b.sql, b.co, [{ kind: poSync.TOMB_PO, scope: DIVISION, record_id: cand }]);
    if (!tomb.size) return cand;
  }
  return null;
}

const UNDO_PROJECTION = { fields: poSync.HEADER_KEYS, lines: 'raised' };

/** The order's Undo card: the linked rows set back, then the order deleted (typed number). */
async function buildFromProcurementUndo(b, row, item, current) {
  const kind = 'po.from-procurement.undo';
  const P = C.preview();
  const pol = fromProcurementUndoPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const { order, rows } = current;
  const num = txt(order.po_number) || 'the order';
  const label = item.request.jobLabel || await b.jobName(DIVISION, order.project_id);
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Take the rows off ${num} and delete it · Turf Management`, record: num,
    summary: `${num} \u00b7 ${label} \u00b7 ${order.supplier || 'no vendor'}` });
  card.blocks.push({ heading: num, rows: [P.row('po_number', 'PO #', num), P.row('job', 'Job', label), P.row('title', 'Description', txt(order.title))] });
  card.blocks.push({ heading: `Rows taken off it (${rows.length})`, rows: rows.map(r => {
    const was = (item.request.decided || {})[r.id] || {};
    return P.row('row', rowName(r), was.po_id ? 'back to the order it was on' : was.po_auto === false ? 'back to No PO' : 'back to no PO');
  }) });
  P.section(card, 'afterwards', 'Afterwards', [`${num} is deleted and retired: it is not given to a new order`, 'A level 3 user can restore the order from its saved copy']);
  card.confirm = { label: 'Delete', typed: num, prompt: `Type ${num} to delete` };
  const print = C.printOf({ order: poSync.orderFingerprint(order, UNDO_PROJECTION), rows: rows.map(r => ({ id: r.id, po: r.po_id, d: Boolean(r.deleted_at) })) });
  return {
    kind, verb: 'delete', division: DIVISION, record: num, card,
    items: [{
      kind, division: DIVISION, recordId: String(order.id), basePrint: print, before: { order: C.clone(order), rows: C.clone(rows) }, after: null,
      request: { orderId: String(order.id), rowIds: rows.map(r => String(r.id)), back: item.request.decided || {}, projectId: item.request.projectId,
        jobLabel: label, confirmText: num, orderPrint: poSync.orderFingerprint(order, UNDO_PROJECTION) },
    }],
  };
}

// ── Execution ───────────────────────────────────────────────────────────────

const GONE = { 'procurement.row.edit': 'The row was deleted since this card was made. Nothing was changed.' };

function rowMatches(r, fields) {
  for (const [k, v] of Object.entries(fields || {})) {
    const a = r[k] == null ? '' : r[k];
    const c = v == null ? '' : v;
    if (k === 'quantity' || k === 'lead_time_days' ? (a === '' ? c !== '' : Number(a) !== Number(c)) : txt(a) !== txt(c)) return false;
  }
  return true;
}

const rowKinds = {
  'procurement.row.create': {
    async preflight(ctx, row, item) {
      const r = await readRow(ctx, item.request.projectId, item.record_id);
      if (r.error) return r;
      if (r.row || r.other) return { stale: true, why: 'A row with this card\'s id is already on the sheet. Nothing was changed.' };
      return { ok: true, current: null };
    },
    async run(ctx, row, item) {
      const call = item.request.call;
      const a = await invoke(call.handler, { method: call.method, query: call.query, body: call.body, authorization: ctx.authorization });
      if (a.status === 201 || a.status === 200) {
        const after = a.body && a.body.item;
        return { outcome: 'landed', answer: a, after, afterPrint: rowPrint(after), message: `Added ${rowName(after)} to ${item.request.jobLabel}'s Procurement sheet.` };
      }
      if (a.status === 409) {
        const r = await rowDirect(ctx.sql, row.company_code, item.record_id);
        if (r && !r.deleted_at) return { outcome: 'landed', answer: a, after: shapeRow(r), afterPrint: rowPrint(r), message: `Added ${rowName(r)} to ${item.request.jobLabel}'s Procurement sheet.` };
      }
      return failure(a);
    },
    async landed(sql, row, item) {
      const r = await rowDirect(sql, row.company_code, item.record_id);
      if (!r || r.deleted_at) return { landed: false };
      return { landed: true, after: shapeRow(r), afterPrint: rowPrint(r), message: `Added ${rowName(r)} to ${item.request.jobLabel}'s Procurement sheet.` };
    },
  },
  'procurement.row.edit': {
    async preflight(ctx, row, item) {
      const r = await readRow(ctx, item.request.projectId, item.record_id);
      if (r.error) return r;
      if (!r.row) return { stale: true, why: GONE[row.kind] };
      if (rowPrint(r.row) !== item.base_print) return { stale: true };
      return { ok: true, current: r.row };
    },
    async run(ctx, row, item) {
      const call = item.request.call;
      const a = await invoke(call.handler, { method: call.method, query: call.query, body: call.body, authorization: ctx.authorization });
      if (a.status === 200 && a.body && a.body.item) {
        return { outcome: 'landed', answer: a, after: a.body.item, afterPrint: rowPrint(a.body.item),
          message: `Changed ${rowName(item.before)} on ${item.request.jobLabel}'s Procurement sheet.` };
      }
      if (a.status === 409 && a.body && a.body.error === 'conflict') return { outcome: 'stale', answer: a };
      if (a.status === 404) return { outcome: 'stale', answer: a, why: GONE[row.kind] };
      return failure(a);
    },
    async landed(sql, row, item) {
      const r = await rowDirect(sql, row.company_code, item.record_id);
      const fields = (item.request.call.body || {}).fields || {};
      if (!r || r.deleted_at || !rowMatches(shapeRow(r), fields)) return { landed: false };
      return { landed: true, after: shapeRow(r), afterPrint: rowPrint(r), message: `Changed ${rowName(item.before)} on ${item.request.jobLabel}'s Procurement sheet.` };
    },
  },
  'procurement.delete': {
    async preflight(ctx, row, item) {
      const r = await readRow(ctx, item.request.projectId, item.record_id);
      if (r.error) return r;
      if (!r.row) return { gone: true, other: r.other };
      if (rowPrint(r.row) !== item.base_print) return { stale: true };
      return { ok: true, current: r.row };
    },
    async run(ctx, row, item) {
      const call = item.request.call;
      const a = await invoke(call.handler, { method: call.method, query: call.query, body: call.body, authorization: ctx.authorization });
      if (a.status === 200) {
        const r = await rowDirect(ctx.sql, row.company_code, item.record_id);
        return { outcome: 'landed', answer: a, after: r ? shapeRow(r) : null, afterPrint: rowPrint(r),
          message: `Deleted ${rowName(item.before)} from ${item.request.jobLabel}'s Procurement sheet.` };
      }
      if (a.status === 404) return { outcome: 'gone', answer: a };
      if (a.status === 409 && a.body && a.body.error === 'conflict') return { outcome: 'stale', answer: a };
      return failure(a);
    },
    async landed(sql, row, item) {
      const r = await rowDirect(sql, row.company_code, item.record_id);
      if (!r || !r.deleted_at) return { landed: false };
      return { landed: true, after: shapeRow(r), afterPrint: rowPrint(r), message: `Deleted ${rowName(item.before)} from ${item.request.jobLabel}'s Procurement sheet.` };
    },
    goneMessage(row, item) {
      return `${rowName(item.before)} was already deleted from ${item.request.jobLabel}'s Procurement sheet. Nothing more was deleted.`;
    },
  },
  'procurement.restore': {
    async preflight(ctx, row, item) {
      const r = await readRow(ctx, item.request.projectId, item.record_id, { deleted: true });
      if (r.error) return r;
      if (!r.row) return { stale: true, why: r.other ? `${rowName(item.before)} is on the sheet again, so there is nothing to bring back.` : 'That row is not on the sheet any more.' };
      if (rowPrint(r.row) !== item.base_print) return { stale: true };
      return { ok: true, current: r.row };
    },
    async run(ctx, row, item) {
      const call = item.request.call;
      const a = await invoke(call.handler, { method: call.method, query: call.query, body: call.body, authorization: ctx.authorization });
      if (a.status === 200 && a.body && Array.isArray(a.body.restored)) {
        const back = a.body.restored.find(x => String(x.id) === String(item.record_id));
        if (!back) return { outcome: 'stale', answer: a, why: `${rowName(item.before)} was not deleted any more, so nothing was brought back.` };
        return { outcome: 'landed', answer: a, after: back, afterPrint: rowPrint(back), message: `Brought ${rowName(back)} back on ${item.request.jobLabel}'s Procurement sheet.` };
      }
      if (a.status === 409 && a.body && a.body.error === 'stale_bid') {
        return { outcome: 'refused', answer: a, message: `${rowName(item.before)}'s bid line is no longer on the job's bid, so the row cannot come back. Nothing was changed.` };
      }
      return failure(a);
    },
    async landed(sql, row, item) {
      const r = await rowDirect(sql, row.company_code, item.record_id);
      if (!r || r.deleted_at || rowPrint(r) === item.base_print) return { landed: false };
      return { landed: true, after: shapeRow(r), afterPrint: rowPrint(r), message: `Brought ${rowName(r)} back on ${item.request.jobLabel}'s Procurement sheet.` };
    },
  },
};

/** A handler's refusal, as an outcome. */
function failure(a) {
  if (a.status >= 500 || !a.status) return { outcome: 'error', answer: a };
  return { outcome: 'refused', answer: a, message: C.answerWords(a.body) };
}

function shapeRow(r) {
  return require('../../../procurement')._test.shape(r);
}

// The order, then the rows: ordered, resumable (Confirm again finds the order
// made and links the rest), with no compensation of the order (the page's).
rowKinds['po.create.from-procurement'] = {
  async preflight(ctx, row, item) {
    const all = await jobRows(ctx, item.request.projectId);
    if (all.error) return all;
    const now = item.request.rowIds.map(id => all.rows.find(r => String(r.id) === id) || null);
    const lines = await bidLinesOf(ctx.sql, row.company_code, item.request.projectId);
    if (!lines) return { error: 'The job\'s bid could not be read.', status: 503 };
    if (seedPrint(now, lines) !== item.base_print) {
      const gone = now.filter(r => !r).length;
      return { stale: true, why: gone ? `${C.plural(gone, 'of the rows was', 'of the rows were')} deleted since this card was made. Nothing was changed.` : null };
    }
    return { ok: true, current: now };
  },
  async run(ctx, row, item) {
    const req = item.request;
    let l = await R.loadList(ctx.authorization, DIVISION);
    if (l.error) return { outcome: l.status === 401 || l.status === 403 ? 'refused' : 'error', message: l.error };
    let order = l.list.find(o => o && String(o.id) === String(req.orderId || item.record_id)) || null;
    let answer = null;
    for (let tries = 0; !order && tries < 4; tries++) {
      const po = C.clone(req.order);
      po.po_number = R.mintNumber(l.list, l.retired);
      answer = await invoke('purchase-orders', { method: 'POST', query: { division: DIVISION }, body: { purchaseOrder: po }, authorization: ctx.authorization,
        mathis: { expectOrder: { projection: null, print: poSync.orderFingerprint(null, null) }, requireUniqueNumber: 'retired' } });
      if (answer.status === 200 && answer.body && answer.body.purchaseOrder) { order = answer.body.purchaseOrder; break; }
      if (answer.status === 409 && answer.body && answer.body.error === 'Changed') {
        l = await R.loadList(ctx.authorization, DIVISION);
        if (l.error) return { outcome: 'error', answer, message: l.error };
        order = l.list.find(o => o && String(o.id) === String(item.record_id)) || null;
        continue;
      }
      if (answer.status >= 500) return { outcome: 'error', answer };
      return { outcome: 'refused', answer, message: `${C.answerWords(answer.body, 'The order was refused.')} No order was made and no row was linked.` };
    }
    if (!order) return { outcome: 'error', answer, message: 'No free order number could be taken just now. Nothing was linked. Confirm again.' };
    const linked = [], left = [];
    const before = new Map((item.before && item.before.rows || []).map(r => [String(r.id), r]));
    for (const id of req.rowIds) {
      const expect = req.decided[id] || { po_id: null, po_auto: true };
      const a = await invoke('procurement', { method: 'PATCH', query: { division: DIVISION, id }, authorization: ctx.authorization,
        body: { fields: { po_id: String(order.id), po_auto: true }, expect } });
      if (a.status === 200) { linked.push(id); continue; }
      const now = a.body && a.body.item;
      if (a.status === 409 && now && String(now.po_id || '') === String(order.id)) { linked.push(id); continue; }
      if (a.status === 409 || a.status === 404) { left.push({ id, po: now ? now.po_id : null, gone: a.status === 404 }); continue; }
      if (a.status >= 500) {
        return { outcome: 'error', answer: a, message: `${order.po_number} was made and ${C.plural(linked.length, 'row was', 'rows were')} linked, but the next link did not finish. Confirm again to link the rest.` };
      }
      left.push({ id, refused: C.answerWords(a.body) });
    }
    return finishFromProcurement(ctx, item, order, linked, left, before, answer);
  },
  async landed(sql, row, item) {
    const { list } = await poSync.readPOBlob(sql, poSync.blobKeyFor(row.company_code, DIVISION));
    const order = list.find(o => o && String(o.id) === String(item.record_id));
    if (!order) return { landed: false };
    const linked = [];
    for (const id of item.request.rowIds) {
      const r = await rowDirect(sql, row.company_code, id);
      if (!r || String(r.po_id || '') !== String(order.id)) return { landed: false };
      linked.push(id);
    }
    const out = await finishFromProcurement({ sql }, item, order, linked, [], new Map((item.before.rows || []).map(r => [String(r.id), r])), null);
    return Object.assign(out, { landed: true });
  },
  async cancelMessage(sql, row, item) {
    const { list } = await poSync.readPOBlob(sql, poSync.blobKeyFor(row.company_code, DIVISION));
    const order = list.find(o => o && String(o.id) === String(item.record_id));
    return order
      ? `Cancelled. ${order.po_number || 'The order'} had been made and stays on the Turf list, with the rows linked so far: delete it on Purchase Orders if it is not wanted.`
      : null;
  },
  doneTouched(row, item, after) {
    return { kind: 'po', divisions: [DIVISION], ids: [String(item.record_id)] };
  },
};

function finishFromProcurement(ctx, item, order, linked, left, before, answer) {
  const name = id => rowName(before.get(String(id)) || { description: id });
  const lines = [];
  if (linked.length) lines.push(`Linked: ${linked.map(name).join(', ')}`);
  for (const x of left) {
    lines.push(x.gone ? `Left off (deleted since): ${name(x.id)}` : x.refused ? `Left off: ${name(x.id)} (${x.refused})`
      : `Left on another order: ${name(x.id)} (someone put it on an order while this was being made)`);
  }
  const num = order.po_number || 'the order';
  const message = `Created ${num} in Turf Management and linked ${C.plural(linked.length, 'row', 'rows')}`
    + (left.length ? `; ${C.plural(left.length, 'row was', 'rows were')} left off. Check ${num}: it may now be for material that is already ordered.` : '.');
  const after = { order, linked, left };
  return { outcome: 'landed', answer, after, afterPrint: fromProcurementPrint(order, linked), message, lines,
    link: { href: `purchase-orders.html?division=${DIVISION}&po=${encodeURIComponent(order.id)}`, label: 'Open in Purchase Orders' } };
}

function fromProcurementPrint(order, linked) {
  return C.printOf({ order: poSync.orderFingerprint(order, UNDO_PROJECTION), linked: linked.slice().sort() });
}

/** The undo of an order raised from rows: preflight every row and the order, then rows back, then the order deleted. */
rowKinds['po.from-procurement.undo'] = {
  async preflight(ctx, row, item) {
    const cur = await fromProcurementNow(ctx, item.request.orderId, item.request.rowIds, item.request.projectId);
    if (cur.error) return cur;
    if (!cur.order) return { gone: true };
    const print = C.printOf({ order: poSync.orderFingerprint(cur.order, UNDO_PROJECTION), rows: cur.rows.map(r => ({ id: r.id, po: r.po_id, d: Boolean(r.deleted_at) })) });
    if (print !== item.base_print) return { stale: true };
    return { ok: true, current: cur };
  },
  async run(ctx, row, item) {
    const req = item.request;
    for (const id of req.rowIds) {
      const back = req.back[id] || { po_id: null, po_auto: true };
      const a = await invoke('procurement', { method: 'PATCH', query: { division: DIVISION, id }, authorization: ctx.authorization,
        body: { fields: { po_id: back.po_id == null ? '' : back.po_id, po_auto: back.po_auto !== false }, expect: { po_id: req.orderId } } });
      if (a.status === 200) continue;
      const now = a.body && a.body.item;
      if (a.status === 409 && now && String(now.po_id || '') === String(back.po_id || '')) continue;
      if (a.status === 409 || a.status === 404) return { outcome: 'stale', answer: a, why: `A row on ${req.confirmText} changed since. The rows set back so far stay so; the order was not deleted.` };
      return failure(a);
    }
    const a = await invoke('purchase-orders', { method: 'DELETE', query: { division: DIVISION, id: req.orderId }, authorization: ctx.authorization,
      mathis: { expectOrder: { projection: UNDO_PROJECTION, print: req.orderPrint } } });
    if (a.status === 200) return { outcome: 'landed', answer: a, after: null, afterPrint: null, message: `Took the rows off ${req.confirmText} and deleted it.` };
    if (a.status === 409) return { outcome: 'stale', answer: a, why: `${req.confirmText} changed since. Its rows were set back; the order was not deleted.` };
    return failure(a);
  },
  async landed(sql, row, item) {
    const { list } = await poSync.readPOBlob(sql, poSync.blobKeyFor(row.company_code, DIVISION));
    if (list.some(o => o && String(o.id) === String(item.request.orderId))) return { landed: false };
    return { landed: true, after: null, afterPrint: null, message: `Took the rows off ${item.request.confirmText} and deleted it.` };
  },
  goneMessage(row, item) { return `${item.request.confirmText} was already deleted. Nothing more was changed.`; },
  doneTouched(row, item) { return { kind: 'po', divisions: [DIVISION], ids: [String(item.request.orderId)] }; },
};

async function fromProcurementNow(ctx, orderId, rowIds, projectId) {
  const l = await R.loadList(ctx.authorization, DIVISION);
  if (l.error) return { error: l.error, status: l.status };
  const order = l.list.find(o => o && String(o.id) === String(orderId)) || null;
  const all = await jobRows(ctx, projectId, { deleted: true });
  if (all.error) return all;
  const rows = rowIds.map(id => all.rows.find(r => String(r.id) === String(id)) || { id, po_id: null, deleted_at: 'gone' });
  return { order, rows };
}

// ── Undo ────────────────────────────────────────────────────────────────────

/** Which kind undoes this card's change (null: none), and who may run it. */
const INVERSE = {
  'procurement.row.create': () => 'procurement.delete',
  'procurement.row.edit': () => 'procurement.row.edit',
  'procurement.delete': () => 'procurement.restore',
  'procurement.restore': () => 'procurement.delete',
  'po.create.from-procurement': () => 'po.from-procurement.undo',
  'po.from-procurement.undo': () => null,
};

const NO_UNDO_AT_LEVEL = {
  'po.from-procurement.undo': 'Undo is not available at your level. An admin or level 3 can delete the order.',
};

/** Is the record still as the change left it? { ok, current, job } | { reason }. */
async function undoCheck(ctx, row, item) {
  const rec = (row.card && row.card.record) || 'It';
  if (row.kind === 'po.create.from-procurement') {
    const after = item.after || {};
    const linked = Array.isArray(after.linked) ? after.linked : [];
    if (!after.order) return { reason: 'There is nothing to undo on this card.' };
    const cur = await fromProcurementNow(ctx, after.order.id, linked, item.request.projectId);
    if (cur.error) return { reason: cur.error, status: 503 };
    if (!cur.order) return { reason: `${after.order.po_number || 'The order'} is not on the list any more, so there is nothing to undo.` };
    if (fromProcurementPrint(cur.order, cur.rows.filter(r => String(r.po_id || '') === String(cur.order.id) && !r.deleted_at).map(r => String(r.id))) !== item.after_print
      || cur.rows.some(r => r.deleted_at || String(r.po_id || '') !== String(cur.order.id))) {
      return { reason: `${cur.order.po_number || 'The order'} or its rows changed since, so Undo is no longer offered. Ask for the change you want instead.` };
    }
    return { ok: true, current: cur };
  }
  const deleted = row.kind === 'procurement.delete';
  const r = await readRow(ctx, item.request.projectId, item.record_id, { deleted });
  if (r.error) return { reason: r.error, status: 503 };
  if (!r.row) {
    return { reason: deleted ? `${rec} is on the sheet again, so there is nothing to undo.` : `${rec} is not on the sheet any more, so there is nothing to undo.` };
  }
  if (rowPrint(r.row) !== item.after_print) return { reason: `${rec} changed since, so Undo is no longer offered. Ask for the change you want instead.` };
  return { ok: true, current: r.row };
}

async function buildUndo(b, row, item, check) {
  const job = { id: item.request.projectId, name: item.request.jobLabel };
  switch (row.kind) {
    case 'procurement.row.create':
    case 'procurement.restore':
      return buildDelete(b, null, { job, row: check.current });
    case 'procurement.delete':
      return buildRestore(b, check.current, job);
    case 'procurement.row.edit': {
      const fields = {};
      for (const k of Object.keys((item.request.call.body || {}).fields || {})) fields[k] = item.before[k] == null ? null : item.before[k];
      return buildRowEdit(b, null, { job, row: check.current, fields });
    }
    case 'po.create.from-procurement':
      return buildFromProcurementUndo(b, row, item, check.current);
    default:
      return { error: 'An undo card could not be made.' };
  }
}

// ── The registry entries ────────────────────────────────────────────────────

const ROWS = ['job', 'description', 'quantity', 'unit', 'sca_status', 'date_needed', 'lead_time_days', 'date_ordered', 'date_delivered',
  'vendor', 'quote_number', 'contact', 'email', 'po', 'codes', 'cost_code', 'sub_code', 'bid_line'];
const SECTIONS = ['stays', 'also', 'afterwards'];
const SEES = { rows: ROWS, sections: SECTIONS };
// Turf level 1 sees the sheet (read-only), as the page shows it; sales has no Procurement.
const ROW_FIELDS = C.cardFields({ level1: SEES, level2: SEES, level3: SEES, admin: SEES, platform: SEES });
const PO_ROWS = ['po_number', 'job', 'codes', 'supplier', 'title', 'status', 'notes', 'split', 'row'];
const PO_SEES = { rows: PO_ROWS, sections: ['race', 'afterwards'] };
// Sales has no Procurement: none of the card (its title and summary name the rows' material and vendor).
const FROM_FIELDS = C.cardFields({ level1: PO_SEES, level2: PO_SEES, level3: PO_SEES, admin: PO_SEES, platform: PO_SEES });

function spec(key, o) {
  return Object.assign({
    key, family: o.family || 'procurement', records: o.records || 'procurement', verb: o.verb, danger: Boolean(o.danger),
    tool: o.tool || null, policy: o.policy || editPolicy, cardFields: o.cardFields || ROW_FIELDS,
    inverse: item => (INVERSE[key] ? INVERSE[key](item) : null),
    noUndoAtLevel: () => NO_UNDO_AT_LEVEL[INVERSE[key] && INVERSE[key]()] || 'Undo is not available at your level.',
    confirmText: o.danger ? (rec => rowName(rec)) : null,
    touched: rowKinds[key].doneTouched || ((row, item) => ({ kind: 'procurement', divisions: [DIVISION], ids: [String(item.record_id)] })),
    undoCheck, buildUndo,
    // G6: several rows on one card (an edit only), and how its lines name one.
    ...(o.multi ? { multi: o.multi } : {}),
    label: item => rowName(item.before || item.after || {}),
  }, rowKinds[key]);
}

const KINDS = {
  'procurement.row.create': spec('procurement.row.create', { verb: 'create', tool: 'propose_procurement_row' }),
  'procurement.row.edit': spec('procurement.row.edit', { verb: 'edit', tool: 'propose_procurement_row_change',
    multi: { max: 25, noun: 'rows', one: 'row', list: 'rows', single: 'row', plural: t => (t === STALE_NOTE ? STALE_NOTE_MANY : t === EDIT_UNDO ? EDIT_UNDO_MANY : t) } }),
  'procurement.delete': spec('procurement.delete', { verb: 'delete', danger: true, tool: 'propose_procurement_row_delete' }),
  'procurement.restore': spec('procurement.restore', { verb: 'restore' }),
  'po.create.from-procurement': spec('po.create.from-procurement', { verb: 'create', family: 'po-from-procurement', records: 'po',
    tool: 'propose_purchase_order_from_procurement', policy: fromProcurementPolicy, cardFields: FROM_FIELDS }),
  'po.from-procurement.undo': spec('po.from-procurement.undo', { verb: 'delete', danger: true, family: 'po-from-procurement', records: 'po',
    policy: fromProcurementUndoPolicy, cardFields: FROM_FIELDS }),
};
KINDS['po.from-procurement.undo'].confirmText = rec => txt(rec && rec.po_number);

const BUILDERS = {
  propose_procurement_row: buildRowCreate,
  propose_procurement_row_change: buildRowChange,
  propose_procurement_row_delete: buildDelete,
  propose_purchase_order_from_procurement: buildFromProcurement,
};

module.exports = {
  DIVISION, TOOLS, KINDS, BUILDERS, SET_KEYS, editPolicy, fromProcurementPolicy, fromProcurementUndoPolicy,
  _test: { matchRow, rowLabel, rowName, onOrder, poTitle, rowPrint, seedPrint, liveCodes, refileText },
};
