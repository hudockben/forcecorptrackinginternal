#!/usr/bin/env node
'use strict';
/**
 * 7B-0: Mathis stops offering the wrong card for the Quarry page's words.
 *
 * Until the quarry kinds land, a request about a Sales Tracking, Daily
 * Tracking or Crushing line on the Quarry page, a scale-house ticket or a
 * quarry list opens NO change family: before this change several of them
 * opened a crew Scheduler booking delete, one's own fuel entries, a
 * driver's haul report, a purchase order, the Scale of Economy or a job
 * division's Manage Lists. The phrasings are the scout's probe table (names
 * are stand-ins). The requests that were right stay right: one's own
 * timesheet, one's own Quarry Sales drafts, and the families each fix
 * yields from, asked for in their own words.
 *
 * Also: the model is told the Quarry page's lines are changed on that page
 * for now (with no division's name in the system prompt).
 *
 * 7B-3: a Sales Tracking line, a scale ticket and a scale-house submission
 * now open the Sales Tracking cards (family quarry-sales) and nothing else;
 * Daily Tracking and Crushing still open nothing, and the model is told only
 * those are changed on the page.
 *
 * Run: node scripts/test-mathis-quarry-intent.js   (no database, no model)
 */
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';

const intent = require(path.join(ROOT, 'api/lib/mathis-actions/intent.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined ? '  — ' + JSON.stringify(d).slice(0, 600) : '')); }
};
const section = t => console.log('\n' + t);
const read = m => {
  const r = intent.readIntent(m, {});
  return { families: r.families || [], delFamilies: r.delFamilies || [], delKinds: r.delKinds || {}, po: !!r.poChange, change: !!r.change };
};
const opensNothing = r => !r.po && !r.families.length && !r.delFamilies.length && !Object.keys(r.delKinds).length;

section('Quarry words that opened the wrong family now open none (scout 2.2)');
// [typed, what it opened before 7B-0]
const WRONG = [
  ['fix the scale ticket for Sample Customer A', 'a purchase order'],
  ['fix the weigh ticket for Sample Customer A', 'a purchase order'],
  ['delete the scale entry for Sample Customer A from 12/02', 'a Scale of Economy delete'],
  ['change the tons on the scale entry for Sample Customer A to 22', 'the Scale of Economy'],
  ['delete the scale house submission for Sample Customer A from 12/02', 'a crew booking'],
  ['delete the crushing line from Monday', 'a crew booking delete'],
  ['remove the crusher line from Tuesday', 'a crew booking delete'],
  ['change the tons per load on the 12/03 crushing entry to 25', "a driver's haul report"],
  ['change the fuel gallons on Monday\'s crushing row to 40', 'one\'s own fuel entries and Fuel Admin'],
  ['set the diesel gallons on the daily tracking line for Sample Pit One on 12/02 to 30', 'fuel'],
  ['remove Test Foreman One\'s 8 hours on the loader from Monday', 'a crew booking'],
  ['take Test Foreman One off the loader at the pit on Monday', 'a crew booking'],
  ['delete the sales tracking line for Sample Customer A from 12/02', 'a crew booking'],
  ['change Test Foreman One\'s rate to 30 in the quarry employee list', "a job division's Manage Lists"],
  ['add Test Loader 20 to the equipment list at the pit', "a job division's Manage Lists"],
];
// 7B-3: a scale ticket, a scale-house submission and a Sales Tracking line
// now open the Sales Tracking cards (the family one's own sale drafts share),
// and nothing else: the wrong family stays shut.
const SALES_NOW = /\bscale[\s-]*house\b|\b(?:scale|weigh)\s+ticket\b|\bsales\s+tracking\b/i;
const onlySales = r => !r.po && r.families.every(f => f === 'quarry-sales') && r.delFamilies.every(f => f === 'quarry-sales')
  && Object.keys(r.delKinds).every(f => f === 'quarry-sales');
for (const [m, before] of WRONG) {
  const r = read(m);
  if (SALES_NOW.test(m)) ok(`"${m}" opens only the Sales Tracking cards (was ${before})`, onlySales(r) && r.families.includes('quarry-sales'), r);
  else ok(`"${m}" opens nothing (was ${before})`, opensNothing(r), r);
}

section('Other quarry words still open nothing; Sales Tracking lines open their cards (7B-3)');
for (const m of [
  'delete the 12/03 crushing entry',
  'change the loads on Monday\'s crushing row to 40',
  'add a crushing line for 12/03: 40 loads of Sample Quarry Product',
  'add a daily tracking line for Test Foreman One, 8 hours on the loader',
]) {
  const r = read(m);
  ok(`"${m}"`, opensNothing(r), r);
}
for (const [m, del] of [
  ['change the price on the sales tracking line for Sample Customer A to 14', false],
  ['delete the 12/02 sales tracking line', true],
]) {
  const r = read(m);
  ok(`"${m}" opens the Sales Tracking cards${del ? ', the delete too' : ''}`, onlySales(r) && r.families.includes('quarry-sales') && r.delFamilies.includes('quarry-sales') === del, r);
}
// Which of the family's two deletes: a draft's words the drafts' alone, a
// Sales Tracking line's (a line, row, load, scale ticket, or a sale taken off
// Sales Tracking or the scale house) the lines' alone, neither both.
for (const [m, kinds] of [
  ['delete my Tuesday sale draft', ['qsales.delete']],
  ['delete the Fuel cans quarry sale draft', ['qsales.delete']],
  ['delete the 12/02 sales tracking line', ['quarry.sale.delete']],
  ['delete the scale ticket for Sample Customer A', ['quarry.sale.delete']],
  ['delete Tuesday\'s sale from sales tracking', ['quarry.sale.delete']],
  ['delete the sale on 12/02 to Sample Customer A', null],
]) {
  const r = read(m);
  const got = (r.delKinds || {})['quarry-sales'] || null;
  ok(`"${m}": ${kinds ? 'the ' + kinds.join() + ' delete alone' : 'both deletes, as before'}`, r.delFamilies.includes('quarry-sales') && JSON.stringify(got) === JSON.stringify(kinds), r);
}

section('Requests that were right stay right');
const has = (m, f) => { const r = read(m); return { r, yes: r.families.includes(f) }; };
for (const [m, f] of [
  ['fix my hours on the loader yesterday', 'timesheet'],
  ['delete my Tuesday sale draft', 'quarry-sales'],
  ['change the price on my sale draft for Sample Customer A to 14', 'quarry-sales'],
  ['delete the sale on 12/02 to Sample Customer A', 'quarry-sales'],
  ['change the price on Tuesday\'s quarry sale to $14 a ton', 'quarry-sales'],
  // The families each fix yields from, in their own words.
  ['change the gallons on my 12/02 fuel entry to 40', 'fuel'],
  ['delete my fuel entry from Monday', 'fuel'],
  ['change the tons on my load from Monday to 22', 'driver'],
  ['fix the ticket on PO-0043', 'PO'],
  ['delete the scale entry for 2100', 'scale'],
  ['delete the Scale of Economy entry for sod install', 'scale'],
  ['remove Test Foreman One from Sample Job 100 on Monday', 'scheduler-booking'],
  ['put Test Foreman One on Sample Job 100 tomorrow', 'scheduler-booking'],
  // A job's booking that also asks to update its Daily Tracking (the job pages keep one too).
  ['put Sample Job 100 on hold tomorrow and update daily tracking', 'scheduler-booking'],
  ['change Test Foreman One\'s prevailing rate to 30 in the employee list', 'pick-list'],
]) {
  if (f === 'PO') { const r = read(m); ok(`"${m}" is a purchase-order change`, r.po, r); continue; }
  const { r, yes } = has(m, f);
  ok(`"${m}" opens ${f}`, yes, r);
}
{
  const r = read('delete my Tuesday sale draft');
  ok('…and a draft delete still opens the drafts delete', r.delFamilies.includes('quarry-sales'), r);
  const b = read('remove Test Foreman One from Sample Job 100 on Monday');
  ok('…and a booking delete still opens the booking delete', b.delFamilies.includes('scheduler-booking'), b);
}

section('The model is told the Quarry page\'s other lines are changed there for now (no division named)');
{
  const SYSTEM = require(path.join(ROOT, 'api/ai/mathis.js')).SYSTEM;
  // 7B-3: the Sales Tracking lines have their cards now; Daily Tracking and Crushing are still the page's.
  ok('the CHANGES part says the daily tracking and crushing lines have no card yet and are changed on their page',
    /daily tracking and crushing lines[^.]*changed on (?:that|their|the) page/i.test(SYSTEM) && !/sales tracking, daily tracking/i.test(SYSTEM),
    SYSTEM.slice(SYSTEM.indexOf('CHANGES'), SYSTEM.indexOf('CHANGES') + 200));
  ok('…and that a division\'s sales tracking lines take a card (up to ten on one, a delete one at a time)',
    /to a division's sales tracking lines \(add or change up to ten lines on one card, or delete one/.test(SYSTEM));
  ok('…and names no division', !/\bQuarry\b/.test(SYSTEM));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
