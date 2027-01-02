'use strict';
/**
 * Who may propose and confirm which change (PLAN 1.5, 3 "policy.js").
 *
 * Every answer comes from the auth helper the page's own handler calls
 * (poCapabilities, api/lib/auth.js), so the policy can only refuse MORE than
 * the handler, never less: canUpload for a create, an edit, a delivery and a
 * delivery restore; canDeleteOrder for an order delete and an order restore
 * (owner decision 1: PO delete and order restore at level 3+; the owner's
 * call of 2026-12-30: level 3 or admin in the order's own division, never
 * through central purchasing, whose level 3 and admin keep General orders'). The page's own
 * matrix (purchase-orders.html capsFor) mirrors the same helper; a unit test
 * checks the policy against both.
 *
 * The rules the server does not check but the page does are added here:
 *   - status is one of pending, approved, closed (purchase-orders.html);
 *   - a split a delivery is still on cannot be removed, and the edit stays
 *     within the handler's 50 edited-field marks;
 *   - a delivery divided across jobs keeps its quantity (the parts sum to it);
 *   - a Daily Tracking delivery is not deleted from the order (its row's PO #
 *     is cleared on the job page instead) and does not change job;
 *   - a move is offered only into a list the page would offer (capsFor
 *     target canEdit, the same poCapabilities canUpload); into General, out
 *     of a division, only with canDeleteOrder there; into another division,
 *     out of a division, only with canMoveOut there (the login's own role at
 *     level 2 and up: central purchasing needs level 3 or admin there). The
 *     handler checks both too, and the page offers only those moves.
 *
 * Tiers, for the card allow-lists: 'platform', 'admin', 'level3', 'level2',
 * 'level1', 'sales', or 'none'. A purchasing user acting in a job division
 * gets the tier poCapabilities derives for them there.
 */

const auth = require('../auth');
const ctx = require('../mathis-context');

const PO_STORABLE = auth.PO_SOURCE_DIVISIONS.concat([auth.PO_GENERAL_DIVISION]);
const FILE_KINDS = ['po.attach', 'po.delivery.attach', 'docs.file', 'po.attach.unlink', 'docs.trash', 'safety.document.post'];
const STATUSES = ['pending', 'approved', 'closed'];
const MAX_EDIT_MARKS = 50;

const DIVISION_LABEL = {
  turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio',
  quarry: 'Quarry', purchase_orders: 'General',
};

/** What each kind needs, in poCapabilities terms. */
const NEED = {
  'po.create':            'canUpload',
  'po.create.from_daily': 'canUpload',
  'po.edit':              'canUpload',
  'po.delivery':          'canUpload',
  'po.move':              'canUpload',
  'po.delivery.delete':   'canUpload',
  'po.delivery.restore':  'canUpload',
  'po.delete':            'canDeleteOrder',
  'po.restore':           'canDeleteOrder',
};

function caps(authz, division) {
  return auth.poCapabilities(authz, division);
}

// ── Filing (PR 1F) ──────────────────────────────────────────────────────────
// Exactly the vault handlers' gates (api/documents.js, api/document-upload-url.js):
// a login's own role in the division at level 2 or up; or, for a file on an
// order, central purchasing's carve-out — reached only when the own role
// cannot upload, for an order really in the division's list (the resolver's
// read), at purchasing's own upload level. The handlers check it all again at
// the confirm, as the login.

// The four divisions whose job pages have a Documents tab (D2 (a)).
const DOCS_DIVISIONS = auth.PO_JOB_DIVISIONS.slice();
const FIELD_NO_LIBRARY = 'Field accounts have no Mathis library, so there is nothing to file from here.';

/** May this login upload in this division with its own role (level 2, level 3, admin)? */
function ownUpload(authz, division) {
  return Boolean(authz) && auth.hasDivisionAccess(authz, division) && auth.capabilities(authz, division).canUpload;
}

/** Would the purchasing carve-out let this login attach to an order of this division? */
function carveUpload(authz, division) {
  return Boolean(authz) && !ownUpload(authz, division) && auth.canAccessPODivision(authz, division)
    && auth.poCapabilities(authz, division).canUpload;
}

/** The PO divisions this login may attach files in, by either gate. */
function attachDivisions(authz) {
  return PO_STORABLE.filter(d => ownUpload(authz, d) || carveUpload(authz, d));
}

