#!/usr/bin/env node
'use strict';
/**
 * New buttons on the tabs Mathis's help writes about (step 6, PR 6.1, 6.3).
 *
 * Run: node scripts/test-mathis-help-coverage.js
 *
 * Help that names only the buttons a login has is only as good as the list
 * of buttons it knows. A button added later to a tab the help describes,
 * that changes something, is one the help says nothing about — or worse, one
 * a level that lacks it could be walked towards by an old sentence.
 *
 * So on the job pages (tracker.html, paving.html, kiewit-pinetree.html,
 * kiewit-mansio.html), on the tabs with a help topic, every button whose
 * text starts with "+", New, Add, Delete, Approve, Archive, Export or
 * Restore is either in the help's inventory (api/lib/mathis-help.js
 * CONTROLS) or on the ignore list below WITH a one-line reason. Checked
 * only where the help writes (not across each ~50k-line page):
 *   po        the Purchase Orders tab (renderPOTab)
 *   info      the Project Dashboard: its toolbar (renderProjectsTab), the
 *             job cards (projectCardHTML) with the bid, daily and PO tables
 *             drawn into them (renderBidTable, renderDailyTable,
 *             renderProjectPOs), Turf's archived jobs under them
 *             (_projArchiveHTML), and the three full-screen views a card
 *             opens (Daily Tracking, Bid Items, Daily Production Rate)
 *   docs      the Documents tab (renderDocsTab, and documents.js, which
 *             draws it)
 *   supplier  the Suppliers tab (renderSupplierTab; this_tab there is the
 *             lists_and_rates topic)
 * Every tab with a this_tab topic (mathis-help TAB_TOPIC) has a region
 * here. A button not in the snapshot fails the run until it is written up
 * or ignored with a reason; an entry without a reason fails; a snapshot
 * entry no longer found is only reported.
 *
 * The same on Payroll and Fuel Admin (6.3), where every tab has a help
 * topic, so the region is the whole page (the tabs, their bars and windows,
 * and the rows and reports it draws): each such button is a control of that
 * page's inventory (CONTROLS "payroll.*", "fuel_admin.*") or ignored with a
 * reason.
 */

