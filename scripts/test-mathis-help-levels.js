#!/usr/bin/env node
'use strict';
/**
 * Written help at the asker's level (step 6, PR 6.1).
 *
 * Run: node scripts/test-mathis-help-levels.js
 *
 * The owner's rule is "match the pages": Mathis's help names only the
 * buttons the login actually has, and a control the login lacks gets one
 * sentence naming the level it takes, with no button name and no menu path.
 * Sales is view-only.
 *
 *   1. For the four job divisions × level 1, level 2, sales, level 3 and
 *      admin (and a platform admin, a login holding another division, and a
 *      sign-in role with no grant in the division), every topic and this_tab
 *      on every tab:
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
 *      every topic's text for the four divisions × sales, level 1, level 2,
 *      level 3 and admin, and which topic this_tab is on every tab. The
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
const LEVELS = ['level1', 'level2', 'sales', 'level3', 'admin'];
let uid = 7100;
const login = (roles, extra = {}) => Object.assign({ userId: ++uid, username: `help-${uid}`, companyCode: 'ZZHELP', role: 'level1',
  divisionRoles: roles, allowedDivisions: Object.keys(roles), isPlatformAdmin: false }, extra);
const at = (d, lvl) => login({ [d]: lvl }, { role: lvl });
const TOPICS = Object.keys(help.JOB_TOPICS);
const TABS = Object.keys(ctx.TAB_LABEL);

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
    const asks = TOPICS.map(t => [t, {}]).concat(TABS.map(tab => [help.THIS_TAB, { tab }]));
    for (const [topic, opts] of asks) {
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
  assert(`(control) help served for every login (${served} answers)`, served > 4 * 5 * 6, served);
  assert('no answer names a control the login lacks, uses one, fails to read back, or is not met by its own asker', problems.length === 0,
    problems.slice(0, 12).join('\n      '));

  // Logins that must get nothing.
  const other = login({ paving: 'level3' }, { role: 'level3' });
  assert('a login holding another division gets no help for this one (its sign-in role is not a grant here)',
    DIVS.filter(d => d !== 'paving').every(d => help.topicsFor(other, d).length === 0 && help.helpFor(other, d, 'purchase_orders') === null));
  const noGrant = login({ quarry: 'level3' }, { role: 'admin' });
  assert('  nor a login whose sign-in role is admin but which holds no job division',
    DIVS.every(d => help.topicsFor(noGrant, d).length === 0));
  assert('  nor one with no login at all', DIVS.every(d => help.topicsFor(null, d).length === 0 && help.helpFor(null, d, 'documents') === null));
}

// ══ 2. the plan's cases ══════════════════════════════════════════════════
section('2. the plan\'s cases (3.2)');
{
  const all = (L, d) => TOPICS.map(t => (help.helpFor(L, d, t) || { text: '' }).text).join(' ');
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
    && DIVS.some(d => ['edit', 'manage', 'cost', 'delete'].includes(help.needOf(c.key, d)))).map(c => c.mention);
  for (const d of DIVS) {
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
  const money = [];
  for (const d of DIVS) for (const lvl of LEVELS) for (const t of TOPICS) {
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
  for (const n of ['bogus', 'edit ', 'tab:nowhere', 'po.fly', 'trucking.board:yesterday', '', null, 'hn:turf:edit']) {
    assert(`an unknown need (${JSON.stringify(n)}) is not met, even for a platform admin`, help.needKnown(n) === false && help.needMet(god, 'turf', n) === false);
  }
  assert('  and a check that throws is not met', help.needMet({ get divisionRoles() { throw new Error('boom'); }, userId: 1 }, 'turf', 'edit') === false);

  const L = at;
  const lvlCase = (need, want) => DIVS.every(d => LEVELS.every(l => help.needMet(L(d, l), d, need) === want.includes(l)));
  assert('view: every level but Turf\'s and Paving\'s sales (the pages\' !perm.isSales; Kiewit\'s pages read an unknown level as level 1)',
    DIVS.every(d => LEVELS.every(l => help.needMet(L(d, l), d, 'view') === (l !== 'sales' || !['turf', 'paving'].includes(d)))));
  assert('edit: level 2 up (perm.canEdit)', lvlCase('edit', ['level2', 'level3', 'admin']));
  assert('manage: level 3 up (perm.canDeleteProject)', lvlCase('manage', ['level3', 'admin']));
  assert('cost: level 3 and admin (perm.canSeeJobCost, canSeePay)', lvlCase('cost', ['level3', 'admin'])
    && DIVS.every(d => LEVELS.every(l => help.needMet(L(d, l), d, 'cost') === ctx.canSeePay(L(d, l), d))));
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
      && help.levelWords('quarry', 'edit') === null);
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
  for (const d of DIVS) for (const lvl of LEVELS) for (const tab of [null, 'po', 'docs', 'info', 'cost', 'crm']) {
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
    const should = Boolean(tab && help.TAB_TOPIC[tab] && ctx.tabVisible(L, d, tab));
    if (thisTab !== should) problems.push(`${d} ${lvl} @${tab}: this_tab ${thisTab}`);
  }
  assert('per login and tab, the enum is exactly the topics with text, this_tab only for an open tab with a topic', problems.length === 0,
    problems.slice(0, 8).join('\n      '));
  const quarry = login({ quarry: 'level3' }, { role: 'level3' });
  assert('  and no tool at all where nothing is written', !tools.toolsFor(ctx.divisionScope(quarry), 'quarry', quarry, { renders: [] }).some(x => x.name === 'get_help'));
  // Each topic's summary is the same at every level (only which topics are
  // listed, and this_tab, follow the level), so it must hold at every level:
  // no change a level may lack, no figure a level may not read.
  const CHANGE = /\b(?:rais|record|upload|edit|enter|delet|creat|add|remov|approv|submit|pric)\w*|\bpay rates?\b|\bcosts?\b/i;
  const loud = Object.entries(help.JOB_TOPICS).filter(([, t]) => CHANGE.test(t.summary)).map(([k, t]) => `${k}: ${t.summary}`);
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
  for (const [topic, t] of Object.entries(help.JOB_TOPICS)) {
    for (const x of t.sentences) {
      const gated = PLACE_KEY.test(x.text) || (x.uses || []).length > 0 || (x.unless || []).length > 0;
      if (!gated && !(LEVEL_FREE[x.text] && LEVEL_FREE[x.text].length >= 20)) loose.push(`${topic}: ${x.text}`);
    }
  }
  assert('every sentence served at every level (no control, no uses, no unless) is on the reviewed list with a reason', loose.length === 0,
    loose.join('\n      ') + '\n      — give it the `uses`/`unless` of what it names, or add it to LEVEL_FREE with why it holds at every level');
  const known = new Set(Object.values(help.JOB_TOPICS).flatMap(t => t.sentences.map(x => x.text)));
  const stale = Object.keys(LEVEL_FREE).filter(k => !known.has(k));
  assert('  and every entry on that list is still a sentence of the help', stale.length === 0, stale.join(' | '));

  // The texts, per division × level × topic, and this_tab per tab.
  const served = {};
  const FROZEN_LEVELS = ['sales', 'level1', 'level2', 'level3', 'admin'];
  for (const d of DIVS) for (const lvl of FROZEN_LEVELS) {
    const L = at(d, lvl);
    served[`${d} ${lvl} topics`] = help.topicsFor(L, d).join(', ');
    for (const t of TOPICS) {
      const h = help.helpFor(L, d, t);
      served[`${d} ${lvl} ${t}`] = h ? h.text : null;
    }
    for (const tab of TABS) {
      const h = help.helpFor(L, d, help.THIS_TAB, { tab });
      if (h) served[`${d} ${lvl} this_tab@${tab}`] = h.topic;
    }
  }
  const FIXTURE = root('scripts/fixtures/mathis-help-served.js');
  if (process.argv.includes('--write-served')) {
    const keys = Object.keys(served).sort();
    const body = keys.map(k => `  ${JSON.stringify(k)}: ${JSON.stringify(served[k])},`).join('\n');
    fs.writeFileSync(FIXTURE, "'use strict';\n"
      + '// What Mathis\'s written help tells each level on the four job pages\n'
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
  const bad = [];
  for (const d of DIVS) for (const c of Object.values(help.CONTROLS)) {
    if (!c.divisions.includes(d)) continue;
    for (const key of help.keysForUses(d, [c.key])) {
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
    const asks = TOPICS.map(t => [t, {}]).concat(TABS.map(tab => [help.THIS_TAB, { tab }]));
    for (const [topic, opts] of asks) {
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
