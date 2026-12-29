#!/usr/bin/env node
'use strict';
/**
 * The trucking ticket endpoint (POST /api/trucking, api/lib/linked-entries.js
 * handlePost) against a real Postgres, through the real handlers:
 *
 *   T1  add, set, remove and restore each write the ticket, its cost row and
 *       its mirror row in one statement (seen between the statement and the
 *       steps after it)
 *   T2  the cost-row part failing: the list unchanged, no receipt
 *   T3  the cost row as the job page's own code leaves it, at each level: the
 *       Trucking tab's input and change listeners lifted from tracker.html,
 *       their row and list writes sent to the real api/daily-rows.js and
 *       api/trucking.js; each mapped field, the job change, the status
 *       stamps, the truck type, a linked row that is not a truck's own; no
 *       link, no row; no job, no row
 *   T4  a set on a ticket linking a deleted row: no row back, the link cleared
 *   T5  rates by level; the row's machine price is the stored rate
 *   T6  expect (Mathis): a write between read and write is a Conflict; without
 *       it, two fields from two connections both stored; another ticket's
 *       write is no miss
 *   T7  TR numbers: two adds at once; a removed number is not given again
 *   T19 the mirror: an op seeds the list from it; the last ticket removed
 *       leaves GET, job_trucks and the truck-rate link without it
 *   T20 answers by level, replays the same
 *   T21 restore: the remover's own, within 24 hours
 *   T22 receipts, notes and tombstones swept; the levels table
 *   T26 two companies holding the same ticket id and row id
 *   T27 numbers too large for their columns
 *   T28 a remove stopped after its statement, finished by its retry
 *   T29 the division from the query only; a PUT outside the four as before
 *   T37 the answer's ticket carries the version written as its _l; a rid
 *       beginning "mathis." from a page is refused
 *   T38 a set of a ticket whose row names an order: its delivery follows
 *   T39 a payroll row is never changed or deleted by a ticket op
 *   T40 the statement's own checks: the linked row changed between read
 *       and write, a write lease held
 *   T41 refusals: an add of a removed id, an Undo whose row was deleted
 *       again or whose job's entries were deleted, a job archived or gone,
 *       a set that changes nothing, a rid sent again with another change
 *   T42 an older mirror sync overtaken by a later write leaves the later
 *       write's mirror: a ticket deleted since is not put back
 *   T43 a stored list of none is the list, never the mirror: an op landing
 *       before an emptying save's mirror sync, or on a list emptied at base
 *       with its mirror row left, does not put the deleted ticket back
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-trucking-ticket-ops-sql.js
 *      (schema applied first: auth-schema.sql then neon-schema.sql)
 *
 * Invented, round data only (scripts/lib/ticket-harness.js).
 */

const H = require('./lib/ticket-harness');
const { q, ok, CO, CO2, isV, LH, op, put, get, rows, newRid, mathisRid, ticket, same, noStamps, strip,
  ticketsOf, ticketOf, mirrorOf, rowOf, tombOf, receiptOf, notesOf, seedTickets, seedMirror, seedRow, sideCount,
  blobOf, DAY, HOUR, NAMES, LISTS } = H;

const has = (o, k) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, k);
const ROW_MONEY = H.ROW_MONEY;
const TOO_LARGE = 'A number in this change is too large to store on a trucking ticket.';

/** Between an op's statement and the steps after it: what the database holds then. */
function atStatement(read) {
  const seen = {};
  LH._afterStatement = async () => { Object.assign(seen, await read()); LH._afterStatement = null; };
  return seen;
}

async function t1() {
  console.log('\nT1 add, set, remove and restore: ticket, cost row and mirror row in one statement');
  await H.clean();
  // add, with a job: the ticket, its row and its mirror row together.
  let seen = atStatement(async () => {
    const list = await ticketsOf('turf');
    const t = list.find(x => x.id === 'tk-1');
    return { t, row: t && t.tr_row_id ? await rowOf(t.tr_row_id) : null, mirror: await mirrorOf('tk-1'), receipt: await receiptOf('turf', 'rid-add-1') };
  });
  const add = await op('turf', { rid: 'rid-add-1', op: 'add', ticket: { id: 'tk-1', driver: 'Driver A', truck_type: 'Tri-Axle 1',
    project_id: 'job-100', date: '2026-12-01', material_hauled: 'Stone', loads: '10', rate: '100', hours: '5' } }, { as: 't_l2' });
  ok('add: 200 with the ticket and its version', add.statusCode === 200 && add.body.ok === true && isV(add.body.version)
    && add.body.ticket && add.body.ticket.id === 'tk-1', [add.statusCode, add.body]);
  ok('add: in the statement, the ticket (TR-0001, linked), its row and its mirror row are all there, the receipt pending',
    seen.t && seen.t.tr_number === 'TR-0001' && seen.row && seen.mirror && seen.mirror.tr_row_id === seen.t.tr_row_id
      && seen.receipt && seen.receipt.reason === 'pending', seen);
  const t = await ticketOf('turf', 'tk-1');
  const row = t && t.tr_row_id ? await rowOf(t.tr_row_id) : null;
  ok('add: the row is the truck\'s own (Trucking, the truck, its rate, hours and loads), with an id made by the server',
    row && row.job_class === 'Trucking' && row.equipment === 'Tri-Axle 1' && Number(row.equip_unit_cost) === 100
      && Number(row.equip_hours) === 5 && Number(row.quantity) === 10 && row.project_id === 'job-100' && /^tr-/.test(row.row_id)
      && row.employee === 'Driver A' && !row.cost_code && !row.sub_code, row);
  ok('add: stamped _c, _t, _e and _l with the version', t && t._c === add.body.version && t._t === add.body.version
    && t._e === add.body.version && t._l === add.body.version && !has(t, '_a'), t);
  ok('add: the receipt settled after the steps', (await receiptOf('turf', 'rid-add-1') || {}).reason === 'applied');
  ok('add: a history note (trucking_was)', (await notesOf('turf', 'tk-1')).length === 1);

  // set: the row and the mirror row with the ticket.
  seen = atStatement(async () => ({ t: await ticketOf('turf', 'tk-1'), row: await rowOf(t.tr_row_id), mirror: await mirrorOf('tk-1') }));
  const set = await op('turf', { op: 'set', id: 'tk-1', fields: { loads: '12' } }, { as: 't_l2' });
  ok('set: 200', set.statusCode === 200 && isV(set.body.version), set.body);
  ok('set: in the statement, the ticket, the row\'s loads and the mirror\'s loads moved together',
    seen.t && seen.t.loads === '12' && seen.row && Number(seen.row.quantity) === 12 && seen.mirror && Number(seen.mirror.loads) === 12, seen);
  const t2 = await ticketOf('turf', 'tk-1');
  ok('set: _t and _e moved, _c kept', t2._t === set.body.version && t2._e === set.body.version && t2._c === add.body.version, t2);

  // remove: ticket, row and mirror row gone, both tombstones written.
  const rmRid = newRid();
  seen = atStatement(async () => ({ t: await ticketOf('turf', 'tk-1'), row: await rowOf(t.tr_row_id), mirror: await mirrorOf('tk-1'),
    tomb: await tombOf('trucking_ticket', 'fct_trucking:turf', 'tk-1'), rowTomb: await tombOf('daily_row', 'turf', t.tr_row_id) }));
  const rm = await op('turf', { rid: rmRid, op: 'remove', id: 'tk-1' }, { as: 't_l2' });
  ok('remove: 200, naming the cost row deleted', rm.statusCode === 200 && Array.isArray(rm.body.deleted) && rm.body.deleted[0] === t.tr_row_id, rm.body);
  ok('remove: in the statement, the ticket, its row and its mirror row gone; both tombstones written',
    !seen.t && !seen.row && !seen.mirror && seen.tomb && seen.rowTomb && seen.rowTomb.via === 'trucking-remove'
      && seen.tomb.snapshot && seen.tomb.snapshot.ticket && seen.tomb.snapshot.ticket.id === 'tk-1' && seen.tomb.snapshot.row
      && seen.tomb.snapshot.row.row_id === t.tr_row_id, seen);

  // restore: both back, both tombstones lifted.
  seen = atStatement(async () => ({ t: await ticketOf('turf', 'tk-1'), row: await rowOf(t.tr_row_id), mirror: await mirrorOf('tk-1'),
    tomb: await tombOf('trucking_ticket', 'fct_trucking:turf', 'tk-1'), rowTomb: await tombOf('daily_row', 'turf', t.tr_row_id) }));
  const back = await op('turf', { op: 'restore', id: 'tk-1', of: rmRid }, { as: 't_l2' });
  ok('restore: 200', back.statusCode === 200 && isV(back.body.version), back.body);
  ok('restore: in the statement, the ticket, its row and its mirror row back; both tombstones lifted',
    seen.t && seen.row && seen.mirror && !seen.tomb && !seen.rowTomb && seen.t.tr_row_id === t.tr_row_id, seen);
  const t3 = await ticketOf('turf', 'tk-1');
  ok('restore: _c kept, _r and _t the version', t3 && t3._c === add.body.version && t3._r === back.body.version && t3._t === back.body.version, t3);
}

