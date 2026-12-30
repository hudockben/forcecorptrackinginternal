#!/usr/bin/env node
'use strict';
/**
 * A limits line that belongs to one division goes only on a read of that
 * division (api/lib/mathis-data/engine.js limitsFor).
 *
 * Kiewit's 4-hour machine minimum is said in two daily-entries limits lines,
 * one for Kiewit Pinetree and one for Kiewit Mansio. They were kept by the
 * caller's level alone, so an admin's Turf-only read carried both, while the
 * answer was keyed to Turf only: a Turf reader of the shared conversation was
 * shown Kiewit's rule. Each line now says `onlyIn: <its division>`, and is
 * kept only when that division is one the read covered, and (as before) only
 * where the caller is level 3 or admin there.
 *
 * Also held here:
 *   - an admin's read of every division, and a Kiewit read at level 3 or
 *     admin, still carry the line; below level 3 it is still left out;
 *   - the intercompany list's payIn and payOut lines behave as before;
 *   - limitsFor told no divisions gives no division-only line;
 *   - checkDataset takes `onlyIn` only as one of the dataset's own divisions,
 *     and, in a dataset of more than one division, refuses a line gated on
 *     one of them that does not also say onlyIn: that same division (so a
 *     new line of that kind cannot bring the leak back unnoticed);
 *   - neon-schema.sql keeps the Mathis library statements last: the Kiewit
 *     4-hour view and the Kiewit operator rate statements sit above them.
 *
 * Run: node scripts/test-mathis-limit-scope.js
 *
 * No database and no network: `sql` is a stub that answers from fixtures,
 * and the job readers are swapped through the dataset module's own _deps.
 * Every name is invented.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const fs = require('fs');
const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const J = v => JSON.stringify(v);

const data    = require(root('api/lib/mathis-data'));
const engine  = require(root('api/lib/mathis-data/engine.js'));
const jobsMod = require(root('api/lib/mathis-data/jobs.js'));

const CODE = 'LIMITCO';
const DAILY = data.registry.get('daily_entries');
const IC = data.registry.get('intercompany_billing');

// ── Who is asking ─────────────────────────────────────────────────────────
const user = (divisionRoles, extra = {}) => Object.assign({
  userId: 11, username: 'test_login', companyCode: CODE, role: 'level1',
  divisionRoles, allowedDivisions: Object.keys(divisionRoles || {}), isPlatformAdmin: false,
}, extra);
const PLATFORM_ADMIN = user({}, { role: 'admin', isPlatformAdmin: true });
const COMPANY_ADMIN  = user({ turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' }, { role: 'admin' });
const TURF3_KIEWIT3  = user({ turf: 'level3', kiewit: 'level3' });
const TURF3          = user({ turf: 'level3' });
const KIEWIT3        = user({ kiewit: 'level3' });
const KIEWIT2        = user({ kiewit: 'level2' });
const KIEWIT1        = user({ kiewit: 'level1' });
const MANSIO3        = user({ mansio: 'level3' });
const IC3            = user({ intercompany: 'level3' });
const IC1            = user({ intercompany: 'level1' });
const TRUCKING3      = user({ trucking: 'level3' });

// ── Fixtures (invented) ───────────────────────────────────────────────────
const PROJECTS = {
  turf:   [{ id: 't1', 'project-name': 'Sample Field Job A', 'job-number': 'T-1', status: 'In Progress', bidItems: [] }],
  paving: [{ id: 'p1', 'project-name': 'Sample Field Job B', 'job-number': 'P-1', status: 'In Progress', bidItems: [] }],
  kiewit: [{ id: 'k1', 'project-name': 'Sample Field Job C', 'job-number': 'K-1', status: 'In Progress', bidItems: [] }],
  mansio: [{ id: 'm1', 'project-name': 'Sample Field Job D', 'job-number': 'M-1', status: 'In Progress', bidItems: [] }],
};
const dailyRow = (division, project_id) => ({
  date: '2026-12-01', division, project_id, cost_code: '100', sub_code: 'A', field_type: 'labor',
  quantity: 10, labor_hours: 8, crew_size: 1, equipment: 'Sample Machine 1', equip_hours: 2, material: null,
  supplier: null, po_num: null, units_purchased: 0, employee: 'Test Foreman One', job_class: 'Operator',
  rate: 30, labor_cost: 240, equip_cost: 100, equip_min_hours: division === 'kiewit' || division === 'mansio' ? 2 : 0,
  material_cost: 0, total_cost: 340,
});
const DAILY_ROWS = [dailyRow('turf', 't1'), dailyRow('paving', 'p1'), dailyRow('kiewit', 'k1'), dailyRow('mansio', 'm1')];
const IC_ENTRIES = [
  { id: 'i1', source: 'trucking', source_id: 'tr-1', company_name: 'Sample Customer A', customer: 'Sample Customer B',
    actual_date: '2026-01-02', total_hours: 10, total: 1500, haul_fee: 150, driver: 'Test Driver One' },
];

// ── The stubbed database ──────────────────────────────────────────────────
function sql(strings, ...values) {
  const text = strings.join('?').replace(/\s+/g, ' ').trim();
  if (/FROM daily_tracking/.test(text)) {
    // values: company, divisions, ids, from, from, to, to, cap.
    const [co, divs, ids] = values;
    return Promise.resolve(DAILY_ROWS.filter(r => co === CODE && divs.includes(r.division) && ids.map(String).includes(r.project_id))
      .map(r => Object.assign({}, r)));
  }
  if (/FROM app_data/.test(text)) {
    const key = String(values[0]);
    if (key === `${CODE}:fct_intercompany_billing_entries`) return Promise.resolve([{ value: IC_ENTRIES.map(e => Object.assign({}, e)) }]);
    if (key === `${CODE}:fct_intercompany_rates`) return Promise.resolve([{ value: { truck: 100 } }]);
    return Promise.resolve([]);
  }
  if (/FROM dust_settings/.test(text)) return Promise.resolve([{ v: 2 }]);
  return Promise.resolve([]);
}
const realJobDivision = jobsMod._deps.jobDivision;
jobsMod._deps.jobDivision = key => {
  const real = realJobDivision(key);
  if (!real) return null;
  return { key: real.key, name: real.name,
    read: async (s, co) => (co === CODE ? JSON.parse(JSON.stringify(PROJECTS[key] || [])) : []) };
};
jobsMod._deps.readArchived = async () => [];

async function quiet(fn) {
  const keep = { error: console.error, warn: console.warn };
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.error = keep.error; console.warn = keep.warn; }
}
const run = (authz, input) => quiet(() => data.runQuery({ sql, companyCode: CODE, authz, division: null }, input));

const FOUR_HOURS = /4 hours a day/;
const fourHourLines = r => ((r && r.digest && r.digest.limits) || []).filter(l => FOUR_HOURS.test(l));
const division = d => ({ field: 'division', op: 'eq', value: d });
const daily = filters => ({ dataset: 'daily_entries', columns: ['date', 'division', 'job', 'labor_hours'], filters });

(async () => {

// ── 1. A read of Turf alone carries no Kiewit or Mansio rule ──────────────
console.log('\n══════════ a Turf-only read carries no other division\'s rule ══════════');
for (const [name, who] of [['platform admin', PLATFORM_ADMIN], ['company admin', COMPANY_ADMIN],
  ['Turf level 3 who is also Kiewit level 3', TURF3_KIEWIT3], ['Turf level 3', TURF3]]) {
  for (const [how, filters] of [['by its key', [division('turf')]], ['by its label', [division('Turf Management')]]]) {
    const r = await run(who, daily(filters));
    const said = ((r.digest && r.digest.limits) || []).filter(l => /Kiewit|Mansio/.test(l));
    assert(`${name}, Turf named ${how}: the read is Turf's alone (guard)`,
      r.digest && J(r.digest.divisions) === J(['Turf Management']) && r.digest.rows.length === 1, J(r.digest ? r.digest.divisions : r.error));
    assert(`…and its limits name neither Kiewit division`, said.length === 0, said.join(' | '));
  }
}
{
  const r = await run(PLATFORM_ADMIN, daily([{ field: 'division', op: 'in', value: ['turf', 'paving'] }]));
  assert('platform admin, Turf and Paving: no 4-hour line', r.digest && r.digest.rows.length === 2 && fourHourLines(r).length === 0,
    J(r.digest ? fourHourLines(r) : r.error));
}

// ── 2. A read of a Kiewit division keeps its own line, as before ─────────
console.log('\n══════════ a Kiewit read keeps its own line for level 3 and admin ══════════');
{
  const k = await run(PLATFORM_ADMIN, daily([division('kiewit')]));
  const kl = fourHourLines(k);
  assert('platform admin, Kiewit Pinetree only: the Pinetree line and not the Mansio one',
    kl.length === 1 && /^Kiewit Pinetree/.test(kl[0]) && /equip_min_hours/.test(kl[0]), J(kl));
  const m = await run(COMPANY_ADMIN, daily([division('mansio')]));
  const ml = fourHourLines(m);
  assert('company admin, Kiewit Mansio only: the Mansio line and not the Pinetree one', ml.length === 1 && /^Kiewit Mansio/.test(ml[0]), J(ml));
  const both = await run(PLATFORM_ADMIN, daily([{ field: 'division', op: 'in', value: ['kiewit', 'mansio'] }]));
  assert('platform admin, both Kiewit divisions: both lines', fourHourLines(both).length === 2, J(fourHourLines(both)));
  const all = await run(PLATFORM_ADMIN, daily([]));
  assert('platform admin, every division: both lines (the read covers both)',
    all.digest && all.digest.rows.length === 4 && fourHourLines(all).length === 2, J(all.digest ? fourHourLines(all) : all.error));
  const k3 = await run(KIEWIT3, daily([]));
  assert('Kiewit level 3: the Pinetree line', fourHourLines(k3).length === 1 && /^Kiewit Pinetree/.test(fourHourLines(k3)[0]), J(fourHourLines(k3)));
  const tk = await run(TURF3_KIEWIT3, daily([]));
  assert('Turf and Kiewit level 3, both read: the Pinetree line only (no Mansio held or read)',
    tk.digest && tk.digest.rows.length === 2 && fourHourLines(tk).length === 1 && /^Kiewit Pinetree/.test(fourHourLines(tk)[0]), J(fourHourLines(tk)));
  const m3 = await run(MANSIO3, daily([]));
  assert('Kiewit Mansio level 3: the Mansio line', fourHourLines(m3).length === 1 && /^Kiewit Mansio/.test(fourHourLines(m3)[0]), J(fourHourLines(m3)));
  for (const [name, who] of [['Kiewit level 2', KIEWIT2], ['Kiewit level 1', KIEWIT1]]) {
    const r = await run(who, daily([division('kiewit')]));
    assert(`${name}: the read is answered (guard)`, r.digest && r.digest.rows.length === 1, r.error);
    assert(`…without the line: what an entry cost is level 3 and admin only`, fourHourLines(r).length === 0, J(fourHourLines(r)));
  }
}

// ── 3. The intercompany list's lines, as before ───────────────────────────
console.log('\n══════════ the intercompany list keeps its payIn and payOut lines ══════════');
{
  const PRICING = /\$121 an hour/;
  const HELD = /level 3 and admin only in Intercompany/;
  const r3 = await run(IC3, { dataset: 'intercompany_billing', metrics: [{ fn: 'sum', field: 'ic_amount' }] });
  const l3 = (r3.digest && r3.digest.limits) || [];
  const payIn = (IC.limits || []).filter(l => typeof l === 'object' && l.payIn).map(l => l.text);
  assert('Intercompany level 3: every payIn line is there, the payOut one is not',
    payIn.length === 3 && payIn.every(t => l3.includes(t)) && l3.some(l => PRICING.test(l)) && !l3.some(l => HELD.test(l)), J(r3.error || l3));
  const r1 = await run(IC1, { dataset: 'intercompany_billing', columns: ['date', 'company', 'hours'] });
  const l1 = (r1.digest && r1.digest.limits) || [];
  assert('Intercompany level 1: the payOut line, no payIn line', r1.digest && l1.some(l => HELD.test(l)) && !payIn.some(t => l1.includes(t)), J(r1.error || l1));
  const rt = await run(TRUCKING3, { dataset: 'intercompany_billing', columns: ['date', 'company', 'hours'] });
  const lt = (rt.digest && rt.digest.limits) || [];
  assert('Trucking level 3 reaching the list: the payOut line, no payIn line', rt.digest && lt.some(l => HELD.test(l)) && !payIn.some(t => lt.includes(t)), J(rt.error || lt));
}

// ── 4. limitsFor itself ───────────────────────────────────────────────────
console.log('\n══════════ limitsFor ══════════');
{
  const plain = (DAILY.limits || []).filter(l => typeof l === 'string');
  const said = (who, divs) => engine.limitsFor(DAILY, who, divs).filter(l => FOUR_HOURS.test(l));
  assert('the daily-entries 4-hour lines each say onlyIn: their own division',
    (DAILY.limits || []).filter(l => typeof l === 'object' && FOUR_HOURS.test(l.text)).every(l => l.onlyIn === l.payIn)
      && (DAILY.limits || []).filter(l => typeof l === 'object' && FOUR_HOURS.test(l.text)).map(l => l.onlyIn).join(',') === 'kiewit,mansio',
    J((DAILY.limits || []).filter(l => typeof l === 'object')));
  assert('admin, read of Turf: none', said(PLATFORM_ADMIN, ['turf']).length === 0, J(said(PLATFORM_ADMIN, ['turf'])));
  assert('admin, read of Kiewit Pinetree: one', said(PLATFORM_ADMIN, ['kiewit']).length === 1);
  assert('admin, read of all four: two', said(PLATFORM_ADMIN, ['turf', 'paving', 'kiewit', 'mansio']).length === 2);
  assert('Kiewit level 2, read of Kiewit Pinetree: none', said(KIEWIT2, ['kiewit']).length === 0);
  const blind = engine.limitsFor(DAILY, PLATFORM_ADMIN);
  assert('told no divisions: no division-only line, every plain line', blind.filter(l => FOUR_HOURS.test(l)).length === 0
    && plain.every(t => blind.includes(t)), J(blind.filter(l => FOUR_HOURS.test(l))));
  const icLines = engine.limitsFor(IC, IC3, ['intercompany']);
  const icBlind = engine.limitsFor(IC, IC3);
  assert('a payIn line with no onlyIn is kept by level alone, whatever the divisions told',
    icLines.filter(l => /\$121 an hour/.test(l)).length === 1 && J(icLines) === J(icBlind), J(icBlind));
}

// ── 5. checkDataset and onlyIn ────────────────────────────────────────────
console.log('\n══════════ checkDataset takes onlyIn as one of the dataset\'s own divisions ══════════');
{
  const base = limits => ({
    key: 'probe', label: 'Probe', about: 'a probe', divisions: ['turf', 'kiewit'], minTier: 'basic', tabs: 'any',
    load: async () => ({ rows: [] }), fields: { date: { type: 'date' }, division: { type: 'text' } }, limits,
  });
  const verdict = ds => { try { engine.checkDataset(ds); return true; } catch (err) { return err.message; } };
  assert('{ text, payIn, onlyIn } naming one of its divisions passes',
    verdict(base(['plain', { text: 'x', payIn: 'kiewit', onlyIn: 'kiewit' }])) === true, verdict(base([{ text: 'x', payIn: 'kiewit', onlyIn: 'kiewit' }])));
  const refused = (label, ds) => { const v = verdict(ds); assert(label, v !== true && /limits/.test(v), v === true ? 'passed' : v); };
  refused('onlyIn naming an unknown division is refused', base([{ text: 'x', payIn: 'kiewit', onlyIn: 'moon' }]));
  refused('onlyIn naming a division the dataset does not keep is refused', base([{ text: 'x', payIn: 'kiewit', onlyIn: 'quarry' }]));
  refused('onlyIn on a dataset with no divisions of its own is refused',
    Object.assign(base([{ text: 'x', payIn: 'kiewit', onlyIn: 'kiewit' }]), { divisions: undefined, access: () => 'full', fields: { date: { type: 'date' } } }));
  refused('a key that is not text, payIn, payOut or onlyIn is still refused', base([{ text: 'x', payIn: 'kiewit', onlyFor: 'kiewit' }]));
  refused('a line with onlyIn and no level gate is still refused', base([{ text: 'x', onlyIn: 'kiewit' }]));

  // More than one division: a line gated on one of them must be that
  // division's alone, or a read of the others would carry it.
  refused('more than one division: a payIn line on one of them with no onlyIn is refused', base([{ text: 'x', payIn: 'kiewit' }]));
  refused('…and so is a payOut line on one of them with no onlyIn', base([{ text: 'x', payOut: 'turf' }]));
  refused('…and one whose onlyIn names another of its divisions than its gate', base([{ text: 'x', payIn: 'kiewit', onlyIn: 'turf' }]));
  assert('…the refusal says what is missing', /onlyIn: 'kiewit'/.test(String(verdict(base([{ text: 'x', payIn: 'kiewit' }])))),
    verdict(base([{ text: 'x', payIn: 'kiewit' }])));
  assert('…a payOut line with onlyIn: its own division passes', verdict(base([{ text: 'x', payOut: 'turf', onlyIn: 'turf' }])) === true,
    verdict(base([{ text: 'x', payOut: 'turf', onlyIn: 'turf' }])));
  assert('…a line gated on a division the dataset does not keep passes as before (no read covers it)',
    verdict(base([{ text: 'x', payIn: 'intercompany' }])) === true, verdict(base([{ text: 'x', payIn: 'intercompany' }])));
  const single = limits => Object.assign(base(limits), { divisions: ['intercompany'] });
  assert('one division only: a gated line with no onlyIn passes as before (every read is that division\'s)',
    verdict(single([{ text: 'x', payIn: 'intercompany' }, { text: 'y', payOut: 'intercompany' }])) === true,
    verdict(single([{ text: 'x', payIn: 'intercompany' }])));
  const every = [...data.registry.values()].filter(ds => Array.isArray(ds.divisions) && ds.divisions.length > 1)
    .flatMap(ds => (ds.limits || []).filter(l => typeof l === 'object' && ds.divisions.includes(l.payIn || l.payOut)).map(l => [ds.key, l]));
  assert('every gated line on its own division in a dataset of more than one says onlyIn: that division (guard)',
    every.length >= 2 && every.every(([, l]) => l.onlyIn === (l.payIn || l.payOut)), J(every.map(([k, l]) => [k, l.payIn || l.payOut, l.onlyIn])));
  const malformed = verdict(base([{ text: 'x' }]));
  assert('a malformed line\'s refusal still says "limits", and now names onlyIn', /limits/.test(malformed) && /onlyIn/.test(malformed), malformed);
}

// ── 6. The schema keeps the Mathis library statements last ───────────────
console.log('\n══════════ neon-schema.sql: the Mathis library statements last ══════════');
{
  const { statementsIn } = require(root('scripts/run-schema.js'));
  const all = statementsIn('neon-schema.sql');
  const firstLib = all.findIndex(s => /mathis_library_|mathis_plan_/.test(s));
  const at = re => all.findIndex(s => re.test(s));
  const view = at(/^CREATE OR REPLACE VIEW daily_equip_minimum\b/);
  const backup = at(/^CREATE TABLE IF NOT EXISTS daily_operator_rate_backup\b/);
  const backfill = at(/INSERT INTO daily_operator_rate_backup/);
  // PR 683: the step that puts a kept rate back on an entry no longer an operator's.
  const restore = at(/DELETE FROM daily_operator_rate_backup/);
  assert('the Kiewit 4-hour view and the operator rate table, backfill and restore are each there once',
    view >= 0 && backup >= 0 && backfill >= 0 && restore >= 0 && all.filter(s => /daily_equip_minimum AS/.test(s)).length === 1
      && all.filter(s => /daily_operator_rate_backup/.test(s)).length === 3, J({ view, backup, backfill, restore }));
  assert('…all four above the first Mathis library statement, in their order (view, table, backfill, restore)',
    firstLib > 0 && view < backup && backup < backfill && backfill < restore && restore < firstLib, J({ view, backup, backfill, restore, firstLib }));
  assert('…and every statement from the first library one on is a library one',
    all.slice(firstLib).every(s => /mathis_library_|mathis_plan_/.test(s)),
    all.slice(firstLib).filter(s => !/mathis_library_|mathis_plan_/.test(s)).map(s => s.slice(0, 60)).join(' | '));
  const raw = fs.readFileSync(root('neon-schema.sql'), 'utf8');
  const lib = raw.indexOf('-- MATHIS LIBRARY — outside documents');
  assert('…and the Kiewit sections\' own text sits above the MATHIS LIBRARY header',
    lib > 0 && raw.indexOf('Kiewit\'s 4-hour minimum (2026-12-29)') < lib && raw.indexOf('KIEWIT OPERATOR RATE') < lib
      && raw.indexOf('Kiewit\'s 4-hour minimum (2026-12-29)') > 0 && raw.indexOf('KIEWIT OPERATOR RATE') > 0);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
