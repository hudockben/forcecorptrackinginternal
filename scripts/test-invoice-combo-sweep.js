#!/usr/bin/env node
'use strict';
/**
 * Combined invoices under stale copies and lost writes: every user path, then
 * the worst a colleague's page or the network can do to it.
 *
 * Run: node scripts/test-invoice-combo-sweep.js
 *
 * Job saves are whole-job PUTs: a colleague's page holding an older copy of a
 * job saves it whole, over a combined invoice's share or the lump it was split
 * from. A combined invoice's writes go job by job, and one can fail, or land
 * with its answer lost. What the page then shows — a share out of step, a
 * leftover of a deleted invoice, a lump back whole, a share whose other jobs
 * are all gone — must, followed as it says, bring the books back to what the
 * office meant. This runs, over the page's own code (the harness of
 * scripts/test-invoice-combo.js):
 *
 *   - every path below — a combined invoice made new or split from a lump
 *     (its job ticked or not), then edited, deleted, re-shared after a job it
 *     covers is deleted on another computer, kept on the one job left, and
 *     deleted after that, or before or after the jobs it was on — then, for
 *     each job and each earlier state of it, that older copy saved whole; then
 *     the page's flags followed as they say, until none is left;
 *   - each path again with its last step's writes failing twice on any set of
 *     the jobs, and again with them landing and their answers lost, the jobs
 *     not read again: nothing written but as a whole, the dialog saying so;
 *     or flagged, and the flags followed;
 *   - each path again with a colleague's invoice saved on a job just after
 *     the last step has read the jobs — and again in a retry's pause: kept on
 *     every job the step only takes lines off or leaves alone. A job given a
 *     share is written from that read, as any save is written from its read;
 *   - each path again with the connection lost for a moment in its last step
 *     — its reads failing from just after the first until the pause before a
 *     try again, or each of its writes failing once: tried again a little
 *     later, it lands whole, nothing flagged.
 *
 * A share whose other jobs are all gone is asked about — kept on its job, or
 * deleted: the page cannot tell an invoice whose jobs were deleted from one
 * deleted whose mark went with them. The office knows which it meant: that is
 * the answer followed, and such cases are counted.
 *
 * Checked: no flag, followed, ends billed other than meant; no lost write
 * leaves the books wrong with nothing flagged. The one way they can be wrong
 * with nothing flagged is a copy of a job saved from before the invoice
 * existed, which wipes it as it wipes any invoice keyed since (whole-job
 * saves, as before): only that is let through, and counted.
 */

const H = require('./test-invoice-combo.js');
const { load, makeServer, jobs4, F, NEW, billed, editOf, reread, clone } = H;

let passed = 0, failed = 0;
function check(label, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.error('  ✗ ' + label + (detail ? '  — ' + detail : '')); }
}

const T0 = 650000;
const FFt = t => F({ date: '2026-04-15', number: '77', note: 'n', total: t });
const lumpOn = jobs => { jobs[0].invoices = [{ id: 'L1', date: '2026-04-15', amount: String(T0), number: '77', note: 'n' }]; return jobs; };
const SPLIT = { mode: 'split', projId: 'bb', lineId: 'L1', cid: '', base: null, goneBase: null, by: 'contract',
                src: { amount: String(T0), date: '2026-04-15', number: '77', note: 'n' } };
const CON = { bb: 1000000, sb: 1500000, sc: 500000, fb: 2000000 };
const share = (I, t, ids) => { const s = I._invComboShares(t, ids.map(id => CON[id])); return ids.map((id, i) => ({ id, amount: s[i] })); };
const snap = S => clone(S.blobs);
const firstShareOn = (I, pid) => { const p = I.jobs().find(x => x.id === pid); const l = p && (p.invoices || []).find(x => x.combo); return l && l.id; };
const firstShare = (I, cid) => { for (const p of I.jobs()) for (const l of (p.invoices || [])) if (l.combo && l.combo.id === cid) return [p.id, l.id]; return null; };

// The dialog opened from a share, as _invComboOpenSaved fills it.
const openFrom = (I, pid, lid) => {
  const st = editOf(I, pid, lid);
  const c = I._invComboState(st.cid).combo;
  const held = id => I.jobs().some(p => p.id === id);
  st.missing = (c.jobs || []).filter(j => !held(j.id)).map(j => ({ id: j.id, amount: j.amount }));
  st.covered = (c.jobs || []).filter(j => held(j.id)).map(j => ({ id: j.id, amount: j.amount }));
  st.covers = (c.jobs || []).map(j => String(j.id));
  st.total = Number(c.total);
  return st;
};

