'use strict';
const jwt = require('jsonwebtoken');

// Canonical division list. MUST match the divisions exposed in divisions.html
// and the values stored in users.division_roles.
// 'timesheet' (field-employee entry) and 'payroll' (admin review) are
// permission-only keys — they have no division-scoped data tables of their
// own. Field users typically have ONLY timesheet:level1 and nothing else.
// 'fuel' (field fuel submissions) and 'fuel_admin' (office review of them)
// are the same shape: a submit side and a review side of one queue.
// 'driver' is the same again — the field side of trucking. A driver sees the
// hauls the Scheduler gave them and reports back against them; the review side
// is the trucking division's own Scheduler tab, so there is no second key.
// 'quarry_sales' is the field side of the quarry. The scale house submits one
// form per load and it posts straight into the quarry division's own Sales
// Tracking tab, so — like driver — there is no second key for the review side.
// 'purchase_orders' is central purchasing. It writes purchase orders into the
// job divisions rather than holding a job ledger of its own: a PO raised there
// against paving is stored in paving's own PO list, so it shows up in that
// division's Purchase Orders tab and costs its project exactly as one entered
// there would. Its own key holds only the general (non-job) orders.
// 'safety' is the Safety Center: the weekly tailgate form the safety
// supervisor posts and the crew signs. It is ONE key rather than the two-sided
// shape fuel and timesheet use, because the two sides of it are not two
// queues — they are two LEVELS of the same screen. level1 opens the document
// and signs it; level3 and admin post documents and read the sign-off report.
const ALL_DIVISIONS = ['turf', 'dust', 'paving', 'kiewit', 'mansio', 'trucking', 'quarry', 'intercompany', 'executive', 'scheduler', 'timesheet', 'payroll', 'fuel', 'fuel_admin', 'driver', 'quarry_sales', 'purchase_orders', 'safety'];

// Divisions reached ONLY through an explicit, non-no_access entry in
// users.division_roles — never through the legacy users.divisions list or the
// company's allowed_divisions. Each is somebody's personal queue or a grant
// that means something by itself: for safety the grant IS the sign-off roster,
// so an implicit one would put every login in the company on it.
const RESTRICTED_DIVISIONS = new Set(['timesheet', 'payroll', 'fuel', 'fuel_admin', 'driver', 'quarry_sales', 'safety']);

// The divisions central purchasing raises orders against. A PO tied to one
// of these lives in THAT division's purchase-order list — there is no second
// copy to reconcile, which is what makes "shows up in the division's own tab"
// true by construction rather than by a sync job.
const PO_SOURCE_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio', 'quarry'];

// The source divisions that keep a JOB ledger an order can be charged to.
// Quarry is a source division without one: it has no projects and no bid
// items, so an order filed there carries no job and no cost rows — and
// daily_tracking's CHECK does not admit it, so one that tried would 500.
const PO_JOB_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];

// Where a general (non-job) purchase order is filed. Orders with no division
// belong to no job ledger, so they stay in purchasing's own list.
const PO_GENERAL_DIVISION = 'purchase_orders';

// Keys that are intentionally shared across every division within a company
// (any logged-in user may read/write them regardless of their division roles).
// Examples: presence/heartbeat is a company-wide "who's online" feed.
const SHARED_KEY_PREFIXES = [
  'fct_presence',
];

// Cross-division keys: blobs that aggregate data from multiple source
// divisions, so anyone with access to any of those source divisions (or to
// intercompany itself) must be able to read and write them. The canonical
// example is intercompany billing — Trucking and Dust Control send their
// rows to the IC list from their own pages (trucking.html, dust.html), and
// that has to write to it. Without this carve-out the PUT 403s and the entry
// is silently dropped, leaving the IC sent badge in memory only.
const CROSS_DIVISION_KEYS = new Set([
  'fct_intercompany_billing_entries',
  'fct_intercompany_companies',
  // Entries an intercompany user deleted. The source divisions must READ this
  // to know not to recreate a removed row — without the carve-out their GET
  // 403s, the list reads as empty, and every deletion is silently undone on
  // the next sync, which is exactly the behaviour it exists to prevent.
  'fct_intercompany_removed_entries',
]);
// Who sends to them, and Intercompany, which bills from them. Not Paving: no
// Paving page reads or writes any of the three, and the grant let every
// Paving login, sales included, read the whole billing list (each haul's
// fee and total, Dust Control's amounts) and save over it.
const CROSS_DIVISION_CONTRIBUTORS = ['trucking', 'dust', 'intercompany'];

