'use strict';
/**
 * Quarry Sales Tracking lines changed one line at a time, or several lines
 * all or nothing, each on the version read (7B-1).
 *
 * The Quarry page saves Sales Tracking this way from build 1 (7B-2), and
 * 7B-3's Mathis cards do. A whole save of the list (PUT) is refused from every
 * page since: one from a page older than build 1 (page-rev.js MIN_QUARRY_REV)
 * with the reload line, and the page of build 1 never sends one.
 *
 *   POST /api/data/fct_quarry_sales
 *     one line       { rid?, op: 'add' | 'set' | 'remove' | 'restore', id?,
 *                      row? (add), fields? (set), expect? (Mathis only),
 *                      of? (restore) }
 *                    → { ok, op, id, row, version }
 *     several lines  { rid?, read?, ops: [one-line ops, without rid],
 *                      confirmAll? }   (Delete N Rows, Bulk Upload, a
 *                      multi-line Mathis card and its Undo)
 *                    → { ok, results: [{ op, id, row }], version }
 *     which-removed  { op: 'which-removed', ids }  → { ok, removed: [ids] }
 *                    (writes nothing; ids only, never what was removed)
 *
 * Every change runs through the shared engine (blob-entries.js runOp,
 * runOps): compare-and-set on the version read, the key's lease, the
 * request's receipt (quarry_sale_req) so a replay of the same rid by the same
 * login is answered from it, a tombstone (quarry_sale) on remove, a 48 hour
 * history note on set, and restore only by the login that removed the line,
 * within 24 hours. Several lines are one casBlob: any op refused refuses the
 * whole request and nothing is written.
 *
 * Who: exactly the PUT's test (api/data/[key].js isKeyAllowedForUser, which
 * runs before this): Quarry access at any level, or platform admin. A
 * Quarry Sales-only login, an Intercompany login and anyone else are refused
 * there. Sales Tracking holds no pay: Price / Ton is a sale price, written at
 * every Quarry level, as on the page.
 *
 * Lines from elsewhere: a scale-house sale (qss-) takes a Price / Ton change
 * only and is removed with the submission (api/quarry-sales-submissions.js);
 * payroll's prefixes (tsq-, tst-, tso-) and qss- are never added, restored
 * or brought back here (the engine refuses a restore of an injected line in
 * every store; this module words it first).
 *
 * Several lines at once: from Mathis up to MATHIS_MAX_LINES (10, the owner's
 * answer to OQ1); from a page up to list-entries' MAX_OPS (2000) in a body of
 * at most MAX_BODY_BYTES (1 MiB), as a list's one-entry changes are.
 *
 * Lines with no id, or sharing one: `heal` gives each its own id in one
 * compare-and-set by the server itself (no login, logged with the counts),
 * before an op that finds one and on a read (forReader). Nothing else of a
 * line changes.
 *
 * The mirror (quarry_sales_entries): after a write, the lines it added or
 * changed are upserted from the list as written, guarded by that version (a
 * miss re-reads and tries again); the lines it removed are deleted while the
 * list no longer holds them. A replay re-runs its own lines' statements on a
 * fresh read. Never a full sync per op: that is one statement per line, and
 * syncQuarrySales leaves the last line in the mirror once the list is empty.
 * A statement that fails is logged; the next full sync (every scale-house
 * submit and payroll approval runs one) brings the mirror back.
 */

const crypto = require('crypto');
const E = require('./blob-entries');
const IS = require('./injected-stores');
const { readVersioned } = require('./job-version');
const { numeric } = require('./numeric');
const { hasDivisionAccess, levelFor } = require('./auth');
const { pageRev, minQuarryRevFor, refuseOldPage } = require('./page-rev');
const LE = require('./list-entries');

const SALES_KEY = 'fct_quarry_sales';
// The quarry keys changed one line at a time here (grows PR by PR: 7B-5 adds
// Daily and Crushing, 7B-8 the lists, ...).
const QUARRY_OP_KEYS = Object.freeze([SALES_KEY]);
const STORE_OF = Object.freeze({ [SALES_KEY]: IS.QUARRY_SALE });
const isOpKey = key => QUARRY_OP_KEYS.includes(key);
// The tab each key is, in the log's words.
const TAB_NAMES = Object.freeze({ [SALES_KEY]: 'Sales Tracking' });
const tabName = key => TAB_NAMES[key] || key;

