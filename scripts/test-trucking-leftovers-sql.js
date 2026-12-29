#!/usr/bin/env node
'use strict';
/**
 * Truck ticket leftovers (the PR 670 follow-ups, Q8 step 0): a row of the
 * second copy (trucking_entries) that no stored list holds is a leftover.
 * Every ticket save's mirror sync (api/lib/linked-entries.js syncMirrorAt)
 * takes the rows no list holds away. A leftover is first kept whole in
 * trucking_entries_cleared (reason 'left-on-write') and tombstoned (via
 * 'leftover-clear'), so it is never dropped with no copy and a tab still
 * holding it cannot save it back. Real removals (on the list the write
 * replaced, or already tombstoned) are deleted as before, with no copy.
 *
 *   S0 the schema, split as scripts/run-schema.js splits it, twice: the new
 *      table comes whole through the split, with its columns and primary key
 *      and no other index
 *   S1 an op add on a stored [] in each job division: its leftovers kept
 *      whole (the row as it stood), with the list's version, and tombstoned;
 *      their cost row untouched; the new ticket numbered past them; an op set
 *      of one is not found (404: a 409 Gone would tell builds 10-11 its cost
 *      row went too), its remove Gone; a whole save holding them answers
 *      them deleted; a row of one put back is not copied twice
 *   S2 a whole save that writes, beside a list (Kiewit) and on a stored []
 *      (Turf)
 *   S3 an unchanged whole save beside a list (nothing written), Turf and Paving
 *   S4 an op replayed from its pending receipt
 *   S5 real removals not copied, each beside a leftover that is: an op
 *      remove (its row put back after, taken plainly); a level 3 whole save's
 *      remove; an older tab's whole-save remove that leaves no tombstone; the
 *      same overtaken by an op's statement, the op's sync first (runOp's
 *      `before`); the same while a whole save writing nothing syncs first,
 *      its merge read before it; a removal whose own sync another write
 *      overtook, by an op (ops T43) and by a whole save (merge T38); and,
 *      pinned as a known limit, an older tab's soft removal another save's
 *      sync reaches first knowing no list that held it (kept and tombstoned)
 *   S6 a row already tombstoned: not copied, its tombstone left as it was
 *   S7 another company, another division and Dust untouched
 *   S8 a ticket numbered in the write that sets leftovers aside (an op add;
 *      a whole save's renumbered add) takes no kept copy's number
 *   S9 the copy, the tombstone and the delete are one statement: a failure
 *      at any of them leaves the leftover in the second copy, not kept
 *   S10 a sync at an older version and a write of the list that puts a
 *      ticket back: the write in flight is waited for, nothing taken; the
 *      other order: the put-back's own sync lifts the leftover tombstone
 *   S11 (known limit) builds 8-9 editing a set-aside ticket with a cost row:
 *      the row takes the change, the ticket is answered deleted, the change
 *      in the reject log
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-trucking-leftovers-sql.js
 *      (schema applied first: auth-schema.sql then neon-schema.sql)
 *
 * Invented, round data only (scripts/lib/ticket-harness.js).
 */
const path = require('path');
const H = require('./lib/ticket-harness');
const { q, ok, CO, CO2, op, put, get, ticket, seedTickets, seedMirror, seedRow, ticketsOf, ticketOf, blobOf, mirrorOf, tombOf,
  receiptOf, newRid, same, LH } = H;

const SCOPE = d => `fct_trucking:${d}`;
const JOB = { turf: 'job-100', paving: 'job-500', kiewit: 'job-700', mansio: 'job-800' };
const ids = l => (l || []).map(t => t && t.id);
const sorted = a => (a || []).slice().sort();
const keptOf = async (co = CO) => q(`SELECT company_code, division, id, entry, reason, cleared_by,
    to_char(list_saved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS saved_at
  FROM trucking_entries_cleared WHERE company_code = $1 ORDER BY division, id, cleared_at`, [co]).catch(err => [{ error: err.message }]);
const keptIds = async (co = CO) => (await keptOf(co)).map(k => k.id);
const rowJson = async (id, co = CO) => ((await q('SELECT to_jsonb(t) AS j FROM trucking_entries t WHERE company_code = $1 AND id = $2', [co, id]))[0] || {}).j;
const mirrorIds = async (d, co = CO) => (await q('SELECT id FROM trucking_entries WHERE company_code = $1 AND division = $2 ORDER BY id', [co, d])).map(r => r.id);
const tombsOf = async (co = CO) => q(`SELECT scope, record_id, via, deleted_by, snapshot FROM record_tombstones
  WHERE company_code = $1 AND kind = 'trucking_ticket' ORDER BY scope, record_id`, [co]);
// A ticket as a tab that read the list from GET holds it (api/trucking.js dbToTR).
const asRead = t => ({ id: t.id, tr_number: t.tr_number, driver: t.driver, truck_type: t.truck_type, project_id: t.project_id,
  date: t.date, material_hauled: t.material_hauled, loads: '10.00', rate: '100.0000', hours: '5.0000', status: 'pending', notes: '',
  cost_code: '', sub_code: '', tr_row_id: t.tr_row_id });
const isLeftoverTomb = (t, d, tr) => Boolean(t) && t.via === 'leftover-clear' && t.scope === SCOPE(d) && t.deleted_by === null
  && t.division === d && t.reason === 'deleted' && t.snapshot && t.snapshot.tr_number === tr;

