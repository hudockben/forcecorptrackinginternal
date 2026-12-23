'use strict';
/**
 * Turf's combined invoices, worked out the way its page works them (PR 4 G3,
 * D7): one invoice shared between jobs, each job's share an invoice line of
 * its own carrying `combo` ({ id, rev, total, by, jobs: [{ id, amount,
 * line }], at, from? }), and a deleted one marked on every job it touched
 * (p.invoiceCombosGone[cid] = { rev, at, from? }).
 *
 * Everything below is tracker.html's own, word for word (the block after
 * "_invComboContract"): the readers (_invComboOf, _invComboState ...), the
 * shares to the cent (_invComboShares), what a change sends to each job
 * (_invComboDiff, _invComboRedo, _invComboSend), and the two plans the
 * dialog's Save and Delete hand to _invComboWrite: planSave is the closure
 * _invComboSave passes it, planDelete _invComboDelete's. What the page keeps
 * in hand is passed in instead (deps): uid() for a new line's or invoice's
 * id, now() for the copy's `at`, inHand(id) for "a job this page holds"
 * (_invComboJob) and archivedAs(id, copy) for "a job this page holds
 * archived, under that archive" (_invComboArchivedAs). `st.wrote`, the
 * dialog's Saves whose answers were lost, is a card's earlier attempts when
 * the user confirms it again (kinds/invoices.js keeps their stamps): Mathis
 * never retries by itself (D17).
 *
 * scripts/test-invoice-combos-parity.js lifts the page's functions, runs its
 * Save and Delete over copies of the same jobs, and checks the plans, the
 * jobs they leave and what each job is sent are the same, so the two cannot
 * drift. Mathis writes nothing of a combined invoice but through these
 * (api/lib/mathis-actions/kinds/invoices.js).
 */

const { INV_LEGACY_ID, _invAmount, _invDate, _invLines, _invOwn, _invSync } = require('./job-invoices');

// ── The page's money words (tracker.html fmt, _invMoney) ───────────────────

function fmt(n, decimals = 2) {
  if (n === '' || n === null || n === undefined || isNaN(n)) return '—';
  return Number(n).toLocaleString('en-US', {
    minimumFractionDigits: decimals, maximumFractionDigits: decimals
  });
}
function _invMoney(v) { return (v < 0 ? '-$' : '$') + fmt(Math.abs(v)); }

// ── Word for word from tracker.html ───────────────────────────────────────

function _invComboContract(p) {
  return parseFloat(p && p['revised-amount']) || parseFloat(p && p['contract-amount'])
    || parseFloat(p && p['contract-value']) || 0;
}

/** The combined invoice an invoice line is a share of, or null. */
function _invComboOf(l) {
  const c = l && l.combo;
  return c && typeof c === 'object' && c.id != null && String(c.id) !== '' ? c : null;
}

const _invComboName = p => (p && p['project-name']) || 'Untitled Project';

/** Whether copy `a` of an invoice ({ rev, at }) is newer than `b`. */
function _invComboAfter(a, b) {
  const ra = Number(a && a.rev) || 0, rb = Number(b && b.rev) || 0;
  return ra !== rb ? ra > rb : String((a && a.at) || '') > String((b && b.at) || '');
}
/** Whether two copies of an invoice are the same copy. */
const _invComboSame = (a, b) => !!a && !!b && !_invComboAfter(a, b) && !_invComboAfter(b, a);

/** `total` shared out by `weights`, to the cent (see the page). null when
 *  no weight is above zero. */
function _invComboShares(total, weights) {
  const cents = Math.round((Number(total) || 0) * 100);
  const w = weights.map(x => (Number(x) > 0 ? Number(x) : 0));
  const sum = w.reduce((s, x) => s + x, 0);
  if (!(sum > 0)) return null;
  const abs = Math.abs(cents), sign = cents < 0 ? -1 : 1;
  const raw = w.map(x => abs * x / sum);
  const part = raw.map(r => Math.floor(r));
  let left = abs - part.reduce((s, x) => s + x, 0);
  raw.map((r, i) => [r - part[i], i])
    .sort((a, b) => b[0] - a[0] || a[1] - b[1])
    .forEach(([, i]) => { if (left > 0 && w[i] > 0) { part[i]++; left--; } });
  return part.map(c => sign * c / 100 + 0);
}

