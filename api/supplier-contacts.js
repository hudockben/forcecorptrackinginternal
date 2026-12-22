'use strict';

// /api/supplier-contacts — the people at each supplier a division buys from.
//
// The Procurement tab has a Contact and an Email beside every Vendor, and the
// same three or four people answer for a supplier on every job. So whatever
// is typed there is remembered under that vendor (POST, which never makes a
// second copy of somebody), the next row offers them, and picking one fills
// in both cells. Admin → Suppliers lists and edits them per supplier.
//
// Suppliers have no ids — they are the name entries of the division's lists
// blob — so a contact belongs to a supplier by NAME, compared trimmed and
// without case, and renaming a supplier moves its contacts (action=rename).
// A Procurement row's Vendor is that same name, so the rename carries the
// division's procurement_items over with it, in the same statement: left on
// the old name, a row would lose its contacts, offer none, and file the next
// one typed on it under a supplier that no longer exists.
//
// GET    ?division=…                     → { ok, contacts:[{ id, supplier_name, name, email, phone, updated_at }], canEdit }
// POST   ?division=…  { supplier_name, name, email, phone }
//          → 201 { ok, contact, existed:false }   a new contact
//          →     { ok, contact, existed:true }    one already saved, its blank
//                                                 name/email/phone filled in
// POST   ?division=…&action=rename { from, to }
//          → { ok, moved:n, merged:n, rows:n, pos:n, po_ids:[…], po_error? }
//          rows = Procurement rows whose Vendor was `from` and is now `to`
//          pos  = the division's purchase orders whose Supplier was `from`
//                 and is now `to` (po_ids names them). po_error is set when
//                 orders naming `from` could not be renamed: 'no_access' (the
//                 caller may not change purchase orders), 'busy' (the list
//                 kept changing under the write) or 'failed'.
// PATCH  ?division=…&id=X  { name?, email?, phone? }  → { ok, contact } | 409 duplicate
// DELETE ?division=…&id=X                        → { ok, id }   (soft)
//
// Same people as Procurement itself: in Turf every non-sales user in the
// division reads, admin/level3/level2 write, level1 gets 403 read_only, sales
// is refused. Outside Turf no page reads or writes a contact at all
// (procurement.js, whose Procurement tab and Suppliers tab are the only
// readers and writers, is Turf's alone), so there only admin/level3 read or
// write, and level1/level2 are refused outright (403 no_access), reads
// included (owner: outside Turf, levels 1 and 2 lose supplier contacts and
// Procurement; in Turf they keep both).
//
// email is kept as typed and never checked for shape — the buy-out sheets
// this replaces have phone numbers in that column, and refusing them would
// only mean the contact is never saved. Matching on it ignores case.

const crypto = require('crypto');
const { neon } = require('@neondatabase/serverless');
const { requireDivision, levelFor, isSalesIn } = require('./lib/auth');
// A rename from a page from before the lists were saved one change at a
// time (api/lib/page-rev.js MIN_LIST_REV).
const { MIN_LIST_REV, pageRev, refuseOldSheet } = require('./lib/page-rev');
const { cleanStr, isPlainObject } = require('./lib/custom-report-runs');

const DIVISIONS    = ['turf', 'paving', 'kiewit', 'mansio'];
const EDIT_LEVELS  = ['admin', 'level3', 'level2'];
// Outside Turf (see above): no page shows level 1 or 2 a contact, so only
// these read or write there.
const EDIT_LEVELS_OFF_TURF = ['admin', 'level3'];
const MAX_SUPPLIER = 120;
const MAX_NAME     = 120;
const MAX_EMAIL    = 200;
const MAX_PHONE    = 60;
const ID_RE        = /^[A-Za-z0-9_-]{1,64}$/;
// How many times a save looks again after a colleague's save of the same
// person got in between its look and its write. One is nearly always enough.
const ATTEMPTS     = 4;

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// One line of text: NUL and half surrogate pairs go, other control
// characters become spaces. Refused when too long, never cut.
function readText(raw, max, label) {
  if (raw === undefined || raw === null) return { value: '' };
  if (typeof raw !== 'string' && typeof raw !== 'number') return { error: `${label} must be text` };
  const v = cleanStr(raw).replace(/[\u0001-\u001f\u007f]+/g, ' ').trim();
  if (v.length > max) return { error: `${label} is limited to ${max} characters` };
  return { value: v };
}

function readPerson(b, { partial }) {
  const out = {};
  for (const [k, max, label] of [['name', MAX_NAME, 'Name'], ['email', MAX_EMAIL, 'Email'], ['phone', MAX_PHONE, 'Phone']]) {
    if (partial && !has(b, k)) continue;
    const t = readText(b[k], max, label);
    if (t.error) return { error: t.error, field: k };
    out[k] = t.value;
  }
  return { value: out };
}

