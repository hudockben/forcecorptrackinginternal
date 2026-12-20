'use strict';
/**
 * Job document vault — folders, documents, and their links.
 *
 * GET    /api/documents?division=turf&projectId=X   — { folders, documents } for one job
 * GET    /api/documents?division=turf               — the division-level General / Non-Job area
 * GET    /api/documents?division=turf&poId=X        — documents attached to one purchase order
 * GET    /api/documents?division=turf&poCounts=1    — { counts: { poId: n } } for the paperclip badges
 * GET    /api/documents?division=turf&poLineCounts=1[&poId=P]
 *                                                    — { counts: { poId: { lineId: n } } } for the delivery-line
 *                                                      paperclips, division-wide or for one order
 * GET    /api/documents?division=turf&poLineId=L&poId=P
 *                                                    — documents attached to one delivery line of one order
 * GET    /api/documents?division=turf&procurementId=X[&projectId=Y]
 *                                                    — documents attached to one Procurement line
 * GET    /api/documents?division=turf&procurementCounts=1&projectId=Y
 *                                                    — { counts: { rowId: n } } for one job's Procurement sheet
 * GET    /api/documents?division=turf&costCodeCounts=1&projectId=Y
 *                                                    — { counts: { code: n } } for one job's cost-code folder chips
 * GET    /api/documents?division=turf&trash=1       — soft-deleted documents inside the 30-day window
 * PUT    /api/documents?division=turf&projectId=X   — ensure the generated folder tree exists
 * POST   /api/documents?division=turf               — register a file the browser just uploaded
 * POST   /api/documents?division=turf&folder=1      — create one user folder
 * PATCH  /api/documents?division=turf&id=X          — rename, re-file, link, unlink, restore
 * DELETE /api/documents?division=turf&id=X          — soft delete (admin; or the uploader, within 24 h of uploading)
 * DELETE /api/documents?division=turf&folderId=X    — delete an empty user folder
 *
 * File BYTES never pass through here — the browser PUTs them straight to
 * object storage with a presigned URL from api/document-upload-url.js, then
 * POSTs the metadata to this endpoint. See api/lib/storage.js for why.
 *
 * project_id NULL means the division-level General / Non-Job area, which is
 * where purchase orders with no job attached file their paperwork.
 */
const { neon }            = require('@neondatabase/serverless');
const {
  requireAuth,
  capabilities,
  normalizeDivision,
  hasDivisionAccess,
  canAccessPODivision,
  poCapabilities,
} = require('./lib/auth');
const { resolvePODocScope, findPOInDivision } = require('./lib/po-sync');
const procDocs            = require('./lib/procurement-docs');
const poLineDocs          = require('./lib/po-line-docs');
const { costCodeCounts, scopeVersion } = require('./lib/cost-code-counts');
const storage             = require('./lib/storage');
const crypto              = require('crypto');
// What a job page left open since before the current build may still do.
const { isCurrentPage, refuseOldPage } = require('./lib/page-rev');

// The standard folders every job gets, in the order they render.
//
// `slug` is the folder's real identity and `name` only its opening label: a PM
// who renames 'Photos' to 'Site Photos' keeps that name, because the generator
// below matches on slug. Matching on the name instead recreated the original
// alongside the renamed one every time the tab opened.
//
// Adding one here gives it to every job, old jobs included — the generator
// runs on every open and creates whatever is missing. Position matters: the
// list's order is the rail's order, and ensure() moves existing folders to
// match, so an entry inserted in the middle lands in the same place on a job
// seeded last year as on one created this morning.
const FIXED_FOLDERS = [
  // The slug reads like the old name because it IS the old name, and it has to
  // stay: it is how the generator finds the folder already holding every job's
  // contract paperwork. Give it a tidier slug and those folders are orphaned,
  // and a second Contract folder is filed beside them.
  { slug: 'contract-change-orders', name: 'Contract' },
  { slug: 'change-orders',          name: 'Change Orders' },
  { slug: 'permits-insurance',      name: 'Permits & Insurance' },
  { slug: 'submittals',             name: 'Submittals' },
  { slug: 'safety',                 name: 'Safety' },
  { slug: 'photos',                 name: 'Photos' },
  { slug: 'repairs',                name: 'Repairs' },
  { slug: 'closeout',               name: 'Closeout' },
];

// Purchase-order paperwork lands under this folder, one subfolder per PO.
const PO_ROOT = { slug: 'purchase-orders', name: 'Purchase Orders' };

// Division-level buckets for paperwork that belongs to no job. Same rules as
// FIXED_FOLDERS above: slug is the identity, position is the order. Repairs
// carries the same name as the job folder and is a different folder — the
// unique index keys a slug per (company, division, project), so the shop's
// repair paperwork and a job's never meet.
const GENERAL_FOLDERS = [
  { slug: 'shop-supplies',  name: 'Shop Supplies' },
  { slug: 'office',         name: 'Office' },
  { slug: 'repairs',        name: 'Repairs' },
  { slug: 'unassigned-pos', name: 'Unassigned POs' },
];

const TRASH_WINDOW_DAYS = 30;

// How long after uploading a file its uploader may move it to the trash
// themselves (owner's decision, 2026-12-17). Restore stays with an
// administrator, as does deleting anything else.
const OWN_TRASH_HOURS = 24;

// Whose upload a document is, the same way the PATCH rule for "your own
// uploads" decides it: the token's username, exactly as stored in uploaded_by
// (case and all). A login with no username owns nothing.
function ownerName(payload) {
  return payload && payload.username ? String(payload.username) : '';
}

function newId() {
  return crypto.randomUUID();
}

function isUniqueViolation(err) {
  return err && (err.code === '23505' || /duplicate key value/i.test(err.message || ''));
}

// A request Mathis runs on a user's behalf (api/lib/mathis-actions/invoke.js)
// carries req.mathis as an OWN property of the request object: nothing a
// browser sends over HTTP can set it. Its only use here is the audit row's
// detail, `via:'mathis'` and the action id, so an administrator reading the
// document history can tell a file Mathis filed from one the page filed. The
// tag rides on a copy of the auth payload under a Symbol key, which no JSON
// ever carries and no caller's object is changed for.
const MATHIS_AUDIT = Symbol('mathisAudit');

function mathisTag(req) {
  if (!req || !Object.prototype.hasOwnProperty.call(req, 'mathis')) return null;
  const m = req.mathis;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const actionId = typeof m.actionId === 'string' && /^[0-9a-f]{32}$/.test(m.actionId) ? m.actionId : null;
  return actionId ? { via: 'mathis', action_id: actionId } : null;
}

function withMathisTag(payload, req) {
  const tag = payload ? mathisTag(req) : null;
  if (!tag) return payload;
  return Object.assign({}, payload, { [MATHIS_AUDIT]: tag });
}

async function audit(sql, { companyCode, division, documentId, folderId, projectId, action, payload, detail }) {
  const via = payload && payload[MATHIS_AUDIT];
  if (via) detail = Object.assign({}, detail || {}, via);
  try {
    await sql`
      INSERT INTO document_audit_log
        (company_code, division, document_id, folder_id, project_id, action, actor, actor_id, detail)
      VALUES
        (${companyCode}, ${division}, ${documentId || null}, ${folderId || null}, ${projectId || null},
         ${action}, ${payload.username || null}, ${payload.userId || null},
         ${detail ? JSON.stringify(detail) : null})
    `;
  } catch (err) {
    // An audit write must never take the user's action down with it.
    console.warn(`[documents] audit ${action} failed: ${err.message}`);
  }
}

// Shape a folder row for the browser.
function folderOut(r) {
  return {
    id: r.id,
    parent_id: r.parent_id,
    name: r.name,
    kind: r.kind,
    slug: r.slug,
    cost_code: r.cost_code,
    sort_order: r.sort_order,
    archived: r.archived,
  };
}

function documentOut(r) {
  return {
    id: r.id,
    project_id: r.project_id,
    filename: r.filename,
    content_type: r.content_type,
    size_bytes: Number(r.size_bytes) || 0,
    note: r.note,
    uploaded_by: r.uploaded_by,
    uploaded_at: r.uploaded_at,
    deleted_at: r.deleted_at || null,
    folder_ids: Array.isArray(r.folder_ids) ? r.folder_ids : [],
    po_ids: Array.isArray(r.po_ids) ? r.po_ids : [],
    procurement_ids: Array.isArray(r.procurement_ids) ? r.procurement_ids : [],
    // "<poId>:<lineId>" per delivery line it is attached to (api/lib/po-line-docs.js).
    po_line_ids: Array.isArray(r.po_line_ids) ? r.po_line_ids : [],
  };
}

/**
 * Find or create `Purchase Orders / PO <number>` and return its id.
 *
 * The design has always said one subfolder per purchase order — it is in the
 * PO_ROOT comment and in the spec — but nothing created them, so the generated
 * Purchase Orders folder stayed permanently empty and attaching a document
 * filed it only where the user chose. This is what fills it.
 *
 * Returns null rather than throwing: a document that cannot get its PO
 * subfolder is still correctly filed in the folder the user picked, and losing
 * the upload over a nicety would be worse.
 */
async function ensurePoFolder(sql, { companyCode, division, projectId, poId, poNumber, username }) {
  try {
    const rootSlug = projectId ? PO_ROOT.slug : 'unassigned-pos';
    const roots = await sql`
      SELECT id FROM project_folders
      WHERE company_code = ${companyCode} AND division = ${division}
        AND COALESCE(project_id, '') = ${projectId || ''}
        AND slug = ${rootSlug}
      LIMIT 1
    `;
    if (!roots.length) return null;               // tree not seeded yet
    const parentId = roots[0].id;

    const slug = `po-${poId}`;
    const hit = await sql`
      SELECT id FROM project_folders
      WHERE company_code = ${companyCode} AND division = ${division}
        AND COALESCE(project_id, '') = ${projectId || ''}
        AND slug = ${slug}
      LIMIT 1
    `;
    if (hit.length) return hit[0].id;

    const name = poNumber ? `PO ${poNumber}` : `PO ${String(poId).slice(0, 8)}`;
    const id = newId();
    try {
      await sql`
        INSERT INTO project_folders
          (id, company_code, division, project_id, parent_id, name, kind, slug, sort_order, created_by)
        VALUES
          (${id}, ${companyCode}, ${division}, ${projectId}, ${parentId}, ${name},
           'fixed', ${slug}, 500, ${username || null})
      `;
      return id;
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // Either a concurrent attach won, or the name is taken by something else.
      const back = await sql`
        SELECT id FROM project_folders
        WHERE company_code = ${companyCode} AND division = ${division}
          AND COALESCE(project_id, '') = ${projectId || ''}
          AND slug = ${slug}
        LIMIT 1
      `;
      return back.length ? back[0].id : null;
    }
  } catch (err) {
    console.warn(`[documents] PO folder for ${poId} failed: ${err.message}`);
    return null;
  }
}