/** Every share of combined invoice `cid` on `jobs`: [{ p, line }]. */
function _invComboPieces(cid, jobs) {
  const out = [];
  (Array.isArray(jobs) ? jobs : []).forEach(p => {
    (Array.isArray(p && p.invoices) ? p.invoices : []).forEach(l => {
      const c = _invComboOf(l);
      if (c && String(c.id) === String(cid)) out.push({ p, line: l });
    });
  });
  return out;
}

/** The newest mark of combined invoice `cid` having been deleted, on `jobs`. */
function _invComboGone(cid, jobs) {
  let best = null;
  (Array.isArray(jobs) ? jobs : []).forEach(p => {
    const all = p && p.invoiceCombosGone;
    const g = all && typeof all === 'object' ? all[cid] : null;
    if (g && typeof g === 'object' && (!best || _invComboAfter(g, best))) best = g;
  });
  return best;
}

/** Marks combined invoice `cid` deleted on job `p`, as of copy `mark`. */
function _invComboMarkGone(p, cid, mark) {
  const all = p.invoiceCombosGone && typeof p.invoiceCombosGone === 'object' ? p.invoiceCombosGone : {};
  const m = { rev: mark.rev, at: mark.at };
  if (mark.from && mark.from.job != null && mark.from.line != null) m.from = { job: String(mark.from.job), line: String(mark.from.line) };
  p.invoiceCombosGone = { ...all, [cid]: m };
}

/** The id of the line copy `c` of an invoice puts job `id`'s share on, or ''. */
function _invComboLineOf(c, id) {
  const j = (Array.isArray(c && c.jobs) ? c.jobs : []).find(x => String(x.id) === String(id));
  return j && j.line != null ? String(j.line) : '';
}

/** Job `p`'s invoice with id `lid` that is no share of a combined invoice, or null. */
function _invComboPlain(p, lid) {
  if (!p || !lid) return null;
  return _invLines(p).find(l => !_invComboOf(l) && String(l.id) === String(lid)) || null;
}

/** Combined invoice `cid` as its shares stand on `jobs` (`find` resolves a
 *  job by id among them), or null when none carries a share of it (see the
 *  page's _invComboState: no memo here). */
function _invComboState(cid, jobs, find) {
  return _invComboStateOf(cid, jobs, find);
}

function _invComboStateOf(cid, jobs, find) {
  const pieces = _invComboPieces(cid, jobs);
  if (!pieces.length) return null;
  const newest = pieces.reduce((a, b) => (_invComboAfter(b.line.combo, a.line.combo) ? b : a));
  const c = newest.line.combo;
  const gone = _invComboGone(cid, jobs);
  const deleted = !!gone && !_invComboAfter(c, gone);
  const list = Array.isArray(c.jobs) ? c.jobs : [];
  const cents = v => Math.round(_invAmount(v) * 100);
  const money = v => _invMoney(_invAmount(v));
  const problems = [];
  if (deleted) problems.push('the invoice was deleted on another computer, and an older copy of a job has put a share of it back');
  else {
    list.forEach(j => {
      const p = find(j.id);
      if (!p) { problems.push(`a job it covers, with a share of ${money(j.amount)}, is no longer in the job list`); return; }
      const mine = pieces.filter(x => x.p === p);
      if (!mine.length) {
        const whole = _invComboPlain(p, j.line) || (c.from && String(c.from.job) === String(p.id) ? _invComboPlain(p, c.from.line) : null);
        problems.push(whole ? `${_invComboName(p)} carries the invoice whole, ${money(whole.amount)}, where its share of ${money(j.amount)} belongs`
                            : `${_invComboName(p)} has no share of it (its share is ${money(j.amount)})`);
        return;
      }
      if (mine.length > 1) { problems.push(`${_invComboName(p)} carries ${mine.length} shares of it`); return; }
      const l = mine[0].line;
      if (cents(l.amount) !== cents(j.amount)) problems.push(`${_invComboName(p)}'s share is ${money(l.amount)}, not ${money(j.amount)}`);
      else if (_invComboAfter(c, l.combo) || _invDate(l) !== _invDate(newest.line)
        || String(l.number || '') !== String(newest.line.number || '') || String(l.note || '') !== String(newest.line.note || '')) {
        problems.push(`${_invComboName(p)}'s share is an older copy of it`);
      }
    });
    pieces.forEach(x => {
      if (!list.some(j => String(j.id) === String(x.p.id))) problems.push(`${_invComboName(x.p)} still carries a share of ${money(x.line.amount)} it is no longer given`);
    });
    if (c.from && !list.some(j => String(j.id) === String(c.from.job))) {
      const p = find(c.from.job), whole = _invComboPlain(p, c.from.line);
      if (whole) problems.push(`${_invComboName(p)} still carries the invoice it was split from, ${money(whole.amount)}, beside the shares`);
    }
    const sum = list.reduce((s, j) => s + cents(j.amount), 0);
    if (sum !== cents(c.total)) problems.push(`its shares add up to ${_invMoney(sum / 100)}, not the invoice's ${money(c.total)}`);
  }
  return { combo: c, line: newest.line, pieces, gone, deleted, problems: [...new Set(problems)] };
}

