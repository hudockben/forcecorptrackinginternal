'use strict';
/**
 * Quarry Sales drafts (PR 3, G5): a login's own sale drafts on the Quarry
 * Sales form, each written by the form's own handler
 * (api/quarry-sales-submissions.js), in-process as the confirming login:
 *
 *   qsales.draft.create  POST   /api/quarry-sales-submissions   a draft of one's own
 *   qsales.draft.edit    PUT    ?id=  the whole draft, as the form saves it
 *   qsales.delete        DELETE ?id=  (red: the day and the customer typed)
 *
 * Who: a login with Quarry Sales (the handler's canSubmit), on its own drafts,
 * as quarry-sales.html offers them. Filed under the division 'quarry_sales'.
 * Submitting a sale (it posts into the office's Sales Tracking grid) stays on
 * the form, and so does the office's removal of a submitted sale or of
 * someone else's draft. A draft whose row is already in Sales Tracking (an
 * earlier submit that did not finish) is the form's too: its delete writes
 * the office's grid.
 *
 * A card carries what the form shows the one who filled it in: the date, the
 * pit, who sold it, the customer, the product, the tons, the price a ton, the
 * amount charged and the payment. The amount is the handler's: tons times
 * price, and else the amount the row was recorded at (dbToEntry), which a
 * save keeps while tons or price is blank (its UPDATE coalesces).
 */

const auth = require('../../auth');
const R = require('../resolve');
const { invoke } = require('../invoke');
const C = require('./common');
const TS = require('./timesheet').helpers;

const { txt } = C;
const { clean, lower, isoAt, rowsOf, dayOf, dayText, needsOut, said } = TS;
const HANDLER = 'quarry-sales-submissions';
const DIVISION = 'quarry_sales';

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const NUM = description => ({ type: 'number', description });
const PICKS = [
  // [the tool's key, the handler's id and name keys, the lists' bucket, the card's row key and label]
  ['location', 'location_id', 'location_name', 'locations', 'location', 'Location'],
  ['employee', 'employee_id', 'employee_name', 'employees', 'employee', 'Employee'],
  ['customer', 'customer_id', 'customer_name', 'customers', 'customer', 'Customer'],
  ['product', 'product_id', 'product_name', 'products', 'product', 'Product'],
];
const SET_PROPS = {
  date: S(40, 'The day of the sale, as typed ("today", "12/16"). Leave out when they gave none.'),
  location: S(120, 'The pit or location, as the user named it.'),
  employee: S(120, 'Who sold it, as the user named them. Leave out unless the user named someone.'),
  customer: S(120, 'The customer, as the user named them.'),
  product: S(120, 'The product, as the user named it ("#57", "crusher run").'),
  tons: NUM('The tons, as typed.'),
  price_per_ton: NUM('The price a ton, as typed.'),
  payment: S(20, 'How it was paid, as the user said it ("cash", "credit").'),
};
const CLEAR_KEYS = ['location', 'employee', 'customer', 'product', 'tons', 'price_per_ton', 'payment'];
const REF = {
  date: S(40, 'The draft\'s day as the user gave it. Leave out when they gave none.'),
  customer: S(120, 'The draft\'s customer, as the user named it, to say which draft. Leave out when they named none.'),
  sale: S(200, 'A choice\'s text from an earlier question about which draft.'),
};