// ── S0 the schema ────────────────────────────────────────────────────────
async function s0() {
  console.log('\nS0 the schema, split as scripts/run-schema.js splits it, twice');
  const { statementsIn } = require(path.join(H.ROOT, 'scripts/run-schema.js'));
  const errors = [];
  let n = 0;
  for (let run = 0; run < 2; run++) {
    for (const file of ['auth-schema.sql', 'neon-schema.sql']) {
      for (const stmt of statementsIn(file)) {
        n++;
        try { await q(stmt); } catch (err) { errors.push(`${file}: ${err.message}: ${stmt.slice(0, 80)}`); }
      }
    }
  }
  const piece = statementsIn('neon-schema.sql').filter(s => /trucking_entries_cleared/.test(s));
  ok(`auth-schema.sql then neon-schema.sql, each statement alone, twice: no error (${n} statements); trucking_entries_cleared one statement among them, whole through the split, CREATE TABLE IF NOT EXISTS, no DO block`,
    errors.length === 0 && n > 0 && piece.length === 1 && /^CREATE TABLE IF NOT EXISTS trucking_entries_cleared \(/.test(piece[0])
    && /PRIMARY KEY \(company_code, division, id, cleared_at\)\s*\)$/.test(piece[0]) && !/\bDO\b/.test(piece[0]), [errors.slice(0, 5), piece]);
  const text = require('fs').readFileSync(path.join(H.ROOT, 'neon-schema.sql'), 'utf8');
  const tableAt = text.indexOf('CREATE TABLE IF NOT EXISTS trucking_entries_cleared');
  const libStart = text.indexOf('CREATE TABLE IF NOT EXISTS mathis_library_docs');
  ok('it sits before the library section, as every table added since does (the library\'s statements stay the last ones of neon-schema.sql)',
    tableAt > 0 && libStart > 0 && tableAt < libStart, [tableAt, libStart]);
  const cols = await q(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
    WHERE table_name = 'trucking_entries_cleared' ORDER BY ordinal_position`);
  const want = [['company_code', 'text', 'NO'], ['division', 'text', 'NO'], ['id', 'text', 'NO'], ['entry', 'jsonb', 'NO'],
    ['list_saved_at', 'timestamp with time zone', 'YES'], ['cleared_at', 'timestamp with time zone', 'NO'], ['cleared_by', 'text', 'YES'],
    ['reason', 'text', 'NO']];
  ok('its columns, types and nulls; cleared_at defaults to clock_timestamp(), reason to \'leftover\'',
    same(cols.map(c => [c.column_name, c.data_type, c.is_nullable]), want)
    && /clock_timestamp\(\)/.test((cols.find(c => c.column_name === 'cleared_at') || {}).column_default || '')
    && /'leftover'/.test((cols.find(c => c.column_name === 'reason') || {}).column_default || ''), cols);
  const pk = await q(`SELECT a.attname FROM pg_index i JOIN unnest(i.indkey) WITH ORDINALITY k(n, o) ON true
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.n
    WHERE i.indrelid = to_regclass('public.trucking_entries_cleared') AND i.indisprimary ORDER BY k.o`);
  const ix = await q(`SELECT indexname FROM pg_indexes WHERE tablename = 'trucking_entries_cleared'`);
  ok('its primary key (company_code, division, id, cleared_at) and no other index', same(pk.map(r => r.attname), ['company_code', 'division', 'id', 'cleared_at'])
    && ix.length === 1, [pk, ix]);
}

// ── S1 an op add on a stored [] ──────────────────────────────────────────
async function s1() {
  console.log('\nS1 an op add on a stored [] with two leftovers, in each job division');
  for (const d of ['turf', 'paving', 'kiewit', 'mansio']) {
    await H.clean();
    await seedTickets(d, []);
    const a = ticket('lo-1', { project_id: JOB[d], tr_number: 'TR-0007', driver: 'Test Driver Seven', tr_row_id: 'r-lo1' });
    const b = ticket('lo-2', { project_id: JOB[d], tr_number: 'TR-0008', driver: 'Test Driver Eight' });
    await seedRow({ row_id: 'r-lo1', project_id: JOB[d], division: d });
    await seedMirror(a, d); await seedMirror(b, d);
    await q(`UPDATE trucking_entries SET status_changed_at = '2026-12-02T08:00:00Z', status_changed_by = 'test.admin' WHERE id = 'lo-2'`);
    const was1 = await rowJson('lo-1'), was2 = await rowJson('lo-2');
    const r = await op(d, { op: 'add', ticket: { id: 'n-1', driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: '' } }, { as: 'admin', rev: '11' });
    const v = (await blobOf(d) || {}).v;
    const kept = await keptOf();
    ok(`${d}: (the add landed; the list is n-1 alone; the second copy n-1 alone)`, r.statusCode === 200 && same(ids(await ticketsOf(d)), ['n-1'])
      && same(await mirrorIds(d), ['n-1']), [r.statusCode, r.body, ids(await ticketsOf(d)), await mirrorIds(d)]);
    // K1B-1: numbered past the leftovers it sets aside, so no live ticket shares a kept copy's number.
    ok(`${d}: the new ticket numbered past the leftovers this add sets aside (TR-0009, not TR-0001)`,
      (r.body.ticket || {}).tr_number === 'TR-0009' && ((await ticketOf(d, 'n-1')) || {}).tr_number === 'TR-0009', [r.body.ticket, await ticketOf(d, 'n-1')]);
    ok(`${d}: lo-1 and lo-2 kept, each the whole row as it stood, reason left-on-write, with the version written, by no one; lo-1's cost row untouched`,
      same(kept.map(k => [k.division, k.id, k.reason, k.cleared_by]), [[d, 'lo-1', 'left-on-write', null], [d, 'lo-2', 'left-on-write', null]])
      && kept.length === 2 && same(kept[0].entry, was1) && same(kept[1].entry, was2) && kept.every(k => k.saved_at === v)
      && Boolean(await H.rowOf('r-lo1')), [kept, v]);
    const t1 = await tombOf('trucking_ticket', SCOPE(d), 'lo-1'), t2 = await tombOf('trucking_ticket', SCOPE(d), 'lo-2');
    ok(`${d}: each tombstoned in the division's scope, via leftover-clear, by no one, its snapshot the ticket as read`,
      isLeftoverTomb(t1, d, 'TR-0007') && isLeftoverTomb(t2, d, 'TR-0008') && t1.snapshot.driver === 'Test Driver Seven'
      && t1.snapshot.tr_row_id === 'r-lo1' && t1.snapshot.loads === '10.00' && t1.snapshot.project_id === JOB[d]
      && t2.snapshot.status_changed_by === 'test.admin' && !('tr_row_id' in t2.snapshot), [t1, t2]);
    if (d !== 'turf') continue;
    // A tab still holding them. A set is not found (404), as before the tombstone: a 409 Gone would tell
    // builds 10-11 that lo-1's cost row went too, and they drop that row's saves (review F1). On the 404
    // they save the whole list, answered below. A remove stays Gone (deleted already, as asked).
    const s = await op(d, { op: 'set', id: 'lo-1', fields: { hours: '9' } }, { as: 't_l2', rev: '11' });
    ok('an op set of lo-1: not found (404, not 409 Gone), nothing written, its cost row kept',
      s.statusCode === 404 && s.body && s.body.error === 'Not found' && typeof s.body.detail === 'string' && s.body.detail !== ''
      && same(ids(await ticketsOf(d)), ['n-1']) && !(await mirrorOf('lo-1')) && Boolean(await H.rowOf('r-lo1')), [s.statusCode, s.body]);
    const j = await op(d, { op: 'set', id: 'lo-1', fields: { project_id: 'job-200' } }, { as: 't_l3', rev: '11' });
    ok('an op set of lo-1\'s job: 404 too, its cost row kept, no row made', j.statusCode === 404 && Boolean(await H.rowOf('r-lo1'))
      && (await H.rowsOfJob('job-200')).length === 0, [j.statusCode, j.body]);
    const rm = await op(d, { op: 'remove', id: 'lo-2' }, { as: 't_l2', rev: '11' });
    ok('an op remove of lo-2: 409 Gone (deleted already), nothing written', rm.statusCode === 409 && rm.body && rm.body.error === H.E.GONE.error
      && same(ids(await ticketsOf(d)), ['n-1']), [rm.statusCode, rm.body]);
    const n1 = await ticketOf(d, 'n-1');
    for (const [as, rev] of [['t_l2', '11'], ['t_l3', '8'], ['t_sales', '11']]) {
      const held = [asRead(a), asRead(b), Object.assign({}, n1)];
      if (as === 't_sales') held.forEach(t => delete t.rate);
      const p = await put(d, held, { as, rev });
      ok(`a whole save holding them (${as}, build ${rev}): 200, both answered deleted, the list still n-1 alone`,
        p.statusCode === 200 && same(sorted(p.body.deleted), ['lo-1', 'lo-2']) && same(ids(await ticketsOf(d)), ['n-1'])
        && same(await mirrorIds(d), ['n-1']), [p.statusCode, p.body, ids(await ticketsOf(d))]);
    }
    // lo-1's row back in the second copy (as a sync's stale upsert could leave it): its tombstone keeps it from a second copy.
    await seedMirror(a, d);
    const again = await op(d, { op: 'set', id: 'n-1', fields: { notes: 'Again' } }, { as: 'admin', rev: '11' });
    ok('lo-1\'s row put back in the second copy, then a later save: taken plainly, nothing copied twice (two kept rows, two tombstones)',
      again.statusCode === 200 && !(await mirrorOf('lo-1')) && (await keptOf()).length === 2
      && (await tombsOf()).filter(t => t.via === 'leftover-clear').length === 2, [again.statusCode, await keptIds(), await mirrorIds(d)]);
  }
}

