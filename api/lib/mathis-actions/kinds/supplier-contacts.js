'use strict';
/**
 * Turf supplier contacts (PR 3, G1): the people the Procurement sheet's
 * contact picker remembers, and the Suppliers tab lists.
 *
 * Contacts are written by tracker.html alone (Turf), so these kinds are Turf
 * only. The writes are the page's own, in-process as the confirming login:
 *   supplier-contacts.create   POST   /api/supplier-contacts?division=turf  (remember:
 *                              a new contact, or an existing one's blanks filled)
 *   supplier-contacts.edit     PATCH  ?id=  { name, email, phone }
 *   supplier-contacts.delete   DELETE ?id=  (soft; red card, typed name)
 *   supplier-contacts.restore  POST   the deleted contact's details again (the delete's Undo; a new id)
 *
 * Who: adding is the Procurement picker's remember, which Turf level 2 and up
 * reach. Changing and deleting are the Suppliers tab's, which Turf shows to
 * level 3 and admin only: the server lets level 2 write too, and the page is
 * the stricter rule. Level 1 and level 2 keep reading contacts in Turf, so
 * every tier from level 1 up sees a contact card whole; sales sees none.
 */

const auth = require('../../auth');
const policy = require('../policy');
const store = require('../store');
const R = require('../resolve');
const { invoke } = require('../invoke');
const C = require('./common');

const { txt } = C;
const DIVISION = 'turf';
const TURF_ONLY = 'Supplier contacts are kept on the Turf job page only, so Mathis changes them in Turf Management only.';
const PERSON = ['name', 'email', 'phone'];
const LABEL = { name: 'Name', email: 'Email', phone: 'Phone' };
const CLEAR_WORDS = /\b(?:clear|clears|clearing|blank|empty|erase|remove|delete|take\s+(?:off|out)|no\s+longer|unset)\b/i;

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const DIVISION_PROP = S(40, 'Only when the user named a division. Supplier contacts are kept for Turf Management only.');
const CONTACT_REF = S(200, 'The contact, by name or email as the user said it, or a choice\'s text from an earlier question.');
const SUPPLIER = S(120, 'The supplier (vendor) the contact is for, as the user said it.');

const TOOLS = [
  {
    name: 'propose_supplier_contact',
    kind: 'supplier-contacts.create',
    family: 'supplier-contact',
    verb: 'create',
    danger: false,
    ledger: 'only:owner',
    home: DIVISION,
    description: 'Prepare a NEW Turf supplier contact (a person at a vendor, as the Procurement contact picker remembers one) for the user to confirm. A contact the supplier already has gets only its blanks filled.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { division: DIVISION_PROP, supplier: SUPPLIER, name: S(120, 'The person\'s name, as given.'),
        email: S(200, 'Their email, as given.'), phone: S(60, 'Their phone, as given.') },
      required: ['supplier'],
    }),
  },
  {
    name: 'propose_supplier_contact_change',
    kind: 'supplier-contacts.edit',
    family: 'supplier-contact',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    home: DIVISION,
    description: 'Prepare a change to a saved Turf supplier contact (name, email, phone) for the user to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        division: DIVISION_PROP, supplier: SUPPLIER, contact: CONTACT_REF,
        set: { type: 'object', additionalProperties: false, properties: { name: S(120, 'New name.'), email: S(200, 'New email.'), phone: S(60, 'New phone.') } },
        clear: { type: 'array', maxItems: 3, items: { type: 'string', enum: PERSON }, description: 'Fields the user asked to clear.' },
      },
      required: ['contact'],
    }),
  },
  {
    name: 'propose_supplier_contact_delete',
    kind: 'supplier-contacts.delete',
    family: 'supplier-contact',
    verb: 'delete',
    danger: true,
    ledger: 'only:owner',
    home: DIVISION,
    description: 'Prepare a DELETE of a saved Turf supplier contact. The user must type the contact\'s name (or email) on the card to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { division: DIVISION_PROP, supplier: SUPPLIER, contact: CONTACT_REF },
      required: ['contact'],
    }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

function turfLevel(authz, division) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (division !== DIVISION) return { ok: false, tier: 'none', reason: TURF_ONLY };
  if (authz.isPlatformAdmin) return { ok: true, tier: 'platform' };
  const l = policy.levelIn(authz, DIVISION);
  if (!l || l === 'no_access') return { ok: false, tier: 'none', reason: 'You do not have access to Turf Management.' };
  if (l === 'sales' || auth.isSalesIn(authz, DIVISION)) return { ok: false, tier: 'sales', reason: 'Supplier contacts are not available to a sales login.' };
  return { ok: true, tier: l };
}