const iso = v => (v === null || v === undefined ? null : (v instanceof Date ? v.toISOString() : String(v)));

function shape(r) {
  return {
    id:            r.id,
    supplier_name: r.supplier_name,
    name:          r.name || '',
    email:         r.email || '',
    phone:         r.phone || '',
    updated_at:    iso(r.updated_at),
  };
}

const newId = () => 'sc' + Date.now().toString(36) + crypto.randomBytes(6).toString('hex');
const isUniqueViolation = err => Boolean(err) && (err.code === '23505' || /duplicate key value/i.test(err.message || ''));
const isCheckViolation  = err => Boolean(err) && (err.code === '23514' || /violates check constraint/i.test(err.message || ''));
const fail = (res, status, error, message, extra) =>
  res.status(status).json({ ok: false, error, ...(message ? { message } : {}), ...(extra || {}) });
// How a rename moves a supplier's contacts, Procurement rows and purchase
// orders (api/lib/supplier-rename.js): shared with the list endpoint's
// rename of a supplier (api/lib/list-entries.js).
const { poAnswer, renameStatement, recaseStatement, renamePOs } = require('./lib/supplier-rename');

/**
 * The live contact a save of `v` is about, or null. With an email, the
 * supplier's contact with that email; failing that, one of the same name that
 * has no email yet (somebody typed the name on one row and the email on the
 * next — that is one person, not two). With no email, the contact of that
 * name, the one without an email first.
 */
async function findSame(sql, { company, division }, v) {
  if (v.email) {
    const byEmail = await sql`
      SELECT * FROM supplier_contacts
       WHERE company_code = ${company} AND division = ${division} AND deleted_at IS NULL
         AND lower(supplier_name) = lower(${v.supplier_name}) AND email <> '' AND lower(email) = lower(${v.email})
       LIMIT 1`;
    if (byEmail[0]) return { row: byEmail[0], by: 'email' };
    if (!v.name) return null;
    const byName = await sql`
      SELECT * FROM supplier_contacts
       WHERE company_code = ${company} AND division = ${division} AND deleted_at IS NULL
         AND lower(supplier_name) = lower(${v.supplier_name}) AND email = '' AND lower(name) = lower(${v.name})
       LIMIT 1`;
    return byName[0] ? { row: byName[0], by: 'name_no_email' } : null;
  }
  const byName = await sql`
    SELECT * FROM supplier_contacts
     WHERE company_code = ${company} AND division = ${division} AND deleted_at IS NULL
       AND lower(supplier_name) = lower(${v.supplier_name}) AND lower(name) = lower(${v.name})
     ORDER BY (email = '') DESC, created_at, id
     LIMIT 1`;
  return byName[0] ? { row: byName[0], by: 'name' } : null;
}

/**
 * "Remember this contact": the existing one with its blanks filled, or a new
 * one. Never overwrites anything already saved — a contact's details are
 * changed on purpose, through PATCH, not by whatever was typed on a row.
 *
 * Safe against a colleague saving the same person at the same moment: the
 * unique indexes refuse the second copy (the INSERT does nothing), the fill
 * only writes into a field still blank at the instant it runs, and when
 * either finds the ground moved it looks again.
 */