// The flags on the page's cards: [{ job, line, kind }].
function flags(I) {
  const out = [];
  I.jobs().forEach(p => I._invLines(p).forEach(l => {
    const t = I.invComboTag(p, l);
    if (!/inv-combo-tag bad/.test(t)) return;
    const kind = /Left over[^<]*Edit to take it off/.test(t) ? 'share-leftover' : /Left over[^<]*takes it off/.test(t) ? 'plain-leftover'
      : /Out of step/.test(t) ? 'share-outofstep' : /back here whole/.test(t) ? 'plain-backwhole'
      : /Its other jobs are gone/.test(t) ? 'share-alone' : 'other:' + t.slice(0, 80);
    out.push({ job: p.id, line: l.id, kind });
  }));
  return out;
}

// One flag followed as the page says: a leftover share, Edit then Delete; a
// leftover lump, ✕ (the line off the page's copy, the job saved whole); out of
// step or back whole, Edit then Save — shared again among the jobs it covers
// that are left, or all of it on the one job left; a share whose other jobs
// are gone, kept or deleted, as the office meant (`meant`).
const asked = [];
async function follow(I, S, f, meant) {
  if (f.kind === 'share-leftover') return I._invComboDelete(editOf(I, f.job, f.line));
  if (f.kind === 'share-alone') {
    asked.push(f.job);
    if (meant === 0) return I._invComboDelete(editOf(I, f.job, f.line));
    const st = openFrom(I, f.job, f.line);
    return I._invComboSave(st, [{ id: f.job, amount: st.total }], FFt(st.total));
  }
  if (f.kind === 'plain-leftover') {
    const p = I.jobs().find(x => x.id === f.job);
    const own = Array.isArray(p.invoices) ? p.invoices : I._invLines(p).map(({ legacy, ...l }) => l);
    p.invoices = own.filter(l => l.id !== f.line);
    const t = p.invoices.reduce((s, l) => s + (parseFloat(l.amount) || 0), 0);
    p.invoiced = t ? String(t) : '';
    S.blobs[f.job] = clone(p);
    return { done: true };
  }
  let st;
  if (f.kind === 'share-outofstep') st = openFrom(I, f.job, f.line);
  else if (f.kind === 'plain-backwhole') {
    const p = I.jobs().find(x => x.id === f.job);
    const at = firstShare(I, I._invComboFromOf(p, I._invLines(p).find(l => l.id === f.line)));
    if (!at) return { stop: 'no-share-to-open' };
    st = openFrom(I, at[0], at[1]);
  } else return { stop: 'unknown flag ' + f.kind };
  const left = st.covered.map(j => j.id);
  let parts;
  if (st.missing.length && left.length === 1) parts = [{ id: left[0], amount: st.total }];
  else if (st.missing.length) parts = share(I, st.total, left);
  else parts = st.covered.map(j => ({ id: j.id, amount: Number(j.amount) }));
  if (!parts.length) return { stop: 'nothing left' };
  return I._invComboSave(st, parts, FFt(st.total));
}

// Every flag followed, a read of the jobs between each, until none is left.
async function settle(I, S, meant) {
  const log = [];
  for (let round = 0; round < 6; round++) {
    reread(I);
    const fl = flags(I);
    if (!fl.length) return log;
    let r;
    try { r = await follow(I, S, fl[0], meant); } catch (e) { r = { stop: 'threw ' + e.message }; }
    log.push(`${fl[0].kind}@${fl[0].job} → ${r && (r.stop || (r.done ? 'done' : JSON.stringify(r)))}`);
  }
  reread(I);
  return log;
}

