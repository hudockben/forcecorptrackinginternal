'use strict';
/**
 * Manage Lists' pick lists and the supplier list (PR 5, G6): the entries a
 * division's page keeps in its lists record (fct_lists for Turf,
 * fct_paving_lists, fct_kiewit_lists, fct_mansio_lists), changed one entry at
 * a time through the page's own endpoint, POST /api/data/<key>
 * (api/lib/list-entries.js), as the confirming login:
 *
 *   list.entry.add / .edit / .delete / .restore   (family 'pick-list')
 *       employees (job class, both rates), equipment (unit cost), cost codes
 *       (description), field types, job classes, infill types; and, in Turf
 *       and Paving only, the Scope of Work (F0: the choices for the Scope of
 *       Work on a job's card, Project Details)
 *   supplier.add / .edit / .delete / .restore / .rename   (family 'supplier')
 *       name, state, address, phone, website; a rename carries the
 *       supplier's contacts, Procurement rows (Turf) and the division's
 *       purchase orders with it (the endpoint's composite)
 *
 * Every write is one operation with `atomic: true` and a `rid` naming the
 * card (mathis.<card id>; any other request a card sends under its own id is
 * mathis.<card id>.<purpose>.<n>: .item.<seq> for a multi card's later
 * records, .back.<seq> for a put-back), so a re-sent request is answered
 * from its receipt and nothing is applied twice. A `set` carries the shown
 * values it changes as `expect`; a `remove` the whole entry as read.
 *
 * Who: level 3, admin and platform in the division, as Manage Lists and the
 * Suppliers tab are (D3: no Mathis supplier add at Turf level 2, though the
 * Procurement sheet adds names there). Every other tier is refused and sees
 * nothing of a card. Renames from chat are suppliers' only (D8): a machine
 * is renamed on the Equipment Rename page, anything else in Manage Lists.
 */

const auth = require('../../auth');
const policy = require('../policy');
const R = require('../resolve');
const JV = require('../../job-version');
const LE = require('../../list-entries');
const SR = require('../../supplier-rename');
const poSync = require('../../po-sync');
const { DIVISION_LISTS_KEY } = require('../../division-lists');
const C = require('./common');

const { txt } = C;
const DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];
// Manage Lists' Scope of Work (F0): the choices for the Scope of Work on a
// job's card (Project Details), which only Turf's and Paving's cards have
// (tracker.html and paving.html _scopeOfWorkOptions). Kiewit Pinetree's and
// Mansio's pages show no such list, so Mathis changes it in neither. Who may
// change it is who may change the rest of Manage Lists (list-entries.js
// LIST_LEVELS, its "Manage Lists" row): level 3, admin and platform. The
// card's Field Type offers Field Types, the Daily Tracking rows' list
// (tracker.html _fieldTypeOptions), in every division that has the box.
const SOW = 'scope_of_work';
const CARD_DIVISIONS = ['turf', 'paving'];
const MANAGE = ['employees', 'equipment', 'cost_codes', 'field_types', SOW, 'job_classes', 'infill_types'];
const SHAPES = LE.LIST_SHAPES;
// Each list as Manage Lists' tab names it: a card's title says which list.
const TITLE = { employees: 'Employees', equipment: 'Equipment', cost_codes: 'Cost Codes', field_types: 'Field Types',
  job_classes: 'Job Classes', infill_types: 'Infill Types', suppliers: 'Suppliers', [SOW]: 'Scope of Work' };
const ONE = { employees: 'employee', equipment: 'machine', cost_codes: 'cost code', field_types: 'field type',
  job_classes: 'job class', infill_types: 'infill type', suppliers: 'supplier', [SOW]: 'scope of work' };
const ENTRY_LABEL = { employees: 'Employee', equipment: 'Machine', cost_codes: 'Cost code', field_types: 'Field type',
  job_classes: 'Job class', infill_types: 'Infill type', suppliers: 'Supplier', [SOW]: 'Scope of work' };
const FIELDS = { employees: ['job_class', 'prevailing_rate', 'non_prevailing_rate'], equipment: ['unit_cost'], cost_codes: ['description'],
  field_types: [], job_classes: [], infill_types: [], suppliers: ['state', 'address', 'phone', 'website'], [SOW]: [] };
const LABEL = { job_class: 'Job class', prevailing_rate: 'Prevailing rate', non_prevailing_rate: 'Non-prevailing rate',
  unit_cost: 'Unit cost', description: 'Description', state: 'State', address: 'Address', phone: 'Phone', website: 'Website' };
const RATES = new Set(['prevailing_rate', 'non_prevailing_rate', 'unit_cost']);
const CLEAR_WORDS = /\b(?:clear|clears|clearing|blank|empty|erase|remove|delete|take\s+(?:off|out)|no\s+longer|unset)\b/i;
const ELSEWHERE = 'Manage Lists and the supplier list are kept for Turf Management, Paving, Kiewit Pinetree and Kiewit Mansio only.';
const MACHINE_RENAME = 'Mathis does not rename machines: a machine is renamed on the Equipment Rename page, which carries the new name to the equipment register and to every record that names the machine.';
// What a rename refusal calls the list's entries ("employees", "cost codes").
const MANY = { employees: 'employees', equipment: 'machines', cost_codes: 'cost codes', field_types: 'field types',
  job_classes: 'job classes', infill_types: 'infill types', suppliers: 'suppliers', [SOW]: 'scopes of work' };
// A scope of work is held by a job card's Scope of Work alone (F0).
const renameElsewhere = list => `Mathis does not rename ${MANY[list] || 'list entries'} from chat: ${list === SOW ? 'jobs keep them by name, on their cards\' Scope of Work'
  : 'daily rows, timesheets, bid lines and jobs keep them by name'}, and only the page renames them knowingly. Rename it in Manage Lists.`;

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const NUM = description => ({ type: ['number', 'string'], maxLength: 20, description });
const DIVISION_PROP = S(40, 'Only when the user named a division: Turf Management, Paving, Kiewit Pinetree or Kiewit Mansio.');
// F0: the list's words name the job cards' two lists after the rest, so the
// lists before read as they did.
const SOW_WORDS = 'field_types is also the choices for a job card\'s Field Type (the job or project field types, the Field Type dropdown on the job card). '
  + 'scope_of_work is Turf\'s and Paving\'s Scope of Work: the choices for a job card\'s Scope of Work, named as the scope of work list, dropdown, choices or options. '
  + 'It is never a job\'s own Project Scope / Description.';
const LIST_PROP = { type: 'string', enum: MANAGE, description: `The Manage Lists list: employees, equipment (machines), cost_codes, field_types, job_classes or infill_types. ${SOW_WORDS}` };
const NAME_THE_LIST = 'Name the list: employees, equipment, cost_codes, field_types, job_classes, infill_types or scope_of_work.';
const LIST_FIELDS_PROPS = {
  job_class: S(120, 'Employees: the job class, as given.'),
  prevailing_rate: NUM('Employees: the prevailing rate, as given.'),
  non_prevailing_rate: NUM('Employees: the non-prevailing rate, as given.'),
  unit_cost: NUM('Equipment: the unit cost, as given.'),
  description: S(200, 'Cost codes: the description, as given.'),
};
const SUP_FIELDS_PROPS = {
  state: S(40, 'The state, as given.'), address: S(300, 'The address, as given.'),
  phone: S(60, 'The phone, as given.'), website: S(300, 'The website, as given.'),
};
const HOMES = DIVISIONS.slice();

const TOOLS = [
  {
    name: 'propose_list_entry',
    kind: 'list.entry.add',
    family: 'pick-list',
    verb: 'create',
    danger: false,
    ledger: 'only:owner',
    homes: HOMES,
    description: 'Prepare a NEW entry on a division\'s Manage Lists list (an employee with job class and rates, a machine with its unit cost, a cost code with its description, a field type, job class or infill type) for the user to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: Object.assign({ division: DIVISION_PROP, list: LIST_PROP, name: S(120, 'The new entry: the person\'s or machine\'s name, the cost code, or the text, as given.') }, LIST_FIELDS_PROPS),
      required: ['list', 'name'],
    }),
  },
  {
    name: 'propose_list_entry_change',
    kind: 'list.entry.edit',
    family: 'pick-list',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    homes: HOMES,
    description: 'Prepare a change to an entry on a division\'s Manage Lists list (an employee\'s job class or rates, a machine\'s unit cost, a cost code\'s description) for the user to confirm. Several entries of one list may take the same change on one card (entries). Renames are not made from chat: pass new_name only when the user asked to rename, and the card says where it is done.',
    oneDescription: 'Prepare a change to an entry on a division\'s Manage Lists list (an employee\'s job class or rates, a machine\'s unit cost, a cost code\'s description) for the user to confirm. Renames are not made from chat: pass new_name only when the user asked to rename, and the card says where it is done.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        division: DIVISION_PROP, list: LIST_PROP,
        entry: S(160, 'The entry, as the user named it, or a choice\'s text from an earlier question.'),
        entries: { type: 'array', maxItems: 25, items: S(160, 'One entry, as named.'), description: 'Several entries of the one list taking the same change (at most 25).' },
        set: { type: 'object', additionalProperties: false, properties: LIST_FIELDS_PROPS },
        clear: { type: 'array', maxItems: 3, items: { type: 'string', enum: ['job_class', 'prevailing_rate', 'non_prevailing_rate', 'unit_cost', 'description'] },
          description: 'Fields the user asked to clear.' },
        new_name: S(160, 'Only when the user asked to rename the entry: what they asked for.'),
      },
      required: ['list', 'entry'],
    }),
  },
  {
    name: 'propose_list_entry_delete',
    kind: 'list.entry.delete',
    family: 'pick-list',
    verb: 'delete',
    danger: true,
    ledger: 'only:owner',
    homes: HOMES,
    description: 'Prepare a DELETE of one entry from a division\'s Manage Lists list. The user must type the entry\'s name (or its cost code) on the card to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { division: DIVISION_PROP, list: LIST_PROP, entry: S(160, 'The entry, as the user named it, or a choice\'s text from an earlier question.') },
      required: ['list', 'entry'],
    }),
  },
  {
    name: 'propose_supplier',
    kind: 'supplier.add',
    family: 'supplier',
    verb: 'create',
    danger: false,
    ledger: 'only:owner',
    homes: HOMES,
    description: 'Prepare a NEW supplier on a division\'s supplier list (the Suppliers tab): its name, and its state, address, phone and website where given, for the user to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: Object.assign({ division: DIVISION_PROP, name: S(160, 'The supplier\'s name, as given.') }, SUP_FIELDS_PROPS),
      required: ['name'],
    }),
  },
  {
    name: 'propose_supplier_change',
    kind: 'supplier.edit',
    family: 'supplier',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    homes: HOMES,
    description: 'Prepare a change to a supplier on a division\'s supplier list (state, address, phone, website) for the user to confirm. A new name is propose_supplier_rename.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        division: DIVISION_PROP, supplier: S(160, 'The supplier, as the user named it, or a choice\'s text from an earlier question.'),
        set: { type: 'object', additionalProperties: false, properties: SUP_FIELDS_PROPS },
        clear: { type: 'array', maxItems: 4, items: { type: 'string', enum: FIELDS.suppliers }, description: 'Fields the user asked to clear.' },
      },
      required: ['supplier'],
    }),
  },
  {
    name: 'propose_supplier_delete',
    kind: 'supplier.delete',
    family: 'supplier',
    verb: 'delete',
    danger: true,
    ledger: 'only:owner',
    homes: HOMES,
    description: 'Prepare a DELETE of a supplier from a division\'s supplier list. Its saved contacts stay. The user must type the supplier\'s name on the card to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { division: DIVISION_PROP, supplier: S(160, 'The supplier, as the user named it, or a choice\'s text from an earlier question.') },
      required: ['supplier'],
    }),
  },
  {
    name: 'propose_supplier_rename',
    kind: 'supplier.rename',
    family: 'supplier',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    homes: HOMES,
    description: 'Prepare a RENAME of a supplier on a division\'s supplier list, for the user to confirm: its contacts, Procurement rows and the division\'s purchase orders move to the new name. Where the new name is already another supplier the card is a merge (red, typed, no Undo). Also finishes a rename that left part of its records under the old name (finish).',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        division: DIVISION_PROP,
        supplier: S(160, 'The supplier as it is named now (the old name), as the user said it.'),
        new_name: S(160, 'The new name, as given.'),
        merge: { type: 'boolean', description: 'The user asked to merge it into a supplier already on the list.' },
        finish: { type: 'boolean', description: 'The user asked to finish a rename that left records under the old name.' },
      },
      required: ['supplier', 'new_name'],
    }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