// ── S2 a whole save that writes ──────────────────────────────────────────
async function s2() {
  console.log('\nS2 a whole save that writes');
  {
    // Beside a list: Kiewit list [k-1], the second copy k-1 and an extra k-9.
    await H.clean();
    await seedTickets('kiewit', [ticket('k-1', { project_id: '' })]);
    await seedMirror(ticket('k-1', { project_id: '' }), 'kiewit');
    await seedMirror(ticket('k-9', { project_id: '', tr_number: 'TR-0009', driver: 'Test Driver Nine' }), 'kiewit');
    const was = await rowJson('k-9');
    const g = await get('kiewit', { as: 'k_l3', rev: '11' });
    const held = g.body.truckingEntries.map(t => Object.assign({}, t, { notes: 'Edited' }));
    const p = await put('kiewit', held, { as: 'k_l3', rev: '11' });
    const v = (await blobOf('kiewit') || {}).v;
    const kept = await keptOf();
    ok('beside a list (Kiewit, level 3): the edit lands; k-9 kept whole with the version written, tombstoned; the second copy k-1 alone',
      p.statusCode === 200 && (await ticketOf('kiewit', 'k-1') || {}).notes === 'Edited' && same(kept.map(k => k.id), ['k-9'])
      && same(kept[0].entry, was) && kept[0].saved_at === v && kept[0].reason === 'left-on-write'
      && isLeftoverTomb(await tombOf('trucking_ticket', SCOPE('kiewit'), 'k-9'), 'kiewit', 'TR-0009')
      && same(await mirrorIds('kiewit'), ['k-1']), [p.statusCode, p.body, kept, v, await mirrorIds('kiewit')]);
  }
  {
    // On a stored []: Turf, the second copy lo-1; a level 2 save adds N.
    await H.clean();
    await seedTickets('turf', []);
    await seedMirror(ticket('lo-1', { project_id: '', tr_number: 'TR-0007' }));
    const p = await put('turf', [ticket('N', { project_id: '', tr_number: 'TR-0001' })], { as: 't_l2', rev: '11' });
    const v = (await blobOf('turf') || {}).v;
    const kept = await keptOf();
    ok('on a stored [] (Turf, level 2 adds N): N stored; lo-1 kept with the version written, tombstoned; the second copy N alone',
      p.statusCode === 200 && same(ids(await ticketsOf('turf')), ['N']) && same(kept.map(k => k.id), ['lo-1']) && kept[0].saved_at === v
      && isLeftoverTomb(await tombOf('trucking_ticket', SCOPE('turf'), 'lo-1'), 'turf', 'TR-0007') && same(await mirrorIds('turf'), ['N']),
      [p.statusCode, p.body, kept, await mirrorIds('turf')]);
  }
}

// ── S3 an unchanged whole save beside a list ─────────────────────────────
async function s3() {
  console.log('\nS3 an unchanged whole save beside a list (nothing written)');
  for (const d of ['turf', 'paving']) {
    await H.clean();
    await seedTickets(d, [Object.assign(ticket('k-1', { project_id: '' }), { _c: '2026-12-20T10:00:00.000000Z' })]);
    await seedMirror(ticket('k-1', { project_id: '' }), d);
    await seedMirror(ticket('k-9', { project_id: '', tr_number: 'TR-0009', driver: 'Test Driver Nine' }), d);
    const was = await rowJson('k-9');
    const g = await get(d, { as: 'admin', rev: '11' });
    const v0 = (await blobOf(d) || {}).v;
    const p = await put(d, g.body.truckingEntries, { as: 'admin', rev: '11' });
    const v1 = (await blobOf(d) || {}).v;
    const kept = await keptOf();
    ok(`${d}: (the save wrote nothing: the list's version unchanged)`, p.statusCode === 200 && v0 === v1 && same(ids(g.body.truckingEntries), ['k-1']),
      [p.statusCode, p.body, v0, v1]);
    ok(`${d}: k-9 kept whole with the list's version and tombstoned; the second copy k-1 alone`,
      same(kept.map(k => k.id), ['k-9']) && same(kept[0].entry, was) && kept[0].saved_at === v1
      && isLeftoverTomb(await tombOf('trucking_ticket', SCOPE(d), 'k-9'), d, 'TR-0009') && same(await mirrorIds(d), ['k-1']),
      [kept, await tombsOf(), await mirrorIds(d)]);
  }
}