/** The combined invoice split from job `p`'s invoice `l` that some job still
 *  carries a share of, and that is not deleted: its id, or ''. */
function _invComboFromOf(p, l, jobs) {
  if (!p || !l || _invComboOf(l)) return '';
  const seen = new Set();
  for (const q of (Array.isArray(jobs) ? jobs : [])) {
    for (const m of (Array.isArray(q && q.invoices) ? q.invoices : [])) {
      const c = _invComboOf(m);
      if (!c || seen.has(String(c.id)) || !c.from || String(c.from.job) !== String(p.id) || String(c.from.line) !== String(l.id)) continue;
      seen.add(String(c.id));
      const st = _invComboState(c.id, jobs, id => jobs.find(x => x && String(x.id) === String(id)) || null);
      const f = st && st.combo.from;
      if (f && !st.deleted && String(f.job) === String(p.id) && String(f.line) === String(l.id)) return String(c.id);
    }
  }
  return '';
}

/** The deleted combined invoice split from job `p`'s invoice `l`, which an
 *  older copy of the job has put back whole: its id, or ''. */
function _invComboDeletedFrom(p, l, jobs) {
  if (!p || !l || _invComboOf(l)) return '';
  const seen = new Set();
  for (const q of (Array.isArray(jobs) ? jobs : [])) {
    const marks = q && q.invoiceCombosGone;
    if (!marks || typeof marks !== 'object') continue;
    for (const cid of Object.keys(marks)) {
      const g = marks[cid];
      if (seen.has(cid) || !g || typeof g !== 'object' || !g.from) continue;
      seen.add(cid);
      if (String(g.from.job) !== String(p.id) || String(g.from.line) !== String(l.id)) continue;
      const st = _invComboState(cid, jobs, id => jobs.find(x => x && String(x.id) === String(id)) || null);
      if (!st || st.deleted) return String(cid);
    }
  }
  return '';
}

/** The jobs a change to combined invoice `cid` reads (_invComboAround). */
function _invComboAround(cid, jobs, find) {
  const ids = [];
  const s = cid ? _invComboState(cid, jobs, find) : null;
  if (s) {
    s.pieces.forEach(x => ids.push(x.p.id));
    (Array.isArray(s.combo.jobs) ? s.combo.jobs : []).forEach(j => ids.push(j.id));
    if (s.combo.from) ids.push(s.combo.from.job);
  }
  return ids;
}

/** What of a job a combined invoice changes, copied. */
function _invComboFields(c) {
  const f = {};
  ['invoices', 'invoiced', 'invoiceCombosGone'].forEach(k => {
    if (c && c[k] !== undefined) f[k] = JSON.parse(JSON.stringify(c[k]));
  });
  return f;
}