/** Adding: the Procurement contact picker's remember (Turf admin, level 3, level 2). */
function createPolicy(authz, division) {
  const t = turfLevel(authz, division);
  if (!t.ok || t.tier === 'platform') return t;
  if (!['admin', 'level3', 'level2'].includes(t.tier)) return { ok: false, tier: t.tier, reason: 'Only admin, level 3 and level 2 users can add supplier contacts.' };
  return t;
}

/** Changing, deleting, saving again: the Suppliers tab's (Turf admin and level 3). */
function managePolicy(authz, division) {
  const t = turfLevel(authz, division);
  if (!t.ok || t.tier === 'platform') return t;
  if (!['admin', 'level3'].includes(t.tier)) {
    return { ok: false, tier: t.tier, reason: 'Changing or deleting a saved supplier contact takes level 3 or above in Turf (the Suppliers tab).' };
  }
  return t;
}

// ── Reading ─────────────────────────────────────────────────────────────────

async function contacts(ctx) {
  const r = await invoke('supplier-contacts', { method: 'GET', query: { division: DIVISION }, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.contacts)) {
    return { error: C.answerWords(r.body, 'The supplier contacts could not be read.'), status: r.status };
  }
  return { list: r.body.contacts };
}

async function contactDirect(sql, co, id) {
  const r = await sql`SELECT * FROM supplier_contacts WHERE company_code = ${co} AND division = ${DIVISION} AND id = ${String(id)}`;
  return (Array.isArray(r) ? r : (r && r.rows) || [])[0] || null;
}

const lc = v => txt(v).trim().toLowerCase();

/** The contact a remember of `v` lands on (api/supplier-contacts.js findSame), from the live list. */
function sameAs(list, v) {
  const sup = list.filter(c => lc(c.supplier_name) === lc(v.supplier_name));
  if (v.email) {
    const byEmail = sup.find(c => c.email && lc(c.email) === lc(v.email));
    if (byEmail) return { row: byEmail, by: 'email' };
    if (!v.name) return null;
    const byName = sup.find(c => !c.email && lc(c.name) === lc(v.name));
    return byName ? { row: byName, by: 'name_no_email' } : null;
  }
  const byName = sup.filter(c => lc(c.name) === lc(v.name)).sort((a, b) => (a.email ? 1 : 0) - (b.email ? 1 : 0));
  return byName[0] ? { row: byName[0], by: 'name' } : null;
}

function contactPrint(c) {
  return C.printOf(c ? { id: c.id, name: txt(c.name), email: txt(c.email), phone: txt(c.phone), updated_at: txt(c.updated_at) } : null);
}

function shapeOf(r) {
  return r ? { id: r.id, supplier_name: r.supplier_name, name: r.name || '', email: r.email || '', phone: r.phone || '',
    updated_at: r.updated_at instanceof Date ? r.updated_at.toISOString() : txt(r.updated_at) || null } : null;
}

function nameOf(c) {
  return txt(c && c.name).trim() || txt(c && c.email).trim() || 'the contact';
}

function contactLabel(c) {
  return [nameOf(c), txt(c.name).trim() && c.email ? c.email : '', c.supplier_name].filter(Boolean).join(' \u00b7 ');
}

// ── Building cards ──────────────────────────────────────────────────────────

function divisionProblem(input) {
  const d = R.norm(input && input.division);
  if (!d || ['turf', 'turf management'].includes(d)) return null;
  return TURF_ONLY;
}

function personRows(v, before) {
  const P = C.preview();
  const rows = [];
  for (const k of PERSON) {
    if (!(k in v)) continue;
    rows.push(P.row(k, LABEL[k], txt(v[k]) || 'Blank', before ? { before: txt(before[k]) || 'Blank' } : {}));
  }
  return rows;
}

/** Who the card is about, for the fields it does not change: the console draws one block without its heading. */
function identityRows(c, changing) {
  const P = C.preview();
  return ['name', 'email'].filter(k => !(k in (changing || {})) && txt(c && c[k]).trim()).map(k => P.row(k, LABEL[k], txt(c[k])));
}