/** The Documents divisions this login may file into (its own role only: the carve-out never reaches a job folder). */
function docsDivisions(authz) {
  return DOCS_DIVISIONS.filter(d => ownUpload(authz, d));
}

/**
 * Can this login move a file it filed here to the trash itself? An
 * administrator of the division, or (D1) the uploader within 24 hours — any
 * login whose own role here uploads. Never purchasing through the carve-out.
 */
function canTrashOwn(authz, division) {
  return ownUpload(authz, division);
}

/**
 * The file kinds: { ok, reason, via } ('own' or 'purchasing').
 *   opts.inList  false when the order was not found in the division's list
 *   opts.own     for docs.trash and po.attach.unlink: the file is this login's upload
 *   opts.recent  for docs.trash: uploaded under 24 hours ago
 */
function fileAllowed(authz, kind, division, opts) {
  const o = opts || {};
  if (!authz) return { ok: false, reason: 'Your access could not be verified.' };
  const label = divisionLabel(division);
  if (kind === 'docs.file') {
    if (!DOCS_DIVISIONS.includes(division)) {
      // General orders live with central purchasing, which has no Documents tab.
      const place = division === auth.PO_GENERAL_DIVISION ? 'Central purchasing' : label;
      return { ok: false, reason: PO_STORABLE.includes(division)
        ? `${place} has no Documents tab. A file for a ${label} order can go on the order's paperclip: say which order.`
        : 'That division has no Documents tab. Documents are kept for Turf, Paving, Kiewit Pinetree and Kiewit Mansio.' };
    }
    if (!auth.hasDivisionAccess(authz, division)) {
      return { ok: false, reason: auth.canAccessPODivision(authz, division)
        ? `Central purchasing can attach files to ${label} orders, not add them to ${label} Documents. Say which order it goes on.`
        : 'You do not have access to that division.' };
    }
    if (!ownUpload(authz, division)) return { ok: false, reason: `Adding files to Documents takes level 2 or above in ${label}.` };
    return { ok: true, via: 'own' };
  }
  if (kind === 'po.attach' || kind === 'po.delivery.attach') {
    if (!PO_STORABLE.includes(division)) return { ok: false, reason: 'Purchase orders cannot be filed under that division.' };
    if (ownUpload(authz, division)) return { ok: true, via: 'own' };
    if (carveUpload(authz, division) && o.inList !== false) return { ok: true, via: 'purchasing' };
    if (!auth.hasDivisionAccess(authz, division) && !auth.canAccessPODivision(authz, division)) {
      return { ok: false, reason: 'You do not have access to that division\'s purchase orders.' };
    }
    return { ok: false, reason: `Attaching files takes level 2 or above in ${label}. You can open the order's files from its paperclip.` };
  }
  if (kind === 'po.attach.unlink') {
    // The page's Remove (PATCH removePoId): the uploader at level 2 and up,
    // or level 3 and up. Never the carve-out (it has no PATCH).
    if (!auth.hasDivisionAccess(authz, division)) return { ok: false, reason: `Purchasing cannot remove files. A ${label} level 3 can take it off the order.` };
    const c = auth.capabilities(authz, division);
    if (c.canManage || (c.canUpload && o.own)) return { ok: true, via: 'own' };
    return { ok: false, reason: `Taking a file off an order takes its uploader, or level 3 or above in ${label}.` };
  }
  if (kind === 'docs.trash') {
    if (!auth.hasDivisionAccess(authz, division)) return { ok: false, reason: `Purchasing cannot remove files. A ${label} administrator can.` };
    const c = auth.capabilities(authz, division);
    if (c.canDelete) return { ok: true, via: 'own' };
    if (c.canUpload && o.own && o.recent !== false) return { ok: true, via: 'own' };
    return { ok: false, reason: o.own
      ? 'Your own upload can be moved to the trash for 24 hours after it was filed, and that time is up. An administrator can still remove it.'
      : 'Only an administrator, or its uploader within 24 hours, can move a file to the trash.' };
  }
  if (kind === 'safety.document.post') {
    // docs8 B: the Safety Center's own rule (api/safety-documents.js POST),
    // in its own words: a supervisor (its admin, or level 3 by a safety grant).
    if (division !== 'safety') return { ok: false, reason: 'A safety document is posted to the Safety Center.' };
    if (!require('../safety').safetyCapabilities(authz).canManage) return { ok: false, reason: 'Only a safety supervisor can post a document' };
    return { ok: true, via: 'own' };
  }
  return { ok: false, reason: 'Mathis cannot make that kind of change.' };
}

