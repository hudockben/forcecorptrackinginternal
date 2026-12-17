'use strict';
/**
 * The read gate for ONE job-vault document (project_documents): may this
 * login open the file with this id in this division?
 *
 * Two callers, one rule:
 *   api/document-download.js   hands the browser a signed URL for the file;
 *   api/lib/mathis-vault.js    reads the file's text for Mathis.
 * Both used to be one block inside document-download.js. It lives here so
 * that Mathis can never be looser than the Download button: whatever this
 * refuses, both refuse.
 *
 * The rule, in the order it is applied:
 *
 *   1. The division. A login that holds the division (any level, sales
 *      included: the Documents tab is in every level's tabs, and
 *      GET /api/documents lists a division's files to anyone who holds it)
 *      passes. One that does not may still pass through central purchasing's
 *      carve-out, and only for a document linked to the one purchase order
 *      the request names, which must really be in this division's list
 *      (resolvePODocScope). Without an order named there is no carve-out.
 *      Anything else is refused as "no access to this division".
 *   2. The document. Its id, the caller's company and the division are all
 *      in the one WHERE clause, so a document of another company or another
 *      division gets exactly the answer a document that does not exist gets.
 *   3. Deleted documents. For the download, a soft-deleted file (still in the
 *      30-day trash) opens for an admin OF THIS DIVISION alone, never under
 *      the carve-out. The level comes from capabilities(payload, division),
 *      not payload.role: login.js sets role from the TURF role. Mathis asks
 *      with deleted: 'refuse' and never opens one at all — its documents
 *      query leaves the trash out, so a file it could name is a live one.
 *
 * Each stage answers { ok: true, ... } or { ok: false, status, error } with
 * the exact status and sentence the download endpoint has always sent. A
 * database error is not caught here: it is thrown, and each caller answers
 * it the way it always has (the download endpoint's division stage is
 * outside its try, its document stage inside).
 */

const auth = require('./auth');
const { resolvePODocScope } = require('./po-sync');

const NO_DIVISION = 'You do not have access to this division';
const NOT_FOUND   = 'Document not found';

/**
 * Stage 1: may this login reach documents in `division` at all, and if only
 * through central purchasing's carve-out, is this document on the order it
 * named? → { ok: true, poScope } (poScope null for a login holding the
 * division) or { ok: false, status, error }.
 */
async function divisionGate(sql, payload, { division, companyCode, id, poId }) {
  // The two-stage check /api/documents applies. Central purchasing must be able
  // to open the receipt it attached to one of its own orders in this division,
  // and nothing else here — so under the carve-out the document has to be
  // linked to the order the request names.
  let poScope = null;
  if (!auth.hasDivisionAccess(payload, division)) {
    poScope = await resolvePODocScope(sql, {
      payload, division, companyCode, poId: poId || null,
      canAccessPODivision: auth.canAccessPODivision,
    });
    if (!poScope) return { ok: false, status: 403, error: NO_DIVISION };

    const linked = await sql`
      SELECT 1 FROM document_links
      WHERE document_id = ${id} AND company_code = ${companyCode}
        AND link_type = 'po' AND target_id = ${poScope.poId}
      LIMIT 1
    `;
    // Same 404 an id that does not exist gets — a caller learns nothing about
    // documents belonging to orders it has no business in.
    if (!linked.length) return { ok: false, status: 404, error: NOT_FOUND };
  }
  return { ok: true, poScope };
}

/**
 * Stage 2: the document itself, for a caller stage 1 let through with
 * `poScope`. → { ok: true, doc } or { ok: false, status: 404, error }.
 * `deleted`: 'admin' (the download's rule: a division admin may open a file
 * in the trash, never under the carve-out) or 'refuse' (nobody may).
 */
async function findDocument(sql, payload, { id, companyCode, division, poScope, deleted = 'admin' }) {
  // company_code AND division both in the WHERE clause: a turf user asking
  // for a paving document gets the same 404 as one asking for a document
  // that does not exist, which is the point.
  const rows = await sql`
      SELECT id, filename, content_type, storage_key, deleted_at
      FROM   project_documents
      WHERE  id = ${id} AND company_code = ${companyCode} AND division = ${division}
    `;
  if (!rows.length) return { ok: false, status: 404, error: NOT_FOUND };

  const doc = rows[0];
  // Deleted documents stay readable so an admin can confirm what they are
  // about to lose before the purge, but only an admin may look.
  //
  // The level has to come from capabilities(payload, division), not from
  // payload.role: login.js sets payload.role from the caller's TURF role for
  // tracker.html's benefit, so testing it here read the wrong division's role
  // in both directions — it let a turf admin read documents deleted in
  // paving, and it refused a real paving admin their own deleted file.
  if (doc.deleted_at && (deleted !== 'admin' || poScope || !auth.capabilities(payload, division).canDelete)) {
    return { ok: false, status: 404, error: NOT_FOUND };
  }
  return { ok: true, doc };
}

/** Both stages in order: → { ok: true, doc, poScope } or { ok: false, status, error }. */
async function check(sql, payload, { division, companyCode, id, poId = null, deleted = 'admin' }) {
  const scope = await divisionGate(sql, payload, { division, companyCode, id, poId });
  if (!scope.ok) return scope;
  const found = await findDocument(sql, payload, { id, companyCode, division, poScope: scope.poScope, deleted });
  if (!found.ok) return found;
  return { ok: true, doc: found.doc, poScope: scope.poScope };
}

/**
 * Whether this login could pass stage 1 for `division` WITHOUT naming a
 * purchase order — that is, holds the division. The carve-out reaches one
 * order's paperwork and is never a way into the whole vault.
 */
function holdsDivision(payload, division) {
  return auth.hasDivisionAccess(payload, division);
}

module.exports = {
  NO_DIVISION,
  NOT_FOUND,
  divisionGate,
  findDocument,
  check,
  holdsDivision,
};