/** A person's details as typed: { value } | { error }. */
function typedPerson(b, src) {
  const out = {};
  for (const k of PERSON) {
    const v = txt(src && src[k]).trim();
    if (!v) continue;
    if (!b.inTyped(v)) return { error: `Use the user's own words for the ${LABEL[k].toLowerCase()}: "${v.slice(0, 60)}" is not in what they typed.` };
    out[k] = v;
  }
  return { value: out };
}

async function locate(b, input) {
  const P = C.preview();
  const all = await contacts(b.ctx);
  if (all.error) return { out: { error: all.error } };
  let list = all.list;
  const sup = txt(input.supplier).trim();
  if (sup) {
    if (!b.inTyped(sup)) return { out: { error: `The supplier "${sup.slice(0, 60)}" is not in what the user typed.` } };
    const theirs = list.filter(c => R.norm(c.supplier_name) === R.norm(sup));
    if (!theirs.length) return { out: { error: `No contact is saved for ${sup} in Turf.` } };
    list = theirs;
  }
  const want = R.norm(input.contact);
  let hits = list.filter(c => R.norm(contactLabel(c)) === want);
  if (!hits.length) hits = list.filter(c => (c.name && R.norm(c.name) === want) || (c.email && R.norm(c.email) === want));
  if (hits.length === 1) {
    const c = hits[0];
    if (!b.inTyped(input.contact) && !b.inTyped(c.name || '-') && !b.inTyped(c.email || '-') && !b.inTyped(contactLabel(c))) {
      return { out: P.needs('contact', 'Which contact?', [{ label: contactLabel(c), value: contactLabel(c) }]) };
    }
    return { contact: c };
  }
  const words = R.tokens(input.contact);
  const pool = hits.length ? hits : list.filter(c => {
    const have = new Set(R.tokens(contactLabel(c)));
    return words.length && words.every(w => have.has(w));
  });
  if (pool.length === 1 && b.inTyped(input.contact)) return { contact: pool[0] };
  const choices = (pool.length ? pool : list).slice(0, R.MAX_CHOICES).map(c => ({ label: contactLabel(c), value: contactLabel(c) }));
  return { out: P.needs('contact', pool.length > 1
    ? `More than one saved contact fits "${txt(input.contact).slice(0, 60)}". Which one?`
    : `No saved Turf contact matches "${txt(input.contact).slice(0, 60)}". Which contact?`, choices) };
}

function withKind(out, kind) {
  return Object.assign(out || {}, { kind, division: DIVISION });
}