async function t2() {
  console.log('\nT2 the cost-row part failing leaves the list unchanged and no receipt');
  await H.clean();
  await seedTickets('turf', [ticket('tk-2', { tr_row_id: 'r-2' })]);
  await seedRow({ row_id: 'r-2', project_id: 'job-100' });
  await seedMirror(ticket('tk-2', { tr_row_id: 'r-2' }));
  const before = await blobOf('turf');
  LH._breakRow = true;
  const rid = newRid();
  const set = await op('turf', { rid, op: 'set', id: 'tk-2', fields: { loads: '20' } }, { as: 'admin' });
  const rid2 = newRid();
  const add = await op('turf', { rid: rid2, op: 'add', ticket: { id: 'tk-2b', project_id: 'job-100', driver: 'Driver A' } }, { as: 'admin' });
  LH._breakRow = false;
  const after = await blobOf('turf');
  ok('set and add answer 503 with the row part failing', set.statusCode === 503 && add.statusCode === 503, [set.statusCode, set.body, add.statusCode]);
  ok('the list unchanged (same version and value)', after && after.v === before.v && same(after.value, before.value), [before, after]);
  ok('no receipt for either', !(await receiptOf('turf', rid)) && !(await receiptOf('turf', rid2)));
  ok('the row and the mirror row unchanged', Number((await rowOf('r-2')).quantity) === 10 && Number((await mirrorOf('tk-2')).loads) === 10
    && !(await mirrorOf('tk-2b')));
}

// ── T3: the cost row as the page leaves it ───────────────────────────────
const ROW_FIELDS = ['day', 'employee', 'equipment', 'material', 'quantity', 'equip_hours', 'cost_code', 'sub_code', 'job_class',
  'labor_hours', 'field_type', 'rate', 'equip_unit_cost', 'unit_cost', 'material_cost', 'equip_total_override', 'total_cost_override'];
const rowView = r => (r ? ROW_FIELDS.reduce((o, k) => { o[k] = r[k] == null ? null : String(r[k]); return o; }, {}) : null);
const TICKET_FIELDS = ['driver', 'truck_type', 'project_id', 'date', 'material_hauled', 'loads', 'rate', 'hours', 'status', 'notes', 'cost_code', 'sub_code'];
const ticketView = t => (t ? TICKET_FIELDS.reduce((o, k) => { o[k] = t[k] == null ? '' : String(t[k]); return o; }, {}) : null);
let pn = 0;

/**
 * One edit made twice on twin tickets: by the page's own code (its listener,
 * its row and list saves through the real handlers) and by the endpoint.
 * Answers the two stored rows and tickets.
 */
async function twice({ as, how, field, value, cbValue, opFields, rowExtra = {}, tExtra = {}, link = true, jobOf }) {
  pn++;
  const pid = `pt-${pn}`, sid = `st-${pn}`, prow = `rp-${pn}`, srow = `rs-${pn}`;
  const job = tExtra.project_id !== undefined ? tExtra.project_id : 'job-100';
  const base = ticket(null, Object.assign({ project_id: job }, tExtra));
  const P = Object.assign({}, base, { id: pid, tr_number: `TR-${String(2 * pn).padStart(4, '0')}` }, link && job ? { tr_row_id: prow } : {});
  const S = Object.assign({}, base, { id: sid, tr_number: `TR-${String(2 * pn + 1).padStart(4, '0')}` }, link && job ? { tr_row_id: srow } : {});
  await seedTickets('turf', [P, S]);
  await seedMirror(P); await seedMirror(S);
  if (link && job) {
    await seedRow(Object.assign({ row_id: prow, project_id: job }, rowExtra));
    await seedRow(Object.assign({ row_id: srow, project_id: job }, rowExtra));
  }
  const newJobs = jobOf ? [jobOf('p'), jobOf('s')] : [];
  for (const j of newJobs) await H.seedJob('turf', j);
  // The page: its copy as GET gives it at this level, its jobs' rows as Daily Tracking reads them.
  const g = await get('turf', { as });
  const projects = {};
  if (job) projects[job] = { id: job, dailyRows: link ? [await H.frontRow(prow)] : [] };
  for (const j of newJobs) projects[j] = { id: j, dailyRows: [] };
  const kit = H.pageKit({ as, tickets: g.body.truckingEntries, projects });
  if (how === 'input') kit.input(pid, field, value);
  else kit.change(pid, field, value, cbValue !== undefined ? (typeof cbValue === 'function' ? cbValue('p') : cbValue) : undefined);
  await kit.flush();
  // The endpoint, the same edit.
  const fields = typeof opFields === 'function' ? opFields('s') : (opFields || { [field]: value });
  const res = await op('turf', { op: 'set', id: sid, fields }, { as });
  const pt = await ticketOf('turf', pid), st = await ticketOf('turf', sid);
  const prowNow = pt && pt.tr_row_id ? await rowOf(pt.tr_row_id) : null;
  const srowNow = st && st.tr_row_id ? await rowOf(st.tr_row_id) : null;
  return { res, pt, st, prow: prowNow, srow: srowNow, prowOld: await rowOf(prow), srowOld: await rowOf(srow), kit, prowId: prow, srowId: srow };
}
function parity(label, out, { rowsToo = true } = {}) {
  const pv = ticketView(out.pt), sv = ticketView(out.st);
  ok(`${label}: the endpoint answers 200`, out.res.statusCode === 200, [out.res.statusCode, out.res.body]);
  ok(`${label}: the ticket as the page leaves it`, same(pv, sv), { page: pv, endpoint: sv });
  if (rowsToo) ok(`${label}: the cost row as the page leaves it`, same(rowView(out.prow), rowView(out.srow)), { page: rowView(out.prow), endpoint: rowView(out.srow) });
}

