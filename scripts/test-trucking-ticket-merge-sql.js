#!/usr/bin/env node
'use strict';
/**
 * Old tabs' whole ticket lists (PUT /api/trucking, the four job divisions)
 * merged onto the list as stored (api/lib/linked-entries.js saveWholeList),
 * against a real Postgres. Every old tab here is the job page's own code:
 * its saveTruckingEntries (and, for the job change, its change listener)
 * lifted from tracker.html, a build-8 page that keeps what GET sent it.
 *
 *   T8  an old tab does not undo an endpoint's newer change
 *   T9  a ticket an endpoint removed stays deleted; an edit of it is logged
 *   T10 an endpoint's add the old tab never saw is kept
 *   T11 an old tab's add then delete: removed, no tombstone
 *   T12 a stale tab without another login's add keeps it; the same login's
 *       own add is not kept against its own copy (the documented limit)
 *   T13 an endpoint's add deleted on an old tab stays deleted, through
 *       another stale tab of the same login
 *   T14 links: the build-8 job change in both arrival orders, the rate push,
 *       the Daily delete, a first link, a non-truck row below level 3, an
 *       out-of-date page's cut
 *   T15 with no endpoint write, a save stores what it stored before, apart
 *       from the two stated exceptions
 *   T16 a sales save after a level 3 rate change keeps the new rate
 *   T17 a copy whose base is gone: the rest lands, the differing fields logged
 *   T18 two whole saves at once: both kept
 *   T23 the intercompany page's read and job_trucks: stamps ignored
 *   T25 an old marker and no endpoint write: taken as before, nothing logged
 *   T30 a link a G2 Undo put back stays through an old tab's save; a stale
 *       tab's link to a deleted row stays cut
 *   T31 known gap, pinned: an old tab puts an old truck type name back
 *   T32 a list stored before this change (no stamps): a delete leaves its
 *       tombstone, so an old tab cannot bring the ticket back
 *   T33 the last ticket deleted by a whole save stays deleted, whoever added it
 *   T34 a ticket's link goes with its job, its status stamps with its status
 *   T35 two tabs adding at once: two numbers
 *   T36 a whole save held past eight seconds by another write: 409 Busy
 *   T37 an empty copy over a list another login added to while the save
 *       ran: 409, both kept (the PUT's own check read the list before)
 *   T38 a second old tab's save while an emptied list's mirror is synced:
 *       the deleted ticket stays deleted, its edit logged
 *   T39 the mirror rows of a save's removes are cut only on the version it
 *       wrote: a later save putting the ticket back keeps its row
 *   T40 a ticket a whole save removes with its tombstone takes its cost row
 *       at level 2 and up, as an op's remove does: an old tab's [] over a
 *       ticket it never saw (delete wins), the last ticket, ?force=1 at level
 *       3 (never a payroll row; level 2's refused); the answer's rowsDeleted
 *   T41 below level 2 (level 1, sales) a whole save removes no ticket: one
 *       it leaves out is kept with its row (the last one, two of three, one
 *       left out beside an edit, the list emptied a save at a time); their
 *       ?force=1 over two is refused; level 2 removes, and Kiewit and Mansio
 *       level 2 take the rows
 *   T42 a ticket removed with no tombstone keeps its row, and a later copy
 *       brings it back linked to it
 *   T43 an op moving the ticket to a new row while the save runs: the save
 *       goes round and deletes neither row
 *   T44 a save landing between the list write and the row delete: the row
 *       still goes; a delete that fails is tried once more, then the row is
 *       left, logged, and the save still lands
 *   T45 after the delete: an inventory entry lets go of the row, the order
 *       loses its delivery (once)
 *   T46 the page's own delete (deleteTR) in either arrival order: one
 *       tombstone, both 200, no error, the order's line off once
 *   T47 an older tab holding the removed ticket: it stays deleted with its
 *       row; neither comes back alone; its number is not given again
 *   T48 scope: another company's row, another job's, another division's, a
 *       row a kept ticket links, a payroll id, a row already tombstoned
 *   T49 a copy that dates its read nowhere (a tab whose read of the list
 *       failed, its first add) removes a ticket stored before the stamps: the
 *       ticket's row stays; an emptied list still takes it
 *   T50 the row delete ran but its answer was lost: the try again counts the
 *       row, and the inventory entry and the order follow
 *   T51 a removed ticket's row posted after the save: it never lands on the
 *       job, the job's feed names it gone, a later save of it is told so
 *   T52 who and what the take is checked by: a line raised on the order is
 *       detached; the job's own feed; a login of level 2 in Turf and level 1
 *       in Kiewit (which removes nothing there); a save that goes round with
 *       other removals; who deleted it
 *   T53 the take's order step failed (logged), and then a tab still holding
 *       the row deletes it with its ✕ (POST ?action=remove): the delivery
 *       leaves the order then, as the row's DELETE ?id takes it off, and the
 *       answer carries the order; one tombstone, no 409, level 1 refused
 *   T54 ?force=1 is taken only from level 3, admin and a platform admin, in
 *       each job division: below that [] over two, and a save the wipe guard
 *       refuses, are refused in plain words with nothing written; a normal
 *       edit or the last ticket saves as without the flag; the merge's own
 *       empty-list check the same; outside the four (Dust) the division's
 *       own level: level 3, admin and a platform admin empty the list, below
 *       that refused, a sales setting there no access
 *   T55 an old tab's job move (builds 5 to 9: its own DELETE of the old
 *       row, a POST of the new one, the whole list) leaves exactly one cost
 *       row, on the new job: below level 2 its DELETE is refused (403) and
 *       the whole save takes the old row, with a copy in its tombstone and
 *       its id in rowsDeleted; in both arrival orders, at level 1 and sales
 *       in Turf, sales in Paving, level 1 in Kiewit, a move to no job, and at
 *       level 2 (its DELETE lands as before) and level 3 with the DELETE
 *       lost. A save that moves a ticket and keeps its old link is not
 *       taken (the stored job kept with its codes, logged), nor one whose
 *       kept link names another division's or company's row; one with its
 *       link changed is, and so is one whose kept link names no stored row.
 *       The old row goes whatever its kind (a driver's labour on it too),
 *       as the op's job change takes it; it stays where another ticket links
 *       it, where it sits on another job, where it is payroll's (or names a
 *       payroll row's id), where it is already deleted, and where it is
 *       another division's or another company's row of the same id. The old
 *       row's own POST landing after the save is skipped (the save marks it
 *       removed). A move undone or removed between the save's write and its
 *       take: the row goes unless the ticket links it again. A take whose
 *       first try ran but lost its answer still names the row; a pre-build-5
 *       tab's link kept by the server counts as cut. A save that keeps the
 *       ticket on its job takes no row (its link cut or changed); a row
 *       taken that is a delivery on an order, and linked by an inventory
 *       entry, takes its order line with it and the entry lets go of it
 *   T56 below level 2 (level 1, sales) a whole save adds no ticket either
 *       (noAdds, SFX-6), beside T33, T38, T41 and T54: a new ticket is
 *       answered deleted and logged 'not-added', the rest of the save lands;
 *       a deleted ticket it still holds stays deleted, logged 'deleted'
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-trucking-ticket-merge-sql.js
 *      (schema applied first: auth-schema.sql then neon-schema.sql)
 *
 * Invented, round data only (scripts/lib/ticket-harness.js).
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const H = require('./lib/ticket-harness');
const { requireFn } = require('./lib/fn-source');
const { q, ok, CO, op, put, get, rows, newRid, ticket, same, noStamps, ticketsOf, ticketOf, mirrorOf, rowOf, tombOf,
  rejectsOf, seedTickets, seedRow, seedMirror, ago, HOUR, DAY, NAMES, LH } = H;

const has = (o, k) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, k);
/** A whole save's ?force=1 from below level 3, where the flag would have let it through. */
const FORCE_REFUSED = { error: 'Refusing to wipe trucking entries', detail: 'Only a level 3 or admin login may empty the list.' };
/** A tab open on the Trucking tab, its list as GET gave it now. */
async function oldTab(as = 'admin', { rev = '8', projects = {} } = {}) {
  const g = await get('turf', { as, rev });
  return H.pageKit({ as, rev, tickets: g.body.truckingEntries, projects });
}
/** The tab's own save of its whole list; answers the PUT's status and body. */
async function save(kit) {
  kit.api.saveTruckingEntries();
  await kit.flush();
  const last = kit.sent.filter(s => s.method === 'PUT' && /\/api\/trucking/.test(s.url)).pop();
  return last || { status: 0, body: null };
}
const inTab = (kit, id) => kit.tickets.find(t => String(t.id) === id);

async function t8() {
  console.log('\nT8 an old tab does not undo an endpoint\'s newer change');
  await H.clean();
  await put('turf', [ticket('A'), ticket('Z', { tr_number: 'TR-0002' })], { as: 'admin' });
  const tab = await oldTab('t_l2');
  const set = await op('turf', { op: 'set', id: 'A', fields: { hours: '8' } }, { as: 'admin' });
  // The old tab types A's loads (its input listener: the whole list saved).
  tab.input('A', 'loads', '12');
  await tab.flush();
  const a = await ticketOf('turf', 'A');
  ok('A keeps the endpoint\'s new hours and takes the old tab\'s loads', set.statusCode === 200 && a && a.hours === '8' && a.loads === '12', [set.statusCode, a]);
  ok('nothing logged for it (the tab never touched hours)', (await rejectsOf('turf')).length === 0, await rejectsOf('turf'));
}

async function t9() {
  console.log('\nT9 a ticket an endpoint removed stays deleted');
  await H.clean();
  await put('turf', [ticket('A'), ticket('B', { tr_number: 'TR-0002' }), ticket('C', { tr_number: 'TR-0003' })], { as: 'admin' });
  const tab = await oldTab('t_l2');
  const rm = await op('turf', { op: 'remove', id: 'B' }, { as: 'admin' });
  const first = await save(tab);
  ok('the old tab\'s save holding B unchanged: 200, B stays deleted, nothing logged', rm.statusCode === 200 && first.status === 200
    && !(await ticketOf('turf', 'B')) && (await rejectsOf('turf')).length === 0, [first, await rejectsOf('turf')]);
  inTab(tab, 'B').notes = 'Edited B';
  inTab(tab, 'C').notes = 'Edited C';
  const second = await save(tab);
  const rj = await rejectsOf('turf');
  ok('the same tab editing B and C: 200 with deleted [B]', second.status === 200 && same(second.body.deleted, ['B']), second);
  ok('B stays deleted, its edit in the reject log (deleted, via the PUT)', !(await ticketOf('turf', 'B')) && rj.length === 1 && rj[0].record_id === 'B'
    && rj[0].answer === 'deleted' && rj[0].via === 'trucking-put' && rj[0].payload.notes === 'Edited B', rj);
  ok('C stored', (await ticketOf('turf', 'C')).notes === 'Edited C');
  ok('B\'s mirror row gone', !(await mirrorOf('B')));
}

async function t10() {
  console.log('\nT10 an endpoint\'s add the old tab never saw is kept');
  await H.clean();
  await put('turf', [ticket('A')], { as: 'admin' });
  const tab = await oldTab('t_l2');
  const add = await op('turf', { op: 'add', ticket: { id: 'C', driver: 'Driver B' } }, { as: 'admin' });
  inTab(tab, 'A').notes = 'Edited A';
  const s = await save(tab);
  ok('C stays; A\'s edit stored', add.statusCode === 200 && s.status === 200 && Boolean(await ticketOf('turf', 'C'))
    && (await ticketOf('turf', 'A')).notes === 'Edited A', [add.statusCode, s, await ticketsOf('turf')]);
}

async function t11() {
  console.log('\nT11 an old tab\'s add then delete');
  await H.clean();
  await put('turf', [ticket('A')], { as: 'admin' });
  const tab = await oldTab('t_l2');
  tab.tickets.push(ticket('D', { tr_number: 'TR-0002', project_id: '' }));
  const s1 = await save(tab);
  ok('(D added by the tab\'s save)', s1.status === 200 && Boolean(await ticketOf('turf', 'D')), s1);
  tab.tickets.splice(tab.tickets.findIndex(t => t.id === 'D'), 1);
  const s2 = await save(tab);
  ok('deleted before its poll: D removed, no tombstone', s2.status === 200 && !(await ticketOf('turf', 'D'))
    && !(await tombOf('trucking_ticket', 'fct_trucking:turf', 'D')), s2);
}

async function t12() {
  console.log('\nT12 a stale tab and another login\'s add');
  await H.clean();
  await put('turf', [ticket('A')], { as: 'admin' });
  const e = await oldTab('t_l2');
  const g = await oldTab('t_l2b');
  const g2 = await oldTab('t_l2');
  e.tickets.push(ticket('F', { tr_number: 'TR-0002', project_id: '' }));
  await save(e);
  inTab(g, 'A').notes = 'From G';
  const sg = await save(g);
  ok('another login\'s stale tab saves without F: F kept', sg.status === 200 && Boolean(await ticketOf('turf', 'F'))
    && (await ticketOf('turf', 'A')).notes === 'From G', [sg, await ticketsOf('turf')]);
  inTab(g2, 'A').loads = '14';
  const s2 = await save(g2);
  ok('a second tab of the same login, read before F: F removed, no tombstone (the documented limit)', s2.status === 200
    && !(await ticketOf('turf', 'F')) && !(await tombOf('trucking_ticket', 'fct_trucking:turf', 'F')) && (await ticketOf('turf', 'A')).loads === '14', s2);
}

async function t13() {
  console.log('\nT13 an endpoint\'s add deleted on an old tab stays deleted');
  await H.clean();
  await put('turf', [ticket('A')], { as: 'admin' });
  const add = await op('turf', { op: 'add', ticket: { id: 'Hh', driver: 'Driver B' } }, { as: 't_l2' });
  const stale = await oldTab('t_l2');
  const staleOther = await oldTab('t_l2b');
  const tab = await oldTab('t_l2');
  tab.tickets.splice(tab.tickets.findIndex(t => t.id === 'Hh'), 1);
  const s = await save(tab);
  ok('the tab that polled deletes it: removed, with its tombstone', add.statusCode === 200 && s.status === 200 && !(await ticketOf('turf', 'Hh'))
    && Boolean(await tombOf('trucking_ticket', 'fct_trucking:turf', 'Hh')), [add.statusCode, s]);
  inTab(stale, 'A').notes = 'Stale save';
  const s2 = await save(stale);
  ok('another stale tab of the same login holding it: it stays deleted', s2.status === 200 && !(await ticketOf('turf', 'Hh'))
    && (await ticketOf('turf', 'A')).notes === 'Stale save', s2);
  const s3 = await save(staleOther);
  ok('…and of another login', s3.status === 200 && !(await ticketOf('turf', 'Hh')), s3);
}

async function t14() {
  console.log('\nT14 links (guard): the job change, the push, the Daily delete, first links, cuts');
  for (const order of ['fifo', 'lifo']) {
    await H.clean();
    await seedRow({ row_id: 'r-j', project_id: 'job-100' });
    await put('turf', [ticket('J', { tr_row_id: 'r-j' })], { as: 'admin' });
    const tab = await oldTab('admin', { projects: { 'job-100': { id: 'job-100', dailyRows: [await H.frontRow('r-j')] }, 'job-200': { id: 'job-200', dailyRows: [] } } });
    tab.change('J', 'project_id', '', 'job-200');
    await tab.flush(order);
    const j = await ticketOf('turf', 'J');
    const row = j && j.tr_row_id ? await rowOf(j.tr_row_id) : null;
    ok(`the build-8 job change (${order === 'fifo' ? 'delete, post, save' : 'save, post, delete'}): the new link stored, the old row gone`,
      j && j.project_id === 'job-200' && row && row.project_id === 'job-200' && !(await rowOf('r-j')), [j, row, tab.sent.map(s => [s.method, s.status])]);
    ok(`…its row carries the ticket's rate (${order})`, row && Number(row.equip_unit_cost) === 100, row);
  }
  // The rate push reaches a link the merge took.
  const r = await op('turf', { op: 'set', id: 'J', fields: { notes: 'x' } }, { as: 'admin' }).then(() => null).catch(() => null);
  void r;
  const tab2 = await oldTab('admin');
  inTab(tab2, 'J').rate = '130';
  await save(tab2);
  const j2 = await ticketOf('turf', 'J');
  ok('a rate saved by the tab is pushed to the linked row', Number((await rowOf(j2.tr_row_id)).equip_unit_cost) === 130, await rowOf(j2.tr_row_id));
  // The Daily delete finds the ticket.
  const del = await rows('DELETE', `/api/daily-rows?division=turf&id=${encodeURIComponent(j2.tr_row_id)}`, null, { as: 'admin' });
  ok('the Daily delete of its row lets go of the ticket', del.statusCode === 200 && !(await ticketOf('turf', 'J')).tr_row_id, [del.statusCode, await ticketOf('turf', 'J')]);
  // A first link; below level 3 a link to a row that is not a truck's refused.
  await H.clean();
  await seedRow({ row_id: 'r-truck', project_id: 'job-100' });
  await seedRow({ row_id: 'r-labor', project_id: 'job-100', job_class: 'Driver', labor_hours: 8, equipment: 'Loader 3' });
  await put('turf', [ticket('K1'), ticket('K2', { tr_number: 'TR-0002' })], { as: 'admin' });
  const tab3 = await oldTab('t_l2');
  inTab(tab3, 'K1').tr_row_id = 'r-truck';
  inTab(tab3, 'K2').tr_row_id = 'r-labor';
  await save(tab3);
  ok('a first link to a truck\'s row stored', (await ticketOf('turf', 'K1')).tr_row_id === 'r-truck');
  ok('below level 3, a link to a row that is not a truck\'s refused (the stored link kept)', !(await ticketOf('turf', 'K2')).tr_row_id);
  // An out-of-date page's cut is kept back.
  await put('turf', [ticket('K1', { tr_row_id: 'r-truck' }), ticket('K2', { tr_number: 'TR-0002' })], { as: 'admin' });
  const tab4 = await oldTab('admin', { rev: '4' });
  delete inTab(tab4, 'K1').tr_row_id;
  inTab(tab4, 'K1').notes = 'Old page';
  await save(tab4);
  ok('a build-4 page\'s cut of a link to a row still there: the link kept', (await ticketOf('turf', 'K1')).tr_row_id === 'r-truck'
    && (await ticketOf('turf', 'K1')).notes === 'Old page', await ticketOf('turf', 'K1'));
}

