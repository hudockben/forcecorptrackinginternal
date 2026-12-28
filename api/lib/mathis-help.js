'use strict';
/**
 * What the job pages actually look like, written down, at the asker's level.
 *
 * Mathis is a server endpoint. The browser sends a message, a division and a
 * thread id — no DOM, no screenshot, not a pixel — and the model has never
 * seen this codebase, which is private. So asked where a button is it had two
 * options: say it did not know, or invent a plausible menu path. It says it
 * does not know (rule 9), and that is correct but not useful.
 *
 * This is the third option: tell it, and tell it only what the asker's own
 * screen has (step 6, PR 6.1). The owner's rule is "match the pages": help
 * names only buttons the login has. A control the login lacks gets one
 * sentence naming the level it takes, with no button name and no menu path.
 *
 * How it is built:
 *   - CONTROLS is an inventory of the job-page controls the help names: the
 *     tabs, the menu items and the buttons. Each has the words the help uses
 *     for it (`mention`), the tab it sits on, the NEED that decides whether a
 *     login has it, and a `claim`, a literal string scripts/test-mathis.js
 *     greps for in each page (or in documents.js, which draws the Documents
 *     tab). Rename "+ New PO" and the suite fails.
 *   - Each topic is a list of sentences. A sentence names controls as
 *     {key}; it is served only when the login has every control it names
 *     (and every one in `uses`) and none in `unless`. {list:a,b} names the
 *     ones of a list the login has, {level:key} the level a control takes,
 *     in words, never its name.
 *   - needMet(authz, division, need) decides every need from the rules the
 *     pages and the actions already follow (tabVisible, levelFor through
 *     auth.capabilities, canSeePay, policy.allowed, payrollAccess,
 *     safetyCapabilities). An unknown need is not met: it fails closed, and
 *     scripts/test-mathis-help-levels.js fails on it.
 *
 * What it served is read back for the share ledger (./mathis-share.js
 * helpKeys): every control the text named, so a colleague reading a shared
 * conversation sees an answer that named "+ Add Delivery" only if they have
 * it too (hn:<division>:<need>, tab:<division>:<tab>).
 *
 * The four job pages are written up here; every other panel page (Trucking,
 * Dust Control, Quarry, Intercompany, Payroll, Timesheet, Executive,
 * Scheduler, Fuel, Fuel Admin, Driver, Quarry Sales and the Safety Center)
 * in ./mathis-help-pages.js, merged in below with its keys prefixed by its
 * division (step 6, PR 6.3). A division with nothing written up is not
 * offered the tool at all, and the model falls back to saying it cannot walk
 * anyone through that screen — which stays true rather than becoming a
 * guess. Served through a tool rather than the system prompt so it costs
 * nothing on the ordinary path.
 */

const ctx = require('./mathis-context');
const auth = require('./auth');
const policy = require('./mathis-actions/policy');
const OFFICE = require('./mathis-help-pages').PAGES;

// The pages every claim below is asserted against.
const JOB_PAGES = ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'];

// The job divisions, and the page each one is.
const JOB_PAGE_FOR = {
  turf:   'tracker.html',
  paving: 'paving.html',
  kiewit: 'kiewit-pinetree.html',
  mansio: 'kiewit-mansio.html',
};
const JOB_DIVISIONS = Object.keys(JOB_PAGE_FOR);
// The other panel pages (./mathis-help-pages.js).
const OFFICE_DIVISIONS = Object.keys(OFFICE);
// Divisions this file describes, and the page each one is. Anything else gets
// no help tool at all.
const PAGE_FOR = Object.freeze(Object.assign({}, JOB_PAGE_FOR,
  Object.fromEntries(OFFICE_DIVISIONS.map(d => [d, OFFICE[d].page]))));
const HELP_DIVISIONS = Object.keys(PAGE_FOR);
const isOffice = d => typeof d === 'string' && OFFICE_DIVISIONS.includes(d);

// The tabs each page has (mathis-context TAB_LABEL keys). 'bid' is the Bid
// Items view a job card opens. Infill Inventory and Procurement are Turf's
// alone, the CRM is Turf's and Paving's, the Construction Schedule is not on
// Paving's page.
const PAGE_TABS = (() => {
  const common = ['home', 'mob-entry', 'cost', 'info', 'schedule', 'po', 'docs', 'trucking',
    'equip', 'labor', 'scale', 'subcode', 'financials', 'customrpt', 'supplier', 'bid'];
  const kiewit = common.concat(['construction']);
  const office = Object.fromEntries(OFFICE_DIVISIONS.map(d => [d, OFFICE[d].tabs.map(t => t[0])]));
  return Object.assign({
    turf: common.concat(['construction', 'procurement', 'inventory', 'crm']),
    paving: common.concat(['crm']),
    kiewit,
    mansio: kiewit,
  }, office);
})();

// How each tab is found in its page's source: its button in the tab bar, or
// its item in a dropdown.
const TAB_CLAIM = {
  home: 'data-tab="home">Home</button>',
  'mob-entry': 'data-tab="mob-entry"',
  cost: 'data-tab="cost">Cost Tracking</button>',
  info: 'data-tab="info">Project Dashboard</button>',
  schedule: { turf: 'id="schedules-item-schedule"', paving: 'data-tab="schedule">', kiewit: 'id="schedules-item-schedule"', mansio: 'id="schedules-item-schedule"' },
  construction: 'id="schedules-item-construction"',
  po: 'data-tab="po">Purchase Orders</button>',
  procurement: 'data-tab="procurement">Procurement</button>',
  docs: 'data-tab="docs">',
  trucking: 'data-tab="trucking">',
  inventory: 'data-tab="inventory">Infill Inventory</button>',
  crm: 'data-tab="crm">CRM</button>',
  equip: 'id="analytics-item-equip"',
  labor: 'id="analytics-item-labor"',
  scale: 'id="analytics-item-scale"',
  subcode: 'id="analytics-item-subcode"',
  financials: 'id="analytics-item-financials"',
  customrpt: 'id="analytics-item-customrpt"',
  supplier: 'id="admin-item-supplier"',
};