async function buildCreate(b, input) {
  const kind = 'supplier-contacts.create';
  const P = C.preview();
  const bad = divisionProblem(input);
  if (bad) return { refused: bad, kind, division: input.division || null };
  const pol = createPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const supTyped = txt(input.supplier).trim();
  if (!supTyped) return withKind(P.needs('supplier', 'Which supplier is the contact for?', []), kind);
  if (!b.inTyped(supTyped)) return { error: `The supplier "${supTyped.slice(0, 60)}" is not in what the user typed.` };
  const p = typedPerson(b, input);
  if (p.error) return { error: p.error };
  if (!p.value.name && !p.value.email) return withKind(P.needs('name', `What is the contact's name or email at ${supTyped}?`, []), kind);
  const all = await contacts(b.ctx);
  if (all.error) return { error: all.error };
  // The supplier as the list already spells it, when it has it.
  const known = all.list.find(c => lc(c.supplier_name) === lc(supTyped));
  const supplier = known ? known.supplier_name : supTyped;
  const v = Object.assign({ supplier_name: supplier, name: '', email: '', phone: '' }, p.value);
  // Several saved contacts of the supplier with the name typed, and no email:
  // which one is asked, never guessed. The one picked is then sent by its
  // email (the server's remember matches by it), or with none when it has
  // none (the one with no email is the server's first by name).
  if (!v.email && v.name) {
    const named = all.list.filter(c => lc(c.supplier_name) === lc(supplier) && lc(c.name) === lc(v.name));
    if (named.length > 1) {
      const pick = named.find(c => b.typed.some(t => R.norm(t) === R.norm(contactLabel(c))));
      if (!pick) {
        return withKind(P.needs('contact', `${supplier} has ${named.length} saved contacts named ${v.name}. Which one is this for?`,
          named.slice(0, R.MAX_CHOICES).map(c => ({ label: contactLabel(c), value: contactLabel(c) }))), kind);
      }
      v.email = txt(pick.email);
    }
  }
  const same = sameAs(all.list, v);
  // Its Undo, as the confirming level will be offered it.
  const undoOk = KINDS[same ? 'supplier-contacts.edit' : 'supplier-contacts.delete'].policy(b.authz, DIVISION).ok;
  let card, item;
  if (same) {
    const cur = same.row;
    const fills = PERSON.filter(k => !txt(cur[k]) && v[k]);
    if (!fills.length) return { error: `${supplier} already has ${nameOf(cur)} saved${cur.email ? ` (${cur.email})` : ''}, and nothing typed would add to it. Nothing was prepared.` };
    const fill = {};
    fills.forEach(k => { fill[k] = v[k]; });
    card = P.baseCard(b, { kind, division: DIVISION, title: `Fill in a supplier contact · ${supplier}`, record: nameOf(cur), summary: `${supplier} \u00b7 ${contactLabel(cur)}` });
    card.blocks.push({ heading: nameOf(cur), rows: [P.row('supplier', 'Supplier', supplier)].concat(identityRows(cur, fill), personRows(fill, cur)) });
    card.notes.push(`${supplier} already has this contact: only its blank ${fills.map(k => LABEL[k].toLowerCase()).join(' and ')} ${fills.length === 1 ? 'is' : 'are'} filled. Nothing saved on it is overwritten.`);
    item = { recordId: String(cur.id), basePrint: contactPrint(cur), before: C.clone(cur), after: Object.assign({}, cur, fill),
      request: { existed: true, fills, matchId: String(cur.id) } };
  } else {
    const id = 'sc' + store.newRecordId().slice(0, 40);
    card = P.baseCard(b, { kind, division: DIVISION, title: `Add a supplier contact · ${supplier}`, record: nameOf(v), summary: `${supplier} \u00b7 ${contactLabel(v)}` });
    card.blocks.push({ heading: 'New supplier contact', rows: [P.row('supplier', 'Supplier', supplier, known ? {} : { badge: 'new' })]
      .concat(personRows({ name: v.name, email: v.email, phone: v.phone }, null).filter(r => r.after !== 'Blank')) });
    if (!known) card.notes.push(`${supplier} has no saved contacts yet in Turf.`);
    item = { recordId: id, basePrint: contactPrint(null), before: null, after: Object.assign({ id }, v), request: { existed: false, newId: id } };
  }
  P.section(card, 'afterwards', 'Afterwards', ['The Procurement sheet\'s contact picker and the Suppliers tab show it',
    same
      ? (undoOk ? 'Undo (level 3 and up, for 24 hours while no one changes the contact) empties what was filled in again'
        : 'No Undo at your level: an admin or level 3 can change it on the Suppliers tab')
      : (undoOk ? 'Undo (level 3 and up, for 24 hours while no one changes the contact) deletes it again'
        : 'No Undo at your level: an admin or level 3 can delete it on the Suppliers tab')]);
  item.request = Object.assign(item.request, {
    call: { handler: 'supplier-contacts', method: 'POST', query: { division: DIVISION },
      body: Object.assign({ supplier_name: supplier, name: v.name, email: v.email, phone: v.phone }, item.request.existed ? {} : { id: item.recordId }) },
    remember: v,
  });
  return { kind, verb: 'create', division: DIVISION, record: card.record, card, items: [Object.assign({ kind, division: DIVISION }, item)] };
}

