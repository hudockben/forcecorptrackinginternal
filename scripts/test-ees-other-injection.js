#!/usr/bin/env node
'use strict';
/**
 * Dust "EES Other": timesheet → tab injection.
 *
 * Run: node scripts/test-ees-other-injection.js
 *
 * A dust timesheet entry only becomes an EES Other row when the job is one of
 * the two standing EES activities minted by api/timesheet-jobs.js
 * ('ees:preloading' / 'ees:washing'). Ordinary dust entries — the customer
 * companies — must keep their existing behaviour of flipping status and
 * injecting nowhere, which is what stops this from quietly posting every dust
 * timesheet into the tab.
 *
 * The row is a straight copy of the approved entry: the office types the EES
 * detail fields on the timesheet, not in the tab, so a re-approve must not
 * invent or drop values.
 */

const path   = require('path');
const Module = require('module');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

// app_data stand-in: key → value. The injections and removers run on the test
// database (PR 7A G2: a compare-and-set, and one locked statement, that this
// stand-in cannot answer), so it is the stored lists' live copy there
// (scripts/lib/blob-db-sql.js); a set or delete on it is written first.
const { dbStore, appDataMap } = require('./lib/blob-db-sql');
let store = new Map();

const orig = Module._load;
let db = null;
Module._load = function (req, parent) {
  if (req === '@neondatabase/serverless') {
    return { neon: () => db.sql };
  }
  return mockLoad.apply(this, arguments);
};
function mockSql() {
  return (strings, ...vals) => {
    const q = strings.join(' ').replace(/\s+/g, ' ').trim();
    if (/^SELECT value FROM app_data/.test(q)) {
      const k = vals[0];
      return Promise.resolve(store.has(k) ? [{ value: store.get(k) }] : []);
    }
    if (/^INSERT INTO app_data/.test(q)) {
      store.set(vals[0], JSON.parse(vals[1]));
      return Promise.resolve([]);
    }
    // Mirrors clearIcSuppression's single UPDATE: rebuild the array without
    // the matching (source, source_id), and touch nothing when none matches.
    // Params in template order: source, source_id, key, source, source_id.
    if (/^UPDATE app_data/.test(q) && /jsonb_array_elements/.test(q)) {
      const [source, sourceId, key] = vals;
      const cur = store.get(key);
      if (!Array.isArray(cur)) return Promise.resolve([]);
      const next = cur.filter(t => !(t && t.source === source && t.source_id === sourceId));
      if (next.length === cur.length) return Promise.resolve([]);
      store.set(key, next);
      return Promise.resolve([{ cleared: 1 }]);
    }
    return Promise.resolve([]);
  };
}
db = dbStore({ sql: mockSql(), store: { appData: store } }, { co: 'ACME', maps: { appData: appDataMap() } });
store = db.store.appData;
function mockLoad(req, parent) {
  if (req === './lib/auth' || req === '../lib/auth') {
    return {
      requireAuth: () => ({ companyCode: 'ACME', isPlatformAdmin: true }),
      hasDivisionAccess: () => true, hasAnyDivisionAccess: () => true,
      divisionForKey: () => null, isSharedKey: () => true,
      isCrossDivisionKey: () => false, CROSS_DIVISION_CONTRIBUTORS: [],
    };
  }
  if (req === './lib/sync-normalized' || req === '../lib/sync-normalized') {
    return { syncForKey: async () => {} };
  }
  return orig.apply(this, arguments);
};

const TS = require(path.resolve(__dirname, '../api/timesheet-entries.js'));
const {
  insertEesOtherRow, insertEesOtherRows, removeEesOtherRows,
  eesOtherRowIdPrefix, eesOtherRowId, eesSplitForEntry,
} = TS._test;
const sql = require('@neondatabase/serverless').neon();
const BLOB = 'ACME:dust_ees_other_rows';
const rows = () => store.get(BLOB) || [];