async function t15() {
  console.log('\nT15 with no endpoint write, a whole save stores what it stored before (guard)');
  await H.clean();
  await put('turf', [ticket('A'), ticket('B', { tr_number: 'TR-0002' })], { as: 'admin' });
  const empty = await put('turf', [], { as: 'admin' });
  ok('the empty-list 409, its words', empty.statusCode === 409 && empty.body.error === 'Refusing to wipe trucking entries'
    && /Cannot replace 2 entries with an empty list/.test(empty.body.detail), empty.body);
  const six = ['A', 'B', 'C', 'D', 'E', 'F'].map((id, i) => ticket(id, { tr_number: `TR-000${i + 1}` }));
  await put('turf', six, { as: 'admin' });
  const wipe = await put('turf', [ticket('Q', { tr_number: 'TR-0009' })], { as: 'admin' });
  ok('the wipe guard (one new ticket over six): 409 Reload', wipe.statusCode === 409 && wipe.body.error === 'Reload', wipe.body);
  // Level 3: the list as sent, in its order.
  const tab = await oldTab('admin');
  inTab(tab, 'A').notes = 'Edited';
  tab.tickets.splice(tab.tickets.findIndex(t => t.id === 'F'), 1);
  tab.tickets.push(ticket('G', { tr_number: 'TR-0007' }));
  const sent = tab.tickets.map(t => noStamps(t));
  const s = await save(tab);
  ok('level 3: stored as sent (stamps aside), in its order', s.status === 200 && same((await ticketsOf('turf')).map(noStamps), sent),
    { stored: (await ticketsOf('turf')).map(noStamps), sent });
  // Level 2: a blank rate keeps the stored one, named in `rates`.
  const k = await oldTab('t_l2');
  inTab(k, 'B').rate = '';
  const ks = await save(k);
  ok('level 2: a blank rate keeps the stored one, named in rates', ks.status === 200 && (await ticketOf('turf', 'B')).rate === '100'
    && ks.body.rates && ks.body.rates.B === '100', ks);
  // The two exceptions.
  const stale = await oldTab('t_l2');
  const other = await oldTab('t_l2b');
  const cut = await oldTab('t_l2');
  cut.tickets.splice(cut.tickets.findIndex(t => t.id === 'C'), 1);
  await save(cut);
  await save(stale);
  ok('exception 1: a ticket removed by a tab that saw it stays deleted against a stale tab holding it', !(await ticketOf('turf', 'C')));
  // A tab of another login that read before N.
  const behind = await oldTab('t_l3');
  other.tickets.push(ticket('N', { tr_number: 'TR-0010', project_id: '' }));
  await save(other);
  inTab(behind, 'A').loads = '15';
  await save(behind);
  ok('exception 2: another login\'s add the saving tab never saw is kept', Boolean(await ticketOf('turf', 'N')));
}

async function t16() {
  console.log('\nT16 a sales save after a level 3 rate change keeps the new rate');
  await H.clean();
  await put('turf', [ticket('A')], { as: 'admin' });
  const sales = await oldTab('t_sales');
  ok('(the sales tab holds no rate)', !has(inTab(sales, 'A'), 'rate'));
  const l3 = await oldTab('t_l3');
  inTab(l3, 'A').rate = '150';
  await save(l3);
  inTab(sales, 'A').notes = 'From sales';
  const s = await save(sales);
  const a = await ticketOf('turf', 'A');
  ok('the new rate kept, the sales edit stored', s.status === 200 && a.rate === '150' && a.notes === 'From sales', [s, a]);
}

async function t17() {
  console.log('\nT17 a copy whose base is gone');
  await H.clean();
  const v96 = ago(96 * HOUR), v72 = ago(72 * HOUR);
  // X was written by an endpoint 72 hours ago (its note swept, its _e kept);
  // the copy was read 96 hours ago.
  const X = ticket('X', { loads: '20', _c: v96, _t: v72, _e: v72, _l: v72 });
  const Y = ticket('Y', { tr_number: 'TR-0002', _c: v96, _t: v96, _l: v72 });
  await seedTickets('turf', [X, Y]);
  const copy = [ticket('X', { loads: '30', _c: v96, _t: v96, _l: v96 }), ticket('Y', { tr_number: 'TR-0002', notes: 'From copy', _c: v96, _t: v96, _l: v96 })];
  const p = await put('turf', copy, { as: 'admin' });
  const rj = await rejectsOf('turf');
  ok('the rest lands (Y\'s edit)', p.statusCode === 200 && (await ticketOf('turf', 'Y')).notes === 'From copy', [p.statusCode, p.body]);
  ok('X keeps its stored loads; the copy\'s loads in the reject log as stale', (await ticketOf('turf', 'X')).loads === '20'
    && rj.length === 1 && rj[0].record_id === 'X' && rj[0].answer === 'stale' && rj[0].payload.stale && rj[0].payload.stale.loads === '30', rj);
}

async function t18() {
  console.log('\nT18 two whole saves at once');
  await H.clean();
  await put('turf', [ticket('A'), ticket('Z', { tr_number: 'TR-0002' })], { as: 'admin' });
  const one = await oldTab('admin');
  const two = await oldTab('t_l3');
  inTab(one, 'A').notes = 'From one';
  two.tickets.push(ticket('N', { tr_number: 'TR-0003', project_id: '' }));
  two.tickets.splice(two.tickets.findIndex(t => t.id === 'Z'), 1);
  let fired = false;
  // The second save lands between the first's read and its write.
  const hook = async () => { if (fired) return; fired = true; await save(two); };
  H.E.hooks._beforeWrite = hook;
  const kitHook = H.LH;
  const prev = kitHook._beforeWrite;
  const s1 = await save(one);
  H.E.hooks._beforeWrite = null;
  kitHook._beforeWrite = prev;
  const list = await ticketsOf('turf');
  ok('both saves kept: the first\'s edit, the second\'s add and its delete', fired && s1.status === 200
    && list.find(t => t.id === 'A').notes === 'From one' && list.find(t => t.id === 'N') && !list.find(t => t.id === 'Z'), [s1, list.map(noStamps)]);
}

async function t23() {
  console.log('\nT23 the intercompany page\'s read and job_trucks: stamps ignored (guard)');
  await H.clean();
  await put('turf', [ticket('A'), ticket('B', { tr_number: 'TR-0002' })], { as: 'admin' });
  await op('turf', { op: 'set', id: 'A', fields: { loads: '11' } }, { as: 'admin' });
  const g = await get('turf', { as: 'admin' });
  const ops = require('../api/lib/mathis-data/ops');
  const jt = ops.datasets.find(d => d.key === 'job_trucks');
  const jr = await jt.load({ sql: H.SQL, companyCode: CO }, { divisions: ['turf'] });
  ok('job_trucks reads the same tickets GET sends', jr.rows.length === g.body.truckingEntries.length
    && same(jr.rows.map(r => r.tr_number).sort(), g.body.truckingEntries.map(t => t.tr_number).sort()), [jr.rows, g.body]);
  ok('no row of job_trucks carries a key starting with _', jr.rows.every(r => Object.keys(r).every(k => !k.startsWith('_'))), jr.rows);
  ok('GET sends _c, _t, _l, _e as extra keys only, never _r, _a, _ab', g.body.truckingEntries.every(t => !has(t, '_r') && !has(t, '_a') && !has(t, '_ab'))
    && g.body.truckingEntries.some(t => has(t, '_l')), g.body);
  const ic = fs.readFileSync(path.join(H.ROOT, 'intercompany.html'), 'utf8');
  ok('the intercompany page reads none of the stamps off a ticket', !/\._(c|t|l|e|r|a|ab)\b/.test(ic));
}

async function t25() {
  console.log('\nT25 an old marker and no endpoint write');
  await H.clean();
  const v72 = ago(72 * HOUR);
  await seedTickets('turf', [ticket('X', { _t: v72, _l: v72 })]);
  const old = await oldTab('admin');
  const other = await oldTab('t_l3');
  inTab(other, 'X').notes = 'From the other tab';
  await save(other);
  inTab(old, 'X').loads = '20';
  inTab(old, 'X').notes = 'From the old tab';
  const s = await save(old);
  const x = await ticketOf('turf', 'X');
  ok('the old copy\'s edits taken (the later save wins), nothing logged', s.status === 200 && x.loads === '20' && x.notes === 'From the old tab'
    && (await rejectsOf('turf')).length === 0, [s, x, await rejectsOf('turf')]);
}

async function t30() {
  console.log('\nT30 a link an Undo put back stays; a stale link to a deleted row stays cut');
  await H.clean();
  await seedRow({ row_id: 'r-l', project_id: 'job-100' });
  await put('turf', [ticket('L', { tr_row_id: 'r-l' }), ticket('Z', { tr_number: 'TR-0002' })], { as: 'admin' });
  const rid = newRid();
  const rm = await rows('POST', '/api/daily-rows?division=turf&action=remove', { rid, id: 'r-l' }, { as: 'admin' });
  const between = await oldTab('admin');
  ok('(the row deleted through G2, the ticket let go of it)', rm.statusCode === 200 && !(await ticketOf('turf', 'L')).tr_row_id, rm.body);
  const back = await rows('POST', '/api/daily-rows?division=turf&action=restore', { rid: newRid(), id: 'r-l', of: rid }, { as: 'admin' });
  ok('(its Undo puts the row back and relinks the ticket)', back.statusCode === 200 && (await ticketOf('turf', 'L')).tr_row_id === 'r-l'
    && back.body.parts && back.body.parts.ticket === 'linked', back.body);
  inTab(between, 'L').notes = 'Read between';
  const s = await save(between);
  ok('an old tab read between the delete and the Undo saves another field: the link stays', s.status === 200
    && (await ticketOf('turf', 'L')).tr_row_id === 'r-l' && (await ticketOf('turf', 'L')).notes === 'Read between', [s, await ticketOf('turf', 'L')]);
  // A stale tab holding the link to a row deleted since.
  await seedRow({ row_id: 'r-m', project_id: 'job-100' });
  await put('turf', [Object.assign(noStamps(await ticketOf('turf', 'L'))), ticket('M', { tr_number: 'TR-0003', tr_row_id: 'r-m' })], { as: 'admin' });
  const stale = await oldTab('admin');
  const del = await rows('DELETE', '/api/daily-rows?division=turf&id=r-m', null, { as: 'admin' });
  inTab(stale, 'M').notes = 'Stale';
  await save(stale);
  ok('a stale tab holding the link to a deleted row: the cut stays', del.statusCode === 200 && !(await ticketOf('turf', 'M')).tr_row_id
    && !(await rowOf('r-m')), await ticketOf('turf', 'M'));
}

async function t31() {
  console.log('\nT31 known gap, pinned: an old tab puts an old truck type name back');
  await H.clean();
  await put('turf', [ticket('K', { truck_type: 'Tri-Axle 1' })], { as: 'admin' });
  const tab = await oldTab('admin');
  // A rename of the truck type rewrites the list (with no alias kept for the old name).
  const list = await ticketsOf('turf');
  await q(`UPDATE app_data SET value = $2::jsonb, updated_at = NOW() WHERE key = $1`,
    [H.blobKey('turf'), JSON.stringify(list.map(t => Object.assign({}, t, { truck_type: 'Tri-Axle 9' })))]);
  inTab(tab, 'K').notes = 'After the rename';
  await save(tab);
  const k = await ticketOf('turf', 'K');
  ok('KNOWN GAP: the old name is back (as before this change); a later fix flips this on purpose', k.truck_type === 'Tri-Axle 1'
    && k.notes === 'After the rename', k);
}

async function t32() {
  console.log('\nT32 a list stored before this change: a delete leaves its tombstone');
  await H.clean();
  // Stored as today's saves leave it: no stamps (seedTickets writes the list straight).
  await seedRow({ row_id: 'lk1', project_id: 'job-100' });
  await seedTickets('turf', [ticket('t1', { tr_row_id: 'lk1' }), ticket('t2', { tr_number: 'TR-0002' }), ticket('t3', { tr_number: 'TR-0003' })]);
  const b = await oldTab('t_l2b');
  const a = await oldTab('t_l2');
  ok('(the tabs hold no stamps)', a.tickets.every(t => !has(t, '_l')), a.tickets);
  a.tickets.splice(a.tickets.findIndex(t => t.id === 't3'), 1);
  const sa = await save(a);
  ok('a tab deletes t3: 200, removed, with its tombstone', sa.status === 200 && !(await ticketOf('turf', 't3'))
    && Boolean(await tombOf('trucking_ticket', 'fct_trucking:turf', 't3')), sa);
  inTab(b, 't2').hours = '7';
  const sb = await save(b);
  ok('another tab opened before it saves an edit of t2: t3 stays deleted, t2 takes the edit', sb.status === 200
    && !(await ticketOf('turf', 't3')) && (await ticketOf('turf', 't2')).hours === '7' && same(sb.body.deleted, ['t3']), [sb, await ticketsOf('turf')]);
  ok('…and its mirror row stays gone', !(await mirrorOf('t3')));
  // A ticket with a cost row: the page deletes the row (drDelete), then saves.
  const c = await oldTab('t_l2b');
  const del = await rows('DELETE', '/api/daily-rows?division=turf&id=lk1', null, { as: 't_l2' });
  const a2 = await oldTab('t_l2');
  a2.tickets.splice(a2.tickets.findIndex(t => t.id === 't1'), 1);
  await save(a2);
  inTab(c, 't2').notes = 'From c';
  const sc = await save(c);
  ok('a ticket deleted with its row: it stays deleted through a stale save holding it, the row too', del.statusCode === 200
    && sc.status === 200 && !(await ticketOf('turf', 't1')) && !(await rowOf('lk1')) && (await ticketOf('turf', 't2')).notes === 'From c',
  [sc, await ticketsOf('turf')]);
  // A tab read before the list's first write under this change deletes after it.
  await H.clean();
  await seedTickets('turf', [ticket('p1'), ticket('p2', { tr_number: 'TR-0002' }), ticket('p3', { tr_number: 'TR-0003' })]);
  const early = await oldTab('t_l2');
  const first = await oldTab('admin');
  inTab(first, 'p1').notes = 'First write';
  await save(first);
  const late = await oldTab('t_l2b');
  ok('(a tab read after that write holds _l)', late.tickets.every(t => has(t, '_l')), late.tickets);
  early.tickets.splice(early.tickets.findIndex(t => t.id === 'p3'), 1);
  const se = await save(early);
  inTab(late, 'p2').loads = '12';
  const sl = await save(late);
  ok('a tab read before the list\'s first write deletes p3 after it: p3 stays deleted against a tab holding _l', se.status === 200
    && sl.status === 200 && !(await ticketOf('turf', 'p3')) && (await ticketOf('turf', 'p2')).loads === '12'
    && Boolean(await tombOf('trucking_ticket', 'fct_trucking:turf', 'p3')), [se, sl, await ticketsOf('turf')]);
  // Kiewit, the same.
  await H.clean();
  await seedTickets('kiewit', [ticket('k1', { project_id: 'job-700' }), ticket('k2', { tr_number: 'TR-0002', project_id: 'job-700' })]);
  const kb = H.pageKit({ as: 'k_l2', division: 'kiewit', tickets: (await get('kiewit', { as: 'k_l2' })).body.truckingEntries });
  const ka = H.pageKit({ as: 'admin', division: 'kiewit', tickets: (await get('kiewit', { as: 'admin' })).body.truckingEntries });
  ka.tickets.splice(ka.tickets.findIndex(t => t.id === 'k2'), 1);
  await save(ka);
  inTab(kb, 'k1').notes = 'Kiewit edit';
  const skb = await save(kb);
  ok('Kiewit: a deleted ticket stays deleted through another tab\'s save', skb.status === 200 && !(await ticketOf('kiewit', 'k2'))
    && (await ticketOf('kiewit', 'k1')).notes === 'Kiewit edit', [skb, await ticketsOf('kiewit')]);
}

async function t33() {
  console.log('\nT33 the last ticket deleted by a whole save stays deleted, whoever added it');
  // Another login's page add, read by this tab, deleted as the only ticket.
  await H.clean();
  const add = await put('turf', [ticket('X', { project_id: '' })], { as: 't_l2' });
  const holder = await oldTab('t_l3');
  const b = await oldTab('t_l2b');
  ok('(X added by another login\'s save, the tab reads it)', add.statusCode === 200 && (await ticketOf('turf', 'X'))._ab === 'test.l2'
    && b.tickets.length === 1, b.tickets);
  b.tickets.splice(0, 1);
  const sb = await save(b);
  ok('the tab deletes it (sends []): 200, removed, GET shows none', sb.status === 200 && (await ticketsOf('turf')).length === 0
    && (await get('turf', { as: 'admin' })).body.truckingEntries.length === 0, [sb, await ticketsOf('turf')]);
  inTab(holder, 'X').notes = 'Still here';
  holder.tickets.push(ticket('Y', { tr_number: 'TR-0002', project_id: '' }));
  const sh = await save(holder);
  ok('an old tab still holding it saves: X stays deleted (its edit logged), its add stored', sh.status === 200 && !(await ticketOf('turf', 'X'))
    && Boolean(await ticketOf('turf', 'Y')) && (await rejectsOf('turf')).some(r => r.record_id === 'X' && r.answer === 'deleted'), [sh, await ticketsOf('turf')]);
  // An op's add, its row deleted on Daily Tracking, then the page's save of [].
  await H.clean();
  const oa = await op('turf', { op: 'add', ticket: { id: 'O', driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: 'job-100', rate: '100', hours: '5' } }, { as: 'admin' });
  const o = await ticketOf('turf', 'O');
  const dr = await rows('DELETE', `/api/daily-rows?division=turf&id=${encodeURIComponent(o.tr_row_id)}`, null, { as: 'admin' });
  const t = await oldTab('admin');
  t.tickets.splice(0, 1);
  const st = await save(t);
  ok('an op\'s add, its row deleted, then the page\'s save of []: the ticket removed', oa.statusCode === 200 && dr.statusCode === 200
    && st.status === 200 && (await ticketsOf('turf')).length === 0 && (await get('turf', { as: 'admin' })).body.truckingEntries.length === 0,
  [st, await ticketsOf('turf')]);
  // Another login's add dated three days back.
  await H.clean();
  const v3 = ago(3 * DAY);
  await seedTickets('turf', [ticket('B1', { project_id: '', _a: v3, _ab: 'test.l2b', _t: v3, _l: v3 })]);
  const t3 = await oldTab('t_l2');
  t3.tickets.splice(0, 1);
  const s3 = await save(t3);
  ok('another login\'s add three days old, deleted as the only ticket: removed', s3.status === 200 && (await ticketsOf('turf')).length === 0, [s3, await ticketsOf('turf')]);
  // The page's delete of a linked ticket: its row first (drDelete), then [].
  await H.clean();
  await seedRow({ row_id: 'r-d', project_id: 'job-100' });
  await put('turf', [ticket('tD', { tr_row_id: 'r-d' })], { as: 't_l3' });
  const d = await oldTab('admin');
  const drd = await rows('DELETE', '/api/daily-rows?division=turf&id=r-d', null, { as: 'admin' });
  d.tickets.splice(0, 1);
  const sd = await save(d);
  ok('a linked ticket another login added: its row and the ticket both gone', drd.statusCode === 200 && sd.status === 200
    && (await ticketsOf('turf')).length === 0 && !(await rowOf('r-d')), [sd, await ticketsOf('turf')]);
}