async function buildEdit(b, input, preset) {
  const kind = 'supplier-contacts.edit';
  const P = C.preview();
  const bad = divisionProblem(input || {});
  if (bad) return { refused: bad, kind, division: (input && input.division) || null };
  const pol = managePolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let cur, set;
  if (preset) ({ contact: cur, set } = preset);
  else {
    const loc = await locate(b, input);
    if (!loc.contact) return withKind(loc.out, kind);
    cur = loc.contact;
    const p = typedPerson(b, input.set || {});
    if (p.error) return { error: p.error };
    set = p.value;
    const clear = Array.isArray(input.clear) ? input.clear.filter(k => PERSON.includes(k)) : [];
    if (clear.length && !b.typed.some(t => CLEAR_WORDS.test(t))) return { error: 'Clear a field only when the user asked to clear it.' };
    clear.forEach(k => { if (!(k in set)) set[k] = ''; });
  }
  for (const k of Object.keys(set)) if (txt(set[k]) === txt(cur[k])) delete set[k];
  if (!Object.keys(set).length) return { error: 'Nothing would change: the contact already holds that.' };
  const after = Object.assign({}, cur, set);
  if (!txt(after.name).trim() && !txt(after.email).trim()) return { error: 'A contact needs a name or an email.' };
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Edit a supplier contact · ${cur.supplier_name}`, record: nameOf(cur),
    summary: `${cur.supplier_name} \u00b7 ${contactLabel(cur)}` });
  card.blocks.push({ heading: nameOf(cur), rows: [P.row('supplier', 'Supplier', cur.supplier_name)].concat(identityRows(cur, set), personRows(set, cur)) });
  // Said only where some row names the contact, as the delete card says it
  // (a count that could not be read says "any").
  const naming = await rowsNaming(b, cur);
  if (naming !== 0) {
    card.notes.push(naming == null ? 'Any Procurement rows that already name this contact keep their text.'
      : naming === 1 ? 'The Procurement row that already names this contact keeps its text.'
        : `The ${naming} Procurement rows that already name this contact keep their text.`);
  }
  return {
    kind, verb: 'edit', division: DIVISION, record: nameOf(cur), card,
    items: [{ kind, division: DIVISION, recordId: String(cur.id), basePrint: contactPrint(cur), before: C.clone(cur), after,
      request: { call: { handler: 'supplier-contacts', method: 'PATCH', query: { division: DIVISION, id: String(cur.id) }, body: set } } }],
  };
}

/**
 * How many rows on Turf's Procurement sheet name this contact: the contact's
 * supplier as the row's vendor, and its name (or its email) in the row's
 * Contact (or Email) cell, as the sheet's contact picker fills them. Null
 * when it could not be read.
 */
async function rowsNaming(b, c) {
  const name = txt(c && c.name).trim();
  const email = txt(c && c.email).trim();
  if (!name && !email) return 0;
  try {
    const r = await b.sql`
      SELECT count(*)::int AS n FROM procurement_items
       WHERE company_code = ${b.co} AND division = ${DIVISION} AND deleted_at IS NULL
         AND lower(btrim(COALESCE(vendor, ''))) = lower(btrim(${txt(c.supplier_name)}::text))
         AND ((${name}::text <> '' AND lower(btrim(COALESCE(contact, ''))) = lower(${name}::text))
           OR (${email}::text <> '' AND lower(btrim(COALESCE(email, ''))) = lower(${email}::text)))`;
    return Number(((Array.isArray(r) ? r : (r && r.rows) || [])[0] || {}).n) || 0;
  } catch (err) {
    console.error('[mathis-actions] rows naming a supplier contact not counted:', err.message);
    return null;
  }
}

async function buildDelete(b, input, preset) {
  const kind = 'supplier-contacts.delete';
  const P = C.preview();
  const bad = divisionProblem(input || {});
  if (bad) return { refused: bad, kind, division: (input && input.division) || null };
  const pol = managePolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let cur;
  if (preset) cur = preset.contact;
  else {
    const loc = await locate(b, input);
    if (!loc.contact) return withKind(loc.out, kind);
    cur = loc.contact;
  }
  const name = nameOf(cur);
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Delete a supplier contact · ${cur.supplier_name}`, record: name,
    summary: `${cur.supplier_name} \u00b7 ${contactLabel(cur)}` });
  card.blocks.push({ heading: name, rows: [P.row('supplier', 'Supplier', cur.supplier_name)]
    .concat(personRows({ name: cur.name, email: cur.email, phone: cur.phone }, null).filter(r => r.after !== 'Blank')) });
  // Said only where some row names the contact (a count that could not be read says "any").
  const naming = await rowsNaming(b, cur);
  if (naming !== 0) {
    P.section(card, 'stays', 'Stays', [naming == null ? 'Any Procurement rows that name this contact keep their text'
      : naming === 1 ? 'The Procurement row that names this contact keeps its text' : `The ${naming} Procurement rows that name this contact keep their text`]);
  }
  P.section(card, 'afterwards', 'Afterwards', ['Undo (level 3 and up, for 24 hours) saves the same details again as a new contact']);
  card.confirm = { label: 'Delete', typed: name, prompt: `Type ${name} to delete` };
  return {
    kind, verb: 'delete', division: DIVISION, record: name, card,
    items: [{ kind, division: DIVISION, recordId: String(cur.id), basePrint: contactPrint(cur), before: C.clone(cur), after: null,
      request: { call: { handler: 'supplier-contacts', method: 'DELETE', query: { division: DIVISION, id: String(cur.id) }, body: {} }, confirmText: name } }],
  };
}

