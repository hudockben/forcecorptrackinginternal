'use strict';
/**
 * Lists saved one change at a time, each on the version it was read at.
 *
 * A division's pick lists (employees, equipment, suppliers, cost codes, the
 * field types and the rest, and Turf's CRM pick lists), the CRM's records,
 * the construction schedule templates, the Scale of Economy entries and
 * units, and Lucius's fields and saved spots are each one stored value,
 * which the pages save whole. Two people editing one list each saved their
 * own copy of all of it, and the later save took back whatever the other
 * had added, changed or removed since.
 *
 * The pages of build 8 on (page-rev.js MIN_LIST_REV) change a list only
 * through this, or save it whole on the version they read (a CSV Replace
 * all). A whole save of a list from an older page, or a merge into one, is
 * refused with the reload line (api/data/[key].js), but for one map of the
 * Scale of Economy units that differs from the stored one in a unit at most
 * (saveOldUnitMap).
 *
 *   POST /api/data/<list key>  { rid, ops: [...], atomic?, force? }
 *       One change per operation, to one entry, applied to the list as
 *       stored (applyOps), in one statement written only over the version
 *       the request read: a save between the read and the write sends it
 *       round a fresh read, up to CAS_ATTEMPTS times. A remove writes a
 *       tombstone and a rename a `moved` one in that same statement, so a
 *       later change to the entry is told it was removed (Deleted) or
 *       follows it to its new name; and the request leaves a receipt
 *       (record_tombstones, kind list_req, under its `rid`) in the same
 *       statement too, so a request sent again (a lost answer) is answered
 *       from the receipt and applied once. Answered
 *         200 { ok, version, read, age, results: [{ status, entry?, followed?, count?, detail? }] }
 *       `read` the version the request's last attempt read, `age` how long
 *       before that read the list was last written (the database's clock).
 *   versions=1 on a read           the list key's version and age beside it
 *   baseVersion on a whole save    written only over that version
 *
 * Which entry an operation means is said by the entry's key, never by its
 * place in the list (SHAPES): a pick list's text, a man's, machine's or
 * supplier's name (spaces collapsed, trimmed, case aside: supplierKey), a
 * cost code's value, a record's id, a map's key. Entries are read as the
 * pages read them (normEntry): a man, supplier or cost code stored as bare
 * text is the record it names.
 *
 * Who may change what is LIST_LEVELS (the division's access first, then the
 * level there); below level 3 no answer carries a rate or a supplier's
 * details (shownEntry: what redactLists sends of one entry).
 *
 * Nothing here runs a statement when it is required (scripts/test-lists-wipe-guard.js
 * tells the handler's statements apart by their text).
 */

const crypto = require('crypto');
const JV = require('./job-version');
const { isVersion, readVersioned, weigh, REFUSED } = JV;
const { hasDivisionAccess, levelFor, mayPriceBid, divisionForKey, crmReaderIn } = require('./auth');
const { supplierName, supplierKey, LIST_REFUSALS } = require('./lists-keep');
const { redactLists, noStore } = require('./money-redact');
const { refuseWipe } = require('./wipe-guard');
const { pageRev, refuseOldPage } = require('./page-rev');
const { CAS_ATTEMPTS } = require('./po-sync');
const { renameForSave } = require('./equipment-rename');
const { syncForKey } = require('./sync-normalized');
const SR = require('./supplier-rename');

// ── Keys ─────────────────────────────────────────────────────────────────
// Each key's own pattern (company prefix off). None is a key PR 4 versions
// (job-version.js isVersionedKey): the templates' key reads as a schedule's
// to SCHEDULE_RE, which is why keys are told apart with isVersionedKey and
// isListKey, never with VERSIONED_KEY_RES.
const KEY_GROUPS = Object.freeze([
  { group: 'lists', re: /^fct_(?:paving_|kiewit_|mansio_)?lists$/ },
  { group: 'crm', re: /^fct_crm_(?:people|companies|opportunities|fields|touches|status_log)$/ },
  // Kiewit and Mansio have the CRM's code on their pages but no CRM tab: a
  // list key here so that a change to one is refused in words (LIST_LEVELS).
  { group: 'crm', re: /^fct_(?:paving|kiewit|mansio)_crm_(?:people|companies|opportunities)$/ },
  { group: 'templates', re: /^fct_(?:kiewit_|mansio_)?conschedule_templates$/ },
  { group: 'scale', re: /^fct_(?:paving_|kiewit_|mansio_)?scale_manual$/ },
  { group: 'units', re: /^fct_(?:paving_|kiewit_|mansio_)?soe_units$/ },
  { group: 'lucius_fields', re: /^fct_lucius_fields$/ },
  { group: 'lucius_spots', re: /^fct_lucius_locations$/ },
]);
const LIST_KEY_RES = Object.freeze(KEY_GROUPS.map(g => g.re));

/** Whether `key` (company prefix off) is a list key this endpoint changes. */
const isListKey = key => LIST_KEY_RES.some(re => re.test(String(key || '')));

/** The build of the pages that first call the endpoint (MIN_LIST_REV, page-rev.js, is the floor G5 sets for whole saves). */
const LIST_ENDPOINT_REV = 6;
/**
 * The build of the pages that first change the CRM's records through the
 * endpoint too. A Turf page of build 6 renames a CRM pick list's value here,
 * then saves the CRM's records that used it whole (tracker.html
 * crmListRenameItem, _crmRewriteListValue): such a save is refused from G5
 * (MIN_LIST_REV), so its rename is refused as well (handlePost), and the
 * list and the records never name the value two ways.
 */
const CRM_RECORDS_ENDPOINT_REV = 7;

// ── Shapes ───────────────────────────────────────────────────────────────
// kind:  strings  a list of text, keyed by the text folded
//        named    a list of { name, ... }, keyed by the name folded;
//                 `fields` the ones an operation may set (null: any but name)
//        codes    cost codes { value, description }, keyed by the value trimmed
//        records  a list of { id, ... }, keyed by the id; any field but id
//        map      an object, keyed by its own keys
const TEXT = 'text', RATE = 'rate', STATE = 'state';
const strings = title => ({ kind: 'strings', title, noun: 'entries' });
const LIST_SHAPES = Object.freeze({
  field_types:  strings('Field Types'),
  // Was the job card's own Field Type list (2026-12-22, one day). The card
  // reads Field Types above now; kept so a tab opened before then can still
  // save what it sends. No page offers it.
  project_field_types: strings('Project Field Types'),
  // The Scope of Work picked on a job's card (Project Details, Turf and
  // Paving): tear out & replace, full conversion…, for reports and Mathis.
  scope_of_work: strings('Scope of Work'),
  job_classes:  strings('Job Classes'),
  infill_types: strings('Infill Types'),
  employees: { kind: 'named', title: 'Employees', noun: 'entries',
    fields: { job_class: TEXT, prevailing_rate: RATE, non_prevailing_rate: RATE } },
  equipment: { kind: 'named', title: 'Equipment', noun: 'entries', register: true,
    fields: { unit_cost: RATE } },
  suppliers: { kind: 'named', title: 'Suppliers', noun: 'entries', merge: true,
    fields: { state: STATE, address: TEXT, phone: TEXT, website: TEXT } },
  cost_codes: { kind: 'codes', title: 'Cost Codes', noun: 'entries', fields: { description: TEXT } },
});
// Turf's CRM pick lists, kept in Turf's lists record (tracker.html _CRM_LISTS).
const CRM_LISTS = Object.freeze({
  crm_contact_types: strings('CRM Contact Types'),
  crm_org_types:     strings('CRM Organization Types'),
  crm_field_types:   strings('CRM Field Types'),
  crm_turf_products: strings('CRM Turf Products'),
  crm_sources:       strings('CRM Sources'),
  crm_loss_reasons:  strings('CRM Loss Reasons'),
  crm_lead_contacts: strings('CRM Lead Contacts'),
});
const CRM_SEEDED_MARK = '_crm_lists_seeded';
const SEED_MAX_VALUES = 200;
const SEED_MAX_TEXT = 120;
const record = (title, noun, extra) => Object.assign({ kind: 'records', title, noun }, extra || {});
const CRM_RECORDS = Object.freeze({
  people: record('CRM People', 'people'),
  companies: record('CRM Companies', 'companies'),
  opportunities: record('CRM Opportunities', 'opportunities'),
  fields: record('CRM Fields', 'fields'),
  touches: record('CRM Touches', 'touches', { addOnly: true }),
  status_log: record('CRM Status Log', 'entries', { addOnly: true }),
});
// The CRM's two logs, trimmed as they are written (tracker.html's own rule,
// _CRM_TOUCH_DAYS and _CRM_TOUCH_MAX, _CRM_LOG_DAYS and _CRM_LOG_MAX): an
// entry older than `days` (by its `at`) goes, and past `max` the oldest. A
// page adds its entries and never removes the old ones itself.
const CRM_LOG_KEEP = Object.freeze({
  touches: Object.freeze({ days: 730, max: 5000 }),
  status_log: Object.freeze({ days: 400, max: 3000 }),
});
const ONE_LIST_SHAPES = Object.freeze({
  templates: record('Construction Templates', 'templates'),
  scale: record('Scale of Economy', 'entries'),
  units: { kind: 'map', title: 'Scale of Economy units', noun: 'unit settings' },
  lucius_fields: record('Lucius', 'fields'),
  lucius_spots: { kind: 'named', title: 'Lucius saved locations', noun: 'locations', fields: null },
});

/** What a key is: { key, group, division, crm? } (null where it is not a list key). */
function keyInfo(key) {
  const k = String(key || '');
  const g = KEY_GROUPS.find(x => x.re.test(k));
  if (!g) return null;
  const out = { key: k, group: g.group, division: divisionForKey(k) || 'turf' };
  if (g.group === 'crm') out.crm = k.replace(/^fct_(?:paving_|kiewit_|mansio_)?crm_/, '');
  return out;
}

/**
 * The lists of a key, closed: Map(list name → shape). A lists record holds
 * the nine lists, and Turf's the seven CRM pick lists too; every other key
 * is one list, named ''.
 */
function shapesFor(key) {
  const info = keyInfo(key);
  if (!info) return new Map();
  if (info.group === 'lists') {
    const m = new Map(Object.entries(LIST_SHAPES));
    if (info.division === 'turf') for (const [k, v] of Object.entries(CRM_LISTS)) m.set(k, v);
    return m;
  }
  if (info.group === 'crm') return new Map([['', CRM_RECORDS[info.crm]]]);
  return new Map([['', ONE_LIST_SHAPES[info.group]]]);
}

// ── Entries ──────────────────────────────────────────────────────────────
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isBlank = v => v === undefined || v === null || v === '';

/** An entry as the pages read it: a man, machine or supplier stored as bare text is { name }, a bare cost code { value, description: '' }. */
function normEntry(shape, raw) {
  if (!shape) return raw;
  if (shape.kind === 'named' && typeof raw === 'string') return { name: shape === LIST_SHAPES.suppliers ? supplierName(raw) : raw };
  if (shape.kind === 'codes' && (typeof raw === 'string' || typeof raw === 'number')) return { value: raw, description: '' };
  return raw;
}

/** The key that says which entry `norm` (normEntry's) is: '' where it has none. */
function entryKey(shape, norm) {
  switch (shape.kind) {
    case 'strings': return isBlank(norm) || typeof norm === 'object' ? '' : supplierKey(norm);
    case 'named': return isObj(norm) && typeof norm.name === 'string' ? supplierKey(norm.name) : '';
    case 'codes': return isObj(norm) && !isBlank(norm.value) ? String(norm.value).trim() : '';
    case 'records': return isObj(norm) && !isBlank(norm.id) && typeof norm.id !== 'object' ? String(norm.id) : '';
    default: return '';
  }
}
/** A key as an operation names it (`match`, `after`, a rename's `to`), in the form entryKey gives. */
function foldKey(shape, v) {
  if (isBlank(v) || typeof v === 'object') return '';
  switch (shape.kind) {
    case 'strings': case 'named': return supplierKey(v);
    case 'codes': return String(v).trim();
    default: return String(v);
  }
}