async function mk(kind) {
  const S = makeServer(kind === 'new' || kind === 'new2' ? jobs4() : lumpOn(jobs4()));
  const I = load({ server: S });
  const snaps = [snap(S)];
  if (kind === 'new') await I._invComboSave({ ...NEW }, share(I, T0, ['bb', 'sb', 'sc']), FFt(T0));
  else if (kind === 'new2') await I._invComboSave({ ...NEW }, share(I, T0, ['bb', 'sb']), FFt(T0));
  else if (kind === 'split-in') await I._invComboSave({ ...SPLIT }, share(I, T0, ['bb', 'sb', 'sc']), FFt(T0));
  else await I._invComboSave({ ...SPLIT }, share(I, T0, ['sb', 'sc']), FFt(T0));
  reread(I); snaps.push(snap(S));
  return { S, I, snaps };
}
// Jobs deleted on another computer, as deleteProject deletes one there: the
// marks it carries of combined invoices deleted carried onto the jobs left
// that still hold some of them, then null left where it was stored.
const del = async (c, ...ids) => {
  for (const id of ids) {
    const p = c.I.jobs().find(x => x.id === id);
    if (p && c.I._invComboCarryMarks) await c.I._invComboCarryMarks(p);
    c.S.blobs[id] = null;
    reread(c.I);
  }
  c.snaps.push(snap(c.S));
};
const must = (what, r) => { if (!r || !r.done) throw new Error(what + ': ' + JSON.stringify(r)); };
const keepOn = async (c, id) => must('keep', await c.I._invComboSave(openFrom(c.I, id, firstShareOn(c.I, id)), [{ id, amount: T0 }], FFt(T0)));
const reshare = async (c, from, ids, t = T0) => must('reshare', await c.I._invComboSave(openFrom(c.I, from, firstShareOn(c.I, from)), share(c.I, t, ids), FFt(t)));
const delInv = async (c, from) => must('delete', await c.I._invComboDelete(editOf(c.I, from, firstShareOn(c.I, from))));

// Each path: what it leaves billed, meant.
const PATHS = {
  'new over 2; edited, a new total': async c => { await reshare(c, 'bb', ['bb', 'sb'], 500000); return 500000; },
  'new over 2; deleted': async c => { await delInv(c, 'bb'); return 0; },
  'new over 2; Softball deleted elsewhere; kept on Baseball': async c => { await del(c, 'sb'); await keepOn(c, 'bb'); return T0; },
  'new over 2; Softball deleted elsewhere; kept on Baseball, then edited again': async c => {
    await del(c, 'sb'); await keepOn(c, 'bb');
    must('edit one', await c.I._invComboSave(openFrom(c.I, 'bb', firstShareOn(c.I, 'bb')), [{ id: 'bb', amount: T0 }], F({ date: '2026-04-15', number: '78', note: 'n', total: T0 })));
    return T0;
  },
  'new over 2; Softball deleted elsewhere; deleted': async c => { await del(c, 'sb'); await delInv(c, 'bb'); return 0; },
  'new over 2; deleted; Softball deleted elsewhere': async c => { await delInv(c, 'bb'); await del(c, 'sb'); return 0; },
  'new over 2; Softball deleted elsewhere; kept on Baseball; deleted': async c => { await del(c, 'sb'); await keepOn(c, 'bb'); await delInv(c, 'bb'); return 0; },
  'new over 2; Softball deleted elsewhere; kept on Baseball; re-shared over Baseball and Soccer': async c => {
    await del(c, 'sb'); await keepOn(c, 'bb'); await reshare(c, 'bb', ['bb', 'sc']); return T0;
  },
  'new over 3; deleted': async c => { await delInv(c, 'bb'); return 0; },
  'new over 3; Soccer deleted elsewhere; re-shared over the two left': async c => { await del(c, 'sc'); await reshare(c, 'bb', ['bb', 'sb']); return T0; },
  'new over 3; Soccer deleted elsewhere; deleted': async c => { await del(c, 'sc'); await delInv(c, 'bb'); return 0; },
  'new over 3; Soccer and Softball deleted elsewhere; kept on Baseball': async c => { await del(c, 'sc', 'sb'); await keepOn(c, 'bb'); return T0; },
  'new over 3; Soccer and Softball deleted elsewhere; deleted': async c => { await del(c, 'sc', 'sb'); await delInv(c, 'bb'); return 0; },
  'new over 3; deleted; Soccer and Softball deleted elsewhere': async c => { await delInv(c, 'bb'); await del(c, 'sc', 'sb'); return 0; },
  'new over 3; Soccer and Softball deleted elsewhere; kept on Baseball; deleted': async c => {
    await del(c, 'sc', 'sb'); await keepOn(c, 'bb'); await delInv(c, 'bb'); return 0;
  },
  'split, its job ticked; deleted': async c => { await delInv(c, 'bb'); return 0; },
  'split, its job ticked; Softball deleted elsewhere; re-shared': async c => { await del(c, 'sb'); await reshare(c, 'bb', ['bb', 'sc']); return T0; },
  'split, its job ticked; Soccer and Softball deleted elsewhere; kept on Baseball': async c => { await del(c, 'sc', 'sb'); await keepOn(c, 'bb'); return T0; },
  'split, its job ticked; Baseball and Soccer deleted elsewhere; kept on Softball': async c => { await del(c, 'sc', 'bb'); await keepOn(c, 'sb'); return T0; },
  'split, its job ticked; Soccer and Softball deleted elsewhere; deleted': async c => { await del(c, 'sc', 'sb'); await delInv(c, 'bb'); return 0; },
  'split, its job ticked; Soccer and Softball deleted elsewhere; kept on Baseball; deleted': async c => {
    await del(c, 'sc', 'sb'); await keepOn(c, 'bb'); await delInv(c, 'bb'); return 0;
  },
  'split, its job not ticked; deleted': async c => { await delInv(c, 'sb'); return 0; },
  'split, its job not ticked; Soccer deleted elsewhere; deleted': async c => { await del(c, 'sc'); await delInv(c, 'sb'); return 0; },
  'split, its job not ticked; Soccer deleted elsewhere; kept on Softball': async c => { await del(c, 'sc'); await keepOn(c, 'sb'); return T0; },
  'split, its job not ticked; Soccer deleted elsewhere; kept on Softball; deleted': async c => {
    await del(c, 'sc'); await keepOn(c, 'sb'); await delInv(c, 'sb'); return 0;
  },
  'split, its job not ticked; Soccer deleted elsewhere; kept on Softball; re-shared over Softball and Baseball': async c => {
    await del(c, 'sc'); await keepOn(c, 'sb'); await reshare(c, 'sb', ['sb', 'bb']); return T0;
  },
  'split, its job not ticked; moved onto Baseball and Woodland Hills': async c => { await reshare(c, 'sb', ['bb', 'wh']); return T0; },
  'new over 3; re-shared over Baseball and Softball': async c => { await reshare(c, 'bb', ['bb', 'sb']); return T0; },
  'new over 2; moved onto Soccer and Woodland Hills': async c => { await reshare(c, 'bb', ['sc', 'wh']); return T0; },
  'split, its job ticked; re-shared over Softball and Soccer': async c => { await reshare(c, 'sb', ['sb', 'sc']); return T0; },
};
const kindOf = label => label.startsWith('new over 2') ? 'new2' : label.startsWith('new') ? 'new' : label.includes('not ticked') ? 'split-out' : 'split-in';