// ── S4 an op replayed from its pending receipt ───────────────────────────
async function s4() {
  console.log('\nS4 an op replayed from its pending receipt');
  await H.clean();
  await seedTickets('turf', []);
  await seedMirror(ticket('lo-1', { project_id: '', tr_number: 'TR-0007' }));
  const was = await rowJson('lo-1');
  const rid = newRid();
  const body = { rid, op: 'add', ticket: { id: 'n-1', driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: '' } };
  LH._afterStatement = async () => { LH._afterStatement = null; throw new Error('stopped after the statement'); };
  let first;
  try { first = await op('turf', body, { as: 'admin', rev: '11' }); } catch (err) { first = { statusCode: 'threw', body: err.message }; }
  LH._afterStatement = null;
  ok('(the first send stops after its statement: the receipt pending, n-1 stored, lo-1 still in the second copy)',
    first.statusCode !== 200 && (await receiptOf('turf', rid) || {}).reason === 'pending' && same(ids(await ticketsOf('turf')), ['n-1'])
    && Boolean(await mirrorOf('lo-1')) && (await keptOf()).length === 0, [first.statusCode, first.body]);
  const again = await op('turf', body, { as: 'admin', rev: '11' });
  const v = (await blobOf('turf') || {}).v;
  const kept = await keptOf();
  ok('the same rid again: replayed; lo-1 kept whole with the list\'s version and tombstoned; the receipt applied',
    again.statusCode === 200 && again.body.replayed === true && same(kept.map(k => k.id), ['lo-1']) && same(kept[0].entry, was)
    && kept[0].saved_at === v && isLeftoverTomb(await tombOf('trucking_ticket', SCOPE('turf'), 'lo-1'), 'turf', 'TR-0007')
    && !(await mirrorOf('lo-1')) && (await receiptOf('turf', rid) || {}).reason === 'applied', [again.statusCode, again.body, kept]);
}