// Canonical form: object keys sorted, absent, null and '' alike (left out).
function canon(v) {
  if (Array.isArray(v)) return v.map(x => (isBlank(x) ? '' : canon(x)));
  if (isObj(v)) {
    const o = {};
    for (const k of Object.keys(v).sort()) if (!isBlank(v[k])) o[k] = canon(v[k]);
    return o;
  }
  return v;
}
/** An entry's canonical text (keys sorted, blanks left out): what a duplicate's tombstone is named by. */
const canonEntry = e => JSON.stringify(canon(e) === undefined ? null : canon(e));

const numberish = v => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));
/**
 * Whether two values are the same, canonically: absent, null and '' alike; a
 * number and the text of the same number alike (a rate stored as "25" is the
 * 25 sent); objects by their keys, in any order; lists in order.
 */
function sameValue(a, b) {
  if (isBlank(a) || isBlank(b)) return isBlank(a) && isBlank(b);
  if ((typeof a === 'number' || typeof b === 'number') && numberish(a) && numberish(b)) return Number(a) === Number(b);
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  }
  if (isObj(a) || isObj(b)) {
    if (!isObj(a) || !isObj(b)) return false;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) if (!sameValue(a[k], b[k])) return false;
    return true;
  }
  return a === b;
}
const sameEntry = (a, b) => sameValue(a, b);

// What of a lists record's entry a caller below level 3 is sent: as
// redactLists sends it in the whole record (money-redact.js), so the two can
// never differ: a man without his rates, a machine without its rate, a
// supplier as its name alone.
const REDACTED_LISTS = Object.freeze(['employees', 'equipment', 'suppliers']);
function shownEntry(info, list, entry, below3) {
  if (!below3 || entry === undefined || !info || info.group !== 'lists' || !REDACTED_LISTS.includes(list)) return entry;
  return redactLists({ [list]: [entry] })[list][0];
}

/** Below level 3 in the key's division (sales counts as below): mayPriceBid, the division's access checked first. */
const belowLevel3For = (key, payload) => !mayPriceBid(payload, divisionForKey(key) || 'turf');

// ── Levels (LIST_LEVELS) ─────────────────────────────────────────────────
// Each row: which operations it covers, who may make them in each division,
// and what anyone else is told (403). The division's access is checked
// first, then the level there (levelFor falls back to the account's role
// in a division it holds none in). A platform admin may make any of them
// but a change to a CRM the division does not have.
const L3 = ['level3', 'admin'];
const ANY = 'any';
const BASE_LISTS = Object.freeze(['employees', 'equipment', 'cost_codes', 'field_types', 'project_field_types', 'scope_of_work', 'job_classes', 'infill_types']);
const NO_CRM = 'This division has no CRM.';
const LIST_LEVELS = Object.freeze([
  { name: 'no CRM', when: (i) => i.group === 'crm' && (i.division === 'kiewit' || i.division === 'mansio'),
    allow: () => [], platform: false, words: NO_CRM },
  { name: 'Manage Lists', when: (i, list) => i.group === 'lists' && BASE_LISTS.includes(list),
    allow: () => L3, words: 'Manage Lists is changed by level 3 and admin only, so this was not saved.' },
  { name: 'supplier added by name', when: (i, list, op) => i.group === 'lists' && list === 'suppliers' && op.op === 'add',
    allow: d => (d === 'turf' ? ['level2', ...L3] : L3), words: 'The suppliers are changed by level 3 and admin only, so this was not saved.' },
  { name: 'suppliers', when: (i, list) => i.group === 'lists' && list === 'suppliers',
    allow: () => L3, words: 'The suppliers are changed by level 3 and admin only, so this was not saved.' },
  // The CRM's pick lists filled the first time a Turf page opens the CRM
  // (tracker.html _crmSeedLists): any Turf login may send it. Level 1 and 2
  // are not sent the lists (api/data/[key].js listsForCaller), and a page of
  // theirs from before 4f2e05f3 still sends it as it loads where the mark is
  // not set yet: answered ok and doing nothing (applyOps, ctx.crmReader), so
  // such a page shows no "not saved" and changes nothing it cannot read. The
  // CRM's own logins (sales, level 3, admin) fill only a list that is
  // missing or empty, and set the mark.
  { name: 'CRM seed', when: (i, list, op) => i.group === 'lists' && op.op === 'seed',
    allow: () => ANY, words: 'The CRM\'s lists are filled for Turf logins only.' },
  { name: 'CRM pick lists', when: (i, list) => i.group === 'lists' && has(CRM_LISTS, list),
    allow: () => ['sales', ...L3], words: 'The CRM\'s lists are changed by sales, level 3 and admin only, so this was not saved.' },
  { name: 'CRM', when: i => i.group === 'crm',
    allow: () => ['sales', ...L3], words: 'The CRM is changed by sales, level 3 and admin only, so this was not saved.' },
  { name: 'templates', when: i => i.group === 'templates',
    allow: d => (d === 'turf' ? ['sales', ...L3] : ['level2', ...L3]),
    words: i => `Construction templates are changed by ${i.division === 'turf' ? 'sales' : 'level 2'}, level 3 and admin only, so this was not saved.` },
  { name: 'scale entries', when: i => i.group === 'scale',
    allow: () => L3, words: 'Scale of Economy entries are changed by level 3 and admin only, so this was not saved.' },
  { name: 'units', when: i => i.group === 'units',
    allow: () => L3, words: 'The Scale of Economy units are changed by level 3 and admin only, so this was not saved.' },
  { name: 'Lucius', when: i => i.group === 'lucius_fields' || i.group === 'lucius_spots',
    allow: () => ['sales', ...L3], words: 'Lucius is changed by sales, level 3 and admin only, so this was not saved.' },
]);

/** What a caller is told who may not make `op` on `list` of `key`: null where it may. */
function levelRefusal(payload, key, list, op) {
  const info = keyInfo(key);
  if (!info) return 'This is not a list.';
  const row = LIST_LEVELS.find(r => r.when(info, list, op || {}));
  if (!row) return 'This list cannot be changed here.';
  const words = typeof row.words === 'function' ? row.words(info) : row.words;
  if (row.platform === false) return words;
  if (!hasDivisionAccess(payload, info.division)) return 'You do not have access to this division\'s lists, so this was not saved.';
  if (payload && payload.isPlatformAdmin) return null;
  const allow = row.allow(info.division);
  return allow === ANY || allow.includes(levelFor(payload, info.division)) ? null : words;
}

// Who may change some list key in a division (the job index's build header
// asks build 8 of them from G5): Turf sales, level 2, level 3 and admin;
// Paving sales, level 3 and admin; Kiewit and Mansio level 2, level 3 and
// admin; a platform admin everywhere. The division's access first.
const LIST_WRITERS = Object.freeze({
  turf: ['sales', 'level2', ...L3], paving: ['sales', ...L3], kiewit: ['level2', ...L3], mansio: ['level2', ...L3],
});
function mayWriteListsIn(payload, division) {
  if (!hasDivisionAccess(payload, division)) return false;
  if (payload.isPlatformAdmin) return true;
  return (LIST_WRITERS[division] || []).includes(levelFor(payload, division));
}

// ── Validating a request ─────────────────────────────────────────────────
const OPS = Object.freeze(['add', 'set', 'rename', 'remove', 'restore', 'seed']);
const RID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const MAX_OPS = 2000;
const MAX_BODY_BYTES = 1024 * 1024;
const TOO_LARGE = Object.freeze({ error: 'TooLarge', detail: 'This change is too large to send in one request.' });

const invalid = detail => ({ status: 400, body: { error: 'Invalid', detail } });
const unknownList = (key, list) => ({ status: 400, body: { error: 'Unknown list', detail: `There is no list "${String(list).slice(0, 60)}" in ${key}.` } });
// A name no entry, map key or field may have: set on a plain object it
// changes the object's prototype instead of adding a key, so the change
// would answer ok and store nothing (and a page reading it would do the same).
const PROTO = '__proto__';
const namesProto = o => isObj(o) && has(o, PROTO);

// `blank`: '' may name an entry saved with no name (an older page stored one
// for a row nobody typed in; { key: '', nth, of } one of several), so it can
// still be changed or removed. Never for a rename: nothing follows a blank
// name, and a supplier's rename would carry every record with no supplier.
function validMatch(m, blank) {
  if (typeof m === 'string') return blank || m.trim() !== '';
  if (typeof m === 'number') return Number.isFinite(m);
  if (isObj(m)) {
    return (typeof m.key === 'string' ? blank || m.key.trim() !== '' : typeof m.key === 'number' && Number.isFinite(m.key))
      && Number.isInteger(m.nth) && Number.isInteger(m.of) && m.nth >= 1 && m.of >= 1 && m.nth <= m.of;
  }
  return false;
}
function badField(shape, name, value) {
  const kind = shape.fields ? shape.fields[name] : TEXT;
  if (kind === RATE) return !(isBlank(value) || (numberish(value) && Number(value) >= 0)) ? `${name} must be a number of 0 or more` : null;
  if (kind === TEXT || kind === STATE) return !(isBlank(value) || typeof value === 'string') ? `${name} must be text` : null;
  return null;
}
// The fields of `obj` an operation may set on an entry of `shape`: an error, or null.
function badFields(shape, obj, { what }) {
  for (const k of Object.keys(obj)) {
    if (shape.kind === 'records' && k === 'id') return `${what} cannot set an entry's id`;
    if ((shape.kind === 'named') && k === 'name') return `${what} cannot set a name: rename the entry instead`;
    if (shape.kind === 'codes' && k === 'value') return `${what} cannot set a cost code's value: rename it instead`;
    if (shape.fields && !has(shape.fields, k)) return `${what} cannot set "${String(k).slice(0, 40)}" on this list`;
    if (shape.kind === 'records' || !shape.fields) continue;
    const bad = badField(shape, k, obj[k]);
    if (bad) return bad;
  }
  return null;
}
function badEntry(shape, entry) {
  switch (shape.kind) {
    case 'strings':
      return typeof entry === 'string' && entry.trim() !== '' ? null : 'an entry of this list is text';
    case 'named': {
      const e = typeof entry === 'string' && shape.fields ? { name: entry } : entry;
      if (!isObj(e) || typeof e.name !== 'string' || !e.name.trim()) return 'an entry of this list needs a name';
      const rest = Object.assign({}, e); delete rest.name;
      return badFields(shape, rest, { what: 'an entry' });
    }
    case 'codes': {
      const e = typeof entry === 'string' || typeof entry === 'number' ? { value: entry } : entry;
      if (!isObj(e) || isBlank(e.value) || typeof e.value === 'object' || !String(e.value).trim()) return 'a cost code needs a value';
      const rest = Object.assign({}, e); delete rest.value;
      return badFields(shape, rest, { what: 'a cost code' });
    }
    case 'records':
      return isObj(entry) && !isBlank(entry.id) && (typeof entry.id === 'string' || typeof entry.id === 'number') ? null : 'an entry of this list needs an id';
    case 'map':
      return isObj(entry) && typeof entry.key === 'string' && entry.key !== '' && entry.value !== undefined ? null : 'an entry of this list is { key, value }';
    default: return 'unknown list';
  }
}

/**
 * The request's body checked: { body } (rid, ops, atomic, force), or
 * { status, body } to answer. Every list it names is one of the key's
 * (shapesFor), and every operation well formed for its list.
 */