async function t3() {
  console.log('\nT3 the cost row as the job page\'s own code leaves it, at each level');
  await H.clean();
  const typed = [['loads', '12'], ['hours', '8'], ['date', '2026-12-02'], ['material_hauled', 'Sand'], ['notes', 'Note 1'], ['rate', '150']];
  for (const as of ['admin', 't_l2', 't_l1', 't_sales']) {
    for (const [field, value] of typed) {
      if (field === 'rate' && as === 't_sales') continue;
      parity(`${as} types ${field}`, await twice({ as, how: 'input', field, value }));
    }
    parity(`${as} picks a driver`, await twice({ as, how: 'change', field: 'driver', value: 'Driver B' }));
    // The truck type: level 3 takes the list's rate with it (the page fills
    // it); below, the page blanks it and the server fills or keeps it.
    parity(`${as} picks a truck type`, await twice({ as, how: 'change', field: 'truck_type', value: 'Lowboy 2',
      opFields: H.TIER[as] === 'full' ? { truck_type: 'Lowboy 2', rate: '120' } : { truck_type: 'Lowboy 2' } }));
    parity(`${as} picks a sub code`, await twice({ as, how: 'change', field: 'sub_code_sel', value: 'Code 1 - Sub 1',
      cbValue: 'CC-1||SC-1', opFields: { cost_code: 'CC-1', sub_code: 'SC-1' } }));
    const st = await twice({ as, how: 'change', field: 'status', value: 'approved' });
    parity(`${as} sets the status`, st);
    ok(`${as} sets the status: stamped on the server with the login's name and the time`,
      st.st && st.st.status_changed_by === NAMES[as] && !Number.isNaN(Date.parse(st.st.status_changed_at))
        && st.pt && st.pt.status_changed_by === NAMES[as], [st.st, st.pt]);
    // The job change: the old row deleted with its tombstone, the codes
    // cleared, a new row on the new job with an id made by the server.
    const jc = await twice({ as, how: 'change', field: 'project_id', value: '', cbValue: w => `job-j${w}-${pn + 1}`,
      tExtra: { cost_code: 'CC-1', sub_code: 'SC-1' }, rowExtra: { cost_code: 'CC-1', sub_code: 'SC-1' },
      opFields: w => ({ project_id: `job-j${w}-${pn + 1}` }), jobOf: w => `job-j${w}-${pn + 1}` });
    ok(`${as} changes the job: 200`, jc.res.statusCode === 200, [jc.res.statusCode, jc.res.body]);
    const pv = Object.assign(ticketView(jc.pt), { project_id: '*' }), sv = Object.assign(ticketView(jc.st), { project_id: '*' });
    ok(`${as} changes the job: the ticket as the page leaves it (codes cleared)`, same(pv, sv) && sv.cost_code === '' && sv.sub_code === '', { pv, sv });
    ok(`${as} changes the job: the new row as the page leaves it`, jc.prow && jc.srow
      && same(rowView(jc.prow), rowView(jc.srow)) && jc.srow.project_id === jc.st.project_id && !jc.srow.cost_code, { page: rowView(jc.prow), endpoint: rowView(jc.srow) });
    ok(`${as} changes the job: the old rows gone, each with its tombstone; the new row's id made by the server and linked`,
      !jc.prowOld && !jc.srowOld && Boolean(await tombOf('daily_row', 'turf', jc.prowId)) && Boolean(await tombOf('daily_row', 'turf', jc.srowId))
        && /^tr-/.test(String(jc.st.tr_row_id)) && (await tombOf('daily_row', 'turf', jc.srowId)).via === 'trucking-job-change', jc.st);
  }
  // Level 1 and 2 on a linked row that is not a truck's own: re-priced from the lists.
  const notTruck = { job_class: 'Driver', labor_hours: 8, rate: 30, equip_unit_cost: 0, equipment: 'Loader 3', equip_hours: 0 };
  for (const as of ['t_l2', 't_l1']) {
    parity(`${as} picks a driver on a linked row that is not a truck's own (re-priced)`,
      await twice({ as, how: 'change', field: 'driver', value: 'Driver B', rowExtra: notTruck, tExtra: { truck_type: 'Loader 3' } }));
    const tt = await twice({ as, how: 'change', field: 'truck_type', value: 'Lowboy 2', rowExtra: notTruck, tExtra: { truck_type: 'Loader 3' },
      opFields: { truck_type: 'Lowboy 2' } });
    parity(`${as} picks a truck type on a linked row that is not a truck's own`, tt);
    ok(`${as}: that row's machine price is the list's, not the ticket's rate`, tt.srow && Number(tt.srow.equip_unit_cost) === 120
      && Number(tt.srow.rate) === 30, tt.srow);
  }
  // A truck's own row at level 1 and 2: rate kept, machine price = the ticket's rate.
  const own = await twice({ as: 't_l2', how: 'change', field: 'driver', value: 'Driver B', rowExtra: { rate: 0, equip_unit_cost: 90 } });
  parity('t_l2 picks a driver on a truck\'s own row', own);
  ok('a truck\'s own row: its rate kept, its machine price the ticket\'s rate', own.srow && Number(own.srow.rate) === 0
    && Number(own.srow.equip_unit_cost) === 100, own.srow);
  // No link: no row. No job: no row.
  const before = Number((await q('SELECT count(*)::int AS n FROM daily_tracking WHERE company_code = $1', [CO]))[0].n);
  const nl = await twice({ as: 't_l2', how: 'input', field: 'loads', value: '14', link: false });
  ok('no link: the ticket set, no row written', nl.res.statusCode === 200 && nl.st.loads === '14' && !nl.st.tr_row_id
    && Number((await q('SELECT count(*)::int AS n FROM daily_tracking WHERE company_code = $1', [CO]))[0].n) === before, nl.res.body);
  const nj = await op('turf', { op: 'add', ticket: { id: 'nj-1', driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: '', loads: '10' } }, { as: 't_l2' });
  ok('no job: an add writes no row and no link', nj.statusCode === 200 && !(await ticketOf('turf', 'nj-1')).tr_row_id
    && Number((await q('SELECT count(*)::int AS n FROM daily_tracking WHERE company_code = $1', [CO]))[0].n) === before, nj.body);
}