(async () => {
  console.log('\n══════════ every path, then an older copy of each job saved whole ══════════');
  const silent = [], misled = [], base = [], meantOf = {};
  let cases = 0, beforeIt = 0;
  for (const [label, run] of Object.entries(PATHS)) {
    const c0 = await mk(kindOf(label));
    let meant;
    try { meant = await run(c0); } catch (e) { base.push(`${label}: the path stopped: ${e.message}`); continue; }
    reread(c0.I); c0.snaps.push(snap(c0.S));
    if (billed(c0.S) !== meant || flags(c0.I).length) { base.push(`${label}: billed ${billed(c0.S)}, flags ${JSON.stringify(flags(c0.I))}`); continue; }
    meantOf[label] = meant;
    const N = c0.snaps.length;
    for (const job of ['bb', 'sb', 'sc']) {
      for (let k = 0; k < N - 1; k++) {
        const c = await mk(kindOf(label));
        await run(c).catch(() => {});
        reread(c.I); c.snaps.push(snap(c.S));
        const old = c.snaps[k][job];
        if (old == null || JSON.stringify(old) === JSON.stringify(c.S.blobs[job])) continue;
        cases++;
        c.S.blobs[job] = clone(old);   // a colleague's page saves its older copy whole
        reread(c.I);
        const b1 = billed(c.S), fl = flags(c.I);
        const tag = `${label} | ${job} from state ${k} of ${N - 1}`;
        if (b1 !== meant && !fl.length) {
          // A copy from before the invoice was made: it wipes the invoice, as
          // it wipes any invoice keyed since.
          if (k === 0) { beforeIt++; continue; }
          silent.push(`${tag}: billed ${b1} (meant ${meant}), nothing flagged`);
          continue;
        }
        const log = await settle(c.I, c.S, meant);
        const b2 = billed(c.S);
        if (b2 !== meant) misled.push(`${tag}: billed ${b1}, flags ${JSON.stringify(fl.map(f => f.kind + '@' + f.job))}; followed: ${log.join('; ')} → billed ${b2} (meant ${meant})`);
      }
    }
  }
  check('every path leaves the books as meant, nothing flagged', !base.length, base.join(' | '));
  check(`older copies saved whole over them: ${cases} cases`, cases >= 170, String(cases));
  check(`  no flag that, followed as it says, ends billed other than meant (${asked.length} asked whether to keep or delete a share whose other jobs are gone)`,
    !misled.length, misled.join(' | '));
  check(`  nothing wrong with nothing flagged — but a copy from before the invoice was made (${beforeIt})`, !silent.length, silent.join(' | '));

  console.log('\n══════════ every path, its last step\'s writes failing, or their answers lost, on any set of jobs ══════════');
  // How many saves and deletes each path makes: its last is the one failed.
  const calls = {};
  for (const label of Object.keys(PATHS)) {
    const d = await mk(kindOf(label));
    let k = 0;
    const s0 = d.I._invComboSave, x0 = d.I._invComboDelete;
    d.I._invComboSave = (...a) => { k++; return s0(...a); };
    d.I._invComboDelete = (...a) => { k++; return x0(...a); };
    await PATHS[label](d).catch(() => {});
    calls[label] = k;
  }
  const SETS = [['bb'], ['sb'], ['sc'], ['wh'], ['bb', 'sb'], ['bb', 'sc'], ['sb', 'sc'], ['bb', 'wh'], ['bb', 'sb', 'sc']];
  const wrong = [], tally = { flagged: 0, whole: 0, unsent: 0, unknown: 0, again: 0 };
  for (const [label, run] of Object.entries(PATHS)) {
    const meant = meantOf[label];
    if (meant === undefined) continue;
    for (const set of SETS) {
      // 'fail': refused twice. 'lose': stored, the answer lost, the jobs not
      // read again — then Save (or Delete) again, as the dialog says.
      // 'lose-left': the same, the dialog then left: the jobs read again.
      for (const how of ['fail', 'lose', 'lose-left']) {
        const c = await mk(kindOf(label));
        const realSave = c.I._invComboSave, realDel = c.I._invComboDelete;
        let k = 0, before = null, again = null, at = 0;
        const arm = () => {
          before = snap(c.S);
          at = c.S.log.length;
          set.forEach(id => { if (how === 'fail') c.S.fails[id] = 2; else c.S.lose[id] = 1; });
          if (how !== 'fail') c.I.env.onPause = () => { c.S.readFails = true; };
        };
        c.I._invComboSave = (...a) => { if (++k === calls[label]) { arm(); again = () => realSave(...a); } return realSave(...a); };
        c.I._invComboDelete = (...a) => { if (++k === calls[label]) { arm(); again = () => realDel(...a); } return realDel(...a); };
        let stop = '';
        try { await run(c); } catch (e) { stop = e.message; }
        c.I._invComboSave = realSave; c.I._invComboDelete = realDel;
        c.S.fails = {}; c.S.lose = {}; c.S.readFails = false; c.I.env.onPause = null;
        const tag = `${label} | ${how} on ${set.join('+')}`;
        const touched = c.S.log.slice(at).some(x => set.includes(x.id));
        if (/unsent/.test(stop)) {
          // Nothing of the last step written: the books as before it, the dialog open.
          tally.unsent++;
          if (JSON.stringify(c.S.blobs) !== JSON.stringify(before)) wrong.push(`${tag}: "nothing was saved", yet the server changed`);
          continue;
        }
        if (/unknown/.test(stop)) {
          tally.unknown++;
          if (how === 'lose') {
            // Save, or Delete, again in the same dialog, the connection back.
            let r;
            try { r = await again(); } catch (e) { r = { stop: 'threw ' + e.message }; }
            reread(c.I);
            tally.again++;
            if (!r || !r.done) { wrong.push(`${tag}: once more after "unknown": ${JSON.stringify(r)}`); continue; }
            if (billed(c.S) !== meant || flags(c.I).length) wrong.push(`${tag}: once more after "unknown": billed ${billed(c.S)} (meant ${meant}), flags ${JSON.stringify(flags(c.I))}`);
            continue;
          }
        } else if (stop) { wrong.push(`${tag}: the path stopped: ${stop}`); continue; }
        else if (!touched) continue;   // the last step wrote none of these jobs
        reread(c.I);
        const b1 = billed(c.S), fl = flags(c.I);
        if (b1 === meant && !fl.length) { tally.whole++; continue; }
        if (!fl.length) { wrong.push(`${tag}: billed ${b1} (meant ${meant}), nothing flagged`); continue; }
        tally.flagged++;
        const log = await settle(c.I, c.S, meant);
        const b2 = billed(c.S);
        if (b2 !== meant) wrong.push(`${tag}: billed ${b1}, flags ${JSON.stringify(fl.map(f => f.kind + '@' + f.job))}; followed: ${log.join('; ')} → billed ${b2} (meant ${meant})`);
      }
    }
  }
  const n = tally.flagged + tally.whole + tally.unsent + tally.unknown;
  check(`writes refused or answers lost on the last step: ${n} cases — ${tally.unsent} with nothing written, as said; ${tally.unknown} said to be unknown `
    + `(${tally.again} saved again); ${tally.flagged} flagged; ${tally.whole} right as they stand`, n >= 400 && tally.unsent >= 40 && tally.unknown >= 40, JSON.stringify(tally));
  check('  the books as before when "nothing was saved"; right, or flagged and every flag followed ends as meant, otherwise; and once more after "unknown" lands it whole',
    !wrong.length, wrong.slice(0, 12).join(' | ') + (wrong.length > 12 ? ` … and ${wrong.length - 12} more` : ''));

  console.log('\n══════════ every path, a colleague\'s invoice saved on a job as its last step writes ══════════');
  // Just after the last step has read the jobs, a colleague's page keys an
  // invoice of a job's own and saves the job whole — and, the second time,
  // the first write carrying the step fails, so the rest wait out its pause.
  // A job the step puts a share on is written from that read: the window
  // every save has between its read and its write. A job it only takes lines
  // off — the lump split, a share of a job no longer covered — and a job it
  // leaves alone keep the colleague's invoice.
  const wiped = [];
  let xCases = 0, xShared = 0, xOff = 0;
  for (const [label, run] of Object.entries(PATHS)) {
    if (meantOf[label] === undefined) continue;
    for (const job of ['bb', 'sb', 'sc', 'wh']) {
      for (const pause of [false, true]) {
        const c = await mk(kindOf(label));
        const realSave = c.I._invComboSave, realDel = c.I._invComboDelete;
        let k = 0, isDel = false, keyed = false, was = null;
        const X = { id: 'X-' + job, date: '2026-06-01', amount: '1234', number: 'X', note: '' };
        const key = () => {
          const b = c.S.blobs[job];
          if (!b || typeof b !== 'object') return;
          b.invoices = [...(Array.isArray(b.invoices) ? b.invoices : []), clone(X)];
          b.invoiced = String(billed({ blobs: { b } }));
          keyed = true;
        };
        const arm = () => {
          was = clone(c.S.blobs[job] || null);
          if (!pause) { c.I.env.afterRead = key; return; }
          // The first job written that carries it refused once; the colleague's
          // save lands in the pause.
          c.I.env.afterRead = () => {
            // The harness logs a write before it looks at `fails`: the first
            // write after this read is the one logged first.
            const first = c.S.log.length + 1;
            c.S.fails = new Proxy({}, { get: (_, id) => (c.S.log.length === first && id !== job ? 1 : 0), set: () => true });
          };
          c.I.env.onPause = key;
        };
        c.I._invComboSave = (...a) => { if (++k === calls[label]) arm(); return realSave(...a); };
        c.I._invComboDelete = (...a) => { if (++k === calls[label]) { arm(); isDel = true; } return realDel(...a); };
        let stop = '';
        try { await run(c); } catch (e) { stop = e.message; }
        c.I._invComboSave = realSave; c.I._invComboDelete = realDel;
        c.I.env.afterRead = null; c.I.env.onPause = null; c.S.fails = {};
        const b = c.S.blobs[job];
        if (!b || typeof b !== 'object' || stop) continue;   // the job deleted, or the step not made
        const shared = (b.invoices || []).some(l => l.combo);
        if (isDel || shared) { xShared++; continue; }
        if (!keyed) continue;
        xCases++;
        // Lines of its own the step took off (not the colleague's).
        const ids = x => (x && Array.isArray(x.invoices) ? x.invoices : []).map(l => l.id).filter(id => id !== X.id).join(',');
        if (ids(was) !== ids(b)) xOff++;
        if (!(b.invoices || []).some(l => l.id === X.id)) wiped.push(`${label} | on ${job}${pause ? ', in a retry\'s pause' : ''}: wiped`);
      }
    }
  }
  // The split itself, its job not ticked: the lump off Baseball.
  for (const pause of [false, true]) {
    const S = makeServer(lumpOn(jobs4()));
    const I = load({ server: S });
    const X = { id: 'X-bb', date: '2026-06-01', amount: '1234', number: 'X', note: '' };
    const key = () => { S.blobs.bb.invoices.push(clone(X)); S.blobs.bb.invoiced = String(T0 + 1234); };
    if (pause) {
      I.env.afterRead = () => { const first = S.log.length + 1; S.fails = new Proxy({}, { get: () => (S.log.length === first ? 1 : 0), set: () => true }); };
      I.env.onPause = key;
    } else I.env.afterRead = key;
    const r = await I._invComboSave({ ...SPLIT }, share(I, T0, ['sb', 'sc']), FFt(T0));
    S.fails = {};
    xCases++; xOff++;
    if (!r.done || !(S.blobs.bb.invoices || []).some(l => l.id === X.id) || (S.blobs.bb.invoices || []).some(l => l.id === 'L1')) {
      wiped.push(`the split, its job not ticked${pause ? ', in a retry\'s pause' : ''}: ${JSON.stringify({ r, bb: S.blobs.bb.invoices })}`);
    }
  }
  // A connection lost for a moment: down from just after the last step's
  // first read until the pause before a try again — its second read (the
  // read before the lines taken off other jobs, where it has one) failing,
  // and any read at once after it — or each of its writes failing once.
  // Tried again a little later, the step lands whole: billed as meant,
  // nothing flagged, no banner. Counted apart: the cases whose step met the
  // failure (a step with no second read never does).
  const blips = [];
  let bCases = 0, bMet = 0;
  for (const [label, run] of Object.entries(PATHS)) {
    const meant = meantOf[label];
    if (meant === undefined) continue;
    for (const how of ['read', 'write']) {
      const c = await mk(kindOf(label));
      const realSave = c.I._invComboSave, realDel = c.I._invComboDelete;
      let k = 0, banners = 0, met = false;
      const arm = () => {
        banners = c.I.log.banners.length;
        if (how === 'read') {
          c.I.env.afterRead = () => { c.S.readFails = true; };
          c.I.env.onPause = () => { c.S.readFails = false; met = true; };
        } else {
          c.S.fails = { bb: 1, sb: 1, sc: 1, fb: 1, wh: 1 };
          c.I.env.onPause = () => { met = true; };
        }
      };
      c.I._invComboSave = (...a) => { if (++k === calls[label]) arm(); return realSave(...a); };
      c.I._invComboDelete = (...a) => { if (++k === calls[label]) arm(); return realDel(...a); };
      let stop = '';
      try { await run(c); } catch (e) { stop = e.message; }
      c.I._invComboSave = realSave; c.I._invComboDelete = realDel;
      c.I.env.afterRead = null; c.I.env.onPause = null; c.S.fails = {}; c.S.readFails = false;
      bCases++;
      if (met) bMet++;
      reread(c.I);
      const b = billed(c.S), fl = flags(c.I), said = c.I.log.banners.slice(banners);
      if (stop || b !== meant || fl.length || said.length) {
        blips.push(`${label} | its ${how === 'read' ? 'second read' : 'writes'} failing once: ${stop || `billed ${b} (meant ${meant}), flags ${JSON.stringify(fl.map(f => f.kind + '@' + f.job))}, banners ${JSON.stringify(said)}`}`);
      }
    }
  }
  check(`a read or the writes of the last step failing for a moment heal by themselves: ${bCases} cases, ${bMet} of them meeting the failure — each billed as meant, nothing flagged, no banner`,
    bCases >= 50 && bMet >= 30 && !blips.length, blips.slice(0, 12).join(' | ') + (blips.length > 12 ? ` … and ${blips.length - 12} more` : ''));
  check(`a colleague's invoice saved meanwhile on a job the last step only takes lines off, or leaves alone: kept — ${xCases} cases, ${xOff} with lines taken off `
    + `(${xShared} more on jobs given a share, or deleted from: written from the step's read)`,
    xCases >= 30 && xOff >= 12 && !wiped.length, `${xCases} cases; ` + wiped.slice(0, 12).join(' | ') + (wiped.length > 12 ? ` … and ${wiped.length - 12} more` : ''));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