/** A value as text, its objects' keys in order. */
function _invComboKey(v) {
  return JSON.stringify(v === undefined ? null : v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
    ? Object.keys(x).sort().reduce((o, key) => { o[key] = x[key]; return o; }, {}) : x));
}

const _invComboLines = f => _invLines(f).map(({ legacy, ...l }) => l);

function _invComboDiff(was, now) {
  const before = new Map(_invComboLines(was).map(l => [String(l.id), l]));
  const after = _invComboLines(now);
  const marks = f => (f.invoiceCombosGone && typeof f.invoiceCombosGone === 'object' ? f.invoiceCombosGone : {});
  const ga = marks(was), gb = marks(now);
  return {
    before, marksBefore: ga,
    drop: [...before.keys()].filter(id => !after.some(l => String(l.id) === id)),
    put: after.filter(l => _invComboKey(before.get(String(l.id))) !== _invComboKey(l)),
    marks: Object.keys(gb).filter(k => _invComboKey(ga[k]) !== _invComboKey(gb[k])).map(k => [k, gb[k]]),
  };
}

function _invComboRedo(f, d) {
  const p = JSON.parse(JSON.stringify(f));
  const list = _invOwn(p);
  const at = id => list.find(l => String(l.id) === String(id));
  const asWas = (x, id) => _invComboKey(x) === _invComboKey(d.before.get(String(id)));
  for (const id of d.drop) { const x = at(id); if (x && !asWas(x, id)) return null; }
  for (const l of d.put) { const x = at(l.id); if (x && !asWas(x, l.id) && _invComboKey(x) !== _invComboKey(l)) return null; }
  const marks = p.invoiceCombosGone && typeof p.invoiceCombosGone === 'object' ? p.invoiceCombosGone : {};
  for (const [k, m] of d.marks) {
    if (marks[k] !== undefined && _invComboKey(marks[k]) !== _invComboKey(d.marksBefore[k]) && _invComboKey(marks[k]) !== _invComboKey(m)) return null;
  }
  for (let i = list.length - 1; i >= 0; i--) if (d.drop.includes(String(list[i].id))) list.splice(i, 1);
  d.put.forEach(l => {
    const c = JSON.parse(JSON.stringify(l));
    const i = list.findIndex(x => String(x.id) === String(l.id));
    if (i >= 0) list[i] = c; else list.push(c);
  });
  if (d.marks.length) p.invoiceCombosGone = { ...marks, ...Object.fromEntries(d.marks) };
  _invSync(p);
  return _invComboFields(p);
}

function _invComboSend(was, now) {
  const out = {};
  if (_invComboKey(_invComboLines(was)) !== _invComboKey(_invComboLines(now))
    || String(was.invoiced == null ? '' : was.invoiced) !== String(now.invoiced == null ? '' : now.invoiced)) {
    out.invoices = Array.isArray(now.invoices) ? now.invoices : _invComboLines(now);
    out.invoiced = now.invoiced == null ? '' : now.invoiced;
  }
  if (_invComboKey(was.invoiceCombosGone) !== _invComboKey(now.invoiceCombosGone)) out.invoiceCombosGone = now.invoiceCombosGone || {};
  return out;
}

// ── The dialog's two plans (_invComboSave's and _invComboDelete's closures) ─

/**
 * The plan _invComboSave hands _invComboWrite, run on `copies` (a Map of id
 * to the server's copy of each job read; changed in place) and `seen`
 * ({ read: Set of ids read, deleted: Set }). `st` is the dialog's state
 * ({ mode: 'new' | 'edit' | 'split', cid, newId, projId, lineId, base,
 * goneBase, missing, src }), `parts` [{ id, amount }], `fields` { total, by,
 * date, number, note }. { stop } or { touched, lineId, carry }.
 */