/** The delete's Undo: the same details saved again (a new id; there is no restore endpoint). */
async function buildRestore(b, gone) {
  const kind = 'supplier-contacts.restore';
  const P = C.preview();
  const pol = managePolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const name = nameOf(gone);
  const id = 'sc' + store.newRecordId().slice(0, 40);
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Save a supplier contact again · ${gone.supplier_name}`, record: name,
    summary: `${gone.supplier_name} \u00b7 ${contactLabel(gone)}` });
  card.blocks.push({ heading: name, rows: [P.row('supplier', 'Supplier', gone.supplier_name)]
    .concat(personRows({ name: gone.name, email: gone.email, phone: gone.phone }, null).filter(r => r.after !== 'Blank')) });
  card.notes.push('Saved again with the same details, as a new contact.');
  const v = { supplier_name: gone.supplier_name, name: gone.name || '', email: gone.email || '', phone: gone.phone || '' };
  return {
    kind, verb: 'restore', division: DIVISION, record: name, card,
    items: [{ kind, division: DIVISION, recordId: id, basePrint: C.printOf({ goneId: gone.id }), before: C.clone(gone), after: Object.assign({ id }, v),
      request: { call: { handler: 'supplier-contacts', method: 'POST', query: { division: DIVISION }, body: Object.assign({ id }, v) },
        existed: false, newId: id, goneId: String(gone.id), remember: v } }],
  };
}

// ── Execution ───────────────────────────────────────────────────────────────

function failure(a) {
  if (a.status >= 500 || !a.status) return { outcome: 'error', answer: a };
  return { outcome: 'refused', answer: a, message: C.answerWords(a.body) };
}

function remembered(a, item) {
  const c = a.body && a.body.contact;
  const after = Object.assign({}, c, { existed: Boolean(a.body.existed) });
  const sup = c ? c.supplier_name : '';
  const restore = item.kind === 'supplier-contacts.restore';
  // A card for a new contact that found one saved meanwhile (between its
  // last read and the write): the server filled that one's blanks. Said so,
  // and no Undo is offered for it (inverse).
  const meanwhile = a.body.existed && !(item.request && item.request.existed);
  const message = meanwhile
    ? `${nameOf(c)} had been saved for ${sup} by someone else meanwhile, so no new contact was made: only its blank details were filled in from ${restore ? 'the deleted contact' : 'this card'}.`
    : a.body.existed ? `Filled in ${nameOf(c)} for ${sup} in Turf.`
      : restore ? `Saved ${nameOf(c)} for ${sup} again in Turf.` : `Added ${nameOf(c)} as a contact for ${sup} in Turf.`;
  return { outcome: 'landed', answer: a, after, afterPrint: contactPrint(c), message, touchedId: c && c.id };
}

const run = {
  'supplier-contacts.create': {
    async preflight(ctx, row, item) {
      const all = await contacts(ctx);
      if (all.error) return all;
      const same = sameAs(all.list, item.request.remember);
      if (contactPrint(same ? same.row : null) !== item.base_print) return { stale: true };
      return { ok: true, current: same ? same.row : null };
    },
    async run(ctx, row, item) {
      const call = item.request.call;
      const a = await invoke(call.handler, { method: call.method, query: call.query, body: call.body, authorization: ctx.authorization });
      if (a.status === 200 || a.status === 201) return remembered(a, item);
      return failure(a);
    },
    async landed(sql, row, item) {
      const r = await contactDirect(sql, row.company_code, item.request.existed ? item.request.matchId : item.request.newId);
      if (!r || r.deleted_at) return { landed: false };
      if (item.request.existed && (item.request.fills || []).some(k => !txt(r[k]))) return { landed: false };
      const c = shapeOf(r);
      return { landed: true, after: Object.assign({}, c, { existed: Boolean(item.request.existed) }), afterPrint: contactPrint(c),
        message: item.request.existed ? `Filled in ${nameOf(c)} for ${c.supplier_name} in Turf.` : `Added ${nameOf(c)} as a contact for ${c.supplier_name} in Turf.` };
    },
  },
  'supplier-contacts.edit': {
    async preflight(ctx, row, item) {
      const all = await contacts(ctx);
      if (all.error) return all;
      const c = all.list.find(x => String(x.id) === String(item.record_id));
      if (!c) return { stale: true, why: `${nameOf(item.before)} was deleted since this card was made. Nothing was changed.` };
      if (contactPrint(c) !== item.base_print) return { stale: true };
      return { ok: true, current: c };
    },
    async run(ctx, row, item) {
      const call = item.request.call;
      const a = await invoke(call.handler, { method: call.method, query: call.query, body: call.body, authorization: ctx.authorization });
      if (a.status === 200 && a.body && a.body.contact) {
        return { outcome: 'landed', answer: a, after: a.body.contact, afterPrint: contactPrint(a.body.contact),
          message: `Changed ${nameOf(item.before)} for ${item.before.supplier_name} in Turf.` };
      }
      if (a.status === 404) return { outcome: 'stale', answer: a, why: `${nameOf(item.before)} was deleted since this card was made. Nothing was changed.` };
      return failure(a);
    },
    async landed(sql, row, item) {
      const r = await contactDirect(sql, row.company_code, item.record_id);
      if (!r || r.deleted_at) return { landed: false };
      const body = item.request.call.body || {};
      if (Object.keys(body).some(k => txt(r[k]) !== txt(body[k]))) return { landed: false };
      const c = shapeOf(r);
      return { landed: true, after: c, afterPrint: contactPrint(c), message: `Changed ${nameOf(item.before)} for ${item.before.supplier_name} in Turf.` };
    },
  },
  'supplier-contacts.delete': {
    async preflight(ctx, row, item) {
      const all = await contacts(ctx);
      if (all.error) return all;
      const c = all.list.find(x => String(x.id) === String(item.record_id));
      if (!c) return { gone: true };
      if (contactPrint(c) !== item.base_print) return { stale: true };
      return { ok: true, current: c };
    },
    async run(ctx, row, item) {
      const call = item.request.call;
      const a = await invoke(call.handler, { method: call.method, query: call.query, body: call.body, authorization: ctx.authorization });
      if (a.status === 200) return { outcome: 'landed', answer: a, after: null, afterPrint: null, message: `Deleted ${nameOf(item.before)} from ${item.before.supplier_name}'s contacts in Turf.` };
      if (a.status === 404) return { outcome: 'gone', answer: a };
      return failure(a);
    },
    async landed(sql, row, item) {
      const r = await contactDirect(sql, row.company_code, item.record_id);
      if (!r || !r.deleted_at) return { landed: false };
      return { landed: true, after: null, afterPrint: null, message: `Deleted ${nameOf(item.before)} from ${item.before.supplier_name}'s contacts in Turf.` };
    },
    goneMessage(row, item) { return `${nameOf(item.before)} was already deleted from ${item.before.supplier_name}'s contacts. Nothing more was deleted.`; },
  },
  'supplier-contacts.restore': {
    async preflight(ctx, row, item) {
      const all = await contacts(ctx);
      if (all.error) return all;
      if (all.list.some(x => String(x.id) === String(item.request.goneId))) return { stale: true, why: `${nameOf(item.before)} is on the list again. Nothing was changed.` };
      // The same person saved again since (a colleague, or the Procurement
      // picker): the save would fill that contact's blanks, not make the new
      // contact the card shows.
      if (sameAs(all.list, item.request.remember)) {
        return { stale: true, why: `${nameOf(item.before)} is saved again for ${item.before.supplier_name} since. Nothing was changed.` };
      }
      return { ok: true, current: null };
    },
    async run(ctx, row, item) {
      const call = item.request.call;
      const a = await invoke(call.handler, { method: call.method, query: call.query, body: call.body, authorization: ctx.authorization });
      if (a.status === 200 || a.status === 201) return remembered(a, item);
      return failure(a);
    },
    async landed(sql, row, item) {
      const r = await contactDirect(sql, row.company_code, item.request.newId);
      if (!r || r.deleted_at) return { landed: false };
      const c = shapeOf(r);
      return { landed: true, after: Object.assign({}, c, { existed: false }), afterPrint: contactPrint(c), message: `Saved ${nameOf(c)} for ${c.supplier_name} again in Turf.` };
    },
  },
};