const TOOLS = [
  {
    name: 'propose_sale_draft', kind: 'qsales.draft.create', family: 'quarry-sales', verb: 'create', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare a new sale DRAFT on the user\'s own Quarry Sales form (date, location, employee, customer, product, tons, price a ton, payment), for them to confirm. Only the fields the user gave; the date is today unless they said another day. It goes into Sales Tracking only when they submit it on the form.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: SET_PROPS }),
  },
  {
    name: 'propose_sale_draft_change', kind: 'qsales.draft.edit', family: 'quarry-sales', verb: 'edit', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare a change to one of the user\'s OWN Quarry Sales drafts (not yet submitted), for them to confirm. A submitted sale is the quarry office\'s.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: Object.assign({}, REF, {
      set: { type: 'object', additionalProperties: false, properties: SET_PROPS, description: 'Only the fields the user asked to change.' },
      clear: { type: 'array', maxItems: 7, items: { type: 'string', enum: CLEAR_KEYS }, description: 'Fields the user asked to blank out.' },
    }) }),
  },
  {
    name: 'propose_sale_draft_delete', kind: 'qsales.delete', family: 'quarry-sales', verb: 'delete', danger: true, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare deleting one of the user\'s OWN Quarry Sales drafts. The user must type the draft\'s day and customer (as the card shows them) to confirm. Only a draft of their own.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: REF }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

const no = reason => ({ ok: false, tier: 'none', reason });
/** A login's own drafts: Quarry Sales (the handler's canSubmit, and quarry-sales.html). */
function ownPolicy(authz, division) {
  if (!authz) return no('Your access could not be verified.');
  if (division !== DIVISION) return no('Your own sale drafts are kept on Quarry Sales.');
  if (!auth.hasDivisionAccess(authz, DIVISION)) return no('You do not have access to Quarry Sales.');
  return { ok: true, tier: authz.isPlatformAdmin ? 'platform' : 'self' };
}
function ownTier(authz, division) {
  const p = ownPolicy(authz, division);
  return p.ok ? p.tier : 'none';
}
/**
 * Who may read a draft's card in the change log: its owner and a platform
 * admin only. Every kind here is a draft's, and quarry-sales.html loads
 * drafts only as the caller's own ("an unfinished sale of somebody else's is
 * not something anyone here can act on"); the quarry office sees a sale once
 * it is submitted, on the page.
 */
function readerSees(row, authz) {
  if (!row || !authz) return false;
  return Boolean(authz.isPlatformAdmin || Number(row.user_id) === Number(authz.userId));
}

// ── Reading ─────────────────────────────────────────────────────────────────

const numOrNull = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const idOf = v => txt(v).replace(/^sale:/, '');
const KEYS = ['work_date', 'location_id', 'location_name', 'employee_id', 'employee_name', 'customer_id', 'customer_name', 'product_id', 'product_name',
  'tons', 'price_per_ton', 'payment'];
function dateOnly(v) {
  if (!v) return null;
  if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  const s = txt(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}
/** A sale as the handler answers it (dbToEntry), or a raw row, in one shape. */
function saleOf(e) {
  return {
    id: txt(e.id), user_id: Number(e.user_id), username: clean(e.username), status: clean(e.status), work_date: dateOnly(e.work_date),
    location_id: clean(e.location_id), location_name: clean(e.location_name), employee_id: clean(e.employee_id), employee_name: clean(e.employee_name),
    customer_id: clean(e.customer_id), customer_name: clean(e.customer_name), product_id: clean(e.product_id), product_name: clean(e.product_name),
    tons: numOrNull(e.tons), price_per_ton: numOrNull(e.price_per_ton), payment: clean(e.payment),
    // The amount the page lists (the handler's dbToEntry): tons x price, else
    // the amount recorded on the row. stored_amount is the column itself,
    // meaningful only on a row read straight from the table (readSale).
    amount_charged: amountOf({ tons: e.tons, price_per_ton: e.price_per_ton }) ?? numOrNull(e.amount_charged),
    stored_amount: numOrNull(e.amount_charged),
    created_at: isoAt(e.created_at), updated_at: isoAt(e.updated_at),
  };
}
const viewOf = s => Object.assign(Object.fromEntries(KEYS.map(k => [k, s[k] == null ? (k === 'tons' || k === 'price_per_ton' || k === 'work_date' ? null : '') : s[k]])),
  { amount_charged: numOrNull(s.amount_charged) });
const salePrint = s => C.printOf(s ? { id: s.id, status: s.status, at: s.updated_at } : null);
// The names follow the quarry's lists on every write (resolveListNames): a sale is the same when its ids and figures are.
const SAME_KEYS = KEYS.filter(k => !/_name$/.test(k));
// The amount as the card showed it, where the card carried one (a card made before it did carries none).
const sameView = (a, b) => SAME_KEYS.every(k => JSON.stringify(a[k] == null ? null : a[k]) === JSON.stringify(b[k] == null ? null : b[k]))
  && PICKS.every(([, idK, nameK]) => a[idK] || b[idK] || lower(a[nameK]) === lower(b[nameK]))
  && (!Object.prototype.hasOwnProperty.call(b, 'amount_charged') || numOrNull(a.amount_charged) === numOrNull(b.amount_charged));
const amountOf = v => require('../../../quarry-sales-submissions')._test.amountFrom(v.tons, v.price_per_ton);

async function readSale(sql, co, id) {
  const n = Number(idOf(id));
  if (!Number.isFinite(n)) return null;
  const r = rowsOf(await sql`SELECT * FROM quarry_sales_submissions WHERE company_code = ${co} AND id = ${n}`)[0];
  return r ? saleOf(r) : null;
}
/** The drafts the form lists for this login (GET ?status=draft: always one's own). */
async function ownDrafts(b) {
  const r = await invoke(HANDLER, { method: 'GET', query: { status: 'draft' }, authorization: b.ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.entries)) return { error: C.answerWords(r.body, 'Your sale drafts could not be read.') };
  return { list: r.body.entries.map(saleOf).filter(s => s.status === 'draft' && s.user_id === Number(b.authz.userId)) };
}
/** The form's pick lists (GET /api/quarry-sales-lists): ids and names only. */
async function listsOf(b) {
  const r = await invoke('quarry-sales-lists', { method: 'GET', query: {}, authorization: b.ctx.authorization });
  if (r.status !== 200 || !r.body) return { error: C.answerWords(r.body, 'The quarry\'s lists could not be read.') };
  return { lists: r.body };
}
/** Is this submission's row in the office's Sales Tracking grid already (an earlier submit that did not finish)? */
async function injected(sql, co, id) {
  const { QUARRY_SALES_BLOB, salesRowIdPrefix } = require('../../quarry-sales-injected');
  const rows = rowsOf(await sql`SELECT value FROM app_data WHERE key = ${`${co}:${QUARRY_SALES_BLOB}`}`);
  const arr = rows.length && Array.isArray(rows[0].value) ? rows[0].value : [];
  const prefix = salesRowIdPrefix(idOf(id));
  return arr.some(r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix));
}

// ── Words ───────────────────────────────────────────────────────────────────

/** A draft as a choice or a card's record: "12/16 Ridge Builders". */
const saleLabel = s => `${R.shortDate(s.work_date) || 'undated'} ${s.customer_name || 'sale draft'}`;
const deleteTyped = s => (s ? C.typeable(saleLabel(s)) : '');
const money = n => (n == null ? 'Blank' : R.money(n));
function rowsFor(P, v, before) {
  const out = [];
  const add = (key, label, text, was) => {
    const changed = before && was !== text;
    if (before && !changed) return;
    if (!before && text === 'Blank') return;
    out.push(P.row(key, label, text, changed ? { before: was } : {}));
  };
  add('date', 'Date', v.work_date ? dayText(v.work_date) : 'Blank', before && (before.work_date ? dayText(before.work_date) : 'Blank'));
  for (const [, , nameK, , key, label] of PICKS) add(key, label, v[nameK] || 'Blank', before && (before[nameK] || 'Blank'));
  add('tons', 'Tons', v.tons == null ? 'Blank' : R.qtyText(v.tons), before && (before.tons == null ? 'Blank' : R.qtyText(before.tons)));
  add('price', 'Price / Ton', money(v.price_per_ton), before && money(before.price_per_ton));
  add('amount', 'Amount charged', money(v.amount_charged), before && money(before.amount_charged));
  add('payment', 'Payment', v.payment || 'Blank', before && (before.payment || 'Blank'));
  return out;
}

// ── What the user said ──────────────────────────────────────────────────────

const PAY_WORDS = [['Cash', /\bcash\b/i], ['Credit', /\bcredit\b|\bcharge(?:d)?\b|\bon\s+account\b/i]];
async function applySet(b, base, set, clear, { kind }) {
  const P = C.preview();
  const v = Object.assign({}, base);
  const s = Object.assign({}, set || {});
  for (const k of Object.keys(s)) if (s[k] == null || s[k] === '') delete s[k];
  if (s.date) {
    const d = dayOf(b, s.date);
    if (d.error) return { out: { error: d.error } };
    if (d.iso) v.work_date = d.iso;
  }
  const want = PICKS.filter(([k]) => s[k]);
  if (want.length) {
    const L = await listsOf(b);
    if (L.error) return { out: { error: L.error } };
    for (const [k, idK, nameK, bucket, , label] of want) {
      const list = (L.lists[bucket] || []).map(x => ({ id: clean(x.id), name: clean(x.name) })).filter(x => x.id && x.name);
      const labels = C.uniqueLabels(list, x => x.name, x => x.id);
      const pick = C.pickNamed(b, list, s[k], { names: x => [x.name], label: x => labels.get(x.id), what: label.toLowerCase(), where: 'on the quarry\'s lists' });
      if (!pick.hit) {
        return { out: Object.assign(P.needs(k, pick.question, pick.choices.slice(0, R.MAX_CHOICES).map(x => ({ label: labels.get(x.id), value: labels.get(x.id) }))),
          { kind, division: DIVISION }) };
      }
      v[idK] = pick.hit.id;
      v[nameK] = pick.hit.name;
    }
  }
  for (const [k, what] of [['tons', 'tons'], ['price_per_ton', 'price a ton']]) {
    if (s[k] == null) continue;
    const n = Number(s[k]);
    if (!Number.isFinite(n) || n <= 0) return { out: { error: `The ${what} must be more than zero.` } };
    if (!R.anchoredNumber(n, b.typed)) return { out: { error: `Use the user's own ${what}: ${s[k]} is not in what they typed.` } };
    v[k] = n;
  }
  if (s.payment) {
    const hit = PAY_WORDS.find(([, re]) => re.test(s.payment));
    if (!hit) return { out: { error: `"${clean(s.payment).slice(0, 20)}" is not a payment the form takes (Cash or Credit).` } };
    if (!said(b, hit[1])) return { out: { error: `Use the user's own words for the payment: they did not say ${hit[0].toLowerCase()}.` } };
    v.payment = hit[0];
  }
  for (const k of Array.isArray(clear) ? clear : []) {
    const p = PICKS.find(x => x[0] === k);
    if (p) { v[p[1]] = ''; v[p[2]] = ''; } else if (k === 'tons' || k === 'price_per_ton') v[k] = null; else if (k === 'payment') v.payment = '';
  }
  return { view: v };
}

/** The handler's own normalize: { view } or { error }. */
function normalized(v) {
  const r = require('../../../quarry-sales-submissions')._test.normalizeBody(v);
  if (r.error) return { error: r.error };
  if (!r.data.work_date) return { error: 'Pick a date before saving.' };
  // amount_charged: the handler's own, tons x price (null while either is blank).
  return { view: viewOf(Object.assign({}, v, r.data)) };
}
const bodyOf = v => Object.fromEntries(KEYS.map(k => [k, v[k] == null ? '' : v[k]]));

function pickDraft(b, list, input, { kind }) {
  const P = C.preview();
  const labels = C.uniqueLabels(list, saleLabel, s => s.id);
  const lab = s => labels.get(s.id);
  const choice = clean(input && input.sale);
  if (choice) {
    const hit = list.filter(s => R.norm(lab(s)) === R.norm(choice));
    if (hit.length === 1 && b.typed.some(t => R.norm(t) === R.norm(lab(hit[0])))) return { sale: hit[0] };
  }
  let pool = list;
  if (input && input.date) {
    const d = dayOf(b, input.date);
    if (d.error) return { out: { error: d.error } };
    if (d.iso) pool = pool.filter(s => s.work_date === d.iso);
  }
  const who = clean(input && input.customer);
  if (who) {
    if (!b.inTyped(who)) return { out: { error: `Use the user's own words for the customer: ${who.slice(0, 60)} is not in what they typed.` } };
    const words = R.tokens(who);
    pool = pool.filter(s => words.every(w => R.tokens(s.customer_name).includes(w)));
  }
  if (pool.length === 1) return { sale: pool[0] };
  return { out: needsOut(P, kind, DIVISION, 'sale', pool.length ? 'Which draft?' : 'No draft matches that. Which one?', (pool.length ? pool : list).map(lab)) };
}

async function firstConfirmed(sql, row) {
  const f = await sql`SELECT MIN(created_at) AS at FROM mathis_action_log WHERE company_code = ${row.company_code} AND action_id = ${row.id} AND event = 'confirmed'`;
  const at = (rowsOf(f)[0] || {}).at;
  return at ? new Date(at).toISOString() : null;
}

// ── qsales.draft.create ─────────────────────────────────────────────────────

const ADOPTED_NOTE = 'No Undo: this draft was found on Quarry Sales after an interrupted attempt, and it cannot be told from one saved on the form. Delete it there if it is not wanted.';
const nearOf = (list, v) => list.filter(s => s.work_date === v.work_date && v.customer_name && lower(s.customer_name) === lower(v.customer_name)
  && (s.product_id || s.product_name) === (v.product_id || v.product_name) && s.tons === v.tons);

/** The signed-in login on the quarry's employee list, as the form preselects it (an exact name, or one surname only). */
function preselect(lists, username) {
  const me = lower(username);
  const roster = (lists.employees || []).map(x => ({ id: clean(x.id), name: clean(x.name) }));
  let hit = roster.find(x => lower(x.name) === me);
  if (!hit) {
    const by = roster.filter(x => lower(x.name).endsWith(` ${me}`));
    if (by.length === 1) hit = by[0];
  }
  return hit || null;
}

async function buildCreate(b, input, preset) {
  const kind = 'qsales.draft.create';
  const P = C.preview();
  const pol = ownPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let v;
  if (preset) v = viewOf(preset.view);
  else {
    const set = Object.assign({}, input || {});
    if (!Object.keys(set).some(k => k !== 'date' && set[k] != null && set[k] !== '')) return { error: 'Say what to put on the sale (the customer, the product, the tons...).' };
    const base = viewOf({ work_date: b.today });
    if (!set.employee) {
      const L = await listsOf(b);
      const me = L.lists ? preselect(L.lists, b.authz.username) : null;
      if (me) { base.employee_id = me.id; base.employee_name = me.name; }
    }
    const r = await applySet(b, base, set, [], { kind });
    if (!r.view) return r.out;
    v = r.view;
  }
  const n = normalized(v);
  if (n.error) return { error: n.error };
  const after = n.view;
  const own = await invoke(HANDLER, { method: 'GET', query: { from: after.work_date, to: after.work_date }, authorization: b.ctx.authorization });
  const mine = own.status === 200 && own.body && Array.isArray(own.body.entries) ? own.body.entries.map(saleOf) : [];
  const near = nearOf(mine, after);
  const card = P.baseCard(b, { kind, division: DIVISION, title: `New sale draft \u00b7 ${dayText(after.work_date)}`, record: saleLabel(after),
    summary: [after.product_name || null, after.tons != null ? `${R.qtyText(after.tons)} tons` : null, 'draft'].filter(Boolean).join(' \u00b7 ') });
  card.blocks.push({ heading: 'Sale', rows: rowsFor(P, after, null).concat([P.row('status', 'Status', 'Draft')]) });
  const missing = require('../../../quarry-sales-submissions')._test.missingFields(after);
  if (missing.length) card.notes.push(`Still to fill in before it can be submitted: ${missing.join(', ')}.`);
  if (preset && numOrNull(preset.view.amount_charged) != null && after.amount_charged == null) {
    card.notes.push(`The amount it was recorded at (${money(preset.view.amount_charged)}) is not saved again: a new draft's amount is worked out from tons and price.`);
  }
  near.forEach(s => card.warnings.push(`You already have ${s.status === 'draft' ? 'a draft' : 'a submitted sale'} like it: ${saleLabel(s)}. This would be a second one.`));
  P.section(card, 'afterwards', 'Afterwards', [
    'Saved as a draft on Quarry Sales: you can still change it there, and it goes into Sales Tracking when you submit it on the form',
    preset ? 'It is a new draft: the one deleted before is not brought back as it was' : null,
    'Undo (for 24 hours, while the draft is unchanged) deletes it, with its day and customer typed',
  ]);
  return {
    kind, verb: 'create', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: `sale:new:${after.work_date}`, basePrint: C.printOf(near.map(s => s.id).sort()), before: { near: near.map(s => s.id).sort() },
      after, request: { call: { handler: HANDLER, method: 'POST', query: {}, body: bodyOf(after) } } }],
  };
}