const MATHIS_CALL = Symbol.for('fct.mathis-call');
const isMathisCall = req => Boolean(req && req[MATHIS_CALL] === true);
// OQ1 (owner, 2027-01-01): one Mathis card adds or changes up to ten lines.
const MATHIS_MAX_LINES = 10;
const MAX_OPS = LE.MAX_OPS;
const MAX_BODY_BYTES = LE.MAX_BODY_BYTES;

const RID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const NEW_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const ID_MAX = 200;                 // an id a stored line may already have
const NAME_MAX = 200;
const FIELD_ID_MAX = 80;
const OPS = Object.freeze(['add', 'set', 'remove', 'restore']);
const OP_KEYS = Object.freeze({
  add: ['op', 'id', 'row'],
  set: ['op', 'id', 'fields', 'expect'],
  remove: ['op', 'id', 'expect'],
  restore: ['op', 'id', 'of'],
});
const SALES_FIELDS = IS.SALES_FIELDS;
const NAME_FIELDS = Object.freeze(['locationName', 'employeeName', 'customerName', 'productName']);
const ID_FIELDS = Object.freeze(['locationId', 'employeeId', 'customerId', 'productId']);
const NUMBER_FIELDS = Object.freeze(['tons', 'pricePerTon']);
const PAYMENTS = Object.freeze(['Cash', 'Credit', '']);
// The stamps a reader is not sent: `_l` (the latest write) stays, as on the
// Scheduler's lists (scheduler-entries.js forReader).
const HIDDEN_STAMPS = Object.freeze(['_c', '_t', '_r', '_a', '_ab']);

// Lines other programs put here, by their id's prefix.
const FORM_PREFIX = 'qss-';
const PAYROLL_PREFIXES = Object.freeze(['tsq-', 'tst-', 'tso-']);
const startsAny = (id, prefixes) => prefixes.some(p => String(id).startsWith(p));
const WORDS = Object.freeze({
  formSet: 'This sale came from the Quarry Sales form: only Price / Ton can be changed on it here.',
  formRemove: 'This sale came from the Quarry Sales form: remove it with the ✕, which takes the submission with it.',
  formBack: 'This sale came from the Quarry Sales form: it comes back only with its submission, not here.',
  formAdd: 'A line\'s id cannot begin "qss-": those are the Quarry Sales form\'s.',
  payroll: 'This row comes from Payroll: change it there.',
  allGone: 'This deletes every line on Sales Tracking, so nothing was saved. Confirm that on the page, then send it again.',
  oneLine: 'This list is saved one line at a time now. Reload the page.',
  noAccess: 'You do not have access to this division\'s data',
  mathisMax: `One change from Mathis adds or changes up to ${MATHIS_MAX_LINES} lines.`,
  notThatRemove: 'That request did not delete this line, so it was not put back.',
});

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const invalid = detail => ({ status: 400, body: { error: 'Invalid', detail } });
const refused = (detail, status = 403) => ({ status, body: { error: 'Refused', detail } });
const noStore = res => { try { res.setHeader('Cache-Control', 'no-store'); } catch { /* a test's res */ } };
const who = payload => String((payload && payload.username) || '') || null;
const uid = payload => (payload && Number.isInteger(payload.userId) ? payload.userId : null);

/** A new line's id, the server's own: the page's shape (time-random), checked unique by the caller. */
const newLineId = () => `${Date.now()}-s${crypto.randomBytes(4).toString('hex')}`;