function isCrossDivisionKey(key) {
  return Boolean(key) && CROSS_DIVISION_KEYS.has(key);
}

// Quarry blobs that an intercompany user may READ (GET only) even without a
// quarry role. The IC Quarry sub-tab auto-pulls both — daily and crushing
// labor hours roll into each location's intercompany total — so both must be
// readable, but neither is writable through this escape hatch.
const IC_QUARRY_READONLY_KEYS = new Set(['fct_quarry_daily', 'fct_quarry_crushing']);

/**
 * True when `key` is a quarry blob the caller may read solely by virtue of
 * intercompany access (GET only). Returns false for writes and for callers
 * without intercompany access — normal division checks still apply to those.
 */
function isIcQuarryReadOnlyGet(key, payload, method) {
  return method === 'GET'
    && IC_QUARRY_READONLY_KEYS.has(key)
    && hasDivisionAccess(payload, 'intercompany');
}

// Blob-key prefix → division mapping. Used by api/data/[key].js to verify
// the caller has access to a division before reading or writing its blob.
// Order matters: most-specific prefix wins.
const KEY_PREFIX_DIVISION = [
  ['fct_paving_',       'paving'],
  ['fct_kiewit_',       'kiewit'],
  ['fct_mansio_',       'mansio'],
  ['fct_trucking',      'trucking'],
  ['fct_truck_division','trucking'],
  ['fct_quarry_',       'quarry'],
  ['fct_intercompany',  'intercompany'],
  ['fct_scheduler',     'scheduler'],
  ['dust_',             'dust'],
];

/**
 * Resolve the division a blob key belongs to. Returns null if the key is
 * shared (turf-default) — callers should treat null as "turf".
 */
function divisionForKey(key) {
  if (!key) return null;
  for (const [prefix, division] of KEY_PREFIX_DIVISION) {
    if (key.startsWith(prefix)) return division;
  }
  return null;
}

/**
 * True for keys that any authenticated user of the company may access,
 * regardless of their division roles (e.g. presence / heartbeat).
 */
function isSharedKey(key) {
  if (!key) return false;
  return SHARED_KEY_PREFIXES.some(p => key.startsWith(p));
}

/**
 * What signing in would put in the token for this users row: the per-division
 * role map, the account-wide role (the TURF role, which tracker.html reads as
 * `role`), the divisions the account can open, and the platform-admin flag.
 *
 * The one copy of that rule. login.js signs it, /api/auth/verify reports it,
 * and requireAuth lays it over every request — so what a device may do cannot
 * depend on when it last signed in.
 *
 * `row` carries users.role, divisions, division_roles and is_platform_admin,
 * and the company's allowed_divisions.
 *
 * A sales value stored for a division outside Turf and Paving is read here as
 * no access there (salesOnlyWhereSold, below), so every check made on the map
 * agrees.
 */