const fs = require('fs');
const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
delete process.env.ANTHROPIC_API_KEY;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '\n      ' + String(detail).slice(0, 900) : ''}`); }
}

const help = require(root('api/lib/mathis-help.js'));

// Each button found today: the control that writes it up, or why the help
// leaves it out (one line).
const SNAPSHOT = {
  po: {
    '+ New PO': { inventory: 'po.new' },
    '+ Add Delivery': { inventory: 'po.delivery' },
    'Export CSV': { ignore: 'Exports the list this login already sees; it changes nothing and the help names no export.' },
  },
  info: {
    '+ Add Row': { inventory: 'daily.add_row' },
    '+ Add': { ignore: 'Daily Tracking\'s add-several box; the help calls it "the box next to it" only beside "+ Add Row", at the same level.' },
    '+ Add Item': { ignore: 'Bid Items\' add-a-line button; the help says level 2 can "add lines" in Turf\'s Bid Items without naming it.' },
    'Export CSV': { ignore: 'Daily Tracking\'s export; the help says what it leaves out below level 3 and names no button.' },
    'Delete Project': { ignore: 'Not written up as a step; access_levels tells level 3 it "can delete a project" without naming the button.' },
    'Archive Job': { ignore: 'Turf\'s archive, level 3 and up; not written up, so the help names nothing about it.' },
    '+ Add Project': { ignore: 'The Project Dashboard toolbar\'s, level 3 and up (perm.canDeleteProject); not written up, so no sentence names it.' },
    'Restore': { ignore: 'Turf\'s archived-jobs list, level 3 and up (perm.canDeleteProject); not written up, so no sentence names it.' },
    'Delete for Good': { ignore: 'Turf\'s archived-jobs list, level 3 and up (perm.canDeleteProject); not written up, so no sentence names it.' },
    '+ Sub Code': { ignore: 'Bid Items\' add-a-sub-code button; the help says level 2 can "add lines" in Turf\'s Bid Items without naming it.' },
  },
  docs: {
    '+ New Folder': { inventory: 'docs.folder' },
    'Delete': { ignore: 'The administrator\'s Delete; the help tells an administrator it can delete any file without naming the button.' },
    'Restore': { ignore: 'The administrator\'s Restore in the trash; the help tells an administrator it can restore a deleted file without naming it.' },
  },
  supplier: {
    '+ Add Supplier': { ignore: 'On the Suppliers tab, which takes level 3; the help names that tab, never a button on it.' },
  },
  // Payroll: everything on the page is an approver's (a coder is sent to
  // coding.html before it draws), so no button here is a level's alone.
  payroll: {
    'Approve Selected': { inventory: 'payroll.approve_selected' },
    'Approve All Submitted': { inventory: 'payroll.approve_all' },
    'Approve': { inventory: 'payroll.approve_one' },
    'Approve & Inject': { inventory: 'payroll.inject' },
    'Delete': { inventory: 'payroll.delete' },
    'Export to Excel': { inventory: 'payroll.rpt.excel' },
    'Export CSV': { inventory: 'payroll.audit.csv' },
    '+ Add labor row': { ignore: 'A row inside the split window that approving opens; the help names the window and "Approve & Inject", not its row buttons.' },
    '+ Add travel row': { ignore: 'A row inside the split window that approving opens; the help names the window and "Approve & Inject", not its row buttons.' },
    'Approve & Add': { ignore: 'The save of the trucking window an approval opens; the help says approval opens a window first, and every approver has it.' },
    '+ machine': { ignore: 'Adds a machine to a row of the bulk approve window, a detail of approving that every approver has; not named.' },
  },
  // Fuel Admin: one grant, the same buttons for everyone who has it.
  fuel_admin: {
    'Approve Selected': { inventory: 'fuel_admin.approve_selected' },
    'Approve All Submitted': { inventory: 'fuel_admin.approve_all' },
    'Approve': { inventory: 'fuel_admin.approve_one' },
    'Delete': { inventory: 'fuel_admin.delete' },
    'Add Vehicle': { inventory: 'fuel_admin.add_vehicle' },
    'Export CSV': { inventory: 'fuel_admin.export' },
    'Add truck': { ignore: 'Puts a statement card\'s truck number on the roster, a detail of Match on Balancing that every holder has; not named.' },
    'Add all to the roster': { ignore: 'Puts every statement card\'s truck number on the roster, a detail of Match that every holder has; not named.' },
  },
};
// The other pages checked whole, and the division each is.
const OFFICE_PAGES = { payroll: 'payroll.html', fuel_admin: 'fuel-admin.html' };

const PAGES = ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'];
const WANT = /^(\+|New\b|Add\b|Delete\b|Approve\b|Archive\b|Export\b|Restore\b)/i;
const ENT = { '&#8594;': '→', '&#8592;': '←', '&amp;': '&', '&ldquo;': '"', '&rdquo;': '"', '&nbsp;': ' ' };

// A top-level function's body, from its signature to the first closing
// brace at the start of a line.
function fnBody(src, sig) {
  const i = src.indexOf(sig);
  if (i < 0) return null;
  const rest = src.slice(i);
  const end = rest.search(/\n\}\n/);
  return end < 0 ? null : rest.slice(0, end + 2);
}
// A static block of the page, from its opening tag to the next section banner.
function block(src, start) {
  const i = src.indexOf(start);
  if (i < 0) return null;
  const rest = src.slice(i);
  const j = rest.indexOf('<!-- ══', 10);
  return j < 0 ? null : rest.slice(0, j);
}
const textOf = h => h.replace(/\$\{[^{}]*\}/g, '').replace(/<[^>]*>/g, ' ').replace(/&#?\w+;/g, e => ENT[e] || ' ')
  .replace(/\s+/g, ' ').trim().replace(/^[^A-Za-z+]+/, '');
function buttonsIn(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)) {
    const t = textOf(m[1]);
    if (WANT.test(t)) out.push(t);
  }
  return out;
}
// Regions only some pages have: Turf's archived jobs.
const ONLY_ON = { 'function _projArchiveHTML(': ['tracker.html'] };
function regionsOf(file) {
  const src = fs.readFileSync(root(file), 'utf8');
  const fn = sig => (ONLY_ON[sig] && !ONLY_ON[sig].includes(file) ? '' : fnBody(src, sig));
  return {
    po: [fn('function renderPOTab() {')],
    info: [fn('function renderProjectsTab() {'), fn('function projectCardHTML(p) {'), fn('function renderBidTable('), fn('function renderDailyTable('),
      fn('function renderProjectPOs('), fn('function _projArchiveHTML('),
      block(src, '<div id="daily-fullscreen"'), block(src, '<div id="bid-fullscreen"'), block(src, '<div id="prod-fullscreen"')],
    docs: [fn('function renderDocsTab('), fs.readFileSync(root('documents.js'), 'utf8')],
    supplier: [fn('function renderSupplierTab() {')],
  };
}
/** Buttons found that the snapshot does not hold, per region. */
function unknownButtons(regionTexts) {
  const out = [];
  for (const [r, parts] of Object.entries(regionTexts)) {
    for (const b of new Set(parts.flatMap(buttonsIn))) if (!SNAPSHOT[r] || !SNAPSHOT[r][b]) out.push(`${r}: "${b}"`);
  }
  return out;
}

console.log('\n[the snapshot itself]');
{
  const bad = [];
  for (const [r, entries] of Object.entries(SNAPSHOT)) {
    for (const [text, e] of Object.entries(entries)) {
      if (e.inventory) {
        const c = help.CONTROLS[e.inventory];
        const where = OFFICE_PAGES[r] ? !c || !c.divisions.includes(r) : !c || (c.tab && c.tab !== r);
        if (where || c.label !== text) bad.push(`${r} "${text}": inventory ${e.inventory} is not that control on that ${OFFICE_PAGES[r] ? 'page' : 'tab'}`);
      } else if (!(typeof e.ignore === 'string' && e.ignore.trim().length >= 20 && !/\n/.test(e.ignore))) {
        bad.push(`${r} "${text}": ignored without a one-line reason`);
      }
    }
  }
  assert('every entry is a control of the inventory, or ignored with a one-line reason', bad.length === 0, bad.join('\n      '));
  // The rule bites: a made-up new button on a help tab fails it, and an entry
  // with no reason would have.
  assert('(control) a new "+ Add Widget" button on the Purchase Orders tab would fail the run',
    unknownButtons({ po: ['<button onclick="x()">+ Add Widget</button>'] }).join() === 'po: "+ Add Widget"');
  assert('(control) and "&#128465; Delete Everything" is read as a Delete button',
    unknownButtons({ docs: ['<button>&#128465; Delete Everything</button>'] }).length === 1);
  // Every tab whose own topic Mathis serves as this_tab is watched here.
  const watched = Object.keys(regionsOf('tracker.html'));
  const unwatched = Object.keys(help.TAB_TOPIC).filter(t => !watched.includes(t));
  assert(`every tab with a this_tab topic has a region here (${Object.keys(help.TAB_TOPIC).join(', ')})`, unwatched.length === 0, unwatched.join(', '));
  assert('Payroll and Fuel Admin are written up, and checked whole here (every tab of theirs has a help topic)',
    Object.entries(OFFICE_PAGES).every(([d, f]) => help.PAGE_FOR[d] === f && help.PAGE_TABS[d].every(t => help.tabTopicsOf(d)[t])));
}

console.log('\n[each job page, on the tabs the help writes about]');
const seen = { po: new Set(), info: new Set(), docs: new Set(), supplier: new Set() };
for (const file of PAGES) {
  const regions = regionsOf(file);
  const missing = Object.entries(regions).filter(([, parts]) => parts.some(p => p === null)).map(([r]) => r);
  assert(`${file}: each region is found (${Object.keys(regions).join(', ')})`, missing.length === 0, missing.join(', '));
  for (const [r, parts] of Object.entries(regions)) for (const b of parts.flatMap(buttonsIn)) seen[r].add(b);
  const unknown = unknownButtons(regions);
  assert(`${file}: no button there the help has not written up or ignored with a reason`, unknown.length === 0,
    unknown.join(', ') + ' — add it to mathis-help CONTROLS (with its need), or to SNAPSHOT here with a reason');
}
const gone = Object.entries(SNAPSHOT).filter(([r]) => seen[r]).flatMap(([r, e]) => Object.keys(e).filter(t => !seen[r].has(t)).map(t => `${r}: "${t}"`));
if (gone.length) console.log(`  (note) in the snapshot but no longer found: ${gone.join(', ')}`);
assert('(control) the inventory\'s own buttons on these tabs are found', ['+ New PO', '+ Add Delivery'].every(t => seen.po.has(t))
  && seen.info.has('+ Add Row') && seen.docs.has('+ New Folder'));

console.log('\n[Payroll and Fuel Admin, whole]');
for (const [d, file] of Object.entries(OFFICE_PAGES)) {
  const src = fs.readFileSync(root(file), 'utf8');
  const found = new Set(buttonsIn(src));
  const unknown = unknownButtons({ [d]: [src] });
  assert(`${file}: no button the help has not written up or ignored with a reason (${found.size} found)`, unknown.length === 0 && found.size >= 6,
    unknown.join(', ') + ' — add it to mathis-help-pages.js (with its need), or to SNAPSHOT here with a reason');
  const stale = Object.keys(SNAPSHOT[d]).filter(t => !found.has(t));
  if (stale.length) console.log(`  (note) ${file}: in the snapshot but no longer found: ${stale.join(', ')}`);
}
assert('(control) a new "Delete All" button on Payroll would fail the run', unknownButtons({ payroll: ['<button>Delete All</button>'] }).join() === 'payroll: "Delete All"');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