const createdMessage = s => `Saved a sale draft: ${saleLabel(s)}.`;
const createRun = {
  async preflight(ctx, row, item) {
    const body = item.request.call.body;
    const own = await invoke(HANDLER, { method: 'GET', query: { from: body.work_date, to: body.work_date }, authorization: ctx.authorization });
    if (own.status !== 200 || !own.body || !Array.isArray(own.body.entries)) return { error: C.answerWords(own.body, 'Your sales could not be read.'), status: own.status };
    if (C.printOf(nearOf(own.body.entries.map(saleOf), viewOf(body)).map(s => s.id).sort()) !== item.base_print) {
      return { stale: true, why: `Your sales for ${R.shortDate(body.work_date)} changed since this card was made (one like it was saved or deleted). Nothing was saved.` };
    }
    return { ok: true, current: null };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (!(a.status === 200 && a.body && a.body.ok && a.body.entry)) return C.failure(a);
    const s = saleOf(a.body.entry);
    return { outcome: 'landed', answer: a, after: s, afterPrint: salePrint(s), message: createdMessage(s) };
  },
  async landed(sql, row, item) {
    const body = item.request.call.body;
    const near = new Set(((item.before && item.before.near) || []).map(String));
    const since = await firstConfirmed(sql, row);
    if (!since || !item.after) return { landed: false };
    const r = await sql`SELECT * FROM quarry_sales_submissions WHERE company_code = ${row.company_code} AND user_id = ${Number(row.user_id)}
      AND work_date = ${body.work_date}::date AND created_at >= ${since}::timestamptz ORDER BY id`;
    const hits = rowsOf(r).map(saleOf).filter(s => !near.has(s.id) && s.status === 'draft' && sameView(viewOf(s), item.after));
    if (hits.length !== 1) return { landed: false };
    return { landed: true, after: Object.assign({}, hits[0], { adopted: true }), afterPrint: salePrint(hits[0]), message: createdMessage(hits[0]) };
  },
};
async function draftUndoCheck(ctx, row, item) {
  const id = (item.after && item.after.id) || idOf(item.record_id);
  const now = id ? await readSale(ctx.sql, ctx.authz.companyCode, id) : null;
  if (!now || now.status !== 'draft' || salePrint(now) !== item.after_print) return { reason: 'The draft changed since (it was edited, submitted or deleted), so Undo is no longer offered.' };
  return { ok: true, current: now };
}
const createUndo = (b, row, item, check) => buildDelete(b, null, { sale: check.current });