// ── Undo ────────────────────────────────────────────────────────────────────

/** A new contact is undone by a delete; filled blanks, by a change back; a change, by a change back; a delete, by saving again. */
function inverse(key, item) {
  if (key === 'supplier-contacts.create' || key === 'supplier-contacts.restore') {
    const asked = Boolean(item && item.request && item.request.existed);
    const existed = item && item.after && typeof item.after.existed === 'boolean' ? item.after.existed : asked;
    // A new contact (or a deleted one saved again) that landed on one saved
    // meanwhile: what the server filled in is not known, so there is no Undo.
    if (existed && !asked) return null;
    return existed ? 'supplier-contacts.edit' : 'supplier-contacts.delete';
  }
  if (key === 'supplier-contacts.edit') return 'supplier-contacts.edit';
  if (key === 'supplier-contacts.delete') return 'supplier-contacts.restore';
  return null;
}

async function undoCheck(ctx, row, item) {
  const rec = (row.card && row.card.record) || 'The contact';
  const all = await contacts(ctx);
  if (all.error) return { reason: all.error, status: 503 };
  if (row.kind === 'supplier-contacts.delete') {
    if (all.list.some(x => String(x.id) === String(item.record_id))) return { reason: `${rec} is on the list again, so there is nothing to undo.` };
    const b4 = item.before || {};
    if (sameAs(all.list, { supplier_name: b4.supplier_name, name: txt(b4.name), email: txt(b4.email) })) {
      return { reason: `${rec} is saved again for ${b4.supplier_name} since, so there is nothing to undo.` };
    }
    return { ok: true, current: item.before };
  }
  const id = item.after && item.after.id ? item.after.id : item.record_id;
  const c = all.list.find(x => String(x.id) === String(id));
  if (!c) return { reason: `${rec} is not on the list any more, so there is nothing to undo.` };
  if (contactPrint(c) !== item.after_print) return { reason: `${rec} changed since, so Undo is no longer offered. Ask for the change you want instead.` };
  return { ok: true, current: c };
}