/**
 * The division-level folder a restored document lands in when its own folder
 * is gone — because the job was deleted, or the folder was removed while the
 * document sat in the trash.
 *
 * Restoring has to leave the file REACHABLE. Clearing deleted_at alone gave a
 * live row with no folder links, no job a picker could select, and no
 * deleted_at for the trash view or the purge sweep to find it by: the document
 * existed, was billed, and could not be reached from anywhere.
 */
async function ensureRecoveredFolder(sql, { companyCode, division, username }) {
  const hit = await sql`
    SELECT id FROM project_folders
    WHERE company_code = ${companyCode} AND division = ${division}
      AND project_id IS NULL AND slug = 'recovered'
    LIMIT 1
  `;
  if (hit.length) return hit[0].id;

  const id = newId();
  try {
    await sql`
      INSERT INTO project_folders
        (id, company_code, division, project_id, parent_id, name, kind, slug, sort_order, created_by)
      VALUES
        (${id}, ${companyCode}, ${division}, NULL, NULL, 'Recovered', 'fixed', 'recovered', 950, ${username || null})
    `;
    return id;
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const back = await sql`
      SELECT id FROM project_folders
      WHERE company_code = ${companyCode} AND division = ${division}
        AND project_id IS NULL AND slug = 'recovered'
      LIMIT 1
    `;
    return back.length ? back[0].id : null;
  }
}

/**
 * The live Procurement line a document may be attached to, or null.
 *
 * A line belongs to one job, so the document has to be filed in that same job:
 * a General / Non-Job document (projectId null) can never be attached to one,
 * and nor can a line on another job, in another division or company, or one
 * that has been deleted from the sheet.
 */
async function findProcurementLine(sql, { companyCode, division, projectId, procurementId }) {
  if (!projectId || !procDocs.isProcurementId(procurementId)) return null;
  const rows = await sql`
    SELECT id, project_id FROM procurement_items
    WHERE id = ${procurementId} AND company_code = ${companyCode} AND division = ${division}
      AND project_id = ${projectId} AND deleted_at IS NULL
  `;
  return rows.length ? rows[0] : null;
}

const PROCUREMENT_NOT_FOUND = 'Procurement line not found';
function procurementNotFoundDetail(projectId) {
  return projectId
    ? 'That line is not on this job\u2019s Procurement sheet any more. It may have been deleted. Reload the sheet and try again.'
    : 'Procurement lines belong to a job, and this document is not filed under one.';
}

/**
 * File a document attached to a Procurement line in the folder for that
 * line's cost code too, so the cost-code folder compiles every attachment of
 * its section — the same "own place, and duplicated where the job keeps that
 * kind of paperwork" rule ensurePoFolder gives purchase orders.
 *
 * The code is the line's LIVE one (its bid line's code while that is on the
 * bid, else its stored copy), the code the sheet shows it under. A line with
 * no cost code files nowhere extra; the folder the person picked is enough.
 *
 * Returns { folderId, linked } (linked: this call made the link), or null.
 * Never throws: the file is already correctly filed where it was put, and
 * losing the upload over the extra folder would be worse.
 */
async function fileUnderCostCode(sql, { companyCode, division, projectId, documentId, procurementId, payload }) {
  try {
    const live = await procDocs.liveCostCodes(sql, { companyCode, division, rowIds: [procurementId] });
    const line = live.get(procurementId);
    if (!line || !line.code) return null;
    const folderId = await procDocs.ensureCostCodeFolder(sql, {
      companyCode, division, projectId, code: line.rawCode,
      username: payload.username, userId: payload.userId,
    });
    if (!folderId) return null;
    const made = await sql`
      INSERT INTO document_links (document_id, company_code, link_type, target_id, created_by)
      VALUES (${documentId}, ${companyCode}, 'folder', ${folderId}, ${payload.username || null})
      ON CONFLICT DO NOTHING
      RETURNING id
    `;
    return { folderId, linked: made.length > 0 };
  } catch (err) {
    console.warn(`[documents] cost-code folder for procurement line ${procurementId} failed: ${err.message}`);
    return null;
  }
}

/**
 * A restored document, filed again in the cost-code folder of every live
 * Procurement line in its job it is attached to, each link audited the way
 * attaching after the fact audits one. Lines deleted from the sheet, or on
 * another job, are skipped: they put the file in no section.
 *
 * Never throws. The restore has landed; a cost-code folder that could not be
 * filed in is a tidy-up, and the file is reachable from the folders it is in.
 */
async function refileOnRestore(sql, { companyCode, division, projectId, documentId, payload }) {
  try {
    const lines = await sql`
      SELECT DISTINCT l.target_id
        FROM document_links l
        JOIN procurement_items p ON p.id = l.target_id
       WHERE l.document_id  = ${documentId}
         AND l.link_type    = 'procurement'
         AND p.company_code = ${companyCode}
         AND p.division     = ${division}
         AND p.project_id   = ${projectId}
         AND p.deleted_at IS NULL
       ORDER BY l.target_id
    `;
    for (const { target_id: procurementId } of lines) {
      const filed = await fileUnderCostCode(sql, { companyCode, division, projectId, documentId, procurementId, payload });
      if (filed && filed.linked) {
        await audit(sql, {
          companyCode, division, projectId, documentId, folderId: filed.folderId,
          action: 'LINK', payload,
          detail: { link_type: 'folder', target_id: filed.folderId, via: 'procurement_cost_code', procurement_id: procurementId },
        });
      }
    }
  } catch (err) {
    console.warn(`[documents] re-filing restored document ${documentId} under its procurement lines failed: ${err.message}`);
  }
}

// What attaching to a purchase order's delivery line answers when the line or
// its order is not where the request says (api/lib/po-line-docs.js).
const PO_NOT_FOUND       = 'Purchase order not found';
const PO_LINE_NOT_FOUND  = 'Delivery line not found';
const PO_LINE_NOT_FOUND_DETAIL =
  'That delivery is not on the order yet — it may not have been saved. Wait a moment and try again.';
const PO_LINE_OTHER_JOB  = 'That delivery belongs to another job';
const PO_LINE_ID_SHAPE   = 'poLineId and poId must each be 1 to 128 letters, digits, ., - or _';

/**
 * File a document attached to a delivery line in the cost-code folder of the
 * line's code (else its order's) too, so the section's folder compiles the
 * delivery tickets and invoices next to its Procurement paperwork. Only for an
 * order on a job: the General area has no cost-code folders.
 *
 * Returns { folderId, linked } (linked: this call made the link), or null.
 * Never throws: the file is already filed where it was put and under its
 * order, and losing the upload over the extra folder would be worse. Not
 * re-filed when the order's or the line's code changes later (v1).
 *
 * Not for a delivery on one of a split order's other jobs. The document is
 * the order's job's — it is registered there, in the order's folder — and a
 * job lists only its own documents, so a copy linked into the other job's
 * cost-code folder was shown by nothing on that job, while its folder id sat
 * in the order's job's tree. Such a file stays on the delivery and under its
 * order, as before an order could be split.
 */
async function fileLineUnderCostCode(sql, { companyCode, division, projectId: orderJob, documentId, po, line, payload }) {
  try {
    if (!orderJob) return null;
    const projectId = poLineDocs.lineProjectId(po, line) || orderJob;
    if (String(projectId) !== String(orderJob)) return null;
    const code = poLineDocs.lineCostCode(po, line);
    if (!code) return null;
    const folderId = await procDocs.ensureCostCodeFolder(sql, {
      companyCode, division, projectId, code,
      username: payload.username, userId: payload.userId,
    });
    if (!folderId) return null;
    const made = await sql`
      INSERT INTO document_links (document_id, company_code, link_type, target_id, created_by)
      VALUES (${documentId}, ${companyCode}, 'folder', ${folderId}, ${payload.username || null})
      ON CONFLICT DO NOTHING
      RETURNING id
    `;
    return { folderId, linked: made.length > 0 };
  } catch (err) {
    console.warn(`[documents] cost-code folder for delivery line ${line && line.id} failed: ${err.message}`);
    return null;
  }
}

/**
 * DELETE ?id for a caller who is not an administrator but may upload in this
 * division: moves the file to the trash only if the caller uploaded it, and
 * uploaded it less than OWN_TRASH_HOURS ago.
 *
 * Decided in ONE statement, on the database's clock: the conditions are the
 * UPDATE's own WHERE, so nothing can change between the check and the write
 * (an administrator trashing it, a second click, the hour running out), and a
 * device's clock decides nothing. Only when no row moved is the document read
 * again, to say why. The write is the administrator's soft delete exactly —
 * the same three columns, links and folders left as they are — so a restore
 * brings it back the same way.
 */