async function t34() {
  console.log('\nT34 a ticket\'s link goes with its job, its status stamps with its status');
  await H.clean();
  // t2 made on the page with no job yet (no link key), t3 beside it.
  const t2 = noStamps(ticket('t2', { project_id: '' }));
  delete t2.tr_row_id;
  await put('turf', [t2, ticket('t3', { tr_number: 'TR-0002', project_id: '' })], { as: 'admin' });
  const b = await oldTab('t_l3');
  const a = await oldTab('admin', { projects: { 'job-100': { id: 'job-100', dailyRows: [] } } });
  a.change('t2', 'project_id', '', 'job-100');
  await a.flush();
  const moved = await ticketOf('turf', 't2');
  ok('(the job change: t2 on Job 100, linked to its new row)', moved.project_id === 'job-100' && Boolean(moved.tr_row_id)
    && Boolean(await rowOf(moved.tr_row_id)), moved);
  ok('(the stale tab\'s t2 has no link key)', !has(inTab(b, 't2'), 'tr_row_id'), inTab(b, 't2'));
  inTab(b, 't3').hours = '7';
  const sb = await save(b);
  const after = await ticketOf('turf', 't2');
  ok('a stale tab\'s save puts t2 back off the job: no link left to the new job\'s row', sb.status === 200 && after.project_id === ''
    && !after.tr_row_id && (await ticketOf('turf', 't3')).hours === '7', after);
  // The status and its stamps.
  await H.clean();
  await put('turf', [ticket('s2', { project_id: '' }), ticket('s3', { tr_number: 'TR-0002', project_id: '' })], { as: 'admin' });
  const sb2 = await oldTab('t_l3');
  const sa2 = await oldTab('admin');
  const s2 = inTab(sa2, 's2');
  s2.status = 'approved';
  s2.status_changed_at = '2026-12-02T10:00:00.000Z';
  s2.status_changed_by = NAMES.admin;
  await save(sa2);
  ok('(approved, stamped)', (await ticketOf('turf', 's2')).status_changed_by === NAMES.admin);
  inTab(sb2, 's3').hours = '8';
  await save(sb2);
  const s2after = await ticketOf('turf', 's2');
  ok('a stale tab\'s save puts s2 back to pending without the approval\'s stamps', s2after.status === 'pending'
    && !has(s2after, 'status_changed_by') && !has(s2after, 'status_changed_at'), s2after);
}

async function t35() {
  console.log('\nT35 two tabs adding at once: two numbers');
  await H.clean();
  await put('turf', ['A', 'B', 'C'].map((id, i) => ticket(id, { tr_number: `TR-000${i + 1}`, project_id: '' })), { as: 'admin' });
  const b = await oldTab('t_l2b');
  const a = await oldTab('t_l2');
  a.tickets.push(ticket('NA', { tr_number: 'TR-0004', project_id: '' }));
  await save(a);
  b.tickets.push(ticket('NB', { tr_number: 'TR-0004', project_id: '' }));
  const sb = await save(b);
  const nums = (await ticketsOf('turf')).map(t => t.tr_number);
  ok('both adds kept, the second given the next number', sb.status === 200 && same(nums, ['TR-0001', 'TR-0002', 'TR-0003', 'TR-0004', 'TR-0005'])
    && (await ticketOf('turf', 'NA')).tr_number === 'TR-0004' && (await ticketOf('turf', 'NB')).tr_number === 'TR-0005', nums);
  inTab(b, 'NB').notes = 'Again';
  await save(b);
  ok('the second tab saving again with its own number: NB keeps TR-0005', (await ticketOf('turf', 'NB')).tr_number === 'TR-0005'
    && (await ticketOf('turf', 'NB')).notes === 'Again', await ticketOf('turf', 'NB'));
  // A number a ticket deleted in the last 30 days had is not given again.
  const c = await oldTab('admin');
  c.tickets.splice(c.tickets.findIndex(t => t.id === 'NB'), 1);
  await save(c);
  const d = await oldTab('t_l2');
  d.tickets.push(ticket('ND', { tr_number: 'TR-0004', project_id: '' }));
  await save(d);
  ok('a third add over a clash skips the number deleted since (TR-0005): TR-0006', (await ticketOf('turf', 'ND')).tr_number === 'TR-0006',
    (await ticketsOf('turf')).map(t => [t.id, t.tr_number]));
}

async function t36() {
  console.log('\nT36 a whole save held past eight seconds by another write: 409 Busy');
  await H.clean();
  await put('turf', [ticket('A')], { as: 'admin' });
  const tab = await oldTab('admin');
  await q(`INSERT INTO blob_write_leases (key, holder, until) VALUES ($1, 'test-holder', NOW() + interval '60 seconds')
           ON CONFLICT (key) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until`, [H.blobKey('turf')]);
  inTab(tab, 'A').notes = 'Held';
  const s = await save(tab);
  await q('DELETE FROM blob_write_leases WHERE key = $1', [H.blobKey('turf')]);
  ok('409 Busy, nothing saved', s.status === 409 && s.body && s.body.error === H.E.BUSY.error && (await ticketOf('turf', 'A')).notes === '', s);
}

async function t37() {
  console.log('\nT37 an empty copy over a list another login added to while the save ran: 409, both kept');
  await H.clean();
  const ax = await op('turf', { op: 'add', ticket: { id: 'X', driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: '' } }, { as: 'admin' });
  const tab = await oldTab('admin');
  ok('(X added through the endpoint; the tab reads [X])', ax.statusCode === 200 && tab.tickets.length === 1, [ax.body, tab.tickets]);
  // A level 2 login's add, with a job (so a cost row), lands between the
  // whole save's first read and its write: the save reads the list again.
  let yAdd = null;
  LH._beforeWrite = async info => {
    if (info.mode !== 'whole' || info.attempt !== 0 || yAdd) return;
    yAdd = await op('turf', { op: 'add', ticket: { id: 'Y', driver: 'Driver B', truck_type: 'Lowboy 2', project_id: 'job-200', hours: '5' } }, { as: 't_l2' });
  };
  const del = await put('turf', [], { as: 'admin' });          // the tab deletes X, its one ticket: sends []
  LH._beforeWrite = null;
  const ids = (await ticketsOf('turf')).map(t => t.id);
  const y = await ticketOf('turf', 'Y');
  ok('(the add landed meanwhile, with its cost row)', Boolean(yAdd) && yAdd.statusCode === 200 && Boolean(y) && Boolean(await rowOf(y.tr_row_id)),
    yAdd && yAdd.body);
  ok('the save of [] over the two now stored: 409 "Refusing to wipe", as the PUT answers', del.statusCode === 409
    && del.body && del.body.error === 'Refusing to wipe trucking entries' && /Cannot replace 2 entries/.test(del.body.detail), [del.statusCode, del.body]);
  ok('both kept, neither tombstoned; Y\'s cost row and mirror row stand', same(ids, ['X', 'Y'])
    && !(await tombOf('trucking_ticket', 'fct_trucking:turf', 'X')) && !(await tombOf('trucking_ticket', 'fct_trucking:turf', 'Y'))
    && Boolean(await rowOf(y && y.tr_row_id)) && Boolean(await mirrorOf('Y')), ids);
  // ?force=1 still empties it, each ticket with its tombstone.
  const f = await put('turf', [], { as: 'admin', force: true });
  ok('with ?force=1: emptied, each with its tombstone', f.statusCode === 200 && (await ticketsOf('turf')).length === 0
    && Boolean(await tombOf('trucking_ticket', 'fct_trucking:turf', 'X')) && Boolean(await tombOf('trucking_ticket', 'fct_trucking:turf', 'Y')),
  [f.statusCode, f.body]);
  // One ticket stored at the write: the delete of the last ticket, as before.
  await H.clean();
  await op('turf', { op: 'add', ticket: { id: 'X', driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: '' } }, { as: 'admin' });
  const one = await put('turf', [], { as: 'admin' });
  ok('one ticket stored: the save of [] removes it (200)', one.statusCode === 200 && (await ticketsOf('turf')).length === 0, [one.statusCode, one.body]);
}

/** Runs `then` once, as the whole save's mirror sync (after its list write landed) is about to delete. */
function atMirrorSync(then) {
  let fired = false, inHook = false;
  H.state.sqlHook = async text => {
    if (fired || inHook || !/DELETE FROM trucking_entries/.test(String(text)) || !/NOT \(id = ANY/.test(String(text))) return;
    fired = inHook = true;
    try { await then(); } finally { inHook = false; }
  };
  return () => fired;
}

async function t38() {
  console.log('\nT38 a second old tab\'s save while an emptied list\'s mirror is synced');
  await H.clean();
  await op('turf', { op: 'add', ticket: { id: 'X', driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: '' } }, { as: 'admin' });
  const tabB = await oldTab('t_l3');
  inTab(tabB, 'X').notes = 'Edited in tab B';
  let sB = null;
  const fired = atMirrorSync(async () => { sB = await save(tabB); });
  const sA = await put('turf', [], { as: 'admin' });          // tab A deletes X, its one ticket
  H.state.sqlHook = null;
  const ids = (await ticketsOf('turf')).map(t => t.id);
  const rj = await rejectsOf('turf');
  ok('(tab A\'s [] landed; tab B saved while its mirror sync ran)', fired() && sA.statusCode === 200 && Boolean(sB) && sB.status === 200,
    [sA.statusCode, sB]);
  ok('X stays deleted: not in the list, its tombstone stands, GET has none', !ids.includes('X')
    && Boolean(await tombOf('trucking_ticket', 'fct_trucking:turf', 'X')) && (await get('turf', { as: 'admin' })).body.truckingEntries.length === 0, ids);
  ok('tab B\'s edit of it goes to the reject log as deleted', rj.some(r => r.record_id === 'X' && r.answer === 'deleted'), rj);
  ok('the mirror holds no X', !(await mirrorOf('X')));
}

async function t39() {
  console.log('\nT39 a save\'s removes leave the mirror rows of a later save that put the ticket back');
  await H.clean();
  await put('turf', [ticket('A', { project_id: '' })], { as: 'admin' });
  const one = await oldTab('t_l2');
  one.tickets.push(ticket('D', { tr_number: 'TR-0002', project_id: '' }));
  await save(one);
  const two = await oldTab('t_l2');                            // a second tab of the login, holding D
  one.tickets.splice(one.tickets.findIndex(t => t.id === 'D'), 1);
  // As the first tab's save (deleting D, its own add) cuts its removes'
  // mirror rows, the second tab's save of D lands and syncs its mirror.
  let fired = false, inHook = false, s2 = null;
  H.state.sqlHook = async text => {
    const t = String(text);
    if (fired || inHook || !/DELETE FROM trucking_entries/.test(t) || /NOT \(id = ANY/.test(t) || !/id = ANY/.test(t)) return;
    fired = inHook = true;
    try { inTab(two, 'D').notes = 'Kept by tab two'; s2 = await save(two); } finally { inHook = false; }
  };
  const s1 = await save(one);
  H.state.sqlHook = null;
  const d = await ticketOf('turf', 'D');
  ok('(the first tab\'s save removed D; the second tab\'s save of it landed after)', s1.status === 200 && fired && Boolean(s2) && s2.status === 200
    && Boolean(d) && d.notes === 'Kept by tab two', [s1, s2, await ticketsOf('turf')]);
  const g = await get('turf', { as: 'admin' });
  ok('D in the list has its mirror row (Daily Tracking\'s rates, Mathis and job_trucks read it)', Boolean(await mirrorOf('D')),
    { list: (await ticketsOf('turf')).map(t => t.id), get: g.body.truckingEntries.map(t => t.id) });
}

// ── A whole save's removes take their cost rows (T40-T48) ─────────────────
const T_KEY = 'fct_trucking:turf';
const rowTomb = (rowId, division = 'turf', co = CO) => tombOf('daily_row', division, rowId, co);
/** The row went as an op's remove takes it: gone, its tombstone via trucking-remove, no `_rid`, the ticket as `_of`. */
async function tookRow(rowId, ticketId, division = 'turf') {
  const t = await rowTomb(rowId, division);
  return !(await rowOf(rowId)) && Boolean(t) && t.via === 'trucking-remove' && Boolean(t.snapshot)
    && !has(t.snapshot, '_rid') && t.snapshot._of === ticketId;
}
/** The row stands, with no tombstone. */
const rowStands = async (rowId, co = CO) => Boolean(await rowOf(rowId, co)) && !(await rowTomb(rowId, 'turf', co));
/** A payroll entry for rows made payroll's (undone by its own clean-up). */
async function payrollEntry() {
  const [ts] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date)
                        VALUES ($1, $2, 'test.l2', 'daily', '2026-12-10') RETURNING id`, [CO, H.USER_IDS.t_l2]);
  return {
    id: ts.id,
    take: ids => q('UPDATE daily_tracking SET timesheet_entry_id = $2 WHERE row_id = ANY($1) AND company_code = $3', [ids, ts.id, CO]),
    done: async () => {
      await q('DELETE FROM daily_tracking WHERE timesheet_entry_id = $1', [ts.id]);
      await q('DELETE FROM timesheet_entries WHERE id = $1', [ts.id]);
    },
  };
}
/** PO-0001 on Job 100 with deliveries from rows (posted through the daily-row POST, as the page posts them). */
async function orderWith(rowIds) {
  await q(`DELETE FROM app_data WHERE key = $1`, [`${CO}:fct_purchase_orders:turf`]);
  const po = { id: 'po-1', po_number: 'PO-0001', project_id: 'job-100', cost_code: 'Trucking', sub_code: 'Haul', title: 'Test Stone',
    supplier: 'Supplier A', status: 'ordered', date_created: '2026-12-01', lines: [] };
  const made = await H.poSync.upsertPO(H.SQL, { companyCode: CO, division: 'turf', po, username: 'test.admin', userId: H.USER_IDS.admin, via: 'po-save' });
  const posts = [];
  for (const id of rowIds) {
    posts.push(await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-100', row: { id, date: '2026-12-01',
      job_class: 'Trucking', employee: 'Driver A', equipment: 'Tri-Axle 1', equip_unit_cost: '100', equip_hours: '5', material: 'Test Stone',
      supplier: 'Supplier A', po_num: 'PO-0001', units_purchased: '10', unit_cost: '5', material_cost: '50', quantity: '10' } }, { as: 'admin' }));
  }
  return { ok: Boolean(made && made.ok) && posts.every(p => p.statusCode === 200), posts };
}
const orderLines = async () => {
  const o = (await H.poSync.readPOBlob(H.SQL, `${CO}:fct_purchase_orders:turf`)).list.find(p => p.id === 'po-1');
  return (o && o.lines) || [];
};
const lineFor = async rowId => (await orderLines()).find(l => String(l.po_row_id) === String(rowId)) || null;
/** The page's own deleteTR, lifted from tracker.html into a tab. */
function withDeleteTR(kit) {
  kit.sandbox.renderTruckingTab = () => {};
  vm.runInContext(requireFn(H.TRACKER, 'deleteTR', 'tracker.html') + '\nthis.__deleteTR = deleteTR;', kit.sandbox);
  return id => kit.sandbox.__deleteTR(id);
}
/** console.error's lines while `fn` runs. */
async function errorsDuring(fn) {
  const lines = [];
  const was = console.error;
  console.error = (...a) => { lines.push(a.map(String).join(' ')); };
  try { return { out: await fn(), lines }; } finally { console.error = was; }
}
/** console.error's and console.warn's lines while `fn` runs. */
async function logsDuring(fn) {
  const lines = [];
  const was = [console.error, console.warn];
  console.error = console.warn = (...a) => { lines.push(a.map(String).join(' ')); };
  try { return { out: await fn(), lines }; } finally { [console.error, console.warn] = was; }
}
const TAKE_SQL = /AS x\(id text, row_id text, job text\)/;

async function t40() {
  console.log('\nT40 a ticket a whole save removes with its tombstone takes its cost row, at level 2 and up');
  // An old tab read [X]; X removed elsewhere since and another login added Y
  // (with its row) through the endpoint; the tab deletes X: it sends [].
  for (const [as, adder] of [['t_l2', 't_l2b'], ['admin', 't_l2']]) {
    await H.clean();
    await op('turf', { op: 'add', ticket: { id: 'X', driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: '' } }, { as: 'admin' });
    const tab = await get('turf', { as });
    const rx = await op('turf', { op: 'remove', id: 'X' }, { as: 'admin' });
    const ay = await op('turf', { op: 'add', ticket: { id: 'Y', driver: 'Driver B', truck_type: 'Lowboy 2', project_id: 'job-200', hours: '5' } }, { as: adder });
    const yRow = ay.body && ay.body.ticket ? ay.body.ticket.tr_row_id : null;
    ok(`(${as}: the tab read [X]; X removed and Y added on Job 200 with its row since)`, tab.body.truckingEntries.length === 1
      && rx.statusCode === 200 && ay.statusCode === 200 && Boolean(yRow) && Boolean(await rowOf(yRow)), [rx.body, ay.body]);
    const del = await put('turf', [], { as });
    const yt = await tombOf('trucking_ticket', T_KEY, 'Y');
    ok(`${as}: the save of [] removes Y with its whole-save tombstone (delete wins)`, del.statusCode === 200
      && (await ticketsOf('turf')).length === 0 && Boolean(yt) && yt.via === 'whole-save' && yt.snapshot.tr_row_id === yRow, [del.statusCode, del.body]);
    ok(`${as}: Y's cost row is gone from Job 200, its tombstone via trucking-remove with Y as _of and no _rid`, await tookRow(yRow, 'Y'),
      [await rowOf(yRow), await rowTomb(yRow)]);
    ok(`${as}: the row's tombstone names who saved`, (await rowTomb(yRow) || {}).deleted_by === H.PEOPLE[as][1], await rowTomb(yRow));
    ok(`${as}: the answer names the row under rowsDeleted; deleted names no row`, same(del.body.rowsDeleted, [yRow])
      && !(del.body.deleted || []).includes(yRow), del.body);
    ok(`${as}: Y has no mirror row; nothing else on Job 200`, !(await mirrorOf('Y')) && (await H.rowsOfJob('job-200')).length === 0);
  }
  // The delete of the last ticket at level 2: one stored, [] without ?force=1.
  await H.clean();
  await seedRow({ row_id: 'r-w', project_id: 'job-100' });
  await put('turf', [ticket('W', { tr_row_id: 'r-w' })], { as: 'admin' });
  const w = await put('turf', [], { as: 't_l2' });
  ok('level 2 deletes the last ticket: W and its row go', w.statusCode === 200 && !(await ticketOf('turf', 'W'))
    && await tookRow('r-w', 'W') && same(w.body.rowsDeleted, ['r-w']), [w.statusCode, w.body]);
  // A row the page made on its own job pick: its id a number.
  await H.clean();
  await put('turf', [ticket('N1', { project_id: '' })], { as: 'admin' });
  const pick = await oldTab('admin', { projects: { 'job-100': { id: 'job-100', dailyRows: [] } } });
  pick.change('N1', 'project_id', '', 'job-100');
  await pick.flush();
  const n1 = await ticketOf('turf', 'N1');
  const n1Row = n1 ? String(n1.tr_row_id) : null;
  ok('(the page\'s job pick links N1 to a row it made, its id a number)', Boolean(n1) && typeof n1.tr_row_id === 'number'
    && Boolean(await rowOf(n1Row)), n1);
  const sn = await put('turf', [], { as: 't_l2' });
  ok('a row the page made (its id a number) goes with its ticket', sn.statusCode === 200 && await tookRow(n1Row, 'N1')
    && same(sn.body.rowsDeleted, [n1Row]), [sn.body, n1Row]);
  // ?force=1 over four tickets: two rows payroll's (one by its id, one by its entry), one plain, one ticket with no job.
  // Level 2's flag is not taken (only level 3 and admin may empty the list); level 3's is.
  const pay = await payrollEntry();
  const seedFour = async () => {
    await H.clean();
    for (const id of ['r-f1', 'ts9001-f2', 'r-f3']) await seedRow({ row_id: id, project_id: 'job-100' });
    await pay.take(['ts9001-f2', 'r-f3']);
    await seedTickets('turf', [ticket('f1', { tr_row_id: 'r-f1' }), ticket('f2', { tr_number: 'TR-0002', tr_row_id: 'ts9001-f2' }),
      ticket('f3', { tr_number: 'TR-0003', tr_row_id: 'r-f3' }), ticket('f4', { tr_number: 'TR-0004', project_id: '' })]);
    return JSON.stringify(await ticketsOf('turf'));
  };
  try {
    const four = await seedFour();
    const l2 = await put('turf', [], { as: 't_l2', force: true });
    ok('level 2, ?force=1 over four tickets: 409 "Only a level 3 or admin login may empty the list."', l2.statusCode === 409
      && same(l2.body, FORCE_REFUSED), [l2.statusCode, l2.body]);
    ok('…all four kept as stored, no tombstone, every row stands', JSON.stringify(await ticketsOf('turf')) === four
      && (await Promise.all(['f1', 'f2', 'f3', 'f4'].map(id => tombOf('trucking_ticket', T_KEY, id)))).every(t => !t)
      && await rowStands('r-f1') && await rowStands('ts9001-f2') && await rowStands('r-f3'));
    await seedFour();
    const f = await put('turf', [], { as: 't_l3', force: true });
    ok('level 3, ?force=1 over four tickets: all removed, each with its tombstone; the plain row goes', f.statusCode === 200
      && (await ticketsOf('turf')).length === 0
      && (await Promise.all(['f1', 'f2', 'f3', 'f4'].map(id => tombOf('trucking_ticket', T_KEY, id)))).every(Boolean)
      && await tookRow('r-f1', 'f1') && same(f.body.rowsDeleted, ['r-f1']), [f.statusCode, f.body]);
    ok('…the payroll rows stay, with no tombstone', await rowStands('ts9001-f2') && await rowStands('r-f3'));
  } finally { await pay.done(); }
}

