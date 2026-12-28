'use strict';
/* Mathis — the guard layer.
 *
 * Who the caller is, which division they may look at, and the one function
 * that reads a blob on their behalf. The digests themselves live in
 * ./mathis-digests.js, which reads exclusively through readBlob below.
 *
 * Every read the assistant makes goes through this file. That is the whole
 * point of it: the model never sees a row this module did not fetch and
 * authorise, and it never writes the query that fetched one.
 *
 * Three rules hold everything else up.
 *
 *   1. The model authors no SQL. app_data has no company_code column —
 *      tenancy is the "CODE:" string prefix built in application code — and
 *      several tables (cost_items, equipment_list) carry company_code only as
 *      a nullable column added later, while dust_company_locations has none at
 *      all. There is no row-level security anywhere, and users.password_hash
 *      sits in the same database. One omitted WHERE is a cross-tenant breach,
 *      so the model is given answers, never a connection.
 *
 *   2. A division is a selector, never an authoriser. What the browser sends
 *      is a request to look at a division, checked against roles re-read from
 *      the database on this turn. requireDivision() is deliberately not used:
 *      its silent default to 'turf' is right for a blob endpoint and wrong
 *      here, where an unrecognised division must be refused rather than
 *      quietly answered about somewhere else.
 *
 *   3. A denied read and an empty read never look alike. readBlob returns a
 *      status, not null. When they blur, a book read as empty silently
 *      subtracts its revenue from the division, and the smaller figure looks
 *      exactly like a real one.
 */

// Deliberately the only require: this file decides who may read what, and
// depending on nothing that reads keeps ./mathis-digests.js free to require it
// without a cycle.
const { ALL_DIVISIONS, hasDivisionAccess, normalizeDivision, divisionForKey, levelFor, payrollAccess,
        isCrossDivisionKey, CROSS_DIVISION_CONTRIBUTORS, isSalesIn } = require('./auth');

// Divisions with no data of their own — a submit side whose review side is
// another division's tab. A user holding only these is a field employee, and
// Mathis answers about their own rows rather than about a division.
const FIELD_ONLY = new Set(['timesheet', 'fuel', 'driver', 'quarry_sales']);

// How much of any string a colleague typed reaches the model.
const TEXT_CAP = 120;

/**
 * Anything a user can type is data, never instruction. Project names, job
 * labels and statuses are free text writable by any colleague — and
 * api/data/[key].js applies no level gating at all, so a level1 viewer can
 * write them. Control characters go (they are how a payload fakes a message
 * boundary), and length is capped so a single field cannot crowd out the
 * figures. This is containment, not a defence: what actually stops an injected
 * project name changing an answer is that every number the user sees is
 * rendered from these rows rather than from the model's prose.
 */
function safeText(v, cap = TEXT_CAP) {
  const s = String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > cap ? s.slice(0, cap - 1) + '…' : s;
}

const money = v => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null);

/**
 * This turn's access, from the payload requireAuth has just built.
 *
 * Tokens last 30 days and carry no revocation, so a role the JWT claims may be
 * a month stale. Mathis used to read the row back itself for that reason;
 * requireAuth now does it for every request, so the roles here are already
 * the account's rather than the token's — legacy path included — and an
 * account that no longer exists never got this far. A second read of the same
 * row bought nothing but a second way to fail: a blip between the two answered
 * 401, which reads as signed out.
 *
 * Identity comes from the token, access from the row, and the username is
 * made safe for a prompt. Null only for a payload missing who is asking, which
 * the caller treats as no access, never as "carry on".
 */
function authzFrom(payload) {
  if (!payload || !payload.userId || !payload.companyCode) return null;
  return {
    userId:           payload.userId,
    username:         safeText(payload.username, 60),
    companyCode:      String(payload.companyCode).toUpperCase(),
    role:             payload.role || 'level1',
    divisionRoles:    payload.divisionRoles || null,
    allowedDivisions: Array.isArray(payload.allowedDivisions) ? payload.allowedDivisions : [],
    isPlatformAdmin:  Boolean(payload.isPlatformAdmin),
  };
}

