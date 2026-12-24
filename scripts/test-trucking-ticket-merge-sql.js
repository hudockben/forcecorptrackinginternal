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
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-trucking-ticket-merge-sql.js
 *      (schema applied first: auth-schema.sql then neon-schema.sql)
 *
 * Invented, round data only (scripts/lib/ticket-harness.js).
 */

const fs = require('fs');
const path = require('path');
const H = require('./lib/ticket-harness');
const { q, ok, CO, op, put, get, rows, newRid, ticket, same, noStamps, ticketsOf, ticketOf, mirrorOf, rowOf, tombOf,
  rejectsOf, seedTickets, seedRow, seedMirror, ago, HOUR, DAY, NAMES, LH } = H;

const has = (o, k) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, k);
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

(async () => {
  try {
    await H.setUp();
    for (const t of [t8, t9, t10, t11, t12, t13, t14, t15, t16, t17, t18, t23, t25, t30, t31, t32, t33, t34, t35, t36, t37, t38, t39]) {
      try { await t(); }
      catch (err) { ok(`${t.name} ran to the end`, false, err.stack); }
    }
  } catch (err) {
    ok('the suite ran', false, err.stack);
  }
  await H.finish('test-trucking-ticket-merge-sql');
})();