function readRequest(key, raw) {
  let b = raw;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = null; } }
  if (!isObj(b)) return invalid('The body must be { rid, ops }.');
  const extra = Object.keys(b).filter(k => !['rid', 'ops', 'atomic', 'force'].includes(k));
  if (extra.length) return invalid(`The body cannot carry "${extra[0].slice(0, 40)}".`);
  if (typeof b.rid !== 'string' || !RID_RE.test(b.rid)) return invalid('rid must be 1 to 80 letters, digits, ".", "_", ":" or "-".');
  if (!Array.isArray(b.ops) || !b.ops.length) return invalid('ops must be a list of one operation or more.');
  if (b.atomic !== undefined && typeof b.atomic !== 'boolean') return invalid('atomic must be true or false.');
  if (b.force !== undefined && typeof b.force !== 'boolean') return invalid('force must be true or false.');
  for (let i = 0; i < b.ops.length; i++) {
    if (!isObj(b.ops[i]) || !OPS.includes(b.ops[i].op)) return invalid(`Operation ${i + 1} is not one of ${OPS.join(', ')}.`);
  }
  let bytes = 0;
  try { bytes = Buffer.byteLength(JSON.stringify(b)); } catch { return invalid('The body could not be read.'); }
  if (b.ops.length > MAX_OPS || bytes > MAX_BODY_BYTES) return { status: 413, body: TOO_LARGE };
  const shapes = shapesFor(key);
  const info = keyInfo(key);
  for (let i = 0; i < b.ops.length; i++) {
    const op = b.ops[i];
    const at = `Operation ${i + 1}`;
    if (op.op === 'seed') {
      if (!(op.list === undefined || op.list === '')) return unknownList(key, op.list);
      if (!isObj(op.lists) || !Object.keys(op.lists).length) return invalid(`${at}: seed names its lists ({ lists: { <list>: [values] } }).`);
      for (const [list, values] of Object.entries(op.lists)) {
        if (!has(CRM_LISTS, list) || !shapes.has(list)) return unknownList(key, list);
        if (!Array.isArray(values) || values.length > SEED_MAX_VALUES
            || !values.every(v => typeof v === 'string' && v.trim() && v.length <= SEED_MAX_TEXT)) {
          return invalid(`${at}: a seeded list is at most ${SEED_MAX_VALUES} values, each text of at most ${SEED_MAX_TEXT} characters.`);
        }
      }
      continue;
    }
    if (typeof op.list !== 'string' || !shapes.has(op.list)) return unknownList(key, op.list);
    const shape = shapes.get(op.list);
    if (shape.addOnly && op.op !== 'add') return invalid(`${at}: ${shape.title} take additions only.`);
    if (namesProto(op.entry) || namesProto(op.fields) || (shape.kind === 'map' && op.op === 'add' && isObj(op.entry) && op.entry.key === PROTO)
        || (shape.kind === 'map' && (isObj(op.match) ? op.match.key : op.match) === PROTO)) {
      return invalid(`${at}: no entry or field can be named ${PROTO}.`);
    }
    if (op.op === 'add') {
      const bad = badEntry(shape, op.entry);
      if (bad) return invalid(`${at}: ${bad}.`);
      if (op.after !== undefined && op.after !== null && !(typeof op.after === 'string' || typeof op.after === 'number')) return invalid(`${at}: after names an entry.`);
      continue;
    }
    if (op.op === 'restore') {
      if (typeof op.recordId !== 'string' || !op.recordId) return invalid(`${at}: restore names the removed entry (recordId).`);
      continue;
    }
    const blankOk = op.op !== 'rename' && (shape.kind === 'strings' || shape.kind === 'named' || shape.kind === 'codes');
    if (!validMatch(op.match, blankOk)) return invalid(`${at}: match names an entry (its key, or { key, nth, of }).`);
    if (op.op === 'set') {
      if (shape.kind === 'map') {
        // `expect` is the value as read; absent (as null and '') for a key
        // the page's copy does not hold (a new unit setting).
        if (!has(op, 'value') || op.value === undefined) return invalid(`${at}: set needs the value.`);
        continue;
      }
      if (shape.kind === 'strings') return invalid(`${at}: an entry of ${shape.title} has no fields: rename it instead.`);
      if (!isObj(op.fields) || !Object.keys(op.fields).length) return invalid(`${at}: set needs fields.`);
      if (!isObj(op.expect)) return invalid(`${at}: set needs expect, the fields as they were read.`);
      const bad = badFields(shape, op.fields, { what: 'set' });
      if (bad) return invalid(`${at}: ${bad}.`);
      continue;
    }
    if (op.op === 'rename') {
      if (shape.kind === 'records' || shape.kind === 'map') return invalid(`${at}: the entries of ${shape.title} are not renamed: set their fields instead.`);
      if (typeof op.to !== 'string' || !op.to.trim()) return invalid(`${at}: rename needs the new name (to).`);
      if (op.merge !== undefined && typeof op.merge !== 'boolean') return invalid(`${at}: merge must be true or false.`);
      if (op.merge === true && !shape.merge) return invalid(`${at}: only suppliers are merged.`);
      continue;
    }
    // remove: `expect` is optional, any value.
  }
  return { body: { rid: b.rid, ops: b.ops, atomic: b.atomic === true, force: b.force === true }, info };
}

// ── Applying the operations (pure) ───────────────────────────────────────
const REGISTER_WORDS = 'This machine comes from the equipment register. Rename or remove it on the Equipment Rename page; its rate can be changed on this division\'s equipment list.';
const SAME_SUPPLIER_WORDS = 'This is the same supplier: there is nothing to merge.';
const NOTHING_TO_RESTORE = 'There is nothing to put back: no removed entry of that name is kept.';
const RENAMED_NOT_REMOVED = 'This entry was renamed, not removed: rename it back instead.';

const sha12 = text => crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
/** The record id a removed or renamed entry's tombstone has: its key, or for one of several with that key, the key and a hash of the entry. */
const dupRecordId = (key, norm) => `${key}#${sha12(canonEntry(norm))}`;
const scopeOf = (key, list) => `${key}/${list}`;
const tombKey = (scope, id) => `${scope}\u0000${id}`;

// The display text an entry is named by (a rename's `from`).
function displayOf(shape, norm) {
  if (shape.kind === 'strings') return String(norm);
  if (shape.kind === 'named') return isObj(norm) ? String(norm.name) : '';
  if (shape.kind === 'codes') return isObj(norm) ? String(norm.value) : '';
  return '';
}
// The entry `norm` with its display text set to `to`.
function relabelled(shape, norm, to) {
  if (shape.kind === 'strings') return to;
  if (shape.kind === 'named') return Object.assign({}, norm, { name: to });
  if (shape.kind === 'codes') return Object.assign({}, norm, { value: to });
  return norm;
}
// An added entry as it is stored.
function newEntry(shape, entry, { nameOnly }) {
  switch (shape.kind) {
    case 'strings': return entry.trim();
    case 'named': {
      const e = typeof entry === 'string' ? { name: entry } : Object.assign({}, entry);
      e.name = e.name.trim();
      if (nameOnly) return { name: e.name };
      if (typeof e.state === 'string' && shape.fields && shape.fields.state === STATE) e.state = e.state.toUpperCase();
      for (const k of Object.keys(e)) if (shape.fields && shape.fields[k] === RATE && numberish(e[k])) e[k] = Number(e[k]);
      return e;
    }
    case 'codes': {
      const e = typeof entry === 'string' || typeof entry === 'number' ? { value: entry, description: '' } : Object.assign({ description: '' }, entry);
      e.value = String(e.value).trim();
      return e;
    }
    default: return entry;
  }
}
const fieldValue = (shape, k, v) => {
  if (!shape.fields) return v;
  if (shape.fields[k] === STATE && typeof v === 'string') return v.toUpperCase();
  if (shape.fields[k] === RATE && numberish(v)) return Number(v);
  return v;
};

/**
 * Apply `ops` (readRequest's) to `stored`, the key's value as read, and say
 * what each did. Pure: the tombstones it may need are handed in.
 *   ctx.key         the key (company prefix off)
 *   ctx.below3      the caller is below level 3 there (a supplier added by
 *                   such a caller keeps its name alone)
 *   ctx.tombstones  Map(tombKey(scope, record_id) → { reason, moved_to, snapshot, parent_id })
 *                   of the entries the operations name
 *   ctx.atomic      a followed tombstone answers Conflict
 *   ctx.now         the time a log is trimmed by (CRM_LOG_KEEP; default now)
 *   ctx.crmReader   false: the caller is not sent the CRM's pick lists
 *                   (auth.js crmReaderIn), and its seed is answered ok and
 *                   does nothing (below)
 * Returns { value, changed, results, tombs, lifts, counts, problem? }:
 *   results  one per operation: { status, list, key, nth?, entry?, followed?,
 *            count?, duplicates?, detail?, rename? }. `key` (and `nth`) say
 *            where the entry stands now; `rename` the supplier names a
 *            rename moved ({ from, to }).
 *   tombs    the tombstones to write ({ scope, record_id, reason, moved_to,
 *            snapshot, parent_id }); `lifts` those to delete ({ scope, record_id })
 *   counts   per list { T (stored), R (removed: removes and merges), A (added) }
 *   problem  set where the stored value is not of the key's shape (nothing applied)
 */