// ── A line's fields ──────────────────────────────────────────────────────
function realDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
const NUMBER_TEXT_RE = /^\s*(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*$/;

/**
 * The fields of an add's row or a set's fields, checked before anything is
 * read: { fields } or { status, body }. '' stands for blank everywhere, as the
 * page's boxes hold it; tons and Price / Ton are stored as numbers.
 */
function readFields(obj, { add }) {
  if (!isObj(obj)) return invalid(add ? 'An add carries the line (row).' : 'A set carries the fields it changes.');
  const out = {};
  for (const k of Object.keys(obj)) {
    if (E.STAMPS.includes(k)) continue;           // the server's own: never taken from a request
    if (k === '__proto__' || !SALES_FIELDS.includes(k)) {
      return invalid(`"${String(k).slice(0, 60)}" is not a field of a Sales Tracking line.`);
    }
    if (k === 'id') {
      if (add) continue;
      return invalid('A line\'s id cannot be changed.');
    }
    const v = obj[k];
    const blank = v === undefined || v === null || v === '';
    if (k === 'date') {
      if (blank) out[k] = '';
      else if (typeof v === 'string' && realDay(v)) out[k] = v;
      else return invalid('date must be a real day, YYYY-MM-DD, or blank.');
    } else if (NAME_FIELDS.includes(k)) {
      if (blank) out[k] = '';
      else if (typeof v === 'string' && v.length <= NAME_MAX) out[k] = v;
      else return invalid(`${k} must be text of up to ${NAME_MAX} characters.`);
    } else if (ID_FIELDS.includes(k)) {
      if (blank) out[k] = '';
      else if (typeof v === 'string' && v.length <= FIELD_ID_MAX) out[k] = v;
      else if (typeof v === 'number' && Number.isFinite(v)) out[k] = String(v);
      else return invalid(`${k} must be an id of up to ${FIELD_ID_MAX} characters.`);
    } else if (NUMBER_FIELDS.includes(k)) {
      const n = typeof v === 'number' ? v : typeof v === 'string' && NUMBER_TEXT_RE.test(v) ? Number(v) : NaN;
      if (blank) out[k] = '';
      else if (Number.isFinite(n) && n >= 0) out[k] = n;
      else return invalid(`${k} must be a number of 0 or more, or blank.`);
    } else if (k === 'payment') {
      if (blank) out[k] = '';
      else if (PAYMENTS.includes(v)) out[k] = v;
      else return invalid('payment must be Cash, Credit or blank.');
    }
  }
  if (!add && !Object.keys(out).length) return invalid('A set carries the fields it changes.');
  return { fields: out };
}
/** A whole new line: every field, blank where the row names none (normalizeSalesRow's shape). */
function newLine(id, fields) {
  const line = { id };
  for (const k of SALES_FIELDS) if (k !== 'id') line[k] = has(fields, k) ? fields[k] : '';
  return line;
}

// ── One op of a request, checked before anything is read ──────────────
function ridProblem(req, rid, what = 'rid') {
  if (typeof rid !== 'string' || !RID_RE.test(rid)) return `${what} must be 1 to 80 letters, digits, ".", "_", ":" or "-".`;
  if (rid.startsWith('mathis.') && !isMathisCall(req)) return `${what} must not begin "mathis.": those are a Mathis card's own.`;
  return null;
}

/**
 * One op as sent: { req } (the engine's op, with `of` where a restore names
 * its remove) or { status, body }.
 */
function readOp(op, { req, mathis }) {
  if (!isObj(op) || !OPS.includes(op.op)) return invalid('op is add, set, remove or restore.');
  const kind = op.op;
  const extra = Object.keys(op).filter(k => !OP_KEYS[kind].includes(k));
  if (extra.length) return invalid(`${kind === 'add' ? 'An' : 'A'} ${kind} cannot carry "${String(extra[0]).slice(0, 40)}".`);
  if (op.expect !== undefined && op.expect !== null) {
    if (!mathis) return invalid('expect is sent by Mathis only; a page names the fields it changes.');
    if (!isObj(op.expect)) return invalid('expect is the line as it was read.');
  }
  if (kind === 'add') {
    const row = op.row;
    const own = isObj(row) && row.id !== undefined && row.id !== null && row.id !== '' ? row.id : null;
    const named = op.id !== undefined && op.id !== null && op.id !== '' ? op.id : null;
    if (named !== null && own !== null && String(named) !== String(own)) return invalid('The line carries another id than the one named.');
    const given = named !== null ? named : own;
    if (given !== null && (typeof given !== 'string' || !NEW_ID_RE.test(given))) return invalid('id is up to 80 letters, digits and . _ : -');
    if (given !== null && given.startsWith(FORM_PREFIX)) return refused(WORDS.formAdd);
    if (given !== null && startsAny(given, PAYROLL_PREFIXES)) return refused(WORDS.payroll);
    const read = readFields(row, { add: true });
    if (read.status) return read;
    const id = given !== null ? given : newLineId();
    return { req: { op: 'add', id, entry: newLine(id, read.fields) } };
  }
  const id = typeof op.id === 'number' && Number.isFinite(op.id) ? String(op.id) : op.id;
  if (typeof id !== 'string' || !id || id.length > ID_MAX) return invalid('Name the line (id).');
  const form = id.startsWith(FORM_PREFIX);
  if (startsAny(id, PAYROLL_PREFIXES)) return refused(WORDS.payroll);
  if (kind === 'set') {
    const read = readFields(op.fields, { add: false });
    if (read.status) return read;
    if (form && Object.keys(read.fields).some(f => !IS.QUARRY_SALE.injected.tabFields.includes(f))) return refused(WORDS.formSet);
    return { req: { op: 'set', id, fields: read.fields, expect: op.expect === null ? undefined : op.expect } };
  }
  if (kind === 'remove') {
    if (form) return refused(WORDS.formRemove);
    return { req: { op: 'remove', id, expect: op.expect === null ? undefined : op.expect } };
  }
  // restore
  if (form) return refused(WORDS.formBack);
  let of = null;
  if (op.of !== undefined && op.of !== null && op.of !== '') {
    const bad = ridProblem(req, op.of, 'of');
    if (bad) return invalid('of must name the delete this Undo is of (its rid).');
    of = op.of;
  }
  return { req: { op: 'restore', id }, of };
}

/**
 * The version of the remove `of` (a rid of this login's) that took line `id`,
 * from its receipt: { at } or { status, body }. The engine then puts the line
 * back only while its tombstone is still that remove's.
 */
async function removeVersion(sql, co, key, store, of, login, id) {
  const rows = await sql`
    SELECT reason, snapshot, deleted_by FROM record_tombstones
     WHERE company_code = ${co} AND kind = ${store.reqKind} AND scope = ${key} AND record_id = ${String(of)}`;
  const r = rows[0];
  if (!r || r.reason !== 'applied' || (r.deleted_by === undefined ? null : r.deleted_by) !== login) return { status: 409, body: E.NOT_YOURS };
  const snap = isObj(r.snapshot) ? r.snapshot : {};
  const a = isObj(snap.answer) ? snap.answer : {};
  const answers = Array.isArray(a.results) ? a.results : [a];
  if (!answers.some(x => isObj(x) && x.op === 'remove' && String(x.id) === id) || !snap.version) return refused(WORDS.notThatRemove, 409);
  return { at: snap.version };
}

// ── Lines without an id of their own ─────────────────────────────────────
/** Whether the stored list holds a line with no id, or with an id an earlier line has. */
function needsHeal(store, value) {
  if (!Array.isArray(value)) return false;
  const got = E.listEntries(store, value);
  return got.ok && got.all.some(x => x.id === null && isObj(x.entry));
}

/**
 * Each line with no id, or with one an earlier line has, given its own id,
 * checked unique: one compare-and-set by the server itself (via 'heal', no
 * login), logged with the counts. Nothing else of any line changes, and a
 * list with nothing to heal is not written. Answers casBlob's answer.
 */
async function heal(sql, co, key) {
  const store = STORE_OF[key];
  let counts = null;
  let touched = [];
  const out = await E.casBlob(sql, `${co}:${key}`, value => {
    const got = E.listEntries(store, value);
    if (!got.ok) return { write: false, answer: { healed: 0 } };
    const taken = new Set(got.list.map(x => x.id));
    const made = [], firsts = [];
    let noId = 0, shared = 0;
    const items = got.all.map(x => {
      if (x.id !== null || !isObj(x.entry)) return { entry: x.entry, group: x.group };
      const had = E.idOf(store, x.entry);
      if (had === null) noId++;
      else { shared++; firsts.push(had); }
      let id = newLineId();
      while (taken.has(id)) id = newLineId();
      taken.add(id);
      made.push(id);
      return { entry: Object.assign({}, x.entry, { id }), group: x.group };
    });
    if (!made.length) return { write: false, answer: { healed: 0 } };
    counts = { noId, shared, lines: made.length };
    touched = [...new Set(made.concat(firsts))];
    return { value: E.rebuild(store, value, items), answer: { healed: made.length } };
  }, { store, mode: 'op', via: 'heal', who: null, tier: 'admin' });
  if (out.landed && counts) {
    console.warn(`[quarry-entries] ${co}:${key} healed: gave ${counts.lines} line(s) an id of their own`
      + ` (${counts.noId} had none, ${counts.shared} shared one) at ${out.version}`);
    await mirrorLines(sql, co, key, { ids: touched, removed: [], value: out.value, version: out.version });
  }
  return out;
}
const HEAL_FIRST = Object.freeze({ status: 503, body: LE.UNAVAILABLE, healFirst: true });

// ── The mirror ───────────────────────────────────────────────────────────
const mirrorDate = v => (typeof v === 'string' && realDay(v.slice(0, 10)) ? v.slice(0, 10) : null);
const mirrorNumber = v => {
  if (v === null || v === undefined || v === '') return null;
  const f = numeric(v);
  return Number.isFinite(f) ? f : null;
};
const text = v => (v === undefined || v === null || v === '' ? null : String(v));
function mirrorRow(r) {
  const tons = mirrorNumber(r.tons), price = mirrorNumber(r.pricePerTon);
  return {
    id: String(r.id), date: mirrorDate(r.date),
    location_id: text(r.locationId), location_name: text(r.locationName),
    employee_id: text(r.employeeId), employee_name: text(r.employeeName),
    customer_id: text(r.customerId), customer_name: text(r.customerName),
    product_id: text(r.productId), product_name: text(r.productName),
    tons, price_per_ton: price, payment: text(r.payment),
    total: tons !== null && price !== null ? tons * price : null,
  };
}

/**
 * quarry_sales_entries after a write: the lines `ids` upserted from the list
 * as written at `version` (only while that is still the stored version: a
 * miss re-reads and tries again, twice), and the lines `removed` deleted
 * while the list no longer holds them. Without `value`, the list is read now
 * (a replay). Logged, never thrown: the answer does not wait on the mirror's
 * outcome.
 */
async function mirrorLines(sql, co, key, { ids = [], removed = [], value, version } = {}) {
  if (key !== SALES_KEY) return;
  const scoped = `${co}:${key}`;
  const store = STORE_OF[key];
  try {
    if (removed.length) {
      await sql`
        DELETE FROM quarry_sales_entries
         WHERE company_code = ${co} AND id = ANY(${removed.map(String)}::text[])
           AND NOT EXISTS (SELECT 1 FROM app_data a, jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) AS t
                            WHERE a.key = ${scoped} AND t->>'id' = quarry_sales_entries.id)`;
    }
    if (!ids.length) return;
    let v = value, at = version;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0 || v === undefined || !at) {
        const r = await readVersioned(sql, scoped);
        if (!r.exists) return;
        v = r.value;
        at = r.version;
      }
      const byId = new Map(E.listEntries(store, v).list.map(x => [x.id, x.entry]));
      const rows = ids.map(String).filter(id => byId.has(id) && isObj(byId.get(id))).map(id => mirrorRow(byId.get(id)));
      if (!rows.length) return;
      const landed = await sql`
        INSERT INTO quarry_sales_entries (
          id, company_code, date, location_id, location_name,
          employee_id, employee_name, customer_id, customer_name,
          product_id, product_name, tons, price_per_ton, payment, total, updated_at
        )
        SELECT x.id, ${co}, x.date::date, x.location_id, x.location_name,
               x.employee_id, x.employee_name, x.customer_id, x.customer_name,
               x.product_id, x.product_name, x.tons, x.price_per_ton, x.payment, x.total, NOW()
          FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(
                 id text, date text, location_id text, location_name text, employee_id text, employee_name text,
                 customer_id text, customer_name text, product_id text, product_name text,
                 tons numeric, price_per_ton numeric, payment text, total numeric)
         WHERE EXISTS (SELECT 1 FROM app_data WHERE key = ${scoped} AND updated_at = ${at}::timestamptz)
        ON CONFLICT (company_code, id) DO UPDATE SET
          date = EXCLUDED.date, location_id = EXCLUDED.location_id, location_name = EXCLUDED.location_name,
          employee_id = EXCLUDED.employee_id, employee_name = EXCLUDED.employee_name,
          customer_id = EXCLUDED.customer_id, customer_name = EXCLUDED.customer_name,
          product_id = EXCLUDED.product_id, product_name = EXCLUDED.product_name,
          tons = EXCLUDED.tons, price_per_ton = EXCLUDED.price_per_ton, payment = EXCLUDED.payment,
          total = EXCLUDED.total, updated_at = NOW()
        RETURNING 1 AS hit`;
      if (landed.length) return;
    }
    console.warn(`[quarry-entries] ${scoped}: the mirror of ${ids.length} line(s) missed three times; the next full sync brings it back`);
  } catch (err) {
    console.error(`[quarry-entries] ${scoped}: mirror not written:`, err.message);
  }
}