function entry(over = {}) {
  return {
    id: 501,
    username: 'Barr, Michael',
    entry_type: 'daily',
    division: 'dust',
    job_id: 'ees:preloading',
    job_label: 'EES - Pre Loading',
    work_date: '2026-07-01',
    start_time: '13:00',
    end_time: '13:30',
    computed_hours: 0.5,
    notes: 'PRE LOADED TRUCK',
    ees_unit: '',
    ees_customer: 'Environmental Energy Services',
    ees_location: 'EES',
    ees_name: 'EES',
    ees_job_number: '',
    ees_billing: 'Non-Billable',
    ...over,
  };
}

(async () => {
  console.log('\n[the row is a copy of the approved entry]');
  {
    store.clear();
    const row = await insertEesOtherRow(sql, 'ACME', entry());
    assert('one row written', rows().length === 1);
    assert('tagged with the entry id', String(row.id).startsWith(eesOtherRowIdPrefix(501)));
    assert('date ← work_date', row.actual_date === '2026-07-01');
    assert('start ← start_time', row.actual_start === '13:00');
    assert('end ← end_time', row.actual_end === '13:30');
    assert('hours ← computed_hours', row.actual_hours === 0.5);
    assert('driver ← employee', row.driver === 'Barr, Michael');
    assert('customer ← the EES field', row.customer === 'Environmental Energy Services');
    assert('location ← the EES field', row.location === 'EES');
    assert('name ← the EES field', row.name === 'EES');
    assert('billing ← the EES field', row.billing === 'Non-Billable');
    assert('comments ← notes', row.comments === 'PRE LOADED TRUCK');
    assert('activity recorded', row.activity === 'Pre Loading');
    assert('rate starts empty', row.rate === '');
  }

  console.log('\n[washing is the other standing activity]');
  {
    store.clear();
    const row = await insertEesOtherRow(sql, 'ACME', entry({
      job_id: 'ees:washing', job_label: 'EES - Washing', notes: 'WASHED AND PRE LOADED TRUCK',
    }));
    assert('activity recorded', row.activity === 'Washing');
    assert('comments carried', row.comments === 'WASHED AND PRE LOADED TRUCK');
  }

  console.log('\n[customer falls back to the job label when unset]');
  {
    store.clear();
    const row = await insertEesOtherRow(sql, 'ACME', entry({ ees_customer: '' }));
    assert('falls back to job_label', row.customer === 'EES - Pre Loading');
  }

  console.log('\n[re-approving replaces, never duplicates]');
  {
    store.clear();
    await insertEesOtherRow(sql, 'ACME', entry());
    const first = rows()[0];
    // Payroll corrects the entry and re-approves.
    const row = await insertEesOtherRow(sql, 'ACME', entry({ computed_hours: 2, ees_unit: 'T-12' }));
    assert('still exactly one row', rows().length === 1);
    // The id must NOT change. Intercompany keys its billing entry off it, so a
    // fresh id per injection would orphan that entry — dropped and replaced,
    // losing its sent_at and any Intercompany-side invoice/payment dates.
    assert('row id is stable across re-approval', row.id === first.id, `${first.id} → ${row.id}`);
    assert('corrected hours applied', rows()[0].actual_hours === 2);
    assert('newly typed unit applied', rows()[0].unit === 'T-12');
  }

  console.log('\n[a rate typed in the tab survives re-approval]');
  {
    // The rate is the one field the tab owns — the timesheet has nowhere to put
    // it — so a re-approve must not wipe it while refreshing everything else.
    store.clear();
    await insertEesOtherRow(sql, 'ACME', entry({ ees_billing: 'Billable' }));
    const cur = rows();
    cur[0].rate = '95';
    store.set(BLOB, cur);

    await insertEesOtherRow(sql, 'ACME', entry({ ees_billing: 'Billable', computed_hours: 4 }));
    assert('rate preserved', rows()[0].rate === '95');
    assert('timesheet fields still refreshed', rows()[0].actual_hours === 4);
  }

  console.log('\n[other rows in the blob are never touched]');
  {
    store.clear();
    await insertEesOtherRow(sql, 'ACME', entry({ id: 501 }));
    await insertEesOtherRow(sql, 'ACME', entry({ id: 502, work_date: '2026-07-17' }));
    assert('two entries, two rows', rows().length === 2);
    await insertEesOtherRow(sql, 'ACME', entry({ id: 501, computed_hours: 3 }));
    assert('still two rows', rows().length === 2);
    const other = rows().find(r => String(r.id).startsWith(eesOtherRowIdPrefix(502)));
    assert('the other entry\'s row is intact', other && other.actual_date === '2026-07-17');
  }

  console.log('\n[un-approve / delete removes only its own row]');
  {
    store.clear();
    await insertEesOtherRow(sql, 'ACME', entry({ id: 501 }));
    await insertEesOtherRow(sql, 'ACME', entry({ id: 502 }));
    const n = await removeEesOtherRows(sql, 'ACME', { id: 501 });
    assert('reports one removed', n === 1);
    assert('one row left', rows().length === 1);
    assert('the surviving row is the other entry\'s',
      String(rows()[0].id).startsWith(eesOtherRowIdPrefix(502)));
    assert('removing again is a no-op', (await removeEesOtherRows(sql, 'ACME', { id: 501 })) === 0);
  }

  console.log('\n[entry ids that share a prefix stay separate]');
  {
    // With a stable id the trailing dash is what keeps entry 50 from matching
    // entry 501's row — "tse-501-row".startsWith("tse-50-") must be false.
    store.clear();
    await insertEesOtherRow(sql, 'ACME', entry({ id: 50 }));
    await insertEesOtherRow(sql, 'ACME', entry({ id: 501 }));
    assert('two distinct rows', rows().length === 2);
    const n = await removeEesOtherRows(sql, 'ACME', { id: 50 });
    assert('removing 50 removes exactly one', n === 1);
    assert('501 survived', rows().length === 1 && String(rows()[0].id).startsWith(eesOtherRowIdPrefix(501)));
  }

  console.log('\n[an approved entry cannot be edited out from under the tab]');
  {
    const { eesOtherHasInjectedRow } = TS._test;
    store.clear();
    assert('no row → nothing to guard', (await eesOtherHasInjectedRow(sql, 'ACME', { id: 501 })) === false);
    await insertEesOtherRow(sql, 'ACME', entry({ id: 501 }));
    assert('injected row is detected', (await eesOtherHasInjectedRow(sql, 'ACME', { id: 501 })) === true);
    assert('a different entry is not', (await eesOtherHasInjectedRow(sql, 'ACME', { id: 502 })) === false);
    await removeEesOtherRows(sql, 'ACME', { id: 501 });
    assert('un-approving clears the guard', (await eesOtherHasInjectedRow(sql, 'ACME', { id: 501 })) === false);

    // …and the write paths must actually consult it, under the same gate.
    // The count itself now lives in injectedRowCount(), shared by the ordinary
    // edit and by the lunch-break move, which rewrites hours on two rows of a
    // split day and owes exactly the same debt.
    const SRC = require('fs').readFileSync(path.resolve(__dirname, '../api/timesheet-entries.js'), 'utf8');
    const counter = SRC.slice(SRC.indexOf('async function injectedRowCount'),
                              SRC.indexOf('One break, one row'));
    assert('the shared injected-row count includes EES rows',
      /eesOtherHasInjectedRow\(sql, companyCode, entry\)/.test(counter), counter.slice(0, 200));
    // And it asks on EVERY approved entry, behind no gate at all. It used to
    // ask only of a dust entry, which was true until the division override let
    // a turf day post rows here — after that, a gate reading the entry's own
    // division walks straight past them and lets the entry be edited out from
    // under a tab that shows its hours verbatim.
    assert('and asks it of every approved entry, behind no division gate',
      /Promise\.all\(\[[\s\S]{0,400}?eesOtherHasInjectedRow\(sql, companyCode, entry\)/.test(counter)
      && !/division === '[a-z]+'[^\n]*\)\s*\{[\s\S]{0,200}?eesOtherHasInjectedRow/.test(counter));
    // Both write paths reach it, and neither keeps a copy of its own.
    // Searched FROM the guard's own comment: 'injected_row_count' also appears
    // in the lunch-break move's 409, which sits earlier in the file, and an
    // unanchored indexOf slices backwards to nothing.
    const guardAt  = SRC.indexOf('injected cost rows, refuse');
    const editGuard = SRC.slice(guardAt, SRC.indexOf('injected_row_count', guardAt));
    assert('the edit guard asks through it',
      /await injectedRowCount\(sql, companyCode, existing\)/.test(editGuard), editGuard.slice(0, 300));
    assert('and so does the lunch-break move, for every approved job of the day',
      /approved\.map\(g => injectedRowCount\(sql, companyCode, g\)\)/.test(SRC));
  }

  console.log('\n[approving puts back work that Intercompany had removed]');
  {
    const { clearIcSuppression } = TS._test;
    const REMOVED = 'ACME:fct_intercompany_removed_entries';
    const suppressions = () => store.get(REMOVED) || [];

    store.clear();
    const row = await insertEesOtherRow(sql, 'ACME', entry({ id: 501 }));

    // Someone clears it in Intercompany, then payroll re-approves the entry.
    store.set(REMOVED, [
      { source: 'dust-ees-other', source_id: row.id },
      { source: 'dust-ees-other', source_id: 'tse-999-row' },   // another entry
      { source: 'dust-other-billing', source_id: row.id },      // same id, other tab
      { source: 'trucking', source_id: 'tr-1' },
    ]);
    await insertEesOtherRow(sql, 'ACME', entry({ id: 501, computed_hours: 3 }));

    const left = suppressions();
    assert('this row is no longer suppressed',
      !left.some(t => t.source === 'dust-ees-other' && t.source_id === row.id));
    assert('another entry stays suppressed',
      left.some(t => t.source === 'dust-ees-other' && t.source_id === 'tse-999-row'));
    assert('the same id under another source is untouched',
      left.some(t => t.source === 'dust-other-billing' && t.source_id === row.id));
    assert('an unrelated division is untouched',
      left.some(t => t.source === 'trucking' && t.source_id === 'tr-1'));
    assert('nothing else was dropped', left.length === 3, `${left.length} left`);
  }

  console.log('\n[clearing is a no-op when there is nothing to clear]');
  {
    const { clearIcSuppression } = TS._test;
    const REMOVED = 'ACME:fct_intercompany_removed_entries';
    store.clear();
    assert('no list at all', (await clearIcSuppression(sql, 'ACME', 'dust-ees-other', 'x')) === 0);
    store.set(REMOVED, [{ source: 'trucking', source_id: 'tr-1' }]);
    assert('no matching row', (await clearIcSuppression(sql, 'ACME', 'dust-ees-other', 'x')) === 0);
    assert('list untouched', (store.get(REMOVED) || []).length === 1);
    assert('reports what it removed',
      (await clearIcSuppression(sql, 'ACME', 'trucking', 'tr-1')) === 1);
    assert('and removed it', (store.get(REMOVED) || []).length === 0);
  }

  console.log('\n[clearing a removal cannot lose a concurrent one]');
  {
    // Read-the-list-then-write-it-back would race the intercompany page
    // recording a removal — it reads [A], the page writes [A,B], it writes []
    // and B is silently gone, so that row quietly comes back. One statement
    // has no such window.
    const SRC = require('fs').readFileSync(path.resolve(__dirname, '../api/timesheet-entries.js'), 'utf8');
    const fn = SRC.slice(SRC.indexOf('async function clearIcSuppression'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    assert('does not read the list separately', !/readBlobArray/.test(body));
    assert('does not write the list back', !/writeBlobArray/.test(body));
    assert('is a single statement', (body.match(/await sql`/g) || []).length === 1,
      `${(body.match(/await sql`/g) || []).length} statements`);
    assert('rebuilds the array in SQL', /jsonb_agg/.test(body));
    assert('skips the write when nothing matches', /EXISTS/.test(body));
  }

  console.log('\n[un-approving does not clear a removal]');
  {
    // Only approving is the deliberate "this counts" signal. Un-approve just
    // takes the row away; the removal stays recorded for if it comes back.
    const REMOVED = 'ACME:fct_intercompany_removed_entries';
    store.clear();
    const row = await insertEesOtherRow(sql, 'ACME', entry({ id: 501 }));
    store.set(REMOVED, [{ source: 'dust-ees-other', source_id: row.id }]);
    await removeEesOtherRows(sql, 'ACME', { id: 501 });
    assert('removal still recorded', (store.get(REMOVED) || []).length === 1);
  }

  // ── The routing gate, read out of the shipped source ────────────────────
  // Only a dust entry on a standing EES job injects. This is the whole point
  // of the feature: an ordinary dust customer entry must still inject nowhere.
  console.log('\n[only EES jobs route into the tab]');
  {
    // Canonical list lives in lib/truck-injected.js — the dust EES gate and the
    // Truck Tracking gate are two halves of one routing decision, so they read
    // the same constant rather than each keeping a copy.
    const SRC  = require('fs').readFileSync(path.resolve(__dirname, '../api/timesheet-entries.js'), 'utf8');
    const GATE = require('fs').readFileSync(path.resolve(__dirname, '../api/lib/truck-injected.js'), 'utf8');
    const m = /const EES_JOB_IDS = (\[[^\]]*\])/.exec(GATE);
    assert('EES_JOB_IDS declared', !!m);
    const ids = m ? JSON.parse(m[1].replace(/'/g, '"')) : [];
    assert('covers pre loading and washing',
      ids.includes('ees:preloading') && ids.includes('ees:washing') && ids.length === 2, JSON.stringify(ids));

    // timesheet.html keeps its own copy — it decides whether to SHOW the EES
    // fields at all. The two lists have to name the same jobs: drift one way
    // and the page collects EES detail the server will discard, drift the
    // other and the server injects a row with every EES column blank. The
    // page is static and cannot require the module, so this is the only thing
    // holding them together.
    const PAGE = require('fs').readFileSync(path.resolve(__dirname, '../timesheet.html'), 'utf8');
    const pm = /const EES_JOB_IDS = (\[[^\]]*\])/.exec(PAGE);
    assert('timesheet.html declares EES_JOB_IDS too', !!pm);
    const pageIds = pm ? JSON.parse(pm[1].replace(/'/g, '"')) : [];
    assert('and names exactly the same jobs as the server',
      JSON.stringify(pageIds) === JSON.stringify(ids),
      `page ${JSON.stringify(pageIds)} vs server ${JSON.stringify(ids)}`);

    const isEesJob = id => ids.includes(String(id || ''));
    const needsEesOther = e =>
      e.entry_type === 'daily' && e.division === 'dust' && isEesJob(e.job_id);

    assert('dust + pre loading  → injects', needsEesOther(entry()));
    assert('dust + washing      → injects', needsEesOther(entry({ job_id: 'ees:washing' })));
    assert('dust + a customer   → does NOT inject', !needsEesOther(entry({ job_id: 'co-42' })));
    assert('dust + no job       → does NOT inject', !needsEesOther(entry({ job_id: '' })));
    assert('trucking + EES id   → does NOT inject', !needsEesOther(entry({ division: 'trucking' })));
    assert('turf + EES id       → does NOT inject', !needsEesOther(entry({ division: 'turf' })));
    assert('time off            → does NOT inject', !needsEesOther(entry({ entry_type: 'time_off' })));

    // The TEARDOWNS no longer gate on anything at all, and deliberately.
    //
    // Three different things put rows in this tab: the single row an entry on a
    // standing EES activity posts, the per-leg rows a dust CUSTOMER haul posts
    // for each haul billed off "Other Billing - Non Billable", and — since the
    // division override — the rows a turf, paving or kiewit day can send here.
    // Asking isEesJob finds only the first; asking "is this a dust entry" finds
    // only the first two. Any predicate at all has to stay in step with every
    // injection path at once, and that drift is what stranded rows before.
    //
    // So every sweep goes through one helper that names all five removers, and
    // the sweep sites ask nothing before calling it.
    const sweeper = /async function removeSplitDestinationRows\([\s\S]{0,1200}?\n\}/.exec(SRC);
    assert('the destination sweep reaches the EES grid',
      !!sweeper && /removeEesOtherRows\(sql, companyCode, entry\)/.test(sweeper[0]));
    // The resplit call passes a `keep` set — the destinations it is about to
    // re-inject, which their own injectors rewrite in place so the office's
    // invoice columns survive. Still a sweep site; just not a bare one.
    const sweepSites = SRC.match(/removeSplitDestinationRows\(sql, companyCode, (existing|updated)[,)]/g) || [];
    // un-approve, delete, resplit, and the approve path's rollback.
    assert('un-approve, delete, resplit and the approve rollback all sweep',
      sweepSites.length === 4, `found ${sweepSites.length}`);
    // No sweep site may sit behind a division test again. This is the exact
    // regression the override introduced: `if (existing.division === 'dust')`
    // reads as harmless and silently skips a turf day's EES rows.
    const gatedSweep = /(division === '[a-z]+'|isEesJob\(existing\.job_id\))[^\n]*\)\s*\{[\s\S]{0,200}?removeEesOtherRows/.test(SRC);
    assert('and none of them is behind a division gate', !gatedSweep);
    // The narrow gate is not banned outright: payroll's Edit Row
    // (action=resplit) asks it ON PURPOSE, because that branch owns the single
    // standing-activity row and nothing else — editing a customer haul's leg
    // rows is the haul modal's job, and it removes nothing either way.
    const narrow = SRC.match(/existing\.division === 'dust' && isEesJob\(existing\.job_id\)/g) || [];
    assert('the narrow gate is used exactly once (the EES resplit branch)',
      narrow.length === 1, `found ${narrow.length}`);
  }

  // ── A customer haul billed off "Other Billing - Non Billable" ───────────
  // Not every haul is invoiced. A driver sent out to move a tank or wait on a
  // frac is real hours against a real customer that the dust office tracks and
  // bills to nobody — and until this it had nowhere to go but one of the two
  // billing grids, where it was either invoiced by accident or left off.
  console.log('\n[a customer haul that bills nobody]');
  {
    const haul = over => entry({
      id: 601, division: 'dust', job_id: 'co-cnx', job_label: 'CNX',
      start_time: '05:00', end_time: '15:00', computed_hours: 9.5,
      truck_unit: '4000 SPRAY', notes: 'moved the tank',
      // A customer job carries none of these — normalizeEntryBody forces them
      // null — which is exactly why the row is built from the leg instead.
      ees_unit: null, ees_customer: null, ees_location: null,
      ees_name: null, ees_job_number: null, ees_billing: null,
      ...over,
    });
    const leg = over => ({
      dest: 'ees', company: 'Northeast Natural Energy',
      location: 'Great Lakes Lease', start_time: '05:00', end_time: '08:00', ...over,
    });

    store.clear();
    const [row] = await insertEesOtherRows(sql, 'ACME', haul(), [leg()]);
    assert('one row written', rows().length === 1);
    assert('under leg 1\'s historic id', row.id === eesOtherRowId(601, 1));
    assert('customer ← the leg, not the timesheet', row.customer === 'Northeast Natural Energy');
    assert('location ← the leg', row.location === 'Great Lakes Lease');
    assert('the haul\'s own window', row.actual_start === '05:00' && row.actual_end === '08:00');
    // The leg's window, not the entry's lunch-deducted computed_hours: a split
    // day's legs have to sum to the day they came out of.
    assert('hours ← the leg\'s window', row.actual_hours === 3, String(row.actual_hours));
    assert('unit falls back to the timesheet\'s', row.unit === '4000 SPRAY');
    assert('and the leg\'s own unit wins when given',
      (await insertEesOtherRows(sql, 'ACME', haul(), [leg({ vehicle1: '7549' })]))[0].unit === '7549');
    assert('comments ← notes', row.comments === 'moved the tank');
    // The whole point of this destination.
    assert('always Non-Billable', row.billing === 'Non-Billable');
    assert('no rate', row.rate === '');
    // Neither of the two standing activities, so it claims neither.
    assert('no EES activity claimed', row.activity === '');
    // Read-only in the tab and unnameable from a customer haul, so blank rather
    // than guessed.
    assert('name and job number left blank', row.name === '' && row.job_number === '');
  }
  {
    // A day split three ways, only the middle haul non-billable. The id is the
    // haul's place in the DAY — Intercompany keys off it — so the row lands at
    // leg 2 rather than being packed to the front.
    store.clear();
    const legs = [
      { dest: 'dust', company: 'CNX' },
      { dest: 'ees',  company: 'Antero', location: 'Bear Hollow', start_time: '08:00', end_time: '11:00' },
      { dest: 'ob',   company: 'Range' },
    ];
    const day = entry({ id: 602, job_id: 'co-cnx', job_label: 'CNX' });
    const written = await insertEesOtherRows(sql, 'ACME', day, legs);
    assert('only the non-billable haul lands here', written.length === 1);
    assert('under the id of the leg it actually is', written[0].id === eesOtherRowId(602, 2));
    assert('billing that haul\'s own customer', written[0].customer === 'Antero');

    // Re-pointing it at a grid that bills takes the row back. Nothing else ever
    // would — the tab creates and deletes nothing.
    const after = await insertEesOtherRows(sql, 'ACME', day,
      legs.map(l => (l.dest === 'ees' ? { ...l, dest: 'ob' } : l)));
    assert('re-pointing it off takes the row back', after.length === 0 && rows().length === 0);
  }
  {
    // An ordinary billed day must not rewrite the blob at all — that would race
    // the dust tab's own save for no reason.
    store.clear();
    store.set(BLOB, [{ id: 'manual-1', customer: 'Someone' }]);
    const untouched = await insertEesOtherRows(sql, 'ACME',
      entry({ id: 603, job_id: 'co-cnx' }), [{ dest: 'dust' }, { dest: 'ob' }]);
    assert('a day with no non-billable haul writes nothing here', untouched.length === 0);
    assert('and the tab\'s own rows are untouched',
      rows().length === 1 && rows()[0].id === 'manual-1');
  }
  {
    // The modal has to reopen the day as the day it was, by LEG.
    store.clear();
    const day = entry({ id: 604, job_id: 'co-cnx', job_label: 'CNX' });
    await insertEesOtherRows(sql, 'ACME', day, [
      { dest: 'dust' },
      { dest: 'ees', company: 'Antero', location: 'Bear Hollow', start_time: '08:00', end_time: '11:00', vehicle1: '4000' },
    ]);
    const { rows: back } = await eesSplitForEntry(sql, 'ACME', day);
    assert('the pre-fill answers one haul', back.length === 1);
    assert('carrying the leg of the day it was', back[0].leg === 2);
    assert('and its destination', back[0].dest === 'ees');
    assert('with the boxes the modal asks for',
      back[0].company === 'Antero' && back[0].location === 'Bear Hollow'
      && back[0].vehicle1 === '4000' && back[0].start_time === '08:00');
  }
  {
    // Teardown has to find a customer haul's rows whatever the entry looks
    // like now, or they outlive it in a tab that cannot delete them. The sweep
    // is keyed on the entry id alone, so it finds them for an entry whose
    // division says dust, one that says turf because the override sent them
    // here, and one stripped of its job entirely.
    store.clear();
    for (const [label, e] of [
      ['a dust customer haul',        { id: 611, division: 'dust',  job_id: 'co-cnx' }],
      ['a turf day sent here',        { id: 612, division: 'turf',  job_id: 'p-17'   }],
      ['an entry stripped of its job', { id: 613, division: 'dust',  job_id: ''       }],
    ]) {
      await insertEesOtherRows(sql, 'ACME', entry(e), [{ dest: 'ees', company: 'CNX' }]);
      assert(`un-approve finds the row for ${label}`,
        (await removeEesOtherRows(sql, 'ACME', e)) === 1);
    }
    assert('and leaves the tab empty', rows().length === 0);

    store.clear();
    const day = entry({ id: 605, job_id: 'co-cnx', job_label: 'CNX' });
    await insertEesOtherRows(sql, 'ACME', day, [{ dest: 'ees', company: 'CNX' }]);
    assert('un-approve finds the customer haul\'s row',
      (await removeEesOtherRows(sql, 'ACME', day)) === 1 && rows().length === 0);
  }

  // ── …and out to the Intercompany EES Other tab ──────────────────────────
  // These hours are billed between the parent and child company, so the row has
  // to reach Intercompany — under the EES Other sub-tab, filed against the
  // customer whose day it was. Three files have to agree for that to happen,
  // and none of them can see the other two.
  console.log('\n[the hours reach Intercompany, under EES Other]');
  {
    const read = f => require('fs').readFileSync(path.resolve(__dirname, '..', f), 'utf8');
    const DUST = read('dust.html');
    const IC   = read('intercompany.html');
    const { IC_SOURCES } = require('../api/lib/ic-sources.js');

    // 1. The dust tab mirrors an EES row into the shared billing list, tagged.
    const rec = DUST.slice(DUST.indexOf('function _reconcileEesBilling'),
                           DUST.indexOf('async function autoSyncEesIntercompany'));
    assert('the dust tab tags the entry as EES Other',
      new RegExp(`source: '${IC_SOURCES.DUST_EES_OTHER}'`).test(rec));
    // 2. …gating on HOURS, not money. A non-billable haul has no total by
    //    definition, so a money gate would drop exactly these rows.
    assert('and gates on hours, not money, so a non-billable haul still goes',
      /if \(!\(c\.hrs > 0\)\)/.test(rec) && !/if \(!\(c\.total > 0\)\)/.test(rec));
    // 3. …matching the company by name, falling back to the customer — which is
    //    what files these under the customer whose day it was.
    assert('and files it under the row\'s customer when no name is set',
      /const key\s+= \(row\.name \|\| row\.customer \|\| ''\)/.test(rec));
    // 4. Intercompany's EES Other sub-tab reads that same tag.
    assert('Intercompany has an EES Other sub-tab',
      new RegExp(`switchCiDiv\\('${IC_SOURCES.DUST_EES_OTHER}'\\)`).test(IC));
    assert('and it selects on the source the dust tab writes',
      /entries\.filter\(e => \(e\.source \|\| 'trucking'\) === ciDivFilter\)/.test(IC)
      && new RegExp(`ciDivFilter === '${IC_SOURCES.DUST_EES_OTHER}'`).test(IC));
    // 5. …and counts a Non-Billable row's hours in its own column, which is
    //    where every row this file posts for a customer haul lands.
    assert('a Non-Billable row\'s hours are counted separately over there',
      /nonBillHrs \+= hrs/.test(IC));

    // The row this file writes has to satisfy that reconciler: hours above zero
    // and a customer to file it under, or it never leaves the dust tab.
    store.clear();
    const [row] = await insertEesOtherRows(sql, 'ACME',
      entry({ id: 606, job_id: 'co-cnx', job_label: 'CNX', ees_customer: null }),
      [{ dest: 'ees', company: 'CNX', start_time: '05:00', end_time: '09:00' }]);
    assert('the row carries hours to collect', row.actual_hours === 4);
    assert('and a customer to file them under', row.customer === 'CNX');
    assert('marked Non-Billable, so they land in the non-billable column',
      row.billing === 'Non-Billable');
  }

  console.log('\n[the two jobs are offered under dust, and only dust]');
  {
    const JOBS = require('fs').readFileSync(path.resolve(__dirname, '../api/timesheet-jobs.js'), 'utf8');
    assert('pre loading is offered', /id: 'ees:preloading', label: 'EES - Pre Loading'/.test(JOBS));
    assert('washing is offered', /id: 'ees:washing',\s+label: 'EES - Washing'/.test(JOBS));
    const dustFn = JOBS.slice(JOBS.indexOf('async function dustJobs'), JOBS.indexOf('async function quarryJobs'));
    assert('dustJobs returns them alongside the customers', /return \[\.\.\.EES_JOBS/.test(dustFn));
    // No other division may hand them out. Counting every mention used to do
    // that, but the Scheduler board now imports the list to tell the two
    // activities apart from the dust customers (api/scheduler/board.js) — which
    // is READING it, not offering it. So the check is what it was always about:
    // exactly one job-picker function spreads EES_JOBS, and it is dustJobs.
    const spreads = (JOBS.match(/\.\.\.EES_JOBS/g) || []).length;
    assert('no other division offers them', spreads === 1, `${spreads} spreads`);
  }

  console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