function levelPolicy(what) {
  return function (authz, division) {
    if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
    if (!DIVISIONS.includes(division)) return { ok: false, tier: 'none', reason: ELSEWHERE };
    if (authz.isPlatformAdmin) return { ok: true, tier: 'platform' };
    const label = policy.divisionLabel(division);
    const l = policy.levelIn(authz, division);
    if (!l || l === 'no_access') return { ok: false, tier: 'none', reason: `You do not have access to ${label}.` };
    if (l === 'sales' || auth.isSalesIn(authz, division)) {
      return { ok: false, tier: 'sales', reason: `${what} changed by level 3 and admin only, so a sales login cannot change ${what === 'Manage Lists is' ? 'it' : 'them'} in ${label}.` };
    }
    if (!['level3', 'admin'].includes(l)) {
      return { ok: false, tier: l, reason: `${what} changed by level 3 and admin only, so Mathis cannot change ${what === 'Manage Lists is' ? 'it' : 'them'} at your level in ${label}.` };
    }
    return { ok: true, tier: l };
  };
}
const listPolicy = levelPolicy('Manage Lists is');
const supplierPolicy = levelPolicy('The suppliers are');
/**
 * The Scope of Work (F0): as the rest of Manage Lists, in Turf and Paving
 * only. In Kiewit Pinetree and Mansio, to a login with access there (at any
 * level), it is said in words that the division has no such list; one
 * without access is told that first, as for every other list.
 */
const noScopeOfWork = d => `${policy.divisionLabel(d)}'s job cards have no Scope of Work, so there is no Scope of Work list to change there.`;
function scopeOfWorkPolicy(authz, division) {
  const p = listPolicy(authz, division);
  if (!DIVISIONS.includes(division) || CARD_DIVISIONS.includes(division) || (!p.ok && p.tier === 'none')) return p;
  return { ok: false, tier: p.tier, reason: noScopeOfWork(division) };
}
/** Who may change `list`: the Scope of Work by its own policy, every other Manage Lists list by listPolicy. */
const policyFor = list => (list === SOW ? scopeOfWorkPolicy : listPolicy);
/** A supplier added (D3): as the rest of the Suppliers tab, and a Turf level 2 is told where it adds one itself. */
const PROCUREMENT_ADD = 'At level 2 a new supplier is added by typing its name on the Procurement sheet.';
function supplierAddPolicy(authz, division) {
  const p = supplierPolicy(authz, division);
  if (!p.ok && p.tier === 'level2' && division === 'turf') {
    return Object.assign({}, p, { reason: `${p.reason} ${PROCUREMENT_ADD}` });
  }
  return p;
}
/**
 * D3, for the turn's words to the model: a login at level 2 in Turf
 * Management is offered no supplier tool (none would pass its policy), so
 * the refusal above, with its pointer to the Procurement sheet, would never
 * be said. Where the supplier family opened on such a login's turn and no
 * supplier add was offered, the model is told it here. '' for anyone else.
 */
function supplierHint(authz) {
  const p = supplierPolicy(authz, 'turf');
  if (p.ok || p.tier !== 'level2') return '';
  return `${p.reason} ${PROCUREMENT_ADD} If the user asks to add a supplier in Turf Management, say so: nothing was changed.`;
}

// ── Reading ─────────────────────────────────────────────────────────────────

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const keyOf = d => DIVISION_LISTS_KEY[d];

/** The division's lists record as stored, unredacted: { value, version }. */
async function readLists(sql, co, key) {
  const r = await JV.readVersioned(sql, `${co}:${key}`);
  return { value: isObj(r.value) ? r.value : {}, version: r.version };
}