// ── qsales.draft.edit ───────────────────────────────────────────────────────

async function buildEdit(b, input, preset) {
  const kind = 'qsales.draft.edit';
  const P = C.preview();
  const pol = ownPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let cur, v;
  if (preset) {
    cur = preset.sale;
    v = Object.assign(viewOf(cur), viewOf(preset.want));
  } else {
    const own = await ownDrafts(b);
    if (own.error) return { error: own.error };
    if (!own.list.length) return { refused: 'You have no sale draft to change: a submitted sale is the quarry office\'s.', kind, division: DIVISION };
    const p = pickDraft(b, own.list, input, { kind });
    if (!p.sale) return p.out;
    // The row as stored: its recorded amount is what a save keeps while tons or price is blank.
    cur = await readSale(b.sql, b.co, p.sale.id);
    if (!cur) return { error: `${saleLabel(p.sale)} is gone. Nothing was prepared.` };
    const set = (input && input.set) || {};
    const clear = (input && input.clear) || [];
    if (!Object.keys(set).some(k => set[k] != null && set[k] !== '') && !clear.length) return { error: 'Say what to change on the sale draft.' };
    const r = await applySet(b, viewOf(cur), set, clear, { kind });
    if (!r.view) return r.out;
    v = r.view;
  }
  if (cur.status !== 'draft' || cur.user_id !== Number(b.authz.userId)) return { refused: `${saleLabel(cur)} is not your draft: a submitted sale is the quarry office's.`, kind, division: DIVISION };
  const n = normalized(v);
  if (n.error) return { error: n.error };
  const before = viewOf(cur);
  const after = n.view;
  // The amount as the handler will store and list it: tons x price, else the
  // amount the row holds now (its UPDATE coalesces; dbToEntry falls back to it).
  const kept = after.amount_charged == null ? numOrNull(cur.stored_amount) : null;
  if (after.amount_charged == null) after.amount_charged = kept;
  const rows = rowsFor(P, after, before);
  if (!rows.length) return { error: `${saleLabel(cur)} already reads that way. Nothing was prepared.` };
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Change your sale draft \u00b7 ${dayText(cur.work_date)}`, record: saleLabel(cur),
    summary: rows.map(r => r.label).join(', ') });
  card.blocks.push({ heading: 'Sale', rows });
  if (kept != null) card.notes.push(`The amount charged stays ${money(kept)} until tons and price are both filled in.`);
  P.section(card, 'afterwards', 'Afterwards', [
    'Saved on Quarry Sales as a draft, as the form saves it',
    'Undo (for 24 hours, while the draft is unchanged) puts it back as it was',
  ]);
  return {
    kind, verb: 'edit', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: `sale:${cur.id}`, basePrint: salePrint(cur), before: Object.assign({}, before, { at: cur.updated_at }), after,
      request: { call: { handler: HANDLER, method: 'PUT', query: { id: cur.id }, body: Object.assign(bodyOf(after), { expectUpdatedAt: cur.updated_at }) } } }],
  };
}
const editRun = {
  async preflight(ctx, row, item) {
    const now = await readSale(ctx.sql, ctx.authz.companyCode, item.record_id);
    if (!now) return { gone: true };
    if (salePrint(now) !== item.base_print) return { stale: true, why: `${(row.card && row.card.record) || 'The draft'} changed since this card was made. Nothing was saved.` };
    return { ok: true, current: now };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (a.status === 200 && a.body && a.body.ok && a.body.entry) {
      const s = saleOf(a.body.entry);
      return { outcome: 'landed', answer: a, after: Object.assign(viewOf(s), { id: s.id }), afterPrint: salePrint(s), message: `Saved ${saleLabel(s)}.` };
    }
    // The handler's compare (expectUpdatedAt): changed on the form since the card read it.
    if (a.status === 409 && a.body && a.body.error === 'changed') return { outcome: 'stale', answer: a, why: C.answerWords(a.body) };
    if (a.status === 404) return { outcome: 'gone', answer: a };
    return C.failure(a);
  },
  async landed(sql, row, item) {
    const now = await readSale(sql, row.company_code, item.record_id);
    if (!now || now.updated_at === (item.before && item.before.at) || !sameView(viewOf(now), item.after || {})) return { landed: false };
    return { landed: true, after: Object.assign(viewOf(now), { id: now.id }), afterPrint: salePrint(now), message: `Saved ${saleLabel(now)}.` };
  },
  goneMessage() { return 'That sale draft is gone. Nothing was changed.'; },
};
const editUndo = (b, row, item, check) => buildEdit(b, null, { sale: check.current, want: viewOf(item.before) });

// ── qsales.delete ───────────────────────────────────────────────────────────

const injectedWhy = s => `${saleLabel(s)} is already in Sales Tracking (an earlier submit did not finish): delete it on the Quarry Sales form, or ask the quarry office.`;

async function buildDelete(b, input, preset) {
  const kind = 'qsales.delete';
  const P = C.preview();
  const pol = ownPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let cur;
  if (preset) cur = preset.sale;
  else {
    const own = await ownDrafts(b);
    if (own.error) return { error: own.error };
    if (!own.list.length) return { refused: 'You have no sale draft to delete: a submitted sale is the quarry office\'s to remove.', kind, division: DIVISION };
    const p = pickDraft(b, own.list, input, { kind });
    if (!p.sale) return p.out;
    cur = p.sale;
  }
  const now = await readSale(b.sql, b.co, cur.id);
  if (!now) return { error: `${saleLabel(cur)} is gone already. Nothing was prepared.` };
  cur = now;
  if (cur.status !== 'draft' || cur.user_id !== Number(b.authz.userId)) return { refused: `${saleLabel(cur)} is not your draft: a submitted sale, or someone else's draft, is the quarry office's to remove.`, kind, division: DIVISION };
  if (await injected(b.sql, b.co, cur.id)) return { refused: injectedWhy(cur), kind, division: DIVISION };
  const typed = deleteTyped(cur);
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Delete a sale draft \u00b7 ${dayText(cur.work_date)}`, record: saleLabel(cur),
    summary: [cur.product_name || null, cur.tons != null ? `${R.qtyText(cur.tons)} tons` : null].filter(Boolean).join(' \u00b7 ') || 'draft' });
  card.blocks.push({ heading: 'Sale', rows: rowsFor(P, viewOf(cur), null).concat([P.row('status', 'Status', 'Deleted', { before: 'Draft' })]) });
  P.section(card, 'afterwards', 'Afterwards', [
    'The draft is deleted from Quarry Sales',
    'Undo (for 24 hours) saves it again as a new draft, as it was',
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  return {
    kind, verb: 'delete', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: `sale:${cur.id}`, basePrint: salePrint(cur), before: cur, after: null,
      request: { call: { handler: HANDLER, method: 'DELETE', query: { id: cur.id }, body: {} }, confirmText: typed } }],
  };
}
const deleteRun = {
  async preflight(ctx, row, item) {
    const now = await readSale(ctx.sql, ctx.authz.companyCode, item.record_id);
    if (!now) return { gone: true };
    if (salePrint(now) !== item.base_print) return { stale: true, why: `${(row.card && row.card.record) || 'The draft'} changed since this card was made. Nothing was deleted.` };
    // The delete would write the office's grid with no compare of its own.
    if (await injected(ctx.sql, ctx.authz.companyCode, now.id)) return { stale: true, why: injectedWhy(now) };
    return { ok: true, current: now };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (a.status === 200 && a.body && a.body.ok) return { outcome: 'landed', answer: a, after: null, afterPrint: null, message: `Deleted the sale draft ${saleLabel(item.before)}.` };
    if (a.status === 404) return { outcome: 'gone', answer: a };
    return C.failure(a);
  },
  async landed(sql, row, item) {
    if (await readSale(sql, row.company_code, item.record_id)) return { landed: false };
    return { landed: true, after: null, afterPrint: null, message: `Deleted the sale draft ${saleLabel(item.before)}.` };
  },
  goneMessage() { return 'That sale draft was already gone. Nothing more was deleted.'; },
};
async function deleteUndoCheck(ctx, row, item) {
  if (await readSale(ctx.sql, ctx.authz.companyCode, item.record_id)) return { reason: 'The draft is back, so Undo is no longer offered.' };
  if (!item.before || !item.before.work_date) return { reason: 'There is nothing to save again.' };
  return { ok: true, current: item.before };
}
const deleteUndo = (b, row, item, check) => buildCreate(b, null, { view: viewOf(check.current) });