async function t4() {
  console.log('\nT4 a set on a ticket linking a deleted row');
  await H.clean();
  await seedTickets('turf', [ticket('tk-4', { tr_row_id: 'r-dead' })]);
  await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
           VALUES ($1, 'daily_row', 'turf', 'r-dead', 'turf', 'deleted', $2::jsonb, 'test.admin', 'daily-delete')`,
    [CO, JSON.stringify({ row_id: 'r-dead', project_id: 'job-100', date: '2026-12-01', job_class: 'Trucking' })]);
  const set = await op('turf', { op: 'set', id: 'tk-4', fields: { loads: '11' } }, { as: 'admin' });
  ok('200; no row put back; the link cleared on the ticket', set.statusCode === 200 && !(await rowOf('r-dead'))
    && !(await ticketOf('turf', 'tk-4')).tr_row_id && (await ticketOf('turf', 'tk-4')).loads === '11', [set.statusCode, set.body]);
}

async function t5() {
  console.log('\nT5 rates by level; the row\'s machine price is the stored rate');
  await H.clean();
  const seed = id => ticket(id, { tr_row_id: 'r-' + id });
  await seedTickets('turf', ['k1', 'k2', 's1', 'f1'].map(seed));
  for (const id of ['k1', 'k2', 's1', 'f1']) await seedRow({ row_id: 'r-' + id, project_id: 'job-100' });
  const blank = await op('turf', { op: 'set', id: 'k1', fields: { rate: '' } }, { as: 't_l2' });
  ok('level 2, a blank rate: the stored rate kept, and named in `rates`', blank.statusCode === 200 && (await ticketOf('turf', 'k1')).rate === '100'
    && blank.body.rates && blank.body.rates.k1 === '100', blank.body);
  const pick = await op('turf', { op: 'set', id: 'k2', fields: { truck_type: 'Lowboy 2' } }, { as: 't_l1' });
  ok('level 1, a truck type with no rate: the list\'s rate for the truck; the row\'s machine price follows',
    pick.statusCode === 200 && (await ticketOf('turf', 'k2')).rate === '120' && Number((await rowOf('r-k2')).equip_unit_cost) === 120, [pick.body, await ticketOf('turf', 'k2')]);
  ok('  priced as the page\'s blank rate asks: no replaced rate kept, the rate answered', !has(await ticketOf('turf', 'k2'), 'rate_was')
    && pick.body.rates && pick.body.rates.k2 === '120', [pick.body, await ticketOf('turf', 'k2')]);
  const back = await op('turf', { op: 'set', id: 'k2', fields: { rate: '100' } }, { as: 't_l1' });
  ok('  the old rate typed back after it (100): kept, on the ticket and its row\'s machine price', back.statusCode === 200
    && (await ticketOf('turf', 'k2')).rate === '100' && Number((await rowOf('r-k2')).equip_unit_cost) === 100, [back.body, await ticketOf('turf', 'k2')]);
  const sr = await op('turf', { op: 'set', id: 's1', fields: { rate: '500' } }, { as: 't_sales' });
  ok('sales sending a rate: 403, nothing changed', sr.statusCode === 403 && (await ticketOf('turf', 's1')).rate === '100', sr.body);
  const st = await op('turf', { op: 'set', id: 's1', fields: { truck_type: 'Lowboy 2' } }, { as: 't_sales' });
  ok('sales picking a truck type: the list\'s rate filled (as the PUT), never sent back', st.statusCode === 200
    && (await ticketOf('turf', 's1')).rate === '120' && !has(st.body.ticket, 'rate') && !has(st.body, 'rates'), st.body);
  const fr = await op('turf', { op: 'set', id: 'f1', fields: { rate: '150' } }, { as: 't_l3' });
  ok('level 3: as sent; the row\'s machine price the stored rate', fr.statusCode === 200 && (await ticketOf('turf', 'f1')).rate === '150'
    && Number((await rowOf('r-f1')).equip_unit_cost) === 150, fr.body);
}

async function t6() {
  console.log('\nT6 expect (Mathis); two connections without it; another ticket\'s write');
  await H.clean();
  await seedTickets('turf', [ticket('a1'), ticket('b1')]);
  const read = await ticketOf('turf', 'a1');
  let fired = false;
  LH._beforeWrite = async () => {
    if (fired) return; fired = true;
    await op('turf', { op: 'set', id: 'a1', fields: { notes: 'Changed between' } }, { as: 'admin' });
  };
  const c = await op('turf', { rid: mathisRid(6), op: 'set', id: 'a1', fields: { loads: '30' }, expect: read }, { as: 'admin', mathis: true });
  ok('a write between read and write: 409 Conflict with the ticket as it is now', c.statusCode === 409 && c.body.error === 'Conflict'
    && c.body.ticket && c.body.ticket.notes === 'Changed between' && (await ticketOf('turf', 'a1')).loads === '10', [c.statusCode, c.body]);
  fired = false;
  LH._beforeWrite = async () => {
    if (fired) return; fired = true;
    await op('turf', { op: 'set', id: 'a1', fields: { hours: '9' } }, { as: 't_l2b' });
  };
  const two = await op('turf', { op: 'set', id: 'a1', fields: { loads: '31' } }, { as: 't_l2' });
  const a = await ticketOf('turf', 'a1');
  ok('without expect: two fields from two connections both stored', two.statusCode === 200 && a.loads === '31' && a.hours === '9', [two.body, a]);
  fired = false;
  LH._beforeWrite = async () => {
    if (fired) return; fired = true;
    await op('turf', { op: 'set', id: 'b1', fields: { notes: 'Other ticket' } }, { as: 'admin' });
  };
  const read2 = await ticketOf('turf', 'a1');
  const other = await op('turf', { rid: mathisRid(7), op: 'set', id: 'a1', fields: { loads: '32' }, expect: read2 }, { as: 'admin', mathis: true });
  LH._beforeWrite = null;
  ok('another ticket\'s write (moving _l) is no miss: 200', other.statusCode === 200 && (await ticketOf('turf', 'a1')).loads === '32'
    && (await ticketOf('turf', 'b1')).notes === 'Other ticket', [other.statusCode, other.body]);
  const pageExpect = await op('turf', { op: 'set', id: 'a1', fields: { loads: '33' }, expect: read2 }, { as: 'admin' });
  ok('expect from a page (no Mathis rid): 400', pageExpect.statusCode === 400, pageExpect.body);
}

async function t7() {
  console.log('\nT7 TR numbers');
  await H.clean();
  let fired = false;
  LH._beforeWrite = async () => {
    if (fired) return; fired = true;
    await op('turf', { op: 'add', ticket: { id: 'n2', driver: 'Driver B' } }, { as: 'admin' });
  };
  const a = await op('turf', { op: 'add', ticket: { id: 'n1', driver: 'Driver A' } }, { as: 'admin' });
  LH._beforeWrite = null;
  const nums = (await ticketsOf('turf')).map(t => t.tr_number).sort();
  ok('two adds at once: two numbers', a.statusCode === 200 && same(nums, ['TR-0001', 'TR-0002']), nums);
  const newest = (await ticketsOf('turf')).find(t => t.tr_number === 'TR-0002');
  const rmRid = newRid();
  const rm = await op('turf', { rid: rmRid, op: 'remove', id: newest.id }, { as: 'admin' });
  const add3 = await op('turf', { op: 'add', ticket: { id: 'n3', driver: 'Driver A' } }, { as: 'admin' });
  ok('the newest removed, then an add: not its number', rm.statusCode === 200 && add3.statusCode === 200 && (await ticketOf('turf', 'n3')).tr_number === 'TR-0003',
    await ticketOf('turf', 'n3'));
  const back = await op('turf', { op: 'restore', id: newest.id, of: rmRid }, { as: 'admin' });
  const all = (await ticketsOf('turf')).map(t => t.tr_number);
  ok('the removed one restored: no number shared', back.statusCode === 200 && new Set(all).size === all.length && all.length === 3, all);
}

async function t19() {
  console.log('\nT19 the mirror: seeding the list, and the last ticket removed');
  await H.clean();
  await seedRow({ row_id: 'r-m1', project_id: 'job-100' });
  await seedMirror(ticket('m1', { tr_row_id: 'r-m1' }));
  await seedMirror(ticket('m2', { tr_number: 'TR-0002' }));
  const set = await op('turf', { op: 'set', id: 'm1', fields: { loads: '15' } }, { as: 'admin' });
  const list = await ticketsOf('turf');
  ok('no blob row: an op reads the mirror, writes the list with both tickets', set.statusCode === 200 && list.length === 2
    && list.find(t => t.id === 'm1').loads === '15' && list.find(t => t.id === 'm2'), [set.body, list]);
  await op('turf', { op: 'remove', id: 'm2' }, { as: 'admin' });
  const last = await op('turf', { op: 'remove', id: 'm1' }, { as: 'admin' });
  const g = await get('turf', { as: 'admin' });
  ok('the last ticket removed by an op: GET has none, the mirror none', last.statusCode === 200 && g.body.truckingEntries.length === 0
    && !(await mirrorOf('m1')) && !(await mirrorOf('m2')), g.body);
  const dm = require('../api/lib/daily-money');
  const kctx = await dm.readKeeperContext(H.SQL, { companyCode: CO, division: 'turf', projectId: 'job-100', rows: [{ id: 'r-m1' }], newRows: false });
  ok('…and the truck-rate link without it', !kctx.links.has('r-m1'));
  const ops = require('../api/lib/mathis-data/ops');
  const jt = ops.datasets.find(d => d.key === 'job_trucks');
  const jr = await jt.load({ sql: H.SQL, companyCode: CO }, { divisions: ['turf'] });
  ok('…and job_trucks without it', Array.isArray(jr.rows) && jr.rows.length === 0, jr.rows);
  // An old tab's save removing the last one.
  await H.clean();
  await seedTickets('turf', [ticket('m3')]);
  await seedMirror(ticket('m3'));
  const p = await put('turf', [], { as: 'admin', force: true });
  const g2 = await get('turf', { as: 'admin' });
  const jr2 = await jt.load({ sql: H.SQL, companyCode: CO }, { divisions: ['turf'] });
  ok('an old tab\'s save of none (?force=1): GET, the mirror and job_trucks without it', p.statusCode === 200
    && g2.body.truckingEntries.length === 0 && !(await mirrorOf('m3')) && jr2.rows.length === 0, [p.statusCode, p.body, g2.body]);
}

async function t20() {
  console.log('\nT20 answers by level');
  await H.clean();
  await seedTickets('turf', [ticket('a20', { tr_row_id: 'r-a20', rate_was: '90' })]);
  await seedRow({ row_id: 'r-a20', project_id: 'job-100' });
  const rid = newRid();
  const s = await op('turf', { rid, op: 'set', id: 'a20', fields: { loads: '16' } }, { as: 't_sales' });
  const noMoney = r => r && !ROW_MONEY.some(k => has(r, k));
  ok('sales: the ticket without rate and rate_was, the row without money or people keys', s.statusCode === 200 && s.body.ticket
    && !has(s.body.ticket, 'rate') && !has(s.body.ticket, 'rate_was') && noMoney(s.body.row) && !has(s.body.row, 'employee'), s.body);
  ok('…never _r, _a or _ab', !['_r', '_a', '_ab'].some(k => has(s.body.ticket, k)));
  const again = await op('turf', { rid, op: 'set', id: 'a20', fields: { loads: '16' } }, { as: 't_sales' });
  ok('sales replay: replayed, redacted the same', again.statusCode === 200 && again.body.replayed === true && !has(again.body.ticket, 'rate')
    && noMoney(again.body.row), again.body);
  const receipt = await receiptOf('turf', rid);
  ok('the receipt keeps the answer whole', receipt && receipt.snapshot.answer.ticket.rate === '100' && has(receipt.snapshot.answer.row, 'equip_unit_cost'), receipt && receipt.snapshot);
  const l2 = await op('turf', { op: 'set', id: 'a20', fields: { loads: '17' } }, { as: 't_l2' });
  ok('level 2: the ticket with its rate, the row without money keys', l2.statusCode === 200 && l2.body.ticket.rate === '100' && noMoney(l2.body.row), l2.body);
  const l3 = await op('turf', { op: 'set', id: 'a20', fields: { loads: '18' } }, { as: 't_l3' });
  ok('level 3: the row with its money', l3.statusCode === 200 && l3.body.row && has(l3.body.row, 'equip_unit_cost') && !has(l3.body, 'rates'), l3.body);
  const other = await op('turf', { rid, op: 'set', id: 'a20', fields: { loads: '16' } }, { as: 't_l2' });
  ok('the same rid from another login: 409 Refused', other.statusCode === 409 && other.body.error === 'Refused', other.body);
}

async function t21() {
  console.log('\nT21 restore: the remover\'s own, within 24 hours');
  await H.clean();
  await seedTickets('turf', [ticket('r1'), ticket('r2', { tr_number: 'TR-0002' })]);
  const rm1 = newRid(), rm2 = newRid();
  await op('turf', { rid: rm1, op: 'remove', id: 'r1' }, { as: 't_l2' });
  await op('turf', { rid: rm2, op: 'remove', id: 'r2' }, { as: 't_l2' });
  const other = await op('turf', { op: 'restore', id: 'r1', of: rm1 }, { as: 't_l2b' });
  ok('another login\'s Undo: refused, nothing written', other.statusCode === 409 && !(await ticketOf('turf', 'r1')), other.body);
  const wrongOf = await op('turf', { op: 'restore', id: 'r1', of: rm2 }, { as: 't_l2' });
  ok('an Undo naming another delete: refused', wrongOf.statusCode === 409 && !(await ticketOf('turf', 'r1')), wrongOf.body);
  await q(`UPDATE record_tombstones SET deleted_at = NOW() - interval '25 hours' WHERE company_code = $1 AND kind = 'trucking_ticket' AND record_id = 'r2'`, [CO]);
  const old = await op('turf', { op: 'restore', id: 'r2', of: rm2 }, { as: 't_l2' });
  ok('a 25-hour-old delete: refused', old.statusCode === 409 && !(await ticketOf('turf', 'r2')), old.body);
  const mine = await op('turf', { op: 'restore', id: 'r1', of: rm1 }, { as: 't_l2' });
  ok('the remover within 24 hours: back', mine.statusCode === 200 && Boolean(await ticketOf('turf', 'r1')), mine.body);
  const l1 = await op('turf', { op: 'restore', id: 'r2', of: rm2 }, { as: 't_l1' });
  ok('level 1: 403', l1.statusCode === 403, l1.body);
}

async function t22() {
  console.log('\nT22 receipts, notes and tombstones swept; the levels table');
  await H.clean();
  const ins = (kind, scope, id, age, via = 'op') => q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
    VALUES ($1, $2, $3, $4, 'turf', 'applied', '{}'::jsonb, NOW() - $5::interval, 'test.admin', $6)`, [CO, kind, scope, id, age, via]);
  await ins('trucking_req', 'fct_trucking:turf', 'old-receipt', '3 days');
  await ins('trucking_req', 'fct_trucking:turf', 'new-receipt', '1 hour');
  await ins('trucking_was', 'fct_trucking:turf@2026-12-01T00:00:00.000000Z', 'old-note', '49 hours');
  await ins('trucking_was', 'fct_trucking:turf@2026-12-02T00:00:00.000000Z', 'new-note', '1 hour');
  await ins('trucking_ticket', 'fct_trucking:turf', 'old-tomb', '31 days', 'trucking-remove');
  await ins('trucking_ticket', 'fct_trucking:turf', 'new-tomb', '29 days', 'trucking-remove');
  const card = 'a'.repeat(32);
  await ins('trucking_req', 'fct_trucking:turf', `mathis.${card}.1`, '3 days', 'mathis');
  await q(`INSERT INTO mathis_actions (id, company_code, user_id, username, source_text, kind, verb, division, status, card, expires_at)
           VALUES ($1, $2, $3, 'test.admin', 'Change a ticket', 'trucking_ticket', 'edit', 'turf', 'interrupted', '{}'::jsonb, NOW() + interval '1 day')`,
    [card, CO, H.USER_IDS.admin]).catch(err => console.log('    (mathis_actions seed: ' + err.message + ')'));
  const fake = { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  await H.sweepCron({ method: 'GET', query: {}, headers: { authorization: 'Bearer ' + process.env.CRON_SECRET } }, fake);
  const left = async id => Boolean((await q('SELECT 1 FROM record_tombstones WHERE company_code = $1 AND record_id = $2', [CO, id])).length);
  ok('the cron answers', fake.statusCode === 200, fake.body);
  ok('a 3-day-old trucking_req receipt and a 49-hour-old trucking_was note swept', !(await left('old-receipt')) && !(await left('old-note')), fake.body);
  ok('a fresh receipt and note kept', (await left('new-receipt')) && (await left('new-note')));
  ok('a 3-day-old receipt of an interrupted Mathis card kept', await left(`mathis.${card}.1`));
  ok('trucking_ticket tombstones swept after 30 days, kept before', !(await left('old-tomb')) && (await left('new-tomb')) && fake.body && fake.body.linkedTombstonesSwept >= 1, fake.body);

  // The levels table (pages; Mathis rids).
  await H.clean();
  await seedTickets('turf', [ticket('lv-1')]);
  await seedTickets('kiewit', [ticket('lv-k', { project_id: 'job-700' })]);
  const cases = [
    ['turf sales: set', 'turf', 't_sales', { op: 'set', id: 'lv-1', fields: { notes: 'x1' } }, 200],
    ['turf sales: add', 'turf', 't_sales', { op: 'add', ticket: { id: 'lv-s' } }, 403],
    ['kiewit sales: set', 'kiewit', 'k_sales', { op: 'set', id: 'lv-k', fields: { notes: 'x2' } }, 403],
    ['level 1: set', 'turf', 't_l1', { op: 'set', id: 'lv-1', fields: { notes: 'x3' } }, 200],
    ['level 1: add', 'turf', 't_l1', { op: 'add', ticket: { id: 'lv-a1' } }, 403],
    ['level 1: remove', 'turf', 't_l1', { op: 'remove', id: 'lv-1' }, 403],
    ['level 2: add', 'turf', 't_l2', { op: 'add', ticket: { id: 'lv-a2' } }, 200],
    ['level 3: add', 'turf', 't_l3', { op: 'add', ticket: { id: 'lv-a3' } }, 200],
    ['mansio level 2: add', 'mansio', 'm_l2', { op: 'add', ticket: { id: 'lv-m2', project_id: 'job-800' } }, 200],
  ];
  for (const [label, d, as, body, want] of cases) {
    const r = await op(d, body, { as });
    ok(`${label}: ${want}`, r.statusCode === want, [r.statusCode, r.body]);
  }
  const m1 = await op('turf', { rid: mathisRid(21), op: 'set', id: 'lv-1', fields: { notes: 'x4' } }, { as: 't_l1', mathis: true });
  const m2 = await op('turf', { rid: mathisRid(22), op: 'set', id: 'lv-1', fields: { notes: 'x5' } }, { as: 't_l2', mathis: true });
  const m3 = await op('turf', { rid: mathisRid(23), op: 'set', id: 'lv-1', fields: { notes: 'x6' } }, { as: 't_sales', mathis: true });
  ok('a Mathis rid: level 1 403, sales 403, level 2 200', m1.statusCode === 403 && m3.statusCode === 403 && m2.statusCode === 200, [m1.body, m2.body, m3.body]);
  const forged = await op('turf', { rid: mathisRid(24), op: 'set', id: 'lv-1', fields: { notes: 'x7' } }, { as: 'admin' });
  ok('a Mathis rid from a page: 400', forged.statusCode === 400, forged.body);
  const own = await op('turf', { op: 'set', id: 'lv-1', fields: { tr_row_id: 'r-x' } }, { as: 'admin' });
  const own2 = await op('turf', { op: 'set', id: 'lv-1', fields: { status_changed_by: 'Someone' } }, { as: 'admin' });
  const own3 = await op('turf', { op: 'set', id: 'lv-1', fields: { _c: 'x' } }, { as: 'admin' });
  ok('a server-own field in `fields` (the link, a status stamp, a stamp): 400', own.statusCode === 400 && own2.statusCode === 400 && own3.statusCode === 400,
    [own.body, own2.body, own3.body]);
  const arch = await op('turf', { op: 'add', ticket: { id: 'lv-arch', project_id: 'job-arch' } }, { as: 'admin' });
  const gone = await op('turf', { op: 'add', ticket: { id: 'lv-gone', project_id: 'job-none' } }, { as: 'admin' });
  ok('an add on an archived job, or on one not on the list: refused with words, nothing written', arch.statusCode === 409 && gone.statusCode === 409
    && !(await ticketOf('turf', 'lv-arch')) && !(await ticketOf('turf', 'lv-gone')) && typeof arch.body.detail === 'string', [arch.body, gone.body]);
}