function accessFromRow(row) {
  const isPlatformAdmin = Boolean(row && row.is_platform_admin);
  const stored = row && row.division_roles && typeof row.division_roles === 'object'
    ? row.division_roles
    : null;
  // The sales level exists only in Turf and Paving. No screen gives it
  // anywhere else and api/company/users.js refuses to store it anywhere else,
  // so one there was set on the account by hand; the owner's call (2026-12-20)
  // is that it counts as no access in that division. A platform admin's map
  // is left as stored: it already reaches every division, and the Safety
  // Center reads an explicit safety value as narrowing one.
  const divisionRoles = stored && !isPlatformAdmin ? salesOnlyWhereSold(stored) : stored;

  // users.role for an account with no per-division map; otherwise the turf
  // role, for tracker.html. A platform admin keeps users.role.
  let role = (row && row.role) || 'level1';
  if (!isPlatformAdmin && divisionRoles && divisionRoles.turf && divisionRoles.turf !== 'no_access') {
    role = divisionRoles.turf;
  }

  let allowedDivisions;
  if (isPlatformAdmin) {
    allowedDivisions = ALL_DIVISIONS.slice();
  } else if (divisionRoles) {
    allowedDivisions = Object.entries(divisionRoles)
      .filter(([, v]) => v && v !== 'no_access')
      .map(([k]) => k);
  } else {
    // Legacy account: its own list, else the company's, else turf — never a
    // restricted division, which only an explicit role map can grant.
    const own     = Array.isArray(row && row.divisions) && row.divisions.length ? row.divisions : null;
    const company = Array.isArray(row && row.allowed_divisions) && row.allowed_divisions.length
      ? row.allowed_divisions
      : null;
    allowedDivisions = (own || company || ['turf']).filter(d => !RESTRICTED_DIVISIONS.has(d));
  }

  return { role, divisionRoles, allowedDivisions, isPlatformAdmin };
}

/**
 * The access a token's account holds NOW, in the shape the token carries —
 * or null when no such account exists in the token's company.
 *
 * Throws when the row cannot be read. A caller must not mistake that for "no
 * account": the one signs the device out, the other is a database blip.
 */
async function currentAccess(sql, claims) {
  if (!claims || claims.userId == null || !claims.companyCode) return null;
  const rows = await sql`
    SELECT u.division_roles, u.divisions, u.role, u.is_platform_admin,
           u.company_code, c.allowed_divisions
    FROM   users u
    JOIN   companies c ON c.code = u.company_code
    WHERE  u.id = ${claims.userId}
    LIMIT  1
  `;
  const row = rows && rows[0];
  if (!row) return null;
  // login.js uppercases the code it signs while matching the row
  // case-insensitively, so the two are compared the same way.
  if (String(row.company_code || '').toUpperCase() !== String(claims.companyCode).toUpperCase()) {
    return null;
  }
  return accessFromRow(row);
}

/**
 * Who is asking, and what they may do right now — without sending anything.
 * Resolves to { payload } or to { status, error }; requireAuth is this plus
 * the response, and the one caller that needs another way in when the token
 * is refused (admin/sync-db.js) uses it directly.
 */
async function authenticate(req) {
  const authHeader = (req.headers && req.headers.authorization) || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return { status: 401, error: 'Unauthorized — please log in' };

  let claims;
  try {
    claims = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return { status: 401, error: 'Unauthorized — please log in' };
  }

  let access;
  try {
    // Required here rather than at the top so a test that stubs the driver
    // after this module has loaded is still the one answering.
    const { neon } = require('@neondatabase/serverless');
    access = await currentAccess(neon(process.env.DATABASE_URL), claims);
  } catch (err) {
    console.error('[auth] could not read the account behind a token:', err.message);
    return { status: 503, error: 'Could not check your access just now. Please try again.' };
  }
  if (!access) return { status: 401, error: 'Unauthorized — please log in' };

  return { payload: { ...claims, ...access } };
}

/**
 * The request's own Authorization header, passed on unchecked to a page's
 * handler run in-process (Mathis's change cards run the Purchase Orders
 * handler itself). Nothing here trusts it: the handler it is passed to runs
 * requireAuth on it again, so the account behind it is read afresh and every
 * check the page's own request meets runs again. It lives here so the only
 * code that takes a sign-in out of a request header is the code that checks
 * one.
 */
function forwardedAuthorization(req) {
  return String((req && req.headers && req.headers.authorization) || '');
}