function planSave(st, parts, fields, copies, seen, deps) {
  const uid = deps.uid;
  const _invComboJob = id => (deps.inHand(id) ? true : null);
  const _invComboArchivedAs = (id, copy) => deps.archivedAs(id, copy);
  const now_ = deps.now;
  const cid = st.cid || st.newId;
  const all = [...copies.values()];
  const job = id => copies.get(String(id)) || null;
  const isMine = l => { const c = _invComboOf(l); return !!c && String(c.id) === String(cid); };
  const gone = parts.filter(x => !job(x.id)).map(x => String(x.id));
  if (gone.length) return { stop: 'gone', gone };
  let rev = 1, prior = null;
  const mine = c => (Array.isArray(st.wrote) ? st.wrote : []).some(w => _invComboSame(c, w));
  if (st.mode !== 'edit' && st.mode !== 'split') {
    const was = _invComboState(cid, all, job);
    if (was && was.deleted) return { stop: 'deleted' };
    if (was && !mine(was.combo)) return { stop: 'changed' };
  }
  if (st.mode === 'edit') {
    const now = _invComboState(cid, all, job);
    if (!now) return { stop: 'deleted' };
    const goneSince = now.gone && (!st.goneBase || _invComboAfter(now.gone, st.goneBase)) && !_invComboAfter(now.combo, now.gone);
    if (goneSince || now.deleted) return { stop: 'deleted' };
    if (!_invComboSame(now.combo, st.base) && !mine(now.combo)) return { stop: 'changed' };
    const covers = (Array.isArray(now.combo.jobs) ? now.combo.jobs : []).map(j => String(j.id));
    if (covers.some(id => !seen.read.has(id))) return { stop: 'changed' };
    const shownGone = new Set((st.missing || []).map(j => String(j.id)));
    const archivedNow = id => !!_invComboArchivedAs(id, copies.get(id));
    if (covers.some(id => copies.has(id) && !archivedNow(id) && (shownGone.has(id) || !_invComboJob(id)))) return { stop: 'behind' };
    if (parts.length < 2) {
      const keep = String(parts[0].id);
      if (!covers.includes(keep) || covers.some(id => id !== keep && copies.has(id) && !archivedNow(id))) return { stop: 'one' };
    }
    prior = now.combo;
    rev = Math.max(Number(prior.rev) || 0, Number(now.gone && now.gone.rev) || 0) + 1;
  }
  let from = prior && prior.from ? { job: String(prior.from.job), line: String(prior.from.line) } : null;
  if (st.mode === 'split') {
    const src = job(st.projId);
    const l = src && _invLines(src).find(x => String(x.id) === String(st.lineId));
    if (!l) return { stop: 'source-gone' };
    const ours = id => {
      const was = String(id) === String(cid) ? _invComboState(cid, all, job) : null;
      return !!was && !was.deleted && mine(was.combo);
    };
    const lc = _invComboOf(l);
    if (lc) { if (!ours(lc.id)) return { stop: 'source-gone' }; }
    else {
      const was = st.src || {};
      if (_invAmount(l.amount) !== _invAmount(was.amount) || _invDate(l) !== (was.date || '')
        || String(l.number || '') !== (was.number || '') || String(l.note || '') !== (was.note || '')) return { stop: 'source-changed' };
      const split = _invComboFromOf(src, l, all);
      if (split ? !ours(split) : _invComboDeletedFrom(src, l, all)) return { stop: 'source-split' };
    }
    from = { job: String(src.id), line: String(l.id) };
  }
  const touched = new Set();
  const covered = parts.map(x => ({ p: job(x.id), amount: x.amount }));
  const isCovered = p => covered.some(j => j.p === p);
  const fromJob = from ? job(from.job) : null;
  if (fromJob && !isCovered(fromJob)) {
    const list = _invOwn(fromJob);
    const i = list.findIndex(l => !_invComboOf(l) && String(l.id) === String(from.line));
    if (i >= 0) { list.splice(i, 1); touched.add(fromJob); }
  }
  all.forEach(p => {
    if (!Array.isArray(p.invoices)) return;
    const cov = isCovered(p);
    let kept = false;
    const keep = p.invoices.filter(l => {
      if (!isMine(l)) return true;
      if (cov && !kept) { kept = true; return true; }
      return false;
    });
    if (keep.length !== p.invoices.length) { p.invoices = keep; touched.add(p); }
  });
  const lines = covered.map(j => {
    const p = j.p, list = _invOwn(p);
    let line = list.find(isMine);
    const rec = prior ? _invComboLineOf(prior, p.id) : '';
    if (!line && rec) line = list.find(l => !_invComboOf(l) && String(l.id) === rec);
    if (!line && from && String(p.id) === from.job) line = list.find(l => !_invComboOf(l) && String(l.id) === from.line);
    if (!line) { line = { id: uid(), date: '', amount: '', number: '', note: '' }; list.push(line); }
    return line;
  });
  const combo = { id: cid, rev, total: String(fields.total), by: fields.by === 'hand' ? 'hand' : 'contract',
                  jobs: covered.map((j, i) => ({ id: String(j.p.id), amount: String(j.amount), line: String(lines[i].id) })),
                  at: now_() };
  if (from) combo.from = from;
  st.wrote = [...(Array.isArray(st.wrote) ? st.wrote : []), { rev, at: combo.at }];
  let lineId = '';
  covered.forEach((j, i) => {
    const line = lines[i];
    line.date = fields.date;
    line.number = fields.number;
    line.note = fields.note;
    line.amount = String(j.amount);
    line.combo = { ...combo, jobs: combo.jobs.map(x => ({ ...x })), ...(from ? { from: { ...from } } : {}) };
    touched.add(j.p);
    if (String(j.p.id) === String(st.projId)) lineId = String(line.id);
  });
  touched.forEach(p => _invSync(p));
  return { touched: [...touched].map(p => String(p.id)), lineId, carry: covered.map(j => String(j.p.id)) };
}

