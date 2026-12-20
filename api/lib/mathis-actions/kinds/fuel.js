'use strict';
/**
 * Fuel entries (PR 3, G5): a login's own fill-ups on the Fuel Submissions
 * form, each written by the form's own handler (api/fuel-submissions.js),
 * in-process as the confirming login:
 *
 *   fuel.create-draft   POST   /api/fuel-submissions        a draft of one's own
 *   fuel.edit-draft     PUT    ?id=  the whole entry, with expectUpdatedAt
 *   fuel.submit         POST   ?action=submit&id=
 *   fuel.delete-draft   DELETE ?id=   (red: the day and the truck typed)
 *
 * Who: a login with Fuel Submissions (the handler's canSubmit), on its own
 * entries while they are drafts, as fuel.html offers them. Filed under the
 * division 'fuel'. A card carries the thirteen fields the form asks for, as
 * the form shows them; a fuel entry carries no price and no total, and
 * neither does a card.
 *
 * Fuel Admin's paths on everyone's entries (approve, balance, an office edit,
 * a delete), its vehicles and its saved statement matches are in
 * ./fuel-admin.js, on the helpers here.
 */

const auth = require('../../auth');
const { FUEL_CARDS, FUEL_TYPES, US_STATES } = require('../../fuel-options');
const R = require('../resolve');
const { invoke } = require('../invoke');
const C = require('./common');
const TS = require('./timesheet').helpers;

const { txt } = C;
const { clean, lower, isoAt, rowsOf, dayOf, dayText, needsOut, said } = TS;
const HANDLER = 'fuel-submissions';
const OWN = 'fuel';
const ADMIN = 'fuel_admin';

/** The form's thirteen fields, in its order, with its own labels (REPORTED_FIELDS) and the card's row keys. */
const FIELDS = [
  ['work_date', 'date', 'Date'],
  ['employee_username', 'employee', 'Employee'],
  ['fuel_card', 'card', 'Fuel Card Used'],
  ['fuel_type', 'type', 'Fuel Type'],
  ['mileage', 'mileage', 'Mileage'],
  ['truck_number', 'truck', 'Truck Number'],
  ['beginning_meter', 'begin_meter', 'Beginning Meter Reading'],
  ['ending_meter', 'end_meter', 'Ending Meter Reading'],
  ['gallons', 'gallons', 'Gallons'],
  ['fueling_site', 'site', 'Fueling Site'],
  ['city_fueled', 'city', 'City Fueled'],
  ['state', 'state', 'State'],
  ['tank_number', 'tank', 'Tank Number'],
];
const KEYS = FIELDS.map(f => f[0]);
const NUMBER_KEYS = ['mileage', 'truck_number', 'beginning_meter', 'ending_meter', 'gallons', 'tank_number'];

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const NUM = description => ({ type: 'number', description });
const DATE = S(40, 'The day as the user gave it: "today", "yesterday", a weekday, or a date ("12/16"). Leave out when they gave none.');
const TRUCK = NUM('The truck number as the user typed it, to say which entry. Leave out when they gave none.');
const ENTRY = S(200, 'A choice\'s text from an earlier question about which entry.');

/** The fields a fuel entry's change may set: the form's own, as typed. */
const SET_PROPS = {
  date: S(40, 'A new day for the fill-up, as typed.'),
  employee: S(120, 'Who fueled, by their sign-in name as typed. Leave out unless the user named someone.'),
  fuel_card: S(60, 'The fuel card used, as the user said it ("Guttman", "Satterlee", "Wex", "bulk fuel, no card").'),
  fuel_type: S(40, 'The fuel type as the user said it ("diesel", "off road diesel", "on road", "gas").'),
  mileage: NUM('The odometer mileage, as typed.'),
  truck_number: NUM('The truck number, as typed.'),
  beginning_meter: NUM('The tank\'s beginning meter reading, as typed (0 when not Force Fuel).'),
  ending_meter: NUM('The tank\'s ending meter reading, as typed (0 when not Force Fuel).'),
  gallons: NUM('The gallons, as typed.'),
  fueling_site: S(200, 'The fueling site, as typed.'),
  city: S(120, 'The city fueled in, as typed.'),
  state: S(40, 'The state, as typed ("PA", "Ohio").'),
  tank_number: NUM('The tank number, as typed.'),
};
const CLEAR_KEYS = ['employee', 'fuel_card', 'fuel_type', 'mileage', 'truck_number', 'beginning_meter', 'ending_meter', 'gallons', 'fueling_site', 'city',
  'state', 'tank_number'];
const CLEAR = { type: 'array', maxItems: 12, items: { type: 'string', enum: CLEAR_KEYS }, description: 'Fields the user asked to blank out.' };