// ── Answers ──────────────────────────────────────────────────────────────
const bareLine = e => {
  if (!isObj(e)) return e === undefined ? null : e;
  const o = {};
  for (const k of Object.keys(e)) if (!E.STAMPS.includes(k)) o[k] = e[k];
  return o;
};
const oneResult = a => ({ op: a && a.op, id: a && a.id, row: a && a.entry !== undefined ? bareLine(a.entry) : null });
/** A refusal as the caller is sent it: a line in it without the server's stamps (`row`), in Sales Tracking's words. */
function refusalBody(body) {
  const o = Object.assign({}, body);
  if (has(o, 'entry')) { o.row = bareLine(o.entry); delete o.entry; }
  if (o.confirmAll === true) o.detail = WORDS.allGone;
  if (o.error === 'Conflict' && Array.isArray(o.ids)) {
    const n = o.ids.length;
    o.detail = `${n} ${n === 1 ? 'line' : 'lines'} changed since this list was read, so nothing was saved. Read the list again, then make the change again.`;
  }
  return o;
}

// ── Old tabs ─────────────────────────────────────────────────────────────
/**
 * A whole save (PUT) of a key changed one line at a time: from a Quarry page
 * below the key's floor (api/lib/page-rev.js MIN_QUARRY_REV; Sales Tracking's
 * is build 1 since 7B-2), the reload line (409, logged): a tab opened before
 * the one-line page would put its copy back over every change made since.
 * From a page at build 1 or later, "saved one line at a time" (409, logged:
 * no such page sends one). A key with no floor takes the old path: false.
 * `value` null and ?force=1 are weighed the same (an admin cannot force it
 * through: the fix for an old tab is a reload). Answered here; true where it
 * answered.
 */