function applyOps(stored, ops, ctx) {
  const key = ctx.key;
  const shapes = shapesFor(key);
  const info = keyInfo(key);
  const isRecord = info.group === 'lists';
  const single = shapes.get('');
  const tombstones = ctx.tombstones || new Map();
  // The stored value's own shape.
  if (stored !== null && stored !== undefined) {
    const ok = isRecord || (single && single.kind === 'map') ? isObj(stored) : Array.isArray(stored);
    if (!ok) return { problem: 'shape' };
  }
  const listNames = new Set();
  // A seed from a caller who is not sent the CRM's pick lists touches none.
  const seedsNothing = ctx.crmReader === false;
  for (const op of ops) {
    if (op.op === 'seed') { if (!seedsNothing) Object.keys(CRM_LISTS).forEach(l => listNames.add(l)); }
    else listNames.add(op.list);
  }
  if (isRecord) {
    for (const l of listNames) {
      const v = isObj(stored) ? stored[l] : undefined;
      if (v !== undefined && v !== null && !Array.isArray(v)) return { problem: 'shape' };
    }
  }

  // Working copies, made on first use: each list's entries as
  // { raw, norm, key, changed }, or the map as a copy.
  const work = new Map();
  const counts = {};
  function state(list) {
    if (work.has(list)) return work.get(list);
    const shape = shapes.get(list);
    const src = isRecord ? (isObj(stored) ? stored[list] : undefined) : stored;
    let st;
    if (shape.kind === 'map') {
      // No prototype: every stored key is copied as a key (__proto__ too, if
      // a whole save ever stored one), never dropped by the copy.
      const map = Object.create(null);
      if (isObj(src)) for (const k of Object.keys(src)) map[k] = src[k];
      st = { shape, map, touched: false };
      counts[list] = { T: Object.keys(st.map).length, R: 0, A: 0 };
    } else {
      const items = (Array.isArray(src) ? src : []).map(raw => {
        const norm = normEntry(shape, raw);
        return { raw, norm, key: entryKey(shape, norm), changed: false };
      });
      st = { shape, items, touched: false, present: Array.isArray(src) };
      counts[list] = { T: items.length, R: 0, A: 0 };
    }
    work.set(list, st);
    return st;
  }

  const pending = new Map();      // tombKey → { write } | { lift }
  const targets = new Map();      // `${list}\u0000${key}` → status of the operation meant to make or reach it
  const results = [];
  let changed = false;
  let seeded = null;

  const tombFor = (scope, id) => {
    const p = pending.get(tombKey(scope, id));
    if (p) return p.write || null;
    return tombstones.get(tombKey(scope, id)) || null;
  };
  const writeTomb = t => pending.set(tombKey(t.scope, t.record_id), { write: t });
  const liftTomb = (scope, id) => pending.set(tombKey(scope, id), { lift: { scope, record_id: id } });

  // The stored entries under `key` (indices), and which one `match` means.
  const indicesOf = (st, k) => st.items.reduce((a, it, i) => (it.key === k ? a.concat(i) : a), []);
  function find(st, match) {
    const shape = st.shape;
    const k = foldKey(shape, isObj(match) ? match.key : match);
    if (shape.kind === 'map') return { key: k, index: has(st.map, k) ? 0 : -1, count: has(st.map, k) ? 1 : 0 };
    const idx = indicesOf(st, k);
    const of = isObj(match) ? match.of : 1;
    const nth = isObj(match) ? match.nth : 1;
    if (!idx.length) return { key: k, index: -1, count: 0 };
    if (idx.length !== of) return { key: k, recount: true, count: idx.length, indices: idx };
    return { key: k, index: idx[nth - 1], count: idx.length, nth: idx.length > 1 ? nth : undefined };
  }
  const entryAt = (st, i) => (st.shape.kind === 'map' ? undefined : st.items[i].norm);
  const predecessorOf = (st, i) => (i > 0 ? st.items[i - 1].key : '');
  const recordIdOf = (st, f) => (f.count > 1 ? dupRecordId(f.key, st.items[f.index].norm) : f.key);
  const removeAt = (st, i) => { st.items.splice(i, 1); st.touched = true; };
  const replaceAt = (st, i, norm) => {
    st.items[i] = { raw: norm, norm, key: entryKey(st.shape, norm), changed: true };
    st.touched = true;
  };
  const insertAt = (st, norm, afterKey) => {
    const item = { raw: norm, norm, key: entryKey(st.shape, norm), changed: true };
    if (afterKey === undefined) st.items.push(item);
    else if (afterKey === null) st.items.unshift(item);
    else {
      const i = st.items.findIndex(it => it.key === afterKey);
      if (i < 0) st.items.push(item); else st.items.splice(i + 1, 0, item);
    }
    st.touched = true;
  };
  // An operation whose entry is gone: its tombstone, followed once where
  // the entry was renamed ({ moved, index, key } at the new key).
  function gone(st, list, k) {
    const t = tombFor(scopeOf(key, list), k);
    if (!t || t.reason !== 'moved' || !t.moved_to) return { tomb: t };
    const f = find(st, t.moved_to);
    return { tomb: t, moved: true, to: t.moved_to, found: f };
  }

  for (const op of ops) {
    if (op.op === 'seed' && seedsNothing) {
      // From a caller who is not sent the CRM's pick lists (level 1 and 2: a
      // page of theirs from before 4f2e05f3 fills them as it loads): answered
      // ok, and nothing filled, no list made, no mark set. It cannot read what
      // it would fill, so it fills nothing: the first page of a login that
      // has the CRM (sales, level 3, admin) fills them with the CRM's own
      // starting values, as before. Answered ok, so the old page shows no
      // "not saved".
      results.push({ status: 'ok', list: '', key: CRM_SEEDED_MARK });
      continue;
    }
    if (op.op === 'seed') {
      // Turf's CRM pick lists, as the page's _crmSeedLists fills them: once
      // (the marker), each named list that is missing or empty from the
      // values sent; after that, only a missing list made empty.
      const base = isObj(stored) ? stored : {};
      const marked = Boolean((seeded || base)[CRM_SEEDED_MARK]);
      for (const l of Object.keys(CRM_LISTS)) {
        const st = state(l);
        const sent = op.lists && Array.isArray(op.lists[l]) ? op.lists[l] : null;
        if (!marked && sent && !st.items.length) {
          st.items = sent.map(v => ({ raw: v, norm: v, key: entryKey(st.shape, v), changed: true }));
          st.touched = true; st.present = true;
        } else if (!st.present) {
          st.present = true; st.touched = true;
        }
      }
      if (!marked) { seeded = { [CRM_SEEDED_MARK]: true }; changed = true; }
      if (Object.keys(CRM_LISTS).some(l => work.get(l).touched)) changed = true;
      results.push({ status: 'ok', list: '', key: CRM_SEEDED_MARK });
      continue;
    }
    const list = op.list;
    const st = state(list);
    const shape = st.shape;
    const res = { list };
    const tKey = m => `${list}\u0000${foldKey(shape, isObj(m) ? m.key : m)}`;

    // A later operation on an entry an earlier one of this request was to
    // make or reach, and did not: skipped.
    if ((op.op === 'set' || op.op === 'rename' || op.op === 'remove') && targets.has(tKey(op.match))
        && targets.get(tKey(op.match)) !== 'ok') {
      results.push(Object.assign(res, { status: 'skipped', key: foldKey(shape, isObj(op.match) ? op.match.key : op.match) }));
      continue;
    }

    if (op.op === 'add') {
      const norm = newEntry(shape, shape.kind === 'map' ? op.entry.value : op.entry,
        { nameOnly: ctx.below3 && shape === LIST_SHAPES.suppliers });
      const k = shape.kind === 'map' ? op.entry.key : entryKey(shape, norm);
      res.key = k;
      if (shape.kind === 'map' ? has(st.map, k) : indicesOf(st, k).length) {
        Object.assign(res, { status: 'exists' });
      } else {
        if (shape.kind === 'map') { st.map[k] = norm; st.touched = true; }
        else insertAt(st, norm, op.after === undefined ? undefined : op.after === null ? null : foldKey(shape, op.after));
        liftTomb(scopeOf(key, list), k);
        counts[list].A++;
        changed = true;
        res.status = 'ok';
      }
      targets.set(`${list}\u0000${k}`, res.status);
      results.push(res);
      continue;
    }

    if (op.op === 'restore') {
      const scope = scopeOf(key, list);
      const t = tombFor(scope, op.recordId);
      const snap = t ? (shape.kind === 'map' ? t.snapshot : normEntry(shape, t.snapshot)) : undefined;
      const k = t && snap !== undefined && snap !== null
        ? (shape.kind === 'map' ? String(op.recordId).replace(/#[0-9a-f]{12}$/, '') : entryKey(shape, snap))
        : String(op.recordId).replace(/#[0-9a-f]{12}$/, '');
      res.key = k;
      const storedNow = shape.kind === 'map' ? (has(st.map, k) ? st.map[k] : undefined)
        : (indicesOf(st, k).length ? st.items[indicesOf(st, k)[0]].norm : undefined);
      if (storedNow !== undefined) {
        res.status = t && snap !== undefined && sameEntry(storedNow, snap) ? 'ok' : 'exists';
      } else if (!t || snap === undefined || snap === null) {
        Object.assign(res, { status: 'refused', detail: NOTHING_TO_RESTORE });
      } else if (t.reason !== 'deleted') {
        Object.assign(res, { status: 'refused', detail: RENAMED_NOT_REMOVED });
      } else {
        if (shape.kind === 'map') { st.map[k] = snap; st.touched = true; }
        else {
          const pred = t.parent_id;
          const after = pred === '' ? null : (pred && st.items.some(it => it.key === pred) ? pred : undefined);
          insertAt(st, snap, after);
        }
        liftTomb(scope, op.recordId);
        counts[list].A++;
        changed = true;
        res.status = 'ok';
      }
      targets.set(`${list}\u0000${k}`, res.status);
      results.push(res);
      continue;
    }

    // set, rename, remove: the entry the operation names.
    const f = find(st, op.match);
    res.key = f.key;
    if (f.recount) {
      Object.assign(res, { status: 'Recount', count: f.count, duplicates: f.indices.map(i => st.items[i].norm) });
      results.push(res);
      continue;
    }
    let at = f;
    let followed = null;
    if (f.index < 0 && op.op === 'set' && shape.kind === 'map' && isBlank(op.expect)) {
      // A map key the page read as absent (a new unit setting): stored
      // absent is what it expected, so the set lands and makes the key, as
      // an add would. A tombstone of the key is lifted: this page never saw
      // the setting that was cleared, so this is a new setting, not an edit
      // of a removed one (that sends the value it read as expect, and is
      // told Deleted).
      if (isBlank(op.value)) Object.assign(res, { status: 'ok' });
      else {
        st.map[f.key] = op.value; st.touched = true;
        liftTomb(scopeOf(key, list), f.key);
        counts[list].A++;
        changed = true;
        Object.assign(res, { status: 'ok', entry: op.value });
      }
      results.push(res);
      continue;
    }
    if (f.index < 0) {
      const g = gone(st, list, f.key);
      if (!g.moved) {
        res.status = op.op === 'remove' ? 'alreadyGone' : 'Deleted';
        if (op.op === 'rename') targets.set(`${list}\u0000${foldKey(shape, op.to)}`, res.status);
        results.push(res);
        continue;
      }
      followed = g.to;
      res.followed = followed;
      res.key = g.to;
      at = g.found;
      if (at.recount) {
        Object.assign(res, { status: 'Recount', count: at.count, duplicates: at.indices.map(i => st.items[i].norm) });
        results.push(res);
        continue;
      }
      if (at.index < 0) {
        res.status = op.op === 'remove' ? 'alreadyGone' : 'Deleted';
        results.push(res);
        continue;
      }
      if (at.nth) res.nth = at.nth;
      // The card named the old name: Mathis is shown the entry as it is now.
      if (ctx.atomic) {
        Object.assign(res, { status: 'Conflict', entry: entryAt(st, at.index) });
        results.push(res);
        continue;
      }
      if (op.op === 'rename' && foldKey(shape, op.to) === g.to) {
        // The same change: its own earlier landing, or a colleague's
        // identical rename. The records' half is finished again (a supplier).
        Object.assign(res, { status: 'ok', entry: entryAt(st, at.index) });
        if (shape === LIST_SHAPES.suppliers) {
          const was = g.tomb && g.tomb.snapshot !== undefined ? displayOf(shape, normEntry(shape, g.tomb.snapshot)) : '';
          if (was) res.rename = { from: was, to: op.to.trim() };
        }
        targets.set(`${list}\u0000${g.to}`, 'ok');
        results.push(res);
        continue;
      }
      if (op.op === 'rename' || op.op === 'remove') {
        Object.assign(res, { status: 'Conflict', entry: entryAt(st, at.index) });
        if (op.op === 'rename') targets.set(`${list}\u0000${foldKey(shape, op.to)}`, 'Conflict');
        results.push(res);
        continue;
      }
    } else if (f.nth) res.nth = f.nth;

    const i = at.index;
    const item = shape.kind === 'map' ? null : st.items[i];
    const cur = shape.kind === 'map' ? st.map[at.key] : item.norm;
    // A machine from the equipment register keeps the sheet's name, and stays
    // on the list while the register has it there; its rate is the
    // division's to set (equipment-rename.js registerEl keeps it, marked
    // own_rate, through later saves and loads of the sheet).
    const rateOnly = op.op === 'set' && shape.kind !== 'map' && isObj(op.fields)
      && Object.keys(op.fields).length > 0 && Object.keys(op.fields).every(k => k === 'unit_cost');
    if (shape.register && isObj(cur) && cur.register === true && !rateOnly) {
      Object.assign(res, { status: 'refused', detail: REGISTER_WORDS, entry: cur });
      if (op.op === 'rename') targets.set(`${list}\u0000${foldKey(shape, op.to)}`, 'refused');
      results.push(res);
      continue;
    }

    if (op.op === 'set') {
      if (shape.kind === 'map') {
        if (sameValue(cur, op.value)) Object.assign(res, { status: 'ok', entry: cur });
        else if (sameValue(cur, op.expect)) {
          st.map[at.key] = op.value; st.touched = true; changed = true;
          Object.assign(res, { status: 'ok', entry: op.value });
        } else Object.assign(res, { status: 'Conflict', entry: cur });
        results.push(res);
        continue;
      }
      const curObj = isObj(cur) ? cur : {};
      const next = {};
      let conflict = false;
      for (const [k, v] of Object.entries(op.fields)) {
        const want = fieldValue(shape, k, v);
        if (sameValue(curObj[k], want)) continue;
        if (sameValue(curObj[k], op.expect[k])) next[k] = want;
        else { conflict = true; break; }
      }
      if (conflict) Object.assign(res, { status: 'Conflict', entry: cur });
      else if (!Object.keys(next).length) Object.assign(res, { status: 'ok', entry: cur });
      else {
        const norm = Object.assign({}, curObj, next);
        if (shape.register && curObj.register === true && 'unit_cost' in next) norm.own_rate = true;
        replaceAt(st, i, norm);
        changed = true;
        Object.assign(res, { status: 'ok', entry: norm });
      }
      results.push(res);
      continue;
    }

    if (op.op === 'remove') {
      if (op.expect !== undefined) {
        const exp = shape.kind === 'map' ? op.expect : normEntry(shape, op.expect);
        const seen = e => shownEntry(info, list, e, ctx.below3);
        if (!sameEntry(seen(cur), seen(exp))) {
          Object.assign(res, { status: 'Conflict', entry: cur });
          results.push(res);
          continue;
        }
      }
      const scope = scopeOf(key, list);
      if (shape.kind === 'map') {
        delete st.map[at.key]; st.touched = true;
        writeTomb({ scope, record_id: at.key, reason: 'deleted', moved_to: null, snapshot: cur, parent_id: null });
      } else {
        writeTomb({ scope, record_id: recordIdOf(st, at), reason: 'deleted', moved_to: null, snapshot: item.raw, parent_id: predecessorOf(st, i) });
        removeAt(st, i);
      }
      counts[list].R++;
      changed = true;
      Object.assign(res, { status: 'ok', removed: true });
      delete res.nth;
      results.push(res);
      continue;
    }

    // rename
    const to = op.to.trim();
    const toKey = foldKey(shape, to);
    const scope = scopeOf(key, list);
    const from = displayOf(shape, cur);
    if (toKey === at.key) {
      // A relabel: the same entry, its display text set in place. No
      // tombstone, never `exists`, never a merge.
      if (op.merge === true) {
        Object.assign(res, { status: 'refused', detail: SAME_SUPPLIER_WORDS, entry: cur });
        results.push(res);
        continue;
      }
      let norm = cur;
      if (from !== to) {
        norm = relabelled(shape, cur, to);
        replaceAt(st, i, norm);
        changed = true;
      }
      Object.assign(res, { status: 'ok', entry: norm });
      if (shape === LIST_SHAPES.suppliers) res.rename = { from, to };
      targets.set(`${list}\u0000${toKey}`, 'ok');
      results.push(res);
      continue;
    }
    const there = indicesOf(st, toKey);
    if (there.length) {
      if (op.merge !== true) {
        Object.assign(res, { status: 'exists', key: toKey, entry: st.items[there[0]].norm });
        delete res.nth;
        targets.set(`${list}\u0000${toKey}`, 'exists');
        results.push(res);
        continue;
      }
      // A merge: the renamed entry goes, the other stays (a remove, as the
      // remove rule counts it).
      const kept = st.items[there[0]].norm;
      writeTomb({ scope, record_id: recordIdOf(st, at), reason: 'moved', moved_to: toKey, snapshot: item.raw, parent_id: predecessorOf(st, i) });
      removeAt(st, i);
      counts[list].R++;
      changed = true;
      Object.assign(res, { status: 'ok', key: toKey, entry: kept });
      delete res.nth;
      if (shape === LIST_SHAPES.suppliers) res.rename = { from, to: displayOf(shape, kept) };
      targets.set(`${list}\u0000${toKey}`, 'ok');
      results.push(res);
      continue;
    }
    const norm = relabelled(shape, cur, to);
    writeTomb({ scope, record_id: recordIdOf(st, at), reason: 'moved', moved_to: toKey, snapshot: item.raw, parent_id: predecessorOf(st, i) });
    liftTomb(scope, toKey);
    replaceAt(st, i, norm);
    changed = true;
    Object.assign(res, { status: 'ok', key: toKey, entry: norm });
    delete res.nth;
    if (shape === LIST_SHAPES.suppliers) res.rename = { from, to };
    targets.set(`${list}\u0000${toKey}`, 'ok');
    results.push(res);
  }

  // A CRM log written: trimmed by its rule (no tombstones: nobody removed
  // these, they aged out).
  const keep = info.group === 'crm' ? CRM_LOG_KEEP[info.crm] : null;
  if (keep && changed && work.has('')) {
    const st = work.get('');
    const cutoff = (ctx.now !== undefined ? Number(ctx.now) : Date.now()) - keep.days * 86400000;
    const kept = st.items.filter(it => isObj(it.norm) && Date.parse(it.norm.at) >= cutoff).slice(-keep.max);
    if (kept.length !== st.items.length) { st.items = kept; st.touched = true; }
  }

  // The value to store: each list changed written back, its changed entries
  // as records and every other entry exactly as stored.
  let value = stored;
  if (changed) {
    const listOut = st => (st.shape.kind === 'map' ? st.map : st.items.map(it => (it.changed ? it.norm : it.raw)));
    if (isRecord) {
      value = Object.assign({}, isObj(stored) ? stored : {});
      for (const [l, st] of work) if (st.touched) value[l] = listOut(st);
      if (seeded) Object.assign(value, seeded);
    } else {
      const st = work.get('');
      value = st ? listOut(st) : stored;
    }
  }
  const tombs = [], lifts = [];
  for (const p of pending.values()) {
    if (p.write) tombs.push(p.write); else lifts.push(p.lift);
  }
  return { value, changed, results, tombs, lifts, counts };
}

/**
 * The remove rule, in place of the whole-copy wipe guards: a request that
 * removes 3 or more entries of one list (a merge counts) and leaves fewer
 * than half of what it held is refused as a whole, unless `force`. Answers
 * the refusal in the shape refuseWipe takes ({ T, K, A, body }), or null.
 */
function removeRule(key, counts) {
  const shapes = shapesFor(key);
  for (const [list, c] of Object.entries(counts || {})) {
    const R = c.R;
    if (R >= 3 && 2 * (c.T - R) < c.T) {
      const shape = shapes.get(list) || { noun: 'entries', title: list };
      const K = c.T - R;
      return {
        T: c.T, K, A: c.A,
        body: {
          error: 'Reload',
          detail: `Not saved: this would remove ${R} of the ${c.T} ${shape.noun} in ${shape.title}, leaving ${K}. Reload the page and check the list.`,
          wipe: { stored: c.T, kept: K, added: c.A },
        },
      };
    }
  }
  return null;
}

// ── A whole save that names a version (api/data/[key].js) ────────────────
const listConflictBody = () => ({
  error: 'Conflict',
  detail: 'This list was changed by someone else since this page read it, so this save was not written.',
});

/**
 * The version a whole save or merge of a list key was read at:
 *   { base: '<version>' }  sent
 *   { base: null }         none sent (absent or null): as before
 *   { error }              not a version as handed out, or sent with
 *                          baseUpdatedAt (400). baseUpdatedAt alone is left
 *                          to the handler's own check.
 */
function readListBase(body, key) {
  const b = isObj(body) ? body : {};
  if (!isListKey(key) || b.baseVersion === undefined || b.baseVersion === null) return { base: null };
  if (b.baseUpdatedAt !== undefined && b.baseUpdatedAt !== null) {
    return { error: 'Send one base: baseVersion, or baseUpdatedAt, not both.' };
  }
  if (!isVersion(b.baseVersion)) {
    return { error: '`baseVersion` must be a version as read with versions=1 (for example 2026-12-19T17:04:44.113377Z).' };
  }
  return { base: b.baseVersion };
}

/** Before a write on a version: answers 409 Conflict, and returns true, where there is no row or it is at another version. */
function refuseListOnBase(res, row, { base }) {
  if (row && row.exists && row.version === base) return false;
  res.status(409).json(listConflictBody());
  return true;
}

/**
 * The answer to a write on a list key's version that wrote nothing: the key
 * read again and weighed. Another version: Conflict. No row: `missing`, else
 * Conflict. A stored null: `nulled` where given. Still at the base: where
 * the value is not an object, `notObject`; else Refused (a condition the
 * read does not show; sent again it would be refused again).
 */
async function listMissAnswer(sql, scopedKey, res, { base, key, missing, nulled, notObject }) {
  const row = await readVersioned(sql, scopedKey);
  const what = weigh(row, { base, key, nulled });
  if (what === 'missing') return missing ? missing(res) : res.status(409).json(listConflictBody());
  if (what === 'deleted') return nulled(res);
  if (what === 'conflict') return res.status(409).json(listConflictBody());
  if (notObject && !isObj(row.value)) return notObject(res);
  return res.status(409).json(REFUSED);
}

// ── A whole save of a list, or a merge into one (api/data/[key].js) ─────
/**
 * What a caller is told who may not save `key` whole, or merge into it:
 * null where it may. A whole save replaces every list the key holds, so the
 * caller must be allowed to change each of them (LIST_LEVELS, as the
 * endpoint holds one change: the API is no looser than it). A lists record
 * refused for the caller's level is told so in the words a whole save of
 * one was refused in before (lists-keep.js LIST_REFUSALS.whole).
 */
function wholeSaveRefusal(payload, key) {
  const info = keyInfo(key);
  if (!info) return null;
  for (const list of shapesFor(key).keys()) {
    const words = levelRefusal(payload, key, list, { op: 'set' });
    if (!words) continue;
    return info.group === 'lists' && hasDivisionAccess(payload, info.division) ? LIST_REFUSALS.whole.detail : words;
  }
  return null;
}

/**
 * The units (map keys) whose setting differs between two maps of the Scale
 * of Economy units, compared as the endpoint compares them (sameValue:
 * blank and absent alike). A map that is not an object is read as none.
 */
function unitKeysChanged(stored, sent) {
  const a = isObj(stored) ? stored : {};
  const b = isObj(sent) ? sent : {};
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter(k => !sameValue(a[k], b[k]));
}

// ── What a unit was set to before its latest change ────────────────────
/**
 * Each change of a Scale of Economy unit is noted beside the stored map:
 * what the unit was set to before it and after it (record_tombstones, kind
 * unit_was, one row a unit of a key, replaced by the unit's next change),
 * in the statement that writes the change. Noted by the endpoint's set,
 * add, remove or restore of a unit (runOps) and by a build 5 to 7 tab's
 * map taken below (saveOldUnitMap). Not swept: one row a unit. A whole save
 * on a version (no page sends one for the units) notes nothing, so a note
 * whose `became` is not the setting stored now is not of the latest change,
 * and is not weighed.
 *   snapshot  { was, became, build }: the settings (null where none), and
 *             the build of the page that made the change
 *   via       'page' or 'mathis' (the endpoint), 'old_page' (saveOldUnitMap)
 */
const UNIT_WAS = 'unit_was';
const settingOf = v => (isBlank(v) ? null : v);
/** The notes of the units whose setting differs between two maps (unitKeysChanged). */
function unitNotes(before, after, build) {
  const a = isObj(before) ? before : {};
  const b = isObj(after) ? after : {};
  return unitKeysChanged(a, b).map(k => ({
    record_id: k,
    snapshot: { was: settingOf(a[k]), became: settingOf(b[k]), build: Number.isFinite(build) ? build : null },
  }));
}
/**
 * Whether an older tab's map, differing from the stored one in the one
 * `unit`, would put that unit back as it was before its latest change: the
 * note of that change (`note`, the unit_was row) is of the setting stored
 * now, and the map sends the setting from before it. Such a tab read the
 * map before that change and did not change the unit itself: it sends its
 * whole copy when the person leaves any unit's box, changed or not, so a
 * colleague's change (or clear) would be taken back with nobody told. Not
 * where the latest change was this login's own, from an older page of the
 * same build (the person setting a unit back on the tab that changed it).
 */
function undoesLatestChange(note, stored, sent, unit, who, build) {
  if (!note || !isObj(note.snapshot)) return false;
  const s = note.snapshot;
  if (!sameValue(s.became, isObj(stored) ? stored[unit] : undefined)) return false;
  if (!sameValue(s.was, sent[unit])) return false;
  if (note.via === 'old_page' && who !== null && note.deleted_by === who && s.build === build) return false;
  return true;
}

/**
 * A whole map of the Scale of Economy units, saved without a version by a
 * page of build 5, 6 or 7 (owner's call 2026-12-20, "Save if up to date").
 * Such a page sets a unit, saves the jobs' bid units of that code beside
 * it, and its job saves are taken (the job floor stays 5): refused every
 * map, it would leave the jobs with the unit and the map without. So the
 * map is taken where it differs from the stored one in one unit at most,
 * the person's own change on a copy that is up to date: the stored map is
 * written with that one unit as sent (set, or cleared), on the version
 * read, and read and weighed again where another save got in between
 * (CAS_ATTEMPTS). Where it differs in two or more, the page's copy is older
 * than what is stored and would put back what a colleague changed: refused
 * with the reload line (409, which every such page shows as not kept),
 * logged, nothing written. So is a map whose one differing unit it would put
 * back as it was before that unit's latest change (undoesLatestChange):
 * that difference is a colleague's change the tab never read, not the
 * person's own. The same unit set by both: the later save stands (such a
 * page sends no time of its change, so the one that arrives later).
 * Answered { ok: true } as before; a failed read or write, 503, nothing
 * written (or, once the write was sent, maybe written).
 */
async function saveOldUnitMap(sql, req, res, payload, key, scopedKey, sent) {
  const refuse = why => refuseOldPage(res, req, payload, `a save of ${key} that ${why} (a page from before the units were saved one at a time)`);
  if (!isObj(sent) || namesProto(sent)) return refuse('is not a map of units');
  const co = payload.companyCode;
  const who = String(payload.username || '') || null;
  const build = pageRev(req);
  const division = divisionForKey(key) || 'turf';
  let writeSent = false;
  try {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      if (attempt) await waitBeforeAttempt(attempt);
      const row = await readVersioned(sql, scopedKey);
      const stored = row.exists ? row.value : null;
      if (stored !== null && stored !== undefined && (!isObj(stored) || namesProto(stored))) return refuse('is over a stored value that is not a map of units');
      const changed = unitKeysChanged(stored, sent);
      if (changed.length > 1) return refuse(`differs from the stored map in ${changed.length} units`);
      if (!changed.length) return res.json({ ok: true });
      const unit = changed[0];
      const [note] = await sql`
        SELECT snapshot, deleted_by, via FROM record_tombstones
         WHERE company_code = ${co} AND kind = 'unit_was' AND scope = ${key} AND record_id = ${unit}
      `;
      if (undoesLatestChange(note, stored, sent, unit, who, build)) {
        return refuse(`would set the unit "${unit}" back as it was before its latest change`);
      }
      const next = Object.assign(Object.create(null), isObj(stored) ? stored : {});
      if (isBlank(sent[unit])) delete next[unit];
      else next[unit] = sent[unit];
      if (typeof hooks._beforeWrite === 'function') await hooks._beforeWrite({ attempt, read: row.version, key, scopedKey });
      const value = JSON.stringify(next);
      const notes = JSON.stringify(unitNotes(stored, next, build));
      writeSent = true;
      const wrote = row.exists
        ? await sql`
            WITH w AS (
              UPDATE app_data
              SET value = ${value}::jsonb,
                  updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')
              WHERE key = ${scopedKey} AND updated_at = ${row.version}::timestamptz
              RETURNING 1 AS ok
            ), u AS (
              INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
              SELECT ${co}, 'unit_was', ${key}, x.record_id, ${division}, 'changed', x.snapshot, NOW(), ${who}, 'old_page'
                FROM jsonb_to_recordset(${notes}::jsonb) AS x(record_id text, snapshot jsonb)
               WHERE EXISTS (SELECT 1 FROM w) AND EXISTS (SELECT 1 FROM companies WHERE code = ${co})
              ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE
                SET snapshot = EXCLUDED.snapshot, deleted_at = EXCLUDED.deleted_at, deleted_by = EXCLUDED.deleted_by,
                    via = EXCLUDED.via, division = EXCLUDED.division, reason = EXCLUDED.reason
              RETURNING 1
            )
            SELECT ok FROM w
          `
        : await sql`
            WITH w AS (
              INSERT INTO app_data (key, value, updated_at)
              VALUES (${scopedKey}, ${value}::jsonb, clock_timestamp())
              ON CONFLICT (key) DO NOTHING
              RETURNING 1 AS ok
            ), u AS (
              INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
              SELECT ${co}, 'unit_was', ${key}, x.record_id, ${division}, 'changed', x.snapshot, NOW(), ${who}, 'old_page'
                FROM jsonb_to_recordset(${notes}::jsonb) AS x(record_id text, snapshot jsonb)
               WHERE EXISTS (SELECT 1 FROM w) AND EXISTS (SELECT 1 FROM companies WHERE code = ${co})
              ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE
                SET snapshot = EXCLUDED.snapshot, deleted_at = EXCLUDED.deleted_at, deleted_by = EXCLUDED.deleted_by,
                    via = EXCLUDED.via, division = EXCLUDED.division, reason = EXCLUDED.reason
              RETURNING 1
            )
            SELECT ok FROM w
          `;
      writeSent = wrote.length > 0;
      if (wrote.length) {
        try { await syncForKey(sql, payload.companyCode, key, JSON.parse(value)); }
        catch (err) { console.error('[sync-normalized] PUT', key, err.message); }
        return res.json({ ok: true });
      }
    }
  } catch (err) {
    console.error('[list-entries] an older page\'s unit map:', key, err.message);
    return res.status(503).json(writeSent ? UNAVAILABLE_MAYBE : UNAVAILABLE);
  }
  return refuse('met another save each time it was tried');
}

// ── The endpoint (POST /api/data/<list key>) ─────────────────────────────
// Test hooks: run between an attempt's read and its write; make the
// tombstones' part of the write fail; the wait before an attempt after a
// miss (`_retryWait(ms)`, in place of the timer).
const hooks = { _beforeWrite: null, _breakTombstone: false, _retryWait: null };

const BUSY = Object.freeze({
  error: 'Busy',
  detail: 'Others were saving this list at the same moment. Your change is kept on this page and will be tried again.',
});
// A failure before the write was sent: nothing was saved.
const UNAVAILABLE = Object.freeze({
  error: 'Unavailable',
  detail: 'The server could not save this change, so nothing was saved. Try again in a moment.',
});
// A failure once the write was sent (a connection lost as it answered): it
// may have landed, and sent again it is answered from its receipt.
const UNAVAILABLE_MAYBE = Object.freeze({
  error: 'Unavailable',
  detail: 'The server could not finish this change, so it may not have been saved. Try again in a moment.',
});

// After a miss, a short wait of a random length before the next attempt, a
// little longer each time: requests that missed together (an import, or a
// Mathis card of many changes beside people's edits) then read and write
// one after another instead of missing together again.
const RETRY_BASE_MS = 15;
function waitBeforeAttempt(attempt) {
  const ms = Math.floor(Math.random() * RETRY_BASE_MS * 2 ** attempt);
  if (typeof hooks._retryWait === 'function') return hooks._retryWait(ms, attempt);
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * What a request asks, for its receipt: a hash of its operations, each
 * without `expect` (which says only what the entry was read as: a Mathis
 * card confirmed again reads it afresh). A request sent again carries the
 * same operations; one that carries others under a used `rid` is refused,
 * never answered from the first one's receipt with none of its own applied.
 */
function opsPrint(ops) {
  const stable = v => (Array.isArray(v) ? v.map(stable)
    : isObj(v) ? Object.keys(v).sort().reduce((o, k) => { o[k] = stable(v[k]); return o; }, {}) : v);
  const asked = ops.map(op => { const o = Object.assign({}, op); delete o.expect; return stable(o); });
  return crypto.createHash('sha1').update(JSON.stringify(asked)).digest('hex').slice(0, 16);
}
// A Mathis card's requests: `mathis.<card id>` for its first forward
// request, `mathis.<card id>.<purpose>.<n>` for any other it sends under its
// own id (a put-back): kept by the sweep while the card is interrupted or
// executing (sweepListRows).
const MATHIS_RID_RE = /^mathis\.([0-9a-f]{32})(\.|$)/;
const MATHIS_RID_SQL_RE = '^mathis\\.([0-9a-f]{32})(\\.|$)';
// The mark the action layer puts on each request it makes in-process
// (api/lib/mathis-actions/invoke.js): set on the request object itself, so no
// header, body or query field can carry it over HTTP. Only a request with it
// may use a Mathis card's rid.
const MATHIS_CALL = Symbol.for('fct.mathis-call');

// One read per attempt: the value, its version and age, the request's
// receipt, and the tombstones of the entries the operations name.
function readForOps(sql, p) {
  return sql`
    SELECT a.value, a.version, a.age, (a.version IS NOT NULL) AS row_exists,
           r.snapshot AS receipt, r.deleted_by AS receipt_by,
           (SELECT COALESCE(jsonb_agg(jsonb_build_object('scope', t.scope, 'record_id', t.record_id, 'reason', t.reason,
                     'moved_to', t.moved_to, 'snapshot', t.snapshot, 'parent_id', t.parent_id)), '[]'::jsonb)
              FROM record_tombstones t
              JOIN unnest(${p.tombScopes}::text[], ${p.tombIds}::text[]) AS w(scope, record_id)
                ON t.scope = w.scope AND t.record_id = w.record_id
             WHERE t.company_code = ${p.co} AND t.kind = 'list_entry') AS tombs
    FROM (SELECT 1) AS one
    LEFT JOIN (
      SELECT value,
             to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version,
             FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - updated_at)) * 1000)::float8 AS age
      FROM app_data WHERE key = ${p.scopedKey}
    ) AS a ON TRUE
    LEFT JOIN record_tombstones r
      ON r.company_code = ${p.co} AND r.kind = 'list_req' AND r.scope = ${p.scope} AND r.record_id = ${p.rid}
  `;
}

// The write, one statement: the value on the version read (or made where
// there was none), and only with it the tombstones written and lifted, the
// request's receipt, and the Scale of Economy units' notes (unit_was: what
// each unit it changes was set to before; none for any other list). Nothing
// of it lands without the rest.
function writeOnVersion(sql, p) {
  return sql`
    WITH w AS (
      UPDATE app_data
      SET value = ${p.value}::jsonb,
          updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')
      WHERE key = ${p.scopedKey} AND updated_at = ${p.base}::timestamptz
      RETURNING to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    ), t AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, parent_id, reason, moved_to, snapshot,
                                     deleted_at, deleted_by, via)
      SELECT ${p.co}, 'list_entry', x.scope, x.record_id, ${p.division}, x.parent_id, x.reason, x.moved_to, x.snapshot,
             NOW(), ${p.who}, ${p.via}
        FROM jsonb_to_recordset(${p.tombs}::jsonb)
             AS x(scope text, record_id text, parent_id text, reason text, moved_to text, snapshot jsonb)
       WHERE EXISTS (SELECT 1 FROM w) AND 1 / ${p.divisor}::int = 1
      ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE
        SET deleted_at = NOW(), deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via, snapshot = EXCLUDED.snapshot,
            reason = EXCLUDED.reason, moved_to = EXCLUDED.moved_to, parent_id = EXCLUDED.parent_id, division = EXCLUDED.division
      RETURNING 1
    ), l AS (
      DELETE FROM record_tombstones d
       USING jsonb_to_recordset(${p.lifts}::jsonb) AS y(scope text, record_id text)
       WHERE d.company_code = ${p.co} AND d.kind = 'list_entry' AND d.scope = y.scope AND d.record_id = y.record_id
         AND EXISTS (SELECT 1 FROM w)
      RETURNING 1
    ), r AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
      SELECT ${p.co}, 'list_req', ${p.scope}, ${p.rid}, ${p.division}, 'applied', ${p.receipt}::jsonb, NOW(), ${p.who}, ${p.via}
       WHERE EXISTS (SELECT 1 FROM w)
      ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
      RETURNING 1
    ), u AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
      SELECT ${p.co}, 'unit_was', ${p.scope}, x.record_id, ${p.division}, 'changed', x.snapshot, NOW(), ${p.who}, ${p.via}
        FROM jsonb_to_recordset(${p.unitNotes}::jsonb) AS x(record_id text, snapshot jsonb)
       WHERE EXISTS (SELECT 1 FROM w)
      ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE
        SET snapshot = EXCLUDED.snapshot, deleted_at = EXCLUDED.deleted_at, deleted_by = EXCLUDED.deleted_by,
            via = EXCLUDED.via, division = EXCLUDED.division, reason = EXCLUDED.reason
      RETURNING 1
    )
    SELECT version FROM w`;
}
function writeCreate(sql, p) {
  return sql`
    WITH w AS (
      INSERT INTO app_data (key, value, updated_at)
      VALUES (${p.scopedKey}, ${p.value}::jsonb, clock_timestamp())
      ON CONFLICT (key) DO NOTHING
      RETURNING to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    ), t AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, parent_id, reason, moved_to, snapshot,
                                     deleted_at, deleted_by, via)
      SELECT ${p.co}, 'list_entry', x.scope, x.record_id, ${p.division}, x.parent_id, x.reason, x.moved_to, x.snapshot,
             NOW(), ${p.who}, ${p.via}
        FROM jsonb_to_recordset(${p.tombs}::jsonb)
             AS x(scope text, record_id text, parent_id text, reason text, moved_to text, snapshot jsonb)
       WHERE EXISTS (SELECT 1 FROM w) AND 1 / ${p.divisor}::int = 1
      ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE
        SET deleted_at = NOW(), deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via, snapshot = EXCLUDED.snapshot,
            reason = EXCLUDED.reason, moved_to = EXCLUDED.moved_to, parent_id = EXCLUDED.parent_id, division = EXCLUDED.division
      RETURNING 1
    ), l AS (
      DELETE FROM record_tombstones d
       USING jsonb_to_recordset(${p.lifts}::jsonb) AS y(scope text, record_id text)
       WHERE d.company_code = ${p.co} AND d.kind = 'list_entry' AND d.scope = y.scope AND d.record_id = y.record_id
         AND EXISTS (SELECT 1 FROM w)
      RETURNING 1
    ), r AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
      SELECT ${p.co}, 'list_req', ${p.scope}, ${p.rid}, ${p.division}, 'applied', ${p.receipt}::jsonb, NOW(), ${p.who}, ${p.via}
       WHERE EXISTS (SELECT 1 FROM w)
      ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
      RETURNING 1
    ), u AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
      SELECT ${p.co}, 'unit_was', ${p.scope}, x.record_id, ${p.division}, 'changed', x.snapshot, NOW(), ${p.who}, ${p.via}
        FROM jsonb_to_recordset(${p.unitNotes}::jsonb) AS x(record_id text, snapshot jsonb)
       WHERE EXISTS (SELECT 1 FROM w)
      ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE
        SET snapshot = EXCLUDED.snapshot, deleted_at = EXCLUDED.deleted_at, deleted_by = EXCLUDED.deleted_by,
            via = EXCLUDED.via, division = EXCLUDED.division, reason = EXCLUDED.reason
      RETURNING 1
    )
    SELECT version FROM w`;
}

// The entry stored now under a result's key (the nth of several where it
// said so): what an answer sends.
function storedEntry(key, value, list, k, nth) {
  const shapes = shapesFor(key);
  const shape = shapes.get(list);
  if (!shape || k === undefined || k === null) return undefined;
  const src = keyInfo(key).group === 'lists' ? (isObj(value) ? value[list] : undefined) : value;
  if (shape.kind === 'map') return isObj(src) && has(src, k) ? src[k] : undefined;
  if (!Array.isArray(src)) return undefined;
  const hits = src.map(raw => normEntry(shape, raw)).filter(n => entryKey(shape, n) === k);
  return hits[(nth || 1) - 1];
}

const NO_ENTRY = Object.freeze(['skipped', 'Deleted', 'alreadyGone', 'Recount']);
// The results as answered: each entry as stored in `value` (where its key
// still holds one), else as the operation left it; redacted below level 3.
function answerResults(key, results, value, below3) {
  const info = keyInfo(key);
  return results.map(r => {
    const out = { status: r.status };
    const now = storedEntry(key, value, r.list, r.key, r.nth);
    const entry = now !== undefined ? now : r.entry;
    if (entry !== undefined && !NO_ENTRY.includes(r.status) && !r.removed) out.entry = shownEntry(info, r.list, entry, below3);
    if (r.followed !== undefined) out.followed = r.followed;
    if (r.count !== undefined) out.count = r.count;
    if (r.duplicates) out.duplicates = r.duplicates.map(e => shownEntry(info, r.list, e, below3));
    if (r.detail) out.detail = r.detail;
    if (r.composite) Object.assign(out, r.composite);
    return out;
  });
}
// What a receipt keeps of each result: enough to answer it again.
const receiptResults = results => results.map(r => {
  const o = { status: r.status, list: r.list };
  if (r.key !== undefined) o.key = r.key;
  for (const k of ['nth', 'followed', 'count', 'detail', 'rename', 'removed']) if (r[k] !== undefined) o[k] = r[k];
  return o;
});

const isUniqueViolation = err => Boolean(err) && (err.code === '23505' || /duplicate key value/i.test(err.message || ''));
const CONTACT_ATTEMPTS = 4;
/**
 * One move of a supplier's records (api/lib/supplier-rename.js): the
 * contacts by the contacts route's own test (a change in letter case only:
 * re-cased; anything else, spacing included: renamed, sent again on a
 * unique violation), then the purchase orders. What a part could not do is
 * said (contacts_error, po_error).
 */
async function moveSupplierRecords(sql, payload, division, from, to) {
  const who = String(payload.name || payload.username || '').slice(0, 120) || null;
  const scope = { company: payload.companyCode, division, who };
  let r = {};
  let contactsError = null;
  try {
    if (from.toLowerCase() === to.toLowerCase()) r = (await SR.recaseStatement(sql, scope, from, to, who))[0] || {};
    else {
      for (let attempt = 0; ; attempt++) {
        try { r = (await SR.renameStatement(sql, scope, from, to))[0] || {}; break; } catch (err) {
          if (!isUniqueViolation(err) || attempt >= CONTACT_ATTEMPTS - 1) throw err;
        }
      }
    }
  } catch (err) {
    console.error('[list-entries] supplier rename: contacts not moved:', err.message);
    contactsError = 'failed';
  }
  const po = await SR.renamePOs(sql, payload, scope, from, to);
  return Object.assign({ moved: Number(r.moved) || 0, merged: Number(r.merged) || 0, rows: Number(r.rows) || 0 },
    SR.poAnswer(po), contactsError ? { contacts_error: contactsError } : {});
}

// How far a supplier's later renames are followed (each one hop).
const FOLLOW_HOPS = 4;
/**
 * Where a supplier named `toKey` is now, read at once: the key its `moved`
 * tombstones lead to (itself where there is none), `from_tomb` the tombstone
 * of `fromKey` (null where none), and the division's suppliers as stored.
 */
function readSupplierNow(sql, p) {
  return sql`
    WITH RECURSIVE chain(k, n) AS (
      SELECT ${p.toKey}::text, 0
      UNION ALL
      SELECT t.moved_to, c.n + 1
        FROM chain c
        JOIN record_tombstones t
          ON t.company_code = ${p.co} AND t.kind = 'list_entry' AND t.scope = ${p.scope} AND t.record_id = c.k
       WHERE t.reason = 'moved' AND t.moved_to IS NOT NULL AND c.n < 8
    )
    SELECT (SELECT k FROM chain ORDER BY n DESC LIMIT 1) AS now_key,
           (SELECT jsonb_build_object('reason', f.reason, 'moved_to', f.moved_to)
              FROM record_tombstones f
             WHERE f.company_code = ${p.co} AND f.kind = 'list_entry' AND f.scope = ${p.scope}
               AND f.record_id = ${p.fromKey}) AS from_tomb,
           (SELECT a.value -> 'suppliers' FROM app_data a WHERE a.key = ${p.scopedKey}) AS suppliers`;
}
const storedSuppliers = row => (Array.isArray(row && row.suppliers) ? row.suppliers : [])
  .map(raw => normEntry(LIST_SHAPES.suppliers, raw));
/** The name the supplier `row.now_key` has in the list now: null where it is not listed (removed). */
function nameNow(row) {
  const hit = storedSuppliers(row).find(n => entryKey(LIST_SHAPES.suppliers, n) === row.now_key);
  return hit ? displayOf(LIST_SHAPES.suppliers, hit) : null;
}

/**
 * A supplier's rename, its records' half: the records named `from` moved to
 * `to`, then on to the name the supplier has now, where it was renamed again
 * (or relabelled) since: a second rename that landed between this one's list
 * write and this move found nothing under `to` yet, and moves nothing after.
 * Each move is read again after the one before it, so whichever order the
 * two requests' moves run in, the records end on the list's name.
 *
 * `finishing` (a request sent again, answered from its receipt; or a new
 * request for a rename that has landed, which followed its tombstone): the
 * records still named `from` are moved only while `from` is still the
 * renamed supplier's old name: not listed again, and its tombstone (where
 * one is kept) the move to `to`. Once a colleague has added a supplier of
 * that name (or renamed or removed that one), what bears the name is theirs.
 *
 * Answers { list: 'ok', moved, merged, rows, pos, po_ids, po_error?,
 * contacts_error?, now? }: `moved`, `merged` and `rows` the contacts and
 * Procurement rows the move from `from` made (0 where it did not run);
 * `po_ids` every order whose Supplier this request changed, `pos` how many;
 * `now` the name the records were moved on to, where it is not `to`. What
 * any move could not do is said; sending the rename again finishes it.
 */
async function finishSupplierRename(sql, payload, at, from, to, { finishing }) {
  const out = { list: 'ok', moved: 0, merged: 0, rows: 0, pos: 0, po_ids: [] };
  const add = (r, own) => {
    if (own) Object.assign(out, { moved: r.moved, merged: r.merged, rows: r.rows });
    for (const id of r.po_ids || []) if (!out.po_ids.includes(id)) out.po_ids.push(id);
    out.pos = out.po_ids.length;
    if (r.po_error && !out.po_error) out.po_error = r.po_error;
    if (r.contacts_error && !out.contacts_error) out.contacts_error = r.contacts_error;
  };
  const read = (fromKey, toKey) => readSupplierNow(sql, { co: at.co, scope: at.scope, scopedKey: at.scopedKey, fromKey, toKey })
    .then(rows => rows[0] || {});
  const fromKey = supplierKey(from), toKey = supplierKey(to);
  let first = true;
  if (finishing && fromKey !== toKey) {
    try {
      const s = await read(fromKey, toKey);
      const t = s.from_tomb;
      first = !storedSuppliers(s).some(n => entryKey(LIST_SHAPES.suppliers, n) === fromKey)
        && (!t || (t.reason === 'moved' && t.moved_to === toKey));
    } catch (err) {
      console.error('[list-entries] supplier rename: not checked, records not moved:', err.message);
      return Object.assign(out, { contacts_error: 'failed' });
    }
  }
  if (first) add(await moveSupplierRecords(sql, payload, at.division, from, to), true);
  let cur = to;
  try {
    for (let hop = 0; hop < FOLLOW_HOPS; hop++) {
      const now = nameNow(await read('', supplierKey(cur)));
      if (!now || now === cur) break;
      add(await moveSupplierRecords(sql, payload, at.division, cur, now), false);
      out.now = now;
      cur = now;
    }
  } catch (err) {
    console.error('[list-entries] supplier rename: later name not read:', err.message);
    if (!out.contacts_error) out.contacts_error = 'failed';
  }
  return out;
}
async function finishRenames(sql, payload, at, results, { replay = false } = {}) {
  for (const r of results) {
    if (r.status === 'ok' && r.rename && r.rename.from && r.rename.to) {
      try {
        r.composite = await finishSupplierRename(sql, payload, at, r.rename.from, r.rename.to,
          { finishing: replay || r.followed !== undefined });
      } catch (err) {
        console.error('[list-entries] supplier rename: records not moved:', err.message);
        r.composite = { list: 'ok', moved: 0, merged: 0, rows: 0, pos: 0, po_ids: [], contacts_error: 'failed', po_error: 'failed' };
      }
    }
  }
}

/**
 * POST /api/data/<key>: the endpoint (the handler has checked the sign-in,
 * the key and the caller's access to its division).
 */
async function handlePost(sql, req, res, payload, key, scopedKey) {
  noStore(res);
  if (!isListKey(key)) return res.status(404).json({ error: 'Not a list', detail: `"${key}" is not a list that is changed one entry at a time.` });
  if (pageRev(req) < LIST_ENDPOINT_REV) return refuseOldPage(res, req, payload, `a change to the list ${key}`);
  const read = readRequest(key, req.body);
  if (read.status) return res.status(read.status).json(read.body);
  const { rid, ops, atomic, force } = read.body;
  // A rename of a CRM pick list's value from a page of build 6, whose
  // rewrite of the CRM's records that use it is refused (a whole save from a
  // page before build 8): refused the same way, before the level check, as
  // an older page's list saves are, so neither half lands.
  const crmRename = ops.find(op => op.op === 'rename' && has(CRM_LISTS, op.list));
  if (crmRename && pageRev(req) < CRM_RECORDS_ENDPOINT_REV) {
    return refuseOldPage(res, req, payload, `a rename in the list ${crmRename.list} of ${key} (a page that saves the CRM's records whole)`);
  }
  for (const op of ops) {
    const lists = op.op === 'seed' ? Object.keys(op.lists) : [op.list];
    for (const list of lists) {
      const words = levelRefusal(payload, key, list, op);
      if (words) {
        console.warn(`[list-entries] refused ${op.op} on ${key}${list ? '/' + list : ''}: user ${payload.username || payload.userId}`);
        return res.status(403).json({ error: 'Refused', detail: words });
      }
    }
  }
  const progress = { writeSent: false };
  try {
    return await runOps(sql, req, res, payload, key, scopedKey, { rid, ops, atomic, force }, progress);
  } catch (err) {
    console.error('[list-entries] POST', key, err.message);
    return res.status(503).json(progress.writeSent ? UNAVAILABLE_MAYBE : UNAVAILABLE);
  }
}

async function runOps(sql, req, res, payload, key, scopedKey, { rid, ops, atomic, force }, progress) {
  const co = payload.companyCode;
  const who = String(payload.username || '') || null;
  const via = MATHIS_RID_RE.test(rid) ? 'mathis' : 'page';
  // A card's rid is the card's own: from a page it would file the page's
  // write as the card's, and its receipt would stand in the card's way.
  if (via === 'mathis' && !(req && req[MATHIS_CALL] === true)) {
    console.warn(`[list-entries] refused ${key}: a Mathis card's rid sent by a page (user ${payload.username || payload.userId})`);
    return res.status(400).json(invalid('rid must not begin "mathis.": those are a Mathis card\'s own.').body);
  }
  const division = divisionForKey(key) || 'turf';
  const below3 = belowLevel3For(key, payload);
  const shapes = shapesFor(key);
  const print = opsPrint(ops);
  // Where a supplier's rename moves its records (finishRenames).
  const at = { co, division, scopedKey, scope: scopeOf(key, 'suppliers') };
  // The tombstones the operations may need: each one's entry by its key, and
  // each restore's.
  const tombScopes = [], tombIds = [];
  for (const op of ops) {
    if (op.op === 'seed' || op.op === 'add') continue;
    const shape = shapes.get(op.list);
    const id = op.op === 'restore' ? op.recordId : foldKey(shape, isObj(op.match) ? op.match.key : op.match);
    if (id) { tombScopes.push(scopeOf(key, op.list)); tombIds.push(id); }
  }
  let missedAt = null;
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    if (attempt > 0) await waitBeforeAttempt(attempt);
    const [cur] = await readForOps(sql, { scopedKey, co, scope: key, rid, tombScopes, tombIds });
    const exists = cur.row_exists === true;
    // Missed with nothing written since: something the read does not show
    // refused it. Not sent round again.
    if (missedAt !== null && exists && cur.version === missedAt) return res.status(409).json(REFUSED);

    // Sent before and applied: answered from its receipt, nothing applied
    // again; a supplier's rename finishes its records' half. Another
    // person's receipt, or one of a request that asked something else under
    // this rid, is never answered as this request's.
    if (cur.receipt) {
      if (cur.receipt_by !== who) return res.status(409).json(REFUSED);
      if (cur.receipt.ops !== undefined && cur.receipt.ops !== print) {
        console.warn(`[list-entries] refused ${key}: rid ${rid} was used for other operations (user ${payload.username || payload.userId})`);
        return res.status(409).json(REFUSED);
      }
      const recorded = Array.isArray(cur.receipt.results) ? cur.receipt.results : [];
      const again = recorded.map(r => Object.assign({}, r));
      await finishRenames(sql, payload, at, again, { replay: true });
      return res.json({
        ok: true, replayed: true, version: exists ? cur.version : null,
        read: cur.receipt.read === undefined ? null : cur.receipt.read, age: exists ? cur.age : null,
        results: answerResults(key, again, cur.value, below3),
      });
    }

    const tombstones = new Map((Array.isArray(cur.tombs) ? cur.tombs : []).map(t => [tombKey(t.scope, t.record_id), t]));
    const applied = applyOps(exists ? cur.value : null, ops, { key, below3, tombstones, atomic, crmReader: crmReaderIn(payload, division) });
    // A stored value of another shape is never read as empty: a fresh list
    // written over it would take whatever it holds.
    if (applied.problem) return res.status(409).json(REFUSED);
    const readVersion = exists ? cur.version : null;
    const readAge = exists ? cur.age : null;
    if (atomic && applied.results.some(r => r.status !== 'ok' && r.status !== 'alreadyGone')) {
      return res.status(409).json({
        error: 'Conflict',
        detail: 'This list was changed since it was read, so nothing was saved.',
        results: answerResults(key, applied.results, exists ? cur.value : null, below3),
      });
    }
    if (!applied.changed) {
      await finishRenames(sql, payload, at, applied.results);
      return res.json({ ok: true, version: readVersion, read: readVersion, age: readAge,
        results: answerResults(key, applied.results, exists ? cur.value : null, below3) });
    }
    // Machines renamed from the equipment register, and the register's own
    // machines kept as it has them (as a whole save is).
    const next = await renameForSave(sql, co, key, applied.value);
    if (!force) {
      const refusal = removeRule(key, applied.counts);
      if (refusal) return refuseWipe(res, req, payload, key, refusal);
    }
    if (typeof hooks._beforeWrite === 'function') await hooks._beforeWrite({ attempt, read: readVersion, key, scopedKey });
    const p = {
      scopedKey, co, division, who, via, rid, scope: key, base: readVersion,
      value: JSON.stringify(next),
      tombs: JSON.stringify(applied.tombs),
      lifts: JSON.stringify(applied.lifts),
      receipt: JSON.stringify({ results: receiptResults(applied.results), read: readVersion, ops: print }),
      unitNotes: JSON.stringify(keyInfo(key).group === 'units' ? unitNotes(exists ? cur.value : null, next, pageRev(req)) : []),
      divisor: hooks._breakTombstone ? 0 : 1,
    };
    progress.writeSent = true;
    const wrote = exists ? await writeOnVersion(sql, p) : await writeCreate(sql, p);
    // Answered with no row: certainly not written, so a failure on a later
    // attempt before its own write says nothing was saved.
    progress.writeSent = wrote.length > 0;
    if (wrote.length) {
      try { await syncForKey(sql, co, key, next); } catch (err) { console.error('[sync-normalized] POST', key, err.message); }
      await finishRenames(sql, payload, at, applied.results);
      return res.json({ ok: true, version: wrote[0].version, read: readVersion, age: readAge,
        results: answerResults(key, applied.results, next, below3) });
    }
    missedAt = exists ? cur.version : null;
  }
  return res.status(503).json(BUSY);
}

// ── The sweep (api/cron/mathis-actions-sweep.js) ─────────────────────────
/**
 * Tombstones of list entries kept 30 days; receipts 2 days after they were
 * written, but a Mathis card's (its rid names the card) for as long as the
 * card is interrupted or executing, and 2 days after it finished. A rid
 * that names no card is swept as a page's. Where there is no table of
 * Mathis's cards yet, every Mathis receipt is kept and the rest swept.
 * By kind only.
 */
async function sweepListRows(sql) {
  const entries = await sql`
    DELETE FROM record_tombstones
     WHERE kind = 'list_entry' AND deleted_at < NOW() - interval '30 days'
    RETURNING 1 AS gone`;
  let receipts;
  try {
    receipts = await sql`
      DELETE FROM record_tombstones r
       WHERE r.kind = 'list_req' AND r.deleted_at < NOW() - interval '2 days'
         AND NOT EXISTS (
           SELECT 1 FROM mathis_actions a
            WHERE a.company_code = r.company_code
              AND a.id = substring(r.record_id from ${MATHIS_RID_SQL_RE}::text)
              AND (a.status IN ('interrupted', 'executing') OR a.finished_at > NOW() - interval '2 days'))
      RETURNING 1 AS gone`;
  } catch (err) {
    if (!/mathis_actions.*does not exist/i.test(String(err && err.message))) throw err;
    receipts = await sql`
      DELETE FROM record_tombstones r
       WHERE r.kind = 'list_req' AND r.deleted_at < NOW() - interval '2 days'
         AND r.record_id !~ ${MATHIS_RID_SQL_RE}::text
      RETURNING 1 AS gone`;
  }
  return { listEntriesSwept: entries.length, listReceiptsSwept: receipts.length };
}

module.exports = {
  LIST_KEY_RES, isListKey, keyInfo, shapesFor, LIST_SHAPES, CRM_LISTS, CRM_SEEDED_MARK, LIST_ENDPOINT_REV, CRM_RECORDS_ENDPOINT_REV,
  LIST_LEVELS, levelRefusal, mayWriteListsIn, belowLevel3For,
  normEntry, entryKey, foldKey, canonEntry, sameEntry, sameValue, shownEntry, dupRecordId,
  readRequest, applyOps, removeRule, answerResults,
  readListBase, listConflictBody, refuseListOnBase, listMissAnswer,
  wholeSaveRefusal, unitKeysChanged, unitNotes, undoesLatestChange, saveOldUnitMap, UNIT_WAS,
  handlePost, sweepListRows, MATHIS_RID_RE,
  BUSY, UNAVAILABLE, UNAVAILABLE_MAYBE, TOO_LARGE, REGISTER_WORDS, SAME_SUPPLIER_WORDS, NO_CRM, CRM_LOG_KEEP,
  hooks,
};
// The print of a request's operations, as its receipt keeps it: a Mathis
// card reads its own receipt (api/lib/mathis-actions/kinds/lists.js).
module.exports.opsPrint = opsPrint;

// The limits of one request (7B-1: api/lib/quarry-entries.js holds a page's several
// quarry lines to the same).
module.exports.MAX_OPS = MAX_OPS;
module.exports.MAX_BODY_BYTES = MAX_BODY_BYTES;
