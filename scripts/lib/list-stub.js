'use strict';
/**
 * A stand-in for POST /api/data/<list key> and its read, for the tests of the
 * pages' list block: the server's own rules (api/lib/list-entries.js:
 * readRequest, applyOps, answerResults, removeRule) over one key held in
 * memory, with its version, its age by the stub's clock, the receipts that
 * answer a request sent again (replayed) and the tombstones a rename or
 * remove leaves. No database, no levels: a test refuses what it wants
 * refused itself.
 *
 *   const s = listServer('fct_lists', { suppliers: [...] }, { now: () => t });
 *   s.post({ rid, ops })   → { status, body }   as the endpoint answers
 *   s.read()               → { value, version, age }   a read with versions=1
 *   s.colleague(ops)       a colleague's request, landed now
 *   s.composite            what a supplier rename's records' half says
 *                          (an object, or a function of { from, to })
 *
 * opts.save(value), where given, is what the server does to the list after
 * the operations and before it is written (api/lib/list-entries.js runs
 * equipment-rename.js renameForSave there: a test passes enforceInstall).
 */
const LE = require('../../api/lib/list-entries');

const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const tombKey = (scope, id) => `${scope}\u0000${id}`;
// What a receipt keeps of each result (as list-entries.js's receiptResults).
const receiptOf = results => results.map(r => {
  const o = { status: r.status, list: r.list };
  if (r.key !== undefined) o.key = r.key;
  for (const k of ['nth', 'followed', 'count', 'detail', 'rename', 'removed']) if (r[k] !== undefined) o[k] = r[k];
  return o;
});

function listServer(key, init, opts) {
  opts = opts || {};
  const now = opts.now || (() => Date.now());
  let colleagueNo = 0;
  const s = {
    key, value: init === undefined ? null : clone(init), version: init === undefined ? 0 : 1, written: now(),
    receipts: new Map(), tombs: new Map(), posts: [], composite: null, below3: false,
  };
  const vname = () => (s.version ? 'v' + s.version : null);
  s.age = () => (s.version ? now() - s.written : null);
  s.read = () => ({ value: clone(s.value), version: vname(), age: s.age() });
  function withComposite(results) {
    for (const r of results) {
      if (r.status === 'ok' && r.rename) {
        const extra = typeof s.composite === 'function' ? s.composite(r.rename) : s.composite;
        r.composite = Object.assign({ list: 'ok', moved: 0, merged: 0, rows: 0, pos: 0, po_ids: [] }, extra || {});
      }
    }
    return results;
  }
  s.post = (body, who) => {
    s.posts.push(clone(body));
    const read = LE.readRequest(key, body);
    if (read.status) return { status: read.status, body: read.body };
    const { rid, ops, force } = read.body;
    if (s.receipts.has(rid)) {
      const rc = s.receipts.get(rid);
      if (rc.who !== (who || 'page')) return { status: 409, body: { error: 'Refused', detail: 'not yours' } };
      const again = withComposite(rc.results.map(r => Object.assign({}, r)));
      return { status: 200, body: { ok: true, replayed: true, version: vname(), read: rc.read, age: s.age(), results: LE.answerResults(key, again, s.value, s.below3) } };
    }
    const applied = LE.applyOps(s.value, ops, { key, below3: s.below3, tombstones: s.tombs, atomic: false, now: now() });
    if (applied.problem) return { status: 409, body: { error: 'Refused', detail: 'shape' } };
    const readV = vname(), readAge = s.age();
    if (!applied.changed) {
      return { status: 200, body: { ok: true, version: readV, read: readV, age: readAge, results: LE.answerResults(key, withComposite(applied.results), s.value, s.below3) } };
    }
    if (!force) {
      const refusal = LE.removeRule(key, applied.counts);
      if (refusal) return { status: 409, body: refusal.body };
    }
    s.value = typeof opts.save === 'function' ? opts.save(applied.value) : applied.value;
    s.version++;
    s.written = now();
    applied.tombs.forEach(t => s.tombs.set(tombKey(t.scope, t.record_id), t));
    applied.lifts.forEach(t => s.tombs.delete(tombKey(t.scope, t.record_id)));
    s.receipts.set(rid, { results: receiptOf(applied.results), read: readV, who: who || 'page' });
    return { status: 200, body: { ok: true, version: vname(), read: readV, age: readAge, results: LE.answerResults(key, withComposite(applied.results), s.value, s.below3) } };
  };
  s.colleague = ops => s.post({ rid: `colleague.${++colleagueNo}`, ops }, 'colleague');
  return s;
}

module.exports = { listServer };