// ── S5 real removals ─────────────────────────────────────────────────────
const isSync = t => /DELETE FROM trucking_entries/.test(t) && /NOT \(id = ANY/.test(t);
const wait = ms => new Promise(r => setTimeout(r, ms));
const addAs = (d, id, as = 'admin', extra = {}) => op(d, { op: 'add', ticket: Object.assign({ id, driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: '' }, extra) },
  { as, rev: '11' });
// The second write lands as the first save's mirror sync is about to take rows away.
function atMirrorSync(f) {
  let fired = false, inHook = false;
  H.state.sqlHook = async text => {
    const t = String(text);
    if (fired || inHook || !/DELETE FROM trucking_entries/.test(t) || !/NOT \(id = ANY/.test(t)) return;
    fired = inHook = true;
    try { await f(); } finally { inHook = false; }
  };
  return () => fired;
}
async function s5() {
  console.log('\nS5 real removals: not copied (each beside a leftover, which is)');
  const lo9 = () => seedMirror(ticket('lo-9', { project_id: '', tr_number: 'TR-0009', driver: 'Test Driver Nine' }));
  const onlyLo9 = async () => same(await keptIds(), ['lo-9']) && isLeftoverTomb(await tombOf('trucking_ticket', SCOPE('turf'), 'lo-9'), 'turf', 'TR-0009');
  {
    await H.clean();
    await seedTickets('turf', [ticket('R', { project_id: '' })]);
    await seedMirror(ticket('R', { project_id: '' })); await lo9();
    const rm = await op('turf', { op: 'remove', id: 'R' }, { as: 'admin', rev: '11' });
    const t = await tombOf('trucking_ticket', SCOPE('turf'), 'R');
    ok('an op remove of R: its own tombstone (trucking-remove), no mirror row (the op\'s own statement took it); lo-9 beside it kept and tombstoned',
      rm.statusCode === 200 && t && t.via === 'trucking-remove' && !(await mirrorOf('R')) && await onlyLo9(),
      [rm.statusCode, await keptIds(), t && t.via]);
    // R's row back in the second copy (as a sync's stale upsert could leave it): the next save's sync takes it, not as a leftover.
    await seedMirror(ticket('R', { project_id: '' }));
    const nx = await addAs('turf', 'n-2');
    const t2 = await tombOf('trucking_ticket', SCOPE('turf'), 'R');
    ok('  R\'s row put back, then a later save: taken plainly, R not kept, its tombstone still trucking-remove',
      nx.statusCode === 200 && !(await mirrorOf('R')) && await onlyLo9() && t2 && t2.via === 'trucking-remove', [nx.statusCode, await keptIds(), t2 && t2.via]);
  }
  {
    await H.clean();
    await seedTickets('turf', [ticket('W', { project_id: '' }), ticket('V', { project_id: '', tr_number: 'TR-0002' })]);
    await seedMirror(ticket('W', { project_id: '' })); await seedMirror(ticket('V', { project_id: '', tr_number: 'TR-0002' })); await lo9();
    const g = await get('turf', { as: 't_l3', rev: '11' });
    const w = await put('turf', g.body.truckingEntries.filter(t => t.id === 'V'), { as: 't_l3', rev: '11' });
    const t = await tombOf('trucking_ticket', SCOPE('turf'), 'W');
    ok('a level 3 whole save leaving W out: W removed, not kept, its own tombstone (not leftover-clear); lo-9 kept and tombstoned',
      w.statusCode === 200 && same(ids(g.body.truckingEntries), ['W', 'V']) && !(await ticketOf('turf', 'W')) && !(await mirrorOf('W'))
      && t && t.via !== 'leftover-clear' && await onlyLo9(), [w.statusCode, w.body, t && t.via, await keptIds()]);
  }
  {
    // An older tab's copy, read before X changed, leaves X out: X removed with no tombstone (the merge's rule).
    await H.clean();
    await seedTickets('turf', [ticket('X', { tr_number: 'TR-0001' }), ticket('Y', { tr_number: 'TR-0002' })]);
    await seedMirror(ticket('X', { tr_number: 'TR-0001' })); await seedMirror(ticket('Y', { tr_number: 'TR-0002' }));
    await op('turf', { op: 'set', id: 'X', fields: { notes: 'Changed' } }, { as: 'admin', rev: '11' });
    await lo9();
    const rm = await put('turf', [ticket('Y', { tr_number: 'TR-0002' })], { as: 't_l2b', rev: '8' });
    ok('an older tab\'s whole save leaving X out (X changed since its read): X removed, no tombstone, not kept, no mirror row; lo-9 kept and tombstoned',
      rm.statusCode === 200 && !(await ticketOf('turf', 'X')) && !(await tombOf('trucking_ticket', SCOPE('turf'), 'X'))
      && !(await mirrorOf('X')) && await onlyLo9(), [rm.statusCode, rm.body, await keptIds(), await tombsOf()]);
  }
  {
    // runOp's before (review F2 data / F3 tests): an op add's statement lands; right after it an older tab's whole save
    // leaves X out (X changed since its read: no tombstone); that save's own sync is held until the op's sync has run.
    // The op's sync runs at the older tab's newer version, but X was on the list the op read: a real removal.
    await H.clean();
    await seedTickets('turf', [ticket('X', { tr_number: 'TR-0001' }), ticket('Z', { tr_number: 'TR-0003' })]);
    await seedMirror(ticket('X', { tr_number: 'TR-0001' })); await seedMirror(ticket('Z', { tr_number: 'TR-0003' }));
    await op('turf', { op: 'set', id: 'X', fields: { notes: 'Changed' } }, { as: 'admin', rev: '11' });
    await lo9();
    let release, reachedR; const gate = new Promise(r => { release = r; }); const reached = new Promise(r => { reachedR = r; });
    let syncs = 0, putP = null;
    H.state.sqlHook = async text => {
      if (!isSync(String(text))) return;
      syncs++;
      if (syncs === 1) { reachedR(); await gate; }      // the older tab's own sync: held
    };
    LH._afterStatement = async () => {
      LH._afterStatement = null;
      putP = put('turf', [ticket('Z', { tr_number: 'TR-0003' })], { as: 't_l2b', rev: '8' });
      await Promise.race([reached, wait(5000)]);
    };
    const r = await addAs('turf', 'N');
    release();
    const pr = putP ? await putP : null;
    H.state.sqlHook = null; LH._afterStatement = null;
    ok('(runOp\'s before: the op landed; the older tab\'s save landed after it, X left out with no tombstone; its sync held until the op\'s had run)',
      r.statusCode === 200 && pr && pr.statusCode === 200 && syncs >= 2 && !(await ticketOf('turf', 'X')), [r.statusCode, pr && pr.body, syncs]);
    ok('  X (on the list the op read) a real removal: not kept, no tombstone, no mirror row; lo-9 kept and tombstoned',
      !(await keptIds()).includes('X') && !(await tombOf('trucking_ticket', SCOPE('turf'), 'X')) && !(await mirrorOf('X')) && await onlyLo9(),
      [await keptIds(), await tombsOf(), await mirrorIds('turf')]);
  }
  {
    // A whole save that writes nothing, whose merge read [X, Y]; then an older tab's whole save leaves X out (no
    // tombstone), and the first save's sync runs at that newer version before the older tab's own. X was on the list
    // the first save read: a real removal, not a leftover; a newer tab can put it back, as before PR 1 (review F3).
    await H.clean();
    await seedTickets('turf', [ticket('X', { tr_number: 'TR-0001' }), ticket('Y', { tr_number: 'TR-0002' })]);
    await seedMirror(ticket('X', { tr_number: 'TR-0001' })); await seedMirror(ticket('Y', { tr_number: 'TR-0002' }));
    await op('turf', { op: 'set', id: 'X', fields: { notes: 'Changed' } }, { as: 'admin', rev: '11' });
    await lo9();
    const gC = (await get('turf', { as: 'admin', rev: '11' })).body.truckingEntries;
    const newer = (await get('turf', { as: 't_l2', rev: '11' })).body.truckingEntries;
    let release, reachedR; const gate = new Promise(r => { release = r; }); const reached = new Promise(r => { reachedR = r; });
    let fired = false, syncs = 0, bP = null;
    H.state.sqlHook = async text => {
      if (!isSync(String(text))) return;
      syncs++;
      if (syncs === 1) { reachedR(); await gate; }      // the older tab's own sync: held until the first save's has run
    };
    LH._beforeWrite = async info => {
      if (fired || info.mode !== 'whole') return;
      fired = true;
      bP = put('turf', [ticket('Y', { tr_number: 'TR-0002' })], { as: 't_l2b', rev: '8' });
      await Promise.race([reached, wait(5000)]);
    };
    const c = await put('turf', gC, { as: 'admin', rev: '11' });
    release();
    const b = bP ? await bP : null;
    H.state.sqlHook = null; LH._beforeWrite = null;
    ok('(a whole save writing nothing, its merge before an older tab\'s save leaving X out; its sync first, at that save\'s version)',
      fired && c.statusCode === 200 && b && b.statusCode === 200 && syncs >= 2 && same(ids(await ticketsOf('turf')), ['Y']), [c.body, b && b.body, syncs]);
    ok('  X (on the list that save\'s merge read) a real removal: not kept, no tombstone, no mirror row; lo-9 kept and tombstoned',
      !(await keptIds()).includes('X') && !(await tombOf('trucking_ticket', SCOPE('turf'), 'X')) && !(await mirrorOf('X')) && await onlyLo9(),
      [await keptIds(), await tombsOf()]);
    const back = await put('turf', newer.map(t => (t.id === 'X' ? Object.assign({}, t, { hours: '9' }) : t)), { as: 't_l2', rev: '11' });
    ok('  a newer tab holding X saves it with hours 9: X back on the list with 9', back.statusCode === 200 && !(back.body.deleted || []).length
      && String(((await ticketOf('turf', 'X')) || {}).hours) === '9', [back.statusCode, back.body]);
  }
  for (const shape of ['another login\'s op add overtakes', 'a whole save writing nothing syncs first, at its version']) {
    // Known limit (pinned, so a later change to it is seen): an older tab's soft removal of X (no tombstone), and
    // another save's sync reaches the second copy before that removal's own, knowing no list that held X: X is taken
    // as a leftover, kept whole and tombstoned, so a newer tab's later save of X is answered deleted (its change to
    // the reject log). Nothing is lost; the soft removal is made final. (Review F3 data, F2 tests.)
    await H.clean();
    await seedTickets('turf', [ticket('X', { tr_number: 'TR-0001' }), ticket('Y', { tr_number: 'TR-0002' })]);
    await seedMirror(ticket('X', { tr_number: 'TR-0001' })); await seedMirror(ticket('Y', { tr_number: 'TR-0002' }));
    await op('turf', { op: 'set', id: 'X', fields: { notes: 'Changed' } }, { as: 'admin', rev: '11' });
    const newer = (await get('turf', { as: 't_l2', rev: '11' })).body.truckingEntries;
    let other = null;
    const fired = atMirrorSync(async () => {
      if (shape.startsWith('another')) other = await addAs('turf', 'Z');
      else other = await put('turf', (await get('turf', { as: 'admin', rev: '11' })).body.truckingEntries, { as: 'admin', rev: '11' });
    });
    const old = await put('turf', [ticket('Y', { tr_number: 'TR-0002' })], { as: 't_l2b', rev: '8' });
    H.state.sqlHook = null;
    const kx = (await keptOf()).find(k => k.id === 'X');
    ok(`known limit (${shape}): X kept whole (its change "Changed" in it) and tombstoned via leftover-clear; no mirror row`,
      fired() && old.statusCode === 200 && other && other.statusCode === 200 && kx && kx.entry && kx.entry.notes === 'Changed'
      && isLeftoverTomb(await tombOf('trucking_ticket', SCOPE('turf'), 'X'), 'turf', 'TR-0001') && !(await mirrorOf('X')),
      [old.body, other && other.body, await keptOf(), await tombsOf()]);
    const back = await put('turf', newer.map(t => (t.id === 'X' ? Object.assign({}, t, { hours: '9' }) : t)), { as: 't_l2', rev: '11' });
    ok(`  known limit (${shape}): a newer tab's save of X with hours 9 answered deleted, X not put back, the change in the reject log`,
      back.statusCode === 200 && same(back.body.deleted, ['X']) && !(await ticketOf('turf', 'X'))
      && (await H.rejectsOf('turf')).some(j => j.record_id === 'X' && j.answer === 'deleted' && j.payload && String(j.payload.hours) === '9'),
      [back.statusCode, back.body, (await H.rejectsOf('turf')).map(j => [j.record_id, j.answer])]);
  }
  {
    // ops T43: an old tab's [] removes X; another login's add lands before its sync.
    await H.clean();
    await addAs('turf', 'X');
    await lo9();
    let yAdd = null;
    const fired = atMirrorSync(async () => { yAdd = await addAs('turf', 'Y', 't_l2', { driver: 'Driver B', truck_type: 'Lowboy 2' }); });
    const del = await put('turf', [], { as: 'admin', rev: '11' });
    H.state.sqlHook = null;
    ok('(ops T43 shape: the [] landed; the add landed before its sync)', fired() && del.statusCode === 200 && yAdd && yAdd.statusCode === 200,
      [del.statusCode, yAdd && yAdd.body]);
    ok('X, removed with its tombstone by the [] and taken from the second copy by the add\'s sync: not kept, its tombstone the save\'s own; lo-9 kept and tombstoned',
      !(await mirrorOf('X')) && (await tombOf('trucking_ticket', SCOPE('turf'), 'X') || {}).via !== 'leftover-clear'
      && Boolean(await tombOf('trucking_ticket', SCOPE('turf'), 'X')) && same(ids(await ticketsOf('turf')), ['Y']) && await onlyLo9(),
      [await keptIds(), await tombsOf(), ids(await ticketsOf('turf'))]);
  }
  {
    // merge T38: a second old tab's whole save (holding X, edited) lands while the [] is synced.
    await H.clean();
    await addAs('turf', 'X');
    await lo9();
    const held = [Object.assign({}, await ticketOf('turf', 'X'), { notes: 'Edited in tab B' })];
    let sB = null;
    const fired = atMirrorSync(async () => { sB = await put('turf', held, { as: 't_l3', rev: '8' }); });
    const sA = await put('turf', [], { as: 'admin', rev: '11' });
    H.state.sqlHook = null;
    ok('(merge T38 shape: the [] landed; tab B saved while its sync ran, X answered deleted)', fired() && sA.statusCode === 200 && sB
      && sB.statusCode === 200 && (sB.body.deleted || []).includes('X'), [sA.statusCode, sB && sB.body]);
    ok('X: not kept, its tombstone the save\'s own, no mirror row; lo-9 kept and tombstoned', !(await mirrorOf('X'))
      && (await tombOf('trucking_ticket', SCOPE('turf'), 'X') || {}).via !== 'leftover-clear' && Boolean(await tombOf('trucking_ticket', SCOPE('turf'), 'X'))
      && await onlyLo9(), [await keptIds(), await tombsOf()]);
  }
}

// ── S6 a row already tombstoned ──────────────────────────────────────────
async function s6() {
  console.log('\nS6 a row already tombstoned: not copied again');
  await H.clean();
  await seedTickets('turf', []);
  await seedMirror(ticket('lo-1', { project_id: '', tr_number: 'TR-0007' }));
  await seedMirror(ticket('lo-2', { project_id: '', tr_number: 'TR-0008' }));
  // lo-1 was removed by an op whose own mirror delete never ran: its tombstone stands.
  await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
           VALUES ($1, 'trucking_ticket', 'fct_trucking:turf', 'lo-1', 'turf', 'deleted', '{"ticket":{"id":"lo-1","tr_number":"TR-0007"}}'::jsonb,
                   '2026-12-20T10:00:00Z', 'test.admin', 'trucking-remove')`, [CO]);
  const before = await tombOf('trucking_ticket', SCOPE('turf'), 'lo-1');
  const r = await addAs('turf', 'n-1');
  const after = await tombOf('trucking_ticket', SCOPE('turf'), 'lo-1');
  ok('an op add: lo-1 (tombstoned) taken from the second copy, not kept, its own tombstone left as it was (via, by, when, snapshot); lo-2 kept and tombstoned',
    r.statusCode === 200 && !(await mirrorOf('lo-1')) && same(await keptIds(), ['lo-2'])
    && isLeftoverTomb(await tombOf('trucking_ticket', SCOPE('turf'), 'lo-2'), 'turf', 'TR-0008')
    && before && after && after.via === 'trucking-remove' && after.deleted_by === 'test.admin'
    && String(after.deleted_at) === String(before.deleted_at) && same(after.snapshot, before.snapshot), [r.statusCode, await keptIds(), before, after]);
}

// ── S7 another company, another division, Dust ───────────────────────────
async function s7() {
  console.log('\nS7 another company, another division and Dust untouched');
  await H.clean();
  await q(`DELETE FROM app_data WHERE key = $1`, [`${CO}:fct_trucking:dust`]);
  await seedTickets('turf', []);
  await seedMirror(ticket('lo-a', { project_id: '', tr_number: 'TR-0001' }));
  await seedTickets('turf', [], CO2);
  await seedMirror(ticket('lo-b', { project_id: '', tr_number: 'TR-0002' }), 'turf', CO2);
  await seedTickets('paving', []);
  await seedMirror(ticket('lo-p', { project_id: '', tr_number: 'TR-0003' }), 'paving');
  await seedMirror(ticket('d-1', { project_id: '', tr_number: 'TR-0004' }), 'dust');
  const was = { b: await rowJson('lo-b', CO2), p: await rowJson('lo-p'), d: await rowJson('d-1') };
  const r = await addAs('turf', 'n-1');
  ok('a Company A Turf add: only Company A Turf\'s leftover kept and tombstoned; Company B\'s Turf row, Company A\'s Paving row and its Dust row untouched; Company B nothing kept or tombstoned',
    r.statusCode === 200 && same(await keptIds(), ['lo-a'])
    && same((await tombsOf()).map(t => [t.scope, t.record_id]), [['fct_trucking:turf', 'lo-a']])
    && same(await rowJson('lo-b', CO2), was.b) && same(await rowJson('lo-p'), was.p) && same(await rowJson('d-1'), was.d)
    && (await keptOf(CO2)).length === 0 && (await tombsOf(CO2)).length === 0, [await keptOf(), await tombsOf(), await keptOf(CO2), await tombsOf(CO2)]);
  // Dust keeps its own (older) path: its save neither keeps nor tombstones anything.
  const p = await put('dust', [ticket('d-2', { project_id: '', tr_number: 'TR-0005' })], { as: 'admin', rev: '11' });
  ok('a Dust whole save (outside the four job divisions): nothing kept or tombstoned there; the Turf copy stays the only one',
    p.statusCode === 200 && same(await keptIds(), ['lo-a']) && (await tombsOf()).every(t => t.scope !== 'fct_trucking:dust'),
    [p.statusCode, p.body, await keptOf()]);
}

// ── S8 a ticket numbered in a write that sets leftovers aside ────────────
async function s8() {
  console.log('\nS8 a ticket numbered in the write that sets leftovers aside takes no kept copy\'s number (review K1B-1)');
  {
    await H.clean();
    await seedTickets('turf', [ticket('a', { tr_number: 'TR-0001', project_id: '' })]);
    await seedMirror(ticket('a', { tr_number: 'TR-0001', project_id: '' }));
    await seedMirror(ticket('x2', { tr_number: 'TR-0002', project_id: '', driver: 'Test Driver Nine' }));
    const r = await addAs('turf', 'n-1', 't_l2');
    ok('an op add beside a list [TR-0001] with an extra TR-0002: the new ticket TR-0003; the extra kept and tombstoned with TR-0002',
      r.statusCode === 200 && (r.body.ticket || {}).tr_number === 'TR-0003' && ((await ticketOf('turf', 'n-1')) || {}).tr_number === 'TR-0003'
      && isLeftoverTomb(await tombOf('trucking_ticket', SCOPE('turf'), 'x2'), 'turf', 'TR-0002'), [r.statusCode, r.body.ticket, await keptIds()]);
  }
  {
    // Two tabs adding at once send the same number: the later one is renumbered (numbersApart), past the leftovers too.
    await H.clean();
    await seedTickets('turf', [ticket('a', { tr_number: 'TR-0001', project_id: '' })]);
    await seedMirror(ticket('a', { tr_number: 'TR-0001', project_id: '' }));
    await seedMirror(ticket('x2', { tr_number: 'TR-0002', project_id: '' }));
    const p = await put('turf', [ticket('a', { tr_number: 'TR-0001', project_id: '' }), ticket('n-2', { tr_number: 'TR-0001', project_id: '' })],
      { as: 't_l2', rev: '8' });
    ok('a whole save adding n-2 as TR-0001 (a number the list holds), an extra TR-0002 beside the list: n-2 renumbered TR-0003, a keeps TR-0001',
      p.statusCode === 200 && ((await ticketOf('turf', 'n-2')) || {}).tr_number === 'TR-0003' && ((await ticketOf('turf', 'a')) || {}).tr_number === 'TR-0001'
      && same(await keptIds(), ['x2']), [p.statusCode, p.body, await ticketsOf('turf')]);
  }
}

// ── S9 the copy and the delete are one statement ─────────────────────────
// A leftover is either still in the second copy (and not kept) or kept and tombstoned: never deleted with no copy,
// and never kept while still in the second copy. (Review F1 tests: a split version passed every other check.)
async function leftoverState(id) {
  const m = Boolean(await mirrorOf(id)), k = (await keptIds()).includes(id), t = await tombOf('trucking_ticket', SCOPE('turf'), id);
  const tl = Boolean(t && t.via === 'leftover-clear');
  return { m, k, tl, ok: (m && !k && !tl) || (!m && k && tl) };
}
async function s9() {
  console.log('\nS9 the copy, the tombstone and the delete are one statement');
  for (const how of ['op add', 'whole save']) {
    await H.clean();
    await seedTickets('turf', []);
    await seedMirror(ticket('lo-1', { project_id: '', tr_number: 'TR-0007', driver: 'Test Driver Seven' }));
    let cut = false;
    H.state.sqlHook = async text => {
      if (!cut && /trucking_entries_cleared/.test(String(text))) { cut = true; throw new Error('cut at the copy'); }
    };
    const r = how === 'op add' ? await addAs('turf', 'n-1')
      : await put('turf', [ticket('N', { project_id: '', tr_number: 'TR-0001' })], { as: 't_l2', rev: '11' });
    H.state.sqlHook = null;
    const c = await leftoverState('lo-1');
    ok(`${how}, the statement that keeps the copy failing: the save 200; lo-1 still in the second copy and not kept (never deleted with no copy)`,
      cut && r.statusCode === 200 && c.ok && c.m, [cut, r.statusCode, c]);
    const again = await addAs('turf', 'n-2');
    const c2 = await leftoverState('lo-1');
    ok(`${how}: the next save keeps and tombstones lo-1`, again.statusCode === 200 && !c2.m && c2.k && c2.tl, c2);
  }
  {
    await H.clean();
    await seedTickets('turf', []);
    await seedMirror(ticket('lo-1', { project_id: '', tr_number: 'TR-0007', driver: 'Test Driver Seven' }));
    let n = 0, cut = false;
    H.state.sqlHook = async text => {
      const t = String(text);
      if (/trucking_entries_cleared/.test(t) || isSync(t)) {
        n++;
        if (n === 2 && !cut) { cut = true; throw new Error('cut at the second statement'); }
      }
    };
    const r = await addAs('turf', 'n-1');
    H.state.sqlHook = null;
    const c = await leftoverState('lo-1');
    ok('a failure at any later copy-or-delete statement of the sync: lo-1 never deleted with no copy, never kept while still in the second copy',
      r.statusCode === 200 && c.ok, Object.assign({ statements: n, cut }, c));
  }
}

// ── S10 a sync at an older version and a write of the list ───────────────
async function s10() {
  console.log('\nS10 a sync at an older version and a write of the list that puts a ticket back (review F4)');
  const A = ticket('A', { project_id: '', tr_number: 'TR-0001' }), T = ticket('T', { project_id: '', tr_number: 'TR-0002' });
  {
    // The write in flight as the sync starts (one transaction standing in for an op's statement: the list and T's row).
    await H.clean();
    await seedTickets('turf', [A]);
    await seedMirror(A); await seedMirror(T);          // T's row left: its removal's own sync has not run
    const g = await get('turf', { as: 'admin', rev: '11' });
    const c = await H.pool.connect();
    let waiting = -1, r = null;
    try {
      await c.query('BEGIN');
      await c.query('UPDATE app_data SET value = $2::jsonb, updated_at = clock_timestamp() WHERE key = $1',
        [H.blobKey('turf'), JSON.stringify([A, Object.assign({}, T, { notes: 'Back' })])]);
      await c.query(`UPDATE trucking_entries SET notes = 'Back', updated_at = NOW() WHERE company_code = $1 AND id = 'T'`, [CO]);
      const p = put('turf', g.body.truckingEntries, { as: 'admin', rev: '11' });   // writes nothing: syncs at the older version
      await wait(1200);
      waiting = (await q(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`))[0].n;
      await c.query('COMMIT');
      r = await p;
    } finally { c.release(); }
    ok('(a whole save writing nothing: its sync, at the older version, waited for the write in flight)', r && r.statusCode === 200 && waiting >= 1,
      [r && r.statusCode, waiting]);
    ok('  T, put back by that write: its second-copy row kept; not kept as a leftover, no tombstone', same(ids(await ticketsOf('turf')), ['A', 'T'])
      && same(await mirrorIds('turf'), ['A', 'T']) && !(await keptIds()).includes('T') && !(await tombOf('trucking_ticket', SCOPE('turf'), 'T')),
      [await mirrorIds('turf'), await keptIds(), await tombsOf()]);
  }
  {
    // The other order: a whole save holding T merges (T put back: no tombstone then); before its write lands, another
    // save's sync at the older version sets T aside; the write then lands (its version check is on the list alone).
    await H.clean();
    await seedTickets('turf', [A]);
    await seedMirror(A); await seedMirror(T);
    const gS = await get('turf', { as: 'admin', rev: '11' });
    let fired = false, inHook = false, sv = null;
    H.state.sqlHook = async text => {
      if (fired || inHook || !/UPDATE app_data a\s+SET value = replace/.test(String(text))) return;
      fired = inHook = true;
      try { sv = await put('turf', gS.body.truckingEntries, { as: 'admin', rev: '11' }); } finally { inHook = false; }
    };
    const w = await put('turf', [A, Object.assign({}, T, { notes: 'Back' })], { as: 't_l3', rev: '11' });
    H.state.sqlHook = null;
    ok('(the other order: the save holding T landed after another save\'s sync at the older version set T aside)', fired && sv && sv.statusCode === 200
      && w.statusCode === 200 && same(ids(await ticketsOf('turf')), ['A', 'T']), [w.body, sv && sv.body, ids(await ticketsOf('turf'))]);
    ok('  T on the list with its row: its leftover-clear tombstone lifted by that save\'s own sync; the copy kept from before stays',
      same(await mirrorIds('turf'), ['A', 'T']) && !(await tombOf('trucking_ticket', SCOPE('turf'), 'T')) && (await keptIds()).includes('T'),
      [await mirrorIds('turf'), await tombsOf(), await keptIds()]);
  }
  {
    // The lift is for leftover-clear only: a ticket on the list keeps any other tombstone record untouched.
    await H.clean();
    await seedTickets('turf', [A]);
    await seedMirror(A);
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
             VALUES ($1, 'trucking_ticket', 'fct_trucking:turf', 'gone-1', 'turf', 'deleted', '{"ticket":{"id":"gone-1"}}'::jsonb,
                     '2026-12-20T10:00:00Z', 'test.admin', 'trucking-remove')`, [CO]);
    const r = await addAs('turf', 'n-1');
    ok('a removal\'s own tombstone (trucking-remove) of an id not on the list is left as it was', r.statusCode === 200
      && (await tombOf('trucking_ticket', SCOPE('turf'), 'gone-1') || {}).via === 'trucking-remove', await tombsOf());
  }
}

// ── S11 an old page's edit of a set-aside linked ticket ──────────────────
async function s11() {
  console.log('\nS11 builds 8-9 editing a set-aside ticket with a cost row (known limit, review K1B-2)');
  // Their page writes the cost row itself (a daily-row PUT, never refused) and saves the whole list. The ticket is
  // answered deleted, its change kept in the reject log; the cost row takes the change. Nothing is lost.
  await H.clean();
  await seedTickets('turf', []);
  await seedRow({ row_id: 'r-lk', project_id: 'job-100', division: 'turf', quantity: 3 });
  const L = ticket('lo-1', { tr_number: 'TR-0001', tr_row_id: 'r-lk', loads: '3' });
  await seedMirror(L); await seedMirror(ticket('lo-2', { tr_number: 'TR-0002', project_id: '' }));
  const add = await addAs('turf', 'n-1');
  const rowPut = await H.rows('PUT', '/api/daily-rows?division=turf&id=r-lk', { projectId: 'job-100', row: { id: 'r-lk', date: '2026-12-01', quantity: '5' } },
    { as: 't_l2', rev: '8' });
  const wp = await put('turf', [Object.assign({}, L, { loads: '5' }), ticket('lo-2', { tr_number: 'TR-0002', project_id: '' })], { as: 't_l2', rev: '8' });
  const kept = (await keptOf()).find(k => k.id === 'lo-1');
  ok('known limit: the row PUT 200 (quantity 5); the whole save 200, lo-1 answered deleted, not put back; the kept copy as set aside (loads 3); loads 5 in the reject log',
    add.statusCode === 200 && rowPut.statusCode === 200 && Number(((await H.rowOf('r-lk')) || {}).quantity) === 5
    && wp.statusCode === 200 && (wp.body.deleted || []).includes('lo-1') && same(ids(await ticketsOf('turf')), ['n-1'])
    && kept && Number(kept.entry.loads) === 3
    && (await H.rejectsOf('turf')).some(j => j.record_id === 'lo-1' && j.answer === 'deleted' && j.payload && String(j.payload.loads) === '5'),
    [rowPut.statusCode, wp.body, kept && kept.entry.loads, (await H.rejectsOf('turf')).map(j => [j.record_id, j.answer, j.payload && j.payload.loads])]);
}

(async () => {
  try {
    for (const t of [s0]) {
      try { await t(); } catch (err) { ok(`${t.name} ran to the end`, false, err.stack); }
    }
    await H.setUp();
    for (const t of [s1, s2, s3, s4, s5, s6, s7, s8, s9, s10, s11]) {
      try { await t(); } catch (err) { ok(`${t.name} ran to the end`, false, err.stack); }
      H.state.sqlHook = null;
      LH._afterStatement = null;
      LH._beforeWrite = null;
    }
  } catch (err) {
    ok('the suite ran', false, err.stack);
  }
  try { await q('DELETE FROM trucking_entries_cleared WHERE company_code IN ($1, $2)', [CO, CO2]); } catch { /* not in this schema */ }
  await H.finish('test-trucking-leftovers-sql');
})();
