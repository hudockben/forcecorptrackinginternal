#!/usr/bin/env node
'use strict';
/**
 * Turf's combined invoices, planned on the server as the page plans them
 * (PR 4 G3, D7): api/lib/invoice-combos.js against tracker.html's own
 * functions, lifted and run.
 *
 * Run: node scripts/test-invoice-combos-parity.js   (no database)
 *
 * D7: Mathis makes, changes and deletes a combined invoice only through a
 * port of the page's planner, and only while the two plan alike. So the
 * page's own functions are lifted from tracker.html into a vm context (its
 * jobs in hand, uid() and the clock made fixed there) and its dialog's Save
 * and Delete (_invComboSave, _invComboDelete) are run, their write
 * (_invComboWrite) replaced by one that hands the plan the same copies of
 * the jobs the port is given. For each case the plan's answer, every job as
 * the plan leaves it, and what each job would be sent (_invComboSend) must be
 * the same, and so must the readers (_invComboShares to the cent, credits,
 * _invComboState with its sentences, _invComboDiff, _invComboRedo).
 *
 * The cases: a new invoice shared by contract (three jobs, a cent left over),
 * a credit, amounts by hand, a job keyed in before lines (its Invoiced to
 * Date taken in first), an edit that drops a job and adds one, a split of a
 * job's own invoice (the job covered, and not covered), a delete (and one of
 * a split invoice whose source an older copy put back whole), the stops (a
 * newer delete mark, a copy changed since it was read, a job not read, a job
 * gone), and twenty-five jobs. Invented jobs and round figures only.
 */

const fs   = require('fs');
const path = require('path');
const vm   = require('vm');
const { requireFn } = require('./lib/fn-source');