/**
 * Validates the Bearer JWT, reads the account behind it, and returns the
 * token's identity with the account's CURRENT access laid over it. If either
 * fails, sends the answer and returns null so the caller can `return`.
 *
 * The token is a thirty-day snapshot of sign-in. Manage Users writes to the
 * users row, nothing reissues anybody's token, and the server keeps no list of
 * them — every device holds its own. So trusting the token's roles meant a
 * division granted after somebody signed in stayed refused on that device until
 * they signed out, while signing in as them anywhere else worked; and, the
 * worse direction, a division taken away, or the whole account deleted, kept
 * working on every device already signed in until its token ran out.
 *
 * The token now answers WHO is asking and the row answers WHAT they may do.
 * The payload is exactly what signing in right now would produce (see
 * accessFromRow), so every check made on it — hasDivisionAccess, capabilities,
 * payrollAccess, poCapabilities, the Safety Center's levels — is current
 * without any of them changing.
 *
 *   401  no token, a bad or expired one, or an account that no longer exists
 *        in the token's company: a deleted account is signed out, not merely
 *        refused.
 *   503  the account could not be read. Never 401, which the pages treat as
 *        signed out — a database blip must not sign the whole company out —
 *        and never a fall back to the token's roles, the stale claim this
 *        replaces.
 */
async function requireAuth(req, res) {
  const { payload, status, error } = await authenticate(req);
  if (!payload) {
    res.status(status).json({ error });
    return null;
  }
  return payload;
}

/**
 * Normalize a division string. Returns null if not in ALL_DIVISIONS.
 */
function normalizeDivision(value) {
  if (!value) return null;
  const v = String(value).toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return ALL_DIVISIONS.includes(v) ? v : null;
}

/**
 * Returns true if the JWT payload is allowed to operate on `division`.
 * Platform admins always pass. Otherwise we require divisionRoles[division]
 * to be a value other than 'no_access'. Legacy tokens without division_roles
 * fall back to allowedDivisions, and ultimately to turf-only access.
 */
function hasAnyDivisionAccess(payload, divisions) {
  if (!payload || !Array.isArray(divisions)) return false;
  return divisions.some(d => hasDivisionAccess(payload, d));
}

function hasDivisionAccess(payload, division) {
  if (!payload || !division) return false;
  if (payload.isPlatformAdmin) return true;

  const dr = payload.divisionRoles;
  if (dr && typeof dr === 'object') {
    const role = dr[division];
    return Boolean(role) && role !== 'no_access';
  }

  // Legacy token: trust allowedDivisions, else turf only
  if (Array.isArray(payload.allowedDivisions) && payload.allowedDivisions.length) {
    return payload.allowedDivisions.includes(division);
  }
  return division === 'turf';
}

// The Scheduler and Executive pages let in only a platform admin or a login
// whose role map names that division (scheduler.html hasAccess, executive.html
// hasExecAccess). hasDivisionAccess also lets in an older account with no role
// map that holds either through users.divisions or the company's
// allowed_divisions, which those pages turn away.
const MAP_ONLY_DIVISIONS = Object.freeze(['scheduler', 'executive']);

/**
 * Whether this caller holds `division` the way its page lets it in. For the
 * Scheduler and Executive (MAP_ONLY_DIVISIONS): a platform admin, or an
 * explicit role-map entry other than no_access. Any other division:
 * hasDivisionAccess. The one copy of the rule: the Scheduler and Executive
 * endpoints, the Scheduler's keys in api/data, and Mathis's help ask it.
 */
function mapOnlyHeld(payload, division) {
  if (!MAP_ONLY_DIVISIONS.includes(division)) return hasDivisionAccess(payload, division);
  if (!payload) return false;
  if (payload.isPlatformAdmin) return true;
  const dr = payload.divisionRoles;
  return Boolean(dr && typeof dr === 'object' && dr[division] && dr[division] !== 'no_access');
}

/**
 * May this caller read and write division `division`'s PURCHASE ORDERS?
 *
 * True the ordinary way — they hold a role in that division — and also for a
 * central-purchasing user acting on one of the divisions purchasing raises
 * orders against. That second arm is what lets purchase-orders.html file an
 * order into paving's list so it lands in paving's own tab.
 *
 * Deliberately narrow: it grants nothing but the purchase-order list and the
 * cost rows those orders create. A purchasing user still cannot read paving's
 * bids, its daily tracking, or any of its blobs — every other endpoint keeps
 * using requireDivision unchanged.
 */
function canAccessPODivision(payload, division) {
  if (!payload || !division) return false;
  if (hasDivisionAccess(payload, division)) return true;
  if (!hasDivisionAccess(payload, PO_GENERAL_DIVISION)) return false;
  return PO_SOURCE_DIVISIONS.includes(division) || division === PO_GENERAL_DIVISION;
}

