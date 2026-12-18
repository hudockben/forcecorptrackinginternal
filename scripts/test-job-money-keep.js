#!/usr/bin/env node
'use strict';
/**
 * Job money a save below level 3 does not change: the merge rules of
 * api/lib/job-money-keep.js, case by case, and who may set job money
 * (mayPriceBid in api/lib/auth.js). No database: the handlers that run these
 * rules over Postgres are scripts/test-job-money-keep-sql.js.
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
r = keepBid(job([line('a', 5)], { 'contract-years': { rest: '2027', years: [{ year: '2026', amount: '10', bid: '4' }] } }), job([line('a', 6)]), T_L2);
ok('stale prices and a change to the split by year: refused', r.refuse === 'stale-years', J(r));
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
r = keepBid(job([line('a', 5)], { 'contract-years': years }), job([line('a', 5)]), T_L2);
ok('a change to the split with the prices as stored: saved', !r.refuse && J(r.value['contract-years']) === J(years), J(r));
r = keepBid(job([line('a', 5)], { 'contract-years': years }), job([line('a', 5), line('z', 4)]), T_L2);
ok('a change to the split from a copy missing a priced line: refused', r.refuse === 'stale-years', J(r));
r = keepBid(job([line('a', 5)], { 'contract-years': years }), job([line('a', 6)]), L3_FLAG);
ok('…from a level 3 on a page that draws no money too', r.refuse === 'stale-years', J(r));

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
ok('no bid sent, the split changed, over a priced bid: refused (the prices it was worked out from are not there to check)', r.refuse === 'stale-years', J(r));
r = keepBid({ id: 'j', 'contract-years': yrs(1) }, job([line('a', 5)], { 'contract-years': yrs(50) }), L1_OLD);
ok('…from a page from before too', r.refuse === 'stale-years', J(r));
r = keepBid({ id: 'j', 'contract-years': yrs(50), pinned: true }, job([line('a', 5)], { 'contract-years': yrs(50) }), T_L2);
ok('…the split as stored: merged, the stored bid kept', !r.refuse && r.value.pinned === true && find(r, 'a').unit_cost === 5, J(r));
r = keepBid({ id: 'j', 'contract-years': yrs(1) }, job([line('a', '')], { 'contract-years': yrs(50) }), T_L2);
ok('…over a bid with no price: the split stored', !r.refuse && r.value['contract-years'].years[0].bid === '1', J(r));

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

console.log('\nWhat the caller is told');
for (const [kind, error, status] of [['price', 'Reload', 409], ['priced-line', 'Reload', 409], ['stale-years', 'Reload', 409], ['cost-rows', 'Reload', 409], ['insert-priced', 'Refused', 409], ['busy', 'Unavailable', 503], ['busy-rows', 'Reload', 409]]) {
  const x = K.REFUSALS[kind];
  ok(`${kind}: ${status} ${error}, a plain sentence with no figure`, x && x.status === status && x.error === error
    && /^[A-Z].*\.$/.test(x.detail) && !/\$|\d/.test(x.detail.replace(/level 3/g, '')), J(x));
}
ok('the refusals that need a reload say so, as the out-of-date page line does', ['price', 'priced-line', 'stale-years', 'cost-rows', 'busy-rows']
  .every(k => K.REFUSALS[k] && /Reload the page, then make the change again\.$/.test(K.REFUSALS[k].detail)));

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