async function t26() {
  console.log('\nT26 two companies holding the same ticket id and row id');
  await H.clean();
  // Company B: ticket T, its mirror row, and daily row R (row ids are one space).
  await seedTickets('turf', [ticket('T', { tr_row_id: 'R' })], CO2);
  await seedMirror(ticket('T', { tr_row_id: 'R' }), 'turf', CO2);
  await seedRow({ row_id: 'R', project_id: 'job-100' }, CO2);
  // Company A: a ticket T naming R.
  await seedTickets('turf', [ticket('T', { tr_row_id: 'R' })]);
  const bRow = JSON.stringify(await rowOf('R', CO2)), bMirror = JSON.stringify(await mirrorOf('T', CO2));
  const unchanged = async () => JSON.stringify(await rowOf('R', CO2)) === bRow && JSON.stringify(await mirrorOf('T', CO2)) === bMirror;
  const s = await op('turf', { op: 'set', id: 'T', fields: { loads: '19' } }, { as: 'admin' });
  ok('A\'s set: 200; B\'s row and B\'s mirror row unchanged', s.statusCode === 200 && await unchanged(), s.body);
  const jc = await op('turf', { op: 'set', id: 'T', fields: { project_id: 'job-200' } }, { as: 'admin' });
  ok('A\'s job change: 200; B\'s row and mirror row unchanged', jc.statusCode === 200 && await unchanged() && Boolean(await rowOf('R', CO2)), jc.body);
  const p = await put('turf', [Object.assign(await ticketOf('turf', 'T'), { notes: 'Whole save' })], { as: 'admin' });
  ok('A\'s whole PUT: B\'s mirror row unchanged', p.statusCode === 200 && await unchanged(), p.body);
  const rm = await op('turf', { op: 'remove', id: 'T' }, { as: 'admin' });
  ok('A\'s remove: B\'s row and mirror row unchanged', rm.statusCode === 200 && await unchanged() && Boolean(await rowOf('R', CO2)), rm.body);
  ok('B\'s list unchanged', (await ticketsOf('turf', CO2)).length === 1 && (await ticketOf('turf', 'T', CO2)).loads === '10');
}

