#!/usr/bin/env node
'use strict';
/**
 * Dust timesheet → Dust Control Tracking injection tests.
 *
 * Run: node scripts/test-dust-injection.js
 *
 * A dust customer haul posts TWO rows when payroll approves it: the Truck
 * Tracking row (covered by test-trucking-injection.js) and the Dust Control
 * Tracking row the dust office bills from. This exercises the second one against
 * an in-memory mock of the `sql` tagged template. Verifies:
 *   - the row autofills date / times / customer from the timesheet, and takes
 *     the company man, location and gallons from the approve modal,
 *   - the state follows the location, and each vehicle's rate follows the
 *     customer's default before the vehicle's own — the cascade dust.html runs,
 *   - Vehicle 1 defaults to the unit the driver logged, Vehicle 2 to the escort
 *     that customer usually gets, and only when they carry an escort rate,
 *   - an absent modal field derives, a blank one is obeyed (bulk approve vs a
 *     deliberately cleared box),
 *   - injection is idempotent, and preserves the invoice columns the dust office
 *     owns across a re-approval,
 *   - a slot that moves to another customer holds that customer's own material
 *     and invoice (from its one earlier haul that day) or starts blank, read
 *     off the STORED row, and Mathis reports the invoice the table holds; a
 *     customer renamed in the Dust tab's list is still the same customer
 *     where a payroll-approved Dust timesheet or split card ties its old name
 *     to its id (a draft does not), and a name with no such tie (renamed,
 *     deleted, free-typed) is never guessed at; a name differing only by
 *     whitespace String.trim() takes at either end is the same customer (the
 *     evidence SQL itself runs in scripts/test-dust-rename-proof-sql.js),
 *   - un-approve removes the row and its Intercompany billing entry,
 *   - the tab's own saves can neither drop a payroll row nor resurrect one,
 *   - the read-time sweep drops rows whose entry is gone, un-approved or moved.
 *
 * The injections, removers and the sweep run on a test database (PG_TEST_URL),
 * the rest on the mock (scripts/lib/blob-db-sql.js).
 */

const path = require('path');
const { _test } = require('../api/timesheet-entries.js');
const {
  needsDustTrackingRow, dustRowId, validateDustInjection, dustOptionsForEntry,
  insertDustTrackingRow, insertDustTrackingRows, removeDustTrackingRows,
  dustHasInjectedRow, dustSplitForEntry, dustCompanyDirectory,
} = _test;
const {
  findStaleDustRows, mergeInjectedDustRows, sweepInjectedDustRows,
  isInjectedDustRowId, DUST_TAB_FIELDS,
} = require('../api/lib/dust-injected.js');

const IC_BLOB = 'fct_intercompany_billing_entries';
const IC_REMOVED_BLOB = 'fct_intercompany_removed_entries';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

// ── In-memory mock of the neon `sql` tagged template ────────────────────────
// Backs the surfaces the dust helpers touch: the dust config tables, the
// dust_control_entries table itself, app_data (the shared IC blobs), the IC
// mirror table, and timesheet_entries (for the sweep).
function mockSql(initial = {}) {
  const store = {
    companies: (initial.companies || []).slice(),   // {id,name,v1_rate,v2_rate}
    men:       (initial.men       || []).slice(),   // {dust_company_id,name}
    locations: (initial.locations || []).slice(),   // {dust_company_id,name,state}
    equipment: (initial.equipment || []).slice(),   // {name,unit_number,vehicle_rate}
    dce:       new Map((initial.dce || []).map(r => [r.id, r])),  // dust_control_entries
    appData:   new Map(Object.entries(initial.appData || {})),
    icMirror:  new Map(Object.entries(initial.icMirror || {})),
    entries:   new Map((initial.entries || []).map(e => [Number(e.id), e])),
    // dropdown_lists rows, by list_name — the Material and MU lists the approve
    // modal offers on a haul billed off Other Billing.
    lists:     Object.assign({}, initial.lists || {}),
    audits:    [],
  };
  const like = (v, pattern) => String(v).startsWith(String(pattern).replace(/%$/, ''));

  const sql = (strings, ...values) => {
    const q = strings.join(' ').replace(/\s+/g, ' ').trim();

    // One customer, by id or by name. The whole-directory read (ORDER BY name,
    // no id/name predicate) is a different query — see below.
    if (q.startsWith('SELECT id, name, v1_rate, v2_rate FROM dust_companies') && !q.includes('ORDER BY name')) {
      const [, needle] = values;
      const byId = q.includes('AND id =');
      return Promise.resolve(store.companies.filter(c => (byId ? c.id : c.name) === needle));
    }
    if (q.startsWith('SELECT name FROM dust_company_personnel')) {
      return Promise.resolve(store.men.filter(m => m.dust_company_id === values[0]));
    }
    if (q.startsWith('SELECT name, state FROM dust_company_locations')) {
      return Promise.resolve(store.locations.filter(l => l.dust_company_id === values[0]));
    }
    if (q.startsWith('SELECT name, unit_number, vehicle_rate FROM dust_equipment')) {
      return Promise.resolve(store.equipment.slice());
    }
    // The learned escort: newest non-blank vehicle2 for this customer, never one
    // of the rows this very entry is about to rewrite.
    if (q.startsWith('SELECT vehicle2 FROM dust_control_entries')) {
      const [, company, minePrefix] = values;
      const hits = [...store.dce.values()]
        .filter(r => r.company === company && r.vehicle2 && !like(r.id, minePrefix))
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
      return Promise.resolve(hits.length ? [{ vehicle2: hits[0].vehicle2 }] : []);
    }
    if (q.startsWith('SELECT * FROM dust_control_entries') && q.includes('AND id =')) {
      const r = store.dce.get(values[1]);
      return Promise.resolve(r ? [r] : []);
    }
    // Every leg of one entry. Not the guard's "id LIKE 'tsd-%'" sweep, whose
    // pattern is a literal rather than a bound value — that one is below.
    if (q.startsWith('SELECT * FROM dust_control_entries')
        && q.includes('AND id LIKE') && !q.includes("'tsd-%'")) {
      return Promise.resolve([...store.dce.values()].filter(r => like(r.id, values[1])));
    }
    // dustCompanyDirectory: every customer, with its men and pads.
    if (q.startsWith('SELECT id, name, v1_rate, v2_rate FROM dust_companies') && q.includes('ORDER BY name')) {
      return Promise.resolve(store.companies.slice().sort((a, b) => a.name.localeCompare(b.name)));
    }
    if (q.startsWith('SELECT p.dust_company_id, p.name FROM dust_company_personnel')) {
      return Promise.resolve(store.men.map(m => ({ ...m })));
    }
    if (q.startsWith('SELECT l.dust_company_id, l.name, l.state FROM dust_company_locations')) {
      return Promise.resolve(store.locations.map(l => ({ ...l })));
    }
    if (q.startsWith('SELECT id FROM dust_control_entries') && q.includes('id LIKE')) {
      return Promise.resolve([...store.dce.values()].filter(r => like(r.id, values[1])).map(r => ({ id: r.id })));
    }
    if (q.startsWith('SELECT 1 AS found FROM dust_control_entries')) {
      const hit = [...store.dce.values()].some(r => like(r.id, values[1]));
      return Promise.resolve(hit ? [{ found: 1 }] : []);
    }
    if (q.startsWith('SELECT * FROM dust_control_entries') && q.includes("id LIKE 'tsd-%'")) {
      return Promise.resolve([...store.dce.values()].filter(r => isInjectedDustRowId(r.id)));
    }
    if (q.startsWith('INSERT INTO dust_control_entries')) {
      // Template order mirrors insertDustTrackingRow's VALUES list.
      const [id, , date, start_time, end_time, company, company_man, location, state,
             vehicle1, v1_unit, v1_rate, vehicle2, v2_unit, v2_rate, gallons_ub,
             inv_number, inv_sent, inv_received, inv_status, cm_approval, inv_location] = values;
      store.dce.set(id, {
        id, date, start_time, end_time, company, company_man, location, state,
        vehicle1, v1_unit, v1_rate, vehicle2, v2_unit, v2_rate, gallons_ub,
        inv_number, inv_sent, inv_received, inv_status, cm_approval, inv_location,
      });
      return Promise.resolve([]);
    }
    if (q.startsWith('DELETE FROM dust_control_entries')) {
      (values[values.length - 1] || []).forEach(id => store.dce.delete(id));
      return Promise.resolve([]);
    }
    if (q.startsWith('INSERT INTO dust_control_audit_log')) {
      // company, row, action, username, changes, snapshot (the changes slot
      // carries payroll's overwrite of a moved slot's office details).
      const changes = values.length >= 6 && values[4] ? JSON.parse(values[4]) : null;
      store.audits.push({ row_id: values[1], action: values[2], changes });
      return Promise.resolve([]);
    }
    // removeIcBillingEntries: key, source, ids, source, ids, key
    if (q.startsWith('WITH hits AS') && q.includes('jsonb_array_elements')) {
      const [key, source, ids] = values;
      const cur = store.appData.get(key);
      if (!Array.isArray(cur)) return Promise.resolve([{ removed: 0 }]);
      const hit = e => e && e.source === source && ids.includes(String(e.source_id || ''));
      const next = cur.filter(e => !hit(e));
      const removed = cur.length - next.length;
      if (removed) store.appData.set(key, next);
      return Promise.resolve([{ removed }]);
    }
    if (q.startsWith('DELETE FROM intercompany_billing_entries')) {
      (values[values.length - 1] || []).forEach(id => store.icMirror.delete(id));
      return Promise.resolve([]);
    }
    // clearIcSuppression: source, sourceId, key
    if (q.startsWith('UPDATE app_data') && q.includes('jsonb_array_elements')) {
      const [source, sourceId, key] = values;
      const cur = store.appData.get(key);
      if (!Array.isArray(cur)) return Promise.resolve([]);
      const next = cur.filter(t => !(t && t.source === source && t.source_id === sourceId));
      if (next.length === cur.length) return Promise.resolve([]);
      store.appData.set(key, next);
      return Promise.resolve([{ cleared: 1 }]);
    }
    // dustRosterNames: the normalized dropdown rows, unioned with the dust_lists
    // blob's copy. Both are asked for; either can be empty.
    if (q.startsWith('SELECT value FROM dropdown_lists')) {
      const listName = values[1];
      return Promise.resolve((store.lists[listName] || []).map(v => ({ value: v })));
    }
    if (q.startsWith('SELECT value FROM app_data')) {
      const key = values[0];
      return Promise.resolve(store.appData.has(key) ? [{ value: store.appData.get(key) }] : []);
    }
    if (q.startsWith('SELECT id, status, entry_type, division, job_id')
        && q.includes('FROM timesheet_entries')) {
      const ids = values[values.length - 1] || [];
      return Promise.resolve(ids.map(id => store.entries.get(Number(id))).filter(Boolean));
    }
    // dustRenamedCustomers: the job ids the payroll-approved Dust timesheets
    // filed under a departed name were filed under. The key is the SQL's own,
    // lower(btrim(coalesce(job_label, ''), DUST_NAME_SPACE)): the whitespace
    // String.trim() takes. Each condition is honoured only while the statement
    // still asks it. scripts/test-dust-rename-proof-sql.js runs the real SQL.
    const evidenceKey = v => String(v == null ? '' : v).trim().toLowerCase();
    if (q.startsWith('SELECT DISTINCT job_label, job_id FROM timesheet_entries')) {
      const co = values[0], keys = values[values.length - 1];
      const dustOnly = q.includes("division = 'dust'");
      const approvedOnly = q.includes("status = 'approved'");
      const hits = new Map();
      for (const e of store.entries.values()) {
        if ((e.company_code || co) !== co || (dustOnly && e.division !== 'dust')) continue;
        if (approvedOnly && e.status !== 'approved') continue;
        if (!(keys || []).includes(evidenceKey(e.job_label))) continue;
        hits.set(JSON.stringify([e.job_label, e.job_id]), { job_label: e.job_label, job_id: e.job_id });
      }
      return Promise.resolve([...hits.values()]);
    }
    // ...and the Dust hauls approved days' split cards routed under it
    // (timesheet_entries.split_destinations).
    if (q.startsWith("SELECT DISTINCT s.item -> 'dest' ->> 'job_label'")) {
      const co = values[0], keys = values[values.length - 1];
      const dustOnly = q.includes("->> 'division' = 'dust'");
      const approvedOnly = q.includes("t.status = 'approved'");
      const hits = new Map();
      for (const e of store.entries.values()) {
        if ((e.company_code || co) !== co || (approvedOnly && e.status !== 'approved')) continue;
        for (const r of Array.isArray(e.split_destinations) ? e.split_destinations : []) {
          const d = r && r.dest;
          if (!d || (dustOnly && d.division !== 'dust')) continue;
          if (!(keys || []).includes(evidenceKey(d.job_label))) continue;
          hits.set(JSON.stringify([d.job_label, d.job_id]), { job_label: d.job_label, job_id: d.job_id });
        }
      }
      return Promise.resolve([...hits.values()]);
    }
    throw new Error('Unexpected query in mock: ' + q.slice(0, 90));
  };
  return { sql, store };
}