/**
 * May this caller ask Mathis about a division?
 *
 * hasDivisionAccess for every division but one. PAYROLL now has two grants and
 * hasDivisionAccess cannot tell them apart — payrollAccess in ./auth is the
 * only thing that can. A CODER (payroll:'level2') holds payroll access purely
 * so a foreman can type cost codes onto his own crew's day; the payroll digest
 * is the opposite of that scope, returning per-employee worked, travel,
 * overtime and paid-leave hours for every employee in the company, in every
 * division, for the pay period.
 *
 * It carries no rate and no dollar figure — see PAYROLL_LIMITS in
 * mathis-digests.js — but it is exactly the "other crews' time" the grant
 * split exists to deny, and the digest reaches the caller whatever the model
 * decides to say, because the rows are streamed alongside the prose.
 *
 * This is also why the check lives HERE rather than on the payroll builder:
 * divisionScope feeds the tool enum, resolveDivision feeds the per-call
 * re-authorisation, and both have to give the same answer.
 */
function mayAskAbout(authz, division) {
  if (!hasDivisionAccess(authz, division)) return false;
  if (division === 'payroll' && payrollAccess(authz).isCoder) return false;
  return true;
}

/** Every division this user may look at, freshly computed. */
function divisionScope(authz) {
  if (!authz) return [];
  return ALL_DIVISIONS.filter(d => mayAskAbout(authz, d));
}

/**
 * Turn what the browser asked for into a division we are willing to answer
 * about. Validate the shape first (normalizeDivision), then authorise
 * (hasDivisionAccess) — both, in that order. A division outside the scope
 * returns null and the caller refuses; it never falls back to another one.
 */
function resolveDivision(requested, authz) {
  const division = normalizeDivision(requested);
  if (!division) return null;
  return mayAskAbout(authz, division) ? division : null;
}

/**
 * Whether this user may see what people are paid, and the hours behind it.
 *
 * The job pages show employee rates in the Manage Lists modal, which opens
 * from the Admin dropdown and from Daily Tracking, and both are hidden below
 * level3. Below level 3 Daily Tracking leaves out each entry's rate and
 * labor cost, the Daily Summary report is not offered, and Labor Analytics
 * is hidden on every job page. The owner's decision of 2026-12-16 (see
 * JOB_PAGE_TABS) is that level 1 and 2 get no pay rates or labor dollars,
 * so Mathis keeps pay at level 3 and admin, as the pages do.
 *
 * So a paving foreman cannot see what his crew earns on his own page, and an
 * assistant that answered it for him would be a permissions bypass wearing a
 * chat window — the single easiest way for this feature to do real damage.
 * The roster of NAMES stays available to everyone with the division. Who is
 * assigned to each job is the project card's, and who worked each daily
 * entry, as what and for how many hours, is Daily Tracking's: both from
 * level 1 up, never the sales level (the owner's answers of 2026-12-21).
 */
function canSeePay(authz, division) {
  const level = levelFor(authz, division);
  return level === 'admin' || level === 'level3';
}