/**
 * Every division whose purchase orders this caller may see, in display order:
 * the source divisions they can reach, then the general (non-job) list.
 */
function poDivisionsFor(payload) {
  const list = PO_SOURCE_DIVISIONS.filter(d => canAccessPODivision(payload, d));
  if (canAccessPODivision(payload, PO_GENERAL_DIVISION)) list.push(PO_GENERAL_DIVISION);
  return list;
}

/**
 * What a caller may DO with `division`'s purchase orders and their paperwork.
 *
 * canAccessPODivision answers whether they get in at all; this answers at what
 * level, and the two are not the same question. A purchasing clerk given
 * view-only rights must not be able to raise orders in paving just because
 * purchasing can reach paving.
 *
 * A real role in the division answers for itself. Otherwise the answer comes
 * from the caller's role in PURCHASING — never a hardcoded level, and never
 * payload.role, which is the caller's TURF role and would be the wrong
 * division's answer in both directions.
 *
 * The two are combined rather than one shadowing the other, so granting a
 * purchasing user read access to a division cannot take a capability away.
 * Adding paving:level1 to a purchasing level3 used to do exactly that: the
 * division role won, said view-only, and the receipts they could attach the
 * day before stopped uploading.
 */
function poCapabilities(payload, division) {
  const own = hasDivisionAccess(payload, division) ? capabilities(payload, division) : null;
  const viaPurchasing = canAccessPODivision(payload, division) && hasDivisionAccess(payload, PO_GENERAL_DIVISION)
    ? capabilities(payload, PO_GENERAL_DIVISION)
    : null;

  if (!own && !viaPurchasing) return { level: 'no_access', canUpload: false, canManage: false, canDelete: false, canDeleteOrder: false, canMoveOut: false };

  const canUpload = Boolean((own && own.canUpload) || (viaPurchasing && viaPurchasing.canUpload));
  const canManage = Boolean((own && own.canManage) || (viaPurchasing && viaPurchasing.canManage));
  const canDelete = Boolean(own && own.canDelete);
  // Deleting a whole ORDER, and bringing a deleted one back, stays with the
  // division the order is in: level 3 or admin there, from `own` alone. The
  // owner's call (2026-12-30): central purchasing — a login that reaches a
  // division's orders only through its Purchasing role — approves, edits and
  // records deliveries on them (canManage above still travels) but no longer
  // deletes them. The General list's division IS purchasing, so Purchasing
  // level 3 and admin keep deleting General orders. A platform admin is admin
  // everywhere (levelFor), and a company admin holding admin in a division
  // deletes there as before. The one rule for every path that takes an order
  // away: the DELETE and the restore below (api/purchase-orders.js), Mathis's
  // po.delete and po.restore (api/lib/mathis-actions/policy.js) and their
  // Undo, and purchase-orders.html capsFor, which mirrors it.
  const canDeleteOrder = Boolean(own && own.canManage);
  // Moving an order OUT of this division into another division takes it off
  // this division's list, and its job cost rows with it — after which a level
  // 3 or admin of the list it lands in may delete it. So a login that reaches
  // this division's orders only through its Purchasing role (central
  // purchasing, at any Purchasing level) needs what deleting one here takes,
  // level 3 or admin here; a login whose own role here changes orders (level
  // 2 and up) moves them as before. The owner's call (2027-01-01). Since level
  // 3 or admin here is an own role at level 2 and up, the rule is the own role
  // alone. Checked by the POST's move (api/purchase-orders.js), Mathis's
  // po.move (api/lib/mathis-actions/policy.js) and purchase-orders.html
  // capsFor, which mirrors it. Out of a division into General takes
  // canDeleteOrder, for everyone (the POST). Out of General, as before.
  const canMoveOut = canDeleteOrder || Boolean(own && own.canUpload);

  return {
    // Derived from the booleans, never carried over from whichever role won.
    // Taking it from the purchasing side could answer 'admin' for a caller
    // whose canDelete was false — an object contradicting itself, and the first
    // consumer to do the natural thing and test `level === 'admin'` would have
    // handed a purchasing administrator a division's document vault.
    level:     canDelete ? 'admin' : canManage ? 'level3' : canUpload ? 'level2' : 'level1',
    canUpload,
    canManage,
    // Destroying a stored FILE stays with the division that owns it, and comes
    // from `own` alone — a purchasing administrator is an administrator of
    // purchasing, not of paving's document vault. Note this is a narrower thing
    // than canManage above, which does travel: purchasing owning the life of an
    // order it raised is the feature — short of deleting it (canDeleteOrder).
    canDelete,
    canDeleteOrder,
    canMoveOut,
  };
}

