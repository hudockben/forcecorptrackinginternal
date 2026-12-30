#!/usr/bin/env node
'use strict';
/**
 * Job money a save below level 3 does not change: the merge rules of
 * api/lib/job-money-keep.js, case by case, and who may set job money
 * (mayPriceBid in api/lib/auth.js). No database: the handlers that run these
 * rules over Postgres are scripts/test-job-money-keep-sql.js.
 *
 * The split by year's bid budget a keeper saves is the server's (keepYears):
 * each edit the job card offers (cyrSet, cyrAddYear, cyrDropYear, lifted from
 * tracker.html) made on a copy whose prices are stale or left out gives the
 * split a level 3 page makes of it over the stored prices. The markers a line
 * is read with in place of its price are taken off, and a job with no record
 * whose line says it was read priced is not made. Where a keeper changes a
 * priced line's quantity or change orders, the line keeps the ones it had for
 * its weight in percent complete (pctBasis).
 *
 * Run: node scripts/test-job-money-keep.js
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const K = require(path.join(ROOT, 'api/lib/job-money-keep.js'));
const auth = require(path.join(ROOT, 'api/lib/auth.js'));
const { keepBid, keepCostRows, changesBeyondStatus } = K;

let passed = 0, failed = 0;
function ok(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 400) : ''}`); }
}
const J = v => JSON.stringify(v);

// Callers, as the handlers describe them.
const T_L2      = { mayPrice: false, mayEditBid: true,  costFree: true };   // Turf level 2, a page that draws no money
const T_L2_OLD  = { mayPrice: false, mayEditBid: true,  costFree: false };  // the same, a page from before (or a script)
const L1        = { mayPrice: false, mayEditBid: false, costFree: true };   // Turf L1, sales, P/K/M L1/L2
const L1_OLD    = { mayPrice: false, mayEditBid: false, costFree: false };
const L3        = { mayPrice: true,  mayEditBid: true,  costFree: false };
const L3_FLAG   = { mayPrice: true,  mayEditBid: true,  costFree: true };   // a level 3 on a page loaded below level 3

const job = (bid, extra) => Object.assign({ id: 'j', 'project-name': 'Job One', bidItems: bid }, extra || {});
const line = (id, uc, extra) => Object.assign({ id, cost_code: 'C', sub_code: 'S' + id, quantity: '10', unit_cost: uc }, extra || {});
const find = (r, id) => r.value.bidItems.find(b => b.id === id);

console.log('\nThe prototype\'s cases');
let r = keepBid(job([line('a', 99, { quantity: '12' })]), job([line('a', 5)]), T_L2);
ok('a matched line keeps its stored price, and takes the sent quantity', find(r, 'a').unit_cost === 5 && find(r, 'a').quantity === '12', J(r));
r = keepBid(job([{ cost_code: 'noid', unit_cost: 9 }]), job([{ cost_code: 'noid', unit_cost: 9 }]), L1);
ok('a stored line with no id keeps its $9', r.value.bidItems.length === 1 && r.value.bidItems[0].unit_cost === 9, J(r));
r = keepBid(job([{ cost_code: 'noid', unit_cost: 1 }]), job([{ cost_code: 'noid', unit_cost: 9 }]), L1);
ok('…and the sent copy of it is ignored (a page that draws no money)', !r.refuse && r.value.bidItems[0].unit_cost === 9, J(r));
r = keepBid(job([line('x', 5), line('x', 9)]), job([line('x', 5), line('x', 9)]), T_L2);
ok('two stored lines sharing an id each keep their own price', r.value.bidItems.length === 2
  && r.value.bidItems[0].unit_cost === 5 && r.value.bidItems[1].unit_cost === 9, J(r));
r = keepBid(job([line('a', 5)]), job([line('a', 5), line('b', 7), line('c', '')]), T_L2);
ok('a priced line the save leaves out is kept', r.value.bidItems.some(b => b.id === 'b' && b.unit_cost === 7), J(r));
ok('an unpriced line Turf level 2 leaves out is removed', !r.value.bidItems.some(b => b.id === 'c'), J(r));
r = keepBid(job([line('a', 5)]), job([line('a', 5), line('c', '')]), L1);
ok('an unpriced line a caller who cannot edit the bid leaves out is kept', r.value.bidItems.some(b => b.id === 'c'), J(r));
r = keepBid(job([line('a', 5), line('n', 40)]), job([line('a', 5)]), T_L2);
ok('a new line from Turf level 2 is added with no price ("")', find(r, 'n').unit_cost === '', J(r));
r = keepBid(job([line('a', 5), line('n', 40)]), job([line('a', 5)]), L1);
ok('a line the server does not hold is not added by a caller who cannot edit the bid', !r.value.bidItems.some(b => b.id === 'n'), J(r));
r = keepBid(job([{ id: 'a', unitCost: 50 }]), job([{ id: 'a', unitCost: 5 }]), T_L2);
ok('a price kept under an old name (unitCost) stays as stored', r.value.bidItems[0].unitCost === 5, J(r));
r = keepBid(job([{ id: 'a', unit_cost: 5, unitCost: 77 }]), job([{ id: 'a', unit_cost: 5 }]), T_L2);
ok('a price key the stored line has not got is removed (a tampered alias)', !('unitCost' in r.value.bidItems[0]) && r.value.bidItems[0].unit_cost === 5, J(r));
r = keepBid(job([line('a', 99)]), job([line('a', 5)]), T_L2_OLD);
ok('a page that does not say it draws no money, changing a price: refused', r.refuse === 'price' && r.value === null, J(r));
r = keepBid(job([line('a', '5.00')]), job([line('a', 5)]), T_L2_OLD);
ok('"5.00" is the stored 5: no change, no refusal', !r.refuse && find(r, 'a').unit_cost === 5, J(r));
r = keepBid(job([line('a', 0)]), job([line('a', '')]), L1_OLD);
ok('0 and blank are both no price: no refusal', !r.refuse, J(r));
r = keepBid(job([line('a', 5)]), job([line('a', 5), line('b', 7)]), L1_OLD);
ok('…leaving out a priced line: refused', r.refuse === 'price', J(r));
r = keepBid({ id: 'j', pinned: true }, job([line('a', 5)]), L1);
ok('a record sent with no bid keeps the stored bid', r.value.bidItems.length === 1 && r.value.bidItems[0].unit_cost === 5 && r.value.pinned === true, J(r));
r = keepBid(job([line('a', 5)]), null, T_L2);
ok('no record: below level 3 with prices, refused', r.refuse === 'insert-priced' && r.value === null, J(r));
r = keepBid(job([]), null, T_L2);
ok('no record: an empty bid is stored', !r.refuse && r.value.bidItems.length === 0, J(r));
r = keepBid(job([line('a', 5)]), null, L3_FLAG);
ok('no record: a level 3 page that draws no money stores its bid as sent', !r.refuse && find(r, 'a').unit_cost === 5, J(r));
r = keepBid(job([line('a', 5)], { 'contract-amount': '100', 'contract-years': { rest: '2027', years: [{ year: '2026', amount: '10', bid: '5' }] } }),
  job([line('a', 6)], { 'contract-amount': '100' }), T_L2);
ok('stale prices and a change to the split by year: saved, the year\'s bid budget worked out from the stored price (10 × 6 × 10 / 100), not the page\'s',
  !r.refuse && find(r, 'a').unit_cost === 6 && J(r.value && r.value['contract-years']) === J({ rest: '2027', years: [{ year: '2026', amount: '10', bid: '6' }] }), J(r));
r = keepBid(job([line('a', 5)], { pinned: true }), job([line('a', 6)]), L1);
ok('stale prices without a change to the split: merged, the stored price kept', !r.refuse && find(r, 'a').unit_cost === 6 && r.value.pinned === true, J(r));
const sentL3 = job([line('a', 99)]);
r = keepBid(sentL3, job([line('a', 5)]), L3);
ok('level 3 on a page that draws the money: the save as sent, untouched', r.value === sentL3 && !r.refuse, J(r));
let cr = keepCostRows([{ id: 1, status: 'Complete', bid_item_cost: 1 }, { id: 3, bid_item_cost: 50 }],
  [{ id: 1, status: 'Active', bid_item_cost: 12 }, { id: 2, status: 'Active', bid_item_cost: 8 }]);
ok('cost rows: the status is taken, the bid cost kept', cr[0].status === 'Complete' && cr[0].bid_item_cost === 12, J(cr));
ok('cost rows: a row left out is kept, a row the server does not hold is not added', cr.length === 2 && cr[1].id === 2, J(cr));

console.log('\nId-less and shared ids, from a page that does not say it draws no money');
r = keepBid(job([{ cost_code: 'noid', unit_cost: 1 }]), job([{ cost_code: 'noid', unit_cost: 9 }]), L1_OLD);
ok('an id-less line sent with another price is refused, not dropped unseen', r.refuse === 'price', J(r));
r = keepBid(job([{ cost_code: 'noid', unit_cost: 9, quantity: 3 }]), job([{ cost_code: 'noid', unit_cost: 9 }]), L1_OLD);
ok('…sent with the stored price: merged, the stored line kept whole', !r.refuse && r.value.bidItems.length === 1 && r.value.bidItems[0].quantity === undefined, J(r));
r = keepBid(job([line('x', 5), line('x', 7)]), job([line('x', 5), line('x', 9)]), T_L2_OLD);
ok('two lines sharing an id, one sent with another price: refused', r.refuse === 'price', J(r));
r = keepBid(job([line('x', 9), line('x', 5)]), job([line('x', 5), line('x', 9)]), T_L2_OLD);
ok('…sent in the other order with the same prices: merged', !r.refuse && r.value.bidItems.map(b => b.unit_cost).join() === '5,9', J(r));

console.log('\nWhere kept lines go');
r = keepBid(job([line('a', 5), { cost_code: 'noid', unit_cost: 9 }, line('b', 6)]),
  job([line('a', 5), { cost_code: 'noid', unit_cost: 9 }, line('b', 6)]), L1);
ok('an id-less line keeps its place among the sent lines', J(r.value.bidItems.map(b => b.id || b.cost_code)) === J(['a', 'noid', 'b']), J(r.value.bidItems));
r = keepBid(job([line('b', 6), line('a', 5)]), job([line('a', 5), line('b', 6), line('z', 3)]), T_L2);
ok('the sent order is kept, and a priced line left out follows it', J(r.value.bidItems.map(b => b.id)) === J(['b', 'a', 'z']), J(r.value.bidItems));
r = keepBid(job([line('a', 5), null, 'junk']), job([line('a', 5), null]), L1);
ok('an entry that is not a line is kept as stored', r.value.bidItems.length === 2 && r.value.bidItems[1] === null, J(r.value.bidItems));

console.log('\nA sent line twice');
r = keepBid(job([line('a', 5), line('a', 5, { quantity: '99' })]), job([line('a', 5)]), T_L2);
ok('a second sent copy of a line is not stored twice', r.value.bidItems.length === 1 && find(r, 'a').quantity === '10', J(r));
r = keepBid(job([line('a', 5), line('a', 5)]), job([line('a', 5)]), T_L2_OLD);
ok('…and from a page that does not say it draws no money, a priced second copy is refused', r.refuse === 'price', J(r));
r = keepBid(job([line('n', '', { quantity: '1' }), line('n', '', { quantity: '2' })]), job([]), T_L2);
ok('two sent copies of a new line: the first is added', r.value.bidItems.length === 1 && r.value.bidItems[0].quantity === '1', J(r));

console.log('\nPrices under every name');
r = keepBid(job([{ id: 'a', bid_item_cost: 1, quantity: 4 }]), job([{ id: 'a', bid_item_cost: 8, bidItemCost: '8' }]), T_L2);
ok('bid_item_cost and bidItemCost are kept as stored', find(r, 'a').bid_item_cost === 8 && find(r, 'a').bidItemCost === '8' && find(r, 'a').quantity === 4, J(r));
r = keepBid(job([{ id: 'a', unit_cost: 5, bidItemCost: 3 }]), job([{ id: 'a', unit_cost: 5 }]), L1_OLD);
ok('a price added under an old name, from a page that does not say it draws no money: refused', r.refuse === 'price', J(r));
r = keepBid(job([{ id: 'a', unit_cost: '$1,250.00' }]), job([{ id: 'a', unit_cost: 1250 }]), L1_OLD);
ok('"$1,250.00" is the stored 1250 (read as Mathis reads it)', !r.refuse, J(r));
r = keepBid(job([line('n', 0)]), job([]), T_L2_OLD);
ok('a new line priced 0 is a line with no price: added, with ""', !r.refuse && find(r, 'n').unit_cost === '', J(r));
ok('priceOf reads the first price key that holds one', K.priceOf({ unit_cost: '', unitCost: 7 }) === 7 && K.priceOf({ bidItemCost: '2.5' }) === 2.5
  && K.priceOf({}) === null && K.priceOf(null) === null);
ok('pricesOf hands back the price keys exactly as held', J(K.pricesOf({ id: 'a', unitCost: '7', quantity: 3, unit_cost: null })) === J({ unit_cost: null, unitCost: '7' }));

console.log('\nThe split by year');
const years = { rest: '2027', years: [{ year: '2026', amount: '10', bid: '4' }] };
const yearsReordered = { years: [{ bid: '4', amount: '10', year: '2026' }], rest: '2027' };
r = keepBid(job([line('a', 5)], { 'contract-years': yearsReordered }), job([line('a', 6)], { 'contract-years': years }), T_L2);
ok('the split as stored, its keys in another order (as Postgres hands them back), is no change', !r.refuse, J(r));
const withContract = (bid, extra) => job(bid, Object.assign({ 'contract-amount': '100' }, extra || {}));
const yearBid = r => (r.value && r.value['contract-years'] ? r.value['contract-years'].years[0].bid : undefined);
r = keepBid(withContract([line('a', 5)], { 'contract-years': years }), withContract([line('a', 5)]), T_L2);
ok('a change to the split with the prices as stored: saved, the bid budget the page works out (10 × 5 × 10 / 100)', !r.refuse && yearBid(r) === '5', J(r));
r = keepBid(withContract([line('a', 5)], { 'contract-years': years }), withContract([line('a', 5), line('z', 4)]), T_L2);
ok('…from a copy missing a priced line: saved, the line kept and counted (90 × 10 / 100)', !r.refuse && find(r, 'z').unit_cost === 4 && yearBid(r) === '9', J(r));
r = keepBid(withContract([line('a', 5)], { 'contract-years': years }), withContract([line('a', 6)]), L3_FLAG);
ok('…from a level 3 on a page that draws no money, prices stale: saved, worked out from the stored price', !r.refuse && yearBid(r) === '6', J(r));
r = keepBid(withContract([line('a', 5)], { 'contract-years': years }), withContract([line('a', 5)]), L1_OLD);
ok('…from a page from before (prices as stored): the bid budget the server works out too, not the one sent', !r.refuse && yearBid(r) === '5', J(r));

console.log('\nWhat is not a record');
r = keepBid([line('a', 1)], job([line('a', 5)]), L1);
ok('a save that is not a record, over a priced bid: refused', r.refuse === 'price', J(r));
r = keepBid('x', job([line('a', '')]), L1);
ok('…over a bid with no price: stored as sent, as before', !r.refuse && r.value === 'x', J(r));
r = keepBid(job([line('a', 5)]), [1, 2], T_L2);
ok('a stored value that is not a record is taken for none', r.refuse === 'insert-priced', J(r));

console.log('\nCost rows');
ok('the same rows, their keys in another order: no change beyond status', changesBeyondStatus(
  [{ status: 'Complete', bid_item_cost: 12, id: 1, quantity: '4' }], [{ id: 1, quantity: '4', bid_item_cost: 12, status: 'Active' }]) === false);
ok('the same rows in another order: no change beyond status', changesBeyondStatus(
  [{ id: 2, status: 'A' }, { id: 1, status: 'A' }], [{ id: 1, status: 'A' }, { id: 2, status: 'A' }]) === false);
ok('a bid cost changed: a change', changesBeyondStatus([{ id: 1, bid_item_cost: 13 }], [{ id: 1, bid_item_cost: 12 }]) === true);
ok('a row added: a change', changesBeyondStatus([{ id: 1 }, { id: 2 }], [{ id: 1 }]) === true);
ok('a row left out: a change', changesBeyondStatus([{ id: 1 }], [{ id: 1 }, { id: 2 }]) === true);
ok('rows with no id, the same apart from status: no change', changesBeyondStatus([{ cost_code: 'x', status: 'Complete' }], [{ cost_code: 'x', status: 'Active' }]) === false);
ok('a save that is not a list, over rows: a change', changesBeyondStatus(null, [{ id: 1 }]) === true);
cr = keepCostRows([{ id: 2, status: 'Complete' }, { id: 1, status: 'On Hold', quantity: '999' }],
  [{ id: 1, status: 'Active', quantity: '4' }, { id: 2, status: 'Active', quantity: '5' }, { cost_code: 'noid', status: 'Active' }]);
ok('cost rows keep the stored order, each with its sent status', J(cr) === J([{ id: 1, status: 'On Hold', quantity: '4' }, { id: 2, status: 'Complete', quantity: '5' }, { cost_code: 'noid', status: 'Active' }]), J(cr));
ok('no rows stored: the rows as sent', J(keepCostRows([{ id: 1 }], null)) === J([{ id: 1 }]));
ok('a save that is not a list keeps the stored rows', J(keepCostRows(null, [{ id: 1, status: 'Active' }])) === J([{ id: 1, status: 'Active' }]));

console.log('\nA priced line moved to other codes (two lines\' codes swapped)');
// Stored: Sod / S-a priced 5, Seed / S-b priced 500. Sent: the same ids and
// prices, the codes, units and descriptions swapped, a's quantity 0, a marked
// complete and given new dates.
const swapStored = () => job([
  { id: 'a', cost_code: 'Sod', sub_code: 'S-a', description: 'Sod laid', unit: 'SY', quantity: '10', unit_cost: 5, change_orders: [] },
  { id: 'b', cost_code: 'Seed', sub_code: 'S-b', description: 'Seed sown', unit: 'AC', quantity: '2', unit_cost: 500, change_orders: [{ id: 'co', qty_delta: 1 }] },
]);
const swapSent = () => job([
  { id: 'a', cost_code: 'Seed', sub_code: 'S-b', description: 'Seed sown', unit: 'AC', quantity: '0', unit_cost: 5, change_orders: [{ id: 'x', qty_delta: 9 }],
    is_complete: true, start_date: '2027-05-01', target_date: '2027-05-09' },
  { id: 'b', cost_code: 'Sod', sub_code: 'S-b2', description: 'Sod laid', unit: 'SY', quantity: '2', unit_cost: 500, change_orders: [] },
]);
const codes = v => v.bidItems.map(b => `${b.cost_code}/${b.sub_code}/${b.unit}:${b.unit_cost}`).join(' ');
for (const [name, who] of [['a page that draws no money', L1], ['a page from before (or a script)', L1_OLD]]) {
  r = keepBid(swapSent(), swapStored(), who);
  ok(`a caller who may not change bid lines, ${name}: not refused, and each price stays on its own codes and unit`,
    !r.refuse && codes(r.value) === 'Sod/S-a/SY:5 Seed/S-b/AC:500', J(r));
  ok('…its quantity, description and change orders as stored', find(r, 'a').quantity === '10' && find(r, 'a').description === 'Sod laid'
    && J(find(r, 'a').change_orders) === '[]' && J(find(r, 'b').change_orders) === J([{ id: 'co', qty_delta: 1 }]), J(r.value.bidItems));
  ok('…while what its pages do send — Mark Complete, the dates — is stored', find(r, 'a').is_complete === true
    && find(r, 'a').start_date === '2027-05-01' && find(r, 'a').target_date === '2027-05-09', J(find(r, 'a')));
}
r = keepBid(job([{ id: 'a', quantity: '3' }]), job([{ id: 'a', unit_cost: '', cost_code: 'C' }]), L1);
ok('…a key the stored line has not got is not added (a quantity on a line stored without one)', !('quantity' in find(r, 'a')) && find(r, 'a').cost_code === 'C', J(r));
r = keepBid(swapSent(), swapStored(), T_L2);
ok('Turf level 2, a page that draws no money: each price stays on its own codes and unit', !r.refuse && codes(r.value) === 'Sod/S-a/SY:5 Seed/S-b/AC:500', J(r));
ok('…its quantity, description and change orders taken (Turf level 2 sets those)', find(r, 'a').quantity === '0' && find(r, 'a').description === 'Seed sown'
  && J(find(r, 'a').change_orders) === J([{ id: 'x', qty_delta: 9 }]), J(find(r, 'a')));
r = keepBid(swapSent(), swapStored(), T_L2_OLD);
ok('Turf level 2, a page from before: refused, saying a priced line\'s codes or unit would change', r.refuse === 'priced-line' && r.value === null, J(r));
r = keepBid(job([line('a', 5, { unit: 'SF' })]), job([line('a', 5, { unit: 'SY' })]), T_L2_OLD);
ok('…its unit alone changed: refused too', r.refuse === 'priced-line', J(r));
r = keepBid(job([line('a', '', { sub_code: 'Renamed', unit: 'SF' })]), job([line('a', '', { unit: 'SY' })]), T_L2_OLD);
ok('Turf level 2 renames and re-measures a line with no price: stored', !r.refuse && find(r, 'a').sub_code === 'Renamed' && find(r, 'a').unit === 'SF', J(r));
r = keepBid(job([line('a', 5, { sub_code: '' })]), job([line('a', 5, { sub_code: undefined })]), T_L2_OLD);
ok('…"" and no sub code are the same code', !r.refuse, J(r));
r = keepBid(swapSent(), swapStored(), L3_FLAG);
ok('a level 3 on a page that draws no money: each price stays on its own codes too', !r.refuse && codes(r.value) === 'Sod/S-a/SY:5 Seed/S-b/AC:500', J(r));
const sentSwap = swapSent();
r = keepBid(sentSwap, swapStored(), L3);
ok('(control) level 3 on a page that draws the money: the swap stored as sent', r.value === sentSwap && !r.refuse, J(r));
ok('movesPricedLine: other codes on a priced line, yes; on an unpriced one, no', typeof K.movesPricedLine === 'function' && K.movesPricedLine({ sub_code: 'x' }, { sub_code: 'y', unit_cost: 1 }) === true
  && K.movesPricedLine({ sub_code: 'x' }, { sub_code: 'y', unit_cost: '' }) === false && K.movesPricedLine({ cost_code: 7 }, { cost_code: '7', unitCost: 2 }) === false);

console.log('\nA record sent with no bid, and the split by year');
const yrs = n => ({ rest: '2028', years: [{ year: '2027', amount: '500', bid: String(n) }] });
r = keepBid({ id: 'j', 'contract-years': yrs(1) }, job([line('a', 5)], { 'contract-years': yrs(50) }), T_L2);
ok('no bid sent, a year as stored but its bid sent otherwise, over a priced bid: saved, the year\'s bid as stored', !r.refuse && find(r, 'a').unit_cost === 5
  && r.value['contract-years'].years[0].bid === '50', J(r));
r = keepBid({ id: 'j', 'contract-years': yrs(1) }, job([line('a', 5)], { 'contract-years': yrs(50) }), L1_OLD);
ok('…from a page from before too', !r.refuse && r.value['contract-years'].years[0].bid === '50', J(r));
r = keepBid({ id: 'j', 'contract-amount': '1000', 'contract-years': { rest: '2028', years: [{ year: '2027', amount: '400', bid: '1' }] } },
  job([line('a', 5)], { 'contract-amount': '1000', 'contract-years': yrs(50) }), T_L2);
ok('…its amount changed: the bid worked out from the stored bid (50 × 400 / 1000)', !r.refuse && r.value['contract-years'].years[0].bid === '20', J(r));
r = keepBid({ id: 'j', 'contract-years': yrs(50), pinned: true }, job([line('a', 5)], { 'contract-years': yrs(50) }), T_L2);
ok('…the split as stored: merged, the stored bid kept', !r.refuse && r.value.pinned === true && find(r, 'a').unit_cost === 5, J(r));
r = keepBid({ id: 'j', 'contract-years': yrs(1) }, job([line('a', '')], { 'contract-years': yrs(50) }), T_L2);
ok('…over a bid with no price: the split stored, the year\'s bid as stored', !r.refuse && r.value['contract-years'].years[0].bid === '50', J(r));

console.log('\nCost rows no id names alone');
cr = keepCostRows([{ cost_code: 'x', status: 'Complete' }, { id: 7, cost_code: 'y', status: 'Complete' }, { id: 7, cost_code: 'z', status: 'Complete' }],
  [{ cost_code: 'x', status: 'Active' }, { id: 7, cost_code: 'y', status: 'Active' }, { id: 7, cost_code: 'z', status: 'Active' }]);
ok('a row with no id and two sharing an id, each set Complete: their statuses stored', J(cr.map(x => x.status)) === J(['Complete', 'Complete', 'Complete']), J(cr));
cr = keepCostRows([{ cost_code: 'x', bid_item_cost: 9, status: 'Complete' }, { cost_code: 'x', bid_item_cost: 9, status: 'On Hold' }],
  [{ cost_code: 'x', bid_item_cost: 9, status: 'Active' }, { cost_code: 'x', bid_item_cost: 9, status: 'Active' }]);
ok('two rows alike in all but status: paired in order', J(cr.map(x => x.status)) === J(['Complete', 'On Hold']), J(cr));
cr = keepCostRows([{ cost_code: 'x', bid_item_cost: 1, status: 'Complete' }], [{ cost_code: 'x', bid_item_cost: 9, status: 'Active' }]);
ok('…a row whose content changed since: its status not placed, the row as stored', J(cr) === J([{ cost_code: 'x', bid_item_cost: 9, status: 'Active' }]), J(cr));
cr = keepCostRows([{ cost_code: 'x', status: 'Complete' }], [{ cost_code: 'x', status: 'Active' }, { cost_code: 'x', status: 'Active' }]);
ok('…two stored rows alike and one sent: not placed (which one is meant cannot be told)', J(cr.map(x => x.status)) === J(['Active', 'Active']), J(cr));

console.log('\nCost rows as read below level 3 (id, codes and status), saved back');
const { costRowShown } = require(path.join(ROOT, 'api/lib/money-redact.js'));
const pickShown = r => { const o = {}; ['id', 'cost_code', 'sub_code', 'status'].forEach(k => { if (k in r) o[k] = r[k]; }); return o; };
const storedRows = [
  { id: 1, cost_code: 'A', sub_code: '1', quantity: '4', bid_item_cost: '12', status: 'Active' },
  { cost_code: 'B', sub_code: '2', quantity: '9', bid_item_cost: '30', status: 'Active' },          // no id
  { id: 7, cost_code: 'C', sub_code: '3', quantity: '1', bid_item_cost: '5', status: 'Active' },     // two share id 7
  { id: 7, cost_code: 'D', sub_code: '4', quantity: '2', bid_item_cost: '6', status: 'Active' },
  { cost_code: 'E', sub_code: '5', quantity: '3', bid_item_cost: '7', status: 'On Hold' },          // no id, left as it is
];
const shownRows = storedRows.map(pickShown);
ok('what is read below level 3 (money-redact costRowShown): id, codes and status, no bid figure',
  typeof costRowShown === 'function' && J(storedRows.map(costRowShown)) === J(shownRows), typeof costRowShown);
const completed = shownRows.map(r => (r.cost_code === 'E' ? r : Object.assign({}, r, { status: 'Complete' })));
cr = keepCostRows(completed, storedRows);
ok('a job set Complete: every row it completes is Complete, the row with no id and the two sharing an id among them',
  J(cr.map(x => x.status)) === J(['Complete', 'Complete', 'Complete', 'Complete', 'On Hold']), J(cr));
ok('…each row\'s bid figures and order as stored', J(cr.map(x => [x.id, x.cost_code, x.quantity, x.bid_item_cost]))
  === J(storedRows.map(x => [x.id, x.cost_code, x.quantity, x.bid_item_cost])), J(cr));
cr = keepCostRows([{ cost_code: 'B', sub_code: '2', status: 'Complete' }],
  [{ cost_code: 'B', sub_code: '2', quantity: '9', status: 'Active' }, { cost_code: 'B', sub_code: '2', quantity: '1', status: 'Active' }]);
ok('two stored rows read alike and one sent: not placed (which one is meant cannot be told)', J(cr.map(x => x.status)) === J(['Active', 'Active']), J(cr));
cr = keepCostRows([{ cost_code: 'B', sub_code: '9', status: 'Complete' }], [{ cost_code: 'B', sub_code: '2', quantity: '9', status: 'Active' }]);
ok('a row read with other codes than stored: not placed', cr[0].status === 'Active', J(cr));

console.log('\nThe split by year, each year\'s bid budget the server\'s (keepYears), as a level 3 page works it out');
// The page's own code, lifted from tracker.html: what a level 3 page that read
// the stored job makes of each edit is what the server must make of the same
// edit sent by a page below level 3, whose copy of the prices is stale or left
// out (each year's bid it sends is then worked out from them, or from none).
const fs = require('fs');
function extractFunction(src, name) {
  const start = src.search(new RegExp(`(?:async )?function ${name}\\(`));
  if (start < 0) throw new Error(`${name} not found`);
  let k = src.indexOf('(', start);
  for (let par = 0; k < src.length; k++) {
    if (src[k] === '(') par++;
    else if (src[k] === ')' && --par === 0) break;
  }
  let depth = 0;
  for (let j = src.indexOf('{', k); j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`${name} is not closed`);
}
const TRACKER = fs.readFileSync(path.join(ROOT, 'tracker.html'), 'utf8');
const PAGE_SPLIT = new Function('getProj', 'perm', 'saveProject', '_cyrRefresh', '_cyrRender', 'confirm', '_invMoney',
  ['_homeContractYears', '_cyrWhole', '_cyrOf', 'cyrSet', 'cyrAddYear', 'cyrAddYearAt', 'cyrDropYear'].map(n => extractFunction(TRACKER, n)).join('\n')
  + '\nreturn { _homeContractYears, _cyrWhole, cyrSet, cyrAddYear, cyrAddYearAt, cyrDropYear };');
const clone = v => JSON.parse(JSON.stringify(v));
const { stable } = require(path.join(ROOT, 'api/lib/wipe-guard.js'));
// `act` done on a page holding a copy of `record`, as a person at that level
// does it (asked first: yes): the record the page then saves.
function onPage(record, act, canSeeJobCost) {
  const rec = clone(record);
  const page = PAGE_SPLIT(id => (id === rec.id ? rec : null), { canEdit: true, canSeeJobCost }, () => {}, () => {}, () => {}, () => true, v => String(v));
  act(page, rec);
  return rec;
}
// The stored job: a contract of $1,000,000, its bid $218,148.04 (12 × 12,345.67,
// change orders in, and 3.5 × 20,000; a line with no price), split 2025 /
// 2026 / the rest in 2027, 2025's bid budget fixed at $50,000 when it was set.
const SPLIT_JOB = () => ({ id: 'wh', 'project-name': 'Woodland Hills', 'contract-amount': '1000000',
  bidItems: [
    { id: 'a', cost_code: '100', sub_code: 'Turf', quantity: '10', unit: 'SY', unit_cost: 12345.67, change_orders: [{ id: 'c1', qty_delta: 2 }] },
    { id: 'b', cost_code: '200', sub_code: 'Base', quantity: '3.5', unit: 'TN', unit_cost: '20000', change_orders: [] },
    { id: 'c', cost_code: '300', sub_code: 'Misc', quantity: '4', unit: 'EA', unit_cost: '', change_orders: [] }],
  'contract-years': { rest: '2027', years: [{ year: '2025', amount: '250000', bid: '50000' }, { year: '2026', amount: '300000', bid: '' }] } });
// A page's copy of it below level 3: its prices left out (each line read
// with the markers in their place), or stale (a level 3 re-priced a line since).
const NO_PRICES = rec => Object.assign(clone(rec), { bidItems: rec.bidItems.map(b => {
  const out = Object.assign({}, b, { priced: K.hasPrice(b), pctWeight: 12.3 });
  K.PRICE_KEYS.forEach(k => delete out[k]);
  return out;
}) });
const STALE = rec => { const c = clone(rec); c.bidItems[0].unit_cost = 99999; c.bidItems[1].unit_cost = '1'; return c; };
const splitOf = v => stable((v || {})['contract-years'] ?? null);
const SPLIT_EDITS = [
  ['a year\'s amount keyed (cyrSet)', f => f.cyrSet('wh', '2026', '320000.5')],
  ['a year\'s amount cleared', f => f.cyrSet('wh', '2026', '')],
  ['a later year added: the year that had the rest keeps its part (cyrAddYear)', f => f.cyrAddYear('wh', true)],
  ['an earlier year added (cyrAddYear)', f => f.cyrAddYear('wh', false)],
  ['a year taken off (cyrDropYear)', f => f.cyrDropYear('wh', '2025')],
  ['the contract revised, then a year keyed', (f, p) => { p['revised-amount'] = '1200000'; f.cyrSet('wh', '2026', '400000'); }],
  ['a quantity changed (Turf level 2), then a year keyed', (f, p) => { p.bidItems[1].quantity = '5'; f.cyrSet('wh', '2026', '310000'); }],
  ['a later year added, then its part keyed', f => { f.cyrAddYear('wh', true); f.cyrSet('wh', '2027', '150000'); }],
];
for (const [name, act] of SPLIT_EDITS) {
  const l3 = onPage(SPLIT_JOB(), act, true);
  for (const [copy, make] of [['its prices left out', NO_PRICES], ['its prices stale', STALE]]) {
    const sent = onPage(make(SPLIT_JOB()), act, false);
    for (const [who, opts] of [['Turf level 2', T_L2], ['Turf level 1', L1]]) {
      r = keepBid(sent, SPLIT_JOB(), opts);
      const qtyChanged = /quantity/.test(name);
      // Turf level 1 changes no bid line: a quantity it sends is kept as
      // stored, so its split is worked out from the stored quantity.
      const want = qtyChanged && !opts.mayEditBid ? onPage(SPLIT_JOB(), (f, p) => f.cyrSet('wh', '2026', '310000'), true) : l3;
      ok(`${name}, ${who}, ${copy}: the split a level 3 page saves`, !r.refuse && splitOf(r.value) === splitOf(want),
        `server ${splitOf(r.value)} — level 3 page ${splitOf(want)} — sent ${splitOf(sent)}`);
    }
  }
}
// The page below level 3 with its prices left out sends a bid of 0 for a year
// it keys (it works it out from none): checked, so the agreement above is not
// the sent figure passed through.
const sentNone = onPage(NO_PRICES(SPLIT_JOB()), f => f.cyrSet('wh', '2026', '320000.5'), false);
ok('(control) such a page sends 2026\'s bid as 0, the level 3 page as its share of $218,148.04',
  sentNone['contract-years'].years[1].bid === '0' && onPage(SPLIT_JOB(), f => f.cyrSet('wh', '2026', '320000.5'), true)['contract-years'].years[1].bid === '69807.48',
  J(sentNone['contract-years']));
r = keepBid(onPage(STALE(SPLIT_JOB()), f => f.cyrSet('wh', '2026', '320000.5'), false), SPLIT_JOB(), T_L2);
ok('…and the stale copy: saved, not refused, the prices as stored', !r.refuse && find(r, 'a').unit_cost === 12345.67 && find(r, 'b').unit_cost === '20000', J(r));
// A year keyed back to the amount it is stored with: the server cannot tell
// that from a year nobody touched (each save sends the whole split), so its
// bid stays as fixed; a level 3 page fixes it anew from the prices now.
r = keepBid(onPage(NO_PRICES(SPLIT_JOB()), f => f.cyrSet('wh', '2025', '250000'), false), SPLIT_JOB(), T_L2);
ok('a year keyed back to the amount it is stored with: its bid as stored ($50,000)', !r.refuse && r.value['contract-years'].years[0].bid === '50000', J(r.value && r.value['contract-years']));
// A page that keeps 2025's amount but sends another bid for it: the stored one.
const tampered = SPLIT_JOB(); tampered['contract-years'].years[0].bid = '999999';
r = keepBid(NO_PRICES(tampered), SPLIT_JOB(), T_L2);
ok('a year as stored sent with another bid: the stored bid ($50,000) kept', !r.refuse && r.value['contract-years'].years[0].bid === '50000', J(r.value && r.value['contract-years']));
const noBidKey = SPLIT_JOB(); delete noBidKey['contract-years'].years[1].bid;
const sentBidKey = SPLIT_JOB(); sentBidKey['contract-years'].years[1].bid = '7';
r = keepBid(NO_PRICES(sentBidKey), noBidKey, T_L2);
ok('…a year stored with no bid at all: none, as stored', !r.refuse && !('bid' in r.value['contract-years'].years[1]), J(r.value && r.value['contract-years']));
const sentRecordNoBid = onPage(SPLIT_JOB(), f => f.cyrSet('wh', '2026', '320000.5'), false);
delete sentRecordNoBid.bidItems;
r = keepBid(sentRecordNoBid, SPLIT_JOB(), L1);
ok('a record sent with no bid: the year worked out from the stored bid', !r.refuse && r.value['contract-years'].years[1].bid === '69807.48', J(r.value && r.value['contract-years']));
const noContract = SPLIT_JOB(); delete noContract['contract-amount'];
r = keepBid(onPage(NO_PRICES(noContract), f => f.cyrSet('wh', '2026', '5'), false), noContract, T_L2);
ok('no contract to divide: a year keyed has no bid (""), as on the page', !r.refuse && r.value['contract-years'].years[1].bid === '', J(r.value && r.value['contract-years']));
r = keepBid(Object.assign(NO_PRICES(SPLIT_JOB()), { 'contract-years': { rest: '2027', years: [null, 'junk', { year: '2026', amount: '1000', bid: '5' }] } }), SPLIT_JOB(), T_L2);
ok('entries of the years that are not years: as sent; a year among them worked out', !r.refuse
  && J(r.value['contract-years'].years.slice(0, 2)) === J([null, 'junk']) && r.value['contract-years'].years[2].bid === '218.15', J(r.value && r.value['contract-years']));
r = keepBid(Object.assign(NO_PRICES(SPLIT_JOB()), { 'contract-years': 'junk' }), SPLIT_JOB(), T_L2);
ok('a split that is not one: as sent (the page reads none)', !r.refuse && r.value['contract-years'] === 'junk', J(r.value && r.value['contract-years']));
const noSplit = NO_PRICES(SPLIT_JOB()); delete noSplit['contract-years'];
r = keepBid(noSplit, SPLIT_JOB(), T_L2);
ok('the split taken off (All in one year): none stored', !r.refuse && !('contract-years' in r.value), J(r.value));
r = keepBid(onPage(SPLIT_JOB(), f => f.cyrSet('wh', '2026', '320000.5'), true), SPLIT_JOB(), L3);
ok('(control) a level 3 page that draws the money: the split as sent', !r.refuse && r.value['contract-years'].years[1].bid === '69807.48');
const l3Typed = SPLIT_JOB(); l3Typed['contract-years'].years[1] = { year: '2026', amount: '300000', bid: '12345' };
r = keepBid(l3Typed, SPLIT_JOB(), L3);
ok('(control) …a bid it sends as it likes, as before', !r.refuse && r.value['contract-years'].years[1].bid === '12345');
// (Checked as functions first: on code from before they are absent, and the
// checks after these still run.)
const fnK = name => typeof K[name] === 'function';
ok('splitParts is the page\'s _homeContractYears over the same split', fnK('splitParts') && [[SPLIT_JOB(), 1000000, 218148.04], [SPLIT_JOB(), 0, 5],
  [Object.assign(SPLIT_JOB(), { 'contract-years': { rest: '2025', years: [{ year: '2025', amount: '1' }] } }), 10, 1],
  [Object.assign(SPLIT_JOB(), { 'contract-years': { rest: '2027', years: [{ year: '2026', amount: '1200000' }] } }), 1000000, 3]]
  .every(([p, c, b]) => J(K.splitParts(p['contract-years'], c, b)) === J(PAGE_SPLIT(() => null, {}, 0, 0, 0, 0, 0)._homeContractYears(p, c, b))));
ok('contractOf and bidBudgetOf are the page\'s _cyrWhole', fnK('contractOf') && fnK('bidBudgetOf') && [SPLIT_JOB(), Object.assign(SPLIT_JOB(), { 'revised-amount': '1500000.25' }),
  Object.assign(SPLIT_JOB(), { 'contract-amount': '', 'contract-value': '77' }), { id: 'x', bidItems: [{ quantity: '2', unit_cost: '$5' }, { quantity: 'x', unit_cost: 3 }] }]
  .every(p => J({ contract: K.contractOf(p), bid: K.bidBudgetOf(p.bidItems) }) === J(PAGE_SPLIT(() => null, {}, 0, 0, 0, 0, 0)._cyrWhole(p))));

console.log('\nThe markers a line is read with in place of its price (priced, pctWeight)');
const marked = { id: 'j', bidItems: [{ id: 'a', quantity: 2, priced: true, pctWeight: 40.1 }, { id: 'b', priced: false, pctWeight: 0.001 }, null, { id: 'c', unit_cost: 5 }] };
const unmarked = fnK('withoutReadMarkers') ? K.withoutReadMarkers(marked) : marked;
ok('withoutReadMarkers takes both off every line, and nothing else', J(unmarked.bidItems) === J([{ id: 'a', quantity: 2 }, { id: 'b' }, null, { id: 'c', unit_cost: 5 }]), J(unmarked));
ok('…on a copy: the record it was given as it was', marked.bidItems[0].priced === true && marked.bidItems[1].pctWeight === 0.001);
const plain = { id: 'j', bidItems: [{ id: 'a', unit_cost: 5 }] };
ok('…a record with none: the same record back', fnK('withoutReadMarkers') && K.withoutReadMarkers(plain) === plain && K.withoutReadMarkers(null) === null && K.withoutReadMarkers('x') === 'x');
ok('the markers are priced and pctWeight', J(K.READ_MARKERS) === J(['priced', 'pctWeight']));
r = keepBid(job([{ id: 'n', cost_code: 'C', quantity: '1', priced: true, pctWeight: 100 }]), null, T_L2);
ok('no record, a line read as priced (its price left out): refused insert-priced, not made without its price', r.refuse === 'insert-priced' && r.value === null, J(r));
r = keepBid(job([{ id: 'n', cost_code: 'C', quantity: '1', priced: true }]), null, L1_OLD);
ok('…from a page from before too', r.refuse === 'insert-priced', J(r));
r = keepBid(job([{ id: 'n', cost_code: 'C', quantity: '1', priced: false, pctWeight: 0.001 }]), null, T_L2);
ok('…read as not priced: made', !r.refuse && r.value.bidItems.length === 1, J(r));
r = keepBid(job([{ id: 'n', cost_code: 'C', quantity: '1', priced: true }]), null, L3_FLAG);
ok('…a level 3 on a page that draws no money (or whose copy carries the markers): refused insert-read-copy, not made without its price',
  r.refuse === 'insert-read-copy' && r.value === null, J(r));
r = keepBid(job([{ id: 'n', cost_code: 'C', quantity: '1', unit_cost: '4', priced: true }]), null, L3_FLAG);
ok('…the same line sent with a price: made, as a job with prices is', !r.refuse && r.value.bidItems[0].unit_cost === '4', J(r));
r = keepBid(job([{ id: 'n', cost_code: 'C', quantity: '1', priced: true }]), null, T_L2);
ok('…below level 3 still refused insert-priced', r.refuse === 'insert-priced', J(r));
r = keepBid(job([{ id: 'n', cost_code: 'C', quantity: '1', priced: 'yes' }]), null, T_L2);
ok('…a marker that is not true is no price', !r.refuse, J(r));

console.log('\nThe quantity a line is weighed at in percent complete below level 3 (pctBasis)');
const CO1 = [{ id: 'c1', qty_delta: '5' }];
r = keepBid(job([line('a', undefined, { quantity: '400' }), line('u', undefined, { quantity: '7' })]),
  job([line('a', 5, { change_orders: CO1 }), line('u', '')]), T_L2);
ok('Turf level 2 sets a priced line\'s quantity: the line weighed at its quantity and change orders as stored',
  find(r, 'a').quantity === '400' && J(find(r, 'a').pctBasis) === J({ quantity: '10', change_orders: CO1 }), J(find(r, 'a')));
ok('…a line with no price: none (its weight is 0.001, whatever its quantity)', !('pctBasis' in find(r, 'u')), J(find(r, 'u')));
const based = r.value;
r = keepBid(job([line('a', undefined, { quantity: '9000', change_orders: [{ id: 'c2', qty_delta: '-1' }] }), line('u', undefined)]), based, T_L2);
ok('…set again, and a change order: still the one it had', find(r, 'a').quantity === '9000' && J(find(r, 'a').pctBasis) === J(based.bidItems[0].pctBasis), J(find(r, 'a')));
r = keepBid(job([line('a', undefined, { quantity: '9000', pctBasis: { quantity: '1', change_orders: [] } })]), based, T_L2);
ok('…one sent with the save is not taken', J(find(r, 'a').pctBasis) === J(based.bidItems[0].pctBasis), J(find(r, 'a')));
r = keepBid(job([line('b', undefined, { quantity: '3', pctBasis: { quantity: '1', change_orders: [] } })]), job([line('b', 5)]), T_L2);
ok('…nor on a line stored without one: the quantity stored, not the one sent', J(find(r, 'b').pctBasis) === J({ quantity: '10', change_orders: [] }), J(find(r, 'b')));
r = keepBid(job([line('b', undefined, { description: 'renamed', pctBasis: { quantity: '1', change_orders: [] } })]), job([line('b', 5)]), T_L2);
ok('…a save that leaves the quantity and change orders as stored: none, and a sent one dropped', !('pctBasis' in find(r, 'b')) && find(r, 'b').description === 'renamed', J(find(r, 'b')));
r = keepBid(job([line('a', undefined, { quantity: '9000' })]), based, L1);
ok('a caller who may not change the bid: quantity and basis as stored', find(r, 'a').quantity === '400' && J(find(r, 'a').pctBasis) === J(based.bidItems[0].pctBasis), J(find(r, 'a')));
r = keepBid(job([line('a', 5), line('n', undefined, { pctBasis: { quantity: '1', change_orders: [] } })]), job([line('a', 5)]), T_L2);
ok('a line Turf level 2 adds: no basis, one sent dropped', !('pctBasis' in find(r, 'n')), J(find(r, 'n')));
r = keepBid(job([line('n', '', { pctBasis: { quantity: '1', change_orders: [] } })]), null, T_L2);
ok('a job made below level 3: no basis on its lines', !r.refuse && !('pctBasis' in r.value.bidItems[0]), J(r));
const l3copy = job([Object.assign({}, based.bidItems[0], { quantity: '50' })]);
r = keepBid(l3copy, based, L3);
ok('level 3, on a page that draws the money: as sent, basis and all (its page drops it where it sets a quantity)', r.value === l3copy, J(r));

console.log('\nWhat the caller is told');
for (const [kind, error, status] of [['price', 'Reload', 409], ['priced-line', 'Reload', 409], ['cost-rows', 'Reload', 409], ['insert-priced', 'Refused', 409], ['insert-read-copy', 'Refused', 409], ['busy', 'Unavailable', 503], ['busy-rows', 'Reload', 409]]) {
  const x = K.REFUSALS[kind];
  ok(`${kind}: ${status} ${error}, a plain sentence with no figure`, x && x.status === status && x.error === error
    && /^[A-Z].*\.$/.test(x.detail) && !/\$|\d/.test(x.detail.replace(/level 3/g, '')), J(x));
}
ok('the refusals that need a reload say so, as the out-of-date page line does', ['price', 'priced-line', 'cost-rows', 'busy-rows']
  .every(k => K.REFUSALS[k] && /Reload the page, then make the change again\.$/.test(K.REFUSALS[k].detail)));
// SF-009: what a sales save is told it sent of the hidden keys depends on what
// it sent alone, never on the stored value: a guess at a few-valued box is
// not told right or wrong.
{
  const MR = require(path.join(ROOT, 'api/lib/money-redact.js'));
  const stored = { id: 'j1', 'project-name': 'Sample Field Job A', 'contract-type': 'Lump Sum', contract_type: 'Lump Sum', prevailing_wage: true,
    site: 'North Lot', 'exclude-from-executive': false, exclude_from_executive: false, 'exclude-from-scheduler': true, retention: '5' };
  const guesses = [['contract-type', 'Lump Sum', 'Unit Price'], ['contract_type', 'Lump Sum', 'T&M'], ['prevailing_wage', true, false],
    ['site', 'North Lot', 'South Lot'], ['exclude-from-executive', false, true], ['exclude_from_executive', false, true],
    ['exclude-from-scheduler', true, false], ['retention', '5', '10']];
  for (const [k, right, wrong] of guesses) {
    const a = K.salesKeysChanged({ id: 'j1', 'end-date': '2027-06-01', [k]: right }, stored);
    const b = K.salesKeysChanged({ id: 'j1', 'end-date': '2027-06-01', [k]: wrong }, stored);
    ok(`salesKeysChanged, ${k}: the same answer for a right and a wrong guess, the key named (regression: a right guess named nothing)`,
      J(a) === J(b) && J(a) === J([k]), `${J(a)} / ${J(b)}`);
  }
  const blank = K.salesKeysChanged({ id: 'j1', site: '' }, { id: 'j1' });
  ok('…a blank sent where none is stored is named too: sent is what counts', J(blank) === J(['site']), J(blank));
  const every = K.salesKeysChanged(Object.fromEntries(MR.SALES_HIDDEN_JOB_KEYS.map(k => [k, 'x'])), stored);
  ok('…every hidden key sent is named, in the list\'s order', J(every) === J(MR.SALES_HIDDEN_JOB_KEYS), J(every));
  // A copy read by the sales level (marked) is read without them: one it
  // sends was put on it (the person's change put back after a Conflict, which
  // the job pages show the grey line for), so it is named, the card's keys
  // too. But its Field Type and Scope of Work: kept without a word, as the
  // job pages tell the person themselves (_JOB_KEPT_QUIET).
  const inOrder = keys => MR.SALES_HIDDEN_JOB_KEYS.filter(k => keys.includes(k));
  for (const [what, v] of [['the job\'s own value', '5'], ['a guess', '10'], ['blank', '']]) {
    const own = K.salesKeysChanged({ id: 'j1', [MR.SALES_COPY_MARKER]: true, site: 'South Lot', retention: v, pinned: true,
      'field-type': 'Sample Field Type', 'scope-of-work': 'Sample Scope' }, stored);
    ok(`…a copy read by the sales level sending the retention as ${what}, a site and a pin: all three named, its Field Type and Scope of Work not`,
      J(own) === J(inOrder(['retention', 'site', 'pinned'])), J(own));
  }
  for (const [what, site, type] of [['the job\'s own values', 'North Lot', 'Lump Sum'], ['guesses', 'South Lot', 'Unit Price']]) {
    const ownCard = K.salesKeysChanged({ id: 'j1', [MR.SALES_COPY_MARKER]: true, site, 'contract-type': type, pm: 'Test Foreman One' }, stored);
    ok(`…one sending the card's keys alone as ${what}: each named (regression: none, so a card change put back after a Conflict was dropped without a word)`,
      J(ownCard) === J(inOrder(['contract-type', 'site', 'pm'])), J(ownCard));
  }
  const ownQuiet = K.salesKeysChanged({ id: 'j1', [MR.SALES_COPY_MARKER]: true, 'field-type': 'Sample Field Type', 'scope-of-work': 'Sample Scope' }, stored);
  ok('…its Field Type and Scope of Work alone: none named (the job pages say so themselves)', J(ownQuiet) === '[]', J(ownQuiet));
  const otherQuiet = K.salesKeysChanged({ id: 'j1', 'field-type': 'Sample Field Type', 'scope-of-work': 'Sample Scope' }, stored);
  ok('…sent from a copy other than the sales level\'s own: both named', J(otherQuiet) === J(inOrder(['field-type', 'scope-of-work'])), J(otherQuiet));
  ok('…none where either is not a record', J(K.salesKeysChanged(null, stored)) === '[]' && J(K.salesKeysChanged({ site: 'x' }, null)) === '[]');
  ok('…nor where nothing hidden is sent', J(K.salesKeysChanged({ id: 'j1', 'end-date': '2027-06-01' }, stored)) === '[]');
}
// SF-043: a sales save's kept lines ask nobody to reload. The stored values
// are kept on the server, and an open tab is not asked to reload (owner's
// rule, 2026-12-04).
{
  const lines = ['SALES_KEPT_DETAIL', 'SALES_KEPT_CARD_DETAIL', 'SALES_KEPT_BOTH_DETAIL'].map(n => [n, K[n]]);
  ok('the three sales kept lines: none says Reload (regression: each ended "Reload the page.")',
    lines.every(([, t]) => typeof t === 'string' && t && !/reload/i.test(t)), J(lines));
  ok('…each still says what was kept and that the rest was saved', lines.every(([, t]) => / so (they were|it was) kept as (they were|it was)\. Your other changes were saved\.$/.test(t)), J(lines));
  ok('…and salesKeptDetail picks among them by what was kept', K.salesKeptDetail(['retention']) === K.SALES_KEPT_DETAIL
    && K.salesKeptDetail(['site']) === K.SALES_KEPT_CARD_DETAIL && K.salesKeptDetail(['retention', 'site']) === K.SALES_KEPT_BOTH_DETAIL);
}
// A job save that lost to others' saves every round stored nothing, and
// nothing sends it again: the page's next read of the job puts the server's
// copy over its own. So the answer promises no later save.
ok('busy: the change was not saved, and is to be made again in a moment', K.REFUSALS.busy
  && K.REFUSALS.busy.detail === 'Others were saving this job at the same moment, so this change was not saved. Make the change again in a moment.',
  J(K.REFUSALS.busy));
ok('…promising nothing of a later save', K.REFUSALS.busy && !/\byet\b|next change|goes with|kept/i.test(K.REFUSALS.busy.detail), J(K.REFUSALS.busy));

console.log('\nWho may set job money (mayPriceBid)');
const P = (roles, extra) => Object.assign({ companyCode: 'X', divisionRoles: roles }, extra || {});
const cases = [
  [P({ turf: 'admin' }), 'turf', true], [P({ turf: 'level3' }), 'turf', true], [P({ turf: 'level2' }), 'turf', false],
  [P({ turf: 'level1' }), 'turf', false], [P({ turf: 'sales' }), 'turf', false],
  [P({ paving: 'level3' }), 'paving', true], [P({ paving: 'level2' }), 'paving', false],
  [P({ kiewit: 'level3' }), 'kiewit', true], [P({ kiewit: 'level2' }), 'kiewit', false],
  [P({ mansio: 'admin' }), 'mansio', true], [P({ mansio: 'level1' }), 'mansio', false],
  [P({ turf: 'level3', paving: 'level2' }), 'paving', false], [P({ turf: 'level2', paving: 'admin' }), 'turf', false],
  [P({ turf: 'level2', paving: 'admin' }), 'paving', true],
  // No access to the division: levelFor would fall back to the account's role.
  [P({ turf: 'level3' }, { role: 'level3' }), 'paving', false], [P({ turf: 'level3', paving: 'no_access' }, { role: 'level3' }), 'paving', false],
  [{ isPlatformAdmin: true, companyCode: 'X' }, 'kiewit', true], [null, 'turf', false],
  [P({ turf: 'admin' }), 'trucking', false],
];
for (const [p, d, want] of cases) {
  ok(`${J(p && (p.divisionRoles || 'platform admin'))} in ${d}: ${want ? 'may' : 'may not'}`, auth.mayPriceBid(p, d) === want);
}
ok('every division whose bid a page edits has its price levels: admin and level 3', ['turf', 'paving', 'kiewit', 'mansio']
  .every(d => J(auth.BID_PRICE_LEVELS[d]) === J(['admin', 'level3'])));

console.log('\nThe sales level\'s change orders: one net entry (money-redact.js salesChangeOrders)');
{
  const MR = require(path.join(ROOT, 'api/lib/money-redact.js'));
  ok('the net of the change orders, as one entry', typeof MR.salesChangeOrders === 'function'
    && J(MR.salesChangeOrders([{ id: 'a', date: '2026-10-01', qty_delta: '300', note: 'Extra' }, { id: 'b', qty_delta: -100 }]))
      === J([{ id: 'net', qty_delta: 200, net: true }]));
  ok('summed to six places (0.1 + 0.2 is 0.3)', typeof MR.salesChangeOrders === 'function'
    && J(MR.salesChangeOrders([{ qty_delta: 0.1 }, { qty_delta: '0.2' }])) === J([{ id: 'net', qty_delta: 0.3, net: true }]));
  ok('none where there are none (no list, or an empty one)', typeof MR.salesChangeOrders === 'function'
    && J(MR.salesChangeOrders([])) === '[]' && J(MR.salesChangeOrders(undefined)) === '[]' && J(MR.salesChangeOrders(null)) === '[]');
  // Sent as [] before, a line whose change orders net to nothing was not
  // known as a sales copy: its own save by the login moved up since stored
  // none, and the change orders were gone.
  ok('* where they come to nothing: the entry at 0 all the same, so the line is known as read so', typeof MR.salesChangeOrders === 'function'
    && J(MR.salesChangeOrders([{ qty_delta: 5 }, { qty_delta: -5 }])) === J([{ id: 'net', qty_delta: 0, net: true }])
    && J(MR.salesChangeOrders([{ qty_delta: 'junk', note: 'Price only' }])) === J([{ id: 'net', qty_delta: 0, net: true }])
    && K.hasNetChangeOrder({ change_orders: MR.salesChangeOrders([{ qty_delta: 5 }, { qty_delta: -5 }]) }));
  ok('a sum that is no number (1e400): the entry at 0', typeof MR.salesChangeOrders === 'function'
    && J(MR.salesChangeOrders([{ qty_delta: '1e400' }])) === J([{ id: 'net', qty_delta: 0, net: true }]));
  ok('what is not a change order adds nothing', typeof MR.salesChangeOrders === 'function'
    && J(MR.salesChangeOrders([null, 'x', 7, { qty_delta: 'junk' }, { qty_delta: 2 }])) === J([{ id: 'net', qty_delta: 2, net: true }]));
  ok('a line with no change orders as it is; one with them, the net entry and the rest of the line', typeof MR.salesBidLineShown === 'function'
    && J(MR.salesBidLineShown({ id: 'x', quantity: '5' })) === J({ id: 'x', quantity: '5' })
    && J(MR.salesBidLineShown({ id: 'x', quantity: '5', change_orders: [{ id: 'c', qty_delta: 3, note: 'n' }] }))
      === J({ id: 'x', quantity: '5', change_orders: [{ id: 'net', qty_delta: 3, net: true }] }));
  ok('hasNetChangeOrder: a line carrying the entry, not one with real change orders', typeof K.hasNetChangeOrder === 'function'
    && K.hasNetChangeOrder({ change_orders: [{ id: 'net', qty_delta: 3, net: true }] })
    && K.hasNetChangeOrder({ change_orders: [{ id: 'c1', qty_delta: 3 }, { qty_delta: 1, net: true }] })
    && !K.hasNetChangeOrder({ change_orders: [{ id: 'c1', qty_delta: 3 }] }) && !K.hasNetChangeOrder({}) && !K.hasNetChangeOrder(null));
  ok('a copy read by the sales level: the job\'s change orders as one entry per line, no pin', typeof MR.salesJobShown === 'function'
    && (() => {
      const shown = MR.salesJobShown({ pinned: true, bidItems: [
        line('a', 2, { quantity: '10', change_orders: [{ id: 'c1', date: '2026-10-01', qty_delta: 4, note: 'Extra' }] }),
        line('b', 0, { quantity: '1', change_orders: [{ id: 'c2', qty_delta: 1 }, { id: 'c3', qty_delta: -1 }] })] });
      return !('pinned' in shown) && J(shown.bidItems[0].change_orders) === J([{ id: 'net', qty_delta: 4, net: true }])
        && J(shown.bidItems[1].change_orders) === J([{ id: 'net', qty_delta: 0, net: true }]);
    })());
}

console.log('\nA construction schedule\'s PM, saved by the sales level (keepSchedulePm)');
{
  const stored = { header: { projectTitle: 'North Field', pm: 'Pat Example', company: 'X' }, rows: [] };
  const sent = { header: { projectTitle: 'North Field', pm: '', company: 'X' }, rows: [{ id: 'r1' }], pmHidden: true };
  const k = typeof K.keepSchedulePm === 'function' ? K.keepSchedulePm(sent, stored) : null;
  ok('the PM as stored, the rest as sent, no marker', k && k.header.pm === 'Pat Example' && k.header.projectTitle === 'North Field'
    && J(k.rows) === J([{ id: 'r1' }]) && !('pmHidden' in k), J(k));
  const sentOther = { header: { pm: 'Someone Else' }, rows: [] };
  const k2 = typeof K.keepSchedulePm === 'function' ? K.keepSchedulePm(sentOther, stored) : null;
  ok('a PM sent other than as stored: the stored one', k2 && k2.header.pm === 'Pat Example', J(k2));
  const k3 = typeof K.keepSchedulePm === 'function' ? K.keepSchedulePm({ header: { pm: 'Typed', date: '1/2/27' } }, { header: { date: '1/1/27' } }) : null;
  ok('none stored: none kept (the sent one goes)', k3 && !('pm' in k3.header) && k3.header.date === '1/2/27', J(k3));
  const k4 = typeof K.keepSchedulePm === 'function' ? K.keepSchedulePm({ header: { pm: 'Typed' }, pmHidden: true }, null) : null;
  ok('no schedule stored: no PM, no marker', k4 && !('pm' in k4.header) && !('pmHidden' in k4), J(k4));
  const k5 = typeof K.keepSchedulePm === 'function' ? K.keepSchedulePm({ rows: [] }, stored) : null;
  ok('a copy sent with no header: the stored PM in one', k5 && k5.header && k5.header.pm === 'Pat Example', J(k5));
  ok('readsPmHidden: the marker alone', typeof K.readsPmHidden === 'function' && K.readsPmHidden({ pmHidden: true })
    && !K.readsPmHidden({ pmHidden: 'true' }) && !K.readsPmHidden({}) && !K.readsPmHidden(null));
  ok('withoutPmMarker: taken off, the same value where there is none', typeof K.withoutPmMarker === 'function'
    && J(K.withoutPmMarker({ a: 1, pmHidden: true })) === J({ a: 1 }) && K.withoutPmMarker(stored) === stored);
  const MR = require(path.join(ROOT, 'api/lib/money-redact.js'));
  const shown = typeof MR.scheduleShownToSales === 'function' ? MR.scheduleShownToSales(stored) : null;
  ok('scheduleShownToSales: the header without its PM, marked, the stored one untouched', shown && !('pm' in shown.header)
    && shown.pmHidden === true && shown.header.projectTitle === 'North Field' && stored.header.pm === 'Pat Example'
    && MR.scheduleShownToSales(null) === null, J(shown));
}

console.log('\nTime');
const big = n => job(Array.from({ length: n }, (_, i) => line('L' + i, (i % 7) + 0.25, { description: 'Line ' + i, change_orders: [{ id: 'c' + i, qty_delta: 1 }] })));
const sentBig = big(400), storedBig = big(400);
sentBig.bidItems.forEach((b, i) => { b.quantity = String(i); });
let best = Infinity;
for (let i = 0; i < 5; i++) {
  const t0 = process.hrtime.bigint();
  r = keepBid(sentBig, storedBig, T_L2);
  best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
}
ok(`a 400-line bid merges in under 20 ms (best of 5: ${best.toFixed(2)} ms)`, best < 20 && r.value.bidItems.length === 400 && find(r, 'L399').quantity === '399');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