function refuseWholeSave(req, res, payload, key, what) {
  if (!isOpKey(key)) return false;
  const rev = pageRev(req);
  if (rev < minQuarryRevFor(key)) { refuseOldPage(res, req, payload, what); return true; }
  if (rev >= 1) {
    console.warn(`[quarry-entries] refused ${what}: a whole save from a page of build ${rev}`
      + ` (user ${payload && (payload.username || payload.userId)}${payload && payload.companyCode ? `, ${payload.companyCode}` : ''})`);
    res.status(409).json({ error: 'Reload', detail: WORDS.oneLine });
    return true;
  }
  return false;
}
/** A partial update of such a key: refused; no page sends one. */
function refusePatch(res) {
  return res.status(400).json({ error: 'Sales Tracking lines are changed one at a time or saved whole, not by a partial update.' });
}

// ── Reads ────────────────────────────────────────────────────────────────
/**
 * A stored list as a reader is sent it: healed first where a line has no id
 * of its own (best effort: a failed heal serves the list as stored), then
 * without the stamps no page shows (`_l` stays). { value, version } —
 * version the heal's, where it wrote one.
 */
async function forReader(sql, co, key, value) {
  const store = STORE_OF[key];
  let v = value;
  let version = null;
  if (store && needsHeal(store, v)) {
    try {
      const out = await heal(sql, co, key);
      if (out.landed) { v = out.value; version = out.version; } else if (out.status === 200) {
        const r = await readVersioned(sql, `${co}:${key}`);
        if (r.exists) { v = r.value; version = r.version; }
      }
    } catch (err) { console.error(`[quarry-entries] ${co}:${key}: not healed on a read:`, err.message); }
  }
  if (!Array.isArray(v)) return { value: v, version };
  return {
    value: v.map(e => {
      if (!isObj(e) || !HIDDEN_STAMPS.some(k => has(e, k))) return e;
      const o = Object.assign({}, e);
      for (const k of HIDDEN_STAMPS) delete o[k];
      return o;
    }),
    version,
  };
}