async function buildUndo(b, row, item, check) {
  const inv = inverse(row.kind, item);
  if (inv === 'supplier-contacts.delete') return buildDelete(b, null, { contact: check.current });
  if (inv === 'supplier-contacts.restore') return buildRestore(b, check.current);
  if (inv === 'supplier-contacts.edit') {
    const set = {};
    const keys = row.kind === 'supplier-contacts.edit' ? Object.keys(item.request.call.body || {}) : (item.request.fills || []);
    for (const k of keys) set[k] = txt(item.before && item.before[k]);
    return buildEdit(b, null, { contact: check.current, set });
  }
  return { error: 'An undo card could not be made.' };
}

// ── The registry entries ────────────────────────────────────────────────────

const SEES = { rows: ['supplier', 'name', 'email', 'phone'], sections: ['stays', 'afterwards'] };
// Turf levels 1 and 2 keep reading supplier contacts; sales has none.
const FIELDS = C.cardFields({ level1: SEES, level2: SEES, level3: SEES, admin: SEES, platform: SEES });

function spec(key, o) {
  return Object.assign({
    key, family: 'supplier-contact', records: 'supplier-contact', verb: o.verb, danger: Boolean(o.danger), tool: o.tool || null,
    policy: o.policy, cardFields: FIELDS,
    inverse: item => inverse(key, item),
    noUndoAtLevel: item => (inverse(key, item) === 'supplier-contacts.delete'
      ? 'Undo is not available at your level. An admin or level 3 can delete the contact on the Suppliers tab.'
      : 'Undo is not available at your level. An admin or level 3 can change it on the Suppliers tab.'),
    confirmText: o.danger ? (rec => nameOf(rec)) : null,
    touched: (row, item, after) => ({ kind: 'supplier-contact', divisions: [DIVISION],
      ids: [String((after && after.id) || (item.after && item.after.id) || item.record_id)] }),
    undoCheck, buildUndo,
  }, run[key]);
}

const KINDS = {
  'supplier-contacts.create': spec('supplier-contacts.create', { verb: 'create', tool: 'propose_supplier_contact', policy: createPolicy }),
  'supplier-contacts.edit': spec('supplier-contacts.edit', { verb: 'edit', tool: 'propose_supplier_contact_change', policy: managePolicy }),
  'supplier-contacts.delete': spec('supplier-contacts.delete', { verb: 'delete', danger: true, tool: 'propose_supplier_contact_delete', policy: managePolicy }),
  'supplier-contacts.restore': spec('supplier-contacts.restore', { verb: 'restore', policy: managePolicy }),
};

const BUILDERS = {
  propose_supplier_contact: buildCreate,
  propose_supplier_contact_change: buildEdit,
  propose_supplier_contact_delete: buildDelete,
};

module.exports = { DIVISION, TOOLS, KINDS, BUILDERS, createPolicy, managePolicy, _test: { sameAs, contactPrint, nameOf, contactLabel, inverse } };