const ROOT = path.resolve(__dirname, '..');
let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  \u2713 ' + l); }
  else { failed++; console.log('  \u2717 ' + l + (d !== undefined ? '  \u2014 ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const section = t => console.log('\n' + t);
const J = v => JSON.stringify(v);
const copy = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

let IC = null;
try { IC = require(path.join(ROOT, 'api/lib/invoice-combos.js')); } catch (err) { if (err.code !== 'MODULE_NOT_FOUND') throw err; }

// ── The page, lifted ────────────────────────────────────────────────────────
const SRC = fs.readFileSync(path.join(ROOT, 'tracker.html'), 'utf8');
const lineOf = re => { const m = re.exec(SRC); if (!m) throw new Error(`${re} not on tracker.html`); return m[0]; };
const FNS = ['fmt', '_invAmount', '_invCents', '_invDate', '_invLines', '_invTotal', '_invOwn', '_invSync', '_invMoney',
  '_invComboContract', '_invComboOf', '_invComboJob', '_invComboArchivedJob', '_invComboArchivedAs', '_invComboAfter', '_invComboShares',
  '_invComboPieces', '_invComboGone', '_invComboMarkGone', '_invComboLineOf', '_invComboPlain', '_invComboState', '_invComboStateOf',
  '_invComboFromOf', '_invComboDeletedFrom', '_invComboAround', '_invComboFields', '_invComboKey', '_invComboDiff', '_invComboRedo',
  '_invComboSend', '_invComboSave', '_invComboDelete'];
const NOW = '2026-06-01T12:00:00.000Z';
const pageSrc = [
  lineOf(/^const INV_LEGACY_ID = .*$/m), lineOf(/^const _invComboName = .*$/m), lineOf(/^const _invComboSame = .*$/m),
  lineOf(/^let _invComboMemo = null;$/m), lineOf(/^const _invComboLines = .*$/m),
  ...FNS.map(n => (SRC.includes(`async function ${n}(`) ? 'async ' : '') + requireFn(SRC, n, 'tracker.html')),
  // What the page keeps in hand, made fixed: the jobs, the clock, uid().
  'var projectsList = []; var archivedProjects = []; var perm = { canEdit: true }; var _projectsLoaded = true;',
  'var __uid = 0; function uid() { return "u" + (++__uid); }',
  `const __RealDate = Date; Date = class extends __RealDate { constructor(...a) { super(...(a.length ? a : ['${NOW}'])); } static now() { return __RealDate.parse('${NOW}'); } };`,
  'function _invRender() {} function _invComboFailed() {} function _unloadedSaveRefused() {} function confirm() { return true; }',
  // The write: the plan run on the copies given, as _invComboWrite runs it.
  'var __server = null, __seen = null, __copies = null, __planRes = null;',
  'async function _invComboWrite(ids, plan) {',
  '  ids = [...new Set(ids.filter(id => id != null && id !== "").map(String))];',
  '  __copies = new Map(ids.filter(id => __server.has(id)).map(id => [id, JSON.parse(JSON.stringify(__server.get(id)))]));',
  '  __seen = { read: new Set(ids), deleted: new Set(ids.filter(id => !__server.has(id))) };',
  '  const res = plan(__copies, __seen) || { stop: "nothing" };',
  '  __planRes = JSON.parse(JSON.stringify(res));',
  '  return res.stop ? res : Object.assign({}, res, { failed: [], lost: [], gone: [] });',
  '}',
].join('\n');
const ctx = vm.createContext({ console, Map, Set, JSON, Math, Number, String, Array, Object, Promise, isNaN, parseFloat });
vm.runInContext(pageSrc, ctx);
const page = name => vm.runInContext(name, ctx);

// ── Invented jobs ──────────────────────────────────────────────────────────
const JOBS = () => [
  { id: 'j1', 'project-name': 'Maple Run Fields', 'contract-amount': '100000', invoices: [{ id: 'a1', date: '2026-01-15', amount: '20000', number: 'MR-1', note: 'Progress 1' }] },
  { id: 'j2', 'project-name': 'Cedar Lane Park', 'contract-value': '50000', invoices: [] },
  { id: 'j3', 'project-name': 'Birch Hollow Courts', 'contract-amount': '20000', 'revised-amount': '30000' },
  // Keyed in before lines: one Invoiced to Date figure.
  { id: 'j4', 'project-name': 'Aspen Yard', 'contract-value': '40000', invoiced: '5000.50' },
  { id: 'j5', 'project-name': 'Pine Point Lot', 'contract-amount': '10000', invoices: [{ id: 'p1', date: '', amount: '100', number: '', note: '' }] },
];
// A combined invoice c1 over j1 and j2, at rev 2, and one c2 split from j5's p1 over j2 and j3 (p1 an older copy put back whole on j5).
function withCombos() {
  const jobs = JOBS();
  const c1 = { id: 'c1', rev: 2, total: '3000', by: 'contract', at: '2026-02-01T00:00:00.000Z',
    jobs: [{ id: 'j1', amount: '2000', line: 'x1' }, { id: 'j2', amount: '1000', line: 'x2' }] };
  jobs[0].invoices.push({ id: 'x1', date: '2026-02-01', amount: '2000', number: 'CB-7', note: 'Shared', combo: copy(c1) });
  jobs[1].invoices.push({ id: 'x2', date: '2026-02-01', amount: '1000', number: 'CB-7', note: 'Shared', combo: copy(c1) });
  const c2 = { id: 'c2', rev: 1, total: '100', by: 'hand', at: '2026-03-01T00:00:00.000Z', from: { job: 'j5', line: 'p1' },
    jobs: [{ id: 'j2', amount: '60', line: 'y2' }, { id: 'j3', amount: '40', line: 'y3' }] };
  jobs[1].invoices.push({ id: 'y2', date: '', amount: '60', number: '', note: '', combo: copy(c2) });
  jobs[2].invoices = [{ id: 'y3', date: '', amount: '40', number: '', note: '', combo: copy(c2) }];
  jobs.forEach(p => { if (Array.isArray(p.invoices)) p.invoiced = String(p.invoices.reduce((s, l) => s + parseFloat(l.amount), 0)); });
  return jobs;
}

/** The page's Save or Delete on `jobs` (the server's copies, and in hand), and the port's plan on the same copies. */
async function both(kind, jobs, st, parts, fields, opts = {}) {
  const server = new Map(jobs.map(p => [String(p.id), copy(p)]));
  ctx.__server = server;
  ctx.projectsList = copy(opts.inHand || jobs);
  ctx.__uid = 0;
  const pst = copy(st);
  ctx.__planRes = null; ctx.__copies = null; ctx.__seen = null;
  const answer = kind === 'save' ? await page('_invComboSave')(pst, copy(parts), copy(fields)) : await page('_invComboDelete')(pst);
  // The plan's own answer (what _invComboWrite was handed back), or the
  // dialog's stop before any write.
  const pres = ctx.__planRes || answer;
  const pageCopies = ctx.__copies ? new Map([...ctx.__copies].map(([k, v]) => [k, copy(v)])) : null;
  const seen = ctx.__seen;
  // The port: the same copies and seen, the same uid() run and clock.
  let n = 0;
  const deps = { uid: () => `u${++n}`, now: () => NOW, inHand: id => (opts.inHand || jobs).some(p => String(p.id) === String(id)), archivedAs: () => '' };
  const ist = copy(st);
  if (kind === 'save' && !ist.cid && !ist.newId) ist.newId = deps.uid();
  // In the order the page read them (its ids: the jobs given shares, the job
  // the dialog is on, then those around the invoice), as the kind reads them.
  const was = new Map([...(seen ? seen.read : [])].filter(id => server.has(id)).map(id => [id, copy(server.get(id))]));
  const portCopies = new Map([...was].map(([k, v]) => [k, copy(v)]));
  const res = IC ? (kind === 'save' ? IC.planSave(ist, copy(parts), copy(fields), portCopies, seen, deps) : IC.planDelete(ist, portCopies, seen, deps)) : null;
  const pagePlan = pres && pres.stop ? { stop: pres.stop } : pres;
  const portPlan = res && res.stop ? { stop: res.stop } : res;
  const sends = (copies, plan) => (plan && Array.isArray(plan.touched) ? plan.touched.map(id => [id, page('_invComboSend')(page('_invComboFields')(was.get(id)), page('_invComboFields')(copies.get(id)))]) : []);
  const portSends = res && Array.isArray(res.touched) ? res.touched.map(id => [id, IC._invComboSend(IC._invComboFields(was.get(id)), IC._invComboFields(portCopies.get(id)))]) : [];
  return { pres, res, pagePlan, portPlan, pageCopies, portCopies, pageSends: sends(pageCopies, pres), portSends };
}
const sameRun = r => {
  const planOk = J(r.pres) === J(r.res);
  const copiesOk = !r.pageCopies || J([...r.pageCopies]) === J([...r.portCopies]);
  return planOk && copiesOk && J(r.pageSends) === J(r.portSends);
};
const why = r => ({ page: r.pres, port: r.res, pageSends: r.pageSends, portSends: r.portSends });

(async () => {
  section('The port is there');
  ok('api/lib/invoice-combos.js exports the readers and the two plans', Boolean(IC) && ['_invComboShares', '_invComboState', '_invComboDiff', '_invComboRedo',
    '_invComboSend', 'planSave', 'planDelete'].every(n => typeof IC[n] === 'function'));
  if (!IC) { console.log(`\n${passed} passed, ${failed} failed`); process.exit(1); }

  section('The readers, word for word');
  const WEIGHTS = [[100000, 50000, 30000], [1, 1, 1], [0, 0, 5], [0, 0], [-5, 10], [33.33, 66.67], [1e9, 1, 1], [3, 3, 3, 3, 3, 3, 3]];
  const TOTALS = [10000.01, -250, 0, 0.01, 100, '3000', '1e3', 'abc', 99999.99, -0.05];
  const sharesSame = WEIGHTS.every(w => TOTALS.every(t => J(page('_invComboShares')(t, w)) === J(IC._invComboShares(t, w))));
  ok(`_invComboShares: ${WEIGHTS.length * TOTALS.length} totals and weights shared to the same cents (credits and no-weight cases too)`, sharesSame);
  ok('  a cent left over goes where the page puts it: 10000.01 over 100000/50000/30000', J(IC._invComboShares(10000.01, [100000, 50000, 30000])) === J([5555.56, 2777.78, 1666.67]),
    J(IC._invComboShares(10000.01, [100000, 50000, 30000])));
  ok('  a credit is shared below zero, every part', IC._invComboShares(-250, [1, 1, 1]).every(x => x < 0));
  const contracts = JOBS().map(p => [page('_invComboContract')(p), IC._invComboContract(p)]);
  ok('_invComboContract: the revised amount, else the contract amount, else the contract value', contracts.every(([a, b]) => a === b) && contracts[2][1] === 30000, J(contracts));
  const jobs = withCombos();
  const find = id => jobs.find(p => String(p.id) === String(id)) || null;
  const stateJ = s => J(s && Object.assign({}, s, { pieces: s.pieces.map(x => ({ p: x.p.id, line: x.line })) }));
  // Out of step on purpose: j2's share of c1 changed by hand, j3 off the list.
  const odd = copy(jobs);
  odd[1].invoices.find(l => l.id === 'x2').amount = '900';
  const oddFind = id => odd.filter(p => p.id !== 'j3').find(p => String(p.id) === String(id)) || null;
  const states = [['c1', jobs, find], ['c2', jobs, find], ['c1', odd, oddFind], ['c2', odd, oddFind], ['nope', jobs, find]];
  const stSame = states.every(([cid, list, f]) => stateJ(page('_invComboStateOf')(cid, list, f)) === stateJ(IC._invComboStateOf(cid, list, f)));
  ok('_invComboStateOf: the same newest copy, pieces, delete mark and sentences (money words to the cent) on 5 cases', stSame,
    states.map(([cid, list, f]) => [stateJ(page('_invComboStateOf')(cid, list, f)).slice(0, 300), stateJ(IC._invComboStateOf(cid, list, f)).slice(0, 300)]));
  ok('  …an out-of-step share is named in the page\'s words', IC._invComboStateOf('c1', odd, oddFind).problems.some(t => /share is \$900\.00, not \$1,000\.00/.test(t)),
    J(IC._invComboStateOf('c1', odd, oddFind).problems));
  const pairs = [[jobs[0], odd[0]], [JOBS()[3], jobs[0]], [jobs[1], odd[1]], [{}, jobs[2]], [jobs[2], {}]];
  const diffJ = d => J(Object.assign({}, d, { before: [...d.before] }));
  ok('_invComboDiff and _invComboSend: the same lines dropped and put, marks and fields sent, on 5 pairs',
    pairs.every(([a, b]) => diffJ(page('_invComboDiff')(page('_invComboFields')(a), page('_invComboFields')(b))) === diffJ(IC._invComboDiff(IC._invComboFields(a), IC._invComboFields(b)))
      && J(page('_invComboSend')(page('_invComboFields')(a), page('_invComboFields')(b))) === J(IC._invComboSend(IC._invComboFields(a), IC._invComboFields(b)))));
  const redoCases = pairs.map(([a, b]) => [IC._invComboFields(b), IC._invComboDiff(IC._invComboFields(a), IC._invComboFields(b))]);
  ok('_invComboRedo: the same change made again on a fresh read (or null where a colleague changed its line)',
    redoCases.every(([f, d]) => J(page('_invComboRedo')(f, page('_invComboDiff')(IC._invComboFields(pairs[0][0]), f))) === J(IC._invComboRedo(f, IC._invComboDiff(IC._invComboFields(pairs[0][0]), f))))
      && J(page('_invComboRedo')(IC._invComboFields(odd[1]), page('_invComboDiff')(IC._invComboFields(jobs[0]), IC._invComboFields(odd[0]))))
        === J(IC._invComboRedo(IC._invComboFields(odd[1]), IC._invComboDiff(IC._invComboFields(jobs[0]), IC._invComboFields(odd[0])))));

  section('Save: the page\'s plan and the port\'s, on the same copies');
  const fieldsBy = (total, by) => ({ total, by, date: '2026-06-01', number: 'CB-9', note: 'Shared work' });
  const SAVES = [
    ['a new invoice by contract over three jobs (a cent left over)', withCombos(), { mode: 'new', projId: 'j1' },
      [{ id: 'j1', amount: '5555.56' }, { id: 'j2', amount: '2777.78' }, { id: 'j3', amount: '1666.67' }], fieldsBy('10000.01', 'contract')],
    ['a credit', withCombos(), { mode: 'new', projId: 'j2' }, [{ id: 'j1', amount: '-125' }, { id: 'j2', amount: '-125' }], fieldsBy('-250', 'contract')],
    ['amounts by hand', withCombos(), { mode: 'new', projId: 'j1' }, [{ id: 'j1', amount: '700' }, { id: 'j3', amount: '300' }], fieldsBy('1000', 'hand')],
    ['a job keyed in before lines (its Invoiced to Date taken in first)', withCombos(), { mode: 'new', projId: 'j4' },
      [{ id: 'j4', amount: '400' }, { id: 'j5', amount: '600' }], fieldsBy('1000', 'hand')],
    ['an edit: j2 dropped, j3 added, a new total', withCombos(), { mode: 'edit', cid: 'c1', projId: 'j1', base: { rev: 2, at: '2026-02-01T00:00:00.000Z' } },
      [{ id: 'j1', amount: '2500' }, { id: 'j3', amount: '1500' }], fieldsBy('4000', 'hand')],
    ['an edit of the split invoice (its source back whole on j5 stays off)', withCombos(), { mode: 'edit', cid: 'c2', projId: 'j2', base: { rev: 1, at: '2026-03-01T00:00:00.000Z' } },
      [{ id: 'j2', amount: '50' }, { id: 'j3', amount: '50' }], fieldsBy('100', 'hand')],
    ['a split of j1\'s own invoice over j1 and j2 (the source covered)', withCombos(), { mode: 'split', projId: 'j1', lineId: 'a1',
      src: { amount: '20000', date: '2026-01-15', number: 'MR-1', note: 'Progress 1' } }, [{ id: 'j1', amount: '12000' }, { id: 'j2', amount: '8000' }], fieldsBy('20000', 'hand')],
    ['a split of j1\'s invoice over j2 and j3 (the source taken off j1)', withCombos(), { mode: 'split', projId: 'j1', lineId: 'a1',
      src: { amount: '20000', date: '2026-01-15', number: 'MR-1', note: 'Progress 1' } }, [{ id: 'j2', amount: '10000' }, { id: 'j3', amount: '10000' }], fieldsBy('20000', 'hand')],
    ['stop: the copy changed since it was read', withCombos(), { mode: 'edit', cid: 'c1', projId: 'j1', base: { rev: 1, at: '2026-01-01T00:00:00.000Z' } },
      [{ id: 'j1', amount: '1' }, { id: 'j2', amount: '2' }], fieldsBy('3', 'hand')],
    ['stop: the source changed', withCombos(), { mode: 'split', projId: 'j1', lineId: 'a1', src: { amount: '19000', date: '2026-01-15', number: 'MR-1', note: 'Progress 1' } },
      [{ id: 'j2', amount: '1' }, { id: 'j3', amount: '1' }], fieldsBy('2', 'hand')],
  ];
  // A newer delete mark on c1: an edit stops.
  const marked = withCombos();
  marked[0].invoiceCombosGone = { c1: { rev: 3, at: '2026-04-01T00:00:00.000Z' } };
  SAVES.push(['stop: deleted since (a newer mark)', marked, { mode: 'edit', cid: 'c1', projId: 'j1', base: { rev: 2, at: '2026-02-01T00:00:00.000Z' } },
    [{ id: 'j1', amount: '1' }, { id: 'j2', amount: '2' }], fieldsBy('3', 'hand')]);
  // A job gone from the server.
  const goneJobs = withCombos().filter(p => p.id !== 'j3');
  SAVES.push(['stop: a covered job gone', goneJobs, { mode: 'new', projId: 'j1' }, [{ id: 'j1', amount: '1' }, { id: 'j3', amount: '1' }], fieldsBy('2', 'hand'),
    { inHand: withCombos() }]);
  // Twenty-five jobs.
  const many = Array.from({ length: 25 }, (_, i) => ({ id: `m${i + 1}`, 'project-name': `Grove Field ${i + 1}`, 'contract-value': String((i + 1) * 1000), invoices: [] }));
  const manyShares = IC._invComboShares(25000, many.map(p => IC._invComboContract(p)));
  SAVES.push(['twenty-five jobs by contract', many, { mode: 'new', projId: 'm1' }, many.map((p, i) => ({ id: p.id, amount: String(manyShares[i]) })), fieldsBy('25000', 'contract')]);
  for (const [label, list, st, parts, fields, opts] of SAVES) {
    const r = await both('save', list, st, parts, fields, opts);
    ok(`${label}: the same plan, jobs and sends`, sameRun(r), why(r));
  }

  section('Delete: the page\'s plan and the port\'s');
  const DELETES = [
    ['c1 off both jobs, marked on every job read', withCombos(), { cid: 'c1', projId: 'j1', base: { rev: 2, at: '2026-02-01T00:00:00.000Z' } }],
    ['the split c2, its source put back whole on j5 taken off too', withCombos(), { cid: 'c2', projId: 'j2', base: { rev: 1, at: '2026-03-01T00:00:00.000Z' } }],
    ['stop: changed since it was read', withCombos(), { cid: 'c1', projId: 'j1', base: { rev: 1, at: '2026-01-01T00:00:00.000Z' } }],
  ];
  for (const [label, list, st] of DELETES) {
    const r = await both('delete', list, st);
    ok(`${label}: the same plan, jobs and sends`, sameRun(r), why(r));
  }
  const d1 = await both('delete', withCombos(), DELETES[0][2]);
  ok('  the delete marks c1 gone (rev 3) on each job and takes both shares off',
    d1.res && J(d1.res.touched.slice().sort()) === J(['j1', 'j2']) && [...d1.portCopies.values()].every(p => p.invoiceCombosGone.c1.rev === 3
      && !(p.invoices || []).some(l => l.combo && l.combo.id === 'c1')), why(d1));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