/**
 * Guard for the purchase-order endpoints. Same shape as requireDivision — it
 * answers { payload, division } or sends the response and returns null — but
 * resolves access through canAccessPODivision, and requires the division to be
 * named rather than defaulting to turf: a cross-division writer that guessed
 * would file the order against the wrong job.
 */
async function requirePODivision(req, res) {
  const payload = await requireAuth(req, res);
  if (!payload) return null;

  const raw = (req.query && req.query.division) || (req.body && req.body.division) || null;
  const division = normalizeDivision(raw);
  if (!division) {
    res.status(400).json({ error: 'division query param is required' });
    return null;
  }
  if (!canAccessPODivision(payload, division)) {
    res.status(403).json({ error: 'You do not have access to this division' });
    return null;
  }
  return { payload, division };
}

/**
 * One-stop guard for division-scoped endpoints.
 *
 * Steps:
 *  1. requireAuth — validates Bearer JWT and reads the account's current
 *     access.
 *  2. Resolve division from req.query.division or req.body.division.
 *     If `options.required` is true, missing/invalid division → 400.
 *     Otherwise we default to 'turf' (back-compat for tracker.html).
 *  3. Verify the caller's divisionRoles allow the requested division.
 *     If not → 403, no leak of which divisions exist.
 *
 * Resolves to { payload, division } on success, or to null when a response
 * has already been sent and the caller should `return` immediately. Always
 * awaited: an un-awaited promise is truthy, and would read as a pass.
 */
async function requireDivision(req, res, options = {}) {
  const payload = await requireAuth(req, res);
  if (!payload) return null;

  const raw = (req.query && req.query.division) || (req.body && req.body.division) || null;
  let division = normalizeDivision(raw);

  if (!division) {
    if (options.required) {
      res.status(400).json({ error: 'division query param is required' });
      return null;
    }
    division = 'turf'; // legacy default — only reached when caller opted in
  }

  if (!hasDivisionAccess(payload, division)) {
    res.status(403).json({ error: 'You do not have access to this division' });
    return null;
  }

  return { payload, division };
}

/**
 * Capability level for a caller IN A GIVEN DIVISION.
 *
 * payload.role is the caller's TURF role — login.js sets it from
 * divisionRoles.turf (falling back to users.role) for tracker.html's benefit.
 * Reading it directly on any other division answers about the wrong one, so
 * divisionRoles[division] comes first and payload.role is only the fallback
 * for legacy tokens that carry no per-division map.
 */
function levelFor(payload, division) {
  if (!payload) return 'level1';
  if (payload.isPlatformAdmin) return 'admin';
  const dr = payload.divisionRoles;
  if (dr && typeof dr === 'object' && dr[division] && dr[division] !== 'no_access') {
    return dr[division];
  }
  return payload.role || 'level1';
}

/**
 * Who may change a job's bid lines, by division: whoever the division's page
 * opens the Bid Items view for, the only place a line is edited from. Turf's
 * job card offers it to level 2 and up (perm.canEdit, tracker.html); Paving's,
 * Kiewit Pinetree's and Kiewit Mansio's only to level 3 and admin
 * (perm.canDeleteProject). Read per division (levelFor), as the pages do: a
 * Turf level 3 who is level 2 in Paving does not edit Paving's bid. A platform
 * admin comes back from levelFor as admin. api/bid-items.js holds a line's
 * save to it, and api/data/[key].js a partial update of a job's bid.
 */