/** The card tier of this login in this division, right now. */
function tierFor(authz, division) {
  if (!authz) return 'none';
  if (authz.isPlatformAdmin) return 'platform';
  if (!auth.canAccessPODivision(authz, division)) return 'none';
  const c = caps(authz, division);
  if (c.level === 'no_access') return 'none';
  if (!c.canUpload && auth.hasDivisionAccess(authz, division) && auth.isSalesIn(authz, division)) return 'sales';
  if (c.canManage) {
    // A division admin is an admin of the division itself (levelFor), the
    // reader of that division's change log.
    return auth.hasDivisionAccess(authz, division) && auth.levelFor(authz, division) === 'admin' ? 'admin' : 'level3';
  }
  return c.canUpload ? 'level2' : 'level1';
}

/** The PO divisions this login may write, in the page's order. */
function writableDivisions(authz) {
  return auth.poDivisionsFor(authz).filter(d => PO_STORABLE.includes(d) && caps(authz, d).canUpload);
}

/** The PO divisions this login may read. */
function readableDivisions(authz) {
  return auth.poDivisionsFor(authz).filter(d => PO_STORABLE.includes(d));
}

/** May this login be shown the supplier list (vendor names to pick from)? Level 3 and up. */
function seesVendors(authz, division) {
  return ['platform', 'admin', 'level3'].includes(tierFor(authz, division));
}

/**
 * Does this login see Daily Tracking money in this division (a row's rate,
 * machine price, unit cost, material cost)? As GET /api/daily-rows sends it:
 * level 3 and up in the division itself (auth.mayPriceBid asks for access to
 * the division first), and a platform admin. Never through purchasing.
 */
function seesDailyMoney(authz, division) {
  return Boolean(authz) && auth.mayPriceBid(authz, division);
}

/** Does this login see Procurement in this division (Turf level 1 and up; level 3 and up elsewhere)? */
function seesProcurement(authz, division) {
  if (!auth.PO_JOB_DIVISIONS.includes(division)) return false;
  if (authz && authz.isPlatformAdmin) return true;
  if (!auth.hasDivisionAccess(authz, division)) return false;
  return ctx.tabVisible(authz, division, ['procurement']);
}

/**
 * May this login make this kind of change in this division? { ok, reason }.
 * opts.target: the division a move goes to.
 */
