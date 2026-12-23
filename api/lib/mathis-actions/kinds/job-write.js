'use strict';
/**
 * What the job kinds share (PR 4): the job record keys, the stored read, and
 * the one write they all make, a merge into the record on the version read
 * (data/[key] PATCH { fields, baseVersion }, query { key, versions: '1' }).
 *
 * Several parts of one job on one card (align R5). The confirm preflights
 * every item before the first write (execute.js executeMulti), so each item
 * read the same version V0. The first item writes on V0; a later item of the
 * same card on the same key would then meet Conflict, and one that writes a
 * whole value (an invoice list, a schedule) built from V0 would drop the
 * first item's change. So the card keeps a chain on its shared ctx,
 * ctx.jobChain (storage key -> { read, now }):
 *   - the first write on a key records { read: the version it read, now: the
 *     version it wrote };
 *   - an item whose preflight read is that `read` is a later item of the same
 *     card: it reads the key again; at `now` it builds its body from that
 *     value and writes on `now`; at any other version someone else wrote in
 *     between, and the item is stale (then put back);
 *   - after every landed write `now` moves to the answer's version.
 * A put-back (execute.js putBack) preflights afresh, after the writes it puts
 * back: its read is never a card's `read`, so it never takes the chain.
 *
 * An item's recordId is the part (<key>#inv:<id>, #line:<id>, #row:<id>),
 * or the job's key where the whole of what it changes is the job's own
 * fields: kinds/multi.js refuses a record named twice, so a card can carry
 * two parts of one job, never two edits of one part.
 *
 * No receipt (align R6): landed() reads the record and compares.
 */

const JV = require('../../job-version');
const C = require('./common');

const PREFIX = Object.freeze({ turf: 'fct_', paving: 'fct_paving_', kiewit: 'fct_kiewit_', mansio: 'fct_mansio_' });
const JOB_DIVISIONS = Object.freeze(Object.keys(PREFIX));

/** The key of a job's record, of its Construction Schedule, of its division's index. */
const jobKeyOf = (d, id) => `${PREFIX[d]}project_${id}`;
const scheduleKeyOf = (d, id) => `${PREFIX[d]}conschedule_${id}`;
const indexKeyOf = d => `${PREFIX[d]}projects_index`;

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A key's stored value and version, unredacted (never through a page's GET: align R7). */
function readKey(sql, co, key) {
  return JV.readVersioned(sql, `${co}:${key}`);
}

/** The job's record now: { exists, value, version, job } (job: the record when it is one, else null). */
async function readJob(sql, co, d, id) {
  const r = await readKey(sql, co, jobKeyOf(d, id));
  return Object.assign({}, r, { job: r.exists && isObj(r.value) ? r.value : null });
}

/** What a job record says of itself: deleted (no record, or null), archived. */
function stateOf(r) {
  const v = r && r.exists && isObj(r.value) ? r.value : null;
  return { deleted: !v, archived: Boolean(v && v.archived === true), archivedAt: v && v.archivedAt != null ? v.archivedAt : null };
}

function chainOf(ctx) {
  if (!(ctx.jobChain instanceof Map)) ctx.jobChain = new Map();
  return ctx.jobChain;
}

/**
 * The base and value one item writes on: its own preflight read, or, for a
 * later item of the same card on the same key, the card's last write.
 *   pre   the item's preflight read: { value, version }
 * { base, value, chained } | { stale: true }
 */
async function baseFor(ctx, key, pre) {
  const link = chainOf(ctx).get(key);
  if (!link || !pre || pre.version == null || pre.version !== link.read) {
    return { base: pre ? pre.version : null, value: pre ? pre.value : null, chained: false };
  }
  const now = await readKey(ctx.sql, ctx.authz.companyCode, key);
  if (!now.exists || now.version !== link.now) return { stale: true };
  return { base: now.version, value: now.value, chained: true };
}

/** A landed write moves the chain: the first on a key starts it, a later one moves `now`. */
function noteWrite(ctx, key, pre, at, written) {
  if (!written) return;
  const chain = chainOf(ctx);
  if (at.chained) chain.get(key).now = written;
  else chain.set(key, { read: pre ? pre.version : null, now: written });
}

/**
 * One merge into a job record, on the right base. `fieldsOf(value)` builds
 * the fields from the value the write goes on (the item's own read, or the
 * chain's). The call always asks versions=1, and the answer's version is
 * what the item records.
 * { outcome: 'stale' } | { answer, fields, version, value, call }
 */
async function patchJob(ctx, key, pre, fieldsOf) {
  const at = await baseFor(ctx, key, pre);
  if (at.stale) return { outcome: 'stale' };
  const fields = fieldsOf(at.value);
  const call = { handler: 'data/[key]', method: 'PATCH', query: { key, versions: '1' }, body: { fields, baseVersion: at.base } };
  const answer = await C.runCall(ctx, call);
  const ok = answer && answer.status === 200 && answer.body && answer.body.ok;
  const version = ok ? (answer.body.version || null) : null;
  if (ok) noteWrite(ctx, key, pre, at, version);
  return { answer, fields, version, value: at.value, call, chained: at.chained };
}

/** Is a handler answer the version check's (another version, archived, deleted)? */
function conflictOf(answer) {
  const e = answer && answer.status === 409 && answer.body ? answer.body.error : null;
  return e === 'Conflict' || e === 'Archived' || e === 'Deleted' ? e : null;
}

module.exports = { PREFIX, JOB_DIVISIONS, jobKeyOf, scheduleKeyOf, indexKeyOf, isObj, readKey, readJob, stateOf,
  chainOf, baseFor, noteWrite, patchJob, conflictOf };