// ── POST ─────────────────────────────────────────────────────────────────
async function whichRemoved(sql, res, payload, key, body, store) {
  const extra = Object.keys(body).filter(k => !['op', 'ids', 'rid'].includes(k));
  if (extra.length) return res.status(400).json(invalid(`which-removed cannot carry "${String(extra[0]).slice(0, 40)}".`).body);
  const ids = Array.isArray(body.ids) ? body.ids.map(x => (typeof x === 'number' && Number.isFinite(x) ? String(x) : x)) : null;
  if (!ids || !ids.length || ids.length > MAX_OPS || ids.some(x => typeof x !== 'string' || !x || x.length > ID_MAX)) {
    return res.status(400).json(invalid('ids is a list of the line ids to look up.').body);
  }
  const rows = await sql`
    SELECT record_id FROM record_tombstones
     WHERE company_code = ${payload.companyCode} AND kind = ${store.kind} AND scope = ${key} AND record_id = ANY(${ids}::text[])`;
  const gone = new Set(rows.map(r => String(r.record_id)));
  return res.status(200).json({ ok: true, removed: [...new Set(ids.filter(id => gone.has(id)))] });
}

/**
 * POST /api/data/<key> for a quarry key changed one line at a time. Reached
 * after [key].js's access check (the PUT's); checked again here.
 */