// The approve's injections, the un-approve's removers and the read-time sweep
// run on the test database (PR 7A G2): the rows come out in one locked
// statement with their tombstones, which the mock above cannot answer. The
// dust rows, the shared billing lists and their mirror read here as they did
// from the mock (scripts/lib/blob-db-sql.js); the dust config, the rosters and
// the timesheet entries stay on it.
const { dbStore, appDataMap, rowsMap, icBySource } = require('./lib/blob-db-sql');
const DCE_COLUMNS = ['id', 'date', 'start_time', 'end_time', 'company', 'company_man', 'location', 'state',
  'vehicle1', 'v1_unit', 'v1_rate', 'vehicle2', 'v2_unit', 'v2_rate', 'gallons_ub',
  'inv_number', 'inv_sent', 'inv_received', 'inv_status', 'cm_approval', 'inv_location'];
function makeSql(initial = {}) {
  return dbStore(mockSql(initial), {
    co: CO, maps: { dce: rowsMap('dust_control_entries', DCE_COLUMNS), appData: appDataMap(), icMirror: icBySource() },
  });
}

const CO = 'ACME';

// The dust config a company like the one in the screenshots would have: CNX
// takes an escort (V2 default set), Northeast does not.
const CONFIG = {
  companies: [
    { id: 'co-cnx',  name: 'CNX',   v1_rate: 130, v2_rate: 60 },
    { id: 'co-ne',   name: 'Northeast Natural Energy', v1_rate: 130, v2_rate: null },
  ],
  men: [
    { dust_company_id: 'co-cnx', name: 'Steve Quinn' },
    { dust_company_id: 'co-ne',  name: 'Chris Patterson' },
  ],
  locations: [
    { dust_company_id: 'co-cnx', name: 'Deer Lick Compressor', state: 'PA' },
    { dust_company_id: 'co-cnx', name: 'Mamont Lay Down Yard', state: 'PA' },
    { dust_company_id: 'co-ne',  name: 'Sullivan Lease',       state: 'WV' },
  ],
  equipment: [
    { name: 'Distributor Truck 4000', unit_number: '4000', vehicle_rate: 99 },
    { name: 'Escort Vehicle 7549',    unit_number: '7549', vehicle_rate: 50 },
  ],
  // One historical CNX row, so the escort can be learned from it.
  dce: [{
    id: 'manual-1', company: 'CNX', date: '2026-08-10',
    vehicle1: 'Distributor Truck 4000', vehicle2: 'Escort Vehicle 7549',
  }],
};

// Raw timesheet_entries row shape (as returned by RETURNING *)
function entry(over = {}) {
  return {
    id: 42, company_code: CO, username: 'barrmike', entry_type: 'daily',
    division: 'dust', work_date: '2026-08-13',
    job_id: 'co-cnx', job_label: 'CNX',
    start_time: '06:30', end_time: '15:30', computed_hours: 9.0, travel_hours: 0,
    notes: '', truck_unit: 'Distributor Truck 4000', truck_description: '',
    ...over,
  };
}