async function t27() {
  console.log('\nT27 numbers too large for their columns');
  await H.clean();
  await seedTickets('turf', [ticket('z1', { tr_row_id: 'r-z1' })]);
  await seedRow({ row_id: 'r-z1', project_id: 'job-100' });
  await seedMirror(ticket('z1', { tr_row_id: 'r-z1' }));
  const before = await blobOf('turf');
  const r1 = newRid(), r2 = newRid();
  const a = await op('turf', { rid: r1, op: 'set', id: 'z1', fields: { rate: '1000000' } }, { as: 'admin' });
  const b = await op('turf', { rid: r2, op: 'set', id: 'z1', fields: { loads: '100000000' } }, { as: 'admin' });
  ok('rate 1,000,000 and loads 100,000,000: 400 with the sentence', a.statusCode === 400 && b.statusCode === 400
    && a.body.detail === TOO_LARGE && b.body.detail === TOO_LARGE, [a.body, b.body]);
  const after = await blobOf('turf');
  ok('blob, row and mirror unchanged; no receipt', after.v === before.v && Number((await rowOf('r-z1')).equip_unit_cost) === 100
    && Number((await mirrorOf('z1')).loads) === 10 && !(await receiptOf('turf', r1)) && !(await receiptOf('turf', r2)));
  const fits = await op('turf', { op: 'set', id: 'z1', fields: { rate: '999999.99' } }, { as: 'admin' });
  ok('a rate that fits: stored', fits.statusCode === 200 && (await ticketOf('turf', 'z1')).rate === '999999.99', fits.body);
}

async function t28() {
  console.log('\nT28 a remove stopped after its statement, finished by its retry');
  await H.clean();
  await q(`DELETE FROM app_data WHERE key = $1`, [`${CO}:fct_purchase_orders:turf`]);
  const po = { id: 'po-1', po_number: 'PO-0001', project_id: 'job-100', cost_code: 'Trucking', sub_code: 'Haul', title: 'Test Stone',
    supplier: 'Supplier A', status: 'ordered', date_created: '2026-12-01', lines: [] };
  const made = await H.poSync.upsertPO(H.SQL, { companyCode: CO, division: 'turf', po, username: 'test.admin', userId: H.USER_IDS.admin, via: 'po-save' });
  const post = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-100', row: { id: 'r-po', date: '2026-12-01',
    job_class: 'Trucking', employee: 'Driver A', equipment: 'Tri-Axle 1', equip_unit_cost: '100', equip_hours: '5', material: 'Test Stone',
    supplier: 'Supplier A', po_num: 'PO-0001', units_purchased: '10', unit_cost: '5', material_cost: '50', quantity: '10' } }, { as: 'admin' });
  const orderOf = async () => (await H.poSync.readPOBlob(H.SQL, `${CO}:fct_purchase_orders:turf`)).list.find(p => p.id === 'po-1');
  const line = async () => ((await orderOf()).lines || []).find(l => String(l.po_row_id) === 'r-po');
  ok('(the row naming PO-0001 is a delivery on it)', made && made.ok && post.statusCode === 200 && Boolean(await line()), [made, post.body]);
  await seedTickets('turf', [ticket('p1', { tr_row_id: 'r-po' })]);
  const rid = newRid();
  LH._afterStatement = async () => { LH._afterStatement = null; throw new Error('stopped after the statement'); };
  const first = await op('turf', { rid, op: 'remove', id: 'p1' }, { as: 'admin' });
  ok('(the first send stops after its statement: the receipt pending, the delivery still counted)', first.statusCode !== 200
    && (await receiptOf('turf', rid) || {}).reason === 'pending' && Boolean(await line()) && !(await ticketOf('turf', 'p1')), [first.statusCode, first.body]);
  const again = await op('turf', { rid, op: 'remove', id: 'p1' }, { as: 'admin' });
  ok('the same rid again: replayed', again.statusCode === 200 && again.body.replayed === true, again.body);
  ok('the order no longer counts the delivery', !(await line()), (await orderOf()).lines);
  ok('the receipt no longer pending', (await receiptOf('turf', rid) || {}).reason === 'applied');
  // An old tab's save of that row: refused as a row deleted here, not "removed with PO-0001".
  const old = await rows('PUT', '/api/daily-rows?division=turf&id=r-po', { projectId: 'job-100', row: { id: 'r-po', date: '2026-12-01',
    job_class: 'Trucking', employee: 'Driver A', po_num: 'PO-0001', quantity: '11' } }, { as: 'admin' });
  ok('an old tab\'s save of the deleted row: 409 "This cost row was removed", naming no order', old.statusCode === 409
    && old.body.error === 'This cost row was removed' && !(await rowOf('r-po')), [old.statusCode, old.body]);
}

async function t29() {
  console.log('\nT29 the division from the query only');
  await H.clean();
  const before = await H.sideCount();
  const body = { rid: newRid(), op: 'add', division: 'turf', ticket: { id: 'dv-1' } };
  const noQ = await H.truck('POST', '/api/trucking', body, { as: 'admin' });
  const typo = await H.truck('POST', '/api/trucking?division=turff', body, { as: 'admin' });
  const dust = await H.truck('POST', '/api/trucking?division=dust', body, { as: 'admin' });
  ok('the division only in the body, misspelled, or dust: 400 each', noQ.statusCode === 400 && typo.statusCode === 400 && dust.statusCode === 400,
    [noQ.statusCode, noQ.body, typo.statusCode, dust.statusCode]);
  const caps = await H.truck('POST', '/api/trucking?division=Turf', body, { as: 'admin' });
  ok('…and in capitals (Turf): 400', caps.statusCode === 400, [caps.statusCode, caps.body]);
  ok('nothing written', (await H.sideCount()) === before && !(await blobOf('turf')) && !(await blobOf('dust')));
  const list = [ticket('d1', { project_id: '' })];
  const p = await put('dust', list, { as: 'admin' });
  const stored = await blobOf('dust');
  ok('a whole PUT for dust: answered and stored as before (the list as sent, no stamps)', p.statusCode === 200 && same(p.body, { ok: true })
    && stored && same(stored.value, list), [p.statusCode, p.body, stored && stored.value]);
  await q(`DELETE FROM app_data WHERE key = $1`, [`${CO}:fct_trucking:dust`]);
  await q(`DELETE FROM trucking_entries WHERE company_code = $1 AND division = 'dust'`, [CO]);
}

async function t37() {
  console.log('\nT37 the answer\'s ticket as stored; rids of Mathis\'s own');
  await H.clean();
  await seedTickets('turf', [ticket('a1', { project_id: '' })]);
  const add = await op('turf', { op: 'add', ticket: { id: 'a2', driver: 'Driver A' } }, { as: 'admin' });
  const set = await op('turf', { op: 'set', id: 'a1', fields: { hours: '6' } }, { as: 't_sales' });
  const rmRid = newRid();
  await op('turf', { rid: rmRid, op: 'remove', id: 'a2' }, { as: 'admin' });
  const back = await op('turf', { op: 'restore', id: 'a2', of: rmRid }, { as: 'admin' });
  for (const [label, r] of [['add', add], ['set (sales)', set], ['restore', back]]) {
    ok(`${label}: the ticket's _l is the version written, as stored`, r.statusCode === 200 && r.body.ticket && r.body.ticket._l === r.body.version
      && r.body.ticket._t === r.body.version, [r.statusCode, r.body]);
  }
  const page = await op('turf', { rid: 'mathis.x.1', op: 'set', id: 'a1', fields: { notes: 'x' } }, { as: 't_l1' });
  ok('a page\'s rid beginning "mathis." (not a card\'s shape): 400, nothing written', page.statusCode === 400 && (await ticketOf('turf', 'a1')).notes === '',
    [page.statusCode, page.body]);
}

