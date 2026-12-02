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
 * from. A combined invoice's writes go job by job, and one can fail. What the
 * page then shows — a share out of step, a leftover of a deleted invoice, a
 * lump back whole — must, followed as it says, bring the books back to what
 * the office meant. This runs, over the page's own code (the harness of
 * scripts/test-invoice-combo.js):
 *
 *   - every path below — a combined invoice made new or split from a lump
 *     (its job ticked or not), then edited, deleted, re-shared after a job it
 *     covers is deleted on another computer, or kept on the one job left —
 *     then, for each job and each earlier state of it, that older copy saved
 *     whole; then the page's flags followed as they say, until none is left;
 *   - each path again with one job's writes failing twice at its last step,
 *     then the flags followed.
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
      : /Out of step/.test(t) ? 'share-outofstep' : /back here whole/.test(t) ? 'plain-backwhole' : 'other:' + t.slice(0, 80);
    out.push({ job: p.id, line: l.id, kind });
  }));
  return out;
}

// One flag followed as the page says: a leftover share, Edit then Delete; a
// leftover lump, ✕ (the line off the page's copy, the job saved whole); out of
// step or back whole, Edit then Save — shared again among the jobs it covers
// that are left, or all of it on the one job left.
async function follow(I, S, f) {
  if (f.kind === 'share-leftover') return I._invComboDelete(editOf(I, f.job, f.line));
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
async function settle(I, S) {
  const log = [];
  for (let round = 0; round < 6; round++) {
    reread(I);
    const fl = flags(I);
    if (!fl.length) return log;
    let r;
    try { r = await follow(I, S, fl[0]); } catch (e) { r = { stop: 'threw ' + e.message }; }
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
const del = (c, ...ids) => { ids.forEach(id => { c.S.blobs[id] = null; }); reread(c.I); c.snaps.push(snap(c.S)); };
const must = (what, r) => { if (!r || !r.done) throw new Error(what + ': ' + JSON.stringify(r)); };
const keepOn = async (c, id) => must('keep', await c.I._invComboSave(openFrom(c.I, id, firstShareOn(c.I, id)), [{ id, amount: T0 }], FFt(T0)));
const reshare = async (c, from, ids, t = T0) => must('reshare', await c.I._invComboSave(openFrom(c.I, from, firstShareOn(c.I, from)), share(c.I, t, ids), FFt(t)));
const delInv = async (c, from) => must('delete', await c.I._invComboDelete(editOf(c.I, from, firstShareOn(c.I, from))));

// Each path: what it leaves billed, meant.
const PATHS = {
  'new over 2; edited, a new total': async c => { await reshare(c, 'bb', ['bb', 'sb'], 500000); return 500000; },
  'new over 2; deleted': async c => { await delInv(c, 'bb'); return 0; },
  'new over 2; Softball deleted elsewhere; kept on Baseball': async c => { del(c, 'sb'); await keepOn(c, 'bb'); return T0; },
  'new over 2; Softball deleted elsewhere; kept on Baseball, then edited again': async c => {
    del(c, 'sb'); await keepOn(c, 'bb');
    must('edit one', await c.I._invComboSave(openFrom(c.I, 'bb', firstShareOn(c.I, 'bb')), [{ id: 'bb', amount: T0 }], F({ date: '2026-04-15', number: '78', note: 'n', total: T0 })));
    return T0;
  },
  'new over 3; deleted': async c => { await delInv(c, 'bb'); return 0; },
  'new over 3; Soccer deleted elsewhere; re-shared over the two left': async c => { del(c, 'sc'); await reshare(c, 'bb', ['bb', 'sb']); return T0; },
  'new over 3; Soccer deleted elsewhere; deleted': async c => { del(c, 'sc'); await delInv(c, 'bb'); return 0; },
  'new over 3; Soccer and Softball deleted elsewhere; kept on Baseball': async c => { del(c, 'sc', 'sb'); await keepOn(c, 'bb'); return T0; },
  'split, its job ticked; deleted': async c => { await delInv(c, 'bb'); return 0; },
  'split, its job ticked; Softball deleted elsewhere; re-shared': async c => { del(c, 'sb'); await reshare(c, 'bb', ['bb', 'sc']); return T0; },
  'split, its job ticked; Soccer and Softball deleted elsewhere; kept on Baseball': async c => { del(c, 'sc', 'sb'); await keepOn(c, 'bb'); return T0; },
  'split, its job ticked; Baseball and Soccer deleted elsewhere; kept on Softball': async c => { del(c, 'sc', 'bb'); await keepOn(c, 'sb'); return T0; },
  'split, its job not ticked; deleted': async c => { await delInv(c, 'sb'); return 0; },
  'split, its job not ticked; Soccer deleted elsewhere; deleted': async c => { del(c, 'sc'); await delInv(c, 'sb'); return 0; },
  'split, its job not ticked; Soccer deleted elsewhere; kept on Softball': async c => { del(c, 'sc'); await keepOn(c, 'sb'); return T0; },
};
const kindOf = label => label.startsWith('new over 2') ? 'new2' : label.startsWith('new') ? 'new' : label.includes('not ticked') ? 'split-out' : 'split-in';

(async () => {
  console.log('\n══════════ every path, then an older copy of each job saved whole ══════════');
  const silent = [], misled = [], base = [];
  let cases = 0, beforeIt = 0;
  for (const [label, run] of Object.entries(PATHS)) {
    const c0 = await mk(kindOf(label));
    let meant;
    try { meant = await run(c0); } catch (e) { base.push(`${label}: the path stopped: ${e.message}`); continue; }
    reread(c0.I); c0.snaps.push(snap(c0.S));
    if (billed(c0.S) !== meant || flags(c0.I).length) { base.push(`${label}: billed ${billed(c0.S)}, flags ${JSON.stringify(flags(c0.I))}`); continue; }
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
        const log = await settle(c.I, c.S);
        const b2 = billed(c.S);
        if (b2 !== meant) misled.push(`${tag}: billed ${b1}, flags ${JSON.stringify(fl.map(f => f.kind + '@' + f.job))}; followed: ${log.join('; ')} → billed ${b2} (meant ${meant})`);
      }
    }
  }
  check('every path leaves the books as meant, nothing flagged', !base.length, base.join(' | '));
  check(`older copies saved whole over them: ${cases} cases`, cases >= 90, String(cases));
  check('  no flag that, followed as it says, ends billed other than meant', !misled.length, misled.join(' | '));
  check(`  nothing wrong with nothing flagged — but a copy from before the invoice was made (${beforeIt})`, !silent.length, silent.join(' | '));

  console.log('\n══════════ every path, one job\'s writes failing twice at its last step ══════════');
  const wrong = [];
  let n = 0, unsent = 0;
  for (const [label, run] of Object.entries(PATHS)) {
    for (const job of ['bb', 'sb', 'sc']) {
      const c = await mk(kindOf(label));
      const realSave = c.I._invComboSave, realDel = c.I._invComboDelete;
      let armed = false;
      const arm = () => { if (!armed) { armed = true; c.S.fails[job] = 2; } };
      // From the path's last call on: every earlier step lands.
      const calls = (await (async () => { const d = await mk(kindOf(label)); let k = 0;
        const s = d.I._invComboSave, x = d.I._invComboDelete;
        d.I._invComboSave = (...a) => { k++; return s(...a); }; d.I._invComboDelete = (...a) => { k++; return x(...a); };
        await run(d).catch(() => {}); return k; })());
      let k = 0;
      c.I._invComboSave = (...a) => { if (++k === calls) arm(); return realSave(...a); };
      c.I._invComboDelete = (...a) => { if (++k === calls) arm(); return realDel(...a); };
      let meant;
      try { meant = await run(c); }
      catch (e) {
        // Nothing of the last step written: the dialog stays open, as it was.
        if (/unsent/.test(e.message)) { unsent++; continue; }
        wrong.push(`${label} | ${job}: the path stopped: ${e.message}`);
        continue;
      }
      if (!c.S.log.some(x => x.id === job)) continue;   // the last step did not write this job
      n++;
      reread(c.I);
      const b1 = billed(c.S), fl = flags(c.I);
      c.I._invComboSave = realSave; c.I._invComboDelete = realDel;
      if (b1 !== meant && !fl.length) { wrong.push(`${label} | ${job} failed: billed ${b1} (meant ${meant}), nothing flagged`); continue; }
      const log = await settle(c.I, c.S);
      const b2 = billed(c.S);
      if (b2 !== meant) wrong.push(`${label} | ${job} failed: billed ${b1}, flags ${JSON.stringify(fl.map(f => f.kind + '@' + f.job))}; followed: ${log.join('; ')} → billed ${b2} (meant ${meant})`);
    }
  }
  check(`a write lost on a job: ${n} cases, and ${unsent} where nothing of the last step was written`, n >= 25, String(n));
  check('  the books right, or flagged, and every flag followed ends billed as meant', !wrong.length, wrong.join(' | '));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