/*
 * The controls the help names. kind: 'tab' (a tab or a dropdown item),
 * 'button', 'field', or 'gate' (no control of its own: a level the page
 * checks, named in no sentence, so it has no mention). need: one need for
 * every page, or one per division. divisions: the pages it is on (all four
 * when absent). tab: the tab it sits on. claim: a string in the page, or
 * { file, text } for a string in another file the page loads. gate: the
 * `perm` flag the page draws it behind, which the levels test checks against
 * the need on every page.
 */
const CONTROLS = (() => {
  const c = {};
  for (const [k, claim] of Object.entries(TAB_CLAIM)) {
    c[`tab.${k}`] = {
      kind: 'tab', tab: k, need: `tab:${k}`, claim,
      label: k === 'supplier' ? 'Suppliers' : ctx.TAB_LABEL[k],
      mention: k === 'supplier' ? '"Suppliers"' : `the ${ctx.TAB_LABEL[k]} tab`,
      divisions: JOB_DIVISIONS.filter(d => PAGE_TABS[d].includes(k)),
    };
  }
  Object.assign(c, {
    // The PO block draws both behind perm.canEdit, the division's own level
    // 2 and up. Central purchasing's carve-out (policy.allowed 'po.*') is the
    // Purchase Orders page's, not the job page's.
    'po.new':        { kind: 'button', label: '+ New PO', tab: 'po', need: 'edit', claim: '+ New PO',
      gate: /\$\{perm\.canEdit \? `<button class="btn btn-green" onclick="addPO\(\)">\+ New PO<\/button>` : ''\}/ },
    'po.delivery':   { kind: 'button', label: '+ Add Delivery', tab: 'po', need: 'edit', claim: '+ Add Delivery',
      gate: /\$\{perm\.canEdit \? `<button onclick="addPOLine\([^\n]*>\+ Add Delivery<\/button>` : ''\}/ },
    // The ✕ at the right end of an order's row deletes the order. Drawn
    // behind perm.canDeleteProject (level 3 and admin in the division). It
    // deletes through the list's save, which takes an order off the list only
    // at that level (mayRemoveOrders, api/purchase-orders.js); a level 2 save
    // keeps it. Central purchasing's level does not count on the job page,
    // as for "+ New PO" (po.delete_elsewhere below).
    'po.delete_order': { kind: 'button', label: '✕', tab: 'po', need: 'manage', claim: 'class="del-btn" data-tab="po" data-po-id=',
      gate: /\$\{perm\.canDeleteProject \? `<td style="padding:0\.25rem 0\.4rem;text-align:center"><button class="del-btn" data-tab="po" data-po-id="\$\{esc\(po\.id\)\}">&#10005;<\/button><\/td>` : '<td><\/td>'\}/ },
    // documents.js draws these from caps.canUpload, which the job pages set
    // to perm.canEdit (canUpload: perm.canEdit).
    'docs.upload':   { kind: 'button', label: 'Upload', tab: 'docs', need: 'edit',
      claim: { file: 'documents.js', text: '${caps.canUpload ? `<button id="fctdoc-upload"' }, gate: /canUpload: perm\.canEdit/ },
    'docs.folder':   { kind: 'button', label: '+ New Folder', tab: 'docs', need: 'edit',
      claim: { file: 'documents.js', text: '${caps.canUpload ? `<button id="fctdoc-newfolder" style="${S.btn}">+ New Folder</button>`' }, gate: /canUpload: perm\.canEdit/ },
    // The uploader's own, for OWN_TRASH_HOURS; an administrator gets Delete
    // instead (documents.js ownTrashLeft), so it is never an administrator's
    // and an administrator is never told of it. Shared, it is keyed by the
    // edit need: an administrator's Delete does more, and a reader (or an
    // owner promoted) with more access is never cut off at an answer.
    'docs.trash':    { kind: 'button', label: 'Move to trash', tab: 'docs', need: 'own_trash', shareNeed: 'edit',
      claim: { file: 'documents.js', text: '&#128465; Move to trash</button>' },
      gate: /canUpload: perm\.canEdit,\s*canManage: perm\.canDeleteProject,\s*canDelete: perm\.isAdmin,/ },
    // On every job card, with no level around it.
    'daily.open':    { kind: 'button', label: 'Daily Tracking →', tab: 'info', need: 'tab:info', claim: 'Daily Tracking &#8594;',
      gate: /^\s*<button class="btn btn-green"[^\n]*onclick="event\.stopPropagation\(\);openDailyView\('\$\{p\.id\}'\)">Daily Tracking &#8594;<\/button>\s*$/m },
    'daily.add_row': { kind: 'button', label: '+ Add Row', tab: 'info', need: 'edit', claim: 'id="daily-fs-add">+ Add Row</button>',
      gate: /addBtn\.style\.display = perm\.canEdit \? '' : 'none';/ },
    // Turf draws it for perm.canEdit, with a cost-free view at level 2; the
    // others for perm.canDeleteProject. Its need is the Bid Items view's tab.
    'bid.open':      { kind: 'button', label: 'Bid Items →', tab: 'info', need: 'tab:bid', claim: 'Bid Items &#8594;',
      gate: { turf: /^\s*\$\{perm\.canEdit \? `<button[^\n]*openBidView\([^\n]*Bid Items &#8594;/m,
        other: /^\s*\$\{perm\.canDeleteProject \? `<button[^\n]*openBidView\([^\n]*Bid Items &#8594;/m } },
    'bid.plan_day':  { kind: 'field', label: 'Plan / Day', tab: 'info', need: 'tab:bid', claim: '>Plan / Day</th>' },
    'prod.open':     { kind: 'button', label: 'Daily Production Rate →', tab: 'info',
      need: { turf: 'edit', paving: 'manage', kiewit: 'manage', mansio: 'manage' }, claim: 'Daily Production Rate &#8594;',
      gate: { turf: /^\s*\$\{perm\.canEdit \? `<button[^\n]*openProductionRateView\([^\n]*Daily Production Rate &#8594;/m,
        other: /^\s*\$\{perm\.canDeleteProject \? `<button[^\n]*openProductionRateView\([^\n]*Daily Production Rate &#8594;/m } },
    // openModal returns below level 3 whichever way it is reached (the Admin
    // menu, or Daily Tracking's button, which is removed there too).
    'lists.manage':  { kind: 'button', label: 'Manage Lists', need: 'cost', claim: 'onclick="openModal()">Manage Lists</button>',
      gate: /function openModal\(\) \{\n[^\n]*\n\s*if \(!perm\.canSeeJobCost\) return;/ },
    // Levels the pages check, named by no sentence.
    'can.view':   { kind: 'gate', need: 'view' },
    'can.edit':   { kind: 'gate', need: 'edit' },
    'can.manage': { kind: 'gate', need: 'manage' },
    'can.cost':   { kind: 'gate', need: 'cost' },
    'can.delete': { kind: 'gate', need: 'delete' },
    // Mathis's own delete card for an order (policy 'po.delete'): the
    // division's level 3 and admin, and central purchasing's, which deletes
    // on the Purchase Orders page rather than with the job page's ✕.
    'po.delete_elsewhere': { kind: 'gate', need: 'po.delete' },
  });
  for (const [k, v] of Object.entries(c)) {
    v.key = k;
    if (v.kind !== 'tab' && v.kind !== 'gate') v.mention = `"${v.label}"`;
    if (!v.divisions) v.divisions = JOB_DIVISIONS.slice();
  }
  // The other pages, each key prefixed with its division
  // ("trucking.haul.add_row"). A page's tabs come from its `tabs` list with
  // the need its tab bar is drawn for; can.view is the need that opens the
  // page at all (its first tab's, or plain view for a page with no tabs).
  for (const d of OFFICE_DIVISIONS) {
    const pg = OFFICE[d];
    const add = (k, v) => {
      const key = `${d}.${k}`;
      if (c[key]) throw new Error(`mathis-help: ${key} twice`);
      c[key] = Object.assign({ key, divisions: [d] }, v);
    };
    for (const [t, label, claim, need] of pg.tabs) {
      add(`tab.${t}`, { kind: 'tab', tab: t, need, claim, label, mention: `the ${label} tab` });
    }
    for (const [k, v] of Object.entries(pg.controls)) {
      const { label, tab, need, claim, gate } = v;
      add(k, Object.assign({ kind: 'button', label, need, claim, mention: `"${label}"` }, tab ? { tab } : {}, gate ? { gate } : {}));
    }
    add('can.view', { kind: 'gate', need: pg.tabs.length ? pg.tabs[0][3] : 'view' });
    for (const [k, need] of Object.entries(pg.gates || {})) add(k, { kind: 'gate', need });
  }
  return Object.freeze(c);
})();

/** The `perm` flag each page-level need is, for the levels test. */
const PERM_FOR_NEED = Object.freeze({
  view: '!perm.isSales', edit: 'perm.canEdit', manage: 'perm.canDeleteProject', cost: 'perm.canSeeJobCost', delete: 'perm.isAdmin',
  own_trash: 'perm.canEdit && !perm.isAdmin',
});

const inDivision = (key, division) => Boolean(CONTROLS[key]) && CONTROLS[key].divisions.includes(division);
const needOf = (key, division) => {
  const c = CONTROLS[key];
  if (!c) return null;
  return typeof c.need === 'string' ? c.need : (c.need[division] || null);
};
/*
 * The need a shared answer that named this control is keyed by: its own
 * need, or `shareNeed` where a higher level lacks the control only because
 * it has a bigger one (the uploader's "Move to trash" is an administrator's
 * Delete). Every share key must be met at every level above one that meets
 * it (scripts/test-mathis-help-levels.js part 7).
 */
const shareNeedOf = (key, division) => {
  const c = CONTROLS[key];
  return c && c.shareNeed ? c.shareNeed : needOf(key, division);
};

// A placeholder in a sentence: {key}, {list:a,b}, {level:key}, {mylevel}.
const PLACE_SRC = () => /\{(?:(list|level):)?([a-z][a-z0-9_.,:-]*)\}/g;
const PLACE = PLACE_SRC();
const joinWords = a => (a.length < 2 ? (a[0] || '') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);

// ── needMet ───────────────────────────────────────────────────────────────

// The Scheduler and Executive pages let in only a platform admin or a login
// whose role map names that division (scheduler.html hasAccess, executive.html
// hasExecAccess). An older account with no role map, holding either through
// users.divisions or the company's list, is turned away there, so their help
// is not given to it either.
const MAP_ONLY_PAGES = ['scheduler', 'executive'];
const pageLetsIn = (authz, d) => !MAP_ONLY_PAGES.includes(d) || authz.isPlatformAdmin === true
  || Boolean(authz.divisionRoles && typeof authz.divisionRoles === 'object'
    && authz.divisionRoles[d] && authz.divisionRoles[d] !== 'no_access');
const held = (authz, d) => Boolean(authz) && typeof d === 'string' && ctx.resolveDivision(d, authz) === d && pageLetsIn(authz, d);
const lazy = {};
const safetyOf = () => lazy.safety || (lazy.safety = require('./safety'));
const dispatchOf = () => lazy.dispatch || (lazy.dispatch = require('./dispatch-entries'));
const LEVEL_NEEDS = ['view', 'edit', 'manage', 'cost', 'delete', 'own_trash'];
const BOARD_WHEN = ['earlier', 'today', 'later'];
const whenOf = (need, prefix) => (need.startsWith(prefix) ? need.slice(prefix.length) : null);

/**
 * Whether a need is one this file knows. The levels test fails on any need
 * in CONTROLS that is not.
 */
function needKnown(need) {
  if (typeof need !== 'string' || !need) return false;
  if (LEVEL_NEEDS.includes(need)) return true;
  if (need.startsWith('tab:')) return Object.prototype.hasOwnProperty.call(ctx.TAB_LABEL, need.slice(4));
  if (need.startsWith('po.')) return Object.prototype.hasOwnProperty.call(policy.NEED, need);
  if (need.startsWith('trucking.board:')) return BOARD_WHEN.includes(need.slice('trucking.board:'.length));
  if (need.startsWith('scheduler.haul:')) return BOARD_WHEN.includes(need.slice('scheduler.haul:'.length));
  if (need.startsWith('div:')) return auth.ALL_DIVISIONS.includes(need.slice(4));
  return ['payroll.approve', 'payroll.code', 'fuel_admin', 'safety.manage', 'trucking.edit'].includes(need);
}

/**
 * Does this login meet `need` in `division`, now? Every rule is one the
 * pages or the actions already follow; none is a copy:
 *   tab:<key>                the page has that tab and tabVisible opens it
 *   view / edit / manage /   the division held, and its level: any but
 *   cost / delete            Turf's and Paving's sales level (the pages'
 *                            !perm.isSales), level 2 up
 *                            (capabilities canUpload, perm.canEdit), level 3
 *                            up (canManage, perm.canDeleteProject), level 3
 *                            and admin (canSeePay, perm.canSeeJobCost), admin
 *                            (canDelete, perm.isAdmin)
 *   own_trash                may upload and is not an administrator (the
 *                            uploader's own Move to trash; documents.js
 *                            ownTrashLeft gives an administrator Delete)
 *   po.<kind>                policy.allowed (central purchasing included)
 *   payroll.approve / .code  payrollAccess
 *   fuel_admin               holds the grant
 *   safety.manage            safetyCapabilities().canManage
 *   trucking.edit            Trucking level 2 up
 *   trucking.board:<when>    the board's own date window (trucking.html
 *                            schedReach): today and later level 2 up, an
 *                            earlier day level 3 and admin
 *   scheduler.haul:<when>    a haul on the crew Scheduler (scheduler.html
 *                            haulInReach; dispatch-entries reachOf 'call'):
 *                            'from' reaches today and later, 'any' every day
 *   div:<division>           holds that other division too (quarry-sales.html
 *                            canSeeCompany: a Quarry login sees Everyone's)
 * On a page other than a job page, view is the division held (those pages
 * have no sales level) and cost is canSeePay, level 3 and admin. On the
 * Scheduler and Executive pages a division is held only through the role map
 * or as a platform admin, as those pages' own guards let a login in.
 * Anything else, or a check that throws: false.
 */
function needMet(authz, division, need) {
  try {
    if (!authz || typeof need !== 'string' || !needKnown(need)) return false;
    if (need.startsWith('tab:')) {
      const tab = need.slice(4);
      return ctx.isJobPage(division) && PAGE_TABS[division].includes(tab) && ctx.tabVisible(authz, division, tab);
    }
    if (LEVEL_NEEDS.includes(need)) {
      if (!held(authz, division)) return false;
      const caps = auth.capabilities(authz, division);
      // Only Turf's and Paving's pages have a sales level (perm.isSales);
      // Kiewit's read a level they do not know as level 1, as JOB_PAGE_TABS
      // does (a sales setting there is no access when the roles are read).
      // The other pages have no sales level at all: a sales setting there is
      // no access (accessFromRow reads it as no_access), so one met here
      // fails closed.
      if (need === 'view') {
        return isOffice(division) ? caps.level !== auth.SALES_LEVEL
          : !(caps.level === auth.SALES_LEVEL && auth.SALES_DIVISIONS.includes(division));
      }
      if (need === 'edit') return caps.canUpload === true;
      if (need === 'manage') return caps.canManage === true;
      if (need === 'cost') return ctx.canSeePay(authz, division) === true;
      if (need === 'own_trash') return caps.canUpload === true && caps.canDelete !== true;
      return caps.canDelete === true;
    }
    if (need.startsWith('po.')) return policy.allowed(authz, need, division).ok === true;
    if (need === 'payroll.approve') return auth.payrollAccess(authz).canApprove === true;
    if (need === 'payroll.code') return auth.payrollAccess(authz).canCode === true;
    if (need === 'fuel_admin') return held(authz, 'fuel_admin');
    if (need === 'safety.manage') return safetyOf().safetyCapabilities(authz).canManage === true;
    if (need === 'trucking.edit') return held(authz, 'trucking') && auth.capabilities(authz, 'trucking').canUpload === true;
    if (need.startsWith('trucking.board:')) {
      if (!held(authz, 'trucking')) return false;
      const caps = auth.capabilities(authz, 'trucking');
      return need.endsWith(':earlier') ? caps.canManage === true : caps.canUpload === true;
    }
    const haul = whenOf(need, 'scheduler.haul:');
    if (haul) {
      if (!held(authz, 'scheduler')) return false;
      const reach = dispatchOf().reachOf(authz, 'call');
      return reach === 'any' || (reach === 'from' && haul !== 'earlier');
    }
    if (need.startsWith('div:')) return held(authz, need.slice(4));
    return false;
  } catch {
    return false;
  }
}

// ── The level a control takes, in words ───────────────────────────────────

const RANK_WORDS = { level1: 'level 1 or above', level2: 'level 2 or above', level3: 'level 3 or admin' };

/**
 * "level 2 or above", for a need on a job page; null when it cannot be said.
 * On the ladder the asker is on: a tab the sales level also opens is not
 * put as "(or the sales level)", a level the asker does not hold (a sales
 * asker has every such tab, so is never told what one takes).
 */
function levelWords(division, need) {
  if (isOffice(division)) return officeLevelWords(need);
  if (!ctx.isJobPage(division) || typeof need !== 'string' || !needKnown(need)) return null;
  if (need === 'view') return RANK_WORDS.level1;
  if (need === 'edit' || need === 'own_trash') return RANK_WORDS.level2;
  if (need === 'manage' || need === 'cost') return RANK_WORDS.level3;
  if (need === 'delete') return 'an administrator';
  if (need.startsWith('tab:')) {
    const tab = need.slice(4);
    const t = ctx.JOB_PAGE_TABS[division];
    return t.level1.includes(tab) ? RANK_WORDS.level1 : t.level2.includes(tab) ? RANK_WORDS.level2 : RANK_WORDS.level3;
  }
  if (need.startsWith('po.')) {
    const n = policy.NEED[need];
    return n === 'canUpload' ? RANK_WORDS.level2 : n === 'canManage' ? 'level 3 or above' : null;
  }
  return null;
}

/*
 * The same on the other pages, for the needs a sentence there puts a level
 * on. A grant (Payroll's approver, Fuel Admin, another division) has no
 * level to name, and a level-free need has nothing to say: null, and the
 * sentence is not served.
 */
function officeLevelWords(need) {
  if (typeof need !== 'string' || !needKnown(need)) return null;
  if (need === 'edit' || need === 'trucking.edit') return RANK_WORDS.level2;
  if (need === 'manage' || need === 'cost' || need === 'safety.manage') return RANK_WORDS.level3;
  if (need === 'delete') return 'an administrator';
  const when = whenOf(need, 'trucking.board:') || whenOf(need, 'scheduler.haul:');
  if (when) return when === 'earlier' ? RANK_WORDS.level3 : RANK_WORDS.level2;
  return null;
}

const MY_LEVEL = { sales: 'the sales level', level1: 'level 1', level2: 'level 2', level3: 'level 3', admin: 'the admin level' };
/** "Turf Management", "Trucking", "the Safety Center": where a level is held. */
const pageName = d => (isOffice(d) ? OFFICE[d].name : ctx.JOB_PAGE_NAME[d]);

// ── The topics ────────────────────────────────────────────────────────────
/*
 * summary: what the topic is about, for the tool's description. It is the
 * same at every level (only which topics are listed follows the level), so
 * it names no change and no figure a level may lack. claims:
 * strings the topic's plain words depend on that no control carries, grepped
 * in every page like a control's claim. sentences: { text, uses?, unless?,
 * divisions? } (see the header).
 */
const ALL_TABS_LIST = ['tab.home', 'tab.mob-entry', 'tab.cost', 'tab.info', 'tab.schedule', 'tab.construction', 'tab.po',
  'tab.procurement', 'tab.docs', 'tab.trucking', 'tab.inventory', 'tab.crm', 'tab.equip', 'tab.customrpt'].join(',');
const JOB_TOPICS = {
  purchase_orders: {
    summary: 'purchase orders and their delivery lines',
    claims: [],
    sentences: [
      { text: 'Purchase orders are on {tab.po} in the tab bar.' },
      { text: 'Each order shows its PO number, title, supplier, job, cost code and sub-code, and its delivery lines with quantity, unit cost and tax; the order\'s value is those lines added up.', uses: ['tab.po'] },
      { text: '{po.new} at the top of the list creates one: it takes a PO number, a title, a supplier, a job, and a cost code and sub-code.' },
      { text: 'Deliveries are recorded on the order itself: open the order from the list, then use {po.delivery} to add a line with quantity, unit cost and tax.' },
      { text: 'Your level can open each order and read its lines, but creating an order or adding a delivery takes {level:po.new}.', uses: ['tab.po'], unless: ['po.new', 'po.delivery'] },
      { text: 'To delete an order, use {po.delete_order} at the right end of its row, then "Yes"; a delivery entered on a Daily Tracking row stays on its job.' },
      { text: 'Deleting an order takes {level:po.delete_order}.', uses: ['tab.po'], unless: ['po.delete_order', 'po.delete_elsewhere'] },
      { text: 'On this tab deleting an order takes {level:po.delete_order}; your Purchasing level deletes orders on the Purchase Orders page.', uses: ['tab.po', 'po.delete_elsewhere'], unless: ['po.delete_order'] },
    ],
  },

  documents: {
    summary: 'job paperwork and the folders it is kept in',
    claims: ['id="docs-proj"'],
    sentences: [
      { text: 'Paperwork is on {tab.docs}.' },
      { text: 'The "Job" picker at the top chooses which job\'s files you see; its first option is General / Non-Job, for anything that belongs to no job.', uses: ['tab.docs'] },
      { text: 'Each job gets the same folders, made for it: Contract, Change Orders, Permits & Insurance, Submittals, Safety, Photos, Repairs and Closeout, plus a Purchase Orders folder with one subfolder per PO.', uses: ['tab.docs'] },
      { text: '{docs.upload} adds files to the folder you are in, and {docs.folder} adds a folder of your own beside the standard ones.' },
      { text: 'Whoever uploaded a file can move it to the trash within 24 hours of uploading it, with {docs.trash} on the file; deleting anything else needs an administrator.', unless: ['can.delete'] },
      { text: 'Your level can delete any file, and restore a deleted one.', uses: ['tab.docs', 'can.delete'] },
      { text: 'A deleted file stays in the trash for 30 days, and only an administrator can restore it, so a mistaken delete can be undone within the month.', uses: ['tab.docs'] },
      { text: 'Your level can open and download the files; uploading, adding folders and moving your own upload to the trash take {level:docs.upload}.', uses: ['tab.docs'], unless: ['docs.upload'] },
    ],
  },

  daily_tracking: {
    summary: 'a job\'s daily rows of production, labor and equipment',
    claims: [],
    sentences: [
      { text: 'Daily rows are entered per job, not from a tab: find the job\'s card on {tab.info} and use its {daily.open} button.' },
      { text: '{bid.open} on the same card opens the job\'s bid.' },
      { text: '{prod.open} on the same card opens the job\'s daily production rate.' },
      { text: 'Inside Daily Tracking, {daily.add_row} adds one row, and the box next to it adds several at once.' },
      { text: 'A row carries a date, a cost code and sub-code, an employee with their hours, a machine with its hours, and material; one row can carry both a person and a machine.', uses: ['daily.open'] },
      { text: 'Your level can open a job\'s Daily Tracking and read its rows; entering rows takes {level:daily.add_row}.', uses: ['daily.open'], unless: ['daily.add_row'] },
      { text: 'These rows are what a job\'s actual cost is made of, so equipment and labor figures are a breakdown of that cost, not something to add to it. Your level sees each row\'s pay rate, unit cost and what it cost.', uses: ['daily.open', 'can.cost'] },
      { text: 'Pay rates, unit costs and what each row cost take {level:can.cost}: your view shows the dates, hours, quantities, machines and material without them, and its export leaves them out.', uses: ['daily.open'], unless: ['can.cost'] },
      { text: 'In Bid Items your level sees no prices, budgets or cost totals, and can still change quantities, start and target dates, {bid.plan_day} and change orders, and add lines; pricing a line, and removing a line that has a price, take {level:can.cost}.', uses: ['bid.open'], unless: ['can.cost'], divisions: ['turf'] },
      { text: 'Opening a job\'s bid takes {level:bid.open}.', uses: ['tab.info'], unless: ['bid.open'] },
      { text: 'Opening a job\'s daily production rate takes {level:prod.open}.', uses: ['tab.info'], unless: ['prod.open'] },
      { text: 'A job\'s daily rows take {level:tab.info}.', unless: ['tab.info'] },
    ],
  },

  lists_and_rates: {
    summary: 'the pick lists (employees, equipment, job classes) and the supplier list, and the level they take',
    // Manage Lists' Employees and Equipment tabs, which the text names.
    claims: ['id="items-employees"', 'data-key="employees"', 'data-key="equipment"'],
    sentences: [
      { text: 'Employees, equipment, job classes, field types and the other pick lists are all edited in one place, {lists.manage}: from the Admin ▾ menu in the tab bar, or its button in a job\'s Daily Tracking.' },
      { text: 'Its Employees tab is where a person\'s job class and their two pay rates live, Non-PW and PW; which one applies is the job\'s prevailing-wage flag, not the person\'s.', uses: ['lists.manage'] },
      { text: 'Its Equipment tab holds each machine\'s hourly unit cost.', uses: ['lists.manage'] },
      { text: 'The supplier list has its own entry in the same Admin ▾ menu, {tab.supplier}.' },
      { text: 'Editing employees, equipment and the other pick lists takes {level:lists.manage}, and below that no pay rate shows anywhere on the page.', unless: ['lists.manage'] },
      { text: 'The supplier list takes {level:tab.supplier}.', unless: ['tab.supplier'] },
    ],
  },

  access_levels: {
    summary: 'what each permission level can see and do on this page',
    claims: ['canDeleteProject', 'visibleTabs'],
    sentences: [
      { text: 'Levels are set per division; this login is at {mylevel}.' },
      { text: `Your level opens {list:${ALL_TABS_LIST}}.`, unless: ['can.manage'] },
      { text: 'Your level opens every tab, including Cost Tracking, all of Analytics and the Admin menu, sees every cost figure and the Daily Summary, and can delete a project.', uses: ['can.manage', 'can.cost'] },
      { text: 'Your level can also enter and edit daily rows, purchase orders and uploads, and mark schedule lines complete.', uses: ['can.edit'], unless: ['can.manage'] },
      { text: 'Your level can look but not change anything on this page; making changes takes {level:can.edit}.', unless: ['can.edit', 'tab.crm'] },
      { text: 'Your level works in {tab.crm}; everything else here is to look at, and making changes takes {level:can.edit}.', unless: ['can.edit'] },
      { text: 'Below level 3 no job page shows what a job costs: no bid budgets, bid unit costs, projected cost or profit, pay rates, or what a daily entry cost. Contract value, invoices and retention stay visible to your level, as do Trucking\'s rates and totals.', uses: ['can.view'], unless: ['can.cost'] },
      { text: 'The sales level sees which jobs there are, not their contract, cost or profit figures, and no truck rates or totals.', unless: ['can.view'] },
      { text: 'Purchase-order prices are visible at every level that sees Purchase Orders.', uses: ['tab.po'] },
      { text: 'Anyone who may upload can move their own upload to the trash within 24 hours of uploading it; an administrator also deletes and restores documents.', uses: ['tab.docs'] },
      { text: '{tab.procurement} is each job\'s material buy-out sheet: level 1 can look at it and export it, level 2 and up edit it and send bid lines to it, and the sales level does not see it.', divisions: ['turf'] },
      { text: 'Under Analytics ▾ your level opens {tab.equip}, with machine hours but no costs, and {tab.customrpt}, with the customer columns only.', unless: ['can.cost'], divisions: ['paving', 'kiewit', 'mansio'] },
      { text: '{tab.home} shows no job costs at your level.', unless: ['can.cost'] },
      { text: 'The construction schedule takes {level:tab.construction}.', unless: ['tab.construction'] },
      { text: 'Mathis answers within what the asking person holds: the figures it will not show are the same ones their own screen will not show.' },
    ],
  },

  finding_things: {
    summary: 'the layout of the tab bar and what is behind each dropdown',
    claims: [],
    sentences: [
      { text: 'The tab bar runs across the top; your level has {list:tab.home,tab.cost,tab.info,tab.po,tab.procurement,tab.docs,tab.trucking,tab.inventory,tab.crm}.' },
      { text: '{tab.schedule} and {tab.construction} sit behind the Schedules ▾ dropdown.', divisions: ['turf', 'kiewit', 'mansio'] },
      { text: '{tab.schedule} sits behind the Schedules ▾ dropdown.', unless: ['tab.construction'], divisions: ['turf', 'kiewit', 'mansio'] },
      { text: '{tab.schedule} is its own tab in the bar, not in a dropdown.', divisions: ['paving'] },
      { text: 'Analytics ▾ holds {list:tab.equip,tab.labor,tab.scale,tab.subcode,tab.financials,tab.customrpt}.' },
      { text: 'The Admin ▾ menu holds {list:tab.supplier,lists.manage}.' },
      { text: 'A job\'s own views open from its card on {tab.info}, not from the tab bar: {list:daily.open,bid.open,prod.open}.' },
      { text: 'On a phone, {tab.mob-entry} is where a day\'s work is entered.', uses: ['can.edit'] },
      { text: 'On a phone your level sees {tab.mob-entry}; submitting an entry takes {level:can.edit}.', unless: ['can.edit'] },
      { text: '{tab.procurement} sits right of Purchase Orders: pick a job there to track buying its materials.', divisions: ['turf'] },
      { text: 'Tabs a level cannot use are hidden rather than disabled, so a missing tab means missing permission, not a bug.' },
    ],
  },
};

// The topic for the tab the user is on (topic this_tab), once that tab has
// been checked with tabVisible.
const THIS_TAB = 'this_tab';
const TAB_TOPIC = Object.freeze({ po: 'purchase_orders', docs: 'documents', info: 'daily_tracking', supplier: 'lists_and_rates' });

/*
 * The other pages' topics, with every control a sentence names prefixed by
 * its division, as CONTROLS is: {haul.add_row} on Trucking is
 * {trucking.haul.add_row} here.
 */
const OFFICE_TOPICS = (() => {
  const out = {};
  for (const d of OFFICE_DIVISIONS) {
    const pre = k => `${d}.${k}`;
    const text = t => t.replace(PLACE_SRC(), (all, kind, arg) => {
      if (!kind) return arg === 'mylevel' ? all : `{${pre(arg)}}`;
      return `{${kind}:${arg.split(',').map(pre).join(',')}}`;
    });
    out[d] = Object.fromEntries(Object.entries(OFFICE[d].topics).map(([name, t]) => [name, {
      summary: t.summary,
      claims: t.claims.slice(),
      sentences: t.sentences.map(s => Object.assign({ text: text(s.text) },
        s.uses ? { uses: s.uses.map(pre) } : {}, s.unless ? { unless: s.unless.map(pre) } : {})),
    }]));
  }
  return Object.freeze(out);
})();
/** The topics written for a division's page. */
const topicsOf = d => (isOffice(d) ? OFFICE_TOPICS[d] : JOB_DIVISIONS.includes(d) ? JOB_TOPICS : {});
/** The tab → topic table for a division's page. */
const tabTopicsOf = d => (isOffice(d) ? OFFICE[d].tabTopic : JOB_DIVISIONS.includes(d) ? TAB_TOPIC : {});

// ── Rendering ─────────────────────────────────────────────────────────────


/** A memo of what this login has in this division: key → boolean. */
function haveOf(authz, division) {
  const memo = new Map();
  return key => {
    if (!memo.has(key)) memo.set(key, inDivision(key, division) && needMet(authz, division, needOf(key, division)));
    return memo.get(key);
  };
}

/** One sentence at this level: { text, uses } or null. */
function renderSentence(s, authz, division, have) {
  if (s.divisions && !s.divisions.includes(division)) return null;
  const uses = new Set(s.uses || []);
  for (const m of s.text.matchAll(PLACE)) if (!m[1] && m[2] !== 'mylevel') uses.add(m[2]);
  for (const k of uses) if (!have(k)) return null;
  for (const k of s.unless || []) if (have(k)) return null;
  let ok = true;
  const text = s.text.replace(PLACE, (all, kind, arg) => {
    if (!kind) {
      if (arg === 'mylevel') {
        const lvl = ctx.levelFor(authz, division);
        return `${MY_LEVEL[lvl] || 'a level of its own'} in ${pageName(division)}`;
      }
      return CONTROLS[arg].mention;
    }
    if (kind === 'list') {
      const got = arg.split(',').filter(k => have(k));
      if (!got.length) { ok = false; return ''; }
      got.forEach(k => uses.add(k));
      return joinWords(got.map(k => CONTROLS[k].mention));
    }
    // level: the level the control takes, never its name.
    const words = inDivision(arg, division) ? levelWords(division, needOf(arg, division)) : null;
    if (!words) { ok = false; return ''; }
    return `${words} in ${pageName(division)}`;
  });
  // A sentence may open with a control's words ("the Home tab ..."). The
  // read back matches them in any case.
  return ok ? { text: text.charAt(0).toUpperCase() + text.slice(1), uses: [...uses] } : null;
}

/**
 * Whether this login holds a division this file writes up (on a page other
 * than a job page, at a level that page opens: never a sales setting).
 */
function writtenFor(authz, division) {
  if (!HELP_DIVISIONS.includes(division) || !held(authz, division)) return false;
  return !isOffice(division) || needMet(authz, division, 'view');
}

/**
 * Whether this login's page shows this tab: on a job page tabVisible, on the
 * others the need its tab button is drawn for.
 */
function tabOpen(authz, division, tab) {
  if (typeof tab !== 'string' || !tab || !(PAGE_TABS[division] || []).includes(tab)) return false;
  if (isOffice(division)) return needMet(authz, division, needOf(`${division}.tab.${tab}`, division));
  return needMet(authz, division, `tab:${tab}`);
}

/** The topic a validated tab stands for, or null. */
function tabTopic(authz, division, tab) {
  const t = typeof tab === 'string' ? tab : '';
  const table = tabTopicsOf(division);
  if (!t || !Object.prototype.hasOwnProperty.call(table, t)) return null;
  if (isOffice(division) ? !tabOpen(authz, division, t) : !needMet(authz, division, `tab:${t}`)) return null;
  return table[t];
}

function renderTopic(authz, division, topic) {
  const topics = topicsOf(division);
  const t = Object.prototype.hasOwnProperty.call(topics, topic) ? topics[topic] : null;
  if (!t) return null;
  const have = haveOf(authz, division);
  const parts = t.sentences.map(s => renderSentence(s, authz, division, have)).filter(Boolean);
  if (!parts.length) return null;
  return { text: parts.map(p => p.text).join(' '), uses: [...new Set(parts.flatMap(p => p.uses))] };
}

/**
 * The topics this login has anything written about in this division, at
 * its level: this_tab first when the tab it is on (checked with tabVisible)
 * has a topic with text.
 */
function topicsFor(authz, division, opts = {}) {
  if (!writtenFor(authz, division)) return [];
  const out = Object.keys(topicsOf(division)).filter(t => renderTopic(authz, division, t));
  const mine = tabTopic(authz, division, opts.tab);
  return mine && out.includes(mine) ? [THIS_TAB].concat(out) : out;
}

/** What a topic is about, for the tool's description. */
function aboutOf(topic, authz, division, opts = {}) {
  const topics = topicsOf(division);
  if (topic === THIS_TAB) {
    const mine = tabTopic(authz, division, opts.tab);
    return mine ? `the tab they are on: ${topics[mine].summary}` : null;
  }
  return Object.prototype.hasOwnProperty.call(topics, topic) ? topics[topic].summary : null;
}

const LIMITS = Object.freeze([
  'This is everything written down about this screen. It is not a view of the page — you cannot see it. If the question needs a detail that is not in the text above, say that much is not written down rather than filling it in.',
  'It describes the job pages, which are laid out the same. Do not describe any other division\'s screen from it.',
  'It is written for this login\'s level and names only the controls this login has. Where it says something takes a level, say that, and never name a button or a menu path for it.',
]);
/** The limits for a division's page: the second line says which screen it is. */
const limitsFor = d => (isOffice(d) ? [LIMITS[0], OFFICE[d].limit, LIMITS[2]] : LIMITS.slice());

/**
 * One topic's help at this login's level, or null: a division not written
 * up or not held, a topic that does not exist, or one with nothing at this
 * level. `uses` lists every control the text names (and the levels it
 * stands on), for the share ledger; it is never shown to the model.
 */
function helpFor(authz, division, topic, opts = {}) {
  if (!writtenFor(authz, division)) return null;
  let name = String(topic || '');
  if (name === THIS_TAB) {
    name = tabTopic(authz, division, opts.tab);
    if (!name) return null;
  }
  const topics = topicsOf(division);
  if (!Object.prototype.hasOwnProperty.call(topics, name)) return null;
  const r = renderTopic(authz, division, name);
  if (!r) return null;
  return { topic: name, about: topics[name].summary, text: r.text, limits: limitsFor(division), uses: r.uses };
}

// ── Read back, for the share ledger ───────────────────────────────────────

/**
 * The controls a served text names, checked against the list it came with:
 * every entry a control of that page, and every control whose words are in
 * the text on the list. null when the two disagree (the ledger then keeps
 * the answer to its owner).
 */
function readBack(division, text, uses) {
  if (!HELP_DIVISIONS.includes(division) || typeof text !== 'string' || !Array.isArray(uses)) return null;
  const list = [...new Set(uses)];
  if (!list.every(k => typeof k === 'string' && inDivision(k, division) && needOf(k, division))) return null;
  const low = text.toLowerCase();
  for (const c of Object.values(CONTROLS)) {
    if (c.mention && c.divisions.includes(division) && low.includes(c.mention.toLowerCase()) && !list.includes(c.key)) return null;
  }
  return list;
}

/**
 * The share keys for the controls a help answer named: the tab each sits on
 * (tab:<d>:<tab>) and its need (tab:<d>:<tab> for a tab need, otherwise
 * hn:<d>:<need>; shareNeedOf), each once. The other pages' tabs are not
 * tabVisible's (it opens every tab of them to any holder), so there a
 * control is keyed by its need alone, and a tab by the need it is drawn for.
 */
function keysForUses(division, uses) {
  const out = new Set();
  for (const k of uses) {
    const c = CONTROLS[k];
    if (c.tab && ctx.isJobPage(division)) out.add(`tab:${division}:${c.tab}`);
    const need = shareNeedOf(k, division);
    out.add(need.startsWith('tab:') ? `tab:${division}:${need.slice(4)}` : `hn:${division}:${need}`);
  }
  return [...out];
}

// ── The stale job an older widget sends ───────────────────────────────────
/*
 * A widget from before 6.1 sends the Documents tab's job on every tab
 * (docsProjectId is set there and cleared only when the job is deleted), so
 * "how is this job doing" on Purchase Orders named a job picked on Documents
 * hours before. The server drops pageContext.job on a job-page tab from
 * which none of the three full-screen job views (Daily Tracking, Bid Items,
 * Daily Production Rate) can be open, other than Documents. They open from
 * the job cards on the Project Dashboard (and a copied bid lands back in
 * Bid Items there), from a Trucking time report row at level 3 and admin
 * (the page draws that link only where Cost Tracking is open), and from the
 * Scale of Economy chart's dots. scripts/test-mathis-help-openers.js holds
 * this table to the pages' callers of the three openers.
 */
const JOB_VIEW_TABS = Object.freeze({ info: null, scale: null, trucking: 'cost', docs: null });
const KNOWN_PAGE_TABS = Object.keys(ctx.TAB_LABEL).concat(['calc', 'schedest']);

/** Whether a job named in an older widget's hint may still be open on this tab. */
function jobMayBeOpen(authz, division, tab) {
  if (!ctx.isJobPage(division)) return true;
  const t = typeof tab === 'string' ? tab : '';
  // A tab this file does not know (or none) is not judged.
  if (!t || !KNOWN_PAGE_TABS.includes(t)) return true;
  if (!Object.prototype.hasOwnProperty.call(JOB_VIEW_TABS, t)) return false;
  const also = JOB_VIEW_TABS[t];
  return !also || ctx.tabVisible(authz, division, also);
}

module.exports = {
  JOB_PAGES, PAGE_FOR, HELP_DIVISIONS, JOB_DIVISIONS, OFFICE_DIVISIONS, PAGE_TABS, TAB_CLAIM, CONTROLS, PERM_FOR_NEED,
  JOB_TOPICS, OFFICE_TOPICS, THIS_TAB, TAB_TOPIC, LIMITS, JOB_VIEW_TABS,
  needKnown, needMet, needOf, shareNeedOf, levelWords, topicsOf, tabTopicsOf, limitsFor, pageName, tabOpen,
  topicsFor, aboutOf, helpFor, readBack, keysForUses, jobMayBeOpen,
};