const TOOLS = [
  {
    name: 'propose_fuel_entry', kind: 'fuel.create-draft', family: 'fuel', verb: 'create', danger: false, ledger: 'only:owner', home: OWN,
    description: 'Prepare a new fuel entry (a fill-up) as a DRAFT on the user\'s own Fuel Submissions, for them to confirm. Only the fields the user gave; the date is today unless they said another day, and the employee is the user unless they named someone. It goes to Fuel Admin only when they submit it.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: SET_PROPS }),
  },
  {
    name: 'propose_fuel_entry_change', kind: 'fuel.edit-draft', family: 'fuel', verb: 'edit', danger: false, ledger: 'only:owner', home: OWN,
    description: 'Prepare a change to one of the user\'s OWN fuel drafts (not yet submitted): any field of the form, for them to confirm. A submitted entry is Fuel Admin\'s.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { date: DATE, truck: TRUCK, entry: ENTRY,
      set: { type: 'object', additionalProperties: false, properties: SET_PROPS, description: 'Only the fields the user asked to change.' }, clear: CLEAR } }),
  },
  {
    name: 'propose_fuel_submit', kind: 'fuel.submit', family: 'fuel', verb: 'edit', danger: false, ledger: 'only:owner', home: OWN,
    description: 'Prepare submitting one of the user\'s OWN fuel drafts to Fuel Admin, for them to confirm. Every field must be filled in first. One entry per card.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { date: DATE, truck: TRUCK, entry: ENTRY } }),
  },
  {
    name: 'propose_fuel_entry_delete', kind: 'fuel.delete-draft', family: 'fuel', verb: 'delete', danger: true, ledger: 'only:owner', home: OWN,
    description: 'Prepare deleting one of the user\'s OWN fuel drafts. The user must type the entry\'s day and truck (as the card shows them) to confirm. Only a draft.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { date: DATE, truck: TRUCK, entry: ENTRY } }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

const no = reason => ({ ok: false, tier: 'none', reason });

/** A login's own entries: Fuel Submissions (the handler's canSubmit, and fuel.html). */
function ownPolicy(authz, division) {
  if (!authz) return no('Your access could not be verified.');
  if (division !== OWN) return no('Your own fuel entries are kept on Fuel Submissions.');
  if (!auth.hasDivisionAccess(authz, 'fuel')) return no('You do not have access to Fuel Submissions.');
  return { ok: true, tier: authz.isPlatformAdmin ? 'platform' : 'self' };
}
function ownTier(authz, division) {
  const p = ownPolicy(authz, division);
  return p.ok ? p.tier : 'none';
}

/**
 * Who may read an own entry's card in the change log beside its owner and a
 * platform admin: Fuel Admin, for a submit only, since fuel-admin.html shows
 * every filed entry and never someone's draft ("the queue never shows
 * someone's unfinished work"). A draft's card (new, changed, deleted) is its
 * owner's alone, whoever else reads the division's log.
 */
const DRAFT_KINDS = new Set(['fuel.create-draft', 'fuel.edit-draft', 'fuel.delete-draft']);
function readerSees(row, authz) {
  if (!row || !authz) return false;
  if (authz.isPlatformAdmin || Number(row.user_id) === Number(authz.userId)) return true;
  if (DRAFT_KINDS.has(row.kind)) return false;
  return auth.hasDivisionAccess(authz, ADMIN);
}

// ── Reading ─────────────────────────────────────────────────────────────────

const numOrNull = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const strOrNull = v => { const s = clean(v); return s || null; };
function dateOnly(v) {
  if (!v) return null;
  if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  const s = txt(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}
/** The record id a card files ("fuel:12"): never the same text as another family's record. */
const idOf = v => txt(v).replace(/^[a-z-]+:/, '');

/** An entry as the handler answers it (dbToEntry), or a raw row, in one shape. */
function entryOf(e) {
  return {
    id: txt(e.id), user_id: Number(e.user_id), username: clean(e.username), status: clean(e.status),
    work_date: dateOnly(e.work_date), employee_username: strOrNull(e.employee_username), fuel_card: strOrNull(e.fuel_card),
    fuel_type: strOrNull(e.fuel_type), gallons: numOrNull(e.gallons), mileage: numOrNull(e.mileage), truck_number: numOrNull(e.truck_number),
    beginning_meter: numOrNull(e.beginning_meter), ending_meter: numOrNull(e.ending_meter), fueling_site: strOrNull(e.fueling_site),
    city_fueled: strOrNull(e.city_fueled), state: strOrNull(e.state), tank_number: numOrNull(e.tank_number),
    balance_status: clean(e.balance_status) || 'pending', balance_note: strOrNull(e.balance_note),
    approved_by_name: clean(e.approved_by_name), import_batch: strOrNull(e.import_batch),
    created_at: isoAt(e.created_at), updated_at: isoAt(e.updated_at),
  };
}
/** An entry's fingerprint: which entry, in which state, last written when (to the millisecond). */
const entryPrint = e => C.printOf(e ? { id: e.id, status: e.status, at: e.updated_at, balance: e.balance_status, note: e.balance_note } : null);

/** The form's thirteen fields of an entry (or of a normalized body). */
function viewOf(x) {
  const e = x || {};
  return {
    work_date: dateOnly(e.work_date), employee_username: strOrNull(e.employee_username), fuel_card: strOrNull(e.fuel_card), fuel_type: strOrNull(e.fuel_type),
    mileage: numOrNull(e.mileage), truck_number: numOrNull(e.truck_number), beginning_meter: numOrNull(e.beginning_meter), ending_meter: numOrNull(e.ending_meter),
    gallons: numOrNull(e.gallons), fueling_site: strOrNull(e.fueling_site), city_fueled: strOrNull(e.city_fueled),
    state: strOrNull(e.state) ? clean(e.state).toUpperCase() : null, tank_number: numOrNull(e.tank_number),
  };
}
const sameField = (a, b) => JSON.stringify(a == null ? null : a) === JSON.stringify(b == null ? null : b);
const changedFields = (before, after) => KEYS.filter(k => !sameField(before[k], after[k]));
const sameView = (a, b) => KEYS.every(k => sameField(a[k], b[k]));

/** The body the form's Save sends: every field, a blank as null. */
const bodyOf = v => Object.fromEntries(KEYS.map(k => [k, v[k] == null ? null : v[k]]));

/** The handler's own normalize (normalizeBody): gallons follow the tank meter as it works them out. */
function normalized(body) {
  const r = require('../../../fuel-submissions')._test.normalizeBody(body);
  if (r.error) return { error: r.error };
  return { view: viewOf(r.data), data: r.data };
}
const missingOf = v => require('../../../fuel-submissions')._test.missingFields(v);

/** One entry as stored now (the confirm's re-read): null when it is gone. */
async function readEntry(sql, co, id) {
  const n = Number(idOf(id));
  if (!Number.isFinite(n)) return null;
  const r = rowsOf(await sql`SELECT * FROM fuel_submissions WHERE company_code = ${co} AND id = ${n}`)[0];
  return r ? entryOf(r) : null;
}

/** The entries the page's own list answers this login (GET, as the page asks). */
async function listEntries(ctx, query) {
  const r = await invoke(HANDLER, { method: 'GET', query, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.entries)) {
    return { error: C.answerWords(r.body, 'The fuel entries could not be read.'), status: r.status };
  }
  return { list: r.body.entries.map(entryOf) };
}

/** The company's sign-in names, as the form's employee picker lists them. */
async function employeesOf(ctx) {
  const r = await invoke('fuel-employees', { method: 'GET', query: {}, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.employees)) return { error: C.answerWords(r.body, 'The employee list could not be read.') };
  return { list: r.body.employees.map(e => clean(e.username)).filter(Boolean) };
}

// ── Words ───────────────────────────────────────────────────────────────────

const STATE_NAME = Object.fromEntries(US_STATES.map(s => [s.code, s.name]));
/** An entry as a choice or a card's record: "12/16 truck 412". */
function entryLabel(e) {
  const day = R.shortDate(e.work_date) || 'undated';
  return e.truck_number != null ? `${day} truck ${R.qtyText(e.truck_number)}` : `${day} fuel entry`;
}
/** The text a delete card asks to be typed: the day and the truck as shown; an entry has no number. */
const deleteTyped = e => (e ? C.typeable(entryLabel(e)) : '');

function valueText(key, v) {
  if (v == null || v === '') return 'Blank';
  if (key === 'work_date') return dayText(v);
  if (key === 'gallons') return `${Number(v).toFixed(2)} gal`;
  if (key === 'state') return STATE_NAME[v] ? `${STATE_NAME[v]} (${v})` : txt(v);
  if (NUMBER_KEYS.includes(key)) return R.qtyText(v);
  return txt(v);
}
const STATUS_TEXT = { draft: 'Draft', submitted: 'Submitted', approved: 'Approved' };
const BALANCE_TEXT = { pending: 'Not balanced yet', balanced: 'Balanced', issue: 'Issue' };

/**
 * The card's rows for an entry: every field the form shows (a blank as
 * "Blank" where `all`, else left out), with a before where it changes.
 */
function entryRows(P, v, { before, onlyChanged, all, status, owner } = {}) {
  const out = [];
  if (owner) out.push(P.row('owner', 'Submitted by', owner));
  for (const [k, key, label] of FIELDS) {
    const changed = before && !sameField(before[k], v[k]);
    if (onlyChanged && !changed) continue;
    if (!all && !changed && (v[k] == null || v[k] === '')) continue;
    // One's own fill-up: "Submitted by drew.p" says who it is; a second
    // "Employee drew.p" under it says nothing more (shown where they differ,
    // or where the employee changes).
    if (k === 'employee_username' && owner && !changed && lower(clean(v[k])) === lower(clean(owner))) continue;
    out.push(P.row(key, label, valueText(k, v[k]), changed ? { before: valueText(k, before[k]) } : {}));
  }
  if (status) out.push(P.row('status', 'Status', status.after, status.before ? { before: status.before } : {}));
  return out;
}

// ── What the user said ──────────────────────────────────────────────────────

const CARD_WORDS = [
  ['Bulk Fuel \u2013 No card', /\bbulk\b|\bno\s+card\b/i],
  ['Guttman', /\bguttman\b/i],
  ['Satterlee', /\bsatterlee\b/i],
  ['Wex', /\bwex\b/i],
];
const TYPE_WORDS = [
  ['Off Road Diesel', /\boff[\s-]*road\b/i],
  ['On Road', /\bon[\s-]*road\b/i],
  ['Diesel', /\bdiesel\b/i],
  ['Gas', /\bgas(?:oline)?\b|\bunleaded\b/i],
];
function namedOption(b, raw, words, what) {
  const s = clean(raw);
  const hit = words.find(([, re]) => re.test(s));
  if (!hit) return { error: `"${s.slice(0, 40)}" is not one of the ${what}.` };
  if (!said(b, hit[1])) return { error: `Use the user's own words for the ${what.replace(/s$/, '')}: they did not say ${hit[0]}.` };
  return { value: hit[0] };
}
function stateOf(b, raw) {
  const s = clean(raw);
  const code = s.length === 2 ? s.toUpperCase() : (US_STATES.find(x => lower(x.name) === lower(s)) || {}).code;
  if (!code || !STATE_NAME[code]) return { error: `"${s.slice(0, 40)}" is not a state.` };
  if (!said(b, new RegExp(`\\b${code}\\b`, 'i')) && !said(b, new RegExp(`\\b${STATE_NAME[code].replace(/\s+/g, '\\s+')}\\b`, 'i'))) {
    return { error: `Use the user's own words for the state: they did not say ${STATE_NAME[code]}.` };
  }
  return { value: code };
}
const SAID_NAME = { mileage: 'mileage', truck_number: 'truck number', beginning_meter: 'beginning meter reading', ending_meter: 'ending meter reading',
  gallons: 'gallons', tank_number: 'tank number' };
function numberOf(b, key, raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return { error: `The ${SAID_NAME[key]} must be a number, 0 or more.` };
  if (!R.anchoredNumber(n, b.typed)) return { error: `Use the user's own ${SAID_NAME[key]}: ${raw} is not in what they typed.` };
  return { value: n };
}
async function employeeOf(b, raw) {
  const s = clean(raw);
  if (!b.inTyped(s)) return { error: `Use the user's own words for who fueled: ${s.slice(0, 60)} is not in what they typed.` };
  const emp = await employeesOf(b.ctx);
  if (emp.error) return { error: emp.error };
  const exact = emp.list.filter(u => lower(u) === lower(s));
  if (exact.length === 1) return { value: exact[0] };
  const words = R.tokens(s);
  const hits = emp.list.filter(u => words.every(w => R.tokens(u).includes(w)));
  if (hits.length === 1) return { value: hits[0] };
  return { needs: true, choices: (hits.length ? hits : emp.list), question: hits.length > 1 ? `More than one sign-in fits "${s.slice(0, 40)}". Who fueled?` : `No sign-in matches "${s.slice(0, 40)}". Who fueled?` };
}

/**
 * The form with the user's fields applied (`set`), and the fields they asked
 * to blank (`clear`): { view } or { out } (an error, or a question).
 */
async function applySet(b, cur, set, clear, { kind, division }) {
  const P = C.preview();
  const v = Object.assign({}, cur);
  const s = Object.assign({}, set || {});
  for (const k of Object.keys(s)) if (s[k] == null || s[k] === '') delete s[k];
  if (s.date) {
    const d = dayOf(b, s.date);
    if (d.error) return { out: { error: d.error } };
    if (d.iso) v.work_date = d.iso;
  }
  if (s.employee) {
    const e = await employeeOf(b, s.employee);
    if (e.needs) return { out: needsOut(P, kind, division, 'employee', e.question, e.choices) };
    if (e.error) return { out: { error: e.error } };
    v.employee_username = e.value;
  }
  if (s.fuel_card) {
    const c = namedOption(b, s.fuel_card, CARD_WORDS, 'fuel cards');
    if (c.error) return { out: { error: c.error } };
    v.fuel_card = c.value;
  }
  if (s.fuel_type) {
    const t = namedOption(b, s.fuel_type, TYPE_WORDS, 'fuel types');
    if (t.error) return { out: { error: t.error } };
    v.fuel_type = t.value;
  }
  if (s.state) {
    const st = stateOf(b, s.state);
    if (st.error) return { out: { error: st.error } };
    v.state = st.value;
  }
  for (const k of NUMBER_KEYS) {
    if (s[k] == null) continue;
    const n = numberOf(b, k, s[k]);
    if (n.error) return { out: { error: n.error } };
    v[k] = n.value;
  }
  for (const [from, to] of [['fueling_site', 'fueling_site'], ['city', 'city_fueled']]) {
    if (!s[from]) continue;
    if (!b.inTyped(s[from])) return { out: { error: `Use the user's own words: ${clean(s[from]).slice(0, 60)} is not in what they typed.` } };
    v[to] = clean(s[from]);
  }
  const CLEAR_TO = { employee: 'employee_username', city: 'city_fueled' };
  for (const k of Array.isArray(clear) ? clear : []) {
    if (!CLEAR_KEYS.includes(k)) continue;
    v[CLEAR_TO[k] || k] = null;
  }
  return { view: v };
}

/** The entry the user named among `list`: by its day, its truck, or a choice sent back; else a question. */
function pickEntry(b, list, input, { kind, division, what }) {
  const P = C.preview();
  const labels = C.uniqueLabels(list, entryLabel, e => e.id);
  const lab = e => labels.get(e.id);
  const choice = clean(input && input.entry);
  if (choice) {
    const hit = list.filter(e => R.norm(lab(e)) === R.norm(choice));
    if (hit.length === 1 && b.typed.some(t => R.norm(t) === R.norm(lab(hit[0])))) return { entry: hit[0] };
  }
  let pool = list;
  if (input && input.date) {
    const d = dayOf(b, input.date);
    if (d.error) return { out: { error: d.error } };
    if (d.iso) pool = pool.filter(e => e.work_date === d.iso);
  }
  if (input && input.truck != null && input.truck !== '') {
    const n = Number(input.truck);
    if (!R.anchoredNumber(n, b.typed)) return { out: { error: `Use the user's own truck number: ${input.truck} is not in what they typed.` } };
    pool = pool.filter(e => e.truck_number === n);
  }
  if (pool.length === 1) return { entry: pool[0] };
  if (!list.length) return { out: { error: `There is no ${what} to choose from. Nothing was prepared.` } };
  return { out: needsOut(P, kind, division, 'entry', pool.length ? `Which ${what}?` : `No ${what} matches that. Which one?`, (pool.length ? pool : list).map(lab)) };
}

/** When this card was first confirmed (its log's first 'confirmed'). */
async function firstConfirmed(sql, row) {
  const f = await sql`SELECT MIN(created_at) AS at FROM mathis_action_log WHERE company_code = ${row.company_code} AND action_id = ${row.id} AND event = 'confirmed'`;
  const at = (rowsOf(f)[0] || {}).at;
  return at ? new Date(at).toISOString() : null;
}

// ── fuel.create-draft ───────────────────────────────────────────────────────

const ADOPTED_NOTE = 'No Undo: this draft was found on Fuel Submissions after an interrupted attempt, and it cannot be told from one saved on the page. Delete it there if it is not wanted.';
/** Own entries on the same day with the same truck: a second copy of the fill-up. */
const nearOf = (list, v) => list.filter(e => e.work_date === v.work_date && v.truck_number != null && e.truck_number === v.truck_number);

async function buildCreate(b, input, preset) {
  const kind = 'fuel.create-draft';
  const P = C.preview();
  const pol = ownPolicy(b.authz, OWN);
  if (!pol.ok) return { refused: pol.reason, kind, division: OWN };
  let v;
  if (preset) v = viewOf(preset.view);
  else {
    const set = Object.assign({}, input || {});
    const base = viewOf({});
    // The form's own defaults: today, and the signed-in login as who fueled
    // when the picker lists them.
    if (!set.date) base.work_date = b.today;
    if (!set.employee) {
      const emp = await employeesOf(b.ctx);
      const mine = (emp.list || []).find(u => lower(u) === lower(b.authz.username));
      if (mine) base.employee_username = mine;
    }
    const keys = Object.keys(set).filter(k => set[k] != null && set[k] !== '' && k !== 'date' && k !== 'employee');
    if (!keys.length) return { error: 'Say what to put on the fuel entry (the truck, the gallons, the fuel card...).' };
    const r = await applySet(b, base, set, [], { kind, division: OWN });
    if (!r.view) return r.out;
    v = r.view;
  }
  const n = normalized(bodyOf(v));
  if (n.error) return { error: n.error };
  const after = n.view;
  const own = await listEntries(b.ctx, { from: after.work_date, to: after.work_date });
  if (own.error) return { error: own.error };
  const near = nearOf(own.list, after);
  const card = P.baseCard(b, { kind, division: OWN, title: `New fuel entry \u00b7 ${dayText(after.work_date)}`, record: entryLabel(after),
    summary: [after.truck_number != null ? `Truck ${R.qtyText(after.truck_number)}` : null, after.gallons != null ? valueText('gallons', after.gallons) : null, 'draft'].filter(Boolean).join(' \u00b7 ') });
  card.blocks.push({ heading: 'Fuel entry', rows: entryRows(P, after, { status: { after: 'Draft' } }) });
  if (!preset && input && input.gallons != null && after.gallons != null && Number(input.gallons) !== after.gallons) {
    card.notes.push(`Gallons follow the tank meter readings, as the form works them out: ${valueText('gallons', after.gallons)}.`);
  }
  const missing = missingOf(after);
  if (missing.length) card.notes.push(`Still to fill in before it can be submitted: ${missing.join(', ')}.`);
  near.forEach(e => card.warnings.push(`You already have ${e.status === 'draft' ? 'a draft' : `a ${e.status} entry`} for ${entryLabel(e)}. This would be a second one.`));
  P.section(card, 'afterwards', 'Afterwards', [
    'Saved as a draft on Fuel Submissions: you can still change it there, and it goes to Fuel Admin when you submit it',
    preset ? 'It is a new draft: the entry deleted before is not brought back as it was' : null,
    'Undo (for 24 hours, while the draft is unchanged) deletes it, with its day and truck typed',
  ]);
  return {
    kind, verb: 'create', division: OWN, record: card.record, card,
    items: [{ kind, division: OWN, recordId: `fuel:new:${after.work_date}`, basePrint: C.printOf(near.map(e => e.id).sort()), before: { near: near.map(e => e.id).sort() },
      after, request: { call: { handler: HANDLER, method: 'POST', query: {}, body: bodyOf(after) } } }],
  };
}

const createdMessage = e => `Saved a fuel draft: ${entryLabel(e)}${e.gallons != null ? ` (${valueText('gallons', e.gallons)})` : ''}.`;

const createRun = {
  async preflight(ctx, row, item) {
    const body = item.request.call.body;
    const own = await listEntries(ctx, { from: body.work_date, to: body.work_date });
    if (own.error) return own;
    if (C.printOf(nearOf(own.list, viewOf(body)).map(e => e.id).sort()) !== item.base_print) {
      return { stale: true, why: `Your fuel entries for ${R.shortDate(body.work_date)} changed since this card was made (one for the same truck was saved or deleted). Nothing was saved.` };
    }
    return { ok: true, current: null };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (!(a.status === 200 && a.body && a.body.ok && a.body.entry)) return C.failure(a);
    const e = entryOf(a.body.entry);
    return { outcome: 'landed', answer: a, after: e, afterPrint: entryPrint(e), message: createdMessage(e) };
  },
  /**
   * After an interrupted attempt: one new draft of this login's exactly as
   * the card showed it, filed since this card was first confirmed. It cannot
   * be told from one saved on the page, so it is marked adopted: no Undo.
   */
  async landed(sql, row, item) {
    const body = item.request.call.body;
    const near = new Set(((item.before && item.before.near) || []).map(String));
    const since = await firstConfirmed(sql, row);
    if (!since || !item.after) return { landed: false };
    const r = await sql`SELECT * FROM fuel_submissions WHERE company_code = ${row.company_code} AND user_id = ${Number(row.user_id)}
      AND work_date = ${body.work_date}::date AND created_at >= ${since}::timestamptz ORDER BY id`;
    const hits = rowsOf(r).map(entryOf).filter(e => !near.has(e.id) && e.status === 'draft' && sameView(viewOf(e), item.after));
    if (hits.length !== 1) return { landed: false };
    return { landed: true, after: Object.assign({}, hits[0], { adopted: true }), afterPrint: entryPrint(hits[0]), message: createdMessage(hits[0]) };
  },
};

async function createUndoCheck(ctx, row, item) {
  const id = item.after && item.after.id;
  const now = id ? await readEntry(ctx.sql, ctx.authz.companyCode, id) : null;
  if (!now || now.status !== 'draft' || entryPrint(now) !== item.after_print) {
    return { reason: 'The draft changed since (it was edited, submitted or deleted), so Undo is no longer offered.' };
  }
  return { ok: true, current: now };
}
const createUndo = (b, row, item, check) => buildDelete(b, null, { entry: check.current });

// ── fuel.edit-draft ─────────────────────────────────────────────────────────

/** The own drafts the form lists (fuel.html loads every draft, whatever its date). */
async function ownDrafts(b) {
  const r = await listEntries(b.ctx, { status: 'draft' });
  if (r.error) return r;
  return { list: r.list.filter(e => e.status === 'draft' && e.user_id === Number(b.authz.userId)) };
}

/**
 * The card for an entry's change (an own draft's, or Fuel Admin's on a filed
 * one, ./fuel-admin.js): the PUT of the whole entry with the changes, and the
 * entry's updated_at as the compare (expectUpdatedAt). `want` (an Undo): the
 * fields to put back as they were.
 */
async function editCard(b, { kind, division, cur, input, want, title, afterwards, owner, complete, extra }) {
  const P = C.preview();
  let v;
  if (want) v = Object.assign(viewOf(cur), viewOf(want));
  else {
    const set = (input && input.set) || {};
    const clear = (input && input.clear) || [];
    if (!Object.keys(set).some(k => set[k] != null && set[k] !== '') && !(Array.isArray(clear) && clear.length)) {
      return { error: 'Say what to change on the fuel entry.' };
    }
    const r = await applySet(b, viewOf(cur), set, clear, { kind, division });
    if (!r.view) return r.out;
    v = r.view;
  }
  const n = normalized(bodyOf(v));
  if (n.error) return { error: n.error };
  const before = viewOf(cur);
  const after = n.view;
  const changed = changedFields(before, after);
  if (!changed.length) return { error: `${entryLabel(cur)} already reads that way. Nothing was prepared.` };
  if (complete) {
    const missing = missingOf(after);
    if (missing.length) return { refused: `A submitted entry cannot be left incomplete: ${missing.join(', ')} would be blank.`, kind, division };
  }
  const card = P.baseCard(b, { kind, division, title, record: entryLabel(cur), summary: changed.map(k => FIELDS.find(f => f[0] === k)[2]).join(', ') });
  card.blocks.push({ heading: 'Fuel entry', rows: entryRows(P, after, { before, onlyChanged: true, owner }) });
  const fx = extra ? extra({ cur, before, after, changed }) : null;
  ((fx && fx.rows) || []).forEach(r => card.blocks[0].rows.push(r));
  ((fx && fx.notes) || []).forEach(x => card.notes.push(x));
  if (!want && input && input.set && input.set.gallons != null && after.gallons != null && Number(input.set.gallons) !== after.gallons) {
    card.notes.push(`Gallons follow the tank meter readings, as the form works them out: ${valueText('gallons', after.gallons)}.`);
  }
  P.section(card, 'afterwards', 'Afterwards', (fx && fx.afterwards) || afterwards);
  return {
    kind, verb: 'edit', division, record: card.record, card,
    items: [{ kind, division, recordId: `fuel:${cur.id}`, basePrint: entryPrint(cur), before: Object.assign({}, before, { at: cur.updated_at, balance: cur.balance_status, note: cur.balance_note }),
      after, request: Object.assign({ call: { handler: HANDLER, method: 'PUT', query: { id: cur.id }, body: Object.assign(bodyOf(after), { expectUpdatedAt: cur.updated_at }) } },
        (fx && fx.request) || {}) }],
  };
}

async function buildEdit(b, input, preset) {
  const kind = 'fuel.edit-draft';
  const pol = ownPolicy(b.authz, OWN);
  if (!pol.ok) return { refused: pol.reason, kind, division: OWN };
  let cur;
  if (preset) cur = preset.entry;
  else {
    const own = await ownDrafts(b);
    if (own.error) return { error: own.error };
    if (!own.list.length) return { refused: 'You have no fuel draft to change: a submitted entry is Fuel Admin\'s.', kind, division: OWN };
    const p = pickEntry(b, own.list, input, { kind, division: OWN, what: 'draft' });
    if (!p.entry) return p.out;
    cur = p.entry;
  }
  if (cur.status !== 'draft' || cur.user_id !== Number(b.authz.userId)) return { refused: `${entryLabel(cur)} is not your draft: a submitted entry is Fuel Admin's.`, kind, division: OWN };
  return editCard(b, { kind, division: OWN, cur, input, want: preset && preset.want, title: `Change your fuel draft \u00b7 ${dayText(cur.work_date)}`, afterwards: [
    'Saved on Fuel Submissions as a draft, as the form saves it',
    'Undo (for 24 hours, while the draft is unchanged) puts the entry back as it was',
  ] });
}

const editedMessage = e => `Saved ${entryLabel(e)}.`;

/** The confirm of an entry's change: re-read, the handler's own compare, and what landed. */
function editRunFor() {
  return {
    async preflight(ctx, row, item) {
      const now = await readEntry(ctx.sql, ctx.authz.companyCode, item.record_id);
      if (!now) return { gone: true };
      if (entryPrint(now) !== item.base_print) return { stale: true, why: `${(row.card && row.card.record) || 'The entry'} changed since this card was made. Nothing was saved.` };
      return { ok: true, current: now };
    },
    async run(ctx, row, item) {
      const a = await C.runCall(ctx, item.request.call);
      if (a.status === 200 && a.body && a.body.ok && a.body.entry) {
        let e = entryOf(a.body.entry);
        // An Undo of an office edit that had cleared the balance mark puts the mark back too.
        const mark = item.request.restoreBalance;
        if (mark && mark.status && mark.status !== 'pending' && e.status === 'approved') {
          const m = await C.runCall(ctx, { handler: HANDLER, method: 'POST', query: { action: 'balance' }, body: { ids: [e.id], balance_status: mark.status, balance_note: mark.note || null } });
          if (m.status === 200 && m.body && Array.isArray(m.body.entries) && m.body.entries[0]) e = entryOf(m.body.entries[0]);
        }
        return { outcome: 'landed', answer: a, after: Object.assign(viewOf(e), { id: e.id }), afterPrint: entryPrint(e), message: editedMessage(e) };
      }
      if (a.status === 409 && a.body && a.body.error === 'changed') return { outcome: 'stale', answer: a, why: C.answerWords(a.body) };
      if (a.status === 404) return { outcome: 'gone', answer: a };
      return C.failure(a);
    },
    async landed(sql, row, item) {
      const now = await readEntry(sql, row.company_code, item.record_id);
      const base = item.request.call.body.expectUpdatedAt;
      if (!now || now.updated_at === base || !sameView(viewOf(now), item.after || {})) return { landed: false };
      return { landed: true, after: Object.assign(viewOf(now), { id: now.id }), afterPrint: entryPrint(now), message: editedMessage(now) };
    },
    goneMessage() { return 'That fuel entry is gone. Nothing was changed.'; },
  };
}

async function ownEditUndoCheck(ctx, row, item) {
  const now = await readEntry(ctx.sql, ctx.authz.companyCode, item.record_id);
  if (!now || entryPrint(now) !== item.after_print) return { reason: 'The entry changed since, so Undo is no longer offered.' };
  if (now.status !== 'draft' || now.user_id !== Number(ctx.authz.userId)) return { reason: 'The entry is no longer your draft, so Undo is no longer offered.' };
  return { ok: true, current: now };
}
const ownEditUndo = (b, row, item, check) => buildEdit(b, null, { entry: check.current, want: viewOf(item.before) });

// ── fuel.submit ─────────────────────────────────────────────────────────────

/** The handler's double-submit rule: a submitted or approved entry for the same day, employee, truck, gallons and card. */
async function duplicateOf(sql, co, e) {
  const r = await sql`SELECT id, status FROM fuel_submissions WHERE company_code = ${co} AND id <> ${Number(e.id)} AND work_date = ${e.work_date}::date
    AND employee_username IS NOT DISTINCT FROM ${e.employee_username} AND truck_number IS NOT DISTINCT FROM ${e.truck_number}
    AND gallons IS NOT DISTINCT FROM ${e.gallons}::numeric AND fuel_card IS NOT DISTINCT FROM ${e.fuel_card}
    AND (status = 'submitted' OR status = 'approved') LIMIT 1`;
  return rowsOf(r)[0] || null;
}

async function buildSubmit(b, input) {
  const kind = 'fuel.submit';
  const P = C.preview();
  const pol = ownPolicy(b.authz, OWN);
  if (!pol.ok) return { refused: pol.reason, kind, division: OWN };
  const own = await ownDrafts(b);
  if (own.error) return { error: own.error };
  if (!own.list.length) return { refused: 'You have no fuel draft to submit.', kind, division: OWN };
  const p = pickEntry(b, own.list, input, { kind, division: OWN, what: 'draft' });
  if (!p.entry) return p.out;
  const cur = await readEntry(b.sql, b.co, p.entry.id);
  if (!cur || cur.status !== 'draft' || cur.user_id !== Number(b.authz.userId)) return { refused: `${entryLabel(p.entry)} is not your draft any more.`, kind, division: OWN };
  // Submit is the gate into Fuel Admin: every field filled in (the handler's missingFields).
  const missing = missingOf(cur);
  if (missing.length) return { refused: `${entryLabel(cur)} cannot be submitted yet: fill in ${missing.join(', ')} first.`, kind, division: OWN };
  const dupe = await duplicateOf(b.sql, b.co, cur);
  if (dupe) return { refused: `A ${dupe.status} fuel entry already covers this truck, date, card and gallons. Delete this draft instead of submitting it again.`, kind, division: OWN };
  const card = P.baseCard(b, { kind, division: OWN, title: `Submit a fuel entry \u00b7 ${dayText(cur.work_date)}`, record: entryLabel(cur),
    summary: `${valueText('gallons', cur.gallons)} \u00b7 sent to Fuel Admin` });
  card.blocks.push({ heading: 'Fuel entry', rows: entryRows(P, viewOf(cur), { all: true, status: { after: 'Submitted (sent to Fuel Admin)', before: 'Draft' } }) });
  P.section(card, 'afterwards', 'Afterwards', [
    'Sent to Fuel Admin for review: it leaves your drafts and you can no longer change it',
    'No Undo: there is no un-submit. Fuel Admin can correct a submitted entry',
  ]);
  return {
    kind, verb: 'edit', division: OWN, record: card.record, card,
    items: [{ kind, division: OWN, recordId: `fuel:${cur.id}`, basePrint: entryPrint(cur), before: { status: 'draft', at: cur.updated_at, label: entryLabel(cur) },
      after: { status: 'submitted' }, request: { call: { handler: HANDLER, method: 'POST', query: { action: 'submit', id: cur.id }, body: {} } } }],
  };
}

const submitRun = {
  async preflight(ctx, row, item) {
    const now = await readEntry(ctx.sql, ctx.authz.companyCode, item.record_id);
    if (!now) return { gone: true };
    if (entryPrint(now) !== item.base_print) return { stale: true, why: `${(row.card && row.card.record) || 'The draft'} changed since this card was made. Nothing was submitted.` };
    return { ok: true, current: now };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (a.status === 200 && a.body && a.body.ok && a.body.entry) {
      const e = entryOf(a.body.entry);
      return { outcome: 'landed', answer: a, after: { status: e.status, id: e.id }, afterPrint: entryPrint(e), message: `Submitted ${entryLabel(e)} to Fuel Admin.` };
    }
    if (a.status === 404) return { outcome: 'gone', answer: a };
    // The handler's own refusals (a field still blank, a second copy of a filed fill-up) in its words: never an override.
    return C.failure(a);
  },
  async landed(sql, row, item) {
    const now = await readEntry(sql, row.company_code, item.record_id);
    if (!now || now.status !== 'submitted' || now.updated_at === (item.before && item.before.at)) return { landed: false };
    return { landed: true, after: { status: now.status, id: now.id }, afterPrint: entryPrint(now), message: `Submitted ${entryLabel(now)} to Fuel Admin.` };
  },
  goneMessage() { return 'That draft is gone. Nothing was submitted.'; },
};

// ── fuel.delete-draft ───────────────────────────────────────────────────────

async function buildDelete(b, input, preset) {
  const kind = 'fuel.delete-draft';
  const P = C.preview();
  const pol = ownPolicy(b.authz, OWN);
  if (!pol.ok) return { refused: pol.reason, kind, division: OWN };
  let cur;
  if (preset) cur = preset.entry;
  else {
    const own = await ownDrafts(b);
    if (own.error) return { error: own.error };
    if (!own.list.length) return { refused: 'You have no fuel draft to delete: a submitted entry is Fuel Admin\'s.', kind, division: OWN };
    const p = pickEntry(b, own.list, input, { kind, division: OWN, what: 'draft' });
    if (!p.entry) return p.out;
    cur = p.entry;
  }
  const now = await readEntry(b.sql, b.co, cur.id);
  if (!now) return { error: `${entryLabel(cur)} is gone already. Nothing was prepared.` };
  cur = now;
  if (cur.status !== 'draft' || cur.user_id !== Number(b.authz.userId)) return { refused: `${entryLabel(cur)} is not your draft: a submitted entry is Fuel Admin's.`, kind, division: OWN };
  const typed = deleteTyped(cur);
  const card = P.baseCard(b, { kind, division: OWN, title: `Delete a fuel draft \u00b7 ${dayText(cur.work_date)}`, record: entryLabel(cur),
    summary: cur.gallons != null ? valueText('gallons', cur.gallons) : 'draft' });
  card.blocks.push({ heading: 'Fuel entry', rows: entryRows(P, viewOf(cur), { status: { after: 'Deleted', before: 'Draft' } }) });
  P.section(card, 'afterwards', 'Afterwards', [
    'The draft is deleted from Fuel Submissions',
    'Undo (for 24 hours) saves it again as a new draft, as it was',
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  return {
    kind, verb: 'delete', division: OWN, record: card.record, card,
    items: [{ kind, division: OWN, recordId: `fuel:${cur.id}`, basePrint: entryPrint(cur), before: cur, after: null,
      request: { call: { handler: HANDLER, method: 'DELETE', query: { id: cur.id }, body: {} }, confirmText: typed } }],
  };
}

function deleteRunFor(what) {
  return {
    async preflight(ctx, row, item) {
      const now = await readEntry(ctx.sql, ctx.authz.companyCode, item.record_id);
      if (!now) return { gone: true };
      if (entryPrint(now) !== item.base_print) return { stale: true, why: `${(row.card && row.card.record) || 'The entry'} changed since this card was made. Nothing was deleted.` };
      return { ok: true, current: now };
    },
    async run(ctx, row, item) {
      const a = await C.runCall(ctx, item.request.call);
      if (a.status === 200 && a.body && a.body.ok) return { outcome: 'landed', answer: a, after: null, afterPrint: null, message: `Deleted the ${what} ${entryLabel(item.before)}.` };
      if (a.status === 404) return { outcome: 'gone', answer: a };
      return C.failure(a);
    },
    async landed(sql, row, item) {
      if (await readEntry(sql, row.company_code, item.record_id)) return { landed: false };
      return { landed: true, after: null, afterPrint: null, message: `Deleted the ${what} ${entryLabel(item.before)}.` };
    },
    goneMessage() { return `That ${what} was already gone. Nothing more was deleted.`; },
  };
}

async function deleteUndoCheck(ctx, row, item) {
  if (await readEntry(ctx.sql, ctx.authz.companyCode, item.record_id)) return { reason: 'The entry is back, so Undo is no longer offered.' };
  if (!item.before || !item.before.work_date) return { reason: 'There is nothing to save again.' };
  return { ok: true, current: item.before };
}
const deleteUndo = (b, row, item, check) => buildCreate(b, null, { view: viewOf(check.current) });

// ── The registry entries ────────────────────────────────────────────────────

const noUndo = () => ({ reason: 'No Undo for this change.' });
/** cardFields for the standard tiers, and the fuel pages' own: self (one's own entry). */
function fields(seeing) {
  const out = C.cardFields(seeing);
  const s = seeing.self;
  out.self = { rows: s ? s.rows.slice() : [], sections: s ? s.sections.slice() : [], tags: [] };
  return out;
}
const ENTRY_ROWS = ['owner'].concat(FIELDS.map(f => f[1]), ['status', 'balance', 'balance_note']);
const OWN_FIELDS = fields({ self: { rows: ENTRY_ROWS, sections: ['afterwards'] }, platform: { rows: ENTRY_ROWS, sections: ['afterwards'] } });

/** The records message: the entry changed, for Fuel Submissions' list and Fuel Admin's grid. */
function fuelTouched(row, item, after) {
  const id = (after && after.id) || idOf(item && item.record_id);
  return { kind: 'fuel', divisions: [row.division], ids: /^\d+$/.test(String(id)) ? [String(id)] : [] };
}

function spec(key, o) {
  return Object.assign({
    key, family: o.family || 'fuel', records: o.records || 'fuel', verb: o.verb, danger: Boolean(o.danger), tool: o.tool || null,
    policy: o.policy, cardTier: o.cardTier, cardFields: o.fields, readerSees: o.readerSees,
    inverse: o.inverse,
    noUndoAtLevel: o.noUndoAtLevel || (() => 'Undo is not available at your level now.'),
    noUndoNote: o.noUndoNote,
    confirmText: o.danger ? o.confirmText : null,
    touched: o.touched || fuelTouched,
    undoCheck: o.undoCheck || noUndo, buildUndo: o.buildUndo || (() => ({ error: 'No Undo for this change.' })),
  }, o.run);
}

const OWN_SPEC = { policy: ownPolicy, cardTier: ownTier, fields: OWN_FIELDS, readerSees };
const KINDS = {
  'fuel.create-draft': spec('fuel.create-draft', Object.assign({ verb: 'create', tool: 'propose_fuel_entry',
    inverse: item => (item && item.after && item.after.adopted ? null : 'fuel.delete-draft'),
    noUndoNote: item => (item && item.after && item.after.adopted ? ADOPTED_NOTE : 'No Undo for this change.'),
    undoCheck: createUndoCheck, buildUndo: createUndo, run: createRun }, OWN_SPEC)),
  'fuel.edit-draft': spec('fuel.edit-draft', Object.assign({ verb: 'edit', tool: 'propose_fuel_entry_change',
    inverse: () => 'fuel.edit-draft', undoCheck: ownEditUndoCheck, buildUndo: ownEditUndo, run: editRunFor() }, OWN_SPEC)),
  'fuel.submit': spec('fuel.submit', Object.assign({ verb: 'edit', tool: 'propose_fuel_submit',
    inverse: () => null, noUndoNote: () => 'No Undo: there is no un-submit. Fuel Admin can correct a submitted entry.', run: submitRun }, OWN_SPEC)),
  'fuel.delete-draft': spec('fuel.delete-draft', Object.assign({ verb: 'delete', danger: true, tool: 'propose_fuel_entry_delete',
    inverse: () => 'fuel.create-draft', confirmText: rec => deleteTyped(rec && rec.work_date ? rec : null),
    undoCheck: deleteUndoCheck, buildUndo: deleteUndo, run: deleteRunFor('draft') }, OWN_SPEC)),
};

const BUILDERS = {
  propose_fuel_entry: buildCreate,
  propose_fuel_entry_change: buildEdit,
  propose_fuel_submit: buildSubmit,
  propose_fuel_entry_delete: buildDelete,
};

module.exports = {
  OWN, ADMIN, HANDLER, FIELDS, SET_PROPS, CLEAR, S, NUM, DATE, TRUCK, ENTRY, FUEL_CARDS, FUEL_TYPES,
  TOOLS, KINDS, BUILDERS, ownPolicy, readerSees, fields, spec, fuelTouched, ENTRY_ROWS,
  // Shared with ./fuel-admin.js.
  helpers: { entryOf, entryPrint, viewOf, bodyOf, normalized, missingOf, readEntry, listEntries, entryLabel, deleteTyped, valueText, entryRows,
    pickEntry, editCard, editRunFor, deleteRunFor, firstConfirmed, idOf, sameView, changedFields, STATUS_TEXT, BALANCE_TEXT, numOrNull, strOrNull, dateOnly },
  _test: { entryLabel, deleteTyped, viewOf, entryPrint, namedOption, stateOf, CARD_WORDS, TYPE_WORDS, nearOf, idOf },
};