function allowed(authz, kind, division, opts) {
  if (COMPOSITE_PARTS[kind]) return compositeAllowed(authz, kind, division, opts);
  if (FILE_KINDS.includes(kind)) return fileAllowed(authz, kind, division, opts);
  const need = NEED[kind];
  if (!need) return { ok: false, reason: 'Mathis cannot make that kind of change.' };
  if (!authz) return { ok: false, reason: 'Your access could not be verified.' };
  if (!PO_STORABLE.includes(division)) return { ok: false, reason: 'Purchase orders cannot be filed under that division.' };
  if (kind === 'po.create.from_daily' && !auth.PO_JOB_DIVISIONS.includes(division)) {
    return { ok: false, reason: 'Only a job division\'s Daily Tracking rows can start a purchase order.' };
  }
  if (!auth.canAccessPODivision(authz, division)) return { ok: false, reason: 'You do not have access to that division\'s purchase orders.' };
  // The job page's "Create PO-0043" reads the job's Daily Tracking rows, which
  // only the division's own people see: purchasing's reach into a division's
  // orders does not extend to them.
  if (kind === 'po.create.from_daily'
      && !(auth.hasDivisionAccess(authz, division) && auth.capabilities(authz, division).canUpload)) {
    return { ok: false, reason: 'Starting a purchase order from Daily Tracking rows takes level 2 or above in that division itself.' };
  }
  const c = caps(authz, division);
  if (!c[need]) {
    // Central purchasing changes a division's orders (canManage) but deletes
    // and restores none of them: said so, with the level that does.
    const central = need === 'canDeleteOrder' && c.canManage;
    const label = divisionLabel(division);
    return {
      ok: false,
      // Marked, so an Undo refused for this reason says it rather than
      // "your level" (centralUndoNote, below).
      ...(central ? { central: true } : {}),
      reason: central
        ? (kind === 'po.restore'
          ? `Central purchasing does not restore ${label} orders: restoring one takes level 3 or admin in ${label} itself.`
          : `Central purchasing does not delete ${label} orders: deleting one takes level 3 or admin in ${label} itself.`)
        : need === 'canDeleteOrder'
          ? (kind === 'po.restore'
            ? 'Restoring a purchase order takes level 3 or above in that division.'
            : 'Deleting a purchase order takes level 3 or above in that division.')
          : 'Your level does not allow changing purchase orders in that division.',
    };
  }
  if (kind === 'po.move') {
    const target = opts && opts.target;
    if (!target || !PO_STORABLE.includes(target)) return { ok: false, reason: 'Purchase orders cannot be moved to that division.' };
    if (target === division) return { ok: false, reason: 'The order is already in that division.' };
    if (!auth.canAccessPODivision(authz, target) || !caps(authz, target).canUpload) {
      return { ok: false, reason: 'Your level does not allow adding purchase orders to that division.' };
    }
    // Out of a division into General: that takes the order off the division's
    // list, its job cost rows with it, into purchasing's own, whose level 3
    // and admin delete there. So it takes what deleting it in the division
    // takes (canDeleteOrder), as the handler asks (api/purchase-orders.js
    // POST): the owner's call (2027-01-01), central purchasing cannot take a
    // division's order away. Moves between divisions, and out of General,
    // are as above.
    if (target === auth.PO_GENERAL_DIVISION && division !== auth.PO_GENERAL_DIVISION && !c.canDeleteOrder) {
      const label = divisionLabel(division);
      return {
        ok: false,
        reason: c.canManage
          ? `Central purchasing does not move ${label} orders to General: moving one there takes level 3 or admin in ${label} itself.`
          : `Moving a ${label} order to General takes level 3 or admin in ${label} itself.`,
      };
    }
    // Out of a division into ANOTHER division: that takes the order off the
    // division's list the same way, into one whose level 3 and admin delete
    // it. A login reaching the division's orders only through Purchasing
    // (central purchasing, any Purchasing level) needs level 3 or admin in it
    // itself; one whose own role there changes orders moves them as before
    // (canMoveOut, as the handler asks). The owner's call (2027-01-01). Out
    // of General, as above.
    if (target !== auth.PO_GENERAL_DIVISION && division !== auth.PO_GENERAL_DIVISION && !c.canMoveOut) {
      const label = divisionLabel(division);
      const dest = divisionLabel(target);
      return {
        ok: false,
        reason: c.canManage
          ? `Central purchasing does not move ${label} orders to ${dest}: moving one out of ${label} takes level 3 or admin in ${label} itself.`
          : `Moving a ${label} order to ${dest} takes level 3 or admin in ${label} itself.`,
      };
    }
  }
  return { ok: true };
}

/**
 * What a move card, its done result and an Undo asked of it say about the
 * Undo a move does not have. An order moved into a division the reader
 * reaches only through Purchasing cannot be moved out of it again by them
 * (allowed, above: that takes level 3 or admin in the division it leaves),
 * nor can a General order moved into a division the reader may not delete in
 * be moved back to General by them; they are told so, not that moving it
 * back is just a new move.
 */
function moveNoUndoNote(authz, from, target) {
  if (target && target !== auth.PO_GENERAL_DIVISION && PO_STORABLE.includes(target)) {
    const c = authz ? caps(authz, target) : null;
    if (!(c && c.canMoveOut)) {
      return `No Undo for a move, and moving it out of ${divisionLabel(target)} takes level 3 or admin in ${divisionLabel(target)}.`;
    }
    if (from === auth.PO_GENERAL_DIVISION && !c.canDeleteOrder) {
      return `No Undo for a move, and moving it back to General takes level 3 or admin in ${divisionLabel(target)}.`;
    }
  }
  return 'No Undo for a move. Moving it back is a new move.';
}

