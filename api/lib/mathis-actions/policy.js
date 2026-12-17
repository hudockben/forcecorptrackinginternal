'use strict';
/**
 * Who may propose and confirm which change (PLAN 1.5, 3 "policy.js").
 *
 * Every answer comes from the auth helper the page's own handler calls
 * (poCapabilities, api/lib/auth.js), so the policy can only refuse MORE than
 * the handler, never less: canUpload for a create, an edit, a delivery and a
 * delivery restore; canManage for an order delete and an order restore
 * (owner decision 1: PO delete and order restore at level 3+). The page's own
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
 *     target canEdit, the same poCapabilities canUpload).
 *
 * Tiers, for the card allow-lists: 'platform', 'admin', 'level3', 'level2',
 * 'level1', 'sales', or 'none'. A purchasing user acting in a job division
 * gets the tier poCapabilities derives for them there.
 */

const auth = require('../auth');
const ctx = require('../mathis-context');

const PO_STORABLE = auth.PO_SOURCE_DIVISIONS.concat([auth.PO_GENERAL_DIVISION]);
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
  'po.delete':            'canManage',
  'po.restore':           'canManage',
};

function caps(authz, division) {
  return auth.poCapabilities(authz, division);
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
    return {
      ok: false,
      reason: need === 'canManage'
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
  }
  return { ok: true };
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
  return DIVISION_LABEL[d] || String(d || '');
}

module.exports = {
  PO_STORABLE, STATUSES, MAX_EDIT_MARKS, NEED, DIVISION_LABEL,
  caps, tierFor, writableDivisions, readableDivisions, seesVendors, seesProcurement,
  allowed, statusValue, divisionLabel,
};