async function trashOwnUpload(sql, res, { id, companyCode, division, payload }) {
  const me = ownerName(payload);
  const hit = me ? await sql`
    UPDATE project_documents
    SET    deleted_at  = NOW(),
           deleted_by  = ${me},
           purge_after = NOW() + make_interval(days => ${TRASH_WINDOW_DAYS})
    WHERE  id = ${id} AND company_code = ${companyCode} AND division = ${division}
      AND  deleted_at IS NULL
      AND  uploaded_by = ${me}
      AND  uploaded_at > NOW() - make_interval(hours => ${OWN_TRASH_HOURS})
    RETURNING id, project_id, filename, uploaded_at
  ` : [];

  if (hit.length) {
    await audit(sql, {
      companyCode, division, projectId: hit[0].project_id, documentId: id,
      action: 'DELETE', payload,
      detail: {
        filename: hit[0].filename,
        recoverable_days: TRASH_WINDOW_DAYS,
        // How this delete was allowed: the uploader's own, inside the window.
        own_upload: true,
        within_hours: OWN_TRASH_HOURS,
        uploaded_at: hit[0].uploaded_at instanceof Date ? hit[0].uploaded_at.toISOString() : hit[0].uploaded_at,
      },
    });
    return res.json({ ok: true, recoverableDays: TRASH_WINDOW_DAYS });
  }

  const rows = await sql`
    SELECT uploaded_by, deleted_at,
           (uploaded_at > NOW() - make_interval(hours => ${OWN_TRASH_HOURS})) AS recent
    FROM   project_documents
    WHERE  id = ${id} AND company_code = ${companyCode} AND division = ${division}
  `;
  if (!rows.length) return res.status(404).json({ error: 'Document not found' });
  const d = rows[0];
  const mine = me !== '' && d.uploaded_by === me;

  if (!mine) {
    return res.status(403).json({
      error: 'You can only move your own uploads to the trash. Ask an administrator to delete this one.',
      reason: 'not_own',
    });
  }
  // Already in the trash — by an earlier click, another tab, or an
  // administrator. What was asked for is so; nothing is written again, so
  // the dates it will be purged by stay as they were.
  if (d.deleted_at) {
    return res.json({ ok: true, alreadyDeleted: true, recoverableDays: TRASH_WINDOW_DAYS });
  }
  if (!d.recent) {
    return res.status(403).json({
      error: `You can move your own upload to the trash only within ${OWN_TRASH_HOURS} hours of uploading it. Ask an administrator to delete it.`,
      reason: 'too_old',
    });
  }
  // Live, yours and recent now, but not a moment ago: it was restored in
  // between. Nothing was written; asking again decides it afresh.
  return res.status(409).json({ error: 'That file changed just now. Try again.' });
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // Central purchasing raises orders in turf, paving, kiewit, mansio and quarry without holding
  // a role in any of them, and a receipt it photographs has to file in the
  // order's own division or that division's tab shows an empty paperclip. So
  // the division check runs in two stages: the ordinary one first, and only if
  // that fails, a carve-out limited to one named purchase order.
  const payload = withMathisTag(await requireAuth(req, res), req);
  if (!payload) return;
  const { companyCode } = payload;
  const division = normalizeDivision(req.query.division || (req.body && req.body.division)) || 'turf';

  const sql = neon(process.env.DATABASE_URL);

  // ONE order identifies the carve-out, and it is the one in the query string.
  // Reading it from either place let the two disagree: the gate could clear a
  // request on the strength of the query's order while the handler filed the
  // document against a different id in the body.
  const reqPoId = req.query.poId ? String(req.query.poId) : null;

  // The carve-out is a floor, not a ceiling. It is resolved only when the
  // caller's own role in this division cannot already do the upload — a user
  // who holds a real role here and can upload with it is judged on that role
  // alone, so naming an order can never DEMOTE an administrator to the
  // carve-out's level2. A role that cannot upload is no longer a reason to skip
  // it: a purchasing administrator with read-only rights in paving used to come
  // out worse than one with no paving rights at all.
  const ownCaps = hasDivisionAccess(payload, division) ? capabilities(payload, division) : null;
  const poScope = (ownCaps && ownCaps.canUpload) ? null : await resolvePODocScope(sql, {
    payload, division, companyCode, poId: reqPoId,
    canAccessPODivision,
  });

  if (!poScope && !ownCaps) {
    return res.status(403).json({ error: 'You do not have access to this division' });
  }

  // Under the carve-out the caller may read this one order's paperwork and add
  // to it — never rename, re-file or destroy anything in a division it holds no
  // role in. Whether it may add at all comes from its PURCHASING level, so a
  // view-only purchasing user cannot upload here either.
  const caps = poScope
    ? { level: 'level2', canUpload: poCapabilities(payload, division).canUpload, canManage: false, canDelete: false }
    : ownCaps;

  // Filing is only ever into the ORDER's own job — never a project id the
  // request named alongside it, which would be a way to reach another job's
  // folder tree through an order that has nothing to do with it.
  const projectId = poScope
    ? poScope.projectId
    : (req.query.projectId ? String(req.query.projectId) : null);

  // The carve-out covers reading this order's paperwork, making sure the
  // folders to file it in exist, and registering the upload. Everything else —
  // the trash, renames, re-filing, deletes, folder creation — stays behind a
  // real division role.
  if (poScope) {
    const isRegister = req.method === 'POST' && !req.query.folder;
    const allowed =
      (req.method === 'GET' && (Boolean(req.query.poId) || Boolean(req.query.poCounts))) ||
      req.method === 'PUT' ||
      isRegister;
    if (!allowed) {
      return res.status(403).json({ error: 'You do not have access to this division' });
    }
    // The document is filed against the order the carve-out was granted for,
    // whatever the body says. Anything else writes a link to an order this
    // request was never checked against.
    if (isRegister && String((req.body && req.body.poId) || '') !== poScope.poId) {
      return res.status(403).json({ error: 'That upload does not belong to this purchase order' });
    }
    // Nor to a job's Procurement line. The carve-out exists so purchasing can
    // file a receipt under one order; attaching to the job's buy-out sheet,
    // and filing into its cost-code folders with it, is a job role's work.
    if (isRegister && req.body && req.body.procurementId != null && req.body.procurementId !== '') {
      return res.status(403).json({ error: 'Attaching to a Procurement line needs a role in this division' });
    }
    // A delivery line of THIS order (body.poLineId) is a different matter: it
    // is the order's own paperwork. The register checks the line against
    // poScope.po.lines, and the pair it links is always this order's; the
    // line GETs answer for this order only.

    // The folder generator takes a caller-supplied cost-code list and both
    // creates folders from it and RELABELS existing ones. Seeding the standard
    // tree is all the carve-out needs; naming folders in a division it has no
    // role in is not.
    if (req.method === 'PUT' && req.body && req.body.costCodes) req.body.costCodes = [];
  }

  try {
    // ── GET ──────────────────────────────────────────────────────────────
    if (req.method === 'GET') {
      if (req.query.poCounts) {
        const rows = await sql`
          SELECT l.target_id AS po_id, COUNT(*)::int AS n
          FROM   document_links l
          JOIN   project_documents d ON d.id = l.document_id
          WHERE  l.company_code = ${companyCode}
            AND  l.link_type    = 'po'
            AND  d.division     = ${division}
            AND  d.deleted_at IS NULL
          GROUP BY l.target_id
        `;
        const counts = {};
        for (const r of rows) counts[r.po_id] = r.n;
        return res.json({ counts });
      }

      // The delivery-line paperclips: live documents per line, as
      // { poId: { lineId: n } }. Division-wide by default, because a division
      // tab draws every order's lines at once; one order with &poId=P. These
      // two line branches sit ABOVE the ?poId listing: every carve-out request
      // carries poId, and that branch would answer them all otherwise.
      // The carve-out may read its own order's lines and nothing else.
      if (req.query.poLineCounts) {
        const onePo = req.query.poId ? String(req.query.poId) : null;
        if (poScope && onePo !== poScope.poId) {
          return res.status(403).json({ error: 'You do not have access to this division' });
        }
        if (onePo !== null && !poLineDocs.isPoLinePart(onePo)) {
          return res.status(400).json({ error: PO_LINE_ID_SHAPE });
        }
        const rows = await sql`
          SELECT l.target_id, COUNT(DISTINCT d.id)::int AS n
          FROM   document_links l
          JOIN   project_documents d ON d.id = l.document_id
          WHERE  l.company_code = ${companyCode}
            AND  l.link_type    = 'po_line'
            AND  d.company_code = ${companyCode}
            AND  d.division     = ${division}
            AND  d.deleted_at IS NULL
            AND  (${onePo}::text IS NULL OR split_part(l.target_id, ':', 1) = ${onePo}::text)
          GROUP BY l.target_id
        `;
        // Ids are caller-minted text ('__proto__' passes the shape check), so
        // the maps have no prototype for one to land on.
        const counts = Object.create(null);
        for (const r of rows) {
          const t = poLineDocs.parsePoLineTarget(r.target_id);
          if (!t) continue;
          if (!counts[t.poId]) counts[t.poId] = Object.create(null);
          counts[t.poId][t.lineId] = r.n;
        }
        return res.json({ counts });
      }

      // The documents attached to one delivery line of one order, newest
      // first. Not job-scoped, like the order's own listing. Viewers may read
      // them; the carve-out only for its own order.
      if (req.query.poLineId) {
        const lineId = String(req.query.poLineId);
        const onePo  = req.query.poId ? String(req.query.poId) : null;
        if (poScope && onePo !== poScope.poId) {
          return res.status(403).json({ error: 'You do not have access to this division' });
        }
        const target = onePo === null ? null : poLineDocs.poLineTarget(onePo, lineId);
        if (!target) return res.status(400).json({ error: PO_LINE_ID_SHAPE });
        const rows = await sql`
          SELECT
          d.id, d.project_id, d.filename, d.content_type, d.size_bytes, d.note,
          d.uploaded_by, d.uploaded_at, d.deleted_at,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'folder'), '[]'::jsonb) AS folder_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po'),     '[]'::jsonb) AS po_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'procurement'), '[]'::jsonb) AS procurement_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po_line'), '[]'::jsonb) AS po_line_ids
          FROM   project_documents d
          LEFT   JOIN document_links l ON l.document_id = d.id
          WHERE  d.company_code = ${companyCode}
            AND  d.division     = ${division}
            AND  d.deleted_at IS NULL
            AND  EXISTS (
                   SELECT 1 FROM document_links pl
                   WHERE pl.document_id  = d.id
                     AND pl.company_code = ${companyCode}
                     AND pl.link_type    = 'po_line'
                     AND pl.target_id    = ${target}
                 )
          GROUP BY d.id
          ORDER BY d.uploaded_at DESC
        `;
        return res.json({ documents: rows.map(documentOut) });
      }

      if (req.query.poId) {
        const rows = await sql`
          SELECT
          d.id, d.project_id, d.filename, d.content_type, d.size_bytes, d.note,
          d.uploaded_by, d.uploaded_at, d.deleted_at,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'folder'), '[]'::jsonb) AS folder_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po'),     '[]'::jsonb) AS po_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'procurement'), '[]'::jsonb) AS procurement_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po_line'), '[]'::jsonb) AS po_line_ids
          FROM   project_documents d
          LEFT   JOIN document_links l ON l.document_id = d.id
          WHERE  d.company_code = ${companyCode}
            AND  d.division     = ${division}
            AND  d.deleted_at IS NULL
            AND  EXISTS (
                   SELECT 1 FROM document_links pl
                   WHERE pl.document_id = d.id
                     AND pl.link_type   = 'po'
                     AND pl.target_id   = ${String(req.query.poId)}
                 )
          GROUP BY d.id
          ORDER BY d.uploaded_at DESC
        `;
        return res.json({ documents: rows.map(documentOut) });
      }

      // The Procurement sheet's paperclip counts: live documents per line, for
      // ONE job. Scoped to the job (unlike poCounts) because the sheet shows one
      // job at a time and a division can hold thousands of lines.
      if (req.query.procurementCounts) {
        if (poScope) return res.status(403).json({ error: 'You do not have access to this division' });
        const rows = await sql`
          SELECT l.target_id AS procurement_id, COUNT(DISTINCT d.id)::int AS n
          FROM   document_links l
          JOIN   project_documents d ON d.id = l.document_id
          WHERE  l.company_code = ${companyCode}
            AND  l.link_type    = 'procurement'
            AND  d.company_code = ${companyCode}
            AND  d.division     = ${division}
            AND  COALESCE(d.project_id, '') = ${projectId || ''}
            AND  d.deleted_at IS NULL
          GROUP BY l.target_id
        `;
        const counts = {};
        for (const r of rows) counts[r.procurement_id] = r.n;
        return res.json({ counts });
      }

      // The folder chips' counts: documents under each cost code's folder, for
      // ONE job — exactly what the browser used to count from the job's whole
      // listing (api/lib/cost-code-counts.js), without sending the listing.
      // The Procurement sheet asks on every poll; the bid page when it opens a
      // job the browser is not sitting on. Readable by anyone who may read
      // the job's listing; not by the purchase-order carve-out.
      // `version` fingerprints the whole listing (scopeVersion), so a poll can
      // tell the browser's copy of the job is behind even when no count moved.
      if (req.query.costCodeCounts) {
        if (poScope) return res.status(403).json({ error: 'You do not have access to this division' });
        const scope = { companyCode, division, projectId };
        const [counts, version] = await Promise.all([costCodeCounts(sql, scope), scopeVersion(sql, scope)]);
        return res.json({ counts, version });
      }

      // The documents attached to one Procurement line, newest first. Viewers
      // can list and download them like any other document; the carve-out
      // never reaches here (its GETs carry poId, answered above).
      if (req.query.procurementId) {
        if (poScope) return res.status(403).json({ error: 'You do not have access to this division' });
        const procurementId = String(req.query.procurementId);
        if (!procDocs.isProcurementId(procurementId)) {
          return res.status(400).json({ error: 'procurementId must be 1 to 64 letters, digits, - or _' });
        }
        const rows = await sql`
          SELECT
          d.id, d.project_id, d.filename, d.content_type, d.size_bytes, d.note,
          d.uploaded_by, d.uploaded_at, d.deleted_at,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'folder'), '[]'::jsonb) AS folder_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po'),     '[]'::jsonb) AS po_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'procurement'), '[]'::jsonb) AS procurement_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po_line'), '[]'::jsonb) AS po_line_ids
          FROM   project_documents d
          LEFT   JOIN document_links l ON l.document_id = d.id
          WHERE  d.company_code = ${companyCode}
            AND  d.division     = ${division}
            AND  d.deleted_at IS NULL
            AND  (${projectId}::text IS NULL OR COALESCE(d.project_id, '') = ${projectId}::text)
            AND  EXISTS (
                   SELECT 1 FROM document_links pl
                   WHERE pl.document_id  = d.id
                     AND pl.company_code = ${companyCode}
                     AND pl.link_type    = 'procurement'
                     AND pl.target_id    = ${procurementId}
                 )
          GROUP BY d.id
          ORDER BY d.uploaded_at DESC
        `;
        return res.json({ documents: rows.map(documentOut) });
      }

      if (req.query.trash) {
        // Deleted documents are admin material: restore is admin-only and so
        // is reading one back. Without this a view-only user could enumerate
        // every document deleted anywhere in the division for 30 days,
        // filenames and notes included.
        if (!caps.canDelete) {
          return res.status(403).json({ error: 'Only an administrator can view deleted documents' });
        }
        const rows = await sql`
          SELECT
          d.id, d.project_id, d.filename, d.content_type, d.size_bytes, d.note,
          d.uploaded_by, d.uploaded_at, d.deleted_at,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'folder'), '[]'::jsonb) AS folder_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po'),     '[]'::jsonb) AS po_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'procurement'), '[]'::jsonb) AS procurement_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po_line'), '[]'::jsonb) AS po_line_ids
          FROM   project_documents d
          LEFT   JOIN document_links l ON l.document_id = d.id
          WHERE  d.company_code = ${companyCode}
            AND  d.division     = ${division}
            AND  d.deleted_at IS NOT NULL
            AND  (d.purge_after IS NULL OR d.purge_after > NOW())
          GROUP BY d.id
          ORDER BY d.deleted_at DESC
        `;
        return res.json({ documents: rows.map(documentOut) });
      }

      // The listing's fingerprint (scopeVersion). Read first, so it can only
      // be older than what is listed below, never newer.
      const version = await scopeVersion(sql, { companyCode, division, projectId });

      const folders = await sql`
        SELECT * FROM project_folders
        WHERE  company_code = ${companyCode}
          AND  division     = ${division}
          AND  COALESCE(project_id, '') = ${projectId || ''}
        ORDER  BY sort_order ASC, name ASC
      `;

      // Which of these the caller may move to the trash, decided here on the
      // database's clock rather than by the page on the device's: an
      // administrator any of them; anyone else who may upload here, their own
      // uploads for OWN_TRASH_HOURS after uploading (DELETE ?id holds them to
      // the same rule). trashUntil says when that stops, and serverNow is the
      // database's time of this read, so the page can count down from the
      // gap between the two without trusting its own clock.
      const me = ownerName(payload);
      const documents = await sql`
          SELECT
          d.id, d.project_id, d.filename, d.content_type, d.size_bytes, d.note,
          d.uploaded_by, d.uploaded_at, d.deleted_at,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'folder'), '[]'::jsonb) AS folder_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po'),     '[]'::jsonb) AS po_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'procurement'), '[]'::jsonb) AS procurement_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po_line'), '[]'::jsonb) AS po_line_ids,
          NOW() AS db_now,
          (d.uploaded_by = ${me} AND d.uploaded_at > NOW() - make_interval(hours => ${OWN_TRASH_HOURS})) AS own_recent,
          d.uploaded_at + make_interval(hours => ${OWN_TRASH_HOURS}) AS own_trash_until
        FROM   project_documents d
        LEFT   JOIN document_links l ON l.document_id = d.id
        WHERE  d.company_code = ${companyCode}
          AND  d.division     = ${division}
          AND  COALESCE(d.project_id, '') = ${projectId || ''}
          AND  d.deleted_at IS NULL
        GROUP  BY d.id
        ORDER  BY d.uploaded_at DESC
      `;
      const isoOf = t => (t == null ? null : new Date(t).toISOString());
      const trashOut = r => {
        const own = !caps.canDelete && caps.canUpload && me !== '' && r.own_recent === true;
        return {
          ...documentOut(r),
          canTrash:   Boolean(caps.canDelete || own),
          trashUntil: own ? isoOf(r.own_trash_until) : null,
        };
      };

      return res.json({
        folders:   folders.map(folderOut),
        documents: documents.map(trashOut),
        serverNow: documents.length ? isoOf(documents[0].db_now) : null,
        caps,
        version,
      });
    }

    // ── PUT — ensure the generated folder tree ───────────────────────────
    // Called when a job's Documents tab opens. Creates the standard folders,
    // the Purchase Orders root, and one folder per cost code on the job.
    // Idempotent: an existing folder keeps its name, including one the user
    // renamed — only its position follows this file, so a folder added to the
    // standard list reaches jobs that were seeded before it existed.
    if (req.method === 'PUT') {
      if (!caps.canUpload) {
        return res.status(403).json({ error: 'You do not have permission to change folders' });
      }

      const body = req.body || {};
      // [{ code, label }] — label already resolved against the cost-code master
      // list by the caller, since only the frontend holds fct_lists.
      const costCodes = Array.isArray(body.costCodes) ? body.costCodes : [];

      const existing = await sql`
        SELECT * FROM project_folders
        WHERE  company_code = ${companyCode}
          AND  division     = ${division}
          AND  COALESCE(project_id, '') = ${projectId || ''}
      `;

      const bySlug     = new Map(existing.filter(f => f.slug).map(f => [f.slug, f]));
      const byCostCode = new Map(existing.filter(f => f.cost_code).map(f => [f.cost_code, f]));
      const created = [];
      const skipped = [];   // folders that had to be renamed to avoid a collision
      const relabelled = []; // cost-code folders whose label followed the master list
      const reordered = []; // folders moved to the position this file declares

      // `name` is only the opening label. A folder is identified by its slug
      // (fixed folders) or its cost code, so user renames survive every
      // subsequent call.
      // Names already taken, keyed the way the unique index keys them: names
      // only collide within the same parent. Keying on the bare name treated a
      // subfolder buried in Safety as a conflict for a new root folder, and
      // suffixed a folder that had nothing to collide with.
      const nameKey = (parentId, name) => `${parentId || ''}\u0000${String(name).toLowerCase()}`;
      const takenNames = new Map(existing.map(f => [nameKey(f.parent_id, f.name), f]));

      async function ensure({ slug, name, kind, costCode, sortOrder, parentId }) {
        const hit = costCode ? byCostCode.get(costCode) : bySlug.get(slug);
        if (hit) {
          // Follow the declared order the way the cost-code labels below follow
          // the master list. Adding a folder to the middle of FIXED_FOLDERS
          // shifts the number handed to every folder after it, so a job seeded
          // by an older release sorts the new folder against stale numbers and
          // puts it somewhere else entirely — Repairs after Closeout on one job
          // and before it on the next. Nothing but this generator writes
          // sort_order, so there is no user intent to overwrite.
          if (Number(hit.sort_order) !== sortOrder) {
            await sql`
              UPDATE project_folders SET sort_order = ${sortOrder}, updated_at = NOW()
              WHERE id = ${hit.id}
            `;
            hit.sort_order = sortOrder;
            reordered.push({ name: hit.name, sort_order: sortOrder });
          }

          // Follow the declared label. Without this a label was frozen at
          // first creation: filling in the Cost Codes list did nothing on any
          // job that already had folders, and splitting a standard folder in
          // two — 'Contract & Change Orders' becoming 'Contract' beside a new
          // 'Change Orders' — would leave the old name on every job that had
          // ever opened its Documents tab. A folder someone renamed by hand is
          // left alone: renamed_at marks it as the user's.
          //
          // Collision-aware, because it has to coexist with the suffixing
          // below. A folder that had to become '415 (2)' differs from its label
          // forever, so an unguarded UPDATE retried the exact name that caused
          // the collision on every single load — the unique index rejected it,
          // and with no catch the whole PUT 500'd permanently for that job.
          if (hit.name !== name && !hit.renamed_at) {
            const clash = takenNames.get(nameKey(hit.parent_id, name));
            if (clash && clash.id !== hit.id) {
              // The label belongs to something else. Leave the folder as it is
              // and say so, rather than failing the request.
              skipped.push({ wanted: name, used: hit.name, cost_code: costCode || null });
            } else {
              try {
                await sql`
                  UPDATE project_folders SET name = ${name}, updated_at = NOW()
                  WHERE id = ${hit.id} AND renamed_at IS NULL
                `;
                takenNames.delete(nameKey(hit.parent_id, hit.name));
                takenNames.set(nameKey(hit.parent_id, name),
                  { id: hit.id, slug: hit.slug, cost_code: costCode || null, parent_id: hit.parent_id });
                relabelled.push({ from: hit.name, to: name });
                hit.name = name;
              } catch (err) {
                // A concurrent request took the name between the check and the
                // write. Not worth failing a folder listing over.
                if (!isUniqueViolation(err)) throw err;
                skipped.push({ wanted: name, used: hit.name, cost_code: costCode || null });
              }
            }
          }
          return hit.id;
        }

        // Disambiguate before inserting rather than swallowing the violation
        // afterwards. The old catch assumed a 23505 meant "another request
        // created MY folder" and returned whatever row matched the name — so a
        // cost-code folder colliding with an unrelated folder was silently
        // dropped, PUT still reported success, and it could never appear on any
        // later load because the collision is permanent.
        let finalName = name;
        if (takenNames.has(nameKey(parentId, finalName))) {
          const owner = takenNames.get(nameKey(parentId, finalName));
          // Same generated folder under a different identity is the concurrent
          // case — reuse it. Otherwise suffix until the name is free.
          if ((slug && owner.slug === slug) || (costCode && owner.cost_code === costCode)) {
            return owner.id;
          }
          let attempt = 2;
          while (takenNames.has(nameKey(parentId, `${finalName} (${attempt})`)) && attempt < 50) attempt++;
          finalName = `${finalName} (${attempt})`;
          skipped.push({ wanted: name, used: finalName, cost_code: costCode || null });
        }

        const id = newId();
        try {
          await sql`
            INSERT INTO project_folders
              (id, company_code, division, project_id, parent_id, name, kind, slug, cost_code, sort_order, created_by)
            VALUES
              (${id}, ${companyCode}, ${division}, ${projectId}, ${parentId || null}, ${finalName},
               ${kind}, ${slug || null}, ${costCode || null}, ${sortOrder}, ${payload.username || null})
          `;
          created.push({ id, name: finalName, kind });
          takenNames.set(nameKey(parentId, finalName), { id, slug, cost_code: costCode || null, parent_id: parentId || null });
          return id;
        } catch (err) {
          // Two users opening the same job at once both try to seed it. The
          // unique index settles it; the loser reads back the winner's row.
          if (!isUniqueViolation(err)) throw err;
          const back = await sql`
            SELECT id FROM project_folders
            WHERE company_code = ${companyCode} AND division = ${division}
              AND COALESCE(project_id, '') = ${projectId || ''}
              AND (slug = ${slug || null} OR lower(name) = ${String(finalName).toLowerCase()})
            LIMIT 1
          `;
          return back.length ? back[0].id : null;
        }
      }

      if (projectId) {
        let sort = 0;
        for (const f of FIXED_FOLDERS) {
          await ensure({ slug: f.slug, name: f.name, kind: 'fixed', sortOrder: sort++ });
        }
        await ensure({ slug: PO_ROOT.slug, name: PO_ROOT.name, kind: 'fixed', sortOrder: sort++ });
        // Cost codes sort after the fixed set, in code order.
        const sorted = costCodes
          .filter(c => c && c.code)
          .sort((a, b) => String(a.code).localeCompare(String(b.code), undefined, { numeric: true }));
        for (const c of sorted) {
          const code  = String(c.code);
          // ensure() carries the label from here onto a folder that already
          // exists, so a cost code filled in on the master list this morning
          // relabels its folder this afternoon.
          const label = c.label ? `${code} · ${c.label}` : code;
          await ensure({ slug: `cc-${code}`, name: label, kind: 'cost_code', costCode: code, sortOrder: sort++ });
        }
      } else {
        let sort = 0;
        for (const f of GENERAL_FOLDERS) {
          await ensure({ slug: f.slug, name: f.name, kind: 'fixed', sortOrder: sort++ });
        }
      }

      if (created.length || relabelled.length || skipped.length || reordered.length) {
        await audit(sql, {
          companyCode, division, projectId, action: 'FOLDER_CREATE', payload,
          detail: {
            generated:  created.map(c => c.name),
            relabelled: relabelled.length ? relabelled : undefined,
            reordered:  reordered.length ? reordered : undefined,
            renamed_to_avoid_collision: skipped.length ? skipped : undefined,
          },
        });
      }

      const folders = await sql`
        SELECT * FROM project_folders
        WHERE  company_code = ${companyCode}
          AND  division     = ${division}
          AND  COALESCE(project_id, '') = ${projectId || ''}
        ORDER  BY sort_order ASC, name ASC
      `;
      // `collisions` is surfaced rather than swallowed so the browser can say
      // why a cost code's folder does not carry the name it expected.
      return res.json({
        folders: folders.map(folderOut),
        created: created.length,
        relabelled: relabelled.length,
        reordered: reordered.length,
        collisions: skipped,
      });
    }

    // ── POST ─────────────────────────────────────────────────────────────
    if (req.method === 'POST') {
      const body = req.body || {};

      // Create one folder by hand.
      if (req.query.folder) {
        if (!caps.canUpload) {
          return res.status(403).json({ error: 'You do not have permission to create folders' });
        }
        const name = String(body.name || '').trim();
        if (!name) return res.status(400).json({ error: 'Folder name is required' });
        if (name.length > 120) return res.status(400).json({ error: 'Folder name is too long' });

        const parentId = body.parentId ? String(body.parentId) : null;
        if (parentId) {
          // Scoped to this project as well as the company and division. Without
          // the project check a folder could be created under a parent in a
          // different job's tree, where childrenOf() never reaches it — it
          // existed in the database and rendered nowhere.
          const parent = await sql`
            SELECT id FROM project_folders
            WHERE id = ${parentId} AND company_code = ${companyCode} AND division = ${division}
              AND COALESCE(project_id, '') = ${projectId || ''}
          `;
          if (!parent.length) return res.status(404).json({ error: 'Parent folder not found' });
        }

        const id = newId();
        try {
          await sql`
            INSERT INTO project_folders
              (id, company_code, division, project_id, parent_id, name, kind, sort_order, created_by)
            VALUES
              (${id}, ${companyCode}, ${division}, ${projectId}, ${parentId}, ${name}, 'user', 900,
               ${payload.username || null})
          `;
        } catch (err) {
          if (isUniqueViolation(err)) {
            return res.status(409).json({ error: 'A folder with that name already exists here' });
          }
          throw err;
        }
        await audit(sql, { companyCode, division, projectId, folderId: id, action: 'FOLDER_CREATE', payload, detail: { name } });
        return res.status(201).json({ folder: { id, parent_id: parentId, name, kind: 'user', sort_order: 900 } });
      }

      // Register a file the browser has already uploaded to object storage.
      if (!caps.canUpload) {
        return res.status(403).json({ error: 'You do not have permission to upload' });
      }

      const id          = String(body.documentId || '').trim();
      const filename    = String(body.filename || '').trim();
      const storageKey  = String(body.storageKey || '').trim();
      const folderId    = body.folderId ? String(body.folderId) : null;
      const poId        = body.poId ? String(body.poId) : null;
      const sizeBytes   = parseInt(body.sizeBytes, 10) || 0;

      if (!id || !filename || !storageKey) {
        return res.status(400).json({ error: 'documentId, filename and storageKey are required' });
      }
      // A file must land somewhere. Filing is a required choice in the UI and
      // it is enforced here too, or a botched request orphans the upload.
      if (!folderId) return res.status(400).json({ error: 'A folder is required' });

      const contentType = storage.mimeFor(filename);
      if (!contentType) {
        return res.status(400).json({ error: `Files of that type cannot be uploaded. Allowed: ${storage.allowedExtensions().join(', ')}` });
      }
      // The key is minted by api/document-upload-url.js and echoed back here.
      // Recompute it from the same inputs rather than sanity-checking the
      // string: a prefix test still admits a hand-crafted key like
      // 'FCT/turf/../../OTH/…', and object stores treat keys as opaque while
      // proxies in front of them may not. If it does not match byte for byte,
      // it did not come from us.
      const expectedKey = storage.buildKey({ companyCode, division, projectId, documentId: id, filename });
      if (storageKey !== expectedKey) {
        return res.status(400).json({ error: 'storageKey does not match this document' });
      }
      // Attached from a line on the Procurement sheet, when it came from one.
      // Its shape is checked here with the other inputs; whether the line is
      // really on this job is checked below, before anything is written.
      const procurementId = (body.procurementId === undefined || body.procurementId === null || body.procurementId === '')
        ? null : String(body.procurementId);
      if (procurementId !== null && !procDocs.isProcurementId(procurementId)) {
        return res.status(400).json({ error: 'procurementId must be 1 to 64 letters, digits, - or _' });
      }
      // Attached from one delivery line of the order in poId, when it came
      // from one. A line means nothing without its order (the link is the
      // pair), so it needs poId, and both have to be the pair's shape. A plain
      // poId on its own stays as it always was: unchecked.
      const poLineId = (body.poLineId === undefined || body.poLineId === null || body.poLineId === '')
        ? null : String(body.poLineId);
      if (poLineId !== null && !poId) {
        return res.status(400).json({ error: 'poLineId needs the poId of its order' });
      }
      if (poLineId !== null && !poLineDocs.poLineTarget(poId, poLineId)) {
        return res.status(400).json({ error: PO_LINE_ID_SHAPE });
      }

      // The declared size is not evidence of anything. Both the ticket and this
      // registration take it from the caller, and the presigned PUT signs only
      // `host` — no signed Content-Length, no POST policy — so the store will
      // accept a body of any length. Ask the store what it actually holds:
      // that enforces the limit for real, records a true size, and confirms an
      // object exists at the key rather than trusting a caller who never
      // performed step 2.
      const head = await storage.headObject(storageKey);
      if (!head.exists) {
        return res.status(409).json({
          error: 'No uploaded file was found for this document. The upload may have failed — please try again.',
        });
      }
      if (head.size > storage.maxUploadBytes()) {
        // The bytes are already in the bucket; drop them rather than leaving an
        // over-limit object nothing references.
        await storage.deleteObject(storageKey);
        return res.status(413).json({
          error: `That file is ${(head.size / 1048576).toFixed(1)} MB. The limit is ${(storage.maxUploadBytes() / 1048576).toFixed(0)} MB.`,
        });
      }
      const trueSize = head.size;

      const folder = await sql`
        SELECT id, slug FROM project_folders
        WHERE id = ${folderId} AND company_code = ${companyCode} AND division = ${division}
          AND COALESCE(project_id, '') = ${projectId || ''}
      `;
      if (!folder.length) return res.status(404).json({ error: 'Folder not found' });

      // A carve-out upload goes where purchase-order paperwork goes, and
      // nowhere else. Being inside the order's job is not enough on its own —
      // Contract, Permits & Insurance and Safety are all in that job too, and
      // a purchasing user has no business writing into them.
      if (poScope) {
        const allowedSlugs = [`po-${poScope.poId}`, PO_ROOT.slug, 'unassigned-pos'];
        if (!allowedSlugs.includes(folder[0].slug)) {
          return res.status(403).json({ error: 'A receipt can only be filed under its purchase order' });
        }
      }

      // The line has to be live, on THIS job, in this company and division —
      // checked before the document row exists, so a stale sheet (the line
      // deleted by a colleague a minute ago) is refused cleanly instead of
      // leaving a file attached to a line nobody can see.
      if (procurementId) {
        const line = await findProcurementLine(sql, { companyCode, division, projectId, procurementId });
        if (!line) {
          return res.status(404).json({ error: PROCUREMENT_NOT_FOUND, detail: procurementNotFoundDetail(projectId) });
        }
      }

      // A delivery line has to be on its order, in this division's list, and
      // the file has to be filed in the order's own job — checked before the
      // document row exists, like a Procurement line. The order is read from
      // the division's PO list (the source of truth; the normalized mirror is
      // best effort). Under the carve-out it is the order the gate already
      // resolved, which body.poId was held to above.
      let poLineOrder = null;
      let poLine = null;
      if (poLineId) {
        poLineOrder = poScope ? poScope.po : await findPOInDivision(sql, companyCode, division, poId);
        if (!poLineOrder) return res.status(404).json({ error: PO_NOT_FOUND });
        poLine = poLineDocs.findLine(poLineOrder, poLineId);
        if (!poLine) {
          return res.status(404).json({ error: PO_LINE_NOT_FOUND, detail: PO_LINE_NOT_FOUND_DETAIL });
        }
        const orderJob = poLineOrder.project_id ? String(poLineOrder.project_id) : null;
        if (orderJob !== (projectId || null)) {
          return res.status(400).json({ error: PO_LINE_OTHER_JOB });
        }
      }

      // A replay of the same register (S2b). A register cut off after its
      // INSERT (a platform timeout, a dropped connection) leaves the row with
      // some of its links or none, and every later attempt used to answer 409
      // while the file sat half-filed. When the existing row is this same
      // uploader's same ticket — same id, storage key, division and job, not
      // in the trash, under 24 hours old — the link inserts below run again
      // (each is ON CONFLICT DO NOTHING) and the answer is 200 {already:true}.
      // Every other duplicate stays the 409 it always was.
      let already = null;
      try {
        await sql`
          INSERT INTO project_documents
            (id, company_code, division, project_id, filename, content_type, size_bytes,
             storage_key, note, uploaded_by)
          VALUES
            (${id}, ${companyCode}, ${division}, ${projectId}, ${filename}, ${contentType},
             ${trueSize}, ${storageKey}, ${body.note ? String(body.note).slice(0, 500) : null},
             ${payload.username || null})
        `;
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        const prior = await sql`
          SELECT id, project_id, filename, content_type, size_bytes, note, uploaded_by, uploaded_at
            FROM project_documents
           WHERE id = ${id} AND company_code = ${companyCode} AND division = ${division}
             AND storage_key = ${storageKey}
             AND deleted_at IS NULL
             AND uploaded_at > NOW() - INTERVAL '24 hours'
        `;
        const p = prior[0];
        const sameJob = p && String(p.project_id || '') === String(projectId || '');
        const sameUploader = p && p.uploaded_by && payload.username && p.uploaded_by === payload.username;
        if (!p || !sameJob || !sameUploader) {
          return res.status(409).json({ error: 'That document is already registered' });
        }
        already = p;
      }
      // Links this request actually added; on a replay the audit row is
      // written only when one was.
      let linksAdded = 0;
      const added = rows => { linksAdded += (rows && rows.length) || 0; };

      added(await sql`
        INSERT INTO document_links (document_id, company_code, link_type, target_id, created_by)
        VALUES (${id}, ${companyCode}, 'folder', ${folderId}, ${payload.username || null})
        ON CONFLICT DO NOTHING
        RETURNING document_id
      `);
      // A delivery's file goes on the delivery and on its order in ONE
      // statement, so it is on the order exactly when it is on the delivery.
      // Written as two, a register cut off between them (a platform timeout,
      // a dropped connection) left the file on the order alone — and
      // "is it on the order?" is how a purchasing phone decides an attach it
      // never heard back from went through, so it reported a delivery's
      // ticket filed that its delivery never listed.
      const poLineTargetId = poLineId ? poLineDocs.poLineTarget(poId, poLineId) : null;
      if (poId) {
        if (poLineTargetId) {
          added(await sql`
            INSERT INTO document_links (document_id, company_code, link_type, target_id, created_by)
            VALUES (${id}, ${companyCode}, 'po',      ${poId},           ${payload.username || null}),
                   (${id}, ${companyCode}, 'po_line', ${poLineTargetId}, ${payload.username || null})
            ON CONFLICT DO NOTHING
            RETURNING document_id
          `);
        } else {
          added(await sql`
            INSERT INTO document_links (document_id, company_code, link_type, target_id, created_by)
            VALUES (${id}, ${companyCode}, 'po', ${poId}, ${payload.username || null})
            ON CONFLICT DO NOTHING
            RETURNING document_id
          `);
        }
        // ...and into that PO's own subfolder, which is the "own folder but
        // duplicated at the job level" behaviour the design calls for.
        const poFolderId = await ensurePoFolder(sql, {
          companyCode, division, projectId, poId,
          // Same ceiling a hand-made folder name gets. It is caller input and
          // becomes a folder name; nothing else bounded it.
          poNumber: body.poNumber ? String(body.poNumber).slice(0, 60)
            // A delivery's order is already in hand: name the folder from it
            // when the caller sent no number.
            : (poLineOrder && poLineOrder.po_number ? String(poLineOrder.po_number).slice(0, 60) : undefined),
          username: payload.username,
        });
        if (poFolderId) {
          added(await sql`
            INSERT INTO document_links (document_id, company_code, link_type, target_id, created_by)
            VALUES (${id}, ${companyCode}, 'folder', ${poFolderId}, ${payload.username || null})
            ON CONFLICT DO NOTHING
            RETURNING document_id
          `);
        }
      }

      // Attached to a Procurement line: the link to the line, and the file
      // filed in the line's cost-code folder as well as the folder picked —
      // whichever folder that was, so the cost-code folder compiles every
      // attachment of its section.
      let costCodeFolderId = null;
      const extraFolderIds = [];   // a second cost-code folder, when a line of each kind named one
      if (procurementId) {
        added(await sql`
          INSERT INTO document_links (document_id, company_code, link_type, target_id, created_by)
          VALUES (${id}, ${companyCode}, 'procurement', ${procurementId}, ${payload.username || null})
          ON CONFLICT DO NOTHING
          RETURNING document_id
        `);
        const filed = await fileUnderCostCode(sql, {
          companyCode, division, projectId, documentId: id, procurementId, payload,
        });
        costCodeFolderId = filed ? filed.folderId : null;
        if (filed && filed.linked) linksAdded++;
      }

      // Attached to a delivery line: the links to the line and its order are
      // in (above, together), so is the PO subfolder; the file is filed in
      // the cost-code folder of the line's code as well.
      if (poLineTargetId) {
        const filed = await fileLineUnderCostCode(sql, {
          companyCode, division, projectId, documentId: id, po: poLineOrder, line: poLine, payload,
        });
        if (filed && filed.linked) linksAdded++;
        if (filed && !costCodeFolderId) costCodeFolderId = filed.folderId;
        else if (filed) extraFolderIds.push(filed.folderId);
      }

      if (!already || linksAdded > 0) {
        await audit(sql, {
          companyCode, division, projectId, documentId: id, folderId,
          action: 'UPLOAD', payload,
          detail: {
            filename, size_bytes: trueSize, declared_bytes: sizeBytes, po_id: poId,
            procurement_id: procurementId, po_line_id: poLineTargetId, cost_code_folder_id: costCodeFolderId,
            ...(already ? { completed_links: linksAdded } : {}),
          },
        });
      }

      if (already) {
        return res.status(200).json({
          already: true,
          document: {
            id, project_id: already.project_id || null, filename: already.filename,
            content_type: already.content_type, size_bytes: Number(already.size_bytes) || trueSize,
            note: already.note || null, uploaded_by: already.uploaded_by || null,
            uploaded_at: already.uploaded_at instanceof Date ? already.uploaded_at.toISOString() : already.uploaded_at,
            folder_ids: [...new Set([folderId, costCodeFolderId, ...extraFolderIds].filter(Boolean))],
            po_ids: poId ? [poId] : [],
            procurement_ids: procurementId ? [procurementId] : [],
            po_line_ids: poLineTargetId ? [poLineTargetId] : [],
          },
          costCodeFolderId,
        });
      }

      return res.status(201).json({
        document: {
          id, project_id: projectId, filename, content_type: contentType,
          size_bytes: trueSize, note: body.note || null,
          uploaded_by: payload.username || null, uploaded_at: new Date().toISOString(),
          folder_ids: [...new Set([folderId, costCodeFolderId, ...extraFolderIds].filter(Boolean))],
          po_ids: poId ? [poId] : [],
          procurement_ids: procurementId ? [procurementId] : [],
          po_line_ids: poLineTargetId ? [poLineTargetId] : [],
        },
        // The cost-code folder the file was compiled into, so the page can
        // say where else it went (null: the line has no cost code yet).
        costCodeFolderId,
      });
    }

    // ── PATCH — rename, re-file, link, unlink, restore ───────────────────
    if (req.method === 'PATCH') {
      const id = req.query.id ? String(req.query.id) : null;
      if (!id) return res.status(400).json({ error: 'id is required' });
      const body = req.body || {};

      const rows = await sql`
        SELECT * FROM project_documents
        WHERE id = ${id} AND company_code = ${companyCode} AND division = ${division}
      `;
      if (!rows.length) return res.status(404).json({ error: 'Document not found' });
      const doc = rows[0];
      let rehomed = null;   // set when a restore had to re-file the document

      // level2 may tidy up their own uploads; level3 and admin may touch any.
      const isOwn = doc.uploaded_by && doc.uploaded_by === payload.username;
      if (!caps.canManage && !(caps.canUpload && isOwn)) {
        return res.status(403).json({ error: 'You can only change your own uploads' });
      }

      // Detaching from a delivery line names the line by its link's own
      // target, "<poId>:<lineId>". Checked before anything below is written,
      // so a malformed one changes nothing at all.
      if (body.removePoLineId && !poLineDocs.parsePoLineTarget(String(body.removePoLineId))) {
        return res.status(400).json({ error: 'removePoLineId must be "<poId>:<lineId>"' });
      }

      if (body.filename !== undefined) {
        const filename = String(body.filename).trim();
        if (!filename) return res.status(400).json({ error: 'Filename cannot be empty' });
        // Renaming must not smuggle a file out of the extension allowlist.
        if (storage.mimeFor(filename) !== doc.content_type) {
          return res.status(400).json({ error: 'A rename cannot change the file type' });
        }
        await sql`UPDATE project_documents SET filename = ${filename}, updated_at = NOW() WHERE id = ${id}`;
        await audit(sql, { companyCode, division, projectId: doc.project_id, documentId: id, action: 'RENAME', payload, detail: { from: doc.filename, to: filename } });
      }

      if (body.note !== undefined) {
        await sql`UPDATE project_documents SET note = ${String(body.note).slice(0, 500)}, updated_at = NOW() WHERE id = ${id}`;
      }

      if (body.restore) {
        if (!caps.canDelete) return res.status(403).json({ error: 'Only an administrator can restore a document' });
        await sql`UPDATE project_documents SET deleted_at = NULL, deleted_by = NULL, purge_after = NULL WHERE id = ${id}`;

        // Drop links pointing at folders that no longer exist, so folder_ids
        // describes where the document actually is. A phantom id renders as a
        // stray "—" on the preview's Filed in line. This runs on EVERY restore,
        // not only the re-homing branch — a document that still has one good
        // folder can carry a dead link alongside it.
        await sql`
          DELETE FROM document_links
          WHERE document_id = ${id} AND link_type = 'folder'
            AND target_id NOT IN (SELECT id FROM project_folders)
        `;

        // A restored document must end up somewhere a person can reach. Count
        // only links whose folder still EXISTS — deleting a job hard-deletes
        // its folders and their links, and a folder can also be removed while
        // a document sits in the trash. Without this the row came back live,
        // filed nowhere, in a job no picker could select, and with deleted_at
        // cleared it was invisible to the trash view and to the purge sweep
        // too: unreachable and billed forever.
        const live = await sql`
          SELECT COUNT(*)::int AS n
          FROM   document_links l
          JOIN   project_folders f ON f.id = l.target_id
          WHERE  l.document_id = ${id}
            AND  l.link_type   = 'folder'
            AND  f.company_code = ${companyCode}
            AND  f.division     = ${division}
        `;
        if (!live[0].n) {
          const recoveredId = await ensureRecoveredFolder(sql, {
            companyCode, division, username: payload.username,
          });
          if (recoveredId) {
            // Into the division-level General area, because the job it belonged
            // to may no longer exist. The audit entry records where it came from.
            await sql`UPDATE project_documents SET project_id = NULL WHERE id = ${id}`;
            await sql`
              INSERT INTO document_links (document_id, company_code, link_type, target_id, created_by)
              VALUES (${id}, ${companyCode}, 'folder', ${recoveredId}, ${payload.username || null})
              ON CONFLICT DO NOTHING
            `;
            rehomed = { folder: 'Recovered', from_project: doc.project_id };
          }
        }

        await audit(sql, {
          companyCode, division, projectId: doc.project_id, documentId: id,
          action: 'RESTORE', payload,
          detail: rehomed ? { rehomed_to: 'General / Non-Job \u203a Recovered', from_project: doc.project_id } : undefined,
        });

        // Back under the cost code each of its Procurement lines is in NOW.
        // A line can be re-coded while the file sits in the bin \u2014 a Sub Code
        // picked on the sheet, the cost code renamed on the bid page \u2014 and the
        // re-file that follows a re-code (refileProcurementDocs) moves only
        // live files. Without this the file came back on the line, its
        // paperclip counting it under the new section, while that section's
        // folder never held it; and nothing would ever file it there later,
        // because the line's stored code already matched its live one.
        //
        // Adding is all this does. A cost-code folder the file is still in
        // from before is left alone: it may equally be the folder the person
        // picked when they uploaded it, and nothing here can tell the two
        // apart. Not for a file re-homed to the General area just above \u2014
        // it is no longer in the line's job.
        if (!rehomed && doc.project_id) {
          await refileOnRestore(sql, { companyCode, division, projectId: doc.project_id, documentId: id, payload });
        }
      }

      // Link changes. addFolderId / addPoId / addProcurementId file the
      // document somewhere new; the remove* ones only unfile it — destroying a
      // file is DELETE. removePoLineId takes the file off one delivery line
      // and nothing else: it stays on the order (its 'po' link), in the PO
      // subfolder and in the cost-code folder, as removePoId and
      // removeProcurementId leave theirs. removePoId takes it off the order
      // AND off every delivery of that order: a delivery's file is on its
      // order too, and one left on a delivery after its order let go of it
      // was still counted and listed there while the order's paperclip had
      // dropped it — and purchasing, who download through the order's link,
      // got "Document not found" for a file the delivery listed. There is no
      // addPoLineId (v1): a file reaches a line only by being uploaded from it.
      const links = [
        ['addFolderId',         'folder',      true],
        ['addPoId',             'po',          true],
        ['addProcurementId',    'procurement', true],
        ['removeFolderId',      'folder',      false],
        ['removePoId',          'po',          false],
        ['removeProcurementId', 'procurement', false],
        ['removePoLineId',      'po_line',     false],
      ];
      for (const [field, linkType, adding] of links) {
        if (!body[field]) continue;
        const targetId = String(body[field]);

        if (adding && linkType === 'folder') {
          const f = await sql`
            SELECT id FROM project_folders
            WHERE id = ${targetId} AND company_code = ${companyCode} AND division = ${division}
              AND COALESCE(project_id, '') = ${doc.project_id || ''}
          `;
          if (!f.length) return res.status(404).json({ error: 'Folder not found' });
        }

        // A Procurement line belongs to one job: only a document filed in that
        // same job may hang off it, and only while the line is on the sheet.
        if (adding && linkType === 'procurement') {
          if (!procDocs.isProcurementId(targetId)) {
            return res.status(400).json({ error: 'procurementId must be 1 to 64 letters, digits, - or _' });
          }
          const line = await findProcurementLine(sql, {
            companyCode, division, projectId: doc.project_id, procurementId: targetId,
          });
          if (!line) {
            return res.status(404).json({ error: PROCUREMENT_NOT_FOUND, detail: procurementNotFoundDetail(doc.project_id) });
          }
        }

        if (adding) {
          await sql`
            INSERT INTO document_links (document_id, company_code, link_type, target_id, created_by)
            VALUES (${id}, ${companyCode}, ${linkType}, ${targetId}, ${payload.username || null})
            ON CONFLICT DO NOTHING
          `;
          // Attaching to a PO after the fact files it in that PO's subfolder
          // too, so both routes to a link produce the same tree.
          if (linkType === 'po') {
            const poFolderId = await ensurePoFolder(sql, {
              companyCode, division, projectId: doc.project_id, poId: targetId,
              poNumber: body.poNumber, username: payload.username,
            });
            if (poFolderId) {
              await sql`
                INSERT INTO document_links (document_id, company_code, link_type, target_id, created_by)
                VALUES (${id}, ${companyCode}, 'folder', ${poFolderId}, ${payload.username || null})
                ON CONFLICT DO NOTHING
              `;
            }
          }
          // Attaching to a Procurement line after the fact files it in the
          // line's cost-code folder too, the same as attaching at upload.
          // Detaching (removeProcurementId) leaves that folder link alone, as
          // removePoId leaves the PO subfolder: the file was put there, and
          // taking it out of a folder is a separate, deliberate move.
          if (linkType === 'procurement') {
            const filed = await fileUnderCostCode(sql, {
              companyCode, division, projectId: doc.project_id, documentId: id, procurementId: targetId, payload,
            });
            if (filed && filed.linked) {
              await audit(sql, {
                companyCode, division, projectId: doc.project_id, documentId: id, folderId: filed.folderId,
                action: 'LINK', payload,
                detail: { link_type: 'folder', target_id: filed.folderId, via: 'procurement_cost_code', procurement_id: targetId },
              });
            }
          }
        } else {
          // Never leave a document unreachable. Unfiling its last folder would
          // strand it in the tree with no way back short of a SQL console.
          if (linkType === 'folder') {
            // Joins project_folders so a link pointing at a deleted folder
            // cannot satisfy the invariant. Counting bare link rows let a
            // dangling link stand in for a real home, and the document ended
            // up filed nowhere at all.
            const remaining = await sql`
              SELECT COUNT(*)::int AS n
              FROM   document_links l
              JOIN   project_folders f ON f.id = l.target_id
              WHERE  l.document_id = ${id}
                AND  l.link_type   = 'folder'
                AND  l.target_id  <> ${targetId}
                AND  f.company_code = ${companyCode}
                AND  f.division     = ${division}
            `;
            if (!remaining[0].n) {
              return res.status(400).json({ error: 'A document must stay in at least one folder. Move it instead, or delete it.' });
            }
          }
          await sql`
            DELETE FROM document_links
            WHERE document_id = ${id} AND link_type = ${linkType} AND target_id = ${targetId}
          `;
        }

        await audit(sql, {
          companyCode, division, projectId: doc.project_id, documentId: id,
          action: adding ? 'LINK' : 'UNLINK', payload,
          detail: { link_type: linkType, target_id: targetId },
        });

        // Off the order, off its deliveries. A line link is "<poId>:<lineId>"
        // and neither part can hold a colon, so the part before it IS the
        // order — an exact match, where a LIKE prefix would read the '_' an
        // id may carry as a wildcard. Folders are left alone, as above.
        if (!adding && linkType === 'po') {
          const gone = await sql`
            DELETE FROM document_links
            WHERE document_id  = ${id}
              AND company_code = ${companyCode}
              AND link_type    = 'po_line'
              AND split_part(target_id, ':', 1) = ${targetId}
            RETURNING target_id
          `;
          for (const g of gone) {
            await audit(sql, {
              companyCode, division, projectId: doc.project_id, documentId: id,
              action: 'UNLINK', payload,
              detail: { link_type: 'po_line', target_id: g.target_id, via: 'removePoId' },
            });
          }
        }
      }

      const back = await sql`
          SELECT
          d.id, d.project_id, d.filename, d.content_type, d.size_bytes, d.note,
          d.uploaded_by, d.uploaded_at, d.deleted_at,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'folder'), '[]'::jsonb) AS folder_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po'),     '[]'::jsonb) AS po_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'procurement'), '[]'::jsonb) AS procurement_ids,
          COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po_line'), '[]'::jsonb) AS po_line_ids
        FROM   project_documents d
        LEFT   JOIN document_links l ON l.document_id = d.id
        WHERE  d.id = ${id}
        GROUP  BY d.id
      `;
      return res.json({
        document: back.length ? documentOut(back[0]) : null,
        rehomed,
      });
    }

    // ── DELETE ───────────────────────────────────────────────────────────
    if (req.method === 'DELETE') {
      // Empty user folders. Fixed and cost-code folders are generated, so
      // removing one only means it comes back on the next load.
      if (req.query.folderId) {
        if (!caps.canManage) return res.status(403).json({ error: 'You do not have permission to delete folders' });
        const folderId = String(req.query.folderId);

        const f = await sql`
          SELECT * FROM project_folders
          WHERE id = ${folderId} AND company_code = ${companyCode} AND division = ${division}
        `;
        if (!f.length) return res.status(404).json({ error: 'Folder not found' });
        if (f[0].kind !== 'user') {
          return res.status(400).json({ error: 'Standard and cost-code folders cannot be deleted' });
        }

        // Counts documents in the 30-day trash as well as live ones.
        // Skipping them let a folder holding only deleted files be removed,
        // and document_links.target_id has no foreign key to cascade — so the
        // link survived pointing at nothing, and restoring the document put it
        // back into a folder that no longer existed. It was then reachable
        // only by search, with no UI able to re-file it.
        const held = await sql`
          SELECT COUNT(*)::int AS n FROM document_links l
          JOIN project_documents d ON d.id = l.document_id
          WHERE l.link_type = 'folder' AND l.target_id = ${folderId}
        `;
        if (held[0].n) {
          return res.status(400).json({
            error: 'That folder still holds documents, including any waiting in the deleted bin.',
          });
        }

        const kids = await sql`SELECT COUNT(*)::int AS n FROM project_folders WHERE parent_id = ${folderId}`;
        if (kids[0].n) return res.status(400).json({ error: 'That folder still holds subfolders' });

        await sql`DELETE FROM project_folders WHERE id = ${folderId}`;
        await audit(sql, { companyCode, division, projectId, folderId, action: 'FOLDER_DELETE', payload, detail: { name: f[0].name } });
        return res.json({ ok: true });
      }

      // Whole-job cleanup, called when a project is deleted. Without it the
      // documents survived with deleted_at NULL, so the purge sweep — which
      // only selects soft-deleted rows — could never reach them, and no UI
      // could select the job again to find them. Rows and stored objects were
      // unreachable and billed forever.
      if (req.query.project) {
        if (!projectId) return res.status(400).json({ error: 'projectId is required' });
        // Not for a job page that is out of date (api/lib/page-rev.js): it
        // cannot delete the job, so the job's documents stay with it.
        if (!isCurrentPage(req, payload, division)) return refuseOldPage(res, req, payload, `a delete of the documents of job ${projectId}`);
        // Same bar as deleting the project itself (admin or level3), and it is
        // a soft delete, so everything stays recoverable for 30 days.
        if (!caps.canManage) {
          return res.status(403).json({ error: 'You do not have permission to delete this job\u2019s documents' });
        }

        const hit = await sql`
          UPDATE project_documents
          SET    deleted_at  = NOW(),
                 deleted_by  = ${payload.username || null},
                 purge_after = NOW() + make_interval(days => ${TRASH_WINDOW_DAYS})
          WHERE  company_code = ${companyCode} AND division = ${division}
            AND  COALESCE(project_id, '') = ${projectId}
            AND  deleted_at IS NULL
          RETURNING id
        `;
        // Folders go now: they carry no bytes, and leaving them would resurrect
        // an empty tree for a job that no longer exists. document_links to them
        // go too, so a restore lands via the trash view rather than a dead tree.
        await sql`
          DELETE FROM document_links
          WHERE link_type = 'folder'
            AND target_id IN (
              SELECT id FROM project_folders
              WHERE company_code = ${companyCode} AND division = ${division}
                AND COALESCE(project_id, '') = ${projectId}
            )
        `;
        await sql`
          DELETE FROM project_folders
          WHERE company_code = ${companyCode} AND division = ${division}
            AND COALESCE(project_id, '') = ${projectId}
        `;
        await audit(sql, {
          companyCode, division, projectId, action: 'DELETE', payload,
          detail: { reason: 'project deleted', documents: hit.length, recoverable_days: TRASH_WINDOW_DAYS },
        });
        return res.json({ ok: true, documents: hit.length, recoverableDays: TRASH_WINDOW_DAYS });
      }

      const id = req.query.id ? String(req.query.id) : null;
      if (!id) return res.status(400).json({ error: 'id is required' });
      if (!caps.canDelete) {
        // Not an administrator: only the uploader's own trash within
        // OWN_TRASH_HOURS of uploading, and only at a level that may upload
        // here now (caps is read from the account as it is now).
        if (!caps.canUpload) {
          return res.status(403).json({ error: 'Only an administrator can delete a document', reason: 'level' });
        }
        return trashOwnUpload(sql, res, { id, companyCode, division, payload });
      }

      const rows = await sql`
        SELECT * FROM project_documents
        WHERE id = ${id} AND company_code = ${companyCode} AND division = ${division}
      `;
      if (!rows.length) return res.status(404).json({ error: 'Document not found' });

      // Soft delete. The stored object survives until the purge sweep, so a
      // contract deleted by mistake is recoverable for 30 days.
      await sql`
        UPDATE project_documents
        SET    deleted_at  = NOW(),
               deleted_by  = ${payload.username || null},
               purge_after = NOW() + make_interval(days => ${TRASH_WINDOW_DAYS})
        WHERE  id = ${id}
      `;
      await audit(sql, {
        companyCode, division, projectId: rows[0].project_id, documentId: id,
        action: 'DELETE', payload,
        detail: { filename: rows[0].filename, recoverable_days: TRASH_WINDOW_DAYS },
      });
      return res.json({ ok: true, recoverableDays: TRASH_WINDOW_DAYS });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[documents]', err);
    return res.status(500).json({ error: 'Database error', detail: err.message });
  }
};

module.exports.FIXED_FOLDERS   = FIXED_FOLDERS;
module.exports.GENERAL_FOLDERS = GENERAL_FOLDERS;
module.exports.PO_ROOT         = PO_ROOT;
module.exports._capabilities   = capabilities;   // re-exported for the tests