/** A list's entries as stored, each with its key, position, and place among those of its key. */
function itemsOf(value, list) {
  const shape = SHAPES[list];
  const arr = isObj(value) && Array.isArray(value[list]) ? value[list] : [];
  const items = arr.map((raw, i) => {
    const norm = LE.normEntry(shape, raw);
    return { raw, norm, key: LE.entryKey(shape, norm), pos: i + 1 };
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

function shownOf(list, norm) {
  const shape = SHAPES[list];
  if (shape.kind === 'strings') return txt(norm);
  if (shape.kind === 'codes') return isObj(norm) ? txt(norm.value) : '';
  return isObj(norm) ? txt(norm.name) : '';
}
const disp = (list, it) => shownOf(list, it.norm).replace(/\s+/g, ' ').trim();
const BLANK_WORD = list => (list === 'suppliers' ? 'SUPPLIER' : 'ENTRY');
/** What a delete card asks to be typed: the name or text, a cost code's value, else ENTRY / SUPPLIER and its position. */
function typedOf(list, it) {
  const d = disp(list, it);
  return d ? C.typeable(d) : `${BLANK_WORD(list)} ${it.pos}`;
}
/** One entry as a card and a choice name it: one of several of a name by its number. */
function labelOf(list, it) {
  const d = disp(list, it);
  if (!d) return `${BLANK_WORD(list)} ${it.pos}`;
  return it.of > 1 ? `${d} #${it.nth}` : d;
}
const matchOf = it => (it.of > 1 ? { key: it.key, nth: it.nth, of: it.of } : it.key);
const tombIdOf = it => (it.of > 1 ? LE.dupRecordId(it.key, it.norm) : it.key);
const recordIdOf = (list, key, nth, of) => `${list}:${key}${of > 1 ? `#${nth}` : ''}`;

/** F: the entry as stored, where it stands among those of its key (and, for an add, its predecessor). */
function printFor(key, list, it, extra) {
  return C.printOf(Object.assign({ key, list, entryKey: it ? it.key : null, nth: it ? it.nth : 0, of: it ? it.of : 0,
    entry: it ? it.raw : null }, extra || {}));
}
/** An add's predecessor as the print holds it: null for the top of the list, a sentinel once it is gone. */
const predState = (items, pred) => (pred === null || pred === undefined ? null : items.some(x => x.key === pred) ? pred : '\u0000gone');
const predOf = (items, it) => (it && it.pos > 1 ? items[it.pos - 2].key : null);

/**
 * The receipt of the card's request, where it is the card's own: written by
 * the card's login (the only one who confirms it) for the operations the
 * card sends. Any other receipt under the rid is not this card's write, so it
 * never settles the card as done, and its request is sent (the endpoint then
 * refuses it as another's).
 */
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
/**
 * A delete's tombstone as Undo found it (PR 5 G8 review): who wrote it, how,
 * when, where the entry stood and what it holds. A later delete of the same
 * name writes the tombstone again, so a put-back whose tombstone no longer
 * prints the same would put back someone else's copy (T3, D5).
 */
function tombPrint(list, t) {
  if (!t) return null;
  const at = t.deleted_at ? new Date(t.deleted_at) : null;
  return C.printOf({ by: t.deleted_by || null, via: t.via || null, at: at && Number.isFinite(at.getTime()) ? at.toISOString() : null,
    parent: t.parent_id === undefined ? null : t.parent_id, entry: LE.normEntry(SHAPES[list], t.snapshot) });
}

/**
 * The page's endpoint call a card makes: one operation, all or nothing
 * (atomic) but for a rename's finish. A merge sends a guard first (mergeGuard).
 */
function callOf(key, op, atomic = true, guards) {
  const ops = (guards || []).concat([op]);
  return { handler: 'data/[key]', method: 'POST', query: { key }, body: Object.assign({ ops }, atomic ? { atomic: true } : {}) };
}
/** The card's own operation: the last one its call sends (any before it are guards). */
const opOf = req => req.call.body.ops[req.call.body.ops.length - 1];
/** The answer to the card's own operation, and to any guard sent before it. */
function resultsOf(req, results) {
  const list = Array.isArray(results) ? results : [];
  const n = req.call.body.ops.length;
  return { r: list[n - 1] || {}, guards: list.slice(0, n - 1) };
}

/** The rid of a card's request (11.3 item 10). */
function ridOf(row, item) {
  const req = (item && item.request) || {};
  if (typeof req.rid === 'string' && req.rid) return req.rid;
  return Number(item && item.seq) > 1 ? `mathis.${row.id}.item.${item.seq}` : `mathis.${row.id}`;
}

// ── Card pieces ─────────────────────────────────────────────────────────────

function valueText(field, v) {
  if (v === undefined || v === null || v === '') return 'Blank';
  if (RATES.has(field)) {
    const n = Number(v);
    return Number.isFinite(n) ? R.money(n) : txt(v);
  }
  return txt(v);
}
const fieldOf = (norm, f) => (isObj(norm) && norm[f] !== undefined && norm[f] !== null ? norm[f] : '');

/** The rows that show an entry whole: its list, its name, and every field it holds. */
function entryRows(list, norm, o) {
  const P = C.preview();
  const name = shownOf(list, norm).replace(/\s+/g, ' ').trim();
  const rows = [];
  if (list === 'suppliers') rows.push(P.row('supplier', 'Supplier', name || 'Blank', o && o.badge ? { badge: o.badge } : {}));
  else {
    rows.push(P.row('list', 'List', TITLE[list]));
    rows.push(P.row('entry', ENTRY_LABEL[list], name || 'Blank', o && o.badge ? { badge: o.badge } : {}));
  }
  for (const f of FIELDS[list]) {
    const v = fieldOf(norm, f);
    if (v === '') continue;
    rows.push(P.row(f, LABEL[f], valueText(f, v)));
  }
  return rows;
}
/** What says which entry a change is about, and the fields it changes (before → after). */
function changeRows(list, it, set) {
  const P = C.preview();
  const rows = list === 'suppliers' ? [P.row('supplier', 'Supplier', disp(list, it) || 'Blank')]
    : [P.row('list', 'List', TITLE[list]), P.row('entry', ENTRY_LABEL[list], labelOf(list, it))];
  for (const f of FIELDS[list]) {
    if (!(f in set)) continue;
    rows.push(P.row(f, LABEL[f], valueText(f, set[f]), { before: valueText(f, fieldOf(it.norm, f)) }));
  }
  return rows;
}

function withKind(out, kind, division) {
  return Object.assign(out || {}, { kind, division: division === undefined ? null : division });
}

function divisionNamed(text) {
  const n = R.norm(text);
  if (!n) return null;
  for (const d of DIVISIONS) if (n === d || n === R.norm(policy.divisionLabel(d))) return d;
  if (/\bturf\b/.test(n)) return 'turf';
  if (/\bpaving\b/.test(n)) return 'paving';
  if (/\bmansio\b/.test(n)) return 'mansio';
  if (/\bpinetree\b|\bkiewit\b/.test(n)) return 'kiewit';
  return null;
}

/**
 * The division the change is for: one the user named, else the only one
 * this login may change, else the only one holding what was named (`has`),
 * else asked.
 */
async function pickDivision(b, input, kind, pol, has) {
  const P = C.preview();
  const said = txt(input.division).trim();
  if (said) {
    const d = divisionNamed(said);
    if (!d) return { out: { refused: ELSEWHERE, kind, division: null } };
    if (P.divisionTyped(b, d) || b.typed.some(t => R.norm(t) === R.norm(policy.divisionLabel(d)))) {
      const p = pol(b.authz, d);
      return p.ok ? { division: d } : { out: { refused: p.reason, kind, division: d } };
    }
  }
  const allowed = DIVISIONS.filter(d => pol(b.authz, d).ok);
  if (!allowed.length) {
    const held = DIVISIONS.find(d => { const l = policy.levelIn(b.authz, d); return l && l !== 'no_access'; });
    return { out: { refused: held ? pol(b.authz, held).reason : 'You do not hold a role in a division with Manage Lists.', kind, division: held || null } };
  }
  if (allowed.length === 1) return { division: allowed[0] };
  if (has) {
    const found = [];
    for (const d of allowed) {
      try { if (await has(d)) found.push(d); } catch (err) { /* asked below */ }
    }
    if (found.length === 1) return { division: found[0] };
  }
  return { out: withKind(P.needs('division', 'Which division\'s lists?', P.divisionChoices(allowed)), kind, '') };
}

/** The entry the user named on `list`: { it } | { out } (a question). */
function locate(b, list, items, ref, division) {
  const P = C.preview();
  const r = C.pickNamed(b, items, ref, {
    names: it => [disp(list, it)].filter(Boolean), label: it => labelOf(list, it), what: ONE[list],
    where: list === 'suppliers' ? `on the supplier list in ${policy.divisionLabel(division)}` : `on ${TITLE[list]} in ${policy.divisionLabel(division)}`,
  });
  if (r.hit) return { it: r.hit };
  return { out: P.needs(list === 'suppliers' ? 'supplier' : 'entry', r.question,
    (r.choices || []).slice(0, R.MAX_CHOICES).map(it => ({ label: labelOf(list, it), value: labelOf(list, it) }))) };
}
/** Does division `d`'s list hold an entry of the name the user gave? (pickDivision's `has`) */
function hasNamed(b, list, ref) {
  const want = LE.foldKey(SHAPES[list], txt(ref).trim());
  if (!want) return null;
  return async d => itemsOf((await readLists(b.sql, b.co, keyOf(d))).value, list).some(it => it.key === want);
}

/**
 * The fields as the user gave them: { value } | { error }. A figure must be
 * one they typed (0 too). An employee's job class is one of the division's
 * Job Classes (`lists`, the record as read), as Manage Lists offers it: its
 * own spelling there, and none that is not on that list.
 */
function typedFields(b, list, src, lists, division) {
  const out = {};
  for (const f of FIELDS[list]) {
    if (!isObj(src) || src[f] === undefined || src[f] === null || src[f] === '') continue;
    const v = src[f];
    if (RATES.has(f)) {
      const n = typeof v === 'number' ? v : Number(String(v).replace(/[$,\s]/g, ''));
      if (!Number.isFinite(n) || n < 0) return { error: `The ${LABEL[f].toLowerCase()} must be a number of 0 or more.` };
      if (!b.numTypedOrDocs(n)) return { error: `Use the figure the user gave for the ${LABEL[f].toLowerCase()}: ${n} is not in what they typed.` };
      out[f] = n;
    } else {
      const s = txt(v).replace(/\s+/g, ' ').trim();
      if (!s) continue;
      if (!b.inTyped(s)) return { error: `Use the user's own words for the ${LABEL[f].toLowerCase()}: "${s.slice(0, 60)}" is not in what they typed.` };
      if (f === 'job_class' && list === 'employees') {
        const hit = itemsOf(lists, 'job_classes').find(c => c.key === LE.foldKey(SHAPES.job_classes, s) && disp('job_classes', c));
        if (!hit) {
          return { error: `"${s.slice(0, 60)}" is not on the Job Classes list in ${policy.divisionLabel(division)}, and Manage Lists gives an employee only a job class from that list. Nothing was prepared: it can be added to Job Classes first, then set.` };
        }
        out[f] = disp('job_classes', hit);
        continue;
      }
      out[f] = f === 'state' ? s.toUpperCase() : s;
    }
  }
  return { value: out };
}
/** The fields a change sets: typed ones, and those the user asked to clear (blank). */
function changeSet(b, list, input, lists, division) {
  const p = typedFields(b, list, input.set || {}, lists, division);
  if (p.error) return p;
  const set = p.value;
  const clear = Array.isArray(input.clear) ? input.clear.filter(k => FIELDS[list].includes(k)) : [];
  if (clear.length && !b.typed.some(t => CLEAR_WORDS.test(t))) return { error: 'Clear a field only when the user asked to clear it.' };
  clear.forEach(k => { if (!(k in set)) set[k] = ''; });
  return { value: set };
}

function newEntryOf(list, name, fields) {
  const shape = SHAPES[list];
  if (shape.kind === 'strings') return name;
  if (shape.kind === 'codes') return Object.assign({ value: name, description: '' }, fields);
  return Object.assign({ name }, fields);
}

const undoLine = (list, what) => `Undo (level 3 and up, for 24 hours while no one changes it) ${what}`;
// F0: where a job card's box offers an added entry. Field Types is also the
// Field Type's on Turf's and Paving's job cards since the 22 December update
// (a page opened before it offered another list until it is opened again).
const SINCE = 'on pages opened since the 22 December update';
function offeredBy(list, d) {
  const where = policy.divisionLabel(d);
  if (list === 'field_types') {
    return [CARD_DIVISIONS.includes(d) ? `Daily Tracking rows in ${where} will offer it, and so will the job cards' Field Type ${SINCE}`
      : `Daily Tracking rows in ${where} will offer it`];
  }
  if (list === SOW) return [`Job cards' Scope of Work in ${where} will offer it`];
  return [];
}
/** …and who keeps a deleted one: '' for the other lists. */
function keptBy(list, d, name) {
  if (list === 'field_types') {
    return CARD_DIVISIONS.includes(d)
      ? `Jobs and Daily Tracking rows whose Field Type is ${name} keep it; job cards ${SINCE} show it as "${name} (not on the list)"`
      : `Daily Tracking rows whose Field Type is ${name} keep it`;
  }
  if (list === SOW) return `Jobs whose Scope of Work is ${name} keep it; their job card shows it as "${name} (not on the list)"`;
  return '';
}

// ── Builders: Manage Lists ──────────────────────────────────────────────────

async function buildAdd(b, input, o) {
  const opts = o || {};
  const supplier = Boolean(opts.supplier);
  const kind = supplier ? 'supplier.add' : 'list.entry.add';
  const list = supplier ? 'suppliers' : txt(input.list);
  const P = C.preview();
  if (!SHAPES[list] || (!supplier && !MANAGE.includes(list))) return { error: NAME_THE_LIST };
  const pick = await pickDivision(b, input, kind, supplier ? supplierAddPolicy : policyFor(list), null);
  if (!pick.division) return pick.out;
  const d = pick.division;
  const name = txt(input.name).replace(/\s+/g, ' ').trim();
  if (!name) return withKind(P.needs('name', `What is the new ${ONE[list]}?`, []), kind, d);
  if (!b.inTyped(name)) return { error: `Use the user's own words for the ${ONE[list]}: "${name.slice(0, 60)}" is not in what they typed.` };
  const key = keyOf(d);
  const read = await readLists(b.sql, b.co, key);
  const f = typedFields(b, list, input, read.value, d);
  if (f.error) return { error: f.error };
  const items = itemsOf(read.value, list);
  const entry = newEntryOf(list, name, f.value);
  const shape = SHAPES[list];
  const newKey = LE.entryKey(shape, LE.normEntry(shape, entry));
  const there = items.filter(it => it.key === newKey);
  if (there.length) {
    return { error: `${labelOf(list, there[0])} is already on the ${supplier ? 'supplier list' : `${TITLE[list]} list`} in ${policy.divisionLabel(d)}. Nothing was prepared.` };
  }
  const pred = items.length ? items[items.length - 1].key : null;
  const card = P.baseCard(b, { kind, division: d, title: supplier ? `Add a supplier · ${name}` : `Add to ${TITLE[list]} · ${name}`, record: name,
    summary: supplier ? name : `${TITLE[list]} \u00b7 ${name}` });
  card.blocks.push({ heading: supplier ? 'New supplier' : `New ${ONE[list]}`, rows: entryRows(list, LE.normEntry(shape, entry), { badge: 'new' }) });
  P.section(card, 'afterwards', 'Afterwards', [
    supplier ? `The Suppliers tab and the Procurement and purchase-order supplier pickers in ${policy.divisionLabel(d)} list it` : `Manage Lists in ${policy.divisionLabel(d)} lists it`,
    ...offeredBy(list, d),
    undoLine(list, 'deletes it again'),
  ]);
  // Put at the end of the list, as the page adds one. The entry it follows
  // now is in the print: gone by the confirm, the card is stale.
  const op = { op: 'add', list, entry };
  return {
    kind, verb: 'create', division: d, record: name, card,
    items: [{ kind, division: d, recordId: recordIdOf(list, newKey, 1, 1), basePrint: printFor(key, list, null, { entryKey: newKey, predecessor: predState(items, pred) }),
      before: null, after: { list, key: newKey, entry, display: name },
      request: { key, list, entryKey: newKey, pred, call: callOf(key, op) } }],
  };
}

async function buildEdit(b, input, preset, o) {
  const opts = o || {};
  const supplier = Boolean(opts.supplier);
  const kind = supplier ? 'supplier.edit' : 'list.entry.edit';
  const P = C.preview();
  let d, list, key, it, set;
  if (preset) {
    ({ division: d, list, key, it, set } = preset);
    const pol = (supplier ? supplierPolicy : policyFor(list))(b.authz, d);
    if (!pol.ok) return { refused: pol.reason, kind, division: d };
  } else {
    list = supplier ? 'suppliers' : txt(input.list);
    if (!SHAPES[list] || (!supplier && !MANAGE.includes(list))) return { error: NAME_THE_LIST };
    // D8: renames from chat are suppliers' only.
    if (!supplier && txt(input.new_name).trim()) return { refused: list === 'equipment' ? MACHINE_RENAME : renameElsewhere(list), kind, division: null };
    const ref = supplier ? input.supplier : input.entry;
    const pick = await pickDivision(b, input, kind, supplier ? supplierPolicy : policyFor(list), hasNamed(b, list, ref));
    if (!pick.division) return pick.out;
    d = pick.division;
    key = keyOf(d);
    if (!FIELDS[list].length) return { refused: renameElsewhere(list), kind, division: d };
    const read = await readLists(b.sql, b.co, key);
    const items = itemsOf(read.value, list);
    const loc = locate(b, list, items, ref, d);
    if (!loc.it) return withKind(loc.out, kind, d);
    it = loc.it;
    if (list === 'equipment' && isObj(it.norm) && it.norm.register === true) return { refused: LE.REGISTER_WORDS, kind, division: d };
    const s = changeSet(b, list, input, read.value, d);
    if (s.error) return { error: s.error };
    set = s.value;
  }
  for (const f of Object.keys(set)) if (LE.sameValue(fieldOf(it.norm, f), set[f])) delete set[f];
  if (!Object.keys(set).length) return { error: `Nothing would change: ${labelOf(list, it)} already holds that.` };
  const name = labelOf(list, it);
  const card = P.baseCard(b, { kind, division: d, title: supplier ? `Change a supplier · ${name}` : `Change ${ONE[list]} · ${name}`, record: name,
    summary: supplier ? name : `${TITLE[list]} \u00b7 ${name}` });
  card.blocks.push({ heading: name, rows: changeRows(list, it, set) });
  if (!supplier && list === 'employees' && ('prevailing_rate' in set || 'non_prevailing_rate' in set)) {
    card.notes.push('Days already priced keep their rates; days priced from now on use the new rate.');
  }
  P.section(card, 'afterwards', 'Afterwards', [undoLine(list, 'sets it back')]);
  const expect = {};
  for (const f of Object.keys(set)) expect[f] = fieldOf(it.norm, f);
  const after = Object.assign({}, isObj(it.norm) ? it.norm : {}, set);
  const op = { op: 'set', list, match: matchOf(it), fields: set, expect };
  return {
    kind, verb: 'edit', division: d, record: name, card,
    items: [{ kind, division: d, recordId: recordIdOf(list, it.key, it.nth, it.of), basePrint: printFor(key, list, it),
      before: { list, key: it.key, entry: it.raw, display: disp(list, it) }, after: { list, key: it.key, entry: after, display: disp(list, it) },
      request: { key, list, entryKey: it.key, nth: it.nth, of: it.of, call: callOf(key, op) } }],
  };
}

/** entries (G6 multi): the same change to several entries of one list, one card, all or nothing. */
async function buildEditMany(b, input) {
  const list = Array.isArray(input && input.entries) ? input.entries : null;
  if (!list || !list.length) return buildEdit(b, input);
  if (txt(input.entry).trim() && list.length) {
    const same = list.length === 1 && R.norm(list[0]) === R.norm(input.entry);
    if (!same && !list.some(x => R.norm(x) === R.norm(input.entry))) return { error: 'Name the entries in entries only, not entry as well.' };
  }
  if (txt(input.new_name).trim()) return buildEdit(b, Object.assign({}, input, { entries: undefined, entry: list[0] }));
  return require('./multi').buildMany(b, list, ref => buildEdit(b, Object.assign({}, input, { entries: undefined, entry: ref })), {
    noun: 'entries', one: 'entry', which: ref => txt(ref).slice(0, 80),
    title: n => `Change ${n} ${TITLE[input.list] || ''} entries`.replace(/\s+/g, ' '),
  });
}

/**
 * The saved contacts a supplier's delete leaves under its name (D15): in the
 * division whose list it is, Turf's or (made outside the pages) any other's.
 */
async function suppliersStaying(b, d, name) {
  if (!txt(name).trim()) return 0;
  try {
    const r = await b.sql`
      SELECT count(*)::int AS n FROM supplier_contacts
       WHERE company_code = ${b.co} AND division = ${d} AND deleted_at IS NULL AND lower(supplier_name) = lower(${txt(name)})`;
    return Number(((Array.isArray(r) ? r : (r && r.rows) || [])[0] || {}).n) || 0;
  } catch (err) {
    console.error('[mathis-actions] supplier contacts not counted:', err.message);
    return null;
  }
}

async function buildDelete(b, input, preset, o) {
  const opts = o || {};
  const supplier = Boolean(opts.supplier);
  const kind = supplier ? 'supplier.delete' : 'list.entry.delete';
  const P = C.preview();
  let d, list, key, it;
  if (preset) {
    ({ division: d, list, key, it } = preset);
    const pol = (supplier ? supplierPolicy : policyFor(list))(b.authz, d);
    if (!pol.ok) return { refused: pol.reason, kind, division: d };
  } else {
    list = supplier ? 'suppliers' : txt(input.list);
    if (!SHAPES[list] || (!supplier && !MANAGE.includes(list))) return { error: NAME_THE_LIST };
    const ref = supplier ? input.supplier : input.entry;
    const pick = await pickDivision(b, input, kind, supplier ? supplierPolicy : policyFor(list), hasNamed(b, list, ref));
    if (!pick.division) return pick.out;
    d = pick.division;
    key = keyOf(d);
    const items = itemsOf((await readLists(b.sql, b.co, key)).value, list);
    const loc = locate(b, list, items, ref, d);
    if (!loc.it) return withKind(loc.out, kind, d);
    it = loc.it;
  }
  if (list === 'equipment' && isObj(it.norm) && it.norm.register === true) return { refused: LE.REGISTER_WORDS, kind, division: d };
  const name = labelOf(list, it);
  const typed = typedOf(list, it);
  const dup = it.of > 1;
  const card = P.baseCard(b, { kind, division: d, title: supplier ? `Delete a supplier · ${name}` : `Delete from ${TITLE[list]} · ${name}`, record: name,
    summary: supplier ? name : `${TITLE[list]} \u00b7 ${name}` });
  card.blocks.push({ heading: name, rows: entryRows(list, it.norm) });
  if (supplier) {
    const n = await suppliersStaying(b, d, disp(list, it));
    if (n !== 0) {
      P.section(card, 'stays', 'Stays', [n == null
        ? 'Any saved contacts stay under this name; they come off the list of suppliers but not off the contacts'
        : n === 1 ? '1 saved contact stays under this name; it comes off the list of suppliers but not off the contacts'
          : `${n} saved contacts stay under this name; they come off the list of suppliers but not off the contacts`]);
    }
  }
  // F0: the jobs and Daily Tracking rows that hold it keep it, as the pages
  // leave them (tracker.html _cardPickOptions marks it on a job card).
  const stays = disp(list, it) ? keptBy(list, d, disp(list, it)) : '';
  if (stays) P.section(card, 'stays', 'Stays', [stays]);
  if (dup) {
    card.notes.push(`This is number ${it.nth} of ${it.of} entries named "${disp(list, it) || 'blank'}". Its delete has no Undo: the other one keeps the name on the list, so this one could not be put back.`);
  }
  P.section(card, 'afterwards', 'Afterwards', [dup ? 'No Undo for this delete (see above). Add it again if it should be on the list'
    : 'Undo (level 3 and up, for 24 hours while no one adds it again) puts it back where it was, as it was']);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  const op = { op: 'remove', list, match: matchOf(it), expect: it.raw };
  return {
    kind, verb: 'delete', division: d, record: name, card,
    items: [{ kind, division: d, recordId: recordIdOf(list, it.key, it.nth, it.of), basePrint: printFor(key, list, it),
      before: { list, key: it.key, entry: it.raw, display: disp(list, it), pos: it.pos }, after: null,
      request: { key, list, entryKey: it.key, nth: it.nth, of: it.of, call: callOf(key, op), confirmText: typed, tombId: tombIdOf(it), dup } }],
  };
}

/** A delete's Undo: the entry put back from its tombstone, where it was. */
async function buildRestore(b, g, o) {
  const supplier = g.list === 'suppliers';
  const kind = supplier ? 'supplier.restore' : 'list.entry.restore';
  const P = C.preview();
  const pol = (supplier ? supplierPolicy : policyFor(g.list))(b.authz, g.division);
  if (!pol.ok) return { refused: pol.reason, kind, division: g.division };
  const shape = SHAPES[g.list];
  const norm = LE.normEntry(shape, g.entry);
  const name = shownOf(g.list, norm).replace(/\s+/g, ' ').trim() || 'the entry';
  const card = P.baseCard(b, { kind, division: g.division, title: supplier ? `Put a supplier back · ${name}` : `Put back on ${TITLE[g.list]} · ${name}`,
    record: name, summary: supplier ? name : `${TITLE[g.list]} \u00b7 ${name}` });
  card.blocks.push({ heading: name, rows: entryRows(g.list, norm) });
  card.notes.push('Put back where it was on the list, with the details it had when it was deleted.');
  const entryKey = LE.entryKey(shape, norm);
  return {
    kind, verb: 'restore', division: g.division, record: name, card,
    items: [{ kind, division: g.division, recordId: recordIdOf(g.list, entryKey, 1, 1), basePrint: C.printOf({ restore: g.tombId, key: g.key, list: g.list, tomb: g.tombPrint }),
      before: { list: g.list, key: entryKey, entry: g.entry, display: name }, after: { list: g.list, key: entryKey, entry: g.entry, display: name },
      request: { key: g.key, list: g.list, entryKey, tombId: g.tombId, tombPrint: g.tombPrint, call: callOf(g.key, { op: 'restore', list: g.list, recordId: g.tombId }) } }],
  };
}

// ── Builders: suppliers ─────────────────────────────────────────────────────

const buildSupplierAdd = (b, input) => buildAdd(b, input, { supplier: true });
const buildSupplierEdit = (b, input, preset) => buildEdit(b, input, preset, { supplier: true });
const buildSupplierDelete = (b, input, preset) => buildDelete(b, input, preset, { supplier: true });

/**
 * What a rename moves, read at preview: { contacts, rows, deletedRows, pos }
 * (null where it could not be read). Counted as the endpoint's composite
 * moves them (supplier-rename.js), in the division whose list it is: its live
 * contacts, its Procurement rows naming the old name, deleted ones too (the
 * composite renames those as well, so one restored later comes back under the
 * new name), and its purchase orders. Contacts and Procurement rows are
 * Turf's on the pages; those another division holds were made outside them,
 * and they move all the same.
 */
async function renameCounts(b, d, from, to) {
  const first = r => (Array.isArray(r) ? r : (r && r.rows) || [])[0] || {};
  const out = { contacts: 0, rows: 0, deletedRows: 0, pos: 0 };
  try {
    out.contacts = Number(first(await b.sql`
      SELECT count(*)::int AS n FROM supplier_contacts
       WHERE company_code = ${b.co} AND division = ${d} AND deleted_at IS NULL
         AND lower(supplier_name) = lower(${from}) AND supplier_name <> ${to}`).n) || 0;
  } catch (err) { out.contacts = null; }
  try {
    const r = first(await b.sql`
      SELECT count(*)::int AS n, count(*) FILTER (WHERE deleted_at IS NOT NULL)::int AS gone FROM procurement_items
       WHERE company_code = ${b.co} AND division = ${d}
         AND lower(btrim(regexp_replace(vendor, ${SR.SUP_WS}, ' ', 'g'))) = ${SR.supKey(from)} AND vendor <> ${to}`);
    out.rows = Number(r.n) || 0;
    out.deletedRows = Number(r.gone) || 0;
  } catch (err) { out.rows = null; out.deletedRows = 0; }
  try {
    const { list } = await poSync.readPOBlob(b.sql, poSync.blobKeyFor(b.co, d));
    out.pos = (list || []).filter(po => po && SR.supKey(po.supplier) === SR.supKey(from) && po.supplier !== to).length;
  } catch (err) { out.pos = null; }
  return out;
}
const countText = (n, one, many) => (n == null ? `Any ${many}` : C.plural(n, one, many));
/** Turf always says its contacts and Procurement rows; another division only where it holds some (or they could not be counted). */
const saysRecords = (d, n) => d === 'turf' || n !== 0;
/** "(1 of them deleted, ...)": the deleted Procurement rows a rename renames too. */
function deletedRowsText(counts) {
  const g = Number(counts && counts.deletedRows) || 0;
  if (!g || counts.rows == null) return '';
  return counts.rows === 1 ? ' (a deleted row, renamed so it comes back under the new name if it is restored)'
    : ` (${g} of them deleted, renamed so they come back under the new name if they are restored)`;
}

async function buildRename(b, input, preset) {
  const kind = 'supplier.rename';
  const P = C.preview();
  const list = 'suppliers';
  let d, key, it, to, back = false;
  let items;
  if (preset) {
    ({ division: d, key, it, to } = preset);
    back = Boolean(preset.back);
    const pol = supplierPolicy(b.authz, d);
    if (!pol.ok) return { refused: pol.reason, kind, division: d };
    items = itemsOf((await readLists(b.sql, b.co, key)).value, list);
  } else {
    to = txt(input.new_name).replace(/\s+/g, ' ').trim();
    const fromRef = txt(input.supplier).trim();
    const pick = await pickDivision(b, input, kind, supplierPolicy, async dv => {
      const its = itemsOf((await readLists(b.sql, b.co, keyOf(dv))).value, list);
      const fk = SR.supKey(fromRef), tk = SR.supKey(to);
      return its.some(x => x.key === fk) || (tk && its.some(x => x.key === tk) && (await tombOf(b.sql, b.co, `${keyOf(dv)}/suppliers`, fk)));
    });
    if (!pick.division) return pick.out;
    d = pick.division;
    key = keyOf(d);
    if (!to) return withKind(P.needs('new_name', `What is the supplier's new name?`, []), kind, d);
    if (!b.inTyped(to)) return { error: `Use the user's own words for the new name: "${to.slice(0, 60)}" is not in what they typed.` };
    items = itemsOf((await readLists(b.sql, b.co, key)).value, list);
    const fk = SR.supKey(fromRef), tk = SR.supKey(to);
    // A rename that landed and left part of its records: finished by sending
    // it again. The old name, as every record a card names, from the user's
    // own words (it is no longer on the list to be picked).
    if (fk && fk !== tk && !items.some(x => x.key === fk) && items.some(x => x.key === tk)) {
      const t = await tombOf(b.sql, b.co, `${key}/suppliers`, fk);
      if (t && t.reason === 'moved' && t.moved_to === tk) {
        if (!b.inTyped(fromRef)) return { error: `Use the user's own words for the supplier's old name: "${fromRef.slice(0, 60)}" is not in what they typed. Ask which supplier's rename to finish.` };
        return buildFinish(b, d, key, fromRef, items.find(x => x.key === tk));
      }
    }
    if (input.finish === true) return { error: `There is no rename of ${fromRef} to ${to} left to finish in ${policy.divisionLabel(d)}.` };
    const loc = locate(b, list, items, fromRef, d);
    if (!loc.it) return withKind(loc.out, kind, d);
    it = loc.it;
  }
  const from = disp(list, it);
  const toKey = SR.supKey(to);
  if (!from) return { error: 'A supplier with no name cannot be renamed: delete it, or give it a name on the Suppliers tab.' };
  if (!toKey) return { error: 'Give the new name.' };
  const same = toKey === it.key;
  if (same && from === to) return { error: `Nothing would change: the supplier is already named ${to}.` };
  const target = same ? null : items.find(x => x.key === toKey) || null;
  const merge = Boolean(target);
  if (merge && back) return { error: `${to} is on the supplier list again, so the rename cannot be undone.` };
  const toName = merge ? disp(list, target) : to;
  const counts = await renameCounts(b, d, from, toName);
  const title = merge ? `Merge a supplier · ${from} into ${toName}` : back ? `Rename a supplier back · ${from} \u2192 ${to}` : `Rename a supplier · ${from} \u2192 ${to}`;
  const card = P.baseCard(b, { kind, division: d, title, record: from, summary: `${from} \u2192 ${toName}` });
  const rows = [P.row('from', 'From', from), P.row('to', 'To', toName)];
  if (!same) rows.push(P.row('merge', 'Merge', merge ? 'Yes' : 'No'));
  card.blocks.push({ heading: from, rows });
  if (same) card.notes.push('The same supplier, renamed: only the letter case or spacing changes, so nothing is merged.');
  const moves = [];
  if (saysRecords(d, counts.contacts)) {
    moves.push(`${countText(counts.contacts, 'saved contact', 'saved contacts')} now under "${from}" ${counts.contacts === 1 ? 'moves' : 'move'} to "${toName}"`);
  }
  if (saysRecords(d, counts.rows)) {
    moves.push(`${countText(counts.rows, 'Procurement row', 'Procurement rows')} naming "${from}" ${counts.rows === 1 ? 'is' : 'are'} renamed${deletedRowsText(counts)}`);
  }
  moves.push(`${countText(counts.pos, 'purchase order', 'purchase orders')} naming "${from}" ${counts.pos === 1 ? 'is' : 'are'} renamed`);
  P.section(card, 'moves', 'Moves with it', moves);
  const typed = C.typeable(from);
  if (merge) {
    card.warnings.push(`"${toName}" is already on the supplier list: this merges "${from}" into it, and "${from}" comes off the list.`);
    card.notes.push('A merge cannot be undone: once merged, nothing tells whose contacts, Procurement rows and purchase orders were whose.');
    card.danger = true;
    card.confirm = { label: 'Merge', typed, prompt: `Type ${typed} to merge` };
    P.section(card, 'afterwards', 'Afterwards', ['No Undo for a merge']);
  } else if (it.of > 1) {
    // One of two suppliers of a name: the other keeps the old name, so a
    // rename back would find it taken (T-M2).
    card.notes.push(`This is number ${it.nth} of ${it.of} suppliers named "${from}". Its rename has no Undo: the other one keeps the name, so this one could not be renamed back to it.`);
    P.section(card, 'afterwards', 'Afterwards', ['No Undo for this rename (see above)']);
  } else {
    P.section(card, 'afterwards', 'Afterwards', ['Undo (level 3 and up, for 24 hours while nothing else is moved under the new name) renames it back, and its records with it']);
  }
  const op = { op: 'rename', list, match: matchOf(it), to: toName };
  if (merge) op.merge = true;
  const guard = merge ? mergeGuard(list, target) : null;
  const renamed = Object.assign({}, isObj(it.norm) ? it.norm : {}, { name: toName });
  return {
    kind, verb: 'edit', division: d, record: from, card,
    items: [{ kind, division: d, recordId: recordIdOf(list, it.key, it.nth, it.of), basePrint: printFor(key, list, it, { target: target ? target.raw : null }),
      before: { list, key: it.key, entry: it.raw, display: from, target: target ? target.raw : null },
      after: { list, key: toKey, entry: merge ? target.norm : renamed, display: toName },
      request: Object.assign({ key, list, entryKey: it.key, nth: it.nth, of: it.of, call: callOf(key, op, true, guard ? [guard] : []), from, to: toName, toKey, merge, same, back,
        tombId: tombIdOf(it), dup: it.of > 1 }, merge ? { confirmText: typed } : {}) }],
  };
}

/**
 * A merge's guard (T-M1), sent before the rename in the same all-or-nothing
 * request: a set of the target's own fields to the values the card read. The
 * endpoint takes `merge: true` as "may merge", so a target deleted or renamed
 * between the confirm's read and the write would otherwise turn the merge
 * into a plain rename onto its name. With the guard, such a target answers
 * Deleted or Conflict, nothing is written, and the card is shown afresh. A
 * value the set would change as it stores it (a state in small letters) is
 * left out, so the guard never changes the target itself.
 */
function mergeGuard(list, target) {
  const fields = {};
  for (const f of FIELDS.suppliers) {
    const v = fieldOf(target.norm, f);
    if (v !== '' && (typeof v !== 'string' || (f === 'state' && v !== v.toUpperCase()))) continue;
    fields[f] = v;
  }
  if (!Object.keys(fields).length) return null;
  return { op: 'set', list, match: matchOf(target), fields, expect: Object.assign({}, fields) };
}

/** "Finish the rename": the same rename sent again, which the endpoint follows and finishes (G6 T1). */
async function buildFinish(b, d, key, fromRef, toIt) {
  const kind = 'supplier.rename';
  const P = C.preview();
  const list = 'suppliers';
  const t = await tombOf(b.sql, b.co, `${key}/suppliers`, SR.supKey(fromRef));
  const snap = t && t.snapshot !== undefined ? LE.normEntry(SHAPES.suppliers, t.snapshot) : null;
  const from = (isObj(snap) && txt(snap.name).trim()) || txt(fromRef).trim();
  const to = disp(list, toIt);
  const counts = await renameCounts(b, d, from, to);
  const card = P.baseCard(b, { kind, division: d, title: `Finish a supplier rename · ${from} \u2192 ${to}`, record: from, summary: `${from} \u2192 ${to}` });
  card.blocks.push({ heading: from, rows: [P.row('from', 'From', from), P.row('to', 'To', to)] });
  card.notes.push(`"${from}" was renamed to "${to}" on the supplier list, and part of its records were left under "${from}". This sends the same rename again: what still names "${from}" moves to "${to}".`);
  // What is still under the old name: only what is (or could not be counted).
  const moves = [];
  if (counts.contacts !== 0) moves.push(`${countText(counts.contacts, 'saved contact', 'saved contacts')} still under "${from}"`);
  if (counts.rows !== 0) moves.push(`${countText(counts.rows, 'Procurement row', 'Procurement rows')} still naming "${from}"${deletedRowsText(counts)}`);
  if (counts.pos !== 0) moves.push(`${countText(counts.pos, 'purchase order', 'purchase orders')} still naming "${from}"`);
  if (!moves.length) moves.push(`Nothing is under "${from}" just now; sent again, the rename moves whatever is`);
  P.section(card, 'moves', 'Moves with it', moves);
  P.section(card, 'afterwards', 'Afterwards', ['No Undo of its own: the rename\'s own Undo, where it is still offered, renames it all back']);
  const op = { op: 'rename', list, match: from, to };
  return {
    kind, verb: 'edit', division: d, record: from, card,
    items: [{ kind, division: d, recordId: recordIdOf(list, toIt.key, toIt.nth, toIt.of), basePrint: C.printOf({ finish: SR.supKey(from), to: printFor(key, list, toIt) }),
      before: { list, key: SR.supKey(from), entry: null, display: from }, after: { list, key: toIt.key, entry: toIt.norm, display: to },
      request: { key, list, entryKey: toIt.key, nth: toIt.nth, of: toIt.of, call: callOf(key, op, false), finish: true, from, to, toKey: toIt.key, fromKey: SR.supKey(from) } }],
  };
}

// ── Execution ───────────────────────────────────────────────────────────────

const recName = item => txt(item && ((item.before && item.before.display) || (item.after && item.after.display))) || 'The entry';
const placeOf = (row, item) => `${item.request.list === 'suppliers' ? 'the supplier list' : TITLE[item.request.list]} in ${policy.divisionLabel(row.division)}`;

/** Where the card's entry stands now: { items, it } for its key (and place among those of the key). */
async function readNow(sql, co, item) {
  const req = item.request;
  const read = await readLists(sql, co, req.key);
  return itemsOf(read.value, req.list);
}

/** The state a landed change left, and its print (what Undo compares). */
function afterOf(item, items, r) {
  const req = item.request;
  const op = opOf(req).op;
  if (op === 'remove') return { after: null, afterPrint: null };
  const k = r && typeof r.key === 'string' ? r.key : (op === 'add' || op === 'restore' ? req.entryKey : op === 'rename' ? req.toKey : req.entryKey);
  const hits = items.filter(x => x.key === k);
  const it = hits[(r && r.nth ? r.nth : op === 'set' ? req.nth || 1 : 1) - 1] || hits[0] || null;
  if (!it) return { after: null, afterPrint: null, missing: true };
  const extra = op === 'add' || op === 'restore' ? { predecessor: predOf(items, it) } : undefined;
  return {
    after: { list: req.list, key: it.key, nth: it.nth, entry: it.raw, display: disp(req.list, it) },
    afterPrint: printFor(req.key, req.list, it, extra),
  };
}

function doneMessage(row, item, composite) {
  const req = item.request;
  const where = placeOf(row, item);
  const name = recName(item);
  switch (opOf(req).op) {
    case 'add': return `Added ${name} to ${where}.`;
    case 'set': return `Changed ${name} on ${where}.`;
    case 'remove': return `Deleted ${name} from ${where}.`;
    case 'restore': return `Put ${name} back on ${where}.`;
    case 'rename': {
      const head = req.finish ? `Finished renaming the supplier ${req.from} to ${req.to} in ${policy.divisionLabel(row.division)}.`
        : req.merge ? `Merged the supplier ${req.from} into ${req.to} in ${policy.divisionLabel(row.division)}.`
          : `Renamed the supplier ${req.from} to ${req.to} in ${policy.divisionLabel(row.division)}.`;
      return composite && leftOf(composite) ? `${head} Part of its records is left under the old name: see below.` : head;
    }
    default: return 'Done.';
  }
}

const leftOf = c => Boolean(c && (c.po_error === 'busy' || c.po_error === 'failed' || c.contacts_error));
/** A rename's result lines: what moved (the composite's own counts) and what is left. */
function compositeLines(row, item, c) {
  const req = item.request;
  const out = [];
  if (!c) return out;
  const to = c.now || req.to;
  const turf = row.division === 'turf';
  if (turf || Number(c.moved) || Number(c.merged)) {
    out.push(`${C.plural(Number(c.moved) || 0, 'saved contact', 'saved contacts')} moved to "${to}"`);
    if (Number(c.merged)) out.push(`${C.plural(Number(c.merged), 'contact was', 'contacts were')} already saved under "${to}" and merged into ${Number(c.merged) === 1 ? 'it' : 'them'}`);
  }
  if (turf || Number(c.rows)) out.push(`${C.plural(Number(c.rows) || 0, 'Procurement row', 'Procurement rows')} renamed`);
  out.push(`${C.plural(Number(c.pos) || 0, 'purchase order', 'purchase orders')} renamed`);
  if (c.now) out.push(`"${req.to}" had been renamed to "${c.now}" since: the records moved on to "${c.now}"`);
  if (c.po_error === 'no_access') {
    out.push(`The purchase orders naming "${req.from}" still say "${req.from}": your login cannot change ${policy.divisionLabel(row.division)}'s purchase orders. Someone who can should finish the rename`);
  }
  if (c.po_error === 'busy' || c.po_error === 'failed') out.push(`Left: the purchase orders naming "${req.from}" still say "${req.from}"; they could not be changed just now`);
  if (c.contacts_error) out.push(`Left: the contacts and Procurement rows of "${req.from}" have not all moved to "${to}" yet`);
  if (leftOf(c)) out.push(`Finish the rename: ask Mathis to "finish the supplier rename from ${req.from} to ${to}", which sends the same rename again and moves what is left`);
  return out;
}

function staleWhy(row, item, r) {
  const req = item.request;
  const name = recName(item);
  if (r && r.status === 'exists') {
    if (opOf(req).op === 'rename') return `"${req.to}" was put on the supplier list since this card was made. Nothing was changed.`;
    if (opOf(req).op === 'restore') return `${name} is on the list again since this card was made. Nothing was changed.`;
    return `${name} was added to ${placeOf(row, item)} since this card was made. Nothing was changed.`;
  }
  if (r && r.followed !== undefined) return `${name} was renamed since this card was made. Nothing was changed.`;
  return null;
}

/** The endpoint's answer as the confirm's outcome. */
async function outcomeOf(ctx, row, item, a) {
  const body = (a && a.body) || {};
  const req = item.request;
  const { r, guards } = resultsOf(req, body.results);
  // A merge's target changed, renamed or deleted since the confirm's read (its guard).
  if (guards.some(g => g && g.status !== 'ok') && (a.status === 409 || a.status === 200)) {
    return { outcome: 'stale', answer: a, why: `"${req.to}" was changed, renamed or deleted on the supplier list since this card was made, so nothing was merged. Nothing was changed.` };
  }
  if (a.status === 200 && body.ok) {
    if (r.status === 'ok') {
      let items = null;
      try { items = await readNow(ctx.sql, row.company_code, item); } catch (err) { items = null; }
      const st = items ? afterOf(item, items, r) : { after: null, afterPrint: null };
      const composite = opOf(req).op === 'rename' ? {
        moved: Number(r.moved) || 0, merged: Number(r.merged) || 0, rows: Number(r.rows) || 0, pos: Number(r.pos) || 0,
        po_ids: Array.isArray(r.po_ids) ? r.po_ids.map(String) : [],
        ...(r.po_error ? { po_error: String(r.po_error) } : {}), ...(r.contacts_error ? { contacts_error: String(r.contacts_error) } : {}),
        ...(r.now ? { now: String(r.now) } : {}),
      } : null;
      const after = st.after ? Object.assign({}, st.after, composite ? { composite } : {}) : (composite ? { composite } : null);
      return { outcome: 'landed', answer: a, after, afterPrint: st.afterPrint, message: doneMessage(row, item, composite),
        lines: composite ? compositeLines(row, item, composite) : [] };
    }
    if (r.status === 'alreadyGone') return { outcome: 'gone', answer: a };
    if (r.status === 'Deleted') return { outcome: req.finish ? 'stale' : 'gone', answer: a, why: req.finish ? `"${req.to}" was renamed or deleted since this card was made. Nothing was changed.` : undefined };
    if (r.status === 'refused') return { outcome: 'refused', answer: a, message: txt(r.detail) || 'The change was refused.' };
    return { outcome: 'stale', answer: a, why: staleWhy(row, item, r) };
  }
  if (a.status === 409 && body.error === 'Conflict') {
    if (r.status === 'Deleted') return { outcome: 'gone', answer: a };
    if (r.status === 'refused') return { outcome: 'refused', answer: a, message: txt(r.detail) || 'The change was refused.' };
    return { outcome: 'stale', answer: a, why: staleWhy(row, item, r) };
  }
  if (!a.status || a.status >= 500) return { outcome: 'error', answer: a };
  return { outcome: 'refused', answer: a, message: txt(body.detail) || C.answerWords(body, 'The change was refused.') };
}

async function preflight(ctx, row, item) {
  const req = item.request;
  // Sent before and applied (an interrupted attempt): sent again, it is
  // answered from its receipt, and a rename finishes its records' half.
  const rec = await receiptOf(ctx.sql, row, item);
  if (rec) return { ok: true, current: null, replay: true };
  const items = await readNow(ctx.sql, row.company_code, item);
  const op = opOf(req).op;
  if (op === 'add') {
    const print = printFor(req.key, req.list, null, { entryKey: req.entryKey, of: items.filter(x => x.key === req.entryKey).length || 0, predecessor: predState(items, req.pred) });
    if (items.some(x => x.key === req.entryKey)) return { stale: true, why: `${recName(item)} was added to ${placeOf(row, item)} since this card was made. Nothing was changed.` };
    return print === item.base_print ? { ok: true, current: null } : { stale: true };
  }
  if (op === 'restore') {
    if (items.some(x => x.key === req.entryKey)) return { stale: true, why: `${recName(item)} is on the list again since this card was made. Nothing was changed.` };
    const t = await tombOf(ctx.sql, row.company_code, `${req.key}/${req.list}`, req.tombId);
    if (!t || t.reason !== 'deleted') return { stale: true, why: `${recName(item)} is no longer kept to be put back. Nothing was changed.` };
    // Only the delete Undo found is put back: the same name added and deleted
    // since writes the tombstone again, and that copy (its rates or details
    // never on this card) is not put back in its place (T3, D5). A card made
    // before the print was kept: its login's own Mathis delete of the entry
    // the card shows.
    const own = req.tombPrint !== undefined ? tombPrint(req.list, t) === req.tombPrint
      : t.via === 'mathis' && t.deleted_by === row.username && LE.sameEntry(LE.normEntry(SHAPES[req.list], t.snapshot), LE.normEntry(SHAPES[req.list], item.before && item.before.entry));
    if (!own) return { stale: true, why: `${recName(item)} was added again and deleted since this card was made, so it is not put back. Nothing was changed.` };
    return { ok: true, current: null };
  }
  if (req.finish) {
    const to = items.filter(x => x.key === req.toKey);
    if (items.some(x => x.key === req.fromKey)) return { stale: true, why: `A supplier named "${req.from}" is on the list again since this card was made. Nothing was changed.` };
    const it = to[(req.nth || 1) - 1];
    if (!it || C.printOf({ finish: req.fromKey, to: printFor(req.key, req.list, it) }) !== item.base_print) return { stale: true };
    return { ok: true, current: it };
  }
  const hits = items.filter(x => x.key === req.entryKey);
  if (!hits.length) return { gone: true };
  const it = hits[(req.nth || 1) - 1];
  if (!it) return { stale: true };
  const extra = op === 'rename' ? { target: (items.find(x => x.key === req.toKey && x.key !== req.entryKey) || {}).raw || null } : undefined;
  if (printFor(req.key, req.list, it, extra) !== item.base_print) return { stale: true };
  return { ok: true, current: it };
}

async function run(ctx, row, item) {
  const call = item.request.call;
  // The card's own rid (11.3 item 10), added as it is sent: a request sent
  // again under it is answered from its receipt.
  const a = await C.runCall(ctx, call, { body: Object.assign({ rid: ridOf(row, item) }, call.body) });
  return outcomeOf(ctx, row, item, a);
}

/** Did an interrupted attempt land? Its receipt says so; a rename is sent again instead, so its records' half finishes. */
async function landed(sql, row, item) {
  const req = item.request;
  const rec = await receiptOf(sql, row, item);
  if (opOf(req).op === 'rename') return { landed: false };
  const items = await readNow(sql, row.company_code, item);
  if (rec) {
    const r = resultsOf(req, rec.snapshot && rec.snapshot.results).r;
    if (r.status !== 'ok' && r.status !== 'alreadyGone') return { landed: false };
    const st = afterOf(item, items, r);
    return { landed: true, after: st.after, afterPrint: st.afterPrint, message: doneMessage(row, item, null) };
  }
  const op = opOf(req).op;
  if (op === 'remove') {
    const t = await tombOf(sql, row.company_code, `${req.key}/${req.list}`, req.tombId);
    const left = items.filter(x => x.key === req.entryKey).length;
    if (!t || t.reason !== 'deleted' || left >= (req.of || 1)) return { landed: false };
    return { landed: true, after: null, afterPrint: null, message: doneMessage(row, item, null) };
  }
  const st = afterOf(item, items, null);
  if (!st.after) return { landed: false };
  const shape = SHAPES[req.list];
  const now = LE.normEntry(shape, st.after.entry);
  if (op === 'add' || op === 'restore') {
    const want = LE.normEntry(shape, op === 'add' ? opOf(req).entry : item.after.entry);
    if (!LE.sameEntry(now, want)) return { landed: false };
  } else if (op === 'set') {
    if (Object.entries(opOf(req).fields).some(([k, v]) => !LE.sameValue(fieldOf(now, k), v))) return { landed: false };
  }
  return { landed: true, after: st.after, afterPrint: st.afterPrint, message: doneMessage(row, item, null) };
}

function goneMessage(row, item) {
  const req = item.request;
  const name = recName(item);
  if (opOf(req).op === 'remove') return `${name} was already deleted from ${placeOf(row, item)}. Nothing more was deleted.`;
  return `${name} is not on ${placeOf(row, item)} any more: someone deleted it since this card was made. Nothing was changed.`;
}

// ── Undo ────────────────────────────────────────────────────────────────────

function inverse(kind, item) {
  const req = (item && item.request) || {};
  switch (kind) {
    case 'list.entry.add': case 'list.entry.restore': return 'list.entry.delete';
    case 'list.entry.edit': return 'list.entry.edit';
    case 'list.entry.delete': return req.dup ? null : 'list.entry.restore';
    case 'supplier.add': case 'supplier.restore': return 'supplier.delete';
    case 'supplier.edit': return 'supplier.edit';
    case 'supplier.delete': return req.dup ? null : 'supplier.restore';
    case 'supplier.rename': return req.merge || req.finish || req.dup ? null : 'supplier.rename';
    default: return null;
  }
}

function noUndoNote(item) {
  const req = (item && item.request) || {};
  if (req.merge) return 'No Undo for a merge: once merged, nothing tells whose contacts, Procurement rows and purchase orders were whose.';
  if (req.finish) return 'No Undo of its own: the rename\'s own Undo, where it is still offered, renames it all back.';
  if (req.dup && req.call && opOf(req).op === 'rename') return 'No Undo: another supplier still has the old name, so this one could not be renamed back to it.';
  if (req.dup) return 'No Undo: another entry of the same name keeps its place on the list, so this one could not be put back. Add it again if it should be there.';
  return 'No Undo for this change.';
}

/** Is the delete tombstone `t` the one this card's delete wrote: by its login, through Mathis, of the entry as the card removed it, no later than the card finished? */
function ownDelete(row, item, t) {
  const shape = SHAPES[item.request.list];
  if (t.via !== 'mathis' || t.deleted_by !== row.username) return false;
  if (!LE.sameEntry(LE.normEntry(shape, t.snapshot), LE.normEntry(shape, item.before && item.before.entry))) return false;
  const at = new Date(t.deleted_at).getTime();
  const done = row.finished_at ? new Date(row.finished_at).getTime() : NaN;
  return Number.isFinite(at) && Number.isFinite(done) && at <= done;
}

async function undoCheck(ctx, row, item) {
  const req = item.request;
  const rec = (row.card && row.card.record) || recName(item);
  let items;
  try { items = await readNow(ctx.sql, row.company_code, item); } catch (err) { return { reason: 'The list could not be read just now.', status: 503 }; }
  const op = opOf(req).op;
  const changed = `${rec} changed since, so Undo is no longer offered. Ask for the change you want instead.`;
  if (op === 'remove') {
    if (items.some(x => x.key === req.entryKey)) return { reason: `${rec} is on the list again, so there is nothing to undo.` };
    const t = await tombOf(ctx.sql, row.company_code, `${req.key}/${req.list}`, req.tombId);
    if (!t || t.reason !== 'deleted') return { reason: `${rec} is no longer kept to be put back, so Undo is no longer offered.` };
    // The tombstone is written again by every later delete of the name: put
    // back only this card's own delete, never a copy someone added and
    // deleted since (T6, D5).
    if (!ownDelete(row, item, t)) return { reason: changed };
    return { ok: true, current: { tombId: req.tombId, entry: t.snapshot, tombPrint: tombPrint(req.list, t) } };
  }
  const a = item.after || {};
  const k = typeof a.key === 'string' ? a.key : req.entryKey;
  const hits = items.filter(x => x.key === k);
  const it = hits[(a.nth || 1) - 1] || null;
  if (!it) return { reason: `${rec} is not on the list as the change left it any more, so there is nothing to undo.` };
  const extra = op === 'add' || op === 'restore' ? { predecessor: predOf(items, it) } : undefined;
  if (printFor(req.key, req.list, it, extra) !== item.after_print) return { reason: changed };
  if (op === 'rename') {
    if (!req.same && items.some(x => x.key === req.entryKey)) return { reason: `A supplier named "${req.from}" is on the list again, so the rename cannot be undone.` };
    try {
      const r = await ctx.sql`
        SELECT 1 FROM record_tombstones
         WHERE company_code = ${row.company_code} AND kind = 'list_entry' AND scope = ${`${req.key}/suppliers`}
           AND reason = 'moved' AND moved_to = ${req.toKey} AND record_id <> ${req.tombId} LIMIT 1`;
      if ((Array.isArray(r) ? r : (r && r.rows) || []).length) {
        return { reason: `Another supplier was renamed or merged into "${req.to}" since, so the rename cannot be undone: its records could not be told apart.` };
      }
    } catch (err) { return { reason: 'The list could not be read just now.', status: 503 }; }
  }
  return { ok: true, current: it };
}

async function buildUndo(b, row, item, check) {
  const inv = inverse(row.kind, item);
  const req = item.request;
  const d = row.division;
  let out = null;
  if (inv === 'list.entry.delete' || inv === 'supplier.delete') {
    out = await buildDelete(b, null, { division: d, list: req.list, key: req.key, it: check.current }, { supplier: inv === 'supplier.delete' });
  } else if (inv === 'list.entry.restore' || inv === 'supplier.restore') {
    out = await buildRestore(b, { division: d, list: req.list, key: req.key, tombId: check.current.tombId, entry: check.current.entry, tombPrint: check.current.tombPrint });
  } else if (inv === 'list.entry.edit' || inv === 'supplier.edit') {
    const set = {};
    const was = LE.normEntry(SHAPES[req.list], item.before && item.before.entry);
    for (const f of Object.keys(opOf(req).fields || {})) set[f] = fieldOf(was, f);
    out = await buildEdit(b, null, { division: d, list: req.list, key: req.key, it: check.current, set }, { supplier: inv === 'supplier.edit' });
  } else if (inv === 'supplier.rename') {
    out = await buildRename(b, null, { division: d, key: req.key, it: check.current, to: req.from, back: true });
  }
  if (!out) return { error: 'An undo card could not be made.' };
  // A put-back (a multi card's, or Retry undo) is the card's own request: its own rid.
  if (Array.isArray(out.items) && out.items.length === 1 && b.ctx.actionId === row.id) out.items[0].request.rid = `mathis.${row.id}.back.${item.seq}`;
  return out;
}

// ── The registry entries ────────────────────────────────────────────────────

const LIST_SEES = { rows: ['list', 'entry', 'job_class', 'prevailing_rate', 'non_prevailing_rate', 'unit_cost', 'description'], sections: ['afterwards', 'stays'] };
const SUP_SEES = { rows: ['supplier', 'state', 'address', 'phone', 'website', 'from', 'to', 'merge'], sections: ['afterwards', 'stays', 'moves'] };
// Level 3, admin and platform only: every other tier is refused, and sees nothing of a card.
const LIST_FIELDS = C.cardFields({ level3: LIST_SEES, admin: LIST_SEES, platform: LIST_SEES });
const SUP_FIELDS = C.cardFields({ level3: SUP_SEES, admin: SUP_SEES, platform: SUP_SEES });

/** The card's reader tier: their level in its division; before a division is chosen, the best they hold where they may change the lists. */
function cardTier(authz, division) {
  if (!authz) return 'none';
  if (!division) {
    const d = DIVISIONS.find(x => listPolicy(authz, x).ok);
    return d ? policy.rowTier(authz, d) : 'none';
  }
  return policy.rowTier(authz, division);
}

function spec(key, o) {
  const supplier = key.startsWith('supplier.');
  const pol = o.policy || (supplier ? supplierPolicy : listPolicy);
  return {
    key, family: supplier ? 'supplier' : 'pick-list', records: 'lists', verb: o.verb, danger: Boolean(o.danger), tool: o.tool || null,
    policy: pol, cardTier, cardFields: supplier ? SUP_FIELDS : LIST_FIELDS,
    confirmText: o.danger ? (rec => {
      const r = rec || {};
      const name = txt(r.display !== undefined ? r.display : r.name !== undefined ? r.name : r.value).replace(/\s+/g, ' ').trim();
      return name ? C.typeable(name) : `${supplier ? 'SUPPLIER' : 'ENTRY'} ${Number(r.pos) || 1}`;
    }) : null,
    preflight, run, landed, goneMessage,
    touched: (row, item, after) => {
      const t = { kind: 'lists', divisions: [row.division], ids: [txt(item.request && item.request.list)] };
      const c = after && after.composite;
      if (key === 'supplier.rename' && c) {
        // Turf's contacts and Procurement rows always (its pages show them);
        // another division's where the composite moved some.
        const turf = row.division === 'turf';
        t.also = [].concat(turf || Number(c.moved) || Number(c.merged) ? [{ kind: 'supplier-contact', divisions: [row.division], ids: [] }] : [],
          turf || Number(c.rows) ? [{ kind: 'procurement', divisions: [row.division], ids: [] }] : [],
          [{ kind: 'po', divisions: [row.division], ids: (c.po_ids || []).map(String) }]);
      }
      return t;
    },
    inverse: item => inverse(key, item),
    noUndoNote,
    noUndoAtLevel: () => (supplier ? 'Undo is not available at your level. An admin or level 3 can change it on the Suppliers tab.'
      : 'Undo is not available at your level. An admin or level 3 can change it in Manage Lists.'),
    undoCheck, buildUndo,
    readerSees: (row, authz) => pol(authz, row.division).ok,
  };
}

const KINDS = {
  'list.entry.add': spec('list.entry.add', { verb: 'create', tool: 'propose_list_entry' }),
  'list.entry.edit': spec('list.entry.edit', { verb: 'edit', tool: 'propose_list_entry_change' }),
  'list.entry.delete': spec('list.entry.delete', { verb: 'delete', danger: true, tool: 'propose_list_entry_delete' }),
  'list.entry.restore': spec('list.entry.restore', { verb: 'restore' }),
  'supplier.add': spec('supplier.add', { verb: 'create', tool: 'propose_supplier', policy: supplierAddPolicy }),
  'supplier.edit': spec('supplier.edit', { verb: 'edit', tool: 'propose_supplier_change' }),
  'supplier.delete': spec('supplier.delete', { verb: 'delete', danger: true, tool: 'propose_supplier_delete' }),
  'supplier.restore': spec('supplier.restore', { verb: 'restore' }),
  'supplier.rename': spec('supplier.rename', { verb: 'edit', tool: 'propose_supplier_rename' }),
};
// Several entries of one list on one card (G6 rule 2): edits only.
Object.assign(KINDS['list.entry.edit'], {
  multi: { max: 25, noun: 'entries', one: 'entry', list: 'entries', single: 'entry', identity: ['list', 'entry'] },
  label: item => `"${recName(item)}"`,
});

const BUILDERS = {
  propose_list_entry: buildAdd,
  propose_list_entry_change: buildEditMany,
  propose_list_entry_delete: buildDelete,
  propose_supplier: buildSupplierAdd,
  propose_supplier_change: buildSupplierEdit,
  propose_supplier_delete: buildSupplierDelete,
  propose_supplier_rename: buildRename,
};

module.exports = { DIVISIONS, MANAGE, TOOLS, KINDS, BUILDERS, listPolicy, supplierPolicy, supplierAddPolicy, supplierHint,
  MACHINE_RENAME, renameElsewhere, SOW, CARD_DIVISIONS, SOW_WORDS, scopeOfWorkPolicy,
  _test: { itemsOf, labelOf, typedOf, printFor, ridOf, inverse, matchOf, tombIdOf, predState } };
