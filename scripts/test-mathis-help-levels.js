#!/usr/bin/env node
'use strict';
/**
 * Written help at the asker's level (step 6, PR 6.1; every other panel page,
 * PR 6.3).
 *
 * Run: node scripts/test-mathis-help-levels.js
 *
 * The owner's rule is "match the pages": Mathis's help names only the
 * buttons the login actually has, and a control the login lacks gets one
 * sentence naming the level it takes, with no button name and no menu path.
 * Sales is view-only.
 *
 *   1. For every page written up (the four job divisions and the thirteen
 *      other panel pages) × level 1, level 2, sales, level 3 and admin (and
 *      a platform admin, a login holding another division, and a sign-in
 *      role with no grant in the division), every topic and this_tab on
 *      every tab:
 *        - no control is named that the level lacks (each control's words
 *          are looked for in the text, whatever the topic says it used);
 *        - every control the text says it used is one the level has;
 *        - the text reads back into its list (readBack), and the share keys
 *          that list makes are met by the same login (meets, as the owner);
 *        - a level sentence names a level, never a control.
 *   2. The plan's cases: Turf level 1 never hears "+ Add Delivery" as a step
 *      and is told adding a delivery takes level 2; Turf level 2 is told to
 *      use it; Paving level 2 never hears "Bid Items →" and is told a bid
 *      takes level 3; sales hears no control that changes anything.
 *   3. needMet: every need the inventory uses is one it knows (an unknown
 *      need fails this test and is not met); each kind of need against the
 *      rule it reuses, including the ones the job pages do not use yet
 *      (payroll, fuel admin, safety, trucking and its board's dates).
 *   4. The get_help tool offered to each login lists exactly the topics that
 *      have text at its level, this_tab only on a tab with a topic it opens.
 *   5. Each control drawn behind a level on the page is drawn behind the
 *      flag its need stands for (the gate pins; the flags themselves are held
 *      to needMet by scripts/test-job-page-tabs-sync.js part 2).
 *   6. What each level is told, frozen (scripts/fixtures/mathis-help-served.js):
 *      every topic's text for every page × sales, level 1, level 2, level 3
 *      and admin, and which topic this_tab is on every tab. The
 *      checks above trust what a sentence declares it names; a sentence that
 *      names a gated thing in its own words, with `uses` short, would pass
 *      them. So any change to what a level hears fails here until it is read
 *      and re-approved (node scripts/test-mathis-help-levels.js
 *      --write-served rewrites the fixture; its diff is the review). And a
 *      sentence with no control in it and no `uses` or `unless` is served at
 *      every level: each such sentence is on a reviewed list below, with a
 *      reason, or the run fails.
 *   7. Share keys: every key a control makes, once met at a level, is met at
 *      every level above it (level 1, 2, 3, admin), so a colleague with more
 *      access is never cut off at an answer, and an owner promoted keeps
 *      their own; an administrator meets every level 2 and level 3 answer of
 *      the division.
 *   8. The other pages (6.3), the plan's cases: Trucking level 1 hears that
 *      the haul log takes level 2; Trucking level 2 asking about an earlier
 *      day's board hears level 3, and about today's hears the steps; a
 *      payroll coder hears nothing of Payroll (Approve Selected is never
 *      named), an approver does; the safety crew never hears of the Sign-Off
 *      Report, Sign Rate or Safety Hours, a supervisor does; the Scheduler's
 *      hauls follow its own date rule; Quarry Sales names Everyone's only to
 *      a Quarry login; money a level cannot read is named by its level only.
 *      An account with no role map gets no Scheduler or Executive help, as
 *      those pages turn it away.
 *   9. A shared answer: every "unless" sentence on the other pages reads
 *      right for a colleague with more access (no "your level"), checked
 *      over every owner/reader pair that meets the keys; Executive help is
 *      its owner's only, as every Executive answer is in a share.
 *
 * No database, no network, no model. Invented logins only.
 */

const fs = require('fs');
const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
delete process.env.ANTHROPIC_API_KEY;
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = {
  id: neonPath, filename: neonPath, loaded: true,
  exports: { neon: () => () => Promise.reject(new Error('no database in this test')) },
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined && detail !== '' ? '\n      ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : ''}`); }
}
const section = t => console.log(`\n[${t}]`);

const help = require(root('api/lib/mathis-help.js'));
const ctx = require(root('api/lib/mathis-context.js'));
const share = require(root('api/lib/mathis-share.js'));
const tools = require(root('api/lib/mathis-tools.js'));
const policy = require(root('api/lib/mathis-actions/policy.js'));

const DIVS = help.HELP_DIVISIONS;
const JOB = help.JOB_DIVISIONS;
const OFFICE = help.OFFICE_DIVISIONS;
const LEVELS = ['level1', 'level2', 'sales', 'level3', 'admin'];
let uid = 7100;
const login = (roles, extra = {}) => Object.assign({ userId: ++uid, username: `help-${uid}`, companyCode: 'ZZHELP', role: 'level1',
  divisionRoles: roles, allowedDivisions: Object.keys(roles), isPlatformAdmin: false }, extra);
const at = (d, lvl) => login({ [d]: lvl }, { role: lvl });
const TOPICS = Object.keys(help.JOB_TOPICS);
const TABS = Object.keys(ctx.TAB_LABEL);
// Each page's own topics, and the tabs it may report (a job page any
// TAB_LABEL key; the others their own tabs, and one that is not there).
const topicsOf = d => Object.keys(help.topicsOf(d));
const tabsOf = d => (JOB.includes(d) ? TABS : help.PAGE_TABS[d].concat(['nowhere', 'cost']));
const asksOf = d => topicsOf(d).map(t => [t, {}]).concat(tabsOf(d).map(tab => [help.THIS_TAB, { tab }]));

// Every control's words, by division.
const mentionsIn = (d, text) => Object.values(help.CONTROLS)
  .filter(c => c.mention && c.divisions.includes(d) && text.toLowerCase().includes(c.mention.toLowerCase())).map(c => c.key);
const has = (L, d, key) => help.CONTROLS[key].divisions.includes(d) && help.needMet(L, d, help.needOf(key, d));

// ══ 1. every login × topic ═══════════════════════════════════════════════
section('1. no control named that the level lacks, on any topic, at any level');
{
  const logins = [];
  for (const d of DIVS) for (const lvl of LEVELS) logins.push({ name: `${d} ${lvl}`, d, L: at(d, lvl) });
  for (const d of DIVS) logins.push({ name: `${d} platform admin`, d, L: login({}, { role: 'admin', isPlatformAdmin: true }) });
  let served = 0, problems = [];
  for (const { name, d, L } of logins) {
    for (const [topic, opts] of asksOf(d)) {
      const h = help.helpFor(L, d, topic, opts);
      if (!h) continue;
      served++;
      const tag = `${name} ${topic}${opts.tab ? '@' + opts.tab : ''}`;
      const named = mentionsIn(d, h.text);
      const lacking = named.filter(k => !has(L, d, k));
      if (lacking.length) problems.push(`${tag}: names ${lacking.join(', ')}`);
      const usedLacking = h.uses.filter(k => !has(L, d, k));
      if (usedLacking.length) problems.push(`${tag}: uses ${usedLacking.join(', ')}`);
      const back = help.readBack(d, h.text, h.uses);
      if (!back) { problems.push(`${tag}: does not read back`); continue; }
      const keys = help.keysForUses(d, back);
      const unmet = keys.filter(k => !share.meets(k, L, { owner: true }));
      if (unmet.length) problems.push(`${tag}: its own keys not met: ${unmet.join(', ')}`);
      if (/\{|\}/.test(h.text)) problems.push(`${tag}: a placeholder left in the text`);
      // A sentence that says what a level takes names no control.
      for (const sent of h.text.split(/(?<=\.) /)) {
        if (/\btakes? (level \d|an administrator)/.test(sent) && mentionsIn(d, sent).some(k => !has(L, d, k))) {
          problems.push(`${tag}: a level sentence names a control: ${sent}`);
        }
      }
    }
  }
  assert(`(control) help served for every login (${served} answers)`, served > 17 * 4 * 3, served);
  assert('no answer names a control the login lacks, uses one, fails to read back, or is not met by its own asker', problems.length === 0,
    problems.slice(0, 12).join('\n      '));

  // Logins that must get nothing.
  const other = login({ paving: 'level3' }, { role: 'level3' });
  assert('a login holding another division gets no help for this one (its sign-in role is not a grant here)',
    DIVS.filter(d => d !== 'paving').every(d => help.topicsFor(other, d).length === 0 && help.helpFor(other, d, 'purchase_orders') === null));
  const noGrant = login({ quarry: 'level3' }, { role: 'admin' });
  assert('  nor a login whose sign-in role is admin but which holds no job division (its own Quarry page is written up)',
    DIVS.filter(d => d !== 'quarry').every(d => help.topicsFor(noGrant, d).length === 0) && help.topicsFor(noGrant, 'quarry').length > 0);
  assert('  nor one with no login at all', DIVS.every(d => help.topicsFor(null, d).length === 0 && help.helpFor(null, d, 'documents') === null));
}