async function remember(sql, scope, v, id) {
  const { company, division, who } = scope;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const same = await findSame(sql, scope, v);
    if (same) {
      const cur = same.row;
      const fills = (!cur.name && v.name) || (!cur.email && v.email) || (!cur.phone && v.phone);
      if (!fills) return { contact: cur, existed: true };
      try {
        // Matched by name for an email: only while it still has no email, or
        // two saves of different addresses would both claim the same person.
        const rows = await sql`
          UPDATE supplier_contacts SET
            name  = CASE WHEN name  = '' THEN ${v.name}  ELSE name  END,
            email = CASE WHEN email = '' THEN ${v.email} ELSE email END,
            phone = CASE WHEN phone = '' THEN ${v.phone} ELSE phone END,
            updated_at = NOW(), updated_by = ${who}
          WHERE id = ${cur.id} AND company_code = ${company} AND division = ${division} AND deleted_at IS NULL
            AND (${same.by}::text <> 'name_no_email' OR email = '')
          RETURNING *`;
        if (rows[0]) return { contact: rows[0], existed: true };
      } catch (err) {
        // The email being filled in was saved on another contact meanwhile.
        if (!isUniqueViolation(err)) throw err;
      }
      continue;
    }
    // ON CONFLICT DO NOTHING: a colleague's copy of the same person, saved
    // between the look above and this write, wins, and the next pass finds it.
    const rows = await sql`
      INSERT INTO supplier_contacts
        (id, company_code, division, supplier_name, name, email, phone, created_by, updated_by)
      VALUES (${id || newId()}, ${company}, ${division}, ${v.supplier_name}, ${v.name}, ${v.email}, ${v.phone}, ${who}, ${who})
      ON CONFLICT DO NOTHING
      RETURNING *`;
    if (rows[0]) return { contact: rows[0], existed: false };
  }
  return { duplicate: true };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const guard = await requireDivision(req, res, { required: true });
  if (!guard) return;
  const { payload, division } = guard;

  if (!DIVISIONS.includes(division)) {
    return fail(res, 400, 'division_not_supported', 'Supplier contacts are not available for this division.');
  }
  if (isSalesIn(payload, division)) {
    return fail(res, 403, 'no_access', 'Supplier contacts are not available to a sales login.');
  }
  // Outside Turf, level 1 and 2 are refused every read and write (see above).
  // requireDivision checked the caller's access to the division first, so
  // levelFor reads their own level there (it falls back to users.role).
  if (division !== 'turf' && !EDIT_LEVELS_OFF_TURF.includes(levelFor(payload, division))) {
    return fail(res, 403, 'no_access', 'Supplier contacts outside Turf are for admin and level 3 users only.');
  }

  const company = payload.companyCode;
  const canEdit = (division === 'turf' ? EDIT_LEVELS : EDIT_LEVELS_OFF_TURF).includes(levelFor(payload, division));
  const who     = String(payload.name || payload.username || '').slice(0, 120) || null;
  const scope   = { company, division, who };
  const q       = req.query || {};
  const action  = q.action === undefined ? '' : String(q.action);
  const sql     = neon(process.env.DATABASE_URL);

  try {
    // ── GET — the division's contacts ────────────────────────────────────
    if (req.method === 'GET') {
      const rows = await sql`
        SELECT * FROM supplier_contacts
         WHERE company_code = ${company} AND division = ${division} AND deleted_at IS NULL
         ORDER BY lower(supplier_name), lower(name), lower(email), id`;
      return res.json({ ok: true, contacts: rows.map(shape), canEdit });
    }

    if (!['POST', 'PATCH', 'DELETE'].includes(req.method)) {
      return fail(res, 405, 'method_not_allowed', 'Method not allowed');
    }
    // A supplier's rename from a page before build 8. Its rename of the
    // supplier on the list, a whole save of the lists, is refused with the
    // reload line (api/data/[key].js): its contacts, Procurement rows and
    // purchase orders must not move without it, or the list would name the
    // supplier one way and its records the other. Refused the same way,
    // before the level check, logged; the Suppliers tab shows the message
    // ("… were not moved to …: This page is out of date …"). A current page
    // renames all of it as one change (api/lib/list-entries.js).
    if (req.method === 'POST' && action === 'rename' && pageRev(req) < MIN_LIST_REV) {
      return refuseOldSheet(res, req, payload, `a rename of a supplier's contacts, Procurement rows and purchase orders (${division})`, 'reload');
    }
    if (!canEdit) {
      return fail(res, 403, 'read_only', division === 'turf'
        ? 'Only admin, level 3 and level 2 users can change supplier contacts.'
        : 'Only admin and level 3 users can change this division\'s supplier contacts.');
    }
    let b = req.body === undefined || req.body === null ? {} : req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = null; } }
    if (req.method !== 'DELETE' && !isPlainObject(b)) {
      return fail(res, 400, 'invalid', 'Body must be an object');
    }

    // ── POST action=rename — a supplier renamed on the Suppliers tab ─────
    if (req.method === 'POST' && action === 'rename') {
      const from = readText(b.from, MAX_SUPPLIER, 'from');
      if (from.error) return fail(res, 400, 'invalid', from.error, { field: 'from' });
      const to = readText(b.to, MAX_SUPPLIER, 'to');
      if (to.error) return fail(res, 400, 'invalid', to.error, { field: 'to' });
      if (!from.value || !to.value) return fail(res, 400, 'invalid', 'Both the old and the new supplier name are needed.');
      if (from.value.toLowerCase() === to.value.toLowerCase()) {
        // Re-cased: the same supplier, so nothing can merge — just the labels.
        const r = (await recaseStatement(sql, scope, from.value, to.value, who))[0] || {};
        const po = await renamePOs(sql, payload, scope, from.value, to.value);
        return res.json({ ok: true, moved: Number(r.moved) || 0, merged: 0, rows: Number(r.rows) || 0, ...poAnswer(po) });
      }
      // A contact saved under `to` between the statement's snapshot and its
      // write is a unique violation; the next pass sees it and merges it.
      let r;
      for (let attempt = 0; ; attempt++) {
        try {
          r = (await renameStatement(sql, scope, from.value, to.value))[0] || {};
          break;
        } catch (err) {
          if (!isUniqueViolation(err) || attempt >= ATTEMPTS - 1) throw err;
        }
      }
      const po = await renamePOs(sql, payload, scope, from.value, to.value);
      return res.json({ ok: true, moved: Number(r.moved) || 0, merged: Number(r.merged) || 0, rows: Number(r.rows) || 0, ...poAnswer(po) });
    }

    // ── POST — remember a contact ────────────────────────────────────────
    if (req.method === 'POST') {
      if (action) return fail(res, 400, 'invalid', `Unknown action "${action.slice(0, 40)}"`);
      const sup = readText(b.supplier_name, MAX_SUPPLIER, 'Supplier');
      if (sup.error) return fail(res, 400, 'invalid', sup.error, { field: 'supplier_name' });
      if (!sup.value) return fail(res, 400, 'invalid', 'Say which supplier the contact is for.', { field: 'supplier_name' });
      const p = readPerson(b, { partial: false });
      if (p.error) return fail(res, 400, 'invalid', p.error, { field: p.field });
      if (!p.value.name && !p.value.email) return fail(res, 400, 'invalid', 'A contact needs a name or an email.');
      let id = null;
      if (b.id !== undefined && b.id !== null && b.id !== '') {
        if (typeof b.id !== 'string' || !ID_RE.test(b.id)) {
          return fail(res, 400, 'invalid', 'id must be 1 to 64 letters, digits, - or _', { field: 'id' });
        }
        id = b.id;
      }
      const out = await remember(sql, scope, { supplier_name: sup.value, ...p.value }, id);
      if (out.duplicate) return fail(res, 409, 'duplicate', 'That contact could not be saved: its id is taken.');
      return res.status(out.existed ? 200 : 201).json({ ok: true, contact: shape(out.contact), existed: out.existed });
    }

    if (action) return fail(res, 400, 'invalid', `Unknown action "${action.slice(0, 40)}"`);
    if (typeof q.id !== 'string' || !ID_RE.test(q.id)) {
      return fail(res, 400, q.id === undefined ? 'id_required' : 'invalid', 'id is required');
    }
    const id = q.id;

    // ── DELETE — off the list (soft) ─────────────────────────────────────
    if (req.method === 'DELETE') {
      const rows = await sql`
        UPDATE supplier_contacts
           SET deleted_at = NOW(), deleted_by = ${who}, updated_at = NOW(), updated_by = ${who}
         WHERE id = ${id} AND company_code = ${company} AND division = ${division} AND deleted_at IS NULL
         RETURNING id`;
      if (!rows[0]) return fail(res, 404, 'not_found', 'Contact not found');
      return res.json({ ok: true, id });
    }

    // ── PATCH — change a contact on purpose ──────────────────────────────
    // `division` may ride in the body (requireDivision reads it there too).
    const extra = Object.keys(b).filter(k => !['name', 'email', 'phone', 'division'].includes(k));
    if (extra.length) {
      return fail(res, 400, 'field_not_allowed', `${extra[0]} cannot be changed here`, { field: extra[0] });
    }
    const p = readPerson(b, { partial: true });
    if (p.error) return fail(res, 400, 'invalid', p.error, { field: p.field });
    if (!Object.keys(p.value).length) return fail(res, 400, 'no_fields', 'Nothing to change');
    const f = p.value;
    const s = k => has(f, k);
    const v = k => (has(f, k) ? f[k] : null);
    try {
      const rows = await sql`
        UPDATE supplier_contacts SET
          name  = CASE WHEN ${s('name')}::boolean  THEN ${v('name')}::text  ELSE name  END,
          email = CASE WHEN ${s('email')}::boolean THEN ${v('email')}::text ELSE email END,
          phone = CASE WHEN ${s('phone')}::boolean THEN ${v('phone')}::text ELSE phone END,
          updated_at = NOW(), updated_by = ${who}
        WHERE id = ${id} AND company_code = ${company} AND division = ${division} AND deleted_at IS NULL
        RETURNING *`;
      if (!rows[0]) return fail(res, 404, 'not_found', 'Contact not found');
      return res.json({ ok: true, contact: shape(rows[0]) });
    } catch (err) {
      if (isUniqueViolation(err)) return fail(res, 409, 'duplicate', 'This supplier already has a contact with that email (or, with no email, that name).');
      if (isCheckViolation(err)) return fail(res, 400, 'invalid', 'A contact needs a name or an email.');
      throw err;
    }
  } catch (err) {
    console.error('[supplier-contacts] error:', err.message);
    return fail(res, 500, 'database_error', 'Database error');
  }
};