// ── What each level opens on the job pages ────────────────────────────────
/*
 * The owner's decision of 2026-12-16 ("Match the pages"): level 1 and level 2
 * get what their job-page tabs show them — job info, purchase orders,
 * Procurement, trucking, documents and the schedule — and NO projected cost
 * or profit, bid budgets, unit costs or daily-entry costs. Level 3 and admin
 * keep everything. The follow-up answers: the schedule is open to level 1
 * (a Schedule tab to look at, no changes), contract value, invoices and
 * retention stay visible to level 1 and 2, purchase-order line prices are
 * visible at every level, and Paving, Kiewit and Mansio level 1 and 2 keep
 * machine hours without costs.
 *
 * JOB_PAGE_TABS is each job page's `perm.visibleTabs`, the sets in the
 * `const perm = (() => {` block right after `_levelHere()` in tracker.html,
 * paving.html, kiewit-pinetree.html and kiewit-mansio.html (built from
 * kiewit-pinetree.html). scripts/test-job-page-tabs-sync.js boots each page
 * at each level and fails when the two differ. On top of that set, three
 * things those pages open that visibleTabs does not list:
 *   - 'mob-entry', Daily Entry: the phone stylesheet forces it on with
 *     !important for every level but Turf's and Paving's sales login, which
 *     the pages hide with an !important of their own.
 *   - 'bid', the Bid Items view: a job card's "Bid Items →" button, drawn on
 *     Turf for perm.canEdit (level 2 up; level 2's view is cost-free) and on
 *     Paving, Kiewit and Mansio for perm.canDeleteProject (level 3 up). Plan
 *     / Day and each quantity change order are shown there and nowhere else
 *     below level 3 (Cost Tracking at level 3 and admin).
 *   - On Paving, Kiewit Pinetree and Kiewit Mansio the Analytics menu: below
 *     level 3 those pages hide Labor Analytics, Scale of Economy, Sub Code
 *     Performance and Financials (and, on Paving, the whole menu from sales),
 *     so level 1 and 2 open Equipment Utilization, with machine hours and no
 *     costs, and Custom Reporting, with the customer-safe columns only. Turf
 *     hides every Analytics item that is not in visibleTabs.
 * Kiewit has no sales grant: api/company/users.js refuses one, and
 * api/lib/auth.js accessFromRow reads one set by hand as no access. Its pages
 * read any level they do not know as level 1, so `kiewit.sales` below, which
 * a sign-in no longer reaches, is level 1's tabs. Kiewit's and Mansio's
 * Construction Schedule tab stays level 2
 * and up; level 1 gets their Schedule tab, and sees the Construction
 * Schedule's tasks only inside the Job Summary Report on the Project
 * Dashboard (kiewit-pinetree.html _jsScheduleSectionHtml).
 *
 * Every dataset field and digest figure for these four divisions names the
 * tab(s) whose page shows it, and is given to a level only if one of those
 * is open to it (tabVisible). Job money — projected final cost and profit,
 * margin, GP earned, percent complete, the bid budget and variance, unit
 * costs, cost to date and what each daily entry cost — is tied to Cost
 * Tracking and Financials alone, which no job page opens below level 3.
 *
 * Mathis is never looser than a page, and gives each level what its page
 * still shows. The job pages leave job money out below level 3 wherever it
 * is drawn (`perm.canSeeJobCost`): the Project Dashboard card's Bid, Actual
 * and profit badges and Total Bid Cost, Daily Tracking's rates and costs, the
 * Daily Summary report, the Job Summary Report's budgets and unit costs, Turf
 * level 2's Bid Items view, and Paving's and Kiewit's level 2 Home. What the
 * pages keep below level 3 — contract value on the card, purchase-order
 * prices, trucking rates and totals at level 1 and 2, machine hours on
 * Equipment Utilization, the schedule — Mathis gives on the tab that shows
 * it.
 */
const JOB_PAGE_TABS = (() => {
  // Analytics items Paving, Kiewit and Mansio show below level 3: Equipment
  // Utilization (hours, no costs) and Custom Reporting (customer columns).
  const PAVING_KIEWIT_ANALYTICS = ['equip', 'customrpt'];
  const kiewit = {
    level1: ['info', 'schedule', 'po', 'trucking', 'docs', 'mob-entry', ...PAVING_KIEWIT_ANALYTICS],
    level2: ['home', 'schedule', 'construction', 'info', 'po', 'trucking', 'docs', 'mob-entry', ...PAVING_KIEWIT_ANALYTICS],
  };
  kiewit.sales = kiewit.level1;
  return {
    turf: {
      level1: ['info', 'schedule', 'po', 'procurement', 'trucking', 'docs', 'mob-entry'],
      level2: ['info', 'schedule', 'po', 'procurement', 'trucking', 'docs', 'mob-entry', 'bid'],
      sales:  ['crm', 'schedule', 'construction', 'po', 'docs', 'trucking'],
    },
    paving: {
      level1: ['info', 'schedule', 'po', 'trucking', 'docs', 'mob-entry', ...PAVING_KIEWIT_ANALYTICS],
      level2: ['home', 'schedule', 'info', 'po', 'trucking', 'docs', 'mob-entry', ...PAVING_KIEWIT_ANALYTICS],
      sales:  ['crm', 'schedule', 'po', 'docs', 'trucking'],
    },
    kiewit,
    mansio: kiewit,
  };
})();