// ══ 2. the plan's cases ══════════════════════════════════════════════════
section('2. the plan\'s cases (3.2)');
{
  const all = (L, d) => topicsOf(d).map(t => (help.helpFor(L, d, t) || { text: '' }).text).join(' ');
  const turf1 = all(at('turf', 'level1'), 'turf');
  assert('Turf level 1 never hears "+ Add Delivery" or "+ New PO"', !/Add Delivery|New PO/.test(turf1), turf1.slice(0, 300));
  const po1 = help.helpFor(at('turf', 'level1'), 'turf', 'purchase_orders').text;
  assert('  and is told its level opens each order, and that adding a delivery takes level 2 or above in Turf Management',
    /Your level can open each order and read its lines, but creating an order or adding a delivery takes level 2 or above in Turf Management\./.test(po1), po1);
  const po2 = help.helpFor(at('turf', 'level2'), 'turf', 'purchase_orders').text;
  assert('Turf level 2: open the order, then "+ Add Delivery": quantity, unit cost and tax',
    /open the order from the list, then use "\+ Add Delivery" to add a line with quantity, unit cost and tax/.test(po2)
      && !/creating an order or adding a delivery takes level/.test(po2), po2);
  // The order's ✕ is drawn for level 3 and admin only (the server's
  // canManage): level 2 hears the level it takes, never the button.
  assert('  and is told, in one sentence naming no button, that deleting an order takes level 3 or admin in Turf Management',
    (po2.match(/takes level/g) || []).length === 1 && /Deleting an order takes level 3 or admin in Turf Management\./.test(po2) && !/✕/.test(po2), po2);
  for (const lvl of ['level3', 'admin']) {
    const po3 = help.helpFor(at('turf', lvl), 'turf', 'purchase_orders').text;
    assert(`Turf ${lvl}: told to delete an order with "✕" at the right end of its row, and no level sentence`,
      /To delete an order, use "✕" at the right end of its row, then "Yes"/.test(po3) && !/takes level/.test(po3), po3);
  }
  // Central purchasing at level 3 or admin beside a lower job role: the job
  // page draws no ✕ for it (the division's own level), but Mathis's delete
  // card (policy 'po.delete') and the Purchase Orders page delete for it. It
  // is told both, never only "takes level 3" (which its card contradicts).
  for (const [label, d, roles, page] of [
    ['Turf L2 + Purchasing L3', 'turf', { turf: 'level2', purchase_orders: 'level3' }, 'Turf Management'],
    ['Turf L1 + Purchasing L3', 'turf', { turf: 'level1', purchase_orders: 'level3' }, 'Turf Management'],
    ['Kiewit L2 + Purchasing admin', 'kiewit', { kiewit: 'level2', purchase_orders: 'admin' }, 'Kiewit Pinetree'],
  ]) {
    const L = login(roles, { role: roles.turf || 'level1' });
    const t = help.helpFor(L, d, 'purchase_orders').text;
    assert(`${label}: told this tab's delete takes level 3 or admin in ${page}, and that its Purchasing level deletes on the Purchase Orders page`,
      new RegExp(`On this tab deleting an order takes level 3 or admin in ${page}; your Purchasing level deletes orders on the Purchase Orders page\\.`).test(t)
        && !/(^|\. )Deleting an order takes level/.test(t) && !/✕/.test(t)
        && policy.allowed(L, 'po.delete', d).ok === true, t);
  }
  {
    const t = help.helpFor(at('turf', 'level2'), 'turf', 'purchase_orders').text;
    assert('  (control) Turf level 2 with no Purchasing role is not told about the Purchase Orders page', !/Purchasing level/.test(t), t);
  }
  const pav2 = all(at('paving', 'level2'), 'paving');
  assert('Paving level 2 never hears "Bid Items →" or "Daily Production Rate →"', !/Bid Items →|Daily Production Rate →/.test(pav2));
  assert('  and is told a job\'s bid takes level 3 or admin in Paving', /Opening a job's bid takes level 3 or admin in Paving\./.test(pav2));
  const pav3 = all(at('paving', 'level3'), 'paving');
  assert('  which level 3 hears by its button', /"Bid Items →" on the same card opens the job's bid/.test(pav3));
  const turf2dt = help.helpFor(at('turf', 'level2'), 'turf', 'daily_tracking').text;
  assert('Turf level 2 hears of its cost-free Bid Items, with "Plan / Day", and that pricing takes level 3',
    /"Bid Items →" on the same card/.test(turf2dt) && /"Plan \/ Day"/.test(turf2dt) && /pricing a line, and removing a line that has a price, take level 3 or admin/.test(turf2dt), turf2dt);
  const CHANGING = Object.values(help.CONTROLS).filter(c => c.mention && c.kind === 'button'
    && JOB.some(d => c.divisions.includes(d) && ['edit', 'manage', 'cost', 'delete'].includes(help.needOf(c.key, d)))).map(c => c.mention);
  for (const d of JOB) {
    const text = all(at(d, 'sales'), d);
    const heard = CHANGING.filter(m => text.includes(m));
    assert(`${d} sales: view-only, no button that changes anything (${CHANGING.length} such buttons)`, heard.length === 0 && CHANGING.length >= 7, heard.join(', '));
  }
  for (const d of ['turf', 'paving']) {
    const al = help.helpFor(at(d, 'sales'), d, 'access_levels').text;
    assert(`  ${d} sales: told it works in the CRM, everything else is to look at, and changes take level 2`,
      /works in the CRM tab; everything else here is to look at, and making changes takes level 2 or above/.test(al), al);
  }
  const lists1 = help.helpFor(at('kiewit', 'level1'), 'kiewit', 'lists_and_rates').text;
  assert('Kiewit level 1: lists and the supplier list take level 3, with no "Manage Lists" or "Suppliers" named',
    /takes level 3 or admin in Kiewit Pinetree/.test(lists1) && /supplier list takes level 3 or admin/.test(lists1) && !/Manage Lists|"Suppliers"/.test(lists1), lists1);
  const docsAdmin = help.helpFor(at('mansio', 'admin'), 'mansio', 'documents').text;
  assert('Mansio admin: deletes any file, and is not told of the uploader\'s "Move to trash" it does not get',
    /Your level can delete any file/.test(docsAdmin) && !/Move to trash/.test(docsAdmin), docsAdmin);
  // No dollar amount in any help, at any level.
  // A sales setting outside Turf and Paving is no access (accessFromRow
  // reads it so); a payload that still carries one gets no help there.
  const strays = OFFICE.filter(d => help.topicsFor(at(d, 'sales'), d).length > 0);
  assert('a sales setting on any other page gets no help there (no sales level outside Turf and Paving)', strays.length === 0, strays.join(', '));
  const money = [];
  for (const d of DIVS) for (const lvl of LEVELS) for (const t of topicsOf(d)) {
    const h = help.helpFor(at(d, lvl), d, t);
    if (h && /\$\s?\d/.test(h.text)) money.push(`${d} ${lvl} ${t}`);
  }
  assert('no help text carries a dollar amount', money.length === 0, money.join(', '));
}

// ══ 3. needMet ═══════════════════════════════════════════════════════════
section('3. needMet: known needs, each rule it reuses, and failing closed');
{
  const unknown = [];
  for (const c of Object.values(help.CONTROLS)) {
    for (const d of c.divisions) {
      const n = help.needOf(c.key, d);
      if (!help.needKnown(n)) unknown.push(`${c.key}@${d}: ${n}`);
    }
  }
  assert(`every need in the inventory is one needMet knows (${Object.keys(help.CONTROLS).length} controls)`, unknown.length === 0, unknown.join(', '));
  const god = login({}, { role: 'admin', isPlatformAdmin: true });
  for (const n of ['bogus', 'edit ', 'tab:nowhere', 'po.fly', 'trucking.board:yesterday', 'scheduler.haul:yesterday', 'div:nowhere', 'div:', '', null, 'hn:turf:edit']) {
    assert(`an unknown need (${JSON.stringify(n)}) is not met, even for a platform admin`, help.needKnown(n) === false && help.needMet(god, 'turf', n) === false);
  }
  assert('  and a check that throws is not met', help.needMet({ get divisionRoles() { throw new Error('boom'); }, userId: 1 }, 'turf', 'edit') === false);

  const L = at;
  const lvlCase = (need, want) => JOB.every(d => LEVELS.every(l => help.needMet(L(d, l), d, need) === want.includes(l)));
  assert('view: every level but Turf\'s and Paving\'s sales (the pages\' !perm.isSales; Kiewit\'s pages read an unknown level as level 1)',
    JOB.every(d => LEVELS.every(l => help.needMet(L(d, l), d, 'view') === (l !== 'sales' || !['turf', 'paving'].includes(d)))));
  assert('edit: level 2 up (perm.canEdit)', lvlCase('edit', ['level2', 'level3', 'admin']));
  assert('manage: level 3 up (perm.canDeleteProject)', lvlCase('manage', ['level3', 'admin']));
  assert('cost: level 3 and admin (perm.canSeeJobCost, canSeePay)', lvlCase('cost', ['level3', 'admin'])
    && JOB.every(d => LEVELS.every(l => help.needMet(L(d, l), d, 'cost') === ctx.canSeePay(L(d, l), d))));
  assert('delete: admin (perm.isAdmin)', lvlCase('delete', ['admin']));
  assert('own_trash: level 2 and 3, not admin (perm.canEdit, and an administrator has Delete instead)', lvlCase('own_trash', ['level2', 'level3'])
    && /function ownTrashLeft\(d\) \{\s*if \(caps\.canDelete \|\| /.test(fs.readFileSync(root('documents.js'), 'utf8')));
  assert('a level need in a division not held is not met, whatever the sign-in role',
    !help.needMet(login({ paving: 'level3' }, { role: 'admin' }), 'turf', 'edit') && !help.needMet(login({ paving: 'admin' }, { role: 'admin' }), 'turf', 'delete'));
  assert('tab: the page has the tab and tabVisible opens it',
    help.needMet(L('turf', 'level1'), 'turf', 'tab:procurement') && !help.needMet(L('paving', 'admin'), 'paving', 'tab:procurement')
      && !help.needMet(L('kiewit', 'admin'), 'kiewit', 'tab:crm') && help.needMet(L('paving', 'level1'), 'paving', 'tab:equip')
      && !help.needMet(L('turf', 'level2'), 'turf', 'tab:equip') && help.needMet(L('turf', 'level2'), 'turf', 'tab:bid')
      && !help.needMet(L('paving', 'level2'), 'paving', 'tab:bid') && !help.needMet(L('turf', 'sales'), 'turf', 'tab:info')
      && help.needMet(L('turf', 'sales'), 'turf', 'tab:construction') && !help.needMet(L('turf', 'level2'), 'turf', 'tab:construction'));
  const purchasing = login({ purchase_orders: 'level2' }, { role: 'level2' });
  assert('po.<kind>: policy.allowed, central purchasing\'s carve-out included',
    help.needMet(L('turf', 'level2'), 'turf', 'po.delivery') && !help.needMet(L('turf', 'level1'), 'turf', 'po.delivery')
      && help.needMet(purchasing, 'paving', 'po.delivery') && !help.needMet(L('turf', 'level2'), 'turf', 'po.delete')
      && help.needMet(L('turf', 'level3'), 'turf', 'po.delete'));
  assert('  while the job page\'s own PO buttons need edit, the division\'s own level 2 (perm.canEdit), not the carve-out',
    help.needOf('po.delivery', 'paving') === 'edit' && help.needOf('po.new', 'paving') === 'edit' && !help.needMet(purchasing, 'paving', 'edit'));
  const approver = login({ payroll: 'level3' }, { role: 'level3' });
  const coder = login({ payroll: 'level2' }, { role: 'level2' });
  assert('payroll.approve / payroll.code: payrollAccess (the coder codes, never approves)',
    help.needMet(approver, null, 'payroll.approve') && !help.needMet(coder, null, 'payroll.approve')
      && help.needMet(coder, null, 'payroll.code') && !help.needMet(L('turf', 'admin'), null, 'payroll.code'));
  assert('fuel_admin: holds the grant', help.needMet(login({ fuel_admin: 'level1' }), null, 'fuel_admin') && !help.needMet(L('turf', 'admin'), null, 'fuel_admin'));
  assert('safety.manage: safetyCapabilities().canManage (a supervisor, not the crew)',
    help.needMet(login({ safety: 'level3' }), null, 'safety.manage') && !help.needMet(login({ safety: 'level1' }), null, 'safety.manage')
      && !help.needMet(L('turf', 'admin'), null, 'safety.manage'));
  assert('trucking.edit: Trucking level 2 up (the haul log is read-only at level 1)',
    help.needMet(login({ trucking: 'level2' }), null, 'trucking.edit') && !help.needMet(login({ trucking: 'level1' }), null, 'trucking.edit'));
  assert('trucking.board: today and later from level 2, an earlier day level 3 (trucking.html schedReach)',
    help.needMet(login({ trucking: 'level2' }), null, 'trucking.board:today') && help.needMet(login({ trucking: 'level2' }), null, 'trucking.board:later')
      && !help.needMet(login({ trucking: 'level2' }), null, 'trucking.board:earlier') && help.needMet(login({ trucking: 'level3' }), null, 'trucking.board:earlier')
      && !help.needMet(login({ trucking: 'level1' }), null, 'trucking.board:today'));
  {
    const src = fs.readFileSync(root('trucking.html'), 'utf8');
    assert('  (the board\'s own rule still reads that way)', /function schedReach\(\)[\s\S]{0,900}'level3'[\s\S]{0,200}'any'[\s\S]{0,300}'level2'[\s\S]{0,120}'from'/.test(src));
  }
  assert('levelWords says each page need in words, and nothing for a need it cannot say',
    help.levelWords('turf', 'edit') === 'level 2 or above' && help.levelWords('paving', 'tab:bid') === 'level 3 or admin'
      && help.levelWords('turf', 'tab:bid') === 'level 2 or above' && help.levelWords('kiewit', 'tab:construction') === 'level 2 or above'
      && help.levelWords('turf', 'tab:construction') === 'level 3 or admin' && help.levelWords('turf', 'bogus') === null
      && help.levelWords('purchase_orders', 'edit') === null);
  assert('  and on the other pages: the haul log and today\'s board level 2, an earlier day, money and a supervisor level 3; a grant or plain view has no level to say',
    help.levelWords('trucking', 'trucking.edit') === 'level 2 or above' && help.levelWords('trucking', 'trucking.board:today') === 'level 2 or above'
      && help.levelWords('trucking', 'trucking.board:earlier') === 'level 3 or admin' && help.levelWords('scheduler', 'scheduler.haul:today') === 'level 2 or above'
      && help.levelWords('scheduler', 'scheduler.haul:earlier') === 'level 3 or admin' && help.levelWords('dust', 'cost') === 'level 3 or admin'
      && help.levelWords('safety', 'safety.manage') === 'level 3 or admin' && help.levelWords('payroll', 'payroll.approve') === null
      && help.levelWords('fuel_admin', 'fuel_admin') === null && help.levelWords('quarry', 'view') === null
      && help.levelWords('quarry_sales', 'div:quarry') === null && help.levelWords('dust', 'bogus') === null);
  // The other pages' own rules, each against the rule it reuses.
  const sch = (roles, extra) => login(roles, extra);
  assert('scheduler.haul: the crew Scheduler\'s own haul window (reachOf \'call\'): level 2 today and later, level 3 and admin any day, level 1 none',
    help.needMet(sch({ scheduler: 'level2' }), 'scheduler', 'scheduler.haul:today') && help.needMet(sch({ scheduler: 'level2' }), 'scheduler', 'scheduler.haul:later')
      && !help.needMet(sch({ scheduler: 'level2' }), 'scheduler', 'scheduler.haul:earlier') && help.needMet(sch({ scheduler: 'level3' }), 'scheduler', 'scheduler.haul:earlier')
      && help.needMet(sch({ scheduler: 'admin' }), 'scheduler', 'scheduler.haul:earlier') && !help.needMet(sch({ scheduler: 'level1' }), 'scheduler', 'scheduler.haul:today')
      && help.needMet(sch({}, { role: 'admin', isPlatformAdmin: true }), 'scheduler', 'scheduler.haul:earlier'));
  assert('  read from the Scheduler grant itself: a sign-in role is not one (no role map, no hauls), nor Trucking level 3',
    !help.needMet(Object.assign(login({}, { role: 'level3', allowedDivisions: ['scheduler'] }), { divisionRoles: null }), 'scheduler', 'scheduler.haul:today')
      && !help.needMet(sch({ scheduler: 'level1', trucking: 'level3' }, { role: 'level3' }), 'scheduler', 'scheduler.haul:today')
      && !help.needMet(sch({ trucking: 'level3' }, { role: 'level3' }), 'scheduler', 'scheduler.haul:today'));
  {
    const src = fs.readFileSync(root('scheduler.html'), 'utf8');
    assert('  (the Scheduler\'s own rule still reads that way)',
      /function haulReach\(\) \{[\s\S]{0,200}if \(user\.isPlatformAdmin\) return 'any';\s*const lv = user\.divisionRoles && user\.divisionRoles\.scheduler;\s*return lv === 'level3' \|\| lv === 'admin' \? 'any' : lv === 'level2' \? 'from' : 'none';/.test(src));
  }
  assert('div:<division>: holds that division too (quarry-sales.html canSeeCompany)',
    help.needMet(login({ quarry_sales: 'level1', quarry: 'level1' }), 'quarry_sales', 'div:quarry')
      && !help.needMet(login({ quarry_sales: 'level1' }), 'quarry_sales', 'div:quarry')
      && help.needMet(login({}, { role: 'admin', isPlatformAdmin: true }), 'quarry_sales', 'div:quarry'));
  assert('view on the other pages: the division held, at any level (they have no sales level); cost: level 3 and admin',
    OFFICE.every(d => ['level1', 'level2', 'level3', 'admin'].every(l => help.needMet(L(d, l), d, 'view') === (ctx.resolveDivision(d, L(d, l)) === d)))
      && ['dust', 'quarry', 'trucking', 'intercompany'].every(d => LEVELS.every(l => help.needMet(L(d, l), d, 'cost') === (ctx.canSeePay(L(d, l), d) && l !== 'sales'))));
  {
    const dustMoney = require(root('api/lib/dust-money.js'));
    assert('  Dust Control\'s money is the page\'s own rule (dust-money seesDustMoney) at every level',
      ['level1', 'level2', 'level3', 'admin'].every(l => help.needMet(L('dust', l), 'dust', 'cost') === dustMoney.seesDustMoney(L('dust', l))));
  }
  // A level sentence says the level a thing takes, on the ladder the asker
  // is on: never "(or the sales level)", a level the asker does not hold (a
  // sales asker never gets one for a tab it has).
  const salesWords = [];
  for (const d of DIVS) for (const c of Object.values(help.CONTROLS)) {
    if (!c.divisions.includes(d)) continue;
    const w = help.levelWords(d, help.needOf(c.key, d));
    if (w && /sales/i.test(w)) salesWords.push(`${c.key}@${d}: ${w}`);
  }
  assert('no level a control takes is put as "the sales level"', salesWords.length === 0, salesWords.join(', '));
  const turfAl = [1, 2].map(n => (help.helpFor(at('turf', `level${n}`), 'turf', 'access_levels') || { text: '' }).text);
  assert('  Turf level 1 and 2 hear the construction schedule takes level 3 or admin, with no "(or the sales level)"',
    turfAl.every(t => /The construction schedule takes level 3 or admin in Turf Management\./.test(t) && !/or the sales level/.test(t)), turfAl);
}

// ══ 4. the tool offered ══════════════════════════════════════════════════
section('4. the get_help tool lists only the topics with text at this level');
{
  const problems = [];
  for (const d of DIVS) for (const lvl of LEVELS) for (const tab of (JOB.includes(d) ? [null, 'po', 'docs', 'info', 'cost', 'crm'] : [null].concat(tabsOf(d)))) {
    const L = at(d, lvl);
    const scope = ctx.divisionScope(L);
    const t = tools.toolsFor(scope, d, L, { renders: [], helpTab: tab }).find(x => x.name === 'get_help');
    const want = help.topicsFor(L, d, { tab });
    const got = t ? t.input_schema.properties.topic.enum : [];
    if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${d} ${lvl} @${tab}: ${JSON.stringify(got)} vs ${JSON.stringify(want)}`);
    for (const topic of got) {
      if (!help.helpFor(L, d, topic, { tab })) problems.push(`${d} ${lvl} @${tab}: ${topic} offered with nothing at this level`);
    }
    const thisTab = got.includes(help.THIS_TAB);
    const should = JOB.includes(d) ? Boolean(tab && help.TAB_TOPIC[tab] && ctx.tabVisible(L, d, tab))
      : Boolean(tab && help.tabTopicsOf(d)[tab] && help.tabOpen(L, d, tab) && help.topicsFor(L, d).includes(help.tabTopicsOf(d)[tab]));
    if (thisTab !== should) problems.push(`${d} ${lvl} @${tab}: this_tab ${thisTab}`);
  }
  assert('per login and tab, the enum is exactly the topics with text, this_tab only for an open tab with a topic', problems.length === 0,
    problems.slice(0, 8).join('\n      '));
  const buyer = login({ purchase_orders: 'level3' }, { role: 'level3' });
  assert('  and no tool at all where nothing is written (the Purchase Orders page)', !tools.toolsFor(ctx.divisionScope(buyer), 'purchase_orders', buyer, { renders: [] }).some(x => x.name === 'get_help'));
  const quarry = login({ quarry: 'level3' }, { role: 'level3' });
  assert('  while every other panel page is offered it (Quarry, from 6.3)', tools.toolsFor(ctx.divisionScope(quarry), 'quarry', quarry, { renders: [] }).some(x => x.name === 'get_help'));
  // Each topic's summary is the same at every level (only which topics are
  // listed, and this_tab, follow the level), so it must hold at every level:
  // no change a level may lack, no figure a level may not read.
  const CHANGE = /\b(?:rais|record|upload|edit|enter|delet|creat|add|remov|approv|submit|pric)\w*|\bpay rates?\b|\bcosts?\b/i;
  const loud = DIVS.flatMap(d => Object.entries(help.topicsOf(d)).filter(([, t]) => CHANGE.test(t.summary)).map(([k, t]) => `${d} ${k}: ${t.summary}`));
  assert('every topic summary in the tool\'s description holds at every level (names no change and no cost figure)', loud.length === 0, loud.join('; '));
  const descs = new Set();
  for (const d of DIVS) for (const lvl of LEVELS) {
    const L = at(d, lvl);
    const t = tools.toolsFor(ctx.divisionScope(L), d, L, { renders: [], helpTab: 'cost' }).find(x => x.name === 'get_help');
    if (t && lvl !== 'level3' && lvl !== 'admin' && CHANGE.test(t.description.slice(t.description.indexOf('Topics:')))) descs.add(`${d} ${lvl}`);
  }
  assert('  so the description offered below level 3 names none either', descs.size === 0, [...descs].join(', '));
}

// ══ 5. the gates ═════════════════════════════════════════════════════════
section('5. each control is drawn behind the flag its need stands for');
{
  const pages = Object.fromEntries(DIVS.map(d => [d, fs.readFileSync(root(help.PAGE_FOR[d]), 'utf8')]));
  for (const c of Object.values(help.CONTROLS)) {
    if (!c.gate) continue;
    for (const d of c.divisions) {
      const re = c.gate instanceof RegExp ? c.gate : (c.gate[d] || c.gate.other);
      const need = help.needOf(c.key, d);
      const flag = help.PERM_FOR_NEED[need];
      const src = pages[d];
      // The gate's own text must carry the flag of the control's need (a
      // tab need has no flag: its control is drawn for every level that has
      // the tab, which the gate shows by having no flag around it).
      const ok = re.test(src) && (flag ? flag.split(' && ').every(f => re.source.includes(f.replace(/^!/, '').replace('.', '\\.')))
        : !/perm\\\.(canEdit|canDeleteProject|canSeeJobCost|isAdmin)/.test(re.source) || need === 'tab:bid');
      assert(`${help.PAGE_FOR[d]}: "${c.label}" is drawn behind ${flag || need}`, ok, re.source.slice(0, 160));
    }
  }
  // On the other pages a gate carries the page's own rule for its need.
  const OWN_RULE = { 'trucking.edit': 'haulLogEditable', 'trucking.board:today': 'schedCanChange', 'payroll.approve': 'isPayrollCoder',
    fuel_admin: 'hasFuelAdmin', 'safety.manage': 'canManage', 'div:quarry': 'canSeeCompany' };
  const off = [];
  for (const c of Object.values(help.CONTROLS)) {
    const d = c.divisions[0];
    if (!c.gate || !OFFICE.includes(d)) continue;
    const need = help.needOf(c.key, d);
    if (!OWN_RULE[need] || !c.gate.source.includes(OWN_RULE[need])) off.push(`${c.key}: ${need}`);
  }
  assert('each gate on the other pages is drawn behind the page\'s own rule for its need (haulLogEditable, schedCanChange, …)', off.length === 0, off.join(', '));
}

// ══ 6. what each level is told, frozen ═══════════════════════════════════
section('6. what each level is told, frozen; level-free sentences reviewed');
{
  // Sentences served at every level: no control in them ({key}), no `uses`,
  // no `unless`. Each is read and kept here with why it holds at every
  // level. ({list:...} names only what the login has; its own words do not.)
  const LEVEL_FREE = {
    'Levels are set per division; this login is at {mylevel}.': 'Names only the asker\'s own level.',
    'Mathis answers within what the asking person holds: the figures it will not show are the same ones their own screen will not show.': 'A rule about Mathis, true at every level; names nothing.',
    'The tab bar runs across the top; your level has {list:tab.home,tab.cost,tab.info,tab.po,tab.procurement,tab.docs,tab.trucking,tab.inventory,tab.crm}.': 'The list names only the tabs the login has.',
    'Analytics ▾ holds {list:tab.equip,tab.labor,tab.scale,tab.subcode,tab.financials,tab.customrpt}.': 'Dropped when the login has none of them; the list names only those it has.',
    'The Admin ▾ menu holds {list:tab.supplier,lists.manage}.': 'Dropped when the login has neither; the list names only what it has.',
    'Tabs a level cannot use are hidden rather than disabled, so a missing tab means missing permission, not a bug.': 'True at every level; names no tab.',
  };
  const PLACE_KEY = /\{(?!(?:list|level):)(?!mylevel\})[a-z][a-z0-9_.-]*\}/;
  const loose = [];
  const everyTopic = [['', help.JOB_TOPICS]].concat(OFFICE.map(d => [`${d} `, help.OFFICE_TOPICS[d]]));
  for (const [pre, topics] of everyTopic) for (const [topic, t] of Object.entries(topics)) {
    for (const x of t.sentences) {
      const gated = PLACE_KEY.test(x.text) || (x.uses || []).length > 0 || (x.unless || []).length > 0;
      if (!gated && !(LEVEL_FREE[x.text] && LEVEL_FREE[x.text].length >= 20)) loose.push(`${pre}${topic}: ${x.text}`);
    }
  }
  assert('every sentence served at every level (no control, no uses, no unless) is on the reviewed list with a reason', loose.length === 0,
    loose.join('\n      ') + '\n      — give it the `uses`/`unless` of what it names, or add it to LEVEL_FREE with why it holds at every level');
  const known = new Set(everyTopic.flatMap(([, topics]) => Object.values(topics).flatMap(t => t.sentences.map(x => x.text))));
  const stale = Object.keys(LEVEL_FREE).filter(k => !known.has(k));
  assert('  and every entry on that list is still a sentence of the help', stale.length === 0, stale.join(' | '));

  // The texts, per division × level × topic, and this_tab per tab.
  const served = {};
  const FROZEN_LEVELS = ['sales', 'level1', 'level2', 'level3', 'admin'];
  for (const d of DIVS) for (const lvl of FROZEN_LEVELS) {
    const L = at(d, lvl);
    served[`${d} ${lvl} topics`] = help.topicsFor(L, d).join(', ');
    for (const t of topicsOf(d)) {
      const h = help.helpFor(L, d, t);
      served[`${d} ${lvl} ${t}`] = h ? h.text : null;
    }
    for (const tab of tabsOf(d)) {
      const h = help.helpFor(L, d, help.THIS_TAB, { tab });
      if (h) served[`${d} ${lvl} this_tab@${tab}`] = h.topic;
    }
  }
  const FIXTURE = root('scripts/fixtures/mathis-help-served.js');
  if (process.argv.includes('--write-served')) {
    const keys = Object.keys(served).sort();
    const body = keys.map(k => `  ${JSON.stringify(k)}: ${JSON.stringify(served[k])},`).join('\n');
    fs.writeFileSync(FIXTURE, "'use strict';\n"
      + '// What Mathis\'s written help tells each level on every panel page\n'
      + '// (api/lib/mathis-help.js), frozen for scripts/test-mathis-help-levels.js\n'
      + '// part 6. Rewritten by: node scripts/test-mathis-help-levels.js --write-served\n'
      + '// A change here is a change to what a level is told: read every changed\n'
      + '// line, at every level, before it is approved. Invented logins only.\n'
      + 'module.exports = {\n' + body + '\n};\n');
    console.log(`  (wrote ${keys.length} entries to scripts/fixtures/mathis-help-served.js)`);
  }
  let frozen = null;
  try { frozen = require(FIXTURE); } catch (e) { frozen = null; }
  assert('(setup) the frozen texts are there', Boolean(frozen) && Object.keys(frozen).length > 100, frozen ? Object.keys(frozen).length : 'no fixture');
  if (frozen) {
    const changed = [...new Set(Object.keys(served).concat(Object.keys(frozen)))].sort()
      .filter(k => JSON.stringify(served[k]) !== JSON.stringify(frozen[k]));
    assert(`what each level is told is what was approved (${Object.keys(served).length} entries)`, changed.length === 0,
      changed.slice(0, 4).map(k => `${k}:\n        was: ${JSON.stringify(frozen[k])}\n        now: ${JSON.stringify(served[k])}`).join('\n      ')
      + (changed.length > 4 ? `\n      … and ${changed.length - 4} more` : ''));
  }
}

// ══ 7. share keys ════════════════════════════════════════════════════════
section('7. share keys: a reader with more access is never cut off');
{
  const LADDER = ['level1', 'level2', 'level3', 'admin'];
  // Payroll's level 2 is the coder, a grant beside the approver's rather than
  // above it (payrollAccess): it is no rung of Payroll's ladder.
  const ladderOf = d => (d === 'payroll' ? LADDER.filter(l => l !== 'level2') : LADDER);
  const bad = [];
  for (const d of DIVS) for (const c of Object.values(help.CONTROLS)) {
    if (!c.divisions.includes(d)) continue;
    for (const key of help.keysForUses(d, [c.key])) {
      const LADDER = ladderOf(d);
      const met = LADDER.map(l => share.meets(key, at(d, l), { owner: false }));
      const first = met.indexOf(true);
      if (first >= 0 && met.slice(first).some(x => !x)) bad.push(`${c.key}@${d}: ${key} met at ${LADDER[first]} but not at ${LADDER[met.lastIndexOf(false)]}`);
    }
  }
  assert('every share key a control makes, once met at a level, is met at every level above it', bad.length === 0, bad.join('\n      '));
  const god = login({}, { role: 'admin', isPlatformAdmin: true });
  const cut = [];
  for (const d of DIVS) for (const lvl of ['level2', 'level3']) {
    const L = at(d, lvl);
    for (const [topic, opts] of asksOf(d)) {
      const h = help.helpFor(L, d, topic, opts);
      if (!h) continue;
      const keys = [`n:${d}`].concat(help.keysForUses(d, help.readBack(d, h.text, h.uses) || []));
      for (const [who, R] of [['admin', at(d, 'admin')], ['platform admin', god]]) {
        const miss = keys.filter(k => !share.meets(k, R, { owner: false }));
        if (miss.length) cut.push(`${d} ${lvl} ${topic}${opts.tab ? '@' + opts.tab : ''} → ${who}: ${miss.join(', ')}`);
      }
    }
  }
  assert('an administrator of the division (and a platform admin) meets every level 2 and level 3 help answer there', cut.length === 0, cut.slice(0, 6).join('\n      '));
  const docs2 = help.helpFor(at('turf', 'level2'), 'turf', 'documents');
  const k2 = help.keysForUses('turf', help.readBack('turf', docs2.text, docs2.uses));
  assert('  e.g. Turf level 2\'s documents help names "Move to trash" (not an admin\'s button: they get Delete) and is keyed hn:turf:edit, which an admin meets',
    /Move to trash/.test(docs2.text) && k2.includes('hn:turf:edit') && !k2.some(k => /own_trash/.test(k)), k2);
  assert('  while what the asker is told still follows own_trash: an admin is never told of "Move to trash"',
    !/Move to trash/.test(help.helpFor(at('turf', 'admin'), 'turf', 'documents').text));
}

// ══ 8. the other pages: the plan's cases ═════════════════════════════════
section('8. the other panel pages (6.3): the plan\'s cases');
{
  const all = (L, d) => topicsOf(d).map(t => (help.helpFor(L, d, t) || { text: '' }).text).join(' ');
  // Trucking level 1, "add a haul?"
  const t1 = all(at('trucking', 'level1'), 'trucking');
  assert('Trucking level 1 never hears "+ Add Row", "Upload CSV", "CSV Template" or "+ Add assignment"',
    !/"\+ Add Row"|"Upload CSV"|"CSV Template"|"\+ Add assignment"/.test(t1), t1.slice(0, 300));
  assert('  and is told adding to the haul log takes level 2 or above in Trucking',
    /adding and changing rows takes level 2 or above in Trucking\./.test(help.helpFor(at('trucking', 'level1'), 'trucking', 'haul_log').text));
  // Trucking level 2, "move a haul on yesterday's board?" and today's.
  const b2 = help.helpFor(at('trucking', 'level2'), 'trucking', help.THIS_TAB, { tab: 'scheduler' });
  assert('Trucking level 2 on the Scheduler tab: this_tab is the dispatch board', b2 && b2.topic === 'dispatch_board', b2 && b2.topic);
  assert('  an earlier day\'s board: it hears that takes level 3 or admin in Trucking',
    /a haul dated before today takes level 3 or admin in Trucking, and below that an earlier day's board is read-only\./.test(b2.text), b2.text);
  assert('  today\'s: it hears the steps, by the button it has',
    /To book a driver, open the day and use "\+ Add assignment", or click the driver's row at the hour they start\./.test(b2.text)
      && /Changing the board for today and later days takes level 2 or above in Trucking/.test(b2.text), b2.text);
  const b3 = help.helpFor(at('trucking', 'level3'), 'trucking', 'dispatch_board').text;
  assert('  level 3 hears it changes the board on any day, and no level it lacks',
    /Your level changes the board on any day, earlier days included\./.test(b3) && !/takes level 3/.test(b3), b3);
  const b1 = help.helpFor(at('trucking', 'level1'), 'trucking', 'dispatch_board').text;
  assert('  level 1 reads the boards and hears what changing them takes, with no "+ Add assignment"',
    /changing them takes level 2 or above in Trucking for today and later days, and level 3 or admin in Trucking for an earlier day/.test(b1)
      && !/Add assignment/.test(b1), b1);

  // Payroll: the coder hears nothing; an approver hears the buttons.
  const coder = at('payroll', 'level2');
  assert('a payroll coder (payroll level 2) gets no Payroll help at all: Approve Selected is never named',
    help.topicsFor(coder, 'payroll').length === 0 && topicsOf('payroll').every(t => help.helpFor(coder, 'payroll', t) === null)
      && !tools.toolsFor(ctx.divisionScope(coder), 'payroll', coder, { renders: [] }).some(x => x.name === 'get_help'));
  const ap1 = help.helpFor(at('payroll', 'level1'), 'payroll', 'review_queue').text;
  assert('a payroll approver hears "Approve Selected" and "Approve & Inject"', /"Approve Selected"/.test(ap1) && /"Approve & Inject"/.test(ap1), ap1);
  assert('  and below level 3 that haul prices take level 3 or admin in Payroll, with no price named',
    /Haul prices in the approve windows take level 3 or admin in Payroll/.test(ap1) && !/\$\s?\d/.test(ap1));
  assert('  which level 3 is not told', !/Haul prices/.test(help.helpFor(at('payroll', 'level3'), 'payroll', 'review_queue').text));
  assert('on Payroll\'s Approved tab this_tab is the review queue; on Reports, the reports',
    help.helpFor(at('payroll', 'level1'), 'payroll', help.THIS_TAB, { tab: 'approved' }).topic === 'review_queue'
      && help.helpFor(at('payroll', 'level1'), 'payroll', help.THIS_TAB, { tab: 'reports' }).topic === 'reports');

  // Safety: the crew never hears of the supervisor's tabs.
  for (const lvl of ['level1', 'level2']) {
    const crew = at('safety', lvl);
    const text = all(crew, 'safety');
    assert(`safety crew (${lvl}): never hears of the Sign-Off Report, Sign Rate or Safety Hours, or their downloads`,
      text && !/Sign-Off Report|Sign Rate|Safety Hours|sign rate|safety hours|"Export CSV"|"Download Excel"|"Post document"|"Archive"/.test(text), text);
    assert(`  is told how to sign, and that posting and archiving take level 3 or admin in the Safety Center`,
      /"Sign & submit"/.test(text) && /Posting and archiving forms take level 3 or admin in the Safety Center\./.test(text), text);
    assert('  and on a supervisor\'s tab name this_tab is nothing',
      ['report', 'rate', 'hours'].every(tab => help.helpFor(crew, 'safety', help.THIS_TAB, { tab }) === null && !help.topicsFor(crew, 'safety', { tab }).includes(help.THIS_TAB)));
  }
  for (const lvl of ['level3', 'admin']) {
    const sup = at('safety', lvl);
    const rp = help.helpFor(sup, 'safety', help.THIS_TAB, { tab: 'rate' });
    assert(`a safety supervisor (${lvl}) hears of the Sign-Off Report, Sign Rate and Safety Hours, and how to post`,
      rp && rp.topic === 'reports' && /the Sign-Off Report tab/i.test(rp.text) && /the Sign Rate tab/i.test(rp.text) && /the Safety Hours tab/i.test(rp.text)
        && /"Post document"/.test(help.helpFor(sup, 'safety', 'documents').text), rp && rp.text);
  }
  {
    // An explicit Safety Center grant beats platform admin (safetyLevelFor).
    const crewAdmin = login({ safety: 'level1' }, { role: 'admin', isPlatformAdmin: true });
    assert('  a platform admin whose Safety Center grant is crew is crew here (safetyCapabilities)',
      !help.topicsFor(crewAdmin, 'safety').includes('reports'));
  }

  // Scheduler: its own haul window.
  const s1 = help.helpFor(at('scheduler', 'level1'), 'scheduler', 'hauls').text;
  const s2 = help.helpFor(at('scheduler', 'level2'), 'scheduler', 'hauls').text;
  const s3 = help.helpFor(at('scheduler', 'level3'), 'scheduler', 'hauls').text;
  assert('Scheduler level 1: sees hauls, cannot change them (level 2 today and later, level 3 earlier), changes its own bookings',
    /The hauls show at every level; changing them takes level 2 or above in Scheduler for today and later days, and level 3 or admin in Scheduler for an earlier day\./.test(s1), s1);
  assert('  level 2: changes hauls dated today or later; an earlier day takes level 3 or admin',
    /Changing hauls dated today or later takes level 2 or above in Scheduler; a haul on an earlier day takes level 3 or admin in Scheduler\./.test(s2), s2);
  assert('  level 3: any day', /Your level moves and changes hauls on any day\./.test(s3) && !/takes level/.test(s3), s3);
  {
    // An older account with no role map holds the Scheduler or Executive
    // through users.divisions or the company's list, but scheduler.html and
    // executive.html let in only a platform admin or a role-map grant (F2).
    for (const d of ['scheduler', 'executive']) {
      const fallback = Object.assign(login({}, { role: 'level3', allowedDivisions: [d] }), { divisionRoles: null });
      assert(`  an account with no role map, holding ${d} only through its divisions list, gets no ${d} help (the page turns it away)`,
        ctx.resolveDivision(d, fallback) === d && help.topicsFor(fallback, d).length === 0
          && topicsOf(d).every(t => help.helpFor(fallback, d, t) === null)
          && !tools.toolsFor(ctx.divisionScope(fallback), d, fallback, { renders: [] }).some(x => x.name === 'get_help'),
        help.topicsFor(fallback, d));
      const noKey = Object.assign(login({ turf: 'level3' }, { role: 'level3' }), { allowedDivisions: ['turf', d] });
      assert(`    nor a role map that does not name ${d}`, help.topicsFor(noKey, d).length === 0, help.topicsFor(noKey, d));
      const god = Object.assign(login({}, { role: 'admin', isPlatformAdmin: true }), { divisionRoles: null });
      assert(`    while a platform admin (no map) and a level 1 ${d} grant still get it`,
        help.topicsFor(god, d).length > 0 && help.topicsFor(at(d, 'level1'), d).length > 0,
        [help.topicsFor(god, d), help.topicsFor(at(d, 'level1'), d)]);
    }
  }

  // Quarry Sales: Everyone's only for a Quarry login.
  const qs = help.helpFor(login({ quarry_sales: 'level1' }), 'quarry_sales', 'loads').text;
  const qsq = help.helpFor(login({ quarry_sales: 'level1', quarry: 'level1' }), 'quarry_sales', 'loads').text;
  assert('Quarry Sales: "Everyone\'s" is named only to a login that also holds Quarry (canSeeCompany)',
    !/Everyone's/.test(qs) && /"Everyone's"/.test(qsq), [qs, qsq]);

  // Money a level cannot read: its level, never a figure.
  for (const [d, re] of [['dust', /take level 3 or admin in Dust Control: below that they read "Not shown at your level"/],
    ['quarry', /take level 3 or admin in Quarry: below that they read "Not shown at your level"/]]) {
    const a2 = help.helpFor(at(d, 'level2'), d, 'access_levels').text;
    const a3 = help.helpFor(at(d, 'level3'), d, 'access_levels').text;
    assert(`${d} level 2 is told pay takes level 3 or admin; level 3 is not`, re.test(a2) && !re.test(a3), [a2, a3]);
  }

  // Dust Control's Analytics tab, against dust.html (6.3 review D1): every
  // sub-tab the page draws is one the help covers, a sub-tab the page hides
  // Export PDF on is named as the one it does not save, and the Equipment
  // view's cost recovery is named only where the server sends its costs.
  {
    const html = fs.readFileSync(root('dust.html'), 'utf8');
    const subs = [...html.matchAll(/<button class="an-subtab[^"]*" data-an="([a-z]+)">([^<]+)<\/button>/g)].map(m => ({ key: m[1], label: m[2] }));
    const noPdf = subs.filter(s => new RegExp(`\\.an-export-btn'\\)\\.style\\.display = panel === '${s.key}' \\? 'none'`).test(html));
    // How the help says each sub-tab: the four tracking views by kind, any
    // other by its own control's button.
    const SAID = { customer: /customer and financial views/, financial: /customer and financial views/, profit: /profit margin calculators/,
      actual: /profit margin calculators/ };
    const eqCosts = require(root('api/equipment-utilization.js'))._test.canSeeCosts;
    assert('(setup) dust.html draws its Analytics sub-tabs, Equipment among them, and hides Export PDF on Equipment',
      subs.length >= 5 && subs.some(s => s.key === 'equipment') && noPdf.map(s => s.key).join() === 'equipment', { subs, noPdf });
    const bad = [];
    const logins = ['level1', 'level2', 'level3', 'admin'].map(l => [l, at('dust', l)])
      .concat([['level 2 holding Executive', login({ dust: 'level2', executive: 'level1' }, { role: 'level2' })]]);
    for (const [name, L] of logins) {
      const h = help.helpFor(L, 'dust', help.THIS_TAB, { tab: 'analytics' });
      const text = h ? h.text : '';
      const pdfSentence = (text.split(/(?<=\.) /).find(x => /"Export PDF"/.test(x)) || '');
      for (const s of subs) {
        const c = Object.values(help.CONTROLS).find(x => x.divisions.includes('dust') && x.claim === `data-an="${s.key}">${s.label}</button>`);
        const said = SAID[s.key] ? SAID[s.key].test(text) : Boolean(c && text.includes(c.mention));
        if (!said) bad.push(`${name}: the "${s.label}" sub-tab is not in the help`);
      }
      for (const s of noPdf) if (!pdfSentence.includes(`but "${s.label}"`)) bad.push(`${name}: says "Export PDF" saves "${s.label}" too: ${pdfSentence}`);
      if (/saves the view as a PDF/.test(text)) bad.push(`${name}: "saves the view" with no exception`);
      const recovery = /cost recovery/.test(text);
      if (recovery && !eqCosts(L, 'dust')) bad.push(`${name}: told of cost recovery the server does not send it`);
      if (['level3', 'admin'].includes(name) && !recovery) bad.push(`${name}: not told of the cost recovery it sees`);
    }
    assert('Dust Analytics: the help covers every sub-tab dust.html draws, says "Export PDF" saves all but Equipment, and names Equipment\'s cost recovery only where the server sends it',
      bad.length === 0, bad.join('\n      '));
  }

  // Fuel Admin: the grant opens all of it; nothing without it.
  const fa = login({ fuel_admin: 'level1' });
  assert('Fuel Admin: a holder hears "Approve Selected" and "Mark Balanced"; a login without the grant hears nothing',
    /"Approve Selected"/.test(all(fa, 'fuel_admin')) && /"Mark Balanced"/.test(all(fa, 'fuel_admin'))
      && help.topicsFor(at('trucking', 'admin'), 'fuel_admin').length === 0);

  // Each page's tab table and limits.
  const badTabs = [];
  for (const d of OFFICE) {
    for (const [tab, topic] of Object.entries(help.tabTopicsOf(d))) {
      if (!help.PAGE_TABS[d].includes(tab) || !help.topicsOf(d)[topic]) badTabs.push(`${d}: ${tab} → ${topic}`);
    }
    const dead = topicsOf(d).filter(t => !['level1', 'level2', 'level3', 'admin'].some(l => help.helpFor(at(d, l), d, t))
      && !help.helpFor(login({ [d]: 'level1', quarry: 'level1' }), d, t));
    if (dead.length) badTabs.push(`${d}: no level hears ${dead.join(', ')}`);
  }
  assert('every page\'s this_tab table names its own tabs and topics, and every topic is heard at some level', badTabs.length === 0, badTabs.join('; '));
  const lim = help.helpFor(at('trucking', 'level2'), 'trucking', 'haul_log').limits;
  assert('the limits say which screen the text is about (Trucking\'s, not the job pages\')',
    lim.length === 3 && /the Trucking page only/.test(lim[1]) && !/job pages/.test(lim.join(' ')), lim);
  assert('  and the job pages keep their own', /job pages/.test(help.helpFor(at('turf', 'level2'), 'turf', 'documents').limits[1]));
}

// ══ 9. shared answers read by somebody else (6.3 review) ═════════════════
section('9. a shared help answer, read by a colleague who meets its keys');
{
  // An "unless" sentence is served to a login that lacks a control. A
  // colleague with more access, a platform admin, or the owner after a
  // promotion meets every key of that answer, so on the other pages such a
  // sentence is written to read right for anyone: what a thing takes and
  // what shows below it, never "your level" or "for you" (words quoted from
  // the page, like "Not shown at your level", are the page's own) (F5).
  const second = sent => /\byou(?:r)?\b/i.test(sent.replace(/"[^"]*"/g, '""'));
  const bad = [];
  for (const d of OFFICE) {
    for (const [name, t] of Object.entries(help.topicsOf(d))) {
      for (const sn of t.sentences) if (sn.unless && sn.unless.length && second(sn.text)) bad.push(`${d}.${name}: ${sn.text}`);
    }
  }
  assert('every "unless" sentence on the other pages reads right for anyone (no "your level", no "for you")', bad.length === 0, bad.join('\n      '));
  // The same, as a reader sees it: for every owner and reader of the same
  // page who meets every key of the owner's answer, each sentence the
  // reader would not be told themselves is written for anyone.
  const wrong = [];
  let pairs = 0;
  const people = d => ['level1', 'level2', 'level3', 'admin'].map(l => [l, at(d, l)])
    .concat([['platform admin', login({}, { role: 'admin', isPlatformAdmin: true })]]);
  for (const d of OFFICE) {
    const ps = people(d);
    for (const [topic, opts] of asksOf(d)) {
      for (const [on, O] of ps) {
        const h = help.helpFor(O, d, topic, opts);
        if (!h) continue;
        const back = help.readBack(d, h.text, h.uses);
        if (!back) continue;
        const keys = [`n:${d}`].concat(help.keysForUses(d, back));
        for (const [rn, R] of ps) {
          if (rn === on || !keys.every(k => share.meets(k, R, { owner: false }))) continue;
          pairs++;
          const own = (help.helpFor(R, d, topic, opts) || { text: '' }).text;
          for (const sent of h.text.split(/(?<=\.) /)) {
            if (!own.includes(sent) && second(sent)) wrong.push(`${d} ${topic}${opts.tab ? '@' + opts.tab : ''}: ${on} → ${rn}: ${sent}`);
          }
        }
      }
    }
  }
  assert(`  and read by each colleague who meets its keys (${pairs} owner/reader pairs), no sentence says "you" of the owner's level`,
    pairs > 1000 && wrong.length === 0, wrong.slice(0, 6).join('\n      '));

  // Executive answers are their owner's only in a share (owner,
  // 2026-12-17); help about the Executive page as well, though it is page
  // layout with no figure (F4). Another Executive holder does not read it.
  const owner = at('executive', 'level1');
  const other = at('executive', 'admin');
  const h = help.helpFor(owner, 'executive', 'finding_things');
  const keyed = share.TOOL_KEYS.get_help({ authz: owner, division: 'executive' }, { topic: 'finding_things' }, { help: h, helpUses: h && h.uses });
  const ks = (keyed || []).map(k => k.key);
  assert('a shared Executive help answer is its owner\'s only: another Executive holder does not meet it, the owner does',
    h && ks.includes(`only:${owner.userId}`) && !ks.every(k => share.meets(k, other, { owner: false }))
      && ks.every(k => share.meets(k, owner, { owner: true })), ks);
  const refused = share.TOOL_KEYS.get_help({ authz: owner, division: 'executive' }, { topic: 'nothing_here' }, { error: 'No such topic.' });
  assert('  and so is a refused one', (refused || []).some(k => k.key === `only:${owner.userId}`), refused);
  const t2 = at('trucking', 'level2');
  const th = help.helpFor(t2, 'trucking', 'haul_log');
  const tk = share.TOOL_KEYS.get_help({ authz: t2, division: 'trucking' }, { topic: 'haul_log' }, { help: th, helpUses: th && th.uses }).map(k => k.key);
  assert('  while another page\'s help is still read by a colleague at the same level or above', !tk.some(k => k.startsWith('only:'))
    && tk.every(k => share.meets(k, at('trucking', 'level3'), { owner: false })), tk);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