(async () => {
  console.log('Dust Control Tracking injection helpers\n');

  // ── The gate ─────────────────────────────────────────────────────────────
  console.log('[which entries post a dust tracking row]');
  {
    assert('dust customer haul        → posts', needsDustTrackingRow(entry()));
    assert('dust EES pre-loading      → does NOT', !needsDustTrackingRow(entry({ job_id: 'ees:preloading' })));
    assert('dust EES washing          → does NOT', !needsDustTrackingRow(entry({ job_id: 'ees:washing' })));
    assert('dust with no job          → does NOT', !needsDustTrackingRow(entry({ job_id: null })));
    assert('trucking entry            → does NOT', !needsDustTrackingRow(entry({ division: 'trucking' })));
    assert('time off                  → does NOT', !needsDustTrackingRow(entry({ entry_type: 'time_off' })));
    assert('null entry                → does NOT', !needsDustTrackingRow(null));
    // The gate decides whether to INJECT, and it is one function called at both
    // of the two sites that do (approve and resplit). Inlining it at either is
    // how the two start disagreeing about which days post a dust row.
    const SRC = require('fs').readFileSync(path.resolve(__dirname, '../api/timesheet-entries.js'), 'utf8');
    const calls = (SRC.match(/needsDustTrackingRow\(existing\)/g) || []).length;
    assert('approve and resplit share the injection gate', calls === 2, `found ${calls}`);
    // The TEARDOWNS ask it nothing. They used to, and it was right while a dust
    // row could only come from a dust entry — the division override ended that,
    // and a teardown that skips a turf day leaves the dust office billing work
    // payroll has withdrawn. Every sweep now goes through one helper that names
    // every remover and is called with no question asked first.
    const sweeper = /async function removeSplitDestinationRows\([\s\S]{0,1200}?\n\}/.exec(SRC);
    assert('the destination sweep reaches the dust grids',
      !!sweeper
      && /removeDustTrackingRows\(sql, companyCode, entry\)/.test(sweeper[0])
      && /removeObRows\(sql, companyCode, entry\)/.test(sweeper[0]));
    const gatedSweep = /needsDustTrackingRow\(existing\)\)\s*\{[\s\S]{0,200}?removeDustTrackingRows/.test(SRC);
    assert('and no teardown sits behind the injection gate', !gatedSweep);
  }

  // ── validateDustInjection: absent vs blank ───────────────────────────────
  console.log('\n[absent means derive, blank means blank]');
  {
    const one = raw => validateDustInjection(raw).rows[0];
    const fields = one({});
    assert('bulk approve sends nothing → every field absent',
      Object.keys(fields).length === 0);
    assert('no dust key at all is one derived row',
      validateDustInjection(undefined).rows.length === 1);
    const cleared = one({ vehicle2: '', gallons_ub: '' });
    assert('a cleared box is present and empty, not absent',
      cleared.vehicle2 === '' && cleared.gallons_ub === '');
    assert('an explicit null is treated as no opinion',
      Object.keys(one({ vehicle2: null })).length === 0);
    assert('gallons round to 4dp', one({ gallons_ub: '1234.56789' }).gallons_ub === 1234.5679);
    assert('a negative rate is rejected', !!validateDustInjection({ v1_rate: -1 }).error);
    assert('a non-numeric gallons figure is rejected', !!validateDustInjection({ gallons_ub: 'lots' }).error);
    assert('a rate past the cap is rejected', !!validateDustInjection({ v2_rate: 1e9 }).error);
  }

  // ── validateDustInjection: the split payload ─────────────────────────────
  console.log('\n[a day split across customers]');
  {
    const split = validateDustInjection({
      rows: [
        { company: 'CNX',    start_time: '05:00', end_time: '10:00', gallons_ub: 4000 },
        { company: 'Antero', start_time: '10:00', end_time: '15:00', gallons_ub: 2000 },
      ],
    });
    assert('both legs come back, in order',
      split.rows.length === 2 && split.rows[0].company === 'CNX' && split.rows[1].company === 'Antero');
    assert('each leg keeps its own window and gallons',
      split.rows[1].start_time === '10:00' && split.rows[1].gallons_ub === 2000);
    // The flat object shape is what a payroll page cached from before the split
    // existed still sends, and what bulk approve's absence resolves to.
    assert('the old flat shape is still one leg',
      validateDustInjection({ gallons_ub: 10 }).rows.length === 1);
    assert('a bare array of legs is accepted too',
      validateDustInjection([{ gallons_ub: 1 }, { gallons_ub: 2 }]).rows.length === 2);
    assert('a leg with a bad time is rejected',
      !!validateDustInjection({ rows: [{ start_time: '25:00' }] }).error);
    assert('a cleared time is kept as a deliberate blank',
      validateDustInjection({ rows: [{ end_time: '' }] }).rows[0].end_time === '');
    assert('no legs at all is rejected', !!validateDustInjection({ rows: [] }).error);
    assert('past the leg cap is rejected',
      !!validateDustInjection({ rows: Array.from({ length: 7 }, () => ({})) }).error);
  }

  // ── dustOptionsForEntry ──────────────────────────────────────────────────
  console.log('\n[what the approve modal is offered]');
  {
    const { sql } = makeSql(CONFIG);
    const o = await dustOptionsForEntry(sql, CO, entry());
    assert('customer resolved by job_id', o.known && o.company === 'CNX');
    assert('its company men are offered', o.men.join() === 'Steve Quinn');
    assert('its locations are offered, with states',
      o.locations.length === 2 && o.locations[0].state === 'PA');
    assert('the division equipment list is offered', o.equipment.length === 2);
    assert('the customer V1/V2 defaults come back', o.v1_rate === 130 && o.v2_rate === 60);
    assert('the escort is learned from that customer\'s rows',
      o.usual_vehicle2 === 'Escort Vehicle 7549');

    // A customer renamed since the driver submitted still resolves by label.
    const o2 = await dustOptionsForEntry(sql, CO, entry({ job_id: 'gone', job_label: 'CNX' }));
    assert('falls back to matching the customer by name', o2.known && o2.company === 'CNX');

    // No escort rate configured → no escort suggested.
    const o3 = await dustOptionsForEntry(sql, CO, entry({ job_id: 'co-ne', job_label: 'Northeast Natural Energy' }));
    assert('a customer with no V2 rate is offered no escort', o3.usual_vehicle2 === '');

    const o4 = await dustOptionsForEntry(sql, CO, entry({ job_id: 'nope', job_label: 'Someone Else' }));
    assert('an unknown customer still returns the equipment list',
      !o4.known && o4.company === 'Someone Else' && o4.equipment.length === 2);
  }

  // ── The injected row ─────────────────────────────────────────────────────
  console.log('\n[the row a supervisor\'s approval posts]');
  {
    const { sql, store } = makeSql(CONFIG);
    const row = await insertDustTrackingRow(sql, CO, entry(), {
      company_man: 'Steve Quinn',
      location:    'Deer Lick Compressor',
      state:       'PA',
      vehicle1:    'Distributor Truck 4000',
      v1_rate:     130,
      vehicle2:    'Escort Vehicle 7549',
      v2_rate:     60,
      gallons_ub:  1660,
    });
    assert('id is stable and derived from the entry', row.id === dustRowId(42));
    assert('date comes off the timesheet',   row.date === '2026-08-13');
    assert('times come off the timesheet',   row.start_time === '06:30' && row.end_time === '15:30');
    assert('customer comes off the timesheet', row.company === 'CNX');
    assert('company man is the approver\'s',  row.company_man === 'Steve Quinn');
    assert('location is the approver\'s',     row.location === 'Deer Lick Compressor');
    assert('gallons are the approver\'s',     row.gallons_ub === 1660);
    assert('unit numbers are filled from the equipment list',
      row.v1_unit === '4000' && row.v2_unit === '7549');
    assert('it reached the table', store.dce.has(dustRowId(42)));
    assert('the dust audit log records where it came from',
      store.audits.length === 1 && store.audits[0].action === 'INSERT');
    // No hours column: the tab derives Total Time from start and end, and a
    // stored figure would be a second source of truth for the same number.
    assert('no hours are stored on the row', !('total_hours' in row));
  }

  // ── The cascades, when the modal leaves it to the customer ───────────────
  console.log('\n[state, rates and the escort follow the customer]');
  {
    const { sql } = makeSql(CONFIG);
    // Only what the supervisor genuinely knows — everything else absent.
    const row = await insertDustTrackingRow(sql, CO, entry(), {
      company_man: 'Steve Quinn', location: 'Deer Lick Compressor', gallons_ub: 1660,
    });
    assert('state follows the location', row.state === 'PA');
    assert('vehicle 1 defaults to the unit the driver logged',
      row.vehicle1 === 'Distributor Truck 4000');
    assert('vehicle 2 defaults to the customer\'s usual escort',
      row.vehicle2 === 'Escort Vehicle 7549');
    assert('the customer\'s V1 default beats the vehicle\'s own rate (130, not 99)',
      row.v1_rate === 130);
    assert('the customer\'s V2 default beats the vehicle\'s own rate (60, not 50)',
      row.v2_rate === 60);
  }
  {
    // A customer with no rate of its own falls back to the vehicle's.
    const cfg = JSON.parse(JSON.stringify(CONFIG));
    cfg.companies[0].v1_rate = null;
    const { sql } = makeSql(cfg);
    const row = await insertDustTrackingRow(sql, CO, entry(), { location: 'Deer Lick Compressor' });
    assert('with no customer default, the vehicle\'s own rate is used', row.v1_rate === 99);
  }
  {
    const { sql } = makeSql(CONFIG);
    // A box the supervisor deliberately cleared must stay cleared — the escort
    // suggestion is a default, not a correction.
    const row = await insertDustTrackingRow(sql, CO, entry(), { vehicle2: '', v2_rate: '' });
    assert('a cleared escort stays cleared', row.vehicle2 === '' && row.v2_rate === '');
    assert('and its unit is not invented either', row.v2_unit === '');
  }
  {
    const { sql } = makeSql(CONFIG);
    // The tab multiplies rate x hours without looking at the vehicle NAME, so a
    // rate left behind after the vehicle was cleared is a real charge for a
    // truck that never rolled.
    const row = await insertDustTrackingRow(sql, CO, entry(), {
      vehicle1: '', v1_rate: 130, vehicle2: '', v2_rate: 60,
    });
    assert('an emptied slot bills nothing, whatever rate was left in the box',
      row.v1_rate === '' && row.v2_rate === '');
    assert('and carries no unit either', row.v1_unit === '' && row.v2_unit === '');
  }
  {
    // The columns are NUMERIC(10,4): six integer digits. A ceiling wider than
    // that does not reject a fat-fingered figure, it lets Postgres 22003 roll
    // the whole approval back with a 500.
    assert('a rate past what NUMERIC(10,4) holds is rejected up front',
      !!validateDustInjection({ v1_rate: 1000000 }).error);
    assert('so are gallons past it',
      !!validateDustInjection({ gallons_ub: 1000000 }).error);
    assert('the widest storable figure is still accepted',
      validateDustInjection({ gallons_ub: 999999.9999 }).rows[0].gallons_ub === 999999.9999);
    assert('a realistic gallons figure is unaffected',
      validateDustInjection({ gallons_ub: 4730 }).rows[0].gallons_ub === 4730);
  }
  {
    const { sql } = makeSql(CONFIG);
    // Bulk approve: nothing entered at all.
    const row = await insertDustTrackingRow(sql, CO, entry(), {});
    assert('bulk approve still fills in what the customer implies',
      row.vehicle1 === 'Distributor Truck 4000' && row.v1_rate === 130 &&
      row.vehicle2 === 'Escort Vehicle 7549'    && row.v2_rate === 60);
    assert('and leaves what only the supervisor knows blank',
      row.company_man === '' && row.location === '' && row.state === '' && row.gallons_ub === '');
  }
  {
    const { sql } = makeSql(CONFIG);
    // An explicit state beats the location's — a job across a state line.
    const row = await insertDustTrackingRow(sql, CO, entry(), {
      location: 'Deer Lick Compressor', state: 'OH',
    });
    assert('an explicit state overrides the location\'s', row.state === 'OH');
  }

  // ── Idempotence + the office's own columns ───────────────────────────────
  console.log('\n[re-approving keeps the office\'s invoice work]');
  {
    const { sql, store } = makeSql(CONFIG);
    await insertDustTrackingRow(sql, CO, entry(), { location: 'Deer Lick Compressor', gallons_ub: 1660 });
    // The dust office bills it.
    const stored = store.dce.get(dustRowId(42));
    stored.inv_number = 'INV-1001';
    stored.inv_sent   = '2026-08-14';
    stored.inv_status = 'sent';
    stored.cm_approval = 'SQ';

    // Payroll corrects the hours and re-injects.
    const again = await insertDustTrackingRow(sql, CO, entry({ end_time: '16:00' }),
      { location: 'Deer Lick Compressor', gallons_ub: 1700 });
    assert('re-injection replaces, never duplicates', store.dce.size === 2); // the manual row + ours
    assert('the correction landed', again.end_time === '16:00' && again.gallons_ub === 1700);
    for (const f of DUST_TAB_FIELDS.filter(f => ['inv_number', 'inv_sent', 'inv_status', 'cm_approval'].includes(f))) {
      assert(`the office's ${f} survives`, !!again[f]);
    }
    assert('the row keeps its identity', again.id === dustRowId(42));

    // Preserving them by reading them back and echoing them into the UPDATE is
    // not enough: there is no transaction on Neon, so an invoice number the
    // office typed between that read and this write would be echoed away again.
    // While the slot is still the same customer's haul, the DO UPDATE SET list
    // must keep each office column's stored value. It may take the new one only
    // when the stored row's customer is not the arriving one (SF-001: the
    // stored details are then the customer who left's) and not its old name
    // either (renamed in the list since), and that test is made in the
    // statement itself, on the row as it is at the write. A name is read there
    // by the whitespace String.trim() takes (DUST_NAME_SPACE), as in JS.
    const SRC = require('fs').readFileSync(path.resolve(__dirname, '../api/timesheet-entries.js'), 'utf8');
    const upsert = SRC.slice(SRC.indexOf('INSERT INTO dust_control_entries'));
    const setList = upsert.slice(upsert.indexOf('DO UPDATE SET'), upsert.indexOf('updated_at   = NOW()'));
    const ws      = ', \\$\\{DUST_NAME_SPACE\\}';
    const was     = `lower\\(btrim\\(coalesce\\(dust_control_entries\\.company, ''\\)${ws}\\)\\)`;
    const changed = `CASE WHEN ${was} IS DISTINCT FROM lower\\(btrim\\(coalesce\\(EXCLUDED\\.company, ''\\)${ws}\\)\\)`
                  + `\\s+AND ${was} IS DISTINCT FROM lower\\(btrim\\(\\$\\{renamedFrom\\}::text${ws}\\)\\)`;
    for (const f of DUST_TAB_FIELDS) {
      const guarded = new RegExp(`\\n\\s*${f}\\s*=\\s*${changed}\\s+THEN EXCLUDED\\.${f}\\s+ELSE dust_control_entries\\.${f}\\s+END,`);
      const writes  = (setList.match(new RegExp(`\\n\\s*${f}\\s*=`, 'g')) || []).length;
      assert(`an UPDATE rewrites ${f} only when the slot's customer changed`, guarded.test(setList) && writes === 1,
        `guarded ${guarded.test(setList)}, assignments ${writes}`);
    }
    assert('…while the payroll columns still are rewritten',
      setList.includes('gallons_ub') && setList.includes('company_man') && setList.includes('v1_rate'));
  }

  // ── Approving undoes an Intercompany removal; editing does not ───────────
  console.log('\n[approving overrules an earlier IC removal — editing does not]');
  {
    const suppressed = () => ({
      ...CONFIG,
      appData: { [`${CO}:${IC_REMOVED_BLOB}`]: [{ source: 'dust', source_id: dustRowId(42) }] },
    });
    // Approving is the deliberate statement that this work counts.
    const a = makeSql(suppressed());
    await insertDustTrackingRow(a.sql, CO, entry(), {}, { clearSuppression: true });
    assert('approving clears the suppression',
      a.store.appData.get(`${CO}:${IC_REMOVED_BLOB}`).length === 0);

    // Editing the row is not. Nothing was deleted and nothing needs recovering,
    // so correcting a gallons figure must not silently un-delete an entry
    // somebody removed in Intercompany — the money would just reappear.
    const b = makeSql(suppressed());
    await insertDustTrackingRow(b.sql, CO, entry(), { gallons_ub: 1700 });
    assert('an Edit Row leaves the suppression in place',
      b.store.appData.get(`${CO}:${IC_REMOVED_BLOB}`).length === 1);
  }

  // ── Un-approve ───────────────────────────────────────────────────────────
  console.log('\n[un-approve takes the row and its billing back]');
  {
    const { sql, store } = makeSql({
      ...CONFIG,
      appData: { [`${CO}:${IC_BLOB}`]: [
        { source: 'dust',     source_id: dustRowId(42), total: 945 },
        { source: 'dust',     source_id: 'manual-1',    total: 380 },
        { source: 'trucking', source_id: 'tst-42-row',  total: 1089 },
      ] },
      icMirror: { [dustRowId(42)]: {}, 'manual-1': {} },
    });
    await insertDustTrackingRow(sql, CO, entry(), {});
    assert('the guard sees the injected row', await dustHasInjectedRow(sql, CO, entry()));

    const removed = await removeDustTrackingRows(sql, CO, entry());
    assert('one row removed', removed === 1);
    assert('it is gone from the table', !store.dce.has(dustRowId(42)));
    assert('the manual row is untouched', store.dce.has('manual-1'));

    const ic = store.appData.get(`${CO}:${IC_BLOB}`);
    assert('its dust billing entry went with it',
      !ic.some(e => e.source === 'dust' && e.source_id === dustRowId(42)));
    assert('the other customer\'s billing entry is untouched',
      ic.some(e => e.source_id === 'manual-1'));
    assert('the Truck Tracking billing entry is left to its own un-approve',
      ic.some(e => e.source === 'trucking'));
    assert('the IC mirror row is cleared too', !store.icMirror.has(dustRowId(42)));
    assert('the guard no longer sees a row', !(await dustHasInjectedRow(sql, CO, entry())));
  }

  // ── Re-edit pre-fill ─────────────────────────────────────────────────────
  console.log('\n[Edit Row reads the posted row back]');
  {
    const { sql } = makeSql(CONFIG);
    await insertDustTrackingRow(sql, CO, entry(), {
      company_man: 'Steve Quinn', location: 'Deer Lick Compressor', gallons_ub: 1660,
    });
    const { row } = await dustSplitForEntry(sql, CO, entry());
    assert('every box comes back filled',
      row.company_man === 'Steve Quinn' && row.location === 'Deer Lick Compressor' &&
      row.state === 'PA' && row.vehicle1 === 'Distributor Truck 4000' &&
      row.v1_rate === '130' && row.gallons_ub === '1660');
    const { row: none } = await dustSplitForEntry(sql, CO, entry({ id: 99 }));
    assert('an entry with no row reads back null', none === null);
  }

  // ── One day, two customers ───────────────────────────────────────────────
  // The case this whole split exists for: ten hours, 4,000 gallons to the
  // customer on the timesheet and 2,000 to another, each its own invoice line.
  console.log('\n[a day split across two customers posts two rows]');
  {
    const { sql, store } = makeSql({
      ...CONFIG,
      companies: [...CONFIG.companies, { id: 'co-ant', name: 'Antero', v1_rate: 145, v2_rate: null }],
      locations: [...CONFIG.locations, { dust_company_id: 'co-ant', name: 'Bear Hollow', state: 'WV' }],
      men:       [...CONFIG.men,       { dust_company_id: 'co-ant', name: 'Maximus Lockerbie' }],
    });
    const day = entry({ start_time: '05:00', end_time: '15:00' });
    const rows = await insertDustTrackingRows(sql, CO, day, [
      { location: 'Deer Lick Compressor', start_time: '05:00', end_time: '10:00', gallons_ub: 4000 },
      { company: 'Antero', company_man: 'Maximus Lockerbie', location: 'Bear Hollow',
        start_time: '10:00', end_time: '15:00', gallons_ub: 2000 },
    ]);
    assert('two rows are posted', rows.length === 2);
    assert('leg 1 keeps the historic id, leg 2 gets its own',
      rows[0].id === dustRowId(42) && rows[1].id === dustRowId(42, 2));
    assert('each leg bills its own window',
      rows[0].start_time === '05:00' && rows[0].end_time === '10:00' &&
      rows[1].start_time === '10:00' && rows[1].end_time === '15:00');
    assert('each leg bills its own gallons',
      rows[0].gallons_ub === 4000 && rows[1].gallons_ub === 2000);
    assert('leg 1 stays with the timesheet customer', rows[0].company === 'CNX');
    assert('leg 2 goes to the customer it names',     rows[1].company === 'Antero');
    // The whole point of resolving a leg's options by ITS company: Antero's own
    // V1 default, and its own pad's state — not CNX's.
    assert('leg 2 takes its rate from the customer it named',
      rows[1].v1_rate === 145 && rows[0].v1_rate === 130);
    assert('leg 2\'s state follows its own pad', rows[1].state === 'WV' && rows[0].state === 'PA');
    assert('a customer with no escort rate is sent no escort', rows[1].vehicle2 === '');
    assert('both reached the table', store.dce.has(dustRowId(42)) && store.dce.has(dustRowId(42, 2)));

    // Re-editing reads both back, in leg order, for the modal to re-fill.
    const back = await dustSplitForEntry(sql, CO, day);
    assert('both legs read back in order',
      back.rows.length === 2 && back.rows[0].company === 'CNX' && back.rows[1].company === 'Antero');
    assert('their windows read back too',
      back.rows[0].end_time === '10:00' && back.rows[1].start_time === '10:00');
    assert('a page that only knows one row still gets the first leg',
      back.row && back.row.id === dustRowId(42));

    // Correcting the day back down to one customer must take leg 2's row — and
    // its billing entry — with it, or Antero keeps being invoiced for a haul the
    // timesheet no longer says happened.
    const after = await insertDustTrackingRows(sql, CO, day, [
      { location: 'Deer Lick Compressor', start_time: '05:00', end_time: '15:00', gallons_ub: 6000 },
    ]);
    assert('dropping a leg leaves one row', after.length === 1);
    assert('and takes the dropped leg out of the table',
      store.dce.has(dustRowId(42)) && !store.dce.has(dustRowId(42, 2)));
    assert('the surviving leg is rewritten in place',
      store.dce.get(dustRowId(42)).gallons_ub === 6000);
  }

  // ── The invoice stays with the haul it was raised for ───────────────────
  {
    console.log('\n[a removed haul does not hand its invoice to the next one]');
    const { sql, store } = makeSql({
      ...CONFIG,
      companies: [...CONFIG.companies, { id: 'co-ant', name: 'Antero', v1_rate: 145, v2_rate: null }],
    });
    const day = entry({ start_time: '05:00', end_time: '15:00' });
    await insertDustTrackingRows(sql, CO, day, [
      { location: 'Deer Lick Compressor', start_time: '05:00', end_time: '10:00', gallons_ub: 4000 },
      { company: 'Antero', start_time: '10:00', end_time: '15:00', gallons_ub: 2000 },
    ]);
    // The dust office invoices haul 1.
    Object.assign(store.dce.get(dustRowId(42)), {
      inv_number: 'INV-77', inv_status: 'sent', cm_approval: 'MB',
    });
    // A correction on the same customer keeps it…
    const same = await insertDustTrackingRows(sql, CO, day, [
      { location: 'Deer Lick Compressor', start_time: '05:00', end_time: '10:00', gallons_ub: 4500 },
      { company: 'Antero', start_time: '10:00', end_time: '15:00', gallons_ub: 2000 },
    ]);
    assert('a correction keeps the invoice on its own haul',
      same[0].inv_number === 'INV-77' && same[0].inv_status === 'sent');
    // …but Antero sliding into the vacated id does not inherit CNX's invoice.
    const moved = await insertDustTrackingRows(sql, CO, day, [
      { company: 'Antero', location: 'Bear Hollow', start_time: '05:00', end_time: '15:00', gallons_ub: 6000 },
    ]);
    assert('the surviving haul takes the vacated id', moved[0].id === dustRowId(42));
    assert('with a clean invoice sub-row',
      moved[0].inv_number === '' && moved[0].inv_status === '' && moved[0].cm_approval === '',
      JSON.stringify([moved[0].inv_number, moved[0].inv_status, moved[0].cm_approval]));
    assert('and it is the customer that was left', moved[0].company === 'Antero');
  }

  // ── A moved haul keeps its own customer's office details (SF-001) ───────
  // The case above reads the row the injector RETURNS. These read the row the
  // TABLE holds, which is what the dust tab, its invoices and Mathis read. The
  // upsert used to leave the office's seven columns out of its SET list
  // altogether, so a slot whose customer changed kept the old customer's
  // material, invoice number and dates while the moved customer's own row was
  // pruned. A slot now holds its own customer's details, carried from the one
  // earlier haul that customer had, or starts blank.
  {
    const { getPool } = require('./lib/blob-db-sql');
    const engine = require('../api/lib/mathis-data/engine');
    const divisionsData = require('../api/lib/mathis-data/divisions');
    const OFFICE = ['material', 'inv_number', 'inv_sent', 'inv_received', 'inv_status', 'cm_approval', 'inv_location'];
    const SAMPLE = {
      companies: [
        { id: 'co-sa', name: 'Sample Customer A', v1_rate: 120, v2_rate: null },
        { id: 'co-sb', name: 'Sample Customer B', v1_rate: 125, v2_rate: null },
        { id: 'co-sc', name: 'Sample Customer C', v1_rate: 110, v2_rate: null },
      ],
      equipment: [{ name: 'Sample Distributor Truck 1', unit_number: '101', vehicle_rate: 99 }],
    };
    const day = (over = {}) => entry({
      id: 977, username: 'test_driver_one', job_id: 'co-sa', job_label: 'Sample Customer A',
      work_date: '2026-12-10', start_time: '05:00', end_time: '15:00', truck_unit: 'Sample Distributor Truck 1',
      ...over,
    });
    const S1 = dustRowId(977), S2 = dustRowId(977, 2), S3 = dustRowId(977, 3);
    const A_DESK = { material: 'Mag Chloride', inv_number: 'INV-A1', inv_sent: '2026-12-12', inv_received: '2026-12-20',
      inv_status: 'paid', cm_approval: 'Approver A', inv_location: 'Sample Folder A' };
    const B_DESK = { material: 'Calcium', inv_number: 'INV-B2', inv_sent: '2026-12-13', inv_received: '2026-12-21',
      inv_status: 'sent', cm_approval: 'Approver B', inv_location: 'Sample Folder B' };
    const A3_DESK = { material: 'Brine', inv_number: 'INV-A3', inv_sent: '2026-12-14', inv_received: '',
      inv_status: 'sent', cm_approval: 'Approver A', inv_location: 'Sample Folder A' };
    const legOf = (company, start, end) => (company ? { company, start_time: start, end_time: end } : { start_time: start, end_time: end });
    // The dust tab's own save of the office's columns (api/dust-rows.js); payroll never writes them by hand.
    const officeTypes = (id, desk) => getPool().query(
      `UPDATE dust_control_entries
          SET material = $3, inv_number = $4, inv_sent = $5::date, inv_received = $6::date,
              inv_status = $7, cm_approval = $8, inv_location = $9
        WHERE company_code = $1 AND id = $2`,
      [CO, id, ...OFFICE.map(f => desk[f] || null)]);
    const stored = async () => {
      const { rows } = await getPool().query(
        `SELECT id, company, ${OFFICE.map(f => (/^inv_(sent|received)$/.test(f) ? `${f}::text AS ${f}` : f)).join(', ')}
           FROM dust_control_entries WHERE company_code = $1 AND id LIKE $2`, [CO, 'tsd-977-%']);
      return new Map(rows.map(r => [r.id, r]));
    };
    const deskOf = r => (r ? JSON.stringify(OFFICE.map(f => (r[f] == null ? '' : r[f]))) : 'no row');
    const sameDesk = (r, desk) => !!r && OFFICE.every(f => String(r[f] == null ? '' : r[f]) === String(desk[f] || ''));
    const isBlank = r => !!r && OFFICE.every(f => r[f] == null || r[f] === '');
    // A day first approved as these customers, with the office's details then
    // typed onto each slot in turn. Each day gets its own copy of the customer
    // list, so a case can rename or delete a customer in it.
    async function typedDay(legs, desks, over = {}) {
      const h = makeSql(JSON.parse(JSON.stringify(SAMPLE)));
      await insertDustTrackingRows(h.sql, CO, day(over), legs, { clearSuppression: true });
      for (let i = 0; i < desks.length; i++) if (desks[i]) await officeTypes(dustRowId(977, i + 1), desks[i]);
      return h;
    }
    const renameCustomer = (h, id, name) => { h.store.companies.find(c => c.id === id).name = name; };
    const deleteCustomer = (h, id) => { h.store.companies = h.store.companies.filter(c => c.id !== id); };
    // An earlier timesheet filed under this customer name and job id: the id
    // evidence a rename is read from (dustRenamedCustomers).
    let filedId = 5000;
    const filedUnder = (h, label, jobId, over = {}) => {
      const id = ++filedId;
      h.store.entries.set(id, { id, company_code: CO, division: 'dust', entry_type: 'daily', status: 'approved',
        work_date: '2026-11-02', job_label: label, job_id: jobId, ...over });
    };
    const lastChange = (h, id) => { const a = h.store.audits.filter(x => x.row_id === id && x.action === 'UPDATE').pop(); return a ? a.changes : undefined; };
    const icKey = `${CO}:${IC_REMOVED_BLOB}`;
    const removedInIc = (h, id) => (h.store.appData.get(icKey) || []).some(t => t && t.source === 'dust' && t.source_id === id);

    console.log('\n[a re-approval that moves a slot keeps each customer\'s own material and invoice]');
    {
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      // Payroll corrects the day: the first haul never happened.
      const out = await insertDustTrackingRows(h.sql, CO, day(), [legOf('Sample Customer B', '05:00', '15:00')], { clearSuppression: true });
      const rows = await stored();
      const r1 = rows.get(S1);
      assert('the day is one stored row, under the first slot', rows.size === 1 && !!r1, JSON.stringify([...rows.keys()]));
      assert('and it is Sample Customer B\'s', r1 && r1.company === 'Sample Customer B', r1 && r1.company);
      // One check per column, so dropping any one of them from the fix fails here.
      for (const f of OFFICE) {
        assert(`the stored row holds B's own ${f}, not A's`,
          r1 && String(r1[f] == null ? '' : r1[f]) === String(B_DESK[f] || ''), deskOf(r1));
      }
      assert('the row payroll hands back says the same', out[0] && out[0].inv_number === 'INV-B2' && out[0].material === 'Calcium',
        JSON.stringify(out[0] && [out[0].material, out[0].inv_number]));
      // A's details were written over: the tab's audit log keeps them, as an
      // ordinary change the office can read.
      const logged = h.store.audits.filter(a => a.row_id === S1 && a.action === 'UPDATE').pop();
      const ch = (logged && logged.changes) || {};
      assert('the audit log keeps what A\'s row held, as a change to B\'s',
        ch.company && ch.company.from === 'Sample Customer A' && ch.company.to === 'Sample Customer B'
          && ch.inv_number && ch.inv_number.from === 'INV-A1' && ch.inv_number.to === 'INV-B2'
          && ch.material && ch.material.from === 'Mag Chloride' && ch.material.to === 'Calcium'
          && ch.inv_sent && ch.inv_sent.from === '2026-12-12' && ch.inv_status && ch.inv_status.from === 'paid',
        JSON.stringify(logged));

      // Mathis reads the stored row: B must be reported under B's own invoice.
      const pgSql = (strings, ...values) => getPool().query(
        strings.reduce((acc, s, i) => acc + s + (i < values.length ? '$' + (i + 1) : ''), ''), values).then(r => r.rows);
      const registry = new Map(divisionsData.datasets.map(d => [d.key, engine.checkDataset(d)]));
      const authz = { userId: 7, username: 'test_dust_level3', companyCode: CO, role: 'level1',
        divisionRoles: { dust: 'level3' }, allowedDivisions: ['dust'], isPlatformAdmin: false };
      const keep = { error: console.error, warn: console.warn };
      console.error = () => {}; console.warn = () => {};
      let answer;
      try {
        answer = await engine.runQuery({ sql: pgSql, companyCode: CO, authz }, registry, {
          dataset: 'dust_billing', date_from: '2026-12-10', date_to: '2026-12-10',
          filters: [{ field: 'book', op: 'eq', value: 'Tracking' }],
          columns: ['date', 'customer', 'invoice_number', 'invoice_sent'], limit: 50,
        });
      } finally { console.error = keep.error; console.warn = keep.warn; }
      const lines = (answer && answer.digest && answer.digest.rows) || [];
      assert('Mathis reports Sample Customer B under INV-B2',
        lines.length === 1 && lines[0].customer === 'Sample Customer B' && lines[0].invoice_number === 'INV-B2'
          && lines[0].invoice_sent === '2026-12-13',
        JSON.stringify((answer && answer.error) || lines));
      assert('and never under A\'s invoice number', !lines.some(l => l.invoice_number === 'INV-A1'));
    }

    console.log('\n[a customer new to the day starts with a blank invoice]');
    {
      const h = await typedDay([legOf('', '05:00', '15:00')], [A_DESK]);
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('Sample Customer C', '05:00', '15:00')]);
      const r1 = (await stored()).get(S1);
      assert('the slot is Sample Customer C\'s', r1 && r1.company === 'Sample Customer C', r1 && r1.company);
      assert('with no material or invoice details from A', isBlank(r1), deskOf(r1));
    }

    console.log('\n[a re-approval on the same customers never overwrites what the office typed]');
    {
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      // The office saves a corrected invoice number on slot 1 after payroll's
      // re-approval has read the row, just before it writes it.
      let typedLate = false;
      const racy = (strings, ...values) => {
        const q = Array.isArray(strings) ? strings.join(' ') : '';
        if (!typedLate && /INSERT INTO dust_control_entries/.test(q) && values.includes(S1)) {
          typedLate = true;
          return getPool().query(`UPDATE dust_control_entries SET inv_number = 'INV-A1-R' WHERE company_code = $1 AND id = $2`, [CO, S1])
            .then(() => h.sql(strings, ...values));
        }
        return h.sql(strings, ...values);
      };
      await insertDustTrackingRows(racy, CO, day(), [
        { ...legOf('', '05:00', '10:00'), gallons_ub: 4100 },
        legOf('Sample Customer B', '10:00', '15:00'),
      ]);
      const rows = await stored();
      assert('the office\'s typing landed in the middle of the re-approval', typedLate);
      assert('slot 1 keeps the invoice number the office typed last',
        rows.get(S1) && rows.get(S1).inv_number === 'INV-A1-R', deskOf(rows.get(S1)));
      assert('and the rest of A\'s details',
        sameDesk(rows.get(S1), { ...A_DESK, inv_number: 'INV-A1-R' }), deskOf(rows.get(S1)));
      assert('slot 2 keeps B\'s details', sameDesk(rows.get(S2), B_DESK), deskOf(rows.get(S2)));
      const quiet = h.store.audits.filter(a => a.action === 'UPDATE').slice(-2);
      assert('and the audit log records no change of customer', quiet.length === 2 && quiet.every(a => !a.changes),
        JSON.stringify(quiet));
    }

    console.log('\n[two hauls re-approved in swapped order each keep their own invoice]');
    {
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      await insertDustTrackingRows(h.sql, CO, day(), [
        legOf('Sample Customer B', '05:00', '10:00'),
        legOf('Sample Customer A', '10:00', '15:00'),
      ]);
      const rows = await stored();
      assert('slot 1 is now B, with B\'s own details',
        rows.get(S1) && rows.get(S1).company === 'Sample Customer B' && sameDesk(rows.get(S1), B_DESK), deskOf(rows.get(S1)));
      assert('slot 2 is now A, with A\'s own details',
        rows.get(S2) && rows.get(S2).company === 'Sample Customer A' && sameDesk(rows.get(S2), A_DESK), deskOf(rows.get(S2)));
    }

    console.log('\n[a customer with two earlier hauls is not guessed at]');
    {
      const h = await typedDay([
        legOf('', '05:00', '08:00'), legOf('Sample Customer B', '08:00', '11:00'), legOf('Sample Customer A', '11:00', '15:00'),
      ], [A_DESK, B_DESK, A3_DESK]);
      await insertDustTrackingRows(h.sql, CO, day(), [
        legOf('Sample Customer B', '05:00', '10:00'),
        legOf('Sample Customer A', '10:00', '15:00'),
      ]);
      const rows = await stored();
      assert('the third slot is gone', rows.size === 2 && !rows.has(S3), JSON.stringify([...rows.keys()]));
      assert('B still carries its one earlier invoice', sameDesk(rows.get(S1), B_DESK), deskOf(rows.get(S1)));
      assert('A, which had two, starts blank rather than taking either',
        rows.get(S2) && rows.get(S2).company === 'Sample Customer A' && isBlank(rows.get(S2)), deskOf(rows.get(S2)));
    }

    console.log('\n[a haul split in two does not copy its invoice onto the new half]');
    {
      const h = await typedDay([legOf('', '05:00', '15:00')], [A_DESK]);
      await insertDustTrackingRows(h.sql, CO, day(), [
        legOf('', '05:00', '10:00'),
        legOf('Sample Customer A', '10:00', '15:00'),
      ]);
      const rows = await stored();
      assert('the first half keeps A\'s invoice', sameDesk(rows.get(S1), A_DESK), deskOf(rows.get(S1)));
      assert('the new half starts blank, so INV-A1 is on one row only',
        rows.get(S2) && isBlank(rows.get(S2)), deskOf(rows.get(S2)));
    }

    console.log('\n[a haul added in front moves the others down, each with its own invoice]');
    {
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      await insertDustTrackingRows(h.sql, CO, day(), [
        legOf('Sample Customer C', '05:00', '07:00'),
        legOf('Sample Customer A', '07:00', '11:00'),
        legOf('Sample Customer B', '11:00', '15:00'),
      ]);
      const rows = await stored();
      assert('slot 1 is the new customer, blank',
        rows.get(S1) && rows.get(S1).company === 'Sample Customer C' && isBlank(rows.get(S1)), deskOf(rows.get(S1)));
      assert('slot 2 is A, with A\'s own details',
        rows.get(S2) && rows.get(S2).company === 'Sample Customer A' && sameDesk(rows.get(S2), A_DESK), deskOf(rows.get(S2)));
      // Slot 3 is a new row (a first INSERT, not an update), so the details go in with it.
      assert('the new slot 3 is B, with B\'s own details',
        rows.get(S3) && rows.get(S3).company === 'Sample Customer B' && sameDesk(rows.get(S3), B_DESK), deskOf(rows.get(S3)));
    }

    console.log('\n[one earlier haul that now needs two new ones is not guessed at either]');
    {
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      await insertDustTrackingRows(h.sql, CO, day(), [
        legOf('Sample Customer B', '05:00', '08:00'),
        legOf('Sample Customer C', '08:00', '11:00'),
        legOf('Sample Customer B', '11:00', '15:00'),
      ]);
      const rows = await stored();
      const withB = [...rows.values()].filter(r => r.inv_number === 'INV-B2' || r.material === 'Calcium');
      assert('B\'s one invoice is never on two rows', withB.length <= 1, JSON.stringify(withB.map(r => r.id)));
      assert('both new B hauls start blank, since which one it goes with would be a guess',
        rows.get(S1) && rows.get(S1).company === 'Sample Customer B' && isBlank(rows.get(S1))
          && rows.get(S3) && rows.get(S3).company === 'Sample Customer B' && isBlank(rows.get(S3)),
        `${deskOf(rows.get(S1))} / ${deskOf(rows.get(S3))}`);
      assert('C, new to the day, starts blank', rows.get(S2) && rows.get(S2).company === 'Sample Customer C' && isBlank(rows.get(S2)),
        deskOf(rows.get(S2)));
      const left = h.store.audits.filter(a => a.row_id === S2 && a.changes && a.changes.inv_number).pop();
      assert('and the audit log keeps INV-B2', left && left.changes.inv_number.from === 'INV-B2', JSON.stringify(left));
    }

    console.log('\n[a haul with no customer name never takes another haul\'s details]');
    {
      // The timesheet's job is gone from the list and names nobody, so a leg
      // that names no customer has no name at all.
      const nameless = { job_id: 'co-gone', job_label: '' };
      const N_DESK = { material: 'Brine', inv_number: 'INV-N9', inv_sent: '2026-12-15', inv_received: '',
        inv_status: 'sent', cm_approval: 'Approver N', inv_location: 'Sample Folder N' };
      const h = await typedDay([legOf('Sample Customer A', '05:00', '10:00'), legOf('', '10:00', '15:00')], [A_DESK, N_DESK], nameless);
      await insertDustTrackingRows(h.sql, CO, day(nameless), [legOf('', '05:00', '10:00'), legOf('Sample Customer A', '10:00', '15:00')]);
      const rows = await stored();
      assert('the nameless haul starts blank', rows.get(S1) && !rows.get(S1).company && isBlank(rows.get(S1)), deskOf(rows.get(S1)));
      assert('A, moved down, brings its own details', rows.get(S2) && rows.get(S2).company === 'Sample Customer A'
        && sameDesk(rows.get(S2), A_DESK), deskOf(rows.get(S2)));
    }

    console.log('\n[a stray row under the day\'s id is not one of its hauls]');
    {
      const h = await typedDay([legOf('', '05:00', '15:00')], [A_DESK]);
      // A Date.now()-stamped leftover: names no haul (dustRowIndexFromId), and
      // the split modal leaves it out for the same reason.
      await getPool().query(
        `INSERT INTO dust_control_entries (id, company_code, date, company, material, inv_number, inv_status)
         VALUES ($1, $2, '2026-12-10', 'Sample Customer B', 'Calcium', 'INV-B2', 'sent')`, ['tsd-977-1735000000000', CO]);
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('Sample Customer B', '05:00', '15:00')]);
      const r1 = (await stored()).get(S1);
      assert('B starts blank rather than taking the stray row\'s invoice',
        r1 && r1.company === 'Sample Customer B' && isBlank(r1), deskOf(r1));
    }

    console.log('\n[the same customer written in other letter case is the same haul]');
    {
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      await getPool().query(`UPDATE dust_control_entries SET company = 'SAMPLE CUSTOMER B ' WHERE company_code = $1 AND id = $2`, [CO, S2]);
      const out = await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')]);
      const rows = await stored();
      assert('slot 2 keeps B\'s details', sameDesk(rows.get(S2), B_DESK), deskOf(rows.get(S2)));
      assert('the row payroll hands back carries them too', out[1] && out[1].inv_number === 'INV-B2' && out[1].material === 'Calcium',
        JSON.stringify(out[1] && [out[1].material, out[1].inv_number]));
      const moved = h.store.audits.filter(a => a.row_id === S2 && a.action === 'UPDATE').pop();
      assert('and the audit log records no change of customer', moved && !moved.changes, JSON.stringify(moved));
    }

    // ── A customer renamed in the Dust tab's list is the same customer ──────
    // Renaming keeps the customer's id and changes its name, and nothing
    // renames the Tracking rows already stored. A re-approval that reads the
    // customer by its new name must not take the old name for another
    // customer and blank the office's details on the haul they describe.
    console.log('\n[a customer renamed in the list keeps its own invoice when payroll corrects the day]');
    {
      const h = await typedDay([legOf('', '05:00', '15:00')], [A_DESK]);
      renameCustomer(h, 'co-sa', 'Sample Customer A Renamed');
      // The timesheet's own customer, read by its job id, as Edit Row sends it
      // when payroll picks the customer again.
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '14:00')]);
      let r1 = (await stored()).get(S1);
      assert('the row takes the new name', r1 && r1.company === 'Sample Customer A Renamed', r1 && r1.company);
      assert('and keeps the office\'s material and invoice', sameDesk(r1, A_DESK), deskOf(r1));
      assert('the audit log records the change of name, and no change to the office\'s details',
        JSON.stringify(lastChange(h, S1)) === JSON.stringify({ company: { from: 'Sample Customer A', to: 'Sample Customer A Renamed' } }),
        JSON.stringify(lastChange(h, S1)));
      // And named by its new name, as the split card sends it.
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('Sample Customer A Renamed', '05:00', '13:00')]);
      r1 = (await stored()).get(S1);
      assert('named by its new name, it still keeps them', sameDesk(r1, A_DESK), deskOf(r1));
    }
    {
      const h = await typedDay([legOf('', '05:00', '15:00')], [A_DESK]);
      renameCustomer(h, 'co-sa', 'Sample Customer A Renamed');
      // The office saves a corrected invoice number after payroll's read, just
      // before its write: the test inside the statement keeps it too.
      let typedLate = false;
      const racy = (strings, ...values) => {
        const q = Array.isArray(strings) ? strings.join(' ') : '';
        if (!typedLate && /INSERT INTO dust_control_entries/.test(q) && values.includes(S1)) {
          typedLate = true;
          return getPool().query(`UPDATE dust_control_entries SET inv_number = 'INV-A1-R' WHERE company_code = $1 AND id = $2`, [CO, S1])
            .then(() => h.sql(strings, ...values));
        }
        return h.sql(strings, ...values);
      };
      await insertDustTrackingRows(racy, CO, day(), [legOf('', '05:00', '14:00')]);
      const r1 = (await stored()).get(S1);
      assert('an invoice number typed in the middle of it stands', typedLate && r1 && r1.inv_number === 'INV-A1-R', deskOf(r1));
    }

    console.log('\n[a renamed customer on a split day keeps its own haul\'s invoice]');
    // B is not the timesheet's customer: its old name is tied to its id by an
    // earlier Dust timesheet filed under it.
    {
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      filedUnder(h, 'Sample Customer B', 'co-sb');
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '10:00'), legOf('Sample Customer B Renamed', '10:00', '14:00')]);
      const rows = await stored();
      assert('slot 1 keeps A\'s details', sameDesk(rows.get(S1), A_DESK), deskOf(rows.get(S1)));
      assert('slot 2 is B under its new name, with B\'s details',
        rows.get(S2) && rows.get(S2).company === 'Sample Customer B Renamed' && sameDesk(rows.get(S2), B_DESK), deskOf(rows.get(S2)));
      assert('and the audit log records the change of name only',
        JSON.stringify(lastChange(h, S2)) === JSON.stringify({ company: { from: 'Sample Customer B', to: 'Sample Customer B Renamed' } }),
        JSON.stringify(lastChange(h, S2)));
    }
    {
      // Renamed and moved: the first haul goes, and B, picked by its new name,
      // takes the first slot with its own details.
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      filedUnder(h, 'Sample Customer B', 'co-sb');
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('Sample Customer B Renamed', '05:00', '15:00')]);
      const rows = await stored();
      assert('B, renamed and moved up, brings its own details, not A\'s',
        rows.size === 1 && rows.get(S1) && rows.get(S1).company === 'Sample Customer B Renamed' && sameDesk(rows.get(S1), B_DESK),
        deskOf(rows.get(S1)));
    }

    console.log('\n[a rename in the same correction as another change is still a rename]');
    {
      // B renamed and kept in its slot, and a new customer added after it.
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      filedUnder(h, 'Sample Customer B', 'co-sb');
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [
        legOf('', '05:00', '10:00'), legOf('Sample Customer B Renamed', '10:00', '13:00'), legOf('Sample Customer C', '13:00', '15:00'),
      ]);
      const rows = await stored();
      assert('B, renamed where it was, keeps its details', rows.get(S2) && rows.get(S2).company === 'Sample Customer B Renamed'
        && sameDesk(rows.get(S2), B_DESK), deskOf(rows.get(S2)));
      assert('and the customer added after it starts blank', rows.get(S3) && rows.get(S3).company === 'Sample Customer C'
        && isBlank(rows.get(S3)), deskOf(rows.get(S3)));
    }
    {
      // The timesheet's own customer, renamed, moved to the end behind a new
      // customer: known by its job id, so its details follow it.
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      renameCustomer(h, 'co-sa', 'Sample Customer A Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [
        legOf('Sample Customer B', '05:00', '08:00'), legOf('Sample Customer C', '08:00', '11:00'), legOf('', '11:00', '15:00'),
      ]);
      const rows = await stored();
      assert('B, moved up, brings its own details', rows.get(S1) && rows.get(S1).company === 'Sample Customer B'
        && sameDesk(rows.get(S1), B_DESK), deskOf(rows.get(S1)));
      assert('C, new to the day, starts blank', rows.get(S2) && isBlank(rows.get(S2)), deskOf(rows.get(S2)));
      assert('A, renamed and moved down, brings its own details', rows.get(S3) && rows.get(S3).company === 'Sample Customer A Renamed'
        && sameDesk(rows.get(S3), A_DESK), deskOf(rows.get(S3)));
    }

    console.log('\n[a customer deleted from the list is not taken for renamed]');
    {
      const h = await typedDay([legOf('', '05:00', '15:00')], [A_DESK]);
      h.store.companies = h.store.companies.filter(c => c.id !== 'co-sa');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('Sample Customer C', '05:00', '15:00')]);
      const r1 = (await stored()).get(S1);
      assert('the haul moved to C starts blank', r1 && r1.company === 'Sample Customer C' && isBlank(r1), deskOf(r1));
    }

    // ── A name off the list is not a rename without id evidence ─────────────
    // A stored name that is no customer's now may be a renamed customer's, a
    // deleted customer's or one typed in free. Paired with a customer new to
    // the day on a guess, the newcomer kept or was handed the one who left's
    // material and invoice with no audit line, and the Intercompany removal
    // against the slot went on suppressing the newcomer's haul.
    console.log('\n[a renamed customer that leaves the day is not taken for the one who arrives]');
    {
      // Edit Row loads B's old name, and payroll changes the box to C. B was
      // renamed since, and even filed under its old name: it is not on the day.
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      filedUnder(h, 'Sample Customer B', 'co-sb');
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      h.store.appData.set(icKey, [{ source: 'dust', source_id: S2 }]);
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '10:00'), legOf('Sample Customer C', '10:00', '15:00')]);
      const rows = await stored();
      assert('C, new to the day, starts blank rather than keeping B\'s invoice',
        rows.get(S2) && rows.get(S2).company === 'Sample Customer C' && isBlank(rows.get(S2)), deskOf(rows.get(S2)));
      assert('the Intercompany removal against B\'s haul is lifted off C\'s', !removedInIc(h, S2),
        JSON.stringify(h.store.appData.get(icKey)));
      const ch = lastChange(h, S2) || {};
      assert('and the audit log keeps B\'s details, as a change to C',
        ch.company && ch.company.from === 'Sample Customer B' && ch.company.to === 'Sample Customer C'
          && ch.inv_number && ch.inv_number.from === 'INV-B2' && ch.material && ch.material.from === 'Calcium',
        JSON.stringify(ch));
      assert('A\'s slot is untouched', sameDesk(rows.get(S1), A_DESK), deskOf(rows.get(S1)));
    }
    {
      // B, renamed and picked by its new name, moves up; C takes its old slot.
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      filedUnder(h, 'Sample Customer B', 'co-sb');
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('Sample Customer B Renamed', '05:00', '10:00'), legOf('Sample Customer C', '10:00', '15:00')]);
      const rows = await stored();
      assert('B, renamed and moved up, brings its own details',
        rows.get(S1) && rows.get(S1).company === 'Sample Customer B Renamed' && sameDesk(rows.get(S1), B_DESK), deskOf(rows.get(S1)));
      assert('C, in B\'s old slot, starts blank', rows.get(S2) && rows.get(S2).company === 'Sample Customer C' && isBlank(rows.get(S2)),
        deskOf(rows.get(S2)));
    }
    {
      // C put in B's slot, and B, renamed, moved to a new third slot.
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      filedUnder(h, 'Sample Customer B', 'co-sb');
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [
        legOf('', '05:00', '08:00'), legOf('Sample Customer C', '08:00', '11:00'), legOf('Sample Customer B Renamed', '11:00', '15:00'),
      ]);
      const rows = await stored();
      assert('C, in B\'s old slot, starts blank', rows.get(S2) && rows.get(S2).company === 'Sample Customer C' && isBlank(rows.get(S2)),
        deskOf(rows.get(S2)));
      assert('B, renamed, brings its own details to slot 3',
        rows.get(S3) && rows.get(S3).company === 'Sample Customer B Renamed' && sameDesk(rows.get(S3), B_DESK), deskOf(rows.get(S3)));
    }
    {
      // B renamed, never filed on a Dust timesheet under its old name (only
      // ever a split leg), and taken off the day; C added in front.
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('Sample Customer C', '05:00', '10:00'), legOf('', '10:00', '15:00')]);
      const rows = await stored();
      assert('C, new to the day, starts blank in the first slot', rows.get(S1) && rows.get(S1).company === 'Sample Customer C'
        && isBlank(rows.get(S1)), deskOf(rows.get(S1)));
      assert('A, moved down, brings its own details', rows.get(S2) && rows.get(S2).company === 'Sample Customer A'
        && sameDesk(rows.get(S2), A_DESK), deskOf(rows.get(S2)));
      const ch = lastChange(h, S2) || {};
      assert('B\'s details are in the audit log', ch.inv_number && ch.inv_number.from === 'INV-B2', JSON.stringify(ch));
    }

    console.log('\n[a renamed customer with no timesheet under its old name is not guessed at]');
    {
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '10:00'), legOf('Sample Customer B Renamed', '10:00', '15:00')]);
      const rows = await stored();
      assert('B under its new name starts blank', rows.get(S2) && rows.get(S2).company === 'Sample Customer B Renamed'
        && isBlank(rows.get(S2)), deskOf(rows.get(S2)));
      const ch = lastChange(h, S2) || {};
      assert('and the audit log keeps its old details under its old name',
        ch.company && ch.company.from === 'Sample Customer B' && ch.inv_number && ch.inv_number.from === 'INV-B2',
        JSON.stringify(ch));
    }

    console.log('\n[a deleted or free-typed customer is not taken for the one who arrives]');
    {
      // B deleted from the list; its old timesheet's id names no one now.
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      filedUnder(h, 'Sample Customer B', 'co-sb');
      deleteCustomer(h, 'co-sb');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('Sample Customer C', '05:00', '10:00'), legOf('', '10:00', '15:00')]);
      const rows = await stored();
      assert('C starts blank, not with the deleted B\'s invoice', rows.get(S1) && rows.get(S1).company === 'Sample Customer C'
        && isBlank(rows.get(S1)), deskOf(rows.get(S1)));
      assert('and A brings its own', sameDesk(rows.get(S2), A_DESK), deskOf(rows.get(S2)));
      assert('B\'s invoice is on no row', ![...rows.values()].some(r => r.inv_number === 'INV-B2'));
    }
    {
      const W_DESK = { material: 'Brine', inv_number: 'INV-W9', inv_sent: '2026-12-16', inv_received: '',
        inv_status: 'sent', cm_approval: 'Approver W', inv_location: 'Sample Folder W' };
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Walkin Hauler', '10:00', '15:00')], [A_DESK, W_DESK]);
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '10:00'), legOf('Sample Customer C', '10:00', '15:00')]);
      let rows = await stored();
      assert('C, put over a free-typed name, starts blank', rows.get(S2) && rows.get(S2).company === 'Sample Customer C'
        && isBlank(rows.get(S2)), deskOf(rows.get(S2)));
      const ch = lastChange(h, S2) || {};
      assert('and the free-typed customer\'s invoice is in the audit log',
        ch.company && ch.company.from === 'Walkin Hauler' && ch.inv_number && ch.inv_number.from === 'INV-W9', JSON.stringify(ch));

      const h2 = await typedDay([legOf('', '05:00', '10:00'), legOf('Walkin Hauler', '10:00', '15:00')], [A_DESK, W_DESK]);
      h2.store.companies.push({ id: 'co-sd', name: 'Sample Customer D', v1_rate: 115, v2_rate: null });
      await insertDustTrackingRows(h2.sql, CO, day(), [
        legOf('Sample Customer C', '05:00', '07:00'), legOf('Sample Customer D', '07:00', '10:00'), legOf('', '10:00', '15:00'),
      ]);
      rows = await stored();
      assert('two newcomers both start blank', isBlank(rows.get(S1)) && rows.get(S2) && rows.get(S2).company === 'Sample Customer D'
        && isBlank(rows.get(S2)), `${deskOf(rows.get(S1))} / ${deskOf(rows.get(S2))}`);
      assert('and A, moved down, brings its own', rows.get(S3) && sameDesk(rows.get(S3), A_DESK), deskOf(rows.get(S3)));
    }

    console.log('\n[a customer still on the list that leaves its slot to a newcomer]');
    {
      // B is not the timesheet's customer and keeps its name.
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      h.store.appData.set(icKey, [{ source: 'dust', source_id: S2 }]);
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '10:00'), legOf('Sample Customer C', '10:00', '15:00')]);
      const rows = await stored();
      assert('C starts blank', rows.get(S2) && rows.get(S2).company === 'Sample Customer C' && isBlank(rows.get(S2)), deskOf(rows.get(S2)));
      assert('the Intercompany removal against B\'s haul is lifted', !removedInIc(h, S2), JSON.stringify(h.store.appData.get(icKey)));
      const ch = lastChange(h, S2) || {};
      assert('the audit log holds B\'s details', ch.company && ch.company.from === 'Sample Customer B'
        && ch.inv_number && ch.inv_number.from === 'INV-B2' && ch.cm_approval && ch.cm_approval.from === 'Approver B', JSON.stringify(ch));
    }
    {
      // A name on the list now is that customer's, whatever it was filed
      // under before: Sample Customer Y was once called Sample Customer B, and
      // the B on the list now is another customer.
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      h.store.companies.push({ id: 'co-sy', name: 'Sample Customer Y', v1_rate: 105, v2_rate: null });
      filedUnder(h, 'Sample Customer B', 'co-sy');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '10:00'), legOf('Sample Customer Y', '10:00', '15:00')]);
      const r2 = (await stored()).get(S2);
      assert('Y does not take the listed B\'s invoice', r2 && r2.company === 'Sample Customer Y' && isBlank(r2), deskOf(r2));
    }
    {
      // An old name filed under two ids could be either customer's.
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      filedUnder(h, 'Sample Customer B', 'co-sb');
      filedUnder(h, 'Sample Customer B', 'co-sc');
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '10:00'), legOf('Sample Customer B Renamed', '10:00', '15:00')]);
      const r2 = (await stored()).get(S2);
      assert('a name filed under two customers is not taken for either', r2 && isBlank(r2), deskOf(r2));
    }
    {
      // Only Dust timesheets say which dust customer an id is: a trucking
      // job's id that happens to read like one is not evidence.
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      filedUnder(h, 'Sample Customer B', 'co-sc', { division: 'trucking' });
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '10:00'), legOf('Sample Customer C', '10:00', '15:00')]);
      const r2 = (await stored()).get(S2);
      assert('another division\'s timesheet does not make C the renamed B', r2 && r2.company === 'Sample Customer C' && isBlank(r2), deskOf(r2));
    }
    {
      // The timesheet's own job id ties only a name that is off the list: A
      // renamed, and a new customer took the name Sample Customer A, so the
      // stored A could be either. (B, renamed with no evidence, leaves too.)
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      renameCustomer(h, 'co-sa', 'Sample Customer A Renamed');
      h.store.companies.push({ id: 'co-sa2', name: 'Sample Customer A', v1_rate: 100, v2_rate: null });
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '10:00'), legOf('Sample Customer B Renamed', '10:00', '15:00')]);
      const r1 = (await stored()).get(S1);
      assert('a name on the list now is not read as the timesheet customer\'s old one',
        r1 && r1.company === 'Sample Customer A Renamed' && isBlank(r1), deskOf(r1));
    }

    console.log('\n[the check before the write and the one inside it read a name the same way]');
    {
      const { dustCustomerKey, DUST_NAME_SPACE } = require('../api/lib/dust-injected.js');
      assert('one name rule, shared by payroll and the Dust tab', typeof dustCustomerKey === 'function');
      // The whitespace a name sheds is what String.trim() takes, which is how
      // a timesheet's job label is stored (safeStr); the SQL is handed the same
      // set for btrim.
      const trimmed = [];
      for (let c = 0; c <= 0xffff; c++) if (String.fromCharCode(c).trim() === '') trimmed.push(String.fromCharCode(c));
      assert('the SQL\'s whitespace set is exactly what String.trim() takes',
        typeof DUST_NAME_SPACE === 'string' && [...DUST_NAME_SPACE].sort().join('') === trimmed.sort().join(''),
        JSON.stringify(DUST_NAME_SPACE));
      // (Without the shared set, the SQL is given String.trim()'s own, so these
      // still run and say whether the JS rule is that one.)
      const sqlSpace = typeof DUST_NAME_SPACE === 'string' ? DUST_NAME_SPACE : trimmed.join('');
      if (typeof dustCustomerKey === 'function') {
        const names = ['Sample Customer A', '  Sample Customer A  ', 'SAMPLE customer a', 'Sample Customer A\t',
          '\u00a0Sample Customer A', 'Sample Customer A\u00a0', '\u3000Sample Customer A\r\n', 'Sample  Customer A',
          'Sample\u00a0Customer A', '\t', '', null];
        const { rows } = await getPool().query(
          `SELECT lower(btrim(coalesce(n, ''), $2)) AS k FROM unnest($1::text[]) WITH ORDINALITY AS t(n, i) ORDER BY i`,
          [names, sqlSpace]);
        const differ = names.filter((n, i) => dustCustomerKey(n) !== rows[i].k);
        assert('it gives what the upsert\'s SQL gives, name for name', differ.length === 0, JSON.stringify(differ));
        assert('a trailing tab or no-break space is the same name; one inside the name is not',
          dustCustomerKey('Sample Customer A\t') === 'sample customer a' && dustCustomerKey('\u00a0Sample Customer A') === 'sample customer a'
            && dustCustomerKey('Sample\u00a0Customer A') !== 'sample customer a');
      }
      // Whitespace at either end and letter case are the same name to both
      // checks: the office's typing in the middle of the re-approval still
      // stands, whichever whitespace it is.
      for (const [label, storedName] of [['stray spaces', '  SAMPLE customer a '], ['a stray tab', 'Sample Customer A\t'],
        ['a stray no-break space', '\u00a0Sample Customer A\u00a0']]) {
        const h = await typedDay([legOf('', '05:00', '15:00')], [A_DESK]);
        await getPool().query(`UPDATE dust_control_entries SET company = $3 WHERE company_code = $1 AND id = $2`, [CO, S1, storedName]);
        let typedLate = false;
        const racy = (strings, ...values) => {
          const q = Array.isArray(strings) ? strings.join(' ') : '';
          if (!typedLate && /INSERT INTO dust_control_entries/.test(q) && values.includes(S1)) {
            typedLate = true;
            return getPool().query(`UPDATE dust_control_entries SET inv_number = 'INV-A1-R' WHERE company_code = $1 AND id = $2`, [CO, S1])
              .then(() => h.sql(strings, ...values));
          }
          return h.sql(strings, ...values);
        };
        await insertDustTrackingRows(racy, CO, day(), [legOf('', '05:00', '14:00')]);
        const r1 = (await stored()).get(S1);
        assert(`a stored name with ${label} keeps the invoice number typed mid-approval`,
          typedLate && r1 && r1.inv_number === 'INV-A1-R' && r1.material === 'Mag Chloride', deskOf(r1));
      }
    }

    console.log('\n[a list name with a stray tab or no-break space, tidied later, is the same customer]');
    for (const [label, typed] of [['trailing tab', 'Sample Customer A\t'], ['trailing no-break space', 'Sample Customer A\u00a0']]) {
      // Manage Lists stores a name as typed, and the Tracking row takes it
      // that way; the timesheet's label is stored trimmed. The office then
      // tidies the name in the list, and payroll corrects the day.
      const h = makeSql(JSON.parse(JSON.stringify(SAMPLE)));
      renameCustomer(h, 'co-sa', typed);
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '15:00')], { clearSuppression: true });
      await officeTypes(S1, A_DESK);
      const before = (await stored()).get(S1);
      renameCustomer(h, 'co-sa', 'Sample Customer A');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '14:00')]);
      const r1 = (await stored()).get(S1);
      assert(`(${label}) the row was written under the name as the list held it`, before && before.company === typed, before && JSON.stringify(before.company));
      assert(`(${label}) it keeps the office's material and invoice once the name is tidied`,
        r1 && r1.company === 'Sample Customer A' && sameDesk(r1, A_DESK), deskOf(r1));
      assert(`(${label}) and the audit log records no change of customer`, !lastChange(h, S1), JSON.stringify(lastChange(h, S1)));
    }

    console.log('\n[only payroll-approved timesheets prove a rename]');
    for (const status of ['draft', 'submitted']) {
      // A Timesheet login files a Dust timesheet under the old name with the
      // renamed customer's id; payroll never approved it.
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      filedUnder(h, 'Sample Customer B', 'co-sb', { status });
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '10:00'), legOf('Sample Customer B Renamed', '10:00', '15:00')]);
      const r2 = (await stored()).get(S2);
      assert(`a ${status} timesheet under the old name is no proof: B under its new name starts blank`,
        r2 && r2.company === 'Sample Customer B Renamed' && isBlank(r2), deskOf(r2));
      const ch = lastChange(h, S2) || {};
      assert(`(${status}) and B's details are in the audit log`, ch.inv_number && ch.inv_number.from === 'INV-B2', JSON.stringify(ch));
    }
    {
      // ...nor does one stop a rename payroll's own timesheets prove.
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      filedUnder(h, 'Sample Customer B', 'co-sb');
      filedUnder(h, 'Sample Customer B', 'co-sc', { status: 'draft' });
      filedUnder(h, 'Sample Customer B', 'co-sc', { status: 'submitted' });
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '10:00'), legOf('Sample Customer B Renamed', '10:00', '15:00')]);
      const r2 = (await stored()).get(S2);
      assert('a draft under the old name with another id does not make an approved rename ambiguous',
        r2 && r2.company === 'Sample Customer B Renamed' && sameDesk(r2, B_DESK), deskOf(r2));
    }

    console.log('\n[a customer reached only through split cards keeps its details after a rename]');
    {
      // B was only ever a Turf day's split-card destination: an approved Turf
      // day routed a haul to it, under its old name and its id.
      const card = (label, id) => [{ cost_code: '', labor_hours: 4, dest: { division: 'dust', job_id: id, job_label: label, extras: { company: label } } }];
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      h.store.entries.set(6001, { id: 6001, company_code: CO, division: 'turf', entry_type: 'daily', status: 'approved',
        work_date: '2026-11-03', job_label: 'Sample Turf Job', job_id: 'turf-job-1', split_destinations: card('Sample Customer B', 'co-sb') });
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '10:00'), legOf('Sample Customer B Renamed', '10:00', '15:00')]);
      const r2 = (await stored()).get(S2);
      assert('an approved split card under the old name proves the rename: B keeps its details',
        r2 && r2.company === 'Sample Customer B Renamed' && sameDesk(r2, B_DESK), deskOf(r2));
      assert('and the audit log records the change of name only',
        JSON.stringify(lastChange(h, S2)) === JSON.stringify({ company: { from: 'Sample Customer B', to: 'Sample Customer B Renamed' } }),
        JSON.stringify(lastChange(h, S2)));
    }
    {
      // The same, but the card is on a day payroll has not approved.
      const card = [{ dest: { division: 'dust', job_id: 'co-sb', job_label: 'Sample Customer B', extras: {} } }];
      const h = await typedDay([legOf('', '05:00', '10:00'), legOf('Sample Customer B', '10:00', '15:00')], [A_DESK, B_DESK]);
      h.store.entries.set(6002, { id: 6002, company_code: CO, division: 'turf', entry_type: 'daily', status: 'submitted',
        work_date: '2026-11-03', job_label: 'Sample Turf Job', job_id: 'turf-job-1', split_destinations: card });
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      await insertDustTrackingRows(h.sql, CO, day(), [legOf('', '05:00', '10:00'), legOf('Sample Customer B Renamed', '10:00', '15:00')]);
      const r2 = (await stored()).get(S2);
      assert('a split card on a day not yet approved is no proof', r2 && isBlank(r2), deskOf(r2));
    }
    // A Turf day split to B alone: payroll's Edit Split saves the new card
    // (under B's new name) before it writes the rows, so the card it replaced
    // is on the entry as the request read it, as a list or as its JSON text.
    for (const [form, asRead] of [['', c => c], [' (the card read as JSON text)', c => JSON.stringify(c)]]) {
      const turf = over => entry({ id: 978, division: 'dust', job_id: 'co-sb', job_label: 'Sample Customer B', work_date: '2026-12-10',
        start_time: '05:00', end_time: '15:00', truck_unit: 'Sample Distributor Truck 1', username: 'test_driver_one', ...over });
      const h = makeSql(JSON.parse(JSON.stringify(SAMPLE)));
      await insertDustTrackingRows(h.sql, CO, turf(), [{ company: 'Sample Customer B', start_time: '05:00', end_time: '15:00' }], { clearSuppression: true });
      const T1 = dustRowId(978);
      await officeTypes(T1, B_DESK);
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      const oldCard = [{ dest: { division: 'dust', job_id: 'co-sb', job_label: 'Sample Customer B', extras: { company: 'Sample Customer B' } } }];
      await insertDustTrackingRows(h.sql, CO, turf({ job_label: 'Sample Customer B Renamed', split_destinations: asRead(oldCard) }),
        [{ company: 'Sample Customer B Renamed', start_time: '05:00', end_time: '14:00' }], { clearSuppression: true });
      const { rows } = await getPool().query(
        `SELECT company, material, inv_number FROM dust_control_entries WHERE company_code = $1 AND id = $2`, [CO, T1]);
      assert(`the card it replaced proves the rename: the haul keeps B's details${form}`,
        rows[0] && rows[0].company === 'Sample Customer B Renamed' && rows[0].inv_number === 'INV-B2' && rows[0].material === 'Calcium',
        JSON.stringify(rows[0]));
      await getPool().query(`DELETE FROM dust_control_entries WHERE company_code = $1 AND id LIKE 'tsd-978-%'`, [CO]);
    }
    // An Edit Split that failed after saving its card: the stored card, and so
    // the entry payroll's retry reads, already names B's new name. The split
    // payroll last accepted (proposed_split) is written only once the rows are
    // in, so it still routes the haul to B under its old name and its id. It
    // counts only where the approver wrote it (coded_source 'approve') on an
    // approved day: anything else in that column is a coder's proposal, and a
    // day since un-approved counts no more than its card would.
    for (const [label, status, source, kept] of [
      ['the split payroll last accepted proves the rename at the retry: the haul keeps B\'s details', 'approved', 'approve', true],
      ['a coder\'s proposal on a day not yet approved proves nothing: the haul starts blank', 'submitted', 'precode', false],
      ['a coder\'s proposal left on an approved day proves nothing: the haul starts blank', 'approved', 'precode', false],
      ['payroll\'s split on a day since un-approved proves nothing while the day waits: the haul starts blank', 'submitted', 'approve', false],
    ]) {
      const turf = over => entry({ id: 979, division: 'dust', job_id: 'co-sb', job_label: 'Sample Customer B', work_date: '2026-12-11',
        start_time: '05:00', end_time: '15:00', truck_unit: 'Sample Distributor Truck 1', username: 'test_driver_one', ...over });
      const h = makeSql(JSON.parse(JSON.stringify(SAMPLE)));
      await insertDustTrackingRows(h.sql, CO, turf(), [{ company: 'Sample Customer B', start_time: '05:00', end_time: '15:00' }], { clearSuppression: true });
      const T1 = dustRowId(979);
      await officeTypes(T1, B_DESK);
      renameCustomer(h, 'co-sb', 'Sample Customer B Renamed');
      const splitTo = (lbl) => [{ cost_code: '', sub_code: '', labor_hours: 10, dest: { division: 'dust', job_id: 'co-sb', job_label: lbl, extras: { company: lbl } } }];
      await insertDustTrackingRows(h.sql, CO, turf({ status, coded_source: source, job_label: 'Sample Customer B Renamed',
        split_destinations: splitTo('Sample Customer B Renamed'), proposed_split: splitTo('Sample Customer B') }),
      [{ company: 'Sample Customer B Renamed', start_time: '05:00', end_time: '14:00' }], { clearSuppression: true });
      const { rows } = await getPool().query(
        `SELECT company, ${OFFICE.map(f => (/^inv_(sent|received)$/.test(f) ? `${f}::text AS ${f}` : f)).join(', ')}
           FROM dust_control_entries WHERE company_code = $1 AND id = $2`, [CO, T1]);
      const r = rows[0];
      assert(label, !!r && r.company === 'Sample Customer B Renamed' && (kept ? sameDesk(r, B_DESK) : isBlank(r)), deskOf(r));
      await getPool().query(`DELETE FROM dust_control_entries WHERE company_code = $1 AND id LIKE 'tsd-979-%'`, [CO]);
    }
  }

  // ── A removal in Intercompany describes a haul, not a slot ──────────────
  {
    console.log('\n[the dust customer who arrives is not the one who was removed]');
    const { sql, store } = makeSql({
      ...CONFIG,
      companies: [...CONFIG.companies, { id: 'co-ant', name: 'Antero', v1_rate: 145, v2_rate: null }],
      appData: { [`${CO}:${IC_REMOVED_BLOB}`]: [{ source: 'dust', source_id: dustRowId(42) }] },
    });
    const day = entry({ start_time: '05:00', end_time: '15:00' });
    await insertDustTrackingRows(sql, CO, day, [
      { location: 'Deer Lick Compressor', start_time: '05:00', end_time: '10:00' },
      { company: 'Antero', start_time: '10:00', end_time: '15:00' },
    ]);
    assert('an edit leaves the removal alone while the haul is still CNX\'s',
      (store.appData.get(`${CO}:${IC_REMOVED_BLOB}`) || []).length === 1);
    await insertDustTrackingRows(sql, CO, day, [
      { company: 'Antero', location: 'Bear Hollow', start_time: '05:00', end_time: '15:00' },
    ]);
    assert('but the customer who moves in does not inherit it',
      (store.appData.get(`${CO}:${IC_REMOVED_BLOB}`) || []).length === 0,
      JSON.stringify(store.appData.get(`${CO}:${IC_REMOVED_BLOB}`)));
  }

  // ── A stray id is not a haul ─────────────────────────────────────────────
  {
    console.log('\n[rows under an id that names no haul]');
    const { sql, store } = makeSql(CONFIG);
    await insertDustTrackingRows(sql, CO, entry(), [{ location: 'Deer Lick Compressor' }]);
    // A Date.now()-stamped leftover, or a row a failed prune left behind.
    store.dce.set('tsd-42-1737059382000', {
      id: 'tsd-42-1737059382000', company: 'CNX', gallons_ub: '9999',
    });
    const back = await dustSplitForEntry(sql, CO, entry());
    assert('the day still reads as one haul',
      back.rows.length === 1 && back.rows[0].id === dustRowId(42),
      JSON.stringify(back.rows.map(r => r.id)));
    assert('the stray row is not offered as a second one',
      !back.rows.some(r => r.gallons_ub === '9999'));
    // …and the next save prunes it, like any row this split no longer has.
    await insertDustTrackingRows(sql, CO, entry(), [{ location: 'Deer Lick Compressor' }]);
    assert('and it is taken out of the table on the next save',
      !store.dce.has('tsd-42-1737059382000'));
  }

  // ── Blank is blank, whitespace included ──────────────────────────────────
  {
    console.log('\n[a gallons figure nobody has set yet]');
    assert('a whitespace-only gallons figure is blank, not zero',
      validateDustInjection({ gallons_ub: '  ' }).rows[0].gallons_ub === '');
    assert('a whitespace-only rate is blank too',
      validateDustInjection({ v1_rate: ' ' }).rows[0].v1_rate === '');
    assert('and a real zero still means zero',
      validateDustInjection({ gallons_ub: '0' }).rows[0].gallons_ub === 0);
  }

  // ── The customer picker a split leg chooses from ─────────────────────────
  console.log('\n[the customers a leg can be pointed at]');
  {
    const { sql } = makeSql(CONFIG);
    const dir = await dustCompanyDirectory(sql, CO);
    assert('every customer comes back', dir.length === 2);
    assert('with their own men and pads',
      dir.find(c => c.name === 'CNX').men.join() === 'Steve Quinn' &&
      dir.find(c => c.name === 'CNX').locations.length === 2 &&
      dir.find(c => c.name === 'Northeast Natural Energy').locations[0].state === 'WV');
    assert('and their default rates',
      dir.find(c => c.name === 'CNX').v1_rate === 130 &&
      dir.find(c => c.name === 'Northeast Natural Energy').v2_rate === null);
  }

  // ── The tab's own saves ──────────────────────────────────────────────────
  console.log('\n[the dust tab has no authority over a payroll row]');
  {
    const server = [{
      id: dustRowId(42), company: 'CNX', gallons_ub: '1660',
      inv_number: '', inv_status: '',
    }];
    // The tab saves a stale copy that never saw the injection AND tries to edit
    // the payroll columns while filling in its own.
    const incoming = [
      { id: 'manual-1', company: 'Antero' },
      { id: dustRowId(42), company: 'WRONG', gallons_ub: '1', inv_number: 'INV-9', inv_status: 'sent' },
    ];
    const merged = mergeInjectedDustRows(server, incoming);
    const mine   = merged.find(r => r.id === dustRowId(42));
    assert('the tab\'s own row is saved exactly as sent',
      merged.find(r => r.id === 'manual-1').company === 'Antero');
    assert('payroll\'s columns are taken from the server, not the save',
      mine.company === 'CNX' && mine.gallons_ub === '1660');
    // The tab shows payroll's customer read-only, so a copy naming another
    // customer is not this haul's (see the moved slot below).
    assert('a copy naming another customer brings none of the office\'s columns',
      mine.inv_number === '' && mine.inv_status === '', JSON.stringify(mine));

    // The office's typing on a copy of this customer's haul is replayed.
    const payrollRow = () => [{ id: dustRowId(977), company: 'Sample Customer B', gallons_ub: '2500',
      material: 'Calcium', inv_number: 'INV-B2', inv_status: 'sent' }];
    const typed = mergeInjectedDustRows(payrollRow(),
      [{ id: dustRowId(977), company: 'Sample Customer B', gallons_ub: '1', material: 'Brine', inv_number: 'INV-B2-R', inv_status: 'paid' }]);
    assert('the office\'s invoice columns are replayed from the save',
      typed[0].material === 'Brine' && typed[0].inv_number === 'INV-B2-R' && typed[0].inv_status === 'paid'
        && typed[0].gallons_ub === '2500', JSON.stringify(typed[0]));
    // Letter case and spaces do not make it another customer's copy.
    const spaced = mergeInjectedDustRows(payrollRow(), [{ id: dustRowId(977), company: ' sample customer b ', inv_number: 'INV-B2-R' }]);
    assert('the same customer written differently still replays the office\'s typing',
      spaced[0].inv_number === 'INV-B2-R' && spaced[0].company === 'Sample Customer B', JSON.stringify(spaced[0]));
    // A copy that names no customer at all (an older tab's, or a hand-made
    // save) is still this haul's: only one naming ANOTHER customer is stale.
    const bare = mergeInjectedDustRows(payrollRow(), [{ id: dustRowId(977), material: 'Brine', inv_number: 'INV-B2-R' }]);
    assert('a copy with no customer on it still replays the office\'s typing',
      bare[0].inv_number === 'INV-B2-R' && bare[0].material === 'Brine' && bare[0].company === 'Sample Customer B',
      JSON.stringify(bare[0]));

    // SF-001: payroll moved this slot to another customer after the tab read
    // it. The tab shows payroll's customer read-only, so a copy naming another
    // one is that stale read, and its material and invoice are the customer
    // who left's. Replaying them would hand them to the customer who arrived.
    const movedSlot = mergeInjectedDustRows(
      [{ id: dustRowId(977), company: 'Sample Customer B', material: 'Calcium', inv_number: 'INV-B2', inv_status: 'sent' }],
      [{ id: dustRowId(977), company: 'Sample Customer A', material: 'Mag Chloride', inv_number: 'INV-A1', inv_status: 'paid' }]);
    assert('a copy read before payroll moved the slot leaves the arriving customer\'s details alone',
      movedSlot[0].company === 'Sample Customer B' && movedSlot[0].material === 'Calcium'
        && movedSlot[0].inv_number === 'INV-B2' && movedSlot[0].inv_status === 'sent',
      JSON.stringify(movedSlot[0]));

    // A save made before an injection must not drop the new row.
    const late = mergeInjectedDustRows(server, [{ id: 'manual-1' }]);
    assert('a row injected after the client read is kept',
      late.some(r => r.id === dustRowId(42)));

    // A save made before an un-approval must not put the row back.
    const zombie = mergeInjectedDustRows([], [{ id: 'manual-1' }, { id: dustRowId(42) }]);
    assert('a row payroll withdrew is not resurrected',
      !zombie.some(r => r.id === dustRowId(42)) && zombie.length === 1);
  }

  // ── The read-time sweep ──────────────────────────────────────────────────
  console.log('\n[rows that outlived their entry are swept on read]');
  {
    const rows = [
      { id: 'manual-1' },                 // not ours — never a candidate
      { id: dustRowId(1) },               // entry approved and still a dust haul
      { id: dustRowId(2) },               // entry un-approved
      { id: dustRowId(3) },               // entry deleted
      { id: dustRowId(4) },               // entry moved onto an EES job
      { id: dustRowId(5) },               // entry moved to another division
    ];
    const byId = new Map([
      [1, { id: 1, status: 'approved',  entry_type: 'daily', division: 'dust',     job_id: 'co-cnx' }],
      [2, { id: 2, status: 'submitted', entry_type: 'daily', division: 'dust',     job_id: 'co-cnx' }],
      [4, { id: 4, status: 'approved',  entry_type: 'daily', division: 'dust',     job_id: 'ees:washing' }],
      [5, { id: 5, status: 'approved',  entry_type: 'daily', division: 'trucking', job_id: 'x' }],
    ]);
    const stale = findStaleDustRows(rows, byId);
    assert('the live row survives',        !stale.includes(dustRowId(1)));
    assert('the un-approved one is swept',  stale.includes(dustRowId(2)));
    assert('the deleted one is swept',      stale.includes(dustRowId(3)));
    assert('the EES-job one is swept',      stale.includes(dustRowId(4)));
    assert('the re-divisioned one is swept', stale.includes(dustRowId(5)));
    assert('a manual row is never swept',  !stale.includes('manual-1'));

    const { sql, store } = makeSql({
      dce: rows.map(r => ({ ...r })),
      entries: [...byId.values()],
      appData: { [`${CO}:${IC_BLOB}`]: [{ source: 'dust', source_id: dustRowId(2) }] },
    });
    const out = await sweepInjectedDustRows(sql, CO, rows.map(r => ({ ...r })));
    assert('the sweep returns the surviving rows', out.rows.length === 2);
    assert('and deletes the rest from the table', store.dce.size === 2);
    assert('and their billing entries with them',
      store.appData.get(`${CO}:${IC_BLOB}`).length === 0);

    const quiet = await sweepInjectedDustRows(sql, CO, [{ id: 'manual-1' }]);
    assert('a list with no injected rows costs nothing', quiet.removed.length === 0);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error('FATAL', err);
  process.exit(1);
});