const BID_EDIT_LEVELS = Object.freeze({
  turf:   Object.freeze(['admin', 'level3', 'level2']),
  paving: Object.freeze(['admin', 'level3']),
  kiewit: Object.freeze(['admin', 'level3']),
  mansio: Object.freeze(['admin', 'level3']),
});

function mayEditBid(payload, division) {
  return (BID_EDIT_LEVELS[division] || []).includes(levelFor(payload, division));
}

/**
 * Who may set job money, by division: a bid line's price, and Cost Tracking's
 * bid figures. Admin and level 3. Turf level 2 edits a line's quantity,
 * dates, Plan / Day and change orders, and the codes and unit of a line with
 * no price (mayEditBid): not a price, nor what a price is for.
 * A save from anyone else keeps the stored money (api/lib/job-money-keep.js).
 * The division is checked first: levelFor falls back to the highest role the
 * account holds anywhere, which says nothing about this division.
 */
const BID_PRICE_LEVELS = Object.freeze({
  turf:   Object.freeze(['admin', 'level3']),
  paving: Object.freeze(['admin', 'level3']),
  kiewit: Object.freeze(['admin', 'level3']),
  mansio: Object.freeze(['admin', 'level3']),
});

function mayPriceBid(payload, division) {
  return hasDivisionAccess(payload, division)
    && (BID_PRICE_LEVELS[division] || []).includes(levelFor(payload, division));
}

/**
 * What a caller may do in a division. Mirrors the `perm` object the division
 * pages build:
 *   sales   view only (turf and paving only; see SALES_LEVEL)
 *   level1  view only
 *   level2  upload, and edit their own uploads (and move one to the trash
 *           within 24 hours of uploading it: api/documents.js trashOwnUpload,
 *           which is not a capability here, since it depends on the file)
 *   level3  everything except destroying a file (bar that same own trash)
 *   admin   destroy and restore
 */
function capabilities(payload, division) {
  const level = levelFor(payload, division);
  return {
    level,
    canUpload: ['admin', 'level3', 'level2'].includes(level),
    canManage: ['admin', 'level3'].includes(level),
    canDelete: level === 'admin',
  };
}

// ─────────────────────────────────────────────────
// SALES — a view grant for the job divisions that sell work
// ─────────────────────────────────────────────────
// A salesman in turf or paving follows the jobs he sold: when they are
// scheduled, what has been ordered for them, their paperwork, the trucking
// against them — and he works out of the CRM. What a job COSTS is not his:
// Cost Tracking, the Project Dashboard (bid items, budget, projected profit),
// Analytics and the Daily Summary report all carry dollars.
//
// Its own value rather than level1, because in those two pages level1's
// landing tab IS the Project Dashboard. capabilities() grants it none of its
// three booleans — view-only on every endpoint that asks — and
// api/company/users.js refuses it for any division outside SALES_DIVISIONS,
// and accessFromRow reads one stored there by hand as no_access.
// The CRM stays writable for it only because the CRM has never been gated on
// level in the first place.
const SALES_LEVEL = 'sales';
const SALES_DIVISIONS = ['turf', 'paving'];

/**
 * A division_roles map with each sales value outside SALES_DIVISIONS read as
 * 'no_access' (the key is kept: a map left empty would read as "no explicit
 * roles" to divisions.html). The map itself when there is none to change;
 * never written to.
 */
function salesOnlyWhereSold(map) {
  const stray = Object.keys(map).filter(d => map[d] === SALES_LEVEL && !SALES_DIVISIONS.includes(d));
  if (!stray.length) return map;
  const out = Object.assign({}, map);
  for (const d of stray) out[d] = 'no_access';
  return out;
}

/** True when this caller holds the sales grant in `division`. */
function isSalesIn(payload, division) {
  if (!payload || payload.isPlatformAdmin) return false;
  return levelFor(payload, division) === SALES_LEVEL;
}

/**
 * Who is sent a division's CRM, and Turf's Lucius: those whose page shows the
 * CRM tab. That is the sales level (in the divisions that have it), level 3
 * and admin; level 1 and 2 have no CRM tab (perm.visibleTabs in tracker.html
 * and paving.html). The division's access is checked first: levelFor falls
 * back to the account's role. api/data/[key].js holds the records' reads and
 * whole saves to it, and the CRM's AI tools (api/ai/crm-*.js) their use.
 */