async function t41() {
  console.log('\nT41 below level 2 a whole save removes no ticket: one it leaves out is kept, with its row (guard); Kiewit and Mansio level 2 take the row');
  const tombsNone = async ids => (await Promise.all(ids.map(id => tombOf('trucking_ticket', T_KEY, id)))).every(t => !t);
  for (const as of ['t_l1', 't_sales']) {
    await H.clean();
    await seedRow({ row_id: 'r-a', project_id: 'job-100' });
    await put('turf', [ticket('A', { tr_row_id: 'r-a' })], { as: 'admin' });
    const onlyA = JSON.stringify(await ticketsOf('turf'));
    const one = await put('turf', [], { as });
    ok(`${as}: [] over one ticket: 200, the ticket kept as stored, its row stays, no tombstone, no rowsDeleted`, one.statusCode === 200
      && JSON.stringify(await ticketsOf('turf')) === onlyA && await rowStands('r-a') && await tombsNone(['A'])
      && !has(one.body, 'rowsDeleted'), [one.statusCode, one.body, await ticketsOf('turf')]);
    await H.clean();
    await seedRow({ row_id: 'r-b1', project_id: 'job-100' });
    await seedRow({ row_id: 'r-b2', project_id: 'job-100' });
    await put('turf', [ticket('B1', { tr_row_id: 'r-b1' }), ticket('B2', { tr_number: 'TR-0002', tr_row_id: 'r-b2' })], { as: 'admin' });
    const two = JSON.stringify(await ticketsOf('turf'));
    const all = await put('turf', [], { as, force: true });
    ok(`${as}: [] with ?force=1 over two: 409 "Only a level 3 or admin login may empty the list.", both kept, no tombstone, both rows stay`,
      all.statusCode === 409 && same(all.body, FORCE_REFUSED) && JSON.stringify(await ticketsOf('turf')) === two
      && await tombsNone(['B1', 'B2']) && await rowStands('r-b1') && await rowStands('r-b2'), [all.statusCode, all.body]);
    // Two left out at once (the list it read, less them): both kept, with their rows.
    await H.clean();
    for (const id of ['r-b1', 'r-b2', 'r-b3']) await seedRow({ row_id: id, project_id: 'job-100' });
    await put('turf', [ticket('B1', { tr_row_id: 'r-b1' }), ticket('B2', { tr_number: 'TR-0002', tr_row_id: 'r-b2' }),
      ticket('B3', { tr_number: 'TR-0003', tr_row_id: 'r-b3' })], { as: 'admin' });
    const three = JSON.stringify(await ticketsOf('turf'));
    const read = (await get('turf', { as })).body.truckingEntries;
    const less = await put('turf', read.filter(t => t.id === 'B3'), { as });
    ok(`${as}: a save that leaves out two of three: 200, all three kept as stored, no tombstone, every row stays, no rowsDeleted`,
      less.statusCode === 200 && JSON.stringify(await ticketsOf('turf')) === three && await tombsNone(['B1', 'B2'])
      && await rowStands('r-b1') && await rowStands('r-b2') && await rowStands('r-b3') && !has(less.body, 'rowsDeleted'),
      [less.statusCode, less.body, (await ticketsOf('turf')).map(t => t.id)]);
    // An edit sent with a ticket left out: the edit is taken, the ticket kept.
    const read2 = (await get('turf', { as })).body.truckingEntries;
    const edit = await put('turf', read2.filter(t => t.id !== 'B1').map(t => (t.id === 'B2' ? Object.assign({}, t, { notes: 'Edited' }) : t)), { as });
    ok(`${as}: an edit of B2 sent without B1: 200, the edit taken, B1 kept with its row`, edit.statusCode === 200
      && (await ticketOf('turf', 'B2') || {}).notes === 'Edited' && Boolean(await ticketOf('turf', 'B1')) && await tombsNone(['B1'])
      && await rowStands('r-b1') && same((await ticketsOf('turf')).map(t => t.id), ['B1', 'B2', 'B3']), [edit.statusCode, edit.body]);
    // The list emptied a save at a time, without the flag: one of six kept
    // (the list it read, less five), then []. The first removes none, so the
    // second is over six and refused.
    await H.clean();
    await put('turf', [1, 2, 3, 4, 5, 6].map(i => ticket('K' + i, { tr_number: 'TR-000' + i, project_id: '' })), { as: 'admin' });
    const six = JSON.stringify(await ticketsOf('turf'));
    const read6 = (await get('turf', { as })).body.truckingEntries;
    const keepOne = await put('turf', read6.filter(t => t.id === 'K1'), { as });
    const then = await put('turf', [], { as });
    ok(`${as}: one of six sent, then []: the first saves (200) and removes none, the second is refused (409); all six stored, no tombstone`,
      keepOne.statusCode === 200 && then.statusCode === 409 && /Cannot replace 6 entries/.test(then.body.detail)
      && JSON.stringify(await ticketsOf('turf')) === six && await tombsNone(['K2', 'K3', 'K4', 'K5', 'K6']),
      [keepOne.statusCode, then.statusCode, then.body, (await ticketsOf('turf')).map(t => t.id)]);
  }
  // Level 2 removes a ticket its save leaves out (its page's delete), and two
  // at once, each with its tombstone and its row.
  await H.clean();
  for (const id of ['r-c1', 'r-c2', 'r-c3']) await seedRow({ row_id: id, project_id: 'job-100' });
  await put('turf', [ticket('C1', { tr_row_id: 'r-c1' }), ticket('C2', { tr_number: 'TR-0002', tr_row_id: 'r-c2' }),
    ticket('C3', { tr_number: 'TR-0003', tr_row_id: 'r-c3' })], { as: 'admin' });
  const readL2 = (await get('turf', { as: 't_l2' })).body.truckingEntries;
  const l2 = await put('turf', readL2.filter(t => t.id === 'C3'), { as: 't_l2' });
  ok('t_l2: a save that leaves out two of three removes both, each with its tombstone and its row', l2.statusCode === 200
    && same((await ticketsOf('turf')).map(t => t.id), ['C3']) && !(await tombsNone(['C1'])) && !(await tombsNone(['C2']))
    && await tookRow('r-c1', 'C1') && await tookRow('r-c2', 'C2') && await rowStands('r-c3'), [l2.statusCode, l2.body]);
  for (const [division, as, job] of [['kiewit', 'k_l2', 'job-700'], ['mansio', 'm_l2', 'job-800']]) {
    await H.clean();
    await seedRow({ row_id: `r-${division}`, project_id: job, division });
    await put(division, [ticket('K', { project_id: job, tr_row_id: `r-${division}` })], { as: 'admin' });
    const k = await put(division, [], { as });
    ok(`${division} level 2: [] over its one ticket takes the ticket's row`, k.statusCode === 200 && (await ticketsOf(division)).length === 0
      && await tookRow(`r-${division}`, 'K', division) && same(k.body.rowsDeleted, [`r-${division}`]), [k.statusCode, k.body]);
  }
}

async function t42() {
  console.log('\nT42 a ticket removed with no tombstone keeps its row; a later copy brings it back linked (guard)');
  await H.clean();
  await op('turf', { op: 'add', ticket: { id: 'W', driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: '' } }, { as: 'admin' });
  const tab1 = await oldTab('t_l3');
  const tab2 = await oldTab('t_l3');
  await seedRow({ row_id: 'R-X', project_id: 'job-200' });
  tab1.tickets.push(ticket('X', { tr_number: 'TR-0009', project_id: 'job-200', tr_row_id: 'R-X' }));
  const s1 = await save(tab1);
  ok('(tab 1 adds X on Job 200, linked to R-X)', s1.status === 200 && (await ticketOf('turf', 'X') || {}).tr_row_id === 'R-X', s1);
  inTab(tab2, 'W').notes = 'Edited in tab 2';
  const s2 = await save(tab2);
  ok('tab 2 of the same login, read before X, saves an edit of W: X goes with no tombstone, R-X stays', s2.status === 200
    && !(await ticketOf('turf', 'X')) && !(await tombOf('trucking_ticket', T_KEY, 'X')) && await rowStands('R-X')
    && !has(s2.body, 'rowsDeleted'), [s2, await ticketsOf('turf')]);
  const s3 = await save(tab1);
  ok('tab 1\'s next save brings X back, still linked to R-X', s3.status === 200 && (await ticketOf('turf', 'X') || {}).tr_row_id === 'R-X'
    && await rowStands('R-X'), [s3, await ticketOf('turf', 'X')]);
}

async function t43() {
  console.log('\nT43 an op moving the ticket to a new row while the save runs: the save deletes neither row (guard)');
  await H.clean();
  await op('turf', { op: 'add', ticket: { id: 'W', driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: '' } }, { as: 'admin' });
  await op('turf', { op: 'add', ticket: { id: 'X', driver: 'Driver B', truck_type: 'Lowboy 2', project_id: 'job-100', hours: '5' } }, { as: 'admin' });
  const oldRow = (await ticketOf('turf', 'X')).tr_row_id;
  const tab = await oldTab('t_l2');
  tab.tickets.splice(tab.tickets.findIndex(t => t.id === 'X'), 1);
  let moved = null;
  LH._beforeWrite = async info => {
    if (info.mode !== 'whole' || info.attempt !== 0 || moved) return;
    moved = await op('turf', { op: 'set', id: 'X', fields: { project_id: 'job-200' } }, { as: 'admin' });
  };
  const s = await save(tab);
  LH._beforeWrite = null;
  const newRow = moved && moved.body && moved.body.ticket ? moved.body.ticket.tr_row_id : null;
  const oldTomb = await rowTomb(oldRow);
  ok('(the op moved X to Job 200 between the save\'s read and its write: a new row; the old one deleted by the job change)',
    Boolean(moved) && moved.statusCode === 200 && Boolean(newRow) && newRow !== oldRow && Boolean(oldTomb) && oldTomb.via === 'trucking-job-change',
    moved && moved.body);
  ok('the save went round: 200, X removed with no tombstone', s.status === 200 && !(await ticketOf('turf', 'X'))
    && !(await tombOf('trucking_ticket', T_KEY, 'X')), [s, await ticketsOf('turf')]);
  ok('the save deleted neither row: the new row stands, the old row\'s tombstone is still the job change\'s', await rowStands(newRow)
    && (await rowTomb(oldRow)).via === 'trucking-job-change' && !has((await rowTomb(oldRow)).snapshot, '_of') && !has(s.body, 'rowsDeleted'),
  [s.body, await rowTomb(oldRow)]);
}

async function t44() {
  console.log('\nT44 a save landing between the list write and the row delete; a delete that fails');
  await H.clean();
  await seedRow({ row_id: 'r-x', project_id: 'job-100' });
  await put('turf', [ticket('W', { project_id: '' }), ticket('X', { tr_number: 'TR-0002', tr_row_id: 'r-x' })], { as: 'admin' });
  const second = await oldTab('t_l2b');
  const first = await oldTab('t_l2');
  first.tickets.splice(first.tickets.findIndex(t => t.id === 'X'), 1);
  let fired = false, inHook = false, s2 = null;
  H.state.sqlHook = async text => {
    if (fired || inHook || !TAKE_SQL.test(String(text))) return;
    fired = inHook = true;
    try { inTab(second, 'W').notes = 'Saved in between'; s2 = await save(second); } finally { inHook = false; }
  };
  const s1 = await save(first);
  H.state.sqlHook = null;
  ok('(another tab, holding X, saved between the first save\'s list write and its row delete: X set aside)', fired && Boolean(s2)
    && s2.status === 200 && same(s2.body.deleted, ['X']) && (await ticketOf('turf', 'W')).notes === 'Saved in between', [s1, s2]);
  ok('the row still goes, as the first save\'s', s1.status === 200 && !(await ticketOf('turf', 'X')) && await tookRow('r-x', 'X')
    && same(s1.body.rowsDeleted, ['r-x']), [s1, await rowOf('r-x'), await rowTomb('r-x')]);
  // A delete that fails once is tried again.
  await H.clean();
  await seedRow({ row_id: 'r-e1', project_id: 'job-100' });
  await put('turf', [ticket('E1', { tr_row_id: 'r-e1' })], { as: 'admin' });
  let tries = 0;
  H.state.sqlHook = async text => { if (TAKE_SQL.test(String(text)) && ++tries === 1) throw new Error('test: the row delete fails once'); };
  const once = await errorsDuring(() => put('turf', [], { as: 'admin' }));
  H.state.sqlHook = null;
  ok('a row delete that fails once: tried again, the row goes; the failure logged', once.out.statusCode === 200 && tries === 2
    && await tookRow('r-e1', 'E1') && once.lines.some(l => /trying once more/.test(l)), [once.out.body, tries, once.lines]);
  // Twice: the save still lands, the row is left as before, logged.
  await H.clean();
  await seedRow({ row_id: 'r-e2', project_id: 'job-100' });
  await put('turf', [ticket('E2', { tr_row_id: 'r-e2' })], { as: 'admin' });
  tries = 0;
  H.state.sqlHook = async text => { if (TAKE_SQL.test(String(text))) { tries++; throw new Error('test: the row delete fails'); } };
  const twice = await errorsDuring(() => put('turf', [], { as: 'admin' }));
  H.state.sqlHook = null;
  ok('a row delete that fails twice: the save still lands (200, E2 removed with its tombstone), the row left as before (guard)',
    twice.out.statusCode === 200 && !(await ticketOf('turf', 'E2')) && Boolean(await tombOf('trucking_ticket', T_KEY, 'E2'))
    && await rowStands('r-e2') && !has(twice.out.body, 'rowsDeleted'), [twice.out.statusCode, twice.out.body]);
  ok('…tried twice, then logged as left', tries === 2 && twice.lines.some(l => /left as they are/.test(l)), [tries, twice.lines]);
}

async function t45() {
  console.log('\nT45 after the delete: an inventory entry lets go of the row; the order loses its delivery once');
  await H.clean();
  const invKey = `${CO}:fct_inventory`;
  await seedRow({ row_id: 'r-s', project_id: 'job-100' });
  await put('turf', [ticket('S', { tr_row_id: 'r-s' })], { as: 'admin' });
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
  [invKey, JSON.stringify([{ id: 'I1', inv_number: 'INV-0001', project_id: 'job-100', inv_row_id: 'r-s' },
    { id: 'I2', inv_number: 'INV-0002', project_id: 'job-100', inv_row_id: 'r-other' }])]);
  const s = await put('turf', [], { as: 't_l2' });
  const inv = (await q('SELECT value FROM app_data WHERE key = $1', [invKey]))[0].value;
  ok('a ticket\'s row an inventory entry also links: the row goes, the entry lets go of it, the other entry keeps its link',
    s.statusCode === 200 && await tookRow('r-s', 'S') && inv[0].inv_row_id === null && inv[1].inv_row_id === 'r-other', [s.body, inv]);
  await q('DELETE FROM app_data WHERE key = $1', [invKey]);
  // A row naming PO-0001: its delivery leaves the order; the order's other delivery stays.
  await H.clean();
  const made = await orderWith(['r-po', 'r-po2']);
  ok('(PO-0001 counts the deliveries of r-po and r-po2)', made.ok && Boolean(await lineFor('r-po')) && Boolean(await lineFor('r-po2')),
    [made, await orderLines()]);
  await seedTickets('turf', [ticket('P', { tr_row_id: 'r-po' })]);
  const p = await put('turf', [], { as: 't_l2' });
  ok('the whole save takes r-po: its delivery leaves PO-0001; r-po2\'s stays', p.statusCode === 200 && await tookRow('r-po', 'P')
    && !(await lineFor('r-po')) && Boolean(await lineFor('r-po2')), [p.body, await orderLines()]);
  const lines = JSON.stringify(await orderLines());
  const late = await rows('DELETE', '/api/daily-rows?division=turf&id=r-po', null, { as: 't_l2' });
  ok('the page\'s own delete of r-po after it: 200, the order as it was, no second tombstone', late.statusCode === 200
    && JSON.stringify(await orderLines()) === lines && (await rowTomb('r-po')).via === 'trucking-remove', [late.body, await orderLines()]);
}

