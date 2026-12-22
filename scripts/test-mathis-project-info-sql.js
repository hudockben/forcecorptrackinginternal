#!/usr/bin/env node
'use strict';
/**
 * The project-level reads Mathis gained, against a real database.
 *
 * Run: PG_TEST_URL=postgres://user:pass@localhost/fct_test node scripts/test-mathis-project-info-sql.js
 *
 * scripts/test-mathis-job-invoices.js holds the levels and the figures with
 * the readers swapped out; this runs the readers' own SQL, as the server
 * does, so a statement that does not parse or reads the wrong column fails
 * here rather than in a question:
 *   - a job's invoices and the card's figures (app_data project blobs);
 *   - Financials' man hours (daily_tracking, travel left out), the bonus from
 *     the division's saved percentages, and overtime from payroll (none on
 *     file is 0 hours);
 *   - Turf's archived jobs (the index's `archived` ids), their entries and
 *     what those cost, and "that job is archived" for a job read by name;
 *   - a Procurement line's bid quantity at send and its paperclip count (a
 *     file in the trash left out);
 *   - the Infill Inventory tab's entries.
 * Every one of these statements reads one company: a second company keeps
 * the same job ids, daily rows on them, and links to the same Procurement
 * line, and none of it is ever counted. Rows each filter must leave out are
 * seeded beside the ones it keeps: another division's daily rows on the same
 * job id, a file of another job and a link of another kind on the line, and
 * a job still on the index whose own record is marked archived.
 * Invented companies, jobs and figures; every row is removed after.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = process.env.JWT_SECRET || 'mathis-project-info-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
delete process.env.ANTHROPIC_API_KEY;

const pool = new Pool({ connectionString: URL_, max: 4 });
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return c.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};

const root = p => path.resolve(__dirname, '..', p);
const data = require(root('api/lib/mathis-data'));
const mctx = require(root('api/lib/mathis-context.js'));
const auth = require(root('api/lib/auth.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const J = x => JSON.stringify(x);
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);

const CO = 'PJITEST';
// A second company with the same job ids: nothing of it is ever counted.
const CO2 = 'PJITEST2';
const login = roles => mctx.authzFrom({ userId: 7, username: 'tester', companyCode: CO,
  ...auth.accessFromRow({ division_roles: roles, role: 'level1', is_platform_admin: false }) });
const run = (who, input) => {
  const realError = console.error;
  console.error = () => {};
  return data.runQuery({ sql: makeSql(pool), companyCode: CO, authz: who, division: null }, input)
    .finally(() => { console.error = realError; });
};
const rowsOf = r => (r && r.digest ? r.digest.rows : []);

const MAPLE = { id: 'pj1', 'project-name': 'Maple Ridge Tennis Courts', 'job-number': 'T-100', status: 'In Progress',
  'contract-amount': '50000', retention: '10', bidItems: [],
  invoices: [{ id: 'i1', date: '2026-03-15', amount: '6000', number: 'INV-1', note: '' },
             { id: 'i2', date: '2026-04-15', amount: '4000', number: 'INV-2', note: '' }] };
const OLD_OAK = { id: 'pja1', 'project-name': 'Old Oak Field', 'job-number': 'T-090', status: 'Complete', client: 'Example School',
  archived: true, archivedAt: '2026-06-01T14:00:00Z', archivedBy: 'Sam Example', bidItems: [] };
const ELM_HOLLOW = { id: 'pjb1', 'project-name': 'Elm Hollow Courts', 'job-number': 'T-091', status: 'Complete', client: 'Example Park',
  archived: true, archivedAt: '2026-07-01T14:00:00Z', archivedBy: 'Sam Example', bidItems: [] };
const INFILL = [
  { id: 'n1', inv_number: 'INV-001', project_id: '', date: '2026-04-01', rubber_type: 'SBR', bags_produced: '40', total_poundage: '80000' },
  { id: 'n2', inv_number: 'INV-002', project_id: 'pj1', date: '2026-04-10', rubber_type: 'SBR', bags_produced: '15', total_poundage: '' },
];

async function clean() {
  for (const co of [CO, CO2]) {
    await q('DELETE FROM document_links WHERE company_code = $1', [co]);
    await q('DELETE FROM project_documents WHERE company_code = $1', [co]);
    await q('DELETE FROM procurement_items WHERE company_code = $1', [co]);
    await q('DELETE FROM daily_tracking WHERE company_code = $1', [co]);
    await q("DELETE FROM app_data WHERE key LIKE $1", [`${co}:%`]);
    await q('DELETE FROM companies WHERE code = $1', [co]);
  }
}

(async () => {
  await clean();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Stand-in Co', '{turf,paving}')", [CO]);
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Other Stand-in Co', '{turf,paving}')", [CO2]);
  const put = (key, value, co = CO) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${co}:${key}`, JSON.stringify(value)]);
  // Elm Hollow is still on the index, but its own record is marked archived
  // (an index written by a page that had not read the archive): the Jobs tab
  // lists it under Archived jobs, and so does this.
  await put('fct_projects_index', { ids: ['pj1', 'pjb1'], archived: ['pja1'] });
  await put('fct_project_pj1', MAPLE);
  await put('fct_project_pja1', OLD_OAK);
  await put('fct_project_pjb1', ELM_HOLLOW);
  // The other company: the same job ids, its own invoices and archive.
  await put('fct_projects_index', { ids: ['pj1'], archived: ['pja1'] }, CO2);
  await put('fct_project_pj1', Object.assign({}, MAPLE, { 'project-name': 'Other Co Field', invoices: [{ id: 'x1', date: '2026-03-01', amount: '99999', number: 'OC-1', note: '' }] }), CO2);
  await put('fct_project_pja1', Object.assign({}, OLD_OAK, { 'project-name': 'Other Co Old Field' }), CO2);
  await put('fct_fin_settings', { overhead: 5, target: 10, share: 40 });
  await put('fct_inventory', INFILL);
  const day = async (pid, row) => q(`INSERT INTO daily_tracking (row_id, company_code, division, project_id, date, field_type, cost_code, sub_code, labor_hours, rate, material_cost)
    VALUES ($1, $2, $11, $3, $4, $5, $6, $7, $8, $9, $10)`, [row.id, row.co || CO, pid, row.date, row.type, row.code, row.sub, row.hours || 0, row.rate || 0, row.material || 0, row.division || 'turf']);
  // Maple Ridge: 8 labor hours at $50, 2 hours of travel at $50, $500 of material: $1,000 actual.
  await day('pj1', { id: 'pji-d1', date: '2026-04-01', type: 'Labor', code: '01', sub: '01-1', hours: 8, rate: 50 });
  await day('pj1', { id: 'pji-d2', date: '2026-04-01', type: 'Travel', code: '01', sub: 'Travel', hours: 2, rate: 50 });
  await day('pj1', { id: 'pji-d3', date: '2026-04-02', type: 'Material', code: '01', sub: '01-1', material: 500 });
  // Old Oak (archived): $700 of material and 4 hours at $50: 2 entries, $900.
  await day('pja1', { id: 'pji-d4', date: '2026-02-01', type: 'Material', code: '02', sub: '02-1', material: 700 });
  await day('pja1', { id: 'pji-d5', date: '2026-02-02', type: 'Labor', code: '02', sub: '02-1', hours: 4, rate: 50 });
  // Never counted: the other company's rows on the same job ids, and this
  // company's Paving rows that carry the Turf job's id.
  await day('pj1', { id: 'pji-x1', co: CO2, date: '2026-04-01', type: 'Labor', code: '01', sub: '01-1', hours: 5, rate: 50 });
  await day('pja1', { id: 'pji-x2', co: CO2, date: '2026-02-03', type: 'Material', code: '02', sub: '02-1', material: 300 });
  await day('pj1', { id: 'pji-x3', division: 'paving', date: '2026-04-03', type: 'Labor', code: '01', sub: '01-1', hours: 3, rate: 50 });
  await q(`INSERT INTO procurement_items (id, company_code, division, project_id, source, bid_item_id, cost_code, sub_code, description, quantity, unit, bid_qty_at_send, bid_unit_at_send)
           VALUES ('pji-pr1', $1, 'turf', 'pj1', 'bid', 'b1', '01', '01-1', 'Rubber', 120, 'TON', 100, 'TON'),
                  ('pji-pr2', $1, 'turf', 'pj1', 'manual', NULL, '02', '02-1', 'Fabric', 5, 'SY', NULL, NULL)`, [CO]);
  for (const [id, gone] of [['pji-doc1', false], ['pji-doc2', false], ['pji-doc3', true]]) {
    await q(`INSERT INTO project_documents (id, company_code, division, project_id, filename, content_type, size_bytes, storage_key, uploaded_by, deleted_at)
             VALUES ($1, $2, 'turf', 'pj1', $1 || '.pdf', 'application/pdf', 1, $1, 'tester', ${gone ? 'NOW()' : 'NULL'})`, [id, CO]);
    await q("INSERT INTO document_links (document_id, company_code, link_type, target_id) VALUES ($1, $2, 'procurement', 'pji-pr1')", [id, CO]);
  }
  // Never counted on the line: a link written under the other company, a
  // file of another job, and a link of another kind (a purchase order's)
  // that happens to carry the line's id.
  const doc = (id, project) => q(`INSERT INTO project_documents (id, company_code, division, project_id, filename, content_type, size_bytes, storage_key, uploaded_by)
           VALUES ($1, $2, 'turf', $3, $1 || '.pdf', 'application/pdf', 1, $1, 'tester')`, [id, CO, project]);
  const link = (id, co, type) => q('INSERT INTO document_links (document_id, company_code, link_type, target_id) VALUES ($1, $2, $3, $4)', [id, co, type, 'pji-pr1']);
  await doc('pji-doc4', 'pj1'); await link('pji-doc4', CO2, 'procurement');
  await doc('pji-doc5', 'pj2'); await link('pji-doc5', CO, 'procurement');
  await doc('pji-doc6', 'pj1'); await link('pji-doc6', CO, 'po');

  const L3 = login({ turf: 'level3' });
  const L1 = login({ turf: 'level1' });

  console.log('\n══════════ a job\'s invoices and its Financials figures ══════════');
  const inv = await run(L1, { dataset: 'job_invoices', filters: [{ field: 'job', op: 'eq', value: 'Maple Ridge Tennis Courts' }], columns: ['date', 'invoice_number', 'amount'] });
  assert('level 1 reads the job\'s invoices, and their total', !inv.error && rowsOf(inv).length === 2 && inv.digest.totals.amount === 10000, inv.error || J(inv.digest));
  const every = await run(L1, { dataset: 'job_invoices', columns: ['job', 'invoice_number', 'amount'] });
  assert('  and every invoice it reads is this company\'s: the other company\'s job of the same id is not here',
    !every.error && every.digest.totals.amount === 10000 && !/Other Co|OC-1/.test(J(rowsOf(every))), every.error || J(rowsOf(every)));
  const fin = await run(L3, { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Maple Ridge Tennis Courts' }],
    columns: ['job', 'invoiced_to_date', 'retention_pct', 'left_to_bill', 'cost_to_date', 'net_profit', 'bonus_amount', 'man_hours', 'ot_hours'] });
  const m = rowsOf(fin)[0] || {};
  assert('level 3: invoiced to date, retention, left to bill', !fin.error && m.invoiced_to_date === 10000 && m.retention_pct === 10 && m.left_to_bill === 40000, fin.error || J(m));
  assert('  man hours from the daily rows, travel left out — never the other company\'s rows or another division\'s on the same job id', m.man_hours === 8, J(m));
  assert('  overtime from payroll: none on file is 0 hours, not unknown', m.ot_hours === 0 && fin.digest.unreadable.length === 0, J({ m, u: fin.digest && fin.digest.unreadable }));
  // Net profit = invoiced − actual; bonus = 40% × (net − 15% × invoiced), from the saved percentages.
  const want = Math.round(0.4 * (m.net_profit - 0.15 * 10000) * 100) / 100;
  assert('  net profit is invoiced less cost to date, and the bonus works from the division\'s saved percentages',
    m.net_profit === 10000 - m.cost_to_date && m.cost_to_date === 1000 && m.bonus_amount === want && want === 3000, J(m));

  console.log('\n══════════ archived jobs ══════════');
  const arch = await run(L3, { dataset: 'archived_jobs', columns: ['job', 'archived_on', 'archived_by', 'entries', 'cost'], sort: { by: 'job', dir: 'asc' } });
  assert('the index\'s archived job and a listed job marked archived, each with its entries and what they cost — this company\'s only',
    !arch.error && J(rowsOf(arch)) === J([
      { job: 'Elm Hollow Courts', archived_on: '2026-07-01', archived_by: 'Sam Example', entries: 0, cost: 0 },
      { job: 'Old Oak Field', archived_on: '2026-06-01', archived_by: 'Sam Example', entries: 2, cost: 900 }]),
    arch.error || J(rowsOf(arch)));
  const named = await run(L1, { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Old Oak Field' }], columns: ['job'] });
  assert('a job read by an archived job\'s name says it is archived',
    !named.error && rowsOf(named).length === 0 && J(named.digest.archivedJobs) === J(['Old Oak Field']), named.error || J(named.digest));
  const named2 = await run(L1, { dataset: 'job_invoices', filters: [{ field: 'job', op: 'eq', value: 'Elm Hollow Courts' }], columns: ['job', 'amount'] });
  assert('  so does one still on the index whose record is marked archived',
    !named2.error && rowsOf(named2).length === 0 && J(named2.digest.archivedJobs) === J(['Elm Hollow Courts']), named2.error || J(named2.digest));
  const other = await run(L1, { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Other Co Old Field' }], columns: ['job'] });
  assert('  and the other company\'s archived job is not one of this company\'s',
    !other.error && !('archivedJobs' in other.digest) && J(other.digest.unmatchedJobs) === J(['Other Co Old Field']), other.error || J(other.digest));
  const listed = await run(L3, { dataset: 'jobs', columns: ['job'] });
  assert('  and it is on no job list', !listed.error && J(rowsOf(listed).map(r => r.job)) === J(['Maple Ridge Tennis Courts']), J(rowsOf(listed)));

  console.log('\n══════════ a Procurement line ══════════');
  const pr = await run(L1, { dataset: 'procurement', columns: ['material', 'quantity', 'bid_qty_at_send', 'bid_unit_at_send', 'attachments'] });
  const byM = Object.fromEntries(rowsOf(pr).map(r => [r.material, r]));
  assert('its bid quantity and unit at send, and its paperclip count: a file in the trash, another company\'s link, another job\'s file and another kind of link left out',
    !pr.error && byM.Rubber && byM.Rubber.bid_qty_at_send === 100 && byM.Rubber.bid_unit_at_send === 'TON' && byM.Rubber.attachments === 2
      && byM.Fabric && byM.Fabric.bid_qty_at_send === null && byM.Fabric.attachments === 0, pr.error || J(rowsOf(pr)));

  console.log('\n══════════ the Infill Inventory tab ══════════');
  const inf = await run(L3, { dataset: 'infill_entries', columns: ['inv_number', 'job', 'on_job', 'bags', 'poundage'] });
  assert('every entry, with the job the used bags went to',
    !inf.error && J(rowsOf(inf).sort((a, b) => a.inv_number.localeCompare(b.inv_number))) === J([
      { inv_number: 'INV-001', job: null, on_job: false, bags: 40, poundage: 80000 },
      { inv_number: 'INV-002', job: 'Maple Ridge Tennis Courts', on_job: true, bags: 15, poundage: null }]), inf.error || J(rowsOf(inf)));

  await clean();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async err => {
  console.error(err);
  try { await clean(); await pool.end(); } catch (e) { /* nothing more to do */ }
  process.exit(1);
});
