#!/usr/bin/env node
'use strict';
/**
 * Combined invoices: one bill for several jobs (Turf).
 *
 * Run: node scripts/test-invoice-combo.js
 *
 * The office bills several jobs on one invoice — the four Hempfield fields,
 * each a job of its own, go out on one $650,000 bill — and had to key the
 * whole of it onto one field, whose Invoiced, Net Profit and Bonus then took
 * the other fields' billing while theirs read nothing billed. A combined
 * invoice is keyed once and shared out: each job it covers carries its share
 * as an invoice line of its own (p.invoices), with `combo`, the invoice
 * whole, on each share.
 *
 * Checked here, on the code lifted from tracker.html:
 *
 *   - the sharing: by contract to the cent, the shares adding up to the
 *     invoice exactly, a credit shared below zero, a job with no contract
 *     taking nothing, nothing to share by when no job has a contract;
 *   - Save (_invComboSave): a new invoice written as a share on each job; an
 *     invoice keyed on one field split across the fields, keeping its id, and
 *     taken off its job where that job is not ticked — an Invoiced to Date
 *     figure too; a change to the total, the jobs or the way of sharing
 *     written on every share, its revision counted; down to one job, a plain
 *     invoice again, and marked gone; nothing written where a job has gone,
 *     the jobs have not loaded, the invoice was changed or deleted elsewhere
 *     since it was opened, or the invoice being split has gone;
 *   - the saves (_invComboPut): every job changed, sent after any save of it
 *     already out has landed, and the job list's stamp once, after all of
 *     them; a job not saved named in the banner;
 *   - Delete: the invoice off every job, marked gone on each;
 *   - the shares out of step (_invComboState, invComboTag): a share missing,
 *     of another amount, an older copy, on a job no longer covered, carried
 *     twice, a job deleted; a share an older copy put back after the invoice
 *     was deleted, known for a leftover; a name shown as text, never markup;
 *   - the card (_invBlockHTML with Turf's dialog in reach): a share's boxes
 *     locked, its Edit in place of the ✕, what it is a share of under its
 *     note; ⇄ on a plain invoice with an amount; "+ Combined Invoice"; none
 *     of it without edit rights; invSet and invDel leave a share alone;
 *   - Home's Invoiced vs Cost: a combined invoice is one invoice in a row's
 *     count and the totals', on Turf and Paving alike, while each job's share
 *     counts in its amount;
 *   - a phone's daily entry does not save its copy of the job over the
 *     server's, on every page.
 */

const fs   = require('fs');
const path = require('path');

const read = f => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8');