async function t46() {
  console.log('\nT46 the page\'s own delete (deleteTR), in either arrival order');
  for (const [order, first, via] of [['lifo', 'the whole save', 'trucking-remove'], ['fifo', 'the row\'s DELETE', 'daily-delete']]) {
    await H.clean();
    const made = await orderWith(['r-pg', 'r-pg2']);
    await put('turf', [ticket('A', { project_id: '' }), ticket('G', { tr_number: 'TR-0002', tr_row_id: 'r-pg' })], { as: 'admin' });
    const tab = await oldTab('t_l2', { projects: { 'job-100': { id: 'job-100', dailyRows: [await H.frontRow('r-pg')] } } });
    const deleteTR = withDeleteTR(tab);
    deleteTR('G');
    const logged = await logsDuring(() => tab.flush(order));
    const sent = tab.sent.map(x => `${x.method} ${x.status}`);
    const tombs = await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = 'r-pg'`, [CO]);
    ok(`${first} first: both requests 200, no error on the page`, made.ok && tab.sent.length === 2 && tab.sent.every(x => x.status === 200)
      && tab.errors.length === 0 && tab.sent[0].method === (order === 'lifo' ? 'PUT' : 'DELETE'), [sent, tab.errors]);
    ok(`${first} first: G gone with its tombstone, its row gone with one tombstone via ${via}`, !(await ticketOf('turf', 'G'))
      && Boolean(await tombOf('trucking_ticket', T_KEY, 'G')) && !(await rowOf('r-pg')) && tombs.length === 1 && tombs[0].via === via, tombs);
    ok(`${first} first: the order loses r-pg's delivery, keeps r-pg2's`, !(await lineFor('r-pg')) && Boolean(await lineFor('r-pg2')),
      await orderLines());
    // The page takes on the order from the DELETE's answer (drDelete's _drAdoptPO): it names PO-0001 as it now stands.
    const delAnswer = (tab.sent.find(x => x.method === 'DELETE') || {}).body || {};
    const told = delAnswer.po && Array.isArray(delAnswer.po.orders) ? delAnswer.po.orders.find(o => o && o.id === 'po-1') : null;
    ok(`${first} first: the DELETE's answer carries PO-0001 without r-pg's delivery, with r-pg2's, and its version`, Boolean(told)
      && !told.lines.some(l => String(l.po_row_id) === 'r-pg') && told.lines.some(l => String(l.po_row_id) === 'r-pg2')
      && typeof delAnswer.po.updatedAt === 'string' && delAnswer.po.updatedAt !== '', delAnswer);
    ok(`${first} first: nothing logged as a row left behind`, !logged.lines.some(l => /cost rows (left|not taken)/.test(l)), logged.lines);
  }
  // The row's DELETE landing between the whole save's list write and its row delete: the row is gone, not left behind.
  await H.clean();
  await seedRow({ row_id: 'r-mid', project_id: 'job-100' });
  await put('turf', [ticket('A', { project_id: '' }), ticket('M', { tr_number: 'TR-0002', tr_row_id: 'r-mid' })], { as: 'admin' });
  const tab = await oldTab('t_l2');
  tab.tickets.splice(tab.tickets.findIndex(t => t.id === 'M'), 1);
  let between = null;
  H.state.sqlHook = async text => {
    if (between || !TAKE_SQL.test(String(text))) return;
    between = await rows('DELETE', '/api/daily-rows?division=turf&id=r-mid', null, { as: 't_l2' });
  };
  const mid = await logsDuring(() => save(tab));
  H.state.sqlHook = null;
  const midTombs = await q(`SELECT via FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = 'r-mid'`, [CO]);
  ok('the row\'s DELETE between the save\'s list write and its row delete: both 200, one tombstone (the DELETE\'s)', Boolean(between)
    && between.statusCode === 200 && mid.out.status === 200 && !(await rowOf('r-mid')) && midTombs.length === 1 && midTombs[0].via === 'daily-delete',
  [between && between.body, mid.out, midTombs]);
  ok('…and nothing logged as a row left behind', !mid.lines.some(l => /cost rows (left|not taken)/.test(l)), mid.lines);
}

async function t47() {
  console.log('\nT47 an older tab holding the removed ticket; neither the ticket nor its row comes back alone');
  await H.clean();
  await seedRow({ row_id: 'r-o', project_id: 'job-100' });
  await put('turf', [ticket('A', { project_id: '' }), ticket('O', { tr_number: 'TR-0002', tr_row_id: 'r-o' })], { as: 'admin' });
  const older = await oldTab('t_l2b');
  const tab = await oldTab('t_l2');
  tab.tickets.splice(tab.tickets.findIndex(t => t.id === 'O'), 1);
  const s = await save(tab);
  ok('(a tab deletes O: O and its row go)', s.status === 200 && await tookRow('r-o', 'O'), s);
  inTab(older, 'A').notes = 'From the older tab';
  const so = await save(older);
  ok('an older tab holding O unchanged saves: 200, O stays deleted and named in deleted, nothing logged, its row stays gone',
    so.status === 200 && !(await ticketOf('turf', 'O')) && same(so.body.deleted, ['O']) && (await rejectsOf('turf')).length === 0
    && !has(so.body, 'rowsDeleted') && !(await rowOf('r-o')) && (await ticketOf('turf', 'A')).notes === 'From the older tab',
  [so, await rejectsOf('turf')]);
  const back = await op('turf', { op: 'restore', id: 'O', of: newRid() }, { as: 't_l2' });
  const rowBack = await rows('POST', '/api/daily-rows?division=turf&action=restore', { rid: newRid(), id: 'r-o', of: newRid() }, { as: 't_l2' });
  ok('neither comes back alone: the ticket\'s Undo and the row\'s Undo both refused, nothing written', back.statusCode === 409
    && rowBack.statusCode === 409 && !(await ticketOf('turf', 'O')) && !(await rowOf('r-o')), [back.body, rowBack.statusCode, rowBack.body]);
  const add = await op('turf', { op: 'add', ticket: { id: 'N', driver: 'Driver A', project_id: '' } }, { as: 't_l2' });
  ok('the next add is TR-0003: O\'s number is not given again', add.statusCode === 200 && add.body.ticket.tr_number === 'TR-0003', add.body);
  const late = await rows('PUT', '/api/daily-rows?division=turf&id=r-o', { projectId: 'job-100', row: { id: 'r-o', date: '2026-12-01',
    job_class: 'Trucking', employee: 'Driver A', equipment: 'Tri-Axle 1', equip_hours: '6' } }, { as: 't_l2' });
  ok('a Daily Tracking tab\'s later save of r-o is told it was removed, as for any deleted row; nothing comes back', late.statusCode === 409
    && late.body && late.body.error === 'This cost row was removed' && !(await rowOf('r-o')), [late.statusCode, late.body]);
}

async function t48() {
  console.log('\nT48 scope: only a removed ticket\'s own row (guards)');
  await H.clean();
  {
    await seedRow({ row_id: 'r-b', project_id: 'job-100' }, H.CO2);             // Company B's row
    await seedRow({ row_id: 'r-j2', project_id: 'job-200' });                    // on another job than its ticket's
    await seedRow({ row_id: 'r-pv', project_id: 'job-500', division: 'paving' }); // another division's
    await seedRow({ row_id: 'r-both', project_id: 'job-100' });                  // linked by a removed and a kept ticket
    await seedRow({ row_id: 'ts9002-x', project_id: 'job-100' });                // a payroll row's id, its entry lost
    await seedRow({ row_id: 'r-dead', project_id: 'job-100' });                  // back on the job, but tombstoned
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
             VALUES ($1, 'daily_row', 'turf', 'r-dead', 'turf', 'deleted', '{}'::jsonb, 'test.admin', 'daily-delete')`, [CO]);
    await seedRow({ row_id: 'r-keep', project_id: 'job-100' });                  // a kept ticket's
    await seedRow({ row_id: 'r-mine', project_id: 'job-100' });                  // a removed ticket's own
    // Stored as a save under the merge leaves it (each ticket stamped with that write, _l), so the tab's copy dates its read.
    const v = ago(HOUR);
    await seedTickets('turf', [
      ticket('s1', { tr_row_id: 'r-b' }), ticket('s2', { tr_number: 'TR-0002', tr_row_id: 'r-j2' }),
      ticket('s3', { tr_number: 'TR-0003', project_id: 'job-500', tr_row_id: 'r-pv' }), ticket('s4', { tr_number: 'TR-0004', tr_row_id: 'r-both' }),
      ticket('s5', { tr_number: 'TR-0005', tr_row_id: 'r-both' }), ticket('s6', { tr_number: 'TR-0006', tr_row_id: 'ts9002-x' }),
      ticket('s7', { tr_number: 'TR-0007', tr_row_id: 'r-dead' }), ticket('s8', { tr_number: 'TR-0008', tr_row_id: 'r-keep' }),
      ticket('s9', { tr_number: 'TR-0009', tr_row_id: 'r-mine' }),
    ].map(t => Object.assign(t, { _l: v })));
    const tab = await oldTab('admin');
    tab.tickets = tab.tickets.filter(t => ['s5', 's8'].includes(t.id));
    const s = await save(tab);
    ok('(the tab keeps s5 and s8 and deletes the rest: each removed with its tombstone)', s.status === 200
      && same((await ticketsOf('turf')).map(t => t.id), ['s5', 's8']) && Boolean(await tombOf('trucking_ticket', T_KEY, 's1'))
      && Boolean(await tombOf('trucking_ticket', T_KEY, 's9')), [s, (await ticketsOf('turf')).map(t => t.id)]);
    ok('only s9\'s own row goes', await tookRow('r-mine', 's9') && same(s.body.rowsDeleted, ['r-mine']), s.body);
    ok('Company B\'s row with that id, a row on another job, another division\'s, and a row a kept ticket links: untouched',
      await rowStands('r-b', H.CO2) && await rowStands('r-j2') && Boolean(await rowOf('r-pv')) && !(await rowTomb('r-pv', 'paving'))
      && await rowStands('r-both') && await rowStands('r-keep'));
    ok('a payroll row\'s id, and a row already tombstoned: untouched (the tombstone still the Daily delete\'s)', await rowStands('ts9002-x')
      && Boolean(await rowOf('r-dead')) && (await rowTomb('r-dead')).via === 'daily-delete');
    ok('…and Company B\'s row with that id, and another division\'s, get no tombstone of Company A\'s', !(await rowTomb('r-b'))
      && !(await rowTomb('r-pv')));
  }
}

async function t49() {
  console.log('\nT49 a copy that dates its read nowhere (a tab whose read of the list failed) leaves the rows; an emptied list takes them');
  for (const [division, as, job] of [['turf', 't_l2', 'job-100'], ['kiewit', 'k_l2', 'job-700']]) {
    await H.clean();
    const rowId = `r-l1-${division}`;
    await seedRow({ row_id: rowId, project_id: job, division });
    // A ticket stored before the stamps (no _c, _a, _t or _l), linked to its row.
    await seedTickets(division, [ticket('L1', { project_id: job, tr_row_id: rowId })]);
    // The tab's read of the list failed: it shows none, and its first add sends [N], with no stamp of any read.
    const s = await put(division, [ticket('N', { tr_number: 'TR-0002', project_id: '' })], { as });
    ok(`(${division}: the add lands; L1 is taken off the list with its tombstone, as before this change)`, s.statusCode === 200
      && Boolean(await ticketOf(division, 'N')) && !(await ticketOf(division, 'L1'))
      && Boolean(await tombOf('trucking_ticket', `fct_trucking:${division}`, 'L1')), [s.statusCode, s.body]);
    ok(`${division} level 2: L1's cost row stays on its job, with no tombstone, and the answer names no row`, Boolean(await rowOf(rowId))
      && !(await rowTomb(rowId, division)) && !has(s.body, 'rowsDeleted'), [s.body, await rowTomb(rowId, division)]);
  }
  // An emptied list dates no read either: the delete of the last ticket wins, and takes its row.
  await H.clean();
  await seedRow({ row_id: 'r-l2', project_id: 'job-100' });
  await seedTickets('turf', [ticket('L2', { tr_row_id: 'r-l2' })]);
  const e = await put('turf', [], { as: 't_l2' });
  ok('an emptied list over a ticket stored before the stamps: the ticket and its row go', e.statusCode === 200
    && !(await ticketOf('turf', 'L2')) && await tookRow('r-l2', 'L2') && same(e.body.rowsDeleted, ['r-l2']), [e.statusCode, e.body]);
}

async function t50() {
  console.log('\nT50 the row delete ran but its answer was lost: the try again counts the row, and the steps after it run');
  await H.clean();
  const invKey = `${CO}:fct_inventory`;
  const made = await orderWith(['r-la', 'r-lb']);
  await seedTickets('turf', [ticket('P', { tr_row_id: 'r-la' })]);
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
  [invKey, JSON.stringify([{ id: 'I1', inv_number: 'INV-0001', project_id: 'job-100', inv_row_id: 'r-la' },
    { id: 'I2', inv_number: 'INV-0002', project_id: 'job-100', inv_row_id: 'r-lb' }])]);
  ok('(PO-0001 counts the deliveries of r-la and r-lb; P and I1 link r-la)', made.ok && Boolean(await lineFor('r-la')) && Boolean(await lineFor('r-lb')),
    [made, await orderLines()]);
  // The statement runs, and then the connection drops before its answer comes back.
  let tries = 0;
  H.state.sqlHook = async (text, values) => {
    if (!TAKE_SQL.test(String(text)) || ++tries !== 1) return;
    await H.pool.query(text, values);
    throw new Error('test: the connection dropped after the statement ran');
  };
  const run = await logsDuring(() => put('turf', [], { as: 't_l2' }));
  H.state.sqlHook = null;
  const inv = (await q('SELECT value FROM app_data WHERE key = $1', [invKey]))[0].value;
  ok('(the first try ran and its answer was lost; tried again)', tries === 2 && run.lines.some(l => /trying once more/.test(l)), [tries, run.lines]);
  ok('200: P removed, r-la gone with one tombstone via trucking-remove, and the answer names it under rowsDeleted', run.out.statusCode === 200
    && !(await ticketOf('turf', 'P')) && await tookRow('r-la', 'P') && same(run.out.body.rowsDeleted, ['r-la']), [run.out.statusCode, run.out.body]);
  ok('the inventory entry lets go of r-la; the other keeps r-lb', inv[0].inv_row_id === null && inv[1].inv_row_id === 'r-lb', inv);
  ok('PO-0001 loses r-la\'s delivery and keeps r-lb\'s', !(await lineFor('r-la')) && Boolean(await lineFor('r-lb')), await orderLines());
  ok('nothing logged as a row left behind', !run.lines.some(l => /cost rows (left|not taken)/.test(l)), run.lines);
  await q('DELETE FROM app_data WHERE key = $1', [invKey]);
}

async function t51() {
  console.log('\nT51 a removed ticket\'s row posted after the save took the ticket: it never lands on the job');
  await H.clean();
  // Another tab picked Job 100 on its new ticket Y: its save of Y landed, linked to the row it made; that row's post is still on its way.
  const b = await put('turf', [ticket('Y', { tr_row_id: 'r-late' })], { as: 't_l2b' });
  ok('(Y stored, linked to r-late, a row not stored yet)', b.statusCode === 200 && (await ticketOf('turf', 'Y') || {}).tr_row_id === 'r-late'
    && !(await rowOf('r-late')), [b.statusCode, b.body]);
  const [{ v }] = await q(`SELECT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v`);
  // An old tab that never saw Y deletes its own last ticket: it sends [] (the delete wins, Y goes with its tombstone).
  const a = await logsDuring(() => put('turf', [], { as: 't_l2' }));
  const t = await rowTomb('r-late');
  ok('the save of []: 200, Y removed with its tombstone; no row deleted, so none named', a.out.statusCode === 200 && !(await ticketOf('turf', 'Y'))
    && Boolean(await tombOf('trucking_ticket', T_KEY, 'Y')) && !has(a.out.body, 'rowsDeleted'), [a.out.statusCode, a.out.body]);
  ok('r-late is marked removed (via trucking-remove, Y as _of, its job, no _rid), and logged as not stored yet', Boolean(t) && t.via === 'trucking-remove'
    && t.snapshot._of === 'Y' && t.snapshot.project_id === 'job-100' && t.snapshot._unstored === true && !has(t.snapshot, '_rid')
    && a.lines.some(l => /not stored yet/.test(l) && /r-late \(Y\)/.test(l)), [t, a.lines]);
  // The other tab's post of the row lands now.
  const post = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-100', row: { id: 'r-late', date: '2026-12-01',
    job_class: 'Trucking', employee: 'Driver A', equipment: 'Tri-Axle 1', equip_unit_cost: '100', equip_hours: '5' } }, { as: 't_l2b' });
  ok('its post is skipped, as a post of any deleted row is: nothing on Job 100', post.statusCode === 200 && post.body.inserted === 0
    && same(post.body.removedIds, ['r-late']) && !(await rowOf('r-late')) && (await H.rowsOfJob('job-100')).length === 0, post.body);
  const feed = await rows('GET', `/api/daily-rows?division=turf&changedSince=${encodeURIComponent(v)}&projectId=job-100`, null, { as: 't_l2b' });
  ok('the job\'s feed names r-late as gone, so a page holding it drops it without a reload', feed.statusCode === 200
    && (feed.body.gone || []).includes('r-late'), feed.body);
  const late = await rows('PUT', '/api/daily-rows?division=turf&id=r-late', { projectId: 'job-100', row: { id: 'r-late', date: '2026-12-01',
    job_class: 'Trucking', employee: 'Driver A', equipment: 'Tri-Axle 1', equip_hours: '6' } }, { as: 't_l2b' });
  ok('a later save of r-late is told it was removed; nothing comes back', late.statusCode === 409
    && late.body.error === 'This cost row was removed' && !(await rowOf('r-late')), [late.statusCode, late.body]);
  // A link to a row on another company's or division's books is no row of this job's: nothing marked (T48 has those).
}