// What each tab is called on the page, for a reason a user reads.
const TAB_LABEL = {
  home: 'Home', 'mob-entry': 'Daily Entry', cost: 'Cost Tracking', info: 'Project Dashboard',
  schedule: 'Schedule', construction: 'Construction Schedule', po: 'Purchase Orders',
  procurement: 'Procurement', docs: 'Documents', trucking: 'Trucking', inventory: 'Infill Inventory',
  crm: 'CRM', financials: 'Financials', equip: 'Equipment Utilization', labor: 'Labor Analytics',
  scale: 'Scale of Economy', subcode: 'Sub Code Performance', customrpt: 'Custom Reporting',
  supplier: 'Suppliers (Admin)', bid: 'Bid Items',
};

// The four job divisions by the name their page carries.
const JOB_PAGE_NAME = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio' };
const LEVEL_NAME = { sales: 'the sales level', level1: 'level 1', level2: 'level 2', level3: 'level 3', admin: 'admin' };

const asTabList = tabs => (tabs == null ? [] : (Array.isArray(tabs) ? tabs : [tabs])).filter(Boolean);

/** True for the four divisions whose job page sets the tab rule. */
function isJobPage(division) {
  return Object.prototype.hasOwnProperty.call(JOB_PAGE_TABS, division);
}

/**
 * The tabs this caller's level opens on one job division's page: null for
 * every tab (level 3, admin, a platform admin), a Set otherwise. undefined
 * for a division with no job page — its own rules apply there.
 */
function jobTabsFor(authz, division) {
  if (!isJobPage(division)) return undefined;
  const level = levelFor(authz, division);
  if (level === 'admin' || level === 'level3') return null;
  const table = JOB_PAGE_TABS[division];
  return new Set(table[level] || table.level1);
}

/**
 * May this caller read a figure that the job page shows on `tabs` (one key or
 * a list; any one of them open is enough) in this division?
 *
 * Re-derived from the roles read this turn, like everything here. False for a
 * division they do not hold; true for one that is not a job division (no tab
 * table: its own gate decides) and for a figure tied to no tab.
 */
function tabVisible(authz, division, tabs) {
  if (!authz || !mayAskAbout(authz, division)) return false;
  const open = jobTabsFor(authz, division);
  if (open === undefined || open === null) return true;
  const want = asTabList(tabs);
  if (!want.length) return true;
  return want.some(t => open.has(t));
}

/** "the Cost Tracking tab" / "the Cost Tracking and Financials tabs". */
function tabWords(tabs) {
  const names = asTabList(tabs).map(t => TAB_LABEL[t] || t);
  if (names.length <= 1) return `the ${names[0] || 'page'} tab`;
  return `the ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} tabs`;
}

/**
 * Why a figure is not given in a division this caller holds, in the page's
 * words: "Projected profit is on the Cost Tracking and Financials tabs, which
 * level 1 does not open in Turf Management." Only ever called for a division
 * the caller holds, so naming it tells them nothing they are not allowed.
 */
function tabReason(authz, division, what, tabs, plural) {
  const level = LEVEL_NAME[levelFor(authz, division)] || 'this level';
  const where = JOB_PAGE_NAME[division] || division;
  const n = asTabList(tabs).length;
  const which = n > 1 ? `none of which ${level} opens` : `which ${level} does not open`;
  return `${what} ${plural ? 'are' : 'is'} on ${tabWords(tabs)}, ${which} in ${where}`;
}

/** True when the user holds nothing but field-side divisions. */
function isFieldOnly(scope) {
  return scope.length > 0 && scope.every(d => FIELD_ONLY.has(d));
}

/**
 * May this caller read this key? Its division's grant, as api/data/[key].js
 * checks it — and for the three lists Trucking and Dust Control send their
 * entries into (the intercompany billing list, its companies and its removed
 * entries), a grant in any division that sends to them or bills from them,
 * as [key].js lets their pages read them. Only a division the caller holds
 * above the sales level counts there (a sales value outside Turf and Paving
 * is no access); a platform admin passes. The intercompany rates are not one
 * of the three and stay Intercompany's.
 */
function mayReadKey(authz, key, division) {
  if (isCrossDivisionKey(key)) {
    return CROSS_DIVISION_CONTRIBUTORS.some(d => hasDivisionAccess(authz, d) && !isSalesIn(authz, d));
  }
  return hasDivisionAccess(authz, division);
}