/**
 * The note (or refusal) for an Undo whose inverse — an order delete or
 * restore — was refused because the reader is central purchasing on that
 * division's order: the policy's own sentence, which names the division and
 * who does delete there. Null for any other refusal, which keeps its caller's
 * own words ("Undo is not available at your level…", right for a level 2).
 */
function centralUndoNote(refusal) {
  return refusal && refusal.ok === false && refusal.central && refusal.reason
    ? `Undo is not offered. ${refusal.reason}`
    : null;
}

// Lane G: a card that makes an order (or a delivery) and attaches its file
// needs both halves: the order's own rule (NEED, never skipped) and the
// file's (fileAllowed), on the roles read for this request.
const COMPOSITE_PARTS = {
  'po.create.files': ['po.create', 'po.attach'],
  'po.delivery.files': ['po.delivery', 'po.delivery.attach'],
};

/** May this login make the order (or delivery) and attach its file? { ok, reason, via }. */
function compositeAllowed(authz, kind, division, opts) {
  const parts = COMPOSITE_PARTS[kind];
  if (!parts) return { ok: false, reason: 'Mathis cannot make that kind of change.' };
  const order = allowed(authz, parts[0], division, opts);
  if (!order.ok) return order;
  const file = fileAllowed(authz, parts[1], division, opts);
  if (!file.ok) return file;
  return { ok: true, via: file.via };
}

/** A status as the page stores it, or null when the page has no such status. */
function statusValue(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (STATUSES.includes(s)) return s;
  if (s === 'approve') return 'approved';
  if (s === 'close') return 'closed';
  return null;
}

function divisionLabel(d) {
  if (d === 'company') return 'the company';
  // The office records' own divisions (PR 3, G3).
  if (d === 'safety') return 'the Safety Center';
  if (d === 'scheduler') return 'the Scheduler';
  // One's own timesheet entries, and payroll's paths on everyone's (G4).
  if (d === 'timesheet') return 'the Timesheet';
  if (d === 'payroll') return 'Payroll';
  // Fuel, the fuel office, a driver's own page and Quarry Sales (G5).
  if (d === 'fuel') return 'Fuel Submissions';
  if (d === 'fuel_admin') return 'Fuel Admin';
  if (d === 'driver') return 'the driver page';
  if (d === 'quarry_sales') return 'Quarry Sales';
  // A file in one's own Mathis library (docs8 B): no division's.
  if (d === 'library') return 'your Mathis library';
  return DIVISION_LABEL[d] || String(d || '');
}

// ── Row kinds (PR 3, ./kinds) ────────────────────────────────────────────────
// Beside the PO helpers above, which stay as they are.

/** A company admin: api/lib/company-admin.js isCompanyAdmin (users.role admin, or a platform admin). */
function companyAdmin(authz) {
  return Boolean(authz) && (authz.role === 'admin' || Boolean(authz.isPlatformAdmin));
}

/**
 * This login's level in a division, or null when it holds no role there.
 * levelFor falls back to users.role, so every row-kind policy reads the level
 * only through this: hasDivisionAccess first.
 */
function levelIn(authz, division) {
  if (!authz || !division) return null;
  if (!auth.hasDivisionAccess(authz, division)) return null;
  return auth.levelFor(authz, division);
}

const ROW_TIERS = ['sales', 'level1', 'level2', 'level3', 'admin'];

/** A row kind's card tier: 'platform', the level (sales, level1, level2, level3, admin), or 'none'. */
function rowTier(authz, division) {
  if (!authz) return 'none';
  if (authz.isPlatformAdmin) return 'platform';
  if (division === 'company') return companyAdmin(authz) ? 'admin' : 'none';
  const l = levelIn(authz, division);
  return ROW_TIERS.includes(l) ? l : 'none';
}

module.exports = {
  PO_STORABLE, STATUSES, MAX_EDIT_MARKS, NEED, DIVISION_LABEL,
  caps, tierFor, writableDivisions, readableDivisions, seesVendors, seesDailyMoney, seesProcurement,
  allowed, centralUndoNote, moveNoUndoNote, statusValue, divisionLabel,
  COMPOSITE_PARTS, compositeAllowed,
  DOCS_DIVISIONS, FIELD_NO_LIBRARY, FILE_KINDS, ownUpload, carveUpload, attachDivisions, docsDivisions, canTrashOwn, fileAllowed,
  companyAdmin, levelIn, rowTier,
};