// ── The registry entries ────────────────────────────────────────────────────

const ROWS = ['date', 'location', 'employee', 'customer', 'product', 'tons', 'price', 'amount', 'payment', 'status'];
const FIELDS = (() => {
  const out = C.cardFields({ platform: { rows: ROWS, sections: ['afterwards'] } });
  out.self = { rows: ROWS.slice(), sections: ['afterwards'], tags: [] };
  return out;
})();
const noUndo = () => ({ reason: 'No Undo for this change.' });
function spec(key, o) {
  return Object.assign({
    key, family: 'quarry-sales', records: 'qsales', verb: o.verb, danger: Boolean(o.danger), tool: o.tool,
    policy: ownPolicy, cardTier: ownTier, cardFields: FIELDS, readerSees,
    inverse: o.inverse, noUndoAtLevel: () => 'Undo is not available at your level now.', noUndoNote: o.noUndoNote,
    confirmText: o.danger ? (rec => deleteTyped(rec && rec.work_date ? rec : null)) : null,
    touched: (row, item, after) => {
      const id = (after && after.id) || idOf(item && item.record_id);
      return { kind: 'qsales', divisions: [DIVISION], ids: /^\d+$/.test(String(id)) ? [String(id)] : [] };
    },
    undoCheck: o.undoCheck || noUndo, buildUndo: o.buildUndo || (() => ({ error: 'No Undo for this change.' })),
  }, o.run);
}