function crmReaderIn(payload, division) {
  if (!hasDivisionAccess(payload, division)) return false;
  const level = levelFor(payload, division);
  return level === 'admin' || level === 'level3' || (level === SALES_LEVEL && SALES_DIVISIONS.includes(division));
}

// ─────────────────────────────────────────────────
// PAYROLL — the one division whose grant is split in two
// ─────────────────────────────────────────────────
// Payroll does two different things, and until now one grant carried both:
//
//   CODING    — "what phase was this work?" A classification. The man who ran
//               the site knows it; a supervisor who was not there does not.
//   APPROVING — "these hours are correct, pay them." An authority act, and the
//               ONLY bridge out of timesheet_entries into job cost.
//
// A foreman running a site his supervisor cannot reach every day may do the
// first and must never do the second. payroll:'level2' is that grant.
//
// level2 is deliberately not a new value: DIV_ROLE_VALUES in
// api/company/users.js has always accepted it for every division, while
// Manage Users offers payroll only 'no_access' and 'level3' (payroll is left
// out of DIV_KEYS_FULL_SCALE in divisions.html). So no account anywhere
// carries payroll:'level2' today, and nobody's existing grant changes meaning
// on deploy — the discriminating value is simply unused until someone is
// deliberately made a coder.
const PAYROLL_CODER_LEVEL = 'level2';

/**
 * What a caller may do in PAYROLL, as two separate answers.
 *
 *   canCode    — may write cost codes onto a submitted entry (propose a split)
 *   canApprove — may approve, resplit, un-approve, edit hours, delete, and
 *                read the reports and the audit log. Everything that moves
 *                money or state.
 *   isCoder    — canCode without canApprove. The narrow grant.
 *
 * Fails OPEN to today's behaviour in every ambiguous case, on purpose:
 * only an EXPLICIT payroll grant of the coder level restricts anyone.
 * A legacy token carrying no division_roles resolves its level through
 * levelFor's fallback to the account-wide role, which says nothing about
 * payroll — reading that as "coder" would silently strip approve from
 * accounts that hold it today.
 */
function payrollAccess(payload) {
  if (!hasDivisionAccess(payload, 'payroll')) {
    return { canCode: false, canApprove: false, isCoder: false };
  }
  // A platform admin is never narrowed, whatever their division map says.
  if (payload.isPlatformAdmin) {
    return { canCode: true, canApprove: true, isCoder: false };
  }
  const dr = payload.divisionRoles;
  const isCoder = Boolean(dr) && typeof dr === 'object'
    && dr.payroll === PAYROLL_CODER_LEVEL;
  return { canCode: true, canApprove: !isCoder, isCoder };
}

module.exports = {
  ALL_DIVISIONS,
  RESTRICTED_DIVISIONS,
  accessFromRow,
  currentAccess,
  authenticate,
  forwardedAuthorization,
  PO_SOURCE_DIVISIONS,
  PO_JOB_DIVISIONS,
  PO_GENERAL_DIVISION,
  PAYROLL_CODER_LEVEL,
  SALES_LEVEL,
  SALES_DIVISIONS,
  isSalesIn,
  crmReaderIn,
  canAccessPODivision,
  payrollAccess,
  poCapabilities,
  poDivisionsFor,
  requirePODivision,
  levelFor,
  capabilities,
  BID_EDIT_LEVELS,
  mayEditBid,
  BID_PRICE_LEVELS,
  mayPriceBid,
  CROSS_DIVISION_CONTRIBUTORS,
  IC_QUARRY_READONLY_KEYS,
  requireAuth,
  requireDivision,
  hasDivisionAccess,
  hasAnyDivisionAccess,
  MAP_ONLY_DIVISIONS,
  mapOnlyHeld,
  normalizeDivision,
  divisionForKey,
  isSharedKey,
  isCrossDivisionKey,
  isIcQuarryReadOnlyGet,
};