async function t52() {
  console.log('\nT52 the take checked: a raised line, the job\'s feed, a login\'s level per division, a save that goes round, who');
  // A delivery typed on the order (its own row): the take detaches the line, as the Daily Tracking delete does.
  await H.clean();
  const POKEY = `${CO}:fct_purchase_orders:turf`;
  const lineById = async lid => (((await H.poSync.readPOBlob(H.SQL, POKEY)).list.find(p => p.id === 'po-1') || {}).lines || []).find(l => l.id === lid) || null;
  await q('DELETE FROM app_data WHERE key = $1', [POKEY]);
  const made = await H.poSync.upsertPO(H.SQL, { companyCode: CO, division: 'turf', po: { id: 'po-1', po_number: 'PO-0001', project_id: 'job-100',
    cost_code: 'Trucking', sub_code: 'Haul', title: 'Test Stone', supplier: 'Supplier A', status: 'ordered', date_created: '2026-12-01', lines: [
      { id: 'l-a', date: '2026-12-01', qty: '10', unit_cost: '5' }, { id: 'l-b', date: '2026-12-02', qty: '10', unit_cost: '5' }] },
  username: 'test.admin', userId: H.USER_IDS.admin, via: 'po-save' });
  const ra = (await lineById('l-a') || {}).po_row_id, rb = (await lineById('l-b') || {}).po_row_id;
  ok('(PO-0001 has the raised lines l-a and l-b, each with its own row on Job 100)', Boolean(made && made.ok) && Boolean(ra) && Boolean(rb)
    && Boolean(await rowOf(ra)) && Boolean(await rowOf(rb)), [made, ra, rb]);
  await seedTickets('turf', [ticket('A', { tr_row_id: ra })]);
  const sa = await put('turf', [], { as: 't_l2' });
  const la = await lineById('l-a'), lb = await lineById('l-b');
  ok('the whole save takes l-a\'s row; l-a stays on the order, detached (its delivery still happened); l-b keeps its row',
    sa.statusCode === 200 && await tookRow(ra, 'A') && Boolean(la) && !la.po_row_id && Boolean(lb) && String(lb.po_row_id) === String(rb),
    [sa.body, la, lb]);
  // The job's own change feed (pages kept open for days) learns the row is gone; the tombstone keeps the row's job and codes.
  await H.clean();
  await seedRow({ row_id: 'r-f', project_id: 'job-100', cost_code: 'Trucking', sub_code: 'Haul' });
  await seedTickets('turf', [ticket('F', { tr_row_id: 'r-f' })]);
  const [{ v }] = await q(`SELECT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v`);
  const sf = await put('turf', [], { as: 't_l2' });
  const feed = await rows('GET', `/api/daily-rows?division=turf&changedSince=${encodeURIComponent(v)}&projectId=job-100`, null, { as: 't_l2' });
  const tf = await rowTomb('r-f');
  ok('the job\'s feed names r-f as gone', sf.statusCode === 200 && feed.statusCode === 200 && (feed.body.gone || []).includes('r-f'), feed.body);
  ok('…its tombstone keeps the row as it was (job, cost code, sub code)', Boolean(tf) && tf.snapshot.project_id === 'job-100'
    && tf.snapshot.cost_code === 'Trucking' && tf.snapshot.sub_code === 'Haul', tf && tf.snapshot);
  // A login at level 2 in Turf and level 1 in Kiewit: its Kiewit save removes nothing, its Turf save takes the row.
  await H.clean();
  const jwt = require('jsonwebtoken');
  const roles = { turf: 'level2', kiewit: 'level1' };
  const [u] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ('test.mixed', $1, 'x', 'level1', $2)
                       ON CONFLICT DO NOTHING RETURNING id`, [CO, JSON.stringify(roles)]);
  const uid = u ? u.id : (await q(`SELECT id FROM users WHERE username = 'test.mixed'`))[0].id;
  H.TOKENS.t_mixed = jwt.sign({ userId: uid, username: 'test.mixed', name: 'Name of test.mixed', companyCode: CO, role: 'level1', divisionRoles: roles },
    process.env.JWT_SECRET);
  await seedRow({ row_id: 'r-k', project_id: 'job-700', division: 'kiewit' });
  await seedRow({ row_id: 'r-t', project_id: 'job-100' });
  await seedTickets('kiewit', [ticket('K', { project_id: 'job-700', tr_row_id: 'r-k' })]);
  await seedTickets('turf', [ticket('T', { tr_row_id: 'r-t' })]);
  const sk = await put('kiewit', [], { as: 't_mixed' });
  ok('level 1 in Kiewit: [] keeps K (no remove below level 2); its row stays, with no tombstone, no rowsDeleted', sk.statusCode === 200
    && Boolean(await ticketOf('kiewit', 'K')) && !(await tombOf('trucking_ticket', 'fct_trucking:kiewit', 'K'))
    && Boolean(await rowOf('r-k')) && !(await rowTomb('r-k', 'kiewit')) && !has(sk.body, 'rowsDeleted'), [sk.statusCode, sk.body]);
  const st = await put('turf', [], { as: 't_mixed' });
  ok('level 2 in Turf: [] takes T\'s row', st.statusCode === 200 && await tookRow('r-t', 'T') && same(st.body.rowsDeleted, ['r-t']), [st.statusCode, st.body]);
  await q(`DELETE FROM users WHERE username = 'test.mixed'`);
  // A save that goes round with other removals: an edit of X lands between its read and its write, so the second
  // try removes X with no tombstone (the copy never saw that edit), and X's row stays.
  await H.clean();
  await op('turf', { op: 'add', ticket: { id: 'W', driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: '' } }, { as: 'admin' });
  await op('turf', { op: 'add', ticket: { id: 'X', driver: 'Driver B', truck_type: 'Lowboy 2', project_id: 'job-100', hours: '5' } }, { as: 'admin' });
  const xRow = (await ticketOf('turf', 'X')).tr_row_id;
  const tab = await oldTab('t_l2');
  tab.tickets.splice(tab.tickets.findIndex(t => t.id === 'X'), 1);
  let edited = null;
  LH._beforeWrite = async info => {
    if (info.mode !== 'whole' || info.attempt !== 0 || edited) return;
    edited = await op('turf', { op: 'set', id: 'X', fields: { hours: '7' } }, { as: 'admin' });
  };
  const sx = await save(tab);
  LH._beforeWrite = null;
  ok('(the edit landed between the save\'s read and its write; the save went round: X removed with no tombstone)', Boolean(edited)
    && edited.statusCode === 200 && sx.status === 200 && !(await ticketOf('turf', 'X')) && !(await tombOf('trucking_ticket', T_KEY, 'X')),
  [edited && edited.body, sx]);
  ok('X\'s row stays on Job 100, with no tombstone; no rowsDeleted', await rowStands(xRow) && !has(sx.body, 'rowsDeleted'), [sx.body, await rowTomb(xRow)]);
}

async function t53() {
  console.log('\nT53 the take\'s order step failed; a tab\'s one-call delete of the taken row takes the delivery off, and answers with the order');
  const remove = (id, as = 't_l2') => rows('POST', '/api/daily-rows?division=turf&action=remove', { rid: newRid(), id }, { as });
  const tombsOf = async id => q(`SELECT via FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = $2`, [CO, id]);
  const told = (body, rowId) => {
    const o = body && body.po && Array.isArray(body.po.orders) ? body.po.orders.find(x => x && x.id === 'po-1') : null;
    return o ? (o.lines || []).filter(l => String(l.po_row_id) === rowId).length : -1;
  };
  // The take's order step fails (a database error, stood in for): the row goes, its delivery stays on PO-0001.
  const failedTake = async (rowId, ticketId) => {
    await H.clean();
    const made = await orderWith([rowId, rowId + '-2']);
    await seedTickets('turf', [ticket(ticketId, { tr_row_id: rowId })]);
    const orig = H.poSync.syncRowsToOrders;
    H.poSync.syncRowsToOrders = async () => { throw new Error('test: the order step fails'); };
    let s;
    try { s = await errorsDuring(() => put('turf', [], { as: 't_l2' })); } finally { H.poSync.syncRowsToOrders = orig; }
    return { made, s };
  };
  const { made, s } = await failedTake('r-fx', 'FX');
  ok('(the whole save took r-fx, its order step failed and was logged: PO-0001 still counts r-fx\'s delivery)', made.ok
    && s.out.statusCode === 200 && await tookRow('r-fx', 'FX') && same(s.out.body.rowsDeleted, ['r-fx'])
    && s.lines.some(l => /could not carry a removed ticket's row to its order/.test(l)) && Boolean(await lineFor('r-fx')) && Boolean(await lineFor('r-fx-2')),
  [s.out.statusCode, s.out.body, s.lines, await orderLines()]);
  const rm = await remove('r-fx');
  ok('the ✕ on r-fx (one call): 200 alreadyGone, as before', rm.statusCode === 200 && rm.body.ok === true && rm.body.status === 'alreadyGone'
    && rm.body.id === 'r-fx', [rm.statusCode, rm.body]);
  ok('…r-fx\'s delivery leaves PO-0001 now, as the row\'s DELETE ?id takes it off; r-fx-2\'s stays', !(await lineFor('r-fx'))
    && Boolean(await lineFor('r-fx-2')), await orderLines());
  ok('…the answer carries PO-0001 as it now stands (without r-fx\'s delivery, with r-fx-2\'s) and its version, for the page to take on',
    told(rm.body, 'r-fx') === 0 && told(rm.body, 'r-fx-2') === 1 && typeof rm.body.po.updatedAt === 'string' && rm.body.po.updatedAt !== '', rm.body);
  const tb = await tombsOf('r-fx');
  ok('…one tombstone, still the take\'s (via trucking-remove): none added, no receipt of a delete', tb.length === 1 && tb[0].via === 'trucking-remove', tb);
  // The DELETE ?id path, for the same case, does the same (the page's deleteTR and older pages send it).
  const { s: s2 } = await failedTake('r-fy', 'FY');
  ok('(r-fy taken, its delivery left on PO-0001)', s2.out.statusCode === 200 && await tookRow('r-fy', 'FY') && Boolean(await lineFor('r-fy')), await orderLines());
  const del = await rows('DELETE', '/api/daily-rows?division=turf&id=r-fy', null, { as: 't_l2' });
  ok('the row\'s DELETE ?id answers the same way (200, the order without the delivery)', del.statusCode === 200 && told(del.body, 'r-fy') === 0
    && !(await lineFor('r-fy')), [del.body, await orderLines()]);
  // The order step fails again at the ✕: still 200 alreadyGone, the order as it stands (its delivery still on it), as the
  // server holds it, so the page shows what is stored; sent again later, the delivery goes.
  await failedTake('r-fz', 'FZ');
  const orig = H.poSync.syncRowsToOrders;
  H.poSync.syncRowsToOrders = async () => { throw new Error('test: the order step fails again'); };
  let rz;
  try { rz = await errorsDuring(() => remove('r-fz')); } finally { H.poSync.syncRowsToOrders = orig; }
  ok('the order step failing again at the ✕: 200 alreadyGone, the answer carries PO-0001 as stored (the delivery still on it), logged',
    rz.out.statusCode === 200 && rz.out.body.status === 'alreadyGone' && told(rz.out.body, 'r-fz') === 1 && Boolean(await lineFor('r-fz'))
    && rz.lines.some(l => /could not carry the rows to their purchase orders/.test(l)), [rz.out.body, rz.lines]);
  const rz2 = await remove('r-fz');
  ok('…sent again: the delivery goes, the order answered without it; one tombstone', rz2.statusCode === 200 && rz2.body.status === 'alreadyGone'
    && told(rz2.body, 'r-fz') === 0 && !(await lineFor('r-fz')) && (await tombsOf('r-fz')).length === 1, rz2.body);
  // Level 1 may not delete a daily entry: refused, as before, the order untouched.
  await failedTake('r-fl', 'FL');
  const l1 = await remove('r-fl', 't_l1');
  ok('level 1\'s ✕ on a taken row: refused 403 as before, the delivery left on PO-0001', l1.statusCode === 403 && Boolean(await lineFor('r-fl')), [l1.statusCode, l1.body]);
  // The take's order step that worked: the ✕ changes nothing and still answers with the order as it stands.
  await H.clean();
  await orderWith(['r-fw', 'r-fw-2']);
  await seedTickets('turf', [ticket('FW', { tr_row_id: 'r-fw' })]);
  const w = await put('turf', [], { as: 't_l2' });
  const lines = JSON.stringify(await orderLines());
  const rw = await remove('r-fw');
  ok('a take whose order step worked: the ✕ answers 200 alreadyGone with PO-0001 as it stands, the order unchanged, one tombstone',
    w.statusCode === 200 && await tookRow('r-fw', 'FW') && rw.statusCode === 200 && rw.body.status === 'alreadyGone' && told(rw.body, 'r-fw') === 0
    && told(rw.body, 'r-fw-2') === 1 && JSON.stringify(await orderLines()) === lines && (await tombsOf('r-fw')).length === 1, [rw.body, await orderLines()]);
  // Another path's delete (the row's own DELETE ?id): nothing of it touched, no order in the answer, as before.
  await H.clean();
  await orderWith(['r-fd']);
  await rows('DELETE', '/api/daily-rows?division=turf&id=r-fd', null, { as: 't_l2' });
  const rd = await remove('r-fd');
  ok('a row the DELETE ?id took: alreadyGone, no order in the answer, as before', rd.statusCode === 200 && rd.body.status === 'alreadyGone'
    && !has(rd.body, 'po') && (await tombsOf('r-fd')).length === 1 && (await tombsOf('r-fd'))[0].via === 'daily-delete', rd.body);
}

async function t54() {
  console.log('\nT54 ?force=1 is taken only from level 3 and admin: below that a whole save is checked as one without it');
  const JOB = { turf: 'job-100', paving: 'job-500', kiewit: 'job-700', mansio: 'job-800' };
  // Each job division's logins: below level 3, no access (a sales setting
  // outside Turf and Paving), and level 3 and up.
  const WHO = {
    turf:   { below: ['t_l1', 't_l2', 't_sales'], none: [], full: ['t_l3', 'admin', 'plat'] },
    paving: { below: ['p_l1', 'p_l2', 'p_sales'], none: [], full: ['p_l3', 'admin', 'plat'] },
    kiewit: { below: ['k_l1', 'k_l2'], none: ['k_sales'], full: ['k_l3', 'admin', 'plat'] },
    mansio: { below: ['m_l1', 'm_l2'], none: ['m_sales'], full: ['m_l3', 'admin', 'plat'] },
  };
  const tombIn = (d, id) => tombOf('trucking_ticket', `fct_trucking:${d}`, id);
  const standsIn = async (rowId, d) => Boolean(await rowOf(rowId)) && !(await rowTomb(rowId, d));
  // Two tickets on the division's job, each with its cost row, saved by admin.
  async function twoIn(d) {
    await H.clean();
    await seedRow({ row_id: `r-${d}-1`, project_id: JOB[d], division: d });
    await seedRow({ row_id: `r-${d}-2`, project_id: JOB[d], division: d });
    await put(d, [ticket('F1', { project_id: JOB[d], tr_row_id: `r-${d}-1` }),
      ticket('F2', { tr_number: 'TR-0002', project_id: JOB[d], tr_row_id: `r-${d}-2` })], { as: 'admin' });
    return H.blobOf(d);
  }
  const unchanged = async (d, was) => {
    const now = await H.blobOf(d);
    return Boolean(was) && Boolean(now) && JSON.stringify(now.value) === JSON.stringify(was.value) && now.v === was.v
      && !(await tombIn(d, 'F1')) && !(await tombIn(d, 'F2')) && await standsIn(`r-${d}-1`, d) && await standsIn(`r-${d}-2`, d)
      && Boolean(await mirrorOf('F1')) && Boolean(await mirrorOf('F2'));
  };
  for (const d of ['turf', 'paving', 'kiewit', 'mansio']) {
    for (const as of WHO[d].below) {
      const was = await twoIn(d);
      const r = await put(d, [], { as, force: true });
      ok(`${d} ${as}: [] with ?force=1 over two: 409 "Only a level 3 or admin login may empty the list."`, r.statusCode === 409
        && same(r.body, FORCE_REFUSED), [r.statusCode, r.body]);
      ok(`${d} ${as}: …nothing written: the list and its version as they were, no tombstone, both rows and mirror rows stand`,
        await unchanged(d, was), [await ticketsOf(d)]);
      const again = await twoIn(d);
      const plain = await put(d, [], { as });
      ok(`${d} ${as}: the same without the flag: refused in its own words, as before`, plain.statusCode === 409
        && plain.body.error === 'Refusing to wipe trucking entries' && /Cannot replace 2 entries/.test(plain.body.detail)
        && await unchanged(d, again), [plain.statusCode, plain.body]);
    }
    for (const as of WHO[d].none) {
      const was = await twoIn(d);
      const r = await put(d, [], { as, force: true });
      ok(`${d} ${as} (sales there reads as no access): [] with ?force=1 refused 403, nothing written`, r.statusCode === 403
        && await unchanged(d, was), [r.statusCode, r.body]);
    }
    for (const as of WHO[d].full) {
      await twoIn(d);
      const r = await put(d, [], { as, force: true });
      ok(`${d} ${as}: [] with ?force=1 over two: emptied, each ticket with its tombstone and its cost row taken`, r.statusCode === 200
        && (await ticketsOf(d)).length === 0 && Boolean(await tombIn(d, 'F1')) && Boolean(await tombIn(d, 'F2'))
        && await tookRow(`r-${d}-1`, 'F1', d) && await tookRow(`r-${d}-2`, 'F2', d), [r.statusCode, r.body]);
    }
  }

  // The last ticket: [] with ?force=1 over one removes it below level 3, as without the flag.
  await H.clean();
  await put('turf', [ticket('L', { project_id: '' })], { as: 'admin' });
  const last = await put('turf', [], { as: 't_l2', force: true });
  ok('t_l2: [] with ?force=1 over one ticket removes it (200), as without the flag', last.statusCode === 200
    && (await ticketsOf('turf')).length === 0 && Boolean(await tombIn('turf', 'L')), [last.statusCode, last.body]);

  // Six stored; a save keeping two of them and bringing a new one (what a
  // tab whose read failed sends): the wipe guard refuses it without the flag.
  const SIX = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6'];
  const halfSave = async (d, as, opts) => {
    await H.clean();
    await put(d, SIX.map((id, i) => ticket(id, { tr_number: `TR-000${i + 1}`, project_id: '' })), { as: 'admin' });
    const was = await H.blobOf(d);
    const read = (await H.get(d, { as })).body.truckingEntries;
    const r = await put(d, [...read.filter(t => t.id === 'S1' || t.id === 'S2'), ticket('S7', { tr_number: '', project_id: '' })],
      Object.assign({ as }, opts));
    const now = await H.blobOf(d);
    return { r, same: JSON.stringify(now.value) === JSON.stringify(was.value) && now.v === was.v };
  };
  for (const [d, as] of [['turf', 't_l1'], ['turf', 't_l2'], ['turf', 't_sales'], ['paving', 'p_l2'], ['paving', 'p_sales'],
    ['kiewit', 'k_l2'], ['mansio', 'm_l1']]) {
    const plain = await halfSave(d, as, {});
    ok(`${d} ${as}: two of six kept and one new, without the flag: refused by the wipe guard (Reload), nothing written`,
      plain.r.statusCode === 409 && plain.r.body.error === 'Reload' && plain.same, [plain.r.statusCode, plain.r.body]);
    const forced = await halfSave(d, as, { force: true });
    ok(`${d} ${as}: …with ?force=1: refused all the same (409 "Only a level 3 or admin login may empty the list."), nothing written`,
      forced.r.statusCode === 409 && same(forced.r.body, FORCE_REFUSED) && forced.same, [forced.r.statusCode, forced.r.body]);
  }
  const l3 = await halfSave('turf', 't_l3', { force: true });
  ok('turf t_l3: the same with ?force=1 goes through: S1, S2 and the new one stored, the other four tombstoned', l3.r.statusCode === 200
    && same((await ticketsOf('turf')).map(t => t.id).sort(), ['S1', 'S2', 'S7'])
    && (await Promise.all(['S3', 'S4', 'S5', 'S6'].map(id => tombIn('turf', id)))).every(Boolean), [l3.r.statusCode, l3.r.body]);

  // A normal edit below level 3 with ?force=1: saved as the same edit without it.
  const editSave = async (d, as, opts) => {
    await H.clean();
    await put(d, [ticket('E1', { project_id: '' }), ticket('E2', { tr_number: 'TR-0002', project_id: '' })], { as: 'admin' });
    const read = (await H.get(d, { as })).body.truckingEntries;
    const r = await put(d, read.map(t => (t.id === 'E1' ? Object.assign({}, t, { notes: 'Edited', loads: '12' }) : t)), Object.assign({ as }, opts));
    return { r, list: (await ticketsOf(d)).map(H.noStamps) };
  };
  for (const [d, as] of [['turf', 't_l1'], ['turf', 't_l2'], ['turf', 't_sales'], ['paving', 'p_l1'], ['kiewit', 'k_l2'], ['mansio', 'm_l2']]) {
    const plain = await editSave(d, as, {});
    const forced = await editSave(d, as, { force: true });
    ok(`${d} ${as}: an edit of one ticket with ?force=1: saved as without the flag (same answer, same list stored)`,
      plain.r.statusCode === 200 && forced.r.statusCode === 200 && same(forced.r.body, plain.r.body) && same(forced.list, plain.list)
      && forced.list.length === 2, [plain.r.body, forced.r.body, plain.list, forced.list]);
    if (as === 't_l2') {
      ok('t_l2: …the edit is in the list', (forced.list.find(t => t.id === 'E1') || {}).notes === 'Edited', forced.list);
    }
  }

  // The empty-list check again on the list the merge reads: one ticket when
  // the PUT checked, two by the write (another login added one meanwhile).
  for (const as of ['t_l2', 't_l3']) {
    await H.clean();
    await op('turf', { op: 'add', ticket: { id: 'X', driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: '' } }, { as: 'admin' });
    let yAdd = null;
    LH._beforeWrite = async info => {
      if (info.mode !== 'whole' || info.attempt !== 0 || yAdd) return;
      yAdd = await op('turf', { op: 'add', ticket: { id: 'Y', driver: 'Driver B', truck_type: 'Lowboy 2', project_id: '' } }, { as: 't_l2b' });
    };
    let r;
    try { r = await put('turf', [], { as, force: true }); } finally { LH._beforeWrite = null; }
    const ids = (await ticketsOf('turf')).map(t => t.id);
    if (as === 't_l2') {
      ok('t_l2: [] with ?force=1 over one, a second added before the write: 409 in plain words, both kept, no tombstone',
        Boolean(yAdd) && yAdd.statusCode === 200 && r.statusCode === 409 && same(r.body, FORCE_REFUSED) && same(ids, ['X', 'Y'])
        && !(await tombIn('turf', 'X')) && !(await tombIn('turf', 'Y')), [r.statusCode, r.body, ids]);
    } else {
      ok('t_l3: the same: emptied, both tombstoned', Boolean(yAdd) && r.statusCode === 200 && ids.length === 0
        && Boolean(await tombIn('turf', 'X')) && Boolean(await tombIn('turf', 'Y')), [r.statusCode, r.body, ids]);
    }
  }

  // Outside the four job divisions no login prices, so the division's own
  // level is read: level 3, admin and a platform admin empty the list with
  // the flag, below that it is refused as in the four, and a sales setting
  // there reads as no access. No page saves those lists.
  const twoDust = async () => {
    await H.clean();
    await seedTickets('dust', [ticket('D1', { project_id: '' }), ticket('D2', { tr_number: 'TR-0002', project_id: '' })]);
    return H.blobOf('dust');
  };
  const dustAsWas = async was => {
    const now = await H.blobOf('dust');
    return Boolean(now) && JSON.stringify(now.value) === JSON.stringify(was.value) && now.v === was.v;
  };
  for (const as of ['d_l1', 'd_l2']) {
    const was = await twoDust();
    const r = await put('dust', [], { as, force: true });
    ok(`dust ${as}: [] with ?force=1 over two: 409 "Only a level 3 or admin login may empty the list.", nothing written`,
      r.statusCode === 409 && same(r.body, FORCE_REFUSED) && await dustAsWas(was), [r.statusCode, r.body]);
    const again = await twoDust();
    const plain = await put('dust', [], { as });
    ok(`dust ${as}: the same without the flag: refused in its own words, as before`, plain.statusCode === 409
      && /Cannot replace 2 entries/.test(plain.body.detail) && await dustAsWas(again), [plain.statusCode, plain.body]);
  }
  {
    const was = await twoDust();
    const r = await put('dust', [], { as: 'd_sales', force: true });
    ok('dust d_sales (sales there reads as no access): [] with ?force=1 refused 403, nothing written', r.statusCode === 403
      && await dustAsWas(was), [r.statusCode, r.body]);
  }
  for (const as of ['d_l3', 'admin', 'plat']) {
    await twoDust();
    const r = await put('dust', [], { as, force: true });
    ok(`dust ${as}: [] with ?force=1 over two: emptied (200), as before`, r.statusCode === 200 && (await ticketsOf('dust')).length === 0,
      [r.statusCode, r.body, await ticketsOf('dust')]);
  }
  const dustHalf = await halfSave('dust', 'd_l2', { force: true });
  ok('dust d_l2: two of six kept and one new, with ?force=1: refused (409 in plain words), nothing written', dustHalf.r.statusCode === 409
    && same(dustHalf.r.body, FORCE_REFUSED) && dustHalf.same, [dustHalf.r.statusCode, dustHalf.r.body]);
  const dustHalf3 = await halfSave('dust', 'd_l3', { force: true });
  ok('dust d_l3: the same goes through: S1, S2 and the new one stored', dustHalf3.r.statusCode === 200
    && same((await ticketsOf('dust')).map(t => t.id).sort(), ['S1', 'S2', 'S7']), [dustHalf3.r.statusCode, dustHalf3.r.body]);
}

async function t56() {
  console.log('\nT56 below level 2 a whole save adds no ticket either (noAdds), beside T33, T38, T41 and T54');
  const tombsNone = async ids => (await Promise.all(ids.map(id => tombOf('trucking_ticket', T_KEY, id)))).every(t => !t);
  const answerOf = async id => (await rejectsOf('turf')).filter(r => r.record_id === id).map(r => r.answer);
  for (const as of ['t_l1', 't_sales']) {
    // Beside T33: the last ticket deleted by another tab; this tab still holds it, and a new one.
    await H.clean();
    await put('turf', [ticket('X', { project_id: '' })], { as: 't_l2' });
    const holder = await oldTab(as);
    const b = await oldTab('t_l2b');
    b.tickets.splice(0, 1);
    const sb = await save(b);
    holder.tickets.push(ticket('Y', { tr_number: 'TR-0002', project_id: '' }));
    const sh = await save(holder);
    ok(`${as}, beside T33: a tab still holding the deleted last ticket, with a new one: 200; both answered deleted; X stays deleted (its tombstone answers it, never 'not-added'), Y not added (logged not-added)`,
      sb.status === 200 && sh.status === 200 && same((sh.body.deleted || []).slice().sort(), ['X', 'Y']) && (await ticketsOf('turf')).length === 0
      && !(await mirrorOf('Y')) && !(await answerOf('X')).includes('not-added') && same(await answerOf('Y'), ['not-added']),
      [sh, await ticketsOf('turf'), await rejectsOf('turf')]);
    // Beside T38: a list emptied by a level 2 save; a build 9 tab of this login holding its ticket and a new one.
    await H.clean();
    await put('turf', [ticket('E', { project_id: '' })], { as: 'admin' });
    const nine = await oldTab(as, { rev: '9' });
    const emptied = await put('turf', [], { as: 't_l2' });
    nine.tickets.push(ticket('F', { tr_number: 'TR-0002', project_id: '' }));
    const s9 = await save(nine);
    ok(`${as}, beside T38: after a level 2 save emptied the list, a build 9 tab holding E and a new F: both answered deleted; E stays deleted, F not added (logged not-added)`,
      emptied.statusCode === 200 && s9.status === 200 && same((s9.body.deleted || []).slice().sort(), ['E', 'F']) && (await ticketsOf('turf')).length === 0
      && !(await answerOf('E')).includes('not-added') && same(await answerOf('F'), ['not-added']), [s9, await rejectsOf('turf')]);
    // Beside T41: a save that leaves one out and adds one: the left-out kept (with its row), the new one not added.
    await H.clean();
    await seedRow({ row_id: 'r-b1', project_id: 'job-100' });
    await put('turf', [ticket('B1', { tr_row_id: 'r-b1' }), ticket('B2', { tr_number: 'TR-0002', project_id: '' })], { as: 'admin' });
    const two = JSON.stringify((await ticketsOf('turf')).map(noStamps));
    const read = (await get('turf', { as })).body.truckingEntries;
    const mixed = await put('turf', read.filter(t => t.id === 'B2').concat([ticket('N', { tr_number: 'TR-0003', project_id: 'job-100', tr_row_id: 'r-b1' })]), { as });
    ok(`${as}, beside T41: leaving B1 out and adding N (naming B1's row): B1 and B2 kept as stored (B1 with its row), no tombstone; N not added, nothing else links the row`,
      mixed.statusCode === 200 && JSON.stringify((await ticketsOf('turf')).map(noStamps)) === two && await tombsNone(['B1'])
      && (await ticketsOf('turf')).filter(t => t.tr_row_id === 'r-b1').map(t => t.id).join() === 'B1'
      && Boolean(await rowOf('r-b1')) && same(mixed.body.deleted, ['N']) && same(await answerOf('N'), ['not-added']),
      [mixed.statusCode, mixed.body, (await ticketsOf('turf')).map(t => t.id)]);
    // Beside T54: ?force=1 from below level 3 on a save with a new ticket: saved as without the flag, the ticket not added.
    await H.clean();
    await put('turf', [ticket('A', { project_id: '' })], { as: 'admin' });
    const readF = (await get('turf', { as })).body.truckingEntries;
    const forced = await put('turf', readF.concat([ticket('NF', { tr_number: 'TR-0002', project_id: '' })]), { as, force: true });
    ok(`${as}, beside T54: ?force=1 with a new ticket: 200 as without the flag; NF not added, logged not-added; A as stored`,
      forced.statusCode === 200 && same((await ticketsOf('turf')).map(t => t.id), ['A']) && same(forced.body.deleted, ['NF'])
      && same(await answerOf('NF'), ['not-added']), [forced.statusCode, forced.body]);
  }
}