const KINDS = {
  'qsales.draft.create': spec('qsales.draft.create', { verb: 'create', tool: 'propose_sale_draft',
    inverse: item => (item && item.after && item.after.adopted ? null : 'qsales.delete'),
    noUndoNote: item => (item && item.after && item.after.adopted ? ADOPTED_NOTE : 'No Undo for this change.'),
    undoCheck: draftUndoCheck, buildUndo: createUndo, run: createRun }),
  'qsales.draft.edit': spec('qsales.draft.edit', { verb: 'edit', tool: 'propose_sale_draft_change', inverse: () => 'qsales.draft.edit',
    undoCheck: draftUndoCheck, buildUndo: editUndo, run: editRun }),
  'qsales.delete': spec('qsales.delete', { verb: 'delete', danger: true, tool: 'propose_sale_draft_delete', inverse: () => 'qsales.draft.create',
    undoCheck: deleteUndoCheck, buildUndo: deleteUndo, run: deleteRun }),
};

const BUILDERS = {
  propose_sale_draft: buildCreate,
  propose_sale_draft_change: buildEdit,
  propose_sale_draft_delete: buildDelete,
};

module.exports = { DIVISION, TOOLS, KINDS, BUILDERS, ownPolicy, readerSees, _test: { saleLabel, deleteTyped, viewOf, salePrint, preselect, nearOf, sameView } };