async function t38() {
  console.log('\nT38 a set of a ticket whose row names an order: its delivery follows');
  await H.clean();
  await q(`DELETE FROM app_data WHERE key = $1`, [`${CO}:fct_purchase_orders:turf`]);
  const po = { id: 'po-1', po_number: 'PO-0001', project_id: 'job-100', cost_code: 'Trucking', sub_code: 'Haul', title: 'Test Stone',
    supplier: 'Supplier A', status: 'ordered', date_created: '2026-12-01', lines: [] };
  await H.poSync.upsertPO(H.SQL, { companyCode: CO, division: 'turf', po, username: 'test.admin', userId: H.USER_IDS.admin, via: 'po-save' });
  for (const id of ['r-pa', 'r-ps']) {
    await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-100', row: { id, date: '2026-12-01', job_class: 'Trucking',
      employee: 'Driver A', equipment: 'Tri-Axle 1', equip_unit_cost: '100', equip_hours: '5', material: 'Test Stone', supplier: 'Supplier A',
      po_num: 'PO-0001', units_purchased: '10', unit_cost: '5', material_cost: '50', quantity: '10' } }, { as: 'admin' });
  }
  await seedTickets('turf', [ticket('tpa', { tr_row_id: 'r-pa' }), ticket('tps', { tr_number: 'TR-0002', tr_row_id: 'r-ps' })]);
  const lineOf = async rowId => ((await H.poSync.readPOBlob(H.SQL, `${CO}:fct_purchase_orders:turf`)).list.find(p => p.id === 'po-1').lines || [])
    .find(l => String(l.po_row_id) === rowId);
  ok('(both rows are deliveries on PO-0001)', Boolean(await lineOf('r-pa')) && Boolean(await lineOf('r-ps')));
  // The page's path: the ticket's fields typed, its row saved (daily-rows PUT).
  const g = await get('turf', { as: 'admin' });
  const kit = H.pageKit({ as: 'admin', tickets: g.body.truckingEntries, projects: { 'job-100': { id: 'job-100', dailyRows: [await H.frontRow('r-pa'), await H.frontRow('r-ps')] } } });
  kit.input('tpa', 'date', '2026-12-05');
  kit.change('tpa', 'driver', 'Driver B', 'Driver B');
  await kit.flush();
  const s = await op('turf', { op: 'set', id: 'tps', fields: { date: '2026-12-05', driver: 'Driver B' } }, { as: 'admin' });
  const pl = await lineOf('r-pa'), sl = await lineOf('r-ps');
  ok('(the page\'s path moves its delivery: date and driver)', pl && pl.date === '2026-12-05' && pl.employee === 'Driver B', pl);
  ok('the endpoint\'s set moves its delivery the same way, and answers the order', s.statusCode === 200 && sl && sl.date === '2026-12-05'
    && sl.employee === 'Driver B' && s.body.po && Array.isArray(s.body.po.orders) && s.body.po.orders.some(o => o.id === 'po-1'), [s.body, sl]);
}

async function t39() {
  console.log('\nT39 a payroll row is never changed or deleted by a ticket op');
  await H.clean();
  const [ts] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date)
                        VALUES ($1, $2, 'test.l2', 'daily', '2026-12-10') RETURNING id`, [CO, H.USER_IDS.t_l2]);
  try {
    for (const id of ['r-pay1', 'r-pay2', 'r-pay3']) {
      await seedRow({ row_id: id, project_id: 'job-100' });
      await q('UPDATE daily_tracking SET timesheet_entry_id = $2 WHERE row_id = $1', [id, ts.id]);
    }
    await seedTickets('turf', [ticket('y1', { tr_row_id: 'r-pay1' }), ticket('y2', { tr_number: 'TR-0002', tr_row_id: 'r-pay2' }),
      ticket('y3', { tr_number: 'TR-0003', tr_row_id: 'r-pay3' })]);
    const before = JSON.stringify(await q(`SELECT * FROM daily_tracking WHERE row_id = ANY($1) ORDER BY row_id`, [['r-pay1', 'r-pay2', 'r-pay3']]));
    const s = await op('turf', { op: 'set', id: 'y1', fields: { loads: '19', hours: '9', driver: 'Driver B' } }, { as: 'admin' });
    const jc = await op('turf', { op: 'set', id: 'y2', fields: { project_id: 'job-200' } }, { as: 'admin' });
    const rm = await op('turf', { op: 'remove', id: 'y3' }, { as: 'admin' });
    const after = JSON.stringify(await q(`SELECT * FROM daily_tracking WHERE row_id = ANY($1) ORDER BY row_id`, [['r-pay1', 'r-pay2', 'r-pay3']]));
    ok('a set, a job change and a remove: 200 each', s.statusCode === 200 && jc.statusCode === 200 && rm.statusCode === 200, [s.body, jc.body, rm.body]);
    ok('the payroll rows are as they were, none deleted, no tombstone', after === before
      && !(await tombOf('daily_row', 'turf', 'r-pay2')) && !(await tombOf('daily_row', 'turf', 'r-pay3')), { before, after });
  } finally {
    await q('DELETE FROM daily_tracking WHERE timesheet_entry_id = $1', [ts.id]);
    await q('DELETE FROM timesheet_entries WHERE id = $1', [ts.id]);
  }
}

async function t40() {
  console.log('\nT40 the statement\'s own checks');
  await H.clean();
  // The linked row deleted between the op's read and its write (nothing on
  // the list moves): the op reads again and lets go of the link.
  await seedTickets('turf', [ticket('c1', { tr_row_id: 'r-c1' })]);
  await seedRow({ row_id: 'r-c1', project_id: 'job-100' });
  let fired = false;
  LH._beforeWrite = async ({ attempt }) => {
    if (fired || attempt !== 0) return;
    fired = true;
    await q(`DELETE FROM daily_tracking WHERE row_id = 'r-c1' AND company_code = $1`, [CO]);
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
             VALUES ($1, 'daily_row', 'turf', 'r-c1', 'turf', 'deleted', '{}'::jsonb, 'test.admin', 'delete')`, [CO]);
  };
  const s = await op('turf', { op: 'set', id: 'c1', fields: { loads: '12' } }, { as: 'admin' });
  LH._beforeWrite = null;
  const c1 = await ticketOf('turf', 'c1');
  ok('the row deleted between read and write: the set lands on a fresh read, the link let go of, no row back', s.statusCode === 200 && fired
    && c1.loads === '12' && !c1.tr_row_id && !(await rowOf('r-c1')) && !s.body.row, [s.body, c1]);
  // The linked row changed (not deleted) between the op's read and its
  // write: the op reads it again, so its row is the row as it now stands.
  await seedTickets('turf', [ticket('c3', { tr_row_id: 'r-c3' })]);
  await seedRow({ row_id: 'r-c3', project_id: 'job-100' });
  fired = false;
  LH._beforeWrite = async ({ attempt }) => {
    if (fired || attempt !== 0) return;
    fired = true;
    await q(`UPDATE daily_tracking SET equip_unit_cost = 120, material = 'Gravel', updated_at = NOW() + interval '1 second'
              WHERE row_id = 'r-c3' AND company_code = $1`, [CO]);
  };
  const s3 = await op('turf', { op: 'set', id: 'c3', fields: { hours: '6' } }, { as: 'admin' });
  LH._beforeWrite = null;
  const r3 = await rowOf('r-c3');
  ok('the row changed between read and write: the set reads it again (the price follows the ticket\'s rate, as the page leaves it; the answer\'s row as stored)',
    s3.statusCode === 200 && fired && Number(r3.equip_unit_cost) === 100 && Number(r3.equip_hours) === 6 && r3.material === 'Gravel'
    && s3.body.row && s3.body.row.material === 'Gravel', [s3.body, r3]);
  // A write lease held on the list: the op does not land.
  await seedTickets('turf', [ticket('c2')]);
  await q(`INSERT INTO blob_write_leases (key, holder, until) VALUES ($1, 'test-holder', NOW() + interval '60 seconds')
           ON CONFLICT (key) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until`, [H.blobKey('turf')]);
  const held = await op('turf', { op: 'set', id: 'c2', fields: { loads: '13' } }, { as: 'admin' });
  await q('DELETE FROM blob_write_leases WHERE key = $1', [H.blobKey('turf')]);
  ok('under another write\'s lease: 409 Busy, nothing written', held.statusCode === 409 && held.body.error === H.E.BUSY.error
    && (await ticketOf('turf', 'c2')).loads === '10', [held.statusCode, held.body]);
}