async function t55() {
  console.log('\nT55 an old tab\'s job move leaves exactly one cost row, on the new job');
  await H.seedJob('paving', 'job-600');
  await H.seedJob('kiewit', 'job-710');
  const rowsOn = async (job, d = 'turf') => (await q('SELECT row_id FROM daily_tracking WHERE company_code = $1 AND division = $2 AND project_id = $3 ORDER BY row_id',
    [CO, d, job])).map(r => String(r.row_id));
  // A tab of build `rev` signed in as `as` moves ticket M (linked to `rowId`
  // on `from`) to `to` with its change listener; '' for no job.
  async function moveOnTab({ as, d = 'turf', from, to, rowId = 'r-m', rev = '9', order = 'fifo', loseDelete = false }) {
    const g = await get(d, { as, rev });
    const projects = { [from]: { id: from, dailyRows: [await H.frontRow(rowId)] } };
    if (to) projects[to] = { id: to, dailyRows: [] };
    const tab = H.pageKit({ as, division: d, rev, tickets: g.body.truckingEntries, projects });
    tab.change('M', 'project_id', '', to);
    if (loseDelete) {
      for (let i = tab.queue.length - 1; i >= 0; i--) {
        if (tab.queue[i].init.method !== 'DELETE') continue;
        const [lost] = tab.queue.splice(i, 1);
        lost.resolve({ ok: false, status: 0, json: async () => null });
      }
    }
    await tab.flush(order);
    return tab;
  }
  const said = (tab, m) => (tab.sent.find(x => x.method === m) || {}).status;
  const putBody = tab => (tab.sent.filter(x => x.method === 'PUT').pop() || {}).body || {};
  async function oneRow(label, { as, d = 'turf', from, to, order = 'fifo', deleteSays = 403, loseDelete = false, rev = '9' }) {
    await H.clean();
    await seedRow({ row_id: 'r-m', project_id: from, division: d });
    await put(d, [ticket('M', { project_id: from, tr_row_id: 'r-m' })], { as: 'admin' });
    const tab = await moveOnTab({ as, d, from, to, order, loseDelete, rev });
    const m = await ticketOf(d, 'M');
    const t = await tombOf('daily_row', d, 'r-m');
    const onNew = to ? await rowsOn(to, d) : [];
    ok(`${label} (${order}): ${to ? 'exactly one cost row, on the new job, the ticket\'s own' : 'no cost row left on the old job; the ticket has no job and no link'}`, m && m.project_id === to
      && (await rowsOn(from, d)).length === 0 && (to ? onNew.length === 1 && onNew[0] === String(m.tr_row_id) : !m.tr_row_id),
      { m, from: await rowsOn(from, d), to: onNew, sent: tab.sent.map(x => [x.method, x.status]) });
    ok(`  its DELETE answered ${deleteSays === null ? '(lost)' : deleteSays}, POST and the whole save 200`,
      (deleteSays === null ? said(tab, 'DELETE') === undefined : said(tab, 'DELETE') === deleteSays)
      && (!to || said(tab, 'POST') === 200) && said(tab, 'PUT') === 200, tab.sent.map(x => [x.method, x.status, x.body]));
    ok('  the old row\'s tombstone keeps it whole (its job, its truck) as the copy', t && t.snapshot && t.snapshot.project_id === from
      && t.snapshot.equipment === 'Tri-Axle 1' && Number(t.snapshot.equip_unit_cost) === 100, t);
    return { tab, t };
  }
  // Below level 2: its DELETE refused, the save moves the row.
  for (const order of ['fifo', 'lifo']) {
    const { tab, t } = await oneRow('level 1, build 9', { as: 't_l1', from: 'job-100', to: 'job-200', order });
    ok(`  (${order}) taken by the save as a job change (via trucking-job-change, its ticket named), and named in its rowsDeleted`,
      t && t.via === 'trucking-job-change' && t.snapshot._of === 'M' && same(putBody(tab).rowsDeleted, ['r-m']), [t && t.via, t && t.snapshot, putBody(tab)]);
  }
  for (const order of ['fifo', 'lifo']) await oneRow('sales in Turf, build 9', { as: 't_sales', from: 'job-100', to: 'job-200', order });
  await oneRow('sales in Paving, build 9', { as: 'p_sales', d: 'paving', from: 'job-500', to: 'job-600' });
  await oneRow('level 1 in Kiewit, build 7', { as: 'k_l1', d: 'kiewit', from: 'job-700', to: 'job-710', rev: '7' });
  await oneRow('level 1, build 9, to no job', { as: 't_l1', from: 'job-100', to: '' });
  // Level 2: its DELETE lands as before (or finds the row taken), one row.
  for (const order of ['fifo', 'lifo']) {
    const { t } = await oneRow('level 2, build 9', { as: 't_l2', from: 'job-100', to: 'job-200', order, deleteSays: 200 });
    ok(`  (${order}) one tombstone for the old row`, Number((await q(`SELECT count(*)::int AS n FROM record_tombstones WHERE company_code = $1
      AND kind = 'daily_row' AND record_id = 'r-m'`, [CO]))[0].n) === 1 && Boolean(t));
  }
  // Level 3 whose DELETE never reached the server: the save still takes the row.
  await oneRow('level 3, build 9, its DELETE lost', { as: 't_l3', from: 'job-100', to: 'job-200', deleteSays: null, loseDelete: true });

  // SF-061: a save that moves a ticket and keeps its old link.
  await H.clean();
  await seedRow({ row_id: 'r-a', project_id: 'job-100' });
  await seedRow({ row_id: 'r-a2', project_id: 'job-200' });
  await put('turf', [ticket('A', { tr_row_id: 'r-a', cost_code: 'CC1', sub_code: 'S1' }), ticket('B', { tr_number: 'TR-0002', tr_row_id: null })], { as: 'admin' });
  const warned = [];
  const warn = console.warn;
  console.warn = (...a) => { warned.push(a.map(String).join(' ')); warn(...a); };
  let kept;
  try {
    const g = await get('turf', { as: 't_l2', rev: '11' });
    kept = await put('turf', g.body.truckingEntries.map(t => (t.id === 'A' ? Object.assign({}, t, { project_id: 'job-200', cost_code: '', sub_code: '' }) : t)),
      { as: 't_l2', rev: '11' });
  } finally { console.warn = warn; }
  const a = await ticketOf('turf', 'A');
  ok('a save moving a ticket while keeping its old link (a row on the old job): the move not taken, job, codes and link as stored',
    kept.statusCode === 200 && a.project_id === 'job-100' && a.tr_row_id === 'r-a' && a.cost_code === 'CC1' && a.sub_code === 'S1'
    && (await rowOf('r-a')).project_id === 'job-100', [kept.body, a]);
  ok('  and the server log names it', warned.some(w => /moved tickets to another job but kept their link/.test(w) && /A \(kept on job-100, not moved to job-200/.test(w)), warned);
  const g2 = await get('turf', { as: 't_l2', rev: '11' });
  const moved = await put('turf', g2.body.truckingEntries.map(t => (t.id === 'A' ? Object.assign({}, t, { project_id: 'job-200', tr_row_id: 'r-a2' }) : t)),
    { as: 't_l2', rev: '11' });
  const a2 = await ticketOf('turf', 'A');
  ok('the same move with its link changed to a row on the new job: taken, the old row taken with it', moved.statusCode === 200
    && a2.project_id === 'job-200' && a2.tr_row_id === 'r-a2' && !(await rowOf('r-a')) && Boolean(await rowOf('r-a2'))
    && same(moved.body.rowsDeleted, ['r-a']), [moved.body, a2]);

  // What the save's take leaves alone.
  // Another ticket links the old row: it stays, for that ticket.
  await H.clean();
  await seedRow({ row_id: 'r-m', project_id: 'job-100' });
  await H.seedTickets('turf', [ticket('M', { tr_row_id: 'r-m' }), ticket('K', { tr_number: 'TR-0002', tr_row_id: 'r-m' })]);
  await moveOnTab({ as: 't_l1', from: 'job-100', to: 'job-200' });
  ok('a row another ticket links stays on its job (M moved, K still linked)', Boolean(await rowOf('r-m')) && !(await tombOf('daily_row', 'turf', 'r-m'))
    && (await ticketOf('turf', 'K')).tr_row_id === 'r-m' && (await ticketOf('turf', 'M')).project_id === 'job-200', [await ticketsOf('turf')]);
  // The old link names a row on another job: it stays there.
  await H.clean();
  await seedRow({ row_id: 'r-m', project_id: 'job-300' });
  await H.seedTickets('turf', [ticket('M', { tr_row_id: 'r-m' })]);
  await moveOnTab({ as: 't_l1', from: 'job-100', to: 'job-200' });
  ok('a linked row that sits on another job (job-300) stays there', Boolean(await rowOf('r-m')) && (await rowOf('r-m')).project_id === 'job-300'
    && (await ticketOf('turf', 'M')).project_id === 'job-200', [await rowOf('r-m'), await ticketOf('turf', 'M')]);
  // A linked row that is not a truck's own alone (the driver's labour on the
  // truck's row, or a driver's row a level 3 linked) goes with the move, at
  // any level, as the op's job change takes it: one row, on the new job.
  for (const [as, what, extra] of [
    ['t_l1', 'the truck\'s row carrying the driver\'s labour too', { labor_hours: 8, rate: 30 }],
    ['t_sales', 'the truck\'s row carrying the driver\'s labour too', { labor_hours: 8, rate: 30 }],
    ['t_l1', 'a driver\'s labour row', { job_class: 'Driver', labor_hours: 8, equipment: 'Loader 3' }],
  ]) {
    await H.clean();
    await seedRow(Object.assign({ row_id: 'r-m', project_id: 'job-100' }, extra));
    await H.seedTickets('turf', [ticket('M', { tr_row_id: 'r-m' })]);
    const tab = await moveOnTab({ as, from: 'job-100', to: 'job-200' });
    const m = await ticketOf('turf', 'M');
    const onNew = await rowsOn('job-200');
    const t = await tombOf('daily_row', 'turf', 'r-m');
    ok(`${as}, build 9, ${what}: taken with the move (its DELETE ${said(tab, 'DELETE')}), one row, on the new job`, !(await rowOf('r-m'))
      && (await rowsOn('job-100')).length === 0 && m.project_id === 'job-200' && onNew.length === 1 && onNew[0] === String(m.tr_row_id)
      && t && t.via === 'trucking-job-change' && Number(t.snapshot.labor_hours) === 8,
      { m, from: await rowsOn('job-100'), to: onNew, t: t && [t.via, t.snapshot.labor_hours], sent: tab.sent.map(x => [x.method, x.status]) });
  }
  // A payroll row stays, even at level 3 (its own delete is refused 409 too).
  await H.clean();
  await seedRow({ row_id: 'r-m', project_id: 'job-100' });
  await H.seedTickets('turf', [ticket('M', { tr_row_id: 'r-m' })]);
  const pay = await payrollEntry();
  try {
    await pay.take(['r-m']);
    const tab = await moveOnTab({ as: 't_l3', from: 'job-100', to: 'job-200' });
    ok('a payroll row stays on its job, even at level 3 (its own delete refused 409)', Boolean(await rowOf('r-m'))
      && (await rowOf('r-m')).project_id === 'job-100' && !(await tombOf('daily_row', 'turf', 'r-m'))
      && (await ticketOf('turf', 'M')).project_id === 'job-200' && said(tab, 'DELETE') === 409, [await rowOf('r-m'), tab.sent.map(x => [x.method, x.status])]);
  } finally { await pay.done(); }

  // A row of the same id that is another company's, or another division's:
  // left alone (row ids are unique across companies and divisions alike).
  const moveSaved = async (as, d = 'turf', rev = '9') => {
    const g = await get(d, { as, rev });
    return put(d, g.body.truckingEntries.map(t => (t.id === 'M' ? Object.assign({}, t, { project_id: 'job-200', tr_row_id: null }) : t)), { as, rev });
  };
  await H.clean();
  await seedRow({ row_id: 'r-m', project_id: 'job-100' }, H.CO2);
  await H.seedTickets('turf', [ticket('M', { tr_row_id: 'r-m' })]);
  let s = await moveSaved('t_l1');
  ok('a row of the same id in another company stays, with no tombstone in either company', s.statusCode === 200 && Boolean(await rowOf('r-m', H.CO2))
    && !(await tombOf('daily_row', 'turf', 'r-m', H.CO2)) && !(await tombOf('daily_row', 'turf', 'r-m')) && !(s.body && s.body.rowsDeleted)
    && (await ticketOf('turf', 'M')).project_id === 'job-200',
  [s.body, await rowOf('r-m', H.CO2)]);
  await H.clean();
  await seedRow({ row_id: 'r-m', project_id: 'job-100', division: 'paving' });
  await H.seedTickets('turf', [ticket('M', { tr_row_id: 'r-m' })]);
  s = await moveSaved('t_l1');
  ok('a Paving row of the same id stays, with no tombstone in either division, for a Turf ticket\'s move', s.statusCode === 200 && Boolean(await rowOf('r-m'))
    && (await rowOf('r-m')).division === 'paving' && !(await tombOf('daily_row', 'paving', 'r-m')) && !(await tombOf('daily_row', 'turf', 'r-m'))
    && !(s.body && s.body.rowsDeleted),
  [s.body, await rowOf('r-m')]);

  // A row already deleted (its tombstone stands: the row back since, or
  // gone): not taken again, its own delete record left as it was.
  for (const back of [true, false]) {
    await H.clean();
    if (back) await seedRow({ row_id: 'r-m', project_id: 'job-100' });
    await H.seedTickets('turf', [ticket('M', { tr_row_id: 'r-m' })]);
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
             VALUES ($1, 'daily_row', 'turf', 'r-m', 'turf', 'deleted', '{"row_id":"r-m"}'::jsonb, 'test.l2', 'daily-remove')`, [CO]);
    s = await moveSaved('t_l1');
    const kt = await tombOf('daily_row', 'turf', 'r-m');
    ok(`a row already deleted (${back ? 'back since' : 'gone'}) is not taken again: its delete record (via daily-remove, by test.l2) left as it was`,
      s.statusCode === 200 && kt && kt.via === 'daily-remove' && kt.deleted_by === 'test.l2' && !kt.snapshot._of && !(s.body && s.body.rowsDeleted),
      [s.body, kt && [kt.via, kt.deleted_by, kt.snapshot]]);
  }

  // A link that names a payroll row's id (ts…): neither taken nor marked
  // removed, stored or not (payroll's to add and remove).
  await H.clean();
  await seedRow({ row_id: 'ts9-a', project_id: 'job-100' });
  await H.seedTickets('turf', [ticket('M', { tr_row_id: 'ts9-a' }), ticket('N', { tr_number: 'TR-0002', tr_row_id: 'ts9-b' })]);
  {
    const g = await get('turf', { as: 't_l1', rev: '9' });
    s = await put('turf', g.body.truckingEntries.map(t => Object.assign({}, t, { project_id: 'job-200', tr_row_id: null })), { as: 't_l1', rev: '9' });
  }
  ok('a link naming a payroll row\'s id (stored or not): no row taken, nothing marked removed', s.statusCode === 200 && Boolean(await rowOf('ts9-a'))
    && !(await tombOf('daily_row', 'turf', 'ts9-a')) && !(await tombOf('daily_row', 'turf', 'ts9-b')) && !(s.body && s.body.rowsDeleted),
  [s.body, await tombOf('daily_row', 'turf', 'ts9-b')]);

  // The old row's own POST still on its way when the move's save lands (the
  // tab picked job-100, then job-200 at once; its DELETE waits for that
  // POST, and below level 2 is refused): the save marks the row removed, so
  // the POST is skipped when it lands. One row, on the new job.
  const unstored = { id: 'r-m', _projectId: 'job-100', timesheet_entry_id: null, date: '2026-12-01', field_type: '', employee: 'Driver A',
    cost_code: '', sub_code: '', job_class: 'Trucking', rate: '', labor_hours: '', equipment: 'Tri-Axle 1', equip_unit_cost: '100',
    equip_hours: '5', material: 'Stone', supplier: '', po_num: '', units_purchased: '', unit_cost: '', material_cost: '', quantity: '10' };
  for (const as of ['t_l1', 't_sales', 't_l2']) {
    await H.clean();
    await put('turf', [ticket('M', { tr_row_id: 'r-m' })], { as: 'admin' });
    const g = await get('turf', { as, rev: '9' });
    const tab = H.pageKit({ as, division: 'turf', rev: '9', tickets: g.body.truckingEntries,
      projects: { 'job-100': { id: 'job-100', dailyRows: [Object.assign({}, unstored)] }, 'job-200': { id: 'job-200', dailyRows: [] } } });
    tab.change('M', 'project_id', '', 'job-200');
    const i = tab.queue.findIndex(x => x.init.method === 'DELETE');
    const [held] = tab.queue.splice(i, 1);
    await tab.flush();
    const late = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-100', row: Object.assign({}, unstored) }, { as, rev: '9' });
    const del = await rows('DELETE', '/api/daily-rows?division=turf&id=r-m', null, { as, rev: '9' });
    held.resolve({ ok: del.statusCode < 300, status: del.statusCode, json: async () => del.body });
    const m = await ticketOf('turf', 'M');
    const onNew = await rowsOn('job-200');
    const t = await tombOf('daily_row', 'turf', 'r-m');
    ok(`${as}, build 9, the old row's own POST landing after the move's save: skipped, one row, on the new job`, (await rowsOn('job-100')).length === 0
      && m.project_id === 'job-200' && onNew.length === 1 && onNew[0] === String(m.tr_row_id) && late.statusCode === 200 && late.body.skipped === 1
      && same(late.body.removedIds, ['r-m']) && del.statusCode === (as === 't_l2' ? 200 : 403),
    { from: await rowsOn('job-100'), to: onNew, late: late.body, del: del.statusCode });
    ok('  marked removed by the save as a job change (not stored, its ticket named), not named in rowsDeleted', t && t.via === 'trucking-job-change'
      && t.snapshot._of === 'M' && t.snapshot._unstored === true && t.snapshot.project_id === 'job-100' && !putBody(tab).rowsDeleted, [t, putBody(tab)]);
  }

  // A move undone or removed between the save's write and its take.
  const takeHook = fn => {
    let fired = false;
    H.state.sqlHook = async text => {
      if (fired || !/jsonb_to_recordset/.test(text) || !/_moved/.test(text)) return;
      fired = true;
      H.state.sqlHook = null;
      await fn();
    };
    return () => fired;
  };
  const putBack = () => q(`UPDATE app_data SET value = (SELECT jsonb_agg(CASE WHEN e->>'id' = 'M'
    THEN e || '{"project_id":"job-100","tr_row_id":"r-m"}'::jsonb ELSE e END) FROM jsonb_array_elements(value) e) WHERE key = $1`, [`${CO}:fct_trucking:turf`]);
  const linkedBack = async m => Boolean(await rowOf('r-m')) && !(await tombOf('daily_row', 'turf', 'r-m')) && m && m.project_id === 'job-100' && m.tr_row_id === 'r-m';
  const raced = [
    ['moved back to job-100 by an op (with a new row)', () => op('turf', { op: 'set', id: 'M', fields: { project_id: 'job-100' } }, { as: 'admin', rev: '11' }),
      async m => { const on = await rowsOn('job-100'); return !(await rowOf('r-m')) && m && m.project_id === 'job-100' && on.length === 1 && on[0] === String(m.tr_row_id); }],
    ['removed by an op', () => op('turf', { op: 'remove', id: 'M' }, { as: 'admin', rev: '11' }),
      async m => !m && !(await rowOf('r-m')) && (await rowsOn('job-100')).length === 0],
    ['put back on job-100 with its old link (a save undoing the move)', putBack, linkedBack],
    ['put back on job-100 with its old link, the move from a build 4 tab (its link kept for it)', putBack, linkedBack, '4'],
  ];
  for (const [what, between, right, rev = '9'] of raced) {
    await H.clean();
    await seedRow({ row_id: 'r-m', project_id: 'job-100' });
    await put('turf', [ticket('M', { tr_row_id: 'r-m' })], { as: 'admin' });
    const fired = takeHook(between);
    try { s = await moveSaved('t_l1', 'turf', rev); } finally { H.state.sqlHook = null; }
    const m = await ticketOf('turf', 'M');
    ok(`the ticket ${what} after the save wrote and before its take: ${/old link/.test(what) ? 'the row stays, linked' : 'the old row goes, one row at most'}`,
      fired() && s.statusCode === 200 && await right(m), { s: s.body, m, job100: await rowsOn('job-100'), job200: await rowsOn('job-200') });
  }

  // The take's statement failing once: tried again; where the first try ran
  // and only its answer was lost, the row it deleted is still named.
  for (const mode of ['before it ran', 'after it ran']) {
    await H.clean();
    await seedRow({ row_id: 'r-m', project_id: 'job-100' });
    await put('turf', [ticket('M', { tr_row_id: 'r-m' })], { as: 'admin' });
    let n = 0;
    H.state.sqlHook = async (text, values) => {
      if (!/jsonb_to_recordset/.test(text) || !/_moved/.test(text) || ++n > 1) return;
      if (mode === 'after it ran') await H.pool.query(text, values);
      throw new Error('test: the connection dropped');
    };
    const errs = [];
    const err = console.error;
    console.error = (...a) => errs.push(a.map(String).join(' '));
    try { s = await moveSaved('t_l1'); } finally { console.error = err; H.state.sqlHook = null; }
    const t = await tombOf('daily_row', 'turf', 'r-m');
    ok(`the take failing once ${mode}: tried again, the row taken once and named in rowsDeleted`, s.statusCode === 200 && n === 2
      && !(await rowOf('r-m')) && t && t.via === 'trucking-job-change' && same(s.body.rowsDeleted, ['r-m'])
      && errs.some(e => /trying once more/.test(e)), [s.body, n, errs]);
  }
  // The same with the row not stored yet: marked removed, never named as deleted.
  await H.clean();
  await put('turf', [ticket('M', { tr_row_id: 'r-m' })], { as: 'admin' });
  {
    let n = 0;
    H.state.sqlHook = async (text, values) => {
      if (!/jsonb_to_recordset/.test(text) || !/_moved/.test(text) || ++n > 1) return;
      await H.pool.query(text, values);
      throw new Error('test: the connection dropped');
    };
    const err = console.error;
    console.error = () => {};
    try { s = await moveSaved('t_l1'); } finally { console.error = err; H.state.sqlHook = null; }
    const t = await tombOf('daily_row', 'turf', 'r-m');
    ok('a row not stored yet, the take\'s first answer lost: still marked removed, not named in rowsDeleted', s.statusCode === 200 && n === 2
      && t && t.snapshot._unstored === true && !(s.body && s.body.rowsDeleted), [s.body, t && t.snapshot]);
  }

  // A pre-build-5 tab: its save cuts the link and the server keeps it for
  // that page (its own DELETE follows); the move still takes the old row and
  // the kept link is let go.
  await H.clean();
  await seedRow({ row_id: 'r-m', project_id: 'job-100' });
  await H.seedTickets('turf', [ticket('M', { tr_row_id: 'r-m' })]);
  s = await moveSaved('t_l1', 'turf', '4');
  {
    const m = await ticketOf('turf', 'M');
    const t = await tombOf('daily_row', 'turf', 'r-m');
    ok('a build 4 tab\'s move (its link kept for it by the server): the old row taken, the link let go', s.statusCode === 200 && !(await rowOf('r-m'))
      && t && t.via === 'trucking-job-change' && m.project_id === 'job-200' && !m.tr_row_id, [s.body, m, t && t.via]);
  }

  // SF-061 more: a kept link naming a row stored nowhere lets the move
  // through; one naming another division's or company's row, even on the
  // new job's id, keeps the stored job.
  for (const [what, seed, moves] of [
    ['a row stored nowhere', async () => {}, true],
    ['a Paving row on job-200', () => seedRow({ row_id: 'r-k', project_id: 'job-200', division: 'paving' }), false],
    ['another company\'s row on job-200', () => seedRow({ row_id: 'r-k', project_id: 'job-200' }, H.CO2), false],
  ]) {
    await H.clean();
    await seed();
    await H.seedTickets('turf', [ticket('M', { tr_row_id: 'r-k', cost_code: 'CC1', sub_code: 'S1' })]);
    const g = await get('turf', { as: 't_l2', rev: '11' });
    const warn = console.warn;
    console.warn = () => {};
    try {
      s = await put('turf', g.body.truckingEntries.map(t => (t.id === 'M' ? Object.assign({}, t, { project_id: 'job-200' }) : t)), { as: 't_l2', rev: '11' });
    } finally { console.warn = warn; }
    const m = await ticketOf('turf', 'M');
    ok(`a move keeping its link to ${what}: ${moves ? 'taken' : 'not taken, the stored job and codes kept'}`, s.statusCode === 200
      && m.tr_row_id === 'r-k' && (moves ? m.project_id === 'job-200' : m.project_id === 'job-100' && m.cost_code === 'CC1' && m.sub_code === 'S1'), [s.body, m]);
  }

  // A save that keeps the ticket on its job takes no row, its link cut or
  // changed to another row of that job: only a job move takes the old row.
  for (const [what, link] of [['its link cut', null], ['its link changed to another row on the job', 'r-n']]) {
    await H.clean();
    await seedRow({ row_id: 'r-m', project_id: 'job-100' });
    await seedRow({ row_id: 'r-n', project_id: 'job-100' });
    await H.seedTickets('turf', [ticket('M', { tr_row_id: 'r-m' })]);
    const g = await get('turf', { as: 't_l1', rev: '9' });
    s = await put('turf', g.body.truckingEntries.map(t => (t.id === 'M' ? Object.assign({}, t, { tr_row_id: link }) : t)), { as: 't_l1', rev: '9' });
    ok(`a save keeping the ticket on its job, ${what}: no row taken`, s.statusCode === 200 && Boolean(await rowOf('r-m'))
      && !(await tombOf('daily_row', 'turf', 'r-m')) && !(s.body && s.body.rowsDeleted) && (await ticketOf('turf', 'M')).project_id === 'job-100',
    [s.body, await ticketOf('turf', 'M')]);
  }

  // The row the save takes is a delivery on an order, and an inventory entry
  // links it too: as the op's job change, its order line goes with it and
  // the entry lets go of it.
  {
    await H.clean();
    const POKEY = `${CO}:fct_purchase_orders:turf`;
    const INVKEY = `${CO}:fct_inventory`;
    await q('DELETE FROM app_data WHERE key = ANY($1)', [[POKEY, INVKEY]]);
    await H.poSync.upsertPO(H.SQL, { companyCode: CO, division: 'turf', username: 'test.admin', userId: H.USER_IDS.admin, via: 'po-save',
      po: { id: 'po-t55', po_number: 'PO-5501', project_id: 'job-100', cost_code: 'Trucking', sub_code: 'Haul', title: 'Test Stone',
        supplier: 'Supplier A', status: 'ordered', date_created: '2026-12-01', lines: [] } });
    const posted = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-100', row: { id: 'r-m', date: '2026-12-01',
      job_class: 'Trucking', employee: 'Driver A', equipment: 'Tri-Axle 1', equip_unit_cost: '100', equip_hours: '5', material: 'Test Stone',
      supplier: 'Supplier A', po_num: 'PO-5501', units_purchased: '10', unit_cost: '5', material_cost: '50', quantity: '10' } }, { as: 'admin' });
    await H.seedTickets('turf', [ticket('M', { tr_row_id: 'r-m' })]);
    await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [INVKEY, JSON.stringify([{ id: 'I1', inv_number: 'INV-0001', project_id: 'job-100', date: '2026-12-01', inv_row_id: 'r-m' }])]);
    const lines = async () => (((await H.poSync.readPOBlob(H.SQL, POKEY)).list.find(p => p.id === 'po-t55') || {}).lines || [])
      .filter(l => String(l.po_row_id) === 'r-m');
    const before = (await lines()).length;
    const tab = await moveOnTab({ as: 't_l1', from: 'job-100', to: 'job-200' });
    const inv = ((await q('SELECT value FROM app_data WHERE key = $1', [INVKEY]))[0] || {}).value || [];
    const t = await tombOf('daily_row', 'turf', 'r-m');
    ok('level 1, build 9, the old row a delivery on an order and linked by an inventory entry: taken, its order line gone, the entry let go of it',
      posted.statusCode === 200 && before === 1 && !(await rowOf('r-m')) && t && t.via === 'trucking-job-change'
      && (await lines()).length === 0 && inv[0] && !inv[0].inv_row_id && (await rowsOn('job-200')).length === 1,
    { posted: posted.statusCode, before, after: await lines(), inv, sent: tab.sent.map(x => [x.method, x.status]) });
    await q('DELETE FROM app_data WHERE key = ANY($1)', [[POKEY, INVKEY]]);
  }
}

(async () => {
  try {
    await H.setUp();
    for (const t of [t8, t9, t10, t11, t12, t13, t14, t15, t16, t17, t18, t23, t25, t30, t31, t32, t33, t34, t35, t36, t37, t38, t39,
      t40, t41, t42, t43, t44, t45, t46, t47, t48, t49, t50, t51, t52, t53, t54, t55, t56]) {
      try { await t(); }
      catch (err) { ok(`${t.name} ran to the end`, false, err.stack); }
    }
  } catch (err) {
    ok('the suite ran', false, err.stack);
  }
  await H.finish('test-trucking-ticket-merge-sql');
})();