let passed = 0, failed = 0;
function check(label, cond, detail) {
  let ok = false, why;
  try { ok = Boolean(cond()); } catch (e) { why = 'threw: ' + e.message; }
  if (ok) { passed++; console.log('  ✓ ' + label); return; }
  failed++;
  if (why === undefined && detail) { try { why = typeof detail === 'function' ? detail() : detail; } catch (e) { why = 'detail threw: ' + e.message; } }
  console.error('  ✗ ' + label + (why ? '  — ' + why : ''));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const settle = () => new Promise(r => setTimeout(r, 0));

function extractFunction(src, name) {
  const start = src.search(new RegExp(`(?:async )?function ${name}\\(`));
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  for (let j = src.indexOf('{', start); j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`${name} is not closed`);
}
function extractConst(src, name) {
  const m = new RegExp(`const ${name}\\s*=`).exec(src);
  if (!m) throw new Error(`${name} not found`);
  const end = src.slice(m.index).search(/;[ \t]*\r?\n/);
  return src.slice(m.index, m.index + end + 1);
}
const invBlock = src => {
  const a = src.indexOf('/* ── Invoices: what a job billed, and when');
  const b = src.indexOf('function projectCardHTML(p) {');
  if (a < 0 || b < a) throw new Error('invoice block not found');
  return src.slice(a, b);
};
// Turf's combined invoices: from their heading to the Projects tab's draw.
const comboBlock = src => {
  const a = src.indexOf('/* ── Combined invoices: one bill for several jobs');
  const b = src.indexOf('function renderProjectsTab() {', a);
  if (a < 0 || b < a) throw new Error('combined-invoice block not found');
  return src.slice(a, b);
};

/* The page's invoice code and Turf's combined invoices over a stub of what
   they read besides. `env`: perm, the jobs, whether they have loaded, the
   DOM's elements by id, confirm's answer, the jobs whose save fails, the
   saves already out by job. The log keeps every job sent, every stamp, every
   banner, alert and question. */
function load(env = {}) {
  const src = read('tracker.html');
  const code = [invBlock(src), comboBlock(src), extractFunction(src, 'fmt'), extractFunction(src, '_dailySortDate'),
                extractFunction(src, 'escJs'), extractConst(src, '_cbEsc')].join('\n\n');
  const log = { puts: [], stamps: 0, order: [], banners: [], alerts: [], asked: [], refused: [], seq: 0, timersCleared: [] };
  const els = env.els || {};
  let n = 0;
  const box = { projects: env.projects || [], loaded: env.loaded !== false };
  const out = env.out || {};
  const timers = env.timers || {};
  const api = new Function('perm', 'box', 'document', 'uid', 'confirm', 'alert', 'CSS', 'dailyRowCost',
                           '_unloadedSaveRefused', 'window', 'localStorage', '_bidSavesOut', '_saveProjTimers', 'hooks', `
    let projectsList = box.projects;
    let _projectsLoaded = box.loaded;
    let _projSaveSeq = 0;
    const PROJECTS_KEY = 'fct_projects@T';
    const getProj = id => projectsList.find(p => p.id === id);
    const saveProject = id => hooks.saveProject(id);
    const _projBlob = p => { const { dailyRows, _drFullLoaded, ...b } = p; return b; };
    const _bidSaveOut = (id, pr) => hooks.saveOut(id, pr);
    const _putProjectThenRenamedLines = (id, p, opts) => hooks.put(id, p, opts);
    const saveProjectIndex = () => hooks.stamp();
    const _showSaveError = (auth, msg) => hooks.banner(msg);
    ${code}
    return { _invComboShares, _invComboSave, _invComboDelete, _invComboState, _invComboPieces, invComboTag,
             _invComboSiblings, _invComboContract, _invBlockHTML, _invLines, _invTotal, invSet, invDel,
             seq: () => _projSaveSeq, saving: () => _invComboSaving,
             setJobs: list => { projectsList = list; }, setLoaded: v => { _projectsLoaded = v; } };`)(
    env.perm || { canEdit: true }, box,
    { getElementById: id => els[id] || null, activeElement: null, body: {} },
    () => 'new' + (++n),
    m => { log.asked.push(m); return env.confirm === undefined ? true : env.confirm; },
    m => log.alerts.push(m),
    { escape: s => String(s) },
    r => Number(r.cost) || 0,
    what => log.refused.push(what),
    { addEventListener: (type, fn) => { if (type === 'beforeunload') log.unload = fn; } },
    { setItem: () => {} },
    out, timers,
    {
      saveProject: id => log.order.push('saveProject:' + id),
      saveOut: (id, pr) => { const set = out[id] || (out[id] = new Set()); set.add(pr); Promise.resolve(pr).then(() => set.delete(pr)); return pr; },
      put: (id, p, opts) => {
        log.puts.push(String(id)); log.order.push('put:' + id);
        // What was sent, as sent: a copy of the job then.
        log.sent = log.sent || {}; log.sent[id] = JSON.parse(JSON.stringify(p));
        return Promise.resolve(!(env.fails || []).includes(String(id)));
      },
      stamp: () => { log.stamps++; log.order.push('stamp'); },
      banner: m => log.banners.push(m),
    });
  return Object.assign(api, { log, els, out, timers });
}

const jobs4 = () => [
  { id: 'bb', 'project-name': 'Hempfield Baseball', site: 'Hempfield', status: 'In Progress', 'revised-amount': '1000000', invoices: [] },
  { id: 'sb', 'project-name': 'Hempfield Softball', site: ' hempfield ', status: 'Complete', 'contract-amount': '1500000', invoices: [] },
  { id: 'sc', 'project-name': 'Hempfield Soccer', site: 'Hempfield', status: 'Awarded', 'contract-value': '500000' },
  { id: 'fb', 'project-name': 'Hempfield Football', site: 'Hempfield', status: 'Bidding', 'contract-amount': '2000000', invoices: [] },
  { id: 'wh', 'project-name': 'Woodland Hills', site: '', status: 'Complete', 'contract-amount': '900000', invoices: [] },
];
const F = (o = {}) => ({ date: '', number: '', note: '', total: 0, by: 'contract', ...o });

(async () => {
// ── The sharing ─────────────────────────────────────────────────────────────
console.log('\n══════════ sharing by contract, to the cent ══════════');
{
  const I = load();
  check('$650,000 over contracts of $1,000,000 and $1,500,000 is $260,000 and $390,000',
    () => same(I._invComboShares(650000, [1000000, 1500000]), [260000, 390000]), () => JSON.stringify(I._invComboShares(650000, [1000000, 1500000])));
  check('$100 in three equal parts: the cent left over goes to the first, and they add up to $100',
    () => same(I._invComboShares(100, [1, 1, 1]), [33.34, 33.33, 33.33]), () => JSON.stringify(I._invComboShares(100, [1, 1, 1])));
  check('a credit is shared the same way, every part below zero',
    () => same(I._invComboShares(-100, [1, 1, 1]), [-33.34, -33.33, -33.33]), () => JSON.stringify(I._invComboShares(-100, [1, 1, 1])));
  check('a job with no contract takes nothing, and the rest take it all',
    () => same(I._invComboShares(100, [0, 3, 1]), [0, 75, 25]));
  check('a contract below zero counts as none', () => same(I._invComboShares(10, [-5, 1]), [0, 10]));
  check('nothing to share by when no job has a contract', () => I._invComboShares(650000, [0, 0]) === null && I._invComboShares(5, []) === null);
  check('no part is minus zero', () => I._invComboShares(-0.001, [1, 1]).every(v => !Object.is(v, -0)));
  // Every way of rounding, on totals and contracts of every shape: the parts
  // are whole cents, of the total's sign, and add up to it to the cent.
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let bad = '';
  for (let k = 0; k < 3000 && !bad; k++) {
    const total = Math.round((rnd() - 0.2) * 1e8) / 100;
    const ws = Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => (rnd() < 0.15 ? 0 : Math.round(rnd() * 1e9) / 100));
    const parts = I._invComboShares(total, ws);
    if (!ws.some(w => w > 0)) { if (parts !== null) bad = `${total} ${ws}: not null`; continue; }
    const sum = parts.reduce((s, x) => s + Math.round(x * 100), 0);
    if (sum !== Math.round(total * 100)) bad = `${total} over ${ws}: adds up to ${sum / 100}`;
    else if (parts.some(x => Math.abs(Math.round(x * 100) - x * 100) > 1e-6)) bad = `${total} over ${ws}: a part is not whole cents`;
    else if (parts.some((x, i) => ws[i] <= 0 && x !== 0)) bad = `${total} over ${ws}: a job with no contract takes some`;
    else if (parts.some(x => x && Math.sign(x) !== Math.sign(total))) bad = `${total} over ${ws}: a part of the wrong sign`;
    else {
      // Each part is within a cent of its exact share.
      const W = ws.reduce((s, w) => s + (w > 0 ? w : 0), 0);
      const far = parts.findIndex((x, i) => Math.abs(x * 100 - Math.round(total * 100) * (ws[i] > 0 ? ws[i] : 0) / W) > 1 + 1e-6);
      if (far >= 0) bad = `${total} over ${ws}: part ${far} is more than a cent off its share`;
    }
  }
  check('3,000 totals and contracts of every shape: whole cents, the total\'s sign, adding up to it, each within a cent of its share', () => !bad, () => bad);
  check('the jobs on a Site, its own left out, by name, whatever their status; the Site read without case or extra spaces',
    () => { const J = jobs4(); const L = load({ projects: J }); return same(L._invComboSiblings(J[0]).map(p => p.id), ['fb', 'sc', 'sb']) && same(L._invComboSiblings(J[4]), []); });
  check('a job\'s contract: revised, else original, else the card\'s contract value',
    () => { const J = jobs4(); return [J[0], J[1], J[2]].map(load()._invComboContract).join() === '1000000,1500000,500000'; });
}

// ── Save ────────────────────────────────────────────────────────────────────
console.log('\n══════════ Save ══════════');
{
  const J = jobs4();
  const I = load({ projects: J });
  const seq0 = I.seq();
  const res = I._invComboSave({ mode: 'new', projId: 'bb', lineId: '', cid: '', by: 'contract' },
    [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }],
    F({ date: '2026-05-01', number: '1042', note: 'Pay app 3', total: 650000 }));
  const [bb, sb] = J;
  const a = bb.invoices[0], b = sb.invoices[0];
  check('a new combined invoice: a share on each job ticked, of the share it was given',
    () => res.done && bb.invoices.length === 1 && sb.invoices.length === 1 && a.amount === '260000' && b.amount === '390000',
    () => JSON.stringify({ res, bb: bb.invoices, sb: sb.invoices }));
  check('  each with the invoice\'s date, number and note',
    () => [a, b].every(l => l.date === '2026-05-01' && l.number === '1042' && l.note === 'Pay app 3'));
  check('  and the invoice whole on each, the same, each its own copy, at its first revision',
    () => a.combo.id === b.combo.id && a.combo !== b.combo && a.combo.jobs !== b.combo.jobs && same(a.combo, b.combo)
      && a.combo.total === '650000' && a.combo.by === 'contract' && a.combo.rev === 1
      && same(a.combo.jobs, [{ id: 'bb', amount: '260000' }, { id: 'sb', amount: '390000' }]) && /^\d{4}-\d\d-\d\dT/.test(a.combo.at),
    () => JSON.stringify([a.combo, b.combo]));
  check('  Invoiced to Date on each job is its share', () => bb.invoiced === '260000' && sb.invoiced === '390000' && I._invTotal(bb) === 260000);
  check('  the line on the job it was opened from is said, for the focus', () => res.lineId === a.id);
  check('  the reads out are overtaken at once, and both jobs count as saving',
    () => I.seq() > seq0 && I.out.bb && I.out.bb.size === 1 && I.out.sb && I.out.sb.size === 1 && I.saving() === 1);
  await settle(); await settle();
  check('  both jobs sent whole, with their shares, and the job list\'s stamp once, after them',
    () => same(I.log.order, ['put:bb', 'put:sb', 'stamp']) && I.log.sent.bb.invoices[0].amount === '260000' && I.log.sent.sb.invoices[0].amount === '390000',
    () => JSON.stringify(I.log.order));
  check('  and once they have landed, nothing counts as saving', () => I.saving() === 0 && I.out.bb.size === 0 && I.out.sb.size === 0, () => I.saving());
  check('  no banner: every job saved', () => I.log.banners.length === 0);
  check('  the other jobs untouched', () => same(J[3].invoices, []) && !('invoices' in J[2]) && same(J[4].invoices, []));
  const st0 = I._invComboState(a.combo.id);
  check('  and its shares are in step', () => st0 && st0.problems.length === 0 && st0.pieces.length === 2 && !st0.deleted, () => JSON.stringify(st0 && st0.problems));

  // Edit: the total, a job added, the way of sharing.
  const base = { rev: a.combo.rev, at: a.combo.at };
  const ids = [a.id, b.id];
  const res2 = I._invComboSave({ mode: 'edit', projId: 'sb', lineId: b.id, cid: a.combo.id, base, goneBase: null, by: 'hand' },
    [{ id: 'sb', amount: 300000 }, { id: 'bb', amount: 300000 }, { id: 'sc', amount: 100000 }],
    F({ date: '2026-05-02', number: '1042A', total: 700000, by: 'hand' }));
  const sc = J[2];
  check('a change: every share written again, keeping its id, a job added given a share of its own',
    () => res2.done && bb.invoices.length === 1 && sb.invoices.length === 1 && sc.invoices.length === 1
      && bb.invoices[0].id === ids[0] && sb.invoices[0].id === ids[1]
      && bb.invoices[0].amount === '300000' && sb.invoices[0].amount === '300000' && sc.invoices[0].amount === '100000',
    () => JSON.stringify([bb.invoices, sb.invoices, sc.invoices]));
  check('  with the new date, number and note, by hand, at its next revision, the jobs in the order shown',
    () => [bb, sb, sc].every(p => p.invoices[0].date === '2026-05-02' && p.invoices[0].number === '1042A' && p.invoices[0].note === ''
      && p.invoices[0].combo.by === 'hand' && p.invoices[0].combo.total === '700000' && p.invoices[0].combo.rev === 2)
      && same(sb.invoices[0].combo.jobs.map(j => j.id), ['sb', 'bb', 'sc']));
  check('  a job keyed in with no invoices yet gets its list', () => Array.isArray(sc.invoices) && sc.invoiced === '100000');
  check('  the line on the job it was opened from is said', () => res2.lineId === sb.invoices[0].id);
  await settle(); await settle();

  // Changed elsewhere since it was opened: nothing written.
  const before = JSON.stringify(J);
  I.log.order.length = 0;
  const res3 = I._invComboSave({ mode: 'edit', projId: 'bb', lineId: ids[0], cid: a.combo.id, base, goneBase: null, by: 'contract' },
    [{ id: 'bb', amount: 1 }], F({ total: 1 }));
  check('changed on another computer since it was opened: nothing written, and it is shown again as it now stands',
    () => res3.again && res3.again.projId === 'bb' && res3.again.lineId === ids[0] && JSON.stringify(J) === before
      && I.log.order.length === 0 && /changed on another computer/.test(I.log.alerts.slice(-1)[0] || ''),
    () => JSON.stringify(res3));

  // Down to one job: that job's invoice alone again, marked gone.
  const cid = sb.invoices[0].combo.id;
  const base2 = { rev: sb.invoices[0].combo.rev, at: sb.invoices[0].combo.at };
  const res4 = I._invComboSave({ mode: 'edit', projId: 'sb', lineId: ids[1], cid, base: base2, goneBase: null, by: 'hand' },
    [{ id: 'sb', amount: 700000 }], F({ date: '2026-05-02', number: '1042A', total: 700000, by: 'hand' }));
  check('down to one job: a plain invoice on it, keeping its id, the others\' shares gone',
    () => res4.done && sb.invoices.length === 1 && sb.invoices[0].id === ids[1] && !('combo' in sb.invoices[0])
      && sb.invoices[0].amount === '700000' && bb.invoices.length === 0 && sc.invoices.length === 0
      && bb.invoiced === '' && sc.invoiced === '' && sb.invoiced === '700000',
    () => JSON.stringify([bb.invoices, sb.invoices, sc.invoices]));
  check('  marked gone on every job that carried a share, as of its next revision',
    () => [bb, sb, sc].every(p => p.invoiceCombosGone && p.invoiceCombosGone[cid] && p.invoiceCombosGone[cid].rev === 3),
    () => JSON.stringify([bb, sb, sc].map(p => p.invoiceCombosGone)));
  await settle(); await settle();
  check('  every job changed sent, and one stamp after', () => same(I.log.order.slice().sort(), ['put:bb', 'put:sb', 'put:sc', 'stamp']) && I.log.order[3] === 'stamp',
    () => JSON.stringify(I.log.order));
  // An older copy of Baseball, saved since by another page, puts its share back.
  bb.invoices = [JSON.parse(JSON.stringify({ ...a, combo: { ...a.combo } }))];
  const left = I._invComboState(cid);
  check('a share an older copy puts back after the invoice became one job\'s: known for a leftover, not a share lost',
    () => left && left.deleted && /deleted, or made one job's invoice again/.test(left.problems[0] || ''), () => JSON.stringify(left));
  check('  and its row says so', () => /Left over from a deleted combined invoice/.test(I.invComboTag(bb, bb.invoices[0])));
}
{
  // An invoice keyed on one field, split across the fields.
  const J = jobs4();
  const [bb, sb] = J;
  bb.invoices = [{ id: 'L1', date: '2026-04-15', amount: '650000', number: '77', note: 'all fields' }, { id: 'L2', date: '2026-01-02', amount: '5000', number: '', note: '' }];
  const I = load({ projects: J });
  const res = I._invComboSave({ mode: 'split', projId: 'bb', lineId: 'L1', cid: '', by: 'contract' },
    [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }], F({ date: '2026-04-15', number: '77', note: 'all fields', total: 650000 }));
  check('an invoice keyed on one field, split: it stays on its job as that job\'s share, keeping its id',
    () => res.done && res.lineId === 'L1' && bb.invoices.length === 2 && bb.invoices[0].id === 'L1' && bb.invoices[0].amount === '260000'
      && bb.invoices[0].combo && bb.invoices[1].id === 'L2' && !bb.invoices[1].combo,
    () => JSON.stringify(bb.invoices));
  check('  and the other field has its share', () => sb.invoices.length === 1 && sb.invoices[0].amount === '390000' && sb.invoices[0].combo.id === bb.invoices[0].combo.id);
  check('  Invoiced to Date: the job\'s other invoice still counts with its share', () => bb.invoiced === '265000' && sb.invoiced === '390000');
}
{
  // Split onto other fields, the job it was keyed on not ticked: it leaves.
  const J = jobs4();
  const [bb, sb, sc] = J;
  bb.invoices = [{ id: 'L1', date: '2026-04-15', amount: '650000', number: '77', note: '' }];
  const I = load({ projects: J });
  const res = I._invComboSave({ mode: 'split', projId: 'bb', lineId: 'L1', cid: '', by: 'contract' },
    [{ id: 'sb', amount: 487500 }, { id: 'sc', amount: 162500 }], F({ date: '2026-04-15', number: '77', total: 650000 }));
  check('split onto other fields, the field it was keyed on not ticked: it leaves that field, which billed none of it',
    () => res.done && bb.invoices.length === 0 && bb.invoiced === '' && sb.invoices[0].amount === '487500' && sc.invoices[0].amount === '162500',
    () => JSON.stringify(J.map(p => p.invoices)));
  check('  and the money billed is the invoice, no more', () => J.reduce((s, p) => s + I._invTotal(p), 0) === 650000);
  await settle(); await settle();
  check('  that field sent too', () => I.log.puts.includes('bb') && I.log.puts.includes('sb') && I.log.puts.includes('sc'));
}
{
  // A job keyed in before invoices had lines: its Invoiced to Date figure.
  const J = jobs4();
  const [bb, sb] = J;
  delete bb.invoices;
  bb.invoiced = '650000';
  const I = load({ projects: J });
  const res = I._invComboSave({ mode: 'split', projId: 'bb', lineId: 'invoiced-to-date', cid: '', by: 'contract' },
    [{ id: 'bb', amount: 260000 }, { id: 'sb', amount: 390000 }], F({ total: 650000 }));
  check('an Invoiced to Date figure split: written out as a line, which becomes the job\'s share',
    () => res.done && Array.isArray(bb.invoices) && bb.invoices.length === 1 && bb.invoices[0].id === 'invoiced-to-date'
      && bb.invoices[0].amount === '260000' && !('legacy' in bb.invoices[0]) && bb.invoiced === '260000' && sb.invoiced === '390000',
    () => JSON.stringify(bb));
  const J2 = jobs4();
  delete J2[0].invoices;
  J2[0].invoiced = '650000';
  const I2 = load({ projects: J2 });
  I2._invComboSave({ mode: 'split', projId: 'bb', lineId: 'invoiced-to-date', cid: '', by: 'hand' },
    [{ id: 'sb', amount: 650000 }], F({ total: 650000, by: 'hand' }));
  check('  and onto another field alone, its job not ticked: the figure leaves its job, and is not counted twice',
    () => same(J2[0].invoices, []) && J2[0].invoiced === '' && J2[1].invoiced === '650000' && !J2[1].invoices[0].combo
      && J2.reduce((s, p) => s + I2._invTotal(p), 0) === 650000,
    () => JSON.stringify([J2[0], J2[1].invoices]));
}
{
  // What stands in the way.
  const J = jobs4();
  J[0].invoices = [{ id: 'L1', date: '', amount: '100', number: '', note: '' }];
  const I = load({ projects: J });
  const before = JSON.stringify(J);
  const r1 = I._invComboSave({ mode: 'new', projId: 'bb', lineId: '', cid: '', by: 'contract' },
    [{ id: 'bb', amount: 50 }, { id: 'zz', amount: 50 }], F({ total: 100 }));
  check('a job ticked that has been deleted since: nothing written, and it is named',
    () => same(r1.gone, ['zz']) && JSON.stringify(J) === before && I.saving() === 0 && I.log.alerts.length === 1, () => JSON.stringify(r1));
  I.setLoaded(false);
  const r2 = I._invComboSave({ mode: 'new', projId: 'bb', lineId: '', cid: '', by: 'contract' },
    [{ id: 'bb', amount: 50 }, { id: 'sb', amount: 50 }], F({ total: 100 }));
  check('the jobs not loaded from the server: nothing written, and the page says why',
    () => r2.stop && JSON.stringify(J) === before && I.saving() === 0 && same(I.log.refused, ['jobs']), () => JSON.stringify(r2));
  I.setLoaded(true);
  const r3 = I._invComboSave({ mode: 'split', projId: 'bb', lineId: 'GONE', cid: '', by: 'contract' },
    [{ id: 'bb', amount: 50 }, { id: 'sb', amount: 50 }], F({ total: 100 }));
  check('the invoice being split has gone since: nothing written', () => r3.done && JSON.stringify(J) === before && I.saving() === 0);
  const ro = load({ projects: J, perm: { canEdit: false } });
  const r4 = ro._invComboSave({ mode: 'new', projId: 'bb', lineId: '', cid: '', by: 'contract' },
    [{ id: 'bb', amount: 50 }, { id: 'sb', amount: 50 }], F({ total: 100 }));
  check('without edit rights: nothing written', () => r4.stop && JSON.stringify(J) === before && ro.saving() === 0);
  await settle();
  check('  and nothing sent for any of them', () => I.log.puts.length === 0 && ro.log.puts.length === 0);
}

// ── The saves ───────────────────────────────────────────────────────────────
console.log('\n══════════ the saves ══════════');
{
  // A save of Softball already out, and one waiting out its pause.
  const J = jobs4();
  let land;
  const earlier = new Promise(r => { land = r; });
  const out = { sb: new Set([earlier]) };
  let cleared = false;
  const timers = { bb: setTimeout(() => { cleared = 'fired'; }, 50) };
  const I = load({ projects: J, out, timers });
  I._invComboSave({ mode: 'new', projId: 'bb', lineId: '', cid: '', by: 'contract' },
    [{ id: 'bb', amount: 1 }, { id: 'sb', amount: 1 }], F({ total: 2, by: 'hand' }));
  await settle(); await settle();
  check('a save of a job already out: nothing is sent until it has landed — sent beside it, the older one could land last',
    () => I.log.puts.length === 0 && I.log.stamps === 0 && I.saving() === 1, () => JSON.stringify(I.log.order));
  check('  a job\'s save waiting out its pause goes with this one, not after it', () => !('bb' in timers));
  land();
  await settle(); await settle(); await settle();
  check('  once it has, every job is sent, then the stamp', () => same(I.log.order, ['put:bb', 'put:sb', 'stamp']), () => JSON.stringify(I.log.order));
  await new Promise(r => setTimeout(r, 70));
  check('  and the paused save never fires on its own', () => cleared === false);
}
{
  const J = jobs4();
  const I = load({ projects: J, fails: ['sb'] });
  I._invComboSave({ mode: 'new', projId: 'bb', lineId: '', cid: '', by: 'contract' },
    [{ id: 'bb', amount: 1 }, { id: 'sb', amount: 1 }], F({ total: 2, by: 'hand' }));
  await settle(); await settle(); await settle();
  check('a job whose save fails is named, and the way back said', () => I.log.banners.length === 1
    && /did not save on Hempfield Softball, so its shares are out of step\. Open it from one of its jobs and Save it again\./.test(I.log.banners[0]),
    () => JSON.stringify(I.log.banners));
  check('  the stamp still goes, once', () => I.log.stamps === 1);
  check('  leaving the page while a combined save is out is asked about; not after', () => {
    const e1 = { preventDefault() { this.asked = true; } };
    I.log.unload(e1);
    return !e1.asked;
  });
}
{
  const J = jobs4();
  let land;
  const out = { bb: new Set([new Promise(r => { land = r; })]) };
  const I = load({ projects: J, out });
  I._invComboSave({ mode: 'new', projId: 'bb', lineId: '', cid: '', by: 'contract' },
    [{ id: 'bb', amount: 1 }, { id: 'sb', amount: 1 }], F({ total: 2, by: 'hand' }));
  const e = { preventDefault() { this.asked = true; } };
  I.log.unload(e);
  check('leaving the page with a combined save still out: asked first', () => e.asked === true);
  land();
  await settle(); await settle(); await settle();
}

// ── Delete ──────────────────────────────────────────────────────────────────
console.log('\n══════════ Delete ══════════');
{
  const J = jobs4();
  const I = load({ projects: J });
  I._invComboSave({ mode: 'new', projId: 'bb', lineId: '', cid: '', by: 'hand' },
    [{ id: 'bb', amount: 200 }, { id: 'sb', amount: 300 }, { id: 'fb', amount: 500 }], F({ date: '2026-02-03', number: 'X9', total: 1000, by: 'hand' }));
  J[0].invoices.push({ id: 'keep', date: '', amount: '5', number: '', note: '' });
  const cid = J[0].invoices[0].combo.id;
  const share = JSON.parse(JSON.stringify(J[1].invoices[0]));
  await settle(); await settle();
  I.log.order.length = 0;
  const no = load({ projects: J, confirm: false });
  check('Delete asks first, naming the invoice, its amount, its date and how many jobs; No leaves it',
    () => !no._invComboDelete({ cid }) && /invoice X9 for \$1,000\.00 dated 02\/03\/2026 from all 3 jobs/.test(no.log.asked[0] || '')
      && J[0].invoices.length === 2, () => JSON.stringify(no.log.asked));
  check('Yes: the invoice off every job, the job\'s other invoices left',
    () => I._invComboDelete({ cid }) && same(J[0].invoices.map(l => l.id), ['keep']) && same(J[1].invoices, []) && same(J[3].invoices, [])
      && J[0].invoiced === '5' && J[1].invoiced === '');
  check('  marked gone on each, past its revision', () => [J[0], J[1], J[3]].every(p => p.invoiceCombosGone[cid].rev === 2));
  await settle(); await settle();
  check('  every job sent, then the stamp', () => same(I.log.order.slice(0, 3).sort(), ['put:bb', 'put:fb', 'put:sb']) && I.log.order[3] === 'stamp',
    () => JSON.stringify(I.log.order));
  // An older copy of Softball, saved since by a page that held it, puts its
  // share back.
  J[1].invoices = [share];
  const st = I._invComboState(cid);
  check('a share of a deleted invoice put back by an older copy: known for a leftover, not a share lost',
    () => st.deleted && st.problems.length === 1, () => JSON.stringify(st));
  check('  its row says to take it off, not to share it out again', () => /Left over from a deleted combined invoice/.test(I.invComboTag(J[1], share)));
  // Saved again from the dialog over the leftover: put back, past the mark.
  const res = I._invComboSave({ mode: 'edit', projId: 'sb', lineId: share.id, cid, base: { rev: share.combo.rev, at: share.combo.at },
    goneBase: { ...J[0].invoiceCombosGone[cid] }, by: 'hand' },
    [{ id: 'bb', amount: 200 }, { id: 'sb', amount: 300 }, { id: 'fb', amount: 500 }], F({ date: '2026-02-03', number: 'X9', total: 1000, by: 'hand' }));
  check('  or, saved from its dialog, the invoice is put back on every job, past the mark',
    () => res.done && !I._invComboState(cid).deleted && I._invComboState(cid).problems.length === 0 && J[1].invoices[0].combo.rev === 3,
    () => JSON.stringify(I._invComboState(cid)));
  // Deleted on another computer while the dialog was open over it.
  const opened = { rev: J[1].invoices[0].combo.rev, at: J[1].invoices[0].combo.at };
  J.forEach(p => { if (Array.isArray(p.invoices)) p.invoices = p.invoices.filter(l => !(l.combo && l.combo.id === cid)); });
  J[0].invoiceCombosGone[cid] = { rev: 4, at: '2099-01-01T00:00:00.000Z' };
  J[0].invoices.push(JSON.parse(JSON.stringify({ ...share, id: 'old', combo: { ...share.combo, rev: 3, at: opened.at } })));
  const before = JSON.stringify(J);
  const r2 = I._invComboSave({ mode: 'edit', projId: 'sb', lineId: share.id, cid, base: opened, goneBase: null, by: 'hand' },
    [{ id: 'bb', amount: 1 }], F({ total: 1, by: 'hand' }));
  check('  deleted on another computer while it was open: nothing written', () => r2.done && JSON.stringify(J) === before
    && /deleted on another computer since it was opened/.test(I.log.alerts.slice(-1)[0] || ''), () => JSON.stringify(r2));
  await settle(); await settle();
}

// ── Out of step ─────────────────────────────────────────────────────────────
console.log('\n══════════ shares out of step ══════════');
{
  const fresh = () => {
    const J = jobs4();
    const I = load({ projects: J });
    I._invComboSave({ mode: 'new', projId: 'bb', lineId: '', cid: '', by: 'contract' },
      [{ id: 'bb', amount: 400 }, { id: 'sb', amount: 600 }], F({ date: '2026-03-01', number: '5', total: 1000 }));
    return { J, I, cid: J[0].invoices[0].combo.id };
  };
  {
    const { J, I } = fresh();
    const tag = I.invComboTag(J[0], J[0].invoices[0]);
    check('in step: the share says what it is a share of', () => /Share of invoice 5, \$1,000\.00 over 2 jobs/.test(tag) && !/bad/.test(tag), () => tag);
    check('  and its title names each job\'s share', () => /Hempfield Baseball \$400\.00 · Hempfield Softball \$600\.00/.test(tag), () => tag);
  }
  {
    const { J, I, cid } = fresh();
    J[1].invoices = [];   // a colleague's older copy of Softball saved over it
    const s = I._invComboState(cid);
    check('a share missing: out of step, the job named', () => s.problems.some(p => /Hempfield Softball has no share/.test(p)) && !s.deleted, () => JSON.stringify(s.problems));
    check('  and the row says so', () => /Out of step/.test(I.invComboTag(J[0], J[0].invoices[0])));
  }
  {
    const { J, I, cid } = fresh();
    J[1].invoices[0].amount = '650';
    const s = I._invComboState(cid);
    check('a share of another amount: out of step', () => s.problems.some(p => /Softball's share is \$650\.00, not \$600\.00/.test(p)), () => JSON.stringify(s.problems));
  }
  {
    const { J, I, cid } = fresh();
    // An older copy: written before the last change, the number since changed.
    J[1].invoices[0].combo.rev = 0;
    J[1].invoices[0].number = '4';
    const s = I._invComboState(cid);
    check('an older copy of a share: out of step, and the newest copy is the one read',
      () => s.problems.some(p => /Softball's share is an older copy/.test(p)) && s.line === J[0].invoices[0], () => JSON.stringify(s.problems));
  }
  {
    const { J, I, cid } = fresh();
    J[3].invoices = [{ ...J[0].invoices[0], id: 'old', combo: { ...J[0].invoices[0].combo, rev: 0 } }];
    const s = I._invComboState(cid);
    check('a share left on a job no longer covered: out of step', () => s.problems.some(p => /Football still carries a share/.test(p)), () => JSON.stringify(s.problems));
  }
  {
    const { J, I, cid } = fresh();
    J[0].invoices.push({ ...J[0].invoices[0], id: 'dup' });
    const s = I._invComboState(cid);
    check('a job carrying two shares: out of step', () => s.problems.some(p => /Baseball carries 2 shares/.test(p)), () => JSON.stringify(s.problems));
  }
  {
    const { J, I, cid } = fresh();
    I.setJobs(J.filter(p => p.id !== 'sb'));
    const s = I._invComboState(cid);
    check('a job it covers deleted: out of step', () => s.problems.some(p => /no longer in the job list/.test(p)), () => JSON.stringify(s.problems));
  }
  {
    const { J, I, cid } = fresh();
    // Save from the dialog writes them all again: back in step.
    J[1].invoices[0].amount = '650';
    const now = I._invComboState(cid).combo;
    I._invComboSave({ mode: 'edit', projId: 'bb', lineId: J[0].invoices[0].id, cid, base: { rev: now.rev, at: now.at }, goneBase: null, by: 'contract' },
      [{ id: 'bb', amount: 400 }, { id: 'sb', amount: 600 }], F({ date: '2026-03-01', number: '5', total: 1000 }));
    check('Save writes every share again: back in step', () => I._invComboState(cid).problems.length === 0 && J[1].invoices[0].amount === '600');
  }
  {
    const evil = '"><img src=x onerror=alert(1)>';
    const J = jobs4();
    J[1]['project-name'] = evil;
    const I = load({ projects: J });
    I._invComboSave({ mode: 'new', projId: 'bb', lineId: '', cid: '', by: 'hand' },
      [{ id: 'bb', amount: 1 }, { id: 'sb', amount: 1 }], F({ number: evil, total: 2, by: 'hand' }));
    const tag = I.invComboTag(J[0], J[0].invoices[0]);
    check('a name or a number is shown as text, never markup', () => !tag.includes('<img') && tag.includes('&lt;img'), () => tag);
  }
}

// ── The card ────────────────────────────────────────────────────────────────
console.log('\n══════════ the card ══════════');
{
  const J = jobs4();
  const I = load({ projects: J });
  J[4].invoices = [{ id: 'P1', date: '2026-01-05', amount: '1200', number: '', note: '' }, { id: 'P0', date: '', amount: '', number: '', note: '' }];
  I._invComboSave({ mode: 'new', projId: 'bb', lineId: '', cid: '', by: 'contract' },
    [{ id: 'bb', amount: 400 }, { id: 'sb', amount: 600 }], F({ date: '2026-03-01', number: '5', note: 'n', total: 1000 }));
  const share = J[0].invoices[0];
  // The page's own functions, with Turf's dialog in reach, as on the page.
  const html = I._invBlockHTML(J[0]);
  const row = (html.match(/<tr data-inv="[^"]*" class="inv-combo">[\s\S]*?<\/tr>/) || [''])[0];
  check('a share\'s row: every box locked, no ✕, Edit in its place, what it is a share of under its note',
    () => row && (row.match(/<input /g) || []).length === 4 && (row.match(/ disabled>/g) || []).length === 4
      && !row.includes('invSet(') && !row.includes('invDel(') && row.includes(`invComboEdit('bb','${share.id}')`) && row.includes('inv-combo-tag'),
    () => row || html);
  const plain = I._invBlockHTML(J[4]);
  check('a plain invoice: its ✕ and ⇄ — one just added, its amount still to come, too: ⇄ is there before the list is drawn again',
    () => plain.includes(`invComboSplit('wh','P1')`) && plain.includes(`invDel('wh','P1')`) && plain.includes(`invComboSplit('wh','P0')`) && plain.includes(`invDel('wh','P0')`),
    () => plain);
  check('  and "+ Combined Invoice" beside "+ Add Invoice"', () => plain.includes(`invComboNew('wh')`) && plain.includes(`invAdd('wh')`));
  const ro = load({ projects: J, perm: { canEdit: false } });
  const roHtml = ro._invBlockHTML(J[0]) + ro._invBlockHTML(J[4]);
  check('without edit rights: no Edit, no ⇄, no "+ Combined Invoice", every box disabled — the share still says what it is',
    () => !roHtml.includes('invComboEdit(') && !roHtml.includes('invComboSplit(') && !roHtml.includes('invComboNew(')
      && (roHtml.match(/<input /g) || []).length === (roHtml.match(/ disabled>/g) || []).length && roHtml.includes('inv-combo-tag'),
    () => roHtml);
  // invSet and invDel, from a row drawn before the line became a share.
  const els = { 'inv-block-bb': { innerHTML: '' }, 'inv-total-bb': { value: '' }, 'inv-years-bb': { innerHTML: '' } };
  const I2 = load({ projects: J, els });
  const was = JSON.stringify(J[0]);
  I2.invSet('bb', share.id, 'amount', '1', null);
  I2.invSet('bb', share.id, 'date', '2026-12-31', null);
  I2.invDel('bb', share.id);
  check('invSet and invDel leave a share alone, and draw the list as it stands', () => JSON.stringify(J[0]) === was
    && !I2.log.order.some(x => x.startsWith('saveProject')) && I2.log.asked.length === 0
    && els['inv-block-bb'].innerHTML.includes('inv-combo-tag'), () => JSON.stringify(I2.log));
  await settle(); await settle();
}

// ── Home: one invoice, however many jobs share it ───────────────────────────
console.log('\n══════════ Home: Invoiced vs Cost ══════════');
const HOME_FNS = ['projIsDone', '_homeStageOf', '_homePeriodMonths', '_homeMonthDate', '_homeMonthOf', '_homePeriodRow', '_homeInvoiceView'];
for (const file of ['tracker.html', 'paving.html']) {
  console.log(`\n[${file}]`);
  const src = read(file);
  const helpers = src.slice(src.indexOf('/* ── Invoices: what a job billed, and when'), src.indexOf('function _invTotalText('));
  const code = [helpers, extractConst(src, 'HOME_OWN_DATES'), ...HOME_FNS.map(n => extractFunction(src, n))].join('\n\n');
  const H = new Function('fmt', `${code}\n return { view: _homeInvoiceView };`)(n => Number(n).toFixed(2));
  const combo = (id, total, jobs) => ({ id, rev: 1, total: String(total), by: 'contract', jobs, at: '2026-03-02T00:00:00.000Z' });
  const C = combo('c1', 1000, [{ id: 'a', amount: '400' }, { id: 'b', amount: '350' }, { id: 'c', amount: '250' }]);
  const U = combo('u1', 90, [{ id: 'a', amount: '30' }, { id: 'b', amount: '60' }]);
  const P = [
    { id: 'a', 'project-name': 'A', status: 'Complete', invoices: [{ id: 'x1', date: '2026-03-01', amount: '400', combo: C },
      { id: 'x2', date: '2026-03-09', amount: '75' }, { id: 'x3', date: '', amount: '30', combo: U }] },
    { id: 'b', 'project-name': 'B', status: 'In Progress', invoices: [{ id: 'y1', date: '2026-03-01', amount: '350', combo: C },
      { id: 'y2', date: '', amount: '60', combo: U }] },
    { id: 'c', 'project-name': 'C', status: 'Awarded', invoices: [{ id: 'z1', date: '2026-03-01', amount: '250', combo: C }] },
  ];
  const all = H.view(P, { year: '', part: '' });
  check('every year: a combined invoice over three jobs and one of A\'s own are two invoices in 2026 on three jobs, its whole amount counted',
    () => all.rows['2026'].invoices === 2 && all.rows['2026'].jobs === 3 && all.rows['2026'].amount === 1075, () => JSON.stringify(all.rows['2026']));
  check('  and with the undated combined invoice, three invoices in all',
    () => all.totals.invoices === 3 && all.totals.jobs === 3 && all.totals.amount === 1165, () => JSON.stringify(all.totals));
  check('  each job\'s own line counts its share as an invoice of its, and says what it counted',
    () => same(all.rows['2026'].list.map(j => [j.id, j.amount, j.invoices, j.keys]),
      [['a', 475, 2, ['c:c1', 'l:a:1']], ['b', 350, 1, ['c:c1']], ['c', 250, 1, ['c:c1']]]),
    () => JSON.stringify(all.rows['2026'].list));
  check('  an undated combined invoice is one invoice in the No date row',
    () => all.rows[''] && all.rows[''].invoices === 1 && all.rows[''].amount === 90 && all.rows[''].jobs === 2, () => JSON.stringify(all.rows['']));
  const y26 = H.view(P, { year: '2026', part: '' });
  check('2026: one combined invoice and one of A\'s own in March, two invoices; the undated one is left out, once',
    () => y26.totals.invoices === 2 && y26.rows['2026-03'] && y26.rows['2026-03'].invoices === 2 && y26.noDateOut.invoices === 1
      && y26.noDateOut.amount === 90 && y26.noDateOut.jobs.length === 2, () => JSON.stringify({ t: y26.totals, n: y26.noDateOut }));
  const plainOnly = H.view([{ id: 'p', 'project-name': 'P', status: 'Complete', invoices: [{ id: 'q', date: '2026-01-01', amount: '5' }, { id: 'q', date: '2026-01-02', amount: '6' }] }], { year: '', part: '' });
  check('  (control) invoices of a job\'s own count one each, as before — two with the same id too', () => plainOnly.totals.invoices === 2 && plainOnly.rows['2026'].invoices === 2);
  // The breakdown's foot counts each invoice once: what renderHomeTab does
  // with a row's records, run on the records here.
  const src2 = src.slice(src.indexOf('  const ivJobs = yr => {'), src.indexOf('  const invTipHTML = (yr, field, full) => {'));
  check('  the breakdown gathers each job\'s keys, and its foot counts distinct ones',
    () => /r\.keys\.push\(\.\.\.\(j\.keys \|\| \[\]\)\)/.test(src2) && src.includes(": k === 'diff' ? signed(sum('diff')) : new Set(list.flatMap(j => j.keys || [])).size);"));
}

// ── A phone's daily entry ───────────────────────────────────────────────────
console.log('\n══════════ a phone\'s daily entry ══════════');
for (const file of ['tracker.html', 'paving.html', 'kiewit-pinetree.html']) {
  const fn = extractFunction(read(file), 'submitMobileEntry');
  check(`${file}: the entry does not save the phone's copy of the job over the server's; the job list's stamp still moves`,
    () => !/saveProject\(/.test(fn) && /if \(_projectsLoaded\) saveProjectIndex\(\);/.test(fn), () => (fn.match(/.*saveProject.*/g) || []).join(' | '));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