async function t41() {
  console.log('\nT41 refusals');
  await H.clean();
  await seedTickets('turf', [ticket('f1', { tr_row_id: 'r-f1' }), ticket('f2', { tr_number: 'TR-0002', tr_row_id: 'r-f2' }),
    ticket('f3', { tr_number: 'TR-0003', project_id: 'job-300', tr_row_id: 'r-f3' }), ticket('f4', { tr_number: 'TR-0004' })]);
  await seedRow({ row_id: 'r-f1', project_id: 'job-100' });
  await seedRow({ row_id: 'r-f2', project_id: 'job-100', sub_code: 'Haul', cost_code: 'Trucking' });
  await seedRow({ row_id: 'r-f3', project_id: 'job-300' });
  // An add of an id removed and not brought back.
  await op('turf', { op: 'remove', id: 'f4' }, { as: 'admin' });
  const re = await op('turf', { op: 'add', ticket: { id: 'f4', driver: 'Driver A' } }, { as: 'admin' });
  ok('an add of a removed ticket\'s id: 409, nothing written', re.statusCode === 409 && re.body.error === H.E.WAS_REMOVED.error
    && !(await ticketOf('turf', 'f4')), [re.statusCode, re.body]);
  // The Undo of a remove whose row was deleted again since by another change.
  const r1 = newRid();
  await op('turf', { rid: r1, op: 'remove', id: 'f1' }, { as: 'admin' });
  await q(`UPDATE record_tombstones SET via = 'delete', snapshot = snapshot || '{"_rid":"another"}'::jsonb
           WHERE company_code = $1 AND kind = 'daily_row' AND record_id = 'r-f1'`, [CO]);
  const u1 = await op('turf', { op: 'restore', id: 'f1', of: r1 }, { as: 'admin' });
  ok('an Undo whose row was deleted again by another change: refused in words, nothing back', u1.statusCode === 409
    && /deleted again/.test(u1.body.detail) && !(await ticketOf('turf', 'f1')) && !(await rowOf('r-f1')), [u1.statusCode, u1.body]);
  // The Undo of a remove after the job's daily entries were deleted.
  const r2 = newRid();
  await op('turf', { rid: r2, op: 'remove', id: 'f2' }, { as: 'admin' });
  const { codeMarkerId } = require('../api/lib/daily-row-ops');
  await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
           VALUES ($1, 'daily_code', 'turf', $2, 'turf', 'deleted', '{}'::jsonb, NOW() + interval '1 second', 'test.admin', 'delete')`,
    [CO, codeMarkerId.job('job-100')]);
  const u2 = await op('turf', { op: 'restore', id: 'f2', of: r2 }, { as: 'admin' });
  ok('an Undo after the job\'s daily entries were deleted: refused in words, nothing back', u2.statusCode === 409
    && /daily entries/.test(u2.body.detail) && !(await ticketOf('turf', 'f2')) && !(await rowOf('r-f2')), [u2.statusCode, u2.body]);
  // The Undo of a remove onto a job archived since.
  const r3 = newRid();
  await op('turf', { rid: r3, op: 'remove', id: 'f3' }, { as: 'admin' });
  await H.seedJob('turf', 'job-300', { archived: true, archivedAt: '2026-12-01T00:00:00Z' });
  const u3 = await op('turf', { op: 'restore', id: 'f3', of: r3 }, { as: 'admin' });
  await H.seedJob('turf', 'job-300');
  ok('an Undo onto a job archived since: refused in words, nothing back', u3.statusCode === 409 && /archived/.test(u3.body.detail)
    && !(await ticketOf('turf', 'f3')) && !(await rowOf('r-f3')), [u3.statusCode, u3.body]);
  // A job change onto an archived job, or one not on the list.
  await seedTickets('turf', [ticket('g1', { project_id: '' })]);
  const j1 = await op('turf', { op: 'set', id: 'g1', fields: { project_id: 'job-arch' } }, { as: 'admin' });
  const j2 = await op('turf', { op: 'set', id: 'g1', fields: { project_id: 'job-none' } }, { as: 'admin' });
  ok('a job change onto an archived job, or one not on the list: refused in words, nothing written', j1.statusCode === 409 && j2.statusCode === 409
    && (await ticketOf('turf', 'g1')).project_id === '' && (await H.rowsOfJob('job-arch')).length === 0 && (await H.rowsOfJob('job-none')).length === 0,
  [j1.body, j2.body]);
  // A set that changes nothing.
  const v0 = (await blobOf('turf')).v;
  const same0 = await op('turf', { op: 'set', id: 'g1', fields: { loads: '10' } }, { as: 'admin' });
  ok('a set that changes nothing: 200 with the ticket as stored, nothing written', same0.statusCode === 200 && (await blobOf('turf')).v === v0
    && (await notesOf('turf', 'g1')).length === 0, [same0.body]);
  // The same rid sent again with another change.
  const rid = newRid();
  const first = await op('turf', { rid, op: 'set', id: 'g1', fields: { loads: '11' } }, { as: 'admin' });
  const again = await op('turf', { rid, op: 'set', id: 'g1', fields: { loads: '12' } }, { as: 'admin' });
  ok('the same rid with another change: 409, the first change stands', first.statusCode === 200 && again.statusCode === 409
    && again.body.error === H.E.RID_TAKEN.error && (await ticketOf('turf', 'g1')).loads === '11', [again.statusCode, again.body]);
}

async function t42() {
  console.log('\nT42 an older mirror sync overtaken by a later write');
  await H.clean();
  await seedTickets('turf', [ticket('X', { project_id: '' })]);
  await seedMirror(ticket('X', { project_id: '' }));
  // An op on X; as its mirror sync is about to write X's row, a whole save
  // deleting X (the last ticket) lands and syncs; then the op's sync goes on.
  let fired = false, del = null;
  H.state.sqlHook = async text => {
    if (fired || !/^\s*INSERT INTO trucking_entries/.test(text)) return;
    fired = true;
    del = await put('turf', [], { as: 'admin' });
  };
  const s = await op('turf', { op: 'set', id: 'X', fields: { notes: 'From the op' } }, { as: 'admin' });
  H.state.sqlHook = null;
  const g = await get('turf', { as: 'admin' });
  ok('(the op landed; the whole save deleting X landed while its mirror sync ran)', s.statusCode === 200 && fired && del && del.statusCode === 200,
    [s.statusCode, s.body, del && del.body]);
  ok('X stays deleted: not in the list, not in the mirror, not in GET', (await ticketsOf('turf')).length === 0 && !(await mirrorOf('X'))
    && g.body.truckingEntries.length === 0, [await ticketsOf('turf'), await mirrorOf('X'), g.body.truckingEntries]);
}

async function t43() {
  console.log('\nT43 a stored list of none is the list, never the mirror');
  // An old tab deletes the last ticket (sends []); before its mirror sync
  // runs, another login's add lands.
  await H.clean();
  await op('turf', { op: 'add', ticket: { id: 'X', driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: '' } }, { as: 'admin' });
  let fired = false, inHook = false, yAdd = null;
  H.state.sqlHook = async text => {
    const t = String(text);
    if (fired || inHook || !/DELETE FROM trucking_entries/.test(t) || !/NOT \(id = ANY/.test(t)) return;
    fired = inHook = true;
    try { yAdd = await op('turf', { op: 'add', ticket: { id: 'Y', driver: 'Driver B', truck_type: 'Lowboy 2', project_id: '' } }, { as: 't_l2' }); }
    finally { inHook = false; }
  };
  const del = await put('turf', [], { as: 'admin' });
  H.state.sqlHook = null;
  const ids = (await ticketsOf('turf')).map(t => t.id);
  const g = await get('turf', { as: 'admin' });
  ok('(the save of [] landed; the add landed before its mirror sync)', fired && del.statusCode === 200 && Boolean(yAdd) && yAdd.statusCode === 200,
    [del.statusCode, yAdd && yAdd.body]);
  ok('the list holds Y alone: X, deleted and tombstoned, is not written back', same(ids, ['Y'])
    && Boolean(await tombOf('trucking_ticket', 'fct_trucking:turf', 'X')), ids);
  ok('GET and the mirror agree with it: Y, no X', same(g.body.truckingEntries.map(t => t.id), ['Y']) && Boolean(await mirrorOf('Y'))
    && !(await mirrorOf('X')), g.body.truckingEntries.map(t => t.id));
  // A list whose last ticket was deleted before this change: stored [],
  // its mirror row left (the old sync never emptied the mirror).
  await H.clean();
  await seedTickets('turf', []);
  await seedMirror(ticket('Z', { project_id: '', tr_number: 'TR-0009' }));
  const a = await op('turf', { op: 'add', ticket: { id: 'Y', driver: 'Driver B', truck_type: 'Lowboy 2', project_id: '' } }, { as: 'admin' });
  const ids2 = (await ticketsOf('turf')).map(t => t.id);
  ok('a list stored as none, a mirror row left from before: the add stores Y alone', a.statusCode === 200 && same(ids2, ['Y']), ids2);
  ok('…and its mirror sync takes the old row away', Boolean(await mirrorOf('Y')) && !(await mirrorOf('Z')));
  // Taken away as a leftover: kept whole and tombstoned (test-trucking-leftovers-sql). A set of it is still not
  // found: a 409 Gone would tell builds 10-11 its cost row went too.
  const set = await op('turf', { op: 'set', id: 'Z', fields: { notes: 'Back?' } }, { as: 'admin' });
  ok('a set of the old ticket is not found (404), nothing written', set.statusCode === 404 && same((await ticketsOf('turf')).map(t => t.id), ['Y']),
    [set.statusCode, set.body]);
}

(async () => {
  try {
    await H.setUp();
    for (const t of [t1, t2, t3, t4, t5, t6, t7, t19, t20, t21, t22, t26, t27, t28, t29, t37, t38, t39, t40, t41, t42, t43]) {
      try { await t(); }
      catch (err) { ok(`${t.name} ran to the end`, false, err.stack); }
    }
  } catch (err) {
    ok('the suite ran', false, err.stack);
  }
  await H.finish('test-trucking-ticket-ops-sql');
})();