/**
 * Read one company-scoped blob, with the division check derived from the KEY
 * rather than from anything the caller passed in — api/bid-items.js resolves
 * access off the resource for the same reason.
 *
 * Returns a status rather than a value. 'denied' and 'empty' are different
 * facts and a caller that cannot tell them apart will report a figure it was
 * refused as a figure that is zero.
 */
async function readBlob(ctx, key) {
  if (!key) return { status: 'empty', value: null };
  const division = divisionForKey(key) || 'turf';
  if (!mayReadKey(ctx.authz, key, division)) return { status: 'denied', value: null, division };
  let rows;
  try {
    rows = await ctx.sql`SELECT value FROM app_data WHERE key = ${`${ctx.companyCode}:${key}`}`;
  } catch (err) {
    console.error(`[mathis] blob read failed for ${key}:`, err.message);
    return { status: 'error', value: null, division };
  }
  if (!rows.length || rows[0].value == null) return { status: 'empty', value: null, division };
  return { status: 'ok', value: rows[0].value, division };
}

const JOB_LIMITS = [
  'Profit means PROJECTED profit: contract minus projected FINAL cost. That is what every page in this application means by the word. Cost-to-date would flatter a half-spent job into looking twice as profitable as it will finish.',
  'GP earned to date (gpEarnedToDate) is the gross profit the work in place has earned so far, as a WIP schedule states it: the job is percentComplete done (cost to date over projected final cost), it has earned that share of its contract, and the cost to date comes off that. On a complete job it equals contract minus final cost. Its margin on earned revenue equals the projected margin by construction — what grows as work is done is the dollars. The pages label it "GP Earned to Date"; never compute contract minus cost-to-date and call it profit, which sets the whole contract against part of the cost and reported a job barely started as nearly all margin.',
  'A job with no contract value on file has UNKNOWN profit, shown as null. It is not a profit of zero and it is not a loss. Say the contract is missing.',
  'NEVER tell somebody a job they named does not exist unless `searchedEveryJob` is true in this digest. Without it you are looking at the most recent handful, and a job absent from those rows is almost certainly just outside that window — a real, open, pinned job. Look it up: call the figures tool again with `job` set to what they called it. "That is not a job" about a job on their screen is the worst answer this can give.',
  'These figures are TODAY only. This digest has no history in it, so nothing here answers "profit last quarter" or "is margin improving" — applying today\'s contract to an older period reports a fiction. Movement over time is a separate read: use get_job_history if it is offered, and if it is not, say the history does not exist rather than estimating.',
  'These figures may differ from the Executive report, which leaves out jobs set to Hide from rollup on their job cards, which this data does not, and can be narrowed to a year, quarter or month. If the user cites a different number from that page, both can be right.',
];

const PERSONAL_LIMITS = [
  'These are only this user\'s own timesheet entries, for the last 45 days. No other employee\'s hours are available and none should be described.',
  'Hours are hours. This data carries no pay rate and no dollar figure of any kind, so no question about pay, wages or labour cost can be answered from it.',
];

// Divisions Mathis can answer about today, and what to say about the rest.
// Naming the gap is the point: "we do not capture what a haul costs" is a
// true answer, while quoting trucking revenue as if it were profit is not.
// Every division now has a digest or a personal queue behind it. Kept, empty,
// because the next one added starts here — and because buildDigest still needs
// somewhere to look before falling back to a generic answer.
const NOT_YET = {};

// The tabs job money is tied to: no job page opens either below level 3.
const JOB_MONEY_TABS = Object.freeze(['cost', 'financials']);


module.exports = {
  FIELD_ONLY,
  TEXT_CAP,
  JOB_LIMITS,
  PERSONAL_LIMITS,
  NOT_YET,
  safeText,
  money,
  authzFrom,
  divisionScope,
  resolveDivision,
  canSeePay,
  levelFor,
  isFieldOnly,
  readBlob,
  JOB_PAGE_TABS,
  JOB_PAGE_NAME,
  JOB_MONEY_TABS,
  TAB_LABEL,
  LEVEL_NAME,
  isJobPage,
  jobTabsFor,
  tabVisible,
  tabWords,
  tabReason,
};