async function handlePost(sql, req, res, payload, key, scopedKey) {
  noStore(res);
  const store = STORE_OF[key];
  if (!store) return res.status(404).json({ error: 'Not a list', detail: `"${key}" is not changed one line at a time.` });
  if (!payload || !hasDivisionAccess(payload, 'quarry')) return res.status(403).json({ error: WORDS.noAccess });
  const co = payload.companyCode;
  // A page below the key's floor never posts (it saves whole); refused as its save is.
  if (pageRev(req) < minQuarryRevFor(key)) return refuseOldPage(res, req, payload, `a change of ${tabName(key)}`);
  let body = req && req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  if (!isObj(body)) return res.status(400).json(invalid('Send one change (an object with its op), or { ops: [...] } for several.').body);
  let bytes = 0;
  try { bytes = Buffer.byteLength(JSON.stringify(body)); } catch { return res.status(400).json(invalid('The body could not be read.').body); }
  if (bytes > MAX_BODY_BYTES) return res.status(413).json(LE.TOO_LARGE);
  try {
    if (body.op === 'which-removed') return await whichRemoved(sql, res, payload, key, body, store);
    const multi = has(body, 'ops');
    const allowed = multi ? ['rid', 'read', 'ops', 'confirmAll'] : ['rid'].concat(OPS.includes(body.op) ? OP_KEYS[body.op] : ['op']);
    const extra = Object.keys(body).filter(k => !allowed.includes(k));
    if (multi && has(body, 'op')) return res.status(400).json(invalid('Send one change, or ops for several, not both.').body);
    if (!multi && !OPS.includes(body.op)) return res.status(400).json(invalid('op is add, set, remove, restore or which-removed.').body);
    if (extra.length) return res.status(400).json(invalid(`This change cannot carry "${String(extra[0]).slice(0, 40)}".`).body);
    const rid = body.rid === undefined || body.rid === null || body.rid === '' ? null : body.rid;
    if (rid !== null) {
      const bad = ridProblem(req, rid);
      if (bad) {
        if (String(rid).startsWith('mathis.')) console.warn(`[quarry-entries] refused ${key}: a Mathis card's rid sent by a page (user ${payload.username || payload.userId})`);
        return res.status(400).json(invalid(bad).body);
      }
    }
    const mathis = rid !== null && isMathisCall(req) && LE.MATHIS_RID_RE.test(rid);
    let sent;
    if (multi) {
      if (!Array.isArray(body.ops) || !body.ops.length) return res.status(400).json(invalid('ops is a list of one change or more.').body);
      const max = isMathisCall(req) ? MATHIS_MAX_LINES : MAX_OPS;
      if (body.ops.length > max) return res.status(413).json(isMathisCall(req) ? { error: 'TooLarge', detail: WORDS.mathisMax } : LE.TOO_LARGE);
      if (body.confirmAll !== undefined && typeof body.confirmAll !== 'boolean') return res.status(400).json(invalid('confirmAll is true or false.').body);
      if (body.read !== undefined && body.read !== null && body.read !== '' && E.canonVersion(String(body.read)) === null) {
        return res.status(400).json(invalid('read is the version the list was read at.').body);
      }
      if (body.ops.some(o => isObj(o) && has(o, 'rid'))) return res.status(400).json(invalid('The request carries the rid, not each change.').body);
      sent = body.ops;
    } else {
      const one = Object.assign({}, body);
      delete one.rid;
      sent = [one];
    }
    const ops = [];
    for (let i = 0; i < sent.length; i++) {
      const r = readOp(sent[i], { req, mathis });
      if (r.status) {
        const b = Object.assign({}, r.body);
        const o = isObj(sent[i]) ? sent[i] : {};
        if (multi) Object.assign(b, { at: i, id: o.id !== undefined ? o.id : isObj(o.row) && o.row.id !== undefined ? o.row.id : null });
        return res.status(r.status).json(b);
      }
      ops.push(r);
    }
    const login = who(payload);
    // A restore that names its remove: put back only while the tombstone is that remove's.
    for (let i = 0; i < ops.length; i++) {
      if (!ops[i].of) continue;
      const v = await removeVersion(sql, co, key, store, ops[i].of, login, ops[i].req.id);
      if (v.status) return res.status(v.status).json(Object.assign({}, v.body, multi ? { at: i, id: ops[i].req.id } : {}));
      ops[i].req.tombAt = v.at;
    }
    const asked = Object.assign({}, body);
    delete asked.rid;
    const opts = {
      co, rid, print: LE.opsPrint([asked]), who: login, userId: uid(payload), tier: levelFor(payload, 'quarry'),
      precheck: value => (needsHeal(store, value) ? HEAL_FIRST : null),
    };
    const reqs = ops.map(o => o.req);
    const run = () => (multi
      ? E.runOps(sql, scopedKey, store, reqs, Object.assign({}, opts, { read: body.read, confirmAll: body.confirmAll === true }))
      : E.runOp(sql, scopedKey, store, reqs[0], opts));
    let out = await run();
    if (out.healFirst) {
      await heal(sql, co, key);
      out = await run();
      if (out.healFirst) return res.status(503).json(LE.UNAVAILABLE);
    }
    if (out.status !== 200) return res.status(out.status).json(refusalBody(out.body));
    const answers = multi ? (Array.isArray(out.body.results) ? out.body.results : []) : [out.body];
    if (out.landed || out.replayed) {
      const ids = answers.filter(a => isObj(a) && a.op !== 'remove').map(a => String(a.id));
      const removed = answers.filter(a => isObj(a) && a.op === 'remove').map(a => String(a.id));
      await mirrorLines(sql, co, key, out.landed ? { ids, removed, value: out.value, version: out.version } : { ids, removed });
    }
    const tail = Object.assign({ version: out.body.version || null }, out.replayed ? { replayed: true } : {});
    if (multi) return res.status(200).json(Object.assign({ ok: true, results: answers.map(oneResult) }, tail));
    return res.status(200).json(Object.assign({ ok: true }, oneResult(answers[0]), tail));
  } catch (err) {
    console.error('[quarry-entries] POST', key, err.message);
    return res.status(503).json(LE.UNAVAILABLE);
  }
}

module.exports = {
  SALES_KEY, QUARRY_OP_KEYS, isOpKey, tabName, MATHIS_MAX_LINES, MAX_OPS, MAX_BODY_BYTES, WORDS,
  readFields, readOp, newLine, needsHeal, heal, forReader, mirrorLines, refuseWholeSave, refusePatch, handlePost,
};