/**
 * The plan _invComboDelete hands _invComboWrite (`st`: { cid, base, wrote }).
 * { stop } or { touched }: the invoice off every job carrying a share of it
 * (and the invoice it was split from, put back whole), marked deleted on
 * every job read.
 */
function planDelete(st, copies, seen, deps) {
  const all = [...copies.values()];
  const job = id => copies.get(String(id)) || null;
  const fresh = _invComboState(st.cid, all, job);
  if (!fresh) return { touched: [] };
  if (!_invComboSame(fresh.combo, st.base) && !(Array.isArray(st.wrote) ? st.wrote : []).some(w => _invComboSame(fresh.combo, w))) return { stop: 'changed' };
  if ((Array.isArray(fresh.combo.jobs) ? fresh.combo.jobs : []).some(j => !seen.read.has(String(j.id)))) return { stop: 'changed' };
  const f = fresh.combo.from;
  const mark = { rev: Math.max(Number(fresh.combo.rev) || 0, Number(fresh.gone && fresh.gone.rev) || 0) + 1, at: deps.now(),
                 ...(f ? { from: { job: String(f.job), line: String(f.line) } } : {}) };
  const changed = new Set();
  fresh.pieces.forEach(({ p, line }) => { p.invoices = p.invoices.filter(l => l !== line); changed.add(p); });
  const fj = f ? job(f.job) : null;
  if (fj && _invComboPlain(fj, f.line)) {
    const list = _invOwn(fj);
    const i = list.findIndex(l => !_invComboOf(l) && String(l.id) === String(f.line));
    if (i >= 0) { list.splice(i, 1); changed.add(fj); }
  }
  all.forEach(p => _invComboMarkGone(p, String(st.cid), mark));
  changed.forEach(p => _invSync(p));
  return { touched: all.map(p => String(p.id)) };
}

module.exports = {
  INV_LEGACY_ID, fmt, _invMoney,
  _invComboContract, _invComboOf, _invComboName, _invComboAfter, _invComboSame, _invComboShares, _invComboPieces, _invComboGone,
  _invComboMarkGone, _invComboLineOf, _invComboPlain, _invComboState, _invComboStateOf, _invComboFromOf, _invComboDeletedFrom,
  _invComboAround, _invComboFields, _invComboKey, _invComboLines, _invComboDiff, _invComboRedo, _invComboSend,
  planSave, planDelete,
};
